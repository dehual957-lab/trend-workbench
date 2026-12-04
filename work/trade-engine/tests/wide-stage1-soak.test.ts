/**
 * 阶段 1 离线等效 72h PAPER 长跑（快速前向仿真）。
 *
 * 用与混沌演练同一套 SimBroker，连续跑 18 根 4h K 线（=72h），每根收线：
 *   WidePortfolioRunner 调仓 → Reconciler 对账 → 写入 reconcile_reports。
 * 结束后用 computeWideStage1Metrics 验收四项指标：
 *   裸仓 >5s=0 / 未处理止损失败=0 / 滑点中位数 ≤12bps / 有 DONE 批次 / 持仓保护完整。
 *
 * 说明：这是离线机械等效演练（仿真盘口），实网滑点与 /fapi/v1/algoOrder 参数矩阵
 * 仍需在测试网执行 `npm run stage1:wide -- --algo-drill` 与真实 72h 长跑。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { LiveConfigFileSchema, type LiveConfigFile, type WidePortfolioConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import { updateHealth } from '../src/db/ledger.ts';
import { insertReconcileReport } from '../src/db/audit.ts';
import { WidePortfolioLedger } from '../src/db/wide-ledger.ts';
import { ExecutionEngine } from '../src/execution/engine.ts';
import { NetRebalancer } from '../src/execution/net-rebalancer.ts';
import { Reconciler } from '../src/execution/reconciler.ts';
import { WideEmergencyFlattener } from '../src/execution/wide-emergency.ts';
import { WidePortfolioRunner } from '../src/execution/wide-runner.ts';
import { RiskLedger } from '../src/risk/guard.ts';
import { WideUniverseScanner } from '../src/scanner/wide-universe.ts';
import { computeWideStage1Metrics } from '../src/acceptance/wide-stage1-metrics.ts';
import { ChaosSimBroker } from './support/chaos-sim-broker.ts';

const FOUR_HOURS_MS = 14_400_000;
const FOUR_HOURS_SEC = 14_400;
const SOAK_BARS = 18; // 18 × 4h = 72h

function loadWideLiveConfig(): { liveConfig: LiveConfigFile; wideConfig: WidePortfolioConfig } {
  const cfgPath = path.resolve(process.cwd(), 'config/ai-live-wide-portb-2000.json');
  const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const liveConfig = LiveConfigFileSchema.parse(raw);
  const wideConfig = liveConfig.widePortfolio;
  if (!wideConfig) throw new Error('缺少 widePortfolio');
  return { liveConfig, wideConfig };
}

test('阶段 1 离线等效 72h PAPER：18 根 4h 连续调仓 + 对账，四项指标 PASS', async () => {
  const db = openDatabase({ filePath: ':memory:' });
  const seedMs = 1_760_000_000_000;
  migrate(db, { nowMs: seedMs });
  updateHealth(db, { reconcileStatus: 'CLEAN', feedStatus: 'HEALTHY' }, seedMs);

  const { liveConfig, wideConfig } = loadWideLiveConfig();
  const portfolioId = liveConfig.configVersion;
  const broker = new ChaosSimBroker(2000);

  const bar1CloseMs = Math.floor(seedMs / (48 * 3_600_000)) * (48 * 3_600_000);
  const bar1OpenMs = bar1CloseMs - FOUR_HOURS_MS;
  const bar1OpenSec = Math.floor(bar1OpenMs / 1000);

  for (let i = 1; i <= 17; i += 1) {
    broker.seedSymbol({
      symbol: `SOAKL${i}USDT`,
      basePrice: 10 + i,
      trendPerBar: 0.002 + i * 0.00015,
      quoteVol24h: 35_000_000 + i * 2_000_000,
      bars: 380,
      lastBarOpenSec: bar1OpenSec,
    });
  }
  for (let i = 1; i <= 17; i += 1) {
    broker.seedSymbol({
      symbol: `SOAKS${i}USDT`,
      basePrice: 100 + i * 2,
      trendPerBar: -(0.002 + i * 0.00015),
      quoteVol24h: 30_000_000 + i * 1_500_000,
      bars: 380,
      lastBarOpenSec: bar1OpenSec,
    });
  }

  let clockNow = bar1CloseMs;
  const now = () => clockNow;

  const wideLedger = new WidePortfolioLedger(db);
  const riskLedger = new RiskLedger(db, {
    initialEquityUsd: 2000,
    maxDailyLossPct: liveConfig.maxDailyLossPct,
    maxTotalDrawdownPct: liveConfig.maxTotalDrawdownPct,
    maxConsecutiveLosses: liveConfig.maxConsecutiveLosses,
    cooldownHours: liveConfig.cooldownHours,
    now,
  });
  riskLedger.ensureDay(bar1CloseMs, 2000);

  const scanner = new WideUniverseScanner({
    broker,
    config: wideConfig,
    poolSize: 220,
    warmupBars: 380,
    concurrency: 6,
    clock: now,
  });
  const rebalancer = new NetRebalancer({
    broker,
    ledger: wideLedger,
    config: wideConfig,
    portfolioId,
    db,
    maxConcurrentPositions: liveConfig.maxConcurrentPositions,
    clock: now,
    sleep: async () => {},
    random: () => 0,
  });
  const emergency = new WideEmergencyFlattener({
    db,
    broker,
    wideLedger,
    riskLedger,
    portfolioId,
    clock: now,
  });
  const engine = new ExecutionEngine({
    db,
    broker,
    mode: 'PAPER',
    clock: now,
    sleep: async () => {},
  });
  const reconciler = new Reconciler({
    db,
    broker,
    engine,
    clock: now,
    sleep: async () => {},
    wideMode: {
      enabled: true,
      portfolioId,
      catastrophicStopPct: wideConfig.catastrophicStopPct,
    },
  });
  const runner = new WidePortfolioRunner({
    db,
    broker,
    liveConfig,
    wideConfig,
    portfolioId,
    wideLedger,
    riskLedger,
    universeScanner: scanner,
    rebalancer,
    emergencyFlattener: emergency,
    clock: now,
  });

  const statuses: string[] = [];
  for (let step = 0; step < SOAK_BARS; step += 1) {
    if (step > 0) broker.appendBar(bar1OpenSec + step * FOUR_HOURS_SEC);
    const barOpenMs = bar1OpenMs + step * FOUR_HOURS_MS;
    clockNow = barOpenMs + FOUR_HOURS_MS;
    const result = await runner.runBar(barOpenMs, { skipDelay: true });
    statuses.push(result.status);

    const positions = await broker.getPositions();
    const orders = await broker.getOpenOrders();
    const report = await reconciler.runCycle('periodic', { positions, orders });
    assert.equal(report.clean, true, `bar#${step} 对账不干净: ${JSON.stringify(report.issues)}`);
    // 生产环境由 LiveState.recordReconcile 落库；本压测直接调用 runCycle，需按同样口径留痕，
    // 否则 P0-D 的「对账样本为空即 FAIL」会误判。
    insertReconcileReport(db, report, 'periodic');
  }

  assert.ok(statuses.includes('REBALANCED'), `72h 内必须发生调仓: ${statuses.join(',')}`);

  const metrics = computeWideStage1Metrics(db, { nowMs: clockNow, windowHours: 72 });
  assert.equal(metrics.applicable, true);
  assert.equal(metrics.verdict.pass, true, metrics.verdict.failures.join(';'));
  assert.equal(metrics.reconcile.nakedViolations, 0);
  assert.equal(metrics.stopSyncFailures.unhandled, 0);
  assert.ok(metrics.batches.done >= 1, '至少一个 DONE 批次');
  assert.equal(metrics.positions.missingActiveStop, 0);
  assert.ok(metrics.positions.open > 0, '72h 后应保留持仓');
  assert.ok(metrics.slippage.samples > 0, '必须产生真实成交滑点样本');
  assert.ok((metrics.slippage.medianAbsBps ?? 999) <= 12, `滑点中位数 ${metrics.slippage.medianAbsBps}`);

  console.log(
    `[soak-72h] statuses=${statuses.join(',')} batches=${metrics.batches.done}/${metrics.batches.total} ` +
      `executed=${metrics.batches.executedOrders} open=${metrics.positions.open} ` +
      `slippageSamples=${metrics.slippage.samples} median=${metrics.slippage.medianAbsBps?.toFixed(2)}bps ` +
      `nakedViolations=${metrics.reconcile.nakedViolations} unhandledStop=${metrics.stopSyncFailures.unhandled}`,
  );
  db.close();
});