import assert from 'node:assert/strict';
import test from 'node:test';

import { ExecutionEngine } from '../src/execution/engine.ts';
import { Reconciler } from '../src/execution/reconciler.ts';
import { getIntent, updateHealth } from '../src/db/ledger.ts';
import { EXECUTE_REQUEST_BASE, createEngineFixture } from './support/engine-fixture.ts';

function request(fx: Awaited<ReturnType<typeof createEngineFixture>>) {
  return { ...EXECUTE_REQUEST_BASE, decisionId: fx.decisionId, filters: fx.filters.get('ETHUSDT')! };
}

test('限价入场：挂单等待不弄脏对账，触及后成交并自动补保护单', async () => {
  const fx = await createEngineFixture();
  try {
    const engine = new ExecutionEngine({
      db: fx.db,
      broker: fx.broker,
      mode: 'PAPER',
      logger: (line) => fx.logs.push(line),
      alert: (level, title) => {
        fx.alerts.push({ level, title });
      },
    });
    const limit = await engine.submitLimitEntry(request(fx), 3420);
    assert.equal(limit.status, 'ENTRY_PENDING', limit.detail);
    assert.ok(limit.intentId);
    const open = await fx.broker.getOpenOrders('ETHUSDT');
    assert.ok(open.some((order) => order.type === 'LIMIT' && order.price === 3420));

    const reconciler = new Reconciler({ db: fx.db, broker: fx.broker, engine, logger: (line) => fx.logs.push(line) });
    const waiting = await reconciler.runCycle('periodic');
    assert.equal(waiting.clean, true, JSON.stringify(waiting.issues));
    assert.ok(waiting.issues.some((issue) => issue.kind === 'ENTRY_PENDING_LIMIT'));

    fx.mock.setPrice('ETHUSDT', 3420);
    const filled = await reconciler.runCycle('periodic');
    assert.ok(filled.issues.some((issue) => issue.kind === 'ADOPTED_ENTRY'), JSON.stringify(filled.issues));
    const intent = getIntent(fx.db, limit.intentId!)!;
    assert.equal(intent.state, 'EXIT_PROTECTED');
    const orders = await fx.broker.getOpenOrders('ETHUSDT');
    assert.ok(orders.some((order) => order.type === 'STOP_MARKET'), '成交后必须补挂止损');
  } finally {
    await fx.close();
  }
});

test('暂停后撤销未成交的限价入场单', async () => {
  const fx = await createEngineFixture();
  try {
    const engine = new ExecutionEngine({ db: fx.db, broker: fx.broker, mode: 'PAPER', logger: () => {} });
    const limit = await engine.submitLimitEntry(request(fx), 3420);
    assert.equal(limit.status, 'ENTRY_PENDING');
    updateHealth(fx.db, { manualPause: true, pauseReason: 'TEST_PAUSE', pausedAtMs: Date.now(), lastError: 'MANUAL_PAUSE' }, Date.now());

    const reconciler = new Reconciler({ db: fx.db, broker: fx.broker, engine, logger: () => {} });
    const report = await reconciler.runCycle('periodic');
    assert.ok(report.issues.some((issue) => issue.kind === 'ENTRY_CANCELLED_PAUSED'), JSON.stringify(report.issues));
    assert.equal(getIntent(fx.db, limit.intentId!)!.state, 'CANCELED');
    const open = await fx.broker.getOpenOrders('ETHUSDT');
    assert.ok(!open.some((order) => order.type === 'LIMIT'), '暂停后不应残留限价单');
  } finally {
    await fx.close();
  }
});

test('提交前闸门拦截时限价单不会挂出', async () => {
  const fx = await createEngineFixture();
  try {
    const engine = new ExecutionEngine({
      db: fx.db,
      broker: fx.broker,
      mode: 'PAPER',
      logger: () => {},
      guardBeforeSubmit: () => ({ ok: false, reason: 'MANUAL_PAUSED' }),
    });
    const limit = await engine.submitLimitEntry(request(fx), 3420);
    assert.equal(limit.status, 'PAUSED_BEFORE_SUBMIT');
    assert.equal((await fx.broker.getOpenOrders('ETHUSDT')).length, 0);
  } finally {
    await fx.close();
  }
});