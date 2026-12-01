/**
 * 24-Coin Expanded Universe × 4 Coin Archetypes × 7 Multi-Strategy Matrix
 * + Realistic $221 & $1000 Concurrent Portfolio Simulator.
 *
 * Strictly causal (signal bar i close -> fills bar i+1 open), zero-repainting
 * Chan features, exact Binance funding settlement, 5/8/12 bps per-side cost
 * accounting, breakeven slippage, Ex-Top2/Ex-Top5 concentration audit,
 * DEV_3 vs BLIND1_4 vs BLIND2_17 cohort separation, and 2022–2026 yearly breakdown.
 *
 * Offline research only — never touches production trade-engine or live VPS.
 *
 * Usage:
 *   node --experimental-strip-types work/chan-market/scripts/research/exp-universe-multi-strategy.ts
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  RESEARCH_CACHE_DIR,
  RESEARCH_RESULTS_DIR,
  aggregate4hTo1d,
  computeIndicatorSeries,
  loadFunding,
  loadKlines,
  summarizeTrades,
  type FundingSample,
  type RichCandle,
  type TradeRecord,
} from './common.ts';
import {
  simulateStrategy,
  type EntrySignal,
  type ExitUpdate,
  type PositionState,
  type StrategyHooks,
} from './backtest-core.ts';
import type { BarChanFeature, FeatureDataset } from './feature-types.ts';
import type { CoinArchetype, UniverseCoinProfile } from './profile-universe.ts';

const SECONDS_1H = 3600;
const SECONDS_4H = 14_400;

type TradeSide = 'long' | 'short';
type StrategyId =
  | 'C1_4H_N45'
  | 'C1_4H_N25'
  | 'C4_MTF_1H'
  | 'F1_1H_IMPULSE'
  | 'F1B_1H_IMP_HTF'
  | 'P1_4H_PULLBACK'
  | 'M1_4H_CHOP_MR';

interface StrategyMeta {
  id: StrategyId;
  nameZh: string;
  interval: '4h' | '1h';
  family: string;
}

const STRATEGIES: readonly StrategyMeta[] = [
  { id: 'C1_4H_N45', nameZh: '4h缠论铠甲趋势(N45现役主力)', interval: '4h', family: '趋势突破' },
  { id: 'C1_4H_N25', nameZh: '4h缠论加速趋势(N25高频版)', interval: '4h', family: '趋势突破' },
  { id: 'C4_MTF_1H', nameZh: '1d→4h→1h跨周期区间套', interval: '1h', family: '跨周期狙击' },
  { id: 'F1_1H_IMPULSE', nameZh: '1h动量脉冲漂移(原版F1)', interval: '1h', family: '短周期动量' },
  { id: 'F1B_1H_IMP_HTF', nameZh: '1h顺势动量脉冲(F1+日线过滤)', interval: '1h', family: '短周期动量' },
  { id: 'P1_4H_PULLBACK', nameZh: '4h顺势中枢回踩狙击', interval: '4h', family: '结构回调' },
  { id: 'M1_4H_CHOP_MR', nameZh: '4h中枢震荡回归专精', interval: '4h', family: '均值回归' },
];

interface LoadedCoin {
  profile: UniverseCoinProfile;
  candles4h: readonly RichCandle[];
  features4h: readonly (BarChanFeature | null)[];
  featureStart4h: number;
  candles1h: readonly RichCandle[];
  features1h: readonly (BarChanFeature | null)[];
  featureStart1h: number;
  atr1h: readonly (number | null)[];
  funding: readonly FundingSample[];
  causal4hIdxFor1h: Int32Array;
}

function oppositeSide(side: TradeSide): TradeSide {
  return side === 'long' ? 'short' : 'long';
}

function alignFeatureDataset(
  candles: readonly RichCandle[],
  ds: FeatureDataset,
): { aligned: (BarChanFeature | null)[]; startIdx: number } {
  const aligned: (BarChanFeature | null)[] = new Array(candles.length).fill(null);
  let startIdx = candles.length;
  for (const f of ds.features) {
    const idx = f.idx;
    if (idx >= 0 && idx < candles.length && candles[idx].time === f.time) {
      aligned[idx] = f;
      if (idx < startIdx) startIdx = idx;
    }
  }
  return { aligned, startIdx };
}

function buildCausal4hIdxFor1h(
  candles1h: readonly RichCandle[],
  candles4h: readonly RichCandle[],
): Int32Array {
  const map = new Int32Array(candles1h.length).fill(-1);
  let j = -1;
  for (let i = 0; i < candles1h.length; i++) {
    const tClose1h = candles1h[i].time + SECONDS_1H;
    while (j + 1 < candles4h.length && candles4h[j + 1].time + SECONDS_4H <= tClose1h) {
      j++;
    }
    map[i] = j;
  }
  return map;
}

function getTrailingFundingBps(
  funding: readonly FundingSample[],
  asOfSec: number,
  count: number,
): { latestBps: number; meanBps: number } {
  if (funding.length === 0) return { latestBps: 0, meanBps: 0 };
  let lo = 0;
  let hi = funding.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (funding[mid].time <= asOfSec) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (idx < 0) return { latestBps: 0, meanBps: 0 };
  const start = Math.max(0, idx - count + 1);
  let sum = 0;
  for (let k = start; k <= idx; k++) sum += funding[k].bps;
  return {
    latestBps: funding[idx].bps,
    meanBps: sum / (idx - start + 1),
  };
}

// ---------- Shared Strategy Helpers (Exact parity with Phase 4) ----------

function priorExtreme(
  candles: readonly RichCandle[],
  barIdx: number,
  lookback: number,
  kind: 'high' | 'low',
): number | null {
  if (barIdx < lookback) return null;
  let best = kind === 'high' ? -Infinity : Infinity;
  for (let k = barIdx - lookback; k < barIdx; k++) {
    const v = kind === 'high' ? candles[k].high : candles[k].low;
    if (kind === 'high' ? v > best : v < best) best = v;
  }
  return Number.isFinite(best) ? best : null;
}

function donchianBreakoutSide(
  candles: readonly RichCandle[],
  barIdx: number,
  lookback: number,
): TradeSide | null {
  const hi = priorExtreme(candles, barIdx, lookback, 'high');
  const lo = priorExtreme(candles, barIdx, lookback, 'low');
  if (hi === null || lo === null) return null;
  const c = candles[barIdx].close;
  if (c > hi) return 'long';
  if (c < lo) return 'short';
  return null;
}

function passesDoubleCenterGate(f: BarChanFeature, side: TradeSide): boolean {
  const want = side === 'long' ? 'ABOVE' : 'BELOW';
  if (f.priceVsStkCenter === want) return true;
  if (f.priceVsSegCenter === want) return true;
  if (f.outsideSide === side) return true;
  return false;
}

function trailStop(pos: PositionState, atr: number, multiple: number): number {
  return pos.side === 'long'
    ? pos.highestHigh - multiple * atr
    : pos.lowestLow + multiple * atr;
}

function mergeProtectiveStop(
  side: TradeSide,
  stops: readonly (number | null | undefined)[],
): number | null {
  const finite = stops.filter(
    (x): x is number => x !== null && x !== undefined && Number.isFinite(x),
  );
  if (finite.length === 0) return null;
  return side === 'long' ? Math.max(...finite) : Math.min(...finite);
}

function centerProtectionStop(
  f: BarChanFeature | null,
  pos: PositionState,
): number | null {
  if (
    !f ||
    !f.atr14 ||
    f.atr14 <= 0 ||
    f.stkCenterStatus !== 'active' ||
    f.stkCenterLow === null ||
    f.stkCenterHigh === null ||
    f.stkCenterFormedAtGlobal === null ||
    f.stkCenterFormedAtGlobal <= pos.entryIdx
  ) {
    return null;
  }
  if (pos.side === 'long' && (f.priceVsStkCenter !== 'ABOVE' || f.close <= f.stkCenterLow)) {
    return null;
  }
  if (pos.side === 'short' && (f.priceVsStkCenter !== 'BELOW' || f.close >= f.stkCenterHigh)) {
    return null;
  }
  const cand =
    pos.side === 'long'
      ? f.stkCenterLow - 0.5 * f.atr14
      : f.stkCenterHigh + 0.5 * f.atr14;
  return pos.side === 'long'
    ? cand < f.close ? cand : null
    : cand > f.close ? cand : null;
}

// ---------- 7 Strategy Factories ----------

function makeC1VariantHooks(coin: LoadedCoin, lookback: number, name: StrategyId): StrategyHooks {
  const { candles4h, features4h } = coin;
  const halfLen = Math.max(1, Math.floor(lookback / 2));
  return {
    name,
    cooldownAfterStopBars: 2,
    onBarFlat: (i): EntrySignal | null => {
      const f = features4h[i];
      if (!f || !f.atr14 || f.atr14 <= 0) return null;
      const side = donchianBreakoutSide(candles4h, i, lookback);
      if (!side || f.htfEmaDir !== side) return null;
      if (!passesDoubleCenterGate(f, side)) return null;
      return {
        side,
        stopLoss: side === 'long' ? f.close - 2.0 * f.atr14 : f.close + 2.0 * f.atr14,
        regime: f.regimeV2,
      };
    },
    onBarPosition: (i, pos): ExitUpdate | null => {
      const f = features4h[i];
      if (!f || !f.atr14 || f.atr14 <= 0) return null;
      const atr = f.atr14;
      const center = centerProtectionStop(f, pos);
      const oppDiv = f.stkDivSide === oppositeSide(pos.side);

      if (!pos.divergenceTrimDone && pos.bestUnrealizedR >= 3.0 && oppDiv) {
        pos.divergenceTrimDone = true;
        const tight = trailStop(pos, atr, 1.8);
        return {
          partialCloseNextOpenFraction: 0.5,
          partialReason: 'stroke_divergence_3r_trim',
          newStop: mergeProtectiveStop(pos.side, [pos.currentStop, center, tight]) ?? undefined,
        };
      }
      if (pos.divergenceTrimDone) {
        const tight = trailStop(pos, atr, 1.8);
        return {
          newStop: mergeProtectiveStop(pos.side, [pos.currentStop, center, tight]) ?? undefined,
        };
      }

      const chandelier = pos.side === 'short' ? trailStop(pos, atr, 2.8) : null;
      const protective = mergeProtectiveStop(pos.side, [pos.currentStop, center, chandelier]);

      if (pos.side === 'long') {
        const rev = priorExtreme(candles4h, i, halfLen, 'low');
        if (rev !== null && candles4h[i].close < rev) {
          return {
            exitNextOpen: true,
            exitReason: 'DONCHIAN_HALF',
            newStop: protective ?? undefined,
          };
        }
      }
      return protective === null ? null : { newStop: protective };
    },
  };
}

function makeC4Hooks(coin: LoadedCoin): StrategyHooks {
  const { candles1h, features1h, features4h, causal4hIdxFor1h, funding } = coin;

  function passes4hZone(f4h: BarChanFeature, close1h: number, side: TradeSide): boolean {
    if (!f4h.atr14 || f4h.atr14 <= 0) return false;
    if (f4h.stkCenterLow === null || f4h.stkCenterHigh === null) return false;
    const opp = oppositeSide(side);
    if (f4h.htfEmaDir !== side) return false;
    if (f4h.regimeV2 === 'R5_CLIMAX_SHOCK') return false;
    if (f4h.shockRatio !== null && f4h.shockRatio >= 2.5) return false;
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
    name: 'C4_MTF_1H',
    cooldownAfterStopBars: 3,
    onBarFlat: (i): EntrySignal | null => {
      const f1h = features1h[i];
      if (!f1h || !f1h.atr14 || f1h.atr14 <= 0) return null;
      if (f1h.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
      const idx4h = causal4hIdxFor1h[i];
      if (idx4h < 0) return null;
      const f4h = features4h[idx4h];
      if (!f4h || !f4h.atr14 || f4h.atr14 <= 0) return null;
      const bar1h = candles1h[i];

      let side: TradeSide | null = null;
      if (f1h.devStrokeDir === 'short' && f1h.devStrokeConfirmLag === 0) {
        if (f1h.takerBuyShare >= 0.54 && passes4hZone(f4h, bar1h.close, 'long')) side = 'long';
      } else if (f1h.devStrokeDir === 'long' && f1h.devStrokeConfirmLag === 0) {
        if (f1h.takerBuyShare <= 0.46 && passes4hZone(f4h, bar1h.close, 'short')) side = 'short';
      }
      if (!side) return null;

      const prev4h = idx4h > 0 ? features4h[idx4h - 1] : null;
      if (prev4h?.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
      const fund = getTrailingFundingBps(funding, bar1h.time + SECONDS_1H, 3);
      if (side === 'long' && (fund.meanBps >= 3.0 || fund.latestBps >= 3.0)) return null;
      if (side === 'short' && (fund.meanBps <= -2.0 || fund.latestBps <= -2.0)) return null;

      return {
        side,
        stopLoss: side === 'long' ? f1h.close - 1.8 * f1h.atr14 : f1h.close + 1.8 * f1h.atr14,
        regime: `${f4h.regimeV2}|${f1h.regimeV2}`,
        meta: { entryAtr4h: f4h.atr14 },
      };
    },
    onBarPosition: (barIdx, pos): ExitUpdate | null => {
      const idx4h = causal4hIdxFor1h[barIdx];
      const f4h = idx4h >= 0 ? features4h[idx4h] : null;
      const fallback = typeof pos.meta?.entryAtr4h === 'number' ? pos.meta.entryAtr4h : null;
      const atr4 = f4h?.atr14 && f4h.atr14 > 0 ? f4h.atr14 : fallback;
      if (!atr4 || atr4 <= 0) return null;
      return { newStop: trailStop(pos, atr4, 3.0) };
    },
  };
}

function makeF1Hooks(coin: LoadedCoin, requireHtfAlign: boolean): StrategyHooks {
  const { candles1h, atr1h, features4h, causal4hIdxFor1h } = coin;
  return {
    name: requireHtfAlign ? 'F1B_1H_IMP_HTF' : 'F1_1H_IMPULSE',
    cooldownAfterStopBars: 2,
    onBarFlat: (i): EntrySignal | null => {
      if (i < 60) return null;
      const c = candles1h[i];
      const a = atr1h[i];
      if (!a || a <= 1e-12) return null;
      const body = c.close - c.open;
      if (Math.abs(body) / a < 2.2) return null;
      const side: TradeSide = body > 0 ? 'long' : 'short';
      if (requireHtfAlign) {
        const idx4h = causal4hIdxFor1h[i];
        if (idx4h < 0) return null;
        const f4h = features4h[idx4h];
        if (!f4h || f4h.htfEmaDir !== side || f4h.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
      }
      return {
        side,
        stopLoss: side === 'long' ? c.close - 2.0 * a : c.close + 2.0 * a,
        maxHoldBars: 16,
      };
    },
  };
}

function makeP1PullbackHooks(coin: LoadedCoin): StrategyHooks {
  const { candles4h, features4h } = coin;
  return {
    name: 'P1_4H_PULLBACK',
    cooldownAfterStopBars: 2,
    onBarFlat: (i): EntrySignal | null => {
      const f = features4h[i];
      if (!f || !f.atr14 || f.atr14 <= 0) return null;
      if (f.stkCenterLow === null || f.stkCenterHigh === null) return null;
      if (f.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
      if (f.htfEmaDir !== 'long' && f.htfEmaDir !== 'short') return null;
      const side: TradeSide = f.htfEmaDir;
      const bar = candles4h[i];
      const atr = f.atr14;

      if (side === 'long') {
        // Price pulled back near ZG and reclaimed bullishly with taker dominance
        const zg = f.stkCenterHigh;
        const touchedZone = bar.low <= zg + 0.6 * atr && bar.low >= zg - 0.8 * atr;
        const reclaimed = bar.close > zg && bar.close > bar.open && f.takerBuyShare >= 0.54;
        if (!(touchedZone && reclaimed)) return null;
      } else {
        const zd = f.stkCenterLow;
        const touchedZone = bar.high >= zd - 0.6 * atr && bar.high <= zd + 0.8 * atr;
        const reclaimed = bar.close < zd && bar.close < bar.open && f.takerBuyShare <= 0.46;
        if (!(touchedZone && reclaimed)) return null;
      }

      return {
        side,
        stopLoss: side === 'long' ? f.close - 1.8 * atr : f.close + 1.8 * atr,
        regime: f.regimeV2,
      };
    },
    onBarPosition: (i, pos): ExitUpdate | null => {
      const f = features4h[i];
      if (!f || !f.atr14 || f.atr14 <= 0) return null;
      const center = centerProtectionStop(f, pos);
      const trail = trailStop(pos, f.atr14, 3.0);
      const stop = mergeProtectiveStop(pos.side, [pos.currentStop, center, trail]);
      return stop === null ? null : { newStop: stop };
    },
  };
}

function makeM1ChopMrHooks(coin: LoadedCoin): StrategyHooks {
  const { candles4h, features4h } = coin;
  return {
    name: 'M1_4H_CHOP_MR',
    cooldownAfterStopBars: 2,
    onBarFlat: (i): EntrySignal | null => {
      const f = features4h[i];
      if (!f || !f.atr14 || f.atr14 <= 0) return null;
      if (f.regimeV2 !== 'R3_WIDE_CHOP' && f.regimeV2 !== 'R2_SQUEEZE_COMPRESSION') return null;
      if (
        f.stkCenterLow === null ||
        f.stkCenterHigh === null ||
        f.stkCenterWidthAtr === null ||
        f.stkCenterWidthAtr < 1.8
      ) {
        return null;
      }
      if (f.shockRatio !== null && f.shockRatio >= 2.8) return null;
      const bar = candles4h[i];
      const atr = f.atr14;
      const zd = f.stkCenterLow;
      const zg = f.stkCenterHigh;
      const zm = (zd + zg) / 2;
      const width = zg - zd;

      // Trigger: either causal stroke divergence OR false sweep of center boundary closing back inside
      let side: TradeSide | null = null;
      if (f.stkDivSide === 'long' && f.stkDivConfirmLag === 0 && bar.close <= zm) {
        side = 'long';
      } else if (f.stkDivSide === 'short' && f.stkDivConfirmLag === 0 && bar.close >= zm) {
        side = 'short';
      } else if (bar.low < zd && bar.close > zd && bar.close < zm && f.takerBuyShare >= 0.52) {
        side = 'long';
      } else if (bar.high > zg && bar.close < zg && bar.close > zm && f.takerBuyShare <= 0.48) {
        side = 'short';
      }
      if (!side) return null;

      const tp1 = side === 'long'
        ? (zm > bar.close + 0.3 * atr ? zm : bar.close + 1.2 * atr)
        : (zm < bar.close - 0.3 * atr ? zm : bar.close - 1.2 * atr);
      const tp2 = side === 'long'
        ? Math.max(zg - 0.15 * width, tp1 + 0.5 * atr)
        : Math.min(zd + 0.15 * width, tp1 - 0.5 * atr);

      return {
        side,
        stopLoss: side === 'long' ? bar.close - 1.6 * atr : bar.close + 1.6 * atr,
        tp1,
        tp1Fraction: 0.5,
        moveToBeAfterTp1: true,
        beOffsetR: 0.05,
        tp2,
        maxHoldBars: 24,
        regime: f.regimeV2,
      };
    },
  };
}

// ---------- Metrics & Portfolio Ledger ----------

interface ExtendedSummary {
  trades: number;
  tradesPerWeek: number;
  winRatePct: number;
  netMean8Pct: number;
  netMean12Pct: number;
  totalNet8Pct: number;
  profitFactor8: number;
  sharpe8: number;
  maxDrawdown8Pct: number;
  breakevenSlippageBpsPerSide: number;
  exTop2Net8Pct: number;
  exTop5Net8Pct: number;
  yearlyNet8: Record<string, { trades: number; mean8: number; total8: number }>;
}

function computeExtendedSummary(trades: readonly TradeRecord[], spanYears: number): ExtendedSummary {
  const s = summarizeTrades(trades, spanYears);
  const nets = trades.map((t) => t.netPct8);
  const sortedDesc = [...nets].sort((a, b) => b - a);
  const sumAll = nets.reduce((a, b) => a + b, 0);
  const exTop2 = sumAll - sortedDesc.slice(0, 2).reduce((a, b) => a + b, 0);
  const exTop5 = sumAll - sortedDesc.slice(0, 5).reduce((a, b) => a + b, 0);
  // netPct8 includes 16 bps (8+8) total fee/slippage, so gross-after-funding = netPct8 + 0.16
  // Breakeven slippage per side (bps) = ((mean(netPct8) + 0.16) / 2) * 100
  const meanGrossAfterFundPct = trades.length > 0 ? s.netMean8Pct + 0.16 : 0;
  const breakevenBps = (meanGrossAfterFundPct / 2) * 100;
  const wins = trades.filter((t) => t.netPct8 > 0).length;
  const winRatePct = trades.length > 0 ? (wins / trades.length) * 100 : 0;

  const yearlyNet8: Record<string, { trades: number; mean8: number; total8: number }> = {};
  for (const yr of [2022, 2023, 2024, 2025, 2026]) {
    const yt = trades.filter((t) => new Date(t.entryTime * 1000).getUTCFullYear() === yr);
    const tot = yt.reduce((a, b) => a + b.netPct8, 0);
    yearlyNet8[String(yr)] = {
      trades: yt.length,
      mean8: yt.length > 0 ? Number((tot / yt.length).toFixed(3)) : 0,
      total8: Number(tot.toFixed(1)),
    };
  }

  return {
    trades: s.trades,
    tradesPerWeek: Number((s.trades / Math.max(1, spanYears * 52.18)).toFixed(2)),
    winRatePct: Number(winRatePct.toFixed(1)),
    netMean8Pct: Number(s.netMean8Pct.toFixed(3)),
    netMean12Pct: Number(s.netMean12Pct.toFixed(3)),
    totalNet8Pct: Number(s.totalNet8Pct.toFixed(1)),
    profitFactor8: Number(s.profitFactor8.toFixed(2)),
    sharpe8: Number(s.sharpe8.toFixed(2)),
    maxDrawdown8Pct: Number(s.maxDrawdown8Pct.toFixed(1)),
    breakevenSlippageBpsPerSide: Number(breakevenBps.toFixed(1)),
    exTop2Net8Pct: Number(exTop2.toFixed(1)),
    exTop5Net8Pct: Number(exTop5.toFixed(1)),
    yearlyNet8,
  };
}

interface TaggedTrade extends TradeRecord {
  strategyId: StrategyId;
  archetype: CoinArchetype;
  minNotional: number;
  riskWeight: number;
  priority: number;
}

interface PortfolioConfig {
  id: string;
  nameZh: string;
  initialEquity: number;
  maxConcurrent: number;
  maxSameDir: number;
  maxGrossExposureFrac: number;
  baseRiskPerTradePct: number;
  costMode: '8bps' | '12bps';
  allowMinNotionalBumpToPct?: number; // max risk% allowed if bumped to minNotional
}

interface PortfolioResult {
  id: string;
  nameZh: string;
  initialEquity: number;
  terminalEquity: number;
  totalReturnPct: number;
  cagrPct: number;
  sharpe: number;
  maxDrawdownPct: number;
  calmar: number;
  tradesTaken: number;
  tradesPerWeek: number;
  winRatePct: number;
  skippedConc: number;
  skippedDirCap: number;
  skippedMargin: number;
  skippedMinNotional: number;
  skippedDupSymbol: number;
  maxConsecLosses: number;
  avgGrossExposurePct: number;
  yearlyReturnPct: Record<string, number>;
  byStrategy: Record<string, { trades: number; pnlUsd: number; winRatePct: number }>;
}

function simulateConcurrentPortfolio(
  candidates: readonly TaggedTrade[],
  cfg: PortfolioConfig,
  startSec: number,
  endSec: number,
): PortfolioResult {
  const filtered = candidates
    .filter((t) => t.entryTime >= startSec && t.exitTime <= endSec)
    .sort((a, b) => a.entryTime - b.entryTime || b.priority - a.priority || a.symbol.localeCompare(b.symbol));

  interface OpenPos {
    symbol: string;
    strategyId: StrategyId;
    side: TradeSide;
    exitTime: number;
    notional: number;
    pnlUsd: number;
  }

  let equity = cfg.initialEquity;
  let peak = equity;
  let maxDdPct = 0;
  const open: OpenPos[] = [];
  let taken = 0;
  let wins = 0;
  let consec = 0;
  let maxConsec = 0;
  let skippedConc = 0;
  let skippedDirCap = 0;
  let skippedMargin = 0;
  let skippedMinNotional = 0;
  let skippedDupSymbol = 0;
  let exposureSum = 0;
  let exposureSamples = 0;

  const dailyPnl = new Map<string, number>();
  const yearStartEq = new Map<number, number>();
  const yearEndEq = new Map<number, number>();
  const byStrat = new Map<string, { trades: number; wins: number; pnlUsd: number }>();

  const settleUpTo = (ts: number) => {
    // Settle in chronological exitTime order
    const closing = open
      .filter((p) => p.exitTime <= ts)
      .sort((a, b) => a.exitTime - b.exitTime);
    if (closing.length === 0) return;
    for (const p of closing) {
      const idx = open.indexOf(p);
      if (idx >= 0) open.splice(idx, 1);
      const yr = new Date(p.exitTime * 1000).getUTCFullYear();
      if (!yearStartEq.has(yr)) yearStartEq.set(yr, equity);
      const prevEq = equity;
      equity += p.pnlUsd;
      yearEndEq.set(yr, equity);
      if (equity > peak) peak = equity;
      const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
      if (dd > maxDdPct) maxDdPct = dd;
      const day = new Date(p.exitTime * 1000).toISOString().slice(0, 10);
      dailyPnl.set(day, (dailyPnl.get(day) ?? 0) + (prevEq > 0 ? p.pnlUsd / prevEq : 0));

      if (p.pnlUsd > 0) {
        wins++;
        consec = 0;
      } else {
        consec++;
        if (consec > maxConsec) maxConsec = consec;
      }
      const st = byStrat.get(p.strategyId) ?? { trades: 0, wins: 0, pnlUsd: 0 };
      st.trades++;
      if (p.pnlUsd > 0) st.wins++;
      st.pnlUsd += p.pnlUsd;
      byStrat.set(p.strategyId, st);
    }
  };

  for (const t of filtered) {
    settleUpTo(t.entryTime);
    if (equity <= 10) break;

    if (open.some((p) => p.symbol === t.symbol)) {
      skippedDupSymbol++;
      continue;
    }
    if (open.length >= cfg.maxConcurrent) {
      skippedConc++;
      continue;
    }
    const sameDirCount = open.filter((p) => p.side === t.side).length;
    if (sameDirCount >= cfg.maxSameDir) {
      skippedDirCap++;
      continue;
    }

    const usedNotional = open.reduce((a, b) => a + b.notional, 0);
    const maxAllowedNotional = equity * cfg.maxGrossExposureFrac - usedNotional;
    if (maxAllowedNotional < t.minNotional) {
      skippedMargin++;
      continue;
    }

    const stopFrac = Math.max(0.005, t.riskPct / 100);
    const targetRiskUsd = equity * ((cfg.baseRiskPerTradePct * t.riskWeight) / 100);
    let notional = targetRiskUsd / stopFrac;

    // Cap per single position at 1x equity * maxGrossExposureFrac / max(1, min(2, maxConcurrent)) or remaining budget
    const perSlotCap = equity * Math.min(0.65, cfg.maxGrossExposureFrac / Math.max(1, Math.min(cfg.maxConcurrent, 2)));
    notional = Math.min(notional, perSlotCap, maxAllowedNotional);

    if (notional < t.minNotional) {
      const bumpedRiskPct = ((t.minNotional * stopFrac) / equity) * 100;
      const bumpLimit = cfg.allowMinNotionalBumpToPct ?? cfg.baseRiskPerTradePct * 1.6;
      if (t.minNotional <= maxAllowedNotional && bumpedRiskPct <= bumpLimit) {
        notional = t.minNotional;
      } else {
        skippedMinNotional++;
        continue;
      }
    }

    const netPct = cfg.costMode === '8bps' ? t.netPct8 : t.netPct12;
    const pnlUsd = notional * (netPct / 100);
    open.push({
      symbol: t.symbol,
      strategyId: t.strategyId,
      side: t.side,
      exitTime: t.exitTime,
      notional,
      pnlUsd,
    });
    taken++;
    exposureSum += ((usedNotional + notional) / equity) * 100;
    exposureSamples++;
  }

  settleUpTo(endSec + 86400 * 365);

  const years = Math.max(0.25, (endSec - startSec) / (365.25 * 86400));
  const totalReturnPct = ((equity - cfg.initialEquity) / cfg.initialEquity) * 100;
  const cagrPct = (Math.pow(Math.max(0.01, equity / cfg.initialEquity), 1 / years) - 1) * 100;

  // Daily Sharpe across all calendar days in window
  const totalDays = Math.max(30, Math.round((endSec - startSec) / 86400));
  const rets: number[] = [];
  for (let d = 0; d < totalDays; d++) {
    const iso = new Date((startSec + d * 86400) * 1000).toISOString().slice(0, 10);
    rets.push(dailyPnl.get(iso) ?? 0);
  }
  const meanR = rets.reduce((a, b) => a + b, 0) / rets.length;
  let varR = 0;
  for (const r of rets) varR += (r - meanR) ** 2;
  const stdR = Math.sqrt(varR / Math.max(1, rets.length - 1));
  const sharpe = stdR > 1e-12 ? (meanR / stdR) * Math.sqrt(365) : 0;

  const yearlyReturnPct: Record<string, number> = {};
  for (const [yr, sEq] of yearStartEq.entries()) {
    const eEq = yearEndEq.get(yr) ?? sEq;
    yearlyReturnPct[String(yr)] = Number((((eEq - sEq) / sEq) * 100).toFixed(1));
  }

  const byStrategyOut: PortfolioResult['byStrategy'] = {};
  for (const [sid, st] of byStrat.entries()) {
    byStrategyOut[sid] = {
      trades: st.trades,
      pnlUsd: Number(st.pnlUsd.toFixed(2)),
      winRatePct: Number(((st.wins / Math.max(1, st.trades)) * 100).toFixed(1)),
    };
  }

  return {
    id: cfg.id,
    nameZh: cfg.nameZh,
    initialEquity: cfg.initialEquity,
    terminalEquity: Number(equity.toFixed(2)),
    totalReturnPct: Number(totalReturnPct.toFixed(1)),
    cagrPct: Number(cagrPct.toFixed(1)),
    sharpe: Number(sharpe.toFixed(2)),
    maxDrawdownPct: Number(maxDdPct.toFixed(1)),
    calmar: Number((maxDdPct > 0.1 ? cagrPct / maxDdPct : 0).toFixed(2)),
    tradesTaken: taken,
    tradesPerWeek: Number((taken / (years * 52.18)).toFixed(2)),
    winRatePct: Number(((wins / Math.max(1, taken)) * 100).toFixed(1)),
    skippedConc,
    skippedDirCap,
    skippedMargin,
    skippedMinNotional,
    skippedDupSymbol,
    maxConsecLosses: maxConsec,
    avgGrossExposurePct: Number((exposureSamples > 0 ? exposureSum / exposureSamples : 0).toFixed(1)),
    yearlyReturnPct,
    byStrategy: byStrategyOut,
  };
}

// ---------- Main Orchestrator ----------

async function main() {
  await mkdir(RESEARCH_RESULTS_DIR, { recursive: true });
  const profJson = JSON.parse(
    await readFile(join(RESEARCH_RESULTS_DIR, 'universe-24-profiles.json'), 'utf8'),
  ) as { profiles: UniverseCoinProfile[] };

  console.log(`[multi-strat] Loading 24 coins (4h/1h klines + causal Chan features + funding)...`);
  const coins: LoadedCoin[] = [];
  for (const profile of profJson.profiles) {
    const sym = profile.symbol;
    const [k4, k1, fd, f4Raw, f1Raw] = await Promise.all([
      loadKlines(sym, '4h'),
      loadKlines(sym, '1h'),
      loadFunding(sym),
      readFile(join(RESEARCH_CACHE_DIR, `features-${sym}-4h.json`), 'utf8').then((s) => JSON.parse(s) as FeatureDataset),
      readFile(join(RESEARCH_CACHE_DIR, `features-${sym}-1h.json`), 'utf8').then((s) => JSON.parse(s) as FeatureDataset),
    ]);
    const aligned4 = alignFeatureDataset(k4.candles, f4Raw);
    const aligned1 = alignFeatureDataset(k1.candles, f1Raw);
    const ind1 = computeIndicatorSeries(k1.candles);
    const causal4hIdxFor1h = buildCausal4hIdxFor1h(k1.candles, k4.candles);
    coins.push({
      profile,
      candles4h: k4.candles,
      features4h: aligned4.aligned,
      featureStart4h: aligned4.startIdx,
      candles1h: k1.candles,
      features1h: aligned1.aligned,
      featureStart1h: aligned1.startIdx,
      atr1h: ind1.atr14,
      funding: fd.samples,
      causal4hIdxFor1h,
    });
  }
  console.log(`[multi-strat] Loaded all ${coins.length} coins cleanly!`);

  // Common 3-year window where ALL 24 coins have both 4h & 1h coverage
  const commonStartSec = Math.max(...coins.map((c) => c.candles1h[c.featureStart1h]?.time ?? c.candles1h[60].time));
  const commonEndSec = Math.min(...coins.map((c) => c.candles4h[c.candles4h.length - 1].time));
  const commonYears = (commonEndSec - commonStartSec) / (365.25 * 86400);
  console.log(
    `[multi-strat] Common 24-coin window: ${new Date(commonStartSec * 1000).toISOString().slice(0, 10)} -> ${new Date(commonEndSec * 1000).toISOString().slice(0, 10)} (${commonYears.toFixed(2)}y)`,
  );

  // Run all 7 strategies on all 24 coins
  const tradesByStrategyCoin = new Map<StrategyId, Map<string, TradeRecord[]>>();
  for (const s of STRATEGIES) tradesByStrategyCoin.set(s.id, new Map());

  for (const coin of coins) {
    const sym = coin.profile.symbol;
    const hooksMap: Record<StrategyId, { interval: '4h' | '1h'; hooks: StrategyHooks }> = {
      C1_4H_N45: { interval: '4h', hooks: makeC1VariantHooks(coin, 45, 'C1_4H_N45') },
      C1_4H_N25: { interval: '4h', hooks: makeC1VariantHooks(coin, 25, 'C1_4H_N25') },
      C4_MTF_1H: { interval: '1h', hooks: makeC4Hooks(coin) },
      F1_1H_IMPULSE: { interval: '1h', hooks: makeF1Hooks(coin, false) },
      F1B_1H_IMP_HTF: { interval: '1h', hooks: makeF1Hooks(coin, true) },
      P1_4H_PULLBACK: { interval: '4h', hooks: makeP1PullbackHooks(coin) },
      M1_4H_CHOP_MR: { interval: '4h', hooks: makeM1ChopMrHooks(coin) },
    };

    for (const s of STRATEGIES) {
      const cfg = hooksMap[s.id];
      const trades = simulateStrategy({
        symbol: sym,
        interval: cfg.interval,
        candles: cfg.interval === '4h' ? coin.candles4h : coin.candles1h,
        funding: coin.funding,
        startIdx: cfg.interval === '4h' ? coin.featureStart4h : coin.featureStart1h,
        endIdx: cfg.interval === '4h' ? coin.candles4h.length : coin.candles1h.length,
        strategy: cfg.hooks,
      });
      tradesByStrategyCoin.get(s.id)!.set(sym, trades);
    }
  }

  // 1. Cohort Summary Table (DEV_3 vs BLIND1_4 vs BLIND2_17 vs ALL_24)
  console.log('\n================ 1. STRATEGY MATRIX BY COHORT (FULL SPAN, 8bps MAIN / 12bps STRESS) ================');
  const cohortReport: Record<string, Record<string, ExtendedSummary & { posCoins: number; totalCoins: number }>> = {};

  for (const s of STRATEGIES) {
    cohortReport[s.id] = {};
    console.log(`\n>>> ${s.id} (${s.nameZh} | ${s.interval})`);
    console.log('Cohort    | Pos/Tot | Trades | Trd/Wk | WR%   | Mean8%  | Mean12% | PF8  | Shp8 | BE_bps | ExTop5% | 2025Mean | 2026Mean');
    for (const cohort of ['DEV_3', 'BLIND1_4', 'BLIND2_17', 'ALL_24'] as const) {
      const group = cohort === 'ALL_24' ? coins : coins.filter((c) => c.profile.cohort === cohort);
      const pooled: TradeRecord[] = [];
      let posCoins = 0;
      let totalSpanYears = 0;
      for (const c of group) {
        const ts = tradesByStrategyCoin.get(s.id)!.get(c.profile.symbol) ?? [];
        pooled.push(...ts);
        const tot8 = ts.reduce((a, b) => a + b.netPct8, 0);
        if (tot8 > 0) posCoins++;
        totalSpanYears += s.interval === '4h' ? c.profile.span4hYears : c.profile.span1hYears;
      }
      const avgYears = totalSpanYears / Math.max(1, group.length);
      const ext = computeExtendedSummary(pooled, avgYears);
      cohortReport[s.id][cohort] = { ...ext, posCoins, totalCoins: group.length };
      console.log(
        `${cohort.padEnd(9)} | ${String(posCoins).padStart(2)}/${String(group.length).padEnd(4)} | ${String(ext.trades).padStart(6)} | ${ext.tradesPerWeek.toFixed(2).padStart(6)} | ${ext.winRatePct.toFixed(1).padStart(5)} | ${(ext.netMean8Pct >= 0 ? '+' : '') + ext.netMean8Pct.toFixed(3).padStart(6)} | ${(ext.netMean12Pct >= 0 ? '+' : '') + ext.netMean12Pct.toFixed(3).padStart(6)} | ${ext.profitFactor8.toFixed(2).padStart(4)} | ${ext.sharpe8.toFixed(2).padStart(4)} | ${ext.breakevenSlippageBpsPerSide.toFixed(1).padStart(6)} | ${ext.exTop5Net8Pct.toFixed(1).padStart(7)} | ${ext.yearlyNet8['2025'].mean8.toFixed(2).padStart(8)} | ${ext.yearlyNet8['2026'].mean8.toFixed(2).padStart(8)}`,
      );
    }
  }

  // 2. Strategy × Coin Archetype Matrix
  console.log('\n================ 2. STRATEGY × COIN ARCHETYPE MATRIX (ALL 24 COINS) ================');
  const archetypes: CoinArchetype[] = ['A_MAJOR_TREND', 'B_TREND_ALT', 'C_HIGHVOL_BETA', 'D_MEAN_REVERT'];
  const archetypeMatrix: Record<string, Record<CoinArchetype, ExtendedSummary & { posCoins: number; totalCoins: number }>> = {};

  for (const s of STRATEGIES) {
    archetypeMatrix[s.id] = {} as Record<CoinArchetype, ExtendedSummary & { posCoins: number; totalCoins: number }>;
    console.log(`\n>>> ${s.id} (${s.nameZh})`);
    console.log('Archetype      | Pos/Tot | Trades | Trd/Wk | WR%   | Mean8%  | PF8  | Shp8 | BE_bps | 2025Mean | 2026Mean');
    for (const arch of archetypes) {
      const group = coins.filter((c) => c.profile.archetype === arch);
      const pooled: TradeRecord[] = [];
      let posCoins = 0;
      let totalSpanYears = 0;
      for (const c of group) {
        const ts = tradesByStrategyCoin.get(s.id)!.get(c.profile.symbol) ?? [];
        pooled.push(...ts);
        if (ts.reduce((a, b) => a + b.netPct8, 0) > 0) posCoins++;
        totalSpanYears += s.interval === '4h' ? c.profile.span4hYears : c.profile.span1hYears;
      }
      const ext = computeExtendedSummary(pooled, totalSpanYears / Math.max(1, group.length));
      archetypeMatrix[s.id][arch] = { ...ext, posCoins, totalCoins: group.length };
      console.log(
        `${arch.padEnd(14)} | ${String(posCoins).padStart(2)}/${String(group.length).padEnd(4)} | ${String(ext.trades).padStart(6)} | ${ext.tradesPerWeek.toFixed(2).padStart(6)} | ${ext.winRatePct.toFixed(1).padStart(5)} | ${(ext.netMean8Pct >= 0 ? '+' : '') + ext.netMean8Pct.toFixed(3).padStart(6)} | ${ext.profitFactor8.toFixed(2).padStart(4)} | ${ext.sharpe8.toFixed(2).padStart(4)} | ${ext.breakevenSlippageBpsPerSide.toFixed(1).padStart(6)} | ${ext.yearlyNet8['2025'].mean8.toFixed(2).padStart(8)} | ${ext.yearlyNet8['2026'].mean8.toFixed(2).padStart(8)}`,
      );
    }
  }

  // 3. Per-Coin Breakdown across top strategies
  console.log('\n================ 3. PER-COIN MEAN8% (TRADES) ACROSS ALL 7 STRATEGIES ================');
  const perCoinMatrix: Record<string, Record<StrategyId, { trades: number; mean8: number; pf8: number; tot8: number }>> = {};
  console.log('Symbol       | Arch           | Min$ | C1_N45       | C1_N25       | C4_MTF       | F1_IMP       | F1B_HTF      | P1_PB        | M1_MR');
  for (const c of coins) {
    const sym = c.profile.symbol;
    perCoinMatrix[sym] = {} as Record<StrategyId, { trades: number; mean8: number; pf8: number; tot8: number }>;
    const cells: string[] = [];
    for (const s of STRATEGIES) {
      const ts = tradesByStrategyCoin.get(s.id)!.get(sym) ?? [];
      const sum = summarizeTrades(ts, s.interval === '4h' ? c.profile.span4hYears : c.profile.span1hYears);
      perCoinMatrix[sym][s.id] = {
        trades: sum.trades,
        mean8: Number(sum.netMean8Pct.toFixed(2)),
        pf8: Number(sum.profitFactor8.toFixed(2)),
        tot8: Number(sum.totalNet8Pct.toFixed(1)),
      };
      const sign = sum.netMean8Pct >= 0 ? '+' : '';
      cells.push(`${sign}${sum.netMean8Pct.toFixed(2)}%(${String(sum.trades).padStart(3)})`.padStart(12));
    }
    console.log(
      `${sym.padEnd(12)} | ${c.profile.archetype.padEnd(14)} | $${String(c.profile.minNotional).padStart(3)} | ${cells.join(' | ')}`,
    );
  }

  // 4. Realistic Multi-Strategy Concurrent Portfolio Simulation ($221 & $1000, Common 3Y Window)
  const buildPool = (
    selector: (coin: LoadedCoin, strategyId: StrategyId) => { riskWeight: number; priority: number } | null,
  ): TaggedTrade[] => {
    const out: TaggedTrade[] = [];
    for (const c of coins) {
      for (const s of STRATEGIES) {
        const sel = selector(c, s.id);
        if (!sel) continue;
        const ts = tradesByStrategyCoin.get(s.id)!.get(c.profile.symbol) ?? [];
        for (const t of ts) {
          out.push({
            ...t,
            strategyId: s.id,
            archetype: c.profile.archetype,
            minNotional: c.profile.minNotional,
            riskWeight: sel.riskWeight,
            priority: sel.priority,
          });
        }
      }
    }
    return out;
  };

  // Top 12 liquid $5-$20 coins across all 4 archetypes (excluding BTC $50 minNotional for $221 slot friendliness, or including ETH $20)
  const TOP12_MICRO = new Set([
    'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'DOGEUSDT', 'XRPUSDT', 'AVAXUSDT',
    'LINKUSDT', 'ADAUSDT', 'NEARUSDT', 'SUIUSDT', 'AAVEUSDT', '1000PEPEUSDT',
  ]);
  const DEV3_SET = new Set(['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);

  const portfolioScenarios: Array<{ trades: TaggedTrade[]; cfg: PortfolioConfig }> = [
    // P0: Current live baseline ($221, 3 coins, C1_N45, maxConc=1)
    {
      trades: buildPool((c, s) => (DEV3_SET.has(c.profile.symbol) && s === 'C1_4H_N45' ? { riskWeight: 1, priority: 10 } : null)),
      cfg: {
        id: 'P0_LIVE_3COIN_1SLOT',
        nameZh: '现役实盘基线(3币 C1_N45 1槽)',
        initialEquity: 221,
        maxConcurrent: 1,
        maxSameDir: 1,
        maxGrossExposureFrac: 0.90,
        baseRiskPerTradePct: 1.5,
        costMode: '8bps',
      },
    },
    // P1: C1_N45 expanded to Top-12 liquid coins, 2 slots
    {
      trades: buildPool((c, s) => (TOP12_MICRO.has(c.profile.symbol) && s === 'C1_4H_N45' ? { riskWeight: 1, priority: 10 } : null)),
      cfg: {
        id: 'P1_C1_12COIN_2SLOT',
        nameZh: 'C1_N45 扩12币 2并发槽($221)',
        initialEquity: 221,
        maxConcurrent: 2,
        maxSameDir: 2,
        maxGrossExposureFrac: 0.90,
        baseRiskPerTradePct: 1.2,
        costMode: '8bps',
      },
    },
    // P2: C1_N45 expanded to Top-12 liquid coins, 3 slots (dirCap=2)
    {
      trades: buildPool((c, s) => (TOP12_MICRO.has(c.profile.symbol) && s === 'C1_4H_N45' ? { riskWeight: 1, priority: 10 } : null)),
      cfg: {
        id: 'P2_C1_12COIN_3SLOT',
        nameZh: 'C1_N45 扩12币 3并发槽($221)',
        initialEquity: 221,
        maxConcurrent: 3,
        maxSameDir: 2,
        maxGrossExposureFrac: 0.90,
        baseRiskPerTradePct: 1.0,
        costMode: '8bps',
      },
    },
    // P3: C1_N45 ALL 24 coins (excluding $50 BTC for $221 or allowing bump), 3 slots
    {
      trades: buildPool((c, s) => (s === 'C1_4H_N45' ? { riskWeight: 1, priority: 10 } : null)),
      cfg: {
        id: 'P3_C1_24COIN_3SLOT',
        nameZh: 'C1_N45 全24币 3并发槽($221)',
        initialEquity: 221,
        maxConcurrent: 3,
        maxSameDir: 2,
        maxGrossExposureFrac: 0.90,
        baseRiskPerTradePct: 1.0,
        costMode: '8bps',
      },
    },
    // P4: Archetype-Differentiated Multi-Strategy (C1_N45 all + C4_MTF on non-D + P1_PULLBACK on A/B/C)
    {
      trades: buildPool((c, s) => {
        if (!TOP12_MICRO.has(c.profile.symbol)) return null;
        if (s === 'C1_4H_N45') return { riskWeight: 1.0, priority: 30 };
        if (s === 'C4_MTF_1H' && c.profile.archetype !== 'D_MEAN_REVERT') return { riskWeight: 0.7, priority: 20 };
        if (s === 'P1_4H_PULLBACK' && c.profile.archetype !== 'D_MEAN_REVERT') return { riskWeight: 0.8, priority: 15 };
        return null;
      }),
      cfg: {
        id: 'P4_ARCH_DUAL_12COIN',
        nameZh: '分型多策略(12币 C1+非D区C4+P1回踩)',
        initialEquity: 221,
        maxConcurrent: 3,
        maxSameDir: 2,
        maxGrossExposureFrac: 0.90,
        baseRiskPerTradePct: 1.0,
        costMode: '8bps',
      },
    },
    // P5: Archetype-Differentiated + F1B Trend-Aligned 1h Impulse Satellite (micro risk 0.5x on B/C)
    {
      trades: buildPool((c, s) => {
        if (!TOP12_MICRO.has(c.profile.symbol)) return null;
        if (s === 'C1_4H_N45') return { riskWeight: 1.0, priority: 30 };
        if (s === 'C4_MTF_1H' && c.profile.archetype !== 'D_MEAN_REVERT') return { riskWeight: 0.7, priority: 20 };
        if (s === 'F1B_1H_IMP_HTF' && (c.profile.archetype === 'B_TREND_ALT' || c.profile.archetype === 'C_HIGHVOL_BETA')) {
          return { riskWeight: 0.5, priority: 10 };
        }
        return null;
      }),
      cfg: {
        id: 'P5_ARCH_TRIPLE_F1B',
        nameZh: '分型三核(12币 C1+C4+B/C区F1B轻仓)',
        initialEquity: 221,
        maxConcurrent: 3,
        maxSameDir: 2,
        maxGrossExposureFrac: 0.90,
        baseRiskPerTradePct: 1.0,
        costMode: '8bps',
      },
    },
    // P6: Naive One-Size-Fits-All Control (all 12 coins run C1 + C4 + F1 + M1 indiscriminately)
    {
      trades: buildPool((c, s) => {
        if (!TOP12_MICRO.has(c.profile.symbol)) return null;
        if (s === 'C1_4H_N45' || s === 'C4_MTF_1H' || s === 'F1_1H_IMPULSE' || s === 'M1_4H_CHOP_MR') {
          return { riskWeight: 0.8, priority: s === 'C1_4H_N45' ? 20 : 10 };
        }
        return null;
      }),
      cfg: {
        id: 'P6_NAIVE_ALL_IN_ONE',
        nameZh: '无差别混跑对照(12币全策略混跑)',
        initialEquity: 221,
        maxConcurrent: 3,
        maxSameDir: 2,
        maxGrossExposureFrac: 0.90,
        baseRiskPerTradePct: 1.0,
        costMode: '8bps',
      },
    },
    // P7: Stress-Cost (12 bps/side) check on P4 Archetype Multi-Strategy
    {
      trades: buildPool((c, s) => {
        if (!TOP12_MICRO.has(c.profile.symbol)) return null;
        if (s === 'C1_4H_N45') return { riskWeight: 1.0, priority: 30 };
        if (s === 'C4_MTF_1H' && c.profile.archetype !== 'D_MEAN_REVERT') return { riskWeight: 0.7, priority: 20 };
        if (s === 'P1_4H_PULLBACK' && c.profile.archetype !== 'D_MEAN_REVERT') return { riskWeight: 0.8, priority: 15 };
        return null;
      }),
      cfg: {
        id: 'P7_ARCH_DUAL_12BPS_STRESS',
        nameZh: '分型多策略 12bps极限压测($221)',
        initialEquity: 221,
        maxConcurrent: 3,
        maxSameDir: 2,
        maxGrossExposureFrac: 0.90,
        baseRiskPerTradePct: 1.0,
        costMode: '12bps',
      },
    },
    // P8: $1000 reference on P4 Archetype Multi-Strategy (ALL 24 coins)
    {
      trades: buildPool((c, s) => {
        if (s === 'C1_4H_N45') return { riskWeight: 1.0, priority: 30 };
        if (s === 'C4_MTF_1H' && c.profile.archetype !== 'D_MEAN_REVERT') return { riskWeight: 0.7, priority: 20 };
        if (s === 'P1_4H_PULLBACK' && c.profile.archetype !== 'D_MEAN_REVERT') return { riskWeight: 0.8, priority: 15 };
        return null;
      }),
      cfg: {
        id: 'P8_ARCH_24COIN_1000USD',
        nameZh: '分型多策略 24币3槽($1000参考)',
        initialEquity: 1000,
        maxConcurrent: 3,
        maxSameDir: 2,
        maxGrossExposureFrac: 0.90,
        baseRiskPerTradePct: 1.0,
        costMode: '8bps',
      },
    },
  ];

  console.log('\n================ 4. REALISTIC $221 / $1000 CONCURRENT PORTFOLIO SIMULATION (COMMON 3Y) ================');
  console.log('Portfolio ID               | EqEnd$  | Ret%   | CAGR% | Shp  | MaxDD% | Calmr | Trd/Wk | WR%   | MaxCL | SkipMin | 2024%  | 2025%  | 2026%');
  const portfolioResults: PortfolioResult[] = [];
  for (const sc of portfolioScenarios) {
    const res = simulateConcurrentPortfolio(sc.trades, sc.cfg, commonStartSec, commonEndSec);
    portfolioResults.push(res);
    console.log(
      `${res.id.padEnd(26)} | ${res.terminalEquity.toFixed(1).padStart(7)} | ${(res.totalReturnPct >= 0 ? '+' : '') + res.totalReturnPct.toFixed(1).padStart(5)} | ${(res.cagrPct >= 0 ? '+' : '') + res.cagrPct.toFixed(1).padStart(4)} | ${res.sharpe.toFixed(2).padStart(4)} | ${res.maxDrawdownPct.toFixed(1).padStart(6)} | ${res.calmar.toFixed(2).padStart(5)} | ${res.tradesPerWeek.toFixed(2).padStart(6)} | ${res.winRatePct.toFixed(1).padStart(5)} | ${String(res.maxConsecLosses).padStart(5)} | ${String(res.skippedMinNotional).padStart(7)} | ${String(res.yearlyReturnPct['2024'] ?? '-').padStart(6)} | ${String(res.yearlyReturnPct['2025'] ?? '-').padStart(6)} | ${String(res.yearlyReturnPct['2026'] ?? '-').padStart(6)}`,
    );
  }

  const outPath = join(RESEARCH_RESULTS_DIR, 'universe-24-multi-strategy.json');
  await writeFile(outPath, JSON.stringify({
    generatedAt: new Date().toISOString(),
    commonWindow: {
      startIso: new Date(commonStartSec * 1000).toISOString(),
      endIso: new Date(commonEndSec * 1000).toISOString(),
      years: Number(commonYears.toFixed(2)),
    },
    strategies: STRATEGIES,
    cohortReport,
    archetypeMatrix,
    perCoinMatrix,
    portfolioResults,
  }, null, 2));
  console.log(`\n[multi-strat] Saved full JSON report -> ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
