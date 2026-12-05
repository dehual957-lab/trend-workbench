import assert from 'node:assert/strict';
import test from 'node:test';

import { PeriodicGuard } from '../src/execution/periodic-guard.ts';

test('PeriodicGuard：上一轮未结束时重叠轮次直接跳过', async () => {
  const logs: string[] = [];
  const guard = new PeriodicGuard('周期对账', (line) => logs.push(line));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let firstRan = false;
  let secondRan = false;

  const first = guard.run(async () => {
    firstRan = true;
    await gate;
  });
  await Promise.resolve();
  assert.equal(guard.busy, true);

  const second = await guard.run(async () => {
    secondRan = true;
  });
  assert.equal(second, false);
  assert.equal(secondRan, false);
  assert.match(logs.join('\n'), /上一轮仍未结束，跳过本轮/);

  release();
  assert.equal(await first, true);
  assert.equal(firstRan, true);
  assert.equal(guard.busy, false);
});

test('PeriodicGuard：顺序执行时每轮都跑', async () => {
  const guard = new PeriodicGuard('熔断巡检');
  const seen: number[] = [];
  assert.equal(await guard.run(async () => { seen.push(1); }), true);
  assert.equal(await guard.run(async () => { seen.push(2); }), true);
  assert.deepEqual(seen, [1, 2]);
});

test('PeriodicGuard：任务抛错后释放闸门，后续轮次仍可执行', async () => {
  const guard = new PeriodicGuard('周期对账');
  await assert.rejects(
    guard.run(async () => {
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal(guard.busy, false);
  let ran = false;
  assert.equal(await guard.run(async () => { ran = true; }), true);
  assert.equal(ran, true);
});