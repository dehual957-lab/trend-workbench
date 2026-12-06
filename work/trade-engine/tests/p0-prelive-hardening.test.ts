/**
 * 实盘前终审 P0/P1 系统止血回归测试（全量覆盖红队复现的 6 大故障注入场景 + 策略对齐断言）：
 *   1. SYS-P0-1：Reconciler 查单遇 429/超时绝不将 PENDING_SUBMIT 误标 CANCELED，保持 DIRTY
 *   2. SYS-P0-2：ExecutionEngine 入场超时(结果未知) + 查单网络异常 → 保留 PENDING_SUBMIT + DIRTY，绝不判死遗留裸仓
 *   3. SYS-P0-3：RiskLedger 峰值回撤 20% 熔断 + equityCapUsd 基线防污染（200U旧库 assertBaseline 拦截、1718U旧库首笔盈利不误杀）
 *   4. SYS-P1-1：flattenPosition 遇部分成交严禁标记 CLOSED 或撤销旧止损，转 ERROR_RECONCILE + DIRTY
 *   5. SYS-P1-2：单向防追高门：点入场/单向区下，多头更优回踩价放行、不利追高仍拦截
 *   6. SYS-P1-3：孤儿挂单撤单失败必须 blocking:true 并锁 DIRTY，禁止放行新开仓
 *   7. SYS-P1-4：placeChild 遇 -4116 重复 cid 先查单采纳；executePartialTrim 崩溃后重入自动查交易所 _T1 防二次减仓；NOTIONAL 过滤器兼容 + GET 429 退避重试
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import * as ledger from '../src/db/ledger.ts';
import { ExecutionEngine } from '../src/execution/engine.ts';
import { Reconciler } from '../src/execution/reconciler.ts';
import { RiskLedger, computeManagedUnrealizedPnl, evaluateGate } from '../src/risk/guard.ts';
import { MtmRiskStore } from '../src/risk/degrade-guard.ts';
import { LiveState } from '../src/api/state.ts';
import { loadConfig } from '../src/config.ts';
import { sizePosition } from '../src/risk/position-sizer.ts';
import { BinanceFuturesBroker, parseSymbolFilters } from '../src/brokers/binance-futures.ts';
import { BrokerError, type BrokerAdapter, type ExchangeSymbolFilters } from '../src/brokers/types.ts';

const NOW = 1_764_400_000_000;
const ETH_FILTER: ExchangeSymbolFilters = {
  symbol: 'ETHUSDT',
  tickSize: 0.01,
  stepSize: 0.001,
  minQty: 0.001,
  minNotional: 20,
  quantityPrecision: 3,
  pricePrecision: 2,
  status: 'TRADING',
};

function makeDb() {
  const db = openDatabase({ filePath: ':memory:', wal: false });
  migrate(db);
  return db;
}

function seedDecision(db: ReturnType<typeof makeDb>, sym = 'ETHUSDT', barMs = NOW) {
  return ledger.insertDecision(db, {
    decisionHash: `h_${sym}_${barMs}_${Math.random()}`,
    traceId: `t_${barMs}`,
    symbol: sym,
    timeframe: '4h',
    closedBarTimeMs: barMs,
    modelId: 'strategy:chan_trend_c1_4h',
    promptVersion: 'v1',
    latencyMs: 0,
    planDirection: 'LONG',
    planEntryMid: 3000,
    planStopLoss: 2900,
    planTp1: 3300,
    planTp2: null,
    inputSnapshotJson: '{}',
    rawResponseText: null,
    aiAction: 'LONG',
    aiConfidence: 1,
    aiSizeMultiplier: 1,
    aiTpMode: 'TRAILING_ONLY',
    aiRiskFlagsJson: '[]',
    aiReasoning: 'test',
    finalGateStatus: 'EXECUTED',
    rejectReason: null,
    strategyId: 'chan_trend_c1_4h',
    coinArchetype: 'A_MAJOR_TREND',
    createdAtMs: barMs,
  }).id;
}

function makeMockBroker(overrides: Record<string, unknown> = {}): BrokerAdapter {
  return {
    name: 'mock',
    mode: 'LIVE',
    ping: async () => {},
    getServerTimeMs: async () => NOW,
    syncTime: async () => 0,
    getSymbolFilters: async () => new Map([['ETHUSDT', ETH_FILTER]]),
    getAccount: async () => ({ totalEquityUsd: 600, walletBalanceUsd: 600, availableUsd: 600, unrealizedPnlUsd: 0 }),
    getPositions: async () => [],
    getOpenOrders: async () => [],
    getKlines: async () => [],
    getBookTicker: async () => ({ symbol: 'ETHUSDT', bidPrice: 3000, askPrice: 3000.5, timeMs: NOW }),
    getPremiumIndex: async () => ({ symbol: 'ETHUSDT', markPrice: 3000, fundingRate8h: 0.0001, nextFundingTimeMs: null }),
    ensurePositionModeOneWay: async () => ({ changed: false, mode: 'ONE_WAY' }),
    ensureIsolated: async () => ({ changed: false }),
    ensureLeverage: async () => ({ changed: false, leverage: 1 }),
    createOrder: async () => {
      throw new Error('not mocked');
    },
    queryOrder: async () => null,
    cancelOrder: async () => {},
    cancelAllOpenOrders: async () => {},
    getApiRestrictions: async () => ({ available: false, reason: 'mock' }),
    ...overrides,
  } as unknown as BrokerAdapter;
}

test('SYS-P0-1：Reconciler 查单遇 429 绝不将 PENDING_SUBMIT 判死，保持 DIRTY 等待采纳', async () => {
  const db = makeDb();
  const decId = seedDecision(db);
  const intentId = ledger.insertIntent(db, {
    decisionId: decId,
    mode: 'LIVE',
    symbol: 'ETHUSDT',
    side: 'BUY',
    state: 'PENDING_SUBMIT',
    plannedQty: 0.05,
    plannedEntry: 3000,
    plannedStop: 2900,
    plannedTp1: 3300,
    plannedTp2: null,
    riskUsd: 6,
    clientOrderId: 'tw_ETHUSDT_1764400000_L',
    strategyId: 'chan_trend_c1_4h',
    coinArchetype: 'A_MAJOR_TREND',
    nowMs: NOW,
  })!;
  const broker = makeMockBroker({
    getPositions: async () => [
      {
        symbol: 'ETHUSDT',
        positionAmt: 0.05,
        entryPrice: 3000,
        markPrice: 2990,
        unrealizedPnl: -0.5,
        leverage: 1,
        marginType: 'isolated',
        positionSide: 'BOTH',
        updateTimeMs: NOW,
      },
    ],
    queryOrder: async () => {
      throw new BrokerError({ kind: 'RATE_LIMIT', message: 'HTTP 429', httpStatus: 429, code: -1003 });
    },
  });
  const engine = new ExecutionEngine({ db, broker, mode: 'LIVE', clock: () => NOW, sleep: async () => {} });
  const rec = new Reconciler({
    db,
    broker,
    engine,
    clock: () => NOW,
    sleep: async () => {},
    initialFilters: new Map([['ETHUSDT', ETH_FILTER]]),
  });
  const report = await rec.runStartup();
  assert.equal(report.clean, false);
  assert.equal(ledger.getHealth(db).reconcileStatus, 'DIRTY');
  assert.equal(ledger.getIntent(db, intentId)!.state, 'PENDING_SUBMIT', '查单 429 严禁标 CANCELED');
  db.close();
});

test('SYS-P0-2：ExecutionEngine 入场超时 + 查单网络异常 → 保留 PENDING_SUBMIT 并锁 DIRTY', async () => {
  const db = makeDb();
  const decId = seedDecision(db);
  const broker = makeMockBroker({
    createOrder: async () => {
      throw new BrokerError({ kind: 'TIMEOUT', message: 'timeout', isUnknownOutcome: true });
    },
    queryOrder: async () => {
      throw new BrokerError({ kind: 'NETWORK', message: 'ECONNRESET', isUnknownOutcome: true });
    },
  });
  const engine = new ExecutionEngine({ db, broker, mode: 'LIVE', clock: () => NOW, sleep: async () => {} });
  const out = await engine.execute({
    decisionId: decId,
    symbol: 'ETHUSDT',
    direction: 'LONG',
    markPrice: 3000,
    qty: 0.05,
    stopPrice: 2900,
    tp1: 3300,
    tp2: null,
    tpMode: 'TRAILING_ONLY',
    filters: ETH_FILTER,
    riskUsd: 6,
    barSec: 1_764_400_000,
  });
  assert.equal(out.status, 'ENTRY_NOT_FILLED');
  assert.equal(ledger.getIntent(db, out.intentId!)!.state, 'PENDING_SUBMIT');
  assert.equal(ledger.getHealth(db).reconcileStatus, 'DIRTY');
  db.close();
});

test('SYS-P0-3：RiskLedger 峰值回撤 20% 熔断 + 存量 200U/1718U 旧库防污染', () => {
  // 1) 峰值回撤保护：600 -> 1100 -> 870 (-20.9% 峰值回撤) 必须触发永久熔断
  const dbPeak = makeDb();
  const rlPeak = new RiskLedger(dbPeak, {
    initialEquityUsd: 600,
    equityCapUsd: 600,
    maxDailyLossPct: 0.05,
    maxTotalDrawdownPct: 0.2,
    maxConsecutiveLosses: 6,
    cooldownHours: 2,
  });
  rlPeak.ensureDay(Date.UTC(2026, 10, 1), 600);
  rlPeak.ensureDay(Date.UTC(2026, 10, 2), 1100);
  const afterPeakDrop = rlPeak.recordClosedTrade({ pnlUsd: -230, equityUsd: 870 }, Date.UTC(2026, 10, 3));
  assert.equal(afterPeakDrop.global_killed, 1);
  assert.equal(afterPeakDrop.trip_reason, 'MAX_TOTAL_DRAWDOWN');
  dbPeak.close();

  // 2) 存量 200U 旧库切 600U 未 rebase → assertBaseline 必须拦截
  const dbOld200 = makeDb();
  const rlOld200 = new RiskLedger(dbOld200, {
    initialEquityUsd: 600,
    equityCapUsd: 600,
    maxDailyLossPct: 0.05,
    maxTotalDrawdownPct: 0.2,
    maxConsecutiveLosses: 6,
    cooldownHours: 2,
  });
  rlOld200.ensureDay(Date.UTC(2026, 9, 1), 200);
  const check200 = rlOld200.assertBaseline(
    { walletBalanceUsd: 1700, totalEquityUsd: 1700, unrealizedPnlUsd: 0 },
    'LIVE',
    { equityCapUsd: 600 },
  );
  assert.equal(check200.ok, false, '200U 旧库未 rebase 不得静默放行');
  dbOld200.close();

  // 3) 存量 1718U 旧行 + equityCapUsd=600 → 首笔盈利 +5U（子账户 605U）绝不误触发熔断
  const dbOld1718 = makeDb();
  const rlOld1718 = new RiskLedger(dbOld1718, {
    initialEquityUsd: 600,
    equityCapUsd: 600,
    maxDailyLossPct: 0.05,
    maxTotalDrawdownPct: 0.2,
    maxConsecutiveLosses: 6,
    cooldownHours: 2,
  });
  rlOld1718.ensureDay(Date.UTC(2026, 9, 1), 1718);
  const afterWin = rlOld1718.recordClosedTrade({ pnlUsd: 5, equityUsd: 605 }, Date.UTC(2026, 10, 1));
  assert.equal(afterWin.global_killed, 0, '子账户 605U 盈利绝不能因旧 1718U 行误熔断');
  dbOld1718.close();
});

test('SYS-P1-1：flattenPosition 遇部分成交不标 CLOSED、不撤兄弟止损，转 ERROR_RECONCILE + DIRTY', async () => {
  const db = makeDb();
  const decId = seedDecision(db);
  const intentId = ledger.insertIntent(db, {
    decisionId: decId,
    mode: 'LIVE',
    symbol: 'ETHUSDT',
    side: 'BUY',
    state: 'EXIT_PROTECTED',
    plannedQty: 0.1,
    plannedEntry: 3000,
    plannedStop: 2900,
    plannedTp1: 3300,
    plannedTp2: null,
    riskUsd: 10,
    clientOrderId: 'tw_ETHUSDT_1764400001_L',
    nowMs: NOW,
  })!;
  ledger.updateIntent(db, intentId, { netFilledQty: 0.1, avgEntryPrice: 3000 }, NOW);
  let cancelCalled = false;
  const broker = makeMockBroker({
    createOrder: async (req: { symbol: string; clientOrderId: string; side: 'BUY' | 'SELL'; type: string }) => ({
      symbol: req.symbol,
      clientOrderId: req.clientOrderId,
      exchangeOrderId: '999',
      side: req.side,
      type: req.type,
      status: 'PARTIALLY_FILLED',
      origQty: 0.1,
      executedQty: 0.04,
      avgPrice: 2890,
      price: 0,
      stopPrice: 0,
      reduceOnly: true,
      workingType: null,
      updateTimeMs: NOW,
    }),
    cancelOrder: async () => {
      cancelCalled = true;
    },
  });
  const engine = new ExecutionEngine({ db, broker, mode: 'LIVE', clock: () => NOW, sleep: async () => {} });
  const ok = await engine.flattenPosition({
    intentId,
    symbol: 'ETHUSDT',
    direction: 'LONG',
    qty: 0.1,
    reason: 'STOP_LOSS',
    nowMs: NOW,
  });
  assert.equal(ok, false);
  assert.equal(ledger.getIntent(db, intentId)!.state, 'ERROR_RECONCILE');
  assert.equal(ledger.getHealth(db).reconcileStatus, 'DIRTY');
  assert.equal(cancelCalled, false, '残余仓位存在时严禁撤销旧止损');
  db.close();
});

test('SYS-P1-2：点入场单向防追高门放行更优回踩价，仍拦截不利方向追高', () => {
  const base = {
    nowMs: NOW,
    planDirection: 'LONG' as const,
    planEntryMid: 3000,
    planEntryLow: 3000,
    planEntryHigh: 3000,
    planStopLoss: 2900,
    planTp1: 3300,
    roundTripCostPct: 0.0016,
    tickSize: 0.01,
    atr14: 50,
    ai: { action: 'LONG' as const, confidence: 1, sizeMultiplier: 1 as const, tpMode: 'TP1_FULL' as const, riskFlags: [], reasoning: 'ok' },
    aiFallback: false,
    policy: 'PLAN_FIRST' as const,
    manualPause: false,
    health: { feedStatus: 'HEALTHY' as const, reconcileStatus: 'CLEAN' as const },
    risk: {
      tradeDateUtc: '2026-12-01',
      initialEquityUsd: 600,
      startEquityUsd: 600,
      peakEquityUsd: 600,
      equityUsd: 600,
      realizedPnlUsd: 0,
      unrealizedPnlUsd: 0,
      dayLossUsd: 0,
      drawdownUsd: 0,
      consecutiveLosses: 0,
      cooldownUntilMs: 0,
      dailyTripped: false,
      globalKilled: false,
      tripReason: null,
      openPositions: 0,
    },
    limits: {
      minConfidence: 0.62,
      maxConcurrentPositions: 3,
      maxDailyLossPct: 0.05,
      maxTotalDrawdownPct: 0.2,
      entryDeviationAtrMultiplier: 0.25,
      entryDeviationStopMultiplier: 0.25,
    },
  };
  const better = evaluateGate({
    ...base,
    markPrice: 2980,
    size: (stopPrice) =>
      sizePosition({ equityUsd: 600, riskPerTradePct: 0.01, maxNotionalPct: 0.3, roundTripCostPct: 0.0016, sizeMultiplier: 1, markPrice: 2980, stopPrice, filters: ETH_FILTER }),
  });
  assert.equal(better.status, 'EXECUTED', '多头更优回踩价不得被追高门误杀');

  const chased = evaluateGate({
    ...base,
    markPrice: 3020, // +20 > budget 12.5
    size: (stopPrice) =>
      sizePosition({ equityUsd: 600, riskPerTradePct: 0.01, maxNotionalPct: 0.3, roundTripCostPct: 0.0016, sizeMultiplier: 1, markPrice: 3020, stopPrice, filters: ETH_FILTER }),
  });
  assert.equal(chased.status, 'REJECTED_BY_RISK');
  assert.equal(chased.reason, 'SKIPPED_CHASE_LIMIT');
});

test('SYS-P1-3：孤儿止损撤单失败必须 blocking:true 并锁 DIRTY', async () => {
  const db = makeDb();
  const broker = makeMockBroker({
    getOpenOrders: async () => [
      {
        symbol: 'ETHUSDT',
        clientOrderId: 'tw_ETHUSDT_1699990000_L_SL',
        exchangeOrderId: '777',
        side: 'SELL',
        type: 'STOP_MARKET',
        status: 'NEW',
        origQty: 0.05,
        executedQty: 0,
        avgPrice: 0,
        price: 0,
        stopPrice: 2900,
        reduceOnly: true,
        workingType: 'MARK_PRICE',
        updateTimeMs: NOW,
      },
    ],
    cancelOrder: async () => {
      throw new BrokerError({ kind: 'NETWORK', message: 'cancel failed' });
    },
  });
  const engine = new ExecutionEngine({ db, broker, mode: 'LIVE', clock: () => NOW, sleep: async () => {} });
  const rec = new Reconciler({ db, broker, engine, clock: () => NOW, sleep: async () => {} });
  const rep = await rec.runCycle('periodic');
  assert.equal(rep.clean, false);
  assert.equal(ledger.getHealth(db).reconcileStatus, 'DIRTY');
  assert.ok(rep.issues.some((i) => i.kind === 'CANCEL_FAILED' && i.blocking === true));
  db.close();
});

test('SYS-P1-4：executePartialTrim 崩溃幂等防二次减仓 + NOTIONAL 过滤器兼容 + GET 429 重试', async () => {
  // 1) NOTIONAL 新过滤器兼容
  const parsed = parseSymbolFilters({
    symbol: 'ETHUSDT',
    pricePrecision: 2,
    quantityPrecision: 3,
    status: 'TRADING',
    filters: [
      { filterType: 'PRICE_FILTER', tickSize: '0.01' },
      { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001' },
      { filterType: 'NOTIONAL', minNotional: '20' },
    ],
  });
  assert.equal(parsed.minNotional, 20);

  // 2) GET 429 瞬时限频自动重试，418 不重试
  let calls429 = 0;
  const b429 = new BinanceFuturesBroker({
    apiKey: 'k',
    apiSecret: 's',
    baseUrl: 'https://example.invalid',
    mode: 'PAPER',
    sleepImpl: async () => {},
    readRetryBaseDelayMs: 0,
    fetchImpl: (async () => {
      calls429 += 1;
      if (calls429 === 1) return new Response(JSON.stringify({ code: -1003, msg: 'Too many requests' }), { status: 429 });
      return new Response(JSON.stringify({ serverTime: NOW }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(await b429.getServerTimeMs(), NOW);
  assert.equal(calls429, 2);

  let calls418 = 0;
  const b418 = new BinanceFuturesBroker({
    apiKey: 'k',
    apiSecret: 's',
    baseUrl: 'https://example.invalid',
    mode: 'PAPER',
    sleepImpl: async () => {},
    readRetryBaseDelayMs: 0,
    fetchImpl: (async () => {
      calls418 += 1;
      return new Response(JSON.stringify({ code: -1003, msg: 'IP banned' }), { status: 418 });
    }) as typeof fetch,
  });
  await assert.rejects(() => b418.getServerTimeMs());
  assert.equal(calls418, 1, 'HTTP 418 IP 封禁绝不继续重试');

  // 3) 崩溃后 _T1 已成交但 DB divergence_trim_done=0 → 自动查单回填，绝不发第二次减仓单
  const db = makeDb();
  const decId = seedDecision(db);
  const cid = 'tw_ETHUSDT_1764400099_L';
  const intentId = ledger.insertIntent(db, {
    decisionId: decId,
    mode: 'LIVE',
    symbol: 'ETHUSDT',
    side: 'BUY',
    state: 'EXIT_PROTECTED',
    plannedQty: 0.1,
    plannedEntry: 3000,
    plannedStop: 2900,
    plannedTp1: 3300,
    plannedTp2: null,
    riskUsd: 10,
    clientOrderId: cid,
    nowMs: NOW,
  })!;
  let createCalls = 0;
  const broker = makeMockBroker({
    queryOrder: async (_sym: string, qCid: string) =>
      qCid === `${cid}_T1`
        ? {
            symbol: 'ETHUSDT',
            clientOrderId: qCid,
            exchangeOrderId: 'trim-1',
            side: 'SELL',
            type: 'MARKET',
            status: 'FILLED',
            origQty: 0.05,
            executedQty: 0.05,
            avgPrice: 3300,
            price: 0,
            stopPrice: 0,
            reduceOnly: true,
            workingType: null,
            updateTimeMs: NOW,
          }
        : null,
    createOrder: async () => {
      createCalls += 1;
      throw new Error('should never submit second trim');
    },
  });
  const engine = new ExecutionEngine({ db, broker, mode: 'LIVE', clock: () => NOW, sleep: async () => {} });
  const trimRes = await engine.executePartialTrim({
    intentId,
    symbol: 'ETHUSDT',
    direction: 'LONG',
    positionQty: 0.05,
    fraction: 0.5,
    markPrice: 3300,
    filters: ETH_FILTER,
    nowMs: NOW,
  });
  assert.equal(trimRes.status, 'ALREADY_TRIMMED');
  assert.equal(createCalls, 0);
  assert.equal(Number(ledger.getIntent(db, intentId)!.divergence_trim_done), 1);
  db.close();
});

test('SYS-P1-5：executePartialTrim 预查 _T1 遇 429/超时必须 fail-closed 拒绝重复发单；unlock 重置历史峰值水位防秒死锁', async () => {
  // 1) _T1 query error -> fail-closed
  const db = makeDb();
  const decId = seedDecision(db);
  const cid = 'tw_ETHUSDT_1764400099_L';
  const intentId = ledger.insertIntent(db, {
    decisionId: decId,
    mode: 'LIVE',
    symbol: 'ETHUSDT',
    side: 'BUY',
    state: 'EXIT_PROTECTED',
    plannedQty: 0.1,
    plannedEntry: 3000,
    plannedStop: 2900,
    plannedTp1: 3300,
    plannedTp2: null,
    riskUsd: 10,
    clientOrderId: cid,
    nowMs: NOW,
  })!;
  let createCalls = 0;
  const broker = makeMockBroker({
    queryOrder: async () => {
      throw new BrokerError({ kind: 'RATE_LIMIT', message: '429 Too Many Requests', httpStatus: 429 });
    },
    createOrder: async () => {
      createCalls += 1;
      throw new Error('must not fire market trim when _T1 query failed');
    },
  });
  const engine = new ExecutionEngine({ db, broker, mode: 'LIVE', clock: () => NOW, sleep: async () => {} });
  const res = await engine.executePartialTrim({
    intentId,
    symbol: 'ETHUSDT',
    direction: 'LONG',
    positionQty: 0.1,
    fraction: 0.5,
    markPrice: 3300,
    filters: ETH_FILTER,
    nowMs: NOW,
  });
  assert.equal(res.status, 'FAILED');
  assert.equal(createCalls, 0, '查单失败时必须 fail-closed 严禁盲目重复减仓');
  db.close();

  // 2) Peak-to-trough 20% kill -> explicit unlock() resets peak watermark so next snapshot does not immediately re-lock
  const db2 = makeDb();
  const rl = new RiskLedger(db2, {
    initialEquityUsd: 600,
    equityCapUsd: 600,
    maxDailyLossPct: 0.05,
    maxTotalDrawdownPct: 0.2,
    maxConsecutiveLosses: 6,
    cooldownHours: 2,
  });
  rl.ensureDay(Date.UTC(2026, 9, 1), 600);
  rl.recordClosedTrade({ pnlUsd: 400, equityUsd: 1000 }, Date.UTC(2026, 9, 2));
  const killed = rl.recordClosedTrade({ pnlUsd: -210, equityUsd: 790 }, Date.UTC(2026, 9, 3));
  assert.equal(killed.global_killed, 1, '1000 -> 790 (-21% 峰值回撤) 必须熔断');
  rl.unlock(Date.UTC(2026, 9, 4));
  const snapAfterUnlock = rl.snapshot({ equityUsd: 790, unrealizedPnlUsd: 0, openPositions: 0 }, Date.UTC(2026, 9, 4));
  assert.equal(snapAfterUnlock.globalKilled, false, '显式 unlock 后不得被旧 1000U 历史峰值立即秒锁');
  assert.ok(snapAfterUnlock.drawdownUsd < 1, 'unlock 后当前水位回撤应归零');
  db2.close();
});

test('SYS-P0-4：外部出金与非托管手工单彻底隔离（strategyNavUsd 免疫出金误杀 + 真亏仍熔断 + MTM/看板一致）', () => {
  const db = makeDb();
  const day1 = Date.UTC(2026, 11, 1, 12, 0, 0);
  const day2 = Date.UTC(2026, 11, 3, 8, 0, 0);
  const rl = new RiskLedger(db, {
    initialEquityUsd: 600,
    equityCapUsd: 600,
    maxDailyLossPct: 0.05,
    maxTotalDrawdownPct: 0.2,
    maxConsecutiveLosses: 6,
    cooldownHours: 2,
  });
  rl.ensureDay(day1, 600);

  // 1) 同账户托管持仓浮盈 +6.40U，但同账户存在非托管手工仓巨亏 -200U
  const managedUnreal = computeManagedUnrealizedPnl(
    [
      { symbol: '1000SHIBUSDT', positionAmt: -22277, unrealizedPnl: 6.4 },
      { symbol: 'BTCUSDT', positionAmt: 0.5, unrealizedPnl: -200 }, // 非托管手工单
    ],
    [{ symbol: '1000SHIBUSDT', side: 'SELL' }],
    -193.6,
  );
  assert.equal(managedUnreal, 6.4, '受管浮盈亏必须严格过滤非托管手工单');
  assert.equal(
    computeManagedUnrealizedPnl([{ symbol: 'BTCUSDT', positionAmt: 0.5, unrealizedPnl: -200 }], [], -200),
    0,
    '无托管持仓时受管浮盈亏恒为 0',
  );

  // 2) 复现 12-03 事故：外部出金导致交易所权益从 1718U 降至 88.44U（wallet=82.04, avail=0）
  const nav = rl.strategyNavUsd(88.44, managedUnreal, 600);
  const sizingEq = rl.effectiveEquityUsd(88.44, managedUnreal, 600);
  assert.equal(nav, 606.4, '绩效回撤轨 strategyNavUsd 必须免疫外部出金');
  assert.equal(sizingEq, 88.44, '执行仓位轨 effectiveEquityUsd 必须保守受限于真实余额');

  // 跨日后用 strategyNavUsd 驱动 snapshot 与 ensureDay：不触发总回撤熔断、不污染次日基准
  const snapOutflow = rl.snapshot({ equityUsd: nav, unrealizedPnlUsd: managedUnreal, openPositions: 1 }, day2);
  assert.equal(snapOutflow.globalKilled, false);
  assert.equal(snapOutflow.drawdownUsd, 0, '外部出金绝不得产生伪回撤');
  assert.equal(snapOutflow.startEquityUsd, 606.4, '次日起始基准绝不得被污染为 86U');

  // MtmRiskStore 使用 strategyNavUsd：保持 GREEN 且 mtmDdPct = 0（绝不被打成 85.67% RED）
  const mtm = new MtmRiskStore(
    db,
    {
      enabled: true,
      yellowMtmDdPct: 0.12,
      redMtmDdPct: 0.15,
      yellowConfirmHours: 2,
      yellowMaxSlots: 2,
      yellowMaxSameDir: 1,
      yellowRiskMultiplier: 1,
      redBlocksNewEntries: true,
      recoveryHysteresisPct: 0.04,
      recoveryHours: 48,
      staleSampleMaxAgeMs: 7_200_000,
      slippageAlertMult: 2,
      dailyFundingDragBps: 25,
    },
    600,
  );
  const mtmRes = mtm.evaluateAndPersist({
    nowMs: day2,
    walletBalanceUsd: 82.04,
    totalEquityUsd: 88.44,
    unrealizedPnlUsd: managedUnreal,
    equityCapUsd: 600,
    strategyNavUsd: nav,
    configHash: 'test-hash',
  });
  assert.equal(mtmRes.directive.tier, 'GREEN');
  assert.equal(mtmRes.directive.mtmDdPct, 0);

  // 3) 看板 LiveState.snapshot() 与引擎双轨一致，且显式标记 externalOutflowDetected
  const runtimeCfg = loadConfig({
    configPath: 'config/ai-live-m3-multi.json',
    env: { CONFIRM_LIVE_TRADING: 'I_UNDERSTAND_THE_RISK' },
  });
  const decId = ledger.insertDecision(db, {
    decisionHash: 'sys-p0-4-dec',
    symbol: '1000SHIBUSDT',
    timeframe: '4h',
    closedBarTimeMs: day1,
    modelId: 'strategy:chan_pullback_p1_4h',
    promptVersion: 'v1',
    latencyMs: 0,
    planDirection: 'SHORT',
    planEntryMid: 0.003682,
    planStopLoss: 0.003814,
    planTp1: 0.0033,
    planTp2: null,
    inputSnapshotJson: '{}',
    rawResponseText: '{}',
    aiAction: 'SHORT',
    aiConfidence: 1,
    aiSizeMultiplier: 1,
    aiTpMode: 'TRAILING_ONLY',
    aiRiskFlagsJson: '[]',
    aiReasoning: 'test',
    finalGateStatus: 'EXECUTED',
    rejectReason: null,
    createdAtMs: day1,
  }).id;
  ledger.insertIntent(db, {
    decisionId: decId,
    mode: 'PAPER',
    clientOrderId: 'tw_1000SHIBUSDT_test_S',
    symbol: '1000SHIBUSDT',
    side: 'SELL',
    plannedEntry: 0.003682,
    plannedQty: 22277,
    plannedStop: 0.003616,
    plannedTp1: 0.0033,
    plannedTp2: null,
    riskUsd: 3,
    state: 'EXIT_PROTECTED',
    nowMs: day1,
  });
  const store = new LiveState({ db, config: runtimeCfg, clock: () => day2, mtmStore: mtm });
  store.setExchangeSnapshot(
    {
      totalEquityUsd: 88.44,
      walletBalanceUsd: 82.04,
      availableUsd: 0,
      unrealizedPnlUsd: -193.6,
    },
    [
      {
        symbol: '1000SHIBUSDT',
        positionAmt: -22277,
        entryPrice: 0.003682,
        markPrice: 0.003395,
        unrealizedPnl: 6.4,
        leverage: 1,
        marginType: 'isolated',
        positionSide: 'BOTH',
        updateTimeMs: day2,
      },
      {
        symbol: 'BTCUSDT',
        positionAmt: 0.5,
        entryPrice: 90000,
        markPrice: 89600,
        unrealizedPnl: -200,
        leverage: 1,
        marginType: 'isolated',
        positionSide: 'BOTH',
        updateTimeMs: day2,
      },
    ],
    [],
  );
  const uiSnap = store.snapshot();
  assert.ok(uiSnap.risk, 'snapshot.risk 应存在');
  assert.equal(uiSnap.risk!.equityUsd, 606.4);
  assert.equal(uiSnap.risk!.rawExchangeEquityUsd, 88.44);
  assert.equal(uiSnap.risk!.externalOutflowDetected, true);
  assert.equal(uiSnap.risk!.drawdownUsd, 0);
  assert.equal(uiSnap.risk!.unrealizedPnlUsd, 6.4);

  // 4) 出金状态下盈利平仓 +6.4U：使用 strategyNavUsd 结算绝不误杀 global_killed=1
  const settledNav = rl.strategyNavUsd(88.44, 0, 600, 6.4);
  const closedWin = rl.recordClosedTrade({ pnlUsd: 6.4, equityUsd: settledNav, reason: 'TRAILING_STOP' }, day2 + 60_000);
  assert.equal(closedWin.global_killed, 0, '出金状态下盈利平仓绝不得触发永久停机');

  // 5) 策略真实亏损 -130U（即便账户里有 1500U 现金垫）：必须严格触发 20% 永久停机与 MTM RED
  const realLossNav = rl.strategyNavUsd(1500, 0, 600, -130);
  assert.equal(realLossNav, 476.4);
  const closedLoss = rl.recordClosedTrade({ pnlUsd: -130, equityUsd: realLossNav, reason: 'STOP_LOSS' }, day2 + 120_000);
  assert.equal(closedLoss.global_killed, 1, '策略真实亏损超 20% 必须严格永久停机');
  const mtmRed = mtm.evaluateAndPersist({
    nowMs: day2 + 3_600_000,
    walletBalanceUsd: 1500,
    totalEquityUsd: 1500,
    unrealizedPnlUsd: 0,
    equityCapUsd: 600,
    strategyNavUsd: realLossNav,
    configHash: 'test-hash',
  });
  assert.equal(mtmRed.directive.tier, 'RED', '策略真实回撤 >= 15% 必须严格进入 RED 降档');
  db.close();
});
