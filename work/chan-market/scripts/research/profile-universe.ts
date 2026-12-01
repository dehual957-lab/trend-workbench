/**
 * 24-Coin Expanded Universe Microstructure Profiler & Archetype Classifier.
 *
 * Computes strictly causal/historical microstructure DNA for all 24 Binance USD-M
 * perpetuals (DEV_3 + BLIND1_4 + BLIND2_17), checks split-half stability (first half vs
 * second half), and classifies every coin into a transparent, rule-based Archetype
 * usable both in offline research and in the live workbench Strategy Recommender:
 *
 *   - A_MAJOR_TREND   : Large-cap / low-to-mid vol trending majors
 *   - B_TREND_ALT     : High-liquidity trending L1 / L2 / DeFi alts
 *   - C_MEME_IMPULSE  : Ultra-high volatility / high-beta meme & impulse coins
 *   - D_MEAN_REVERT   : Strong mean-reverting / low-VR coins (e.g. BNB, TRX)
 *
 * Offline research only.
 * Usage:
 *   node --experimental-strip-types work/chan-market/scripts/research/profile-universe.ts
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  RESEARCH_CACHE_DIR,
  RESEARCH_RESULTS_DIR,
  computeIndicatorSeries,
  loadFunding,
  loadKlines,
  type RichCandle,
} from './common.ts';
import { UNIVERSE_24_SYMBOLS, type SymbolExchangeMeta } from './fetch-expanded-universe.ts';

export type CoinArchetype =
  | 'A_MAJOR_TREND'
  | 'B_TREND_ALT'
  | 'C_HIGHVOL_BETA'
  | 'D_MEAN_REVERT';

export interface UniverseCoinProfile {
  symbol: string;
  cohort: 'DEV_3' | 'BLIND1_4' | 'BLIND2_17';
  archetype: CoinArchetype;
  archetypeReason: string;
  minNotional: number;
  quoteVolume24hUsd: number;
  span4hYears: number;
  span1hYears: number;
  medAtr4hPct: number;
  p90Atr4hPct: number;
  medAtr1hPct: number;
  vr4_4h: number;
  vr12_4h: number;
  vr24_4h: number;
  vr12_4h_firstHalf: number;
  vr12_4h_secondHalf: number;
  vr12_1h: number;
  p90WickAtr4h: number;
  shockGt25Pct4h: number;
  impulseBody22PerWeek1h: number;
  betaToBtc4h: number;
  corrToBtc4h: number;
  fundingMeanBps: number;
  fundingP90Bps: number;
  micro221RiskAtMinNotionalPct: number; // Est risk% on $221 if trading minNotional with 2*ATR4h SL
  micro221SlotFriendly: boolean;
}

function mean(arr: readonly number[]): number {
  return arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
}

function quantile(arr: readonly number[], q: number): number {
  if (arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const b = Math.floor(pos);
  return s[b + 1] !== undefined ? s[b] + (pos - b) * (s[b + 1] - s[b]) : s[b];
}

function varianceRatio(logRets: readonly number[], q: number): number {
  const n = logRets.length;
  if (n < q * 12) return 1;
  const m1 = mean(logRets);
  let v1 = 0;
  for (const r of logRets) v1 += (r - m1) ** 2;
  v1 /= n - 1;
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
  vq /= qRets.length - 1;
  return vq / (q * v1);
}

function logReturns(candles: readonly RichCandle[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    out.push(Math.log(candles[i].close / candles[i - 1].close));
  }
  return out;
}

function computeBetaAndCorr(
  symCandles: readonly RichCandle[],
  btcRetByTime: ReadonlyMap<number, number>,
): { beta: number; corr: number } {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 1; i < symCandles.length; i++) {
    const bt = btcRetByTime.get(symCandles[i].time);
    if (bt === undefined) continue;
    xs.push(bt);
    ys.push(Math.log(symCandles[i].close / symCandles[i - 1].close));
  }
  if (xs.length < 100) return { beta: 1, corr: 0 };
  const mx = mean(xs);
  const my = mean(ys);
  let cov = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < xs.length; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    cov += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  const beta = vx > 1e-12 ? cov / vx : 1;
  const corr = vx > 1e-12 && vy > 1e-12 ? cov / Math.sqrt(vx * vy) : 0;
  return { beta, corr };
}

/**
 * Transparent rule-based archetype classifier (usable identically in live UI):
 * 1. D_MEAN_REVERT : Persistent mean-reversion DNA — 4h VR(12) < 0.935 AND VR(24) < 0.97
 *                    (captures BNB, TRX, LTC, ATOM, 1000SHIB consistently across 1H/2H).
 * 2. C_HIGHVOL_BETA: Ultra-high volatility / explosive beta DNA — medAtr4hPct >= 2.95%
 *                    OR betaToBtc4h >= 1.42 (captures 1000PEPE, SUI, OP, NEAR, APT).
 * 3. A_MAJOR_TREND : Low-to-mid vol large-cap/legacy trending — medAtr4hPct <= 2.35%
 *                    AND betaToBtc4h <= 1.22 (captures BTC, ETH, XRP, BCH, ETC).
 * 4. B_TREND_ALT   : Core mid-high vol trending L1/L2/DeFi/Meme — everything else
 *                    (captures SOL, DOGE, AVAX, ADA, LINK, DOT, UNI, AAVE, ARB).
 */
export function classifyCoinArchetype(p: {
  medAtr4hPct: number;
  vr12_4h: number;
  vr24_4h: number;
  betaToBtc4h: number;
}): { archetype: CoinArchetype; reason: string } {
  if (p.vr12_4h < 0.935 && p.vr24_4h < 0.97) {
    return {
      archetype: 'D_MEAN_REVERT',
      reason: `强均值回归DNA (VR12=${p.vr12_4h.toFixed(2)}, VR24=${p.vr24_4h.toFixed(2)}, ATR4h=${p.medAtr4hPct.toFixed(2)}%)`,
    };
  }
  if (p.medAtr4hPct >= 2.95 || p.betaToBtc4h >= 1.42) {
    return {
      archetype: 'C_HIGHVOL_BETA',
      reason: `高波强Beta脉冲DNA (ATR4h=${p.medAtr4hPct.toFixed(2)}%, Beta=${p.betaToBtc4h.toFixed(2)})`,
    };
  }
  if (p.medAtr4hPct <= 2.35 && p.betaToBtc4h <= 1.22) {
    return {
      archetype: 'A_MAJOR_TREND',
      reason: `大盘稳健趋势DNA (ATR4h=${p.medAtr4hPct.toFixed(2)}%, Beta=${p.betaToBtc4h.toFixed(2)})`,
    };
  }
  return {
    archetype: 'B_TREND_ALT',
    reason: `核心趋势山寨DNA (ATR4h=${p.medAtr4hPct.toFixed(2)}%, VR12=${p.vr12_4h.toFixed(2)}, Beta=${p.betaToBtc4h.toFixed(2)})`,
  };
}

async function main() {
  await mkdir(RESEARCH_RESULTS_DIR, { recursive: true });
  const metaJson = JSON.parse(
    await readFile(join(RESEARCH_CACHE_DIR, 'universe-meta.json'), 'utf8'),
  ) as { symbols: SymbolExchangeMeta[] };
  const metaMap = new Map(metaJson.symbols.map((s) => [s.symbol, s]));

  // Build BTC 4h return lookup for beta/corr
  const btc4h = await loadKlines('BTCUSDT', '4h');
  const btcRetByTime = new Map<number, number>();
  for (let i = 1; i < btc4h.candles.length; i++) {
    btcRetByTime.set(
      btc4h.candles[i].time,
      Math.log(btc4h.candles[i].close / btc4h.candles[i - 1].close),
    );
  }

  const profiles: UniverseCoinProfile[] = [];

  for (const symbol of UNIVERSE_24_SYMBOLS) {
    const meta = metaMap.get(symbol)!;
    const ds4h = await loadKlines(symbol, '4h');
    const ds1h = await loadKlines(symbol, '1h');
    const fund = await loadFunding(symbol);

    const ind4h = computeIndicatorSeries(ds4h.candles);
    const ind1h = computeIndicatorSeries(ds1h.candles);

    const lr4 = logReturns(ds4h.candles);
    const lr1 = logReturns(ds1h.candles);
    const mid4 = Math.floor(lr4.length / 2);

    const atr4Pcts: number[] = [];
    const wick4: number[] = [];
    let shock25 = 0;
    let valid4 = 0;
    for (let i = 1; i < ds4h.candles.length; i++) {
      const a = ind4h.atr14[i];
      const ap = ind4h.atrPct[i];
      if (a && a > 0 && ap !== null) {
        valid4++;
        atr4Pcts.push(ap);
        const c = ds4h.candles[i];
        const mw = Math.max(c.high - Math.max(c.open, c.close), Math.min(c.open, c.close) - c.low);
        wick4.push(mw / a);
        if (ind4h.shockRatio[i] !== null && ind4h.shockRatio[i]! >= 2.5) shock25++;
      }
    }

    const atr1Pcts: number[] = [];
    let imp22Count = 0;
    for (let i = 15; i < ds1h.candles.length; i++) {
      const a = ind1h.atr14[i];
      const ap = ind1h.atrPct[i];
      if (a && a > 0 && ap !== null) {
        atr1Pcts.push(ap);
        const body = Math.abs(ds1h.candles[i].close - ds1h.candles[i].open);
        if (body / a >= 2.2) imp22Count++;
      }
    }
    const weeks1h = Math.max(1, (ds1h.candles[ds1h.candles.length - 1].time - ds1h.candles[0].time) / (7 * 86400));

    const medAtr4hPct = quantile(atr4Pcts, 0.5);
    const p90Atr4hPct = quantile(atr4Pcts, 0.9);
    const medAtr1hPct = quantile(atr1Pcts, 0.5);
    const vr4_4h = varianceRatio(lr4, 4);
    const vr12_4h = varianceRatio(lr4, 12);
    const vr24_4h = varianceRatio(lr4, 24);
    const vr12_4h_firstHalf = varianceRatio(lr4.slice(0, mid4), 12);
    const vr12_4h_secondHalf = varianceRatio(lr4.slice(mid4), 12);
    const vr12_1h = varianceRatio(lr1, 12);
    const { beta, corr } = symbol === 'BTCUSDT'
      ? { beta: 1, corr: 1 }
      : computeBetaAndCorr(ds4h.candles, btcRetByTime);

    const cls = classifyCoinArchetype({
      medAtr4hPct,
      vr12_4h,
      vr24_4h,
      betaToBtc4h: beta,
    });

    // At $221 equity, 2xATR4h stop on minNotional costs: minNotional * (2 * medAtr4hPct / 100) / 221 * 100
    const microRiskPct = (meta.minNotional * (2 * medAtr4hPct / 100)) / 221 * 100;

    profiles.push({
      symbol,
      cohort: meta.cohort,
      archetype: cls.archetype,
      archetypeReason: cls.reason,
      minNotional: meta.minNotional,
      quoteVolume24hUsd: meta.quoteVolume24hUsd,
      span4hYears: meta.span4hYears,
      span1hYears: meta.span1hYears,
      medAtr4hPct: Number(medAtr4hPct.toFixed(3)),
      p90Atr4hPct: Number(p90Atr4hPct.toFixed(3)),
      medAtr1hPct: Number(medAtr1hPct.toFixed(3)),
      vr4_4h: Number(vr4_4h.toFixed(3)),
      vr12_4h: Number(vr12_4h.toFixed(3)),
      vr24_4h: Number(vr24_4h.toFixed(3)),
      vr12_4h_firstHalf: Number(vr12_4h_firstHalf.toFixed(3)),
      vr12_4h_secondHalf: Number(vr12_4h_secondHalf.toFixed(3)),
      vr12_1h: Number(vr12_1h.toFixed(3)),
      p90WickAtr4h: Number(quantile(wick4, 0.9).toFixed(2)),
      shockGt25Pct4h: Number(((shock25 / Math.max(1, valid4)) * 100).toFixed(2)),
      impulseBody22PerWeek1h: Number((imp22Count / weeks1h).toFixed(2)),
      betaToBtc4h: Number(beta.toFixed(2)),
      corrToBtc4h: Number(corr.toFixed(2)),
      fundingMeanBps: Number(fund.meanBps.toFixed(3)),
      fundingP90Bps: Number(fund.p90Bps.toFixed(3)),
      micro221RiskAtMinNotionalPct: Number(microRiskPct.toFixed(2)),
      micro221SlotFriendly: meta.minNotional <= 20,
    });
  }

  const outPath = join(RESEARCH_RESULTS_DIR, 'universe-24-profiles.json');
  await writeFile(outPath, JSON.stringify({
    generatedAt: new Date().toISOString(),
    totalSymbols: profiles.length,
    profiles,
  }, null, 2));

  console.log('\n=== 24-COIN ARCHETYPE & MICROSTRUCTURE PROFILE ===');
  console.log('Symbol       | Cohort    | Archetype      | ATR4h% | VR12(1H/2H)      | Beta | Corr | Imp1h/w | Min$ | 221-MinRisk%');
  for (const p of profiles) {
    console.log(
      `${p.symbol.padEnd(12)} | ${p.cohort.padEnd(9)} | ${p.archetype.padEnd(14)} | ${p.medAtr4hPct.toFixed(2).padStart(6)} | ${p.vr12_4h.toFixed(2)} (${p.vr12_4h_firstHalf.toFixed(2)}/${p.vr12_4h_secondHalf.toFixed(2)}) | ${p.betaToBtc4h.toFixed(2).padStart(4)} | ${p.corrToBtc4h.toFixed(2).padStart(4)} | ${p.impulseBody22PerWeek1h.toFixed(1).padStart(7)} | $${String(p.minNotional).padStart(3)} | ${p.micro221RiskAtMinNotionalPct.toFixed(2).padStart(11)}%`,
    );
  }

  const byArch = new Map<CoinArchetype, string[]>();
  for (const p of profiles) {
    const arr = byArch.get(p.archetype) ?? [];
    arr.push(p.symbol.replace('USDT', ''));
    byArch.set(p.archetype, arr);
  }
  console.log('\n=== ARCHETYPE GROUPS ===');
  for (const [arch, syms] of byArch.entries()) {
    console.log(`${arch.padEnd(15)} (${syms.length}): ${syms.join(', ')}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
