import assert from 'node:assert/strict';
import test from 'node:test';

import { isCounterHigherTrend } from '../src/scanner/counter-trend.ts';

test('反大趋势过滤：计划方向与 4h 相反时拦截', () => {
  assert.equal(isCounterHigherTrend('SHORT', 'long'), true);
  assert.equal(isCounterHigherTrend('LONG', 'short'), true);
});

test('反大趋势过滤：同向、中性、缺失时不拦截', () => {
  assert.equal(isCounterHigherTrend('LONG', 'long'), false);
  assert.equal(isCounterHigherTrend('SHORT', 'short'), false);
  assert.equal(isCounterHigherTrend('LONG', 'neutral'), false);
  assert.equal(isCounterHigherTrend('SHORT', null), false);
  assert.equal(isCounterHigherTrend('LONG', undefined), false);
});