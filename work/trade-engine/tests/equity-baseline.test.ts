import assert from 'node:assert/strict';
import test from 'node:test';

import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import { RiskLedger } from '../src/risk/guard.ts';

const NOW = 1_796_000_000_000;

function ledgerWith(dbFile = ':memory:'): { db: ReturnType<typeof openDatabase>; ledger: RiskLedger } {
  const db = openDatabase({ filePath: dbFile });
  migrate(db);
  const ledger = new RiskLedger(db, {
    initialEquityUsd: 200,
    maxDailyLossPct: 0.05,
    maxTotalDrawdownPct: 0.2,
    maxConsecutiveLosses: 3,
    cooldownHours: 4,
    now: () => NOW,
  });
  return { db, ledger };
}

function insertClosedIntent(
  db: ReturnType<typeof openDatabase>,
  options: { hash: string; clientOrderId: string; pnl: number; fee: number; mode?: 'PAPER' | 'LIVE' },
): void {
  db.run(
    `INSERT INTO ai_decisions
      (decision_hash, trace_id, symbol, timeframe, closed_bar_time_ms, model_id, prompt_version, latency_ms,
       plan_direction, plan_entry_mid, plan_stop_loss, plan_tp1, input_snapshot_json, ai_action, final_gate_status, created_at_ms)
     VALUES (?, 't1', 'ETHUSDT', '1h', ?, 'm', 'p', 0, 'LONG', 100, 99, 101, '{}', 'LONG', 'EXECUTED', ?)`,
    [options.hash, NOW, NOW],
  );
  const decisionId = Number(db.get<{ id: number }>('SELECT id FROM ai_decisions WHERE decision_hash = ?', [options.hash])!.id);
  db.run(
    `INSERT INTO trade_intents
      (decision_id, mode, client_order_id, symbol, side, planned_entry, planned_qty, planned_stop, planned_tp1,
       risk_usd, state, realized_pnl_usd, realized_fee_usd, created_at_ms, updated_at_ms)
     VALUES (?, ?, ?, 'ETHUSDT', 'BUY', 100, 1, 99, 101, 1, 'CLOSED', ?, ?, ?, ?)`,
    [decisionId, options.mode ?? 'PAPER', options.clientOrderId, options.pnl, options.fee, NOW, NOW],
  );
}

test('assertBaseline：首日 200 + 真实钱包 60 时判定不一致', () => {
  const { db, ledger } = ledgerWith();
  ledger.ensureDay(NOW, 200);
  const check = ledger.assertBaseline(
    { walletBalanceUsd: 60.2, totalEquityUsd: 60.2, unrealizedPnlUsd: 0 },
    'LIVE',
  );
  assert.equal(check.ok, false);
  assert.equal(check.initialEquityUsd, 200);
  assert.ok(check.message.includes('wallet=60.20'));
  db.close();
});

test('assertBaseline：initial + 已实现盈亏 与钱包一致时通过', () => {
  const { db, ledger } = ledgerWith();
  ledger.ensureDay(NOW, 60);
  insertClosedIntent(db, { hash: 'h-ok', clientOrderId: 'tw_ETHUSDT_1_L', pnl: -12, fee: 0.1 });
  ledger.recordClosedTrade({ pnlUsd: -12, equityUsd: 48 }, NOW);
  const check = ledger.assertBaseline(
    { walletBalanceUsd: 48, totalEquityUsd: 48, unrealizedPnlUsd: 0 },
    'PAPER',
  );
  assert.equal(check.ok, true);
  assert.equal(check.expectedUsd, 48);
  assert.equal(check.actualUsd, 48);
  db.close();
});

test('assertBaseline：用钱包余额比对，不受未实现盈亏影响', () => {
  const { db, ledger } = ledgerWith();
  ledger.ensureDay(NOW, 60);
  // 钱包 60（无已实现盈亏），但持仓浮盈 5 让 totalEquity=65；不应误报。
  const check = ledger.assertBaseline(
    { walletBalanceUsd: 60, totalEquityUsd: 65, unrealizedPnlUsd: 5 },
    'PAPER',
  );
  assert.equal(check.ok, true);
  assert.equal(check.actualUsd, 60);
  db.close();
});

test('assertBaseline：BNB 抵扣手续费造成的钱包偏高计入容差', () => {
  const { db, ledger } = ledgerWith();
  ledger.ensureDay(NOW, 100);
  // 账本 realized=-100，累计手续费 50（BNB 抵扣，钱包不下降）→ expected=0，wallet=50；
  // 容差取 max(5, 20%×100, 2×50)=100，应通过并打印 fee。
  db.run(
    `INSERT INTO ai_decisions
      (decision_hash, trace_id, symbol, timeframe, closed_bar_time_ms, model_id, prompt_version, latency_ms,
       plan_direction, plan_entry_mid, plan_stop_loss, plan_tp1, input_snapshot_json, ai_action, final_gate_status, created_at_ms)
     VALUES ('h1', 't1', 'ETHUSDT', '1h', ?, 'm', 'p', 0, 'LONG', 100, 99, 101, '{}', 'LONG', 'EXECUTED', ?)`,
    [NOW, NOW],
  );
  const decisionId = Number(db.get<{ id: number }>("SELECT id FROM ai_decisions WHERE decision_hash='h1'")!.id);
  db.run(
    `INSERT INTO trade_intents
      (decision_id, mode, client_order_id, symbol, side, planned_entry, planned_qty, planned_stop, planned_tp1,
       risk_usd, state, realized_pnl_usd, realized_fee_usd, created_at_ms, updated_at_ms)
     VALUES (?, 'PAPER', 'tw_ETHUSDT_1_L', 'ETHUSDT', 'BUY', 100, 1, 99, 101, 1, 'CLOSED', -100, 50, ?, ?)`,
    [decisionId, NOW, NOW],
  );
  const check = ledger.assertBaseline(
    { walletBalanceUsd: 50, totalEquityUsd: 50, unrealizedPnlUsd: 0 },
    'PAPER',
  );
  assert.equal(check.ok, true);
  assert.equal(check.realizedFeeUsd, 50);
  db.close();
});

test('recordClosedTrade：真实权益跌破 20% 时落库 global_killed，且峰值不被 200 污染', () => {
  const { db, ledger } = ledgerWith();
  ledger.ensureDay(NOW, 60);
  const row = ledger.recordClosedTrade({ pnlUsd: -12, equityUsd: 48, reason: 'STOP_LOSS' }, NOW);
  assert.equal(row.global_killed, 1);
  assert.equal(row.peak_equity_usd, 60, 'peak 应保持 60，而不是被静态 200 覆盖');
  assert.equal(ledger.snapshot({ equityUsd: 48, unrealizedPnlUsd: 0, openPositions: 0 }, NOW).globalKilled, true);
  db.close();
});