import assert from 'node:assert/strict';
import test from 'node:test';

import { BrokerError } from '../src/brokers/types.ts';
import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import { ExecutionEngine } from '../src/execution/engine.ts';
import { Reconciler } from '../src/execution/reconciler.ts';
import { getBrokerOrder, getIntent, updateHealth } from '../src/db/ledger.ts';
import type { FeatureResult, PlanSelection } from '../src/scanner/feature-builder.ts';
import { resolvePlanLifecycleForEntry } from '../src/scanner/plan-lifecycle.ts';
import { getPlan, insertPendingPlan, markPlanEntryPlaced, planAnchorKey } from '../src/scanner/plan-store.ts';
import { EXECUTE_REQUEST_BASE, createEngineFixture, hookBroker } from './support/engine-fixture.ts';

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

test('cancel-vs-fill：撤单遇 -2011 后查单显示 FILLED → 返回 false 且不标 CANCELED', async () => {
  const fx = await createEngineFixture();
  try {
    const broker = hookBroker(fx.broker, {
      cancelOrder: async () => {
        throw new BrokerError({ kind: 'EXCHANGE', code: -2011, message: 'Unknown order sent.' });
      },
    });
    const engine = new ExecutionEngine({ db: fx.db, broker, mode: 'PAPER', logger: () => {} });
    const limit = await engine.submitLimitEntry(request(fx), 3420);
    assert.equal(limit.status, 'ENTRY_PENDING');

    fx.mock.setPrice('ETHUSDT', 3420);
    const canceled = await engine.cancelEntry(limit.intentId!, 'ETHUSDT', limit.clientOrderId, 'TTL');
    assert.equal(canceled, false, '已成交订单绝不能返回已撤销');
    assert.equal(getIntent(fx.db, limit.intentId!)!.state, 'PENDING_SUBMIT', 'intent 必须保留等待对账采纳');
    const orderRow = getBrokerOrder(fx.db, limit.clientOrderId)!;
    assert.equal(orderRow.status, 'FILLED');
    assert.ok(orderRow.filled_qty > 0);
  } finally {
    await fx.close();
  }
});

test('partial-fill：限价单部分成交被 reconciler 采纳时，立刻撤销剩余挂单并按已成交量挂止损', async () => {
  const fx = await createEngineFixture();
  try {
    const engine = new ExecutionEngine({ db: fx.db, broker: fx.broker, mode: 'PAPER', logger: () => {} });
    const limit = await engine.submitLimitEntry(request(fx), 3420);
    assert.equal(limit.status, 'ENTRY_PENDING');

    fx.mock.configure({ fillFraction: 0.4 });
    fx.mock.setPrice('ETHUSDT', 3420);

    const reconciler = new Reconciler({ db: fx.db, broker: fx.broker, engine, logger: () => {} });
    const report = await reconciler.runCycle('periodic');
    assert.ok(report.issues.some((issue) => issue.kind === 'ADOPTED_ENTRY'), JSON.stringify(report.issues));

    const open = await fx.broker.getOpenOrders('ETHUSDT');
    assert.equal(open.filter((order) => order.type === 'LIMIT').length, 0, '剩余未成交限价挂单必须立刻撤销');
    const stops = open.filter((order) => order.type === 'STOP_MARKET');
    assert.equal(stops.length, 1);
    assert.equal(stops[0]!.origQty, 0.017, '止损量必须等于实际部分成交量 floor(0.043*0.4)=0.017');

    const intent = getIntent(fx.db, limit.intentId!)!;
    assert.equal(intent.state, 'EXIT_PROTECTED');
    assert.equal(intent.net_filled_qty, 0.017);
  } finally {
    await fx.close();
  }
});

test('stale-but-resting：feedStatus=HALT_NEW_ENTRIES 时 reconciler 自动撤销在途限价单', async () => {
  const fx = await createEngineFixture();
  try {
    const engine = new ExecutionEngine({ db: fx.db, broker: fx.broker, mode: 'PAPER', logger: () => {} });
    const limit = await engine.submitLimitEntry(request(fx), 3420);
    assert.equal(limit.status, 'ENTRY_PENDING');

    const plan = insertPendingPlan(fx.db, {
      symbol: 'ETHUSDT',
      timeframe: '1h',
      direction: 'long',
      kind: 'pullback',
      triggerRule: 'touch-then-close-above',
      zoneLow: 3410,
      zoneHigh: 3430,
      triggerPrice: 3420,
      invalidationPrice: 3380,
      tp1: 3560,
      tp2: null,
      anchorSource: 'confirmed-stroke',
      anchorPrice: 3420,
      anchorKey: planAnchorKey('ETHUSDT', '1h', 'long', 'pullback', 'confirmed-stroke', 3420),
      generatedBarMs: 1_764_403_200_000,
      expiresBarMs: 1_764_403_200_000 + 12 * 3_600_000,
      lastClose: 3440,
      nowMs: 1_764_403_200_000,
    });
    markPlanEntryPlaced(fx.db, plan.id, limit.clientOrderId, limit.intentId!, Date.now());
    updateHealth(fx.db, { feedStatus: 'HALT_NEW_ENTRIES' }, Date.now());

    const reconciler = new Reconciler({ db: fx.db, broker: fx.broker, engine, logger: () => {} });
    const report = await reconciler.runCycle('periodic');
    assert.ok(report.issues.some((issue) => issue.kind === 'ENTRY_CANCELLED_PAUSED'));
    assert.equal(getIntent(fx.db, limit.intentId!)!.state, 'CANCELED');
    const updatedPlan = getPlan(fx.db, plan.id)!;
    assert.equal(updatedPlan.state, 'MISSED');
    assert.equal(updatedPlan.reason, 'FEED_STALE');
    const open = await fx.broker.getOpenOrders('ETHUSDT');
    assert.equal(open.filter((order) => order.type === 'LIMIT').length, 0);
  } finally {
    await fx.close();
  }
});

test('limit-requires-confirmation：entryMode=limit 下未确认计划不得直接挂限价单，确认后才放行且撤单失败不置 EXPIRED', async () => {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db);
  const HOUR = 3_600_000;
  const T0 = 1_796_000_000_000;
  const kline = (timeMs: number, close: number, low = close, high = close, open = close) => ({
    time: Math.floor(timeMs / 1000),
    open,
    high,
    low,
    close,
    volume: 100,
    closed: true,
  });

  const pullbackSelection: PlanSelection = {
    plan: {
      direction: 'LONG',
      entryLow: 100,
      entryHigh: 102,
      triggerPrice: 101,
      triggerRule: 'touch-then-close-above',
      stopLoss: 98,
      tp1: 108,
      tp2: null,
      rrTp1: 2.333,
      setupType: 'pullback',
      status: 'forecast-waiting',
      priority: 'primary',
      ageBars: 0,
    },
    source: 'forecast',
    planId: 'pb-1',
    status: 'forecast-waiting',
    priority: 'primary',
    ageBars: 0,
    anchorSource: 'confirmed-stroke',
    anchorPrice: 101,
    anchorEstimated: false,
  };

  const baseFeature: FeatureResult = {
    ok: true,
    snapshot: {
      schemaVersion: 'v1',
      promptVersion: 'tw-ai-prompt-v1.2.1',
      symbol: 'ETHUSDT',
      timeframe: '1h',
      higherTimeframe: '4h',
      closedBarTimeMs: T0,
      marketMicrostructure: {
        bestBid: 103,
        bestAsk: 103,
        spreadBps: 0,
        fundingRate8h: 0.0001,
        atr14: 2,
        atrPct: 1.94,
        entryDeviationPct: 1.98,
      },
      workbenchSignals: {
        regime: 'trending',
        higherDirection: 'long',
        primaryDirection: 'long',
        structureBiasLongPct: 70,
        structureBiasShortPct: 30,
        toolDecision: { direction: 'long', state: 'structure', biasLabel: 'bull' },
        marketState: { adx: 30, volatilityPercentile: 50, direction: 'long' },
        higherContext: null,
        macd: { dif: 1, dea: 0.5, hist: 0.5, hist3: [0.3, 0.4, 0.5] },
        confluence: null,
        signals: [],
        chanContext: {
          latestStrokeDirection: 'up',
          strokeConfirmLagBars: 1,
          activeCenterHigh: null,
          activeCenterLow: null,
          priceVsCenter: 'NONE',
        },
        tradePlan: pullbackSelection.plan,
        plans: [pullbackSelection.plan],
        breakoutFlow: { activeBuyRatio: null, vwapAligned: null },
      },
      recentBars20: [],
      accountContext: {
        equityUsd: 200,
        hasOpenPosition: false,
        dailyRealizedPnlUsd: 0,
        consecutiveLosses: 0,
        recentDecisions5: [],
      },
    },
    plan: pullbackSelection,
    generationPlan: pullbackSelection,
    plans: [pullbackSelection],
    diagnostics: {
      barsUsed: 200,
      windowStartTime: Math.floor((T0 - 200 * HOUR) / 1000),
      windowEndTime: Math.floor(T0 / 1000),
      higherSource: 'DIRECT',
      higherBars: 50,
      planSource: 'forecast',
      planStatus: 'forecast-waiting',
      planPriority: 'primary',
      analysisMs: 1,
      totalMs: 1,
      atrSource: 'forecast',
      warnings: [],
    },
  };

  // 1) T0：仅生成未确认 forecast-waiting 计划，绝对不直接下限价单
  const first = await resolvePlanLifecycleForEntry({
    db,
    symbol: 'ETHUSDT',
    timeframe: '1h',
    intervalMs: HOUR,
    barOpenMs: T0,
    klines: [kline(T0, 103)],
    ttlBars: 12,
    entryMode: 'limit',
    feature: baseFeature,
    openPositionsCount: 0,
    cancelRestingEntry: async () => true,
    nowMs: T0,
  });
  assert.equal(first.status, 'SKIP');
  assert.equal(first.outcome, 'PLAN_GENERATED', '未确认计划只能生成等待，禁止直接挂限价单');

  // 2) T0 + 1h：K 线回踩入场区并收盘确认 → 才允许进入挂限价流程
  const second = await resolvePlanLifecycleForEntry({
    db,
    symbol: 'ETHUSDT',
    timeframe: '1h',
    intervalMs: HOUR,
    barOpenMs: T0 + HOUR,
    klines: [kline(T0, 103), kline(T0 + HOUR, 101.5, 100.5, 102, 103)],
    ttlBars: 12,
    entryMode: 'limit',
    feature: baseFeature,
    openPositionsCount: 0,
    cancelRestingEntry: async () => true,
    nowMs: T0 + HOUR,
  });
  assert.equal(second.status, 'PROCEED');
  if (second.status === 'PROCEED') {
    assert.equal(second.limitEntryPrice, 101);
    markPlanEntryPlaced(db, second.activePlan.id, 'tw_ETHUSDT_1_L', 77, T0 + HOUR);

    // 3) TTL 到期但撤单未确认（如返回 false）→ 保留计划等待对账采纳，禁止置 EXPIRED
    const third = await resolvePlanLifecycleForEntry({
      db,
      symbol: 'ETHUSDT',
      timeframe: '1h',
      intervalMs: HOUR,
      barOpenMs: T0 + 13 * HOUR,
      klines: [kline(T0 + 13 * HOUR, 101.5)],
      ttlBars: 12,
      entryMode: 'limit',
      feature: baseFeature,
      openPositionsCount: 0,
      cancelRestingEntry: async () => false,
      nowMs: T0 + 13 * HOUR,
    });
    assert.equal(third.status, 'SKIP');
    assert.equal(third.outcome, 'PLAN_PENDING_LIMIT');
    assert.equal(getPlan(db, second.activePlan.id)!.state, 'TRIGGERED', '撤单未确认不得标记为 EXPIRED');
  }
  db.close();
});