/**
 * Track 0 (Coordinator — Gemini 4 Neon):
 * Short-Timeframe (5m / 15m / 30m / 1h) Microstructure Physics & Raw Signal Edge Map
 * on DEV_SYMBOLS (BTCUSDT, ETHUSDT, SOLUSDT) ONLY.
 *
 * Measures:
 *   1. Volatility vs Execution Cost boundary (Taker 16 bps vs Maker 4-8 bps vs ATR)
 *   2. Variance Ratios VR(2,4,8,12,24) & lag-1 autocorrelation (Mean-Reversion vs Momentum map)
 *   3. Raw forward-return edge (gross bps at +1, +2, +4, +8, +16 bars) of 8 microstructure primitives
 *   4. UTC Intraday Hour-of-Day Volatility & Drift Profile
 *
 * Usage:
 *   node --experimental-strip-types work/chan-market/scripts/research/short-tf-microstructure-scan.ts
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RESEARCH_RESULTS_DIR, type RichCandle } from './common.ts';
import {
  DEV_SYMBOLS,
  computeAtr,
  loadShortTfCandles,
  type ShortTfInterval,
} from './short-tf-engine.ts';

const INTERVALS: ShortTfInterval[] = ['5m', '15m', '30m', '1h'];

function quantile(arr: number[], q: number): number {
  if (arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.floor(s.length * q)));
  return s[idx];
}

function varianceRatio(logRets: Float64Array, k: number): number {
  const n = logRets.length;
  if (n < k * 10) return 1;
  let mean1 = 0;
  for (let i = 0; i < n; i++) mean1 += logRets[i];
  mean1 /= n;
  let var1 = 0;
  for (let i = 0; i < n; i++) var1 += (logRets[i] - mean1) ** 2;
  var1 /= n - 1;
  if (var1 <= 1e-18) return 1;

  // Overlapping k-period log returns
  let sumK = 0;
  const m = n - k + 1;
  const rk = new Float64Array(m);
  let run = 0;
  for (let i = 0; i < n; i++) {
    run += logRets[i];
    if (i >= k) run -= logRets[i - k];
    if (i >= k - 1) {
      const idx = i - (k - 1);
      rk[idx] = run;
      sumK += run;
    }
  }
  const meanK = sumK / m;
  let varK = 0;
  for (let i = 0; i < m; i++) varK += (rk[i] - meanK) ** 2;
  varK /= m - 1;
  return varK / (k * var1);
}

function autocorr1(logRets: Float64Array): number {
  const n = logRets.length;
  if (n < 10) return 0;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += logRets[i];
  mean /= n;
  let num = 0;
  let den = 0;
  for (let i = 1; i < n; i++) {
    num += (logRets[i] - mean) * (logRets[i - 1] - mean);
    den += (logRets[i] - mean) ** 2;
  }
  return den > 1e-18 ? num / den : 0;
}

interface SignalBucket {
  name: string;
  count: number;
  fwd1Bps: number;
  fwd2Bps: number;
  fwd4Bps: number;
  fwd8Bps: number;
  fwd16Bps: number;
  hit4Pct: number;
}

function scanRawPrimitives(candles: readonly RichCandle[], atr: Float64Array): SignalBucket[] {
  const n = candles.length;
  const volMa20 = new Float64Array(n);
  const atsMa20 = new Float64Array(n);
  let vSum = 0;
  let aSum = 0;
  for (let i = 0; i < n; i++) {
    const v = candles[i].quoteVolume;
    const ats = candles[i].trades > 0 ? candles[i].quoteVolume / candles[i].trades : 0;
    vSum += v;
    aSum += ats;
    if (i >= 20) {
      vSum -= candles[i - 20].quoteVolume;
      const oldAts = candles[i - 20].trades > 0 ? candles[i - 20].quoteVolume / candles[i - 20].trades : 0;
      aSum -= oldAts;
    }
    const cnt = Math.min(i + 1, 20);
    volMa20[i] = vSum / cnt;
    atsMa20[i] = aSum / cnt;
  }

  type Acc = { count: number; f1: number; f2: number; f4: number; f8: number; f16: number; hit4: number };
  const makeAcc = (): Acc => ({ count: 0, f1: 0, f2: 0, f4: 0, f8: 0, f16: 0, hit4: 0 });
  const map = new Map<string, Acc>([
    ['SHOCK_UP_CHASE (>2.2 ATR)', makeAcc()],
    ['SHOCK_DN_FADE (<-2.2 ATR, Long)', makeAcc()],
    ['SHOCK_UP_FADE (>2.2 ATR, Short)', makeAcc()],
    ['LONG_LOWER_WICK_BUY (wick>=0.6*rng, rng>=1.5ATR)', makeAcc()],
    ['LONG_UPPER_WICK_SHORT (wick>=0.6*rng, rng>=1.5ATR)', makeAcc()],
    ['TAKER_BUY_CLIMAX_FOLLOW (tbs>=0.64, vr>=2.0)', makeAcc()],
    ['TAKER_SELL_CLIMAX_FADE (tbs<=0.36, vr>=2.0, Long)', makeAcc()],
    ['WHALE_SURGE_UP_FOLLOW (ats>=2.0x, body>0.5ATR)', makeAcc()],
    ['WHALE_SURGE_DN_FOLLOW (ats>=2.0x, body<-0.5ATR, Short)', makeAcc()],
    ['CONSEC_3_RED_FADE (3 red & sum<-2.5ATR, Long)', makeAcc()],
    ['CONSEC_3_GREEN_FADE (3 green & sum>2.5ATR, Short)', makeAcc()],
  ]);

  const record = (key: string, i: number, dir: 1 | -1) => {
    const acc = map.get(key)!;
    // Causal entry at candles[i+1].open!
    const entry = candles[i + 1].open;
    const retAt = (h: number) => dir * ((candles[i + h].close - entry) / entry) * 10_000;
    const r1 = retAt(1);
    const r2 = retAt(2);
    const r4 = retAt(4);
    const r8 = retAt(8);
    const r16 = retAt(16);
    acc.count++;
    acc.f1 += r1;
    acc.f2 += r2;
    acc.f4 += r4;
    acc.f8 += r8;
    acc.f16 += r16;
    if (r4 > 0) acc.hit4++;
  };

  for (let i = 30; i < n - 18; i++) {
    const c = candles[i];
    const a = atr[i];
    if (a <= 1e-12) continue;
    const body = c.close - c.open;
    const rng = c.high - c.low;
    const vr = volMa20[i] > 0 ? c.quoteVolume / volMa20[i] : 1;
    const ats = c.trades > 0 ? c.quoteVolume / c.trades : 0;
    const atsRatio = atsMa20[i] > 0 ? ats / atsMa20[i] : 1;
    const tbs = c.quoteVolume > 0 ? c.takerBuyQuoteVolume / c.quoteVolume : 0.5;
    const lowerWick = Math.min(c.open, c.close) - c.low;
    const upperWick = c.high - Math.max(c.open, c.close);

    if (body > 2.2 * a) {
      record('SHOCK_UP_CHASE (>2.2 ATR)', i, 1);
      record('SHOCK_UP_FADE (>2.2 ATR, Short)', i, -1);
    }
    if (body < -2.2 * a) {
      record('SHOCK_DN_FADE (<-2.2 ATR, Long)', i, 1);
    }
    if (rng >= 1.5 * a && lowerWick >= 0.6 * rng) {
      record('LONG_LOWER_WICK_BUY (wick>=0.6*rng, rng>=1.5ATR)', i, 1);
    }
    if (rng >= 1.5 * a && upperWick >= 0.6 * rng) {
      record('LONG_UPPER_WICK_SHORT (wick>=0.6*rng, rng>=1.5ATR)', i, -1);
    }
    if (tbs >= 0.64 && vr >= 2.0) {
      record('TAKER_BUY_CLIMAX_FOLLOW (tbs>=0.64, vr>=2.0)', i, 1);
    }
    if (tbs <= 0.36 && vr >= 2.0) {
      record('TAKER_SELL_CLIMAX_FADE (tbs<=0.36, vr>=2.0, Long)', i, 1);
    }
    if (atsRatio >= 2.0 && body > 0.5 * a) {
      record('WHALE_SURGE_UP_FOLLOW (ats>=2.0x, body>0.5ATR)', i, 1);
    }
    if (atsRatio >= 2.0 && body < -0.5 * a) {
      record('WHALE_SURGE_DN_FOLLOW (ats>=2.0x, body<-0.5ATR, Short)', i, -1);
    }
    const c1 = candles[i - 1];
    const c2 = candles[i - 2];
    if (c.close < c.open && c1.close < c1.open && c2.close < c2.open && c.close - c2.open < -2.5 * a) {
      record('CONSEC_3_RED_FADE (3 red & sum<-2.5ATR, Long)', i, 1);
    }
    if (c.close > c.open && c1.close > c1.open && c2.close > c2.open && c.close - c2.open > 2.5 * a) {
      record('CONSEC_3_GREEN_FADE (3 green & sum>2.5ATR, Short)', i, -1);
    }
  }

  return [...map.entries()].map(([name, acc]) => ({
    name,
    count: acc.count,
    fwd1Bps: acc.count > 0 ? acc.f1 / acc.count : 0,
    fwd2Bps: acc.count > 0 ? acc.f2 / acc.count : 0,
    fwd4Bps: acc.count > 0 ? acc.f4 / acc.count : 0,
    fwd8Bps: acc.count > 0 ? acc.f8 / acc.count : 0,
    fwd16Bps: acc.count > 0 ? acc.f16 / acc.count : 0,
    hit4Pct: acc.count > 0 ? (acc.hit4 / acc.count) * 100 : 0,
  }));
}

async function main() {
  await mkdir(RESEARCH_RESULTS_DIR, { recursive: true });
  const profiles: Array<Record<string, unknown>> = [];
  const rawSignalsByTf: Record<string, Record<string, SignalBucket[]>> = {};
  const utcHourStats: Record<string, Array<{ hour: number; meanRetBps: number; meanAbsRetBps: number; count: number }>> = {};

  for (const interval of INTERVALS) {
    rawSignalsByTf[interval] = {};
    for (const symbol of DEV_SYMBOLS) {
      const { candles } = await loadShortTfCandles(symbol, interval);
      const atr = computeAtr(candles, 14);
      const atrBpsArr: number[] = [];
      const logRets = new Float64Array(Math.max(0, candles.length - 1));
      for (let i = 1; i < candles.length; i++) {
        logRets[i - 1] = Math.log(candles[i].close / candles[i - 1].close);
        if (i >= 20) atrBpsArr.push((atr[i] / candles[i].close) * 10_000);
      }
      const medAtrBps = quantile(atrBpsArr, 0.5);
      const p90AtrBps = quantile(atrBpsArr, 0.9);
      profiles.push({
        symbol,
        interval,
        bars: candles.length,
        medAtrBps: +medAtrBps.toFixed(1),
        p90AtrBps: +p90AtrBps.toFixed(1),
        taker16PctOfAtr: +((16 / medAtrBps) * 100).toFixed(1),
        maker4PctOfAtr: +((4 / medAtrBps) * 100).toFixed(1),
        maker8SlPctOfAtr: +((8 / medAtrBps) * 100).toFixed(1),
        ac1: +autocorr1(logRets).toFixed(4),
        vr2: +varianceRatio(logRets, 2).toFixed(4),
        vr4: +varianceRatio(logRets, 4).toFixed(4),
        vr8: +varianceRatio(logRets, 8).toFixed(4),
        vr12: +varianceRatio(logRets, 12).toFixed(4),
        vr24: +varianceRatio(logRets, 24).toFixed(4),
      });

      rawSignalsByTf[interval][symbol] = scanRawPrimitives(candles, atr);

      if (interval === '1h') {
        const hrs = Array.from({ length: 24 }, (_, hour) => ({ hour, sum: 0, absSum: 0, count: 0 }));
        for (let i = 1; i < candles.length; i++) {
          const hr = new Date(candles[i].time * 1000).getUTCHours();
          const rBps = ((candles[i].close - candles[i].open) / candles[i].open) * 10_000;
          hrs[hr].sum += rBps;
          hrs[hr].absSum += Math.abs(rBps);
          hrs[hr].count++;
        }
        utcHourStats[symbol] = hrs.map((h) => ({
          hour: h.hour,
          meanRetBps: +(h.sum / Math.max(1, h.count)).toFixed(2),
          meanAbsRetBps: +(h.absSum / Math.max(1, h.count)).toFixed(1),
          count: h.count,
        }));
      }
    }
  }

  const outJson = join(RESEARCH_RESULTS_DIR, 'short-tf-microstructure-scan.json');
  await writeFile(outJson, JSON.stringify({ generatedAt: new Date().toISOString(), profiles, rawSignalsByTf, utcHourStats }, null, 2));

  console.log('\n=== SHORT-TF MICROSTRUCTURE & COST PHYSICS (DEV 3 COINS) ===');
  console.table(profiles);

  for (const tf of INTERVALS) {
    console.log(`\n=== RAW PRIMITIVE GROSS FORWARD RETURNS (bps) @ ${tf} (Pooled BTC+ETH+SOL) ===`);
    const names = rawSignalsByTf[tf].BTCUSDT.map((x) => x.name);
    const pooled = names.map((name) => {
      let c = 0, f1 = 0, f2 = 0, f4 = 0, f8 = 0, f16 = 0, h4 = 0;
      for (const sym of DEV_SYMBOLS) {
        const row = rawSignalsByTf[tf][sym].find((x) => x.name === name)!;
        c += row.count;
        f1 += row.fwd1Bps * row.count;
        f2 += row.fwd2Bps * row.count;
        f4 += row.fwd4Bps * row.count;
        f8 += row.fwd8Bps * row.count;
        f16 += row.fwd16Bps * row.count;
        h4 += (row.hit4Pct / 100) * row.count;
      }
      return {
        signal: name,
        n: c,
        fwd1: +(f1 / Math.max(1, c)).toFixed(1),
        fwd2: +(f2 / Math.max(1, c)).toFixed(1),
        fwd4: +(f4 / Math.max(1, c)).toFixed(1),
        fwd8: +(f8 / Math.max(1, c)).toFixed(1),
        fwd16: +(f16 / Math.max(1, c)).toFixed(1),
        hit4: +((h4 / Math.max(1, c)) * 100).toFixed(1),
      };
    });
    console.table(pooled);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
