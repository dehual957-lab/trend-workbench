/**
 * 对账单次快照补丁：
 *   - 传入交易所快照时 Reconciler 不再额外读取 positions/openOrders；
 *   - 快照任一读取失败必须保持 DIRTY，即使上一轮是 CLEAN；
 *   - 直连交易所失败（无快照）同样不能把旧 CLEAN 当成最新状态。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import type { BrokerAdapter, PositionSnapshot } from '../src/brokers/types.ts';
import { getHealth, updateHealth } from '../src/db/ledger.ts';
import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import type { ExecutionEngine } from '../src/execution/engine.ts';
import { Reconciler } from '../src/execution/reconciler.ts';

const NOW = 1_764_400_000_000;

interface BrokerCounters {
  positions: number;
  orders: number;
}

function fakeBroker(options: { positions?: PositionSnapshot[]; failPositions?: boolean } = {}) {
  const counters: BrokerCounters = { positions: 0, orders: 0 };
  const broker = {
    name: 'fake',
    mode: 'PAPER',
    async getPositions() {
      counters.positions += 1;
      if (options.failPositions) throw new Error('positionRisk timeout');
      return options.positions ?? [];
    },
    async getOpenOrders() {
      counters.orders += 1;
      return [];
    },
    async getSymbolFilters() {
      return new Map();
    },
  } as unknown as BrokerAdapter;
  return { broker, counters };
}

function setup(options: { positions?: PositionSnapshot[]; failPositions?: boolean } = {}) {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: NOW });
  const { broker, counters } = fakeBroker(options);
  const reconciler = new Reconciler({
    db,
    broker,
    engine: {} as ExecutionEngine,
    clock: () => NOW,
    logger: () => {},
  });
  return { db, broker, counters, reconciler };
}

test('传入快照时不再重复读取 positions/openOrders', async () => {
  const ctx = setup();
  try {
    const report = await ctx.reconciler.runCycle('periodic', {
      positions: [],
      orders: [],
      errors: [],
    });
    assert.equal(report.clean, true);
    assert.equal(ctx.counters.positions, 0);
    assert.equal(ctx.counters.orders, 0);
    assert.equal(getHealth(ctx.db).reconcileStatus, 'CLEAN');
  } finally {
    ctx.db.close();
  }
});

test('快照读取失败：即使上一轮 CLEAN 也保持 DIRTY', async () => {
  const ctx = setup();
  try {
    await ctx.reconciler.runCycle('periodic', { positions: [], orders: [], errors: [] });
    assert.equal(getHealth(ctx.db).reconcileStatus, 'CLEAN');

    const report = await ctx.reconciler.runCycle('periodic', {
      positions: [],
      orders: [],
      errors: ['positions: positionRisk timeout'],
    });
    assert.equal(report.clean, false);
    assert.ok(report.issues.some((issue) => issue.blocking && issue.detail.includes('读取失败')));
    assert.equal(getHealth(ctx.db).reconcileStatus, 'DIRTY');
  } finally {
    ctx.db.close();
  }
});

test('直连交易所读取失败（无快照）：periodic 也必须落盘 DIRTY', async () => {
  let fail = false;
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: NOW });
  const brokers = fakeBroker();
  const broker = {
    ...brokers.broker,
    async getPositions() {
      if (fail) throw new Error('network timeout');
      return [];
    },
    async getOpenOrders() {
      return [];
    },
  } as unknown as BrokerAdapter;
  const reconciler = new Reconciler({
    db,
    broker,
    engine: {} as ExecutionEngine,
    clock: () => NOW,
    logger: () => {},
  });
  try {
    updateHealth(db, { reconcileStatus: 'CLEAN' }, NOW);
    fail = true;
    const report = await reconciler.runCycle('periodic');
    assert.equal(report.clean, false);
    assert.equal(getHealth(db).reconcileStatus, 'DIRTY');
    assert.match(String(getHealth(db).last_error ?? ''), /交易所状态不可读/);
  } finally {
    db.close();
  }
});