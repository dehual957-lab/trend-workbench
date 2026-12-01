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

test('measureClockOffset：扣除 RTT 的一半，避免把网络延迟算进时钟偏差', async () => {
  const times = [1_000, 1_100];
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ serverTime: 1_100 }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  const broker = new BinanceFuturesBroker({
    apiKey: 'k',
    apiSecret: SECRET,
    baseUrl: 'https://example.invalid',
    mode: 'PAPER',
    fetchImpl,
    now: () => times.shift() ?? 1_100,
  });
  const measured = await broker.measureClockOffset();
  assert.deepEqual(measured, { offsetMs: 50, rttMs: 100 });
  assert.equal(broker.currentTimeOffsetMs, 50);
});

test('getUserTrades / getIncome：签名请求参数与字段归一化', async () => {
  const urls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    if (url.includes('/fapi/v1/userTrades')) {
      return new Response(
        JSON.stringify([
          {
            symbol: 'ETHUSDT',
            id: 7,
            orderId: 9,
            clientOrderId: 'tw_ETHUSDT_1_L',
            side: 'BUY',
            price: '100.5',
            qty: '0.5',
            quoteQty: '50.25',
            commission: '0.0201',
            commissionAsset: 'USDT',
            realizedPnl: '0',
            time: 1_764_403_200_000,
            maker: false,
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('/fapi/v1/income')) {
      return new Response(
        JSON.stringify([
          {
            symbol: 'ETHUSDT',
            incomeType: 'FUNDING_FEE',
            income: '-0.03',
            asset: 'USDT',
            time: 1_764_403_200_000,
            tranId: 42,
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('/fapi/v1/positionSide/dual')) {
      return new Response(JSON.stringify({ dualSidePosition: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const broker = new BinanceFuturesBroker({
    apiKey: 'k',
    apiSecret: SECRET,
    baseUrl: 'https://example.invalid',
    mode: 'PAPER',
    fetchImpl,
    now: () => 1_764_403_300_000,
  });

  const trades = await broker.getUserTrades('ETHUSDT', { startTimeMs: 1, endTimeMs: 2, limit: 50 });
  assert.equal(trades.length, 1);
  assert.equal(trades[0]!.commission, 0.0201);
  assert.equal(trades[0]!.commissionAsset, 'USDT');
  assert.equal(trades[0]!.clientOrderId, 'tw_ETHUSDT_1_L');
  assert.match(urls[0]!, /symbol=ETHUSDT/);
  assert.match(urls[0]!, /startTime=1/);
  assert.match(urls[0]!, /endTime=2/);
  assert.match(urls[0]!, /limit=50/);
  assert.match(urls[0]!, /signature=[0-9a-f]{64}/);

  const income = await broker.getIncome({ symbol: 'ETHUSDT', incomeType: 'FUNDING_FEE', startTimeMs: 1, endTimeMs: 2 });
  assert.equal(income[0]!.income, -0.03);
  assert.equal(income[0]!.incomeType, 'FUNDING_FEE');
  assert.match(urls[1]!, /incomeType=FUNDING_FEE/);

  assert.equal(await broker.getPositionMode(), 'HEDGE');
});

test('queryOrder：actualOrderId 兼容字符串/数字，且 "0" 视为未触发', async () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const seen: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    seen.push(url);
    if (url.includes('origClientOrderId')) return new Response(JSON.stringify({ code: -2013, msg: 'Order does not exist.' }), { status: 400 });
    if (url.includes('clientAlgoId=tw_num')) return json({ algoId: 7, clientAlgoId: 'tw_num', orderType: 'STOP_MARKET', algoStatus: 'TRIGGERED', quantity: '1', actualQty: '0', triggerPrice: '90', actualOrderId: 12345 });
    if (url.includes('clientAlgoId=tw_zero')) return json({ algoId: 8, clientAlgoId: 'tw_zero', orderType: 'STOP_MARKET', algoStatus: 'NEW', quantity: '1', actualQty: '0', triggerPrice: '90', actualOrderId: '0' });
    if (url.includes('orderId=12345')) return json({ orderId: 12345, clientOrderId: 'tw_num', status: 'FILLED', executedQty: '1', avgPrice: '91' });
    return new Response('nope', { status: 404 });
  }) as typeof fetch;
  const broker = new BinanceFuturesBroker({ apiKey: 'k', apiSecret: SECRET, baseUrl: 'https://example.invalid', mode: 'PAPER', fetchImpl });

  const numeric = await broker.queryOrder('SOLUSDT', 'tw_num');
  assert.equal(numeric!.exchangeOrderId, '12345');
  assert.equal(numeric!.status, 'FILLED');
  assert.equal(numeric!.executedQty, 1);
  assert.ok(seen.some((url) => url.includes('orderId=12345')));

  const zero = await broker.queryOrder('SOLUSDT', 'tw_zero');
  assert.equal(zero!.exchangeOrderId, '8', 'actualOrderId=0 时返回 algo 本身，不应回查普通订单');
});

test('cancelOrder：-2014 不得被当作「已撤销」吞掉', async () => {
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ code: -2014, msg: 'API-key format invalid.' }), { status: 401 })) as typeof fetch;
  const broker = new BinanceFuturesBroker({ apiKey: 'bad key', apiSecret: SECRET, baseUrl: 'https://example.invalid', mode: 'PAPER', fetchImpl });
  await assert.rejects(() => broker.cancelOrder('SOLUSDT', 'tw_x'), (error: unknown) => {
    assert.ok(error instanceof BrokerError);
    assert.equal((error as BrokerError).code, -2014);
    return true;
  });
});

test('getOpenAlgoOrders：404 与 -2013 必须抛出异常（禁止静默返回空列表诱发对账误强平）', async () => {
  const fetch404 = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/fapi/v1/openOrders')) return new Response(JSON.stringify([]), { status: 200 });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  const broker404 = new BinanceFuturesBroker({ apiKey: 'k', apiSecret: SECRET, baseUrl: 'https://example.invalid', mode: 'LIVE', fetchImpl: fetch404 });
  await assert.rejects(() => broker404.getOpenOrders('SOLUSDT'), (error: unknown) => {
    assert.ok(error instanceof BrokerError);
    assert.equal((error as BrokerError).httpStatus, 404);
    return true;
  });

  const fetch2013 = (async () =>
    new Response(JSON.stringify({ code: -2013, msg: 'Order does not exist.' }), { status: 400 })) as typeof fetch;
  const broker2013 = new BinanceFuturesBroker({ apiKey: 'k', apiSecret: SECRET, baseUrl: 'https://example.invalid', mode: 'LIVE', fetchImpl: fetch2013 });
  await assert.rejects(() => broker2013.getOpenAlgoOrders('SOLUSDT'), (error: unknown) => {
    assert.ok(error instanceof BrokerError);
    assert.equal((error as BrokerError).code, -2013);
    return true;
  });
});

test('getKlines：按交易所校正时钟 (now + timeOffsetMs) 判定 closed，避免本机时钟偏快导致误判已收盘', async () => {
  const localNowMs = 1_764_500_005_000;
  const serverTimeMs = localNowMs - 5_000; // 本机比交易所快 5s -> timeOffsetMs = -5000
  const barOpenMs = 1_764_496_400_000;
  // 该 K 线 closeTime 落后本机 2s，但仍在交易所时间之后 3s -> 必须判定为未闭合 (closed=false)
  const barCloseMs = localNowMs - 2_000;
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/fapi/v1/time')) {
      return new Response(JSON.stringify({ serverTime: serverTimeMs }), { status: 200 });
    }
    if (url.includes('/fapi/v1/klines')) {
      return new Response(
        JSON.stringify([[barOpenMs, '100', '105', '99', '104', '1000', barCloseMs, '100000', 10, '550']]),
        { status: 200 },
      );
    }
    return new Response('nope', { status: 404 });
  }) as typeof fetch;

  const broker = new BinanceFuturesBroker({
    apiKey: 'k',
    apiSecret: SECRET,
    baseUrl: 'https://example.invalid',
    mode: 'PAPER',
    fetchImpl,
    now: () => localNowMs,
  });
  await broker.syncTime();
  assert.equal(broker.currentTimeOffsetMs, -5_000);
  const klines = await broker.getKlines('ETHUSDT', '1h', 1);
  assert.equal(klines.length, 1);
  assert.equal(klines[0]!.closed, false, '本机时钟偏快时不得把交易所尚未收盘的 K 线误标为 closed=true');
});
