/**
 * P1 (P1_4H_PULLBACK) 4h 顺势中枢回踩狙击纯函数策略内核。
 *
 * 24 币（含 17 个全新盲测币）实证冠军：
 *   - 全 24 币 18/24 正期望，均值 +0.472%，PF 1.24，BE 滑点 31.6 bps/边；
 *   - D 类强均值回归币 5/5 全正（+0.850%，PF 1.64，BE 50.5 bps/边）；
 *   - A 类大盘币 4/5 正（+0.866%，PF 1.51，BE 51.3 bps/边）；
 *   - 8/8 邻域参数高原全部显著为正。
 *
 * 规则：
 *   1. 入场：4h 收盘，日线 EMA20/50 同向，非 R5 极端巨震，存在活跃笔中枢 [ZD, ZG]：
 *      - 多头：最低价触及回踩区 [ZG - 0.8×ATR14, ZG + 0.6×ATR14]，收盘站稳 ZG 上方且阳线，takerBuyShare >= 0.54；
 *      - 空头：最高价触及反弹区 [ZD - 0.6×ATR14, ZD + 0.8×ATR14]，收盘压回 ZD 下方且阴线，takerBuyShare <= 0.46；
 *      - 初始止损：1.8×ATR14。
 *   2. 持仓管理：新笔中枢护盘（ZD-0.5×ATR / ZG+0.5×ATR）与 3.0×ATR14 Chandelier 追踪止损取更紧者。
 */
import { analyze } from '../../../chan-market/lib/chan.ts';
import { buildStrokeCenters, type StrokeCenter } from '../../../chan-market/lib/center-layers.ts';
import type { Candle } from '../../../chan-market/lib/market-types.ts';
import { toCandle, type Kline } from '../brokers/types.ts';
import { causalDailyEmaDirection, wilderAtr14, type HtfDirection } from './donchian-trend.ts';
import { computeCausalIndicators, evaluateCausalChanRegime } from './chan-regime.ts';

const MIN_BARS_4H = 260;
const CHAN_WINDOW_BARS = 600;

export interface ChanPullbackP1Params {
  zoneAboveAtr: number;
  zoneBelowAtr: number;
  takerBuyMin: number;
  slAtr: number;
  trailAtr: number;
  centerProtectAtr: number;
  maxShockRatio: number;
  cooldownBars: number;
  referenceTpR: number;
}

export const DEFAULT_CHAN_PULLBACK_P1_PARAMS: ChanPullbackP1Params = {
  zoneAboveAtr: 0.6,
  zoneBelowAtr: 0.8,
  takerBuyMin: 0.54,
  slAtr: 1.8,
  trailAtr: 3.0,
  centerProtectAtr: 0.5,
  maxShockRatio: 3.2,
  cooldownBars: 2,
  referenceTpR: 3.0,
};

export interface ChanPullbackP1SignalMatch {
  hasSignal: true;
  symbol: string;
  closedBarTimeMs: number;
  direction: 'LONG' | 'SHORT';
  entryMid: number;
  stopLoss: number;
  tp1: number;
  tp2: null;
  atr14: number;
  htfDirection: HtfDirection;
  centerLow: number;
  centerHigh: number;
  takerBuyShare: number;
  takerBuySource?: 'KLINE_TAKER_VOL' | 'CLV_PROXY';
  zoneLow?: number;
  zoneHigh?: number;
  shockRatio?: number;
  barsUsed: number;
}

export interface ChanPullbackP1SignalNone {
  hasSignal: false;
  symbol: string;
  closedBarTimeMs: number;
  reason:
    | 'INSUFFICIENT_BARS'
    | 'MISSING_TARGET_BAR'
    | 'INVALID_ATR'
    | 'NO_ACTIVE_CENTER'
    | 'SHOCK_BLOCKED'
    | 'HTF_NEUTRAL'
    | 'NO_PULLBACK_RECLAIM';
  htfDirection: HtfDirection;
  atr14: number | null;
  barsUsed: number;
}

export type ChanPullbackP1SignalResult = ChanPullbackP1SignalMatch | ChanPullbackP1SignalNone;

export interface ChanPullbackP1PositionDecision {
  action: 'HOLD' | 'TIGHTEN_STOP';
  nextStop: number;
  stopChanged: boolean;
  stopDriver: 'INITIAL' | 'CENTER_PROTECT' | 'TRAIL_3_0' | null;
  atr14: number | null;
  detail: string;
}

function closedAscending(candles: readonly Kline[], maxTimeMs?: number): Kline[] {
  return candles
    .filter((bar) => bar.closed === true && (maxTimeMs === undefined || bar.time * 1000 <= maxTimeMs))
    .sort((a, b) => a.time - b.time);
}

function latestStrokeCenter(centers: readonly StrokeCenter[]): StrokeCenter | null {
  for (let i = centers.length - 1; i >= 0; i--) {
    const c = centers[i]!;
    if (c.high > c.low) return c;
  }
  return null;
}

function barTakerBuyShare(bar: Kline, overrideTakerBuyShare?: number | null): number {
  if (overrideTakerBuyShare !== undefined && overrideTakerBuyShare !== null && Number.isFinite(overrideTakerBuyShare)) {
    return overrideTakerBuyShare;
  }
  const range = bar.high - bar.low;
  if (range <= 1e-12) return 0.5;
  // 若 Kline 未带原生 takerBuyVolume，使用收盘位置代理 (CLV)，实盘会从 taker-flow 传入真实值
  return Math.max(0, Math.min(1, (bar.close - bar.low) / range));
}

export function evaluateChanPullbackP1Signal(input: {
  symbol: string;
  closedBarTimeMs: number;
  candles4h: readonly Kline[];
  referencePrice: number;
  takerBuyShare?: number | null;
  params?: Partial<ChanPullbackP1Params>;
}): ChanPullbackP1SignalResult {
  const params: ChanPullbackP1Params = { ...DEFAULT_CHAN_PULLBACK_P1_PARAMS, ...input.params };
  const closed = closedAscending(input.candles4h, input.closedBarTimeMs);
  if (closed.length < MIN_BARS_4H) {
    return {
      hasSignal: false,
      symbol: input.symbol,
      closedBarTimeMs: input.closedBarTimeMs,
      reason: 'INSUFFICIENT_BARS',
      htfDirection: 'neutral',
      atr14: null,
      barsUsed: closed.length,
    };
  }
  const latest = closed[closed.length - 1]!;
  if (latest.time * 1000 !== input.closedBarTimeMs) {
    return {
      hasSignal: false,
      symbol: input.symbol,
      closedBarTimeMs: input.closedBarTimeMs,
      reason: 'MISSING_TARGET_BAR',
      htfDirection: 'neutral',
      atr14: null,
      barsUsed: closed.length,
    };
  }

  const atrArr = wilderAtr14(closed);
  const atr14 = atrArr[atrArr.length - 1];
  if (atr14 === undefined || !Number.isFinite(atr14) || atr14 <= 0) {
    return {
      hasSignal: false,
      symbol: input.symbol,
      closedBarTimeMs: input.closedBarTimeMs,
      reason: 'INVALID_ATR',
      htfDirection: 'neutral',
      atr14: null,
      barsUsed: closed.length,
    };
  }

  const htfArr = causalDailyEmaDirection(closed);
  const htfDirection: HtfDirection = htfArr[htfArr.length - 1] ?? 'neutral';
  if (htfDirection === 'neutral') {
    return {
      hasSignal: false,
      symbol: input.symbol,
      closedBarTimeMs: input.closedBarTimeMs,
      reason: 'HTF_NEUTRAL',
      htfDirection,
      atr14,
      barsUsed: closed.length,
    };
  }

  // R5 完整因果巨震保护（对齐研究 regimeV2 === 'R5_CLIMAX_SHOCK'）
  const indicators = computeCausalIndicators(closed);
  const latestInd = indicators[indicators.length - 1]!;
  if (latestInd.shockRatio >= params.maxShockRatio) {
    return {
      hasSignal: false,
      symbol: input.symbol,
      closedBarTimeMs: input.closedBarTimeMs,
      reason: 'SHOCK_BLOCKED',
      htfDirection,
      atr14,
      barsUsed: closed.length,
    };
  }

  const slice = closed.length > CHAN_WINDOW_BARS ? closed.slice(-CHAN_WINDOW_BARS) : closed;
  const prefix: Candle[] = slice.map((b) => toCandle(b));
  const analysis = analyze(prefix, { penMode: 'new', skipCalibration: true, skipTradePlans: true });
  const strokeCenters = buildStrokeCenters(analysis.strokes);
  const regime = evaluateCausalChanRegime({
    prefix,
    analysis,
    strokeCenters,
    indicator: latestInd,
    higherBias: htfDirection,
  });
  if (regime.regimeV2 === 'R5_CLIMAX_SHOCK') {
    return {
      hasSignal: false,
      symbol: input.symbol,
      closedBarTimeMs: input.closedBarTimeMs,
      reason: 'SHOCK_BLOCKED',
      htfDirection,
      atr14,
      barsUsed: closed.length,
    };
  }
  const center = regime.latestStrokeCenter;
  if (!center) {
    return {
      hasSignal: false,
      symbol: input.symbol,
      closedBarTimeMs: input.closedBarTimeMs,
      reason: 'NO_ACTIVE_CENTER',
      htfDirection,
      atr14,
      barsUsed: closed.length,
    };
  }

  const tbs = barTakerBuyShare(latest, input.takerBuyShare);
  const direction: 'LONG' | 'SHORT' = htfDirection === 'long' ? 'LONG' : 'SHORT';
  let matched = false;
  if (direction === 'LONG') {
    const zg = center.high;
    const touched = latest.low <= zg + params.zoneAboveAtr * atr14 && latest.low >= zg - params.zoneBelowAtr * atr14;
    const reclaimed = latest.close > zg && latest.close > latest.open && tbs >= params.takerBuyMin;
    matched = touched && reclaimed;
  } else {
    const zd = center.low;
    const touched = latest.high >= zd - params.zoneAboveAtr * atr14 && latest.high <= zd + params.zoneBelowAtr * atr14;
    const reclaimed = latest.close < zd && latest.close < latest.open && tbs <= 1 - params.takerBuyMin;
    matched = touched && reclaimed;
  }

  if (!matched) {
    return {
      hasSignal: false,
      symbol: input.symbol,
      closedBarTimeMs: input.closedBarTimeMs,
      reason: 'NO_PULLBACK_RECLAIM',
      htfDirection,
      atr14,
      barsUsed: closed.length,
    };
  }

  const ref = input.referencePrice > 0 ? input.referencePrice : latest.close;
  const risk = params.slAtr * atr14;
  const stopLoss = direction === 'LONG' ? ref - risk : ref + risk;
  const tp1 = direction === 'LONG' ? ref + params.referenceTpR * risk : ref - params.referenceTpR * risk;

  const takerBuySource: 'KLINE_TAKER_VOL' | 'CLV_PROXY' =
    input.takerBuyShare !== undefined && input.takerBuyShare !== null && Number.isFinite(input.takerBuyShare)
      ? 'KLINE_TAKER_VOL'
      : 'CLV_PROXY';
  const shockRatio = Number.isFinite(latestInd.shockRatio) ? Number(latestInd.shockRatio.toFixed(4)) : 0;
  const zoneLow =
    direction === 'LONG' ? center.high - params.zoneBelowAtr * atr14 : center.low - params.zoneAboveAtr * atr14;
  const zoneHigh =
    direction === 'LONG' ? center.high + params.zoneAboveAtr * atr14 : center.low + params.zoneBelowAtr * atr14;

  return {
    hasSignal: true,
    symbol: input.symbol,
    closedBarTimeMs: input.closedBarTimeMs,
    direction,
    entryMid: ref,
    stopLoss,
    tp1,
    tp2: null,
    atr14,
    htfDirection,
    centerLow: center.low,
    centerHigh: center.high,
    takerBuyShare: tbs,
    takerBuySource,
    zoneLow,
    zoneHigh,
    shockRatio,
    barsUsed: closed.length,
  };
}

export function evaluateChanPullbackP1Position(input: {
  direction: 'LONG' | 'SHORT';
  entryPrice: number;
  currentStop: number;
  entryTimeMs: number;
  closedBarTimeMs: number;
  candles4h: readonly Kline[];
  params?: Partial<ChanPullbackP1Params>;
}): ChanPullbackP1PositionDecision {
  const params: ChanPullbackP1Params = { ...DEFAULT_CHAN_PULLBACK_P1_PARAMS, ...input.params };
  const closed = closedAscending(input.candles4h, input.closedBarTimeMs);
  if (closed.length < 30) {
    return { action: 'HOLD', nextStop: input.currentStop, stopChanged: false, stopDriver: null, atr14: null, detail: 'P1 样本不足' };
  }
  const atrArr = wilderAtr14(closed);
  const atr14 = atrArr[atrArr.length - 1];
  if (atr14 === undefined || !Number.isFinite(atr14) || atr14 <= 0) {
    return { action: 'HOLD', nextStop: input.currentStop, stopChanged: false, stopDriver: null, atr14: null, detail: 'P1 ATR 无效' };
  }
  const latest = closed[closed.length - 1]!;
  // 严格只统计入场之后（含入场所在 4h K 线）的极值，绝不把入场前信号 K 线的高低点混入追踪止损
  const heldBars = closed.filter((b) => b.time * 1000 >= input.entryTimeMs);
  const highestHigh = heldBars.reduce((m, b) => Math.max(m, b.high), input.entryPrice);
  const lowestLow = heldBars.reduce((m, b) => Math.min(m, b.low), input.entryPrice);
  const trail = input.direction === 'LONG' ? highestHigh - params.trailAtr * atr14 : lowestLow + params.trailAtr * atr14;

  // 新笔中枢护盘（对齐研究 stkCenterFormedAtGlobal > entry4hIdx 与 status === 'active'）
  let centerCand: number | null = null;
  const slice = closed.length > CHAN_WINDOW_BARS ? closed.slice(-CHAN_WINDOW_BARS) : closed;
  const prefix = slice.map((b) => toCandle(b));
  const analysis = analyze(prefix, { penMode: 'new', skipCalibration: true, skipTradePlans: true });
  const center = latestStrokeCenter(buildStrokeCenters(analysis.strokes));
  if (center && center.status === 'active') {
    const formedBar = slice[center.formedAt];
    if (formedBar && formedBar.time * 1000 > input.entryTimeMs) {
      if (input.direction === 'LONG' && latest.close > center.high) {
        const c = center.low - params.centerProtectAtr * atr14;
        if (c < latest.close) centerCand = c;
      } else if (input.direction === 'SHORT' && latest.close < center.low) {
        const c = center.high + params.centerProtectAtr * atr14;
        if (c > latest.close) centerCand = c;
      }
    }
  }

  let nextStop = input.currentStop;
  let driver: 'INITIAL' | 'CENTER_PROTECT' | 'TRAIL_3_0' | null = null;
  const consider = (cand: number | null, d: 'CENTER_PROTECT' | 'TRAIL_3_0') => {
    if (cand === null || !Number.isFinite(cand) || !(cand > 0)) return;
    if (input.direction === 'LONG' && cand > nextStop) {
      nextStop = cand;
      driver = d;
    } else if (input.direction === 'SHORT' && cand < nextStop) {
      nextStop = cand;
      driver = d;
    }
  };
  consider(trail, 'TRAIL_3_0');
  consider(centerCand, 'CENTER_PROTECT');

  const changed = Math.abs(nextStop - input.currentStop) > 1e-12;
  return {
    action: changed ? 'TIGHTEN_STOP' : 'HOLD',
    nextStop,
    stopChanged: changed,
    stopDriver: driver,
    atr14,
    detail: changed ? `P1 止损收紧 (${driver}) -> ${nextStop.toFixed(6)}` : 'P1 持仓跟踪中',
  };
}
