/**
 * Stage 1.5：平仓结算的真实手续费与资金费率回填（修正 Stage 1「偏差 5」）。
 *
 * 验证：
 *   - /fapi/v1/userTrades 的逐笔 commission → realized_fee_usd、broker_orders.fee_usd
 *   - 平仓腿 realizedPnl 之和 → 毛利
 *   - /fapi/v1/income(FUNDING_FEE) → realized_funding_usd（付出为正）
 *   - 回填在 PAPER（Testnet）模式也生效，不只在 LIVE
 *   - 查询失败 / 非 USDT 手续费 → 退回 TAKER_FEE_BPS 估算，结算照常落库
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { BrokerAdapter, IncomeRecord, UserTrade } from '../src/brokers/types.ts';
import { openDatabase } from '../src/db/client.ts';
import { getBrokerOrder, getIntent, insertBrokerOrder, insertDecision, insertIntent } from '../src/db/ledger.ts';
import { migrate } from '../src/db/migrations.ts';
import { ExecutionEngine } from '../src/execution/engine.ts';

const ENTRY_CID = 'tw_ETHUSDT_1764403200_L';
const EXIT_CID = `${ENTRY_CID}_EM`;

interface FakeBrokerOptions {
  trades?: UserTrade[];
  income?: IncomeRecord[];
  throwOnTrades?: boolean;
  throwOnIncome?: boolean;
  withFeeApi?: boolean;
}

function trade(overrides: Partial<UserTrade> = {}): UserTrade {
  return {
    symbol: 'ETHUSDT',
    tradeId: '1',
    orderId: '1',
    clientOrderId: ENTRY_CID,
    side: 'BUY',
    price: 100,
    qty: 1,
    quoteQty: 100,
    commission: 0.02,
    commissionAsset: 'USDT',
    realizedPnl: 0,
    timeMs: 1_764_403_200_000,
    isMaker: false,
    ...overrides,
  };
}

function fakeBroker(options: FakeBrokerOptions = {}): BrokerAdapter {
  const broker: Record<string, unknown> = {
    name: 'fake',
    mode: 'PAPER',
    async cancelOrder() {},
    async getPremiumIndex() {
      return { symbol: 'ETHUSDT', markPrice: 101, fundingRate8h: 0, nextFundingTimeMs: null };
    },
  };
  if (options.withFeeApi ?? true) {
    broker.getUserTrades = async (_symbol: string) => {
      if (options.throwOnTrades) throw new Error('userTrades unavailable');
      return options.trades ?? [];
    };
    broker.getIncome = async () => {
      if (options.throwOnIncome) throw new Error('income unavailable');
      return options.income ?? [];
    };
  }
  return broker as unknown as BrokerAdapter;
}

function setup(options: { mode?: 'PAPER' | 'LIVE' } = {}) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-fee-'));
  const db = openDatabase({ filePath: path.join(workDir, 'fee.sqlite') });
  migrate(db);
  const decisionId = insertDecision(db, {
    symbol: 'ETHUSDT',
    timeframe: '1h',
    closedBarTimeMs: 1_764_403_200_000,
    modelId: 'mock',
    promptVersion: 'tw-ai-prompt-v1.0.1',
    latencyMs: 1,
    planDirection: 'LONG',
    planEntryMid: 100,
    planStopLoss: 90,
    planTp1: 120,
    inputSnapshotJson: '{}',
    aiAction: 'LONG',
    aiConfidence: 0.8,
    finalGateStatus: 'EXECUTED',
    createdAtMs: 1_764_403_200_000,
  }).id;
  const nowMs = 1_764_403_200_000;
  const intentId = insertIntent(db, {
    decisionId,
    mode: options.mode ?? 'PAPER',
    clientOrderId: ENTRY_CID,
    symbol: 'ETHUSDT',
    side: 'BUY',
    plannedEntry: 100,
    plannedQty: 1,
    plannedStop: 90,
    plannedTp1: 120,
    riskUsd: 5,
    state: 'EXIT_PROTECTED',
    nowMs,
  })!;
  insertBrokerOrder(db, {
    intentId,
    role: 'ENTRY',
    clientOrderId: ENTRY_CID,
    exchangeOrderId: '1',
    orderType: 'MARKET',
    side: 'BUY',
    reduceOnly: false,
    qty: 1,
    status: 'FILLED',
    nowMs,
  });
  insertBrokerOrder(db, {
    intentId,
    role: 'EMERGENCY_CLOSE',
    clientOrderId: EXIT_CID,
    exchangeOrderId: '2',
    orderType: 'MARKET',
    side: 'SELL',
    reduceOnly: true,
    qty: 1,
    status: 'NEW',
    nowMs,
  });
  // 意图的入场价与成交量由成交采纳阶段写入
  db.run('UPDATE trade_intents SET avg_entry_price = 100, net_filled_qty = 1 WHERE id = ?', [intentId]);
  return { db, intentId, nowMs };
}

test('真实回填：userTrades 手续费 + 平仓腿 realizedPnl + FUNDING_FEE 全部写入账本', async () => {
  const { db, intentId, nowMs } = setup();
  const broker = fakeBroker({
    trades: [
      trade(),
      trade({ tradeId: '2', orderId: '2', clientOrderId: EXIT_CID, side: 'SELL', commission: 0.02, realizedPnl: 5, isMaker: false }),
    ],
    income: [
      { symbol: 'ETHUSDT', incomeType: 'FUNDING_FEE', income: -0.01, asset: 'USDT', timeMs: nowMs - 1_000, tranId: 't1' },
    ],
  });
  const engine = new ExecutionEngine({ db, broker, mode: 'PAPER' });
  const event = await engine.closeIntent({
    intentId,
    exitPrice: 105,
    qty: 1,
    reason: 'EMERGENCY_CLOSE',
    nowMs,
    exitClientOrderId: EXIT_CID,
  });

  assert.ok(event);
  assert.equal(event!.grossPnlUsd, 5, '毛利取交易所平仓腿 realizedPnl 之和');
  assert.equal(event!.feeUsd, 0.04, '双边手续费 = 0.02 + 0.02');
  assert.equal(event!.fundingUsd, 0.01, '资金费付出 0.01 记为正成本');
  assert.equal(event!.pnlUsd, 4.95);
  assert.equal(event!.feeSource, 'EXCHANGE');
  assert.equal(event!.fundingSource, 'EXCHANGE');
  assert.equal(event!.netPnlBps, 495, '净盈亏 4.95 / 名义 100 → 495 bps');

  const intent = getIntent(db, intentId)!;
  assert.equal(intent.state, 'CLOSED');
  assert.equal(intent.realized_pnl_usd, 4.95);
  assert.equal(intent.realized_fee_usd, 0.04);
  assert.equal(intent.realized_funding_usd, 0.01);

  assert.equal(getBrokerOrder(db, ENTRY_CID)!.fee_usd, 0.02);
  assert.equal(getBrokerOrder(db, EXIT_CID)!.fee_usd, 0.02);
  db.close();
});

test('资金费收入（income 为正）记成负成本', async () => {
  const { db, intentId, nowMs } = setup({ mode: 'LIVE' });
  const broker = fakeBroker({
    trades: [
      trade({ commission: 0 }),
      trade({ tradeId: '2', orderId: '2', clientOrderId: EXIT_CID, side: 'SELL', commission: 0, realizedPnl: 1 }),
    ],
    income: [{ symbol: 'ETHUSDT', incomeType: 'FUNDING_FEE', income: 0.02, asset: 'USDT', timeMs: nowMs, tranId: 't2' }],
  });
  const engine = new ExecutionEngine({ db, broker, mode: 'LIVE' });
  const event = await engine.closeIntent({ intentId, exitPrice: 101, qty: 1, reason: 'TP1', nowMs, exitClientOrderId: EXIT_CID });
  assert.equal(event!.fundingUsd, -0.02);
  assert.equal(event!.pnlUsd, 1.02);
  db.close();
});

test('broker 无回填能力 → 退回 TAKER_FEE_BPS 估算（5 bps × 名义）', async () => {
  const { db, intentId, nowMs } = setup();
  const engine = new ExecutionEngine({ db, broker: fakeBroker({ withFeeApi: false }), mode: 'PAPER' });
  const event = await engine.closeIntent({ intentId, exitPrice: 101, qty: 1, reason: 'TP1', nowMs });
  assert.equal(event!.grossPnlUsd, 1);
  assert.equal(event!.feeUsd, 0.1005, '(100 + 101) × 1 × 5/10000');
  assert.equal(event!.fundingUsd, 0);
  assert.equal(event!.feeSource, 'ESTIMATED');
  assert.equal(event!.fundingSource, 'UNKNOWN');
  db.close();
});

test('查询失败不阻塞结算：手续费估算、资金费按 0 计', async () => {
  const { db, intentId, nowMs } = setup();
  const engine = new ExecutionEngine({
    db,
    broker: fakeBroker({ throwOnTrades: true, throwOnIncome: true }),
    mode: 'PAPER',
  });
  const event = await engine.closeIntent({ intentId, exitPrice: 101, qty: 1, reason: 'TP1', nowMs });
  assert.ok(event, '查询失败仍必须完成结算');
  assert.equal(event!.feeSource, 'ESTIMATED');
  assert.equal(event!.fundingSource, 'UNKNOWN');
  assert.equal(getIntent(db, intentId)!.state, 'CLOSED');
  db.close();
});

test('BNB 抵扣的手续费按 BNBUSDT 标记价折算为 USDT', async () => {
  const { db, intentId, nowMs } = setup();
  const broker = fakeBroker({
    trades: [
      trade({ commission: 0.001, commissionAsset: 'BNB' }),
      trade({ tradeId: '2', orderId: '2', clientOrderId: EXIT_CID, side: 'SELL', commission: 0.001, commissionAsset: 'BNB', realizedPnl: 5 }),
    ],
  });
  const engine = new ExecutionEngine({ db, broker, mode: 'PAPER' });
  const event = await engine.closeIntent({ intentId, exitPrice: 105, qty: 1, reason: 'TP1', nowMs, exitClientOrderId: EXIT_CID });
  // fake broker 的 BNBUSDT 标记价 = 101 → (0.001 + 0.001) × 101
  assert.equal(event!.feeSource, 'EXCHANGE');
  assert.equal(event!.feeUsd, 0.202);
  assert.equal(event!.pnlUsd, 4.798);
  db.close();
});

test('手续费资产无 USDT 报价 → 退回 TAKER_FEE_BPS 估算', async () => {
  const { db, intentId, nowMs } = setup();
  const broker = fakeBroker({
    trades: [
      trade({ commission: 0.001, commissionAsset: 'XYZ' }),
      trade({ tradeId: '2', orderId: '2', clientOrderId: EXIT_CID, side: 'SELL', commission: 0.001, commissionAsset: 'XYZ', realizedPnl: 5 }),
    ],
  });
  (broker as unknown as { getPremiumIndex: () => Promise<unknown> }).getPremiumIndex = async () => {
    throw new Error('no XYZUSDT market');
  };
  const engine = new ExecutionEngine({ db, broker, mode: 'PAPER' });
  const event = await engine.closeIntent({ intentId, exitPrice: 105, qty: 1, reason: 'TP1', nowMs, exitClientOrderId: EXIT_CID });
  assert.equal(event!.feeSource, 'ESTIMATED');
  assert.equal(event!.feeUsd, 0.1025);
  db.close();
});
test('结算回写交易所真实成交均价与成交量（滑点分析依赖）', async () => {
  const { db, intentId, nowMs } = setup();
  const broker = fakeBroker({
    trades: [
      trade({ price: 99.5, qty: 1, commission: 0.02 }),
      trade({ tradeId: '2', orderId: '2', clientOrderId: EXIT_CID, side: 'SELL', price: 105, qty: 1, commission: 0.02, realizedPnl: 5.5 }),
    ],
  });
  const engine = new ExecutionEngine({ db, broker, mode: 'PAPER' });
  const event = await engine.closeIntent({ intentId, exitPrice: 105, qty: 1, reason: 'TP1', nowMs, exitClientOrderId: EXIT_CID });

  assert.equal(event!.entryPrice, 99.5, '入场价取交易所逐笔加权均价，而不是计划价 100');
  assert.equal(getIntent(db, intentId)!.avg_entry_price, 99.5);
  const entry = getBrokerOrder(db, ENTRY_CID)!;
  assert.equal(entry.avg_fill_price, 99.5);
  assert.equal(entry.filled_qty, 1);
  const exit = getBrokerOrder(db, EXIT_CID)!;
  assert.equal(exit.avg_fill_price, 105);
  assert.equal(exit.filled_qty, 1);
  db.close();
});

test('撤单时间戳取「交易所确认撤单」时刻，而不是平仓发起时刻', async () => {
  const { db, intentId } = setup();
  const engine = new ExecutionEngine({ db, broker: fakeBroker({ withFeeApi: false }), mode: 'PAPER', clock: () => 7_777_777 });
  await engine.closeIntent({ intentId, exitPrice: 101, qty: 1, reason: 'TP1', nowMs: 500 });
  const exit = getBrokerOrder(db, EXIT_CID)!;
  assert.equal(exit.status, 'CANCELED');
  assert.equal(exit.updated_at_ms, 7_777_777, '必须晚于 closeIntent 的 nowMs=500');
  db.close();
});

test('60s 窗口内其它订单的盈亏与手续费不得混入本意图', async () => {
  const { db, intentId, nowMs } = setup();
  const broker = fakeBroker({
    trades: [
      trade({ price: 100, qty: 1, commission: 0.02 }),
      trade({ tradeId: '2', orderId: '2', clientOrderId: EXIT_CID, side: 'SELL', price: 105, qty: 1, commission: 0.02, realizedPnl: 5 }),
      // 同一 symbol、同一窗口，但属于别的订单
      trade({ tradeId: '9', orderId: '999', clientOrderId: 'other', side: 'BUY', price: 50, qty: 2, commission: 5, realizedPnl: 100 }),
    ],
  });
  const engine = new ExecutionEngine({ db, broker, mode: 'PAPER' });
  const event = await engine.closeIntent({ intentId, exitPrice: 105, qty: 1, reason: 'TP1', nowMs, exitClientOrderId: EXIT_CID });
  assert.equal(event!.feeUsd, 0.04, '只统计 orderId 属于本意图的成交');
  assert.equal(event!.grossPnlUsd, 5);
  db.close();
});

test('closeIntent 不得用单腿回报缩小账本成交量', async () => {
  const { db, intentId, nowMs } = setup();
  const engine = new ExecutionEngine({ db, broker: fakeBroker({ withFeeApi: false }), mode: 'PAPER' });
  const event = await engine.closeIntent({ intentId, exitPrice: 101, qty: 0.5, reason: 'TP1', nowMs });
  assert.equal(event!.qty, 0.5, '事件按实际平仓量');
  assert.equal(getIntent(db, intentId)!.net_filled_qty, 1, '账本成交量保持交易所入场成交总量');
  db.close();
});
