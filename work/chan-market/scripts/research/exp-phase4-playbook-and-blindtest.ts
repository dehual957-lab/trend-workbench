/**
 * Phase 4: frozen-parameter cross-asset blind test and portfolio-level equity engine.
 *
 * Scientific isolation:
 * - All strategy rules are copied verbatim from the Round 2A/2B promoted variants.
 * - Blind symbols BNBUSDT / DOGEUSDT / XRPUSDT / AVAXUSDT are evaluated once,
 *   with no parameter search, threshold tuning, or rule repair.
 * - This file is research-only and never imports production execution code.
 *
 * Usage:
 *   node --experimental-strip-types \
 *     work/chan-market/scripts/research/exp-phase4-playbook-and-blindtest.ts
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
  type ResearchInterval,
  type RichCandle,
  type TradeRecord,
} from './common.ts';
import type { BarChanFeature, Direction3, FeatureDataset } from './feature-types.ts';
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
type TradeVariantId =
  | EngineId
  | 'C1_HB_FUND_BAN'
  | 'C2_HB_DUAL_BEAR_FUND_BAN';
type PortfolioId =
  | 'PORT_0_B0_SINGLE'
  | 'PORT_1_CHAN_4H_DUAL'
  | 'PORT_2_CHAN_TRINITY'
  | 'PORT_3_REGIME_ASSET_MATRIX'
  | 'PORT_4_EQUAL_4CORE';
type SizingMode = 'RISK_1p5pct' | 'EQUAL_WEIGHT_NOTIONAL';

const OUT_JSON = join(RESEARCH_RESULTS_DIR, 'phase4-blindtest-portfolio.json');
const OUT_MD = join(RESEARCH_RESULTS_DIR, 'phase4-blindtest-portfolio.md');

const SECONDS_1H = 3_600;
const SECONDS_4H = 14_400;
const SECONDS_1D = 86_400;
const YEAR_SECONDS = 365 * SECONDS_1D;
const RISK_PER_TRADE = 0.015;
const MAX_SINGLE_NOTIONAL_PCT = 0.85;
const PORTFOLIO_GROSS_CAP_PCT = 1.0;
const FEE_BPS_PER_SIDE = 8;
const ROUND_TRIP_FEE_PCT = (FEE_BPS_PER_SIDE * 2) / 100;

const YEAR_LIST = [2022, 2023, 2024, 2025, 2026] as const;
const KING_IDS: readonly EngineId[] = [
  'C1_T1E_CHAN_TREND',
  'C2_T3E_TRUE3B_FLOW',
  'C3_S1_1H_FLOW_VWAP',
  'C4_S3_MTF_NEST',
];

interface EngineDefinition {
  id: EngineId;
  interval: '4h' | '1h';
  nameZh: string;
  frozenSource: string;
}

const ENGINE_DEFS: readonly EngineDefinition[] = [
  {
    id: 'B0_BENCH_N45',
    interval: '4h',
    nameZh: 'Donchian(45) 基准',
    frozenSource: 'Round 2A / T1E_BASE_N45',
  },
  {
    id: 'C1_T1E_CHAN_TREND',
    interval: '4h',
    nameZh: '双层中枢趋势 + 非对称缠论退出',
    frozenSource: 'Round 2A / T1E_ASYM_CHANEXIT_N45',
  },
  {
    id: 'C2_T3E_TRUE3B_FLOW',
    interval: '4h',
    nameZh: '纯缠论真三买三卖 + 主动流 + 4h EMA',
    frozenSource: 'Round 2A / T3E_FLOW_HTF_EMA',
  },
  {
    id: 'C2s_STRICT',
    interval: '4h',
    nameZh: 'C2 严格顺日线 EMA 对照',
    frozenSource: 'Round 2A / T3E_FLOW_HTF_EMA_STRICT',
  },
  {
    id: 'C3_S1_1H_FLOW_VWAP',
    interval: '1h',
    nameZh: '1h 中枢外放量主动流 + VWAP',
    frozenSource: 'Round 2B / S1_EMA4H_VWAP',
  },
  {
    id: 'C4_S3_MTF_NEST',
    interval: '1h',
    nameZh: '1d→4h→1h 区间套小进大出',
    frozenSource: 'Round 2B / S3_NEST_NO_R5',
  },
  {
    id: 'C5_S2_CHOP_DIV',
    interval: '4h',
    nameZh: '顺大势逆小势震荡笔背驰',
    frozenSource: 'Round 2B / S2_TREND_SHORT_ONLY_BEAR',
  },
];

const PORTFOLIO_DEFS: readonly { id: PortfolioId; nameZh: string }[] = [
  { id: 'PORT_0_B0_SINGLE', nameZh: '单一 B0 基准' },
  { id: 'PORT_1_CHAN_4H_DUAL', nameZh: '4h 双核纯结构' },
  { id: 'PORT_2_CHAN_TRINITY', nameZh: '三核跨周期' },
  { id: 'PORT_3_REGIME_ASSET_MATRIX', nameZh: '场景×币种自适应路由矩阵' },
  { id: 'PORT_4_EQUAL_4CORE', nameZh: '无差别均匀四核对照' },
];

const SYMBOL_FILTERS_FALLBACK: Record<
  ResearchSymbol,
  { minNotional: number; minQty: number; stepSize: number; source: string }
> = {
  BTCUSDT: { minNotional: 50, minQty: 0.001, stepSize: 0.001, source: 'embedded-2026-12-01' },
  ETHUSDT: { minNotional: 20, minQty: 0.001, stepSize: 0.001, source: 'embedded-2026-12-01' },
  SOLUSDT: { minNotional: 5, minQty: 0.01, stepSize: 0.01, source: 'embedded-2026-12-01' },
  BNBUSDT: { minNotional: 5, minQty: 0.01, stepSize: 0.01, source: 'embedded-2026-12-01' },
  DOGEUSDT: { minNotional: 5, minQty: 1, stepSize: 1, source: 'embedded-2026-12-01' },
  XRPUSDT: { minNotional: 5, minQty: 0.1, stepSize: 0.1, source: 'embedded-2026-12-01' },
  AVAXUSDT: { minNotional: 5, minQty: 1, stepSize: 1, source: 'embedded-2026-12-01' },
};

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
  featureMeta4h: FeatureMeta;
  featureMeta1h: FeatureMeta;
}

interface FeatureMeta {
  count: number;
  startTime: number;
  endTime: number;
  generatedAt: string;
  repaintAuditPassed: boolean;
  repaintCheckedPoints: number;
}

interface PreparedSymbol {
  symbol: ResearchSymbol;
  candles4h: readonly RichCandle[];
  candles1h: readonly RichCandle[];
  funding: readonly FundingSample[];
  macro1dEma20On4h: Float64Array;
  macro1dEma50On4h: Float64Array;
  causalBtc4hIdxFor4h: Int32Array;
  featureStart4h: number;
  featureStart1h: number;
  featureMeta4h: FeatureMeta;
  featureMeta1h: FeatureMeta;
  tradesByVariant: Map<TradeVariantId, TradeRecord[]>;
}

interface SidePerformance {
  trades: number;
  winRatePct: number;
  netMean5Pct: number;
  netMean8Pct: number;
  netMean12Pct: number;
  totalNet8Pct: number;
  profitFactor8: number;
  sharpe8: number;
  maxDrawdown8Pct: number;
  calmar8: number;
  exTop2Net8Pct: number;
}

interface YearPerformance {
  year: number;
  available: boolean;
  summary: PerformanceSummary | null;
}

interface EngineSymbolResult {
  symbol: string;
  performance: SidePerformance;
  yearly: YearPerformance[];
}

interface EngineBlindResult {
  id: EngineId;
  nameZh: string;
  frozenSource: string;
  interval: '4h' | '1h';
  evaluationYears: number;
  pooled: SidePerformance;
  positiveSymbols: number;
  totalSymbols: number;
  positiveSymbolCountLabel: string;
  bySymbol: Record<string, EngineSymbolResult>;
  yearlyPooled: YearPerformance[];
}

interface PortfolioLeg {
  key: string;
  symbol: ResearchSymbol;
  variant: TradeVariantId;
  strategyId: EngineId;
  weight: number;
  overlay:
    | 'NONE'
    | 'HIGH_BETA_FUND_BAN'
    | 'HIGH_BETA_DUAL_BEAR_FUND_BAN';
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

interface EquityPoint {
  time: number;
  equity: number;
  grossNotional: number;
  openPositions: number;
}

interface PortfolioMetrics {
  sizingMode: SizingMode;
  startEquity: number;
  terminalEquity: number;
  totalReturnPct: number;
  cagrPct: number;
  annualVolatilityPct: number;
  sharpe: number;
  sortino: number;
  maxDrawdownPct: number;
  calmar: number;
  winMonthRatePct: number;
  profitableMonths: number;
  totalMonths: number;
  longestLosingMonthStreak: number;
  yearlyReturnsPct: Record<string, number | null>;
  tradeCount: number;
  rejectedTradeCount: number;
  rejectionReasons: Record<string, number>;
  avgGrossExposurePct: number;
  maxGrossExposurePct: number;
  maxConcurrentPositions: number;
  finalCash: number;
}

interface PortfolioRun {
  metrics: PortfolioMetrics;
  daily: EquityPoint[];
}

interface PortfolioScenarioResult {
  scenario: ScenarioDefinition;
  portfolios: Array<{
    id: PortfolioId;
    nameZh: string;
    legs: PortfolioLeg[];
    riskSized: PortfolioMetrics;
    equalNotional: PortfolioMetrics;
  }>;
}

interface CorrelationMatrix {
  period: { startSec: number; endSec: number; startIso: string; endIso: string };
  ids: string[];
  labelsZh: string[];
  matrix: number[][];
  observations: number;
}

interface SymbolFilter {
  symbol: ResearchSymbol;
  minNotional: number;
  minQty: number;
  stepSize: number;
  source: string;
}

interface MicroFeasibilityRow {
  portfolioId: PortfolioId;
  accountUsd: number;
  feasibleLegs: number;
  totalLegs: number;
  fullyFeasible: boolean;
  minEquityForAllLegsUsd: number;
  blockedLegs: string[];
  legs: Array<{
    key: string;
    symbol: string;
    strategyId: string;
    weightPct: number;
    p90RiskPct: number;
    riskBudgetUsd: number;
    notionalCapUsd: number;
    p90RiskNotionalUsd: number;
    minNotionalUsd: number;
    feasible: boolean;
    bindingConstraint: 'RISK' | 'NOTIONAL' | 'MIN_NOTIONAL_REJECT';
  }>;
}

interface FrozenParityRow {
  engineId: EngineId;
  sourceId: string;
  sourceFile: string;
  expectedTrades: number;
  actualTrades: number;
  tradeCountDelta: number;
  expectedNetMean8Pct: number;
  actualNetMean8Pct: number;
  netMean8DeltaPct: number;
  exact: boolean;
}

interface OutputPayload {
  schema: 'chan-research-phase4-blindtest-portfolio-v1';
  generatedAt: string;
  scope: {
    frozenRulesOnly: true;
    blindPoolTouchedAfterFreeze: true;
    parameterSearchPerformed: false;
    productionCodeModified: false;
    executionModel: string;
    costModel: string;
    portfolioModel: string;
  };
  dataIntegrity: {
    allTargetFeaturesPresent: boolean;
    symbolCoverage: Array<{
      symbol: string;
      pool: 'DEV' | 'BLIND';
      candles4h: number;
      candles1h: number;
      features4h: FeatureMeta;
      features1h: FeatureMeta;
      fundingSamples: number;
    }>;
  };
  engineDefinitions: EngineDefinition[];
  frozenParityAudit: {
    allPassed: boolean;
    tolerance: string;
    rows: FrozenParityRow[];
  };
  blindSingleEngines: EngineBlindResult[];
  bnbMeanReversionAudit: {
    symbol: string;
    profileVr12: number;
    ranking: Array<{
      id: EngineId;
      trades: number;
      winRatePct: number;
      netMean8Pct: number;
      totalNet8Pct: number;
      profitFactor8: number;
      sharpe8: number;
      maxDrawdown8Pct: number;
      calmar8: number;
      exTop2Net8Pct: number;
    }>;
  };
  kingCorrelation: CorrelationMatrix;
  portfolioScenarios: PortfolioScenarioResult[];
  routingLift: Array<{
    scenarioId: string;
    sizingMode: SizingMode;
    port3TerminalEquity: number;
    port4TerminalEquity: number;
    terminalLiftPct: number;
    cagrLiftPctPoint: number;
    sharpeLift: number;
    maxDrawdownImprovementPctPoint: number;
    verdict: string;
  }>;
  microCapitalFeasibility: {
    filters: SymbolFilter[];
    methodZh: string;
    rows: MicroFeasibilityRow[];
  };
  hardTruthSummary: string[];
}

function isTradeSide(direction: Direction3): direction is TradeSide {
  return direction === 'long' || direction === 'short';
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

function mean(values: readonly number[]): number {
  return values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : 0;
}

function sampleStd(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const m = mean(values);
  let ss = 0;
  for (const v of values) ss += (v - m) ** 2;
  return Math.sqrt(ss / (values.length - 1));
}

function sidePerformance(summary: PerformanceSummary): SidePerformance {
  return {
    trades: summary.trades,
    winRatePct: summary.winRate,
    netMean5Pct: summary.netMean5Pct,
    netMean8Pct: summary.netMean8Pct,
    netMean12Pct: summary.netMean12Pct,
    totalNet8Pct: summary.totalNet8Pct,
    profitFactor8: summary.profitFactor8,
    sharpe8: summary.sharpe8,
    maxDrawdown8Pct: summary.maxDrawdown8Pct,
    calmar8: summary.calmar8,
    exTop2Net8Pct: summary.exTop2Net8Pct,
  };
}

function featureMeta(ds: FeatureDataset): FeatureMeta {
  return {
    count: ds.features.length,
    startTime: ds.features[0]?.time ?? 0,
    endTime: ds.features.at(-1)?.time ?? 0,
    generatedAt: ds.generatedAt,
    repaintAuditPassed: ds.repaintAuditPassed,
    repaintCheckedPoints: ds.repaintCheckedPoints,
  };
}

async function loadAlignedFeatures(
  symbol: ResearchSymbol,
  interval: '4h' | '1h',
  candles: readonly RichCandle[],
): Promise<{
  aligned: (BarChanFeature | null)[];
  startIdx: number;
  meta: FeatureMeta;
  dataset: FeatureDataset;
}> {
  const file = join(RESEARCH_CACHE_DIR, `features-${symbol}-${interval}.json`);
  if (!existsSync(file)) {
    throw new Error(`Missing frozen feature snapshot: ${file}`);
  }
  const raw = await readFile(file, 'utf8');
  const ds = JSON.parse(raw) as FeatureDataset;
  if (ds.schema !== 'chan-research-features-v1') {
    throw new Error(`Feature schema mismatch for ${symbol}-${interval}`);
  }
  if (ds.symbol !== symbol || ds.interval !== interval) {
    throw new Error(`Feature identity mismatch for ${symbol}-${interval}`);
  }
  if (!ds.repaintAuditPassed) {
    throw new Error(`Repaint audit failed for ${symbol}-${interval}`);
  }
  const aligned: (BarChanFeature | null)[] = new Array(candles.length).fill(null);
  let minIdx = candles.length;
  for (const feature of ds.features) {
    if (feature.idx < 0 || feature.idx >= candles.length) continue;
    const candle = candles[feature.idx];
    if (!candle || candle.time !== feature.time) {
      throw new Error(
        `Feature/candle alignment mismatch ${symbol}-${interval} idx=${feature.idx}`,
      );
    }
    aligned[feature.idx] = feature;
    if (feature.idx < minIdx) minIdx = feature.idx;
  }
  if (minIdx >= candles.length) {
    throw new Error(`No aligned features for ${symbol}-${interval}`);
  }
  return { aligned, startIdx: minIdx, meta: featureMeta(ds), dataset: ds };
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
    if (p >= 0) {
      if (highCandles[p].time + highSec > lowClose) {
        throw new Error(`Causal alignment violation at low idx=${i}`);
      }
      map[i] = p;
    }
  }
  return map;
}

function buildCausalMacro1dEmaOn4h(
  symbol: ResearchSymbol,
  candles4h: readonly RichCandle[],
  features4h: readonly (BarChanFeature | null)[],
): { ema20: Float64Array; ema50: Float64Array } {
  const n = candles4h.length;
  const ema20 = new Float64Array(n);
  const ema50 = new Float64Array(n);
  if (n === 0) return { ema20, ema50 };

  const candles1d = aggregate4hTo1d(candles4h);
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
            `1d EMA audit mismatch ${symbol} idx=${i}: computed=${expected}, feature=${f.htfEmaDir}`,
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

async function loadStrategyBundle(symbol: ResearchSymbol): Promise<LoadedStrategyBundle> {
  const [k4h, k1h, funding] = await Promise.all([
    loadKlines(symbol, '4h', RESEARCH_CACHE_DIR),
    loadKlines(symbol, '1h', RESEARCH_CACHE_DIR),
    loadFunding(symbol, RESEARCH_CACHE_DIR),
  ]);
  const [f4h, f1h] = await Promise.all([
    loadAlignedFeatures(symbol, '4h', k4h.candles),
    loadAlignedFeatures(symbol, '1h', k1h.candles),
  ]);
  const causal4hIdxFor1h = buildCausalHigherIdxMap(
    k1h.candles,
    SECONDS_1H,
    k4h.candles,
    SECONDS_4H,
  );
  const macro = buildCausalMacro1dEmaOn4h(symbol, k4h.candles, f4h.aligned);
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
    featureMeta4h: f4h.meta,
    featureMeta1h: f1h.meta,
  };
}

// ================= Round 2A frozen engine rules =================

interface ChampionBundle {
  symbol: string;
  candles: readonly RichCandle[];
  features: readonly (BarChanFeature | null)[];
  funding: readonly FundingSample[];
  startIdx: number;
}

function featureAt(
  bundle: ChampionBundle,
  barIdx: number,
): BarChanFeature | null {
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
  if (position.side === 'long' && (f.priceVsStkCenter !== 'ABOVE' || f.close <= f.stkCenterLow)) {
    return null;
  }
  if (position.side === 'short' && (f.priceVsStkCenter !== 'BELOW' || f.close >= f.stkCenterHigh)) {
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

function makeB0Hooks(bundle: ChampionBundle): StrategyHooks {
  return {
    name: 'B0_BENCH_N45',
    cooldownAfterStopBars: 2,
    onBarFlat: (i) => {
      const f = featureAt(bundle, i);
      if (!f) return null;
      const side = donchianBreakoutSide(bundle, i, 45);
      if (!side || f.htfEmaDir !== side) return null;
      if (!passesDoubleCenterGate(f, side)) return null;
      return donchianStopSignal(bundle, i, side, 2.0);
    },
    onBarPosition: (i, pos) =>
      shouldExitDonchianHalf(bundle, i, pos, 45)
        ? { exitNextOpen: true, exitReason: 'DONCHIAN_HALF' }
        : null,
  };
}

function makeC1Hooks(bundle: ChampionBundle): StrategyHooks {
  return {
    name: 'C1_T1E_CHAN_TREND',
    cooldownAfterStopBars: 2,
    onBarFlat: (i) => {
      const f = featureAt(bundle, i);
      if (!f) return null;
      const side = donchianBreakoutSide(bundle, i, 45);
      if (!side || f.htfEmaDir !== side) return null;
      if (!passesDoubleCenterGate(f, side)) return null;
      return donchianStopSignal(bundle, i, side, 2.0);
    },
    onBarPosition: (i, pos): ExitUpdate | null => {
      const f = featureAt(bundle, i);
      const atr = atrAt(bundle, i);
      if (!f || atr === null) return null;
      const center = centerProtectionStop(bundle, i, pos);
      const oppositeDivergence = f.stkDivSide === oppositeSide(pos.side);

      if (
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

      if (pos.divergenceTrimDone) {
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
        pos.side === 'short' ? trailStop(pos, atr, 2.8) : null;
      const protective = mergeProtectiveStop(pos.side, [
        pos.currentStop,
        center,
        chandelier,
      ]);

      if (
        pos.side === 'long' &&
        shouldExitDonchianHalf(bundle, i, pos, 45)
      ) {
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

// ================= Round 2B frozen specialist rules =================

interface SpecialistBundle {
  symbol: ResearchSymbol;
  candles4h: readonly RichCandle[];
  features4h: readonly (BarChanFeature | null)[];
  candles1h: readonly RichCandle[];
  features1h: readonly (BarChanFeature | null)[];
  funding: readonly FundingSample[];
  causal4hIdxFor1h: Int32Array;
  macro1dEma20On4h: Float64Array;
  macro1dEma50On4h: Float64Array;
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

function makeChopReversionPositionHook(
  maxHoldAfterTp1 = 30,
): (barIdx: number, pos: PositionState) => ExitUpdate | null {
  return (barIdx, pos) => {
    const held = barIdx - pos.entryIdx + 1;
    if (pos.tp1Hit && held >= maxHoldAfterTp1) {
      return { exitNextOpen: true, exitReason: 'runner_time_stop' };
    }
    return null;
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

function makeC3Hooks(bundle: SpecialistBundle): StrategyHooks {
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

function makeC4Hooks(bundle: SpecialistBundle): StrategyHooks {
  const { features1h, features4h, causal4hIdxFor1h, funding } = bundle;
  const candles1h = bundle.candles1h;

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
      } else if (
        f1h.devStrokeDir === 'long' &&
        f1h.devStrokeConfirmLag === 0
      ) {
        if (f1h.takerBuyShare <= 0.46 && passes4hZone(f4h, bar1h.close, 'short')) {
          side = 'short';
        }
      }
      if (!side) return null;

      const prev4h = idx4h > 0 ? features4h[idx4h - 1] : null;
      if (prev4h?.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
      const fund = getTrailingFundingBps(
        funding,
        bar1h.time + SECONDS_1H,
        3,
      );
      if (
        side === 'long' &&
        (fund.meanBps >= 3.0 || fund.latestBps >= 3.0)
      ) {
        return null;
      }
      if (
        side === 'short' &&
        (fund.meanBps <= -2.0 || fund.latestBps <= -2.0)
      ) {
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
      const atr4 =
        f4h?.atr14 && f4h.atr14 > 0 ? f4h.atr14 : entryAtr4h;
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

function makeC5Hooks(bundle: SpecialistBundle): StrategyHooks {
  const { features4h, candles4h, macro1dEma20On4h, macro1dEma50On4h } = bundle;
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
    onBarPosition: makeChopReversionPositionHook(30),
  };
}

function withHighBetaOverlay(
  hooks: StrategyHooks,
  bundle: SpecialistBundle,
  btcMacro20: Float64Array | null,
  btcMacro50: Float64Array | null,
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
        if (
          !btcMacro20 ||
          !btcMacro50 ||
          !causalBtc4hIdxFor4h
        ) {
          return null;
        }
        const btcIdx = causalBtc4hIdxFor4h[i];
        if (btcIdx < 0) return null;
        const btcBear = btcMacro20[btcIdx] < btcMacro50[btcIdx];
        const localBear =
          bundle.macro1dEma20On4h[i] < bundle.macro1dEma50On4h[i];
        if (!(btcBear && localBear)) return null;
      }
      return signal;
    },
  };
}

function makeSpecialistBundle(bundle: LoadedStrategyBundle): SpecialistBundle {
  return {
    symbol: bundle.symbol,
    candles4h: bundle.candles4h,
    features4h: bundle.features4h,
    candles1h: bundle.candles1h,
    features1h: bundle.features1h,
    funding: bundle.funding,
    causal4hIdxFor1h: bundle.causal4hIdxFor1h,
    macro1dEma20On4h: bundle.macro1dEma20On4h,
    macro1dEma50On4h: bundle.macro1dEma50On4h,
  };
}

function simulateEngine(
  bundle: LoadedStrategyBundle,
  id: EngineId,
  hooksOverride?: StrategyHooks,
): TradeRecord[] {
  const champion: ChampionBundle = {
    symbol: bundle.symbol,
    candles: bundle.candles4h,
    features: bundle.features4h,
    funding: bundle.funding,
    startIdx: bundle.featureStart4h,
  };
  const specialist = makeSpecialistBundle(bundle);
  let interval: '4h' | '1h';
  let candles: readonly RichCandle[];
  let startIdx: number;
  let hooks: StrategyHooks;

  switch (id) {
    case 'B0_BENCH_N45':
      interval = '4h';
      candles = bundle.candles4h;
      startIdx = bundle.featureStart4h;
      hooks = hooksOverride ?? makeB0Hooks(champion);
      break;
    case 'C1_T1E_CHAN_TREND':
      interval = '4h';
      candles = bundle.candles4h;
      startIdx = bundle.featureStart4h;
      hooks = hooksOverride ?? makeC1Hooks(champion);
      break;
    case 'C2_T3E_TRUE3B_FLOW':
      interval = '4h';
      candles = bundle.candles4h;
      startIdx = bundle.featureStart4h;
      hooks = hooksOverride ?? makeC2Hooks(champion, id);
      break;
    case 'C2s_STRICT':
      interval = '4h';
      candles = bundle.candles4h;
      startIdx = bundle.featureStart4h;
      hooks = hooksOverride ?? makeC2Hooks(champion, id);
      break;
    case 'C3_S1_1H_FLOW_VWAP':
      interval = '1h';
      candles = bundle.candles1h;
      startIdx = bundle.featureStart1h;
      hooks = hooksOverride ?? makeC3Hooks(specialist);
      break;
    case 'C4_S3_MTF_NEST':
      interval = '1h';
      candles = bundle.candles1h;
      startIdx = bundle.featureStart1h;
      hooks = hooksOverride ?? makeC4Hooks(specialist);
      break;
    case 'C5_S2_CHOP_DIV':
      interval = '4h';
      candles = bundle.candles4h;
      startIdx = bundle.featureStart4h;
      hooks = hooksOverride ?? makeC5Hooks(specialist);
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

function prepareSymbol(
  bundle: LoadedStrategyBundle,
  btcBundle: LoadedStrategyBundle | null,
): PreparedSymbol {
  const tradesByVariant = new Map<TradeVariantId, TradeRecord[]>();
  for (const def of ENGINE_DEFS) {
    tradesByVariant.set(def.id, simulateEngine(bundle, def.id));
  }

  const isHighBeta =
    bundle.symbol === 'SOLUSDT' ||
    bundle.symbol === 'DOGEUSDT' ||
    bundle.symbol === 'AVAXUSDT';
  let causalBtc4hIdxFor4h: Int32Array = new Int32Array(
    bundle.candles4h.length,
  ).fill(-1);
  if (isHighBeta) {
    if (!btcBundle) {
      throw new Error(`BTC macro context unavailable for ${bundle.symbol}`);
    }
    causalBtc4hIdxFor4h = buildCausalHigherIdxMap(
      bundle.candles4h,
      SECONDS_4H,
      btcBundle.candles4h,
      SECONDS_4H,
    );
    const specialist = makeSpecialistBundle(bundle);
    const champion: ChampionBundle = {
      symbol: bundle.symbol,
      candles: bundle.candles4h,
      features: bundle.features4h,
      funding: bundle.funding,
      startIdx: bundle.featureStart4h,
    };
    tradesByVariant.set(
      'C1_HB_FUND_BAN',
      simulateEngine(
        bundle,
        'C1_T1E_CHAN_TREND',
        withHighBetaOverlay(
          makeC1Hooks(champion),
          specialist,
          null,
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
          specialist,
          btcBundle.macro1dEma20On4h,
          btcBundle.macro1dEma50On4h,
          causalBtc4hIdxFor4h,
          'HIGH_BETA_DUAL_BEAR_FUND_BAN',
        ),
      ),
    );
  }

  return {
    symbol: bundle.symbol,
    candles4h: bundle.candles4h,
    candles1h: bundle.candles1h,
    funding: bundle.funding,
    macro1dEma20On4h: bundle.macro1dEma20On4h,
    macro1dEma50On4h: bundle.macro1dEma50On4h,
    causalBtc4hIdxFor4h,
    featureStart4h: bundle.featureStart4h,
    featureStart1h: bundle.featureStart1h,
    featureMeta4h: bundle.featureMeta4h,
    featureMeta1h: bundle.featureMeta1h,
    tradesByVariant,
  };
}

async function loadPreparedSymbols(): Promise<Map<ResearchSymbol, PreparedSymbol>> {
  const targets = [...ALL_SYMBOLS];
  const missing: string[] = [];
  for (const symbol of targets) {
    for (const interval of ['4h', '1h'] as const) {
      const file = join(
        RESEARCH_CACHE_DIR,
        `features-${symbol}-${interval}.json`,
      );
      if (!existsSync(file)) missing.push(file);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `Frozen feature snapshots are incomplete (${missing.length} missing):\n${missing.join('\n')}`,
    );
  }

  const prepared = new Map<ResearchSymbol, PreparedSymbol>();
  const btc = await loadStrategyBundle('BTCUSDT');
  prepared.set(btc.symbol, prepareSymbol(btc, null));
  for (const symbol of targets) {
    if (symbol === 'BTCUSDT') continue;
    const bundle = await loadStrategyBundle(symbol);
    prepared.set(symbol, prepareSymbol(bundle, btc));
  }
  return prepared;
}

function annualAvailableYears(interval: '4h' | '1h'): Set<number> {
  return interval === '4h'
    ? new Set([2022, 2023, 2024, 2025, 2026])
    : new Set([2024, 2025, 2026]);
}

function yearlyPerformance(
  trades: readonly TradeRecord[],
  interval: '4h' | '1h',
): YearPerformance[] {
  const availableYears = annualAvailableYears(interval);
  return YEAR_LIST.map((year) => {
    if (!availableYears.has(year)) {
      return { year, available: false, summary: null };
    }
    const start = Date.UTC(year, 0, 1) / 1000;
    const end = Date.UTC(year + 1, 0, 1) / 1000;
    const sub = trades.filter(
      (trade) => trade.entryTime >= start && trade.entryTime < end,
    );
    return {
      year,
      available: true,
      summary: summarizeTrades(sub, 1.0),
    };
  });
}

function buildBlindSingleEngines(
  prepared: Map<ResearchSymbol, PreparedSymbol>,
): EngineBlindResult[] {
  return ENGINE_DEFS.map((def) => {
    const pooled: TradeRecord[] = [];
    const bySymbol: Record<string, EngineSymbolResult> = {};
    let positive = 0;
    for (const symbol of BLIND_SYMBOLS) {
      const bundle = prepared.get(symbol);
      if (!bundle) throw new Error(`Prepared symbol missing: ${symbol}`);
      const trades = bundle.tradesByVariant.get(def.id) ?? [];
      for (const trade of trades) pooled.push(trade);
      const spanYears = def.interval === '4h' ? 5 : 3;
      const summary = summarizeTrades(trades, spanYears);
      if (summary.trades > 0 && summary.netMean8Pct > 0) positive++;
      bySymbol[symbol] = {
        symbol,
        performance: sidePerformance(summary),
        yearly: yearlyPerformance(trades, def.interval),
      };
    }
    return {
      id: def.id,
      nameZh: def.nameZh,
      frozenSource: def.frozenSource,
      interval: def.interval,
      evaluationYears: def.interval === '4h' ? 5 : 3,
      pooled: sidePerformance(
        summarizeTrades(pooled, def.interval === '4h' ? 5 : 3),
      ),
      positiveSymbols: positive,
      totalSymbols: BLIND_SYMBOLS.length,
      positiveSymbolCountLabel: `${positive}/${BLIND_SYMBOLS.length}`,
      bySymbol,
      yearlyPooled: yearlyPerformance(pooled, def.interval),
    };
  });
}

async function buildFrozenParityAudit(
  prepared: Map<ResearchSymbol, PreparedSymbol>,
): Promise<OutputPayload['frozenParityAudit']> {
  const round2aPath = join(RESEARCH_RESULTS_DIR, 'round2a-champions.json');
  const round2bPath = join(RESEARCH_RESULTS_DIR, 'round2b-specialists.json');
  const [round2aRaw, round2bRaw] = await Promise.all([
    readFile(round2aPath, 'utf8'),
    readFile(round2bPath, 'utf8'),
  ]);
  const round2a = JSON.parse(round2aRaw) as {
    variants: Array<{
      id: string;
      full: { pooled: { trades: number; netMean8Pct: number } };
    }>;
  };
  const round2b = JSON.parse(round2bRaw) as {
    strategies: Array<{
      id: string;
      pooled5y: { trades: number; netMean8Pct: number };
    }>;
  };

  const mappings: Array<{
    engineId: EngineId;
    sourceId: string;
    sourceFile: string;
    expected: { trades: number; netMean8Pct: number };
  }> = [
    {
      engineId: 'B0_BENCH_N45',
      sourceId: 'T1E_BASE_N45',
      sourceFile: 'round2a-champions.json',
      expected: round2a.variants.find((x) => x.id === 'T1E_BASE_N45')!.full.pooled,
    },
    {
      engineId: 'C1_T1E_CHAN_TREND',
      sourceId: 'T1E_ASYM_CHANEXIT_N45',
      sourceFile: 'round2a-champions.json',
      expected: round2a.variants.find((x) => x.id === 'T1E_ASYM_CHANEXIT_N45')!
        .full.pooled,
    },
    {
      engineId: 'C2_T3E_TRUE3B_FLOW',
      sourceId: 'T3E_FLOW_HTF_EMA',
      sourceFile: 'round2a-champions.json',
      expected: round2a.variants.find((x) => x.id === 'T3E_FLOW_HTF_EMA')!
        .full.pooled,
    },
    {
      engineId: 'C2s_STRICT',
      sourceId: 'T3E_FLOW_HTF_EMA_STRICT',
      sourceFile: 'round2a-champions.json',
      expected: round2a.variants.find(
        (x) => x.id === 'T3E_FLOW_HTF_EMA_STRICT',
      )!.full.pooled,
    },
    {
      engineId: 'C3_S1_1H_FLOW_VWAP',
      sourceId: 'S1_EMA4H_VWAP',
      sourceFile: 'round2b-specialists.json',
      expected: round2b.strategies.find((x) => x.id === 'S1_EMA4H_VWAP')!
        .pooled5y,
    },
    {
      engineId: 'C4_S3_MTF_NEST',
      sourceId: 'S3_NEST_NO_R5',
      sourceFile: 'round2b-specialists.json',
      expected: round2b.strategies.find((x) => x.id === 'S3_NEST_NO_R5')!
        .pooled5y,
    },
    {
      engineId: 'C5_S2_CHOP_DIV',
      sourceId: 'S2_TREND_SHORT_ONLY_BEAR',
      sourceFile: 'round2b-specialists.json',
      expected: round2b.strategies.find(
        (x) => x.id === 'S2_TREND_SHORT_ONLY_BEAR',
      )!.pooled5y,
    },
  ];

  const rows: FrozenParityRow[] = [];
  for (const mapping of mappings) {
    const trades: TradeRecord[] = [];
    for (const symbol of DEV_SYMBOLS) {
      const bundle = prepared.get(symbol);
      if (!bundle) throw new Error(`Missing dev bundle ${symbol}`);
      trades.push(...(bundle.tradesByVariant.get(mapping.engineId) ?? []));
    }
    const actual = summarizeTrades(trades, 5);
    const row: FrozenParityRow = {
      engineId: mapping.engineId,
      sourceId: mapping.sourceId,
      sourceFile: mapping.sourceFile,
      expectedTrades: mapping.expected.trades,
      actualTrades: actual.trades,
      tradeCountDelta: actual.trades - mapping.expected.trades,
      expectedNetMean8Pct: mapping.expected.netMean8Pct,
      actualNetMean8Pct: actual.netMean8Pct,
      netMean8DeltaPct: actual.netMean8Pct - mapping.expected.netMean8Pct,
      exact:
        actual.trades === mapping.expected.trades &&
        Math.abs(actual.netMean8Pct - mapping.expected.netMean8Pct) < 1e-9,
    };
    rows.push(row);
    if (!row.exact) {
      throw new Error(
        `Frozen parity failed for ${mapping.engineId}: expected ` +
          `${mapping.expected.trades} trades / ${mapping.expected.netMean8Pct}%, ` +
          `actual ${actual.trades} trades / ${actual.netMean8Pct}%`,
      );
    }
  }
  return {
    allPassed: rows.every((row) => row.exact),
    tolerance: 'trade count exact; |netMean8 delta| < 1e-9 percentage points',
    rows,
  };
}

function buildPortfolioLegs(
  portfolioId: PortfolioId,
  symbols: readonly ResearchSymbol[],
): PortfolioLeg[] {
  const legs: PortfolioLeg[] = [];
  for (const symbol of symbols) {
    if (portfolioId === 'PORT_0_B0_SINGLE') {
      legs.push({
        key: `${portfolioId}:${symbol}:B0`,
        symbol,
        variant: 'B0_BENCH_N45',
        strategyId: 'B0_BENCH_N45',
        weight: 1,
        overlay: 'NONE',
      });
      continue;
    }
    if (portfolioId === 'PORT_1_CHAN_4H_DUAL') {
      legs.push(
        {
          key: `${portfolioId}:${symbol}:C1`,
          symbol,
          variant: 'C1_T1E_CHAN_TREND',
          strategyId: 'C1_T1E_CHAN_TREND',
          weight: 0.5,
          overlay: 'NONE',
        },
        {
          key: `${portfolioId}:${symbol}:C2`,
          symbol,
          variant: 'C2_T3E_TRUE3B_FLOW',
          strategyId: 'C2_T3E_TRUE3B_FLOW',
          weight: 0.5,
          overlay: 'NONE',
        },
      );
      continue;
    }
    if (portfolioId === 'PORT_2_CHAN_TRINITY') {
      legs.push(
        {
          key: `${portfolioId}:${symbol}:C1`,
          symbol,
          variant: 'C1_T1E_CHAN_TREND',
          strategyId: 'C1_T1E_CHAN_TREND',
          weight: 0.35,
          overlay: 'NONE',
        },
        {
          key: `${portfolioId}:${symbol}:C2`,
          symbol,
          variant: 'C2_T3E_TRUE3B_FLOW',
          strategyId: 'C2_T3E_TRUE3B_FLOW',
          weight: 0.35,
          overlay: 'NONE',
        },
        {
          key: `${portfolioId}:${symbol}:C3`,
          symbol,
          variant: 'C3_S1_1H_FLOW_VWAP',
          strategyId: 'C3_S1_1H_FLOW_VWAP',
          weight: 0.3,
          overlay: 'NONE',
        },
      );
      continue;
    }
    if (portfolioId === 'PORT_4_EQUAL_4CORE') {
      legs.push(
        {
          key: `${portfolioId}:${symbol}:C1`,
          symbol,
          variant: 'C1_T1E_CHAN_TREND',
          strategyId: 'C1_T1E_CHAN_TREND',
          weight: 0.25,
          overlay: 'NONE',
        },
        {
          key: `${portfolioId}:${symbol}:C2`,
          symbol,
          variant: 'C2_T3E_TRUE3B_FLOW',
          strategyId: 'C2_T3E_TRUE3B_FLOW',
          weight: 0.25,
          overlay: 'NONE',
        },
        {
          key: `${portfolioId}:${symbol}:C3`,
          symbol,
          variant: 'C3_S1_1H_FLOW_VWAP',
          strategyId: 'C3_S1_1H_FLOW_VWAP',
          weight: 0.25,
          overlay: 'NONE',
        },
        {
          key: `${portfolioId}:${symbol}:C4`,
          symbol,
          variant: 'C4_S3_MTF_NEST',
          strategyId: 'C4_S3_MTF_NEST',
          weight: 0.25,
          overlay: 'NONE',
        },
      );
      continue;
    }

    const highBeta =
      symbol === 'SOLUSDT' ||
      symbol === 'DOGEUSDT' ||
      symbol === 'AVAXUSDT';
    const mid =
      symbol === 'ETHUSDT' || symbol === 'XRPUSDT';
    if (highBeta) {
      legs.push(
        {
          key: `${portfolioId}:${symbol}:C1`,
          symbol,
          variant: 'C1_HB_FUND_BAN',
          strategyId: 'C1_T1E_CHAN_TREND',
          weight: 0.35,
          overlay: 'HIGH_BETA_FUND_BAN',
        },
        {
          key: `${portfolioId}:${symbol}:C2`,
          symbol,
          variant: 'C2_HB_DUAL_BEAR_FUND_BAN',
          strategyId: 'C2_T3E_TRUE3B_FLOW',
          weight: 0.35,
          overlay: 'HIGH_BETA_DUAL_BEAR_FUND_BAN',
        },
        {
          key: `${portfolioId}:${symbol}:C3`,
          symbol,
          variant: 'C3_S1_1H_FLOW_VWAP',
          strategyId: 'C3_S1_1H_FLOW_VWAP',
          weight: 0.3,
          overlay: 'NONE',
        },
      );
    } else if (mid) {
      legs.push(
        {
          key: `${portfolioId}:${symbol}:C1`,
          symbol,
          variant: 'C1_T1E_CHAN_TREND',
          strategyId: 'C1_T1E_CHAN_TREND',
          weight: 0.3,
          overlay: 'NONE',
        },
        {
          key: `${portfolioId}:${symbol}:C2`,
          symbol,
          variant: 'C2_T3E_TRUE3B_FLOW',
          strategyId: 'C2_T3E_TRUE3B_FLOW',
          weight: 0.3,
          overlay: 'NONE',
        },
        {
          key: `${portfolioId}:${symbol}:C3`,
          symbol,
          variant: 'C3_S1_1H_FLOW_VWAP',
          strategyId: 'C3_S1_1H_FLOW_VWAP',
          weight: 0.25,
          overlay: 'NONE',
        },
        {
          key: `${portfolioId}:${symbol}:C4`,
          symbol,
          variant: 'C4_S3_MTF_NEST',
          strategyId: 'C4_S3_MTF_NEST',
          weight: 0.15,
          overlay: 'NONE',
        },
      );
    } else {
      legs.push(
        {
          key: `${portfolioId}:${symbol}:C1`,
          symbol,
          variant: 'C1_T1E_CHAN_TREND',
          strategyId: 'C1_T1E_CHAN_TREND',
          weight: 0.35,
          overlay: 'NONE',
        },
        {
          key: `${portfolioId}:${symbol}:C2`,
          symbol,
          variant: 'C2_T3E_TRUE3B_FLOW',
          strategyId: 'C2_T3E_TRUE3B_FLOW',
          weight: 0.3,
          overlay: 'NONE',
        },
        {
          key: `${portfolioId}:${symbol}:C4`,
          symbol,
          variant: 'C4_S3_MTF_NEST',
          strategyId: 'C4_S3_MTF_NEST',
          weight: 0.25,
          overlay: 'NONE',
        },
        {
          key: `${portfolioId}:${symbol}:C5`,
          symbol,
          variant: 'C5_S2_CHOP_DIV',
          strategyId: 'C5_S2_CHOP_DIV',
          weight: 0.1,
          overlay: 'NONE',
        },
      );
    }
  }
  return legs;
}

function latestClosedClose(
  symbol: PreparedSymbol,
  interval: '4h' | '1h',
  asOfSec: number,
): number | null {
  const candles = interval === '4h' ? symbol.candles4h : symbol.candles1h;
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

function markPosition(
  position: SizedPosition,
  prepared: Map<ResearchSymbol, PreparedSymbol>,
  asOfSec: number,
): number {
  if (asOfSec <= position.entryTime) return position.notional;
  const symbol = prepared.get(position.leg.symbol);
  if (!symbol) return position.notional;
  const price =
    latestClosedClose(symbol, position.interval, asOfSec) ??
    position.entryPrice;
  const grossPct =
    (position.trade.side === 'long'
      ? (price / position.entryPrice - 1) * 100
      : ((position.entryPrice - price) / position.entryPrice) * 100) *
    position.scale;
  const elapsed = Math.max(0, asOfSec - position.entryTime);
  const total = Math.max(1, position.exitTime - position.entryTime);
  const progress = Math.min(1, elapsed / total);
  const fundingEstimate = position.trade.fundingPct * position.scale * progress;
  const markNetPct = grossPct - ROUND_TRIP_FEE_PCT * position.scale - fundingEstimate;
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

function equityMetrics(
  daily: readonly EquityPoint[],
  sizingMode: SizingMode,
  tradeCount: number,
  rejectedTradeCount: number,
  rejectionReasons: Record<string, number>,
  finalCash: number,
  maxConcurrentPositions: number,
): PortfolioMetrics {
  const start = daily[0];
  const end = daily.at(-1);
  if (!start || !end) throw new Error('Portfolio produced no equity points');
  const startEquity = start.equity;
  const terminalEquity = end.equity;
  const years = Math.max((end.time - start.time) / YEAR_SECONDS, 1 / 365);
  const totalReturnPct = (terminalEquity / startEquity - 1) * 100;
  const cagrPct =
    startEquity > 0 && terminalEquity > 0
      ? (Math.pow(terminalEquity / startEquity, 1 / years) - 1) * 100
      : -100;

  const returns: number[] = [];
  for (let i = 1; i < daily.length; i++) {
    if (daily[i - 1].equity > 0) {
      returns.push(daily[i].equity / daily[i - 1].equity - 1);
    }
  }
  const m = mean(returns);
  const sd = sampleStd(returns);
  const downside = returns.filter((r) => r < 0);
  const downsideDev =
    downside.length > 0
      ? Math.sqrt(mean(downside.map((r) => r * r)))
      : 0;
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
  const calmar = maxDrawdownPct > 1e-9 ? cagrPct / maxDrawdownPct : cagrPct > 0 ? 99 : 0;

  const monthEnds = new Map<string, EquityPoint>();
  for (const point of daily) {
    const key = iso(point.time).slice(0, 7);
    monthEnds.set(key, point);
  }
  const monthKeys = [...monthEnds.keys()].sort();
  const monthlyReturns: number[] = [];
  let priorEquity = startEquity;
  for (const key of monthKeys) {
    const point = monthEnds.get(key)!;
    if (priorEquity > 0) {
      monthlyReturns.push(point.equity / priorEquity - 1);
    }
    priorEquity = point.equity;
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
    const yearStart = Date.UTC(year, 0, 1) / 1000;
    const yearEnd = Date.UTC(year + 1, 0, 1) / 1000;
    if (end.time < yearStart || start.time >= yearEnd) {
      yearlyReturnsPct[String(year)] = null;
      continue;
    }
    const inYear = daily.filter(
      (p) => p.time >= yearStart && p.time < yearEnd,
    );
    if (inYear.length === 0) {
      yearlyReturnsPct[String(year)] = null;
      continue;
    }
    const before = [...daily]
      .reverse()
      .find((p) => p.time < inYear[0].time);
    const base = before?.equity ?? inYear[0].equity;
    const last = inYear.at(-1)!;
    yearlyReturnsPct[String(year)] =
      base > 0 ? (last.equity / base - 1) * 100 : null;
  }

  return {
    sizingMode,
    startEquity,
    terminalEquity,
    totalReturnPct,
    cagrPct,
    annualVolatilityPct,
    sharpe,
    sortino,
    maxDrawdownPct,
    calmar,
    winMonthRatePct:
      monthlyReturns.length > 0
        ? (profitableMonths / monthlyReturns.length) * 100
        : 0,
    profitableMonths,
    totalMonths: monthlyReturns.length,
    longestLosingMonthStreak,
    yearlyReturnsPct,
    tradeCount,
    rejectedTradeCount,
    rejectionReasons,
    avgGrossExposurePct: mean(exposurePct),
    maxGrossExposurePct: Math.max(...exposurePct),
    maxConcurrentPositions,
    finalCash,
  };
}

function runPortfolio(
  scenario: ScenarioDefinition,
  portfolioId: PortfolioId,
  prepared: Map<ResearchSymbol, PreparedSymbol>,
  sizingMode: SizingMode,
  legsOverride?: PortfolioLeg[],
): PortfolioRun {
  const legs = legsOverride ?? buildPortfolioLegs(portfolioId, scenario.symbols);
  const candidates: Array<{
    leg: PortfolioLeg;
    trade: TradeRecord;
    interval: '4h' | '1h';
    scale: number;
    netPct: number;
  }> = [];

  for (const leg of legs) {
    const symbol = prepared.get(leg.symbol);
    if (!symbol) throw new Error(`Missing prepared symbol ${leg.symbol}`);
    for (const trade of symbol.tradesByVariant.get(leg.variant) ?? []) {
      if (trade.entryTime < scenario.startSec || trade.exitTime > scenario.endSec) {
        continue;
      }
      const interval = trade.interval === '1h' ? '1h' : '4h';
      const scale = trade.positionScale ?? 1;
      candidates.push({
        leg,
        trade,
        interval,
        scale,
        netPct: trade.netPct8 * scale,
      });
    }
  }

  const entriesByTime = new Map<number, typeof candidates>();
  const exitsByTime = new Map<number, typeof candidates>();
  for (const c of candidates) {
    const entries = entriesByTime.get(c.trade.entryTime) ?? [];
    entries.push(c);
    entriesByTime.set(c.trade.entryTime, entries);
    const exits = exitsByTime.get(c.trade.exitTime) ?? [];
    exits.push(c);
    exitsByTime.set(c.trade.exitTime, exits);
  }

  const checkpoints = new Set<number>([
    scenario.startSec,
    ...dailyBoundaries(scenario.startSec, scenario.endSec),
  ]);
  const timeline = [...new Set([
    scenario.startSec,
    scenario.endSec,
    ...checkpoints,
    ...entriesByTime.keys(),
    ...exitsByTime.keys(),
  ])].sort((a, b) => a - b);

  let cash = 100;
  let nextId = 1;
  const open = new Map<number, SizedPosition>();
  const openIdByTradeKey = new Map<string, number>();
  const daily: EquityPoint[] = [];
  const rejectionReasons: Record<string, number> = {};
  let rejected = 0;
  let accepted = 0;
  let maxConcurrent = 0;

  const markEquity = (t: number): number => {
    let marked = 0;
    for (const pos of open.values()) {
      marked += markPosition(pos, prepared, t);
    }
    return cash + marked;
  };

  const tradeKey = (trade: TradeRecord, leg: PortfolioLeg): string =>
    `${leg.key}|${trade.signalTime}|${trade.entryTime}|${trade.exitTime}|${trade.side}`;

  for (const t of timeline) {
    const exits = exitsByTime.get(t) ?? [];
    const closeIfOpen = (candidate: (typeof candidates)[number]): void => {
      const key = tradeKey(candidate.trade, candidate.leg);
      const id = openIdByTradeKey.get(key);
      if (id === undefined) return;
      const pos = open.get(id);
      if (!pos) return;
      cash += pos.notional + pos.notional * (pos.realizedNetPct / 100);
      open.delete(id);
      openIdByTradeKey.delete(key);
    };
    for (const candidate of exits) {
      closeIfOpen(candidate);
    }

    const entries = entriesByTime.get(t) ?? [];
    for (const candidate of entries) {
      const equity = markEquity(t);
      if (!(equity > 0)) continue;
      const currentGross = [...open.values()].reduce((sum, p) => sum + p.notional, 0);
      const grossRoom = Math.max(
        0,
        equity * PORTFOLIO_GROSS_CAP_PCT - currentGross,
      );
      const capNotional =
        equity * MAX_SINGLE_NOTIONAL_PCT * candidate.leg.weight;
      const riskPct = candidate.trade.riskPct / 100;
      let desiredNotional: number;
      if (sizingMode === 'RISK_1p5pct') {
        desiredNotional =
          riskPct > 1e-9
            ? (equity * RISK_PER_TRADE * candidate.leg.weight) / riskPct
            : 0;
      } else {
        desiredNotional = equity * candidate.leg.weight;
      }
      const notional = Math.min(capNotional, desiredNotional, grossRoom);
      const minNotional = SYMBOL_FILTERS_FALLBACK[candidate.leg.symbol].minNotional;
      if (!(notional >= minNotional)) {
        rejected++;
        const reason =
          notional < minNotional
            ? notional <= 1e-9
              ? 'GROSS_CAP_OR_RISK_ZERO'
              : 'BELOW_MIN_NOTIONAL'
            : 'UNKNOWN';
        rejectionReasons[reason] = (rejectionReasons[reason] ?? 0) + 1;
        continue;
      }
      const pos: SizedPosition = {
        id: nextId++,
        leg: candidate.leg,
        trade: candidate.trade,
        notional,
        entryPrice: candidate.trade.entryPrice,
        entryTime: candidate.trade.entryTime,
        exitTime: candidate.trade.exitTime,
        interval: candidate.interval,
        scale: candidate.scale,
        realizedNetPct: candidate.netPct,
      };
      open.set(pos.id, pos);
      openIdByTradeKey.set(tradeKey(candidate.trade, candidate.leg), pos.id);
      cash -= notional;
      accepted++;
      maxConcurrent = Math.max(maxConcurrent, open.size);
    }

    // Same-bar entry-and-exit trades are created after the pre-entry exit pass.
    for (const candidate of exits) {
      if (candidate.trade.entryTime === candidate.trade.exitTime) {
        closeIfOpen(candidate);
      }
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

  if (open.size > 0) {
    throw new Error(
      `Portfolio ${portfolioId}/${sizingMode} left ${open.size} positions open after scenario end`,
    );
  }
  const finalPoint = daily.at(-1);
  if (!finalPoint || Math.abs(finalPoint.equity - cash) > 1e-6) {
    throw new Error(
      `Portfolio ${portfolioId}/${sizingMode} cash reconciliation failed: ` +
        `daily=${finalPoint?.equity ?? NaN}, cash=${cash}`,
    );
  }

  const metrics = equityMetrics(
    daily,
    sizingMode,
    accepted,
    rejected,
    rejectionReasons,
    cash,
    maxConcurrent,
  );
  return { metrics, daily };
}

function buildScenarioDefinitions(): ScenarioDefinition[] {
  const devStart = Date.UTC(2021, 11, 10, 12) / 1000;
  const blindAlignedStart = Date.UTC(2023, 11, 3, 4) / 1000;
  const end = Date.UTC(2026, 10, 30, 16) / 1000;
  return [
    {
      id: 'DEV_5Y_ALL_INTERVALS',
      nameZh: '研发池 3 币 · 5 年全周期',
      symbols: DEV_SYMBOLS,
      startSec: devStart,
      endSec: end,
      comparability: 'FULL_5Y',
      noteZh: 'BTC/ETH/SOL 的 4h 与 1h 特征均覆盖完整 5 年。',
    },
    {
      id: 'BLIND_5Y_DYNAMIC_AVAILABILITY',
      nameZh: '盲测池 4 币 · 5 年 4h + 3 年 1h',
      symbols: BLIND_SYMBOLS,
      startSec: devStart,
      endSec: end,
      comparability: 'DYNAMIC_AVAILABILITY',
      noteZh:
        '4h 引擎覆盖完整 5 年；1h 引擎仅在 2023-12 后存在。该场景保留动态可用性，不能与全 5 年等权组合混淆。',
    },
    {
      id: 'BLIND_3Y_COMPLETE',
      nameZh: '盲测池 4 币 · 3 年全对齐',
      symbols: BLIND_SYMBOLS,
      startSec: blindAlignedStart,
      endSec: end,
      comparability: 'FULL_3Y',
      noteZh: '4h 与 1h 引擎共同覆盖 2023-12 至 2026-11。',
    },
    {
      id: 'ALL7_3Y_COMPLETE_RECENT',
      nameZh: '全 7 币种 · 最近 3 年完整对齐',
      symbols: ALL_SYMBOLS,
      startSec: blindAlignedStart,
      endSec: end,
      comparability: 'FULL_3Y',
      noteZh: '2023-12 至 2026-11，所有 7 币种 4h 与 1h 完整对齐。',
    },
  ];
}

function buildPortfolioScenarios(
  prepared: Map<ResearchSymbol, PreparedSymbol>,
): PortfolioScenarioResult[] {
  const scenarios = buildScenarioDefinitions();
  return scenarios.map((scenario) => ({
    scenario,
    portfolios: PORTFOLIO_DEFS.map((def) => {
      const legs = buildPortfolioLegs(def.id, scenario.symbols);
      const risk = runPortfolio(
        scenario,
        def.id,
        prepared,
        'RISK_1p5pct',
        legs,
      );
      const equal = runPortfolio(
        scenario,
        def.id,
        prepared,
        'EQUAL_WEIGHT_NOTIONAL',
        legs,
      );
      return {
        id: def.id,
        nameZh: def.nameZh,
        legs,
        riskSized: risk.metrics,
        equalNotional: equal.metrics,
      };
    }),
  }));
}

function pearson(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 3) return 0;
  const x = a.slice(0, n);
  const y = b.slice(0, n);
  const mx = mean(x);
  const my = mean(y);
  let cov = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i] - mx;
    const dy = y[i] - my;
    cov += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  return vx > 1e-18 && vy > 1e-18 ? cov / Math.sqrt(vx * vy) : 0;
}

function dailyReturns(points: readonly EquityPoint[]): Map<number, number> {
  const map = new Map<number, number>();
  for (let i = 1; i < points.length; i++) {
    if (points[i - 1].equity > 0) {
      map.set(
        points[i].time,
        points[i].equity / points[i - 1].equity - 1,
      );
    }
  }
  return map;
}

function buildKingCorrelation(
  prepared: Map<ResearchSymbol, PreparedSymbol>,
): CorrelationMatrix {
  const scenario = buildScenarioDefinitions().find(
    (s) => s.id === 'ALL7_3Y_COMPLETE_RECENT',
  )!;
  const series: Map<number, number>[] = [];
  for (const id of KING_IDS) {
    const legs: PortfolioLeg[] = [...ALL_SYMBOLS].map((symbol) => ({
      key: `CORR:${id}:${symbol}`,
      symbol,
      variant: id,
      strategyId: id,
      weight: 1 / ALL_SYMBOLS.length,
      overlay: 'NONE',
    }));
    const run = runPortfolio(
      scenario,
      'PORT_4_EQUAL_4CORE',
      prepared,
      'EQUAL_WEIGHT_NOTIONAL',
      legs,
    );
    series.push(dailyReturns(run.daily));
  }
  const commonTimes = [...series[0].keys()]
    .filter((t) => series.every((s) => s.has(t)))
    .sort((a, b) => a - b);
  const aligned = series.map((s) => commonTimes.map((t) => s.get(t)!));
  const matrix = KING_IDS.map((_, i) =>
    KING_IDS.map((__, j) =>
      i === j ? 1 : pearson(aligned[i], aligned[j]),
    ),
  );
  return {
    period: {
      startSec: scenario.startSec,
      endSec: scenario.endSec,
      startIso: isoDay(scenario.startSec),
      endIso: isoDay(scenario.endSec),
    },
    ids: [...KING_IDS],
    labelsZh: KING_IDS.map(
      (id) => ENGINE_DEFS.find((d) => d.id === id)?.nameZh ?? id,
    ),
    matrix,
    observations: commonTimes.length,
  };
}

async function loadSymbolFilters(): Promise<SymbolFilter[]> {
  const rows: SymbolFilter[] = [];
  try {
    const res = await fetch('https://fapi.binance.com/fapi/v1/exchangeInfo', {
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as {
      symbols: Array<{
        symbol: string;
        status: string;
        filters: Array<{
          filterType: string;
          notional?: string;
          minQty?: string;
          stepSize?: string;
        }>;
      }>;
    };
    for (const symbol of ALL_SYMBOLS) {
      const raw = json.symbols.find((x) => x.symbol === symbol);
      if (!raw) throw new Error(`missing ${symbol}`);
      const minNotionalFilter = raw.filters.find(
        (f) => f.filterType === 'MIN_NOTIONAL',
      );
      const lot = raw.filters.find((f) => f.filterType === 'LOT_SIZE');
      const minNotional = Number(minNotionalFilter?.notional ?? 0);
      const minQty = Number(lot?.minQty ?? 0);
      const stepSize = Number(lot?.stepSize ?? 0);
      if (!(minNotional > 0 && minQty > 0 && stepSize > 0)) {
        throw new Error(`invalid filters for ${symbol}`);
      }
      rows.push({
        symbol,
        minNotional,
        minQty,
        stepSize,
        source: 'binance-fapi-live-2026-12-01',
      });
    }
  } catch {
    for (const symbol of ALL_SYMBOLS) {
      rows.push({ symbol, ...SYMBOL_FILTERS_FALLBACK[symbol] });
    }
  }
  return rows;
}

function buildMicroFeasibility(
  prepared: Map<ResearchSymbol, PreparedSymbol>,
  filters: readonly SymbolFilter[],
): MicroFeasibilityRow[] {
  const scenario = buildScenarioDefinitions().find(
    (s) => s.id === 'ALL7_3Y_COMPLETE_RECENT',
  )!;
  const filterBySymbol = new Map(filters.map((f) => [f.symbol, f]));
  const rows: MicroFeasibilityRow[] = [];
  for (const portfolio of PORTFOLIO_DEFS) {
    const legs = buildPortfolioLegs(portfolio.id, scenario.symbols);
    const details = legs.map((leg) => {
      const symbol = prepared.get(leg.symbol)!;
      const risks = (symbol.tradesByVariant.get(leg.variant) ?? [])
        .filter(
          (t) =>
            t.entryTime >= scenario.startSec &&
            t.exitTime <= scenario.endSec &&
            t.riskPct > 0,
        )
        .map((t) => t.riskPct);
      return {
        leg,
        p90RiskPct: quantile(risks, 0.9),
        filter: filterBySymbol.get(leg.symbol)!,
      };
    });
    const minEquityForAllLegsUsd = Math.max(
      ...details.map((d) => {
        const riskEquity =
          d.p90RiskPct > 1e-9
            ? (d.filter.minNotional * (d.p90RiskPct / 100)) /
              (RISK_PER_TRADE * d.leg.weight)
            : Infinity;
        const capEquity =
          d.filter.minNotional /
          (MAX_SINGLE_NOTIONAL_PCT * d.leg.weight);
        return Math.max(riskEquity, capEquity);
      }),
    );
    for (const accountUsd of [200, 500, 1000]) {
      const detailsForAccount = details.map((d) => {
        const riskBudgetUsd = accountUsd * RISK_PER_TRADE * d.leg.weight;
        const notionalCapUsd =
          accountUsd * MAX_SINGLE_NOTIONAL_PCT * d.leg.weight;
        const p90RiskNotionalUsd =
          d.p90RiskPct > 1e-9
            ? riskBudgetUsd / (d.p90RiskPct / 100)
            : 0;
        const feasibleNotional = Math.min(
          riskBudgetUsd > 0 ? p90RiskNotionalUsd : 0,
          notionalCapUsd,
        );
        const feasible = feasibleNotional >= d.filter.minNotional;
        const bindingConstraint: 'RISK' | 'NOTIONAL' | 'MIN_NOTIONAL_REJECT' =
          !feasible
            ? 'MIN_NOTIONAL_REJECT'
            : p90RiskNotionalUsd <= notionalCapUsd
              ? 'RISK'
              : 'NOTIONAL';
        return {
          key: d.leg.key,
          symbol: d.leg.symbol,
          strategyId: d.leg.strategyId,
          weightPct: d.leg.weight * 100,
          p90RiskPct: d.p90RiskPct,
          riskBudgetUsd,
          notionalCapUsd,
          p90RiskNotionalUsd,
          minNotionalUsd: d.filter.minNotional,
          feasible,
          bindingConstraint,
        };
      });
      rows.push({
        portfolioId: portfolio.id,
        accountUsd,
        feasibleLegs: detailsForAccount.filter((d) => d.feasible).length,
        totalLegs: detailsForAccount.length,
        fullyFeasible: detailsForAccount.every((d) => d.feasible),
        minEquityForAllLegsUsd,
        blockedLegs: detailsForAccount
          .filter((d) => !d.feasible)
          .map((d) => `${d.symbol}:${d.strategyId}`),
        legs: detailsForAccount,
      });
    }
  }
  return rows;
}

function buildRoutingLift(
  scenarios: readonly PortfolioScenarioResult[],
): OutputPayload['routingLift'] {
  const out: OutputPayload['routingLift'] = [];
  for (const scenario of scenarios) {
    const p3 = scenario.portfolios.find(
      (p) => p.id === 'PORT_3_REGIME_ASSET_MATRIX',
    )!;
    const p4 = scenario.portfolios.find(
      (p) => p.id === 'PORT_4_EQUAL_4CORE',
    )!;
    for (const mode of ['RISK_1p5pct', 'EQUAL_WEIGHT_NOTIONAL'] as const) {
      const a =
        mode === 'RISK_1p5pct' ? p3.riskSized : p3.equalNotional;
      const b =
        mode === 'RISK_1p5pct' ? p4.riskSized : p4.equalNotional;
      const terminalLiftPct = (a.terminalEquity / b.terminalEquity - 1) * 100;
      const cagrLiftPctPoint = a.cagrPct - b.cagrPct;
      const sharpeLift = a.sharpe - b.sharpe;
      const ddImprovement = b.maxDrawdownPct - a.maxDrawdownPct;
      const verdict =
        terminalLiftPct > 0 &&
        cagrLiftPctPoint > 0 &&
        sharpeLift > 0 &&
        ddImprovement >= 0
          ? 'POSITIVE_LIFT'
          : terminalLiftPct > 0 && cagrLiftPctPoint > 0
            ? 'PARTIAL_POSITIVE'
            : 'NO_POSITIVE_LIFT';
      out.push({
        scenarioId: scenario.scenario.id,
        sizingMode: mode,
        port3TerminalEquity: a.terminalEquity,
        port4TerminalEquity: b.terminalEquity,
        terminalLiftPct,
        cagrLiftPctPoint,
        sharpeLift,
        maxDrawdownImprovementPctPoint: ddImprovement,
        verdict,
      });
    }
  }
  return out;
}

function fmtNum(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return 'n/a';
  return value.toFixed(digits);
}

function fmtPct(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return 'n/a';
  return `${value >= 0 ? '+' : ''}${value.toFixed(digits)}%`;
}

function fmtPlainPct(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return 'n/a';
  return `${value.toFixed(digits)}%`;
}

function fmtMoney(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return 'n/a';
  return `$${value.toFixed(digits)}`;
}

function compactPerformance(summary: PerformanceSummary | null): string {
  if (!summary) return 'n/a';
  return `${summary.trades} / ${fmtPct(summary.netMean8Pct)} / ${fmtNum(summary.profitFactor8)}`;
}

function buildHardTruthSummary(payload: Omit<OutputPayload, 'hardTruthSummary'>): string[] {
  const lines: string[] = [
    `冻结一致性硬审计：${payload.frozenParityAudit.allPassed ? '7/7 引擎在研发池逐笔复现 Round 2 正式结果，PASS' : 'FAIL'}；不一致时脚本会直接中止。`,
  ];
  const blind = payload.blindSingleEngines;
  const pooledRank = [...blind]
    .filter((r) => r.pooled.trades > 0)
    .sort((a, b) => b.pooled.netMean8Pct - a.pooled.netMean8Pct);
  const best = pooledRank[0];
  const worst = pooledRank.at(-1);
  if (best) {
    lines.push(
      `盲测单体净均值8最强：${best.id} ${fmtPct(best.pooled.netMean8Pct)}，PF8 ${fmtNum(best.pooled.profitFactor8)}，正标 ${best.positiveSymbolCountLabel}。`,
    );
  }
  if (worst) {
    lines.push(
      `盲测单体净均值8最弱：${worst.id} ${fmtPct(worst.pooled.netMean8Pct)}，总净 ${fmtPct(worst.pooled.totalNet8Pct)}；不美化失败。`,
    );
  }
  const c3 = blind.find((r) => r.id === 'C3_S1_1H_FLOW_VWAP');
  if (c3) {
    lines.push(
      `C3 虽然正标 ${c3.positiveSymbolCountLabel}，但池化均值仅 ${fmtPct(c3.pooled.netMean8Pct)}、Ex-Top2 ${fmtPct(c3.pooled.exTop2Net8Pct)}，属于脆弱薄利，不能按“4/4 正标”包装成稳健优势。`,
    );
  }
  const bnb = payload.bnbMeanReversionAudit.ranking[0];
  if (bnb) {
    lines.push(
      `BNBUSDT（1d VR12=${fmtNum(payload.bnbMeanReversionAudit.profileVr12, 3)}）最适配冻结引擎：${bnb.id}，均值 ${fmtPct(bnb.netMean8Pct)}，PF8 ${fmtNum(bnb.profitFactor8)}。`,
    );
  }
  const corr = payload.kingCorrelation;
  let maxOffDiag = -Infinity;
  let pair = '';
  for (let i = 0; i < corr.matrix.length; i++) {
    for (let j = i + 1; j < corr.matrix.length; j++) {
      if (corr.matrix[i][j] > maxOffDiag) {
        maxOffDiag = corr.matrix[i][j];
        pair = `${corr.ids[i]} vs ${corr.ids[j]}`;
      }
    }
  }
  lines.push(
    `四王者最高正相关：${pair} = ${fmtNum(maxOffDiag, 3)}（${corr.observations} 个日收益观测）。`,
  );
  const recent = payload.portfolioScenarios.find(
    (s) => s.scenario.id === 'ALL7_3Y_COMPLETE_RECENT',
  );
  if (recent) {
    const ranked = [...recent.portfolios].sort(
      (a, b) => b.riskSized.cagrPct - a.riskSized.cagrPct,
    );
    lines.push(
      `全 7 币最近 3 年风险定仓 CAGR 第一：${ranked[0].id} ${fmtPct(ranked[0].riskSized.cagrPct)}，Sharpe ${fmtNum(ranked[0].riskSized.sharpe)}，MDD ${fmtNum(ranked[0].riskSized.maxDrawdownPct)}%。`,
    );
    const p3 = recent.portfolios.find((p) => p.id === 'PORT_3_REGIME_ASSET_MATRIX')!;
    const p4 = recent.portfolios.find((p) => p.id === 'PORT_4_EQUAL_4CORE')!;
    const lift = (p3.riskSized.terminalEquity / p4.riskSized.terminalEquity - 1) * 100;
    lines.push(
      `PORT_3 对 PORT_4 的最近 3 年终值 Lift：${fmtPct(lift)}；按币种性格路由只有在终值、CAGR、Sharpe、回撤同时改善时才算真实正 Lift。`,
    );
  }
  const microAll7 = payload.microCapitalFeasibility.rows.filter(
    (r) => r.portfolioId === 'PORT_3_REGIME_ASSET_MATRIX',
  );
  for (const row of microAll7) {
    lines.push(
      `PORT_3 ${row.accountUsd}U：P90 止损下可下单腿 ${row.feasibleLegs}/${row.totalLegs}，全腿可行=${row.fullyFeasible ? '是' : '否'}，最低全腿权益约 ${fmtMoney(row.minEquityForAllLegsUsd)}。`,
    );
  }
  return lines;
}

function renderMarkdown(payload: OutputPayload): string {
  const lines: string[] = [];
  lines.push('# Phase 4：冻结参数跨 4 币种独立盲测 + 全天候多策略真实组合级净值');
  lines.push('');
  lines.push(`- 生成时间：\`${payload.generatedAt}\``);
  lines.push('- 零调参红线：所有策略规则 100% 冻结自 Round 2A / Round 2B 晋级版本；盲测池进入计算后没有参数搜索、阈值修改或规则回改。');
  lines.push('- 执行模型：信号收盘触发，次根开盘成交；同根先止损后止盈；8 bps/边 + 精确资金费；组合按真实时间戳逐笔入场/退出并逐日盯市。');
  lines.push('- 组合风控：风险定仓单笔 1.5%、单腿名义上限 85%权益、组合总名义≤100%权益；并同步给出策略权重等名义口径。');
  lines.push('');
  lines.push('## 硬真相摘要');
  lines.push('');
  for (const item of payload.hardTruthSummary) lines.push(`- ${item}`);
  lines.push('');
  lines.push('## 数据覆盖与完整性');
  lines.push('');
  lines.push('| 标的 | 池 | 4h K线 | 1h K线 | 4h特征 | 1h特征 | Funding | 防未来 |');
  lines.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :---: |');
  for (const row of payload.dataIntegrity.symbolCoverage) {
    lines.push(
      `| ${row.symbol} | ${row.pool} | ${row.candles4h} | ${row.candles1h} | ${row.features4h.count} | ${row.features1h.count} | ${row.fundingSamples} | ${row.features4h.repaintAuditPassed && row.features1h.repaintAuditPassed ? '通过' : '失败'} |`,
    );
  }
  lines.push('');
  lines.push('## 单引擎冻结映射');
  lines.push('');
  lines.push('| ID | 周期 | 冻结来源 | 说明 |');
  lines.push('| :--- | :---: | :--- | :--- |');
  for (const def of payload.engineDefinitions) {
    lines.push(
      `| \`${def.id}\` | ${def.interval} | \`${def.frozenSource}\` | ${def.nameZh} |`,
    );
  }
  lines.push('');
  lines.push('### 冻结一致性硬审计');
  lines.push('');
  lines.push(
    `- 结论：**${payload.frozenParityAudit.allPassed ? '全部通过' : '失败'}**；容差：${payload.frozenParityAudit.tolerance}。`,
  );
  lines.push('');
  lines.push('| Phase4 ID | Round2 来源 | 预期笔数 | 实际笔数 | 净均值8差 | 结果 |');
  lines.push('| :--- | :--- | ---: | ---: | ---: | :---: |');
  for (const row of payload.frozenParityAudit.rows) {
    lines.push(
      `| \`${row.engineId}\` | \`${row.sourceId}\` | ${row.expectedTrades} | ${row.actualTrades} | ${fmtPct(row.netMean8DeltaPct, 12)} | ${row.exact ? 'PASS' : 'FAIL'} |`,
    );
  }
  lines.push('');
  lines.push('## 盲测池 4 币冻结一枪成绩单');
  lines.push('');
  lines.push('| 引擎 | 标的 | 笔数 | 胜率 | 均值5 | 均值8 | 均值12 | 总净8 | PF8 | Sharpe8 | MDD8 | Calmar8 | Ex-Top2 |');
  lines.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const engine of payload.blindSingleEngines) {
    for (const symbol of BLIND_SYMBOLS) {
      const row = engine.bySymbol[symbol];
      const p = row.performance;
      lines.push(
        `| \`${engine.id}\` | ${symbol} | ${p.trades} | ${fmtPlainPct(p.winRatePct)} | ${fmtPct(p.netMean5Pct)} | ${fmtPct(p.netMean8Pct)} | ${fmtPct(p.netMean12Pct)} | ${fmtPct(p.totalNet8Pct)} | ${fmtNum(p.profitFactor8)} | ${fmtNum(p.sharpe8)} | ${fmtPlainPct(p.maxDrawdown8Pct)} | ${fmtNum(p.calmar8)} | ${fmtPct(p.exTop2Net8Pct)} |`,
      );
    }
    lines.push(
      `| **${engine.id} 汇总** | **4币** | **${engine.pooled.trades}** | **${fmtPlainPct(engine.pooled.winRatePct)}** | **${fmtPct(engine.pooled.netMean5Pct)}** | **${fmtPct(engine.pooled.netMean8Pct)}** | **${fmtPct(engine.pooled.netMean12Pct)}** | **${fmtPct(engine.pooled.totalNet8Pct)}** | **${fmtNum(engine.pooled.profitFactor8)}** | **${fmtNum(engine.pooled.sharpe8)}** | **${fmtPlainPct(engine.pooled.maxDrawdown8Pct)}** | **${fmtNum(engine.pooled.calmar8)}** | **${fmtPct(engine.pooled.exTop2Net8Pct)}** |`,
    );
  }
  lines.push('');
  lines.push('### 正期望标的覆盖');
  lines.push('');
  lines.push('| 引擎 | 正标数 | 结论 |');
  lines.push('| :--- | :---: | :--- |');
  for (const engine of payload.blindSingleEngines) {
    lines.push(
      `| \`${engine.id}\` | ${engine.positiveSymbolCountLabel} | ${engine.positiveSymbols >= 3 ? '盲测池多数标的正期望' : engine.positiveSymbols === 2 ? '分化，不能外推为普适' : '少数/单标依赖，脆弱'} |`,
    );
  }
  lines.push('');
  lines.push('## BNBUSDT 均值回归异类审计');
  lines.push('');
  lines.push(`BNBUSDT 1d VR12 = \`${fmtNum(payload.bnbMeanReversionAudit.profileVr12, 3)}\`，低于 1 表示强均值回归/负自相关倾向。`);
  lines.push('');
  lines.push('| 引擎 | 笔数 | 胜率 | 均值8 | 总净8 | PF8 | Sharpe8 | MDD8 | Calmar8 | Ex-Top2 |');
  lines.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of payload.bnbMeanReversionAudit.ranking) {
    lines.push(
      `| \`${row.id}\` | ${row.trades} | ${fmtPlainPct(row.winRatePct)} | ${fmtPct(row.netMean8Pct)} | ${fmtPct(row.totalNet8Pct)} | ${fmtNum(row.profitFactor8)} | ${fmtNum(row.sharpe8)} | ${fmtPlainPct(row.maxDrawdown8Pct)} | ${fmtNum(row.calmar8)} | ${fmtPct(row.exTop2Net8Pct)} |`,
    );
  }
  lines.push('');
  lines.push('## 盲测池分自然年表现（池化）');
  lines.push('');
  lines.push('| 引擎 | 2022 | 2023 | 2024 | 2025 | 2026 |');
  lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |');
  for (const engine of payload.blindSingleEngines) {
    const cells = YEAR_LIST.map((year) => {
      const row = engine.yearlyPooled.find((y) => y.year === year);
      return row?.available && row.summary
        ? `${fmtPct(row.summary.netMean8Pct)} / ${fmtPct(row.summary.totalNet8Pct)} (n=${row.summary.trades})`
        : 'n/a';
    });
    lines.push(`| \`${engine.id}\` | ${cells.join(' | ')} |`);
  }
  lines.push('');
  lines.push('> 1h 引擎从 2023-12 起有数据，因此仅列 2024–2026 完整自然年；2022–2023 标为 n/a，不回填、不插值。');
  lines.push('');
  lines.push('## 四王者日收益 Pearson 相关矩阵');
  lines.push('');
  lines.push(`- 区间：${payload.kingCorrelation.period.startIso} → ${payload.kingCorrelation.period.endIso}`);
  lines.push(`- 观测数：${payload.kingCorrelation.observations}`);
  lines.push('');
  lines.push(`| | ${payload.kingCorrelation.ids.map((id) => `\`${id}\``).join(' | ')} |`);
  lines.push(`| :--- | ${payload.kingCorrelation.ids.map(() => '---:').join(' | ')} |`);
  for (let i = 0; i < payload.kingCorrelation.ids.length; i++) {
    lines.push(
      `| \`${payload.kingCorrelation.ids[i]}\` | ${payload.kingCorrelation.matrix[i].map((x) => fmtNum(x, 3)).join(' | ')} |`,
    );
  }
  lines.push('');
  lines.push('## 五套组合真实账户级表现');
  lines.push('');
  lines.push('### 场景口径');
  lines.push('');
  lines.push('| 场景 | 币种池 | 可比性 | 说明 |');
  lines.push('| :--- | :--- | :--- | :--- |');
  for (const scenario of payload.portfolioScenarios) {
    lines.push(
      `| ${scenario.scenario.id} | ${scenario.scenario.symbols.join(', ')} | ${scenario.scenario.comparability} | ${scenario.scenario.noteZh} |`,
    );
  }
  lines.push('');
  lines.push('> `*2023` 在 3 年完整对齐场景中只覆盖 2023-12，是部分自然月收益；`2026` 为截至 2026-11-30 的年内收益。两者均不应与完整自然年直接横比。');
  lines.push('');
  lines.push('### 风险定仓（1.5%/笔，85%单腿上限，1×总名义上限）');
  lines.push('');
  lines.push('| 场景 | 组合 | 终值 | CAGR | 年化波动 | Sharpe | Sortino | MDD | Calmar | 胜月率 | 最长连亏月 | 2022 | 2023 | 2024 | 2025 | 2026 |');
  lines.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const scenario of payload.portfolioScenarios) {
    for (const portfolio of scenario.portfolios) {
      const p = portfolio.riskSized;
      const years = YEAR_LIST.map((year) => {
        const v = p.yearlyReturnsPct[String(year)];
        return v === null ? 'n/a' : fmtPct(v);
      });
      lines.push(
        `| ${scenario.scenario.id} | \`${portfolio.id}\` | ${fmtMoney(p.terminalEquity)} | ${fmtPct(p.cagrPct)} | ${fmtNum(p.annualVolatilityPct)}% | ${fmtNum(p.sharpe)} | ${fmtNum(p.sortino)} | ${fmtNum(p.maxDrawdownPct)}% | ${fmtNum(p.calmar)} | ${fmtNum(p.winMonthRatePct)}% | ${p.longestLosingMonthStreak} | ${years.join(' | ')} |`,
      );
    }
  }
  lines.push('');
  lines.push('### 等名义 / 策略权重口径（便于与 Phase 2 对照）');
  lines.push('');
  lines.push('| 场景 | 组合 | 终值 | CAGR | 年化波动 | Sharpe | Sortino | MDD | Calmar | 胜月率 | 最长连亏月 | 拒绝笔数 |');
  lines.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const scenario of payload.portfolioScenarios) {
    for (const portfolio of scenario.portfolios) {
      const p = portfolio.equalNotional;
      lines.push(
        `| ${scenario.scenario.id} | \`${portfolio.id}\` | ${fmtMoney(p.terminalEquity)} | ${fmtPct(p.cagrPct)} | ${fmtNum(p.annualVolatilityPct)}% | ${fmtNum(p.sharpe)} | ${fmtNum(p.sortino)} | ${fmtNum(p.maxDrawdownPct)}% | ${fmtNum(p.calmar)} | ${fmtNum(p.winMonthRatePct)}% | ${p.longestLosingMonthStreak} | ${p.rejectedTradeCount} |`,
      );
    }
  }
  lines.push('');
  lines.push('## PORT_3 对 PORT_4 的真实 Lift');
  lines.push('');
  lines.push('| 场景 | 定仓 | PORT_3终值 | PORT_4终值 | 终值Lift | CAGR差 | Sharpe差 | MDD改善 | 裁决 |');
  lines.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |');
  for (const row of payload.routingLift) {
    lines.push(
      `| ${row.scenarioId} | ${row.sizingMode} | ${fmtMoney(row.port3TerminalEquity)} | ${fmtMoney(row.port4TerminalEquity)} | ${fmtPct(row.terminalLiftPct)} | ${fmtPct(row.cagrLiftPctPoint)} | ${fmtNum(row.sharpeLift, 3)} | ${fmtNum(row.maxDrawdownImprovementPctPoint)}% | ${row.verdict} |`,
    );
  }
  lines.push('');
  lines.push('## 微资金可行性（200U / 500U / 1000U）');
  lines.push('');
  lines.push(payload.microCapitalFeasibility.methodZh);
  lines.push('');
  lines.push('| 组合 | 账户 | 可行腿 | 全腿可行 | 最低全腿权益 | 阻塞腿 |');
  lines.push('| :--- | ---: | :---: | :---: | ---: | :--- |');
  for (const row of payload.microCapitalFeasibility.rows) {
    lines.push(
      `| \`${row.portfolioId}\` | ${row.accountUsd}U | ${row.feasibleLegs}/${row.totalLegs} | ${row.fullyFeasible ? '是' : '否'} | ${fmtMoney(row.minEquityForAllLegsUsd)} | ${row.blockedLegs.slice(0, 6).join('；')}${row.blockedLegs.length > 6 ? '；…' : ''} |`,
    );
  }
  lines.push('');
  lines.push('## 科学边界');
  lines.push('');
  lines.push('- `BLIND_5Y_DYNAMIC_AVAILABILITY` 不是等权 5 年组合：4h 腿完整，1h 腿只有最后 3 年。用于观察动态可部署性，不能与 `BLIND_3Y_COMPLETE` 或 `ALL7_3Y_COMPLETE_RECENT` 做同口径排名。');
  lines.push('- 组合净值为逐日盯市近似：交易退出时使用回测引擎精确 netPct8（含 16 bps 往返成本与精确资金费）；持仓中的未实现收益按对应周期最新已收盘价盯市，并按持有进度预估资金费，最终以真实退出记为现金。');
  lines.push('- 1×总名义上限按入场名义价值控制；未模拟永续逐仓强平、滑点冲击、交易所限频、借贷利率与跨保证金风险。微资金表是下单额可行性筛查，不是收益预测。');
  lines.push('- 任何盲测崩盘、负均值、长连亏与路由负 Lift 均原样保留；JSON 含完整明细与拒绝原因。');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

async function main(): Promise<void> {
  const started = Date.now();
  console.log('[Phase4] Loading 14 frozen feature snapshots and generating single-engine trades...');
  const prepared = await loadPreparedSymbols();
  console.log(`[Phase4] Prepared ${prepared.size} symbols in ${((Date.now() - started) / 1000).toFixed(1)}s.`);

  const blindSingleEngines = buildBlindSingleEngines(prepared);
  console.log('[Phase4] Blind single-engine scorecards complete.');
  const frozenParityAudit = await buildFrozenParityAudit(prepared);
  console.log('[Phase4] Round 2 frozen parity audit passed.');

  const bnbEngine = blindSingleEngines.map((engine) => {
    const p = engine.bySymbol.BNBUSDT.performance;
    return {
      id: engine.id,
      trades: p.trades,
      winRatePct: p.winRatePct,
      netMean8Pct: p.netMean8Pct,
      totalNet8Pct: p.totalNet8Pct,
      profitFactor8: p.profitFactor8,
      sharpe8: p.sharpe8,
      maxDrawdown8Pct: p.maxDrawdown8Pct,
      calmar8: p.calmar8,
      exTop2Net8Pct: p.exTop2Net8Pct,
    };
  }).sort((a, b) => b.netMean8Pct - a.netMean8Pct);

  const kingCorrelation = buildKingCorrelation(prepared);
  console.log('[Phase4] Four-king daily correlation matrix complete.');

  const portfolioScenarios = buildPortfolioScenarios(prepared);
  console.log('[Phase4] Portfolio scenarios complete.');

  const filters = await loadSymbolFilters();
  const microRows = buildMicroFeasibility(prepared, filters);
  const routingLift = buildRoutingLift(portfolioScenarios);

  const coverage = ALL_SYMBOLS.map((symbol) => {
    const s = prepared.get(symbol)!;
    return {
      symbol,
      pool: DEV_SYMBOLS.includes(symbol as (typeof DEV_SYMBOLS)[number])
        ? 'DEV' as const
        : 'BLIND' as const,
      candles4h: s.candles4h.length,
      candles1h: s.candles1h.length,
      features4h: s.featureMeta4h,
      features1h: s.featureMeta1h,
      fundingSamples: s.funding.length,
    };
  });

  const payloadBase: Omit<OutputPayload, 'hardTruthSummary'> = {
    schema: 'chan-research-phase4-blindtest-portfolio-v1',
    generatedAt: new Date().toISOString(),
    scope: {
      frozenRulesOnly: true,
      blindPoolTouchedAfterFreeze: true,
      parameterSearchPerformed: false,
      productionCodeModified: false,
      executionModel:
        'closed-bar signal; next-bar open fill; pessimistic stop-before-target; trailing updates next bar',
      costModel: `${FEE_BPS_PER_SIDE} bps/side + exact directional funding settlements`,
      portfolioModel:
        'event-time entries/exits, daily mark-to-market, 1.5% risk sizing or equal strategy-weight notional, 85% single-leg cap, 100% gross cap',
    },
    dataIntegrity: {
      allTargetFeaturesPresent: true,
      symbolCoverage: coverage,
    },
    engineDefinitions: [...ENGINE_DEFS],
    frozenParityAudit,
    blindSingleEngines,
    bnbMeanReversionAudit: {
      symbol: 'BNBUSDT',
      profileVr12: 0.905,
      ranking: bnbEngine,
    },
    kingCorrelation,
    portfolioScenarios,
    routingLift,
    microCapitalFeasibility: {
      filters,
      methodZh:
        '按每个组合腿的 3 年 P90 初始止损距离、策略权重、1.5%/笔风险预算、85%单腿名义上限与 Binance USD-M `MIN_NOTIONAL` 判断；低于最小名义直接不可下单，不向上凑单。',
      rows: microRows,
    },
  };
  const payload: OutputPayload = {
    ...payloadBase,
    hardTruthSummary: buildHardTruthSummary(payloadBase),
  };

  await mkdir(RESEARCH_RESULTS_DIR, { recursive: true });
  await Promise.all([
    writeFile(OUT_JSON, `${JSON.stringify(payload, null, 2)}\n`, 'utf8'),
    writeFile(OUT_MD, renderMarkdown(payload), 'utf8'),
  ]);

  console.log(`[Phase4] Wrote ${OUT_JSON}`);
  console.log(`[Phase4] Wrote ${OUT_MD}`);
  for (const line of payload.hardTruthSummary) console.log(`[TRUTH] ${line}`);
  console.log(`[Phase4] Complete in ${((Date.now() - started) / 1000).toFixed(1)}s.`);
}

await main();
