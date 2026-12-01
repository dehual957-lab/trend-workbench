/**
 * Shared types, dataset loaders, causal higher-TF aggregation, exact funding
 * settlement accounting, and Walk-Forward evaluation utilities for offline
 * Chan-theory & workbench multi-regime research.
 *
 * Offline research only — never imported by production workbench or trade-engine.
 */
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Candle, Interval } from '../../lib/market-types.ts';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const WORKSPACE_ROOT = resolve(SCRIPT_DIR, '../../../..');
export const RESEARCH_CACHE_DIR = join(WORKSPACE_ROOT, 'outputs', 'chan-research-cache');
export const RESEARCH_RESULTS_DIR = join(WORKSPACE_ROOT, 'outputs', 'chan-research-results');

export const DEV_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'] as const;
export const BLIND_SYMBOLS = ['BNBUSDT', 'DOGEUSDT', 'XRPUSDT', 'AVAXUSDT'] as const;
export const ALL_SYMBOLS = [...DEV_SYMBOLS, ...BLIND_SYMBOLS] as const;

export type ResearchSymbol = (typeof ALL_SYMBOLS)[number];
export type ResearchInterval = '15m' | '1h' | '4h' | '1d';

export interface RichCandle extends Candle {
  /** Unix timestamp in seconds (open time of bar) */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Quote asset volume (USDT) */
  quoteVolume: number;
  /** Binance native taker buy base asset volume */
  takerBuyVolume: number;
  /** Binance native taker buy quote asset volume (USDT) */
  takerBuyQuoteVolume: number;
  /** Number of trades inside the bar */
  trades: number;
  closed: true;
}

export interface KlineDataset {
  schema: 'chan-research-kline-v1';
  symbol: string;
  interval: ResearchInterval;
  source: 'binance-usdm-perp';
  requestedStartMs: number;
  requestedEndMs: number;
  fetchedAt: string;
  gaps: number;
  candles: RichCandle[];
}

export interface FundingSample {
  /** Settlement timestamp in Unix seconds */
  time: number;
  /** Funding rate in basis points (e.g. 1.0 = 0.01%) */
  bps: number;
}

export interface FundingDataset {
  schema: 'chan-research-funding-v1';
  symbol: string;
  source: 'binance-usdm-funding';
  fetchedAt: string;
  count: number;
  meanBps: number;
  medianBps: number;
  p10Bps: number;
  p90Bps: number;
  samples: FundingSample[];
}

export function intervalToSeconds(interval: ResearchInterval | Interval): number {
  switch (interval) {
    case '1m': return 60;
    case '5m': return 300;
    case '15m': return 900;
    case '30m': return 1800;
    case '1h': return 3600;
    case '4h': return 14400;
    case '1d': return 86400;
    default: throw new Error(`Unsupported interval: ${interval}`);
  }
}

export async function loadKlines(
  symbol: string,
  interval: ResearchInterval,
  cacheDir = RESEARCH_CACHE_DIR,
): Promise<KlineDataset> {
  const file = join(cacheDir, `${symbol}-${interval}.json`);
  const raw = await readFile(file, 'utf8');
  return JSON.parse(raw) as KlineDataset;
}

export async function loadFunding(
  symbol: string,
  cacheDir = RESEARCH_CACHE_DIR,
): Promise<FundingDataset> {
  const file = join(cacheDir, `${symbol}-funding.json`);
  const raw = await readFile(file, 'utf8');
  return JSON.parse(raw) as FundingDataset;
}

/**
 * Strictly causal aggregation of 4h candles into completed UTC 1d candles.
 * A daily bar is emitted ONLY when all 6 consecutive 4h bars for that UTC day exist.
 */
export function aggregate4hTo1d(bars4h: readonly RichCandle[]): RichCandle[] {
  const out: RichCandle[] = [];
  const DAY = 86400;
  let bucketDay = -1;
  let count = 0;
  let open = 0;
  let high = -Infinity;
  let low = Infinity;
  let close = 0;
  let volume = 0;
  let quoteVolume = 0;
  let takerBuyVolume = 0;
  let takerBuyQuoteVolume = 0;
  let trades = 0;

  for (const b of bars4h) {
    const dayStart = Math.floor(b.time / DAY) * DAY;
    if (dayStart !== bucketDay) {
      bucketDay = dayStart;
      count = 0;
      open = b.open;
      high = b.high;
      low = b.low;
      close = b.close;
      volume = b.volume;
      quoteVolume = b.quoteVolume;
      takerBuyVolume = b.takerBuyVolume;
      takerBuyQuoteVolume = b.takerBuyQuoteVolume;
      trades = b.trades;
      count = 1;
    } else {
      high = Math.max(high, b.high);
      low = Math.min(low, b.low);
      close = b.close;
      volume += b.volume;
      quoteVolume += b.quoteVolume;
      takerBuyVolume += b.takerBuyVolume;
      takerBuyQuoteVolume += b.takerBuyQuoteVolume;
      trades += b.trades;
      count++;
    }
    if (count === 6 && b.time === bucketDay + 20 * 3600) {
      out.push({
        time: bucketDay,
        open,
        high,
        low,
        close,
        volume,
        quoteVolume,
        takerBuyVolume,
        takerBuyQuoteVolume,
        trades,
        closed: true,
      });
    }
  }
  return out;
}

/**
 * Exact directional funding cost in percentage points (e.g. +0.02 means PAID 0.02%).
 * Binary searches all settlement timestamps in (entryTimeSec, exitTimeSec].
 */
export function calcExactFundingPct(
  samples: readonly FundingSample[],
  side: 'long' | 'short',
  entryTimeSec: number,
  exitTimeSec: number,
): number {
  if (samples.length === 0 || exitTimeSec <= entryTimeSec) return 0;
  // Lower bound for first sample > entryTimeSec
  let lo = 0;
  let hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid].time <= entryTimeSec) lo = mid + 1;
    else hi = mid;
  }
  let bpsSum = 0;
  for (let i = lo; i < samples.length && samples[i].time <= exitTimeSec; i++) {
    bpsSum += side === 'long' ? samples[i].bps : -samples[i].bps;
  }
  return bpsSum / 100; // 1 bps = 0.01%
}

/**
 * Causal trailing average funding rate (bps/8h) over the last `lookbackCount`
 * settlements strictly at or before `asOfSec`.
 */
export function getTrailingFundingBps(
  samples: readonly FundingSample[],
  asOfSec: number,
  lookbackCount = 3,
): { latestBps: number; meanBps: number; count: number } {
  if (samples.length === 0) return { latestBps: 0, meanBps: 0, count: 0 };
  // Upper bound for last sample <= asOfSec
  let lo = 0;
  let hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid].time <= asOfSec) lo = mid + 1;
    else hi = mid;
  }
  const endIdx = lo - 1;
  if (endIdx < 0) return { latestBps: 0, meanBps: 0, count: 0 };
  const startIdx = Math.max(0, endIdx - lookbackCount + 1);
  let sum = 0;
  const count = endIdx - startIdx + 1;
  for (let i = startIdx; i <= endIdx; i++) sum += samples[i].bps;
  return {
    latestBps: samples[endIdx].bps,
    meanBps: sum / count,
    count,
  };
}

export interface TradeRecord {
  symbol: string;
  interval: ResearchInterval;
  strategy: string;
  side: 'long' | 'short';
  regime?: string;
  signalTime: number;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  initialStop: number;
  riskPct: number;
  holdingBars: number;
  grossPct: number;
  fundingPct: number;
  /** Net return % at 8 bps per side (16 bps round-trip) + exact funding */
  netPct8: number;
  /** Net return % at 5 bps per side */
  netPct5: number;
  /** Net return % at 12 bps per side */
  netPct12: number;
  /** Net R multiple at 8 bps per side */
  netR8: number;
  exitReason: string;
  positionScale?: number;
}

export interface PerformanceSummary {
  trades: number;
  winRate: number;
  grossMeanPct: number;
  netMean5Pct: number;
  netMean8Pct: number;
  netMean12Pct: number;
  totalNet8Pct: number;
  meanNetR8: number;
  profitFactor8: number;
  sharpe8: number;
  maxDrawdown8Pct: number;
  calmar8: number;
  exTop2Net8Pct: number;
  avgHoldingBars: number;
  avgRiskPct: number;
  longCount: number;
  shortCount: number;
  longNet8Pct: number;
  shortNet8Pct: number;
  fundingTotalPct: number;
}

export function summarizeTrades(
  trades: readonly TradeRecord[],
  spanYearsOverride?: number,
): PerformanceSummary {
  const n = trades.length;
  if (n === 0) {
    return {
      trades: 0,
      winRate: 0,
      grossMeanPct: 0,
      netMean5Pct: 0,
      netMean8Pct: 0,
      netMean12Pct: 0,
      totalNet8Pct: 0,
      meanNetR8: 0,
      profitFactor8: 0,
      sharpe8: 0,
      maxDrawdown8Pct: 0,
      calmar8: 0,
      exTop2Net8Pct: 0,
      avgHoldingBars: 0,
      avgRiskPct: 0,
      longCount: 0,
      shortCount: 0,
      longNet8Pct: 0,
      shortNet8Pct: 0,
      fundingTotalPct: 0,
    };
  }

  const ordered = [...trades].sort((a, b) => a.exitTime - b.exitTime || a.entryTime - b.entryTime);
  let wins = 0;
  let sumGross = 0;
  let sum5 = 0;
  let sum8 = 0;
  let sum12 = 0;
  let sumR8 = 0;
  let pos8 = 0;
  let neg8 = 0;
  let sumBars = 0;
  let sumRisk = 0;
  let longCount = 0;
  let shortCount = 0;
  let longSum8 = 0;
  let shortSum8 = 0;
  let fundingSum = 0;

  let equity = 0;
  let peak = 0;
  let maxDd = 0;

  for (const t of ordered) {
    const scale = t.positionScale ?? 1;
    const g = t.grossPct * scale;
    const n5 = t.netPct5 * scale;
    const n8 = t.netPct8 * scale;
    const n12 = t.netPct12 * scale;
    if (n8 > 0) {
      wins++;
      pos8 += n8;
    } else if (n8 < 0) {
      neg8 += Math.abs(n8);
    }
    sumGross += g;
    sum5 += n5;
    sum8 += n8;
    sum12 += n12;
    sumR8 += t.netR8;
    sumBars += t.holdingBars;
    sumRisk += t.riskPct;
    fundingSum += t.fundingPct * scale;
    if (t.side === 'long') {
      longCount++;
      longSum8 += n8;
    } else {
      shortCount++;
      shortSum8 += n8;
    }
    equity += n8;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDd) maxDd = dd;
  }

  const mean8 = sum8 / n;
  let variance = 0;
  for (const t of ordered) {
    const n8 = t.netPct8 * (t.positionScale ?? 1);
    variance += (n8 - mean8) ** 2;
  }
  const std8 = n > 1 ? Math.sqrt(variance / (n - 1)) : 0;

  const minTime = Math.min(...ordered.map((t) => t.entryTime));
  const maxTime = Math.max(...ordered.map((t) => t.exitTime));
  const spanYears =
    spanYearsOverride && spanYearsOverride > 0
      ? spanYearsOverride
      : Math.max((maxTime - minTime) / (365 * 86400), 1 / 12);
  const tradesPerYear = n / spanYears;
  const sharpe8 = std8 > 1e-9 ? (mean8 / std8) * Math.sqrt(tradesPerYear) : 0;
  const annualReturnPct = sum8 / spanYears;
  const calmar8 = maxDd > 1e-6 ? annualReturnPct / maxDd : annualReturnPct > 0 ? 99 : 0;
  const pf8 = neg8 > 1e-9 ? pos8 / neg8 : pos8 > 0 ? 99 : 0;

  const sortedByNet = ordered.map((t) => t.netPct8 * (t.positionScale ?? 1)).sort((a, b) => b - a);
  const exTop2 =
    n > 2 ? sortedByNet.slice(2).reduce((a, b) => a + b, 0) / (n - 2) : mean8;

  return {
    trades: n,
    winRate: (wins / n) * 100,
    grossMeanPct: sumGross / n,
    netMean5Pct: sum5 / n,
    netMean8Pct: mean8,
    netMean12Pct: sum12 / n,
    totalNet8Pct: sum8,
    meanNetR8: sumR8 / n,
    profitFactor8: pf8,
    sharpe8,
    maxDrawdown8Pct: maxDd,
    calmar8,
    exTop2Net8Pct: exTop2,
    avgHoldingBars: sumBars / n,
    avgRiskPct: sumRisk / n,
    longCount,
    shortCount,
    longNet8Pct: longCount > 0 ? longSum8 / longCount : 0,
    shortNet8Pct: shortCount > 0 ? shortSum8 / shortCount : 0,
    fundingTotalPct: fundingSum,
  };
}

/**
 * Precompute Wilder ATR14, Wilder ADX14 (+DI/-DI), EMA20/EMA50, BBW20, and
 * strictly prior percentile ranks (zero look-ahead) for an entire candle series.
 */
export interface IndicatorSeries {
  atr14: (number | null)[];
  atrPct: (number | null)[];
  adx14: (number | null)[];
  plusDI: (number | null)[];
  minusDI: (number | null)[];
  adxSlope3: (number | null)[];
  ema20: (number | null)[];
  ema50: (number | null)[];
  volMa20: (number | null)[];
  volRatio: (number | null)[];
  bbw20: (number | null)[];
  volPct252: (number | null)[];
  bbwPct100: (number | null)[];
  shockRatio: (number | null)[];
  takerBuyShare: number[];
  takerBuyShareMa5: number[];
}

function priorPercentile(arr: readonly (number | null)[], idx: number, lookback: number, minSamples: number): number | null {
  const curr = arr[idx];
  if (curr === null || !Number.isFinite(curr)) return null;
  const start = Math.max(0, idx - lookback);
  let total = 0;
  let less = 0;
  let equal = 0;
  for (let i = start; i < idx; i++) {
    const v = arr[i];
    if (v === null || !Number.isFinite(v)) continue;
    total++;
    if (v < curr) less++;
    else if (v === curr) equal++;
  }
  if (total < minSamples) return null;
  return ((less + 0.5 * equal) / total) * 100;
}

export function computeIndicatorSeries(candles: readonly RichCandle[]): IndicatorSeries {
  const n = candles.length;
  const atr14: (number | null)[] = new Array(n).fill(null);
  const atrPct: (number | null)[] = new Array(n).fill(null);
  const adx14: (number | null)[] = new Array(n).fill(null);
  const plusDI: (number | null)[] = new Array(n).fill(null);
  const minusDI: (number | null)[] = new Array(n).fill(null);
  const adxSlope3: (number | null)[] = new Array(n).fill(null);
  const ema20: (number | null)[] = new Array(n).fill(null);
  const ema50: (number | null)[] = new Array(n).fill(null);
  const volMa20: (number | null)[] = new Array(n).fill(null);
  const volRatio: (number | null)[] = new Array(n).fill(null);
  const bbw20: (number | null)[] = new Array(n).fill(null);
  const volPct252: (number | null)[] = new Array(n).fill(null);
  const bbwPct100: (number | null)[] = new Array(n).fill(null);
  const shockRatio: (number | null)[] = new Array(n).fill(null);
  const takerBuyShare: number[] = new Array(n).fill(0.5);
  const takerBuyShareMa5: number[] = new Array(n).fill(0.5);

  if (n === 0) {
    return {
      atr14, atrPct, adx14, plusDI, minusDI, adxSlope3,
      ema20, ema50, volMa20, volRatio, bbw20, volPct252, bbwPct100,
      shockRatio, takerBuyShare, takerBuyShareMa5,
    };
  }

  const tr = new Float64Array(n);
  const pdm = new Float64Array(n);
  const mdm = new Float64Array(n);

  tr[0] = candles[0].high - candles[0].low;
  for (let i = 1; i < n; i++) {
    const c = candles[i];
    const p = candles[i - 1];
    tr[i] = Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
    const up = c.high - p.high;
    const dn = p.low - c.low;
    pdm[i] = up > dn && up > 0 ? up : 0;
    mdm[i] = dn > up && dn > 0 ? dn : 0;
  }

  // Wilder ATR14 & ADX14
  const P = 14;
  if (n > P) {
    let smTr = 0;
    let smPdm = 0;
    let smMdm = 0;
    for (let i = 1; i <= P; i++) {
      smTr += tr[i];
      smPdm += pdm[i];
      smMdm += mdm[i];
    }
    const dxArr = new Float64Array(n);
    for (let i = P; i < n; i++) {
      if (i > P) {
        smTr = smTr - smTr / P + tr[i];
        smPdm = smPdm - smPdm / P + pdm[i];
        smMdm = smMdm - smMdm / P + mdm[i];
      }
      const atr = smTr / P;
      atr14[i] = atr;
      atrPct[i] = candles[i].close > 0 ? (atr / candles[i].close) * 100 : null;
      const pdi = smTr > 0 ? (smPdm / smTr) * 100 : 0;
      const mdi = smTr > 0 ? (smMdm / smTr) * 100 : 0;
      plusDI[i] = pdi;
      minusDI[i] = mdi;
      const sumDi = pdi + mdi;
      dxArr[i] = sumDi > 0 ? (Math.abs(pdi - mdi) / sumDi) * 100 : 0;

      if (i === 2 * P - 1) {
        let dxSum = 0;
        for (let k = P; k <= i; k++) dxSum += dxArr[k];
        adx14[i] = dxSum / P;
      } else if (i > 2 * P - 1) {
        adx14[i] = ((adx14[i - 1]! * (P - 1)) + dxArr[i]) / P;
      }
      if (i >= 3 && adx14[i] !== null && adx14[i - 3] !== null) {
        adxSlope3[i] = adx14[i]! - adx14[i - 3]!;
      }
      if (i > P && atr14[i - 1] && atr14[i - 1]! > 0) {
        shockRatio[i] = tr[i] / atr14[i - 1]!;
      }
    }
  }

  // EMA20 & EMA50
  const a20 = 2 / 21;
  const a50 = 2 / 51;
  let e20 = candles[0].close;
  let e50 = candles[0].close;
  for (let i = 0; i < n; i++) {
    const close = candles[i].close;
    e20 = i === 0 ? close : close * a20 + e20 * (1 - a20);
    e50 = i === 0 ? close : close * a50 + e50 * (1 - a50);
    if (i >= 19) ema20[i] = e20;
    if (i >= 49) ema50[i] = e50;
  }

  // Volume MA20, BBW20, Taker Buy Share
  let volSum = 0;
  let closeSum = 0;
  let closeSqSum = 0;
  let tbsSum5 = 0;
  for (let i = 0; i < n; i++) {
    const c = candles[i];
    const tbs = c.volume > 0 ? Math.min(1, Math.max(0, c.takerBuyVolume / c.volume)) : 0.5;
    takerBuyShare[i] = tbs;
    tbsSum5 += tbs;
    if (i >= 5) tbsSum5 -= takerBuyShare[i - 5];
    takerBuyShareMa5[i] = tbsSum5 / Math.min(i + 1, 5);

    volSum += c.volume;
    closeSum += c.close;
    closeSqSum += c.close * c.close;
    if (i >= 20) {
      volSum -= candles[i - 20].volume;
      closeSum -= candles[i - 20].close;
      closeSqSum -= candles[i - 20].close * candles[i - 20].close;
    }
    if (i >= 19) {
      const maV = volSum / 20;
      volMa20[i] = maV;
      volRatio[i] = maV > 0 ? c.volume / maV : 1;
      const meanC = closeSum / 20;
      const varC = Math.max(0, closeSqSum / 20 - meanC * meanC);
      const sdC = Math.sqrt(varC);
      bbw20[i] = meanC > 0 ? (4 * sdC) / meanC : 0;
    }
  }

  // Strictly prior percentiles
  for (let i = 0; i < n; i++) {
    volPct252[i] = priorPercentile(atrPct, i, 252, 60);
    bbwPct100[i] = priorPercentile(bbw20, i, 100, 40);
  }

  return {
    atr14, atrPct, adx14, plusDI, minusDI, adxSlope3,
    ema20, ema50, volMa20, volRatio, bbw20, volPct252, bbwPct100,
    shockRatio, takerBuyShare, takerBuyShareMa5,
  };
}
