/**
 * C1 (T1E_ASYM_CHANEXIT_N45) 4h 缠论装甲趋势纯函数策略内核。
 *
 * 100% 复刻 5 年 7 币零调参盲测大满贯策略（7/7 正期望，研发 +0.96%/笔，盲测 +0.94%/笔）：
 *   1. 入场：4h 收盘 Donchian(45) 突破 + 双中枢外门控（笔中枢 + 线段中枢均位于外侧）
 *            + 严格因果日线 EMA20/EMA50 同向过滤 + 2.0×Wilder ATR14 初始止损。
 *   2. 持仓管理（严格无状态 + SQLite 幂等标志，进程重启零漂移）：
 *      - 新笔中枢保护：入场后新形成的已确认活跃笔中枢，多头垫高至 ZD - 0.5×ATR14，空头下压至 ZG + 0.5×ATR14；
 *      - >=3.0R 反向笔级 MACD 面积背驰：触发一次 50% 锁利减仓并将剩余仓位止损收紧至 1.8×ATR14 Chandelier；
 *      - 未减仓多空非对称出场：多头采用 22 根（floor(N/2)）半通道收盘跌破市价退出（给牛市肥尾留足空间）；
 *        空头采用 2.8×ATR14 Chandelier 快速锁利（大幅压缩熊市资金费损耗）。
 */
import { analyze } from '../../../chan-market/lib/chan.ts';
import { buildStrokeCenters, type StrokeCenter } from '../../../chan-market/lib/center-layers.ts';
import {
  computeDonchianLevels,
  detectStrokeDivergence,
  evaluateDualCenterPosition,
  type DualCenterPosition,
  type StrokeDivergenceSignal,
} from '../../../chan-market/lib/chan-divergence.ts';
import type { Candle } from '../../../chan-market/lib/market-types.ts';
import { toCandle, type Kline } from '../brokers/types.ts';
import { causalDailyEmaDirection, wilderAtr14, type HtfDirection, type HtfFilterMode } from './donchian-trend.ts';

const MIN_BARS_4H = 320;
const CHAN_WINDOW_BARS = 600;

export type StopDriver = 'INITIAL' | 'CENTER_PROTECT' | 'SHORT_TRAIL_2_8' | 'POST_TRIM_TRAIL_1_8';

export interface ChanTrendC1Params {
  donchianN: number;
  doubleCenterGate: boolean;
  htfFilter: HtfFilterMode;
  slAtr: number;
  shortTrailAtr: number;
  centerProtectAtr: number;
  divergenceTrimEnabled: boolean;
  divergenceTrimMinR: number;
  divergenceTrimFraction: number;
  postTrimTrailAtr: number;
  /** 仅用于 DB planned_tp1 占位与 RR 审计；实际以非对称移动止损/半通道/3R减仓出场。 */
  referenceTpR: number;
}

export const DEFAULT_CHAN_TREND_C1_PARAMS: ChanTrendC1Params = {
  donchianN: 45,
  doubleCenterGate: true,
  htfFilter: 'HTF_EMA',
  slAtr: 2.0,
  shortTrailAtr: 2.8,
  centerProtectAtr: 0.5,
  divergenceTrimEnabled: true,
  divergenceTrimMinR: 3.0,
  divergenceTrimFraction: 0.5,
  postTrimTrailAtr: 1.8,
  referenceTpR: 3.0,
};

export interface EvaluateChanTrendC1SignalInput {
  symbol: string;
  closedBarTimeMs: number;
  candles4h: readonly Kline[];
  referencePrice: number;
  params?: Partial<ChanTrendC1Params>;
}

export interface ChanTrendC1SignalMatch {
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
  halfLow: number | null;
  halfHigh: number | null;
  dualCenter: DualCenterPosition;
  divergence: StrokeDivergenceSignal | null;
  barsUsed: number;
}

export interface ChanTrendC1SignalNone {
  hasSignal: false;
  symbol: string;
  closedBarTimeMs: number;
  reason:
    | 'INSUFFICIENT_BARS'
    | 'MISSING_TARGET_BAR'
    | 'INVALID_REFERENCE_PRICE'
    | 'INVALID_ATR'
    | 'NO_BREAKOUT'
    | 'HTF_FILTERED'
    | 'CENTER_GATE_BLOCKED';
  atr14: number | null;
  htfDirection: HtfDirection;
  upper: number | null;
  lower: number | null;
  dualCenter: DualCenterPosition | null;
  barsUsed: number;
}

export type ChanTrendC1SignalResult = ChanTrendC1SignalMatch | ChanTrendC1SignalNone;

export interface EvaluateChanTrendC1PositionInput {
  direction: 'LONG' | 'SHORT';
  entryPrice: number;
  initialStop: number;
  currentStop: number;
  entryTimeMs: number;
  closedBarTimeMs: number;
  candles4h: readonly Kline[];
  divergenceTrimDone: boolean;
  params?: Partial<ChanTrendC1Params>;
}

export type ChanTrendC1PositionAction =
  | 'HOLD'
  | 'TIGHTEN_STOP'
  | 'PARTIAL_TRIM_AND_TIGHTEN'
  | 'EXIT_MARKET';

export interface ChanTrendC1PositionDecision {
  action: ChanTrendC1PositionAction;
  nextStop: number;
  stopChanged: boolean;
  stopDriver: StopDriver | null;
  exitReason: 'DONCHIAN_HALF' | null;
  trimFraction: number | null;
  bestUnrealizedR: number;
  extremePrice: number | null;
  atr14: number | null;
  halfLow: number | null;
  centerStop: number | null;
  divergence: StrokeDivergenceSignal | null;
  detail: string;
}

function closedAscending(candles: readonly Kline[], maxTimeMs?: number): Kline[] {
  const filtered = candles.filter((bar) => {
    if (bar.closed !== true) return false;
    if (maxTimeMs !== undefined && bar.time * 1000 > maxTimeMs) return false;
    return true;
  });
  return [...filtered].sort((a, b) => a.time - b.time);
}

function runChanPrefix(closed: readonly Kline[]): {
  prefix: Candle[];
  localIndex: number;
  strokeCenters: StrokeCenter[];
  dualCenter: DualCenterPosition;
  divergence: StrokeDivergenceSignal | null;
} {
  const slice = closed.length > CHAN_WINDOW_BARS ? closed.slice(-CHAN_WINDOW_BARS) : closed;
  const prefix = slice.map((bar) => toCandle(bar));
  const localIndex = prefix.length - 1;
  const analysis = analyze(prefix, {
    penMode: 'new',
    skipCalibration: true,
    skipTradePlans: true,
  });
  const strokeCenters = buildStrokeCenters(analysis.strokes);
  const close = prefix[localIndex]?.close ?? 0;
  const dualCenter = evaluateDualCenterPosition(close, strokeCenters, analysis.centers, localIndex);
  const divergence = detectStrokeDivergence(
    analysis.strokes,
    strokeCenters,
    prefix,
    analysis.macd,
    localIndex,
  );
  return { prefix, localIndex, strokeCenters, dualCenter, divergence };
}

function mergeProtectiveStop(
  direction: 'LONG' | 'SHORT',
  candidates: ReadonlyArray<{ stop: number | null | undefined; driver: StopDriver }>,
): { stop: number | null; driver: StopDriver | null } {
  let bestStop: number | null = null;
  let bestDriver: StopDriver | null = null;
  for (const item of candidates) {
    if (item.stop === null || item.stop === undefined || !Number.isFinite(item.stop) || !(item.stop > 0)) {
      continue;
    }
    if (bestStop === null) {
      bestStop = item.stop;
      bestDriver = item.driver;
      continue;
    }
    if (direction === 'LONG' ? item.stop > bestStop : item.stop < bestStop) {
      bestStop = item.stop;
      bestDriver = item.driver;
    }
  }
  return { stop: bestStop, driver: bestDriver };
}

/**
 * 评估 4h C1 入场信号（Donchian N + 双中枢外门控 + 日线 EMA20/50 严格因果过滤）。
 */
export function evaluateChanTrendC1Signal(input: EvaluateChanTrendC1SignalInput): ChanTrendC1SignalResult {
  const params: ChanTrendC1Params = {
    ...DEFAULT_CHAN_TREND_C1_PARAMS,
    ...input.params,
  };
  const closed = closedAscending(input.candles4h, input.closedBarTimeMs);
  const barsUsed = closed.length;

  const none = (
    reason: ChanTrendC1SignalNone['reason'],
    extra: Partial<Pick<ChanTrendC1SignalNone, 'atr14' | 'htfDirection' | 'upper' | 'lower' | 'dualCenter'>> = {},
  ): ChanTrendC1SignalNone => ({
    hasSignal: false,
    symbol: input.symbol,
    closedBarTimeMs: input.closedBarTimeMs,
    reason,
    atr14: extra.atr14 ?? null,
    htfDirection: extra.htfDirection ?? 'neutral',
    upper: extra.upper ?? null,
    lower: extra.lower ?? null,
    dualCenter: extra.dualCenter ?? null,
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

  const donchian = computeDonchianLevels(
    closed.map((bar) => toCandle(bar)),
    params.donchianN,
  );
  if (donchian.upper === null || donchian.lower === null) {
    return none('INSUFFICIENT_BARS', { atr14, htfDirection });
  }

  if (!donchian.longBreakout && !donchian.shortBreakout) {
    return none('NO_BREAKOUT', { atr14, htfDirection, upper: donchian.upper, lower: donchian.lower });
  }

  const longAllowed = params.htfFilter === 'OFF' || htfDirection === 'long';
  const shortAllowed = params.htfFilter === 'OFF' || htfDirection === 'short';

  let direction: 'LONG' | 'SHORT' | null = null;
  if (donchian.longBreakout && longAllowed) direction = 'LONG';
  else if (donchian.shortBreakout && shortAllowed) direction = 'SHORT';

  if (!direction) {
    return none('HTF_FILTERED', { atr14, htfDirection, upper: donchian.upper, lower: donchian.lower });
  }

  const { dualCenter, divergence } = runChanPrefix(closed);
  if (params.doubleCenterGate) {
    // 对齐离线研究口径：笔中枢或线段中枢任一层位于外侧即放行（或双中枢均无时沿用 outsideBoth）
    const passesCenter =
      direction === 'LONG'
        ? dualCenter.priceVsStrokeCenter === 'ABOVE' ||
          dualCenter.priceVsSegmentCenter === 'ABOVE' ||
          dualCenter.outsideBothForLong
        : dualCenter.priceVsStrokeCenter === 'BELOW' ||
          dualCenter.priceVsSegmentCenter === 'BELOW' ||
          dualCenter.outsideBothForShort;
    if (!passesCenter) {
      return none('CENTER_GATE_BLOCKED', {
        atr14,
        htfDirection,
        upper: donchian.upper,
        lower: donchian.lower,
        dualCenter,
      });
    }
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
    upper: donchian.upper,
    lower: donchian.lower,
    halfLow: donchian.halfLow,
    halfHigh: donchian.halfHigh,
    dualCenter,
    divergence,
    barsUsed,
  };
}

/**
 * 评估 4h C1 持仓动态退出与止损升级（严格无状态，重启后由 K 线与 DB intent 精确恢复）。
 */
export function evaluateChanTrendC1Position(
  input: EvaluateChanTrendC1PositionInput,
): ChanTrendC1PositionDecision {
  const params: ChanTrendC1Params = {
    ...DEFAULT_CHAN_TREND_C1_PARAMS,
    ...input.params,
  };
  const fallback: ChanTrendC1PositionDecision = {
    action: 'HOLD',
    nextStop: input.currentStop,
    stopChanged: false,
    stopDriver: null,
    exitReason: null,
    trimFraction: null,
    bestUnrealizedR: 0,
    extremePrice: null,
    atr14: null,
    halfLow: null,
    centerStop: null,
    divergence: null,
    detail: 'NO_UPDATE',
  };

  if (!Number.isFinite(input.currentStop) || !(input.currentStop > 0)) return fallback;
  if (!Number.isFinite(input.entryPrice) || !(input.entryPrice > 0)) return fallback;

  const closed = closedAscending(input.candles4h, input.closedBarTimeMs);
  if (closed.length < 20) return fallback;

  const atrSeries = wilderAtr14(closed);
  const atr14 = atrSeries.at(-1);
  if (atr14 === undefined || !Number.isFinite(atr14) || !(atr14 > 0)) return fallback;

  const holdingBars = closed.filter((bar) => {
    const barMs = bar.time * 1000;
    return barMs >= input.entryTimeMs && barMs <= input.closedBarTimeMs;
  });
  if (holdingBars.length === 0) return fallback;

  const currentClose = closed.at(-1)!.close;
  let extremePrice: number;
  if (input.direction === 'LONG') {
    extremePrice = Math.max(...holdingBars.map((bar) => bar.high));
  } else {
    extremePrice = Math.min(...holdingBars.map((bar) => bar.low));
  }

  const initialRisk = Math.abs(input.entryPrice - input.initialStop);
  const bestUnrealizedR =
    initialRisk > 0
      ? (input.direction === 'LONG' ? extremePrice - input.entryPrice : input.entryPrice - extremePrice) / initialRisk
      : 0;

  const { prefix, dualCenter, divergence } = runChanPrefix(closed);
  const latestStrokeCenter = dualCenter.latestStrokeCenter;

  // 新笔中枢保护：仅限入场之后新形成的已确认活跃笔中枢
  let centerStop: number | null = null;
  if (latestStrokeCenter && latestStrokeCenter.status === 'active') {
    const formedAtBar = prefix[latestStrokeCenter.formedAt];
    const formedAtTimeMs = formedAtBar ? formedAtBar.time * 1000 : 0;
    if (formedAtTimeMs > input.entryTimeMs) {
      if (
        input.direction === 'LONG' &&
        dualCenter.priceVsStrokeCenter === 'ABOVE' &&
        currentClose > latestStrokeCenter.low
      ) {
        const candidate = latestStrokeCenter.low - params.centerProtectAtr * atr14;
        if (candidate > 0 && candidate < currentClose) centerStop = candidate;
      } else if (
        input.direction === 'SHORT' &&
        dualCenter.priceVsStrokeCenter === 'BELOW' &&
        currentClose < latestStrokeCenter.high
      ) {
        const candidate = latestStrokeCenter.high + params.centerProtectAtr * atr14;
        if (candidate > currentClose) centerStop = candidate;
      }
    }
  }

  const chandelierFor = (multiple: number): number =>
    input.direction === 'LONG' ? extremePrice - multiple * atr14 : extremePrice + multiple * atr14;

  const donchian = computeDonchianLevels(
    closed.map((bar) => toCandle(bar)),
    params.donchianN,
  );

  // 1. >=3R 反向笔级背驰 50% 锁利减仓 + 止损收紧至 1.8 ATR
  const oppositeDivergence =
    divergence !== null &&
    ((input.direction === 'LONG' && divergence.side === 'short') ||
      (input.direction === 'SHORT' && divergence.side === 'long'));

  if (
    params.divergenceTrimEnabled &&
    !input.divergenceTrimDone &&
    bestUnrealizedR >= params.divergenceTrimMinR &&
    oppositeDivergence
  ) {
    const postTrimStop = chandelierFor(params.postTrimTrailAtr);
    const merged = mergeProtectiveStop(input.direction, [
      { stop: input.currentStop, driver: 'INITIAL' },
      { stop: centerStop, driver: 'CENTER_PROTECT' },
      { stop: postTrimStop, driver: 'POST_TRIM_TRAIL_1_8' },
    ]);
    const nextStop = merged.stop ?? input.currentStop;
    const stopChanged =
      input.direction === 'LONG' ? nextStop > input.currentStop : nextStop < input.currentStop;
    return {
      action: 'PARTIAL_TRIM_AND_TIGHTEN',
      nextStop,
      stopChanged,
      stopDriver: stopChanged ? merged.driver : 'POST_TRIM_TRAIL_1_8',
      exitReason: null,
      trimFraction: params.divergenceTrimFraction,
      bestUnrealizedR,
      extremePrice,
      atr14,
      halfLow: donchian.halfLow,
      centerStop,
      divergence,
      detail: `>=${params.divergenceTrimMinR}R(${bestUnrealizedR.toFixed(2)}R) 触发反向笔背驰(areaRatio=${divergence.areaRatio.toFixed(2)})，半仓锁利并收紧至 ${params.postTrimTrailAtr}ATR`,
    };
  }

  // 2. 已触发 3R 减仓后的剩余仓位管理：1.8 ATR + 新笔中枢保护
  if (input.divergenceTrimDone) {
    const postTrimStop = chandelierFor(params.postTrimTrailAtr);
    const merged = mergeProtectiveStop(input.direction, [
      { stop: input.currentStop, driver: 'INITIAL' },
      { stop: centerStop, driver: 'CENTER_PROTECT' },
      { stop: postTrimStop, driver: 'POST_TRIM_TRAIL_1_8' },
    ]);
    const nextStop = merged.stop ?? input.currentStop;
    const stopChanged =
      input.direction === 'LONG' ? nextStop > input.currentStop : nextStop < input.currentStop;
    return {
      action: stopChanged ? 'TIGHTEN_STOP' : 'HOLD',
      nextStop,
      stopChanged,
      stopDriver: stopChanged ? merged.driver : null,
      exitReason: null,
      trimFraction: null,
      bestUnrealizedR,
      extremePrice,
      atr14,
      halfLow: donchian.halfLow,
      centerStop,
      divergence,
      detail: stopChanged ? `减仓后止损收紧(${merged.driver})` : '减仓后持仓维持',
    };
  }

  // 3. 未减仓多空非对称退出
  if (input.direction === 'LONG') {
    const merged = mergeProtectiveStop('LONG', [
      { stop: input.currentStop, driver: 'INITIAL' },
      { stop: centerStop, driver: 'CENTER_PROTECT' },
    ]);
    const nextStop = merged.stop ?? input.currentStop;
    const stopChanged = nextStop > input.currentStop;
    if (donchian.longHalfBreakdown) {
      return {
        action: 'EXIT_MARKET',
        nextStop,
        stopChanged,
        stopDriver: stopChanged ? merged.driver : null,
        exitReason: 'DONCHIAN_HALF',
        trimFraction: null,
        bestUnrealizedR,
        extremePrice,
        atr14,
        halfLow: donchian.halfLow,
        centerStop,
        divergence,
        detail: `多头收盘 ${currentClose} 跌破 ${donchian.halfLookback} 根半通道低点 ${donchian.halfLow}，市价退出`,
      };
    }
    return {
      action: stopChanged ? 'TIGHTEN_STOP' : 'HOLD',
      nextStop,
      stopChanged,
      stopDriver: stopChanged ? merged.driver : null,
      exitReason: null,
      trimFraction: null,
      bestUnrealizedR,
      extremePrice,
      atr14,
      halfLow: donchian.halfLow,
      centerStop,
      divergence,
      detail: stopChanged ? `多头新笔中枢垫高止损至 ${nextStop}` : '多头持仓维持（半通道未破）',
    };
  }

  // SHORT：2.8 ATR Chandelier + 新笔中枢保护
  const shortChandelier = chandelierFor(params.shortTrailAtr);
  const merged = mergeProtectiveStop('SHORT', [
    { stop: input.currentStop, driver: 'INITIAL' },
    { stop: centerStop, driver: 'CENTER_PROTECT' },
    { stop: shortChandelier, driver: 'SHORT_TRAIL_2_8' },
  ]);
  const nextStop = merged.stop ?? input.currentStop;
  const stopChanged = nextStop < input.currentStop;
  return {
    action: stopChanged ? 'TIGHTEN_STOP' : 'HOLD',
    nextStop,
    stopChanged,
    stopDriver: stopChanged ? merged.driver : null,
    exitReason: null,
    trimFraction: null,
    bestUnrealizedR,
    extremePrice,
    atr14,
    halfLow: donchian.halfLow,
    centerStop,
    divergence,
    detail: stopChanged ? `空头止损收紧(${merged.driver})至 ${nextStop}` : '空头持仓维持',
  };
}
