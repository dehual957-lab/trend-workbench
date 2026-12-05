/**
 * 4 类实盘故障注入混沌测试（契约 §六 Stage 1 交付项 3，每类 10 次）。
 *
 *   C1 发包后 50ms 强杀重启 —— Write-Ahead 意图 + 启动自愈对账
 *   C2 WS 断流             —— 行情新鲜度硬熔断（压缩阈值 10 次 + 真实 60s 阈值 1 次）
 *   C3 429/502/ETIMEDOUT  —— 超时必先查单，重复下单 = 0
 *   C4 部分成交 + 止损保护  —— 保护单按实际成交量挂出，防反手
 *
 * 强制指标（跨全部用例汇总）：
 *   重复下单 = 0；裸奔仓位 > 5s = 0；重启 10s 内对账一致率 = 100%
 *
 * 守护进程是真的子进程，交易所是真的 HTTP 服务（本地 mock，含 HMAC 校验），
 * 所以 SIGKILL 会真的打断「下单成功 → 落库」之间的窗口。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { MiniWsServer, klineFrame } from './support/mini-ws-server.ts';
import { MockBinanceServer } from './support/mock-binance-server.ts';
import { daemonEnv, spawnDaemon } from './support/daemon-harness.ts';

const ENGINE_ROOT = path.resolve(import.meta.dirname, '..');
const ITERATIONS = 10;
const NAKED_LIMIT_MS = 5000;
const RECONCILE_LIMIT_MS = 10_000;

interface ChaosMetrics {
  duplicateOrders: number;
  nakedViolations: number;
  reconcileClean: number;
  reconcileTotal: number;
  reversals: number;
  iterations: Record<string, number>;
}

const metrics: ChaosMetrics = {
  duplicateOrders: 0,
  nakedViolations: 0,
  reconcileClean: 0,
  reconcileTotal: 0,
  reversals: 0,
  iterations: { C1: 0, C2: 0, C3: 0, C4: 0 },
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function workdir(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `tw-chaos-${label}-`));
}

/**
 * 只启用 ETHUSDT 的临时配置：混沌用例要断言「恰好一条意图」，
 * 若同时启用 SOL，会出现「ETH 入场失败后 SOL 接着开仓」这种合法的第二条意图。
 */
function singleSymbolConfig(dir: string): string {
  const base = JSON.parse(fs.readFileSync(path.join(ENGINE_ROOT, 'config', 'ai-live.json'), 'utf8')) as {
    symbols: Array<{ symbol: string; enabled: boolean }>;
  };
  base.symbols = base.symbols.map((item) => ({ ...item, enabled: item.symbol === 'ETHUSDT' }));
  // 混沌用例验证执行/故障链路（单次扫描即下单）；冻结生命周期、4h逆势与净RR成本过滤由专测覆盖。
  (base as Record<string, unknown>).planLifecycle = false;
  (base as Record<string, unknown>).entryMode = 'market';
  (base as Record<string, unknown>).counterTrendGuard = false;
  (base as Record<string, unknown>).estimatedRoundTripCostPct = 0.0001;
  const file = path.join(dir, 'ai-live.chaos.json');
  fs.writeFileSync(file, JSON.stringify(base, null, 2), 'utf8');
  return file;
}

/** 只读打开守护进程正在写的库（WAL 允许并发读） */
function readOnly<T>(dbPath: string, fn: (db: DatabaseSync) => T): T {
  if (!fs.existsSync(dbPath)) return fn(new DatabaseSync(':memory:'));
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function countRows(dbPath: string, sql: string): number {
  try {
    return readOnly(dbPath, (db) => {
      const rows = db.prepare(sql).all() as Array<{ c: number }>;
      return Number(rows[0]?.c ?? 0);
    });
  } catch {
    return -1;
  }
}

function readFeedStatus(dbPath: string): string {
  try {
    return readOnly(dbPath, (db) => {
      const rows = db.prepare('SELECT feed_status FROM engine_health WHERE id = 1').all() as Array<{ feed_status: string }>;
      return rows[0]?.feed_status ?? 'MISSING';
    });
  } catch {
    return 'MISSING';
  }
}

function readIntents(dbPath: string): Array<{ client_order_id: string; state: string; net_filled_qty: number; realized_pnl_usd: number | null }> {
  try {
    return readOnly(dbPath, (db) =>
      db.prepare('SELECT client_order_id, state, net_filled_qty, realized_pnl_usd FROM trade_intents ORDER BY id').all() as Array<{
        client_order_id: string;
        state: string;
        net_filled_qty: number;
        realized_pnl_usd: number | null;
      }>,
    );
  } catch {
    return [];
  }
}

// ══════════════════════════════════════════════════════════════════════
// C1：发包后 50ms 强杀 → 重启自愈
// ══════════════════════════════════════════════════════════════════════

test('C1 混沌：发包后 50ms 强杀，重启后对账自愈（10 次）', { timeout: 900_000 }, async () => {
  for (let iteration = 1; iteration <= ITERATIONS; iteration += 1) {
    metrics.iterations.C1 += 1;
    const mock = new MockBinanceServer();
    await mock.start();
    const ws = new MiniWsServer();
    await ws.start();
    const dir = workdir(`c1-${iteration}`);
    const dbPath = path.join(dir, 'ledger.sqlite');
    const configPath = singleSymbolConfig(dir);
    const base = {
      configPath,
      baseUrl: mock.baseUrl,
      wsUrl: ws.url,
      dbPath,
      logDir: path.join(dir, 'logs'),
      scanOnStartMs: 700,
      httpTimeoutMs: 6000,
    };
    // 第一个进程：巡检间隔 5s（真实值 60s），保证 50ms 强杀一定落在
    // 「下单成功 → 落库/挂保护单」之间，而不是被自己的巡检抢先补挂
    const envFirst = daemonEnv({ ...base, extra: { TRADE_ENGINE_RECONCILE_MS: '5000' } });
    // 第二个进程：巡检 500ms，验证启动自愈 + 后续巡检双保险
    const env = daemonEnv({ ...base, extra: { TRADE_ENGINE_RECONCILE_MS: '500' } });
    ws.startFrames(150, () => klineFrame('ETHUSDT', Date.now() - 3_600_000, false));
    // 先成交，再把响应拖住 9s：让「交易所已成交但客户端不知情」成为既定事实
    mock.configure({ holdEntryResponseMs: 9000 });
    const first = spawnDaemon({ engineRoot: ENGINE_ROOT, env: envFirst });
    let second: ReturnType<typeof spawnDaemon> | null = null;
    try {
      const submitted = await mock.waitFor((state) => state.counters.marketOrderRequests > 0, 30_000);
      assert.ok(submitted, `C1#${iteration}: 守护进程没有下出入场单\n${first.logs.slice(-25).join('\n')}`);
      await sleep(50); // 契约：发包后 50ms 强杀
      const killedAt = Date.now();
      first.child.kill('SIGKILL');
      await first.waitForExit(10_000);

      mock.configure({ holdEntryResponseMs: 0 });
      second = spawnDaemon({ engineRoot: ENGINE_ROOT, env });
      const reconciled = await second.waitForLog(/启动对账 clean=true/, 20_000);
      const reconcileMs = Date.now() - killedAt;
      metrics.reconcileTotal += 1;
      if (reconciled && reconcileMs <= RECONCILE_LIMIT_MS) metrics.reconcileClean += 1;
      assert.ok(reconciled, `C1#${iteration}: 重启后 20s 内没有完成对账\n${second.logs.slice(-25).join('\n')}`);
      assert.ok(reconcileMs <= RECONCILE_LIMIT_MS, `C1#${iteration}: 重启对账耗时 ${reconcileMs}ms > ${RECONCILE_LIMIT_MS}ms`);

      const stopPlaced = await mock.waitFor(
        (state) => state.orders.some((order) => order.type === 'STOP_MARKET' && order.status === 'NEW'),
        15_000,
      );
      assert.ok(stopPlaced, `C1#${iteration}: 重启后没有补挂止损`);

      const state = mock.snapshot();
      metrics.duplicateOrders += state.counters.duplicateClientOrderId;
      metrics.reversals += state.counters.reversed;
      assert.equal(state.counters.marketOrderRequests, 1, `C1#${iteration}: 重复下单 ${state.counters.marketOrderRequests} 笔`);
      assert.equal(state.counters.duplicateClientOrderId, 0, `C1#${iteration}: 出现重复 clientOrderId`);
      assert.equal(state.counters.reversed, 0, `C1#${iteration}: 出现反手仓位`);

      const position = state.positions[0];
      assert.ok(position, `C1#${iteration}: 重启后持仓丢失`);
      const stop = state.orders.find((order) => order.type === 'STOP_MARKET' && order.status === 'NEW')!;
      assert.equal(stop.origQty, Math.abs(position.positionAmt), `C1#${iteration}: 保护单数量与持仓不一致`);
      assert.equal(stop.reduceOnly, true);

      const naked = /NAKED_POSITION_RECOVERED intentId=\d+ symbol=\S+ nakedMs=(\d+)/.exec(second.logs.join('\n'));
      const nakedMs = naked ? Number(naked[1]) : Number.NaN;
      assert.ok(Number.isFinite(nakedMs), `C1#${iteration}: 没有输出裸奔时长日志\n${second.logs.slice(-30).join('\n')}`);
      if (nakedMs > NAKED_LIMIT_MS) metrics.nakedViolations += 1;
      assert.ok(nakedMs <= NAKED_LIMIT_MS, `C1#${iteration}: 裸奔 ${nakedMs}ms > ${NAKED_LIMIT_MS}ms`);

      const intents = readIntents(dbPath);
      assert.equal(intents.length, 1, `C1#${iteration}: trade_intents 行数 ${intents.length}`);
      assert.equal(intents[0]!.state, 'EXIT_PROTECTED');
      assert.ok(intents[0]!.net_filled_qty > 0);

      console.log(
        `[C1#${iteration}] OK reconcileMs=${reconcileMs} nakedMs=${nakedMs} qty=${intents[0]!.net_filled_qty} stopQty=${stop.origQty}`,
      );
    } finally {
      if (second) await second.stop('SIGTERM');
      first.child.kill('SIGKILL');
      await ws.stop();
      await mock.stop();
    }
  }
});

// ══════════════════════════════════════════════════════════════════════
// C2：WS 断流
// ══════════════════════════════════════════════════════════════════════

test('C2 混沌：WS 断流 → HALT_NEW_ENTRIES，恢复需连续健康证据（10 次）', { timeout: 900_000 }, async () => {
  for (let iteration = 1; iteration <= ITERATIONS; iteration += 1) {
    metrics.iterations.C2 += 1;
    const mock = new MockBinanceServer();
    await mock.start();
    const ws = new MiniWsServer();
    await ws.start();
    const dir = workdir(`c2-${iteration}`);
    const dbPath = path.join(dir, 'ledger.sqlite');
    const configPath = singleSymbolConfig(dir);
    const env = daemonEnv({
      configPath,
      baseUrl: mock.baseUrl,
      wsUrl: ws.url,
      dbPath,
      logDir: path.join(dir, 'logs'),
      scanOnStartMs: 3600,
      httpTimeoutMs: 5000,
      // 压缩阈值必须大于重连退避的起始值(1s)，否则守护进程会在恢复瞬间被再次判成断流（真实 60s 阈值下不会发生）
      wsStallMs: 1500,
      extra: { TRADE_ENGINE_RECONCILE_MS: '500' },
    });
    ws.startFrames(100, () => klineFrame('ETHUSDT', Date.now() - 3_600_000, false));
    const daemon = spawnDaemon({ engineRoot: ENGINE_ROOT, env });
    try {
      await sleep(600);
      ws.stopFrames(); // 断流：连接还在，但没有任何帧
      const halted = await daemon.waitForLog(/HALT_NEW_ENTRIES: WS 断流/, 20_000);
      assert.ok(halted, `C2#${iteration}: 断流未被检测\n${daemon.logs.slice(-25).join('\n')}`);

      // 断流期间触发的收线扫描必须被拦住（不产生决策、不下单）
      await sleep(4000);
      const decisions = countRows(dbPath, 'SELECT COUNT(*) AS c FROM ai_decisions');
      assert.equal(decisions, 0, `C2#${iteration}: 断流期间产生了 ${decisions} 条决策`);
      assert.equal(mock.snapshot().counters.marketOrderRequests, 0, `C2#${iteration}: 断流期间下了单`);

      // 恢复推送 → 连续 2 帧 + 连续 2 个新鲜周期后才解除
      ws.startFrames(100, () => klineFrame('ETHUSDT', Date.now() - 3_600_000, false));
      const recovered = await daemon.waitForLog(/HEALTHY 恢复/, 20_000);
      assert.ok(recovered, `C2#${iteration}: 没有在恢复后解除熔断\n${daemon.logs.slice(-25).join('\n')}`);

      let feedStatus = 'MISSING';
      for (let attempt = 0; attempt < 80; attempt += 1) {
        feedStatus = readFeedStatus(dbPath);
        if (feedStatus === 'HEALTHY') break;
        await sleep(100);
      }
      assert.equal(feedStatus, 'HEALTHY', `C2#${iteration}: engine_health.feed_status=${feedStatus}`);

      metrics.duplicateOrders += mock.snapshot().counters.duplicateClientOrderId;
      metrics.reversals += mock.snapshot().counters.reversed;
      console.log(`[C2#${iteration}] OK stall-detected + recovery decisions=0`);
    } finally {
      await daemon.stop('SIGTERM');
      await ws.stop();
      await mock.stop();
    }
  }
});

test('C2-full 混沌：真实 60s WS 断流长跑（1 次，默认阈值不打折）', { timeout: 240_000 }, async () => {
  const mock = new MockBinanceServer();
  await mock.start();
  const ws = new MiniWsServer();
  await ws.start();
  const dir = workdir('c2-full');
  const dbPath = path.join(dir, 'ledger.sqlite');
  const configPath = singleSymbolConfig(dir);
  // 2026-12-05：对账从 1000ms 提到 3000ms。1s 节拍下每个周期都要打
  // openOrders(weight 40) + openAlgoOrders(40)，约 26s 就会把本地权重限流 2100 打满，
  // guard 会先进 REST-HALT，导致「WS 断流」这一跳的 HEALTHY→HALT 日志不再产生，
  // 测试变成依赖时序的偶发失败。3s 节拍（≈1820/分钟）仍远低于硬顶，且不影响本用例
  // 要验证的东西：默认 60s 阈值、且检测不早于 55s。
  const env = daemonEnv({
    configPath,
    baseUrl: mock.baseUrl,
    wsUrl: ws.url,
    dbPath,
    logDir: path.join(dir, 'logs'),
    scanOnStartMs: 65_000,
    httpTimeoutMs: 5000,
    extra: { TRADE_ENGINE_RECONCILE_MS: '3000' },
  });
  ws.startFrames(500, () => klineFrame('ETHUSDT', Date.now() - 3_600_000, false));
  const daemon = spawnDaemon({ engineRoot: ENGINE_ROOT, env });
  try {
    await sleep(1500);
    const stallStartedAt = Date.now();
    ws.stopFrames();
    const halted = await daemon.waitForLog(/HALT_NEW_ENTRIES: WS 断流/, 80_000);
    assert.ok(halted, '60s 断流未被检测');
    const detectedAfterMs = Date.now() - stallStartedAt;
    assert.ok(detectedAfterMs >= 55_000, `断流检测过早：${detectedAfterMs}ms < 55000ms`);
    console.log(`[C2-full] OK 默认 60s 阈值生效，检测耗时 ${Math.round(detectedAfterMs / 1000)}s`);
  } finally {
    await daemon.stop('SIGTERM');
    await ws.stop();
    await mock.stop();
  }
});

// ══════════════════════════════════════════════════════════════════════
// C3：429 / 502 / ETIMEDOUT 注入
// ══════════════════════════════════════════════════════════════════════

test('C3 混沌：429/502/ETIMEDOUT 注入下重复下单 = 0（10 次）', { timeout: 900_000 }, async () => {
  const kinds = ['http429', 'http502', 'http502-after', 'timeout'] as const;
  for (let iteration = 1; iteration <= ITERATIONS; iteration += 1) {
    metrics.iterations.C3 += 1;
    const kind = kinds[(iteration - 1) % kinds.length]!;
    const mock = new MockBinanceServer();
    await mock.start();
    const ws = new MiniWsServer();
    await ws.start();
    const dir = workdir(`c3-${iteration}`);
    const dbPath = path.join(dir, 'ledger.sqlite');
    const configPath = singleSymbolConfig(dir);
    const env = daemonEnv({
      configPath,
      baseUrl: mock.baseUrl,
      wsUrl: ws.url,
      dbPath,
      logDir: path.join(dir, 'logs'),
      scanOnStartMs: 700,
      httpTimeoutMs: 450,
      extra: { TRADE_ENGINE_RECONCILE_MS: '700' },
    });
    ws.startFrames(150, () => klineFrame('ETHUSDT', Date.now() - 3_600_000, false));
    mock.setFault('/fapi/v1/order', { kind, remaining: 1 });
    const daemon = spawnDaemon({ engineRoot: ENGINE_ROOT, env });
    try {
      await sleep(6000);
      const state = mock.snapshot();
      metrics.duplicateOrders += state.counters.duplicateClientOrderId;
      metrics.reversals += state.counters.reversed;
      assert.equal(state.counters.duplicateClientOrderId, 0, `C3#${iteration}(${kind}): 出现重复 clientOrderId`);
      assert.ok(state.counters.marketOrderRequests <= 1, `C3#${iteration}(${kind}): 入场单 ${state.counters.marketOrderRequests} 笔`);

      const intents = readIntents(dbPath);
      assert.equal(intents.length, 1, `C3#${iteration}(${kind}): 意图行数 ${intents.length}`);

      if (state.positions.length > 0) {
        // 「502-after」这类：交易所已成交但响应丢失 → 必须查单采纳并挂上保护单
        const stop = state.orders.find((order) => order.type === 'STOP_MARKET' && order.status === 'NEW');
        assert.ok(stop, `C3#${iteration}(${kind}): 有持仓但没有保护单`);
        assert.equal(stop!.origQty, Math.abs(state.positions[0]!.positionAmt));
        assert.equal(intents[0]!.state, 'EXIT_PROTECTED');
      } else {
        assert.ok(
          ['CANCELED', 'CLOSED'].includes(intents[0]!.state),
          `C3#${iteration}(${kind}): 无持仓但意图状态为 ${intents[0]!.state}`,
        );
      }
      console.log(
        `[C3#${iteration}] kind=${kind} orders=${state.counters.marketOrderRequests} state=${intents[0]!.state} dup=${state.counters.duplicateClientOrderId}`,
      );
    } finally {
      await daemon.stop('SIGTERM');
      await ws.stop();
      await mock.stop();
    }
  }
});

// ══════════════════════════════════════════════════════════════════════
// C4：部分成交 + 止损保护防反手
// ══════════════════════════════════════════════════════════════════════

test('C4 混沌：部分成交后按实际量挂保护单，止损平仓不反手（10 次）', { timeout: 900_000 }, async () => {
  for (let iteration = 1; iteration <= ITERATIONS; iteration += 1) {
    metrics.iterations.C4 += 1;
    const mock = new MockBinanceServer();
    await mock.start();
    const ws = new MiniWsServer();
    await ws.start();
    const dir = workdir(`c4-${iteration}`);
    const dbPath = path.join(dir, 'ledger.sqlite');
    const configPath = singleSymbolConfig(dir);
    const env = daemonEnv({
      configPath,
      baseUrl: mock.baseUrl,
      wsUrl: ws.url,
      dbPath,
      logDir: path.join(dir, 'logs'),
      scanOnStartMs: 700,
      httpTimeoutMs: 5000,
      extra: { TRADE_ENGINE_RECONCILE_MS: '500' },
    });
    ws.startFrames(150, () => klineFrame('ETHUSDT', Date.now() - 3_600_000, false));
    mock.configure({ fillFraction: 0.35 });
    const daemon = spawnDaemon({ engineRoot: ENGINE_ROOT, env });
    try {
      const protectedOk = await mock.waitFor(
        (state) => state.orders.some((order) => order.type === 'STOP_MARKET' && order.status === 'NEW'),
        30_000,
      );
      assert.ok(
        protectedOk,
        `C4#${iteration}: 部分成交后没有挂出止损\n--- daemon ---\n${daemon.logs.slice(-30).join('\n')}\n--- mock ---\n${JSON.stringify({
          counters: mock.snapshot().counters,
          orders: mock.snapshot().orders.map((order) => ({ cid: order.clientOrderId, type: order.type, status: order.status, ex: order.executedQty })),
        })}`,
      );

      const protectedState = mock.snapshot();
      const position = protectedState.positions[0];
      const stop = protectedState.orders.find((order) => order.type === 'STOP_MARKET' && order.status === 'NEW')!;
      assert.ok(position, `C4#${iteration}: 没有持仓`);
      const filledQty = Math.abs(position.positionAmt);
      assert.equal(stop.origQty, filledQty, `C4#${iteration}: 止损数量 ${stop.origQty} ≠ 实际成交 ${filledQty}`);
      assert.equal(stop.reduceOnly, true);
      const entryOrder = protectedState.orders.find((order) => order.type === 'MARKET')!;
      assert.ok(entryOrder.executedQty < entryOrder.origQty, `C4#${iteration}: 本用例应当是部分成交`);

      // 击穿止损 → 必须恰好平掉持仓且不反手
      mock.setPrice('ETHUSDT', Number((stop.stopPrice - 80).toFixed(2)));
      const flattened = await mock.waitFor((state) => state.positions.length === 0, 20_000);
      assert.ok(flattened, `C4#${iteration}: 止损没有触发平仓`);

      const after = mock.snapshot();
      metrics.duplicateOrders += after.counters.duplicateClientOrderId;
      metrics.reversals += after.counters.reversed;
      assert.equal(after.counters.reversed, 0, `C4#${iteration}: 出现反手`);
      assert.equal(after.counters.rejected, 0, `C4#${iteration}: 有 reduceOnly 被交易所拒绝（说明数量算错）`);
      assert.equal(after.counters.marketOrderRequests, 1, `C4#${iteration}: 入场单数量异常`);

      const closed = await daemon.waitForLog(/CLOSED ETHUSDT/, 20_000);
      assert.ok(closed, `C4#${iteration}: 本地没有补齐平仓记录`);
      const intents = readIntents(dbPath);
      assert.equal(intents[0]?.state, 'CLOSED');
      assert.ok((intents[0]?.realized_pnl_usd ?? 0) < 0, '止损平仓必须记成亏损');
      console.log(
        `[C4#${iteration}] OK planned=${entryOrder.origQty} filled=${entryOrder.executedQty} stopQty=${stop.origQty} pnl=${intents[0]?.realized_pnl_usd}`,
      );
    } finally {
      await daemon.stop('SIGTERM');
      await ws.stop();
      await mock.stop();
    }
  }
});

// ══════════════════════════════════════════════════════════════════════
// 汇总强制指标
// ══════════════════════════════════════════════════════════════════════

test('混沌测试强制指标汇总：重复下单=0 / 裸奔>5s=0 / 重启对账一致率=100%', () => {
  const rate = metrics.reconcileTotal === 0 ? 0 : (metrics.reconcileClean / metrics.reconcileTotal) * 100;
  console.log(
    `\n========== CHAOS SUMMARY ==========\n` +
      `iterations: ${JSON.stringify(metrics.iterations)}\n` +
      `duplicateOrders=${metrics.duplicateOrders}\n` +
      `nakedViolations(>${NAKED_LIMIT_MS}ms)=${metrics.nakedViolations}\n` +
      `reconcileWithin10s=${metrics.reconcileClean}/${metrics.reconcileTotal} (${rate.toFixed(1)}%)\n` +
      `reversals=${metrics.reversals}\n` +
      `===================================\n`,
  );
  assert.equal(metrics.duplicateOrders, 0, '重复下单必须为 0');
  assert.equal(metrics.nakedViolations, 0, '裸奔仓位 > 5s 必须为 0');
  assert.equal(metrics.reversals, 0, '反手仓位必须为 0');
  for (const [name, count] of Object.entries(metrics.iterations)) {
    assert.equal(count, ITERATIONS, `${name} 必须跑满 ${ITERATIONS} 次，实际 ${count}`);
  }
  assert.equal(metrics.reconcileTotal, ITERATIONS, 'C1 每次都应有对账结果');
  assert.equal(rate, 100, '重启 10s 内对账一致率必须 100%');
});

