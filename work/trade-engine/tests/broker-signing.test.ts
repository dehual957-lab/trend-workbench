import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';

import { BinanceFuturesBroker, normalizeOrder, parseSymbolFilters } from '../src/brokers/binance-futures.ts';
import { BrokerError, isUnknownOutcomeError } from '../src/brokers/types.ts';
import { MockBinanceServer } from './support/mock-binance-server.ts';

const SECRET = 'test-secret';

async function withMock(run: (mock: MockBinanceServer, broker: BinanceFuturesBroker) => Promise<void>): Promise<void> {
  const mock = new MockBinanceServer({ secret: SECRET });
  const port = await mock.start();
  const broker = new BinanceFuturesBroker({
    apiKey: 'test-key',
    apiSecret: SECRET,
    baseUrl: `http://127.0.0.1:${port}`,
    mode: 'PAPER',
    timeoutMs: 1200,
  });
  try {
    await run(mock, broker);
  } finally {
    await mock.stop();
  }
}

test('HMAC 签名：与手工计算的 sha256(secret, query) 完全一致', () => {
  const broker = new BinanceFuturesBroker({
    apiKey: 'k',
    apiSecret: SECRET,
    baseUrl: 'http://127.0.0.1:1',
    mode: 'PAPER',
  });
  const query = 'symbol=ETHUSDT&side=BUY&type=MARKET&quantity=0.043&timestamp=1764400000000';
  const expected = crypto.createHmac('sha256', SECRET).update(query).digest('hex');
  assert.equal(broker.sign(query), expected);
  assert.match(expected, /^[0-9a-f]{64}$/);
});

test('exchangeInfo → 过滤器解析（tickSize/stepSize/minQty/minNotional）', async () => {
  await withMock(async (_mock, broker) => {
    const filters = await broker.getSymbolFilters(['ETHUSDT', 'SOLUSDT']);
    const eth = filters.get('ETHUSDT')!;
    assert.equal(eth.tickSize, 0.01);
    assert.equal(eth.stepSize, 0.001);
    assert.equal(eth.minQty, 0.001);
    assert.equal(eth.minNotional, 20);
    assert.equal(eth.status, 'TRADING');
    await assert.rejects(() => broker.getSymbolFilters(['NOPEUSDT']), /exchangeInfo 未返回这些标的/);
  });
});

test('parseSymbolFilters / normalizeOrder 对 Binance 原始字节的解释', () => {
  const filters = parseSymbolFilters({
    symbol: 'BTCUSDT',
    pricePrecision: 1,
    quantityPrecision: 3,
    status: 'TRADING',
    filters: [
      { filterType: 'PRICE_FILTER', tickSize: '0.10' },
      { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' },
      { filterType: 'MIN_NOTIONAL', notional: '100' },
    ],
  });
  assert.equal(filters.tickSize, 0.1);
  assert.equal(filters.minNotional, 100);
  const order = normalizeOrder({
    symbol: 'ETHUSDT',
    clientOrderId: 'tw_ETHUSDT_1_L',
    orderId: 42,
    side: 'BUY',
    type: 'MARKET',
    status: 'FILLED',
    origQty: '0.043',
    executedQty: '0.043',
    avgPrice: '3472.21',
    price: '0.00',
    stopPrice: '0.00',
    reduceOnly: false,
    updateTime: 123,
  });
  assert.equal(order.exchangeOrderId, '42');
  assert.equal(order.executedQty, 0.043);
  assert.equal(order.avgPrice, 3472.21);
});

test('下单与查单闭环：MARKET 成交、未知订单返回 null', async () => {
  await withMock(async (mock, broker) => {
    await broker.syncTime();
    const order = await broker.createOrder({
      symbol: 'ETHUSDT',
      side: 'BUY',
      type: 'MARKET',
      quantity: 0.05,
      clientOrderId: 'tw_ETHUSDT_1000_L',
    });
    assert.equal(order.status, 'FILLED');
    assert.equal(order.executedQty, 0.05);
    const found = await broker.queryOrder('ETHUSDT', 'tw_ETHUSDT_1000_L');
    assert.ok(found);
    assert.equal(found!.clientOrderId, 'tw_ETHUSDT_1000_L');
    assert.equal(await broker.queryOrder('ETHUSDT', 'does-not-exist'), null, '-2013 应返回 null 而不是抛错');
    assert.equal(mock.snapshot().positions[0]?.positionAmt, 0.05);
  });
});

test('签名错误 → 明确报错而不是静默通过', async () => {
  const mock = new MockBinanceServer({ secret: SECRET });
  const port = await mock.start();
  const wrong = new BinanceFuturesBroker({
    apiKey: 'test-key',
    apiSecret: 'wrong-secret',
    baseUrl: `http://127.0.0.1:${port}`,
    mode: 'PAPER',
  });
  try {
    await assert.rejects(
      () => wrong.createOrder({ symbol: 'ETHUSDT', side: 'BUY', type: 'MARKET', quantity: 0.05, clientOrderId: 'x1' }),
      (error: unknown) => {
        assert.ok(error instanceof BrokerError);
        assert.equal(error.code, -1022);
        assert.equal(error.isUnknownOutcome, false);
        return true;
      },
    );
  } finally {
    await mock.stop();
  }
});

test('429 / 502 / 超时 的归类决定「能否重试」', async () => {
  await withMock(async (mock, broker) => {
    mock.setFault('/fapi/v1/order', { kind: 'http429', remaining: 1 });
    await assert.rejects(
      () => broker.createOrder({ symbol: 'ETHUSDT', side: 'BUY', type: 'MARKET', quantity: 0.05, clientOrderId: 'r429' }),
      (error: unknown) => {
        assert.ok(error instanceof BrokerError);
        assert.equal(error.kind, 'RATE_LIMIT');
        assert.equal(error.isUnknownOutcome, false, '429 明确未成单，可以重试');
        return true;
      },
    );

    mock.setFault('/fapi/v1/order', { kind: 'http502', remaining: 1 });
    await assert.rejects(
      () => broker.createOrder({ symbol: 'ETHUSDT', side: 'BUY', type: 'MARKET', quantity: 0.05, clientOrderId: 'r502' }),
      (error: unknown) => {
        assert.ok(error instanceof BrokerError);
        assert.equal(error.kind, 'SERVER');
        assert.equal(isUnknownOutcomeError(error), true, '502 结果未知，必须先查单');
        return true;
      },
    );

    mock.setFault('/fapi/v1/order', { kind: 'timeout', remaining: 1 });
    await assert.rejects(
      () => broker.createOrder({ symbol: 'ETHUSDT', side: 'BUY', type: 'MARKET', quantity: 0.05, clientOrderId: 'rtimeout' }),
      (error: unknown) => {
        assert.ok(error instanceof BrokerError);
        assert.equal(error.kind, 'TIMEOUT');
        assert.equal(isUnknownOutcomeError(error), true);
        return true;
      },
    );
  });
});

test('reduceOnly 超过持仓被交易所拒绝（防反手的第一道防线）', async () => {
  await withMock(async (_mock, broker) => {
    await broker.createOrder({ symbol: 'ETHUSDT', side: 'BUY', type: 'MARKET', quantity: 0.05, clientOrderId: 'open1' });
    await assert.rejects(
      () =>
        broker.createOrder({
          symbol: 'ETHUSDT',
          side: 'SELL',
          type: 'MARKET',
          quantity: 0.06,
          clientOrderId: 'too-much',
          reduceOnly: true,
        }),
      (error: unknown) => {
        assert.ok(error instanceof BrokerError);
        assert.equal(error.code, -2022);
        return true;
      },
    );
  });
});

test('账户 / 持仓 / 挂单 / 撤单 端点全部可用', async () => {
  await withMock(async (_mock, broker) => {
    const account = await broker.getAccount();
    assert.ok(account.totalEquityUsd > 0);
    const positionMode = await broker.ensurePositionModeOneWay();
    assert.equal(positionMode.mode, 'ONE_WAY');
    const again = await broker.ensurePositionModeOneWay();
    assert.equal(again.changed, false, '已经是单向持仓时不应重复设置');
    const margin = await broker.ensureIsolated('ETHUSDT');
    assert.equal(margin.changed, false, '-4046 表示无需变更');
    const leverage = await broker.ensureLeverage('ETHUSDT', 1);
    assert.equal(leverage.leverage, 1);

    await broker.createOrder({ symbol: 'ETHUSDT', side: 'BUY', type: 'MARKET', quantity: 0.05, clientOrderId: 'e1' });
    await broker.createOrder({
      symbol: 'ETHUSDT',
      side: 'SELL',
      type: 'STOP_MARKET',
      quantity: 0.05,
      clientOrderId: 'sl1',
      reduceOnly: true,
      stopPrice: 3300,
      workingType: 'MARK_PRICE',
    });
    const open = await broker.getOpenOrders();
    assert.equal(open.length, 1);
    assert.equal(open[0]!.reduceOnly, true);
    assert.equal(open[0]!.workingType, 'MARK_PRICE');
    await broker.cancelOrder('ETHUSDT', 'sl1');
    assert.equal((await broker.getOpenOrders()).length, 0);
    assert.equal((await broker.getPositions()).filter((position) => position.positionAmt !== 0).length, 1);
  });
});

test('K 线：最后一根标记未闭合，其余 closed=true', async () => {
  await withMock(async (_mock, broker) => {
    const klines = await broker.getKlines('ETHUSDT', '1h', 5);
    assert.equal(klines.length, 6);
    assert.equal(klines.at(-1)!.closed, false);
    assert.ok(klines.slice(0, 5).every((bar) => bar.closed === true));
    assert.ok(klines.every((bar) => bar.high >= Math.max(bar.open, bar.close) && bar.low <= Math.min(bar.open, bar.close)));
  });
});

test('提现权限探测在 testnet/mock 环境下明确返回不可用（而不是假装通过）', async () => {
  await withMock(async (_mock, broker) => {
    const restrictions = await broker.getApiRestrictions();
    assert.equal(restrictions.available, false);
    if (!restrictions.available) assert.match(restrictions.reason, /不可用/);
  });
});
