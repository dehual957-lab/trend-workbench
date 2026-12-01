/**
 * Expanded 24-Coin Binance USD-M Perpetual Universe Fetcher (Offline Research Only).
 *
 * Keeps the existing 7 cached coins (BTC/ETH/SOL + BNB/DOGE/XRP/AVAX) intact and
 * fetches 17 additional high-liquidity USDT perpetuals across diverse coin archetypes:
 *   - Legacy / Payments / Mean-Reverting: LTC, BCH, ADA, TRX, ETC
 *   - Core Infra / DeFi / L1: LINK, DOT, ATOM, UNI, AAVE, NEAR, FIL
 *   - High-Beta L1 / L2: SUI, APT, ARB, OP
 *   - Meme / High-Vol Impulse: 1000PEPE, 1000SHIB (we pick 17 new = 24 total)
 *
 * Also saves real Binance `exchangeInfo` filters (`minNotional`, `stepSize`, `tickSize`,
 * `onboardDate`) + 24h volume into `outputs/chan-research-cache/universe-meta.json`.
 *
 * Usage:
 *   node --experimental-strip-types work/chan-market/scripts/research/fetch-expanded-universe.ts
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ALL_SYMBOLS,
  RESEARCH_CACHE_DIR,
  intervalToSeconds,
  type FundingDataset,
  type FundingSample,
  type KlineDataset,
  type ResearchInterval,
  type RichCandle,
} from './common.ts';

const EXCHANGE_INFO_URL = 'https://fapi.binance.com/fapi/v1/exchangeInfo';
const TICKER_24H_URL = 'https://fapi.binance.com/fapi/v1/ticker/24hr';
const PERP_KLINES = 'https://fapi.binance.com/fapi/v1/klines';
const FUNDING_URL = 'https://fapi.binance.com/fapi/v1/fundingRate';
const DAY_MS = 86_400_000;

export const NEW_BLIND_SYMBOLS = [
  // Legacy / Payments / Mean-Reverting candidates
  'LTCUSDT',
  'BCHUSDT',
  'ADAUSDT',
  'TRXUSDT',
  'ETCUSDT',
  // Infra / Oracle / DeFi / L1
  'LINKUSDT',
  'DOTUSDT',
  'ATOMUSDT',
  'UNIUSDT',
  'AAVEUSDT',
  'NEARUSDT',
  // High-Beta L1 / L2
  'SUIUSDT',
  'APTUSDT',
  'ARBUSDT',
  'OPUSDT',
  // Meme / High-Vol Impulse
  '1000PEPEUSDT',
  '1000SHIBUSDT',
] as const;

export const UNIVERSE_24_SYMBOLS = [
  ...ALL_SYMBOLS,
  ...NEW_BLIND_SYMBOLS,
] as const;

export interface SymbolExchangeMeta {
  symbol: string;
  cohort: 'DEV_3' | 'BLIND1_4' | 'BLIND2_17';
  status: string;
  onboardDateMs: number;
  onboardDateIso: string;
  minNotional: number;
  minQty: number;
  stepSize: number;
  tickSize: number;
  lastPrice: number;
  quoteVolume24hUsd: number;
  bars4h: number;
  bars1h: number;
  fundingCount: number;
  span4hYears: number;
  span1hYears: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJsonWithRetry(url: string, retries = 5): Promise<unknown> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'trend-workbench-research/1.0' },
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status === 429 || res.status === 418 || res.status >= 500) {
        const wait = Math.min(10_000, 600 * 2 ** attempt);
        await sleep(wait);
        lastErr = new Error(`HTTP ${res.status} for ${url}`);
        continue;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      await sleep(Math.min(8000, 500 * 2 ** attempt));
    }
  }
  throw lastErr;
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return sorted[base + 1] !== undefined
    ? sorted[base] + rest * (sorted[base + 1] - sorted[base])
    : sorted[base];
}

async function fetchKlinesJob(
  symbol: string,
  interval: ResearchInterval,
  days: number,
  endMs: number,
  onboardDateMs: number,
): Promise<KlineDataset> {
  const intervalSec = intervalToSeconds(interval);
  const intervalMs = intervalSec * 1000;
  const alignedEndMs = Math.floor(endMs / intervalMs) * intervalMs - intervalMs;
  const rawStartMs = alignedEndMs - days * DAY_MS;
  const startMs = Math.max(rawStartMs, onboardDateMs > 0 ? onboardDateMs : rawStartMs);

  const byTime = new Map<number, RichCandle>();
  let cursor = startMs;
  let pages = 0;
  const maxPages = Math.ceil(((alignedEndMs - startMs) / (1500 * intervalMs))) + 15;

  while (cursor <= alignedEndMs && pages < maxPages) {
    pages++;
    const url = `${PERP_KLINES}?symbol=${symbol}&interval=${interval}&startTime=${cursor}&endTime=${alignedEndMs}&limit=1500`;
    const rows = (await fetchJsonWithRetry(url)) as unknown[][];
    if (!Array.isArray(rows) || rows.length === 0) break;

    let lastOpenMs = -1;
    for (const r of rows) {
      const openMs = Number(r[0]);
      const closeMs = Number(r[6]);
      if (!Number.isFinite(openMs) || closeMs > endMs) continue;
      const open = Number(r[1]);
      const high = Number(r[2]);
      const low = Number(r[3]);
      const close = Number(r[4]);
      const volume = Number(r[5]);
      const quoteVolume = Number(r[7]);
      const trades = Number(r[8]);
      const takerBuyVolume = Number(r[9]);
      const takerBuyQuoteVolume = Number(r[10]);
      if (!(open > 0 && high > 0 && low > 0 && close > 0)) continue;
      const sec = Math.floor(openMs / 1000);
      byTime.set(sec, {
        time: sec,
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
      if (openMs > lastOpenMs) lastOpenMs = openMs;
    }

    if (lastOpenMs < 0) break;
    const nextCursor = lastOpenMs + intervalMs;
    if (nextCursor <= cursor) break;
    cursor = nextCursor;
    if (rows.length < 1500 && cursor > alignedEndMs) break;
    await sleep(65);
  }

  const candles = [...byTime.values()].sort((a, b) => a.time - b.time);
  let gaps = 0;
  for (let i = 1; i < candles.length; i++) {
    const dt = candles[i].time - candles[i - 1].time;
    if (dt > intervalSec) {
      gaps += Math.round(dt / intervalSec) - 1;
    }
  }

  return {
    schema: 'chan-research-kline-v1',
    symbol,
    interval,
    source: 'binance-usdm-perp',
    requestedStartMs: startMs,
    requestedEndMs: alignedEndMs,
    fetchedAt: new Date().toISOString(),
    gaps,
    candles,
  };
}

async function fetchFundingJob(
  symbol: string,
  days: number,
  endMs: number,
  onboardDateMs: number,
): Promise<FundingDataset> {
  const rawStartMs = endMs - days * DAY_MS;
  const startMs = Math.max(rawStartMs, onboardDateMs > 0 ? onboardDateMs : rawStartMs);
  const byTime = new Map<number, FundingSample>();
  let cursor = startMs;
  let pages = 0;

  while (cursor <= endMs && pages < 40) {
    pages++;
    const url = `${FUNDING_URL}?symbol=${symbol}&startTime=${cursor}&endTime=${endMs}&limit=1000`;
    const rows = (await fetchJsonWithRetry(url)) as Array<{
      fundingTime: number;
      fundingRate: string;
    }>;
    if (!Array.isArray(rows) || rows.length === 0) break;

    let lastMs = -1;
    for (const r of rows) {
      const ft = Number(r.fundingTime);
      const rate = Number(r.fundingRate);
      if (!Number.isFinite(ft) || !Number.isFinite(rate)) continue;
      const sec = Math.floor(ft / 1000);
      byTime.set(sec, { time: sec, bps: rate * 10_000 });
      if (ft > lastMs) lastMs = ft;
    }

    if (lastMs < 0) break;
    const nextCursor = lastMs + 1;
    if (nextCursor <= cursor) break;
    cursor = nextCursor;
    if (rows.length < 1000) break;
    await sleep(65);
  }

  const samples = [...byTime.values()].sort((a, b) => a.time - b.time);
  const bps = samples.map((s) => s.bps).sort((a, b) => a - b);
  const meanBps = bps.length > 0 ? bps.reduce((a, b) => a + b, 0) / bps.length : 0;

  return {
    schema: 'chan-research-funding-v1',
    symbol,
    source: 'binance-usdm-funding',
    fetchedAt: new Date().toISOString(),
    count: samples.length,
    meanBps,
    medianBps: quantile(bps, 0.5),
    p10Bps: quantile(bps, 0.1),
    p90Bps: quantile(bps, 0.9),
    samples,
  };
}

async function runPool<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  let idx = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const current = items[idx++];
      await worker(current);
    }
  });
  await Promise.all(runners);
}

async function main() {
  await mkdir(RESEARCH_CACHE_DIR, { recursive: true });
  const refresh = process.argv.includes('--refresh');

  // Anchor endMs to existing BTCUSDT-4h cache so all 24 coins share the exact same end horizon!
  let endMs = Date.now();
  const btc4hPath = join(RESEARCH_CACHE_DIR, 'BTCUSDT-4h.json');
  if (existsSync(btc4hPath)) {
    const btc = JSON.parse(await readFile(btc4hPath, 'utf8')) as KlineDataset;
    const lastCandle = btc.candles[btc.candles.length - 1];
    if (lastCandle) {
      endMs = (lastCandle.time + 14400) * 1000 + 60_000;
      console.log(`[universe] Anchored end horizon to existing BTCUSDT-4h last bar: ${new Date(lastCandle.time * 1000).toISOString()}`);
    }
  }

  console.log('[universe] Fetching Binance USD-M exchangeInfo & 24hr tickers...');
  const [exInfo, tickers] = (await Promise.all([
    fetchJsonWithRetry(EXCHANGE_INFO_URL),
    fetchJsonWithRetry(TICKER_24H_URL),
  ])) as [
    { symbols: Array<{ symbol: string; status: string; onboardDate: number; filters: Array<Record<string, string>> }> },
    Array<{ symbol: string; lastPrice: string; quoteVolume: string }>,
  ];

  const exMap = new Map(exInfo.symbols.map((s) => [s.symbol, s]));
  const tkMap = new Map(tickers.map((t) => [t.symbol, t]));

  const metaBySymbol = new Map<string, SymbolExchangeMeta>();

  for (const symbol of UNIVERSE_24_SYMBOLS) {
    const ex = exMap.get(symbol);
    const tk = tkMap.get(symbol);
    if (!ex) {
      throw new Error(`Symbol ${symbol} not found in Binance USD-M exchangeInfo`);
    }
    const minNotionalFilter = ex.filters.find((f) => f.filterType === 'MIN_NOTIONAL');
    const lotFilter = ex.filters.find((f) => f.filterType === 'LOT_SIZE');
    const priceFilter = ex.filters.find((f) => f.filterType === 'PRICE_FILTER');
    const cohort: SymbolExchangeMeta['cohort'] =
      symbol === 'BTCUSDT' || symbol === 'ETHUSDT' || symbol === 'SOLUSDT'
        ? 'DEV_3'
        : symbol === 'BNBUSDT' || symbol === 'DOGEUSDT' || symbol === 'XRPUSDT' || symbol === 'AVAXUSDT'
          ? 'BLIND1_4'
          : 'BLIND2_17';

    metaBySymbol.set(symbol, {
      symbol,
      cohort,
      status: ex.status,
      onboardDateMs: ex.onboardDate,
      onboardDateIso: new Date(ex.onboardDate).toISOString().slice(0, 10),
      minNotional: Number(minNotionalFilter?.notional ?? 5),
      minQty: Number(lotFilter?.minQty ?? 0.001),
      stepSize: Number(lotFilter?.stepSize ?? 0.001),
      tickSize: Number(priceFilter?.tickSize ?? 0.0001),
      lastPrice: Number(tk?.lastPrice ?? 0),
      quoteVolume24hUsd: Number(tk?.quoteVolume ?? 0),
      bars4h: 0,
      bars1h: 0,
      fundingCount: 0,
      span4hYears: 0,
      span1hYears: 0,
    });
  }

  type Job = { symbol: string; kind: '4h' | '1h' | 'funding' };
  const jobs: Job[] = [];
  for (const symbol of NEW_BLIND_SYMBOLS) {
    jobs.push({ symbol, kind: '4h' });
    jobs.push({ symbol, kind: '1h' });
    jobs.push({ symbol, kind: 'funding' });
  }

  let done = 0;
  await runPool(jobs, 3, async (job) => {
    const meta = metaBySymbol.get(job.symbol)!;
    const outPath = join(
      RESEARCH_CACHE_DIR,
      job.kind === 'funding' ? `${job.symbol}-funding.json` : `${job.symbol}-${job.kind}.json`,
    );
    if (!refresh && existsSync(outPath)) {
      done++;
      return;
    }
    if (job.kind === '4h') {
      const ds = await fetchKlinesJob(job.symbol, '4h', 1825, endMs, meta.onboardDateMs);
      await writeFile(outPath, JSON.stringify(ds));
      console.log(`[${++done}/${jobs.length}] ${job.symbol} 4h: ${ds.candles.length} bars (gaps=${ds.gaps})`);
    } else if (job.kind === '1h') {
      const ds = await fetchKlinesJob(job.symbol, '1h', 1095, endMs, meta.onboardDateMs);
      await writeFile(outPath, JSON.stringify(ds));
      console.log(`[${++done}/${jobs.length}] ${job.symbol} 1h: ${ds.candles.length} bars (gaps=${ds.gaps})`);
    } else {
      const ds = await fetchFundingJob(job.symbol, 1825, endMs, meta.onboardDateMs);
      await writeFile(outPath, JSON.stringify(ds));
      console.log(`[${++done}/${jobs.length}] ${job.symbol} funding: ${ds.count} samples (mean=${ds.meanBps.toFixed(3)} bps)`);
    }
  });

  // Collect stats for all 24 symbols
  const allMeta: SymbolExchangeMeta[] = [];
  for (const symbol of UNIVERSE_24_SYMBOLS) {
    const meta = metaBySymbol.get(symbol)!;
    const k4 = JSON.parse(await readFile(join(RESEARCH_CACHE_DIR, `${symbol}-4h.json`), 'utf8')) as KlineDataset;
    const k1 = JSON.parse(await readFile(join(RESEARCH_CACHE_DIR, `${symbol}-1h.json`), 'utf8')) as KlineDataset;
    const fd = JSON.parse(await readFile(join(RESEARCH_CACHE_DIR, `${symbol}-funding.json`), 'utf8')) as FundingDataset;
    meta.bars4h = k4.candles.length;
    meta.bars1h = k1.candles.length;
    meta.fundingCount = fd.count;
    meta.span4hYears = k4.candles.length > 1
      ? Number(((k4.candles[k4.candles.length - 1].time - k4.candles[0].time) / (365.25 * 86400)).toFixed(2))
      : 0;
    meta.span1hYears = k1.candles.length > 1
      ? Number(((k1.candles[k1.candles.length - 1].time - k1.candles[0].time) / (365.25 * 86400)).toFixed(2))
      : 0;
    allMeta.push(meta);
  }

  const metaPath = join(RESEARCH_CACHE_DIR, 'universe-meta.json');
  await writeFile(metaPath, JSON.stringify({
    generatedAt: new Date().toISOString(),
    endHorizonIso: new Date(endMs).toISOString(),
    symbols: allMeta,
  }, null, 2));

  console.log('\n=== 24-COIN UNIVERSE SUMMARY ===');
  console.log('Symbol       | Cohort    | Onboard    | 4hBars (Yrs) | 1hBars (Yrs) | MinNot$ | 24hVol($M)');
  for (const m of allMeta) {
    console.log(
      `${m.symbol.padEnd(12)} | ${m.cohort.padEnd(9)} | ${m.onboardDateIso} | ${String(m.bars4h).padStart(5)} (${m.span4hYears.toFixed(1)}y) | ${String(m.bars1h).padStart(5)} (${m.span1hYears.toFixed(1)}y) | $${String(m.minNotional).padStart(6)} | ${(m.quoteVolume24hUsd / 1e6).toFixed(1).padStart(8)}`,
    );
  }
}

import { pathToFileURL } from 'node:url';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
