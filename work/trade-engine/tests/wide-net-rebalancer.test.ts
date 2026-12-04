import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BrokerError,
  type BookTicker,
  type BrokerAdapter,
  type CreateOrderRequest,
  type ExchangeSymbolFilters,
  type OrderSnapshot,
  type UserTrade,
} from '../src/brokers/types.ts';
import { WidePortfolioConfigSchema, type WidePortfolioConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import { WidePortfolioLedger } from '../src/db/wide-ledger.ts';
import {
  NetRebalancer,
  WIDE_CLIENT_ORDER_ID_MAX,
  isWideExecOrderId,
  isWideFlattenOrderId,
  isWideStopOrderId,
  makeWideExecOrderId,
  makeWideFlattenOrderId,
  makeWideStopOrderId,
  parseWideOrderId,
} from '../src/execution/net-rebalancer.ts';

const NOW = 1_796_300_000_000;
const PORTFOLIO_ID = 'PORT_B_2000';

function freshLedger() {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: NOW });
  return { db, ledger: new WidePortfolioLedger(db) };
}

function makeConfig(overrides: Partial<WidePortfolioConfig> = {}): WidePortfolioConfig {
  return WidePortfolioConfigSchema.parse({
    executionDelayMinutes: 4,
    executionJitterMaxSeconds: 30,
    postOnlyChaseSeconds: 15,
    postOnlyRepriceIntervalMs: 3000,
    maxSpreadBps: 30,
    driftBandPct: 0.2,
    minOrderNotionalFloorUsd: 10,
    catastrophicStopPct: 0.25,
    stopProtocol: 'EXPLICIT_QTY',
    ...overrides,
  });
}

function makeFilter(symbol: string, overrides: Partial<ExchangeSymbolFilters> = {}): ExchangeSymbolFilters {
  return {
    symbol,
    tickSize: 0.01,
    stepSize: 0.01,
    minQty: 0.01,
    minNotional: 5,
    quantityPrecision: 2,
    pricePrecision: 2,
    status: 'TRADING',
    ...overrides,
  };
}

interface FakeBrokerOptions {
  tickers?: Record<string, BookTicker | (() => BookTicker)>;
  onCreateOrder?: (req: CreateOrderRequest, seq: number) => Promise<OrderSnapshot>;
  onQueryOrder?: (symbol: string, clientOrderId: string) => Promise<OrderSnapshot | null>;
  onCancelOrder?: (symbol: string, clientOrderId: string) => Promise<void>;
}

function makeFakeBroker(options: FakeBrokerOptions = {}) {
  const created: CreateOrderRequest[] = [];
  const canceled: Array<{ symbol: string; clientOrderId: string }> = [];
  const storedOrders = new Map<string, OrderSnapshot>();
  let orderSeq = 0;

  const getTicker = (symbol: string): BookTicker => {
    const entry = options.tickers?.[symbol];
    if (typeof entry === 'function') return entry();
    if (entry) return entry;
    return { symbol, bidPrice: 100, askPrice: 100.02, timeMs: NOW };
  };

  const broker: BrokerAdapter = {
    name: 'fake-wide',
    mode: 'PAPER',
    ping: async () => {},
    getServerTimeMs: async () => NOW,
    syncTime: async () => 0,
    getSymbolFilters: async () => new Map(),
    getAccount: async () => ({ totalEquityUsd: 2000, walletBalanceUsd: 2000, availableUsd: 2000, unrealizedPnlUsd: 0 }),
    getPositions: async () => [],
    getOpenOrders: async () => [],
    getKlines: async () => [],
    getBookTicker: async (symbol) => getTicker(symbol),
    getPremiumIndex: async (symbol) => ({ symbol, markPrice: getTicker(symbol).bidPrice, fundingRate8h: 0, nextFundingTimeMs: null }),
    ensurePositionModeOneWay: async () => ({ changed: false, mode: 'ONE_WAY' }),
    ensureIsolated: async () => ({ changed: false }),
    ensureLeverage: async (_s, leverage) => ({ changed: false, leverage }),
    createOrder: async (request) => {
      orderSeq += 1;
      created.push(request);
      if (options.onCreateOrder) {
        const snap = await options.onCreateOrder(request, orderSeq);
        storedOrders.set(request.clientOrderId, snap);
        return snap;
      }
      const ticker = getTicker(request.symbol);
      const isStop = request.type === 'STOP_MARKET' || request.type === 'TAKE_PROFIT_MARKET';
      const fillPrice =
        request.type === 'LIMIT'
          ? (request.price ?? ticker.bidPrice)
          : (request.side === 'BUY' ? ticker.askPrice : ticker.bidPrice);
      const snap: OrderSnapshot = {
        symbol: request.symbol,
        clientOrderId: request.clientOrderId,
        exchangeOrderId: `${isStop ? 'algo' : 'ord'}_${orderSeq}`,
        side: request.side,
        type: request.type,
        status: isStop ? 'NEW' : 'FILLED',
        origQty: request.quantity ?? 0,
        executedQty: isStop ? 0 : (request.quantity ?? 0),
        avgPrice: isStop ? 0 : fillPrice,
        price: request.price ?? 0,
        stopPrice: request.stopPrice ?? 0,
        reduceOnly: Boolean(request.reduceOnly),
        workingType: request.workingType ?? null,
        updateTimeMs: NOW,
      };
      storedOrders.set(request.clientOrderId, snap);
      return snap;
    },
    queryOrder: async (symbol, clientOrderId) => {
      if (options.onQueryOrder) return options.onQueryOrder(symbol, clientOrderId);
      return storedOrders.get(clientOrderId) ?? null;
    },
    cancelOrder: async (symbol, clientOrderId) => {
      canceled.push({ symbol, clientOrderId });
      if (options.onCancelOrder) return options.onCancelOrder(symbol, clientOrderId);
    },
    cancelAllOpenOrders: async () => {},
    getApiRestrictions: async () => ({ available: false, reason: 'fake' }),
  };

  return { broker, created, canceled, storedOrders };
}

test('客户端订单 ID 生成与解析：全前缀正确且超长输入恒 <= 36 字符', () => {
  const exec1 = makeWideExecOrderId('wide_20261203_120000_very_long_batch_identifier', '1000000MOGUSDT', 123);
  const stop1 = makeWideStopOrderId('1000000MOGUSDT', 'LONG', 12);
  const flat1 = makeWideFlattenOrderId(42, '1000000MOGUSDT', 3);

  assert.ok(isWideExecOrderId(exec1));
  assert.ok(isWideStopOrderId(stop1));
  assert.ok(isWideFlattenOrderId(flat1));
  assert.ok(exec1.length <= WIDE_CLIENT_ORDER_ID_MAX, `exec1 超长: ${exec1}`);
  assert.ok(stop1.length <= WIDE_CLIENT_ORDER_ID_MAX, `stop1 超长: ${stop1}`);
  assert.ok(flat1.length <= WIDE_CLIENT_ORDER_ID_MAX, `flat1 超长: ${flat1}`);

  assert.deepEqual(parseWideOrderId(makeWideExecOrderId('b1', 'BTCUSDT', 7)), {
    kind: 'EXEC',
    batchTag: 'b1',
    symbolTag: 'BTC',
    seq: 7,
  });
  assert.deepEqual(parseWideOrderId(makeWideStopOrderId('ETHUSDT', 'SHORT', 3)), {
    kind: 'STOP',
    symbolTag: 'ETH',
    direction: 'SHORT',
    rev: 3,
  });
  assert.deepEqual(parseWideOrderId(makeWideFlattenOrderId(5, 'SOLUSDT', 2)), {
    kind: 'FLATTEN',
    riskGeneration: 5,
    symbolTag: 'SOL',
    attempt: 2,
  });
});

test('computeExecutionDelayMs：精确计算 +4min + 随机抖动，过期时间归 0', () => {
  const { db, ledger } = freshLedger();
  const { broker } = makeFakeBroker();
  const rebalancer = new NetRebalancer({
    broker,
    ledger,
    config: makeConfig({ executionDelayMinutes: 4, executionJitterMaxSeconds: 30 }),
    portfolioId: PORTFOLIO_ID,
    clock: () => NOW,
    random: () => 0.5,
  });

  // 4*60_000 + 0.5*30_000 = 255_000ms
  assert.equal(rebalancer.computeExecutionDelayMs(NOW, NOW), 255_000);
  // 已经过了 2 分钟 → 剩余 135_000ms
  assert.equal(rebalancer.computeExecutionDelayMs(NOW, NOW + 120_000), 135_000);
  // 已经过了 5 分钟 → 归 0
  assert.equal(rebalancer.computeExecutionDelayMs(NOW, NOW + 300_000), 0);
  db.close();
});

test('严格三阶段执行顺序（CLOSING → TRIMMING → OPENING）与 FLIP 先平后开 + 止损同步', async () => {
  const { db, ledger } = freshLedger();
  const { broker, created, canceled } = makeFakeBroker({
    tickers: {
      AUSDT: { symbol: 'AUSDT', bidPrice: 100, askPrice: 100.02, timeMs: NOW },
      BUSDT: { symbol: 'BUSDT', bidPrice: 100, askPrice: 100.02, timeMs: NOW },
      CUSDT: { symbol: 'CUSDT', bidPrice: 100, askPrice: 100.02, timeMs: NOW },
      DUSDT: { symbol: 'DUSDT', bidPrice: 100, askPrice: 100.02, timeMs: NOW },
      EUSDT: { symbol: 'EUSDT', bidPrice: 100, askPrice: 100.02, timeMs: NOW },
    },
  });

  // 预设既有仓位：A(LONG 2 → CLOSE), B(LONG 2 → FLIP SHORT), C(LONG 4 → TRIM to 2), E(LONG 1 → ADD to 3)
  ledger.applyFillEvent({ portfolioId: PORTFOLIO_ID, symbol: 'AUSDT', direction: 'LONG', eventType: 'OPEN', qtyDelta: 2, price: 100, createdAtMs: NOW - 1000 });
  ledger.markStopActive(PORTFOLIO_ID, 'AUSDT', 'LONG', 'old_a', 'tw_ws_A_L_1', 75, NOW - 1000);
  ledger.applyFillEvent({ portfolioId: PORTFOLIO_ID, symbol: 'BUSDT', direction: 'LONG', eventType: 'OPEN', qtyDelta: 2, price: 100, createdAtMs: NOW - 1000 });
  ledger.markStopActive(PORTFOLIO_ID, 'BUSDT', 'LONG', 'old_b', 'tw_ws_B_L_1', 75, NOW - 1000);
  ledger.applyFillEvent({ portfolioId: PORTFOLIO_ID, symbol: 'CUSDT', direction: 'LONG', eventType: 'OPEN', qtyDelta: 4, price: 100, createdAtMs: NOW - 1000 });
  ledger.markStopActive(PORTFOLIO_ID, 'CUSDT', 'LONG', 'old_c', 'tw_ws_C_L_1', 75, NOW - 1000);
  ledger.applyFillEvent({ portfolioId: PORTFOLIO_ID, symbol: 'EUSDT', direction: 'LONG', eventType: 'OPEN', qtyDelta: 1, price: 100, createdAtMs: NOW - 1000 });
  ledger.markStopActive(PORTFOLIO_ID, 'EUSDT', 'LONG', 'old_e', 'tw_ws_E_L_1', 75, NOW - 1000);

  const rebalancer = new NetRebalancer({
    broker,
    ledger,
    config: makeConfig({ postOnlyChaseSeconds: 0 }), // 直接市价聚焦验证阶段顺序
    portfolioId: PORTFOLIO_ID,
    clock: () => NOW,
    sleep: async () => {},
  });

  const filters = new Map([
    ['AUSDT', makeFilter('AUSDT')],
    ['BUSDT', makeFilter('BUSDT')],
    ['CUSDT', makeFilter('CUSDT')],
    ['DUSDT', makeFilter('DUSDT')],
    ['EUSDT', makeFilter('EUSDT')],
  ]);

  const result = await rebalancer.executeRebalanceBatch({
    batchId: 'batch_phases_1',
    barCloseMs: NOW,
    equityUsd: 2000,
    targetWeights: {
      AUSDT: 0,       // CLOSE
      BUSDT: -0.1,    // FLIP to SHORT 2
      CUSDT: 0.1,     // TRIM to LONG 2
      DUSDT: 0.1,     // OPEN LONG 2
      EUSDT: 0.15,    // ADD to LONG 3
    },
    prices: { AUSDT: 100, BUSDT: 100, CUSDT: 100, DUSDT: 100, EUSDT: 100 },
    filters,
    universeCount: 220,
    freshnessRatio: 0.99,
    allowNewEntries: true,
    skipDelay: true,
  });

  assert.equal(result.phase, 'DONE');
  assert.equal(result.aborted, false);
  assert.equal(result.executedOrders, 6);

  // 提取所有非止损执行单顺序
  const execOrders = created.filter((o) => o.type !== 'STOP_MARKET');
  assert.deepEqual(
    execOrders.map((o) => `${o.symbol}:${o.side}:${o.reduceOnly ? 'RO' : 'OPEN'}`),
    [
      'AUSDT:SELL:RO', // Phase 1 CLOSING: CLOSE A
      'BUSDT:SELL:RO', // Phase 1 CLOSING: FLIP close old LONG B
      'CUSDT:SELL:RO', // Phase 2 TRIMMING: TRIM C
      'BUSDT:SELL:OPEN', // Phase 3 OPENING: FLIP open new SHORT B
      'DUSDT:BUY:OPEN',  // Phase 3 OPENING: OPEN D
      'EUSDT:BUY:OPEN',  // Phase 3 OPENING: ADD E
    ],
  );

  // 验证账本最终持仓与止损状态
  assert.equal(ledger.getPosition(PORTFOLIO_ID, 'AUSDT', 'LONG')?.status, 'CLOSED');
  assert.equal(ledger.getPosition(PORTFOLIO_ID, 'AUSDT', 'LONG')?.stop_state, 'NONE');
  assert.ok(canceled.some((c) => c.clientOrderId === 'tw_ws_A_L_1'));

  assert.equal(ledger.getPosition(PORTFOLIO_ID, 'BUSDT', 'LONG')?.status, 'CLOSED');
  assert.equal(ledger.getPosition(PORTFOLIO_ID, 'BUSDT', 'SHORT')?.qty, 2);
  assert.equal(ledger.getPosition(PORTFOLIO_ID, 'BUSDT', 'SHORT')?.stop_state, 'ACTIVE');
  assert.equal(ledger.getPosition(PORTFOLIO_ID, 'BUSDT', 'SHORT')?.stop_price, 125); // 100 * 1.25

  assert.equal(ledger.getPosition(PORTFOLIO_ID, 'CUSDT', 'LONG')?.qty, 2);
  assert.equal(ledger.getPosition(PORTFOLIO_ID, 'CUSDT', 'LONG')?.stop_state, 'ACTIVE');
  assert.ok(canceled.some((c) => c.clientOrderId === 'tw_ws_C_L_1'));

  assert.equal(ledger.getPosition(PORTFOLIO_ID, 'DUSDT', 'LONG')?.qty, 2);
  assert.equal(ledger.getPosition(PORTFOLIO_ID, 'DUSDT', 'LONG')?.stop_price, 75.01); // 100.02 * 0.75 = 75.015 -> floor 75.01

  assert.equal(ledger.getPosition(PORTFOLIO_ID, 'EUSDT', 'LONG')?.qty, 3);
  assert.equal(ledger.getRebalanceBatch('batch_phases_1')?.phase, 'DONE');
  db.close();
});

test('allowNewEntries=false：仅允许 CLOSE / TRIM / FLIP 平旧腿，跳过 OPEN / ADD / FLIP 开新腿', async () => {
  const { db, ledger } = freshLedger();
  const { broker, created } = makeFakeBroker();

  ledger.applyFillEvent({ portfolioId: PORTFOLIO_ID, symbol: 'BUSDT', direction: 'LONG', eventType: 'OPEN', qtyDelta: 2, price: 100, createdAtMs: NOW - 1000 });
  ledger.applyFillEvent({ portfolioId: PORTFOLIO_ID, symbol: 'CUSDT', direction: 'LONG', eventType: 'OPEN', qtyDelta: 4, price: 100, createdAtMs: NOW - 1000 });

  const rebalancer = new NetRebalancer({
    broker,
    ledger,
    config: makeConfig({ postOnlyChaseSeconds: 0 }),
    portfolioId: PORTFOLIO_ID,
    clock: () => NOW,
    sleep: async () => {},
  });

  const filters = new Map([
    ['BUSDT', makeFilter('BUSDT')],
    ['CUSDT', makeFilter('CUSDT')],
    ['DUSDT', makeFilter('DUSDT')],
  ]);

  const result = await rebalancer.executeRebalanceBatch({
    batchId: 'batch_no_new_1',
    barCloseMs: NOW,
    equityUsd: 2000,
    targetWeights: { BUSDT: -0.1, CUSDT: 0.1, DUSDT: 0.1 },
    prices: { BUSDT: 100, CUSDT: 100, DUSDT: 100 },
    filters,
    universeCount: 100,
    freshnessRatio: 1,
    allowNewEntries: false,
    skipDelay: true,
  });

  const execOrders = created.filter((o) => o.type !== 'STOP_MARKET');
  assert.deepEqual(
    execOrders.map((o) => `${o.symbol}:${o.side}:${o.reduceOnly}`),
    ['BUSDT:SELL:true', 'CUSDT:SELL:true'],
  );
  assert.equal(ledger.getPosition(PORTFOLIO_ID, 'BUSDT', 'LONG')?.status, 'CLOSED');
  assert.equal(ledger.getPosition(PORTFOLIO_ID, 'BUSDT', 'SHORT'), undefined);
  assert.equal(ledger.getPosition(PORTFOLIO_ID, 'DUSDT', 'LONG'), undefined);
  assert.equal(result.phase, 'DONE');
  db.close();
});

test('risk_generation 同步抢占：延迟期间或调仓中途递增立即 ABORT，绝不再发新单', async () => {
  const { db, ledger } = freshLedger();
  const { broker, created } = makeFakeBroker({
    onCreateOrder: async (req, seq) => {
      // 第一笔单成交瞬间模拟 22% 熔断抢占 risk_generation
      if (seq === 1) {
        ledger.bumpRiskGeneration(NOW + 10);
      }
      return {
        symbol: req.symbol,
        clientOrderId: req.clientOrderId,
        exchangeOrderId: `ord_${seq}`,
        side: req.side,
        type: req.type,
        status: 'FILLED',
        origQty: req.quantity ?? 0,
        executedQty: req.quantity ?? 0,
        avgPrice: 100,
        price: 0,
        stopPrice: 0,
        reduceOnly: Boolean(req.reduceOnly),
        workingType: null,
        updateTimeMs: NOW,
      };
    },
  });

  const rebalancer = new NetRebalancer({
    broker,
    ledger,
    config: makeConfig({ postOnlyChaseSeconds: 0 }),
    portfolioId: PORTFOLIO_ID,
    clock: () => NOW,
    sleep: async () => {},
  });

  const filters = new Map([
    ['AUSDT', makeFilter('AUSDT')],
    ['BUSDT', makeFilter('BUSDT')],
    ['CUSDT', makeFilter('CUSDT')],
  ]);

  const result = await rebalancer.executeRebalanceBatch({
    batchId: 'batch_preempt_1',
    barCloseMs: NOW,
    equityUsd: 2000,
    targetWeights: { AUSDT: 0.1, BUSDT: 0.1, CUSDT: 0.1 },
    prices: { AUSDT: 100, BUSDT: 100, CUSDT: 100 },
    filters,
    universeCount: 100,
    freshnessRatio: 1,
    allowNewEntries: true,
    skipDelay: true,
  });

  assert.equal(result.aborted, true);
  assert.equal(result.phase, 'ABORTED');
  assert.equal(result.abortReason, 'RISK_GENERATION_PREEMPTED');
  assert.equal(created.length, 1, 'risk_generation 变化后严禁继续发任何后续下单或止损单');
  assert.equal(ledger.getRebalanceBatch('batch_preempt_1')?.phase, 'ABORTED');
  assert.equal(ledger.getRebalanceBatch('batch_preempt_1')?.abort_reason, 'RISK_GENERATION_PREEMPTED');
  db.close();
});

test('22% 熔断在 +4min 错峰延迟窗口内抢占：分片睡眠检测 risk_generation，立即 ABORT 不发单', async () => {
  const { db, ledger } = freshLedger();
  const { broker, created } = makeFakeBroker();
  let sleepCalls = 0;
  const rebalancer = new NetRebalancer({
    broker,
    ledger,
    config: makeConfig({ executionDelayMinutes: 4 }),
    portfolioId: PORTFOLIO_ID,
    clock: () => NOW,
    sleep: async () => {
      sleepCalls += 1;
      // 第一个 1s 分片内触发 22% 熔断抢占
      if (sleepCalls === 1) ledger.bumpRiskGeneration(NOW + 5);
    },
  });

  const result = await rebalancer.executeRebalanceBatch({
    batchId: 'batch_delay_preempt_1',
    barCloseMs: NOW,
    equityUsd: 2000,
    targetWeights: { AUSDT: 0.1 },
    prices: { AUSDT: 100 },
    filters: new Map([['AUSDT', makeFilter('AUSDT')]]),
    universeCount: 100,
    freshnessRatio: 1,
    allowNewEntries: true,
  });

  assert.equal(result.aborted, true);
  assert.equal(result.abortReason, 'RISK_GENERATION_PREEMPTED');
  assert.equal(created.length, 0, '延迟窗口内被抢占后绝不应发出任何订单');
  assert.equal(sleepCalls, 1, '分片睡眠应在第一个 1s 分片后立即发现抢占');
  assert.equal(ledger.getRebalanceBatch('batch_delay_preempt_1')?.phase, 'ABORTED');
  db.close();
});

test('微结构引擎：点差超限跳过新开、-5022 Post-Only 拒单重试、部分成交撤单查准残量再市价兜底', async () => {
  const { db, ledger } = freshLedger();
  let nowMs = NOW;
  let gtxAttempt = 0;
  let bookStep = 0;

  const { broker, created, canceled } = makeFakeBroker({
    tickers: {
      // 点差 = (101 - 100) / 100.5 = 99.5 bps > 30 bps
      WIDEUSDT: { symbol: 'WIDEUSDT', bidPrice: 100, askPrice: 101, timeMs: NOW },
      CHASEUSDT: () => {
        bookStep += 1;
        // 第 1 次查点差 / 第 1 轮 GTX：bid=100.00, ask=100.04；后续价格漂移到 100.05
        if (bookStep <= 1) return { symbol: 'CHASEUSDT', bidPrice: 100.0, askPrice: 100.04, timeMs: nowMs };
        return { symbol: 'CHASEUSDT', bidPrice: 100.05, askPrice: 100.1, timeMs: nowMs };
      },
    },
    onCreateOrder: async (req, seq) => {
      if (req.type === 'STOP_MARKET') {
        return {
          symbol: req.symbol,
          clientOrderId: req.clientOrderId,
          exchangeOrderId: `algo_${seq}`,
          side: req.side,
          type: req.type,
          status: 'NEW',
          origQty: req.quantity ?? 0,
          executedQty: 0,
          avgPrice: 0,
          price: 0,
          stopPrice: req.stopPrice ?? 0,
          reduceOnly: Boolean(req.reduceOnly),
          workingType: req.workingType ?? null,
          updateTimeMs: nowMs,
        };
      }
      if (req.type === 'LIMIT') {
        gtxAttempt += 1;
        if (gtxAttempt === 1) {
          // 首次 GTX 遇到 -5022 Post-Only 立即成交被拒
          throw new BrokerError({
            kind: 'EXCHANGE',
            code: -5022,
            httpStatus: 400,
            message: 'Due to the order could not be executed as maker, the Post Only order will be rejected.',
          });
        }
        // 第二次 GTX 挂上簿（先返回 NEW）
        return {
          symbol: req.symbol,
          clientOrderId: req.clientOrderId,
          exchangeOrderId: `gtx_${seq}`,
          side: req.side,
          type: 'LIMIT',
          status: 'NEW',
          origQty: req.quantity ?? 0,
          executedQty: 0,
          avgPrice: 0,
          price: req.price ?? 0,
          stopPrice: 0,
          reduceOnly: Boolean(req.reduceOnly),
          workingType: null,
          updateTimeMs: nowMs,
        };
      }
      // 市价兜底吃掉剩余 1.2 枚
      return {
        symbol: req.symbol,
        clientOrderId: req.clientOrderId,
        exchangeOrderId: `mkt_${seq}`,
        side: req.side,
        type: 'MARKET',
        status: 'FILLED',
        origQty: req.quantity ?? 0,
        executedQty: req.quantity ?? 0,
        avgPrice: 100.12,
        price: 0,
        stopPrice: 0,
        reduceOnly: Boolean(req.reduceOnly),
        workingType: null,
        updateTimeMs: nowMs,
      };
    },
    onQueryOrder: async (symbol, clientOrderId) => {
      // GTX 挂单在撤单前部分成交 0.8 枚（原目标 2.0 枚）
      const wasCanceled = canceled.some((c) => c.clientOrderId === clientOrderId);
      return {
        symbol,
        clientOrderId,
        exchangeOrderId: 'gtx_2',
        side: 'BUY',
        type: 'LIMIT',
        status: wasCanceled ? 'CANCELED' : 'PARTIALLY_FILLED',
        origQty: 2,
        executedQty: 0.8,
        avgPrice: 100.05,
        price: 100.05,
        stopPrice: 0,
        reduceOnly: false,
        workingType: null,
        updateTimeMs: nowMs,
      };
    },
  });

  const rebalancer = new NetRebalancer({
    broker,
    ledger,
    config: makeConfig({
      postOnlyChaseSeconds: 6,
      postOnlyRepriceIntervalMs: 3000,
      maxSpreadBps: 30,
    }),
    portfolioId: PORTFOLIO_ID,
    clock: () => nowMs,
    sleep: async (ms) => {
      nowMs += ms;
    },
  });

  const filters = new Map([
    ['WIDEUSDT', makeFilter('WIDEUSDT')],
    ['CHASEUSDT', makeFilter('CHASEUSDT')],
  ]);

  const result = await rebalancer.executeRebalanceBatch({
    batchId: 'batch_micro_1',
    barCloseMs: NOW,
    equityUsd: 2000,
    targetWeights: { WIDEUSDT: 0.1, CHASEUSDT: 0.1 },
    prices: { WIDEUSDT: 100.5, CHASEUSDT: 100 },
    filters,
    universeCount: 100,
    freshnessRatio: 1,
    allowNewEntries: true,
    skipDelay: true,
  });

  assert.equal(result.skippedSpread, 1);
  assert.ok(!created.some((o) => o.symbol === 'WIDEUSDT'), '宽点差标的不得发单');

  const chaseLeg = result.legs.find((l) => l.symbol === 'CHASEUSDT')!;
  assert.equal(chaseLeg.status, 'FILLED');
  assert.equal(chaseLeg.gtxFilledQty, 0.8);
  assert.equal(chaseLeg.marketFilledQty, 1.2);
  assert.equal(chaseLeg.filledQty, 2);

  const marketOrder = created.find((o) => o.symbol === 'CHASEUSDT' && o.type === 'MARKET')!;
  assert.equal(marketOrder.quantity, 1.2, '市价兜底只能吃掉精确残量 1.2');
  assert.ok(chaseLeg.slippageBps !== null && chaseLeg.slippageBps > 0, '买单成交高于 arrival mid 应计为正滑点');

  const execRows = ledger.listExecutionOrders('batch_micro_1');
  assert.ok(execRows.some((r) => r.status === 'REJECTED_GTX' && r.error_code === '-5022'));
  assert.ok(execRows.some((r) => r.order_type === 'MARKET' && r.filled_qty === 1.2));
  db.close();
});

test('25% 灾难止损单活状态机：先挂新再撤旧、撤旧失败保留 SUPERSEDED_PENDING_CANCEL 且支持 CLOSE_POSITION 协议', async () => {
  const { db, ledger } = freshLedger();
  const events: string[] = [];
  let failNextCancel = false;

  const { broker, created } = makeFakeBroker({
    onCreateOrder: async (req, seq) => {
      events.push(`CREATE:${req.clientOrderId}`);
      return {
        symbol: req.symbol,
        clientOrderId: req.clientOrderId,
        exchangeOrderId: `algo_${seq}`,
        side: req.side,
        type: req.type,
        status: 'NEW',
        origQty: req.quantity ?? 0,
        executedQty: 0,
        avgPrice: 0,
        price: 0,
        stopPrice: req.stopPrice ?? 0,
        reduceOnly: Boolean(req.reduceOnly),
        workingType: req.workingType ?? null,
        updateTimeMs: NOW,
      };
    },
    onCancelOrder: async (_symbol, clientOrderId) => {
      events.push(`CANCEL:${clientOrderId}`);
      if (failNextCancel) {
        failNextCancel = false;
        throw new BrokerError({ kind: 'TIMEOUT', message: 'cancel timeout' });
      }
    },
  });

  const rebalancer = new NetRebalancer({
    broker,
    ledger,
    config: makeConfig({ stopProtocol: 'EXPLICIT_QTY', catastrophicStopPct: 0.25 }),
    portfolioId: PORTFOLIO_ID,
    clock: () => NOW,
  });

  const filter = makeFilter('ETHUSDT');
  // 1. 开仓 2 ETH @ 2000 → 挂新止损 rev=1 @ 1500
  ledger.applyFillEvent({ portfolioId: PORTFOLIO_ID, symbol: 'ETHUSDT', direction: 'LONG', eventType: 'OPEN', qtyDelta: 2, price: 2000, createdAtMs: NOW });
  const s1 = await rebalancer.syncCatastrophicStop('ETHUSDT', 'LONG', filter);
  assert.equal(s1.status, 'ACTIVE');
  assert.equal(s1.stopPrice, 1500);
  const id1 = s1.activeStopClientId!;

  // 2. 加仓 2 ETH @ 2400 → 均价 2200 → 新止损 rev=2 @ 1650，顺序必为先 CREATE rev=2 再 CANCEL rev=1
  events.length = 0;
  ledger.applyFillEvent({ portfolioId: PORTFOLIO_ID, symbol: 'ETHUSDT', direction: 'LONG', eventType: 'ADD', qtyDelta: 2, price: 2400, createdAtMs: NOW + 1 });
  const s2 = await rebalancer.syncCatastrophicStop('ETHUSDT', 'LONG', filter);
  assert.equal(s2.status, 'ACTIVE');
  assert.equal(s2.stopPrice, 1650);
  const id2 = s2.activeStopClientId!;
  assert.deepEqual(events, [`CREATE:${id2}`, `CANCEL:${id1}`]);
  const posAfterS2 = ledger.getPosition(PORTFOLIO_ID, 'ETHUSDT', 'LONG')!;
  assert.equal(posAfterS2.stop_state, 'ACTIVE');
  assert.equal(posAfterS2.active_stop_client_id, id2);
  assert.equal(posAfterS2.superseded_stop_client_id, null);

  // 3. 减仓 1 ETH → 新止损 rev=3，模拟撤旧单 rev=2 失败 → 必须保留 active=rev3 且 superseded=rev2 (SUPERSEDED_PENDING_CANCEL)
  failNextCancel = true;
  ledger.applyFillEvent({ portfolioId: PORTFOLIO_ID, symbol: 'ETHUSDT', direction: 'LONG', eventType: 'TRIM', qtyDelta: -1, price: 2300, createdAtMs: NOW + 2 });
  const s3 = await rebalancer.syncCatastrophicStop('ETHUSDT', 'LONG', filter);
  assert.equal(s3.status, 'SUPERSEDED_PENDING_CANCEL');
  const id3 = s3.activeStopClientId!;
  const posAfterS3 = ledger.getPosition(PORTFOLIO_ID, 'ETHUSDT', 'LONG')!;
  assert.equal(posAfterS3.stop_state, 'SUPERSEDED_PENDING_CANCEL');
  assert.equal(posAfterS3.active_stop_client_id, id3, '新止损必须保持 ACTIVE 保护');
  assert.equal(posAfterS3.superseded_stop_client_id, id2, '旧止损必须记录到 superseded 供 Reconciler 收敛');

  // 4. 验证 CLOSE_POSITION 协议模式：只发 closePosition=true，不发 quantity 与 reduceOnly
  const cpRebalancer = new NetRebalancer({
    broker,
    ledger,
    config: makeConfig({ stopProtocol: 'CLOSE_POSITION', catastrophicStopPct: 0.25 }),
    portfolioId: PORTFOLIO_ID,
    clock: () => NOW,
  });
  ledger.applyFillEvent({ portfolioId: PORTFOLIO_ID, symbol: 'SOLUSDT', direction: 'SHORT', eventType: 'OPEN', qtyDelta: 10, price: 100, createdAtMs: NOW + 3 });
  const s4 = await cpRebalancer.syncCatastrophicStop('SOLUSDT', 'SHORT', makeFilter('SOLUSDT'));
  assert.equal(s4.status, 'ACTIVE');
  assert.equal(s4.stopPrice, 125);
  const lastReq = created.at(-1)!;
  assert.equal(lastReq.closePosition, true);
  assert.equal(lastReq.quantity, undefined);
  assert.equal(lastReq.reduceOnly, undefined);
  assert.equal(lastReq.workingType, 'MARK_PRICE');
  assert.equal(lastReq.priceProtect, true);
  db.close();
});

test('并发槽位上限：达到 maxConcurrentPositions 时跳过新 OPEN，但允许既有持仓 ADD', async () => {
  const { db, ledger } = freshLedger();
  const { broker, created } = makeFakeBroker();

  ledger.applyFillEvent({ portfolioId: PORTFOLIO_ID, symbol: 'AUSDT', direction: 'LONG', eventType: 'OPEN', qtyDelta: 1, price: 100, createdAtMs: NOW - 1000 });
  ledger.applyFillEvent({ portfolioId: PORTFOLIO_ID, symbol: 'BUSDT', direction: 'LONG', eventType: 'OPEN', qtyDelta: 1, price: 100, createdAtMs: NOW - 1000 });

  const rebalancer = new NetRebalancer({
    broker,
    ledger,
    config: makeConfig({ postOnlyChaseSeconds: 0 }),
    portfolioId: PORTFOLIO_ID,
    maxConcurrentPositions: 2,
    clock: () => NOW,
  });

  const filters = new Map([
    ['AUSDT', makeFilter('AUSDT')],
    ['BUSDT', makeFilter('BUSDT')],
    ['CUSDT', makeFilter('CUSDT')],
  ]);

  const result = await rebalancer.executeRebalanceBatch({
    batchId: 'batch_slots_1',
    barCloseMs: NOW,
    equityUsd: 2000,
    targetWeights: { AUSDT: 0.15, BUSDT: 0.05, CUSDT: 0.1 }, // A=ADD, B=保持, C=新OPEN(超槽位)
    prices: { AUSDT: 100, BUSDT: 100, CUSDT: 100 },
    filters,
    universeCount: 100,
    freshnessRatio: 1,
    allowNewEntries: true,
    skipDelay: true,
  });

  assert.equal(ledger.getPosition(PORTFOLIO_ID, 'AUSDT', 'LONG')?.qty, 3);
  assert.equal(ledger.getPosition(PORTFOLIO_ID, 'CUSDT', 'LONG'), undefined);
  const cLeg = result.legs.find((l) => l.symbol === 'CUSDT')!;
  assert.equal(cLeg.status, 'SKIPPED');
  assert.match(cLeg.reason ?? '', /MAX_CONCURRENT_POSITIONS/);
  assert.ok(!created.some((o) => o.symbol === 'CUSDT'));
  db.close();
});

test('真实手续费：userTrades 可用时用实际 commission 覆盖配置费率估算', async () => {
  const { db, ledger } = freshLedger();
  const { broker, created } = makeFakeBroker();
  // 每个已提交子单返回 0.25 USDT 手续费；预估费率下 200U 名义只会计 0.15U
  broker.getUserTrades = async (): Promise<UserTrade[]> =>
    created.map((request) => ({
      symbol: request.symbol,
      tradeId: `t_${request.clientOrderId}`,
      orderId: `ex_${request.clientOrderId}`,
      clientOrderId: request.clientOrderId,
      side: request.side,
      price: 100,
      qty: request.quantity ?? 0,
      quoteQty: (request.quantity ?? 0) * 100,
      commission: 0.25,
      commissionAsset: 'USDT',
      realizedPnl: 0,
      timeMs: NOW,
      isMaker: false,
    }));

  const rebalancer = new NetRebalancer({
    broker,
    ledger,
    config: makeConfig({ postOnlyChaseSeconds: 0 }),
    portfolioId: PORTFOLIO_ID,
    clock: () => NOW,
    sleep: async () => {},
    feeRateOneWayPct: 0.00075,
  });

  const result = await rebalancer.executeRebalanceBatch({
    batchId: 'batch_fee_1',
    barCloseMs: NOW,
    equityUsd: 2000,
    targetWeights: { AUSDT: 0.1 },
    prices: { AUSDT: 100 },
    filters: new Map([['AUSDT', makeFilter('AUSDT')]]),
    universeCount: 100,
    freshnessRatio: 1,
    allowNewEntries: true,
    skipDelay: true,
  });

  assert.equal(result.executedOrders, 1);
  const event = ledger.listPositionEvents(PORTFOLIO_ID).find((item) => item.event_type === 'OPEN');
  assert.ok(event);
  assert.ok(Math.abs(event!.fee_usd - 0.25) < 1e-9, `实际手续费应为 0.25，实际 ${event!.fee_usd}`);
  db.close();
});

test('真实手续费：userTrades 不可用时退回单边费率估算', async () => {
  const { db, ledger } = freshLedger();
  const { broker } = makeFakeBroker();
  const rebalancer = new NetRebalancer({
    broker,
    ledger,
    config: makeConfig({ postOnlyChaseSeconds: 0 }),
    portfolioId: PORTFOLIO_ID,
    clock: () => NOW,
    sleep: async () => {},
    feeRateOneWayPct: 0.00075,
  });
  await rebalancer.executeRebalanceBatch({
    batchId: 'batch_fee_2',
    barCloseMs: NOW,
    equityUsd: 2000,
    targetWeights: { AUSDT: 0.1 },
    prices: { AUSDT: 100 },
    filters: new Map([['AUSDT', makeFilter('AUSDT')]]),
    universeCount: 100,
    freshnessRatio: 1,
    allowNewEntries: true,
    skipDelay: true,
  });
  const event = ledger.listPositionEvents(PORTFOLIO_ID).find((item) => item.event_type === 'OPEN');
  assert.ok(event);
  assert.ok(
    Math.abs(event!.fee_usd - 0.15003) < 1e-6,
    `估算手续费应约为 200.04*0.00075=0.15003，实际 ${event!.fee_usd}`,
  );
  db.close();
});
