import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { loadConfig } from '../src/config.ts';
import * as ledger from '../src/db/ledger.ts';
import { LiveState } from '../src/api/state.ts';
import { AsyncMutex, type ControlDeps } from '../src/api/control.ts';
import { startControlApi, type ControlApiHandle } from '../src/api/server.ts';
import { ExecutionEngine } from '../src/execution/engine.ts';
import { Reconciler } from '../src/execution/reconciler.ts';
import { RiskLedger } from '../src/risk/guard.ts';
import { createEngineFixture, type EngineFixture } from './support/engine-fixture.ts';

const ENGINE_ROOT = path.resolve(import.meta.dirname, '..');

interface ApiHarness {
  fixture: EngineFixture;
  api: ControlApiHandle;
  token: string;
  base: string;
  config: ReturnType<typeof loadConfig>;
  state: LiveState;
  close: () => Promise<void>;
}

async function setup(): Promise<ApiHarness> {
  const fixture = await createEngineFixture();
  const config = loadConfig({
    engineRoot: ENGINE_ROOT,
    configPath: path.join(ENGINE_ROOT, 'config', 'ai-live.json'),
    envPath: null,
    env: {
      TRADE_ENGINE_MODE: 'PAPER',
      BINANCE_API_KEY: 'test-key',
      BINANCE_API_SECRET: 'test-secret',
      BINANCE_FUTURES_BASE_URL: fixture.mock.baseUrl,
      DEEPSEEK_API_KEY: 'test-ai-key',
      DEEPSEEK_BASE_URL: `${fixture.mock.baseUrl}/v1`,
      TRADE_ENGINE_DB_PATH: fixture.db.filePath,
      TRADE_ENGINE_LOG_DIR: path.join(fixture.workDir, 'logs'),
    },
  });
  const db = fixture.db;
  const state = new LiveState({ db, config, logger: () => {} });
  const lock = new AsyncMutex();
  const engine = new ExecutionEngine({ db, broker: fixture.broker, mode: 'PAPER', logger: () => {} });
  const reconciler = new Reconciler({ db, broker: fixture.broker, engine, logger: () => {} });
  const riskLedger = new RiskLedger(db, {
    initialEquityUsd: config.live.accountEquityUsd,
    maxDailyLossPct: config.live.maxDailyLossPct,
    maxTotalDrawdownPct: config.live.maxTotalDrawdownPct,
    maxConsecutiveLosses: config.live.maxConsecutiveLosses,
    cooldownHours: config.live.cooldownHours,
  });
  const control: ControlDeps = {
    db,
    config,
    state,
    engine,
    reconciler,
    broker: fixture.broker,
    riskLedger,
    lock,
    logger: () => {},
  };
  await state.refreshExchange(fixture.broker);
  state.start();
  const api = await startControlApi({ db, config, state, control, port: 0, logger: () => {} });
  const token = fs.readFileSync(api.tokenPath, 'utf8').trim();
  return {
    fixture,
    api,
    token,
    base: `http://127.0.0.1:${api.port}`,
    config,
    state,
    close: async () => {
      await api.close();
      state.stop();
      await fixture.close();
    },
  };
}

function headers(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${token}`, ...extra };
}

async function jsonFetch(url: string, init: RequestInit = {}): Promise<{ status: number; body: any; headers: Headers }> {
  const response = await fetch(url, init);
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
}

test('控制面：鉴权、health/snapshot/decisions/ledger/config 全部可用且不泄露密钥', async () => {
  const h = await setup();
  try {
    const unauthorized = await jsonFetch(`${h.base}/api/v1/health`);
    assert.equal(unauthorized.status, 401);

    const health = await jsonFetch(`${h.base}/api/v1/health`, { headers: headers(h.token) });
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.equal(health.body.engine.mode, 'PAPER');
    assert.equal(health.headers.get('access-control-allow-origin'), null);

    const snapshot = await jsonFetch(`${h.base}/api/v1/snapshot`, { headers: headers(h.token) });
    assert.equal(snapshot.status, 200);
    assert.equal(snapshot.body.source, 'live');
    assert.ok(Array.isArray(snapshot.body.positions));
    assert.equal(snapshot.body.orphanCount, 0);

    const decisions = await jsonFetch(`${h.base}/api/v1/decisions?limit=5`, { headers: headers(h.token) });
    assert.equal(decisions.status, 200);
    assert.ok(decisions.body.length >= 1);
    assert.equal(decisions.body[0].inputSnapshot, undefined, '列表不得返回大字段');

    const detail = await jsonFetch(`${h.base}/api/v1/decisions/${h.fixture.decisionId}`, { headers: headers(h.token) });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.id, h.fixture.decisionId);
    assert.ok('inputSnapshot' in detail.body);

    const summary = await jsonFetch(`${h.base}/api/v1/ledger/summary`, { headers: headers(h.token) });
    assert.equal(summary.status, 200);
    assert.equal(summary.body.closedTrades, 0);

    const config = await jsonFetch(`${h.base}/api/v1/config`, { headers: headers(h.token) });
    assert.equal(config.status, 200);
    const text = JSON.stringify(config.body);
    assert.ok(!text.toLowerCase().includes('apikey'));
    assert.ok(!text.toLowerCase().includes('secret'));
  } finally {
    await h.close();
  }
});

test('Pause：写 manual_pause，重复幂等键不产生第二行动作', async () => {
  const h = await setup();
  try {
    const key = 'pause-idempotency-0001';
    const first = await jsonFetch(`${h.base}/api/v1/control/pause`, {
      method: 'POST',
      headers: headers(h.token, { 'Content-Type': 'application/json', 'X-Idempotency-Key': key }),
      body: JSON.stringify({ reason: 'TEST' }),
    });
    assert.equal(first.status, 200);
    const second = await jsonFetch(`${h.base}/api/v1/control/pause`, {
      method: 'POST',
      headers: headers(h.token, { 'Content-Type': 'application/json', 'X-Idempotency-Key': key }),
      body: JSON.stringify({ reason: 'TEST' }),
    });
    assert.equal(second.status, 202);
    assert.equal(second.body.controlAuditId, first.body.controlAuditId);
    assert.equal(second.body.duplicate, true);
    const health = ledger.getHealth(h.fixture.db);
    assert.equal(health.manual_pause, 1);
    const audit = h.fixture.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM control_audit');
    assert.equal(Number(audit?.c), 1);
  } finally {
    await h.close();
  }
});

test('Reconcile：202 异步受理，轮询 control 最终 SUCCEEDED', async () => {
  const h = await setup();
  try {
    const accepted = await jsonFetch(`${h.base}/api/v1/control/reconcile`, {
      method: 'POST',
      headers: headers(h.token, { 'Content-Type': 'application/json', 'X-Idempotency-Key': 'reconcile-0001' }),
      body: '{}',
    });
    assert.equal(accepted.status, 202);
    assert.equal(accepted.body.status, 'IN_PROGRESS');
    const id = accepted.body.controlAuditId;
    let status = 'IN_PROGRESS';
    for (let attempt = 0; attempt < 50 && status === 'IN_PROGRESS'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const poll = await jsonFetch(`${h.base}/api/v1/control/${id}`, { headers: headers(h.token) });
      assert.equal(poll.status, 200);
      status = poll.body.status;
    }
    assert.equal(status, 'SUCCEEDED');
    assert.equal(ledger.getHealth(h.fixture.db).reconcileStatus, 'CLEAN');
  } finally {
    await h.close();
  }
});

test('Kill：缺少 FLATTEN 确认被拒绝；带确认时落 global_killed 并审计', async () => {
  const h = await setup();
  try {
    const rejected = await jsonFetch(`${h.base}/api/v1/control/kill`, {
      method: 'POST',
      headers: headers(h.token, { 'Content-Type': 'application/json', 'X-Idempotency-Key': 'kill-bad-0001' }),
      body: JSON.stringify({ flatten: true }),
    });
    assert.equal(rejected.status, 400);

    const accepted = await jsonFetch(`${h.base}/api/v1/control/kill`, {
      method: 'POST',
      headers: headers(h.token, { 'Content-Type': 'application/json', 'X-Idempotency-Key': 'kill-good-0001' }),
      body: JSON.stringify({ flatten: false, confirm: 'FLATTEN', reason: 'TEST_KILL' }),
    });
    assert.equal(accepted.status, 202);
    const id = accepted.body.controlAuditId;
    let status = 'IN_PROGRESS';
    for (let attempt = 0; attempt < 50 && status === 'IN_PROGRESS'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const poll = await jsonFetch(`${h.base}/api/v1/control/${id}`, { headers: headers(h.token) });
      status = poll.body.status;
    }
    assert.equal(status, 'SUCCEEDED');
    const risk = h.fixture.db.get<{ global_killed: number; daily_tripped: number; trip_reason: string }>(
      'SELECT global_killed, daily_tripped, trip_reason FROM risk_daily_state ORDER BY trade_date_utc DESC LIMIT 1',
    );
    assert.equal(Number(risk?.global_killed), 1);
    assert.equal(Number(risk?.daily_tripped), 1);
    assert.equal(risk?.trip_reason, 'TEST_KILL');
  } finally {
    await h.close();
  }
});