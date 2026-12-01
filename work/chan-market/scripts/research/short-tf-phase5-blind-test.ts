/**
 * Phase 5: ONE-SHOT FROZEN ZERO-TUNING 4-COIN BLIND TEST
 *
 * Tests 7 strictly frozen short-TF strategy specifications (locked prior to ever reading
 * BLIND_SYMBOLS) on the completely untouched blind-test pool:
 *   BLIND_SYMBOLS = ['BNBUSDT', 'DOGEUSDT', 'XRPUSDT', 'AVAXUSDT']
 *   - 1h: 3 years (26,305 bars/coin, 2023-11-30..2026-11-30, 0 gaps)
 *   - 30m: 2 years (35,040 bars/coin, 2024-12-01..2026-12-01, 0 gaps)
 *
 * Also runs:
 *   - DEV vs BLIND generalization / decay comparison
 *   - All-7-coin real timestamp portfolio ledger ($220 maxPos=1 & $1000 maxPos=3)
 *   - Breakeven slippage barrier on BLIND pool
 *   - Correlation between F1 (1h Post-Impulse Drift) and C1 (4h Chan Armored Trend)
 *
 * ZERO-TUNING RULE: Parameters are frozen permanently. Report exact pass OR fail honestly.
 *
 * Usage:
 *   node --experimental-strip-types work/chan-market/scripts/research/short-tf-phase5-blind-test.ts
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ALL_SYMBOLS, RESEARCH_RESULTS_DIR, type FundingSample, type RichCandle } from './common.ts';
import {
  BLIND_SYMBOLS,
  DEV_SYMBOLS,
  buildCausalHtfMap,
  computeAtr,
  computeEma,
  loadShortTfCandles,
  simulateShortTf,
  summarizeShortTf,
  type ShortTfInterval,
  type ShortTfStrategyHooks,
  type ShortTfTrade,
} from './short-tf-engine.ts';

interface SymBundle {
  symbol: string;
  candles: RichCandle[];
  funding: FundingSample[];
  atr: Float64Array;
  volMa96: Float64Array;
  htf4hCandles?: RichCandle[];
  htf4hAtr?: Float64Array;
  htf4hEma50?: Float64Array;
  htf4hMap?: Int32Array;
  htf1hCandles?: RichCandle[];
  htf1hAtr?: Float64Array;
  htf1hMap?: Int32Array;
}

const MIN_NOTIONAL_7: Record<string, number> = {
  BTCUSDT: 100,
  ETHUSDT: 20,
  SOLUSDT: 5,
  BNBUSDT: 5,
  DOGEUSDT: 5,
  XRPUSDT: 5,
  AVAXUSDT: 5,
};

function buildVolMa(candles: readonly RichCandle[], period: number): Float64Array {
  const out = new Float64Array(candles.length);
  let sum = 0;
  for (let i = 0; i < candles.length; i++) {
    sum += candles[i].quoteVolume;
    if (i >= period) sum -= candles[i - period].quoteVolume;
    out[i] = sum / Math.min(i + 1, period);
  }
  return out;
}

async function loadPool(symbols: readonly string[], interval: ShortTfInterval, withHtf = false): Promise<SymBundle[]> {
  const out: SymBundle[] = [];
  for (const symbol of symbols) {
    const { candles, funding } = await loadShortTfCandles(symbol, interval);
    const b: SymBundle = {
      symbol,
      candles,
      funding,
      atr: computeAtr(candles, 14),
      volMa96: buildVolMa(candles, 96),
    };
    if (withHtf) {
      const h4 = await loadShortTfCandles(symbol, '4h');
      const h1 = await loadShortTfCandles(symbol, '1h');
      b.htf4hCandles = h4.candles;
      b.htf4hAtr = computeAtr(h4.candles, 14);
      b.htf4hEma50 = computeEma(h4.candles.map((c) => c.close), 50);
      b.htf4hMap = buildCausalHtfMap(candles, interval, h4.candles, '4h');
      b.htf1hCandles = h1.candles;
      b.htf1hAtr = computeAtr(h1.candles, 14);
      b.htf1hMap = buildCausalHtfMap(candles, interval, h1.candles, '1h');
    }
    out.push(b);
  }
  return out;
}

interface FrozenSpec {
  id: string;
  interval: ShortTfInterval;
  desc: string;
  makeHooks: (b: SymBundle) => ShortTfStrategyHooks;
}

function makeImpulseSpec(opts: {
  id: string;
  interval: ShortTfInterval;
  desc: string;
  bodyAtrMin: number;
  slAtr: number;
  maxHoldBars: number;
  maxAtrPct?: number;
}): FrozenSpec {
  return {
    id: opts.id,
    interval: opts.interval,
    desc: opts.desc,
    makeHooks: (b) => ({
      name: opts.id,
      cooldownAfterStopBars: 2,
      onBarFlat: (i) => {
        if (i < 60) return null;
        const c = b.candles[i];
        const a = b.atr[i];
        if (a <= 1e-12) return null;
        if (opts.maxAtrPct !== undefined && (a / c.close) * 100 > opts.maxAtrPct) return null;
        const body = c.close - c.open;
        if (Math.abs(body) / a < opts.bodyAtrMin) return null;
        const side: 'long' | 'short' = body > 0 ? 'long' : 'short';
        return {
          side,
          execMode: 'TAKER',
          stopLoss: side === 'long' ? c.close - opts.slAtr * a : c.close + opts.slAtr * a,
          maxHoldBars: opts.maxHoldBars,
        };
      },
    }),
  };
}

// Frozen Track A #1 runner-up (exact specification from Track A report)
const FROZEN_TRACK_A_B2_30M: FrozenSpec = {
  id: 'F7_TA_B2_FLOW_ABSORB_30M',
  interval: '30m',
  desc: 'Track A #1: 30m Vol>=2.5x96 + Flow Climax Absorb + Anti-Waterfall + Maker P2',
  makeHooks: (b) => ({
    name: 'F7_TA_B2_FLOW_ABSORB_30M',
    cooldownAfterStopBars: 2,
    entryPenetrationBps: 2,
    tpPenetrationBps: 1,
    allowCrossAsTaker: false,
    onBarFlat: (i) => {
      if (i < 100 || !b.htf4hCandles || !b.htf4hAtr || !b.htf4hEma50 || !b.htf4hMap || !b.htf1hCandles || !b.htf1hAtr || !b.htf1hMap) {
        return null;
      }
      const c = b.candles[i];
      const a = b.atr[i];
      if (a <= 1e-12) return null;
      const prevVolMa = b.volMa96[i - 1];
      if (!(prevVolMa > 0 && c.quoteVolume >= 2.5 * prevVolMa)) return null;

      const rng = c.high - c.low;
      if (rng <= 1e-12) return null;
      const tbs = c.quoteVolume > 0 ? c.takerBuyQuoteVolume / c.quoteVolume : 0.5;
      const clv = (c.close - c.low) / rng;
      const move3 = c.close - b.candles[i - 3].close;

      let side: 'long' | 'short' | null = null;
      if (tbs <= 0.45 && clv >= 0.5 && move3 <= -1.5 * a) side = 'long';
      else if (tbs >= 0.55 && clv <= 0.5 && move3 >= 1.5 * a) side = 'short';
      if (!side) return null;

      // Anti-waterfall guard (3 ATR on 4h & 1h)
      const h4 = b.htf4hMap[i];
      const h1 = b.htf1hMap[i];
      if (h4 < 55 || h1 < 20) return null;
      const h4a = b.htf4hAtr[h4];
      const h1a = b.htf1hAtr[h1];
      if (h4a <= 1e-12 || h1a <= 1e-12) return null;
      const h4Drop6 = b.htf4hCandles[h4].close - b.htf4hCandles[h4 - 6].close;
      const h4DistEma = b.htf4hCandles[h4].close - b.htf4hEma50[h4];
      const h1Drop4 = b.htf1hCandles[h1].close - b.htf1hCandles[h1 - 4].close;
      if (side === 'long') {
        if (h4Drop6 < -3 * h4a || h4DistEma < -3 * h4a || h1Drop4 < -3 * h1a) return null;
      } else {
        if (h4Drop6 > 3 * h4a || h4DistEma > 3 * h4a || h1Drop4 > 3 * h1a) return null;
      }

      const limitPrice = side === 'long' ? c.close - 0.15 * a : c.close + 0.15 * a;
      const stopLoss = side === 'long' ? c.low - 0.3 * a : c.high + 0.3 * a;
      const risk = Math.abs(limitPrice - stopLoss);
      if (risk <= 1e-12 || risk / limitPrice > 0.08) return null;
      const tpDist = 1.5 * risk;
      if (tpDist < Math.max(0.5 * a, 0.0012 * c.close)) return null;
      const tp2 = side === 'long' ? limitPrice + tpDist : limitPrice - tpDist;

      return {
        side,
        execMode: 'MAKER_LIMIT',
        limitPrice,
        limitTtlBars: 2,
        stopLoss,
        tp2,
        maxHoldBars: 16,
      };
    },
  }),
};

const FROZEN_SPECS: FrozenSpec[] = [
  makeImpulseSpec({ id: 'F1_D1_IMP22_SL20_H16', interval: '1h', desc: '1h |body|>=2.2ATR, SL 2.0ATR, Time 16h', bodyAtrMin: 2.2, slAtr: 2.0, maxHoldBars: 16 }),
  makeImpulseSpec({ id: 'F2_D1_IMP22_SL20_H12', interval: '1h', desc: '1h |body|>=2.2ATR, SL 2.0ATR, Time 12h', bodyAtrMin: 2.2, slAtr: 2.0, maxHoldBars: 12 }),
  makeImpulseSpec({ id: 'F3_D1_IMP22_SL25_H16', interval: '1h', desc: '1h |body|>=2.2ATR, SL 2.5ATR, Time 16h', bodyAtrMin: 2.2, slAtr: 2.5, maxHoldBars: 16 }),
  makeImpulseSpec({ id: 'F4_D1_IMP22_ATRCAP25', interval: '1h', desc: '1h |body|>=2.2ATR + ATR%<=2.5%, SL 2.0ATR, Time 16h', bodyAtrMin: 2.2, slAtr: 2.0, maxHoldBars: 16, maxAtrPct: 2.5 }),
  makeImpulseSpec({ id: 'F5_D1_IMP25_SL20_H16', interval: '1h', desc: '1h |body|>=2.5ATR, SL 2.0ATR, Time 16h', bodyAtrMin: 2.5, slAtr: 2.0, maxHoldBars: 16 }),
  makeImpulseSpec({ id: 'F6_D1_30M_IMP25_H24', interval: '30m', desc: '30m |body|>=2.5ATR, SL 2.5ATR, Time 24b(12h)', bodyAtrMin: 2.5, slAtr: 2.5, maxHoldBars: 24 }),
  FROZEN_TRACK_A_B2_30M,
];

function simulatePortfolioLedger(
  trades: readonly (ShortTfTrade & { score: number })[],
  opts: {
    maxConcurrent: number;
    riskPerTradePct: number;
    maxLevPerTrade: number;
    initialEquity: number;
    costPerSideBps: number;
  },
) {
  const ordered = [...trades].sort((a, b) => a.entryTime - b.entryTime || b.score - a.score);
  const active: Array<{ exitTime: number; pnlUsd: number }> = [];
  let equity = opts.initialEquity;
  let peak = equity;
  let maxDdPct = 0;
  let taken = 0;
  let skippedConc = 0;
  let skippedMin = 0;
  let wins = 0;
  let consec = 0;
  let maxConsec = 0;
  const dailyRet = new Map<string, number>();

  for (const t of ordered) {
    for (let k = active.length - 1; k >= 0; k--) {
      if (active[k].exitTime <= t.entryTime) {
        equity += active[k].pnlUsd;
        if (equity > peak) peak = equity;
        const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
        if (dd > maxDdPct) maxDdPct = dd;
        active.splice(k, 1);
      }
    }
    if (active.length >= opts.maxConcurrent) {
      skippedConc++;
      continue;
    }
    const stopFrac = t.riskPct / 100;
    if (stopFrac <= 1e-6) continue;
    const rawNotional = (equity * (opts.riskPerTradePct / 100)) / stopFrac;
    const capped = Math.min(rawNotional, (equity * opts.maxLevPerTrade) / opts.maxConcurrent);
    if (capped < (MIN_NOTIONAL_7[t.symbol] ?? 5)) {
      skippedMin++;
      continue;
    }
    const netPct = t.grossPct - (opts.costPerSideBps * 2) / 100 - t.fundingPct;
    const pnlUsd = capped * (netPct / 100);
    active.push({ exitTime: t.exitTime, pnlUsd });
    taken++;
    if (pnlUsd > 0) { wins++; consec = 0; }
    else { consec++; if (consec > maxConsec) maxConsec = consec; }
    const dk = new Date(t.exitTime * 1000).toISOString().slice(0, 10);
    dailyRet.set(dk, (dailyRet.get(dk) ?? 0) + (pnlUsd / Math.max(1, equity)) * 100);
  }
  for (const rem of active) {
    equity += rem.pnlUsd;
    if (equity > peak) peak = equity;
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (dd > maxDdPct) maxDdPct = dd;
  }
  const firstTs = ordered[0]?.entryTime ?? 0;
  const lastTs = ordered[ordered.length - 1]?.exitTime ?? firstTs + 86400;
  const years = Math.max(0.25, (lastTs - firstTs) / (86400 * 365.25));
  const cagr = equity > 0 ? (Math.pow(equity / opts.initialEquity, 1 / years) - 1) * 100 : -100;
  const totalDays = Math.max(30, Math.round((lastTs - firstTs) / 86400));
  const vals = [...dailyRet.values()];
  const mean = vals.reduce((a, b) => a + b, 0) / totalDays;
  let sq = (totalDays - vals.length) * mean * mean;
  for (const v of vals) sq += (v - mean) ** 2;
  const std = Math.sqrt(sq / Math.max(1, totalDays - 1));
  const dailySharpe = std > 1e-9 ? (mean / std) * Math.sqrt(365) : 0;

  return {
    taken,
    wk: +(taken / (years * 52.18)).toFixed(2),
    skipConc: skippedConc,
    skipMin: skippedMin,
    wr: +((wins / Math.max(1, taken)) * 100).toFixed(1),
    finalEq: +equity.toFixed(2),
    retPct: +(((equity / opts.initialEquity) - 1) * 100).toFixed(1),
    cagrPct: +cagr.toFixed(1),
    mddPct: +maxDdPct.toFixed(1),
    calmar: maxDdPct > 0.1 ? +(cagr / maxDdPct).toFixed(2) : 0,
    dailySharpe: +dailySharpe.toFixed(2),
    maxConsec,
  };
}

async function main() {
  console.log('Loading BLIND (BNB/DOGE/XRP/AVAX) and DEV (BTC/ETH/SOL) datasets...');
  const dev1h = await loadPool(DEV_SYMBOLS, '1h', false);
  const blind1h = await loadPool(BLIND_SYMBOLS, '1h', false);
  const dev30m = await loadPool(DEV_SYMBOLS, '30m', true);
  const blind30m = await loadPool(BLIND_SYMBOLS, '30m', true);

  const summaryRows: Array<Record<string, unknown>> = [];
  const perCoinBlindRows: Array<Record<string, unknown>> = [];
  let f1BlindTrades: Array<ShortTfTrade & { score: number }> = [];
  let f1All7Trades3y: Array<ShortTfTrade & { score: number }> = [];

  // Common 3y start timestamp (from blind1h[0])
  const start3y = blind1h[0].candles[0].time;

  for (const spec of FROZEN_SPECS) {
    const devPool = spec.interval === '1h' ? dev1h : dev30m;
    const blindPool = spec.interval === '1h' ? blind1h : blind30m;

    const runPool = (pool: SymBundle[], minTime = 0) => {
      const trades: Array<ShortTfTrade & { score: number }> = [];
      let posted = 0;
      let posCoins = 0;
      const coinDetail: Array<{ sym: string; n: number; wr: number; mean: number; tot: number; pf: number; str: number; ex5: number }> = [];
      const firstT = Math.max(minTime, pool[0].candles[0].time);
      const lastT = pool[0].candles[pool[0].candles.length - 1].time;
      const days = Math.max(1, (lastT - firstT) / 86400);

      for (const b of pool) {
        let startIdx = 60;
        if (minTime > 0) {
          const found = b.candles.findIndex((c) => c.time >= minTime);
          if (found > 60) startIdx = found;
        }
        const res = simulateShortTf({
          symbol: b.symbol,
          interval: spec.interval,
          candles: b.candles,
          funding: b.funding,
          startIdx,
          endIdx: b.candles.length,
          strategy: spec.makeHooks(b),
        });
        const tsToIdx = new Map<number, number>();
        for (let k = 0; k < b.candles.length; k++) tsToIdx.set(b.candles[k].time, k);
        const scored = res.trades.map((t) => {
          const sIdx = tsToIdx.get(t.signalTime) ?? 0;
          const a = b.atr[sIdx] || 1;
          return { ...t, score: Math.abs(b.candles[sIdx].close - b.candles[sIdx].open) / a };
        });
        trades.push(...scored);
        posted += res.signalsPosted;
        const cs = summarizeShortTf(scored, days, res.signalsPosted);
        if (cs.netMeanMain > 0) posCoins++;
        coinDetail.push({
          sym: b.symbol,
          n: cs.trades,
          wr: +cs.winRate.toFixed(1),
          mean: +cs.netMeanMain.toFixed(3),
          tot: +cs.netTotalMain.toFixed(1),
          pf: +cs.pfMain.toFixed(2),
          str: +cs.netMeanStress.toFixed(3),
          ex5: +cs.exTop5MeanMain.toFixed(3),
        });
      }
      return { trades, sum: summarizeShortTf(trades, days, posted), posCoins, coinDetail };
    };

    // Match exact 3-year window on DEV for apples-to-apples DEV vs BLIND comparison (or 2y on 30m)
    const devRes = runPool(devPool, spec.interval === '1h' ? start3y : 0);
    const blindRes = runPool(blindPool, 0);

    if (spec.id === 'F1_D1_IMP22_SL20_H16') {
      f1BlindTrades = blindRes.trades;
      f1All7Trades3y = [...devRes.trades, ...blindRes.trades];
    }

    summaryRows.push({
      id: spec.id,
      tf: spec.interval,
      devN: devRes.sum.trades,
      devMean: +devRes.sum.netMeanMain.toFixed(3),
      devPf: +devRes.sum.pfMain.toFixed(2),
      devPos: `${devRes.posCoins}/3`,
      blindN: blindRes.sum.trades,
      blindWk: +blindRes.sum.tradesPerWeek.toFixed(1),
      blindMedH: +blindRes.sum.medianHoldHours.toFixed(1),
      blindWR: +blindRes.sum.winRate.toFixed(1),
      blindMean: +blindRes.sum.netMeanMain.toFixed(3),
      blindTot: +blindRes.sum.netTotalMain.toFixed(1),
      blindPf: +blindRes.sum.pfMain.toFixed(2),
      blindSh: +blindRes.sum.sharpeMain.toFixed(2),
      blindMdd: +blindRes.sum.maxDdMain.toFixed(1),
      blindEx5: +blindRes.sum.exTop5MeanMain.toFixed(3),
      blindStr: +blindRes.sum.netMeanStress.toFixed(3),
      blindLng: +blindRes.sum.longMeanMain.toFixed(3),
      blindSht: +blindRes.sum.shortMeanMain.toFixed(3),
      blindPos: `${blindRes.posCoins}/4`,
    });

    for (const cd of blindRes.coinDetail) {
      perCoinBlindRows.push({ strategy: spec.id, ...cd });
    }
  }

  console.log('\n=== PHASE 5: FROZEN ZERO-TUNING 4-COIN BLIND TEST (BNB / DOGE / XRP / AVAX) ===');
  console.table(summaryRows);

  console.log('\n=== PER-COIN BLIND TEST BREAKDOWN ===');
  console.table(perCoinBlindRows);

  // Yearly breakdown of F1 on BLIND pool (2024, 2025, 2026)
  console.log('\n=== F1_D1_IMP22_SL20_H16 NATURAL YEARS ON BLIND 4 COINS ===');
  const blindYears = ['2024', '2025', '2026'].map((y) => {
    const yt = f1BlindTrades.filter((t) => new Date(t.entryTime * 1000).getUTCFullYear().toString() === y);
    const s = summarizeShortTf(yt, 365);
    return {
      year: y,
      n: s.trades,
      wr: +s.winRate.toFixed(1),
      mean8: +s.netMeanMain.toFixed(3),
      tot8: +s.netTotalMain.toFixed(1),
      pf8: +s.pfMain.toFixed(2),
      mdd8: +s.maxDdMain.toFixed(1),
      str12: +s.netMeanStress.toFixed(3),
    };
  });
  console.table(blindYears);

  // Breakeven slippage on BLIND 4 coins for F1
  console.log('\n=== F1_D1_IMP22_SL20_H16 SLIPPAGE BARRIER ON BLIND 4 COINS ===');
  const blindCostRows = [5, 8, 12, 15, 20, 25, 30].map((bps) => {
    let sum = 0, w = 0, l = 0, wins = 0;
    for (const t of f1BlindTrades) {
      const net = t.grossPct - (bps * 2) / 100 - t.fundingPct;
      sum += net;
      if (net > 0) { wins++; w += net; }
      else l += Math.abs(net);
    }
    return {
      bpsPerSide: bps,
      rtBps: bps * 2,
      n: f1BlindTrades.length,
      wr: +((wins / Math.max(1, f1BlindTrades.length)) * 100).toFixed(1),
      meanPct: +(sum / Math.max(1, f1BlindTrades.length)).toFixed(3),
      totPct: +sum.toFixed(1),
      pf: +(w / Math.max(1e-9, l)).toFixed(2),
    };
  });
  console.table(blindCostRows);

  // Real Timestamp Portfolio Ledger on BLIND 4 coins & ALL 7 coins (3y common window)
  console.log('\n=== REAL TIMESTAMP PORTFOLIO LEDGER (3-YEAR COMMON WINDOW, 2023-12..2026-12) ===');
  const portLedger = [
    { label: 'F1 | BLIND 4 | $220 | maxPos=1 | 1.5% risk | 1x | 8bps', ...simulatePortfolioLedger(f1BlindTrades, { maxConcurrent: 1, riskPerTradePct: 1.5, maxLevPerTrade: 1.0, initialEquity: 220, costPerSideBps: 8 }) },
    { label: 'F1 | BLIND 4 | $220 | maxPos=1 | 1.5% risk | 1x | 12bps', ...simulatePortfolioLedger(f1BlindTrades, { maxConcurrent: 1, riskPerTradePct: 1.5, maxLevPerTrade: 1.0, initialEquity: 220, costPerSideBps: 12 }) },
    { label: 'F1 | ALL 7   | $220 | maxPos=1 | 1.5% risk | 1x | 8bps', ...simulatePortfolioLedger(f1All7Trades3y, { maxConcurrent: 1, riskPerTradePct: 1.5, maxLevPerTrade: 1.0, initialEquity: 220, costPerSideBps: 8 }) },
    { label: 'F1 | ALL 7   | $220 | maxPos=1 | 2.0% risk | 2x | 8bps', ...simulatePortfolioLedger(f1All7Trades3y, { maxConcurrent: 1, riskPerTradePct: 2.0, maxLevPerTrade: 2.0, initialEquity: 220, costPerSideBps: 8 }) },
    { label: 'F1 | ALL 7   | $1000| maxPos=3 | 1.5% risk | 1x | 8bps', ...simulatePortfolioLedger(f1All7Trades3y, { maxConcurrent: 3, riskPerTradePct: 1.5, maxLevPerTrade: 1.0, initialEquity: 1000, costPerSideBps: 8 }) },
  ];
  console.table(portLedger);

  await writeFile(
    join(RESEARCH_RESULTS_DIR, 'short-tf-phase5-blind-test.json'),
    JSON.stringify({
      generatedAt: new Date().toISOString(),
      devSymbols: DEV_SYMBOLS,
      blindSymbols: BLIND_SYMBOLS,
      allSymbols: ALL_SYMBOLS,
      summaryRows,
      perCoinBlindRows,
      blindYears,
      blindCostRows,
      portLedger,
    }, null, 2),
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
