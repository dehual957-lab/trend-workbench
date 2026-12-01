/**
 * Track B: short-timeframe momentum, cross-asset lead-lag, residual mean
 * reversion, intraday seasonality, funding-settlement reversal, and HTF-to-LTF
 * maker pullback research on Binance USD-M perpetuals.
 *
 * Strict isolation: only DEV_SYMBOLS (BTCUSDT, ETHUSDT, SOLUSDT) are loaded.
 * The shared short-tf engine remains read-only and is reused for every fill,
 * stop, target, funding, and cost calculation.
 *
 * Usage:
 *   node --experimental-strip-types work/chan-market/scripts/research/short-tf-track-b-mom-xsec.ts
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  RESEARCH_RESULTS_DIR,
  computeIndicatorSeries,
  getTrailingFundingBps,
  type FundingSample,
  type IndicatorSeries,
  type RichCandle,
} from './common.ts';
import {
  DEV_SYMBOLS,
  buildCausalHtfMap,
  buildShortTfWfWindows,
  loadShortTfCandles,
  simulateShortTf,
  summarizeShortTf,
  type ExecMode,
  type ShortTfInterval,
  type ShortTfSimResult,
  type ShortTfStrategyHooks,
  type ShortTfSummary,
  type ShortTfTrade,
} from './short-tf-engine.ts';

type ResearchSymbol = (typeof DEV_SYMBOLS)[number];
type UsedInterval = Exclude<ShortTfInterval, '4h'>;
type Family =
  | 'vol_squeeze_breakout'
  | 'btc_lead_lag'
  | 'residual_mean_reversion'
  | 'intraday_funding'
  | 'htf_momentum_pullback';

interface WindowSpec {
  label: string;
  startIdx: number;
  endIdx: number;
  startIso: string;
  endIso: string;
  days: number;
}

interface SymbolSeries {
  symbol: ResearchSymbol;
  candles: RichCandle[];
  funding: FundingSample[];
  indicators: IndicatorSeries;
  quoteVolumeRatio20: Float64Array;
  tradeSizeRatio20: Float64Array;
  takerQuoteShare: Float64Array;
}

interface IntervalBundle {
  interval: ShortTfInterval;
  series: Record<ResearchSymbol, SymbolSeries>;
  timeIndex: Record<ResearchSymbol, Map<number, number>>;
  windows: Record<ResearchSymbol, WindowSpec[]>;
  audit: {
    interval: ShortTfInterval;
    barsBySymbol: Record<ResearchSymbol, number>;
    gapsBySymbol: Record<ResearchSymbol, number>;
    exactTimestampAlignment: boolean;
    firstIso: string;
    lastIso: string;
    calendarDays: number;
    loadedSymbols: string[];
  };
}

interface CandidateBase {
  id: string;
  family: Family;
  interval: UsedInterval;
  symbols: readonly ResearchSymbol[];
  nameZh: string;
  hypothesisZh: string;
  ruleZh: string;
  applicabilityZh: string;
}

interface BreakoutParams {
  breakoutLookback: number;
  bbwMaxPct: number;
  atrPctMax: number;
  volumeRatioMin: number;
  takerShareMin: number;
  tradeSizeRatioMin: number;
  stopAtr: number;
  tp1R: number;
  tp2R: number;
  tp1Fraction: number;
  maxHoldBars: number;
  execMode: ExecMode;
  limitTtlBars: number;
  trailAfterR: number;
  trailLockR: number;
}

interface LeadLagParams {
  breakoutLookback: number;
  volumeRatioMin: number;
  takerShareMin: number;
  returnLookbackBars: number;
  minExcessBps: number;
  stopAtr: number;
  tp1R: number;
  tp2R: number;
  tp1Fraction: number;
  maxHoldBars: number;
}

interface ResidualParams {
  returnBars: number;
  betaLookback: number;
  zLookback: number;
  zEntry: number;
  minResidualAtr: number;
  stopAtr: number;
  tp1R: number;
  tp2R: number;
  tp1Fraction: number;
  maxHoldBars: number;
}

interface SeasonalMomentumParams {
  entryUtcHours: number[];
  returnLookbackBars: number;
  minMoveAtr: number;
  stopAtr: number;
  tp1R: number;
  tp2R: number;
  tp1Fraction: number;
  maxHoldBars: number;
}

interface FundingFadeParams {
  settlementUtcHours: number[];
  fundingThresholdBps: number;
  returnLookbackBars: number;
  minMoveAtr: number;
  stopAtr: number;
  tp1R: number;
  tp2R: number;
  tp1Fraction: number;
  maxHoldBars: number;
}

interface PullbackParams {
  htfImpulseBars: number;
  impulseAtrMin: number;
  shallowPullbackAtr: number;
  stopAtr: number;
  tp1R: number;
  tp2R: number;
  tp1Fraction: number;
  maxHoldBars: number;
  limitTtlBars: number;
  trailAfterR: number;
  trailLockR: number;
}

type CandidateSpec =
  | (CandidateBase & { kind: 'breakout'; params: BreakoutParams })
  | (CandidateBase & { kind: 'lead_lag'; params: LeadLagParams })
  | (CandidateBase & { kind: 'residual'; params: ResidualParams })
  | (CandidateBase & { kind: 'seasonal_momentum'; params: SeasonalMomentumParams })
  | (CandidateBase & { kind: 'funding_fade'; params: FundingFadeParams })
  | (CandidateBase & { kind: 'pullback'; params: PullbackParams });

interface ResidualSeries {
  z: Float64Array;
  residual: Float64Array;
  beta: Float64Array;
}

interface ExtendedSummary extends ShortTfSummary {
  exTop5MeanMainExact: number;
  avgFundingPct: number;
  avgFeeMainPct: number;
  avgNetRMain: number;
}

interface WindowResult {
  label: string;
  startIso: string;
  endIso: string;
  days: number;
  summary: ExtendedSummary;
  positiveSymbols: number;
  activeSymbols: number;
}

interface PromotionGate {
  passed: boolean;
  score: number;
  failures: string[];
  activePositiveSymbols: number;
  activeSymbols: number;
  positiveWindowRate: number;
}

interface CandidateResult {
  id: string;
  family: Family;
  interval: UsedInterval;
  symbols: ResearchSymbol[];
  nameZh: string;
  hypothesisZh: string;
  ruleZh: string;
  applicabilityZh: string;
  execMode: ExecMode;
  params: CandidateSpec['params'];
  full: ExtendedSummary;
  bySymbol: Record<string, ExtendedSummary>;
  walkForward: {
    totalWindows: number;
    positiveWindows: number;
    oos: ExtendedSummary;
    windows: WindowResult[];
  };
  promotion: PromotionGate;
}

interface FiveMinuteProbeResult {
  id: string;
  nameZh: string;
  interval: '5m';
  symbols: ResearchSymbol[];
  ruleZh: string;
  full: ExtendedSummary;
  bySymbol: Record<string, ExtendedSummary>;
  walkForward: {
    totalWindows: number;
    positiveWindows: number;
    oos: ExtendedSummary;
    windows: WindowResult[];
  };
  costCap: {
    medianAtrBpsBySymbol: Record<string, number>;
    mainRoundTripCostBps: number;
    stressRoundTripCostBps: number;
    taker16RoundTripCostBps: number;
  };
}

const OUT_JSON = join(RESEARCH_RESULTS_DIR, 'short-tf-track-b-mom-xsec.json');
const OUT_MD = join(RESEARCH_RESULTS_DIR, 'short-tf-track-b-mom-xsec.md');
const ALLOWED_DEV_SET = new Set<string>(DEV_SYMBOLS);
const BAR_SECONDS: Record<ShortTfInterval, number> = {
  '5m': 300,
  '15m': 900,
  '30m': 1800,
  '1h': 3600,
  '4h': 14400,
};

function assertDevSymbol(symbol: string): asserts symbol is ResearchSymbol {
  if (!ALLOWED_DEV_SET.has(symbol)) {
    throw new Error(`STRICT ISOLATION VIOLATION: attempted to load non-DEV symbol "${symbol}"`);
  }
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function round(v: number, digits = 6): number {
  return Number.isFinite(v) ? Number(v.toFixed(digits)) : 0;
}

function isoDate(sec: number): string {
  return new Date(sec * 1000).toISOString().slice(0, 10);
}

function utcHour(sec: number): number {
  return new Date(sec * 1000).getUTCHours();
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function priorRatio(values: readonly number[], lookback: number): Float64Array {
  const out = new Float64Array(values.length).fill(NaN);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    if (i >= lookback && sum > 1e-12) out[i] = values[i] / (sum / lookback);
    sum += values[i];
    if (i >= lookback) sum -= values[i - lookback];
  }
  return out;
}

function buildPriorExtrema(candles: readonly RichCandle[], lookback: number): {
  priorHigh: Float64Array;
  priorLow: Float64Array;
} {
  const n = candles.length;
  const priorHigh = new Float64Array(n).fill(NaN);
  const priorLow = new Float64Array(n).fill(NaN);
  if (lookback <= 0) return { priorHigh, priorLow };

  // The candidate set caps this at 24 bars, so a fixed prior-window scan keeps
  // the causality easy to audit without changing engine behavior.
  for (let i = lookback; i < n; i++) {
    let hi = -Infinity;
    let lo = Infinity;
    for (let k = i - lookback; k < i; k++) {
      if (candles[k].high > hi) hi = candles[k].high;
      if (candles[k].low < lo) lo = candles[k].low;
    }
    priorHigh[i] = hi;
    priorLow[i] = lo;
  }
  return { priorHigh, priorLow };
}

function atrAt(series: SymbolSeries, idx: number): number {
  const value = series.indicators.atr14[idx];
  return value !== null && value > 0 ? value : NaN;
}

function takerShareAt(series: SymbolSeries, idx: number): number {
  return clamp01(series.takerQuoteShare[idx] ?? 0.5);
}

function closeAt(series: SymbolSeries, idx: number): number {
  return series.candles[idx]?.close ?? NaN;
}

function countGaps(candles: readonly RichCandle[], interval: ShortTfInterval): number {
  const step = BAR_SECONDS[interval];
  let gaps = 0;
  for (let i = 1; i < candles.length; i++) {
    if (candles[i].time - candles[i - 1].time !== step) gaps++;
  }
  return gaps;
}

async function loadSeries(symbol: ResearchSymbol, interval: ShortTfInterval): Promise<SymbolSeries> {
  assertDevSymbol(symbol);
  const { candles, funding } = await loadShortTfCandles(symbol, interval);
  if (candles.length < 200) throw new Error(`Insufficient bars for ${symbol}-${interval}`);
  if (countGaps(candles, interval) !== 0) throw new Error(`Unexpected gaps in ${symbol}-${interval}`);
  if (candles.some((c) => !c.closed)) throw new Error(`Open/unclosed candle found in ${symbol}-${interval}`);

  const quoteVolumes = candles.map((c) => c.quoteVolume);
  const tradeSizes = candles.map((c) => (c.trades > 0 ? c.quoteVolume / c.trades : 0));
  const takerQuoteShare = Float64Array.from(
    candles,
    (c) => (c.quoteVolume > 0 ? clamp01(c.takerBuyQuoteVolume / c.quoteVolume) : 0.5),
  );

  return {
    symbol,
    candles,
    funding,
    indicators: computeIndicatorSeries(candles),
    quoteVolumeRatio20: priorRatio(quoteVolumes, 20),
    tradeSizeRatio20: priorRatio(tradeSizes, 20),
    takerQuoteShare,
  };
}

async function loadIntervalBundle(interval: ShortTfInterval): Promise<IntervalBundle> {
  const loaded = await Promise.all(DEV_SYMBOLS.map((symbol) => loadSeries(symbol, interval)));
  const series = {} as Record<ResearchSymbol, SymbolSeries>;
  for (const item of loaded) series[item.symbol] = item;

  const base = series.BTCUSDT.candles;
  for (const symbol of DEV_SYMBOLS) {
    const candles = series[symbol].candles;
    if (candles.length !== base.length) {
      throw new Error(`Timestamp alignment length mismatch on ${symbol}-${interval}`);
    }
    for (let i = 0; i < candles.length; i++) {
      if (candles[i].time !== base[i].time) {
        throw new Error(`Exact timestamp mismatch on ${symbol}-${interval} idx=${i}`);
      }
    }
  }

  const timeIndex = {} as Record<ResearchSymbol, Map<number, number>>;
  const windows = {} as Record<ResearchSymbol, WindowSpec[]>;
  const barsBySymbol = {} as Record<ResearchSymbol, number>;
  const gapsBySymbol = {} as Record<ResearchSymbol, number>;
  for (const symbol of DEV_SYMBOLS) {
    const s = series[symbol];
    timeIndex[symbol] = new Map(s.candles.map((c, i) => [c.time, i]));
    windows[symbol] = buildShortTfWfWindows(s.candles, interval);
    barsBySymbol[symbol] = s.candles.length;
    gapsBySymbol[symbol] = countGaps(s.candles, interval);
  }

  const firstSec = base[0].time;
  const lastSec = base[base.length - 1].time;
  return {
    interval,
    series,
    timeIndex,
    windows,
    audit: {
      interval,
      barsBySymbol,
      gapsBySymbol,
      exactTimestampAlignment: true,
      firstIso: isoDate(firstSec),
      lastIso: isoDate(lastSec),
      calendarDays: (lastSec - firstSec) / 86400,
      loadedSymbols: [...DEV_SYMBOLS],
    },
  };
}

function makeRiskTargets(opts: {
  side: 'long' | 'short';
  referencePrice: number;
  atr: number;
  stopAtr: number;
  tp1R: number;
  tp2R: number;
  tp1Fraction: number;
  maxHoldBars: number;
  execMode: ExecMode;
  limitPrice?: number;
  limitTtlBars?: number;
  tag: string;
  meta: Record<string, number | string | boolean | null>;
}) {
  const risk = opts.stopAtr * opts.atr;
  if (!(risk > 0) || !(opts.referencePrice > 0)) return null;
  const sign = opts.side === 'long' ? 1 : -1;
  const stopLoss = opts.referencePrice - sign * risk;
  const tp1 = opts.referencePrice + sign * opts.tp1R * risk;
  const tp2 = opts.referencePrice + sign * opts.tp2R * risk;
  return {
    side: opts.side,
    execMode: opts.execMode,
    limitPrice: opts.execMode === 'MAKER_LIMIT' ? opts.limitPrice : undefined,
    limitTtlBars: opts.execMode === 'MAKER_LIMIT' ? opts.limitTtlBars ?? 2 : undefined,
    stopLoss,
    tp1,
    tp1Fraction: opts.tp1Fraction,
    moveToBeAfterTp1: true,
    beOffsetR: 0.05,
    tp2,
    maxHoldBars: opts.maxHoldBars,
    tag: opts.tag,
    meta: opts.meta,
  };
}

function makeRTrailHook(
  trailAfterR: number,
  trailLockR: number,
): ShortTfStrategyHooks['onBarPosition'] {
  return (_barIdx, pos) => {
    if (!Number.isFinite(trailAfterR) || trailAfterR <= 0) return null;
    if (pos.bestUnrealizedR < trailAfterR) return null;
    const sign = pos.side === 'long' ? 1 : -1;
    const newStop = pos.entryPrice + sign * trailLockR * pos.initialRisk;
    return { newStop };
  };
}

function buildBreakoutHooks(
  spec: Extract<CandidateSpec, { kind: 'breakout' }>,
  series: SymbolSeries,
  oneHour: SymbolSeries,
): ShortTfStrategyHooks {
  const p = spec.params;
  const extrema = buildPriorExtrema(series.candles, p.breakoutLookback);
  const trail = makeRTrailHook(p.trailAfterR, p.trailLockR);
  const htfMap = buildCausalHtfMap(series.candles, spec.interval, oneHour.candles, '1h');
  return {
    name: spec.id,
    cooldownAfterStopBars: 3,
    entryPenetrationBps: 2,
    tpPenetrationBps: 1,
    allowCrossAsTaker: false,
    onBarFlat: (i) => {
      if (i < Math.max(p.breakoutLookback + 1, 60)) return null;
      const atr = atrAt(series, i);
      const bar = series.candles[i];
      if (!(atr > 0) || !bar) return null;

      const bbwPct = series.indicators.bbwPct100[i];
      const atrPct = series.indicators.volPct252[i];
      const volRatio = series.quoteVolumeRatio20[i];
      const tradeSizeRatio = series.tradeSizeRatio20[i];
      const flow = takerShareAt(series, i);
      if (
        bbwPct === null ||
        bbwPct > p.bbwMaxPct ||
        atrPct === null ||
        atrPct > p.atrPctMax ||
        !Number.isFinite(volRatio) ||
        volRatio < p.volumeRatioMin ||
        !Number.isFinite(tradeSizeRatio) ||
        tradeSizeRatio < p.tradeSizeRatioMin
      ) {
        return null;
      }

      let side: 'long' | 'short' | null = null;
      if (bar.close > extrema.priorHigh[i] && flow >= p.takerShareMin) side = 'long';
      else if (bar.close < extrema.priorLow[i] && flow <= 1 - p.takerShareMin) side = 'short';
      if (!side) return null;

      const htfIdx = htfMap[i];
      const htfEma20 = htfIdx >= 0 ? oneHour.indicators.ema20[htfIdx] : null;
      const htfEma50 = htfIdx >= 0 ? oneHour.indicators.ema50[htfIdx] : null;
      if (
        htfIdx < 0 ||
        htfEma20 === null ||
        htfEma50 === null ||
        (side === 'long' && !(oneHour.candles[htfIdx].close > htfEma20 && htfEma20 >= htfEma50)) ||
        (side === 'short' && !(oneHour.candles[htfIdx].close < htfEma20 && htfEma20 <= htfEma50))
      ) {
        return null;
      }

      const reference = p.execMode === 'MAKER_LIMIT'
        ? side === 'long'
          ? extrema.priorHigh[i]
          : extrema.priorLow[i]
        : bar.close;
      const breakoutClearanceAtr = Math.abs(bar.close - reference) / atr;
      if (p.execMode === 'MAKER_LIMIT' && breakoutClearanceAtr < 0.05) return null;

      return makeRiskTargets({
        side,
        referencePrice: reference,
        atr,
        stopAtr: p.stopAtr,
        tp1R: p.tp1R,
        tp2R: p.tp2R,
        tp1Fraction: p.tp1Fraction,
        maxHoldBars: p.maxHoldBars,
        execMode: p.execMode,
        limitPrice: reference,
        limitTtlBars: p.limitTtlBars,
        tag: 'squeeze_breakout',
        meta: {
          breakoutLookback: p.breakoutLookback,
          bbwPct: round(bbwPct, 3),
          atrPct: round(atrPct, 3),
          volumeRatio: round(volRatio, 3),
          tradeSizeRatio: round(tradeSizeRatio, 3),
          takerShare: round(flow, 4),
          breakoutClearanceAtr: round(breakoutClearanceAtr, 4),
          htfCausalIdx: htfIdx,
          htfEmaAligned: true,
        },
      });
    },
    onBarPosition: trail,
  };
}

function buildLeadLagHooks(
  spec: Extract<CandidateSpec, { kind: 'lead_lag' }>,
  bundle: IntervalBundle,
  follower: SymbolSeries,
): ShortTfStrategyHooks {
  const p = spec.params;
  const leader = bundle.series.BTCUSDT;
  const extrema = buildPriorExtrema(leader.candles, p.breakoutLookback);
  const trail = makeRTrailHook(1.0, 0.1);
  return {
    name: spec.id,
    cooldownAfterStopBars: 3,
    onBarFlat: (i) => {
      if (i < Math.max(p.returnLookbackBars + 1, 60)) return null;
      const followerBar = follower.candles[i];
      const leaderIdx = bundle.timeIndex.BTCUSDT.get(followerBar.time);
      if (leaderIdx === undefined || leaderIdx < p.breakoutLookback) return null;

      const leaderBar = leader.candles[leaderIdx];
      const leaderAtr = atrAt(leader, leaderIdx);
      const followerAtr = atrAt(follower, i);
      if (!(leaderAtr > 0) || !(followerAtr > 0)) return null;

      const leaderVolRatio = leader.quoteVolumeRatio20[leaderIdx];
      const leaderFlow = takerShareAt(leader, leaderIdx);
      if (
        !Number.isFinite(leaderVolRatio) ||
        leaderVolRatio < p.volumeRatioMin ||
        (leaderFlow < p.takerShareMin && leaderFlow > 1 - p.takerShareMin)
      ) {
        return null;
      }

      let side: 'long' | 'short' | null = null;
      if (leaderBar.close > extrema.priorHigh[leaderIdx] && leaderFlow >= p.takerShareMin) side = 'long';
      else if (leaderBar.close < extrema.priorLow[leaderIdx] && leaderFlow <= 1 - p.takerShareMin) side = 'short';
      if (!side) return null;

      const leaderPrev = closeAt(leader, leaderIdx - p.returnLookbackBars);
      const followerPrev = closeAt(follower, i - p.returnLookbackBars);
      if (!(leaderPrev > 0) || !(followerPrev > 0)) return null;
      const leaderRetBps = ((leaderBar.close / leaderPrev) - 1) * 10_000;
      const followerRetBps = ((followerBar.close / followerPrev) - 1) * 10_000;
      const excessBps = leaderRetBps - followerRetBps;

      if (side === 'long') {
        if (excessBps < p.minExcessBps || followerBar.close <= followerBar.open) return null;
      } else if (excessBps > -p.minExcessBps || followerBar.close >= followerBar.open) {
        return null;
      }

      return makeRiskTargets({
        side,
        referencePrice: followerBar.close,
        atr: followerAtr,
        stopAtr: p.stopAtr,
        tp1R: p.tp1R,
        tp2R: p.tp2R,
        tp1Fraction: p.tp1Fraction,
        maxHoldBars: p.maxHoldBars,
        execMode: 'TAKER',
        tag: 'btc_lead_lag',
        meta: {
          leader: 'BTCUSDT',
          leaderIdx,
          leaderRetBps: round(leaderRetBps, 3),
          followerRetBps: round(followerRetBps, 3),
          excessBps: round(excessBps, 3),
          leaderVolumeRatio: round(leaderVolRatio, 3),
          leaderTakerShare: round(leaderFlow, 4),
        },
      });
    },
    onBarPosition: trail,
  };
}

function computeResidualSeries(
  target: SymbolSeries,
  btc: SymbolSeries,
  returnBars: number,
  betaLookback: number,
  zLookback: number,
): ResidualSeries {
  const n = btc.candles.length;
  const z = new Float64Array(n).fill(NaN);
  const residual = new Float64Array(n).fill(NaN);
  const beta = new Float64Array(n).fill(NaN);
  const retT = new Float64Array(n).fill(NaN);
  const retB = new Float64Array(n).fill(NaN);
  const targetByTime = new Map(target.candles.map((c, i) => [c.time, i]));

  for (let i = 1; i < n; i++) {
    const targetIdx = targetByTime.get(btc.candles[i].time);
    const targetPrevIdx = targetByTime.get(btc.candles[i - 1].time);
    if (targetIdx === undefined || targetPrevIdx === undefined) continue;
    retT[i] = Math.log(target.candles[targetIdx].close / target.candles[targetPrevIdx].close);
    retB[i] = Math.log(btc.candles[i].close / btc.candles[i - 1].close);
  }

  for (let i = betaLookback + returnBars; i < n; i++) {
    let sumT = 0;
    let sumB = 0;
    let sumTB = 0;
    let sumBB = 0;
    let valid = true;
    for (let k = i - betaLookback + 1; k <= i; k++) {
      const rt = retT[k];
      const rb = retB[k];
      if (!Number.isFinite(rt) || !Number.isFinite(rb)) {
        valid = false;
        break;
      }
      sumT += rt;
      sumB += rb;
      sumTB += rt * rb;
      sumBB += rb * rb;
    }
    if (!valid) continue;
    const meanT = sumT / betaLookback;
    const meanB = sumB / betaLookback;
    const cov = sumTB / betaLookback - meanT * meanB;
    const varB = sumBB / betaLookback - meanB * meanB;
    if (varB <= 1e-18) continue;
    const b = cov / varB;
    const targetIdx = targetByTime.get(btc.candles[i].time);
    const targetBaseIdx = targetByTime.get(btc.candles[i - returnBars].time);
    if (targetIdx === undefined || targetBaseIdx === undefined) continue;
    const targetCum = Math.log(target.candles[targetIdx].close / target.candles[targetBaseIdx].close);
    const btcCum = Math.log(btc.candles[i].close / btc.candles[i - returnBars].close);
    beta[i] = b;
    residual[i] = targetCum - b * btcCum;
  }

  for (let i = betaLookback + returnBars + zLookback; i < n; i++) {
    let sum = 0;
    let sumSq = 0;
    let count = 0;
    for (let k = i - zLookback; k < i; k++) {
      const r = residual[k];
      if (!Number.isFinite(r)) continue;
      sum += r;
      sumSq += r * r;
      count++;
    }
    if (count < Math.max(20, Math.floor(zLookback * 0.8))) continue;
    const mean = sum / count;
    const variance = Math.max(0, sumSq / count - mean * mean);
    const std = Math.sqrt(variance);
    if (std > 1e-12) z[i] = (residual[i] - mean) / std;
  }

  return { z, residual, beta };
}

function buildResidualHooks(
  spec: Extract<CandidateSpec, { kind: 'residual' }>,
  bundle: IntervalBundle,
  target: SymbolSeries,
): ShortTfStrategyHooks {
  const p = spec.params;
  const btc = bundle.series.BTCUSDT;
  const residual = computeResidualSeries(target, btc, p.returnBars, p.betaLookback, p.zLookback);
  return {
    name: spec.id,
    cooldownAfterStopBars: 2,
    onBarFlat: (i) => {
      const z = residual.z[i];
      const r = residual.residual[i];
      const atr = atrAt(target, i);
      const bar = target.candles[i];
      if (!Number.isFinite(z) || !Number.isFinite(r) || !(atr > 0)) return null;
      const residualAtr = (Math.abs(r) * bar.close) / atr;
      if (residualAtr < p.minResidualAtr) return null;

      let side: 'long' | 'short' | null = null;
      if (z >= p.zEntry) side = 'short';
      else if (z <= -p.zEntry) side = 'long';
      if (!side) return null;

      return makeRiskTargets({
        side,
        referencePrice: bar.close,
        atr,
        stopAtr: p.stopAtr,
        tp1R: p.tp1R,
        tp2R: p.tp2R,
        tp1Fraction: p.tp1Fraction,
        maxHoldBars: p.maxHoldBars,
        execMode: 'TAKER',
        tag: 'residual_mean_reversion',
        meta: {
          residualZ: round(z, 4),
          residualAtr: round(residualAtr, 4),
          beta: round(residual.beta[i], 4),
          target: target.symbol,
          benchmark: 'BTCUSDT',
        },
      });
    },
  };
}

function buildSeasonalMomentumHooks(
  spec: Extract<CandidateSpec, { kind: 'seasonal_momentum' }>,
  series: SymbolSeries,
): ShortTfStrategyHooks {
  const p = spec.params;
  const barSec = BAR_SECONDS[spec.interval];
  return {
    name: spec.id,
    cooldownAfterStopBars: 2,
    onBarFlat: (i) => {
      if (i < p.returnLookbackBars + 60) return null;
      const bar = series.candles[i];
      const closeHour = utcHour(bar.time + barSec);
      if (!p.entryUtcHours.includes(closeHour)) return null;
      const atr = atrAt(series, i);
      if (!(atr > 0)) return null;
      const prev = closeAt(series, i - p.returnLookbackBars);
      if (!(prev > 0)) return null;
      const move = bar.close - prev;
      if (Math.abs(move) < p.minMoveAtr * atr) return null;

      let side: 'long' | 'short' | null = null;
      if (move > 0 && bar.close > bar.open) side = 'long';
      else if (move < 0 && bar.close < bar.open) side = 'short';
      if (!side) return null;

      return makeRiskTargets({
        side,
        referencePrice: bar.close,
        atr,
        stopAtr: p.stopAtr,
        tp1R: p.tp1R,
        tp2R: p.tp2R,
        tp1Fraction: p.tp1Fraction,
        maxHoldBars: p.maxHoldBars,
        execMode: 'TAKER',
        tag: 'intraday_momentum',
        meta: {
          closeUtcHour: closeHour,
          moveAtr: round(move / atr, 4),
        },
      });
    },
  };
}

function buildFundingFadeHooks(
  spec: Extract<CandidateSpec, { kind: 'funding_fade' }>,
  series: SymbolSeries,
): ShortTfStrategyHooks {
  const p = spec.params;
  const barSec = BAR_SECONDS[spec.interval];
  return {
    name: spec.id,
    cooldownAfterStopBars: 2,
    onBarFlat: (i) => {
      if (i < p.returnLookbackBars + 60) return null;
      const bar = series.candles[i];
      const closeSec = bar.time + barSec;
      const closeHour = utcHour(closeSec);
      if (!p.settlementUtcHours.includes(closeHour)) return null;
      const atr = atrAt(series, i);
      if (!(atr > 0)) return null;

      const funding = getTrailingFundingBps(series.funding, closeSec, 1);
      if (funding.count === 0 || Math.abs(funding.latestBps) < p.fundingThresholdBps) return null;

      const prev = closeAt(series, i - p.returnLookbackBars);
      if (!(prev > 0)) return null;
      const move = bar.close - prev;
      if (Math.abs(move) < p.minMoveAtr * atr) return null;

      let side: 'long' | 'short' | null = null;
      if (funding.latestBps > 0 && move > 0) side = 'short';
      else if (funding.latestBps < 0 && move < 0) side = 'long';
      if (!side) return null;

      return makeRiskTargets({
        side,
        referencePrice: bar.close,
        atr,
        stopAtr: p.stopAtr,
        tp1R: p.tp1R,
        tp2R: p.tp2R,
        tp1Fraction: p.tp1Fraction,
        maxHoldBars: p.maxHoldBars,
        execMode: 'TAKER',
        tag: 'funding_settlement_fade',
        meta: {
          settlementUtcHour: closeHour,
          fundingBps: round(funding.latestBps, 4),
          moveAtr: round(move / atr, 4),
        },
      });
    },
  };
}

function buildPullbackHooks(
  spec: Extract<CandidateSpec, { kind: 'pullback' }>,
  ltf: SymbolSeries,
  htf: SymbolSeries,
): ShortTfStrategyHooks {
  const p = spec.params;
  const causalMap = buildCausalHtfMap(ltf.candles, spec.interval, htf.candles, '1h');
  const trail = makeRTrailHook(p.trailAfterR, p.trailLockR);
  return {
    name: spec.id,
    cooldownAfterStopBars: 3,
    entryPenetrationBps: 2,
    tpPenetrationBps: 1,
    allowCrossAsTaker: false,
    onBarFlat: (i) => {
      if (i < 60) return null;
      const hIdx = causalMap[i];
      if (hIdx < p.htfImpulseBars) return null;
      const hBar = htf.candles[hIdx];
      const hAtr = atrAt(htf, hIdx);
      const hEma20 = htf.indicators.ema20[hIdx];
      const ltfBar = ltf.candles[i];
      const ltfAtr = atrAt(ltf, i);
      const ltfEma20 = ltf.indicators.ema20[i];
      if (!(hAtr > 0) || !(ltfAtr > 0) || hEma20 === null || ltfEma20 === null) return null;

      const hPrev = closeAt(htf, hIdx - p.htfImpulseBars);
      if (!(hPrev > 0)) return null;
      const impulse = hBar.close - hPrev;
      if (Math.abs(impulse) < p.impulseAtrMin * hAtr) return null;

      let side: 'long' | 'short' | null = null;
      if (
        impulse > 0 &&
        hBar.close > hEma20 &&
        ltfBar.close > ltfEma20 &&
        ltfBar.close > ltfBar.open
      ) {
        side = 'long';
      } else if (
        impulse < 0 &&
        hBar.close < hEma20 &&
        ltfBar.close < ltfEma20 &&
        ltfBar.close < ltfBar.open
      ) {
        side = 'short';
      }
      if (!side) return null;

      const sign = side === 'long' ? 1 : -1;
      const limitPrice = ltfBar.close - sign * p.shallowPullbackAtr * ltfAtr;
      return makeRiskTargets({
        side,
        referencePrice: limitPrice,
        atr: ltfAtr,
        stopAtr: p.stopAtr,
        tp1R: p.tp1R,
        tp2R: p.tp2R,
        tp1Fraction: p.tp1Fraction,
        maxHoldBars: p.maxHoldBars,
        execMode: 'MAKER_LIMIT',
        limitPrice,
        limitTtlBars: p.limitTtlBars,
        tag: 'htf_impulse_pullback',
        meta: {
          htfCausalIdx: hIdx,
          htfImpulseAtr: round(impulse / hAtr, 4),
          shallowPullbackAtr: p.shallowPullbackAtr,
        },
      });
    },
    onBarPosition: trail,
  };
}

function buildHooks(
  spec: CandidateSpec,
  symbol: ResearchSymbol,
  bundle: IntervalBundle,
  oneHourBundle: IntervalBundle,
): ShortTfStrategyHooks {
  const series = bundle.series[symbol];
  switch (spec.kind) {
    case 'breakout':
      return buildBreakoutHooks(spec, series, oneHourBundle.series[symbol]);
    case 'lead_lag':
      return buildLeadLagHooks(spec, bundle, series);
    case 'residual':
      return buildResidualHooks(spec, bundle, series);
    case 'seasonal_momentum':
      return buildSeasonalMomentumHooks(spec, series);
    case 'funding_fade':
      return buildFundingFadeHooks(spec, series);
    case 'pullback':
      return buildPullbackHooks(spec, series, oneHourBundle.series[symbol]);
  }
}

function exactExTop5Mean(trades: readonly ShortTfTrade[]): number {
  if (trades.length === 0) return 0;
  const sorted = trades
    .map((t) => t.netPctMain * (t.positionScale ?? 1))
    .sort((a, b) => b - a);
  const remaining = sorted.slice(Math.min(5, sorted.length));
  return remaining.length > 0 ? remaining.reduce((a, b) => a + b, 0) / remaining.length : 0;
}

function extendedSummary(
  trades: readonly ShortTfTrade[],
  calendarDays: number,
  signalsPosted: number,
): ExtendedSummary {
  const base = summarizeShortTf(trades, calendarDays, signalsPosted);
  const n = Math.max(1, trades.length);
  const avgFundingPct = trades.reduce((sum, t) => sum + t.fundingPct * (t.positionScale ?? 1), 0) / n;
  const avgFeeMainPct =
    trades.reduce(
      (sum, t) =>
        sum +
        (t.grossPct - t.fundingPct - t.netPctMain) * (t.positionScale ?? 1),
      0,
    ) / n;
  const avgNetRMain =
    trades.reduce((sum, t) => sum + t.netRMain * (t.positionScale ?? 1), 0) / n;
  return {
    ...base,
    exTop5MeanMainExact: exactExTop5Mean(trades),
    avgFundingPct: round(avgFundingPct, 6),
    avgFeeMainPct: round(avgFeeMainPct, 6),
    avgNetRMain: round(avgNetRMain, 6),
  };
}

function summarizeSim(
  sim: ShortTfSimResult,
  calendarDays: number,
): ExtendedSummary {
  return extendedSummary(sim.trades, calendarDays, sim.signalsPosted);
}

function countPositiveSymbols(
  bySymbol: Record<string, ExtendedSummary>,
  symbols: readonly ResearchSymbol[],
): number {
  return symbols.filter((symbol) => {
    const s = bySymbol[symbol];
    return s && s.trades > 0 && s.netMeanMain > 0;
  }).length;
}

function computePromotion(
  spec: CandidateSpec,
  full: ExtendedSummary,
  oos: ExtendedSummary,
  positiveWindows: number,
  totalWindows: number,
  bySymbol: Record<string, ExtendedSummary>,
): PromotionGate {
  const failures: string[] = [];
  const activeSymbols = spec.symbols.length;
  const activePositiveSymbols = countPositiveSymbols(bySymbol, spec.symbols);
  const positiveWindowRate = totalWindows > 0 ? positiveWindows / totalWindows : 0;
  const requiredPositiveWindows = Math.ceil(totalWindows * (2 / 3));
  const requiredActiveSymbols = Math.max(1, Math.ceil(activeSymbols * (2 / 3)));

  if (full.trades < 30) failures.push(`全样本交易数 ${full.trades} < 30`);
  if (full.tradesPerWeek < 3) failures.push(`全样本频次 ${full.tradesPerWeek.toFixed(2)}/周 < 3`);
  if (full.medianHoldHours < 1) failures.push(`中位持仓 ${full.medianHoldHours.toFixed(2)}h < 1h`);
  if (full.medianHoldHours > 18) failures.push(`中位持仓 ${full.medianHoldHours.toFixed(2)}h > 18h`);
  if (full.netMeanMain <= 0) failures.push('Main 全样本均值 <= 0');
  if (full.netMeanStress <= 0) failures.push('Stress 全样本均值 <= 0');
  if (full.exTop5MeanMainExact <= 0) failures.push('全样本 Ex-Top5 均值 <= 0');
  if (oos.trades < 20) failures.push(`WF OOS 交易数 ${oos.trades} < 20`);
  if (oos.netMeanMain <= 0) failures.push('WF OOS Main 均值 <= 0');
  if (oos.pfMain < 1.15) failures.push(`WF OOS PF ${oos.pfMain.toFixed(2)} < 1.15`);
  if (positiveWindows < requiredPositiveWindows) {
    failures.push(`WF 正窗口 ${positiveWindows}/${totalWindows} < ${requiredPositiveWindows}/${totalWindows}`);
  }
  if (activePositiveSymbols < requiredActiveSymbols) {
    failures.push(`正期望标的 ${activePositiveSymbols}/${activeSymbols} < ${requiredActiveSymbols}/${activeSymbols}`);
  }
  const execMode: ExecMode =
    spec.kind === 'breakout'
      ? spec.params.execMode
      : spec.kind === 'pullback'
        ? 'MAKER_LIMIT'
        : 'TAKER';
  if (spec.kind !== 'pullback' && spec.kind !== 'breakout') {
    if (oos.netMeanTaker16 <= 0) failures.push('Taker16 口径 WF OOS 均值 <= 0');
  } else if (execMode === 'TAKER' && oos.netMeanTaker16 <= 0) {
    failures.push('Taker16 口径 WF OOS 均值 <= 0');
  }

  const stressEdge = oos.netMeanStress;
  const pf = Math.min(3, Math.max(0, oos.pfStress));
  const breadth = activeSymbols > 0 ? activePositiveSymbols / activeSymbols : 0;
  const score =
    stressEdge *
    (0.5 + pf) *
    (0.5 + positiveWindowRate) *
    (0.5 + breadth);

  return {
    passed: failures.length === 0,
    score: round(score, 6),
    failures,
    activePositiveSymbols,
    activeSymbols,
    positiveWindowRate: round(positiveWindowRate, 6),
  };
}

function evaluateCandidate(
  spec: CandidateSpec,
  bundles: Record<'5m' | '15m' | '30m' | '1h', IntervalBundle>,
): CandidateResult {
  const bundle = bundles[spec.interval];
  const fullTrades: ShortTfTrade[] = [];
  const bySymbol: Record<string, ExtendedSummary> = {};
  let fullSignals = 0;

  for (const symbol of spec.symbols) {
    const series = bundle.series[symbol];
    const hooks = buildHooks(spec, symbol, bundle, bundles['1h']);
    const sim = simulateShortTf({
      symbol,
      interval: spec.interval,
      candles: series.candles,
      funding: series.funding,
      startIdx: 100,
      endIdx: series.candles.length,
      strategy: hooks,
    });
    fullTrades.push(...sim.trades);
    fullSignals += sim.signalsPosted;
    bySymbol[symbol] = summarizeSim(sim, bundle.audit.calendarDays);
  }

  const full = extendedSummary(fullTrades, bundle.audit.calendarDays, fullSignals);
  const baseWindows = bundle.windows[spec.symbols[0]];
  const windowResults: WindowResult[] = [];
  const oosTrades: ShortTfTrade[] = [];
  let oosSignals = 0;
  let positiveWindows = 0;

  for (const window of baseWindows) {
    const windowTrades: ShortTfTrade[] = [];
    const windowBySymbol: Record<string, ExtendedSummary> = {};
    let windowSignals = 0;
    for (const symbol of spec.symbols) {
      const series = bundle.series[symbol];
      const hooks = buildHooks(spec, symbol, bundle, bundles['1h']);
      const sim = simulateShortTf({
        symbol,
        interval: spec.interval,
        candles: series.candles,
        funding: series.funding,
        startIdx: window.startIdx,
        endIdx: window.endIdx,
        strategy: hooks,
      });
      windowTrades.push(...sim.trades);
      windowSignals += sim.signalsPosted;
      windowBySymbol[symbol] = summarizeSim(sim, window.days);
    }
    const summary = extendedSummary(windowTrades, window.days, windowSignals);
    const positiveSymbols = countPositiveSymbols(windowBySymbol, spec.symbols);
    if (summary.netTotalMain > 0) positiveWindows++;
    windowResults.push({
      label: window.label,
      startIso: window.startIso,
      endIso: window.endIso,
      days: round(window.days, 4),
      summary,
      positiveSymbols,
      activeSymbols: spec.symbols.length,
    });
    oosTrades.push(...windowTrades);
    oosSignals += windowSignals;
  }

  const totalOosDays = windowResults.reduce((sum, w) => sum + w.days, 0);
  const oos = extendedSummary(oosTrades, totalOosDays, oosSignals);
  const promotion = computePromotion(
    spec,
    full,
    oos,
    positiveWindows,
    baseWindows.length,
    bySymbol,
  );

  return {
    id: spec.id,
    family: spec.family,
    interval: spec.interval,
    symbols: [...spec.symbols],
    nameZh: spec.nameZh,
    hypothesisZh: spec.hypothesisZh,
    ruleZh: spec.ruleZh,
    applicabilityZh: spec.applicabilityZh,
    execMode:
      spec.kind === 'breakout'
        ? spec.params.execMode
        : spec.kind === 'pullback'
          ? 'MAKER_LIMIT'
          : 'TAKER',
    params: spec.params,
    full,
    bySymbol,
    walkForward: {
      totalWindows: baseWindows.length,
      positiveWindows,
      oos,
      windows: windowResults,
    },
    promotion,
  };
}

function breakoutSpec(opts: {
  id: string;
  interval: UsedInterval;
  execMode: ExecMode;
  lookback: number;
  bbwMaxPct: number;
  atrPctMax: number;
  volumeRatioMin: number;
  takerShareMin: number;
  tradeSizeRatioMin: number;
  stopAtr: number;
  tp2R: number;
  maxHoldBars: number;
  nameZh: string;
}): Extract<CandidateSpec, { kind: 'breakout' }> {
  return {
    id: opts.id,
    kind: 'breakout',
    family: 'vol_squeeze_breakout',
    interval: opts.interval,
    symbols: [...DEV_SYMBOLS],
    nameZh: opts.nameZh,
    hypothesisZh:
      '低波动压缩后的放量主动流突破，代表新信息完成定价；挤压越紧、成交均额越异常，后续延续概率越高。',
    ruleZh:
      `BBW20 严格历史分位<=${opts.bbwMaxPct}%且ATR14严格历史分位<=${opts.atrPctMax}%；` +
      `收盘突破前${opts.lookback}根极值；` +
      `当前成交额/前20根均额>=${opts.volumeRatioMin}；单笔均额/前20根均额>=${opts.tradeSizeRatioMin}；` +
      `taker买额占比${opts.takerShareMin}/${(1 - opts.takerShareMin).toFixed(2)}；` +
      `最新严格已收盘1h必须满足EMA20/EMA50与突破方向同向（1h候选直接使用自身已收盘bar）；` +
      `止损${opts.stopAtr}ATR，TP1=1R平50%，TP2=${opts.tp2R}R，最长${opts.maxHoldBars}根；` +
      (opts.execMode === 'TAKER'
        ? '下一根开盘Taker追单。'
        : '在突破位挂Post-Only Maker回踩单，2根有效，严格穿透2bps才成交。'),
    applicabilityZh:
      opts.execMode === 'TAKER'
        ? '适合波动扩张刚启动、愿意承担16bps往返成本换取确定成交的突破环境。'
        : '适合突破后常有回踩、能接受GTX拒单与漏单的震荡上行/下行环境。',
    params: {
      breakoutLookback: opts.lookback,
      bbwMaxPct: opts.bbwMaxPct,
      atrPctMax: opts.atrPctMax,
      volumeRatioMin: opts.volumeRatioMin,
      takerShareMin: opts.takerShareMin,
      tradeSizeRatioMin: opts.tradeSizeRatioMin,
      stopAtr: opts.stopAtr,
      tp1R: 1,
      tp2R: opts.tp2R,
      tp1Fraction: 0.5,
      maxHoldBars: opts.maxHoldBars,
      execMode: opts.execMode,
      limitTtlBars: 2,
      trailAfterR: 1,
      trailLockR: 0.1,
    },
  };
}

function leadLagSpec(opts: {
  id: string;
  interval: UsedInterval;
  symbols: ResearchSymbol[];
  lookback: number;
  volumeRatioMin: number;
  takerShareMin: number;
  returnLookbackBars: number;
  minExcessBps: number;
  maxHoldBars: number;
  nameZh: string;
}): Extract<CandidateSpec, { kind: 'lead_lag' }> {
  return {
    id: opts.id,
    kind: 'lead_lag',
    family: 'btc_lead_lag',
    interval: opts.interval,
    symbols: opts.symbols,
    nameZh: opts.nameZh,
    hypothesisZh:
      'BTC 放量主动流突破代表大盘信息先到，ETH/SOL 尚未完全补涨或补跌时存在短暂传导窗口。',
    ruleZh:
      `仅当同一bar.time的BTC收盘突破前${opts.lookback}根极值、成交额>=前20均额${opts.volumeRatioMin}倍、` +
      `taker失衡${opts.takerShareMin}/${(1 - opts.takerShareMin).toFixed(2)}；` +
      `BTC与跟随币${opts.returnLookbackBars}根收益差>=${opts.minExcessBps}bps且跟随币当根同向；` +
      `Taker下一根开盘入场，止损1.2ATR，TP1=1R平50%，TP2=1.8R，最长${opts.maxHoldBars}根。`,
    applicabilityZh:
      '适合BTC主导方向、ETH/SOL尚未同步的高流动性时段；若跟随币已先动或BTC脉冲无扩散，应避免追单。',
    params: {
      breakoutLookback: opts.lookback,
      volumeRatioMin: opts.volumeRatioMin,
      takerShareMin: opts.takerShareMin,
      returnLookbackBars: opts.returnLookbackBars,
      minExcessBps: opts.minExcessBps,
      stopAtr: 1.2,
      tp1R: 1,
      tp2R: 1.8,
      tp1Fraction: 0.5,
      maxHoldBars: opts.maxHoldBars,
    },
  };
}

function residualSpec(opts: {
  id: string;
  interval: UsedInterval;
  symbols: ResearchSymbol[];
  returnBars: number;
  betaLookback: number;
  zLookback: number;
  zEntry: number;
  minResidualAtr: number;
  stopAtr: number;
  tp2R: number;
  maxHoldBars: number;
  nameZh: string;
}): Extract<CandidateSpec, { kind: 'residual' }> {
  return {
    id: opts.id,
    kind: 'residual',
    family: 'residual_mean_reversion',
    interval: opts.interval,
    symbols: opts.symbols,
    nameZh: opts.nameZh,
    hypothesisZh:
      'ETH或SOL相对BTC的Beta调整残差短期过度偏离后，跨币种相对价值资金会推动残差回归。',
    ruleZh:
      `以过去${opts.betaLookback}根收益滚动估Beta；计算${opts.returnBars}根累计残差；` +
      `相对过去${opts.zLookback}根残差均值/标准差的Z>=${opts.zEntry}做空目标币、<=-${opts.zEntry}做多；` +
      `要求残差绝对幅度>=${opts.minResidualAtr}ATR；止损${opts.stopAtr}ATR，TP1=0.75R平50%，TP2=${opts.tp2R}R，` +
      `最长${opts.maxHoldBars}根，Taker下一根开盘入场。`,
    applicabilityZh:
      '适合BTC横盘或温和趋势、ETH/SOL出现可解释的相对错价；若BTC自身单边失速或残差由基本面重定价驱动，不宜硬做回归。',
    params: {
      returnBars: opts.returnBars,
      betaLookback: opts.betaLookback,
      zLookback: opts.zLookback,
      zEntry: opts.zEntry,
      minResidualAtr: opts.minResidualAtr,
      stopAtr: opts.stopAtr,
      tp1R: 0.75,
      tp2R: opts.tp2R,
      tp1Fraction: 0.5,
      maxHoldBars: opts.maxHoldBars,
    },
  };
}

function seasonalMomentumSpec(opts: {
  id: string;
  hours: number[];
  returnLookbackBars: number;
  minMoveAtr: number;
  maxHoldBars: number;
  nameZh: string;
  applicabilityZh: string;
}): Extract<CandidateSpec, { kind: 'seasonal_momentum' }> {
  return {
    id: opts.id,
    kind: 'seasonal_momentum',
    family: 'intraday_funding',
    interval: '1h',
    symbols: [...DEV_SYMBOLS],
    nameZh: opts.nameZh,
    hypothesisZh:
      '固定UTC时段存在稳定的流动性迁移；开盘前后已有方向性脉冲时，做多波动扩散而非无条件赌方向。',
    ruleZh:
      `仅在UTC收盘小时${opts.hours.join('/')}扫描；过去${opts.returnLookbackBars}小时绝对动量>=${opts.minMoveAtr}ATR且当根同向；` +
      `Taker下一根开盘顺动量入场，止损1.2ATR，TP1=1R平50%，TP2=1.8R，最长${opts.maxHoldBars}根。`,
    applicabilityZh: opts.applicabilityZh,
    params: {
      entryUtcHours: opts.hours,
      returnLookbackBars: opts.returnLookbackBars,
      minMoveAtr: opts.minMoveAtr,
      stopAtr: 1.2,
      tp1R: 1,
      tp2R: 1.8,
      tp1Fraction: 0.5,
      maxHoldBars: opts.maxHoldBars,
    },
  };
}

function fundingFadeSpec(): Extract<CandidateSpec, { kind: 'funding_fade' }> {
  return {
    id: 'FUND_1H_EXTREME_FADE',
    kind: 'funding_fade',
    family: 'intraday_funding',
    interval: '1h',
    symbols: [...DEV_SYMBOLS],
    nameZh: '1h 资金费结算点极端拥挤反转',
    hypothesisZh:
      '8小时结算点前价格与资金费同向拥挤时，结算后的仓位出清可能制造短时反转。',
    ruleZh:
      '仅在UTC收盘00/08/16扫描；最新已结算资金费绝对值>=1.5bps；过去3小时价格沿资金费方向移动>=0.5ATR；' +
      '结算后反向Taker入场，止损1.2ATR，TP1=0.75R平50%，TP2=1.5R，最长8根。',
    applicabilityZh:
      '适合资金费显著拥挤、价格已出现方向性透支的结算窗口；正常1bps资金费与无脉冲环境不交易。',
    params: {
      settlementUtcHours: [0, 8, 16],
      fundingThresholdBps: 1.5,
      returnLookbackBars: 3,
      minMoveAtr: 0.5,
      stopAtr: 1.2,
      tp1R: 0.75,
      tp2R: 1.5,
      tp1Fraction: 0.5,
      maxHoldBars: 8,
    },
  };
}

function pullbackSpec(opts: {
  id: string;
  interval: UsedInterval;
  maxHoldBars: number;
  shallowPullbackAtr: number;
  nameZh: string;
}): Extract<CandidateSpec, { kind: 'pullback' }> {
  return {
    id: opts.id,
    kind: 'pullback',
    family: 'htf_momentum_pullback',
    interval: opts.interval,
    symbols: [...DEV_SYMBOLS],
    nameZh: opts.nameZh,
    hypothesisZh:
      '已收盘1h强脉冲确认日内方向后，低周期浅回踩提供更优入场价；Maker可降低追单滑点，但必须承受漏单。',
    ruleZh:
      `最新严格已收盘1h bar相对3根前移动>=1.0ATR1h，且1h与当前低周期均站上/跌破EMA20；` +
      `在低周期收盘价回撤${opts.shallowPullbackAtr}ATR处挂Post-Only Maker限价，2根有效，严格穿透2bps成交；` +
      `止损1.1ATR低周期，TP1=1R平50%，TP2=2R，最长${opts.maxHoldBars}根；1R后移动止损锁0.1R。`,
    applicabilityZh:
      '适合1h趋势清晰但低周期不追高/不追低的趋势回踩环境；若行情连续逼空或逼多、限价长期不成交，应接受低参与率。',
    params: {
      htfImpulseBars: 3,
      impulseAtrMin: 1,
      shallowPullbackAtr: opts.shallowPullbackAtr,
      stopAtr: 1.1,
      tp1R: 1,
      tp2R: 2,
      tp1Fraction: 0.5,
      maxHoldBars: opts.maxHoldBars,
      limitTtlBars: 2,
      trailAfterR: 1,
      trailLockR: 0.1,
    },
  };
}

function buildCandidateSpecs(): CandidateSpec[] {
  const specs: CandidateSpec[] = [
    breakoutSpec({
      id: 'BRK_15M_SQ16_TAKER',
      interval: '15m',
      execMode: 'TAKER',
      lookback: 16,
      bbwMaxPct: 35,
      atrPctMax: 55,
      volumeRatioMin: 1.4,
      takerShareMin: 0.58,
      tradeSizeRatioMin: 1.25,
      stopAtr: 1.25,
      tp2R: 2,
      maxHoldBars: 48,
      nameZh: '15m 挤压放量突破 Taker',
    }),
    breakoutSpec({
      id: 'BRK_15M_SQ16_MAKER',
      interval: '15m',
      execMode: 'MAKER_LIMIT',
      lookback: 16,
      bbwMaxPct: 35,
      atrPctMax: 55,
      volumeRatioMin: 1.4,
      takerShareMin: 0.58,
      tradeSizeRatioMin: 1.25,
      stopAtr: 1.15,
      tp2R: 2,
      maxHoldBars: 48,
      nameZh: '15m 挤压突破回踩 Maker',
    }),
    breakoutSpec({
      id: 'BRK_30M_SQ12_TAKER',
      interval: '30m',
      execMode: 'TAKER',
      lookback: 12,
      bbwMaxPct: 35,
      atrPctMax: 55,
      volumeRatioMin: 1.35,
      takerShareMin: 0.58,
      tradeSizeRatioMin: 1.2,
      stopAtr: 1.2,
      tp2R: 2.2,
      maxHoldBars: 24,
      nameZh: '30m 挤压放量突破 Taker',
    }),
    breakoutSpec({
      id: 'BRK_30M_SQ12_MAKER',
      interval: '30m',
      execMode: 'MAKER_LIMIT',
      lookback: 12,
      bbwMaxPct: 35,
      atrPctMax: 55,
      volumeRatioMin: 1.35,
      takerShareMin: 0.58,
      tradeSizeRatioMin: 1.2,
      stopAtr: 1.15,
      tp2R: 2.2,
      maxHoldBars: 24,
      nameZh: '30m 挤压突破回踩 Maker',
    }),
    breakoutSpec({
      id: 'BRK_1H_FLOW24_TAKER',
      interval: '1h',
      execMode: 'TAKER',
      lookback: 24,
      bbwMaxPct: 45,
      atrPctMax: 60,
      volumeRatioMin: 1.3,
      takerShareMin: 0.58,
      tradeSizeRatioMin: 1.15,
      stopAtr: 1.5,
      tp2R: 2.2,
      maxHoldBars: 18,
      nameZh: '1h 主动流挤压突破 Taker',
    }),
    breakoutSpec({
      id: 'BRK_1H_FLOW24_MAKER',
      interval: '1h',
      execMode: 'MAKER_LIMIT',
      lookback: 24,
      bbwMaxPct: 45,
      atrPctMax: 60,
      volumeRatioMin: 1.3,
      takerShareMin: 0.58,
      tradeSizeRatioMin: 1.15,
      stopAtr: 1.4,
      tp2R: 2.2,
      maxHoldBars: 18,
      nameZh: '1h 主动流突破回踩 Maker',
    }),
    leadLagSpec({
      id: 'LL_15M_BTC_ETH',
      interval: '15m',
      symbols: ['ETHUSDT'],
      lookback: 16,
      volumeRatioMin: 1.35,
      takerShareMin: 0.58,
      returnLookbackBars: 3,
      minExcessBps: 15,
      maxHoldBars: 48,
      nameZh: '15m BTC→ETH 领涨滞后',
    }),
    leadLagSpec({
      id: 'LL_15M_BTC_SOL',
      interval: '15m',
      symbols: ['SOLUSDT'],
      lookback: 16,
      volumeRatioMin: 1.35,
      takerShareMin: 0.58,
      returnLookbackBars: 3,
      minExcessBps: 20,
      maxHoldBars: 48,
      nameZh: '15m BTC→SOL 领涨滞后',
    }),
    leadLagSpec({
      id: 'LL_30M_BTC_ETH_SOL',
      interval: '30m',
      symbols: ['ETHUSDT', 'SOLUSDT'],
      lookback: 12,
      volumeRatioMin: 1.35,
      takerShareMin: 0.58,
      returnLookbackBars: 3,
      minExcessBps: 25,
      maxHoldBars: 24,
      nameZh: '30m BTC→ETH/SOL 传导',
    }),
    leadLagSpec({
      id: 'LL_1H_BTC_ETH_SOL',
      interval: '1h',
      symbols: ['ETHUSDT', 'SOLUSDT'],
      lookback: 24,
      volumeRatioMin: 1.3,
      takerShareMin: 0.57,
      returnLookbackBars: 3,
      minExcessBps: 35,
      maxHoldBars: 12,
      nameZh: '1h BTC→ETH/SOL 传导',
    }),
    residualSpec({
      id: 'RES_15M_ETH_BTC',
      interval: '15m',
      symbols: ['ETHUSDT'],
      returnBars: 3,
      betaLookback: 96,
      zLookback: 96,
      zEntry: 2,
      minResidualAtr: 0.6,
      stopAtr: 1.5,
      tp2R: 1.5,
      maxHoldBars: 48,
      nameZh: '15m ETH/BTC 残差回归',
    }),
    residualSpec({
      id: 'RES_15M_SOL_BTC',
      interval: '15m',
      symbols: ['SOLUSDT'],
      returnBars: 3,
      betaLookback: 96,
      zLookback: 96,
      zEntry: 2.1,
      minResidualAtr: 0.7,
      stopAtr: 1.5,
      tp2R: 1.5,
      maxHoldBars: 48,
      nameZh: '15m SOL/BTC 残差回归',
    }),
    residualSpec({
      id: 'RES_30M_ETH_SOL_BTC',
      interval: '30m',
      symbols: ['ETHUSDT', 'SOLUSDT'],
      returnBars: 3,
      betaLookback: 64,
      zLookback: 64,
      zEntry: 2,
      minResidualAtr: 0.65,
      stopAtr: 1.4,
      tp2R: 1.5,
      maxHoldBars: 24,
      nameZh: '30m ETH/SOL 对BTC残差回归',
    }),
    residualSpec({
      id: 'RES_1H_ETH_BTC',
      interval: '1h',
      symbols: ['ETHUSDT'],
      returnBars: 2,
      betaLookback: 72,
      zLookback: 72,
      zEntry: 2,
      minResidualAtr: 0.65,
      stopAtr: 1.5,
      tp2R: 1.5,
      maxHoldBars: 12,
      nameZh: '1h ETH/BTC 残差回归',
    }),
    seasonalMomentumSpec({
      id: 'SEA_ASIA_OPEN_1H_MOM',
      hours: [0],
      returnLookbackBars: 4,
      minMoveAtr: 0.65,
      maxHoldBars: 8,
      nameZh: '1h 亚洲开盘动量',
      applicabilityZh:
        '适合亚洲时段流动性接管且前4小时已出现明确方向的交易日；若0点前价格仍压缩，则策略应空仓等待。',
    }),
    seasonalMomentumSpec({
      id: 'SEA_US_OPEN_1H_MOM',
      hours: [13],
      returnLookbackBars: 4,
      minMoveAtr: 0.65,
      maxHoldBars: 8,
      nameZh: '1h 美股开盘动量',
      applicabilityZh:
        '适合13:00 UTC美股开盘前后波动扩张、且亚欧盘已先行选择方向的交易日；适合作为日内动量补充而非全天常驻。',
    }),
    fundingFadeSpec(),
    pullbackSpec({
      id: 'PULL_15M_1H_IMPULSE_MAKER',
      interval: '15m',
      maxHoldBars: 48,
      shallowPullbackAtr: 0.35,
      nameZh: '15m 1h脉冲浅回踩 Maker',
    }),
    pullbackSpec({
      id: 'PULL_30M_1H_IMPULSE_MAKER',
      interval: '30m',
      maxHoldBars: 24,
      shallowPullbackAtr: 0.3,
      nameZh: '30m 1h脉冲浅回踩 Maker',
    }),
  ];

  if (specs.length < 12 || specs.length > 20) {
    throw new Error(`Candidate count must be 12..20, got ${specs.length}`);
  }
  const ids = new Set(specs.map((s) => s.id));
  if (ids.size !== specs.length) throw new Error('Duplicate candidate ID');
  return specs;
}

function buildFiveMinuteProbes(): CandidateSpec[] {
  const breakout = breakoutSpec({
    id: 'PROBE_5M_BREAKOUT_TAKER',
    interval: '5m',
    execMode: 'TAKER',
    lookback: 12,
    bbwMaxPct: 30,
    atrPctMax: 50,
    volumeRatioMin: 1.4,
    takerShareMin: 0.6,
    tradeSizeRatioMin: 1.2,
    stopAtr: 1.2,
    tp2R: 1.8,
    maxHoldBars: 24,
    nameZh: '5m 成本上限探针：挤压突破',
  });
  const leadLag = leadLagSpec({
    id: 'PROBE_5M_BTC_LEAD_ETH_SOL',
    interval: '5m',
    symbols: ['ETHUSDT', 'SOLUSDT'],
    lookback: 24,
    volumeRatioMin: 1.4,
    takerShareMin: 0.6,
    returnLookbackBars: 3,
    minExcessBps: 12,
    maxHoldBars: 24,
    nameZh: '5m 成本上限探针：BTC传导',
  });
  const pullback = pullbackSpec({
    id: 'PROBE_5M_PULLBACK_MAKER',
    interval: '5m',
    maxHoldBars: 36,
    shallowPullbackAtr: 0.3,
    nameZh: '5m 成本上限探针：1h脉冲回踩',
  });
  return [breakout, leadLag, pullback];
}

function evaluateFiveMinuteProbe(
  spec: CandidateSpec,
  bundles: Record<'5m' | '15m' | '30m' | '1h', IntervalBundle>,
): FiveMinuteProbeResult {
  const result = evaluateCandidate(spec, bundles);
  const medianAtrBpsBySymbol: Record<string, number> = {};
  for (const symbol of spec.symbols) {
    const series = bundles['5m'].series[symbol];
    const values: number[] = [];
    for (let i = 20; i < series.candles.length; i++) {
      const atr = atrAt(series, i);
      if (atr > 0) values.push((atr / series.candles[i].close) * 10_000);
    }
    medianAtrBpsBySymbol[symbol] = round(median(values), 2);
  }
  return {
    id: result.id,
    nameZh: result.nameZh,
    interval: '5m',
    symbols: result.symbols,
    ruleZh: result.ruleZh,
    full: result.full,
    bySymbol: result.bySymbol,
    walkForward: result.walkForward,
    costCap: {
      medianAtrBpsBySymbol,
      mainRoundTripCostBps: result.execMode === 'TAKER' ? 16 : 8,
      stressRoundTripCostBps: result.execMode === 'TAKER' ? 24 : 13,
      taker16RoundTripCostBps: 16,
    },
  };
}

const FAMILY_LABEL: Record<Family, string> = {
  vol_squeeze_breakout: '波动压缩突破',
  btc_lead_lag: 'BTC 领涨滞后',
  residual_mean_reversion: '相对强弱残差回归',
  intraday_funding: '日内时段与资金费',
  htf_momentum_pullback: '1h脉冲→低周期回踩',
};

function fmtSignedPct(v: number, digits = 2): string {
  if (!Number.isFinite(v)) return '-';
  return `${v > 0 ? '+' : ''}${v.toFixed(digits)}%`;
}

function fmtNum(v: number, digits = 2): string {
  return Number.isFinite(v) ? v.toFixed(digits) : '-';
}

function fmtSide(summary: ExtendedSummary): string {
  return `${summary.longTrades}/${fmtSignedPct(summary.longMeanMain)} · ${summary.shortTrades}/${fmtSignedPct(summary.shortMeanMain)}`;
}

function fmtSymbolCell(summary: ExtendedSummary | undefined): string {
  if (!summary || summary.trades === 0) return '0 / -';
  return `${summary.trades} / ${fmtSignedPct(summary.netMeanMain)} / PF ${fmtNum(summary.pfMain)}`;
}

function renderCandidateRule(result: CandidateResult): string[] {
  return [
    `- **周期与标的**：\`${result.interval}\`，\`${result.symbols.join(', ')}\`。`,
    `- **入场/过滤规则**：${result.ruleZh}`,
    `- **成本归因**：全样本平均毛收益 \`${fmtSignedPct(result.full.grossMeanPct, 3)}\`，平均费用 \`${fmtSignedPct(-result.full.avgFeeMainPct, 3)}\`，平均资金费 \`${fmtSignedPct(-result.full.avgFundingPct, 3)}\`。`,
    `- **执行成本口径**：Main/Stress/Taker16 分别为 \`${fmtSignedPct(result.full.netMeanMain)}\` / \`${fmtSignedPct(result.full.netMeanStress)}\` / \`${fmtSignedPct(result.full.netMeanTaker16)}\` 每笔。`,
    `- **频率与持仓**：全样本 \`${result.full.trades}\` 笔，\`${fmtNum(result.full.tradesPerWeek)}/周\`，中位 \`${fmtNum(result.full.medianHoldHours)}h\`。`,
    `- **WF OOS**：\`${result.walkForward.oos.trades}\` 笔，Main均值 \`${fmtSignedPct(result.walkForward.oos.netMeanMain)}\`，PF \`${fmtNum(result.walkForward.oos.pfMain)}\`，正窗 \`${result.walkForward.positiveWindows}/${result.walkForward.totalWindows}\`。`,
    `- **适用场景**：${result.applicabilityZh}`,
  ];
}

function renderMarkdownReport(
  results: readonly CandidateResult[],
  probes: readonly FiveMinuteProbeResult[],
  bundles: Record<'5m' | '15m' | '30m' | '1h', IntervalBundle>,
  generatedAt: string,
): string {
  const lines: string[] = [];
  const ranked = [...results].sort((a, b) => b.promotion.score - a.promotion.score);
  const top3 = ranked.slice(0, 3);
  const passed = ranked.filter((r) => r.promotion.passed);
  const best = passed[0] ?? top3[0];

  lines.push('# Track B：短周期动量、跨币种联动与时间季节性研究报告');
  lines.push('');
  lines.push(`- 生成时间：\`${generatedAt}\``);
  lines.push(`- 严格研发池：\`${DEV_SYMBOLS.join(', ')}\`；冻结盲测币未加载、未查看。`);
  lines.push('- 共享引擎：`work/chan-market/scripts/research/short-tf-engine.ts`；信号只使用已收盘 bar，Taker 在下一根开盘成交，Maker 使用严格穿透与 GTX 拒单模型。');
  lines.push('- 成本：Main 为 Taker 16bps 往返或 Maker 2bps入场/6bps止损；Stress 为 Taker 24bps 或 Maker 3bps入场/10bps止损；Taker16 对所有策略统一按16bps往返压力口径计算。');
  lines.push('- 资金费：按持仓区间内实际结算点精确计入；跨币种数据按 `bar.time` 精确匹配，高周期使用 `buildCausalHtfMap`。');
  lines.push('');

  lines.push('## 一、核心结论');
  lines.push('');
  if (best) {
    lines.push(
      `- ${passed.length === 0 ? '本轮没有通过全部硬门槛的正期望候选。' : `本轮有 ${passed.length} 个候选通过全部硬门槛。`}排序最高的${best.promotion.passed ? '晋级候选' : '观察候选'}为 \`${best.id}\`：全样本 ${best.full.trades} 笔、${fmtNum(best.full.tradesPerWeek)}/周、中位持仓 ${fmtNum(best.full.medianHoldHours)}h；Main/Stress/Taker16 每笔 ${fmtSignedPct(best.full.netMeanMain)} / ${fmtSignedPct(best.full.netMeanStress)} / ${fmtSignedPct(best.full.netMeanTaker16)}。WF OOS 每笔 ${fmtSignedPct(best.walkForward.oos.netMeanMain)}、PF ${fmtNum(best.walkForward.oos.pfMain)}、正窗 ${best.walkForward.positiveWindows}/${best.walkForward.totalWindows}。`,
    );
  }
  lines.push(`- 19 个固定候选中有 **${passed.length} 个**通过全部硬门槛；未通过者保留在 JSON 和附录，避免只报赢家。`);
  lines.push(`- 主排名按 WF OOS Stress 边际、PF、正窗率和标的广度计算；全样本只用于结构诊断，不用于单独选冠军。`);
  const familyStats = Object.keys(FAMILY_LABEL) as Family[];
  for (const family of familyStats) {
    const subset = ranked.filter((r) => r.family === family);
    const familyPassed = subset.filter((r) => r.promotion.passed).length;
    const familyBest = subset[0];
    if (familyBest) {
      lines.push(
        `- ${FAMILY_LABEL[family]}：${familyPassed}/${subset.length} 通过；家族最高分为 \`${familyBest.id}\`，OOS Main ${fmtSignedPct(familyBest.walkForward.oos.netMeanMain)}。`,
      );
    }
  }
  lines.push('');

  lines.push('## 二、失败机理摘要');
  lines.push('');
  const familyBest = (family: Family): CandidateResult | undefined =>
    ranked.find((r) => r.family === family);
  const breakoutBest = familyBest('vol_squeeze_breakout');
  const leadLagBest = familyBest('btc_lead_lag');
  const residualBest = familyBest('residual_mean_reversion');
  const intradayBest = familyBest('intraday_funding');
  const pullbackBest = familyBest('htf_momentum_pullback');
  if (breakoutBest) {
    lines.push(
      `- 双压缩突破最优者为 \`${breakoutBest.id}\`：平均毛收益 ${fmtSignedPct(breakoutBest.full.grossMeanPct, 3)}，费用 ${fmtSignedPct(-breakoutBest.full.avgFeeMainPct, 3)}，资金费 ${fmtSignedPct(-breakoutBest.full.avgFundingPct, 3)}。即使剔除成本，毛边际仍未转正，说明“压缩后追突破”在样本内更接近假突破。`,
    );
  }
  if (leadLagBest) {
    lines.push(
      `- BTC传导最优者为 \`${leadLagBest.id}\`：平均毛收益 ${fmtSignedPct(leadLagBest.full.grossMeanPct, 3)}。BTC 同bar突破后，ETH/SOL 的滞后补涨并未形成稳定正边际，反而更像短期过度反应后的回吐。`,
    );
  }
  if (residualBest) {
    lines.push(
      `- 残差回归最优者为 \`${residualBest.id}\`：平均毛收益 ${fmtSignedPct(residualBest.full.grossMeanPct, 3)}。高换手与负毛边际叠加后，Main/Stress 均无生存空间。`,
    );
  }
  if (intradayBest) {
    lines.push(
      `- 时段/资金费最优者为 \`${intradayBest.id}\`：平均毛收益 ${fmtSignedPct(intradayBest.full.grossMeanPct, 3)}。固定UTC窗口的方向漂移不稳定，结算点拥挤反转也未覆盖交易成本。`,
    );
  }
  if (pullbackBest) {
    lines.push(
      `- 1h脉冲回踩最优者为 \`${pullbackBest.id}\`：平均毛收益 ${fmtSignedPct(pullbackBest.full.grossMeanPct, 3)}，费用 ${fmtSignedPct(-pullbackBest.full.avgFeeMainPct, 3)}。毛边际接近盈亏平衡，但 Maker 入场后仍需承担止损与频繁交易成本，最终为负。`,
    );
  }
  lines.push('- 因此本轮不是“成本略高导致利润变薄”，而是多数信号在成本前就没有正期望；没有通过调小止损或放宽目标来人为制造正收益。');
  lines.push('');

  lines.push('## 三、全候选总览');
  lines.push('');
  lines.push('| 排名 | 策略 ID | 家族 | 周期/标的 | 笔数 | 周频 | 中位h | Main/笔 | Stress/笔 | Taker16/笔 | PF | ExTop5 | 正标 | WF正窗 | OOS Main | OOS PF | 裁决 |');
  lines.push('| ---: | :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |');
  ranked.forEach((r, idx) => {
    const verdict = r.promotion.passed ? '晋级' : '未过门槛';
    lines.push(
      `| ${idx + 1} | \`${r.id}\` | ${FAMILY_LABEL[r.family]} | ${r.interval}/${r.symbols.map((s) => s.replace('USDT', '')).join('+')} | ${r.full.trades} | ${fmtNum(r.full.tradesPerWeek)} | ${fmtNum(r.full.medianHoldHours)} | **${fmtSignedPct(r.full.netMeanMain)}** | ${fmtSignedPct(r.full.netMeanStress)} | ${fmtSignedPct(r.full.netMeanTaker16)} | ${fmtNum(r.full.pfMain)} | ${fmtSignedPct(r.full.exTop5MeanMainExact)} | ${r.promotion.activePositiveSymbols}/${r.promotion.activeSymbols} | ${r.walkForward.positiveWindows}/${r.walkForward.totalWindows} | ${fmtSignedPct(r.walkForward.oos.netMeanMain)} | ${fmtNum(r.walkForward.oos.pfMain)} | ${verdict} |`,
    );
  });
  lines.push('');

  lines.push('## 四、按家族拆解');
  lines.push('');
  for (const family of familyStats) {
    const subset = ranked.filter((r) => r.family === family);
    lines.push(`### ${FAMILY_LABEL[family]}`);
    lines.push('');
    lines.push(subset[0]?.hypothesisZh ?? '');
    lines.push('');
    lines.push('| 策略 ID | 全样本笔/周频/中位h | Main/Stress | PF | ExTop5 | BTC / ETH / SOL | 多 / 空 | WF OOS | 失败项 |');
    lines.push('| :--- | :--- | :--- | ---: | ---: | :--- | :--- | :--- | :--- |');
    for (const r of subset) {
      const symCells = DEV_SYMBOLS.map((symbol) => `${symbol.replace('USDT', '')}: ${fmtSymbolCell(r.bySymbol[symbol])}`).join('<br>');
      const fail = r.promotion.passed ? '通过' : r.promotion.failures.join('；');
      lines.push(
        `| \`${r.id}\` | ${r.full.trades} / ${fmtNum(r.full.tradesPerWeek)} / ${fmtNum(r.full.medianHoldHours)} | ${fmtSignedPct(r.full.netMeanMain)} / ${fmtSignedPct(r.full.netMeanStress)} | ${fmtNum(r.full.pfMain)} | ${fmtSignedPct(r.full.exTop5MeanMainExact)} | ${symCells} | ${fmtSide(r.full)} | ${fmtSignedPct(r.walkForward.oos.netMeanMain)} / PF ${fmtNum(r.walkForward.oos.pfMain)} / ${r.walkForward.positiveWindows}-${r.walkForward.totalWindows} | ${fail} |`,
      );
    }
    const familyPassed = subset.filter((r) => r.promotion.passed).length;
    lines.push('');
    lines.push(
      familyPassed > 0
        ? `家族裁决：${familyPassed} 个候选通过硬门槛，可进入组合层再做相关性和容量约束。`
        : '家族裁决：本轮未通过硬门槛；该假设保留为失败证据，不进入下一阶段。',
    );
    lines.push('');
  }

  lines.push('## 五、Walk-Forward OOS 逐窗表');
  lines.push('');
  const maxWindows = Math.max(...results.map((r) => r.walkForward.windows.length));
  lines.push(`| 策略 ID | ${Array.from({ length: maxWindows }, (_, i) => `W${i + 1}`).join(' | ')} | OOS Main / PF / 正窗 |`);
  lines.push(`| :--- | ${Array.from({ length: maxWindows }, () => '---:').join(' | ')} | :--- |`);
  for (const r of results) {
    const cells: string[] = [];
    for (let i = 0; i < maxWindows; i++) {
      const w = r.walkForward.windows[i];
      cells.push(w ? `${fmtSignedPct(w.summary.netMeanMain)} (${w.summary.trades})` : '-');
    }
    lines.push(
      `| \`${r.id}\` | ${cells.join(' | ')} | ${fmtSignedPct(r.walkForward.oos.netMeanMain)} / ${fmtNum(r.walkForward.oos.pfMain)} / ${r.walkForward.positiveWindows}-${r.walkForward.totalWindows} |`,
    );
  }
  lines.push('');
  lines.push('逐窗单元格为 OOS 每笔 Main 净均值（括号内为交易数），不是总收益；这样做避免窗口长度差异扭曲排序。');
  lines.push('');

  lines.push(
    passed.length >= 3
      ? '## 六、前 3 名晋级候选精确规则'
      : '## 六、前 3 名观察候选精确规则（不足 3 个通过硬门槛）',
  );
  lines.push('');
  if (passed.length < 3) {
    lines.push(
      `本轮只有 **${passed.length} 个**候选通过全部硬门槛。下列前三名仅按 OOS Stress 边际排序，用于说明“最接近可用”的失败方向，**不构成正期望推荐**。`,
    );
    lines.push('');
  }
  top3.forEach((r, idx) => {
    const status = r.promotion.passed ? '晋级候选' : '未晋级观察候选';
    lines.push(`### ${idx + 1}. \`${r.id}\`：${r.nameZh}（${status}）`);
    lines.push('');
    lines.push(...renderCandidateRule(r));
    lines.push('');
    lines.push(`全样本分币种：${DEV_SYMBOLS.map((symbol) => `${symbol} ${fmtSymbolCell(r.bySymbol[symbol])}`).join('；')}。`);
    lines.push('');
    lines.push('| WF窗口 | 日期 | 笔数 | Main/笔 | Stress/笔 | Taker16/笔 | PF | 正标的 |');
    lines.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const w of r.walkForward.windows) {
      lines.push(
        `| ${w.label} | ${w.startIso}..${w.endIso} | ${w.summary.trades} | ${fmtSignedPct(w.summary.netMeanMain)} | ${fmtSignedPct(w.summary.netMeanStress)} | ${fmtSignedPct(w.summary.netMeanTaker16)} | ${fmtNum(w.summary.pfMain)} | ${w.positiveSymbols}/${w.activeSymbols} |`,
      );
    }
    lines.push('');
  });

  lines.push('## 七、5m 成本上限探针');
  lines.push('');
  lines.push('| 探针 | 标的 | 5m中位ATR | 往返成本(Main/Stress/Taker16) | 全样本笔/周频/中位h | Main/Stress/Taker16 | PF | WF OOS Main/PF | 结论 |');
  lines.push('| :--- | :--- | :--- | :--- | :--- | :--- | ---: | :--- | :--- |');
  for (const p of probes) {
    const atrText = Object.entries(p.costCap.medianAtrBpsBySymbol)
      .map(([symbol, bps]) => `${symbol.replace('USDT', '')} ${bps}bps`)
      .join(' / ');
    const costText = `${p.costCap.mainRoundTripCostBps}/${p.costCap.stressRoundTripCostBps}/${p.costCap.taker16RoundTripCostBps}bps`;
    const verdict =
      p.full.netMeanStress > 0 && p.walkForward.oos.netMeanStress > 0
        ? '成本后仍存活，可做小仓观察'
        : '成本吞噬边际，5m不晋级';
    lines.push(
      `| \`${p.id}\` | ${p.symbols.map((s) => s.replace('USDT', '')).join('+')} | ${atrText} | ${costText} | ${p.full.trades} / ${fmtNum(p.full.tradesPerWeek)} / ${fmtNum(p.full.medianHoldHours)} | ${fmtSignedPct(p.full.netMeanMain)} / ${fmtSignedPct(p.full.netMeanStress)} / ${fmtSignedPct(p.full.netMeanTaker16)} | ${fmtNum(p.full.pfMain)} | ${fmtSignedPct(p.walkForward.oos.netMeanMain)} / ${fmtNum(p.walkForward.oos.pfMain)} | ${verdict} |`,
    );
  }
  lines.push('');
  lines.push('5m 探针只用于回答“成本上限是否允许继续研究”，不参与19个主候选排名。');
  lines.push('');

  lines.push('## 八、数据审计与零作弊检查');
  lines.push('');
  lines.push('| 周期 | 日期范围 | 各币bars | gaps | 精确时间戳对齐 | 加载标的 |');
  lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |');
  for (const tf of ['5m', '15m', '30m', '1h'] as const) {
    const a = bundles[tf].audit;
    const bars = DEV_SYMBOLS.map((s) => `${s.replace('USDT', '')}:${a.barsBySymbol[s]}`).join(' / ');
    const gaps = DEV_SYMBOLS.map((s) => `${s.replace('USDT', '')}:${a.gapsBySymbol[s]}`).join(' / ');
    lines.push(
      `| ${tf} | ${a.firstIso}..${a.lastIso} | ${bars} | ${gaps} | ${a.exactTimestampAlignment ? '是' : '否'} | ${a.loadedSymbols.join(', ')} |`,
    );
  }
  lines.push('');
  lines.push('- 所有候选在信号bar收盘后计算，Taker在下一bar开盘成交；Maker只允许在后续bar严格穿透限价成交。');
  lines.push('- 跨币种读取使用同周期精确 `bar.time` 映射；1h→15m/30m/5m 使用共享 `buildCausalHtfMap`，只允许严格已收盘HTF。');
  lines.push('- 指标均为因果滚动或严格历史分位；未使用未来bar、未用未来极值、未在窗口内重估参数。');
  lines.push('- 脚本没有读取或写入冻结盲测币数据，也没有修改共享引擎或生产代码。');
  lines.push('');

  lines.push('## 九、失败假设与边界');
  lines.push('');
  const failed = ranked.filter((r) => !r.promotion.passed);
  if (failed.length === 0) {
    lines.push('- 本轮全部候选通过硬门槛；仍需用冻结币盲测和真实盘口队列验证，不能直接视为可实盘。');
  } else {
    for (const r of failed.slice(0, 10)) {
      lines.push(`- \`${r.id}\`：${r.promotion.failures.join('；')}。`);
    }
  }
  lines.push('');
  lines.push('- 本研究没有订单簿深度、队列位置、借币/保证金变化、交易所限频与真实滑点分布；Maker成交仍是保守近似，不等于实盘可得。');
  lines.push('- 15m/30m仅约2年数据，1h约5年；样本内经济结构变化仍可能使WF外推失效。');
  lines.push('- 同族候选共享信号与持仓，组合层必须先做相关性、同时持仓上限和名义敞口约束，不能把单策略回测收益简单相加。');
  lines.push('- 冻结盲测币应在规则完全冻结后一次性运行；本报告没有用盲测币做任何筛选。');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const generatedAt = new Date().toISOString();
  console.log(`[Track B] Strict DEV-only load: ${DEV_SYMBOLS.join(', ')}`);

  const bundles = {
    '5m': await loadIntervalBundle('5m'),
    '15m': await loadIntervalBundle('15m'),
    '30m': await loadIntervalBundle('30m'),
    '1h': await loadIntervalBundle('1h'),
  } as Record<'5m' | '15m' | '30m' | '1h', IntervalBundle>;

  for (const tf of ['5m', '15m', '30m', '1h'] as const) {
    const a = bundles[tf].audit;
    console.log(
      `[Audit] ${tf}: ${a.firstIso}..${a.lastIso}, exact=${a.exactTimestampAlignment}, gaps=${Object.values(a.gapsBySymbol).join('/')}`,
    );
  }

  const specs = buildCandidateSpecs();
  const results: CandidateResult[] = [];
  for (const spec of specs) {
    const result = evaluateCandidate(spec, bundles);
    results.push(result);
    console.log(
      `[${spec.family}] ${spec.id.padEnd(30)} n=${String(result.full.trades).padStart(4)} ` +
      `wk=${fmtNum(result.full.tradesPerWeek)} hold=${fmtNum(result.full.medianHoldHours)}h ` +
      `main=${fmtSignedPct(result.full.netMeanMain)} stress=${fmtSignedPct(result.full.netMeanStress)} ` +
      `OOS=${fmtSignedPct(result.walkForward.oos.netMeanMain)} PF=${fmtNum(result.walkForward.oos.pfMain)} ` +
      `WF=${result.walkForward.positiveWindows}/${result.walkForward.totalWindows} pass=${result.promotion.passed}`,
    );
  }

  const probes = buildFiveMinuteProbes().map((spec) => evaluateFiveMinuteProbe(spec, bundles));
  for (const probe of probes) {
    console.log(
      `[5m probe] ${probe.id.padEnd(30)} n=${probe.full.trades} main=${fmtSignedPct(probe.full.netMeanMain)} ` +
      `stress=${fmtSignedPct(probe.full.netMeanStress)} OOS=${fmtSignedPct(probe.walkForward.oos.netMeanMain)}`,
    );
  }

  const ranked = [...results].sort((a, b) => b.promotion.score - a.promotion.score);
  const top3 = ranked.slice(0, 3);
  const familyBreakdown = (Object.keys(FAMILY_LABEL) as Family[]).map((family) => {
    const subset = ranked.filter((r) => r.family === family);
    return {
      family,
      labelZh: FAMILY_LABEL[family],
      candidateCount: subset.length,
      passedCount: subset.filter((r) => r.promotion.passed).length,
      bestCandidateId: subset[0]?.id ?? null,
      bestScore: subset[0]?.promotion.score ?? 0,
    };
  });

  await mkdir(RESEARCH_RESULTS_DIR, { recursive: true });
  const payload = {
    schema: 'short-tf-track-b-mom-xsec-v1',
    generatedAt,
    scope: {
      devSymbols: [...DEV_SYMBOLS],
      forbiddenBlindSymbolsLoaded: false,
      productionCodeModified: false,
      sharedEngine:
        'work/chan-market/scripts/research/short-tf-engine.ts',
      candidateCount: results.length,
      fiveMinuteProbeCount: probes.length,
    },
    dataAudit: {
      '5m': bundles['5m'].audit,
      '15m': bundles['15m'].audit,
      '30m': bundles['30m'].audit,
      '1h': bundles['1h'].audit,
    },
    hardGates: {
      minTrades: 30,
      minTradesPerWeek: 3,
      medianHoldHours: [1, 18],
      minOosTrades: 20,
      minOosPfMain: 1.15,
      minPositiveWindowShare: 2 / 3,
      requireStressPositive: true,
      requireExTop5Positive: true,
    },
    rankingMethod:
      'OOS Stress edge per trade * PF factor * positive-window factor * symbol-breadth factor; hard gates are reported separately.',
    top3: top3.map((r) => ({
      id: r.id,
      score: r.promotion.score,
      passed: r.promotion.passed,
      ruleZh: r.ruleZh,
    })),
    familyBreakdown,
    candidates: results,
    fiveMinuteProbes: probes,
  };

  const md = renderMarkdownReport(results, probes, bundles, generatedAt);
  await Promise.all([
    writeFile(OUT_JSON, `${JSON.stringify(payload, null, 2)}\n`, 'utf8'),
    writeFile(OUT_MD, md, 'utf8'),
  ]);

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
  console.log(`[Track B] Completed in ${elapsedSec}s`);
  console.log(`[Track B] JSON -> ${OUT_JSON}`);
  console.log(`[Track B] MD   -> ${OUT_MD}`);
}

main().catch((error) => {
  console.error('[Track B] Fatal error:', error);
  process.exit(1);
});
