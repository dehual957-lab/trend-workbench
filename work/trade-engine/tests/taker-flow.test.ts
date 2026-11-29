import assert from 'node:assert/strict';
import test from 'node:test';

import { fetchTakerFlow, parseTakerFlow } from '../src/scanner/taker-flow.ts';

function row(openMs: number, volume: number, takerBuy: number): Array<string | number> {
  return [openMs, '1', '1', '1', '1', String(volume), openMs + 59_999, '1', 1, String(takerBuy), '1', '0'];
}

test('主动买卖流：只统计 closeTime < endMs 的已收盘 1m K 线', () => {
  const endMs = 1_800_000_000_000;
  const rows = [
    row(endMs - 120_000, 10, 7),
    row(endMs - 60_000, 30, 9),
    // 这一根收盘时间 >= endMs，必须被排除
    row(endMs - 1, 99, 99),
  ];
  const flow = parseTakerFlow(rows, endMs);
  assert.ok(flow);
  assert.equal(flow!.buyVolume, 16);
  assert.equal(flow!.sellVolume, 24);
  assert.equal(flow!.minutes, 2);
  assert.equal(flow!.buyShare, 16 / 40);
});

test('主动买卖流：异常字段/零成交返回 null', () => {
  assert.equal(parseTakerFlow([], 1), null);
  assert.equal(parseTakerFlow([row(0, 0, 0)], 60_000), null);
  assert.equal(parseTakerFlow([row(0, 10, 11)], 60_000), null);
  assert.equal(parseTakerFlow([['bad']], 60_000), null);
});

test('主动买卖流：上游非 200 或网络异常时返回 null，不抛异常', async () => {
  const failing = (async () => new Response('nope', { status: 500 })) as unknown as typeof fetch;
  const throwing = (async () => {
    throw new Error('network down');
  }) as unknown as typeof fetch;
  assert.equal(await fetchTakerFlow({ baseUrl: 'https://example.invalid', symbol: 'ETHUSDT', endMs: Date.now(), fetcher: failing }), null);
  assert.equal(await fetchTakerFlow({ baseUrl: 'https://example.invalid', symbol: 'ETHUSDT', endMs: Date.now(), fetcher: throwing }), null);
});