import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { openDatabase, pragmaValue } from '../src/db/client.ts';
import { AUDIT_TABLES, CORE_TABLES, SCHEMA_SQL, SCHEMA_VERSION, currentVersion, migrate, tableExists } from '../src/db/migrations.ts';

const NOW = 1_764_400_000_000;

function freshDb(filePath = ':memory:') {
  const db = openDatabase({ filePath });
  migrate(db, { nowMs: NOW });
  return db;
}

test('migrate() 建出契约要求的 5 张核心表', () => {
  const db = freshDb();
  for (const table of CORE_TABLES) {
    assert.ok(tableExists(db, table), `缺少核心表 ${table}`);
  }
  assert.equal(currentVersion(db), SCHEMA_VERSION);
  db.close();
});

test('journal/synchronous/busy_timeout/foreign_keys 全部注入', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-db-')), 'ledger.sqlite');
  const db = openDatabase({ filePath: file });
  migrate(db);
  assert.equal(String(pragmaValue(db, 'journal_mode')).toLowerCase(), 'wal');
  assert.equal(Number(pragmaValue(db, 'synchronous')), 2, 'synchronous=FULL(2)');
  assert.equal(Number(pragmaValue(db, 'busy_timeout')), 5000);
  assert.equal(Number(pragmaValue(db, 'foreign_keys')), 1);
  db.close();
});

test('engine_health 单行被种下且默认 reconcile_status=DIRTY', () => {
  const db = freshDb();
  const rows = db.all<{ id: number; feed_status: string; reconcile_status: string }>(
    'SELECT id, feed_status, reconcile_status FROM engine_health',
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.id, 1);
  assert.equal(rows[0]!.feed_status, 'HEALTHY');
  assert.equal(rows[0]!.reconcile_status, 'DIRTY');
  // 单行约束：再插一行必须失败
  assert.throws(() => {
    db.run(
      `INSERT INTO engine_health (id, feed_status, reconcile_status, updated_at_ms)
       VALUES (2, 'HEALTHY', 'CLEAN', ?)`,
      [NOW],
    );
  }, /CHECK constraint failed|constraint/i);
  db.close();
});

test('migrate() 可重复执行且不破坏已有数据', () => {
  const db = freshDb();
  db.run(
    `INSERT INTO ai_decisions
      (decision_hash, symbol, timeframe, closed_bar_time_ms, model_id, prompt_version, latency_ms,
       plan_direction, plan_entry_mid, plan_stop_loss, plan_tp1, plan_tp2, input_snapshot_json,
       ai_action, final_gate_status, created_at_ms)
     VALUES ('h1','ETHUSDT','1h',?,'deepseek-chat','p1',900,'LONG',3000,2950,3100,NULL,'{}','HOLD','VETOED_BY_AI',?)`,
    [NOW, NOW],
  );
  const second = migrate(db);
  assert.equal(second.applied, false);
  assert.equal(second.missing.length, 0);
  const count = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM ai_decisions');
  assert.equal(count?.c, 1);
  db.close();
});

test('ai_decisions: decision_hash 唯一 + ai_action 有 CHECK', () => {
  const db = freshDb();
  const insert = (hash: string, action: string, gate = 'AI_FALLBACK_HOLD') =>
    db.run(
      `INSERT INTO ai_decisions
        (decision_hash, symbol, timeframe, closed_bar_time_ms, model_id, prompt_version, latency_ms,
         plan_direction, plan_entry_mid, plan_stop_loss, plan_tp1, input_snapshot_json,
         ai_action, final_gate_status, created_at_ms)
       VALUES (?, 'ETHUSDT','1h',?,'m','p',10,'LONG',3000,2950,3100,'{}',?,?,?)`,
      [hash, NOW, action, gate, NOW],
    );

  insert('dup', 'HOLD');
  assert.throws(() => insert('dup', 'HOLD'), /UNIQUE constraint failed/i);
  assert.throws(() => insert('other', 'MAYBE'), /CHECK constraint failed/i);
  db.close();
});

test('契约 DDL 事实核对：final_gate_status 只有注释没有 CHECK（由 TS 写入层兜底）', () => {
  // 契约 §五 的 ai_decisions 里 final_gate_status 仅以行尾注释枚举取值，
  // 没有 CHECK 约束。这里把事实钉住：库层不拦，因此写入必须走 db/ledger.ts 的
  // 强类型 writer（FinalGateStatus 联合类型 + 运行时白名单），否则脏状态会入库。
  const db = freshDb();
  const schema = db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = 'ai_decisions'");
  const sql = schema?.sql ?? '';
  assert.match(sql, /final_gate_status TEXT NOT NULL/);
  assert.doesNotMatch(sql, /final_gate_status[^,]*CHECK/i);
  db.close();
});

test('trade_intents: 外键指向 ai_decisions，client_order_id 唯一，state 有 CHECK', () => {
  const db = freshDb();
  assert.throws(
    () =>
      db.run(
        `INSERT INTO trade_intents
          (decision_id, mode, client_order_id, symbol, side, planned_entry, planned_qty, planned_stop,
           planned_tp1, planned_tp2, risk_usd, state, created_at_ms, updated_at_ms)
         VALUES (999,'PAPER','tw_ETHUSDT_1_L','ETHUSDT','BUY',3000,0.01,2950,3100,NULL,3,'PENDING_SUBMIT',?,?)`,
        [NOW, NOW],
      ),
    /FOREIGN KEY constraint failed/i,
  );

  const decisionId = db.run(
    `INSERT INTO ai_decisions
      (decision_hash, symbol, timeframe, closed_bar_time_ms, model_id, prompt_version, latency_ms,
       plan_direction, plan_entry_mid, plan_stop_loss, plan_tp1, input_snapshot_json,
       ai_action, final_gate_status, created_at_ms)
     VALUES ('d2','ETHUSDT','1h',?,'m','p',10,'LONG',3000,2950,3100,'{}','LONG','EXECUTED',?)`,
    [NOW, NOW],
  ).lastInsertRowid;

  const insertIntent = (cid: string, state: string) =>
    db.run(
      `INSERT INTO trade_intents
        (decision_id, mode, client_order_id, symbol, side, planned_entry, planned_qty, planned_stop,
         planned_tp1, planned_tp2, risk_usd, state, created_at_ms, updated_at_ms)
       VALUES (?, 'PAPER', ?, 'ETHUSDT','BUY',3000,0.01,2950,3100,NULL,3,?,?,?)`,
      [decisionId, cid, state, NOW, NOW],
    );

  insertIntent('tw_ETHUSDT_2_L', 'PENDING_SUBMIT');
  assert.throws(() => insertIntent('tw_ETHUSDT_2_L', 'PENDING_SUBMIT'), /UNIQUE constraint failed/i);
  assert.throws(() => insertIntent('tw_ETHUSDT_3_L', 'NOT_A_STATE'), /CHECK constraint failed/i);
  db.close();
});

test('broker_orders: role CHECK 覆盖契约的 5 种角色', () => {
  const db = freshDb();
  const decisionId = db.run(
    `INSERT INTO ai_decisions
      (decision_hash, symbol, timeframe, closed_bar_time_ms, model_id, prompt_version, latency_ms,
       plan_direction, plan_entry_mid, plan_stop_loss, plan_tp1, input_snapshot_json,
       ai_action, final_gate_status, created_at_ms)
     VALUES ('d3','SOLUSDT','1h',?,'m','p',10,'LONG',150,148,155,'{}','LONG','EXECUTED',?)`,
    [NOW, NOW],
  ).lastInsertRowid;
  const intentId = db.run(
    `INSERT INTO trade_intents
      (decision_id, mode, client_order_id, symbol, side, planned_entry, planned_qty, planned_stop,
       planned_tp1, planned_tp2, risk_usd, state, created_at_ms, updated_at_ms)
     VALUES (?, 'PAPER','tw_SOLUSDT_9_L','SOLUSDT','BUY',150,1,148,155,NULL,3,'PENDING_SUBMIT',?,?)`,
    [decisionId, NOW, NOW],
  ).lastInsertRowid;

  const roles = ['ENTRY', 'STOP_LOSS', 'TP1', 'TP2', 'EMERGENCY_CLOSE'];
  roles.forEach((role, index) => {
    db.run(
      `INSERT INTO broker_orders
        (intent_id, role, client_order_id, order_type, side, reduce_only, qty, status, updated_at_ms)
       VALUES (?,?,?,'MARKET','BUY',0,1,'NEW',?)`,
      [intentId, role, `tw_SOLUSDT_9_L_${index}`, NOW],
    );
  });
  const stored = db.all<{ role: string }>('SELECT role FROM broker_orders ORDER BY id');
  assert.deepEqual(stored.map((row) => row.role), roles);
  assert.throws(
    () =>
      db.run(
        `INSERT INTO broker_orders (intent_id, role, client_order_id, order_type, side, qty, status, updated_at_ms)
         VALUES (?, 'SNIPER', 'x1', 'MARKET','BUY',1,'NEW',?)`,
        [intentId, NOW],
      ),
    /CHECK constraint failed/i,
  );
  db.close();
});

test('risk_daily_state: 交易日为主键，可更新当日熔断位', () => {
  const db = freshDb();
  db.run(
    `INSERT INTO risk_daily_state (trade_date_utc, start_equity_usd, peak_equity_usd, updated_at_ms)
     VALUES ('2026-11-29', 200, 200, ?)`,
    [NOW],
  );
  db.run(
    `UPDATE risk_daily_state SET daily_tripped = 1, trip_reason = 'MAX_DAILY_LOSS', updated_at_ms = ?
     WHERE trade_date_utc = '2026-11-29'`,
    [NOW + 1],
  );
  const row = db.get<{ daily_tripped: number; trip_reason: string }>(
    'SELECT daily_tripped, trip_reason FROM risk_daily_state WHERE trade_date_utc = ?',
    ['2026-11-29'],
  );
  assert.equal(row?.daily_tripped, 1);
  assert.equal(row?.trip_reason, 'MAX_DAILY_LOSS');
  db.close();
});

test('事务回滚：失败的写入不留下半条意图', () => {
  const db = freshDb();
  const before = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM trade_intents')?.c;
  assert.throws(() => {
    db.transaction(() => {
      db.run(
        `INSERT INTO trade_intents
          (decision_id, mode, client_order_id, symbol, side, planned_entry, planned_qty, planned_stop,
           planned_tp1, risk_usd, state, created_at_ms, updated_at_ms)
         VALUES (999,'PAPER','rollback_me','ETHUSDT','BUY',3000,0.01,2950,3100,3,'PENDING_SUBMIT',?,?)`,
        [NOW, NOW],
      );
    });
  }, /FOREIGN KEY constraint failed/i);
  const after = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM trade_intents')?.c;
  assert.equal(after, before);
  db.close();
});

function hasColumn(db: ReturnType<typeof freshDb>, table: string, column: string): boolean {
  return db.all<{ name: string }>(`PRAGMA table_info(${table})`).some((row) => row.name === column);
}

test('migration v2 建出全部审计表', () => {
  const db = freshDb();
  for (const table of AUDIT_TABLES) {
    assert.ok(tableExists(db, table), `缺少审计表 ${table}`);
  }
  assert.equal(currentVersion(db), SCHEMA_VERSION);
  db.close();
});

test('migration v2 给核心表补上 trace_id / manual_pause 列', () => {
  const db = freshDb();
  assert.ok(hasColumn(db, 'ai_decisions', 'trace_id'));
  assert.ok(hasColumn(db, 'engine_health', 'manual_pause'));
  assert.ok(hasColumn(db, 'engine_health', 'pause_reason'));
  assert.ok(hasColumn(db, 'engine_health', 'paused_at_ms'));
  db.close();
});

test('v1 旧库可原地升级到 v8，且重复执行不报错', () => {
  const db = openDatabase({ filePath: ':memory:' });
  db.exec(SCHEMA_SQL);
  db.exec('PRAGMA user_version = 1;');
  db.exec(
    `INSERT INTO engine_health (id, feed_status, reconcile_status, last_scan_ms, last_reconcile_ms, last_error, updated_at_ms)
     VALUES (1, 'HEALTHY', 'CLEAN', NULL, NULL, NULL, ${NOW})`,
  );
  const first = migrate(db, { nowMs: NOW });
  assert.equal(first.version, SCHEMA_VERSION);
  assert.ok(hasColumn(db, 'ai_decisions', 'trace_id'));
  assert.ok(hasColumn(db, 'ai_decisions', 'plan_id'));
  assert.ok(hasColumn(db, 'ai_decisions', 'plan_anchor_key'));
  assert.ok(hasColumn(db, 'ai_decisions', 'strategy_id'));
  assert.ok(hasColumn(db, 'ai_decisions', 'coin_archetype'));
  assert.ok(hasColumn(db, 'trade_intents', 'plan_id'));
  assert.ok(hasColumn(db, 'trade_intents', 'exit_reason'));
  assert.ok(hasColumn(db, 'trade_intents', 'initial_stop'));
  assert.ok(hasColumn(db, 'trade_intents', 'divergence_trim_done'));
  assert.ok(hasColumn(db, 'trade_intents', 'stop_driver'));
  assert.ok(hasColumn(db, 'trade_intents', 'strategy_id'));
  assert.ok(hasColumn(db, 'trade_intents', 'coin_archetype'));
  assert.ok(hasColumn(db, 'trade_intents', 'max_hold_exit_at_ms'));
  assert.ok(hasColumn(db, 'engine_health', 'manual_pause'));
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pending_plans'"));
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'plan_cooldowns'"));
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'runtime_strategy_overrides'"));
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'archetype_daily_reviews'"));
  assert.ok(hasColumn(db, 'pending_plans', 'entry_client_order_id'));
  assert.ok(hasColumn(db, 'pending_plans', 'entry_intent_id'));
  assert.equal(db.get<{ feed_status: string }>('SELECT feed_status FROM engine_health WHERE id = 1')?.feed_status, 'HEALTHY');
  const second = migrate(db, { nowMs: NOW + 1 });
  assert.equal(second.version, SCHEMA_VERSION);
  assert.equal(second.applied, false);
  db.close();
});
