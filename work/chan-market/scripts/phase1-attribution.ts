/**
 * Phase 1 attribution research. This is intentionally a standalone research
 * script: it does not change production strategy or execution defaults.
 *
 *   node --experimental-strip-types scripts/phase1-attribution.ts \
 *     [--cache <phase0-cache>] [--obs-cache <dir>] [--reports <dir>] \
 *     [--symbols BTCUSDT,ETHUSDT,SOLUSDT] [--intervals 1h,4h] \
 *     [--window 800] [--limit-bars 0] [--refresh-obs] [--allow-estimated]
 *
 * Observation snapshots are frozen to outputs/phase1-obs-cache so the costly
 * analyze() pass can be reused by execution, attribution and grid experiments.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

import { analyze } from '../lib/chan.ts';
import { buildForecast } from '../lib/forecast.ts';
import { freezeValidationForecast, validationClosedBars, type FrozenForecastObservation } from '../lib/forecast-validation.ts';
import { deriveHigherFromPrimary } from '../lib/higher-from-primary.ts';
import type { Analysis, Candle, Interval, MarketData, StructureLine } from '../lib/market-types.ts';
import { candleAvailableAt } from '../lib/timeframe-context.ts';

const EXTRACTOR_VERSION = 'phase1-attribution-observations-v1';
const CACHE_SCHEMA = 'phase1-observation-cache-v1';
const REPORT_SCHEMA = 'phase1-attribution-v1';
const DEFAULT_CACHE = 'F:\\codex_project\\deepdeek工作区\\trend-workbench\\outputs\\phase0-cache';
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = resolve(SCRIPT_DIR, '../../..');

type EntryModel = 'confirmed_market' | 'unconfirmed_limit_live';
type ExitMode = 'TP1_STRUCT' | 'TP2_STRUCT' | 'FIXED_2R' | 'FIXED_3R' | 'SPLIT_BE';
type FilterPreset = 'F0_ALL' | 'F1_TREND_NO_COUNTER' | 'F2_STRONG_ANCHOR' | 'F3_ALIGNED_SEG';
type SplitLabel = 'IS' | 'OOS';
type RegimeState = 'trend' | 'range' | 'transition' | 'volatile' | 'insufficient';
type TimeframeStatus = 'aligned' | 'mixed' | 'countertrend' | 'unavailable';
type ConfluenceStatus = 'aligned' | 'mixed' | 'opposed' | 'insufficient' | 'none';
type SegmentAligned = boolean | null;
type PriceVsCenter = 'ABOVE' | 'INSIDE' | 'BELOW' | 'NONE';

interface Args {
  cache: string;
  obsCache: string;
  reports: string;
  symbols: string[];
  intervals: Interval[];
  window: number;
  limitBars: number;
  refreshObs: boolean;
  allowEstimated: boolean;
}

interface Phase1Observation {
  id: string;
  publicationIndex: number;
  publishedAt: number;
  referencePrice: number;
  atr14: number;
  vol: number;
  side: 'long' | 'short';
  kind: 'pullback' | 'rebound' | 'breakout' | 'breakdown';
  anchorSource: 'confirmed-center' | 'confirmed-stroke' | 'confirmed-fractal' | 'atr-reference';
  anchorPrice: number;
  anchorEstimated: boolean;
  zoneLow: number;
  zoneHigh: number;
  triggerPrice: number;
  triggerRule: 'close-above' | 'close-below' | 'touch-then-close-above' | 'touch-then-close-below';
  invalidationPrice: number;
  tp1: number;
  tp2: number;
  tp1Estimated: boolean;
  tp2Estimated: boolean;
  regimeState: RegimeState;
  adx: number | null;
  atrPct: number | null;
  regimeDirection: 'long' | 'short' | 'neutral';
  higherDirection: 'long' | 'short' | 'neutral';
  timeframeStatus: TimeframeStatus;
  confluenceStatus: ConfluenceStatus;
  biasScore: number;
  segmentAligned: SegmentAligned;
  priceVsCenter: PriceVsCenter;
}

interface ObservationCacheFile {
  schema: typeof CACHE_SCHEMA;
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
    skipCalibration: true;
    skipTradePlans: true;
  };
  observations: Phase1Observation[];
}

interface LoadedDataset {
  symbol: string;
  interval: Interval;
  primary: MarketData;
  candles: Candle[];
  warmupIndex: number;
  splitIndex: number;
  replayableEndIndex: number;
  observations: Phase1Observation[];
  cachePath: string;
  cacheHit: boolean;
  fundingBps8h: number;
}

interface BlockRange {
  label: SplitLabel;
  startIndex: number;
  endIndex: number;
  startTime: number;
  endTime: number;
}

interface TradeStats {
  completed: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  grossMeanPct: number | null;
  netMeanPct: number | null;
  netMeanR: number | null;
  profitFactor: number | null;
  sharpeAnnualized: number | null;
  maxDrawdownPct: number | null;
}

interface RawTrade {
  observation: Phase1Observation;
  entryModel: EntryModel;
  stopMult: number;
  exitMode: ExitMode;
  status: 'no-entry' | 'open' | 'closed';
  reason: string;
  entryIndex?: number;
  entryPrice?: number;
  exitIndex?: number;
  exitReason?: string;
  grossReturnPct?: number;
  netReturnPct?: number;
  netR?: number;
  holdingHours?: number;
}

interface LifecycleTrade extends RawTrade {
  lifecycleStatus: 'not-entered' | 'accepted' | 'rejected-cooldown' | 'rejected-anchor' | 'rejected-overlap';
  lifecycleReason?: string;
}

interface StatsRow extends TradeStats {
  group: string;
  interval?: Interval;
  split: SplitLabel;
}

interface EntrySemanticsRow extends StatsRow {
  symbol: string;
  entryModel: EntryModel;
  exitMode: 'TP1_STRUCT' | 'TP2_STRUCT';
}

interface AttributionRow extends TradeStats {
  interval: Interval;
  split: SplitLabel;
  exitMode: 'TP1_STRUCT' | 'TP2_STRUCT';
  dimension: string;
  bucket: string;
}

interface GridRow {
  scope: 'pooled' | 'symbol';
  symbol: string;
  interval: Interval;
  filterPreset: FilterPreset;
  stopMult: number;
  exitMode: ExitMode;
  inSample: TradeStats;
  outOfSample: TradeStats;
  researchPass: boolean;
}

interface SimulationContext {
  dataset: LoadedDataset;
  block: BlockRange;
}

const ENTRY_MODELS: EntryModel[] = ['confirmed_market', 'unconfirmed_limit_live'];
const EXIT_MODES: ExitMode[] = ['TP1_STRUCT', 'TP2_STRUCT', 'FIXED_2R', 'FIXED_3R', 'SPLIT_BE'];
/** 0 = 原始 forecast.ts 几何（pullback/rebound=0.55*vol, breakout/breakdown=0.45*vol） */
const STOP_MULTS = [0, 1, 1.5, 2] as const;
const FILTER_PRESETS: FilterPreset[] = ['F0_ALL', 'F1_TREND_NO_COUNTER', 'F2_STRONG_ANCHOR', 'F3_ALIGNED_SEG'];
const INTERVAL_SECONDS: Partial<Record<Interval, number>> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '30m': 1800,
  '1h': 3600,
  '4h': 14400,
  '1d': 86400,
  '1w': 604800,
};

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
    if (!['1h', '4h'].includes(interval)) throw new Error(`Unsupported interval for Phase 1: ${interval}`);
  }
  const window = Number(flags.get('window') ?? '800');
  const limitBars = Number(flags.get('limit-bars') ?? '0');
  if (!Number.isInteger(window) || window <= 0) throw new Error('--window must be a positive integer.');
  if (!Number.isInteger(limitBars) || limitBars < 0) throw new Error('--limit-bars must be a non-negative integer.');
  return {
    cache: resolve(flags.get('cache') ?? DEFAULT_CACHE),
    obsCache: resolve(flags.get('obs-cache') ?? join(WORKSPACE_ROOT, 'outputs', 'phase1-obs-cache')),
    reports: resolve(flags.get('reports') ?? join(WORKSPACE_ROOT, 'work', 'trade-engine', 'reports')),
    symbols: list(flags.get('symbols'), ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']),
    intervals,
    window,
    limitBars,
    refreshObs: flags.get('refresh-obs') === 'true',
    allowEstimated: flags.get('allow-estimated') === 'true',
  };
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

function atrAt(candles: readonly Candle[], endIndex: number, period = 14): number {
  const from = Math.max(1, endIndex - period + 1);
  const ranges: number[] = [];
  for (let index = from; index <= endIndex; index += 1) {
    const bar = candles[index];
    const previous = candles[index - 1];
    if (!bar || !previous) continue;
    ranges.push(Math.max(bar.high - bar.low, Math.abs(bar.high - previous.close), Math.abs(bar.low - previous.close)));
  }
  return mean(ranges) ?? 0;
}

function intervalSeconds(interval: Interval): number {
  return INTERVAL_SECONDS[interval] ?? 3600;
}

function sameBlock(left: BlockRange, right: BlockRange): boolean {
  return left.label === right.label && left.startIndex === right.startIndex && left.endIndex === right.endIndex;
}

function dataGap(data: MarketData, previous: Candle, next: Candle): boolean {
  if (!previous || !next) return true;
  return next.time - previous.time > intervalSeconds(data.interval) + 1;
}

function blockFor(dataset: LoadedDataset, label: SplitLabel): BlockRange {
  const startIndex = label === 'IS' ? dataset.warmupIndex : dataset.splitIndex;
  const endIndex = label === 'IS' ? dataset.splitIndex - 1 : dataset.replayableEndIndex;
  return {
    label,
    startIndex,
    endIndex,
    startTime: dataset.candles[startIndex]?.time ?? 0,
    endTime: dataset.candles[endIndex]?.time ?? 0,
  };
}

function latestConfirmedSegment(analysis: Analysis, lastLocalIndex: number): StructureLine | null {
  let latest: StructureLine | null = null;
  for (const segment of analysis.segments) {
    if (!segment.confirmed || segment.confirmedAt > lastLocalIndex) continue;
    if (!latest || segment.to.index > latest.to.index || (segment.to.index === latest.to.index && segment.confirmedAt > latest.confirmedAt)) {
      latest = segment;
    }
  }
  return latest;
}

function priceVsLatestActiveCenter(analysis: Analysis, lastLocalIndex: number, price: number): PriceVsCenter {
  const centers = analysis.centers
    .filter((center) => center.status === 'active' && center.endIndex <= lastLocalIndex)
    .sort((left, right) => right.endIndex - left.endIndex);
  const center = centers[0];
  if (!center) return 'NONE';
  if (price > center.high) return 'ABOVE';
  if (price < center.low) return 'BELOW';
  return 'INSIDE';
}

function toPhase1Observation(
  observation: FrozenForecastObservation,
  atr14: number,
  forecast: ReturnType<typeof buildForecast>,
  analysis: Analysis,
  localLastIndex: number,
): Phase1Observation | null {
  const side = observation.forecast;
  const vol = forecast.buffer;
  if (vol === null || !Number.isFinite(vol) || vol <= 0) return null;
  const regime = forecast.regime;
  const latestSegment = latestConfirmedSegment(analysis, localLastIndex);
  const segmentAligned = latestSegment
    ? (side.side === 'long' && latestSegment.direction === 'up') || (side.side === 'short' && latestSegment.direction === 'down')
    : null;
  return {
    id: observation.id,
    publicationIndex: observation.publicationIndex,
    publishedAt: observation.publishedAt,
    referencePrice: observation.referencePrice,
    atr14,
    vol,
    side: side.side,
    kind: side.kind,
    anchorSource: side.anchor.source,
    anchorPrice: side.anchor.price,
    anchorEstimated: side.anchor.estimated,
    zoneLow: side.zoneLow,
    zoneHigh: side.zoneHigh,
    triggerPrice: side.triggerPrice,
    triggerRule: side.triggerRule,
    invalidationPrice: side.invalidationPrice,
    tp1: side.targets[0].price,
    tp2: side.targets[1].price,
    tp1Estimated: side.targets[0].estimated,
    tp2Estimated: side.targets[1].estimated,
    regimeState: regime?.status === 'ready' ? regime.state : 'insufficient',
    adx: regime?.status === 'ready' ? regime.adx : null,
    atrPct: regime?.status === 'ready' ? regime.atrPct : null,
    regimeDirection: regime?.status === 'ready' ? regime.direction : 'neutral',
    higherDirection:
      forecast.timeframeAssessment?.higherDirection ?? analysis.confluence?.higher.direction ?? 'neutral',
    timeframeStatus: forecast.timeframeAssessment?.status ?? 'unavailable',
    confluenceStatus: analysis.confluence?.[side.side]?.status ?? 'none',
    biasScore: side.side === 'long' ? analysis.bias.long : analysis.bias.short,
    segmentAligned,
    priceVsCenter: priceVsLatestActiveCenter(analysis, localLastIndex, observation.referencePrice),
  };
}

function cacheIdentityMatches(
  cache: ObservationCacheFile,
  args: Args,
  data: MarketData,
  candles: readonly Candle[],
  warmupIndex: number,
  splitIndex: number,
): boolean {
  return cache.schema === CACHE_SCHEMA
    && cache.extractorVersion === EXTRACTOR_VERSION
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

async function extractObservations(
  args: Args,
  data: MarketData,
  candles: Candle[],
  warmupIndex: number,
  splitIndex: number,
  cachePath: string,
): Promise<ObservationCacheFile> {
  const started = performance.now();
  const observations: Phase1Observation[] = [];
  const seen = new Set<string>();
  const replayableEndIndex = candles.length - 1;
  for (let index = warmupIndex; index <= replayableEndIndex; index += 1) {
    const windowStart = Math.max(0, index - args.window + 1);
    const prefix = candles.slice(windowStart, index + 1);
    const asOf = candleAvailableAt(candles[index], data.instrument.market, data.interval, data.source);
    const snapshot: MarketData = { ...data, candles: prefix, asOf: new Date(asOf * 1000).toISOString() };
    const higher = deriveHigherFromPrimary(snapshot);
    const context = {
      market: data.instrument.market,
      symbol: data.instrument.symbol,
      interval: data.interval,
      source: data.source,
      adjustment: data.adjustment,
    };
    const analysis = analyze(prefix, {
      penMode: 'new',
      skipCalibration: true,
      skipTradePlans: true,
      context: {
        ...context,
        higher: higher
          ? { interval: higher.interval, status: 'ready' as const, data: higher }
          : { interval: null, status: 'none' as const },
      },
    });
    const forecast = buildForecast(prefix, analysis, { ...context, asOf });
    const frozen = freezeValidationForecast(forecast, index, 1, analysis.ruleVersion);
    if (!frozen || seen.has(frozen.id)) continue;
    seen.add(frozen.id);
    const observation = toPhase1Observation(frozen, atrAt(candles, index), forecast, analysis, prefix.length - 1);
    if (observation) observations.push(observation);
    if ((index - warmupIndex + 1) % 250 === 0 || index === replayableEndIndex) {
      const elapsed = ((performance.now() - started) / 1000).toFixed(1);
      console.log(
        `[phase1] extract ${data.instrument.symbol} ${data.interval} ` +
          `${index - warmupIndex + 1}/${replayableEndIndex - warmupIndex + 1} frozen=${observations.length} ${elapsed}s`,
      );
    }
  }
  return {
    schema: CACHE_SCHEMA,
    extractorVersion: EXTRACTOR_VERSION,
    generatedAt: new Date().toISOString(),
    source: {
      file: cachePath,
      symbol: data.instrument.symbol,
      interval: data.interval,
      asOf: data.asOf,
      closedBars: candles.length,
      firstTime: candles[0]?.time ?? null,
      lastTime: candles.at(-1)?.time ?? null,
      requestedLimitBars: args.limitBars,
    },
    method: {
      warmupFraction: 0.4,
      oosRatio: 0.3,
      analysisWindow: args.window,
      warmupIndex,
      splitIndex,
      replayableEndIndex,
      penMode: 'new',
      skipCalibration: true,
      skipTradePlans: true,
    },
    observations,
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
  if (args.limitBars > 0 && primary.candles.length > args.limitBars) {
    primary.candles = primary.candles.slice(-args.limitBars);
  }
  const data: MarketData = { ...primary, candles: primary.candles.map((bar) => ({ ...bar })) };
  const candles = validationClosedBars(data);
  if (candles.length < 200) throw new Error(`${symbol} ${interval}: too few closed candles (${candles.length}).`);
  const warmupIndex = Math.max(60, Math.floor(candles.length * 0.4));
  const replayableEndIndex = candles.length - 1;
  if (replayableEndIndex - warmupIndex < 60) throw new Error(`${symbol} ${interval}: too few post-warmup bars.`);
  const splitIndex = warmupIndex + Math.floor((replayableEndIndex - warmupIndex + 1) * 0.7);
  const cachePath = join(args.obsCache, `${symbol}-${interval}.json`);
  let cache: ObservationCacheFile | null = null;
  let cacheHit = false;
  if (!args.refreshObs) {
    try {
      const parsed = JSON.parse(await readFile(cachePath, 'utf8')) as ObservationCacheFile;
      if (cacheIdentityMatches(parsed, args, data, candles, warmupIndex, splitIndex)) {
        cache = parsed;
        cacheHit = true;
      }
    } catch {
      cache = null;
    }
  }
  if (!cache) {
    console.log(`[phase1] cache miss ${symbol} ${interval}; extracting frozen observations`);
    cache = await extractObservations(args, data, candles, warmupIndex, splitIndex, sourcePath);
    await writeFile(cachePath, JSON.stringify(cache), 'utf8');
  } else {
    console.log(`[phase1] cache hit ${symbol} ${interval}: observations=${cache.observations.length}`);
  }
  return {
    symbol,
    interval,
    primary: data,
    candles,
    warmupIndex,
    splitIndex,
    replayableEndIndex,
    observations: cache.observations,
    cachePath,
    cacheHit,
    fundingBps8h,
  };
}

function effectiveStop(observation: Phase1Observation, stopMult: number): number {
  if (stopMult <= 0) return observation.invalidationPrice;
  return observation.side === 'long'
    ? observation.anchorPrice - stopMult * observation.vol
    : observation.anchorPrice + stopMult * observation.vol;
}

function stopTouched(bar: Candle, side: 'long' | 'short', stop: number): boolean {
  return side === 'long' ? bar.low <= stop : bar.high >= stop;
}

function gapThroughStop(bar: Candle, side: 'long' | 'short', stop: number): boolean {
  return side === 'long' ? bar.open <= stop : bar.open >= stop;
}

function targetTouched(bar: Candle, side: 'long' | 'short', target: number): boolean {
  return side === 'long' ? bar.high >= target : bar.low <= target;
}

function triggerCondition(
  observation: Phase1Observation,
  bar: Candle,
  previousClose: number,
): boolean {
  const buy = observation.side === 'long';
  const touched = buy ? bar.low <= observation.zoneHigh : bar.high >= observation.zoneLow;
  if (observation.triggerRule.startsWith('touch-then')) {
    return touched && (buy ? bar.close >= observation.triggerPrice : bar.close <= observation.triggerPrice);
  }
  return buy
    ? previousClose < observation.triggerPrice && bar.close >= observation.triggerPrice
    : previousClose > observation.triggerPrice && bar.close <= observation.triggerPrice;
}

function holdingHours(dataset: LoadedDataset, entryIndex: number, exitIndex: number): number {
  return Math.max(1, (exitIndex - entryIndex + 1) * intervalSeconds(dataset.interval) / 3600);
}

function fundingCostPct(fundingBps8h: number, hours: number): number {
  return (fundingBps8h / 10000) * (hours / 8) * 100;
}

function closePct(
  side: 'long' | 'short',
  entryPrice: number,
  exitPrice: number,
): number {
  const sign = side === 'long' ? 1 : -1;
  return (sign * (exitPrice - entryPrice) / entryPrice) * 100;
}

function withCosts(
  observation: Phase1Observation,
  dataset: LoadedDataset,
  entryIndex: number,
  entryPrice: number,
  exitIndex: number,
  legs: Array<{ weight: number; exitPrice: number }>,
): Pick<RawTrade, 'grossReturnPct' | 'netReturnPct' | 'holdingHours'> {
  const sign = observation.side === 'long' ? 1 : -1;
  const oneSide = 8 / 10000;
  const entryExecution = entryPrice * (1 + sign * oneSide);
  const grossReturnPct = legs.reduce(
    (sum, leg) => sum + leg.weight * closePct(observation.side, entryPrice, leg.exitPrice),
    0,
  );
  const netPriceReturnPct = legs.reduce((sum, leg) => {
    const exitExecution = leg.exitPrice * (1 - sign * oneSide);
    return sum + leg.weight * closePct(observation.side, entryExecution, exitExecution);
  }, 0);
  const hours = holdingHours(dataset, entryIndex, exitIndex);
  const netReturnPct = netPriceReturnPct - fundingCostPct(dataset.fundingBps8h, hours);
  return {
    grossReturnPct,
    netReturnPct,
    holdingHours: hours,
  };
}

interface ExitResolution {
  status: 'closed' | 'open' | 'data-gap';
  reason: string;
  exitIndex?: number;
  exitReason?: string;
  legs?: Array<{ weight: number; exitPrice: number }>;
}

function resolveSingleTargetExit(
  context: SimulationContext,
  observation: Phase1Observation,
  entryIndex: number,
  entryPrice: number,
  stopPrice: number,
  targetPrice: number,
): ExitResolution {
  const side = observation.side;
  for (let index = entryIndex; index <= context.block.endIndex; index += 1) {
    const bar = context.dataset.candles[index];
    if (!bar) break;
    if (index > entryIndex && dataGap(context.dataset.primary, context.dataset.candles[index - 1], bar)) {
      return { status: 'data-gap', reason: 'post-entry data gap' };
    }
    const gapStop = gapThroughStop(bar, side, stopPrice);
    const stopped = stopTouched(bar, side, stopPrice);
    const targeted = targetTouched(bar, side, targetPrice);
    if (!stopped && !targeted) continue;
    if (stopped) {
      // Any same-bar stop/target ambiguity is resolved pessimistically as stop.
      const rawExit = gapStop ? bar.open : stopPrice;
      return {
        status: 'closed',
        reason: gapStop ? 'same-bar or gap stop resolved first' : 'stop resolved first',
        exitIndex: index,
        exitReason: gapStop ? 'gap-stop' : 'stop',
        legs: [{ weight: 1, exitPrice: rawExit }],
      };
    }
    return {
      status: 'closed',
      reason: 'target reached; favorable gaps receive no price improvement',
      exitIndex: index,
      exitReason: 'target',
      legs: [{ weight: 1, exitPrice: targetPrice }],
    };
  }
  return { status: 'open', reason: 'not resolved before block end' };
}

function resolveSplitExit(
  context: SimulationContext,
  observation: Phase1Observation,
  entryIndex: number,
  entryPrice: number,
  initialStop: number,
): ExitResolution {
  const side = observation.side;
  const sign = side === 'long' ? 1 : -1;
  const risk = Math.abs(entryPrice - initialStop);
  if (!(risk > 0)) return { status: 'open', reason: 'non-positive risk' };
  const firstTarget = entryPrice + sign * 1.5 * risk;
  const secondTarget = entryPrice + sign * 3 * risk;
  let firstHit = false;
  let firstHitIndex = -1;
  let firstExitPrice = Number.NaN;
  for (let index = entryIndex; index <= context.block.endIndex; index += 1) {
    const bar = context.dataset.candles[index];
    if (!bar) break;
    if (index > entryIndex && dataGap(context.dataset.primary, context.dataset.candles[index - 1], bar)) {
      return { status: 'data-gap', reason: 'post-entry data gap' };
    }
    const activeStop = firstHit && index > firstHitIndex ? entryPrice : initialStop;
    const gapStop = gapThroughStop(bar, side, activeStop);
    const stopped = stopTouched(bar, side, activeStop);
    const atFirst = targetTouched(bar, side, firstTarget);
    const atSecond = targetTouched(bar, side, secondTarget);
    if (!firstHit) {
      if (stopped) {
        const rawExit = gapStop ? bar.open : initialStop;
        return {
          status: 'closed',
          reason: 'initial stop before first partial',
          exitIndex: index,
          exitReason: gapStop ? 'gap-stop' : 'stop',
          legs: [{ weight: 1, exitPrice: rawExit }],
        };
      }
      if (atFirst) {
        firstHit = true;
        firstHitIndex = index;
        firstExitPrice = firstTarget;
        if (atSecond) {
          return {
            status: 'closed',
            reason: '1.5R and 3R both touched; stop was not touched',
            exitIndex: index,
            exitReason: 'split-targets',
            legs: [
              { weight: 0.5, exitPrice: firstExitPrice },
              { weight: 0.5, exitPrice: secondTarget },
            ],
          };
        }
      }
      continue;
    }
    if (stopped) {
      const rawExit = gapStop ? bar.open : activeStop;
      return {
        status: 'closed',
        reason: 'remaining half stopped after first partial',
        exitIndex: index,
        exitReason: gapStop ? 'gap-stop-after-partial' : 'stop-after-partial',
        legs: [
          { weight: 0.5, exitPrice: firstExitPrice },
          { weight: 0.5, exitPrice: rawExit },
        ],
      };
    }
    if (atSecond) {
      return {
        status: 'closed',
        reason: 'remaining half reached 3R',
        exitIndex: index,
        exitReason: 'split-targets',
        legs: [
          { weight: 0.5, exitPrice: firstExitPrice },
          { weight: 0.5, exitPrice: secondTarget },
        ],
      };
    }
  }
  return { status: 'open', reason: firstHit ? 'only first half resolved; remaining half censored' : 'split not resolved before block end' };
}

function resolveExit(
  context: SimulationContext,
  observation: Phase1Observation,
  entryIndex: number,
  entryPrice: number,
  stopPrice: number,
  exitMode: ExitMode,
): ExitResolution {
  if (exitMode === 'SPLIT_BE') {
    return resolveSplitExit(context, observation, entryIndex, entryPrice, stopPrice);
  }
  const sign = observation.side === 'long' ? 1 : -1;
  const target =
    exitMode === 'TP1_STRUCT'
      ? observation.tp1
      : exitMode === 'TP2_STRUCT'
        ? observation.tp2
        : entryPrice + sign * (exitMode === 'FIXED_2R' ? 2 : 3) * Math.abs(entryPrice - stopPrice);
  if (!(sign * (target - entryPrice) > 0)) {
    return { status: 'open', reason: 'exit target is not favorable from the actual entry' };
  }
  return resolveSingleTargetExit(context, observation, entryIndex, entryPrice, stopPrice, target);
}

function rawTradeBase(
  observation: Phase1Observation,
  entryModel: EntryModel,
  stopMult: number,
  exitMode: ExitMode,
  status: RawTrade['status'],
  reason: string,
): RawTrade {
  return { observation, entryModel, stopMult, exitMode, status, reason };
}

function completeTrade(
  context: SimulationContext,
  observation: Phase1Observation,
  entryModel: EntryModel,
  stopMult: number,
  exitMode: ExitMode,
  entryIndex: number,
  entryPrice: number,
  stopPrice: number,
): RawTrade {
  const resolution = resolveExit(context, observation, entryIndex, entryPrice, stopPrice, exitMode);
  if (resolution.status !== 'closed' || !resolution.legs) {
    return {
      ...rawTradeBase(observation, entryModel, stopMult, exitMode, 'open', resolution.reason),
      entryIndex,
      entryPrice,
    };
  }
  const account = withCosts(
    observation,
    context.dataset,
    entryIndex,
    entryPrice,
    resolution.exitIndex!,
    resolution.legs,
  );
  const stop = stopPrice;
  const riskPct = Math.abs(entryPrice - stop) / entryPrice * 100;
  return {
    ...rawTradeBase(observation, entryModel, stopMult, exitMode, 'closed', resolution.reason),
    entryIndex,
    entryPrice,
    exitIndex: resolution.exitIndex,
    exitReason: resolution.exitReason,
    grossReturnPct: account.grossReturnPct,
    netReturnPct: account.netReturnPct,
    netR: riskPct > 0 && account.netReturnPct !== undefined ? account.netReturnPct / riskPct : undefined,
    holdingHours: account.holdingHours,
  };
}

function simulateConfirmedMarket(
  context: SimulationContext,
  observation: Phase1Observation,
  stopMult: number,
  exitMode: ExitMode,
): RawTrade {
  const side = observation.side;
  const bars = context.dataset.candles;
  const stop = effectiveStop(observation, stopMult);
  const validStop = side === 'long' ? stop < observation.zoneLow : stop > observation.zoneHigh;
  if (!validStop) return rawTradeBase(observation, 'confirmed_market', stopMult, exitMode, 'no-entry', 'effective stop crossed entry zone');
  let previousClose = observation.referencePrice;
  let observed = 0;
  let triggerIndex = -1;
  for (let index = observation.publicationIndex + 1; index <= context.block.endIndex; index += 1) {
    const bar = bars[index];
    if (!bar) break;
    if (dataGap(context.dataset.primary, bars[index - 1], bar)) {
      return rawTradeBase(observation, 'confirmed_market', stopMult, exitMode, 'no-entry', 'data gap before confirmation');
    }
    observed += 1;
    const stopped = stopTouched(bar, side, stop);
    const firstTarget = targetTouched(bar, side, observation.tp1);
    const condition = triggerCondition(observation, bar, previousClose);
    const inside = bar.close >= observation.zoneLow && bar.close <= observation.zoneHigh;
    if (condition && (stopped || firstTarget)) {
      return rawTradeBase(observation, 'confirmed_market', stopMult, exitMode, 'no-entry', 'ambiguous confirmation bar');
    }
    if (stopped) return rawTradeBase(observation, 'confirmed_market', stopMult, exitMode, 'no-entry', 'invalidated before confirmation');
    if ((condition && !inside) || firstTarget) {
      return rawTradeBase(observation, 'confirmed_market', stopMult, exitMode, 'no-entry', 'missed confirmation or first target');
    }
    if (condition && inside) {
      triggerIndex = index;
      break;
    }
    if (observed >= 12) return rawTradeBase(observation, 'confirmed_market', stopMult, exitMode, 'no-entry', 'confirmation expired');
    previousClose = bar.close;
  }
  if (triggerIndex < 0) return rawTradeBase(observation, 'confirmed_market', stopMult, exitMode, 'no-entry', 'untriggered');
  const entryIndex = triggerIndex + 1;
  const entryBar = bars[entryIndex];
  if (!entryBar || entryIndex > context.block.endIndex) {
    return rawTradeBase(observation, 'confirmed_market', stopMult, exitMode, 'no-entry', 'no next bar');
  }
  if (dataGap(context.dataset.primary, bars[triggerIndex], entryBar)) {
    return rawTradeBase(observation, 'confirmed_market', stopMult, exitMode, 'no-entry', 'data gap at entry');
  }
  const sign = side === 'long' ? 1 : -1;
  // 与 forecast-validation.ts 一致：仅用单边滑点（3 bps）校验入场价是否落在冻结入场区内；
  // 5 bps 手续费属于现金成本，在 withCosts() 扣除，不应把合法开盘价挤出入场区。
  const entryWithSlip = entryBar.open * (1 + sign * 3 / 10000);
  if (entryWithSlip < observation.zoneLow || entryWithSlip > observation.zoneHigh) {
    return rawTradeBase(observation, 'confirmed_market', stopMult, exitMode, 'no-entry', 'next open outside entry zone');
  }
  const chaseThreshold = Math.min(0.25 * observation.atr14, 0.25 * Math.abs(observation.triggerPrice - stop));
  const deviation = Math.abs(entryBar.open - observation.triggerPrice);
  if (chaseThreshold > 0 && deviation > chaseThreshold) {
    return rawTradeBase(observation, 'confirmed_market', stopMult, exitMode, 'no-entry', 'chase limit breached');
  }
  return completeTrade(context, observation, 'confirmed_market', stopMult, exitMode, entryIndex, entryBar.open, stop);
}

function simulateUnconfirmedLimitLive(
  context: SimulationContext,
  observation: Phase1Observation,
  exitMode: ExitMode,
): RawTrade {
  if (!['pullback', 'rebound'].includes(observation.kind)) {
    return rawTradeBase(observation, 'unconfirmed_limit_live', 0, exitMode, 'no-entry', 'limit model only applies to pullback/rebound');
  }
  const bars = context.dataset.candles;
  const side = observation.side;
  const stop = observation.invalidationPrice;
  let observed = 0;
  for (let index = observation.publicationIndex + 1; index <= context.block.endIndex; index += 1) {
    const bar = bars[index];
    if (!bar) break;
    if (dataGap(context.dataset.primary, bars[index - 1], bar)) {
      return rawTradeBase(observation, 'unconfirmed_limit_live', 0, exitMode, 'no-entry', 'data gap during limit TTL');
    }
    observed += 1;
    const gapStop = gapThroughStop(bar, side, stop);
    const stopped = stopTouched(bar, side, stop);
    const touched =
      side === 'long' ? bar.low <= observation.triggerPrice : bar.high >= observation.triggerPrice;
    // 实盘挂着 GTC 限价单时，若同根 K 线既打穿 triggerPrice 又击穿止损（急跌接飞刀），
    // 限价单会被成交并立刻触发止损（真实 -1R 亏损），绝不是无损耗的 no-entry！
    if (touched && stopped) {
      const fillPrice = side === 'long'
        ? Math.min(bar.open, observation.triggerPrice)
        : Math.max(bar.open, observation.triggerPrice);
      const exitPrice = gapStop ? bar.open : stop;
      const account = withCosts(
        observation,
        context.dataset,
        index,
        fillPrice,
        index,
        [{ weight: 1, exitPrice }],
      );
      const riskPct = Math.abs(fillPrice - stop) / fillPrice * 100;
      return {
        ...rawTradeBase(observation, 'unconfirmed_limit_live', 0, exitMode, 'closed', 'same-bar limit fill and stop-out'),
        entryIndex: index,
        entryPrice: fillPrice,
        exitIndex: index,
        exitReason: gapStop ? 'gap-stop' : 'stop',
        grossReturnPct: account.grossReturnPct,
        netReturnPct: account.netReturnPct,
        netR: riskPct > 0 && account.netReturnPct !== undefined ? account.netReturnPct / riskPct : -1,
        holdingHours: account.holdingHours,
      };
    }
    if (stopped) {
      return rawTradeBase(observation, 'unconfirmed_limit_live', 0, exitMode, 'no-entry', 'invalidated before limit fill');
    }
    if (touched) {
      const fillPrice = side === 'long'
        ? Math.min(bar.open, observation.triggerPrice)
        : Math.max(bar.open, observation.triggerPrice);
      if (targetTouched(bar, side, observation.tp1)) {
        return rawTradeBase(observation, 'unconfirmed_limit_live', 0, exitMode, 'no-entry', 'ambiguous same-bar limit fill and target');
      }
      if (index + 1 > context.block.endIndex) {
        return {
          ...rawTradeBase(observation, 'unconfirmed_limit_live', 0, exitMode, 'open', 'filled on last bar of block'),
          entryIndex: index,
          entryPrice: fillPrice,
        };
      }
      return completeTrade(context, observation, 'unconfirmed_limit_live', 0, exitMode, index + 1, fillPrice, stop);
    }
    if (observed >= 12) {
      return rawTradeBase(observation, 'unconfirmed_limit_live', 0, exitMode, 'no-entry', 'GTC limit expired unfilled');
    }
  }
  return rawTradeBase(observation, 'unconfirmed_limit_live', 0, exitMode, 'no-entry', 'GTC limit unfilled at block end');
}

function keyOf(entryModel: EntryModel, stopMult: number, exitMode: ExitMode): string {
  return `${entryModel}|${stopMult}|${exitMode}`;
}

function simulateCandidates(
  context: SimulationContext,
  entryModel: EntryModel,
  stopMult: number,
  exitMode: ExitMode,
  allowEstimated: boolean,
): RawTrade[] {
  const observations = context.dataset.observations.filter(
    (observation) =>
      observation.publicationIndex >= context.block.startIndex &&
      observation.publicationIndex <= context.block.endIndex &&
      (allowEstimated || !observation.anchorEstimated),
  );
  return observations.map((observation) =>
    entryModel === 'confirmed_market'
      ? simulateConfirmedMarket(context, observation, stopMult, exitMode)
      : simulateUnconfirmedLimitLive(context, observation, exitMode),
  );
}

function presetAllows(preset: FilterPreset, observation: Phase1Observation): boolean {
  if (preset === 'F0_ALL') return true;
  if (preset === 'F1_TREND_NO_COUNTER') {
    return observation.regimeState === 'trend' && observation.timeframeStatus !== 'countertrend';
  }
  if (preset === 'F2_STRONG_ANCHOR') {
    return observation.anchorSource !== 'confirmed-fractal' && observation.timeframeStatus !== 'countertrend';
  }
  return (
    observation.timeframeStatus === 'aligned' &&
    observation.segmentAligned === true &&
    observation.regimeState !== 'range'
  );
}

function anchorKey(observation: Phase1Observation): string {
  return [
    observation.side,
    observation.kind,
    observation.anchorSource,
    observation.anchorPrice.toPrecision(10),
  ].join('|');
}

function applyLifecycle(candidates: RawTrade[], cooldownBars = 4): LifecycleTrade[] {
  const ordered = [...candidates].sort(
    (left, right) =>
      (left.entryIndex ?? Infinity) - (right.entryIndex ?? Infinity) ||
      left.observation.publicationIndex - right.observation.publicationIndex ||
      left.observation.id.localeCompare(right.observation.id),
  );
  const consumedAnchors = new Set<string>();
  let busyUntilIndex = -Infinity;
  let cooldownUntilIndex = -Infinity;
  return ordered.map((trade) => {
    if (trade.status === 'no-entry' || trade.entryIndex === undefined) {
      return { ...trade, lifecycleStatus: 'not-entered' };
    }
    if (trade.entryIndex <= cooldownUntilIndex) {
      return {
        ...trade,
        lifecycleStatus: 'rejected-cooldown',
        lifecycleReason: `entry within ${cooldownBars} bars after a stop`,
      };
    }
    const anchor = anchorKey(trade.observation);
    if (consumedAnchors.has(anchor)) {
      return {
        ...trade,
        lifecycleStatus: 'rejected-anchor',
        lifecycleReason: 'same structural anchor already traded',
      };
    }
    if (trade.entryIndex <= busyUntilIndex) {
      return {
        ...trade,
        lifecycleStatus: 'rejected-overlap',
        lifecycleReason: 'an accepted earlier position still occupied the instrument',
      };
    }
    consumedAnchors.add(anchor);
    if (trade.status === 'closed' && trade.exitIndex !== undefined) {
      busyUntilIndex = trade.exitIndex;
      if (trade.exitReason?.includes('stop')) cooldownUntilIndex = trade.exitIndex + cooldownBars;
    } else {
      busyUntilIndex = Infinity;
    }
    return { ...trade, lifecycleStatus: 'accepted' };
  });
}

function summarizeTrades(
  trades: readonly LifecycleTrade[],
  startTime: number,
  endTime: number,
): TradeStats {
  const completed = trades.filter(
    (trade) =>
      trade.lifecycleStatus === 'accepted' &&
      trade.status === 'closed' &&
      Number.isFinite(trade.netReturnPct) &&
      Number.isFinite(trade.grossReturnPct) &&
      Number.isFinite(trade.netR),
  );
  const gross = completed.map((trade) => trade.grossReturnPct!);
  const net = completed.map((trade) => trade.netReturnPct!);
  const risks = completed.map((trade) => trade.netR!);
  const wins = net.filter((value) => value > 0).length;
  const losses = net.filter((value) => value <= 0).length;
  const positiveNet = net.filter((value) => value > 0).reduce((sum, value) => sum + value, 0);
  const negativeNet = Math.abs(net.filter((value) => value <= 0).reduce((sum, value) => sum + value, 0));
  const netMean = mean(net);
  const netSd = standardDeviation(net);
  const years = Math.max(0, endTime - startTime) / (365.25 * 86400);
  const tradesPerYear = years > 0 ? completed.length / years : null;
  const sharpe =
    netMean !== null && netSd !== null && netSd > 0 && tradesPerYear !== null
      ? (netMean / netSd) * Math.sqrt(tradesPerYear)
      : null;
  let equity = 0;
  let peak = 0;
  let drawdown = 0;
  for (const value of net) {
    equity += value;
    peak = Math.max(peak, equity);
    drawdown = Math.max(drawdown, peak - equity);
  }
  return {
    completed: completed.length,
    wins,
    losses,
    winRatePct: completed.length ? wins / completed.length * 100 : null,
    grossMeanPct: mean(gross),
    netMeanPct: netMean,
    netMeanR: mean(risks),
    profitFactor: negativeNet > 0 ? positiveNet / negativeNet : null,
    sharpeAnnualized: sharpe,
    maxDrawdownPct: completed.length ? drawdown : null,
  };
}

function groupSpan(datasets: readonly LoadedDataset[], label: SplitLabel): { startTime: number; endTime: number } {
  const blocks = datasets.map((dataset) => blockFor(dataset, label));
  return {
    startTime: Math.min(...blocks.map((block) => block.startTime)),
    endTime: Math.max(...blocks.map((block) => block.endTime)),
  };
}

function groupKey(dataset: LoadedDataset): string {
  return `${dataset.symbol} ${dataset.interval}`;
}

function pooledKey(interval: Interval): string {
  return `Pooled ${interval}`;
}

function roundedNumber(value: number | null, digits = 6): number | null {
  return value === null || !Number.isFinite(value) ? null : Number(value.toFixed(digits));
}

function exportStats(stats: TradeStats): TradeStats {
  return {
    completed: stats.completed,
    wins: stats.wins,
    losses: stats.losses,
    winRatePct: roundedNumber(stats.winRatePct),
    grossMeanPct: roundedNumber(stats.grossMeanPct),
    netMeanPct: roundedNumber(stats.netMeanPct),
    netMeanR: roundedNumber(stats.netMeanR),
    profitFactor: roundedNumber(stats.profitFactor),
    sharpeAnnualized: roundedNumber(stats.sharpeAnnualized),
    maxDrawdownPct: roundedNumber(stats.maxDrawdownPct),
  };
}

function rrBucket(value: number): string {
  if (value < 1) return '<1.0';
  if (value < 1.3) return '1.0-1.3';
  if (value < 1.6) return '1.3-1.6';
  return '>=1.6';
}

function grossRrTp1(trade: LifecycleTrade): number {
  const entry = trade.entryPrice!;
  const stop = effectiveStop(trade.observation, trade.stopMult);
  const risk = Math.abs(entry - stop);
  return risk > 0 ? Math.abs(trade.observation.tp1 - entry) / risk : 0;
}

function bucketValue(dimension: string, trade: LifecycleTrade): string {
  const observation = trade.observation;
  switch (dimension) {
    case 'anchorSource':
      return observation.anchorSource;
    case 'kind':
      return observation.kind;
    case 'regimeState':
      return observation.regimeState;
    case 'timeframeStatus':
      return observation.timeframeStatus;
    case 'confluenceStatus':
      return observation.confluenceStatus;
    case 'segmentAligned':
      return String(observation.segmentAligned);
    case 'priceVsCenter':
      return observation.priceVsCenter;
    case 'grossRrTp1':
      return rrBucket(grossRrTp1(trade));
    default:
      return 'unknown';
  }
}

const ATTRIBUTION_DIMENSIONS: Array<{ dimension: string; buckets: string[] }> = [
  { dimension: 'anchorSource', buckets: ['confirmed-center', 'confirmed-stroke', 'confirmed-fractal'] },
  { dimension: 'kind', buckets: ['pullback', 'rebound', 'breakout', 'breakdown'] },
  { dimension: 'regimeState', buckets: ['trend', 'range', 'transition', 'volatile', 'insufficient'] },
  { dimension: 'timeframeStatus', buckets: ['aligned', 'mixed', 'countertrend', 'unavailable'] },
  { dimension: 'confluenceStatus', buckets: ['aligned', 'mixed', 'opposed', 'insufficient', 'none'] },
  { dimension: 'segmentAligned', buckets: ['true', 'false', 'null'] },
  { dimension: 'priceVsCenter', buckets: ['ABOVE', 'INSIDE', 'BELOW', 'NONE'] },
  { dimension: 'grossRrTp1', buckets: ['<1.0', '1.0-1.3', '1.3-1.6', '>=1.6'] },
];

function researchPass(row: GridRow): boolean {
  const profitableWithoutLosses = (stats: TradeStats) =>
    stats.completed > 0 && stats.wins > 0 && stats.losses === 0;
  const profitFactorAboveOne = (stats: TradeStats) =>
    stats.profitFactor !== null ? stats.profitFactor > 1 : profitableWithoutLosses(stats);
  return (
    row.inSample.completed >= 30 &&
    row.outOfSample.completed >= 30 &&
    (row.inSample.netMeanPct ?? -Infinity) > 0 &&
    (row.outOfSample.netMeanPct ?? -Infinity) > 0 &&
    profitFactorAboveOne(row.inSample) &&
    profitFactorAboveOne(row.outOfSample) &&
    (row.outOfSample.netMeanR ?? -Infinity) > 0 &&
    (row.outOfSample.sharpeAnnualized ?? -Infinity) >= 1 &&
    (row.outOfSample.maxDrawdownPct ?? Infinity) <= 15
  );
}

function fmtPct(value: number | null, digits = 3): string {
  return value === null || !Number.isFinite(value) ? '-' : `${value.toFixed(digits)}%`;
}

function fmtNum(value: number | null, digits = 2): string {
  return value === null || !Number.isFinite(value) ? '-' : value.toFixed(digits);
}

function statsCells(stats: TradeStats): string {
  return [
    String(stats.completed),
    fmtPct(stats.winRatePct, 1),
    fmtPct(stats.grossMeanPct),
    fmtPct(stats.netMeanPct),
    fmtNum(stats.netMeanR),
    fmtNum(stats.profitFactor),
    fmtNum(stats.sharpeAnnualized),
    fmtPct(stats.maxDrawdownPct),
  ].join(' | ');
}

function buildMarkdown(input: {
  generatedAt: string;
  runtimeSeconds: number;
  args: Args;
  datasets: LoadedDataset[];
  entryRows: EntrySemanticsRow[];
  attributionRows: AttributionRow[];
  pooledGridRows: GridRow[];
  top5: GridRow[];
  passRows: GridRow[];
}): string {
  const lines: string[] = [];
  lines.push('# Phase 1 · 缠论策略多维离线归因实验');
  lines.push('');
  lines.push(`生成时间：${input.generatedAt}　|　运行耗时：${input.runtimeSeconds.toFixed(1)} 秒`);
  lines.push('');
  lines.push('## 口径');
  lines.push('');
  lines.push('- 观测：`validationClosedBars`；根数滚动窗口 `800`；`penMode=new`；`skipCalibration=true`；`skipTradePlans=true`；冻结 forecast 后才允许进入仿真。');
  lines.push('- 切分：与 Phase 0 相同，`warmupFraction=0.4`、`oosRatio=0.3`；IS 与 OOS 各自在块结束处截断，不使用后块数据。');
  lines.push('- 成本：Gross 为 0 成本；Net 为单边 8 bps（5 bps fee + 3 bps slippage，往返 16 bps），并扣除 manifest 的真实 `fundingBps8h × 持仓小时 / 8`。');
  lines.push('- 执行：`confirmed_market` 为最多 12 根收盘确认、次根开盘入场；`unconfirmed_limit_live` 仅对 `pullback`/`rebound` 在 1–12 根内以冻结 trigger 挂 GTC。');
  lines.push('- 悲观规则：同一根同时触及止损/目标时先止损；跳空止损用开盘价；跳空止盈不获得优于目标的成交价。');
  lines.push('- 生命周期：先按过滤条件选候选，再仿真；最后按时间执行同锚点去重、单仓互斥、止损后 4 根冷却。被过滤候选不占仓。');
  lines.push('- 统计单位：单笔一单位名义本金，不滚复利；Sharpe 按样本跨度内交易频率年化；最大回撤为净收益百分点的累计峰谷差。');
  lines.push('');
  lines.push('## 数据与缓存');
  lines.push('');
  lines.push('| 标的 | 周期 | 收盘K线 | 观测 | 缓存命中 | 资金费均值/8h |');
  lines.push('| --- | --- | ---: | ---: | --- | ---: |');
  for (const dataset of input.datasets) {
    lines.push(
      `| ${dataset.symbol} | ${dataset.interval} | ${dataset.candles.length} | ${dataset.observations.length} | ` +
        `${dataset.cacheHit ? '是' : '否'} | ${dataset.fundingBps8h.toFixed(4)} bps |`,
    );
  }
  lines.push('');
  lines.push('## 表 1 · 入场语义对比');
  lines.push('');
  lines.push('| 组 | 入场模型 | 出场 | 样本 | 笔数 | 胜率 | 毛均值 | 净均值 | 均值净R | PF | 夏普 | 最大回撤 |');
  lines.push('| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of input.entryRows) {
    lines.push(
      `| ${row.group} | ${row.entryModel} | ${row.exitMode} | ${row.split} | ${statsCells(row)} |`,
    );
  }
  lines.push('');
  lines.push('## 表 2 · 原始信号多维归因');
  lines.push('');
  lines.push('仅统计 `confirmed_market` + `F0_ALL`，Pooled 1h/4h；每行先按 IS/OOS 分列。');
  lines.push('');
  for (const exitMode of ['TP1_STRUCT', 'TP2_STRUCT'] as const) {
    for (const interval of input.args.intervals) {
      lines.push(`### ${exitMode} · Pooled ${interval}`);
      lines.push('');
      lines.push('| 维度 | 分桶 | 样本 | 笔数 | 胜率 | 毛均值 | 净均值 | PF |');
      lines.push('| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |');
      for (const dimension of ATTRIBUTION_DIMENSIONS) {
        for (const bucket of dimension.buckets) {
          for (const split of ['IS', 'OOS'] as const) {
            const row = input.attributionRows.find(
              (candidate) =>
                candidate.exitMode === exitMode &&
                candidate.interval === interval &&
                candidate.dimension === dimension.dimension &&
                candidate.bucket === bucket &&
                candidate.split === split,
            );
            if (!row) continue;
            lines.push(
              `| ${dimension.dimension} | ${bucket} | ${split} | ${row.completed} | ${fmtPct(row.winRatePct, 1)} | ` +
                `${fmtPct(row.grossMeanPct)} | ${fmtPct(row.netMeanPct)} | ${fmtNum(row.profitFactor)} |`,
            );
          }
        }
      }
      lines.push('');
    }
  }
  lines.push('## 表 3 · 几何与过滤改造网格');
  lines.push('');
  lines.push(`研究通过门禁：IS/OOS 均 ≥30 笔、IS/OOS 净期望均 >0、两段 PF >1、OOS 均值净R >0、OOS 夏普 ≥1、OOS 最大回撤 ≤15%。`);
  lines.push('');
  lines.push('### OOS Pooled Top 5（OOS 笔数 ≥30）');
  lines.push('');
  lines.push('| 排名 | 周期 | 过滤 | stopMult | 出场 | IS 笔数 | IS 净均值 | OOS 笔数 | OOS 净均值 | OOS 净R | OOS PF | OOS 夏普 | OOS 回撤 |');
  lines.push('| ---: | --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  input.top5.forEach((row, index) => {
    lines.push(
      `| ${index + 1} | ${row.interval} | ${row.filterPreset} | ${row.stopMult <= 0 ? 'base' : row.stopMult.toFixed(2)} | ${row.exitMode} | ` +
        `${row.inSample.completed} | ${fmtPct(row.inSample.netMeanPct)} | ${row.outOfSample.completed} | ` +
        `${fmtPct(row.outOfSample.netMeanPct)} | ${fmtNum(row.outOfSample.netMeanR)} | ` +
        `${fmtNum(row.outOfSample.profitFactor)} | ${fmtNum(row.outOfSample.sharpeAnnualized)} | ${fmtPct(row.outOfSample.maxDrawdownPct)} |`,
    );
  });
  lines.push('');
  lines.push(`研究门禁通过组合数：**${input.passRows.length}**。`);
  if (input.passRows.length) {
    lines.push('');
    lines.push('| 周期 | 过滤 | stopMult | 出场 | IS 笔数 | IS 净均值 | OOS 笔数 | OOS 净均值 | OOS PF | OOS 夏普 | OOS 回撤 |');
    lines.push('| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const row of input.passRows) {
      lines.push(
        `| ${row.interval} | ${row.filterPreset} | ${row.stopMult <= 0 ? 'base' : row.stopMult.toFixed(2)} | ${row.exitMode} | ` +
          `${row.inSample.completed} | ${fmtPct(row.inSample.netMeanPct)} | ${row.outOfSample.completed} | ` +
          `${fmtPct(row.outOfSample.netMeanPct)} | ${fmtNum(row.outOfSample.profitFactor)} | ` +
          `${fmtNum(row.outOfSample.sharpeAnnualized)} | ${fmtPct(row.outOfSample.maxDrawdownPct)} |`,
      );
    }
  }
  lines.push('');
  lines.push('### 完整 Pooled 网格');
  lines.push('');
  lines.push('| 周期 | 过滤 | stopMult | 出场 | IS 笔数 | IS 净均值 | IS PF | OOS 笔数 | OOS 净均值 | OOS 净R | OOS PF | OOS 夏普 | OOS 回撤 |');
  lines.push('| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of input.pooledGridRows) {
    lines.push(
      `| ${row.interval} | ${row.filterPreset} | ${row.stopMult.toFixed(2)} | ${row.exitMode} | ` +
        `${row.inSample.completed} | ${fmtPct(row.inSample.netMeanPct)} | ${fmtNum(row.inSample.profitFactor)} | ` +
        `${row.outOfSample.completed} | ${fmtPct(row.outOfSample.netMeanPct)} | ${fmtNum(row.outOfSample.netMeanR)} | ` +
        `${fmtNum(row.outOfSample.profitFactor)} | ${fmtNum(row.outOfSample.sharpeAnnualized)} | ${fmtPct(row.outOfSample.maxDrawdownPct)} |`,
    );
  }
  lines.push('');
  lines.push('> 限制：这是已保存历史样本上的离线归因，不是前瞻样本；空仓边界、流动性和实际成交排队未模拟，任何筛选后规则仍需新的冻结样本验证。');
  lines.push('');
  return lines.join('\n');
}

async function runPhase1(argv: string[]): Promise<void> {
  const started = performance.now();
  const args = parseArgs(argv);
  const generatedAt = new Date().toISOString();
  await mkdir(args.obsCache, { recursive: true });
  await mkdir(args.reports, { recursive: true });
  const manifest = JSON.parse(await readFile(join(args.cache, 'manifest.json'), 'utf8')) as {
    funding?: Array<{ symbol: string; meanBps: number }>;
  };
  const fundingBySymbol = new Map((manifest.funding ?? []).map((item) => [item.symbol, item.meanBps]));
  const datasets: LoadedDataset[] = [];
  for (const symbol of args.symbols) {
    const funding = fundingBySymbol.get(symbol);
    if (funding === undefined || !Number.isFinite(funding)) {
      throw new Error(`Missing finite funding mean for ${symbol} in manifest.json`);
    }
    for (const interval of args.intervals) {
      datasets.push(await loadDataset(args, symbol, interval, funding));
    }
  }

  const datasetsByInterval = new Map<Interval, LoadedDataset[]>();
  for (const dataset of datasets) {
    const group = datasetsByInterval.get(dataset.interval) ?? [];
    group.push(dataset);
    datasetsByInterval.set(dataset.interval, group);
  }
  const simulationCache = new Map<string, RawTrade[]>();
  const candidatesFor = (
    dataset: LoadedDataset,
    block: BlockRange,
    entryModel: EntryModel,
    stopMult: number,
    exitMode: ExitMode,
  ): RawTrade[] => {
    const key = [
      dataset.symbol,
      dataset.interval,
      block.label,
      block.startIndex,
      block.endIndex,
      keyOf(entryModel, stopMult, exitMode),
    ].join('|');
    let candidates = simulationCache.get(key);
    if (!candidates) {
      candidates = simulateCandidates(
        { dataset, block },
        entryModel,
        stopMult,
        exitMode,
        args.allowEstimated,
      );
      simulationCache.set(key, candidates);
    }
    return candidates;
  };
  const acceptedTrades = (
    dataset: LoadedDataset,
    block: BlockRange,
    entryModel: EntryModel,
    stopMult: number,
    exitMode: ExitMode,
    filterPreset?: FilterPreset,
  ): LifecycleTrade[] => {
    const candidates = candidatesFor(dataset, block, entryModel, stopMult, exitMode).filter(
      (trade) => !filterPreset || presetAllows(filterPreset, trade.observation),
    );
    return applyLifecycle(candidates);
  };

  const entryRows: EntrySemanticsRow[] = [];
  const groups: Array<{ group: string; symbol: string; interval: Interval; datasets: LoadedDataset[] }> = [];
  for (const dataset of datasets) {
    groups.push({
      group: groupKey(dataset),
      symbol: dataset.symbol,
      interval: dataset.interval,
      datasets: [dataset],
    });
  }
  for (const interval of args.intervals) {
    const pooled = datasetsByInterval.get(interval) ?? [];
    groups.push({ group: pooledKey(interval), symbol: 'POOLED', interval, datasets: pooled });
  }
  for (const group of groups) {
    for (const entryModel of ENTRY_MODELS) {
      for (const exitMode of ['TP1_STRUCT', 'TP2_STRUCT'] as const) {
        for (const split of ['IS', 'OOS'] as const) {
          const trades = group.datasets.flatMap((dataset) =>
            acceptedTrades(dataset, blockFor(dataset, split), entryModel, 0, exitMode, 'F0_ALL'),
          );
          const span = groupSpan(group.datasets, split);
          entryRows.push({
            group: group.group,
            symbol: group.symbol,
            interval: group.interval,
            entryModel,
            exitMode,
            split,
            ...summarizeTrades(trades, span.startTime, span.endTime),
          });
        }
      }
    }
  }

  const attributionRows: AttributionRow[] = [];
  const attributionTrades = new Map<string, LifecycleTrade[]>();
  for (const exitMode of ['TP1_STRUCT', 'TP2_STRUCT'] as const) {
    for (const interval of args.intervals) {
      const intervalDatasets = datasetsByInterval.get(interval) ?? [];
      for (const split of ['IS', 'OOS'] as const) {
        const trades = intervalDatasets.flatMap((dataset) =>
          acceptedTrades(dataset, blockFor(dataset, split), 'confirmed_market', 0, exitMode, 'F0_ALL'),
        );
        attributionTrades.set(`${exitMode}|${interval}|${split}`, trades);
        const span = groupSpan(intervalDatasets, split);
        for (const dimension of ATTRIBUTION_DIMENSIONS) {
          for (const bucket of dimension.buckets) {
            const bucketTrades = trades.filter((trade) => bucketValue(dimension.dimension, trade) === bucket);
            attributionRows.push({
              interval,
              split,
              exitMode,
              dimension: dimension.dimension,
              bucket,
              ...summarizeTrades(bucketTrades, span.startTime, span.endTime),
            });
          }
        }
      }
    }
  }

  const gridRows: GridRow[] = [];
  const pooledGridRows: GridRow[] = [];
  for (const interval of args.intervals) {
    const intervalDatasets = datasetsByInterval.get(interval) ?? [];
    const scopes: Array<{ scope: 'pooled' | 'symbol'; symbol: string; datasets: LoadedDataset[] }> = [
      {
        scope: 'pooled',
        symbol: 'POOLED',
        datasets: intervalDatasets,
      },
      ...intervalDatasets.map((dataset) => ({
        scope: 'symbol' as const,
        symbol: dataset.symbol,
        datasets: [dataset],
      })),
    ];
    for (const scope of scopes) {
      for (const filterPreset of FILTER_PRESETS) {
        for (const stopMult of STOP_MULTS) {
          for (const exitMode of EXIT_MODES) {
            const inTrades = scope.datasets.flatMap((dataset) =>
              acceptedTrades(dataset, blockFor(dataset, 'IS'), 'confirmed_market', stopMult, exitMode, filterPreset),
            );
            const oosTrades = scope.datasets.flatMap((dataset) =>
              acceptedTrades(dataset, blockFor(dataset, 'OOS'), 'confirmed_market', stopMult, exitMode, filterPreset),
            );
            const isSpan = groupSpan(scope.datasets, 'IS');
            const oosSpan = groupSpan(scope.datasets, 'OOS');
            const baseRow: GridRow = {
              scope: scope.scope,
              symbol: scope.symbol,
              interval,
              filterPreset,
              stopMult,
              exitMode,
              inSample: summarizeTrades(inTrades, isSpan.startTime, isSpan.endTime),
              outOfSample: summarizeTrades(oosTrades, oosSpan.startTime, oosSpan.endTime),
              researchPass: false,
            };
            baseRow.researchPass = researchPass(baseRow);
            gridRows.push(baseRow);
            if (scope.scope === 'pooled') pooledGridRows.push(baseRow);
          }
        }
      }
    }
    console.log(`[phase1] grid ${interval}: ${pooledGridRows.filter((row) => row.interval === interval).length} pooled combinations`);
  }
  const top5 = [...pooledGridRows]
    .filter((row) => row.outOfSample.completed >= 30)
    .sort(
      (left, right) =>
        (right.outOfSample.netMeanPct ?? -Infinity) - (left.outOfSample.netMeanPct ?? -Infinity) ||
        (right.outOfSample.netMeanR ?? -Infinity) - (left.outOfSample.netMeanR ?? -Infinity),
    )
    .slice(0, 5);
  const passRows = pooledGridRows.filter((row) => row.researchPass);

  const runtimeSeconds = (performance.now() - started) / 1000;
  const markdown = buildMarkdown({
    generatedAt,
    runtimeSeconds,
    args,
    datasets,
    entryRows,
    attributionRows,
    pooledGridRows,
    top5,
    passRows,
  });

  const json = {
    schemaVersion: REPORT_SCHEMA,
    generatedAt,
    runtimeSeconds: Number(runtimeSeconds.toFixed(3)),
    args: {
      ...args,
      cache: args.cache,
      obsCache: args.obsCache,
      reports: args.reports,
    },
    method: {
      warmupFraction: 0.4,
      oosRatio: 0.3,
      analysisWindow: args.window,
      entryConfirmationExpiryBars: 12,
      limitTtlBars: 12,
      oneSideCostBps: 8,
      roundTripCostBps: 16,
      funding: 'manifest meanBps × holdingHours / 8',
      stopCooldownBars: 4,
      anchorDedup: true,
      positionPolicy: 'filter first, simulate raw candidate, then chronological same-anchor dedup + single-position + stop cooldown',
      pessimisticSameBar: 'stop first',
      gapStop: 'open price',
      gapTarget: 'target price, no favorable improvement',
      splitExit: '50% at 1.5R; remaining stop moves to entry from the next bar; remaining target 3R',
      researchPassGate:
        'IS/OOS completed >=30; IS/OOS net mean >0; IS/OOS PF >1; OOS net mean R >0; OOS Sharpe >=1; OOS max drawdown <=15%',
    },
    datasets: datasets.map((dataset) => ({
      symbol: dataset.symbol,
      interval: dataset.interval,
      sourceAsOf: dataset.primary.asOf,
      closedBars: dataset.candles.length,
      firstTime: dataset.candles[0]?.time ?? null,
      lastTime: dataset.candles.at(-1)?.time ?? null,
      warmupIndex: dataset.warmupIndex,
      splitIndex: dataset.splitIndex,
      replayableEndIndex: dataset.replayableEndIndex,
      observations: dataset.observations.length,
      cachePath: dataset.cachePath,
      cacheHit: dataset.cacheHit,
      fundingBps8h: dataset.fundingBps8h,
    })),
    entrySemantics: entryRows.map((row) => ({
      ...row,
      ...exportStats(row),
    })),
    attribution: attributionRows.map((row) => ({
      ...row,
      ...exportStats(row),
    })),
    geometryGrid: {
      pooled: pooledGridRows.map((row) => ({
        ...row,
        inSample: exportStats(row.inSample),
        outOfSample: exportStats(row.outOfSample),
      })),
      bySymbol: gridRows
        .filter((row) => row.scope === 'symbol')
        .map((row) => ({
          ...row,
          inSample: exportStats(row.inSample),
          outOfSample: exportStats(row.outOfSample),
        })),
      top5: top5.map((row) => ({
        ...row,
        inSample: exportStats(row.inSample),
        outOfSample: exportStats(row.outOfSample),
      })),
      researchPassCount: passRows.length,
      researchPass: passRows.map((row) => ({
        ...row,
        inSample: exportStats(row.inSample),
        outOfSample: exportStats(row.outOfSample),
      })),
    },
    candidateCache: {
      keys: simulationCache.size,
    },
  };
  const markdownPath = join(args.reports, 'phase1-attribution.md');
  const jsonPath = join(args.reports, 'phase1-attribution.json');
  await writeFile(markdownPath, markdown, 'utf8');
  await writeFile(jsonPath, JSON.stringify(json, null, 2), 'utf8');
  console.log(`[phase1] report markdown: ${markdownPath}`);
  console.log(`[phase1] report json: ${jsonPath}`);
  console.log(`[phase1] elapsed: ${runtimeSeconds.toFixed(1)}s; grid=${pooledGridRows.length} pooled rows; researchPass=${passRows.length}`);
}

const isDirect = process.argv[1] !== undefined && /phase1-attribution\.ts$/.test(process.argv[1]);
if (isDirect) await runPhase1(process.argv.slice(2));
