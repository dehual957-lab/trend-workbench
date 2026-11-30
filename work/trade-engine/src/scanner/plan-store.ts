import type { Db } from '../db/client.ts';

export type PlanState = 'PENDING' | 'TRIGGERED' | 'CONSUMED' | 'EXPIRED' | 'INVALIDATED' | 'MISSED';

export interface PendingPlanRow {
  id: number;
  symbol: string;
  timeframe: string;
  direction: 'long' | 'short';
  kind: string;
  trigger_rule: string;
  zone_low: number;
  zone_high: number;
  trigger_price: number;
  invalidation_price: number;
  tp1: number;
  tp2: number | null;
  anchor_source: string;
  anchor_price: number;
  anchor_key: string;
  generated_bar_ms: number;
  expires_bar_ms: number;
  observed_bars: number;
  last_evaluated_bar_ms: number;
  last_close: number;
  state: PlanState;
  reason: string | null;
  decision_id: number | null;
  intent_id: number | null;
  /** 限价入场：已挂出的委托单号与意图 id（为空表示尚未挂单）。 */
  entry_client_order_id: string | null;
  entry_intent_id: number | null;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface NewPendingPlan {
  symbol: string;
  timeframe: string;
  direction: 'long' | 'short';
  kind: string;
  triggerRule: string;
  zoneLow: number;
  zoneHigh: number;
  triggerPrice: number;
  invalidationPrice: number;
  tp1: number;
  tp2: number | null;
  anchorSource: string;
  anchorPrice: number;
  anchorKey: string;
  generatedBarMs: number;
  expiresBarMs: number;
  lastClose: number;
  nowMs: number;
}

export interface PlanPatch {
  state?: PlanState;
  reason?: string | null;
  decisionId?: number | null;
  intentId?: number | null;
  entryClientOrderId?: string | null;
  entryIntentId?: number | null;
  observedBars?: number;
  lastEvaluatedBarMs?: number;
  lastClose?: number;
}

/**
 * 结构锚点指纹：刻意不含 anchor.confirmedAt——confirmed-center 的 confirmedAt
 * 会随中枢延伸漂移，带上它会让同一中枢边界每根 K 线换键。
 */
export function planAnchorKey(
  symbol: string,
  interval: string,
  direction: 'long' | 'short',
  kind: string,
  anchorSource: string,
  anchorPrice: number,
): string {
  return `${symbol}:${interval}:${direction}:${kind}:${anchorSource}:${anchorPrice.toPrecision(10)}`;
}

export function insertPendingPlan(db: Db, input: NewPendingPlan): { id: number; inserted: boolean } {
  const existing = db.get<{ id: number }>('SELECT id FROM pending_plans WHERE anchor_key = ?', [input.anchorKey]);
  if (existing) return { id: existing.id, inserted: false };
  const result = db.run(
    `INSERT INTO pending_plans
      (symbol, timeframe, direction, kind, trigger_rule, zone_low, zone_high, trigger_price, invalidation_price,
       tp1, tp2, anchor_source, anchor_price, anchor_key, generated_bar_ms, expires_bar_ms, observed_bars,
       last_evaluated_bar_ms, last_close, state, reason, decision_id, intent_id, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,'PENDING',NULL,NULL,NULL,?,?)`,
    [
      input.symbol,
      input.timeframe,
      input.direction,
      input.kind,
      input.triggerRule,
      input.zoneLow,
      input.zoneHigh,
      input.triggerPrice,
      input.invalidationPrice,
      input.tp1,
      input.tp2,
      input.anchorSource,
      input.anchorPrice,
      input.anchorKey,
      input.generatedBarMs,
      input.expiresBarMs,
      input.generatedBarMs,
      input.lastClose,
      input.nowMs,
      input.nowMs,
    ],
  );
  return { id: result.lastInsertRowid, inserted: true };
}

export function getPlan(db: Db, id: number): PendingPlanRow | undefined {
  return db.get<PendingPlanRow>('SELECT * FROM pending_plans WHERE id = ?', [id]);
}

export function listOpenPlans(db: Db, symbol: string | null, cutoffBarMs: number): PendingPlanRow[] {
  if (symbol) {
    return db.all<PendingPlanRow>(
      "SELECT * FROM pending_plans WHERE state = 'PENDING' AND entry_client_order_id IS NULL AND symbol = ? AND expires_bar_ms >= ? ORDER BY generated_bar_ms ASC, id ASC",
      [symbol, cutoffBarMs],
    );
  }
  return db.all<PendingPlanRow>(
    "SELECT * FROM pending_plans WHERE state = 'PENDING' AND entry_client_order_id IS NULL AND expires_bar_ms >= ? ORDER BY generated_bar_ms ASC, id ASC",
    [cutoffBarMs],
  );
}

export function listPlanByAnchor(db: Db, anchorKey: string): PendingPlanRow | undefined {
  return db.get<PendingPlanRow>('SELECT * FROM pending_plans WHERE anchor_key = ?', [anchorKey]);
}

export function getPlanById(db: Db, id: number): PendingPlanRow | undefined {
  return db.get<PendingPlanRow>('SELECT * FROM pending_plans WHERE id = ?', [id]);
}

/** 已挂出限价单、等待成交的计划（不受 TTL 过滤，便于撤单/收尾）。 */
export function listRestingPlans(db: Db, symbol: string): PendingPlanRow[] {
  return db.all<PendingPlanRow>(
    "SELECT * FROM pending_plans WHERE symbol = ? AND state IN ('PENDING','TRIGGERED') AND entry_client_order_id IS NOT NULL ORDER BY id ASC",
    [symbol],
  );
}

export function findPlanByEntryClientOrderId(db: Db, clientOrderId: string): PendingPlanRow | undefined {
  return db.get<PendingPlanRow>('SELECT * FROM pending_plans WHERE entry_client_order_id = ?', [clientOrderId]);
}

export function markPlanEntryPlaced(
  db: Db,
  planId: number,
  clientOrderId: string,
  intentId: number,
  nowMs: number,
): void {
  updatePlan(db, planId, { entryClientOrderId: clientOrderId, entryIntentId: intentId }, nowMs);
}

/** 限价单成交后把计划置 CONSUMED（对账器采纳成交时调用）。 */
export function markPlanConsumedByClientOrderId(db: Db, clientOrderId: string, nowMs: number): void {
  db.run(
    "UPDATE pending_plans SET state = 'CONSUMED', updated_at_ms = ? WHERE entry_client_order_id = ? AND state IN ('PENDING','TRIGGERED')",
    [nowMs, clientOrderId],
  );
}

export function updatePlan(db: Db, id: number, patch: PlanPatch, nowMs: number): void {
  const sets: string[] = [];
  const params: Array<string | number | null> = [];
  if (patch.state !== undefined) {
    sets.push('state = ?');
    params.push(patch.state);
  }
  if (patch.reason !== undefined) {
    sets.push('reason = ?');
    params.push(patch.reason);
  }
  if (patch.decisionId !== undefined) {
    sets.push('decision_id = ?');
    params.push(patch.decisionId);
  }
  if (patch.intentId !== undefined) {
    sets.push('intent_id = ?');
    params.push(patch.intentId);
  }
  if (patch.entryClientOrderId !== undefined) {
    sets.push('entry_client_order_id = ?');
    params.push(patch.entryClientOrderId);
  }
  if (patch.entryIntentId !== undefined) {
    sets.push('entry_intent_id = ?');
    params.push(patch.entryIntentId);
  }
  if (patch.observedBars !== undefined) {
    sets.push('observed_bars = ?');
    params.push(patch.observedBars);
  }
  if (patch.lastEvaluatedBarMs !== undefined) {
    sets.push('last_evaluated_bar_ms = ?');
    params.push(patch.lastEvaluatedBarMs);
  }
  if (patch.lastClose !== undefined) {
    sets.push('last_close = ?');
    params.push(patch.lastClose);
  }
  if (sets.length === 0) return;
  sets.push('updated_at_ms = ?');
  params.push(nowMs, id);
  db.run(`UPDATE pending_plans SET ${sets.join(', ')} WHERE id = ?`, params);
}

/** 安全网：超过 TTL 仍 PENDING 且未挂单的计划统一置 EXPIRED。截止用目标 bar，不用墙钟。 */
export function expireStalePlans(db: Db, cutoffBarMs: number, nowMs: number): number {
  const result = db.run(
    "UPDATE pending_plans SET state = 'EXPIRED', reason = 'TTL', updated_at_ms = ? WHERE state = 'PENDING' AND entry_client_order_id IS NULL AND expires_bar_ms < ?",
    [nowMs, cutoffBarMs],
  );
  return Number(result.changes ?? 0);
}

/**
 * 启动恢复：TRIGGERED 表示「已确认、正在执行」。
 * 有已成交/持仓意图 → CONSUMED；只有决策 → MISSED；两者都没有 → 崩溃前未落决策。
 */
export function recoverTriggeredPlans(db: Db, nowMs: number): number {
  const rows = db.all<PendingPlanRow>("SELECT * FROM pending_plans WHERE state = 'TRIGGERED' AND entry_client_order_id IS NULL");
  for (const plan of rows) {
    const intent = db.get<{ id: number }>(
      `SELECT i.id FROM trade_intents i
        LEFT JOIN ai_decisions d ON d.id = i.decision_id
        WHERE (i.plan_id = ? OR d.plan_id = ?)
          AND i.state IN ('PENDING_SUBMIT','ENTRY_FILLED','EXIT_PROTECTED','ERROR_RECONCILE','CLOSED')
        ORDER BY i.id DESC LIMIT 1`,
      [plan.id, plan.id],
    );
    if (intent) {
      updatePlan(db, plan.id, { state: 'CONSUMED', intentId: intent.id }, nowMs);
      continue;
    }
    const decision = db.get<{ id: number }>('SELECT id FROM ai_decisions WHERE plan_id = ? ORDER BY id DESC LIMIT 1', [
      plan.id,
    ]);
    updatePlan(
      db,
      plan.id,
      {
        state: 'MISSED',
        reason: decision ? 'NO_FILL_AFTER_CRASH' : 'CRASH_BEFORE_DECISION',
        decisionId: decision?.id ?? null,
      },
      nowMs,
    );
  }
  return rows.length;
}

export function setCooldown(db: Db, key: string, untilBarMs: number, reason: string, nowMs: number): void {
  db.run(
    `INSERT INTO plan_cooldowns (key, until_bar_ms, reason, updated_at_ms)
     VALUES (?,?,?,?)
     ON CONFLICT(key) DO UPDATE SET
       until_bar_ms = MAX(plan_cooldowns.until_bar_ms, excluded.until_bar_ms),
       reason = excluded.reason,
       updated_at_ms = excluded.updated_at_ms`,
    [key, untilBarMs, reason, nowMs],
  );
}

export function cooldownUntilMs(db: Db, key: string): number {
  const row = db.get<{ until_bar_ms: number }>('SELECT until_bar_ms FROM plan_cooldowns WHERE key = ?', [key]);
  return Number(row?.until_bar_ms ?? 0);
}

export function isCoolingDown(db: Db, key: string, barMs: number): boolean {
  return cooldownUntilMs(db, key) > barMs;
}

/** 清理 90 天前的终态计划，避免 UNIQUE(anchor_key) 表无限增长。 */
export function prunePlans(db: Db, beforeMs: number): number {
  const result = db.run(
    `DELETE FROM pending_plans
      WHERE state IN ('CONSUMED','EXPIRED','INVALIDATED','MISSED') AND updated_at_ms < ?`,
    [beforeMs],
  );
  db.run('DELETE FROM plan_cooldowns WHERE until_bar_ms < ?', [beforeMs]);
  return Number(result.changes ?? 0);
}