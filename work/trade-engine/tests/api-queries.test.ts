import assert from 'node:assert/strict';
import test from 'node:test';

import * as ledger from '../src/db/ledger.ts';
import { insertReconcileReport, recordPreflightReport } from '../src/db/audit.ts';
import {
  getDecisionDetail,
  latestPreflightView,
  ledgerSummary,
  listDecisions,
  reconcileReportViews,
} from '../src/api/queries.ts';
import { createEngineFixture } from './support/engine-fixture.ts';

const NOW = 1_764_403_200_000;

test('queries: 决策列表不读大字段，详情按主键聚合意图/订单', async () => {
  const fixture = await createEngineFixture();
  try {
    const listed = listDecisions(fixture.db, { limit: 5 });
    assert.equal(listed.length, 1);
    assert.equal((listed[0] as unknown as { inputSnapshot?: unknown }).inputSnapshot, undefined);

    const intentId = ledger.insertIntent(fixture.db, {
      decisionId: fixture.decisionId,
      mode: 'PAPER',
      clientOrderId: 'tw_ETHUSDT_1764403200_L',
      symbol: 'ETHUSDT',
      side: 'BUY',
      plannedEntry: 3000,
      plannedQty: 0.1,
      plannedStop: 2900,
      plannedTp1: 3100,
      riskUsd: 3,
      state: 'PENDING_SUBMIT',
      nowMs: NOW,
    });
    assert.ok(intentId);
    ledger.updateIntent(
      fixture.db,
      intentId!,
      {
        state: 'CLOSED',
        netFilledQty: 0.1,
        avgEntryPrice: 3000,
        realizedPnlUsd: 5,
        realizedFeeUsd: 0.3,
        realizedFundingUsd: 0.1,
      },
      NOW + 1,
    );

    const detail = getDecisionDetail(fixture.db, fixture.decisionId);
    assert.ok(detail);
    assert.equal(detail!.intents.length, 1);
    assert.equal(detail!.intents[0]!.state, 'CLOSED');
    assert.ok(Array.isArray(detail!.events));
  } finally {
    await fixture.close();
  }
});

test('queries: 账本绩效汇总净收益/手续费/资金费/胜率', async () => {
  const fixture = await createEngineFixture();
  try {
    const intentId = ledger.insertIntent(fixture.db, {
      decisionId: fixture.decisionId,
      mode: 'PAPER',
      clientOrderId: 'tw_ETHUSDT_1764403200_L',
      symbol: 'ETHUSDT',
      side: 'BUY',
      plannedEntry: 3000,
      plannedQty: 0.1,
      plannedStop: 2900,
      plannedTp1: 3100,
      riskUsd: 3,
      state: 'PENDING_SUBMIT',
      nowMs: NOW,
    });
    ledger.updateIntent(
      fixture.db,
      intentId!,
      {
        state: 'CLOSED',
        netFilledQty: 0.1,
        avgEntryPrice: 3000,
        realizedPnlUsd: 5,
        realizedFeeUsd: 0.3,
        realizedFundingUsd: 0.1,
      },
      NOW + 1,
    );
    const summary = ledgerSummary(fixture.db);
    assert.equal(summary.closedTrades, 1);
    assert.equal(summary.wins, 1);
    assert.equal(summary.losses, 0);
    assert.equal(summary.winRate, 1);
    assert.equal(summary.netPnlUsd, 5);
    assert.equal(summary.feesUsd, 0.3);
    assert.equal(summary.fundingUsd, 0.1);
    assert.equal(summary.equityCurve.length, 1);
  } finally {
    await fixture.close();
  }
});

test('queries: Preflight 与对账报告可读', async () => {
  const fixture = await createEngineFixture();
  try {
    recordPreflightReport(fixture.db, {
      mode: 'PAPER',
      passCount: 2,
      warnCount: 1,
      failCount: 0,
      results: [{ name: 'config', level: 'PASS', detail: 'ok' }],
      source: 'test',
      createdAtMs: NOW,
    });
    const preflight = latestPreflightView(fixture.db);
    assert.equal(preflight?.passCount, 2);
    assert.equal(preflight?.warnCount, 1);

    insertReconcileReport(
      fixture.db,
      {
        startedAtMs: NOW,
        finishedAtMs: NOW + 1,
        durationMs: 1,
        clean: true,
        blocking: 0,
        issues: [],
        openIntents: 0,
        exchangePositions: 0,
        exchangeOrders: 0,
        adoptedEntries: 0,
        reattachedStops: 0,
        cancelledOrphans: 0,
        flattened: 0,
        nakedRecoveries: [],
      },
      'periodic',
    );
    const reports = reconcileReportViews(fixture.db, 5);
    assert.equal(reports.length, 1);
    assert.equal(reports[0]!.clean, true);
  } finally {
    await fixture.close();
  }
});