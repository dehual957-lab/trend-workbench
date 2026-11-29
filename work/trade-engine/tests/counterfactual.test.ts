import assert from 'node:assert/strict';
import test from 'node:test';

import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import { insertDecision, getDecision } from '../src/db/ledger.ts';
import {
  DEFAULT_ROUND_TRIP_COST_BPS,
  simulateCounterfactual,
  counterfactualInputFromDecision,
} from '../src/training/counterfactual.ts';
import type { Kline } from '../src/brokers/types.ts';

function bar(time: number, open: number, high: number, low: number, close: number): Kline {
  return { time, open, high, low, close, volume: 1, closed: true };
}

test('同根 K 线双触 → 一律先止损（悲观口径）', () => {
  const result = simulateCounterfactual({
    direction: 'LONG',
    entryPrice: 100,
    stopPrice: 98,
    tp1: 104,
    tp2: null,
    bars: [bar(0, 100, 105, 97, 103)],
  });
  assert.equal(result.outcome, 'STOP');
  assert.equal(result.doubleTouch, true);
  assert.equal(result.exitPrice, 98);
  assert.equal(round(result.grossPnlBps), -200);
  assert.equal(round(result.netPnlBps), -200 - DEFAULT_ROUND_TRIP_COST_BPS);
  assert.equal(round(result.mfeBps), 500);
  assert.equal(round(result.maeBps), 300);
});

test('先到止盈 → TP1，摩擦 16 bps 从毛收益里扣', () => {
  const result = simulateCounterfactual({
    direction: 'LONG',
    entryPrice: 100,
    stopPrice: 98,
    tp1: 104,
    tp2: null,
    bars: [bar(0, 100, 101, 99.5, 100.5), bar(1, 100.5, 104.2, 100.2, 104)],
  });
  assert.equal(result.outcome, 'TP1');
  assert.equal(round(result.grossPnlBps), 400);
  assert.equal(round(result.netPnlBps), 400 - 16);
  assert.equal(result.barsHeld, 2);
});

test('24h 都没触及 → TIMEOUT 按最后一根收盘价结算', () => {
  const result = simulateCounterfactual({
    direction: 'LONG',
    entryPrice: 100,
    stopPrice: 98,
    tp1: 104,
    tp2: null,
    bars: [bar(0, 100, 100.5, 99.8, 100.2), bar(1, 100.2, 100.6, 99.9, 100.1)],
  });
  assert.equal(result.outcome, 'TIMEOUT');
  assert.equal(result.exitPrice, 100.1);
  assert.equal(round(result.netPnlBps), 10 - 16);
});

test('SHORT 方向镜像：止损在上方、止盈在下方', () => {
  const stop = simulateCounterfactual({
    direction: 'SHORT',
    entryPrice: 100,
    stopPrice: 102,
    tp1: 96,
    tp2: null,
    bars: [bar(0, 100, 102.5, 99, 101)],
  });
  assert.equal(stop.outcome, 'STOP');
  assert.equal(round(stop.netPnlBps), -200 - 16);

  const tp = simulateCounterfactual({
    direction: 'SHORT',
    entryPrice: 100,
    stopPrice: 102,
    tp1: 96,
    tp2: null,
    bars: [bar(0, 100, 100.2, 95.8, 96)],
  });
  assert.equal(tp.outcome, 'TP1');
  assert.equal(round(tp.netPnlBps), 400 - 16);
});

test('TP2 优先于 TP1（同一根内都触及时按更远的先算？不——按顺序先 TP2 说明价格穿过 TP1）', () => {
  const result = simulateCounterfactual({
    direction: 'LONG',
    entryPrice: 100,
    stopPrice: 98,
    tp1: 104,
    tp2: 108,
    bars: [bar(0, 100, 108.5, 100, 108)],
  });
  assert.equal(result.outcome, 'TP2');
  assert.equal(round(result.netPnlBps), 800 - 16);
});

test('未闭合的 5m K 线不参与回算', () => {
  const result = simulateCounterfactual({
    direction: 'LONG',
    entryPrice: 100,
    stopPrice: 98,
    tp1: 104,
    tp2: null,
    bars: [bar(0, 100, 100.5, 99.9, 100), { ...bar(1, 100, 110, 99, 109), closed: false }],
  });
  assert.equal(result.outcome, 'TIMEOUT');
  assert.equal(result.barsHeld, 1);
});

test('决策 → 反事实入参：优先用快照盘口中轴，缺失时退回计划中轴', () => {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db);
  const withSnapshot = insertDecision(db, {
    symbol: 'ETHUSDT',
    timeframe: '1h',
    closedBarTimeMs: 1_764_400_000_000,
    modelId: 'm',
    promptVersion: 'p',
    latencyMs: 10,
    planDirection: 'LONG',
    planEntryMid: 100,
    planStopLoss: 98,
    planTp1: 104,
    inputSnapshotJson: JSON.stringify({ marketMicrostructure: { bestBid: 100.4, bestAsk: 100.6 } }),
    aiAction: 'HOLD',
    finalGateStatus: 'VETOED_BY_AI',
    createdAtMs: 1_764_400_000_000,
  }).id;
  const row = getDecision(db, withSnapshot)!;
  const input = counterfactualInputFromDecision(row)!;
  assert.equal(input.entryPrice, 100.5);
  assert.equal(input.stopPrice, 98);

  const brokenSnapshot = insertDecision(db, {
    symbol: 'ETHUSDT',
    timeframe: '1h',
    closedBarTimeMs: 1_764_403_600_000,
    modelId: 'm',
    promptVersion: 'p',
    latencyMs: 10,
    planDirection: 'SHORT',
    planEntryMid: 100,
    planStopLoss: 102,
    planTp1: 96,
    inputSnapshotJson: '{not json',
    aiAction: 'HOLD',
    finalGateStatus: 'AI_FALLBACK_HOLD',
    createdAtMs: 1_764_400_000_000,
  }).id;
  const fallback = counterfactualInputFromDecision(getDecision(db, brokenSnapshot)!)!;
  assert.equal(fallback.entryPrice, 100);
  assert.equal(fallback.direction, 'SHORT');
  db.close();
});

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
