import assert from 'node:assert/strict';
import test from 'node:test';

import {
  StaleGuard,
  evaluateStaleness,
  expectedLatestClosedBarOpenMs,
} from '../src/scanner/stale-guard.ts';
import { BarScheduler, isCatchUpBar, nextCloseAlignedMs } from '../src/scanner/scheduler.ts';

const HOUR = 3_600_000;
const NOON_OPEN = 1_764_403_200_000; // 任意整点开盘时间（12:00:00Z）
const BAR_CLOSED_AT = NOON_OPEN + HOUR; // 13:00:00Z
const OFFSET = 5000;

test('expectedLatestClosedBarOpenMs / nextCloseAlignedMs 用整数毫秒对齐收线', () => {
  assert.equal(expectedLatestClosedBarOpenMs(NOON_OPEN + 1, HOUR), NOON_OPEN - HOUR);
  assert.equal(expectedLatestClosedBarOpenMs(NOON_OPEN, HOUR), NOON_OPEN - HOUR);
  assert.equal(nextCloseAlignedMs(NOON_OPEN, HOUR, OFFSET), NOON_OPEN + OFFSET, '整点时刻的下一次开火点是本根收盘 + 5s');
  assert.equal(nextCloseAlignedMs(NOON_OPEN + OFFSET, HOUR, OFFSET), NOON_OPEN + OFFSET + HOUR);
  assert.equal(nextCloseAlignedMs(NOON_OPEN + OFFSET + 1, HOUR, OFFSET), NOON_OPEN + OFFSET + HOUR);
});

test('R1 缺 K：最新已收盘 K 线落后于期望 → 立即熔断', () => {
  const evaluation = evaluateStaleness({
    nowMs: BAR_CLOSED_AT + OFFSET,
    latestClosedBarTimeMs: NOON_OPEN - 2 * HOUR,
    barIntervalMs: HOUR,
    entryOffsetMs: OFFSET,
    closeDelayToleranceMs: 3000,
  });
  assert.equal(evaluation.stale, true);
  assert.equal(evaluation.reason, 'MISSING_BARS');
  assert.equal(evaluation.missingBars, 2);
});

test('R2 收线延迟：新 K 线在收盘后 3s 内被观测到 → 健康；超过 3s → 熔断', () => {
  const fresh = evaluateStaleness({
    nowMs: BAR_CLOSED_AT + OFFSET,
    latestClosedBarTimeMs: NOON_OPEN,
    lastSeenClosedBarTimeMs: NOON_OPEN - HOUR,
    barIntervalMs: HOUR,
    entryOffsetMs: OFFSET,
    closeDelayToleranceMs: 3000,
  });
  assert.equal(fresh.stale, false, `delay=${fresh.delayMs}`);
  assert.equal(fresh.observedNewBar, true);

  const late = evaluateStaleness({
    nowMs: BAR_CLOSED_AT + OFFSET + 4000,
    latestClosedBarTimeMs: NOON_OPEN,
    lastSeenClosedBarTimeMs: NOON_OPEN - HOUR,
    barIntervalMs: HOUR,
    entryOffsetMs: OFFSET,
    closeDelayToleranceMs: 3000,
  });
  assert.equal(late.stale, true);
  assert.equal(late.reason, 'CLOSE_DELAY');
});

test('盘中重复观测同一根 K 线不触发收线延迟（否则健康状态会被误判）', () => {
  const evaluation = evaluateStaleness({
    nowMs: BAR_CLOSED_AT + 30 * 60_000, // 收盘 30 分钟后
    latestClosedBarTimeMs: NOON_OPEN,
    lastSeenClosedBarTimeMs: NOON_OPEN,
    barIntervalMs: HOUR,
    entryOffsetMs: OFFSET,
    closeDelayToleranceMs: 3000,
  });
  assert.equal(evaluation.observedNewBar, false);
  assert.equal(evaluation.stale, false);
});

test('StaleGuard：必须同时满足「有 WS 帧」与「K 线新鲜」才放行（两者各自独立解除）', () => {
  const now = BAR_CLOSED_AT + OFFSET;
  const guard = new StaleGuard(
    { barIntervalMs: HOUR, entryOffsetMs: OFFSET, closeDelayToleranceMs: 3000, consecutiveErrorsToHalt: 2, recoveryCycles: 2, now: () => now },
    () => {},
  );
  // 只有 REST 探针：仍然熔断（没有帧 = 断流）
  guard.bootstrap(NOON_OPEN, now);
  guard.bootstrap(NOON_OPEN, now);
  assert.equal(guard.state().status, 'HALT_NEW_ENTRIES');
  assert.equal(guard.state().reason, 'WS_STALL');
  assert.equal(guard.state().subStates.wsSilent, true);

  // 1 帧还不够，连续 2 帧才解除
  guard.recordFrame(now);
  assert.equal(guard.isHealthy, false);
  guard.recordFrame(now);
  assert.equal(guard.isHealthy, true);
});

test('StaleGuard：REST 连续失败 2 次熔断，只有连续成功周期能解除', () => {
  const now = BAR_CLOSED_AT + OFFSET;
  const guard = new StaleGuard(
    { barIntervalMs: HOUR, entryOffsetMs: OFFSET, closeDelayToleranceMs: 3000, consecutiveErrorsToHalt: 2, recoveryCycles: 2, now: () => now },
    () => {},
  );
  guard.bootstrap(NOON_OPEN, now);
  guard.bootstrap(NOON_OPEN, now);
  guard.recordFrame(now);
  guard.recordFrame(now);
  assert.equal(guard.isHealthy, true);

  guard.recordError('boom-1', now);
  assert.equal(guard.isHealthy, true, '单次失败还不熔断');
  guard.recordError('boom-2', now);
  assert.equal(guard.state().status, 'HALT_NEW_ENTRIES');
  assert.equal(guard.state().reason, 'REST_ERRORS');

  guard.recordSuccess(NOON_OPEN, now);
  assert.equal(guard.isHealthy, false, '1 个成功周期还不够');
  guard.recordSuccess(NOON_OPEN, now);
  assert.equal(guard.isHealthy, true);
});

test('StaleGuard：WS 断流立即熔断；REST 探针不能解除，只有真实帧可以', () => {
  const now = BAR_CLOSED_AT + OFFSET;
  const guard = new StaleGuard(
    { barIntervalMs: HOUR, entryOffsetMs: OFFSET, closeDelayToleranceMs: 3000, consecutiveErrorsToHalt: 2, recoveryCycles: 2, now: () => now },
    () => {},
  );
  guard.bootstrap(NOON_OPEN, now);
  guard.bootstrap(NOON_OPEN, now);
  guard.recordFrame(now);
  guard.recordFrame(now);
  assert.equal(guard.isHealthy, true);

  guard.recordWsStall('WS 静默 60s');
  assert.equal(guard.state().status, 'HALT_NEW_ENTRIES');
  assert.equal(guard.state().reason, 'WS_STALL');

  // 混沌 C2 抓到的真实缺陷：重连成功但依旧静默时，REST 成功不能当成 WS 恢复
  guard.recordSuccess(NOON_OPEN, now);
  guard.recordSuccess(NOON_OPEN, now);
  guard.recordSuccess(NOON_OPEN, now);
  assert.equal(guard.isHealthy, false, 'REST 探针不得解除 WS 断流');

  guard.recordFrame(now);
  assert.equal(guard.isHealthy, false);
  guard.recordFrame(now);
  assert.equal(guard.isHealthy, true);
});

test('BarScheduler：断点续跑最多补 catchUpMaxBars 根', () => {
  const ticks: number[] = [];
  const scheduler = new BarScheduler({
    barIntervalMs: HOUR,
    entryOffsetMs: OFFSET,
    catchUpMaxBars: 3,
    onTick: (tick) => {
      ticks.push(tick.barOpenMs);
    },
    now: () => NOON_OPEN,
    logger: () => {},
  });
  const first = scheduler.buildTicks(BAR_CLOSED_AT + OFFSET);
  assert.equal(first.length, 1, '首次只有一根');
  assert.equal(first[0]!.barOpenMs, NOON_OPEN);

  // 人工把水位停在 5 根之前 → 只补 3 根，按时间正序
  (scheduler as unknown as { lastProcessedBarOpenMs: number }).lastProcessedBarOpenMs = NOON_OPEN - 6 * HOUR;
  const catchUp = scheduler.buildTicks(BAR_CLOSED_AT + OFFSET);
  assert.equal(catchUp.length, 3);
  assert.deepEqual(
    catchUp.map((tick) => tick.barOpenMs),
    [NOON_OPEN - 2 * HOUR, NOON_OPEN - HOUR, NOON_OPEN],
  );

  // 没有缺口 → 不跑
  (scheduler as unknown as { lastProcessedBarOpenMs: number }).lastProcessedBarOpenMs = NOON_OPEN;
  assert.equal(scheduler.buildTicks(BAR_CLOSED_AT + OFFSET).length, 0, '已经处理到最新一根 → 不重复跑');
});



test('isCatchUpBar：只有最新已收盘 bar 允许执行交易', () => {
  assert.equal(isCatchUpBar(NOON_OPEN, NOON_OPEN), false, '最新一根应执行');
  assert.equal(isCatchUpBar(NOON_OPEN - HOUR, NOON_OPEN), true, '补跑一根必须跳过');
  assert.equal(isCatchUpBar(NOON_OPEN - 2 * HOUR, NOON_OPEN), true, '补跑多根必须跳过');
});
