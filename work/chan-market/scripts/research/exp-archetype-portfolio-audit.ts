/**
 * Phase 2 Deep Audit:
 *  1. P1_4H_PULLBACK parameter plateau audit (anti-overfitting verification on BLIND2_17)
 *  2. 4-Engine Cross-Strategy Daily Correlation Matrix (C1_4H_N45, P1_4H_PULLBACK, C4_MTF_1H, F1_1H_IMPULSE)
 *  3. Archetype-Routed vs Naive One-Size-Fits-All A/B Portfolio Lift on $221 & $1000
 *     (including PURE BLIND2_17 OOS portfolio test + 12bps stress + equity curves for dashboard)
 *
 * Offline research only.
 * Usage:
 *   node --experimental-strip-types work/chan-market/scripts/research/exp-archetype-portfolio-audit.ts
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  RESEARCH_CACHE_DIR,
  RESEARCH_RESULTS_DIR,
  computeIndicatorSeries,
  loadFunding,
  loadKlines,
  summarizeTrades,
  type FundingSample,
  type RichCandle,
  type TradeRecord,
} from './common.ts';
import {
  simulateStrategy,
  type EntrySignal,
  type ExitUpdate,
  type PositionState,
  type StrategyHooks,
} from './backtest-core.ts';
import type { BarChanFeature, FeatureDataset } from './feature-types.ts';
import type { CoinArchetype, UniverseCoinProfile } from './profile-universe.ts';

const SECONDS_1H = 3600;
const SECONDS_4H = 14_400;
type TradeSide = 'long' | 'short';
type CoreEngineId = 'C1_4H_N45' | 'P1_4H_PULLBACK' | 'C4_MTF_1H' | 'F1_1H_IMPULSE';

interface LoadedCoin {
  profile: UniverseCoinProfile;
  candles4h: readonly RichCandle[];
  features4h: readonly (BarChanFeature | null)[];
  featureStart4h: number;
  candles1h: readonly RichCandle[];
  features1h: readonly (BarChanFeature | null)[];
  featureStart1h: number;
  atr1h: readonly (number | null)[];
  funding: readonly FundingSample[];
  causal4hIdxFor1h: Int32Array;
}

function oppositeSide(side: TradeSide): TradeSide {
  return side === 'long' ? 'short' : 'long';
}

function alignFeatureDataset(
  candles: readonly RichCandle[],
  ds: FeatureDataset,
): { aligned: (BarChanFeature | null)[]; startIdx: number } {
  const aligned: (BarChanFeature | null)[] = new Array(candles.length).fill(null);
  let startIdx = candles.length;
  for (const f of ds.features) {
    const idx = f.idx;
    if (idx >= 0 && idx < candles.length && candles[idx].time === f.time) {
      aligned[idx] = f;
      if (idx < startIdx) startIdx = idx;
    }
  }
  return { aligned, startIdx };
}

function buildCausal4hIdxFor1h(candles1h: readonly RichCandle[], candles4h: readonly RichCandle[]): Int32Array {
  const map = new Int32Array(candles1h.length).fill(-1);
  let j = -1;
  for (let i = 0; i < candles1h.length; i++) {
    const tClose1h = candles1h[i].time + SECONDS_1H;
    while (j + 1 < candles4h.length && candles4h[j + 1].time + SECONDS_4H <= tClose1h) j++;
    map[i] = j;
  }
  return map;
}

function getTrailingFundingBps(funding: readonly FundingSample[], asOfSec: number, count: number) {
  if (funding.length === 0) return { latestBps: 0, meanBps: 0 };
  let lo = 0;
  let hi = funding.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (funding[mid].time <= asOfSec) {
      idx = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (idx < 0) return { latestBps: 0, meanBps: 0 };
  const start = Math.max(0, idx - count + 1);
  let sum = 0;
  for (let k = start; k <= idx; k++) sum += funding[k].bps;
  return { latestBps: funding[idx].bps, meanBps: sum / (idx - start + 1) };
}

function priorExtreme(candles: readonly RichCandle[], barIdx: number, lookback: number, kind: 'high' | 'low'): number | null {
  if (barIdx < lookback) return null;
  let best = kind === 'high' ? -Infinity : Infinity;
  for (let k = barIdx - lookback; k < barIdx; k++) {
    const v = kind === 'high' ? candles[k].high : candles[k].low;
    if (kind === 'high' ? v > best : v < best) best = v;
  }
  return Number.isFinite(best) ? best : null;
}

function trailStop(pos: PositionState, atr: number, multiple: number): number {
  return pos.side === 'long' ? pos.highestHigh - multiple * atr : pos.lowestLow + multiple * atr;
}

function mergeStop(side: TradeSide, stops: readonly (number | null | undefined)[]): number | null {
  const finite = stops.filter((x): x is number => x !== null && x !== undefined && Number.isFinite(x));
  if (finite.length === 0) return null;
  return side === 'long' ? Math.max(...finite) : Math.min(...finite);
}

function centerStop(f: BarChanFeature | null, pos: PositionState): number | null {
  if (
    !f || !f.atr14 || f.atr14 <= 0 ||
    f.stkCenterStatus !== 'active' ||
    f.stkCenterLow === null || f.stkCenterHigh === null ||
    f.stkCenterFormedAtGlobal === null ||
    f.stkCenterFormedAtGlobal <= pos.entryIdx
  ) return null;
  if (pos.side === 'long' && (f.priceVsStkCenter !== 'ABOVE' || f.close <= f.stkCenterLow)) return null;
  if (pos.side === 'short' && (f.priceVsStkCenter !== 'BELOW' || f.close >= f.stkCenterHigh)) return null;
  const cand = pos.side === 'long' ? f.stkCenterLow - 0.5 * f.atr14 : f.stkCenterHigh + 0.5 * f.atr14;
  return pos.side === 'long' ? (cand < f.close ? cand : null) : (cand > f.close ? cand : null);
}

function makeC1Hooks(coin: LoadedCoin): StrategyHooks {
  const { candles4h, features4h } = coin;
  return {
    name: 'C1_4H_N45',
    cooldownAfterStopBars: 2,
    onBarFlat: (i): EntrySignal | null => {
      const f = features4h[i];
      if (!f || !f.atr14 || f.atr14 <= 0) return null;
      const hi = priorExtreme(candles4h, i, 45, 'high');
      const lo = priorExtreme(candles4h, i, 45, 'low');
      if (hi === null || lo === null) return null;
      const side: TradeSide | null = candles4h[i].close > hi ? 'long' : candles4h[i].close < lo ? 'short' : null;
      if (!side || f.htfEmaDir !== side) return null;
      const want = side === 'long' ? 'ABOVE' : 'BELOW';
      if (f.priceVsStkCenter !== want && f.priceVsSegCenter !== want && f.outsideSide !== side) return null;
      return { side, stopLoss: side === 'long' ? f.close - 2.0 * f.atr14 : f.close + 2.0 * f.atr14, regime: f.regimeV2 };
    },
    onBarPosition: (i, pos): ExitUpdate | null => {
      const f = features4h[i];
      if (!f || !f.atr14 || f.atr14 <= 0) return null;
      const atr = f.atr14;
      const cStop = centerStop(f, pos);
      const oppDiv = f.stkDivSide === oppositeSide(pos.side);
      if (!pos.divergenceTrimDone && pos.bestUnrealizedR >= 3.0 && oppDiv) {
        pos.divergenceTrimDone = true;
        return {
          partialCloseNextOpenFraction: 0.5,
          partialReason: 'stroke_divergence_3r_trim',
          newStop: mergeStop(pos.side, [pos.currentStop, cStop, trailStop(pos, atr, 1.8)]) ?? undefined,
        };
      }
      if (pos.divergenceTrimDone) {
        return { newStop: mergeStop(pos.side, [pos.currentStop, cStop, trailStop(pos, atr, 1.8)]) ?? undefined };
      }
      const ch = pos.side === 'short' ? trailStop(pos, atr, 2.8) : null;
      const prot = mergeStop(pos.side, [pos.currentStop, cStop, ch]);
      if (pos.side === 'long') {
        const rev = priorExtreme(candles4h, i, 22, 'low');
        if (rev !== null && candles4h[i].close < rev) {
          return { exitNextOpen: true, exitReason: 'DONCHIAN_HALF', newStop: prot ?? undefined };
        }
      }
      return prot === null ? null : { newStop: prot };
    },
  };
}

function makeP1Hooks(
  coin: LoadedCoin,
  params = { zoneAbove: 0.6, zoneBelow: 0.8, takerMin: 0.54, slAtr: 1.8, trailAtr: 3.0 },
): StrategyHooks {
  const { candles4h, features4h } = coin;
  return {
    name: 'P1_4H_PULLBACK',
    cooldownAfterStopBars: 2,
    onBarFlat: (i): EntrySignal | null => {
      const f = features4h[i];
      if (!f || !f.atr14 || f.atr14 <= 0) return null;
      if (f.stkCenterLow === null || f.stkCenterHigh === null) return null;
      if (f.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
      if (f.htfEmaDir !== 'long' && f.htfEmaDir !== 'short') return null;
      const side: TradeSide = f.htfEmaDir;
      const bar = candles4h[i];
      const atr = f.atr14;

      if (side === 'long') {
        const zg = f.stkCenterHigh;
        const touched = bar.low <= zg + params.zoneAbove * atr && bar.low >= zg - params.zoneBelow * atr;
        const reclaimed = bar.close > zg && bar.close > bar.open && f.takerBuyShare >= params.takerMin;
        if (!(touched && reclaimed)) return null;
      } else {
        const zd = f.stkCenterLow;
        const touched = bar.high >= zd - params.zoneAbove * atr && bar.high <= zd + params.zoneBelow * atr;
        const reclaimed = bar.close < zd && bar.close < bar.open && f.takerBuyShare <= 1 - params.takerMin;
        if (!(touched && reclaimed)) return null;
      }
      return {
        side,
        stopLoss: side === 'long' ? f.close - params.slAtr * atr : f.close + params.slAtr * atr,
        regime: f.regimeV2,
      };
    },
    onBarPosition: (i, pos): ExitUpdate | null => {
      const f = features4h[i];
      if (!f || !f.atr14 || f.atr14 <= 0) return null;
      const stop = mergeStop(pos.side, [pos.currentStop, centerStop(f, pos), trailStop(pos, f.atr14, params.trailAtr)]);
      return stop === null ? null : { newStop: stop };
    },
  };
}

function makeC4Hooks(coin: LoadedCoin): StrategyHooks {
  const { candles1h, features1h, features4h, causal4hIdxFor1h, funding } = coin;
  const passes4hZone = (f4h: BarChanFeature, close1h: number, side: TradeSide): boolean => {
    if (!f4h.atr14 || f4h.atr14 <= 0 || f4h.stkCenterLow === null || f4h.stkCenterHigh === null) return false;
    const opp = oppositeSide(side);
    if (f4h.htfEmaDir !== side || f4h.regimeV2 === 'R5_CLIMAX_SHOCK') return false;
    if (f4h.shockRatio !== null && f4h.shockRatio >= 2.5) return false;
    const ok =
      (f4h.regimeV2 === 'R1_IMPULSE_TREND' && f4h.outsideSide === side) ||
      (f4h.regimeV2 === 'R4_STRUCTURAL_PULLBACK' && f4h.outsideSide === side) ||
      (f4h.stkLeaveSide === side && f4h.outsideSide !== opp);
    if (!ok) return false;
    const a4 = f4h.atr14;
    return side === 'long'
      ? close1h >= f4h.stkCenterHigh - 0.5 * a4 && close1h <= f4h.stkCenterHigh + 1.2 * a4
      : close1h <= f4h.stkCenterLow + 0.5 * a4 && close1h >= f4h.stkCenterLow - 1.2 * a4;
  };
  return {
    name: 'C4_MTF_1H',
    cooldownAfterStopBars: 3,
    onBarFlat: (i): EntrySignal | null => {
      const f1h = features1h[i];
      if (!f1h || !f1h.atr14 || f1h.atr14 <= 0 || f1h.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
      const idx4h = causal4hIdxFor1h[i];
      if (idx4h < 0) return null;
      const f4h = features4h[idx4h];
      if (!f4h || !f4h.atr14 || f4h.atr14 <= 0) return null;
      const bar1h = candles1h[i];
      let side: TradeSide | null = null;
      if (f1h.devStrokeDir === 'short' && f1h.devStrokeConfirmLag === 0 && f1h.takerBuyShare >= 0.54 && passes4hZone(f4h, bar1h.close, 'long')) {
        side = 'long';
      } else if (f1h.devStrokeDir === 'long' && f1h.devStrokeConfirmLag === 0 && f1h.takerBuyShare <= 0.46 && passes4hZone(f4h, bar1h.close, 'short')) {
        side = 'short';
      }
      if (!side) return null;
      const prev4h = idx4h > 0 ? features4h[idx4h - 1] : null;
      if (prev4h?.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
      const fund = getTrailingFundingBps(funding, bar1h.time + SECONDS_1H, 3);
      if (side === 'long' && (fund.meanBps >= 3.0 || fund.latestBps >= 3.0)) return null;
      if (side === 'short' && (fund.meanBps <= -2.0 || fund.latestBps <= -2.0)) return null;
      return {
        side,
        stopLoss: side === 'long' ? f1h.close - 1.8 * f1h.atr14 : f1h.close + 1.8 * f1h.atr14,
        regime: `${f4h.regimeV2}|${f1h.regimeV2}`,
        meta: { entryAtr4h: f4h.atr14 },
      };
    },
    onBarPosition: (barIdx, pos): ExitUpdate | null => {
      const idx4h = causal4hIdxFor1h[barIdx];
      const f4h = idx4h >= 0 ? features4h[idx4h] : null;
      const fallback = typeof pos.meta?.entryAtr4h === 'number' ? pos.meta.entryAtr4h : null;
      const atr4 = f4h?.atr14 && f4h.atr14 > 0 ? f4h.atr14 : fallback;
      return atr4 && atr4 > 0 ? { newStop: trailStop(pos, atr4, 3.0) } : null;
    },
  };
}

function makeF1Hooks(coin: LoadedCoin): StrategyHooks {
  const { candles1h, atr1h } = coin;
  return {
    name: 'F1_1H_IMPULSE',
    cooldownAfterStopBars: 2,
    onBarFlat: (i): EntrySignal | null => {
      if (i < 60) return null;
      const c = candles1h[i];
      const a = atr1h[i];
      if (!a || a <= 1e-12) return null;
      const body = c.close - c.open;
      if (Math.abs(body) / a < 2.2) return null;
      const side: TradeSide = body > 0 ? 'long' : 'short';
      return { side, stopLoss: side === 'long' ? c.close - 2.0 * a : c.close + 2.0 * a, maxHoldBars: 16 };
    },
  };
}

interface TaggedTrade extends TradeRecord {
  strategyId: CoreEngineId;
  archetype: CoinArchetype;
  minNotional: number;
  riskWeight: number;
  priority: number;
}

function simulatePortfolioWithCurve(
  candidates: readonly TaggedTrade[],
  cfg: {
    id: string;
    nameZh: string;
    initialEquity: number;
    maxConcurrent: number;
    maxSameDir: number;
    maxGrossExposureFrac: number;
    baseRiskPerTradePct: number;
    costMode: '8bps' | '12bps';
  },
  startSec: number,
  endSec: number,
) {
  const filtered = candidates
    .filter((t) => t.entryTime >= startSec && t.exitTime <= endSec)
    .sort((a, b) => a.entryTime - b.entryTime || b.priority - a.priority || a.symbol.localeCompare(b.symbol));

  interface OpenPos {
    symbol: string;
    strategyId: CoreEngineId;
    archetype: CoinArchetype;
    side: TradeSide;
    exitTime: number;
    notional: number;
    pnlUsd: number;
  }

  let equity = cfg.initialEquity;
  let peak = equity;
  let maxDdPct = 0;
  const open: OpenPos[] = [];
  let taken = 0;
  let wins = 0;
  let consec = 0;
  let maxConsec = 0;
  let skippedMin = 0;
  let skippedConc = 0;

  const dailyPnl = new Map<string, number>();
  const monthlyStart = new Map<string, number>();
  const monthlyEnd = new Map<string, number>();
  const yearStartEq = new Map<number, number>();
  const yearEndEq = new Map<number, number>();
  const byStrat = new Map<string, { trades: number; wins: number; pnlUsd: number }>();
  const byArch = new Map<string, { trades: number; wins: number; pnlUsd: number }>();

  const settleUpTo = (ts: number) => {
    const closing = open.filter((p) => p.exitTime <= ts).sort((a, b) => a.exitTime - b.exitTime);
    for (const p of closing) {
      open.splice(open.indexOf(p), 1);
      const iso = new Date(p.exitTime * 1000).toISOString();
      const ym = iso.slice(0, 7);
      const yr = Number(iso.slice(0, 4));
      if (!monthlyStart.has(ym)) monthlyStart.set(ym, equity);
      if (!yearStartEq.has(yr)) yearStartEq.set(yr, equity);
      const prevEq = equity;
      equity += p.pnlUsd;
      monthlyEnd.set(ym, equity);
      yearEndEq.set(yr, equity);
      if (equity > peak) peak = equity;
      const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
      if (dd > maxDdPct) maxDdPct = dd;
      const day = iso.slice(0, 10);
      dailyPnl.set(day, (dailyPnl.get(day) ?? 0) + (prevEq > 0 ? p.pnlUsd / prevEq : 0));
      if (p.pnlUsd > 0) {
        wins++;
        consec = 0;
      } else {
        consec++;
        if (consec > maxConsec) maxConsec = consec;
      }
      const st = byStrat.get(p.strategyId) ?? { trades: 0, wins: 0, pnlUsd: 0 };
      st.trades++;
      if (p.pnlUsd > 0) st.wins++;
      st.pnlUsd += p.pnlUsd;
      byStrat.set(p.strategyId, st);

      const ar = byArch.get(p.archetype) ?? { trades: 0, wins: 0, pnlUsd: 0 };
      ar.trades++;
      if (p.pnlUsd > 0) ar.wins++;
      ar.pnlUsd += p.pnlUsd;
      byArch.set(p.archetype, ar);
    }
  };

  for (const t of filtered) {
    settleUpTo(t.entryTime);
    if (equity <= 10) break;
    if (open.some((p) => p.symbol === t.symbol)) continue;
    if (open.length >= cfg.maxConcurrent) {
      skippedConc++;
      continue;
    }
    if (open.filter((p) => p.side === t.side).length >= cfg.maxSameDir) continue;
    const used = open.reduce((a, b) => a + b.notional, 0);
    const avail = equity * cfg.maxGrossExposureFrac - used;
    if (avail < t.minNotional) continue;

    const stopFrac = Math.max(0.005, t.riskPct / 100);
    let notional = (equity * ((cfg.baseRiskPerTradePct * t.riskWeight) / 100)) / stopFrac;
    const slotCap = equity * Math.min(0.65, cfg.maxGrossExposureFrac / Math.max(1, Math.min(cfg.maxConcurrent, 2)));
    notional = Math.min(notional, slotCap, avail);
    if (notional < t.minNotional) {
      const bumpedRiskPct = ((t.minNotional * stopFrac) / equity) * 100;
      if (t.minNotional <= avail && bumpedRiskPct <= cfg.baseRiskPerTradePct * 1.6) {
        notional = t.minNotional;
      } else {
        skippedMin++;
        continue;
      }
    }
    const netPct = cfg.costMode === '8bps' ? t.netPct8 : t.netPct12;
    open.push({
      symbol: t.symbol,
      strategyId: t.strategyId,
      archetype: t.archetype,
      side: t.side,
      exitTime: t.exitTime,
      notional,
      pnlUsd: notional * (netPct / 100),
    });
    taken++;
  }
  settleUpTo(endSec + 86400 * 365);

  // Build monthly curve points for chart
  const curve: Array<{ month: string; equity: number }> = [];
  const totalDays = Math.max(30, Math.round((endSec - startSec) / 86400));
  const rets: number[] = [];
  let runningEq = cfg.initialEquity;
  let lastMonth = '';
  for (let d = 0; d < totalDays; d++) {
    const iso = new Date((startSec + d * 86400) * 1000).toISOString().slice(0, 10);
    const r = dailyPnl.get(iso) ?? 0;
    rets.push(r);
    runningEq *= 1 + r;
    const ym = iso.slice(0, 7);
    if (ym !== lastMonth) {
      if (lastMonth) curve.push({ month: lastMonth, equity: Number(runningEq.toFixed(2)) });
      lastMonth = ym;
    }
  }
  if (lastMonth) curve.push({ month: lastMonth, equity: Number(equity.toFixed(2)) });

  const years = Math.max(0.25, (endSec - startSec) / (365.25 * 86400));
  const meanR = rets.reduce((a, b) => a + b, 0) / rets.length;
  let varR = 0;
  for (const r of rets) varR += (r - meanR) ** 2;
  const stdR = Math.sqrt(varR / Math.max(1, rets.length - 1));
  const sharpe = stdR > 1e-12 ? (meanR / stdR) * Math.sqrt(365) : 0;
  const totalRet = ((equity - cfg.initialEquity) / cfg.initialEquity) * 100;
  const cagr = (Math.pow(Math.max(0.01, equity / cfg.initialEquity), 1 / years) - 1) * 100;

  let winMonths = 0;
  let totalMonths = 0;
  for (const [ym, sEq] of monthlyStart.entries()) {
    totalMonths++;
    if ((monthlyEnd.get(ym) ?? sEq) > sEq) winMonths++;
  }

  const yearly: Record<string, number> = {};
  for (const [yr, sEq] of yearStartEq.entries()) {
    yearly[String(yr)] = Number(((((yearEndEq.get(yr) ?? sEq) - sEq) / sEq) * 100).toFixed(1));
  }

  const byStrategy: Record<string, { trades: number; pnlUsd: number; wr: number }> = {};
  for (const [k, v] of byStrat.entries()) {
    byStrategy[k] = { trades: v.trades, pnlUsd: Number(v.pnlUsd.toFixed(2)), wr: Number(((v.wins / Math.max(1, v.trades)) * 100).toFixed(1)) };
  }
  const byArchetype: Record<string, { trades: number; pnlUsd: number; wr: number }> = {};
  for (const [k, v] of byArch.entries()) {
    byArchetype[k] = { trades: v.trades, pnlUsd: Number(v.pnlUsd.toFixed(2)), wr: Number(((v.wins / Math.max(1, v.trades)) * 100).toFixed(1)) };
  }

  return {
    id: cfg.id,
    nameZh: cfg.nameZh,
    initialEquity: cfg.initialEquity,
    terminalEquity: Number(equity.toFixed(2)),
    totalReturnPct: Number(totalRet.toFixed(1)),
    cagrPct: Number(cagr.toFixed(1)),
    sharpe: Number(sharpe.toFixed(2)),
    maxDrawdownPct: Number(maxDdPct.toFixed(1)),
    calmar: Number((maxDdPct > 0.1 ? cagr / maxDdPct : 0).toFixed(2)),
    tradesTaken: taken,
    tradesPerWeek: Number((taken / (years * 52.18)).toFixed(2)),
    winRatePct: Number(((wins / Math.max(1, taken)) * 100).toFixed(1)),
    winMonthRatePct: Number(((winMonths / Math.max(1, totalMonths)) * 100).toFixed(1)),
    maxConsecLosses: maxConsec,
    skippedMin,
    skippedConc,
    yearly,
    byStrategy,
    byArchetype,
    curve,
    dailyReturns: rets,
  };
}

function pearsonCorr(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 10) return 0;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - ma;
    const db = b[i] - mb;
    cov += da * db;
    va += da * da;
    vb += db * db;
  }
  return va > 1e-12 && vb > 1e-12 ? cov / Math.sqrt(va * vb) : 0;
}

async function main() {
  const profJson = JSON.parse(
    await readFile(join(RESEARCH_RESULTS_DIR, 'universe-24-profiles.json'), 'utf8'),
  ) as { profiles: UniverseCoinProfile[] };

  const coins: LoadedCoin[] = [];
  for (const profile of profJson.profiles) {
    const sym = profile.symbol;
    const [k4, k1, fd, f4Raw, f1Raw] = await Promise.all([
      loadKlines(sym, '4h'),
      loadKlines(sym, '1h'),
      loadFunding(sym),
      readFile(join(RESEARCH_CACHE_DIR, `features-${sym}-4h.json`), 'utf8').then((s) => JSON.parse(s) as FeatureDataset),
      readFile(join(RESEARCH_CACHE_DIR, `features-${sym}-1h.json`), 'utf8').then((s) => JSON.parse(s) as FeatureDataset),
    ]);
    const a4 = alignFeatureDataset(k4.candles, f4Raw);
    const a1 = alignFeatureDataset(k1.candles, f1Raw);
    const ind1 = computeIndicatorSeries(k1.candles);
    coins.push({
      profile,
      candles4h: k4.candles,
      features4h: a4.aligned,
      featureStart4h: a4.startIdx,
      candles1h: k1.candles,
      features1h: a1.aligned,
      featureStart1h: a1.startIdx,
      atr1h: ind1.atr14,
      funding: fd.samples,
      causal4hIdxFor1h: buildCausal4hIdxFor1h(k1.candles, k4.candles),
    });
  }

  const commonStartSec = Math.max(...coins.map((c) => c.candles1h[c.featureStart1h]?.time ?? c.candles1h[60].time));
  const commonEndSec = Math.min(...coins.map((c) => c.candles4h[c.candles4h.length - 1].time));

  // ---------- PART 1: P1_4H_PULLBACK PARAMETER PLATEAU AUDIT ----------
  console.log('\n================ 1. P1_4H_PULLBACK PARAMETER PLATEAU AUDIT (ANTI-OVERFIT) ================');
  const plateauSpecs = [
    { label: 'P1_DEFAULT (zone +0.6/-0.8, tbs0.54, sl1.8, tr3.0)', zoneAbove: 0.6, zoneBelow: 0.8, takerMin: 0.54, slAtr: 1.8, trailAtr: 3.0 },
    { label: 'P1_TIGHT_Z (zone +0.4/-0.5, tbs0.54, sl1.8, tr3.0)', zoneAbove: 0.4, zoneBelow: 0.5, takerMin: 0.54, slAtr: 1.8, trailAtr: 3.0 },
    { label: 'P1_WIDE_Z  (zone +0.8/-1.0, tbs0.54, sl1.8, tr3.0)', zoneAbove: 0.8, zoneBelow: 1.0, takerMin: 0.54, slAtr: 1.8, trailAtr: 3.0 },
    { label: 'P1_TBS_52  (zone +0.6/-0.8, tbs0.52, sl1.8, tr3.0)', zoneAbove: 0.6, zoneBelow: 0.8, takerMin: 0.52, slAtr: 1.8, trailAtr: 3.0 },
    { label: 'P1_TBS_56  (zone +0.6/-0.8, tbs0.56, sl1.8, tr3.0)', zoneAbove: 0.6, zoneBelow: 0.8, takerMin: 0.56, slAtr: 1.8, trailAtr: 3.0 },
    { label: 'P1_SL_20   (zone +0.6/-0.8, tbs0.54, sl2.0, tr3.0)', zoneAbove: 0.6, zoneBelow: 0.8, takerMin: 0.54, slAtr: 2.0, trailAtr: 3.0 },
    { label: 'P1_TR_26   (zone +0.6/-0.8, tbs0.54, sl1.8, tr2.6)', zoneAbove: 0.6, zoneBelow: 0.8, takerMin: 0.54, slAtr: 1.8, trailAtr: 2.6 },
    { label: 'P1_TR_35   (zone +0.6/-0.8, tbs0.54, sl1.8, tr3.5)', zoneAbove: 0.6, zoneBelow: 0.8, takerMin: 0.54, slAtr: 1.8, trailAtr: 3.5 },
  ];
  const plateauResults = [];
  console.log('Variant                                              | All24 Pos | All24 Mean8 | Blind17 Pos | Blind17 Mean8 | D-Type Pos | D-Type Mean8 | BE_bps');
  for (const sp of plateauSpecs) {
    const allT: TradeRecord[] = [];
    const b17T: TradeRecord[] = [];
    const dT: TradeRecord[] = [];
    let allPos = 0, b17Pos = 0, dPos = 0;
    for (const c of coins) {
      const ts = simulateStrategy({
        symbol: c.profile.symbol,
        interval: '4h',
        candles: c.candles4h,
        funding: c.funding,
        startIdx: c.featureStart4h,
        endIdx: c.candles4h.length,
        strategy: makeP1Hooks(c, sp),
      });
      const tot = ts.reduce((a, b) => a + b.netPct8, 0);
      allT.push(...ts);
      if (tot > 0) allPos++;
      if (c.profile.cohort === 'BLIND2_17') {
        b17T.push(...ts);
        if (tot > 0) b17Pos++;
      }
      if (c.profile.archetype === 'D_MEAN_REVERT') {
        dT.push(...ts);
        if (tot > 0) dPos++;
      }
    }
    const sAll = summarizeTrades(allT, 4.7);
    const sB17 = summarizeTrades(b17T, 4.5);
    const sD = summarizeTrades(dT, 5.0);
    const be = ((sAll.netMean8Pct + 0.16) / 2) * 100;
    plateauResults.push({
      label: sp.label,
      allPos,
      allMean8: Number(sAll.netMean8Pct.toFixed(3)),
      b17Pos,
      b17Mean8: Number(sB17.netMean8Pct.toFixed(3)),
      dPos,
      dMean8: Number(sD.netMean8Pct.toFixed(3)),
      beBps: Number(be.toFixed(1)),
    });
    console.log(
      `${sp.label.padEnd(52)} | ${String(allPos).padStart(2)}/24     | ${(sAll.netMean8Pct >= 0 ? '+' : '') + sAll.netMean8Pct.toFixed(3).padStart(10)}% | ${String(b17Pos).padStart(2)}/17       | ${(sB17.netMean8Pct >= 0 ? '+' : '') + sB17.netMean8Pct.toFixed(3).padStart(12)}% | ${String(dPos).padStart(2)}/5       | ${(sD.netMean8Pct >= 0 ? '+' : '') + sD.netMean8Pct.toFixed(3).padStart(11)}% | ${be.toFixed(1).padStart(6)}`,
    );
  }

  // ---------- PART 2: GENERATE TRADES FOR 4 CORE ENGINES ----------
  const engines: CoreEngineId[] = ['C1_4H_N45', 'P1_4H_PULLBACK', 'C4_MTF_1H', 'F1_1H_IMPULSE'];
  const tradeMap = new Map<CoreEngineId, Map<string, TradeRecord[]>>();
  for (const e of engines) tradeMap.set(e, new Map());

  for (const c of coins) {
    const sym = c.profile.symbol;
    tradeMap.get('C1_4H_N45')!.set(sym, simulateStrategy({
      symbol: sym, interval: '4h', candles: c.candles4h, funding: c.funding,
      startIdx: c.featureStart4h, endIdx: c.candles4h.length, strategy: makeC1Hooks(c),
    }));
    tradeMap.get('P1_4H_PULLBACK')!.set(sym, simulateStrategy({
      symbol: sym, interval: '4h', candles: c.candles4h, funding: c.funding,
      startIdx: c.featureStart4h, endIdx: c.candles4h.length, strategy: makeP1Hooks(c),
    }));
    tradeMap.get('C4_MTF_1H')!.set(sym, simulateStrategy({
      symbol: sym, interval: '1h', candles: c.candles1h, funding: c.funding,
      startIdx: c.featureStart1h, endIdx: c.candles1h.length, strategy: makeC4Hooks(c),
    }));
    tradeMap.get('F1_1H_IMPULSE')!.set(sym, simulateStrategy({
      symbol: sym, interval: '1h', candles: c.candles1h, funding: c.funding,
      startIdx: c.featureStart1h, endIdx: c.candles1h.length, strategy: makeF1Hooks(c),
    }));
  }

  const buildPool = (
    fn: (c: LoadedCoin, e: CoreEngineId) => { riskWeight: number; priority: number } | null,
  ): TaggedTrade[] => {
    const out: TaggedTrade[] = [];
    for (const c of coins) {
      for (const e of engines) {
        const sel = fn(c, e);
        if (!sel) continue;
        for (const t of tradeMap.get(e)!.get(c.profile.symbol) ?? []) {
          out.push({
            ...t,
            strategyId: e,
            archetype: c.profile.archetype,
            minNotional: c.profile.minNotional,
            riskWeight: sel.riskWeight,
            priority: sel.priority,
          });
        }
      }
    }
    return out;
  };

  // Exact Archetype Routing Rule (empirically derived & economically grounded):
  //   A_MAJOR_TREND : P1_4H_PULLBACK (1.0) + C1_4H_N45 (1.0) + C4_MTF_1H (0.7)
  //   B_TREND_ALT   : C1_4H_N45 (1.0) + P1_4H_PULLBACK (0.8) + F1_1H_IMPULSE (0.6)
  //   C_HIGHVOL_BETA: C4_MTF_1H (0.9) + C1_4H_N45 (0.9) + F1_1H_IMPULSE (0.6)
  //   D_MEAN_REVERT : P1_4H_PULLBACK ONLY (1.0)  [STRICT BAN on C1, C4, F1!]
  const archetypeRoute = (
    arch: CoinArchetype,
    e: CoreEngineId,
    allowF1: boolean,
    allowC4: boolean,
  ): { riskWeight: number; priority: number } | null => {
    if (arch === 'D_MEAN_REVERT') {
      return e === 'P1_4H_PULLBACK' ? { riskWeight: 1.0, priority: 30 } : null;
    }
    if (arch === 'A_MAJOR_TREND') {
      if (e === 'P1_4H_PULLBACK') return { riskWeight: 1.0, priority: 32 };
      if (e === 'C1_4H_N45') return { riskWeight: 1.0, priority: 30 };
      if (allowC4 && e === 'C4_MTF_1H') return { riskWeight: 0.7, priority: 20 };
      return null;
    }
    if (arch === 'B_TREND_ALT') {
      if (e === 'C1_4H_N45') return { riskWeight: 1.0, priority: 32 };
      if (e === 'P1_4H_PULLBACK') return { riskWeight: 0.8, priority: 25 };
      if (allowF1 && e === 'F1_1H_IMPULSE') return { riskWeight: 0.6, priority: 15 };
      return null;
    }
    // C_HIGHVOL_BETA
    if (allowC4 && e === 'C4_MTF_1H') return { riskWeight: 0.9, priority: 32 };
    if (e === 'C1_4H_N45') return { riskWeight: 0.9, priority: 30 };
    if (allowF1 && e === 'F1_1H_IMPULSE') return { riskWeight: 0.6, priority: 15 };
    return null;
  };

  // Compute daily-return correlation across the 4 individual archetype-routed engines
  const singleEngineRuns = engines.map((e) =>
    simulatePortfolioWithCurve(
      buildPool((c, eng) => (eng === e ? archetypeRoute(c.profile.archetype, eng, true, true) : null)),
      {
        id: `SOLO_${e}`,
        nameZh: e,
        initialEquity: 221,
        maxConcurrent: 3,
        maxSameDir: 2,
        maxGrossExposureFrac: 0.90,
        baseRiskPerTradePct: 1.0,
        costMode: '8bps',
      },
      commonStartSec,
      commonEndSec,
    ),
  );

  console.log('\n================ 2. 4-ENGINE DAILY RETURN CORRELATION MATRIX (ARCHETYPE-ROUTED) ================');
  const corrMatrix: Record<string, Record<string, number>> = {};
  console.log('Engine          | C1_4H_N45 | P1_PULLBK | C4_MTF_1H | F1_1H_IMP');
  for (let i = 0; i < engines.length; i++) {
    corrMatrix[engines[i]] = {};
    const row: string[] = [];
    for (let j = 0; j < engines.length; j++) {
      const r = Number(pearsonCorr(singleEngineRuns[i].dailyReturns, singleEngineRuns[j].dailyReturns).toFixed(2));
      corrMatrix[engines[i]][engines[j]] = r;
      row.push(r.toFixed(2).padStart(9));
    }
    console.log(`${engines[i].padEnd(15)} | ${row.join(' | ')}`);
  }

  // Curated 16-coin high-liquidity $5-$20 live-friendly universe (all 4 archetypes represented!)
  // Excludes BTC ($50 minNotional) for $221 3-slot sizing friendliness, keeps ETH ($20) + 15 top $5-$20 coins:
  const LIVE16_MICRO = new Set([
    // A_MAJOR_TREND (3): ETH, XRP, BCH
    'ETHUSDT', 'XRPUSDT', 'BCHUSDT',
    // B_TREND_ALT (6): SOL, DOGE, AVAX, ADA, LINK, UNI, ARB -> pick 6 top vol
    'SOLUSDT', 'DOGEUSDT', 'AVAXUSDT', 'ADAUSDT', 'UNIUSDT', 'ARBUSDT',
    // C_HIGHVOL_BETA (4): NEAR, SUI, APT, 1000PEPE
    'NEARUSDT', 'SUIUSDT', 'APTUSDT', '1000PEPEUSDT',
    // D_MEAN_REVERT (3): BNB, TRX, 1000SHIB
    'BNBUSDT', 'TRXUSDT', '1000SHIBUSDT',
  ]);
  const DEV3 = new Set(['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);

  const scenarios = [
    {
      trades: buildPool((c, e) => (DEV3.has(c.profile.symbol) && e === 'C1_4H_N45' ? { riskWeight: 1, priority: 30 } : null)),
      cfg: { id: 'B0_LIVE_NOW_3COIN', nameZh: '现役基线(3币 C1单核 1槽)', initialEquity: 221, maxConcurrent: 1, maxSameDir: 1, maxGrossExposureFrac: 0.90, baseRiskPerTradePct: 1.5, costMode: '8bps' as const },
    },
    {
      trades: buildPool((c, e) => (LIVE16_MICRO.has(c.profile.symbol) ? archetypeRoute(c.profile.archetype, e, false, false) : null)),
      cfg: { id: 'M1_4H_DUAL_16COIN', nameZh: '稳健4h双核(16币分型: C1+P1 3槽)', initialEquity: 221, maxConcurrent: 3, maxSameDir: 2, maxGrossExposureFrac: 0.90, baseRiskPerTradePct: 1.0, costMode: '8bps' as const },
    },
    {
      trades: buildPool((c, e) => (LIVE16_MICRO.has(c.profile.symbol) ? archetypeRoute(c.profile.archetype, e, false, true) : null)),
      cfg: { id: 'M2_TRIPLE_16COIN', nameZh: '均衡三核(16币分型: C1+P1+C4 3槽)', initialEquity: 221, maxConcurrent: 3, maxSameDir: 2, maxGrossExposureFrac: 0.90, baseRiskPerTradePct: 1.0, costMode: '8bps' as const },
    },
    {
      trades: buildPool((c, e) => (LIVE16_MICRO.has(c.profile.symbol) ? archetypeRoute(c.profile.archetype, e, true, true) : null)),
      cfg: { id: 'M3_QUAD_16COIN_F1', nameZh: '全能四核(16币分型: C1+P1+C4+F1轻仓 3槽)', initialEquity: 221, maxConcurrent: 3, maxSameDir: 2, maxGrossExposureFrac: 0.90, baseRiskPerTradePct: 1.0, costMode: '8bps' as const },
    },
    {
      trades: buildPool((c, e) => (LIVE16_MICRO.has(c.profile.symbol) ? { riskWeight: e === 'F1_1H_IMPULSE' ? 0.6 : 1.0, priority: e === 'C1_4H_N45' ? 30 : 20 } : null)),
      cfg: { id: 'M4_NAIVE_NO_ROUTING', nameZh: '无分型混跑对照(16币全跑4核 3槽)', initialEquity: 221, maxConcurrent: 3, maxSameDir: 2, maxGrossExposureFrac: 0.90, baseRiskPerTradePct: 1.0, costMode: '8bps' as const },
    },
    {
      trades: buildPool((c, e) => (LIVE16_MICRO.has(c.profile.symbol) ? archetypeRoute(c.profile.archetype, e, true, true) : null)),
      cfg: { id: 'M3_STRESS_12BPS', nameZh: '全能四核 12bps极限滑点压测($221)', initialEquity: 221, maxConcurrent: 3, maxSameDir: 2, maxGrossExposureFrac: 0.90, baseRiskPerTradePct: 1.0, costMode: '12bps' as const },
    },
    {
      trades: buildPool((c, e) => (c.profile.cohort === 'BLIND2_17' ? archetypeRoute(c.profile.archetype, e, true, true) : null)),
      cfg: { id: 'M3_PURE_BLIND17_OOS', nameZh: '纯17新盲测币零样本外实证($221)', initialEquity: 221, maxConcurrent: 3, maxSameDir: 2, maxGrossExposureFrac: 0.90, baseRiskPerTradePct: 1.0, costMode: '8bps' as const },
    },
    {
      trades: buildPool((c, e) => archetypeRoute(c.profile.archetype, e, true, true)),
      cfg: { id: 'M5_QUAD_24COIN_1000', nameZh: '全能四核 24全币3槽($1000扩容参考)', initialEquity: 1000, maxConcurrent: 3, maxSameDir: 2, maxGrossExposureFrac: 0.90, baseRiskPerTradePct: 1.0, costMode: '8bps' as const },
    },
  ];

  console.log('\n================ 3. ARCHETYPE-ROUTED VS NAIVE $221 CONCURRENT PORTFOLIO A/B TEST (COMMON 3Y) ================');
  console.log('Portfolio ID            | EqEnd$  | Ret%   | CAGR% | Shp  | MaxDD% | Calmr | Trd/Wk | WR%  | WinMo% | MaxCL | SkipM | 2024% | 2025% | 2026%');
  const results = [];
  for (const sc of scenarios) {
    const r = simulatePortfolioWithCurve(sc.trades, sc.cfg, commonStartSec, commonEndSec);
    results.push({ ...r, dailyReturns: undefined });
    console.log(
      `${r.id.padEnd(23)} | ${r.terminalEquity.toFixed(1).padStart(7)} | ${(r.totalReturnPct >= 0 ? '+' : '') + r.totalReturnPct.toFixed(1).padStart(5)} | ${(r.cagrPct >= 0 ? '+' : '') + r.cagrPct.toFixed(1).padStart(4)} | ${r.sharpe.toFixed(2).padStart(4)} | ${r.maxDrawdownPct.toFixed(1).padStart(6)} | ${r.calmar.toFixed(2).padStart(5)} | ${r.tradesPerWeek.toFixed(2).padStart(6)} | ${r.winRatePct.toFixed(1).padStart(4)} | ${r.winMonthRatePct.toFixed(1).padStart(6)} | ${String(r.maxConsecLosses).padStart(5)} | ${String(r.skippedMin).padStart(5)} | ${String(r.yearly['2024'] ?? '-').padStart(5)} | ${String(r.yearly['2025'] ?? '-').padStart(5)} | ${String(r.yearly['2026'] ?? '-').padStart(5)}`,
    );
  }

  console.log('\n================ 4. M3_QUAD_16COIN_F1 ATTRIBUTION BY STRATEGY & ARCHETYPE ================');
  const m3 = results.find((r) => r.id === 'M3_QUAD_16COIN_F1')!;
  console.log('By Strategy:', JSON.stringify(m3.byStrategy));
  console.log('By Archetype:', JSON.stringify(m3.byArchetype));

  const outPath = join(RESEARCH_RESULTS_DIR, 'archetype-portfolio-audit.json');
  await writeFile(outPath, JSON.stringify({
    generatedAt: new Date().toISOString(),
    plateauResults,
    corrMatrix,
    results,
  }, null, 2));
  console.log(`\n[audit] Saved deep audit JSON -> ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
