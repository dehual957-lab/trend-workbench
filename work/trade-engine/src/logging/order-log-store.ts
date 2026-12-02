/**
 * 策略下单与全链路回溯日志读写层（SQLite + 按月 JSONL 双写）。
 *
 * 安全铁律：
 *   - 列表页永远只 SELECT 扁平索引列，绝不加载 *_json 大字段与 order_replay_snapshots；
 *   - 所有写入操作内置安全隔离（safeWrite），日志故障绝不阻断实盘下单与保护单挂载；
 *   - 时间线按 trace_id ∪ intent_id ∪ decision_id 联合查询，彻底解决持仓期事件断链。
 */
import fs from 'node:fs';
import path from 'node:path';

import type { Db, SqlValue } from '../db/client.ts';
import type { Kline } from '../brokers/types.ts';
import {
  decodeReplayPayload,
  detectOrderAnomalies,
  encodeReplayPayload,
  mergeAnomalyFlags,
} from './diagnostics.ts';
import {
  ORDER_LOG_SCHEMA_VERSION,
  sanitizeForLog,
  strategyCodeOf,
  type AnomalyFlagCode,
  type CompactReplayPayload,
  type ExecutionSummarySnapshot,
  type KlineDigest,
  type MarketEnvSnapshot,
  type OrderLogBundleView,
  type OrderLogDetailView,
  type OrderLogStage,
  type OrderLogsListResponse,
  type OrderLogSummaryView,
  type ParamsSnapshot,
  type RuntimeEnvSnapshot,
  type StrategyContextSnapshot,
} from './order-log-types.ts';

function safeJsonParse<T = unknown>(value: string | null | undefined): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

function asAnomalyArray(value: string | null | undefined): AnomalyFlagCode[] {
  const parsed = safeJsonParse<unknown>(value);
  return Array.isArray(parsed) ? (parsed.filter((item): item is AnomalyFlagCode => typeof item === 'string')) : [];
}

function nz(value: SqlValue | undefined): SqlValue {
  return value === undefined ? null : value;
}

export interface OrderLogInsertInput {
  traceId: string;
  scanTraceId?: string | null;
  decisionId?: number | null;
  intentId?: number | null;
  clientOrderId?: string | null;
  symbol: string;
  timeframe: string;
  closedBarTimeMs: number;
  barCloseTimeMs: number;
  strategyId: string;
  strategyCode?: string;
  coinArchetype?: string | null;
  poolId?: string | null;
  degradeTier?: string | null;
  mtmDdPct?: number | null;
  direction: 'LONG' | 'SHORT';
  stage: OrderLogStage;
  finalGateStatus: string;
  rejectReason?: string | null;
  execStatus?: string | null;
  plannedEntry?: number | null;
  markPrice?: number | null;
  plannedStop?: number | null;
  plannedQty?: number | null;
  riskUsd?: number | null;
  gitCommit?: string | null;
  configVersion?: string | null;
  configHash?: string | null;
  anomalyFlags?: AnomalyFlagCode[];
  strategyContext: StrategyContextSnapshot;
  marketEnv: MarketEnvSnapshot;
  paramsSnapshot: ParamsSnapshot;
  runtimeEnv: RuntimeEnvSnapshot;
  executionSummary?: ExecutionSummarySnapshot | null;
  nowMs?: number;
}

export interface OrderLogExecutionPatch {
  stage: OrderLogStage;
  intentId?: number | null;
  clientOrderId?: string | null;
  execStatus: string;
  avgEntryPrice?: number | null;
  filledQty?: number | null;
  slippageVsSignalBps?: number | null;
  slippageVsMarkBps?: number | null;
  barCloseToSubmitMs?: number | null;
  nakedMs?: number | null;
  anomalyFlags?: AnomalyFlagCode[];
  runtimeEnv?: RuntimeEnvSnapshot;
  executionSummary: ExecutionSummarySnapshot;
  nowMs?: number;
}

export interface OrderLogClosePatch {
  exitReason: string;
  exitPrice: number;
  grossPnlUsd: number;
  realizedPnlUsd: number;
  realizedFeeUsd: number;
  realizedFundingUsd: number;
  netPnlBps: number;
  feeSource: string;
  fundingSource: string;
  closedAtMs: number;
  exitDegradeTier?: string | null;
  exitMtmDdPct?: number | null;
}

interface SlimOrderLogRow {
  id: number;
  schema_version: string;
  trace_id: string;
  scan_trace_id: string | null;
  decision_id: number | null;
  intent_id: number | null;
  client_order_id: string | null;
  symbol: string;
  timeframe: string;
  closed_bar_time_ms: number;
  bar_close_time_ms: number;
  strategy_id: string;
  strategy_code: string;
  coin_archetype: string | null;
  pool_id?: string | null;
  degrade_tier?: string | null;
  mtm_dd_pct?: number | null;
  exit_degrade_tier?: string | null;
  exit_mtm_dd_pct?: number | null;
  direction: 'LONG' | 'SHORT';
  stage: OrderLogStage;
  final_gate_status: string;
  reject_reason: string | null;
  exec_status: string | null;
  exit_reason: string | null;
  planned_entry: number | null;
  mark_price: number | null;
  avg_entry_price: number | null;
  planned_stop: number | null;
  planned_qty: number | null;
  filled_qty: number | null;
  risk_usd: number | null;
  slippage_vs_signal_bps: number | null;
  slippage_vs_mark_bps: number | null;
  bar_close_to_submit_ms: number | null;
  naked_ms: number | null;
  realized_pnl_usd: number | null;
  net_pnl_bps: number | null;
  git_commit: string | null;
  config_version: string | null;
  config_hash: string | null;
  anomaly_count: number;
  anomaly_flags_json: string;
  created_at_ms: number;
  updated_at_ms: number;
}

interface FullOrderLogRow extends SlimOrderLogRow {
  strategy_context_json: string;
  market_env_json: string;
  params_snapshot_json: string;
  runtime_env_json: string;
  execution_summary_json: string | null;
}

const SLIM_ORDER_LOG_COLUMNS = `id, schema_version, trace_id, scan_trace_id, decision_id, intent_id, client_order_id,
  symbol, timeframe, closed_bar_time_ms, bar_close_time_ms, strategy_id, strategy_code, coin_archetype,
  pool_id, degrade_tier, mtm_dd_pct, exit_degrade_tier, exit_mtm_dd_pct, direction,
  stage, final_gate_status, reject_reason, exec_status, exit_reason, planned_entry, mark_price, avg_entry_price,
  planned_stop, planned_qty, filled_qty, risk_usd, slippage_vs_signal_bps, slippage_vs_mark_bps,
  bar_close_to_submit_ms, naked_ms, realized_pnl_usd, net_pnl_bps, git_commit, config_version, config_hash,
  anomaly_count, anomaly_flags_json, created_at_ms, updated_at_ms`;

function toOrderLogSummary(row: SlimOrderLogRow): OrderLogSummaryView {
  return {
    id: row.id,
    schemaVersion: row.schema_version,
    traceId: row.trace_id,
    scanTraceId: row.scan_trace_id,
    decisionId: row.decision_id,
    intentId: row.intent_id,
    clientOrderId: row.client_order_id,
    symbol: row.symbol,
    timeframe: row.timeframe,
    closedBarTimeMs: row.closed_bar_time_ms,
    barCloseTimeMs: row.bar_close_time_ms,
    strategyId: row.strategy_id,
    strategyCode: row.strategy_code,
    coinArchetype: row.coin_archetype,
    poolId: row.pool_id ?? 'LEGACY',
    degradeTier: row.degrade_tier ?? null,
    mtmDdPct: row.mtm_dd_pct ?? null,
    exitDegradeTier: row.exit_degrade_tier ?? null,
    exitMtmDdPct: row.exit_mtm_dd_pct ?? null,
    direction: row.direction,
    stage: row.stage,
    finalGateStatus: row.final_gate_status,
    rejectReason: row.reject_reason,
    execStatus: row.exec_status,
    exitReason: row.exit_reason,
    plannedEntry: row.planned_entry,
    markPrice: row.mark_price,
    avgEntryPrice: row.avg_entry_price,
    plannedStop: row.planned_stop,
    plannedQty: row.planned_qty,
    filledQty: row.filled_qty,
    riskUsd: row.risk_usd,
    slippageVsSignalBps: row.slippage_vs_signal_bps,
    slippageVsMarkBps: row.slippage_vs_mark_bps,
    barCloseToSubmitMs: row.bar_close_to_submit_ms,
    nakedMs: row.naked_ms,
    realizedPnlUsd: row.realized_pnl_usd,
    netPnlBps: row.net_pnl_bps,
    gitCommit: row.git_commit,
    configVersion: row.config_version,
    configHash: row.config_hash,
    anomalyCount: Number(row.anomaly_count ?? 0),
    anomalyFlags: asAnomalyArray(row.anomaly_flags_json),
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

/** 写入初始下单/决策日志，返回 orderLogId。 */
export function insertOrderLog(db: Db, input: OrderLogInsertInput): number {
  const nowMs = input.nowMs ?? Date.now();
  const flags = [...new Set(input.anomalyFlags ?? [])];
  const strategyContextJson = JSON.stringify(sanitizeForLog(input.strategyContext));
  const marketEnvJson = JSON.stringify(sanitizeForLog(input.marketEnv));
  const paramsSnapshotJson = JSON.stringify(sanitizeForLog(input.paramsSnapshot));
  const runtimeEnvJson = JSON.stringify(sanitizeForLog(input.runtimeEnv));
  const executionSummaryJson =
    input.executionSummary !== undefined && input.executionSummary !== null
      ? JSON.stringify(sanitizeForLog(input.executionSummary))
      : null;

  const result = db.run(
    `INSERT INTO order_logs (
      schema_version, trace_id, scan_trace_id, decision_id, intent_id, client_order_id,
      symbol, timeframe, closed_bar_time_ms, bar_close_time_ms, strategy_id, strategy_code,
      coin_archetype, pool_id, degrade_tier, mtm_dd_pct, direction, stage, final_gate_status, reject_reason, exec_status,
      planned_entry, mark_price, planned_stop, planned_qty, risk_usd,
      git_commit, config_version, config_hash, anomaly_count, anomaly_flags_json,
      strategy_context_json, market_env_json, params_snapshot_json, runtime_env_json,
      execution_summary_json, created_at_ms, updated_at_ms
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      ORDER_LOG_SCHEMA_VERSION,
      input.traceId,
      nz(input.scanTraceId),
      nz(input.decisionId),
      nz(input.intentId),
      nz(input.clientOrderId),
      input.symbol,
      input.timeframe,
      input.closedBarTimeMs,
      input.barCloseTimeMs,
      input.strategyId,
      input.strategyCode ?? strategyCodeOf(input.strategyId),
      nz(input.coinArchetype),
      input.poolId ?? 'LEGACY',
      nz(input.degradeTier),
      nz(input.mtmDdPct),
      input.direction,
      input.stage,
      input.finalGateStatus,
      nz(input.rejectReason),
      nz(input.execStatus),
      nz(input.plannedEntry),
      nz(input.markPrice),
      nz(input.plannedStop),
      nz(input.plannedQty),
      nz(input.riskUsd),
      nz(input.gitCommit ?? input.paramsSnapshot.buildVersion.gitCommitSha),
      nz(input.configVersion ?? input.paramsSnapshot.buildVersion.configVersion),
      nz(input.configHash ?? input.paramsSnapshot.buildVersion.configSha256),
      flags.length,
      JSON.stringify(flags),
      strategyContextJson,
      marketEnvJson,
      paramsSnapshotJson,
      runtimeEnvJson,
      executionSummaryJson,
      nowMs,
      nowMs,
    ],
  );
  return result.lastInsertRowid;
}

/** 保护单落定后补写执行滑点、耗时、异常标签与执行摘要（严格放在热路径之后）。 */
export function updateOrderLogExecution(db: Db, orderLogId: number, patch: OrderLogExecutionPatch): void {
  const nowMs = patch.nowMs ?? Date.now();
  const current = db.get<{ anomaly_flags_json: string }>(
    'SELECT anomaly_flags_json FROM order_logs WHERE id = ?',
    [orderLogId],
  );
  if (!current) return;
  const mergedFlags = mergeAnomalyFlags(asAnomalyArray(current.anomaly_flags_json), patch.anomalyFlags ?? []);

  const sets: string[] = [
    'stage = ?',
    'intent_id = COALESCE(?, intent_id)',
    'client_order_id = COALESCE(?, client_order_id)',
    'exec_status = ?',
    'avg_entry_price = ?',
    'filled_qty = ?',
    'slippage_vs_signal_bps = ?',
    'slippage_vs_mark_bps = ?',
    'bar_close_to_submit_ms = ?',
    'naked_ms = ?',
    'anomaly_count = ?',
    'anomaly_flags_json = ?',
    'execution_summary_json = ?',
    'updated_at_ms = ?',
  ];
  const params: SqlValue[] = [
    patch.stage,
    nz(patch.intentId),
    nz(patch.clientOrderId),
    patch.execStatus,
    nz(patch.avgEntryPrice),
    nz(patch.filledQty),
    nz(patch.slippageVsSignalBps),
    nz(patch.slippageVsMarkBps),
    nz(patch.barCloseToSubmitMs),
    nz(patch.nakedMs),
    mergedFlags.length,
    JSON.stringify(mergedFlags),
    JSON.stringify(sanitizeForLog(patch.executionSummary)),
    nowMs,
  ];
  if (patch.runtimeEnv) {
    sets.push('runtime_env_json = ?');
    params.push(JSON.stringify(sanitizeForLog(patch.runtimeEnv)));
  }
  params.push(orderLogId);
  db.run(`UPDATE order_logs SET ${sets.join(', ')} WHERE id = ?`, params);
}

/** 平仓结算后回填最终盈亏、退出原因与 QUICK_STOP_OUT 诊断标签。 */
export function updateOrderLogClosedByIntent(db: Db, intentId: number, patch: OrderLogClosePatch): number | null {
  const row = db.get<{
    id: number;
    timeframe: string;
    created_at_ms: number;
    anomaly_flags_json: string;
    execution_summary_json: string | null;
  }>(
    'SELECT id, timeframe, created_at_ms, anomaly_flags_json, execution_summary_json FROM order_logs WHERE intent_id = ? ORDER BY id DESC LIMIT 1',
    [intentId],
  );
  if (!row) return null;

  const holdDurationMs = Math.max(0, patch.closedAtMs - row.created_at_ms);
  const closeFlags = detectOrderAnomalies({
    exitReason: patch.exitReason,
    holdDurationMs,
    timeframe: row.timeframe,
  });
  const mergedFlags = mergeAnomalyFlags(asAnomalyArray(row.anomaly_flags_json), closeFlags);
  const prevSummary = safeJsonParse<ExecutionSummarySnapshot>(row.execution_summary_json);
  const nextSummary: ExecutionSummarySnapshot = prevSummary
    ? {
        ...prevSummary,
        closed: {
          closedAtMs: patch.closedAtMs,
          exitPrice: patch.exitPrice,
          exitReason: patch.exitReason,
          holdDurationMs,
          grossPnlUsd: patch.grossPnlUsd,
          realizedPnlUsd: patch.realizedPnlUsd,
          realizedFeeUsd: patch.realizedFeeUsd,
          realizedFundingUsd: patch.realizedFundingUsd,
          netPnlBps: patch.netPnlBps,
          feeSource: patch.feeSource,
          fundingSource: patch.fundingSource,
        },
      }
    : {
        status: 'CLOSED',
        intentId,
        clientOrderId: null,
        plannedEntry: null,
        markPriceAtSubmit: null,
        avgEntryPrice: null,
        plannedQty: null,
        filledQty: null,
        fillRatio: null,
        slippageVsSignalBps: null,
        slippageVsMarkBps: null,
        plannedStopRaw: null,
        roundedStop: null,
        stopDistancePct: null,
        stopLossOrderId: null,
        stopLossAttempts: null,
        tpOrders: [],
        nakedMs: null,
        errors: [],
        detail: `CLOSED (${patch.exitReason})`,
        closed: {
          closedAtMs: patch.closedAtMs,
          exitPrice: patch.exitPrice,
          exitReason: patch.exitReason,
          holdDurationMs,
          grossPnlUsd: patch.grossPnlUsd,
          realizedPnlUsd: patch.realizedPnlUsd,
          realizedFeeUsd: patch.realizedFeeUsd,
          realizedFundingUsd: patch.realizedFundingUsd,
          netPnlBps: patch.netPnlBps,
          feeSource: patch.feeSource,
          fundingSource: patch.fundingSource,
        },
      };

  db.run(
    `UPDATE order_logs
        SET stage = 'CLOSED',
            exit_reason = ?,
            realized_pnl_usd = ?,
            net_pnl_bps = ?,
            exit_degrade_tier = ?,
            exit_mtm_dd_pct = ?,
            anomaly_count = ?,
            anomaly_flags_json = ?,
            execution_summary_json = ?,
            updated_at_ms = ?
      WHERE id = ?`,
    [
      patch.exitReason,
      patch.realizedPnlUsd,
      patch.netPnlBps,
      nz(patch.exitDegradeTier),
      nz(patch.exitMtmDdPct),
      mergedFlags.length,
      JSON.stringify(mergedFlags),
      JSON.stringify(sanitizeForLog(nextSummary)),
      patch.closedAtMs,
      row.id,
    ],
  );
  return row.id;
}

/** 写入 gzip 压缩的确定性复现 K 线黑匣子（绝不在保护单挂载前调用）。 */
export function saveOrderReplaySnapshot(
  db: Db,
  orderLogId: number,
  input: {
    klines1h?: readonly Kline[];
    klines4h?: readonly Kline[];
    btc4h?: readonly Kline[];
    nowMs?: number;
  },
): { byteSize: number; digest: KlineDigest } {
  const encoded = encodeReplayPayload({
    klines1h: input.klines1h,
    klines4h: input.klines4h,
    btc4h: input.btc4h,
  });
  db.run(
    `INSERT OR REPLACE INTO order_replay_snapshots
      (order_log_id, encoding, kline_digest_json, kline_window_blob, byte_size, created_at_ms)
     VALUES (?, 'gzip+json', ?, ?, ?, ?)`,
    [
      orderLogId,
      JSON.stringify(encoded.digest),
      encoded.blob,
      encoded.byteSize,
      input.nowMs ?? Date.now(),
    ],
  );
  return { byteSize: encoded.byteSize, digest: encoded.digest };
}

/** 按月追加结构化脱敏 JSONL 审计备份（单行 JSON，VPS 可直接 jq / rg 排障）。 */
export function appendOrderAuditJsonl(logDir: string, record: unknown, nowMs = Date.now()): void {
  try {
    fs.mkdirSync(logDir, { recursive: true });
    const ym = new Date(nowMs).toISOString().slice(0, 7);
    const file = path.join(logDir, `order-audit-${ym}.jsonl`);
    const line = `${JSON.stringify(sanitizeForLog(record))}\n`;
    fs.appendFileSync(file, line, 'utf8');
  } catch {
    /* 磁盘备份失败绝不影响实盘 */
  }
}

export function getOrderReplayPayload(db: Db, orderLogId: number): CompactReplayPayload | null {
  const row = db.get<{ kline_window_blob: Uint8Array | Buffer }>(
    'SELECT kline_window_blob FROM order_replay_snapshots WHERE order_log_id = ?',
    [orderLogId],
  );
  if (!row?.kline_window_blob) return null;
  try {
    return decodeReplayPayload(row.kline_window_blob);
  } catch {
    return null;
  }
}

export interface ListOrderLogsQuery {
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
  configuredSymbols?: readonly string[];
}

export function listOrderLogs(db: Db, query: ListOrderLogsQuery = {}): OrderLogsListResponse {
  const baseWhere: string[] = [];
  const baseParams: SqlValue[] = [];

  if (query.symbol) {
    baseWhere.push('symbol = ?');
    baseParams.push(query.symbol);
  }
  if (query.strategyId) {
    baseWhere.push('(strategy_id = ? OR strategy_code = ?)');
    baseParams.push(query.strategyId, query.strategyId);
  }
  if (query.direction) {
    baseWhere.push('direction = ?');
    baseParams.push(query.direction.toUpperCase());
  }
  if (query.stage) {
    baseWhere.push('stage = ?');
    baseParams.push(query.stage.toUpperCase());
  }
  if (query.gateStatus) {
    baseWhere.push('final_gate_status = ?');
    baseParams.push(query.gateStatus);
  }
  if (query.anomaly) {
    if (query.anomaly.toUpperCase() === 'ANY') {
      baseWhere.push('anomaly_count > 0');
    } else {
      baseWhere.push('anomaly_flags_json LIKE ?');
      baseParams.push(`%"${query.anomaly.toUpperCase()}"%`);
    }
  }
  if (query.fromMs !== undefined) {
    baseWhere.push('created_at_ms >= ?');
    baseParams.push(query.fromMs);
  }
  if (query.toMs !== undefined) {
    baseWhere.push('created_at_ms <= ?');
    baseParams.push(query.toMs);
  }
  if (query.q && query.q.trim()) {
    const trimmed = query.q.trim().replace(/^#/, '');
    const numeric = /^\d+$/.test(trimmed) ? Number(trimmed) : null;
    if (numeric !== null) {
      baseWhere.push('(id = ? OR decision_id = ? OR intent_id = ? OR trace_id LIKE ? OR client_order_id LIKE ?)');
      baseParams.push(numeric, numeric, numeric, `${trimmed}%`, `%${trimmed}%`);
    } else {
      baseWhere.push('(trace_id LIKE ? OR client_order_id LIKE ? OR symbol LIKE ? OR reject_reason LIKE ?)');
      baseParams.push(`%${trimmed}%`, `%${trimmed}%`, `%${trimmed.toUpperCase()}%`, `%${trimmed}%`);
    }
  }

  const whereClause = baseWhere.length ? `WHERE ${baseWhere.join(' AND ')}` : '';

  // 统计摘要（不带 beforeId，反映当前筛选条件全集）
  const statRows = db.all<{
    stage: string;
    strategy_code: string;
    anomaly_count: number;
    anomaly_flags_json: string;
    slippage_vs_signal_bps: number | null;
    bar_close_to_submit_ms: number | null;
  }>(
    `SELECT stage, strategy_code, anomaly_count, anomaly_flags_json, slippage_vs_signal_bps, bar_close_to_submit_ms
       FROM order_logs ${whereClause}`,
    baseParams,
  );

  let protectedCount = 0;
  let closedCount = 0;
  let rejectedCount = 0;
  let failedCount = 0;
  let anomalyCount = 0;
  const slippages: number[] = [];
  const latencies: number[] = [];
  const byStrategy: Record<string, number> = {};
  const byAnomaly: Record<string, number> = {};

  for (const row of statRows) {
    if (row.stage === 'PROTECTED' || row.stage === 'SUBMITTED') protectedCount += 1;
    else if (row.stage === 'CLOSED') closedCount += 1;
    else if (row.stage === 'REJECTED' || row.stage === 'VETOED') rejectedCount += 1;
    else if (row.stage === 'FAILED' || row.stage === 'CANCELED') failedCount += 1;

    byStrategy[row.strategy_code] = (byStrategy[row.strategy_code] ?? 0) + 1;
    if (row.anomaly_count > 0) {
      anomalyCount += 1;
      for (const flag of asAnomalyArray(row.anomaly_flags_json)) {
        byAnomaly[flag] = (byAnomaly[flag] ?? 0) + 1;
      }
    }
    if (row.slippage_vs_signal_bps !== null && Number.isFinite(row.slippage_vs_signal_bps)) {
      slippages.push(row.slippage_vs_signal_bps);
    }
    if (row.bar_close_to_submit_ms !== null && Number.isFinite(row.bar_close_to_submit_ms)) {
      latencies.push(row.bar_close_to_submit_ms);
    }
  }

  latencies.sort((a, b) => a - b);
  const p95Latency =
    latencies.length > 0 ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))]! : null;
  const avgSlippage =
    slippages.length > 0
      ? Math.round((slippages.reduce((sum, v) => sum + v, 0) / slippages.length) * 100) / 100
      : null;

  // 分页列表（只读轻列）
  const pageWhere = [...baseWhere];
  const pageParams = [...baseParams];
  if (query.beforeId !== undefined) {
    pageWhere.push('id < ?');
    pageParams.push(query.beforeId);
  }
  const limit = Math.max(1, Math.min(100, query.limit ?? 30));
  pageParams.push(limit + 1);

  const pageRows = db.all<SlimOrderLogRow>(
    `SELECT ${SLIM_ORDER_LOG_COLUMNS}
       FROM order_logs
       ${pageWhere.length ? `WHERE ${pageWhere.join(' AND ')}` : ''}
      ORDER BY id DESC
      LIMIT ?`,
    pageParams,
  );
  const hasMore = pageRows.length > limit;
  const sliced = hasMore ? pageRows.slice(0, limit) : pageRows;
  const items = sliced.map(toOrderLogSummary);
  const nextBeforeId = hasMore && items.length > 0 ? items[items.length - 1]!.id : null;

  const dbSymbols = db
    .all<{ symbol: string }>('SELECT DISTINCT symbol FROM order_logs ORDER BY symbol ASC')
    .map((row) => row.symbol);
  const symbolSet = new Set<string>([...(query.configuredSymbols ?? []), ...dbSymbols]);

  return {
    items,
    nextBeforeId,
    stats: {
      total: statRows.length,
      protectedCount,
      closedCount,
      rejectedCount,
      failedCount,
      anomalyCount,
      avgSlippageVsSignalBps: avgSlippage,
      p95BarCloseToSubmitMs: p95Latency,
      byStrategy,
      byAnomaly,
    },
    availableSymbols: [...symbolSet],
  };
}

export function getOrderLogDetail(db: Db, id: number): OrderLogDetailView | null {
  const row = db.get<FullOrderLogRow>(
    `SELECT ${SLIM_ORDER_LOG_COLUMNS}, strategy_context_json, market_env_json, params_snapshot_json,
            runtime_env_json, execution_summary_json
       FROM order_logs WHERE id = ?`,
    [id],
  );
  if (!row) return null;
  return hydrateOrderLogDetail(db, row);
}

export function getOrderLogDetailByDecisionId(db: Db, decisionId: number): OrderLogDetailView | null {
  const row = db.get<FullOrderLogRow>(
    `SELECT ${SLIM_ORDER_LOG_COLUMNS}, strategy_context_json, market_env_json, params_snapshot_json,
            runtime_env_json, execution_summary_json
       FROM order_logs WHERE decision_id = ? ORDER BY id DESC LIMIT 1`,
    [decisionId],
  );
  if (!row) return null;
  return hydrateOrderLogDetail(db, row);
}

function hydrateOrderLogDetail(db: Db, row: FullOrderLogRow): OrderLogDetailView {
  const summary = toOrderLogSummary(row);

  const replayMetaRow = db.get<{ byte_size: number; kline_digest_json: string }>(
    'SELECT byte_size, kline_digest_json FROM order_replay_snapshots WHERE order_log_id = ?',
    [row.id],
  );

  const decisionRow = row.decision_id
    ? db.get<{
        id: number;
        model_id: string;
        prompt_version: string;
        latency_ms: number;
        ai_action: string;
        ai_confidence: number | null;
        ai_size_multiplier: number | null;
        ai_tp_mode: string | null;
        ai_risk_flags_json: string | null;
        ai_reasoning: string | null;
        raw_response_text: string | null;
        label_source: string | null;
        net_pnl_bps: number | null;
      }>(
        `SELECT id, model_id, prompt_version, latency_ms, ai_action, ai_confidence, ai_size_multiplier,
                ai_tp_mode, ai_risk_flags_json, ai_reasoning, raw_response_text, label_source, net_pnl_bps
           FROM ai_decisions WHERE id = ?`,
        [row.decision_id],
      )
    : undefined;

  const intentRow = row.intent_id
    ? db.get<Record<string, unknown>>('SELECT * FROM trade_intents WHERE id = ?', [row.intent_id])
    : row.decision_id
      ? db.get<Record<string, unknown>>(
          'SELECT * FROM trade_intents WHERE decision_id = ? ORDER BY id DESC LIMIT 1',
          [row.decision_id],
        )
      : undefined;

  const resolvedIntentId = (intentRow?.id as number | undefined) ?? row.intent_id ?? null;

  const orderRows = resolvedIntentId
    ? db.all<Record<string, unknown>>(
        'SELECT * FROM broker_orders WHERE intent_id = ? ORDER BY id ASC',
        [resolvedIntentId],
      )
    : [];

  // 联合查询完整生命周期时间线（trace_id ∪ intent_id ∪ decision_id），彻底修复持仓期事件断链
  const eventConditions: string[] = ['trace_id = ?'];
  const eventParams: SqlValue[] = [row.trace_id];
  if (resolvedIntentId !== null) {
    eventConditions.push('intent_id = ?');
    eventParams.push(resolvedIntentId);
  }
  if (row.decision_id !== null) {
    eventConditions.push('decision_id = ?');
    eventParams.push(row.decision_id);
  }
  const eventRows = db.all<{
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

  // 关联同轮 SCAN_COMPLETED 审计
  let scanContext: OrderLogDetailView['scanContext'] = null;
  if (row.scan_trace_id) {
    const scanRow = db.get<{ id: number; detail_json: string | null }>(
      `SELECT id, detail_json FROM engine_events WHERE kind = 'SCAN_COMPLETED' AND trace_id = ? LIMIT 1`,
      [row.scan_trace_id],
    );
    const scanDetail = safeJsonParse<Record<string, unknown>>(scanRow?.detail_json);
    if (scanRow && scanDetail) {
      const symbolsList = Array.isArray(scanDetail.symbols)
        ? (scanDetail.symbols as Array<Record<string, unknown>>)
        : [];
      scanContext = {
        id: scanRow.id,
        barCloseMs: Number(scanDetail.barCloseMs ?? row.bar_close_time_ms),
        trigger: String(scanDetail.trigger ?? ''),
        durationMs: Number(scanDetail.durationMs ?? 0),
        counts: (scanDetail.counts as Record<string, number>) ?? {},
        strategyCounts: (scanDetail.strategyCounts as Record<string, number>) ?? {},
        symbolAudit: symbolsList.find((item) => item.symbol === row.symbol) ?? null,
      };
    }
  }

  return {
    ...summary,
    strategyContext: safeJsonParse<StrategyContextSnapshot>(row.strategy_context_json),
    marketEnv: safeJsonParse<MarketEnvSnapshot>(row.market_env_json),
    paramsSnapshot: safeJsonParse<ParamsSnapshot>(row.params_snapshot_json),
    runtimeEnv: safeJsonParse<RuntimeEnvSnapshot>(row.runtime_env_json),
    executionSummary: safeJsonParse<ExecutionSummarySnapshot>(row.execution_summary_json),
    replayMeta: {
      available: Boolean(replayMetaRow),
      byteSize: replayMetaRow ? Number(replayMetaRow.byte_size) : null,
      digest: safeJsonParse<KlineDigest>(replayMetaRow?.kline_digest_json),
    },
    decision: decisionRow
      ? {
          id: decisionRow.id,
          modelId: decisionRow.model_id,
          promptVersion: decisionRow.prompt_version,
          latencyMs: decisionRow.latency_ms,
          aiAction: decisionRow.ai_action,
          aiConfidence: decisionRow.ai_confidence,
          aiSizeMultiplier: decisionRow.ai_size_multiplier,
          aiTpMode: decisionRow.ai_tp_mode,
          aiRiskFlags: (safeJsonParse<string[]>(decisionRow.ai_risk_flags_json) ?? []).filter(
            (item): item is string => typeof item === 'string',
          ),
          aiReasoning: decisionRow.ai_reasoning,
          rawResponseText: decisionRow.raw_response_text,
          labelSource: decisionRow.label_source,
          netPnlBps: decisionRow.net_pnl_bps,
        }
      : null,
    intent: intentRow
      ? {
          id: Number(intentRow.id),
          mode: String(intentRow.mode),
          clientOrderId: String(intentRow.client_order_id),
          symbol: String(intentRow.symbol),
          side: String(intentRow.side),
          plannedEntry: Number(intentRow.planned_entry),
          plannedQty: Number(intentRow.planned_qty),
          netFilledQty: Number(intentRow.net_filled_qty ?? 0),
          avgEntryPrice: intentRow.avg_entry_price === null ? null : Number(intentRow.avg_entry_price),
          plannedStop: Number(intentRow.planned_stop),
          initialStop: intentRow.initial_stop === null || intentRow.initial_stop === undefined ? null : Number(intentRow.initial_stop),
          stopDriver: intentRow.stop_driver === null || intentRow.stop_driver === undefined ? null : String(intentRow.stop_driver),
          divergenceTrimDone: Number(intentRow.divergence_trim_done ?? 0) === 1,
          plannedTp1: Number(intentRow.planned_tp1),
          plannedTp2: intentRow.planned_tp2 === null ? null : Number(intentRow.planned_tp2),
          riskUsd: Number(intentRow.risk_usd),
          state: String(intentRow.state),
          exitReason: intentRow.exit_reason === null || intentRow.exit_reason === undefined ? null : String(intentRow.exit_reason),
          realizedPnlUsd: intentRow.realized_pnl_usd === null ? null : Number(intentRow.realized_pnl_usd),
          realizedFeeUsd: intentRow.realized_fee_usd === null ? null : Number(intentRow.realized_fee_usd),
          realizedFundingUsd: intentRow.realized_funding_usd === null ? null : Number(intentRow.realized_funding_usd),
          maxHoldExitAtMs:
            intentRow.max_hold_exit_at_ms === null || intentRow.max_hold_exit_at_ms === undefined
              ? null
              : Number(intentRow.max_hold_exit_at_ms),
          createdAtMs: Number(intentRow.created_at_ms),
          updatedAtMs: Number(intentRow.updated_at_ms),
          orders: orderRows.map((o) => ({
            id: Number(o.id),
            role: String(o.role),
            clientOrderId: String(o.client_order_id),
            exchangeOrderId: o.exchange_order_id === null ? null : String(o.exchange_order_id),
            orderType: String(o.order_type),
            side: String(o.side),
            reduceOnly: Number(o.reduce_only ?? 0) === 1,
            workingType: o.working_type === null ? null : String(o.working_type),
            price: o.price === null ? null : Number(o.price),
            stopPrice: o.stop_price === null ? null : Number(o.stop_price),
            qty: Number(o.qty),
            filledQty: Number(o.filled_qty ?? 0),
            avgFillPrice: o.avg_fill_price === null ? null : Number(o.avg_fill_price),
            feeUsd: Number(o.fee_usd ?? 0),
            status: String(o.status),
            rawResponse: sanitizeForLog(safeJsonParse(o.raw_response_json as string | null)),
            updatedAtMs: Number(o.updated_at_ms),
          })),
        }
      : null,
    timeline: eventRows.map((e) => ({
      id: e.id,
      atMs: e.at_ms,
      traceId: e.trace_id,
      kind: e.kind,
      symbol: e.symbol,
      decisionId: e.decision_id,
      intentId: e.intent_id,
      detail: sanitizeForLog(safeJsonParse(e.detail_json)),
    })),
    scanContext,
  };
}

export function buildOrderLogBundle(db: Db, id: number): OrderLogBundleView | null {
  const detail = getOrderLogDetail(db, id);
  if (!detail) return null;
  const replayPayload = getOrderReplayPayload(db, id);
  return sanitizeForLog({
    exportedAtMs: Date.now(),
    schemaVersion: ORDER_LOG_SCHEMA_VERSION,
    orderLog: detail,
    replayPayload,
  });
}
