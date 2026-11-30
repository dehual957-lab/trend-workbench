import assert from 'node:assert/strict';
import test from 'node:test';

import { openDatabase, type Db } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import {
  buildOfflineReviewReport,
  buildOfflineRuleProposalPrompt,
  formatOfflineReviewMarkdown,
} from '../src/training/offline-reviewer.ts';

const BASE_MS = Date.parse('2026-01-01T00:00:00Z');

interface DecisionFixture {
  hash: string;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  fundingRate8h: number;
  latencyMs: number;
  finalGateStatus: string;
  aiAction?: string;
  labelSource?: string | null;
  netPnlBps?: number | null;
  settledAtMs?: number | null;
  createdAtMs: number;
}

function decision(db: Db, fixture: DecisionFixture): number {
  const result = db.run(
    `INSERT INTO ai_decisions
      (decision_hash, symbol, timeframe, closed_bar_time_ms, model_id, prompt_version, latency_ms,
       plan_direction, plan_entry_mid, plan_stop_loss, plan_tp1, plan_tp2, input_snapshot_json,
       raw_response_text, ai_action, ai_confidence, ai_size_multiplier, ai_tp_mode, ai_risk_flags_json,
       ai_reasoning, final_gate_status, label_source, net_pnl_bps,
       max_favorable_excursion_bps, max_adverse_excursion_bps, settled_at_ms, created_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      fixture.hash,
      fixture.symbol,
      '1h',
      fixture.createdAtMs - 3_600_000,
      'deepseek-chat',
      'tw-ai-prompt-v1.2.1',
      fixture.latencyMs,
      fixture.direction,
      100,
      95,
      110,
      null,
      JSON.stringify({ marketMicrostructure: { fundingRate8h: fixture.fundingRate8h } }),
      '{}',
      fixture.aiAction ?? fixture.direction,
      0.7,
      1,
      'TP1_FULL',
      '[]',
      '复盘测试样本',
      fixture.finalGateStatus,
      fixture.labelSource ?? null,
      fixture.netPnlBps ?? null,
      0,
      0,
      fixture.settledAtMs ?? null,
      fixture.createdAtMs,
    ],
  );
  return result.lastInsertRowid;
}

interface IntentFixture {
  decisionId: number;
  symbol: string;
  side: 'BUY' | 'SELL';
  pnlUsd: number;
  feeUsd: number;
  fundingUsd: number;
  exitReason: string;
  createdAtMs: number;
}

function intent(db: Db, fixture: IntentFixture): void {
  db.run(
    `INSERT INTO trade_intents
      (decision_id, mode, client_order_id, symbol, side, planned_entry, planned_qty, net_filled_qty,
       avg_entry_price, planned_stop, planned_tp1, planned_tp2, risk_usd, state,
       realized_pnl_usd, realized_fee_usd, realized_funding_usd, exit_reason, created_at_ms, updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      fixture.decisionId,
      'PAPER',
      `cid-${fixture.decisionId}`,
      fixture.symbol,
      fixture.side,
      100,
      1,
      1,
      100,
      95,
      110,
      null,
      5,
      'CLOSED',
      fixture.pnlUsd,
      fixture.feeUsd,
      fixture.fundingUsd,
      fixture.exitReason,
      fixture.createdAtMs,
      fixture.createdAtMs + 1,
    ],
  );
}

function audit(
  db: Db,
  decisionId: number,
  options: { failureCode?: string | null; counterfactualOutcome?: string | null } = {},
): void {
  db.run(
    `INSERT INTO decision_audit
      (decision_id, trace_id, ai_failure_code, counterfactual_outcome, updated_at_ms)
     VALUES (?,?,?,?,?)`,
    [decisionId, `trace-${decisionId}`, options.failureCode ?? null, options.counterfactualOutcome ?? null, BASE_MS + decisionId],
  );
}

function seededDb(): Db {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: BASE_MS });

  const d1 = decision(db, {
    hash: 'd1',
    symbol: 'ETHUSDT',
    direction: 'LONG',
    fundingRate8h: 0.0012,
    latencyMs: 1_000,
    finalGateStatus: 'EXECUTED',
    labelSource: 'PAPER_FILL',
    netPnlBps: 80,
    settledAtMs: BASE_MS + 10_000,
    createdAtMs: BASE_MS + 1_000,
  });
  intent(db, {
    decisionId: d1,
    symbol: 'ETHUSDT',
    side: 'BUY',
    pnlUsd: 8,
    feeUsd: 0.2,
    fundingUsd: 0.1,
    exitReason: 'TP1',
    createdAtMs: BASE_MS + 1_000,
  });

  const d2 = decision(db, {
    hash: 'd2',
    symbol: 'BTCUSDT',
    direction: 'SHORT',
    fundingRate8h: -0.0006,
    latencyMs: 2_000,
    finalGateStatus: 'EXECUTED',
    labelSource: 'PAPER_FILL',
    netPnlBps: -40,
    settledAtMs: BASE_MS + 20_000,
    createdAtMs: BASE_MS + 2_000,
  });
  intent(db, {
    decisionId: d2,
    symbol: 'BTCUSDT',
    side: 'SELL',
    pnlUsd: -4,
    feeUsd: 0.3,
    fundingUsd: 0.2,
    exitReason: 'STOP_LOSS',
    createdAtMs: BASE_MS + 2_000,
  });

  const d3 = decision(db, {
    hash: 'd3',
    symbol: 'ETHUSDT',
    direction: 'LONG',
    fundingRate8h: 0.0011,
    latencyMs: 3_000,
    finalGateStatus: 'EXECUTED',
    labelSource: 'PAPER_FILL',
    netPnlBps: -30,
    settledAtMs: BASE_MS + 30_000,
    createdAtMs: BASE_MS + 3_000,
  });
  intent(db, {
    decisionId: d3,
    symbol: 'ETHUSDT',
    side: 'BUY',
    pnlUsd: -3,
    feeUsd: 0.4,
    fundingUsd: 0.4,
    exitReason: 'STOP_LOSS',
    createdAtMs: BASE_MS + 3_000,
  });

  const d4 = decision(db, {
    hash: 'd4',
    symbol: 'BTCUSDT',
    direction: 'SHORT',
    fundingRate8h: 0.0006,
    latencyMs: 4_000,
    finalGateStatus: 'EXECUTED',
    labelSource: 'PAPER_FILL',
    netPnlBps: -20,
    settledAtMs: BASE_MS + 40_000,
    createdAtMs: BASE_MS + 4_000,
  });
  intent(db, {
    decisionId: d4,
    symbol: 'BTCUSDT',
    side: 'SELL',
    pnlUsd: -2,
    feeUsd: 0.1,
    fundingUsd: -0.05,
    exitReason: 'TIMEOUT',
    createdAtMs: BASE_MS + 4_000,
  });

  const d5 = decision(db, {
    hash: 'd5',
    symbol: 'SOLUSDT',
    direction: 'LONG',
    fundingRate8h: 0,
    latencyMs: 1_000,
    finalGateStatus: 'VETOED_BY_AI',
    aiAction: 'HOLD',
    labelSource: 'COUNTERFACTUAL',
    netPnlBps: -60,
    settledAtMs: BASE_MS + 50_000,
    createdAtMs: BASE_MS + 5_000,
  });
  audit(db, d5, { counterfactualOutcome: 'STOP' });

  const d6 = decision(db, {
    hash: 'd6',
    symbol: 'SOLUSDT',
    direction: 'LONG',
    fundingRate8h: 0,
    latencyMs: 30_000,
    finalGateStatus: 'AI_FALLBACK_HOLD',
    aiAction: 'HOLD',
    createdAtMs: BASE_MS + 6_000,
  });
  audit(db, d6, { failureCode: 'TIMEOUT' });

  return db;
}

test('复盘统计精确汇总实盘、费用、资金费、反事实与 Alpha Lift', () => {
  const db = seededDb();
  try {
    const report = buildOfflineReviewReport(db);
    const s = report.summary;
    assert.equal(s.totalDecisions, 6);
    assert.equal(s.closedTrades, 4);
    assert.equal(s.unfilledOrVetoedDecisions, 2);
    assert.equal(s.winningTrades, 1);
    assert.equal(s.winRatePct, 25);
    assert.equal(s.totalNetPnlUsd, -1);
    assert.equal(s.totalFeesUsd, 1);
    assert.equal(s.totalFundingUsd, 0.65);
    assert.equal(s.feeToLossRatioPct, 11.11);
    assert.equal(s.fundingToLossRatioPct, 7.22);
    assert.equal(s.totalCostToLossRatioPct, 18.33);
    assert.equal(s.avgNetBps, -2.5);
    assert.equal(s.counterfactualSettled, 1);
    assert.equal(s.counterfactualWinRatePct, 0);
    assert.equal(s.counterfactualAvgNetBps, -60);
    assert.equal(s.aiVetoAccuracyPct, 100);
    assert.equal(s.alphaLiftBps, 57.5);
    assert.equal(s.p95LatencyMs, 30_000);
    assert.equal(s.fallbackRatePct, 16.67);
  } finally {
    db.close();
  }
});

test('多维切片、Top 3 亏损簇排序与异常告警正确', () => {
  const db = seededDb();
  try {
    const report = buildOfflineReviewReport(db);
    assert.equal(report.bySymbol.find((row) => row.key === 'ETHUSDT')?.closedTrades, 2);
    assert.equal(report.byDirection.find((row) => row.key === 'SHORT')?.netPnlUsd, -6);
    assert.equal(report.byFundingBucket.find((row) => row.key === 'adverse_high')?.decisions, 3);
    assert.equal(report.byFundingBucket.find((row) => row.key === 'favorable')?.decisions, 1);
    assert.equal(report.byExitReason.find((row) => row.key === 'STOP_LOSS')?.closedTrades, 2);
    assert.deepEqual(
      report.losingClusters.map((cluster) => [cluster.symbol, cluster.direction, cluster.exitReason, cluster.netPnlUsd]),
      [
        ['BTCUSDT', 'SHORT', 'STOP_LOSS', -4],
        ['ETHUSDT', 'LONG', 'STOP_LOSS', -3],
        ['BTCUSDT', 'SHORT', 'TIMEOUT', -2],
      ],
    );
    assert.deepEqual(
      report.anomalies.map((item) => item.code),
      ['HIGH_LATENCY', 'HIGH_FALLBACK_RATE', 'FUNDING_EROSION'],
    );
  } finally {
    db.close();
  }
});

test('Markdown 与规则提案 Prompt 都包含可执行的确定性归因', () => {
  const db = seededDb();
  try {
    const report = buildOfflineReviewReport(db);
    const markdown = formatOfflineReviewMarkdown(report);
    assert.match(markdown, /# AI 离线复盘归因报告/);
    assert.match(markdown, /## Top 3 亏损簇/);
    assert.match(markdown, /BTCUSDT \| SHORT \| adverse_high \| STOP_LOSS \| 1 \| -4\.0000 USD/);
    assert.match(markdown, /FUNDING_EROSION/);

    const prompt = buildOfflineRuleProposalPrompt(report);
    assert.match(prompt.system, /可回测、确定性/);
    assert.match(prompt.system, /minimumSamples/);
    assert.match(prompt.user, /LOSING_CLUSTERS/);
    assert.match(prompt.user, /alphaLiftBps=57\.50 bps/);
  } finally {
    db.close();
  }
});

test('空库和 limit 过滤均安全', () => {
  const empty = openDatabase({ filePath: ':memory:' });
  migrate(empty, { nowMs: BASE_MS });
  try {
    const report = buildOfflineReviewReport(empty);
    assert.equal(report.summary.totalDecisions, 0);
    assert.equal(report.summary.closedTrades, 0);
    assert.equal(report.summary.totalNetPnlUsd, 0);
    assert.equal(report.summary.winRatePct, null);
    assert.deepEqual(report.losingClusters, []);
    assert.deepEqual(report.anomalies, []);
    assert.match(formatOfflineReviewMarkdown(report), /暂无已平仓亏损簇/);
  } finally {
    empty.close();
  }

  const db = seededDb();
  try {
    const limited = buildOfflineReviewReport(db, { limit: 2 });
    assert.equal(limited.summary.totalDecisions, 2);
    assert.equal(limited.summary.closedTrades, 0);
    assert.equal(limited.summary.counterfactualSettled, 1);
  } finally {
    db.close();
  }
});
