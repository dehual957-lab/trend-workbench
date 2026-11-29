/**
 * WS 活性信号：wsapi 模式（合约 WebSocket API 心跳）。
 * 用于主网行情流被地区限制、但 REST 与 WS API 正常的环境。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_WS_API_URL, KlineFeed } from '../src/scanner/market-feed.ts';
import { MiniWsServer } from './support/mini-ws-server.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('wsapi 模式：ping 的 pong 被算作活性帧，不会误判断流', async () => {
  const ws = new MiniWsServer();
  await ws.start();
  ws.respondToClientFrames();
  const feed = new KlineFeed({
    wsBaseUrl: 'ws://127.0.0.1:1',
    symbols: ['ETHUSDT'],
    interval: '1h',
    mode: 'wsapi',
    wsApiUrl: ws.url,
    heartbeatMs: 50,
    stallMs: 400,
    reconnectBaseMs: 50,
  });
  const events: string[] = [];
  feed.subscribe((event) => events.push(event.type));
  try {
    feed.start();
    await sleep(500);
    assert.ok(feed.status().frames >= 2, `心跳应产生帧，实际 ${feed.status().frames}`);
    assert.equal(feed.status().stalled, false);
    assert.ok(!events.includes('stalled'));
  } finally {
    feed.stop();
    await ws.stop();
  }
});

test('wsapi 模式：pong 停止后静默超阈值 → stalled（K 线数据不参与判定）', async () => {
  const ws = new MiniWsServer();
  await ws.start();
  ws.respondToClientFrames();
  const feed = new KlineFeed({
    wsBaseUrl: 'ws://127.0.0.1:1',
    symbols: ['ETHUSDT'],
    interval: '1h',
    mode: 'wsapi',
    wsApiUrl: ws.url,
    heartbeatMs: 50,
    stallMs: 400,
    reconnectBaseMs: 50,
  });
  const events: string[] = [];
  feed.subscribe((event) => events.push(event.type));
  try {
    feed.start();
    await sleep(300);
    assert.ok(feed.status().frames > 0);
    ws.stopResponding();
    await sleep(900);
    assert.ok(events.includes('stalled'), '停止响应后必须判成断流');
  } finally {
    feed.stop();
    await ws.stop();
  }
});

test('默认 wsapi 端点与 stream 模式默认值', () => {
  assert.equal(DEFAULT_WS_API_URL, 'wss://ws-fapi.binance.com/ws-fapi/v1');
  const feed = new KlineFeed({ wsBaseUrl: 'wss://fstream.binance.com/ws', symbols: ['ETHUSDT'], interval: '1h' });
  assert.equal(feed.status().frames, 0);
  feed.stop();
});