/**
 * Causal Chan feature worker.
 *
 * Every feature is recomputed from the exact rolling prefix ending at that
 * primary bar. Chunked workers may receive extra history and precomputed,
 * fully causal indicator slices, but each analysis/regime call still sees only
 * the rolling prefix defined by the feature contract.
 */
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { analyze } from '../../lib/chan.ts';
import { buildStrokeCenters } from '../../lib/center-layers.ts';
import type { StrokeCenter } from '../../lib/center-layers.ts';
import { evaluateMarketRegime } from '../../lib/market-regime.ts';
import { weightedBreakoutLine } from '../../lib/breakout-vwap.ts';
import type { Candle, Center, StructureLine } from '../../lib/market-types.ts';
import { computeIndicatorSeries, intervalToSeconds } from './common.ts';
import type {
  IndicatorSeries,
  ResearchInterval,
  RichCandle,
} from './common.ts';
import type {
  BarChanFeature,
  CenterPosition,
  ChanRegimeStateV2,
  Direction3,
} from './feature-types.ts';

export interface FeatureRangeTask {
  candles: RichCandle[];
  /** Global candle index represented by candles[0]. */
  candlePrefixStart: number;
  /** First and last global feature indices to emit. */
  featureStart: number;
  featureEnd: number;
  stride: number;
  windowSize: number;
  interval: ResearchInterval;
  /** Indicator arrays aligned one-to-one with candles. */
  indicators: IndicatorSeries;
  /** Complete higher-timeframe source, aligned with highIndicators. */
  highCandles: RichCandle[];
  highIndicators: IndicatorSeries;
}

interface WorkerSuccess {
  ok: true;
  features: BarChanFeature[];
}

interface WorkerFailure {
  ok: false;
  message: string;
  stack?: string;
}

export interface PenImpulse {
  sameSideAreaBps: number;
  areaDensityBps: number;
  peakHistBps: number;
  endDifBps: number;
  bars: number;
}

export interface StrokeDivergenceSignal {
  detected: true;
  side: 'long' | 'short';
  kind: 'trend-stroke-div' | 'range-stroke-div';
  areaRatio: number;
  peakRatio: number;
  extremePrice: number;
  confirmedAt: number;
}

interface StrokeDivergenceOptions {
  areaRatioMax: number;
  peakRatioMax: number;
  allowDoubleExtremeTol: number;
}

interface SegmentDivergenceSignal {
  side: 'long' | 'short';
  kind: 'trend' | 'range';
  confirmedAt: number;
}

interface LeaveRetestState {
  side: Direction3;
  extreme: number | null;
  maxVolRatio: number | null;
  isFirstRetestPen: boolean;
  retestWorstClose: number | null;
  breakoutVwap: number | null;
  aboveBreakoutVwap: boolean | null;
}

interface HigherBiasSnapshot {
  segDir: Direction3;
  stkDir: Direction3;
  emaDir: Direction3;
  robustScore: number;
  robustBias: Direction3;
}

const DIVERGENCE_DEFAULTS: StrokeDivergenceOptions = Object.freeze({
  areaRatioMax: 0.8,
  peakRatioMax: 0.85,
  allowDoubleExtremeTol: 0.0015,
});
const TWO_BUY_LOOKBACK_BARS = 80;
const FRESH_TURN_MAX_LAG = 2;
const ACTIVE_EXHAUSTION_LAG = 3;

function directionFromLine(line: StructureLine | undefined): Direction3 {
  return line?.direction === 'up'
    ? 'long'
    : line?.direction === 'down'
      ? 'short'
      : 'neutral';
}

function signedDirection(value: number): Direction3 {
  return value > 0 ? 'long' : value < 0 ? 'short' : 'neutral';
}

function centerPosition(center: Center | StrokeCenter | undefined, price: number): CenterPosition {
  if (!center) return 'NONE';
  return price > center.high ? 'ABOVE' : price < center.low ? 'BELOW' : 'INSIDE';
}

function isInside(center: Center | StrokeCenter | undefined, price: number): boolean {
  return !!center && price >= center.low && price <= center.high;
}

function latestConfirmed<T extends StructureLine>(lines: readonly T[], localIndex: number): T | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.confirmed === true && line.confirmedAt <= localIndex) return line;
  }
  return undefined;
}

function latestVisibleStroke(strokes: readonly StructureLine[], localIndex: number): StructureLine | undefined {
  for (let i = strokes.length - 1; i >= 0; i--) {
    if (strokes[i].confirmedAt <= localIndex) return strokes[i];
  }
  return undefined;
}

export function computePenImpulse(
  pen: StructureLine,
  prefix: readonly Candle[],
  macd: readonly { time: number; dif: number; dea: number; hist: number }[],
): PenImpulse {
  const isUp = pen.direction === 'up';
  let sameSideAreaBps = 0;
  let peakHistBps = 0;
  let count = 0;
  const toIdx = Math.min(pen.to.index, prefix.length - 1);
  for (let i = pen.from.index; i <= toIdx; i++) {
    const price = prefix[i]?.close;
    const momentum = macd[i];
    if (!(price > 0) || !momentum) continue;
    count++;
    const directionalHist = isUp ? Math.max(0, momentum.hist) : Math.max(0, -momentum.hist);
    const normalized = (directionalHist / price) * 10_000;
    sameSideAreaBps += normalized;
    if (normalized > peakHistBps) peakHistBps = normalized;
  }
  const endPrice = prefix[pen.to.index]?.close ?? pen.to.price;
  const endDifBps =
    endPrice > 0 && macd[pen.to.index]
      ? (macd[pen.to.index].dif / endPrice) * 10_000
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
 * Compares the latest causally-visible pen with the preceding same-direction
 * pen. Areas and peaks use same-side normalized MACD histograms only.
 */
export function detectStrokeDivergence(
  strokes: readonly StructureLine[],
  strokeCenters: readonly StrokeCenter[],
  prefix: readonly Candle[],
  macd: readonly { time: number; dif: number; dea: number; hist: number }[],
  localIndex: number,
  options: StrokeDivergenceOptions = DIVERGENCE_DEFAULTS,
): StrokeDivergenceSignal | null {
  const visible = strokes.filter(
    (stroke) => stroke.confirmedAt <= localIndex && stroke.to.index <= localIndex,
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
  const peakRatio =
    before.peakHistBps > 0 ? after.peakHistBps / before.peakHistBps : 1;
  const diverged =
    areaRatio <= options.areaRatioMax ||
    (after.areaDensityBps <= before.areaDensityBps * 0.8 &&
      peakRatio <= options.peakRatioMax);
  if (!diverged) return null;

  const relevantCenters = strokeCenters
    .filter(
      (center) =>
        center.formedAt <= localIndex && center.endIndex <= current.to.index,
    )
    .sort((a, b) => a.endIndex - b.endIndex);
  let trendCenters = false;
  if (relevantCenters.length >= 2) {
    const first = relevantCenters.at(-2)!;
    const second = relevantCenters.at(-1)!;
    trendCenters = isDown
      ? second.high < first.low
      : second.low > first.high;
  }

  return {
    detected: true,
    side: isDown ? 'long' : 'short',
    kind: trendCenters ? 'trend-stroke-div' : 'range-stroke-div',
    areaRatio,
    peakRatio,
    extremePrice: current.to.price,
    confirmedAt: current.confirmedAt,
  };
}

function macdArea(
  line: StructureLine,
  macd: readonly { time: number; dif: number; dea: number; hist: number }[],
): number {
  let area = 0;
  const end = Math.min(line.to.index, macd.length - 1);
  for (let i = line.from.index; i <= end; i++) {
    if (macd[i]) area += Math.abs(macd[i].hist);
  }
  return area;
}

function detectSegmentDivergence(
  segments: readonly StructureLine[],
  segmentCenters: readonly Center[],
  macd: readonly { time: number; dif: number; dea: number; hist: number }[],
  localIndex: number,
): SegmentDivergenceSignal | null {
  const visible = segments.filter(
    (segment) =>
      segment.confirmed === true &&
      segment.confirmedAt <= localIndex &&
      segment.to.index <= localIndex,
  );
  let latest: SegmentDivergenceSignal | null = null;
  for (let i = 2; i < visible.length; i++) {
    const previous = visible[i - 2];
    const current = visible[i];
    if (
      previous.direction !== current.direction ||
      current.to.index > localIndex
    ) {
      continue;
    }
    const madeNewExtreme =
      current.direction === 'down'
        ? current.to.price < previous.to.price
        : current.to.price > previous.to.price;
    if (!madeNewExtreme) continue;

    const before = macdArea(previous, macd);
    const after = macdArea(current, macd);
    if (before <= 0 || after >= before * 0.85) continue;

    const relevantCenters = segmentCenters.filter(
      (center) =>
        center.startIndex >= previous.from.index &&
        center.endIndex <= current.to.index,
    );
    const trending =
      relevantCenters.length >= 2 &&
      relevantCenters.slice(1).every((center, index) =>
        current.direction === 'up'
          ? center.low > relevantCenters[index].high
          : center.high < relevantCenters[index].low,
      );
    latest = {
      side: current.direction === 'down' ? 'long' : 'short',
      kind: trending ? 'trend' : 'range',
      confirmedAt: current.confirmedAt,
    };
  }
  return latest;
}

function averageVolumeRatio(
  prefix: readonly Candle[],
  rangeStart: number,
  rangeEnd: number,
  prefixGlobalStart: number,
  indicators: IndicatorSeries,
  indicatorStartGlobal: number,
): number | null {
  const end = Math.min(rangeEnd, prefix.length - 1);
  let sum = 0;
  let count = 0;
  for (let i = Math.max(0, rangeStart); i <= end; i++) {
    const indicatorIndex = prefixGlobalStart + i - indicatorStartGlobal;
    const ratio = indicators.volRatio[indicatorIndex];
    if (ratio !== null && Number.isFinite(ratio)) {
      sum += ratio;
      count++;
    }
  }
  return count > 0 ? sum / count : null;
}

function maxVolumeRatio(
  prefixGlobalStart: number,
  rangeStart: number,
  rangeEnd: number,
  indicators: IndicatorSeries,
  indicatorStartGlobal: number,
): number | null {
  let maximum: number | null = null;
  for (let i = rangeStart; i <= rangeEnd; i++) {
    const ratio = indicators.volRatio[i + prefixGlobalStart - indicatorStartGlobal];
    if (
      ratio !== null &&
      Number.isFinite(ratio) &&
      (maximum === null || ratio > maximum)
    ) {
      maximum = ratio;
    }
  }
  return maximum;
}

function strokeCenterTracking(
  strokes: readonly StructureLine[],
  center: StrokeCenter | undefined,
  prefix: RichCandle[],
  prefixGlobalStart: number,
  indicators: IndicatorSeries,
  indicatorStartGlobal: number,
  atr14: number,
  localIndex: number,
  devStroke: StructureLine | undefined,
): LeaveRetestState {
  if (!center) {
    return {
      side: 'neutral',
      extreme: null,
      maxVolRatio: null,
      isFirstRetestPen: false,
      retestWorstClose: null,
      breakoutVwap: null,
      aboveBreakoutVwap: null,
    };
  }

  const visible = strokes.filter(
    (stroke) => stroke.confirmedAt <= localIndex && stroke.to.index <= localIndex,
  );
  let leaveIndex = -1;
  for (let i = 0; i < visible.length; i++) {
    const stroke = visible[i];
    if (
      stroke.from.index < center.formationEndIndex ||
      stroke.confirmedAt > localIndex
    ) {
      continue;
    }
    // The latest pen may still be the developing pen, but its endpoint is a
    // completed fractal already known at localIndex. That is the causal leave
    // pen exposed by the engine; waiting for `confirmed === true` would absorb
    // the departure into the next center revision.
    const isLongLeave =
      stroke.direction === 'up' &&
      stroke.from.price <= center.high &&
      stroke.to.price >= center.high + 0.5 * Math.max(atr14, 0);
    const isShortLeave =
      stroke.direction === 'down' &&
      stroke.from.price >= center.low &&
      stroke.to.price <= center.low - 0.5 * Math.max(atr14, 0);
    if (isLongLeave || isShortLeave) {
      leaveIndex = i;
    }
  }
  if (leaveIndex < 0) {
    return {
      side: 'neutral',
      extreme: null,
      maxVolRatio: null,
      isFirstRetestPen: false,
      retestWorstClose: null,
      breakoutVwap: null,
      aboveBreakoutVwap: null,
    };
  }

  const leave = visible[leaveIndex];
  const side: Direction3 = leave.direction === 'up' ? 'long' : 'short';
  const retest = visible[leaveIndex + 1];
  const retestIsFirst =
    !!retest &&
    !!devStroke &&
    retest.from.index === devStroke.from.index &&
    retest.to.index === devStroke.to.index &&
    retest.direction === devStroke.direction &&
    devStroke.confirmedAt <= localIndex;
  let retestWorstClose: number | null = null;
  if (retest) {
    const end = retestIsFirst ? localIndex : Math.min(retest.to.index, localIndex);
    for (let i = Math.max(0, retest.from.index); i <= end; i++) {
      const close = prefix[i]?.close;
      if (!(close > 0)) continue;
      retestWorstClose =
        retestWorstClose === null
          ? close
          : side === 'long'
            ? Math.min(retestWorstClose, close)
            : Math.max(retestWorstClose, close);
    }
  }

  let breakoutIndex = -1;
  const scanStart = Math.max(0, leave.from.index);
  for (let i = scanStart; i <= localIndex; i++) {
    if (
      (side === 'long' && prefix[i].close > center.high) ||
      (side === 'short' && prefix[i].close < center.low)
    ) {
      breakoutIndex = i;
      break;
    }
  }

  let vwap: number | null = null;
  if (breakoutIndex >= 0) {
    const boundary = side === 'long' ? center.high : center.low;
    const crossing = {
      direction: side === 'long' ? ('up' as const) : ('down' as const),
      level: 'stroke' as const,
      boundary,
      parentClose: prefix[Math.max(0, breakoutIndex - 1)]?.close ?? boundary,
      start: prefix[breakoutIndex].time,
      end: prefix[localIndex].time,
    };
    const line = weightedBreakoutLine(
      prefix,
      breakoutIndex,
      localIndex + 1,
      crossing,
    );
    if (line.status === 'ready') vwap = line.points.at(-1)?.value ?? null;
  }

  return {
    side,
    extreme: leave.to.price,
    maxVolRatio: maxVolumeRatio(
      prefixGlobalStart,
      leave.from.index,
      leave.to.index,
      indicators,
      indicatorStartGlobal,
    ),
    isFirstRetestPen: retestIsFirst,
    retestWorstClose,
    breakoutVwap: vwap,
    aboveBreakoutVwap: vwap === null ? null : prefix[localIndex].close >= vwap,
  };
}

function detectTwoBuy(
  strokes: readonly StructureLine[],
  centers: readonly StrokeCenter[],
  prefix: readonly Candle[],
  macd: readonly { time: number; dif: number; dea: number; hist: number }[],
  indicators: IndicatorSeries,
  prefixGlobalStart: number,
  indicatorStartGlobal: number,
  localIndex: number,
): {
  side: Direction3;
  firstExtreme: number | null;
  secondExtreme: number | null;
  retestVolRatio: number | null;
} {
  const empty = {
    side: 'neutral' as const,
    firstExtreme: null,
    secondExtreme: null,
    retestVolRatio: null,
  };
  const visible = strokes.filter(
    (stroke) => stroke.confirmedAt <= localIndex && stroke.to.index <= localIndex,
  );
  if (visible.length < 3) return empty;

  const firstLeg = visible.at(-3)!;
  const rebound = visible.at(-2)!;
  const secondRetest = visible.at(-1)!;
  const isLongPattern =
    firstLeg.direction === 'down' &&
    rebound.direction === 'up' &&
    secondRetest.direction === 'down';
  const isShortPattern =
    firstLeg.direction === 'up' &&
    rebound.direction === 'down' &&
    secondRetest.direction === 'up';
  if (!isLongPattern && !isShortPattern) return empty;
  if (
    localIndex - secondRetest.confirmedAt > FRESH_TURN_MAX_LAG ||
    localIndex - firstLeg.to.index > TWO_BUY_LOOKBACK_BARS
  ) {
    return empty;
  }

  const historical = visible.slice(0, visible.length - 2);
  const divergence = detectStrokeDivergence(
    historical,
    centers,
    prefix,
    macd,
    firstLeg.confirmedAt,
  );
  if (!divergence) return empty;

  const didNotBreak =
    isLongPattern
      ? secondRetest.to.price > firstLeg.to.price
      : secondRetest.to.price < firstLeg.to.price;
  if (!didNotBreak || divergence.side !== (isLongPattern ? 'long' : 'short')) {
    return empty;
  }

  return {
    side: isLongPattern ? 'long' : 'short',
    firstExtreme: firstLeg.to.price,
    secondExtreme: secondRetest.to.price,
    retestVolRatio: averageVolumeRatio(
      prefix,
      secondRetest.from.index,
      localIndex,
      prefixGlobalStart,
      indicators,
      indicatorStartGlobal,
    ),
  };
}

function higherIntervalFor(interval: ResearchInterval): ResearchInterval {
  if (interval === '15m') return '1h';
  if (interval === '1h') return '4h';
  if (interval === '4h') return '1d';
  throw new Error(`Unsupported primary interval for causal higher context: ${interval}`);
}

function emptyHigherBias(): HigherBiasSnapshot {
  return {
    segDir: 'neutral',
    stkDir: 'neutral',
    emaDir: 'neutral',
    robustScore: 0,
    robustBias: 'neutral',
  };
}

class HigherBiasCache {
  private lastAllowedIndex = -1;
  private snapshot = emptyHigherBias();
  private readonly higherSeconds: number;
  private readonly candles: readonly RichCandle[];
  private readonly indicators: IndicatorSeries;
  private readonly windowSize: number;

  constructor(
    candles: readonly RichCandle[],
    indicators: IndicatorSeries,
    interval: ResearchInterval,
    windowSize: number,
  ) {
    this.candles = candles;
    this.indicators = indicators;
    this.higherSeconds = intervalToSeconds(interval);
    this.windowSize = windowSize;
  }

  get(asOf: number): HigherBiasSnapshot {
    let low = 0;
    let high = this.candles.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.candles[middle].time + this.higherSeconds <= asOf) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    const allowedIndex = low - 1;
    if (allowedIndex === this.lastAllowedIndex) return this.snapshot;
    this.lastAllowedIndex = allowedIndex;
    if (allowedIndex < 0) {
      this.snapshot = emptyHigherBias();
      return this.snapshot;
    }

    const visibleStart = Math.max(0, allowedIndex - this.windowSize + 1);
    const visible = this.candles.slice(visibleStart, allowedIndex + 1);
    const localIndex = visible.length - 1;
    const analysis = analyze(visible, {
      penMode: 'new',
      skipCalibration: true,
      skipTradePlans: true,
    });
    const centers = buildStrokeCenters(analysis.strokes).filter(
      (center) => center.formedAt <= localIndex,
    );
    const strokeCenter = centers.at(-1);
    const close = visible[visible.length - 1].close;
    const centerFactor = strokeCenter
      ? close > strokeCenter.high
        ? 1
        : close < strokeCenter.low
          ? -1
          : 0
      : 0;
    const latestStroke = latestConfirmed(analysis.strokes, localIndex);
    const strokeFactor =
      latestStroke?.direction === 'up'
        ? 1
        : latestStroke?.direction === 'down'
          ? -1
          : 0;
    const ema20 = this.indicators.ema20[allowedIndex];
    const ema50 = this.indicators.ema50[allowedIndex];
    const emaFactor =
      ema20 !== null && ema50 !== null
        ? ema20 > ema50
          ? 1
          : ema20 < ema50
            ? -1
            : 0
        : 0;
    const score = centerFactor + strokeFactor + emaFactor;
    const latestSegment = latestConfirmed(analysis.segments, localIndex);
    this.snapshot = {
      segDir: directionFromLine(latestSegment),
      stkDir: directionFromLine(latestStroke),
      emaDir: signedDirection(emaFactor),
      robustScore: score,
      robustBias: signedDirection(score),
    };
    return this.snapshot;
  }
}

/**
 * Exact causal 5-state router from blueprint section 3.2.
 */
export function classifyChanRegimeV2(input: {
  adx14: number | null;
  adxSlope3: number | null;
  diDir: Direction3;
  volPct: number | null;
  bbwPct: number | null;
  shockRatio: number;
  centerTopology: 'OUTSIDE_HOLD' | 'RETESTING_EDGE' | 'INSIDE_BOX';
  outsideSide: Direction3;
  centerWidthAtr: number;
  higherBias: Direction3;
  hasActiveExhaustion: boolean;
}): {
  state: ChanRegimeStateV2;
  allowedDirection: 'long' | 'short' | 'both' | 'none';
  positionScale: number;
} {
  const adx = input.adx14 ?? 18;
  const slope = input.adxSlope3 ?? 0;
  const volPercentile = input.volPct ?? 50;
  const bbwPercentile = input.bbwPct ?? 50;

  const isClimax =
    input.shockRatio >= 3.2 ||
    (volPercentile >= 96 &&
      (slope < -1.5 || input.hasActiveExhaustion));
  if (isClimax) {
    return {
      state: 'R5_CLIMAX_SHOCK',
      allowedDirection: 'none',
      positionScale: 0,
    };
  }

  if (
    input.centerTopology === 'RETESTING_EDGE' &&
    input.outsideSide !== 'neutral' &&
    (input.higherBias === input.outsideSide ||
      input.higherBias === 'neutral')
  ) {
    return {
      state: 'R4_STRUCTURAL_PULLBACK',
      allowedDirection: input.outsideSide,
      positionScale: input.higherBias === input.outsideSide ? 1 : 0.7,
    };
  }

  const trendStrengthOk = adx >= 24 || (adx >= 19 && slope >= 1.5);
  const opposite = input.outsideSide === 'long' ? 'short' : 'long';
  if (
    input.centerTopology === 'OUTSIDE_HOLD' &&
    input.outsideSide !== 'neutral' &&
    input.diDir === input.outsideSide &&
    input.higherBias !== opposite &&
    trendStrengthOk &&
    !input.hasActiveExhaustion
  ) {
    return {
      state: 'R1_IMPULSE_TREND',
      allowedDirection: input.outsideSide,
      positionScale: volPercentile >= 90 ? 0.8 : 1,
    };
  }

  if (
    input.centerTopology === 'INSIDE_BOX' &&
    adx < 22 &&
    (volPercentile <= 30 ||
      bbwPercentile <= 25 ||
      input.centerWidthAtr < 2.2)
  ) {
    return {
      state: 'R2_SQUEEZE_COMPRESSION',
      allowedDirection:
        input.higherBias === 'neutral' ? 'both' : input.higherBias,
      positionScale: 0.8,
    };
  }

  return {
    state: 'R3_WIDE_CHOP',
    allowedDirection:
      input.higherBias === 'long'
        ? 'long'
        : input.higherBias === 'short'
          ? 'short'
          : 'both',
    positionScale: 0.6,
  };
}

export function sliceIndicatorSeries(
  indicators: IndicatorSeries,
  start: number,
  endExclusive: number,
): IndicatorSeries {
  const slice = <T>(values: readonly T[]): T[] => values.slice(start, endExclusive);
  return {
    atr14: slice(indicators.atr14),
    atrPct: slice(indicators.atrPct),
    adx14: slice(indicators.adx14),
    plusDI: slice(indicators.plusDI),
    minusDI: slice(indicators.minusDI),
    adxSlope3: slice(indicators.adxSlope3),
    ema20: slice(indicators.ema20),
    ema50: slice(indicators.ema50),
    volMa20: slice(indicators.volMa20),
    volRatio: slice(indicators.volRatio),
    bbw20: slice(indicators.bbw20),
    volPct252: slice(indicators.volPct252),
    bbwPct100: slice(indicators.bbwPct100),
    shockRatio: slice(indicators.shockRatio),
    takerBuyShare: slice(indicators.takerBuyShare),
    takerBuyShareMa5: slice(indicators.takerBuyShareMa5),
  };
}

function topologyAt(
  segmentCenter: Center | undefined,
  strokeCenter: StrokeCenter | undefined,
  close: number,
  atr14: number,
  leave: LeaveRetestState,
  latestStrokeDir: Direction3,
  segmentDir: Direction3,
): {
  centerTopology: 'OUTSIDE_HOLD' | 'RETESTING_EDGE' | 'INSIDE_BOX';
  outsideSide: Direction3;
  centerWidthAtr: number;
} {
  const workingCenter = strokeCenter ?? segmentCenter;
  const centerWidthAtr =
    workingCenter && atr14 > 0
      ? (workingCenter.high - workingCenter.low) / atr14
      : 999;
  if (!workingCenter) {
    return {
      centerTopology: 'INSIDE_BOX',
      outsideSide: 'neutral',
      centerWidthAtr,
    };
  }

  if (
    leave.side !== 'neutral' &&
    leave.isFirstRetestPen &&
    leave.retestWorstClose !== null
  ) {
    const middle = (workingCenter.low + workingCenter.high) / 2;
    const edgeTolerance = 0.35 * Math.max(0, atr14);
    const outsideBand = 0.6 * Math.max(0, atr14);
    if (
      leave.side === 'long' &&
      close >= workingCenter.high - edgeTolerance &&
      close <= workingCenter.high + outsideBand &&
      leave.retestWorstClose >= middle
    ) {
      return {
        centerTopology: 'RETESTING_EDGE',
        outsideSide: 'long',
        centerWidthAtr,
      };
    }
    if (
      leave.side === 'short' &&
      close <= workingCenter.low + edgeTolerance &&
      close >= workingCenter.low - outsideBand &&
      leave.retestWorstClose <= middle
    ) {
      return {
        centerTopology: 'RETESTING_EDGE',
        outsideSide: 'short',
        centerWidthAtr,
      };
    }
  }

  if (
    isInside(strokeCenter, close) ||
    isInside(segmentCenter, close) ||
    (close >= workingCenter.low && close <= workingCenter.high)
  ) {
    return {
      centerTopology: 'INSIDE_BOX',
      outsideSide: 'neutral',
      centerWidthAtr,
    };
  }

  const outsideSide: Direction3 =
    close > workingCenter.high
      ? 'long'
      : close < workingCenter.low
        ? 'short'
        : 'neutral';
  const directionConfirmed =
    outsideSide !== 'neutral' &&
    (latestStrokeDir === outsideSide || segmentDir === outsideSide);
  return {
    centerTopology: directionConfirmed ? 'OUTSIDE_HOLD' : 'INSIDE_BOX',
    outsideSide,
    centerWidthAtr,
  };
}

function assertFiniteOrNull(value: number | null, name: string): void {
  if (value !== null && !Number.isFinite(value)) {
    throw new Error(`Non-finite feature value: ${name}=${String(value)}`);
  }
}

/**
 * Computes one worker range. Precomputed indicators are aligned with the
 * supplied candle slice; all structural calls still use the exact rolling
 * window for the current global feature index.
 */
export function computeFeatureRange(task: FeatureRangeTask): BarChanFeature[] {
  if (
    !Number.isInteger(task.featureStart) ||
    !Number.isInteger(task.featureEnd) ||
    task.featureEnd < task.featureStart ||
    task.stride < 1 ||
    task.windowSize < 60
  ) {
    throw new Error('Invalid feature range task');
  }
  const higherInterval = higherIntervalFor(task.interval);
  const higherBiasCache = new HigherBiasCache(
    task.highCandles,
    task.highIndicators,
    higherInterval,
    task.windowSize,
  );
  const features: BarChanFeature[] = [];

  for (
    let globalIndex = task.featureStart;
    globalIndex <= task.featureEnd;
    globalIndex += task.stride
  ) {
    const localEnd = globalIndex - task.candlePrefixStart;
    if (localEnd < 0 || localEnd >= task.candles.length) {
      throw new Error(
        `Feature index ${globalIndex} is outside worker candle range`,
      );
    }
    const localStart = Math.max(0, localEnd - task.windowSize + 1);
    const prefix = task.candles.slice(localStart, localEnd + 1);
    const prefixGlobalStart = task.candlePrefixStart + localStart;
    const localIndex = prefix.length - 1;
    const currentBar = prefix[localIndex];
    const primarySeconds = intervalToSeconds(task.interval);
    const asOf = currentBar.time + primarySeconds;

    const analysis = analyze(prefix, {
      penMode: 'new',
      skipCalibration: true,
      skipTradePlans: true,
    });
    const strokeCenters = buildStrokeCenters(analysis.strokes);
    const strokeCenter = strokeCenters
      .filter((center) => center.formedAt <= localIndex)
      .at(-1);
    const segmentCenter = analysis.centers.at(-1);
    const marketRegime = evaluateMarketRegime(prefix, { asOf });

    const indicatorLocalIndex =
      globalIndex - task.candlePrefixStart;
    const atr14 = task.indicators.atr14[indicatorLocalIndex];
    const atrPct = task.indicators.atrPct[indicatorLocalIndex];
    const adx14 = task.indicators.adx14[indicatorLocalIndex];
    const adxSlope3 = task.indicators.adxSlope3[indicatorLocalIndex];
    const plusDI = task.indicators.plusDI[indicatorLocalIndex];
    const minusDI = task.indicators.minusDI[indicatorLocalIndex];
    const volPct252 = task.indicators.volPct252[indicatorLocalIndex];
    const bbwPct100 = task.indicators.bbwPct100[indicatorLocalIndex];
    const shockRatio = task.indicators.shockRatio[indicatorLocalIndex];
    const volRatio = task.indicators.volRatio[indicatorLocalIndex];
    const takerBuyShare =
      task.indicators.takerBuyShare[indicatorLocalIndex] ?? 0.5;
    const takerBuyShareMa5 =
      task.indicators.takerBuyShareMa5[indicatorLocalIndex] ?? 0.5;
    const diDir: Direction3 =
      plusDI === null || minusDI === null
        ? 'neutral'
        : plusDI > minusDI
          ? 'long'
          : minusDI > plusDI
            ? 'short'
            : 'neutral';

    const latestStroke = latestConfirmed(analysis.strokes, localIndex);
    const latestSegment = latestConfirmed(analysis.segments, localIndex);
    const lastCandidate = analysis.strokes.at(-1);
    const devStroke =
      lastCandidate &&
      lastCandidate.confirmed !== true &&
      lastCandidate.confirmedAt <= localIndex
        ? lastCandidate
        : undefined;
    const lastConfirmedStrokeDir = directionFromLine(latestStroke);
    const segDir = directionFromLine(latestSegment);

    const leave = strokeCenterTracking(
      analysis.strokes,
      strokeCenter,
      prefix,
      prefixGlobalStart,
      task.indicators,
      task.candlePrefixStart,
      atr14 ?? 0,
      localIndex,
      devStroke,
    );
    const strokeDivergence = detectStrokeDivergence(
      analysis.strokes,
      strokeCenters,
      prefix,
      analysis.macd,
      localIndex,
    );
    const segmentDivergence = detectSegmentDivergence(
      analysis.segments,
      analysis.centers,
      analysis.macd,
      localIndex,
    );
    const twoBuy = detectTwoBuy(
      analysis.strokes,
      strokeCenters,
      prefix,
      analysis.macd,
      task.indicators,
      prefixGlobalStart,
      task.candlePrefixStart,
      localIndex,
    );
    const higher = higherBiasCache.get(asOf);
    const topology = topologyAt(
      segmentCenter,
      strokeCenter,
      currentBar.close,
      atr14 ?? 0,
      leave,
      lastConfirmedStrokeDir,
      segDir,
    );

    const advanceDirection: Direction3 =
      topology.outsideSide !== 'neutral'
        ? topology.outsideSide
        : lastConfirmedStrokeDir !== 'neutral'
          ? lastConfirmedStrokeDir
          : segDir;
    const oppositeDirection =
      advanceDirection === 'long'
        ? 'short'
        : advanceDirection === 'short'
          ? 'long'
          : 'neutral';
    const strokeExhaustion =
      !!strokeDivergence &&
      localIndex - strokeDivergence.confirmedAt <= ACTIVE_EXHAUSTION_LAG &&
      strokeDivergence.side === oppositeDirection;
    const segmentExhaustion =
      !!segmentDivergence &&
      localIndex - segmentDivergence.confirmedAt <= ACTIVE_EXHAUSTION_LAG &&
      segmentDivergence.side === oppositeDirection;
    const hasActiveExhaustion = strokeExhaustion || segmentExhaustion;
    const regimeV2 = classifyChanRegimeV2({
      adx14,
      adxSlope3,
      diDir,
      volPct: volPct252,
      bbwPct: bbwPct100,
      shockRatio: shockRatio ?? 0,
      centerTopology: topology.centerTopology,
      outsideSide: topology.outsideSide,
      centerWidthAtr: topology.centerWidthAtr,
      higherBias: higher.robustBias,
      hasActiveExhaustion,
    });

    const lastMacd = analysis.macd.at(-1);
    const biasLong = analysis.bias.long;
    const biasShort = analysis.bias.short;
    const feature: BarChanFeature = {
      idx: globalIndex,
      time: currentBar.time,
      close: currentBar.close,
      atr14,
      atrPct,
      adx14,
      adxSlope3,
      diDir,
      volPct252,
      bbwPct100,
      shockRatio,
      volRatio,
      takerBuyShare,
      takerBuyShareMa5,
      biasLong,
      biasShort,
      biasDir:
        biasLong > biasShort
          ? 'long'
          : biasShort > biasLong
            ? 'short'
            : 'neutral',
      origRegime:
        marketRegime.status === 'insufficient'
          ? 'insufficient'
          : marketRegime.state,
      macdDif: lastMacd?.dif ?? 0,
      macdDea: lastMacd?.dea ?? 0,
      macdHist: lastMacd?.hist ?? 0,
      macdDir:
        (lastMacd?.hist ?? 0) > 0
          ? 'long'
          : (lastMacd?.hist ?? 0) < 0
            ? 'short'
            : 'neutral',
      segDir,
      segCenterLow: segmentCenter?.low ?? null,
      segCenterHigh: segmentCenter?.high ?? null,
      segCenterStatus: segmentCenter?.status ?? 'none',
      priceVsSegCenter: centerPosition(segmentCenter, currentBar.close),
      lastConfirmedStrokeDir,
      devStrokeDir: directionFromLine(devStroke),
      devStrokeToPrice: devStroke?.to.price ?? null,
      devStrokeFromPrice: devStroke?.from.price ?? null,
      devStrokeConfirmLag: devStroke
        ? localIndex - devStroke.confirmedAt
        : null,
      stkCenterLow: strokeCenter?.low ?? null,
      stkCenterHigh: strokeCenter?.high ?? null,
      stkCenterStatus: strokeCenter?.status ?? 'none',
      stkCenterWidthAtr:
        strokeCenter && atr14 !== null && atr14 > 0
          ? (strokeCenter.high - strokeCenter.low) / atr14
          : null,
      stkCenterFormedAtGlobal: strokeCenter
        ? prefixGlobalStart + strokeCenter.formedAt
        : null,
      priceVsStkCenter: centerPosition(strokeCenter, currentBar.close),
      stkLeaveSide: leave.side,
      stkLeaveExtreme: leave.extreme,
      stkLeaveMaxVolRatio: leave.maxVolRatio,
      isFirstRetestPen: leave.isFirstRetestPen,
      retestWorstClose: leave.retestWorstClose,
      breakoutVwap: leave.breakoutVwap,
      aboveBreakoutVwap: leave.aboveBreakoutVwap,
      segDivSide: segmentDivergence?.side ?? 'neutral',
      segDivKind: segmentDivergence?.kind ?? 'none',
      stkDivSide: strokeDivergence?.side ?? 'neutral',
      stkDivKind: strokeDivergence
        ? strokeDivergence.kind === 'trend-stroke-div'
          ? 'trend'
          : 'range'
        : 'none',
      stkDivAreaRatio: strokeDivergence?.areaRatio ?? null,
      stkDivPeakRatio: strokeDivergence?.peakRatio ?? null,
      stkDivExtreme: strokeDivergence?.extremePrice ?? null,
      stkDivConfirmLag: strokeDivergence
        ? localIndex - strokeDivergence.confirmedAt
        : null,
      twoBuySide: twoBuy.side,
      twoBuyFirstExtreme: twoBuy.firstExtreme,
      twoBuySecondExtreme: twoBuy.secondExtreme,
      twoBuyRetestVolRatio: twoBuy.retestVolRatio,
      htfSegDir: higher.segDir,
      htfStkDir: higher.stkDir,
      htfEmaDir: higher.emaDir,
      htfRobustScore: higher.robustScore,
      htfRobustBias: higher.robustBias,
      centerTopology: topology.centerTopology,
      outsideSide: topology.outsideSide,
      regimeV2: regimeV2.state,
      regimeV2AllowedDir: regimeV2.allowedDirection,
      regimeV2Scale: regimeV2.positionScale,
    };

    for (const [name, value] of [
      ['atr14', feature.atr14],
      ['atrPct', feature.atrPct],
      ['adx14', feature.adx14],
      ['adxSlope3', feature.adxSlope3],
      ['volPct252', feature.volPct252],
      ['bbwPct100', feature.bbwPct100],
      ['shockRatio', feature.shockRatio],
      ['volRatio', feature.volRatio],
      ['segCenterLow', feature.segCenterLow],
      ['segCenterHigh', feature.segCenterHigh],
      ['devStrokeToPrice', feature.devStrokeToPrice],
      ['devStrokeFromPrice', feature.devStrokeFromPrice],
      ['stkCenterLow', feature.stkCenterLow],
      ['stkCenterHigh', feature.stkCenterHigh],
      ['stkCenterWidthAtr', feature.stkCenterWidthAtr],
      ['stkLeaveExtreme', feature.stkLeaveExtreme],
      ['stkLeaveMaxVolRatio', feature.stkLeaveMaxVolRatio],
      ['retestWorstClose', feature.retestWorstClose],
      ['breakoutVwap', feature.breakoutVwap],
      ['stkDivAreaRatio', feature.stkDivAreaRatio],
      ['stkDivPeakRatio', feature.stkDivPeakRatio],
      ['stkDivExtreme', feature.stkDivExtreme],
      ['twoBuyFirstExtreme', feature.twoBuyFirstExtreme],
      ['twoBuySecondExtreme', feature.twoBuySecondExtreme],
      ['twoBuyRetestVolRatio', feature.twoBuyRetestVolRatio],
    ] as const) {
      assertFiniteOrNull(value, name);
    }
    features.push(feature);
  }
  return features;
}

if (!isMainThread && parentPort) {
  try {
    const task = workerData as FeatureRangeTask;
    const response: WorkerSuccess = {
      ok: true,
      features: computeFeatureRange(task),
    };
    parentPort.postMessage(response);
  } catch (error) {
    const failure: WorkerFailure = {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    };
    parentPort.postMessage(failure);
  }
}
