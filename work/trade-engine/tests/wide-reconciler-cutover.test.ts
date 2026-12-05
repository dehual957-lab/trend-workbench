import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  BrokerAdapter,
  ExchangeSymbolFilters,
  OrderSnapshot,
  PositionSnapshot,
} from '../src/brokers/types.ts';
import type { RuntimeConfig } from '../src/config.ts';
import { LiveState } from '../src/api/state.ts';
import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import { WidePortfolioLedger } from '../src/db/wide-ledger.ts';
import { ExecutionEngine } from '../src/execution/engine.ts';
import { Reconciler, assertWideCutoverClean } from '../src/execution/reconciler.ts';

const NOW = 1_796_500_000_000;
const PORTFOLIO_ID = 'PORT_B_2000';

const SOL_FILTERS: ExchangeSymbolFilters = {
  symbol: 'SOLUSDT',
  tickSize: 0.01,
  stepSize: 0.01,
  minQty: 0.01,
  minNotional: 5,
  quantityPrecision: 2,
  pricePrecision: 2,
  status: 'TRADING',
};

function makePos(overrides: Partial<PositionSnapshot> = {}): PositionSnapshot {
  return {
    symbol: 'SOLUSDT',
    positionAmt: 10,
    entryPrice: 100,
    markPrice: 98,
    unrealizedPnl: -20,
    liquidationPrice: null,
    leverage: 1,
    marginType: 'isolated',
    positionSide: 'BOTH',
    updateTimeMs: NOW,
    ...overrides,
  };
}

function makeOrder(overrides: Partial<OrderSnapshot> = {}): OrderSnapshot {
  return {
    symbol: 'SOLUSDT',
    clientOrderId: 'tw_ws_SOLUSDT_1',
    exchangeOrderId: 'algo-101',
    side: 'SELL',
    type: 'STOP_MARKET',
    status: 'NEW',
    origQty: 10,
    executedQty: 0,
    avgPrice: 0,
    price: 0,
    stopPrice: 75,
    reduceOnly: true,
    workingType: 'MARK_PRICE',
    updateTimeMs: NOW,
    ...overrides,
  };
}

function makeStubBroker(overrides: Partial<BrokerAdapter> = {}): BrokerAdapter {
  const unimpl = (name: string) => async () => {
    throw new Error(`unexpected call: ${name}`);
  };
  return {
    name: 'stub-wide-reconciler-broker',
    mode: 'PAPER',
    ping: async () => {},
    getServerTimeMs: async () => NOW,
    syncTime: async () => 0,
    getSymbolFilters: async (symbols) => {
      const map = new Map<string, ExchangeSymbolFilters>();
      for (const s of symbols) {
        map.set(s, { ...SOL_FILTERS, symbol: s });
      }
      return map;
    },
    getAccount: async () => ({
      totalEquityUsd: 2000,
      walletBalanceUsd: 2000,
      availableUsd: 1500,
      unrealizedPnlUsd: 0,
    }),
    getPositions: async () => [],
    getOpenOrders: async () => [],
    getKlines: async () => [],
    getBookTicker: unimpl('getBookTicker'),
    getPremiumIndex: async (symbol) => ({
      symbol,
      markPrice: 100,
      fundingRate8h: 0,
      nextFundingTimeMs: null,
    }),
    ensurePositionModeOneWay: async () => ({ changed: false, mode: 'ONE_WAY' }),
    ensureIsolated: async () => ({ changed: false }),
    ensureLeverage: async (_s, leverage) => ({ changed: false, leverage }),
    createOrder: unimpl('createOrder'),
    queryOrder: async () => null,
    cancelOrder: async () => {},
    cancelAllOpenOrders: async () => {},
    getApiRestrictions: async () => ({ available: false, reason: 'stub' }),
    ...overrides,
  };
}

function setupWideReconciler(broker: BrokerAdapter) {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: NOW });
  const wideLedger = new WidePortfolioLedger(db);
  const engine = new ExecutionEngine({
    db,
    broker,
    mode: 'PAPER',
    clock: () => NOW,
    sleep: async () => {},
  });
  const reconciler = new Reconciler({
    db,
    broker,
    engine,
    clock: () => NOW,
    sleep: async () => {},
    wideMode: {
      enabled: true,
      portfolioId: PORTFOLIO_ID,
      catastrophicStopPct: 0.25,
    },
  });
  return { db, wideLedger, reconciler };
}

test('F-07 assertWideCutoverClean：冷启动检测到残留仓位或残留普通/Algo挂单直接 fail-closed 拒绝', () => {
  const db = openDatabase({ filePath: ':memory:' });
  try {
    migrate(db, { nowMs: NOW });
    const wideLedger = new WidePortfolioLedger(db);

    // 1. 洁净空仓 + 仅终结态历史单 → ok
    const clean = assertWideCutoverClean(
      {
        positions: [makePos({ positionAmt: 0 })],
        orders: [makeOrder({ status: 'CANCELED' }), makeOrder({ status: 'FILLED' })],
      },
      wideLedger,
      PORTFOLIO_ID,
    );
    assert.equal(clean.ok, true);
    assert.equal(clean.reason, 'CLEAN');

    // 2. 存在旧 16 币残留仓位 → fail-closed
    const dirtyPos = assertWideCutoverClean(
      { positions: [makePos({ symbol: 'ETHUSDT', positionAmt: 0.05 })], orders: [] },
      wideLedger,
      PORTFOLIO_ID,
    );
    assert.equal(dirtyPos.ok, false);
    assert.equal(dirtyPos.residualPositions.length, 1);
    assert.equal(dirtyPos.residualOrders.length, 0);

    // 3. 空仓但存在残留 Algo 止损挂单（NEW）→ fail-closed
    const dirtyOrder = assertWideCutoverClean(
      { positions: [], orders: [makeOrder({ symbol: 'ETHUSDT', clientOrderId: 'tw_ETHUSDT_1_L_SL', status: 'NEW' })] },
      wideLedger,
      PORTFOLIO_ID,
    );
    assert.equal(dirtyOrder.ok, false);
    assert.equal(dirtyOrder.residualOrders.length, 1);

    // 4. 宽池本地已有 OPEN 持仓（非首次冷切）→ 放行
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'SOLUSDT',
      direction: 'LONG',
      eventType: 'OPEN',
      qtyDelta: 10,
      price: 100,
      createdAtMs: NOW,
    });
    const resumed = assertWideCutoverClean(
      { positions: [makePos()], orders: [makeOrder()] },
      wideLedger,
      PORTFOLIO_ID,
    );
    assert.equal(resumed.ok, true);
  } finally {
    db.close();
  }
});

test('F-06 Reconciler 宽池对账：豁免宽池仓位、active 止损与在途 execution_orders，仅撤真正孤儿单', async () => {
  const cancelled: string[] = [];
  const broker = makeStubBroker({
    cancelOrder: async (_symbol, cid) => {
      cancelled.push(cid);
    },
  });
  const { db, wideLedger, reconciler } = setupWideReconciler(broker);
  try {
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'SOLUSDT',
      direction: 'LONG',
      eventType: 'OPEN',
      qtyDelta: 10,
      price: 100,
      createdAtMs: NOW,
    });
    wideLedger.markStopActive(PORTFOLIO_ID, 'SOLUSDT', 'LONG', 'algo-101', 'tw_ws_SOLUSDT_1', 75, NOW);
    wideLedger.upsertExecutionOrder({
      clientOrderId: 'tw_we_batch1_SOLUSDT',
      batchId: 'batch-1',
      portfolioId: PORTFOLIO_ID,
      symbol: 'SOLUSDT',
      side: 'BUY',
      reduceOnly: false,
      orderType: 'LIMIT',
      targetQty: 2,
      status: 'NEW',
      createdAtMs: NOW,
      updatedAtMs: NOW,
    });

    const report = await reconciler.runCycle('periodic', {
      positions: [makePos()],
      orders: [
        makeOrder({ clientOrderId: 'tw_ws_SOLUSDT_1', status: 'NEW' }),
        makeOrder({ clientOrderId: 'tw_we_batch1_SOLUSDT', type: 'LIMIT', side: 'BUY', reduceOnly: false, status: 'NEW' }),
        makeOrder({ symbol: 'DOGEUSDT', clientOrderId: 'tw_stray_orphan_1', status: 'NEW' }),
      ],
    });

    assert.equal(report.clean, true, JSON.stringify(report.issues));
    assert.equal(report.issues.some((i) => i.kind === 'UNTRACKED_POSITION'), false);
    assert.deepEqual(cancelled, ['tw_stray_orphan_1']);
  } finally {
    db.close();
  }
});

test('F-06 Reconciler SUPERSEDED_PENDING_CANCEL：新单未上线绝不撤旧单；新单存活后安全撤旧单并收敛为 ACTIVE', async () => {
  const cancelled: string[] = [];
  const broker = makeStubBroker({
    cancelOrder: async (_symbol, cid) => {
      cancelled.push(cid);
    },
  });
  const { db, wideLedger, reconciler } = setupWideReconciler(broker);
  try {
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'SOLUSDT',
      direction: 'LONG',
      eventType: 'OPEN',
      qtyDelta: 10,
      price: 100,
      createdAtMs: NOW,
    });
    wideLedger.markStopActive(PORTFOLIO_ID, 'SOLUSDT', 'LONG', 'algo-new', 'tw_ws_SOLUSDT_new', 75, NOW);
    wideLedger.markStopSuperseded(PORTFOLIO_ID, 'SOLUSDT', 'LONG', 'algo-old', 'tw_ws_SOLUSDT_old', NOW + 1);

    // 场景 A：新单尚未出现在交易所，旧单仍在保护 → 严禁撤销旧单！
    const reportA = await reconciler.runCycle('periodic', {
      positions: [makePos()],
      orders: [makeOrder({ clientOrderId: 'tw_ws_SOLUSDT_old', exchangeOrderId: 'algo-old', status: 'NEW' })],
    });
    assert.equal(reportA.clean, true, JSON.stringify(reportA.issues));
    assert.deepEqual(cancelled, [], 'active 未上线前绝不能撤 superseded 旧止损');
    assert.equal(
      wideLedger.getPosition(PORTFOLIO_ID, 'SOLUSDT', 'LONG')?.stop_state,
      'SUPERSEDED_PENDING_CANCEL',
    );

    // 场景 B：新单已确认 NEW 上线，且旧单仍在 → 安全撤销旧单并 clearSupersededStop
    const reportB = await reconciler.runCycle('periodic', {
      positions: [makePos()],
      orders: [
        makeOrder({ clientOrderId: 'tw_ws_SOLUSDT_new', exchangeOrderId: 'algo-new', status: 'NEW' }),
        makeOrder({ clientOrderId: 'tw_ws_SOLUSDT_old', exchangeOrderId: 'algo-old', status: 'NEW' }),
      ],
    });
    assert.equal(reportB.clean, true, JSON.stringify(reportB.issues));
    assert.deepEqual(cancelled, ['tw_ws_SOLUSDT_old']);
    const after = wideLedger.getPosition(PORTFOLIO_ID, 'SOLUSDT', 'LONG')!;
    assert.equal(after.stop_state, 'ACTIVE');
    assert.equal(after.superseded_stop_client_id, null);
    assert.equal(after.active_stop_client_id, 'tw_ws_SOLUSDT_new');
  } finally {
    db.close();
  }
});

test('F-06 Reconciler 裸仓处理：未击穿 25% 补挂 STOP_MARKET；已击穿 25% 立刻市价平仓', async () => {
  const placedOrders: Array<{
    symbol: string;
    side: string;
    type: string;
    quantity?: number;
    reduceOnly?: boolean;
    workingType?: string | null;
    priceProtect?: boolean;
    stopPrice?: number;
    clientOrderId: string;
  }> = [];
  const broker = makeStubBroker({
    createOrder: async (req) => {
      const qty = 'quantity' in req && typeof req.quantity === 'number' ? req.quantity : 0;
      const reduceOnly = 'reduceOnly' in req ? req.reduceOnly : undefined;
      placedOrders.push({
        symbol: req.symbol,
        side: req.side,
        type: req.type,
        quantity: qty,
        reduceOnly,
        workingType: req.workingType ?? null,
        priceProtect: req.priceProtect,
        stopPrice: req.stopPrice,
        clientOrderId: req.clientOrderId,
      });
      return {
        symbol: req.symbol,
        clientOrderId: req.clientOrderId,
        exchangeOrderId: `ex-${placedOrders.length}`,
        side: req.side,
        type: req.type,
        status: req.type === 'MARKET' ? 'FILLED' : 'NEW',
        origQty: qty,
        executedQty: req.type === 'MARKET' ? qty : 0,
        avgPrice: req.type === 'MARKET' ? 70 : 0,
        price: 0,
        stopPrice: req.stopPrice ?? 0,
        reduceOnly: Boolean(reduceOnly),
        workingType: req.workingType ?? null,
        updateTimeMs: NOW,
      };
    },
  });
  const { db, wideLedger, reconciler } = setupWideReconciler(broker);
  try {
    // 1. SOLUSDT 未击穿（entry=100, catStop=75, mark=90）→ 补挂 STOP_MARKET @ 75
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'SOLUSDT',
      direction: 'LONG',
      eventType: 'OPEN',
      qtyDelta: 10,
      price: 100,
      createdAtMs: NOW,
    });
    // 2. AVAXUSDT 已击穿（entry=100, catStop=75, mark=70 <= 75）→ 立即市价平仓
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'AVAXUSDT',
      direction: 'LONG',
      eventType: 'OPEN',
      qtyDelta: 5,
      price: 100,
      createdAtMs: NOW,
    });

    const report = await reconciler.runCycle('periodic', {
      positions: [
        makePos({ symbol: 'SOLUSDT', positionAmt: 10, entryPrice: 100, markPrice: 90 }),
        makePos({ symbol: 'AVAXUSDT', positionAmt: 5, entryPrice: 100, markPrice: 70 }),
      ],
      orders: [],
    });

    assert.equal(report.clean, true, JSON.stringify(report.issues));
    assert.equal(report.reattachedStops, 1);
    assert.equal(report.flattened, 1);
    // 两个裸仓都被发现并记录无保护时长（供阶段 1 “裸仓 >5s = 0” 验收）
    assert.equal(report.nakedRecoveries.length, 2);
    assert.ok(report.nakedRecoveries.every((item) => Number.isFinite(item.nakedMs) && item.nakedMs >= 0));

    const solStop = placedOrders.find((o) => o.symbol === 'SOLUSDT');
    assert.ok(solStop);
    assert.equal(solStop.type, 'STOP_MARKET');
    assert.equal('reduceOnly' in solStop ? solStop.reduceOnly : undefined, true);
    assert.equal(solStop.workingType, 'MARK_PRICE');
    assert.equal(solStop.priceProtect, true);
    assert.equal(solStop.stopPrice, 75);
    assert.equal(wideLedger.getPosition(PORTFOLIO_ID, 'SOLUSDT', 'LONG')?.stop_state, 'ACTIVE');

    const avaxFlat = placedOrders.find((o) => o.symbol === 'AVAXUSDT');
    assert.ok(avaxFlat);
    assert.equal(avaxFlat.type, 'MARKET');
    assert.equal('reduceOnly' in avaxFlat ? avaxFlat.reduceOnly : undefined, true);
    assert.equal(wideLedger.getPosition(PORTFOLIO_ID, 'AVAXUSDT', 'LONG')?.status, 'CLOSED');
  } finally {
    db.close();
  }
});

test('F-06 Reconciler 停机期间宽池灾难止损触发：按成交价记 CAT_STOP 并关闭本地仓位', async () => {
  const broker = makeStubBroker({
    queryOrder: async (_symbol, cid) =>
      cid === 'tw_ws_SOLUSDT_1'
        ? makeOrder({ clientOrderId: cid, status: 'FILLED', executedQty: 10, avgPrice: 74.5, stopPrice: 75 })
        : null,
  });
  const { db, wideLedger, reconciler } = setupWideReconciler(broker);
  try {
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'SOLUSDT',
      direction: 'LONG',
      eventType: 'OPEN',
      qtyDelta: 10,
      price: 100,
      createdAtMs: NOW,
    });
    wideLedger.markStopActive(PORTFOLIO_ID, 'SOLUSDT', 'LONG', 'algo-101', 'tw_ws_SOLUSDT_1', 75, NOW);

    const report = await reconciler.runCycle('startup', { positions: [], orders: [] });
    assert.equal(report.clean, true, JSON.stringify(report.issues));
    assert.equal(report.issues.some((i) => i.kind === 'EXIT_DETECTED'), true);
    const pos = wideLedger.getPosition(PORTFOLIO_ID, 'SOLUSDT', 'LONG')!;
    assert.equal(pos.status, 'CLOSED');
    assert.equal(pos.qty, 0);
    assert.ok(Math.abs(pos.realized_pnl_usd - -255) < 1e-6);
    const events = wideLedger.listPositionEvents(PORTFOLIO_ID);
    assert.ok(events.some((e) => e.event_type === 'CAT_STOP'));
  } finally {
    db.close();
  }
});

test('F-09 LiveState 宽池看板快照：输出 widePortfolio 摘要与 25% 灾难止损保护视图', () => {
  const db = openDatabase({ filePath: ':memory:' });
  try {
    migrate(db, { nowMs: NOW });
    const wideLedger = new WidePortfolioLedger(db);
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'SOLUSDT',
      direction: 'LONG',
      eventType: 'OPEN',
      qtyDelta: 10,
      price: 100,
      createdAtMs: NOW,
    });
    wideLedger.markStopActive(PORTFOLIO_ID, 'SOLUSDT', 'LONG', 'algo-sol', 'tw_ws_SOLUSDT_1', 75, NOW);
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'DOGEUSDT',
      direction: 'SHORT',
      eventType: 'OPEN',
      qtyDelta: 1000,
      price: 0.2,
      createdAtMs: NOW,
    });
    wideLedger.upsertRebalanceBatch({
      batchId: 'batch-20261203-04',
      portfolioId: PORTFOLIO_ID,
      riskGeneration: 0,
      barCloseMs: NOW - 240_000,
      phase: 'DONE',
      universeCount: 120,
      freshnessRatio: 0.99,
      plannedOrders: 6,
      executedOrders: 6,
      skippedMinNotional: 0,
      avgSlippageBps: 9.4,
      createdAtMs: NOW - 60_000,
      updatedAtMs: NOW,
    });

    const config = {
      mode: 'PAPER',
      engineRoot: '.',
      configPath: 'config/ai-live-wide-portb-2000.json',
      dbPath: ':memory:',
      logDir: '.',
      live: {
        strategy: 'wide_portfolio_b',
        aiPolicy: 'OFF',
        decisionPolicy: 'PLAN_FIRST',
        accountEquityUsd: 2000,
        equityCapUsd: null,
        maxConcurrentPositions: 24,
        riskPerTradePct: 0.005,
        maxNotionalPct: 0.95,
        maxDailyLossPct: 0.05,
        maxTotalDrawdownPct: 0.22,
        reconcileIntervalMs: 60_000,
        scheduler: { barIntervalMs: 14_400_000, entryOffsetMs: 240_000, catchUpMaxBars: 3 },
      },
      binance: { baseUrl: 'https://testnet.binancefuture.com' },
    } as unknown as RuntimeConfig;

    const state = new LiveState({
      db,
      config,
      clock: () => NOW,
      widePortfolioId: PORTFOLIO_ID,
    });
    state.setExchangeSnapshot(
      { totalEquityUsd: 2050, walletBalanceUsd: 2020, availableUsd: 800, unrealizedPnlUsd: 30 },
      [
        makePos({ symbol: 'SOLUSDT', positionAmt: 10, entryPrice: 100, markPrice: 105 }),
        makePos({ symbol: 'DOGEUSDT', positionAmt: -1000, entryPrice: 0.2, markPrice: 0.19 }),
      ],
      [makeOrder({ symbol: 'SOLUSDT', clientOrderId: 'tw_ws_SOLUSDT_1', stopPrice: 75, origQty: 10 })],
    );

    const snap = state.snapshot('live');
    assert.equal(snap.engine.strategy, 'wide_portfolio_b');
    assert.equal(snap.orphanCount, 0);
    assert.equal(snap.positions.length, 2);

    const solView = snap.positions.find((p) => p.symbol === 'SOLUSDT')!;
    assert.equal(solView.managed, true);
    assert.equal(solView.strategyId, 'wide_portfolio_b');
    assert.equal(solView.protection?.stopDriver, 'CATASTROPHIC_25PCT');
    assert.equal(solView.protection?.complete, true);
    assert.equal(solView.protection?.stopLoss?.clientOrderId, 'tw_ws_SOLUSDT_1');

    assert.ok(snap.widePortfolio);
    assert.equal(snap.widePortfolio.portfolioId, PORTFOLIO_ID);
    assert.equal(snap.widePortfolio.openPositionsCount, 2);
    // gross = 10*105 + 1000*0.19 = 1050 + 190 = 1240; net = 1050 - 190 = 860
    assert.equal(snap.widePortfolio.grossNotionalUsd, 1240);
    assert.equal(snap.widePortfolio.netNotionalUsd, 860);
    assert.equal(snap.widePortfolio.pendingFlattenJobs, 0);
    assert.equal(snap.widePortfolio.latestBatch?.batchId, 'batch-20261203-04');
    assert.equal(snap.widePortfolio.latestBatch?.avgSlippageBps, 9.4);
  } finally {
    db.close();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// V-2 / V-1：宽池对账必须核对「数量与止损覆盖」，并盯住 1× ISOLATED 不变量
// ─────────────────────────────────────────────────────────────────────────────

test('V-2 对账数量核对：有存活止损也不能跳过数量比对，且必须就地收敛（不得永久 DIRTY）', async () => {
  const broker = makeStubBroker();
  const { db, wideLedger, reconciler } = setupWideReconciler(broker);
  try {
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'SOLUSDT',
      direction: 'LONG',
      eventType: 'OPEN',
      qtyDelta: 10,
      price: 100,
      createdAtMs: NOW,
    });
    wideLedger.markStopActive(PORTFOLIO_ID, 'SOLUSDT', 'LONG', 'algo-a', 'tw_ws_SOLUSDT_a', 75, NOW);

    const report = await reconciler.runCycle('periodic', {
      positions: [makePos({ positionAmt: 8 })], // 外部减仓：本地 10、交易所仅 8
      orders: [makeOrder({ clientOrderId: 'tw_ws_SOLUSDT_a', exchangeOrderId: 'algo-a', status: 'NEW', origQty: 10 })],
    });

    const mismatch = report.issues.find((issue) => issue.kind === 'WIDE_QTY_MISMATCH');
    assert.ok(mismatch, `应报告 WIDE_QTY_MISMATCH，实际 ${JSON.stringify(report.issues)}`);
    // P0：必须真的收敛，而不是只标 blocking 然后永远 DIRTY
    assert.equal(mismatch!.blocking, false, '已收敛的数量差异不得继续阻断');
    assert.equal(wideLedger.getPosition(PORTFOLIO_ID, 'SOLUSDT', 'LONG')?.qty, 8, '本地必须收敛到交易所实盘 8');
    const trimmed = wideLedger
      .listPositionEvents(PORTFOLIO_ID)
      .filter((event) => event.event_type === 'TRIM');
    assert.equal(trimmed.length, 1, '差额必须落账为 TRIM');
    assert.ok(Math.abs(trimmed[0]!.qty_delta - -2) < 1e-9);

    // 下一轮同样快照必须 CLEAN —— 证明死锁已解除
    const next = await reconciler.runCycle('periodic', {
      positions: [makePos({ positionAmt: 8 })],
      orders: [makeOrder({ clientOrderId: 'tw_ws_SOLUSDT_a', exchangeOrderId: 'algo-a', status: 'NEW', origQty: 10 })],
    });
    assert.equal(next.clean, true, `收敛后必须恢复 CLEAN，实际 ${JSON.stringify(next.issues)}`);
  } finally {
    db.close();
  }
});

test('P0 对账收敛：交易所仓位多于本地（未知成交/外部加仓）必须补记 ADD 并恢复 CLEAN', async () => {
  const broker = makeStubBroker();
  const { db, wideLedger, reconciler } = setupWideReconciler(broker);
  try {
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'SOLUSDT',
      direction: 'LONG',
      eventType: 'OPEN',
      qtyDelta: 10,
      price: 100,
      createdAtMs: NOW,
    });
    wideLedger.markStopActive(PORTFOLIO_ID, 'SOLUSDT', 'LONG', 'algo-a', 'tw_ws_SOLUSDT_a', 75, NOW);

    const report = await reconciler.runCycle('periodic', {
      positions: [makePos({ positionAmt: 12 })],
      orders: [makeOrder({ clientOrderId: 'tw_ws_SOLUSDT_a', exchangeOrderId: 'algo-a', status: 'NEW', origQty: 12 })],
    });
    const mismatch = report.issues.find((issue) => issue.kind === 'WIDE_QTY_MISMATCH');
    assert.ok(mismatch);
    assert.equal(mismatch!.blocking, false);
    assert.equal(wideLedger.getPosition(PORTFOLIO_ID, 'SOLUSDT', 'LONG')?.qty, 12);
    assert.ok(
      wideLedger.listPositionEvents(PORTFOLIO_ID).some((event) => event.event_type === 'ADD'),
      '多出的数量必须落账为 ADD',
    );
  } finally {
    db.close();
  }
});

test('V-2 止损覆盖：存活止损单数量小于持仓时必须是 blocking 缺口', async () => {
  const broker = makeStubBroker();
  const { db, wideLedger, reconciler } = setupWideReconciler(broker);
  try {
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'SOLUSDT',
      direction: 'LONG',
      eventType: 'OPEN',
      qtyDelta: 10,
      price: 100,
      createdAtMs: NOW,
    });
    wideLedger.markStopActive(PORTFOLIO_ID, 'SOLUSDT', 'LONG', 'algo-a', 'tw_ws_SOLUSDT_a', 75, NOW);

    const report = await reconciler.runCycle('periodic', {
      positions: [makePos()], // 数量一致：10
      orders: [
        makeOrder({ clientOrderId: 'tw_ws_SOLUSDT_a', exchangeOrderId: 'algo-a', status: 'NEW', origQty: 5 }),
      ],
    });

    assert.equal(report.clean, false, '止损只覆盖一半持仓必须阻断 CLEAN');
    assert.ok(
      report.issues.some((issue) => issue.kind === 'WIDE_STOP_COVERAGE_GAP' && issue.blocking),
      `应报告 WIDE_STOP_COVERAGE_GAP，实际 ${JSON.stringify(report.issues)}`,
    );
  } finally {
    db.close();
  }
});

test('V-1 对账杠杆红线：交易所侧被改成 2× 时必须 blocking 告警', async () => {
  const broker = makeStubBroker();
  const { db, wideLedger, reconciler } = setupWideReconciler(broker);
  try {
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'SOLUSDT',
      direction: 'LONG',
      eventType: 'OPEN',
      qtyDelta: 10,
      price: 100,
      createdAtMs: NOW,
    });
    wideLedger.markStopActive(PORTFOLIO_ID, 'SOLUSDT', 'LONG', 'algo-a', 'tw_ws_SOLUSDT_a', 75, NOW);

    const report = await reconciler.runCycle('periodic', {
      positions: [makePos({ leverage: 2 })],
      orders: [makeOrder({ clientOrderId: 'tw_ws_SOLUSDT_a', exchangeOrderId: 'algo-a', status: 'NEW', origQty: 10 })],
    });

    assert.equal(report.clean, false);
    assert.ok(
      report.issues.some((issue) => issue.kind === 'WIDE_LEVERAGE_MISMATCH' && issue.blocking),
      `应报告 WIDE_LEVERAGE_MISMATCH，实际 ${JSON.stringify(report.issues)}`,
    );
  } finally {
    db.close();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// V-5：Cutover 在本地已有仓位时也不能跳过交易所一致性校验
// ─────────────────────────────────────────────────────────────────────────────

test('V-5 Cutover：本地已有宽池仓位时，交易所额外残留仓位必须 fail-closed', () => {
  const db = openDatabase({ filePath: ':memory:' });
  try {
    migrate(db, { nowMs: NOW });
    const wideLedger = new WidePortfolioLedger(db);
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'SOLUSDT',
      direction: 'LONG',
      eventType: 'OPEN',
      qtyDelta: 10,
      price: 100,
      createdAtMs: NOW,
    });

    const result = assertWideCutoverClean(
      {
        positions: [makePos(), makePos({ symbol: 'BTCUSDT', positionAmt: 1, entryPrice: 100 })],
        orders: [],
      },
      wideLedger,
      PORTFOLIO_ID,
    );

    assert.equal(result.ok, false, '本地有仓位不等于可以无视交易所未入账仓位');
    assert.ok(result.reason.includes('BTCUSDT'), `reason=${result.reason}`);
  } finally {
    db.close();
  }
});

test('V-5 Cutover：本地仓位与交易所一致时正常放行', () => {
  const db = openDatabase({ filePath: ':memory:' });
  try {
    migrate(db, { nowMs: NOW });
    const wideLedger = new WidePortfolioLedger(db);
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'SOLUSDT',
      direction: 'LONG',
      eventType: 'OPEN',
      qtyDelta: 10,
      price: 100,
      createdAtMs: NOW,
    });

    const result = assertWideCutoverClean({ positions: [makePos()], orders: [] }, wideLedger, PORTFOLIO_ID);
    assert.equal(result.ok, true, `reason=${result.reason}`);
  } finally {
    db.close();
  }
});

test('V-5 Cutover：本地有仓位但交易所已无该持仓时必须 fail-closed', () => {
  const db = openDatabase({ filePath: ':memory:' });
  try {
    migrate(db, { nowMs: NOW });
    const wideLedger = new WidePortfolioLedger(db);
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'SOLUSDT',
      direction: 'LONG',
      eventType: 'OPEN',
      qtyDelta: 10,
      price: 100,
      createdAtMs: NOW,
    });

    const result = assertWideCutoverClean({ positions: [], orders: [] }, wideLedger, PORTFOLIO_ID);
    assert.equal(result.ok, false, '账本与实盘不一致必须拒绝启动');
    assert.ok(result.reason.includes('SOLUSDT'));
  } finally {
    db.close();
  }
});

test('V-5 补充：本地有仓位时，非宽池托管的存活挂单必须 fail-closed', () => {
  const db = openDatabase({ filePath: ':memory:' });
  try {
    migrate(db, { nowMs: NOW });
    const wideLedger = new WidePortfolioLedger(db);
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'SOLUSDT',
      direction: 'LONG',
      eventType: 'OPEN',
      qtyDelta: 10,
      price: 100,
      createdAtMs: NOW,
    });
    const result = assertWideCutoverClean(
      {
        positions: [makePos()],
        // 旧 16 币策略的入场单仍在交易所存活：说明老系统还活着，绝不能带着它启动宽池
        orders: [makeOrder({ clientOrderId: 'tw_le_SOLUSDT_1700000000', status: 'NEW' })],
      },
      wideLedger,
      PORTFOLIO_ID,
    );
    assert.equal(result.ok, false, '非宽池托管挂单必须拒绝启动');
    assert.ok(result.reason.includes('tw_le_'), result.reason);
  } finally {
    db.close();
  }
});

test('V-5 补充：宽池自管的执行/止损/急停单在启动时放行（由恢复与对账收敛）', () => {
  const db = openDatabase({ filePath: ':memory:' });
  try {
    migrate(db, { nowMs: NOW });
    const wideLedger = new WidePortfolioLedger(db);
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'SOLUSDT',
      direction: 'LONG',
      eventType: 'OPEN',
      qtyDelta: 10,
      price: 100,
      createdAtMs: NOW,
    });
    const result = assertWideCutoverClean(
      {
        positions: [makePos()],
        orders: [
          makeOrder({ clientOrderId: 'tw_ws_SOLUSDT_1', status: 'NEW' }),
          makeOrder({ clientOrderId: 'tw_wb_batch_SOL_1', type: 'LIMIT', status: 'NEW' }),
        ],
      },
      wideLedger,
      PORTFOLIO_ID,
    );
    assert.equal(result.ok, true, `宽池自管挂单不应阻断启动：${result.reason}`);
  } finally {
    db.close();
  }
});
