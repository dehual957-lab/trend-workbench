/**
 * Build causal per-bar Chan feature datasets with worker-thread parallelism.
 *
 * Usage:
 *   node --experimental-strip-types \
 *     scripts/research/build-chan-features.ts \
 *     --symbols BTCUSDT,ETHUSDT,SOLUSDT --intervals 4h,1h \
 *     --window 600 --workers 6 [--stride 1] [--refresh]
 */
import { deepStrictEqual } from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import {
  mkdir,
  readFile,
  rename,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  aggregate4hTo1d,
  computeIndicatorSeries,
  intervalToSeconds,
  loadKlines,
  RESEARCH_CACHE_DIR,
} from './common.ts';
import type {
  IndicatorSeries,
  KlineDataset,
  ResearchInterval,
  RichCandle,
} from './common.ts';
import type {
  BarChanFeature,
  ChanRegimeStateV2,
  FeatureDataset,
} from './feature-types.ts';
import {
  computeFeatureRange,
  sliceIndicatorSeries,
} from './chan-feature-worker.ts';
import type {
  FeatureRangeTask,
} from './chan-feature-worker.ts';

const DEFAULT_START_INDEX = 60;
const REPAINT_SAMPLE_COUNT = 50;
const SUPPORTED_INTERVALS: readonly ResearchInterval[] = [
  '15m',
  '1h',
  '4h',
];
const REGIME_STATES: readonly ChanRegimeStateV2[] = [
  'R1_IMPULSE_TREND',
  'R2_SQUEEZE_COMPRESSION',
  'R3_WIDE_CHOP',
  'R4_STRUCTURAL_PULLBACK',
  'R5_CLIMAX_SHOCK',
];

interface BuildOptions {
  symbols: string[];
  intervals: ResearchInterval[];
  windowSize: number;
  workers: number;
  stride: number;
  refresh: boolean;
}

interface HigherSource {
  interval: ResearchInterval;
  candles: RichCandle[];
}

interface BuildSummary {
  symbol: string;
  interval: ResearchInterval;
  higherInterval: ResearchInterval;
  output: string;
  skipped: boolean;
  elapsedMs: number;
  features: number;
  startIndex: number;
  endIndex: number;
  spanYears: number;
  repaintAuditPassed: boolean;
  repaintCheckedPoints: number;
  regimeV2Distribution: Record<ChanRegimeStateV2, number>;
  regimeV2Percent: Record<ChanRegimeStateV2, number>;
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

function usage(): string {
  return [
    'Usage: node --experimental-strip-types scripts/research/build-chan-features.ts',
    '  --symbols BTCUSDT,ETHUSDT,SOLUSDT',
    '  --intervals 4h,1h,15m',
    '  --window 600',
    '  --workers 6',
    '  [--stride 1]',
    '  [--refresh]',
  ].join('\n');
}

function parseInteger(
  flags: ReadonlyMap<string, string>,
  name: string,
  fallback: number,
  minimum: number,
): number {
  const raw = flags.get(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(`--${name} must be an integer >= ${minimum}`);
  }
  return value;
}

function parseCli(argv: readonly string[]): BuildOptions {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return {
      symbols: [],
      intervals: [],
      windowSize: 0,
      workers: 0,
      stride: 0,
      refresh: false,
    };
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const equals = arg.indexOf('=');
    if (equals >= 0) {
      flags.set(arg.slice(2, equals), arg.slice(equals + 1));
      continue;
    }
    const name = arg.slice(2);
    if (name === 'refresh') {
      flags.set(name, 'true');
      continue;
    }
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for --${name}`);
    }
    flags.set(name, value);
  }

  const symbols = (flags.get('symbols') ?? 'BTCUSDT')
    .split(',')
    .map((symbol) => symbol.trim().toUpperCase())
    .filter(Boolean);
  if (
    symbols.length === 0 ||
    symbols.some((symbol) => !/^[A-Z0-9]{3,30}$/.test(symbol))
  ) {
    throw new Error('--symbols contains an invalid symbol');
  }

  const intervals = (flags.get('intervals') ?? '4h')
    .split(',')
    .map((interval) => interval.trim())
    .filter(Boolean);
  for (const interval of intervals) {
    if (!SUPPORTED_INTERVALS.includes(interval as ResearchInterval)) {
      throw new Error(
        `Unsupported interval ${interval}; use ${SUPPORTED_INTERVALS.join(',')}`,
      );
    }
  }

  return {
    symbols,
    intervals: intervals as ResearchInterval[],
    windowSize: parseInteger(flags, 'window', 600, 60),
    workers: parseInteger(flags, 'workers', 6, 1),
    stride: parseInteger(flags, 'stride', 1, 1),
    refresh: flags.get('refresh') === 'true',
  };
}

function higherIntervalFor(interval: ResearchInterval): ResearchInterval {
  if (interval === '15m') return '1h';
  if (interval === '1h') return '4h';
  if (interval === '4h') return '1d';
  throw new Error(`Unsupported interval: ${interval}`);
}

async function loadHigherSource(
  symbol: string,
  interval: ResearchInterval,
  candles: readonly RichCandle[],
): Promise<HigherSource> {
  if (interval === '4h') {
    return {
      interval: '1d',
      candles: aggregate4hTo1d(candles),
    };
  }
  const higherInterval = higherIntervalFor(interval);
  const dataset = await loadKlines(symbol, higherInterval);
  return {
    interval: higherInterval,
    candles: dataset.candles.filter((candle) => candle.closed === true),
  };
}

function chunkFeatureIndices(
  indices: readonly number[],
  workers: number,
): number[][] {
  const workerCount = Math.max(1, Math.min(workers, indices.length));
  const chunkSize = Math.ceil(indices.length / workerCount);
  const chunks: number[][] = [];
  for (let start = 0; start < indices.length; start += chunkSize) {
    chunks.push(indices.slice(start, start + chunkSize));
  }
  return chunks;
}

function workerExecArgv(): string[] {
  return Array.from(
    new Set([...process.execArgv, '--experimental-strip-types']),
  );
}

function runWorker(task: FeatureRangeTask): Promise<BarChanFeature[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL('./chan-feature-worker.ts', import.meta.url),
      {
        workerData: task,
        execArgv: workerExecArgv(),
      },
    );
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      void worker.terminate();
      reject(error);
    };
    worker.once('message', (message: WorkerSuccess | WorkerFailure) => {
      if (settled) return;
      settled = true;
      void worker.terminate();
      if (message.ok) {
        resolve(message.features);
      } else {
        const error = new Error(message.message);
        if (message.stack) error.stack = message.stack;
        reject(error);
      }
    });
    worker.once('error', fail);
    worker.once('exit', (code) => {
      if (!settled) {
        fail(
          new Error(
            `Feature worker exited without a result (code ${code})`,
          ),
        );
      }
    });
  });
}

async function computeParallel(
  candles: readonly RichCandle[],
  fullIndicators: IndicatorSeries,
  highSource: HigherSource,
  highIndicators: IndicatorSeries,
  interval: ResearchInterval,
  indices: readonly number[],
  windowSize: number,
  workers: number,
  stride: number,
): Promise<BarChanFeature[]> {
  const chunks = chunkFeatureIndices(indices, workers);
  const results = await Promise.all(
    chunks.map((chunk) => {
      const featureStart = chunk[0];
      const featureEnd = chunk[chunk.length - 1];
      const candlePrefixStart = Math.max(0, featureStart - windowSize + 1);
      const task: FeatureRangeTask = {
        candles: candles
          .slice(candlePrefixStart, featureEnd + 1)
          .map((candle) => ({ ...candle })),
        candlePrefixStart,
        featureStart,
        featureEnd,
        stride,
        windowSize,
        interval,
        indicators: sliceIndicatorSeries(
          fullIndicators,
          candlePrefixStart,
          featureEnd + 1,
        ),
        highCandles: highSource.candles.map((candle) => ({ ...candle })),
        highIndicators,
      };
      return runWorker(task);
    }),
  );
  return results
    .flat()
    .sort((left, right) => left.idx - right.idx);
}

function randomSampleIndices(
  features: readonly BarChanFeature[],
  count: number,
): number[] {
  const pool = features.map((_, index) => index);
  const chosen = Math.min(count, pool.length);
  for (let i = 0; i < chosen; i++) {
    const swap = randomInt(i, pool.length);
    [pool[i], pool[swap]] = [pool[swap], pool[i]];
  }
  return pool.slice(0, chosen);
}

function recomputeIndependentFeature(
  candles: readonly RichCandle[],
  globalIndex: number,
  interval: ResearchInterval,
  windowSize: number,
  cachedHigher?: HigherSource,
): BarChanFeature {
  const truncated = candles.slice(0, globalIndex + 1);
  const fullIndicators = computeIndicatorSeries(truncated);
  const prefixStart = Math.max(0, globalIndex - windowSize + 1);
  const prefixCandles = truncated
    .slice(prefixStart)
    .map((candle) => ({ ...candle }));
  const indicators = sliceIndicatorSeries(
    fullIndicators,
    prefixStart,
    globalIndex + 1,
  );
  const highCandles =
    interval === '4h'
      ? aggregate4hTo1d(truncated)
      : cachedHigher?.candles;
  if (!highCandles) {
    throw new Error(`Missing higher source for ${interval}`);
  }
  const task: FeatureRangeTask = {
    candles: prefixCandles,
    candlePrefixStart: prefixStart,
    featureStart: globalIndex,
    featureEnd: globalIndex,
    stride: 1,
    windowSize,
    interval,
    indicators,
    highCandles: highCandles.map((candle) => ({ ...candle })),
    highIndicators: computeIndicatorSeries(highCandles),
  };
  return computeFeatureRange(task)[0];
}

function auditZeroRepainting(
  candles: readonly RichCandle[],
  features: readonly BarChanFeature[],
  interval: ResearchInterval,
  windowSize: number,
  higherSource?: HigherSource,
): number {
  if (features.length === 0) {
    throw new Error('Cannot audit an empty feature dataset');
  }
  const samplePositions = randomSampleIndices(
    features,
    REPAINT_SAMPLE_COUNT,
  );
  for (const position of samplePositions) {
    const baseline = features[position];
    const recomputed = recomputeIndependentFeature(
      candles,
      baseline.idx,
      interval,
      windowSize,
      higherSource,
    );
    try {
      deepStrictEqual(recomputed, baseline);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Zero-repainting assertion failed at ${baseline.idx} (${new Date(
          baseline.time * 1000,
        ).toISOString()}):\n${detail}`,
      );
    }
  }
  return samplePositions.length;
}

function regimeDistribution(
  features: readonly BarChanFeature[],
): Record<ChanRegimeStateV2, number> {
  const counts = Object.fromEntries(
    REGIME_STATES.map((state) => [state, 0]),
  ) as Record<ChanRegimeStateV2, number>;
  for (const feature of features) counts[feature.regimeV2]++;
  return counts;
}

function regimePercentages(
  counts: Record<ChanRegimeStateV2, number>,
  total: number,
): Record<ChanRegimeStateV2, number> {
  return Object.fromEntries(
    REGIME_STATES.map((state) => [
      state,
      total > 0 ? (counts[state] / total) * 100 : 0,
    ]),
  ) as Record<ChanRegimeStateV2, number>;
}

function summarizeExisting(
  dataset: FeatureDataset,
  output: string,
  elapsedMs: number,
): BuildSummary {
  const counts = regimeDistribution(dataset.features);
  const first = dataset.features.at(0);
  const last = dataset.features.at(-1);
  const spanYears =
    first && last
      ? Math.max(0, (last.time - first.time) / (365 * 86400))
      : 0;
  return {
    symbol: dataset.symbol,
    interval: dataset.interval,
    higherInterval: dataset.higherInterval,
    output,
    skipped: true,
    elapsedMs,
    features: dataset.features.length,
    startIndex: first?.idx ?? dataset.startIndex,
    endIndex: last?.idx ?? dataset.startIndex,
    spanYears,
    repaintAuditPassed: dataset.repaintAuditPassed,
    repaintCheckedPoints: dataset.repaintCheckedPoints,
    regimeV2Distribution: counts,
    regimeV2Percent: regimePercentages(counts, dataset.features.length),
  };
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function outputPath(
  symbol: string,
  interval: ResearchInterval,
): string {
  return join(
    RESEARCH_CACHE_DIR,
    `features-${symbol}-${interval}.json`,
  );
}

async function buildOne(
  symbol: string,
  interval: ResearchInterval,
  options: BuildOptions,
): Promise<BuildSummary> {
  const started = performance.now();
  const output = outputPath(symbol, interval);
  if (!options.refresh && await fileExists(output)) {
    const existing = JSON.parse(
      await readFile(output, 'utf8'),
    ) as FeatureDataset;
    if (
      existing.schema !== 'chan-research-features-v1' ||
      existing.symbol !== symbol ||
      existing.interval !== interval
    ) {
      throw new Error(
        `Existing output has incompatible schema/identity: ${output}`,
      );
    }
    return summarizeExisting(existing, output, performance.now() - started);
  }

  const dataset = await loadKlines(symbol, interval);
  if (dataset.candles.length <= DEFAULT_START_INDEX) {
    throw new Error(
      `${symbol} ${interval} has only ${dataset.candles.length} candles`,
    );
  }
  const candles = dataset.candles.filter(
    (candle) =>
      candle.closed === true &&
      [candle.time, candle.open, candle.high, candle.low, candle.close, candle.volume]
        .every(Number.isFinite),
  );
  const startIndex = Math.max(DEFAULT_START_INDEX, 0);
  const indices: number[] = [];
  for (
    let index = startIndex;
    index < candles.length;
    index += options.stride
  ) {
    indices.push(index);
  }
  const higherSource = await loadHigherSource(symbol, interval, candles);
  const highIndicators = computeIndicatorSeries(higherSource.candles);
  const fullIndicators = computeIndicatorSeries(candles);
  const features = await computeParallel(
    candles,
    fullIndicators,
    higherSource,
    highIndicators,
    interval,
    indices,
    options.windowSize,
    options.workers,
    options.stride,
  );
  if (features.length !== indices.length) {
    throw new Error(
      `Expected ${indices.length} features, received ${features.length}`,
    );
  }

  const repaintCheckedPoints = auditZeroRepainting(
    candles,
    features,
    interval,
    options.windowSize,
    interval === '4h' ? undefined : higherSource,
  );
  const result: FeatureDataset = {
    schema: 'chan-research-features-v1',
    symbol,
    interval,
    higherInterval: higherSource.interval,
    windowSize: options.windowSize,
    startIndex,
    generatedAt: new Date().toISOString(),
    repaintAuditPassed: true,
    repaintCheckedPoints,
    features,
  };
  await mkdir(RESEARCH_CACHE_DIR, { recursive: true });
  const temporary = `${output}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(result), 'utf8');
  await rename(temporary, output);

  const counts = regimeDistribution(features);
  const first = features[0];
  const last = features.at(-1)!;
  return {
    symbol,
    interval,
    higherInterval: higherSource.interval,
    output,
    skipped: false,
    elapsedMs: performance.now() - started,
    features: features.length,
    startIndex: first.idx,
    endIndex: last.idx,
    spanYears: (last.time - first.time) / (365 * 86400),
    repaintAuditPassed: true,
    repaintCheckedPoints,
    regimeV2Distribution: counts,
    regimeV2Percent: regimePercentages(counts, features.length),
  };
}

export async function buildChanFeatures(
  options: BuildOptions,
): Promise<BuildSummary[]> {
  const summaries: BuildSummary[] = [];
  for (const symbol of options.symbols) {
    for (const interval of options.intervals) {
      console.log(
        `[chan-features] ${symbol} ${interval}: loading, window=${options.windowSize}, workers=${options.workers}, stride=${options.stride}`,
      );
      const summary = await buildOne(symbol, interval, options);
      summaries.push(summary);
      console.log(
        `[chan-features] ${symbol} ${interval}: ${summary.skipped ? 'cached' : 'built'} ${summary.features} rows in ${(summary.elapsedMs / 1000).toFixed(2)}s`,
      );
    }
  }
  return summaries;
}

async function main(): Promise<void> {
  const options = parseCli(process.argv.slice(2));
  if (options.symbols.length === 0) {
    console.log(usage());
    return;
  }
  const summaries = await buildChanFeatures(options);
  console.log(
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        summaries,
      },
      null,
      2,
    ),
  );
}

const invokedPath = process.argv[1]
  ? pathToFileURL(process.argv[1]).href
  : '';
if (invokedPath === import.meta.url) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
}
