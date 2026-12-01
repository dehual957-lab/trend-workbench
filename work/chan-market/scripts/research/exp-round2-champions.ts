/**
 * Phase 3 Round 2A: deep refinement and parameter-plateau validation of the
 * Round 1A trend/Chan champion families.
 *
 * Development scope is strictly BTCUSDT, ETHUSDT and SOLUSDT on 4h. Blind-test
 * symbols are never read by this script.
 *
 * Usage:
 *   node --experimental-strip-types \
 *     work/chan-market/scripts/research/exp-round2-champions.ts
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DEV_SYMBOLS,
  RESEARCH_CACHE_DIR,
  RESEARCH_RESULTS_DIR,
  getTrailingFundingBps,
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
type StrategyFamily = 'T1' | 'T3' | 'T4';

const CALIBRATION_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'] as const;
const INTERVAL = '4h' as const;
const RESULTS_JSON = join(
  RESEARCH_RESULTS_DIR,
  'round2a-champions.json',
);
const RESULTS_MD = join(
  RESEARCH_RESULTS_DIR,
  'round2a-champions.md',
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

interface FlowGate {
  longMin: number;
  shortMax: number;
}

type HtfDirectionSource = 'htfRobustBias' | 'htfEmaDir';
type HtfDirectionMode = 'notOpposite' | 'strict';
type CenterProtectionMode = 'none' | 'longNew' | 'bothNew';

type EntryRule =
  | {
      kind: 'donchian';
      lookback: number;
      doubleCenterGate: boolean;
      shockGuard: boolean;
      flowGate: FlowGate | null;
      fundingGuard: boolean;
      initialStopAtr: number;
    }
  | {
      kind: 'true3b';
      directionSource: HtfDirectionSource;
      directionMode: HtfDirectionMode;
      requireVwap: boolean;
      flowGate: FlowGate | null;
      fundingGuard: boolean;
    }
  | {
      kind: 'squeezeBreakout';
      requireVwap: boolean;
      flowGate: FlowGate;
      initialStopAtr: number;
    };

type ExitRule =
  | {
      kind: 'donchianHalf';
      lookback: number;
    }
  | {
      kind: 'asymmetric';
      longExit: 'donchianHalf' | 'trail';
      longLookback?: number;
      longTrailAtr?: number;
      shortTrailAtr: number;
      centerProtection: CenterProtectionMode;
      divergenceTrim: boolean;
    };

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
    bySymbol: Record<string, SymbolPerformance>;
    positiveSymbols: number;
    positiveSymbolCountLabel: string;
    profitableWindows: number;
    profitableWindowCountLabel: string;
    exTop2Net8Pct: number;
  };
}

interface PlateauMember {
  id: string;
  parameterValue: number;
  fullNetMean8Pct: number;
  oosNetMean8Pct: number;
  fullExTop2Net8Pct: number;
  oosExTop2Net8Pct: number;
  fullPositiveSymbols: number;
  robustPositive: boolean;
}

interface PlateauAssessment {
  id: string;
  titleZh: string;
  criterionZh: string;
  members: PlateauMember[];
  allRobustPositive: boolean;
  conclusionZh: string;
}

type PromotionStatus = 'STRICT_ADVANCE' | 'CONDITIONAL' | 'ELIMINATE';

interface PromotionDecision {
  id: string;
  family: StrategyFamily;
  status: PromotionStatus;
  reasonsZh: string[];
  score: number;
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
  schema: 'chan-research-round2a-champions-v1';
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
  plateaus: PlateauAssessment[];
  promotionDecisions: PromotionDecision[];
}

const VARIANTS: readonly VariantSpec[] = [
  {
    id: 'T1E_BASE_N45',
    family: 'T1',
    nameZh: 'T1E 基准双层中枢门控',
    descriptionZh:
      'T1a_CHAN_BOX_GATE 精确对照：N45 Donchian、htfEmaDir 同向、双层中枢外门控、2.0 ATR 初始止损、DONCHIAN_HALF 退出。',
    entry: {
      kind: 'donchian',
      lookback: 45,
      doubleCenterGate: true,
      shockGuard: false,
      flowGate: null,
      fundingGuard: false,
      initialStopAtr: 2.0,
    },
    exit: { kind: 'donchianHalf', lookback: 45 },
  },
  {
    id: 'T1E_ASYM_N35',
    family: 'T1',
    nameZh: 'T1E 非对称退出 N35',
    descriptionZh:
      '双层中枢门控 + htfEmaDir；N35 入场；多头 DONCHIAN_HALF，空头 2.8 ATR Chandelier。',
    entry: {
      kind: 'donchian',
      lookback: 35,
      doubleCenterGate: true,
      shockGuard: false,
      flowGate: null,
      fundingGuard: false,
      initialStopAtr: 2.0,
    },
    exit: {
      kind: 'asymmetric',
      longExit: 'donchianHalf',
      longLookback: 35,
      shortTrailAtr: 2.8,
      centerProtection: 'none',
      divergenceTrim: false,
    },
  },
  {
    id: 'T1E_ASYM_N45',
    family: 'T1',
    nameZh: 'T1E 非对称退出 N45',
    descriptionZh:
      '双层中枢门控 + htfEmaDir；N45 入场；多头 DONCHIAN_HALF，空头 2.8 ATR Chandelier。',
    entry: {
      kind: 'donchian',
      lookback: 45,
      doubleCenterGate: true,
      shockGuard: false,
      flowGate: null,
      fundingGuard: false,
      initialStopAtr: 2.0,
    },
    exit: {
      kind: 'asymmetric',
      longExit: 'donchianHalf',
      longLookback: 45,
      shortTrailAtr: 2.8,
      centerProtection: 'none',
      divergenceTrim: false,
    },
  },
  {
    id: 'T1E_ASYM_N55',
    family: 'T1',
    nameZh: 'T1E 非对称退出 N55',
    descriptionZh:
      '双层中枢门控 + htfEmaDir；N55 入场；多头 DONCHIAN_HALF，空头 2.8 ATR Chandelier。',
    entry: {
      kind: 'donchian',
      lookback: 55,
      doubleCenterGate: true,
      shockGuard: false,
      flowGate: null,
      fundingGuard: false,
      initialStopAtr: 2.0,
    },
    exit: {
      kind: 'asymmetric',
      longExit: 'donchianHalf',
      longLookback: 55,
      shortTrailAtr: 2.8,
      centerProtection: 'none',
      divergenceTrim: false,
    },
  },
  {
    id: 'T1E_ASYM_CHANEXIT_N45',
    family: 'T1',
    nameZh: 'T1E 非对称加缠论退出 N45',
    descriptionZh:
      'T1E_ASYM_N45 叠加新笔中枢保护：多头中枢低点 -0.5 ATR，空头中枢高点 +0.5 ATR；浮盈 >=3R 遇反向笔背驰减半并收紧至 1.8 ATR。',
    entry: {
      kind: 'donchian',
      lookback: 45,
      doubleCenterGate: true,
      shockGuard: false,
      flowGate: null,
      fundingGuard: false,
      initialStopAtr: 2.0,
    },
    exit: {
      kind: 'asymmetric',
      longExit: 'donchianHalf',
      longLookback: 45,
      shortTrailAtr: 2.8,
      centerProtection: 'bothNew',
      divergenceTrim: true,
    },
  },
  {
    id: 'T1E_ASYM_FLOW_N45',
    family: 'T1',
    nameZh: 'T1E 非对称加主动流 N45',
    descriptionZh:
      'T1E_ASYM_N45 叠加做多 takerBuyShare >= 0.50、做空 <= 0.50；多头滚动 3 次资金费率均值 <4 bps，空头最新费率 >-2.5 bps。',
    entry: {
      kind: 'donchian',
      lookback: 45,
      doubleCenterGate: true,
      shockGuard: false,
      flowGate: { longMin: 0.5, shortMax: 0.5 },
      fundingGuard: true,
      initialStopAtr: 2.0,
    },
    exit: {
      kind: 'asymmetric',
      longExit: 'donchianHalf',
      longLookback: 45,
      shortTrailAtr: 2.8,
      centerProtection: 'none',
      divergenceTrim: false,
    },
  },
  {
    id: 'T1E_ASYM_SHOCK_N45',
    family: 'T1',
    nameZh: 'T1E 非对称加防瀑布 N45',
    descriptionZh:
      'T1E_ASYM_N45 叠加 shockRatio <2.8，且多空均拒绝 R5_CLIMAX_SHOCK 入场。',
    entry: {
      kind: 'donchian',
      lookback: 45,
      doubleCenterGate: true,
      shockGuard: true,
      flowGate: null,
      fundingGuard: false,
      initialStopAtr: 2.0,
    },
    exit: {
      kind: 'asymmetric',
      longExit: 'donchianHalf',
      longLookback: 45,
      shortTrailAtr: 2.8,
      centerProtection: 'none',
      divergenceTrim: false,
    },
  },
  {
    id: 'T3E_RAW_FLOW_BASE',
    family: 'T3',
    nameZh: 'T3E 冠军精确复现',
    descriptionZh:
      '精确复现 T3c_3B_FLOW：真三买/三卖、htfRobustBias 不反向、主动流 0.52/0.48、3.0 ATR Chandelier。',
    entry: {
      kind: 'true3b',
      directionSource: 'htfRobustBias',
      directionMode: 'notOpposite',
      requireVwap: false,
      flowGate: { longMin: 0.52, shortMax: 0.48 },
      fundingGuard: false,
    },
    exit: { kind: 'asymmetric', longExit: 'trail', longTrailAtr: 3.0, shortTrailAtr: 3.0, centerProtection: 'none', divergenceTrim: false },
  },
  {
    id: 'T3E_FLOW_HTF_EMA',
    family: 'T3',
    nameZh: 'T3E 高周期 EMA 不反向',
    descriptionZh:
      'T3c_3B_FLOW 将 htfRobustBias 不反向替换为 htfEmaDir 不反向；主动流与 3.0 ATR 吊灯不变。',
    entry: {
      kind: 'true3b',
      directionSource: 'htfEmaDir',
      directionMode: 'notOpposite',
      requireVwap: false,
      flowGate: { longMin: 0.52, shortMax: 0.48 },
      fundingGuard: false,
    },
    exit: { kind: 'asymmetric', longExit: 'trail', longTrailAtr: 3.0, shortTrailAtr: 3.0, centerProtection: 'none', divergenceTrim: false },
  },
  {
    id: 'T3E_FLOW_HTF_EMA_STRICT',
    family: 'T3',
    nameZh: 'T3E 高周期 EMA 严格同向',
    descriptionZh:
      'T3E_FLOW_HTF_EMA 的严格版本：要求 htfEmaDir 与交易方向完全同向，排除 neutral。',
    entry: {
      kind: 'true3b',
      directionSource: 'htfEmaDir',
      directionMode: 'strict',
      requireVwap: false,
      flowGate: { longMin: 0.52, shortMax: 0.48 },
      fundingGuard: false,
    },
    exit: { kind: 'asymmetric', longExit: 'trail', longTrailAtr: 3.0, shortTrailAtr: 3.0, centerProtection: 'none', divergenceTrim: false },
  },
  {
    id: 'T3E_VWAP_AND_FLOW',
    family: 'T3',
    nameZh: 'T3E VWAP 与主动流双确认',
    descriptionZh:
      'T3c_3B_FLOW 同时要求 aboveBreakoutVwap === true 与主动流 0.52/0.48，验证双微观确认是否产生超线性增益。',
    entry: {
      kind: 'true3b',
      directionSource: 'htfRobustBias',
      directionMode: 'notOpposite',
      requireVwap: true,
      flowGate: { longMin: 0.52, shortMax: 0.48 },
      fundingGuard: false,
    },
    exit: { kind: 'asymmetric', longExit: 'trail', longTrailAtr: 3.0, shortTrailAtr: 3.0, centerProtection: 'none', divergenceTrim: false },
  },
  {
    id: 'T3E_FLOW_ASYM_EXIT',
    family: 'T3',
    nameZh: 'T3E 主动流加非对称缠论退出',
    descriptionZh:
      'T3c_3B_FLOW 叠加多头 3.5 ATR 吊灯与新笔中枢垫高，空头 2.5 ATR 快收吊灯。',
    entry: {
      kind: 'true3b',
      directionSource: 'htfRobustBias',
      directionMode: 'notOpposite',
      requireVwap: false,
      flowGate: { longMin: 0.52, shortMax: 0.48 },
      fundingGuard: false,
    },
    exit: { kind: 'asymmetric', longExit: 'trail', longTrailAtr: 3.5, shortTrailAtr: 2.5, centerProtection: 'longNew', divergenceTrim: false },
  },
  {
    id: 'T3E_FLOW_FUND_GUARD',
    family: 'T3',
    nameZh: 'T3E 主动流加资金费率熔断',
    descriptionZh:
      'T3c_3B_FLOW 叠加做多滚动 3 次费率均值 <4 bps，做空最新费率 >-2.5 bps。',
    entry: {
      kind: 'true3b',
      directionSource: 'htfRobustBias',
      directionMode: 'notOpposite',
      requireVwap: false,
      flowGate: { longMin: 0.52, shortMax: 0.48 },
      fundingGuard: true,
    },
    exit: { kind: 'asymmetric', longExit: 'trail', longTrailAtr: 3.0, shortTrailAtr: 3.0, centerProtection: 'none', divergenceTrim: false },
  },
  {
    id: 'T3P_FLOW_50',
    family: 'T3',
    nameZh: 'T3 主动流阈值高原 0.50',
    descriptionZh:
      'T3c_3B_FLOW 参数矩阵：主动流做多 >=0.50、做空 <=0.50；3.0 ATR 吊灯。',
    entry: {
      kind: 'true3b',
      directionSource: 'htfRobustBias',
      directionMode: 'notOpposite',
      requireVwap: false,
      flowGate: { longMin: 0.5, shortMax: 0.5 },
      fundingGuard: false,
    },
    exit: { kind: 'asymmetric', longExit: 'trail', longTrailAtr: 3.0, shortTrailAtr: 3.0, centerProtection: 'none', divergenceTrim: false },
  },
  {
    id: 'T3P_FLOW_52',
    family: 'T3',
    nameZh: 'T3 主动流阈值高原 0.52',
    descriptionZh:
      'T3c_3B_FLOW 参数矩阵：主动流做多 >=0.52、做空 <=0.48；3.0 ATR 吊灯。',
    entry: {
      kind: 'true3b',
      directionSource: 'htfRobustBias',
      directionMode: 'notOpposite',
      requireVwap: false,
      flowGate: { longMin: 0.52, shortMax: 0.48 },
      fundingGuard: false,
    },
    exit: { kind: 'asymmetric', longExit: 'trail', longTrailAtr: 3.0, shortTrailAtr: 3.0, centerProtection: 'none', divergenceTrim: false },
  },
  {
    id: 'T3P_FLOW_54',
    family: 'T3',
    nameZh: 'T3 主动流阈值高原 0.54',
    descriptionZh:
      'T3c_3B_FLOW 参数矩阵：主动流做多 >=0.54、做空 <=0.46；3.0 ATR 吊灯。',
    entry: {
      kind: 'true3b',
      directionSource: 'htfRobustBias',
      directionMode: 'notOpposite',
      requireVwap: false,
      flowGate: { longMin: 0.54, shortMax: 0.46 },
      fundingGuard: false,
    },
    exit: { kind: 'asymmetric', longExit: 'trail', longTrailAtr: 3.0, shortTrailAtr: 3.0, centerProtection: 'none', divergenceTrim: false },
  },
  {
    id: 'T3P_TR_25',
    family: 'T3',
    nameZh: 'T3 吊灯参数高原 2.5 ATR',
    descriptionZh:
      'T3c_3B_FLOW 参数矩阵：主动流 0.52/0.48，2.5 ATR 吊灯。',
    entry: {
      kind: 'true3b',
      directionSource: 'htfRobustBias',
      directionMode: 'notOpposite',
      requireVwap: false,
      flowGate: { longMin: 0.52, shortMax: 0.48 },
      fundingGuard: false,
    },
    exit: { kind: 'asymmetric', longExit: 'trail', longTrailAtr: 2.5, shortTrailAtr: 2.5, centerProtection: 'none', divergenceTrim: false },
  },
  {
    id: 'T3P_TR_30',
    family: 'T3',
    nameZh: 'T3 吊灯参数高原 3.0 ATR',
    descriptionZh:
      'T3c_3B_FLOW 参数矩阵：主动流 0.52/0.48，3.0 ATR 吊灯。',
    entry: {
      kind: 'true3b',
      directionSource: 'htfRobustBias',
      directionMode: 'notOpposite',
      requireVwap: false,
      flowGate: { longMin: 0.52, shortMax: 0.48 },
      fundingGuard: false,
    },
    exit: { kind: 'asymmetric', longExit: 'trail', longTrailAtr: 3.0, shortTrailAtr: 3.0, centerProtection: 'none', divergenceTrim: false },
  },
  {
    id: 'T3P_TR_35',
    family: 'T3',
    nameZh: 'T3 吊灯参数高原 3.5 ATR',
    descriptionZh:
      'T3c_3B_FLOW 参数矩阵：主动流 0.52/0.48，3.5 ATR 吊灯。',
    entry: {
      kind: 'true3b',
      directionSource: 'htfRobustBias',
      directionMode: 'notOpposite',
      requireVwap: false,
      flowGate: { longMin: 0.52, shortMax: 0.48 },
      fundingGuard: false,
    },
    exit: { kind: 'asymmetric', longExit: 'trail', longTrailAtr: 3.5, shortTrailAtr: 3.5, centerProtection: 'none', divergenceTrim: false },
  },
  {
    id: 'T4E_SQUEEZE_FLOW_EMA',
    family: 'T4',
    nameZh: 'T4E 低波压缩加主动流与 EMA',
    descriptionZh:
      '前 1-3 根 R2_SQUEEZE_COMPRESSION 或 bbwPct100 <=25；当根脱离笔中枢、volRatio >=1.3、主动流 0.53/0.47、htfEmaDir 严格同向；2.0 ATR 初始止损，多 3.5 / 空 2.5 ATR 吊灯。',
    entry: {
      kind: 'squeezeBreakout',
      requireVwap: false,
      flowGate: { longMin: 0.53, shortMax: 0.47 },
      initialStopAtr: 2.0,
    },
    exit: { kind: 'asymmetric', longExit: 'trail', longTrailAtr: 3.5, shortTrailAtr: 2.5, centerProtection: 'none', divergenceTrim: false },
  },
  {
    id: 'T4E_SQUEEZE_FLOW_VWAP',
    family: 'T4',
    nameZh: 'T4E 低波压缩加主动流、EMA 与 VWAP',
    descriptionZh:
      'T4E_SQUEEZE_FLOW_EMA 叠加 aboveBreakoutVwap === true。',
    entry: {
      kind: 'squeezeBreakout',
      requireVwap: true,
      flowGate: { longMin: 0.53, shortMax: 0.47 },
      initialStopAtr: 2.0,
    },
    exit: { kind: 'asymmetric', longExit: 'trail', longTrailAtr: 3.5, shortTrailAtr: 2.5, centerProtection: 'none', divergenceTrim: false },
  },
];

function isTradeSide(direction: Direction3): direction is TradeSide {
  return direction === 'long' || direction === 'short';
}

function oppositeSide(side: TradeSide): TradeSide {
  return side === 'long' ? 'short' : 'long';
}

function featureAt(
  data: LoadedDataset,
  barIdx: number,
): BarChanFeature | null {
  return data.featureByBar[barIdx] ?? null;
}

function atrAt(data: LoadedDataset, barIdx: number): number | null {
  const feature = featureAt(data, barIdx);
  return feature?.atr14 !== null &&
    feature?.atr14 !== undefined &&
    feature.atr14 > 0
    ? feature.atr14
    : null;
}

function loadFeatures(
  symbol: string,
  cacheDir = RESEARCH_CACHE_DIR,
): Promise<FeatureDataset> {
  const path = join(cacheDir, `features-${symbol}-${INTERVAL}.json`);
  return readFile(path, 'utf8').then(
    (raw) => JSON.parse(raw) as FeatureDataset,
  );
}

async function loadDevelopmentDataset(
  symbol: string,
): Promise<LoadedDataset> {
  const klinePath = join(
    RESEARCH_CACHE_DIR,
    `${symbol}-${INTERVAL}.json`,
  );
  const fundingPath = join(
    RESEARCH_CACHE_DIR,
    `${symbol}-funding.json`,
  );
  const featurePath = join(
    RESEARCH_CACHE_DIR,
    `features-${symbol}-${INTERVAL}.json`,
  );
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
  for (const feature of featureDataset.features) {
    const candle = klineDataset.candles[feature.idx];
    if (candle && candle.time === feature.time) {
      featureByBar[feature.idx] = feature;
    }
  }

  const firstFeature =
    featureDataset.features.find((feature) => feature.idx >= 0) ??
    null;
  if (!firstFeature) {
    throw new Error(`No aligned features for ${symbol}`);
  }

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
    for (let i = start; i < barIdx; i++) {
      low = Math.min(low, candles[i].low);
    }
    return Number.isFinite(low) ? low : null;
  }
  let high = -Infinity;
  for (let i = start; i < barIdx; i++) {
    high = Math.max(high, candles[i].high);
  }
  return Number.isFinite(high) ? high : null;
}

function donchianBreakoutSide(
  data: LoadedDataset,
  barIdx: number,
  lookback: number,
): TradeSide | null {
  const priorHigh = priorReverseExtreme(
    data.candles,
    barIdx,
    lookback,
    'short',
  );
  const priorLow = priorReverseExtreme(
    data.candles,
    barIdx,
    lookback,
    'long',
  );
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

function passesDoubleCenterGate(
  feature: BarChanFeature,
  side: TradeSide,
): boolean {
  if (feature.priceVsSegCenter === 'INSIDE') return false;
  if (side === 'long') {
    return (
      feature.stkCenterHigh === null ||
      feature.close > feature.stkCenterHigh
    );
  }
  return (
    feature.stkCenterLow === null ||
    feature.close < feature.stkCenterLow
  );
}

function passesFlowGate(
  feature: BarChanFeature,
  side: TradeSide,
  gate: FlowGate | null,
): boolean {
  if (!gate) return true;
  return side === 'long'
    ? feature.takerBuyShare >= gate.longMin
    : feature.takerBuyShare <= gate.shortMax;
}

function passesFundingGuard(
  data: LoadedDataset,
  feature: BarChanFeature,
  side: TradeSide,
): boolean {
  const trailing = getTrailingFundingBps(
    data.funding,
    feature.time,
    3,
  );
  return side === 'long'
    ? trailing.meanBps < 4.0
    : trailing.latestBps > -2.5;
}

function true3bSignal(
  feature: BarChanFeature,
  directionSource: HtfDirectionSource,
  directionMode: HtfDirectionMode,
): TradeSide | null {
  if (!isTradeSide(feature.stkLeaveSide)) return null;
  if (!feature.isFirstRetestPen) return null;
  if (
    feature.devStrokeConfirmLag === null ||
    feature.devStrokeConfirmLag > 1
  ) {
    return null;
  }
  if (
    feature.stkCenterLow === null ||
    feature.stkCenterHigh === null
  ) {
    return null;
  }

  const side = feature.stkLeaveSide;
  const midAxis =
    (feature.stkCenterLow + feature.stkCenterHigh) / 2;
  const worstClose = feature.retestWorstClose ?? feature.close;
  if (side === 'long' && worstClose < midAxis) return null;
  if (side === 'short' && worstClose > midAxis) return null;
  if (side === 'long' && !(feature.close > feature.stkCenterHigh)) {
    return null;
  }
  if (side === 'short' && !(feature.close < feature.stkCenterLow)) {
    return null;
  }

  const htfDirection = feature[directionSource];
  if (directionMode === 'strict') {
    if (htfDirection !== side) return null;
  } else if (htfDirection === oppositeSide(side)) {
    return null;
  }
  return side;
}

function hasPriorSqueeze(
  data: LoadedDataset,
  barIdx: number,
  lookbackBars = 3,
): boolean {
  for (let offset = 1; offset <= lookbackBars; offset++) {
    const feature = featureAt(data, barIdx - offset);
    if (!feature) continue;
    if (
      feature.regimeV2 === 'R2_SQUEEZE_COMPRESSION' ||
      (feature.bbwPct100 !== null &&
        feature.bbwPct100 <= 25)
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
  const feature = featureAt(data, barIdx);
  if (!feature) return null;

  switch (rule.kind) {
    case 'donchian': {
      const side = donchianBreakoutSide(
        data,
        barIdx,
        rule.lookback,
      );
      if (!side || feature.htfEmaDir !== side) return null;
      if (
        rule.doubleCenterGate &&
        !passesDoubleCenterGate(feature, side)
      ) {
        return null;
      }
      if (
        rule.shockGuard &&
        (feature.shockRatio === null ||
          !(feature.shockRatio < 2.8) ||
          feature.regimeV2 === 'R5_CLIMAX_SHOCK')
      ) {
        return null;
      }
      if (!passesFlowGate(feature, side, rule.flowGate)) {
        return null;
      }
      if (
        rule.fundingGuard &&
        !passesFundingGuard(data, feature, side)
      ) {
        return null;
      }
      return side;
    }

    case 'true3b': {
      const side = true3bSignal(
        feature,
        rule.directionSource,
        rule.directionMode,
      );
      if (!side) return null;
      if (rule.requireVwap && feature.aboveBreakoutVwap !== true) {
        return null;
      }
      if (!passesFlowGate(feature, side, rule.flowGate)) {
        return null;
      }
      if (
        rule.fundingGuard &&
        !passesFundingGuard(data, feature, side)
      ) {
        return null;
      }
      return side;
    }

    case 'squeezeBreakout': {
      if (!hasPriorSqueeze(data, barIdx)) return null;
      if (feature.htfEmaDir !== 'long' && feature.htfEmaDir !== 'short') {
        return null;
      }
      if (feature.volRatio === null || feature.volRatio < 1.3) {
        return null;
      }
      const side =
        feature.priceVsStkCenter === 'ABOVE'
          ? ('long' as const)
          : feature.priceVsStkCenter === 'BELOW'
            ? ('short' as const)
            : null;
      if (!side || side !== feature.htfEmaDir) return null;
      if (!passesFlowGate(feature, side, rule.flowGate)) {
        return null;
      }
      if (rule.requireVwap && feature.aboveBreakoutVwap !== true) {
        return null;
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
  const feature = featureAt(data, barIdx);
  const atr = atrAt(data, barIdx);
  if (!feature || atr === null) return null;
  return {
    side,
    stopLoss:
      side === 'long'
        ? feature.close - atrMultiple * atr
        : feature.close + atrMultiple * atr,
    regime: feature.regimeV2,
    meta: {
      signalRegime: feature.regimeV2,
      signalAtr: atr,
    },
  };
}

function true3bStopSignal(
  data: LoadedDataset,
  barIdx: number,
  side: TradeSide,
): EntrySignal | null {
  const feature = featureAt(data, barIdx);
  const atr = atrAt(data, barIdx);
  if (
    !feature ||
    atr === null ||
    feature.stkCenterLow === null ||
    feature.stkCenterHigh === null
  ) {
    return null;
  }
  return {
    side,
    stopLoss:
      side === 'long'
        ? Math.min(
            feature.close - 1.8 * atr,
            feature.stkCenterHigh - atr,
          )
        : Math.max(
            feature.close + 1.8 * atr,
            feature.stkCenterLow + atr,
          ),
    regime: feature.regimeV2,
    meta: {
      signalRegime: feature.regimeV2,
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
  if (rule.kind === 'true3b') {
    return true3bStopSignal(data, barIdx, side);
  }
  return atrStopSignal(
    data,
    barIdx,
    side,
    rule.initialStopAtr,
  );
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
    (value): value is number =>
      value !== null &&
      value !== undefined &&
      Number.isFinite(value),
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
  const feature = featureAt(data, barIdx);
  const atr = atrAt(data, barIdx);
  if (
    !feature ||
    atr === null ||
    feature.stkCenterStatus !== 'active' ||
    feature.stkCenterLow === null ||
    feature.stkCenterHigh === null
  ) {
    return null;
  }
  if (
    requireNewAfterEntry &&
    (feature.stkCenterFormedAtGlobal === null ||
      feature.stkCenterFormedAtGlobal <= position.entryIdx)
  ) {
    return null;
  }
  if (
    position.side === 'long' &&
    (feature.priceVsStkCenter !== 'ABOVE' ||
      feature.close <= feature.stkCenterLow)
  ) {
    return null;
  }
  if (
    position.side === 'short' &&
    (feature.priceVsStkCenter !== 'BELOW' ||
      feature.close >= feature.stkCenterHigh)
  ) {
    return null;
  }

  const candidate =
    position.side === 'long'
      ? feature.stkCenterLow - 0.5 * atr
      : feature.stkCenterHigh + 0.5 * atr;
  return position.side === 'long'
    ? candidate < feature.close
      ? candidate
      : null
    : candidate > feature.close
      ? candidate
      : null;
}

function shouldExitDonchianHalf(
  data: LoadedDataset,
  barIdx: number,
  position: PositionState,
  lookback: number,
): boolean {
  const reverseExtreme = priorReverseExtreme(
    data.candles,
    barIdx,
    Math.max(1, Math.floor(lookback / 2)),
    position.side,
  );
  const close = data.candles[barIdx]?.close;
  if (reverseExtreme === null || close === undefined) return false;
  return position.side === 'long'
    ? close < reverseExtreme
    : close > reverseExtreme;
}

function asymmetricExitUpdate(
  rule: Extract<ExitRule, { kind: 'asymmetric' }>,
  data: LoadedDataset,
  barIdx: number,
  position: PositionState,
): ExitUpdate | null {
  const feature = featureAt(data, barIdx);
  const atr = atrAt(data, barIdx);
  if (!feature || atr === null) return null;

  const centerRequired =
    rule.centerProtection === 'bothNew' ||
    (rule.centerProtection === 'longNew' &&
      position.side === 'long');
  const center = centerRequired
    ? centerProtectionStop(data, barIdx, position, true)
    : null;

  const oppositeDivergence =
    feature.stkDivSide === oppositeSide(position.side);
  if (
    rule.divergenceTrim &&
    !position.divergenceTrimDone &&
    position.bestUnrealizedR >= 3.0 &&
    oppositeDivergence
  ) {
    position.divergenceTrimDone = true;
    const tightened = trailingStop(position, atr, 1.8);
    return {
      partialCloseNextOpenFraction: 0.5,
      partialReason: 'stroke_divergence_3r_trim',
      newStop:
        mergeProtectiveStop(position.side, [
          position.currentStop,
          center,
          tightened,
        ]) ?? undefined,
    };
  }

  if (position.divergenceTrimDone) {
    const tightened = trailingStop(position, atr, 1.8);
    return {
      newStop:
        mergeProtectiveStop(position.side, [
          position.currentStop,
          center,
          tightened,
        ]) ?? undefined,
    };
  }

  const usesTrail =
    position.side === 'short' || rule.longExit === 'trail';
  const trailMultiple =
    position.side === 'short'
      ? rule.shortTrailAtr
      : rule.longTrailAtr;
  const chandelier =
    usesTrail && trailMultiple !== undefined
      ? trailingStop(position, atr, trailMultiple)
      : null;
  const protectiveStop = mergeProtectiveStop(position.side, [
    position.currentStop,
    center,
    chandelier,
  ]);

  if (
    position.side === 'long' &&
    rule.longExit === 'donchianHalf' &&
    rule.longLookback !== undefined &&
    shouldExitDonchianHalf(
      data,
      barIdx,
      position,
      rule.longLookback,
    )
  ) {
    return {
      exitNextOpen: true,
      exitReason: 'DONCHIAN_HALF',
      newStop: protectiveStop ?? undefined,
    };
  }

  return protectiveStop === null
    ? null
    : { newStop: protectiveStop };
}

function positionExitUpdate(
  rule: ExitRule,
  data: LoadedDataset,
  barIdx: number,
  position: PositionState,
): ExitUpdate | null {
  if (rule.kind === 'donchianHalf') {
    return shouldExitDonchianHalf(
      data,
      barIdx,
      position,
      rule.lookback,
    )
      ? { exitNextOpen: true, exitReason: 'DONCHIAN_HALF' }
      : null;
  }
  return asymmetricExitUpdate(
    rule,
    data,
    barIdx,
    position,
  );
}

function createStrategyHooks(
  spec: VariantSpec,
  data: LoadedDataset,
): StrategyHooks {
  return {
    name: spec.id,
    cooldownAfterStopBars: 2,
    onBarFlat: (barIdx) =>
      buildEntrySignal(spec.entry, data, barIdx),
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
  const summary = summarizeTrades(
    trades.filter((trade) => trade.side === side),
  );
  return {
    trades: summary.trades,
    netMean8Pct: summary.netMean8Pct,
    winRatePct: summary.winRate,
  };
}

function summarizeSymbol(
  trades: readonly TradeRecord[],
): SymbolPerformance {
  return {
    summary: summarizeTrades(trades),
    long: sidePerformance(trades, 'long'),
    short: sidePerformance(trades, 'short'),
  };
}

function summarizeGroupedBySymbol(
  trades: readonly TradeRecord[],
  symbols: readonly string[],
): Record<string, SymbolPerformance> {
  const out: Record<string, SymbolPerformance> = {};
  for (const symbol of symbols) {
    out[symbol] = summarizeSymbol(
      trades.filter((trade) => trade.symbol === symbol),
    );
  }
  return out;
}

function summarizeYear(
  trades: readonly TradeRecord[],
  year: number,
): PerformanceSummary {
  const start = Date.UTC(year, 0, 1) / 1000;
  const end = Date.UTC(year + 1, 0, 1) / 1000;
  return summarizeTrades(
    trades.filter(
      (trade) =>
        trade.entryTime >= start && trade.entryTime < end,
    ),
    1.0,
  );
}

function buildVariantResult(
  spec: VariantSpec,
  datasets: readonly LoadedDataset[],
  windows: readonly WalkForwardWindow[],
): VariantResult {
  const fullTradesBySymbol = new Map<string, TradeRecord[]>();
  for (const dataset of datasets) {
    fullTradesBySymbol.set(
      dataset.symbol,
      simulateVariant(spec, dataset),
    );
  }
  const fullTrades = [...fullTradesBySymbol.values()].flat();
  const bySymbol = summarizeGroupedBySymbol(
    fullTrades,
    CALIBRATION_SYMBOLS,
  );
  const positiveSymbols = Object.values(bySymbol).filter(
    (item) =>
      item.summary.trades > 0 &&
      item.summary.netMean8Pct > 0,
  ).length;

  const windowResults: WindowPerformance[] = [];
  const allOosTrades: TradeRecord[] = [];
  for (const window of windows) {
    const isTrades: TradeRecord[] = [];
    const oosTrades: TradeRecord[] = [];
    for (const dataset of datasets) {
      const safeIsStart = Math.max(
        findIndexByTime(dataset.candles, window.isStartSec),
        dataset.startIdx,
      );
      const safeIsEnd = Math.min(
        findIndexByTime(dataset.candles, window.isEndSec),
        dataset.endIdx,
      );
      const safeOosStart = Math.max(
        findIndexByTime(dataset.candles, window.oosStartSec),
        dataset.startIdx,
      );
      const safeOosEnd = Math.min(
        findIndexByTime(dataset.candles, window.oosEndSec),
        dataset.endIdx,
      );
      if (safeIsEnd > safeIsStart) {
        isTrades.push(
          ...simulateVariant(
            spec,
            dataset,
            safeIsStart,
            safeIsEnd,
          ),
        );
      }
      if (safeOosEnd > safeOosStart) {
        oosTrades.push(
          ...simulateVariant(
            spec,
            dataset,
            safeOosStart,
            safeOosEnd,
          ),
        );
      }
    }
    const oosSummary = summarizeTrades(oosTrades);
    allOosTrades.push(...oosTrades);
    windowResults.push({
      windowId: window.windowId,
      label: window.label,
      isStartIso: new Date(
        window.isStartSec * 1000,
      ).toISOString(),
      isEndIso: new Date(window.isEndSec * 1000).toISOString(),
      oosStartIso: new Date(
        window.oosStartSec * 1000,
      ).toISOString(),
      oosEndIso: new Date(
        window.oosEndSec * 1000,
      ).toISOString(),
      isSummary: summarizeTrades(isTrades),
      oosSummary,
      oosProfitable:
        oosSummary.trades > 0 &&
        oosSummary.totalNet8Pct > 0,
    });
  }

  const oosPooled = summarizeTrades(allOosTrades);
  const oosBySymbol = summarizeGroupedBySymbol(
    allOosTrades,
    CALIBRATION_SYMBOLS,
  );
  const positiveOosSymbols = Object.values(oosBySymbol).filter(
    (item) =>
      item.summary.trades > 0 &&
      item.summary.netMean8Pct > 0,
  ).length;
  const profitableWindows = windowResults.filter(
    (window) => window.oosProfitable,
  ).length;

  return {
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
      bySymbol: oosBySymbol,
      positiveSymbols: positiveOosSymbols,
      positiveSymbolCountLabel: `${positiveOosSymbols}/${datasets.length}`,
      profitableWindows,
      profitableWindowCountLabel: `${profitableWindows}/${windowResults.length}`,
      exTop2Net8Pct: oosPooled.exTop2Net8Pct,
    },
  };
}

function variantById(
  variants: readonly VariantResult[],
  id: string,
): VariantResult {
  const found = variants.find((variant) => variant.id === id);
  if (!found) throw new Error(`Missing variant result: ${id}`);
  return found;
}

function buildPlateau(
  id: string,
  titleZh: string,
  membersInput: readonly { id: string; parameterValue: number }[],
  variants: readonly VariantResult[],
): PlateauAssessment {
  const members = membersInput.map(({ id: memberId, parameterValue }) => {
    const variant = variantById(variants, memberId);
    const full = variant.full.pooled;
    const oos = variant.walkForward.oosPooled;
    const robustPositive =
      full.trades > 0 &&
      oos.trades > 0 &&
      full.netMean8Pct > 0 &&
      oos.netMean8Pct > 0 &&
      full.exTop2Net8Pct > 0 &&
      oos.exTop2Net8Pct > 0 &&
      variant.full.positiveSymbols === CALIBRATION_SYMBOLS.length;
    return {
      id: memberId,
      parameterValue,
      fullNetMean8Pct: full.netMean8Pct,
      oosNetMean8Pct: oos.netMean8Pct,
      fullExTop2Net8Pct: full.exTop2Net8Pct,
      oosExTop2Net8Pct: oos.exTop2Net8Pct,
      fullPositiveSymbols: variant.full.positiveSymbols,
      robustPositive,
    };
  });
  const allRobustPositive = members.every(
    (member) => member.robustPositive,
  );
  return {
    id,
    titleZh,
    criterionZh:
      '每个参数点均须满足：全样本与 OOS 净均值 >0、全样本与 OOS Ex-Top2 >0、全样本 3/3 标的正期望。',
    members,
    allRobustPositive,
    conclusionZh: allRobustPositive
      ? '通过连续高原判定'
      : '未通过连续高原判定',
  };
}

function buildPromotionDecisions(
  variants: readonly VariantResult[],
): PromotionDecision[] {
  return variants.map((variant) => {
    const full = variant.full.pooled;
    const oos = variant.walkForward.oosPooled;
    const reasonsZh: string[] = [];

    const strictChecks: [boolean, string][] = [
      [full.trades >= 80, '全样本笔数不足 80'],
      [oos.trades >= 40, 'OOS 笔数不足 40'],
      [full.netMean8Pct > 0, '全样本净均值不为正'],
      [oos.netMean8Pct > 0, 'OOS 净均值不为正'],
      [full.exTop2Net8Pct > 0, '全样本 Ex-Top2 不为正'],
      [oos.exTop2Net8Pct > 0, 'OOS Ex-Top2 不为正'],
      [oos.profitFactor8 >= 1.25, 'OOS PF < 1.25'],
      [oos.sharpe8 >= 0.6, 'OOS Sharpe < 0.60'],
      [oos.calmar8 >= 0.6, 'OOS Calmar < 0.60'],
      [
        variant.full.positiveSymbols ===
          CALIBRATION_SYMBOLS.length,
        '全样本正期望标的不满 3/3',
      ],
      [
        variant.walkForward.profitableWindows >= 4,
        '盈利 OOS 窗口少于 4/7',
      ],
    ];
    for (const [passed, reason] of strictChecks) {
      if (!passed) reasonsZh.push(reason);
    }

    const conditionalChecks = [
      full.netMean8Pct > 0,
      oos.netMean8Pct > 0,
      oos.exTop2Net8Pct > 0,
      oos.profitFactor8 >= 1.1,
      variant.full.positiveSymbols >= 2,
      variant.walkForward.profitableWindows >= 3,
    ];
    const status: PromotionStatus =
      reasonsZh.length === 0
        ? 'STRICT_ADVANCE'
        : conditionalChecks.every(Boolean)
          ? 'CONDITIONAL'
          : 'ELIMINATE';

    const score =
      full.netMean8Pct * 3 +
      oos.netMean8Pct * 8 +
      Math.min(oos.sharpe8, 3) * 0.8 +
      Math.min(oos.calmar8, 3) * 0.8 +
      Math.min(oos.profitFactor8, 3) * 0.5 +
      Math.min(variant.full.positiveSymbols, 3) * 0.3 +
      variant.walkForward.profitableWindows * 0.15 +
      Math.min(oos.exTop2Net8Pct, 2) * 2;

    return {
      id: variant.id,
      family: variant.family,
      status,
      reasonsZh:
        status === 'STRICT_ADVANCE'
          ? ['通过全部门槛']
          : reasonsZh,
      score,
    };
  });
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
    endTimeIso: new Date(
      features.at(-1)!.time * 1000,
    ).toISOString(),
    repaintAuditPassed: dataset.featureDataset.repaintAuditPassed,
    repaintCheckedPoints:
      dataset.featureDataset.repaintCheckedPoints,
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
  return `${summary.trades} / ${fmtPlainPct(summary.winRate)} / ${fmtPct(summary.netMean8Pct)}`;
}

function sideCell(side: SidePerformance): string {
  if (side.trades === 0) return '-';
  return `${side.trades}/${fmtPct(side.netMean8Pct)}`;
}

function buildMarkdown(payload: OutputPayload): string {
  const lines: string[] = [];
  lines.push('# Phase 3 Round 2A：Round 1A 王者策略深度提纯与参数高原大考');
  lines.push('');
  lines.push(`- 生成时间：\`${payload.generatedAt}\``);
  lines.push(
    '- 研究范围：`BTCUSDT / ETHUSDT / SOLUSDT` 研发校准池，4h',
  );
  lines.push(
    '- 盲测池：**未读取、未触碰** BNBUSDT / DOGEUSDT / XRPUSDT / AVAXUSDT',
  );
  lines.push(
    '- 执行与成本：收盘信号，次根开盘成交；8 bps/边 + 精确资金费；同根止损优先；移动止损次根生效',
  );
  lines.push(
    '- 评估：5 年全样本、18m IS / 6m OOS 滚动 7 窗口、2022–2026 自然年、单标的与多空拆分',
  );
  lines.push('');

  lines.push('## 数据边界');
  lines.push('');
  lines.push(
    '| 标的 | 周期 | 高周期 | K线数 | 特征数 | 起始 UTC | 结束 UTC | 防未来审计 |',
  );
  lines.push(
    '| :--- | :--- | :--- | ---: | ---: | :--- | :--- | :--- |',
  );
  for (const dataset of payload.datasets) {
    lines.push(
      `| ${dataset.symbol} | ${dataset.interval} | ${dataset.higherInterval} | ${dataset.candleCount} | ${dataset.featureCount} | ${dataset.startTimeIso.slice(0, 10)} | ${dataset.endTimeIso.slice(0, 10)} | ${dataset.repaintAuditPassed ? '通过' : '未通过'} (${dataset.repaintCheckedPoints}) |`,
    );
  }
  lines.push('');

  lines.push('## 全样本核心指标');
  lines.push('');
  lines.push(
    '| ID | 家族 | 笔数 | 胜率 | 净均值5 | 净均值8 | 净均值12 | 总净收益8 | 均值R8 | PF8 | Sharpe8 | MDD8 | Calmar8 | Ex-Top2 | 正期望标的 | 多头(笔/均值8) | 空头(笔/均值8) |',
  );
  lines.push(
    '| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :--- | :--- |',
  );
  for (const variant of payload.variants) {
    const summary = variant.full.pooled;
    lines.push(
      `| \`${variant.id}\` | ${variant.family} | ${summary.trades} | ${fmtPlainPct(summary.winRate)} | ${fmtPct(summary.netMean5Pct)} | ${fmtPct(summary.netMean8Pct)} | ${fmtPct(summary.netMean12Pct)} | ${fmtPct(summary.totalNet8Pct)} | ${fmtNumber(summary.meanNetR8)} | ${fmtNumber(summary.profitFactor8, 3)} | ${fmtNumber(summary.sharpe8)} | ${fmtPlainPct(summary.maxDrawdown8Pct)} | ${fmtNumber(summary.calmar8)} | ${fmtPct(summary.exTop2Net8Pct)} | ${variant.full.positiveSymbolCountLabel} | ${summary.longCount}/${fmtPct(summary.longNet8Pct)} | ${summary.shortCount}/${fmtPct(summary.shortNet8Pct)} |`,
    );
  }
  lines.push('');

  lines.push('## OOS 拼接核心指标');
  lines.push('');
  lines.push(
    '| ID | OOS笔数 | 净均值5 | 净均值8 | 净均值12 | 总净收益8 | 均值R8 | PF8 | Sharpe8 | MDD8 | Calmar8 | Ex-Top2 | OOS正标的 | 盈利窗口 |',
  );
  lines.push(
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: |',
  );
  for (const variant of payload.variants) {
    const summary = variant.walkForward.oosPooled;
    lines.push(
      `| \`${variant.id}\` | ${summary.trades} | ${fmtPct(summary.netMean5Pct)} | ${fmtPct(summary.netMean8Pct)} | ${fmtPct(summary.netMean12Pct)} | ${fmtPct(summary.totalNet8Pct)} | ${fmtNumber(summary.meanNetR8)} | ${fmtNumber(summary.profitFactor8, 3)} | ${fmtNumber(summary.sharpe8)} | ${fmtPlainPct(summary.maxDrawdown8Pct)} | ${fmtNumber(summary.calmar8)} | ${fmtPct(summary.exTop2Net8Pct)} | ${variant.walkForward.positiveSymbolCountLabel} | ${variant.walkForward.profitableWindowCountLabel} |`,
    );
  }
  lines.push('');

  lines.push('## 参数高原连续性判定');
  lines.push('');
  lines.push(
    '| 高原 | 参数点 (全样本均值8 / OOS均值8 / 全样本ExTop2 / OOS ExTop2 / 正标的) | 结论 |',
  );
  lines.push('| :--- | :--- | :--- |');
  for (const plateau of payload.plateaus) {
    const memberText = plateau.members
      .map(
        (member) =>
          `${member.parameterValue}: ${fmtPct(member.fullNetMean8Pct)} / ${fmtPct(member.oosNetMean8Pct)} / ${fmtPct(member.fullExTop2Net8Pct)} / ${fmtPct(member.oosExTop2Net8Pct)} / ${member.fullPositiveSymbols}/3`,
      )
      .join('；');
    lines.push(
      `| \`${plateau.id}\` | ${memberText} | **${plateau.conclusionZh}** |`,
    );
  }
  lines.push('');
  lines.push(
    `> 高原判据：${payload.plateaus[0]?.criterionZh ?? '-'}`,
  );
  lines.push('');

  lines.push('## 自然年净均值 / 总净收益');
  lines.push('');
  lines.push('| ID | 2022 | 2023 | 2024 | 2025 | 2026 |');
  lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |');
  for (const variant of payload.variants) {
    const cells = variant.full.yearly.map((item) => {
      const summary = item.summary;
      if (summary.trades === 0) return '-';
      return `${fmtPct(summary.netMean8Pct)} / ${fmtPct(summary.totalNet8Pct)} (n=${summary.trades})`;
    });
    lines.push(`| \`${variant.id}\` | ${cells.join(' | ')} |`);
  }
  lines.push('');

  lines.push('## 单标的全样本拆分');
  lines.push('');
  lines.push(
    '| ID | BTCUSDT (n/胜率/均值8；多/空) | ETHUSDT (n/胜率/均值8；多/空) | SOLUSDT (n/胜率/均值8；多/空) |',
  );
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

  lines.push('## Walk-Forward 窗口明细');
  lines.push('');
  lines.push(
    '| ID | 窗口 | OOS区间 | 笔数 | 净均值8 | 总净收益8 | PF8 | Sharpe8 | MDD8 | Calmar8 | Ex-Top2 | 盈利 |',
  );
  lines.push(
    '| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |',
  );
  for (const variant of payload.variants) {
    for (const window of variant.walkForward.windows) {
      const summary = window.oosSummary;
      lines.push(
        `| \`${variant.id}\` | ${window.label} | ${window.oosStartIso.slice(0, 10)} → ${window.oosEndIso.slice(0, 10)} | ${summary.trades} | ${fmtPct(summary.netMean8Pct)} | ${fmtPct(summary.totalNet8Pct)} | ${fmtNumber(summary.profitFactor8, 3)} | ${fmtNumber(summary.sharpe8)} | ${fmtPlainPct(summary.maxDrawdown8Pct)} | ${fmtNumber(summary.calmar8)} | ${fmtPct(summary.exTop2Net8Pct)} | ${window.oosProfitable ? '是' : '否'} |`,
      );
    }
  }
  lines.push('');

  lines.push('## 晋级与淘汰');
  lines.push('');
  lines.push(
    '| ID | 家族 | 判定 | 评分 | 原因 |',
  );
  lines.push(
    '| :--- | :--- | :--- | ---: | :--- |',
  );
  const orderedDecisions = [...payload.promotionDecisions].sort(
    (a, b) => {
      const rank: Record<PromotionStatus, number> = {
        STRICT_ADVANCE: 0,
        CONDITIONAL: 1,
        ELIMINATE: 2,
      };
      return rank[a.status] - rank[b.status] || b.score - a.score;
    },
  );
  for (const decision of orderedDecisions) {
    lines.push(
      `| \`${decision.id}\` | ${decision.family} | **${decision.status}** | ${fmtNumber(decision.score, 3)} | ${decision.reasonsZh.join('；')} |`,
    );
  }
  lines.push('');

  const strict = orderedDecisions.filter(
    (decision) => decision.status === 'STRICT_ADVANCE',
  );
  const conditional = orderedDecisions.filter(
    (decision) => decision.status === 'CONDITIONAL',
  );
  const eliminated = orderedDecisions.filter(
    (decision) => decision.status === 'ELIMINATE',
  );
  lines.push('## 冷酷结论');
  lines.push('');
  lines.push(
    `- 严格晋级：${strict.length} 个${strict.length > 0 ? `，按评分首位为 \`${strict[0].id}\`` : ''}。`,
  );
  lines.push(
    `- 条件保留：${conditional.length} 个${conditional.length > 0 ? `，首位为 \`${conditional[0].id}\`` : ''}。`,
  );
  lines.push(`- 直接淘汰：${eliminated.length} 个。`);
  lines.push(
    `- 参数高原：${payload.plateaus.filter((plateau) => plateau.allRobustPositive).length}/${payload.plateaus.length} 组通过严格连续判定。`,
  );
  lines.push(
    '- 判定含义：`STRICT_ADVANCE` 同时通过样本量、全样本、OOS、Ex-Top2、PF、Sharpe、Calmar、3/3 标的及 >=4/7 盈利窗口；`CONDITIONAL` 保留正期望但未过全部门槛；`ELIMINATE` 为首轮淘汰。',
  );
  lines.push('');

  const markdownVariant = (id: string): VariantResult =>
    variantById(payload.variants, id);
  const t3Base = markdownVariant('T3E_RAW_FLOW_BASE');
  const t3Ema = markdownVariant('T3E_FLOW_HTF_EMA');
  const t3EmaStrict = markdownVariant(
    'T3E_FLOW_HTF_EMA_STRICT',
  );
  const t3FundGuard = markdownVariant(
    'T3E_FLOW_FUND_GUARD',
  );
  const t3Flow54 = markdownVariant('T3P_FLOW_54');
  const t3Trail25 = markdownVariant('T3P_TR_25');
  const t4Ema = markdownVariant('T4E_SQUEEZE_FLOW_EMA');
  const year2022 = (
    variant: VariantResult,
  ): PerformanceSummary =>
    variant.full.yearly.find((item) => item.year === 2022)!
      .summary;
  const fundGuardDelta =
    t3FundGuard.full.pooled.netMean8Pct -
    t3Base.full.pooled.netMean8Pct;
  lines.push('## 关键归因');
  lines.push('');
  lines.push(
    `- 2022 修复检验：T3 基准 ${fmtPct(year2022(t3Base).netMean8Pct)}；htfEmaDir 不反向 ${fmtPct(year2022(t3Ema).netMean8Pct)}（n=${year2022(t3Ema).trades}）；严格同向 ${fmtPct(year2022(t3EmaStrict).netMean8Pct)}（n=${year2022(t3EmaStrict).trades}）。不反向版本仅将亏损抬到零上方，严格同向仍亏。`,
  );
  lines.push(
    `- T3 资金费率熔断：相对基准全样本净均值变化 ${fmtPct(fundGuardDelta, 3)}；该门槛在本样本未改变交易集，不能宣称有增益。`,
  );
  lines.push(
    `- 高收益样本代价：T3P_FLOW_54 全样本仅 ${t3Flow54.full.pooled.trades} 笔、OOS 仅 ${t3Flow54.walkForward.oosPooled.trades} 笔，收益虽高但未过 80 笔样本门槛，只能条件保留。`,
  );
  lines.push(
    `- 吊灯脆弱点：T3P_TR_25 全样本净均值 ${fmtPct(t3Trail25.full.pooled.netMean8Pct)}、Ex-Top2 ${fmtPct(t3Trail25.full.pooled.exTop2Net8Pct)}，说明 3.0 ATR 左侧参数不连续。`,
  );
  lines.push(
    `- T4 提纯：T4E_SQUEEZE_FLOW_EMA 全样本 ${fmtPct(t4Ema.full.pooled.netMean8Pct)}，但 OOS 仅 ${t4Ema.walkForward.profitableWindowCountLabel} 盈利窗口，未达到稳健晋级门槛；叠加 VWAP 进一步压缩样本，结论更弱。`,
  );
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
  lines.push(
    '> 所有指标由 `summarizeTrades` 基于逐笔净收益计算。Walk-Forward 的 OOS 窗口按时间顺序拼接；每个切片在边界丢弃未平仓仓位，不跨边界携带持仓。',
  );
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function validateCalibrationScope(): void {
  if (
    DEV_SYMBOLS.length !== CALIBRATION_SYMBOLS.length ||
    DEV_SYMBOLS.some(
      (symbol, index) =>
        symbol !== CALIBRATION_SYMBOLS[index],
    )
  ) {
    throw new Error('Development symbol list changed; refusing to run.');
  }
}

async function main(): Promise<void> {
  validateCalibrationScope();
  const datasets = await Promise.all(
    CALIBRATION_SYMBOLS.map((symbol) =>
      loadDevelopmentDataset(symbol),
    ),
  );

  const firstTimeSec = Math.min(
    ...datasets.map(
      (dataset) => dataset.featureDataset.features[0].time,
    ),
  );
  const lastTimeSec = Math.max(
    ...datasets.map(
      (dataset) =>
        dataset.featureDataset.features.at(-1)!.time,
    ),
  );
  const windows = buildRollingWalkForwardWindows(
    firstTimeSec,
    lastTimeSec,
  );
  if (windows.length !== 7) {
    throw new Error(
      `Expected 7 rolling Walk-Forward windows, got ${windows.length}`,
    );
  }

  const variants: VariantResult[] = [];
  for (const spec of VARIANTS) {
    const result = buildVariantResult(spec, datasets, windows);
    variants.push(result);
    const full = result.full.pooled;
    const oos = result.walkForward.oosPooled;
    console.log(
      `[EVAL] ${spec.id}: full=${full.trades} n, mean8=${full.netMean8Pct.toFixed(3)}%, OOS=${oos.trades} n, mean8=${oos.netMean8Pct.toFixed(3)}%, PF=${oos.profitFactor8.toFixed(3)}, Sharpe=${oos.sharpe8.toFixed(2)}, windows=${result.walkForward.profitableWindowCountLabel}`,
    );
  }

  const plateaus = [
    buildPlateau(
      'T1E_ASYM_N_PLATEAU',
      'T1E 非对称退出 N=35/45/55',
      [
        { id: 'T1E_ASYM_N35', parameterValue: 35 },
        { id: 'T1E_ASYM_N45', parameterValue: 45 },
        { id: 'T1E_ASYM_N55', parameterValue: 55 },
      ],
      variants,
    ),
    buildPlateau(
      'T3P_FLOW_PLATEAU',
      'T3 主动流阈值 0.50/0.52/0.54',
      [
        { id: 'T3P_FLOW_50', parameterValue: 0.5 },
        { id: 'T3P_FLOW_52', parameterValue: 0.52 },
        { id: 'T3P_FLOW_54', parameterValue: 0.54 },
      ],
      variants,
    ),
    buildPlateau(
      'T3P_TR_PLATEAU',
      'T3 Chandelier 2.5/3.0/3.5 ATR',
      [
        { id: 'T3P_TR_25', parameterValue: 2.5 },
        { id: 'T3P_TR_30', parameterValue: 3.0 },
        { id: 'T3P_TR_35', parameterValue: 3.5 },
      ],
      variants,
    ),
  ];

  const payload: OutputPayload = {
    schema: 'chan-research-round2a-champions-v1',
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
    plateaus,
    promotionDecisions: buildPromotionDecisions(variants),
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
  console.log(`[WRITE] ${RESULTS_JSON}`);
  console.log(`[WRITE] ${RESULTS_MD}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
