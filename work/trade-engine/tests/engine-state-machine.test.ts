import assert from 'node:assert/strict';
import test from 'node:test';

import { BrokerError } from '../src/brokers/types.ts';
import {
  CLIENT_ORDER_ID_MAX,
  ExecutionEngine,
  childClientOrderId,
  entryClientOrderId,
  type ExecuteRequest,
} from '../src/execution/engine.ts';
import { findIntentByClientOrderId, getIntent, ordersForIntent } from '../src/db/ledger.ts';
import { EXECUTE_REQUEST_BASE, createEngineFixture, hookBroker } from './support/engine-fixture.ts';

function request(overrides: Partial<ExecuteRequest> = {}): ExecuteRequest {
  return { ...EXECUTE_REQUEST_BASE, decisionId: 1, filters: FILTER_ETH, ...overrides };
}

const FILTER_ETH = {
  symbol: 'ETHUSDT',
  tickSize: 0.01,
  stepSize: 0.001,
  minQty: 0.001,
  minNotional: 20,
  quantityPrecision: 3,
  pricePrecision: 2,
  status: 'TRADING',
};

test('clientOrderId：tw_{SYM}_{barSec}_{L|S}，长度 ≤ 36', () => {
  const id = entryClientOrderId('ETHUSDT', 1_764_403_200, 'LONG');
  assert.equal(id, 'tw_ETHUSDT_1764403200_L');
  assert.ok(id.length <= CLIENT_ORDER_ID_MAX);
  assert.equal(childClientOrderId(id, 'STOP_LOSS'), 'tw_ETHUSDT_1764403200_L_SL');
  assert.ok(childClientOrderId(id, 'EMERGENCY_CLOSE').length <= CLIENT_ORDER_ID_MAX);
  assert.throws(() => entryClientOrderId('VERYLONGSYMBOLNAMEUSDT', 1_764_403_200, 'LONG'), /超长/);
});

test('正常路径：市价入场 → 服务器端止损/止盈 → EXIT_PROTECTED', async () => {
  const fx = await createEngineFixture();
  try {
    const engine = new ExecutionEngine({
      db: fx.db,
      broker: fx.broker,
      mode: 'PAPER',
      logger: (line) => fx.logs.push(line),
      alert: (level, title) => { fx.alerts.push({ level, title }); },
    });
    const outcome = await engine.execute(request({ decisionId: fx.decisionId, filters: fx.filters.get('ETHUSDT')! }));
    assert.equal(outcome.status, 'PROTECTED', outcome.detail);
    assert.equal(outcome.filledQty, 0.043);
    assert.ok(outcome.stopLossOrderId);
    assert.ok(outcome.nakedMs >= 0);

    const intent = getIntent(fx.db, outcome.intentId!)!;
    assert.equal(intent.state, 'EXIT_PROTECTED');
    assert.equal(intent.net_filled_qty, 0.043);

    const orders = ordersForIntent(fx.db, intent.id);
    const roles = orders.map((order) => order.role);
    assert.deepEqual(roles, ['ENTRY', 'STOP_LOSS', 'TP1']);
    const stop = orders.find((order) => order.role === 'STOP_LOSS')!;
    assert.equal(stop.reduce_only, 1);
    assert.equal(stop.working_type, 'MARK_PRICE');
    assert.equal(stop.qty, 0.043, '保护单数量必须等于实际成交数量');
    assert.equal(stop.stop_price, 3408.34);

    const exchangeOrders = await fx.broker.getOpenOrders('ETHUSDT');
    assert.equal(exchangeOrders.length, 2);
    assert.ok(exchangeOrders.every((order) => order.reduceOnly));
    assert.equal(fx.mock.snapshot().positions[0]?.positionAmt, 0.043);
  } finally {
    await fx.close();
  }
});

test('幂等：同一根 K 线重复执行 → DUPLICATE_SUPPRESSED，交易所只收到一笔入场单', async () => {
  const fx = await createEngineFixture();
  try {
    const engine = new ExecutionEngine({ db: fx.db, broker: fx.broker, mode: 'PAPER' });
    const first = await engine.execute(request({ decisionId: fx.decisionId, filters: fx.filters.get('ETHUSDT')! }));
    assert.equal(first.status, 'PROTECTED');
    const second = await engine.execute(request({ decisionId: fx.decisionId, filters: fx.filters.get('ETHUSDT')! }));
    assert.equal(second.status, 'DUPLICATE_SUPPRESSED');
    assert.equal(fx.mock.snapshot().counters.marketOrderRequests, 1, '重复执行不得再下市价单');
  } finally {
    await fx.close();
  }
});

test('Write-Ahead：下单前意图已落库；结果未知且查不到单 → CANCELED（不重试）', async () => {
  const fx = await createEngineFixture();
  try {
    let attempts = 0;
    const broker = hookBroker(fx.broker, {
      createOrder: async () => {
        attempts += 1;
        throw new BrokerError({ kind: 'TIMEOUT', message: 'socket hang up', isUnknownOutcome: true });
      },
    });
    const engine = new ExecutionEngine({ db: fx.db, broker, mode: 'PAPER', sleep: async () => {} });
    const outcome = await engine.execute(request({ decisionId: fx.decisionId, filters: fx.filters.get('ETHUSDT')! }));
    assert.equal(outcome.status, 'ENTRY_NOT_FILLED');
    assert.equal(attempts, 1, '超时后只能查单，不能重复下单');
    const intent = findIntentByClientOrderId(fx.db, outcome.clientOrderId)!;
    assert.equal(intent.state, 'CANCELED');
    assert.equal(fx.mock.snapshot().orders.length, 0, '交易所侧不应有任何订单');
  } finally {
    await fx.close();
  }
});

test('超时但交易所其实已成交 → 先查单采纳，绝不二次下单', async () => {
  const fx = await createEngineFixture();
  try {
    let attempts = 0;
    const broker = hookBroker(fx.broker, {
      createOrder: async (base, req) => {
        if (!req.reduceOnly && req.type === 'MARKET') attempts += 1;
        await base.createOrder(req); // 交易所真的收到了
        throw new BrokerError({ kind: 'TIMEOUT', message: 'response lost', isUnknownOutcome: true });
      },
    });
    const engine = new ExecutionEngine({ db: fx.db, broker, mode: 'PAPER', sleep: async () => {} });
    const outcome = await engine.execute(request({ decisionId: fx.decisionId, filters: fx.filters.get('ETHUSDT')! }));
    assert.equal(outcome.status, 'PROTECTED', outcome.detail);
    assert.equal(attempts, 1);
    const state = fx.mock.snapshot();
    assert.equal(state.counters.marketOrderRequests, 1, '只能有一笔市价入场单');
    assert.equal(state.counters.duplicateClientOrderId, 0);
    const orders = ordersForIntent(fx.db, outcome.intentId!);
    assert.ok(orders.find((order) => order.role === 'STOP_LOSS'));
  } finally {
    await fx.close();
  }
});

test('部分成交：保护单按实际成交数量挂出（不按计划数量）', async () => {
  const fx = await createEngineFixture();
  try {
    fx.mock.configure({ fillFraction: 0.4 });
    const engine = new ExecutionEngine({ db: fx.db, broker: fx.broker, mode: 'PAPER' });
    const outcome = await engine.execute(request({ decisionId: fx.decisionId, filters: fx.filters.get('ETHUSDT')! }));
    assert.equal(outcome.status, 'PROTECTED', outcome.detail);
    assert.equal(outcome.filledQty, round3(0.043 * 0.4));
    const orders = ordersForIntent(fx.db, outcome.intentId!);
    const stop = orders.find((order) => order.role === 'STOP_LOSS')!;
    assert.equal(stop.qty, outcome.filledQty);
    const state = fx.mock.snapshot();
    assert.equal(round3(Math.abs(state.positions[0]!.positionAmt)), outcome.filledQty);
  } finally {
    await fx.close();
  }
});

test('止损连续 3 次失败 → 立刻市价 reduceOnly 紧急平仓 + CRITICAL 告警', async () => {
  const fx = await createEngineFixture();
  try {
    let stopAttempts = 0;
    const broker = hookBroker(fx.broker, {
      createOrder: async (base, req) => {
        if (req.type === 'STOP_MARKET') {
          stopAttempts += 1;
          throw new BrokerError({ kind: 'EXCHANGE', message: 'Filter failure: PRICE_FILTER', code: -1013 });
        }
        return base.createOrder(req);
      },
    });
    const engine = new ExecutionEngine({
      db: fx.db,
      broker,
      mode: 'PAPER',
      sleep: async () => {},
      alert: (level, title) => { fx.alerts.push({ level, title }); },
    });
    const outcome = await engine.execute(request({ decisionId: fx.decisionId, filters: fx.filters.get('ETHUSDT')! }));
    assert.equal(outcome.status, 'EMERGENCY_CLOSED', outcome.detail);
    assert.equal(stopAttempts, 3, '止损重试 3 次');
    const state = fx.mock.snapshot();
    assert.equal(state.positions.length, 0, '紧急平仓后不得留裸奔仓位');
    const intent = getIntent(fx.db, outcome.intentId!)!;
    assert.equal(intent.state, 'CLOSED');
    assert.ok(intent.realized_pnl_usd !== null);
    assert.ok(fx.alerts.some((alert) => alert.level === 'CRITICAL'));
    const emergency = ordersForIntent(fx.db, intent.id).find((order) => order.role === 'EMERGENCY_CLOSE');
    assert.ok(emergency, '必须留下 EMERGENCY_CLOSE 订单映射');
    assert.equal(emergency!.reduce_only, 1);
  } finally {
    await fx.close();
  }
});

test('平仓后立刻撤销残余兄弟挂单', async () => {
  const fx = await createEngineFixture();
  try {
    const engine = new ExecutionEngine({ db: fx.db, broker: fx.broker, mode: 'PAPER' });
    const outcome = await engine.execute(request({ decisionId: fx.decisionId, filters: fx.filters.get('ETHUSDT')! }));
    assert.equal(outcome.status, 'PROTECTED');
    const filled = await fx.broker.getPositions('ETHUSDT');
    const qty = Math.abs(filled[0]!.positionAmt);
    const closed = await engine.closeIntent({
      intentId: outcome.intentId!,
      exitPrice: 3500,
      qty,
      reason: 'MANUAL',
      nowMs: 1_764_403_300_000,
    });
    assert.ok(closed);
    assert.equal(closed!.netPnlBps > 0, true);
    const open = await fx.broker.getOpenOrders('ETHUSDT');
    assert.equal(open.length, 0, '兄弟挂单必须全部撤销');
    assert.equal(getIntent(fx.db, outcome.intentId!)!.state, 'CLOSED');
  } finally {
    await fx.close();
  }
});

test('closeIntent 只结算一次（幂等），并回调 onClosed', async () => {
  const fx = await createEngineFixture();
  try {
    const events: number[] = [];
    const engine = new ExecutionEngine({
      db: fx.db,
      broker: fx.broker,
      mode: 'PAPER',
      onClosed: (event) => {
        events.push(event.pnlUsd);
      },
    });
    const outcome = await engine.execute(request({ decisionId: fx.decisionId, filters: fx.filters.get('ETHUSDT')! }));
    const first = await engine.closeIntent({ intentId: outcome.intentId!, exitPrice: 3480, qty: 0.043, reason: 'TP1', nowMs: 1 });
    const second = await engine.closeIntent({ intentId: outcome.intentId!, exitPrice: 3480, qty: 0.043, reason: 'TP1', nowMs: 2 });
    assert.ok(first);
    assert.equal(second, null, '已平仓的意图不能被二次结算');
    assert.equal(events.length, 1);
  } finally {
    await fx.close();
  }
});

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

