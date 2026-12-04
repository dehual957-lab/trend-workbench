import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ConfigError,
  LIVE_CONFIRMATION,
  PRODUCTION_HOST,
  computeDegradeConfigHash,
  loadConfig,
  resolveMaxSlotNotionalPct,
} from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';
import { SCHEMA_VERSION, currentVersion, migrate } from '../src/db/migrations.ts';
import {
  allIntents,
  insertDecision,
  insertIntent,
  openIntents,
  openIntentsByPool,
} from '../src/db/ledger.ts';
import { RiskLedger } from '../src/risk/guard.ts';
import { MtmRiskStore } from '../src/risk/degrade-guard.ts';
import { PoolArbitrator } from '../src/risk/pool-arbiter.ts';
import { BinanceFuturesBroker, BinanceRequestScheduler, estimateEndpointWeight } from '../src/brokers/binance-futures.ts';
import { ExecutionEngine } from '../src/execution/engine.ts';
import type { BrokerAdapter, ExchangeSymbolFilters, OrderSnapshot, PositionSnapshot } from '../src/brokers/types.ts';

const ENGINE_ROOT = path.resolve(import.meta.dirname, '..');
const LIVE_M3_CONFIG = path.join(ENGINE_ROOT, 'config', 'ai-live-m3-multi.json');
const STAGED_DUAL_CONFIG = path.join(ENGINE_ROOT, 'config', 'ai-live-dual-pool-staged.json');

function tempConfigFrom(basePath: string, patch: (draft: Record<string, unknown>) => void): string {
  const draft = JSON.parse(fs.readFileSync(basePath, 'utf8')) as Record<string, unknown>;
  patch(draft);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-dp-'));
  const file = path.join(dir, 'cfg.json');
  fs.writeFileSync(file, JSON.stringify(draft, null, 2), 'utf8');
  return file;
}

function expectConfigError(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ConfigError, `期望 ConfigError，实际 ${String(err)}`);
    assert.equal(err.code, code, `期望 ${code}，实际 ${err.code}: ${err.message}`);
    return;
  }
  assert.fail(`期望抛出 ${code}`);
}

test('Config 向后兼容：现网 ai-live-m3-multi.json 零改动解析，单槽旧公式精确等于 0.30', () => {
  const cfg = loadConfig({
    configPath: LIVE_M3_CONFIG,
    envPath: null,
    engineRoot: ENGINE_ROOT,
    env: {
      CONFIRM_LIVE_TRADING: LIVE_CONFIRMATION,
      BINANCE_FUTURES_BASE_URL: `https://${PRODUCTION_HOST}`,
    },
  });
  assert.equal(cfg.live.leverage, 1);
  assert.equal(cfg.live.maxNotionalPct, 0.9);
  assert.equal(cfg.live.maxConcurrentPositions, 3);
  assert.equal(resolveMaxSlotNotionalPct(cfg.live), 0.3);
  assert.equal(cfg.live.pools, undefined);
  assert.equal(cfg.live.degradeGuard, undefined);
});

test('Config 双池灰度模板与 2× 保证金缓冲校验规则完整生效', () => {
  const staged = loadConfig({
    configPath: STAGED_DUAL_CONFIG,
    envPath: null,
    engineRoot: ENGINE_ROOT,
    env: {},
  });
  assert.equal(staged.mode, 'PAPER');
  assert.equal(staged.live.pools?.enabled, true);
  assert.equal(staged.live.pools?.CORE16?.symbols.length, 16);
  assert.equal(staged.live.pools?.OOS_4H?.symbols.length, 24);
  assert.equal(staged.live.symbols.length, 40);
  assert.equal(staged.live.pools?.OOS_4H?.routingMode, 'UNIFORM');
  assert.equal(staged.live.pools?.OOS_4H?.newEntriesEnabled, false);
  assert.equal(staged.live.degradeGuard?.enabled, true);

  // 2× 允许 maxNotionalPct <= 1.00，但拒绝 1.01；1× 拒绝 0.91；3× 抛 LEVERAGE_NOT_ONE
  const ok2x = loadConfig({
    configPath: tempConfigFrom(STAGED_DUAL_CONFIG, (d) => {
      d.leverage = 2;
      d.maxNotionalPct = 1.0;
    }),
    envPath: null,
    engineRoot: ENGINE_ROOT,
    env: {},
  });
  assert.equal(ok2x.live.leverage, 2);
  assert.equal(ok2x.live.maxNotionalPct, 1.0);

  expectConfigError(
    () =>
      loadConfig({
        configPath: tempConfigFrom(STAGED_DUAL_CONFIG, (d) => {
          d.leverage = 2;
          d.maxNotionalPct = 1.01;
        }),
        envPath: null,
        engineRoot: ENGINE_ROOT,
        env: {},
      }),
    'INVALID_CONFIG_SHAPE',
  );

  expectConfigError(
    () =>
      loadConfig({
        configPath: tempConfigFrom(STAGED_DUAL_CONFIG, (d) => {
          d.leverage = 1;
          d.maxNotionalPct = 0.95;
        }),
        envPath: null,
        engineRoot: ENGINE_ROOT,
        env: {},
      }),
    'INVALID_CONFIG_SHAPE',
  );

  expectConfigError(
    () =>
      loadConfig({
        configPath: tempConfigFrom(STAGED_DUAL_CONFIG, (d) => {
          d.leverage = 3;
        }),
        envPath: null,
        engineRoot: ENGINE_ROOT,
        env: {},
      }),
    'LEVERAGE_NOT_ONE',
  );

  // 禁止 1.0% × 5 槽 (5% > maxOpenRiskPct 2.5%)
  expectConfigError(
    () =>
      loadConfig({
        configPath: tempConfigFrom(STAGED_DUAL_CONFIG, (d) => {
          const pools = d.pools as Record<string, Record<string, unknown>>;
          pools.CORE16!.riskPerTradePct = 0.01;
          pools.OOS_4H!.riskPerTradePct = 0.01;
        }),
        envPath: null,
        engineRoot: ENGINE_ROOT,
        env: {},
      }),
    'INVALID_CONFIG_SHAPE',
  );

  // 禁止 OOS_4H 包含 C4 或使用 ARCHETYPE_AUTO 或与 CORE16 币种重叠
  expectConfigError(
    () =>
      loadConfig({
        configPath: tempConfigFrom(STAGED_DUAL_CONFIG, (d) => {
          const pools = d.pools as Record<string, Record<string, unknown>>;
          pools.OOS_4H!.strategies = ['chan_trend_c1_4h', 'chan_mtf_c4_1h'];
        }),
        envPath: null,
        engineRoot: ENGINE_ROOT,
        env: {},
      }),
    'INVALID_CONFIG_SHAPE',
  );
  expectConfigError(
    () =>
      loadConfig({
        configPath: tempConfigFrom(STAGED_DUAL_CONFIG, (d) => {
          const pools = d.pools as Record<string, Record<string, unknown>>;
          pools.OOS_4H!.routingMode = 'ARCHETYPE_AUTO';
        }),
        envPath: null,
        engineRoot: ENGINE_ROOT,
        env: {},
      }),
    'INVALID_CONFIG_SHAPE',
  );
  expectConfigError(
    () =>
      loadConfig({
        configPath: tempConfigFrom(STAGED_DUAL_CONFIG, (d) => {
          const pools = d.pools as Record<string, Record<string, unknown>>;
          (pools.OOS_4H!.symbols as string[]).push('ETHUSDT');
        }),
        envPath: null,
        engineRoot: ENGINE_ROOT,
        env: {},
      }),
    'INVALID_CONFIG_SHAPE',
  );
});

test('SQLite v10 原子迁移幂等且不改变已有历史账本的 assertBaseline() 结果', () => {
  const db = openDatabase({ filePath: ':memory:' });
  const r1 = migrate(db, { nowMs: 1_700_000_000_000 });
  assert.equal(r1.version, SCHEMA_VERSION);
  assert.equal(r1.missing.length, 0);
  assert.ok(r1.tables.includes('risk_runtime_state'));
  assert.ok(r1.tables.includes('risk_mtm_hourly'));

  // 插入旧单（缺省 pool_id）并结算，核验默认落 LEGACY 且基线完全一致
  const dec = insertDecision(db, {
    symbol: 'ETHUSDT',
    timeframe: '1h',
    closedBarTimeMs: 1_700_000_000_000,
    modelId: 'test',
    promptVersion: 'v1',
    latencyMs: 0,
    planDirection: 'LONG',
    planEntryMid: 2000,
    planStopLoss: 1900,
    planTp1: 2200,
    inputSnapshotJson: '{}',
    aiAction: 'LONG',
    finalGateStatus: 'EXECUTED',
    createdAtMs: 1_700_000_000_000,
  });
  const intentId = insertIntent(db, {
    decisionId: dec.id,
    mode: 'PAPER',
    clientOrderId: 'tw_ETHUSDT_1700000000_L',
    symbol: 'ETHUSDT',
    side: 'BUY',
    plannedEntry: 2000,
    plannedQty: 0.1,
    plannedStop: 1900,
    plannedTp1: 2200,
    riskUsd: 10,
    state: 'EXIT_PROTECTED',
    nowMs: 1_700_000_000_000,
  });
  assert.ok(intentId !== null);
  const byPool = openIntentsByPool(db);
  assert.equal(byPool.get('LEGACY')?.length, 1);

  const ledger = new RiskLedger(db, {
    initialEquityUsd: 600,
    maxDailyLossPct: 0.05,
    maxTotalDrawdownPct: 0.2,
    maxConsecutiveLosses: 6,
    cooldownHours: 2,
  });
  const acct = { walletBalanceUsd: 600, totalEquityUsd: 600, unrealizedPnlUsd: 0 };
  const baseBefore = ledger.assertBaseline(acct, 'PAPER');
  const r2 = migrate(db, { nowMs: 1_700_000_001_000 });
  assert.equal(r2.applied, false);
  assert.equal(currentVersion(db), SCHEMA_VERSION);
  const baseAfter = ledger.assertBaseline(acct, 'PAPER');
  assert.equal(baseBefore.ok, baseAfter.ok);
  assert.equal(baseBefore.expectedUsd, baseAfter.expectedUsd);
  db.close();
});

test('PoolArbitrator：单槽 60% 裁剪剩余 30%、C4 子上限防饥饿、开放风险硬顶、FAIR_SHARE 公平保留与漂移拦截', () => {
  const cfg = loadConfig({
    configPath: tempConfigFrom(STAGED_DUAL_CONFIG, (d) => {
      const pools = d.pools as Record<string, Record<string, unknown>>;
      pools.OOS_4H!.newEntriesEnabled = true;
      pools.CORE16!.maxSlotNotionalPct = 0.6;
      pools.CORE16!.maxPoolNotionalPct = 0.6;
      pools.CORE16!.c4SubCapNotionalPct = 0.35;
      pools.OOS_4H!.maxPoolNotionalPct = 0.3;
      const ms = d.multiStrategy as Record<string, unknown>;
      ms.maxSameDirectionPositions = 2;
    }),
    envPath: null,
    engineRoot: ENGINE_ROOT,
    env: {},
  });

  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: 1_700_000_000_000 });
  const dec = insertDecision(db, {
    symbol: 'ETHUSDT',
    timeframe: '1h',
    closedBarTimeMs: 1_700_000_000_000,
    modelId: 'test',
    promptVersion: 'v1',
    latencyMs: 0,
    planDirection: 'LONG',
    planEntryMid: 100,
    planStopLoss: 98,
    planTp1: 110,
    inputSnapshotJson: '{}',
    aiAction: 'LONG',
    finalGateStatus: 'EXECUTED',
    createdAtMs: 1_700_000_000_000,
  });
  // CORE16 已有一笔 60% 名义（$360 on $600）的 LONG 仓
  insertIntent(db, {
    decisionId: dec.id,
    mode: 'PAPER',
    clientOrderId: 'tw_ETHUSDT_1700000000_L',
    symbol: 'ETHUSDT',
    side: 'BUY',
    plannedEntry: 100,
    plannedQty: 3.6,
    plannedStop: 99.16,
    plannedTp1: 110,
    riskUsd: 3.0,
    strategyId: 'chan_trend_c1_4h',
    poolId: 'CORE16',
    state: 'PENDING_SUBMIT',
    nowMs: 1_700_000_000_000,
  });

  const arb = new PoolArbitrator({
    live: cfg.live,
    sizingEquityUsd: 600,
    openIntents: openIntents(db),
  });

  // 1. CORE16 池 60% 名义已用满 -> CORE16 第二单应被 GLOBAL_NOTIONAL_CAP 拦截，但 OOS_4H 仍保留 30% 独立名义！
  const coreSecond = arb.evaluate({
    symbol: 'SOLUSDT',
    poolId: 'CORE16',
    strategyId: 'chan_trend_c1_4h',
    direction: 'SHORT',
    plannedRiskPct: 0.005,
  });
  assert.equal(coreSecond.allowed, false);
  assert.equal(coreSecond.reasonCode, 'GLOBAL_NOTIONAL_CAP');

  // 2. OOS_4H 池有 30% 独立配额 -> SHORT 单放行，且有效单槽上限为 0.25（受 OOS maxSlotNotionalPct 约束）
  const oosShort = arb.evaluate({
    symbol: 'FILUSDT',
    poolId: 'OOS_4H',
    strategyId: 'chan_trend_c1_4h',
    direction: 'SHORT',
    plannedRiskPct: 0.005,
  });
  assert.equal(oosShort.allowed, true);
  assert.ok(Math.abs(oosShort.effectiveSlotCapPct - 0.25) < 1e-6);

  // 3. FAIR_SHARE：假设 CORE16 尚有空间想再开第 2 个 LONG（全局同向上限 2），而 OOS_4H 同轮也有 LONG 候选且 OOS 目前 0 个 LONG -> 必须保留名额给 OOS_4H！
  const arbFair = new PoolArbitrator({
    live: cfg.live,
    sizingEquityUsd: 600,
    openIntents: [
      {
        ...openIntents(db)[0]!,
        planned_qty: 1.0, // 只占 $100 名义
      },
    ],
  });
  const coreSecondLong = arbFair.evaluate({
    symbol: 'SOLUSDT',
    poolId: 'CORE16',
    strategyId: 'chan_mtf_c4_1h',
    direction: 'LONG',
    plannedRiskPct: 0.005,
    otherPoolHasSameDirCandidate: true,
  });
  assert.equal(coreSecondLong.allowed, false);
  assert.equal(coreSecondLong.reservedFairShare, true);
  assert.equal(coreSecondLong.reasonCode, 'GLOBAL_SAME_DIRECTION_CAP');

  // 4. C4 子上限防饥饿：空仓下 CORE16 单槽上限 60%，但 C4 受 c4SubCapNotionalPct=0.35 约束
  const arbEmpty = new PoolArbitrator({ live: cfg.live, sizingEquityUsd: 600, openIntents: [] });
  const c4Check = arbEmpty.evaluate({
    symbol: 'SOLUSDT',
    poolId: 'CORE16',
    strategyId: 'chan_mtf_c4_1h',
    direction: 'LONG',
    plannedRiskPct: 0.005,
  });
  assert.equal(c4Check.allowed, true);
  assert.ok(Math.abs(c4Check.effectiveSlotCapPct - 0.35) < 1e-6);

  // 5. 开放风险硬顶（0.025）：若尝试单笔注入 0.03 开放风险，直接拦截 OPEN_RISK_CAP
  const riskCapCheck = arbEmpty.evaluate({
    symbol: 'FILUSDT',
    poolId: 'OOS_4H',
    strategyId: 'chan_trend_c1_4h',
    direction: 'LONG',
    plannedRiskPct: 0.03,
  });
  assert.equal(riskCapCheck.allowed, false);
  assert.equal(riskCapCheck.reasonCode, 'OPEN_RISK_CAP');

  // 6. 漂移拦截：DB 中 FILUSDT 归属 CORE16，但配置在 OOS_4H -> fail-closed
  const arbDrift = new PoolArbitrator({
    live: cfg.live,
    sizingEquityUsd: 600,
    openIntents: [{ ...openIntents(db)[0]!, symbol: 'FILUSDT', pool_id: 'CORE16' }],
  });
  const driftRes = arbDrift.evaluate({
    symbol: 'FILUSDT',
    poolId: 'OOS_4H',
    strategyId: 'chan_trend_c1_4h',
    direction: 'SHORT',
    plannedRiskPct: 0.005,
  });
  assert.equal(driftRes.allowed, false);
  assert.equal(driftRes.reasonCode, 'POOL_MEMBERSHIP_DRIFT');
  db.close();
});

test('MtmRiskStore：12% 连续 2h 进黄灯缩槽不砍风险、15% 立即红灯、48h 回滞复档、过期 fail-closed 与重启持久化', () => {
  const cfg = loadConfig({ configPath: STAGED_DUAL_CONFIG, envPath: null, engineRoot: ENGINE_ROOT, env: {} });
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: 1_700_000_000_000 });
  const store = new MtmRiskStore(db, cfg.live.degradeGuard, 600);
  const hash = computeDegradeConfigHash(cfg.live);
  const H = 3_600_000;
  let t = 1_700_000_000_000;

  // 0. 尚未采样 -> fail-closed RED (MTM_SAMPLE_MISSING)
  assert.equal(store.currentDirective(t).blocksNewEntries, true);
  assert.equal(store.currentDirective(t).sampleStale, true);

  // 1. 正常绿灯（$600）
  store.evaluateAndPersist({ nowMs: t, walletBalanceUsd: 600, totalEquityUsd: 600, unrealizedPnlUsd: 0, equityCapUsd: 600, configHash: hash });
  assert.equal(store.currentDirective(t).tier, 'GREEN');

  // 2. 第 1 小时 MTM 回撤 12.5%（$525）：尚未满 2 小时确认，保持 GREEN（防单针误触）
  t += H;
  store.evaluateAndPersist({ nowMs: t, walletBalanceUsd: 600, totalEquityUsd: 525, unrealizedPnlUsd: -75, equityCapUsd: 600, configHash: hash });
  assert.equal(store.currentDirective(t).tier, 'GREEN');

  // 3. 第 2 小时仍 >= 12%：确认进 YELLOW，缩槽至 3，但保留单笔风险系数 1.0！
  t += H;
  const rY = store.evaluateAndPersist({ nowMs: t, walletBalanceUsd: 600, totalEquityUsd: 522, unrealizedPnlUsd: -78, equityCapUsd: 600, configHash: hash });
  assert.equal(rY.tierChanged, true);
  assert.equal(rY.directive.tier, 'YELLOW');
  assert.equal(rY.directive.maxSlotsOverride, 3);
  assert.equal(rY.directive.riskMultiplier, 1.0);
  assert.equal(rY.directive.blocksNewEntries, false);

  // 4. 模拟重启 + 配置指纹变化：绝不静默重置回 GREEN
  const storeAfterRestart = new MtmRiskStore(db, cfg.live.degradeGuard, 600);
  storeAfterRestart.hydrate(t + 60_000, 'changed_hash_1234');
  assert.equal(storeAfterRestart.currentDirective(t + 60_000).tier, 'YELLOW');

  // 5. 采样超龄 (> 2h) -> fail-closed 禁止新开仓
  assert.equal(storeAfterRestart.currentDirective(t + 3 * H).blocksNewEntries, true);
  assert.equal(storeAfterRestart.currentDirective(t + 3 * H).sampleStale, true);

  // 6. 回撤击穿 15%（$505）-> 立即 RED 禁止新开仓
  t += H;
  const rR = store.evaluateAndPersist({ nowMs: t, walletBalanceUsd: 600, totalEquityUsd: 505, unrealizedPnlUsd: -95, equityCapUsd: 600, configHash: hash });
  assert.equal(rR.directive.tier, 'RED');
  assert.equal(rR.directive.blocksNewEntries, true);

  // 7. 回撤修复至 7%（$558）连续 24h -> RED 只能降一级回 YELLOW，绝不直接跳回 GREEN
  for (let i = 0; i < 24; i += 1) {
    t += H;
    store.evaluateAndPersist({ nowMs: t, walletBalanceUsd: 558, totalEquityUsd: 558, unrealizedPnlUsd: 0, equityCapUsd: 600, configHash: hash });
  }
  assert.equal(store.currentDirective(t).tier, 'YELLOW');

  // 8. 继续稳定在 <= 8% 满 48h -> 恢复 GREEN
  for (let i = 0; i < 48; i += 1) {
    t += H;
    store.evaluateAndPersist({ nowMs: t, walletBalanceUsd: 560, totalEquityUsd: 560, unrealizedPnlUsd: 0, equityCapUsd: 600, configHash: hash });
  }
  assert.equal(store.currentDirective(t).tier, 'GREEN');
  db.close();
});

test('BinanceRequestScheduler：权重估算精确、硬顶与 418 对读写一律生效', () => {
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/premiumIndex', {}), 10);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/premiumIndex', { symbol: 'BTCUSDT' }), 1);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/ticker/bookTicker', {}), 5);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/ticker/bookTicker', { symbol: 'BTCUSDT' }), 2);
  assert.equal(estimateEndpointWeight('GET', '/fapi/v1/openOrders', {}), 40);

  const sched = new BinanceRequestScheduler({ softCap: 1800, hardCap: 2100 });
  const now = 1_700_000_000_000;
  sched.recordServerWeight(now, 2095);
  // V-7：硬顶必须约束「读 + 写」。旧实现放行写请求，会让下单绕过本地预算直撞交易所 2400/min 红线。
  assert.equal(sched.checkBeforeSend(now + 1000, 10, false, false).ok, false);
  assert.equal(sched.checkBeforeSend(now + 1000, 40, false, true).ok, false);
  assert.equal(sched.checkBeforeSend(now + 1000, 10, true, false).ok, false); // 2095+10 > 2100

  sched.markBanned(now + 2000, 60_000);
  assert.equal(sched.state(now + 3000).state, 'BANNED');
  assert.equal(sched.checkBeforeSend(now + 3000, 1, false, false).ok, false);
  assert.equal(sched.checkBeforeSend(now + 3000, 1, false, true).ok, false);
  // 封禁期继续写只会延长封禁，必须一并拦截
  assert.equal(sched.checkBeforeSend(now + 3000, 1, true, false).ok, false);
});

test('ensureIsolated：有在途挂单触发 -4067 时实查逐仓状态（ISOLATED 放行 / CROSS 拒绝）', async () => {
  function makeBroker(marginType: 'isolated' | 'cross'): BinanceFuturesBroker {
    return new BinanceFuturesBroker({
      apiKey: 'k',
      apiSecret: 's',
      baseUrl: 'http://127.0.0.1:1',
      mode: 'PAPER',
      fetchImpl: (async (input: string | URL) => {
        const url = String(input);
        if (url.includes('/fapi/v1/marginType')) {
          return new Response(
            JSON.stringify({ code: -4067, msg: 'Position side cannot be changed if there exists open orders.' }),
            { status: 400 },
          );
        }
        if (url.includes('/fapi/v2/positionRisk')) {
          return new Response(
            JSON.stringify([{ symbol: '1000SHIBUSDT', positionAmt: '-22277', marginType, leverage: '1' }]),
            { status: 200 },
          );
        }
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
    });
  }

  const ok = await makeBroker('isolated').ensureIsolated('1000SHIBUSDT');
  assert.equal(ok.changed, false);

  await assert.rejects(() => makeBroker('cross').ensureIsolated('1000SHIBUSDT'), /Position side cannot be changed/);
});

test('ExecutionEngine 2× 安全防线：杠杆不匹配不落 intent；强平距离 < 2× 止损立即紧急平仓；达标则落 pool_id & leverage', async () => {
  const filters: ExchangeSymbolFilters = {
    symbol: 'SOLUSDT',
    tickSize: 0.01,
    stepSize: 0.1,
    minQty: 0.1,
    minNotional: 5,
    quantityPrecision: 1,
    pricePrecision: 2,
    status: 'TRADING',
  };

  function makeMockBroker(opts: { returnedLeverage: number; liqPrice: number | null }): {
    broker: BrokerAdapter;
    emergencyClosed: { called: boolean };
  } {
    const emergencyClosed = { called: false };
    const broker: BrokerAdapter = {
      name: 'mock',
      mode: 'PAPER',
      ping: async () => {},
      getServerTimeMs: async () => Date.now(),
      syncTime: async () => 0,
      getSymbolFilters: async () => new Map([['SOLUSDT', filters]]),
      getAccount: async () => ({ totalEquityUsd: 600, walletBalanceUsd: 600, availableUsd: 500, unrealizedPnlUsd: 0 }),
      getPositions: async (): Promise<PositionSnapshot[]> => [
        {
          symbol: 'SOLUSDT',
          positionAmt: 2,
          entryPrice: 100,
          markPrice: 100,
          liquidationPrice: opts.liqPrice,
          unrealizedPnl: 0,
          leverage: opts.returnedLeverage,
          marginType: 'ISOLATED',
          positionSide: 'BOTH',
          updateTimeMs: Date.now(),
        },
      ],
      getOpenOrders: async () => [],
      getKlines: async () => [],
      getBookTicker: async () => ({ symbol: 'SOLUSDT', bidPrice: 99.9, askPrice: 100.1, timeMs: Date.now() }),
      getPremiumIndex: async () => ({ symbol: 'SOLUSDT', markPrice: 100, fundingRate8h: 0.0001, nextFundingTimeMs: null }),
      ensurePositionModeOneWay: async () => ({ changed: false, mode: 'ONE_WAY' }),
      ensureIsolated: async () => ({ changed: false }),
      ensureLeverage: async (_s, _l) => ({ changed: false, leverage: opts.returnedLeverage }),
      createOrder: async (req): Promise<OrderSnapshot> => {
        if (req.reduceOnly && req.type === 'MARKET') emergencyClosed.called = true;
        return {
          symbol: req.symbol,
          clientOrderId: req.clientOrderId,
          exchangeOrderId: `ex_${req.clientOrderId}`,
          side: req.side,
          type: req.type,
          status: req.type === 'MARKET' ? 'FILLED' : 'NEW',
          origQty: req.quantity ?? 0,
          executedQty: req.type === 'MARKET' ? (req.quantity ?? 0) : 0,
          avgPrice: req.type === 'MARKET' ? 100 : 0,
          price: req.price ?? 0,
          stopPrice: req.stopPrice ?? 0,
          reduceOnly: Boolean(req.reduceOnly),
          workingType: req.workingType ?? null,
          updateTimeMs: Date.now(),
        };
      },
      queryOrder: async () => null,
      cancelOrder: async () => {},
      cancelAllOpenOrders: async () => {},
      getApiRestrictions: async () => ({ available: false, reason: 'mock' }),
    };
    return { broker, emergencyClosed };
  }

  // Case 1: 请求 2×，交易所返回 1× -> FAILED (LEVERAGE_MISMATCH)，DB 零 intent
  {
    const db = openDatabase({ filePath: ':memory:' });
    migrate(db, { nowMs: 1_700_000_000_000 });
    const dec = insertDecision(db, {
      symbol: 'SOLUSDT', timeframe: '1h', closedBarTimeMs: 1_700_000_000_000, modelId: 't', promptVersion: 'v1', latencyMs: 0,
      planDirection: 'LONG', planEntryMid: 100, planStopLoss: 90, planTp1: 120, inputSnapshotJson: '{}', aiAction: 'LONG',
      finalGateStatus: 'EXECUTED', createdAtMs: 1_700_000_000_000,
    });
    const { broker } = makeMockBroker({ returnedLeverage: 1, liqPrice: 52 });
    const engine = new ExecutionEngine({ db, broker, mode: 'PAPER', retryDelayMs: 0 });
    const out = await engine.execute({
      decisionId: dec.id, symbol: 'SOLUSDT', direction: 'LONG', markPrice: 100, qty: 2, stopPrice: 90, tp1: 120, tp2: null,
      tpMode: 'TRAILING_ONLY', filters, riskUsd: 20, barSec: 1_700_000_000, leverage: 2, poolId: 'CORE16',
    });
    assert.equal(out.status, 'FAILED');
    assert.match(out.detail, /LEVERAGE_MISMATCH/);
    assert.equal(allIntents(db).length, 0);
    db.close();
  }

  // Case 2: 请求 2×，强平价 85（距 100 仅 15 < 2×止损距离 20）-> EMERGENCY_CLOSED (LIQUIDATION_TOO_CLOSE)
  {
    const db = openDatabase({ filePath: ':memory:' });
    migrate(db, { nowMs: 1_700_000_000_000 });
    const dec = insertDecision(db, {
      symbol: 'SOLUSDT', timeframe: '1h', closedBarTimeMs: 1_700_000_000_000, modelId: 't', promptVersion: 'v1', latencyMs: 0,
      planDirection: 'LONG', planEntryMid: 100, planStopLoss: 90, planTp1: 120, inputSnapshotJson: '{}', aiAction: 'LONG',
      finalGateStatus: 'EXECUTED', createdAtMs: 1_700_000_000_000,
    });
    const { broker, emergencyClosed } = makeMockBroker({ returnedLeverage: 2, liqPrice: 85 });
    const engine = new ExecutionEngine({ db, broker, mode: 'PAPER', retryDelayMs: 0 });
    const out = await engine.execute({
      decisionId: dec.id, symbol: 'SOLUSDT', direction: 'LONG', markPrice: 100, qty: 2, stopPrice: 90, tp1: 120, tp2: null,
      tpMode: 'TRAILING_ONLY', filters, riskUsd: 20, barSec: 1_700_000_000, leverage: 2, liquidationSafetyMultiple: 2.0, poolId: 'CORE16',
    });
    assert.equal(out.status, 'EMERGENCY_CLOSED');
    assert.equal(emergencyClosed.called, true);
    assert.match(out.detail, /LIQUIDATION_TOO_CLOSE/);
    db.close();
  }

  // Case 3: 请求 2×，强平价 52（距 100 为 48 >= 2×10=20）-> PROTECTED，落库 pool_id=CORE16 & leverage=2
  {
    const db = openDatabase({ filePath: ':memory:' });
    migrate(db, { nowMs: 1_700_000_000_000 });
    const dec = insertDecision(db, {
      symbol: 'SOLUSDT', timeframe: '1h', closedBarTimeMs: 1_700_000_000_000, modelId: 't', promptVersion: 'v1', latencyMs: 0,
      planDirection: 'LONG', planEntryMid: 100, planStopLoss: 90, planTp1: 120, inputSnapshotJson: '{}', aiAction: 'LONG',
      finalGateStatus: 'EXECUTED', createdAtMs: 1_700_000_000_000,
    });
    const { broker } = makeMockBroker({ returnedLeverage: 2, liqPrice: 52 });
    const engine = new ExecutionEngine({ db, broker, mode: 'PAPER', retryDelayMs: 0 });
    const out = await engine.execute({
      decisionId: dec.id, symbol: 'SOLUSDT', direction: 'LONG', markPrice: 100, qty: 2, stopPrice: 90, tp1: 120, tp2: null,
      tpMode: 'TRAILING_ONLY', filters, riskUsd: 20, barSec: 1_700_000_000, leverage: 2, poolId: 'CORE16', entryDegradeTier: 'GREEN', entryMtmDdPct: 0.02,
    });
    assert.equal(out.status, 'PROTECTED');
    const intents = allIntents(db);
    assert.equal(intents.length, 1);
    assert.equal(intents[0]!.pool_id, 'CORE16');
    assert.equal(intents[0]!.leverage, 2);
    assert.equal(intents[0]!.entry_degrade_tier, 'GREEN');
    db.close();
  }
});
