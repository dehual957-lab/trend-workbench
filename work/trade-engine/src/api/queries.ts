/**
 * 控制面只读查询：列表永远不 SELECT 大字段，详情才按主键读取。
 */
import type { Db } from '../db/client.ts';
import type { RuntimeConfig } from '../config.ts';
import { listReconcileReports, listScanCompletedEvents, latestPreflightReport } from '../db/audit.ts';
import type { ScanCompletedPayload } from '../scanner/scan-audit.ts';
import type {
  DecisionDetail,
  DecisionSummary,
  EngineEventView,
  ExecutionEventView,
  IntentView,
  LedgerSummary,
  OrderView,
  PreflightReportView,
  ReconcileReportView,
  RuntimeConfigView,
  ScanEventView,
} from './types.ts';

function safeJson<T = unknown>(value: string | null): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

function asStringArray(value: string | null): string[] {
  const parsed = safeJson<unknown>(value);
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
}

interface SlimDecisionRow {
  id: number;
  trace_id: string | null;
  symbol: string;
  timeframe: string;
  closed_bar_time_ms: number;
  model_id: string;
  prompt_version: string;
  latency_ms: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  plan_direction: string;
  plan_entry_mid: number;
  plan_stop_loss: number;
  plan_tp1: number;
  plan_tp2: number | null;
  ai_action: string;
  ai_confidence: number | null;
  ai_size_multiplier: number | null;
  ai_tp_mode: string | null;
  ai_risk_flags_json: string | null;
  ai_reasoning: string | null;
  final_gate_status: string;
  reject_reason: string | null;
  strategy_id?: string | null;
  coin_archetype?: string | null;
  label_source: string | null;
  net_pnl_bps: number | null;
  max_favorable_excursion_bps: number | null;
  max_adverse_excursion_bps: number | null;
  settled_at_ms: number | null;
  created_at_ms: number;
}

const SLIM_COLUMNS = `id, trace_id, symbol, timeframe, closed_bar_time_ms, model_id, prompt_version, latency_ms,
  prompt_tokens, completion_tokens, plan_direction, plan_entry_mid, plan_stop_loss, plan_tp1, plan_tp2,
  ai_action, ai_confidence, ai_size_multiplier, ai_tp_mode, ai_risk_flags_json, ai_reasoning,
  final_gate_status, reject_reason, strategy_id, coin_archetype, label_source, net_pnl_bps, max_favorable_excursion_bps,
  max_adverse_excursion_bps, settled_at_ms, created_at_ms`;

function toDecisionSummary(row: SlimDecisionRow): DecisionSummary {
  return {
    id: row.id,
    traceId: row.trace_id,
    symbol: row.symbol,
    timeframe: row.timeframe,
    closedBarTimeMs: row.closed_bar_time_ms,
    modelId: row.model_id,
    promptVersion: row.prompt_version,
    latencyMs: row.latency_ms,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    planDirection: row.plan_direction,
    planEntryMid: row.plan_entry_mid,
    planStopLoss: row.plan_stop_loss,
    planTp1: row.plan_tp1,
    planTp2: row.plan_tp2,
    aiAction: row.ai_action,
    aiConfidence: row.ai_confidence,
    aiSizeMultiplier: row.ai_size_multiplier,
    aiTpMode: row.ai_tp_mode,
    aiRiskFlags: asStringArray(row.ai_risk_flags_json),
    aiReasoning: row.ai_reasoning,
    finalGateStatus: row.final_gate_status,
    rejectReason: row.reject_reason,
    strategyId: row.strategy_id ?? null,
    coinArchetype: row.coin_archetype ?? null,
    labelSource: row.label_source,
    netPnlBps: row.net_pnl_bps,
    mfeBps: row.max_favorable_excursion_bps,
    maeBps: row.max_adverse_excursion_bps,
    settledAtMs: row.settled_at_ms,
    createdAtMs: row.created_at_ms,
  };
}

export function listDecisions(
  db: Db,
  options: { limit?: number; before?: number; symbol?: string; action?: string; status?: string } = {},
): DecisionSummary[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (options.before !== undefined) {
    where.push('id < ?');
    params.push(options.before);
  }
  if (options.symbol) {
    where.push('symbol = ?');
    params.push(options.symbol);
  }
  if (options.action) {
    where.push('ai_action = ?');
    params.push(options.action);
  }
  if (options.status) {
    where.push('final_gate_status = ?');
    params.push(options.status);
  }
  const limit = Math.max(1, Math.min(200, options.limit ?? 50));
  const sql = `SELECT ${SLIM_COLUMNS} FROM ai_decisions
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY id DESC LIMIT ?`;
  params.push(limit);
  return db.all<SlimDecisionRow>(sql, params).map(toDecisionSummary);
}

interface FullDecisionRow extends SlimDecisionRow {
  input_snapshot_json: string;
  raw_response_text: string | null;
}

interface IntentRowLike {
  id: number;
  decision_id: number;
  mode: string;
  client_order_id: string;
  symbol: string;
  side: string;
  planned_entry: number;
  planned_qty: number;
  net_filled_qty: number;
  avg_entry_price: number | null;
  planned_stop: number;
  planned_tp1: number;
  planned_tp2: number | null;
  risk_usd: number;
  state: string;
  realized_pnl_usd: number | null;
  realized_fee_usd: number | null;
  realized_funding_usd: number | null;
  created_at_ms: number;
  updated_at_ms: number;
}

interface OrderRowLike {
  id: number;
  intent_id: number;
  role: string;
  client_order_id: string;
  exchange_order_id: string | null;
  order_type: string;
  side: string;
  reduce_only: number;
  working_type: string | null;
  price: number;
  stop_price: number;
  qty: number;
  filled_qty: number;
  avg_fill_price: number | null;
  fee_usd: number;
  status: string;
  updated_at_ms: number;
}

function toIntentView(row: IntentRowLike): IntentView {
  return {
    id: row.id,
    decisionId: row.decision_id,
    mode: row.mode,
    clientOrderId: row.client_order_id,
    symbol: row.symbol,
    side: row.side,
    plannedEntry: row.planned_entry,
    plannedQty: row.planned_qty,
    netFilledQty: row.net_filled_qty,
    avgEntryPrice: row.avg_entry_price,
    plannedStop: row.planned_stop,
    plannedTp1: row.planned_tp1,
    plannedTp2: row.planned_tp2,
    riskUsd: row.risk_usd,
    state: row.state,
    realizedPnlUsd: row.realized_pnl_usd,
    realizedFeeUsd: row.realized_fee_usd,
    realizedFundingUsd: row.realized_funding_usd,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function toOrderView(row: OrderRowLike): OrderView {
  return {
    id: row.id,
    intentId: row.intent_id,
    role: row.role,
    clientOrderId: row.client_order_id,
    exchangeOrderId: row.exchange_order_id,
    orderType: row.order_type,
    side: row.side,
    reduceOnly: row.reduce_only === 1,
    workingType: row.working_type,
    price: row.price,
    stopPrice: row.stop_price,
    qty: row.qty,
    filledQty: row.filled_qty,
    avgFillPrice: row.avg_fill_price,
    feeUsd: row.fee_usd,
    status: row.status,
    updatedAtMs: row.updated_at_ms,
  };
}

export function getDecisionDetail(db: Db, id: number): DecisionDetail | null {
  const row = db.get<FullDecisionRow>(`SELECT ${SLIM_COLUMNS}, input_snapshot_json, raw_response_text
    FROM ai_decisions WHERE id = ?`, [id]);
  if (!row) return null;
  const summary = toDecisionSummary(row);
  const audit = db.get<{
    trace_id: string;
    sizing_json: string | null;
    gate_json: string | null;
    execution_json: string | null;
    ai_failure_code: string | null;
    counterfactual_outcome: string | null;
    updated_at_ms: number;
  }>('SELECT * FROM decision_audit WHERE decision_id = ?', [id]);
  const intents = db.all<IntentRowLike>('SELECT * FROM trade_intents WHERE decision_id = ? ORDER BY id ASC', [id]);
  const orders = db.all<OrderRowLike>(
    `SELECT * FROM broker_orders WHERE intent_id IN (SELECT id FROM trade_intents WHERE decision_id = ?) ORDER BY id ASC`,
    [id],
  );
  const intentIds = intents.map((item) => item.id);
  const eventConditions: string[] = ['decision_id = ?'];
  const eventParams: Array<string | number> = [id];
  if (row.trace_id) {
    eventConditions.push('trace_id = ?');
    eventParams.push(row.trace_id);
  }
  if (intentIds.length > 0) {
    eventConditions.push(`intent_id IN (${intentIds.map(() => '?').join(',')})`);
    eventParams.push(...intentIds);
  }
  const events = db.all<{
    id: number;
    at_ms: number;
    trace_id: string | null;
    kind: string;
    symbol: string | null;
    decision_id: number | null;
    intent_id: number | null;
    detail_json: string | null;
  }>(
    `SELECT DISTINCT id, at_ms, trace_id, kind, symbol, decision_id, intent_id, detail_json
       FROM engine_events
      WHERE ${eventConditions.join(' OR ')}
      ORDER BY at_ms ASC, id ASC
      LIMIT 300`,
    eventParams,
  );

  const ordersByIntent = new Map<number, OrderView[]>();
  for (const order of orders) {
    const list = ordersByIntent.get(order.intent_id) ?? [];
    list.push(toOrderView(order));
    ordersByIntent.set(order.intent_id, list);
  }

  const eventViews: EngineEventView[] = events.map((event) => ({
    id: event.id,
    atMs: event.at_ms,
    traceId: event.trace_id,
    kind: event.kind,
    symbol: event.symbol,
    decisionId: event.decision_id,
    intentId: event.intent_id,
    detail: safeJson(event.detail_json),
  }));

  return {
    ...summary,
    inputSnapshot: safeJson(row.input_snapshot_json),
    rawResponseText: row.raw_response_text,
    audit: audit
      ? {
          traceId: audit.trace_id,
          sizing: safeJson(audit.sizing_json),
          gate: safeJson(audit.gate_json),
          execution: safeJson(audit.execution_json),
          aiFailureCode: audit.ai_failure_code,
          counterfactualOutcome: audit.counterfactual_outcome,
          updatedAtMs: audit.updated_at_ms,
        }
      : null,
    intents: intents.map((intent) => ({ ...toIntentView(intent), orders: ordersByIntent.get(intent.id) ?? [] })),
    events: eventViews,
  };
}

interface ClosedIntentRow {
  id: number;
  decision_id: number;
  realized_pnl_usd: number | null;
  realized_fee_usd: number | null;
  realized_funding_usd: number | null;
  avg_entry_price: number | null;
  net_filled_qty: number;
  updated_at_ms: number;
}

export function ledgerSummary(db: Db, options: { fromMs?: number; toMs?: number } = {}): LedgerSummary {
  const where = [`state = 'CLOSED'`];
  const params: number[] = [];
  if (options.fromMs !== undefined) {
    where.push('updated_at_ms >= ?');
    params.push(options.fromMs);
  }
  if (options.toMs !== undefined) {
    where.push('updated_at_ms <= ?');
    params.push(options.toMs);
  }
  const rows = db.all<ClosedIntentRow>(
    `SELECT id, decision_id, realized_pnl_usd, realized_fee_usd, realized_funding_usd,
            avg_entry_price, net_filled_qty, updated_at_ms
       FROM trade_intents WHERE ${where.join(' AND ')} ORDER BY updated_at_ms ASC`,
    params,
  );

  let wins = 0;
  let losses = 0;
  let net = 0;
  let fees = 0;
  let funding = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let bpsWeighted = 0;
  let bpsBase = 0;
  const equityCurve: LedgerSummary['equityCurve'] = [];
  let cumulative = 0;
  for (const row of rows) {
    const netPnl = row.realized_pnl_usd ?? 0;
    const fee = row.realized_fee_usd ?? 0;
    const fund = row.realized_funding_usd ?? 0;
    net += netPnl;
    fees += fee;
    funding += fund;
    cumulative += netPnl;
    if (netPnl > 0) wins += 1;
    else if (netPnl < 0) losses += 1;
    if (netPnl > 0) grossProfit += netPnl;
    if (netPnl < 0) grossLoss += Math.abs(netPnl);
    const notionalBase = (row.avg_entry_price ?? 0) * row.net_filled_qty;
    if (notionalBase > 0) {
      bpsWeighted += (netPnl / notionalBase) * 10_000 * notionalBase;
      bpsBase += notionalBase;
    }
    equityCurve.push({ atMs: row.updated_at_ms, netUsd: netPnl, cumulativeUsd: cumulative });
  }

  const decisionsByStatus = db
    .all<{ final_gate_status: string; count: number }>(
      'SELECT final_gate_status, COUNT(*) AS count FROM ai_decisions GROUP BY final_gate_status ORDER BY count DESC',
    )
    .map((row) => ({ status: row.final_gate_status, count: Number(row.count) }));

  const counterfactual = db
    .all<{
      status: string;
      outcome: string | null;
      count: number;
      avg_net: number | null;
      avg_mfe: number | null;
      avg_mae: number | null;
    }>(
      `SELECT d.final_gate_status AS status, a.counterfactual_outcome AS outcome, COUNT(*) AS count,
              AVG(d.net_pnl_bps) AS avg_net,
              AVG(d.max_favorable_excursion_bps) AS avg_mfe,
              AVG(d.max_adverse_excursion_bps) AS avg_mae
         FROM ai_decisions d
         LEFT JOIN decision_audit a ON a.decision_id = d.id
        WHERE d.label_source = 'COUNTERFACTUAL'
        GROUP BY d.final_gate_status, a.counterfactual_outcome
        ORDER BY count DESC`,
    )
    .map((row) => ({
      status: row.status,
      outcome: row.outcome,
      count: Number(row.count),
      averageNetBps: row.avg_net === null ? null : round2(Number(row.avg_net)),
      averageMfeBps: row.avg_mfe === null ? null : round2(Number(row.avg_mfe)),
      averageMaeBps: row.avg_mae === null ? null : round2(Number(row.avg_mae)),
    }));

  return {
    fromMs: options.fromMs ?? null,
    toMs: options.toMs ?? null,
    closedTrades: rows.length,
    wins,
    losses,
    winRate: rows.length > 0 ? wins / rows.length : null,
    netPnlUsd: round4(net),
    grossPnlUsd: round4(net + fees + funding),
    feesUsd: round4(fees),
    fundingUsd: round4(funding),
    profitFactor: grossLoss > 0 ? round4(grossProfit / grossLoss) : null,
    averageNetBps: bpsBase > 0 ? round2(bpsWeighted / bpsBase) : null,
    equityCurve,
    decisionsByStatus,
    counterfactual,
  };
}

export function reconcileReportViews(db: Db, limit = 20): ReconcileReportView[] {
  return listReconcileReports(db, limit).map((row) => {
    const issues = safeJson<ReconcileReportView['issues']>(row.issues_json) ?? [];
    const summary = safeJson<Record<string, unknown>>(row.summary_json) ?? {};
    return {
      id: row.id,
      trigger: row.trigger,
      startedAtMs: row.started_at_ms,
      finishedAtMs: row.finished_at_ms,
      durationMs: Math.max(0, row.finished_at_ms - row.started_at_ms),
      clean: row.clean === 1,
      blocking: row.blocking,
      issues: Array.isArray(issues) ? issues : [],
      summary,
      createdAtMs: row.created_at_ms,
    };
  });
}

/** 最近扫描审计：直接读 SCAN_COMPLETED 事件，不依赖是否产生了成交决策。 */
export function recentScanEvents(db: Db, limit = 5): ScanEventView[] {
  const events: ScanEventView[] = [];
  for (const row of listScanCompletedEvents(db, limit)) {
    const detail = safeJson<Partial<ScanCompletedPayload>>(row.detail_json);
    if (!detail || typeof detail.barCloseMs !== 'number') continue;
    events.push({
      id: row.id,
      atMs: row.at_ms,
      barOpenMs: Number(detail.barOpenMs ?? 0),
      barCloseMs: Number(detail.barCloseMs),
      timeframe: typeof detail.timeframe === 'string' ? detail.timeframe : '',
      trigger: typeof detail.trigger === 'string' ? detail.trigger : '',
      startedAtMs: Number(detail.startedAtMs ?? row.at_ms),
      finishedAtMs: Number(detail.finishedAtMs ?? row.at_ms),
      durationMs: Number(detail.durationMs ?? 0),
      counts: detail.counts ?? {},
      strategyCounts: detail.strategyCounts ?? {},
      symbols: Array.isArray(detail.symbols) ? detail.symbols : [],
    });
  }
  return events;
}

/** 最近的真实下单执行事件：前端据此弹桌面通知，按 id 去重。 */
export function recentExecutionEvents(db: Db, limit = 8): ExecutionEventView[] {
  const rows = db.all<{
    id: number;
    at_ms: number;
    kind: string;
    symbol: string | null;
    decision_id: number | null;
    trace_id: string | null;
    detail_json: string | null;
  }>(
    `SELECT id, at_ms, kind, symbol, decision_id, trace_id, detail_json
       FROM engine_events
      WHERE kind IN ('ORDER_SUBMITTED', 'EXECUTION_FINISHED')
      ORDER BY id DESC
      LIMIT ?`,
    [Math.min(50, Math.max(1, limit))],
  );
  return rows.map((row) => {
    const detail = safeJson<Record<string, unknown>>(row.detail_json) ?? {};
    const tpOrders = Array.isArray(detail.tpOrders)
      ? detail.tpOrders.filter((item): item is string => typeof item === 'string')
      : [];
    return {
      id: row.id,
      atMs: row.at_ms,
      kind: row.kind === 'ORDER_SUBMITTED' ? 'ORDER_SUBMITTED' : 'EXECUTION_FINISHED',
      symbol: row.symbol,
      decisionId: row.decision_id,
      traceId: row.trace_id,
      status: typeof detail.status === 'string' ? detail.status : null,
      filledQty: typeof detail.filledQty === 'number' ? detail.filledQty : null,
      avgEntryPrice: typeof detail.avgEntryPrice === 'number' ? detail.avgEntryPrice : null,
      stopLossOrderId: typeof detail.stopLossOrderId === 'string' ? detail.stopLossOrderId : null,
      tpOrders,
      detail: typeof detail.detail === 'string' ? detail.detail : null,
    };
  });
}

export function latestPreflightView(db: Db): PreflightReportView | null {
  const row = latestPreflightReport(db);
  if (!row) return null;
  return {
    id: row.id,
    mode: row.mode,
    passCount: row.pass_count,
    warnCount: row.warn_count,
    failCount: row.fail_count,
    results: safeJson(row.results_json),
    source: row.source,
    createdAtMs: row.created_at_ms,
  };
}

export function configView(config: RuntimeConfig): RuntimeConfigView {
  let aiHost = '';
  try {
    aiHost = new URL(config.ai.baseUrl).hostname;
  } catch {
    aiHost = config.ai.baseUrl;
  }
  let baseHost = '';
  try {
    baseHost = new URL(config.binance.baseUrl).hostname;
  } catch {
    baseHost = config.binance.baseUrl;
  }
  return {
    mode: config.mode,
    baseUrlHost: baseHost,
    configPath: config.configPath,
    live: config.live,
    ai: {
      model: config.ai.model,
      baseUrlHost: aiHost,
      promptVersion: config.ai.promptVersion,
      schemaVersion: config.ai.schemaVersion,
      temperature: config.ai.temperature,
      maxTokens: config.ai.maxTokens,
      timeoutMs: config.ai.timeoutMs,
    },
    symbols: config.live.symbols.map((item) => ({
      symbol: item.symbol,
      enabled: item.enabled,
      timeframe: item.timeframe,
      higherTimeframe: item.higherTimeframe,
    })),
    notify: {
      feishu: Boolean(
        config.notify.feishuWebhook ||
          (config.notify.feishuAppId && config.notify.feishuAppSecret && config.notify.feishuChatId),
      ),
      telegram: Boolean(config.notify.telegramBotToken && config.notify.telegramChatId),
    },
  };
}

export function listGlobalEvents(
  db: Db,
  options: {
    limit?: number;
    beforeId?: number;
    kind?: string;
    symbol?: string;
    traceId?: string;
    intentId?: number;
    decisionId?: number;
    fromMs?: number;
    toMs?: number;
  } = {},
): { items: EngineEventView[]; nextBeforeId: number | null } {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (options.beforeId !== undefined) {
    where.push('id < ?');
    params.push(options.beforeId);
  }
  if (options.kind) {
    where.push('kind = ?');
    params.push(options.kind);
  }
  if (options.symbol) {
    where.push('symbol = ?');
    params.push(options.symbol);
  }
  if (options.traceId) {
    where.push('trace_id = ?');
    params.push(options.traceId);
  }
  if (options.intentId !== undefined) {
    where.push('intent_id = ?');
    params.push(options.intentId);
  }
  if (options.decisionId !== undefined) {
    where.push('decision_id = ?');
    params.push(options.decisionId);
  }
  if (options.fromMs !== undefined) {
    where.push('at_ms >= ?');
    params.push(options.fromMs);
  }
  if (options.toMs !== undefined) {
    where.push('at_ms <= ?');
    params.push(options.toMs);
  }
  const limit = Math.max(1, Math.min(200, options.limit ?? 50));
  params.push(limit + 1);
  const rows = db.all<{
    id: number;
    at_ms: number;
    trace_id: string | null;
    kind: string;
    symbol: string | null;
    decision_id: number | null;
    intent_id: number | null;
    detail_json: string | null;
  }>(
    `SELECT id, at_ms, trace_id, kind, symbol, decision_id, intent_id, detail_json
       FROM engine_events
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY id DESC
      LIMIT ?`,
    params,
  );
  const hasMore = rows.length > limit;
  const sliced = hasMore ? rows.slice(0, limit) : rows;
  const items: EngineEventView[] = sliced.map((event) => ({
    id: event.id,
    atMs: event.at_ms,
    traceId: event.trace_id,
    kind: event.kind,
    symbol: event.symbol,
    decisionId: event.decision_id,
    intentId: event.intent_id,
    detail: safeJson(event.detail_json),
  }));
  return {
    items,
    nextBeforeId: hasMore && items.length > 0 ? items[items.length - 1]!.id : null,
  };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}