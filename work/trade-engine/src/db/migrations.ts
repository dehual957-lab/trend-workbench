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

export const SCHEMA_VERSION = 1;

export const CORE_TABLES = [
  'ai_decisions',
  'trade_intents',
  'broker_orders',
  'risk_daily_state',
  'engine_health',
] as const;

export type CoreTable = (typeof CORE_TABLES)[number];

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

export interface MigrationReport {
  version: number;
  applied: boolean;
  tables: string[];
  missing: string[];
}

export function migrate(db: Db, options: { nowMs?: number } = {}): MigrationReport {
  const nowMs = options.nowMs ?? Date.now();
  const before = currentVersion(db);
  if (before < SCHEMA_VERSION) {
    db.exec(SCHEMA_SQL);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
  }

  // 心跳单行必须存在，否则任何地方读 engine_health 都要处理 undefined。
  const seeded = db.get<{ id: number }>('SELECT id FROM engine_health WHERE id = 1');
  if (!seeded) {
    db.run(
      `INSERT INTO engine_health (id, feed_status, reconcile_status, last_scan_ms, last_reconcile_ms, last_error, updated_at_ms)
       VALUES (1, 'HEALTHY', 'DIRTY', NULL, NULL, NULL, ?)`,
      [nowMs],
    );
  }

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
