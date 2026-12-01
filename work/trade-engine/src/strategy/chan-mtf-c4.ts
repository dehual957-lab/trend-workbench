/**
 * C4 (C4_MTF_1H) 1d→4h→1h 跨周期区间套狙击纯函数策略内核。
 *
 * 24 币实证表现：
 *   - C 类超高波强 Beta 币 5/5 全正（+0.581%，PF 1.30，BE 37.1 bps/边，2026 +1.24%）；
 *   - A 类大盘趋势币 4/5 正（+0.247%，PF 1.19，BE 20.4 bps/边）；
 *   - 在 $221 四核组合中贡献最高绝对盈利（+$202.35）。
 *
 * 规则：
 *   1. 4h 结构区：日线 EMA 同向，非巨震（TR/ATR4h < 2.5），存在活跃 4h 笔中枢 [ZD, ZG]，
 *      当前 1h 收盘位于 4h 笔中枢边缘外侧回踩区（多：[ZG-0.5×ATR4h, ZG+1.2×ATR4h]；空：[ZD-1.2×ATR4h, ZD+0.5×ATR4h]）。
 *   2. 1h 区间套触发：1h 最新已完成笔方向与目标方向相反（反向回调笔刚结束/确认），
 *      且本根 1h K 线主动买/卖流向与趋势一致（takerBuyShare >= 0.54 / <= 0.46），
 *      且资金费率未极端拥挤（多 < 3.0 bps，空 > -2.0 bps）。
 *   3. 窄止损 + 宽追踪：初始止损 1.8×ATR14(1h)，持仓后按 3.0×ATR14(4h) Chandelier 追踪。
 */
import { analyze } from '../../../chan-market/lib/chan.ts';
import { buildStrokeCenters, type StrokeCenter } from '../../../chan-market/lib/center-layers.ts';
import { toCandle, type Kline } from '../brokers/types.ts';
import { causalDailyEmaDirection, wilderAtr14, type HtfDirection } from './donchian-trend.ts';

const MIN_BARS_4H = 220;
const MIN_BARS_1H = 120;
const CHAN_WINDOW_BARS = 320;

export interface ChanMtfC4Params {
  slAtr1h: number;
  trailAtr4h: number;
  takerBuyMin: number;
  maxLongFundingBps: number;
  minShortFundingBps: number;
  maxShock4h: number;
  cooldownBars: number;
  referenceTpR: number;
}

export const DEFAULT_CHAN_MTF_C4_PARAMS: ChanMtfC4Params = {
  slAtr1h: 1.8,
  trailAtr4h: 3.0,
  takerBuyMin: 0.54,
  maxLongFundingBps: 3.0,
  minShortFundingBps: -2.0,
  maxShock4h: 2.5,
  cooldownBars: 3,
  referenceTpR: 3.5,
};

export interface ChanMtfC4SignalMatch {
  hasSignal: true;
  symbol: string;
  closedBarTimeMs: number;
  direction: 'LONG' | 'SHORT';
  entryMid: number;
  stopLoss: number;
  tp1: number;
  tp2: null;
  atr1h: number;
  atr4h: number;
  htfDirection: HtfDirection;
  takerBuyShare: number;
  takerBuySource?: 'KLINE_TAKER_VOL' | 'CLV_PROXY';
  fundingBps: number;
  center4hLow?: number;
  center4hHigh?: number;
  zone4hLow?: number;
  zone4hHigh?: number;
  shock4hRatio?: number;
  causal4hCloseBoundaryMs?: number;
  latest1hStroke?: {
    direction: string;
    startTime: number;
    endTime: number;
    startPrice: number;
    endPrice: number;
    confirmedAt: number;
  } | null;
}

export interface ChanMtfC4SignalNone {
  hasSignal: false;
  symbol: string;
  closedBarTimeMs: number;
  reason:
    | 'INSUFFICIENT_BARS'
    | 'MISSING_TARGET_BAR'
    | 'INVALID_ATR'
    | 'HTF_NEUTRAL'
    | 'NO_4H_ZONE'
    | 'NO_1H_STROKE_TRIGGER'
    | 'FUNDING_CROWDED';
  htfDirection: HtfDirection;
}

export type ChanMtfC4SignalResult = ChanMtfC4SignalMatch | ChanMtfC4SignalNone;

export interface ChanMtfC4PositionDecision {
  action: 'HOLD' | 'TIGHTEN_STOP';
  nextStop: number;
  stopChanged: boolean;
  stopDriver: 'TRAIL_4H_3_0' | null;
  atr4h: number | null;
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

function proxyTakerBuyShare(bar: Kline, override?: number | null): number {
  if (override !== undefined && override !== null && Number.isFinite(override)) return override;
  const rng = bar.high - bar.low;
  return rng > 1e-12 ? Math.max(0, Math.min(1, (bar.close - bar.low) / rng)) : 0.5;
}

export function evaluateChanMtfC4Signal(input: {
  symbol: string;
  closedBarTimeMs: number;
  candles1h: readonly Kline[];
  candles4h: readonly Kline[];
  referencePrice: number;
  takerBuyShare1h?: number | null;
  fundingBps?: number | null;
  params?: Partial<ChanMtfC4Params>;
}): ChanMtfC4SignalResult {
  const params: ChanMtfC4Params = { ...DEFAULT_CHAN_MTF_C4_PARAMS, ...input.params };
  const closed1h = closedAscending(input.candles1h, input.closedBarTimeMs);
  // 严格因果：4h K 线必须已完全收盘（openMs + 4h <= closedBarTimeMs + 1h）
  const closeBoundaryMs = input.closedBarTimeMs + 3_600_000;
  const closed4h = input.candles4h
    .filter((b) => b.closed === true && b.time * 1000 + 14_400_000 <= closeBoundaryMs)
    .sort((a, b) => a.time - b.time);

  if (closed1h.length < MIN_BARS_1H || closed4h.length < MIN_BARS_4H) {
    return { hasSignal: false, symbol: input.symbol, closedBarTimeMs: input.closedBarTimeMs, reason: 'INSUFFICIENT_BARS', htfDirection: 'neutral' };
  }
  const latest1h = closed1h[closed1h.length - 1]!;
  if (latest1h.time * 1000 !== input.closedBarTimeMs) {
    return { hasSignal: false, symbol: input.symbol, closedBarTimeMs: input.closedBarTimeMs, reason: 'MISSING_TARGET_BAR', htfDirection: 'neutral' };
  }

  const atr1Arr = wilderAtr14(closed1h);
  const atr4Arr = wilderAtr14(closed4h);
  const atr1h = atr1Arr[atr1Arr.length - 1];
  const atr4h = atr4Arr[atr4Arr.length - 1];
  if (atr1h === undefined || !Number.isFinite(atr1h) || atr1h <= 0 || atr4h === undefined || !Number.isFinite(atr4h) || atr4h <= 0) {
    return { hasSignal: false, symbol: input.symbol, closedBarTimeMs: input.closedBarTimeMs, reason: 'INVALID_ATR', htfDirection: 'neutral' };
  }

  const latest4h = closed4h[closed4h.length - 1]!;
  const htfArr = causalDailyEmaDirection(closed4h);
  const htfDirection: HtfDirection = htfArr[htfArr.length - 1] ?? 'neutral';
  if (htfDirection === 'neutral') {
    return { hasSignal: false, symbol: input.symbol, closedBarTimeMs: input.closedBarTimeMs, reason: 'HTF_NEUTRAL', htfDirection };
  }
  const direction: 'LONG' | 'SHORT' = htfDirection === 'long' ? 'LONG' : 'SHORT';

  // 4h 巨震门控
  const prev4h = closed4h[closed4h.length - 2]!;
  const tr4h = Math.max(latest4h.high - latest4h.low, Math.abs(latest4h.high - prev4h.close), Math.abs(latest4h.low - prev4h.close));
  const prevAtr4h = atr4Arr[atr4Arr.length - 2] ?? atr4h;
  if (prevAtr4h > 0 && tr4h / prevAtr4h >= params.maxShock4h) {
    return { hasSignal: false, symbol: input.symbol, closedBarTimeMs: input.closedBarTimeMs, reason: 'NO_4H_ZONE', htfDirection };
  }

  // 4h 笔中枢区判定
  const slice4h = closed4h.length > CHAN_WINDOW_BARS ? closed4h.slice(-CHAN_WINDOW_BARS) : closed4h;
  const analysis4h = analyze(slice4h.map((b) => toCandle(b)), { penMode: 'new', skipCalibration: true, skipTradePlans: true });
  const center4h = latestStrokeCenter(buildStrokeCenters(analysis4h.strokes));
  if (!center4h) {
    return { hasSignal: false, symbol: input.symbol, closedBarTimeMs: input.closedBarTimeMs, reason: 'NO_4H_ZONE', htfDirection };
  }
  const inZone =
    direction === 'LONG'
      ? latest1h.close >= center4h.high - 0.5 * atr4h && latest1h.close <= center4h.high + 1.2 * atr4h && latest4h.close >= center4h.high - 0.3 * atr4h
      : latest1h.close <= center4h.low + 0.5 * atr4h && latest1h.close >= center4h.low - 1.2 * atr4h && latest4h.close <= center4h.low + 0.3 * atr4h;
  if (!inZone) {
    return { hasSignal: false, symbol: input.symbol, closedBarTimeMs: input.closedBarTimeMs, reason: 'NO_4H_ZONE', htfDirection };
  }

  // 1h 反向成笔首确认（lag === 0 或 1 根内刚确认，确保实时扫线精准捕获）+ taker 流
  const slice1h = closed1h.length > CHAN_WINDOW_BARS ? closed1h.slice(-CHAN_WINDOW_BARS) : closed1h;
  const analysis1h = analyze(slice1h.map((b) => toCandle(b)), { penMode: 'new', skipCalibration: true, skipTradePlans: true });
  const localLast1h = slice1h.length - 1;
  const strokes1h = analysis1h.strokes;
  const lastStroke1h = strokes1h[strokes1h.length - 1];
  const tbs = proxyTakerBuyShare(latest1h, input.takerBuyShare1h);

  const expectedOppositeStrokeDir = direction === 'LONG' ? 'down' : 'up';
  const strokeJustConfirmed =
    lastStroke1h !== undefined &&
    lastStroke1h.direction === expectedOppositeStrokeDir &&
    localLast1h - lastStroke1h.confirmedAt <= 1;
  const flowOk = direction === 'LONG' ? tbs >= params.takerBuyMin : tbs <= 1 - params.takerBuyMin;
  if (!strokeJustConfirmed || !flowOk) {
    return { hasSignal: false, symbol: input.symbol, closedBarTimeMs: input.closedBarTimeMs, reason: 'NO_1H_STROKE_TRIGGER', htfDirection };
  }

  const fundingBps = input.fundingBps ?? 0;
  if (direction === 'LONG' && fundingBps >= params.maxLongFundingBps) {
    return { hasSignal: false, symbol: input.symbol, closedBarTimeMs: input.closedBarTimeMs, reason: 'FUNDING_CROWDED', htfDirection };
  }
  if (direction === 'SHORT' && fundingBps <= params.minShortFundingBps) {
    return { hasSignal: false, symbol: input.symbol, closedBarTimeMs: input.closedBarTimeMs, reason: 'FUNDING_CROWDED', htfDirection };
  }

  const ref = input.referencePrice > 0 ? input.referencePrice : latest1h.close;
  const risk = params.slAtr1h * atr1h;
  const stopLoss = direction === 'LONG' ? ref - risk : ref + risk;
  const tp1 = direction === 'LONG' ? ref + params.referenceTpR * risk : ref - params.referenceTpR * risk;

  const takerBuySource: 'KLINE_TAKER_VOL' | 'CLV_PROXY' =
    input.takerBuyShare1h !== undefined && input.takerBuyShare1h !== null && Number.isFinite(input.takerBuyShare1h)
      ? 'KLINE_TAKER_VOL'
      : 'CLV_PROXY';
  const shock4hRatio = prevAtr4h > 0 ? Number((tr4h / prevAtr4h).toFixed(4)) : 0;
  const zone4hLow = direction === 'LONG' ? center4h.high - 0.5 * atr4h : center4h.low - 1.2 * atr4h;
  const zone4hHigh = direction === 'LONG' ? center4h.high + 1.2 * atr4h : center4h.low + 0.5 * atr4h;

  return {
    hasSignal: true,
    symbol: input.symbol,
    closedBarTimeMs: input.closedBarTimeMs,
    direction,
    entryMid: ref,
    stopLoss,
    tp1,
    tp2: null,
    atr1h,
    atr4h,
    htfDirection,
    takerBuyShare: tbs,
    takerBuySource,
    fundingBps,
    center4hLow: center4h.low,
    center4hHigh: center4h.high,
    zone4hLow,
    zone4hHigh,
    shock4hRatio,
    causal4hCloseBoundaryMs: closeBoundaryMs,
    latest1hStroke: lastStroke1h
      ? {
          direction: lastStroke1h.direction,
          startTime: lastStroke1h.from.time,
          endTime: lastStroke1h.to.time,
          startPrice: lastStroke1h.from.price,
          endPrice: lastStroke1h.to.price,
          confirmedAt: lastStroke1h.confirmedAt,
        }
      : null,
  };
}

export function evaluateChanMtfC4Position(input: {
  direction: 'LONG' | 'SHORT';
  entryPrice: number;
  currentStop: number;
  entryTimeMs: number;
  closedBarTimeMs: number;
  candles1h: readonly Kline[];
  candles4h: readonly Kline[];
  params?: Partial<ChanMtfC4Params>;
}): ChanMtfC4PositionDecision {
  const params: ChanMtfC4Params = { ...DEFAULT_CHAN_MTF_C4_PARAMS, ...input.params };
  const closeBoundaryMs = input.closedBarTimeMs + 3_600_000;
  const closed4h = input.candles4h
    .filter((b) => b.closed === true && b.time * 1000 + 14_400_000 <= closeBoundaryMs)
    .sort((a, b) => a.time - b.time);
  const closed1h = closedAscending(input.candles1h, input.closedBarTimeMs);
  if (closed4h.length < 30 || closed1h.length < 5) {
    return { action: 'HOLD', nextStop: input.currentStop, stopChanged: false, stopDriver: null, atr4h: null, detail: 'C4 样本不足' };
  }
  const atr4Arr = wilderAtr14(closed4h);
  const atr4h = atr4Arr[atr4Arr.length - 1];
  if (atr4h === undefined || !Number.isFinite(atr4h) || atr4h <= 0) {
    return { action: 'HOLD', nextStop: input.currentStop, stopChanged: false, stopDriver: null, atr4h: null, detail: 'C4 ATR4h 无效' };
  }
  const held1h = closed1h.filter((b) => b.time * 1000 >= input.entryTimeMs - 3_600_000);
  const highestHigh = held1h.reduce((m, b) => Math.max(m, b.high), input.entryPrice);
  const lowestLow = held1h.reduce((m, b) => Math.min(m, b.low), input.entryPrice);
  const cand = input.direction === 'LONG' ? highestHigh - params.trailAtr4h * atr4h : lowestLow + params.trailAtr4h * atr4h;

  let nextStop = input.currentStop;
  let changed = false;
  if (Number.isFinite(cand) && cand > 0) {
    if (input.direction === 'LONG' && cand > input.currentStop) {
      nextStop = cand;
      changed = true;
    } else if (input.direction === 'SHORT' && cand < input.currentStop) {
      nextStop = cand;
      changed = true;
    }
  }
  return {
    action: changed ? 'TIGHTEN_STOP' : 'HOLD',
    nextStop,
    stopChanged: changed,
    stopDriver: changed ? 'TRAIL_4H_3_0' : null,
    atr4h,
    detail: changed ? `C4 4h追踪止损收紧 -> ${nextStop.toFixed(6)}` : 'C4 持仓跟踪中',
  };
}
