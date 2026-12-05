/**
 * 实盘与训练账本 Schema（契约 §五，5 张核心表）。
 *
 * 设计要点：
 *   - ai_decisions 无论下单还是 HOLD 都全量留痕：这是 Agent 进化的核心资产，
 *     HOLD 决策 24h 后由 counterfactual.ts 回填反事实标签（Alpha Lift 的分母）。
 *   - trade_intents 的 client_order_id 唯一约束是幂等性的最后一道闸门：
 *     重启/重放时重复插入会直接抛 UNIQUE 冲突，而不是下出第二笔单。
 *   - broker_orders 的 client_order_id 同样唯一，保护单按角色后缀区分。
 *   - engine_health 单行（id = 1）：feed_status 与 reconcile_status 是两把独立的锁，
 *     任何一把没打开都不允许开新仓。
 */
import type { Db } from './client.ts';

export const SCHEMA_VERSION = 16;

export const CORE_TABLES = [
  'ai_decisions',
  'trade_intents',
  'broker_orders',
  'risk_daily_state',
  'risk_runtime_state',
  'engine_health',
  'pending_plans',
  'runtime_strategy_overrides',
  'archetype_daily_reviews',
  'portfolio_positions',
  'position_events',
  'rebalance_batches',
  'execution_orders',
  'emergency_flatten_jobs',
  'portfolio_vol_state',
  'wide_signal_snapshots',
] as const;

export const AUDIT_TABLES = [
  'runtime_status',
  'engine_events',
  'decision_audit',
  'reconcile_reports',
  'control_audit',
  'last_exchange_snapshot',
  'preflight_reports',
  'order_logs',
  'order_replay_snapshots',
  'risk_mtm_hourly',
] as const;

export type CoreTable = (typeof CORE_TABLES)[number];
export type AuditTable = (typeof AUDIT_TABLES)[number];

export const SCHEMA_SQL = `
-- 1. AI 决策与反事实训练样本表（核心资产：无论下单还是 HOLD 均全量留痕）
CREATE TABLE IF NOT EXISTS ai_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  decision_hash TEXT NOT NULL UNIQUE,           -- SHA256(symbol|tf|closedBarTimeMs|promptVersion)
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  closed_bar_time_ms INTEGER NOT NULL,
  model_id TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  latency_ms INTEGER NOT NULL,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  plan_direction TEXT NOT NULL,
  plan_entry_mid REAL NOT NULL,
  plan_stop_loss REAL NOT NULL,
  plan_tp1 REAL NOT NULL,
  plan_tp2 REAL,
  input_snapshot_json TEXT NOT NULL,            -- 完整特征快照（后续离线训练/RAG 的核心输入）
  raw_response_text TEXT,                       -- 原始模型返回（含解析失败日志）
  ai_action TEXT NOT NULL CHECK (ai_action IN ('LONG','SHORT','HOLD')),
  ai_confidence REAL,
  ai_size_multiplier REAL,
  ai_tp_mode TEXT,
  ai_risk_flags_json TEXT,
  ai_reasoning TEXT,
  final_gate_status TEXT NOT NULL,              -- EXECUTED | VETOED_BY_AI | REJECTED_BY_RISK | AI_FALLBACK_HOLD
  reject_reason TEXT,
  -- 训练结算标签（实盘单由成交回填；HOLD 单 24h 后由 counterfactual.ts 自动回填）
  label_source TEXT CHECK (label_source IN ('LIVE_FILL','PAPER_FILL','COUNTERFACTUAL')),
  net_pnl_bps REAL,
  max_favorable_excursion_bps REAL,
  max_adverse_excursion_bps REAL,
  settled_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL
);

-- 2. 交易意图与状态机表
CREATE TABLE IF NOT EXISTS trade_intents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  decision_id INTEGER NOT NULL REFERENCES ai_decisions(id),
  mode TEXT NOT NULL CHECK (mode IN ('PAPER','LIVE')),
  client_order_id TEXT NOT NULL UNIQUE,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('BUY','SELL')),
  planned_entry REAL NOT NULL,
  planned_qty REAL NOT NULL,
  net_filled_qty REAL NOT NULL DEFAULT 0,
  avg_entry_price REAL,
  planned_stop REAL NOT NULL,
  planned_tp1 REAL NOT NULL,
  planned_tp2 REAL,
  risk_usd REAL NOT NULL,
  state TEXT NOT NULL CHECK (state IN (
    'PENDING_SUBMIT','ENTRY_FILLED','EXIT_PROTECTED','CLOSED','CANCELED','ERROR_RECONCILE'
  )),
  realized_pnl_usd REAL,
  realized_fee_usd REAL,
  realized_funding_usd REAL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

-- 3. 交易所订单映射表
CREATE TABLE IF NOT EXISTS broker_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  intent_id INTEGER NOT NULL REFERENCES trade_intents(id),
  role TEXT NOT NULL CHECK (role IN ('ENTRY','STOP_LOSS','TP1','TP2','EMERGENCY_CLOSE')),
  client_order_id TEXT NOT NULL UNIQUE,
  exchange_order_id TEXT,
  order_type TEXT NOT NULL,
  side TEXT NOT NULL,
  reduce_only INTEGER NOT NULL DEFAULT 0,
  working_type TEXT,
  price REAL,
  stop_price REAL,
  qty REAL NOT NULL,
  filled_qty REAL NOT NULL DEFAULT 0,
  avg_fill_price REAL,
  fee_usd REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  raw_response_json TEXT,
  updated_at_ms INTEGER NOT NULL
);

-- 4. 每日风控与全局水位账本
CREATE TABLE IF NOT EXISTS risk_daily_state (
  trade_date_utc TEXT PRIMARY KEY,
  start_equity_usd REAL NOT NULL,
  peak_equity_usd REAL NOT NULL,
  realized_pnl_usd REAL NOT NULL DEFAULT 0,
  consecutive_losses INTEGER NOT NULL DEFAULT 0,
  cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
  daily_tripped INTEGER NOT NULL DEFAULT 0,
  global_killed INTEGER NOT NULL DEFAULT 0,
  trip_reason TEXT,
  updated_at_ms INTEGER NOT NULL
);

-- 5. 引擎心跳与对账状态表（单行 id = 1）
CREATE TABLE IF NOT EXISTS engine_health (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  feed_status TEXT NOT NULL CHECK (feed_status IN ('HEALTHY','HALT_NEW_ENTRIES')),
  reconcile_status TEXT NOT NULL CHECK (reconcile_status IN ('CLEAN','DIRTY')),
  last_scan_ms INTEGER,
  last_reconcile_ms INTEGER,
  last_error TEXT,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ai_decisions_settlement
  ON ai_decisions (final_gate_status, settled_at_ms);
CREATE INDEX IF NOT EXISTS idx_ai_decisions_symbol_bar
  ON ai_decisions (symbol, closed_bar_time_ms);
CREATE INDEX IF NOT EXISTS idx_trade_intents_state
  ON trade_intents (state);
CREATE INDEX IF NOT EXISTS idx_trade_intents_symbol
  ON trade_intents (symbol, state);
CREATE INDEX IF NOT EXISTS idx_broker_orders_intent
  ON broker_orders (intent_id, role);
`;

/**
 * v2 只追加审计/运行态表，不改核心 5 表的列定义；
 * 需要新增的列走 addColumnIfMissing()，因为 SQLite 不支持 ADD COLUMN IF NOT EXISTS。
 */
export const SCHEMA_V2_SQL = `
CREATE TABLE IF NOT EXISTS runtime_status (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  pid INTEGER NOT NULL,
  mode TEXT NOT NULL,
  base_url TEXT NOT NULL,
  started_at_ms INTEGER NOT NULL,
  last_persisted_at_ms INTEGER NOT NULL,
  last_event_loop_tick_at_ms INTEGER,
  last_loop_tick_at_ms INTEGER,
  last_market_data_at_ms INTEGER,
  phase TEXT NOT NULL,
  phase_since_ms INTEGER NOT NULL,
  current_symbol TEXT,
  last_scan_started_ms INTEGER,
  last_scan_finished_ms INTEGER,
  last_scan_outcome TEXT,
  last_error TEXT,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS engine_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at_ms INTEGER NOT NULL,
  trace_id TEXT,
  kind TEXT NOT NULL,
  symbol TEXT,
  decision_id INTEGER,
  intent_id INTEGER,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_engine_events_trace ON engine_events (trace_id, at_ms);
CREATE INDEX IF NOT EXISTS idx_engine_events_kind ON engine_events (kind, at_ms);

CREATE TABLE IF NOT EXISTS decision_audit (
  decision_id INTEGER PRIMARY KEY REFERENCES ai_decisions(id),
  trace_id TEXT NOT NULL,
  sizing_json TEXT,
  gate_json TEXT,
  execution_json TEXT,
  ai_failure_code TEXT,
  counterfactual_outcome TEXT,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decision_audit_trace ON decision_audit (trace_id);

CREATE TABLE IF NOT EXISTS reconcile_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger TEXT NOT NULL,
  started_at_ms INTEGER NOT NULL,
  finished_at_ms INTEGER NOT NULL,
  clean INTEGER NOT NULL,
  blocking INTEGER NOT NULL,
  issues_json TEXT NOT NULL,
  summary_json TEXT,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS control_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL UNIQUE,
  action TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('IN_PROGRESS','SUCCEEDED','FAILED')),
  payload_json TEXT,
  result_json TEXT,
  ok INTEGER,
  requested_at_ms INTEGER NOT NULL,
  started_at_ms INTEGER,
  completed_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS last_exchange_snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  snapshot_json TEXT NOT NULL,
  captured_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS preflight_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL,
  pass_count INTEGER NOT NULL,
  warn_count INTEGER NOT NULL,
  fail_count INTEGER NOT NULL,
  results_json TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_preflight_created ON preflight_reports (created_at_ms);
`;

/**
 * v3：冻结计划生命周期。生成与确认分离，同一锚点只生成一次；
 * role 仍沿用 STOP_LOSS，不新增 DB CHECK 值。
 */
export const SCHEMA_V3_SQL = `
CREATE TABLE IF NOT EXISTS pending_plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('long','short')),
  kind TEXT NOT NULL,
  trigger_rule TEXT NOT NULL,
  zone_low REAL NOT NULL,
  zone_high REAL NOT NULL,
  trigger_price REAL NOT NULL,
  invalidation_price REAL NOT NULL,
  tp1 REAL NOT NULL,
  tp2 REAL,
  anchor_source TEXT NOT NULL,
  anchor_price REAL NOT NULL,
  anchor_key TEXT NOT NULL,
  generated_bar_ms INTEGER NOT NULL,
  expires_bar_ms INTEGER NOT NULL,
  observed_bars INTEGER NOT NULL DEFAULT 0,
  last_evaluated_bar_ms INTEGER NOT NULL,
  last_close REAL NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('PENDING','TRIGGERED','CONSUMED','EXPIRED','INVALIDATED','MISSED')),
  reason TEXT,
  decision_id INTEGER,
  intent_id INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_plans_anchor ON pending_plans (anchor_key);
CREATE INDEX IF NOT EXISTS idx_pending_plans_symbol_state ON pending_plans (symbol, state, expires_bar_ms);

CREATE TABLE IF NOT EXISTS plan_cooldowns (
  key TEXT PRIMARY KEY,
  until_bar_ms INTEGER NOT NULL,
  reason TEXT,
  updated_at_ms INTEGER NOT NULL
);

-- v6: 多策略并行运行态配置覆盖（重启持久生效，不越权修改 1x 杠杆与回撤熔断）
CREATE TABLE IF NOT EXISTS runtime_strategy_overrides (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  preset TEXT,
  routing_mode TEXT NOT NULL DEFAULT 'ARCHETYPE_AUTO',
  enabled_strategies_json TEXT NOT NULL,
  symbol_overrides_json TEXT NOT NULL DEFAULT '{}',
  updated_at_ms INTEGER NOT NULL
);

-- v7: 每日币种性格分型与策略路由巡检日志（维持/观察/建议变更/人工审批全量留痕）
CREATE TABLE IF NOT EXISTS archetype_daily_reviews (
  review_date_utc TEXT PRIMARY KEY,
  reviewed_at_ms INTEGER NOT NULL,
  trigger_source TEXT NOT NULL CHECK (trigger_source IN ('SCHEDULED_DAILY','BOOT_INIT','MANUAL_REFRESH')),
  macro_regime TEXT NOT NULL,
  macro_vr12_60d REAL,
  macro_atr4h_180d REAL,
  macro_note_zh TEXT NOT NULL,
  maintain_count INTEGER NOT NULL DEFAULT 0,
  watch_drift_count INTEGER NOT NULL DEFAULT 0,
  recommend_count INTEGER NOT NULL DEFAULT 0,
  changed_count INTEGER NOT NULL DEFAULT 0,
  summary_zh TEXT NOT NULL,
  items_json TEXT NOT NULL
);

-- v8: 扫描审计幂等键。同一根已收盘 K 线只保留一条 SCAN_COMPLETED，
-- 重启或补跑不会重复写入；其余事件类型不受影响。
CREATE UNIQUE INDEX IF NOT EXISTS idx_engine_events_scan_completed
  ON engine_events (trace_id) WHERE kind = 'SCAN_COMPLETED';
`;

/**
 * v9: 策略下单与全链路回溯日志系统（冷热分层：order_logs 轻索引宽表 + order_replay_snapshots gzip 黑匣子）。
 * 同时补齐 engine_events 的 intent_id / decision_id 索引，修复持仓期事件断链。
 */
export const SCHEMA_V9_SQL = `
CREATE TABLE IF NOT EXISTS order_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  schema_version TEXT NOT NULL DEFAULT 'order-log.v1',
  trace_id TEXT NOT NULL,
  scan_trace_id TEXT,
  decision_id INTEGER REFERENCES ai_decisions(id),
  intent_id INTEGER REFERENCES trade_intents(id),
  client_order_id TEXT,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  closed_bar_time_ms INTEGER NOT NULL,
  bar_close_time_ms INTEGER NOT NULL,
  strategy_id TEXT NOT NULL,
  strategy_code TEXT NOT NULL,
  coin_archetype TEXT,
  direction TEXT NOT NULL CHECK (direction IN ('LONG','SHORT')),
  stage TEXT NOT NULL CHECK (stage IN (
    'REJECTED','VETOED','SUBMITTED','PROTECTED','CLOSED','FAILED','CANCELED'
  )),
  final_gate_status TEXT NOT NULL,
  reject_reason TEXT,
  exec_status TEXT,
  exit_reason TEXT,
  planned_entry REAL,
  mark_price REAL,
  avg_entry_price REAL,
  planned_stop REAL,
  planned_qty REAL,
  filled_qty REAL,
  risk_usd REAL,
  slippage_vs_signal_bps REAL,
  slippage_vs_mark_bps REAL,
  bar_close_to_submit_ms INTEGER,
  naked_ms INTEGER,
  realized_pnl_usd REAL,
  net_pnl_bps REAL,
  git_commit TEXT,
  config_version TEXT,
  config_hash TEXT,
  anomaly_count INTEGER NOT NULL DEFAULT 0,
  anomaly_flags_json TEXT NOT NULL DEFAULT '[]',
  strategy_context_json TEXT NOT NULL,
  market_env_json TEXT NOT NULL,
  params_snapshot_json TEXT NOT NULL,
  runtime_env_json TEXT NOT NULL,
  execution_summary_json TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_order_logs_created ON order_logs (created_at_ms DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_order_logs_symbol_strategy ON order_logs (symbol, strategy_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_order_logs_stage_anomaly ON order_logs (stage, anomaly_count, id DESC);
CREATE INDEX IF NOT EXISTS idx_order_logs_decision ON order_logs (decision_id);
CREATE INDEX IF NOT EXISTS idx_order_logs_intent ON order_logs (intent_id);
CREATE INDEX IF NOT EXISTS idx_order_logs_trace ON order_logs (trace_id);
CREATE INDEX IF NOT EXISTS idx_order_logs_cid ON order_logs (client_order_id);

CREATE TABLE IF NOT EXISTS order_replay_snapshots (
  order_log_id INTEGER PRIMARY KEY REFERENCES order_logs(id) ON DELETE CASCADE,
  encoding TEXT NOT NULL DEFAULT 'gzip+json',
  kline_digest_json TEXT NOT NULL,
  kline_window_blob BLOB NOT NULL,
  byte_size INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_engine_events_intent ON engine_events (intent_id, id ASC);
CREATE INDEX IF NOT EXISTS idx_engine_events_decision ON engine_events (decision_id, id ASC);
`;

/**
 * v10: 逻辑双池归属（pool_id）、深尾 MTM 降档持久化（risk_runtime_state / risk_mtm_hourly）与 2× 审计列。
 * 全部为纯增量建表与带默认值的列追加，不改变 assertBaseline() 计算口径。
 */
export const SCHEMA_V10_SQL = `
CREATE TABLE IF NOT EXISTS risk_mtm_hourly (
  bucket_hour_ms INTEGER PRIMARY KEY,
  evaluated_at_ms INTEGER NOT NULL,
  wallet_balance_usd REAL NOT NULL,
  total_equity_usd REAL NOT NULL,
  unrealized_pnl_usd REAL NOT NULL,
  effective_equity_usd REAL NOT NULL,
  peak_equity_usd REAL NOT NULL,
  mtm_dd_pct REAL NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('GREEN','YELLOW','RED')),
  tier_reason TEXT,
  recovery_streak_hours INTEGER NOT NULL DEFAULT 0,
  yellow_confirm_hours INTEGER NOT NULL DEFAULT 0,
  config_hash TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS risk_runtime_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  tier TEXT NOT NULL CHECK (tier IN ('GREEN','YELLOW','RED')),
  peak_equity_usd REAL NOT NULL,
  peak_at_ms INTEGER NOT NULL,
  last_evaluated_at_ms INTEGER NOT NULL,
  last_bucket_hour_ms INTEGER,
  last_mtm_dd_pct REAL NOT NULL DEFAULT 0,
  yellow_confirm_hours INTEGER NOT NULL DEFAULT 0,
  recovery_streak_hours INTEGER NOT NULL DEFAULT 0,
  tier_since_ms INTEGER NOT NULL,
  tier_reason TEXT,
  config_hash TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
`;

/**
 * v11: 宽池独立聚合账本。旧 trade_intents 保持只读兼容，宽池调仓、订单和
 * 急停任务全部写入独立对象；risk_generation 用于 22% 熔断时抢占在途批次。
 */
export const SCHEMA_V11_SQL = `
CREATE TABLE IF NOT EXISTS portfolio_positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  portfolio_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('LONG','SHORT')),
  qty REAL NOT NULL DEFAULT 0,
  avg_entry_price REAL,
  status TEXT NOT NULL CHECK (status IN ('OPEN','CLOSING','CLOSED')),
  active_stop_algo_id TEXT,
  active_stop_client_id TEXT,
  superseded_stop_algo_id TEXT,
  superseded_stop_client_id TEXT,
  stop_price REAL,
  stop_state TEXT NOT NULL DEFAULT 'NONE'
    CHECK (stop_state IN ('NONE','ACTIVE','SUPERSEDED_PENDING_CANCEL')),
  realized_pnl_usd REAL NOT NULL DEFAULT 0,
  realized_fee_usd REAL NOT NULL DEFAULT 0,
  realized_funding_usd REAL NOT NULL DEFAULT 0,
  opened_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  closed_at_ms INTEGER,
  UNIQUE (portfolio_id, symbol, direction)
);

CREATE TABLE IF NOT EXISTS position_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  portfolio_id TEXT NOT NULL,
  batch_id TEXT,
  symbol TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('LONG','SHORT')),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'OPEN','ADD','TRIM','CLOSE','CAT_STOP','EMERGENCY_FLATTEN','FUNDING'
  )),
  qty_delta REAL NOT NULL DEFAULT 0,
  price REAL,
  notional_usd REAL NOT NULL DEFAULT 0,
  realized_pnl_usd REAL NOT NULL DEFAULT 0,
  fee_usd REAL NOT NULL DEFAULT 0,
  funding_usd REAL NOT NULL DEFAULT 0,
  client_order_id TEXT,
  exchange_order_id TEXT,
  slippage_bps REAL,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rebalance_batches (
  batch_id TEXT PRIMARY KEY,
  portfolio_id TEXT NOT NULL,
  risk_generation INTEGER NOT NULL,
  bar_close_ms INTEGER NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('PLAN','CLOSING','TRIMMING','OPENING','DONE','ABORTED')),
  universe_count INTEGER NOT NULL DEFAULT 0,
  freshness_ratio REAL NOT NULL DEFAULT 0,
  planned_orders INTEGER NOT NULL DEFAULT 0,
  executed_orders INTEGER NOT NULL DEFAULT 0,
  skipped_min_notional INTEGER NOT NULL DEFAULT 0,
  avg_slippage_bps REAL NOT NULL DEFAULT 0,
  abort_reason TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS execution_orders (
  client_order_id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  portfolio_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('BUY','SELL')),
  reduce_only INTEGER NOT NULL DEFAULT 0,
  order_type TEXT NOT NULL,
  target_qty REAL NOT NULL,
  filled_qty REAL NOT NULL DEFAULT 0,
  avg_price REAL,
  status TEXT NOT NULL,
  exchange_order_id TEXT,
  error_code TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS emergency_flatten_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  risk_generation INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('LONG','SHORT')),
  status TEXT NOT NULL CHECK (status IN ('PENDING','RETRYING','DONE','FAILED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS portfolio_vol_state (
  bar_close_ms INTEGER PRIMARY KEY,
  portfolio_id TEXT NOT NULL,
  equity_usd REAL NOT NULL,
  bar_ret REAL NOT NULL,
  applied_vol_scale REAL NOT NULL DEFAULT 1.0,
  vol_scale_known INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_portfolio_positions_status
  ON portfolio_positions (portfolio_id, status);
CREATE INDEX IF NOT EXISTS idx_position_events_portfolio_time
  ON position_events (portfolio_id, created_at_ms, id);
CREATE INDEX IF NOT EXISTS idx_position_events_batch
  ON position_events (batch_id, id);
CREATE INDEX IF NOT EXISTS idx_rebalance_batches_portfolio_bar
  ON rebalance_batches (portfolio_id, bar_close_ms DESC);
CREATE INDEX IF NOT EXISTS idx_execution_orders_batch
  ON execution_orders (batch_id, status);
CREATE INDEX IF NOT EXISTS idx_emergency_flatten_status
  ON emergency_flatten_jobs (status, risk_generation, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_emergency_flatten_unique
  ON emergency_flatten_jobs (risk_generation, symbol, direction);
CREATE INDEX IF NOT EXISTS idx_portfolio_vol_state_recent
  ON portfolio_vol_state (portfolio_id, bar_close_ms DESC);
`;

/**
 * v15：每轮调仓的完整信号快照。
 *
 * 在此之前，`score` 只存在于内存里，算完就丢 —— 事后无法回答「这单为什么开」，
 * 只能重跑整条信号链，而历史 bar 未必还原得一样。该表把决策依据固化下来：
 *
 * - side：决策方向（+1 多 / -1 空 / 0 无方向）
 * - selected：本轮的最终目标组合是否包含它
 * - reason：为什么是这个结论（entry / held / exit_decay / vol_excluded / slot_limit ...）
 *
 * side 与 selected 分离是关键：能区分「信号不够」（side=0）和
 * 「信号够但被 16 槽挤掉」（side=±1, selected=0, reason=entry_slot_limit）。
 */
export const SCHEMA_V15_SQL = `
CREATE TABLE IF NOT EXISTS wide_signal_snapshots (
  portfolio_id TEXT NOT NULL,
  bar_close_ms INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  score REAL,
  tstat REAL,
  ema_cross REAL,
  donch_pos REAL,
  side INTEGER NOT NULL DEFAULT 0,
  eligible INTEGER NOT NULL DEFAULT 0,
  selected INTEGER NOT NULL DEFAULT 0,
  weight REAL NOT NULL DEFAULT 0,
  reason TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (portfolio_id, bar_close_ms, symbol)
);

CREATE INDEX IF NOT EXISTS idx_wide_signal_snapshots_bar
  ON wide_signal_snapshots (portfolio_id, bar_close_ms DESC);
CREATE INDEX IF NOT EXISTS idx_wide_signal_snapshots_symbol
  ON wide_signal_snapshots (symbol, bar_close_ms DESC);
`;

function hasColumn(db: Db, table: string, column: string): boolean {
  return db.all<{ name: string }>(`PRAGMA table_info(${table})`).some((row) => row.name === column);
}

function addColumnIfMissing(db: Db, table: string, column: string, definition: string): void {
  if (!hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition};`);
  }
}

/**
 * v14：把 portfolio_vol_state 的主键从 bar_close_ms 单列重建为 (portfolio_id, bar_close_ms)。
 *
 * 单列主键会让不同组合在同一根 bar 上互相覆盖波动状态（安全审查/审计 HIGH）。
 * SQLite 不能直接改主键，只能重建表；整个迁移在调用方的同一事务里执行，失败即回滚。
 */
function ensureVolStateCompositePk(db: Db): void {
  const columns = db.all<{ name: string; pk: number }>('PRAGMA table_info(portfolio_vol_state)');
  const pkColumns = columns
    .filter((column) => column.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((column) => column.name);
  if (pkColumns.length === 2 && pkColumns[0] === 'portfolio_id' && pkColumns[1] === 'bar_close_ms') {
    return;
  }
  db.exec('DROP TABLE IF EXISTS portfolio_vol_state_v14;');
  db.exec(`CREATE TABLE portfolio_vol_state_v14 (
    bar_close_ms INTEGER NOT NULL,
    portfolio_id TEXT NOT NULL,
    equity_usd REAL NOT NULL,
    bar_ret REAL NOT NULL,
    applied_vol_scale REAL NOT NULL DEFAULT 1.0,
    vol_scale_known INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY (portfolio_id, bar_close_ms)
  );`);
  db.exec(`INSERT OR REPLACE INTO portfolio_vol_state_v14
      (bar_close_ms, portfolio_id, equity_usd, bar_ret, applied_vol_scale, vol_scale_known, created_at_ms)
    SELECT bar_close_ms, portfolio_id, equity_usd, bar_ret, applied_vol_scale, vol_scale_known, created_at_ms
      FROM portfolio_vol_state;`);
  db.exec('DROP TABLE portfolio_vol_state;');
  db.exec('ALTER TABLE portfolio_vol_state_v14 RENAME TO portfolio_vol_state;');
  db.exec(`CREATE INDEX IF NOT EXISTS idx_portfolio_vol_state_recent
    ON portfolio_vol_state (portfolio_id, bar_close_ms DESC);`);
}

export interface MigrationReport {
  version: number;
  applied: boolean;
  tables: string[];
  missing: string[];
}

export function migrate(db: Db, options: { nowMs?: number } = {}): MigrationReport {
  const nowMs = options.nowMs ?? Date.now();
  const before = currentVersion(db);
  db.transaction(() => {
    if (before < 1) {
      db.exec(SCHEMA_SQL);
      db.exec('PRAGMA user_version = 1;');
    }
    // v2~v11 全部对象均为 IF NOT EXISTS / 列检查，放进同一事务保证原子与幂等，可修复半截迁移。
    db.exec(SCHEMA_V2_SQL);
    db.exec(SCHEMA_V3_SQL);
    db.exec(SCHEMA_V9_SQL);
    db.exec(SCHEMA_V10_SQL);
    db.exec(SCHEMA_V11_SQL);
    // v15：信号快照表（IF NOT EXISTS，对老库幂等补齐）
    db.exec(SCHEMA_V15_SQL);
    addColumnIfMissing(db, 'ai_decisions', 'trace_id', 'trace_id TEXT');
    addColumnIfMissing(db, 'ai_decisions', 'plan_id', 'plan_id INTEGER');
    addColumnIfMissing(db, 'ai_decisions', 'plan_anchor_key', 'plan_anchor_key TEXT');
    addColumnIfMissing(db, 'ai_decisions', 'strategy_id', 'strategy_id TEXT');
    addColumnIfMissing(db, 'ai_decisions', 'coin_archetype', 'coin_archetype TEXT');
    addColumnIfMissing(db, 'ai_decisions', 'pool_id', 'pool_id TEXT');
    addColumnIfMissing(db, 'ai_decisions', 'degrade_tier', 'degrade_tier TEXT');
    addColumnIfMissing(db, 'ai_decisions', 'mtm_dd_pct', 'mtm_dd_pct REAL');
    // v12：记录每根 bar 实际生效的波动率缩放，供 vol 控制器还原无缩放收益
    // （修复 √k 不动点：实际波动 = √(目标 × 真实波动)）。
    addColumnIfMissing(
      db,
      'portfolio_vol_state',
      'applied_vol_scale',
      'applied_vol_scale REAL NOT NULL DEFAULT 1.0',
    );
    // v13：显式标记「该行是否记录了真实生效缩放」。旧行 default 0 = 未知，
    // vol 控制器必须排除它们，不能把已缩放收益当无缩放收益（安全审查 HIGH）。
    addColumnIfMissing(
      db,
      'portfolio_vol_state',
      'vol_scale_known',
      'vol_scale_known INTEGER NOT NULL DEFAULT 0',
    );
    // v14：重建主键为 (portfolio_id, bar_close_ms)，防止多组合共库互相覆盖波动状态。
    ensureVolStateCompositePk(db);
    // v16：给已写入的 vol 样本补「为什么是这个值」，跳过事件另走 engine_events。
    // 不把跳过写成 vol 行 —— 那会让下一根看到 known=0 的紧邻行，陷入永久跳过。
    addColumnIfMissing(db, 'portfolio_vol_state', 'vol_reason', "vol_reason TEXT NOT NULL DEFAULT 'LEGACY'");
    addColumnIfMissing(db, 'portfolio_vol_state', 'sample_count', 'sample_count INTEGER NOT NULL DEFAULT 0');

    addColumnIfMissing(db, 'trade_intents', 'plan_id', 'plan_id INTEGER');
    addColumnIfMissing(db, 'trade_intents', 'exit_reason', 'exit_reason TEXT');
    addColumnIfMissing(db, 'trade_intents', 'initial_stop', 'initial_stop REAL');
    addColumnIfMissing(db, 'trade_intents', 'divergence_trim_done', 'divergence_trim_done INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'trade_intents', 'stop_driver', 'stop_driver TEXT');
    addColumnIfMissing(db, 'trade_intents', 'strategy_id', 'strategy_id TEXT');
    addColumnIfMissing(db, 'trade_intents', 'coin_archetype', 'coin_archetype TEXT');
    addColumnIfMissing(db, 'trade_intents', 'max_hold_exit_at_ms', 'max_hold_exit_at_ms INTEGER');
    addColumnIfMissing(db, 'trade_intents', 'pool_id', "pool_id TEXT NOT NULL DEFAULT 'LEGACY'");
    addColumnIfMissing(db, 'trade_intents', 'entry_degrade_tier', 'entry_degrade_tier TEXT');
    addColumnIfMissing(db, 'trade_intents', 'entry_mtm_dd_pct', 'entry_mtm_dd_pct REAL');
    addColumnIfMissing(db, 'trade_intents', 'leverage', 'leverage INTEGER NOT NULL DEFAULT 1');
    addColumnIfMissing(db, 'trade_intents', 'max_slot_notional_pct', 'max_slot_notional_pct REAL');

    addColumnIfMissing(db, 'order_logs', 'pool_id', "pool_id TEXT NOT NULL DEFAULT 'LEGACY'");
    addColumnIfMissing(db, 'order_logs', 'degrade_tier', 'degrade_tier TEXT');
    addColumnIfMissing(db, 'order_logs', 'mtm_dd_pct', 'mtm_dd_pct REAL');
    addColumnIfMissing(db, 'order_logs', 'exit_degrade_tier', 'exit_degrade_tier TEXT');
    addColumnIfMissing(db, 'order_logs', 'exit_mtm_dd_pct', 'exit_mtm_dd_pct REAL');
    addColumnIfMissing(db, 'risk_runtime_state', 'risk_generation', 'risk_generation INTEGER NOT NULL DEFAULT 0');

    db.exec('CREATE INDEX IF NOT EXISTS idx_ai_decisions_plan ON ai_decisions (plan_id);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_trade_intents_plan ON trade_intents (plan_id);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_trade_intents_strategy ON trade_intents (strategy_id, state);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_trade_intents_pool_state ON trade_intents (pool_id, state);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_order_logs_pool_created ON order_logs (pool_id, created_at_ms DESC);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_order_logs_tier_created ON order_logs (degrade_tier, created_at_ms DESC);');

    addColumnIfMissing(db, 'engine_health', 'manual_pause', 'manual_pause INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'engine_health', 'pause_reason', 'pause_reason TEXT');
    addColumnIfMissing(db, 'engine_health', 'paused_at_ms', 'paused_at_ms INTEGER');
    addColumnIfMissing(db, 'pending_plans', 'entry_client_order_id', 'entry_client_order_id TEXT');
    addColumnIfMissing(db, 'pending_plans', 'entry_intent_id', 'entry_intent_id INTEGER');
    if (before < SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);

    // 心跳单行必须存在，否则任何地方读 engine_health 都要处理 undefined。
    const seeded = db.get<{ id: number }>('SELECT id FROM engine_health WHERE id = 1');
    if (!seeded) {
      db.run(
        `INSERT INTO engine_health (id, feed_status, reconcile_status, last_scan_ms, last_reconcile_ms, last_error, updated_at_ms)
         VALUES (1, 'HEALTHY', 'DIRTY', NULL, NULL, NULL, ?)`,
        [nowMs],
      );
    }
  });

  const tables = db
    .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .map((row) => row.name);
  const missing = CORE_TABLES.filter((table) => !tables.includes(table));
  return {
    version: currentVersion(db),
    applied: before < SCHEMA_VERSION,
    tables,
    missing,
  };
}

export function currentVersion(db: Db): number {
  const row = db.get<{ user_version: number }>('PRAGMA user_version');
  return Number(row?.user_version ?? 0);
}

export function tableExists(db: Db, table: string): boolean {
  return Boolean(db.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name = ?", [table]));
}
