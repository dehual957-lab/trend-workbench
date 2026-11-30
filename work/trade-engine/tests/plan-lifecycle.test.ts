import assert from 'node:assert/strict';
import test from 'node:test';

import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import type { PlanSelection } from '../src/scanner/feature-builder.ts';
import { evaluatePendingPlans, finalizePlan, generatePendingPlan, planToSelection } from '../src/scanner/plan-lifecycle.ts';
import { getPlan, recoverTriggeredPlans, setCooldown } from '../src/scanner/plan-store.ts';

const HOUR = 3_600_000;
const T0 = 1_796_000_000_000;

function freshDb() {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db);
  return db;
}

function kline(timeMs: number, close: number, low = close, high = close, open = close) {
  return { time: timeMs / 1000, open, high, low, close, volume: 1, closed: true };
}

function selection(overrides: Partial<PlanSelection> = {}): PlanSelection {
  return {
    plan: {
      direction: 'LONG',
      entryLow: 101,
      entryHigh: 103,
      triggerPrice: 101,
      triggerRule: 'close-above',
      stopLoss: 99,
      tp1: 105,
      tp2: 110,
      rrTp1: 2,
      setupType: 'breakout',
      status: 'forecast-waiting',
      priority: 'primary',
      ageBars: 0,
    },
    source: 'forecast',
    planId: 'side-id',
    status: 'forecast-waiting',
    priority: 'primary',
    ageBars: 0,
    anchorSource: 'confirmed-stroke',
    anchorPrice: 101,
    ...overrides,
  };
}

function generate(db: ReturnType<typeof freshDb>, overrides: { barOpenMs?: number; selection?: PlanSelection } = {}) {
  const barOpenMs = overrides.barOpenMs ?? T0;
  return generatePendingPlan({
    db,
    symbol: 'ETHUSDT',
    timeframe: '1h',
    intervalMs: HOUR,
    barOpenMs,
    barClose: 100,
    selection: overrides.selection ?? selection(),
    ttlBars: 12,
    nowMs: barOpenMs,
  });
}

test('生成：同一锚点只插入一次；estimated 锚点跳过', () => {
  const db = freshDb();
  const first = generate(db);
  assert.equal(first?.inserted, true);
  const second = generate(db);
  assert.equal(second?.inserted, false, '同一 anchor_key 不得重复生成');
  const estimated = generate(db, { selection: selection({ anchorEstimated: true }) });
  assert.equal(estimated, null, 'estimated 锚点不生成计划');
  db.close();
});

test('确认：突破计划在下一根收盘越过时触发（同根不可能的老 bug 已修复）', () => {
  const db = freshDb();
  const created = generate(db)!;
  const bars = [kline(T0, 100), kline(T0 + HOUR, 102, 101.5, 102.5)];
  const result = evaluatePendingPlans({
    db,
    symbol: 'ETHUSDT',
    timeframe: '1h',
    intervalMs: HOUR,
    barOpenMs: T0 + HOUR,
    klines: bars,
    ttlBars: 12,
    nowMs: T0 + HOUR,
  });
  assert.equal(result.triggered?.id, created.id);
  assert.equal(getPlan(db, created.id)?.state, 'TRIGGERED');
  db.close();
});

test('停机期间已触发 → MISSED(TRIGGERED_OFFLINE)，不在当前价追单', () => {
  const db = freshDb();
  const created = generate(db)!;
  const bars = [kline(T0, 100), kline(T0 + HOUR, 102, 101.5, 102.5), kline(T0 + 2 * HOUR, 102.2)];
  const result = evaluatePendingPlans({
    db,
    symbol: 'ETHUSDT',
    timeframe: '1h',
    intervalMs: HOUR,
    barOpenMs: T0 + 2 * HOUR,
    klines: bars,
    ttlBars: 12,
    nowMs: T0 + 2 * HOUR,
  });
  assert.equal(result.triggered, null);
  const row = getPlan(db, created.id)!;
  assert.equal(row.state, 'MISSED');
  assert.equal(row.reason, 'TRIGGERED_OFFLINE');
  db.close();
});

test('入场前击穿失效价 → INVALIDATED', () => {
  const db = freshDb();
  const created = generate(db)!;
  const bars = [kline(T0, 100), kline(T0 + HOUR, 100.2, 98, 100.5)];
  const result = evaluatePendingPlans({
    db,
    symbol: 'ETHUSDT',
    timeframe: '1h',
    intervalMs: HOUR,
    barOpenMs: T0 + HOUR,
    klines: bars,
    ttlBars: 12,
    nowMs: T0 + HOUR,
  });
  assert.equal(result.triggered, null);
  assert.equal(getPlan(db, created.id)?.state, 'INVALIDATED');
  db.close();
});

test('止损冷却：触发但冷却中 → MISSED(STOP_COOLDOWN)，且不生成新计划', () => {
  const db = freshDb();
  const created = generate(db)!;
  setCooldown(db, 'ETHUSDT:long', T0 + 3 * HOUR, 'STOP_LOSS', T0);
  const bars = [kline(T0, 100), kline(T0 + HOUR, 102, 101.5, 102.5)];
  const result = evaluatePendingPlans({
    db,
    symbol: 'ETHUSDT',
    timeframe: '1h',
    intervalMs: HOUR,
    barOpenMs: T0 + HOUR,
    klines: bars,
    ttlBars: 12,
    nowMs: T0 + HOUR,
  });
  assert.equal(result.triggered, null);
  assert.equal(result.cooldownMissed, 1);
  assert.equal(getPlan(db, created.id)?.state, 'MISSED');
  assert.equal(getPlan(db, created.id)?.reason, 'STOP_COOLDOWN');
  assert.equal(generate(db, { barOpenMs: T0 + HOUR }), null, '冷却期内不生成新计划');
  db.close();
});

test('TTL：12 根内无确认 → EXPIRED', () => {
  const db = freshDb();
  const created = generate(db)!;
  const bars = [kline(T0, 100)];
  for (let i = 1; i <= 12; i += 1) bars.push(kline(T0 + i * HOUR, 100.5, 100, 100.6));
  const result = evaluatePendingPlans({
    db,
    symbol: 'ETHUSDT',
    timeframe: '1h',
    intervalMs: HOUR,
    barOpenMs: T0 + 12 * HOUR,
    klines: bars,
    ttlBars: 12,
    nowMs: T0 + 12 * HOUR,
  });
  assert.equal(result.triggered, null);
  assert.equal(getPlan(db, created.id)?.state, 'EXPIRED');
  db.close();
});

test('消费判据：有意图 → CONSUMED；无意图 → MISSED', () => {
  const db = freshDb();
  const a = generate(db)!;
  finalizePlan(db, a.id, { outcome: 'PROTECTED', decisionId: 1, intentId: 7 }, T0);
  assert.equal(getPlan(db, a.id)?.state, 'CONSUMED');
  assert.equal(getPlan(db, a.id)?.intent_id, 7);
  const b = generate(db, {
    selection: selection({ anchorPrice: 102, plan: { ...selection().plan, triggerPrice: 102 } }),
  })!;
  finalizePlan(db, b.id, { outcome: 'REJECTED_BY_RISK', decisionId: 2 }, T0);
  assert.equal(getPlan(db, b.id)?.state, 'MISSED');
  db.close();
});

test('启动恢复：TRIGGERED 且无意图/决策 → MISSED(CRASH_BEFORE_DECISION)', () => {
  const db = freshDb();
  const created = generate(db)!;
  db.run("UPDATE pending_plans SET state = 'TRIGGERED' WHERE id = ?", [created.id]);
  assert.equal(recoverTriggeredPlans(db, T0), 1);
  assert.equal(getPlan(db, created.id)?.state, 'MISSED');
  assert.equal(getPlan(db, created.id)?.reason, 'CRASH_BEFORE_DECISION');
  db.close();
});

test('planToSelection：字段与年龄正确', () => {
  const db = freshDb();
  const created = generate(db)!;
  const selectionView = planToSelection(getPlan(db, created.id)!, T0 + 2 * HOUR, HOUR);
  assert.equal(selectionView.plan.direction, 'LONG');
  assert.equal(selectionView.plan.stopLoss, 99);
  assert.equal(selectionView.plan.tp1, 105);
  assert.equal(selectionView.plan.ageBars, 2);
  assert.equal(selectionView.planId, getPlan(db, created.id)!.anchor_key);
  db.close();
});