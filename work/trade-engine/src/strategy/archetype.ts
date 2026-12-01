/**
 * 24 币性格分型（Archetype）分类器、多策略目录与实时推荐引擎。
 *
 * 严格遵循 24 币（含 17 个全新盲测币）离线实证结论：
 *   - A_MAJOR_TREND   : 大盘稳健趋势（主推 P1 + C1，辅 C4）
 *   - B_TREND_ALT     : 核心趋势山寨（主推 C1 + P1，轻仓辅 F1）
 *   - C_HIGHVOL_BETA  : 超高波强 Beta（主推 C4 + C1，轻仓辅 F1，禁用 P1）
 *   - D_MEAN_REVERT   : 强均值回归/低 VR（唯一主推 P1，严格禁用 C1 / C4 / F1）
 */
import type { Kline } from '../brokers/types.ts';
import { wilderAtr14 } from './donchian-trend.ts';

export type MultiStrategyId =
  | 'chan_trend_c1_4h'
  | 'chan_pullback_p1_4h'
  | 'chan_mtf_c4_1h'
  | 'impulse_f1_1h';

export type CoinArchetype =
  | 'A_MAJOR_TREND'
  | 'B_TREND_ALT'
  | 'C_HIGHVOL_BETA'
  | 'D_MEAN_REVERT';

export type StrategyPresetId = 'M3_QUAD' | 'M2_TRIPLE' | 'M1_4H_DUAL';
export type StrategyRoutingMode = 'ARCHETYPE_AUTO' | 'MANUAL_MATRIX';

export const ALL_MULTI_STRATEGY_IDS: readonly MultiStrategyId[] = [
  'chan_trend_c1_4h',
  'chan_pullback_p1_4h',
  'chan_mtf_c4_1h',
  'impulse_f1_1h',
];

export interface StrategyCatalogEntry {
  id: MultiStrategyId;
  code: 'C1' | 'P1' | 'C4' | 'F1';
  nameZh: string;
  nameEn: string;
  interval: '4h' | '1h';
  familyZh: string;
  familyEn: string;
  defaultRiskWeight: number;
  defaultPriority: number;
  recommendedArchetypes: readonly CoinArchetype[];
  bannedArchetypes: readonly CoinArchetype[];
  backtestSummary: {
    positiveCoins: string;
    meanNet8Pct: number;
    profitFactor8: number;
    breakevenSlippageBps: number;
    noteZh: string;
    noteEn: string;
  };
}

export const STRATEGY_CATALOG: Record<MultiStrategyId, StrategyCatalogEntry> = {
  chan_trend_c1_4h: {
    id: 'chan_trend_c1_4h',
    code: 'C1',
    nameZh: '4h 缠论装甲趋势 C1',
    nameEn: '4h Chan-Armored Trend C1',
    interval: '4h',
    familyZh: '趋势突破',
    familyEn: 'Trend Breakout',
    defaultRiskWeight: 1.0,
    defaultPriority: 32,
    recommendedArchetypes: ['A_MAJOR_TREND', 'B_TREND_ALT', 'C_HIGHVOL_BETA'],
    bannedArchetypes: ['D_MEAN_REVERT'],
    backtestSummary: {
      positiveCoins: 'B类 7/9 · C类 4/5',
      meanNet8Pct: 0.644,
      profitFactor8: 1.21,
      breakevenSlippageBps: 40.2,
      noteZh: 'Donchian45 + 双中枢外门控 + 日线EMA + 新中枢护盘 + 3R背驰减半，趋势肥尾主力',
      noteEn: 'Donchian45 + dual-center gate + 1d EMA + center ratchet + 3R divergence 50% trim',
    },
  },
  chan_pullback_p1_4h: {
    id: 'chan_pullback_p1_4h',
    code: 'P1',
    nameZh: '4h 顺势中枢回踩 P1',
    nameEn: '4h Chan Center Pullback P1',
    interval: '4h',
    familyZh: '结构回调',
    familyEn: 'Structural Pullback',
    defaultRiskWeight: 1.0,
    defaultPriority: 30,
    recommendedArchetypes: ['D_MEAN_REVERT', 'A_MAJOR_TREND', 'B_TREND_ALT'],
    bannedArchetypes: ['C_HIGHVOL_BETA'],
    backtestSummary: {
      positiveCoins: '全24币 18/24 · D类 5/5 · A类 4/5',
      meanNet8Pct: 0.85,
      profitFactor8: 1.64,
      breakevenSlippageBps: 50.5,
      noteZh: '日线顺势下回踩 4h 笔中枢边缘 ZG/ZD 放量收复，D类均值回归币唯一克星（8/8参数高原）',
      noteEn: '1d-aligned pullback into 4h stroke-center ZG/ZD with taker reclaim; 5/5 on mean-reverting coins',
    },
  },
  chan_mtf_c4_1h: {
    id: 'chan_mtf_c4_1h',
    code: 'C4',
    nameZh: '1d→4h→1h 跨周期区间套 C4',
    nameEn: '1d→4h→1h Interval Nesting C4',
    interval: '1h',
    familyZh: '跨周期狙击',
    familyEn: 'MTF Sniper',
    defaultRiskWeight: 0.85,
    defaultPriority: 28,
    recommendedArchetypes: ['C_HIGHVOL_BETA', 'A_MAJOR_TREND'],
    bannedArchetypes: ['D_MEAN_REVERT'],
    backtestSummary: {
      positiveCoins: 'C类高波 5/5 · A类 4/5',
      meanNet8Pct: 0.581,
      profitFactor8: 1.3,
      breakevenSlippageBps: 37.1,
      noteZh: '4h中枢外结构区 + 1h反向成笔首确认 + 1.8×ATR1h窄止损 + 3×ATR4h追踪，高波币王者',
      noteEn: '4h center zone + 1h opposite stroke confirm + tight 1.8×ATR1h SL + 3×ATR4h trail',
    },
  },
  impulse_f1_1h: {
    id: 'impulse_f1_1h',
    code: 'F1',
    nameZh: '1h 动量脉冲漂移 F1（轻仓）',
    nameEn: '1h Impulse Drift F1 (Micro)',
    interval: '1h',
    familyZh: '短周期动量',
    familyEn: '1h Momentum',
    defaultRiskWeight: 0.6,
    defaultPriority: 15,
    recommendedArchetypes: ['B_TREND_ALT', 'C_HIGHVOL_BETA'],
    bannedArchetypes: ['D_MEAN_REVERT', 'A_MAJOR_TREND'],
    backtestSummary: {
      positiveCoins: 'B类 8/9 · C类 4/5（D类 0/5 禁用）',
      meanNet8Pct: 0.359,
      profitFactor8: 1.24,
      breakevenSlippageBps: 26.0,
      noteZh: '1h实体≥2.2×ATR顺势入场 + 2×ATR止损 + 16h纯时间出场；与缠论三核近零相关(0.05~0.11)，限B/C类轻仓实盘检验',
      noteEn: '1h |body|>=2.2ATR + 2ATR SL + 16h pure time exit; 0.05-0.11 corr with Chan core; B/C micro only',
    },
  },
};

export interface StrategyPresetSpec {
  id: StrategyPresetId;
  nameZh: string;
  nameEn: string;
  enabledStrategies: readonly MultiStrategyId[];
  routingMode: StrategyRoutingMode;
  expectedTradesPerWeek: string;
  summaryZh: string;
  summaryEn: string;
}

export const STRATEGY_PRESETS: Record<StrategyPresetId, StrategyPresetSpec> = {
  M3_QUAD: {
    id: 'M3_QUAD',
    nameZh: 'M3 全能四核（推荐·实盘验证最快）',
    nameEn: 'M3 Quad Archetype (Recommended)',
    enabledStrategies: ['chan_trend_c1_4h', 'chan_pullback_p1_4h', 'chan_mtf_c4_1h', 'impulse_f1_1h'],
    routingMode: 'ARCHETYPE_AUTO',
    expectedTradesPerWeek: '~6.5 笔/周',
    summaryZh: 'C1+P1+C4 缠论三核 + B/C 类轻仓 F1；3年回测 Sharpe 1.12 / Calmar 1.70，12bps压测仍+121%',
    summaryEn: 'Chan Trinity + micro F1 on B/C alts; 3y Sharpe 1.12 / Calmar 1.70',
  },
  M2_TRIPLE: {
    id: 'M2_TRIPLE',
    nameZh: 'M2 均衡三核（纯缠论跨周期）',
    nameEn: 'M2 Chan Trinity (No F1)',
    enabledStrategies: ['chan_trend_c1_4h', 'chan_pullback_p1_4h', 'chan_mtf_c4_1h'],
    routingMode: 'ARCHETYPE_AUTO',
    expectedTradesPerWeek: '~3.9 笔/周',
    summaryZh: '纯缠论 4h+1h 三核（不含 F1）；Sharpe 0.86 / Calmar 1.27，3/3年正收益',
    summaryEn: 'Pure Chan 4h+1h trinity without F1; Sharpe 0.86 / Calmar 1.27',
  },
  M1_4H_DUAL: {
    id: 'M1_4H_DUAL',
    nameZh: 'M1 稳健 4h 双核（最宽滑点护城河）',
    nameEn: 'M1 Conservative 4h Dual',
    enabledStrategies: ['chan_trend_c1_4h', 'chan_pullback_p1_4h'],
    routingMode: 'ARCHETYPE_AUTO',
    expectedTradesPerWeek: '~3.1 笔/周',
    summaryZh: '仅运行 4h C1 突破 + P1 回踩，零 1h 噪音，盈亏平衡滑点 40~50 bps/边',
    summaryEn: '4h-only C1 + P1; zero 1h noise, 40-50 bps/side friction moat',
  },
};

export const BASELINE_CALIBRATED_DATE = '2026-12-01';
export const BASELINE_WINDOW_LABEL = '2021-12 ~ 2026-11 (5年)';

export interface ArchetypeMetrics {
  archetype: CoinArchetype;
  labelZh: string;
  labelEn: string;
  medAtr4hPct: number | null;
  vr12_4h: number | null;
  vr24_4h: number | null;
  /** 近 60 天 4h 方差比：仅用于聚合「全市场宏观震荡度」，绝不用于单个币种分型切换（统计标准误过高）。 */
  vr12_60d: number | null;
  betaToBtc4h: number | null;
  source: 'LIVE_ROLLING' | 'EMPIRICAL_BASELINE';
  baselineCalibratedDate: string;
  baselineWindowLabel: string;
  rollingWindowDays: number | null;
  evaluatedAtMs: number | null;
  /** 基于高持续性 180d 滚动指标（ATR4h% r=0.73, Beta r=0.72）计算出的参考分型。 */
  rollingSuggestedArchetype: CoinArchetype | null;
  driftDetected: boolean;
  driftNoteZh: string | null;
  driftNoteEn: string | null;
  reasonZh: string;
  reasonEn: string;
}

export interface MacroRegimeView {
  regime: 'MACRO_CHOP' | 'MACRO_NEUTRAL' | 'MACRO_TREND' | 'WARMING_UP';
  asOfMs: number | null;
  sampleCoins: number;
  medianVr12_60d: number | null;
  medianAtr4hPct_180d: number | null;
  labelZh: string;
  labelEn: string;
  noteZh: string;
  noteEn: string;
}

export const EMPIRICAL_ARCHETYPE_BASELINE: Record<string, CoinArchetype> = {
  BTCUSDT: 'A_MAJOR_TREND',
  ETHUSDT: 'A_MAJOR_TREND',
  XRPUSDT: 'A_MAJOR_TREND',
  BCHUSDT: 'A_MAJOR_TREND',
  ETCUSDT: 'A_MAJOR_TREND',
  SOLUSDT: 'B_TREND_ALT',
  DOGEUSDT: 'B_TREND_ALT',
  AVAXUSDT: 'B_TREND_ALT',
  ADAUSDT: 'B_TREND_ALT',
  LINKUSDT: 'B_TREND_ALT',
  DOTUSDT: 'B_TREND_ALT',
  UNIUSDT: 'B_TREND_ALT',
  AAVEUSDT: 'B_TREND_ALT',
  ARBUSDT: 'B_TREND_ALT',
  NEARUSDT: 'C_HIGHVOL_BETA',
  SUIUSDT: 'C_HIGHVOL_BETA',
  APTUSDT: 'C_HIGHVOL_BETA',
  OPUSDT: 'C_HIGHVOL_BETA',
  '1000PEPEUSDT': 'C_HIGHVOL_BETA',
  BNBUSDT: 'D_MEAN_REVERT',
  LTCUSDT: 'D_MEAN_REVERT',
  TRXUSDT: 'D_MEAN_REVERT',
  ATOMUSDT: 'D_MEAN_REVERT',
  '1000SHIBUSDT': 'D_MEAN_REVERT',
};

export function archetypeLabels(arch: CoinArchetype): { zh: string; en: string } {
  switch (arch) {
    case 'A_MAJOR_TREND':
      return { zh: 'A类 · 大盘稳健趋势', en: 'A · Major Trend' };
    case 'B_TREND_ALT':
      return { zh: 'B类 · 核心趋势山寨', en: 'B · Trend Alt' };
    case 'C_HIGHVOL_BETA':
      return { zh: 'C类 · 超高波强Beta', en: 'C · High-Vol Beta' };
    case 'D_MEAN_REVERT':
      return { zh: 'D类 · 强均值回归', en: 'D · Mean Revert' };
  }
}

function mean(arr: readonly number[]): number {
  return arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
}

function median(arr: readonly number[]): number {
  if (arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function varianceRatio(logRets: readonly number[], q: number): number {
  const n = logRets.length;
  if (n < q * 8) return 1;
  const m1 = mean(logRets);
  let v1 = 0;
  for (const r of logRets) v1 += (r - m1) ** 2;
  v1 /= n - 1;
  if (v1 <= 1e-12) return 1;
  const qRets: number[] = [];
  let acc = 0;
  for (let i = 0; i < n; i++) {
    acc += logRets[i]!;
    if (i >= q) acc -= logRets[i - q]!;
    if (i >= q - 1) qRets.push(acc);
  }
  const mq = mean(qRets);
  let vq = 0;
  for (const r of qRets) vq += (r - mq) ** 2;
  vq /= Math.max(1, qRets.length - 1);
  return vq / (q * v1);
}

/**
 * 依据高持续性 180 天滚动指标（medAtr4hPct r=0.73、Beta r=0.72）评估参考波动/弹性分型，
 * 严禁使用 60 天单币 VR12/VR24（Lo & MacKinlay 标准误 ~0.20~0.29，跨期相关性 -0.028）误切分型。
 */
function suggestArchetypeFromPersistentMetrics(medAtr4hPct: number, beta: number): CoinArchetype {
  if (medAtr4hPct >= 2.95 || beta >= 1.42) return 'C_HIGHVOL_BETA';
  if (medAtr4hPct <= 1.65 && beta <= 0.9) return 'D_MEAN_REVERT';
  if (medAtr4hPct <= 2.35 && beta <= 1.22) return 'A_MAJOR_TREND';
  return 'B_TREND_ALT';
}

function evaluateDrift(
  active: CoinArchetype,
  suggested: CoinArchetype,
  medAtr4hPct: number,
  beta: number,
  windowDays: number,
): { driftDetected: boolean; driftNoteZh: string | null; driftNoteEn: string | null } {
  if (active === suggested) {
    return { driftDetected: false, driftNoteZh: null, driftNoteEn: null };
  }
  const metricsStr = `ATR4h=${medAtr4hPct.toFixed(2)}%, Beta=${beta.toFixed(2)}`;
  if ((active === 'A_MAJOR_TREND' || active === 'B_TREND_ALT') && suggested === 'C_HIGHVOL_BETA') {
    return {
      driftDetected: true,
      driftNoteZh: `近${windowDays}天升入C类高波区（${metricsStr}），建议复核是否暂停P1回踩`,
      driftNoteEn: `${windowDays}d shifted to C high-vol (${metricsStr}); review disabling P1`,
    };
  }
  if (active === 'C_HIGHVOL_BETA' && (suggested === 'A_MAJOR_TREND' || suggested === 'D_MEAN_REVERT')) {
    return {
      driftDetected: true,
      driftNoteZh: `近${windowDays}天波动明显降温（${metricsStr}），可复核是否降低高波权重或启用P1`,
      driftNoteEn: `${windowDays}d vol cooled (${metricsStr}); review enabling P1`,
    };
  }
  if (active === 'B_TREND_ALT' && (suggested === 'A_MAJOR_TREND' || suggested === 'D_MEAN_REVERT') && medAtr4hPct <= 2.0 && beta <= 1.22) {
    return {
      driftDetected: true,
      driftNoteZh: `近${windowDays}天降温至大盘稳健区（${metricsStr}），建议复核是否暂停F1轻仓`,
      driftNoteEn: `${windowDays}d cooled to A-tier (${metricsStr}); review disabling F1`,
    };
  }
  if (active === 'D_MEAN_REVERT' && (suggested === 'C_HIGHVOL_BETA' || (suggested === 'B_TREND_ALT' && medAtr4hPct >= 2.5 && beta >= 1.3))) {
    return {
      driftDetected: true,
      driftNoteZh: `近${windowDays}天波动与Beta显著抬升（${metricsStr}），建议复核是否放开趋势策略`,
      driftNoteEn: `${windowDays}d vol/beta rose (${metricsStr}); review trend strategies`,
    };
  }
  return { driftDetected: false, driftNoteZh: null, driftNoteEn: null };
}

/**
 * 依据 4h 收盘序列动态计算 180 天稳定微观结构指标（ATR4h% + Beta）与 60 天宏观 VR12；
 * 当历史样本不足（< 220 根 4h）时，回退至 24 币实证基线表（确保冷启动稳定不抖动）。
 */
export function classifyCoinArchetypeFrom4h(
  symbol: string,
  candles4h: readonly Kline[],
  btcCandles4h?: readonly Kline[],
  nowMs = Date.now(),
): ArchetypeMetrics {
  const closed = candles4h.filter((b) => b.closed).sort((a, b) => a.time - b.time);
  const baseline = EMPIRICAL_ARCHETYPE_BASELINE[symbol];
  if (closed.length < 220) {
    const arch = baseline ?? 'B_TREND_ALT';
    const lbl = archetypeLabels(arch);
    return {
      archetype: arch,
      labelZh: lbl.zh,
      labelEn: lbl.en,
      medAtr4hPct: null,
      vr12_4h: null,
      vr24_4h: null,
      vr12_60d: null,
      betaToBtc4h: null,
      source: 'EMPIRICAL_BASELINE',
      baselineCalibratedDate: BASELINE_CALIBRATED_DATE,
      baselineWindowLabel: BASELINE_WINDOW_LABEL,
      rollingWindowDays: null,
      evaluatedAtMs: null,
      rollingSuggestedArchetype: null,
      driftDetected: false,
      driftNoteZh: null,
      driftNoteEn: null,
      reasonZh: `5年实证基线（标定 ${BASELINE_CALIBRATED_DATE}，180d 滚动窗口预热中）`,
      reasonEn: `5y empirical baseline (${BASELINE_CALIBRATED_DATE}, 180d rolling warming up)`,
    };
  }

  // 取最近最多 1080 根 4h K 线（180 天）计算高持续性指标 ATR4h% & Beta
  const window180 = closed.slice(-1080);
  const rollingWindowDays = Math.max(1, Math.round(window180.length / 6));
  const logRets: number[] = [];
  for (let i = 1; i < window180.length; i++) {
    const prev = window180[i - 1]!.close;
    const curr = window180[i]!.close;
    if (prev > 0 && curr > 0) logRets.push(Math.log(curr / prev));
  }

  const atrArr = wilderAtr14(window180);
  const atrPcts: number[] = [];
  for (let i = 30; i < window180.length; i += 2) {
    const atr = atrArr[i];
    const close = window180[i]!.close;
    if (atr !== undefined && Number.isFinite(atr) && atr > 0 && close > 0) {
      atrPcts.push((atr / close) * 100);
    }
  }
  const medAtr4hPct = Number(median(atrPcts).toFixed(3));
  const vr12 = Number(varianceRatio(logRets, 12).toFixed(3));
  const vr24 = Number(varianceRatio(logRets, 24).toFixed(3));
  const recent60Rets = logRets.slice(-360);
  const vr12_60d = recent60Rets.length >= 120 ? Number(varianceRatio(recent60Rets, 12).toFixed(3)) : vr12;

  let beta = symbol === 'BTCUSDT' ? 1.0 : 1.15;
  if (symbol !== 'BTCUSDT' && btcCandles4h && btcCandles4h.length >= 100) {
    const btcClosed = btcCandles4h.filter((b) => b.closed).sort((a, b) => a.time - b.time);
    const btcMap = new Map<number, number>();
    for (let i = 1; i < btcClosed.length; i++) {
      const p = btcClosed[i - 1]!.close;
      const c = btcClosed[i]!.close;
      if (p > 0 && c > 0) btcMap.set(btcClosed[i]!.time, Math.log(c / p));
    }
    const xs: number[] = [];
    const ys: number[] = [];
    for (let i = 1; i < window180.length; i++) {
      const bx = btcMap.get(window180[i]!.time);
      if (bx === undefined) continue;
      const p = window180[i - 1]!.close;
      const c = window180[i]!.close;
      if (p > 0 && c > 0) {
        xs.push(bx);
        ys.push(Math.log(c / p));
      }
    }
    if (xs.length >= 80) {
      const mx = mean(xs);
      const my = mean(ys);
      let cov = 0;
      let vx = 0;
      for (let i = 0; i < xs.length; i++) {
        cov += (xs[i]! - mx) * (ys[i]! - my);
        vx += (xs[i]! - mx) ** 2;
      }
      if (vx > 1e-12) beta = Number((cov / vx).toFixed(2));
    }
  }

  const rollingSuggested = suggestArchetypeFromPersistentMetrics(medAtr4hPct, beta);
  // 已知 24 币保持 5 年实证基线运行（同时向 UI 暴露 180d 漂移预警，由人工复核或单币覆写）；
  // 未知新币按 180d 高持续性 ATR%/Beta 自动分型（彻底弃用噪声极大的 60d 单币 VR12）。
  const arch: CoinArchetype = baseline ?? rollingSuggested;
  const drift = evaluateDrift(arch, rollingSuggested, medAtr4hPct, beta, rollingWindowDays);

  const lbl = archetypeLabels(arch);
  return {
    archetype: arch,
    labelZh: lbl.zh,
    labelEn: lbl.en,
    medAtr4hPct,
    vr12_4h: vr12,
    vr24_4h: vr24,
    vr12_60d,
    betaToBtc4h: beta,
    source: baseline ? 'EMPIRICAL_BASELINE' : 'LIVE_ROLLING',
    baselineCalibratedDate: BASELINE_CALIBRATED_DATE,
    baselineWindowLabel: BASELINE_WINDOW_LABEL,
    rollingWindowDays,
    evaluatedAtMs: nowMs,
    rollingSuggestedArchetype: rollingSuggested,
    driftDetected: drift.driftDetected,
    driftNoteZh: drift.driftNoteZh,
    driftNoteEn: drift.driftNoteEn,
    reasonZh: `${rollingWindowDays}d 实测 ATR4h=${medAtr4hPct.toFixed(2)}% · Beta=${beta.toFixed(2)}`,
    reasonEn: `${rollingWindowDays}d live ATR4h=${medAtr4hPct.toFixed(2)}% · Beta=${beta.toFixed(2)}`,
  };
}

/** 聚合全部监控币种的近 60 天横截面中位 VR12 与 180 天中位 ATR%，展示宏观市场状态而不污染个币分型。 */
export function computeMacroMarketRegime(items: readonly { metrics: ArchetypeMetrics }[]): MacroRegimeView {
  const vr60List: number[] = [];
  const atrList: number[] = [];
  let latestMs: number | null = null;
  for (const item of items) {
    const m = item.metrics;
    if (m.vr12_60d !== null && Number.isFinite(m.vr12_60d)) vr60List.push(m.vr12_60d);
    if (m.medAtr4hPct !== null && Number.isFinite(m.medAtr4hPct)) atrList.push(m.medAtr4hPct);
    if (m.evaluatedAtMs !== null && (latestMs === null || m.evaluatedAtMs > latestMs)) {
      latestMs = m.evaluatedAtMs;
    }
  }
  if (vr60List.length < 3) {
    return {
      regime: 'WARMING_UP',
      asOfMs: latestMs,
      sampleCoins: vr60List.length,
      medianVr12_60d: null,
      medianAtr4hPct_180d: atrList.length > 0 ? Number(median(atrList).toFixed(2)) : null,
      labelZh: '宏观状态预热中',
      labelEn: 'Macro regime warming up',
      noteZh: '等待首次 4h 历史窗口拉取完成后展示全市场 60d 中位 VR12',
      noteEn: 'Waiting for initial 4h rolling history warmup',
    };
  }
  const medVr = Number(median(vr60List).toFixed(3));
  const medAtr = atrList.length > 0 ? Number(median(atrList).toFixed(2)) : null;
  if (medVr < 0.88) {
    return {
      regime: 'MACRO_CHOP',
      asOfMs: latestMs,
      sampleCoins: vr60List.length,
      medianVr12_60d: medVr,
      medianAtr4hPct_180d: medAtr,
      labelZh: '宏观震荡期',
      labelEn: 'Macro Chop Regime',
      noteZh: `全市场 ${vr60List.length} 币近 60d 中位 VR12=${medVr.toFixed(2)}（<0.88），属系统性震荡；仅作环境提示，不误改个币基因分型`,
      noteEn: `60d cross-sectional median VR12=${medVr.toFixed(2)} across ${vr60List.length} coins (systemic chop; does not overwrite coin DNA)`,
    };
  }
  if (medVr > 1.08) {
    return {
      regime: 'MACRO_TREND',
      asOfMs: latestMs,
      sampleCoins: vr60List.length,
      medianVr12_60d: medVr,
      medianAtr4hPct_180d: medAtr,
      labelZh: '宏观趋势期',
      labelEn: 'Macro Trend Regime',
      noteZh: `全市场 ${vr60List.length} 币近 60d 中位 VR12=${medVr.toFixed(2)}（>1.08），趋势延续性偏强`,
      noteEn: `60d cross-sectional median VR12=${medVr.toFixed(2)} across ${vr60List.length} coins (strong trend persistence)`,
    };
  }
  return {
    regime: 'MACRO_NEUTRAL',
    asOfMs: latestMs,
    sampleCoins: vr60List.length,
    medianVr12_60d: medVr,
    medianAtr4hPct_180d: medAtr,
    labelZh: '宏观中性期',
    labelEn: 'Macro Neutral Regime',
    noteZh: `全市场 ${vr60List.length} 币近 60d 中位 VR12=${medVr.toFixed(2)}，趋势与震荡处于均衡区间`,
    noteEn: `60d cross-sectional median VR12=${medVr.toFixed(2)} across ${vr60List.length} coins (balanced regime)`,
  };
}

export interface StrategyRoutingAssignment {
  strategyId: MultiStrategyId;
  riskWeight: number;
  priority: number;
}

/**
 * 给定币种分型 + 当前启用的全局策略集 + 路由模式 + 单币覆盖，
 * 返回该币种最终应运行的策略清单（含风控权重与冲突仲裁优先级）。
 */
export function resolveStrategiesForSymbol(params: {
  symbol: string;
  archetype: CoinArchetype;
  enabledStrategies: readonly MultiStrategyId[];
  routingMode: StrategyRoutingMode;
  symbolOverride?: {
    enabled?: boolean;
    strategies?: readonly MultiStrategyId[];
  };
  customBudgets?: Partial<Record<MultiStrategyId, { riskWeight?: number; priority?: number }>>;
}): StrategyRoutingAssignment[] {
  const { archetype, enabledStrategies, routingMode, symbolOverride, customBudgets } = params;
  if (symbolOverride?.enabled === false) return [];
  const enabledSet = new Set<MultiStrategyId>(enabledStrategies);
  if (enabledSet.size === 0) return [];

  let chosen: MultiStrategyId[];
  if (symbolOverride?.strategies && symbolOverride.strategies.length > 0) {
    chosen = symbolOverride.strategies.filter((id) => enabledSet.has(id));
  } else if (routingMode === 'MANUAL_MATRIX') {
    chosen = [...enabledSet];
  } else {
    // ARCHETYPE_AUTO：严格按 24 币实证最优路由分配
    chosen = recommendedStrategiesForArchetype(archetype).filter((id) => enabledSet.has(id));
  }

  return chosen
    .map((strategyId) => {
      const entry = STRATEGY_CATALOG[strategyId];
      const budget = customBudgets?.[strategyId];
      // 微调按分型权重（例如 B/C 类 F1 0.6x，A 类 C4 0.7x，B 类 P1 0.8x）
      let defaultWeight = entry.defaultRiskWeight;
      let defaultPriority = entry.defaultPriority;
      if (archetype === 'A_MAJOR_TREND' && strategyId === 'chan_mtf_c4_1h') defaultWeight = 0.7;
      if (archetype === 'B_TREND_ALT' && strategyId === 'chan_pullback_p1_4h') defaultWeight = 0.8;
      if (archetype === 'C_HIGHVOL_BETA' && strategyId === 'chan_mtf_c4_1h') {
        defaultWeight = 0.9;
        defaultPriority = 34;
      }
      if (archetype === 'C_HIGHVOL_BETA' && strategyId === 'chan_trend_c1_4h') defaultWeight = 0.9;
      const customWeight =
        budget?.riskWeight !== undefined &&
        (routingMode !== 'ARCHETYPE_AUTO' || Math.abs(budget.riskWeight - entry.defaultRiskWeight) > 1e-9)
          ? budget.riskWeight
          : defaultWeight;
      const customPriority =
        budget?.priority !== undefined &&
        (routingMode !== 'ARCHETYPE_AUTO' || budget.priority !== entry.defaultPriority)
          ? budget.priority
          : defaultPriority;
      return {
        strategyId,
        riskWeight: customWeight,
        priority: customPriority,
      };
    })
    .sort((a, b) => b.priority - a.priority);
}

export function recommendedStrategiesForArchetype(archetype: CoinArchetype): MultiStrategyId[] {
  switch (archetype) {
    case 'A_MAJOR_TREND':
      return ['chan_pullback_p1_4h', 'chan_trend_c1_4h', 'chan_mtf_c4_1h'];
    case 'B_TREND_ALT':
      return ['chan_trend_c1_4h', 'chan_pullback_p1_4h', 'impulse_f1_1h'];
    case 'C_HIGHVOL_BETA':
      return ['chan_mtf_c4_1h', 'chan_trend_c1_4h', 'impulse_f1_1h'];
    case 'D_MEAN_REVERT':
      return ['chan_pullback_p1_4h'];
  }
}

export function bannedStrategiesForArchetype(archetype: CoinArchetype): MultiStrategyId[] {
  switch (archetype) {
    case 'A_MAJOR_TREND':
      return ['impulse_f1_1h'];
    case 'B_TREND_ALT':
      return [];
    case 'C_HIGHVOL_BETA':
      return ['chan_pullback_p1_4h'];
    case 'D_MEAN_REVERT':
      return ['chan_trend_c1_4h', 'chan_mtf_c4_1h', 'impulse_f1_1h'];
  }
}
