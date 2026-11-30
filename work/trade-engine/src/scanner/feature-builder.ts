/**
 * AI 特征快照构建（契约 §三 3.2）。
 *
 * 全部信号都直接调用 work/chan-market/lib/ 的纯函数，本文件不复制任何指标公式
 * （ATR14 只在工作台 forecast 未给出 atr 时才用同口径兜底，且用同一公式实现）。
 * 因此 feature-builder.test.ts 能做 100% 一致性比对：快照里的每个工作台字段，
 * 都能用 lib 的原函数在同一条 K 线上复算出来。
 *
 * 关键约定：
 *   - 只吃**已收盘** K 线；最右侧未闭合 K 线在调用方就被剔除（这里再兜一次）。
 *   - 候选计划优先取 lib/trade-plans.ts 的未触发/已触发主计划；
 *     没有计划时退到 lib/forecast.ts 的生产预测（Phase 0 成本实证用的同一模型），
 *     且只在 forecast.direction 明确为 long/short 时采用（neutral 时两侧都 ready，
 *     任意挑一侧等于让 AI 猜方向，违反「AI 无权反向瞎猜」）。
 *   - closedBarTimeMs = 该 1h K 线的**开盘时间**（毫秒）。decision_hash 与反事实结算
 *     都以它为锚，含义写在 prompt 里，避免模型误解。
 */
import { analyze } from '../../../chan-market/lib/chan.ts';
import { evaluateMarketRegime } from '../../../chan-market/lib/market-regime.ts';
import { deriveHigherFromPrimary } from '../../../chan-market/lib/higher-from-primary.ts';
import { buildForecast } from '../../../chan-market/lib/forecast.ts';
import type { Candle, MarketData } from '../../../chan-market/lib/market-types.ts';
import type { MarketForecast, ReadyForecastSide } from '../../../chan-market/lib/forecast-types.ts';

import type { Kline } from '../brokers/types.ts';
import { toCandle } from '../brokers/types.ts';

export const FEATURE_SCHEMA_VERSION = 'v1' as const;
/** 与工作台默认取数深度对齐：800 根滚动窗口 */
export const DEFAULT_ANALYSIS_WINDOW_BARS = 800;
/** 高周期聚合至少需要 35 根 4h（higher-from-primary.ts 的硬门槛） */
export const MIN_HIGHER_BARS = 35;

export interface PlanView {
  direction: 'LONG' | 'SHORT';
  entryLow: number;
  entryHigh: number;
  triggerPrice: number;
  triggerRule: string;
  stopLoss: number;
  tp1: number;
  tp2: number | null;
  rrTp1: number;
  setupType: string;
  status: string;
  priority: string;
  ageBars: number;
}

export interface AiFeatureSnapshot {
  schemaVersion: 'v1';
  promptVersion: string;
  symbol: string;
  timeframe: '1h';
  higherTimeframe: '4h';
  closedBarTimeMs: number;
  marketMicrostructure: {
    bestBid: number;
    bestAsk: number;
    spreadBps: number;
    fundingRate8h: number;
    atr14: number;
    atrPct: number;
    entryDeviationPct: number;
  };
  workbenchSignals: {
    regime: string;
    higherDirection: string;
    primaryDirection: string;
    structureBiasLongPct: number;
    structureBiasShortPct: number;
    /** 工作台自己的方向判断（仅供参考，不是订单指令） */
    toolDecision: {
      direction: string;
      state: string;
      biasLabel: string;
    };
    marketState: {
      adx: number | null;
      volatilityPercentile: number | null;
      direction: string;
    };
    higherContext: {
      regime: string;
      latestStrokeDirection: string;
      activeCenterHigh: number | null;
      activeCenterLow: number | null;
      biasLongPct: number;
    } | null;
    macd: {
      dif: number;
      dea: number;
      hist: number;
      /** 最近 3 根收盘的柱值变化，用于判断动能方向 */
      hist3: number[];
    };
    confluence: {
      macdDirection: string;
      macdMomentum: string;
      volumeRatio: number | null;
      volumeParticipation: string;
      higherDirection: string;
      longStatus: string;
      shortStatus: string;
    } | null;
    signals: Array<{ side: string; type: string; price: number; confirmed: boolean }>;
    chanContext: {
      latestStrokeDirection: string;
      strokeConfirmLagBars: number;
      activeCenterHigh: number | null;
      activeCenterLow: number | null;
      priceVsCenter: 'ABOVE' | 'INSIDE' | 'BELOW' | 'NONE';
    };
    tradePlan: PlanView | null;
    /** 执行中的冻结计划上下文（生命周期模式下由 index 覆盖）。 */
    planContext?: { planId: string; anchorKey: string; generatedBarMs: number; ageBars: number };
    /** 工作台同时给出的多空候选计划（最多各一条），AI 可从中选择执行方向 */
    plans: PlanView[];
    breakoutFlow: {
      activeBuyRatio: number | null;
      vwapAligned: boolean | null;
    };
  };
  recentBars20: Array<{
    t: number;
    retPct: number;
    bodyRatio: number;
    upperWickRatio: number;
    lowerWickRatio: number;
    volRatioToMa20: number;
  }>;
  accountContext: {
    equityUsd: number;
    hasOpenPosition: boolean;
    dailyRealizedPnlUsd: number;
    consecutiveLosses: number;
    recentDecisions5: Array<{
      symbol: string;
      action: string;
      realizedOrCfPnlBps: number | null;
      reasoningSummary: string;
    }>;
  };
}

export interface RecentDecisionSummary {
  symbol: string;
  action: string;
  realizedOrCfPnlBps: number | null;
  reasoningSummary: string;
}

export interface PlanSelection {
  plan: PlanView;
  source: 'trade-plans' | 'forecast';
  planId: string;
  status: string;
  priority: string;
  ageBars: number;
  /** 生成冻结计划所需的锚点指纹（side.id 对 breakout 会随 ATR 漂移）。 */
  anchorSource?: string;
  anchorPrice?: number;
  anchorEstimated?: boolean;
}

export interface BuildFeatureInput {
  symbol: string;
  closedBarTimeMs: number;
  /** 已收盘 1h K 线，升序 */
  candles1h: Kline[];
  /** 直接抓取的 4h K 线（可选；缺失时用 1h 聚合兜底） */
  candles4h?: Kline[];
  book: { bestBid: number; bestAsk: number };
  fundingRate8h: number;
  account: {
    equityUsd: number;
    hasOpenPosition: boolean;
    dailyRealizedPnlUsd: number;
    consecutiveLosses: number;
    recentDecisions5: RecentDecisionSummary[];
  };
  promptVersion: string;
  analysisWindowBars?: number;
  /** 可选：统一参考价（盘口中轴 / 标记价）。给了它，entryDeviationPct 与风控偏离门就用同一个数。 */
  referencePrice?: number;
  /** 可选：lib/spot-flow.ts 的主动买入占比（crypto 现货流不可用时为 null） */
  activeBuyRatio?: number | null;
  /** 可选：lib/breakout-vwap.ts 的 VWAP 对齐结论 */
  vwapAligned?: boolean | null;
  nowMs?: number;
  /** PLAN_FIRST 冻结计划：允许返回尚未满足触发条件的候选计划，用于生成 pending plan。 */
  allowUntriggered?: boolean;
}

export type FeatureFailureCode =
  | 'INSUFFICIENT_BARS'
  | 'TARGET_BAR_NOT_CLOSED'
  | 'INVALID_MARKET_DATA'
  | 'NO_DIRECTION';

export interface FeatureDiagnostics {
  barsUsed: number;
  windowStartTime: number;
  windowEndTime: number;
  higherSource: 'DIRECT' | 'DERIVED' | 'NONE';
  higherBars: number;
  planSource: PlanSelection['source'] | null;
  planStatus: string | null;
  planPriority: string | null;
  analysisMs: number;
  totalMs: number;
  atrSource: 'forecast' | 'computed';
  warnings: string[];
}

export type FeatureResult =
  | {
      ok: true;
      snapshot: AiFeatureSnapshot;
      plan: PlanSelection;
      /** 仅用于生成冻结计划的候选（structure/主方向/非 estimated 锚点）；不要求已触发。 */
      generationPlan: PlanSelection | null;
      plans: PlanSelection[];
      diagnostics: FeatureDiagnostics;
    }
  | { ok: false; code: FeatureFailureCode; detail: string; diagnostics: FeatureDiagnostics; snapshot?: AiFeatureSnapshot; generationPlan?: PlanSelection | null };

export const MARKET_SOURCE = 'Binance USD-M Futures';
/** higher-from-primary.ts 的 adjustmentKind() 认得出这个值，'none' 会直接判成不可比 */
export const MARKET_ADJUSTMENT = 'unadjusted';

function buildMarketData(symbol: string, interval: '1h' | '4h', candles: Candle[], nowMs: number): MarketData {
  return {
    instrument: {
      id: symbol,
      symbol,
      name: symbol,
      market: 'crypto',
      exchange: 'Binance',
      currency: 'USDT',
    },
    interval,
    candles,
    source: MARKET_SOURCE,
    asOf: new Date(nowMs).toISOString(),
    delayNotice: '',
    adjustment: MARKET_ADJUSTMENT,
    warnings: [],
    availableIntervals: ['1h', '4h'],
  };
}

function isFiniteCandle(candle: Candle): boolean {
  return (
    Number.isFinite(candle.time) &&
    Number.isFinite(candle.open) &&
    Number.isFinite(candle.high) &&
    Number.isFinite(candle.low) &&
    Number.isFinite(candle.close) &&
    candle.high >= Math.max(candle.open, candle.close) &&
    candle.low <= Math.min(candle.open, candle.close) &&
    candle.low > 0
  );
}

/** 与 lib/trade-plans.ts 的 atr14 同口径：最近 14 根真实波幅的算术平均。 */
export function atr14Of(bars: Candle[]): number {
  if (bars.length === 0) return 0;
  const start = Math.max(0, bars.length - 14);
  const slice = bars.slice(start);
  let sum = 0;
  slice.forEach((bar, index) => {
    const previous = bars[start + index - 1]?.close ?? bar.open;
    sum += Math.max(bar.high - bar.low, Math.abs(bar.high - previous), Math.abs(bar.low - previous));
  });
  return sum / Math.min(14, bars.length);
}

function planFromForecastSide(
  side: ReadyForecastSide,
  forecastDirection: 'long' | 'short' | 'neutral',
  confirmed: boolean,
): PlanSelection | null {
  const direction = side.side === 'long' ? 'LONG' : 'SHORT';
  const entryLow = side.zoneLow;
  const entryHigh = side.zoneHigh;
  const stopLoss = side.invalidationPrice;
  const tp1 = side.targets[0]?.price;
  const tp2 = side.targets[1]?.price ?? null;
  if (!(entryLow > 0) || !(entryHigh > 0) || !(stopLoss > 0) || !Number.isFinite(tp1) || !(tp1 > 0)) return null;
  const mid = (entryLow + entryHigh) / 2;
  if (direction === 'LONG' && !(stopLoss < mid && tp1 > mid)) return null;
  if (direction === 'SHORT' && !(stopLoss > mid && tp1 < mid)) return null;
  const status = confirmed ? 'forecast-confirmed' : 'forecast-waiting';
  const priority = side.side === forecastDirection ? 'primary' : 'alternative';
  return {
    source: 'forecast',
    planId: side.id,
    status,
    priority,
    ageBars: 0,
    anchorSource: side.anchor.source,
    anchorPrice: side.anchor.price,
    anchorEstimated: side.anchor.estimated,
    plan: {
      direction,
      entryLow,
      entryHigh,
      triggerPrice: side.triggerPrice,
      triggerRule: side.triggerRule,
      stopLoss,
      tp1,
      tp2,
      rrTp1: riskReward(mid, stopLoss, tp1),
      setupType: side.kind,
      status,
      priority,
      ageBars: 0,
    },
  };
}

function riskReward(entry: number, stop: number, target: number): number {
  const risk = Math.abs(entry - stop);
  return risk > 0 ? Math.abs(target - entry) / risk : 0;
}

function targetBarPair(candles: Candle[]): { bar: Candle; prev: Candle | undefined } | null {
  const bar = candles.at(-1);
  if (!bar) return null;
  return { bar, prev: candles.at(-2) };
}

/** 按 forecast 自带的 triggerRule 判断目标已收盘 K 线是否完成确认。 */
function forecastTriggered(side: ReadyForecastSide, bar: Candle, prev: Candle | undefined): boolean {
  const trigger = side.triggerPrice;
  switch (side.triggerRule) {
    case 'close-above':
      return bar.close >= trigger;
    case 'close-below':
      return bar.close <= trigger;
    case 'touch-then-close-above':
      return (
        (bar.low <= trigger && bar.close >= trigger) ||
        (!!prev && prev.low <= trigger && prev.close <= trigger && bar.close >= trigger)
      );
    case 'touch-then-close-below':
      return (
        (bar.high >= trigger && bar.close <= trigger) ||
        (!!prev && prev.high >= trigger && prev.close >= trigger && bar.close <= trigger)
      );
    default:
      return false;
  }
}

/**
 * 执行候选严格取工作台的 forecast（与界面显示同一套价位）：
 *   - forecast.status 必须 ready，direction 必须为 long/short（neutral 只应看支撑/阻力）；
 *   - 取对应方向的 side（status=ready）；
 *   - 目标已收盘 K 线必须满足 side.triggerRule（K 线收盘确认）。
 */
export function selectCandidatePlan(forecast: MarketForecast, candles: Candle[]): PlanSelection | null {
  if (forecast.status !== 'ready') return null;
  const direction = forecast.direction;
  if (direction !== 'long' && direction !== 'short') return null;
  const side = direction === 'long' ? forecast.long : forecast.short;
  if (side.status !== 'ready') return null;
  const pair = targetBarPair(candles);
  if (!pair) return null;
  if (!forecastTriggered(side, pair.bar, pair.prev)) return null;
  return planFromForecastSide(side, direction, true);
}

/** 快照保留多空两侧 forecast 计划；当前方向侧排在最前，并标注是否已确认。 */
export function selectCandidatePlans(forecast: MarketForecast, candles: Candle[]): PlanSelection[] {
  const pair = targetBarPair(candles);
  if (!pair || forecast.status !== 'ready') return [];
  const sides: ReadyForecastSide[] = [];
  if (forecast.long.status === 'ready') sides.push(forecast.long);
  if (forecast.short.status === 'ready') sides.push(forecast.short);
  const selections = sides
    .map((side) => {
      const confirmed = forecast.direction === side.side && forecastTriggered(side, pair.bar, pair.prev);
      return planFromForecastSide(side, forecast.direction, confirmed);
    })
    .filter((selection): selection is PlanSelection => selection !== null);
  selections.sort((a, b) => {
    const aPrimary = a.plan.direction.toLowerCase() === forecast.direction ? 0 : 1;
    const bPrimary = b.plan.direction.toLowerCase() === forecast.direction ? 0 : 1;
    return aPrimary - bPrimary;
  });
  return selections;
}

/**
 * 生成冻结计划：不要求当根 K 线已满足触发条件。
 * 与 Phase 0 的 freezeValidationForecast 对齐：仅主方向、structure 模式、非 estimated 锚点。
 */
export function buildPlanFromForecast(forecast: MarketForecast): PlanSelection | null {
  if (forecast.status !== 'ready' || forecast.mode !== 'structure') return null;
  const direction = forecast.direction;
  if (direction !== 'long' && direction !== 'short') return null;
  const side = direction === 'long' ? forecast.long : forecast.short;
  if (side.status !== 'ready') return null;
  if (!side.anchor || side.anchor.estimated) return null;
  return planFromForecastSide(side, direction, false);
}

function priceVsCenter(close: number, center: { low: number; high: number } | null): 'ABOVE' | 'INSIDE' | 'BELOW' | 'NONE' {
  if (!center) return 'NONE';
  if (close > center.high) return 'ABOVE';
  if (close < center.low) return 'BELOW';
  return 'INSIDE';
}

function normalizeBars(bars: Candle[], count: number): AiFeatureSnapshot['recentBars20'] {
  const tail = bars.slice(-count);
  const baseline = bars.slice(-Math.max(count, 20));
  const avgVolume = baseline.length > 0 ? baseline.reduce((sum, bar) => sum + bar.volume, 0) / baseline.length : 0;
  return tail.map((bar) => {
    const range = bar.high - bar.low;
    const body = Math.abs(bar.close - bar.open);
    const upperWick = bar.high - Math.max(bar.open, bar.close);
    const lowerWick = Math.min(bar.open, bar.close) - bar.low;
    return {
      t: bar.time,
      retPct: round(bar.open > 0 ? ((bar.close - bar.open) / bar.open) * 100 : 0, 3),
      bodyRatio: round(range > 0 ? body / range : 0, 3),
      upperWickRatio: round(range > 0 ? Math.max(0, upperWick) / range : 0, 3),
      lowerWickRatio: round(range > 0 ? Math.max(0, lowerWick) / range : 0, 3),
      volRatioToMa20: round(avgVolume > 0 ? bar.volume / avgVolume : 0, 2),
    };
  });
}

export function buildAiFeatureSnapshot(input: BuildFeatureInput): FeatureResult {
  const startedAt = performance.now();
  const nowMs = input.nowMs ?? Date.now();
  const windowBars = input.analysisWindowBars ?? DEFAULT_ANALYSIS_WINDOW_BARS;
  const warnings: string[] = [];

  const allClosed = input.candles1h.filter((bar) => bar.closed === true).map(toCandle);
  const candles1h = allClosed.filter(isFiniteCandle);
  if (candles1h.length !== allClosed.length) {
    warnings.push(`剔除了 ${allClosed.length - candles1h.length} 根非法 1h K 线`);
  }
  const baseDiagnostics: FeatureDiagnostics = {
    barsUsed: 0,
    windowStartTime: 0,
    windowEndTime: 0,
    higherSource: 'NONE',
    higherBars: 0,
    planSource: null,
    planStatus: null,
    planPriority: null,
    analysisMs: 0,
    totalMs: 0,
    atrSource: 'forecast',
    warnings,
  };

  if (candles1h.length < 120) {
    return {
      ok: false,
      code: 'INSUFFICIENT_BARS',
      detail: `已收盘 1h K 线仅 ${candles1h.length} 根，至少需要 120 根`,
      diagnostics: { ...baseDiagnostics, barsUsed: candles1h.length, totalMs: performance.now() - startedAt },
    };
  }

  const targetIndex = candles1h.findIndex((bar) => bar.time * 1000 === input.closedBarTimeMs);
  if (targetIndex < 0) {
    return {
      ok: false,
      code: 'TARGET_BAR_NOT_CLOSED',
      detail: `目标 K 线 ${new Date(input.closedBarTimeMs).toISOString()} 不在已收盘序列中`,
      diagnostics: { ...baseDiagnostics, barsUsed: candles1h.length, totalMs: performance.now() - startedAt },
    };
  }

  // 严格截断到目标收盘 K 线，杜绝把后续 K 线喂进分析（防未来函数）
  const targetIndexCapped = targetIndex;
  const windowStart = Math.max(0, targetIndexCapped + 1 - windowBars);
  const window = candles1h.slice(windowStart, targetIndexCapped + 1);
  if (window.length < 120) {
    return {
      ok: false,
      code: 'INSUFFICIENT_BARS',
      detail: `目标窗口只有 ${window.length} 根，至少需要 120 根`,
      diagnostics: { ...baseDiagnostics, barsUsed: window.length, totalMs: performance.now() - startedAt },
    };
  }
  const lastBar = window[window.length - 1]!;

  const analysisStarted = performance.now();
  const primaryMarket = buildMarketData(input.symbol, '1h', window, nowMs);

  // 高周期：优先直接用抓到的 4h 收盘 K 线；不足 35 根时用 1h 同源聚合兜底
  const direct4h = (input.candles4h ?? [])
    .filter((bar) => bar.closed === true)
    .map(toCandle)
    .filter(isFiniteCandle)
    .filter((bar) => bar.time * 1000 + 4 * 3_600_000 <= lastBar.time * 1000 + 3_600_000);
  let higherMarket: MarketData | null = null;
  let higherSource: FeatureDiagnostics['higherSource'] = 'NONE';
  if (direct4h.length >= MIN_HIGHER_BARS) {
    higherMarket = buildMarketData(input.symbol, '4h', direct4h.slice(-800), nowMs);
    higherSource = 'DIRECT';
  } else {
    const derived = deriveHigherFromPrimary({ ...primaryMarket, asOf: new Date(lastBar.time * 1000 + 3_600_000 + 5000).toISOString() });
    if (derived && derived.candles.length >= MIN_HIGHER_BARS) {
      higherMarket = derived;
      higherSource = 'DERIVED';
      warnings.push(`4h 直采不足（${direct4h.length} 根），改用 1h 同源聚合`);
    }
  }

  const context = higherMarket
    ? {
        market: 'crypto' as const,
        interval: '1h' as const,
        symbol: input.symbol,
        source: MARKET_SOURCE,
        adjustment: MARKET_ADJUSTMENT,
        higher: { interval: '4h' as const, status: 'ready' as const, data: higherMarket },
      }
    : undefined;

  const analysis = analyze(window, { skipCalibration: true, context });
  const regime = evaluateMarketRegime(window, { asOf: lastBar.time });
  const forecast = buildForecast(window, analysis, {
    market: 'crypto',
    symbol: input.symbol,
    interval: '1h',
    source: MARKET_SOURCE,
    adjustment: MARKET_ADJUSTMENT,
  });
  const higherAnalysis = higherMarket
    ? analyze(higherMarket.candles.slice(-400), { skipCalibration: true, skipTradePlans: true })
    : null;
  const analysisMs = performance.now() - analysisStarted;

  const close = lastBar.close;
  const bookMid = input.book.bestBid > 0 && input.book.bestAsk > 0 ? (input.book.bestBid + input.book.bestAsk) / 2 : close;
  const referencePrice = input.referencePrice && input.referencePrice > 0 ? input.referencePrice : bookMid;
  const higherDirection = higherAnalysis?.decision.biasDirection ?? analysis.confluence?.higher.direction ?? 'neutral';
  const plans = selectCandidatePlans(forecast, window);
  const confirmedPlan = selectCandidatePlan(forecast, window);
  const generationPlan = buildPlanFromForecast(forecast);
  const plan = confirmedPlan ?? (input.allowUntriggered ? generationPlan : null);
  const atrFromForecast = typeof forecast.atr === 'number' && forecast.atr > 0 ? forecast.atr : null;
  const atr14 = atrFromForecast ?? atr14Of(window);
  const latestStroke = analysis.strokes.filter((stroke) => stroke.confirmed).at(-1) ?? null;
  const activeCenter = analysis.centers.filter((center) => center.status === 'active').at(-1) ?? null;
  const centerRange = activeCenter ? { low: activeCenter.low, high: activeCenter.high } : null;
  const spreadBps = input.book.bestAsk > 0 && input.book.bestBid > 0
    ? ((input.book.bestAsk - input.book.bestBid) / ((input.book.bestAsk + input.book.bestBid) / 2)) * 10_000
    : 0;
  const entryMid = plan ? (plan.plan.entryLow + plan.plan.entryHigh) / 2 : close;
  const macdTail = analysis.macd.slice(-3);
  const lastMacd = macdTail.at(-1) ?? { dif: 0, dea: 0, hist: 0 };
  const higherRegime = higherMarket ? evaluateMarketRegime(higherMarket.candles, { asOf: lastBar.time }) : null;
  const higherLatestStroke = higherAnalysis?.strokes.filter((stroke) => stroke.confirmed).at(-1) ?? null;
  const higherActiveCenter = higherAnalysis?.centers.filter((center) => center.status === 'active').at(-1) ?? null;
  const confluence = analysis.confluence ?? null;
  const confirmedSignals = analysis.signals.filter((signal) => signal.confirmed).slice(-2);
  // 当前缠论背驰/类三买信号按设计恒为候选（confirmed=false）。若没有已确认信号，
  // 保留最近两条候选，由 Prompt 中的 "?" 标记明确提示模型这是待确认证据。
  const recentSignals = confirmedSignals.length > 0 ? confirmedSignals : analysis.signals.slice(-2);
  const roundPlan = (selection: PlanSelection): PlanView => ({
    ...selection.plan,
    entryLow: round(selection.plan.entryLow, 8),
    entryHigh: round(selection.plan.entryHigh, 8),
    stopLoss: round(selection.plan.stopLoss, 8),
    tp1: round(selection.plan.tp1, 8),
    tp2: selection.plan.tp2 === null ? null : round(selection.plan.tp2, 8),
    rrTp1: round(selection.plan.rrTp1, 3),
  });
  const snapshot: AiFeatureSnapshot = {
    schemaVersion: FEATURE_SCHEMA_VERSION,
    promptVersion: input.promptVersion,
    symbol: input.symbol,
    timeframe: '1h',
    higherTimeframe: '4h',
    closedBarTimeMs: lastBar.time * 1000,
    marketMicrostructure: {
      bestBid: input.book.bestBid,
      bestAsk: input.book.bestAsk,
      spreadBps: round(spreadBps, 3),
      fundingRate8h: input.fundingRate8h,
      atr14: round(atr14, 8),
      atrPct: round(close > 0 ? (atr14 / close) * 100 : 0, 4),
      entryDeviationPct: round(entryMid > 0 ? ((referencePrice - entryMid) / entryMid) * 100 : 0, 4),
    },
    workbenchSignals: {
      regime: regime.state ?? 'unknown',
      higherDirection,
      primaryDirection: analysis.decision.biasDirection,
      structureBiasLongPct: analysis.bias.long,
      structureBiasShortPct: analysis.bias.short,
      toolDecision: {
        direction: forecast.direction,
        state: forecast.status === 'ready' ? forecast.mode : 'insufficient',
        biasLabel: analysis.bias.label,
      },
      marketState: {
        adx: regime.adx === null ? null : round(regime.adx, 2),
        volatilityPercentile: regime.volatilityPercentile === null ? null : round(regime.volatilityPercentile, 1),
        direction: regime.direction,
      },
      higherContext: higherMarket
        ? {
            regime: higherRegime?.state ?? 'unknown',
            latestStrokeDirection: higherLatestStroke?.direction ?? 'none',
            activeCenterHigh: higherActiveCenter ? round(higherActiveCenter.high, 8) : null,
            activeCenterLow: higherActiveCenter ? round(higherActiveCenter.low, 8) : null,
            biasLongPct: higherAnalysis?.bias.long ?? 0,
          }
        : null,
      macd: {
        dif: round(lastMacd.dif, 8),
        dea: round(lastMacd.dea, 8),
        hist: round(lastMacd.hist, 8),
        hist3: macdTail.map((point) => round(point.hist, 8)),
      },
      confluence: confluence
        ? {
            macdDirection: confluence.macd.direction,
            macdMomentum: confluence.macd.momentum,
            volumeRatio: confluence.volume.ratio === null ? null : round(confluence.volume.ratio, 3),
            volumeParticipation: confluence.volume.participation,
            higherDirection: confluence.higher.direction,
            longStatus: confluence.long.status,
            shortStatus: confluence.short.status,
          }
        : null,
      signals: recentSignals.map((signal) => ({
        side: signal.side,
        type: signal.type,
        price: round(signal.price, 8),
        confirmed: signal.confirmed,
      })),
      chanContext: {
        latestStrokeDirection: latestStroke?.direction ?? 'none',
        strokeConfirmLagBars: latestStroke ? Math.max(0, latestStroke.confirmedAt - latestStroke.to.index) : 0,
        activeCenterHigh: centerRange ? round(centerRange.high, 8) : null,
        activeCenterLow: centerRange ? round(centerRange.low, 8) : null,
        priceVsCenter: priceVsCenter(close, centerRange),
      },
      tradePlan: plan ? roundPlan(plan) : null,
      plans: plans.map(roundPlan),
      breakoutFlow: {
        activeBuyRatio: input.activeBuyRatio ?? null,
        vwapAligned: input.vwapAligned ?? null,
      },
    },
    recentBars20: normalizeBars(window, 20),
    accountContext: {
      equityUsd: input.account.equityUsd,
      hasOpenPosition: input.account.hasOpenPosition,
      dailyRealizedPnlUsd: input.account.dailyRealizedPnlUsd,
      consecutiveLosses: input.account.consecutiveLosses,
      recentDecisions5: input.account.recentDecisions5.slice(0, 5),
    },
  };

  const diagnostics: FeatureDiagnostics = {
    barsUsed: window.length,
    windowStartTime: window[0]!.time,
    windowEndTime: lastBar.time,
    higherSource,
    higherBars: higherMarket?.candles.length ?? 0,
    planSource: plan?.source ?? null,
    planStatus: plan?.status ?? null,
    planPriority: plan?.priority ?? null,
    analysisMs: round(analysisMs, 3),
    totalMs: round(performance.now() - startedAt, 3),
    atrSource: atrFromForecast !== null ? 'forecast' : 'computed',
    warnings,
  };

  if (!plan) {
    // 契约 §3.2 前置预过滤：工作台没有已确认的入场计划就不调用 DeepSeek，也不下单。
    const side = forecast.direction === 'long' ? forecast.long : forecast.direction === 'short' ? forecast.short : null;
    const detail =
      forecast.status !== 'ready'
        ? `forecast=${forecast.status}（历史不足）`
        : forecast.direction === 'neutral'
          ? 'forecast 方向中性，只应看支撑/阻力'
          : side && side.status === 'ready'
            ? `forecast ${forecast.direction} 尚未满足 K 线收盘确认（${side.triggerRule} @ ${side.triggerPrice}）`
            : `forecast ${forecast.direction} 该方向价位不可用`;
    return { ok: false, code: 'NO_DIRECTION', detail, diagnostics, snapshot, generationPlan };
  }

  return { ok: true, snapshot, plan, generationPlan, plans, diagnostics };
}

function round(value: number, digits: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** 估算快照序列化后的 token 数（保守：中文字符按 1 token，英文按 4 字符 1 token）。 */
export function estimateTokens(text: string): number {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const other = text.length - cjk;
  return Math.ceil(cjk + other / 4);
}
