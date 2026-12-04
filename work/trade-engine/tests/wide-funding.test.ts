import assert from 'node:assert/strict';
import test from 'node:test';

import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import { WidePortfolioLedger } from '../src/db/wide-ledger.ts';
import { WideFundingSynchronizer } from '../src/execution/wide-funding.ts';
import type { BrokerAdapter, IncomeRecord } from '../src/brokers/types.ts';

const NOW = 1_760_400_000_000;
const PORTFOLIO = 'wide-portb-2000-v1';

function fresh() {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: NOW });
  const ledger = new WidePortfolioLedger(db);
  return { db, ledger };
}

function brokerWithIncome(rows: IncomeRecord[]): BrokerAdapter {
  return {
    name: 'funding-fake',
    mode: 'PAPER',
    getIncome: async () => rows,
  } as unknown as BrokerAdapter;
}

test('资金费回填：按 tranId 去重、跳过开仓前记录、带符号落账', async () => {
  const { db, ledger } = fresh();
  ledger.applyFillEvent({
    portfolioId: PORTFOLIO,
    symbol: 'BTCUSDT',
    direction: 'LONG',
    eventType: 'OPEN',
    qtyDelta: 0.01,
    price: 90_000,
    createdAtMs: NOW - 10 * 3_600_000,
  });

  const rows: IncomeRecord[] = [
    { symbol: 'BTCUSDT', incomeType: 'FUNDING_FEE', income: -1, asset: 'USDT', timeMs: NOW - 11 * 3_600_000, tranId: 'before_open' },
    { symbol: 'BTCUSDT', incomeType: 'FUNDING_FEE', income: -0.12, asset: 'USDT', timeMs: NOW - 6 * 3_600_000, tranId: 't1' },
    { symbol: 'BTCUSDT', incomeType: 'FUNDING_FEE', income: 0.05, asset: 'USDT', timeMs: NOW - 2 * 3_600_000, tranId: 't2' },
    { symbol: 'BTCUSDT', incomeType: 'COMMISSION', income: -9, asset: 'USDT', timeMs: NOW - 3 * 3_600_000, tranId: 'not_funding' },
  ];
  const synchronizer = new WideFundingSynchronizer({
    broker: brokerWithIncome(rows),
    ledger,
    portfolioId: PORTFOLIO,
    clock: () => NOW,
  });

  const first = await synchronizer.sync(NOW);
  assert.equal(first.applied, 2);
  assert.equal(first.skipped, 1, '开仓前记录必须跳过');
  const components = ledger.getTotalRealizedComponents();
  assert.ok(Math.abs(components.realizedFundingUsd - -0.07) < 1e-9, `funding=${components.realizedFundingUsd}`);
  assert.ok(Math.abs(components.netUsd - -0.07) < 1e-9);

  const second = await synchronizer.sync(NOW);
  assert.equal(second.applied, 0);
  assert.equal(second.skipped, 3, '相同 tranId 与开仓前记录均去重');
  assert.ok(Math.abs(ledger.getTotalRealizedComponents().realizedFundingUsd - -0.07) < 1e-9);
  db.close();
});

test('资金费回填：已平仓仓位不再回填', async () => {
  const { db, ledger } = fresh();
  ledger.applyFillEvent({
    portfolioId: PORTFOLIO,
    symbol: 'ETHUSDT',
    direction: 'LONG',
    eventType: 'OPEN',
    qtyDelta: 1,
    price: 3000,
    createdAtMs: NOW - 20 * 3_600_000,
  });
  ledger.applyFillEvent({
    portfolioId: PORTFOLIO,
    symbol: 'ETHUSDT',
    direction: 'LONG',
    eventType: 'CLOSE',
    qtyDelta: -1,
    price: 3010,
    createdAtMs: NOW - 5 * 3_600_000,
  });
  const synchronizer = new WideFundingSynchronizer({
    broker: brokerWithIncome([
      { symbol: 'ETHUSDT', incomeType: 'FUNDING_FEE', income: -0.2, asset: 'USDT', timeMs: NOW - 4 * 3_600_000, tranId: 't3' },
    ]),
    ledger,
    portfolioId: PORTFOLIO,
    clock: () => NOW,
  });
  const result = await synchronizer.sync(NOW);
  assert.equal(result.applied, 0);
  assert.equal(result.symbols, 0);
  assert.equal(ledger.getTotalRealizedComponents().realizedFundingUsd, 0);
  db.close();
});