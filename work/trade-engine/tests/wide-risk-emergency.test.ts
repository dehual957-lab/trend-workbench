import assert from 'node:assert/strict';
import test from 'node:test';

import type { BrokerAdapter, OrderSnapshot, PositionSnapshot } from '../src/brokers/types.ts';
import { openDatabase } from '../src/db/client.ts';
import { getHealth } from '../src/db/ledger.ts';
import { migrate } from '../src/db/migrations.ts';
import { WidePortfolioLedger } from '../src/db/wide-ledger.ts';
import { WideEmergencyFlattener, wideFlattenClientOrderId } from '../src/execution/wide-emergency.ts';
import { RiskLedger, evaluateWidePortfolioRisk } from '../src/risk/guard.ts';

const NOW = 1_796_400_000_000;
const PORTFOLIO_ID = 'PORT_B_2000';

function createDbAndLedgers() {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: NOW });
  const riskLedger = new RiskLedger(db, {
    initialEquityUsd: 2000,
    maxDailyLossPct: 0.05,
    maxTotalDrawdownPct: 0.22,
    maxConsecutiveLosses: 6,
    cooldownHours: 2,
    now: () => NOW,
  });
  const wideLedger = new WidePortfolioLedger(db);
  return { db, riskLedger, wideLedger };
}

function makeStubBroker(overrides: Partial<BrokerAdapter> = {}): BrokerAdapter {
  const unimpl = (name: string) => async () => {
    throw new Error(`unexpected call: ${name}`);
  };
  return {
    name: 'stub-wide-broker',
    mode: 'PAPER',
    ping: async () => {},
    getServerTimeMs: async () => NOW,
    syncTime: async () => 0,
    getSymbolFilters: async () => new Map(),
    getAccount: async () => ({
      totalEquityUsd: 2000,
      walletBalanceUsd: 2000,
      availableUsd: 2000,
      unrealizedPnlUsd: 0,
    }),
    getPositions: async () => [],
    getOpenOrders: async () => [],
    getKlines: async () => [],
    getBookTicker: unimpl('getBookTicker'),
    getPremiumIndex: async (symbol) => ({
      symbol,
      markPrice: 100,
      fundingRate8h: 0,
      nextFundingTimeMs: null,
    }),
    ensurePositionModeOneWay: async () => ({ changed: false, mode: 'ONE_WAY' }),
    ensureIsolated: async () => ({ changed: false }),
    ensureLeverage: async (_s, leverage) => ({ changed: false, leverage }),
    createOrder: unimpl('createOrder'),
    queryOrder: async () => null,
    cancelOrder: async () => {},
    cancelAllOpenOrders: async () => {},
    getApiRestrictions: async () => ({ available: false, reason: 'stub' }),
    ...overrides,
  };
}

test('F-01 evaluateWidePortfolioRisk：12%/15%/21.5% 回撤严禁禁开新仓（杜绝空仓死锁），22% 触发终极熔断', () => {
  // 12% 回撤 -> 放行
  const dd12 = evaluateWidePortfolioRisk({
    equityUsd: 1760,
    peakEquityUsd: 2000,
    initialEquityUsd: 2000,
    dayStartEquityUsd: 1800,
    recentBatchAvgSlippagesBps: [8, 10],
  });
  assert.equal(dd12.emergencyKill, false);
  assert.equal(dd12.dailyLossBlocked, false);
  assert.equal(dd12.slippageAlert, false);
  assert.equal(dd12.allowNewEntries, true);
  assert.ok(Math.abs(dd12.mtmDdPct - 0.12) < 1e-9);

  // 15% 回撤 -> 仍然放行（绝不触发红灯禁开新仓）
  const dd15 = evaluateWidePortfolioRisk({
    equityUsd: 1700,
    peakEquityUsd: 2000,
    initialEquityUsd: 2000,
    dayStartEquityUsd: 1750,
    recentBatchAvgSlippagesBps: [12, 11],
  });
  assert.equal(dd15.emergencyKill, false);
  assert.equal(dd15.allowNewEntries, true);
  assert.ok(Math.abs(dd15.mtmDdPct - 0.15) < 1e-9);

  // 21.5% 回撤 -> 仍未达 22% 终极熔断线
  const dd215 = evaluateWidePortfolioRisk({
    equityUsd: 1570,
    peakEquityUsd: 2000,
    initialEquityUsd: 2000,
    dayStartEquityUsd: 1600,
    recentBatchAvgSlippagesBps: [9, 10],
  });
  assert.equal(dd215.emergencyKill, false);
  assert.equal(dd215.allowNewEntries, true);

  // 22% 回撤 -> 触发终极熔断
  const dd22 = evaluateWidePortfolioRisk({
    equityUsd: 1560,
    peakEquityUsd: 2000,
    initialEquityUsd: 2000,
    dayStartEquityUsd: 1600,
    recentBatchAvgSlippagesBps: [9, 10],
  });
  assert.equal(dd22.emergencyKill, true);
  assert.equal(dd22.allowNewEntries, false);
  assert.ok(dd22.reasons.some((r) => r.startsWith('EMERGENCY_KILL_DD:')));
});

test('F-01 evaluateWidePortfolioRisk：当日 5% 亏损与连续 2 批均滑点 > 22bps 阻断新开仓', () => {
  const daily = evaluateWidePortfolioRisk({
    equityUsd: 1900,
    peakEquityUsd: 2000,
    initialEquityUsd: 2000,
    dayStartEquityUsd: 2000,
    recentBatchAvgSlippagesBps: [10, 12],
  });
  assert.equal(daily.dailyLossBlocked, true);
  assert.equal(daily.emergencyKill, false);
  assert.equal(daily.allowNewEntries, false);
  assert.ok(daily.reasons.some((r) => r.startsWith('DAILY_LOSS_LIMIT:')));

  // 仅 1 批超 22bps 不触发
  const oneSlip = evaluateWidePortfolioRisk({
    equityUsd: 2000,
    peakEquityUsd: 2000,
    initialEquityUsd: 2000,
    dayStartEquityUsd: 2000,
    recentBatchAvgSlippagesBps: [30],
  });
  assert.equal(oneSlip.slippageAlert, false);
  assert.equal(oneSlip.allowNewEntries, true);

  // 恰好等于 22bps 不触发（严格 > 22bps）
  const boundarySlip = evaluateWidePortfolioRisk({
    equityUsd: 2000,
    peakEquityUsd: 2000,
    initialEquityUsd: 2000,
    dayStartEquityUsd: 2000,
    recentBatchAvgSlippagesBps: [25, 22],
  });
  assert.equal(boundarySlip.slippageAlert, false);
  assert.equal(boundarySlip.allowNewEntries, true);

  // 连续 2 批 > 22bps 触发
  const twoSlip = evaluateWidePortfolioRisk({
    equityUsd: 2000,
    peakEquityUsd: 2000,
    initialEquityUsd: 2000,
    dayStartEquityUsd: 2000,
    recentBatchAvgSlippagesBps: [10, 23.5, 26.1],
  });
  assert.equal(twoSlip.slippageAlert, true);
  assert.equal(twoSlip.allowNewEntries, false);
  assert.ok(twoSlip.reasons.some((r) => r.startsWith('SLIPPAGE_ALERT:')));
});

test('F-05 assertBaseline：兼容汇总 position_events（OPEN/TRIM/FUNDING/CLOSE）避免宽池漂移误报', () => {
  const { db, riskLedger, wideLedger } = createDbAndLedgers();
  try {
    riskLedger.ensureDay(NOW, 2000);

    // OPEN 10@100 (fee 1), TRIM -5@140 (gross +200, fee 0.7), FUNDING -12.3, CLOSE -5@160 (gross +300, fee 0.8)
    // wideNet = (0 + 200 + 0 + 300) - (1 + 0.7 + 0 + 0.8) + (-12.3) = 500 - 2.5 - 12.3 = +485.2
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'ETHUSDT',
      direction: 'LONG',
      eventType: 'OPEN',
      qtyDelta: 10,
      price: 100,
      feeUsd: 1,
      createdAtMs: NOW,
    });
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'ETHUSDT',
      direction: 'LONG',
      eventType: 'TRIM',
      qtyDelta: -5,
      price: 140,
      feeUsd: 0.7,
      createdAtMs: NOW + 1,
    });
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'ETHUSDT',
      direction: 'LONG',
      eventType: 'FUNDING',
      qtyDelta: 0,
      fundingUsd: -12.3,
      createdAtMs: NOW + 2,
    });
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'ETHUSDT',
      direction: 'LONG',
      eventType: 'CLOSE',
      qtyDelta: -5,
      price: 160,
      feeUsd: 0.8,
      createdAtMs: NOW + 3,
    });

    // 若没有汇总 position_events，expected=2000 vs wallet=2485.2 偏差 485.2 > 400 容差会误报停机！
    const okCheck = riskLedger.assertBaseline(
      { walletBalanceUsd: 2485.2, totalEquityUsd: 2485.2, unrealizedPnlUsd: 0 },
      'LIVE',
    );
    assert.equal(okCheck.ok, true, okCheck.message);
    assert.ok(Math.abs(okCheck.realizedPnlUsd - 485.2) < 1e-6);
    assert.ok(Math.abs(okCheck.realizedFeeUsd - 2.5) < 1e-6);
    assert.ok(Math.abs(okCheck.expectedUsd - 2485.2) < 1e-6);

    // 真实钱包若大幅偏离（例如少 1000U），仍应精准拦住
    const badCheck = riskLedger.assertBaseline(
      { walletBalanceUsd: 1485.2, totalEquityUsd: 1485.2, unrealizedPnlUsd: 0 },
      'LIVE',
    );
    assert.equal(badCheck.ok, false);
  } finally {
    db.close();
  }
});

test('F-05 assertBaseline：无 position_events 表的旧版内存库零破坏', () => {
  const db = openDatabase({ filePath: ':memory:' });
  try {
    db.exec(`
      CREATE TABLE risk_daily_state (
        trade_date_utc TEXT PRIMARY KEY,
        start_equity_usd REAL NOT NULL,
        peak_equity_usd REAL NOT NULL,
        realized_pnl_usd REAL NOT NULL DEFAULT 0,
        consecutive_losses INTEGER NOT NULL DEFAULT 0,
        cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
        daily_tripped INTEGER NOT NULL DEFAULT 0,
        global_killed INTEGER NOT NULL DEFAULT 0,
        trip_reason TEXT,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE trade_intents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        mode TEXT NOT NULL,
        realized_pnl_usd REAL,
        realized_fee_usd REAL
      );
    `);
    const ledger = new RiskLedger(db, {
      initialEquityUsd: 200,
      maxDailyLossPct: 0.05,
      maxTotalDrawdownPct: 0.2,
      maxConsecutiveLosses: 3,
      cooldownHours: 4,
      now: () => NOW,
    });
    ledger.ensureDay(NOW, 200);
    const check = ledger.assertBaseline(
      { walletBalanceUsd: 200, totalEquityUsd: 200, unrealizedPnlUsd: 0 },
      'PAPER',
    );
    assert.equal(check.ok, true);
    assert.equal(check.expectedUsd, 200);
  } finally {
    db.close();
  }
});

test('F-07 WideEmergencyFlattener：先市价 reduceOnly 平仓确认归零后再撤保护单，且同步递增 risk_generation', async () => {
  const { db, riskLedger, wideLedger } = createDbAndLedgers();
  try {
    riskLedger.ensureDay(NOW, 2000);
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'BTCUSDT',
      direction: 'LONG',
      eventType: 'OPEN',
      qtyDelta: 0.02,
      price: 50000,
      createdAtMs: NOW,
    });
    wideLedger.markStopActive(PORTFOLIO_ID, 'BTCUSDT', 'LONG', 'algo-1', 'tw_ws_BTCUSDT_1', 37500, NOW);

    const callLog: string[] = [];
    let liveAmt = 0.02;
    const broker = makeStubBroker({
      getPositions: async (symbol?: string): Promise<PositionSnapshot[]> => {
        callLog.push(`getPositions:${symbol ?? '*'}:${liveAmt}`);
        if (Math.abs(liveAmt) <= 1e-12) return [];
        return [
          {
            symbol: 'BTCUSDT',
            positionAmt: liveAmt,
            entryPrice: 50000,
            markPrice: 48000,
            unrealizedPnl: -40,
            leverage: 1,
            marginType: 'isolated',
            positionSide: 'BOTH',
            updateTimeMs: NOW,
          },
        ];
      },
      createOrder: async (req): Promise<OrderSnapshot> => {
        const reduceOnly = 'reduceOnly' in req ? req.reduceOnly : undefined;
        const qty = 'quantity' in req && typeof req.quantity === 'number' ? req.quantity : 0;
        callLog.push(`createOrder:${req.symbol}:${req.side}:${req.type}:reduceOnly=${String(reduceOnly)}:${req.clientOrderId}`);
        assert.equal(req.type, 'MARKET');
        assert.equal(reduceOnly, true);
        assert.equal(req.side, 'SELL');
        assert.ok(req.clientOrderId.length <= 36);
        assert.equal(req.clientOrderId, wideFlattenClientOrderId(1, 'BTCUSDT', 1));
        liveAmt = 0;
        return {
          symbol: req.symbol,
          clientOrderId: req.clientOrderId,
          exchangeOrderId: 'ex-flat-1',
          side: req.side,
          type: req.type,
          status: 'FILLED',
          origQty: qty,
          executedQty: qty,
          avgPrice: 48000,
          price: 0,
          stopPrice: 0,
          reduceOnly: true,
          workingType: null,
          updateTimeMs: NOW + 100,
        };
      },
      cancelAllOpenOrders: async (symbol: string) => {
        callLog.push(`cancelAllOpenOrders:${symbol}:amt=${liveAmt}`);
        assert.equal(liveAmt, 0, '撤保护单前交易所仓位必须已确认为 0');
      },
    });

    const flattener = new WideEmergencyFlattener({
      db,
      broker,
      wideLedger,
      riskLedger,
      portfolioId: PORTFOLIO_ID,
      clock: () => NOW + 100,
    });

    const kill = await flattener.triggerEmergencyKill('MTM_DD_22PCT', NOW);
    assert.equal(kill.riskGeneration, 1);
    assert.equal(kill.enqueuedCount, 1);
    assert.equal(wideLedger.getRiskGeneration(), 1);
    assert.equal(riskLedger.snapshot({ equityUsd: 1560, unrealizedPnlUsd: 0, openPositions: 1 }, NOW).globalKilled, true);
    assert.equal(getHealth(db).manual_pause, 1);

    const outcome = await flattener.processPendingFlattenJobs(NOW + 100);
    assert.deepEqual(outcome, { processed: 1, done: 1, retrying: 0 });
    assert.equal(wideLedger.listPendingFlattenJobs().length, 0);

    // 校验严格顺序：createOrder → getPositions(0) → cancelAllOpenOrders
    const createIdx = callLog.findIndex((entry) => entry.startsWith('createOrder:'));
    const confirmZeroIdx = callLog.findIndex((entry, idx) => idx > createIdx && entry === 'getPositions:BTCUSDT:0');
    const cancelIdx = callLog.findIndex((entry) => entry.startsWith('cancelAllOpenOrders:'));
    assert.ok(createIdx >= 0 && confirmZeroIdx > createIdx && cancelIdx > confirmZeroIdx, JSON.stringify(callLog));

    const pos = wideLedger.getPosition(PORTFOLIO_ID, 'BTCUSDT', 'LONG')!;
    assert.equal(pos.status, 'CLOSED');
    assert.equal(pos.qty, 0);
    assert.equal(pos.active_stop_client_id, null);
    const events = wideLedger.listPositionEvents(PORTFOLIO_ID);
    assert.ok(events.some((e) => e.event_type === 'EMERGENCY_FLATTEN'));
  } finally {
    db.close();
  }
});

test('F-07 WideEmergencyFlattener：平仓失败或未归零时严禁撤止损单，并在下轮重试成功收口', async () => {
  const { db, riskLedger, wideLedger } = createDbAndLedgers();
  try {
    riskLedger.ensureDay(NOW, 2000);
    wideLedger.applyFillEvent({
      portfolioId: PORTFOLIO_ID,
      symbol: 'ETHUSDT',
      direction: 'SHORT',
      eventType: 'OPEN',
      qtyDelta: 1,
      price: 3000,
      createdAtMs: NOW,
    });
    wideLedger.markStopActive(PORTFOLIO_ID, 'ETHUSDT', 'SHORT', 'algo-eth', 'tw_ws_ETHUSDT_1', 3750, NOW);

    let liveAmt = -1;
    let attempt = 0;
    let cancelCalls = 0;
    const broker = makeStubBroker({
      getPositions: async () =>
        Math.abs(liveAmt) <= 1e-12
          ? []
          : [
              {
                symbol: 'ETHUSDT',
                positionAmt: liveAmt,
                entryPrice: 3000,
                markPrice: 3200,
                unrealizedPnl: -200,
                leverage: 1,
                marginType: 'isolated',
                positionSide: 'BOTH',
                updateTimeMs: NOW,
              },
            ],
      createOrder: async (req) => {
        const qty = 'quantity' in req && typeof req.quantity === 'number' ? req.quantity : 0;
        attempt += 1;
        if (attempt === 1) {
          throw new Error('exchange 503 timeout');
        }
        if (attempt === 2) {
          // 模拟部分成交，仍留 -0.4 仓位
          liveAmt = -0.4;
          return {
            symbol: req.symbol,
            clientOrderId: req.clientOrderId,
            exchangeOrderId: 'ex-part-2',
            side: req.side,
            type: req.type,
            status: 'PARTIALLY_FILLED',
            origQty: qty,
            executedQty: 0.6,
            avgPrice: 3200,
            price: 0,
            stopPrice: 0,
            reduceOnly: true,
            workingType: null,
            updateTimeMs: NOW + 200,
          };
        }
        // 第 3 次彻底归零
        liveAmt = 0;
        return {
          symbol: req.symbol,
          clientOrderId: req.clientOrderId,
          exchangeOrderId: 'ex-final-3',
          side: req.side,
          type: req.type,
          status: 'FILLED',
          origQty: qty,
          executedQty: qty,
          avgPrice: 3210,
          price: 0,
          stopPrice: 0,
          reduceOnly: true,
          workingType: null,
          updateTimeMs: NOW + 300,
        };
      },
      cancelAllOpenOrders: async () => {
        cancelCalls += 1;
      },
    });

    const flattener = new WideEmergencyFlattener({
      db,
      broker,
      wideLedger,
      riskLedger,
      portfolioId: PORTFOLIO_ID,
      clock: () => NOW,
    });

    await flattener.triggerEmergencyKill('MTM_DD_22PCT', NOW);

    // 第 1 轮：下单抛错 → 绝不撤保护单，任务 RETRYING
    const round1 = await flattener.processPendingFlattenJobs(NOW + 100);
    assert.deepEqual(round1, { processed: 1, done: 0, retrying: 1 });
    assert.equal(cancelCalls, 0, '下单抛错时严禁撤保护单');

    // 第 2 轮：部分成交未归零 → 绝不撤保护单，任务继续 RETRYING
    const round2 = await flattener.processPendingFlattenJobs(NOW + 200);
    assert.deepEqual(round2, { processed: 1, done: 0, retrying: 1 });
    assert.equal(cancelCalls, 0, '仍有残余仓位时严禁撤保护单');

    // 第 3 轮：彻底归零 → 撤保护单并 DONE
    const round3 = await flattener.processPendingFlattenJobs(NOW + 300);
    assert.deepEqual(round3, { processed: 1, done: 1, retrying: 0 });
    assert.equal(cancelCalls, 1, '确认归零后必须撤销残留保护单');
    assert.equal(wideLedger.getPosition(PORTFOLIO_ID, 'ETHUSDT', 'SHORT')?.status, 'CLOSED');
  } finally {
    db.close();
  }
});
