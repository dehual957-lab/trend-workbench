/**
 * Phase 2 / 5-year strict Walk-Forward research.
 *
 * Offline-only research script. It does not import or change production
 * strategy, execution, configuration, or persistence code.
 *
 * Usage:
 *   node --experimental-strip-types scripts/phase2-walkforward-5y.ts \
 *     [--refresh-data] [--cache <dir>] [--reports <dir>] [--sleep-ms 250]
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = resolve(SCRIPT_DIR, '../../..');
const DEFAULT_CACHE = join(WORKSPACE_ROOT, 'outputs', 'phase2-5y-cache');
const DEFAULT_REPORTS = join(WORKSPACE_ROOT, 'work', 'trade-engine', 'reports');
const PHASE0_MANIFEST = 'F:\\codex_project\\deepdeek工作区\\trend-workbench\\outputs\\phase0-cache\\manifest.json';
const PHASE0_MANIFEST_LOCAL = join(WORKSPACE_ROOT, 'outputs', 'phase0-cache', 'manifest.json');

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const FOUR_HOURS_MS = 4 * HOUR_MS;
const DAYS_5Y = 1825;
const FOUR_HOURS_SECONDS = 14_400;
const DAY_SECONDS = 86_400;
const COOLDOWN_BARS = 2;
const SL_ATR = 2;
const TRAIL_ATR = 3;
const BASE_COST_BPS = 8;
const COST_BPS = [5, 8, 12] as const;
const MIN_IS_TRADES_FOR_SELECTION = 25;
const MAX_NOTIONAL_PCT = 0.85;
const RISK_PER_TRADE_PCT = 0.015;

const SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'] as const;
const PERP_KLINES = 'https://fapi.binance.com/fapi/v1/klines';
const SPOT_KLINES = 'https://api.binance.com/api/v3/klines';
const FUNDING_URL = 'https://fapi.binance.com/fapi/v1/fundingRate';
const EXCHANGE_INFO_URL = 'https://fapi.binance.com/fapi/v1/exchangeInfo';

type SymbolName = (typeof SYMBOLS)[number];
type Direction = 'long' | 'short';
type ExitMode = 'DONCHIAN_HALF' | 'ATR_TRAIL_3.0';
type HtfFilter = 'HTF_EMA' | 'OFF';
type CostBps = (typeof COST_BPS)[number];

interface Args {
  cache: string;
  reports: string;
  refreshData: boolean;
  sleepMs: number;
}

interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closed: true;
}

interface FundingSample {
  time: number;
  bps: number;
}

interface FundingState {
  symbol: SymbolName;
  source: 'binance-usdm-funding' | 'phase0-manifest-mean';
  exact: boolean;
  samples: FundingSample[];
  meanBps: number;
  medianBps: number;
  p10Bps: number;
  p90Bps: number;
  count: number;
  firstTime: number | null;
  lastTime: number | null;
  fallbackReason: string | null;
}

interface KlineCacheFile {
  schema: 'phase2-5y-kline-v1';
  symbol: SymbolName;
  interval: '4h';
  requestedStartMs: number;
  requestedEndMs: number;
  fetchedAt: string;
  source: 'binance-usdm-perp' | 'binance-spot-fallback';
  fallbackFromPerp: boolean;
  fallbackReason: string | null;
  candles: Candle[];
  gaps: number;
}

interface FundingCacheFile {
  schema: 'phase2-5y-funding-v1';
  symbol: SymbolName;
  requestedStartMs: number;
  requestedEndMs: number;
  fetchedAt: string;
  source: FundingState['source'];
  exact: boolean;
  fallbackReason: string | null;
  samples: FundingSample[];
  count: number;
  meanBps: number;
  medianBps: number;
  p10Bps: number;
  p90Bps: number;
  firstTime: number | null;
  lastTime: number | null;
}

interface ContractRule {
  symbol: SymbolName;
  minQty: number;
  minNotional: number;
  source: string;
}

interface CacheManifest {
  schema: 'phase2-walkforward-5y-cache-v1';
  generatedAt: string;
  window: {
    years: 5;
    startMs: number;
    endMs: number;
    start: string;
    end: string;
  };
  klines: Array<{
    symbol: SymbolName;
    fileName: string;
    bars: number;
    gaps: number;
    firstTime: number;
    lastTime: number;
    source: KlineCacheFile['source'];
    fallbackFromPerp: boolean;
    sha256: string;
    bytes: number;
  }>;
  funding: Array<{
    symbol: SymbolName;
    fileName: string;
    source: FundingState['source'];
    exact: boolean;
    count: number;
    meanBps: number;
    fallbackReason: string | null;
    sha256: string;
    bytes: number;
  }>;
  contractRules: ContractRule[];
}

interface LoadedCache {
  startMs: number;
  endMs: number;
  candles: Map<SymbolName, Candle[]>;
  funding: Map<SymbolName, FundingState>;
  manifest: CacheManifest;
  cacheHit: boolean;
}

interface StrategyConfig {
  id: string;
  label: string;
  donchianN: 30 | 40 | 55;
  exitMode: ExitMode;
  htfFilter: HtfFilter;
}

interface Indicators {
  atr14: Array<number | null>;
  emaDirection: Array<Direction | 'neutral'>;
  dailyBars: number;
}

interface Levels {
  upper: Array<number | null>;
  lower: Array<number | null>;
}

interface Dataset {
  symbol: SymbolName;
  candles: Candle[];
  indicators: Indicators;
  entryLevels: Map<number, Levels>;
  exitLevels: Map<number, Levels>;
  funding: FundingState;
}

interface Trade {
  configId: string;
  symbol: SymbolName;
  side: Direction;
  signalIndex: number;
  entryIndex: number;
  exitIndex: number;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  initialStopPrice: number;
  initialStopDistancePct: number;
  holdingHours: number;
  fundingSettlements: number;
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
  net5BpsMeanPct: number | null;
  net8BpsMeanPct: number | null;
  net12BpsMeanPct: number | null;
  sumNetPct: number | null;
  profitFactor: number | null;
  profitFactorInfinite: boolean;
  sharpeAnnualized: number | null;
  maxDrawdownPct: number | null;
  annualizedNetPct: number | null;
  calmar: number | null;
  exTop2NetMeanPct: number | null;
  longTrades: number;
  shortTrades: number;
  longNetMeanPct: number | null;
  shortNetMeanPct: number | null;
  longFundingCostPctSum: number;
  shortFundingCostPctSum: number;
}

interface SimulationOutput {
  trades: Trade[];
  censored: number;
  signals: number;
}

interface WindowStats {
  startMs: number;
  endMs: number;
  start: string;
  end: string;
  stats: TradeStats;
}

interface ConfigResult {
  config: StrategyConfig;
  pooled: TradeStats;
  symbols: Array<{ symbol: SymbolName; stats: TradeStats }>;
  positiveSymbols: number;
}

interface YearConfigResult {
  year: number;
  regime: string;
  configId: string;
  pooled: TradeStats;
  symbols: Array<{ symbol: SymbolName; stats: TradeStats }>;
}

interface WalkForwardWindow {
  index: number;
  isStartMs: number;
  isEndMs: number;
  oosStartMs: number;
  oosEndMs: number;
  isStart: string;
  isEnd: string;
  oosStart: string;
  oosEnd: string;
}

interface WalkForwardConfigWindow {
  configId: string;
  isStats: TradeStats;
  oosStats: TradeStats;
}

interface AdaptiveSelection {
  windowIndex: number;
  oosStart: string;
  oosEnd: string;
  selectedConfigId: string | null;
  selectedConfigLabel: string | null;
  isTrades: number;
  isSharpe: number | null;
  oosTrades: number;
  oosNetMeanPct: number | null;
  oosSumNetPct: number | null;
  positive: boolean;
  eligibleConfigs: number;
}

interface FixedWindowPerformance {
  windowIndex: number;
  oosStart: string;
  oosEnd: string;
  isTrades: number;
  isSharpe: number | null;
  oosTrades: number;
  oosNetMeanPct: number | null;
  oosSumNetPct: number | null;
  positive: boolean;
}

interface WalkForwardResult {
  windows: WalkForwardWindow[];
  fixed: Array<{
    configId: string;
    label: string;
    pooled: TradeStats;
    symbols: Array<{ symbol: SymbolName; stats: TradeStats }>;
    positiveWindows: number;
    windowCount: number;
    windows: FixedWindowPerformance[];
  }>;
  adaptive: {
    pooled: TradeStats;
    symbols: Array<{ symbol: SymbolName; stats: TradeStats }>;
    positiveWindows: number;
    windowCount: number;
    selections: AdaptiveSelection[];
    perWindowConfigs: WalkForwardConfigWindow[][];
  };
}

interface PlateauSummary {
  exitMode: ExitMode;
  htfFilter: HtfFilter;
  positiveNs: number[];
  chains: Array<{ fromN: number; toN: number; count: number; averageNetMeanPct: number }>;
  n40NeighborStatus: 'continuous-both' | 'continuous-left' | 'continuous-right' | 'isolated' | 'not-positive' | 'insufficient';
}

interface StudyResult {
  cache: LoadedCache;
  datasets: Dataset[];
  configs: StrategyConfig[];
  fullResults: ConfigResult[];
  bestResult: ConfigResult;
  plateau: PlateauSummary[];
  yearly: YearConfigResult[];
  walkForward: WalkForwardResult;
  microCapital: MicroCapitalRow[];
}

interface MicroCapitalRow {
  symbol: SymbolName;
  trades: number;
  minNotional: number;
  minQty: number;
  stopMedianPct: number | null;
  stopP75Pct: number | null;
  stopP90Pct: number | null;
  minEquityAtP90: number | null;
  riskAt60Pct: number | null;
  riskAt200Pct: number | null;
  fit60: boolean;
  fit200: boolean;
}

class HttpStatusError extends Error {
  readonly status: number;
  readonly url: string;

  constructor(status: number, url: string) {
    super(`HTTP ${status} for ${url}`);
    this.name = 'HttpStatusError';
    this.status = status;
    this.url = url;
  }
}

class NetworkRequestError extends Error {
  readonly url: string;

  constructor(url: string, cause: unknown) {
    super(`Network request failed for ${url}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'NetworkRequestError';
    this.url = url;
  }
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
  const sleepMs = Number(flags.get('sleep-ms') ?? '250');
  if (!Number.isFinite(sleepMs) || sleepMs < 0) throw new Error('--sleep-ms must be a non-negative number.');
  return {
    cache: resolve(WORKSPACE_ROOT, flags.get('cache') ?? DEFAULT_CACHE),
    reports: resolve(WORKSPACE_ROOT, flags.get('reports') ?? DEFAULT_REPORTS),
    refreshData: flags.get('refresh-data') === 'true',
    sleepMs,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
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

function quantile(values: readonly number[], q: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const position = Math.min(sorted.length - 1, Math.max(0, (sorted.length - 1) * q));
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function round(value: number | null | undefined, digits = 6): number | null {
  return value === null || value === undefined || !Number.isFinite(value) ? null : Number(value.toFixed(digits));
}

function dateTime(ms: number | null): string {
  return ms === null ? '-' : new Date(ms).toISOString().replace('.000Z', 'Z');
}

function pct(value: number | null | undefined, digits = 3): string {
  return value === null || value === undefined || !Number.isFinite(value) ? '-' : `${value.toFixed(digits)}%`;
}

function num(value: number | null | undefined, digits = 2): string {
  return value === null || value === undefined || !Number.isFinite(value) ? '-' : value.toFixed(digits);
}

function usd(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) ? '-' : `$${value.toFixed(2)}`;
}

function profitFactorText(stats: TradeStats): string {
  return stats.profitFactorInfinite ? 'Inf' : num(stats.profitFactor, 2);
}

function lowerBoundByTime(candles: readonly Candle[], timeMs: number): number {
  let low = 0;
  let high = candles.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (candles[middle].time * 1000 < timeMs) low = middle + 1;
    else high = middle;
  }
  return low;
}

function addUtcMonths(ms: number, months: number): number {
  const date = new Date(ms);
  const day = date.getUTCDate();
  const target = new Date(Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth() + months,
    1,
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds(),
    date.getUTCMilliseconds(),
  ));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target.getTime();
}

async function requestJson<T>(url: string, attempt = 1): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: {
        'User-Agent': 'trend-workbench-phase2-walkforward-5y/1.0',
        Accept: 'application/json',
      },
    });
  } catch (error) {
    if (attempt < 4) {
      await sleep(750 * attempt);
      return requestJson<T>(url, attempt + 1);
    }
    throw new NetworkRequestError(url, error);
  }
  if (response.status === 429 || response.status === 418) {
    if (attempt > 6) throw new HttpStatusError(response.status, url);
    const retryAfter = Number(response.headers.get('retry-after') ?? '5');
    await sleep(Math.max(1000, retryAfter * 1000));
    return requestJson<T>(url, attempt + 1);
  }
  if (!response.ok) throw new HttpStatusError(response.status, url);
  return await response.json() as T;
}

function candleGapCount(candles: readonly Candle[]): number {
  let gaps = 0;
  for (let index = 1; index < candles.length; index += 1) {
    if (candles[index].time - candles[index - 1].time !== FOUR_HOURS_SECONDS) gaps += 1;
  }
  return gaps;
}

function normalizeKlines(rows: unknown[][], nowMs: number): Candle[] {
  const byTime = new Map<number, Candle>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 7) continue;
    const openTimeMs = Number(row[0]);
    const closeTimeMs = Number(row[6]);
    const candle: Candle = {
      time: Math.floor(openTimeMs / 1000),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
      closed: true,
    };
    if (closeTimeMs >= nowMs) continue;
    if (![candle.time, candle.open, candle.high, candle.low, candle.close, candle.volume].every(Number.isFinite)) continue;
    if (candle.low <= 0 || candle.high < Math.max(candle.open, candle.close) ||
      candle.low > Math.min(candle.open, candle.close) || candle.volume < 0) continue;
    byTime.set(candle.time, candle);
  }
  return [...byTime.values()].sort((left, right) => left.time - right.time);
}

async function fetchKlinesFromEndpoint(
  endpoint: string,
  symbol: SymbolName,
  startMs: number,
  endMs: number,
  sleepMs: number,
): Promise<unknown[][]> {
  const rows: unknown[][] = [];
  let cursor = startMs;
  for (let page = 0; page < 100; page += 1) {
    const url = `${endpoint}?symbol=${symbol}&interval=4h&limit=1000&startTime=${cursor}&endTime=${endMs}`;
    const pageRows = await requestJson<unknown[][]>(url);
    if (!Array.isArray(pageRows) || !pageRows.length) break;
    rows.push(...pageRows);
    const lastOpen = Number(pageRows.at(-1)?.[0]);
    if (!Number.isFinite(lastOpen) || pageRows.length < 1000 || lastOpen + FOUR_HOURS_MS > endMs) break;
    cursor = lastOpen + FOUR_HOURS_MS;
    if (sleepMs > 0) await sleep(sleepMs);
  }
  return rows;
}

async function fetchKlines(
  symbol: SymbolName,
  startMs: number,
  endMs: number,
  sleepMs: number,
): Promise<Pick<KlineCacheFile, 'source' | 'fallbackFromPerp' | 'fallbackReason' | 'candles'>> {
  const nowMs = Date.now();
  try {
    const rows = await fetchKlinesFromEndpoint(PERP_KLINES, symbol, startMs, endMs, sleepMs);
    const candles = normalizeKlines(rows, nowMs);
    if (!candles.length) throw new Error('Binance USD-M returned no closed 4h candles.');
    return {
      source: 'binance-usdm-perp',
      fallbackFromPerp: false,
      fallbackReason: null,
      candles,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[walkforward-5y] USD-M klines unavailable for ${symbol}; falling back to spot: ${reason}`);
    const rows = await fetchKlinesFromEndpoint(SPOT_KLINES, symbol, startMs, endMs, sleepMs);
    const candles = normalizeKlines(rows, nowMs);
    if (!candles.length) throw new Error(`Binance spot returned no closed 4h candles for ${symbol}.`);
    return {
      source: 'binance-spot-fallback',
      fallbackFromPerp: true,
      fallbackReason: reason,
      candles,
    };
  }
}

function fundingStats(samples: readonly FundingSample[]): {
  count: number;
  meanBps: number;
  medianBps: number;
  p10Bps: number;
  p90Bps: number;
  firstTime: number | null;
  lastTime: number | null;
} {
  const values = samples.map((sample) => sample.bps).filter(Number.isFinite);
  return {
    count: samples.length,
    meanBps: mean(values) ?? 0,
    medianBps: quantile(values, 0.5) ?? 0,
    p10Bps: quantile(values, 0.1) ?? 0,
    p90Bps: quantile(values, 0.9) ?? 0,
    firstTime: samples[0]?.time ?? null,
    lastTime: samples.at(-1)?.time ?? null,
  };
}

async function fetchFundingExact(
  symbol: SymbolName,
  startMs: number,
  endMs: number,
  sleepMs: number,
): Promise<FundingSample[]> {
  const byTime = new Map<number, FundingSample>();
  let cursor = startMs;
  for (let page = 0; page < 100; page += 1) {
    const url = `${FUNDING_URL}?symbol=${symbol}&startTime=${cursor}&endTime=${endMs}&limit=1000`;
    const rows = await requestJson<Array<{ fundingTime: number; fundingRate: string }>>(url);
    if (!Array.isArray(rows) || !rows.length) break;
    for (const row of rows) {
      const fundingTimeMs = Number(row.fundingTime);
      const rate = Number(row.fundingRate);
      if (!Number.isFinite(fundingTimeMs) || !Number.isFinite(rate)) continue;
      // Some Binance rows are one millisecond after the nominal 8h boundary.
      const time = Math.floor(fundingTimeMs / 1000);
      byTime.set(time, { time, bps: rate * 10_000 });
    }
    const last = Number(rows.at(-1)?.fundingTime);
    if (!Number.isFinite(last) || rows.length < 1000) break;
    cursor = last + 1;
    if (sleepMs > 0) await sleep(sleepMs);
  }
  return [...byTime.values()].sort((left, right) => left.time - right.time);
}

async function readPhase0FundingFallback(symbol: SymbolName): Promise<{
  meanBps: number;
  medianBps: number;
  p10Bps: number;
  p90Bps: number;
  count: number;
  manifestPath: string;
}> {
  let lastError: unknown = null;
  for (const manifestPath of [PHASE0_MANIFEST, PHASE0_MANIFEST_LOCAL]) {
    try {
      const raw = JSON.parse(await readFile(manifestPath, 'utf8')) as {
        funding?: Array<{
          symbol: string;
          count: number;
          meanBps: number;
          medianBps: number;
          p10Bps: number;
          p90Bps: number;
        }>;
      };
      const row = raw.funding?.find((entry) => entry.symbol === symbol);
      if (!row || !Number.isFinite(row.meanBps)) throw new Error(`Missing ${symbol} funding mean.`);
      return { ...row, manifestPath };
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`Cannot read Phase 0 funding fallback for ${symbol}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

async function fetchFunding(
  symbol: SymbolName,
  startMs: number,
  endMs: number,
  sleepMs: number,
): Promise<FundingState> {
  let partialSamples: FundingSample[] = [];
  let fallbackReason: string | null = null;
  try {
    partialSamples = await fetchFundingExact(symbol, startMs, endMs, sleepMs);
    const expected = Math.floor((endMs - startMs) / (8 * HOUR_MS));
    const firstTimeMs = (partialSamples[0]?.time ?? 0) * 1000;
    const lastTimeMs = (partialSamples.at(-1)?.time ?? 0) * 1000;
    const coverageOk = firstTimeMs <= startMs + 2 * DAY_MS && lastTimeMs >= endMs - 2 * DAY_MS;
    if (partialSamples.length >= expected * 0.9 && coverageOk) {
      const stats = fundingStats(partialSamples);
      return {
        symbol,
        source: 'binance-usdm-funding',
        exact: true,
        samples: partialSamples,
        ...stats,
        fallbackReason: null,
      };
    }
    fallbackReason =
      `Incomplete funding sample: ${partialSamples.length}/${expected}, ` +
      `first=${dateTime(firstTimeMs || null)}, last=${dateTime(lastTimeMs || null)}.`;
  } catch (error) {
    fallbackReason = error instanceof Error ? error.message : String(error);
  }

  const fallback = await readPhase0FundingFallback(symbol);
  console.warn(`[walkforward-5y] funding fallback for ${symbol}: ${fallbackReason}`);
  return {
    symbol,
    source: 'phase0-manifest-mean',
    exact: false,
    samples: partialSamples,
    count: fallback.count,
    meanBps: fallback.meanBps,
    medianBps: fallback.medianBps,
    p10Bps: fallback.p10Bps,
    p90Bps: fallback.p90Bps,
    firstTime: partialSamples[0]?.time ?? null,
    lastTime: partialSamples.at(-1)?.time ?? null,
    fallbackReason,
  };
}

async function fetchContractRules(): Promise<ContractRule[]> {
  const fallback: ContractRule[] = [
    { symbol: 'BTCUSDT', minQty: 0.001, minNotional: 50, source: 'embedded-conservative-fallback' },
    { symbol: 'ETHUSDT', minQty: 0.001, minNotional: 20, source: 'embedded-conservative-fallback' },
    { symbol: 'SOLUSDT', minQty: 0.01, minNotional: 5, source: 'embedded-conservative-fallback' },
  ];
  try {
    const info = await requestJson<{
      symbols: Array<{
        symbol: string;
        filters: Array<{ filterType: string; minQty?: string; notional?: string }>;
      }>;
    }>(EXCHANGE_INFO_URL);
    return SYMBOLS.map((symbol) => {
      const market = info.symbols.find((entry) => entry.symbol === symbol);
      const lot = market?.filters.find((entry) => entry.filterType === 'LOT_SIZE');
      const minNotional = market?.filters.find((entry) => entry.filterType === 'MIN_NOTIONAL');
      const parsedQty = Number(lot?.minQty);
      const parsedNotional = Number(minNotional?.notional);
      const conservative = fallback.find((entry) => entry.symbol === symbol)!;
      return {
        symbol,
        minQty: Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : conservative.minQty,
        minNotional: Number.isFinite(parsedNotional) && parsedNotional > 0
          ? parsedNotional
          : conservative.minNotional,
        source: 'binance-usdm-exchangeInfo',
      };
    });
  } catch (error) {
    console.warn(`[walkforward-5y] exchangeInfo unavailable; using conservative contract minima: ${error instanceof Error ? error.message : String(error)}`);
    return fallback;
  }
}

function validateCandles(symbol: SymbolName, candles: readonly Candle[], startMs: number): void {
  if (candles.length < 9_500) throw new Error(`${symbol}: only ${candles.length} closed 4h candles; expected approximately 10,950.`);
  const firstMs = candles[0].time * 1000;
  const lastCloseMs = candles.at(-1)!.time * 1000 + FOUR_HOURS_MS - 1;
  if (firstMs > startMs + 2 * DAY_MS) throw new Error(`${symbol}: history starts too late (${dateTime(firstMs)}).`);
  if (lastCloseMs < Date.now() - 36 * HOUR_MS) throw new Error(`${symbol}: cache ends too early (${dateTime(lastCloseMs)}).`);
}

async function buildFreshCache(args: Args, startMs: number, endMs: number): Promise<LoadedCache> {
  await mkdir(args.cache, { recursive: true });
  const candles = new Map<SymbolName, Candle[]>();
  const funding = new Map<SymbolName, FundingState>();
  const manifest: CacheManifest = {
    schema: 'phase2-walkforward-5y-cache-v1',
    generatedAt: new Date().toISOString(),
    window: {
      years: 5,
      startMs,
      endMs,
      start: new Date(startMs).toISOString(),
      end: new Date(endMs).toISOString(),
    },
    klines: [],
    funding: [],
    contractRules: [],
  };

  for (const symbol of SYMBOLS) {
    const fetched = await fetchKlines(symbol, startMs, endMs, args.sleepMs);
    validateCandles(symbol, fetched.candles, startMs);
    const file: KlineCacheFile = {
      schema: 'phase2-5y-kline-v1',
      symbol,
      interval: '4h',
      requestedStartMs: startMs,
      requestedEndMs: endMs,
      fetchedAt: new Date().toISOString(),
      source: fetched.source,
      fallbackFromPerp: fetched.fallbackFromPerp,
      fallbackReason: fetched.fallbackReason,
      candles: fetched.candles,
      gaps: candleGapCount(fetched.candles),
    };
    const json = JSON.stringify(file);
    const fileName = `${symbol}-4h.json`;
    await writeFile(join(args.cache, fileName), json, 'utf8');
    candles.set(symbol, fetched.candles);
    manifest.klines.push({
      symbol,
      fileName,
      bars: fetched.candles.length,
      gaps: file.gaps,
      firstTime: fetched.candles[0].time,
      lastTime: fetched.candles.at(-1)!.time,
      source: fetched.source,
      fallbackFromPerp: fetched.fallbackFromPerp,
      sha256: createHash('sha256').update(json).digest('hex'),
      bytes: Buffer.byteLength(json),
    });
    console.log(
      `[walkforward-5y] ${symbol} klines=${fetched.candles.length} gaps=${file.gaps} ` +
      `source=${file.source} first=${dateTime(fetched.candles[0].time * 1000)} last=${dateTime(fetched.candles.at(-1)!.time * 1000)}`,
    );
    if (args.sleepMs > 0) await sleep(args.sleepMs);
  }

  for (const symbol of SYMBOLS) {
    const state = await fetchFunding(symbol, startMs, endMs, args.sleepMs);
    const file: FundingCacheFile = {
      schema: 'phase2-5y-funding-v1',
      symbol,
      requestedStartMs: startMs,
      requestedEndMs: endMs,
      fetchedAt: new Date().toISOString(),
      source: state.source,
      exact: state.exact,
      fallbackReason: state.fallbackReason,
      samples: state.samples,
      count: state.count,
      meanBps: state.meanBps,
      medianBps: state.medianBps,
      p10Bps: state.p10Bps,
      p90Bps: state.p90Bps,
      firstTime: state.firstTime,
      lastTime: state.lastTime,
    };
    const json = JSON.stringify(file);
    const fileName = `${symbol}-funding.json`;
    await writeFile(join(args.cache, fileName), json, 'utf8');
    funding.set(symbol, state);
    manifest.funding.push({
      symbol,
      fileName,
      source: state.source,
      exact: state.exact,
      count: state.count,
      meanBps: state.meanBps,
      fallbackReason: state.fallbackReason,
      sha256: createHash('sha256').update(json).digest('hex'),
      bytes: Buffer.byteLength(json),
    });
    console.log(
      `[walkforward-5y] ${symbol} funding=${state.count} exact=${state.exact} ` +
      `meanBps=${state.meanBps.toFixed(4)} source=${state.source}`,
    );
    if (args.sleepMs > 0) await sleep(args.sleepMs);
  }

  manifest.contractRules = await fetchContractRules();
  await writeFile(join(args.cache, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return { startMs, endMs, candles, funding, manifest, cacheHit: false };
}

async function tryLoadCache(args: Args, startMs: number, endMs: number): Promise<LoadedCache | null> {
  if (args.refreshData) return null;
  try {
    const manifestPath = join(args.cache, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as CacheManifest;
    if (manifest.schema !== 'phase2-walkforward-5y-cache-v1') return null;
    if (Math.abs(manifest.window.startMs - startMs) > 3 * DAY_MS) return null;
    if (Date.now() - manifest.window.endMs > 36 * HOUR_MS) return null;
    if (manifest.klines.length !== SYMBOLS.length || manifest.funding.length !== SYMBOLS.length) return null;

    const candles = new Map<SymbolName, Candle[]>();
    const funding = new Map<SymbolName, FundingState>();
    for (const symbol of SYMBOLS) {
      const klineEntry = manifest.klines.find((entry) => entry.symbol === symbol);
      const fundingEntry = manifest.funding.find((entry) => entry.symbol === symbol);
      if (!klineEntry || !fundingEntry) return null;

      const klineRaw = await readFile(join(args.cache, klineEntry.fileName), 'utf8');
      if (createHash('sha256').update(klineRaw).digest('hex') !== klineEntry.sha256) return null;
      const klineFile = JSON.parse(klineRaw) as KlineCacheFile;
      if (klineFile.schema !== 'phase2-5y-kline-v1' || klineFile.symbol !== symbol || klineFile.interval !== '4h') return null;
      if (klineFile.candles.length !== klineEntry.bars) return null;
      validateCandles(symbol, klineFile.candles, startMs);
      candles.set(symbol, klineFile.candles);

      const fundingRaw = await readFile(join(args.cache, fundingEntry.fileName), 'utf8');
      if (createHash('sha256').update(fundingRaw).digest('hex') !== fundingEntry.sha256) return null;
      const fundingFile = JSON.parse(fundingRaw) as FundingCacheFile;
      if (fundingFile.schema !== 'phase2-5y-funding-v1' || fundingFile.symbol !== symbol) return null;
      if (!Number.isFinite(fundingFile.meanBps)) return null;
      funding.set(symbol, {
        symbol,
        source: fundingFile.source,
        exact: fundingFile.exact,
        samples: fundingFile.samples,
        meanBps: fundingFile.meanBps,
        medianBps: fundingFile.medianBps,
        p10Bps: fundingFile.p10Bps,
        p90Bps: fundingFile.p90Bps,
        count: fundingFile.count,
        firstTime: fundingFile.firstTime,
        lastTime: fundingFile.lastTime,
        fallbackReason: fundingFile.fallbackReason,
      });
    }
    console.log(`[walkforward-5y] cache hit ${args.cache}`);
    return {
      startMs: manifest.window.startMs,
      endMs: manifest.window.endMs,
      candles,
      funding,
      manifest,
      cacheHit: true,
    };
  } catch (error) {
    console.log(`[walkforward-5y] cache miss: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

async function loadOrFetchCache(args: Args): Promise<LoadedCache> {
  const endMs = Date.now();
  const startMs = endMs - DAYS_5Y * DAY_MS;
  const cached = await tryLoadCache(args, startMs, endMs);
  if (cached) return cached;
  return buildFreshCache(args, startMs, endMs);
}

function buildAtr14(candles: readonly Candle[]): Array<number | null> {
  const atr14: Array<number | null> = Array(candles.length).fill(null);
  const period = 14;
  const decay = (period - 1) / period;
  let atr = 0;
  for (let index = 1; index < candles.length; index += 1) {
    const previous = candles[index - 1];
    const current = candles[index];
    const trueRange = Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close),
    );
    if (index <= period) atr += trueRange / period;
    else atr = atr * decay + trueRange / period;
    if (index >= period) atr14[index] = atr;
  }
  return atr14;
}

function buildDailyEmaDirection(candles: readonly Candle[]): Pick<Indicators, 'emaDirection' | 'dailyBars'> {
  const groups = new Map<number, Candle[]>();
  for (const candle of candles) {
    const bucketMs = Math.floor(candle.time * 1000 / DAY_MS) * DAY_MS;
    const rows = groups.get(bucketMs);
    if (rows) rows.push(candle);
    else groups.set(bucketMs, [candle]);
  }

  const completed: Array<{ availableAtMs: number; candle: Candle }> = [];
  for (const [bucketMs, rows] of [...groups.entries()].sort((left, right) => left[0] - right[0])) {
    if (rows.length !== 6) continue;
    if (rows[0].time * 1000 !== bucketMs) continue;
    if (rows.some((row, index) => index > 0 && row.time !== rows[index - 1].time + FOUR_HOURS_SECONDS)) continue;
    completed.push({
      availableAtMs: bucketMs + DAY_MS,
      candle: {
        time: Math.floor(bucketMs / 1000),
        open: rows[0].open,
        high: Math.max(...rows.map((row) => row.high)),
        low: Math.min(...rows.map((row) => row.low)),
        close: rows.at(-1)!.close,
        volume: rows.reduce((sum, row) => sum + row.volume, 0),
        closed: true,
      },
    });
  }

  const emaDirection: Array<Direction | 'neutral'> = Array(candles.length).fill('neutral');
  let pointer = 0;
  let dailyCount = 0;
  let ema20: number | null = null;
  let ema50: number | null = null;
  for (let index = 0; index < candles.length; index += 1) {
    const availableAtMs = candles[index].time * 1000 + FOUR_HOURS_MS;
    while (pointer < completed.length && completed[pointer].availableAtMs <= availableAtMs) {
      const close = completed[pointer].candle.close;
      ema20 = ema20 === null ? close : ema20 + 2 / 21 * (close - ema20);
      ema50 = ema50 === null ? close : ema50 + 2 / 51 * (close - ema50);
      dailyCount += 1;
      pointer += 1;
    }
    emaDirection[index] = dailyCount >= 50 && ema20 !== null && ema50 !== null
      ? ema20 > ema50
        ? 'long'
        : ema20 < ema50
          ? 'short'
          : 'neutral'
      : 'neutral';
  }
  return { emaDirection, dailyBars: completed.length };
}

function buildIndicators(candles: readonly Candle[]): Indicators {
  const atr14 = buildAtr14(candles);
  const daily = buildDailyEmaDirection(candles);
  return { atr14, ...daily };
}

function buildDonchianLevels(candles: readonly Candle[], n: number): Levels {
  const upper: Array<number | null> = Array(candles.length).fill(null);
  const lower: Array<number | null> = Array(candles.length).fill(null);
  for (let index = n; index < candles.length; index += 1) {
    let high = -Infinity;
    let low = Infinity;
    for (let cursor = index - n; cursor <= index - 1; cursor += 1) {
      high = Math.max(high, candles[cursor].high);
      low = Math.min(low, candles[cursor].low);
    }
    upper[index] = high;
    lower[index] = low;
  }
  return { upper, lower };
}

function buildDataset(cache: LoadedCache, symbol: SymbolName): Dataset {
  const candles = cache.candles.get(symbol);
  const funding = cache.funding.get(symbol);
  if (!candles || !funding) throw new Error(`Missing loaded cache for ${symbol}.`);
  const entryLevels = new Map<number, Levels>();
  for (const n of [30, 40, 55]) entryLevels.set(n, buildDonchianLevels(candles, n));
  const exitLevels = new Map<number, Levels>();
  for (const n of [30, 40, 55]) exitLevels.set(n, buildDonchianLevels(candles, Math.max(2, Math.floor(n / 2))));
  return {
    symbol,
    candles,
    indicators: buildIndicators(candles),
    entryLevels,
    exitLevels,
    funding,
  };
}

function makeConfigs(): StrategyConfig[] {
  const configs: StrategyConfig[] = [];
  for (const donchianN of [30, 40, 55] as const) {
    for (const exitMode of ['DONCHIAN_HALF', 'ATR_TRAIL_3.0'] as const) {
      for (const htfFilter of ['HTF_EMA', 'OFF'] as const) {
        const exitTag = exitMode === 'DONCHIAN_HALF' ? 'DONCHIAN_HALF' : 'ATR_TRAIL';
        configs.push({
          id: `S2_N${donchianN}_${exitTag}_${htfFilter}`,
          label: `Donchian ${donchianN} | ${exitMode} | ${htfFilter}`,
          donchianN,
          exitMode,
          htfFilter,
        });
      }
    }
  }
  return configs;
}

function sideSign(side: Direction): number {
  return side === 'long' ? 1 : -1;
}

function signalAt(config: StrategyConfig, dataset: Dataset, index: number): Direction | null {
  const bar = dataset.candles[index];
  const levels = dataset.entryLevels.get(config.donchianN);
  if (!bar || !levels || index < config.donchianN) return null;
  const upper = levels.upper[index];
  const lower = levels.lower[index];
  if (upper === null || lower === null) return null;
  const allowedLong = config.htfFilter === 'OFF' || dataset.indicators.emaDirection[index] === 'long';
  const allowedShort = config.htfFilter === 'OFF' || dataset.indicators.emaDirection[index] === 'short';
  if (bar.close > upper && allowedLong) return 'long';
  if (bar.close < lower && allowedShort) return 'short';
  return null;
}

function fundingForTrade(
  dataset: Dataset,
  side: Direction,
  entryTime: number,
  exitTime: number,
  hours: number,
): { costPct: number; settlements: number } {
  if (!dataset.funding.exact) {
    return {
      costPct: (dataset.funding.meanBps / 10_000) * (hours / 8) * 100,
      settlements: 0,
    };
  }
  const samples = dataset.funding.samples;
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (samples[middle].time <= entryTime) low = middle + 1;
    else high = middle;
  }
  let bpsSum = 0;
  let settlements = 0;
  for (let index = low; index < samples.length && samples[index].time <= exitTime; index += 1) {
    bpsSum += samples[index].bps;
    settlements += 1;
  }
  return {
    costPct: side === 'long' ? bpsSum / 100 : -bpsSum / 100,
    settlements,
  };
}

function netReturnAtCost(
  side: Direction,
  entryPrice: number,
  exitPrice: number,
  fundingCostPct: number,
  costBps: number,
): number {
  const sign = sideSign(side);
  const fraction = costBps / 10_000;
  const entryExecution = entryPrice * (1 + sign * fraction);
  const exitExecution = exitPrice * (1 - sign * fraction);
  return sign * (exitExecution - entryExecution) / entryExecution * 100 - fundingCostPct;
}

function makeTrade(
  config: StrategyConfig,
  dataset: Dataset,
  position: {
    side: Direction;
    signalIndex: number;
    entryIndex: number;
    entryTime: number;
    entryPrice: number;
    initialStopPrice: number;
  },
  exitIndex: number,
  exitPrice: number,
  exitReason: string,
): Trade {
  const exitTime = dataset.candles[exitIndex].time;
  const hours = Math.max(
    FOUR_HOURS_SECONDS / 3600,
    (exitTime - position.entryTime) / 3600,
  );
  const funding = fundingForTrade(dataset, position.side, position.entryTime, exitTime, hours);
  const sign = sideSign(position.side);
  const gross = sign * (exitPrice - position.entryPrice) / position.entryPrice * 100;
  return {
    configId: config.id,
    symbol: dataset.symbol,
    side: position.side,
    signalIndex: position.signalIndex,
    entryIndex: position.entryIndex,
    exitIndex,
    entryTime: position.entryTime,
    exitTime,
    entryPrice: position.entryPrice,
    exitPrice,
    initialStopPrice: position.initialStopPrice,
    initialStopDistancePct: Math.abs(position.entryPrice - position.initialStopPrice) / position.entryPrice * 100,
    holdingHours: hours,
    fundingSettlements: funding.settlements,
    fundingCostPct: funding.costPct,
    grossReturnPct: gross,
    netReturnPctByCost: {
      5: netReturnAtCost(position.side, position.entryPrice, exitPrice, funding.costPct, 5),
      8: netReturnAtCost(position.side, position.entryPrice, exitPrice, funding.costPct, 8),
      12: netReturnAtCost(position.side, position.entryPrice, exitPrice, funding.costPct, 12),
    },
    exitReason,
  };
}

function simulateRange(config: StrategyConfig, dataset: Dataset, startMs: number, endMs: number): SimulationOutput {
  const candles = dataset.candles;
  const startIndex = lowerBoundByTime(candles, startMs);
  const endIndexExclusive = lowerBoundByTime(candles, endMs);
  const trades: Trade[] = [];
  let position: {
    side: Direction;
    signalIndex: number;
    entryIndex: number;
    entryTime: number;
    entryPrice: number;
    stopPrice: number;
    initialStopPrice: number;
    highestPrice: number;
    lowestPrice: number;
    pendingExitReason: string | null;
  } | null = null;
  let pendingSignal: { side: Direction; signalIndex: number } | null = null;
  let cooldownThrough = -1;
  let censored = 0;
  let signals = 0;

  for (let index = startIndex; index < endIndexExclusive; index += 1) {
    const bar = candles[index];
    if (!bar) continue;
    const previousBar = index > 0 ? candles[index - 1] : null;
    const hasGap = index > startIndex && previousBar !== null &&
      bar.time - previousBar.time !== FOUR_HOURS_SECONDS;

    if (position && position.pendingExitReason) {
      trades.push(makeTrade(config, dataset, position, index, bar.open, position.pendingExitReason));
      position = null;
    }

    if (!position && pendingSignal && index > cooldownThrough && !hasGap) {
      const sign = sideSign(pendingSignal.side);
      const atr = dataset.indicators.atr14[pendingSignal.signalIndex];
      if (atr !== null && Number.isFinite(atr) && atr > 0) {
        const initialStop = bar.open - sign * SL_ATR * atr;
        position = {
          side: pendingSignal.side,
          signalIndex: pendingSignal.signalIndex,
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
    }
    pendingSignal = null;

    if (position && hasGap) {
      trades.push(makeTrade(config, dataset, position, index, bar.open, 'data-gap-exit'));
      position = null;
    }

    if (position) {
      const sign = sideSign(position.side);
      const gapStop = sign > 0 ? bar.open <= position.stopPrice : bar.open >= position.stopPrice;
      const stopTouched = sign > 0 ? bar.low <= position.stopPrice : bar.high >= position.stopPrice;
      if (gapStop || stopTouched) {
        const rawExit = gapStop ? bar.open : position.stopPrice;
        trades.push(makeTrade(config, dataset, position, index, rawExit, gapStop ? 'gap-stop' : 'stop'));
        cooldownThrough = index + COOLDOWN_BARS;
        position = null;
      }
    }

    if (position) {
      position.highestPrice = Math.max(position.highestPrice, bar.high);
      position.lowestPrice = Math.min(position.lowestPrice, bar.low);
      if (config.exitMode === 'ATR_TRAIL_3.0') {
        const atr = dataset.indicators.atr14[index];
        if (atr !== null && Number.isFinite(atr) && atr > 0) {
          if (position.side === 'long') {
            position.stopPrice = Math.max(position.stopPrice, position.highestPrice - TRAIL_ATR * atr);
          } else {
            position.stopPrice = Math.min(position.stopPrice, position.lowestPrice + TRAIL_ATR * atr);
          }
        }
      } else {
        const levels = dataset.exitLevels.get(config.donchianN);
        if (levels) {
          if (position.side === 'long') {
            const lower = levels.lower[index];
            if (lower !== null && bar.close < lower) position.pendingExitReason = 'donchian-half-close';
          } else {
            const upper = levels.upper[index];
            if (upper !== null && bar.close > upper) position.pendingExitReason = 'donchian-half-close';
          }
        }
      }
    }

    if (!position && index + 1 < endIndexExclusive && index + 1 > cooldownThrough) {
      const side = signalAt(config, dataset, index);
      if (side) {
        signals += 1;
        pendingSignal = { side, signalIndex: index };
      }
    }
  }
  if (position) censored += 1;
  return { trades, censored, signals };
}

function summarizeTrades(
  trades: readonly Trade[],
  startMs: number,
  endMs: number,
  costBps: CostBps = 8,
): TradeStats {
  const ordered = [...trades].sort((left, right) =>
    left.exitTime - right.exitTime ||
    left.entryTime - right.entryTime ||
    left.symbol.localeCompare(right.symbol));
  const gross = ordered.map((trade) => trade.grossReturnPct);
  const net = ordered.map((trade) => trade.netReturnPctByCost[costBps]);
  const wins = net.filter((value) => value > 0).length;
  const losses = net.filter((value) => value <= 0).length;
  const positiveNet = net.filter((value) => value > 0).reduce((sum, value) => sum + value, 0);
  const negativeNet = Math.abs(net.filter((value) => value <= 0).reduce((sum, value) => sum + value, 0));
  const averageNet = mean(net);
  const deviation = standardDeviation(net);
  const years = Math.max(0, endMs - startMs) / (365.25 * DAY_MS);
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
  const sumNet = net.length ? net.reduce((sum, value) => sum + value, 0) : null;
  const annualizedNet = sumNet === null || years <= 0 ? null : sumNet / years;
  const exTop2 = [...net].sort((left, right) => right - left).slice(2);
  const longs = ordered.filter((trade) => trade.side === 'long');
  const shorts = ordered.filter((trade) => trade.side === 'short');
  return {
    completed: ordered.length,
    wins,
    losses,
    winRatePct: ordered.length ? wins / ordered.length * 100 : null,
    grossMeanPct: mean(gross),
    netMeanPct: averageNet,
    net5BpsMeanPct: mean(ordered.map((trade) => trade.netReturnPctByCost[5])),
    net8BpsMeanPct: averageNet,
    net12BpsMeanPct: mean(ordered.map((trade) => trade.netReturnPctByCost[12])),
    sumNetPct: sumNet,
    profitFactor: negativeNet > 0 ? positiveNet / negativeNet : null,
    profitFactorInfinite: negativeNet === 0 && positiveNet > 0,
    sharpeAnnualized: sharpe,
    maxDrawdownPct: ordered.length ? drawdown : null,
    annualizedNetPct: annualizedNet,
    calmar: annualizedNet !== null && drawdown > 0 ? annualizedNet / drawdown : null,
    exTop2NetMeanPct: mean(exTop2),
    longTrades: longs.length,
    shortTrades: shorts.length,
    longNetMeanPct: mean(longs.map((trade) => trade.netReturnPctByCost[costBps])),
    shortNetMeanPct: mean(shorts.map((trade) => trade.netReturnPctByCost[costBps])),
    longFundingCostPctSum: longs.reduce((sum, trade) => sum + trade.fundingCostPct, 0),
    shortFundingCostPctSum: shorts.reduce((sum, trade) => sum + trade.fundingCostPct, 0),
  };
}

function runConfig(
  config: StrategyConfig,
  datasets: readonly Dataset[],
  startMs: number,
  endMs: number,
): {
  trades: Trade[];
  tradesBySymbol: Map<SymbolName, Trade[]>;
  pooled: TradeStats;
  symbols: Array<{ symbol: SymbolName; stats: TradeStats }>;
  censored: number;
  signals: number;
} {
  const tradesBySymbol = new Map<SymbolName, Trade[]>();
  let censored = 0;
  let signals = 0;
  for (const dataset of datasets) {
    const output = simulateRange(config, dataset, startMs, endMs);
    tradesBySymbol.set(dataset.symbol, output.trades);
    censored += output.censored;
    signals += output.signals;
  }
  const trades = [...tradesBySymbol.values()].flat();
  return {
    trades,
    tradesBySymbol,
    pooled: summarizeTrades(trades, startMs, endMs, 8),
    symbols: datasets.map((dataset) => ({
      symbol: dataset.symbol,
      stats: summarizeTrades(tradesBySymbol.get(dataset.symbol) ?? [], startMs, endMs, 8),
    })),
    censored,
    signals,
  };
}

function compareConfigResults(left: ConfigResult, right: ConfigResult): number {
  const netDifference = (right.pooled.netMeanPct ?? -Infinity) - (left.pooled.netMeanPct ?? -Infinity);
  if (netDifference !== 0) return netDifference;
  const exTopDifference = (right.pooled.exTop2NetMeanPct ?? -Infinity) -
    (left.pooled.exTop2NetMeanPct ?? -Infinity);
  if (exTopDifference !== 0) return exTopDifference;
  return (right.pooled.profitFactor ?? -Infinity) - (left.pooled.profitFactor ?? -Infinity);
}

function analyzePlateaus(results: readonly ConfigResult[]): PlateauSummary[] {
  const summaries: PlateauSummary[] = [];
  for (const exitMode of ['DONCHIAN_HALF', 'ATR_TRAIL_3.0'] as const) {
    for (const htfFilter of ['HTF_EMA', 'OFF'] as const) {
      const group = results
        .filter((result) => result.config.exitMode === exitMode && result.config.htfFilter === htfFilter)
        .sort((left, right) => left.config.donchianN - right.config.donchianN);
      const positive = group.filter((result) => (result.pooled.netMeanPct ?? -Infinity) > 0);
      const chains: PlateauSummary['chains'] = [];
      let chainStart = 0;
      while (chainStart < group.length) {
        if ((group[chainStart].pooled.netMeanPct ?? -Infinity) <= 0) {
          chainStart += 1;
          continue;
        }
        let chainEnd = chainStart;
        while (chainEnd + 1 < group.length && (group[chainEnd + 1].pooled.netMeanPct ?? -Infinity) > 0) {
          chainEnd += 1;
        }
        const chain = group.slice(chainStart, chainEnd + 1);
        if (chain.length >= 2) {
          chains.push({
            fromN: chain[0].config.donchianN,
            toN: chain.at(-1)!.config.donchianN,
            count: chain.length,
            averageNetMeanPct: mean(chain.map((result) => result.pooled.netMeanPct!)) ?? 0,
          });
        }
        chainStart = chainEnd + 1;
      }
      const n30 = group.find((result) => result.config.donchianN === 30);
      const n40 = group.find((result) => result.config.donchianN === 40);
      const n55 = group.find((result) => result.config.donchianN === 55);
      const n30Positive = (n30?.pooled.netMeanPct ?? -Infinity) > 0;
      const n40Positive = (n40?.pooled.netMeanPct ?? -Infinity) > 0;
      const n55Positive = (n55?.pooled.netMeanPct ?? -Infinity) > 0;
      const n40NeighborStatus: PlateauSummary['n40NeighborStatus'] = !n40Positive
        ? 'not-positive'
        : n30Positive && n55Positive
          ? 'continuous-both'
          : n30Positive
            ? 'continuous-left'
            : n55Positive
              ? 'continuous-right'
              : 'isolated';
      summaries.push({
        exitMode,
        htfFilter,
        positiveNs: positive.map((result) => result.config.donchianN),
        chains,
        n40NeighborStatus,
      });
    }
  }
  return summaries;
}

function buildWalkForwardWindows(startMs: number, endMs: number): WalkForwardWindow[] {
  const windows: WalkForwardWindow[] = [];
  for (let index = 0; index < 20; index += 1) {
    const offsetMonths = index * 6;
    const isStartMs = addUtcMonths(startMs, offsetMonths);
    const isEndMs = addUtcMonths(startMs, offsetMonths + 18);
    const oosStartMs = isEndMs;
    const oosEndMs = Math.min(addUtcMonths(startMs, offsetMonths + 24), endMs);
    if (oosStartMs >= endMs - 10 * DAY_MS) break;
    windows.push({
      index: index + 1,
      isStartMs,
      isEndMs,
      oosStartMs,
      oosEndMs,
      isStart: dateTime(isStartMs),
      isEnd: dateTime(isEndMs),
      oosStart: dateTime(oosStartMs),
      oosEnd: dateTime(oosEndMs),
    });
    if (oosEndMs >= endMs - DAY_MS) break;
  }
  return windows;
}

function tradesBySymbol(trades: readonly Trade[]): Map<SymbolName, Trade[]> {
  const map = new Map<SymbolName, Trade[]>();
  for (const symbol of SYMBOLS) map.set(symbol, []);
  for (const trade of trades) map.get(trade.symbol)!.push(trade);
  return map;
}

function buildWalkForward(
  configs: readonly StrategyConfig[],
  datasets: readonly Dataset[],
  startMs: number,
  endMs: number,
): WalkForwardResult {
  const windows = buildWalkForwardWindows(startMs, endMs);
  const fixedIds = [
    'S2_N40_DONCHIAN_HALF_HTF_EMA',
    'S2_N55_ATR_TRAIL_HTF_EMA',
  ];
  const windowConfigs: WalkForwardConfigWindow[][] = [];

  for (const window of windows) {
    const rows: WalkForwardConfigWindow[] = [];
    for (const config of configs) {
      const inSample = runConfig(config, datasets, window.isStartMs, window.isEndMs);
      const outOfSample = runConfig(config, datasets, window.oosStartMs, window.oosEndMs);
      rows.push({
        configId: config.id,
        isStats: inSample.pooled,
        oosStats: outOfSample.pooled,
      });
    }
    windowConfigs.push(rows);
    console.log(`[walkforward-5y] WF window ${window.index}/${windows.length} complete`);
  }

  const fixed: WalkForwardResult['fixed'] = [];
  for (const configId of fixedIds) {
    const config = configs.find((entry) => entry.id === configId);
    if (!config) throw new Error(`Missing fixed WF config ${configId}.`);
    const oosTrades: Trade[] = [];
    const perWindow: FixedWindowPerformance[] = [];
    for (let index = 0; index < windows.length; index += 1) {
      const row = windowConfigs[index].find((entry) => entry.configId === configId)!;
      const windowTrades: Trade[] = [];
      for (const dataset of datasets) {
        windowTrades.push(...simulateRange(
          config,
          dataset,
          windows[index].oosStartMs,
          windows[index].oosEndMs,
        ).trades);
      }
      oosTrades.push(...windowTrades);
      perWindow.push({
        windowIndex: windows[index].index,
        oosStart: windows[index].oosStart,
        oosEnd: windows[index].oosEnd,
        isTrades: row.isStats.completed,
        isSharpe: row.isStats.sharpeAnnualized,
        oosTrades: row.oosStats.completed,
        oosNetMeanPct: row.oosStats.netMeanPct,
        oosSumNetPct: row.oosStats.sumNetPct,
        positive: (row.oosStats.sumNetPct ?? -Infinity) > 0,
      });
    }
    const symbolMap = tradesBySymbol(oosTrades);
    const oosStartMs = windows[0].oosStartMs;
    const oosEndMs = windows.at(-1)!.oosEndMs;
    fixed.push({
      configId,
      label: config.label,
      pooled: summarizeTrades(oosTrades, oosStartMs, oosEndMs, 8),
      symbols: datasets.map((dataset) => ({
        symbol: dataset.symbol,
        stats: summarizeTrades(symbolMap.get(dataset.symbol) ?? [], oosStartMs, oosEndMs, 8),
      })),
      positiveWindows: perWindow.filter((row) => row.positive).length,
      windowCount: windows.length,
      windows: perWindow,
    });
  }

  const selections: AdaptiveSelection[] = [];
  const adaptiveTrades: Trade[] = [];
  for (let index = 0; index < windows.length; index += 1) {
    const eligible = windowConfigs[index]
      .filter((row) =>
        row.isStats.completed >= MIN_IS_TRADES_FOR_SELECTION &&
        row.isStats.sharpeAnnualized !== null &&
        Number.isFinite(row.isStats.sharpeAnnualized))
      .sort((left, right) =>
        (right.isStats.sharpeAnnualized ?? -Infinity) - (left.isStats.sharpeAnnualized ?? -Infinity) ||
        (right.isStats.netMeanPct ?? -Infinity) - (left.isStats.netMeanPct ?? -Infinity) ||
        left.configId.localeCompare(right.configId));
    const selected = eligible[0] ?? null;
    const config = selected ? configs.find((entry) => entry.id === selected.configId) : null;
    if (selected && config) {
      for (const dataset of datasets) {
        adaptiveTrades.push(...simulateRange(
          config,
          dataset,
          windows[index].oosStartMs,
          windows[index].oosEndMs,
        ).trades);
      }
    }
    selections.push({
      windowIndex: windows[index].index,
      oosStart: windows[index].oosStart,
      oosEnd: windows[index].oosEnd,
      selectedConfigId: selected?.configId ?? null,
      selectedConfigLabel: config?.label ?? null,
      isTrades: selected?.isStats.completed ?? 0,
      isSharpe: selected?.isStats.sharpeAnnualized ?? null,
      oosTrades: selected?.oosStats.completed ?? 0,
      oosNetMeanPct: selected?.oosStats.netMeanPct ?? null,
      oosSumNetPct: selected?.oosStats.sumNetPct ?? null,
      positive: (selected?.oosStats.sumNetPct ?? -Infinity) > 0,
      eligibleConfigs: eligible.length,
    });
  }

  const adaptiveSymbolMap = tradesBySymbol(adaptiveTrades);
  const oosStartMs = windows[0].oosStartMs;
  const oosEndMs = windows.at(-1)!.oosEndMs;
  return {
    windows,
    fixed,
    adaptive: {
      pooled: summarizeTrades(adaptiveTrades, oosStartMs, oosEndMs, 8),
      symbols: datasets.map((dataset) => ({
        symbol: dataset.symbol,
        stats: summarizeTrades(adaptiveSymbolMap.get(dataset.symbol) ?? [], oosStartMs, oosEndMs, 8),
      })),
      positiveWindows: selections.filter((row) => row.positive).length,
      windowCount: windows.length,
      selections,
      perWindowConfigs: windowConfigs,
    },
  };
}

function buildMicroCapitalFromTrades(
  trades: readonly Trade[],
  contractRules: readonly ContractRule[],
): MicroCapitalRow[] {
  return SYMBOLS.map((symbol) => {
    const rule = contractRules.find((entry) => entry.symbol === symbol);
    if (!rule) throw new Error(`Missing contract rule for ${symbol}.`);
    const symbolTrades = trades.filter((trade) => trade.symbol === symbol);
    const distances = symbolTrades.map((trade) => trade.initialStopDistancePct);
    const p90 = quantile(distances, 0.9);
    const p90Fraction = p90 === null ? null : p90 / 100;
    const riskNotionalFraction = p90Fraction && p90Fraction > 0 ? RISK_PER_TRADE_PCT / p90Fraction : Infinity;
    const allowedNotionalFraction = Math.min(MAX_NOTIONAL_PCT, riskNotionalFraction);
    const minEquityAtP90 = p90Fraction && p90Fraction > 0 && allowedNotionalFraction > 0
      ? rule.minNotional / allowedNotionalFraction
      : null;
    const riskForEquity = (equity: number): number | null => {
      if (!p90Fraction || p90Fraction <= 0 || allowedNotionalFraction <= 0) return null;
      const feasibleNotional = equity * allowedNotionalFraction;
      if (feasibleNotional < rule.minNotional) {
        return rule.minNotional * p90Fraction / equity;
      }
      return feasibleNotional * p90Fraction / equity;
    };
    const fit = (equity: number): boolean => {
      if (!p90Fraction || p90Fraction <= 0 || allowedNotionalFraction <= 0) return false;
      return equity * allowedNotionalFraction >= rule.minNotional;
    };
    return {
      symbol,
      trades: symbolTrades.length,
      minNotional: rule.minNotional,
      minQty: rule.minQty,
      stopMedianPct: quantile(distances, 0.5),
      stopP75Pct: quantile(distances, 0.75),
      stopP90Pct: p90,
      minEquityAtP90,
      riskAt60Pct: riskForEquity(60),
      riskAt200Pct: riskForEquity(200),
      fit60: fit(60),
      fit200: fit(200),
    };
  });
}

function buildStudy(cache: LoadedCache): StudyResult {
  const configs = makeConfigs();
  const datasets = SYMBOLS.map((symbol) => buildDataset(cache, symbol));
  const fullResults: ConfigResult[] = configs.map((config) => {
    const run = runConfig(config, datasets, cache.startMs, cache.endMs);
    const positiveSymbols = run.symbols.filter((row) => (row.stats.netMeanPct ?? -Infinity) > 0).length;
    console.log(
      `[walkforward-5y] full ${config.id}: n=${run.pooled.completed} ` +
      `net=${pct(run.pooled.netMeanPct)} PF=${profitFactorText(run.pooled)} pos=${positiveSymbols}/3`,
    );
    return {
      config,
      pooled: run.pooled,
      symbols: run.symbols,
      positiveSymbols,
    };
  });
  const bestResult = [...fullResults].sort(compareConfigResults)[0];
  const plateau = analyzePlateaus(fullResults);

  const keyIds = new Set([
    'S2_N40_DONCHIAN_HALF_HTF_EMA',
    'S2_N55_ATR_TRAIL_HTF_EMA',
    bestResult.config.id,
  ]);
  const keyConfigs = configs.filter((config) => keyIds.has(config.id));
  const years = [
    { year: 2022, regime: '熊市' },
    { year: 2023, regime: '震荡市' },
    { year: 2024, regime: '牛市' },
    { year: 2025, regime: '趋势市' },
    { year: 2026, regime: '波动期' },
  ];
  const yearly: YearConfigResult[] = [];
  for (const yearInfo of years) {
    const yearStart = Date.UTC(yearInfo.year, 0, 1);
    const yearEnd = yearInfo.year === 2026 ? cache.endMs : Date.UTC(yearInfo.year + 1, 0, 1);
    for (const config of keyConfigs) {
      const run = runConfig(config, datasets, yearStart, yearEnd);
      yearly.push({
        year: yearInfo.year,
        regime: yearInfo.regime,
        configId: config.id,
        pooled: run.pooled,
        symbols: run.symbols,
      });
    }
  }

  const walkForward = buildWalkForward(configs, datasets, cache.startMs, cache.endMs);
  const referenceConfig = configs.find((config) => config.id === 'S2_N40_DONCHIAN_HALF_HTF_EMA');
  if (!referenceConfig) throw new Error('Missing S2_N40_DONCHIAN_HALF_HTF_EMA.');
  const referenceTrades = datasets.flatMap((dataset) =>
    simulateRange(referenceConfig, dataset, cache.startMs, cache.endMs).trades);
  const microCapital = buildMicroCapitalFromTrades(referenceTrades, cache.manifest.contractRules);
  return {
    cache,
    datasets,
    configs,
    fullResults,
    bestResult,
    plateau,
    yearly,
    walkForward,
    microCapital,
  };
}

function exportStats(stats: TradeStats): TradeStats {
  return {
    completed: stats.completed,
    wins: stats.wins,
    losses: stats.losses,
    winRatePct: round(stats.winRatePct, 4),
    grossMeanPct: round(stats.grossMeanPct, 6),
    netMeanPct: round(stats.netMeanPct, 6),
    net5BpsMeanPct: round(stats.net5BpsMeanPct, 6),
    net8BpsMeanPct: round(stats.net8BpsMeanPct, 6),
    net12BpsMeanPct: round(stats.net12BpsMeanPct, 6),
    sumNetPct: round(stats.sumNetPct, 6),
    profitFactor: round(stats.profitFactor, 6),
    profitFactorInfinite: stats.profitFactorInfinite,
    sharpeAnnualized: round(stats.sharpeAnnualized, 6),
    maxDrawdownPct: round(stats.maxDrawdownPct, 6),
    annualizedNetPct: round(stats.annualizedNetPct, 6),
    calmar: round(stats.calmar, 6),
    exTop2NetMeanPct: round(stats.exTop2NetMeanPct, 6),
    longTrades: stats.longTrades,
    shortTrades: stats.shortTrades,
    longNetMeanPct: round(stats.longNetMeanPct, 6),
    shortNetMeanPct: round(stats.shortNetMeanPct, 6),
    longFundingCostPctSum: round(stats.longFundingCostPctSum, 6) ?? 0,
    shortFundingCostPctSum: round(stats.shortFundingCostPctSum, 6) ?? 0,
  };
}

function exportConfigResult(result: ConfigResult): object {
  return {
    config: result.config,
    pooled: exportStats(result.pooled),
    symbols: result.symbols.map((row) => ({ symbol: row.symbol, stats: exportStats(row.stats) })),
    positiveSymbols: result.positiveSymbols,
  };
}

function exportYearResult(result: YearConfigResult): object {
  return {
    year: result.year,
    regime: result.regime,
    configId: result.configId,
    pooled: exportStats(result.pooled),
    symbols: result.symbols.map((row) => ({ symbol: row.symbol, stats: exportStats(row.stats) })),
  };
}

function exportWalkForward(walkForward: WalkForwardResult): object {
  return {
    windows: walkForward.windows,
    fixed: walkForward.fixed.map((row) => ({
      configId: row.configId,
      label: row.label,
      pooled: exportStats(row.pooled),
      symbols: row.symbols.map((symbol) => ({ symbol: symbol.symbol, stats: exportStats(symbol.stats) })),
      positiveWindows: row.positiveWindows,
      windowCount: row.windowCount,
      windows: row.windows.map((window) => ({
        ...window,
        isSharpe: round(window.isSharpe, 6),
        oosNetMeanPct: round(window.oosNetMeanPct, 6),
        oosSumNetPct: round(window.oosSumNetPct, 6),
      })),
    })),
    adaptive: {
      pooled: exportStats(walkForward.adaptive.pooled),
      symbols: walkForward.adaptive.symbols.map((row) => ({
        symbol: row.symbol,
        stats: exportStats(row.stats),
      })),
      positiveWindows: walkForward.adaptive.positiveWindows,
      windowCount: walkForward.adaptive.windowCount,
      selections: walkForward.adaptive.selections.map((selection) => ({
        ...selection,
        isSharpe: round(selection.isSharpe, 6),
        oosNetMeanPct: round(selection.oosNetMeanPct, 6),
        oosSumNetPct: round(selection.oosSumNetPct, 6),
      })),
      perWindowConfigs: walkForward.adaptive.perWindowConfigs.map((rows) => rows.map((row) => ({
        configId: row.configId,
        isStats: exportStats(row.isStats),
        oosStats: exportStats(row.oosStats),
      }))),
    },
  };
}

function exportMicroCapital(rows: readonly MicroCapitalRow[]): object[] {
  return rows.map((row) => ({
    ...row,
    stopMedianPct: round(row.stopMedianPct, 6),
    stopP75Pct: round(row.stopP75Pct, 6),
    stopP90Pct: round(row.stopP90Pct, 6),
    minEquityAtP90: round(row.minEquityAtP90, 6),
    riskAt60Pct: round(row.riskAt60Pct, 8),
    riskAt200Pct: round(row.riskAt200Pct, 8),
  }));
}

function n40StatusText(status: PlateauSummary['n40NeighborStatus']): string {
  switch (status) {
    case 'continuous-both': return 'N30/N40/N55 全部正期望';
    case 'continuous-left': return 'N30/N40 连续为正';
    case 'continuous-right': return 'N40/N55 连续为正';
    case 'isolated': return 'N40 孤立尖峰';
    case 'not-positive': return 'N40 非正';
    default: return '样本不足';
  }
}

function fundingCadence(samples: readonly FundingSample[]): Array<{ hours: number; count: number }> {
  const counts = new Map<number, number>();
  for (let index = 1; index < samples.length; index += 1) {
    const hours = Math.round((samples[index].time - samples[index - 1].time) / 3600);
    if (hours <= 0) continue;
    counts.set(hours, (counts.get(hours) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([hours, count]) => ({ hours, count }));
}

function fundingCadenceText(samples: readonly FundingSample[]): string {
  const cadence = fundingCadence(samples);
  return cadence.length ? cadence.map((row) => `${row.hours}h×${row.count}`).join(', ') : '-';
}

function configOrder(left: ConfigResult, right: ConfigResult): number {
  return left.config.donchianN - right.config.donchianN ||
    left.config.exitMode.localeCompare(right.config.exitMode) ||
    left.config.htfFilter.localeCompare(right.config.htfFilter);
}

function getYearResult(study: StudyResult, configId: string, year: number): YearConfigResult | undefined {
  return study.yearly.find((row) => row.configId === configId && row.year === year);
}

function conclusionsFor(study: StudyResult): string[] {
  const lines: string[] = [];
  const best = study.bestResult;
  lines.push(
    `5 年全样本按 Pooled 净均值选出的最高组为 \`${best.config.id}\`：` +
    `${best.pooled.completed} 笔，净均值 ${pct(best.pooled.netMeanPct)}，PF ${profitFactorText(best.pooled)}，` +
    `Sharpe ${num(best.pooled.sharpeAnnualized)}，MDD ${pct(best.pooled.maxDrawdownPct, 2)}。`,
  );
  const robustChains = study.plateau.flatMap((row) =>
    row.chains.filter((chain) => chain.count >= 2).map((chain) => ({ row, chain })));
  if (robustChains.length) {
    lines.push(
      '连续正期望链：' +
      robustChains.map(({ row, chain }) =>
        `${row.exitMode}/${row.htfFilter} 的 N${chain.fromN}-N${chain.toN}（均值 ${pct(chain.averageNetMeanPct)}）`).join('；') +
      '。参数高原并非只看 N40 单点。',
    );
  } else {
    lines.push('未发现任何相邻 N 值同时为正的连续正期望链，参数高原证据不足。');
  }
  const fixedN40 = 'S2_N40_DONCHIAN_HALF_HTF_EMA';
  const fixedN55 = 'S2_N55_ATR_TRAIL_HTF_EMA';
  for (const configId of [fixedN40, fixedN55]) {
    const y22 = getYearResult(study, configId, 2022);
    const y23 = getYearResult(study, configId, 2023);
    lines.push(
      `\`${configId}\` 在 2022 熊市为 ${y22?.pooled.completed ?? 0} 笔 / 净均值 ${pct(y22?.pooled.netMeanPct)} / ` +
      `总净 ${pct(y22?.pooled.sumNetPct)}；2023 震荡市为 ${y23?.pooled.completed ?? 0} 笔 / ` +
      `净均值 ${pct(y23?.pooled.netMeanPct)} / 总净 ${pct(y23?.pooled.sumNetPct)}。`,
    );
  }
  const y22N40 = getYearResult(study, fixedN40, 2022);
  const y22N55 = getYearResult(study, fixedN55, 2022);
  const y25Best = getYearResult(study, best.config.id, 2025);
  lines.push(
    '年度稳健性判定：' +
    `N40 Donchian-half 在 2022 熊市净均值 ${pct(y22N40?.pooled.netMeanPct)}，未通过熊市压力测试；` +
    `N55 ATR trailing 在 2022 仅为 ${pct(y22N55?.pooled.netMeanPct)}，但 5 年最优组在 2025 为 ` +
    `${pct(y25Best?.pooled.netMeanPct)}。因此“全样本参数高原存在”不能等同于“逐自然年稳定盈利”。`,
  );
  const fixedA = study.walkForward.fixed[0];
  lines.push(
    `固定参数 WF（${fixedA.configId}）拼接 OOS：${fixedA.pooled.completed} 笔，净均值 ` +
    `${pct(fixedA.pooled.netMeanPct)}，PF ${profitFactorText(fixedA.pooled)}，Sharpe ` +
    `${num(fixedA.pooled.sharpeAnnualized)}，MDD ${pct(fixedA.pooled.maxDrawdownPct, 2)}，` +
    `Ex-Top2 ${pct(fixedA.pooled.exTop2NetMeanPct)}，盈利窗口 ${fixedA.positiveWindows}/${fixedA.windowCount}。`,
  );
  const adaptive = study.walkForward.adaptive;
  lines.push(
    `动态选参 WF 拼接 OOS：${adaptive.pooled.completed} 笔，净均值 ${pct(adaptive.pooled.netMeanPct)}，` +
    `PF ${profitFactorText(adaptive.pooled)}，Sharpe ${num(adaptive.pooled.sharpeAnnualized)}，` +
    `MDD ${pct(adaptive.pooled.maxDrawdownPct, 2)}，Ex-Top2 ${pct(adaptive.pooled.exTop2NetMeanPct)}，` +
    `盈利窗口 ${adaptive.positiveWindows}/${adaptive.windowCount}。`,
  );
  lines.push(
    '微资金按 P90 止损距离、1x 杠杆、85% 最大名义与 1.5% 单笔风险上限评估：' +
    study.microCapital.map((row) =>
      `${row.symbol} 最低权益 ${usd(row.minEquityAtP90)}，60U ${row.fit60 ? '可行' : '不可行'}，` +
      `200U ${row.fit200 ? '可行' : '不可行'}`).join('；') + '。',
  );
  return lines;
}

function renderMarkdown(study: StudyResult, generatedAt: string, runtimeSeconds: number): string {
  const cache = study.cache;
  const lines: string[] = [];
  const orderedResults = [...study.fullResults].sort(configOrder);
  const fallbackFunding = [...cache.funding.values()].filter((row) => !row.exact);
  const spotFallback = cache.manifest.klines.filter((row) => row.fallbackFromPerp);

  lines.push('# Phase 2 · 5 年跨牛熊 4h 趋势策略 Walk-Forward 严苛复验');
  lines.push('');
  lines.push(
    `生成时间：${generatedAt}　|　运行耗时：${runtimeSeconds.toFixed(1)} 秒　|　` +
    `数据窗口：${dateTime(cache.startMs)} → ${dateTime(cache.endMs)}　|　缓存：${cache.cacheHit ? '复用' : '重新拉取'}`,
  );
  lines.push('');
  lines.push('## 结论先行');
  lines.push('');
  for (const conclusion of conclusionsFor(study)) lines.push(`- ${conclusion}`);
  lines.push('');
  lines.push('> 这是离线事件级研究，不是组合级实盘净值。Pooled 将三标的按同一单位名义合并，不处理跨标的保证金占用与同时持仓。');
  lines.push('');
  lines.push('## 数据来源与完整性');
  lines.push('');
  if (fallbackFunding.length) {
    lines.push(
      `**显著声明：${fallbackFunding.map((row) => row.symbol).join('、')} 的逐笔 8h 资金费样本不完整，` +
      '回测改用 `F:\\codex_project\\deepdeek工作区\\trend-workbench\\outputs\\phase0-cache\\manifest.json` 的历史均值。**',
    );
    lines.push('');
  } else {
    lines.push(
      '**资金费声明：三标的均使用 Binance USD-M 完整逐笔 fundingRate 结算样本，并按交易方向逐结算点计费；' +
      '标准为 8h，若交易所特殊时期出现 2h/4h 结算则按真实时间与费率计入。**',
    );
    lines.push('');
  }
  if (spotFallback.length) {
    lines.push(
      `**K 线降级声明：${spotFallback.map((row) => row.symbol).join('、')} 的 USD-M K 线不可达，实际使用 Binance 现货 K 线。**`,
    );
    lines.push('');
  }
  lines.push('| 标的 | 4h bars | 首根 | 末根 | 缺口 | 实际 K 线源 | USD-M 降级 |');
  lines.push('| --- | ---: | --- | --- | ---: | --- | --- |');
  for (const row of cache.manifest.klines) {
    lines.push(
      `| ${row.symbol} | ${row.bars} | ${dateTime(row.firstTime * 1000)} | ${dateTime(row.lastTime * 1000)} | ` +
      `${row.gaps} | ${row.source} | ${row.fallbackFromPerp ? '是' : '否'} |`,
    );
  }
  lines.push('');
  lines.push('| 标的 | funding 源 | 逐笔完整 | 样本数 | 结算间隔分布 | 首结算 | 末结算 | 均值 bps/8h | P10 | P90 | 降级原因 |');
  lines.push('| --- | --- | --- | ---: | --- | --- | --- | ---: | ---: | ---: | --- |');
  for (const symbol of SYMBOLS) {
    const funding = cache.funding.get(symbol)!;
    lines.push(
      `| ${symbol} | ${funding.source} | ${funding.exact ? '是' : '否'} | ${funding.count} | ` +
      `${fundingCadenceText(funding.samples)} | ` +
      `${dateTime(funding.firstTime === null ? null : funding.firstTime * 1000)} | ` +
      `${dateTime(funding.lastTime === null ? null : funding.lastTime * 1000)} | ` +
      `${num(funding.meanBps, 4)} | ${num(funding.p10Bps, 4)} | ${num(funding.p90Bps, 4)} | ` +
      `${funding.fallbackReason ?? '-'} |`,
    );
  }
  lines.push('');
  lines.push('### 严格时序口径');
  lines.push('');
  lines.push('- `t` 收盘确认 Donchian 突破，`t+1` 开盘入场；`t+1` 的 ATR14 取自信号 `t` 收盘，初始止损为 2.0×ATR14。');
  lines.push('- `HTF_EMA` 仅使用完整收盘的 1d K 线；4h 聚合出的 1d 必须恰好有 6 根连续 4h，且日线收盘后才进入 EMA20/50。');
  lines.push('- `DONCHIAN_HALF` 在收盘确认，次根开盘退出；`ATR_TRAIL_3.0` 的 Chandelier 止损用当根收盘数据更新，次根生效。');
  lines.push('- 同根止损与反转信号一律先止损；跳空止损按开盘价；止损后冷却 2 根；每个标的独立单仓。');
  lines.push('- 逐笔 funding 按 `(entryTime, exitTime]` 的每个结算点计费：多头 `+bps`，空头 `-bps`；正值为支付资金费。');
  lines.push('- 基准成本单边 8 bps；净收益同时给出 5/8/12 bps 敏感性。PF、Sharpe、MDD、Calmar 均为交易事件口径。');
  lines.push('');
  lines.push('## 表 1 · 5 年全样本参数高原总表（Pooled 4h）');
  lines.push('');
  lines.push('净收益已扣双边成本与方向性资金费；`资金费Σ` 为正表示支付，为负表示收取。');
  lines.push('');
  lines.push('| N | 退出 | HTF | 笔数 | 胜率 | 毛均值 | 净5 | 净8 | 净12 | PF | Sharpe | MDD | Calmar | Ex-Top2 | 正标的 | 多/空 n | 多/空净均值 | 多/空资金费Σ |');
  lines.push('| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |');
  for (const result of orderedResults) {
    const stats = result.pooled;
    const bestMark = result.config.id === study.bestResult.config.id ? ' ★' : '';
    lines.push(
      `| ${result.config.donchianN}${bestMark} | ${result.config.exitMode} | ${result.config.htfFilter} | ` +
      `${stats.completed} | ${pct(stats.winRatePct)} | ${pct(stats.grossMeanPct)} | ` +
      `${pct(stats.net5BpsMeanPct)} | ${pct(stats.net8BpsMeanPct)} | ${pct(stats.net12BpsMeanPct)} | ` +
      `${profitFactorText(stats)} | ${num(stats.sharpeAnnualized)} | ${pct(stats.maxDrawdownPct, 2)} | ` +
      `${num(stats.calmar)} | ${pct(stats.exTop2NetMeanPct)} | ${result.positiveSymbols}/3 | ` +
      `${stats.longTrades}/${stats.shortTrades} | ${pct(stats.longNetMeanPct)}/${pct(stats.shortNetMeanPct)} | ` +
      `${pct(stats.longFundingCostPctSum)}/${pct(stats.shortFundingCostPctSum)} |`,
    );
  }
  lines.push('');
  lines.push('### 参数高原连续性');
  lines.push('');
  lines.push('| 退出 | HTF | 正期望 N | 连续链 | N40 邻域判定 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const row of study.plateau) {
    lines.push(
      `| ${row.exitMode} | ${row.htfFilter} | ${row.positiveNs.join(', ') || '-'} | ` +
      `${row.chains.map((chain) => `N${chain.fromN}-N${chain.toN} (${pct(chain.averageNetMeanPct)})`).join('；') || '-'} | ` +
      `${n40StatusText(row.n40NeighborStatus)} |`,
    );
  }
  lines.push('');
  lines.push('### 表 1 单标的分项');
  lines.push('');
  lines.push('| 配置 | 标的 | 笔数 | 净8均值 | PF | Sharpe | MDD | Ex-Top2 | 多/空 n | 多/空净均值 |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |');
  for (const result of orderedResults) {
    for (const row of result.symbols) {
      lines.push(
        `| \`${result.config.id}\` | ${row.symbol} | ${row.stats.completed} | ${pct(row.stats.netMeanPct)} | ` +
        `${profitFactorText(row.stats)} | ${num(row.stats.sharpeAnnualized)} | ${pct(row.stats.maxDrawdownPct, 2)} | ` +
        `${pct(row.stats.exTop2NetMeanPct)} | ${row.stats.longTrades}/${row.stats.shortTrades} | ` +
        `${pct(row.stats.longNetMeanPct)}/${pct(row.stats.shortNetMeanPct)} |`,
      );
    }
  }
  lines.push('');
  lines.push('## 表 2 · 分自然年稳定性（独立切片）');
  lines.push('');
  lines.push('每年独立模拟，跨年持仓在年末剔除；因此该表检验年度稳健性，不等同于连续资金曲线。');
  lines.push('');
  lines.push('| 年份 | 市场标签 | 配置 | 笔数 | 净均值 | 总净收益 | PF | MDD | 正标的数 |');
  lines.push('| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of study.yearly) {
    const positiveSymbols = row.symbols.filter((symbol) => (symbol.stats.netMeanPct ?? -Infinity) > 0).length;
    lines.push(
      `| ${row.year} | ${row.regime} | \`${row.configId}\` | ${row.pooled.completed} | ` +
      `${pct(row.pooled.netMeanPct)} | ${pct(row.pooled.sumNetPct)} | ${profitFactorText(row.pooled)} | ` +
      `${pct(row.pooled.maxDrawdownPct, 2)} | ${positiveSymbols}/3 |`,
    );
  }
  lines.push('');
  lines.push('### 表 2 单标的分项');
  lines.push('');
  lines.push('| 年份 | 配置 | 标的 | 笔数 | 净均值 | 总净收益 | PF | MDD |');
  lines.push('| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const row of study.yearly) {
    for (const symbol of row.symbols) {
      lines.push(
        `| ${row.year} | \`${row.configId}\` | ${symbol.symbol} | ${symbol.stats.completed} | ` +
        `${pct(symbol.stats.netMeanPct)} | ${pct(symbol.stats.sumNetPct)} | ${profitFactorText(symbol.stats)} | ` +
        `${pct(symbol.stats.maxDrawdownPct, 2)} |`,
      );
    }
  }
  lines.push('');
  lines.push('## 表 3A · 锁定参数 Walk-Forward');
  lines.push('');
  lines.push('18 个月训练 IS → 6 个月 OOS，步进 6 个月；固定参数没有任何 OOS 选参自由度。');
  lines.push('');
  lines.push('| 配置 | OOS 笔数 | 胜率 | 净均值 | PF | Sharpe | MDD | Calmar | Ex-Top2 | 盈利窗口 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of study.walkForward.fixed) {
    lines.push(
      `| \`${row.configId}\` | ${row.pooled.completed} | ${pct(row.pooled.winRatePct)} | ${pct(row.pooled.netMeanPct)} | ` +
      `${profitFactorText(row.pooled)} | ${num(row.pooled.sharpeAnnualized)} | ${pct(row.pooled.maxDrawdownPct, 2)} | ` +
      `${num(row.pooled.calmar)} | ${pct(row.pooled.exTop2NetMeanPct)} | ${row.positiveWindows}/${row.windowCount} |`,
    );
  }
  lines.push('');
  lines.push('| 窗口 | OOS 区间 | 配置 | IS 笔数 | IS Sharpe | OOS 笔数 | OOS 净均值 | OOS 总净 | 盈利 |');
  lines.push('| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const fixed of study.walkForward.fixed) {
    for (const window of fixed.windows) {
      lines.push(
        `| ${window.windowIndex} | ${window.oosStart.slice(0, 10)} → ${window.oosEnd.slice(0, 10)} | ` +
        `\`${fixed.configId}\` | ${window.isTrades} | ${num(window.isSharpe)} | ${window.oosTrades} | ` +
        `${pct(window.oosNetMeanPct)} | ${pct(window.oosSumNetPct)} | ${window.positive ? '是' : '否'} |`,
      );
    }
  }
  lines.push('');
  lines.push('## 表 3B · 动态选参 Walk-Forward');
  lines.push('');
  lines.push('每个窗口只用前 18 个月 IS 的 12 组结果，按 IS Sharpe 排序；要求 IS 笔数 ≥ 25，选中后冻结到随后 6 个月 OOS。');
  lines.push('');
  lines.push('| 窗口 | OOS 区间 | 选中配置 | IS 笔数 | IS Sharpe | OOS 笔数 | OOS 净均值 | OOS 总净 | 盈利 | 合格组数 |');
  lines.push('| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | ---: |');
  for (const row of study.walkForward.adaptive.selections) {
    lines.push(
      `| ${row.windowIndex} | ${row.oosStart.slice(0, 10)} → ${row.oosEnd.slice(0, 10)} | ` +
      `\`${row.selectedConfigId ?? 'NO_ELIGIBLE_CONFIG'}\` | ${row.isTrades} | ${num(row.isSharpe)} | ` +
      `${row.oosTrades} | ${pct(row.oosNetMeanPct)} | ${pct(row.oosSumNetPct)} | ${row.positive ? '是' : '否'} | ` +
      `${row.eligibleConfigs} |`,
    );
  }
  const adaptive = study.walkForward.adaptive;
  lines.push('');
  lines.push('| 动态 WF 汇总 | 笔数 | 净均值 | PF | Sharpe | MDD | Calmar | Ex-Top2 | 盈利窗口 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  lines.push(
    `| 全部 OOS 拼接 | ${adaptive.pooled.completed} | ${pct(adaptive.pooled.netMeanPct)} | ` +
    `${profitFactorText(adaptive.pooled)} | ${num(adaptive.pooled.sharpeAnnualized)} | ` +
    `${pct(adaptive.pooled.maxDrawdownPct, 2)} | ${num(adaptive.pooled.calmar)} | ` +
    `${pct(adaptive.pooled.exTop2NetMeanPct)} | ${adaptive.positiveWindows}/${adaptive.windowCount} |`,
  );
  lines.push('');
  lines.push('### 表 3 单标的分项');
  lines.push('');
  lines.push('| 口径 | 标的 | 笔数 | 净均值 | PF | Sharpe | MDD | Ex-Top2 |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const fixed of study.walkForward.fixed) {
    for (const row of fixed.symbols) {
      lines.push(
        `| 固定 ${fixed.configId} | ${row.symbol} | ${row.stats.completed} | ${pct(row.stats.netMeanPct)} | ` +
        `${profitFactorText(row.stats)} | ${num(row.stats.sharpeAnnualized)} | ${pct(row.stats.maxDrawdownPct, 2)} | ` +
        `${pct(row.stats.exTop2NetMeanPct)} |`,
      );
    }
  }
  for (const row of adaptive.symbols) {
    lines.push(
      `| 动态选参 | ${row.symbol} | ${row.stats.completed} | ${pct(row.stats.netMeanPct)} | ` +
      `${profitFactorText(row.stats)} | ${num(row.stats.sharpeAnnualized)} | ${pct(row.stats.maxDrawdownPct, 2)} | ` +
      `${pct(row.stats.exTop2NetMeanPct)} |`,
    );
  }
  lines.push('');
  lines.push('## 表 4 · 60U / 200U 微资金可行性');
  lines.push('');
  lines.push(
    `基于 \`S2_N40_DONCHIAN_HALF_HTF_EMA\` 的 2×ATR14 初始止损距离；1x 杠杆、最大名义 ${MAX_NOTIONAL_PCT * 100}%、` +
    `单笔风险上限 ${RISK_PER_TRADE_PCT * 100}%。最低权益按 P90 止损距离与交易所最小名义取约束。`,
  );
  lines.push('');
  lines.push('| 标的 | 样本笔数 | 最小名义 | 最小数量 | 止损中位 | P75 | P90 | P90 下最低权益 | 60U 实际止损风险 | 200U 实际止损风险 | 60U | 200U |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |');
  for (const row of study.microCapital) {
    lines.push(
      `| ${row.symbol} | ${row.trades} | ${usd(row.minNotional)} | ${row.minQty} | ${pct(row.stopMedianPct)} | ` +
      `${pct(row.stopP75Pct)} | ${pct(row.stopP90Pct)} | ${usd(row.minEquityAtP90)} | ` +
      `${pct(row.riskAt60Pct === null ? null : row.riskAt60Pct * 100, 2)} | ` +
      `${pct(row.riskAt200Pct === null ? null : row.riskAt200Pct * 100, 2)} | ` +
      `${row.fit60 ? '适配' : '不适配'} | ${row.fit200 ? '适配' : '不适配'} |`,
    );
  }
  lines.push('');
  lines.push('### 合约最小值来源');
  lines.push('');
  lines.push('| 标的 | minQty | minNotional | 来源 |');
  lines.push('| --- | ---: | ---: | --- |');
  for (const rule of cache.manifest.contractRules) {
    lines.push(`| ${rule.symbol} | ${rule.minQty} | ${usd(rule.minNotional)} | ${rule.source} |`);
  }
  lines.push('');
  lines.push('## 解释边界');
  lines.push('');
  lines.push('- 事件级 MDD 是逐笔净收益的可加回撤，不是复利权益曲线；Calmar 使用“累计净收益/年数 ÷ 事件级 MDD”。');
  lines.push('- Pooled 跨标的统计可能出现三标的同日持仓，实盘 60U/200U 账户受保证金与最小名义约束，不能直接按 Pooled 名义规模执行。');
  lines.push('- 现货降级 K 线与永续 K 线存在基差、成交量和影线差异；报告中已逐标的列明实际来源。');
  lines.push('- 结果只覆盖固定 12 组参数，不做二次调优；5 年最优组仍可能受少数肥尾交易影响，必须结合 Ex-Top2、分年和 OOS 共同判断。');
  lines.push('- 本报告不构成收益承诺或生产上线结论。');
  lines.push('');
  return lines.join('\n');
}

function buildJsonPayload(study: StudyResult, generatedAt: string, runtimeSeconds: number): object {
  return {
    schema: 'phase2-walkforward-5y-v1',
    generatedAt,
    runtimeSeconds: Number(runtimeSeconds.toFixed(3)),
    data: {
      cacheHit: study.cache.cacheHit,
      cacheDirectory: join(WORKSPACE_ROOT, 'outputs', 'phase2-5y-cache'),
      window: study.cache.manifest.window,
      sources: study.cache.manifest.klines,
      funding: study.cache.manifest.funding,
      fundingCadence: Object.fromEntries(
        [...study.cache.funding.entries()].map(([symbol, state]) => [symbol, fundingCadence(state.samples)]),
      ),
      contractRules: study.cache.manifest.contractRules,
    },
    method: {
      timeframe: '4h',
      symbols: SYMBOLS,
      configs: 12,
      signalToEntry: 't close signal -> t+1 open',
      initialStop: '2.0 x causal Wilder ATR14',
      exits: ['DONCHIAN_HALF next-open after close confirmation', 'ATR_TRAIL_3.0 next-bar Chandelier stop'],
      sameBarPriority: 'stop first',
      gapStop: 'current open',
      cooldownBars: COOLDOWN_BARS,
      funding: 'exact directional settlement samples in (entryTime, exitTime], fallback to Phase 0 manifest mean',
      costsBpsPerSide: COST_BPS,
      baseCostBpsPerSide: BASE_COST_BPS,
      walkForward: '18-month IS -> 6-month OOS, 6-month step',
      adaptiveSelection: 'highest IS Sharpe with IS trades >= 25',
      pooled: 'unit-notional trade event aggregation; no cross-symbol portfolio netting',
      maxNotionalPct: MAX_NOTIONAL_PCT,
      riskPerTradePct: RISK_PER_TRADE_PCT,
    },
    bestConfigId: study.bestResult.config.id,
    conclusions: conclusionsFor(study),
    plateau: study.plateau,
    fullSample: study.fullResults.map(exportConfigResult),
    yearly: study.yearly.map(exportYearResult),
    walkForward: exportWalkForward(study.walkForward),
    microCapital: exportMicroCapital(study.microCapital),
  };
}

async function run(argv: string[]): Promise<void> {
  const started = Date.now();
  const args = parseArgs(argv);
  await mkdir(args.cache, { recursive: true });
  await mkdir(args.reports, { recursive: true });
  const cache = await loadOrFetchCache(args);
  const study = buildStudy(cache);
  const generatedAt = new Date().toISOString();
  const runtimeSeconds = (Date.now() - started) / 1000;
  const markdownPath = join(args.reports, 'phase2-walkforward-5y.md');
  const jsonPath = join(args.reports, 'phase2-walkforward-5y.json');
  await writeFile(markdownPath, renderMarkdown(study, generatedAt, runtimeSeconds), 'utf8');
  await writeFile(jsonPath, JSON.stringify(buildJsonPayload(study, generatedAt, runtimeSeconds), null, 2), 'utf8');
  console.log(`[walkforward-5y] report markdown: ${markdownPath}`);
  console.log(`[walkforward-5y] report json: ${jsonPath}`);
  console.log(`[walkforward-5y] completed in ${runtimeSeconds.toFixed(1)}s`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
}
