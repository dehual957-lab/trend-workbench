import assert from 'node:assert/strict';
import test from 'node:test';

import {
  confirmFrozenPlan,
  entryBandTolerance,
  isMarkInsideEntryZone,
  type FrozenPlanGeometry,
} from '../src/scanner/plan-confirmation.ts';

const LONG: FrozenPlanGeometry = {
  direction: 'long',
  triggerRule: 'close-above',
  zoneLow: 101,
  zoneHigh: 103,
  triggerPrice: 101,
  invalidationPrice: 99,
  tp1: 105,
};

const bar = (overrides: Partial<{ open: number; high: number; low: number; close: number }> = {}) => ({
  open: 100,
  high: 102.5,
  low: 101.5,
  close: 102,
  ...overrides,
});

test('突破：前收在 trigger 下方、本根收盘越过 → triggered', () => {
  assert.equal(confirmFrozenPlan(LONG, bar(), 100, 1).status, 'triggered');
});

test('突破：前收已在 trigger 上方（不是首次穿越）→ untriggered', () => {
  assert.equal(confirmFrozenPlan(LONG, bar(), 101.5, 1).status, 'untriggered');
});

test('回踩：touch 用 zoneHigh，而不是 triggerPrice', () => {
  const pullback: FrozenPlanGeometry = {
    ...LONG,
    triggerRule: 'touch-then-close-above',
    triggerPrice: 101,
    zoneLow: 100,
    zoneHigh: 102,
  };
  // low 只碰到 102（zoneHigh），没碰到 101（trigger），仍应确认
  const confirmed = confirmFrozenPlan(pullback, bar({ low: 102, high: 102.5, close: 102 }), 101, 1);
  assert.equal(confirmed.status, 'triggered');
});

test('确认 bar 同时触及失效价 → ambiguous', () => {
  const result = confirmFrozenPlan(LONG, bar({ low: 98, close: 102 }), 100, 1);
  assert.equal(result.status, 'ambiguous');
});

test('未触发但击穿失效价 → invalidated', () => {
  const result = confirmFrozenPlan(LONG, bar({ low: 98, close: 100.5 }), 100, 1);
  assert.equal(result.status, 'invalidated');
});

test('确认收盘在入场区间外 → missed', () => {
  const result = confirmFrozenPlan(LONG, bar({ close: 104, low: 101.5, high: 104.2 }), 100, 1);
  assert.equal(result.status, 'missed');
});

test('12 根内无确认 → expired', () => {
  const result = confirmFrozenPlan(LONG, bar({ close: 100.5, low: 100, high: 100.6 }), 100, 12);
  assert.equal(result.status, 'expired');
});

test('入场区间容差：0.15% 或 2 tick 取大者', () => {
  assert.ok(entryBandTolerance(100, 0.01) >= 0.15);
  assert.equal(isMarkInsideEntryZone({ zoneLow: 100, zoneHigh: 101 }, 100.1, 0.01), true);
  assert.equal(isMarkInsideEntryZone({ zoneLow: 100, zoneHigh: 101 }, 102, 0.01), false);
});