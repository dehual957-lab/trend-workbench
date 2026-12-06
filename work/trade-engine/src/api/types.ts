/**
 * 本地控制面 DTO。字段刻意只暴露 UI 需要的聚合值；
 * 原始账户对象、请求头与密钥永远不进入这里。
 */

import type { PoolRuntimeView } from '../risk/pool-arbiter.ts';
import type { DegradeTier } from '../risk/degrade-guard.ts';

export type EngineMode = 'PAPER' | 'LIVE';
export type FeedStatus = 'HEALTHY' | 'HALT_NEW_ENTRIES';
export type ReconcileStatus = 'CLEAN' | 'DIRTY';
export type StaleReason = 'BLOCKED_EVENT_LOOP' | 'STALE_TRADING_LOOP' | 'STALE_MARKET' | null;
export type SnapshotSource = 'live' | 'db-snapshot' | 'last-known';
export type ControlStatus = 'IN_PROGRESS' | 'SUCCEEDED' | 'FAILED';
export type ControlAction = 'pause' | 'reconcile' | 'kill' | 'strategies';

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
  nakedSinceMs: number | null;
  positionQty: number;
  qtyMismatch: boolean;
  protectionStale: boolean;
  exchangeConfirmed: boolean;
  tpMode?: string | null;
  stopDriver?: string | null;
  initialStop?: number | null;
  divergenceTrimDone?: boolean;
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
  poolId?: string | null;
  entryDegradeTier?: string | null;
  entryMtmDdPct?: number | null;
  maxHoldExitAtMs?: number | null;
  protection: ProtectionView | null;
  qtyMismatch: boolean;
}

export interface RiskView {
  tradeDateUtc: string;
  equityUsd: number;
  /** 交易所合约账户原始总权益（用于与策略虚拟净值 equityUsd 对照排查外部出入金） */
  rawExchangeEquityUsd?: number;
  /** 预算上限模式下检测到交易所权益低于策略虚拟净值（外部出金提醒，非策略亏损） */
  externalOutflowDetected?: boolean;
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
  degradeTier?: DegradeTier;
  mtmDdPct?: number;
  mtmPeakEquityUsd?: number;
  mtmSampleStale?: boolean;
  degradeReason?: string | null;
}

export interface EngineHealthView {
  mode: EngineMode;
  baseUrlHost: string;
  strategy?: 'chan_forecast' | 'donchian_trend_4h' | 'chan_trend_c1_4h' | 'multi_strategy' | 'wide_portfolio_b';
  aiPolicy?: 'LEGACY' | 'OFF' | 'GRAY_ZONE';
  decisionPolicy?: 'AI_VETO' | 'PLAN_FIRST';
  barIntervalMs?: number;
  phase: string;
  lastEventLoopTickAt: number | null;
  lastLoopTickAt: number | null;
  lastMarketDataAt: number | null;
  ages: {
    eventLoopMs: number | null;
    tradingLoopMs: number | null;
    marketDataMs: number | null;
  };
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
  degradeTier?: DegradeTier;
  mtmDdPct?: number;
  mtmPeakEquityUsd?: number;
  mtmLastEvaluatedAt?: number | null;
  mtmSampleStale?: boolean;
  degradeReason?: string | null;
  rateLimitUsedWeight?: number | null;
  rateLimitState?: 'OK' | 'THROTTLED' | 'BANNED' | null;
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
  pools?: PoolRuntimeView[];
  widePortfolio?: WidePortfolioView;
  lastReconcile: ReconcileReportView | null;
  recentDecisions: DecisionSummary[];
  /** 最近的真实扫描审计（SCAN_COMPLETED），无成交时也能看到每个币种为什么没开仓。 */
  recentScans: ScanEventView[];
  /** 最近的真实下单执行事件（ORDER_SUBMITTED / EXECUTION_FINISHED），供通知去重 */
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
  status: ControlStatus;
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

export interface RuntimeConfigView {
  mode: EngineMode;
  baseUrlHost: string;
  configPath: string;
  live: unknown;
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

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
  };
}