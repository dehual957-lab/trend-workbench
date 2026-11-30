import assert from 'node:assert/strict';
import test from 'node:test';

import {
  aiPolicyDisplay,
  formatTrailingRevision,
  nextBarCloseSchedule,
  stopDistancePct,
  strategyDisplay,
} from '../lib/live-strategy-format.ts';

const zh = (value: string) => value;
const en = (_zh: string, value: string) => value;

test('策略与 AI 模式文案覆盖 OFF、灰区和传统模式', () => {
  assert.equal(strategyDisplay('donchian_trend_4h', zh), '4h 趋势突破 (Donchian N55)');
  assert.equal(strategyDisplay('chan_forecast', zh), '缠论看盘计划 (1h)');
  assert.equal(aiPolicyDisplay('OFF', 'PLAN_FIRST', zh), '纯策略（AI 已关闭）');
  assert.equal(aiPolicyDisplay('GRAY_ZONE', 'PLAN_FIRST', zh), '灰区离散风控（按需触发）');
  assert.equal(aiPolicyDisplay('LEGACY', 'PLAN_FIRST', zh), '传统模式 · 计划直驱（AI 并行）');
  assert.equal(aiPolicyDisplay('LEGACY', 'AI_VETO', zh), '传统模式 · AI 否决');
  assert.equal(aiPolicyDisplay('OFF', 'PLAN_FIRST', en), 'Pure strategy (AI off)');
});

test('收线扫描时间严格按 UTC 偏移对齐，边界取下一次', () => {
  const hourly = nextBarCloseSchedule(
    3_600_000,
    5_000,
    Date.UTC(2026, 0, 1, 10, 30, 0),
  );
  assert.equal(hourly.nextScanAtMs, Date.UTC(2026, 0, 1, 11, 0, 5));
  assert.equal(hourly.remainingMinutes, 30);
  assert.equal(hourly.remainingSeconds, 1_805);
  assert.equal(hourly.utcClock, '11:00:05');
  assert.equal(hourly.frequencyZh, '每小时 :00:05 UTC');

  const boundary = nextBarCloseSchedule(
    3_600_000,
    5_000,
    Date.UTC(2026, 0, 1, 10, 0, 5),
  );
  assert.equal(boundary.nextScanAtMs, Date.UTC(2026, 0, 1, 11, 0, 5));

  const beforeOffset = nextBarCloseSchedule(
    3_600_000,
    5_000,
    Date.UTC(2026, 0, 1, 10, 0, 4),
  );
  assert.equal(beforeOffset.nextScanAtMs, Date.UTC(2026, 0, 1, 10, 0, 5));
  assert.equal(beforeOffset.remainingSeconds, 1);
});

test('4h 收线扫描对齐 UTC 00/04/08/12/16/20', () => {
  const schedule = nextBarCloseSchedule(
    14_400_000,
    5_000,
    Date.UTC(2026, 0, 1, 2, 0, 6),
  );
  assert.equal(schedule.nextScanAtMs, Date.UTC(2026, 0, 1, 4, 0, 5));
  assert.equal(schedule.remainingMinutes, 119);
  assert.equal(schedule.remainingSeconds, 7_199);
  assert.equal(schedule.frequencyZh, '每 4 小时 UTC 00/04/08/12/16/20:00:05');

  const rollover = nextBarCloseSchedule(
    14_400_000,
    5_000,
    Date.UTC(2026, 0, 1, 20, 0, 5),
  );
  assert.equal(rollover.nextScanAtMs, Date.UTC(2026, 0, 2, 0, 0, 5));
});

test('止损距离与移动止损版本标签', () => {
  assert.equal(stopDistancePct('LONG', 100, 96.2), -3.8);
  assert.equal(stopDistancePct('SHORT', 100, 103.8), 3.8);
  assert.equal(stopDistancePct('LONG', 0, 96.2), null);
  assert.equal(stopDistancePct('LONG', 100, Number.NaN), null);

  assert.equal(formatTrailingRevision('BTCUSDT-SL_SLR2'), '移动 #2');
  assert.equal(formatTrailingRevision('BTCUSDT-SL'), '初始 SL');
  assert.equal(formatTrailingRevision('BTCUSDT-SL_SLR3', en), 'Trailing #3');
  assert.equal(formatTrailingRevision(null, en), 'Initial SL');
});
