/**
 * Track 2 / Phase 2: crypto contract fat-tail trend research.
 *
 * This is a standalone offline research script. It does not change production
 * strategy, forecasting, execution or trading defaults.
 *
 * Example:
 *   node --experimental-strip-types scripts/phase2-trend-strategy.ts \
 *     [--cache <phase0-cache>] [--chan-cache <outputs/phase2-chan-cache>] \
 *     [--reports <work/trade-engine/reports>] \
 *     [--symbols BTCUSDT,ETHUSDT,SOLUSDT] [--intervals 1h,4h] \
 *     [--window 800] [--limit-bars 0] [--refresh-cache]
 *
 * Strict timing:
 * - Every feature at signal index t uses closed bars <= t only.
 * - A signal confirmed at close t enters at bars[t + 1].open.
 * - IS and OOS are simulated independently; no position crosses a block edge.
 * - Same-bar stop/target ambiguity is always resolved as a stop first.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

import { analyze } from '../lib/chan.ts';
import type { Analysis, Candle, Center, Interval, MarketData, StructureLine } from '../lib/market-types.ts';

const DEFAULT_CACHE = 'F:\\codex_project\\deepdeek工作区\\trend-workbench\\outputs\\phase0-cache';
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = resolve(SCRIPT_DIR, '../../..');

const CHAN_CACHE_SCHEMA = 'phase2-chan-structure-cache-v1';
const REPORT_SCHEMA = 'phase2-trend-strategy-v1';
const INDICATOR_VERSION = 'causal-wilder-atr-adx-14-v1';
const ANALYSIS_WINDOW = 800;
const OOS_RATIO = 0.3;
const WARMUP_FRACTION = 0.25;
const COOLDOWN_BARS = 2;
const BASE_COST_BPS = 8;
const TEST_COST_BPS = [5, 8, 12] as const;
const INTERVAL_SECONDS: Partial<Record<Interval, number>> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '30m': 1800,
  '1h': 3600,
  '4h': 14400,
  '1d': 86400,
};

type SplitLabel = 'IS' | 'OOS';
type Direction = 'long' | 'short' | 'neutral';
type LineDirection = 'up' | 'down';
type RegimeState = 'trend' | 'range' | 'transition' | 'volatile' | 'insufficient';
type StrategyFamily = 'S1_CHAN_CENTER_BO' | 'S2_DONCHIAN_TRAIL' | 'S3_DONCHIAN_CHAN_FILTER' | 'S4_VOL_SQUEEZE_BO';
type ExitMode = 'ATR_TRAIL' | 'DONCHIAN_HALF';
type HigherFilter = 'OFF' | 'HTF_EMA' | 'CHAN';
type CostBps = (typeof TEST_COST_BPS)[number];

interface Args {
  cache: string;
  chanCache: string;
  reports: string;
  symbols: string[];
  intervals: Interval[];
  window: number;
  limitBars: number;
  refreshCache: boolean;
}

interface StructureSnapshot {
  index: number;
  time: number;
  activeCenterLow: number | null;
  activeCenterHigh: number | null;
  lastBrokenCenterLow: number | null;
  lastBrokenCenterHigh: number | null;
  latestStrokeDir: LineDirection | null;
  latestSegDir: LineDirection | null;
  latestSegHigh: number | null;
  latestSegLow: number | null;
  higherDir: Direction;
  regimeState: RegimeState;
  adx: number | null;
  atrPct: number | null;
  volPct: number | null;
}

interface ChanCacheFile {
  schema: typeof CHAN_CACHE_SCHEMA;
  extractorVersion: string;
  generatedAt: string;
  source: {
    file: string;
    symbol: string;
    interval: Interval;
    asOf: string;
    closedBars: number;
    firstTime: number | null;
    lastTime: number | null;
    requestedLimitBars: number;
  };
  method: {
    warmupFraction: number;
    oosRatio: number;
    analysisWindow: number;
    warmupIndex: number;
    splitIndex: number;
    replayableEndIndex: number;
    penMode: 'new';
    indicatorVersion: string;
    higherDirection: string;
  };
  snapshots: StructureSnapshot[];
}

interface IndicatorSeries {
  atr14: Array<number | null>;
  adx14: Array<number | null>;
  plusDI: Array<number | null>;
  minusDI: Array<number | null>;
  atrPct: Array<number | null>;
  volatilityPercentile: Array<number | null>;
  regimeState: RegimeState[];
  bollingerWidth: Array<number | null>;
  bollingerPercentile: Array<number | null>;
}

interface HigherContext {
  chanDirection: Direction[];
  emaDirection: Direction[];
  higherInterval: Interval;
  higherBars: number;
}

interface LoadedDataset {
  symbol: string;
  interval: Interval;
  primary: MarketData;
  candles: Candle[];
  warmupIndex: number;
  splitIndex: number;
  replayableEndIndex: number;
  indicators: IndicatorSeries;
  higher: HigherContext;
  snapshots: Map<number, StructureSnapshot>;
  cachePath: string;
  cacheHit: boolean;
  cacheSeconds: number;
  fundingBps8h: number;
}

interface BlockRange {
  label: SplitLabel;
  startIndex: number;
  endIndex: number;
  startTime: number;
  endTime: number;
  bars: number;
}

interface StrategyConfig {
  id: string;
  family: StrategyFamily;
  label: string;
  donchianN?: number;
  slAtr?: number;
  trailAtr?: number;
  adxFilter?: boolean;
  exitMode: ExitMode;
  htfFilter: HigherFilter;
  centerFilter?: boolean;
  compressionBreakout?: boolean;
}

interface Trade {
  configId: string;
  symbol: string;
  interval: Interval;
  side: Direction;
  signalIndex: number;
  entryIndex: number;
  exitIndex: number;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  holdingHours: number;
  fundingCostPct: number;
  grossReturnPct: number;
  netReturnPctByCost: Record<CostBps, number>;
  exitReason: string;
}

interface TradeStats {
  completed: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  grossMeanPct: number | null;
  netMeanPct: number | null;
  profitFactor: number | null;
  profitFactorInfinite: boolean;
  sharpeAnnualized: number | null;
  maxDrawdownPct: number | null;
  net5BpsMeanPct: number | null;
  net12BpsMeanPct: number | null;
  exTop2NetMeanPct: number | null;
  sumNetPct: number | null;
}

interface SymbolResult {
  symbol: string;
  inSample: TradeStats;
  outOfSample: TradeStats;
}

interface GateCriteria {
  sample: boolean;
  isNetPositive: boolean;
  oosNetPositive: boolean;
  isProfitFactor: boolean;
  oosProfitFactor: boolean;
  oosSharpe: boolean;
  oosDrawdown: boolean;
  breadth: boolean;
  exTop2: boolean;
}

interface GateResult {
  passed: boolean;
  criteria: GateCriteria;
  passedCount: number;
  failedKeys: string[];
  requiredIsTrades: number;
  requiredOosTrades: number;
  positiveOosSymbols: number;
}

interface StrategyResult {
  id: string;
  interval: Interval;
  family: StrategyFamily;
  label: string;
  config: StrategyConfig;
  inSample: TradeStats;
  outOfSample: TradeStats;
  symbols: SymbolResult[];
  gate: GateResult;
  openPositionsCensored: number;
  signals: number;
}

interface DatasetSummary {
  symbol: string;
  interval: Interval;
  bars: number;
  firstTime: number;
  lastTime: number;
  warmupIndex: number;
  splitIndex: number;
  is: BlockRange;
  oos: BlockRange;
  cachePath: string;
  cacheHit: boolean;
  cacheSeconds: number;
  fundingBps8h: number;
  snapshots: number;
}

interface FamilySummary {
  interval: Interval;
  family: StrategyFamily;
  variants: number;
  best: StrategyResult;
}

interface AlphaLiftRow {
  interval: Interval;
  donchianN: number;
  exitMode: ExitMode;
  s2Id: string;
  s3Id: string;
  s2OosNetMeanPct: number | null;
  s3OosNetMeanPct: number | null;
  liftPct: number | null;
  s2GatePassed: boolean;
  s3GatePassed: boolean;
}

interface Position {
  side: Direction;
  entryIndex: number;
  entryTime: number;
  entryPrice: number;
  stopPrice: number;
  initialStopPrice: number;
  highestPrice: number;
  lowestPrice: number;
  pendingExitReason: string | null;
}

interface PendingSignal {
  side: Direction;
  signalIndex: number;
}

function parseArgs(argv: string[]): Args {
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) continue;
    const next = argv[index + 1];
    if (next && !next.startsWith('--')) {
      flags.set(arg.slice(2), next);
      index += 1;
    } else {
      flags.set(arg.slice(2), 'true');
    }
  }
  const list = (value: string | undefined, fallback: string[]) =>
    value ? value.split(',').map((item) => item.trim()).filter(Boolean) : fallback;
  const intervals = list(flags.get('intervals'), ['1h', '4h']) as Interval[];
  for (const interval of intervals) {
    if (interval !== '1h' && interval !== '4h') {
      throw new Error(`Unsupported Phase 2 interval: ${interval}`);
    }
  }
  const window = Number(flags.get('window') ?? String(ANALYSIS_WINDOW));
  const limitBars = Number(flags.get('limit-bars') ?? '0');
  if (!Number.isInteger(window) || window < 200) throw new Error('--window must be an integer >= 200.');
  if (!Number.isInteger(limitBars) || limitBars < 0) throw new Error('--limit-bars must be a non-negative integer.');
  return {
    cache: resolve(flags.get('cache') ?? DEFAULT_CACHE),
    chanCache: resolve(flags.get('chan-cache') ?? join(WORKSPACE_ROOT, 'outputs', 'phase2-chan-cache')),
    reports: resolve(flags.get('reports') ?? join(WORKSPACE_ROOT, 'work', 'trade-engine', 'reports')),
    symbols: list(flags.get('symbols'), ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']),
    intervals,
    window,
    limitBars,
    refreshCache: flags.get('refresh-cache') === 'true',
  };
}

function intervalSeconds(interval: Interval): number {
  const value = INTERVAL_SECONDS[interval];
  if (!value) throw new Error(`Unsupported interval duration: ${interval}`);
  return value;
}

function higherInterval(interval: Interval): Interval {
  if (interval === '1h') return '4h';
  if (interval === '4h') return '1d';
  throw new Error(`No Phase 2 higher-timeframe mapping for ${interval}`);
}

function mean(values: readonly number[]): number | null {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function standardDeviation(values: readonly number[]): number | null {
  if (values.length < 2) return null;
  const average = mean(values);
  if (average === null) return null;
  const variance = values.reduce((sum, value) => sum + (value - average) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

function percentileRank(value: number, prior: readonly number[]): number | null {
  if (!prior.length) return null;
  const tolerance = 1e-10 * Math.max(1, Math.abs(value));
  let smaller = 0;
  let equal = 0;
  for (const previous of prior) {
    if (Math.abs(previous - value) <= tolerance) equal += 1;
    else if (previous < value) smaller += 1;
  }
  return 100 * (smaller + equal / 2) / prior.length;
}

function finitePositive(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0;
}

function round(value: number | null, digits = 6): number | null {
  return value === null || !Number.isFinite(value) ? null : Number(value.toFixed(digits));
}

function buildIndicators(candles: readonly Candle[]): IndicatorSeries {
  const count = candles.length;
  const atr14: Array<number | null> = Array(count).fill(null);
  const adx14: Array<number | null> = Array(count).fill(null);
  const plusDI: Array<number | null> = Array(count).fill(null);
  const minusDI: Array<number | null> = Array(count).fill(null);
  const atrPct: Array<number | null> = Array(count).fill(null);
  const volatilityPercentile: Array<number | null> = Array(count).fill(null);
  const regimeState: RegimeState[] = Array(count).fill('insufficient');
  const period = 14;
  const decay = (period - 1) / period;
  let smoothedTr = 0;
  let smoothedPlusDm = 0;
  let smoothedMinusDm = 0;
  let atr = 0;
  let dxSeed = 0;
  let adx: number | null = null;
  const priorAtrPct: number[] = [];

  for (let index = 1; index < count; index += 1) {
    const previous = candles[index - 1];
    const current = candles[index];
    const trueRange = Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close),
    );
    const upMove = current.high - previous.high;
    const downMove = previous.low - current.low;
    const plusDm = upMove > downMove && upMove > 0 ? upMove : 0;
    const minusDm = downMove > upMove && downMove > 0 ? downMove : 0;

    if (index < period) {
      smoothedTr += trueRange / period;
      smoothedPlusDm += plusDm / period;
      smoothedMinusDm += minusDm / period;
    } else {
      smoothedTr = smoothedTr * decay + trueRange / period;
      smoothedPlusDm = smoothedPlusDm * decay + plusDm / period;
      smoothedMinusDm = smoothedMinusDm * decay + minusDm / period;
      const plus = smoothedTr > 0 ? 100 * smoothedPlusDm / smoothedTr : 0;
      const minus = smoothedTr > 0 ? 100 * smoothedMinusDm / smoothedTr : 0;
      plusDI[index] = plus;
      minusDI[index] = minus;
      const diSum = plus + minus;
      const dx = diSum > 0 ? 100 * Math.abs(plus - minus) / diSum : 0;
      if (index <= period * 2 - 1) {
        dxSeed += dx / period;
        if (index === period * 2 - 1) adx = dxSeed;
      } else {
        adx = adx! * decay + dx / period;
      }
    }

    if (index <= period) atr += trueRange / period;
    else atr = atr * decay + trueRange / period;

    if (index >= period) {
      atr14[index] = atr;
      const percentage = atr / current.close * 100;
      atrPct[index] = percentage;
      volatilityPercentile[index] = percentileRank(percentage, priorAtrPct);
      adx14[index] = adx;
      const extreme = percentage >= 5 || (percentage >= 2 && (volatilityPercentile[index] ?? -Infinity) >= 95);
      if (extreme) regimeState[index] = 'volatile';
      else if (adx !== null && adx >= 25) regimeState[index] = 'trend';
      else if (adx !== null && adx < 20) regimeState[index] = 'range';
      else regimeState[index] = 'transition';
      priorAtrPct.push(percentage);
      if (priorAtrPct.length > 252) priorAtrPct.shift();
    }
  }

  const bollingerWidth: Array<number | null> = Array(count).fill(null);
  const bollingerPercentile: Array<number | null> = Array(count).fill(null);
  const priorWidths: number[] = [];
  for (let index = 19; index < count; index += 1) {
    const closes = candles.slice(index - 19, index + 1).map((bar) => bar.close);
    const middle = mean(closes);
    const deviation = standardDeviation(closes);
    if (middle === null || deviation === null || middle <= 0) continue;
    const width = 4 * deviation / middle;
    bollingerWidth[index] = width;
    bollingerPercentile[index] = percentileRank(width, priorWidths);
    priorWidths.push(width);
    if (priorWidths.length > 100) priorWidths.shift();
  }

  return {
    atr14,
    adx14,
    plusDI,
    minusDI,
    atrPct,
    volatilityPercentile,
    regimeState,
    bollingerWidth,
    bollingerPercentile,
  };
}

function latestConfirmedStroke(analysis: Analysis, localLastIndex: number): StructureLine | null {
  let latest: StructureLine | null = null;
  for (const stroke of analysis.strokes) {
    if (!stroke.confirmed || stroke.confirmedAt > localLastIndex) continue;
    if (!latest || stroke.to.index > latest.to.index ||
      (stroke.to.index === latest.to.index && stroke.confirmedAt > latest.confirmedAt)) {
      latest = stroke;
    }
  }
  return latest;
}

function latestConfirmedSegment(analysis: Analysis, localLastIndex: number): StructureLine | null {
  let latest: StructureLine | null = null;
  for (const segment of analysis.segments) {
    if (!segment.confirmed || segment.confirmedAt > localLastIndex) continue;
    if (!latest || segment.to.index > latest.to.index ||
      (segment.to.index === latest.to.index && segment.confirmedAt > latest.confirmedAt)) {
      latest = segment;
    }
  }
  return latest;
}

function latestCenter(analysis: Analysis, localLastIndex: number, status: Center['status']): Center | null {
  let latest: Center | null = null;
  for (const center of analysis.centers) {
    if (center.status !== status || center.endIndex > localLastIndex) continue;
    if (!latest || center.endIndex > latest.endIndex ||
      (center.endIndex === latest.endIndex && center.startIndex > latest.startIndex)) {
      latest = center;
    }
  }
  return latest;
}

function structureDirection(line: StructureLine | null): LineDirection | null {
  return line?.direction ?? null;
}

function structureHigh(line: StructureLine | null): number | null {
  if (!line) return null;
  const high = line.priceRange?.high ?? Math.max(line.from.price, line.to.price);
  return Number.isFinite(high) ? high : null;
}

function structureLow(line: StructureLine | null): number | null {
  if (!line) return null;
  const low = line.priceRange?.low ?? Math.min(line.from.price, line.to.price);
  return Number.isFinite(low) ? low : null;
}

/**
 * Builds causal higher-timeframe snapshots. A higher candle becomes visible
 * only when its full interval has closed. Chan direction is recomputed on the
 * last 800 completed higher bars; EMA direction provides the separate S2
 * control without mixing the two filter families.
 */
function buildHigherContext(candles: readonly Candle[], interval: Interval): HigherContext {
  const count = candles.length;
  const sourceSeconds = intervalSeconds(interval);
  const target = higherInterval(interval);
  const targetSeconds = intervalSeconds(target);
  if (targetSeconds % sourceSeconds !== 0) {
    throw new Error(`Cannot aggregate ${interval} to ${target} causally.`);
  }
  const expectedRows = targetSeconds / sourceSeconds;
  const groups = new Map<number, Candle[]>();
  for (const candle of candles) {
    const bucket = Math.floor(candle.time / targetSeconds) * targetSeconds;
    const rows = groups.get(bucket);
    if (rows) rows.push(candle);
    else groups.set(bucket, [candle]);
  }
  const completed: Array<{ availableAt: number; candle: Candle }> = [];
  for (const [start, rows] of [...groups.entries()].sort((left, right) => left[0] - right[0])) {
    if (rows.length !== expectedRows || rows[0].time !== start) continue;
    if (rows.some((row, index) => index > 0 && row.time !== rows[index - 1].time + sourceSeconds)) continue;
    completed.push({
      availableAt: start + targetSeconds,
      candle: {
        time: start,
        open: rows[0].open,
        high: Math.max(...rows.map((row) => row.high)),
        low: Math.min(...rows.map((row) => row.low)),
        close: rows.at(-1)!.close,
        volume: rows.reduce((sum, row) => sum + row.volume, 0),
        closed: true,
      },
    });
  }

  const chanDirection: Direction[] = Array(count).fill('neutral');
  const emaDirection: Direction[] = Array(count).fill('neutral');
  const higherHistory: Candle[] = [];
  let pointer = 0;
  let ema20: number | null = null;
  let ema50: number | null = null;
  let lastChanDirection: Direction = 'neutral';

  for (let index = 0; index < count; index += 1) {
    const availableAt = candles[index].time + sourceSeconds;
    let changed = false;
    while (pointer < completed.length && completed[pointer].availableAt <= availableAt) {
      const bar = completed[pointer].candle;
      higherHistory.push(bar);
      ema20 = ema20 === null ? bar.close : ema20 + 2 / 21 * (bar.close - ema20);
      ema50 = ema50 === null ? bar.close : ema50 + 2 / 51 * (bar.close - ema50);
      changed = true;
      pointer += 1;
    }
    if (changed) {
      const prefix = higherHistory.slice(-ANALYSIS_WINDOW);
      const analysis = analyze(prefix, {
        penMode: 'new',
        skipCalibration: true,
        skipTradePlans: true,
      });
      const segment = latestConfirmedSegment(analysis, prefix.length - 1);
      lastChanDirection = segment?.direction === 'up' ? 'long' : segment?.direction === 'down' ? 'short' : 'neutral';
    }
    chanDirection[index] = lastChanDirection;
    emaDirection[index] = higherHistory.length >= 50 && ema20 !== null && ema50 !== null
      ? ema20 > ema50 ? 'long' : ema20 < ema50 ? 'short' : 'neutral'
      : 'neutral';
  }
  return { chanDirection, emaDirection, higherInterval: target, higherBars: completed.length };
}

function snapshotAt(
  analysis: Analysis,
  localLastIndex: number,
  absoluteIndex: number,
  time: number,
  higherDir: Direction,
  indicators: IndicatorSeries,
): StructureSnapshot {
  const stroke = latestConfirmedStroke(analysis, localLastIndex);
  const segment = latestConfirmedSegment(analysis, localLastIndex);
  const active = latestCenter(analysis, localLastIndex, 'active');
  const broken = latestCenter(analysis, localLastIndex, 'broken');
  return {
    index: absoluteIndex,
    time,
    activeCenterLow: active?.low ?? null,
    activeCenterHigh: active?.high ?? null,
    lastBrokenCenterLow: broken?.low ?? null,
    lastBrokenCenterHigh: broken?.high ?? null,
    latestStrokeDir: structureDirection(stroke),
    latestSegDir: structureDirection(segment),
    latestSegHigh: structureHigh(segment),
    latestSegLow: structureLow(segment),
    higherDir,
    regimeState: indicators.regimeState[absoluteIndex] ?? 'insufficient',
    adx: indicators.adx14[absoluteIndex] ?? null,
    atrPct: indicators.atrPct[absoluteIndex] ?? null,
    volPct: indicators.volatilityPercentile[absoluteIndex] ?? null,
  };
}

function cacheIdentityMatches(
  cache: ChanCacheFile,
  args: Args,
  data: MarketData,
  candles: readonly Candle[],
  warmupIndex: number,
  splitIndex: number,
  sourcePath: string,
): boolean {
  return cache.schema === CHAN_CACHE_SCHEMA
    && cache.extractorVersion === INDICATOR_VERSION
    && cache.source.file === sourcePath
    && cache.source.symbol === data.instrument.symbol
    && cache.source.interval === data.interval
    && cache.source.asOf === data.asOf
    && cache.source.closedBars === candles.length
    && cache.source.firstTime === (candles[0]?.time ?? null)
    && cache.source.lastTime === (candles.at(-1)?.time ?? null)
    && cache.source.requestedLimitBars === args.limitBars
    && cache.method.analysisWindow === args.window
    && cache.method.warmupIndex === warmupIndex
    && cache.method.splitIndex === splitIndex
    && cache.method.replayableEndIndex === candles.length - 1;
}

async function extractChanCache(
  args: Args,
  dataset: Omit<LoadedDataset, 'snapshots' | 'cachePath' | 'cacheHit' | 'cacheSeconds'>,
  sourcePath: string,
  cachePath: string,
): Promise<ChanCacheFile> {
  const started = performance.now();
  const snapshots: StructureSnapshot[] = [];
  const total = dataset.replayableEndIndex - dataset.warmupIndex + 1;
  for (let index = dataset.warmupIndex; index <= dataset.replayableEndIndex; index += 1) {
    const windowStart = Math.max(0, index - args.window + 1);
    const prefix = dataset.candles.slice(windowStart, index + 1);
    const analysis = analyze(prefix, {
      penMode: 'new',
      skipCalibration: true,
      skipTradePlans: true,
    });
    snapshots.push(snapshotAt(
      analysis,
      prefix.length - 1,
      index,
      dataset.candles[index].time,
      dataset.higher.chanDirection[index] ?? 'neutral',
      dataset.indicators,
    ));
    if ((index - dataset.warmupIndex + 1) % 250 === 0 || index === dataset.replayableEndIndex) {
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      console.log(
        `[phase2] structure ${dataset.symbol} ${dataset.interval} ` +
        `${index - dataset.warmupIndex + 1}/${total} snapshots=${snapshots.length} ${seconds}s`,
      );
    }
  }
  return {
    schema: CHAN_CACHE_SCHEMA,
    extractorVersion: INDICATOR_VERSION,
    generatedAt: new Date().toISOString(),
    source: {
      file: sourcePath,
      symbol: dataset.symbol,
      interval: dataset.interval,
      asOf: dataset.primary.asOf,
      closedBars: dataset.candles.length,
      firstTime: dataset.candles[0]?.time ?? null,
      lastTime: dataset.candles.at(-1)?.time ?? null,
      requestedLimitBars: args.limitBars,
    },
    method: {
      warmupFraction: WARMUP_FRACTION,
      oosRatio: OOS_RATIO,
      analysisWindow: args.window,
      warmupIndex: dataset.warmupIndex,
      splitIndex: dataset.splitIndex,
      replayableEndIndex: dataset.replayableEndIndex,
      penMode: 'new',
      indicatorVersion: INDICATOR_VERSION,
      higherDirection: `${higherInterval(dataset.interval)} completed-bar Chan segment; EMA20/50 stored separately for S2 control`,
    },
    snapshots,
  };
}

function validClosedCandles(candles: readonly Candle[]): Candle[] {
  const out: Candle[] = [];
  for (const candle of candles) {
    if (candle.closed === false) continue;
    if (![candle.time, candle.open, candle.high, candle.low, candle.close, candle.volume].every(Number.isFinite)) continue;
    if (candle.low <= 0 || candle.high < Math.max(candle.open, candle.close) ||
      candle.low > Math.min(candle.open, candle.close) || candle.volume < 0) continue;
    if (out.length && candle.time <= out.at(-1)!.time) continue;
    out.push({ ...candle, closed: true });
  }
  return out;
}

function blockFor(dataset: LoadedDataset, label: SplitLabel): BlockRange {
  const startIndex = label === 'IS' ? dataset.warmupIndex : dataset.splitIndex;
  const endIndex = label === 'IS' ? dataset.splitIndex - 1 : dataset.replayableEndIndex;
  const seconds = intervalSeconds(dataset.interval);
  return {
    label,
    startIndex,
    endIndex,
    startTime: dataset.candles[startIndex]?.time ?? 0,
    endTime: (dataset.candles[endIndex]?.time ?? 0) + seconds,
    bars: Math.max(0, endIndex - startIndex + 1),
  };
}

async function loadDataset(
  args: Args,
  symbol: string,
  interval: Interval,
  fundingBps8h: number,
): Promise<LoadedDataset> {
  const sourcePath = join(args.cache, `${symbol}-${interval}.json`);
  const raw = JSON.parse(await readFile(sourcePath, 'utf8')) as { primary: MarketData };
  const primary = raw.primary;
  if (primary.instrument.symbol !== symbol || primary.interval !== interval) {
    throw new Error(`Cache identity mismatch in ${sourcePath}`);
  }
  let bars = validClosedCandles(primary.candles);
  if (args.limitBars > 0 && bars.length > args.limitBars) bars = bars.slice(-args.limitBars);
  if (bars.length < args.window + 100) {
    throw new Error(`${symbol} ${interval}: too few closed bars (${bars.length}) for window ${args.window}.`);
  }
  const data: MarketData = { ...primary, candles: bars };
  const warmupIndex = Math.max(args.window, Math.floor(bars.length * WARMUP_FRACTION));
  const replayableEndIndex = bars.length - 1;
  const splitIndex = warmupIndex + Math.floor((replayableEndIndex - warmupIndex + 1) * 0.7);
  if (splitIndex <= warmupIndex || splitIndex >= replayableEndIndex) {
    throw new Error(`${symbol} ${interval}: invalid IS/OOS split.`);
  }
  const indicators = buildIndicators(bars);
  const higher = buildHigherContext(bars, interval);
  const base: Omit<LoadedDataset, 'snapshots' | 'cachePath' | 'cacheHit' | 'cacheSeconds'> = {
    symbol,
    interval,
    primary: data,
    candles: bars,
    warmupIndex,
    splitIndex,
    replayableEndIndex,
    indicators,
    higher,
    fundingBps8h,
  };
  const cachePath = join(args.chanCache, `${symbol}-${interval}.json`);
  let cache: ChanCacheFile | null = null;
  let cacheHit = false;
  const cacheStarted = performance.now();
  if (!args.refreshCache) {
    try {
      const parsed = JSON.parse(await readFile(cachePath, 'utf8')) as ChanCacheFile;
      if (cacheIdentityMatches(parsed, args, data, bars, warmupIndex, splitIndex, sourcePath)) {
        cache = parsed;
        cacheHit = true;
        console.log(`[phase2] cache hit ${symbol} ${interval}: snapshots=${cache.snapshots.length}`);
      }
    } catch {
      cache = null;
    }
  }
  if (!cache) {
    console.log(`[phase2] cache miss ${symbol} ${interval}; extracting causal structure`);
    cache = await extractChanCache(args, base, sourcePath, cachePath);
    await writeFile(cachePath, JSON.stringify(cache), 'utf8');
  }
  const cacheSeconds = (performance.now() - cacheStarted) / 1000;
  const snapshots = new Map(cache.snapshots.map((snapshot) => [snapshot.index, snapshot]));
  return { ...base, snapshots, cachePath, cacheHit, cacheSeconds };
}

function makeConfigs(): StrategyConfig[] {
  const configs: StrategyConfig[] = [];
  for (const slAtr of [1.5, 2.0]) {
    for (const trailAtr of [2.5, 3.5]) {
      for (const adxFilter of [false, true]) {
        const id = `S1_SL${slAtr}_TR${trailAtr}_ADX${adxFilter ? 1 : 0}`;
        configs.push({
          id,
          family: 'S1_CHAN_CENTER_BO',
          label: `Center BO | SL ${slAtr} ATR | Trail ${trailAtr} ATR | ADX ${adxFilter ? '>=20' : 'OFF'}`,
          slAtr,
          trailAtr,
          adxFilter,
          exitMode: 'ATR_TRAIL',
          htfFilter: 'CHAN',
        });
      }
    }
  }
  for (const donchianN of [20, 40, 55]) {
    for (const exitMode of ['ATR_TRAIL', 'DONCHIAN_HALF'] as const) {
      for (const htfFilter of ['OFF', 'HTF_EMA'] as const) {
        const id = `S2_N${donchianN}_${exitMode}_${htfFilter}`;
        configs.push({
          id,
          family: 'S2_DONCHIAN_TRAIL',
          label: `Donchian ${donchianN} | ${exitMode} | HTF ${htfFilter}`,
          donchianN,
          slAtr: 2,
          trailAtr: exitMode === 'ATR_TRAIL' ? 3 : undefined,
          exitMode,
          htfFilter,
        });
      }
    }
  }
  for (const donchianN of [20, 40, 55]) {
    for (const exitMode of ['ATR_TRAIL', 'DONCHIAN_HALF'] as const) {
      const id = `S3_N${donchianN}_${exitMode}_CHAN`;
      configs.push({
        id,
        family: 'S3_DONCHIAN_CHAN_FILTER',
        label: `Donchian ${donchianN} | ${exitMode} | Chan higher + outside center`,
        donchianN,
        slAtr: 2,
        trailAtr: exitMode === 'ATR_TRAIL' ? 3 : undefined,
        exitMode,
        htfFilter: 'CHAN',
        centerFilter: true,
      });
    }
  }
  for (const htfFilter of ['OFF', 'CHAN'] as const) {
    for (const trailAtr of [2.5, 3.5]) {
      const id = `S4_${htfFilter}_TR${trailAtr}`;
      configs.push({
        id,
        family: 'S4_VOL_SQUEEZE_BO',
        label: `Vol squeeze BO 20 | Trail ${trailAtr} ATR | HTF ${htfFilter}`,
        trailAtr,
        slAtr: 2,
        exitMode: 'ATR_TRAIL',
        htfFilter,
        compressionBreakout: true,
      });
    }
  }
  return configs;
}

function allowedByHigherFilter(
  side: Direction,
  filter: HigherFilter,
  dataset: LoadedDataset,
  index: number,
): boolean {
  if (filter === 'OFF') return true;
  const direction = filter === 'HTF_EMA'
    ? dataset.higher.emaDirection[index]
    : dataset.higher.chanDirection[index];
  if (!direction || direction === 'neutral') return filter === 'CHAN';
  return direction === side;
}

function highestHigh(candles: readonly Candle[], from: number, to: number): number | null {
  let value = -Infinity;
  for (let index = from; index <= to; index += 1) {
    const bar = candles[index];
    if (bar) value = Math.max(value, bar.high);
  }
  return Number.isFinite(value) ? value : null;
}

function lowestLow(candles: readonly Candle[], from: number, to: number): number | null {
  let value = Infinity;
  for (let index = from; index <= to; index += 1) {
    const bar = candles[index];
    if (bar) value = Math.min(value, bar.low);
  }
  return Number.isFinite(value) ? value : null;
}

function averageVolume(candles: readonly Candle[], from: number, to: number): number | null {
  let sum = 0;
  let count = 0;
  for (let index = from; index <= to; index += 1) {
    const bar = candles[index];
    if (!bar) continue;
    sum += bar.volume;
    count += 1;
  }
  return count ? sum / count : null;
}

function signalAt(config: StrategyConfig, dataset: LoadedDataset, index: number): Direction | null {
  if (index < 1) return null;
  const snapshot = dataset.snapshots.get(index);
  const atr = dataset.indicators.atr14[index];
  const bar = dataset.candles[index];
  const previous = dataset.candles[index - 1];
  if (!snapshot || !bar || !previous) return null;

  if (config.family === 'S1_CHAN_CENTER_BO') {
    if (!finitePositive(atr) || snapshot.activeCenterLow === null || snapshot.activeCenterHigh === null) return null;
    if (config.adxFilter && !(snapshot.adx !== null && snapshot.adx >= 20)) return null;
    const buffer = 0.1 * atr;
    const upper = snapshot.activeCenterHigh + buffer;
    const lower = snapshot.activeCenterLow - buffer;
    if (bar.close > upper && previous.close <= upper && snapshot.higherDir !== 'short') return 'long';
    if (bar.close < lower && previous.close >= lower && snapshot.higherDir !== 'long') return 'short';
    return null;
  }

  if (config.family === 'S2_DONCHIAN_TRAIL' || config.family === 'S3_DONCHIAN_CHAN_FILTER') {
    const n = config.donchianN!;
    if (index < n) return null;
    const upper = highestHigh(dataset.candles, index - n, index - 1);
    const lower = lowestLow(dataset.candles, index - n, index - 1);
    if (upper === null || lower === null) return null;
    if (bar.close > upper && allowedByHigherFilter('long', config.htfFilter, dataset, index)) {
      if (config.centerFilter && snapshot.activeCenterLow !== null && snapshot.activeCenterHigh !== null &&
        bar.close >= snapshot.activeCenterLow && bar.close <= snapshot.activeCenterHigh) return null;
      return 'long';
    }
    if (bar.close < lower && allowedByHigherFilter('short', config.htfFilter, dataset, index)) {
      if (config.centerFilter && snapshot.activeCenterLow !== null && snapshot.activeCenterHigh !== null &&
        bar.close >= snapshot.activeCenterLow && bar.close <= snapshot.activeCenterHigh) return null;
      return 'short';
    }
    return null;
  }

  if (config.family === 'S4_VOL_SQUEEZE_BO') {
    if (index < 21) return null;
    const compressed = [index - 3, index - 2, index - 1].some((cursor) => {
      const volPct = dataset.indicators.volatilityPercentile[cursor];
      const bollingerPct = dataset.indicators.bollingerPercentile[cursor];
      return (volPct !== null && volPct <= 35) || (bollingerPct !== null && bollingerPct <= 30);
    });
    if (!compressed) return null;
    const volumeMa = averageVolume(dataset.candles, index - 20, index - 1);
    if (volumeMa === null || !(bar.volume > 1.2 * volumeMa)) return null;
    const upper = highestHigh(dataset.candles, index - 20, index - 1);
    const lower = lowestLow(dataset.candles, index - 20, index - 1);
    if (upper === null || lower === null) return null;
    if (bar.close > upper && allowedByHigherFilter('long', config.htfFilter, dataset, index)) return 'long';
    if (bar.close < lower && allowedByHigherFilter('short', config.htfFilter, dataset, index)) return 'short';
  }
  return null;
}

function sideSign(side: Direction): number {
  if (side === 'long') return 1;
  if (side === 'short') return -1;
  return 0;
}

function fundingCostPct(fundingBps8h: number, hours: number): number {
  return (fundingBps8h / 10000) * (hours / 8) * 100;
}

function holdingHours(dataset: LoadedDataset, entryIndex: number, exitIndex: number): number {
  const entry = dataset.candles[entryIndex];
  const exit = dataset.candles[exitIndex];
  return Math.max(intervalSeconds(dataset.interval) / 3600,
    (exit.time - entry.time + intervalSeconds(dataset.interval)) / 3600);
}

function netReturnAtCost(
  side: Direction,
  entryPrice: number,
  exitPrice: number,
  fundingPct: number,
  costBps: number,
): number {
  const sign = sideSign(side);
  const fraction = costBps / 10000;
  const entryExecution = entryPrice * (1 + sign * fraction);
  const exitExecution = exitPrice * (1 - sign * fraction);
  return sign * (exitExecution - entryExecution) / entryExecution * 100 - fundingPct;
}

function makeTrade(
  config: StrategyConfig,
  dataset: LoadedDataset,
  position: Position,
  signalIndex: number,
  exitIndex: number,
  exitPrice: number,
  exitReason: string,
): Trade {
  const hours = holdingHours(dataset, position.entryIndex, exitIndex);
  const funding = fundingCostPct(dataset.fundingBps8h, hours);
  const sign = sideSign(position.side);
  const gross = sign * (exitPrice - position.entryPrice) / position.entryPrice * 100;
  return {
    configId: config.id,
    symbol: dataset.symbol,
    interval: dataset.interval,
    side: position.side,
    signalIndex,
    entryIndex: position.entryIndex,
    exitIndex,
    entryTime: position.entryTime,
    exitTime: dataset.candles[exitIndex].time,
    entryPrice: position.entryPrice,
    exitPrice,
    holdingHours: hours,
    fundingCostPct: funding,
    grossReturnPct: gross,
    netReturnPctByCost: {
      5: netReturnAtCost(position.side, position.entryPrice, exitPrice, funding, 5),
      8: netReturnAtCost(position.side, position.entryPrice, exitPrice, funding, 8),
      12: netReturnAtCost(position.side, position.entryPrice, exitPrice, funding, 12),
    },
    exitReason,
  };
}

interface SimulationOutput {
  trades: Trade[];
  openPositionsCensored: number;
  signals: number;
}

function simulateBlock(config: StrategyConfig, dataset: LoadedDataset, block: BlockRange): SimulationOutput {
  const trades: Trade[] = [];
  const candles = dataset.candles;
  const seconds = intervalSeconds(dataset.interval);
  let position: Position | null = null;
  let pendingSignal: PendingSignal | null = null;
  let cooldownThrough = -1;
  let openPositionsCensored = 0;
  let signals = 0;

  for (let index = block.startIndex; index <= block.endIndex; index += 1) {
    const bar = candles[index];
    if (!bar) continue;
    const previousBar = index > 0 ? candles[index - 1] : null;
    const hasGap = previousBar !== null && bar.time - previousBar.time !== seconds;

    // A reverse-channel exit was confirmed at the prior close; execute it at
    // this bar's open before any intrabar high/low can be used.
    if (position && position.pendingExitReason) {
      trades.push(makeTrade(
        config,
        dataset,
        position,
        Math.max(block.startIndex, position.entryIndex - 1),
        index,
        bar.open,
        position.pendingExitReason,
      ));
      position = null;
    }

    if (!position && pendingSignal && index > cooldownThrough && !hasGap) {
      const sign = sideSign(pendingSignal.side);
      const atr = dataset.indicators.atr14[pendingSignal.signalIndex];
      const initialStop = finitePositive(atr)
        ? bar.open - sign * (config.slAtr ?? 2) * atr
        : bar.open;
      position = {
        side: pendingSignal.side,
        entryIndex: index,
        entryTime: bar.time,
        entryPrice: bar.open,
        stopPrice: initialStop,
        initialStopPrice: initialStop,
        highestPrice: bar.open,
        lowestPrice: bar.open,
        pendingExitReason: null,
      };
    }
    pendingSignal = null;

    if (position && hasGap) {
      trades.push(makeTrade(config, dataset, position, Math.max(block.startIndex, position.entryIndex - 1),
        index, bar.open, 'data-gap-exit'));
      position = null;
    }

    if (position) {
      const sign = sideSign(position.side);
      const stop = position.stopPrice;
      const gapStop = sign > 0 ? bar.open <= stop : bar.open >= stop;
      const stopTouched = sign > 0 ? bar.low <= stop : bar.high >= stop;
      if (gapStop || stopTouched) {
        const rawExit = gapStop ? bar.open : stop;
        const reason = gapStop ? 'gap-stop' : 'stop';
        trades.push(makeTrade(config, dataset, position, Math.max(block.startIndex, position.entryIndex - 1),
          index, rawExit, reason));
        cooldownThrough = index + COOLDOWN_BARS;
        position = null;
      }
    }

    if (position) {
      position.highestPrice = Math.max(position.highestPrice, bar.high);
      position.lowestPrice = Math.min(position.lowestPrice, bar.low);
      if (config.exitMode === 'ATR_TRAIL') {
        const atr = dataset.indicators.atr14[index];
        if (finitePositive(atr)) {
          if (position.side === 'long') {
            position.stopPrice = Math.max(position.stopPrice, position.highestPrice - config.trailAtr! * atr);
          } else {
            position.stopPrice = Math.min(position.stopPrice, position.lowestPrice + config.trailAtr! * atr);
          }
        }
      } else {
        const m = Math.max(2, Math.floor((config.donchianN ?? 20) / 2));
        if (index - m >= 0) {
          if (position.side === 'long') {
            const lower = lowestLow(candles, index - m, index - 1);
            if (lower !== null && bar.close < lower) position.pendingExitReason = 'donchian-half-close';
          } else {
            const upper = highestHigh(candles, index - m, index - 1);
            if (upper !== null && bar.close > upper) position.pendingExitReason = 'donchian-half-close';
          }
        }
      }
    }

    // A new signal may be confirmed on the second bar after a stop, but the
    // next-open entry must still fall after cooldownThrough.
    if (!position && index < block.endIndex && index + 1 > cooldownThrough) {
      const side = signalAt(config, dataset, index);
      if (side) {
        signals += 1;
        pendingSignal = { side, signalIndex: index };
      }
    }
  }
  if (position) openPositionsCensored += 1;
  return { trades, openPositionsCensored, signals };
}

function summarizeTrades(
  trades: readonly Trade[],
  startTime: number,
  endTime: number,
  costBps: CostBps = 8,
): TradeStats {
  const ordered = [...trades].sort((left, right) =>
    left.entryTime - right.entryTime || left.exitTime - right.exitTime || left.symbol.localeCompare(right.symbol));
  const gross = ordered.map((trade) => trade.grossReturnPct);
  const net = ordered.map((trade) => trade.netReturnPctByCost[costBps]);
  const wins = net.filter((value) => value > 0).length;
  const losses = net.filter((value) => value <= 0).length;
  const positiveNet = net.filter((value) => value > 0).reduce((sum, value) => sum + value, 0);
  const negativeNet = Math.abs(net.filter((value) => value <= 0).reduce((sum, value) => sum + value, 0));
  const averageNet = mean(net);
  const deviation = standardDeviation(net);
  const years = Math.max(0, endTime - startTime) / (365.25 * 86400);
  const tradesPerYear = years > 0 ? ordered.length / years : null;
  const sharpe = averageNet !== null && deviation !== null && deviation > 0 && tradesPerYear !== null
    ? averageNet / deviation * Math.sqrt(tradesPerYear)
    : null;
  let equity = 0;
  let peak = 0;
  let drawdown = 0;
  for (const value of net) {
    equity += value;
    peak = Math.max(peak, equity);
    drawdown = Math.max(drawdown, peak - equity);
  }
  const exTop2 = [...net].sort((left, right) => right - left).slice(2);
  const net5 = ordered.map((trade) => trade.netReturnPctByCost[5]);
  const net12 = ordered.map((trade) => trade.netReturnPctByCost[12]);
  return {
    completed: ordered.length,
    wins,
    losses,
    winRatePct: ordered.length ? wins / ordered.length * 100 : null,
    grossMeanPct: mean(gross),
    netMeanPct: averageNet,
    profitFactor: negativeNet > 0 ? positiveNet / negativeNet : null,
    profitFactorInfinite: negativeNet === 0 && positiveNet > 0,
    sharpeAnnualized: sharpe,
    maxDrawdownPct: ordered.length ? drawdown : null,
    net5BpsMeanPct: mean(net5),
    net12BpsMeanPct: mean(net12),
    exTop2NetMeanPct: mean(exTop2),
    sumNetPct: mean(net) === null ? null : net.reduce((sum, value) => sum + value, 0),
  };
}

function profitFactorPass(stats: TradeStats, threshold: number): boolean {
  if (stats.profitFactorInfinite) return true;
  return stats.profitFactor !== null && stats.profitFactor > threshold;
}

function gateFor(
  interval: Interval,
  inSample: TradeStats,
  outOfSample: TradeStats,
  symbols: readonly SymbolResult[],
): GateResult {
  const requiredIsTrades = interval === '4h' ? 25 : 40;
  const requiredOosTrades = interval === '4h' ? 15 : 25;
  const positiveOosSymbols = symbols.filter(
    (row) => row.outOfSample.netMeanPct !== null && row.outOfSample.netMeanPct > 0,
  ).length;
  const criteria: GateCriteria = {
    sample: inSample.completed >= requiredIsTrades && outOfSample.completed >= requiredOosTrades,
    isNetPositive: inSample.netMeanPct !== null && inSample.netMeanPct > 0,
    oosNetPositive: outOfSample.netMeanPct !== null && outOfSample.netMeanPct > 0,
    isProfitFactor: profitFactorPass(inSample, 1.15),
    oosProfitFactor: profitFactorPass(outOfSample, 1.2),
    oosSharpe: outOfSample.sharpeAnnualized !== null && outOfSample.sharpeAnnualized >= 1,
    oosDrawdown: outOfSample.maxDrawdownPct !== null && outOfSample.maxDrawdownPct <= 20,
    breadth: positiveOosSymbols >= Math.min(2, symbols.length),
    exTop2: outOfSample.exTop2NetMeanPct !== null && outOfSample.exTop2NetMeanPct > 0,
  };
  const failedKeys = Object.entries(criteria).filter(([, passed]) => !passed).map(([key]) => key);
  return {
    passed: failedKeys.length === 0,
    criteria,
    passedCount: Object.keys(criteria).length - failedKeys.length,
    failedKeys,
    requiredIsTrades,
    requiredOosTrades,
    positiveOosSymbols,
  };
}

interface SimulationOutputsWithTrades {
  inSample: Trade[];
  outOfSample: Trade[];
  inSampleMeta: SimulationOutput;
  outOfSampleMeta: SimulationOutput;
}

function resultForWithMeta(
  config: StrategyConfig,
  interval: Interval,
  datasets: readonly LoadedDataset[],
  tradesBySymbol: Map<string, SimulationOutputsWithTrades>,
): StrategyResult {
  const isTrades = datasets.flatMap((dataset) => tradesBySymbol.get(dataset.symbol)?.inSample ?? []);
  const oosTrades = datasets.flatMap((dataset) => tradesBySymbol.get(dataset.symbol)?.outOfSample ?? []);
  const isStart = Math.min(...datasets.map((dataset) => blockFor(dataset, 'IS').startTime));
  const isEnd = Math.max(...datasets.map((dataset) => blockFor(dataset, 'IS').endTime));
  const oosStart = Math.min(...datasets.map((dataset) => blockFor(dataset, 'OOS').startTime));
  const oosEnd = Math.max(...datasets.map((dataset) => blockFor(dataset, 'OOS').endTime));
  const inSample = summarizeTrades(isTrades, isStart, isEnd, 8);
  const outOfSample = summarizeTrades(oosTrades, oosStart, oosEnd, 8);
  const symbols = datasets.map((dataset) => {
    const trades = tradesBySymbol.get(dataset.symbol)!;
    const blockIs = blockFor(dataset, 'IS');
    const blockOos = blockFor(dataset, 'OOS');
    return {
      symbol: dataset.symbol,
      inSample: summarizeTrades(trades.inSample, blockIs.startTime, blockIs.endTime, 8),
      outOfSample: summarizeTrades(trades.outOfSample, blockOos.startTime, blockOos.endTime, 8),
    };
  });
  const gate = gateFor(interval, inSample, outOfSample, symbols);
  let openPositionsCensored = 0;
  let signals = 0;
  for (const dataset of datasets) {
    const trades = tradesBySymbol.get(dataset.symbol)!;
    openPositionsCensored += trades.inSampleMeta.openPositionsCensored + trades.outOfSampleMeta.openPositionsCensored;
    signals += trades.inSampleMeta.signals + trades.outOfSampleMeta.signals;
  }
  return {
    id: `${config.id}|${interval}`,
    interval,
    family: config.family,
    label: config.label,
    config,
    inSample,
    outOfSample,
    symbols,
    gate,
    openPositionsCensored,
    signals,
  };
}

function compareForReport(left: StrategyResult, right: StrategyResult): number {
  if (left.gate.passed !== right.gate.passed) return left.gate.passed ? -1 : 1;
  if (left.gate.passedCount !== right.gate.passedCount) return right.gate.passedCount - left.gate.passedCount;
  const leftSampleShortfall =
    Math.max(0, left.gate.requiredIsTrades - left.inSample.completed) +
    Math.max(0, left.gate.requiredOosTrades - left.outOfSample.completed);
  const rightSampleShortfall =
    Math.max(0, right.gate.requiredIsTrades - right.inSample.completed) +
    Math.max(0, right.gate.requiredOosTrades - right.outOfSample.completed);
  if (leftSampleShortfall !== rightSampleShortfall) return leftSampleShortfall - rightSampleShortfall;
  return (right.outOfSample.netMeanPct ?? -Infinity) - (left.outOfSample.netMeanPct ?? -Infinity);
}

function bestByFamily(results: readonly StrategyResult[], intervals: readonly Interval[]): FamilySummary[] {
  const families: StrategyFamily[] = [
    'S1_CHAN_CENTER_BO',
    'S2_DONCHIAN_TRAIL',
    'S3_DONCHIAN_CHAN_FILTER',
    'S4_VOL_SQUEEZE_BO',
  ];
  const rows: FamilySummary[] = [];
  for (const interval of intervals) {
    for (const family of families) {
      const variants = results.filter((result) => result.interval === interval && result.family === family);
      if (!variants.length) continue;
      rows.push({
        interval,
        family,
        variants: variants.length,
        best: [...variants].sort(compareForReport)[0],
      });
    }
  }
  return rows;
}

function alphaLift(results: readonly StrategyResult[], intervals: readonly Interval[]): AlphaLiftRow[] {
  const rows: AlphaLiftRow[] = [];
  for (const interval of intervals) {
    for (const donchianN of [20, 40, 55]) {
      for (const exitMode of ['ATR_TRAIL', 'DONCHIAN_HALF'] as const) {
        const s2 = results.find((result) =>
          result.interval === interval &&
          result.config.family === 'S2_DONCHIAN_TRAIL' &&
          result.config.donchianN === donchianN &&
          result.config.exitMode === exitMode &&
          result.config.htfFilter === 'OFF');
        const s3 = results.find((result) =>
          result.interval === interval &&
          result.config.family === 'S3_DONCHIAN_CHAN_FILTER' &&
          result.config.donchianN === donchianN &&
          result.config.exitMode === exitMode);
        if (!s2 || !s3) continue;
        rows.push({
          interval,
          donchianN,
          exitMode,
          s2Id: s2.id,
          s3Id: s3.id,
          s2OosNetMeanPct: s2.outOfSample.netMeanPct,
          s3OosNetMeanPct: s3.outOfSample.netMeanPct,
          liftPct:
            s2.outOfSample.netMeanPct === null || s3.outOfSample.netMeanPct === null
              ? null
              : s3.outOfSample.netMeanPct - s2.outOfSample.netMeanPct,
          s2GatePassed: s2.gate.passed,
          s3GatePassed: s3.gate.passed,
        });
      }
    }
  }
  return rows;
}

function pct(value: number | null | undefined, digits = 3): string {
  return value === null || value === undefined || !Number.isFinite(value)
    ? '-'
    : `${value.toFixed(digits)}%`;
}

function num(value: number | null | undefined, digits = 2): string {
  return value === null || value === undefined || !Number.isFinite(value)
    ? '-'
    : value.toFixed(digits);
}

function pf(value: TradeStats): string {
  return value.profitFactorInfinite ? 'Inf' : num(value.profitFactor);
}

function dateTime(seconds: number): string {
  return seconds > 0 ? new Date(seconds * 1000).toISOString().replace('.000Z', 'Z') : '-';
}

function exportStats(stats: TradeStats): TradeStats {
  return {
    completed: stats.completed,
    wins: stats.wins,
    losses: stats.losses,
    winRatePct: round(stats.winRatePct),
    grossMeanPct: round(stats.grossMeanPct),
    netMeanPct: round(stats.netMeanPct),
    profitFactor: round(stats.profitFactor),
    profitFactorInfinite: stats.profitFactorInfinite,
    sharpeAnnualized: round(stats.sharpeAnnualized),
    maxDrawdownPct: round(stats.maxDrawdownPct),
    net5BpsMeanPct: round(stats.net5BpsMeanPct),
    net12BpsMeanPct: round(stats.net12BpsMeanPct),
    exTop2NetMeanPct: round(stats.exTop2NetMeanPct),
    sumNetPct: round(stats.sumNetPct),
  };
}

function exportResult(result: StrategyResult): StrategyResult {
  return {
    ...result,
    inSample: exportStats(result.inSample),
    outOfSample: exportStats(result.outOfSample),
    symbols: result.symbols.map((row) => ({
      ...row,
      inSample: exportStats(row.inSample),
      outOfSample: exportStats(row.outOfSample),
    })),
  };
}

function renderMarkdown(payload: {
  generatedAt: string;
  runtimeSeconds: number;
  args: Args;
  datasets: DatasetSummary[];
  funding: Array<{ symbol: string; count: number; meanBps: number; medianBps: number; p10Bps: number; p90Bps: number }>;
  results: StrategyResult[];
  familySummary: FamilySummary[];
  alphaLift: AlphaLiftRow[];
  top5: StrategyResult[];
}): string {
  const lines: string[] = [];
  lines.push('# Phase 2 · 加密合约肥尾趋势与缠论中枢突破研究');
  lines.push('');
  lines.push(`生成时间：${payload.generatedAt}　|　总运行耗时：${payload.runtimeSeconds.toFixed(1)} 秒　|　报告 schema：\`${REPORT_SCHEMA}\``);
  lines.push('');
  lines.push('## 研究结论摘要');
  lines.push('');
  const passing = payload.results.filter((result) => result.gate.passed);
  const verdictLine = passing.length
    ? `Hard Pass Gate 通过 ${passing.length} 组：${passing.map((result) => `\`${result.id}\``).join('、')}。`
    : `Hard Pass Gate 通过 **0 组**。以下 Top 5 按“门禁通过项数 → 样本缺口 → OOS 净均值”排序，仅代表最接近通过，不代表可上线。`;
  lines.push(`- ${verdictLine}`);
  lines.push('- 所有信号均在 `t` 收盘确认并于 `t+1` 开盘入场；IS/OOS 分开模拟，跨块末持仓按未平仓剔除。');
  lines.push('- 基准成本为单边 8 bps（5 bps taker + 3 bps 滑点），另算单边 5 bps、12 bps；资金费按 manifest 真实均值 × 持仓小时 / 8 扣除。');
  lines.push('- 同一根 K 线止损/止盈同触一律先止损；跳空击穿止损按该根开盘价成交。');
  lines.push('- `Ex-Top2` 为剔除 OOS 盈利最大的两笔后的剩余净均值；跨标的覆盖统计 OOS 净期望为正的标的数。');
  lines.push('');
  lines.push('## 数据与切分');
  lines.push('');
  lines.push('| 标的 | 周期 | 总 bars | 全样本起 | 全样本止 | warmup | IS 起 | IS 止 | IS bars | OOS 起 | OOS 止 | OOS bars | 缓存 | 提取/读取秒 | funding bps/8h |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const dataset of payload.datasets) {
    lines.push(
      `| ${dataset.symbol} | ${dataset.interval} | ${dataset.bars} | ${dateTime(dataset.firstTime)} | ${dateTime(dataset.lastTime)} | ` +
      `${dataset.warmupIndex} | ${dateTime(dataset.is.startTime)} | ${dateTime(dataset.is.endTime)} | ${dataset.is.bars} | ` +
      `${dateTime(dataset.oos.startTime)} | ${dateTime(dataset.oos.endTime)} | ${dataset.oos.bars} | ${dataset.cacheHit ? 'hit' : 'miss'} | ` +
      `${dataset.cacheSeconds.toFixed(2)} | ${dataset.fundingBps8h.toFixed(4)} |`,
    );
  }
  lines.push('');
  lines.push('| 标的 | funding 样本 | 均值 bps/8h | 中位数 | P10 | P90 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const funding of payload.funding) {
    lines.push(`| ${funding.symbol} | ${funding.count} | ${num(funding.meanBps, 4)} | ${num(funding.medianBps, 4)} | ${num(funding.p10Bps, 4)} | ${num(funding.p90Bps, 4)} |`);
  }
  lines.push('');
  lines.push('## 四大策略族 Pooled 表现');
  lines.push('');
  lines.push('每个策略族展示按门禁接近度选出的最佳变体；`净均值` 使用单边 8 bps + 真实 funding。');
  lines.push('');
  lines.push('| 周期 | 策略族 | 变体数 | 最佳变体 | IS 笔数 | IS 净均值 | IS PF | OOS 笔数 | OOS 净均值 | OOS PF | OOS Sharpe | OOS MDD | Ex-Top2 | 正标的数 | 门禁 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const summary of payload.familySummary) {
    const best = summary.best;
    lines.push(
      `| ${summary.interval} | ${summary.family} | ${summary.variants} | \`${best.id}\` | ${best.inSample.completed} | ` +
      `${pct(best.inSample.netMeanPct)} | ${pf(best.inSample)} | ${best.outOfSample.completed} | ` +
      `${pct(best.outOfSample.netMeanPct)} | ${pf(best.outOfSample)} | ${num(best.outOfSample.sharpeAnnualized)} | ` +
      `${pct(best.outOfSample.maxDrawdownPct, 2)} | ${pct(best.outOfSample.exTop2NetMeanPct)} | ` +
      `${best.gate.positiveOosSymbols}/${best.symbols.length} | ${best.gate.passed ? 'PASS' : `FAIL(${best.gate.passedCount}/9)`} |`,
    );
  }
  lines.push('');
  lines.push('## S3 vs S2 配对 Alpha Lift');
  lines.push('');
  lines.push('对应关系为相同周期、相同 `N`、相同退出方式；S2 使用无过滤对照，S3 叠加“4h/1d 缠论方向不反向 + 价格不在 activeCenter 内部”。');
  lines.push('');
  lines.push('| 周期 | N | 退出 | S2 OOS 净均值 | S3 OOS 净均值 | S3-S2 Lift | S2 门禁 | S3 门禁 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const row of payload.alphaLift) {
    lines.push(
      `| ${row.interval} | ${row.donchianN} | ${row.exitMode} | ${pct(row.s2OosNetMeanPct)} | ` +
      `${pct(row.s3OosNetMeanPct)} | ${pct(row.liftPct)} | ${row.s2GatePassed ? 'PASS' : 'FAIL'} | ${row.s3GatePassed ? 'PASS' : 'FAIL'} |`,
    );
  }
  lines.push('');
  lines.push('## Top 5（通过或最接近 Hard Pass Gate）');
  lines.push('');
  lines.push('| 排名 | 结果 ID | IS 笔数 | IS 净均值 | IS PF | OOS 笔数 | OOS 净均值 | OOS PF | OOS Sharpe | OOS MDD | 5 bps | 12 bps | Ex-Top2 | 正标的 | 通过项 | 失败项 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  payload.top5.forEach((result, index) => {
    lines.push(
      `| ${index + 1} | \`${result.id}\` | ${result.inSample.completed} | ${pct(result.inSample.netMeanPct)} | ` +
      `${pf(result.inSample)} | ${result.outOfSample.completed} | ${pct(result.outOfSample.netMeanPct)} | ` +
      `${pf(result.outOfSample)} | ${num(result.outOfSample.sharpeAnnualized)} | ${pct(result.outOfSample.maxDrawdownPct, 2)} | ` +
      `${pct(result.outOfSample.net5BpsMeanPct)} | ${pct(result.outOfSample.net12BpsMeanPct)} | ` +
      `${pct(result.outOfSample.exTop2NetMeanPct)} | ${result.gate.positiveOosSymbols}/${result.symbols.length} | ` +
      `${result.gate.passedCount}/9 | ${result.gate.failedKeys.length ? result.gate.failedKeys.join(', ') : '-'} |`,
    );
  });
  lines.push('');
  lines.push('### Top 5 三标的分项（OOS）');
  lines.push('');
  lines.push('| 排名 | 标的 | 笔数 | 净均值 8 bps | PF | Sharpe | MDD | Ex-Top2 | 5 bps | 12 bps |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  payload.top5.forEach((result, index) => {
    for (const symbol of result.symbols) {
      lines.push(
        `| ${index + 1} | ${symbol.symbol} | ${symbol.outOfSample.completed} | ${pct(symbol.outOfSample.netMeanPct)} | ` +
        `${pf(symbol.outOfSample)} | ${num(symbol.outOfSample.sharpeAnnualized)} | ${pct(symbol.outOfSample.maxDrawdownPct, 2)} | ` +
        `${pct(symbol.outOfSample.exTop2NetMeanPct)} | ${pct(symbol.outOfSample.net5BpsMeanPct)} | ${pct(symbol.outOfSample.net12BpsMeanPct)} |`,
      );
    }
  });
  lines.push('');
  lines.push('## 全部 30 组 × 周期结果');
  lines.push('');
  for (const interval of payload.args.intervals) {
    lines.push(`### ${interval}`);
    lines.push('');
    lines.push('| 策略族 | 变体 | IS n | IS 净均值 | IS PF | OOS n | OOS 净均值 | OOS PF | OOS Sharpe | OOS MDD | Ex-Top2 | 正标的 | 门禁 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const result of payload.results.filter((row) => row.interval === interval).sort(compareForReport)) {
      lines.push(
        `| ${result.family} | \`${result.id}\` | ${result.inSample.completed} | ${pct(result.inSample.netMeanPct)} | ` +
        `${pf(result.inSample)} | ${result.outOfSample.completed} | ${pct(result.outOfSample.netMeanPct)} | ` +
        `${pf(result.outOfSample)} | ${num(result.outOfSample.sharpeAnnualized)} | ${pct(result.outOfSample.maxDrawdownPct, 2)} | ` +
        `${pct(result.outOfSample.exTop2NetMeanPct)} | ${result.gate.positiveOosSymbols}/${result.symbols.length} | ` +
        `${result.gate.passed ? 'PASS' : `FAIL(${result.gate.passedCount}/9)`} |`,
      );
    }
    lines.push('');
  }
  lines.push('## 口径与限制');
  lines.push('');
  lines.push('- 逐 bar 结构快照使用长度不超过 800 的已收盘前缀调用 `analyze()`；`latestSegDir`、`activeCenter`、`lastBrokenCenter` 均只取当前前缀内已确认结果。');
  lines.push('- 1h 的上一周期为 4h，4h 的上一周期为 1d；大周期 candles 只有在完整结束且对当前主周期已可用时才进入 EMA/缠论方向。');
  lines.push('- 移动止损只向有利方向收紧，并在产生该更新 K 线的下一根 K 线生效；持仓期最高/最低价从入场 K 线起累计。');
  lines.push('- Donchian half 的退出信号在收盘确认，下一根开盘成交；ATR trailing stop 在盘中触及即按止损价成交，跳空按开盘价成交。');
  lines.push('- 统计不按每标的独立资金曲线等权合并；Pooled 是同一单位名义下按交易时间合并的事件口径，OOS Sharpe 使用逐笔净收益均值/标准差 × sqrt(年交易笔数)。');
  lines.push('- 数据源为 Phase 0 的 Binance 现货研究快照；资金费来自 manifest 的真实 8h 合约均值。该结果不等同于可执行生产策略，也不证明未来收益。');
  lines.push('');
  return lines.join('\n');
}

async function runPhase2(argv: string[]): Promise<void> {
  const started = performance.now();
  const args = parseArgs(argv);
  await mkdir(args.chanCache, { recursive: true });
  await mkdir(args.reports, { recursive: true });
  const manifest = JSON.parse(await readFile(join(args.cache, 'manifest.json'), 'utf8')) as {
    funding?: Array<{
      symbol: string;
      count: number;
      meanBps: number;
      medianBps: number;
      p10Bps: number;
      p90Bps: number;
    }>;
  };
  const fundingRows = manifest.funding ?? [];
  const fundingBySymbol = new Map(fundingRows.map((row) => [row.symbol, row]));
  const configs = makeConfigs();
  const datasets: LoadedDataset[] = [];
  for (const symbol of args.symbols) {
    const funding = fundingBySymbol.get(symbol);
    if (!funding || !Number.isFinite(funding.meanBps)) {
      throw new Error(`Missing finite funding mean for ${symbol} in manifest.json`);
    }
    for (const interval of args.intervals) {
      datasets.push(await loadDataset(args, symbol, interval, funding.meanBps));
    }
  }

  const allResults: StrategyResult[] = [];
  for (const interval of args.intervals) {
    const intervalDatasets = datasets.filter((dataset) => dataset.interval === interval);
    if (!intervalDatasets.length) continue;
    for (const config of configs) {
      const tradesBySymbol = new Map<string, SimulationOutputsWithTrades>();
      for (const dataset of intervalDatasets) {
        const inSample = simulateBlock(config, dataset, blockFor(dataset, 'IS'));
        const outOfSample = simulateBlock(config, dataset, blockFor(dataset, 'OOS'));
        tradesBySymbol.set(dataset.symbol, {
          inSample: inSample.trades,
          outOfSample: outOfSample.trades,
          inSampleMeta: inSample,
          outOfSampleMeta: outOfSample,
        });
      }
      const result = resultForWithMeta(config, interval, intervalDatasets, tradesBySymbol);
      allResults.push(result);
      console.log(
        `[phase2] result ${result.id} IS=${result.inSample.completed} OOS=${result.outOfSample.completed} ` +
        `OOS(net=${pct(result.outOfSample.netMeanPct)}) gate=${result.gate.passed ? 'PASS' : `FAIL(${result.gate.passedCount}/9)`}`,
      );
    }
  }
  const ranked = [...allResults].sort(compareForReport);
  const top5 = ranked.slice(0, 5);
  const runtimeSeconds = (performance.now() - started) / 1000;
  const datasetSummaries: DatasetSummary[] = datasets.map((dataset) => ({
    symbol: dataset.symbol,
    interval: dataset.interval,
    bars: dataset.candles.length,
    firstTime: dataset.candles[0]?.time ?? 0,
    lastTime: dataset.candles.at(-1)?.time ?? 0,
    warmupIndex: dataset.warmupIndex,
    splitIndex: dataset.splitIndex,
    is: blockFor(dataset, 'IS'),
    oos: blockFor(dataset, 'OOS'),
    cachePath: dataset.cachePath,
    cacheHit: dataset.cacheHit,
    cacheSeconds: dataset.cacheSeconds,
    fundingBps8h: dataset.fundingBps8h,
    snapshots: dataset.snapshots.size,
  }));
  const payload = {
    schema: REPORT_SCHEMA,
    generatedAt: new Date().toISOString(),
    runtimeSeconds: Number(runtimeSeconds.toFixed(3)),
    args: {
      ...args,
      symbols: args.symbols,
      intervals: args.intervals,
      warmupFraction: WARMUP_FRACTION,
      oosRatio: OOS_RATIO,
      baseCostBpsPerSide: BASE_COST_BPS,
      costSensitivityBpsPerSide: TEST_COST_BPS,
      cooldownBars: COOLDOWN_BARS,
    },
    method: {
      signalToEntry: 'next-open',
      pessimisticIntrabar: true,
      funding: 'manifest meanBps x holdingHours / 8',
      analysisWindow: args.window,
      structureCache: 'outputs/phase2-chan-cache/<SYMBOL>-<INTERVAL>.json',
      higherDirection: '1h -> 4h complete bars; 4h -> 1d complete bars',
      pooled: 'one-unit notional event aggregation across symbols',
    },
    funding: fundingRows,
    datasets: datasetSummaries,
    results: allResults.map(exportResult),
    familySummary: bestByFamily(allResults, args.intervals).map((row) => ({
      ...row,
      best: exportResult(row.best),
    })),
    alphaLift: alphaLift(allResults, args.intervals),
    top5: top5.map(exportResult),
    gateSummary: {
      total: allResults.length,
      passed: allResults.filter((result) => result.gate.passed).length,
      passingIds: allResults.filter((result) => result.gate.passed).map((result) => result.id),
    },
  };
  const jsonPath = join(args.reports, 'phase2-trend-strategy.json');
  const markdownPath = join(args.reports, 'phase2-trend-strategy.md');
  await writeFile(jsonPath, JSON.stringify(payload, null, 2), 'utf8');
  await writeFile(markdownPath, renderMarkdown({
    generatedAt: payload.generatedAt,
    runtimeSeconds,
    args,
    datasets: datasetSummaries,
    funding: fundingRows,
    results: allResults,
    familySummary: payload.familySummary,
    alphaLift: payload.alphaLift,
    top5,
  }), 'utf8');
  console.log(`[phase2] report markdown: ${markdownPath}`);
  console.log(`[phase2] report json: ${jsonPath}`);
  console.log(`[phase2] completed in ${runtimeSeconds.toFixed(1)}s; gate passed=${allResults.filter((result) => result.gate.passed).length}/${allResults.length}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runPhase2(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
}
