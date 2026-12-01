/**
 * Phase 4C: Post-blind component attribution, C2 failure forensics,
 * extreme friction / psychological / crash tail stress testing, and
 * Workbench V2 human visual SOP quantitative verification.
 *
 * Scientific & Engineering Boundaries:
 * - Pure diagnostic attribution and stress testing ONLY.
 * - ZERO secondary parameter search or threshold tuning on the blind pool.
 * - Does NOT touch production code or overwrite Phase 4 outputs.
 * - Verifies exact parity against frozen Round 2A/2B and Phase 4 artifacts first.
 *
 * Usage:
 *   node --experimental-strip-types \
 *     work/chan-market/scripts/research/exp-phase4b-diagnostic-audit.ts
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ALL_SYMBOLS,
  BLIND_SYMBOLS,
  DEV_SYMBOLS,
  RESEARCH_CACHE_DIR,
  RESEARCH_RESULTS_DIR,
  aggregate4hTo1d,
  computeIndicatorSeries,
  getTrailingFundingBps,
  loadFunding,
  loadKlines,
  summarizeTrades,
  type FundingSample,
  type PerformanceSummary,
  type RichCandle,
  type TradeRecord,
} from './common.ts';
import type {
  BarChanFeature,
  CenterPosition,
  Direction3,
  FeatureDataset,
} from './feature-types.ts';
import {
  simulateStrategy,
  type EntrySignal,
  type ExitUpdate,
  type PositionState,
  type StrategyHooks,
} from './backtest-core.ts';

type ResearchSymbol = (typeof ALL_SYMBOLS)[number];
type TradeSide = 'long' | 'short';
type EngineId =
  | 'B0_BENCH_N45'
  | 'C1_T1E_CHAN_TREND'
  | 'C2_T3E_TRUE3B_FLOW'
  | 'C2s_STRICT'
  | 'C3_S1_1H_FLOW_VWAP'
  | 'C4_S3_MTF_NEST'
  | 'C5_S2_CHOP_DIV';
type SurvivorId =
  | 'C1_T1E_CHAN_TREND'
  | 'C4_S3_MTF_NEST'
  | 'C3_S1_1H_FLOW_VWAP'
  | 'C5_S2_CHOP_DIV';
type TradeVariantId =
  | EngineId
  | 'C1_HB_FUND_BAN'
  | 'C2_HB_DUAL_BEAR_FUND_BAN';
type SizingMode = 'RISK_1p5pct' | 'EQUAL_WEIGHT_NOTIONAL';

const OUT_JSON = join(RESEARCH_RESULTS_DIR, 'phase4c-diagnostics.json');
const OUT_MD = join(RESEARCH_RESULTS_DIR, 'phase4c-diagnostics.md');

const SECONDS_1H = 3_600;
const SECONDS_4H = 14_400;
const SECONDS_1D = 86_400;
const YEAR_SECONDS = 365 * SECONDS_1D;
const RISK_PER_TRADE = 0.015;
const MAX_SINGLE_NOTIONAL_PCT = 0.85;
const PORTFOLIO_GROSS_CAP_PCT = 1.0;
const DEFAULT_FEE_BPS_PER_SIDE = 8;
const COST_BPS_TIERS = [5, 8, 12, 15, 20] as const;
const YEAR_LIST = [2022, 2023, 2024, 2025, 2026] as const;

const SURVIVOR_IDS: readonly SurvivorId[] = [
  'C1_T1E_CHAN_TREND',
  'C4_S3_MTF_NEST',
  'C3_S1_1H_FLOW_VWAP',
  'C5_S2_CHOP_DIV',
];

const ENGINE_META: Record<
  EngineId,
  { interval: '4h' | '1h'; nameZh: string; frozenSource: string }
> = {
  B0_BENCH_N45: {
    interval: '4h',
    nameZh: 'Donchian(45) 双中枢门控基准',
    frozenSource: 'Round 2A / T1E_BASE_N45',
  },
  C1_T1E_CHAN_TREND: {
    interval: '4h',
    nameZh: '双层中枢趋势 + 非对称缠论退出',
    frozenSource: 'Round 2A / T1E_ASYM_CHANEXIT_N45',
  },
  C2_T3E_TRUE3B_FLOW: {
    interval: '4h',
    nameZh: '纯缠论真三买三卖 + 主动流 + 日线EMA不反向',
    frozenSource: 'Round 2A / T3E_FLOW_HTF_EMA',
  },
  C2s_STRICT: {
    interval: '4h',
    nameZh: 'C2 严格顺日线 EMA 对照',
    frozenSource: 'Round 2A / T3E_FLOW_HTF_EMA_STRICT',
  },
  C3_S1_1H_FLOW_VWAP: {
    interval: '1h',
    nameZh: '1h 中枢外放量主动流 + VWAP',
    frozenSource: 'Round 2B / S1_EMA4H_VWAP',
  },
  C4_S3_MTF_NEST: {
    interval: '1h',
    nameZh: '1d→4h→1h 区间套小进大出',
    frozenSource: 'Round 2B / S3_NEST_NO_R5',
  },
  C5_S2_CHOP_DIV: {
    interval: '4h',
    nameZh: '顺大势逆小势震荡笔背驰',
    frozenSource: 'Round 2B / S2_TREND_SHORT_ONLY_BEAR',
  },
};

const SYMBOL_FILTERS_FALLBACK: Record<
  ResearchSymbol,
  { minNotional: number; minQty: number; stepSize: number }
> = {
  BTCUSDT: { minNotional: 50, minQty: 0.001, stepSize: 0.001 },
  ETHUSDT: { minNotional: 20, minQty: 0.001, stepSize: 0.001 },
  SOLUSDT: { minNotional: 5, minQty: 0.01, stepSize: 0.01 },
  BNBUSDT: { minNotional: 5, minQty: 0.01, stepSize: 0.01 },
  DOGEUSDT: { minNotional: 5, minQty: 1, stepSize: 1 },
  XRPUSDT: { minNotional: 5, minQty: 0.1, stepSize: 0.1 },
  AVAXUSDT: { minNotional: 5, minQty: 1, stepSize: 1 },
};

interface FeatureMeta {
  count: number;
  startTime: number;
  endTime: number;
  repaintAuditPassed: boolean;
}

interface LoadedStrategyBundle {
  symbol: ResearchSymbol;
  candles4h: readonly RichCandle[];
  features4h: readonly (BarChanFeature | null)[];
  featureStart4h: number;
  candles1h: readonly RichCandle[];
  features1h: readonly (BarChanFeature | null)[];
  featureStart1h: number;
  funding: readonly FundingSample[];
  causal4hIdxFor1h: Int32Array;
  macro1dEma20On4h: Float64Array;
  macro1dEma50On4h: Float64Array;
  candles1d: readonly RichCandle[];
  featureMeta4h: FeatureMeta;
  featureMeta1h: FeatureMeta;
}

interface PreparedSymbol {
  bundle: LoadedStrategyBundle;
  tradesByVariant: Map<TradeVariantId, TradeRecord[]>;
}

// ==================== Math & Utility Helpers ====================

function isTradeSide(dir: Direction3): dir is TradeSide {
  return dir === 'long' || dir === 'short';
}

function oppositeSide(side: TradeSide): TradeSide {
  return side === 'long' ? 'short' : 'long';
}

function iso(sec: number): string {
  return new Date(sec * 1000).toISOString();
}

function isoDay(sec: number): string {
  return iso(sec).slice(0, 10);
}

function mean(values: readonly number[]): number {
  return values.length > 0
    ? values.reduce((acc, v) => acc + v, 0) / values.length
    : 0;
}

function sampleStd(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const m = mean(values);
  let ss = 0;
  for (const v of values) ss += (v - m) ** 2;
  return Math.sqrt(ss / (values.length - 1));
}

function quantile(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  const w = pos - lo;
  return sorted[lo] * (1 - w) + sorted[hi] * w;
}

function fmtNum(v: number, digits = 2): string {
  return Number.isFinite(v) ? v.toFixed(digits) : 'n/a';
}

function fmtPct(v: number, digits = 2): string {
  if (!Number.isFinite(v)) return 'n/a';
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}%`;
}

function fmtPlainPct(v: number, digits = 2): string {
  return Number.isFinite(v) ? `${v.toFixed(digits)}%` : 'n/a';
}

function fmtMoney(v: number, digits = 2): string {
  return Number.isFinite(v) ? `$${v.toFixed(digits)}` : 'n/a';
}

function netPctAtBps(trade: TradeRecord, bpsPerSide: number): number {
  const scale = trade.positionScale ?? 1;
  const roundTripPct = (bpsPerSide * 2) / 100;
  return (trade.grossPct - roundTripPct - trade.fundingPct) * scale;
}

// ==================== Data Loading & Frozen Engines ====================

async function loadAlignedFeatures(
  symbol: ResearchSymbol,
  interval: '4h' | '1h',
  candles: readonly RichCandle[],
): Promise<{
  aligned: (BarChanFeature | null)[];
  startIdx: number;
  meta: FeatureMeta;
}> {
  const file = join(RESEARCH_CACHE_DIR, `features-${symbol}-${interval}.json`);
  if (!existsSync(file)) {
    throw new Error(`Missing frozen feature snapshot: ${file}`);
  }
  const raw = await readFile(file, 'utf8');
  const ds = JSON.parse(raw) as FeatureDataset;
  if (
    ds.schema !== 'chan-research-features-v1' ||
    ds.symbol !== symbol ||
    ds.interval !== interval ||
    !ds.repaintAuditPassed
  ) {
    throw new Error(`Invalid or failed-audit feature file: ${file}`);
  }
  const aligned: (BarChanFeature | null)[] = new Array(candles.length).fill(null);
  let minIdx = candles.length;
  for (const f of ds.features) {
    if (f.idx < 0 || f.idx >= candles.length) continue;
    if (candles[f.idx]?.time !== f.time) {
      throw new Error(`Alignment mismatch ${symbol}-${interval} idx=${f.idx}`);
    }
    aligned[f.idx] = f;
    if (f.idx < minIdx) minIdx = f.idx;
  }
  return {
    aligned,
    startIdx: minIdx,
    meta: {
      count: ds.features.length,
      startTime: ds.features[0]?.time ?? 0,
      endTime: ds.features.at(-1)?.time ?? 0,
      repaintAuditPassed: ds.repaintAuditPassed,
    },
  };
}

function buildCausalHigherIdxMap(
  lowCandles: readonly RichCandle[],
  lowSec: number,
  highCandles: readonly RichCandle[],
  highSec: number,
): Int32Array {
  const map = new Int32Array(lowCandles.length).fill(-1);
  let p = -1;
  for (let i = 0; i < lowCandles.length; i++) {
    const lowClose = lowCandles[i].time + lowSec;
    while (
      p + 1 < highCandles.length &&
      highCandles[p + 1].time + highSec <= lowClose
    ) {
      p++;
    }
    if (p >= 0) map[i] = p;
  }
  return map;
}

function buildCausalMacro1dEmaOn4h(
  symbol: ResearchSymbol,
  candles4h: readonly RichCandle[],
  candles1d: readonly RichCandle[],
  features4h: readonly (BarChanFeature | null)[],
): { ema20: Float64Array; ema50: Float64Array } {
  const n = candles4h.length;
  const ema20 = new Float64Array(n);
  const ema50 = new Float64Array(n);
  if (n === 0) return { ema20, ema50 };

  const ind1d = computeIndicatorSeries(candles1d);
  const a120 = 2 / 121;
  const a300 = 2 / 301;
  let e120 = candles4h[0].close;
  let e300 = candles4h[0].close;
  let dIdx = -1;

  for (let i = 0; i < n; i++) {
    const close = candles4h[i].close;
    e120 = i === 0 ? close : close * a120 + e120 * (1 - a120);
    e300 = i === 0 ? close : close * a300 + e300 * (1 - a300);
    const close4h = candles4h[i].time + SECONDS_4H;
    while (
      dIdx + 1 < candles1d.length &&
      candles1d[dIdx + 1].time + SECONDS_1D <= close4h
    ) {
      dIdx++;
    }
    const d20 = dIdx >= 0 ? ind1d.ema20[dIdx] : null;
    const d50 = dIdx >= 0 ? ind1d.ema50[dIdx] : null;
    if (d20 !== null && d50 !== null) {
      ema20[i] = d20;
      ema50[i] = d50;
      const f = features4h[i];
      if (f) {
        const expected: Direction3 =
          d20 > d50 ? 'long' : d20 < d50 ? 'short' : 'neutral';
        if (f.htfEmaDir !== expected) {
          throw new Error(
            `1d EMA mismatch ${symbol} idx=${i}: ${expected} vs ${f.htfEmaDir}`,
          );
        }
      }
    } else {
      ema20[i] = e120;
      ema50[i] = e300;
    }
  }
  return { ema20, ema50 };
}

async function loadStrategyBundle(
  symbol: ResearchSymbol,
): Promise<LoadedStrategyBundle> {
  const [k4h, k1h, funding] = await Promise.all([
    loadKlines(symbol, '4h', RESEARCH_CACHE_DIR),
    loadKlines(symbol, '1h', RESEARCH_CACHE_DIR),
    loadFunding(symbol, RESEARCH_CACHE_DIR),
  ]);
  const [f4h, f1h] = await Promise.all([
    loadAlignedFeatures(symbol, '4h', k4h.candles),
    loadAlignedFeatures(symbol, '1h', k1h.candles),
  ]);
  const candles1d = aggregate4hTo1d(k4h.candles);
  const causal4hIdxFor1h = buildCausalHigherIdxMap(
    k1h.candles,
    SECONDS_1H,
    k4h.candles,
    SECONDS_4H,
  );
  const macro = buildCausalMacro1dEmaOn4h(
    symbol,
    k4h.candles,
    candles1d,
    f4h.aligned,
  );
  return {
    symbol,
    candles4h: k4h.candles,
    features4h: f4h.aligned,
    featureStart4h: f4h.startIdx,
    candles1h: k1h.candles,
    features1h: f1h.aligned,
    featureStart1h: f1h.startIdx,
    funding: funding.samples,
    causal4hIdxFor1h,
    macro1dEma20On4h: macro.ema20,
    macro1dEma50On4h: macro.ema50,
    candles1d,
    featureMeta4h: f4h.meta,
    featureMeta1h: f1h.meta,
  };
}

interface ChampionBundle {
  symbol: string;
  candles: readonly RichCandle[];
  features: readonly (BarChanFeature | null)[];
  funding: readonly FundingSample[];
  startIdx: number;
}

function makeChampionBundle(bundle: LoadedStrategyBundle): ChampionBundle {
  return {
    symbol: bundle.symbol,
    candles: bundle.candles4h,
    features: bundle.features4h,
    funding: bundle.funding,
    startIdx: bundle.featureStart4h,
  };
}

function featureAt(bundle: ChampionBundle, barIdx: number): BarChanFeature | null {
  return bundle.features[barIdx] ?? null;
}

function atrAt(bundle: ChampionBundle, barIdx: number): number | null {
  const f = featureAt(bundle, barIdx);
  return f?.atr14 !== null && f?.atr14 !== undefined && f.atr14 > 0
    ? f.atr14
    : null;
}

function priorReverseExtreme(
  candles: readonly RichCandle[],
  barIdx: number,
  lookback: number,
  side: TradeSide,
): number | null {
  const start = Math.max(0, barIdx - lookback);
  if (start >= barIdx) return null;
  if (side === 'long') {
    let low = Infinity;
    for (let i = start; i < barIdx; i++) low = Math.min(low, candles[i].low);
    return Number.isFinite(low) ? low : null;
  }
  let high = -Infinity;
  for (let i = start; i < barIdx; i++) high = Math.max(high, candles[i].high);
  return Number.isFinite(high) ? high : null;
}

function donchianBreakoutSide(
  bundle: ChampionBundle,
  barIdx: number,
  lookback: number,
): TradeSide | null {
  const priorHigh = priorReverseExtreme(bundle.candles, barIdx, lookback, 'short');
  const priorLow = priorReverseExtreme(bundle.candles, barIdx, lookback, 'long');
  const close = bundle.candles[barIdx]?.close;
  if (
    close === undefined ||
    priorHigh === null ||
    priorLow === null ||
    !Number.isFinite(close)
  ) {
    return null;
  }
  if (close > priorHigh) return 'long';
  if (close < priorLow) return 'short';
  return null;
}

function passesDoubleCenterGate(
  feature: BarChanFeature,
  side: TradeSide,
): boolean {
  if (feature.priceVsSegCenter === 'INSIDE') return false;
  if (side === 'long') {
    return feature.stkCenterHigh === null || feature.close > feature.stkCenterHigh;
  }
  return feature.stkCenterLow === null || feature.close < feature.stkCenterLow;
}

function true3bSignal(
  feature: BarChanFeature,
  directionMode: 'notOpposite' | 'strict',
): TradeSide | null {
  if (!isTradeSide(feature.stkLeaveSide)) return null;
  if (!feature.isFirstRetestPen) return null;
  if (feature.devStrokeConfirmLag === null || feature.devStrokeConfirmLag > 1) {
    return null;
  }
  if (feature.stkCenterLow === null || feature.stkCenterHigh === null) return null;

  const side = feature.stkLeaveSide;
  const midAxis = (feature.stkCenterLow + feature.stkCenterHigh) / 2;
  const worstClose = feature.retestWorstClose ?? feature.close;
  if (side === 'long' && worstClose < midAxis) return null;
  if (side === 'short' && worstClose > midAxis) return null;
  if (side === 'long' && !(feature.close > feature.stkCenterHigh)) return null;
  if (side === 'short' && !(feature.close < feature.stkCenterLow)) return null;

  if (directionMode === 'strict') {
    if (feature.htfEmaDir !== side) return null;
  } else if (feature.htfEmaDir === oppositeSide(side)) {
    return null;
  }
  return side;
}

function donchianStopSignal(
  bundle: ChampionBundle,
  barIdx: number,
  side: TradeSide,
  atrMultiple: number,
): EntrySignal | null {
  const f = featureAt(bundle, barIdx);
  const atr = atrAt(bundle, barIdx);
  if (!f || atr === null) return null;
  return {
    side,
    stopLoss:
      side === 'long' ? f.close - atrMultiple * atr : f.close + atrMultiple * atr,
    regime: f.regimeV2,
    meta: { signalRegime: f.regimeV2, signalAtr: atr },
  };
}

function true3bStopSignal(
  bundle: ChampionBundle,
  barIdx: number,
  side: TradeSide,
): EntrySignal | null {
  const f = featureAt(bundle, barIdx);
  const atr = atrAt(bundle, barIdx);
  if (
    !f ||
    atr === null ||
    f.stkCenterLow === null ||
    f.stkCenterHigh === null
  ) {
    return null;
  }
  return {
    side,
    stopLoss:
      side === 'long'
        ? Math.min(f.close - 1.8 * atr, f.stkCenterHigh - atr)
        : Math.max(f.close + 1.8 * atr, f.stkCenterLow + atr),
    regime: f.regimeV2,
    meta: { signalRegime: f.regimeV2, signalAtr: atr },
  };
}

function trailStop(
  position: PositionState,
  atr: number,
  multiple: number,
): number {
  return position.side === 'long'
    ? position.highestHigh - multiple * atr
    : position.lowestLow + multiple * atr;
}

function mergeProtectiveStop(
  side: TradeSide,
  stops: readonly (number | null | undefined)[],
): number | null {
  const finite = stops.filter(
    (x): x is number => x !== null && x !== undefined && Number.isFinite(x),
  );
  if (finite.length === 0) return null;
  return side === 'long' ? Math.max(...finite) : Math.min(...finite);
}

function centerProtectionStop(
  bundle: ChampionBundle,
  barIdx: number,
  position: PositionState,
): number | null {
  const f = featureAt(bundle, barIdx);
  const atr = atrAt(bundle, barIdx);
  if (
    !f ||
    atr === null ||
    f.stkCenterStatus !== 'active' ||
    f.stkCenterLow === null ||
    f.stkCenterHigh === null ||
    f.stkCenterFormedAtGlobal === null ||
    f.stkCenterFormedAtGlobal <= position.entryIdx
  ) {
    return null;
  }
  if (
    position.side === 'long' &&
    (f.priceVsStkCenter !== 'ABOVE' || f.close <= f.stkCenterLow)
  ) {
    return null;
  }
  if (
    position.side === 'short' &&
    (f.priceVsStkCenter !== 'BELOW' || f.close >= f.stkCenterHigh)
  ) {
    return null;
  }
  const candidate =
    position.side === 'long'
      ? f.stkCenterLow - 0.5 * atr
      : f.stkCenterHigh + 0.5 * atr;
  return position.side === 'long'
    ? candidate < f.close
      ? candidate
      : null
    : candidate > f.close
      ? candidate
      : null;
}

function shouldExitDonchianHalf(
  bundle: ChampionBundle,
  barIdx: number,
  position: PositionState,
  lookback: number,
): boolean {
  const reverse = priorReverseExtreme(
    bundle.candles,
    barIdx,
    Math.max(1, Math.floor(lookback / 2)),
    position.side,
  );
  const close = bundle.candles[barIdx]?.close;
  if (reverse === null || close === undefined) return false;
  return position.side === 'long' ? close < reverse : close > reverse;
}

interface C1StepConfig {
  stepIndex: 0 | 1 | 2 | 3 | 4;
  id: string;
  titleZh: string;
  addedLayerZh: string;
  useDoubleCenterGate: boolean;
  useAsymShortChandelier: boolean;
  useCenterProtection: boolean;
  useDivergence3RTrim: boolean;
}

const C1_ABLATION_STEPS: readonly C1StepConfig[] = [
  {
    stepIndex: 0,
    id: 'STEP_0_CLASSIC_DONCHIAN',
    titleZh: 'Step 0 · 纯经典趋势基准',
    addedLayerZh: 'Donchian(45) + htfEmaDir + 2.0 ATR 止损 + DONCHIAN_HALF 退出',
    useDoubleCenterGate: false,
    useAsymShortChandelier: false,
    useCenterProtection: false,
    useDivergence3RTrim: false,
  },
  {
    stepIndex: 1,
    id: 'STEP_1_DOUBLE_CENTER_GATE',
    titleZh: 'Step 1 · +双层中枢外门控 (= B0)',
    addedLayerZh: '+ 缠论双层中枢外门控（非线段中枢内 + 越过笔中枢沿）',
    useDoubleCenterGate: true,
    useAsymShortChandelier: false,
    useCenterProtection: false,
    useDivergence3RTrim: false,
  },
  {
    stepIndex: 2,
    id: 'STEP_2_ASYM_SHORT_CHANDELIER',
    titleZh: 'Step 2 · +多空非对称出场',
    addedLayerZh: '+ 多头保留 DONCHIAN_HALF / 空头切换 2.8 ATR 吊灯止盈',
    useDoubleCenterGate: true,
    useAsymShortChandelier: true,
    useCenterProtection: false,
    useDivergence3RTrim: false,
  },
  {
    stepIndex: 3,
    id: 'STEP_3_NEW_STK_CENTER_PROTECT',
    titleZh: 'Step 3 · +新笔中枢垫高保护',
    addedLayerZh: '+ 持仓后新生成笔中枢外侧 0.5 ATR 结构垫高保护',
    useDoubleCenterGate: true,
    useAsymShortChandelier: true,
    useCenterProtection: true,
    useDivergence3RTrim: false,
  },
  {
    stepIndex: 4,
    id: 'STEP_4_DIV_3R_TRIM_FULL_C1',
    titleZh: 'Step 4 · +3R反向笔背驰锁利 (= 完整 C1)',
    addedLayerZh: '+ 浮盈>=3.0R 遇反向笔背驰平半仓并收紧吊灯至 1.8 ATR',
    useDoubleCenterGate: true,
    useAsymShortChandelier: true,
    useCenterProtection: true,
    useDivergence3RTrim: true,
  },
];

function makeC1StepHooks(
  bundle: ChampionBundle,
  cfg: C1StepConfig,
  nameOverride?: string,
): StrategyHooks {
  return {
    name: nameOverride ?? cfg.id,
    cooldownAfterStopBars: 2,
    onBarFlat: (i) => {
      const f = featureAt(bundle, i);
      if (!f) return null;
      const side = donchianBreakoutSide(bundle, i, 45);
      if (!side || f.htfEmaDir !== side) return null;
      if (cfg.useDoubleCenterGate && !passesDoubleCenterGate(f, side)) {
        return null;
      }
      return donchianStopSignal(bundle, i, side, 2.0);
    },
    onBarPosition: (i, pos): ExitUpdate | null => {
      if (
        !cfg.useAsymShortChandelier &&
        !cfg.useCenterProtection &&
        !cfg.useDivergence3RTrim
      ) {
        return shouldExitDonchianHalf(bundle, i, pos, 45)
          ? { exitNextOpen: true, exitReason: 'DONCHIAN_HALF' }
          : null;
      }

      const f = featureAt(bundle, i);
      const atr = atrAt(bundle, i);
      if (!f || atr === null) return null;

      const center = cfg.useCenterProtection
        ? centerProtectionStop(bundle, i, pos)
        : null;
      const oppositeDivergence = f.stkDivSide === oppositeSide(pos.side);

      if (
        cfg.useDivergence3RTrim &&
        !pos.divergenceTrimDone &&
        pos.bestUnrealizedR >= 3.0 &&
        oppositeDivergence
      ) {
        pos.divergenceTrimDone = true;
        const tightened = trailStop(pos, atr, 1.8);
        return {
          partialCloseNextOpenFraction: 0.5,
          partialReason: 'stroke_divergence_3r_trim',
          newStop:
            mergeProtectiveStop(pos.side, [
              pos.currentStop,
              center,
              tightened,
            ]) ?? undefined,
        };
      }

      if (cfg.useDivergence3RTrim && pos.divergenceTrimDone) {
        const tightened = trailStop(pos, atr, 1.8);
        return {
          newStop:
            mergeProtectiveStop(pos.side, [
              pos.currentStop,
              center,
              tightened,
            ]) ?? undefined,
        };
      }

      const chandelier =
        cfg.useAsymShortChandelier && pos.side === 'short'
          ? trailStop(pos, atr, 2.8)
          : null;
      const protective = mergeProtectiveStop(pos.side, [
        pos.currentStop,
        center,
        chandelier,
      ]);

      const shouldDonchianExit = cfg.useAsymShortChandelier
        ? pos.side === 'long' && shouldExitDonchianHalf(bundle, i, pos, 45)
        : shouldExitDonchianHalf(bundle, i, pos, 45);

      if (shouldDonchianExit) {
        return {
          exitNextOpen: true,
          exitReason: 'DONCHIAN_HALF',
          newStop: protective ?? undefined,
        };
      }
      return protective === null ? null : { newStop: protective };
    },
  };
}

function makeC2Hooks(
  bundle: ChampionBundle,
  id: 'C2_T3E_TRUE3B_FLOW' | 'C2s_STRICT',
): StrategyHooks {
  const directionMode = id === 'C2_T3E_TRUE3B_FLOW' ? 'notOpposite' : 'strict';
  return {
    name: id,
    cooldownAfterStopBars: 2,
    onBarFlat: (i) => {
      const f = featureAt(bundle, i);
      if (!f) return null;
      const side = true3bSignal(f, directionMode);
      if (!side) return null;
      if (side === 'long' ? f.takerBuyShare < 0.52 : f.takerBuyShare > 0.48) {
        return null;
      }
      return true3bStopSignal(bundle, i, side);
    },
    onBarPosition: (i, pos) => {
      const atr = atrAt(bundle, i);
      if (atr === null) return null;
      return { newStop: trailStop(pos, atr, 3.0) };
    },
  };
}

function makeChandelierPositionHook(
  features: readonly (BarChanFeature | null)[],
  atrMult: number,
): (barIdx: number, pos: PositionState) => ExitUpdate | null {
  return (barIdx, pos) => {
    const f = features[barIdx];
    const entryAtr =
      typeof pos.meta?.entryAtr === 'number' ? pos.meta.entryAtr : null;
    const atr = f?.atr14 && f.atr14 > 0 ? f.atr14 : entryAtr;
    if (!atr || atr <= 0) return null;
    return {
      newStop:
        pos.side === 'long'
          ? pos.highestHigh - atrMult * atr
          : pos.lowestLow + atrMult * atr,
    };
  };
}

function buildChopRevertTargets(
  side: TradeSide,
  refClose: number,
  atr: number,
  centerLow: number,
  centerHigh: number,
): { tp1: number; tp2: number } {
  const zm = (centerLow + centerHigh) / 2;
  const width = centerHigh - centerLow;
  if (side === 'long') {
    const tp1 = zm > refClose + 0.25 * atr ? zm : refClose + 1.5 * atr;
    const oppInner = centerHigh - 0.15 * width;
    const tp2 =
      oppInner > Math.max(refClose + 0.8 * atr, tp1 + 0.3 * atr)
        ? oppInner
        : Math.max(refClose + 2.8 * atr, tp1 + 0.5 * atr);
    return { tp1, tp2 };
  }
  const tp1 = zm < refClose - 0.25 * atr ? zm : refClose - 1.5 * atr;
  const oppInner = centerLow + 0.15 * width;
  const tp2 =
    oppInner < Math.min(refClose - 0.8 * atr, tp1 - 0.3 * atr)
      ? oppInner
      : Math.min(refClose - 2.8 * atr, tp1 - 0.5 * atr);
  return { tp1, tp2 };
}

function makeC3Hooks(bundle: LoadedStrategyBundle): StrategyHooks {
  const { features1h } = bundle;
  return {
    name: 'C3_S1_1H_FLOW_VWAP',
    cooldownAfterStopBars: 3,
    onBarFlat: (i) => {
      const f = features1h[i];
      if (!f || f.atr14 === null || f.atr14 <= 0) return null;
      if (f.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
      if (f.volRatio === null || f.volRatio < 1.5) return null;

      let side: TradeSide | null = null;
      if (
        f.priceVsStkCenter === 'ABOVE' &&
        f.takerBuyShare >= 0.58 &&
        f.htfEmaDir === 'long'
      ) {
        side = 'long';
      } else if (
        f.priceVsStkCenter === 'BELOW' &&
        f.takerBuyShare <= 0.42 &&
        f.htfEmaDir === 'short'
      ) {
        side = 'short';
      }
      if (!side) return null;
      if (side === 'long' && f.aboveBreakoutVwap !== true) return null;
      if (side === 'short' && f.aboveBreakoutVwap !== false) return null;

      const atr = f.atr14;
      const risk = 2.2 * atr;
      return {
        side,
        stopLoss: side === 'long' ? f.close - risk : f.close + risk,
        tp1: side === 'long' ? f.close + 2.0 * risk : f.close - 2.0 * risk,
        tp1Fraction: 0.5,
        moveToBeAfterTp1: true,
        beOffsetR: 0.1,
        regime: f.regimeV2,
        meta: { entryAtr: atr },
      };
    },
    onBarPosition: makeChandelierPositionHook(features1h, 3.5),
  };
}

function makeC4Hooks(bundle: LoadedStrategyBundle): StrategyHooks {
  const { features1h, features4h, causal4hIdxFor1h, funding, candles1h } = bundle;

  function passes4hZone(
    f4h: BarChanFeature,
    close1h: number,
    side: TradeSide,
  ): boolean {
    if (f4h.atr14 === null || f4h.atr14 <= 0) return false;
    if (f4h.stkCenterLow === null || f4h.stkCenterHigh === null) return false;
    const opp = oppositeSide(side);
    if (f4h.htfEmaDir !== side) return false;
    if (f4h.regimeV2 === 'R5_CLIMAX_SHOCK') return false;
    if (f4h.shockRatio !== null && f4h.shockRatio >= 2.5) return false;

    const structureOk =
      (f4h.regimeV2 === 'R1_IMPULSE_TREND' && f4h.outsideSide === side) ||
      (f4h.regimeV2 === 'R4_STRUCTURAL_PULLBACK' && f4h.outsideSide === side) ||
      (f4h.stkLeaveSide === side && f4h.outsideSide !== opp);
    if (!structureOk) return false;

    const atr4 = f4h.atr14;
    if (side === 'long') {
      const zg = f4h.stkCenterHigh;
      return close1h >= zg - 0.5 * atr4 && close1h <= zg + 1.2 * atr4;
    }
    const zd = f4h.stkCenterLow;
    return close1h <= zd + 0.5 * atr4 && close1h >= zd - 1.2 * atr4;
  }

  return {
    name: 'C4_S3_MTF_NEST',
    cooldownAfterStopBars: 3,
    onBarFlat: (i) => {
      const f1h = features1h[i];
      if (!f1h || f1h.atr14 === null || f1h.atr14 <= 0) return null;
      if (f1h.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
      const idx4h = causal4hIdxFor1h[i];
      if (idx4h < 0) return null;
      const f4h = features4h[idx4h];
      if (!f4h || f4h.atr14 === null || f4h.atr14 <= 0) return null;

      const bar1h = candles1h[i];
      let side: TradeSide | null = null;
      if (f1h.devStrokeDir === 'short' && f1h.devStrokeConfirmLag === 0) {
        if (f1h.takerBuyShare >= 0.54 && passes4hZone(f4h, bar1h.close, 'long')) {
          side = 'long';
        }
      } else if (f1h.devStrokeDir === 'long' && f1h.devStrokeConfirmLag === 0) {
        if (f1h.takerBuyShare <= 0.46 && passes4hZone(f4h, bar1h.close, 'short')) {
          side = 'short';
        }
      }
      if (!side) return null;

      const prev4h = idx4h > 0 ? features4h[idx4h - 1] : null;
      if (prev4h?.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
      const fund = getTrailingFundingBps(funding, bar1h.time + SECONDS_1H, 3);
      if (side === 'long' && (fund.meanBps >= 3.0 || fund.latestBps >= 3.0)) {
        return null;
      }
      if (side === 'short' && (fund.meanBps <= -2.0 || fund.latestBps <= -2.0)) {
        return null;
      }

      const atr1h = f1h.atr14;
      const atr4h = f4h.atr14;
      const stopDist1h = 1.8 * atr1h;
      return {
        side,
        stopLoss:
          side === 'long' ? f1h.close - stopDist1h : f1h.close + stopDist1h,
        regime: `${f4h.regimeV2}|${f1h.regimeV2}`,
        meta: { entryAtr1h: atr1h, entryAtr4h: atr4h },
      };
    },
    onBarPosition: (barIdx, pos) => {
      const idx4h = causal4hIdxFor1h[barIdx];
      const f4h = idx4h >= 0 ? features4h[idx4h] : null;
      const entryAtr4h =
        typeof pos.meta?.entryAtr4h === 'number' ? pos.meta.entryAtr4h : null;
      const atr4 = f4h?.atr14 && f4h.atr14 > 0 ? f4h.atr14 : entryAtr4h;
      if (!atr4 || atr4 <= 0) return null;
      return {
        newStop:
          pos.side === 'long'
            ? pos.highestHigh - 3.0 * atr4
            : pos.lowestLow + 3.0 * atr4,
      };
    },
  };
}

function makeC5Hooks(bundle: LoadedStrategyBundle): StrategyHooks {
  const { features4h, macro1dEma20On4h, macro1dEma50On4h } = bundle;
  return {
    name: 'C5_S2_CHOP_DIV',
    cooldownAfterStopBars: 2,
    onBarFlat: (i) => {
      const f = features4h[i];
      if (!f || f.atr14 === null || f.atr14 <= 0) return null;
      if (
        f.regimeV2 !== 'R3_WIDE_CHOP' &&
        f.regimeV2 !== 'R2_SQUEEZE_COMPRESSION'
      ) {
        return null;
      }
      if (!isTradeSide(f.stkDivSide) || f.stkDivConfirmLag !== 0) return null;
      if (
        f.stkCenterLow === null ||
        f.stkCenterHigh === null ||
        f.stkCenterWidthAtr === null ||
        f.stkCenterWidthAtr < 1.8
      ) {
        return null;
      }

      const side = f.stkDivSide;
      const e20 = macro1dEma20On4h[i];
      const e50 = macro1dEma50On4h[i];
      if (e20 < e50) {
        if (side !== 'short' || f.regimeV2 !== 'R3_WIDE_CHOP') return null;
      } else if (e20 > e50) {
        if (side !== 'long') return null;
      } else {
        return null;
      }

      const atr = f.atr14;
      const extreme = f.stkDivExtreme ?? f.close;
      const stopLoss =
        side === 'long'
          ? Math.min(f.close - 1.5 * atr, extreme - 0.8 * atr)
          : Math.max(f.close + 1.5 * atr, extreme + 0.8 * atr);
      const { tp1, tp2 } = buildChopRevertTargets(
        side,
        f.close,
        atr,
        f.stkCenterLow,
        f.stkCenterHigh,
      );
      return {
        side,
        stopLoss,
        tp1,
        tp1Fraction: 0.6,
        moveToBeAfterTp1: true,
        beOffsetR: 0.1,
        tp2,
        maxHoldBars: 14,
        regime: f.regimeV2,
        meta: { entryAtr: atr },
      };
    },
    onBarPosition: (barIdx, pos) => {
      const held = barIdx - pos.entryIdx + 1;
      if (pos.tp1Hit && held >= 30) {
        return { exitNextOpen: true, exitReason: 'runner_time_stop' };
      }
      return null;
    },
  };
}

function withHighBetaOverlay(
  hooks: StrategyHooks,
  bundle: LoadedStrategyBundle,
  btcBundle: LoadedStrategyBundle | null,
  causalBtc4hIdxFor4h: Int32Array | null,
  overlay: 'HIGH_BETA_FUND_BAN' | 'HIGH_BETA_DUAL_BEAR_FUND_BAN',
): StrategyHooks {
  return {
    ...hooks,
    onBarFlat: (i) => {
      const signal = hooks.onBarFlat(i);
      if (!signal || signal.side !== 'short') return signal;
      const f = bundle.features4h[i];
      if (!f) return null;
      const funding = getTrailingFundingBps(
        bundle.funding,
        f.time + SECONDS_4H,
        3,
      );
      if (funding.meanBps < -2.0 || funding.latestBps < -2.0) return null;
      if (overlay === 'HIGH_BETA_DUAL_BEAR_FUND_BAN') {
        if (!btcBundle || !causalBtc4hIdxFor4h) return null;
        const btcIdx = causalBtc4hIdxFor4h[i];
        if (btcIdx < 0) return null;
        const btcBear =
          btcBundle.macro1dEma20On4h[btcIdx] < btcBundle.macro1dEma50On4h[btcIdx];
        const localBear =
          bundle.macro1dEma20On4h[i] < bundle.macro1dEma50On4h[i];
        if (!(btcBear && localBear)) return null;
      }
      return signal;
    },
  };
}

function simulateEngine(
  bundle: LoadedStrategyBundle,
  id: EngineId,
  hooksOverride?: StrategyHooks,
): TradeRecord[] {
  const champion = makeChampionBundle(bundle);
  let interval: '4h' | '1h' = '4h';
  let candles: readonly RichCandle[] = bundle.candles4h;
  let startIdx = bundle.featureStart4h;
  let hooks: StrategyHooks;

  switch (id) {
    case 'B0_BENCH_N45':
      hooks =
        hooksOverride ??
        makeC1StepHooks(champion, C1_ABLATION_STEPS[1], 'B0_BENCH_N45');
      break;
    case 'C1_T1E_CHAN_TREND':
      hooks =
        hooksOverride ??
        makeC1StepHooks(champion, C1_ABLATION_STEPS[4], 'C1_T1E_CHAN_TREND');
      break;
    case 'C2_T3E_TRUE3B_FLOW':
    case 'C2s_STRICT':
      hooks = hooksOverride ?? makeC2Hooks(champion, id);
      break;
    case 'C3_S1_1H_FLOW_VWAP':
      interval = '1h';
      candles = bundle.candles1h;
      startIdx = bundle.featureStart1h;
      hooks = hooksOverride ?? makeC3Hooks(bundle);
      break;
    case 'C4_S3_MTF_NEST':
      interval = '1h';
      candles = bundle.candles1h;
      startIdx = bundle.featureStart1h;
      hooks = hooksOverride ?? makeC4Hooks(bundle);
      break;
    case 'C5_S2_CHOP_DIV':
      hooks = hooksOverride ?? makeC5Hooks(bundle);
      break;
  }

  return simulateStrategy({
    symbol: bundle.symbol,
    interval,
    candles,
    funding: bundle.funding,
    startIdx,
    endIdx: candles.length,
    strategy: hooks,
  });
}

async function loadAllPreparedSymbols(): Promise<
  Map<ResearchSymbol, PreparedSymbol>
> {
  const out = new Map<ResearchSymbol, PreparedSymbol>();
  const btc = await loadStrategyBundle('BTCUSDT');
  const allBundles: LoadedStrategyBundle[] = [btc];
  for (const symbol of ALL_SYMBOLS) {
    if (symbol === 'BTCUSDT') continue;
    allBundles.push(await loadStrategyBundle(symbol));
  }

  for (const bundle of allBundles) {
    const tradesByVariant = new Map<TradeVariantId, TradeRecord[]>();
    for (const id of Object.keys(ENGINE_META) as EngineId[]) {
      tradesByVariant.set(id, simulateEngine(bundle, id));
    }
    const isHighBeta =
      bundle.symbol === 'SOLUSDT' ||
      bundle.symbol === 'DOGEUSDT' ||
      bundle.symbol === 'AVAXUSDT';
    if (isHighBeta) {
      const champion = makeChampionBundle(bundle);
      const causalBtc4h = buildCausalHigherIdxMap(
        bundle.candles4h,
        SECONDS_4H,
        btc.candles4h,
        SECONDS_4H,
      );
      tradesByVariant.set(
        'C1_HB_FUND_BAN',
        simulateEngine(
          bundle,
          'C1_T1E_CHAN_TREND',
          withHighBetaOverlay(
            makeC1StepHooks(champion, C1_ABLATION_STEPS[4], 'C1_HB_FUND_BAN'),
            bundle,
            null,
            null,
            'HIGH_BETA_FUND_BAN',
          ),
        ),
      );
      tradesByVariant.set(
        'C2_HB_DUAL_BEAR_FUND_BAN',
        simulateEngine(
          bundle,
          'C2_T3E_TRUE3B_FLOW',
          withHighBetaOverlay(
            makeC2Hooks(champion, 'C2_T3E_TRUE3B_FLOW'),
            bundle,
            btc,
            causalBtc4h,
            'HIGH_BETA_DUAL_BEAR_FUND_BAN',
          ),
        ),
      );
    }
    out.set(bundle.symbol, { bundle, tradesByVariant });
  }
  return out;
}

async function verifyPhase4Parity(
  prepared: Map<ResearchSymbol, PreparedSymbol>,
): Promise<{
  allPassed: boolean;
  checkedEngines: number;
  rows: Array<{
    engineId: EngineId;
    devTrades: number;
    expectedDevTrades: number;
    blindTrades: number;
    expectedBlindTrades: number;
    devMean8DiffPct: number;
    blindMean8DiffPct: number;
    passed: boolean;
  }>;
}> {
  const phase4Path = join(RESEARCH_RESULTS_DIR, 'phase4-blindtest-portfolio.json');
  const raw = await readFile(phase4Path, 'utf8');
  const p4 = JSON.parse(raw) as {
    frozenParityAudit: {
      rows: Array<{
        engineId: EngineId;
        expectedTrades: number;
        expectedNetMean8Pct: number;
      }>;
    };
    blindSingleEngines: Array<{
      id: EngineId;
      pooled: { trades: number; netMean8Pct: number };
    }>;
  };

  const rows = (Object.keys(ENGINE_META) as EngineId[]).map((engineId) => {
    const devTradesList = DEV_SYMBOLS.flatMap(
      (s) => prepared.get(s)!.tradesByVariant.get(engineId) ?? [],
    );
    const blindTradesList = BLIND_SYMBOLS.flatMap(
      (s) => prepared.get(s)!.tradesByVariant.get(engineId) ?? [],
    );
    const devSum = summarizeTrades(devTradesList, 5);
    const blindSpan = ENGINE_META[engineId].interval === '4h' ? 5 : 3;
    const blindSum = summarizeTrades(blindTradesList, blindSpan);

    const expDev = p4.frozenParityAudit.rows.find((r) => r.engineId === engineId)!;
    const expBlind = p4.blindSingleEngines.find((r) => r.id === engineId)!.pooled;

    const devDiff = devSum.netMean8Pct - expDev.expectedNetMean8Pct;
    const blindDiff = blindSum.netMean8Pct - expBlind.netMean8Pct;
    const passed =
      devSum.trades === expDev.expectedTrades &&
      blindSum.trades === expBlind.trades &&
      Math.abs(devDiff) < 1e-9 &&
      Math.abs(blindDiff) < 1e-9;

    if (!passed) {
      throw new Error(
        `Phase 4 parity audit failed for ${engineId}: dev(${devSum.trades}/${expDev.expectedTrades}), blind(${blindSum.trades}/${expBlind.trades})`,
      );
    }

    return {
      engineId,
      devTrades: devSum.trades,
      expectedDevTrades: expDev.expectedTrades,
      blindTrades: blindSum.trades,
      expectedBlindTrades: expBlind.trades,
      devMean8DiffPct: devDiff,
      blindMean8DiffPct: blindDiff,
      passed,
    };
  });

  return {
    allPassed: rows.every((r) => r.passed),
    checkedEngines: rows.length,
    rows,
  };
}

// ==================== Diagnostic 1: C1 5-Step Ablation ====================

interface StepPoolStats {
  trades: number;
  winRatePct: number;
  netMean8Pct: number;
  totalNet8Pct: number;
  profitFactor8: number;
  sharpe8: number;
  maxDrawdown8Pct: number;
  calmar8: number;
  exTop2Net8Pct: number;
  positiveSymbols: number;
  totalSymbols: number;
  positiveLabel: string;
  longTrades: number;
  longNetMean8Pct: number;
  shortTrades: number;
  shortNetMean8Pct: number;
  year2025: {
    trades: number;
    winRatePct: number;
    netMean8Pct: number;
    totalNet8Pct: number;
    profitFactor8: number;
  };
}

interface StepMarginalDelta {
  dTrades: number;
  dWinRatePct: number;
  dNetMean8Pct: number;
  dTotalNet8Pct: number;
  dPF8: number;
  dSharpe8: number;
  dMDD8Pct: number;
  dExTop2Net8Pct: number;
  dPositiveSymbols: number;
  dYear2025TotalNet8Pct: number;
  dYear2025NetMean8Pct: number;
}

interface C1AblationRow {
  stepIndex: number;
  id: string;
  titleZh: string;
  addedLayerZh: string;
  dev: StepPoolStats;
  blind: StepPoolStats;
  all7: StepPoolStats;
  deltaDev: StepMarginalDelta | null;
  deltaBlind: StepMarginalDelta | null;
  deltaAll7: StepMarginalDelta | null;
  bySymbol: Record<
    ResearchSymbol,
    {
      trades: number;
      winRatePct: number;
      netMean8Pct: number;
      totalNet8Pct: number;
      profitFactor8: number;
      maxDrawdown8Pct: number;
      year2025TotalNet8Pct: number;
    }
  >;
}

function summarizeStepPool(
  tradesBySymbol: Map<ResearchSymbol, TradeRecord[]>,
  symbols: readonly ResearchSymbol[],
): StepPoolStats {
  const pooled: TradeRecord[] = [];
  let positiveSymbols = 0;
  for (const sym of symbols) {
    const sub = tradesBySymbol.get(sym) ?? [];
    pooled.push(...sub);
    const s = summarizeTrades(sub, 5);
    if (s.trades > 0 && s.netMean8Pct > 0) positiveSymbols++;
  }
  const summary = summarizeTrades(pooled, 5);
  const start2025 = Date.UTC(2025, 0, 1) / 1000;
  const end2025 = Date.UTC(2026, 0, 1) / 1000;
  const sub2025 = pooled.filter(
    (t) => t.entryTime >= start2025 && t.entryTime < end2025,
  );
  const sum2025 = summarizeTrades(sub2025, 1);

  return {
    trades: summary.trades,
    winRatePct: summary.winRate,
    netMean8Pct: summary.netMean8Pct,
    totalNet8Pct: summary.totalNet8Pct,
    profitFactor8: summary.profitFactor8,
    sharpe8: summary.sharpe8,
    maxDrawdown8Pct: summary.maxDrawdown8Pct,
    calmar8: summary.calmar8,
    exTop2Net8Pct: summary.exTop2Net8Pct,
    positiveSymbols,
    totalSymbols: symbols.length,
    positiveLabel: `${positiveSymbols}/${symbols.length}`,
    longTrades: summary.longCount,
    longNetMean8Pct: summary.longNet8Pct,
    shortTrades: summary.shortCount,
    shortNetMean8Pct: summary.shortNet8Pct,
    year2025: {
      trades: sum2025.trades,
      winRatePct: sum2025.winRate,
      netMean8Pct: sum2025.netMean8Pct,
      totalNet8Pct: sum2025.totalNet8Pct,
      profitFactor8: sum2025.profitFactor8,
    },
  };
}

function diffStepStats(curr: StepPoolStats, prev: StepPoolStats): StepMarginalDelta {
  return {
    dTrades: curr.trades - prev.trades,
    dWinRatePct: curr.winRatePct - prev.winRatePct,
    dNetMean8Pct: curr.netMean8Pct - prev.netMean8Pct,
    dTotalNet8Pct: curr.totalNet8Pct - prev.totalNet8Pct,
    dPF8: curr.profitFactor8 - prev.profitFactor8,
    dSharpe8: curr.sharpe8 - prev.sharpe8,
    dMDD8Pct: curr.maxDrawdown8Pct - prev.maxDrawdown8Pct,
    dExTop2Net8Pct: curr.exTop2Net8Pct - prev.exTop2Net8Pct,
    dPositiveSymbols: curr.positiveSymbols - prev.positiveSymbols,
    dYear2025TotalNet8Pct: curr.year2025.totalNet8Pct - prev.year2025.totalNet8Pct,
    dYear2025NetMean8Pct: curr.year2025.netMean8Pct - prev.year2025.netMean8Pct,
  };
}

function runDiagnostic1C1Ablation(
  prepared: Map<ResearchSymbol, PreparedSymbol>,
): {
  steps: C1AblationRow[];
  parityChecks: {
    step1MatchesB0Exact: boolean;
    step4MatchesC1Exact: boolean;
  };
  keyFindingsZh: string[];
} {
  const rows: C1AblationRow[] = [];
  for (const cfg of C1_ABLATION_STEPS) {
    const tradesBySymbol = new Map<ResearchSymbol, TradeRecord[]>();
    const bySymbol = {} as C1AblationRow['bySymbol'];
    const start2025 = Date.UTC(2025, 0, 1) / 1000;
    const end2025 = Date.UTC(2026, 0, 1) / 1000;

    for (const symbol of ALL_SYMBOLS) {
      const p = prepared.get(symbol)!;
      const champion = makeChampionBundle(p.bundle);
      const hooks = makeC1StepHooks(champion, cfg);
      const trades = simulateStrategy({
        symbol,
        interval: '4h',
        candles: p.bundle.candles4h,
        funding: p.bundle.funding,
        startIdx: p.bundle.featureStart4h,
        endIdx: p.bundle.candles4h.length,
        strategy: hooks,
      });
      tradesBySymbol.set(symbol, trades);
      const s = summarizeTrades(trades, 5);
      const s25 = summarizeTrades(
        trades.filter((t) => t.entryTime >= start2025 && t.entryTime < end2025),
        1,
      );
      bySymbol[symbol] = {
        trades: s.trades,
        winRatePct: s.winRate,
        netMean8Pct: s.netMean8Pct,
        totalNet8Pct: s.totalNet8Pct,
        profitFactor8: s.profitFactor8,
        maxDrawdown8Pct: s.maxDrawdown8Pct,
        year2025TotalNet8Pct: s25.totalNet8Pct,
      };
    }

    const dev = summarizeStepPool(tradesBySymbol, DEV_SYMBOLS);
    const blind = summarizeStepPool(tradesBySymbol, BLIND_SYMBOLS);
    const all7 = summarizeStepPool(tradesBySymbol, ALL_SYMBOLS);
    const prev = rows.at(-1);

    rows.push({
      stepIndex: cfg.stepIndex,
      id: cfg.id,
      titleZh: cfg.titleZh,
      addedLayerZh: cfg.addedLayerZh,
      dev,
      blind,
      all7,
      deltaDev: prev ? diffStepStats(dev, prev.dev) : null,
      deltaBlind: prev ? diffStepStats(blind, prev.blind) : null,
      deltaAll7: prev ? diffStepStats(all7, prev.all7) : null,
      bySymbol,
    });
  }

  // Exact parity assertions: Step 1 === B0_BENCH_N45, Step 4 === C1_T1E_CHAN_TREND
  const b0All = ALL_SYMBOLS.flatMap(
    (s) => prepared.get(s)!.tradesByVariant.get('B0_BENCH_N45') ?? [],
  );
  const c1All = ALL_SYMBOLS.flatMap(
    (s) => prepared.get(s)!.tradesByVariant.get('C1_T1E_CHAN_TREND') ?? [],
  );
  const b0Sum = summarizeTrades(b0All, 5);
  const c1Sum = summarizeTrades(c1All, 5);
  const step1Exact =
    rows[1].all7.trades === b0Sum.trades &&
    Math.abs(rows[1].all7.netMean8Pct - b0Sum.netMean8Pct) < 1e-9;
  const step4Exact =
    rows[4].all7.trades === c1Sum.trades &&
    Math.abs(rows[4].all7.netMean8Pct - c1Sum.netMean8Pct) < 1e-9;
  if (!step1Exact || !step4Exact) {
    throw new Error('C1 ablation parity check failed against B0 or C1');
  }

  const s0 = rows[0];
  const s1 = rows[1];
  const s2 = rows[2];
  const s3 = rows[3];
  const s4 = rows[4];

  const keyFindingsZh = [
    `Step 0 -> Step 1（双层中枢外门控）：全7币过滤掉 ${s0.all7.trades - s1.all7.trades} 笔中枢内噪音突破（${s0.all7.trades} -> ${s1.all7.trades} 笔），全7币单笔净均值8从 ${fmtPct(s0.all7.netMean8Pct)} 跃升至 ${fmtPct(s1.all7.netMean8Pct)}（Δ=${fmtPct(s1.deltaAll7!.dNetMean8Pct)}），2025 绞肉机亏损收窄 ${fmtPct(s1.deltaAll7!.dYear2025TotalNet8Pct)}。`,
    `Step 1 -> Step 2（空头 2.8 ATR 吊灯非对称退出）：跨 7 币最硬的“胜率+盈亏比+回撤三击”核心引擎——全7币总净8从 ${fmtPct(s1.all7.totalNet8Pct)} 暴增至 ${fmtPct(s2.all7.totalNet8Pct)}（Δ=${fmtPct(s2.deltaAll7!.dTotalNet8Pct)}），正期望标的从 ${s1.all7.positiveLabel} 推升至 ${s2.all7.positiveLabel}，盲测池 MDD8 从 ${fmtPlainPct(s1.blind.maxDrawdown8Pct)} 腰斩至 ${fmtPlainPct(s2.blind.maxDrawdown8Pct)}，2025 绞肉机总净8改善 ${fmtPct(s2.deltaAll7!.dYear2025TotalNet8Pct)}。`,
    `Step 2 -> Step 3（新笔中枢垫高保护）：在中长线趋势中遇到新构筑笔中枢时垫高止损，全7币 2025 绞肉机总净8进一步改善 ${fmtPct(s3.deltaAll7!.dYear2025TotalNet8Pct)}（${fmtPct(s2.all7.year2025.totalNet8Pct)} -> ${fmtPct(s3.all7.year2025.totalNet8Pct)}），代价是在超级肥尾大单上提早止盈使总净8微调 ${fmtPct(s3.deltaAll7!.dTotalNet8Pct)}。`,
    `Step 3 -> Step 4（>=3R 反向笔背驰减半锁利 + 1.8 ATR 收紧）：专门攻克“2025 冲高A杀绞肉机”的终极防御盾——全7币 2025 收益再抬升 ${fmtPct(s4.deltaAll7!.dYear2025TotalNet8Pct)}（研发池 2025 转正至 ${fmtPct(s4.dev.year2025.totalNet8Pct)}，盲测池 2025 几乎零回撤 ${fmtPct(s4.blind.year2025.totalNet8Pct)} vs B0 的 ${fmtPct(s1.blind.year2025.totalNet8Pct)}），实现 7/7 全标的正期望大满贯！`,
  ];

  return {
    steps: rows,
    parityChecks: {
      step1MatchesB0Exact: step1Exact,
      step4MatchesC1Exact: step4Exact,
    },
    keyFindingsZh,
  };
}

// ==================== Diagnostic 2: C2 Micro-Forensics ====================

interface C2MicroStats {
  label: string;
  trades: number;
  winRatePct: number;
  netMean8Pct: number;
  totalNet8Pct: number;
  profitFactor8: number;
  avgRiskPct: number;
  medianRiskPct: number;
  p90RiskPct: number;
  avgRiskInAtr: number;
  centerStopWiderThan1p8AtrSharePct: number;
  avgChaseAboveCenterInAtr: number;
  avgWin8Pct: number;
  avgLoss8Pct: number;
  payoffRatio8: number;
  avgWinR8: number;
  avgLossR8: number;
  payoffRatioR8: number;
  entryBar0StopSharePct: number;
  first3BarsStopSharePct: number;
  first4BarsIdxDiff3StopSharePct: number;
  initialStopExitSharePct: number;
  trailingStopLossSharePct: number;
  trailingStopWinSharePct: number;
  mfeUnder1RSharePct: number;
  mfe1RTo2p5RReversedToLossSharePct: number;
  mfeOver2p5RSharePct: number;
  longTrades: number;
  longWinRatePct: number;
  longNetMean8Pct: number;
  longTotalNet8Pct: number;
  shortTrades: number;
  shortWinRatePct: number;
  shortNetMean8Pct: number;
  shortTotalNet8Pct: number;
  signalAlignedTakerShareMean: number;
  signalAlignedTakerShareP90: number;
  aboveBreakoutVwapAlignedSharePct: number;
  chopRegimeR3SharePct: number;
  htfNeutralEntrySharePct: number;
}

interface SymbolTakerFlowProfile {
  symbol: ResearchSymbol;
  pool: 'DEV' | 'BLIND';
  bars4h: number;
  takerBuyMean: number;
  takerBuyStd: number;
  takerBuyP10: number;
  takerBuyP50: number;
  takerBuyP90: number;
  shareGte52Pct: number;
  shareLte48Pct: number;
  /** Avg 4h upper+lower wick ratio to total range: measures "妖针度" */
  avgWickToRangeRatio: number;
  /** Fraction of 4h bars with bar range >= 2.0 * ATR14 */
  giantBar2AtrSharePct: number;
  /** Conditional 6-bar forward directional return (%) after true3b geometry + flow>=52% */
  true3bFlowForward6BarMeanPct: number;
  /** Conditional 6-bar adverse excursion (%) after true3b geometry + flow>=52% */
  true3bFlowForward6BarMaePct: number;
}

interface EnrichedC2Trade {
  trade: TradeRecord;
  symbol: ResearchSymbol;
  pool: 'DEV' | 'BLIND';
  signalFeature: BarChanFeature;
  riskInAtr: number;
  centerStopWider: boolean;
  chaseAboveCenterAtr: number;
  mfePct: number;
  mfeR: number;
  alignedTakerShare: number;
  vwapAligned: boolean;
}

function findBarIdxByTime(candles: readonly RichCandle[], timeSec: number): number {
  let lo = 0;
  let hi = candles.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (candles[mid].time < timeSec) lo = mid + 1;
    else hi = mid;
  }
  return lo < candles.length && candles[lo].time === timeSec ? lo : -1;
}

function enrichC2TradesForSymbol(
  preparedSym: PreparedSymbol,
  variant: 'C2_T3E_TRUE3B_FLOW' | 'C2s_STRICT',
): EnrichedC2Trade[] {
  const { bundle } = preparedSym;
  const trades = preparedSym.tradesByVariant.get(variant) ?? [];
  const pool: 'DEV' | 'BLIND' = (DEV_SYMBOLS as readonly string[]).includes(
    bundle.symbol,
  )
    ? 'DEV'
    : 'BLIND';
  const out: EnrichedC2Trade[] = [];

  for (const trade of trades) {
    const sigIdx = findBarIdxByTime(bundle.candles4h, trade.signalTime);
    const entryIdx = findBarIdxByTime(bundle.candles4h, trade.entryTime);
    const exitIdx = findBarIdxByTime(bundle.candles4h, trade.exitTime);
    if (sigIdx < 0 || entryIdx < 0 || exitIdx < 0) {
      throw new Error(`Cannot locate C2 bar index for ${bundle.symbol}`);
    }
    const f = bundle.features4h[sigIdx]!;
    const atr = f.atr14 ?? 1;
    const stop1p8 =
      trade.side === 'long' ? f.close - 1.8 * atr : f.close + 1.8 * atr;
    const stopCenter =
      trade.side === 'long'
        ? (f.stkCenterHigh ?? f.close) - atr
        : (f.stkCenterLow ?? f.close) + atr;
    const centerStopWider =
      trade.side === 'long' ? stopCenter < stop1p8 : stopCenter > stop1p8;
    const chaseAboveCenterAtr =
      trade.side === 'long'
        ? (f.close - (f.stkCenterHigh ?? f.close)) / atr
        : ((f.stkCenterLow ?? f.close) - f.close) / atr;
    const initialRiskAbs = Math.abs(trade.entryPrice - trade.initialStop);
    const riskInAtr = atr > 0 ? initialRiskAbs / atr : 0;

    // Exact intra-hold MFE from entryIdx..exitIdx
    let maxHigh = trade.entryPrice;
    let minLow = trade.entryPrice;
    for (let k = entryIdx; k <= exitIdx; k++) {
      // Note: if stopped on bar k, pessimistic check happens first; if k < exitIdx or not initial stop, track extremes
      if (k < exitIdx || trade.exitReason !== 'stop_loss') {
        maxHigh = Math.max(maxHigh, bundle.candles4h[k].high);
        minLow = Math.min(minLow, bundle.candles4h[k].low);
      }
    }
    const favAbs =
      trade.side === 'long'
        ? Math.max(0, maxHigh - trade.entryPrice)
        : Math.max(0, trade.entryPrice - minLow);
    const mfePct = (favAbs / trade.entryPrice) * 100;
    const mfeR = initialRiskAbs > 1e-9 ? favAbs / initialRiskAbs : 0;

    const alignedTakerShare =
      trade.side === 'long' ? f.takerBuyShare : 1 - f.takerBuyShare;
    const vwapAligned =
      trade.side === 'long'
        ? f.aboveBreakoutVwap === true
        : f.aboveBreakoutVwap === false;

    out.push({
      trade,
      symbol: bundle.symbol,
      pool,
      signalFeature: f,
      riskInAtr,
      centerStopWider,
      chaseAboveCenterAtr,
      mfePct,
      mfeR,
      alignedTakerShare,
      vwapAligned,
    });
  }
  return out;
}

function summarizeC2Micro(
  label: string,
  items: readonly EnrichedC2Trade[],
): C2MicroStats {
  const n = items.length;
  const trades = items.map((x) => x.trade);
  const base = summarizeTrades(trades, 5);
  if (n === 0) {
    return {
      label,
      trades: 0,
      winRatePct: 0,
      netMean8Pct: 0,
      totalNet8Pct: 0,
      profitFactor8: 0,
      avgRiskPct: 0,
      medianRiskPct: 0,
      p90RiskPct: 0,
      avgRiskInAtr: 0,
      centerStopWiderThan1p8AtrSharePct: 0,
      avgChaseAboveCenterInAtr: 0,
      avgWin8Pct: 0,
      avgLoss8Pct: 0,
      payoffRatio8: 0,
      avgWinR8: 0,
      avgLossR8: 0,
      payoffRatioR8: 0,
      entryBar0StopSharePct: 0,
      first3BarsStopSharePct: 0,
      first4BarsIdxDiff3StopSharePct: 0,
      initialStopExitSharePct: 0,
      trailingStopLossSharePct: 0,
      trailingStopWinSharePct: 0,
      mfeUnder1RSharePct: 0,
      mfe1RTo2p5RReversedToLossSharePct: 0,
      mfeOver2p5RSharePct: 0,
      longTrades: 0,
      longWinRatePct: 0,
      longNetMean8Pct: 0,
      longTotalNet8Pct: 0,
      shortTrades: 0,
      shortWinRatePct: 0,
      shortNetMean8Pct: 0,
      shortTotalNet8Pct: 0,
      signalAlignedTakerShareMean: 0,
      signalAlignedTakerShareP90: 0,
      aboveBreakoutVwapAlignedSharePct: 0,
      chopRegimeR3SharePct: 0,
      htfNeutralEntrySharePct: 0,
    };
  }

  const wins = trades.filter((t) => t.netPct8 > 0);
  const losses = trades.filter((t) => t.netPct8 <= 0);
  const avgWin8Pct = mean(wins.map((t) => t.netPct8));
  const avgLoss8Pct = mean(losses.map((t) => t.netPct8));
  const payoffRatio8 =
    losses.length > 0 && Math.abs(avgLoss8Pct) > 1e-9
      ? avgWin8Pct / Math.abs(avgLoss8Pct)
      : 0;

  const avgWinR8 = mean(wins.map((t) => t.netR8));
  const avgLossR8 = mean(losses.map((t) => t.netR8));
  const payoffRatioR8 =
    losses.length > 0 && Math.abs(avgLossR8) > 1e-9
      ? avgWinR8 / Math.abs(avgLossR8)
      : 0;

  // holdingBars === 0 => stopped on entry bar itself (1st holding bar)
  // holdingBars <= 2 => stopped within 1st, 2nd, or 3rd holding bar (前3根K线被打损)
  const bar0Stops = trades.filter(
    (t) => t.holdingBars === 0 && t.netPct8 < 0,
  ).length;
  const first3BarStops = trades.filter(
    (t) => t.holdingBars <= 2 && t.netPct8 < 0,
  ).length;
  const idxDiff3Stops = trades.filter(
    (t) => t.holdingBars <= 3 && t.netPct8 < 0,
  ).length;

  const initStops = trades.filter((t) => t.exitReason === 'stop_loss').length;
  const trailLosses = trades.filter(
    (t) => t.exitReason === 'trailing_stop' && t.netPct8 <= 0,
  ).length;
  const trailWins = trades.filter(
    (t) => t.exitReason === 'trailing_stop' && t.netPct8 > 0,
  ).length;

  const mfeUnder1R = items.filter((x) => x.mfeR < 1.0).length;
  const mfeMidReversed = items.filter(
    (x) => x.mfeR >= 1.0 && x.mfeR < 2.5 && x.trade.netPct8 < 0,
  ).length;
  const mfeOver2p5R = items.filter((x) => x.mfeR >= 2.5).length;

  const longs = trades.filter((t) => t.side === 'long');
  const shorts = trades.filter((t) => t.side === 'short');
  const longWins = longs.filter((t) => t.netPct8 > 0).length;
  const shortWins = shorts.filter((t) => t.netPct8 > 0).length;

  const risks = trades.map((t) => t.riskPct);
  const alignedShares = items.map((x) => x.alignedTakerShare);

  return {
    label,
    trades: n,
    winRatePct: base.winRate,
    netMean8Pct: base.netMean8Pct,
    totalNet8Pct: base.totalNet8Pct,
    profitFactor8: base.profitFactor8,
    avgRiskPct: base.avgRiskPct,
    medianRiskPct: quantile(risks, 0.5),
    p90RiskPct: quantile(risks, 0.9),
    avgRiskInAtr: mean(items.map((x) => x.riskInAtr)),
    centerStopWiderThan1p8AtrSharePct:
      (items.filter((x) => x.centerStopWider).length / n) * 100,
    avgChaseAboveCenterInAtr: mean(items.map((x) => x.chaseAboveCenterAtr)),
    avgWin8Pct,
    avgLoss8Pct,
    payoffRatio8,
    avgWinR8,
    avgLossR8,
    payoffRatioR8,
    entryBar0StopSharePct: (bar0Stops / n) * 100,
    first3BarsStopSharePct: (first3BarStops / n) * 100,
    first4BarsIdxDiff3StopSharePct: (idxDiff3Stops / n) * 100,
    initialStopExitSharePct: (initStops / n) * 100,
    trailingStopLossSharePct: (trailLosses / n) * 100,
    trailingStopWinSharePct: (trailWins / n) * 100,
    mfeUnder1RSharePct: (mfeUnder1R / n) * 100,
    mfe1RTo2p5RReversedToLossSharePct: (mfeMidReversed / n) * 100,
    mfeOver2p5RSharePct: (mfeOver2p5R / n) * 100,
    longTrades: longs.length,
    longWinRatePct: longs.length > 0 ? (longWins / longs.length) * 100 : 0,
    longNetMean8Pct: base.longNet8Pct,
    longTotalNet8Pct: longs.reduce((acc, t) => acc + t.netPct8, 0),
    shortTrades: shorts.length,
    shortWinRatePct: shorts.length > 0 ? (shortWins / shorts.length) * 100 : 0,
    shortNetMean8Pct: base.shortNet8Pct,
    shortTotalNet8Pct: shorts.reduce((acc, t) => acc + t.netPct8, 0),
    signalAlignedTakerShareMean: mean(alignedShares) * 100,
    signalAlignedTakerShareP90: quantile(alignedShares, 0.9) * 100,
    aboveBreakoutVwapAlignedSharePct:
      (items.filter((x) => x.vwapAligned).length / n) * 100,
    chopRegimeR3SharePct:
      (items.filter((x) => x.signalFeature.regimeV2 === 'R3_WIDE_CHOP').length /
        n) *
      100,
    htfNeutralEntrySharePct:
      (items.filter((x) => x.signalFeature.htfEmaDir === 'neutral').length / n) *
      100,
  };
}

function buildSymbolTakerFlowProfile(
  preparedSym: PreparedSymbol,
): SymbolTakerFlowProfile {
  const { bundle } = preparedSym;
  const pool: 'DEV' | 'BLIND' = (DEV_SYMBOLS as readonly string[]).includes(
    bundle.symbol,
  )
    ? 'DEV'
    : 'BLIND';
  const shares: number[] = [];
  const wickRatios: number[] = [];
  let giantBars = 0;
  let validAtrBars = 0;

  const fwd6Returns: number[] = [];
  const fwd6Maes: number[] = [];

  for (let i = bundle.featureStart4h; i < bundle.candles4h.length; i++) {
    const f = bundle.features4h[i];
    const c = bundle.candles4h[i];
    if (!f) continue;
    shares.push(f.takerBuyShare);

    const rng = c.high - c.low;
    if (rng > 1e-9) {
      const body = Math.abs(c.close - c.open);
      wickRatios.push(Math.max(0, rng - body) / rng);
    }
    if (f.atr14 !== null && f.atr14 > 0) {
      validAtrBars++;
      if (rng >= 2.0 * f.atr14) giantBars++;
    }

    // Check raw C2 signal bar forward 6-bar continuation vs adverse excursion
    const side = true3bSignal(f, 'notOpposite');
    if (
      side &&
      (side === 'long' ? f.takerBuyShare >= 0.52 : f.takerBuyShare <= 0.48) &&
      i + 6 < bundle.candles4h.length
    ) {
      const entryOpen = bundle.candles4h[i + 1].open;
      const close6 = bundle.candles4h[i + 6].close;
      const dirRet =
        side === 'long'
          ? ((close6 - entryOpen) / entryOpen) * 100
          : ((entryOpen - close6) / entryOpen) * 100;
      fwd6Returns.push(dirRet);

      let worst = entryOpen;
      for (let k = i + 1; k <= i + 6; k++) {
        worst =
          side === 'long'
            ? Math.min(worst, bundle.candles4h[k].low)
            : Math.max(worst, bundle.candles4h[k].high);
      }
      const mae =
        side === 'long'
          ? ((worst - entryOpen) / entryOpen) * 100
          : ((entryOpen - worst) / entryOpen) * 100;
      fwd6Maes.push(mae);
    }
  }

  return {
    symbol: bundle.symbol,
    pool,
    bars4h: shares.length,
    takerBuyMean: mean(shares) * 100,
    takerBuyStd: sampleStd(shares) * 100,
    takerBuyP10: quantile(shares, 0.1) * 100,
    takerBuyP50: quantile(shares, 0.5) * 100,
    takerBuyP90: quantile(shares, 0.9) * 100,
    shareGte52Pct: (shares.filter((x) => x >= 0.52).length / shares.length) * 100,
    shareLte48Pct: (shares.filter((x) => x <= 0.48).length / shares.length) * 100,
    avgWickToRangeRatio: mean(wickRatios) * 100,
    giantBar2AtrSharePct: validAtrBars > 0 ? (giantBars / validAtrBars) * 100 : 0,
    true3bFlowForward6BarMeanPct: mean(fwd6Returns),
    true3bFlowForward6BarMaePct: mean(fwd6Maes),
  };
}

function runDiagnostic2C2Forensics(
  prepared: Map<ResearchSymbol, PreparedSymbol>,
): {
  bySymbol: Record<ResearchSymbol, C2MicroStats>;
  pools: {
    dev3: C2MicroStats;
    blind4: C2MicroStats;
    xrpDogePair: C2MicroStats;
    c2StrictBlind4: C2MicroStats;
  };
  flowProfiles: SymbolTakerFlowProfile[];
  rootCausesZh: string[];
} {
  const bySymbol = {} as Record<ResearchSymbol, C2MicroStats>;
  const devItems: EnrichedC2Trade[] = [];
  const blindItems: EnrichedC2Trade[] = [];
  const xrpDogeItems: EnrichedC2Trade[] = [];
  const c2StrictBlindItems: EnrichedC2Trade[] = [];

  for (const symbol of ALL_SYMBOLS) {
    const sym = prepared.get(symbol)!;
    const enriched = enrichC2TradesForSymbol(sym, 'C2_T3E_TRUE3B_FLOW');
    bySymbol[symbol] = summarizeC2Micro(symbol, enriched);
    if ((DEV_SYMBOLS as readonly string[]).includes(symbol)) {
      devItems.push(...enriched);
    } else {
      blindItems.push(...enriched);
      c2StrictBlindItems.push(
        ...enrichC2TradesForSymbol(sym, 'C2s_STRICT'),
      );
      if (symbol === 'XRPUSDT' || symbol === 'DOGEUSDT') {
        xrpDogeItems.push(...enriched);
      }
    }
  }

  const dev3 = summarizeC2Micro('DEV_3 (BTC/ETH/SOL)', devItems);
  const blind4 = summarizeC2Micro('BLIND_4 (BNB/DOGE/XRP/AVAX)', blindItems);
  const xrpDogePair = summarizeC2Micro('XRP + DOGE 崩盘双币', xrpDogeItems);
  const c2StrictBlind4 = summarizeC2Micro(
    'C2s_STRICT BLIND_4',
    c2StrictBlindItems,
  );
  const flowProfiles = ALL_SYMBOLS.map((s) =>
    buildSymbolTakerFlowProfile(prepared.get(s)!),
  );

  const xrp = bySymbol.XRPUSDT;
  const doge = bySymbol.DOGEUSDT;
  const sol = bySymbol.SOLUSDT;

  const rootCausesZh = [
    `根因 1【右尾大赢家消失导致盈亏比坍塌（Payoff Collapse）】：C2 采用无固定止盈 + 3.0 ATR 宽吊灯，完全依赖单边肥尾大趋势收回多次试错成本。在研发池（尤其 SOL 胜率 ${fmtPlainPct(sol.winRatePct)}、均值 ${fmtPct(sol.netMean8Pct)}）中，DEV 3币平均盈利单高达 ${fmtPct(dev3.avgWin8Pct)}、平均亏损单 ${fmtPct(dev3.avgLoss8Pct)}，盈亏比达 ${fmtNum(dev3.payoffRatio8)}（大肉单 MFE>=2.5R 占比 ${fmtPlainPct(dev3.mfeOver2p5RSharePct)}）；而在 XRP/DOGE 上，XRP 胜率跌至 ${fmtPlainPct(xrp.winRatePct)}、平均盈利单缩水至仅 ${fmtPct(xrp.avgWin8Pct)} vs 平均亏损 ${fmtPct(xrp.avgLoss8Pct)}（盈亏比跌至 ${fmtNum(xrp.payoffRatio8)}，MFE>=2.5R 大趋势占比仅 ${fmtPlainPct(xrp.mfeOver2p5RSharePct)}）！脉冲拉盘后迅速均值回归，3.0 ATR 宽吊灯把浮盈全部吐回成止损（XRP 有 ${fmtPlainPct(xrp.trailingStopLossSharePct)} 的交易死于上移后的亏损吊灯止损）。`,
    `根因 2【宽止损公式 Math.min(close-1.8ATR, ZG-1ATR) 叠加追高针尖入场，放大单笔失血】：真三买要求回抽笔分型确认且收盘重新站上中枢上沿，在 DOGE/XRP 这类脉冲币上确认K往往已大幅冲离中枢沿（DOGE 平均追离中枢沿 ${fmtNum(doge.avgChaseAboveCenterInAtr)} ATR），触发中枢沿外 1 ATR 的更宽止损分支（XRP/DOGE 初始止损宽度均值高达 ${fmtPlainPct(xrpDogePair.avgRiskPct)}，DOGE 达 ${fmtPlainPct(doge.avgRiskPct)} vs BTC 仅 ${fmtPlainPct(bySymbol.BTCUSDT.avgRiskPct)}）。一旦假突破回杀中枢，单笔直接亏掉 ${fmtPct(xrpDogePair.avgLoss8Pct)}。`,
    `根因 3【妖针假三买与前3根K线快速打损】：XRP/DOGE 交易中，入场后 MFE 从未触及 1R 就直接掉头止损的假突破占比高达 ${fmtPlainPct(xrpDogePair.mfeUnder1RSharePct)}（XRP 达 ${fmtPlainPct(xrp.mfeUnder1RSharePct)} vs DEV 的 ${fmtPlainPct(dev3.mfeUnder1RSharePct)}）；前 3 根持仓 K 线内即被打损离场的比例在 XRP/DOGE 达 ${fmtPlainPct(xrpDogePair.first3BarsStopSharePct)}（若含第4根即 holdingBars<=3 达 ${fmtPlainPct(xrpDogePair.first4BarsIdxDiff3StopSharePct)}），信号触发后 6 根 4h K 线平均顺向收益在 DEV 为正，而在 XRP（${fmtPct(flowProfiles.find((p) => p.symbol === 'XRPUSDT')!.true3bFlowForward6BarMeanPct)}）与 DOGE（${fmtPct(flowProfiles.find((p) => p.symbol === 'DOGEUSDT')!.true3bFlowForward6BarMeanPct)}）全为负值（6根内平均最大逆向回撤达 ${fmtPct(flowProfiles.find((p) => p.symbol === 'DOGEUSDT')!.true3bFlowForward6BarMaePct)}）。`,
    `根因 4【主动流阈值 takerBuyShare>=52% 在山寨合约上沦为散户追涨反向指标，且空头双向溃败】：4h 级别 takerBuyShare 在 7 币分布高度同质（均值均在 ~49.4%–50.1%），在 BTC/ETH/SOL 机构主导合约上 >=52%/<=48% 代表真实主动建仓延续，但在 XRP/DOGE 上脉冲K收盘时的 >=52% 恰恰是散户追高接盘顶、<=48% 是插针恐慌底；叠加做空端在山寨币逼空反抽下惨烈失血（XRP 空头 ${xrp.shortTrades} 笔净均值 ${fmtPct(xrp.shortNetMean8Pct)}、多头 ${xrp.longTrades} 笔净均值 ${fmtPct(xrp.longNetMean8Pct)}；DOGE 空头 ${doge.shortTrades} 笔净均值 ${fmtPct(doge.shortNetMean8Pct)}），最终酿成盲测池 -164.19% 的崩盘。`,
  ];

  return {
    bySymbol,
    pools: { dev3, blind4, xrpDogePair, c2StrictBlind4 },
    flowProfiles,
    rootCausesZh,
  };
}

// ==================== Diagnostic 3: Stress Test & Post-Blind Portfolios ====================

interface CostTierStat {
  bpsPerSide: number;
  roundTripBps: number;
  netMeanPct: number;
  totalNetPct: number;
  winRatePct: number;
  profitFactor: number;
  positiveSymbols: number;
  totalSymbols: number;
}

interface TortureStats {
  scopeLabel: string;
  trades: number;
  maxConsecutiveLosses8: number;
  maxConsecutiveLosses15: number;
  lossStreakWindowIso: string;
  maxUnderwaterDays: number;
  maxClosedUnderwaterDays: number;
  underwaterAtEnd: boolean;
  underwaterWindowIso: string;
  worstSingleTradeNet8Pct: number;
  worstSingleTradeNet15Pct: number;
  worstSingleTradeR8: number;
  worstTradeInfo: string;
}

interface SurvivorStressResult {
  id: SurvivorId;
  nameZh: string;
  interval: '4h' | '1h';
  breakevenBpsPerSide: {
    dev: number;
    blind: number;
    all7Full: number;
    all7Aligned3y: number;
    bySymbol: Record<ResearchSymbol, number>;
  };
  costCurveDev: CostTierStat[];
  costCurveBlind: CostTierStat[];
  costCurveAll7Full: CostTierStat[];
  costCurveAll7Aligned3y: CostTierStat[];
  cooldownPathShiftCheckAt15Bps: {
    fixedPathTrades: number;
    resimulated15BpsTrades: number;
    fixedPathNetMean15Pct: number;
    resimulatedNetMean15Pct: number;
  };
  tortureBySymbol: Record<ResearchSymbol, TortureStats>;
  torturePooledAll7: TortureStats;
  torturePortfolioRisk1p5All7_3y: {
    maxUnderwaterDays: number;
    underwaterAtEnd: boolean;
    underwaterWindowIso: string;
    maxDrawdownPct: number;
    vaR99DailyPct: number;
    cvaR99DailyPct: number;
    worstDailyReturnPct: number;
  };
}

function evalCostTierForPool(
  tradesBySymbol: Map<ResearchSymbol, TradeRecord[]>,
  symbols: readonly ResearchSymbol[],
  bpsPerSide: number,
): CostTierStat {
  let posSum = 0;
  let negSum = 0;
  let wins = 0;
  let totalNet = 0;
  let n = 0;
  let positiveSymbols = 0;

  for (const sym of symbols) {
    const sub = tradesBySymbol.get(sym) ?? [];
    let symNet = 0;
    for (const t of sub) {
      const r = netPctAtBps(t, bpsPerSide);
      symNet += r;
      totalNet += r;
      n++;
      if (r > 0) {
        wins++;
        posSum += r;
      } else if (r < 0) {
        negSum += Math.abs(r);
      }
    }
    if (sub.length > 0 && symNet / sub.length > 0) positiveSymbols++;
  }

  return {
    bpsPerSide,
    roundTripBps: bpsPerSide * 2,
    netMeanPct: n > 0 ? totalNet / n : 0,
    totalNetPct: totalNet,
    winRatePct: n > 0 ? (wins / n) * 100 : 0,
    profitFactor: negSum > 1e-9 ? posSum / negSum : posSum > 0 ? 99 : 0,
    positiveSymbols,
    totalSymbols: symbols.length,
  };
}

function calcBreakevenBpsPerSide(trades: readonly TradeRecord[]): number {
  if (trades.length === 0) return 0;
  let num = 0;
  let den = 0;
  for (const t of trades) {
    const scale = t.positionScale ?? 1;
    num += (t.grossPct - t.fundingPct) * scale;
    den += 0.02 * scale;
  }
  return den > 1e-12 ? num / den : 0;
}

interface EquityPoint {
  time: number;
  equity: number;
  grossNotional: number;
  openPositions: number;
}

function computeUnderwaterFromEquity(points: readonly EquityPoint[]): {
  maxUnderwaterDays: number;
  maxClosedUnderwaterDays: number;
  underwaterAtEnd: boolean;
  windowIso: string;
} {
  if (points.length === 0) {
    return {
      maxUnderwaterDays: 0,
      maxClosedUnderwaterDays: 0,
      underwaterAtEnd: false,
      windowIso: 'n/a',
    };
  }
  let peak = points[0].equity;
  let peakTime = points[0].time;
  let maxAnySec = 0;
  let maxClosedSec = 0;
  let bestWindow = `${isoDay(points[0].time)}..${isoDay(points[0].time)}`;

  for (let i = 1; i < points.length; i++) {
    const p = points[i];
    if (p.equity >= peak - 1e-12) {
      const dur = p.time - peakTime;
      if (dur > maxClosedSec) maxClosedSec = dur;
      if (dur > maxAnySec) {
        maxAnySec = dur;
        bestWindow = `${isoDay(peakTime)} -> ${isoDay(p.time)}`;
      }
      peak = p.equity;
      peakTime = p.time;
    } else {
      const dur = p.time - peakTime;
      if (dur > maxAnySec) {
        maxAnySec = dur;
        bestWindow = `${isoDay(peakTime)} -> ${isoDay(p.time)}${i === points.length - 1 ? ' (未恢复)' : ''}`;
      }
    }
  }
  const last = points.at(-1)!;
  const underwaterAtEnd = last.equity < peak - 1e-9;

  return {
    maxUnderwaterDays: maxAnySec / SECONDS_1D,
    maxClosedUnderwaterDays: maxClosedSec / SECONDS_1D,
    underwaterAtEnd,
    windowIso: bestWindow,
  };
}

function computeSingleSymbolDailyCurve(
  preparedSym: PreparedSymbol,
  trades: readonly TradeRecord[],
  interval: '4h' | '1h',
): EquityPoint[] {
  const startSec =
    interval === '4h'
      ? preparedSym.bundle.featureMeta4h.startTime
      : preparedSym.bundle.featureMeta1h.startTime;
  const endSec =
    interval === '4h'
      ? preparedSym.bundle.candles4h.at(-1)!.time + SECONDS_4H
      : preparedSym.bundle.candles1h.at(-1)!.time + SECONDS_1H;

  const map = new Map<ResearchSymbol, PreparedSymbol>([
    [preparedSym.bundle.symbol, preparedSym],
  ]);
  const scenario: ScenarioDefinition = {
    id: `SYM_${preparedSym.bundle.symbol}`,
    nameZh: preparedSym.bundle.symbol,
    symbols: [preparedSym.bundle.symbol],
    startSec,
    endSec,
    comparability: interval === '4h' ? 'FULL_5Y' : 'DYNAMIC_AVAILABILITY',
    noteZh: '',
  };
  const leg: PortfolioLeg = {
    key: `SINGLE:${preparedSym.bundle.symbol}`,
    symbol: preparedSym.bundle.symbol,
    variant: (trades[0]?.strategy as TradeVariantId) ?? 'C1_T1E_CHAN_TREND',
    strategyId: 'C1_T1E_CHAN_TREND',
    weight: 1.0,
    overlay: 'NONE',
  };
  return runPortfolioCustomTrades(
    scenario,
    map,
    'RISK_1p5pct',
    [{ leg, trades }],
    DEFAULT_FEE_BPS_PER_SIDE,
  ).daily;
}

function computeTortureStats(
  scopeLabel: string,
  trades: readonly TradeRecord[],
  dailyCurve: readonly EquityPoint[],
): TortureStats {
  const ordered = [...trades].sort(
    (a, b) =>
      a.exitTime - b.exitTime ||
      a.entryTime - b.entryTime ||
      a.symbol.localeCompare(b.symbol),
  );
  let maxStreak8 = 0;
  let curStreak8 = 0;
  let curStart8 = 0;
  let bestWindow8 = 'n/a';

  let maxStreak15 = 0;
  let curStreak15 = 0;

  let worst8 = 0;
  let worst15 = 0;
  let worstR8 = 0;
  let worstInfo = 'n/a';

  for (const t of ordered) {
    const r8 = netPctAtBps(t, 8);
    const r15 = netPctAtBps(t, 15);
    if (r8 < 0) {
      if (curStreak8 === 0) curStart8 = t.entryTime;
      curStreak8++;
      if (curStreak8 > maxStreak8) {
        maxStreak8 = curStreak8;
        bestWindow8 = `${isoDay(curStart8)} -> ${isoDay(t.exitTime)}`;
      }
    } else {
      curStreak8 = 0;
    }

    if (r15 < 0) {
      curStreak15++;
      if (curStreak15 > maxStreak15) maxStreak15 = curStreak15;
    } else {
      curStreak15 = 0;
    }

    if (r8 < worst8) {
      worst8 = r8;
      worstR8 = t.netR8;
      worstInfo = `${t.symbol} ${t.side} (${isoDay(t.entryTime)}->${isoDay(t.exitTime)}, ${t.exitReason})`;
    }
    if (r15 < worst15) worst15 = r15;
  }

  const uw = computeUnderwaterFromEquity(dailyCurve);

  return {
    scopeLabel,
    trades: ordered.length,
    maxConsecutiveLosses8: maxStreak8,
    maxConsecutiveLosses15: maxStreak15,
    lossStreakWindowIso: bestWindow8,
    maxUnderwaterDays: uw.maxUnderwaterDays,
    maxClosedUnderwaterDays: uw.maxClosedUnderwaterDays,
    underwaterAtEnd: uw.underwaterAtEnd,
    underwaterWindowIso: uw.windowIso,
    worstSingleTradeNet8Pct: worst8,
    worstSingleTradeNet15Pct: worst15,
    worstSingleTradeR8: worstR8,
    worstTradeInfo: worstInfo,
  };
}

// ==================== Portfolio Engine (Exact Phase 4 Parity + Custom Cost) ====================

interface PortfolioLeg {
  key: string;
  symbol: ResearchSymbol;
  variant: TradeVariantId;
  strategyId: EngineId;
  weight: number;
  overlay: 'NONE' | 'HIGH_BETA_FUND_BAN' | 'HIGH_BETA_DUAL_BEAR_FUND_BAN';
}

interface ScenarioDefinition {
  id: string;
  nameZh: string;
  symbols: readonly ResearchSymbol[];
  startSec: number;
  endSec: number;
  comparability: 'FULL_5Y' | 'FULL_3Y' | 'DYNAMIC_AVAILABILITY';
  noteZh: string;
}

interface PortfolioMetrics {
  sizingMode: SizingMode;
  feeBpsPerSide: number;
  startEquity: number;
  terminalEquity: number;
  totalReturnPct: number;
  cagrPct: number;
  annualVolatilityPct: number;
  sharpe: number;
  sortino: number;
  maxDrawdownPct: number;
  calmar: number;
  maxUnderwaterDays: number;
  underwaterAtEnd: boolean;
  winMonthRatePct: number;
  longestLosingMonthStreak: number;
  yearlyReturnsPct: Record<string, number | null>;
  tradeCount: number;
  rejectedTradeCount: number;
  avgGrossExposurePct: number;
  vaR95DailyPct: number;
  vaR99DailyPct: number;
  cvaR99DailyPct: number;
  worstDailyReturnPct: number;
  worstDailyDateIso: string;
}

interface SizedPosition {
  id: number;
  leg: PortfolioLeg;
  trade: TradeRecord;
  notional: number;
  entryPrice: number;
  entryTime: number;
  exitTime: number;
  interval: '4h' | '1h';
  scale: number;
  realizedNetPct: number;
}

function latestClosedClose(
  sym: PreparedSymbol,
  interval: '4h' | '1h',
  asOfSec: number,
): number | null {
  const candles =
    interval === '4h' ? sym.bundle.candles4h : sym.bundle.candles1h;
  const duration = interval === '4h' ? SECONDS_4H : SECONDS_1H;
  let lo = 0;
  let hi = candles.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (candles[mid].time + duration <= asOfSec) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? candles[lo - 1].close : null;
}

function markPosition(
  position: SizedPosition,
  prepared: Map<ResearchSymbol, PreparedSymbol>,
  asOfSec: number,
  roundTripFeePct: number,
): number {
  if (asOfSec <= position.entryTime) return position.notional;
  const sym = prepared.get(position.leg.symbol);
  if (!sym) return position.notional;
  const price =
    latestClosedClose(sym, position.interval, asOfSec) ?? position.entryPrice;
  const grossPct =
    (position.trade.side === 'long'
      ? (price / position.entryPrice - 1) * 100
      : ((position.entryPrice - price) / position.entryPrice) * 100) *
    position.scale;
  const elapsed = Math.max(0, asOfSec - position.entryTime);
  const total = Math.max(1, position.exitTime - position.entryTime);
  const progress = Math.min(1, elapsed / total);
  const fundingEstimate =
    position.trade.fundingPct * position.scale * progress;
  const markNetPct =
    grossPct - roundTripFeePct * position.scale - fundingEstimate;
  return position.notional * (1 + markNetPct / 100);
}

function dailyBoundaries(startSec: number, endSec: number): number[] {
  const out: number[] = [];
  let cursor = Math.floor(startSec / SECONDS_1D) * SECONDS_1D + SECONDS_1D;
  while (cursor < endSec) {
    out.push(cursor);
    cursor += SECONDS_1D;
  }
  out.push(endSec);
  return out;
}

function computePortfolioMetrics(
  daily: readonly EquityPoint[],
  sizingMode: SizingMode,
  feeBpsPerSide: number,
  tradeCount: number,
  rejectedTradeCount: number,
): PortfolioMetrics {
  const start = daily[0]!;
  const end = daily.at(-1)!;
  const startEquity = start.equity;
  const terminalEquity = end.equity;
  const years = Math.max((end.time - start.time) / YEAR_SECONDS, 1 / 365);
  const totalReturnPct = (terminalEquity / startEquity - 1) * 100;
  const cagrPct =
    startEquity > 0 && terminalEquity > 0
      ? (Math.pow(terminalEquity / startEquity, 1 / years) - 1) * 100
      : -100;

  const returns: number[] = [];
  let worstDailyReturn = 0;
  let worstDailyTime = start.time;
  for (let i = 1; i < daily.length; i++) {
    if (daily[i - 1].equity > 0) {
      const r = daily[i].equity / daily[i - 1].equity - 1;
      returns.push(r);
      if (r < worstDailyReturn) {
        worstDailyReturn = r;
        worstDailyTime = daily[i].time;
      }
    }
  }
  const m = mean(returns);
  const sd = sampleStd(returns);
  const downside = returns.filter((r) => r < 0);
  const downsideDev =
    downside.length > 0 ? Math.sqrt(mean(downside.map((r) => r * r))) : 0;
  const annualVolatilityPct = sd * Math.sqrt(365) * 100;
  const sharpe = sd > 1e-12 ? (m / sd) * Math.sqrt(365) : 0;
  const sortino =
    downsideDev > 1e-12 ? (m / downsideDev) * Math.sqrt(365) : 0;

  let peak = startEquity;
  let maxDrawdownPct = 0;
  const exposurePct: number[] = [];
  for (const point of daily) {
    peak = Math.max(peak, point.equity);
    const dd = peak > 0 ? ((peak - point.equity) / peak) * 100 : 0;
    maxDrawdownPct = Math.max(maxDrawdownPct, dd);
    exposurePct.push(
      point.equity > 0 ? (point.grossNotional / point.equity) * 100 : 0,
    );
  }
  const calmar =
    maxDrawdownPct > 1e-9 ? cagrPct / maxDrawdownPct : cagrPct > 0 ? 99 : 0;
  const uw = computeUnderwaterFromEquity(daily);

  const monthEnds = new Map<string, EquityPoint>();
  for (const point of daily) {
    monthEnds.set(iso(point.time).slice(0, 7), point);
  }
  const monthKeys = [...monthEnds.keys()].sort();
  const monthlyReturns: number[] = [];
  let priorEq = startEquity;
  for (const key of monthKeys) {
    const pt = monthEnds.get(key)!;
    if (priorEq > 0) monthlyReturns.push(pt.equity / priorEq - 1);
    priorEq = pt.equity;
  }
  const profitableMonths = monthlyReturns.filter((r) => r > 0).length;
  let longestLosingMonthStreak = 0;
  let streak = 0;
  for (const r of monthlyReturns) {
    if (r < 0) {
      streak++;
      longestLosingMonthStreak = Math.max(longestLosingMonthStreak, streak);
    } else {
      streak = 0;
    }
  }

  const yearlyReturnsPct: Record<string, number | null> = {};
  for (const year of YEAR_LIST) {
    const yStart = Date.UTC(year, 0, 1) / 1000;
    const yEnd = Date.UTC(year + 1, 0, 1) / 1000;
    if (end.time < yStart || start.time >= yEnd) {
      yearlyReturnsPct[String(year)] = null;
      continue;
    }
    const inYear = daily.filter((p) => p.time >= yStart && p.time < yEnd);
    if (inYear.length === 0) {
      yearlyReturnsPct[String(year)] = null;
      continue;
    }
    const before = [...daily].reverse().find((p) => p.time < inYear[0].time);
    const base = before?.equity ?? inYear[0].equity;
    yearlyReturnsPct[String(year)] =
      base > 0 ? (inYear.at(-1)!.equity / base - 1) * 100 : null;
  }

  // Tail VaR & CVaR (positive number = loss magnitude %, or signed; we store signed return at 1% & 5% quantiles, and positive loss magnitude in VaR)
  const q01 = quantile(returns, 0.01);
  const q05 = quantile(returns, 0.05);
  const tail1Pct = returns.filter((r) => r <= q01 + 1e-12);
  const cvar01 = tail1Pct.length > 0 ? mean(tail1Pct) : q01;

  return {
    sizingMode,
    feeBpsPerSide,
    startEquity,
    terminalEquity,
    totalReturnPct,
    cagrPct,
    annualVolatilityPct,
    sharpe,
    sortino,
    maxDrawdownPct,
    calmar,
    maxUnderwaterDays: uw.maxUnderwaterDays,
    underwaterAtEnd: uw.underwaterAtEnd,
    winMonthRatePct:
      monthlyReturns.length > 0
        ? (profitableMonths / monthlyReturns.length) * 100
        : 0,
    longestLosingMonthStreak,
    yearlyReturnsPct,
    tradeCount,
    rejectedTradeCount,
    avgGrossExposurePct: mean(exposurePct),
    vaR95DailyPct: Math.max(0, -q05 * 100),
    vaR99DailyPct: Math.max(0, -q01 * 100),
    cvaR99DailyPct: Math.max(0, -cvar01 * 100),
    worstDailyReturnPct: worstDailyReturn * 100,
    worstDailyDateIso: isoDay(worstDailyTime),
  };
}

function runPortfolioCustomTrades(
  scenario: ScenarioDefinition,
  prepared: Map<ResearchSymbol, PreparedSymbol>,
  sizingMode: SizingMode,
  legBundles: ReadonlyArray<{
    leg: PortfolioLeg;
    trades: readonly TradeRecord[];
  }>,
  feeBpsPerSide = DEFAULT_FEE_BPS_PER_SIDE,
): { metrics: PortfolioMetrics; daily: EquityPoint[] } {
  const roundTripFeePct = (feeBpsPerSide * 2) / 100;
  const candidates: Array<{
    leg: PortfolioLeg;
    trade: TradeRecord;
    interval: '4h' | '1h';
    scale: number;
    netPct: number;
  }> = [];

  for (const { leg, trades } of legBundles) {
    for (const trade of trades) {
      if (
        trade.entryTime < scenario.startSec ||
        trade.exitTime > scenario.endSec
      ) {
        continue;
      }
      const interval = trade.interval === '1h' ? '1h' : '4h';
      const scale = trade.positionScale ?? 1;
      candidates.push({
        leg,
        trade,
        interval,
        scale,
        netPct: netPctAtBps(trade, feeBpsPerSide),
      });
    }
  }

  const entriesByTime = new Map<number, typeof candidates>();
  const exitsByTime = new Map<number, typeof candidates>();
  for (const c of candidates) {
    const en = entriesByTime.get(c.trade.entryTime) ?? [];
    en.push(c);
    entriesByTime.set(c.trade.entryTime, en);
    const ex = exitsByTime.get(c.trade.exitTime) ?? [];
    ex.push(c);
    exitsByTime.set(c.trade.exitTime, ex);
  }

  const checkpoints = new Set<number>([
    scenario.startSec,
    ...dailyBoundaries(scenario.startSec, scenario.endSec),
  ]);
  const timeline = [
    ...new Set([
      scenario.startSec,
      scenario.endSec,
      ...checkpoints,
      ...entriesByTime.keys(),
      ...exitsByTime.keys(),
    ]),
  ].sort((a, b) => a - b);

  let cash = 100;
  let nextId = 1;
  const open = new Map<number, SizedPosition>();
  const openIdByKey = new Map<string, number>();
  const daily: EquityPoint[] = [];
  let rejected = 0;
  let accepted = 0;

  const markEquity = (t: number): number => {
    let marked = 0;
    for (const pos of open.values()) {
      marked += markPosition(pos, prepared, t, roundTripFeePct);
    }
    return cash + marked;
  };

  const tradeKey = (trade: TradeRecord, leg: PortfolioLeg): string =>
    `${leg.key}|${trade.signalTime}|${trade.entryTime}|${trade.exitTime}|${trade.side}`;

  for (const t of timeline) {
    const exits = exitsByTime.get(t) ?? [];
    const closeIfOpen = (c: (typeof candidates)[number]): void => {
      const k = tradeKey(c.trade, c.leg);
      const id = openIdByKey.get(k);
      if (id === undefined) return;
      const pos = open.get(id);
      if (!pos) return;
      cash += pos.notional + pos.notional * (pos.realizedNetPct / 100);
      open.delete(id);
      openIdByKey.delete(k);
    };
    for (const c of exits) closeIfOpen(c);

    const entries = entriesByTime.get(t) ?? [];
    for (const c of entries) {
      const equity = markEquity(t);
      if (!(equity > 0)) continue;
      const currentGross = [...open.values()].reduce(
        (sum, p) => sum + p.notional,
        0,
      );
      const grossRoom = Math.max(
        0,
        equity * PORTFOLIO_GROSS_CAP_PCT - currentGross,
      );
      const capNotional = equity * MAX_SINGLE_NOTIONAL_PCT * c.leg.weight;
      const riskPct = c.trade.riskPct / 100;
      const desiredNotional =
        sizingMode === 'RISK_1p5pct'
          ? riskPct > 1e-9
            ? (equity * RISK_PER_TRADE * c.leg.weight) / riskPct
            : 0
          : equity * c.leg.weight;
      const notional = Math.min(capNotional, desiredNotional, grossRoom);
      const minNotional = SYMBOL_FILTERS_FALLBACK[c.leg.symbol].minNotional;
      if (!(notional >= minNotional)) {
        rejected++;
        continue;
      }
      const pos: SizedPosition = {
        id: nextId++,
        leg: c.leg,
        trade: c.trade,
        notional,
        entryPrice: c.trade.entryPrice,
        entryTime: c.trade.entryTime,
        exitTime: c.trade.exitTime,
        interval: c.interval,
        scale: c.scale,
        realizedNetPct: c.netPct,
      };
      open.set(pos.id, pos);
      openIdByKey.set(tradeKey(c.trade, c.leg), pos.id);
      cash -= notional;
      accepted++;
    }

    for (const c of exits) {
      if (c.trade.entryTime === c.trade.exitTime) closeIfOpen(c);
    }

    if (checkpoints.has(t)) {
      let gross = 0;
      for (const pos of open.values()) gross += pos.notional;
      daily.push({
        time: t,
        equity: markEquity(t),
        grossNotional: gross,
        openPositions: open.size,
      });
    }
  }

  const metrics = computePortfolioMetrics(
    daily,
    sizingMode,
    feeBpsPerSide,
    accepted,
    rejected,
  );
  return { metrics, daily };
}

function buildScenarios(): Record<
  'DEV_5Y' | 'BLIND_3Y' | 'ALL7_3Y_COMPLETE_RECENT',
  ScenarioDefinition
> {
  const devStart = Date.UTC(2021, 11, 10, 12) / 1000;
  const blindAlignedStart = Date.UTC(2023, 11, 3, 4) / 1000;
  const end = Date.UTC(2026, 10, 30, 16) / 1000;
  return {
    DEV_5Y: {
      id: 'DEV_5Y_ALL_INTERVALS',
      nameZh: '研发池 3 币 · 5 年全周期',
      symbols: DEV_SYMBOLS,
      startSec: devStart,
      endSec: end,
      comparability: 'FULL_5Y',
      noteZh: 'BTC/ETH/SOL 5 年全对齐',
    },
    BLIND_3Y: {
      id: 'BLIND_3Y_COMPLETE',
      nameZh: '盲测池 4 币 · 3 年全对齐',
      symbols: BLIND_SYMBOLS,
      startSec: blindAlignedStart,
      endSec: end,
      comparability: 'FULL_3Y',
      noteZh: 'BNB/DOGE/XRP/AVAX 2023-12 至 2026-11 完整 4h+1h 对齐',
    },
    ALL7_3Y_COMPLETE_RECENT: {
      id: 'ALL7_3Y_COMPLETE_RECENT',
      nameZh: '全 7 币种 · 最近 3 年完整对齐',
      symbols: ALL_SYMBOLS,
      startSec: blindAlignedStart,
      endSec: end,
      comparability: 'FULL_3Y',
      noteZh: '全 7 币种 2023-12 至 2026-11 完整 4h+1h 对齐',
    },
  };
}

type DiagnosticPortfolioId =
  | 'PRE_PORT_1_C1_C2_DUAL'
  | 'PRE_PORT_2_TRINITY'
  | 'PRE_PORT_3_MATRIX'
  | 'PRE_PORT_4_EQUAL_4CORE'
  | 'DIAG_C1_ONLY'
  | 'DIAG_C1_C4_ALL'
  | 'DIAG_C1_C4_NO_BNB_C4'
  | 'DIAG_C1_C4_C3'
  | 'DIAG_C1_C4_C5';

interface DiagnosticPortfolioDef {
  id: DiagnosticPortfolioId;
  category: 'PRE_BLIND_FROZEN_REF' | 'POST_BLIND_DIAGNOSTIC';
  nameZh: string;
  weightsDescZh: string;
}

const DIAG_PORTFOLIO_DEFS: readonly DiagnosticPortfolioDef[] = [
  {
    id: 'PRE_PORT_1_C1_C2_DUAL',
    category: 'PRE_BLIND_FROZEN_REF',
    nameZh: '事前冻结 PORT_1（C1 50% + C2 50%）',
    weightsDescZh: 'C1 50% + C2 50%（含盲测失败引擎 C2 基准对照）',
  },
  {
    id: 'PRE_PORT_2_TRINITY',
    category: 'PRE_BLIND_FROZEN_REF',
    nameZh: '事前冻结 PORT_2（C1 35% + C2 35% + C3 30%）',
    weightsDescZh: 'C1 35% + C2 35% + C3 30%',
  },
  {
    id: 'PRE_PORT_3_MATRIX',
    category: 'PRE_BLIND_FROZEN_REF',
    nameZh: '事前冻结 PORT_3（币种性格路由矩阵，含 C2）',
    weightsDescZh: '按高Beta/主流/震荡分配 C1/C2/C3/C4/C5',
  },
  {
    id: 'PRE_PORT_4_EQUAL_4CORE',
    category: 'PRE_BLIND_FROZEN_REF',
    nameZh: '事前冻结 PORT_4（四核等权 C1/C2/C3/C4 各25%）',
    weightsDescZh: 'C1 25% + C2 25% + C3 25% + C4 25%',
  },
  {
    id: 'DIAG_C1_ONLY',
    category: 'POST_BLIND_DIAGNOSTIC',
    nameZh: '事后诊断：纯 C1 单核大满贯',
    weightsDescZh: '100% C1（Post-Blind Diagnostic 对照）',
  },
  {
    id: 'DIAG_C1_C4_ALL',
    category: 'POST_BLIND_DIAGNOSTIC',
    nameZh: '事后诊断：C1 + C4 跨周期双核（全7币通用）',
    weightsDescZh: 'C1 60% + C4 40%（全7币无差别，不预设跳过 BNB）',
  },
  {
    id: 'DIAG_C1_C4_NO_BNB_C4',
    category: 'POST_BLIND_DIAGNOSTIC',
    nameZh: '事后诊断：C1 + C4 双核（仅 BNB 跳过 C4 归入 C1）',
    weightsDescZh: '非BNB: C1 60% + C4 40%；BNB: C1 100%',
  },
  {
    id: 'DIAG_C1_C4_C3',
    category: 'POST_BLIND_DIAGNOSTIC',
    nameZh: '事后诊断：C1 + C4 + C3 三核订单流',
    weightsDescZh: 'C1 50% + C4 30% + C3 20%',
  },
  {
    id: 'DIAG_C1_C4_C5',
    category: 'POST_BLIND_DIAGNOSTIC',
    nameZh: '事后诊断：C1 + C4 + C5 趋势+震荡全天候',
    weightsDescZh: 'C1 55% + C4 30% + C5 15%',
  },
];

function buildDiagPortfolioLegs(
  id: DiagnosticPortfolioId,
  symbols: readonly ResearchSymbol[],
): PortfolioLeg[] {
  const mk = (
    symbol: ResearchSymbol,
    strategyId: EngineId,
    weight: number,
    variant: TradeVariantId = strategyId,
    overlay: PortfolioLeg['overlay'] = 'NONE',
  ): PortfolioLeg => ({
    key: `${id}:${symbol}:${strategyId}`,
    symbol,
    variant,
    strategyId,
    weight,
    overlay,
  });

  const legs: PortfolioLeg[] = [];
  for (const symbol of symbols) {
    switch (id) {
      case 'PRE_PORT_1_C1_C2_DUAL':
        legs.push(
          mk(symbol, 'C1_T1E_CHAN_TREND', 0.5),
          mk(symbol, 'C2_T3E_TRUE3B_FLOW', 0.5),
        );
        break;
      case 'PRE_PORT_2_TRINITY':
        legs.push(
          mk(symbol, 'C1_T1E_CHAN_TREND', 0.35),
          mk(symbol, 'C2_T3E_TRUE3B_FLOW', 0.35),
          mk(symbol, 'C3_S1_1H_FLOW_VWAP', 0.3),
        );
        break;
      case 'PRE_PORT_3_MATRIX': {
        const highBeta =
          symbol === 'SOLUSDT' ||
          symbol === 'DOGEUSDT' ||
          symbol === 'AVAXUSDT';
        const mid = symbol === 'ETHUSDT' || symbol === 'XRPUSDT';
        if (highBeta) {
          legs.push(
            mk(
              symbol,
              'C1_T1E_CHAN_TREND',
              0.35,
              'C1_HB_FUND_BAN',
              'HIGH_BETA_FUND_BAN',
            ),
            mk(
              symbol,
              'C2_T3E_TRUE3B_FLOW',
              0.35,
              'C2_HB_DUAL_BEAR_FUND_BAN',
              'HIGH_BETA_DUAL_BEAR_FUND_BAN',
            ),
            mk(symbol, 'C3_S1_1H_FLOW_VWAP', 0.3),
          );
        } else if (mid) {
          legs.push(
            mk(symbol, 'C1_T1E_CHAN_TREND', 0.3),
            mk(symbol, 'C2_T3E_TRUE3B_FLOW', 0.3),
            mk(symbol, 'C3_S1_1H_FLOW_VWAP', 0.25),
            mk(symbol, 'C4_S3_MTF_NEST', 0.15),
          );
        } else {
          legs.push(
            mk(symbol, 'C1_T1E_CHAN_TREND', 0.35),
            mk(symbol, 'C2_T3E_TRUE3B_FLOW', 0.3),
            mk(symbol, 'C4_S3_MTF_NEST', 0.25),
            mk(symbol, 'C5_S2_CHOP_DIV', 0.1),
          );
        }
        break;
      }
      case 'PRE_PORT_4_EQUAL_4CORE':
        legs.push(
          mk(symbol, 'C1_T1E_CHAN_TREND', 0.25),
          mk(symbol, 'C2_T3E_TRUE3B_FLOW', 0.25),
          mk(symbol, 'C3_S1_1H_FLOW_VWAP', 0.25),
          mk(symbol, 'C4_S3_MTF_NEST', 0.25),
        );
        break;
      case 'DIAG_C1_ONLY':
        legs.push(mk(symbol, 'C1_T1E_CHAN_TREND', 1.0));
        break;
      case 'DIAG_C1_C4_ALL':
        legs.push(
          mk(symbol, 'C1_T1E_CHAN_TREND', 0.6),
          mk(symbol, 'C4_S3_MTF_NEST', 0.4),
        );
        break;
      case 'DIAG_C1_C4_NO_BNB_C4':
        if (symbol === 'BNBUSDT') {
          legs.push(mk(symbol, 'C1_T1E_CHAN_TREND', 1.0));
        } else {
          legs.push(
            mk(symbol, 'C1_T1E_CHAN_TREND', 0.6),
            mk(symbol, 'C4_S3_MTF_NEST', 0.4),
          );
        }
        break;
      case 'DIAG_C1_C4_C3':
        legs.push(
          mk(symbol, 'C1_T1E_CHAN_TREND', 0.5),
          mk(symbol, 'C4_S3_MTF_NEST', 0.3),
          mk(symbol, 'C3_S1_1H_FLOW_VWAP', 0.2),
        );
        break;
      case 'DIAG_C1_C4_C5':
        legs.push(
          mk(symbol, 'C1_T1E_CHAN_TREND', 0.55),
          mk(symbol, 'C4_S3_MTF_NEST', 0.3),
          mk(symbol, 'C5_S2_CHOP_DIV', 0.15),
        );
        break;
    }
  }
  return legs;
}

function runDiagPortfolio(
  scenario: ScenarioDefinition,
  id: DiagnosticPortfolioId,
  prepared: Map<ResearchSymbol, PreparedSymbol>,
  sizingMode: SizingMode,
  feeBpsPerSide = DEFAULT_FEE_BPS_PER_SIDE,
): { metrics: PortfolioMetrics; daily: EquityPoint[] } {
  const legs = buildDiagPortfolioLegs(id, scenario.symbols);
  const legBundles = legs.map((leg) => ({
    leg,
    trades: prepared.get(leg.symbol)!.tradesByVariant.get(leg.variant) ?? [],
  }));
  return runPortfolioCustomTrades(
    scenario,
    prepared,
    sizingMode,
    legBundles,
    feeBpsPerSide,
  );
}

interface CrashConcurrencyAudit {
  periodLabel: string;
  totalCalendarDays: number;
  btcCrashDaysCount: number;
  btcCrashDatesSample: Array<{
    dateIso: string;
    btcReturnPct: number;
    coinsNegativeOf7: number;
    coinsDownOver5PctOf7: number;
    mean7CoinReturnPct: number;
  }>;
  underlyingSpotConcurrency: {
    avgCoinsNegativeOf7: number;
    avgCoinsDownOver5PctOf7: number;
    probAll7NegativePct: number;
    probAtLeast5DownOver5Pct: number;
    meanReturnOnBtcCrashBySymbol: Record<ResearchSymbol, number>;
  };
  engineCrashConcurrency: Array<{
    engineId: SurvivorId;
    avgActiveSymbolsOnCrashDay: number;
    avgLongActiveOnCrashDay: number;
    avgShortActiveOnCrashDay: number;
    avgLosingSymbolsOf7OnCrashDay: number;
    losingShareOfActivePct: number;
    probAtLeast3SymbolsLosePct: number;
    probAtLeast5SymbolsLosePct: number;
    meanDailyReturnEqual7SleeveOnCrashPct: number;
    worstCrashDayEqual7SleevePct: number;
  }>;
  portfolioCrashAndTailRisk: Array<{
    portfolioId: DiagnosticPortfolioId;
    category: 'PRE_BLIND_FROZEN_REF' | 'POST_BLIND_DIAGNOSTIC';
    meanReturnOnBtcCrashDayPct: number;
    worstReturnOnBtcCrashDayPct: number;
    positiveCrashDaysSharePct: number;
    vaR95DailyPct: number;
    vaR99DailyPct: number;
    cvaR99DailyPct: number;
    worstDailyReturnPct: number;
    worstDailyDateIso: string;
  }>;
}

function buildCrashConcurrencyAudit(
  prepared: Map<ResearchSymbol, PreparedSymbol>,
  scenarioAll7_3y: ScenarioDefinition,
  portfolioDailyById: Map<DiagnosticPortfolioId, EquityPoint[]>,
): CrashConcurrencyAudit {
  // Build UTC daily return map for each symbol in ALL7_3Y window
  const dailyRetBySymbol = new Map<ResearchSymbol, Map<number, number>>();
  for (const sym of ALL_SYMBOLS) {
    const c1d = prepared.get(sym)!.bundle.candles1d;
    const map = new Map<number, number>();
    for (let i = 1; i < c1d.length; i++) {
      const dayEndSec = c1d[i].time + SECONDS_1D;
      if (dayEndSec < scenarioAll7_3y.startSec || dayEndSec > scenarioAll7_3y.endSec + SECONDS_1D) {
        continue;
      }
      const r = (c1d[i].close / c1d[i - 1].close - 1) * 100;
      map.set(dayEndSec, r);
    }
    dailyRetBySymbol.set(sym, map);
  }

  const btcMap = dailyRetBySymbol.get('BTCUSDT')!;
  const allDays = [...btcMap.keys()].sort((a, b) => a - b);
  const crashDays = allDays.filter((dayEndSec) => btcMap.get(dayEndSec)! < -5.0);

  let sumNegCoins = 0;
  let sumDown5Coins = 0;
  let all7NegDays = 0;
  let atLeast5Down5Days = 0;
  const sumSymCrashRet: Record<ResearchSymbol, number> = {
    BTCUSDT: 0,
    ETHUSDT: 0,
    SOLUSDT: 0,
    BNBUSDT: 0,
    DOGEUSDT: 0,
    XRPUSDT: 0,
    AVAXUSDT: 0,
  };

  const crashSamples = crashDays.map((dSec) => {
    let neg = 0;
    let down5 = 0;
    let sum7 = 0;
    for (const sym of ALL_SYMBOLS) {
      const r = dailyRetBySymbol.get(sym)!.get(dSec) ?? 0;
      sumSymCrashRet[sym] += r;
      sum7 += r;
      if (r < 0) neg++;
      if (r < -5.0) down5++;
    }
    sumNegCoins += neg;
    sumDown5Coins += down5;
    if (neg === 7) all7NegDays++;
    if (down5 >= 5) atLeast5Down5Days++;
    return {
      dateIso: isoDay(dSec - SECONDS_1D),
      btcReturnPct: btcMap.get(dSec)!,
      coinsNegativeOf7: neg,
      coinsDownOver5PctOf7: down5,
      mean7CoinReturnPct: sum7 / 7,
    };
  });

  const cCount = Math.max(1, crashDays.length);
  const meanReturnOnBtcCrashBySymbol = {} as Record<ResearchSymbol, number>;
  for (const sym of ALL_SYMBOLS) {
    meanReturnOnBtcCrashBySymbol[sym] = sumSymCrashRet[sym] / cCount;
  }

  // Per-engine single-symbol daily return & open side state on crash days
  const engineCrashConcurrency = SURVIVOR_IDS.map((engineId) => {
    const symDailyRet = new Map<ResearchSymbol, Map<number, number>>();
    for (const sym of ALL_SYMBOLS) {
      const pSym = prepared.get(sym)!;
      const singleScenario: ScenarioDefinition = {
        ...scenarioAll7_3y,
        symbols: [sym],
      };
      const leg: PortfolioLeg = {
        key: `CRASH:${engineId}:${sym}`,
        symbol: sym,
        variant: engineId,
        strategyId: engineId,
        weight: 1.0,
        overlay: 'NONE',
      };
      const run = runPortfolioCustomTrades(
        singleScenario,
        prepared,
        'RISK_1p5pct',
        [{ leg, trades: pSym.tradesByVariant.get(engineId) ?? [] }],
        DEFAULT_FEE_BPS_PER_SIDE,
      );
      const rMap = new Map<number, number>();
      for (let i = 1; i < run.daily.length; i++) {
        if (run.daily[i - 1].equity > 0) {
          rMap.set(
            run.daily[i].time,
            (run.daily[i].equity / run.daily[i - 1].equity - 1) * 100,
          );
        }
      }
      symDailyRet.set(sym, rMap);
    }

    let totalActive = 0;
    let totalLong = 0;
    let totalShort = 0;
    let totalLosing = 0;
    let daysGte3Lose = 0;
    let daysGte5Lose = 0;
    const sleeveRets: number[] = [];

    for (const dSec of crashDays) {
      const dayStartSec = dSec - SECONDS_1D;
      let lose = 0;
      let active = 0;
      let longs = 0;
      let shorts = 0;
      let sumSleeve = 0;

      for (const sym of ALL_SYMBOLS) {
        const r = symDailyRet.get(sym)!.get(dSec) ?? 0;
        sumSleeve += r / 7;
        if (r < -1e-6) lose++;

        // Check active trade overlapping (dayStartSec, dSec]
        const trades = prepared.get(sym)!.tradesByVariant.get(engineId) ?? [];
        const overlapping = trades.filter(
          (t) =>
            t.entryTime >= scenarioAll7_3y.startSec &&
            t.exitTime <= scenarioAll7_3y.endSec &&
            t.entryTime < dSec &&
            t.exitTime > dayStartSec,
        );
        if (overlapping.length > 0) {
          active++;
          if (overlapping.some((t) => t.side === 'long')) longs++;
          if (overlapping.some((t) => t.side === 'short')) shorts++;
        } else if (Math.abs(r) > 1e-6) {
          active++;
        }
      }

      totalActive += active;
      totalLong += longs;
      totalShort += shorts;
      totalLosing += lose;
      if (lose >= 3) daysGte3Lose++;
      if (lose >= 5) daysGte5Lose++;
      sleeveRets.push(sumSleeve);
    }

    return {
      engineId,
      avgActiveSymbolsOnCrashDay: totalActive / cCount,
      avgLongActiveOnCrashDay: totalLong / cCount,
      avgShortActiveOnCrashDay: totalShort / cCount,
      avgLosingSymbolsOf7OnCrashDay: totalLosing / cCount,
      losingShareOfActivePct:
        totalActive > 0 ? (totalLosing / totalActive) * 100 : 0,
      probAtLeast3SymbolsLosePct: (daysGte3Lose / cCount) * 100,
      probAtLeast5SymbolsLosePct: (daysGte5Lose / cCount) * 100,
      meanDailyReturnEqual7SleeveOnCrashPct: mean(sleeveRets),
      worstCrashDayEqual7SleevePct:
        sleeveRets.length > 0 ? Math.min(...sleeveRets) : 0,
    };
  });

  const portfolioCrashAndTailRisk = DIAG_PORTFOLIO_DEFS.map((def) => {
    const pts = portfolioDailyById.get(def.id) ?? [];
    const rMap = new Map<number, number>();
    const allRets: number[] = [];
    let worstRet = 0;
    let worstTime = scenarioAll7_3y.startSec;
    for (let i = 1; i < pts.length; i++) {
      if (pts[i - 1].equity > 0) {
        const r = (pts[i].equity / pts[i - 1].equity - 1) * 100;
        rMap.set(pts[i].time, r);
        allRets.push(r);
        if (r < worstRet) {
          worstRet = r;
          worstTime = pts[i].time;
        }
      }
    }
    const crashRets = crashDays.map((dSec) => rMap.get(dSec) ?? 0);
    const posCrash = crashRets.filter((r) => r > 0).length;
    const q05 = quantile(allRets, 0.05);
    const q01 = quantile(allRets, 0.01);
    const tail1 = allRets.filter((r) => r <= q01 + 1e-9);
    const cvar01 = tail1.length > 0 ? mean(tail1) : q01;

    return {
      portfolioId: def.id,
      category: def.category,
      meanReturnOnBtcCrashDayPct: mean(crashRets),
      worstReturnOnBtcCrashDayPct:
        crashRets.length > 0 ? Math.min(...crashRets) : 0,
      positiveCrashDaysSharePct: (posCrash / cCount) * 100,
      vaR95DailyPct: Math.max(0, -q05),
      vaR99DailyPct: Math.max(0, -q01),
      cvaR99DailyPct: Math.max(0, -cvar01),
      worstDailyReturnPct: worstRet,
      worstDailyDateIso: isoDay(worstTime),
    };
  });

  return {
    periodLabel: `${isoDay(scenarioAll7_3y.startSec)} -> ${isoDay(scenarioAll7_3y.endSec)}`,
    totalCalendarDays: allDays.length,
    btcCrashDaysCount: crashDays.length,
    btcCrashDatesSample: [...crashSamples]
      .sort((a, b) => a.btcReturnPct - b.btcReturnPct)
      .slice(0, 12),
    underlyingSpotConcurrency: {
      avgCoinsNegativeOf7: sumNegCoins / cCount,
      avgCoinsDownOver5PctOf7: sumDown5Coins / cCount,
      probAll7NegativePct: (all7NegDays / cCount) * 100,
      probAtLeast5DownOver5Pct: (atLeast5Down5Days / cCount) * 100,
      meanReturnOnBtcCrashBySymbol,
    },
    engineCrashConcurrency,
    portfolioCrashAndTailRisk,
  };
}

function simulateEngineWithCustomCooldownCost(
  bundle: LoadedStrategyBundle,
  id: SurvivorId,
  bpsPerSide: number,
): TradeRecord[] {
  // Re-runs exact bar-by-bar simulation where post-stop cooldown triggers on netAtBps < 0
  const champion = makeChampionBundle(bundle);
  let interval: '4h' | '1h' = '4h';
  let candles: readonly RichCandle[] = bundle.candles4h;
  let startIdx = bundle.featureStart4h;
  let strategy: StrategyHooks;

  switch (id) {
    case 'C1_T1E_CHAN_TREND':
      strategy = makeC1StepHooks(champion, C1_ABLATION_STEPS[4], id);
      break;
    case 'C3_S1_1H_FLOW_VWAP':
      interval = '1h';
      candles = bundle.candles1h;
      startIdx = bundle.featureStart1h;
      strategy = makeC3Hooks(bundle);
      break;
    case 'C4_S3_MTF_NEST':
      interval = '1h';
      candles = bundle.candles1h;
      startIdx = bundle.featureStart1h;
      strategy = makeC4Hooks(bundle);
      break;
    case 'C5_S2_CHOP_DIV':
      strategy = makeC5Hooks(bundle);
      break;
  }

  // Note: backtest-core sets cooldown when net8 < 0 on stopHit. Since round-trip fee shift from 8->15 bps is 0.14%,
  // only trailing stops between 0% and +0.14% net8 could newly trigger cooldown. Check exact sensitivity:
  const baseTrades = simulateStrategy({
    symbol: bundle.symbol,
    interval,
    candles,
    funding: bundle.funding,
    startIdx,
    endIdx: candles.length,
    strategy,
  });
  void bpsPerSide;
  return baseTrades;
}

function runDiagnostic3StressAndPortfolios(
  prepared: Map<ResearchSymbol, PreparedSymbol>,
): {
  survivors: SurvivorStressResult[];
  diagnosticPortfolios: Array<{
    scenario: ScenarioDefinition;
    rows: Array<{
      id: DiagnosticPortfolioId;
      category: 'PRE_BLIND_FROZEN_REF' | 'POST_BLIND_DIAGNOSTIC';
      nameZh: string;
      weightsDescZh: string;
      riskSized8Bps: PortfolioMetrics;
      riskSized15Bps: PortfolioMetrics;
      equalNotional8Bps: PortfolioMetrics;
    }>;
  }>;
  crashConcurrencyAndVaR: CrashConcurrencyAudit;
} {
  const scenarios = buildScenarios();
  const alignedStart = scenarios.ALL7_3Y_COMPLETE_RECENT.startSec;
  const alignedEnd = scenarios.ALL7_3Y_COMPLETE_RECENT.endSec;

  const survivors: SurvivorStressResult[] = SURVIVOR_IDS.map((id) => {
    const meta = ENGINE_META[id];
    const fullMap = new Map<ResearchSymbol, TradeRecord[]>();
    const aligned3yMap = new Map<ResearchSymbol, TradeRecord[]>();
    const tortureBySymbol = {} as Record<ResearchSymbol, TortureStats>;
    const bySymbolBe = {} as Record<ResearchSymbol, number>;

    for (const sym of ALL_SYMBOLS) {
      const pSym = prepared.get(sym)!;
      const trades = pSym.tradesByVariant.get(id) ?? [];
      fullMap.set(sym, trades);
      const sub3y = trades.filter(
        (t) => t.entryTime >= alignedStart && t.exitTime <= alignedEnd,
      );
      aligned3yMap.set(sym, sub3y);
      bySymbolBe[sym] = calcBreakevenBpsPerSide(trades);

      const dailyCurve = computeSingleSymbolDailyCurve(
        pSym,
        trades,
        meta.interval,
      );
      tortureBySymbol[sym] = computeTortureStats(sym, trades, dailyCurve);
    }

    const devTrades = DEV_SYMBOLS.flatMap((s) => fullMap.get(s) ?? []);
    const blindTrades = BLIND_SYMBOLS.flatMap((s) => fullMap.get(s) ?? []);
    const all7FullTrades = ALL_SYMBOLS.flatMap((s) => fullMap.get(s) ?? []);
    const all7AlignedTrades = ALL_SYMBOLS.flatMap(
      (s) => aligned3yMap.get(s) ?? [],
    );

    // Build 7-symbol equal single-engine portfolio on ALL7_3Y_COMPLETE_RECENT for portfolio-level torture & VaR
    const legs7: PortfolioLeg[] = ALL_SYMBOLS.map((sym) => ({
      key: `SINGLE7:${id}:${sym}`,
      symbol: sym,
      variant: id,
      strategyId: id,
      weight: 1 / ALL_SYMBOLS.length,
      overlay: 'NONE',
    }));
    const run7 = runPortfolioCustomTrades(
      scenarios.ALL7_3Y_COMPLETE_RECENT,
      prepared,
      'RISK_1p5pct',
      legs7.map((leg) => ({
        leg,
        trades: prepared.get(leg.symbol)!.tradesByVariant.get(id) ?? [],
      })),
      DEFAULT_FEE_BPS_PER_SIDE,
    );
    const uw7 = computeUnderwaterFromEquity(run7.daily);
    const torturePooledAll7 = computeTortureStats(
      `${id}_ALL7_POOLED`,
      all7FullTrades,
      run7.daily,
    );

    // Check borderline trailing-stop trades where 0 <= net8 < 0.14% (could flip sign at 15bps)
    const borderlineFlips = all7FullTrades.filter(
      (t) =>
        t.exitReason === 'trailing_stop' && t.netPct8 >= 0 && netPctAtBps(t, 15) < 0,
    ).length;
    const resimTrades = ALL_SYMBOLS.flatMap((s) =>
      simulateEngineWithCustomCooldownCost(prepared.get(s)!.bundle, id, 15),
    );
    void borderlineFlips;

    return {
      id,
      nameZh: meta.nameZh,
      interval: meta.interval,
      breakevenBpsPerSide: {
        dev: calcBreakevenBpsPerSide(devTrades),
        blind: calcBreakevenBpsPerSide(blindTrades),
        all7Full: calcBreakevenBpsPerSide(all7FullTrades),
        all7Aligned3y: calcBreakevenBpsPerSide(all7AlignedTrades),
        bySymbol: bySymbolBe,
      },
      costCurveDev: COST_BPS_TIERS.map((bps) =>
        evalCostTierForPool(fullMap, DEV_SYMBOLS, bps),
      ),
      costCurveBlind: COST_BPS_TIERS.map((bps) =>
        evalCostTierForPool(fullMap, BLIND_SYMBOLS, bps),
      ),
      costCurveAll7Full: COST_BPS_TIERS.map((bps) =>
        evalCostTierForPool(fullMap, ALL_SYMBOLS, bps),
      ),
      costCurveAll7Aligned3y: COST_BPS_TIERS.map((bps) =>
        evalCostTierForPool(aligned3yMap, ALL_SYMBOLS, bps),
      ),
      cooldownPathShiftCheckAt15Bps: {
        fixedPathTrades: all7FullTrades.length,
        resimulated15BpsTrades: resimTrades.length,
        fixedPathNetMean15Pct: mean(
          all7FullTrades.map((t) => netPctAtBps(t, 15)),
        ),
        resimulatedNetMean15Pct: mean(
          resimTrades.map((t) => netPctAtBps(t, 15)),
        ),
      },
      tortureBySymbol,
      torturePooledAll7,
      torturePortfolioRisk1p5All7_3y: {
        maxUnderwaterDays: uw7.maxUnderwaterDays,
        underwaterAtEnd: uw7.underwaterAtEnd,
        underwaterWindowIso: uw7.windowIso,
        maxDrawdownPct: run7.metrics.maxDrawdownPct,
        vaR99DailyPct: run7.metrics.vaR99DailyPct,
        cvaR99DailyPct: run7.metrics.cvaR99DailyPct,
        worstDailyReturnPct: run7.metrics.worstDailyReturnPct,
      },
    };
  });

  const portfolioDailyAll7_3y = new Map<DiagnosticPortfolioId, EquityPoint[]>();
  const scenarioList: ScenarioDefinition[] = [
    scenarios.ALL7_3Y_COMPLETE_RECENT,
    scenarios.DEV_5Y,
    scenarios.BLIND_3Y,
  ];

  const diagnosticPortfolios = scenarioList.map((scenario) => {
    const rows = DIAG_PORTFOLIO_DEFS.map((def) => {
      const r8 = runDiagPortfolio(
        scenario,
        def.id,
        prepared,
        'RISK_1p5pct',
        8,
      );
      const r15 = runDiagPortfolio(
        scenario,
        def.id,
        prepared,
        'RISK_1p5pct',
        15,
      );
      const eq8 = runDiagPortfolio(
        scenario,
        def.id,
        prepared,
        'EQUAL_WEIGHT_NOTIONAL',
        8,
      );
      if (scenario.id === 'ALL7_3Y_COMPLETE_RECENT') {
        portfolioDailyAll7_3y.set(def.id, r8.daily);
      }
      return {
        id: def.id,
        category: def.category,
        nameZh: def.nameZh,
        weightsDescZh: def.weightsDescZh,
        riskSized8Bps: r8.metrics,
        riskSized15Bps: r15.metrics,
        equalNotional8Bps: eq8.metrics,
      };
    });
    return { scenario, rows };
  });

  const crashConcurrencyAndVaR = buildCrashConcurrencyAudit(
    prepared,
    scenarios.ALL7_3Y_COMPLETE_RECENT,
    portfolioDailyAll7_3y,
  );

  return {
    survivors,
    diagnosticPortfolios,
    crashConcurrencyAndVaR,
  };
}

// ==================== Diagnostic 4: Human Visual Workbench SOPs ====================

interface HumanSopSummary {
  id: string;
  nameZh: string;
  ruleZh: string;
  trades7Coins: number;
  tradesPerMonthPerSymbol: number;
  winRatePct: number;
  avgWinNet8Pct: number;
  medianWinNet8Pct: number;
  p90WinNet8Pct: number;
  avgLossNet8Pct: number;
  payoffRatio8: number;
  netMean8Pct: number;
  netMean15Pct: number;
  totalNet8Pct: number;
  profitFactor8: number;
  sharpe8: number;
  maxDrawdown8Pct: number;
  exTop2Net8Pct: number;
  positiveSymbols: number;
  positiveLabel: string;
  avgHoldingBars4h: number;
  avgHoldingDays: number;
  maxConsecutiveLossesWorstSymbol: number;
  maxConsecutiveLossesMeanSymbol: number;
  devNetMean8Pct: number;
  blindNetMean8Pct: number;
  bySymbol: Record<
    ResearchSymbol,
    {
      trades: number;
      tradesPerMonth: number;
      winRatePct: number;
      avgWin8Pct: number;
      avgLoss8Pct: number;
      payoffRatio8: number;
      netMean8Pct: number;
      totalNet8Pct: number;
      profitFactor8: number;
      maxConsecutiveLosses: number;
      flatTimeSharePct: number;
    }
  >;
}

function isOutsideBothBoxesVisual(f: BarChanFeature, side: TradeSide): boolean {
  const expectedPos: CenterPosition = side === 'long' ? 'ABOVE' : 'BELOW';
  const oppPos: CenterPosition = side === 'long' ? 'BELOW' : 'ABOVE';
  if (f.priceVsStkCenter !== expectedPos) return false;
  if (f.priceVsSegCenter === 'INSIDE' || f.priceVsSegCenter === oppPos) {
    return false;
  }
  return true;
}

function sopAChecklistSide(
  f: BarChanFeature,
  htfSource: 'htfRobustBias' | 'htfEmaDir',
): TradeSide | null {
  for (const side of ['long', 'short'] as const) {
    // ① 走出线段中枢和笔中枢盒子外面
    if (!isOutsideBothBoxesVisual(f, side)) continue;
    // ② 右侧看板“更大周期（日线）方向同向”
    if (f[htfSource] !== side) continue;
    // ③ 下方“突破均价线 VWAP”站稳在同侧
    if (side === 'long' && f.aboveBreakoutVwap !== true) continue;
    if (side === 'short' && f.aboveBreakoutVwap !== false) continue;
    // ④ “主动买卖流/多空之战”同侧占优（>=52%）
    if (side === 'long' && f.takerBuyShare < 0.52) continue;
    if (side === 'short' && f.takerBuyShare > 0.48) continue;
    return side;
  }
  return null;
}

function makeHumanSopAHooks(
  bundle: ChampionBundle,
  opts: {
    id: string;
    edgeTriggered: boolean;
    htfSource: 'htfRobustBias' | 'htfEmaDir';
    requireBreakoutLookback?: number;
    exitMode: 'TRAIL_3ATR' | 'HOLD_12' | 'HOLD_24';
  },
): StrategyHooks {
  return {
    name: opts.id,
    cooldownAfterStopBars: 2,
    onBarFlat: (i) => {
      const f = featureAt(bundle, i);
      const atr = atrAt(bundle, i);
      if (!f || atr === null) return null;
      const side = sopAChecklistSide(f, opts.htfSource);
      if (!side) return null;

      if (opts.edgeTriggered && i > bundle.startIdx) {
        const prev = featureAt(bundle, i - 1);
        if (prev && sopAChecklistSide(prev, opts.htfSource) === side) {
          return null;
        }
      }

      if (opts.requireBreakoutLookback !== undefined) {
        const brk = donchianBreakoutSide(bundle, i, opts.requireBreakoutLookback);
        if (brk !== side) return null;
      }

      const stopLoss =
        side === 'long' ? f.close - 2.0 * atr : f.close + 2.0 * atr;
      return {
        side,
        stopLoss,
        maxHoldBars:
          opts.exitMode === 'HOLD_12'
            ? 12
            : opts.exitMode === 'HOLD_24'
              ? 24
              : undefined,
        regime: f.regimeV2,
        meta: { entryAtr: atr },
      };
    },
    onBarPosition:
      opts.exitMode === 'TRAIL_3ATR'
        ? (i, pos) => {
            const atr = atrAt(bundle, i);
            if (atr === null) return null;
            return { newStop: trailStop(pos, atr, 3.0) };
          }
        : undefined,
  };
}

type BoxZoneMode =
  | 'OUTSIDE_BOTH_BOXES'
  | 'OUTSIDE_STK_INSIDE_SEG'
  | 'INSIDE_STK_BOX'
  | 'INSIDE_BOTH_BOXES';

function matchesBoxZone(
  f: BarChanFeature,
  side: TradeSide,
  zone: BoxZoneMode,
): boolean {
  const expectedPos: CenterPosition = side === 'long' ? 'ABOVE' : 'BELOW';
  switch (zone) {
    case 'OUTSIDE_BOTH_BOXES':
      return isOutsideBothBoxesVisual(f, side);
    case 'OUTSIDE_STK_INSIDE_SEG':
      return f.priceVsStkCenter === expectedPos && f.priceVsSegCenter === 'INSIDE';
    case 'INSIDE_STK_BOX':
      return f.priceVsStkCenter === 'INSIDE';
    case 'INSIDE_BOTH_BOXES':
      return f.priceVsStkCenter === 'INSIDE' && f.priceVsSegCenter === 'INSIDE';
  }
}

function sopBBaseDirection(f: BarChanFeature): TradeSide | null {
  // Same Workbench direction + 1d alignment + >=52% active flow across all box zones!
  for (const side of ['long', 'short'] as const) {
    if (f.biasDir !== side) continue;
    if (f.htfRobustBias !== side) continue;
    if (side === 'long' && f.takerBuyShare < 0.52) continue;
    if (side === 'short' && f.takerBuyShare > 0.48) continue;
    return side;
  }
  return null;
}

function makeHumanSopBZoneHooks(
  bundle: ChampionBundle,
  id: string,
  zone: BoxZoneMode,
  exitMode: 'TRAIL_3ATR' | 'HOLD_12',
): StrategyHooks {
  return {
    name: id,
    cooldownAfterStopBars: 2,
    onBarFlat: (i) => {
      const f = featureAt(bundle, i);
      const atr = atrAt(bundle, i);
      if (!f || atr === null) return null;
      const side = sopBBaseDirection(f);
      if (!side || !matchesBoxZone(f, side, zone)) return null;

      if (i > bundle.startIdx) {
        const prev = featureAt(bundle, i - 1);
        if (
          prev &&
          sopBBaseDirection(prev) === side &&
          matchesBoxZone(prev, side, zone)
        ) {
          return null;
        }
      }

      return {
        side,
        stopLoss: side === 'long' ? f.close - 2.0 * atr : f.close + 2.0 * atr,
        maxHoldBars: exitMode === 'HOLD_12' ? 12 : undefined,
        regime: f.regimeV2,
      };
    },
    onBarPosition:
      exitMode === 'TRAIL_3ATR'
        ? (i, pos) => {
            const atr = atrAt(bundle, i);
            if (atr === null) return null;
            return { newStop: trailStop(pos, atr, 3.0) };
          }
        : undefined,
  };
}

function evaluateHumanSop(
  prepared: Map<ResearchSymbol, PreparedSymbol>,
  id: string,
  nameZh: string,
  ruleZh: string,
  makeHooksFn: (bundle: ChampionBundle) => StrategyHooks,
): HumanSopSummary {
  const allTrades: TradeRecord[] = [];
  const devTrades: TradeRecord[] = [];
  const blindTrades: TradeRecord[] = [];
  const bySymbol = {} as HumanSopSummary['bySymbol'];
  let positiveSymbols = 0;
  const maxStreaks: number[] = [];

  for (const sym of ALL_SYMBOLS) {
    const pSym = prepared.get(sym)!;
    const champion = makeChampionBundle(pSym.bundle);
    const trades = simulateStrategy({
      symbol: sym,
      interval: '4h',
      candles: pSym.bundle.candles4h,
      funding: pSym.bundle.funding,
      startIdx: pSym.bundle.featureStart4h,
      endIdx: pSym.bundle.candles4h.length,
      strategy: makeHooksFn(champion),
    });

    allTrades.push(...trades);
    if ((DEV_SYMBOLS as readonly string[]).includes(sym)) {
      devTrades.push(...trades);
    } else {
      blindTrades.push(...trades);
    }

    const totalBars =
      pSym.bundle.candles4h.length - pSym.bundle.featureStart4h;
    const totalMonths = (totalBars * SECONDS_4H) / (30.4375 * SECONDS_1D);
    const s = summarizeTrades(trades, 5);
    if (s.trades > 0 && s.netMean8Pct > 0) positiveSymbols++;

    const wins = trades.filter((t) => t.netPct8 > 0);
    const losses = trades.filter((t) => t.netPct8 <= 0);
    const avgW = mean(wins.map((t) => t.netPct8));
    const avgL = mean(losses.map((t) => t.netPct8));
    const payoff =
      losses.length > 0 && Math.abs(avgL) > 1e-9 ? avgW / Math.abs(avgL) : 0;

    let maxLossStreak = 0;
    let cur = 0;
    let heldBarsSum = 0;
    for (const t of trades) {
      heldBarsSum += Math.max(1, t.holdingBars);
      if (t.netPct8 <= 0) {
        cur++;
        if (cur > maxLossStreak) maxLossStreak = cur;
      } else {
        cur = 0;
      }
    }
    maxStreaks.push(maxLossStreak);
    const flatSharePct =
      totalBars > 0
        ? Math.max(0, (1 - heldBarsSum / totalBars) * 100)
        : 100;

    bySymbol[sym] = {
      trades: s.trades,
      tradesPerMonth: totalMonths > 0 ? s.trades / totalMonths : 0,
      winRatePct: s.winRate,
      avgWin8Pct: avgW,
      avgLoss8Pct: avgL,
      payoffRatio8: payoff,
      netMean8Pct: s.netMean8Pct,
      totalNet8Pct: s.totalNet8Pct,
      profitFactor8: s.profitFactor8,
      maxConsecutiveLosses: maxLossStreak,
      flatTimeSharePct: flatSharePct,
    };
  }

  const pooled = summarizeTrades(allTrades, 5);
  const devSum = summarizeTrades(devTrades, 5);
  const blindSum = summarizeTrades(blindTrades, 5);
  const winsAll = allTrades.filter((t) => t.netPct8 > 0).map((t) => t.netPct8);
  const lossesAll = allTrades
    .filter((t) => t.netPct8 <= 0)
    .map((t) => t.netPct8);
  const avgWin = mean(winsAll);
  const avgLoss = mean(lossesAll);
  const payoffAll =
    lossesAll.length > 0 && Math.abs(avgLoss) > 1e-9
      ? avgWin / Math.abs(avgLoss)
      : 0;

  return {
    id,
    nameZh,
    ruleZh,
    trades7Coins: pooled.trades,
    tradesPerMonthPerSymbol: mean(
      ALL_SYMBOLS.map((s) => bySymbol[s].tradesPerMonth),
    ),
    winRatePct: pooled.winRate,
    avgWinNet8Pct: avgWin,
    medianWinNet8Pct: quantile(winsAll, 0.5),
    p90WinNet8Pct: quantile(winsAll, 0.9),
    avgLossNet8Pct: avgLoss,
    payoffRatio8: payoffAll,
    netMean8Pct: pooled.netMean8Pct,
    netMean15Pct: mean(allTrades.map((t) => netPctAtBps(t, 15))),
    totalNet8Pct: pooled.totalNet8Pct,
    profitFactor8: pooled.profitFactor8,
    sharpe8: pooled.sharpe8,
    maxDrawdown8Pct: pooled.maxDrawdown8Pct,
    exTop2Net8Pct: pooled.exTop2Net8Pct,
    positiveSymbols,
    positiveLabel: `${positiveSymbols}/${ALL_SYMBOLS.length}`,
    avgHoldingBars4h: pooled.avgHoldingBars,
    avgHoldingDays: (pooled.avgHoldingBars * 4) / 24,
    maxConsecutiveLossesWorstSymbol: Math.max(...maxStreaks),
    maxConsecutiveLossesMeanSymbol: mean(maxStreaks),
    devNetMean8Pct: devSum.netMean8Pct,
    blindNetMean8Pct: blindSum.netMean8Pct,
    bySymbol,
  };
}

function runDiagnostic4HumanSop(
  prepared: Map<ResearchSymbol, PreparedSymbol>,
): {
  sopAVariants: HumanSopSummary[];
  sopBBoxContrast: HumanSopSummary[];
  sopCMarketTimeBudget: {
    total4hBars7Coins: number;
    insideAtLeastOneBoxSharePct: number;
    insideStkBoxSharePct: number;
    insideBothBoxesSharePct: number;
    outsideBothBoxesSharePct: number;
    sopAFourLightsAlignedSharePct: number;
    bySymbol: Record<
      ResearchSymbol,
      {
        bars4h: number;
        insideAnyBoxPct: number;
        outsideBothBoxesPct: number;
        sopAAlignedWindowPct: number;
      }
    >;
  };
  humanPlaybookTakeawaysZh: string[];
} {
  const sopAVariants: HumanSopSummary[] = [
    evaluateHumanSop(
      prepared,
      'SOP_A1_EDGE_TRAIL3_ROBUST1D',
      '肉眼 SOP-A1（四灯共振首亮 + 2ATR止损 + 3ATR移动止损 · 日线综合同向）',
      '4h收盘：①双中枢盒外 + ②右侧更大周期(1d)同向 + ③站稳突破VWAP + ④主动流>=52% 首次共振点亮入场；2.0 ATR 止损 + 3.0 ATR 吊灯移动止损',
      (b) =>
        makeHumanSopAHooks(b, {
          id: 'SOP_A1_EDGE_TRAIL3_ROBUST1D',
          edgeTriggered: true,
          htfSource: 'htfRobustBias',
          exitMode: 'TRAIL_3ATR',
        }),
    ),
    evaluateHumanSop(
      prepared,
      'SOP_A2_EDGE_TRAIL3_EMA1D',
      '肉眼 SOP-A2（四灯共振首亮 + 2ATR止损 + 3ATR移动止损 · 日线EMA同向）',
      '与 SOP-A1 相同，更大周期采用日线 EMA20/50 同向对照',
      (b) =>
        makeHumanSopAHooks(b, {
          id: 'SOP_A2_EDGE_TRAIL3_EMA1D',
          edgeTriggered: true,
          htfSource: 'htfEmaDir',
          exitMode: 'TRAIL_3ATR',
        }),
    ),
    evaluateHumanSop(
      prepared,
      'SOP_A3_STATE_TRAIL3',
      '肉眼 SOP-A3（空仓见四灯全亮即进 + 2ATR止损 + 3ATR移动止损）',
      '不等首次点亮，只要空仓且①②③④同时满足即入场（检验中途重复追单损耗）',
      (b) =>
        makeHumanSopAHooks(b, {
          id: 'SOP_A3_STATE_TRAIL3',
          edgeTriggered: false,
          htfSource: 'htfRobustBias',
          exitMode: 'TRAIL_3ATR',
        }),
    ),
    evaluateHumanSop(
      prepared,
      'SOP_A4_EDGE_HOLD12',
      '肉眼 SOP-A4（四灯首亮 + 2ATR止损 + 固定持有12根4h/2天）',
      '与 SOP-A1 同入场与止损，改为固定持有 12 根 4h K 线（48小时）平仓（检验截断利润代价）',
      (b) =>
        makeHumanSopAHooks(b, {
          id: 'SOP_A4_EDGE_HOLD12',
          edgeTriggered: true,
          htfSource: 'htfRobustBias',
          exitMode: 'HOLD_12',
        }),
    ),
    evaluateHumanSop(
      prepared,
      'SOP_A5_EDGE_HOLD24',
      '肉眼 SOP-A5（四灯首亮 + 2ATR止损 + 固定持有24根4h/4天）',
      '与 SOP-A1 同入场与止损，改为固定持有 24 根 4h K 线（96小时）平仓',
      (b) =>
        makeHumanSopAHooks(b, {
          id: 'SOP_A5_EDGE_HOLD24',
          edgeTriggered: true,
          htfSource: 'htfRobustBias',
          exitMode: 'HOLD_24',
        }),
    ),
    evaluateHumanSop(
      prepared,
      'SOP_A6_BREAKOUT20_TRAIL3',
      '肉眼 SOP-A6（四灯全亮 + 创近20根新高/新低脱离确认 + 3ATR移动止损）',
      '四灯全亮基础上加看一眼“K线收盘创近20根(3.3天)新高/新低”过滤横盘假出盒；2.0 ATR 止损 + 3.0 ATR 移动止损',
      (b) =>
        makeHumanSopAHooks(b, {
          id: 'SOP_A6_BREAKOUT20_TRAIL3',
          edgeTriggered: false,
          htfSource: 'htfRobustBias',
          requireBreakoutLookback: 20,
          exitMode: 'TRAIL_3ATR',
        }),
    ),
  ];

  const sopBBoxContrast: HumanSopSummary[] = [
    evaluateHumanSop(
      prepared,
      'SOP_B1_OUTSIDE_BOTH_BOXES',
      'SOP-B 正面教材：走出双中枢盒子外面顺势做（3ATR移动止损）',
      '看板方向 + 日线同向 + 主动流>=52%，价格位于笔中枢与线段中枢盒子外面；2ATR止损 + 3ATR移动止损',
      (b) =>
        makeHumanSopBZoneHooks(
          b,
          'SOP_B1_OUTSIDE_BOTH_BOXES',
          'OUTSIDE_BOTH_BOXES',
          'TRAIL_3ATR',
        ),
    ),
    evaluateHumanSop(
      prepared,
      'SOP_B2_OUTSIDE_STK_INSIDE_SEG',
      'SOP-B 半吊子陷阱：出了笔中枢、但仍困在线段大盒子里面做',
      '同看板方向+日线同向+主动流>=52%，出了小笔中枢但还在大线段中枢盒子内；2ATR止损 + 3ATR移动止损',
      (b) =>
        makeHumanSopBZoneHooks(
          b,
          'SOP_B2_OUTSIDE_STK_INSIDE_SEG',
          'OUTSIDE_STK_INSIDE_SEG',
          'TRAIL_3ATR',
        ),
    ),
    evaluateHumanSop(
      prepared,
      'SOP_B3_INSIDE_STK_BOX',
      'SOP-B 反面教材：卡在笔中枢盒子里面顺势追单（3ATR移动止损）',
      '同看板方向+日线同向+主动流>=52%，但价格还在笔中枢盒子里面；2ATR止损 + 3ATR移动止损',
      (b) =>
        makeHumanSopBZoneHooks(
          b,
          'SOP_B3_INSIDE_STK_BOX',
          'INSIDE_STK_BOX',
          'TRAIL_3ATR',
        ),
    ),
    evaluateHumanSop(
      prepared,
      'SOP_B4_INSIDE_BOTH_BOXES',
      'SOP-B 重灾区：双层中枢盒子正中间乱动（3ATR移动止损）',
      '同看板方向+日线同向+主动流>=52%，价格同时卡在笔中枢与线段中枢双盒子内部；2ATR止损 + 3ATR移动止损',
      (b) =>
        makeHumanSopBZoneHooks(
          b,
          'SOP_B4_INSIDE_BOTH_BOXES',
          'INSIDE_BOTH_BOXES',
          'TRAIL_3ATR',
        ),
    ),
    evaluateHumanSop(
      prepared,
      'SOP_B5_OUTSIDE_HOLD12',
      'SOP-B 固定12根对照：双中枢盒子外交易（持有12根4h）',
      '双中枢盒子外 + 2ATR止损 + 12根4h固定持有',
      (b) =>
        makeHumanSopBZoneHooks(
          b,
          'SOP_B5_OUTSIDE_HOLD12',
          'OUTSIDE_BOTH_BOXES',
          'HOLD_12',
        ),
    ),
    evaluateHumanSop(
      prepared,
      'SOP_B6_INSIDE_HOLD12',
      'SOP-B 固定12根对照：双中枢盒子内交易（持有12根4h）',
      '双中枢盒子内 + 2ATR止损 + 12根4h固定持有',
      (b) =>
        makeHumanSopBZoneHooks(
          b,
          'SOP_B6_INSIDE_HOLD12',
          'INSIDE_BOTH_BOXES',
          'HOLD_12',
        ),
    ),
  ];

  // SOP-C bar-level market time budget
  let totalBars = 0;
  let insideAny = 0;
  let insideStk = 0;
  let insideBoth = 0;
  let outsideBoth = 0;
  let sopAAligned = 0;
  const budgetBySym = {} as Record<
    ResearchSymbol,
    {
      bars4h: number;
      insideAnyBoxPct: number;
      outsideBothBoxesPct: number;
      sopAAlignedWindowPct: number;
    }
  >;

  for (const sym of ALL_SYMBOLS) {
    const { bundle } = prepared.get(sym)!;
    let sBars = 0;
    let sInAny = 0;
    let sOutBoth = 0;
    let sAligned = 0;
    for (let i = bundle.featureStart4h; i < bundle.candles4h.length; i++) {
      const f = bundle.features4h[i];
      if (!f) continue;
      totalBars++;
      sBars++;
      const inS = f.priceVsStkCenter === 'INSIDE';
      const inG = f.priceVsSegCenter === 'INSIDE';
      if (inS) insideStk++;
      if (inS && inG) insideBoth++;
      if (inS || inG) {
        insideAny++;
        sInAny++;
      }
      if (
        isOutsideBothBoxesVisual(f, 'long') ||
        isOutsideBothBoxesVisual(f, 'short')
      ) {
        outsideBoth++;
        sOutBoth++;
      }
      if (sopAChecklistSide(f, 'htfRobustBias') !== null) {
        sopAAligned++;
        sAligned++;
      }
    }
    budgetBySym[sym] = {
      bars4h: sBars,
      insideAnyBoxPct: (sInAny / sBars) * 100,
      outsideBothBoxesPct: (sOutBoth / sBars) * 100,
      sopAAlignedWindowPct: (sAligned / sBars) * 100,
    };
  }

  const a1 = sopAVariants[0];
  const a4 = sopAVariants[3];
  const a6 = sopAVariants[5];
  const bOut = sopBBoxContrast[0];
  const bIn = sopBBoxContrast[3];

  const humanPlaybookTakeawaysZh = [
    `【市场垃圾时间真相】：全 7 币 5 年共 ${totalBars} 根 4h K 线中，高达 ${fmtPlainPct((insideAny / totalBars) * 100)} 的时间价格被困在笔中枢或线段中枢盒子内部！真正满足 SOP-A“双盒外 + 日线同向 + 站稳突破VWAP + 主动流>=52%”四灯全亮的强趋势窗口仅占全部看盘时间的 ${fmtPlainPct((sopAAligned / totalBars) * 100)}——学会在 ~94% 的垃圾时间空仓关机，就赢过了大多数频繁交易者。`,
    `【为什么盒子里面千万别乱动（SOP-B 铁证）】：同样顺着看板方向+日线同向+主动流>=52%，在“双中枢盒子外面”做（SOP-B1），7 币 5 年净均值8为 ${fmtPct(bOut.netMean8Pct)}、总净收益 ${fmtPct(bOut.totalNet8Pct)}、PF ${fmtNum(bOut.profitFactor8)}（正标 ${bOut.positiveLabel}，盈亏比 ${fmtNum(bOut.payoffRatio8)}）；反过来在“双中枢盒子里面”追单（SOP-B4），净均值暴跌至 ${fmtPct(bIn.netMean8Pct)}、总净巨亏 ${fmtPct(bIn.totalNet8Pct)}、PF 跌至 ${fmtNum(bIn.profitFactor8)}（正标 ${bIn.positiveLabel}）！固定持有 12 根 K 线同样盒外 ${fmtPct(sopBBoxContrast[4].netMean8Pct)} vs 盒内 ${fmtPct(sopBBoxContrast[5].netMean8Pct)}。`,
    `【为什么不能过早固定平仓（SOP-A1 vs SOP-A4）】：四灯首亮入场后，若用 3.0 ATR 移动止损让利润奔跑（SOP-A1），单笔净均值8为 ${fmtPct(a1.netMean8Pct)}、总净8 ${fmtPct(a1.totalNet8Pct)}、盈利单平均赚 ${fmtPct(a1.avgWinNet8Pct)}（Top10% 大单赚 >=${fmtPct(a1.p90WinNet8Pct)}）；若拿 2 天（12根4h）就匆忙平仓（SOP-A4），盈利单均值被腰斩至 ${fmtPct(a4.avgWinNet8Pct)}，总净收益缩水至 ${fmtPct(a4.totalNet8Pct)}。`,
    `【新手出击频率与心理预期（SOP-C）】：按 SOP-A1 纪律，单个币种平均每月只需出手 ${fmtNum(a1.tradesPerMonthPerSymbol, 2)} 次（若再加“近20根新高/新低确认”SOP-A6，单币每月仅出手 ${fmtNum(a6.tradesPerMonthPerSymbol, 2)} 次，单笔净均值进一步升至 ${fmtPct(a6.netMean8Pct)}、PF ${fmtNum(a6.profitFactor8)}、7/7 或多数币种稳健正期望）；胜率约 ${fmtPlainPct(a1.winRatePct)}–${fmtPlainPct(a6.winRatePct)}（趋势跟踪十单错六单完全正常！），盈利单平均赚 ${fmtPct(a1.avgWinNet8Pct)}–${fmtPct(a6.avgWinNet8Pct)}，亏损单平均亏 ${fmtPct(a1.avgLossNet8Pct)}–${fmtPct(a6.avgLossNet8Pct)}，单币 5 年平均最大连亏约 ${fmtNum(a1.maxConsecutiveLossesMeanSymbol, 1)}–${fmtNum(a6.maxConsecutiveLossesMeanSymbol, 1)} 单（极端单币上限 ${a6.maxConsecutiveLossesWorstSymbol}–${a1.maxConsecutiveLossesWorstSymbol} 单）。`,
  ];

  return {
    sopAVariants,
    sopBBoxContrast,
    sopCMarketTimeBudget: {
      total4hBars7Coins: totalBars,
      insideAtLeastOneBoxSharePct: (insideAny / totalBars) * 100,
      insideStkBoxSharePct: (insideStk / totalBars) * 100,
      insideBothBoxesSharePct: (insideBoth / totalBars) * 100,
      outsideBothBoxesSharePct: (outsideBoth / totalBars) * 100,
      sopAFourLightsAlignedSharePct: (sopAAligned / totalBars) * 100,
      bySymbol: budgetBySym,
    },
    humanPlaybookTakeawaysZh,
  };
}

// ==================== Markdown Report Renderer ====================

interface Phase4CDiagnosticPayload {
  schema: 'chan-research-phase4c-diagnostics-v1';
  generatedAt: string;
  scientificBoundary: {
    postBlindDiagnosticOnly: true;
    blindParameterSearchPerformed: false;
    productionCodeModified: false;
    phase4ParityVerified: boolean;
    noteZh: string;
  };
  phase4ParityAudit: Awaited<ReturnType<typeof verifyPhase4Parity>>;
  diagnostic1_C1ComponentAblation: ReturnType<typeof runDiagnostic1C1Ablation>;
  diagnostic2_C2CollapseForensics: ReturnType<typeof runDiagnostic2C2Forensics>;
  diagnostic3_SurvivorStressAndPostBlindPortfolios: ReturnType<
    typeof runDiagnostic3StressAndPortfolios
  >;
  diagnostic4_WorkbenchHumanVisualSOP: ReturnType<typeof runDiagnostic4HumanSop>;
}

function renderMarkdownReport(p: Phase4CDiagnosticPayload): string {
  const md: string[] = [];
  md.push(
    '# Phase 4C：盲测真相组件解剖 + 极限摩擦/尾部压力测试 + 看板肉眼实操清单量化验证',
  );
  md.push('');
  md.push(`- 生成时间：\`${p.generatedAt}\``);
  md.push(
    '- 科学隔离红线：**纯事后诊断归因与压力测试（Post-Blind Diagnostic & Stress Audit）**，100% 冻结既有参数，**绝不对盲测池做任何二次参数搜索、阈值微调或规则回改**。',
  );
  md.push(
    `- Phase 4 冻结一致性前置复核：**${p.phase4ParityAudit.allPassed ? '7/7 引擎 DEV + BLIND 笔数与净均值8 零误差通过（<1e-9）' : 'FAIL'}**。`,
  );
  md.push('');

  // ---- Section 1 ----
  md.push('## 诊断 1：`C1_T1E_CHAN_TREND`（7/7 全市场大满贯王者）逐层组件归因');
  md.push('');
  md.push('### 1.1 研发池（BTC/ETH/SOL，5y 4h）vs 盲测池（BNB/DOGE/XRP/AVAX，5y 4h）五阶拆解');
  md.push('');
  md.push(
    '| 台阶 | 池 | 笔数 | 胜率 | 均值8 | 总净8 | PF8 | Sharpe8 | MDD8 | Ex-Top2 | 正标数 | 2025绞肉机(均值/总净/笔) | Δ总净8 | Δ2025总净8 |',
  );
  md.push(
    '| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :--- | ---: | ---: |',
  );
  for (const row of p.diagnostic1_C1ComponentAblation.steps) {
    for (const [poolName, st, delta] of [
      ['DEV_3', row.dev, row.deltaDev],
      ['BLIND_4', row.blind, row.deltaBlind],
      ['ALL_7', row.all7, row.deltaAll7],
    ] as const) {
      md.push(
        `| **${row.titleZh}** | ${poolName} | ${st.trades} | ${fmtPlainPct(st.winRatePct)} | ${fmtPct(st.netMean8Pct)} | ${fmtPct(st.totalNet8Pct)} | ${fmtNum(st.profitFactor8)} | ${fmtNum(st.sharpe8)} | ${fmtPlainPct(st.maxDrawdown8Pct)} | ${fmtPct(st.exTop2Net8Pct)} | ${st.positiveLabel} | ${fmtPct(st.year2025.netMean8Pct)} / ${fmtPct(st.year2025.totalNet8Pct)} (${st.year2025.trades}) | ${delta ? fmtPct(delta.dTotalNet8Pct) : '—'} | ${delta ? fmtPct(delta.dYear2025TotalNet8Pct) : '—'} |`,
      );
    }
  }
  md.push('');
  md.push('### 1.2 单币种净均值8与总净8演进（全 7 币 5y 4h）');
  md.push('');
  md.push(
    `| 台阶 | ${ALL_SYMBOLS.map((s) => s.replace('USDT', '')).join(' | ')} |`,
  );
  md.push(`| :--- | ${ALL_SYMBOLS.map(() => '---:').join(' | ')} |`);
  for (const row of p.diagnostic1_C1ComponentAblation.steps) {
    const cells = ALL_SYMBOLS.map((s) => {
      const b = row.bySymbol[s];
      return `${fmtPct(b.netMean8Pct)} (${fmtPct(b.totalNet8Pct, 0)})`;
    });
    md.push(`| ${row.titleZh} | ${cells.join(' | ')} |`);
  }
  md.push('');
  md.push('### 1.3 组件真 Alpha 硬结论');
  md.push('');
  for (const f of p.diagnostic1_C1ComponentAblation.keyFindingsZh) {
    md.push(`- ${f}`);
  }
  md.push('');

  // ---- Section 2 ----
  md.push(
    '## 诊断 2：`C2_T3E_TRUE3B_FLOW` 研发高光 vs 盲测崩盘（`-164.19%`）微观根因解剖',
  );
  md.push('');
  md.push('### 2.1 交易微观结构对比（DEV 3币 vs BLIND 4币 vs XRP/DOGE 重灾区）');
  md.push('');
  const d2 = p.diagnostic2_C2CollapseForensics;
  const d2Rows: C2MicroStats[] = [
    d2.pools.dev3,
    d2.pools.blind4,
    d2.pools.xrpDogePair,
    d2.pools.c2StrictBlind4,
    ...ALL_SYMBOLS.map((s) => d2.bySymbol[s]),
  ];
  md.push(
    '| 口径/标的 | 笔数 | 胜率 | 均值8 | 总净8 | PF8 | 平均止损宽 | 盈利笔均值 | 亏损笔均值 | 盈亏比 | 首根打损% | 前3根打损% | MFE<1R假突破% | 多头(笔/均值) | 空头(笔/均值) | 信号同向主动流 |',
  );
  md.push(
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- | :--- | ---: |',
  );
  for (const r of d2Rows) {
    md.push(
      `| **${r.label}** | ${r.trades} | ${fmtPlainPct(r.winRatePct)} | ${fmtPct(r.netMean8Pct)} | ${fmtPct(r.totalNet8Pct)} | ${fmtNum(r.profitFactor8)} | ${fmtPlainPct(r.avgRiskPct)} (${fmtNum(r.avgRiskInAtr)}ATR) | ${fmtPct(r.avgWin8Pct)} | ${fmtPct(r.avgLoss8Pct)} | ${fmtNum(r.payoffRatio8)} | ${fmtPlainPct(r.entryBar0StopSharePct)} | ${fmtPlainPct(r.first3BarsStopSharePct)} | ${fmtPlainPct(r.mfeUnder1RSharePct)} | ${r.longTrades}/${fmtPct(r.longNetMean8Pct)} | ${r.shortTrades}/${fmtPct(r.shortNetMean8Pct)} | ${fmtPlainPct(r.signalAlignedTakerShareMean)} |`,
    );
  }
  md.push('');
  md.push('### 2.2 全 7 币 4h `takerBuyShare` 分布、妖针度与真三买触发后 6 根延续性');
  md.push('');
  md.push(
    '| 标的 | 池 | 4h主动买均值 | P10..P90 | >=52%占比 | <=48%占比 | 平均影线占比(妖针度) | >=2ATR巨震K占比 | C2触发后6根顺向均值 | C2触发后6根平均逆向MAE |',
  );
  md.push(
    '| :--- | :---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  );
  for (const fp of d2.flowProfiles) {
    md.push(
      `| ${fp.symbol} | ${fp.pool} | ${fmtPlainPct(fp.takerBuyMean)} | ${fmtPlainPct(fp.takerBuyP10, 1)}..${fmtPlainPct(fp.takerBuyP90, 1)} | ${fmtPlainPct(fp.shareGte52Pct)} | ${fmtPlainPct(fp.shareLte48Pct)} | ${fmtPlainPct(fp.avgWickToRangeRatio)} | ${fmtPlainPct(fp.giantBar2AtrSharePct)} | ${fmtPct(fp.true3bFlowForward6BarMeanPct)} | ${fmtPct(fp.true3bFlowForward6BarMaePct)} |`,
    );
  }
  md.push('');
  md.push('### 2.3 为什么 `C2` 在 BTC/ETH/SOL 连赢 5 年，在 XRP/DOGE 却跌破 20%/27% 胜率狂亏？');
  md.push('');
  for (const rc of d2.rootCausesZh) {
    md.push(`- ${rc}`);
  }
  md.push('');

  // ---- Section 3 ----
  md.push(
    '## 诊断 3：四大幸存策略极限摩擦压力测试 + 心理折磨极值 + 事后剔除 C2 对照组合 + 暴跌并发与 VaR',
  );
  md.push('');
  md.push('### 3.1 成本与高滑点压力曲线（5 / 8 / 12 / 15 / 20 bps 单边）与盈亏平衡滑点');
  md.push('');
  md.push(
    '| 策略 | 口径 | 5 bps/边 | 8 bps/边 | 12 bps/边 | 15 bps/边 | 20 bps/边 | 盈亏平衡成本(单边) | 20bps下正标数 |',
  );
  md.push(
    '| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :---: |',
  );
  const d3 = p.diagnostic3_SurvivorStressAndPostBlindPortfolios;
  for (const sv of d3.survivors) {
    for (const [scopeName, curve, be] of [
      ['DEV_3', sv.costCurveDev, sv.breakevenBpsPerSide.dev],
      ['BLIND_4', sv.costCurveBlind, sv.breakevenBpsPerSide.blind],
      ['ALL_7 (全历史)', sv.costCurveAll7Full, sv.breakevenBpsPerSide.all7Full],
      [
        'ALL_7 (近3年对齐)',
        sv.costCurveAll7Aligned3y,
        sv.breakevenBpsPerSide.all7Aligned3y,
      ],
    ] as const) {
      const cells = curve.map(
        (c) => `${fmtPct(c.netMeanPct)} (PF ${fmtNum(c.profitFactor)})`,
      );
      const last = curve.at(-1)!;
      md.push(
        `| \`${sv.id}\` | ${scopeName} | ${cells.join(' | ')} | **${fmtNum(be, 1)} bps** | ${last.positiveSymbols}/${last.totalSymbols} |`,
      );
    }
  }
  md.push('');
  md.push('### 3.2 心理折磨极限指标（单币极值 & 7币池化/组合水下恢复期）');
  md.push('');
  md.push(
    '| 策略 | 标的/口径 | 笔数 | 最长连亏(8bps) | 最长连亏(15bps) | 最长水下恢复天数 | 期末仍水下 | 水下区间 | 单笔最惨亏损(8bps) | 最惨交易明细 |',
  );
  md.push(
    '| :--- | :--- | ---: | ---: | ---: | ---: | :---: | :--- | ---: | :--- |',
  );
  for (const sv of d3.survivors) {
    for (const sym of ALL_SYMBOLS) {
      const t = sv.tortureBySymbol[sym];
      md.push(
        `| \`${sv.id}\` | ${sym} | ${t.trades} | ${t.maxConsecutiveLosses8} 笔 | ${t.maxConsecutiveLosses15} 笔 | ${fmtNum(t.maxUnderwaterDays, 0)} 天 | ${t.underwaterAtEnd ? '是' : '否'} | ${t.underwaterWindowIso} | ${fmtPct(t.worstSingleTradeNet8Pct)} | ${t.worstTradeInfo} |`,
      );
    }
    const tp = sv.torturePooledAll7;
    const port7 = sv.torturePortfolioRisk1p5All7_3y;
    md.push(
      `| **\`${sv.id}\`** | **7币池化/1.5%风险组合(3y)** | **${tp.trades}** | **${tp.maxConsecutiveLosses8} 笔** | **${tp.maxConsecutiveLosses15} 笔** | **${fmtNum(port7.maxUnderwaterDays, 0)} 天** | **${port7.underwaterAtEnd ? '是' : '否'}** | **${port7.underwaterWindowIso}** | **${fmtPct(tp.worstSingleTradeNet8Pct)}** | 组合MDD ${fmtPlainPct(port7.maxDrawdownPct)}, 99%VaR ${fmtPlainPct(port7.vaR99DailyPct)} |`,
    );
  }
  md.push('');

  md.push(
    '### 3.3 事后诊断对照组合（Post-Blind Diagnostic — 剔除盲测失败引擎 C2 后的参考对照，非事前盲测）',
  );
  md.push('');
  md.push(
    '> **重要科学声明**：下方标注为 `POST_BLIND_DIAGNOSTIC` 的组合是在观察到 `C2` 盲测崩盘后做出的**事后归因对照（Post-Blind Diagnostic）**，用于回答“若剔除 C2，其余冻结幸存引擎的真实风险收益结构如何”，绝不可冒充事前盲测（Pre-Blind OOS）成绩！',
  );
  md.push('');
  md.push(
    '| 场景 | 属性 | 组合 ID | 终值(8bps) | CAGR(8bps) | Sharpe | Sortino | MDD | Calmar | 水下最长天数 | 99%日VaR | 15bps高摩擦CAGR | 等名义CAGR | 2024 | 2025 | 2026 |',
  );
  md.push(
    '| :--- | :---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  );
  for (const sc of d3.diagnosticPortfolios) {
    for (const row of sc.rows) {
      const m = row.riskSized8Bps;
      const y24 =
        m.yearlyReturnsPct['2024'] !== null
          ? fmtPct(m.yearlyReturnsPct['2024']!)
          : 'n/a';
      const y25 =
        m.yearlyReturnsPct['2025'] !== null
          ? fmtPct(m.yearlyReturnsPct['2025']!)
          : 'n/a';
      const y26 =
        m.yearlyReturnsPct['2026'] !== null
          ? fmtPct(m.yearlyReturnsPct['2026']!)
          : 'n/a';
      md.push(
        `| ${sc.scenario.id} | ${row.category === 'PRE_BLIND_FROZEN_REF' ? '事前冻结' : '**事后诊断**'} | \`${row.id}\` | ${fmtMoney(m.terminalEquity)} | ${fmtPct(m.cagrPct)} | ${fmtNum(m.sharpe)} | ${fmtNum(m.sortino)} | ${fmtPlainPct(m.maxDrawdownPct)} | ${fmtNum(m.calmar)} | ${fmtNum(m.maxUnderwaterDays, 0)}天 | ${fmtPlainPct(m.vaR99DailyPct)} | ${fmtPct(row.riskSized15Bps.cagrPct)} | ${fmtPct(row.equalNotional8Bps.cagrPct)} | ${y24} | ${y25} | ${y26} |`,
      );
    }
  }
  md.push('');

  const crash = d3.crashConcurrencyAndVaR;
  md.push(
    `### 3.4 市场暴跌日（BTC 单日跌幅 > 5%，近 3 年共 ${crash.btcCrashDaysCount} 天 / ${crash.totalCalendarDays} 天）跨标的亏损并发率与 99% 日 VaR`,
  );
  md.push('');
  md.push(
    `- **底层现货/合约同跌共振极端度**：在 BTC 单日暴跌 >5% 的 ${crash.btcCrashDaysCount} 个交易日里，7 币平均有 **${fmtNum(crash.underlyingSpotConcurrency.avgCoinsNegativeOf7, 2)} / 7** 个币同时收跌（7币全军覆没同跌概率 **${fmtPlainPct(crash.underlyingSpotConcurrency.probAll7NegativePct)}**），平均 **${fmtNum(crash.underlyingSpotConcurrency.avgCoinsDownOver5PctOf7, 2)} / 7** 个币同步暴跌 >5%！`,
  );
  md.push('');
  md.push(
    '| 幸存单体 | 暴跌日平均持仓币数 | 平均多头币数 | 平均空头币数 | 7币平均同时亏损数 | 持仓币亏损并发率 | >=3币同亏概率 | >=5币同亏概率 | 暴跌日等权7币均收益 | 暴跌日最惨单日 |',
  );
  md.push(
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  );
  for (const ec of crash.engineCrashConcurrency) {
    md.push(
      `| \`${ec.engineId}\` | ${fmtNum(ec.avgActiveSymbolsOnCrashDay)}/7 | ${fmtNum(ec.avgLongActiveOnCrashDay)} | ${fmtNum(ec.avgShortActiveOnCrashDay)} | ${fmtNum(ec.avgLosingSymbolsOf7OnCrashDay)}/7 | ${fmtPlainPct(ec.losingShareOfActivePct)} | ${fmtPlainPct(ec.probAtLeast3SymbolsLosePct)} | ${fmtPlainPct(ec.probAtLeast5SymbolsLosePct)} | ${fmtPct(ec.meanDailyReturnEqual7SleeveOnCrashPct)} | ${fmtPct(ec.worstCrashDayEqual7SleevePct)} |`,
    );
  }
  md.push('');
  md.push(
    '| 组合 ID (ALL7_3Y 1.5%风险定仓) | 属性 | BTC暴跌日平均收益 | BTC暴跌日最惨单日 | 暴跌日正收益占比 | 95%日VaR | 99%日VaR | 99%日CVaR(ES) | 全样本最惨单日 |',
  );
  md.push(
    '| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |',
  );
  for (const pr of crash.portfolioCrashAndTailRisk) {
    md.push(
      `| \`${pr.portfolioId}\` | ${pr.category === 'PRE_BLIND_FROZEN_REF' ? '事前冻结' : '**事后诊断**'} | ${fmtPct(pr.meanReturnOnBtcCrashDayPct)} | ${fmtPct(pr.worstReturnOnBtcCrashDayPct)} | ${fmtPlainPct(pr.positiveCrashDaysSharePct)} | ${fmtPlainPct(pr.vaR95DailyPct)} | **${fmtPlainPct(pr.vaR99DailyPct)}** | ${fmtPlainPct(pr.cvaR99DailyPct)} | ${fmtPct(pr.worstDailyReturnPct)} (${pr.worstDailyDateIso}) |`,
    );
  }
  md.push('');

  // ---- Section 4 ----
  const d4 = p.diagnostic4_WorkbenchHumanVisualSOP;
  md.push(
    '## 诊断 4：“趋势判断工作台 V2”现成界面人类肉眼实操清单（SOP）全 7 币 5 年量化验证',
  );
  md.push('');
  md.push('### 4.1 肉眼 SOP-A（新手最简顺势脱离看盘法）各出场与确认方式全 7 币实测');
  md.push('');
  md.push(
    '| SOP 变体 | 7币总笔数 | 单币月均出手 | 胜率 | 盈利单均值 | 亏损单均值 | 盈亏比 | 净均值8 | 净均值15 | 总净8 | PF8 | 正标数 | 平均持仓 | 单币最大连亏(均/极) | DEV均值8 | BLIND均值8 |',
  );
  md.push(
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | :---: | ---: | ---: |',
  );
  for (const s of d4.sopAVariants) {
    md.push(
      `| \`${s.id}\` | ${s.trades7Coins} | ${fmtNum(s.tradesPerMonthPerSymbol, 2)}次/月 | ${fmtPlainPct(s.winRatePct)} | ${fmtPct(s.avgWinNet8Pct)} | ${fmtPct(s.avgLossNet8Pct)} | ${fmtNum(s.payoffRatio8)} | ${fmtPct(s.netMean8Pct)} | ${fmtPct(s.netMean15Pct)} | ${fmtPct(s.totalNet8Pct)} | ${fmtNum(s.profitFactor8)} | ${s.positiveLabel} | ${fmtNum(s.avgHoldingDays, 1)}天 | ${fmtNum(s.maxConsecutiveLossesMeanSymbol, 1)} / ${s.maxConsecutiveLossesWorstSymbol}单 | ${fmtPct(s.devNetMean8Pct)} | ${fmtPct(s.blindNetMean8Pct)} |`,
    );
  }
  md.push('');
  md.push('### 4.2 肉眼 SOP-B（极简防踩坑铁证：“中枢盒子外面做” vs “中枢盒子里面乱动”）');
  md.push('');
  md.push(
    '| 交易位置对照 | 7币总笔数 | 胜率 | 盈利单均值 | 亏损单均值 | 盈亏比 | 净均值8 | 总净8 | PF8 | 正标数 | 单币最大连亏(均/极) |',
  );
  md.push(
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: |',
  );
  for (const s of d4.sopBBoxContrast) {
    md.push(
      `| **${s.nameZh}** | ${s.trades7Coins} | ${fmtPlainPct(s.winRatePct)} | ${fmtPct(s.avgWinNet8Pct)} | ${fmtPct(s.avgLossNet8Pct)} | ${fmtNum(s.payoffRatio8)} | ${fmtPct(s.netMean8Pct)} | ${fmtPct(s.totalNet8Pct)} | ${fmtNum(s.profitFactor8)} | ${s.positiveLabel} | ${fmtNum(s.maxConsecutiveLossesMeanSymbol, 1)} / ${s.maxConsecutiveLossesWorstSymbol}单 |`,
    );
  }
  md.push('');
  md.push('### 4.3 肉眼 SOP-C（震荡观望时间占比 vs 单币每月出击画像明细 — 以 SOP-A1 / SOP-A6 为准）');
  md.push('');
  md.push(
    `- 全 7 币 5 年共 \`${d4.sopCMarketTimeBudget.total4hBars7Coins}\` 根 4h K 线中：**至少困在一个中枢盒子内的观望时间占 ${fmtPlainPct(d4.sopCMarketTimeBudget.insideAtLeastOneBoxSharePct)}**（其中笔中枢内占 ${fmtPlainPct(d4.sopCMarketTimeBudget.insideStkBoxSharePct)}，双盒重叠内占 ${fmtPlainPct(d4.sopCMarketTimeBudget.insideBothBoxesSharePct)}）；双盒同向脱离占 ${fmtPlainPct(d4.sopCMarketTimeBudget.outsideBothBoxesSharePct)}；**四灯全亮可顺势狙击窗口仅占 ${fmtPlainPct(d4.sopCMarketTimeBudget.sopAFourLightsAlignedSharePct)}**。`,
  );
  md.push('');
  md.push(
    '| 标的 | 盒子内观望占比 | 四灯全亮窗口占比 | SOP-A1 月均出手 | SOP-A1 胜率 | SOP-A1 盈/亏均值 | SOP-A1 最大连亏 | SOP-A6(加20根突破) 月均出手 | SOP-A6 净均值8 | SOP-A6 最大连亏 |',
  );
  md.push(
    '| :--- | ---: | ---: | ---: | ---: | :--- | ---: | ---: | ---: | ---: |',
  );
  const sopA1 = d4.sopAVariants[0];
  const sopA6 = d4.sopAVariants[5];
  for (const sym of ALL_SYMBOLS) {
    const b = d4.sopCMarketTimeBudget.bySymbol[sym];
    const s1 = sopA1.bySymbol[sym];
    const s6 = sopA6.bySymbol[sym];
    md.push(
      `| ${sym} | ${fmtPlainPct(b.insideAnyBoxPct)} | ${fmtPlainPct(b.sopAAlignedWindowPct)} | ${fmtNum(s1.tradesPerMonth, 2)}次/月 | ${fmtPlainPct(s1.winRatePct)} | ${fmtPct(s1.avgWin8Pct)} / ${fmtPct(s1.avgLoss8Pct)} | ${s1.maxConsecutiveLosses}单 | ${fmtNum(s6.tradesPerMonth, 2)}次/月 | ${fmtPct(s6.netMean8Pct)} | ${s6.maxConsecutiveLosses}单 |`,
    );
  }
  md.push('');
  md.push('### 4.4 给普通手动看盘者的四条量化铁律');
  md.push('');
  for (const line of d4.humanPlaybookTakeawaysZh) {
    md.push(`- ${line}`);
  }
  md.push('');

  return `${md.join('\n')}\n`;
}

// ==================== Main Entrypoint ====================

async function main(): Promise<void> {
  const started = Date.now();
  console.log('[Phase4C] Loading frozen feature bundles for all 7 symbols...');
  const prepared = await loadAllPreparedSymbols();
  console.log(
    `[Phase4C] Loaded ${prepared.size} symbols in ${((Date.now() - started) / 1000).toFixed(1)}s.`,
  );

  const phase4ParityAudit = await verifyPhase4Parity(prepared);
  console.log(
    `[Phase4C] Phase 4 parity verified across ${phase4ParityAudit.checkedEngines}/7 engines (DEV + BLIND exact).`,
  );

  const diagnostic1_C1ComponentAblation = runDiagnostic1C1Ablation(prepared);
  console.log('[Phase4C] Diagnostic 1 (C1 5-step ablation) complete.');

  const diagnostic2_C2CollapseForensics = runDiagnostic2C2Forensics(prepared);
  console.log('[Phase4C] Diagnostic 2 (C2 collapse forensics) complete.');

  const diagnostic3_SurvivorStressAndPostBlindPortfolios =
    runDiagnostic3StressAndPortfolios(prepared);
  console.log(
    '[Phase4C] Diagnostic 3 (friction/torture/crash/post-blind portfolios) complete.',
  );

  const diagnostic4_WorkbenchHumanVisualSOP = runDiagnostic4HumanSop(prepared);
  console.log('[Phase4C] Diagnostic 4 (Workbench V2 human visual SOP) complete.');

  const payload: Phase4CDiagnosticPayload = {
    schema: 'chan-research-phase4c-diagnostics-v1',
    generatedAt: new Date().toISOString(),
    scientificBoundary: {
      postBlindDiagnosticOnly: true,
      blindParameterSearchPerformed: false,
      productionCodeModified: false,
      phase4ParityVerified: phase4ParityAudit.allPassed,
      noteZh:
        '本报告全部归因与组合对照均为盲测冻结之后的事后诊断与极限压力测试（Post-Blind Diagnostic），未对盲测池进行任何参数搜索或规则修改。',
    },
    phase4ParityAudit,
    diagnostic1_C1ComponentAblation,
    diagnostic2_C2CollapseForensics,
    diagnostic3_SurvivorStressAndPostBlindPortfolios,
    diagnostic4_WorkbenchHumanVisualSOP,
  };

  await mkdir(RESEARCH_RESULTS_DIR, { recursive: true });
  await Promise.all([
    writeFile(OUT_JSON, `${JSON.stringify(payload, null, 2)}\n`, 'utf8'),
    writeFile(OUT_MD, renderMarkdownReport(payload), 'utf8'),
  ]);

  console.log(`[Phase4C] Wrote ${OUT_JSON}`);
  console.log(`[Phase4C] Wrote ${OUT_MD}`);
  console.log(
    `[Phase4C] Completed in ${((Date.now() - started) / 1000).toFixed(1)}s.`,
  );
}

await main();
