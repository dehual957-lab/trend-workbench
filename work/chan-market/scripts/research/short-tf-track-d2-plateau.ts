/**
 * Track D2 (Coordinator — Gemini 4 Neon):
 * Parameter Plateau, Exit Mechanism Ablation & 30m/1h Time-Stop Exploration
 * for Post-Impulse Repricing Drift on DEV_SYMBOLS (BTCUSDT, ETHUSDT, SOLUSDT) ONLY.
 *
 * Usage:
 *   node --experimental-strip-types work/chan-market/scripts/research/short-tf-track-d2-plateau.ts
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
  type ShortTfInterval,
  type ShortTfTrade,
} from './short-tf-engine.ts';

interface SymBundle {
  symbol: string;
  candles: RichCandle[];
  funding: FundingSample[];
  atr: Float64Array;
}

async function loadBundle(interval: ShortTfInterval): Promise<SymBundle[]> {
  const out: SymBundle[] = [];
  for (const symbol of DEV_SYMBOLS) {
    const { candles, funding } = await loadShortTfCandles(symbol, interval);
    out.push({ symbol, candles, funding, atr: computeAtr(candles, 14) });
  }
  return out;
}

function evalImpulse(
  bundle: SymBundle[],
  interval: ShortTfInterval,
  opts: {
    id: string;
    bodyAtrMin: number;
    slAtr: number;
    maxHoldBars: number;
    execMode?: 'TAKER' | 'MAKER_LIMIT';
    makerPullAtr?: number;
    limitTtlBars?: number;
    tpAtr?: number;
    beTriggerR?: number;
    useRangeNotBody?: boolean;
  },
) {
  const firstTime = bundle[0].candles[0].time;
  const lastTime = bundle[0].candles[bundle[0].candles.length - 1].time;
  const calDays = (lastTime - firstTime) / 86400;

  const makeStrategy = (d: SymBundle) => ({
    name: opts.id,
    cooldownAfterStopBars: 2,
    entryPenetrationBps: 2,
    tpPenetrationBps: 1,
    onBarFlat: (i: number) => {
      if (i < 60) return null;
      const c = d.candles[i];
      const a = d.atr[i];
      if (a <= 1e-12) return null;
      const body = c.close - c.open;
      const mag = opts.useRangeNotBody ? (c.high - c.low) / a : Math.abs(body) / a;
      if (mag < opts.bodyAtrMin || Math.abs(body) <= 1e-12) return null;
      const side: 'long' | 'short' = body > 0 ? 'long' : 'short';
      const mode = opts.execMode ?? 'TAKER';
      const ref =
        mode === 'MAKER_LIMIT'
          ? side === 'long'
            ? c.close - (opts.makerPullAtr ?? 0.25) * a
            : c.close + (opts.makerPullAtr ?? 0.25) * a
          : c.close;
      return {
        side,
        execMode: mode,
        limitPrice: mode === 'MAKER_LIMIT' ? ref : undefined,
        limitTtlBars: opts.limitTtlBars ?? 2,
        stopLoss: side === 'long' ? ref - opts.slAtr * a : ref + opts.slAtr * a,
        tp2: opts.tpAtr !== undefined ? (side === 'long' ? ref + opts.tpAtr * a : ref - opts.tpAtr * a) : undefined,
        maxHoldBars: opts.maxHoldBars,
      };
    },
    onBarPosition: opts.beTriggerR
      ? (_i: number, pos: { side: 'long' | 'short'; entryPrice: number; initialRisk: number; bestUnrealizedR: number }) => {
          if (pos.bestUnrealizedR >= opts.beTriggerR!) {
            const be = pos.side === 'long' ? pos.entryPrice + 0.05 * pos.initialRisk : pos.entryPrice - 0.05 * pos.initialRisk;
            return { newStop: be };
          }
          return null;
        }
      : undefined,
  });

  const allTrades: ShortTfTrade[] = [];
  let totalPosted = 0;
  let posSyms = 0;
  const symMeans: Record<string, number> = {};
  for (const d of bundle) {
    const res = simulateShortTf({
      symbol: d.symbol,
      interval,
      candles: d.candles,
      funding: d.funding,
      startIdx: 60,
      endIdx: d.candles.length,
      strategy: makeStrategy(d),
    });
    allTrades.push(...res.trades);
    totalPosted += res.signalsPosted;
    const ss = summarizeShortTf(res.trades, calDays, res.signalsPosted);
    symMeans[d.symbol] = +ss.netMeanMain.toFixed(3);
    if (ss.netMeanMain > 0) posSyms++;
  }
  const full = summarizeShortTf(allTrades, calDays, totalPosted);

  const wf = buildShortTfWfWindows(bundle[0].candles, interval);
  const oosTrades: ShortTfTrade[] = [];
  let oosPosted = 0;
  let posWins = 0;
  let oosDays = 0;
  for (const w of wf) {
    const wt: ShortTfTrade[] = [];
    let wp = 0;
    oosDays += w.days;
    for (const d of bundle) {
      const res = simulateShortTf({
        symbol: d.symbol,
        interval,
        candles: d.candles,
        funding: d.funding,
        startIdx: w.startIdx,
        endIdx: w.endIdx,
        strategy: makeStrategy(d),
      });
      wt.push(...res.trades);
      wp += res.signalsPosted;
    }
    oosTrades.push(...wt);
    oosPosted += wp;
    if (summarizeShortTf(wt, w.days, wp).netTotalMain > 0) posWins++;
  }
  const oos = summarizeShortTf(oosTrades, Math.max(1, oosDays), oosPosted);

  // Natural year breakdown on 1h
  const yrTotals: Record<string, number> = {};
  for (const t of allTrades) {
    const y = new Date(t.entryTime * 1000).getUTCFullYear().toString();
    yrTotals[y] = (yrTotals[y] ?? 0) + t.netPctMain;
  }

  return {
    id: opts.id,
    tf: interval,
    n: full.trades,
    wk: +full.tradesPerWeek.toFixed(1),
    medH: +full.medianHoldHours.toFixed(1),
    fill: +(full.fillRate * 100).toFixed(0),
    wr: +full.winRate.toFixed(1),
    mean: +full.netMeanMain.toFixed(3),
    tot: +full.netTotalMain.toFixed(1),
    pf: +full.pfMain.toFixed(2),
    sh: +full.sharpeMain.toFixed(2),
    mdd: +full.maxDdMain.toFixed(1),
    ex5: +full.exTop5MeanMain.toFixed(3),
    str: +full.netMeanStress.toFixed(3),
    lng: +full.longMeanMain.toFixed(3),
    sht: +full.shortMeanMain.toFixed(3),
    posSym: `${posSyms}/3`,
    oosMean: +oos.netMeanMain.toFixed(3),
    oosPf: +oos.pfMain.toFixed(2),
    oosWin: `${posWins}/${wf.length}`,
    y25: +(yrTotals['2025'] ?? 0).toFixed(1),
    y26: +(yrTotals['2026'] ?? 0).toFixed(1),
  };
}

async function main() {
  const b1h = await loadBundle('1h');
  const b30m = await loadBundle('30m');
  const b15m = await loadBundle('15m');

  const rows = [
    // 1h bodyAtrMin x maxHoldBars plateau
    evalImpulse(b1h, '1h', { id: '1H_B1.8_SL2.0_H12', bodyAtrMin: 1.8, slAtr: 2.0, maxHoldBars: 12 }),
    evalImpulse(b1h, '1h', { id: '1H_B1.8_SL2.0_H16', bodyAtrMin: 1.8, slAtr: 2.0, maxHoldBars: 16 }),
    evalImpulse(b1h, '1h', { id: '1H_B2.0_SL2.0_H12', bodyAtrMin: 2.0, slAtr: 2.0, maxHoldBars: 12 }),
    evalImpulse(b1h, '1h', { id: '1H_B2.0_SL2.0_H16', bodyAtrMin: 2.0, slAtr: 2.0, maxHoldBars: 16 }),
    evalImpulse(b1h, '1h', { id: '1H_B2.0_SL2.0_H24', bodyAtrMin: 2.0, slAtr: 2.0, maxHoldBars: 24 }),
    evalImpulse(b1h, '1h', { id: '1H_B2.2_SL2.0_H12', bodyAtrMin: 2.2, slAtr: 2.0, maxHoldBars: 12 }),
    evalImpulse(b1h, '1h', { id: '1H_B2.2_SL2.0_H16', bodyAtrMin: 2.2, slAtr: 2.0, maxHoldBars: 16 }),
    evalImpulse(b1h, '1h', { id: '1H_B2.2_SL2.5_H16', bodyAtrMin: 2.2, slAtr: 2.5, maxHoldBars: 16 }),
    evalImpulse(b1h, '1h', { id: '1H_B2.2_SL2.0_H24', bodyAtrMin: 2.2, slAtr: 2.0, maxHoldBars: 24 }),
    evalImpulse(b1h, '1h', { id: '1H_B2.5_SL2.0_H16', bodyAtrMin: 2.5, slAtr: 2.0, maxHoldBars: 16 }),
    evalImpulse(b1h, '1h', { id: '1H_B2.5_SL2.5_H24', bodyAtrMin: 2.5, slAtr: 2.5, maxHoldBars: 24 }),
    // Maker pullback + pure time stop
    evalImpulse(b1h, '1h', { id: '1H_B2.2_MAKER025_H16', bodyAtrMin: 2.2, slAtr: 2.0, maxHoldBars: 16, execMode: 'MAKER_LIMIT', makerPullAtr: 0.25 }),
    evalImpulse(b1h, '1h', { id: '1H_B2.0_MAKER030_H16', bodyAtrMin: 2.0, slAtr: 2.0, maxHoldBars: 16, execMode: 'MAKER_LIMIT', makerPullAtr: 0.30 }),
    evalImpulse(b1h, '1h', { id: '1H_B2.2_SL2.0_BE1.5_H16', bodyAtrMin: 2.2, slAtr: 2.0, maxHoldBars: 16, beTriggerR: 1.5 }),
    // 30m pure time-stop (2y)
    evalImpulse(b30m, '30m', { id: '30M_B2.2_SL2.0_H12(6h)', bodyAtrMin: 2.2, slAtr: 2.0, maxHoldBars: 12 }),
    evalImpulse(b30m, '30m', { id: '30M_B2.2_SL2.0_H24(12h)', bodyAtrMin: 2.2, slAtr: 2.0, maxHoldBars: 24 }),
    evalImpulse(b30m, '30m', { id: '30M_B2.5_SL2.5_H24(12h)', bodyAtrMin: 2.5, slAtr: 2.5, maxHoldBars: 24 }),
    evalImpulse(b30m, '30m', { id: '30M_B2.2_MAKER025_H24', bodyAtrMin: 2.2, slAtr: 2.0, maxHoldBars: 24, execMode: 'MAKER_LIMIT', makerPullAtr: 0.25 }),
    // 15m pure time-stop (2y)
    evalImpulse(b15m, '15m', { id: '15M_B2.5_SL2.5_H16(4h)', bodyAtrMin: 2.5, slAtr: 2.5, maxHoldBars: 16 }),
    evalImpulse(b15m, '15m', { id: '15M_B2.5_MAKER025_H16', bodyAtrMin: 2.5, slAtr: 2.5, maxHoldBars: 16, execMode: 'MAKER_LIMIT', makerPullAtr: 0.25 }),
    evalImpulse(b15m, '15m', { id: '15M_B2.5_MAKER025_H32(8h)', bodyAtrMin: 2.5, slAtr: 2.5, maxHoldBars: 32, execMode: 'MAKER_LIMIT', makerPullAtr: 0.25 }),
  ];

  console.log('\n=== TRACK D2: POST-IMPULSE TIME-STOP PARAMETER PLATEAU (DEV BTC+ETH+SOL) ===');
  console.table(rows);
  await writeFile(join(RESEARCH_RESULTS_DIR, 'short-tf-track-d2-plateau.json'), JSON.stringify({ rows }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
