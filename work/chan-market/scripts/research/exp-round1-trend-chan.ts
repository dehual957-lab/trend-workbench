/**
 * Phase 3 Round 1A: trend and Chan-theory breakout strategy families.
 *
 * Scope is intentionally limited to the development/calibration symbols:
 * BTCUSDT, ETHUSDT, SOLUSDT. The blind-test symbols are never loaded here.
 *
 * Usage:
 *   node --experimental-strip-types \
 *     work/chan-market/scripts/research/exp-round1-trend-chan.ts
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DEV_SYMBOLS,
  RESEARCH_CACHE_DIR,
  RESEARCH_RESULTS_DIR,
  loadKlines,
  summarizeTrades,
  type FundingSample,
  type PerformanceSummary,
  type RichCandle,
  type TradeRecord,
} from './common.ts';
import {
  buildRollingWalkForwardWindows,
  findIndexByTime,
  simulateStrategy,
  type EntrySignal,
  type ExitUpdate,
  type PositionState,
  type StrategyHooks,
  type WalkForwardWindow,
} from './backtest-core.ts';
import type {
  BarChanFeature,
  Direction3,
  FeatureDataset,
} from './feature-types.ts';

type TradeSide = 'long' | 'short';
type StrategyFamily = 'B0' | 'T1' | 'T2' | 'T3' | 'T4';

const CALIBRATION_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'] as const;
const INTERVAL = '4h' as const;
const RESULTS_JSON = join(
  RESEARCH_RESULTS_DIR,
  'round1a-trend-chan.json',
);
const RESULTS_MD = join(
  RESEARCH_RESULTS_DIR,
  'round1a-trend-chan.md',
);
const YEAR_LIST = [2022, 2023, 2024, 2025, 2026] as const;

interface LoadedDataset {
  symbol: string;
  candles: readonly RichCandle[];
  funding: readonly FundingSample[];
  featureDataset: FeatureDataset;
  featureByBar: readonly (BarChanFeature | null)[];
  startIdx: number;
  endIdx: number;
}

type EntryRule =
  | {
      kind: 'donchian';
      lookback: number;
      direction: 'htfEmaDir' | 'htfRobustBias';
      doubleCenterGate: boolean;
      shockCap?: number;
      rejectOpposingStrokeDiv: boolean;
      initialStopAtr: number;
    }
  | {
      kind: 'r1Bias';
      minVolPct252?: number;
      initialStopAtr: number;
    }
  | {
      kind: 'r1OutsideSeg';
      initialStopAtr: number;
    }
  | {
      kind: 'true3b';
      requireVwap: boolean;
      requireFlow: boolean;
      restrictRegime: boolean;
    }
  | {
      kind: 'squeezeBreakout';
      requireFlow: boolean;
      initialStopAtr: number;
    };

type ExitRule =
  | { kind: 'donchianHalf'; lookback: number }
  | {
      kind: 'trail';
      atrMultiple: number;
      centerProtection: boolean;
      shockTrimAtR?: number;
      shockTrimTrailAtr?: number;
    }
  | { kind: 't1c' }
  | { kind: 'asymmetric'; lookback: number; shortTrailAtr: number };

interface VariantSpec {
  id: string;
  family: StrategyFamily;
  nameZh: string;
  descriptionZh: string;
  entry: EntryRule;
  exit: ExitRule;
}

interface SidePerformance {
  trades: number;
  netMean8Pct: number;
  winRatePct: number;
}

interface SymbolPerformance {
  summary: PerformanceSummary;
  long: SidePerformance;
  short: SidePerformance;
}

interface YearlyPerformance {
  year: number;
  summary: PerformanceSummary;
}

interface WindowPerformance {
  windowId: number;
  label: string;
  isStartIso: string;
  isEndIso: string;
  oosStartIso: string;
  oosEndIso: string;
  isSummary: PerformanceSummary;
  oosSummary: PerformanceSummary;
  oosProfitable: boolean;
}

interface VariantResult {
  id: string;
  family: StrategyFamily;
  nameZh: string;
  descriptionZh: string;
  full: {
    pooled: PerformanceSummary;
    positiveSymbols: number;
    positiveSymbolCountLabel: string;
    bySymbol: Record<string, SymbolPerformance>;
    yearly: YearlyPerformance[];
  };
  walkForward: {
    windows: WindowPerformance[];
    oosPooled: PerformanceSummary;
    profitableWindows: number;
    profitableWindowCountLabel: string;
    exTop2Net8Pct: number;
  };
}

interface DatasetMeta {
  symbol: string;
  interval: '4h';
  higherInterval: string;
  candleCount: number;
  featureCount: number;
  fundingSamples: number;
  startTimeIso: string;
  endTimeIso: string;
  repaintAuditPassed: boolean;
  repaintCheckedPoints: number;
}

interface OutputPayload {
  schema: 'chan-research-round1a-trend-chan-v1';
  generatedAt: string;
  scope: {
    calibrationSymbols: string[];
    blindSymbolsTouched: false;
    interval: '4h';
    costModel: string;
    executionModel: string;
  };
  datasets: DatasetMeta[];
  windows: WalkForwardWindow[];
  variants: VariantResult[];
}

const VARIANTS: readonly VariantSpec[] = [
  {
    id: 'B0_N40_HALF_EMA',
    family: 'B0',
    nameZh: 'Donchian N40 半通道退出',
    descriptionZh: '收盘突破前40根极值，htfEmaDir 同向，2.0 ATR 初始止损，跌破前20根反向极值次根开盘退出。',
    entry: {
      kind: 'donchian',
      lookback: 40,
      direction: 'htfEmaDir',
      doubleCenterGate: false,
      rejectOpposingStrokeDiv: false,
      initialStopAtr: 2.0,
    },
    exit: { kind: 'donchianHalf', lookback: 40 },
  },
  {
    id: 'B0_N45_HALF_EMA',
    family: 'B0',
    nameZh: 'Donchian N45 半通道退出',
    descriptionZh: '收盘突破前45根极值，htfEmaDir 同向，2.0 ATR 初始止损，跌破前22根反向极值次根开盘退出。',
    entry: {
      kind: 'donchian',
      lookback: 45,
      direction: 'htfEmaDir',
      doubleCenterGate: false,
      rejectOpposingStrokeDiv: false,
      initialStopAtr: 2.0,
    },
    exit: { kind: 'donchianHalf', lookback: 45 },
  },
  {
    id: 'B0_N55_HALF_EMA',
    family: 'B0',
    nameZh: 'Donchian N55 半通道退出',
    descriptionZh: '收盘突破前55根极值，htfEmaDir 同向，2.0 ATR 初始止损，跌破前27根反向极值次根开盘退出。',
    entry: {
      kind: 'donchian',
      lookback: 55,
      direction: 'htfEmaDir',
      doubleCenterGate: false,
      rejectOpposingStrokeDiv: false,
      initialStopAtr: 2.0,
    },
    exit: { kind: 'donchianHalf', lookback: 55 },
  },
  {
    id: 'B0_N45_ATR3_EMA',
    family: 'B0',
    nameZh: 'Donchian N45 Chandelier 3ATR',
    descriptionZh: '与 B0_N45_HALF_EMA 相同入场，改为最高/最低价回撤 3.0 ATR 的吊灯移动止损。',
    entry: {
      kind: 'donchian',
      lookback: 45,
      direction: 'htfEmaDir',
      doubleCenterGate: false,
      rejectOpposingStrokeDiv: false,
      initialStopAtr: 2.0,
    },
    exit: { kind: 'trail', atrMultiple: 3.0, centerProtection: false },
  },
  {
    id: 'T1a_CHAN_BOX_GATE',
    family: 'T1',
    nameZh: 'T1a 双层中枢外门控',
    descriptionZh: 'B0_N45_HALF_EMA 增加线段中枢外与笔中枢外沿双层门控。',
    entry: {
      kind: 'donchian',
      lookback: 45,
      direction: 'htfEmaDir',
      doubleCenterGate: true,
      rejectOpposingStrokeDiv: false,
      initialStopAtr: 2.0,
    },
    exit: { kind: 'donchianHalf', lookback: 45 },
  },
  {
    id: 'T1b_S3PRO_ENTRY_N35',
    family: 'T1',
    nameZh: 'T1b 缠论高周期方向 N35',
    descriptionZh: '双层中枢门控后将方向源升级为 htfRobustBias，并要求 shockRatio < 2.8 且无反向笔背驰。',
    entry: {
      kind: 'donchian',
      lookback: 35,
      direction: 'htfRobustBias',
      doubleCenterGate: true,
      shockCap: 2.8,
      rejectOpposingStrokeDiv: true,
      initialStopAtr: 2.0,
    },
    exit: { kind: 'donchianHalf', lookback: 35 },
  },
  {
    id: 'T1b_S3PRO_ENTRY_N45',
    family: 'T1',
    nameZh: 'T1b 缠论高周期方向 N45',
    descriptionZh: '双层中枢门控后将方向源升级为 htfRobustBias，并要求 shockRatio < 2.8 且无反向笔背驰。',
    entry: {
      kind: 'donchian',
      lookback: 45,
      direction: 'htfRobustBias',
      doubleCenterGate: true,
      shockCap: 2.8,
      rejectOpposingStrokeDiv: true,
      initialStopAtr: 2.0,
    },
    exit: { kind: 'donchianHalf', lookback: 45 },
  },
  {
    id: 'T1b_S3PRO_ENTRY_N55',
    family: 'T1',
    nameZh: 'T1b 缠论高周期方向 N55',
    descriptionZh: '双层中枢门控后将方向源升级为 htfRobustBias，并要求 shockRatio < 2.8 且无反向笔背驰。',
    entry: {
      kind: 'donchian',
      lookback: 55,
      direction: 'htfRobustBias',
      doubleCenterGate: true,
      shockCap: 2.8,
      rejectOpposingStrokeDiv: true,
      initialStopAtr: 2.0,
    },
    exit: { kind: 'donchianHalf', lookback: 55 },
  },
  {
    id: 'T1c_S3PRO_CHAN_EXIT',
    family: 'T1',
    nameZh: 'T1c 笔中枢垫高与背驰减仓',
    descriptionZh: '沿用 T1b N45 入场；入场后新成形且方向有利的笔中枢抬升保护止损，3R 后遇反向笔背驰减半并收紧至 1.8 ATR 吊灯。',
    entry: {
      kind: 'donchian',
      lookback: 45,
      direction: 'htfRobustBias',
      doubleCenterGate: true,
      shockCap: 2.8,
      rejectOpposingStrokeDiv: true,
      initialStopAtr: 2.0,
    },
    exit: { kind: 't1c' },
  },
  {
    id: 'T1d_S3PRO_ASYM_EXIT',
    family: 'T1',
    nameZh: 'T1d 多空非对称退出',
    descriptionZh: '沿用 T1b N45 入场；多头使用半通道与笔中枢垫高，空头使用 2.8 ATR 吊灯。',
    entry: {
      kind: 'donchian',
      lookback: 45,
      direction: 'htfRobustBias',
      doubleCenterGate: true,
      shockCap: 2.8,
      rejectOpposingStrokeDiv: true,
      initialStopAtr: 2.0,
    },
    exit: { kind: 'asymmetric', lookback: 45, shortTrailAtr: 2.8 },
  },
  {
    id: 'T2a_R1_BIAS_HTF',
    family: 'T2',
    nameZh: 'R1 原看板偏向与高周期共振',
    descriptionZh: 'R1_IMPULSE_TREND 内 biasDir 与 htfRobustBias 同向且不在线段中枢内，无 Donchian 等待；2.2 ATR 初始止损，3.0 ATR 吊灯加笔中枢保护。',
    entry: { kind: 'r1Bias', initialStopAtr: 2.2 },
    exit: {
      kind: 'trail',
      atrMultiple: 3.0,
      centerProtection: true,
      shockTrimAtR: 2.0,
      shockTrimTrailAtr: 1.8,
    },
  },
  {
    id: 'T2b_R1_HIGHVOL',
    family: 'T2',
    nameZh: 'R1 中高波趋势共振',
    descriptionZh: 'T2a 基础上要求 volPct252 >= 60，过滤低波磨盘。',
    entry: { kind: 'r1Bias', minVolPct252: 60, initialStopAtr: 2.2 },
    exit: {
      kind: 'trail',
      atrMultiple: 3.0,
      centerProtection: true,
      shockTrimAtR: 2.0,
      shockTrimTrailAtr: 1.8,
    },
  },
  {
    id: 'T2c_R1_OUTSIDE_SEG',
    family: 'T2',
    nameZh: 'R1 线段中枢外突破',
    descriptionZh: 'outsideSide 与 htfRobustBias 同向且价格位于线段中枢正确外侧；2.2 ATR 初始止损，3.2 ATR 吊灯。',
    entry: { kind: 'r1OutsideSeg', initialStopAtr: 2.2 },
    exit: { kind: 'trail', atrMultiple: 3.2, centerProtection: false },
  },
  {
    id: 'T3a_3B_RAW',
    family: 'T3',
    nameZh: '真三买三卖基础版',
    descriptionZh: '离开笔、首次回试、确认滞后 <= 1、不破中轴且收盘站回中枢外沿；高周期不反向；3.0 ATR 吊灯。',
    entry: {
      kind: 'true3b',
      requireVwap: false,
      requireFlow: false,
      restrictRegime: false,
    },
    exit: { kind: 'trail', atrMultiple: 3.0, centerProtection: false },
  },
  {
    id: 'T3b_3B_VWAP',
    family: 'T3',
    nameZh: '真三买三卖加突破 VWAP',
    descriptionZh: 'T3a 叠加 aboveBreakoutVwap === true。',
    entry: {
      kind: 'true3b',
      requireVwap: true,
      requireFlow: false,
      restrictRegime: false,
    },
    exit: { kind: 'trail', atrMultiple: 3.0, centerProtection: false },
  },
  {
    id: 'T3c_3B_FLOW',
    family: 'T3',
    nameZh: '真三买三卖加主动流',
    descriptionZh: 'T3a 叠加主动流确认：多头 takerBuyShare >= 0.52，空头 <= 0.48。',
    entry: {
      kind: 'true3b',
      requireVwap: false,
      requireFlow: true,
      restrictRegime: false,
    },
    exit: { kind: 'trail', atrMultiple: 3.0, centerProtection: false },
  },
  {
    id: 'T3d_3B_R1R4_ONLY',
    family: 'T3',
    nameZh: '真三买三卖仅 R1/R4',
    descriptionZh: 'T3a 仅在 R1_IMPULSE_TREND 或 R4_STRUCTURAL_PULLBACK 激活。',
    entry: {
      kind: 'true3b',
      requireVwap: false,
      requireFlow: false,
      restrictRegime: true,
    },
    exit: { kind: 'trail', atrMultiple: 3.0, centerProtection: false },
  },
  {
    id: 'T4a_SQUEEZE_CHAN_BO',
    family: 'T4',
    nameZh: '低波中枢压缩突破',
    descriptionZh: '前1-3根出现 R2 或 BBW <= 25；当根脱离笔中枢、volRatio >= 1.3 且顺 htfRobustBias；2.0 ATR 初始止损，3.0 ATR 吊灯。',
    entry: {
      kind: 'squeezeBreakout',
      requireFlow: false,
      initialStopAtr: 2.0,
    },
    exit: { kind: 'trail', atrMultiple: 3.0, centerProtection: false },
  },
  {
    id: 'T4b_SQUEEZE_FLOW',
    family: 'T4',
    nameZh: '低波压缩突破加主动流',
    descriptionZh: 'T4a 叠加主动流确认：多头 takerBuyShare >= 0.53，空头 <= 0.47。',
    entry: {
      kind: 'squeezeBreakout',
      requireFlow: true,
      initialStopAtr: 2.0,
    },
    exit: { kind: 'trail', atrMultiple: 3.0, centerProtection: false },
  },
];

function isTradeSide(direction: Direction3): direction is TradeSide {
  return direction === 'long' || direction === 'short';
}

function oppositeSide(side: TradeSide): TradeSide {
  return side === 'long' ? 'short' : 'long';
}

function featureAt(data: LoadedDataset, barIdx: number): BarChanFeature | null {
  return data.featureByBar[barIdx] ?? null;
}

function atrAt(data: LoadedDataset, barIdx: number): number | null {
  const f = featureAt(data, barIdx);
  return f?.atr14 !== null && f?.atr14 !== undefined && f.atr14 > 0
    ? f.atr14
    : null;
}

function loadFeatures(
  symbol: string,
  cacheDir = RESEARCH_CACHE_DIR,
): Promise<FeatureDataset> {
  const path = join(cacheDir, `features-${symbol}-${INTERVAL}.json`);
  return readFile(path, 'utf8').then((raw) => JSON.parse(raw) as FeatureDataset);
}

async function loadDevelopmentDataset(symbol: string): Promise<LoadedDataset> {
  const klinePath = join(RESEARCH_CACHE_DIR, `${symbol}-${INTERVAL}.json`);
  const fundingPath = join(RESEARCH_CACHE_DIR, `${symbol}-funding.json`);
  const featurePath = join(RESEARCH_CACHE_DIR, `features-${symbol}-${INTERVAL}.json`);
  for (const path of [klinePath, fundingPath, featurePath]) {
    if (!existsSync(path)) {
      throw new Error(`Missing development dataset: ${path}`);
    }
  }

  const [klineDataset, featureDataset, fundingRaw] = await Promise.all([
    loadKlines(symbol, INTERVAL),
    loadFeatures(symbol),
    readFile(fundingPath, 'utf8'),
  ]);
  const fundingDataset = JSON.parse(fundingRaw) as {
    samples: FundingSample[];
  };
  if (
    klineDataset.symbol !== symbol ||
    featureDataset.symbol !== symbol ||
    featureDataset.interval !== INTERVAL ||
    !featureDataset.repaintAuditPassed
  ) {
    throw new Error(`Dataset validation failed for ${symbol}`);
  }

  const featureByBar: (BarChanFeature | null)[] = new Array(
    klineDataset.candles.length,
  ).fill(null);
  for (const f of featureDataset.features) {
    const candle = klineDataset.candles[f.idx];
    if (candle && candle.time === f.time) featureByBar[f.idx] = f;
  }

  const firstFeature =
    featureDataset.features.find((f) => f.idx >= 0) ?? null;
  if (!firstFeature) throw new Error(`No aligned features for ${symbol}`);

  return {
    symbol,
    candles: klineDataset.candles,
    funding: fundingDataset.samples,
    featureDataset,
    featureByBar,
    startIdx: firstFeature.idx,
    endIdx: klineDataset.candles.length,
  };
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
  data: LoadedDataset,
  barIdx: number,
  lookback: number,
): TradeSide | null {
  const priorHigh = priorReverseExtreme(data.candles, barIdx, lookback, 'short');
  const priorLow = priorReverseExtreme(data.candles, barIdx, lookback, 'long');
  const close = data.candles[barIdx]?.close;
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

function passesDoubleCenterGate(f: BarChanFeature, side: TradeSide): boolean {
  if (f.priceVsSegCenter === 'INSIDE') return false;
  if (side === 'long') {
    return f.stkCenterHigh === null || f.close > f.stkCenterHigh;
  }
  return f.stkCenterLow === null || f.close < f.stkCenterLow;
}

function isTrue3bSignal(f: BarChanFeature): TradeSide | null {
  if (!isTradeSide(f.stkLeaveSide)) return null;
  if (!f.isFirstRetestPen) return null;
  if (f.devStrokeConfirmLag === null || f.devStrokeConfirmLag > 1) return null;
  if (f.stkCenterLow === null || f.stkCenterHigh === null) return null;

  const side = f.stkLeaveSide;
  const midAxis = (f.stkCenterLow + f.stkCenterHigh) / 2;
  const worstClose = f.retestWorstClose ?? f.close;
  if (side === 'long' && worstClose < midAxis) return null;
  if (side === 'short' && worstClose > midAxis) return null;

  if (side === 'long' && !(f.close > f.stkCenterHigh)) return null;
  if (side === 'short' && !(f.close < f.stkCenterLow)) return null;
  if (f.htfRobustBias === oppositeSide(side)) return null;
  return side;
}

function hasSqueezeInPriorBars(
  data: LoadedDataset,
  barIdx: number,
  lookbackBars = 3,
): boolean {
  for (let offset = 1; offset <= lookbackBars; offset++) {
    const f = featureAt(data, barIdx - offset);
    if (!f) continue;
    if (
      f.regimeV2 === 'R2_SQUEEZE_COMPRESSION' ||
      (f.bbwPct100 !== null && f.bbwPct100 <= 25)
    ) {
      return true;
    }
  }
  return false;
}

function evaluateEntrySide(
  rule: EntryRule,
  data: LoadedDataset,
  barIdx: number,
): TradeSide | null {
  const f = featureAt(data, barIdx);
  if (!f) return null;

  switch (rule.kind) {
    case 'donchian': {
      const side = donchianBreakoutSide(data, barIdx, rule.lookback);
      if (!side) return null;
      const direction =
        rule.direction === 'htfEmaDir' ? f.htfEmaDir : f.htfRobustBias;
      if (direction !== side) return null;
      if (rule.doubleCenterGate && !passesDoubleCenterGate(f, side)) return null;
      if (
        rule.shockCap !== undefined &&
        (f.shockRatio === null || !(f.shockRatio < rule.shockCap))
      ) {
        return null;
      }
      if (
        rule.rejectOpposingStrokeDiv &&
        f.stkDivSide === oppositeSide(side)
      ) {
        return null;
      }
      return side;
    }
    case 'r1Bias': {
      if (f.regimeV2 !== 'R1_IMPULSE_TREND') return null;
      if (!isTradeSide(f.biasDir) || f.biasDir !== f.htfRobustBias) return null;
      if (f.priceVsSegCenter === 'INSIDE') return null;
      if (
        rule.minVolPct252 !== undefined &&
        (f.volPct252 === null || f.volPct252 < rule.minVolPct252)
      ) {
        return null;
      }
      return f.biasDir;
    }
    case 'r1OutsideSeg': {
      if (f.regimeV2 !== 'R1_IMPULSE_TREND') return null;
      if (!isTradeSide(f.outsideSide)) return null;
      if (f.outsideSide !== f.htfRobustBias) return null;
      const requiredPosition =
        f.outsideSide === 'long' ? 'ABOVE' : 'BELOW';
      if (f.priceVsSegCenter !== requiredPosition) return null;
      return f.outsideSide;
    }
    case 'true3b': {
      const side = isTrue3bSignal(f);
      if (!side) return null;
      if (rule.requireVwap && f.aboveBreakoutVwap !== true) return null;
      if (rule.requireFlow) {
        if (side === 'long' && f.takerBuyShare < 0.52) return null;
        if (side === 'short' && f.takerBuyShare > 0.48) return null;
      }
      if (
        rule.restrictRegime &&
        f.regimeV2 !== 'R1_IMPULSE_TREND' &&
        f.regimeV2 !== 'R4_STRUCTURAL_PULLBACK'
      ) {
        return null;
      }
      return side;
    }
    case 'squeezeBreakout': {
      if (!hasSqueezeInPriorBars(data, barIdx)) return null;
      if (!isTradeSide(f.htfRobustBias)) return null;
      if (f.volRatio === null || f.volRatio < 1.3) return null;
      const side =
        f.priceVsStkCenter === 'ABOVE'
          ? ('long' as const)
          : f.priceVsStkCenter === 'BELOW'
            ? ('short' as const)
            : null;
      if (!side || side !== f.htfRobustBias) return null;
      if (rule.requireFlow) {
        if (side === 'long' && f.takerBuyShare < 0.53) return null;
        if (side === 'short' && f.takerBuyShare > 0.47) return null;
      }
      return side;
    }
  }
}

function atrStopSignal(
  data: LoadedDataset,
  barIdx: number,
  side: TradeSide,
  atrMultiple: number,
): EntrySignal | null {
  const f = featureAt(data, barIdx);
  const atr = atrAt(data, barIdx);
  if (!f || atr === null) return null;
  const stopLoss =
    side === 'long'
      ? f.close - atrMultiple * atr
      : f.close + atrMultiple * atr;
  return {
    side,
    stopLoss,
    regime: f.regimeV2,
    meta: {
      signalRegime: f.regimeV2,
      signalAtr: atr,
    },
  };
}

function true3bStopSignal(
  data: LoadedDataset,
  barIdx: number,
  side: TradeSide,
): EntrySignal | null {
  const f = featureAt(data, barIdx);
  const atr = atrAt(data, barIdx);
  if (
    !f ||
    atr === null ||
    f.stkCenterLow === null ||
    f.stkCenterHigh === null
  ) {
    return null;
  }
  const stopLoss =
    side === 'long'
      ? Math.min(f.close - 1.8 * atr, f.stkCenterHigh - 1.0 * atr)
      : Math.max(f.close + 1.8 * atr, f.stkCenterLow + 1.0 * atr);
  return {
    side,
    stopLoss,
    regime: f.regimeV2,
    meta: {
      signalRegime: f.regimeV2,
      signalAtr: atr,
    },
  };
}

function buildEntrySignal(
  rule: EntryRule,
  data: LoadedDataset,
  barIdx: number,
): EntrySignal | null {
  const side = evaluateEntrySide(rule, data, barIdx);
  if (!side) return null;
  if (rule.kind === 'true3b') return true3bStopSignal(data, barIdx, side);
  return atrStopSignal(data, barIdx, side, rule.initialStopAtr);
}

function trailingStop(
  position: PositionState,
  atr: number,
  atrMultiple: number,
): number {
  return position.side === 'long'
    ? position.highestHigh - atrMultiple * atr
    : position.lowestLow + atrMultiple * atr;
}

function mergeProtectiveStop(
  side: TradeSide,
  stops: readonly (number | null | undefined)[],
): number | null {
  const finite = stops.filter(
    (value): value is number => value !== null && value !== undefined && Number.isFinite(value),
  );
  if (finite.length === 0) return null;
  return side === 'long'
    ? Math.max(...finite)
    : Math.min(...finite);
}

function centerProtectionStop(
  data: LoadedDataset,
  barIdx: number,
  position: PositionState,
  requireNewAfterEntry: boolean,
): number | null {
  const f = featureAt(data, barIdx);
  const atr = atrAt(data, barIdx);
  if (!f || atr === null || f.stkCenterStatus !== 'active') return null;
  if (f.stkCenterLow === null || f.stkCenterHigh === null) return null;
  if (
    requireNewAfterEntry &&
    (f.stkCenterFormedAtGlobal === null ||
      f.stkCenterFormedAtGlobal <= position.entryIdx)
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
  data: LoadedDataset,
  barIdx: number,
  position: PositionState,
  lookback: number,
): boolean {
  const halfLookback = Math.max(1, Math.floor(lookback / 2));
  const reverseExtreme = priorReverseExtreme(
    data.candles,
    barIdx,
    halfLookback,
    position.side,
  );
  if (reverseExtreme === null) return false;
  const close = data.candles[barIdx]?.close;
  if (close === undefined) return false;
  return position.side === 'long'
    ? close < reverseExtreme
    : close > reverseExtreme;
}

function updateForTrail(
  data: LoadedDataset,
  barIdx: number,
  position: PositionState,
  rule: Extract<ExitRule, { kind: 'trail' }>,
): ExitUpdate | null {
  const f = featureAt(data, barIdx);
  const atr = atrAt(data, barIdx);
  if (!f || atr === null) return null;

  let atrMultiple = rule.atrMultiple;
  let partial: ExitUpdate | null = null;
  if (
    rule.shockTrimAtR !== undefined &&
    rule.shockTrimTrailAtr !== undefined &&
    !position.divergenceTrimDone &&
    f.regimeV2 === 'R5_CLIMAX_SHOCK' &&
    position.bestUnrealizedR >= rule.shockTrimAtR
  ) {
    position.divergenceTrimDone = true;
    atrMultiple = rule.shockTrimTrailAtr;
    partial = {
      partialCloseNextOpenFraction: 0.5,
      partialReason: 'climax_shock_trim',
    };
  }

  const chandelier = trailingStop(position, atr, atrMultiple);
  const center = rule.centerProtection
    ? centerProtectionStop(data, barIdx, position, false)
    : null;
  const newStop = mergeProtectiveStop(position.side, [
    position.currentStop,
    chandelier,
    center,
  ]);

  if (!partial && newStop === null) return null;
  return {
    ...(partial ?? {}),
    newStop: newStop ?? undefined,
  };
}

function positionExitUpdate(
  rule: ExitRule,
  data: LoadedDataset,
  barIdx: number,
  position: PositionState,
): ExitUpdate | null {
  const atr = atrAt(data, barIdx);
  if (atr === null) return null;

  switch (rule.kind) {
    case 'donchianHalf':
      return shouldExitDonchianHalf(data, barIdx, position, rule.lookback)
        ? { exitNextOpen: true, exitReason: 'DONCHIAN_HALF' }
        : null;

    case 'trail':
      return updateForTrail(data, barIdx, position, rule);

    case 't1c': {
      const f = featureAt(data, barIdx);
      if (!f) return null;
      const center = centerProtectionStop(data, barIdx, position, true);
      const oppositeDivergence =
        f.stkDivSide === oppositeSide(position.side);
      const triggerTrim =
        !position.divergenceTrimDone &&
        position.bestUnrealizedR >= 3.0 &&
        oppositeDivergence;

      if (triggerTrim) {
        position.divergenceTrimDone = true;
        const chandelier = trailingStop(position, atr, 1.8);
        const newStop = mergeProtectiveStop(position.side, [
          position.currentStop,
          center,
          chandelier,
        ]);
        return {
          partialCloseNextOpenFraction: 0.5,
          partialReason: 'stroke_divergence_3r_trim',
          newStop: newStop ?? undefined,
        };
      }

      if (position.divergenceTrimDone) {
        const chandelier = trailingStop(position, atr, 1.8);
        const newStop = mergeProtectiveStop(position.side, [
          position.currentStop,
          center,
          chandelier,
        ]);
        return { newStop: newStop ?? undefined };
      }

      if (shouldExitDonchianHalf(data, barIdx, position, 45)) {
        return {
          exitNextOpen: true,
          exitReason: 'DONCHIAN_HALF',
          newStop: center ?? undefined,
        };
      }
      return center === null ? null : { newStop: center };
    }

    case 'asymmetric': {
      if (position.side === 'short') {
        const chandelier = trailingStop(position, atr, rule.shortTrailAtr);
        return {
          newStop:
            mergeProtectiveStop(position.side, [
              position.currentStop,
              chandelier,
            ]) ?? undefined,
        };
      }
      const center = centerProtectionStop(data, barIdx, position, false);
      if (
        shouldExitDonchianHalf(data, barIdx, position, rule.lookback)
      ) {
        return {
          exitNextOpen: true,
          exitReason: 'DONCHIAN_HALF',
          newStop: center ?? undefined,
        };
      }
      return center === null ? null : { newStop: center };
    }
  }
}

function createStrategyHooks(
  spec: VariantSpec,
  data: LoadedDataset,
): StrategyHooks {
  return {
    name: spec.id,
    cooldownAfterStopBars: 2,
    onBarFlat: (barIdx) => buildEntrySignal(spec.entry, data, barIdx),
    onBarPosition: (barIdx, position) =>
      positionExitUpdate(spec.exit, data, barIdx, position),
  };
}

function simulateVariant(
  spec: VariantSpec,
  data: LoadedDataset,
  startIdx = data.startIdx,
  endIdx = data.endIdx,
): TradeRecord[] {
  return simulateStrategy({
    symbol: data.symbol,
    interval: INTERVAL,
    candles: data.candles,
    funding: data.funding,
    startIdx,
    endIdx,
    strategy: createStrategyHooks(spec, data),
  });
}

function sidePerformance(
  trades: readonly TradeRecord[],
  side: TradeSide,
): SidePerformance {
  const selected = trades.filter((trade) => trade.side === side);
  const summary = summarizeTrades(selected);
  return {
    trades: summary.trades,
    netMean8Pct: summary.netMean8Pct,
    winRatePct: summary.winRate,
  };
}

function summarizeSymbol(trades: readonly TradeRecord[]): SymbolPerformance {
  return {
    summary: summarizeTrades(trades),
    long: sidePerformance(trades, 'long'),
    short: sidePerformance(trades, 'short'),
  };
}

function summarizeYear(
  trades: readonly TradeRecord[],
  year: number,
): PerformanceSummary {
  const start = Date.UTC(year, 0, 1) / 1000;
  const end = Date.UTC(year + 1, 0, 1) / 1000;
  return summarizeTrades(
    trades.filter(
      (trade) => trade.entryTime >= start && trade.entryTime < end,
    ),
    1.0,
  );
}

function buildVariantResult(
  spec: VariantSpec,
  datasets: readonly LoadedDataset[],
  windows: readonly WalkForwardWindow[],
): { result: VariantResult; oosTrades: TradeRecord[] } {
  const fullTradesBySymbol = new Map<string, TradeRecord[]>();
  for (const dataset of datasets) {
    fullTradesBySymbol.set(
      dataset.symbol,
      simulateVariant(spec, dataset),
    );
  }
  const fullTrades = [...fullTradesBySymbol.values()].flat();
  const bySymbol: Record<string, SymbolPerformance> = {};
  for (const dataset of datasets) {
    bySymbol[dataset.symbol] = summarizeSymbol(
      fullTradesBySymbol.get(dataset.symbol) ?? [],
    );
  }
  const positiveSymbols = Object.values(bySymbol).filter(
    (item) => item.summary.trades > 0 && item.summary.netMean8Pct > 0,
  ).length;

  const windowResults: WindowPerformance[] = [];
  const allOosTrades: TradeRecord[] = [];
  for (const window of windows) {
    const isTrades: TradeRecord[] = [];
    const oosTrades: TradeRecord[] = [];
    for (const dataset of datasets) {
      const isStart = findIndexByTime(
        dataset.candles,
        window.isStartSec,
      );
      const isEnd = findIndexByTime(dataset.candles, window.isEndSec);
      const oosStart = findIndexByTime(
        dataset.candles,
        window.oosStartSec,
      );
      const oosEnd = findIndexByTime(
        dataset.candles,
        window.oosEndSec,
      );
      const safeIsStart = Math.max(isStart, dataset.startIdx);
      const safeIsEnd = Math.min(isEnd, dataset.endIdx);
      const safeOosStart = Math.max(oosStart, dataset.startIdx);
      const safeOosEnd = Math.min(oosEnd, dataset.endIdx);

      if (safeIsEnd > safeIsStart) {
        isTrades.push(
          ...simulateVariant(spec, dataset, safeIsStart, safeIsEnd),
        );
      }
      if (safeOosEnd > safeOosStart) {
        oosTrades.push(
          ...simulateVariant(spec, dataset, safeOosStart, safeOosEnd),
        );
      }
    }
    const oosSummary = summarizeTrades(oosTrades);
    allOosTrades.push(...oosTrades);
    windowResults.push({
      windowId: window.windowId,
      label: window.label,
      isStartIso: new Date(window.isStartSec * 1000).toISOString(),
      isEndIso: new Date(window.isEndSec * 1000).toISOString(),
      oosStartIso: new Date(window.oosStartSec * 1000).toISOString(),
      oosEndIso: new Date(window.oosEndSec * 1000).toISOString(),
      isSummary: summarizeTrades(isTrades),
      oosSummary,
      oosProfitable:
        oosSummary.trades > 0 && oosSummary.totalNet8Pct > 0,
    });
  }

  const oosPooled = summarizeTrades(allOosTrades);

  const result: VariantResult = {
    id: spec.id,
    family: spec.family,
    nameZh: spec.nameZh,
    descriptionZh: spec.descriptionZh,
    full: {
      pooled: summarizeTrades(fullTrades),
      positiveSymbols,
      positiveSymbolCountLabel: `${positiveSymbols}/${datasets.length}`,
      bySymbol,
      yearly: YEAR_LIST.map((year) => ({
        year,
        summary: summarizeYear(fullTrades, year),
      })),
    },
    walkForward: {
      windows: windowResults,
      oosPooled,
      profitableWindows: windowResults.filter(
        (window) => window.oosProfitable,
      ).length,
      profitableWindowCountLabel: `${windowResults.filter((window) => window.oosProfitable).length}/${windowResults.length}`,
      exTop2Net8Pct: oosPooled.exTop2Net8Pct,
    },
  };
  return { result, oosTrades: allOosTrades };
}

function buildDatasetMeta(dataset: LoadedDataset): DatasetMeta {
  const features = dataset.featureDataset.features;
  return {
    symbol: dataset.symbol,
    interval: INTERVAL,
    higherInterval: dataset.featureDataset.higherInterval,
    candleCount: dataset.candles.length,
    featureCount: features.length,
    fundingSamples: dataset.funding.length,
    startTimeIso: new Date(features[0].time * 1000).toISOString(),
    endTimeIso: new Date(features.at(-1)!.time * 1000).toISOString(),
    repaintAuditPassed: dataset.featureDataset.repaintAuditPassed,
    repaintCheckedPoints: dataset.featureDataset.repaintCheckedPoints,
  };
}

function fmtNumber(
  value: number | null | undefined,
  digits = 2,
): string {
  if (
    value === null ||
    value === undefined ||
    !Number.isFinite(value)
  ) {
    return '-';
  }
  return value.toFixed(digits);
}

function fmtPct(
  value: number | null | undefined,
  digits = 2,
): string {
  if (
    value === null ||
    value === undefined ||
    !Number.isFinite(value)
  ) {
    return '-';
  }
  return `${value >= 0 ? '+' : ''}${value.toFixed(digits)}%`;
}

function fmtPlainPct(
  value: number | null | undefined,
  digits = 1,
): string {
  if (
    value === null ||
    value === undefined ||
    !Number.isFinite(value)
  ) {
    return '-';
  }
  return `${value.toFixed(digits)}%`;
}

function summaryCell(summary: PerformanceSummary): string {
  if (summary.trades === 0) return '-';
  return `${summary.trades} / ${fmtPlainPct(summary.winRate, 1)} / ${fmtPct(summary.netMean8Pct)}`;
}

function sideCell(side: SidePerformance): string {
  if (side.trades === 0) return '-';
  return `${side.trades}/${fmtPct(side.netMean8Pct)}`;
}

function buildMarkdown(payload: OutputPayload): string {
  const lines: string[] = [];
  lines.push('# Phase 3 Round 1A：趋势与缠论突破策略家族实证');
  lines.push('');
  lines.push(`- 生成时间：\`${payload.generatedAt}\``);
  lines.push('- 研究范围：`BTCUSDT / ETHUSDT / SOLUSDT` 研发校准池，4h');
  lines.push('- 盲测池：**未读取、未触碰** BNB / DOGE / XRP / AVAX');
  lines.push('- 执行与成本：信号收盘触发，次根开盘成交；8 bps/边（16 bps 往返）+ 精确资金费；止损与止盈同根冲突时止损优先');
  lines.push('- 评估：5年全样本、18m IS / 6m OOS 滚动 7 窗口、2022–2026 自然年、单标的及多空拆分');
  lines.push('');
  lines.push('## 数据边界');
  lines.push('');
  lines.push('| 标的 | 周期 | 高周期 | K线数 | 特征数 | 起始 UTC | 结束 UTC | 防未来审计 |');
  lines.push('| :--- | :--- | :--- | ---: | ---: | :--- | :--- | :--- |');
  for (const dataset of payload.datasets) {
    lines.push(
      `| ${dataset.symbol} | ${dataset.interval} | ${dataset.higherInterval} | ${dataset.candleCount} | ${dataset.featureCount} | ${dataset.startTimeIso.slice(0, 10)} | ${dataset.endTimeIso.slice(0, 10)} | ${dataset.repaintAuditPassed ? '通过' : '未通过'} (${dataset.repaintCheckedPoints}) |`,
    );
  }
  lines.push('');

  lines.push('## 全样本核心指标');
  lines.push('');
  lines.push('| ID | 家族 | 笔数 | 胜率 | 净均值5 | 净均值8 | 净均值12 | 总净收益8 | 均值R8 | PF8 | Sharpe8 | MDD8 | Calmar8 | Ex-Top2 | 正期望标的 | 多头(笔/均值8) | 空头(笔/均值8) |');
  lines.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :--- | :--- |');
  for (const variant of payload.variants) {
    const s = variant.full.pooled;
    lines.push(
      `| \`${variant.id}\` | ${variant.family} | ${s.trades} | ${fmtPlainPct(s.winRate)} | ${fmtPct(s.netMean5Pct)} | ${fmtPct(s.netMean8Pct)} | ${fmtPct(s.netMean12Pct)} | ${fmtPct(s.totalNet8Pct)} | ${fmtNumber(s.meanNetR8)} | ${fmtNumber(s.profitFactor8, 3)} | ${fmtNumber(s.sharpe8)} | ${fmtPlainPct(s.maxDrawdown8Pct)} | ${fmtNumber(s.calmar8)} | ${fmtPct(s.exTop2Net8Pct)} | ${variant.full.positiveSymbolCountLabel} | ${s.longCount}/${fmtPct(s.longNet8Pct)} | ${s.shortCount}/${fmtPct(s.shortNet8Pct)} |`,
    );
  }
  lines.push('');

  lines.push('## 18m IS / 6m OOS 滚动 Walk-Forward');
  lines.push('');
  lines.push('| ID | OOS笔数 | 净均值8 | 净均值12 | PF8 | Sharpe8 | MDD8 | Calmar8 | Ex-Top2 | 盈利窗口 |');
  lines.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |');
  for (const variant of payload.variants) {
    const s = variant.walkForward.oosPooled;
    lines.push(
      `| \`${variant.id}\` | ${s.trades} | ${fmtPct(s.netMean8Pct)} | ${fmtPct(s.netMean12Pct)} | ${fmtNumber(s.profitFactor8, 3)} | ${fmtNumber(s.sharpe8)} | ${fmtPlainPct(s.maxDrawdown8Pct)} | ${fmtNumber(s.calmar8)} | ${fmtPct(variant.walkForward.exTop2Net8Pct)} | ${variant.walkForward.profitableWindowCountLabel} |`,
    );
  }
  lines.push('');

  lines.push('### Walk-Forward 窗口');
  lines.push('');
  lines.push('| 窗口 | IS 区间 | OOS 区间 |');
  lines.push('| :--- | :--- | :--- |');
  for (const window of payload.windows) {
    lines.push(
      `| ${window.label} | ${new Date(window.isStartSec * 1000).toISOString().slice(0, 10)} → ${new Date(window.isEndSec * 1000).toISOString().slice(0, 10)} | ${new Date(window.oosStartSec * 1000).toISOString().slice(0, 10)} → ${new Date(window.oosEndSec * 1000).toISOString().slice(0, 10)} |`,
    );
  }
  lines.push('');

  lines.push('## 自然年净均值 / 总净收益');
  lines.push('');
  lines.push('| ID | 2022 | 2023 | 2024 | 2025 | 2026 |');
  lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |');
  for (const variant of payload.variants) {
    const cells = variant.full.yearly.map((item) => {
      const y = item.summary;
      if (y.trades === 0) return '-';
      return `${fmtPct(y.netMean8Pct)} / ${fmtPct(y.totalNet8Pct)} (n=${y.trades})`;
    });
    lines.push(`| \`${variant.id}\` | ${cells.join(' | ')} |`);
  }
  lines.push('');

  lines.push('## 单标的与多空拆分');
  lines.push('');
  lines.push('| ID | BTCUSDT (n/胜率/均值8；多/空) | ETHUSDT (n/胜率/均值8；多/空) | SOLUSDT (n/胜率/均值8；多/空) |');
  lines.push('| :--- | :--- | :--- | :--- |');
  for (const variant of payload.variants) {
    const cells = CALIBRATION_SYMBOLS.map((symbol) => {
      const item = variant.full.bySymbol[symbol];
      if (!item) return '-';
      return `${summaryCell(item.summary)}；${sideCell(item.long)} / ${sideCell(item.short)}`;
    });
    lines.push(`| \`${variant.id}\` | ${cells.join(' | ')} |`);
  }
  lines.push('');

  lines.push('## 变体定义');
  lines.push('');
  lines.push('| ID | 名称 | 规则 |');
  lines.push('| :--- | :--- | :--- |');
  for (const variant of payload.variants) {
    lines.push(
      `| \`${variant.id}\` | ${variant.nameZh} | ${variant.descriptionZh} |`,
    );
  }
  lines.push('');
  lines.push('> 所有指标均由 `summarizeTrades` 基于逐笔净收益计算；`Ex-Top2` 为剔除净收益最高的两笔后的单笔净均值。Walk-Forward 在 OOS 边界丢弃未平仓仓位，不跨边界拼接持仓。');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function validateCalibrationScope(): void {
  if (
    DEV_SYMBOLS.length !== CALIBRATION_SYMBOLS.length ||
    DEV_SYMBOLS.some(
      (symbol, index) => symbol !== CALIBRATION_SYMBOLS[index],
    )
  ) {
    throw new Error('Development symbol list changed; refusing to run.');
  }
}

async function main(): Promise<void> {
  validateCalibrationScope();
  const datasets = await Promise.all(
    CALIBRATION_SYMBOLS.map((symbol) => loadDevelopmentDataset(symbol)),
  );

  const firstTimeSec = Math.min(
    ...datasets.map((dataset) => dataset.featureDataset.features[0].time),
  );
  const lastTimeSec = Math.max(
    ...datasets.map(
      (dataset) => dataset.featureDataset.features.at(-1)!.time,
    ),
  );
  const windows = buildRollingWalkForwardWindows(firstTimeSec, lastTimeSec);
  if (windows.length !== 7) {
    throw new Error(
      `Expected 7 rolling Walk-Forward windows, got ${windows.length}`,
    );
  }

  const variants: VariantResult[] = [];
  for (const spec of VARIANTS) {
    const { result } = buildVariantResult(spec, datasets, windows);
    const oosTrades = result.walkForward.oosPooled.trades;
    variants.push(result);
    const full = result.full.pooled;
    const oos = result.walkForward.oosPooled;
    console.log(
      `[EVAL] ${spec.id}: full=${full.trades} trades, mean8=${full.netMean8Pct.toFixed(3)}%, OOS=${oosTrades} trades, mean8=${oos.netMean8Pct.toFixed(3)}%, windows=${result.walkForward.profitableWindowCountLabel}`,
    );
  }

  const payload: OutputPayload = {
    schema: 'chan-research-round1a-trend-chan-v1',
    generatedAt: new Date().toISOString(),
    scope: {
      calibrationSymbols: [...CALIBRATION_SYMBOLS],
      blindSymbolsTouched: false,
      interval: INTERVAL,
      costModel:
        '8 bps per side plus exact funding; pessimistic stop-first same-bar handling',
      executionModel:
        'closed-bar signal, next-bar open entry/exit, next-bar-effective stop updates',
    },
    datasets: datasets.map(buildDatasetMeta),
    windows,
    variants,
  };

  await mkdir(RESEARCH_RESULTS_DIR, { recursive: true });
  await Promise.all([
    writeFile(
      RESULTS_JSON,
      `${JSON.stringify(payload, null, 2)}\n`,
      'utf8',
    ),
    writeFile(RESULTS_MD, buildMarkdown(payload), 'utf8'),
  ]);
  console.log(`[DONE] JSON: ${RESULTS_JSON}`);
  console.log(`[DONE] MD: ${RESULTS_MD}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
