/**
 * 策略下单与全链路回溯日志强类型定义与集中脱敏器（Schema v1）。
 *
 * 设计约束：
 *   - 6 大信息域正交解耦：身份关联、下单背景、有效参数与版本、运行环境、执行滑点与异常标签、黑匣子 K 线；
 *   - 任何写入 SQLite、JSONL 或导出给前端复现包的数据都经过 sanitizeForLog()，杜绝密钥与令牌泄漏。
 */

export const ORDER_LOG_SCHEMA_VERSION = 'order-log.v1' as const;

export const ORDER_LOG_STAGES = [
  'REJECTED',
  'VETOED',
  'SUBMITTED',
  'PROTECTED',
  'CLOSED',
  'FAILED',
  'CANCELED',
] as const;
export type OrderLogStage = (typeof ORDER_LOG_STAGES)[number];

export const ANOMALY_FLAG_CODES = [
  'HIGH_SLIPPAGE',
  'SLOW_SUBMIT',
  'NAKED_DELAY',
  'SL_RETRY',
  'PARTIAL_FILL',
  'CLV_PROXY_USED',
  'CACHE_4H_STALE',
  'CLOCK_DRIFT',
  'EXEC_FAILED',
  'EMERGENCY_CLOSED',
  'RECONCILE_ADOPTED',
  'QUICK_STOP_OUT',
  'MARGIN_INSUFFICIENT',
  'LIQUIDATION_TOO_CLOSE',
  'LEVERAGE_MISMATCH',
  'RATE_LIMITED',
] as const;
export type AnomalyFlagCode = (typeof ANOMALY_FLAG_CODES)[number];

export interface TriggerBarSnapshot {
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
}

export interface StrategyCompetitionCandidate {
  symbol: string;
  strategyId: string;
  strategyCode: string;
  direction: 'LONG' | 'SHORT';
  priority: number;
  riskWeight: number;
  selectedRank: number;
}

export interface StrategyAuditBrief {
  strategyId: string;
  code: string;
  status: string;
  detail?: string | null;
}

export interface OpenPositionBrief {
  symbol: string;
  strategyId: string | null;
  direction: 'LONG' | 'SHORT';
  notionalUsd: number;
  plannedStop: number;
  state: string;
}

export interface StrategyContextSnapshot {
  strategyId: string;
  strategyCode: string;
  timeframe: string;
  higherTimeframe: string;
  direction: 'LONG' | 'SHORT';
  reasoning: string;
  triggerBar: TriggerBarSnapshot | null;
  /** 各策略原生指标明细（C1/P1/C4/F1/Donchian/Forecast 各自结构化字段） */
  indicators: Record<string, unknown>;
  /** 信号与计划价位 */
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
  /** 同币种本轮全部已分配策略判定结果 */
  symbolStrategyAudits: StrategyAuditBrief[];
  /** 同轮全市场候选竞争排序（多策略模式） */
  roundCandidates: StrategyCompetitionCandidate[];
  /** 下单前已有持仓与并发槽占用 */
  competition: {
    openPositionsBefore: OpenPositionBrief[];
    openCountBefore: number;
    openSameDirBefore: number;
    usedNotionalUsd: number;
    remainingNotionalPct: number | null;
    perSlotMaxNotionalPct: number | null;
  };
}

export interface MarketEnvSnapshot {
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
}

export interface GateCheckRecord {
  gate: string;
  passed: boolean;
  actual: unknown;
  limit: unknown;
  note?: string;
}

export interface BuildVersionSnapshot {
  gitCommitSha: string | null;
  gitBranch: string | null;
  gitDirty: boolean | null;
  nodeVersion: string;
  dbSchemaVersion: number;
  configVersion: string;
  configFileName: string;
  configSha256: string;
}

export interface ParamsSnapshot {
  buildVersion: BuildVersionSnapshot;
  engineStrategyMode: string;
  aiPolicy: string;
  decisionPolicy: string;
  routingMode: string | null;
  preset: string | null;
  enabledStrategies: string[];
  symbolOverride: Record<string, unknown> | null;
  strategyBudget: { riskWeight: number; priority: number } | null;
  /** 当前触发策略实际生效的完整参数对象 */
  effectiveStrategyParams: Record<string, unknown>;
  /** 权益口径与风控水位快照 */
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
  /** 逐道风控门禁明细（含通过项的实际值与阈值） */
  gateChecks: GateCheckRecord[];
  /** 算仓推导快照 */
  sizing: unknown;
  /** 交易所合约精度过滤器快照 */
  exchangeFilters: {
    tickSize: number;
    stepSize: number;
    minQty: number;
    minNotional: number;
    pricePrecision: number;
    quantityPrecision: number;
    status: string;
  } | null;
}

export interface RuntimeEnvSnapshot {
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
}

export interface ExecutionSummarySnapshot {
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
  /** 平仓后回填字段 */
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
}

export interface KlineDigest {
  count1h: number;
  first1hMs: number | null;
  last1hMs: number | null;
  sha256_1h: string | null;
  count4h: number;
  first4hMs: number | null;
  last4hMs: number | null;
  sha256_4h: string | null;
  countBtc4h: number;
  sha256_btc4h: string | null;
}

export interface CompactReplayPayload {
  v: 1;
  barFormat: ['t', 'o', 'h', 'l', 'c', 'v', 'tbv'];
  klines1h: number[][];
  klines4h: number[][];
  btc4hTail: number[][];
}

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
  poolId?: string | null;
  degradeTier?: string | null;
  mtmDdPct?: number | null;
  exitDegradeTier?: string | null;
  exitMtmDdPct?: number | null;
  direction: 'LONG' | 'SHORT';
  stage: OrderLogStage;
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
  anomalyFlags: AnomalyFlagCode[];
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

export interface OrderLogDetailView extends OrderLogSummaryView {
  source?: 'live' | 'db-snapshot';
  strategyContext: StrategyContextSnapshot | null;
  marketEnv: MarketEnvSnapshot | null;
  paramsSnapshot: ParamsSnapshot | null;
  runtimeEnv: RuntimeEnvSnapshot | null;
  executionSummary: ExecutionSummarySnapshot | null;
  replayMeta: {
    available: boolean;
    byteSize: number | null;
    digest: KlineDigest | null;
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
  timeline: Array<{
    id: number;
    atMs: number;
    traceId: string | null;
    kind: string;
    symbol: string | null;
    decisionId: number | null;
    intentId: number | null;
    detail: unknown;
  }>;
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
  schemaVersion: typeof ORDER_LOG_SCHEMA_VERSION;
  orderLog: OrderLogDetailView;
  replayPayload: CompactReplayPayload | null;
}

const SENSITIVE_KEY_RE =
  /(api[_-]?key|api[_-]?secret|secret|token|password|passwd|authorization|signature|cookie|webhook|private[_-]?key|app[_-]?secret)/i;

/** 递归脱敏器：确保任何写入 SQLite / JSONL / 导出的复现包绝不包含密钥或签名。 */
export function sanitizeForLog<T>(value: T, maxDepth = 10): T {
  const seen = new WeakSet<object>();

  const walk = (node: unknown, depth: number): unknown => {
    if (node === null || node === undefined) return node;
    if (typeof node === 'number') return Number.isFinite(node) ? node : null;
    if (typeof node === 'string' || typeof node === 'boolean') return node;
    if (typeof node === 'bigint') return Number(node);
    if (depth <= 0) return '[MAX_DEPTH]';
    if (Array.isArray(node)) {
      if (seen.has(node)) return '[CIRCULAR]';
      seen.add(node);
      return node.map((item) => walk(item, depth - 1));
    }
    if (typeof node === 'object') {
      if (seen.has(node)) return '[CIRCULAR]';
      seen.add(node);
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
        if (SENSITIVE_KEY_RE.test(key)) {
          out[key] = '[REDACTED]';
        } else {
          out[key] = walk(val, depth - 1);
        }
      }
      return out;
    }
    return String(node);
  };

  return walk(value, maxDepth) as T;
}

export function strategyCodeOf(strategyId: string): string {
  if (strategyId === 'chan_trend_c1_4h') return 'C1';
  if (strategyId === 'chan_pullback_p1_4h') return 'P1';
  if (strategyId === 'chan_mtf_c4_1h') return 'C4';
  if (strategyId === 'impulse_f1_1h') return 'F1';
  if (strategyId === 'donchian_trend_4h') return 'DONCHIAN';
  if (strategyId === 'chan_forecast') return 'FORECAST';
  return strategyId.toUpperCase();
}
