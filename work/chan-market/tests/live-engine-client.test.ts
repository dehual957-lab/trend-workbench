import assert from 'node:assert/strict';
import test from 'node:test';

import { createLiveEngineClient, LiveEngineError } from '../lib/live-engine-client.ts';

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('live client: snapshot 解析与错误码映射', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const client = createLiveEngineClient({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/snapshot')) return response(200, { source: 'live', stale: false, positions: [] });
      return response(503, { error: { code: 'ENGINE_UNREACHABLE', message: 'offline' } });
    },
  });
  const snapshot = await client.fetchSnapshot();
  assert.equal(snapshot.source, 'live');
  assert.ok(calls[0]!.url.endsWith('/snapshot'));
  await assert.rejects(
    () => client.fetchLedgerSummary(),
    (error: unknown) => error instanceof LiveEngineError && error.status === 503 && error.code === 'ENGINE_UNREACHABLE',
  );
});

test('live client: control 先取 nonce，再带 JSON/幂等头提交', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const client = createLiveEngineClient({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/control-nonce')) return response(200, { nonce: 'nonce-1234567890' });
      if (url.endsWith('/control/pause')) return response(200, { controlAuditId: 3, status: 'SUCCEEDED' });
      return response(404, { error: { code: 'NOT_FOUND', message: 'missing' } });
    },
  });
  const result = await client.control('pause', { reason: 'TEST' }, 'key-12345678');
  assert.equal(result.controlAuditId, 3);
  assert.equal(calls.length, 2);
  const headers = new Headers(calls[1]!.init?.headers);
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(headers.get('x-control-token'), 'nonce-1234567890');
  assert.equal(headers.get('x-idempotency-key'), 'key-12345678');
  assert.equal(calls[1]!.init?.method, 'POST');
  assert.equal(calls[1]!.init?.body, JSON.stringify({ reason: 'TEST' }));
});

test('live client: nonce 只取一次', async () => {
  let nonceCalls = 0;
  const client = createLiveEngineClient({
    fetchImpl: async (url) => {
      if (url.endsWith('/control-nonce')) {
        nonceCalls += 1;
        return response(200, { nonce: 'nonce-abcdefgh' });
      }
      return response(200, { controlAuditId: 1, status: 'IN_PROGRESS' });
    },
  });
  await client.control('reconcile', {}, 'key-1-abcdef');
  await client.control('reconcile', {}, 'key-2-abcdef');
  assert.equal(nonceCalls, 1);
});

test('live client: 离线复盘查询透传 sinceDays、limit 与 AbortSignal', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const controller = new AbortController();
  const client = createLiveEngineClient({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return response(200, {
        generatedAtMs: 1,
        filters: { sinceMs: 2, limit: 200 },
        summary: {},
        bySymbol: [],
        byDirection: [],
        byGateStatus: [],
        byFundingBucket: [],
        byExitReason: [],
        losingClusters: [],
        anomalies: [],
      });
    },
  });

  const report = await client.fetchOfflineReview({ sinceDays: 0, limit: 200 }, controller.signal);
  assert.equal(report.generatedAtMs, 1);
  assert.equal(calls[0]!.url, '/api/engine/review/offline?sinceDays=0&limit=200');
  assert.equal(calls[0]!.init?.signal, controller.signal);
  const headers = new Headers(calls[0]!.init?.headers);
  assert.equal(headers.get('accept'), 'application/json');
});

test('live client: 离线复盘接口不存在时保留 404 语义', async () => {
  const client = createLiveEngineClient({
    fetchImpl: async () => response(404, {
      error: { code: 'NOT_FOUND', message: 'route missing' },
    }),
  });
  await assert.rejects(
    () => client.fetchOfflineReview({ sinceDays: 30 }),
    (error: unknown) => error instanceof LiveEngineError && error.status === 404 && error.code === 'NOT_FOUND',
  );
});
