import assert from 'node:assert/strict';
import test from 'node:test';

import { BrokerError, type Kline } from '../src/brokers/types.ts';
import { listEngineEvents } from '../src/db/audit.ts';
import { getIntent, insertDecision, insertIntent, ordersForIntent, upsertBrokerOrder } from '../src/db/ledger.ts';
import { ExecutionEngine } from '../src/execution/engine.ts';
import { Reconciler } from '../src/execution/reconciler.ts';
import { ratchetTrailingStop } from '../src/execution/trailing-stop.ts';
import { EXECUTE_REQUEST_BASE, createEngineFixture, hookBroker } from './support/engine-fixture.ts';

const FOUR_H_SEC = 14_400;

function make4hBars(count: number, entryIdx: number, peakHigh: number): Kline[] {
  const startSec = Date.UTC(2025, 0, 1, 0, 0, 0) / 1000;
  const out: Kline[] = [];
  for (let i = 0; i < count; i += 1) {
    if (i === entryIdx + 1) {
      out.push({
        time: startSec + i * FOUR_H_SEC,
        open: 3470,
        high: peakHigh,
        low: 3465,
        close: peakHigh - 10,
        volume: 100,
        closed: true,
      });
    } else {
      out.push({
        time: startSec + i * FOUR_H_SEC,
        open: 3470,
        high: 3480,
        low: 3460,
        close: 3472,
        volume: 100,
        closed: true,
      });
    }
  }
  return out;
}

test('ratchetTrailingStop：先挂新紧止损(_SLR1)再撤旧松止损(_SL)，实现 0 ms 裸奔', async () => {
  const fx = await createEngineFixture();
  try {
    const callOrder: string[] = [];
    const broker = hookBroker(fx.broker, {
      createOrder: async (base, req) => {
        callOrder.push(`create:${req.type}:${req.clientOrderId}`);
        return base.createOrder(req);
      },
      cancelOrder: async (base, symbol, cid) => {
        callOrder.push(`cancel:${cid}`);
        return base.cancelOrder(symbol, cid);
      },
    });
    const engine = new ExecutionEngine({ db: fx.db, broker, mode: 'PAPER', sleep: async () => {} });
    const bars = make4hBars(30, 20, 3650);
    const filters = fx.filters.get('ETHUSDT')!;

    fx.mock.setPrice('ETHUSDT', 3620);
    const outcome = await engine.execute({
      ...EXECUTE_REQUEST_BASE,
      decisionId: fx.decisionId,
      stopPrice: 3408.34,
      tpMode: 'TRAILING_ONLY',
      filters,
    });
    assert.equal(outcome.status, 'PROTECTED');
    assert.deepEqual(outcome.tpOrders, [], 'TRAILING_ONLY 下不挂固定 TP 单');

    callOrder.length = 0;
    const intent = getIntent(fx.db, outcome.intentId!)!;
    const res = await ratchetTrailingStop({
      db: fx.db,
      broker,
      intent,
      candles4h: bars,
      entryTimeMs: bars[20]!.time * 1000,
      closedBarTimeMs: bars[25]!.time * 1000,
      trailAtr: 3.0,
      markPrice: 3620,
      positionQty: 0.043,
      filters,
      nowMs: 1_764_500_000_000,
      logger: (line) => fx.logs.push(line),
    });

    assert.equal(res.status, 'UPDATED');
    assert.ok(res.nextStop! > 3408.34);
    assert.equal(res.clientOrderId, `${intent.client_order_id}_SLR1`);
    assert.deepEqual(res.cancelledOldIds, [`${intent.client_order_id}_SL`]);
    assert.equal(
      callOrder[0],
      `create:STOP_MARKET:${intent.client_order_id}_SLR1`,
      '必须先挂新止损单',
    );
    assert.equal(callOrder[1], `cancel:${intent.client_order_id}_SL`, '确认新单成功后再撤旧单');

    const updatedIntent = getIntent(fx.db, intent.id)!;
    assert.equal(updatedIntent.planned_stop, res.nextStop);

    const openOrders = await fx.broker.getOpenOrders('ETHUSDT');
    assert.equal(openOrders.length, 1);
    assert.equal(openOrders[0]!.clientOrderId, `${intent.client_order_id}_SLR1`);
    assert.equal(openOrders[0]!.stopPrice, res.nextStop);

    const events = listEngineEvents(fx.db, { limit: 20 });
    assert.ok(events.some((e) => e.kind === 'TRAILING_STOP_UPDATED'));
  } finally {
    await fx.close();
  }
});

test('ratchetTrailingStop：新止损挂单失败时绝不撤销旧止损单，保持原保护有效', async () => {
  const fx = await createEngineFixture();
  try {
    const engine = new ExecutionEngine({ db: fx.db, broker: fx.broker, mode: 'PAPER', sleep: async () => {} });
    const bars = make4hBars(30, 20, 3650);
    const filters = fx.filters.get('ETHUSDT')!;
    fx.mock.setPrice('ETHUSDT', 3620);

    const outcome = await engine.execute({
      ...EXECUTE_REQUEST_BASE,
      decisionId: fx.decisionId,
      stopPrice: 3408.34,
      tpMode: 'TRAILING_ONLY',
      filters,
    });
    assert.equal(outcome.status, 'PROTECTED');

    let cancelCalled = false;
    const failingBroker = hookBroker(fx.broker, {
      createOrder: async () => {
        throw new BrokerError({ kind: 'EXCHANGE', code: -2021, message: 'rejected by test' });
      },
      cancelOrder: async (base, sym, cid) => {
        cancelCalled = true;
        return base.cancelOrder(sym, cid);
      },
    });

    const intent = getIntent(fx.db, outcome.intentId!)!;
    const res = await ratchetTrailingStop({
      db: fx.db,
      broker: failingBroker,
      intent,
      candles4h: bars,
      entryTimeMs: bars[20]!.time * 1000,
      closedBarTimeMs: bars[25]!.time * 1000,
      trailAtr: 3.0,
      markPrice: 3620,
      positionQty: 0.043,
      filters,
      alert: (level, title) => {
        fx.alerts.push({ level, title });
      },
    });

    assert.equal(res.status, 'FAILED');
    assert.equal(cancelCalled, false, '新单失败时绝不能撤旧止损单');
    assert.equal(getIntent(fx.db, intent.id)!.planned_stop, 3408.34);
    assert.ok(fx.alerts.some((a) => a.level === 'WARN'));

    const openOrders = await fx.broker.getOpenOrders('ETHUSDT');
    assert.equal(openOrders.length, 1);
    assert.equal(openOrders[0]!.clientOrderId, `${intent.client_order_id}_SL`);
  } finally {
    await fx.close();
  }
});

test('ratchetTrailingStop：新止损已穿越 markPrice 时返回 BREACHED_FLATTEN 并记录审计事件', async () => {
  const fx = await createEngineFixture();
  try {
    const engine = new ExecutionEngine({ db: fx.db, broker: fx.broker, mode: 'PAPER', sleep: async () => {} });
    const bars = make4hBars(30, 20, 3650);
    const filters = fx.filters.get('ETHUSDT')!;
    const outcome = await engine.execute({
      ...EXECUTE_REQUEST_BASE,
      decisionId: fx.decisionId,
      stopPrice: 3408.34,
      tpMode: 'TRAILING_ONLY',
      filters,
    });
    assert.equal(outcome.status, 'PROTECTED');

    const intent = getIntent(fx.db, outcome.intentId!)!;
    // Chandelier stop 约 3524，把 markPrice 设为 3500（新止损已穿越 markPrice 且未击穿初始止损 3408.34）
    const res = await ratchetTrailingStop({
      db: fx.db,
      broker: fx.broker,
      intent,
      candles4h: bars,
      entryTimeMs: bars[20]!.time * 1000,
      closedBarTimeMs: bars[25]!.time * 1000,
      trailAtr: 3.0,
      markPrice: 3500,
      positionQty: 0.043,
      filters,
    });
    assert.equal(res.status, 'BREACHED_FLATTEN');
    assert.equal(res.reason, 'CROSSED_MARK_PRICE');
    assert.ok(res.nextStop! > 3500);
    assert.equal(getIntent(fx.db, intent.id)!.planned_stop, 3408.34);
    const openOrders = await fx.broker.getOpenOrders('ETHUSDT');
    assert.equal(openOrders.length, 1);
    assert.equal(openOrders[0]!.clientOrderId, `${intent.client_order_id}_SL`);
    const events = listEngineEvents(fx.db, { limit: 20 });
    assert.ok(events.some((e) => e.kind === 'TRAILING_STOP_BREACHED'));
  } finally {
    await fx.close();
  }
});

test('TRAILING_ONLY 模式与 reconciler 去重：不挂 TP1/TP2，多止损单时保留最紧止损', async () => {
  const fx = await createEngineFixture();
  try {
    const decisionId = insertDecision(fx.db, {
      symbol: 'ETHUSDT',
      timeframe: '4h',
      closedBarTimeMs: 1_764_417_600_000,
      modelId: 'strategy:donchian_trend_4h',
      promptVersion: 'tw-ai-prompt-v1.2.1',
      latencyMs: 0,
      planDirection: 'LONG',
      planEntryMid: 3472.21,
      planStopLoss: 3408.34,
      planTp1: 3660,
      planTp2: null,
      inputSnapshotJson: '{}',
      aiAction: 'LONG',
      aiConfidence: 1,
      aiSizeMultiplier: 1,
      aiTpMode: 'TRAILING_ONLY',
      aiRiskFlagsJson: '[]',
      aiReasoning: 'donchian_trend_4h',
      finalGateStatus: 'EXECUTED',
      createdAtMs: 1_764_417_600_000,
    }).id;

    const engine = new ExecutionEngine({ db: fx.db, broker: fx.broker, mode: 'PAPER', sleep: async () => {} });
    const reconciler = new Reconciler({ db: fx.db, broker: fx.broker, engine });
    const cid = 'tw_ETHUSDT_1764417600_L';

    // 模拟崩溃恢复：交易所已有仓位，无保护单 → reprotect 必须识别 TRAILING_ONLY，只挂止损不挂 TP
    await fx.broker.createOrder({
      symbol: 'ETHUSDT',
      side: 'BUY',
      type: 'MARKET',
      quantity: 0.05,
      clientOrderId: cid,
    });
    const intentId = insertIntent(fx.db, {
      decisionId,
      mode: 'PAPER',
      clientOrderId: cid,
      symbol: 'ETHUSDT',
      side: 'BUY',
      plannedEntry: 3472.21,
      plannedQty: 0.05,
      plannedStop: 3408.34,
      plannedTp1: 3660,
      plannedTp2: null,
      riskUsd: 3,
      state: 'ENTRY_FILLED',
      nowMs: Date.now(),
    })!;

    const report1 = await reconciler.runStartup();
    assert.equal(report1.clean, true, JSON.stringify(report1.issues));
    const ordersAfterReprotect = await fx.broker.getOpenOrders('ETHUSDT');
    assert.equal(ordersAfterReprotect.length, 1);
    assert.equal(ordersAfterReprotect[0]!.type, 'STOP_MARKET');
    assert.equal(ordersForIntent(fx.db, intentId).some((o) => o.role === 'TP1' || o.role === 'TP2'), false);

    // 模拟移动止损挂完更紧的新单 _SLR1 后崩溃、尚未撤掉较松的 _SL
    const slr1 = await fx.broker.createOrder({
      symbol: 'ETHUSDT',
      side: 'SELL',
      type: 'STOP_MARKET',
      quantity: 0.05,
      clientOrderId: `${cid}_SLR1`,
      reduceOnly: true,
      stopPrice: 3440.0,
      workingType: 'MARK_PRICE',
    });
    upsertBrokerOrder(fx.db, {
      intentId,
      role: 'STOP_LOSS',
      clientOrderId: `${cid}_SLR1`,
      exchangeOrderId: slr1.exchangeOrderId,
      orderType: 'STOP_MARKET',
      side: 'SELL',
      reduceOnly: true,
      workingType: 'MARK_PRICE',
      stopPrice: 3440.0,
      qty: 0.05,
      status: slr1.status,
      nowMs: Date.now(),
    });

    const report2 = await reconciler.runCycle('periodic');
    assert.equal(report2.clean, true, JSON.stringify(report2.issues));
    assert.ok(report2.issues.some((i) => i.kind === 'DUPLICATE_STOP'));
    const remainingStops = await fx.broker.getOpenOrders('ETHUSDT');
    assert.equal(remainingStops.length, 1, '重复止损单去重后应只剩 1 张');
    assert.equal(remainingStops[0]!.clientOrderId, `${cid}_SLR1`, '应优先保留更紧的止损单');
    assert.equal(remainingStops[0]!.stopPrice, 3440.0);
    assert.equal(getIntent(fx.db, intentId)!.planned_stop, 3440.0);
  } finally {
    await fx.close();
  }
});

test('reconciler 去重（SHORT）：多张止损单时保留更低（更紧）的那张并更新 planned_stop', async () => {
  const fx = await createEngineFixture();
  try {
    const decisionId = insertDecision(fx.db, {
      symbol: 'ETHUSDT',
      timeframe: '4h',
      closedBarTimeMs: 1_764_432_000_000,
      modelId: 'strategy:donchian_trend_4h',
      promptVersion: 'tw-ai-prompt-v1.2.1',
      latencyMs: 0,
      planDirection: 'SHORT',
      planEntryMid: 3472.21,
      planStopLoss: 3550.0,
      planTp1: 3250.0,
      planTp2: null,
      inputSnapshotJson: '{}',
      aiAction: 'SHORT',
      aiConfidence: 1,
      aiSizeMultiplier: 1,
      aiTpMode: 'TRAILING_ONLY',
      aiRiskFlagsJson: '[]',
      aiReasoning: 'donchian_trend_4h',
      finalGateStatus: 'EXECUTED',
      createdAtMs: 1_764_432_000_000,
    }).id;
    const engine = new ExecutionEngine({ db: fx.db, broker: fx.broker, mode: 'PAPER', sleep: async () => {} });
    const reconciler = new Reconciler({ db: fx.db, broker: fx.broker, engine });
    const cid = 'tw_ETHUSDT_1764432000_S';

    await fx.broker.createOrder({
      symbol: 'ETHUSDT',
      side: 'SELL',
      type: 'MARKET',
      quantity: 0.05,
      clientOrderId: cid,
    });
    const intentId = insertIntent(fx.db, {
      decisionId,
      mode: 'PAPER',
      clientOrderId: cid,
      symbol: 'ETHUSDT',
      side: 'SELL',
      plannedEntry: 3472.21,
      plannedQty: 0.05,
      plannedStop: 3550.0,
      plannedTp1: 3250.0,
      plannedTp2: null,
      riskUsd: 3,
      state: 'EXIT_PROTECTED',
      nowMs: Date.now(),
    })!;
    // 同时在交易所存在旧松止损 3550 与新紧止损 3500
    await fx.broker.createOrder({
      symbol: 'ETHUSDT',
      side: 'BUY',
      type: 'STOP_MARKET',
      quantity: 0.05,
      clientOrderId: `${cid}_SL`,
      reduceOnly: true,
      stopPrice: 3550.0,
      workingType: 'MARK_PRICE',
    });
    await fx.broker.createOrder({
      symbol: 'ETHUSDT',
      side: 'BUY',
      type: 'STOP_MARKET',
      quantity: 0.05,
      clientOrderId: `${cid}_SLR1`,
      reduceOnly: true,
      stopPrice: 3500.0,
      workingType: 'MARK_PRICE',
    });

    const report = await reconciler.runCycle('periodic');
    assert.equal(report.clean, true, JSON.stringify(report.issues));
    const remainingStops = await fx.broker.getOpenOrders('ETHUSDT');
    assert.equal(remainingStops.length, 1);
    assert.equal(remainingStops[0]!.clientOrderId, `${cid}_SLR1`);
    assert.equal(remainingStops[0]!.stopPrice, 3500.0);
    assert.equal(getIntent(fx.db, intentId)!.planned_stop, 3500.0);
  } finally {
    await fx.close();
  }
});
