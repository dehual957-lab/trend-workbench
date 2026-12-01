/**
 * F1 (F1_1H_IMPULSE) 1h 动量脉冲漂移纯函数策略内核（严格限定 B/C 类币种轻仓实盘验证）。
 *
 * 24 币实证表现：
 *   - 剥离 D 类均值回归币（0/5 全亏，严格禁用）后，B 类 8/9 正（+0.359%，Sharpe 1.67，BE 26.0 bps/边），
 *     C 类 4/5 正（+0.363%，PF 1.20，BE 26.2 bps/边）；
 *   - 与缠论三核（C1 / P1 / C4）日收益相关性仅 0.05 ~ 0.11，提供极高正交分散度。
 *
 * 规则：
 *   1. 入场：1h 收盘 K 线实体绝对值 |close - open| >= 2.2 × Wilder ATR14(1h)，顺实体方向市价入场；
 *   2. 初始止损：2.0 × ATR14(1h)；
 *   3. 出场：持仓满 16 小时（maxHoldBars = 16）市价纯时间退出（TIME_STOP_16H），不设固定止盈以免截断漂移尾。
 */
import type { Kline } from '../brokers/types.ts';
import { wilderAtr14 } from './donchian-trend.ts';

const MIN_BARS_1H = 60;

export interface ImpulseF1Params {
  bodyAtrMin: number;
  slAtr: number;
  maxHoldHours: number;
  cooldownBars: number;
  referenceTpR: number;
}

export const DEFAULT_IMPULSE_F1_PARAMS: ImpulseF1Params = {
  bodyAtrMin: 2.2,
  slAtr: 2.0,
  maxHoldHours: 16,
  cooldownBars: 2,
  referenceTpR: 2.5,
};

export interface ImpulseF1SignalMatch {
  hasSignal: true;
  symbol: string;
  closedBarTimeMs: number;
  direction: 'LONG' | 'SHORT';
  entryMid: number;
  stopLoss: number;
  tp1: number;
  tp2: null;
  atr1h: number;
  bodyAtrRatio: number;
  maxHoldMs: number;
}

export interface ImpulseF1SignalNone {
  hasSignal: false;
  symbol: string;
  closedBarTimeMs: number;
  reason: 'INSUFFICIENT_BARS' | 'MISSING_TARGET_BAR' | 'INVALID_ATR' | 'NO_IMPULSE';
  bodyAtrRatio: number | null;
}

export type ImpulseF1SignalResult = ImpulseF1SignalMatch | ImpulseF1SignalNone;

export interface ImpulseF1PositionDecision {
  action: 'HOLD' | 'EXIT_MARKET';
  exitReason: 'TIME_STOP_16H' | null;
  heldHours: number;
  detail: string;
}

export function evaluateImpulseF1Signal(input: {
  symbol: string;
  closedBarTimeMs: number;
  candles1h: readonly Kline[];
  referencePrice: number;
  params?: Partial<ImpulseF1Params>;
}): ImpulseF1SignalResult {
  const params: ImpulseF1Params = { ...DEFAULT_IMPULSE_F1_PARAMS, ...input.params };
  const closed = input.candles1h
    .filter((b) => b.closed === true && b.time * 1000 <= input.closedBarTimeMs)
    .sort((a, b) => a.time - b.time);

  if (closed.length < MIN_BARS_1H) {
    return { hasSignal: false, symbol: input.symbol, closedBarTimeMs: input.closedBarTimeMs, reason: 'INSUFFICIENT_BARS', bodyAtrRatio: null };
  }
  const latest = closed[closed.length - 1]!;
  if (latest.time * 1000 !== input.closedBarTimeMs) {
    return { hasSignal: false, symbol: input.symbol, closedBarTimeMs: input.closedBarTimeMs, reason: 'MISSING_TARGET_BAR', bodyAtrRatio: null };
  }
  const atrSeries = wilderAtr14(closed);
  const atr1h = atrSeries[atrSeries.length - 1];
  if (atr1h === undefined || !Number.isFinite(atr1h) || atr1h <= 1e-12) {
    return { hasSignal: false, symbol: input.symbol, closedBarTimeMs: input.closedBarTimeMs, reason: 'INVALID_ATR', bodyAtrRatio: null };
  }
  const body = latest.close - latest.open;
  const ratio = Math.abs(body) / atr1h;
  if (ratio < params.bodyAtrMin) {
    return { hasSignal: false, symbol: input.symbol, closedBarTimeMs: input.closedBarTimeMs, reason: 'NO_IMPULSE', bodyAtrRatio: ratio };
  }
  const direction: 'LONG' | 'SHORT' = body > 0 ? 'LONG' : 'SHORT';
  const ref = input.referencePrice > 0 ? input.referencePrice : latest.close;
  const risk = params.slAtr * atr1h;
  const stopLoss = direction === 'LONG' ? ref - risk : ref + risk;
  const tp1 = direction === 'LONG' ? ref + params.referenceTpR * risk : ref - params.referenceTpR * risk;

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
    bodyAtrRatio: Number(ratio.toFixed(3)),
    maxHoldMs: params.maxHoldHours * 3_600_000,
  };
}

export function evaluateImpulseF1Position(input: {
  entryTimeMs: number;
  nowMs: number;
  maxHoldExitAtMs?: number | null;
  maxHoldHours?: number;
}): ImpulseF1PositionDecision {
  const maxHoldMs = (input.maxHoldHours ?? DEFAULT_IMPULSE_F1_PARAMS.maxHoldHours) * 3_600_000;
  const deadline = input.maxHoldExitAtMs && input.maxHoldExitAtMs > 0 ? input.maxHoldExitAtMs : input.entryTimeMs + maxHoldMs;
  const heldHours = Math.max(0, (input.nowMs - input.entryTimeMs) / 3_600_000);
  if (input.nowMs >= deadline - 60_000) {
    return {
      action: 'EXIT_MARKET',
      exitReason: 'TIME_STOP_16H',
      heldHours: Number(heldHours.toFixed(2)),
      detail: `F1 持仓满 ${heldHours.toFixed(1)}h，触发纯时间退出 (TIME_STOP_16H)`,
    };
  }
  return {
    action: 'HOLD',
    exitReason: null,
    heldHours: Number(heldHours.toFixed(2)),
    detail: `F1 持仓漂移中 (${heldHours.toFixed(1)}h / ${(maxHoldMs / 3_600_000).toFixed(0)}h)`,
  };
}
