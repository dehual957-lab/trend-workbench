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

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  private readonly handlers = new Map<string, Array<(ev?: unknown) => void>>();
  closed = false;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  addEventListener(type: string, fn: (ev?: unknown) => void): void {
    const list = this.handlers.get(type) ?? [];
    list.push(fn);
    this.handlers.set(type, list);
  }
  send(_data: string): void {}
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
  emit(type: string, ev?: unknown): void {
    if (type === 'open') this.readyState = 1;
    if (type === 'close') this.readyState = 3;
    for (const fn of this.handlers.get(type) ?? []) fn(ev);
  }
}

test('回归：旧 socket 异步 close 不得追杀新连接形成每秒断连风暴', async () => {
  FakeWebSocket.instances = [];
  let nowMs = 1_000_000;
  const reconnects: Array<{ attempt: number; delayMs: number }> = [];
  const feed = new KlineFeed({
    wsBaseUrl: 'wss://fstream.binance.com/ws',
    symbols: ['BTCUSDT'],
    interval: '4h',
    mode: 'wsapi',
    heartbeatMs: 5000,
    stallMs: 1000,
    reconnectBaseMs: 20,
    maxReconnectDelayMs: 500,
    stableResetMs: 5000,
    watchdogIntervalMs: 50,
    now: () => nowMs,
    WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
  });
  feed.subscribe((ev) => {
    if (ev.type === 'reconnect') reconnects.push({ attempt: ev.attempt, delayMs: ev.delayMs });
  });
  try {
    feed.start();
    assert.equal(FakeWebSocket.instances.length, 1);
    const sock1 = FakeWebSocket.instances[0]!;
    sock1.emit('open');

    // 推进时钟触发一次静默重连：feed 会先 detach 并 close sock1，然后 20ms 后建 sock2
    nowMs += 1500;
    await sleep(120);
    assert.equal(FakeWebSocket.instances.length, 2, '应建立第 2 个新连接');
    const sock2 = FakeWebSocket.instances[1]!;
    sock2.emit('open');
    sock2.emit('message', { data: '{"status":200}' });
    const reconnectCountAfterSock2 = reconnects.length;

    // 模拟 sock1 的 close 事件延迟到达：绝不能打断 sock2 或触发新一轮重连
    sock1.emit('close');
    await sleep(100);
    assert.equal(sock2.closed, false, '旧 socket 延迟 close 不得关闭新连接');
    assert.equal(FakeWebSocket.instances.length, 2, '不得触发自我追尾重连风暴');
    assert.equal(reconnects.length, reconnectCountAfterSock2);
    assert.equal(feed.status().connected, true);
  } finally {
    feed.stop();
  }
});

test('回归：秒连秒断不重置退避计数（严格指数退避）且空连 open 不解除 stalled', async () => {
  FakeWebSocket.instances = [];
  let nowMs = 2_000_000;
  const reconnects: Array<{ attempt: number; delayMs: number }> = [];
  const events: string[] = [];
  const feed = new KlineFeed({
    wsBaseUrl: 'wss://fstream.binance.com/ws',
    symbols: ['BTCUSDT'],
    interval: '4h',
    mode: 'wsapi',
    heartbeatMs: 5000,
    stallMs: 500,
    reconnectBaseMs: 20,
    maxReconnectDelayMs: 200,
    stableResetMs: 30_000,
    watchdogIntervalMs: 50,
    now: () => nowMs,
    WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
  });
  feed.subscribe((ev) => {
    events.push(ev.type);
    if (ev.type === 'reconnect') reconnects.push({ attempt: ev.attempt, delayMs: ev.delayMs });
  });
  try {
    feed.start();
    // 第 1 次：秒连秒断（未满 stableResetMs，无消息帧）
    FakeWebSocket.instances[0]!.emit('open');
    nowMs += 50;
    FakeWebSocket.instances[0]!.emit('close');
    await sleep(40);

    // 第 2 次：再次秒连秒断，且此时静默超过 stallMs
    assert.equal(FakeWebSocket.instances.length, 2);
    FakeWebSocket.instances[1]!.emit('open');
    nowMs += 600;
    await sleep(70); // watchdog 应判成 stalled
    assert.equal(feed.status().stalled, true);

    // 第 3 次：仅触发 open 但没有收到帧，stalled 必须保持 true
    await sleep(80);
    const latest = FakeWebSocket.instances.at(-1)!;
    latest.emit('open');
    assert.equal(feed.status().stalled, true, '空连 open 未收帧前不得假装已恢复');
    assert.ok(!events.includes('recovered'), '未收帧前不得发射 recovered');

    // 验证退避延迟是严格递增而非永远卡在 20ms
    assert.ok(reconnects.length >= 2);
    assert.equal(reconnects[0]!.delayMs, 20);
    assert.equal(reconnects[1]!.delayMs, 40);

    // 真正收到有效帧且稳定存活达到 stableResetMs 后，解除 stalled 且重置 attempt
    nowMs += 31_000;
    latest.emit('message', { data: '{"status":200}' });
    assert.equal(feed.status().stalled, false);
    assert.ok(events.includes('recovered'));

    const beforeNextDrop = reconnects.length;
    latest.emit('close');
    assert.equal(reconnects[beforeNextDrop]!.delayMs, 20, '稳定存活达标后退避计数应复位');
  } finally {
    feed.stop();
  }
});