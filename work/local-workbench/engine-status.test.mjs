import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { readEngineStatus } from './engine-status.mjs';

const NOW = Date.UTC(2026, 10, 29, 18, 0, 0);

function makeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-engine-status-'));
  const file = path.join(dir, 'engine.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE engine_health (
      id INTEGER PRIMARY KEY, feed_status TEXT, reconcile_status TEXT,
      last_scan_ms INTEGER, last_reconcile_ms INTEGER, last_error TEXT, updated_at_ms INTEGER
    );
    CREATE TABLE trade_intents (
      id INTEGER PRIMARY KEY, decision_id INTEGER, symbol TEXT, side TEXT, state TEXT, mode TEXT,
      net_filled_qty REAL, avg_entry_price REAL, planned_entry REAL,
      planned_stop REAL, planned_tp1 REAL, risk_usd REAL,
      created_at_ms INTEGER, updated_at_ms INTEGER, realized_pnl_usd REAL
    );
    CREATE TABLE ai_decisions (
      id INTEGER PRIMARY KEY, symbol TEXT, closed_bar_time_ms INTEGER, ai_action TEXT,
      ai_confidence REAL, ai_tp_mode TEXT, final_gate_status TEXT, reject_reason TEXT, ai_reasoning TEXT,
      net_pnl_bps REAL, label_source TEXT, created_at_ms INTEGER
    );
  `);
  db.prepare(
    'INSERT INTO engine_health VALUES (1, ?, ?, ?, ?, NULL, ?)',
  ).run('HEALTHY', 'CLEAN', NOW - 3_600_000, NOW - 5_000, NOW - 5_000);
  db.prepare(
    `INSERT INTO trade_intents VALUES (1,1,'SOLUSDT','BUY','EXIT_PROTECTED','LIVE',0.07,72.1,72.1,71.4,73.5,0.9,?,?,NULL)`,
  ).run(NOW - 60_000, NOW - 30_000);
  db.prepare(
    `INSERT INTO trade_intents VALUES (2,1,'SOLUSDT','BUY','CLOSED','LIVE',0.07,72.1,72.1,71.4,73.5,0.9,?,?,1.5)`,
  ).run(NOW - 120_000, NOW - 60_000);
  db.prepare(
    `INSERT INTO trade_intents VALUES (3,2,'ETHUSDT','SELL','CLOSED','LIVE',0.03,1650,1650,1680,1600,1,?,?,-0.5)`,
  ).run(NOW - 180_000, NOW - 90_000);
  db.prepare(
    `INSERT INTO trade_intents VALUES (4,2,'ETHUSDT','SELL','CLOSED','LIVE',0.03,1600,1600,1630,1550,1,?,?,9.9)`,
  ).run(NOW - 3 * 86_400_000, NOW - 3 * 86_400_000 + 1_000);
  db.prepare(
    `INSERT INTO ai_decisions VALUES (1,'SOLUSDT',?,'LONG',0.71,'TRAILING_ONLY','EXECUTED',NULL,?,NULL,NULL,?)`,
  ).run(NOW - 3_600_000, '短理由', NOW - 3_600_000);
  db.prepare(
    `INSERT INTO ai_decisions VALUES (2,'ETHUSDT',?,'HOLD',0.3,'TP1_FULL','VETOED_BY_AI','AI_VETO_HOLD',?,NULL,NULL,?)`,
  ).run(NOW - 7_200_000, '长'.repeat(500), NOW - 7_200_000);
  db.close();
  return { dir, file };
}

test('读取健康、持仓、最近决策与当日/累计盈亏', async () => {
  const { file } = makeDb();
  const status = await readEngineStatus(file, { nowMs: NOW });
  assert.equal(status.available, true);
  assert.equal(status.health.feedStatus, 'HEALTHY');
  assert.equal(status.health.reconcileStatus, 'CLEAN');
  assert.equal(status.health.staleMs, 5_000);

  assert.equal(status.openPositions.length, 1);
  assert.equal(status.openPositions[0].symbol, 'SOLUSDT');
  assert.equal(status.openPositions[0].qty, 0.07);
  assert.equal(status.openPositions[0].tpMode, 'TRAILING_ONLY');

  assert.equal(status.recentDecisions.length, 2);
  assert.equal(status.recentDecisions[0].gateStatus, 'VETOED_BY_AI', '按 id 倒序，最新在前');
  assert.equal(status.recentDecisions[1].gateStatus, 'EXECUTED');
  assert.ok(status.recentDecisions[0].reasoning.length <= 201, '超长 reasoning 必须截断');

  assert.equal(status.today.date, '2026-11-29');
  assert.equal(status.today.closedCount, 2, '只统计当日平仓');
  assert.equal(status.today.realizedPnlUsd, 1, '1.5 + (-0.5)');
  assert.equal(status.today.wins, 1);
  assert.equal(status.today.losses, 1);

  assert.equal(status.allTime.closedCount, 3);
  assert.equal(status.allTime.realizedPnlUsd, 10.9);
});

test('库不存在 / 未配置 → 明确返回不可用，不抛异常', async () => {
  assert.deepEqual(await readEngineStatus(null), { available: false, reason: 'ENGINE_DB_NOT_CONFIGURED' });
  const missing = await readEngineStatus(path.join(os.tmpdir(), 'definitely-not-here.sqlite'));
  assert.equal(missing.available, false);
  assert.equal(missing.reason, 'ENGINE_DB_NOT_FOUND');
});

test('损坏文件 → available:false 且带原因', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-engine-bad-'));
  const file = path.join(dir, 'broken.sqlite');
  fs.writeFileSync(file, 'not a sqlite database');
  const status = await readEngineStatus(file);
  assert.equal(status.available, false);
  assert.ok(['ENGINE_DB_UNREADABLE', 'ENGINE_DB_ERROR'].includes(status.reason), `unexpected ${status.reason}`);
});