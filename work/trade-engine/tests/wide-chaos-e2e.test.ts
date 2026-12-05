/**
 * 宽池 PORT_B 阶段 0 全链路混沌与生产迁移演练测试（Wave 3）。
 *
 * 覆盖 V2 施工契约第三节全部硬性验收场景：
 *   1. 30+ 币动态大池端到端 2 轮调仓（冷启动 380 根 + 增量 limit=3）+ 退市强制归零 + 逐仓 1× + 重启续跑 + assertBaseline 零漂移；
 *   2. 混沌故障：加仓替换止损时旧 Algo 撤单超时 → SUPERSEDED_PENDING_CANCEL → Reconciler 不误杀新止损并收敛至 ACTIVE；
 *   3. 混沌故障：22% 硬熔断中途抢占 risk_generation 中止普通批次 + 全平前 2 次 429/超时期间绝不撤止损 + 第 3 次归零后才撤保护单；
 *   4. v10 生产结构库无损升 v11 + Cutover fail-closed 拦截残留旧仓/挂单 + legacy+wide 联合 assertBaseline 精确对齐。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';

import {
  BrokerError,
  type AccountSnapshot,
  type BookTicker,
  type BrokerAdapter,
  type CreateOrderRequest,
  type ExchangeSymbolFilters,
  type Kline,
  type OrderSnapshot,
  type PositionSnapshot,
  type PremiumIndex,
  type Ticker24hr,
} from '../src/brokers/types.ts';
import { LiveConfigFileSchema, type LiveConfigFile, type WidePortfolioConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';
import { migrate, SCHEMA_VERSION } from '../src/db/migrations.ts';
import { updateHealth } from '../src/db/ledger.ts';
import { WidePortfolioLedger } from '../src/db/wide-ledger.ts';
import { ExecutionEngine } from '../src/execution/engine.ts';
import { NetRebalancer } from '../src/execution/net-rebalancer.ts';
import { Reconciler, assertWideCutoverClean } from '../src/execution/reconciler.ts';
import { WideEmergencyFlattener } from '../src/execution/wide-emergency.ts';
import { WidePortfolioRunner } from '../src/execution/wide-runner.ts';
import { RiskLedger } from '../src/risk/guard.ts';
import { WideUniverseScanner } from '../src/scanner/wide-universe.ts';

import { ChaosSimBroker } from './support/chaos-sim-broker.ts';

const FOUR_HOURS_MS = 14_400_000;
const FOUR_HOURS_SEC = 14_400;

function loadWideLiveConfig(): { liveConfig: LiveConfigFile; wideConfig: WidePortfolioConfig } {
  const cfgPath = path.resolve(process.cwd(), 'config/ai-live-wide-portb-2000.json');
  const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const liveConfig = LiveConfigFileSchema.parse(raw);
  assert.equal(liveConfig.strategy, 'wide_portfolio_b');
  assert.ok(liveConfig.widePortfolio);
  return {
    liveConfig,
    wideConfig: {
      ...liveConfig.widePortfolio,
      executionDelayMinutes: 0,
      executionJitterMaxSeconds: 0,
      postOnlyChaseSeconds: 1,
      postOnlyRepriceIntervalMs: 500,
    },
  };
}

test('混沌演练 1：30+ 币动态大池端到端 2 轮调仓（冷启动+增量）+ 退市归零 + 重启续跑 + assertBaseline 零漂移', async () => {
  const db = openDatabase({ filePath: ':memory:' });
  const nowMs = 1_760_000_000_000;
  migrate(db, { nowMs });
  updateHealth(db, { reconcileStatus: 'CLEAN', feedStatus: 'HEALTHY' }, nowMs);

  const { liveConfig, wideConfig } = loadWideLiveConfig();
  const portfolioId = liveConfig.configVersion;
  const broker = new ChaosSimBroker(2000);

  // 对齐到 48h 调仓整点（LegA 12h + LegB 48h 同时触发）
  const bar1CloseMs = Math.floor(nowMs / (48 * 3_600_000)) * (48 * 3_600_000);
  const bar1OpenMs = bar1CloseMs - FOUR_HOURS_MS;
  const bar1OpenSec = Math.floor(bar1OpenMs / 1000);

  // 15 个强上升趋势币 + 15 个强下跌趋势币 + 1 个即将退市币 + 1 个 minNotional=$200 应被排除币
  for (let i = 1; i <= 15; i += 1) {
    broker.seedSymbol({
      symbol: `LONG${i}USDT`,
      basePrice: 10 + i,
      trendPerBar: 0.002 + i * 0.00015,
      quoteVol24h: 35_000_000 + i * 2_000_000,
      bars: 380,
      lastBarOpenSec: bar1OpenSec,
    });
  }
  for (let i = 1; i <= 15; i += 1) {
    broker.seedSymbol({
      symbol: `SHRT${i}USDT`,
      basePrice: 100 + i * 2,
      trendPerBar: -(0.002 + i * 0.00015),
      quoteVol24h: 30_000_000 + i * 1_500_000,
      bars: 380,
      lastBarOpenSec: bar1OpenSec,
    });
  }
  broker.seedSymbol({
    symbol: 'DELISTUSDT',
    basePrice: 20,
    trendPerBar: 0.008,
    quoteVol24h: 90_000_000,
    deliveryDate: bar1CloseMs + 2 * 86_400_000, // 2 天后交割，触发 7 天退市保护
    bars: 380,
    lastBarOpenSec: bar1OpenSec,
  });
  broker.seedSymbol({
    symbol: 'HUGEMINUSDT',
    basePrice: 50_000,
    trendPerBar: 0.006,
    quoteVol24h: 200_000_000,
    minNotional: 250, // > excludeMinNotionalAboveUsd(100)
    bars: 380,
    lastBarOpenSec: bar1OpenSec,
  });

  const wideLedger = new WidePortfolioLedger(db);
  const riskLedger = new RiskLedger(db, {
    initialEquityUsd: 2000,
    maxDailyLossPct: liveConfig.maxDailyLossPct,
    maxTotalDrawdownPct: liveConfig.maxTotalDrawdownPct,
    maxConsecutiveLosses: liveConfig.maxConsecutiveLosses,
    cooldownHours: liveConfig.cooldownHours,
    now: () => bar1CloseMs,
  });
  riskLedger.ensureDay(bar1CloseMs, 2000);

  const scanner = new WideUniverseScanner({
    broker,
    config: wideConfig,
    poolSize: 220,
    warmupBars: 380,
    concurrency: 6,
    clock: () => bar1CloseMs,
  });
  const rebalancer = new NetRebalancer({
    broker,
    ledger: wideLedger,
    config: wideConfig,
    portfolioId,
    maxConcurrentPositions: liveConfig.maxConcurrentPositions,
    clock: () => bar1CloseMs,
    sleep: async () => {},
    random: () => 0,
  });
  const emergency = new WideEmergencyFlattener({
    db,
    broker,
    wideLedger,
    riskLedger,
    portfolioId,
    clock: () => bar1CloseMs,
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
    clock: () => bar1CloseMs,
  });

  // 第 1 轮：冷启动 380 根 K 线调仓
  const res1 = await runner.runBar(bar1OpenMs, { skipDelay: true });
  assert.equal(res1.status, 'REBALANCED');
  assert.ok((res1.batchResult?.executedOrders ?? 0) >= 10, '应建仓至少 10 个标的');
  const openPos1 = wideLedger.listPositions(portfolioId, 'OPEN');
  assert.ok(openPos1.length >= 10 && openPos1.length <= liveConfig.maxConcurrentPositions);

  // 退市币与高 minNotional 币均不得建仓
  assert.equal(openPos1.some((p) => p.symbol === 'DELISTUSDT'), false);
  assert.equal(openPos1.some((p) => p.symbol === 'HUGEMINUSDT'), false);

  // 所有活跃仓都已配置逐仓 + 1× 杠杆，且全部挂齐 25% 灾难止损
  for (const pos of openPos1) {
    assert.equal(broker.isolatedCalled.has(pos.symbol), true);
    assert.equal(broker.leverageCalled.get(pos.symbol), 1);
    assert.equal(pos.stop_state, 'ACTIVE');
    assert.ok(pos.active_stop_client_id && broker.openOrders.has(pos.active_stop_client_id));
  }

  // 第 2 轮（+12h）：重建 WidePortfolioRunner 模拟重启续跑，验证增量拉取 limit=3 与 assertBaseline 对齐
  broker.klineFetchLimits.length = 0;
  for (let step = 1; step <= 3; step += 1) {
    broker.appendBar(bar1OpenSec + step * FOUR_HOURS_SEC);
  }
  const bar2OpenMs = bar1OpenMs + 3 * FOUR_HOURS_MS;
  const bar2CloseMs = bar2OpenMs + FOUR_HOURS_MS;
  const runnerRestarted = new WidePortfolioRunner({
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
    clock: () => bar2CloseMs,
  });
  const res2 = await runnerRestarted.runBar(bar2OpenMs, { skipDelay: true });
  assert.equal(res2.status, 'REBALANCED');
  assert.ok(
    broker.klineFetchLimits.length > 0 && broker.klineFetchLimits.every((item) => item.limit === 3),
    '第二轮所有已缓存标的应只做增量 limit=3 拉取',
  );

  const accountAfter = await broker.getAccount();
  const baseline = riskLedger.assertBaseline(accountAfter, 'PAPER');
  assert.equal(baseline.ok, true, `assertBaseline 应无漂移: ${baseline.message}`);
  db.close();
});

test('混沌演练 2：加仓替换止损时旧 Algo 撤单超时 → SUPERSEDED_PENDING_CANCEL → Reconciler 安全收敛不误杀', async () => {
  const db = openDatabase({ filePath: ':memory:' });
  const nowMs = 1_760_100_000_000;
  migrate(db, { nowMs });
  updateHealth(db, { reconcileStatus: 'CLEAN', feedStatus: 'HEALTHY' }, nowMs);

  const { liveConfig, wideConfig } = loadWideLiveConfig();
  const portfolioId = liveConfig.configVersion;
  const broker = new ChaosSimBroker(2000);
  const barOpenSec = Math.floor((nowMs - FOUR_HOURS_MS) / 1000);
  broker.seedSymbol({
    symbol: 'SOLUSDT',
    basePrice: 100,
    trendPerBar: 0.001,
    quoteVol24h: 100_000_000,
    bars: 20,
    lastBarOpenSec: barOpenSec,
  });

  const wideLedger = new WidePortfolioLedger(db);
  const rebalancer = new NetRebalancer({
    broker,
    ledger: wideLedger,
    config: wideConfig,
    portfolioId,
    clock: () => nowMs,
    sleep: async () => {},
    random: () => 0,
  });

  // Step 1: 先开仓 0.25 权重（~$500）
  const solPrice = broker.prices.get('SOLUSDT')!;
  const b1 = await rebalancer.executeRebalanceBatch({
    batchId: 'chaos_sl_1',
    barCloseMs: nowMs,
    targetWeights: { SOLUSDT: 0.25 },
    equityUsd: 2000,
    prices: { SOLUSDT: solPrice },
    filters: broker.filters,
    universeCount: 1,
    freshnessRatio: 1,
    allowNewEntries: true,
    skipDelay: true,
  });
  assert.equal(b1.executedOrders, 1);
  const pos1 = wideLedger.getPosition(portfolioId, 'SOLUSDT', 'LONG')!;
  const oldStopId = pos1.active_stop_client_id!;
  assert.ok(oldStopId);

  // Step 2: 注入旧止损撤单超时，随后加仓到 0.50 权重（触发止损替换）
  broker.failCancelPredicate = (_sym, id) =>
    id === oldStopId
      ? new BrokerError({ kind: 'TIMEOUT', message: 'cancel old algo timeout', isUnknownOutcome: true })
      : null;

  const b2 = await rebalancer.executeRebalanceBatch({
    batchId: 'chaos_sl_2',
    barCloseMs: nowMs + FOUR_HOURS_MS,
    targetWeights: { SOLUSDT: 0.5 },
    equityUsd: 2000,
    prices: { SOLUSDT: solPrice },
    filters: broker.filters,
    universeCount: 1,
    freshnessRatio: 1,
    allowNewEntries: true,
    skipDelay: true,
  });
  assert.equal(b2.executedOrders, 1);

  const posMid = wideLedger.getPosition(portfolioId, 'SOLUSDT', 'LONG')!;
  const newStopId = posMid.active_stop_client_id!;
  assert.notEqual(newStopId, oldStopId);
  assert.equal(posMid.stop_state, 'SUPERSEDED_PENDING_CANCEL');
  assert.equal(posMid.superseded_stop_client_id, oldStopId);
  // 双挂期间两张止损都在交易所存活（0 裸仓）
  assert.equal(broker.openOrders.has(newStopId), true);
  assert.equal(broker.openOrders.has(oldStopId), true);

  // Step 3: 故障恢复，运行 Reconciler：绝不误杀新止损，且精准撤掉旧止损收敛为 ACTIVE
  broker.failCancelPredicate = undefined;
  const engine = new ExecutionEngine({ db, broker, mode: 'PAPER' });
  const reconciler = new Reconciler({
    db,
    broker,
    engine,
    initialFilters: broker.filters,
    wideMode: { enabled: true, portfolioId, catastrophicStopPct: 0.25 },
  });
  const report = await reconciler.runCycle('periodic');
  assert.equal(report.clean, true);
  assert.equal(broker.openOrders.has(newStopId), true, '新止损绝不可被误杀');
  assert.equal(broker.openOrders.has(oldStopId), false, '旧止损应被 Reconciler 安全撤销');

  const posFinal = wideLedger.getPosition(portfolioId, 'SOLUSDT', 'LONG')!;
  assert.equal(posFinal.stop_state, 'ACTIVE');
  assert.equal(posFinal.superseded_stop_client_id, null);
  db.close();
});

test('混沌演练 3：22% 熔断中途抢占 risk_generation + 429 重试期间绝不撤止损 → 归零后才撤保护单', async () => {
  const db = openDatabase({ filePath: ':memory:' });
  const nowMs = 1_760_200_000_000;
  migrate(db, { nowMs });
  updateHealth(db, { reconcileStatus: 'CLEAN', feedStatus: 'HEALTHY' }, nowMs);

  const { liveConfig, wideConfig } = loadWideLiveConfig();
  const portfolioId = liveConfig.configVersion;
  const broker = new ChaosSimBroker(2000);
  const barOpenSec = Math.floor((nowMs - FOUR_HOURS_MS) / 1000);

  for (const sym of ['AAVEUSDT', 'AVAXUSDT', 'LINKUSDT']) {
    broker.seedSymbol({
      symbol: sym,
      basePrice: 50,
      trendPerBar: 0.001,
      quoteVol24h: 80_000_000,
      bars: 20,
      lastBarOpenSec: barOpenSec,
    });
  }

  const wideLedger = new WidePortfolioLedger(db);
  const riskLedger = new RiskLedger(db, {
    initialEquityUsd: 2000,
    maxDailyLossPct: liveConfig.maxDailyLossPct,
    maxTotalDrawdownPct: liveConfig.maxTotalDrawdownPct,
    maxConsecutiveLosses: liveConfig.maxConsecutiveLosses,
    cooldownHours: liveConfig.cooldownHours,
    now: () => nowMs,
  });
  riskLedger.ensureDay(nowMs, 2000);

  const rebalancer = new NetRebalancer({
    broker,
    ledger: wideLedger,
    config: wideConfig,
    portfolioId,
    clock: () => nowMs,
    sleep: async () => {},
    random: () => 0,
  });
  const emergency = new WideEmergencyFlattener({
    db,
    broker,
    wideLedger,
    riskLedger,
    portfolioId,
    clock: () => nowMs,
  });

  // 在第 1 笔开仓成交后同步模拟 22% 熔断抢占（bumpRiskGeneration）
  let preempted = false;
  broker.onCreateOrderHook = (req) => {
    if (!preempted && req.symbol === 'AAVEUSDT' && req.type === 'STOP_MARKET') {
      preempted = true;
      wideLedger.bumpRiskGeneration(nowMs + 100);
    }
  };

  const batch = await rebalancer.executeRebalanceBatch({
    batchId: 'chaos_preempt',
    barCloseMs: nowMs,
    targetWeights: { AAVEUSDT: 0.2, AVAXUSDT: 0.2, LINKUSDT: 0.2 },
    equityUsd: 2000,
    prices: {
      AAVEUSDT: broker.prices.get('AAVEUSDT')!,
      AVAXUSDT: broker.prices.get('AVAXUSDT')!,
      LINKUSDT: broker.prices.get('LINKUSDT')!,
    },
    filters: broker.filters,
    universeCount: 3,
    freshnessRatio: 1,
    allowNewEntries: true,
    skipDelay: true,
  });
  broker.onCreateOrderHook = undefined;

  assert.equal(batch.aborted, true);
  assert.equal(batch.abortReason, 'RISK_GENERATION_PREEMPTED');
  // 抢占后 AVAXUSDT / LINKUSDT 绝不应再被开仓
  assert.equal(broker.positions.has('AAVEUSDT'), true);
  assert.equal(broker.positions.has('AVAXUSDT'), false);
  assert.equal(broker.positions.has('LINKUSDT'), false);

  // 触发 22% 熔断全平队列，注入前 2 次 429 限流失败
  await emergency.triggerEmergencyKill('MTM_DD_22PCT', nowMs + 200);
  broker.failFlattenAttemptsRemaining = 2;

  const try1 = await emergency.processPendingFlattenJobs(nowMs + 300);
  assert.equal(try1.done, 0);
  assert.equal(try1.retrying, 1);
  assert.equal(broker.canceledAllFor.length, 0, '平仓失败时严禁先撤保护单');
  assert.ok((await broker.getOpenAlgoOrders('AAVEUSDT')).length >= 1, '灾难止损仍存活');

  const try2 = await emergency.processPendingFlattenJobs(nowMs + 400);
  assert.equal(try2.done, 0);
  assert.equal(try2.retrying, 1);
  assert.equal(broker.canceledAllFor.length, 0, '第 2 次平仓失败仍严禁先撤保护单');

  // 第 3 次恢复：先市价平仓归零 → 再撤保护单 → DONE
  const try3 = await emergency.processPendingFlattenJobs(nowMs + 500);
  assert.equal(try3.done, 1);
  assert.equal(try3.retrying, 0);
  assert.equal((await broker.getPositions('AAVEUSDT')).length, 0);
  assert.deepEqual(broker.canceledAllFor, ['AAVEUSDT']);
  assert.equal((await broker.getOpenAlgoOrders('AAVEUSDT')).length, 0);
  assert.equal(wideLedger.listPendingFlattenJobs().length, 0);
  db.close();
});

test('混沌演练 4：v10 真实生产结构库无损升 v11 + Cutover fail-closed 门禁 + legacy+wide 联合核账', () => {
  const db = openDatabase({ filePath: ':memory:' });
  const nowMs = 1_760_300_000_000;

  // 先跑一次完整迁移拿到最新 schema，再手工模拟退回 v10（删除 v11 新增表与列并写入旧 16 币历史账目）
  migrate(db, { nowMs });
  db.exec(`
    DROP TABLE portfolio_positions;
    DROP TABLE position_events;
    DROP TABLE rebalance_batches;
    DROP TABLE execution_orders;
    DROP TABLE emergency_flatten_jobs;
    DROP TABLE portfolio_vol_state;
    CREATE TABLE risk_runtime_state_v10 AS SELECT
      id, tier, peak_equity_usd, peak_at_ms, last_evaluated_at_ms, last_bucket_hour_ms,
      last_mtm_dd_pct, yellow_confirm_hours, recovery_streak_hours, tier_since_ms,
      tier_reason, config_hash, updated_at_ms
    FROM risk_runtime_state;
    DROP TABLE risk_runtime_state;
    ALTER TABLE risk_runtime_state_v10 RENAME TO risk_runtime_state;
    PRAGMA user_version = 10;
  `);

  // 写入旧 16 币历史闭环数据：初始 2000U，历史已实现净盈亏 +42.5U（fee 1.5U）
  db.run(
    `INSERT INTO risk_daily_state
      (trade_date_utc, start_equity_usd, peak_equity_usd, realized_pnl_usd, consecutive_losses,
       cooldown_until_ms, daily_tripped, global_killed, trip_reason, updated_at_ms)
     VALUES ('2026-12-01', 2000, 2042.5, 42.5, 0, 0, 0, 0, NULL, ?)`,
    [nowMs - 86_400_000],
  );
  db.run(
    `INSERT INTO ai_decisions
      (decision_hash, symbol, timeframe, closed_bar_time_ms, model_id, prompt_version,
       input_snapshot_json, latency_ms, plan_direction, plan_entry_mid, plan_stop_loss,
       plan_tp1, ai_action, final_gate_status, created_at_ms)
     VALUES ('legacy_btc_4h_1', 'BTCUSDT', '4h', ?, 'off', 'v1', '{}', 1, 'LONG', 90000, 88000, 95000, 'LONG', 'EXECUTED', ?)`,
    [nowMs - 86_400_000, nowMs - 86_400_000],
  );
  db.run(
    `INSERT INTO trade_intents
      (decision_id, mode, client_order_id, symbol, side, planned_entry, planned_qty,
       net_filled_qty, avg_entry_price, planned_stop, planned_tp1, risk_usd, state,
       realized_pnl_usd, realized_fee_usd, realized_funding_usd, created_at_ms, updated_at_ms)
     VALUES (1, 'LIVE', 'tw_legacy_1', 'BTCUSDT', 'BUY', 90000, 0.01, 0.01, 90000, 88000, 95000, 20, 'CLOSED', 42.5, 1.5, 0, ?, ?)`,
    [nowMs - 86_400_000, nowMs - 80_000_000],
  );

  // 执行 v10 -> v12 无损升级
  const mig = migrate(db, { nowMs });
  assert.equal(mig.version, SCHEMA_VERSION);
  assert.equal(mig.applied, true);
  assert.equal(SCHEMA_VERSION, 16);

  // 旧 16 币记录 100% 完好
  const legacyCount = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM trade_intents')?.c;
  assert.equal(legacyCount, 1);

  const wideLedger = new WidePortfolioLedger(db);
  const portfolioId = 'wide-portb-2000-v1';

  // Cutover fail-closed：交易所残留任意旧仓或挂单直接拒绝启动
  const blockedPos = assertWideCutoverClean(
    {
      positions: [
        {
          symbol: 'ETHUSDT',
          positionAmt: 0.2,
          entryPrice: 3000,
          markPrice: 3010,
          unrealizedPnl: 2,
          leverage: 1,
          marginType: 'ISOLATED',
          positionSide: 'BOTH',
          updateTimeMs: nowMs,
        },
      ],
      orders: [],
    },
    wideLedger,
    portfolioId,
  );
  assert.equal(blockedPos.ok, false);

  const clean = assertWideCutoverClean({ positions: [], orders: [] }, wideLedger, portfolioId);
  assert.equal(clean.ok, true);

  // 宽池新开 + 减仓 + 平仓：毛盈亏 +30U，手续费 2U，资金费 +0.5U => 宽池净变动 +28.5U
  wideLedger.applyFillEvent({
    portfolioId,
    symbol: 'SOLUSDT',
    direction: 'LONG',
    eventType: 'OPEN',
    qtyDelta: 10,
    price: 100,
    feeUsd: 1,
    createdAtMs: nowMs,
  });
  wideLedger.applyFillEvent({
    portfolioId,
    symbol: 'SOLUSDT',
    direction: 'LONG',
    eventType: 'CLOSE',
    qtyDelta: -10,
    price: 103,
    realizedPnlUsd: 30,
    feeUsd: 1,
    fundingUsd: 0.5,
    createdAtMs: nowMs + 10_000,
  });

  const riskLedger = new RiskLedger(db, {
    initialEquityUsd: 2000,
    maxDailyLossPct: 0.05,
    maxTotalDrawdownPct: 0.22,
    maxConsecutiveLosses: 99,
    cooldownHours: 1,
    now: () => nowMs + 20_000,
  });
  // 2000 + legacy(42.5) + wide(30 - 2 + 0.5 = 28.5) = 2071.0
  const baseline = riskLedger.assertBaseline(
    { walletBalanceUsd: 2071.0, totalEquityUsd: 2071.0, unrealizedPnlUsd: 0 },
    'LIVE',
  );
  assert.equal(baseline.ok, true, baseline.message);
  assert.ok(Math.abs(baseline.deviationUsd) < 1e-6, `deviation=${baseline.deviationUsd}`);
  db.close();
});
