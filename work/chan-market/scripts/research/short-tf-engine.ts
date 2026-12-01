/**
 * Shared Zero-Cheat Short-Timeframe (5m / 15m / 30m / 1h) Backtest & Execution Engine.
 *
 * Supports BOTH:
 * 1. TAKER market execution (signal bar i close -> fills at bar i+1 open; 5/8/12 bps per side)
 * 2. MAKER_LIMIT Post-Only execution with STRICT PENETRATION & ADVERSE-SELECTION modeling:
 *    - Signal bar i close posts a GTX Post-Only limit order at `limitPrice`, valid for `limitTtlBars`.
 *    - If next bar opens already crossing limit (long: open <= limit; short: open >= limit),
 *      a Post-Only (GTX) order is REJECTED (no fill, or optionally filled as Taker if `allowCrossAsTaker`).
 *    - Otherwise, limit fills ONLY IF price strictly penetrates beyond `limitPrice` by `entryPenetrationBps`
 *      (default 2 bps) so "barely touched and bounced" illusions NEVER count as fills!
 *    - On the fill bar itself: pessimistic check — stopLoss IS checked on the fill bar (if violated,
 *      stopped out immediately with Taker fee!), while TP is NEVER allowed on the fill bar (must wait >= 1 bar).
 *    - Limit TP exit also requires strict penetration `tpPenetrationBps` (default 1 bps) to count as Maker exit (2 bps);
 *      Stop-loss / trailing-stop / time-stop / signal-exit always pay Taker + slippage (6 bps baseline, 10 bps stressed).
 *
 * Offline research only — never imported by production workbench or trade-engine.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BLIND_SYMBOLS,
  DEV_SYMBOLS,
  RESEARCH_CACHE_DIR,
  calcExactFundingPct,
  intervalToSeconds,
  loadFunding,
  loadKlines,
  type FundingSample,
  type RichCandle,
} from './common.ts';

export type ShortTfInterval = '5m' | '15m' | '30m' | '1h' | '4h';
export type ExecMode = 'TAKER' | 'MAKER_LIMIT';

export const SHORT_TF_CACHE_DIR = join(RESEARCH_CACHE_DIR, 'short-tf');
export { DEV_SYMBOLS, BLIND_SYMBOLS };

export interface ShortTfEntrySignal {
  side: 'long' | 'short';
  /** Execution mode: TAKER (next bar open) or MAKER_LIMIT (post-only resting limit) */
  execMode?: ExecMode;
  /** Required when execMode === 'MAKER_LIMIT': resting limit price */
  limitPrice?: number;
  /** How many bars the limit order stays active before expiry (default 2) */
  limitTtlBars?: number;
  /** Initial hard stop price */
  stopLoss: number;
  /** Optional partial TP1 */
  tp1?: number;
  tp1Fraction?: number;
  moveToBeAfterTp1?: boolean;
  beOffsetR?: number;
  /** Optional final hard limit TP2 */
  tp2?: number;
  /** Optional hard time-stop in bars (exit on bar open after holdingBars >= maxHoldBars) */
  maxHoldBars?: number;
  /** Position scale (default 1.0) */
  positionScale?: number;
  /** Attribution tags */
  tag?: string;
  meta?: Record<string, number | string | boolean | null>;
}

export interface ShortTfPositionState {
  side: 'long' | 'short';
  execMode: ExecMode;
  entryIsMaker: boolean;
  entryIdx: number;
  entryTime: number;
  entryPrice: number;
  initialStop: number;
  currentStop: number;
  initialRisk: number;
  tp1?: number;
  tp1Fraction: number;
  tp1Hit: boolean;
  tp2?: number;
  moveToBeAfterTp1: boolean;
  beOffsetR: number;
  maxHoldBars?: number;
  remainingWeight: number;
  realizedGrossWeighted: number;
  realizedFundingWeighted: number;
  realizedFeeMainWeighted: number;
  realizedFeeStressWeighted: number;
  realizedFeeTakerWeighted: number;
  highestHigh: number;
  lowestLow: number;
  bestUnrealizedR: number;
  positionScale: number;
  tag?: string;
  meta?: Record<string, number | string | boolean | null>;
}

export interface ShortTfExitUpdate {
  newStop?: number;
  exitNextOpen?: boolean;
  exitReason?: string;
  partialCloseNextOpenFraction?: number;
}

export interface ShortTfStrategyHooks {
  name: string;
  cooldownAfterStopBars?: number;
  /** Minimum penetration beyond limit price (bps) required for Maker entry fill (default 2.0 bps) */
  entryPenetrationBps?: number;
  /** Minimum penetration beyond TP price (bps) required for Maker TP fill (default 1.0 bps) */
  tpPenetrationBps?: number;
  /** If next bar opens through limit, reject as Post-Only GTX (false, default) or fill as Taker (true) */
  allowCrossAsTaker?: boolean;
  onBarFlat: (barIdx: number) => ShortTfEntrySignal | null;
  onBarPosition?: (barIdx: number, pos: ShortTfPositionState) => ShortTfExitUpdate | null;
}

export interface ShortTfTrade {
  symbol: string;
  interval: ShortTfInterval;
  strategy: string;
  side: 'long' | 'short';
  execMode: ExecMode;
  entryIsMaker: boolean;
  exitIsMaker: boolean;
  tag?: string;
  signalTime: number;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  initialStop: number;
  riskPct: number;
  holdingBars: number;
  holdingHours: number;
  grossPct: number;
  fundingPct: number;
  /** Main realistic net return (%): TAKER uses 8+8=16bps; MAKER uses 2bps maker / 6bps taker-stop */
  netPctMain: number;
  /** Stress net return (%): TAKER uses 12+12=24bps; MAKER uses 3bps maker / 10bps taker-stop */
  netPctStress: number;
  /** Pure Taker 8+8=16bps net return (for apples-to-apples comparison) */
  netPctTaker16: number;
  /** Pure Maker-Optimistic 5+5=10bps taker / 2+2=4bps maker reference */
  netPctLowCost: number;
  netRMain: number;
  exitReason: string;
  positionScale: number;
}

export interface ShortTfSimResult {
  trades: ShortTfTrade[];
  signalsPosted: number;
  signalsFilled: number;
  signalsRejectedGtx: number;
  signalsExpired: number;
  fillRate: number;
}

export interface ShortTfSummary {
  trades: number;
  tradesPerWeek: number;
  signalsPosted: number;
  fillRate: number;
  winRate: number;
  medianHoldHours: number;
  meanHoldHours: number;
  avgRiskPct: number;
  grossMeanPct: number;
  fundingTotalPct: number;
  netMeanMain: number;
  netTotalMain: number;
  pfMain: number;
  sharpeMain: number;
  maxDdMain: number;
  calmarMain: number;
  exTop5MeanMain: number;
  netMeanStress: number;
  netTotalStress: number;
  pfStress: number;
  netMeanTaker16: number;
  netTotalTaker16: number;
  pfTaker16: number;
  maxConsecLosses: number;
  longTrades: number;
  longMeanMain: number;
  shortTrades: number;
  shortMeanMain: number;
  makerExitShare: number;
  /** True if $220 equity with 1.5% risk ($3.30) can meet $20 minNotional at <= 3x leverage under median riskPct */
  feasible220U: boolean;
}

export interface ShortTfWalkForwardResult {
  windows: Array<{
    label: string;
    startIso: string;
    endIso: string;
    trades: number;
    netMeanMain: number;
    netTotalMain: number;
    pfMain: number;
    winRate: number;
  }>;
  oosTrades: ShortTfTrade[];
  oosSummary: ShortTfSummary;
  positiveWindows: number;
  totalWindows: number;
}

// Cost constants (in percent, e.g. 0.02 = 2 bps = 0.02%)
const FEE_MAKER_MAIN = 0.02;      // Binance USD-M VIP0 Maker = 2 bps (0 slippage)
const FEE_TAKER_STOP_MAIN = 0.06; // 5 bps taker + 1 bp stop/market slippage (for Maker strategy exits)
const FEE_TAKER_MAIN = 0.08;      // 5 bps taker + 3 bps slippage (full taker round-trip = 16 bps)

const FEE_MAKER_STRESS = 0.03;    // Stressed Maker (2 bps + 1 bp queue adverse)
const FEE_TAKER_STOP_STRESS = 0.10;
const FEE_TAKER_STRESS = 0.12;    // 24 bps round-trip stress

const FEE_MAKER_LOW = 0.018;      // BNB 10% discount Maker
const FEE_TAKER_LOW = 0.05;       // 10 bps round-trip taker

export function aggregateCandles(candles: readonly RichCandle[], target: '15m' | '30m' | '1h' | '4h'): RichCandle[] {
  const targetSec = intervalToSeconds(target);
  const srcSec = candles.length >= 2 ? candles[1].time - candles[0].time : targetSec;
  if (srcSec === targetSec) return [...candles];
  const expectedCount = Math.round(targetSec / srcSec);
  if (expectedCount <= 1) return [...candles];

  const out: RichCandle[] = [];
  let bucketStart = -1;
  let count = 0;
  let open = 0;
  let high = -Infinity;
  let low = Infinity;
  let close = 0;
  let volume = 0;
  let quoteVolume = 0;
  let takerBuyVolume = 0;
  let takerBuyQuoteVolume = 0;
  let trades = 0;

  for (const c of candles) {
    const b = Math.floor(c.time / targetSec) * targetSec;
    if (b !== bucketStart) {
      bucketStart = b;
      count = 0;
      open = c.open;
      high = c.high;
      low = c.low;
      close = c.close;
      volume = c.volume;
      quoteVolume = c.quoteVolume;
      takerBuyVolume = c.takerBuyVolume;
      takerBuyQuoteVolume = c.takerBuyQuoteVolume;
      trades = c.trades;
      count = 1;
    } else {
      if (c.high > high) high = c.high;
      if (c.low < low) low = c.low;
      close = c.close;
      volume += c.volume;
      quoteVolume += c.quoteVolume;
      takerBuyVolume += c.takerBuyVolume;
      takerBuyQuoteVolume += c.takerBuyQuoteVolume;
      trades += c.trades;
      count++;
    }
    if (count === expectedCount) {
      out.push({
        time: bucketStart,
        open,
        high,
        low,
        close,
        volume,
        quoteVolume,
        takerBuyVolume,
        takerBuyQuoteVolume,
        trades,
        closed: true,
      });
    }
  }
  return out;
}

export async function loadShortTfCandles(
  symbol: string,
  interval: ShortTfInterval,
): Promise<{ candles: RichCandle[]; funding: FundingSample[] }> {
  const fundingDs = await loadFunding(symbol);
  if (interval === '5m') {
    const raw = JSON.parse(await readFile(join(SHORT_TF_CACHE_DIR, `${symbol}-5m-180d.json`), 'utf8')) as {
      candles: RichCandle[];
    };
    return { candles: raw.candles, funding: fundingDs.samples };
  }
  if (interval === '15m') {
    const raw = JSON.parse(await readFile(join(SHORT_TF_CACHE_DIR, `${symbol}-15m-2y.json`), 'utf8')) as {
      candles: RichCandle[];
    };
    return { candles: raw.candles, funding: fundingDs.samples };
  }
  if (interval === '30m') {
    const raw = JSON.parse(await readFile(join(SHORT_TF_CACHE_DIR, `${symbol}-15m-2y.json`), 'utf8')) as {
      candles: RichCandle[];
    };
    return { candles: aggregateCandles(raw.candles, '30m'), funding: fundingDs.samples };
  }
  if (interval === '1h') {
    const ds = await loadKlines(symbol, '1h');
    return { candles: ds.candles, funding: fundingDs.samples };
  }
  const ds = await loadKlines(symbol, '4h');
  return { candles: ds.candles, funding: fundingDs.samples };
}

/**
 * Strictly causal higher-TF index map: for each LTF bar `i` (at open time `ltf[i].time`),
 * returns the index of the LATEST STRICTLY CLOSED HTF bar whose close time <= `ltf[i].time + ltfSec`.
 * Guarantees zero lookahead!
 */
export function buildCausalHtfMap(
  ltf: readonly RichCandle[],
  ltfInterval: ShortTfInterval,
  htf: readonly RichCandle[],
  htfInterval: ShortTfInterval,
): Int32Array {
  const ltfSec = intervalToSeconds(ltfInterval);
  const htfSec = intervalToSeconds(htfInterval);
  const map = new Int32Array(ltf.length);
  let h = -1;
  for (let i = 0; i < ltf.length; i++) {
    const ltfClose = ltf[i].time + ltfSec;
    while (h + 1 < htf.length && htf[h + 1].time + htfSec <= ltfClose) {
      h++;
    }
    map[i] = h;
  }
  return map;
}

function getEntryFee(isMaker: boolean, tier: 'main' | 'stress' | 'taker16' | 'low'): number {
  if (tier === 'taker16') return FEE_TAKER_MAIN;
  if (tier === 'low') return isMaker ? FEE_MAKER_LOW : FEE_TAKER_LOW;
  if (tier === 'stress') return isMaker ? FEE_MAKER_STRESS : FEE_TAKER_STRESS;
  return isMaker ? FEE_MAKER_MAIN : FEE_TAKER_MAIN;
}

function getExitFee(
  execMode: ExecMode,
  exitIsMaker: boolean,
  tier: 'main' | 'stress' | 'taker16' | 'low',
): number {
  if (tier === 'taker16') return FEE_TAKER_MAIN;
  if (tier === 'low') return exitIsMaker ? FEE_MAKER_LOW : FEE_TAKER_LOW;
  if (tier === 'stress') {
    if (exitIsMaker) return FEE_MAKER_STRESS;
    return execMode === 'MAKER_LIMIT' ? FEE_TAKER_STOP_STRESS : FEE_TAKER_STRESS;
  }
  if (exitIsMaker) return FEE_MAKER_MAIN;
  return execMode === 'MAKER_LIMIT' ? FEE_TAKER_STOP_MAIN : FEE_TAKER_MAIN;
}

export function simulateShortTf(opts: {
  symbol: string;
  interval: ShortTfInterval;
  candles: readonly RichCandle[];
  funding: readonly FundingSample[];
  startIdx: number;
  endIdx: number;
  strategy: ShortTfStrategyHooks;
}): ShortTfSimResult {
  const { symbol, interval, candles, funding, startIdx, endIdx, strategy } = opts;
  const barSec = intervalToSeconds(interval);
  const cooldownBars = strategy.cooldownAfterStopBars ?? 1;
  const entryPen = (strategy.entryPenetrationBps ?? 2.0) / 10_000;
  const tpPen = (strategy.tpPenetrationBps ?? 1.0) / 10_000;
  const allowCrossAsTaker = strategy.allowCrossAsTaker ?? false;

  const trades: ShortTfTrade[] = [];
  let pos: ShortTfPositionState | null = null;
  let pendingSignal: {
    signalIdx: number;
    signal: ShortTfEntrySignal;
    expiresAtIdx: number;
  } | null = null;
  let pendingExitNextOpen: { reason: string } | null = null;
  let pendingPartialNextOpen: { fraction: number } | null = null;
  let cooldownUntilIdx = -1;

  let signalsPosted = 0;
  let signalsFilled = 0;
  let signalsRejectedGtx = 0;
  let signalsExpired = 0;

  const limit = Math.min(endIdx, candles.length);

  const finalizeTrade = (
    p: ShortTfPositionState,
    barIdx: number,
    exitPrice: number,
    exitIsMaker: boolean,
    exitReason: string,
  ) => {
    const isLong = p.side === 'long';
    const grossLeg = isLong
      ? ((exitPrice - p.entryPrice) / p.entryPrice) * 100
      : ((p.entryPrice - exitPrice) / p.entryPrice) * 100;
    const fundLeg = calcExactFundingPct(funding, p.side, p.entryTime, candles[barIdx].time);

    const exitFeeMain = getExitFee(p.execMode, exitIsMaker, 'main');
    const exitFeeStress = getExitFee(p.execMode, exitIsMaker, 'stress');
    const exitFeeTaker = getExitFee(p.execMode, exitIsMaker, 'taker16');
    const exitFeeLow = getExitFee(p.execMode, exitIsMaker, 'low');

    const totalGross = p.realizedGrossWeighted + p.remainingWeight * grossLeg;
    const totalFund = p.realizedFundingWeighted + p.remainingWeight * fundLeg;

    const entryFeeMain = getEntryFee(p.entryIsMaker, 'main');
    const entryFeeStress = getEntryFee(p.entryIsMaker, 'stress');
    const entryFeeTaker = getEntryFee(p.entryIsMaker, 'taker16');
    const entryFeeLow = getEntryFee(p.entryIsMaker, 'low');

    const totalFeeMain = entryFeeMain + p.realizedFeeMainWeighted + p.remainingWeight * exitFeeMain;
    const totalFeeStress = entryFeeStress + p.realizedFeeStressWeighted + p.remainingWeight * exitFeeStress;
    const totalFeeTaker = entryFeeTaker + p.realizedFeeTakerWeighted + p.remainingWeight * exitFeeTaker;
    const totalFeeLow = entryFeeLow + p.remainingWeight * exitFeeLow + (1 - p.remainingWeight) * FEE_MAKER_LOW;

    const netMain = totalGross - totalFeeMain - totalFund;
    const netStress = totalGross - totalFeeStress - totalFund;
    const netTaker16 = totalGross - totalFeeTaker - totalFund;
    const netLow = totalGross - totalFeeLow - totalFund;
    const riskPct = (p.initialRisk / p.entryPrice) * 100;
    const holdingBars = Math.max(1, barIdx - p.entryIdx);

    trades.push({
      symbol,
      interval,
      strategy: strategy.name,
      side: p.side,
      execMode: p.execMode,
      entryIsMaker: p.entryIsMaker,
      exitIsMaker,
      tag: p.tag,
      signalTime: candles[Math.max(0, p.entryIdx - 1)].time,
      entryTime: p.entryTime,
      exitTime: candles[barIdx].time,
      entryPrice: p.entryPrice,
      exitPrice,
      initialStop: p.initialStop,
      riskPct,
      holdingBars,
      holdingHours: (holdingBars * barSec) / 3600,
      grossPct: totalGross,
      fundingPct: totalFund,
      netPctMain: netMain,
      netPctStress: netStress,
      netPctTaker16: netTaker16,
      netPctLowCost: netLow,
      netRMain: riskPct > 1e-6 ? netMain / riskPct : 0,
      exitReason,
      positionScale: p.positionScale,
    });
    return netMain;
  };

  for (let i = Math.max(0, startIdx); i < limit; i++) {
    const bar = candles[i];
    let enteredThisBar = false;

    // 1. Execute pending next-open exit or partial
    if (pos && pendingExitNextOpen) {
      const net = finalizeTrade(pos, i, bar.open, false, pendingExitNextOpen.reason);
      if (net < 0) cooldownUntilIdx = i + cooldownBars;
      pos = null;
      pendingExitNextOpen = null;
      pendingPartialNextOpen = null;
    }

    if (pos && pendingPartialNextOpen) {
      const closeFrac = Math.min(pos.remainingWeight, pendingPartialNextOpen.fraction);
      if (closeFrac > 1e-6) {
        const isLong = pos.side === 'long';
        const grossLeg = isLong
          ? ((bar.open - pos.entryPrice) / pos.entryPrice) * 100
          : ((pos.entryPrice - bar.open) / pos.entryPrice) * 100;
        const fundLeg = calcExactFundingPct(funding, pos.side, pos.entryTime, bar.time);
        pos.realizedGrossWeighted += closeFrac * grossLeg;
        pos.realizedFundingWeighted += closeFrac * fundLeg;
        pos.realizedFeeMainWeighted += closeFrac * getExitFee(pos.execMode, false, 'main');
        pos.realizedFeeStressWeighted += closeFrac * getExitFee(pos.execMode, false, 'stress');
        pos.realizedFeeTakerWeighted += closeFrac * FEE_TAKER_MAIN;
        pos.remainingWeight -= closeFrac;
      }
      pendingPartialNextOpen = null;
      if (pos.remainingWeight <= 1e-6) {
        finalizeTrade(pos, i, bar.open, false, 'partial_full');
        pos = null;
      }
    }

    // 2. Try filling pending entry
    if (!pos && pendingSignal) {
      const sig = pendingSignal.signal;
      const mode: ExecMode = sig.execMode ?? 'TAKER';
      const isLong = sig.side === 'long';
      let filledPrice: number | null = null;
      let filledAsMaker = false;
      let clearPending = false;

      if (mode === 'TAKER') {
        filledPrice = bar.open;
        filledAsMaker = false;
        clearPending = true;
      } else {
        const lp = sig.limitPrice!;
        // Check if bar.open already crosses limit (Post-Only GTX conflict)
        const crossesAtOpen = isLong ? bar.open <= lp : bar.open >= lp;
        if (crossesAtOpen) {
          if (allowCrossAsTaker) {
            filledPrice = bar.open;
            filledAsMaker = false;
            clearPending = true;
          } else {
            signalsRejectedGtx++;
            clearPending = true;
          }
        } else {
          // Strict penetration check beyond limit price
          const hitStrict = isLong
            ? bar.low <= lp * (1 - entryPen)
            : bar.high >= lp * (1 + entryPen);
          if (hitStrict) {
            filledPrice = lp;
            filledAsMaker = true;
            clearPending = true;
          } else if (i >= pendingSignal.expiresAtIdx) {
            signalsExpired++;
            clearPending = true;
          }
        }
      }

      if (filledPrice !== null) {
        const validStop = isLong ? sig.stopLoss < filledPrice : sig.stopLoss > filledPrice;
        const initialRisk = Math.abs(filledPrice - sig.stopLoss);
        if (validStop && initialRisk > 1e-9 && initialRisk / filledPrice <= 0.15) {
          signalsFilled++;
          enteredThisBar = true;
          pos = {
            side: sig.side,
            execMode: mode,
            entryIsMaker: filledAsMaker,
            entryIdx: i,
            entryTime: bar.time,
            entryPrice: filledPrice,
            initialStop: sig.stopLoss,
            currentStop: sig.stopLoss,
            initialRisk,
            tp1: sig.tp1,
            tp1Fraction: sig.tp1 !== undefined ? (sig.tp1Fraction ?? 0.5) : 0,
            tp1Hit: false,
            tp2: sig.tp2,
            moveToBeAfterTp1: sig.moveToBeAfterTp1 ?? false,
            beOffsetR: sig.beOffsetR ?? 0.05,
            maxHoldBars: sig.maxHoldBars,
            remainingWeight: 1.0,
            realizedGrossWeighted: 0,
            realizedFundingWeighted: 0,
            realizedFeeMainWeighted: 0,
            realizedFeeStressWeighted: 0,
            realizedFeeTakerWeighted: 0,
            highestHigh: filledPrice,
            lowestLow: filledPrice,
            bestUnrealizedR: 0,
            positionScale: sig.positionScale ?? 1.0,
            tag: sig.tag,
            meta: sig.meta,
          };
        }
      }

      if (clearPending) pendingSignal = null;
    }

    // 3. Intra-bar stop & target checks (PESSIMISTIC: stop ALWAYS checked first, even on entry bar!)
    if (pos) {
      const isLong = pos.side === 'long';
      const stopHit = isLong ? bar.low <= pos.currentStop : bar.high >= pos.currentStop;
      if (stopHit) {
        const fill = enteredThisBar
          ? pos.currentStop
          : isLong
            ? (bar.open <= pos.currentStop ? bar.open : pos.currentStop)
            : (bar.open >= pos.currentStop ? bar.open : pos.currentStop);
        const wasInitial = Math.abs(pos.currentStop - pos.initialStop) < 1e-9;
        const net = finalizeTrade(pos, i, fill, false, wasInitial ? 'stop_loss' : 'trailing_stop');
        if (net < 0) cooldownUntilIdx = i + cooldownBars;
        pos = null;
      } else {
        // Update extremes (on fill bar, don't credit favorable extreme before fill unless conservative)
        if (!enteredThisBar) {
          if (bar.high > pos.highestHigh) pos.highestHigh = bar.high;
          if (bar.low < pos.lowestLow) pos.lowestLow = bar.low;
          const favMove = isLong ? pos.highestHigh - pos.entryPrice : pos.entryPrice - pos.lowestLow;
          pos.bestUnrealizedR = Math.max(pos.bestUnrealizedR, favMove / pos.initialRisk);

          // TP1 partial (only allowed after entry bar, strict penetration for Maker exit)
          if (!pos.tp1Hit && pos.tp1 !== undefined && pos.tp1Fraction > 0) {
            const tp1Hit = isLong
              ? bar.high >= pos.tp1 * (1 + tpPen)
              : bar.low <= pos.tp1 * (1 - tpPen);
            if (tp1Hit) {
              const closeFrac = Math.min(pos.remainingWeight, pos.tp1Fraction);
              const grossLeg = isLong
                ? ((pos.tp1 - pos.entryPrice) / pos.entryPrice) * 100
                : ((pos.entryPrice - pos.tp1) / pos.entryPrice) * 100;
              const fundLeg = calcExactFundingPct(funding, pos.side, pos.entryTime, bar.time);
              pos.realizedGrossWeighted += closeFrac * grossLeg;
              pos.realizedFundingWeighted += closeFrac * fundLeg;
              pos.realizedFeeMainWeighted += closeFrac * getExitFee(pos.execMode, true, 'main');
              pos.realizedFeeStressWeighted += closeFrac * getExitFee(pos.execMode, true, 'stress');
              pos.realizedFeeTakerWeighted += closeFrac * FEE_TAKER_MAIN;
              pos.remainingWeight -= closeFrac;
              pos.tp1Hit = true;
              if (pos.moveToBeAfterTp1) {
                const beStop = isLong
                  ? pos.entryPrice + pos.beOffsetR * pos.initialRisk
                  : pos.entryPrice - pos.beOffsetR * pos.initialRisk;
                pos.currentStop = isLong
                  ? Math.max(pos.currentStop, beStop)
                  : Math.min(pos.currentStop, beStop);
              }
            }
          }

          // TP2 final limit TP (strict penetration -> Maker exit)
          if (pos && pos.tp2 !== undefined) {
            const tp2Hit = isLong
              ? bar.high >= pos.tp2 * (1 + tpPen)
              : bar.low <= pos.tp2 * (1 - tpPen);
            if (tp2Hit) {
              finalizeTrade(pos, i, pos.tp2, true, 'take_profit');
              pos = null;
            }
          }
        }
      }
    }

    // 4. Bar-close decisions (causal, take effect on i + 1)
    if (i + 1 >= limit) break;

    if (pos) {
      const holdBars = i - pos.entryIdx + 1;
      if (pos.maxHoldBars !== undefined && holdBars >= pos.maxHoldBars) {
        pendingExitNextOpen = { reason: 'time_stop' };
      } else if (strategy.onBarPosition) {
        const upd = strategy.onBarPosition(i, pos);
        if (upd) {
          if (upd.exitNextOpen) {
            pendingExitNextOpen = { reason: upd.exitReason ?? 'signal_exit' };
          } else {
            if (upd.partialCloseNextOpenFraction && upd.partialCloseNextOpenFraction > 0) {
              pendingPartialNextOpen = { fraction: upd.partialCloseNextOpenFraction };
            }
            if (upd.newStop !== undefined && Number.isFinite(upd.newStop)) {
              const isLong = pos.side === 'long';
              if (isLong && upd.newStop > pos.currentStop && upd.newStop < bar.close) {
                pos.currentStop = upd.newStop;
              } else if (!isLong && upd.newStop < pos.currentStop && upd.newStop > bar.close) {
                pos.currentStop = upd.newStop;
              }
            }
          }
        }
      }
    } else if (!pendingSignal && i >= cooldownUntilIdx) {
      const sig = strategy.onBarFlat(i);
      if (sig) {
        signalsPosted++;
        const ttl = sig.execMode === 'MAKER_LIMIT' ? Math.max(1, sig.limitTtlBars ?? 2) : 1;
        pendingSignal = {
          signalIdx: i,
          signal: sig,
          expiresAtIdx: i + ttl,
        };
      }
    }
  }

  return {
    trades,
    signalsPosted,
    signalsFilled,
    signalsRejectedGtx,
    signalsExpired,
    fillRate: signalsPosted > 0 ? signalsFilled / signalsPosted : 0,
  };
}

export function summarizeShortTf(
  trades: readonly ShortTfTrade[],
  calendarDays: number,
  signalsPosted = trades.length,
): ShortTfSummary {
  const n = trades.length;
  if (n === 0) {
    return {
      trades: 0,
      tradesPerWeek: 0,
      signalsPosted,
      fillRate: 0,
      winRate: 0,
      medianHoldHours: 0,
      meanHoldHours: 0,
      avgRiskPct: 0,
      grossMeanPct: 0,
      fundingTotalPct: 0,
      netMeanMain: 0,
      netTotalMain: 0,
      pfMain: 0,
      sharpeMain: 0,
      maxDdMain: 0,
      calmarMain: 0,
      exTop5MeanMain: 0,
      netMeanStress: 0,
      netTotalStress: 0,
      pfStress: 0,
      netMeanTaker16: 0,
      netTotalTaker16: 0,
      pfTaker16: 0,
      maxConsecLosses: 0,
      longTrades: 0,
      longMeanMain: 0,
      shortTrades: 0,
      shortMeanMain: 0,
      makerExitShare: 0,
      feasible220U: false,
    };
  }

  const ordered = [...trades].sort((a, b) => a.exitTime - b.exitTime);
  const years = Math.max(0.1, calendarDays / 365.25);
  const weeks = Math.max(1, calendarDays / 7);

  let wins = 0;
  let grossSum = 0;
  let fundSum = 0;
  let mainSum = 0;
  let stressSum = 0;
  let takerSum = 0;
  let winSumMain = 0;
  let lossSumMain = 0;
  let winSumStress = 0;
  let lossSumStress = 0;
  let winSumTaker = 0;
  let lossSumTaker = 0;
  let riskSum = 0;
  let holdSum = 0;
  let makerExits = 0;
  let longN = 0;
  let longSum = 0;
  let shortN = 0;
  let shortSum = 0;
  let consecLoss = 0;
  let maxConsecLosses = 0;

  let eq = 0;
  let peak = 0;
  let maxDd = 0;

  const mainArr: number[] = [];
  const holdArr: number[] = [];
  const riskArr: number[] = [];

  for (const t of ordered) {
    const scale = t.positionScale ?? 1.0;
    const m = t.netPctMain * scale;
    const s = t.netPctStress * scale;
    const tk = t.netPctTaker16 * scale;
    mainArr.push(m);
    holdArr.push(t.holdingHours);
    riskArr.push(t.riskPct);

    if (m > 0) {
      wins++;
      winSumMain += m;
      consecLoss = 0;
    } else {
      lossSumMain += Math.abs(m);
      consecLoss++;
      if (consecLoss > maxConsecLosses) maxConsecLosses = consecLoss;
    }
    if (s > 0) winSumStress += s;
    else lossSumStress += Math.abs(s);
    if (tk > 0) winSumTaker += tk;
    else lossSumTaker += Math.abs(tk);

    grossSum += t.grossPct * scale;
    fundSum += t.fundingPct * scale;
    mainSum += m;
    stressSum += s;
    takerSum += tk;
    riskSum += t.riskPct;
    holdSum += t.holdingHours;
    if (t.exitIsMaker) makerExits++;
    if (t.side === 'long') {
      longN++;
      longSum += m;
    } else {
      shortN++;
      shortSum += m;
    }

    eq += m;
    if (eq > peak) peak = eq;
    const dd = peak - eq;
    if (dd > maxDd) maxDd = dd;
  }

  const meanMain = mainSum / n;
  let varSum = 0;
  for (const x of mainArr) varSum += (x - meanMain) ** 2;
  const stdMain = n > 1 ? Math.sqrt(varSum / (n - 1)) : 0;
  const tradesPerYear = n / years;
  const sharpeMain = stdMain > 1e-9 ? (meanMain / stdMain) * Math.sqrt(tradesPerYear) : 0;
  const annRet = mainSum / years;
  const calmarMain = maxDd > 1e-6 ? annRet / maxDd : 0;

  const sortedDesc = [...mainArr].sort((a, b) => b - a);
  const dropK = Math.min(5, Math.floor(n * 0.05));
  const exTopArr = sortedDesc.slice(Math.max(1, dropK));
  const exTop5MeanMain = exTopArr.length > 0 ? exTopArr.reduce((a, b) => a + b, 0) / exTopArr.length : 0;

  holdArr.sort((a, b) => a - b);
  riskArr.sort((a, b) => a - b);
  const medianHoldHours = holdArr[Math.floor(holdArr.length / 2)];
  const medianRiskPct = riskArr[Math.floor(riskArr.length / 2)];

  // Small account $220 feasibility: 1.5% risk ($3.30) -> notional = $3.30 / (riskPct/100).
  // Must be >= $20 (Binance ETH/BTC/SOL minNotional safety) and <= $220 * 2 (2x cap) or clamped to $220.
  const riskNotional220 = medianRiskPct > 0 ? 3.3 / (medianRiskPct / 100) : 0;
  const feasible220U = riskNotional220 >= 20;

  return {
    trades: n,
    tradesPerWeek: n / weeks,
    signalsPosted,
    fillRate: signalsPosted > 0 ? n / signalsPosted : 1,
    winRate: (wins / n) * 100,
    medianHoldHours,
    meanHoldHours: holdSum / n,
    avgRiskPct: riskSum / n,
    grossMeanPct: grossSum / n,
    fundingTotalPct: fundSum,
    netMeanMain: meanMain,
    netTotalMain: mainSum,
    pfMain: lossSumMain > 1e-9 ? winSumMain / lossSumMain : winSumMain > 0 ? 99 : 0,
    sharpeMain,
    maxDdMain: maxDd,
    calmarMain,
    exTop5MeanMain,
    netMeanStress: stressSum / n,
    netTotalStress: stressSum,
    pfStress: lossSumStress > 1e-9 ? winSumStress / lossSumStress : winSumStress > 0 ? 99 : 0,
    netMeanTaker16: takerSum / n,
    netTotalTaker16: takerSum,
    pfTaker16: lossSumTaker > 1e-9 ? winSumTaker / lossSumTaker : winSumTaker > 0 ? 99 : 0,
    maxConsecLosses,
    longTrades: longN,
    longMeanMain: longN > 0 ? longSum / longN : 0,
    shortTrades: shortN,
    shortMeanMain: shortN > 0 ? shortSum / shortN : 0,
    makerExitShare: (makerExits / n) * 100,
    feasible220U,
  };
}

/**
 * Rolling OOS Walk-Forward windows tailored to timeframe horizon:
 * - 1h (5y): 7 x 6m OOS windows (2023-06..2026-11)
 * - 15m / 30m (2y): 6 x 3m OOS windows (last 18 months split into 6 quarters)
 * - 5m (180d): 4 x 30d OOS windows (last 120 days split into 4 months)
 */
export function buildShortTfWfWindows(
  candles: readonly RichCandle[],
  interval: ShortTfInterval,
): Array<{ label: string; startIdx: number; endIdx: number; startIso: string; endIso: string; days: number }> {
  if (candles.length < 200) return [];
  const lastTime = candles[candles.length - 1].time;
  const firstTime = candles[0].time;
  const totalDays = (lastTime - firstTime) / 86400;

  let windowDays: number;
  let numWindows: number;
  if (interval === '1h' && totalDays > 1000) {
    windowDays = 180;
    numWindows = 7;
  } else if (interval === '5m') {
    windowDays = 30;
    numWindows = 4;
  } else {
    windowDays = 90;
    numWindows = Math.min(6, Math.max(3, Math.floor((totalDays - 150) / 90)));
  }

  const out: Array<{ label: string; startIdx: number; endIdx: number; startIso: string; endIso: string; days: number }> = [];
  const oosSpanSec = numWindows * windowDays * 86400;
  const oosStart = lastTime - oosSpanSec;

  const findIdx = (ts: number) => {
    let lo = 0;
    let hi = candles.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (candles[mid].time < ts) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  for (let w = 0; w < numWindows; w++) {
    const sTs = oosStart + w * windowDays * 86400;
    const eTs = w === numWindows - 1 ? lastTime + 1 : oosStart + (w + 1) * windowDays * 86400;
    const startIdx = Math.max(100, findIdx(sTs));
    const endIdx = Math.min(candles.length, findIdx(eTs));
    if (endIdx - startIdx < 50) continue;
    const startIso = new Date(candles[startIdx].time * 1000).toISOString().slice(0, 10);
    const endIso = new Date(candles[endIdx - 1].time * 1000).toISOString().slice(0, 10);
    out.push({
      label: `W${w + 1}(${startIso.slice(0, 7)}..${endIso.slice(0, 7)})`,
      startIdx,
      endIdx,
      startIso,
      endIso,
      days: (candles[endIdx - 1].time - candles[startIdx].time) / 86400,
    });
  }
  return out;
}

/** Fast vectorized causal indicator helpers shared by all research tracks */
export function computeEma(values: readonly number[], period: number): Float64Array {
  const out = new Float64Array(values.length);
  const k = 2 / (period + 1);
  let ema = values[0] ?? 0;
  out[0] = ema;
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

export function computeAtr(candles: readonly RichCandle[], period = 14): Float64Array {
  const n = candles.length;
  const out = new Float64Array(n);
  if (n === 0) return out;
  let trSum = 0;
  let atr = 0;
  for (let i = 0; i < n; i++) {
    const c = candles[i];
    const tr =
      i === 0
        ? c.high - c.low
        : Math.max(c.high - c.low, Math.abs(c.high - candles[i - 1].close), Math.abs(c.low - candles[i - 1].close));
    if (i < period) {
      trSum += tr;
      atr = trSum / (i + 1);
    } else {
      atr = (atr * (period - 1) + tr) / period;
    }
    out[i] = atr;
  }
  return out;
}

export function computeRollingSmaStd(
  values: readonly number[],
  period: number,
): { mean: Float64Array; std: Float64Array } {
  const n = values.length;
  const mean = new Float64Array(n);
  const std = new Float64Array(n);
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const v = values[i];
    sum += v;
    sumSq += v * v;
    if (i >= period) {
      const old = values[i - period];
      sum -= old;
      sumSq -= old * old;
    }
    const cnt = Math.min(i + 1, period);
    const m = sum / cnt;
    const variance = Math.max(0, sumSq / cnt - m * m);
    mean[i] = m;
    std[i] = Math.sqrt(variance);
  }
  return { mean, std };
}

export function computeRsi(closes: readonly number[], period = 14): Float64Array {
  const n = closes.length;
  const out = new Float64Array(n);
  out.fill(50);
  if (n <= period) return out;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) avgGain += d;
    else avgLoss -= d;
  }
  avgGain /= period;
  avgLoss /= period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < n; i++) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export function computeAdx(candles: readonly RichCandle[], period = 14): Float64Array {
  const n = candles.length;
  const out = new Float64Array(n);
  if (n < period * 2) return out;
  let trSmooth = 0;
  let plusSmooth = 0;
  let minusSmooth = 0;
  let dxSum = 0;
  let adx = 0;
  for (let i = 1; i < n; i++) {
    const c = candles[i];
    const p = candles[i - 1];
    const tr = Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
    const up = c.high - p.high;
    const dn = p.low - c.low;
    const pdm = up > dn && up > 0 ? up : 0;
    const mdm = dn > up && dn > 0 ? dn : 0;

    if (i <= period) {
      trSmooth += tr;
      plusSmooth += pdm;
      minusSmooth += mdm;
    } else {
      trSmooth = trSmooth - trSmooth / period + tr;
      plusSmooth = plusSmooth - plusSmooth / period + pdm;
      minusSmooth = minusSmooth - minusSmooth / period + mdm;
    }

    if (i >= period && trSmooth > 1e-12) {
      const pdi = (100 * plusSmooth) / trSmooth;
      const mdi = (100 * minusSmooth) / trSmooth;
      const dx = pdi + mdi > 1e-12 ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0;
      if (i < period * 2) {
        dxSum += dx;
        if (i === period * 2 - 1) {
          adx = dxSum / period;
          out[i] = adx;
        }
      } else {
        adx = (adx * (period - 1) + dx) / period;
        out[i] = adx;
      }
    }
  }
  return out;
}
