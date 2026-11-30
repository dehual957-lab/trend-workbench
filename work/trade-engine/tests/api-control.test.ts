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

test('控制面：TRAILING_ONLY 保护完整度不误报，优先选中活跃 _SLR1，且暴露策略元数据与离线复盘接口', async () => {
  const h = await setup();
  try {
    const now = Date.now();
    const { id: trailingDecisionId } = ledger.insertDecision(h.fixture.db, {
      symbol: 'ETHUSDT',
      timeframe: '4h',
      closedBarTimeMs: 1_764_417_600_000,
      modelId: 'donchian-4h',
      promptVersion: 'tw-ai-prompt-v1.2.1',
      latencyMs: 0,
      planDirection: 'LONG',
      planEntryMid: 3500,
      planStopLoss: 3400,
      planTp1: 3700,
      inputSnapshotJson: '{}',
      aiAction: 'LONG',
      aiConfidence: 1,
      aiSizeMultiplier: 1,
      aiTpMode: 'TRAILING_ONLY',
      aiRiskFlagsJson: '[]',
      aiReasoning: 'deterministic',
      finalGateStatus: 'EXECUTED',
      createdAtMs: now - 10_000,
    });
    const baseClientId = 'tw_ETHUSDT_1764417600_L';
    const intentId = ledger.insertIntent(h.fixture.db, {
      decisionId: trailingDecisionId,
      mode: 'PAPER',
      clientOrderId: baseClientId,
      symbol: 'ETHUSDT',
      side: 'BUY',
      plannedEntry: 3500,
      plannedQty: 0.04,
      plannedStop: 3400,
      plannedTp1: 3700,
      riskUsd: 4,
      state: 'EXIT_PROTECTED',
      nowMs: now - 10_000,
    });
    assert.ok(intentId);
    // 先插入旧的已撤销 _SL，再插入新的活跃 _SLR1，验证不会误选旧 CANCELED 单
    ledger.insertBrokerOrder(h.fixture.db, {
      intentId: intentId!,
      role: 'STOP_LOSS',
      clientOrderId: `${baseClientId}_SL`,
      exchangeOrderId: '10001',
      orderType: 'STOP_MARKET',
      side: 'SELL',
      reduceOnly: true,
      workingType: 'MARK_PRICE',
      stopPrice: 3400,
      qty: 0.04,
      status: 'CANCELED',
      nowMs: now - 9_000,
    });
    ledger.insertBrokerOrder(h.fixture.db, {
      intentId: intentId!,
      role: 'STOP_LOSS',
      clientOrderId: `${baseClientId}_SLR1`,
      exchangeOrderId: '10002',
      orderType: 'STOP_MARKET',
      side: 'SELL',
      reduceOnly: true,
      workingType: 'MARK_PRICE',
      stopPrice: 3480,
      qty: 0.04,
      status: 'NEW',
      nowMs: now - 5_000,
    });

    h.state.setExchangeSnapshot(
      { totalEquityUsd: 221, walletBalanceUsd: 219, availableUsd: 100, unrealizedPnlUsd: 2 },
      [
        {
          symbol: 'ETHUSDT',
          positionAmt: 0.04,
          entryPrice: 3500,
          markPrice: 3550,
          liquidationPrice: 0,
          unrealizedPnl: 2,
          leverage: 1,
          marginType: 'isolated',
          positionSide: 'BOTH',
          updateTimeMs: now,
        },
      ],
      [
        {
          exchangeOrderId: '10002',
          clientOrderId: `${baseClientId}_SLR1`,
          symbol: 'ETHUSDT',
          side: 'SELL',
          type: 'STOP_MARKET',
          status: 'NEW',
          origQty: 0.04,
          executedQty: 0,
          avgPrice: 0,
          price: 0,
          stopPrice: 3480,
          reduceOnly: true,
          workingType: 'MARK_PRICE',
          updateTimeMs: now,
        },
      ],
    );

    const snapshot = await jsonFetch(`${h.base}/api/v1/snapshot`, { headers: headers(h.token) });
    assert.equal(snapshot.status, 200);
    assert.equal(snapshot.body.engine.strategy, h.config.live.strategy);
    assert.equal(snapshot.body.engine.aiPolicy, h.config.live.aiPolicy);
    assert.equal(snapshot.body.engine.decisionPolicy, h.config.live.decisionPolicy);
    assert.equal(snapshot.body.engine.barIntervalMs, h.config.live.scheduler.barIntervalMs);
    assert.equal(snapshot.body.positions.length, 1);
    const prot = snapshot.body.positions[0].protection;
    assert.equal(prot.complete, true);
    assert.equal(prot.tpMode, 'TRAILING_ONLY');
    assert.equal(prot.takeProfits.length, 0);
    assert.equal(prot.stopLoss.clientOrderId, `${baseClientId}_SLR1`);
    assert.equal(prot.stopLoss.status, 'NEW');

    const review = await jsonFetch(`${h.base}/api/v1/review/offline?sinceDays=30`, { headers: headers(h.token) });
    assert.equal(review.status, 200);
    assert.ok(review.body.summary);
    assert.ok(Array.isArray(review.body.bySymbol));
    assert.ok(Array.isArray(review.body.losingClusters));
    assert.ok(Array.isArray(review.body.anomalies));
    assert.ok(review.body.filters.sinceMs !== null);

    const reviewAll = await jsonFetch(`${h.base}/api/v1/review/offline?sinceDays=0`, { headers: headers(h.token) });
    assert.equal(reviewAll.status, 200);
    assert.equal(reviewAll.body.filters.sinceMs, null);
  } finally {
    await h.close();
  }
});