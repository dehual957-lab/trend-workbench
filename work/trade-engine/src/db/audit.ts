/**
 * 运行态、事件、决策审计与控制审计的唯一读写入口。
 *
 * 设计约束：
 *   - runtime_status 是单行 UPSERT，绝不做心跳流水；
 *   - engine_events 是追加表，设保留周期；
 *   - control_audit 先插 IN_PROGRESS 占位，靠 UNIQUE(idempotency_key) 挡并发；
 *   - 大字段只在按主键查询时读取。
 */
import crypto from 'node:crypto';

import type { Db } from './client.ts';
import type { ReconcileReport } from '../execution/reconciler.ts';
import type { ScanCompletedPayload } from '../scanner/scan-audit.ts';

export const ENGINE_PHASES = ['IDLE', 'SCANNING', 'DECIDING', 'EXECUTING', 'RECONCILING', 'HALTED'] as const;
export type EnginePhase = (typeof ENGINE_PHASES)[number];

export type EngineEventKind =
  | 'BOOT'
  | 'SHUTDOWN'
  | 'SCAN_STARTED'
  | 'SCAN_COMPLETED'
  | 'STALE_TARGET_SKIPPED'
  | 'FEATURE_READY'
  | 'GRAY_ZONE_CHECKED'
  | 'AI_CALL_STARTED'
  | 'AI_CALL_FINISHED'
  | 'GATE_VERDICT'
  | 'ORDER_SUBMITTED'
  | 'EXECUTION_FINISHED'
  | 'TRAILING_STOP_UPDATED'
  | 'TRAILING_STOP_BREACHED'
  | 'PARTIAL_TRIM_EXECUTED'
  | 'PARTIAL_TRIM_FALLBACK_TIGHTEN'
  | 'PARTIAL_TRIM_SKIPPED'
  | 'DONCHIAN_HALF_EXIT'
  | 'TIME_STOP_16H_EXIT'
  | 'STRATEGY_CONFIG_UPDATED'
  | 'LIMIT_PLACED'
  | 'LIMIT_CANCELED'
  | 'COUNTER_TREND_SKIPPED'
  | 'RECONCILE_STARTED'
  | 'RECONCILE_FINISHED'
  | 'PAUSED'
  | 'RESUMED'
  | 'KILLED'
  | 'UNLOCKED'
  | 'RISK_TIER_CHANGED'
  | 'MTM_SAMPLE_RECORDED'
  | 'POOL_ARBITRATION'
  | 'LEVERAGE_VERIFIED'
  | 'MARGIN_INSUFFICIENT'
  | 'WIDE_WEIGHTS_SNAPSHOT'
  | 'WIDE_UNIVERSE_STALE'
  | 'WIDE_STOP_SYNC_FAILED'
  | 'WIDE_BATCH_ZERO_FILLED'
  | 'WIDE_VOL_SKIP'
  | 'EXTERNAL_OUTFLOW_WARNING'
  | 'ERROR';

export const ENGINE_EVENT_KINDS: readonly EngineEventKind[] = [
  'BOOT',
  'SHUTDOWN',
  'SCAN_STARTED',
  'SCAN_COMPLETED',
  'STALE_TARGET_SKIPPED',
  'FEATURE_READY',
  'GRAY_ZONE_CHECKED',
  'AI_CALL_STARTED',
  'AI_CALL_FINISHED',
  'GATE_VERDICT',
  'ORDER_SUBMITTED',
  'EXECUTION_FINISHED',
  'TRAILING_STOP_UPDATED',
  'TRAILING_STOP_BREACHED',
  'PARTIAL_TRIM_EXECUTED',
  'PARTIAL_TRIM_FALLBACK_TIGHTEN',
  'PARTIAL_TRIM_SKIPPED',
  'DONCHIAN_HALF_EXIT',
  'TIME_STOP_16H_EXIT',
  'STRATEGY_CONFIG_UPDATED',
  'LIMIT_PLACED',
  'LIMIT_CANCELED',
  'COUNTER_TREND_SKIPPED',
  'RECONCILE_STARTED',
  'RECONCILE_FINISHED',
  'PAUSED',
  'RESUMED',
  'KILLED',
  'UNLOCKED',
  'RISK_TIER_CHANGED',
  'MTM_SAMPLE_RECORDED',
  'POOL_ARBITRATION',
  'LEVERAGE_VERIFIED',
  'MARGIN_INSUFFICIENT',
  'WIDE_WEIGHTS_SNAPSHOT',
  'WIDE_UNIVERSE_STALE',
  'WIDE_STOP_SYNC_FAILED',
  'WIDE_BATCH_ZERO_FILLED',
  'WIDE_VOL_SKIP',
  'EXTERNAL_OUTFLOW_WARNING',
  'ERROR',
];

export type ControlStatus = 'IN_PROGRESS' | 'SUCCEEDED' | 'FAILED';
export type ControlAction = 'pause' | 'resume' | 'reconcile' | 'kill' | 'unlock' | 'strategies';

export interface RuntimeStatusRow {
  id: number;
  pid: number;
  mode: string;
  base_url: string;
  started_at_ms: number;
  last_persisted_at_ms: number;
  last_event_loop_tick_at_ms: number | null;
  last_loop_tick_at_ms: number | null;
  last_market_data_at_ms: number | null;
  phase: string;
  phase_since_ms: number;
  current_symbol: string | null;
  last_scan_started_ms: number | null;
  last_scan_finished_ms: number | null;
  last_scan_outcome: string | null;
  last_error: string | null;
  updated_at_ms: number;
}

export interface RuntimeStatusPatch {
  pid?: number;
  mode?: string;
  baseUrl?: string;
  startedAtMs?: number;
  lastPersistedAtMs?: number;
  lastEventLoopTickAtMs?: number | null;
  lastLoopTickAtMs?: number | null;
  lastMarketDataAtMs?: number | null;
  phase?: EnginePhase;
  phaseSinceMs?: number;
  currentSymbol?: string | null;
  lastScanStartedMs?: number | null;
  lastScanFinishedMs?: number | null;
  lastScanOutcome?: string | null;
  lastError?: string | null;
}

export interface DecisionAuditRow {
  decision_id: number;
  trace_id: string;
  sizing_json: string | null;
  gate_json: string | null;
  execution_json: string | null;
  ai_failure_code: string | null;
  counterfactual_outcome: string | null;
  updated_at_ms: number;
}

export interface DecisionAuditPatch {
  decisionId: number;
  traceId: string;
  sizingJson?: string | null;
  gateJson?: string | null;
  executionJson?: string | null;
  aiFailureCode?: string | null;
  counterfactualOutcome?: string | null;
}

export interface EngineEventInput {
  atMs: number;
  traceId: string;
  kind: EngineEventKind;
  symbol?: string | null;
  decisionId?: number | null;
  intentId?: number | null;
  detail?: unknown;
}

export interface EngineEventRow {
  id: number;
  at_ms: number;
  trace_id: string | null;
  kind: string;
  symbol: string | null;
  decision_id: number | null;
  intent_id: number | null;
  detail_json: string | null;
}

export interface ControlAuditRow {
  id: number;
  idempotency_key: string;
  action: string;
  status: ControlStatus;
  payload_json: string | null;
  result_json: string | null;
  ok: number | null;
  requested_at_ms: number;
  started_at_ms: number | null;
  completed_at_ms: number | null;
}

export interface PreflightReportRow {
  id: number;
  mode: string;
  pass_count: number;
  warn_count: number;
  fail_count: number;
  results_json: string;
  source: string;
  created_at_ms: number;
}

export interface LastExchangeSnapshotRow {
  id: number;
  snapshot_json: string;
  captured_at_ms: number;
}

export function traceIdFor(symbol: string, timeframe: string, closedBarTimeMs: number): string {
  return crypto.createHash('sha256').update(`${symbol}|${timeframe}|${closedBarTimeMs}`).digest('hex');
}

export function systemTraceId(kind: string, atMs: number): string {
  return `sys:${kind}:${atMs}`;
}

export function controlTraceId(action: string, auditId: number): string {
  return `ctrl:${action}:${auditId}`;
}

function nz(value: unknown): string | number | null {
  return value === undefined ? null : (value as string | number | null);
}

function ensureRuntimeRow(db: Db, nowMs: number): void {
  const row = db.get<{ id: number }>('SELECT id FROM runtime_status WHERE id = 1');
  if (row) return;
  db.run(
    `INSERT INTO runtime_status
      (id, pid, mode, base_url, started_at_ms, last_persisted_at_ms,
       last_event_loop_tick_at_ms, last_loop_tick_at_ms, last_market_data_at_ms,
       phase, phase_since_ms, current_symbol, last_scan_started_ms, last_scan_finished_ms,
       last_scan_outcome, last_error, updated_at_ms)
     VALUES (1, ?, ?, ?, ?, ?, NULL, NULL, NULL, 'IDLE', ?, NULL, NULL, NULL, NULL, NULL, ?)`,
    [process.pid, 'PAPER', '', nowMs, nowMs, nowMs, nowMs],
  );
}

export function upsertRuntimeStatus(db: Db, patch: RuntimeStatusPatch, nowMs: number): RuntimeStatusRow {
  ensureRuntimeRow(db, nowMs);
  const current = db.get<RuntimeStatusRow>('SELECT * FROM runtime_status WHERE id = 1');
  if (!current) throw new Error('runtime_status 初始化失败');

  const sets: string[] = [];
  const params: Array<string | number | null> = [];
  const put = (column: string, value: string | number | null | undefined) => {
    if (value === undefined) return;
    sets.push(`${column} = ?`);
    params.push(value);
  };

  put('pid', patch.pid);
  put('mode', patch.mode);
  put('base_url', patch.baseUrl);
  put('started_at_ms', patch.startedAtMs);
  put('last_persisted_at_ms', patch.lastPersistedAtMs ?? nowMs);
  put('last_event_loop_tick_at_ms', patch.lastEventLoopTickAtMs);
  put('last_loop_tick_at_ms', patch.lastLoopTickAtMs);
  put('last_market_data_at_ms', patch.lastMarketDataAtMs);
  if (patch.phase !== undefined) {
    put('phase', patch.phase);
    put('phase_since_ms', patch.phaseSinceMs ?? (patch.phase === current.phase ? current.phase_since_ms : nowMs));
  } else {
    put('phase_since_ms', patch.phaseSinceMs);
  }
  put('current_symbol', patch.currentSymbol);
  put('last_scan_started_ms', patch.lastScanStartedMs);
  put('last_scan_finished_ms', patch.lastScanFinishedMs);
  put('last_scan_outcome', patch.lastScanOutcome);
  put('last_error', patch.lastError);
  put('updated_at_ms', nowMs);

  if (sets.length > 0) {
    db.run(`UPDATE runtime_status SET ${sets.join(', ')} WHERE id = 1`, params);
  }
  return db.get<RuntimeStatusRow>('SELECT * FROM runtime_status WHERE id = 1')!;
}

export function getRuntimeStatus(db: Db): RuntimeStatusRow | undefined {
  return db.get<RuntimeStatusRow>('SELECT * FROM runtime_status WHERE id = 1');
}

export function insertEngineEvent(db: Db, input: EngineEventInput): number {
  const result = db.run(
    `INSERT INTO engine_events (at_ms, trace_id, kind, symbol, decision_id, intent_id, detail_json)
     VALUES (?,?,?,?,?,?,?)`,
    [
      input.atMs,
      input.traceId,
      input.kind,
      nz(input.symbol),
      nz(input.decisionId),
      nz(input.intentId),
      input.detail === undefined ? null : JSON.stringify(input.detail),
    ],
  );
  return result.lastInsertRowid;
}

/**
 * 幂等写入 SCAN_COMPLETED：trace_id 固定为 `scan:<barCloseMs>`，
 * 依赖 v8 部分唯一索引挡住重启/补跑导致的重复扫描事件。
 */
export function insertScanCompletedEvent(
  db: Db,
  payload: ScanCompletedPayload,
): { inserted: boolean; id: number | null; traceId: string } {
  const traceId = `scan:${payload.barCloseMs}`;
  const result = db.run(
    `INSERT OR IGNORE INTO engine_events (at_ms, trace_id, kind, symbol, decision_id, intent_id, detail_json)
     VALUES (?, ?, 'SCAN_COMPLETED', NULL, NULL, NULL, ?)`,
    [payload.finishedAtMs, traceId, JSON.stringify(payload)],
  );
  return {
    inserted: result.changes > 0,
    id: result.changes > 0 ? result.lastInsertRowid : null,
    traceId,
  };
}

export function listScanCompletedEvents(
  db: Db,
  limit = 5,
): Array<{ id: number; at_ms: number; trace_id: string | null; detail_json: string | null }> {
  return db.all(
    `SELECT id, at_ms, trace_id, detail_json
       FROM engine_events
      WHERE kind = 'SCAN_COMPLETED'
      ORDER BY id DESC
      LIMIT ?`,
    [Math.max(1, Math.min(50, limit))],
  );
}

export function listEngineEvents(
  db: Db,
  options: { traceId?: string; limit?: number } = {},
): EngineEventRow[] {
  const limit = Math.max(1, Math.min(500, options.limit ?? 100));
  if (options.traceId) {
    return db.all<EngineEventRow>(
      'SELECT * FROM engine_events WHERE trace_id = ? ORDER BY id ASC LIMIT ?',
      [options.traceId, limit],
    );
  }
  return db.all<EngineEventRow>('SELECT * FROM engine_events ORDER BY id DESC LIMIT ?', [limit]);
}

export function upsertDecisionAudit(db: Db, patch: DecisionAuditPatch, nowMs: number): DecisionAuditRow {
  const existing = db.get<{ decision_id: number }>('SELECT decision_id FROM decision_audit WHERE decision_id = ?', [
    patch.decisionId,
  ]);
  if (!existing) {
    db.run(
      `INSERT INTO decision_audit
        (decision_id, trace_id, sizing_json, gate_json, execution_json, ai_failure_code, counterfactual_outcome, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?)`,
      [
        patch.decisionId,
        patch.traceId,
        nz(patch.sizingJson),
        nz(patch.gateJson),
        nz(patch.executionJson),
        nz(patch.aiFailureCode),
        nz(patch.counterfactualOutcome),
        nowMs,
      ],
    );
  } else {
    const sets: string[] = ['trace_id = ?', 'updated_at_ms = ?'];
    const params: Array<string | number | null> = [patch.traceId, nowMs];
    const put = (column: string, value: string | null | undefined) => {
      if (value === undefined) return;
      sets.push(`${column} = ?`);
      params.push(value);
    };
    put('sizing_json', patch.sizingJson);
    put('gate_json', patch.gateJson);
    put('execution_json', patch.executionJson);
    put('ai_failure_code', patch.aiFailureCode);
    put('counterfactual_outcome', patch.counterfactualOutcome);
    params.push(patch.decisionId);
    db.run(`UPDATE decision_audit SET ${sets.join(', ')} WHERE decision_id = ?`, params);
  }
  return db.get<DecisionAuditRow>('SELECT * FROM decision_audit WHERE decision_id = ?', [patch.decisionId])!;
}

export function getDecisionAudit(db: Db, decisionId: number): DecisionAuditRow | undefined {
  return db.get<DecisionAuditRow>('SELECT * FROM decision_audit WHERE decision_id = ?', [decisionId]);
}

export function insertReconcileReport(db: Db, report: ReconcileReport, trigger: string): number {
  const result = db.run(
    `INSERT INTO reconcile_reports
      (trigger, started_at_ms, finished_at_ms, clean, blocking, issues_json, summary_json, created_at_ms)
     VALUES (?,?,?,?,?,?,?,?)`,
    [
      trigger,
      report.startedAtMs,
      report.finishedAtMs,
      report.clean ? 1 : 0,
      report.blocking,
      JSON.stringify(report.issues),
      JSON.stringify({
        durationMs: report.durationMs,
        openIntents: report.openIntents,
        exchangePositions: report.exchangePositions,
        exchangeOrders: report.exchangeOrders,
        adoptedEntries: report.adoptedEntries,
        reattachedStops: report.reattachedStops,
        cancelledOrphans: report.cancelledOrphans,
        flattened: report.flattened,
        nakedRecoveries: report.nakedRecoveries,
      }),
      Date.now(),
    ],
  );
  return result.lastInsertRowid;
}

export function listReconcileReports(db: Db, limit = 20): Array<{
  id: number;
  trigger: string;
  started_at_ms: number;
  finished_at_ms: number;
  clean: number;
  blocking: number;
  issues_json: string;
  summary_json: string | null;
  created_at_ms: number;
}> {
  return db.all(
    'SELECT * FROM reconcile_reports ORDER BY id DESC LIMIT ?',
    [Math.max(1, Math.min(200, limit))],
  );
}

export function createControlAudit(
  db: Db,
  input: { idempotencyKey: string; action: ControlAction; payloadJson?: string | null; nowMs: number },
): { row: ControlAuditRow; created: boolean } {
  try {
    const result = db.run(
      `INSERT INTO control_audit
        (idempotency_key, action, status, payload_json, result_json, ok, requested_at_ms, started_at_ms, completed_at_ms)
       VALUES (?,?, 'IN_PROGRESS', ?, NULL, NULL, ?, NULL, NULL)`,
      [input.idempotencyKey, input.action, nz(input.payloadJson), input.nowMs],
    );
    return {
      row: db.get<ControlAuditRow>('SELECT * FROM control_audit WHERE id = ?', [result.lastInsertRowid])!,
      created: true,
    };
  } catch (error) {
    if (!/UNIQUE constraint failed/i.test((error as Error).message)) throw error;
    const row = db.get<ControlAuditRow>('SELECT * FROM control_audit WHERE idempotency_key = ?', [
      input.idempotencyKey,
    ]);
    if (!row) throw error;
    return { row, created: false };
  }
}

export function getControlAudit(db: Db, id: number): ControlAuditRow | undefined {
  return db.get<ControlAuditRow>('SELECT * FROM control_audit WHERE id = ?', [id]);
}

export function updateControlAudit(
  db: Db,
  id: number,
  patch: {
    status: ControlStatus;
    ok?: boolean | null;
    resultJson?: string | null;
    completedAtMs?: number;
  },
): void {
  db.run(
    `UPDATE control_audit
       SET status = ?, ok = ?, result_json = ?, completed_at_ms = ?
     WHERE id = ?`,
    [
      patch.status,
      patch.ok === undefined || patch.ok === null ? null : patch.ok ? 1 : 0,
      nz(patch.resultJson),
      patch.completedAtMs ?? Date.now(),
      id,
    ],
  );
}

export function markStaleControlAudits(db: Db, nowMs: number, staleMs = 10 * 60_000): number {
  const result = db.run(
    `UPDATE control_audit
       SET status = 'FAILED', ok = 0, result_json = ?, completed_at_ms = ?
     WHERE status = 'IN_PROGRESS' AND requested_at_ms < ?`,
    [JSON.stringify({ reason: 'PROCESS_RESTART' }), nowMs, nowMs - staleMs],
  );
  return result.changes;
}

export function saveLastExchangeSnapshot(db: Db, snapshotJson: string, capturedAtMs: number): void {
  db.run(
    `INSERT INTO last_exchange_snapshot (id, snapshot_json, captured_at_ms)
     VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET snapshot_json = excluded.snapshot_json, captured_at_ms = excluded.captured_at_ms`,
    [snapshotJson, capturedAtMs],
  );
}

export function getLastExchangeSnapshot(db: Db): LastExchangeSnapshotRow | undefined {
  return db.get<LastExchangeSnapshotRow>('SELECT * FROM last_exchange_snapshot WHERE id = 1');
}

export function recordPreflightReport(
  db: Db,
  input: {
    mode: string;
    passCount: number;
    warnCount: number;
    failCount: number;
    results: unknown;
    source: string;
    createdAtMs?: number;
  },
): number {
  const result = db.run(
    `INSERT INTO preflight_reports
      (mode, pass_count, warn_count, fail_count, results_json, source, created_at_ms)
     VALUES (?,?,?,?,?,?,?)`,
    [
      input.mode,
      input.passCount,
      input.warnCount,
      input.failCount,
      JSON.stringify(input.results),
      input.source,
      input.createdAtMs ?? Date.now(),
    ],
  );
  return result.lastInsertRowid;
}

export function latestPreflightReport(db: Db): PreflightReportRow | undefined {
  return db.get<PreflightReportRow>('SELECT * FROM preflight_reports ORDER BY id DESC LIMIT 1');
}

/**
 * 保留周期治理：
 *   - engine_events：30 天或 5 万条（优先保留仍关联活跃持仓的事件）；
 *   - order_logs：365 天（永不删未平仓关联记录）；
 *   - order_replay_snapshots：180 天 + 200 MB 软上限（超限时先裁剪 REJECTED/VETOED 最老黑匣子）。
 */
export function pruneAuditRows(
  db: Db,
  nowMs: number,
  options: {
    retentionMs?: number;
    maxEvents?: number;
    orderLogRetentionMs?: number;
    replayRetentionMs?: number;
    replayMaxBytes?: number;
  } = {},
): void {
  const retentionMs = options.retentionMs ?? 30 * 24 * 3_600_000;
  const cutoff = nowMs - retentionMs;
  db.run(
    `DELETE FROM engine_events
      WHERE at_ms < ?
        AND (intent_id IS NULL OR intent_id NOT IN (
          SELECT id FROM trade_intents WHERE state IN ('PENDING_SUBMIT','ENTRY_FILLED','EXIT_PROTECTED','ERROR_RECONCILE')
        ))`,
    [cutoff],
  );
  db.run('DELETE FROM reconcile_reports WHERE created_at_ms < ?', [cutoff]);
  db.run('DELETE FROM control_audit WHERE requested_at_ms < ?', [nowMs - 365 * 24 * 3_600_000]);
  const maxEvents = options.maxEvents ?? 50_000;
  db.run(
    `DELETE FROM engine_events
      WHERE id NOT IN (SELECT id FROM engine_events ORDER BY id DESC LIMIT ?)
        AND (intent_id IS NULL OR intent_id NOT IN (
          SELECT id FROM trade_intents WHERE state IN ('PENDING_SUBMIT','ENTRY_FILLED','EXIT_PROTECTED','ERROR_RECONCILE')
        ))`,
    [maxEvents],
  );

  // order_logs 与黑匣子（兼容旧库表尚未创建的情况）
  try {
    const orderRetentionMs = options.orderLogRetentionMs ?? 365 * 24 * 3_600_000;
    db.run(
      `DELETE FROM order_logs
        WHERE created_at_ms < ?
          AND (intent_id IS NULL OR intent_id NOT IN (
            SELECT id FROM trade_intents WHERE state IN ('PENDING_SUBMIT','ENTRY_FILLED','EXIT_PROTECTED','ERROR_RECONCILE')
          ))`,
      [nowMs - orderRetentionMs],
    );
    const replayRetentionMs = options.replayRetentionMs ?? 180 * 24 * 3_600_000;
    db.run('DELETE FROM order_replay_snapshots WHERE created_at_ms < ?', [nowMs - replayRetentionMs]);
    const replayMaxBytes = options.replayMaxBytes ?? 200 * 1024 * 1024;
    const totalRow = db.get<{ total: number }>('SELECT COALESCE(SUM(byte_size), 0) AS total FROM order_replay_snapshots');
    let totalBytes = Number(totalRow?.total ?? 0);
    if (totalBytes > replayMaxBytes) {
      const candidates = db.all<{ order_log_id: number; byte_size: number }>(
        `SELECT s.order_log_id, s.byte_size
           FROM order_replay_snapshots s
           JOIN order_logs o ON o.id = s.order_log_id
          ORDER BY CASE WHEN o.stage IN ('REJECTED','VETOED') AND o.anomaly_count = 0 THEN 0 ELSE 1 END ASC,
                   s.created_at_ms ASC`,
      );
      for (const row of candidates) {
        if (totalBytes <= replayMaxBytes) break;
        db.run('DELETE FROM order_replay_snapshots WHERE order_log_id = ?', [row.order_log_id]);
        totalBytes -= Number(row.byte_size ?? 0);
      }
    }
  } catch {
    /* 兼容尚未执行 v9 迁移的历史数据库 */
  }
}
