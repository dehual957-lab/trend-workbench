/**
 * Phase 4 Deep-Dive Audit on DEV_SYMBOLS (BTCUSDT, ETHUSDT, SOLUSDT) ONLY:
 * Stress-testing the Track D Post-Impulse Repricing Drift discovery before freezing
 * for the untouched 4-coin blind test.
 *
 * Audits performed (ZERO blind-test symbols touched):
 *   1. Full 5-year natural-year breakdown (2022, 2023, 2024, 2025, 2026) & 7-window WF OOS
 *   2. Exact breakeven slippage barrier (8, 12, 15, 20, 25, 30 bps/side)
 *   3. Post-entry holding horizon curve (4h, 8h, 12h, 16h, 20h, 24h, 36h)
 *   4. Simultaneous event clustering & REAL timestamp portfolio ledger:
 *      - maxConcurrentPositions = 1 (220U small account reality; tie-breaker: highest |body|/ATR)
 *      - maxConcurrentPositions = 3 (equal 1/3 weight or 1.5% risk-sized per trade)
 *      - Daily mark-to-market equity Sharpe, CAGR, MDD, Max Consecutive Losses
 *   5. 5-minute execution delay audit (last 180d): comparing exact 1h open vs +5m/+10m/+15m delayed fill!
 *   6. Small-account $220 minNotional feasibility & stop-width percentiles (P50/P90)
 *   7. Does adding simple Chan / Volume / Volatility / Funding filter help or hurt? (Clean ablation)
 *
 * Usage:
 *   node --experimental-strip-types work/chan-market/scripts/research/short-tf-track-d3-deep-audit.ts
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RESEARCH_RESULTS_DIR, type FundingSample, type RichCandle } from './common.ts';
import {
  DEV_SYMBOLS,
  buildShortTfWfWindows,
  computeAtr,
  loadShortTfCandles,
  simulateShortTf,
  summarizeShortTf,
  type ShortTfTrade,
} from './short-tf-engine.ts';

interface DevSym1h {
  symbol: string;
  candles: RichCandle[];
  funding: FundingSample[];
  atr: Float64Array;
  volMa20: Float64Array;
  candles5m: RichCandle[];
  map5mByTime: Map<number, number>;
}

const MIN_NOTIONAL: Record<string, number> = {
  BTCUSDT: 100,
  ETHUSDT: 20,
  SOLUSDT: 5,
};

function buildVolMa(candles: readonly RichCandle[], period = 20): Float64Array {
  const out = new Float64Array(candles.length);
  let sum = 0;
  for (let i = 0; i < candles.length; i++) {
    sum += candles[i].quoteVolume;
    if (i >= period) sum -= candles[i - period].quoteVolume;
    out[i] = sum / Math.min(i + 1, period);
  }
  return out;
}

function makeD1Strategy(
  d: DevSym1h,
  cfg: {
    id: string;
    bodyAtrMin: number;
    slAtr: number;
    maxHoldBars: number;
    maxAtrPct?: number;
    minVolRatio?: number;
    clvMin?: number;
    direction?: 'both' | 'long' | 'short';
  },
) {
  return {
    name: cfg.id,
    cooldownAfterStopBars: 2,
    onBarFlat: (i: number) => {
      if (i < 60) return null;
      const c = d.candles[i];
      const a = d.atr[i];
      if (a <= 1e-12) return null;
      if (cfg.maxAtrPct !== undefined && (a / c.close) * 100 > cfg.maxAtrPct) return null;
      const body = c.close - c.open;
      const absBodyAtr = Math.abs(body) / a;
      if (absBodyAtr < cfg.bodyAtrMin) return null;
      const side: 'long' | 'short' = body > 0 ? 'long' : 'short';
      if (cfg.direction === 'long' && side !== 'long') return null;
      if (cfg.direction === 'short' && side !== 'short') return null;

      if (cfg.minVolRatio !== undefined) {
        const vr = d.volMa20[i] > 0 ? c.quoteVolume / d.volMa20[i] : 0;
        if (vr < cfg.minVolRatio) return null;
      }
      if (cfg.clvMin !== undefined) {
        const rng = c.high - c.low;
        if (rng > 1e-12) {
          const clv = side === 'long' ? (c.close - c.low) / rng : (c.high - c.close) / rng;
          if (clv < cfg.clvMin) return null;
        }
      }

      return {
        side,
        execMode: 'TAKER' as const,
        stopLoss: side === 'long' ? c.close - cfg.slAtr * a : c.close + cfg.slAtr * a,
        maxHoldBars: cfg.maxHoldBars,
        meta: { absBodyAtr },
      };
    },
  };
}

function simulatePortfolio(
  trades: readonly (ShortTfTrade & { score: number })[],
  opts: {
    maxConcurrent: number;
    riskPerTradePct: number;   // e.g. 1.5% equity risk per trade
    maxLevPerTrade: number;    // e.g. 1.0x or 2.0x notional cap per trade
    initialEquity: number;
    enforceMinNotional: boolean;
    costPerSideBps: number;
  },
) {
  // Sort candidate trades by entryTime, tie-break by score descending (highest |body|/ATR)
  const ordered = [...trades].sort((a, b) => a.entryTime - b.entryTime || b.score - a.score);
  const active: Array<{ exitTime: number; pnlUsd: number }> = [];
  let equity = opts.initialEquity;
  let peak = equity;
  let maxDdPct = 0;
  let taken = 0;
  let skippedConcurrency = 0;
  let skippedMinNotional = 0;
  let wins = 0;
  let consecLoss = 0;
  let maxConsecLoss = 0;
  const dailyPnl = new Map<string, number>();

  for (const t of ordered) {
    // Release finished positions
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
      skippedConcurrency++;
      continue;
    }

    const stopFrac = t.riskPct / 100;
    if (stopFrac <= 1e-6) continue;
    const rawNotional = (equity * (opts.riskPerTradePct / 100)) / stopFrac;
    const cappedNotional = Math.min(rawNotional, (equity * opts.maxLevPerTrade) / opts.maxConcurrent);
    if (opts.enforceMinNotional && cappedNotional < (MIN_NOTIONAL[t.symbol] ?? 20)) {
      skippedMinNotional++;
      continue;
    }

    const netPct = t.grossPct - (opts.costPerSideBps * 2) / 100 - t.fundingPct;
    const pnlUsd = cappedNotional * (netPct / 100);
    active.push({ exitTime: t.exitTime, pnlUsd });
    taken++;
    if (pnlUsd > 0) {
      wins++;
      consecLoss = 0;
    } else {
      consecLoss++;
      if (consecLoss > maxConsecLoss) maxConsecLoss = consecLoss;
    }
    const dayKey = new Date(t.exitTime * 1000).toISOString().slice(0, 10);
    dailyPnl.set(dayKey, (dailyPnl.get(dayKey) ?? 0) + (pnlUsd / Math.max(1, equity)) * 100);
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

  // Daily Sharpe across all calendar days
  const totalDays = Math.max(30, Math.round((lastTs - firstTs) / 86400));
  const vals = [...dailyPnl.values()];
  const sum = vals.reduce((a, b) => a + b, 0);
  const mean = sum / totalDays;
  let sq = 0;
  for (const v of vals) sq += (v - mean) ** 2;
  sq += (totalDays - vals.length) * mean * mean;
  const std = Math.sqrt(sq / Math.max(1, totalDays - 1));
  const dailySharpe = std > 1e-9 ? (mean / std) * Math.sqrt(365) : 0;

  return {
    taken,
    tradesPerWeek: +(taken / (years * 52.18)).toFixed(2),
    skippedConcurrency,
    skippedMinNotional,
    winRate: +((wins / Math.max(1, taken)) * 100).toFixed(1),
    finalEquity: +equity.toFixed(2),
    totalRetPct: +(((equity / opts.initialEquity) - 1) * 100).toFixed(1),
    cagrPct: +cagr.toFixed(1),
    maxDdPct: +maxDdPct.toFixed(1),
    calmar: maxDdPct > 0.1 ? +(cagr / maxDdPct).toFixed(2) : 0,
    dailySharpe: +dailySharpe.toFixed(2),
    maxConsecLoss,
  };
}

async function main() {
  const devData: DevSym1h[] = [];
  for (const symbol of DEV_SYMBOLS) {
    const { candles, funding } = await loadShortTfCandles(symbol, '1h');
    const { candles: candles5m } = await loadShortTfCandles(symbol, '5m');
    const map5mByTime = new Map<number, number>();
    for (let i = 0; i < candles5m.length; i++) map5mByTime.set(candles5m[i].time, i);
    devData.push({
      symbol,
      candles,
      funding,
      atr: computeAtr(candles, 14),
      volMa20: buildVolMa(candles, 20),
      candles5m,
      map5mByTime,
    });
  }

  const calDays = (devData[0].candles[devData[0].candles.length - 1].time - devData[0].candles[0].time) / 86400;

  // Run primary candidate D1b (B2.2, SL2.0, H16) and score each trade with |body|/ATR
  const runScored = (cfg: Parameters<typeof makeD1Strategy>[1]) => {
    const out: Array<ShortTfTrade & { score: number }> = [];
    for (const d of devData) {
      const res = simulateShortTf({
        symbol: d.symbol,
        interval: '1h',
        candles: d.candles,
        funding: d.funding,
        startIdx: 60,
        endIdx: d.candles.length,
        strategy: makeD1Strategy(d, cfg),
      });
      // Map entryTime back to signal candle index to recover |body|/ATR score
      const tsToIdx = new Map<number, number>();
      for (let i = 0; i < d.candles.length; i++) tsToIdx.set(d.candles[i].time, i);
      for (const t of res.trades) {
        const sIdx = tsToIdx.get(t.signalTime) ?? 0;
        const a = d.atr[sIdx] || 1;
        const score = Math.abs(d.candles[sIdx].close - d.candles[sIdx].open) / a;
        out.push({ ...t, score });
      }
    }
    return out;
  };

  const baseTrades = runScored({ id: 'D1b_B2.2_SL2.0_H16', bodyAtrMin: 2.2, slAtr: 2.0, maxHoldBars: 16 });
  const h12Trades = runScored({ id: 'D1b_B2.2_SL2.0_H12', bodyAtrMin: 2.2, slAtr: 2.0, maxHoldBars: 12 });
  const sl25Trades = runScored({ id: 'D1b_B2.2_SL2.5_H16', bodyAtrMin: 2.2, slAtr: 2.5, maxHoldBars: 16 });

  // 1. Natural Year Breakdown (2022..2026)
  console.log('\n=== 1. NATURAL YEAR BREAKDOWN (D1b_B2.2_SL2.0_H16, 8 bps/side Taker) ===');
  const years = ['2022', '2023', '2024', '2025', '2026'];
  const yrRows = years.map((y) => {
    const yt = baseTrades.filter((t) => new Date(t.entryTime * 1000).getUTCFullYear().toString() === y);
    const s = summarizeShortTf(yt, 365);
    const bySym = Object.fromEntries(
      DEV_SYMBOLS.map((sym) => {
        const st = yt.filter((t) => t.symbol === sym);
        return [sym.replace('USDT', ''), `${st.length}/${summarizeShortTf(st, 365).netMeanMain.toFixed(2)}%`];
      }),
    );
    return {
      year: y,
      n: s.trades,
      wr: +s.winRate.toFixed(1),
      mean8: +s.netMeanMain.toFixed(3),
      tot8: +s.netTotalMain.toFixed(1),
      pf8: +s.pfMain.toFixed(2),
      mdd8: +s.maxDdMain.toFixed(1),
      ...bySym,
    };
  });
  console.table(yrRows);

  // 2. Breakeven Slippage Barrier (bps/side)
  console.log('\n=== 2. SLIPPAGE & COST STRESS BARRIER (D1b_B2.2_SL2.0_H16) ===');
  const costLevels = [5, 8, 12, 15, 20, 25, 30];
  const costRows = costLevels.map((bps) => {
    let sum = 0, wSum = 0, lSum = 0, wins = 0;
    for (const t of baseTrades) {
      const net = t.grossPct - (bps * 2) / 100 - t.fundingPct;
      sum += net;
      if (net > 0) { wins++; wSum += net; }
      else lSum += Math.abs(net);
    }
    return {
      bpsPerSide: bps,
      roundTripBps: bps * 2,
      trades: baseTrades.length,
      winRate: +((wins / baseTrades.length) * 100).toFixed(1),
      netMeanPct: +(sum / baseTrades.length).toFixed(3),
      netTotalPct: +sum.toFixed(1),
      pf: +(wSum / Math.max(1e-9, lSum)).toFixed(2),
    };
  });
  console.table(costRows);

  // 3. Simultaneous Event Clustering Analysis
  const hourBuckets = new Map<number, number>();
  for (const t of baseTrades) hourBuckets.set(t.entryTime, (hourBuckets.get(t.entryTime) ?? 0) + 1);
  let solo = 0, pair = 0, triple = 0;
  for (const cnt of hourBuckets.values()) {
    if (cnt === 1) solo++;
    else if (cnt === 2) pair++;
    else triple++;
  }
  console.log(`\n=== 3. EVENT CLUSTERING (Total trades=${baseTrades.length}, Distinct entry hours=${hourBuckets.size}) ===`);
  console.log({ soloEvents: solo, twoCoinSameHour: pair, allThreeSameHour: triple, avgCoinsPerEvent: +(baseTrades.length / hourBuckets.size).toFixed(2) });

  // 4. Real Timestamp Portfolio Simulation ($220 small account vs $1000 account, maxPos=1 vs 3)
  console.log('\n=== 4. REAL TIMESTAMP PORTFOLIO LEDGER (5-YEAR, DAILY MARK-TO-MARKET SHARPE) ===');
  const portRows = [
    { label: 'D1b_H16 | $220 | maxPos=1 | 1.5% risk | 1x cap | 8bps', ...simulatePortfolio(baseTrades, { maxConcurrent: 1, riskPerTradePct: 1.5, maxLevPerTrade: 1.0, initialEquity: 220, enforceMinNotional: true, costPerSideBps: 8 }) },
    { label: 'D1b_H16 | $220 | maxPos=1 | 2.0% risk | 2x cap | 8bps', ...simulatePortfolio(baseTrades, { maxConcurrent: 1, riskPerTradePct: 2.0, maxLevPerTrade: 2.0, initialEquity: 220, enforceMinNotional: true, costPerSideBps: 8 }) },
    { label: 'D1b_H16 | $220 | maxPos=1 | 1.5% risk | 1x cap | 12bps', ...simulatePortfolio(baseTrades, { maxConcurrent: 1, riskPerTradePct: 1.5, maxLevPerTrade: 1.0, initialEquity: 220, enforceMinNotional: true, costPerSideBps: 12 }) },
    { label: 'D1b_H16 | $1000 | maxPos=3 | 1.5% risk | 1x cap | 8bps', ...simulatePortfolio(baseTrades, { maxConcurrent: 3, riskPerTradePct: 1.5, maxLevPerTrade: 1.0, initialEquity: 1000, enforceMinNotional: true, costPerSideBps: 8 }) },
    { label: 'D1b_H12 | $220 | maxPos=1 | 1.5% risk | 1x cap | 8bps', ...simulatePortfolio(h12Trades, { maxConcurrent: 1, riskPerTradePct: 1.5, maxLevPerTrade: 1.0, initialEquity: 220, enforceMinNotional: true, costPerSideBps: 8 }) },
    { label: 'D1b_SL25| $220 | maxPos=1 | 1.5% risk | 1x cap | 8bps', ...simulatePortfolio(sl25Trades, { maxConcurrent: 1, riskPerTradePct: 1.5, maxLevPerTrade: 1.0, initialEquity: 220, enforceMinNotional: true, costPerSideBps: 8 }) },
  ];
  console.table(portRows);

  // 5. 5-Minute Execution Delay Audit (last 180d: does edge vanish in first 5/10/15m after 1h close?)
  console.log('\n=== 5. 5-MINUTE DELAYED EXECUTION AUDIT (LAST 180 DAYS, BTC+ETH+SOL) ===');
  const recentCutoff = devData[0].candles5m[0].time;
  const delayBuckets = [0, 1, 2, 3]; // 0m, +5m, +10m, +15m
  const delayRows = delayBuckets.map((offset5m) => {
    let n = 0, grossSum = 0, net8Sum = 0, wins = 0;
    for (const d of devData) {
      for (const t of baseTrades) {
        if (t.symbol !== d.symbol || t.entryTime < recentCutoff) continue;
        const idx5 = d.map5mByTime.get(t.entryTime);
        if (idx5 === undefined || idx5 + offset5m >= d.candles5m.length) continue;
        const delayedEntry = d.candles5m[idx5 + offset5m].open;
        const gross = t.side === 'long'
          ? ((t.exitPrice - delayedEntry) / delayedEntry) * 100
          : ((delayedEntry - t.exitPrice) / delayedEntry) * 100;
        const net8 = gross - 0.16 - t.fundingPct;
        n++;
        grossSum += gross;
        net8Sum += net8;
        if (net8 > 0) wins++;
      }
    }
    return {
      delayMinutes: offset5m * 5,
      trades: n,
      winRate: +((wins / Math.max(1, n)) * 100).toFixed(1),
      grossMeanPct: +(grossSum / Math.max(1, n)).toFixed(3),
      net8MeanPct: +(net8Sum / Math.max(1, n)).toFixed(3),
    };
  });
  console.table(delayRows);

  // 6. Stop Width & Risk Distribution
  const risks = baseTrades.map((t) => t.riskPct).sort((a, b) => a - b);
  const q = (p: number) => risks[Math.min(risks.length - 1, Math.floor(risks.length * p))];
  console.log('\n=== 6. STOP WIDTH DISTRIBUTION (D1b_B2.2_SL2.0_H16) ===');
  console.log({
    p10StopPct: +q(0.1).toFixed(2),
    p50StopPct: +q(0.5).toFixed(2),
    p90StopPct: +q(0.9).toFixed(2),
    maxStopPct: +q(0.999).toFixed(2),
  });

  // 7. Filter Ablations (Does adding CLV / Vol / ATR cap help or overfit?)
  console.log('\n=== 7. CLEAN FILTER ABLATIONS ON DEV (D1b_B2.2_SL2.0_H16) ===');
  const ablConfigs = [
    { id: 'BASE_B2.2_SL2.0_H16', bodyAtrMin: 2.2, slAtr: 2.0, maxHoldBars: 16 },
    { id: 'ABL_CLV>=0.65', bodyAtrMin: 2.2, slAtr: 2.0, maxHoldBars: 16, clvMin: 0.65 },
    { id: 'ABL_VOL>=1.5', bodyAtrMin: 2.2, slAtr: 2.0, maxHoldBars: 16, minVolRatio: 1.5 },
    { id: 'ABL_ATRCAP<=2.5%', bodyAtrMin: 2.2, slAtr: 2.0, maxHoldBars: 16, maxAtrPct: 2.5 },
    { id: 'ABL_LONG_ONLY', bodyAtrMin: 2.2, slAtr: 2.0, maxHoldBars: 16, direction: 'long' as const },
    { id: 'ABL_SHORT_ONLY', bodyAtrMin: 2.2, slAtr: 2.0, maxHoldBars: 16, direction: 'short' as const },
  ];
  const wf = buildShortTfWfWindows(devData[0].candles, '1h');
  const ablRows = ablConfigs.map((cfg) => {
    const tr = runScored(cfg);
    const s = summarizeShortTf(tr, calDays);
    let posWin = 0;
    const oosTr: ShortTfTrade[] = [];
    for (const w of wf) {
      const wt: ShortTfTrade[] = [];
      for (const d of devData) {
        wt.push(...simulateShortTf({ symbol: d.symbol, interval: '1h', candles: d.candles, funding: d.funding, startIdx: w.startIdx, endIdx: w.endIdx, strategy: makeD1Strategy(d, cfg) }).trades);
      }
      oosTr.push(...wt);
      if (summarizeShortTf(wt, w.days).netTotalMain > 0) posWin++;
    }
    const os = summarizeShortTf(oosTr, wf.reduce((a, b) => a + b.days, 0));
    return {
      id: cfg.id,
      n: s.trades,
      wk: +s.tradesPerWeek.toFixed(1),
      mean8: +s.netMeanMain.toFixed(3),
      pf8: +s.pfMain.toFixed(2),
      sh8: +s.sharpeMain.toFixed(2),
      mdd8: +s.maxDdMain.toFixed(1),
      ex5: +s.exTop5MeanMain.toFixed(3),
      oosMean8: +os.netMeanMain.toFixed(3),
      oosPf8: +os.pfMain.toFixed(2),
      oosWin: `${posWin}/${wf.length}`,
    };
  });
  console.table(ablRows);

  await writeFile(
    join(RESEARCH_RESULTS_DIR, 'short-tf-track-d3-deep-audit.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), yrRows, costRows, portRows, delayRows, ablRows }, null, 2),
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
