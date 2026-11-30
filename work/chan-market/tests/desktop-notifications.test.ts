import assert from 'node:assert/strict';
import test from 'node:test';

import { describeExecution, pickNewExecutions } from '../lib/desktop-notifications.ts';
import type { ExecutionEventView } from '../lib/live-engine-types.ts';

function event(overrides: Partial<ExecutionEventView> = {}): ExecutionEventView {
  return {
    id: 1,
    atMs: 1_800_000_000_000,
    kind: 'ORDER_SUBMITTED',
    symbol: 'ETHUSDT',
    decisionId: 10,
    traceId: 't',
    status: 'PROTECTED',
    filledQty: 0.03,
    avgEntryPrice: 1674.5,
    stopLossOrderId: 'sl-1',
    tpOrders: ['tp-1'],
    detail: null,
    ...overrides,
  };
}

test('下单事件生成中文通知，包含数量/入场/保护单', () => {
  const notice = describeExecution(event());
  assert.ok(notice);
  assert.match(notice!.title, /ETH\/USDT/);
  assert.match(notice!.body, /数量/);
  assert.match(notice!.body, /入场/);
  assert.match(notice!.body, /止损已挂/);
  assert.equal(notice!.critical, false);
});

test('执行异常才弹窗；普通 EXECUTION_FINISHED 不弹', () => {
  assert.equal(describeExecution(event({ kind: 'EXECUTION_FINISHED', status: 'PROTECTED' })), null);
  const failed = describeExecution(event({ kind: 'EXECUTION_FINISHED', status: 'EMERGENCY_CLOSED', detail: '止损挂不上' }));
  assert.ok(failed);
  assert.equal(failed!.critical, true);
  assert.match(failed!.body, /EMERGENCY_CLOSED/);
});

test('pickNewExecutions 只返回水位之后的事件，并推进最大 id', () => {
  const events = [event({ id: 9 }), event({ id: 7 }), event({ id: 4 })];
  const { notifications, maxId } = pickNewExecutions(events, 5);
  assert.deepEqual(notifications.map((item) => item.id), [7, 9]);
  assert.equal(maxId, 9);
  const none = pickNewExecutions(events, 9);
  assert.deepEqual(none.notifications, []);
  assert.equal(none.maxId, 9);
});