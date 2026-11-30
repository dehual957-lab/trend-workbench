/**
 * 终审补丁：对账安全边界的单元测试。
 *
 *   - 交易所有仓、本地无意图 → UNTRACKED_POSITION（blocking）
 *   - 补挂止损失败且裸奔超阈值 → 立刻 flattenPosition
 *   - 止损数量小于持仓 → blocking（部分保护）
 *   - SPLIT_50_50 两条腿都成交 → 合并总量与加权均价后一次结算
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { BrokerAdapter, ExchangeSymbolFilters, OrderSnapshot, PositionSnapshot } from '../src/brokers/types.ts';
import { openDatabase, type Db } from '../src/db/client.ts';
import {
  getBrokerOrder,
  insertBrokerOrder,
  insertDecision,
  insertIntent,
} from '../src/db/ledger.ts';
import { migrate } from '../src/db/migrations.ts';
import type { ExecutionEngine } from '../src/execution/engine.ts';
import { Reconciler } from '../src/execution/reconciler.ts';

const NOW = 1_764_400_000_000;
const SYMBOL = 'ETHUSDT';
const BASE_CID = 'tw_ETHUSDT_1764403200_L';

const FILTERS: ExchangeSymbolFilters = {
  symbol: SYMBOL,
  tickSize: 0.01,
  stepSize: 0.001,
  minQty: 0.001,
  minNotional: 20,
  quantityPrecision: 3,
  pricePrecision: 2,
  status: 'TRADING',
};

function position(overrides: Partial<PositionSnapshot> = {}): PositionSnapshot {
  return {
    symbol: SYMBOL,
    positionAmt: 1,
    entryPrice: 100,
    markPrice: 100,
    unrealizedPnl: 0,
    leverage: 1,
    marginType: 'isolated',
    positionSide: 'BOTH',
    updateTimeMs: NOW,
    ...overrides,
  };
}

function order(overrides: Partial<OrderSnapshot> = {}): OrderSnapshot {
  return {
    symbol: SYMBOL,
    clientOrderId: `${BASE_CID}_SL`,
    exchangeOrderId: '99',
    side: 'SELL',
    type: 'STOP_MARKET',
    status: 'NEW',
    origQty: 1,
    executedQty: 0,
    avgPrice: 0,
    price: 0,
    stopPrice: 90,
    reduceOnly: true,
    workingType: 'MARK_PRICE',
    updateTimeMs: NOW,
    ...overrides,
  };
}

function fakeBroker(input: {
  positions?: PositionSnapshot[];
  orders?: OrderSnapshot[];
  queries?: Record<string, OrderSnapshot | null>;
  filtersError?: Error | null;
}): BrokerAdapter {
  return {
    name: 'fake',
    mode: 'PAPER',
    async getPositions() {
      return input.positions ?? [];
    },
    async getOpenOrders() {
      return input.orders ?? [];
    },
    async getSymbolFilters() {
      if (input.filtersError) throw input.filtersError;
      return new Map([[SYMBOL, FILTERS]]);
    },
    async queryOrder(_symbol: string, clientOrderId: string) {
      return input.queries?.[clientOrderId] ?? null;
    },
    async cancelOrder() {},
    async cancelAllOpenOrders() {},
  } as unknown as BrokerAdapter;
}

interface EngineCalls {
  closeIntent: Array<Record<string, unknown>>;
  flattenPosition: Array<Record<string, unknown>>;
  reprotect: Array<Record<string, unknown>>;
  repairStop: Array<Record<string, unknown>>;
}

function stubEngine(overrides: { reprotectFails?: boolean; repairFails?: boolean } = {}): {
  engine: ExecutionEngine;
  calls: EngineCalls;
} {
  const calls: EngineCalls = { closeIntent: [], flattenPosition: [], reprotect: [], repairStop: [] };
  const engine = {
    async closeIntent(input: Record<string, unknown>) {
      calls.closeIntent.push(input);
      return null;
    },
    async flattenPosition(input: Record<string, unknown>) {
      calls.flattenPosition.push(input);
      return true;
    },
    async reprotect(input: Record<string, unknown>) {
      calls.reprotect.push(input);
      if (overrides.reprotectFails === false) return { stopLossOrderId: 'sl-1', tpOrders: [], errors: [] };
      return { stopLossOrderId: null, tpOrders: [], errors: ['broker down'] };
    },
    async repairStop(input: Record<string, unknown>) {
      calls.repairStop.push(input);
      if (overrides.repairFails) return { ok: false, stopLossOrderId: null, errors: ['broker down'] };
      return { ok: true, stopLossOrderId: 'slr-1', errors: [] };
    },
  };
  return { engine: engine as unknown as ExecutionEngine, calls };
}

function setup(options: { state?: 'EXIT_PROTECTED' | 'ENTRY_FILLED'; filledQty?: number; ageMs?: number } = {}): {
  db: Db;
  intentId: number;
} {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-recon-'));
  const db = openDatabase({ filePath: path.join(workDir, 'recon.sqlite') });
  migrate(db);
  const decisionId = insertDecision(db, {
    symbol: SYMBOL,
    timeframe: '1h',
    closedBarTimeMs: NOW - 3_600_000,
    modelId: 'mock',
    promptVersion: 'tw-ai-prompt-v1.0.1',
    latencyMs: 1,
    planDirection: 'LONG',
    planEntryMid: 100,
    planStopLoss: 90,
    planTp1: 120,
    planTp2: 130,
    inputSnapshotJson: '{}',
    aiAction: 'LONG',
    aiConfidence: 0.8,
    finalGateStatus: 'EXECUTED',
    createdAtMs: NOW - 3_600_000,
  }).id;
  const intentId = insertIntent(db, {
    decisionId,
    mode: 'PAPER',
    clientOrderId: BASE_CID,
    symbol: SYMBOL,
    side: 'BUY',
    plannedEntry: 100,
    plannedQty: options.filledQty ?? 1,
    plannedStop: 90,
    plannedTp1: 120,
    plannedTp2: 130,
    riskUsd: 5,
    state: options.state ?? 'EXIT_PROTECTED',
    nowMs: NOW,
  })!;
  db.run('UPDATE trade_intents SET avg_entry_price = 100, net_filled_qty = ?, updated_at_ms = ? WHERE id = ?', [
    options.filledQty ?? 1,
    NOW - (options.ageMs ?? 0),
    intentId,
  ]);
  insertBrokerOrder(db, {
    intentId,
    role: 'ENTRY',
    clientOrderId: BASE_CID,
    exchangeOrderId: '10',
    orderType: 'MARKET',
    side: 'BUY',
    reduceOnly: false,
    qty: options.filledQty ?? 1,
    status: 'FILLED',
    nowMs: NOW - (options.ageMs ?? 0),
  });
  return { db, intentId };
}

test('交易所有仓但本地无意图 → UNTRACKED_POSITION（blocking）', async () => {
  const { db } = setup();
  db.run('DELETE FROM broker_orders');
  db.run('DELETE FROM trade_intents');
  const { engine } = stubEngine();
  const alerts: string[] = [];
  const reconciler = new Reconciler({
    db,
    broker: fakeBroker({ positions: [position({ positionAmt: 2 })] }),
    engine,
    clock: () => NOW,
    alert: (_level, title) => {
      alerts.push(title);
    },
  });
  const report = await reconciler.runCycle('periodic');
  const issue = report.issues.find((item) => item.kind === 'UNTRACKED_POSITION');
  assert.ok(issue, '必须记录 UNTRACKED_POSITION');
  assert.equal(issue!.blocking, true);
  assert.equal(report.clean, false);
  assert.ok(alerts.some((title) => title.includes('无本地意图')));
  db.close();
});

test('补挂失败且裸奔超阈值 → 立即市价平仓', async () => {
  const { db, intentId } = setup({ ageMs: 60_000 });
  const { engine, calls } = stubEngine({ reprotectFails: true });
  const alerts: Array<{ level: string; title: string }> = [];
  const reconciler = new Reconciler({
    db,
    broker: fakeBroker({ positions: [position({ positionAmt: 1 })], orders: [] }),
    engine,
    clock: () => NOW,
    alert: (level, title) => {
      alerts.push({ level, title });
    },
    nakedPositionMaxMs: 5_000,
  });
  const report = await reconciler.runCycle('periodic');
  assert.equal(calls.flattenPosition.length, 1, '必须紧急平仓');
  assert.equal(calls.flattenPosition[0]!.intentId, intentId);
  assert.equal(calls.flattenPosition[0]!.reason, 'EMERGENCY_CLOSE');
  const issue = report.issues.find((item) => item.kind === 'REPROTECT_FAILED');
  assert.ok(issue!.resolution.includes('市价'));
  assert.ok(alerts.some((item) => item.level === 'CRITICAL'));
  db.close();
});

test('止损数量小于持仓 → 自动补挂足量止损并恢复 CLEAN', async () => {
  const { db } = setup({ filledQty: 5 });
  const { engine, calls } = stubEngine();
  const alerts: Array<{ level: string; title: string }> = [];
  const reconciler = new Reconciler({
    db,
    broker: fakeBroker({
      positions: [position({ positionAmt: 5, markPrice: 100 })],
      orders: [order({ origQty: 2 })],
    }),
    engine,
    clock: () => NOW,
    alert: (level, title) => {
      alerts.push({ level, title });
    },
  });
  const report = await reconciler.runCycle('periodic');
  assert.equal(calls.repairStop.length, 1, '必须调用 repairStop');
  assert.equal(calls.repairStop[0]!.qty, 5, '按实际持仓量全量修复');
  const issue = report.issues.find((item) => item.kind === 'POSITION_WITHOUT_STOP');
  assert.ok(issue, '必须记录部分保护');
  assert.equal(issue!.blocking, false);
  assert.match(issue!.resolution, /已挂 slr-1/);
  assert.ok(alerts.some((item) => item.level === 'WARN'));
  db.close();
});

test('止损数量小于持仓且修复失败 → blocking 并 CRITICAL 告警', async () => {
  const { db } = setup({ filledQty: 5 });
  const { engine } = stubEngine({ repairFails: true });
  const alerts: Array<{ level: string; title: string }> = [];
  const reconciler = new Reconciler({
    db,
    broker: fakeBroker({
      positions: [position({ positionAmt: 5, markPrice: 100 })],
      orders: [order({ origQty: 2 })],
    }),
    engine,
    clock: () => NOW,
    alert: (level, title) => {
      alerts.push({ level, title });
    },
  });
  const report = await reconciler.runCycle('periodic');
  const issue = report.issues.find((item) => item.kind === 'POSITION_WITHOUT_STOP');
  assert.ok(issue);
  assert.equal(issue!.blocking, true);
  assert.ok(alerts.some((item) => item.level === 'CRITICAL'));
  db.close();
});

test('SPLIT_50_50 两腿都成交 → 合并总量与加权均价后一次结算', async () => {
  const { db, intentId } = setup({ filledQty: 1 });
  const tp1Cid = `${BASE_CID}_T1`;
  const tp2Cid = `${BASE_CID}_T2`;
  insertBrokerOrder(db, {
    intentId,
    role: 'TP1',
    clientOrderId: tp1Cid,
    exchangeOrderId: '11',
    orderType: 'TAKE_PROFIT_MARKET',
    side: 'SELL',
    reduceOnly: true,
    qty: 0.4,
    status: 'NEW',
    nowMs: NOW,
  });
  insertBrokerOrder(db, {
    intentId,
    role: 'TP2',
    clientOrderId: tp2Cid,
    exchangeOrderId: '12',
    orderType: 'TAKE_PROFIT_MARKET',
    side: 'SELL',
    reduceOnly: true,
    qty: 0.6,
    status: 'NEW',
    nowMs: NOW,
  });
  const { engine, calls } = stubEngine();
  const reconciler = new Reconciler({
    db,
    broker: fakeBroker({
      positions: [],
      orders: [],
      queries: {
        [tp1Cid]: order({ clientOrderId: tp1Cid, exchangeOrderId: '21', type: 'TAKE_PROFIT_MARKET', status: 'FILLED', executedQty: 0.4, avgPrice: 120, stopPrice: 120 }),
        [tp2Cid]: order({ clientOrderId: tp2Cid, exchangeOrderId: '22', type: 'TAKE_PROFIT_MARKET', status: 'FILLED', executedQty: 0.6, avgPrice: 130, stopPrice: 130 }),
      },
    }),
    engine,
    clock: () => NOW,
  });
  const report = await reconciler.runCycle('periodic');
  assert.equal(calls.closeIntent.length, 1, '两条腿只能结算一次');
  const settled = calls.closeIntent[0]!;
  assert.equal(settled.qty, 1, '总量 = 0.4 + 0.6');
  assert.equal(settled.exitPrice, 126, '加权均价 = (0.4×120 + 0.6×130) / 1');
  assert.equal(settled.reason, 'TP2', '主导腿决定 reason');
  assert.equal(getBrokerOrder(db, tp1Cid)!.exchange_order_id, '21');
  assert.equal(getBrokerOrder(db, tp2Cid)!.filled_qty, 0.6);
  assert.ok(report.issues.some((item) => item.kind === 'EXIT_DETECTED'));
  db.close();
});

test('exchangeInfo-failure-flatten：getSymbolFilters 失败且无缓存时裸奔超阈值必须强制平仓；有缓存则正常补挂止损', async () => {
  // 1) 无缓存 + 裸奔超阈值 → 紧急平仓 + CRITICAL 告警
  {
    const { db, intentId } = setup({ state: 'ENTRY_FILLED', ageMs: 60_000 });
    const { engine, calls } = stubEngine({ reprotectFails: false });
    const alerts: Array<{ level: string; title: string }> = [];
    const reconciler = new Reconciler({
      db,
      broker: fakeBroker({
        positions: [position({ positionAmt: 1 })],
        orders: [],
        filtersError: new Error('exchangeInfo timeout'),
      }),
      engine,
      clock: () => NOW,
      sleep: async () => {},
      filterRetryDelayMs: 0,
      nakedPositionMaxMs: 5_000,
      alert: (level, title) => {
        alerts.push({ level, title });
      },
    });
    const report = await reconciler.runCycle('periodic');
    assert.equal(calls.flattenPosition.length, 1, '无 filters 缓存且裸奔超时必须紧急平仓');
    assert.equal(calls.flattenPosition[0]!.intentId, intentId);
    assert.equal(calls.reprotect.length, 0);
    assert.equal(report.flattened, 1);
    assert.ok(alerts.some((item) => item.level === 'CRITICAL'));
    db.close();
  }

  // 2) 有内存缓存 → getSymbolFilters 失败也能回退缓存并正常补挂止损（同时尊重原 tpMode）
  {
    const { db } = setup({ state: 'ENTRY_FILLED', ageMs: 60_000 });
    db.run("UPDATE ai_decisions SET ai_tp_mode = 'SPLIT_50_50'");
    const { engine, calls } = stubEngine({ reprotectFails: false });
    const reconciler = new Reconciler({
      db,
      broker: fakeBroker({
        positions: [position({ positionAmt: 1 })],
        orders: [],
        filtersError: new Error('exchangeInfo timeout'),
      }),
      engine,
      clock: () => NOW,
      sleep: async () => {},
      filterRetryDelayMs: 0,
      initialFilters: new Map([[SYMBOL, FILTERS]]),
      nakedPositionMaxMs: 5_000,
    });
    const report = await reconciler.runCycle('periodic');
    assert.equal(calls.flattenPosition.length, 0);
    assert.equal(calls.reprotect.length, 1, '命中缓存必须正常补挂止损');
    assert.equal(calls.reprotect[0]!.tpMode, 'SPLIT_50_50', '补保护单必须尊重原 ai_tp_mode');
    assert.equal(report.reattachedStops, 1);
    assert.equal(report.clean, true, JSON.stringify(report.issues));
    db.close();
  }
});