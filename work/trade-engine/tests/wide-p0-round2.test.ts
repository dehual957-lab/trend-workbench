/**
 * 2026-12-05 半槽审计（三方交叉）确认 P0 的第二轮回归测试。
 *
 * 覆盖三条「测试全绿也照样出事」的缺口：
 *   ① 对账 DIRTY 永久死锁 —— 收敛 + DIRTY 降级只减仓（reconciler 侧见 wide-reconciler-cutover）
 *   ② equityCapUsd 截顶净值 → rv_20d / 峰值 / 22% 熔断集体失明
 *   ③ getTotalRealizedComponents 跨组合串账
 *
 * 每条都必须在修复前红、修复后绿。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { LiveConfigFileSchema, type LiveConfigFile, type WidePortfolioConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import { updateHealth } from '../src/db/ledger.ts';
import { WidePortfolioLedger } from '../src/db/wide-ledger.ts';
import { NetRebalancer } from '../src/execution/net-rebalancer.ts';
import { WideEmergencyFlattener } from '../src/execution/wide-emergency.ts';
import { WidePortfolioRunner } from '../src/execution/wide-runner.ts';
import { RiskLedger } from '../src/risk/guard.ts';
import { WideUniverseScanner } from '../src/scanner/wide-universe.ts';
import { ChaosSimBroker } from './support/chaos-sim-broker.ts';

const FOUR_HOURS_MS = 14_400_000;
const SEED_MS = 1_760_000_000_000;

function loadLive(overrides: Partial<LiveConfigFile> = {}): {
  liveConfig: LiveConfigFile;
  wideConfig: WidePortfolioConfig;
} {
  const raw = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'config/ai-live-wide-portb-2000.json'), 'utf8'),
  );
  const liveConfig = LiveConfigFileSchema.parse({
    ...raw,
    ...overrides,
    widePortfolio: { ...raw.widePortfolio, rebalanceHoursA: 4, executionDelayMinutes: 0 },
  });
  const wideConfig = liveConfig.widePortfolio;
  if (!wideConfig) throw new Error('缺少 widePortfolio');
  return { liveConfig, wideConfig };
}

function seedUniverse(broker: ChaosSimBroker, lastBarOpenSec: number): string[] {
  const symbols: string[] = [];
  for (let i = 1; i <= 10; i += 1) {
    const up = `R2UP${i}USDT`;
    const down = `R2DN${i}USDT`;
    broker.seedSymbol({
      symbol: up,
      basePrice: 10 + i,
      trendPerBar: 0.002 + i * 0.0002,
      quoteVol24h: 40_000_000 + i * 2_000_000,
      bars: 380,
      lastBarOpenSec,
    });
    broker.seedSymbol({
      symbol: down,
      basePrice: 100 + i * 2,
      trendPerBar: -(0.002 + i * 0.0002),
      quoteVol24h: 35_000_000 + i * 1_500_000,
      bars: 380,
      lastBarOpenSec,
    });
    symbols.push(up, down);
  }
  return symbols;
}

function buildRunner(input: {
  db: ReturnType<typeof openDatabase>;
  broker: ChaosSimBroker;
  liveConfig: LiveConfigFile;
  wideConfig: WidePortfolioConfig;
  portfolioId: string;
  now: () => number;
}) {
  const { db, broker, liveConfig, wideConfig, portfolioId, now } = input;
  const wideLedger = new WidePortfolioLedger(db);
  const riskLedger = new RiskLedger(db, {
    initialEquityUsd: liveConfig.accountEquityUsd,
    maxDailyLossPct: liveConfig.maxDailyLossPct,
    maxTotalDrawdownPct: liveConfig.maxTotalDrawdownPct,
    maxConsecutiveLosses: liveConfig.maxConsecutiveLosses,
    cooldownHours: liveConfig.cooldownHours,
    now,
  });
  const runner = new WidePortfolioRunner({
    db,
    broker,
    liveConfig,
    wideConfig,
    portfolioId,
    wideLedger,
    riskLedger,
    universeScanner: new WideUniverseScanner({
      broker,
      config: wideConfig,
      poolSize: 220,
      warmupBars: 380,
      concurrency: 6,
      clock: now,
    }),
    rebalancer: new NetRebalancer({
      broker,
      ledger: wideLedger,
      config: wideConfig,
      portfolioId,
      db,
      maxConcurrentPositions: liveConfig.maxConcurrentPositions,
      clock: now,
      sleep: async () => {},
      random: () => 0,
      feeRateOneWayPct: 0,
    }),
    emergencyFlattener: new WideEmergencyFlattener({
      db,
      broker,
      wideLedger,
      riskLedger,
      portfolioId,
      clock: now,
    }),
    clock: now,
  });
  return { runner, wideLedger, riskLedger };
}

// ─────────────────────────────────────────────────────────────────────────────
// ① DIRTY 不得冻结整个组合：必须仍能减仓/平仓，但绝不新增敞口
// ─────────────────────────────────────────────────────────────────────────────

async function runDirtyScenario(reconcileStatus: 'CLEAN' | 'DIRTY') {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: SEED_MS });
  updateHealth(db, { reconcileStatus, feedStatus: 'HEALTHY' }, SEED_MS);

  const { liveConfig, wideConfig } = loadLive();
  const portfolioId = liveConfig.configVersion;
  const broker = new ChaosSimBroker(liveConfig.accountEquityUsd);
  const barCloseMs = Math.floor(SEED_MS / (48 * 3_600_000)) * (48 * 3_600_000);
  const barOpenMs = barCloseMs - FOUR_HOURS_MS;
  seedUniverse(broker, Math.floor(barOpenMs / 1000));

  let clockNow = barCloseMs;
  const { runner, wideLedger } = buildRunner({
    db,
    broker,
    liveConfig,
    wideConfig,
    portfolioId,
    now: () => clockNow,
  });

  const result = await runner.runBar(barOpenMs, { skipDelay: true });
  const entryOrders = [...broker.allOrders.values()].filter((order) => order.type === 'MARKET' || order.type === 'LIMIT');
  const openingOrders = entryOrders.filter((order) => !order.reduceOnly);
  db.close();
  return { result, entryOrders, openingOrders, wideLedger };
}

test('P0① DIRTY 降级：对账 DIRTY 时绝不能新增敞口（全部成交单必须 reduceOnly）', async () => {
  const { result, openingOrders } = await runDirtyScenario('DIRTY');
  assert.notEqual(result.status, 'HALTED_DIRTY', 'DIRTY 不得再硬停整轮（否则连减仓都禁）');
  assert.equal(
    openingOrders.length,
    0,
    `DIRTY 下不得有任何开仓单，实际 ${JSON.stringify(openingOrders.map((o) => o.clientOrderId))}`,
  );
  assert.match(result.detail, /DIRTY_REDUCE_ONLY/);
});

test('P0① 对照：同样场景 CLEAN 时必须正常开仓（证明上一条不是被别的原因挡住）', async () => {
  const { result, openingOrders } = await runDirtyScenario('CLEAN');
  assert.equal(result.status, 'REBALANCED');
  assert.ok(openingOrders.length > 0, 'CLEAN 下必须真的开出仓位');
});

// ─────────────────────────────────────────────────────────────────────────────
// ② equityCapUsd 只能约束下单预算，绝不能截顶 MTM 净值
// ─────────────────────────────────────────────────────────────────────────────

test('P0② 净值解耦：盈利后 MTM 净值不得被 equityCapUsd 拍回预算上限', async () => {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: SEED_MS });
  updateHealth(db, { reconcileStatus: 'CLEAN', feedStatus: 'HEALTHY' }, SEED_MS);

  const { liveConfig, wideConfig } = loadLive({
    accountEquityUsd: 1000,
    equityCapUsd: 1000,
    equitySource: 'CONFIG',
    maxConcurrentPositions: 16,
  });
  const portfolioId = liveConfig.configVersion;
  const broker = new ChaosSimBroker(1000);
  const barCloseMs = Math.floor(SEED_MS / (48 * 3_600_000)) * (48 * 3_600_000);
  const barOpenMs = barCloseMs - FOUR_HOURS_MS;
  seedUniverse(broker, Math.floor(barOpenMs / 1000));

  let clockNow = barCloseMs;
  const { runner, wideLedger } = buildRunner({
    db,
    broker,
    liveConfig,
    wideConfig,
    portfolioId,
    now: () => clockNow,
  });

  // 造一笔已实现盈利 +200U：开 1 @100 → 平 1 @300
  wideLedger.applyFillEvent({
    portfolioId,
    symbol: 'R2UP1USDT',
    direction: 'LONG',
    eventType: 'OPEN',
    qtyDelta: 1,
    price: 100,
    createdAtMs: barCloseMs - 2 * FOUR_HOURS_MS,
  });
  wideLedger.applyFillEvent({
    portfolioId,
    symbol: 'R2UP1USDT',
    direction: 'LONG',
    eventType: 'CLOSE',
    qtyDelta: -1,
    price: 300,
    createdAtMs: barCloseMs - FOUR_HOURS_MS,
  });
  assert.ok(Math.abs(wideLedger.getTotalRealizedDelta(portfolioId) - 200) < 1e-6);

  await runner.runBar(barOpenMs, { skipDelay: true });

  const volRows = wideLedger.getRecentVolReturns(120, portfolioId);
  const recorded = volRows.find((row) => row.bar_close_ms === barCloseMs);
  assert.ok(recorded, '必须记录本根 bar 的 MTM 净值');
  // 修复前：Math.min(1200, 1000) = 1000 → rv_20d 与 22% 熔断峰值全部被拍扁
  assert.ok(
    Math.abs(recorded!.equity_usd - 1200) < 1e-6,
    `MTM 净值必须是未截顶的 1200，实际 ${recorded!.equity_usd}`,
  );
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// ③ 已实现盈亏必须按 portfolio 隔离
// ─────────────────────────────────────────────────────────────────────────────

test('P0③ 账本隔离：其他组合的盈亏不得污染本组合已实现净值', () => {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: SEED_MS });
  const ledger = new WidePortfolioLedger(db);
  try {
    for (const [portfolio, closePrice] of [
      ['PORT_A', 150],
      ['PORT_B', 400],
    ] as const) {
      ledger.applyFillEvent({
        portfolioId: portfolio,
        symbol: 'ISOUSDT',
        direction: 'LONG',
        eventType: 'OPEN',
        qtyDelta: 1,
        price: 100,
        createdAtMs: SEED_MS - 7_200_000,
      });
      ledger.applyFillEvent({
        portfolioId: portfolio,
        symbol: 'ISOUSDT',
        direction: 'LONG',
        eventType: 'CLOSE',
        qtyDelta: -1,
        price: closePrice,
        createdAtMs: SEED_MS - 3_600_000,
      });
    }
    assert.ok(Math.abs(ledger.getTotalRealizedDelta('PORT_A') - 50) < 1e-6);
    assert.ok(Math.abs(ledger.getTotalRealizedDelta('PORT_B') - 300) < 1e-6);
    // 不传 portfolioId 仍是全量（兼容旧调用），但业务路径必须显式传
    assert.ok(Math.abs(ledger.getTotalRealizedDelta() - 350) < 1e-6);
  } finally {
    db.close();
  }
});