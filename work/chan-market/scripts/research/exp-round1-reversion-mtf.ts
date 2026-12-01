/**
 * Phase 3 Round 1B: Mean-Reversion (Chop Stroke Divergence & Flow Exhaustion),
 * Classic 2B/2S vs 1B, Multi-Timeframe Interval Nesting (1d -> 4h -> 1h), and
 * 1h Standalone Oasis Strategies — 5-Year Pooled & Rolling 18m/6m Walk-Forward.
 *
 * Strictly uses DEV_SYMBOLS (BTCUSDT, ETHUSDT, SOLUSDT) only.
 * Never reads or touches blind test symbols.
 *
 * Usage:
 *   node --experimental-strip-types work/chan-market/scripts/research/exp-round1-reversion-mtf.ts
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DEV_SYMBOLS,
  RESEARCH_CACHE_DIR,
  RESEARCH_RESULTS_DIR,
  loadFunding,
  loadKlines,
  summarizeTrades,
  type FundingSample,
  type PerformanceSummary,
  type ResearchInterval,
  type RichCandle,
  type TradeRecord,
} from './common.ts';
import type { BarChanFeature, Direction3, FeatureDataset } from './feature-types.ts';
import {
  buildRollingWalkForwardWindows,
  findIndexByTime,
  simulateStrategy,
  sliceYearlyPerformance,
  type EntrySignal,
  type ExitUpdate,
  type PositionState,
  type StrategyHooks,
  type WalkForwardWindow,
  type YearlyBreakdown,
} from './backtest-core.ts';

const SECONDS_4H = 14400;
const SECONDS_1H = 3600;
const OUT_JSON = join(RESEARCH_RESULTS_DIR, 'round1b-reversion-mtf.json');
const OUT_MD = join(RESEARCH_RESULTS_DIR, 'round1b-reversion-mtf.md');

interface SymbolBundle {
  symbol: string;
  candles4h: RichCandle[];
  features4h: (BarChanFeature | null)[];
  featureStart4h: number;
  candles1h: RichCandle[];
  features1h: (BarChanFeature | null)[];
  featureStart1h: number;
  funding: FundingSample[];
  /** For each 1h bar index i, latest strictly closed 4h bar index (bar4h.time + 14400 <= bar1h.time + 3600), or -1 */
  causal4hIdxFor1h: Int32Array;
}

interface StrategySpec {
  id: string;
  family: 'M1_CHOP_STROKE_DIV' | 'M2_CLASSIC_2B_2S' | 'M3_MTF_INTERVAL_NESTING' | 'M4_1H_OASIS';
  interval: ResearchInterval;
  nameZh: string;
  descriptionZh: string;
  buildHooks: (bundle: SymbolBundle) => StrategyHooks;
}

interface WindowOosReport {
  windowId: number;
  label: string;
  oosStartIso: string;
  oosEndIso: string;
  summary: PerformanceSummary;
}

interface StrategyResult {
  id: string;
  family: StrategySpec['family'];
  interval: ResearchInterval;
  nameZh: string;
  descriptionZh: string;
  pooled5y: PerformanceSummary;
  positiveSymbols: number;
  totalSymbols: number;
  bySymbol: Record<string, PerformanceSummary>;
  yearly: YearlyBreakdown[];
  walkForward: {
    windowsCount: number;
    positiveWindows: number;
    stitchedOos: PerformanceSummary;
    windows: WindowOosReport[];
  };
  mtfStopCompression?: {
    trades: number;
    avg1hRiskPct: number;
    avgEquiv4hRiskPct: number;
    compressionPct: number;
  };
}

function oppositeSide(side: 'long' | 'short'): 'long' | 'short' {
  return side === 'long' ? 'short' : 'long';
}

function isTradeSide(dir: Direction3): dir is 'long' | 'short' {
  return dir === 'long' || dir === 'short';
}

function isTrue3B3S(f: BarChanFeature): 'long' | 'short' | null {
  if (!isTradeSide(f.stkLeaveSide)) return null;
  if (!f.isFirstRetestPen) return null;
  if (f.devStrokeConfirmLag === null || f.devStrokeConfirmLag > 1) return null;
  if (f.stkCenterLow !== null && f.stkCenterHigh !== null) {
    const midAxis = (f.stkCenterLow + f.stkCenterHigh) / 2;
    const worst = f.retestWorstClose ?? f.close;
    if (f.stkLeaveSide === 'long' && worst < midAxis) return null;
    if (f.stkLeaveSide === 'short' && worst > midAxis) return null;
  }
  return f.stkLeaveSide;
}

async function loadFeaturesAligned(
  symbol: string,
  interval: ResearchInterval,
  candles: readonly RichCandle[],
): Promise<{ aligned: (BarChanFeature | null)[]; startIdx: number }> {
  const file = join(RESEARCH_CACHE_DIR, `features-${symbol}-${interval}.json`);
  if (!existsSync(file)) {
    throw new Error(`Missing cached feature file: ${file}`);
  }
  const raw = await readFile(file, 'utf8');
  const ds = JSON.parse(raw) as FeatureDataset;
  if (!ds.repaintAuditPassed) {
    throw new Error(`Feature dataset failed repaint audit: ${symbol}-${interval}`);
  }
  const aligned: (BarChanFeature | null)[] = new Array(candles.length).fill(null);
  let minIdx = candles.length;
  for (const f of ds.features) {
    if (f.idx < 0 || f.idx >= candles.length) continue;
    if (candles[f.idx].time !== f.time) {
      throw new Error(
        `Timestamp mismatch for ${symbol}-${interval} idx=${f.idx}: candle=${candles[f.idx].time}, feature=${f.time}`,
      );
    }
    aligned[f.idx] = f;
    if (f.idx < minIdx) minIdx = f.idx;
  }
  return { aligned, startIdx: minIdx };
}

function buildCausal4hMap(
  candles1h: readonly RichCandle[],
  candles4h: readonly RichCandle[],
): Int32Array {
  const map = new Int32Array(candles1h.length).fill(-1);
  let p4 = -1;
  for (let i = 0; i < candles1h.length; i++) {
    const close1h = candles1h[i].time + SECONDS_1H;
    while (p4 + 1 < candles4h.length && candles4h[p4 + 1].time + SECONDS_4H <= close1h) {
      p4++;
    }
    if (p4 >= 0) {
      // Runtime invariant: never allow unclosed 4h bar leakage
      if (candles4h[p4].time + SECONDS_4H > close1h) {
        throw new Error(`Causal alignment violation at 1h idx=${i}`);
      }
      map[i] = p4;
    }
  }
  return map;
}

async function loadDevBundle(symbol: string): Promise<SymbolBundle> {
  if (!(DEV_SYMBOLS as readonly string[]).includes(symbol)) {
    throw new Error(`Isolation guard triggered: ${symbol} is not in DEV_SYMBOLS`);
  }
  const [k4h, k1h, fundingDs] = await Promise.all([
    loadKlines(symbol, '4h', RESEARCH_CACHE_DIR),
    loadKlines(symbol, '1h', RESEARCH_CACHE_DIR),
    loadFunding(symbol, RESEARCH_CACHE_DIR),
  ]);
  const [f4h, f1h] = await Promise.all([
    loadFeaturesAligned(symbol, '4h', k4h.candles),
    loadFeaturesAligned(symbol, '1h', k1h.candles),
  ]);
  const causal4hIdxFor1h = buildCausal4hMap(k1h.candles, k4h.candles);
  return {
    symbol,
    candles4h: k4h.candles,
    features4h: f4h.aligned,
    featureStart4h: f4h.startIdx,
    candles1h: k1h.candles,
    features1h: f1h.aligned,
    featureStart1h: f1h.startIdx,
    funding: fundingDs.samples,
    causal4hIdxFor1h,
  };
}

// ================= Shared Exit / Trailing Helpers =================

function makeChandelierPositionHook(
  features: readonly (BarChanFeature | null)[],
  atrMult: number,
  maxHoldRunnerBars?: number,
): (barIdx: number, pos: PositionState) => ExitUpdate | null {
  return (barIdx: number, pos: PositionState): ExitUpdate | null => {
    const held = barIdx - pos.entryIdx + 1;
    if (maxHoldRunnerBars !== undefined && held >= maxHoldRunnerBars) {
      return { exitNextOpen: true, exitReason: 'runner_time_stop' };
    }
    const f = features[barIdx];
    const entryAtr = typeof pos.meta?.entryAtr === 'number' ? pos.meta.entryAtr : null;
    const atr = f?.atr14 && f.atr14 > 0 ? f.atr14 : entryAtr;
    if (!atr || atr <= 0) return null;

    const newStop =
      pos.side === 'long'
        ? pos.highestHigh - atrMult * atr
        : pos.lowestLow + atrMult * atr;
    return { newStop };
  };
}

function makeChopReversionPositionHook(maxHoldAfterTp1 = 30): (barIdx: number, pos: PositionState) => ExitUpdate | null {
  return (barIdx: number, pos: PositionState): ExitUpdate | null => {
    const held = barIdx - pos.entryIdx + 1;
    if (pos.tp1Hit && held >= maxHoldAfterTp1) {
      return { exitNextOpen: true, exitReason: 'runner_time_stop' };
    }
    return null;
  };
}

function buildChopRevertTargets(
  side: 'long' | 'short',
  refClose: number,
  atr: number,
  centerLow: number,
  centerHigh: number,
): { tp1: number; tp2: number } {
  const zm = (centerLow + centerHigh) / 2;
  const width = centerHigh - centerLow;
  if (side === 'long') {
    const tp1 = zm > refClose + 0.25 * atr ? zm : refClose + 1.5 * atr;
    const oppInner = centerHigh - 0.15 * width;
    const tp2 =
      oppInner > Math.max(refClose + 0.8 * atr, tp1 + 0.3 * atr)
        ? oppInner
        : Math.max(refClose + 2.8 * atr, tp1 + 0.5 * atr);
    return { tp1, tp2 };
  }
  const tp1 = zm < refClose - 0.25 * atr ? zm : refClose - 1.5 * atr;
  const oppInner = centerLow + 0.15 * width;
  const tp2 =
    oppInner < Math.min(refClose - 0.8 * atr, tp1 - 0.3 * atr)
      ? oppInner
      : Math.min(refClose - 2.8 * atr, tp1 - 0.5 * atr);
  return { tp1, tp2 };
}

function passesAntiWaterfallGate(
  f: BarChanFeature,
  side: 'long' | 'short',
  strictHtfNoOpp = false,
): boolean {
  if (f.regimeV2 === 'R5_CLIMAX_SHOCK') return false;
  if (f.shockRatio !== null && f.shockRatio >= 2.5) return false;
  const opp = oppositeSide(side);
  if (strictHtfNoOpp) {
    if (f.htfRobustBias === opp) return false;
  } else {
    if (f.htfRobustBias === opp && (f.adx14 ?? 0) >= 24) return false;
  }
  return true;
}

// ================= M1: 4h Chop Stroke Divergence & Flow Exhaustion =================

function makeM1ChopDivHooks(
  bundle: SymbolBundle,
  opts: {
    name: string;
    antiWaterfall: boolean;
    strictHtfNoOpp?: boolean;
    minAtrStopMult: number;
    springReclaim?: boolean;
    extremeFlow?: boolean;
  },
): StrategyHooks {
  const { candles4h, features4h } = bundle;
  return {
    name: opts.name,
    cooldownAfterStopBars: 2,
    onBarFlat: (i: number): EntrySignal | null => {
      const f = features4h[i];
      if (!f || f.atr14 === null || f.atr14 <= 0) return null;
      if (f.regimeV2 !== 'R3_WIDE_CHOP' && f.regimeV2 !== 'R2_SQUEEZE_COMPRESSION') return null;
      if (!isTradeSide(f.stkDivSide) || f.stkDivConfirmLag !== 0) return null;
      if (
        f.stkCenterLow === null ||
        f.stkCenterHigh === null ||
        f.stkCenterWidthAtr === null ||
        f.stkCenterWidthAtr < 1.8
      ) {
        return null;
      }

      const side = f.stkDivSide;
      if (opts.antiWaterfall && !passesAntiWaterfallGate(f, side, opts.strictHtfNoOpp)) return null;

      const atr = f.atr14;
      const width = f.stkCenterHigh - f.stkCenterLow;
      const bar = candles4h[i];
      const extreme = f.stkDivExtreme ?? f.close;

      if (opts.springReclaim) {
        if (side === 'long') {
          const probedLow = extreme <= f.stkCenterLow + 0.35 * width;
          const reclaimed = bar.close > bar.open && bar.close >= f.stkCenterLow;
          if (!probedLow || !reclaimed) return null;
        } else {
          const probedHigh = extreme >= f.stkCenterHigh - 0.35 * width;
          const reclaimed = bar.close < bar.open && bar.close <= f.stkCenterHigh;
          if (!probedHigh || !reclaimed) return null;
        }
      }

      if (opts.extremeFlow) {
        const start = Math.max(0, i - 3);
        let minTbs = 1;
        let maxTbs = 0;
        for (let k = start; k <= i; k++) {
          const fk = features4h[k];
          if (!fk) continue;
          if (fk.takerBuyShare < minTbs) minTbs = fk.takerBuyShare;
          if (fk.takerBuyShare > maxTbs) maxTbs = fk.takerBuyShare;
        }
        if (side === 'long') {
          if (!(minTbs <= 0.43 && bar.close > bar.open)) return null;
        } else {
          if (!(maxTbs >= 0.57 && bar.close < bar.open)) return null;
        }
      }

      const stopLoss =
        side === 'long'
          ? Math.min(f.close - opts.minAtrStopMult * atr, extreme - 0.8 * atr)
          : Math.max(f.close + opts.minAtrStopMult * atr, extreme + 0.8 * atr);

      const { tp1, tp2 } = buildChopRevertTargets(side, f.close, atr, f.stkCenterLow, f.stkCenterHigh);
      return {
        side,
        stopLoss,
        tp1,
        tp1Fraction: 0.6,
        moveToBeAfterTp1: true,
        beOffsetR: 0.1,
        tp2,
        maxHoldBars: 14,
        regime: f.regimeV2,
        meta: { entryAtr: atr },
      };
    },
    onBarPosition: makeChopReversionPositionHook(30),
  };
}

function makeM1eFlowExhaustionHooks(
  bundle: SymbolBundle,
  opts: { name: string; lowTbs: number; highTbs: number; requireFlipFlow: boolean } = {
    name: 'M1e_FLOW_EXHAUSTION_REV',
    lowTbs: 0.42,
    highTbs: 0.58,
    requireFlipFlow: true,
  },
): StrategyHooks {
  const { candles4h, features4h } = bundle;
  return {
    name: opts.name,
    cooldownAfterStopBars: 2,
    onBarFlat: (i: number): EntrySignal | null => {
      if (i < 3) return null;
      const f = features4h[i];
      const fPrev = features4h[i - 1];
      if (!f || !fPrev || f.atr14 === null || f.atr14 <= 0) return null;
      if (
        f.stkCenterLow === null ||
        f.stkCenterHigh === null ||
        f.stkCenterWidthAtr === null ||
        f.stkCenterWidthAtr < 1.5
      ) {
        return null;
      }

      const bar = candles4h[i];
      const prevBar = candles4h[i - 1];
      const atr = f.atr14;
      const width = f.stkCenterHigh - f.stkCenterLow;

      let minTbsPrior = 1;
      let maxTbsPrior = 0;
      let recentLow = Infinity;
      let recentHigh = -Infinity;
      for (let k = i - 2; k <= i; k++) {
        const ck = candles4h[k];
        if (ck.low < recentLow) recentLow = ck.low;
        if (ck.high > recentHigh) recentHigh = ck.high;
        if (k < i) {
          const fk = features4h[k];
          if (fk) {
            if (fk.takerBuyShare < minTbsPrior) minTbsPrior = fk.takerBuyShare;
            if (fk.takerBuyShare > maxTbsPrior) maxTbsPrior = fk.takerBuyShare;
          }
        }
      }

      let side: 'long' | 'short' | null = null;
      const flowFlipLong = !opts.requireFlipFlow || f.takerBuyShare >= 0.50;
      const flowFlipShort = !opts.requireFlipFlow || f.takerBuyShare <= 0.50;
      if (
        minTbsPrior <= opts.lowTbs &&
        (recentLow <= f.stkCenterLow + 0.25 * width || prevBar.close <= f.stkCenterLow) &&
        bar.close > bar.open &&
        flowFlipLong &&
        bar.close >= f.stkCenterLow - 0.5 * atr
      ) {
        side = 'long';
      } else if (
        maxTbsPrior >= opts.highTbs &&
        (recentHigh >= f.stkCenterHigh - 0.25 * width || prevBar.close >= f.stkCenterHigh) &&
        bar.close < bar.open &&
        flowFlipShort &&
        bar.close <= f.stkCenterHigh + 0.5 * atr
      ) {
        side = 'short';
      }

      if (!side) return null;
      if (!passesAntiWaterfallGate(f, side)) return null;

      const stopLoss =
        side === 'long'
          ? Math.min(f.close - 2.0 * atr, recentLow - 0.5 * atr)
          : Math.max(f.close + 2.0 * atr, recentHigh + 0.5 * atr);

      const { tp1, tp2 } = buildChopRevertTargets(side, f.close, atr, f.stkCenterLow, f.stkCenterHigh);
      return {
        side,
        stopLoss,
        tp1,
        tp1Fraction: 0.6,
        moveToBeAfterTp1: true,
        beOffsetR: 0.1,
        tp2,
        maxHoldBars: 14,
        regime: f.regimeV2,
        meta: { entryAtr: atr },
      };
    },
    onBarPosition: makeChopReversionPositionHook(30),
  };
}

// ================= M2: 4h Classic 2B/2S vs 1B =================

function makeM2Hooks(
  bundle: SymbolBundle,
  variant: '1B_DIRECT' | '2B_CONFIRM' | '2B_HTF_ALIGNED' | '2B_HTF_STRICT',
): StrategyHooks {
  const { features4h } = bundle;
  const nameMap = {
    '1B_DIRECT': 'M2a_1B_DIRECT',
    '2B_CONFIRM': 'M2b_2B_CONFIRM',
    '2B_HTF_ALIGNED': 'M2c_2B_HTF_ALIGNED',
    '2B_HTF_STRICT': 'M2d_2B_HTF_STRICT',
  };
  return {
    name: nameMap[variant],
    cooldownAfterStopBars: 2,
    onBarFlat: (i: number): EntrySignal | null => {
      const f = features4h[i];
      const prev = i > 0 ? features4h[i - 1] : null;
      if (!f || f.atr14 === null || f.atr14 <= 0) return null;
      if (f.regimeV2 === 'R5_CLIMAX_SHOCK') return null;

      const atr = f.atr14;

      if (variant === '1B_DIRECT') {
        if (!isTradeSide(f.stkDivSide) || f.stkDivConfirmLag !== 0) return null;
        const side = f.stkDivSide;
        const risk = 2.0 * atr;
        const stopLoss = side === 'long' ? f.close - risk : f.close + risk;
        const tp1 = side === 'long' ? f.close + 2.0 * risk : f.close - 2.0 * risk;
        return {
          side,
          stopLoss,
          tp1,
          tp1Fraction: 0.5,
          moveToBeAfterTp1: true,
          beOffsetR: 0.1,
          regime: f.regimeV2,
          meta: { entryAtr: atr },
        };
      }

      if (!isTradeSide(f.twoBuySide)) return null;
      const justConfirmed = f.devStrokeConfirmLag === 0 || prev?.twoBuySide !== f.twoBuySide;
      if (!justConfirmed) return null;
      const side = f.twoBuySide;

      if (f.twoBuyFirstExtreme === null) return null;
      if (side === 'long' && f.close <= f.twoBuyFirstExtreme) return null;
      if (side === 'short' && f.close >= f.twoBuyFirstExtreme) return null;

      if (variant === '2B_HTF_ALIGNED' && f.htfRobustBias === oppositeSide(side)) return null;
      if (variant === '2B_HTF_STRICT' && f.htfRobustBias !== side) return null;

      const stopLoss =
        side === 'long'
          ? Math.min(f.close - 1.5 * atr, f.twoBuyFirstExtreme - 0.6 * atr)
          : Math.max(f.close + 1.5 * atr, f.twoBuyFirstExtreme + 0.6 * atr);
      const risk = Math.abs(f.close - stopLoss);
      if (risk <= 1e-9) return null;
      const tp1 = side === 'long' ? f.close + 2.0 * risk : f.close - 2.0 * risk;

      return {
        side,
        stopLoss,
        tp1,
        tp1Fraction: 0.5,
        moveToBeAfterTp1: true,
        beOffsetR: 0.1,
        regime: f.regimeV2,
        meta: { entryAtr: atr },
      };
    },
    onBarPosition: makeChandelierPositionHook(features4h, 2.8),
  };
}

// ================= M3: 1d -> 4h -> 1h MTF Interval Nesting =================

function check4hKillZone(f4h: BarChanFeature, close1h: number, side: 'long' | 'short'): boolean {
  if (f4h.regimeV2 === 'R5_CLIMAX_SHOCK') return false;
  if (f4h.atr14 === null || f4h.atr14 <= 0) return false;
  if (f4h.stkCenterLow === null || f4h.stkCenterHigh === null) return false;
  const opp = oppositeSide(side);
  // 1d context must not oppose
  if (f4h.htfRobustBias === opp) return false;

  // 4h structural departure / pullback regime
  const structureOk =
    (f4h.regimeV2 === 'R1_IMPULSE_TREND' && f4h.outsideSide === side) ||
    (f4h.regimeV2 === 'R4_STRUCTURAL_PULLBACK' && f4h.outsideSide === side) ||
    (f4h.stkLeaveSide === side && f4h.outsideSide !== opp);
  if (!structureOk) return false;

  const atr4 = f4h.atr14;
  if (side === 'long') {
    const zg = f4h.stkCenterHigh;
    return close1h >= zg - 0.5 * atr4 && close1h <= zg + 1.2 * atr4;
  }
  const zd = f4h.stkCenterLow;
  return close1h <= zd + 0.5 * atr4 && close1h >= zd - 1.2 * atr4;
}

function makeM3NestingHooks(
  bundle: SymbolBundle,
  opts: {
    name: string;
    trigger: '1H_DIV' | '1H_TURN';
    exitMode: '4H_CHANDELIER' | '1H_CHANDELIER';
  },
): StrategyHooks {
  const { candles1h, features1h, features4h, causal4hIdxFor1h } = bundle;

  return {
    name: opts.name,
    cooldownAfterStopBars: 3,
    onBarFlat: (i: number): EntrySignal | null => {
      const f1h = features1h[i];
      if (!f1h || f1h.atr14 === null || f1h.atr14 <= 0) return null;
      if (f1h.regimeV2 === 'R5_CLIMAX_SHOCK') return null;

      const idx4h = causal4hIdxFor1h[i];
      if (idx4h < 0) return null;
      const f4h = features4h[idx4h];
      if (!f4h || f4h.atr14 === null || f4h.atr14 <= 0) return null;

      const bar1h = candles1h[i];
      let side: 'long' | 'short' | null = null;

      if (opts.trigger === '1H_DIV') {
        if (isTradeSide(f1h.stkDivSide) && f1h.stkDivConfirmLag !== null && f1h.stkDivConfirmLag <= 1) {
          if (check4hKillZone(f4h, bar1h.close, f1h.stkDivSide)) {
            side = f1h.stkDivSide;
          }
        }
      } else {
        // Bottom fractal (down-stroke confirmed => devStrokeDir === 'short') + VWAP reclaim or taker flow
        if (f1h.devStrokeDir === 'short' && f1h.devStrokeConfirmLag === 0) {
          const confirm = f1h.aboveBreakoutVwap === true || f1h.takerBuyShare >= 0.53;
          if (confirm && check4hKillZone(f4h, bar1h.close, 'long')) {
            side = 'long';
          }
        } else if (f1h.devStrokeDir === 'long' && f1h.devStrokeConfirmLag === 0) {
          const confirm = f1h.aboveBreakoutVwap === false || f1h.takerBuyShare <= 0.47;
          if (confirm && check4hKillZone(f4h, bar1h.close, 'short')) {
            side = 'short';
          }
        }
      }

      if (!side) return null;

      const atr1h = f1h.atr14;
      const atr4h = f4h.atr14;
      const stopDist1h = 1.8 * atr1h;
      const stopLoss = side === 'long' ? f1h.close - stopDist1h : f1h.close + stopDist1h;
      const equiv4hRiskPct = ((2.0 * atr4h) / f1h.close) * 100;

      return {
        side,
        stopLoss,
        regime: `${f4h.regimeV2}|${f1h.regimeV2}`,
        meta: {
          entryAtr1h: atr1h,
          entryAtr4h: atr4h,
          equiv4hRiskPct,
        },
      };
    },
    onBarPosition: (barIdx: number, pos: PositionState): ExitUpdate | null => {
      const idx4h = causal4hIdxFor1h[barIdx];
      const f4h = idx4h >= 0 ? features4h[idx4h] : null;
      const f1h = features1h[barIdx];

      if (opts.exitMode === '4H_CHANDELIER') {
        const entryAtr4h = typeof pos.meta?.entryAtr4h === 'number' ? pos.meta.entryAtr4h : null;
        const atr4 = f4h?.atr14 && f4h.atr14 > 0 ? f4h.atr14 : entryAtr4h;
        if (!atr4 || atr4 <= 0) return null;
        const newStop =
          pos.side === 'long' ? pos.highestHigh - 3.0 * atr4 : pos.lowestLow + 3.0 * atr4;
        return { newStop };
      }

      const entryAtr1h = typeof pos.meta?.entryAtr1h === 'number' ? pos.meta.entryAtr1h : null;
      const atr1 = f1h?.atr14 && f1h.atr14 > 0 ? f1h.atr14 : entryAtr1h;
      if (!atr1 || atr1 <= 0) return null;
      const newStop =
        pos.side === 'long' ? pos.highestHigh - 3.0 * atr1 : pos.lowestLow + 3.0 * atr1;
      return { newStop };
    },
  };
}

// ================= M4: 1h Standalone Oasis =================

function makeM4aFlowSurgeHooks(bundle: SymbolBundle, withTp1: boolean): StrategyHooks {
  const { features1h } = bundle;
  return {
    name: withTp1 ? 'M4a_1H_FLOW_SURGE_TP1' : 'M4a_1H_FLOW_SURGE_TRAIL',
    cooldownAfterStopBars: 3,
    onBarFlat: (i: number): EntrySignal | null => {
      const f = features1h[i];
      if (!f || f.atr14 === null || f.atr14 <= 0) return null;
      if (f.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
      if (f.volRatio === null || f.volRatio < 1.5) return null;

      let side: 'long' | 'short' | null = null;
      if (
        f.priceVsStkCenter === 'ABOVE' &&
        f.takerBuyShare >= 0.58 &&
        f.htfRobustBias === 'long'
      ) {
        side = 'long';
      } else if (
        f.priceVsStkCenter === 'BELOW' &&
        f.takerBuyShare <= 0.42 &&
        f.htfRobustBias === 'short'
      ) {
        side = 'short';
      }
      if (!side) return null;

      const atr = f.atr14;
      const risk = 2.2 * atr;
      const stopLoss = side === 'long' ? f.close - risk : f.close + risk;
      const tp1 = withTp1 ? (side === 'long' ? f.close + 2.0 * risk : f.close - 2.0 * risk) : undefined;
      return {
        side,
        stopLoss,
        tp1,
        tp1Fraction: withTp1 ? 0.5 : 0,
        moveToBeAfterTp1: withTp1,
        beOffsetR: 0.1,
        regime: f.regimeV2,
        meta: { entryAtr: atr },
      };
    },
    onBarPosition: makeChandelierPositionHook(features1h, 3.5),
  };
}

function makeM4bTrue3bHooks(bundle: SymbolBundle, allowR4: boolean): StrategyHooks {
  const { features1h } = bundle;
  return {
    name: allowR4 ? 'M4b_1H_R1R4_TRUE3B' : 'M4b_1H_R1_TRUE3B',
    cooldownAfterStopBars: 3,
    onBarFlat: (i: number): EntrySignal | null => {
      const f = features1h[i];
      if (!f || f.atr14 === null || f.atr14 <= 0) return null;
      const regimeOk = allowR4
        ? f.regimeV2 === 'R1_IMPULSE_TREND' || f.regimeV2 === 'R4_STRUCTURAL_PULLBACK'
        : f.regimeV2 === 'R1_IMPULSE_TREND';
      if (!regimeOk) return null;

      const side = isTrue3B3S(f);
      if (!side) return null;
      if (f.htfRobustBias !== side) return null;

      const atr = f.atr14;
      const stopLoss = side === 'long' ? f.close - 2.0 * atr : f.close + 2.0 * atr;
      return {
        side,
        stopLoss,
        regime: f.regimeV2,
        meta: { entryAtr: atr },
      };
    },
    onBarPosition: makeChandelierPositionHook(features1h, 3.5),
  };
}

function makeM4cChopDivHooks(bundle: SymbolBundle): StrategyHooks {
  const { features1h, features4h, causal4hIdxFor1h } = bundle;
  return {
    name: 'M4c_1H_CHOP_DIV',
    cooldownAfterStopBars: 3,
    onBarFlat: (i: number): EntrySignal | null => {
      const f1h = features1h[i];
      if (!f1h || f1h.atr14 === null || f1h.atr14 <= 0) return null;
      if (f1h.regimeV2 === 'R5_CLIMAX_SHOCK') return null;

      const idx4h = causal4hIdxFor1h[i];
      if (idx4h < 0) return null;
      const f4h = features4h[idx4h];
      if (!f4h || f4h.regimeV2 !== 'R3_WIDE_CHOP') return null;

      if (!isTradeSide(f1h.stkDivSide) || f1h.stkDivConfirmLag !== 0) return null;
      if (f1h.stkCenterLow === null || f1h.stkCenterHigh === null) return null;

      const side = f1h.stkDivSide;
      const atr = f1h.atr14;
      const extreme = f1h.stkDivExtreme ?? f1h.close;
      const stopLoss =
        side === 'long'
          ? Math.min(f1h.close - 1.8 * atr, extreme - 0.6 * atr)
          : Math.max(f1h.close + 1.8 * atr, extreme + 0.6 * atr);

      const { tp1, tp2 } = buildChopRevertTargets(
        side,
        f1h.close,
        atr,
        f1h.stkCenterLow,
        f1h.stkCenterHigh,
      );

      return {
        side,
        stopLoss,
        tp1,
        tp1Fraction: 0.6,
        moveToBeAfterTp1: true,
        beOffsetR: 0.1,
        tp2,
        maxHoldBars: 18,
        regime: `${f4h.regimeV2}|${f1h.regimeV2}`,
        meta: { entryAtr: atr },
      };
    },
    onBarPosition: makeChopReversionPositionHook(36),
  };
}

// ================= Strategy Catalog =================

const STRATEGY_SPECS: readonly StrategySpec[] = [
  // Family M1: 4h Chop Stroke Divergence
  {
    id: 'M1a_DIV_CHOP_BASE',
    family: 'M1_CHOP_STROKE_DIV',
    interval: '4h',
    nameZh: '4h 中枢震荡笔背驰基线 (1.5 ATR止损)',
    descriptionZh: 'R3/R2 + stkDivConfirmLag===0 + 中枢宽度>=1.8 ATR，止损 max(1.5 ATR, 极值外 0.8 ATR)，TP1=ZM(60%推BE), TP2=对侧沿内0.15W, maxHold=14',
    buildHooks: (b) => makeM1ChopDivHooks(b, { name: 'M1a_DIV_CHOP_BASE', antiWaterfall: false, minAtrStopMult: 1.5 }),
  },
  {
    id: 'M1b_DIV_NO_WATERFALL',
    family: 'M1_CHOP_STROKE_DIV',
    interval: '4h',
    nameZh: '4h 中枢笔背驰 + 双重防飞刀锁 (1.5 ATR)',
    descriptionZh: 'M1a + 禁止逆(htfRobustBias反向 && adx14>=24) + 排除R5/shockRatio>=2.5',
    buildHooks: (b) => makeM1ChopDivHooks(b, { name: 'M1b_DIV_NO_WATERFALL', antiWaterfall: true, minAtrStopMult: 1.5 }),
  },
  {
    id: 'M1b_DIV_NO_WF_STOP2',
    family: 'M1_CHOP_STROKE_DIV',
    interval: '4h',
    nameZh: '4h 中枢笔背驰 + 防飞刀锁 (2.0 ATR宽止损)',
    descriptionZh: 'M1b 将最小止损从 1.5 ATR 放宽至 2.0 ATR，对照防插针效果',
    buildHooks: (b) => makeM1ChopDivHooks(b, { name: 'M1b_DIV_NO_WF_STOP2', antiWaterfall: true, minAtrStopMult: 2.0 }),
  },
  {
    id: 'M1b_DIV_HTF_NO_OPP',
    family: 'M1_CHOP_STROKE_DIV',
    interval: '4h',
    nameZh: '4h 中枢笔背驰 + 严格日线不反向锁 (1.5 ATR)',
    descriptionZh: 'M1a + 无条件禁止逆 htfRobustBias + 排除R5/shockRatio>=2.5',
    buildHooks: (b) => makeM1ChopDivHooks(b, { name: 'M1b_DIV_HTF_NO_OPP', antiWaterfall: true, strictHtfNoOpp: true, minAtrStopMult: 1.5 }),
  },
  {
    id: 'M1c_DIV_SPRING_RECLAIM',
    family: 'M1_CHOP_STROKE_DIV',
    interval: '4h',
    nameZh: '4h 笔背驰 + 假跌破重返中枢确认',
    descriptionZh: 'M1b + 极值探及/跌破中枢边界0.35W内 + 当根阳/阴线收复中枢内侧',
    buildHooks: (b) => makeM1ChopDivHooks(b, { name: 'M1c_DIV_SPRING_RECLAIM', antiWaterfall: true, minAtrStopMult: 1.5, springReclaim: true }),
  },
  {
    id: 'M1d_DIV_EXTREME_FLOW',
    family: 'M1_CHOP_STROKE_DIV',
    interval: '4h',
    nameZh: '4h 笔背驰 + 极端主动流耗尽共振',
    descriptionZh: 'M1b + 近3根曾出现极端恐慌砸盘(<=0.43)/抢筹(>=0.57)后本根收阳/阴企稳',
    buildHooks: (b) => makeM1ChopDivHooks(b, { name: 'M1d_DIV_EXTREME_FLOW', antiWaterfall: true, minAtrStopMult: 1.5, extremeFlow: true }),
  },
  {
    id: 'M1e_FLOW_EXHAUSTION_REV',
    family: 'M1_CHOP_STROKE_DIV',
    interval: '4h',
    nameZh: '4h 独立极端主动流耗尽中枢反抽 (0.42/0.58)',
    descriptionZh: '不依赖笔背驰：中枢边沿极端主动流清洗(<=0.42/>=0.58)后收阳/阴反抽 + 防飞刀锁 + 2.0 ATR止损',
    buildHooks: (b) => makeM1eFlowExhaustionHooks(b),
  },
  {
    id: 'M1e_FLOW_EXH_045',
    family: 'M1_CHOP_STROKE_DIV',
    interval: '4h',
    nameZh: '4h 独立极端主动流耗尽中枢反抽 (0.45/0.55样本对照)',
    descriptionZh: '放宽 4h 极端流阈值至 <=0.45/>=0.55 且仅要求K线实体反转，检验跨5年大样本期望',
    buildHooks: (b) => makeM1eFlowExhaustionHooks(b, { name: 'M1e_FLOW_EXH_045', lowTbs: 0.45, highTbs: 0.55, requireFlipFlow: false }),
  },

  // Family M2: 4h Classic 2B/2S vs 1B
  {
    id: 'M2a_1B_DIRECT',
    family: 'M2_CLASSIC_2B_2S',
    interval: '4h',
    nameZh: '4h 左侧一买/一卖直接入场 (对照组)',
    descriptionZh: 'stkDivConfirmLag===0 且非 R5，2.0 ATR止损，TP1=2.0R(50%推BE) + 余仓 2.8 ATR 吊灯',
    buildHooks: (b) => makeM2Hooks(b, '1B_DIRECT'),
  },
  {
    id: 'M2b_2B_CONFIRM',
    family: 'M2_CLASSIC_2B_2S',
    interval: '4h',
    nameZh: '4h 右侧二买/二卖确认',
    descriptionZh: 'twoBuySide确认且未破一买极值，止损挂一买极值外0.6 ATR(>=1.5 ATR)，TP1=2.0R + 2.8 ATR吊灯',
    buildHooks: (b) => makeM2Hooks(b, '2B_CONFIRM'),
  },
  {
    id: 'M2c_2B_HTF_ALIGNED',
    family: 'M2_CLASSIC_2B_2S',
    interval: '4h',
    nameZh: '4h 右侧二买/二卖 + 日线不反向',
    descriptionZh: 'M2b + htfRobustBias 不反向 (允许同向或 neutral)',
    buildHooks: (b) => makeM2Hooks(b, '2B_HTF_ALIGNED'),
  },
  {
    id: 'M2d_2B_HTF_STRICT',
    family: 'M2_CLASSIC_2B_2S',
    interval: '4h',
    nameZh: '4h 右侧二买/二卖 + 严格顺日线',
    descriptionZh: 'M2b + htfRobustBias 严格同向',
    buildHooks: (b) => makeM2Hooks(b, '2B_HTF_STRICT'),
  },

  // Family M3: 1d -> 4h -> 1h MTF Interval Nesting
  {
    id: 'M3a_NEST_1H_DIV',
    family: 'M3_MTF_INTERVAL_NESTING',
    interval: '1h',
    nameZh: '区间套小进大出: 4h外沿区 + 1h笔背驰 + 4h吊灯',
    descriptionZh: '1d不逆 + 4h R1/R4/离开回踩带 + 1h同向笔背驰，1.8 ATR_1h 止损，3.0 ATR_4h 宽吊灯出场',
    buildHooks: (b) => makeM3NestingHooks(b, { name: 'M3a_NEST_1H_DIV', trigger: '1H_DIV', exitMode: '4H_CHANDELIER' }),
  },
  {
    id: 'M3b_NEST_1H_3B_OR_TURN',
    family: 'M3_MTF_INTERVAL_NESTING',
    interval: '1h',
    nameZh: '区间套小进大出: 4h外沿区 + 1h分型VWAP/流转折 + 4h吊灯',
    descriptionZh: '1d不逆 + 4h回踩带 + 1h分型确认站上breakoutVwap或taker流共振，1.8 ATR_1h 止损，3.0 ATR_4h 宽吊灯出场',
    buildHooks: (b) => makeM3NestingHooks(b, { name: 'M3b_NEST_1H_3B_OR_TURN', trigger: '1H_TURN', exitMode: '4H_CHANDELIER' }),
  },
  {
    id: 'M3c_NEST_1H_EXIT_DIV',
    family: 'M3_MTF_INTERVAL_NESTING',
    interval: '1h',
    nameZh: '小进小出对照(1h背驰): 3.0 ATR_1h 窄吊灯',
    descriptionZh: '与 M3a 入场完全相同，出场改为 3.0 ATR_1h 窄吊灯',
    buildHooks: (b) => makeM3NestingHooks(b, { name: 'M3c_NEST_1H_EXIT_DIV', trigger: '1H_DIV', exitMode: '1H_CHANDELIER' }),
  },
  {
    id: 'M3c_NEST_1H_EXIT_TURN',
    family: 'M3_MTF_INTERVAL_NESTING',
    interval: '1h',
    nameZh: '小进小出对照(1h转折): 3.0 ATR_1h 窄吊灯',
    descriptionZh: '与 M3b 入场完全相同，出场改为 3.0 ATR_1h 窄吊灯',
    buildHooks: (b) => makeM3NestingHooks(b, { name: 'M3c_NEST_1H_EXIT_TURN', trigger: '1H_TURN', exitMode: '1H_CHANDELIER' }),
  },

  // Family M4: 1h Standalone Oasis
  {
    id: 'M4a_1H_FLOW_SURGE_TRAIL',
    family: 'M4_1H_OASIS',
    interval: '1h',
    nameZh: '1h 绿洲: 笔中枢外放量主动流突破 (纯移动止盈)',
    descriptionZh: '1h中枢外 + volRatio>=1.5 + taker流(>=0.58/<=0.42) + 顺4h，2.2 ATR止损 + 3.5 ATR移动止盈',
    buildHooks: (b) => makeM4aFlowSurgeHooks(b, false),
  },
  {
    id: 'M4a_1H_FLOW_SURGE_TP1',
    family: 'M4_1H_OASIS',
    interval: '1h',
    nameZh: '1h 绿洲: 笔中枢外放量主动流突破 (TP1=2R+移动)',
    descriptionZh: 'M4a 叠加 TP1=2.0R(平50%推BE) + 余仓 3.5 ATR移动止盈',
    buildHooks: (b) => makeM4aFlowSurgeHooks(b, true),
  },
  {
    id: 'M4b_1H_R1_TRUE3B',
    family: 'M4_1H_OASIS',
    interval: '1h',
    nameZh: '1h 绿洲: R1单边强趋势下真三买/三卖',
    descriptionZh: '1h regimeV2===R1 + 真3B/3S + 顺4h，2.0 ATR止损 + 3.5 ATR移动止盈',
    buildHooks: (b) => makeM4bTrue3bHooks(b, false),
  },
  {
    id: 'M4b_1H_R1R4_TRUE3B',
    family: 'M4_1H_OASIS',
    interval: '1h',
    nameZh: '1h 绿洲对照: R1/R4下真三买/三卖',
    descriptionZh: '1h regimeV2 in {R1, R4} + 真3B/3S + 顺4h，2.0 ATR止损 + 3.5 ATR移动止盈',
    buildHooks: (b) => makeM4bTrue3bHooks(b, true),
  },
  {
    id: 'M4c_1H_CHOP_DIV',
    family: 'M4_1H_OASIS',
    interval: '1h',
    nameZh: '1h 对照/证伪: 4h宽幅震荡下 1h 笔背驰回归',
    descriptionZh: '4h R3_WIDE_CHOP 时做 1h 笔背驰回归中轴，检验 16 bps 成本存活率',
    buildHooks: (b) => makeM4cChopDivHooks(b),
  },
];

// ================= Evaluation Engine =================

function evaluateStrategy(
  spec: StrategySpec,
  bundles: readonly SymbolBundle[],
  wfWindows: readonly WalkForwardWindow[],
  fullSpanYears: number,
  totalOosYears: number,
): StrategyResult {
  const pooledTrades: TradeRecord[] = [];
  const bySymbol: Record<string, PerformanceSummary> = {};
  let positiveSymbols = 0;

  // For M3 stop compression stats
  let sum1hRiskPct = 0;
  let sumEquiv4hRiskPct = 0;
  let mtfTradeCount = 0;

  for (const bundle of bundles) {
    const candles = spec.interval === '4h' ? bundle.candles4h : bundle.candles1h;
    const startIdx = spec.interval === '4h' ? bundle.featureStart4h : bundle.featureStart1h;
    const hooks = spec.buildHooks(bundle);

    // If M3, wrap onBarFlat to capture entryAtr4h alongside actual executed entry
    const trades = simulateStrategy({
      symbol: bundle.symbol,
      interval: spec.interval,
      candles,
      funding: bundle.funding,
      startIdx,
      endIdx: candles.length,
      strategy: hooks,
    });

    if (spec.family === 'M3_MTF_INTERVAL_NESTING') {
      const timeToIdx1h = new Map<number, number>();
      for (let idx = 0; idx < bundle.candles1h.length; idx++) {
        timeToIdx1h.set(bundle.candles1h[idx].time, idx);
      }
      for (const t of trades) {
        const sigIdx = timeToIdx1h.get(t.signalTime);
        if (sigIdx !== undefined) {
          const idx4h = bundle.causal4hIdxFor1h[sigIdx];
          const f4h = idx4h >= 0 ? bundle.features4h[idx4h] : null;
          if (f4h?.atr14 && f4h.atr14 > 0 && t.entryPrice > 0) {
            sum1hRiskPct += t.riskPct;
            sumEquiv4hRiskPct += ((2.0 * f4h.atr14) / t.entryPrice) * 100;
            mtfTradeCount++;
          }
        }
      }
    }

    const symSummary = summarizeTrades(trades, fullSpanYears);
    bySymbol[bundle.symbol] = symSummary;
    if (symSummary.trades > 0 && symSummary.netMean8Pct > 0) {
      positiveSymbols++;
    }
    for (const t of trades) pooledTrades.push(t);
  }

  const pooled5y = summarizeTrades(pooledTrades, fullSpanYears);
  const yearly = sliceYearlyPerformance(pooledTrades);

  // Rolling 18m/6m Walk-Forward evaluation
  const stitchedOosTrades: TradeRecord[] = [];
  const windowReports: WindowOosReport[] = [];
  let positiveWindows = 0;

  for (const w of wfWindows) {
    const winTrades: TradeRecord[] = [];
    for (const bundle of bundles) {
      const candles = spec.interval === '4h' ? bundle.candles4h : bundle.candles1h;
      const minIdx = spec.interval === '4h' ? bundle.featureStart4h : bundle.featureStart1h;
      const startIdx = Math.max(minIdx, findIndexByTime(candles, w.oosStartSec));
      const endIdx = findIndexByTime(candles, w.oosEndSec);
      if (endIdx <= startIdx + 2) continue;

      const hooks = spec.buildHooks(bundle);
      const trades = simulateStrategy({
        symbol: bundle.symbol,
        interval: spec.interval,
        candles,
        funding: bundle.funding,
        startIdx,
        endIdx,
        strategy: hooks,
      });
      for (const t of trades) {
        winTrades.push(t);
        stitchedOosTrades.push(t);
      }
    }

    const winSpanYears = Math.max((w.oosEndSec - w.oosStartSec) / (365 * 86400), 1 / 12);
    const summary = summarizeTrades(winTrades, winSpanYears);
    if (summary.trades > 0 && summary.totalNet8Pct > 0) {
      positiveWindows++;
    }
    windowReports.push({
      windowId: w.windowId,
      label: w.label,
      oosStartIso: new Date(w.oosStartSec * 1000).toISOString().slice(0, 10),
      oosEndIso: new Date(w.oosEndSec * 1000).toISOString().slice(0, 10),
      summary,
    });
  }

  const stitchedOos = summarizeTrades(stitchedOosTrades, totalOosYears);

  const result: StrategyResult = {
    id: spec.id,
    family: spec.family,
    interval: spec.interval,
    nameZh: spec.nameZh,
    descriptionZh: spec.descriptionZh,
    pooled5y,
    positiveSymbols,
    totalSymbols: bundles.length,
    bySymbol,
    yearly,
    walkForward: {
      windowsCount: wfWindows.length,
      positiveWindows,
      stitchedOos,
      windows: windowReports,
    },
  };

  if (spec.family === 'M3_MTF_INTERVAL_NESTING' && mtfTradeCount > 0) {
    const avg1h = sum1hRiskPct / mtfTradeCount;
    const avg4h = sumEquiv4hRiskPct / mtfTradeCount;
    result.mtfStopCompression = {
      trades: mtfTradeCount,
      avg1hRiskPct: avg1h,
      avgEquiv4hRiskPct: avg4h,
      compressionPct: avg4h > 0 ? (1 - avg1h / avg4h) * 100 : 0,
    };
  }

  return result;
}

// ================= Markdown Report Rendering =================

function fmtSigned(v: number, digits = 2, suffix = '%'): string {
  if (!Number.isFinite(v)) return '-';
  return `${v > 0 ? '+' : ''}${v.toFixed(digits)}${suffix}`;
}

function fmtNum(v: number, digits = 2): string {
  if (!Number.isFinite(v)) return '-';
  return v.toFixed(digits);
}

function renderSummaryRow(r: StrategyResult): string {
  const p = r.pooled5y;
  const o = r.walkForward.stitchedOos;
  return `| \`${r.id}\` | ${r.interval} | ${p.trades} | ${p.winRate.toFixed(1)}% | ${fmtSigned(p.netMean5Pct)} | **${fmtSigned(p.netMean8Pct)}** | ${fmtSigned(p.netMean12Pct)} | ${fmtSigned(p.totalNet8Pct, 1)} | ${fmtNum(p.profitFactor8)} | ${fmtNum(p.sharpe8)} | ${p.maxDrawdown8Pct.toFixed(1)}% | ${fmtNum(p.calmar8)} | ${fmtSigned(p.exTop2Net8Pct)} | ${p.avgRiskPct.toFixed(2)}% | ${r.positiveSymbols}/${r.totalSymbols} | ${o.trades} | **${fmtSigned(o.netMean8Pct)}** | ${fmtSigned(o.totalNet8Pct, 1)} | ${fmtNum(o.profitFactor8)} | ${r.walkForward.positiveWindows}/${r.walkForward.windowsCount} |`;
}

function renderMarkdownReport(
  results: readonly StrategyResult[],
  wfWindows: readonly WalkForwardWindow[],
  bundles: readonly SymbolBundle[],
): string {
  const lines: string[] = [];
  lines.push('# Phase 3 Round 1B：均值回归、右侧二买、多级别区间套与 1h 绿洲实证回测报告');
  lines.push('');
  lines.push(`- 生成时间：\`${new Date().toISOString()}\``);
  lines.push(`- 研发校准池（严格隔离）：\`${bundles.map((b) => b.symbol).join(', ')}\``);
  lines.push('- 回测引擎：`backtest-core.ts` (`simulateStrategy`)，信号 bar 收盘触发，下一 bar 开盘成交；同 bar 先止损后止盈；精确叠加 8h 资金费率');
  lines.push('- 成本档位：双边各 `5 / 8 / 12 bps`（往返 `10 / 16 / 24 bps`），主裁决口径为 `8 bps/side`（16 bps 往返）');
  lines.push(`- Walk-Forward 切分：18 个月 IS / 6 个月 OOS 滚动 \`${wfWindows.length}\` 窗口（${wfWindows.map((w) => w.label).join(', ')}）`);
  lines.push('');

  lines.push('## 一、全策略 5 年全样本 + Walk-Forward OOS 总览表');
  lines.push('');
  lines.push('| 策略 ID | 周期 | 5y笔数 | 胜率 | 5bps均值 | **8bps均值** | 12bps均值 | 5y总净收益 | PF8 | Sharpe8 | MDD8 | Calmar8 | Ex-Top2 | 平均止损宽 | 正标数 | OOS笔数 | **OOS均值8** | OOS总净 | OOS PF8 | OOS正窗口 |');
  lines.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const r of results) {
    lines.push(renderSummaryRow(r));
  }
  lines.push('');

  const families: Array<{ key: StrategySpec['family']; title: string }> = [
    { key: 'M1_CHOP_STROKE_DIV', title: '二、M1 家族：4h 中枢震荡笔背驰与极端主动流反抽' },
    { key: 'M2_CLASSIC_2B_2S', title: '三、M2 家族：4h 右侧二买/二卖 vs 左侧一买 (1B) 对照' },
    { key: 'M3_MTF_INTERVAL_NESTING', title: '四、M3 家族：1d → 4h → 1h 缠论区间套“小进大出” vs “小进小出”' },
    { key: 'M4_1H_OASIS', title: '五、M4 家族：1h 周期独立存活绿洲深挖' },
  ];

  for (const fam of families) {
    const sub = results.filter((r) => r.family === fam.key);
    lines.push(`## ${fam.title}`);
    lines.push('');

    if (fam.key === 'M3_MTF_INTERVAL_NESTING') {
      lines.push('### 止损距离压缩测算（1.8 ATR_1h vs 等效 2.0 ATR_4h）');
      lines.push('');
      lines.push('| 策略 ID | 成交笔数 | 1h 实际平均止损宽 | 等效 4h (2.0 ATR_4h) 止损宽 | 止损压缩幅度 | 出场机制 |');
      lines.push('| :--- | ---: | ---: | ---: | ---: | :--- |');
      for (const r of sub) {
        const c = r.mtfStopCompression;
        const exitDesc = r.id.includes('EXIT') ? '3.0 ATR_1h 窄吊灯' : '3.0 ATR_4h 宽吊灯';
        if (c) {
          lines.push(`| \`${r.id}\` | ${c.trades} | ${c.avg1hRiskPct.toFixed(2)}% | ${c.avgEquiv4hRiskPct.toFixed(2)}% | **${c.compressionPct.toFixed(1)}%** | ${exitDesc} |`);
        } else {
          lines.push(`| \`${r.id}\` | 0 | - | - | - | ${exitDesc} |`);
        }
      }
      lines.push('');
    }

    lines.push('### 分自然年（2022–2026）净均值与总收益（8 bps/side + 精确资金费率）');
    lines.push('');
    lines.push('| 策略 ID | 2022 (笔/均值/总) | 2023 (笔/均值/总) | 2024 (笔/均值/总) | **2025 绞肉机** (笔/均值/总) | **2026 单边瀑布** (笔/均值/总) |');
    lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |');
    for (const r of sub) {
      const cells = [2022, 2023, 2024, 2025, 2026].map((y) => {
        const ys = r.yearly.find((item) => item.year === y)?.summary;
        if (!ys || ys.trades === 0) return '0 / - / -';
        return `${ys.trades} / ${fmtSigned(ys.netMean8Pct)} / ${fmtSigned(ys.totalNet8Pct, 1)}`;
      });
      lines.push(`| \`${r.id}\` | ${cells.join(' | ')} |`);
    }
    lines.push('');

    lines.push('### 分标的（BTC / ETH / SOL）与多空拆分（5 年全样本，8 bps/side）');
    lines.push('');
    lines.push('| 策略 ID | BTC (笔/均值/总/PF) | ETH (笔/均值/总/PF) | SOL (笔/均值/总/PF) | 多头 (笔/均值) | 空头 (笔/均值) | 资金费率累计 |');
    lines.push('| :--- | :--- | :--- | :--- | :--- | :--- | ---: |');
    for (const r of sub) {
      const symCells = DEV_SYMBOLS.map((sym) => {
        const s = r.bySymbol[sym];
        if (!s || s.trades === 0) return '0 / -';
        return `${s.trades} / ${fmtSigned(s.netMean8Pct)} / ${fmtSigned(s.totalNet8Pct, 1)} / ${fmtNum(s.profitFactor8)}`;
      });
      const p = r.pooled5y;
      lines.push(
        `| \`${r.id}\` | ${symCells.join(' | ')} | ${p.longCount} / ${fmtSigned(p.longNet8Pct)} | ${p.shortCount} / ${fmtSigned(p.shortNet8Pct)} | ${fmtSigned(p.fundingTotalPct, 2)} |`,
      );
    }
    lines.push('');
  }

  lines.push('## 六、Walk-Forward 7 窗口逐窗 OOS 收益明细（8 bps/side 总净收益）');
  lines.push('');
  lines.push(`| 策略 ID | ${wfWindows.map((w) => w.label).join(' | ')} | 拼接 OOS 均值 / PF8 / 正窗 |`);
  lines.push(`| :--- | ${wfWindows.map(() => '---:').join(' | ')} | :--- |`);
  for (const r of results) {
    const wCells = r.walkForward.windows.map((w) =>
      w.summary.trades > 0
        ? `${fmtSigned(w.summary.totalNet8Pct, 1)}(${w.summary.trades})`
        : '0',
    );
    const o = r.walkForward.stitchedOos;
    lines.push(
      `| \`${r.id}\` | ${wCells.join(' | ')} | ${fmtSigned(o.netMean8Pct)} / ${fmtNum(o.profitFactor8)} / ${r.walkForward.positiveWindows}/${r.walkForward.windowsCount} |`,
    );
  }
  lines.push('');

  lines.push('## 七、客观淘汰与晋级裁决标准');
  lines.push('');
  lines.push('- **晋级候选门槛**：OOS 拼接 `netMean8Pct > 0`、`OOS PF8 >= 1.20`、`OOS 正窗口 >= 5/7`、`Ex-Top2 > 0`、`正标数 >= 2/3`，且 12 bps 高摩擦下仍保有正期望或接近盈亏平衡。');
  lines.push('- **重点观察**：');
  lines.push('  1. M1 防飞刀锁（`M1b` vs `M1a`）是否有效止住了 2026 单边瀑布年回撤，同时保住 2025 绞肉机年正收益；');
  lines.push('  2. M2 右侧二买（`M2b/M2c`）相对左侧一买（`M2a`）的胜率、止损宽与 OOS 期望改善幅度；');
  lines.push('  3. M3 区间套“小进大出”（`3.0 ATR_4h`）相对“小进小出”（`3.0 ATR_1h`）的止损压缩与完整度差异；');
  lines.push('  4. M4 `1h` 周期中 `FLOW_SURGE` 与 `TRUE_3B` 能否打赢 16 bps 往返成本并在 OOS 稳定存活。');
  lines.push('');

  return lines.join('\n');
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log(`[Round 1B] Loading DEV_SYMBOLS only: ${DEV_SYMBOLS.join(', ')}`);
  const bundles = await Promise.all(DEV_SYMBOLS.map((sym) => loadDevBundle(sym)));

  const firstCommonSec = Math.max(
    ...bundles.map((b) => Math.max(b.candles4h[b.featureStart4h].time, b.candles1h[b.featureStart1h].time)),
  );
  const lastCommonSec = Math.min(
    ...bundles.map((b) => Math.min(b.candles4h.at(-1)!.time, b.candles1h.at(-1)!.time)),
  );
  const fullSpanYears = Math.max((lastCommonSec - firstCommonSec) / (365 * 86400), 1);

  const wfWindows = buildRollingWalkForwardWindows(firstCommonSec, lastCommonSec, 540, 180);
  const totalOosYears = wfWindows.reduce(
    (acc, w) => acc + (w.oosEndSec - w.oosStartSec) / (365 * 86400),
    0,
  );
  console.log(
    `[Round 1B] Common span=${fullSpanYears.toFixed(2)}y, WF windows=${wfWindows.length}, totalOosYears=${totalOosYears.toFixed(2)}y`,
  );

  const results: StrategyResult[] = [];
  for (const spec of STRATEGY_SPECS) {
    const res = evaluateStrategy(spec, bundles, wfWindows, fullSpanYears, totalOosYears);
    results.push(res);
    const p = res.pooled5y;
    const o = res.walkForward.stitchedOos;
    console.log(
      `  -> ${spec.id.padEnd(26)} [${spec.interval}] 5y: n=${String(p.trades).padStart(4)} wr=${p.winRate.toFixed(1)}% mean8=${fmtSigned(p.netMean8Pct)} PF=${fmtNum(p.profitFactor8)} | OOS: n=${String(o.trades).padStart(4)} mean8=${fmtSigned(o.netMean8Pct)} PF=${fmtNum(o.profitFactor8)} win=${res.walkForward.positiveWindows}/${res.walkForward.windowsCount}`,
    );
  }

  await mkdir(RESEARCH_RESULTS_DIR, { recursive: true });
  const payload = {
    schema: 'chan-research-round1b-v1',
    generatedAt: new Date().toISOString(),
    devSymbols: [...DEV_SYMBOLS],
    fullSpanYears,
    totalOosYears,
    walkForwardWindows: wfWindows.map((w) => ({
      windowId: w.windowId,
      label: w.label,
      oosStartIso: new Date(w.oosStartSec * 1000).toISOString(),
      oosEndIso: new Date(w.oosEndSec * 1000).toISOString(),
    })),
    strategies: results,
  };

  await Promise.all([
    writeFile(OUT_JSON, JSON.stringify(payload, null, 2), 'utf8'),
    writeFile(OUT_MD, renderMarkdownReport(results, wfWindows, bundles), 'utf8'),
  ]);

  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(2);
  console.log(`[Round 1B] Done in ${elapsedSec}s.`);
  console.log(`[Round 1B] JSON: ${OUT_JSON}`);
  console.log(`[Round 1B] MD:   ${OUT_MD}`);
}

main().catch((err) => {
  console.error('[Round 1B] Fatal error:', err);
  process.exit(1);
});
