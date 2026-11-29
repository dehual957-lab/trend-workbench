import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decisionLabel,
  engineHealthLevel,
  engineStatusLabel,
  formatSignedUsd,
  type EngineStatusPayload,
} from '../lib/engine-status.ts';

function payload(overrides: Partial<EngineStatusPayload> = {}): EngineStatusPayload {
  return {
    available: true,
    health: {
      feedStatus: 'HEALTHY',
      reconcileStatus: 'CLEAN',
      lastScanMs: 1,
      lastReconcileMs: 1,
      lastError: null,
      updatedAtMs: 1,
      staleMs: 1_000,
    },
    ...overrides,
  };
}

test('健康度：只有 feed=HEALTHY 且 reconcile=CLEAN 才算 ok', () => {
  assert.equal(engineHealthLevel(null), 'unknown');
  assert.equal(engineHealthLevel({ available: false }), 'unknown');
  assert.equal(engineHealthLevel(payload()), 'ok');
  assert.equal(engineHealthLevel(payload({ health: { ...payload().health!, feedStatus: 'HALT_NEW_ENTRIES' } })), 'bad');
  assert.equal(engineHealthLevel(payload({ health: { ...payload().health!, reconcileStatus: 'DIRTY' } })), 'bad');
  assert.equal(engineHealthLevel(payload({ health: { ...payload().health!, staleMs: 200_000 } })), 'warn');
});

test('金额格式：带符号且保留小额精度', () => {
  assert.equal(formatSignedUsd(1.23456), '+1.2346');
  assert.equal(formatSignedUsd(-0.0066), '-0.0066');
  assert.equal(formatSignedUsd(0), '0.0000');
  assert.equal(formatSignedUsd(null), '—');
  assert.equal(formatSignedUsd(Number.NaN), '—');
});

test('状态文案：中英各一份', () => {
  assert.deepEqual(engineStatusLabel(payload()), { zh: '运行正常', en: 'Healthy' });
  assert.deepEqual(engineStatusLabel(payload({ health: { ...payload().health!, feedStatus: 'HALT_NEW_ENTRIES' } })), {
    zh: '行情熔断',
    en: 'Feed halted',
  });
  assert.deepEqual(engineStatusLabel({ available: false, reason: 'ENGINE_DB_NOT_FOUND' }), {
    zh: '引擎未接入',
    en: 'Engine not connected',
  });
});

test('决策结果标签覆盖四种门状态', () => {
  assert.deepEqual(decisionLabel('LONG', 'EXECUTED'), { zh: '已执行', en: 'Executed' });
  assert.deepEqual(decisionLabel('HOLD', 'VETOED_BY_AI'), { zh: 'AI 否决', en: 'AI veto' });
  assert.deepEqual(decisionLabel('HOLD', 'AI_FALLBACK_HOLD'), { zh: '降级 HOLD', en: 'Fallback hold' });
  assert.deepEqual(decisionLabel('LONG', 'REJECTED_BY_RISK'), { zh: '风控拦截', en: 'Risk rejected' });
  assert.deepEqual(decisionLabel('HOLD', 'REJECTED_BY_RISK'), { zh: '观望', en: 'Hold' });
});