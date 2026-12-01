/**
 * Multi-symbol, multi-timeframe (4h 5y, 1h 3y-5y, 15m 1y) Binance USD-M
 * perpetual kline (with takerBuyVolume) & exact fundingRate dataset fetcher.
 *
 * Offline research only. Outputs to `outputs/chan-research-cache/` (gitignored).
 * Usage:
 *   node --experimental-strip-types work/chan-market/scripts/research/fetch-dataset.ts [--refresh] [--concurrency 3]
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  ALL_SYMBOLS,
  DEV_SYMBOLS,
  RESEARCH_CACHE_DIR,
  intervalToSeconds,
  type FundingDataset,
  type FundingSample,
  type KlineDataset,
  type ResearchInterval,
  type RichCandle,
} from './common.ts';

const PERP_KLINES = 'https://fapi.binance.com/fapi/v1/klines';
const FUNDING_URL = 'https://fapi.binance.com/fapi/v1/fundingRate';
const DAY_MS = 86_400_000;

interface FetchJob {
  kind: 'klines' | 'funding';
  symbol: string;
  interval?: ResearchInterval;
  days: number;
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
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status === 429 || res.status === 418 || res.status >= 500) {
        const wait = Math.min(8000, 500 * 2 ** attempt);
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
      await sleep(Math.min(6000, 400 * 2 ** attempt));
    }
  }
  throw lastErr;
}

async function fetchKlinesJob(symbol: string, interval: ResearchInterval, days: number, endMs: number): Promise<KlineDataset> {
  const intervalSec = intervalToSeconds(interval);
  const intervalMs = intervalSec * 1000;
  // Align endMs to latest strictly closed bar boundary
  const alignedEndMs = Math.floor(endMs / intervalMs) * intervalMs - intervalMs;
  const startMs = alignedEndMs - days * DAY_MS;

  const byTime = new Map<number, RichCandle>();
  let cursor = startMs;
  let pages = 0;
  const maxPages = Math.ceil((days * DAY_MS) / (1500 * intervalMs)) + 15;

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
    await sleep(60);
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

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return sorted[base + 1] !== undefined
    ? sorted[base] + rest * (sorted[base + 1] - sorted[base])
    : sorted[base];
}

async function fetchFundingJob(symbol: string, days: number, endMs: number): Promise<FundingDataset> {
  const startMs = endMs - days * DAY_MS;
  const byTime = new Map<number, FundingSample>();
  let cursor = startMs;
  let pages = 0;

  while (cursor <= endMs && pages < 30) {
    pages++;
    const url = `${FUNDING_URL}?symbol=${symbol}&startTime=${cursor}&endTime=${endMs}&limit=1000`;
    const rows = (await fetchJsonWithRetry(url)) as Array<{ fundingTime: number; fundingRate: string }>;
    if (!Array.isArray(rows) || rows.length === 0) break;
    let lastMs = -1;
    for (const r of rows) {
      const tMs = Number(r.fundingTime);
      const rate = Number(r.fundingRate);
      if (!Number.isFinite(tMs) || !Number.isFinite(rate)) continue;
      const sec = Math.floor(tMs / 1000);
      byTime.set(sec, { time: sec, bps: rate * 10_000 });
      if (tMs > lastMs) lastMs = tMs;
    }
    if (lastMs < 0) break;
    const next = lastMs + 1000;
    if (next <= cursor || rows.length < 1000) break;
    cursor = next;
    await sleep(60);
  }

  const samples = [...byTime.values()].sort((a, b) => a.time - b.time);
  const vals = samples.map((s) => s.bps).sort((a, b) => a - b);
  const meanBps = vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;

  return {
    schema: 'chan-research-funding-v1',
    symbol,
    source: 'binance-usdm-funding',
    fetchedAt: new Date().toISOString(),
    count: samples.length,
    meanBps,
    medianBps: quantile(vals, 0.5),
    p10Bps: quantile(vals, 0.1),
    p90Bps: quantile(vals, 0.9),
    samples,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const refresh = args.includes('--refresh');
  const concIdx = args.indexOf('--concurrency');
  const concurrency = concIdx >= 0 ? Math.max(1, Number(args[concIdx + 1]) || 3) : 3;

  await mkdir(RESEARCH_CACHE_DIR, { recursive: true });

  // Fixed reproducible end boundary: 2026-12-01T00:00:00Z (or current time if earlier)
  const endMs = Math.min(Date.now(), Date.UTC(2026, 11, 1, 0, 0, 0));
  const jobs: FetchJob[] = [];

  for (const sym of ALL_SYMBOLS) {
    const isDev = (DEV_SYMBOLS as readonly string[]).includes(sym);
    // 4h: full 5 years for all 7 symbols
    jobs.push({ kind: 'klines', symbol: sym, interval: '4h', days: 1826 });
    // 1h: 5 years for Dev Pool (BTC/ETH/SOL), 3 years for Blind Pool
    jobs.push({ kind: 'klines', symbol: sym, interval: '1h', days: isDev ? 1826 : 1096 });
    // 15m: 1 year for BTC, ETH, SOL, DOGE
    if (isDev || sym === 'DOGEUSDT') {
      jobs.push({ kind: 'klines', symbol: sym, interval: '15m', days: 366 });
    }
    // Funding: full 5 years for all 7 symbols
    jobs.push({ kind: 'funding', symbol: sym, days: 1826 });
  }

  console.log(`[fetch-dataset] Total jobs: ${jobs.length}, concurrency: ${concurrency}, cache: ${RESEARCH_CACHE_DIR}`);
  const summary: Record<string, unknown>[] = [];
  let cursor = 0;

  async function worker() {
    while (cursor < jobs.length) {
      const job = jobs[cursor++];
      const fileName = job.kind === 'funding'
        ? `${job.symbol}-funding.json`
        : `${job.symbol}-${job.interval}.json`;
      const outPath = join(RESEARCH_CACHE_DIR, fileName);

      if (!refresh && existsSync(outPath)) {
        try {
          const existing = JSON.parse(await readFile(outPath, 'utf8'));
          const count = job.kind === 'funding' ? existing.count : existing.candles?.length ?? 0;
          if (count > 500) {
            console.log(`[skip-cached] ${fileName} (${count} rows)`);
            summary.push({ fileName, cached: true, count });
            continue;
          }
        } catch {
          // re-fetch if corrupted
        }
      }

      const t0 = Date.now();
      if (job.kind === 'funding') {
        const ds = await fetchFundingJob(job.symbol, job.days, endMs);
        await writeFile(outPath, JSON.stringify(ds));
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        console.log(`[fetched] ${fileName}: ${ds.count} samples, mean=${ds.meanBps.toFixed(3)} bps (${sec}s)`);
        summary.push({ fileName, count: ds.count, meanBps: ds.meanBps, sec });
      } else {
        const ds = await fetchKlinesJob(job.symbol, job.interval!, job.days, endMs);
        await writeFile(outPath, JSON.stringify(ds));
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        const firstIso = ds.candles[0] ? new Date(ds.candles[0].time * 1000).toISOString().slice(0, 10) : 'none';
        const lastIso = ds.candles.at(-1) ? new Date(ds.candles.at(-1)!.time * 1000).toISOString().slice(0, 10) : 'none';
        console.log(`[fetched] ${fileName}: ${ds.candles.length} bars (${firstIso}..${lastIso}), gaps=${ds.gaps} (${sec}s)`);
        summary.push({ fileName, count: ds.candles.length, firstIso, lastIso, gaps: ds.gaps, sec });
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  await writeFile(
    join(RESEARCH_CACHE_DIR, 'manifest.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), endMs, summary }, null, 2),
  );
  console.log('[fetch-dataset] ALL DONE.');
}

main().catch((err) => {
  console.error('[fetch-dataset] FATAL:', err);
  process.exit(1);
});
