/**
 * P1 Offline Empirical Ablation Benchmark (24 Coins · 1h Bar-by-Bar Path Replay)
 *
 * Rigorously tests every P1 optimization candidate surfaced by the multi-model
 * review under identical 1h-resolution causal execution (pessimistic same-bar stop
 * priority, gap-through-stop fills at open, exact 8h Binance funding settlement,
 * 8/12/15/20 bps per-side cost grid, Ex-Top2/Ex-Top5, DEV_3 vs BLIND1_4 vs BLIND2_17):
 *
 *   Part A — C1_4H_N45 Exit-Side Ablation:
 *     - C1_BASE_4H         : Exact current production (4h close updates only)
 *     - C1_V1_1H_RATCHET   : 1h extreme tracking for Chandelier (short 2.8 ATR / post-trim 1.8 ATR)
 *     - C1_V2_1H_DIV_3R    : >=3R divergence trim also listens to confirmed 1h stroke divergence
 *     - C1_V3A_LONG_BE20R  : Long MFE >= 2.0R -> breakeven floor (+0.15R) at 1h close
 *     - C1_V3B_LONG_BE25R  : Long MFE >= 2.5R -> breakeven floor (+0.15R) at 1h close
 *     - C1_V3C_LONG_BE30R  : Long MFE >= 3.0R -> breakeven floor (+0.15R) at 1h close
 *     - C1_V4_HALF_PAD_05  : Long exchange-side disaster stop at halfLow_4h - 0.5*ATR4h
 *     - C1_V5A_BRAKE_25R35 : Long MFE >= 2.5R -> wide 3.5*ATR4h 1h Chandelier slow tail brake
 *     - C1_V5B_BRAKE_30R30 : Long MFE >= 3.0R -> wide 3.0*ATR4h 1h Chandelier slow tail brake
 *     - C1_V5C_BRAKE_30R35 : Long MFE >= 3.0R -> wide 3.5*ATR4h 1h Chandelier slow tail brake
 *
 *   Part B — P1_4H_PULLBACK Exit-Side Ablation:
 *     - P1_BASE_4H         : Exact current production (4h close 3.0*ATR4h trail + center protect)
 *     - P1_V1_1H_RATCHET   : 1h extreme tracking for P1's 3.0*ATR4h trail
 *     - P1_V2_1H_BE20R     : P1 1h ratchet + MFE >= 2.0R breakeven floor (+0.15R)
 *     - P1_V3_FRESH36      : P1 4h + stroke center freshness <= 36 bars (6 days)
 *
 *   Part C — 16-Coin M3 Concurrent Portfolio ($600 & $221, 3 slots, maxSameDir=2, 1x isolated):
 *     - PORT_M3_BASE       : Current M3 4-engine archetype-routed portfolio
 *     - PORT_M3_F1_CAP1    : Cap F1 to max 1 same-direction slot (reserve >=1 slot for C1/P1/C4)
 *     - PORT_M3_F1_UPGRADE : F1 cap 1 + same-coin same-direction in-place upgrade F1 -> C1/P1 (0 extra fee)
 *     - PORT_M3_PURE_B17   : Pure 17-coin BLIND2_17 OOS comparison (BASE vs F1_CAP1 vs F1_UPGRADE)
 *
 * Offline research only — zero edits to live production code or .env.
 *
 * Usage:
 *   RESEARCH_CACHE_DIR="C:/.../outputs/chan-research-cache" \
 *   RESEARCH_RESULTS_SRC="C:/.../outputs/chan-research-results" \
 *   node --experimental-strip-types work/chan-market/scripts/research/exp-p1-exit-and-upgrade-ablation.ts
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  RESEARCH_CACHE_DIR,
  RESEARCH_RESULTS_DIR,
  calcExactFundingPct,
  computeIndicatorSeries,
  loadFunding,
  loadKlines,
  type FundingSample,
  type RichCandle,
} from './common.ts';
import type { BarChanFeature, FeatureDataset } from './feature-types.ts';
import type { CoinArchetype, UniverseCoinProfile } from './profile-universe.ts';

const SECONDS_1H = 3600;
const SECONDS_4H = 14_400;

type TradeSide = 'long' | 'short';
type CohortId = 'DEV_3' | 'BLIND1_4' | 'BLIND2_17';
type CoreEngineId = 'C1_4H_N45' | 'P1_4H_PULLBACK' | 'C4_MTF_1H' | 'F1_1H_IMPULSE';

const M3_LIVE_16_SYMBOLS = new Set([
  'ETHUSDT', 'XRPUSDT', 'BCHUSDT',
  'SOLUSDT', 'DOGEUSDT', 'AVAXUSDT', 'ADAUSDT', 'UNIUSDT', 'ARBUSDT',
  'NEARUSDT', 'SUIUSDT', 'APTUSDT', '1000PEPEUSDT',
  'BNBUSDT', 'TRXUSDT', '1000SHIBUSDT',
]);

function resolveDataDirs(): { cacheDir: string; resultsSrcDir: string; resultsOutDir: string } {
  const envCache = process.env.RESEARCH_CACHE_DIR;
  const fallbackWorktree = 'C:/Users/Administrator/.t3/worktrees/trend-workbench/t3-445d78b5-a42c8557fb60994b/outputs';
  const cacheDir = envCache && existsSync(envCache)
    ? envCache
    : existsSync(RESEARCH_CACHE_DIR)
      ? RESEARCH_CACHE_DIR
      : join(fallbackWorktree, 'chan-research-cache');
  const envRes = process.env.RESEARCH_RESULTS_SRC;
  const resultsSrcDir = envRes && existsSync(envRes)
    ? envRes
    : existsSync(join(RESEARCH_RESULTS_DIR, 'universe-24-profiles.json'))
      ? RESEARCH_RESULTS_DIR
      : join(fallbackWorktree, 'chan-research-results');
  return { cacheDir, resultsSrcDir, resultsOutDir: RESEARCH_RESULTS_DIR };
}

interface LoadedCoin {
  profile: UniverseCoinProfile;
  candles4h: readonly RichCandle[];
  features4h: readonly (BarChanFeature | null)[];
  candles1h: readonly RichCandle[];
  features1h: readonly (BarChanFeature | null)[];
  atr1h: readonly (number | null)[];
  funding: readonly FundingSample[];
  /** Latest strictly closed 4h bar index as of 1h bar i close */
  causal4hIdxFor1h: Int32Array;
  /** Exact 4h bar index closing at the same timestamp as 1h bar i close (-1 if not a 4h close) */
  exact4hCloseIdxFor1h: Int32Array;
  /** 1h index lookup by unix open timestamp */
  idx1hByTime: Map<number, number>;
}

interface DetailedTrade {
  symbol: string;
  cohort: CohortId;
  archetype: CoinArchetype;
  strategy: string;
  side: TradeSide;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  initialRiskPct: number;
  grossPct: number;
  fundingPct: number;
  net8: number;
  net12: number;
  net15: number;
  net20: number;
  mfeR: number;
  maeR: number;
  realizedR8: number;
  holdingHours: number;
  exitReason: string;
}

interface VariantStats {
  name: string;
  cohort: string;
  trades: number;
  winRatePct: number;
  mean8: number;
  mean12: number;
  mean15: number;
  mean20: number;
  total8: number;
  pf8: number;
  sharpe8: number;
  mdd8: number;
  calmar8: number;
  breakevenBps: number;
  exTop2Mean8: number;
  exTop5Mean8: number;
  posCoins: string;
  mfe2RCount: number;
  mfe2RRetentionPct: number;
  mfe2RMeanR8: number;
  y2024Mean8: number;
  y2025Mean8: number;
  y2026Mean8: number;
}

function oppositeSide(side: TradeSide): TradeSide {
  return side === 'long' ? 'short' : 'long';
}

function alignFeatureDataset(
  candles: readonly RichCandle[],
  ds: FeatureDataset,
): (BarChanFeature | null)[] {
  const aligned: (BarChanFeature | null)[] = new Array(candles.length).fill(null);
  for (const f of ds.features) {
    if (f.idx >= 0 && f.idx < candles.length && candles[f.idx].time === f.time) {
      aligned[f.idx] = f;
    }
  }
  return aligned;
}

function build4hMapsFor1h(candles1h: readonly RichCandle[], candles4h: readonly RichCandle[]) {
  const causal = new Int32Array(candles1h.length).fill(-1);
  const exact = new Int32Array(candles1h.length).fill(-1);
  let j = -1;
  for (let i = 0; i < candles1h.length; i++) {
    const tClose1h = candles1h[i].time + SECONDS_1H;
    while (j + 1 < candles4h.length && candles4h[j + 1].time + SECONDS_4H <= tClose1h) {
      j++;
    }
    causal[i] = j;
    if (j >= 0 && candles4h[j].time + SECONDS_4H === tClose1h) {
      exact[i] = j;
    }
  }
  return { causal, exact };
}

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

function mergeStop(side: TradeSide, stops: readonly (number | null | undefined)[]): number | null {
  const finite = stops.filter((x): x is number => x !== null && x !== undefined && Number.isFinite(x) && x > 0);
  if (finite.length === 0) return null;
  return side === 'long' ? Math.max(...finite) : Math.min(...finite);
}

function getTrailingFundingBps(funding: readonly FundingSample[], asOfSec: number, count: number) {
  if (funding.length === 0) return { latestBps: 0, meanBps: 0 };
  let lo = 0;
  let hi = funding.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (funding[mid].time <= asOfSec) {
      idx = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (idx < 0) return { latestBps: 0, meanBps: 0 };
  const start = Math.max(0, idx - count + 1);
  let sum = 0;
  for (let k = start; k <= idx; k++) sum += funding[k].bps;
  return { latestBps: funding[idx].bps, meanBps: sum / (idx - start + 1) };
}

function centerStop4h(f4: BarChanFeature | null, side: TradeSide, entry4hIdx: number): number | null {
  if (
    !f4 || !f4.atr14 || f4.atr14 <= 0 ||
    f4.stkCenterStatus !== 'active' ||
    f4.stkCenterLow === null || f4.stkCenterHigh === null ||
    f4.stkCenterFormedAtGlobal === null ||
    f4.stkCenterFormedAtGlobal <= entry4hIdx
  ) return null;
  if (side === 'long' && (f4.priceVsStkCenter !== 'ABOVE' || f4.close <= f4.stkCenterLow)) return null;
  if (side === 'short' && (f4.priceVsStkCenter !== 'BELOW' || f4.close >= f4.stkCenterHigh)) return null;
  const cand = side === 'long' ? f4.stkCenterLow - 0.5 * f4.atr14 : f4.stkCenterHigh + 0.5 * f4.atr14;
  return side === 'long' ? (cand < f4.close ? cand : null) : (cand > f4.close ? cand : null);
}

// ============================================================================
// Part A: C1_4H_N45 Unified 1h-Bar Path-Replay Simulator
// ============================================================================

interface C1VariantConfig {
  name: string;
  ratchet1h: boolean;
  div1h3R: boolean;
  longBeMinR: number | null;
  longHalfPadAtr: number | null;
  longSlowBrakeMinR: number | null;
  longSlowBrakeAtr: number | null;
}

const C1_VARIANTS: readonly C1VariantConfig[] = [
  { name: 'C1_BASE_4H',        ratchet1h: false, div1h3R: false, longBeMinR: null, longHalfPadAtr: null, longSlowBrakeMinR: null, longSlowBrakeAtr: null },
  { name: 'C1_V1_1H_RATCHET',  ratchet1h: true,  div1h3R: false, longBeMinR: null, longHalfPadAtr: null, longSlowBrakeMinR: null, longSlowBrakeAtr: null },
  { name: 'C1_V2_1H_DIV_3R',   ratchet1h: false, div1h3R: true,  longBeMinR: null, longHalfPadAtr: null, longSlowBrakeMinR: null, longSlowBrakeAtr: null },
  { name: 'C1_V3A_LONG_BE20R', ratchet1h: false, div1h3R: false, longBeMinR: 2.0,  longHalfPadAtr: null, longSlowBrakeMinR: null, longSlowBrakeAtr: null },
  { name: 'C1_V3B_LONG_BE25R', ratchet1h: false, div1h3R: false, longBeMinR: 2.5,  longHalfPadAtr: null, longSlowBrakeMinR: null, longSlowBrakeAtr: null },
  { name: 'C1_V3C_LONG_BE30R', ratchet1h: false, div1h3R: false, longBeMinR: 3.0,  longHalfPadAtr: null, longSlowBrakeMinR: null, longSlowBrakeAtr: null },
  { name: 'C1_V4_HALF_PAD_05', ratchet1h: false, div1h3R: false, longBeMinR: null, longHalfPadAtr: 0.5,  longSlowBrakeMinR: null, longSlowBrakeAtr: null },
  { name: 'C1_V5A_BRK_25R35',  ratchet1h: false, div1h3R: false, longBeMinR: null, longHalfPadAtr: null, longSlowBrakeMinR: 2.5,  longSlowBrakeAtr: 3.5  },
  { name: 'C1_V5B_BRK_30R30',  ratchet1h: false, div1h3R: false, longBeMinR: null, longHalfPadAtr: null, longSlowBrakeMinR: 3.0,  longSlowBrakeAtr: 3.0  },
  { name: 'C1_V5C_BRK_30R35',  ratchet1h: false, div1h3R: false, longBeMinR: null, longHalfPadAtr: null, longSlowBrakeMinR: 3.0,  longSlowBrakeAtr: 3.5  },
  { name: 'C1_V6_1HRAT_1HDIV', ratchet1h: true,  div1h3R: true,  longBeMinR: null, longHalfPadAtr: null, longSlowBrakeMinR: null, longSlowBrakeAtr: null },
  { name: 'C1_V7_1HRAT_BRK30', ratchet1h: true,  div1h3R: false, longBeMinR: null, longHalfPadAtr: null, longSlowBrakeMinR: 3.0,  longSlowBrakeAtr: 3.5  },
];

function simulateC1On1h(coin: LoadedCoin, cfg: C1VariantConfig): DetailedTrade[] {
  const { candles1h, features1h, candles4h, features4h, causal4hIdxFor1h, exact4hCloseIdxFor1h, funding, profile } = coin;
  const trades: DetailedTrade[] = [];

  interface Pos {
    side: TradeSide;
    entry1hIdx: number;
    entry4hIdx: number;
    entryTime: number;
    entryPrice: number;
    initialStop: number;
    currentStop: number;
    initialRisk: number;
    remainingWeight: number;
    realizedGrossWeighted: number;
    realizedFundingWeighted: number;
    // Track both 1h extreme and 4h-confirmed extreme so BASE_4H strictly matches 4h production!
    high1h: number;
    low1h: number;
    high4h: number;
    low4h: number;
    mfeR1h: number;
    maeR1h: number;
    bestR4h: number;
    divergenceTrimDone: boolean;
  }

  let pos: Pos | null = null;
  let pendingEntry: { side: TradeSide; stopLoss: number; entry4hIdx: number } | null = null;
  let pendingExitNextOpen: { reason: string } | null = null;
  let pendingPartialNextOpen: { fraction: number; reason: string } | null = null;
  let cooldownUntil4hIdx = -1;

  const finalizeTrade = (p: Pos, exitPrice: number, exitTime: number, exit1hIdx: number, reason: string) => {
    const grossLeg = p.side === 'long'
      ? ((exitPrice - p.entryPrice) / p.entryPrice) * 100
      : ((p.entryPrice - exitPrice) / p.entryPrice) * 100;
    const fundLeg = calcExactFundingPct(funding, p.side, p.entryTime, exitTime);
    const grossPct = p.realizedGrossWeighted + p.remainingWeight * grossLeg;
    const fundingPct = p.realizedFundingWeighted + p.remainingWeight * fundLeg;
    const riskPct = (p.initialRisk / p.entryPrice) * 100;
    const net8 = grossPct - 0.16 - fundingPct;
    const net12 = grossPct - 0.24 - fundingPct;
    const net15 = grossPct - 0.30 - fundingPct;
    const net20 = grossPct - 0.40 - fundingPct;
    trades.push({
      symbol: profile.symbol,
      cohort: profile.cohort,
      archetype: profile.archetype,
      strategy: cfg.name,
      side: p.side,
      entryTime: p.entryTime,
      exitTime,
      entryPrice: p.entryPrice,
      exitPrice,
      initialRiskPct: riskPct,
      grossPct,
      fundingPct,
      net8,
      net12,
      net15,
      net20,
      mfeR: p.mfeR1h,
      maeR: p.maeR1h,
      realizedR8: riskPct > 1e-6 ? net8 / riskPct : 0,
      holdingHours: exit1hIdx - p.entry1hIdx,
      exitReason: reason,
    });
  };

  for (let i = 0; i < candles1h.length; i++) {
    const bar = candles1h[i];
    const idx4hExact = exact4hCloseIdxFor1h[i];
    const idx4hCausal = causal4hIdxFor1h[i];

    // 1. Execute pending full exit at bar OPEN
    if (pos && pendingExitNextOpen) {
      finalizeTrade(pos, bar.open, bar.time, i, pendingExitNextOpen.reason);
      pos = null;
      pendingExitNextOpen = null;
      pendingPartialNextOpen = null;
    }

    // 2. Execute pending partial trim at bar OPEN
    if (pos && pendingPartialNextOpen) {
      const frac = Math.min(pos.remainingWeight, pendingPartialNextOpen.fraction);
      if (frac > 0) {
        const grossLeg = pos.side === 'long'
          ? ((bar.open - pos.entryPrice) / pos.entryPrice) * 100
          : ((pos.entryPrice - bar.open) / pos.entryPrice) * 100;
        const fundLeg = calcExactFundingPct(funding, pos.side, pos.entryTime, bar.time);
        pos.realizedGrossWeighted += frac * grossLeg;
        pos.realizedFundingWeighted += frac * fundLeg;
        pos.remainingWeight -= frac;
      }
      pendingPartialNextOpen = null;
      if (pos.remainingWeight <= 1e-6) {
        pos = null;
      }
    }

    // 3. Execute pending entry at bar OPEN
    if (!pos && pendingEntry) {
      const entryPrice = bar.open;
      const risk = pendingEntry.side === 'long'
        ? entryPrice - pendingEntry.stopLoss
        : pendingEntry.stopLoss - entryPrice;
      if (risk > 1e-9) {
        pos = {
          side: pendingEntry.side,
          entry1hIdx: i,
          entry4hIdx: pendingEntry.entry4hIdx,
          entryTime: bar.time,
          entryPrice,
          initialStop: pendingEntry.stopLoss,
          currentStop: pendingEntry.stopLoss,
          initialRisk: risk,
          remainingWeight: 1,
          realizedGrossWeighted: 0,
          realizedFundingWeighted: 0,
          high1h: entryPrice,
          low1h: entryPrice,
          high4h: entryPrice,
          low4h: entryPrice,
          mfeR1h: 0,
          maeR1h: 0,
          bestR4h: 0,
          divergenceTrimDone: false,
        };
      }
      pendingEntry = null;
    }

    // 4. Intra-bar stop loss check on 1h bar (pessimistic: gap fills at open, stop checked before bar-close updates)
    if (pos) {
      const hitStop = pos.side === 'long' ? bar.low <= pos.currentStop : bar.high >= pos.currentStop;
      if (hitStop) {
        const stopFill = pos.side === 'long'
          ? Math.min(bar.open, pos.currentStop)
          : Math.max(bar.open, pos.currentStop);
        // Update adverse excursion before finalizing
        const adv = pos.side === 'long'
          ? (pos.entryPrice - Math.min(bar.low, stopFill)) / pos.initialRisk
          : (Math.max(bar.high, stopFill) - pos.entryPrice) / pos.initialRisk;
        if (adv > pos.maeR1h) pos.maeR1h = adv;
        const wasInitial = Math.abs(pos.currentStop - pos.initialStop) <= 1e-9;
        finalizeTrade(pos, stopFill, bar.time, i, wasInitial ? 'STOP_LOSS' : 'TRAILING_STOP');
        pos = null;
        pendingExitNextOpen = null;
        pendingPartialNextOpen = null;
        if (idx4hCausal >= 0) cooldownUntil4hIdx = idx4hCausal + 2;
      } else {
        // Survived bar -> update 1h MFE / MAE & extremes
        if (bar.high > pos.high1h) pos.high1h = bar.high;
        if (bar.low < pos.low1h) pos.low1h = bar.low;
        const fav1h = pos.side === 'long'
          ? (pos.high1h - pos.entryPrice) / pos.initialRisk
          : (pos.entryPrice - pos.low1h) / pos.initialRisk;
        const adv1h = pos.side === 'long'
          ? (pos.entryPrice - bar.low) / pos.initialRisk
          : (bar.high - pos.entryPrice) / pos.initialRisk;
        if (fav1h > pos.mfeR1h) pos.mfeR1h = fav1h;
        if (adv1h > pos.maeR1h) pos.maeR1h = adv1h;

        // Update 4h-confirmed extremes ONLY at 4h close
        if (idx4hExact >= 0) {
          const b4 = candles4h[idx4hExact];
          if (b4.high > pos.high4h) pos.high4h = b4.high;
          if (b4.low < pos.low4h) pos.low4h = b4.low;
          const fav4h = pos.side === 'long'
            ? (pos.high4h - pos.entryPrice) / pos.initialRisk
            : (pos.entryPrice - pos.low4h) / pos.initialRisk;
          if (fav4h > pos.bestR4h) pos.bestR4h = fav4h;
        }
      }
    }

    // 5. Bar-close position management
    if (pos && idx4hCausal >= 0) {
      const f4 = features4h[idx4hCausal];
      const atr4 = f4?.atr14 ?? null;
      if (atr4 && atr4 > 0) {
        const is4hClose = idx4hExact >= 0;
        const useHigh = cfg.ratchet1h ? pos.high1h : pos.high4h;
        const useLow = cfg.ratchet1h ? pos.low1h : pos.low4h;
        const trail = (mult: number) => pos!.side === 'long' ? useHigh - mult * atr4 : useLow + mult * atr4;
        const cStop = is4hClose ? centerStop4h(f4, pos.side, pos.entry4hIdx) : null;

        // Check >=3R stroke divergence trim
        const opp = oppositeSide(pos.side);
        const div4hHit = is4hClose && f4?.stkDivSide === opp && pos.bestR4h >= 3.0;
        const f1 = features1h[i];
        const div1hHit = cfg.div1h3R && f1?.stkDivSide === opp && pos.mfeR1h >= 3.0;
        let candidateStop: number | null = null;

        if (!pos.divergenceTrimDone && (div4hHit || div1hHit)) {
          pos.divergenceTrimDone = true;
          pendingPartialNextOpen = { fraction: 0.5, reason: div1hHit && !div4hHit ? 'div_1h_3r_trim' : 'div_4h_3r_trim' };
          candidateStop = mergeStop(pos.side, [pos.currentStop, cStop, trail(1.8)]);
        } else if (pos.divergenceTrimDone) {
          if (cfg.ratchet1h || is4hClose) {
            candidateStop = mergeStop(pos.side, [pos.currentStop, cStop, trail(1.8)]);
          }
        } else {
          const extras: (number | null)[] = [pos.currentStop, cStop];
          if (pos.side === 'short') {
            if (cfg.ratchet1h || is4hClose) extras.push(trail(2.8));
          } else {
            // LONG optional P1 protections
            if (cfg.longBeMinR !== null && pos.mfeR1h >= cfg.longBeMinR) {
              extras.push(pos.entryPrice + 0.15 * pos.initialRisk);
            }
            if (cfg.longHalfPadAtr !== null && is4hClose) {
              const rev = priorExtreme(candles4h, idx4hExact, 22, 'low');
              if (rev !== null) extras.push(rev - cfg.longHalfPadAtr * atr4);
            }
            if (cfg.longSlowBrakeMinR !== null && cfg.longSlowBrakeAtr !== null && pos.mfeR1h >= cfg.longSlowBrakeMinR) {
              extras.push(pos.high1h - cfg.longSlowBrakeAtr * atr4);
            }
            // Baseline 4h Donchian half-channel close breakdown
            if (is4hClose) {
              const rev = priorExtreme(candles4h, idx4hExact, 22, 'low');
              if (rev !== null && candles4h[idx4hExact].close < rev) {
                pendingExitNextOpen = { reason: 'DONCHIAN_HALF' };
              }
            }
          }
          candidateStop = mergeStop(pos.side, extras);
        }

        if (candidateStop !== null) {
          const tighter = pos.side === 'long' ? candidateStop > pos.currentStop : candidateStop < pos.currentStop;
          if (tighter) {
            // If tightened stop already breached bar close, exit at next bar open (BREACHED_FLATTEN parity!)
            const breachedNow = pos.side === 'long' ? candidateStop >= bar.close : candidateStop <= bar.close;
            if (breachedNow && !pendingExitNextOpen) {
              pendingExitNextOpen = { reason: 'BREACHED_FLATTEN' };
            } else if (!breachedNow) {
              pos.currentStop = candidateStop;
            }
          }
        }
      }
    }

    // 6. Flat entry check strictly at 4h close (exact C1_4H_N45 rules)
    if (!pos && !pendingEntry && idx4hExact >= 45 && idx4hExact > cooldownUntil4hIdx && i + 1 < candles1h.length) {
      const f4 = features4h[idx4hExact];
      if (f4 && f4.atr14 && f4.atr14 > 0) {
        const hi = priorExtreme(candles4h, idx4hExact, 45, 'high');
        const lo = priorExtreme(candles4h, idx4hExact, 45, 'low');
        if (hi !== null && lo !== null) {
          const c4 = candles4h[idx4hExact].close;
          const side: TradeSide | null = c4 > hi ? 'long' : c4 < lo ? 'short' : null;
          if (side && f4.htfEmaDir === side) {
            const want = side === 'long' ? 'ABOVE' : 'BELOW';
            const outside = f4.priceVsStkCenter === want || f4.priceVsSegCenter === want || f4.outsideSide === side;
            if (outside) {
              pendingEntry = {
                side,
                stopLoss: side === 'long' ? c4 - 2.0 * f4.atr14 : c4 + 2.0 * f4.atr14,
                entry4hIdx: idx4hExact + 1,
              };
            }
          }
        }
      }
    }
  }

  return trades;
}

// ============================================================================
// Part B: P1_4H_PULLBACK Unified 1h-Bar Path-Replay Simulator
// ============================================================================

interface P1VariantConfig {
  name: string;
  ratchet1h: boolean;
  beMinR: number | null;
  maxCenterAge4h: number | null;
}

const P1_VARIANTS: readonly P1VariantConfig[] = [
  { name: 'P1_BASE_4H',       ratchet1h: false, beMinR: null, maxCenterAge4h: null },
  { name: 'P1_V1_1H_RATCHET', ratchet1h: true,  beMinR: null, maxCenterAge4h: null },
  { name: 'P1_V2_1H_BE20R',   ratchet1h: true,  beMinR: 2.0,  maxCenterAge4h: null },
  { name: 'P1_V3_FRESH36',    ratchet1h: false, beMinR: null, maxCenterAge4h: 36   },
  { name: 'P1_V4_1HRAT_FR36', ratchet1h: true,  beMinR: null, maxCenterAge4h: 36   },
];

function simulateP1On1h(coin: LoadedCoin, cfg: P1VariantConfig): DetailedTrade[] {
  const { candles1h, candles4h, features4h, causal4hIdxFor1h, exact4hCloseIdxFor1h, funding, profile } = coin;
  const trades: DetailedTrade[] = [];

  interface Pos {
    side: TradeSide;
    entry1hIdx: number;
    entry4hIdx: number;
    entryTime: number;
    entryPrice: number;
    initialStop: number;
    currentStop: number;
    initialRisk: number;
    high1h: number;
    low1h: number;
    high4h: number;
    low4h: number;
    mfeR1h: number;
    maeR1h: number;
  }

  let pos: Pos | null = null;
  let pendingEntry: { side: TradeSide; stopLoss: number; entry4hIdx: number } | null = null;
  let pendingExitNextOpen: { reason: string } | null = null;
  let cooldownUntil4hIdx = -1;

  const finalize = (p: Pos, exitPrice: number, exitTime: number, exit1hIdx: number, reason: string) => {
    const grossPct = p.side === 'long'
      ? ((exitPrice - p.entryPrice) / p.entryPrice) * 100
      : ((p.entryPrice - exitPrice) / p.entryPrice) * 100;
    const fundingPct = calcExactFundingPct(funding, p.side, p.entryTime, exitTime);
    const riskPct = (p.initialRisk / p.entryPrice) * 100;
    const net8 = grossPct - 0.16 - fundingPct;
    trades.push({
      symbol: profile.symbol,
      cohort: profile.cohort,
      archetype: profile.archetype,
      strategy: cfg.name,
      side: p.side,
      entryTime: p.entryTime,
      exitTime,
      entryPrice: p.entryPrice,
      exitPrice,
      initialRiskPct: riskPct,
      grossPct,
      fundingPct,
      net8,
      net12: grossPct - 0.24 - fundingPct,
      net15: grossPct - 0.30 - fundingPct,
      net20: grossPct - 0.40 - fundingPct,
      mfeR: p.mfeR1h,
      maeR: p.maeR1h,
      realizedR8: riskPct > 1e-6 ? net8 / riskPct : 0,
      holdingHours: exit1hIdx - p.entry1hIdx,
      exitReason: reason,
    });
  };

  for (let i = 0; i < candles1h.length; i++) {
    const bar = candles1h[i];
    const idx4hExact = exact4hCloseIdxFor1h[i];
    const idx4hCausal = causal4hIdxFor1h[i];

    if (pos && pendingExitNextOpen) {
      finalize(pos, bar.open, bar.time, i, pendingExitNextOpen.reason);
      pos = null;
      pendingExitNextOpen = null;
    }

    if (!pos && pendingEntry) {
      const entryPrice = bar.open;
      const risk = pendingEntry.side === 'long'
        ? entryPrice - pendingEntry.stopLoss
        : pendingEntry.stopLoss - entryPrice;
      if (risk > 1e-9) {
        pos = {
          side: pendingEntry.side,
          entry1hIdx: i,
          entry4hIdx: pendingEntry.entry4hIdx,
          entryTime: bar.time,
          entryPrice,
          initialStop: pendingEntry.stopLoss,
          currentStop: pendingEntry.stopLoss,
          initialRisk: risk,
          high1h: entryPrice,
          low1h: entryPrice,
          high4h: entryPrice,
          low4h: entryPrice,
          mfeR1h: 0,
          maeR1h: 0,
        };
      }
      pendingEntry = null;
    }

    if (pos) {
      const hitStop = pos.side === 'long' ? bar.low <= pos.currentStop : bar.high >= pos.currentStop;
      if (hitStop) {
        const stopFill = pos.side === 'long'
          ? Math.min(bar.open, pos.currentStop)
          : Math.max(bar.open, pos.currentStop);
        const wasInitial = Math.abs(pos.currentStop - pos.initialStop) <= 1e-9;
        finalize(pos, stopFill, bar.time, i, wasInitial ? 'STOP_LOSS' : 'TRAILING_STOP');
        pos = null;
        if (idx4hCausal >= 0) cooldownUntil4hIdx = idx4hCausal + 2;
      } else {
        if (bar.high > pos.high1h) pos.high1h = bar.high;
        if (bar.low < pos.low1h) pos.low1h = bar.low;
        const fav = pos.side === 'long'
          ? (pos.high1h - pos.entryPrice) / pos.initialRisk
          : (pos.entryPrice - pos.low1h) / pos.initialRisk;
        const adv = pos.side === 'long'
          ? (pos.entryPrice - bar.low) / pos.initialRisk
          : (bar.high - pos.entryPrice) / pos.initialRisk;
        if (fav > pos.mfeR1h) pos.mfeR1h = fav;
        if (adv > pos.maeR1h) pos.maeR1h = adv;
        if (idx4hExact >= 0) {
          const b4 = candles4h[idx4hExact];
          if (b4.high > pos.high4h) pos.high4h = b4.high;
          if (b4.low < pos.low4h) pos.low4h = b4.low;
        }
      }
    }

    if (pos && idx4hCausal >= 0) {
      const is4hClose = idx4hExact >= 0;
      const f4 = features4h[idx4hCausal];
      const atr4 = f4?.atr14 ?? null;
      if (atr4 && atr4 > 0 && (cfg.ratchet1h || is4hClose)) {
        const useHigh = cfg.ratchet1h ? pos.high1h : pos.high4h;
        const useLow = cfg.ratchet1h ? pos.low1h : pos.low4h;
        const trail = pos.side === 'long' ? useHigh - 3.0 * atr4 : useLow + 3.0 * atr4;
        const cStop = is4hClose ? centerStop4h(f4, pos.side, pos.entry4hIdx) : null;
        const be = cfg.beMinR !== null && pos.mfeR1h >= cfg.beMinR
          ? (pos.side === 'long' ? pos.entryPrice + 0.15 * pos.initialRisk : pos.entryPrice - 0.15 * pos.initialRisk)
          : null;
        const cand = mergeStop(pos.side, [pos.currentStop, cStop, trail, be]);
        if (cand !== null) {
          const tighter = pos.side === 'long' ? cand > pos.currentStop : cand < pos.currentStop;
          if (tighter) {
            const breachedNow = pos.side === 'long' ? cand >= bar.close : cand <= bar.close;
            if (breachedNow) pendingExitNextOpen = { reason: 'BREACHED_FLATTEN' };
            else pos.currentStop = cand;
          }
        }
      }
    }

    if (!pos && !pendingEntry && idx4hExact >= 30 && idx4hExact > cooldownUntil4hIdx && i + 1 < candles1h.length) {
      const f4 = features4h[idx4hExact];
      if (f4 && f4.atr14 && f4.atr14 > 0 && f4.stkCenterLow !== null && f4.stkCenterHigh !== null && f4.regimeV2 !== 'R5_CLIMAX_SHOCK') {
        if (cfg.maxCenterAge4h !== null && f4.stkCenterFormedAtGlobal !== null && idx4hExact - f4.stkCenterFormedAtGlobal > cfg.maxCenterAge4h) {
          continue;
        }
        if (f4.htfEmaDir === 'long' || f4.htfEmaDir === 'short') {
          const side: TradeSide = f4.htfEmaDir;
          const b4 = candles4h[idx4hExact];
          const atr = f4.atr14;
          let ok = false;
          if (side === 'long') {
            const zg = f4.stkCenterHigh;
            ok = b4.low <= zg + 0.6 * atr && b4.low >= zg - 0.8 * atr && b4.close > zg && b4.close > b4.open && f4.takerBuyShare >= 0.54;
          } else {
            const zd = f4.stkCenterLow;
            ok = b4.high >= zd - 0.6 * atr && b4.high <= zd + 0.8 * atr && b4.close < zd && b4.close < b4.open && f4.takerBuyShare <= 0.46;
          }
          if (ok) {
            pendingEntry = {
              side,
              stopLoss: side === 'long' ? b4.close - 1.8 * atr : b4.close + 1.8 * atr,
              entry4hIdx: idx4hExact + 1,
            };
          }
        }
      }
    }
  }

  return trades;
}

// ============================================================================
// Part C: Event-Driven 1h Portfolio Simulator (F1 Cap 1 & In-Place Upgrade)
// ============================================================================

interface PortfolioVariantConfig {
  name: string;
  initialUsd: number;
  costPerSideBps: number;
  maxF1SameDir: number;
  allowF1InPlaceUpgrade: boolean;
  c1Ratchet1h: boolean;
  p1Ratchet1h: boolean;
  c1Div1h3R: boolean;
}

interface PortfolioReport {
  name: string;
  universe: string;
  initialUsd: number;
  finalUsd: number;
  totalReturnPct: number;
  cagrPct: number;
  sharpe: number;
  maxDdPct: number;
  calmar: number;
  trades: number;
  tradesPerWeek: number;
  winRatePct: number;
  maxConsecLoss: number;
  upgrades: number;
  f1BlockedByCap: number;
  c1p1BlockedByF1Slot: number;
  y2024Pct: number;
  y2025Pct: number;
  y2026Pct: number;
}

function allowedStrategiesForArchetype(arch: CoinArchetype): Array<{ id: CoreEngineId; weight: number; priority: number }> {
  switch (arch) {
    case 'A_MAJOR_TREND':
      return [
        { id: 'C1_4H_N45', weight: 1.0, priority: 32 },
        { id: 'P1_4H_PULLBACK', weight: 1.0, priority: 30 },
        { id: 'C4_MTF_1H', weight: 0.7, priority: 28 },
      ];
    case 'B_TREND_ALT':
      return [
        { id: 'C1_4H_N45', weight: 1.0, priority: 32 },
        { id: 'P1_4H_PULLBACK', weight: 0.8, priority: 30 },
        { id: 'F1_1H_IMPULSE', weight: 0.6, priority: 15 },
      ];
    case 'C_HIGHVOL_BETA':
      return [
        { id: 'C4_MTF_1H', weight: 0.9, priority: 34 },
        { id: 'C1_4H_N45', weight: 0.9, priority: 32 },
        { id: 'F1_1H_IMPULSE', weight: 0.6, priority: 15 },
      ];
    case 'D_MEAN_REVERT':
      return [{ id: 'P1_4H_PULLBACK', weight: 1.0, priority: 30 }];
  }
}

function evalSignalAt1h(
  coin: LoadedCoin,
  i1h: number,
  stratId: CoreEngineId,
): { side: TradeSide; stopLoss: number; maxHoldHours: number | null; entryAtr4h: number | null } | null {
  const { candles1h, features1h, candles4h, features4h, atr1h, causal4hIdxFor1h, exact4hCloseIdxFor1h, funding } = coin;
  const idx4hExact = exact4hCloseIdxFor1h[i1h];
  const idx4hCausal = causal4hIdxFor1h[i1h];

  if (stratId === 'C1_4H_N45') {
    if (idx4hExact < 45) return null;
    const f4 = features4h[idx4hExact];
    if (!f4 || !f4.atr14 || f4.atr14 <= 0) return null;
    const hi = priorExtreme(candles4h, idx4hExact, 45, 'high');
    const lo = priorExtreme(candles4h, idx4hExact, 45, 'low');
    if (hi === null || lo === null) return null;
    const c4 = candles4h[idx4hExact].close;
    const side: TradeSide | null = c4 > hi ? 'long' : c4 < lo ? 'short' : null;
    if (!side || f4.htfEmaDir !== side) return null;
    const want = side === 'long' ? 'ABOVE' : 'BELOW';
    if (f4.priceVsStkCenter !== want && f4.priceVsSegCenter !== want && f4.outsideSide !== side) return null;
    return { side, stopLoss: side === 'long' ? c4 - 2.0 * f4.atr14 : c4 + 2.0 * f4.atr14, maxHoldHours: null, entryAtr4h: f4.atr14 };
  }

  if (stratId === 'P1_4H_PULLBACK') {
    if (idx4hExact < 30) return null;
    const f4 = features4h[idx4hExact];
    if (!f4 || !f4.atr14 || f4.atr14 <= 0 || f4.stkCenterLow === null || f4.stkCenterHigh === null) return null;
    if (f4.regimeV2 === 'R5_CLIMAX_SHOCK' || (f4.htfEmaDir !== 'long' && f4.htfEmaDir !== 'short')) return null;
    const side: TradeSide = f4.htfEmaDir;
    const b4 = candles4h[idx4hExact];
    const atr = f4.atr14;
    if (side === 'long') {
      const zg = f4.stkCenterHigh;
      if (!(b4.low <= zg + 0.6 * atr && b4.low >= zg - 0.8 * atr && b4.close > zg && b4.close > b4.open && f4.takerBuyShare >= 0.54)) return null;
    } else {
      const zd = f4.stkCenterLow;
      if (!(b4.high >= zd - 0.6 * atr && b4.high <= zd + 0.8 * atr && b4.close < zd && b4.close < b4.open && f4.takerBuyShare <= 0.46)) return null;
    }
    return { side, stopLoss: side === 'long' ? b4.close - 1.8 * atr : b4.close + 1.8 * atr, maxHoldHours: null, entryAtr4h: atr };
  }

  if (stratId === 'C4_MTF_1H') {
    if (idx4hCausal < 1) return null;
    const f1h = features1h[i1h];
    const f4h = features4h[idx4hCausal];
    if (!f1h || !f1h.atr14 || f1h.atr14 <= 0 || f1h.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
    if (!f4h || !f4h.atr14 || f4h.atr14 <= 0 || f4h.stkCenterLow === null || f4h.stkCenterHigh === null) return null;
    if (f4h.regimeV2 === 'R5_CLIMAX_SHOCK' || (f4h.shockRatio !== null && f4h.shockRatio >= 2.5)) return null;
    const prev4h = features4h[idx4hCausal - 1];
    if (prev4h?.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
    const bar1h = candles1h[i1h];
    const passesZone = (side: TradeSide) => {
      if (f4h.htfEmaDir !== side) return false;
      const opp = oppositeSide(side);
      const ok = (f4h.regimeV2 === 'R1_IMPULSE_TREND' && f4h.outsideSide === side) ||
        (f4h.regimeV2 === 'R4_STRUCTURAL_PULLBACK' && f4h.outsideSide === side) ||
        (f4h.stkLeaveSide === side && f4h.outsideSide !== opp);
      if (!ok) return false;
      const a4 = f4h.atr14!;
      return side === 'long'
        ? bar1h.close >= f4h.stkCenterHigh! - 0.5 * a4 && bar1h.close <= f4h.stkCenterHigh! + 1.2 * a4
        : bar1h.close <= f4h.stkCenterLow! + 0.5 * a4 && bar1h.close >= f4h.stkCenterLow! - 1.2 * a4;
    };
    let side: TradeSide | null = null;
    if (f1h.devStrokeDir === 'short' && f1h.devStrokeConfirmLag === 0 && f1h.takerBuyShare >= 0.54 && passesZone('long')) side = 'long';
    else if (f1h.devStrokeDir === 'long' && f1h.devStrokeConfirmLag === 0 && f1h.takerBuyShare <= 0.46 && passesZone('short')) side = 'short';
    if (!side) return null;
    const fund = getTrailingFundingBps(funding, bar1h.time + SECONDS_1H, 3);
    if (side === 'long' && (fund.meanBps >= 3.0 || fund.latestBps >= 3.0)) return null;
    if (side === 'short' && (fund.meanBps <= -2.0 || fund.latestBps <= -2.0)) return null;
    return { side, stopLoss: side === 'long' ? f1h.close - 1.8 * f1h.atr14 : f1h.close + 1.8 * f1h.atr14, maxHoldHours: null, entryAtr4h: f4h.atr14 };
  }

  if (stratId === 'F1_1H_IMPULSE') {
    if (i1h < 60) return null;
    const c = candles1h[i1h];
    const a = atr1h[i1h];
    if (!a || a <= 1e-12) return null;
    const body = c.close - c.open;
    if (Math.abs(body) / a < 2.2) return null;
    const side: TradeSide = body > 0 ? 'long' : 'short';
    return { side, stopLoss: side === 'long' ? c.close - 2.0 * a : c.close + 2.0 * a, maxHoldHours: 16, entryAtr4h: null };
  }

  return null;
}

function simulatePortfolio(
  coins: readonly LoadedCoin[],
  universeLabel: string,
  cfg: PortfolioVariantConfig,
): PortfolioReport {
  // Common 1h timeline across all coins
  let startTime = 0;
  let endTime = Infinity;
  for (const c of coins) {
    const first = c.candles1h[60]?.time ?? c.candles1h[0].time;
    const last = c.candles1h[c.candles1h.length - 1].time;
    if (first > startTime) startTime = first;
    if (last < endTime) endTime = last;
  }

  const timestamps: number[] = [];
  for (let t = startTime; t <= endTime; t += SECONDS_1H) timestamps.push(t);

  const coinBySym = new Map(coins.map((c) => [c.profile.symbol, c]));
  const costRate = cfg.costPerSideBps / 10_000;

  interface OpenPos {
    symbol: string;
    strategyId: CoreEngineId;
    side: TradeSide;
    entryTime: number;
    entry4hIdx: number;
    entryPrice: number;
    notionalUsd: number;
    remainingFrac: number;
    initialStop: number;
    currentStop: number;
    initialRisk: number;
    high1h: number;
    low1h: number;
    high4h: number;
    low4h: number;
    bestR4h: number;
    mfeR1h: number;
    divergenceTrimDone: boolean;
    maxHoldExitTime: number | null;
    entryAtr4h: number | null;
    pendingExitReason: string | null;
    pendingTrimFrac: number;
  }

  let equity = cfg.initialUsd;
  let peakEquity = equity;
  let maxDd = 0;
  let consecLoss = 0;
  let maxConsecLoss = 0;
  let closedTrades = 0;
  let winTrades = 0;
  let upgrades = 0;
  let f1BlockedByCap = 0;
  let c1p1BlockedByF1Slot = 0;

  const openPositions = new Map<string, OpenPos>();
  const cooldownUntil = new Map<string, number>(); // key = `${sym}:${stratId}` -> unix sec
  let pendingEntries: Array<{
    symbol: string;
    strategyId: CoreEngineId;
    side: TradeSide;
    stopLoss: number;
    riskWeight: number;
    priority: number;
    maxHoldHours: number | null;
    entryAtr4h: number | null;
    entry4hIdx: number;
  }> = [];

  const dailyEquity = new Map<string, number>();
  const yearStartEq = new Map<number, number>();
  const yearEndEq = new Map<number, number>();

  const settleLeg = (p: OpenPos, exitPrice: number, exitTime: number, frac: number, isFinal: boolean) => {
    const legNotional = p.notionalUsd * frac;
    const rawRet = p.side === 'long'
      ? (exitPrice - p.entryPrice) / p.entryPrice
      : (p.entryPrice - exitPrice) / p.entryPrice;
    const fundPct = calcExactFundingPct(coinBySym.get(p.symbol)!.funding, p.side, p.entryTime, exitTime);
    // Entry fee charged on entry; exit fee charged here -> deduct round-trip 2*costRate on settled leg
    const netUsd = legNotional * (rawRet - 2 * costRate - fundPct / 100);
    equity += netUsd;
    if (equity > peakEquity) peakEquity = equity;
    const dd = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
    if (dd > maxDd) maxDd = dd;
    if (isFinal) {
      closedTrades++;
      if (netUsd > 0) {
        winTrades++;
        consecLoss = 0;
      } else {
        consecLoss++;
        if (consecLoss > maxConsecLoss) maxConsecLoss = consecLoss;
      }
    }
  };

  for (let ti = 0; ti < timestamps.length; ti++) {
    const t = timestamps[ti];

    // 1. Execute pending exits & trims at bar OPEN
    for (const [sym, p] of [...openPositions.entries()]) {
      const coin = coinBySym.get(sym)!;
      const i1h = coin.idx1hByTime.get(t);
      if (i1h === undefined) continue;
      const bar = coin.candles1h[i1h];
      if (p.pendingExitReason) {
        settleLeg(p, bar.open, bar.time, p.remainingFrac, true);
        openPositions.delete(sym);
        continue;
      }
      if (p.pendingTrimFrac > 0) {
        const frac = Math.min(p.remainingFrac, p.pendingTrimFrac);
        p.pendingTrimFrac = 0;
        if (frac > 0) {
          p.remainingFrac -= frac;
          settleLeg(p, bar.open, bar.time, frac, p.remainingFrac <= 1e-6);
          if (p.remainingFrac <= 1e-6) openPositions.delete(sym);
        }
      }
    }

    // 2. Execute pending entries at bar OPEN (sorted by priority)
    if (pendingEntries.length > 0) {
      pendingEntries.sort((a, b) => b.priority - a.priority || a.symbol.localeCompare(b.symbol));
      for (const cand of pendingEntries) {
        if (openPositions.has(cand.symbol)) continue;
        if (openPositions.size >= 3) break;
        const sameDir = [...openPositions.values()].filter((p) => p.side === cand.side);
        if (sameDir.length >= 2) {
          if ((cand.strategyId === 'C1_4H_N45' || cand.strategyId === 'P1_4H_PULLBACK') && sameDir.some((p) => p.strategyId === 'F1_1H_IMPULSE')) {
            c1p1BlockedByF1Slot++;
          }
          continue;
        }
        if (cand.strategyId === 'F1_1H_IMPULSE') {
          const f1SameDir = sameDir.filter((p) => p.strategyId === 'F1_1H_IMPULSE').length;
          if (f1SameDir >= cfg.maxF1SameDir) {
            f1BlockedByCap++;
            continue;
          }
        }
        const coin = coinBySym.get(cand.symbol)!;
        const i1h = coin.idx1hByTime.get(t);
        if (i1h === undefined) continue;
        const entryPrice = coin.candles1h[i1h].open;
        const riskDist = cand.side === 'long' ? entryPrice - cand.stopLoss : cand.stopLoss - entryPrice;
        if (!(riskDist > 1e-9)) continue;
        const usedNotional = [...openPositions.values()].reduce((s, p) => s + p.notionalUsd * p.remainingFrac, 0);
        const remNotional = Math.max(0, equity * 0.9 - usedNotional);
        const slotCap = Math.min(remNotional, equity * 0.30);
        const riskUsd = equity * 0.01 * cand.riskWeight;
        const rawNotional = (riskUsd / (riskDist / entryPrice));
        const notional = Math.min(rawNotional, slotCap);
        if (notional < coin.profile.minNotional) continue;

        openPositions.set(cand.symbol, {
          symbol: cand.symbol,
          strategyId: cand.strategyId,
          side: cand.side,
          entryTime: t,
          entry4hIdx: cand.entry4hIdx,
          entryPrice,
          notionalUsd: notional,
          remainingFrac: 1,
          initialStop: cand.stopLoss,
          currentStop: cand.stopLoss,
          initialRisk: riskDist,
          high1h: entryPrice,
          low1h: entryPrice,
          high4h: entryPrice,
          low4h: entryPrice,
          bestR4h: 0,
          mfeR1h: 0,
          divergenceTrimDone: false,
          maxHoldExitTime: cand.maxHoldHours !== null ? t + cand.maxHoldHours * SECONDS_1H : null,
          entryAtr4h: cand.entryAtr4h,
          pendingExitReason: null,
          pendingTrimFrac: 0,
        });
      }
      pendingEntries = [];
    }

    // 3. Intra-bar stop checks + bar-close position management
    for (const [sym, p] of [...openPositions.entries()]) {
      const coin = coinBySym.get(sym)!;
      const i1h = coin.idx1hByTime.get(t);
      if (i1h === undefined) continue;
      const bar = coin.candles1h[i1h];
      const idx4hExact = coin.exact4hCloseIdxFor1h[i1h];
      const idx4hCausal = coin.causal4hIdxFor1h[i1h];

      const hitStop = p.side === 'long' ? bar.low <= p.currentStop : bar.high >= p.currentStop;
      if (hitStop) {
        const stopFill = p.side === 'long' ? Math.min(bar.open, p.currentStop) : Math.max(bar.open, p.currentStop);
        settleLeg(p, stopFill, bar.time, p.remainingFrac, true);
        openPositions.delete(sym);
        const cdBars = p.strategyId === 'C4_MTF_1H' ? 3 * SECONDS_1H : p.strategyId === 'F1_1H_IMPULSE' ? 2 * SECONDS_1H : 2 * SECONDS_4H;
        cooldownUntil.set(`${sym}:${p.strategyId}`, t + cdBars);
        continue;
      }

      if (bar.high > p.high1h) p.high1h = bar.high;
      if (bar.low < p.low1h) p.low1h = bar.low;
      const fav1h = p.side === 'long' ? (p.high1h - p.entryPrice) / p.initialRisk : (p.entryPrice - p.low1h) / p.initialRisk;
      if (fav1h > p.mfeR1h) p.mfeR1h = fav1h;
      if (idx4hExact >= 0) {
        const b4 = coin.candles4h[idx4hExact];
        if (b4.high > p.high4h) p.high4h = b4.high;
        if (b4.low < p.low4h) p.low4h = b4.low;
        const fav4h = p.side === 'long' ? (p.high4h - p.entryPrice) / p.initialRisk : (p.entryPrice - p.low4h) / p.initialRisk;
        if (fav4h > p.bestR4h) p.bestR4h = fav4h;
      }

      // Check same-coin in-place upgrade F1 -> C1/P1 at 4h close!
      if (cfg.allowF1InPlaceUpgrade && p.strategyId === 'F1_1H_IMPULSE' && idx4hExact >= 0) {
        const allowed = allowedStrategiesForArchetype(coin.profile.archetype).filter(
          (a) => a.id === 'C1_4H_N45' || a.id === 'P1_4H_PULLBACK',
        );
        for (const a of allowed) {
          const sig = evalSignalAt1h(coin, i1h, a.id);
          if (sig && sig.side === p.side) {
            p.strategyId = a.id;
            p.maxHoldExitTime = null;
            p.entry4hIdx = idx4hExact;
            p.entryAtr4h = sig.entryAtr4h;
            // Only tighten stop, never loosen
            const merged = mergeStop(p.side, [p.currentStop, sig.stopLoss]);
            if (merged !== null) {
              const breached = p.side === 'long' ? merged >= bar.close : merged <= bar.close;
              if (!breached) p.currentStop = merged;
            }
            upgrades++;
            break;
          }
        }
      }

      // Manage by strategy
      const barCloseTime = t + SECONDS_1H;
      if (p.strategyId === 'F1_1H_IMPULSE') {
        if (p.maxHoldExitTime !== null && barCloseTime >= p.maxHoldExitTime) {
          p.pendingExitReason = 'TIME_STOP_16H';
        }
      } else if (p.strategyId === 'C4_MTF_1H') {
        const f4 = idx4hCausal >= 0 ? coin.features4h[idx4hCausal] : null;
        const atr4 = (f4?.atr14 && f4.atr14 > 0 ? f4.atr14 : p.entryAtr4h) ?? 0;
        if (atr4 > 0) {
          const cand = p.side === 'long' ? p.high1h - 3.0 * atr4 : p.low1h + 3.0 * atr4;
          const tighter = p.side === 'long' ? cand > p.currentStop : cand < p.currentStop;
          if (tighter) {
            const breached = p.side === 'long' ? cand >= bar.close : cand <= bar.close;
            if (breached) p.pendingExitReason = 'BREACHED_FLATTEN';
            else p.currentStop = cand;
          }
        }
      } else if (p.strategyId === 'P1_4H_PULLBACK') {
        const is4hClose = idx4hExact >= 0;
        const f4 = idx4hCausal >= 0 ? coin.features4h[idx4hCausal] : null;
        if (f4?.atr14 && f4.atr14 > 0 && (cfg.p1Ratchet1h || is4hClose)) {
          const hi = cfg.p1Ratchet1h ? p.high1h : p.high4h;
          const lo = cfg.p1Ratchet1h ? p.low1h : p.low4h;
          const trail = p.side === 'long' ? hi - 3.0 * f4.atr14 : lo + 3.0 * f4.atr14;
          const cStop = is4hClose ? centerStop4h(f4, p.side, p.entry4hIdx) : null;
          const cand = mergeStop(p.side, [p.currentStop, cStop, trail]);
          if (cand !== null) {
            const tighter = p.side === 'long' ? cand > p.currentStop : cand < p.currentStop;
            if (tighter) {
              const breached = p.side === 'long' ? cand >= bar.close : cand <= bar.close;
              if (breached) p.pendingExitReason = 'BREACHED_FLATTEN';
              else p.currentStop = cand;
            }
          }
        }
      } else if (p.strategyId === 'C1_4H_N45') {
        const is4hClose = idx4hExact >= 0;
        const f4 = idx4hCausal >= 0 ? coin.features4h[idx4hCausal] : null;
        if (f4?.atr14 && f4.atr14 > 0) {
          const atr4 = f4.atr14;
          const hi = cfg.c1Ratchet1h ? p.high1h : p.high4h;
          const lo = cfg.c1Ratchet1h ? p.low1h : p.low4h;
          const trail = (m: number) => p.side === 'long' ? hi - m * atr4 : lo + m * atr4;
          const cStop = is4hClose ? centerStop4h(f4, p.side, p.entry4hIdx) : null;
          const opp = oppositeSide(p.side);
          const div4 = is4hClose && f4.stkDivSide === opp && p.bestR4h >= 3.0;
          const div1 = cfg.c1Div1h3R && coin.features1h[i1h]?.stkDivSide === opp && p.mfeR1h >= 3.0;
          let cand: number | null = null;
          if (!p.divergenceTrimDone && (div4 || div1)) {
            p.divergenceTrimDone = true;
            p.pendingTrimFrac = 0.5;
            cand = mergeStop(p.side, [p.currentStop, cStop, trail(1.8)]);
          } else if (p.divergenceTrimDone) {
            if (cfg.c1Ratchet1h || is4hClose) cand = mergeStop(p.side, [p.currentStop, cStop, trail(1.8)]);
          } else {
            const list: (number | null)[] = [p.currentStop, cStop];
            if (p.side === 'short' && (cfg.c1Ratchet1h || is4hClose)) list.push(trail(2.8));
            if (p.side === 'long' && is4hClose) {
              const rev = priorExtreme(coin.candles4h, idx4hExact, 22, 'low');
              if (rev !== null && coin.candles4h[idx4hExact].close < rev) p.pendingExitReason = 'DONCHIAN_HALF';
            }
            cand = mergeStop(p.side, list);
          }
          if (cand !== null) {
            const tighter = p.side === 'long' ? cand > p.currentStop : cand < p.currentStop;
            if (tighter) {
              const breached = p.side === 'long' ? cand >= bar.close : cand <= bar.close;
              if (breached && !p.pendingExitReason) p.pendingExitReason = 'BREACHED_FLATTEN';
              else if (!breached) p.currentStop = cand;
            }
          }
        }
      }
    }

    // 4. Scan flat coins for next-bar entry
    if (ti + 1 < timestamps.length) {
      for (const coin of coins) {
        const sym = coin.profile.symbol;
        if (openPositions.has(sym)) continue;
        const i1h = coin.idx1hByTime.get(t);
        if (i1h === undefined) continue;
        const allowed = allowedStrategiesForArchetype(coin.profile.archetype);
        for (const a of allowed) {
          const cd = cooldownUntil.get(`${sym}:${a.id}`) ?? -1;
          if (t < cd) continue;
          const sig = evalSignalAt1h(coin, i1h, a.id);
          if (sig) {
            pendingEntries.push({
              symbol: sym,
              strategyId: a.id,
              side: sig.side,
              stopLoss: sig.stopLoss,
              riskWeight: a.weight,
              priority: a.priority,
              maxHoldHours: sig.maxHoldHours,
              entryAtr4h: sig.entryAtr4h,
              entry4hIdx: Math.max(0, coin.causal4hIdxFor1h[i1h] + 1),
            });
            break;
          }
        }
      }
    }

    // Daily equity mark
    const d = new Date(t * 1000);
    const dayKey = d.toISOString().slice(0, 10);
    dailyEquity.set(dayKey, equity);
    const yr = d.getUTCFullYear();
    if (!yearStartEq.has(yr)) yearStartEq.set(yr, equity);
    yearEndEq.set(yr, equity);
  }

  const eqArr = [...dailyEquity.values()];
  const dailyRets: number[] = [];
  for (let i = 1; i < eqArr.length; i++) {
    if (eqArr[i - 1] > 0) dailyRets.push((eqArr[i] - eqArr[i - 1]) / eqArr[i - 1]);
  }
  const meanD = dailyRets.reduce((s, x) => s + x, 0) / Math.max(1, dailyRets.length);
  const varD = dailyRets.reduce((s, x) => s + (x - meanD) ** 2, 0) / Math.max(1, dailyRets.length - 1);
  const sharpe = varD > 1e-12 ? (meanD / Math.sqrt(varD)) * Math.sqrt(365) : 0;
  const years = Math.max(0.1, (endTime - startTime) / (365.25 * 86400));
  const cagr = (Math.pow(Math.max(1e-6, equity / cfg.initialUsd), 1 / years) - 1) * 100;
  const calmar = maxDd > 1e-6 ? cagr / (maxDd * 100) : 0;
  const weeks = Math.max(1, (endTime - startTime) / (7 * 86400));
  const yrRet = (y: number) => {
    const s = yearStartEq.get(y);
    const e = yearEndEq.get(y);
    return s && e ? ((e - s) / s) * 100 : 0;
  };

  return {
    name: cfg.name,
    universe: universeLabel,
    initialUsd: cfg.initialUsd,
    finalUsd: Number(equity.toFixed(2)),
    totalReturnPct: Number((((equity - cfg.initialUsd) / cfg.initialUsd) * 100).toFixed(2)),
    cagrPct: Number(cagr.toFixed(2)),
    sharpe: Number(sharpe.toFixed(2)),
    maxDdPct: Number((maxDd * 100).toFixed(2)),
    calmar: Number(calmar.toFixed(2)),
    trades: closedTrades,
    tradesPerWeek: Number((closedTrades / weeks).toFixed(2)),
    winRatePct: Number(((winTrades / Math.max(1, closedTrades)) * 100).toFixed(1)),
    maxConsecLoss,
    upgrades,
    f1BlockedByCap,
    c1p1BlockedByF1Slot,
    y2024Pct: Number(yrRet(2024).toFixed(1)),
    y2025Pct: Number(yrRet(2025).toFixed(1)),
    y2026Pct: Number(yrRet(2026).toFixed(1)),
  };
}

// ============================================================================
// Statistics Helpers
// ============================================================================

function computeStats(name: string, cohortLabel: string, trades: readonly DetailedTrade[], totalCoins: number): VariantStats {
  const n = trades.length;
  if (n === 0) {
    return {
      name, cohort: cohortLabel, trades: 0, winRatePct: 0, mean8: 0, mean12: 0, mean15: 0, mean20: 0,
      total8: 0, pf8: 0, sharpe8: 0, mdd8: 0, calmar8: 0, breakevenBps: 0, exTop2Mean8: 0, exTop5Mean8: 0,
      posCoins: `0/${totalCoins}`, mfe2RCount: 0, mfe2RRetentionPct: 0, mfe2RMeanR8: 0,
      y2024Mean8: 0, y2025Mean8: 0, y2026Mean8: 0,
    };
  }
  const sorted = [...trades].sort((a, b) => a.exitTime - b.exitTime);
  let wins = 0;
  let gp = 0;
  let gl = 0;
  let s8 = 0;
  let s12 = 0;
  let s15 = 0;
  let s20 = 0;
  let grossMinusFund = 0;
  let eq = 0;
  let peak = 0;
  let mdd = 0;
  const byCoin = new Map<string, number>();
  const byYr = new Map<number, number[]>();

  for (const t of sorted) {
    if (t.net8 > 0) { wins++; gp += t.net8; } else { gl += -t.net8; }
    s8 += t.net8;
    s12 += t.net12;
    s15 += t.net15;
    s20 += t.net20;
    grossMinusFund += t.grossPct - t.fundingPct;
    eq += t.net8;
    if (eq > peak) peak = eq;
    if (peak - eq > mdd) mdd = peak - eq;
    byCoin.set(t.symbol, (byCoin.get(t.symbol) ?? 0) + t.net8);
    const yr = new Date(t.entryTime * 1000).getUTCFullYear();
    const arr = byYr.get(yr) ?? [];
    arr.push(t.net8);
    byYr.set(yr, arr);
  }

  const mean8 = s8 / n;
  const var8 = sorted.reduce((s, t) => s + (t.net8 - mean8) ** 2, 0) / Math.max(1, n - 1);
  const spanYears = Math.max(0.5, (sorted[n - 1].exitTime - sorted[0].entryTime) / (365.25 * 86400));
  const tradesPerYear = n / spanYears;
  const sharpe8 = var8 > 1e-12 ? (mean8 / Math.sqrt(var8)) * Math.sqrt(tradesPerYear) : 0;
  const calmar8 = mdd > 1e-6 ? (s8 / spanYears) / mdd : 0;
  const breakevenBps = ((grossMinusFund / n) / 2) * 100; // per-side bps

  const desc = [...sorted].sort((a, b) => b.net8 - a.net8);
  const exTop = (k: number) => (n > k ? desc.slice(k).reduce((s, t) => s + t.net8, 0) / (n - k) : 0);
  const posCoinCount = [...byCoin.values()].filter((v) => v > 0).length;

  const mfe2 = sorted.filter((t) => t.mfeR >= 2.0);
  const mfe2Ret = mfe2.length > 0
    ? (mfe2.reduce((s, t) => s + t.realizedR8 / Math.max(0.01, t.mfeR), 0) / mfe2.length) * 100
    : 0;
  const mfe2MeanR = mfe2.length > 0
    ? mfe2.reduce((s, t) => s + t.realizedR8, 0) / mfe2.length
    : 0;

  const yrMean = (y: number) => {
    const arr = byYr.get(y);
    return arr && arr.length > 0 ? arr.reduce((s, x) => s + x, 0) / arr.length : 0;
  };

  return {
    name,
    cohort: cohortLabel,
    trades: n,
    winRatePct: Number(((wins / n) * 100).toFixed(1)),
    mean8: Number(mean8.toFixed(3)),
    mean12: Number((s12 / n).toFixed(3)),
    mean15: Number((s15 / n).toFixed(3)),
    mean20: Number((s20 / n).toFixed(3)),
    total8: Number(s8.toFixed(1)),
    pf8: Number((gl > 1e-9 ? gp / gl : 0).toFixed(2)),
    sharpe8: Number(sharpe8.toFixed(2)),
    mdd8: Number(mdd.toFixed(1)),
    calmar8: Number(calmar8.toFixed(2)),
    breakevenBps: Number(breakevenBps.toFixed(1)),
    exTop2Mean8: Number(exTop(2).toFixed(3)),
    exTop5Mean8: Number(exTop(5).toFixed(3)),
    posCoins: `${posCoinCount}/${totalCoins}`,
    mfe2RCount: mfe2.length,
    mfe2RRetentionPct: Number(mfe2Ret.toFixed(1)),
    mfe2RMeanR8: Number(mfe2MeanR.toFixed(2)),
    y2024Mean8: Number(yrMean(2024).toFixed(3)),
    y2025Mean8: Number(yrMean(2025).toFixed(3)),
    y2026Mean8: Number(yrMean(2026).toFixed(3)),
  };
}

function printVariantTable(title: string, rows: readonly VariantStats[]) {
  console.log(`\n=== ${title} ===`);
  console.log(
    'Variant'.padEnd(20),
    'N'.padStart(5),
    'WR%'.padStart(6),
    'Mean8%'.padStart(8),
    'Mean12%'.padStart(8),
    'Mean20%'.padStart(8),
    'Tot8%'.padStart(8),
    'PF8'.padStart(5),
    'Shp8'.padStart(5),
    'MDD8%'.padStart(7),
    'BEbp'.padStart(6),
    'ExT5%'.padStart(7),
    'Pos'.padStart(6),
    'MFE2R%'.padStart(7),
    '24/25/26'.padStart(20),
  );
  for (const r of rows) {
    console.log(
      r.name.padEnd(20),
      String(r.trades).padStart(5),
      r.winRatePct.toFixed(1).padStart(6),
      `${r.mean8 >= 0 ? '+' : ''}${r.mean8.toFixed(3)}`.padStart(8),
      `${r.mean12 >= 0 ? '+' : ''}${r.mean12.toFixed(3)}`.padStart(8),
      `${r.mean20 >= 0 ? '+' : ''}${r.mean20.toFixed(3)}`.padStart(8),
      `${r.total8 >= 0 ? '+' : ''}${r.total8.toFixed(1)}`.padStart(8),
      r.pf8.toFixed(2).padStart(5),
      r.sharpe8.toFixed(2).padStart(5),
      r.mdd8.toFixed(1).padStart(7),
      r.breakevenBps.toFixed(1).padStart(6),
      `${r.exTop5Mean8 >= 0 ? '+' : ''}${r.exTop5Mean8.toFixed(3)}`.padStart(7),
      r.posCoins.padStart(6),
      `${r.mfe2RRetentionPct.toFixed(1)}%`.padStart(7),
      `${r.y2024Mean8.toFixed(2)}/${r.y2025Mean8.toFixed(2)}/${r.y2026Mean8.toFixed(2)}`.padStart(20),
    );
  }
}

async function main() {
  const { cacheDir, resultsSrcDir, resultsOutDir } = resolveDataDirs();
  console.log(`[P1 Ablation] cacheDir=${cacheDir}`);
  const profileFile = join(resultsSrcDir, 'universe-24-profiles.json');
  const rawProfiles = JSON.parse(await readFile(profileFile, 'utf8')) as { profiles: UniverseCoinProfile[] };
  const profiles = rawProfiles.profiles;
  console.log(`[P1 Ablation] Loading ${profiles.length} coins (1h + 4h + Chan features + funding)...`);

  const coins: LoadedCoin[] = [];
  for (const profile of profiles) {
    const [k4, k1, fundingDs, f4Raw, f1Raw] = await Promise.all([
      loadKlines(profile.symbol, '4h', cacheDir),
      loadKlines(profile.symbol, '1h', cacheDir),
      loadFunding(profile.symbol, cacheDir),
      readFile(join(cacheDir, `features-${profile.symbol}-4h.json`), 'utf8').then((s) => JSON.parse(s) as FeatureDataset),
      readFile(join(cacheDir, `features-${profile.symbol}-1h.json`), 'utf8').then((s) => JSON.parse(s) as FeatureDataset),
    ]);
    const features4h = alignFeatureDataset(k4.candles, f4Raw);
    const features1h = alignFeatureDataset(k1.candles, f1Raw);
    const { causal, exact } = build4hMapsFor1h(k1.candles, k4.candles);
    const ind1h = computeIndicatorSeries(k1.candles);
    const idx1hByTime = new Map<number, number>();
    for (let i = 0; i < k1.candles.length; i++) idx1hByTime.set(k1.candles[i].time, i);
    coins.push({
      profile,
      candles4h: k4.candles,
      features4h,
      candles1h: k1.candles,
      features1h,
      atr1h: ind1h.atr14,
      funding: fundingDs.samples,
      causal4hIdxFor1h: causal,
      exact4hCloseIdxFor1h: exact,
      idx1hByTime,
    });
  }

  const c1EligibleCoins = coins.filter((c) => c.profile.archetype !== 'D_MEAN_REVERT'); // 19 coins (A+B+C)
  const p1EligibleCoins = coins.filter((c) => c.profile.archetype !== 'C_HIGHVOL_BETA'); // 19 coins (A+B+D)
  const devCoins = coins.filter((c) => c.profile.cohort === 'DEV_3');
  const blind1Coins = coins.filter((c) => c.profile.cohort === 'BLIND1_4');
  const blind2Coins = coins.filter((c) => c.profile.cohort === 'BLIND2_17');
  const c1Blind2 = c1EligibleCoins.filter((c) => c.profile.cohort === 'BLIND2_17');
  const p1Blind2 = p1EligibleCoins.filter((c) => c.profile.cohort === 'BLIND2_17');

  // --- Part A: C1 Ablation ---
  const c1AllRows: VariantStats[] = [];
  const c1RoutedRows: VariantStats[] = [];
  const c1DevRows: VariantStats[] = [];
  const c1Blind1Rows: VariantStats[] = [];
  const c1Blind2RoutedRows: VariantStats[] = [];

  for (const v of C1_VARIANTS) {
    const allT: DetailedTrade[] = [];
    for (const c of coins) allT.push(...simulateC1On1h(c, v));
    c1AllRows.push(computeStats(v.name, 'ALL_24', allT, coins.length));
    c1RoutedRows.push(computeStats(v.name, 'ABC_19', allT.filter((t) => t.archetype !== 'D_MEAN_REVERT'), c1EligibleCoins.length));
    c1DevRows.push(computeStats(v.name, 'DEV_3', allT.filter((t) => t.cohort === 'DEV_3'), devCoins.length));
    c1Blind1Rows.push(computeStats(v.name, 'BLIND1_4', allT.filter((t) => t.cohort === 'BLIND1_4'), blind1Coins.length));
    c1Blind2RoutedRows.push(
      computeStats(
        v.name,
        'B2_ABC',
        allT.filter((t) => t.cohort === 'BLIND2_17' && t.archetype !== 'D_MEAN_REVERT'),
        c1Blind2.length,
      ),
    );
  }

  printVariantTable('Part A1: C1 Exit Ablation — DEV_3 (BTC/ETH/SOL)', c1DevRows);
  printVariantTable('Part A2: C1 Exit Ablation — BLIND1_4 (BNB/DOGE/XRP/AVAX)', c1Blind1Rows);
  printVariantTable(`Part A3: C1 Exit Ablation — BLIND2 Routed A/B/C (${c1Blind2.length} Blind Coins)`, c1Blind2RoutedRows);
  printVariantTable(`Part A4: C1 Exit Ablation — All Routed A/B/C (${c1EligibleCoins.length} Coins)`, c1RoutedRows);

  // --- Part B: P1 Ablation ---
  const p1AllRows: VariantStats[] = [];
  const p1RoutedRows: VariantStats[] = [];
  const p1Blind2RoutedRows: VariantStats[] = [];
  const p1DTypeRows: VariantStats[] = [];

  for (const v of P1_VARIANTS) {
    const allT: DetailedTrade[] = [];
    for (const c of coins) allT.push(...simulateP1On1h(c, v));
    p1AllRows.push(computeStats(v.name, 'ALL_24', allT, coins.length));
    p1RoutedRows.push(computeStats(v.name, 'ABD_19', allT.filter((t) => t.archetype !== 'C_HIGHVOL_BETA'), p1EligibleCoins.length));
    p1Blind2RoutedRows.push(
      computeStats(
        v.name,
        'B2_ABD',
        allT.filter((t) => t.cohort === 'BLIND2_17' && t.archetype !== 'C_HIGHVOL_BETA'),
        p1Blind2.length,
      ),
    );
    p1DTypeRows.push(
      computeStats(
        v.name,
        'D_TYPE_5',
        allT.filter((t) => t.archetype === 'D_MEAN_REVERT'),
        coins.filter((c) => c.profile.archetype === 'D_MEAN_REVERT').length,
      ),
    );
  }

  printVariantTable(`Part B1: P1 Exit Ablation — BLIND2 Routed A/B/D (${p1Blind2.length} Blind Coins)`, p1Blind2RoutedRows);
  printVariantTable('Part B2: P1 Exit Ablation — D-Type Mean-Reverting (5 Coins)', p1DTypeRows);
  printVariantTable(`Part B3: P1 Exit Ablation — All Routed A/B/D (${p1EligibleCoins.length} Coins)`, p1RoutedRows);

  // --- Part C: M3 Portfolio Simulation ($600 live 16-coin & pure BLIND2_17) ---
  const m3Coins16 = coins.filter((c) => M3_LIVE_16_SYMBOLS.has(c.profile.symbol));
  const portConfigs: Array<{ coins: readonly LoadedCoin[]; label: string; cfg: PortfolioVariantConfig }> = [
    { coins: m3Coins16, label: 'M3_16_LIVE', cfg: { name: 'PORT_BASE_8bp',         initialUsd: 600, costPerSideBps: 8,  maxF1SameDir: 2, allowF1InPlaceUpgrade: false, c1Ratchet1h: false, p1Ratchet1h: false, c1Div1h3R: false } },
    { coins: m3Coins16, label: 'M3_16_LIVE', cfg: { name: 'PORT_F1_CAP1_8bp',      initialUsd: 600, costPerSideBps: 8,  maxF1SameDir: 1, allowF1InPlaceUpgrade: false, c1Ratchet1h: false, p1Ratchet1h: false, c1Div1h3R: false } },
    { coins: m3Coins16, label: 'M3_16_LIVE', cfg: { name: 'PORT_F1_UPGRADE_8bp',   initialUsd: 600, costPerSideBps: 8,  maxF1SameDir: 1, allowF1InPlaceUpgrade: true,  c1Ratchet1h: false, p1Ratchet1h: false, c1Div1h3R: false } },
    { coins: m3Coins16, label: 'M3_16_LIVE', cfg: { name: 'PORT_1HRAT_UPG_8bp',    initialUsd: 600, costPerSideBps: 8,  maxF1SameDir: 1, allowF1InPlaceUpgrade: true,  c1Ratchet1h: true,  p1Ratchet1h: true,  c1Div1h3R: false } },
    { coins: m3Coins16, label: 'M3_16_LIVE', cfg: { name: 'PORT_1HDIV_UPG_8bp',    initialUsd: 600, costPerSideBps: 8,  maxF1SameDir: 1, allowF1InPlaceUpgrade: true,  c1Ratchet1h: true,  p1Ratchet1h: true,  c1Div1h3R: true  } },
    { coins: m3Coins16, label: 'M3_16_LIVE', cfg: { name: 'PORT_BASE_12bp',        initialUsd: 600, costPerSideBps: 12, maxF1SameDir: 2, allowF1InPlaceUpgrade: false, c1Ratchet1h: false, p1Ratchet1h: false, c1Div1h3R: false } },
    { coins: m3Coins16, label: 'M3_16_LIVE', cfg: { name: 'PORT_F1_UPGRADE_12bp',  initialUsd: 600, costPerSideBps: 12, maxF1SameDir: 1, allowF1InPlaceUpgrade: true,  c1Ratchet1h: false, p1Ratchet1h: false, c1Div1h3R: false } },
    { coins: m3Coins16, label: 'M3_16_LIVE', cfg: { name: 'PORT_1HRAT_UPG_12bp',   initialUsd: 600, costPerSideBps: 12, maxF1SameDir: 1, allowF1InPlaceUpgrade: true,  c1Ratchet1h: true,  p1Ratchet1h: true,  c1Div1h3R: false } },
    // Pure BLIND2_17 OOS portfolio check (zero overlap with DEV_3 or BLIND1_4)
    { coins: blind2Coins, label: 'PURE_BLIND17', cfg: { name: 'B17_BASE_8bp',        initialUsd: 600, costPerSideBps: 8,  maxF1SameDir: 2, allowF1InPlaceUpgrade: false, c1Ratchet1h: false, p1Ratchet1h: false, c1Div1h3R: false } },
    { coins: blind2Coins, label: 'PURE_BLIND17', cfg: { name: 'B17_F1_CAP1_8bp',     initialUsd: 600, costPerSideBps: 8,  maxF1SameDir: 1, allowF1InPlaceUpgrade: false, c1Ratchet1h: false, p1Ratchet1h: false, c1Div1h3R: false } },
    { coins: blind2Coins, label: 'PURE_BLIND17', cfg: { name: 'B17_F1_UPGRADE_8bp',  initialUsd: 600, costPerSideBps: 8,  maxF1SameDir: 1, allowF1InPlaceUpgrade: true,  c1Ratchet1h: false, p1Ratchet1h: false, c1Div1h3R: false } },
    { coins: blind2Coins, label: 'PURE_BLIND17', cfg: { name: 'B17_1HRAT_UPG_8bp',   initialUsd: 600, costPerSideBps: 8,  maxF1SameDir: 1, allowF1InPlaceUpgrade: true,  c1Ratchet1h: true,  p1Ratchet1h: true,  c1Div1h3R: false } },
    { coins: blind2Coins, label: 'PURE_BLIND17', cfg: { name: 'B17_1HDIV_UPG_8bp',   initialUsd: 600, costPerSideBps: 8,  maxF1SameDir: 1, allowF1InPlaceUpgrade: true,  c1Ratchet1h: true,  p1Ratchet1h: true,  c1Div1h3R: true  } },
  ];

  const portReports = portConfigs.map((item) => simulatePortfolio(item.coins, item.label, item.cfg));
  console.log('\n=== Part C: Concurrent Portfolio Ablation ($600, 3 slots, maxSameDir=2, 1x isolated) ===');
  console.log(
    'Portfolio'.padEnd(22),
    'Final$'.padStart(8),
    'Ret%'.padStart(8),
    'CAGR%'.padStart(7),
    'Shp'.padStart(5),
    'MDD%'.padStart(6),
    'Cal'.padStart(5),
    'N'.padStart(5),
    '/wk'.padStart(5),
    'WR%'.padStart(5),
    'Upg'.padStart(4),
    'Cap'.padStart(4),
    'Blk'.padStart(4),
    '24/25/26%'.padStart(20),
  );
  for (const r of portReports) {
    console.log(
      r.name.padEnd(22),
      `$${r.finalUsd.toFixed(1)}`.padStart(8),
      `${r.totalReturnPct >= 0 ? '+' : ''}${r.totalReturnPct.toFixed(1)}%`.padStart(8),
      `${r.cagrPct >= 0 ? '+' : ''}${r.cagrPct.toFixed(1)}`.padStart(7),
      r.sharpe.toFixed(2).padStart(5),
      r.maxDdPct.toFixed(1).padStart(6),
      r.calmar.toFixed(2).padStart(5),
      String(r.trades).padStart(5),
      r.tradesPerWeek.toFixed(2).padStart(5),
      r.winRatePct.toFixed(1).padStart(5),
      String(r.upgrades).padStart(4),
      String(r.f1BlockedByCap).padStart(4),
      String(r.c1p1BlockedByF1Slot).padStart(4),
      `${r.y2024Pct.toFixed(1)}/${r.y2025Pct.toFixed(1)}/${r.y2026Pct.toFixed(1)}`.padStart(20),
    );
  }

  await mkdir(resultsOutDir, { recursive: true });
  const outJson = join(resultsOutDir, 'p1-exit-and-upgrade-ablation.json');
  await writeFile(
    outJson,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        cacheDir,
        c1DevRows,
        c1Blind1Rows,
        c1Blind2RoutedRows,
        c1RoutedRows,
        c1AllRows,
        p1Blind2RoutedRows,
        p1DTypeRows,
        p1RoutedRows,
        p1AllRows,
        portReports,
      },
      null,
      2,
    ),
    'utf8',
  );
  console.log(`\nSaved JSON report -> ${outJson}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
