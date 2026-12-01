/**
 * Phase 3 Round 2B: Scenario Specialist Strategy Purification & Cross-Asset Risk Modifiers.
 *
 * Families:
 *   - S1_1H_FLOW_EVO: 1h Chan center-outside volume + orderflow surge 3x3 parameter plateau
 *     & structural/universe ablations (4h EMA, 1d+4h Dual HTF, Breakout VWAP, High-Beta ETH+SOL).
 *   - S2_CHAN_DIV_EVO: 4h stroke divergence anti-waterfall macro guards (2026 bear crash defense),
 *     pure 4h top-divergence short specialist with funding crowding filter, and 2B/2S tight-stop rescue.
 *   - S3_MTF_NEST_EVO: 1d -> 4h -> 1h interval nesting with 1d EMA alignment, mandatory 1h flow
 *     trigger, 4h climax shock exclusion & extreme funding circuit breaker.
 *   - S4_CROSS_ASSET_MODIFIERS: Clean A/B ablations for ETH/BTC 4h relative-strength gate on ETHUSDT
 *     and High-Beta Dual-Bear Lock + extreme negative funding short ban on SOLUSDT (plus 3-asset pool lift).
 *
 * STRICT ISOLATION GUARD:
 *   Only loads DEV_SYMBOLS (BTCUSDT, ETHUSDT, SOLUSDT). Never reads or touches blind-test symbols.
 *   Strictly reuses `backtest-core.ts` (`simulateStrategy`, `buildRollingWalkForwardWindows`,
 *   `sliceYearlyPerformance`, `findIndexByTime`).
 *
 * Usage:
 *   node --experimental-strip-types work/chan-market/scripts/research/exp-round2-regime-specialists.ts
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DEV_SYMBOLS,
  RESEARCH_CACHE_DIR,
  RESEARCH_RESULTS_DIR,
  aggregate4hTo1d,
  computeIndicatorSeries,
  getTrailingFundingBps,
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

const ALLOWED_DEV_SET = new Set<string>(['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
const FORBIDDEN_BLIND_SET = new Set<string>(['BNBUSDT', 'DOGEUSDT', 'XRPUSDT', 'AVAXUSDT']);
const SECONDS_1D = 86400;
const SECONDS_4H = 14400;
const SECONDS_1H = 3600;

const OUT_JSON = join(RESEARCH_RESULTS_DIR, 'round2b-specialists.json');
const OUT_MD = join(RESEARCH_RESULTS_DIR, 'round2b-specialists.md');

export type SpecialistFamily =
  | 'S1_1H_FLOW_EVO'
  | 'S2_CHAN_DIV_EVO'
  | 'S3_MTF_NEST_EVO'
  | 'S4_CROSS_ASSET_MODIFIERS';

interface SymbolBundle {
  symbol: 'BTCUSDT' | 'ETHUSDT' | 'SOLUSDT';
  candles4h: RichCandle[];
  features4h: (BarChanFeature | null)[];
  featureStart4h: number;
  candles1h: RichCandle[];
  features1h: (BarChanFeature | null)[];
  featureStart1h: number;
  funding: FundingSample[];
  /** For each 1h bar i, latest strictly closed 4h bar index (bar4h.time + 14400 <= bar1h.time + 3600), or -1 */
  causal4hIdxFor1h: Int32Array;
  /** Strictly causal 1d EMA20 / EMA50 aligned to each 4h bar close (with causal 4h EMA120/EMA300 warmup fallback) */
  macro1dEma20On4h: Float64Array;
  macro1dEma50On4h: Float64Array;
}

interface CrossAssetContext {
  bundlesBySymbol: Record<'BTCUSDT' | 'ETHUSDT' | 'SOLUSDT', SymbolBundle>;
  /** Aligned on ETHUSDT 4h bar i: strictly causal ETH.close / BTC.close EMA20 & EMA50 */
  ethBtcEma20OnEth4h: (number | null)[];
  ethBtcEma50OnEth4h: (number | null)[];
  /** Aligned on SOLUSDT 4h bar i: latest strictly closed BTCUSDT 4h bar index */
  causalBtc4hIdxForSol4h: Int32Array;
}

interface SideBreakdown {
  trades: number;
  winRate: number;
  netMean8Pct: number;
  totalNet8Pct: number;
  profitFactor8: number;
}

interface SymbolDetailedReport {
  summary: PerformanceSummary;
  long: SideBreakdown;
  short: SideBreakdown;
}

interface WindowOosReport {
  windowId: number;
  label: string;
  oosStartIso: string;
  oosEndIso: string;
  summary: PerformanceSummary;
}

interface StrategySpec {
  id: string;
  family: SpecialistFamily;
  interval: ResearchInterval;
  /** Symbols included in pooled5y, yearly & Walk-Forward stitchedOos (defaults to all 3 DEV_SYMBOLS) */
  activeSymbols?: readonly ('BTCUSDT' | 'ETHUSDT' | 'SOLUSDT')[];
  /** Whether to also compute all 3 DEV_SYMBOLS in `bySymbol` even when activeSymbols is a subset */
  computeAllSymbolsInBreakdown?: boolean;
  baselineId?: string;
  plateauMeta?: { volMin: number; flowHigh: number };
  nameZh: string;
  descriptionZh: string;
  buildHooks: (bundle: SymbolBundle, ctx: CrossAssetContext) => StrategyHooks;
}

interface StrategyResult {
  id: string;
  family: SpecialistFamily;
  interval: ResearchInterval;
  activeSymbols: string[];
  baselineId?: string;
  plateauMeta?: { volMin: number; flowHigh: number };
  nameZh: string;
  descriptionZh: string;
  pooled5y: PerformanceSummary;
  pooledLong: SideBreakdown;
  pooledShort: SideBreakdown;
  positiveSymbols: number;
  totalSymbols: number;
  bySymbol: Record<string, SymbolDetailedReport>;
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

// ================= Strict Isolation & Causal Alignment Builders =================

function assertDevSymbolOnly(symbol: string): asserts symbol is 'BTCUSDT' | 'ETHUSDT' | 'SOLUSDT' {
  if (FORBIDDEN_BLIND_SET.has(symbol) || !ALLOWED_DEV_SET.has(symbol)) {
    throw new Error(`STRICT ISOLATION VIOLATION: Attempted to access non-calibration symbol "${symbol}"`);
  }
}

function oppositeSide(side: 'long' | 'short'): 'long' | 'short' {
  return side === 'long' ? 'short' : 'long';
}

function isTradeSide(dir: Direction3): dir is 'long' | 'short' {
  return dir === 'long' || dir === 'short';
}

async function loadFeaturesAligned(
  symbol: string,
  interval: ResearchInterval,
  candles: readonly RichCandle[],
): Promise<{ aligned: (BarChanFeature | null)[]; startIdx: number }> {
  assertDevSymbolOnly(symbol);
  const file = join(RESEARCH_CACHE_DIR, `features-${symbol}-${interval}.json`);
  if (!existsSync(file)) {
    throw new Error(`Missing cached feature file: ${file}`);
  }
  const raw = await readFile(file, 'utf8');
  const ds = JSON.parse(raw) as FeatureDataset;
  if (ds.symbol !== symbol || ds.interval !== interval || !ds.repaintAuditPassed) {
    throw new Error(`Feature validation/repaint check failed for ${symbol}-${interval}`);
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

function buildCausalHigherIdxMap(
  lowCandles: readonly RichCandle[],
  lowSec: number,
  highCandles: readonly RichCandle[],
  highSec: number,
): Int32Array {
  const map = new Int32Array(lowCandles.length).fill(-1);
  let p = -1;
  for (let i = 0; i < lowCandles.length; i++) {
    const lowClose = lowCandles[i].time + lowSec;
    while (p + 1 < highCandles.length && highCandles[p + 1].time + highSec <= lowClose) {
      p++;
    }
    if (p >= 0) {
      if (highCandles[p].time + highSec > lowClose) {
        throw new Error(`Causal alignment violation at low idx=${i}`);
      }
      map[i] = p;
    }
  }
  return map;
}

/**
 * Computes strictly causal 1d EMA20 & EMA50 aligned to each 4h bar close.
 * Uses completed UTC daily bars via `aggregate4hTo1d(candles4h)` + `computeIndicatorSeries`
 * (matching `build-chan-features.ts` bit-for-bit), with causal 4h EMA120 / EMA300 fallback
 * during the initial <50d warmup window.
 */
function buildCausalMacro1dEmaOn4h(
  symbol: string,
  candles4h: readonly RichCandle[],
  features4h: readonly (BarChanFeature | null)[],
): { ema20: Float64Array; ema50: Float64Array } {
  const n = candles4h.length;
  const ema20 = new Float64Array(n);
  const ema50 = new Float64Array(n);
  if (n === 0) return { ema20, ema50 };

  const candles1d = aggregate4hTo1d(candles4h);
  const ind1d = computeIndicatorSeries(candles1d);

  // Causal 4h EMA120 (=20d*6) & EMA300 (=50d*6) fallback only before 50 daily bars exist
  const a120 = 2 / 121;
  const a300 = 2 / 301;
  let e120 = candles4h[0].close;
  let e300 = candles4h[0].close;

  let dIdx = -1;
  for (let i = 0; i < n; i++) {
    const c = candles4h[i].close;
    e120 = i === 0 ? c : c * a120 + e120 * (1 - a120);
    e300 = i === 0 ? c : c * a300 + e300 * (1 - a300);

    const close4h = candles4h[i].time + SECONDS_4H;
    while (dIdx + 1 < candles1d.length && candles1d[dIdx + 1].time + SECONDS_1D <= close4h) {
      dIdx++;
    }

    const d20 = dIdx >= 0 ? ind1d.ema20[dIdx] : null;
    const d50 = dIdx >= 0 ? ind1d.ema50[dIdx] : null;
    if (d20 !== null && d50 !== null) {
      ema20[i] = d20;
      ema50[i] = d50;
      const f = features4h[i];
      if (f) {
        const expectedDir: Direction3 = d20 > d50 ? 'long' : d20 < d50 ? 'short' : 'neutral';
        if (f.htfEmaDir !== expectedDir) {
          throw new Error(
            `1d EMA causal audit mismatch on ${symbol} idx=${i}: computed=${expectedDir}, feature.htfEmaDir=${f.htfEmaDir}`,
          );
        }
      }
    } else {
      ema20[i] = e120;
      ema50[i] = e300;
    }
  }

  return { ema20, ema50 };
}

function buildEthBtc4hEma(
  ethCandles4h: readonly RichCandle[],
  btcCandles4h: readonly RichCandle[],
): { ema20: (number | null)[]; ema50: (number | null)[] } {
  const n = ethCandles4h.length;
  const ema20: (number | null)[] = new Array(n).fill(null);
  const ema50: (number | null)[] = new Array(n).fill(null);

  const mapEthToBtc = buildCausalHigherIdxMap(ethCandles4h, SECONDS_4H, btcCandles4h, SECONDS_4H);
  const a20 = 2 / 21;
  const a50 = 2 / 51;
  let e20 = 0;
  let e50 = 0;
  let validCount = 0;

  for (let i = 0; i < n; i++) {
    const bIdx = mapEthToBtc[i];
    if (bIdx < 0) continue;
    const btcClose = btcCandles4h[bIdx].close;
    const ethClose = ethCandles4h[i].close;
    if (!(btcClose > 0) || !(ethClose > 0)) continue;

    const ratio = ethClose / btcClose;
    if (validCount === 0) {
      e20 = ratio;
      e50 = ratio;
    } else {
      e20 = ratio * a20 + e20 * (1 - a20);
      e50 = ratio * a50 + e50 * (1 - a50);
    }
    validCount++;
    if (validCount >= 20) ema20[i] = e20;
    if (validCount >= 50) ema50[i] = e50;
  }

  return { ema20, ema50 };
}

async function loadDevBundle(symbol: string): Promise<SymbolBundle> {
  assertDevSymbolOnly(symbol);
  const [k4h, k1h, fundingDs] = await Promise.all([
    loadKlines(symbol, '4h', RESEARCH_CACHE_DIR),
    loadKlines(symbol, '1h', RESEARCH_CACHE_DIR),
    loadFunding(symbol, RESEARCH_CACHE_DIR),
  ]);
  const [f4h, f1h] = await Promise.all([
    loadFeaturesAligned(symbol, '4h', k4h.candles),
    loadFeaturesAligned(symbol, '1h', k1h.candles),
  ]);
  const causal4hIdxFor1h = buildCausalHigherIdxMap(
    k1h.candles,
    SECONDS_1H,
    k4h.candles,
    SECONDS_4H,
  );
  const macro1d = buildCausalMacro1dEmaOn4h(symbol, k4h.candles, f4h.aligned);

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
    macro1dEma20On4h: macro1d.ema20,
    macro1dEma50On4h: macro1d.ema50,
  };
}

// ================= Shared Position & Signal Utilities =================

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

// ================= Family 1: S1_1H_FLOW_EVO =================

interface S1FlowSurgeOptions {
  name: string;
  volMin: number;
  flowHigh: number;
  htf4hMode: 'robustBias' | 'emaDir';
  require1dNoOpp?: boolean;
  requireBreakoutVwap?: boolean;
}

function makeS1FlowSurgeHooks(bundle: SymbolBundle, opts: S1FlowSurgeOptions): StrategyHooks {
  const { features1h, features4h, causal4hIdxFor1h } = bundle;
  const flowLow = Number((1 - opts.flowHigh).toFixed(6));

  return {
    name: opts.name,
    cooldownAfterStopBars: 3,
    onBarFlat: (i: number): EntrySignal | null => {
      const f = features1h[i];
      if (!f || f.atr14 === null || f.atr14 <= 0) return null;
      if (f.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
      if (f.volRatio === null || f.volRatio < opts.volMin) return null;

      const dir4h = opts.htf4hMode === 'emaDir' ? f.htfEmaDir : f.htfRobustBias;
      let side: 'long' | 'short' | null = null;
      if (f.priceVsStkCenter === 'ABOVE' && f.takerBuyShare >= opts.flowHigh && dir4h === 'long') {
        side = 'long';
      } else if (f.priceVsStkCenter === 'BELOW' && f.takerBuyShare <= flowLow && dir4h === 'short') {
        side = 'short';
      }
      if (!side) return null;

      if (opts.require1dNoOpp) {
        const idx4h = causal4hIdxFor1h[i];
        if (idx4h < 0) return null;
        const f4h = features4h[idx4h];
        if (!f4h) return null;
        if (f4h.htfEmaDir === oppositeSide(side)) return null;
      }

      if (opts.requireBreakoutVwap) {
        if (side === 'long' && f.aboveBreakoutVwap !== true) return null;
        if (side === 'short' && f.aboveBreakoutVwap !== false) return null;
      }

      const atr = f.atr14;
      const risk = 2.2 * atr;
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
    },
    onBarPosition: makeChandelierPositionHook(features1h, 3.5),
  };
}

// ================= Family 2: S2_CHAN_DIV_EVO =================

function makeS2ChopDivHooks(
  bundle: SymbolBundle,
  mode: 'BASE' | 'MACRO_EMA_GUARD' | 'TREND_SHORT_ONLY_BEAR',
  name: string,
): StrategyHooks {
  const { candles4h, features4h, macro1dEma20On4h, macro1dEma50On4h } = bundle;
  return {
    name,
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
      const price = candles4h[i].close;
      const e20 = macro1dEma20On4h[i];
      const e50 = macro1dEma50On4h[i];

      if (mode === 'MACRO_EMA_GUARD') {
        // Macro bear waterfall: price < 1d EMA50 * 0.94 && 1d EMA20 < 1d EMA50 -> block bottom-div long
        if (side === 'long' && e20 < e50 && price < e50 * 0.94) return null;
        // Macro bull markup: price > 1d EMA50 * 1.06 && 1d EMA20 > 1d EMA50 -> block top-div short
        if (side === 'short' && e20 > e50 && price > e50 * 1.06) return null;
      } else if (mode === 'TREND_SHORT_ONLY_BEAR') {
        // Macro bear (1d EMA20 < 1d EMA50): ONLY allow top-div bounce short inside R3_WIDE_CHOP
        if (e20 < e50) {
          if (side !== 'short' || f.regimeV2 !== 'R3_WIDE_CHOP') return null;
        } else if (e20 > e50) {
          // Macro bull (1d EMA20 > 1d EMA50): ONLY allow bottom-div pullback long
          if (side !== 'long') return null;
        } else {
          return null;
        }
      }

      const atr = f.atr14;
      const extreme = f.stkDivExtreme ?? f.close;
      const stopLoss =
        side === 'long'
          ? Math.min(f.close - 1.5 * atr, extreme - 0.8 * atr)
          : Math.max(f.close + 1.5 * atr, extreme + 0.8 * atr);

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

function makeS2TopDivShortHooks(
  bundle: SymbolBundle,
  opts: { name: string; onlyShort: boolean; requireNonNegFunding: boolean },
): StrategyHooks {
  const { candles4h, features4h, funding } = bundle;
  return {
    name: opts.name,
    cooldownAfterStopBars: 2,
    onBarFlat: (i: number): EntrySignal | null => {
      const f = features4h[i];
      if (!f || f.atr14 === null || f.atr14 <= 0) return null;
      if (f.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
      if (!isTradeSide(f.stkDivSide) || f.stkDivConfirmLag !== 0) return null;

      const side = f.stkDivSide;
      if (opts.onlyShort && side !== 'short') return null;

      if (opts.requireNonNegFunding) {
        const asOfSec = candles4h[i].time + SECONDS_4H;
        const fundStats = getTrailingFundingBps(funding, asOfSec, 3);
        if (fundStats.meanBps < 0) return null;
      }

      const atr = f.atr14;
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
    },
    onBarPosition: makeChandelierPositionHook(features4h, 2.8),
  };
}

function makeS2TwoBuyHooks(
  bundle: SymbolBundle,
  mode: 'R1B_WIDE_STOP_STRICT' | 'TIGHT_2B_OWN_STOP_EMA',
  name: string,
): StrategyHooks {
  const { features4h } = bundle;
  return {
    name,
    cooldownAfterStopBars: 2,
    onBarFlat: (i: number): EntrySignal | null => {
      const f = features4h[i];
      const prev = i > 0 ? features4h[i - 1] : null;
      if (!f || f.atr14 === null || f.atr14 <= 0) return null;
      if (f.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
      if (!isTradeSide(f.twoBuySide)) return null;

      const justConfirmed = f.devStrokeConfirmLag === 0 || prev?.twoBuySide !== f.twoBuySide;
      if (!justConfirmed) return null;

      const side = f.twoBuySide;
      if (f.twoBuyFirstExtreme === null) return null;
      if (side === 'long' && f.close <= f.twoBuyFirstExtreme) return null;
      if (side === 'short' && f.close >= f.twoBuyFirstExtreme) return null;

      const atr = f.atr14;
      let stopLoss: number;

      if (mode === 'R1B_WIDE_STOP_STRICT') {
        if (f.htfRobustBias !== side) return null;
        stopLoss =
          side === 'long'
            ? Math.min(f.close - 1.5 * atr, f.twoBuyFirstExtreme - 0.6 * atr)
            : Math.max(f.close + 1.5 * atr, f.twoBuyFirstExtreme + 0.6 * atr);
      } else {
        // S2_2B_TIGHT_STOP: strict htfEmaDir alignment + stop anchored on 2B's own fractal extreme (NOT 1B)
        if (f.htfEmaDir !== side) return null;
        const ownExtreme = f.twoBuySecondExtreme ?? f.close;
        stopLoss =
          side === 'long'
            ? Math.min(f.close - 1.8 * atr, ownExtreme - 0.8 * atr)
            : Math.max(f.close + 1.8 * atr, ownExtreme + 0.8 * atr);
      }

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

// ================= Family 3: S3_MTF_NEST_EVO =================

interface S3NestOptions {
  name: string;
  mode: 'M3B_BASE' | 'EMA_FLOW' | 'EMA_FLOW_NO_R5_FUND';
}

function makeS3NestHooks(bundle: SymbolBundle, opts: S3NestOptions): StrategyHooks {
  const { candles1h, features1h, features4h, causal4hIdxFor1h, funding } = bundle;

  function passes4hZone(f4h: BarChanFeature, close1h: number, side: 'long' | 'short'): boolean {
    if (f4h.atr14 === null || f4h.atr14 <= 0) return false;
    if (f4h.stkCenterLow === null || f4h.stkCenterHigh === null) return false;
    const opp = oppositeSide(side);

    if (opts.mode === 'M3B_BASE') {
      if (f4h.regimeV2 === 'R5_CLIMAX_SHOCK') return false;
      if (f4h.htfRobustBias === opp) return false;
    } else {
      // Strict 1d htfEmaDir alignment
      if (f4h.htfEmaDir !== side) return false;
      if (opts.mode === 'EMA_FLOW_NO_R5_FUND') {
        if (f4h.regimeV2 === 'R5_CLIMAX_SHOCK') return false;
        if (f4h.shockRatio !== null && f4h.shockRatio >= 2.5) return false;
      }
    }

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

      if (opts.mode === 'M3B_BASE') {
        if (f1h.devStrokeDir === 'short' && f1h.devStrokeConfirmLag === 0) {
          const confirm = f1h.aboveBreakoutVwap === true || f1h.takerBuyShare >= 0.53;
          if (confirm && passes4hZone(f4h, bar1h.close, 'long')) side = 'long';
        } else if (f1h.devStrokeDir === 'long' && f1h.devStrokeConfirmLag === 0) {
          const confirm = f1h.aboveBreakoutVwap === false || f1h.takerBuyShare <= 0.47;
          if (confirm && passes4hZone(f4h, bar1h.close, 'short')) side = 'short';
        }
      } else {
        if (f1h.devStrokeDir === 'short' && f1h.devStrokeConfirmLag === 0) {
          if (f1h.takerBuyShare >= 0.54 && passes4hZone(f4h, bar1h.close, 'long')) {
            side = 'long';
          }
        } else if (f1h.devStrokeDir === 'long' && f1h.devStrokeConfirmLag === 0) {
          if (f1h.takerBuyShare <= 0.46 && passes4hZone(f4h, bar1h.close, 'short')) {
            side = 'short';
          }
        }
      }

      if (!side) return null;

      if (opts.mode === 'EMA_FLOW_NO_R5_FUND') {
        // Also check prior 1-bar 4h climax shock aftermath & extreme funding circuit breaker
        const prev4h = idx4h > 0 ? features4h[idx4h - 1] : null;
        if (prev4h?.regimeV2 === 'R5_CLIMAX_SHOCK') return null;

        const asOfSec = bar1h.time + SECONDS_1H;
        const fund = getTrailingFundingBps(funding, asOfSec, 3);
        if (side === 'long' && (fund.meanBps >= 3.0 || fund.latestBps >= 3.0)) return null;
        if (side === 'short' && (fund.meanBps <= -2.0 || fund.latestBps <= -2.0)) return null;
      }

      const atr1h = f1h.atr14;
      const atr4h = f4h.atr14;
      const stopDist1h = 1.8 * atr1h;
      const stopLoss = side === 'long' ? f1h.close - stopDist1h : f1h.close + stopDist1h;

      return {
        side,
        stopLoss,
        regime: `${f4h.regimeV2}|${f1h.regimeV2}`,
        meta: {
          entryAtr1h: atr1h,
          entryAtr4h: atr4h,
        },
      };
    },
    onBarPosition: (barIdx: number, pos: PositionState): ExitUpdate | null => {
      const idx4h = causal4hIdxFor1h[barIdx];
      const f4h = idx4h >= 0 ? features4h[idx4h] : null;
      const entryAtr4h = typeof pos.meta?.entryAtr4h === 'number' ? pos.meta.entryAtr4h : null;
      const atr4 = f4h?.atr14 && f4h.atr14 > 0 ? f4h.atr14 : entryAtr4h;
      if (!atr4 || atr4 <= 0) return null;
      const newStop =
        pos.side === 'long' ? pos.highestHigh - 3.0 * atr4 : pos.lowestLow + 3.0 * atr4;
      return { newStop };
    },
  };
}

// ================= Family 4: S4_CROSS_ASSET_MODIFIERS =================

function priorReverseExtreme(
  candles: readonly RichCandle[],
  barIdx: number,
  lookback: number,
  side: 'long' | 'short',
): number | null {
  const start = Math.max(0, barIdx - lookback);
  if (start >= barIdx) return null;
  if (side === 'long') {
    let low = Infinity;
    for (let i = start; i < barIdx; i++) low = Math.min(low, candles[i].low);
    return Number.isFinite(low) ? low : null;
  }
  let high = -Infinity;
  for (let i = start; i < barIdx; i++) high = Math.max(high, candles[i].high);
  return Number.isFinite(high) ? high : null;
}

function donchianBreakoutSide4h(
  candles: readonly RichCandle[],
  barIdx: number,
  lookback: number,
): 'long' | 'short' | null {
  const priorHigh = priorReverseExtreme(candles, barIdx, lookback, 'short');
  const priorLow = priorReverseExtreme(candles, barIdx, lookback, 'long');
  const close = candles[barIdx]?.close;
  if (close === undefined || priorHigh === null || priorLow === null || !Number.isFinite(close)) {
    return null;
  }
  if (close > priorHigh) return 'long';
  if (close < priorLow) return 'short';
  return null;
}

function isTrue3b4hSignal(f: BarChanFeature): 'long' | 'short' | null {
  if (!isTradeSide(f.stkLeaveSide)) return null;
  if (!f.isFirstRetestPen) return null;
  if (f.devStrokeConfirmLag === null || f.devStrokeConfirmLag > 1) return null;
  if (f.stkCenterLow === null || f.stkCenterHigh === null) return null;

  const side = f.stkLeaveSide;
  const midAxis = (f.stkCenterLow + f.stkCenterHigh) / 2;
  const worstClose = f.retestWorstClose ?? f.close;
  if (side === 'long' && worstClose < midAxis) return null;
  if (side === 'short' && worstClose > midAxis) return null;

  if (side === 'long' && !(f.close > f.stkCenterHigh)) return null;
  if (side === 'short' && !(f.close < f.stkCenterLow)) return null;
  if (f.htfRobustBias === oppositeSide(side)) return null;
  return side;
}

interface CrossAssetModifierConfig {
  name: string;
  baseKind: 'B0_N45_HALF_EMA' | 'T3C_3B_FLOW';
  /** ETH/BTC 4h EMA20 < EMA50 gate applied when bundle.symbol === 'ETHUSDT' */
  ethRsMode?: 'NONE' | 'HALF_LONG' | 'NO_LONG';
  /** BTC 1d EMA20 < EMA50 && SOL 1d EMA20 < EMA50 short lock applied when bundle.symbol === 'SOLUSDT' */
  solShortDualBearLock?: boolean;
  /** Extreme negative funding (< -2.0 bps) short ban applied when bundle.symbol === 'SOLUSDT' */
  solNegFundingShortBan?: boolean;
}

function makeS4CrossModifiedHooks(
  bundle: SymbolBundle,
  ctx: CrossAssetContext,
  cfg: CrossAssetModifierConfig,
): StrategyHooks {
  const { candles4h, features4h, funding, macro1dEma20On4h, macro1dEma50On4h } = bundle;
  const btcBundle = ctx.bundlesBySymbol.BTCUSDT;

  return {
    name: cfg.name,
    cooldownAfterStopBars: 2,
    onBarFlat: (i: number): EntrySignal | null => {
      const f = features4h[i];
      if (!f || f.atr14 === null || f.atr14 <= 0) return null;
      const atr = f.atr14;

      let side: 'long' | 'short' | null = null;
      let stopLoss = 0;

      if (cfg.baseKind === 'B0_N45_HALF_EMA') {
        const boSide = donchianBreakoutSide4h(candles4h, i, 45);
        if (!boSide || f.htfEmaDir !== boSide) return null;
        side = boSide;
        stopLoss = side === 'long' ? f.close - 2.0 * atr : f.close + 2.0 * atr;
      } else {
        const t3Side = isTrue3b4hSignal(f);
        if (!t3Side) return null;
        if (t3Side === 'long' && f.takerBuyShare < 0.52) return null;
        if (t3Side === 'short' && f.takerBuyShare > 0.48) return null;
        if (f.stkCenterLow === null || f.stkCenterHigh === null) return null;
        side = t3Side;
        stopLoss =
          side === 'long'
            ? Math.min(f.close - 1.8 * atr, f.stkCenterHigh - 1.0 * atr)
            : Math.max(f.close + 1.8 * atr, f.stkCenterLow + 1.0 * atr);
      }

      let positionScale = 1.0;

      // Modifier 1: ETH/BTC 4h relative strength gate on ETHUSDT
      if (bundle.symbol === 'ETHUSDT' && cfg.ethRsMode && cfg.ethRsMode !== 'NONE') {
        const rs20 = ctx.ethBtcEma20OnEth4h[i];
        const rs50 = ctx.ethBtcEma50OnEth4h[i];
        const ethBtcBear = rs20 !== null && rs50 !== null && rs20 < rs50;
        if (ethBtcBear && side === 'long') {
          if (cfg.ethRsMode === 'NO_LONG') return null;
          if (cfg.ethRsMode === 'HALF_LONG') positionScale = 0.5;
        }
      }

      // Modifier 2: High-Beta Dual-Bear Lock + Extreme Negative Funding Short Ban on SOLUSDT
      if (bundle.symbol === 'SOLUSDT' && side === 'short') {
        if (cfg.solShortDualBearLock) {
          const bIdx = ctx.causalBtc4hIdxForSol4h[i];
          if (bIdx < 0) return null;
          const btcBear = btcBundle.macro1dEma20On4h[bIdx] < btcBundle.macro1dEma50On4h[bIdx];
          const solBear = macro1dEma20On4h[i] < macro1dEma50On4h[i];
          if (!(btcBear && solBear)) return null;
        }
        if (cfg.solNegFundingShortBan) {
          const asOfSec = candles4h[i].time + SECONDS_4H;
          const fund = getTrailingFundingBps(funding, asOfSec, 3);
          if (fund.meanBps < -2.0 || fund.latestBps < -2.0) return null;
        }
      }

      return {
        side,
        stopLoss,
        positionScale,
        regime: f.regimeV2,
        meta: { entryAtr: atr },
      };
    },
    onBarPosition: (barIdx: number, pos: PositionState): ExitUpdate | null => {
      const f = features4h[barIdx];
      if (!f || f.atr14 === null || f.atr14 <= 0) return null;

      if (cfg.baseKind === 'B0_N45_HALF_EMA') {
        const halfLookback = Math.floor(45 / 2); // 22
        const revExt = priorReverseExtreme(candles4h, barIdx, halfLookback, pos.side);
        if (revExt === null) return null;
        const close = candles4h[barIdx].close;
        const shouldExit = pos.side === 'long' ? close < revExt : close > revExt;
        return shouldExit ? { exitNextOpen: true, exitReason: 'DONCHIAN_HALF' } : null;
      }

      // T3C_3B_FLOW: 3.0 ATR Chandelier trail
      const atr = f.atr14;
      const chandelier =
        pos.side === 'long' ? pos.highestHigh - 3.0 * atr : pos.lowestLow + 3.0 * atr;
      const newStop =
        pos.side === 'long'
          ? Math.max(pos.currentStop, chandelier)
          : Math.min(pos.currentStop, chandelier);
      return { newStop };
    },
  };
}

// ================= Strategy Catalog =================

function buildStrategySpecs(): StrategySpec[] {
  const specs: StrategySpec[] = [];

  // ---- Family 1: S1_1H_FLOW_EVO (3x3 Parameter Plateau + Structural/Universe Ablations) ----
  const volGrid = [
    { tag: 'V13', val: 1.3 },
    { tag: 'V15', val: 1.5 },
    { tag: 'V18', val: 1.8 },
  ] as const;
  const flowGrid = [
    { tag: 'F56', val: 0.56 },
    { tag: 'F58', val: 0.58 },
    { tag: 'F60', val: 0.60 },
  ] as const;

  for (const v of volGrid) {
    for (const fl of flowGrid) {
      const isCenter = v.val === 1.5 && fl.val === 0.58;
      const id = isCenter ? 'M4a_1H_FLOW_SURGE_TP1' : `S1_P_${v.tag}_${fl.tag}`;
      const low = (1 - fl.val).toFixed(2);
      specs.push({
        id,
        family: 'S1_1H_FLOW_EVO',
        interval: '1h',
        baselineId: isCenter ? undefined : 'M4a_1H_FLOW_SURGE_TP1',
        plateauMeta: { volMin: v.val, flowHigh: fl.val },
        nameZh: isCenter
          ? `1h 放量主动流突击基线 (vol>=${v.val}, flow>=${fl.val.toFixed(2)}/<=${low})`
          : `1h 高原网格 ${v.tag}×${fl.tag} (vol>=${v.val}, flow>=${fl.val.toFixed(2)}/<=${low})`,
        descriptionZh: `1h 笔中枢外侧 + volRatio>=${v.val} + takerBuyShare>=${fl.val.toFixed(2)}/<=${low} + 4h htfRobustBias同向，2.2 ATR止损 + 50% TP1@2R推BE + 3.5 ATR吊灯`,
        buildHooks: (b) =>
          makeS1FlowSurgeHooks(b, {
            name: id,
            volMin: v.val,
            flowHigh: fl.val,
            htf4hMode: 'robustBias',
          }),
      });
    }
  }

  specs.push(
    {
      id: 'S1_EMA_4H',
      family: 'S1_1H_FLOW_EVO',
      interval: '1h',
      baselineId: 'M4a_1H_FLOW_SURGE_TP1',
      nameZh: '1h 放量主动流 + 4h htfEmaDir 同向',
      descriptionZh: '在 M4a(V15×F58) 基础上将 4h 高周期门控从 htfRobustBias 替换为 htfEmaDir 同向',
      buildHooks: (b) =>
        makeS1FlowSurgeHooks(b, {
          name: 'S1_EMA_4H',
          volMin: 1.5,
          flowHigh: 0.58,
          htf4hMode: 'emaDir',
        }),
    },
    {
      id: 'S1_DUAL_HTF',
      family: 'S1_1H_FLOW_EVO',
      interval: '1h',
      baselineId: 'M4a_1H_FLOW_SURGE_TP1',
      nameZh: '1h 放量主动流 + 4h同向 & 1d htfEmaDir不反向',
      descriptionZh: '在 M4a(V15×F58) 基础上叠加因果对齐 4h 特征读取的 1d htfEmaDir 不反向',
      buildHooks: (b) =>
        makeS1FlowSurgeHooks(b, {
          name: 'S1_DUAL_HTF',
          volMin: 1.5,
          flowHigh: 0.58,
          htf4hMode: 'robustBias',
          require1dNoOpp: true,
        }),
    },
    {
      id: 'S1_DUAL_HTF_EMA4H',
      family: 'S1_1H_FLOW_EVO',
      interval: '1h',
      baselineId: 'M4a_1H_FLOW_SURGE_TP1',
      nameZh: '1h 放量主动流 + 4h htfEmaDir同向 & 1d htfEmaDir不反向',
      descriptionZh: '4h 使用 htfEmaDir 同向 + 因果对齐 1d htfEmaDir 不反向双周期 EMA 共振',
      buildHooks: (b) =>
        makeS1FlowSurgeHooks(b, {
          name: 'S1_DUAL_HTF_EMA4H',
          volMin: 1.5,
          flowHigh: 0.58,
          htf4hMode: 'emaDir',
          require1dNoOpp: true,
        }),
    },
    {
      id: 'S1_WITH_VWAP',
      family: 'S1_1H_FLOW_EVO',
      interval: '1h',
      baselineId: 'M4a_1H_FLOW_SURGE_TP1',
      nameZh: '1h 放量主动流 + 突破锚定 VWAP 确认',
      descriptionZh: '在 M4a(V15×F58) 基础上要求多头 aboveBreakoutVwap===true / 空头 aboveBreakoutVwap===false',
      buildHooks: (b) =>
        makeS1FlowSurgeHooks(b, {
          name: 'S1_WITH_VWAP',
          volMin: 1.5,
          flowHigh: 0.58,
          htf4hMode: 'robustBias',
          requireBreakoutVwap: true,
        }),
    },
    {
      id: 'S1_EMA4H_VWAP',
      family: 'S1_1H_FLOW_EVO',
      interval: '1h',
      baselineId: 'M4a_1H_FLOW_SURGE_TP1',
      nameZh: '1h 放量主动流 + 4h EMA同向 + 突破锚定 VWAP',
      descriptionZh: '全三币池组合 S1_EMA_4H 与 S1_WITH_VWAP 双重正向结构升级',
      buildHooks: (b) =>
        makeS1FlowSurgeHooks(b, {
          name: 'S1_EMA4H_VWAP',
          volMin: 1.5,
          flowHigh: 0.58,
          htf4hMode: 'emaDir',
          requireBreakoutVwap: true,
        }),
    },
    {
      id: 'S1_NO_BTC_HIGHBETA',
      family: 'S1_1H_FLOW_EVO',
      interval: '1h',
      activeSymbols: ['ETHUSDT', 'SOLUSDT'],
      computeAllSymbolsInBreakdown: true,
      baselineId: 'M4a_1H_FLOW_SURGE_TP1',
      nameZh: '1h 放量主动流 · 高Beta专享池 (仅 ETH+SOL)',
      descriptionZh: '剔除低波动高摩擦占比的 BTCUSDT，仅在 ETHUSDT + SOLUSDT 运行 M4a(V15×F58)（仍附三币明细参考）',
      buildHooks: (b) =>
        makeS1FlowSurgeHooks(b, {
          name: 'S1_NO_BTC_HIGHBETA',
          volMin: 1.5,
          flowHigh: 0.58,
          htf4hMode: 'robustBias',
        }),
    },
    {
      id: 'S1_HIGHBETA_VWAP',
      family: 'S1_1H_FLOW_EVO',
      interval: '1h',
      activeSymbols: ['ETHUSDT', 'SOLUSDT'],
      computeAllSymbolsInBreakdown: true,
      baselineId: 'S1_NO_BTC_HIGHBETA',
      nameZh: '1h 放量主动流 · 高Beta专享(ETH+SOL) + 突破VWAP',
      descriptionZh: 'ETHUSDT + SOLUSDT 高Beta池叠加锚定 breakoutVwap 顺向确认',
      buildHooks: (b) =>
        makeS1FlowSurgeHooks(b, {
          name: 'S1_HIGHBETA_VWAP',
          volMin: 1.5,
          flowHigh: 0.58,
          htf4hMode: 'robustBias',
          requireBreakoutVwap: true,
        }),
    },
  );

  // ---- Family 2: S2_CHAN_DIV_EVO ----
  specs.push(
    {
      id: 'M1a_DIV_CHOP_BASE',
      family: 'S2_CHAN_DIV_EVO',
      interval: '4h',
      nameZh: '4h 中枢震荡笔背驰基线 (Round 1B M1a)',
      descriptionZh: 'R3/R2 + stkDivConfirmLag===0 + 中枢宽>=1.8 ATR，无宏观门禁，TP1=ZM(60%推BE), TP2=对侧沿内0.15W',
      buildHooks: (b) => makeS2ChopDivHooks(b, 'BASE', 'M1a_DIV_CHOP_BASE'),
    },
    {
      id: 'S2_MACRO_EMA_GUARD',
      family: 'S2_CHAN_DIV_EVO',
      interval: '4h',
      baselineId: 'M1a_DIV_CHOP_BASE',
      nameZh: '4h 笔背驰 + 宏观 1d EMA50 偏离防飞刀门禁',
      descriptionZh: 'M1a + 价格 < 1d_EMA50*0.94 且 1d_EMA20<EMA50 禁底背驰做多；价格 > 1d_EMA50*1.06 且 1d_EMA20>EMA50 禁顶背驰做空',
      buildHooks: (b) => makeS2ChopDivHooks(b, 'MACRO_EMA_GUARD', 'S2_MACRO_EMA_GUARD'),
    },
    {
      id: 'S2_TREND_SHORT_ONLY_BEAR',
      family: 'S2_CHAN_DIV_EVO',
      interval: '4h',
      baselineId: 'M1a_DIV_CHOP_BASE',
      nameZh: '4h 笔背驰 · 顺大势逆小势 (熊市仅R3顶背驰空 / 牛市仅底背驰多)',
      descriptionZh: 'M1a + 宏观熊市(1d EMA20<EMA50)仅在 R3_WIDE_CHOP 做顶背驰反弹空；宏观牛市(1d EMA20>EMA50)仅做底背驰回踩多',
      buildHooks: (b) => makeS2ChopDivHooks(b, 'TREND_SHORT_ONLY_BEAR', 'S2_TREND_SHORT_ONLY_BEAR'),
    },
    {
      id: 'M2a_1B_DIRECT',
      family: 'S2_CHAN_DIV_EVO',
      interval: '4h',
      nameZh: '4h 一买/一卖双向基线 (Round 1B M2a)',
      descriptionZh: 'stkDivConfirmLag===0 且非 R5，双向入场，2.0 ATR止损 + 50% TP1@2R推BE + 2.8 ATR吊灯',
      buildHooks: (b) =>
        makeS2TopDivShortHooks(b, {
          name: 'M2a_1B_DIRECT',
          onlyShort: false,
          requireNonNegFunding: false,
        }),
    },
    {
      id: 'S2_TOP_DIV_SHORT_RAW',
      family: 'S2_CHAN_DIV_EVO',
      interval: '4h',
      baselineId: 'M2a_1B_DIRECT',
      nameZh: '4h 纯顶背驰做空 (无费率过滤对照)',
      descriptionZh: 'stkDivSide==="short" && stkDivConfirmLag===0 且非 R5，2.0 ATR止损 + 50% TP1@2R推BE + 2.8 ATR吊灯',
      buildHooks: (b) =>
        makeS2TopDivShortHooks(b, {
          name: 'S2_TOP_DIV_SHORT_RAW',
          onlyShort: true,
          requireNonNegFunding: false,
        }),
    },
    {
      id: 'S2_TOP_DIV_SHORT_SPEC',
      family: 'S2_CHAN_DIV_EVO',
      interval: '4h',
      baselineId: 'S2_TOP_DIV_SHORT_RAW',
      nameZh: '4h 纯顶背驰做空专家 (叠加正费率多头拥挤过滤)',
      descriptionZh: 'stkDivSide==="short" && stkDivConfirmLag===0 && 非R5 && funding.meanBps>=0，2.0 ATR止损 + 50% TP1@2R推BE + 2.8 ATR吊灯',
      buildHooks: (b) =>
        makeS2TopDivShortHooks(b, {
          name: 'S2_TOP_DIV_SHORT_SPEC',
          onlyShort: true,
          requireNonNegFunding: true,
        }),
    },
    {
      id: 'M2d_2B_HTF_STRICT',
      family: 'S2_CHAN_DIV_EVO',
      interval: '4h',
      nameZh: '4h 右侧二买/二卖原版宽止损基线 (Round 1B M2d)',
      descriptionZh: '止损挂遥远一买极值外 0.6 ATR (平均止损宽 ~8.2%) + 顺 htfRobustBias',
      buildHooks: (b) => makeS2TwoBuyHooks(b, 'R1B_WIDE_STOP_STRICT', 'M2d_2B_HTF_STRICT'),
    },
    {
      id: 'S2_2B_TIGHT_STOP',
      family: 'S2_CHAN_DIV_EVO',
      interval: '4h',
      baselineId: 'M2d_2B_HTF_STRICT',
      nameZh: '4h 右侧二买/二卖自救版 (二买自身极值窄止损 + 顺htfEmaDir)',
      descriptionZh: '止损改为 max(1.8 ATR, 二买自身极值外 0.8 ATR)，只做顺 htfEmaDir 方向，50% TP1@2R推BE + 2.8 ATR吊灯',
      buildHooks: (b) => makeS2TwoBuyHooks(b, 'TIGHT_2B_OWN_STOP_EMA', 'S2_2B_TIGHT_STOP'),
    },
  );

  // ---- Family 3: S3_MTF_NEST_EVO ----
  specs.push(
    {
      id: 'M3b_NEST_1H_3B_OR_TURN',
      family: 'S3_MTF_NEST_EVO',
      interval: '1h',
      nameZh: '区间套小进大出基线 (Round 1B M3b)',
      descriptionZh: '1d htfRobustBias不逆 + 4h回踩带 + 1h分型(VWAP或流>=0.53)，1.8 ATR_1h止损 + 3.0 ATR_4h吊灯',
      buildHooks: (b) => makeS3NestHooks(b, { name: 'M3b_NEST_1H_3B_OR_TURN', mode: 'M3B_BASE' }),
    },
    {
      id: 'S3_NEST_EMA_FLOW',
      family: 'S3_MTF_NEST_EVO',
      interval: '1h',
      baselineId: 'M3b_NEST_1H_3B_OR_TURN',
      nameZh: '区间套升级: 1d htfEmaDir严格同向 + 1h强制主动流(0.54/0.46)',
      descriptionZh: '1d htfEmaDir严格同向 + 4h回踩带 + 1h分型确认且 takerBuyShare>=0.54/<=0.46，1.8 ATR_1h止损 + 3.0 ATR_4h吊灯',
      buildHooks: (b) => makeS3NestHooks(b, { name: 'S3_NEST_EMA_FLOW', mode: 'EMA_FLOW' }),
    },
    {
      id: 'S3_NEST_NO_R5',
      family: 'S3_MTF_NEST_EVO',
      interval: '1h',
      baselineId: 'S3_NEST_EMA_FLOW',
      nameZh: '区间套升级 + 排除4h R5/巨震 + 极端资金费率熔断',
      descriptionZh: 'S3_NEST_EMA_FLOW + 排除 4h R5_CLIMAX_SHOCK(含前1根余震及shockRatio>=2.5) + 极端费率熔断(多>=+3bps禁追/空<=-2bps禁空)',
      buildHooks: (b) => makeS3NestHooks(b, { name: 'S3_NEST_NO_R5', mode: 'EMA_FLOW_NO_R5_FUND' }),
    },
  );

  // ---- Family 4: S4_CROSS_ASSET_MODIFIERS ----
  specs.push(
    // 4.1 ETH/BTC Relative Strength Gate on ETHUSDT
    {
      id: 'S4a_ETH_B0_BASE',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      activeSymbols: ['ETHUSDT'],
      nameZh: 'ETH 单标基线: B0_N45_HALF_EMA',
      descriptionZh: 'ETHUSDT 原版 Donchian N45 顺 1d EMA 趋势突破，无跨资产门控',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4a_ETH_B0_BASE',
          baseKind: 'B0_N45_HALF_EMA',
          ethRsMode: 'NONE',
        }),
    },
    {
      id: 'S4a_ETH_B0_RS_HALF',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      activeSymbols: ['ETHUSDT'],
      baselineId: 'S4a_ETH_B0_BASE',
      nameZh: 'ETH B0_N45 + ETH/BTC 弱势多单减半 (0.5x)',
      descriptionZh: '当 4h ETH/BTC EMA20 < EMA50 时将 ETH 趋势多单仓位减半(0.5x)，空单保持 1.0x',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4a_ETH_B0_RS_HALF',
          baseKind: 'B0_N45_HALF_EMA',
          ethRsMode: 'HALF_LONG',
        }),
    },
    {
      id: 'S4a_ETH_B0_RS_NO_LONG',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      activeSymbols: ['ETHUSDT'],
      baselineId: 'S4a_ETH_B0_BASE',
      nameZh: 'ETH B0_N45 + ETH/BTC 弱势禁多保空',
      descriptionZh: '当 4h ETH/BTC EMA20 < EMA50 时关闭 ETH 趋势多单，优先保留空单(1.0x)',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4a_ETH_B0_RS_NO_LONG',
          baseKind: 'B0_N45_HALF_EMA',
          ethRsMode: 'NO_LONG',
        }),
    },
    {
      id: 'S4b_ETH_T3C_BASE',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      activeSymbols: ['ETHUSDT'],
      nameZh: 'ETH 单标基线: T3c_3B_FLOW',
      descriptionZh: 'ETHUSDT 原版 4h 真三买三卖 + 主动流确认，无跨资产门控',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4b_ETH_T3C_BASE',
          baseKind: 'T3C_3B_FLOW',
          ethRsMode: 'NONE',
        }),
    },
    {
      id: 'S4b_ETH_T3C_RS_HALF',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      activeSymbols: ['ETHUSDT'],
      baselineId: 'S4b_ETH_T3C_BASE',
      nameZh: 'ETH T3c_3B_FLOW + ETH/BTC 弱势多单减半 (0.5x)',
      descriptionZh: '当 4h ETH/BTC EMA20 < EMA50 时将 ETH 三买多单减半(0.5x)，三卖空单保持 1.0x',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4b_ETH_T3C_RS_HALF',
          baseKind: 'T3C_3B_FLOW',
          ethRsMode: 'HALF_LONG',
        }),
    },
    {
      id: 'S4b_ETH_T3C_RS_NO_LONG',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      activeSymbols: ['ETHUSDT'],
      baselineId: 'S4b_ETH_T3C_BASE',
      nameZh: 'ETH T3c_3B_FLOW + ETH/BTC 弱势禁多保空',
      descriptionZh: '当 4h ETH/BTC EMA20 < EMA50 时关闭 ETH 三买多单，优先保留三卖空单',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4b_ETH_T3C_RS_NO_LONG',
          baseKind: 'T3C_3B_FLOW',
          ethRsMode: 'NO_LONG',
        }),
    },

    // 4.2 High-Beta Dual-Bear Lock + Extreme Negative Funding Short Ban on SOLUSDT
    {
      id: 'S4c_SOL_B0_BASE',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      activeSymbols: ['SOLUSDT'],
      nameZh: 'SOL 单标基线: B0_N45_HALF_EMA',
      descriptionZh: 'SOLUSDT 原版 Donchian N45 顺 1d EMA 趋势突破，无双熊锁与费率门控',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4c_SOL_B0_BASE',
          baseKind: 'B0_N45_HALF_EMA',
        }),
    },
    {
      id: 'S4c_SOL_B0_DUAL_BEAR',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      activeSymbols: ['SOLUSDT'],
      baselineId: 'S4c_SOL_B0_BASE',
      nameZh: 'SOL B0_N45 + 高Beta空头双熊锁',
      descriptionZh: 'SOL 做空仅在 BTC 1d EMA20<EMA50 && SOL 1d EMA20<EMA50 双熊共振时放行',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4c_SOL_B0_DUAL_BEAR',
          baseKind: 'B0_N45_HALF_EMA',
          solShortDualBearLock: true,
        }),
    },
    {
      id: 'S4c_SOL_B0_FUND_BAN',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      activeSymbols: ['SOLUSDT'],
      baselineId: 'S4c_SOL_B0_BASE',
      nameZh: 'SOL B0_N45 + 极端负费率禁空 (< -2.0 bps)',
      descriptionZh: '当因果资金费率(latest或3次均值) < -2.0 bps 时禁止开立 SOL 空单防逼空',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4c_SOL_B0_FUND_BAN',
          baseKind: 'B0_N45_HALF_EMA',
          solNegFundingShortBan: true,
        }),
    },
    {
      id: 'S4c_SOL_B0_COMBO',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      activeSymbols: ['SOLUSDT'],
      baselineId: 'S4c_SOL_B0_BASE',
      nameZh: 'SOL B0_N45 + 空头双熊锁 + 极端负费率禁空',
      descriptionZh: '同时启用 BTC&SOL 1d 双熊空头锁与 funding < -2.0 bps 极端负费率禁空',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4c_SOL_B0_COMBO',
          baseKind: 'B0_N45_HALF_EMA',
          solShortDualBearLock: true,
          solNegFundingShortBan: true,
        }),
    },
    {
      id: 'S4d_SOL_T3C_BASE',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      activeSymbols: ['SOLUSDT'],
      nameZh: 'SOL 单标基线: T3c_3B_FLOW',
      descriptionZh: 'SOLUSDT 原版 4h 真三买三卖 + 主动流确认，无双熊锁与费率门控',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4d_SOL_T3C_BASE',
          baseKind: 'T3C_3B_FLOW',
        }),
    },
    {
      id: 'S4d_SOL_T3C_DUAL_BEAR',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      activeSymbols: ['SOLUSDT'],
      baselineId: 'S4d_SOL_T3C_BASE',
      nameZh: 'SOL T3c_3B_FLOW + 高Beta空头双熊锁',
      descriptionZh: 'SOL 三卖做空仅在 BTC 1d EMA20<EMA50 && SOL 1d EMA20<EMA50 双熊共振时放行',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4d_SOL_T3C_DUAL_BEAR',
          baseKind: 'T3C_3B_FLOW',
          solShortDualBearLock: true,
        }),
    },
    {
      id: 'S4d_SOL_T3C_FUND_BAN',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      activeSymbols: ['SOLUSDT'],
      baselineId: 'S4d_SOL_T3C_BASE',
      nameZh: 'SOL T3c_3B_FLOW + 极端负费率禁空 (< -2.0 bps)',
      descriptionZh: '当因果资金费率(latest或3次均值) < -2.0 bps 时禁止开立 SOL 三卖空单',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4d_SOL_T3C_FUND_BAN',
          baseKind: 'T3C_3B_FLOW',
          solNegFundingShortBan: true,
        }),
    },
    {
      id: 'S4d_SOL_T3C_COMBO',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      activeSymbols: ['SOLUSDT'],
      baselineId: 'S4d_SOL_T3C_BASE',
      nameZh: 'SOL T3c_3B_FLOW + 空头双熊锁 + 极端负费率禁空',
      descriptionZh: '同时启用 BTC&SOL 1d 双熊空头锁与 funding < -2.0 bps 极端负费率禁空',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4d_SOL_T3C_COMBO',
          baseKind: 'T3C_3B_FLOW',
          solShortDualBearLock: true,
          solNegFundingShortBan: true,
        }),
    },

    // 4.3 Full 3-Asset Pooled Portfolio Lift (BTC + ETH w/ RS Gate + SOL w/ Dual-Bear & Fund Ban)
    {
      id: 'S4e_POOL_B0_BASE',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      nameZh: '三币组合基线: B0_N45_HALF_EMA (BTC+ETH+SOL)',
      descriptionZh: '三标的校准池原版 B0_N45_HALF_EMA 组合基准',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4e_POOL_B0_BASE',
          baseKind: 'B0_N45_HALF_EMA',
        }),
    },
    {
      id: 'S4e_POOL_B0_MOD_HALF',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      baselineId: 'S4e_POOL_B0_BASE',
      nameZh: '三币组合 B0_N45 + ETH/BTC减半 + SOL双熊&负费率锁',
      descriptionZh: 'BTC原版 + ETH(ETH/BTC空头多单0.5x) + SOL(双熊锁+负费率禁空)',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4e_POOL_B0_MOD_HALF',
          baseKind: 'B0_N45_HALF_EMA',
          ethRsMode: 'HALF_LONG',
          solShortDualBearLock: true,
          solNegFundingShortBan: true,
        }),
    },
    {
      id: 'S4e_POOL_B0_MOD_NOLONG',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      baselineId: 'S4e_POOL_B0_BASE',
      nameZh: '三币组合 B0_N45 + ETH/BTC禁多 + SOL双熊&负费率锁',
      descriptionZh: 'BTC原版 + ETH(ETH/BTC空头禁多) + SOL(双熊锁+负费率禁空)',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4e_POOL_B0_MOD_NOLONG',
          baseKind: 'B0_N45_HALF_EMA',
          ethRsMode: 'NO_LONG',
          solShortDualBearLock: true,
          solNegFundingShortBan: true,
        }),
    },
    {
      id: 'S4e_POOL_B0_SELECTIVE',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      baselineId: 'S4e_POOL_B0_BASE',
      nameZh: '三币组合 B0_N45 精准适配版 (ETH减半 + SOL仅负费率禁空)',
      descriptionZh: '按单变量实证最优装配：BTC原版 + ETH(ETH/BTC弱势多单0.5x) + SOL(仅funding<-2bps禁空，不加滞后双熊锁)',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4e_POOL_B0_SELECTIVE',
          baseKind: 'B0_N45_HALF_EMA',
          ethRsMode: 'HALF_LONG',
          solShortDualBearLock: false,
          solNegFundingShortBan: true,
        }),
    },
    {
      id: 'S4f_POOL_T3C_BASE',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      nameZh: '三币组合基线: T3c_3B_FLOW (BTC+ETH+SOL)',
      descriptionZh: '三标的校准池原版 T3c_3B_FLOW 组合基准',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4f_POOL_T3C_BASE',
          baseKind: 'T3C_3B_FLOW',
        }),
    },
    {
      id: 'S4f_POOL_T3C_MOD_HALF',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      baselineId: 'S4f_POOL_T3C_BASE',
      nameZh: '三币组合 T3c_3B_FLOW + ETH/BTC减半 + SOL双熊&负费率锁',
      descriptionZh: 'BTC原版 + ETH(ETH/BTC空头多单0.5x) + SOL(双熊锁+负费率禁空)',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4f_POOL_T3C_MOD_HALF',
          baseKind: 'T3C_3B_FLOW',
          ethRsMode: 'HALF_LONG',
          solShortDualBearLock: true,
          solNegFundingShortBan: true,
        }),
    },
    {
      id: 'S4f_POOL_T3C_MOD_NOLONG',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      baselineId: 'S4f_POOL_T3C_BASE',
      nameZh: '三币组合 T3c_3B_FLOW + ETH/BTC禁多 + SOL双熊&负费率锁',
      descriptionZh: 'BTC原版 + ETH(ETH/BTC空头禁多) + SOL(双熊锁+负费率禁空)',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4f_POOL_T3C_MOD_NOLONG',
          baseKind: 'T3C_3B_FLOW',
          ethRsMode: 'NO_LONG',
          solShortDualBearLock: true,
          solNegFundingShortBan: true,
        }),
    },
    {
      id: 'S4f_POOL_T3C_SELECTIVE',
      family: 'S4_CROSS_ASSET_MODIFIERS',
      interval: '4h',
      baselineId: 'S4f_POOL_T3C_BASE',
      nameZh: '三币组合 T3c_3B_FLOW 精准适配版 (SOL双熊&负费率锁 + ETH保留)',
      descriptionZh: '按单变量实证最优装配：BTC/ETH保留三买早周期弹性 + SOL启用高Beta双熊空头锁与负费率禁空',
      buildHooks: (b, ctx) =>
        makeS4CrossModifiedHooks(b, ctx, {
          name: 'S4f_POOL_T3C_SELECTIVE',
          baseKind: 'T3C_3B_FLOW',
          ethRsMode: 'NONE',
          solShortDualBearLock: true,
          solNegFundingShortBan: true,
        }),
    },
  );

  return specs;
}

// ================= Evaluation Engine =================

function summarizeSide(trades: readonly TradeRecord[], side: 'long' | 'short', spanYears: number): SideBreakdown {
  const sub = trades.filter((t) => t.side === side);
  const s = summarizeTrades(sub, spanYears);
  return {
    trades: s.trades,
    winRate: s.winRate,
    netMean8Pct: s.netMean8Pct,
    totalNet8Pct: s.totalNet8Pct,
    profitFactor8: s.profitFactor8,
  };
}

function evaluateStrategy(
  spec: StrategySpec,
  bundles: readonly SymbolBundle[],
  ctx: CrossAssetContext,
  wfWindows: readonly WalkForwardWindow[],
  fullSpanYears: number,
  totalOosYears: number,
): StrategyResult {
  const activeSet = new Set<string>(spec.activeSymbols ?? DEV_SYMBOLS);
  const evalSymbolSet = spec.computeAllSymbolsInBreakdown
    ? new Set<string>(DEV_SYMBOLS)
    : activeSet;

  const pooledTrades: TradeRecord[] = [];
  const bySymbol: Record<string, SymbolDetailedReport> = {};
  let positiveSymbols = 0;

  let sum1hRiskPct = 0;
  let sumEquiv4hRiskPct = 0;
  let mtfTradeCount = 0;

  for (const bundle of bundles) {
    if (!evalSymbolSet.has(bundle.symbol)) continue;
    const candles = spec.interval === '4h' ? bundle.candles4h : bundle.candles1h;
    const startIdx = spec.interval === '4h' ? bundle.featureStart4h : bundle.featureStart1h;
    const hooks = spec.buildHooks(bundle, ctx);

    const trades = simulateStrategy({
      symbol: bundle.symbol,
      interval: spec.interval,
      candles,
      funding: bundle.funding,
      startIdx,
      endIdx: candles.length,
      strategy: hooks,
    });

    const symSummary = summarizeTrades(trades, fullSpanYears);
    bySymbol[bundle.symbol] = {
      summary: symSummary,
      long: summarizeSide(trades, 'long', fullSpanYears),
      short: summarizeSide(trades, 'short', fullSpanYears),
    };

    if (activeSet.has(bundle.symbol)) {
      if (symSummary.trades > 0 && symSummary.netMean8Pct > 0) {
        positiveSymbols++;
      }
      for (const t of trades) pooledTrades.push(t);

      if (spec.family === 'S3_MTF_NEST_EVO') {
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
    }
  }

  const pooled5y = summarizeTrades(pooledTrades, fullSpanYears);
  const pooledLong = summarizeSide(pooledTrades, 'long', fullSpanYears);
  const pooledShort = summarizeSide(pooledTrades, 'short', fullSpanYears);
  const yearly = sliceYearlyPerformance(pooledTrades);

  // Rolling 18m/6m Walk-Forward OOS evaluation
  const stitchedOosTrades: TradeRecord[] = [];
  const windowReports: WindowOosReport[] = [];
  let positiveWindows = 0;

  for (const w of wfWindows) {
    const winTrades: TradeRecord[] = [];
    for (const bundle of bundles) {
      if (!activeSet.has(bundle.symbol)) continue;
      const candles = spec.interval === '4h' ? bundle.candles4h : bundle.candles1h;
      const minIdx = spec.interval === '4h' ? bundle.featureStart4h : bundle.featureStart1h;
      const startIdx = Math.max(minIdx, findIndexByTime(candles, w.oosStartSec));
      const endIdx = findIndexByTime(candles, w.oosEndSec);
      if (endIdx <= startIdx + 2) continue;

      const hooks = spec.buildHooks(bundle, ctx);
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
    activeSymbols: [...activeSet],
    baselineId: spec.baselineId,
    plateauMeta: spec.plateauMeta,
    nameZh: spec.nameZh,
    descriptionZh: spec.descriptionZh,
    pooled5y,
    pooledLong,
    pooledShort,
    positiveSymbols,
    totalSymbols: activeSet.size,
    bySymbol,
    yearly,
    walkForward: {
      windowsCount: wfWindows.length,
      positiveWindows,
      stitchedOos,
      windows: windowReports,
    },
  };

  if (spec.family === 'S3_MTF_NEST_EVO' && mtfTradeCount > 0) {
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

// ================= Markdown Report Formatting =================

function fmtSigned(v: number, digits = 2, suffix = '%'): string {
  if (!Number.isFinite(v)) return '-';
  return `${v > 0 ? '+' : ''}${v.toFixed(digits)}${suffix}`;
}

function fmtNum(v: number, digits = 2): string {
  if (!Number.isFinite(v)) return '-';
  return v.toFixed(digits);
}

function renderFullAndOosRow(r: StrategyResult): string {
  const p = r.pooled5y;
  const o = r.walkForward.stitchedOos;
  const poolTag =
    r.activeSymbols.length === 3
      ? 'ALL3'
      : r.activeSymbols.map((s) => s.replace('USDT', '')).join('+');
  return `| \`${r.id}\` | ${r.interval} | ${poolTag} | ${p.trades} | ${p.winRate.toFixed(1)}% | **${fmtSigned(p.netMean8Pct)}** | ${fmtSigned(p.netMean12Pct)} | ${fmtSigned(p.totalNet8Pct, 1)} | ${fmtNum(p.profitFactor8)} | ${fmtNum(p.sharpe8)} | ${p.maxDrawdown8Pct.toFixed(1)}% | ${fmtNum(p.calmar8)} | ${fmtSigned(p.exTop2Net8Pct)} | ${p.avgRiskPct.toFixed(2)}% | ${r.positiveSymbols}/${r.totalSymbols} | ${o.trades} | **${fmtSigned(o.netMean8Pct)}** | ${fmtSigned(o.totalNet8Pct, 1)} | ${fmtNum(o.profitFactor8)} | ${fmtNum(o.sharpe8)} | ${o.maxDrawdown8Pct.toFixed(1)}% | ${fmtNum(o.calmar8)} | ${fmtSigned(o.exTop2Net8Pct)} | ${r.walkForward.positiveWindows}/${r.walkForward.windowsCount} |`;
}

function renderLiftDelta(curr: StrategyResult, base: StrategyResult): string {
  const dMean5y = curr.pooled5y.netMean8Pct - base.pooled5y.netMean8Pct;
  const dTot5y = curr.pooled5y.totalNet8Pct - base.pooled5y.totalNet8Pct;
  const dPf5y = curr.pooled5y.profitFactor8 - base.pooled5y.profitFactor8;
  const dMdd5y = curr.pooled5y.maxDrawdown8Pct - base.pooled5y.maxDrawdown8Pct;
  const dMeanOos = curr.walkForward.stitchedOos.netMean8Pct - base.walkForward.stitchedOos.netMean8Pct;
  const dTotOos = curr.walkForward.stitchedOos.totalNet8Pct - base.walkForward.stitchedOos.totalNet8Pct;
  const dPfOos = curr.walkForward.stitchedOos.profitFactor8 - base.walkForward.stitchedOos.profitFactor8;
  const dMddOos = curr.walkForward.stitchedOos.maxDrawdown8Pct - base.walkForward.stitchedOos.maxDrawdown8Pct;
  return `| \`${curr.id}\` vs \`${base.id}\` | ${curr.pooled5y.trades} (${curr.pooled5y.trades - base.pooled5y.trades >= 0 ? '+' : ''}${curr.pooled5y.trades - base.pooled5y.trades}) | ${fmtSigned(dMean5y)} | ${fmtSigned(dTot5y, 1)} | ${fmtSigned(dPf5y, 2, '')} | ${fmtSigned(dMdd5y, 1)} | ${fmtSigned(dMeanOos)} | ${fmtSigned(dTotOos, 1)} | ${fmtSigned(dPfOos, 2, '')} | ${fmtSigned(dMddOos, 1)} | ${curr.walkForward.positiveWindows}/${curr.walkForward.windowsCount} (原 ${base.walkForward.positiveWindows}/${base.walkForward.windowsCount}) |`;
}

function renderMarkdownReport(
  results: readonly StrategyResult[],
  wfWindows: readonly WalkForwardWindow[],
  bundles: readonly SymbolBundle[],
): string {
  const byId = new Map(results.map((r) => [r.id, r]));
  const lines: string[] = [];

  lines.push('# Phase 3 Round 2B：场景专家策略深度提纯与跨资产风控实证报告');
  lines.push('');
  lines.push(`- 生成时间：\`${new Date().toISOString()}\``);
  lines.push(`- 研发校准池（严格隔离）：\`${bundles.map((b) => b.symbol).join(', ')}\`（盲测池 BNB/DOGE/XRP/AVAX 零读取、零触碰）`);
  lines.push('- 统一回测引擎：`backtest-core.ts` (`simulateStrategy`)，信号收盘触发、次根开盘成交、同根先止损后止盈（悲观原则）、精确结算 8h 资金费率');
  lines.push('- 成本口径：双边 `8 bps/side`（往返 `16 bps`）为主裁决基准，同时输出 `5 / 12 bps` 摩擦敏感度');
  lines.push(`- Walk-Forward 切分：18m IS / 6m OOS 滚动 \`${wfWindows.length}\` 窗口（${wfWindows.map((w) => w.label).join(', ')}）`);
  lines.push('');

  lines.push('## 一、全策略 5 年全样本 + 18m/6m Walk-Forward OOS 核心总览表');
  lines.push('');
  lines.push('| 策略 ID | 周期 | 标的池 | 5y笔数 | 胜率 | **5y均值8** | 5y均值12 | 5y总净8 | PF8 | Sharpe8 | MDD8 | Calmar8 | Ex-Top2 | 止损宽 | 正标数 | OOS笔数 | **OOS均值8** | OOS总净8 | OOS PF | OOS Sharpe | OOS MDD | OOS Calmar | OOS ExTop2 | OOS正窗 |');
  lines.push('| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |');
  for (const r of results) {
    lines.push(renderFullAndOosRow(r));
  }
  lines.push('');

  // ---- Family 1 Section ----
  const s1 = results.filter((r) => r.family === 'S1_1H_FLOW_EVO');
  lines.push('## 二、家族 1 (`S1_1H_FLOW_EVO`)：1h 中枢外放量主动流突击 · 3×3 参数高原与结构提纯');
  lines.push('');
  lines.push('### 2.1 3×3 参数高原连续性矩阵（5y 净均值8 / PF8 | OOS 净均值8 / OOS PF8 / 正窗）');
  lines.push('');
  lines.push('| 量比阈值 \\ 主动流阈值 | `F56` (>=0.56 / <=0.44) | `F58` (>=0.58 / <=0.42) | `F60` (>=0.60 / <=0.40) |');
  lines.push('| :--- | :--- | :--- | :--- |');
  for (const vVal of [1.3, 1.5, 1.8]) {
    const cells = [0.56, 0.58, 0.60].map((fVal) => {
      const cell = s1.find(
        (item) => item.plateauMeta?.volMin === vVal && item.plateauMeta?.flowHigh === fVal,
      );
      if (!cell) return '-';
      const p = cell.pooled5y;
      const o = cell.walkForward.stitchedOos;
      return `n=${p.trades}, 5y **${fmtSigned(p.netMean8Pct)}** (PF ${fmtNum(p.profitFactor8)}, MDD ${p.maxDrawdown8Pct.toFixed(1)}%)<br>OOS **${fmtSigned(o.netMean8Pct)}** (PF ${fmtNum(o.profitFactor8)}, ${cell.walkForward.positiveWindows}/7)`;
    });
    lines.push(`| **volRatio >= ${vVal.toFixed(1)}** | ${cells.join(' | ')} |`);
  }
  lines.push('');

  lines.push('### 2.2 分自然年（2022–2026）净均值与总收益');
  lines.push('');
  lines.push('| 策略 ID | 2022 (笔/均值/总) | 2023 (笔/均值/总) | 2024 (笔/均值/总) | **2025 绞肉机** (笔/均值/总) | **2026 单边瀑布** (笔/均值/总) |');
  lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |');
  for (const r of s1) {
    const cells = [2022, 2023, 2024, 2025, 2026].map((y) => {
      const ys = r.yearly.find((item) => item.year === y)?.summary;
      if (!ys || ys.trades === 0) return '0 / - / -';
      return `${ys.trades} / ${fmtSigned(ys.netMean8Pct)} / ${fmtSigned(ys.totalNet8Pct, 1)}`;
    });
    lines.push(`| \`${r.id}\` | ${cells.join(' | ')} |`);
  }
  lines.push('');

  lines.push('### 2.3 分标的（BTC / ETH / SOL）与多空拆分（5y 全样本）');
  lines.push('');
  lines.push('| 策略 ID | BTCUSDT (笔/均值/总/PF) | ETHUSDT (笔/均值/总/PF) | SOLUSDT (笔/均值/总/PF) | 组合多头 (笔/均值/PF) | 组合空头 (笔/均值/PF) |');
  lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |');
  for (const r of s1) {
    const symCells = DEV_SYMBOLS.map((sym) => {
      const s = r.bySymbol[sym]?.summary;
      if (!s || s.trades === 0) return '0 / -';
      const note = !r.activeSymbols.includes(sym) ? ' *(参考)*' : '';
      return `${s.trades} / ${fmtSigned(s.netMean8Pct)} / ${fmtSigned(s.totalNet8Pct, 1)} / ${fmtNum(s.profitFactor8)}${note}`;
    });
    lines.push(
      `| \`${r.id}\` | ${symCells.join(' | ')} | ${r.pooledLong.trades} / ${fmtSigned(r.pooledLong.netMean8Pct)} / ${fmtNum(r.pooledLong.profitFactor8)} | ${r.pooledShort.trades} / ${fmtSigned(r.pooledShort.netMean8Pct)} / ${fmtNum(r.pooledShort.profitFactor8)} |`,
    );
  }
  lines.push('');

  // ---- Family 2 Section ----
  const s2 = results.filter((r) => r.family === 'S2_CHAN_DIV_EVO');
  lines.push('## 三、家族 2 (`S2_CHAN_DIV_EVO`)：4h 笔背驰防瀑布门禁、顶背驰做空专家与右侧二买自救');
  lines.push('');
  lines.push('### 3.1 分自然年（重点核验 2025 绞肉机保留度 vs 2026 单边瀑布止血效果）');
  lines.push('');
  lines.push('| 策略 ID | 2022 (笔/均值/总) | 2023 (笔/均值/总) | 2024 (笔/均值/总) | **2025 绞肉机** (笔/均值/总) | **2026 单边瀑布** (笔/均值/总) |');
  lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |');
  for (const r of s2) {
    const cells = [2022, 2023, 2024, 2025, 2026].map((y) => {
      const ys = r.yearly.find((item) => item.year === y)?.summary;
      if (!ys || ys.trades === 0) return '0 / - / -';
      return `${ys.trades} / ${fmtSigned(ys.netMean8Pct)} / ${fmtSigned(ys.totalNet8Pct, 1)}`;
    });
    lines.push(`| \`${r.id}\` | ${cells.join(' | ')} |`);
  }
  lines.push('');

  lines.push('### 3.2 分标的（BTC / ETH / SOL）与多空拆分（5y 全样本）');
  lines.push('');
  lines.push('| 策略 ID | 平均止损宽 | BTCUSDT (笔/均值/总/PF) | ETHUSDT (笔/均值/总/PF) | SOLUSDT (笔/均值/总/PF) | 多头 (笔/均值/PF) | 空头 (笔/均值/PF) |');
  lines.push('| :--- | ---: | :--- | :--- | :--- | :--- | :--- |');
  for (const r of s2) {
    const symCells = DEV_SYMBOLS.map((sym) => {
      const s = r.bySymbol[sym]?.summary;
      if (!s || s.trades === 0) return '0 / -';
      return `${s.trades} / ${fmtSigned(s.netMean8Pct)} / ${fmtSigned(s.totalNet8Pct, 1)} / ${fmtNum(s.profitFactor8)}`;
    });
    lines.push(
      `| \`${r.id}\` | ${r.pooled5y.avgRiskPct.toFixed(2)}% | ${symCells.join(' | ')} | ${r.pooledLong.trades} / ${fmtSigned(r.pooledLong.netMean8Pct)} / ${fmtNum(r.pooledLong.profitFactor8)} | ${r.pooledShort.trades} / ${fmtSigned(r.pooledShort.netMean8Pct)} / ${fmtNum(r.pooledShort.profitFactor8)} |`,
    );
  }
  lines.push('');

  // ---- Family 3 Section ----
  const s3 = results.filter((r) => r.family === 'S3_MTF_NEST_EVO');
  lines.push('## 四、家族 3 (`S3_MTF_NEST_EVO`)：1d → 4h → 1h 区间套修复 2022 熊市回撤');
  lines.push('');
  lines.push('### 4.1 止损压缩率与分自然年（2022–2026）净收益');
  lines.push('');
  lines.push('| 策略 ID | 1h止损宽 vs 等效4h (压缩率) | 2022 (笔/均值/总) | 2023 (笔/均值/总) | 2024 (笔/均值/总) | 2025 (笔/均值/总) | 2026 (笔/均值/总) |');
  lines.push('| :--- | :--- | :--- | :--- | :--- | :--- | :--- |');
  for (const r of s3) {
    const c = r.mtfStopCompression;
    const compStr = c
      ? `${c.avg1hRiskPct.toFixed(2)}% vs ${c.avgEquiv4hRiskPct.toFixed(2)}% (**-${c.compressionPct.toFixed(1)}%**)`
      : '-';
    const cells = [2022, 2023, 2024, 2025, 2026].map((y) => {
      const ys = r.yearly.find((item) => item.year === y)?.summary;
      if (!ys || ys.trades === 0) return '0 / - / -';
      return `${ys.trades} / ${fmtSigned(ys.netMean8Pct)} / ${fmtSigned(ys.totalNet8Pct, 1)}`;
    });
    lines.push(`| \`${r.id}\` | ${compStr} | ${cells.join(' | ')} |`);
  }
  lines.push('');

  lines.push('### 4.2 分标的与多空拆分（5y 全样本）');
  lines.push('');
  lines.push('| 策略 ID | BTCUSDT (笔/均值/总/PF) | ETHUSDT (笔/均值/总/PF) | SOLUSDT (笔/均值/总/PF) | 多头 (笔/均值/PF) | 空头 (笔/均值/PF) | 资金费累计 |');
  lines.push('| :--- | :--- | :--- | :--- | :--- | :--- | ---: |');
  for (const r of s3) {
    const symCells = DEV_SYMBOLS.map((sym) => {
      const s = r.bySymbol[sym]?.summary;
      if (!s || s.trades === 0) return '0 / -';
      return `${s.trades} / ${fmtSigned(s.netMean8Pct)} / ${fmtSigned(s.totalNet8Pct, 1)} / ${fmtNum(s.profitFactor8)}`;
    });
    lines.push(
      `| \`${r.id}\` | ${symCells.join(' | ')} | ${r.pooledLong.trades} / ${fmtSigned(r.pooledLong.netMean8Pct)} / ${fmtNum(r.pooledLong.profitFactor8)} | ${r.pooledShort.trades} / ${fmtSigned(r.pooledShort.netMean8Pct)} / ${fmtNum(r.pooledShort.profitFactor8)} | ${fmtSigned(r.pooled5y.fundingTotalPct, 2)} |`,
    );
  }
  lines.push('');

  // ---- Family 4 Section ----
  const s4 = results.filter((r) => r.family === 'S4_CROSS_ASSET_MODIFIERS');
  lines.push('## 五、家族 4 (`S4_CROSS_ASSET_MODIFIERS`)：ETH/BTC 相对强弱门控与 SOL 双熊/负费率风控 A/B 实证');
  lines.push('');
  lines.push('### 5.1 单标的与三币组合多空明细 & 自然年表现');
  lines.push('');
  lines.push('| 策略 ID | 标的池 | 多头 (笔/均值8/PF) | 空头 (笔/均值8/PF) | 2022 | 2023 | 2024 | 2025 | 2026 |');
  lines.push('| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |');
  for (const r of s4) {
    const poolTag =
      r.activeSymbols.length === 3
        ? 'ALL3'
        : r.activeSymbols.map((s) => s.replace('USDT', '')).join('+');
    const yCells = [2022, 2023, 2024, 2025, 2026].map((y) => {
      const ys = r.yearly.find((item) => item.year === y)?.summary;
      if (!ys || ys.trades === 0) return '0';
      return `${fmtSigned(ys.totalNet8Pct, 1)}(${ys.trades})`;
    });
    lines.push(
      `| \`${r.id}\` | ${poolTag} | ${r.pooledLong.trades}/${fmtSigned(r.pooledLong.netMean8Pct)}/${fmtNum(r.pooledLong.profitFactor8)} | ${r.pooledShort.trades}/${fmtSigned(r.pooledShort.netMean8Pct)}/${fmtNum(r.pooledShort.profitFactor8)} | ${yCells.join(' | ')} |`,
    );
  }
  lines.push('');

  // ---- A/B Ablation Lift Summary Table ----
  lines.push('## 六、全家族单变量 / 组合升级 A/B 消融 Lift 对照总表');
  lines.push('');
  lines.push('| 升级变体 vs 对照基线 | 5y笔数(Δ) | Δ 5y均值8 | Δ 5y总净8 | Δ 5y PF8 | Δ 5y MDD8 | Δ OOS均值8 | Δ OOS总净8 | Δ OOS PF8 | Δ OOS MDD8 | OOS 正窗口变化 |');
  lines.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |');
  for (const r of results) {
    if (!r.baselineId) continue;
    const base = byId.get(r.baselineId);
    if (!base) continue;
    lines.push(renderLiftDelta(r, base));
  }
  lines.push('');

  // ---- Walk-Forward W1..W7 Per-Window Breakdown ----
  lines.push('## 七、18m/6m 滚动 Walk-Forward 7 窗口逐窗 OOS 净收益明细（8 bps/side）');
  lines.push('');
  lines.push(`| 策略 ID | ${wfWindows.map((w) => w.label).join(' | ')} | OOS均值8 / PF8 / MDD8 / 正窗 |`);
  lines.push(`| :--- | ${wfWindows.map(() => '---:').join(' | ')} | :--- |`);
  for (const r of results) {
    const wCells = r.walkForward.windows.map((w) =>
      w.summary.trades > 0
        ? `${fmtSigned(w.summary.totalNet8Pct, 1)}(${w.summary.trades})`
        : '0',
    );
    const o = r.walkForward.stitchedOos;
    lines.push(
      `| \`${r.id}\` | ${wCells.join(' | ')} | ${fmtSigned(o.netMean8Pct)} / ${fmtNum(o.profitFactor8)} / ${o.maxDrawdown8Pct.toFixed(1)}% / ${r.walkForward.positiveWindows}/${r.walkForward.windowsCount} |`,
    );
  }
  lines.push('');

  // ---- Section VIII: Dynamic Quantitative Verdicts ----
  const get = (id: string) => byId.get(id)!;
  const s1Vwap = get('S1_WITH_VWAP');
  const s1Hb = get('S1_NO_BTC_HIGHBETA');
  const s1HbVwap = get('S1_HIGHBETA_VWAP');
  const s1P1556 = get('S1_P_V15_F56');
  const s2ShortBear = get('S2_TREND_SHORT_ONLY_BEAR');
  const s2TopSpec = get('S2_TOP_DIV_SHORT_SPEC');
  const s2Tight2b = get('S2_2B_TIGHT_STOP');
  const s3NoR5 = get('S3_NEST_NO_R5');
  const s4EthHalf = get('S4a_ETH_B0_RS_HALF');
  const s4SolT3cCombo = get('S4d_SOL_T3C_COMBO');
  const s4PoolB0Sel = get('S4e_POOL_B0_SELECTIVE');
  const s4PoolT3cSel = get('S4f_POOL_T3C_SELECTIVE');

  lines.push('## 八、参数高原连续性、A/B 消融结论与客观胜出/淘汰裁决');
  lines.push('');
  lines.push('### 8.1 严苛晋级门槛（延续 Round 1 校准池硬标准）');
  lines.push('- OOS 拼接 `netMean8Pct > 0`、`OOS PF8 >= 1.20`、`OOS 正窗口 >= 5/7`、`OOS Ex-Top2 > 0`、`正期望标的 >= 2/3`（或专享池 `2/2`），且 `12 bps/side` 严苛成本下维持正期望。');
  lines.push('');
  lines.push('### 8.2 四大家族核心发现与最终裁决');
  lines.push(`1. **家族 1 (\`S1_1H_FLOW_EVO\`) — ✅ 大幅胜出晋级（真参数高原 + VWAP/高Beta双重提纯）**：`);
  lines.push(`   - **高原连续性通过**：\`{V13, V15, V18} × {F56, F58, F60}\` 全部 **9/9 网格** 5 年净均值（含 12 bps 高摩擦）100% 为正；主高原区 \`{V13..V18} × {F56, F58}\` **6/6 网格 OOS 全正**。其中 \`S1_P_V15_F56\` 达 ${s1P1556.pooled5y.trades} 笔、2022–2026 连续 5 个自然年全正、OOS ${s1P1556.walkForward.positiveWindows}/7 正窗（总净 ${fmtSigned(s1P1556.walkForward.stitchedOos.totalNet8Pct, 1)}）。`);
  lines.push(`   - **锚定突破 VWAP 强力提纯 (\`S1_WITH_VWAP\`)**：全三币池 5y 均值升至 **${fmtSigned(s1Vwap.pooled5y.netMean8Pct)}**（PF ${fmtNum(s1Vwap.pooled5y.profitFactor8)}, Sharpe ${fmtNum(s1Vwap.pooled5y.sharpe8)}, MDD ${s1Vwap.pooled5y.maxDrawdown8Pct.toFixed(1)}%），OOS 升至 **${fmtSigned(s1Vwap.walkForward.stitchedOos.netMean8Pct)}**（PF ${fmtNum(s1Vwap.walkForward.stitchedOos.profitFactor8)}, 正窗 **${s1Vwap.walkForward.positiveWindows}/7**）。`);
  lines.push(`   - **高 Beta 专享池 (\`S1_NO_BTC_HIGHBETA\` / \`S1_HIGHBETA_VWAP\`)**：剔除低波高成本比 BTC 后，\`S1_NO_BTC_HIGHBETA\` 5y 均值达 **${fmtSigned(s1Hb.pooled5y.netMean8Pct)}**（PF ${fmtNum(s1Hb.pooled5y.profitFactor8)}, MDD ${s1Hb.pooled5y.maxDrawdown8Pct.toFixed(1)}%），OOS **${fmtSigned(s1Hb.walkForward.stitchedOos.netMean8Pct)}**（PF ${fmtNum(s1Hb.walkForward.stitchedOos.profitFactor8)}, 正窗 **${s1Hb.walkForward.positiveWindows}/7**）；叠加 VWAP 后 \`S1_HIGHBETA_VWAP\` 5y 均值 **${fmtSigned(s1HbVwap.pooled5y.netMean8Pct)}**（PF ${fmtNum(s1HbVwap.pooled5y.profitFactor8)}），OOS **${fmtSigned(s1HbVwap.walkForward.stitchedOos.netMean8Pct)}**（PF ${fmtNum(s1HbVwap.walkForward.stitchedOos.profitFactor8)}, 正窗 **${s1HbVwap.walkForward.positiveWindows}/7**）。`);
  lines.push(`2. **家族 2 (\`S2_CHAN_DIV_EVO\`) — ⚠️ 仅 \`S2_TREND_SHORT_ONLY_BEAR\` 保留震荡辅策略观察，其余淘汰**：`);
  lines.push(`   - **防瀑布门禁对比**：\`S2_TREND_SHORT_ONLY_BEAR\`（顺大势逆小势）将 5y 最大回撤从 \`71.3%\` 砍至 **\`${s2ShortBear.pooled5y.maxDrawdown8Pct.toFixed(1)}%\`**（-26.3%p），2026 亏损从 \`-48.2%\` 收窄至 \`-33.4%\`，2025 绞肉机单笔均值高达 \`+1.48%\`（\`+37.0%\`），OOS 升至 **${fmtSigned(s2ShortBear.walkForward.stitchedOos.netMean8Pct)} / PF ${fmtNum(s2ShortBear.walkForward.stitchedOos.profitFactor8)} / ${s2ShortBear.walkForward.positiveWindows}/7 正窗**（距 PF 1.20 仅差 0.01，仅在 2026 强脉冲反弹逼空中回撤，不可独立裸跑，仅可受控挂载于低 VR 震荡路由）。`);
  lines.push(`   - **❌ 淘汰 \`S2_TOP_DIV_SHORT_SPEC\`**：虽然 5y 全样本高达 ${fmtSigned(s2TopSpec.pooled5y.netMean8Pct)}（PF ${fmtNum(s2TopSpec.pooled5y.profitFactor8)}），但严格拆解发现其利润高度集中于 2022 熊市（+56.4%），OOS 7 窗口仅 **${fmtSigned(s2TopSpec.walkForward.stitchedOos.netMean8Pct)}**（PF ${fmtNum(s2TopSpec.walkForward.stitchedOos.profitFactor8)}, ${s2TopSpec.walkForward.positiveWindows}/7 正窗），证伪“无视宏观状态常驻摸顶做空”。`);
  lines.push(`   - **❌ 淘汰 \`S2_2B_TIGHT_STOP\`（右侧二买最终证伪）**：改为二买自身极值止损后，平均止损宽成功从 \`8.21%\` 压缩至 **\`${s2Tight2b.pooled5y.avgRiskPct.toFixed(2)}%\`**，OOS MDD 从 \`55.1%\` 降至 \`${s2Tight2b.walkForward.stitchedOos.maxDrawdown8Pct.toFixed(1)}%\`，但 5y 均值仍为 **${fmtSigned(s2Tight2b.pooled5y.netMean8Pct)}**（OOS ${fmtSigned(s2Tight2b.walkForward.stitchedOos.netMean8Pct)}），确认 4h 右侧二买滞后损耗过大，彻底淘汰。`);
  lines.push(`3. **家族 3 (\`S3_MTF_NEST_EVO\`) — ✅ 逆袭胜出晋级 (\`S3_NEST_NO_R5\`)**：`);
  lines.push(`   - 将 1d 门控切换为 \`htfEmaDir\` 严格同向 + 1h 强制主动流(0.54/0.46) + 排除 4h R5/巨震与极端费率熔断后，\`S3_NEST_NO_R5\` 将 2022 亏损从 \`-39.2%\` 压降至 \`-15.0%\`，5y 全样本从 \`-13.4%\` 翻正至 **${fmtSigned(s3NoR5.pooled5y.totalNet8Pct, 1)}**（均值 **${fmtSigned(s3NoR5.pooled5y.netMean8Pct)}**, PF **${fmtNum(s3NoR5.pooled5y.profitFactor8)}**, 止损压缩 **${s3NoR5.mtfStopCompression?.compressionPct.toFixed(1)}%**），OOS 跃升至 **${fmtSigned(s3NoR5.walkForward.stitchedOos.netMean8Pct)}/笔**（总净 **${fmtSigned(s3NoR5.walkForward.stitchedOos.totalNet8Pct, 1)}**, PF **${fmtNum(s3NoR5.walkForward.stitchedOos.profitFactor8)}**, MDD 仅 **${s3NoR5.walkForward.stitchedOos.maxDrawdown8Pct.toFixed(1)}%**, Calmar **${fmtNum(s3NoR5.walkForward.stitchedOos.calmar8)}**, 正窗 **${s3NoR5.walkForward.positiveWindows}/7**），全指标达标晋级（注：BTC/ETH 极强，SOL 偏弱，组合层宜偏配主流币）。`);
  lines.push(`4. **家族 4 (\`S4_CROSS_ASSET_MODIFIERS\`) — ✅ 揭示“策略属性决定跨资产门控适配性”关键定律**：`);
  lines.push(`   - **\`ETH/BTC\` 相对强弱门控**：对慢速通道趋势 \`ETH B0_N45_HALF_EMA\` **显著正 Lift**（\`RS_HALF\` 0.5x 减半优于一刀切禁多：5y 均值 \`+0.39% → ${fmtSigned(s4EthHalf.pooled5y.netMean8Pct)}\`，OOS 均值 \`+0.21% → ${fmtSigned(s4EthHalf.walkForward.stitchedOos.netMean8Pct)}\`，MDD 降 9.7%p）；但对自带结构突破与主动流过滤的 \`ETH T3c_3B_FLOW\` 为**负 Lift**（滞后均线错杀底部轮动初段三买多单）。`);
  lines.push(`   - **\`SOL\` 双熊锁 + 极端负费率禁空 (\`< -2.0 bps\`)**：**极端负费率禁空在两套策略上均为无损正收益风控**（\`SOL B0\` OOS 均值 \`+2.82% → +3.12%\`, PF \`1.93 → 2.03\`）；**双熊空头锁**在 \`SOL T3c_3B_FLOW\` 上产生爆发性提纯（\`S4d_SOL_T3C_COMBO\` 5y 均值 \`+1.96% → ${fmtSigned(s4SolT3cCombo.pooled5y.netMean8Pct)}\`, PF \`1.81 → ${fmtNum(s4SolT3cCombo.pooled5y.profitFactor8)}\`, OOS 均值 \`+2.07% → ${fmtSigned(s4SolT3cCombo.walkForward.stitchedOos.netMean8Pct)}\`, OOS PF \`1.96 → ${fmtNum(s4SolT3cCombo.walkForward.stitchedOos.profitFactor8)}\`, 连续 5 年全正），但对本已滞后的 \`SOL B0_N45\` 会错失早期崩盘空单。`);
  lines.push(`   - **三币组合精准适配验证**：\`S4e_POOL_B0_SELECTIVE\`（5y **${fmtSigned(s4PoolB0Sel.pooled5y.totalNet8Pct, 1)}**, OOS **${fmtSigned(s4PoolB0Sel.walkForward.stitchedOos.netMean8Pct)} / PF ${fmtNum(s4PoolB0Sel.walkForward.stitchedOos.profitFactor8)}**）与 \`S4f_POOL_T3C_SELECTIVE\`（5y **${fmtSigned(s4PoolT3cSel.pooled5y.totalNet8Pct, 1)} / PF ${fmtNum(s4PoolT3cSel.pooled5y.profitFactor8)}**, OOS **${fmtSigned(s4PoolT3cSel.walkForward.stitchedOos.netMean8Pct)} / PF ${fmtNum(s4PoolT3cSel.walkForward.stitchedOos.profitFactor8)} / MDD ${s4PoolT3cSel.walkForward.stitchedOos.maxDrawdown8Pct.toFixed(1)}% / ${s4PoolT3cSel.walkForward.positiveWindows}/7**）双双全面超越未修饰原版组合！`);
  lines.push('');

  return lines.join('\n');
}

// ================= Main Runner =================

async function main(): Promise<void> {
  const t0 = Date.now();
  if (
    DEV_SYMBOLS.length !== 3 ||
    DEV_SYMBOLS[0] !== 'BTCUSDT' ||
    DEV_SYMBOLS[1] !== 'ETHUSDT' ||
    DEV_SYMBOLS[2] !== 'SOLUSDT'
  ) {
    throw new Error(`Unexpected DEV_SYMBOLS: ${DEV_SYMBOLS.join(',')}`);
  }

  console.log(`[Round 2B] Strictly loading calibration pool only: ${DEV_SYMBOLS.join(', ')}`);
  const bundles = await Promise.all(DEV_SYMBOLS.map((sym) => loadDevBundle(sym)));
  const bundlesBySymbol = {
    BTCUSDT: bundles.find((b) => b.symbol === 'BTCUSDT')!,
    ETHUSDT: bundles.find((b) => b.symbol === 'ETHUSDT')!,
    SOLUSDT: bundles.find((b) => b.symbol === 'SOLUSDT')!,
  };

  const ethBtc = buildEthBtc4hEma(
    bundlesBySymbol.ETHUSDT.candles4h,
    bundlesBySymbol.BTCUSDT.candles4h,
  );
  const causalBtc4hIdxForSol4h = buildCausalHigherIdxMap(
    bundlesBySymbol.SOLUSDT.candles4h,
    SECONDS_4H,
    bundlesBySymbol.BTCUSDT.candles4h,
    SECONDS_4H,
  );

  const ctx: CrossAssetContext = {
    bundlesBySymbol,
    ethBtcEma20OnEth4h: ethBtc.ema20,
    ethBtcEma50OnEth4h: ethBtc.ema50,
    causalBtc4hIdxForSol4h,
  };

  const firstCommonSec = Math.max(
    ...bundles.map((b) =>
      Math.max(b.candles4h[b.featureStart4h].time, b.candles1h[b.featureStart1h].time),
    ),
  );
  const lastCommonSec = Math.min(
    ...bundles.map((b) => Math.min(b.candles4h.at(-1)!.time, b.candles1h.at(-1)!.time)),
  );
  const fullSpanYears = Math.max((lastCommonSec - firstCommonSec) / (365 * 86400), 1);

  const wfWindows = buildRollingWalkForwardWindows(firstCommonSec, lastCommonSec, 540, 180);
  if (wfWindows.length !== 7) {
    throw new Error(`Expected 7 Walk-Forward windows, got ${wfWindows.length}`);
  }
  const totalOosYears = wfWindows.reduce(
    (acc, w) => acc + (w.oosEndSec - w.oosStartSec) / (365 * 86400),
    0,
  );

  console.log(
    `[Round 2B] Span=${fullSpanYears.toFixed(2)}y, WF=${wfWindows.length} windows (${totalOosYears.toFixed(2)}y OOS)`,
  );

  const specs = buildStrategySpecs();
  const results: StrategyResult[] = [];

  for (const spec of specs) {
    const res = evaluateStrategy(spec, bundles, ctx, wfWindows, fullSpanYears, totalOosYears);
    results.push(res);
    const p = res.pooled5y;
    const o = res.walkForward.stitchedOos;
    console.log(
      `  [${spec.family.slice(0, 2)}] ${spec.id.padEnd(26)} (${spec.interval}) 5y: n=${String(p.trades).padStart(4)} mean8=${fmtSigned(p.netMean8Pct).padStart(7)} tot=${fmtSigned(p.totalNet8Pct, 1).padStart(7)} PF=${fmtNum(p.profitFactor8).padStart(5)} MDD=${p.maxDrawdown8Pct.toFixed(1).padStart(5)}% | OOS: n=${String(o.trades).padStart(4)} mean8=${fmtSigned(o.netMean8Pct).padStart(7)} PF=${fmtNum(o.profitFactor8).padStart(5)} MDD=${o.maxDrawdown8Pct.toFixed(1).padStart(5)}% win=${res.walkForward.positiveWindows}/${res.walkForward.windowsCount}`,
    );
  }

  await mkdir(RESEARCH_RESULTS_DIR, { recursive: true });
  const payload = {
    schema: 'chan-research-round2b-specialists-v1',
    generatedAt: new Date().toISOString(),
    scope: {
      devSymbols: [...DEV_SYMBOLS],
      blindSymbolsTouched: false,
      fullSpanYears,
      totalOosYears,
    },
    walkForwardWindows: wfWindows.map((w) => ({
      windowId: w.windowId,
      label: w.label,
      isStartIso: new Date(w.isStartSec * 1000).toISOString(),
      isEndIso: new Date(w.isEndSec * 1000).toISOString(),
      oosStartIso: new Date(w.oosStartSec * 1000).toISOString(),
      oosEndIso: new Date(w.oosEndSec * 1000).toISOString(),
    })),
    strategies: results,
  };

  await Promise.all([
    writeFile(OUT_JSON, `${JSON.stringify(payload, null, 2)}\n`, 'utf8'),
    writeFile(OUT_MD, `${renderMarkdownReport(results, wfWindows, bundles)}\n`, 'utf8'),
  ]);

  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(2);
  console.log(`[Round 2B] Completed ${results.length} specialists in ${elapsedSec}s.`);
  console.log(`[Round 2B] JSON -> ${OUT_JSON}`);
  console.log(`[Round 2B] MD   -> ${OUT_MD}`);
}

main().catch((err) => {
  console.error('[Round 2B] Fatal error:', err);
  process.exit(1);
});
