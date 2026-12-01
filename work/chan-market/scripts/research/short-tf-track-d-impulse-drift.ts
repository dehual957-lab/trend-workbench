/**
 * Track D (Coordinator — Gemini 4 Neon):
 * Fast Post-Impulse Momentum Drift & Micro-Thrust Strategies (1h 5y & 30m 2y)
 * Motivated directly by Track 0 Microstructure Scan (+58 bps symmetric 16h post-shock drift).
 *
 * STRICT DEV ISOLATION: Only uses DEV_SYMBOLS (BTCUSDT, ETHUSDT, SOLUSDT).
 * Never touches BLIND_SYMBOLS (BNB, DOGE, XRP, AVAX).
 *
 * Usage:
 *   node --experimental-strip-types work/chan-market/scripts/research/short-tf-track-d-impulse-drift.ts
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RESEARCH_RESULTS_DIR, type RichCandle, type FundingSample } from './common.ts';
import {
  DEV_SYMBOLS,
  buildCausalHtfMap,
  buildShortTfWfWindows,
  computeAtr,
  computeEma,
  loadShortTfCandles,
  simulateShortTf,
  summarizeShortTf,
  type ShortTfEntrySignal,
  type ShortTfInterval,
  type ShortTfPositionState,
  type ShortTfStrategyHooks,
  type ShortTfSummary,
  type ShortTfTrade,
} from './short-tf-engine.ts';

interface SymData {
  symbol: string;
  candles: RichCandle[];
  funding: FundingSample[];
  atr: Float64Array;
  ema20: Float64Array;
  ema50: Float64Array;
  volMa20: Float64Array;
  htfCandles: RichCandle[];
  htfEma20: Float64Array;
  htfEma50: Float64Array;
  htfMap: Int32Array;
}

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

async function loadDevBundle(interval: ShortTfInterval, htfInterval: ShortTfInterval): Promise<SymData[]> {
  const list: SymData[] = [];
  for (const symbol of DEV_SYMBOLS) {
    const { candles, funding } = await loadShortTfCandles(symbol, interval);
    const { candles: htfCandles } = await loadShortTfCandles(symbol, htfInterval);
    const closes = candles.map((c) => c.close);
    const htfCloses = htfCandles.map((c) => c.close);
    list.push({
      symbol,
      candles,
      funding,
      atr: computeAtr(candles, 14),
      ema20: computeEma(closes, 20),
      ema50: computeEma(closes, 50),
      volMa20: buildVolMa(candles, 20),
      htfCandles,
      htfEma20: computeEma(htfCloses, 20),
      htfEma50: computeEma(htfCloses, 50),
      htfMap: buildCausalHtfMap(candles, interval, htfCandles, htfInterval),
    });
  }
  return list;
}

interface VariantDef {
  id: string;
  interval: ShortTfInterval;
  desc: string;
  makeHooks: (d: SymData) => ShortTfStrategyHooks;
}

function makeImpulseVariant(opts: {
  id: string;
  interval: ShortTfInterval;
  desc: string;
  bodyAtrMin: number;
  clvMin?: number;          // Close location value: long (close-low)/rng >= clvMin
  volRatioMin?: number;
  tbsMin?: number;          // Long tbs >= tbsMin; Short tbs <= 1-tbsMin
  requireHtfEma?: boolean;
  requireBreakoutN?: number;
  execMode: 'TAKER' | 'MAKER_LIMIT';
  makerPullbackAtr?: number; // limit = close - makerPullbackAtr * atr
  slAtr: number;
  tpAtr?: number;
  trailAtr?: number;
  maxHoldBars: number;
  shortOnly?: boolean;
}): VariantDef {
  return {
    id: opts.id,
    interval: opts.interval,
    desc: opts.desc,
    makeHooks: (d) => {
      const { candles, atr, volMa20, htfEma20, htfEma50, htfMap } = d;
      return {
        name: opts.id,
        cooldownAfterStopBars: 2,
        entryPenetrationBps: 2,
        tpPenetrationBps: 1,
        onBarFlat: (i): ShortTfEntrySignal | null => {
          if (i < 60) return null;
          const c = candles[i];
          const a = atr[i];
          if (a <= 1e-12) return null;
          const body = c.close - c.open;
          const absBodyAtr = Math.abs(body) / a;
          if (absBodyAtr < opts.bodyAtrMin) return null;

          const side: 'long' | 'short' = body > 0 ? 'long' : 'short';
          if (opts.shortOnly && side === 'long') return null;

          const rng = c.high - c.low;
          if (opts.clvMin !== undefined && rng > 1e-12) {
            const clv = side === 'long' ? (c.close - c.low) / rng : (c.high - c.close) / rng;
            if (clv < opts.clvMin) return null;
          }

          if (opts.volRatioMin !== undefined) {
            const vr = volMa20[i] > 0 ? c.quoteVolume / volMa20[i] : 0;
            if (vr < opts.volRatioMin) return null;
          }

          if (opts.tbsMin !== undefined) {
            const tbs = c.quoteVolume > 0 ? c.takerBuyQuoteVolume / c.quoteVolume : 0.5;
            if (side === 'long' && tbs < opts.tbsMin) return null;
            if (side === 'short' && tbs > 1 - opts.tbsMin) return null;
          }

          if (opts.requireHtfEma) {
            const h = htfMap[i];
            if (h < 50) return null;
            const htfUp = htfEma20[h] > htfEma50[h];
            if (side === 'long' && !htfUp) return null;
            if (side === 'short' && htfUp) return null;
          }

          if (opts.requireBreakoutN) {
            const lb = opts.requireBreakoutN;
            let hi = -Infinity;
            let lo = Infinity;
            for (let k = i - lb; k < i; k++) {
              if (candles[k].high > hi) hi = candles[k].high;
              if (candles[k].low < lo) lo = candles[k].low;
            }
            if (side === 'long' && c.close <= hi) return null;
            if (side === 'short' && c.close >= lo) return null;
          }

          const refEntry =
            opts.execMode === 'MAKER_LIMIT'
              ? side === 'long'
                ? c.close - (opts.makerPullbackAtr ?? 0.35) * a
                : c.close + (opts.makerPullbackAtr ?? 0.35) * a
              : c.close;

          const stopLoss = side === 'long' ? refEntry - opts.slAtr * a : refEntry + opts.slAtr * a;
          const tp2 =
            opts.tpAtr !== undefined
              ? side === 'long'
                ? refEntry + opts.tpAtr * a
                : refEntry - opts.tpAtr * a
              : undefined;

          return {
            side,
            execMode: opts.execMode,
            limitPrice: opts.execMode === 'MAKER_LIMIT' ? refEntry : undefined,
            limitTtlBars: 2,
            stopLoss,
            tp2,
            maxHoldBars: opts.maxHoldBars,
          };
        },
        onBarPosition: (i, pos: ShortTfPositionState) => {
          if (opts.trailAtr === undefined) return null;
          const a = atr[i];
          if (a <= 1e-12) return null;
          const newStop =
            pos.side === 'long'
              ? pos.highestHigh - opts.trailAtr * a
              : pos.lowestLow + opts.trailAtr * a;
          return { newStop };
        },
      };
    },
  };
}

function makeThrust3BarVariant(opts: {
  id: string;
  interval: ShortTfInterval;
  desc: string;
  sumAtrMin: number;
  requireHtfEma: boolean;
  slAtr: number;
  trailAtr: number;
  maxHoldBars: number;
}): VariantDef {
  return {
    id: opts.id,
    interval: opts.interval,
    desc: opts.desc,
    makeHooks: (d) => {
      const { candles, atr, htfEma20, htfEma50, htfMap } = d;
      return {
        name: opts.id,
        cooldownAfterStopBars: 2,
        onBarFlat: (i) => {
          if (i < 60) return null;
          const c = candles[i];
          const c1 = candles[i - 1];
          const c2 = candles[i - 2];
          const a = atr[i];
          if (a <= 1e-12) return null;
          const allUp = c.close > c.open && c1.close > c1.open && c2.close > c2.open;
          const allDn = c.close < c.open && c1.close < c1.open && c2.close < c2.open;
          if (!allUp && !allDn) return null;
          const moveAtr = Math.abs(c.close - c2.open) / a;
          if (moveAtr < opts.sumAtrMin) return null;
          const side: 'long' | 'short' = allUp ? 'long' : 'short';

          if (opts.requireHtfEma) {
            const h = htfMap[i];
            if (h < 50) return null;
            const htfUp = htfEma20[h] > htfEma50[h];
            if (side === 'long' && !htfUp) return null;
            if (side === 'short' && htfUp) return null;
          }

          return {
            side,
            execMode: 'TAKER',
            stopLoss: side === 'long' ? c.close - opts.slAtr * a : c.close + opts.slAtr * a,
            maxHoldBars: opts.maxHoldBars,
          };
        },
        onBarPosition: (i, pos) => {
          const a = atr[i];
          if (a <= 1e-12) return null;
          return {
            newStop: pos.side === 'long' ? pos.highestHigh - opts.trailAtr * a : pos.lowestLow + opts.trailAtr * a,
          };
        },
      };
    },
  };
}

async function main() {
  await mkdir(RESEARCH_RESULTS_DIR, { recursive: true });
  const data1h = await loadDevBundle('1h', '4h');
  const data30m = await loadDevBundle('30m', '4h');

  const variants: VariantDef[] = [
    // 1h Post-Impulse Drift family (5y data)
    makeImpulseVariant({
      id: 'D1a_1H_IMPULSE20_TIME16',
      interval: '1h',
      desc: '1h |body|>=2.0ATR, Taker, SL 2.0ATR, TimeStop 16h',
      bodyAtrMin: 2.0,
      execMode: 'TAKER',
      slAtr: 2.0,
      maxHoldBars: 16,
    }),
    makeImpulseVariant({
      id: 'D1b_1H_IMPULSE22_TIME16',
      interval: '1h',
      desc: '1h |body|>=2.2ATR, Taker, SL 2.0ATR, TimeStop 16h',
      bodyAtrMin: 2.2,
      execMode: 'TAKER',
      slAtr: 2.0,
      maxHoldBars: 16,
    }),
    makeImpulseVariant({
      id: 'D1c_1H_IMPULSE20_TRAIL18_T24',
      interval: '1h',
      desc: '1h |body|>=2.0ATR, Taker, SL 1.8ATR, Trail 1.8ATR, Max 24h',
      bodyAtrMin: 2.0,
      execMode: 'TAKER',
      slAtr: 1.8,
      trailAtr: 1.8,
      maxHoldBars: 24,
    }),
    makeImpulseVariant({
      id: 'D2a_1H_IMP20_CLV70_VOL15',
      interval: '1h',
      desc: '1h |body|>=2.0ATR + CLV>=0.70 + Vol>=1.5x, Trail 2.0ATR, Max 24h',
      bodyAtrMin: 2.0,
      clvMin: 0.7,
      volRatioMin: 1.5,
      execMode: 'TAKER',
      slAtr: 1.8,
      trailAtr: 2.0,
      maxHoldBars: 24,
    }),
    makeImpulseVariant({
      id: 'D2b_1H_IMP18_CLV70_BO12',
      interval: '1h',
      desc: '1h |body|>=1.8ATR + CLV>=0.70 + 12h Breakout, Trail 2.0ATR, Max 24h',
      bodyAtrMin: 1.8,
      clvMin: 0.7,
      requireBreakoutN: 12,
      execMode: 'TAKER',
      slAtr: 1.8,
      trailAtr: 2.0,
      maxHoldBars: 24,
    }),
    makeImpulseVariant({
      id: 'D2c_1H_IMP18_CLV70_BO12_HTF',
      interval: '1h',
      desc: '1h |body|>=1.8ATR + CLV>=0.70 + 12h BO + 4h EMA, Trail 2.0ATR, Max 24h',
      bodyAtrMin: 1.8,
      clvMin: 0.7,
      requireBreakoutN: 12,
      requireHtfEma: true,
      execMode: 'TAKER',
      slAtr: 1.8,
      trailAtr: 2.0,
      maxHoldBars: 24,
    }),
    makeImpulseVariant({
      id: 'D2d_1H_IMP18_CLV70_BO12_TBS55',
      interval: '1h',
      desc: '1h |body|>=1.8ATR + CLV>=0.70 + 12h BO + TBS>=0.55, Trail 2.0ATR, Max 24h',
      bodyAtrMin: 1.8,
      clvMin: 0.7,
      requireBreakoutN: 12,
      tbsMin: 0.55,
      execMode: 'TAKER',
      slAtr: 1.8,
      trailAtr: 2.0,
      maxHoldBars: 24,
    }),
    makeImpulseVariant({
      id: 'D3a_1H_IMP18_MAKER_PULL035',
      interval: '1h',
      desc: '1h |body|>=1.8ATR + CLV>=0.70 + 12h BO, Maker pullback 0.35ATR, TP 2.8ATR, SL 1.6ATR',
      bodyAtrMin: 1.8,
      clvMin: 0.7,
      requireBreakoutN: 12,
      execMode: 'MAKER_LIMIT',
      makerPullbackAtr: 0.35,
      slAtr: 1.6,
      tpAtr: 2.8,
      maxHoldBars: 20,
    }),
    makeImpulseVariant({
      id: 'D3b_1H_IMP20_MAKER_TRAIL',
      interval: '1h',
      desc: '1h |body|>=2.0ATR, Maker pullback 0.30ATR, SL 1.8ATR, Trail 2.0ATR, Max 24h',
      bodyAtrMin: 2.0,
      execMode: 'MAKER_LIMIT',
      makerPullbackAtr: 0.3,
      slAtr: 1.8,
      trailAtr: 2.0,
      maxHoldBars: 24,
    }),
    // 1h 3-Bar Thrust family
    makeThrust3BarVariant({
      id: 'D4a_1H_THRUST3_25ATR',
      interval: '1h',
      desc: '1h 3-bar thrust >=2.5ATR, SL 1.8ATR, Trail 2.0ATR, Max 24h',
      sumAtrMin: 2.5,
      requireHtfEma: false,
      slAtr: 1.8,
      trailAtr: 2.0,
      maxHoldBars: 24,
    }),
    makeThrust3BarVariant({
      id: 'D4b_1H_THRUST3_25ATR_HTF',
      interval: '1h',
      desc: '1h 3-bar thrust >=2.5ATR + 4h EMA aligned, SL 1.8ATR, Trail 2.0ATR, Max 24h',
      sumAtrMin: 2.5,
      requireHtfEma: true,
      slAtr: 1.8,
      trailAtr: 2.0,
      maxHoldBars: 24,
    }),
    // 30m Fast Impulse Drift family (2y data)
    makeImpulseVariant({
      id: 'D5a_30M_IMP20_CLV70_BO16',
      interval: '30m',
      desc: '30m |body|>=2.0ATR + CLV>=0.70 + 8h(16b) BO, Trail 2.0ATR, Max 20b(10h)',
      bodyAtrMin: 2.0,
      clvMin: 0.7,
      requireBreakoutN: 16,
      execMode: 'TAKER',
      slAtr: 1.8,
      trailAtr: 2.0,
      maxHoldBars: 20,
    }),
    makeImpulseVariant({
      id: 'D5b_30M_IMP20_CLV70_BO16_HTF',
      interval: '30m',
      desc: '30m |body|>=2.0ATR + CLV>=0.70 + 16b BO + 4h EMA, Trail 2.0ATR, Max 24b(12h)',
      bodyAtrMin: 2.0,
      clvMin: 0.7,
      requireBreakoutN: 16,
      requireHtfEma: true,
      execMode: 'TAKER',
      slAtr: 1.8,
      trailAtr: 2.0,
      maxHoldBars: 24,
    }),
    makeImpulseVariant({
      id: 'D5c_30M_IMP18_MAKER_PULL030',
      interval: '30m',
      desc: '30m |body|>=1.8ATR + CLV>=0.70 + 16b BO, Maker pullback 0.30ATR, TP 2.8ATR, SL 1.6ATR, Max 20b',
      bodyAtrMin: 1.8,
      clvMin: 0.7,
      requireBreakoutN: 16,
      execMode: 'MAKER_LIMIT',
      makerPullbackAtr: 0.3,
      slAtr: 1.6,
      tpAtr: 2.8,
      maxHoldBars: 20,
    }),
  ];

  const rows: Array<Record<string, unknown>> = [];

  for (const v of variants) {
    const bundle = v.interval === '1h' ? data1h : data30m;
    const allTrades: ShortTfTrade[] = [];
    let totalPosted = 0;
    let posSyms = 0;
    const symMeans: Record<string, number> = {};

    const firstTime = bundle[0].candles[0].time;
    const lastTime = bundle[0].candles[bundle[0].candles.length - 1].time;
    const calDays = (lastTime - firstTime) / 86400;

    // Full sample
    for (const d of bundle) {
      const res = simulateShortTf({
        symbol: d.symbol,
        interval: v.interval,
        candles: d.candles,
        funding: d.funding,
        startIdx: 60,
        endIdx: d.candles.length,
        strategy: v.makeHooks(d),
      });
      allTrades.push(...res.trades);
      totalPosted += res.signalsPosted;
      const ss = summarizeShortTf(res.trades, calDays, res.signalsPosted);
      symMeans[d.symbol] = +ss.netMeanMain.toFixed(3);
      if (ss.netMeanMain > 0) posSyms++;
    }

    const fullSum: ShortTfSummary = summarizeShortTf(allTrades, calDays, totalPosted);

    // Rolling Walk-Forward OOS
    const wfWindows = buildShortTfWfWindows(bundle[0].candles, v.interval);
    const oosTrades: ShortTfTrade[] = [];
    let oosPosted = 0;
    let posWins = 0;
    let oosCalDays = 0;
    for (const w of wfWindows) {
      const wTrades: ShortTfTrade[] = [];
      let wPosted = 0;
      oosCalDays += w.days;
      for (const d of bundle) {
        const res = simulateShortTf({
          symbol: d.symbol,
          interval: v.interval,
          candles: d.candles,
          funding: d.funding,
          startIdx: w.startIdx,
          endIdx: w.endIdx,
          strategy: v.makeHooks(d),
        });
        wTrades.push(...res.trades);
        wPosted += res.signalsPosted;
      }
      oosTrades.push(...wTrades);
      oosPosted += wPosted;
      const ws = summarizeShortTf(wTrades, w.days, wPosted);
      if (ws.netTotalMain > 0) posWins++;
    }
    const oosSum = summarizeShortTf(oosTrades, Math.max(1, oosCalDays), oosPosted);

    rows.push({
      id: v.id,
      tf: v.interval,
      n: fullSum.trades,
      wk: +fullSum.tradesPerWeek.toFixed(1),
      medH: +fullSum.medianHoldHours.toFixed(1),
      fill: +(fullSum.fillRate * 100).toFixed(0),
      wr: +fullSum.winRate.toFixed(1),
      meanMain: +fullSum.netMeanMain.toFixed(3),
      totMain: +fullSum.netTotalMain.toFixed(1),
      pf: +fullSum.pfMain.toFixed(2),
      sh: +fullSum.sharpeMain.toFixed(2),
      mdd: +fullSum.maxDdMain.toFixed(1),
      ex5: +fullSum.exTop5MeanMain.toFixed(3),
      meanStr: +fullSum.netMeanStress.toFixed(3),
      posSym: `${posSyms}/3`,
      oosN: oosSum.trades,
      oosMean: +oosSum.netMeanMain.toFixed(3),
      oosTot: +oosSum.netTotalMain.toFixed(1),
      oosPf: +oosSum.pfMain.toFixed(2),
      oosWin: `${posWins}/${wfWindows.length}`,
      btc: symMeans.BTCUSDT,
      eth: symMeans.ETHUSDT,
      sol: symMeans.SOLUSDT,
    });
  }

  console.log('\n=== TRACK D: FAST POST-IMPULSE MOMENTUM DRIFT (DEV BTC+ETH+SOL) ===');
  console.table(rows);
  await writeFile(
    join(RESEARCH_RESULTS_DIR, 'short-tf-track-d-impulse-drift.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), rows }, null, 2),
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
