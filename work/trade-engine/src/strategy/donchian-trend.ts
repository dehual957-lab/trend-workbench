/**
 * S2_N55_ATR_TRAIL_HTF_EMA (4h) 纯函数策略内核。
 *
 * 严格复刻 5 年 Walk-Forward 胜出策略：
 *   - 零未来函数：所有计算只吃已收盘 K 线，并严格截断至 closedBarTimeMs。
 *   - Wilder ATR14 与 phase2-walkforward-5y.ts 完全同口径。
 *   - 1d EMA20/EMA50 严格因果聚合：仅在某 UTC 自然日凑齐 6 根连续 4h K 线后
 *     才在次日 00:00 UTC 更新日线 EMA，满 50 根日线后输出方向，绝不提前泄漏盘中日线。
 *   - Chandelier 移动止损严格单向有利收紧且无状态（重启可由持仓期 4h K 线极值恢复）。
 */
import type { Kline } from '../brokers/types.ts';

const DAY_MS = 86_400_000;
const FOUR_HOURS_MS = 4 * 3_600_000;
const FOUR_HOURS_SECONDS = 14_400;
const MIN_BARS_4H = 320;
const ATR_PERIOD = 14;

export type HtfFilterMode = 'HTF_EMA' | 'OFF';
export type HtfDirection = 'long' | 'short' | 'neutral';

export interface DonchianTrendParams {
  donchianN: number;
  slAtr: number;
  trailAtr: number;
  htfFilter: HtfFilterMode;
  /** 仅用于 DB planned_tp1 占位与 RR 审计；实际以 TRAILING_ONLY 移动止损出场。 */
  referenceTpR: number;
}

export const DEFAULT_DONCHIAN_TREND_PARAMS: DonchianTrendParams = {
  donchianN: 55,
  slAtr: 2.0,
  trailAtr: 3.0,
  htfFilter: 'HTF_EMA',
  referenceTpR: 3.0,
};

export interface EvaluateDonchianSignalInput {
  symbol: string;
  closedBarTimeMs: number;
  candles4h: readonly Kline[];
  referencePrice: number;
  params?: Partial<DonchianTrendParams>;
}

export interface DonchianSignalMatch {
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
  upper: number;
  lower: number;
  barsUsed: number;
}

export interface DonchianSignalNone {
  hasSignal: false;
  symbol: string;
  closedBarTimeMs: number;
  reason:
    | 'INSUFFICIENT_BARS'
    | 'MISSING_TARGET_BAR'
    | 'INVALID_REFERENCE_PRICE'
    | 'INVALID_ATR'
    | 'NO_BREAKOUT'
    | 'HTF_FILTERED';
  atr14: number | null;
  htfDirection: HtfDirection;
  upper: number | null;
  lower: number | null;
  barsUsed: number;
}

export type DonchianSignalResult = DonchianSignalMatch | DonchianSignalNone;

export interface ChandelierStopInput {
  direction: 'LONG' | 'SHORT';
  currentStop: number;
  candles4h: readonly Kline[];
  entryTimeMs: number;
  closedBarTimeMs: number;
  trailAtr: number;
}

export interface ChandelierStopResult {
  nextStop: number;
  changed: boolean;
  extremePrice: number;
  atr14: number;
}

function closedAscending(candles: readonly Kline[], maxTimeMs?: number): Kline[] {
  const filtered = candles.filter((bar) => {
    if (bar.closed !== true) return false;
    if (maxTimeMs !== undefined && bar.time * 1000 > maxTimeMs) return false;
    return true;
  });
  return [...filtered].sort((a, b) => a.time - b.time);
}

/**
 * 与 phase2-walkforward-5y.ts 同口径的 Wilder ATR14（只吃已收盘 K 线）。
 * 前 14 根（index < 14）返回 NaN；index === 14 为前 14 个 TR 的算术均值，之后按 13/14 衰减。
 */
export function wilderAtr14(candles: readonly Kline[]): number[] {
  const closed = closedAscending(candles);
  const atr14: number[] = Array(closed.length).fill(Number.NaN);
  const decay = (ATR_PERIOD - 1) / ATR_PERIOD;
  let atr = 0;

  for (let index = 1; index < closed.length; index += 1) {
    const previous = closed[index - 1]!;
    const current = closed[index]!;
    const trueRange = Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close),
    );
    if (index <= ATR_PERIOD) {
      atr += trueRange / ATR_PERIOD;
    } else {
      atr = atr * decay + trueRange / ATR_PERIOD;
    }
    if (index >= ATR_PERIOD) {
      atr14[index] = atr;
    }
  }
  return atr14;
}

/**
 * 因果日线 EMA20/EMA50 方向过滤（只吃已收盘 4h K 线）。
 * 仅当一个 UTC 日历日拥有完整连续 6 根 4h K 线（00:00..20:00）且最后一根已收盘后，
 * 才在 bucketMs + 86_400_000 时刻更新 EMA20/EMA50；满 50 根完整日线后输出多空方向。
 */
export function causalDailyEmaDirection(candles4h: readonly Kline[]): HtfDirection[] {
  const closed = closedAscending(candles4h);
  const groups = new Map<number, Kline[]>();
  for (const candle of closed) {
    const bucketMs = Math.floor((candle.time * 1000) / DAY_MS) * DAY_MS;
    const rows = groups.get(bucketMs);
    if (rows) rows.push(candle);
    else groups.set(bucketMs, [candle]);
  }

  const completed: Array<{ availableAtMs: number; close: number }> = [];
  for (const [bucketMs, rows] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
    if (rows.length !== 6) continue;
    if (rows[0]!.time * 1000 !== bucketMs) continue;
    if (rows.some((row, index) => index > 0 && row.time !== rows[index - 1]!.time + FOUR_HOURS_SECONDS)) {
      continue;
    }
    completed.push({
      availableAtMs: bucketMs + DAY_MS,
      close: rows.at(-1)!.close,
    });
  }

  const directions: HtfDirection[] = Array(closed.length).fill('neutral');
  let pointer = 0;
  let dailyCount = 0;
  let ema20: number | null = null;
  let ema50: number | null = null;

  for (let index = 0; index < closed.length; index += 1) {
    const availableAtMs = closed[index]!.time * 1000 + FOUR_HOURS_MS;
    while (pointer < completed.length && completed[pointer]!.availableAtMs <= availableAtMs) {
      const close = completed[pointer]!.close;
      ema20 = ema20 === null ? close : ema20 + (2 / 21) * (close - ema20);
      ema50 = ema50 === null ? close : ema50 + (2 / 51) * (close - ema50);
      dailyCount += 1;
      pointer += 1;
    }
    if (dailyCount >= 50 && ema20 !== null && ema50 !== null) {
      directions[index] = ema20 > ema50 ? 'long' : ema20 < ema50 ? 'short' : 'neutral';
    }
  }

  return directions;
}

export interface DailyEmaDiagnosticSnapshot {
  direction: HtfDirection;
  ema20: number | null;
  ema50: number | null;
  dailyClose: number | null;
  dailyCount: number;
}

/** 因果日线 EMA20/EMA50 诊断快照（与 causalDailyEmaDirection 同口径，仅用于下单日志留痕）。 */
export function causalDailyEmaSnapshot(
  candles4h: readonly Kline[],
  maxTimeMs?: number,
): DailyEmaDiagnosticSnapshot {
  const closed = closedAscending(candles4h, maxTimeMs);
  if (closed.length === 0) {
    return { direction: 'neutral', ema20: null, ema50: null, dailyClose: null, dailyCount: 0 };
  }
  const groups = new Map<number, Kline[]>();
  for (const candle of closed) {
    const bucketMs = Math.floor((candle.time * 1000) / DAY_MS) * DAY_MS;
    const rows = groups.get(bucketMs);
    if (rows) rows.push(candle);
    else groups.set(bucketMs, [candle]);
  }
  const completed: Array<{ availableAtMs: number; close: number }> = [];
  for (const [bucketMs, rows] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
    if (rows.length !== 6) continue;
    if (rows[0]!.time * 1000 !== bucketMs) continue;
    if (rows.some((row, index) => index > 0 && row.time !== rows[index - 1]!.time + FOUR_HOURS_SECONDS)) {
      continue;
    }
    completed.push({
      availableAtMs: bucketMs + DAY_MS,
      close: rows.at(-1)!.close,
    });
  }
  const latestAvailableMs = closed[closed.length - 1]!.time * 1000 + FOUR_HOURS_MS;
  let dailyCount = 0;
  let ema20: number | null = null;
  let ema50: number | null = null;
  let dailyClose: number | null = null;
  for (const day of completed) {
    if (day.availableAtMs > latestAvailableMs) break;
    dailyClose = day.close;
    ema20 = ema20 === null ? day.close : ema20 + (2 / 21) * (day.close - ema20);
    ema50 = ema50 === null ? day.close : ema50 + (2 / 51) * (day.close - ema50);
    dailyCount += 1;
  }
  const direction: HtfDirection =
    dailyCount >= 50 && ema20 !== null && ema50 !== null
      ? ema20 > ema50
        ? 'long'
        : ema20 < ema50
          ? 'short'
          : 'neutral'
      : 'neutral';
  return {
    direction,
    ema20: ema20 === null ? null : Number(ema20.toFixed(6)),
    ema50: ema50 === null ? null : Number(ema50.toFixed(6)),
    dailyClose,
    dailyCount,
  };
}

/** 评估已收盘 4h K 线的 Donchian 突破入场信号（严格因果，无未来函数）。 */
export function evaluateDonchianTrendSignal(input: EvaluateDonchianSignalInput): DonchianSignalResult {
  const params: DonchianTrendParams = {
    ...DEFAULT_DONCHIAN_TREND_PARAMS,
    ...input.params,
  };
  const closed = closedAscending(input.candles4h, input.closedBarTimeMs);
  const barsUsed = closed.length;

  const none = (
    reason: DonchianSignalNone['reason'],
    extra: Partial<Pick<DonchianSignalNone, 'atr14' | 'htfDirection' | 'upper' | 'lower'>> = {},
  ): DonchianSignalNone => ({
    hasSignal: false,
    symbol: input.symbol,
    closedBarTimeMs: input.closedBarTimeMs,
    reason,
    atr14: extra.atr14 ?? null,
    htfDirection: extra.htfDirection ?? 'neutral',
    upper: extra.upper ?? null,
    lower: extra.lower ?? null,
    barsUsed,
  });

  if (!Number.isFinite(input.referencePrice) || !(input.referencePrice > 0)) {
    return none('INVALID_REFERENCE_PRICE');
  }

  const minRequired = Math.max(MIN_BARS_4H, params.donchianN + 1);
  if (barsUsed < minRequired) {
    return none('INSUFFICIENT_BARS');
  }

  const targetBar = closed.at(-1)!;
  if (targetBar.time * 1000 !== input.closedBarTimeMs) {
    return none('MISSING_TARGET_BAR');
  }

  const atrSeries = wilderAtr14(closed);
  const htfSeries = causalDailyEmaDirection(closed);
  const t = closed.length - 1;
  const atr14 = atrSeries[t]!;
  const htfDirection = htfSeries[t] ?? 'neutral';

  if (!Number.isFinite(atr14) || !(atr14 > 0)) {
    return none('INVALID_ATR', { htfDirection });
  }

  let upper = Number.NEGATIVE_INFINITY;
  let lower = Number.POSITIVE_INFINITY;
  for (let i = t - params.donchianN; i <= t - 1; i += 1) {
    const bar = closed[i]!;
    if (bar.high > upper) upper = bar.high;
    if (bar.low < lower) lower = bar.low;
  }

  const longBreakout = targetBar.close > upper;
  const shortBreakout = targetBar.close < lower;

  if (!longBreakout && !shortBreakout) {
    return none('NO_BREAKOUT', { atr14, htfDirection, upper, lower });
  }

  const longAllowed = params.htfFilter === 'OFF' || htfDirection === 'long';
  const shortAllowed = params.htfFilter === 'OFF' || htfDirection === 'short';

  let direction: 'LONG' | 'SHORT' | null = null;
  if (longBreakout && longAllowed) direction = 'LONG';
  else if (shortBreakout && shortAllowed) direction = 'SHORT';

  if (!direction) {
    return none('HTF_FILTERED', { atr14, htfDirection, upper, lower });
  }

  const sign = direction === 'LONG' ? 1 : -1;
  const entryMid = input.referencePrice;
  const stopLoss = entryMid - sign * params.slAtr * atr14;
  const tp1 = entryMid + sign * params.referenceTpR * params.slAtr * atr14;

  return {
    hasSignal: true,
    symbol: input.symbol,
    closedBarTimeMs: input.closedBarTimeMs,
    direction,
    entryMid,
    stopLoss,
    tp1,
    tp2: null,
    atr14,
    htfDirection,
    upper,
    lower,
    barsUsed,
  };
}

/**
 * 无状态 Chandelier 移动止损计算：
 *   - 仅统计 entryTimeMs <= bar.time*1000 <= closedBarTimeMs 的已收盘 4h K 线极值；
 *   - 使用截至 closedBarTimeMs 的 Wilder ATR14；
 *   - 严格单向有利收紧：LONG 只升不降，SHORT 只降不升。
 */
export function computeChandelierStop(input: ChandelierStopInput): ChandelierStopResult | null {
  if (!Number.isFinite(input.currentStop) || !(input.currentStop > 0)) return null;
  if (!Number.isFinite(input.trailAtr) || !(input.trailAtr > 0)) return null;

  const closed = closedAscending(input.candles4h, input.closedBarTimeMs);
  if (closed.length === 0) return null;

  const atrSeries = wilderAtr14(closed);
  const atr14 = atrSeries.at(-1);
  if (atr14 === undefined || !Number.isFinite(atr14) || !(atr14 > 0)) return null;

  const holdingBars = closed.filter((bar) => {
    const barMs = bar.time * 1000;
    return barMs >= input.entryTimeMs && barMs <= input.closedBarTimeMs;
  });
  if (holdingBars.length === 0) return null;

  if (input.direction === 'LONG') {
    let highestHigh = Number.NEGATIVE_INFINITY;
    for (const bar of holdingBars) {
      if (bar.high > highestHigh) highestHigh = bar.high;
    }
    const candidate = highestHigh - input.trailAtr * atr14;
    const nextStop = Math.max(input.currentStop, candidate);
    return {
      nextStop,
      changed: nextStop > input.currentStop,
      extremePrice: highestHigh,
      atr14,
    };
  }

  let lowestLow = Number.POSITIVE_INFINITY;
  for (const bar of holdingBars) {
    if (bar.low < lowestLow) lowestLow = bar.low;
  }
  const candidate = lowestLow + input.trailAtr * atr14;
  const nextStop = Math.min(input.currentStop, candidate);
  return {
    nextStop,
    changed: nextStop < input.currentStop,
    extremePrice: lowestLow,
    atr14,
  };
}
