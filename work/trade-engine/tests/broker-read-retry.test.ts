/**
 * 只读 GET 重试补丁（对账可靠性）：
 *   - 超时 / 5xx 有限重试，失败 3 次后仍抛错；
 *   - -1021 recvWindow 先重新校准交易所时钟，再用新时间戳重签；
 *   - POST 写操作绝不自动重试（重复下单风险由状态机兜底）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { BinanceFuturesBroker } from '../src/brokers/binance-futures.ts';
import { BrokerError } from '../src/brokers/types.ts';

const SECRET = 'test-secret';
const SERVER_TIME = 1_764_400_000_000;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeBroker(fetchImpl: typeof fetch) {
  return new BinanceFuturesBroker({
    apiKey: 'test-key',
    apiSecret: SECRET,
    baseUrl: 'https://example.invalid',
    mode: 'PAPER',
    fetchImpl,
    sleepImpl: async () => {},
    readRetryBaseDelayMs: 0,
  });
}

test('只读 GET：首次 502 后自动重试并成功', async () => {
  let calls = 0;
  const broker = makeBroker((async () => {
    calls += 1;
    if (calls === 1) return new Response('bad gateway', { status: 502 });
    return jsonResponse({ serverTime: SERVER_TIME });
  }) as typeof fetch);

  assert.equal(await broker.getServerTimeMs(), SERVER_TIME);
  assert.equal(calls, 2);
});

test('只读 GET：三次超时后抛 TIMEOUT，不会无限重试', async () => {
  let calls = 0;
  const broker = makeBroker((async () => {
    calls += 1;
    throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  }) as unknown as typeof fetch);

  await assert.rejects(
    () => broker.getServerTimeMs(),
    (error: unknown) => error instanceof BrokerError && error.kind === 'TIMEOUT',
  );
  assert.equal(calls, 3);
});

test('只读 GET：-1021 先重新校时，再用新时间戳重签成功', async () => {
  const urls: string[] = [];
  let positionRiskCalls = 0;
  const broker = makeBroker((async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    if (url.includes('/fapi/v2/positionRisk')) {
      positionRiskCalls += 1;
      if (positionRiskCalls === 1) {
        return jsonResponse({ code: -1021, msg: 'Timestamp for this request is outside of the recvWindow.' }, 400);
      }
      return jsonResponse([]);
    }
    if (url.includes('/fapi/v1/time')) {
      return jsonResponse({ serverTime: SERVER_TIME });
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch);

  const positions = await broker.getPositions();
  assert.deepEqual(positions, []);
  assert.equal(positionRiskCalls, 2, 'positionRisk 应重试一次');
  assert.ok(urls.some((url) => url.includes('/fapi/v1/time')), '必须先调用 /fapi/v1/time 重新校时');
  const signedUrls = urls.filter((url) => url.includes('/fapi/v2/positionRisk'));
  const timestampOf = (url: string) => Number(new URL(url).searchParams.get('timestamp'));
  assert.ok(
    Math.abs(timestampOf(signedUrls[1]!) - SERVER_TIME) < 100,
    '重试应使用重新校准后的时间戳',
  );
});

test('POST：失败不自动重试，只发一次请求', async () => {
  let calls = 0;
  const broker = makeBroker((async () => {
    calls += 1;
    return new Response('bad gateway', { status: 502 });
  }) as typeof fetch);

  await assert.rejects(
    () =>
      broker.createOrder({
        symbol: 'ETHUSDT',
        side: 'BUY',
        type: 'MARKET',
        quantity: 0.01,
        clientOrderId: 'tw_ETHUSDT_1_L',
      }),
    (error: unknown) => error instanceof BrokerError && error.kind === 'SERVER',
  );
  assert.equal(calls, 1);
});