import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BinanceFuturesBroker,
  BinanceRequestScheduler,
  estimateEndpointWeight,
  parseSymbolFilters,
} from '../src/brokers/binance-futures.ts';
import { BrokerError } from '../src/brokers/types.ts';

const SECRET = 'wide-protocol-secret';

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

test('Kline.quoteVolume：数组 row[7] 与对象 quoteVolume / quote_volume 均正确解析', async () => {
  let call = 0;
  const fetchImpl = (async () => {
    call += 1;
    if (call === 1) {
      return jsonRes([
        [1_700_000_000_000, '100', '110', '95', '105', '250', 1_700_014_399_999, '26250.5', 42, '120'],
      ]);
    }
    return jsonRes([
      {
        openTime: 1_700_000_000_000,
        open: '100',
        high: '105',
        low: '99',
        close: '102',
        volume: '10',
        closeTime: 1_700_014_399_999,
        quoteVolume: '1020.25',
      },
      {
        open_time: 1_700_014_400_000,
        open: '102',
        high: '108',
        low: '101',
        close: '104',
        volume: '20',
        closeTime: 1_700_028_799_999,
        quote_volume: '2080.75',
      },
    ]);
  }) as typeof fetch;

  const broker = new BinanceFuturesBroker({
    apiKey: 'k',
    apiSecret: SECRET,
    baseUrl: 'https://example.invalid',
    mode: 'PAPER',
    fetchImpl,
    now: () => 1_700_100_000_000,
  });

  const arrBars = await broker.getKlines('BTCUSDT', '4h', 1);
  assert.equal(arrBars.length, 1);
  assert.equal(arrBars[0]!.quoteVolume, 26250.5);
  assert.equal(arrBars[0]!.takerBuyVolume, 120);
  assert.equal(arrBars[0]!.closed, true);

  const objBars = await broker.getKlines('BTCUSDT', '4h', 2);
  assert.equal(objBars.length, 2);
  assert.equal(objBars[0]!.quoteVolume, 1020.25);
  assert.equal(objBars[1]!.quoteVolume, 2080.75);
});

test('parseSymbolFilters / getAllSymbolFilters / get24hrTickers：完整解析合约元信息与 24h 行情', async () => {
  const f1 = parseSymbolFilters({
    symbol: 'ETHUSDT',
    pricePrecision: 2,
    quantityPrecision: 3,
    status: 'TRADING',
    deliveryDate: 4_133_404_800_000,
    contractType: 'PERPETUAL',
    quoteAsset: 'USDT',
    filters: [
      { filterType: 'PRICE_FILTER', tickSize: '0.01' },
      { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' },
      { filterType: 'MIN_NOTIONAL', notional: '20' },
    ],
  });
  assert.equal(f1.deliveryDate, 4_133_404_800_000);
  assert.equal(f1.contractType, 'PERPETUAL');
  assert.equal(f1.quoteAsset, 'USDT');

  const f2 = parseSymbolFilters({
    symbol: 'OLDUSDT',
    pricePrecision: 2,
    quantityPrecision: 1,
    status: 'SETTLING',
    deliveryDate: 0,
    filters: [],
  });
  assert.equal(f2.deliveryDate, null);

  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/fapi/v1/exchangeInfo')) {
      return jsonRes({
        symbols: [
          {
            symbol: 'BTCUSDT',
            pricePrecision: 1,
            quantityPrecision: 3,
            status: 'TRADING',
            deliveryDate: 4_133_404_800_000,
            contractType: 'PERPETUAL',
            quoteAsset: 'USDT',
            filters: [
              { filterType: 'PRICE_FILTER', tickSize: '0.1' },
              { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' },
              { filterType: 'MIN_NOTIONAL', notional: '100' },
            ],
          },
          {
            symbol: 'ETHUSDC',
            pricePrecision: 2,
            quantityPrecision: 3,
            status: 'TRADING',
            deliveryDate: 4_133_404_800_000,
            contractType: 'PERPETUAL',
            quoteAsset: 'USDC',
            filters: [],
          },
        ],
      });
    }
    if (url.includes('/fapi/v1/ticker/24hr')) {
      return jsonRes([
        { symbol: 'BTCUSDT', quoteVolume: '5000000000.5', lastPrice: '90000.1', count: 123456 },
        { symbol: 'ETHUSDT', quoteVolume: '2500000000', lastPrice: '3200.5' },
      ]);
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const broker = new BinanceFuturesBroker({
    apiKey: 'k',
    apiSecret: SECRET,
    baseUrl: 'https://example.invalid',
    mode: 'PAPER',
    fetchImpl,
  });

  const allFilters = await broker.getAllSymbolFilters();
  assert.equal(allFilters.size, 2);
  assert.equal(allFilters.get('BTCUSDT')?.quoteAsset, 'USDT');
  assert.equal(allFilters.get('ETHUSDC')?.quoteAsset, 'USDC');

  const tickers = await broker.get24hrTickers();
  assert.equal(tickers.length, 2);
  assert.deepEqual(tickers[0], {
    symbol: 'BTCUSDT',
    quoteVolume: 5_000_000_000.5,
    lastPrice: 90_000.1,
    count: 123456,
  });
  assert.deepEqual(tickers[1], {
    symbol: 'ETHUSDT',
    quoteVolume: 2_500_000_000,
    lastPrice: 3200.5,
  });
});

test('CreateOrderRequest 协议校验：GTX、closePosition 与 quantity/reduceOnly 互斥 fail-closed', async () => {
  const captured: Array<{ method: string; url: URL }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    captured.push({ method: init?.method ?? 'GET', url });
    if (url.pathname.endsWith('/fapi/v1/order')) {
      return jsonRes({
        symbol: url.searchParams.get('symbol'),
        clientOrderId: url.searchParams.get('newClientOrderId'),
        orderId: 101,
        side: url.searchParams.get('side'),
        type: url.searchParams.get('type'),
        status: 'NEW',
        origQty: url.searchParams.get('quantity'),
        executedQty: '0',
        avgPrice: '0',
        price: url.searchParams.get('price') ?? '0',
      });
    }
    if (url.pathname.endsWith('/fapi/v1/algoOrder')) {
      return jsonRes({
        symbol: url.searchParams.get('symbol'),
        clientAlgoId: url.searchParams.get('clientAlgoId'),
        algoId: 9001,
        side: url.searchParams.get('side'),
        orderType: url.searchParams.get('type'),
        algoStatus: 'NEW',
        quantity: url.searchParams.get('quantity') ?? '0',
        actualQty: '0',
        triggerPrice: url.searchParams.get('triggerPrice') ?? '0',
        reduceOnly: url.searchParams.get('reduceOnly') === 'true',
        workingType: url.searchParams.get('workingType'),
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const broker = new BinanceFuturesBroker({
    apiKey: 'k',
    apiSecret: SECRET,
    baseUrl: 'https://example.invalid',
    mode: 'PAPER',
    fetchImpl,
  });

  // 1. LIMIT + GTX 与默认 GTC
  await broker.createOrder({
    symbol: 'ETHUSDT',
    side: 'BUY',
    type: 'LIMIT',
    timeInForce: 'GTX',
    price: 3000,
    quantity: 0.1,
    clientOrderId: 'tw_wb_b1_ETH_1',
  });
  assert.equal(captured.at(-1)!.url.searchParams.get('timeInForce'), 'GTX');

  await broker.createOrder({
    symbol: 'ETHUSDT',
    side: 'BUY',
    type: 'LIMIT',
    price: 3000,
    quantity: 0.1,
    clientOrderId: 'tw_wb_b1_ETH_2',
  });
  assert.equal(captured.at(-1)!.url.searchParams.get('timeInForce'), 'GTC');

  // 2. closePosition 用在非条件单（MARKET / LIMIT）上必须直接抛出 BrokerError，不发网络请求
  const beforeInvalidCount = captured.length;
  await assert.rejects(
    () =>
      broker.createOrder({
        symbol: 'ETHUSDT',
        side: 'SELL',
        type: 'MARKET',
        closePosition: true,
        clientOrderId: 'bad_mkt_cp',
      }),
    (err: unknown) => err instanceof BrokerError && err.kind === 'EXCHANGE',
  );
  await assert.rejects(
    () =>
      broker.createOrder({
        symbol: 'ETHUSDT',
        side: 'SELL',
        type: 'LIMIT',
        price: 3000,
        closePosition: true,
        clientOrderId: 'bad_lmt_cp',
      }),
    (err: unknown) => err instanceof BrokerError && err.kind === 'EXCHANGE',
  );
  assert.equal(captured.length, beforeInvalidCount, '非法非条件单 closePosition 不得发出 HTTP 请求');

  // 3. 条件单 closePosition=true 互斥校验（禁止同时传 reduceOnly=true 或 quantity>0）
  await assert.rejects(
    () =>
      broker.createOrder({
        symbol: 'ETHUSDT',
        side: 'SELL',
        type: 'STOP_MARKET',
        closePosition: true,
        reduceOnly: true,
        stopPrice: 2250,
        clientOrderId: 'bad_algo_ro',
      }),
    (err: unknown) => err instanceof BrokerError && err.kind === 'EXCHANGE',
  );
  await assert.rejects(
    () =>
      broker.createOrder({
        symbol: 'ETHUSDT',
        side: 'SELL',
        type: 'STOP_MARKET',
        closePosition: true,
        quantity: 0.1,
        stopPrice: 2250,
        clientOrderId: 'bad_algo_qty',
      }),
    (err: unknown) => err instanceof BrokerError && err.kind === 'EXCHANGE',
  );
  assert.equal(captured.length, beforeInvalidCount, '违反互斥协议的条件单不得发出 HTTP 请求');

  // 4. 条件单合法 closePosition=true：只发 closePosition=true，严禁发 quantity / reduceOnly
  await broker.createOrder({
    symbol: 'ETHUSDT',
    side: 'SELL',
    type: 'STOP_MARKET',
    closePosition: true,
    stopPrice: 2250,
    workingType: 'MARK_PRICE',
    priceProtect: true,
    clientOrderId: 'tw_ws_ETH_L_1',
  });
  const cpParams = captured.at(-1)!.url.searchParams;
  assert.equal(cpParams.get('closePosition'), 'true');
  assert.equal(cpParams.get('quantity'), null);
  assert.equal(cpParams.get('reduceOnly'), null);
  assert.equal(cpParams.get('triggerPrice'), '2250');
  assert.equal(cpParams.get('workingType'), 'MARK_PRICE');
  assert.equal(cpParams.get('priceProtect'), 'true');

  // 5. 条件单非 closePosition：缺 quantity 必拒绝；有效 quantity + reduceOnly 正常发送
  await assert.rejects(
    () =>
      broker.createOrder({
        symbol: 'ETHUSDT',
        side: 'SELL',
        type: 'STOP_MARKET',
        reduceOnly: true,
        stopPrice: 2250,
        clientOrderId: 'bad_algo_no_qty',
      }),
    (err: unknown) => err instanceof BrokerError && err.kind === 'EXCHANGE',
  );
  await broker.createOrder({
    symbol: 'ETHUSDT',
    side: 'SELL',
    type: 'STOP_MARKET',
    quantity: 0.25,
    reduceOnly: true,
    stopPrice: 2250,
    workingType: 'MARK_PRICE',
    priceProtect: true,
    clientOrderId: 'tw_ws_ETH_L_2',
  });
  const qtyParams = captured.at(-1)!.url.searchParams;
  assert.equal(qtyParams.get('quantity'), '0.25');
  assert.equal(qtyParams.get('reduceOnly'), 'true');
  assert.equal(qtyParams.get('closePosition'), null);
});

test('getOpenOrders：并行双发 /openOrders 与 /openAlgoOrders，任一路失败即抛出不吞错', async () => {
  let inflight = 0;
  let maxInflight = 0;
  const resolvers: Array<() => void> = [];

  const parallelFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    inflight += 1;
    maxInflight = Math.max(maxInflight, inflight);
    await new Promise<void>((resolve) => {
      resolvers.push(resolve);
      if (resolvers.length === 2) {
        for (const fn of resolvers) fn();
      }
    });
    inflight -= 1;
    if (url.includes('/fapi/v1/openOrders')) {
      return jsonRes([{ symbol: 'ETHUSDT', clientOrderId: 'o1', orderId: 1, side: 'BUY', type: 'LIMIT', status: 'NEW', origQty: '1', executedQty: '0' }]);
    }
    if (url.includes('/fapi/v1/openAlgoOrders')) {
      return jsonRes([{ symbol: 'ETHUSDT', clientAlgoId: 'a1', algoId: 2, side: 'SELL', orderType: 'STOP_MARKET', algoStatus: 'NEW', quantity: '1', triggerPrice: '2000' }]);
    }
    return new Response('nope', { status: 404 });
  }) as typeof fetch;

  const broker = new BinanceFuturesBroker({
    apiKey: 'k',
    apiSecret: SECRET,
    baseUrl: 'https://example.invalid',
    mode: 'PAPER',
    fetchImpl: parallelFetch,
  });

  const orders = await broker.getOpenOrders('ETHUSDT');
  assert.equal(maxInflight, 2, 'openOrders 与 openAlgoOrders 必须并发发出');
  assert.equal(orders.length, 2);
  assert.deepEqual(orders.map((o) => o.clientOrderId).sort(), ['a1', 'o1']);

  // 任一路失败直接抛出
  const failingFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/fapi/v1/openOrders')) return new Response('server error', { status: 500 });
    return jsonRes([]);
  }) as typeof fetch;

  const failingBroker = new BinanceFuturesBroker({
    apiKey: 'k',
    apiSecret: SECRET,
    baseUrl: 'https://example.invalid',
    mode: 'PAPER',
    fetchImpl: failingFetch,
    readRetryAttempts: 1,
  });
  await assert.rejects(() => failingBroker.getOpenOrders(), (err: unknown) => err instanceof BrokerError);
});

test('estimateEndpointWeight：所有核心端点权重精确登记', () => {
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/ticker/24hr', {}), 40);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/ticker/24hr', { symbol: 'BTCUSDT' }), 1);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/userTrades', { symbol: 'BTCUSDT' }), 5);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/income', { incomeType: 'FUNDING_FEE' }), 30);
  assert.equal(estimateEndpointWeight('DELETE', '/fapi/v1/allOpenOrders', { symbol: 'BTCUSDT' }), 1);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/allOpenOrders', { symbol: 'BTCUSDT' }), 1);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/openOrders', {}), 40);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/openOrders', { symbol: 'ETHUSDT' }), 1);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/openAlgoOrders', {}), 40);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/openAlgoOrders', { symbol: 'ETHUSDT' }), 1);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/ticker/bookTicker', {}), 5);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/ticker/bookTicker', { symbol: 'ETHUSDT' }), 2);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/premiumIndex', {}), 10);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/premiumIndex', { symbol: 'ETHUSDT' }), 1);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/klines', { limit: 3 }), 1);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/klines', { limit: 380 }), 2);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/klines', { limit: 500 }), 5);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/klines', { limit: 1000 }), 10);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v2/positionRisk', {}), 5);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v3/account', {}), 5);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/exchangeInfo', {}), 1);
});

test('BinanceRequestScheduler.reserveWeight：Promise.all 并发下严格原子占坑，绝不穿透 hardCap', async () => {
  const scheduler = new BinanceRequestScheduler({ softCap: 80, hardCap: 120 });
  const now = 1_700_000_000_000;
  assert.deepEqual(scheduler.reserveWeight(now, 40, false, false), { ok: true, delayMs: 0 });
  assert.deepEqual(scheduler.reserveWeight(now, 40, false, false), { ok: true, delayMs: 0 });
  assert.equal(scheduler.currentUsedWeight(now), 80);
  const soft = scheduler.reserveWeight(now, 40, false, false);
  assert.equal(soft.ok, true);
  assert.equal(soft.delayMs, 250);
  assert.equal(scheduler.currentUsedWeight(now), 120);
  const blocked = scheduler.reserveWeight(now, 40, false, false);
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason ?? '', /WEIGHT_HARD_CAP/);
  assert.equal(scheduler.currentUsedWeight(now), 120, '被拦截请求不得写入 entries');

  // 端到端 Promise.all 并发测试：10 个 /ticker/24hr（每次 40 权重）同时冲刺 hardCap=120，最多仅放行 3 次
  let fetchCalls = 0;
  const fetchImpl = (async () => {
    fetchCalls += 1;
    return jsonRes([]);
  }) as typeof fetch;

  const broker = new BinanceFuturesBroker({
    apiKey: 'k',
    apiSecret: SECRET,
    baseUrl: 'https://example.invalid',
    mode: 'PAPER',
    fetchImpl,
    now: () => now,
    sleepImpl: async () => {
      await Promise.resolve();
    },
    readRetryAttempts: 1,
    rateLimitSoftWeightPerMin: 80,
    rateLimitHardWeightPerMin: 120,
  });

  const settled = await Promise.allSettled(
    Array.from({ length: 10 }, () => broker.get24hrTickers()),
  );
  const fulfilled = settled.filter((r) => r.status === 'fulfilled');
  const rejected = settled.filter((r) => r.status === 'rejected');

  assert.equal(fulfilled.length, 3, 'hardCap=120 / weight=40 并发最多只能放行 3 个请求');
  assert.equal(fetchCalls, 3);
  assert.equal(rejected.length, 7);
  for (const r of rejected) {
    assert.ok(r.status === 'rejected');
    assert.ok(r.reason instanceof BrokerError);
    assert.equal((r.reason as BrokerError).kind, 'RATE_LIMIT');
  }
});
