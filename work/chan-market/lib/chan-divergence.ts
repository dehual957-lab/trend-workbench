import type { Candle, Center, StructureLine } from './market-types.ts';
import type { StrokeCenter } from './center-layers.ts';
import { buildStrokeCenters } from './center-layers.ts';
import { evaluateMarketRegime, type MarketRegime } from './market-regime.ts';

export interface MacdPoint {
  time: number;
  dif: number;
  dea: number;
  hist: number;
}

export interface PenImpulse {
  sameSideAreaBps: number;
  areaDensityBps: number;
  peakHistBps: number;
  endDifBps: number;
  bars: number;
}

export interface StrokeDivergenceOptions {
  areaRatioMax: number;
  peakRatioMax: number;
  allowDoubleExtremeTol: number;
}

export const STROKE_DIVERGENCE_DEFAULTS: StrokeDivergenceOptions = Object.freeze({
  areaRatioMax: 0.78,
  peakRatioMax: 0.85,
  allowDoubleExtremeTol: 0.002,
});

export interface StrokeDivergenceSignal {
  detected: true;
  /** 'long' = bottom divergence (bullish exhaustion of downstroke); 'short' = top divergence (bearish exhaustion of upstroke). */
  side: 'long' | 'short';
  kind: 'trend-stroke-div' | 'range-stroke-div';
  areaRatio: number;
  peakRatio: number;
  extremePrice: number;
  extremeIndex: number;
  extremeTime: number;
  confirmedAt: number;
  confirmedTime: number;
}

export type CenterPosition = 'ABOVE' | 'INSIDE' | 'BELOW' | 'NONE';

export interface DualCenterPosition {
  priceVsStrokeCenter: CenterPosition;
  priceVsSegmentCenter: CenterPosition;
  latestStrokeCenter: StrokeCenter | null;
  latestSegmentCenter: Center | null;
  /** True when close is outside (above) any present stroke/segment center. */
  outsideBothForLong: boolean;
  /** True when close is outside (below) any present stroke/segment center. */
  outsideBothForShort: boolean;
  /** True when close is trapped inside either latest stroke center or latest segment center. */
  insideAnyCenter: boolean;
}

export interface DonchianLevels {
  lookback: number;
  halfLookback: number;
  upper: number | null;
  lower: number | null;
  halfLow: number | null;
  halfHigh: number | null;
  longBreakout: boolean;
  shortBreakout: boolean;
  longHalfBreakdown: boolean;
}

export interface ChanFourLightsSnapshot {
  asOfTime: number | null;
  close: number | null;
  dailyDirection: 'long' | 'short' | 'neutral';
  dualCenter: DualCenterPosition;
  donchian: DonchianLevels;
  divergence: StrokeDivergenceSignal | null;
  regime: MarketRegime;
  /** True when daily direction, dual center gate, and Donchian breakout align. */
  trendWindowSide: 'long' | 'short' | 'none';
  isJunkTime: boolean;
}

/**
 * 价格归一化同向 MACD 笔力度计算（零重绘，仅使用 pen.from.index..min(pen.to.index, prefix.length-1)）。
 */
export function computePenImpulse(
  pen: StructureLine,
  prefix: readonly Candle[],
  macd: readonly MacdPoint[],
): PenImpulse {
  const isUp = pen.direction === 'up';
  let sameSideAreaBps = 0;
  let peakHistBps = 0;
  let count = 0;
  const toIdx = Math.min(pen.to.index, prefix.length - 1);
  for (let i = pen.from.index; i <= toIdx; i += 1) {
    const price = prefix[i]?.close;
    const momentum = macd[i];
    if (!(price !== undefined && price > 0) || !momentum) continue;
    count += 1;
    const directionalHist = isUp ? Math.max(0, momentum.hist) : Math.max(0, -momentum.hist);
    const normalized = (directionalHist / price) * 10_000;
    sameSideAreaBps += normalized;
    if (normalized > peakHistBps) peakHistBps = normalized;
  }
  const endPrice = prefix[pen.to.index]?.close ?? pen.to.price;
  const endDifBps =
    endPrice > 0 && macd[pen.to.index]
      ? (macd[pen.to.index]!.dif / endPrice) * 10_000
      : 0;
  return {
    sameSideAreaBps,
    areaDensityBps: count > 0 ? sameSideAreaBps / count : 0,
    peakHistBps,
    endDifBps,
    bars: count,
  };
}

/**
 * 严格因果笔级 MACD 面积背驰检测（与 5 年 7 币盲测研究完全同口径）。
 * 只比较 confirmedAt <= localIndex 且 to.index <= localIndex 的最近两根同向已确认笔。
 */
export function detectStrokeDivergence(
  strokes: readonly StructureLine[],
  strokeCenters: readonly StrokeCenter[],
  prefix: readonly Candle[],
  macd: readonly MacdPoint[],
  localIndex: number,
  options: StrokeDivergenceOptions = STROKE_DIVERGENCE_DEFAULTS,
): StrokeDivergenceSignal | null {
  if (localIndex < 0 || prefix.length === 0) return null;
  const clampedIndex = Math.min(localIndex, prefix.length - 1);
  const visible = strokes.filter(
    (stroke) => stroke.confirmed === true && stroke.confirmedAt <= clampedIndex && stroke.to.index <= clampedIndex,
  );
  if (visible.length < 3) return null;
  const current = visible.at(-1)!;
  const previous = visible.at(-3)!;
  if (!previous.confirmed || current.direction !== previous.direction) return null;

  const isDown = current.direction === 'down';
  const madeNewExtreme = isDown
    ? current.to.price <= previous.to.price * (1 + options.allowDoubleExtremeTol)
    : current.to.price >= previous.to.price * (1 - options.allowDoubleExtremeTol);
  if (!madeNewExtreme) return null;

  const before = computePenImpulse(previous, prefix, macd);
  const after = computePenImpulse(current, prefix, macd);
  if (before.sameSideAreaBps <= 0.5) return null;

  const areaRatio = after.sameSideAreaBps / before.sameSideAreaBps;
  const peakRatio = before.peakHistBps > 0 ? after.peakHistBps / before.peakHistBps : 1;
  const diverged =
    areaRatio <= options.areaRatioMax ||
    (after.areaDensityBps <= before.areaDensityBps * 0.8 && peakRatio <= options.peakRatioMax);
  if (!diverged) return null;

  const relevantCenters = strokeCenters
    .filter((center) => center.formedAt <= clampedIndex && center.endIndex <= current.to.index)
    .sort((a, b) => a.endIndex - b.endIndex);
  let trendCenters = false;
  if (relevantCenters.length >= 2) {
    const first = relevantCenters.at(-2)!;
    const second = relevantCenters.at(-1)!;
    trendCenters = isDown ? second.high < first.low : second.low > first.high;
  }

  return {
    detected: true,
    side: isDown ? 'long' : 'short',
    kind: trendCenters ? 'trend-stroke-div' : 'range-stroke-div',
    areaRatio,
    peakRatio,
    extremePrice: current.to.price,
    extremeIndex: current.to.index,
    extremeTime: current.to.time,
    confirmedAt: current.confirmedAt,
    confirmedTime: prefix[current.confirmedAt]?.time ?? current.to.time,
  };
}

/**
 * 收集给定前缀内全部历史已确认笔背驰点（供前端 K 线图叠加徽标，零重绘）。
 */
export function collectStrokeDivergences(
  strokes: readonly StructureLine[],
  strokeCenters: readonly StrokeCenter[],
  prefix: readonly Candle[],
  macd: readonly MacdPoint[],
  options: StrokeDivergenceOptions = STROKE_DIVERGENCE_DEFAULTS,
): StrokeDivergenceSignal[] {
  const confirmed = strokes.filter((stroke) => stroke.confirmed === true && stroke.to.index < prefix.length);
  const signals: StrokeDivergenceSignal[] = [];
  const seen = new Set<string>();
  for (let i = 2; i < confirmed.length; i += 1) {
    const candidate = confirmed[i]!;
    const slice = confirmed.slice(0, i + 1);
    const sig = detectStrokeDivergence(slice, strokeCenters, prefix, macd, candidate.confirmedAt, options);
    if (!sig) continue;
    const key = `${sig.side}:${sig.extremeIndex}:${sig.confirmedAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    signals.push(sig);
  }
  return signals;
}

function classifyPriceVsCenter(price: number, center: { low: number; high: number } | null): CenterPosition {
  if (!center || !Number.isFinite(price)) return 'NONE';
  if (price > center.high) return 'ABOVE';
  if (price < center.low) return 'BELOW';
  return 'INSIDE';
}

/**
 * 严格因果双中枢位置门控：判定收盘价位于最新已确认笔中枢与线段中枢的上方、内部或下方。
 * 与离线 C1 (T1E_ASYM_CHANEXIT_N45) 双中枢外门控 100% 同口径：
 *   - 只要存在笔中枢，做多需 close > stk.high，做空需 close < stk.low；
 *   - 只要存在线段中枢，做多需 close > seg.high，做空需 close < seg.low；
 *   - 若某一层尚无已确认中枢（NONE），该层不阻断（但两层都无中枢时仍允许放行）。
 */
export function evaluateDualCenterPosition(
  close: number,
  strokeCenters: readonly StrokeCenter[],
  segmentCenters: readonly Center[],
  localIndex: number,
): DualCenterPosition {
  const visibleStrokeCenters = strokeCenters
    .filter((center) => center.formedAt <= localIndex)
    .sort((a, b) => a.endIndex - b.endIndex || a.sequence - b.sequence);
  const visibleSegmentCenters = segmentCenters
    .filter((center) => center.endIndex <= localIndex)
    .sort((a, b) => a.endIndex - b.endIndex);

  const latestStrokeCenter = visibleStrokeCenters.at(-1) ?? null;
  const latestSegmentCenter = visibleSegmentCenters.at(-1) ?? null;

  const priceVsStrokeCenter = classifyPriceVsCenter(close, latestStrokeCenter);
  const priceVsSegmentCenter = classifyPriceVsCenter(close, latestSegmentCenter);

  const outsideBothForLong =
    (priceVsStrokeCenter === 'ABOVE' || priceVsStrokeCenter === 'NONE') &&
    (priceVsSegmentCenter === 'ABOVE' || priceVsSegmentCenter === 'NONE');
  const outsideBothForShort =
    (priceVsStrokeCenter === 'BELOW' || priceVsStrokeCenter === 'NONE') &&
    (priceVsSegmentCenter === 'BELOW' || priceVsSegmentCenter === 'NONE');
  const insideAnyCenter = priceVsStrokeCenter === 'INSIDE' || priceVsSegmentCenter === 'INSIDE';

  return {
    priceVsStrokeCenter,
    priceVsSegmentCenter,
    latestStrokeCenter,
    latestSegmentCenter,
    outsideBothForLong,
    outsideBothForShort,
    insideAnyCenter,
  };
}

/**
 * 计算因果 Donchian(N) 通道与半通道(Math.floor(N/2))，严格只看 t-1 及之前的已收盘极值。
 */
export function computeDonchianLevels(candles: readonly Candle[], lookback = 45): DonchianLevels {
  const closed = candles.filter((bar) => bar.closed !== false);
  const halfLookback = Math.max(1, Math.floor(lookback / 2));
  const empty: DonchianLevels = {
    lookback,
    halfLookback,
    upper: null,
    lower: null,
    halfLow: null,
    halfHigh: null,
    longBreakout: false,
    shortBreakout: false,
    longHalfBreakdown: false,
  };
  if (closed.length < halfLookback + 1) return empty;
  const t = closed.length - 1;
  const current = closed[t]!;

  let halfLow = Number.POSITIVE_INFINITY;
  let halfHigh = Number.NEGATIVE_INFINITY;
  for (let i = t - halfLookback; i <= t - 1; i += 1) {
    const bar = closed[i]!;
    if (bar.low < halfLow) halfLow = bar.low;
    if (bar.high > halfHigh) halfHigh = bar.high;
  }

  let upper: number | null = null;
  let lower: number | null = null;
  if (closed.length >= lookback + 1) {
    let hi = Number.NEGATIVE_INFINITY;
    let lo = Number.POSITIVE_INFINITY;
    for (let i = t - lookback; i <= t - 1; i += 1) {
      const bar = closed[i]!;
      if (bar.high > hi) hi = bar.high;
      if (bar.low < lo) lo = bar.low;
    }
    upper = hi;
    lower = lo;
  }

  return {
    lookback,
    halfLookback,
    upper,
    lower,
    halfLow,
    halfHigh,
    longBreakout: upper !== null && current.close > upper,
    shortBreakout: lower !== null && current.close < lower,
    longHalfBreakdown: current.close < halfLow,
  };
}

/**
 * 计算前端与实盘通用的四灯场景快照（严格基于已收盘 K 线）。
 */
export function evaluateChanFourLights(input: {
  candles: readonly Candle[];
  strokes: readonly StructureLine[];
  strokeCenters?: readonly StrokeCenter[];
  segmentCenters: readonly Center[];
  macd: readonly MacdPoint[];
  dailyDirection?: 'long' | 'short' | 'neutral';
  donchianN?: number;
}): ChanFourLightsSnapshot {
  const closed = input.candles.filter((bar) => bar.closed !== false);
  const localIndex = closed.length - 1;
  const lastBar = localIndex >= 0 ? closed[localIndex]! : null;
  const strokeCenters = input.strokeCenters ?? buildStrokeCenters(input.strokes);
  const dualCenter =
    lastBar !== null
      ? evaluateDualCenterPosition(lastBar.close, strokeCenters, input.segmentCenters, localIndex)
      : {
          priceVsStrokeCenter: 'NONE' as const,
          priceVsSegmentCenter: 'NONE' as const,
          latestStrokeCenter: null,
          latestSegmentCenter: null,
          outsideBothForLong: false,
          outsideBothForShort: false,
          insideAnyCenter: false,
        };
  const donchian = computeDonchianLevels(closed, input.donchianN ?? 45);
  const divergence =
    lastBar !== null
      ? detectStrokeDivergence(input.strokes, strokeCenters, closed, input.macd, localIndex)
      : null;
  const regime = evaluateMarketRegime(closed, lastBar ? { asOf: lastBar.time } : {});
  const dailyDirection = input.dailyDirection ?? 'neutral';

  let trendWindowSide: 'long' | 'short' | 'none' = 'none';
  if (
    donchian.longBreakout &&
    dualCenter.outsideBothForLong &&
    (dailyDirection === 'long' || dailyDirection === 'neutral')
  ) {
    trendWindowSide = 'long';
  } else if (
    donchian.shortBreakout &&
    dualCenter.outsideBothForShort &&
    (dailyDirection === 'short' || dailyDirection === 'neutral')
  ) {
    trendWindowSide = 'short';
  }

  return {
    asOfTime: lastBar?.time ?? null,
    close: lastBar?.close ?? null,
    dailyDirection,
    dualCenter,
    donchian,
    divergence,
    regime,
    trendWindowSide,
    isJunkTime: dualCenter.insideAnyCenter,
  };
}
