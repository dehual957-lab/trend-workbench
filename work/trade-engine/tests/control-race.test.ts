import assert from 'node:assert/strict';
import test from 'node:test';

import { AsyncMutex } from '../src/api/control.ts';
import { ExecutionEngine } from '../src/execution/engine.ts';
import { createEngineFixture } from './support/engine-fixture.ts';

test('AsyncMutex：扫描、对账、熔断串行执行，不会并发进入', async () => {
  const lock = new AsyncMutex();
  const events: string[] = [];
  const task = (name: string, ms: number) => async () => {
    events.push(`${name}:start`);
    await new Promise((resolve) => setTimeout(resolve, ms));
    events.push(`${name}:end`);
  };
  await Promise.all([lock.run(task('scan', 30)), lock.run(task('reconcile', 10)), lock.run(task('kill', 5))]);
  assert.deepEqual(events, [
    'scan:start',
    'scan:end',
    'reconcile:start',
    'reconcile:end',
    'kill:start',
    'kill:end',
  ]);
});

test('guardBeforeSubmit：人工暂停时在写意图之前返回 PAUSED_BEFORE_SUBMIT，不向交易所下单', async () => {
  const fixture = await createEngineFixture();
  try {
    const engine = new ExecutionEngine({
      db: fixture.db,
      broker: fixture.broker,
      mode: 'PAPER',
      logger: () => {},
      guardBeforeSubmit: () => ({ ok: false, reason: 'MANUAL_PAUSED' }),
    });
    const before = fixture.mock.snapshot().counters.marketOrderRequests;
    const outcome = await engine.execute({
      decisionId: fixture.decisionId,
      symbol: 'ETHUSDT',
      direction: 'LONG',
      markPrice: 3472.21,
      qty: 0.043,
      stopPrice: 3408.34,
      tp1: 3585.47,
      tp2: null,
      tpMode: 'TP1_FULL',
      filters: fixture.filters.get('ETHUSDT')!,
      riskUsd: 3,
      barSec: 1_764_403_200,
    });
    assert.equal(outcome.status, 'PAUSED_BEFORE_SUBMIT');
    assert.equal(fixture.mock.snapshot().counters.marketOrderRequests, before);
    const intents = fixture.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM trade_intents');
    assert.equal(Number(intents?.c), 0, '提交前拦截不得留下意图');
  } finally {
    await fixture.close();
  }
});