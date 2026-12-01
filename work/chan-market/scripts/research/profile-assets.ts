/**
 * Quantitative microstructure profiling of 7 crypto perpetual assets across
 * 15m / 1h / 4h / 1d and 2022-2026:
 *   - Volatility (ATR%) & Cost-to-ATR ratio
 *   - Variance Ratio VR(4)/VR(12) & Lag-1 autocorrelation (trend vs mean-reversion DNA)
 *   - Liquidation wick ratios (why tight stops die)
 *   - Native takerBuyShare & funding rate extremes
 *   - Year-by-year macro regime breakdown (2022..2026)
 *
 * Offline research only.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ALL_SYMBOLS,
  DEV_SYMBOLS,
  RESEARCH_RESULTS_DIR,
  aggregate4hTo1d,
  computeIndicatorSeries,
  loadFunding,
  loadKlines,
  type ResearchInterval,
  type RichCandle,
} from './common.ts';

function quantile(arr: number[], q: number): number {
  if (arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const b = Math.floor(pos);
  return s[b + 1] !== undefined ? s[b] + (pos - b) * (s[b + 1] - s[b]) : s[b];
}

function mean(arr: number[]): number {
  return arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
}

function varianceRatio(logRets: number[], q: number): number {
  const n = logRets.length;
  if (n < q * 10) return 1;
  const m1 = mean(logRets);
  let v1 = 0;
  for (const r of logRets) v1 += (r - m1) ** 2;
  v1 /= (n - 1);
  if (v1 <= 1e-12) return 1;

  const qRets: number[] = [];
  let acc = 0;
  for (let i = 0; i < n; i++) {
    acc += logRets[i];
    if (i >= q) acc -= logRets[i - q];
    if (i >= q - 1) qRets.push(acc);
  }
  const mq = mean(qRets);
  let vq = 0;
  for (const r of qRets) vq += (r - mq) ** 2;
  vq /= (qRets.length - 1);
  return vq / (q * v1);
}

function lag1Autocorr(arr: number[]): number {
  const n = arr.length;
  if (n < 30) return 0;
  const m = mean(arr);
  let num = 0;
  let den = 0;
  for (let i = 1; i < n; i++) {
    num += (arr[i] - m) * (arr[i - 1] - m);
    den += (arr[i] - m) ** 2;
  }
  return den > 1e-12 ? num / den : 0;
}

function profileSeries(symbol: string, interval: ResearchInterval, candles: RichCandle[]) {
  const ind = computeIndicatorSeries(candles);
  const logRets: number[] = [];
  const atrPcts: number[] = [];
  const wickToAtr: number[] = [];
  const takerShares: number[] = [];
  let shockGt25 = 0;
  let shockGt32 = 0;
  let validAtr = 0;

  // Taker buy share forward 6-bar directional check
  let highBuyCount = 0;
  let highBuyFwd6Sum = 0;
  let lowBuyCount = 0;
  let lowBuyFwd6Sum = 0;

  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1];
    logRets.push(Math.log(c.close / p.close));
    const atr = ind.atr14[i];
    const ap = ind.atrPct[i];
    if (atr && atr > 0 && ap !== null) {
      validAtr++;
      atrPcts.push(ap);
      const upperWick = c.high - Math.max(c.open, c.close);
      const lowerWick = Math.min(c.open, c.close) - c.low;
      const maxWick = Math.max(upperWick, lowerWick);
      wickToAtr.push(maxWick / atr);
      if (ind.shockRatio[i] !== null) {
        if (ind.shockRatio[i]! >= 2.5) shockGt25++;
        if (ind.shockRatio[i]! >= 3.2) shockGt32++;
      }
    }
    const tbs = ind.takerBuyShare[i];
    takerShares.push(tbs);
    if (i + 6 < candles.length) {
      const fwd6 = (candles[i + 6].close - candles[i + 1].open) / candles[i + 1].open * 100;
      if (tbs >= 0.60) {
        highBuyCount++;
        highBuyFwd6Sum += fwd6;
      } else if (tbs <= 0.40) {
        lowBuyCount++;
        lowBuyFwd6Sum += fwd6;
      }
    }
  }

  const medAtrPct = quantile(atrPcts, 0.5);
  const p90AtrPct = quantile(atrPcts, 0.9);
  const cost16bpsOfAtr = medAtrPct > 0 ? (0.16 / medAtrPct) * 100 : 0;

  return {
    symbol,
    interval,
    bars: candles.length,
    medAtrPct: Number(medAtrPct.toFixed(3)),
    p90AtrPct: Number(p90AtrPct.toFixed(3)),
    cost16bpsPctOfAtr: Number(cost16bpsOfAtr.toFixed(1)),
    vr4: Number(varianceRatio(logRets, 4).toFixed(3)),
    vr12: Number(varianceRatio(logRets, 12).toFixed(3)),
    vr24: Number(varianceRatio(logRets, 24).toFixed(3)),
    autocorr1: Number(lag1Autocorr(logRets).toFixed(4)),
    medMaxWickAtr: Number(quantile(wickToAtr, 0.5).toFixed(2)),
    p90MaxWickAtr: Number(quantile(wickToAtr, 0.9).toFixed(2)),
    shockGt25Pct: Number(((shockGt25 / Math.max(1, validAtr)) * 100).toFixed(2)),
    shockGt32Pct: Number(((shockGt32 / Math.max(1, validAtr)) * 100).toFixed(2)),
    takerP10: Number(quantile(takerShares, 0.1).toFixed(3)),
    takerP90: Number(quantile(takerShares, 0.9).toFixed(3)),
    highBuy60Fwd6Pct: highBuyCount > 0 ? Number((highBuyFwd6Sum / highBuyCount).toFixed(3)) : null,
    lowBuy40Fwd6Pct: lowBuyCount > 0 ? Number((lowBuyFwd6Sum / lowBuyCount).toFixed(3)) : null,
  };
}

async function main() {
  await mkdir(RESEARCH_RESULTS_DIR, { recursive: true });
  const rows: ReturnType<typeof profileSeries>[] = [];
  const yearlyRows: Record<string, unknown>[] = [];
  const fundingRows: Record<string, unknown>[] = [];

  for (const sym of ALL_SYMBOLS) {
    const isDev = (DEV_SYMBOLS as readonly string[]).includes(sym);
    const ds4h = await loadKlines(sym, '4h');
    const ds1h = await loadKlines(sym, '1h');
    const ds1d = aggregate4hTo1d(ds4h.candles);
    const fund = await loadFunding(sym);

    rows.push(profileSeries(sym, '1h', ds1h.candles));
    rows.push(profileSeries(sym, '4h', ds4h.candles));
    rows.push(profileSeries(sym, '1d', ds1d));

    if (isDev || sym === 'DOGEUSDT') {
      const ds15m = await loadKlines(sym, '15m');
      rows.push(profileSeries(sym, '15m', ds15m.candles));
    }

    // Funding extremes
    const negGt25 = fund.samples.filter((s) => s.bps <= -2.5).length;
    const posGt30 = fund.samples.filter((s) => s.bps >= 3.0).length;
    const posGt50 = fund.samples.filter((s) => s.bps >= 5.0).length;
    fundingRows.push({
      symbol: sym,
      pool: isDev ? 'DEV' : 'BLIND',
      samples: fund.count,
      meanBps: Number(fund.meanBps.toFixed(3)),
      medianBps: Number(fund.medianBps.toFixed(3)),
      p10Bps: Number(fund.p10Bps.toFixed(3)),
      p90Bps: Number(fund.p90Bps.toFixed(3)),
      negLtMinus25Pct: Number(((negGt25 / Math.max(1, fund.count)) * 100).toFixed(2)),
      posGtPlus30Pct: Number(((posGt30 / Math.max(1, fund.count)) * 100).toFixed(2)),
      posGtPlus50Pct: Number(((posGt50 / Math.max(1, fund.count)) * 100).toFixed(2)),
    });

    // Yearly 4h stats (2022..2026)
    for (const year of [2022, 2023, 2024, 2025, 2026]) {
      const yStart = Date.UTC(year, 0, 1) / 1000;
      const yEnd = Date.UTC(year + 1, 0, 1) / 1000;
      const slice = ds4h.candles.filter((c) => c.time >= yStart && c.time < yEnd);
      if (slice.length < 100) continue;
      const retPct = ((slice.at(-1)!.close - slice[0].open) / slice[0].open) * 100;
      let peak = slice[0].high;
      let maxDd = 0;
      const logR: number[] = [];
      for (let i = 1; i < slice.length; i++) {
        if (slice[i].high > peak) peak = slice[i].high;
        const dd = ((peak - slice[i].low) / peak) * 100;
        if (dd > maxDd) maxDd = dd;
        logR.push(Math.log(slice[i].close / slice[i - 1].close));
      }
      yearlyRows.push({
        symbol: sym,
        year,
        retPct: Number(retPct.toFixed(1)),
        maxDdPct: Number(maxDd.toFixed(1)),
        vr12: Number(varianceRatio(logR, 12).toFixed(3)),
        vr24: Number(varianceRatio(logR, 24).toFixed(3)),
      });
    }
  }

  const outJson = join(RESEARCH_RESULTS_DIR, 'asset-microstructure-profile.json');
  await writeFile(outJson, JSON.stringify({ generatedAt: new Date().toISOString(), rows, fundingRows, yearlyRows }, null, 2));

  // Print concise markdown tables to stdout
  console.log('\n=== 1. CROSS-TIMEFRAME & CROSS-ASSET DNA (VR>1=Trend, VR<1=MeanRev) ===');
  console.log('| Symbol | TF | Med ATR% | 16bps/ATR | VR(4) | VR(12) | VR(24) | P90 Wick/ATR | Shock>=3.2 | Buy>=60% Fwd6 | Buy<=40% Fwd6 |');
  console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const r of rows.sort((a, b) => a.interval.localeCompare(b.interval) || a.symbol.localeCompare(b.symbol))) {
    console.log(`| ${r.symbol} | ${r.interval} | ${r.medAtrPct}% | ${r.cost16bpsPctOfAtr}% | ${r.vr4} | ${r.vr12} | ${r.vr24} | ${r.p90MaxWickAtr}x | ${r.shockGt32Pct}% | ${r.highBuy60Fwd6Pct ?? '-'}% | ${r.lowBuy40Fwd6Pct ?? '-'}% |`);
  }

  console.log('\n=== 2. 5-YEAR FUNDING RATE DNA ===');
  console.log('| Symbol | Pool | Mean bps/8h | P10 | P90 | <= -2.5bps | >= +3.0bps | >= +5.0bps |');
  console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const f of fundingRows) {
    console.log(`| ${f.symbol} | ${f.pool} | ${f.meanBps} | ${f.p10Bps} | ${f.p90Bps} | ${f.negLtMinus25Pct}% | ${f.posGtPlus30Pct}% | ${f.posGtPlus50Pct}% |`);
  }

  console.log('\n=== 3. YEARLY 4H RETURN & VARIANCE RATIO (DEV POOL: BTC/ETH/SOL) ===');
  console.log('| Year | BTC Ret / VR12 | ETH Ret / VR12 | SOL Ret / VR12 |');
  console.log('| --- | --- | --- | --- |');
  for (const year of [2022, 2023, 2024, 2025, 2026]) {
    const b = yearlyRows.find((r) => r.symbol === 'BTCUSDT' && r.year === year) as any;
    const e = yearlyRows.find((r) => r.symbol === 'ETHUSDT' && r.year === year) as any;
    const s = yearlyRows.find((r) => r.symbol === 'SOLUSDT' && r.year === year) as any;
    console.log(`| ${year} | ${b?.retPct}% (VR=${b?.vr12}) | ${e?.retPct}% (VR=${e?.vr12}) | ${s?.retPct}% (VR=${s?.vr12}) |`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
