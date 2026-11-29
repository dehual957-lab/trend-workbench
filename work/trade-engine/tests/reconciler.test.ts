import assert from 'node:assert/strict';
import test from 'node:test';

import { ExecutionEngine } from '../src/execution/engine.ts';
import { Reconciler, baseOfClientOrderId } from '../src/execution/reconciler.ts';
import { getHealth, getIntent, insertIntent, ordersForIntent, updateIntent } from '../src/db/ledger.ts';
import { createEngineFixture } from './support/engine-fixture.ts';

async function setup(options: { symbol?: string } = {}) {
  const fx = await createEngineFixture(options);
  const engine = new ExecutionEngine({
    db: fx.db,
    broker: fx.broker,
    mode: 'PAPER',
    logger: (line) => fx.logs.push(line),
    alert: (level, title) => { fx.alerts.push({ level, title }); },
    sleep: async () => {},
  });
  const reconciler = new Reconciler({
    db: fx.db,
    broker: fx.broker,
    engine,
    logger: (line) => fx.logs.push(line),
    alert: (level, title) => { fx.alerts.push({ level, title }); },
  });
  return { fx, engine, reconciler };
}

/** 直接在 mock 交易所开一笔仓（模拟「进程被杀前已经成交」） */
async function openExchangePosition(fx: Awaited<ReturnType<typeof createEngineFixture>>, qty: number): Promise<void> {
  await fx.broker.createOrder({
    symbol: 'ETHUSDT',
    side: 'BUY',
    type: 'MARKET',
    quantity: qty,
    clientOrderId: `manual-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  });
}

test('baseOfClientOrderId 能从子单 id 还原意图 id', () => {
  assert.equal(baseOfClientOrderId('tw_ETHUSDT_1764403200_L_SL'), 'tw_ETHUSDT_1764403200_L');
  assert.equal(baseOfClientOrderId('tw_ETHUSDT_1764403200_L_T2'), 'tw_ETHUSDT_1764403200_L');
  assert.equal(baseOfClientOrderId('tw_ETHUSDT_1764403200_L'), 'tw_ETHUSDT_1764403200_L');
});

test('空账户启动对账：DIRTY → CLEAN', async () => {
  const { fx, reconciler } = await setup();
  try {
    const before = getHealth(fx.db);
    assert.equal(before.reconcileStatus, 'DIRTY');
    const report = await reconciler.runStartup();
    assert.equal(report.clean, true, JSON.stringify(report.issues));
    assert.equal(getHealth(fx.db).reconcileStatus, 'CLEAN');
  } finally {
    await fx.close();
  }
});

test('采纳「已成交但本地仍是 PENDING_SUBMIT」的入场单，并补挂止损（不重复下单）', async () => {
  const { fx, reconciler } = await setup();
  try {
    const clientOrderId = 'tw_ETHUSDT_1764403200_L';
    // 交易所侧已成交（进程在「下单成功 → 还没来得及写库」之间被杀）
    const placed = await fx.broker.createOrder({
      symbol: 'ETHUSDT',
      side: 'BUY',
      type: 'MARKET',
      quantity: 0.05,
      clientOrderId,
    });
    assert.equal(placed.status, 'FILLED');
    // 本地只有 Write-Ahead 的 PENDING_SUBMIT 意图
    const intentId = insertIntent(fx.db, {
      decisionId: fx.decisionId,
      mode: 'PAPER',
      clientOrderId,
      symbol: 'ETHUSDT',
      side: 'BUY',
      plannedEntry: 3472.21,
      plannedQty: 0.05,
      plannedStop: 3000,
      plannedTp1: 4000,
      plannedTp2: null,
      riskUsd: 3,
      state: 'PENDING_SUBMIT',
      nowMs: Date.now(),
    })!;

    const report = await reconciler.runStartup();
    assert.equal(report.adoptedEntries, 1, JSON.stringify(report.issues));
    assert.equal(report.issues.some((issue) => issue.kind === 'ADOPTED_ENTRY'), true);
    const intent = getIntent(fx.db, intentId)!;
    assert.equal(intent.state, 'EXIT_PROTECTED');
    assert.equal(intent.net_filled_qty, 0.05);

    const state = fx.mock.snapshot();
    assert.equal(state.counters.marketOrderRequests, 1, '采纳既有成交，绝不重复下入场单');
    assert.equal(state.counters.duplicateClientOrderId, 0);
    const stops = (await fx.broker.getOpenOrders('ETHUSDT')).filter((order) => order.type === 'STOP_MARKET');
    assert.equal(stops.length, 1, '补挂且只补挂一张止损');
    assert.equal(report.clean, true, JSON.stringify(report.issues));
  } finally {
    await fx.close();
  }
});

test('持仓无止损 → 补挂 STOP_MARKET 并记录裸奔时长', async () => {
  const { fx, reconciler } = await setup();
  try {
    const clientOrderId = 'tw_ETHUSDT_1764403200_L';
    await fx.broker.createOrder({ symbol: 'ETHUSDT', side: 'BUY', type: 'MARKET', quantity: 0.05, clientOrderId });
    const intentId = insertIntent(fx.db, {
      decisionId: fx.decisionId,
      mode: 'PAPER',
      clientOrderId,
      symbol: 'ETHUSDT',
      side: 'BUY',
      plannedEntry: 3472.21,
      plannedQty: 0.05,
      plannedStop: 3000,
      plannedTp1: 4000,
      plannedTp2: null,
      riskUsd: 3,
      state: 'PENDING_SUBMIT',
      nowMs: Date.now(),
    })!;

    const report = await reconciler.runStartup();
    assert.equal(
      report.issues.some((issue) => issue.kind === 'POSITION_WITHOUT_STOP'),
      true,
      JSON.stringify(report.issues),
    );
    assert.equal(report.reattachedStops, 1);
    assert.equal(report.nakedRecoveries.length, 1);
    assert.ok(report.nakedRecoveries[0]!.nakedMs >= 0);
    const stop = (await fx.broker.getOpenOrders('ETHUSDT')).filter((order) => order.type === 'STOP_MARKET');
    assert.equal(stop.length, 1);
    assert.equal(stop[0]!.reduceOnly, true);
    assert.equal(stop[0]!.workingType, 'MARK_PRICE');
    assert.equal(stop[0]!.origQty, 0.05);
    assert.equal(report.clean, true, JSON.stringify(report.issues));
    assert.match(fx.logs.join('\n'), /NAKED_POSITION_RECOVERED/);
    assert.equal(getIntent(fx.db, intentId)!.state, 'EXIT_PROTECTED');
  } finally {
    await fx.close();
  }
});

test('止损已击穿且无保护单 → 立刻市价平仓并告警', async () => {
  const { fx, reconciler } = await setup();
  try {
    const clientOrderId = 'tw_ETHUSDT_1764403200_L2';
    await fx.broker.createOrder({ symbol: 'ETHUSDT', side: 'BUY', type: 'MARKET', quantity: 0.05, clientOrderId });
    const intentId = insertIntent(fx.db, {
      decisionId: fx.decisionId,
      mode: 'PAPER',
      clientOrderId,
      symbol: 'ETHUSDT',
      side: 'BUY',
      plannedEntry: 3472.21,
      plannedQty: 0.05,
      plannedStop: 3473.01, // 高于标记价 → 已击穿
      plannedTp1: 4000,
      plannedTp2: null,
      riskUsd: 3,
      state: 'ENTRY_FILLED',
      nowMs: Date.now(),
    })!;
    const report = await reconciler.runStartup();
    assert.equal(report.issues.some((issue) => issue.kind === 'STOP_BREACHED_FLATTEN'), true, JSON.stringify(report.issues));
    assert.equal(report.flattened, 1);
    assert.equal(fx.mock.snapshot().positions.length, 0, '击穿后必须清零');
    assert.equal(getIntent(fx.db, intentId)!.state, 'CLOSED');
    assert.ok(fx.alerts.some((alert) => alert.level === 'CRITICAL'));
  } finally {
    await fx.close();
  }
});

test('孤儿挂单（本地无对应意图）被撤销', async () => {
  const { fx, reconciler } = await setup();
  try {
    await fx.broker.createOrder({
      symbol: 'ETHUSDT',
      side: 'SELL',
      type: 'STOP_MARKET',
      quantity: 0.05,
      clientOrderId: 'tw_ETHUSDT_1_L_SL',
      reduceOnly: false,
      stopPrice: 3000,
      workingType: 'MARK_PRICE',
    });
    assert.equal((await fx.broker.getOpenOrders('ETHUSDT')).length, 1);
    const report = await reconciler.runStartup();
    assert.equal(report.cancelledOrphans, 1);
    assert.equal((await fx.broker.getOpenOrders('ETHUSDT')).length, 0);
    assert.equal(report.clean, true);
  } finally {
    await fx.close();
  }
});

test('停机期间止损已成交 → 用交易所成交价补记平仓', async () => {
  const { fx, engine, reconciler } = await setup();
  try {
    const outcome = await engine.execute({
      decisionId: fx.decisionId,
      symbol: 'ETHUSDT',
      direction: 'LONG',
      markPrice: 3472.21,
      qty: 0.043,
      stopPrice: 3408.34,
      tp1: 3585.47,
      tp2: null,
      tpMode: 'TP1_FULL',
      filters: fx.filters.get('ETHUSDT')!,
      riskUsd: 3,
      barSec: 1_764_403_200,
    });
    assert.equal(outcome.status, 'PROTECTED');
    // 价格跌穿止损 → mock 撮合触发 STOP_MARKET
    fx.mock.setPrice('ETHUSDT', 3400);
    assert.equal(fx.mock.snapshot().positions.length, 0, '止损应已触发');

    const report = await reconciler.runStartup();
    assert.equal(report.issues.some((issue) => issue.kind === 'EXIT_DETECTED'), true, JSON.stringify(report.issues));
    const intent = getIntent(fx.db, outcome.intentId!)!;
    assert.equal(intent.state, 'CLOSED');
    assert.ok((intent.realized_pnl_usd ?? 0) < 0, '止损平仓应当是亏损');
    assert.equal(report.clean, true);
    assert.equal(ordersForIntent(fx.db, intent.id).filter((order) => order.role === 'STOP_LOSS')[0]!.status, 'FILLED');
  } finally {
    await fx.close();
  }
});

test('无法解释的持仓消失 → 保持 DIRTY（blocking），不擅自记账', async () => {
  const { fx, reconciler } = await setup();
  try {
    const intentId = insertIntent(fx.db, {
      decisionId: fx.decisionId,
      mode: 'PAPER',
      clientOrderId: 'tw_ETHUSDT_1764403200_L9',
      symbol: 'ETHUSDT',
      side: 'BUY',
      plannedEntry: 3472.21,
      plannedQty: 0.05,
      plannedStop: 3408.34,
      plannedTp1: 3585.47,
      plannedTp2: null,
      riskUsd: 3,
      state: 'ENTRY_FILLED',
      nowMs: Date.now(),
    })!;
    updateIntent(fx.db, intentId, { netFilledQty: 0.05, avgEntryPrice: 3472.21 }, Date.now());
    const report = await reconciler.runStartup();
    assert.equal(report.issues.some((issue) => issue.kind === 'POSITION_MISSING_UNEXPLAINED'), true);
    assert.equal(report.clean, false);
    assert.equal(getHealth(fx.db).reconcileStatus, 'DIRTY');
    assert.equal(getIntent(fx.db, intentId)!.state, 'ERROR_RECONCILE');
  } finally {
    await fx.close();
  }
});
