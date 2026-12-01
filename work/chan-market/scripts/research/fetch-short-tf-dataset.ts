/**
 * Short-timeframe (15m 2-year + 5m 180-day) Binance USD-M perpetual kline
 * fetcher for fast in-and-out strategy research.
 *
 * Writes to `outputs/chan-research-cache/short-tf/` (gitignored; never touches
 * existing frozen 4h/1h cache files).
 *
 * Usage:
 *   node --experimental-strip-types work/chan-market/scripts/research/fetch-short-tf-dataset.ts
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  ALL_SYMBOLS,
  RESEARCH_CACHE_DIR,
  intervalToSeconds,
  type RichCandle,
} from './common.ts';

const PERP_KLINES = 'https://fapi.binance.com/fapi/v1/klines';
const DAY_MS = 86_400_000;
export const SHORT_TF_CACHE_DIR = join(RESEARCH_CACHE_DIR, 'short-tf');

interface ShortKlineDataset {
  schema: 'short-tf-kline-v1';
  symbol: string;
  interval: '5m' | '15m';
  days: number;
  source: 'binance-usdm-perp';
  requestedStartMs: number;
  requestedEndMs: number;
  fetchedAt: string;
  gaps: number;
  candles: RichCandle[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJsonWithRetry(url: string, retries = 5): Promise<unknown> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'trend-workbench-short-tf-research/1.0' },
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status === 429 || res.status === 418 || res.status >= 500) {
        const wait = Math.min(8000, 500 * 2 ** attempt);
        await sleep(wait);
        lastErr = new Error(`HTTP ${res.status}`);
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

async function fetchKlines(
  symbol: string,
  interval: '5m' | '15m',
  days: number,
  endMs: number,
): Promise<ShortKlineDataset> {
  const intervalSec = intervalToSeconds(interval);
  const intervalMs = intervalSec * 1000;
  const alignedEndMs = Math.floor(endMs / intervalMs) * intervalMs - intervalMs;
  const startMs = alignedEndMs - days * DAY_MS;

  const byTime = new Map<number, RichCandle>();
  let cursor = startMs;
  let pages = 0;
  const maxPages = Math.ceil((days * DAY_MS) / (1500 * intervalMs)) + 20;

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
    await sleep(45);
  }

  const candles = [...byTime.values()].sort((a, b) => a.time - b.time);
  let gaps = 0;
  for (let i = 1; i < candles.length; i++) {
    const dt = candles[i].time - candles[i - 1].time;
    if (dt !== intervalSec) gaps++;
  }

  return {
    schema: 'short-tf-kline-v1',
    symbol,
    interval,
    days,
    source: 'binance-usdm-perp',
    requestedStartMs: startMs,
    requestedEndMs: alignedEndMs,
    fetchedAt: new Date().toISOString(),
    gaps,
    candles,
  };
}

async function main() {
  const refresh = process.argv.includes('--refresh');
  await mkdir(SHORT_TF_CACHE_DIR, { recursive: true });
  const endMs = Date.now();

  const jobs: Array<{ symbol: string; interval: '5m' | '15m'; days: number; fileName: string }> = [];
  for (const symbol of ALL_SYMBOLS) {
    jobs.push({ symbol, interval: '15m', days: 730, fileName: `${symbol}-15m-2y.json` });
    jobs.push({ symbol, interval: '5m', days: 180, fileName: `${symbol}-5m-180d.json` });
  }

  const concurrency = 4;
  let nextIdx = 0;
  const summary: Array<Record<string, unknown>> = [];

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= jobs.length) break;
      const job = jobs[idx];
      const outPath = join(SHORT_TF_CACHE_DIR, job.fileName);
      if (!refresh && existsSync(outPath)) {
        const existing = JSON.parse(await readFile(outPath, 'utf8')) as ShortKlineDataset;
        if (existing.candles?.length > 1000) {
          summary.push({
            fileName: job.fileName,
            count: existing.candles.length,
            gaps: existing.gaps,
            firstIso: new Date(existing.candles[0].time * 1000).toISOString().slice(0, 10),
            lastIso: new Date(existing.candles[existing.candles.length - 1].time * 1000).toISOString().slice(0, 10),
            cached: true,
          });
          continue;
        }
      }
      const t0 = Date.now();
      const ds = await fetchKlines(job.symbol, job.interval, job.days, endMs);
      await writeFile(outPath, JSON.stringify(ds));
      const sec = ((Date.now() - t0) / 1000).toFixed(1);
      const firstIso = ds.candles[0] ? new Date(ds.candles[0].time * 1000).toISOString().slice(0, 10) : 'none';
      const lastIso = ds.candles[ds.candles.length - 1]
        ? new Date(ds.candles[ds.candles.length - 1].time * 1000).toISOString().slice(0, 10)
        : 'none';
      console.log(`[OK] ${job.fileName}: ${ds.candles.length} bars (${firstIso}..${lastIso}, gaps=${ds.gaps}) in ${sec}s`);
      summary.push({
        fileName: job.fileName,
        count: ds.candles.length,
        gaps: ds.gaps,
        firstIso,
        lastIso,
        sec,
      });
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  await writeFile(
    join(SHORT_TF_CACHE_DIR, 'manifest.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), endMs, summary }, null, 2),
  );
  console.log(`Done! ${summary.length} short-TF datasets ready in ${SHORT_TF_CACHE_DIR}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
