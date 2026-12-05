import assert from 'node:assert/strict';
import test from 'node:test';

import { openDatabase } from '../src/db/client.ts';
import {
  CORE_TABLES,
  SCHEMA_VERSION,
  currentVersion,
  migrate,
  tableExists,
} from '../src/db/migrations.ts';
import { WidePortfolioLedger } from '../src/db/wide-ledger.ts';

const NOW = 1_796_300_000_000;

function freshDb() {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: NOW });
  return db;
}

test('v12 建出 6 张宽池表并全部加入 CORE_TABLES', () => {
  const db = freshDb();
  const expected = [
    'portfolio_positions',
    'position_events',
    'rebalance_batches',
    'execution_orders',
    'emergency_flatten_jobs',
    'portfolio_vol_state',
    'wide_signal_snapshots',
  ];
  assert.equal(currentVersion(db), SCHEMA_VERSION);
  assert.equal(SCHEMA_VERSION, 16);
  for (const table of expected) {
    assert.ok((CORE_TABLES as readonly string[]).includes(table), `${table} 未加入 CORE_TABLES`);
    assert.ok(tableExists(db, table), `缺少 ${table}`);
  }
  const volColumns = db.all<{ name: string }>('PRAGMA table_info(portfolio_vol_state)');
  assert.ok(
    volColumns.some((column) => column.name === 'applied_vol_scale'),
    'portfolio_vol_state 缺少 applied_vol_scale（√k 修复）',
  );
  assert.ok(
    volColumns.some((column) => column.name === 'vol_scale_known'),
    'portfolio_vol_state 缺少 vol_scale_known（旧行隔离）',
  );
  assert.ok(
    volColumns.some((column) => column.name === 'vol_reason'),
    'portfolio_vol_state 缺少 vol_reason（v16 审计：为什么是这个值）',
  );
  assert.ok(
    volColumns.some((column) => column.name === 'sample_count'),
    'portfolio_vol_state 缺少 sample_count（v16 审计：参与计算的样本数）',
  );
  const riskColumns = db.all<{ name: string }>('PRAGMA table_info(risk_runtime_state)');
  assert.ok(riskColumns.some((column) => column.name === 'risk_generation'));
  const second = migrate(db, { nowMs: NOW + 1 });
  assert.equal(second.applied, false);
  assert.equal(second.missing.length, 0);
  db.close();
});

test('applyFillEvent 原子维护加权均价、减仓 PnL、费用与平仓状态', () => {
  const db = freshDb();
  const ledger = new WidePortfolioLedger(db);

  ledger.applyFillEvent({
    portfolioId: 'PORT_B_2000',
    symbol: 'BTCUSDT',
    direction: 'LONG',
    eventType: 'OPEN',
    qtyDelta: 10,
    price: 100,
    feeUsd: 1,
    createdAtMs: NOW,
  });
  const afterAdd = ledger.applyFillEvent({
    portfolioId: 'PORT_B_2000',
    symbol: 'BTCUSDT',
    direction: 'LONG',
    eventType: 'ADD',
    qtyDelta: 10,
    price: 120,
    feeUsd: 1,
    createdAtMs: NOW + 1,
  }).position;
  assert.equal(afterAdd.qty, 20);
  assert.equal(afterAdd.avg_entry_price, 110);

  const afterTrim = ledger.applyFillEvent({
    portfolioId: 'PORT_B_2000',
    symbol: 'BTCUSDT',
    direction: 'LONG',
    eventType: 'TRIM',
    qtyDelta: -5,
    price: 130,
    feeUsd: 0.5,
    createdAtMs: NOW + 2,
  }).position;
  assert.equal(afterTrim.qty, 15);
  assert.equal(afterTrim.realized_pnl_usd, 100);
  assert.equal(afterTrim.realized_fee_usd, 2.5);

  ledger.applyFillEvent({
    portfolioId: 'PORT_B_2000',
    symbol: 'BTCUSDT',
    direction: 'LONG',
    eventType: 'FUNDING',
    qtyDelta: 0,
    fundingUsd: -2.5,
    createdAtMs: NOW + 3,
  });
  const closed = ledger.applyFillEvent({
    portfolioId: 'PORT_B_2000',
    symbol: 'BTCUSDT',
    direction: 'LONG',
    eventType: 'CLOSE',
    qtyDelta: -15,
    price: 100,
    feeUsd: 0.75,
    createdAtMs: NOW + 4,
  }).position;

  assert.equal(closed.qty, 0);
  assert.equal(closed.status, 'CLOSED');
  assert.equal(closed.closed_at_ms, NOW + 4);
  assert.equal(closed.realized_pnl_usd, -50);
  assert.equal(closed.realized_fee_usd, 3.25);
  assert.equal(closed.realized_funding_usd, -2.5);
  assert.equal(ledger.getTotalRealizedDelta(), -55.75);
  assert.deepEqual(ledger.getTotalRealizedComponents(), {
    realizedPnlUsd: -50,
    realizedFeeUsd: 3.25,
    realizedFundingUsd: -2.5,
    netUsd: -55.75,
  });
  db.close();
});

test('止损单活状态支持 ACTIVE -> SUPERSEDED_PENDING_CANCEL -> CLEAR', () => {
  const db = freshDb();
  const ledger = new WidePortfolioLedger(db);
  ledger.applyFillEvent({
    portfolioId: 'P',
    symbol: 'ETHUSDT',
    direction: 'SHORT',
    eventType: 'OPEN',
    qtyDelta: 2,
    price: 3000,
    createdAtMs: NOW,
  });
  assert.equal(ledger.markStopActive('P', 'ETHUSDT', 'SHORT', 'a1', 'c1', 3100, NOW + 1), true);
  assert.equal(ledger.getPosition('P', 'ETHUSDT', 'SHORT')?.stop_state, 'ACTIVE');
  assert.equal(ledger.markStopSuperseded('P', 'ETHUSDT', 'SHORT', 'a1', 'c1', NOW + 2), true);
  const superseded = ledger.getPosition('P', 'ETHUSDT', 'SHORT');
  assert.equal(superseded?.stop_state, 'SUPERSEDED_PENDING_CANCEL');
  assert.equal(superseded?.superseded_stop_algo_id, 'a1');
  assert.equal(ledger.clearSupersededStop('P', 'ETHUSDT', 'SHORT', NOW + 3), true);
  const active = ledger.getPosition('P', 'ETHUSDT', 'SHORT');
  assert.equal(active?.stop_state, 'ACTIVE');
  assert.equal(active?.superseded_stop_algo_id, null);
  db.close();
});

test('risk_generation、flatten jobs、vol returns、batch/order 幂等读写', () => {
  const db = freshDb();
  const ledger = new WidePortfolioLedger(db);
  assert.equal(ledger.getRiskGeneration(), 0);
  assert.equal(ledger.bumpRiskGeneration(NOW), 1);
  assert.equal(ledger.bumpRiskGeneration(NOW + 1), 2);

  assert.equal(
    ledger.enqueueFlattenJobs(
      [
        { riskGeneration: 2, symbol: 'BTCUSDT', direction: 'LONG' },
        { riskGeneration: 2, symbol: 'ETHUSDT', direction: 'SHORT' },
        { riskGeneration: 2, symbol: 'BTCUSDT', direction: 'LONG' },
      ],
      NOW + 2,
    ),
    2,
  );
  const jobs = ledger.listPendingFlattenJobs(2);
  assert.equal(jobs.length, 2);
  assert.equal(ledger.markFlattenJobDone(jobs[0]!.id, NOW + 3), true);
  assert.equal(ledger.listPendingFlattenJobs(2).length, 1);

  ledger.recordVolBar(NOW + 10, 'P', 2000, 0.01, 1, NOW + 10);
  ledger.recordVolBar(NOW + 20, 'P', 2020, -0.005, 1, NOW + 20);
  ledger.recordVolBar(NOW + 30, 'P', 2010, 0.003, 1, NOW + 30);
  assert.deepEqual(
    ledger.getRecentVolReturns(2, 'P').map((row) => row.bar_close_ms),
    [NOW + 20, NOW + 30],
  );
  assert.ok(ledger.getRecentVolReturns(2, 'P').every((row) => row.vol_scale_known === 1));

  ledger.upsertRebalanceBatch({
    batchId: 'b1',
    portfolioId: 'P',
    riskGeneration: 2,
    barCloseMs: NOW,
    phase: 'PLAN',
    universeCount: 220,
    freshnessRatio: 0.98,
    createdAtMs: NOW,
    updatedAtMs: NOW,
  });
  ledger.upsertRebalanceBatch({
    batchId: 'b1',
    portfolioId: 'P',
    riskGeneration: 2,
    barCloseMs: NOW,
    phase: 'DONE',
    universeCount: 220,
    freshnessRatio: 0.98,
    plannedOrders: 12,
    executedOrders: 10,
    createdAtMs: NOW,
    updatedAtMs: NOW + 5000,
  });
  assert.equal(ledger.getRebalanceBatch('b1')?.phase, 'DONE');
  assert.equal(ledger.getRebalanceBatch('b1')?.executed_orders, 10);

  ledger.upsertExecutionOrder({
    clientOrderId: 'c1',
    batchId: 'b1',
    portfolioId: 'P',
    symbol: 'BTCUSDT',
    side: 'SELL',
    reduceOnly: true,
    orderType: 'GTX',
    targetQty: 0.01,
    status: 'NEW',
    createdAtMs: NOW,
    updatedAtMs: NOW,
  });
  ledger.upsertExecutionOrder({
    clientOrderId: 'c1',
    batchId: 'b1',
    portfolioId: 'P',
    symbol: 'BTCUSDT',
    side: 'SELL',
    reduceOnly: true,
    orderType: 'GTX',
    targetQty: 0.01,
    filledQty: 0.01,
    avgPrice: 100,
    status: 'FILLED',
    exchangeOrderId: 'x1',
    createdAtMs: NOW,
    updatedAtMs: NOW + 1000,
  });
  assert.equal(ledger.getExecutionOrder('c1')?.status, 'FILLED');
  assert.equal(ledger.listExecutionOrders('b1').length, 1);
  db.close();
});

test('vol 样本审计（v16）：vol_reason 与 sample_count 落库，缺省标 LEGACY', () => {
  const db = freshDb();
  const ledger = new WidePortfolioLedger(db);
  const step = 14_400_000;
  ledger.recordVolBar(NOW, 'P', 1000, 0.01, 1, NOW, { volReason: 'COLD_START', sampleCount: 1 });
  ledger.recordVolBar(NOW + step, 'P', 1010, 0.0099, 0.42, NOW + step, {
    volReason: 'NORMAL',
    sampleCount: 2,
  });
  // 不传审计字段时必须保留旧行为，而不是写成空串或 NaN
  ledger.recordVolBar(NOW + 2 * step, 'P', 1010, 0, 0.42, NOW + 2 * step);

  const rows = ledger.getRecentVolReturns(10, 'P');
  assert.equal(rows.length, 3);
  assert.equal(rows[0]!.vol_reason, 'COLD_START');
  assert.equal(rows[0]!.sample_count, 1);
  assert.equal(rows[1]!.vol_reason, 'NORMAL');
  assert.equal(rows[1]!.sample_count, 2);
  assert.equal(rows[2]!.vol_reason, 'LEGACY');
  assert.equal(rows[2]!.sample_count, 0);
  db.close();
});
