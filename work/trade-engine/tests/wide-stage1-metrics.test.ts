import assert from 'node:assert/strict';
import test from 'node:test';

import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import { insertEngineEvent } from '../src/db/audit.ts';
import { computeWideStage1Metrics } from '../src/acceptance/wide-stage1-metrics.ts';

const NOW = 1_760_400_000_000;
const PORTFOLIO = 'wide-portb-2000-v1';

function freshDb() {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: NOW });
  return db;
}

function insertBatch(
  db: ReturnType<typeof freshDb>,
  batchId: string,
  phase: 'DONE' | 'ABORTED',
  plannedOrders: number,
  executedOrders: number,
  freshness: number,
): void {
  db.run(
    `INSERT INTO rebalance_batches
      (batch_id, portfolio_id, risk_generation, bar_close_ms, phase, universe_count, freshness_ratio,
       planned_orders, executed_orders, skipped_min_notional, avg_slippage_bps, abort_reason,
       created_at_ms, updated_at_ms)
     VALUES (?,?,1,?,?,120,?,?,?,0,0,?,?,?)`,
    [batchId, PORTFOLIO, NOW - 3_600_000, phase, freshness, plannedOrders, executedOrders, phase === 'ABORTED' ? 'RISK_GENERATION_PREEMPTED' : null, NOW - 3_600_000, NOW - 3_600_000],
  );
}

function insertPosition(
  db: ReturnType<typeof freshDb>,
  symbol: string,
  direction: 'LONG' | 'SHORT',
  stopState: 'NONE' | 'ACTIVE',
  activeStopClientId: string | null,
): void {
  db.run(
    `INSERT INTO portfolio_positions
      (portfolio_id, symbol, direction, qty, avg_entry_price, status,
       active_stop_client_id, stop_state, opened_at_ms, updated_at_ms)
     VALUES (?,?,?,1,100,'OPEN',?,?,?,?)`,
    [PORTFOLIO, symbol, direction, activeStopClientId, stopState, NOW - 7_200_000, NOW - 3_600_000],
  );
}

function insertSlippage(db: ReturnType<typeof freshDb>, count: number, bps: number): void {
  for (let index = 0; index < count; index += 1) {
    db.run(
      `INSERT INTO position_events
        (portfolio_id, batch_id, symbol, direction, event_type, qty_delta, price, notional_usd,
         realized_pnl_usd, fee_usd, funding_usd, client_order_id, created_at_ms, slippage_bps)
       VALUES (?,?,'AAAUSDT','LONG','OPEN',1,100,100,0,0,0,?,?,?)`,
      [PORTFOLIO, `batch_${index}`, `tw_wb_x_${index}`, NOW - 1_000, bps],
    );
  }
}

function insertExecutionOrder(
  db: ReturnType<typeof freshDb>,
  clientOrderId: string,
  status: string,
  orderType: 'GTX' | 'MARKET' = 'GTX',
  errorCode: string | null = null,
): void {
  db.run(
    `INSERT INTO execution_orders
      (client_order_id, batch_id, portfolio_id, symbol, side, reduce_only, order_type,
       target_qty, filled_qty, avg_price, status, error_code, exchange_order_id, created_at_ms, updated_at_ms)
     VALUES (?,?,?,'AAAUSDT','BUY',0,?,1,0,NULL,?,?,NULL,?,?)`,
    [clientOrderId, 'b', PORTFOLIO, orderType, status, errorCode, NOW - 1_000, NOW - 1_000],
  );
}

test('阶段 1 指标：健康样本通过（裸仓 <=5s、止损失败已解除、滑点中位数 6bps）', () => {
  const db = freshDb();
  insertBatch(db, 'b_done', 'DONE', 4, 4, 0.99);
  insertBatch(db, 'b_aborted', 'ABORTED', 0, 0, 1);
  insertPosition(db, 'AAAUSDT', 'LONG', 'ACTIVE', 'tw_ws_aaa_L_1');
  insertSlippage(db, 15, 5);
  insertSlippage(db, 15, -7);
  db.run(
    `INSERT INTO reconcile_reports
      (trigger, started_at_ms, finished_at_ms, clean, blocking, issues_json, summary_json, created_at_ms)
     VALUES ('periodic',?,?,1,0,'[]',?,?)`,
    [NOW - 60_000, NOW - 59_000, JSON.stringify({ nakedRecoveries: [{ intentId: 1, nakedMs: 1800 }] }), NOW - 59_000],
  );

  const metrics = computeWideStage1Metrics(db, { nowMs: NOW, windowHours: 72 });
  assert.equal(metrics.applicable, true);
  assert.equal(metrics.reconcile.nakedViolations, 0);
  assert.equal(metrics.reconcile.nakedRecoveries, 1);
  assert.equal(metrics.reconcile.maxNakedMs, 1800);
  assert.equal(metrics.stopSyncFailures.unhandled, 0);
  assert.equal(metrics.slippage.samples, 30);
  assert.ok(Math.abs((metrics.slippage.medianAbsBps ?? 0) - 6) < 1e-9);
  assert.equal(metrics.batches.done, 1);
  assert.equal(metrics.batches.executedOrders, 4);
  assert.equal(metrics.positions.missingActiveStop, 0);
  assert.equal(metrics.verdict.pass, true, metrics.verdict.failures.join(';'));
  db.close();
});

test('阶段 1 指标：裸仓超时、未处理止损失败、滑点超线、持仓缺保护全部判 FAIL', () => {
  const db = freshDb();
  insertBatch(db, 'b_done', 'DONE', 2, 2, 0.97);
  insertPosition(db, 'AAAUSDT', 'LONG', 'NONE', null);
  insertSlippage(db, 35, 20);
  db.run(
    `INSERT INTO reconcile_reports
      (trigger, started_at_ms, finished_at_ms, clean, blocking, issues_json, summary_json, created_at_ms)
     VALUES ('periodic',?,?,0,1,'[]',?,?)`,
    [NOW - 60_000, NOW - 59_000, JSON.stringify({ nakedRecoveries: [{ intentId: 2, nakedMs: 6200 }] }), NOW - 59_000],
  );
  insertEngineEvent(db, {
    atMs: NOW - 30_000,
    traceId: 'sys:WIDE_STOP_SYNC_FAILED:1',
    kind: 'WIDE_STOP_SYNC_FAILED',
    symbol: 'AAAUSDT',
    detail: { symbol: 'AAAUSDT', direction: 'LONG', code: -4120, stopProtocol: 'EXPLICIT_QTY', message: 'Order type not supported' },
  });

  const metrics = computeWideStage1Metrics(db, { nowMs: NOW, windowHours: 72 });
  assert.equal(metrics.reconcile.nakedViolations, 1);
  assert.equal(metrics.stopSyncFailures.total, 1);
  assert.equal(metrics.stopSyncFailures.unhandled, 1);
  assert.equal(metrics.stopSyncFailures.byCode['-4120'], 1);
  assert.ok((metrics.slippage.medianAbsBps ?? 0) > 12);
  assert.equal(metrics.positions.missingActiveStop, 1);
  assert.equal(metrics.verdict.pass, false);
  assert.ok(metrics.verdict.failures.some((item) => item.startsWith('naked_gt_')));
  assert.ok(metrics.verdict.failures.some((item) => item.startsWith('unhandled_stop_sync_failures=')));
  assert.ok(metrics.verdict.failures.some((item) => item.startsWith('slippage_median=')));
  assert.ok(metrics.verdict.failures.some((item) => item.startsWith('open_positions_without_active_stop=')));
  db.close();
});

test('阶段 1 指标：止损失败后仓位已关闭不计未处理；无宽池表时 fail-closed', () => {
  const db = freshDb();
  insertBatch(db, 'b_done', 'DONE', 1, 1, 0.99);
  db.run(
    `INSERT INTO reconcile_reports
      (trigger, started_at_ms, finished_at_ms, clean, blocking, issues_json, summary_json, created_at_ms)
     VALUES ('periodic',?,?,1,0,'[]',?,?)`,
    [NOW - 60_000, NOW - 59_000, JSON.stringify({ nakedRecoveries: [] }), NOW - 59_000],
  );
  insertEngineEvent(db, {
    atMs: NOW - 30_000,
    traceId: 'sys:WIDE_STOP_SYNC_FAILED:2',
    kind: 'WIDE_STOP_SYNC_FAILED',
    symbol: 'BBBUSDT',
    detail: { symbol: 'BBBUSDT', direction: 'LONG', code: -2019, stopProtocol: 'CLOSE_POSITION', message: 'Margin insufficient' },
  });
  insertSlippage(db, 30, 3);

  const metrics = computeWideStage1Metrics(db, { nowMs: NOW });
  assert.equal(metrics.stopSyncFailures.total, 1);
  assert.equal(metrics.stopSyncFailures.unhandled, 0);
  assert.equal(metrics.verdict.pass, true, metrics.verdict.failures.join(';'));
  db.close();

  // 旧库（无宽池表）必须 applicable=false 且 FAIL，避免拿空数据误判通过
  const legacy = openDatabase({ filePath: ':memory:' });
  migrate(legacy, { nowMs: NOW });
  legacy.exec('DROP TABLE portfolio_positions; DROP TABLE rebalance_batches; DROP TABLE position_events;');
  const empty = computeWideStage1Metrics(legacy, { nowMs: NOW });
  assert.equal(empty.applicable, false);
  assert.equal(empty.verdict.pass, false);
  assert.ok(empty.verdict.failures.includes('wide_ledger_not_present'));
  legacy.close();
});
// ─────────────────────────────────────────────────────────────────────────────
// P0-D：验收门禁必须能证明「真的成交了」，而不只是「没观察到失败」
// ─────────────────────────────────────────────────────────────────────────────

function insertCleanReconcile(db: ReturnType<typeof freshDb>): void {
  db.run(
    `INSERT INTO reconcile_reports
      (trigger, started_at_ms, finished_at_ms, clean, blocking, issues_json, summary_json, created_at_ms)
     VALUES ('periodic',?,?,1,0,'[]',?,?)`,
    [NOW - 60_000, NOW - 59_000, JSON.stringify({ nakedRecoveries: [] }), NOW - 59_000],
  );
}

test('P0-D 零成交批次必须 FAIL：DONE 不等于真的成交了', () => {
  const db = freshDb();
  // 计划 15 单、实际 0 单，批次仍然写 DONE（旧实现会判 PASS）
  insertBatch(db, 'b_zero', 'DONE', 15, 0, 1);
  insertCleanReconcile(db);
  insertSlippage(db, 30, 3);

  const metrics = computeWideStage1Metrics(db, { nowMs: NOW, windowHours: 72 });
  assert.equal(metrics.batches.done, 1);
  assert.equal(metrics.batches.executedOrders, 0);
  assert.equal(metrics.verdict.pass, false, '零成交绝不能 PASS');
  assert.ok(
    metrics.verdict.failures.some((item) => item.startsWith('zero_executed_orders')),
    metrics.verdict.failures.join(';'),
  );
  db.close();
});

test('P0-D 修正：planned=10 执行 6（其余为合法价差跳过）必须 PASS —— 完成率不是放行判据', () => {
  const db = freshDb();
  // VPS 真实长跑同构：planned 含 SPREAD_TOO_WIDE 合法跳过，executed 明显小于 planned
  insertBatch(db, 'b_low', 'DONE', 10, 6, 1);
  insertCleanReconcile(db);
  insertSlippage(db, 30, 3);

  const metrics = computeWideStage1Metrics(db, { nowMs: NOW, windowHours: 72 });
  assert.equal(
    metrics.verdict.pass,
    true,
    `合法跳过不得判死健康运行：${metrics.verdict.failures.join(';')}`,
  );
  assert.ok(
    metrics.verdict.warnings.some((item) => item.startsWith('execution_completion=')),
    '低完成率应保留为 warning 供参考',
  );
  db.close();
});

test('P0-D 修正：execution_orders 出现真实 ERROR 必须 FAIL', () => {
  const db = freshDb();
  insertBatch(db, 'b_done', 'DONE', 5, 5, 0.99);
  insertCleanReconcile(db);
  insertSlippage(db, 30, 3);
  insertExecutionOrder(db, 'tw_wb_b_AAA_1', 'ERROR', 'MARKET', '-1013');

  const metrics = computeWideStage1Metrics(db, { nowMs: NOW, windowHours: 72 });
  assert.equal(metrics.verdict.pass, false);
  assert.ok(
    metrics.verdict.failures.some((item) => item.startsWith('execution_errors=')),
    metrics.verdict.failures.join(';'),
  );
  assert.equal(metrics.executionOrders.errors, 1);
  assert.equal(metrics.executionOrders.errorCodes['-1013'], 1);
  db.close();
});

test('P0-D 修正：Post-Only 拒单与终态未知不算真实失败', () => {
  const db = freshDb();
  insertBatch(db, 'b_done', 'DONE', 5, 5, 0.99);
  insertCleanReconcile(db);
  insertSlippage(db, 30, 3);
  insertExecutionOrder(db, 'tw_wb_b_AAA_2', 'REJECTED_GTX', 'GTX', '-5022');
  insertExecutionOrder(db, 'tw_wb_b_AAA_3', 'UNKNOWN', 'GTX', 'NETWORK');

  const metrics = computeWideStage1Metrics(db, { nowMs: NOW, windowHours: 72 });
  assert.equal(metrics.verdict.pass, true, metrics.verdict.failures.join(';'));
  assert.equal(metrics.executionOrders.rejectedGtx, 1);
  assert.equal(metrics.executionOrders.unknown, 1);
  assert.equal(metrics.executionOrders.errors, 0);
  db.close();
});

test('P0-D 滑点样本不足必须 FAIL：没有证据不等于通过', () => {
  const db = freshDb();
  insertBatch(db, 'b_done', 'DONE', 4, 4, 0.99);
  insertCleanReconcile(db);
  insertSlippage(db, 5, 3);

  const metrics = computeWideStage1Metrics(db, { nowMs: NOW, windowHours: 72 });
  assert.equal(metrics.verdict.pass, false);
  assert.ok(
    metrics.verdict.failures.some((item) => item.startsWith('slippage_samples=')),
    metrics.verdict.failures.join(';'),
  );
  db.close();
});

test('P0-D 候选池完整率不足必须 FAIL', () => {
  const db = freshDb();
  insertBatch(db, 'b_done', 'DONE', 4, 4, 0.8);
  insertCleanReconcile(db);
  insertSlippage(db, 30, 3);

  const metrics = computeWideStage1Metrics(db, { nowMs: NOW, windowHours: 72 });
  assert.equal(metrics.verdict.pass, false);
  assert.ok(
    metrics.verdict.failures.some((item) => item.startsWith('min_freshness=')),
    metrics.verdict.failures.join(';'),
  );
  db.close();
});

test('P0-D 对账 DIRTY 或对账样本为空必须 FAIL', () => {
  const dirty = freshDb();
  insertBatch(dirty, 'b_done', 'DONE', 4, 4, 0.99);
  insertSlippage(dirty, 30, 3);
  dirty.run(
    `INSERT INTO reconcile_reports
      (trigger, started_at_ms, finished_at_ms, clean, blocking, issues_json, summary_json, created_at_ms)
     VALUES ('periodic',?,?,0,1,'[]',?,?)`,
    [NOW - 60_000, NOW - 59_000, JSON.stringify({ nakedRecoveries: [] }), NOW - 59_000],
  );
  const dirtyMetrics = computeWideStage1Metrics(dirty, { nowMs: NOW, windowHours: 72 });
  assert.equal(dirtyMetrics.verdict.pass, false);
  assert.ok(dirtyMetrics.verdict.failures.some((item) => item.startsWith('reconcile_dirty=')));
  dirty.close();

  const empty = freshDb();
  insertBatch(empty, 'b_done', 'DONE', 4, 4, 0.99);
  insertSlippage(empty, 30, 3);
  const emptyMetrics = computeWideStage1Metrics(empty, { nowMs: NOW, windowHours: 72 });
  assert.equal(emptyMetrics.verdict.pass, false);
  assert.ok(emptyMetrics.verdict.failures.includes('reconcile_reports_empty'));
  empty.close();
});

test('权益口径：MTM 不吃 cap，sizing 受 cap 封顶且可观测', () => {
  const db = freshDb();
  insertBatch(db, 'b_ok', 'DONE', 4, 4, 0.99);
  insertSlippage(db, 30, 3);
  insertPosition(db, 'AAAUSDT', 'LONG', 'ACTIVE', 'stop_1');
  // 已实现净额 = +50 - 5 + (-2) = +43
  db.run(
    `INSERT INTO position_events
      (portfolio_id, batch_id, symbol, direction, event_type, qty_delta, price, notional_usd,
       realized_pnl_usd, fee_usd, funding_usd, client_order_id, created_at_ms, slippage_bps)
     VALUES (?,NULL,'AAAUSDT','LONG','CLOSE',1,100,100,50,5,-2,'tw_wb_x_close',?,0)`,
    [PORTFOLIO, NOW - 500],
  );
  db.run(
    `INSERT OR REPLACE INTO last_exchange_snapshot (id, snapshot_json, captured_at_ms)
     VALUES (1, ?, ?)`,
    [JSON.stringify({ account: { unrealizedPnlUsd: -3 } }), NOW - 100],
  );

  // 净值 1040 高于 cap 1000：MTM 保持 1040，sizing 被压回 1000。
  const capped = computeWideStage1Metrics(db, {
    nowMs: NOW,
    windowHours: 72,
    accountEquityUsd: 1000,
    equityCapUsd: 1000,
    portfolioId: PORTFOLIO,
  });
  assert.equal(capped.equity.portfolioId, PORTFOLIO);
  assert.equal(capped.equity.realizedDeltaUsd, 43);
  assert.equal(capped.equity.unrealizedPnlUsd, -3);
  assert.equal(capped.equity.mtmEquityUsd, 1040);
  assert.equal(capped.equity.sizingEquityUsd, 1000);
  assert.equal(capped.equity.sizingCapped, true);

  // 无 cap：sizing 跟随净值，且不报「被封顶」。
  const uncapped = computeWideStage1Metrics(db, {
    nowMs: NOW,
    windowHours: 72,
    accountEquityUsd: 1000,
    equityCapUsd: null,
    portfolioId: PORTFOLIO,
  });
  assert.equal(uncapped.equity.sizingEquityUsd, 1040);
  assert.equal(uncapped.equity.sizingCapped, null);

  // 未传算仓基准：equity 段全部为 null，不影响原有验收判定。
  const legacy = computeWideStage1Metrics(db, { nowMs: NOW, windowHours: 72 });
  assert.equal(legacy.equity.mtmEquityUsd, null);
  assert.equal(legacy.equity.sizingEquityUsd, null);
  assert.equal(legacy.equity.sizingCapped, null);
  db.close();
});

test('敞口与 P&L 分解：shortShare / net / gross 与成本分解', () => {
  const db = freshDb();
  insertBatch(db, 'b1', 'DONE', 2, 2, 1.0);
  insertSlippage(db, 30, 3);
  insertPosition(db, 'SHORT1', 'SHORT', 'ACTIVE', 's1');
  insertPosition(db, 'LONG1', 'LONG', 'ACTIVE', 's2');
  db.run(
    `INSERT INTO position_events
      (portfolio_id, batch_id, symbol, direction, event_type, qty_delta, price, notional_usd,
       realized_pnl_usd, fee_usd, funding_usd, client_order_id, created_at_ms, slippage_bps)
     VALUES (?,NULL,'SHORT1','SHORT','CLOSE',1,100,100,10,1,-0.5,'x',?,5)`,
    [PORTFOLIO, NOW - 500],
  );
  const m = computeWideStage1Metrics(db, { nowMs: NOW, windowHours: 72, portfolioId: PORTFOLIO });
  assert.equal(m.exposure.openPositions, 2);
  assert.equal(m.exposure.grossUsd, 200);
  assert.equal(m.exposure.netUsd, 0);
  assert.equal(m.exposure.shortSharePct, 50);
  assert.equal(m.exposure.realizedSignalPnlUsd, 10);
  assert.equal(m.exposure.realizedFeeUsd, 1);
  assert.equal(m.exposure.realizedFundingUsd, -0.5);
  assert.ok((m.exposure.estimatedSlippageCostUsd ?? 0) > 0);
  assert.ok(!m.verdict.warnings.some((w) => w.startsWith('short_cluster=')));
  db.close();
});

test('空头簇 > 70% 触发告警', () => {
  const db = freshDb();
  insertBatch(db, 'b1', 'DONE', 1, 1, 1.0);
  insertSlippage(db, 30, 3);
  insertPosition(db, 'S1', 'SHORT', 'ACTIVE', 's1');
  const m = computeWideStage1Metrics(db, { nowMs: NOW, windowHours: 72, portfolioId: PORTFOLIO });
  assert.equal(m.exposure.shortSharePct, 100);
  assert.ok(m.verdict.warnings.some((w) => w.startsWith('short_cluster=')));
  db.close();
});

test('组合 ID 对不上必须 FAIL：空结果不得伪装成「空仓、无盈亏」', () => {
  const db = freshDb();
  insertBatch(db, 'b_done', 'DONE', 4, 4, 0.99);
  insertCleanReconcile(db);
  insertSlippage(db, 30, 3);
  insertPosition(db, 'AAAUSDT', 'LONG', 'ACTIVE', 'stop_1');

  // 正确 ID：权益/敞口都有数据，判 PASS。
  const right = computeWideStage1Metrics(db, { nowMs: NOW, windowHours: 72, portfolioId: PORTFOLIO });
  assert.equal(right.verdict.pass, true, right.verdict.failures.join(';'));
  assert.equal(right.exposure.openPositions, 1);
  assert.ok(
    !right.verdict.failures.some((item) => item.startsWith('portfolio_id_mismatch(')),
    '正确 ID 不得误报不匹配',
  );

  // 典型误用：手动运行漏了 TRADE_ENGINE_CONFIG，读到默认 ai-live.json 的 "v1"。
  const wrong = computeWideStage1Metrics(db, { nowMs: NOW, windowHours: 72, portfolioId: 'v1' });
  assert.equal(wrong.exposure.openPositions, 0, '错 ID 确实查不到持仓（这正是静默失败的来源）');
  assert.equal(wrong.verdict.pass, false);
  const mismatch = wrong.verdict.failures.find((item) => item.startsWith('portfolio_id_mismatch('));
  assert.ok(mismatch, wrong.verdict.failures.join(';'));
  assert.ok(mismatch.includes('configured=v1'), mismatch);
  assert.ok(mismatch.includes(`in_db=${PORTFOLIO}`), mismatch);
  db.close();
});
