import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CLIENT_ORDER_ID_MAX,
  baseOfClientOrderId,
  childClientOrderId,
  isProtectionClientOrderId,
  nextStopLossRepairRevision,
  stopLossRepairClientOrderId,
} from '../src/execution/order-ids.ts';

const BASE = 'tw_ETHUSDT_1764403200_L';

test('保护单后缀识别：_SLR1 不是入场单', () => {
  assert.equal(isProtectionClientOrderId(`${BASE}_SL`), true);
  assert.equal(isProtectionClientOrderId(`${BASE}_SLR1`), true);
  assert.equal(isProtectionClientOrderId(`${BASE}_SLR12`), true);
  assert.equal(isProtectionClientOrderId(`${BASE}_T1`), true);
  assert.equal(isProtectionClientOrderId(`${BASE}_T2`), true);
  assert.equal(isProtectionClientOrderId(`${BASE}_EM`), true);
  assert.equal(isProtectionClientOrderId(BASE), false, '入场单本身不是保护单');
});

test('baseOfClientOrderId 能剥离 _SLR 修复后缀', () => {
  assert.equal(baseOfClientOrderId(`${BASE}_SLR1`), BASE);
  assert.equal(baseOfClientOrderId(`${BASE}_SL`), BASE);
  assert.equal(baseOfClientOrderId(BASE), BASE);
});

test('修复单编号递增且不超长', () => {
  assert.equal(stopLossRepairClientOrderId(BASE, 1), `${BASE}_SLR1`);
  assert.ok(stopLossRepairClientOrderId(BASE, 1).length <= CLIENT_ORDER_ID_MAX);
  assert.equal(nextStopLossRepairRevision([BASE, `${BASE}_SL`, `${BASE}_SLR1`, `${BASE}_SLR3`]), 4);
  assert.equal(nextStopLossRepairRevision([BASE, `${BASE}_SL`]), 1);
  assert.equal(childClientOrderId(BASE, 'STOP_LOSS'), `${BASE}_SL`, '原止损号保持不变');
});

test('非法修复序号直接抛错', () => {
  assert.throws(() => stopLossRepairClientOrderId(BASE, 0));
  assert.throws(() => stopLossRepairClientOrderId(BASE, 1.5));
});