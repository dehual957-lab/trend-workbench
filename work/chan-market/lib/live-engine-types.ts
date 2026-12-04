/** 控制面 DTO 的前端强类型镜像；字段与 trade-engine/src/api/types.ts 保持一致。 */

export type EngineMode = 'PAPER' | 'LIVE';
export type FeedStatus = 'HEALTHY' | 'HALT_NEW_ENTRIES';
export type ReconcileStatus = 'CLEAN' | 'DIRTY';
export type StaleReason = 'BLOCKED_EVENT_LOOP' | 'STALE_TRADING_LOOP' | 'STALE_MARKET' | null;
export type SnapshotSource = 'live' | 'db-snapshot' | 'last-known';
export type StrategyView =
  | 'chan_forecast'
  | 'donchian_trend_4h'
  | 'chan_trend_c1_4h'
  | 'multi_strategy'
  | 'wide_portfolio_b';
export type MultiStrategyIdView = 'chan_trend_c1_4h' | 'chan_pullback_p1_4h' | 'chan_mtf_c4_1h' | 'impulse_f1_1h';
export type StrategyPresetIdView = 'M3_QUAD' | 'M2_TRIPLE' | 'M1_4H_DUAL';
export type StrategyRoutingModeView = 'ARCHETYPE_AUTO' | 'MANUAL_MATRIX';
export type CoinArchetypeView = 'A_MAJOR_TREND' | 'B_TREND_ALT' | 'C_HIGHVOL_BETA' | 'D_MEAN_REVERT';
export type AiPolicyView = 'LEGACY' | 'OFF' | 'GRAY_ZONE';
export type DecisionPolicyView = 'AI_VETO' | 'PLAN_FIRST';
export type TakeProfitModeView = 'TRAILING_ONLY' | 'TP1_FULL' | 'SPLIT_50_50';

export interface ProtectionOrderView {
  role: 'STOP_LOSS' | 'TP1' | 'TP2';
  orderId: string | null;
  clientOrderId: string;
  status: string;
  qty: number;
  stopPrice: number;
  workingType: string | null;
}

export interface ProtectionView {
  complete: boolean;
  stopLoss: ProtectionOrderView | null;
  takeProfits: ProtectionOrderView[];
  tpMode?: TakeProfitModeView | null;
  stopDriver?: string | null;
  initialStop?: number | null;
  divergenceTrimDone?: boolean;
  nakedSinceMs: number | null;
  positionQty: number;
  qtyMismatch: boolean;
  protectionStale: boolean;
  exchangeConfirmed: boolean;
}

export interface PositionView {
  symbol: string;
  direction: 'LONG' | 'SHORT';
  positionAmt: number;
  entryPrice: number;
  markPrice: number;
  liquidationPrice: number | null;
  unrealizedPnl: number;
  leverage: number;
  marginType: string | null;
  managed: boolean;
  intentId: number | null;
  decisionId: number | null;
  traceId: string | null;
  strategyId?: string | null;
  coinArchetype?: string | null;
  maxHoldExitAtMs?: number | null;
  protection: ProtectionView | null;
  qtyMismatch: boolean;
}

export interface RiskView {
  tradeDateUtc: string;
  equityUsd: number;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  dayLossUsd: number;
  dailyLimitUsd: number;
  drawdownUsd: number;
  drawdownLimitUsd: number;
  consecutiveLosses: number;
  cooldownUntilMs: number;
  dailyTripped: boolean;
  globalKilled: boolean;
  openPositions: number;
  maxConcurrentPositions: number;
  riskPerTradePct: number;
  maxNotionalPct: number;
}

export interface EngineHealthView {
  mode: EngineMode;
  baseUrlHost: string;
  strategy?: StrategyView;
  aiPolicy?: AiPolicyView;
  decisionPolicy?: DecisionPolicyView;
  barIntervalMs?: number;
  phase: string;
  lastEventLoopTickAt: number | null;
  lastLoopTickAt: number | null;
  lastMarketDataAt: number | null;
  ages: { eventLoopMs: number | null; tradingLoopMs: number | null; marketDataMs: number | null };
  feedStatus: FeedStatus;
  reconcileStatus: ReconcileStatus;
  manualPaused: boolean;
  pauseReason: string | null;
  globalKilled: boolean;
  killReason: string | null;
  killedAtMs: number | null;
  lastScanAt: number | null;
  lastReconcileAt: number | null;
  lastError: string | null;
}

export interface DecisionSummary {
  id: number;
  traceId: string | null;
  symbol: string;
  timeframe: string;
  closedBarTimeMs: number;
  modelId: string;
  promptVersion: string;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  planDirection: string;
  planEntryMid: number;
  planStopLoss: number;
  planTp1: number;
  planTp2: number | null;
  aiAction: string;
  aiConfidence: number | null;
  aiSizeMultiplier: number | null;
  aiTpMode: string | null;
  aiRiskFlags: string[];
  aiReasoning: string | null;
  finalGateStatus: string;
  rejectReason: string | null;
  strategyId?: string | null;
  coinArchetype?: string | null;
  labelSource: string | null;
  netPnlBps: number | null;
  mfeBps: number | null;
  maeBps: number | null;
  settledAtMs: number | null;
  createdAtMs: number;
}

export interface DecisionAuditView {
  traceId: string;
  sizing: unknown;
  gate: unknown;
  execution: unknown;
  aiFailureCode: string | null;
  counterfactualOutcome: string | null;
  updatedAtMs: number;
}

export interface IntentView {
  id: number;
  decisionId: number;
  mode: string;
  clientOrderId: string;
  symbol: string;
  side: string;
  plannedEntry: number;
  plannedQty: number;
  netFilledQty: number;
  avgEntryPrice: number | null;
  plannedStop: number;
  plannedTp1: number;
  plannedTp2: number | null;
  riskUsd: number;
  state: string;
  realizedPnlUsd: number | null;
  realizedFeeUsd: number | null;
  realizedFundingUsd: number | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface OrderView {
  id: number;
  intentId: number;
  role: string;
  clientOrderId: string;
  exchangeOrderId: string | null;
  orderType: string;
  side: string;
  reduceOnly: boolean;
  workingType: string | null;
  price: number;
  stopPrice: number;
  qty: number;
  filledQty: number;
  avgFillPrice: number | null;
  feeUsd: number;
  status: string;
  updatedAtMs: number;
}

export interface EngineEventView {
  id: number;
  atMs: number;
  traceId: string | null;
  kind: string;
  symbol: string | null;
  decisionId: number | null;
  intentId: number | null;
  detail: unknown;
}

export interface DecisionDetail extends DecisionSummary {
  inputSnapshot: unknown;
  rawResponseText: string | null;
  audit: DecisionAuditView | null;
  intents: Array<IntentView & { orders: OrderView[] }>;
  events: EngineEventView[];
}

export interface ReconcileIssueView {
  kind: string;
  symbol: string;
  intentId: number | null;
  detail: string;
  resolution: string;
  blocking: boolean;
}

export interface ReconcileReportView {
  id: number;
  trigger: string;
  startedAtMs: number;
  finishedAtMs: number;
  durationMs: number;
  clean: boolean;
  blocking: number;
  issues: ReconcileIssueView[];
  summary: Record<string, unknown>;
  createdAtMs: number;
}

export interface ScanStrategyAuditView {
  strategyId: string;
  code: string;
  status: string;
  detail?: string | null;
}

export interface ScanSymbolAuditView {
  symbol: string;
  outcome: string;
  detail: string;
  archetype: string | null;
  archetypeLabelZh: string | null;
  strategies: ScanStrategyAuditView[];
}

export interface ScanEventView {
  id: number;
  atMs: number;
  barOpenMs: number;
  barCloseMs: number;
  timeframe: string;
  trigger: string;
  startedAtMs: number;
  finishedAtMs: number;
  durationMs: number;
  counts: Record<string, number>;
  strategyCounts: Record<string, number>;
  symbols: ScanSymbolAuditView[];
}

export interface WidePortfolioBatchSummary {
  batchId: string;
  riskGeneration: number;
  barCloseMs: number;
  phase: string;
  universeCount: number;
  freshnessRatio: number;
  plannedOrders: number;
  executedOrders: number;
  skippedMinNotional: number;
  avgSlippageBps: number;
  abortReason: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface WidePortfolioView {
  portfolioId: string;
  riskGeneration: number;
  openPositionsCount: number;
  grossNotionalUsd: number;
  netNotionalUsd: number;
  pendingFlattenJobs: number;
  latestBatch: WidePortfolioBatchSummary | null;
}

export interface EngineSnapshot {
  source: SnapshotSource;
  stale: boolean;
  staleReason: StaleReason;
  generatedAt: number;
  engine: EngineHealthView;
  account: {
    equityUsd: number;
    availableUsd: number;
    unrealizedPnlUsd: number;
    realizedPnlTodayUsd: number;
  } | null;
  positions: PositionView[];
  orphanCount: number;
  risk: RiskView | null;
  widePortfolio?: WidePortfolioView;
  lastReconcile: ReconcileReportView | null;
  recentDecisions: DecisionSummary[];
  recentScans: ScanEventView[];
  recentExecutions: ExecutionEventView[];
  capturedAt: number | null;
}

export interface ExecutionEventView {
  id: number;
  atMs: number;
  kind: 'ORDER_SUBMITTED' | 'EXECUTION_FINISHED';
  symbol: string | null;
  decisionId: number | null;
  traceId: string | null;
  status: string | null;
  filledQty: number | null;
  avgEntryPrice: number | null;
  stopLossOrderId: string | null;
  tpOrders: string[];
  detail: string | null;
}

export interface LedgerPoint {
  atMs: number;
  netUsd: number;
  cumulativeUsd: number;
}

export interface LedgerSummary {
  fromMs: number | null;
  toMs: number | null;
  closedTrades: number;
  wins: number;
  losses: number;
  winRate: number | null;
  netPnlUsd: number;
  grossPnlUsd: number;
  feesUsd: number;
  fundingUsd: number;
  profitFactor: number | null;
  averageNetBps: number | null;
  equityCurve: LedgerPoint[];
  decisionsByStatus: Array<{ status: string; count: number }>;
  counterfactual: Array<{
    status: string;
    outcome: string | null;
    count: number;
    averageNetBps: number | null;
    averageMfeBps: number | null;
    averageMaeBps: number | null;
  }>;
}

export interface ControlAuditView {
  id: number;
  action: string;
  status: 'IN_PROGRESS' | 'SUCCEEDED' | 'FAILED';
  ok: boolean | null;
  result: unknown;
  requestedAtMs: number;
  startedAtMs: number | null;
  completedAtMs: number | null;
}

export interface PreflightReportView {
  id: number;
  mode: string;
  passCount: number;
  warnCount: number;
  failCount: number;
  results: unknown;
  source: string;
  createdAtMs: number;
}

export interface DonchianTrendConfigDetail {
  donchianN?: number;
  slAtr?: number;
  trailAtr?: number;
  htfFilter?: 'HTF_EMA' | 'OFF';
  cooldownBars?: number;
  trailingStopEnabled?: boolean;
}

export interface SchedulerConfigDetail {
  barIntervalMs?: number;
  entryOffsetMs?: number;
  catchUpMaxBars?: number;
}

export interface ChanTrendC1ConfigDetail {
  donchianN?: number;
  doubleCenterGate?: boolean;
  htfFilter?: 'HTF_EMA' | 'OFF';
  slAtr?: number;
  shortTrailAtr?: number;
  centerProtectAtr?: number;
  divergenceTrimEnabled?: boolean;
  divergenceTrimMinR?: number;
  divergenceTrimFraction?: number;
  postTrimTrailAtr?: number;
  cooldownBars?: number;
}

export interface LiveConfigDetail {
  configVersion?: string;
  mode?: EngineMode;
  strategy?: StrategyView;
  aiPolicy?: AiPolicyView;
  decisionPolicy?: DecisionPolicyView;
  entryMode?: 'market' | 'limit';
  accountEquityUsd?: number;
  equitySource?: 'CONFIG' | 'EXCHANGE';
  leverage?: number;
  riskPerTradePct?: number;
  maxNotionalPct?: number;
  donchianTrend?: DonchianTrendConfigDetail;
  chanTrendC1?: ChanTrendC1ConfigDetail;
  scheduler?: SchedulerConfigDetail;
}

export interface RuntimeConfigView {
  mode: EngineMode;
  baseUrlHost: string;
  configPath: string;
  live: LiveConfigDetail | null;
  ai: {
    model: string;
    baseUrlHost: string;
    promptVersion: string;
    schemaVersion: string;
    temperature: number;
    maxTokens: number;
    timeoutMs: number;
  };
  symbols: Array<{ symbol: string; enabled: boolean; timeframe: string; higherTimeframe: string }>;
  notify: {
    feishu: boolean;
    telegram: boolean;
  };
}

export interface OfflineReviewSliceView {
  key: string;
  decisions: number;
  closedTrades: number;
  wins: number;
  winRatePct: number | null;
  netPnlUsd: number;
  feesUsd: number;
  fundingUsd: number;
  avgNetBps: number | null;
  counterfactualSettled: number;
  aiVetoAccuracyPct: number | null;
  alphaLiftBps: number | null;
}

export interface OfflineReviewReportView {
  generatedAtMs: number;
  filters: { sinceMs: number | null; limit: number | null };
  summary: {
    totalDecisions: number;
    closedTrades: number;
    unfilledOrVetoedDecisions: number;
    winningTrades: number;
    winRatePct: number | null;
    totalNetPnlUsd: number;
    totalFeesUsd: number;
    totalFundingUsd: number;
    feeToLossRatioPct: number | null;
    fundingToLossRatioPct: number | null;
    totalCostToLossRatioPct: number | null;
    avgNetBps: number | null;
    counterfactualSettled: number;
    counterfactualWinRatePct: number | null;
    counterfactualAvgNetBps: number | null;
    aiVetoAccuracyPct: number | null;
    alphaLiftBps: number | null;
    averageLatencyMs: number;
    p95LatencyMs: number;
    fallbackRatePct: number;
  };
  bySymbol: OfflineReviewSliceView[];
  byDirection: OfflineReviewSliceView[];
  byGateStatus: OfflineReviewSliceView[];
  byFundingBucket: OfflineReviewSliceView[];
  byExitReason: OfflineReviewSliceView[];
  losingClusters: Array<{
    key: string;
    symbol: string;
    direction: 'LONG' | 'SHORT';
    fundingBucket: string;
    exitReason: string;
    tradeCount: number;
    netPnlUsd: number;
    feesUsd: number;
    fundingUsd: number;
    avgNetBps: number | null;
    lossSharePct: number;
  }>;
  anomalies: Array<{
    code: string;
    severity: 'WARN' | 'CRITICAL';
    message: string;
    value: number | null;
    threshold: number | null;
  }>;
}

export interface StrategyCatalogEntryView {
  id: MultiStrategyIdView;
  code: 'C1' | 'P1' | 'C4' | 'F1';
  nameZh: string;
  nameEn: string;
  interval: '4h' | '1h';
  familyZh: string;
  familyEn: string;
  defaultRiskWeight: number;
  defaultPriority: number;
  recommendedArchetypes: CoinArchetypeView[];
  bannedArchetypes: CoinArchetypeView[];
  backtestSummary: {
    positiveCoins: string;
    meanNet8Pct: number;
    profitFactor8: number;
    breakevenSlippageBps: number;
    noteZh: string;
    noteEn: string;
  };
}

export interface StrategyPresetSpecView {
  id: StrategyPresetIdView;
  nameZh: string;
  nameEn: string;
  enabledStrategies: MultiStrategyIdView[];
  routingMode: StrategyRoutingModeView;
  expectedTradesPerWeek: string;
  summaryZh: string;
  summaryEn: string;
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

export interface LiveSymbolStrategyStateView {
  symbol: string;
  enabled: boolean;
  archetype: CoinArchetypeView;
  archetypeLabelZh: string;
  archetypeLabelEn: string;
  metrics: {
    medAtr4hPct: number | null;
    vr12_4h: number | null;
    vr24_4h: number | null;
    vr12_60d?: number | null;
    betaToBtc4h: number | null;
    source?: 'LIVE_ROLLING' | 'EMPIRICAL_BASELINE';
    baselineCalibratedDate?: string;
    baselineWindowLabel?: string;
    rollingWindowDays?: number | null;
    evaluatedAtMs?: number | null;
    rollingSuggestedArchetype?: CoinArchetypeView | null;
    driftDetected?: boolean;
    driftNoteZh?: string | null;
    driftNoteEn?: string | null;
    reasonZh: string;
    reasonEn: string;
  };
  recommendedStrategies: MultiStrategyIdView[];
  bannedStrategies: MultiStrategyIdView[];
  activeStrategies: Array<{ strategyId: MultiStrategyIdView; riskWeight: number; priority: number }>;
  lastEvaluatedAtMs: number;
}

export interface LiveStrategyPerformanceView {
  strategyId: string;
  closedTrades: number;
  openPositions: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  realizedPnlUsd: number;
  realizedFeeUsd: number;
  realizedFundingUsd: number;
  profitFactor: number | null;
  avgEntrySlippageBps: number | null;
  lastTradeAtMs: number | null;
}

export type DailyReviewDecisionView =
  | 'MAINTAIN'
  | 'WATCH_DRIFT'
  | 'RECOMMEND_CHANGE'
  | 'ACCEPTED_CHANGE'
  | 'DISMISSED_MAINTAIN'
  | 'MANUAL_OVERRIDE';

export interface ArchetypeDailyReviewItemView {
  symbol: string;
  enabled: boolean;
  activeArchetype: CoinArchetypeView;
  activeArchetypeLabelZh: string;
  rollingSuggestedArchetype: CoinArchetypeView | null;
  medAtr4hPct: number | null;
  betaToBtc4h: number | null;
  vr12_60d: number | null;
  rollingWindowDays: number | null;
  driftStreakDays: number;
  confirmThresholdDays: number;
  decision: DailyReviewDecisionView;
  currentStrategies: MultiStrategyIdView[];
  proposedStrategies: MultiStrategyIdView[] | null;
  reasonZh: string;
  operatorActionAtMs: number | null;
  operatorNoteZh: string | null;
}

export interface ArchetypeDailyReviewRecordView {
  reviewDateUtc: string;
  reviewedAtMs: number;
  triggerSource: 'SCHEDULED_DAILY' | 'BOOT_INIT' | 'MANUAL_REFRESH';
  macroRegime: string;
  macroVr12_60d: number | null;
  macroAtr4h_180d: number | null;
  macroNoteZh: string;
  maintainCount: number;
  watchDriftCount: number;
  recommendCount: number;
  changedCount: number;
  summaryZh: string;
  items: ArchetypeDailyReviewItemView[];
}

export interface StrategiesHubView {
  engineStrategyMode: string;
  preset: StrategyPresetIdView | null;
  routingMode: StrategyRoutingModeView;
  enabledStrategies: MultiStrategyIdView[];
  symbolOverrides: Record<string, { enabled?: boolean; strategies?: MultiStrategyIdView[] }>;
  updatedAtMs: number | null;
  baselineCalibratedDate?: string;
  baselineWindowLabel?: string;
  dailyReviewScheduleZh?: string;
  macroRegime?: MacroRegimeView;
  hardLimits: {
    leverage: number;
    equityCapUsd?: number | null;
    maxConcurrentPositions: number;
    maxSameDirectionPositions: number;
    riskPerTradePct: number;
    maxNotionalPct: number;
    maxDailyLossPct: number;
    maxTotalDrawdownPct: number;
  };
  catalog: Record<MultiStrategyIdView, StrategyCatalogEntryView>;
  presets: Record<StrategyPresetIdView, StrategyPresetSpecView>;
  symbols: LiveSymbolStrategyStateView[];
  livePerformance: Record<string, LiveStrategyPerformanceView>;
  dailyReviews?: ArchetypeDailyReviewRecordView[];
}

/** 兼容旧版引擎的 unknown 配置：只在对象边界做一次轻量收窄。 */
export function parseLiveConfigDetail(value: unknown): LiveConfigDetail | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as LiveConfigDetail
    : null;
}

export type LiveConnectionState = 'connecting' | 'online' | 'offline' | 'stale';

export type OrderLogStageView =
  | 'REJECTED'
  | 'VETOED'
  | 'SUBMITTED'
  | 'PROTECTED'
  | 'CLOSED'
  | 'FAILED'
  | 'CANCELED';

export type AnomalyFlagCodeView =
  | 'HIGH_SLIPPAGE'
  | 'SLOW_SUBMIT'
  | 'NAKED_DELAY'
  | 'SL_RETRY'
  | 'PARTIAL_FILL'
  | 'CLV_PROXY_USED'
  | 'CACHE_4H_STALE'
  | 'CLOCK_DRIFT'
  | 'EXEC_FAILED'
  | 'EMERGENCY_CLOSED'
  | 'RECONCILE_ADOPTED'
  | 'QUICK_STOP_OUT';

export interface OrderLogSummaryView {
  id: number;
  schemaVersion: string;
  traceId: string;
  scanTraceId: string | null;
  decisionId: number | null;
  intentId: number | null;
  clientOrderId: string | null;
  symbol: string;
  timeframe: string;
  closedBarTimeMs: number;
  barCloseTimeMs: number;
  strategyId: string;
  strategyCode: string;
  coinArchetype: string | null;
  direction: 'LONG' | 'SHORT';
  stage: OrderLogStageView;
  finalGateStatus: string;
  rejectReason: string | null;
  execStatus: string | null;
  exitReason: string | null;
  plannedEntry: number | null;
  markPrice: number | null;
  avgEntryPrice: number | null;
  plannedStop: number | null;
  plannedQty: number | null;
  filledQty: number | null;
  riskUsd: number | null;
  slippageVsSignalBps: number | null;
  slippageVsMarkBps: number | null;
  barCloseToSubmitMs: number | null;
  nakedMs: number | null;
  realizedPnlUsd: number | null;
  netPnlBps: number | null;
  gitCommit: string | null;
  configVersion: string | null;
  configHash: string | null;
  anomalyCount: number;
  anomalyFlags: AnomalyFlagCodeView[];
  createdAtMs: number;
  updatedAtMs: number;
}

export interface OrderLogsListResponse {
  source?: 'live' | 'db-snapshot';
  items: OrderLogSummaryView[];
  nextBeforeId: number | null;
  stats: {
    total: number;
    protectedCount: number;
    closedCount: number;
    rejectedCount: number;
    failedCount: number;
    anomalyCount: number;
    avgSlippageVsSignalBps: number | null;
    p95BarCloseToSubmitMs: number | null;
    byStrategy: Record<string, number>;
    byAnomaly: Record<string, number>;
  };
  availableSymbols: string[];
}

export interface GateCheckRecordView {
  gate: string;
  passed: boolean;
  actual: unknown;
  limit: unknown;
  note?: string;
}

export interface OrderLogDetailView extends OrderLogSummaryView {
  source?: 'live' | 'db-snapshot';
  strategyContext: {
    strategyId: string;
    strategyCode: string;
    timeframe: string;
    higherTimeframe: string;
    direction: 'LONG' | 'SHORT';
    reasoning: string;
    triggerBar: {
      time: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
      takerBuyVolume: number | null;
      takerBuyShare: number | null;
      bodyRatio: number;
      upperWickRatio: number;
      lowerWickRatio: number;
    } | null;
    indicators: Record<string, unknown>;
    plan: {
      entryMid: number;
      entryLow: number;
      entryHigh: number;
      stopLoss: number;
      tp1: number;
      tp2: number | null;
      tpMode: string | null;
      maxHoldExitAtMs: number | null;
    };
    symbolStrategyAudits: Array<{ strategyId: string; code: string; status: string; detail?: string | null }>;
    roundCandidates: Array<{
      symbol: string;
      strategyId: string;
      strategyCode: string;
      direction: 'LONG' | 'SHORT';
      priority: number;
      riskWeight: number;
      selectedRank: number;
    }>;
    competition: {
      openPositionsBefore: Array<{
        symbol: string;
        strategyId: string | null;
        direction: 'LONG' | 'SHORT';
        notionalUsd: number;
        plannedStop: number;
        state: string;
      }>;
      openCountBefore: number;
      openSameDirBefore: number;
      usedNotionalUsd: number;
      remainingNotionalPct: number | null;
      perSlotMaxNotionalPct: number | null;
    };
  } | null;
  marketEnv: {
    signalEntryMid: number;
    markPrice: number | null;
    indexPrice: number | null;
    bestBid: number | null;
    bestAsk: number | null;
    spreadBps: number | null;
    signalToMarkBps: number | null;
    fundingRate8h: number | null;
    fundingBps: number | null;
    nextFundingTimeMs: number | null;
    archetype: {
      code: string | null;
      labelZh: string | null;
      source: string | null;
      medAtr4hPct: number | null;
      betaToBtc4h: number | null;
      vr12_60d: number | null;
      driftDetected: boolean | null;
    } | null;
    macroRegime: {
      regime: string;
      medianVr12_60d: number | null;
      medianAtr4hPct_180d: number | null;
    } | null;
  } | null;
  paramsSnapshot: {
    buildVersion: {
      gitCommitSha: string | null;
      gitBranch: string | null;
      gitDirty: boolean | null;
      nodeVersion: string;
      dbSchemaVersion: number;
      configVersion: string;
      configFileName: string;
      configSha256: string;
    };
    engineStrategyMode: string;
    aiPolicy: string;
    decisionPolicy: string;
    routingMode: string | null;
    preset: string | null;
    enabledStrategies: string[];
    symbolOverride: Record<string, unknown> | null;
    strategyBudget: { riskWeight: number; priority: number } | null;
    effectiveStrategyParams: Record<string, unknown>;
    riskAndEquity: {
      equitySource: string;
      rawExchangeEquityUsd: number | null;
      equityCapUsd: number | null;
      effectiveEquityUsd: number;
      sizingEquityUsd: number;
      unrealizedPnlUsd: number | null;
      leverage: number;
      riskPerTradePct: number;
      effectiveRiskPct: number;
      maxNotionalPct: number;
      estimatedRoundTripCostPct: number;
      maxConcurrentPositions: number;
      maxSameDirectionPositions: number | null;
      riskLedger: Record<string, unknown>;
    };
    gateChecks: GateCheckRecordView[];
    sizing: unknown;
    exchangeFilters: {
      tickSize: number;
      stepSize: number;
      minQty: number;
      minNotional: number;
      pricePrecision: number;
      quantityPrecision: number;
      status: string;
    } | null;
  } | null;
  runtimeEnv: {
    mode: 'PAPER' | 'LIVE';
    baseUrlHost: string;
    entryMode: 'market' | 'limit';
    workingType: string;
    process: {
      pid: number;
      startedAtMs: number;
      uptimeSec: number;
      nodeVersion: string;
      platform: string;
      rssMb: number;
      heapUsedMb: number;
    };
    clockAndLatency: {
      exchangeClockOffsetMs: number | null;
      barCloseMs: number;
      scanStartedAtMs: number | null;
      signalReadyAtMs: number | null;
      gateDoneAtMs: number | null;
      orderSubmitAtMs: number | null;
      entryFilledAtMs: number | null;
      protectedAtMs: number | null;
      barCloseToSubmitMs: number | null;
      submitToFillMs: number | null;
      nakedMs: number | null;
    };
    dataPipeline: {
      feedStatus: string;
      reconcileStatus: string;
      wsMode: string;
      wsLastFrameAgeMs: number | null;
      lastReconcileAgeMs: number | null;
      used4hCache: boolean | null;
      cached4hBucketMs: number | null;
      expected4hBucketMs: number | null;
      kline1hCount: number;
      kline1hLastClosedMs: number | null;
      kline4hCount: number;
      kline4hLastClosedMs: number | null;
      premiumFetchOk: boolean;
      bookFetchOk: boolean;
      readRetriesInScan: number;
    };
  } | null;
  executionSummary: {
    status: string;
    intentId: number | null;
    clientOrderId: string | null;
    plannedEntry: number | null;
    markPriceAtSubmit: number | null;
    avgEntryPrice: number | null;
    plannedQty: number | null;
    filledQty: number | null;
    fillRatio: number | null;
    slippageVsSignalBps: number | null;
    slippageVsMarkBps: number | null;
    plannedStopRaw: number | null;
    roundedStop: number | null;
    stopDistancePct: number | null;
    stopLossOrderId: string | null;
    stopLossAttempts: number | null;
    tpOrders: string[];
    nakedMs: number | null;
    errors: string[];
    detail: string;
    closed?: {
      closedAtMs: number;
      exitPrice: number;
      exitReason: string;
      holdDurationMs: number;
      grossPnlUsd: number;
      realizedPnlUsd: number;
      realizedFeeUsd: number;
      realizedFundingUsd: number;
      netPnlBps: number;
      feeSource: string;
      fundingSource: string;
    } | null;
  } | null;
  replayMeta: {
    available: boolean;
    byteSize: number | null;
    digest: Record<string, unknown> | null;
  };
  decision: {
    id: number;
    modelId: string;
    promptVersion: string;
    latencyMs: number;
    aiAction: string;
    aiConfidence: number | null;
    aiSizeMultiplier: number | null;
    aiTpMode: string | null;
    aiRiskFlags: string[];
    aiReasoning: string | null;
    rawResponseText: string | null;
    labelSource: string | null;
    netPnlBps: number | null;
  } | null;
  intent: {
    id: number;
    mode: string;
    clientOrderId: string;
    symbol: string;
    side: string;
    plannedEntry: number;
    plannedQty: number;
    netFilledQty: number;
    avgEntryPrice: number | null;
    plannedStop: number;
    initialStop: number | null;
    stopDriver: string | null;
    divergenceTrimDone: boolean;
    plannedTp1: number;
    plannedTp2: number | null;
    riskUsd: number;
    state: string;
    exitReason: string | null;
    realizedPnlUsd: number | null;
    realizedFeeUsd: number | null;
    realizedFundingUsd: number | null;
    maxHoldExitAtMs: number | null;
    createdAtMs: number;
    updatedAtMs: number;
    orders: Array<{
      id: number;
      role: string;
      clientOrderId: string;
      exchangeOrderId: string | null;
      orderType: string;
      side: string;
      reduceOnly: boolean;
      workingType: string | null;
      price: number | null;
      stopPrice: number | null;
      qty: number;
      filledQty: number;
      avgFillPrice: number | null;
      feeUsd: number;
      status: string;
      rawResponse: unknown;
      updatedAtMs: number;
    }>;
  } | null;
  timeline: EngineEventView[];
  scanContext: {
    id: number;
    barCloseMs: number;
    trigger: string;
    durationMs: number;
    counts: Record<string, number>;
    strategyCounts: Record<string, number>;
    symbolAudit: unknown;
  } | null;
}

export interface OrderLogBundleView {
  exportedAtMs: number;
  schemaVersion: string;
  orderLog: OrderLogDetailView;
  replayPayload: {
    v: number;
    barFormat: string[];
    klines1h: number[][];
    klines4h: number[][];
    btc4hTail: number[][];
  } | null;
}

export interface GlobalEventsResponse {
  items: EngineEventView[];
  nextBeforeId: number | null;
}

export interface OrderLogsQueryParams {
  limit?: number;
  beforeId?: number;
  symbol?: string;
  strategyId?: string;
  direction?: string;
  stage?: string;
  gateStatus?: string;
  anomaly?: string;
  fromMs?: number;
  toMs?: number;
  q?: string;
}
