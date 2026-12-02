/**
 * 账本强类型读写层。
 *
 * 契约 §五 的 5 张表是唯一真相；本文件是所有写入的唯一入口，原因有三：
 *   1. final_gate_status / label_source / state / role 在 SQL 里只有部分带 CHECK，
 *      TypeScript 联合类型 + 运行时白名单是第二道闸门（脏状态不许入库）。
 *   2. 幂等：insertDecision 遇 UNIQUE 冲突返回既有 id（重启重放不得产生第二行）；
 *      insertIntent 遇 client_order_id 冲突返回 null，调用方必须当作「已存在，别再下单」。
 *   3. 所有时间戳统一由调用方传入，便于混沌测试用可控时钟复现。
 */
import crypto from 'node:crypto';
import type { Db, SqlValue } from './client.ts';
import type { AiAction, TpMode } from '../ai/schema.ts';
import { isFinalGateStatus, type FinalGateStatus, type HealthState } from '../risk/guard.ts';

export const INTENT_STATES = [
  'PENDING_SUBMIT',
  'ENTRY_FILLED',
  'EXIT_PROTECTED',
  'CLOSED',
  'CANCELED',
  'ERROR_RECONCILE',
] as const;
export type IntentState = (typeof INTENT_STATES)[number];

export const ORDER_ROLES = ['ENTRY', 'STOP_LOSS', 'TP1', 'TP2', 'EMERGENCY_CLOSE'] as const;
export type OrderRole = (typeof ORDER_ROLES)[number];

export const LABEL_SOURCES = ['LIVE_FILL', 'PAPER_FILL', 'COUNTERFACTUAL'] as const;
export type LabelSource = (typeof LABEL_SOURCES)[number];

export function decisionHash(symbol: string, timeframe: string, closedBarTimeMs: number, promptVersion: string): string {
  return crypto.createHash('sha256').update(`${symbol}|${timeframe}|${closedBarTimeMs}|${promptVersion}`).digest('hex');
}

export interface DecisionInsert {
  decisionHash?: string;
  traceId?: string | null;
  symbol: string;
  timeframe: string;
  closedBarTimeMs: number;
  modelId: string;
  promptVersion: string;
  latencyMs: number;
  promptTokens?: number | null;
  completionTokens?: number | null;
  planDirection: 'LONG' | 'SHORT';
  planEntryMid: number;
  planStopLoss: number;
  planTp1: number;
  planTp2?: number | null;
  inputSnapshotJson: string;
  rawResponseText?: string | null;
  aiAction: AiAction;
  aiConfidence?: number | null;
  aiSizeMultiplier?: number | null;
  aiTpMode?: TpMode | 'TRAILING_ONLY' | null;
  aiRiskFlagsJson?: string | null;
  aiReasoning?: string | null;
  finalGateStatus: FinalGateStatus;
  rejectReason?: string | null;
  strategyId?: string | null;
  coinArchetype?: string | null;
  poolId?: string | null;
  degradeTier?: string | null;
  mtmDdPct?: number | null;
  createdAtMs: number;
}

export interface DecisionRow {
  id: number;
  decision_hash: string;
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
  input_snapshot_json: string;
  raw_response_text: string | null;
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
  pool_id?: string | null;
  degrade_tier?: string | null;
  mtm_dd_pct?: number | null;
  label_source: string | null;
  net_pnl_bps: number | null;
  max_favorable_excursion_bps: number | null;
  max_adverse_excursion_bps: number | null;
  settled_at_ms: number | null;
  created_at_ms: number;
}

const nz = (value: SqlValue | undefined): SqlValue => (value === undefined ? null : value);

export function insertDecision(db: Db, input: DecisionInsert): { id: number; duplicate: boolean } {
  if (!isFinalGateStatus(input.finalGateStatus)) {
    throw new Error(`非法 final_gate_status: ${String(input.finalGateStatus)}`);
  }
  const hash = input.decisionHash ?? decisionHash(input.symbol, input.timeframe, input.closedBarTimeMs, input.promptVersion);
  const existing = db.get<{ id: number }>('SELECT id FROM ai_decisions WHERE decision_hash = ?', [hash]);
  if (existing) return { id: existing.id, duplicate: true };

  const result = db.run(
    `INSERT INTO ai_decisions
      (decision_hash, trace_id, symbol, timeframe, closed_bar_time_ms, model_id, prompt_version, latency_ms,
       prompt_tokens, completion_tokens, plan_direction, plan_entry_mid, plan_stop_loss, plan_tp1, plan_tp2,
       input_snapshot_json, raw_response_text, ai_action, ai_confidence, ai_size_multiplier, ai_tp_mode,
       ai_risk_flags_json, ai_reasoning, final_gate_status, reject_reason, strategy_id, coin_archetype,
       pool_id, degrade_tier, mtm_dd_pct, created_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      hash,
      nz(input.traceId),
      input.symbol,
      input.timeframe,
      input.closedBarTimeMs,
      input.modelId,
      input.promptVersion,
      input.latencyMs,
      nz(input.promptTokens),
      nz(input.completionTokens),
      input.planDirection,
      input.planEntryMid,
      input.planStopLoss,
      input.planTp1,
      nz(input.planTp2),
      input.inputSnapshotJson,
      nz(input.rawResponseText),
      input.aiAction,
      nz(input.aiConfidence),
      nz(input.aiSizeMultiplier),
      nz(input.aiTpMode),
      nz(input.aiRiskFlagsJson),
      nz(input.aiReasoning),
      input.finalGateStatus,
      nz(input.rejectReason),
      nz(input.strategyId),
      nz(input.coinArchetype),
      nz(input.poolId),
      nz(input.degradeTier),
      nz(input.mtmDdPct),
      input.createdAtMs,
    ],
  );
  return { id: result.lastInsertRowid, duplicate: false };
}

export interface DecisionAiPatch {
  modelId: string;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  rawResponseText: string | null;
  aiAction: AiAction;
  aiConfidence: number;
  aiSizeMultiplier: number;
  aiTpMode: TpMode;
  aiRiskFlagsJson: string;
  aiReasoning: string;
}

/** PLAN_FIRST：AI 顾问结果异步回填到已经落库的决策行。 */
export function updateDecisionAi(db: Db, decisionId: number, patch: DecisionAiPatch): void {
  db.run(
    `UPDATE ai_decisions
        SET model_id = ?, latency_ms = ?, prompt_tokens = ?, completion_tokens = ?, raw_response_text = ?,
            ai_action = ?, ai_confidence = ?, ai_size_multiplier = ?, ai_tp_mode = ?,
            ai_risk_flags_json = ?, ai_reasoning = ?
      WHERE id = ?`,
    [
      patch.modelId,
      patch.latencyMs,
      nz(patch.promptTokens),
      nz(patch.completionTokens),
      nz(patch.rawResponseText),
      patch.aiAction,
      patch.aiConfidence,
      patch.aiSizeMultiplier,
      patch.aiTpMode,
      patch.aiRiskFlagsJson,
      patch.aiReasoning,
      decisionId,
    ],
  );
}

export interface IntentInsert {
  decisionId: number;
  mode: 'PAPER' | 'LIVE';
  clientOrderId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  plannedEntry: number;
  plannedQty: number;
  plannedStop: number;
  initialStop?: number | null;
  stopDriver?: string | null;
  plannedTp1: number;
  plannedTp2?: number | null;
  riskUsd: number;
  strategyId?: string | null;
  coinArchetype?: string | null;
  maxHoldExitAtMs?: number | null;
  poolId?: string;
  entryDegradeTier?: string | null;
  entryMtmDdPct?: number | null;
  leverage?: number;
  maxSlotNotionalPct?: number | null;
  state: IntentState;
  nowMs: number;
}

export interface IntentRow {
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
  initial_stop?: number | null;
  divergence_trim_done?: number;
  stop_driver?: string | null;
  strategy_id?: string | null;
  coin_archetype?: string | null;
  max_hold_exit_at_ms?: number | null;
  pool_id?: string;
  entry_degrade_tier?: string | null;
  entry_mtm_dd_pct?: number | null;
  leverage?: number;
  max_slot_notional_pct?: number | null;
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

/** 返回 null 表示 client_order_id 已存在（幂等命中，绝不能再下单）。 */
export function insertIntent(db: Db, input: IntentInsert): number | null {
  const existing = db.get<{ id: number }>('SELECT id FROM trade_intents WHERE client_order_id = ?', [input.clientOrderId]);
  if (existing) return null;
  const result = db.run(
    `INSERT INTO trade_intents
      (decision_id, mode, client_order_id, symbol, side, planned_entry, planned_qty, net_filled_qty,
       avg_entry_price, planned_stop, initial_stop, divergence_trim_done, stop_driver, strategy_id, coin_archetype,
       max_hold_exit_at_ms, pool_id, entry_degrade_tier, entry_mtm_dd_pct, leverage, max_slot_notional_pct,
       planned_tp1, planned_tp2, risk_usd, state, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,0,NULL,?,?,0,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      input.decisionId,
      input.mode,
      input.clientOrderId,
      input.symbol,
      input.side,
      input.plannedEntry,
      input.plannedQty,
      input.plannedStop,
      input.initialStop ?? input.plannedStop,
      nz(input.stopDriver ?? 'INITIAL'),
      nz(input.strategyId),
      nz(input.coinArchetype),
      nz(input.maxHoldExitAtMs),
      input.poolId ?? 'LEGACY',
      nz(input.entryDegradeTier),
      nz(input.entryMtmDdPct),
      input.leverage ?? 1,
      nz(input.maxSlotNotionalPct),
      input.plannedTp1,
      nz(input.plannedTp2),
      input.riskUsd,
      input.state,
      input.nowMs,
      input.nowMs,
    ],
  );
  return result.lastInsertRowid;
}

export function findIntentByClientOrderId(db: Db, clientOrderId: string): IntentRow | undefined {
  return db.get<IntentRow>('SELECT * FROM trade_intents WHERE client_order_id = ?', [clientOrderId]);
}

export function getIntent(db: Db, id: number): IntentRow | undefined {
  return db.get<IntentRow>('SELECT * FROM trade_intents WHERE id = ?', [id]);
}

export interface IntentPatch {
  state?: IntentState;
  netFilledQty?: number;
  avgEntryPrice?: number | null;
  plannedStop?: number;
  initialStop?: number | null;
  divergenceTrimDone?: boolean;
  stopDriver?: string | null;
  realizedPnlUsd?: number | null;
  realizedFeeUsd?: number | null;
  realizedFundingUsd?: number | null;
  exitReason?: string | null;
}

export function updateIntent(db: Db, id: number, patch: IntentPatch, nowMs: number): void {
  const sets: string[] = [];
  const params: SqlValue[] = [];
  const push = (column: string, value: SqlValue) => {
    sets.push(`${column} = ?`);
    params.push(value);
  };
  if (patch.state !== undefined) push('state', patch.state);
  if (patch.netFilledQty !== undefined) push('net_filled_qty', patch.netFilledQty);
  if (patch.avgEntryPrice !== undefined) push('avg_entry_price', nz(patch.avgEntryPrice));
  if (patch.plannedStop !== undefined) push('planned_stop', patch.plannedStop);
  if (patch.initialStop !== undefined) push('initial_stop', nz(patch.initialStop));
  if (patch.divergenceTrimDone !== undefined) push('divergence_trim_done', patch.divergenceTrimDone ? 1 : 0);
  if (patch.stopDriver !== undefined) push('stop_driver', nz(patch.stopDriver));
  if (patch.realizedPnlUsd !== undefined) push('realized_pnl_usd', nz(patch.realizedPnlUsd));
  if (patch.realizedFeeUsd !== undefined) push('realized_fee_usd', nz(patch.realizedFeeUsd));
  if (patch.realizedFundingUsd !== undefined) push('realized_funding_usd', nz(patch.realizedFundingUsd));
  if (patch.exitReason !== undefined) push('exit_reason', nz(patch.exitReason));
  push('updated_at_ms', nowMs);
  params.push(id);
  db.run(`UPDATE trade_intents SET ${sets.join(', ')} WHERE id = ?`, params);
}

export function openIntents(db: Db): IntentRow[] {
  return db.all<IntentRow>(
    `SELECT * FROM trade_intents WHERE state IN ('PENDING_SUBMIT','ENTRY_FILLED','EXIT_PROTECTED','ERROR_RECONCILE') ORDER BY id ASC`,
  );
}

/** 按逻辑池聚合当前活跃意图（含 PENDING_SUBMIT，防止并发重复占槽）。 */
export function openIntentsByPool(db: Db): Map<string, IntentRow[]> {
  const map = new Map<string, IntentRow[]>();
  for (const row of openIntents(db)) {
    const pid = row.pool_id ?? 'LEGACY';
    const list = map.get(pid);
    if (list) list.push(row);
    else map.set(pid, [row]);
  }
  return map;
}

/** 保守计算单条意图占用的名义价值（取计划名义与已成交名义的较大值，PENDING_SUBMIT 亦计入）。 */
export function intentNotionalUsd(row: IntentRow): number {
  const planned = Math.abs(row.planned_qty) * Math.max(0, row.planned_entry);
  const filledPx = row.avg_entry_price ?? row.planned_entry;
  const filled = Math.abs(row.net_filled_qty) * Math.max(0, filledPx);
  return Math.max(planned, filled);
}

/** 计算单条活跃意图当前暴露到止损的开放风险（USD）。 */
export function intentOpenRiskUsd(row: IntentRow): number {
  const qty = Math.max(Math.abs(row.net_filled_qty), Math.abs(row.planned_qty));
  const entry = row.avg_entry_price ?? row.planned_entry;
  const stopDist = Math.abs(entry - row.planned_stop);
  const derived = qty * stopDist;
  if (Number.isFinite(derived) && derived > 0) return derived;
  return Math.max(0, row.risk_usd);
}

export function allIntents(db: Db): IntentRow[] {
  return db.all<IntentRow>('SELECT * FROM trade_intents ORDER BY id ASC');
}

export interface BrokerOrderInsert {
  intentId: number;
  role: OrderRole;
  clientOrderId: string;
  exchangeOrderId?: string | null;
  orderType: string;
  side: string;
  reduceOnly: boolean;
  workingType?: string | null;
  price?: number | null;
  stopPrice?: number | null;
  qty: number;
  status: string;
  rawResponseJson?: string | null;
  nowMs: number;
}

export interface BrokerOrderRow {
  id: number;
  intent_id: number;
  role: string;
  client_order_id: string;
  exchange_order_id: string | null;
  order_type: string;
  side: string;
  reduce_only: number;
  working_type: string | null;
  price: number | null;
  stop_price: number | null;
  qty: number;
  filled_qty: number;
  avg_fill_price: number | null;
  fee_usd: number;
  status: string;
  raw_response_json: string | null;
  updated_at_ms: number;
}

export function insertBrokerOrder(db: Db, input: BrokerOrderInsert): number {
  const result = db.run(
    `INSERT INTO broker_orders
      (intent_id, role, client_order_id, exchange_order_id, order_type, side, reduce_only, working_type,
       price, stop_price, qty, filled_qty, avg_fill_price, fee_usd, status, raw_response_json, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,0,NULL,0,?,?,?)`,
    [
      input.intentId,
      input.role,
      input.clientOrderId,
      nz(input.exchangeOrderId),
      input.orderType,
      input.side,
      input.reduceOnly ? 1 : 0,
      nz(input.workingType),
      nz(input.price),
      nz(input.stopPrice),
      input.qty,
      input.status,
      nz(input.rawResponseJson),
      input.nowMs,
    ],
  );
  return result.lastInsertRowid;
}

export interface BrokerOrderPatch {
  exchangeOrderId?: string | null;
  status?: string;
  filledQty?: number;
  avgFillPrice?: number | null;
  feeUsd?: number;
  rawResponseJson?: string | null;
}

export function updateBrokerOrderByClientId(db: Db, clientOrderId: string, patch: BrokerOrderPatch, nowMs: number): void {
  const sets: string[] = [];
  const params: SqlValue[] = [];
  if (patch.exchangeOrderId !== undefined) {
    sets.push('exchange_order_id = ?');
    params.push(nz(patch.exchangeOrderId));
  }
  if (patch.status !== undefined) {
    sets.push('status = ?');
    params.push(patch.status);
  }
  if (patch.filledQty !== undefined) {
    sets.push('filled_qty = ?');
    params.push(patch.filledQty);
  }
  if (patch.avgFillPrice !== undefined) {
    sets.push('avg_fill_price = ?');
    params.push(nz(patch.avgFillPrice));
  }
  if (patch.feeUsd !== undefined) {
    sets.push('fee_usd = ?');
    params.push(patch.feeUsd);
  }
  if (patch.rawResponseJson !== undefined) {
    sets.push('raw_response_json = ?');
    params.push(nz(patch.rawResponseJson));
  }
  sets.push('updated_at_ms = ?');
  params.push(nowMs);
  params.push(clientOrderId);
  db.run(`UPDATE broker_orders SET ${sets.join(', ')} WHERE client_order_id = ?`, params);
}

export function getBrokerOrder(db: Db, clientOrderId: string): BrokerOrderRow | undefined {
  return db.get<BrokerOrderRow>('SELECT * FROM broker_orders WHERE client_order_id = ?', [clientOrderId]);
}

/**
 * 幂等写订单映射：重启后补挂同一张保护单（client_order_id 相同）时更新而不是抛 UNIQUE。
 * 这是「进程被杀在挂单成功与落库之间」这条路径上唯一安全的写法。
 */
export function upsertBrokerOrder(db: Db, input: BrokerOrderInsert): number {
  const existing = getBrokerOrder(db, input.clientOrderId);
  if (existing) {
    updateBrokerOrderByClientId(
      db,
      input.clientOrderId,
      {
        exchangeOrderId: input.exchangeOrderId ?? null,
        status: input.status,
        rawResponseJson: input.rawResponseJson ?? null,
      },
      input.nowMs,
    );
    return existing.id;
  }
  try {
    return insertBrokerOrder(db, input);
  } catch (error) {
    if (!/UNIQUE constraint failed/i.test((error as Error).message)) throw error;
    const raced = getBrokerOrder(db, input.clientOrderId);
    return raced?.id ?? 0;
  }
}

export function ordersForIntent(db: Db, intentId: number): BrokerOrderRow[] {
  return db.all<BrokerOrderRow>('SELECT * FROM broker_orders WHERE intent_id = ? ORDER BY id ASC', [intentId]);
}

export function openOrdersForIntent(db: Db, intentId: number): BrokerOrderRow[] {
  return db.all<BrokerOrderRow>(
    `SELECT * FROM broker_orders WHERE intent_id = ? AND status IN ('NEW','PARTIALLY_FILLED') ORDER BY id ASC`,
    [intentId],
  );
}

export interface HealthPatch {
  feedStatus?: HealthState['feedStatus'];
  reconcileStatus?: HealthState['reconcileStatus'];
  lastScanMs?: number | null;
  lastReconcileMs?: number | null;
  lastError?: string | null;
  manualPause?: boolean;
  pauseReason?: string | null;
  pausedAtMs?: number | null;
}

export function getHealth(db: Db): HealthState & {
  last_scan_ms: number | null;
  last_reconcile_ms: number | null;
  last_error: string | null;
  manual_pause: number;
  pause_reason: string | null;
  paused_at_ms: number | null;
} {
  const row = db.get<{
    feed_status: string;
    reconcile_status: string;
    last_scan_ms: number | null;
    last_reconcile_ms: number | null;
    last_error: string | null;
    manual_pause: number;
    pause_reason: string | null;
    paused_at_ms: number | null;
  }>(
    `SELECT feed_status, reconcile_status, last_scan_ms, last_reconcile_ms, last_error,
            manual_pause, pause_reason, paused_at_ms
       FROM engine_health WHERE id = 1`,
  );
  return {
    feedStatus: (row?.feed_status as HealthState['feedStatus']) ?? 'HALT_NEW_ENTRIES',
    reconcileStatus: (row?.reconcile_status as HealthState['reconcileStatus']) ?? 'DIRTY',
    last_scan_ms: row?.last_scan_ms ?? null,
    last_reconcile_ms: row?.last_reconcile_ms ?? null,
    last_error: row?.last_error ?? null,
    manual_pause: Number(row?.manual_pause ?? 0),
    pause_reason: row?.pause_reason ?? null,
    paused_at_ms: row?.paused_at_ms ?? null,
  };
}

export function updateHealth(db: Db, patch: HealthPatch, nowMs: number): void {
  const sets: string[] = [];
  const params: SqlValue[] = [];
  if (patch.feedStatus !== undefined) {
    sets.push('feed_status = ?');
    params.push(patch.feedStatus);
  }
  if (patch.reconcileStatus !== undefined) {
    sets.push('reconcile_status = ?');
    params.push(patch.reconcileStatus);
  }
  if (patch.lastScanMs !== undefined) {
    sets.push('last_scan_ms = ?');
    params.push(nz(patch.lastScanMs));
  }
  if (patch.lastReconcileMs !== undefined) {
    sets.push('last_reconcile_ms = ?');
    params.push(nz(patch.lastReconcileMs));
  }
  if (patch.lastError !== undefined) {
    sets.push('last_error = ?');
    params.push(nz(patch.lastError));
  }
  if (patch.manualPause !== undefined) {
    sets.push('manual_pause = ?');
    params.push(patch.manualPause ? 1 : 0);
  }
  if (patch.pauseReason !== undefined) {
    sets.push('pause_reason = ?');
    params.push(nz(patch.pauseReason));
  }
  if (patch.pausedAtMs !== undefined) {
    sets.push('paused_at_ms = ?');
    params.push(nz(patch.pausedAtMs));
  }
  sets.push('updated_at_ms = ?');
  params.push(nowMs);
  db.run(`UPDATE engine_health SET ${sets.join(', ')} WHERE id = 1`, params);
}

export interface DecisionSettlement {
  labelSource: LabelSource;
  netPnlBps: number;
  mfeBps: number | null;
  maeBps: number | null;
  settledAtMs: number;
}

export function settleDecision(db: Db, decisionId: number, settlement: DecisionSettlement): void {
  if (!(LABEL_SOURCES as readonly string[]).includes(settlement.labelSource)) {
    throw new Error(`非法 label_source: ${settlement.labelSource}`);
  }
  db.run(
    `UPDATE ai_decisions
       SET label_source = ?, net_pnl_bps = ?, max_favorable_excursion_bps = ?, max_adverse_excursion_bps = ?, settled_at_ms = ?
     WHERE id = ? AND settled_at_ms IS NULL`,
    [
      settlement.labelSource,
      settlement.netPnlBps,
      nz(settlement.mfeBps),
      nz(settlement.maeBps),
      settlement.settledAtMs,
      decisionId,
    ],
  );
}

export function getDecision(db: Db, id: number): DecisionRow | undefined {
  return db.get<DecisionRow>('SELECT * FROM ai_decisions WHERE id = ?', [id]);
}

export function findDecisionByHash(db: Db, hash: string): DecisionRow | undefined {
  return db.get<DecisionRow>('SELECT * FROM ai_decisions WHERE decision_hash = ?', [hash]);
}

export function recentDecisions(db: Db, limit = 5): DecisionRow[] {
  return db.all<DecisionRow>('SELECT * FROM ai_decisions ORDER BY id DESC LIMIT ?', [limit]);
}

export function pendingSettlements(db: Db, nowMs: number, settleAfterMs: number, limit = 50): DecisionRow[] {
  return db.all<DecisionRow>(
    `SELECT * FROM ai_decisions
      WHERE final_gate_status IN ('VETOED_BY_AI','REJECTED_BY_RISK','AI_FALLBACK_HOLD')
        AND settled_at_ms IS NULL
        AND closed_bar_time_ms <= ?
      ORDER BY id ASC LIMIT ?`,
    [nowMs - settleAfterMs, limit],
  );
}

export function countOpenPositions(db: Db): number {
  const row = db.get<{ c: number }>(
    `SELECT COUNT(*) AS c FROM trade_intents WHERE state IN ('PENDING_SUBMIT','ENTRY_FILLED','EXIT_PROTECTED','ERROR_RECONCILE')`,
  );
  return Number(row?.c ?? 0);
}

export function markIntentsErrorReconcile(db: Db, nowMs: number): number {
  const result = db.run(
    `UPDATE trade_intents SET state = 'ERROR_RECONCILE', updated_at_ms = ?
      WHERE state IN ('PENDING_SUBMIT','ENTRY_FILLED')`,
    [nowMs],
  );
  return result.changes;
}
