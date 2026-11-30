/**
 * 离线复盘归因。
 *
 * 在线 AI 只处理灰区；复盘阶段则把 ai_decisions、trade_intents、decision_audit
 * 汇总成确定性统计。所有计算均本地完成，默认不调用任何模型。
 */
import type { Db } from '../db/client.ts';
import { tableExists } from '../db/migrations.ts';

export type FundingBucket = 'adverse_high' | 'normal' | 'favorable';

export interface OfflineReviewOptions {
  sinceMs?: number;
  limit?: number;
}

export interface OfflineReviewFilters {
  sinceMs: number | null;
  limit: number | null;
}

export interface OfflineReviewSummary {
  totalDecisions: number;
  closedTrades: number;
  unfilledOrVetoedDecisions: number;
  winningTrades: number;
  winRatePct: number | null;
  totalNetPnlUsd: number;
  totalFeesUsd: number;
  totalFundingUsd: number;
  feeToLossRatioPct: number | null;
  fundingToLossRatioPct: number | null;
  totalCostToLossRatioPct: number | null;
  avgNetBps: number | null;
  counterfactualSettled: number;
  counterfactualWinRatePct: number | null;
  counterfactualAvgNetBps: number | null;
  aiVetoAccuracyPct: number | null;
  alphaLiftBps: number | null;
  averageLatencyMs: number;
  p95LatencyMs: number;
  fallbackRatePct: number;
}

export interface OfflineReviewSlice {
  key: string;
  decisions: number;
  closedTrades: number;
  wins: number;
  winRatePct: number | null;
  netPnlUsd: number;
  feesUsd: number;
  fundingUsd: number;
  avgNetBps: number | null;
  counterfactualSettled: number;
  aiVetoAccuracyPct: number | null;
  alphaLiftBps: number | null;
}

export interface LosingCluster {
  key: string;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  fundingBucket: FundingBucket;
  exitReason: string;
  tradeCount: number;
  netPnlUsd: number;
  feesUsd: number;
  fundingUsd: number;
  avgNetBps: number | null;
  lossSharePct: number;
}

export type ReviewAnomalyCode =
  | 'HIGH_LATENCY'
  | 'HIGH_FALLBACK_RATE'
  | 'FUNDING_EROSION'
  | 'HIGH_COST_RATIO'
  | 'VETO_ACCURACY_LOW';

export interface ReviewAnomaly {
  code: ReviewAnomalyCode;
  severity: 'WARN' | 'CRITICAL';
  message: string;
  value: number | null;
  threshold: number | null;
}

export interface OfflineReviewReport {
  generatedAtMs: number;
  filters: OfflineReviewFilters;
  summary: OfflineReviewSummary;
  bySymbol: OfflineReviewSlice[];
  byDirection: OfflineReviewSlice[];
  byGateStatus: OfflineReviewSlice[];
  byFundingBucket: OfflineReviewSlice[];
  byExitReason: OfflineReviewSlice[];
  losingClusters: LosingCluster[];
  anomalies: ReviewAnomaly[];
}

interface DecisionRowLite {
  id: number;
  symbol: string;
  timeframe: string;
  closed_bar_time_ms: number;
  model_id: string;
  prompt_version: string;
  latency_ms: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  plan_direction: string;
  plan_entry_mid: number;
  plan_stop_loss: number;
  plan_tp1: number;
  plan_tp2: number | null;
  input_snapshot_json: string;
  ai_action: string;
  ai_confidence: number | null;
  ai_size_multiplier: number | null;
  ai_risk_flags_json: string | null;
  ai_reasoning: string | null;
  final_gate_status: string;
  reject_reason: string | null;
  label_source: string | null;
  net_pnl_bps: number | null;
  max_favorable_excursion_bps: number | null;
  max_adverse_excursion_bps: number | null;
  settled_at_ms: number | null;
  created_at_ms: number;
}

interface IntentRowLite {
  id: number;
  decision_id: number;
  mode: string;
  symbol: string;
  side: string;
  net_filled_qty: number;
  realized_pnl_usd: number | null;
  realized_fee_usd: number | null;
  realized_funding_usd: number | null;
  state: string;
  exit_reason: string | null;
}

interface AuditRowLite {
  decision_id: number;
  ai_failure_code: string | null;
  counterfactual_outcome: string | null;
}

interface TradeEntry {
  decision: DecisionRowLite;
  intent: IntentRowLite;
  direction: 'LONG' | 'SHORT';
  fundingBucket: FundingBucket;
  exitReason: string;
  netPnlUsd: number;
}

const HIGH_LATENCY_P95_MS = 20_000;
const HIGH_FALLBACK_RATE_PCT = 5;
const FUNDING_EROSION_PCT = 5;
const HIGH_COST_RATIO_PCT = 30;
const LOW_VETO_ACCURACY_PCT = 50;
const MIN_VETO_ACCURACY_SAMPLES = 3;

export function buildOfflineReviewReport(db: Db, options: OfflineReviewOptions = {}): OfflineReviewReport {
  const filters: OfflineReviewFilters = {
    sinceMs: finiteOrNull(options.sinceMs),
    limit: normalizeLimit(options.limit),
  };
  const decisions = loadDecisions(db, filters);
  const intentsByDecision = loadIntents(db, decisions.map((row) => row.id));
  const auditsByDecision = loadAudits(db, decisions.map((row) => row.id));
  const entries = buildTradeEntries(decisions, intentsByDecision);
  const summary = summarize(decisions, intentsByDecision, auditsByDecision, entries);
  const fundingBuckets = groupDecisions(decisions, (decision) => fundingBucketFor(decision));
  const directionGroups = groupDecisions(decisions, (decision) => decisionDirection(decision) ?? 'UNKNOWN');
  const gateGroups = groupDecisions(decisions, (decision) => decision.final_gate_status || 'UNKNOWN');
  const symbolGroups = groupDecisions(decisions, (decision) => decision.symbol);
  const exitGroups = groupDecisionsByExit(entries);

  const losingClusters = buildLosingClusters(entries);
  const anomalies = buildAnomalies(summary, decisions);

  return {
    generatedAtMs: Date.now(),
    filters,
    summary,
    bySymbol: makeSlices(symbolGroups, intentsByDecision, auditsByDecision),
    byDirection: makeSlices(directionGroups, intentsByDecision, auditsByDecision, ['LONG', 'SHORT']),
    byGateStatus: makeSlices(gateGroups, intentsByDecision, auditsByDecision),
    byFundingBucket: makeSlices(fundingBuckets, intentsByDecision, auditsByDecision, [
      'adverse_high',
      'normal',
      'favorable',
    ]),
    byExitReason: makeSlices(exitGroups, intentsByDecision, auditsByDecision),
    losingClusters,
    anomalies,
  };
}

export function formatOfflineReviewMarkdown(report: OfflineReviewReport): string {
  const s = report.summary;
  const lines: string[] = [
    '# AI 离线复盘归因报告',
    '',
    `生成时间：${new Date(report.generatedAtMs).toISOString()}`,
    `样本过滤：${report.filters.sinceMs === null ? '全部历史' : `since_ms >= ${report.filters.sinceMs}`}；${
      report.filters.limit === null ? '不限制条数' : `最多 ${report.filters.limit} 条决策`
    }`,
    '',
    '## 总体汇总',
    '',
    '| 指标 | 数值 |',
    '| --- | ---: |',
    `| 总决策数 | ${s.totalDecisions} |`,
    `| 已成交并平仓 | ${s.closedTrades} |`,
    `| 未成交/未平仓/否决决策 | ${s.unfilledOrVetoedDecisions} |`,
    `| 胜率 | ${fmtPct(s.winRatePct)} |`,
    `| 总净盈亏 | ${fmtUsd(s.totalNetPnlUsd)} |`,
    `| 总手续费 | ${fmtUsd(s.totalFeesUsd)} |`,
    `| 总资金费（正数为成本） | ${fmtUsd(s.totalFundingUsd)} |`,
    `| 手续费/亏损 | ${fmtPct(s.feeToLossRatioPct)} |`,
    `| 资金费/亏损 | ${fmtPct(s.fundingToLossRatioPct)} |`,
    `| 总费用/亏损 | ${fmtPct(s.totalCostToLossRatioPct)} |`,
    `| 实盘已结算平均净 bps | ${fmtBps(s.avgNetBps)} |`,
    `| 反事实已结算 | ${s.counterfactualSettled} |`,
    `| 反事实胜率 | ${fmtPct(s.counterfactualWinRatePct)} |`,
    `| 反事实平均净 bps | ${fmtBps(s.counterfactualAvgNetBps)} |`,
    `| AI 否决准确率 | ${fmtPct(s.aiVetoAccuracyPct)} |`,
    `| Alpha Lift | ${fmtBps(s.alphaLiftBps)} |`,
    `| 平均延迟 | ${fmtNumber(s.averageLatencyMs, 0)} ms |`,
    `| P95 延迟 | ${fmtNumber(s.p95LatencyMs, 0)} ms |`,
    `| AI fallback 率 | ${fmtPct(s.fallbackRatePct)} |`,
    '',
  ];

  appendSliceSection(lines, '按标的', report.bySymbol);
  appendSliceSection(lines, '按方向', report.byDirection);
  appendSliceSection(lines, '按最终门控', report.byGateStatus);
  appendSliceSection(lines, '按资金费环境', report.byFundingBucket);
  appendSliceSection(lines, '按退出原因', report.byExitReason);

  lines.push('## Top 3 亏损簇', '');
  if (report.losingClusters.length === 0) {
    lines.push('暂无已平仓亏损簇。', '');
  } else {
    lines.push('| 标的 | 方向 | 资金费桶 | 退出原因 | 笔数 | 净盈亏 | 平均净 bps | 亏损占比 |');
    lines.push('| --- | --- | --- | --- | ---: | ---: | ---: | ---: |');
    for (const cluster of report.losingClusters) {
      lines.push(
        `| ${escapeCell(cluster.symbol)} | ${cluster.direction} | ${cluster.fundingBucket} | ${escapeCell(
          cluster.exitReason,
        )} | ${cluster.tradeCount} | ${fmtUsd(cluster.netPnlUsd)} | ${fmtBps(cluster.avgNetBps)} | ${fmtPct(
          cluster.lossSharePct,
        )} |`,
      );
    }
    lines.push('');
  }

  lines.push('## 异常告警', '');
  if (report.anomalies.length === 0) {
    lines.push('未发现超过阈值的结构性异常。', '');
  } else {
    for (const anomaly of report.anomalies) {
      lines.push(`- **${anomaly.code} / ${anomaly.severity}**：${anomaly.message}`);
    }
    lines.push('');
  }

  lines.push(
    '## 口径说明',
    '',
    '- 已平仓交易只统计 `trade_intents.state = CLOSED` 且实际成交数量大于 0 的意图。',
    '- `realized_pnl_usd` 已是扣除手续费与资金费后的净额；费用与资金费另列用于归因。',
    '- Alpha Lift = 实盘已结算平均净 bps - 反事实已结算平均净 bps；数值越高表示 AI 否决/缩放相对原始计划越有价值。',
    '- AI 否决准确率只统计已有反事实结算的 `VETOED_BY_AI` / `AI_FALLBACK_HOLD` 决策，反事实净 bps <= 0 视为准确。',
    '',
    '> 本报告默认完全离线生成，不产生 API 成本。',
  );

  return `${lines.join('\n')}\n`;
}

export function buildOfflineRuleProposalPrompt(report: OfflineReviewReport): { system: string; user: string } {
  const system = [
    '你是量化策略规则审计员。',
    '任务：只根据给定的复盘统计提出可回测、确定性的规则改动，不得输出主观盘感、故事或模糊判断。',
    '每条规则必须包含明确阈值、适用方向/标的/资金费环境、动作、预期改善指标和验证窗口。',
    '优先修复高亏损簇、资金费侵蚀、高 fallback 和高延迟。',
    '只输出一个 JSON 对象，不要 markdown：',
    '{"proposals":[{"ruleId":"...","condition":"...","action":"...","expectedEffect":"...","validation":{"window":"...","metrics":["..."],"minimumSamples":100}}]}',
  ].join('\n');

  const s = report.summary;
  const sliceLines = (name: string, rows: OfflineReviewSlice[]): string =>
    `${name}: ${
      rows.length === 0
        ? 'none'
        : rows
            .slice(0, 10)
            .map(
              (row) =>
                `${row.key} decisions=${row.decisions} closed=${row.closedTrades} win=${fmtPct(
                  row.winRatePct,
                )} net=${fmtNumber(row.netPnlUsd, 2)} fee=${fmtNumber(row.feesUsd, 2)} funding=${fmtNumber(
                  row.fundingUsd,
                  2,
                )} avgBps=${fmtBps(row.avgNetBps)}`,
            )
            .join(' | ')
    }`;
  const clusterLines =
    report.losingClusters.length === 0
      ? 'none'
      : report.losingClusters
          .map(
            (cluster) =>
              `${cluster.symbol}/${cluster.direction}/${cluster.fundingBucket}/${cluster.exitReason} trades=${
                cluster.tradeCount
              } net=${fmtNumber(cluster.netPnlUsd, 2)} fee=${fmtNumber(cluster.feesUsd, 2)} funding=${fmtNumber(
                cluster.fundingUsd,
                2,
              )} avgBps=${fmtBps(cluster.avgNetBps)}`,
          )
          .join(' | ');
  const anomalyLines =
    report.anomalies.length === 0
      ? 'none'
      : report.anomalies.map((item) => `${item.code}:${item.message}`).join(' | ');

  const user = [
    `SAMPLE decisions=${s.totalDecisions} closed=${s.closedTrades} unfilledOrVetoed=${s.unfilledOrVetoedDecisions}`,
    `PNL netUsd=${fmtNumber(s.totalNetPnlUsd, 2)} feesUsd=${fmtNumber(s.totalFeesUsd, 2)} fundingUsd=${fmtNumber(
      s.totalFundingUsd,
      2,
    )} winRate=${fmtPct(s.winRatePct)} avgNetBps=${fmtBps(s.avgNetBps)}`,
    `COST feeLossPct=${fmtPct(s.feeToLossRatioPct)} fundingLossPct=${fmtPct(
      s.fundingToLossRatioPct,
    )} totalCostLossPct=${fmtPct(s.totalCostToLossRatioPct)}`,
    `COUNTERFACTUAL settled=${s.counterfactualSettled} winRate=${fmtPct(
      s.counterfactualWinRatePct,
    )} avgBps=${fmtBps(s.counterfactualAvgNetBps)} vetoAccuracy=${fmtPct(
      s.aiVetoAccuracyPct,
    )} alphaLiftBps=${fmtBps(s.alphaLiftBps)}`,
    `OPS latencyAvgMs=${fmtNumber(s.averageLatencyMs, 0)} latencyP95Ms=${fmtNumber(
      s.p95LatencyMs,
      0,
    )} fallbackRate=${fmtPct(s.fallbackRatePct)}`,
    sliceLines('BY_SYMBOL', report.bySymbol),
    sliceLines('BY_DIRECTION', report.byDirection),
    sliceLines('BY_GATE', report.byGateStatus),
    sliceLines('BY_FUNDING', report.byFundingBucket),
    sliceLines('BY_EXIT', report.byExitReason),
    `LOSING_CLUSTERS ${clusterLines}`,
    `ANOMALIES ${anomalyLines}`,
    '请输出最多 5 条规则提案；每条都必须能在历史数据上做 A/B 或阈值消融回测。',
  ].join('\n');

  return { system, user };
}

function loadDecisions(db: Db, filters: OfflineReviewFilters): DecisionRowLite[] {
  if (!tableExists(db, 'ai_decisions')) return [];
  const where: string[] = [];
  const params: Array<number> = [];
  if (filters.sinceMs !== null) {
    where.push('created_at_ms >= ?');
    params.push(filters.sinceMs);
  }
  const sql = [
    'SELECT * FROM ai_decisions',
    where.length > 0 ? `WHERE ${where.join(' AND ')}` : '',
    'ORDER BY created_at_ms DESC, id DESC',
    filters.limit === null ? '' : 'LIMIT ?',
  ]
    .filter(Boolean)
    .join(' ');
  if (filters.limit !== null) params.push(filters.limit);
  return db.all<DecisionRowLite>(sql, params);
}

function loadIntents(db: Db, decisionIds: number[]): Map<number, IntentRowLite[]> {
  const grouped = new Map<number, IntentRowLite[]>();
  if (!tableExists(db, 'trade_intents') || decisionIds.length === 0) return grouped;
  for (const ids of chunk(decisionIds, 400)) {
    const placeholders = ids.map(() => '?').join(',');
    const rows = db.all<IntentRowLite>(
      `SELECT * FROM trade_intents WHERE decision_id IN (${placeholders}) ORDER BY id ASC`,
      ids,
    );
    for (const row of rows) {
      const list = grouped.get(row.decision_id) ?? [];
      list.push(row);
      grouped.set(row.decision_id, list);
    }
  }
  return grouped;
}

function loadAudits(db: Db, decisionIds: number[]): Map<number, AuditRowLite> {
  const grouped = new Map<number, AuditRowLite>();
  if (!tableExists(db, 'decision_audit') || decisionIds.length === 0) return grouped;
  for (const ids of chunk(decisionIds, 400)) {
    const placeholders = ids.map(() => '?').join(',');
    const rows = db.all<AuditRowLite>(
      `SELECT decision_id, ai_failure_code, counterfactual_outcome
         FROM decision_audit
        WHERE decision_id IN (${placeholders})`,
      ids,
    );
    for (const row of rows) grouped.set(row.decision_id, row);
  }
  return grouped;
}

function buildTradeEntries(
  decisions: DecisionRowLite[],
  intentsByDecision: Map<number, IntentRowLite[]>,
): TradeEntry[] {
  const entries: TradeEntry[] = [];
  for (const decision of decisions) {
    const bucket = fundingBucketFor(decision);
    for (const intent of intentsByDecision.get(decision.id) ?? []) {
      if (!isClosedTrade(intent)) continue;
      entries.push({
        decision,
        intent,
        direction: tradeDirection(decision, intent),
        fundingBucket: bucket,
        exitReason: intent.exit_reason || 'UNKNOWN',
        netPnlUsd: finite(intent.realized_pnl_usd),
      });
    }
  }
  return entries;
}

function summarize(
  decisions: DecisionRowLite[],
  intentsByDecision: Map<number, IntentRowLite[]>,
  auditsByDecision: Map<number, AuditRowLite>,
  entries: TradeEntry[],
): OfflineReviewSummary {
  const decisionsWithClosed = new Set(entries.map((entry) => entry.decision.id));
  const wins = entries.filter((entry) => entry.netPnlUsd > 0).length;
  const totalNet = sum(entries.map((entry) => entry.netPnlUsd));
  const totalFees = sum(entries.map((entry) => finite(entry.intent.realized_fee_usd)));
  const totalFunding = sum(entries.map((entry) => finite(entry.intent.realized_funding_usd)));
  const totalLoss = Math.abs(sum(entries.filter((entry) => entry.netPnlUsd < 0).map((entry) => entry.netPnlUsd)));
  const liveBps = decisions
    .filter((row) => decisionsWithClosed.has(row.id) && row.label_source !== 'COUNTERFACTUAL')
    .map((row) => row.net_pnl_bps)
    .filter((value): value is number => value !== null && Number.isFinite(value));
  const counterfactual = decisions.filter(
    (row) => row.label_source === 'COUNTERFACTUAL' && row.net_pnl_bps !== null && Number.isFinite(row.net_pnl_bps),
  );
  const counterfactualBps = counterfactual.map((row) => row.net_pnl_bps as number);
  const vetoRows = counterfactual.filter(
    (row) => row.final_gate_status === 'VETOED_BY_AI' || row.final_gate_status === 'AI_FALLBACK_HOLD',
  );
  const accurateVetoes = vetoRows.filter((row) => (row.net_pnl_bps as number) <= 0).length;
  const avgLiveBps = average(liveBps);
  const avgCounterfactualBps = average(counterfactualBps);
  const latencies = decisions.map((row) => row.latency_ms).filter((value) => Number.isFinite(value));
  const fallbackCount = decisions.filter(
    (row) => row.final_gate_status === 'AI_FALLBACK_HOLD' || Boolean(auditsByDecision.get(row.id)?.ai_failure_code),
  ).length;

  return {
    totalDecisions: decisions.length,
    closedTrades: entries.length,
    unfilledOrVetoedDecisions: decisions.length - decisionsWithClosed.size,
    winningTrades: wins,
    winRatePct: pct(wins, entries.length),
    totalNetPnlUsd: round(totalNet, 6),
    totalFeesUsd: round(totalFees, 6),
    totalFundingUsd: round(totalFunding, 6),
    feeToLossRatioPct: ratioPct(totalFees, totalLoss),
    fundingToLossRatioPct: ratioPct(totalFunding, totalLoss),
    totalCostToLossRatioPct: ratioPct(totalFees + totalFunding, totalLoss),
    avgNetBps: avgLiveBps === null ? null : round(avgLiveBps, 3),
    counterfactualSettled: counterfactual.length,
    counterfactualWinRatePct: pct(counterfactualBps.filter((value) => value > 0).length, counterfactualBps.length),
    counterfactualAvgNetBps: avgCounterfactualBps === null ? null : round(avgCounterfactualBps, 3),
    aiVetoAccuracyPct: pct(accurateVetoes, vetoRows.length),
    alphaLiftBps:
      avgLiveBps === null || avgCounterfactualBps === null ? null : round(avgLiveBps - avgCounterfactualBps, 3),
    averageLatencyMs: round(average(latencies) ?? 0, 2),
    p95LatencyMs: round(percentile(latencies, 0.95), 2),
    fallbackRatePct: pct(fallbackCount, decisions.length) ?? 0,
  };
}

function groupDecisions(
  decisions: DecisionRowLite[],
  keyOf: (decision: DecisionRowLite) => string,
): Map<string, DecisionRowLite[]> {
  const grouped = new Map<string, DecisionRowLite[]>();
  for (const decision of decisions) {
    const key = keyOf(decision) || 'UNKNOWN';
    const list = grouped.get(key) ?? [];
    list.push(decision);
    grouped.set(key, list);
  }
  return grouped;
}

function groupDecisionsByExit(entries: TradeEntry[]): Map<string, DecisionRowLite[]> {
  const grouped = new Map<string, DecisionRowLite[]>();
  const seen = new Map<string, Set<number>>();
  for (const entry of entries) {
    const key = entry.exitReason || 'UNKNOWN';
    const ids = seen.get(key) ?? new Set<number>();
    if (ids.has(entry.decision.id)) continue;
    ids.add(entry.decision.id);
    seen.set(key, ids);
    const list = grouped.get(key) ?? [];
    list.push(entry.decision);
    grouped.set(key, list);
  }
  return grouped;
}

function makeSlices(
  grouped: Map<string, DecisionRowLite[]>,
  intentsByDecision: Map<number, IntentRowLite[]>,
  auditsByDecision: Map<number, AuditRowLite>,
  preferredOrder: string[] = [],
): OfflineReviewSlice[] {
  const rows = [...grouped.entries()].map(([key, decisions]) => {
    const entries = decisions.flatMap((decision) =>
      (intentsByDecision.get(decision.id) ?? [])
        .filter(isClosedTrade)
        .map((intent) => ({ decision, intent })),
    );
    const totalNet = sum(entries.map((entry) => finite(entry.intent.realized_pnl_usd)));
    const fees = sum(entries.map((entry) => finite(entry.intent.realized_fee_usd)));
    const funding = sum(entries.map((entry) => finite(entry.intent.realized_funding_usd)));
    const wins = entries.filter((entry) => finite(entry.intent.realized_pnl_usd) > 0).length;
    const liveBps = decisions
      .filter((decision) => entries.some((entry) => entry.decision.id === decision.id))
      .filter((decision) => decision.label_source !== 'COUNTERFACTUAL')
      .map((decision) => decision.net_pnl_bps)
      .filter((value): value is number => value !== null && Number.isFinite(value));
    const counterfactual = decisions.filter(
      (decision) =>
        decision.label_source === 'COUNTERFACTUAL' &&
        decision.net_pnl_bps !== null &&
        Number.isFinite(decision.net_pnl_bps),
    );
    const vetoes = counterfactual.filter(
      (decision) =>
        decision.final_gate_status === 'VETOED_BY_AI' || decision.final_gate_status === 'AI_FALLBACK_HOLD',
    );
    const avgLive = average(liveBps);
    const avgCounterfactual = average(counterfactual.map((decision) => decision.net_pnl_bps as number));
    return {
      key,
      decisions: decisions.length,
      closedTrades: entries.length,
      wins,
      winRatePct: pct(wins, entries.length),
      netPnlUsd: round(totalNet, 6),
      feesUsd: round(fees, 6),
      fundingUsd: round(funding, 6),
      avgNetBps: avgLive === null ? null : round(avgLive, 3),
      counterfactualSettled: counterfactual.length,
      aiVetoAccuracyPct: pct(
        vetoes.filter((decision) => (decision.net_pnl_bps as number) <= 0).length,
        vetoes.length,
      ),
      alphaLiftBps:
        avgLive === null || avgCounterfactual === null ? null : round(avgLive - avgCounterfactual, 3),
    };
  });

  const order = new Map(preferredOrder.map((key, index) => [key, index]));
  rows.sort((a, b) => {
    const ao = order.get(a.key);
    const bo = order.get(b.key);
    if (ao !== undefined || bo !== undefined) {
      if (ao === undefined) return 1;
      if (bo === undefined) return -1;
      if (ao !== bo) return ao - bo;
    }
    return b.decisions - a.decisions || a.key.localeCompare(b.key);
  });
  return rows;
}

function buildLosingClusters(entries: TradeEntry[]): LosingCluster[] {
  const losers = entries.filter((entry) => entry.netPnlUsd < 0);
  const totalLoss = Math.abs(sum(losers.map((entry) => entry.netPnlUsd)));
  const grouped = new Map<string, TradeEntry[]>();
  for (const entry of losers) {
    const key = `${entry.decision.symbol}|${entry.direction}|${entry.fundingBucket}|${entry.exitReason}`;
    const list = grouped.get(key) ?? [];
    list.push(entry);
    grouped.set(key, list);
  }

  return [...grouped.entries()]
    .map(([key, rows]) => {
      const first = rows[0]!;
      const net = sum(rows.map((row) => row.netPnlUsd));
      const bps = rows
        .map((row) => row.decision.net_pnl_bps)
        .filter((value): value is number => value !== null && Number.isFinite(value));
      const avgBps = average(bps);
      return {
        key,
        symbol: first.decision.symbol,
        direction: first.direction,
        fundingBucket: first.fundingBucket,
        exitReason: first.exitReason,
        tradeCount: rows.length,
        netPnlUsd: round(net, 6),
        feesUsd: round(sum(rows.map((row) => finite(row.intent.realized_fee_usd))), 6),
        fundingUsd: round(sum(rows.map((row) => finite(row.intent.realized_funding_usd))), 6),
        avgNetBps: avgBps === null ? null : round(avgBps, 3),
        lossSharePct: ratioPct(Math.abs(net), totalLoss) ?? 0,
      };
    })
    .sort((a, b) => a.netPnlUsd - b.netPnlUsd || b.tradeCount - a.tradeCount || a.key.localeCompare(b.key))
    .slice(0, 3);
}

function buildAnomalies(
  summary: OfflineReviewSummary,
  decisions: DecisionRowLite[],
): ReviewAnomaly[] {
  if (decisions.length === 0) return [];
  const anomalies: ReviewAnomaly[] = [];
  if (summary.p95LatencyMs > HIGH_LATENCY_P95_MS) {
    anomalies.push({
      code: 'HIGH_LATENCY',
      severity: 'WARN',
      message: `P95 AI 延迟 ${fmtNumber(summary.p95LatencyMs, 0)} ms，超过 ${HIGH_LATENCY_P95_MS} ms。`,
      value: summary.p95LatencyMs,
      threshold: HIGH_LATENCY_P95_MS,
    });
  }
  if (summary.fallbackRatePct > HIGH_FALLBACK_RATE_PCT) {
    anomalies.push({
      code: 'HIGH_FALLBACK_RATE',
      severity: 'WARN',
      message: `AI fallback 率 ${fmtPct(summary.fallbackRatePct)}，超过 ${HIGH_FALLBACK_RATE_PCT}%。`,
      value: summary.fallbackRatePct,
      threshold: HIGH_FALLBACK_RATE_PCT,
    });
  }
  if (summary.totalFundingUsd > 0 && (summary.fundingToLossRatioPct ?? 0) > FUNDING_EROSION_PCT) {
    anomalies.push({
      code: 'FUNDING_EROSION',
      severity: 'CRITICAL',
      message: `资金费侵蚀亏损 ${fmtPct(summary.fundingToLossRatioPct)}，超过 ${FUNDING_EROSION_PCT}%。`,
      value: summary.fundingToLossRatioPct,
      threshold: FUNDING_EROSION_PCT,
    });
  }
  if ((summary.totalCostToLossRatioPct ?? 0) > HIGH_COST_RATIO_PCT) {
    anomalies.push({
      code: 'HIGH_COST_RATIO',
      severity: 'WARN',
      message: `手续费与资金费合计达到亏损的 ${fmtPct(summary.totalCostToLossRatioPct)}，超过 ${HIGH_COST_RATIO_PCT}%。`,
      value: summary.totalCostToLossRatioPct,
      threshold: HIGH_COST_RATIO_PCT,
    });
  }
  const settledVetoes = decisions.filter(
    (decision) =>
      (decision.final_gate_status === 'VETOED_BY_AI' || decision.final_gate_status === 'AI_FALLBACK_HOLD') &&
      decision.label_source === 'COUNTERFACTUAL' &&
      decision.net_pnl_bps !== null,
  );
  if (
    settledVetoes.length >= MIN_VETO_ACCURACY_SAMPLES &&
    (summary.aiVetoAccuracyPct ?? 100) < LOW_VETO_ACCURACY_PCT
  ) {
    anomalies.push({
      code: 'VETO_ACCURACY_LOW',
      severity: 'WARN',
      message: `AI 否决准确率 ${fmtPct(summary.aiVetoAccuracyPct)}，低于 ${LOW_VETO_ACCURACY_PCT}%。`,
      value: summary.aiVetoAccuracyPct,
      threshold: LOW_VETO_ACCURACY_PCT,
    });
  }

  return anomalies;
}

function appendSliceSection(lines: string[], title: string, rows: OfflineReviewSlice[]): void {
  lines.push(`## ${title}`, '');
  if (rows.length === 0) {
    lines.push('暂无样本。', '');
    return;
  }
  lines.push('| 切片 | 决策数 | 平仓数 | 胜率 | 净盈亏 | 手续费 | 资金费 | 平均净 bps | 反事实 | 否决准确率 | Alpha Lift |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of rows) {
    lines.push(
      `| ${escapeCell(row.key)} | ${row.decisions} | ${row.closedTrades} | ${fmtPct(row.winRatePct)} | ${fmtUsd(
        row.netPnlUsd,
      )} | ${fmtUsd(row.feesUsd)} | ${fmtUsd(row.fundingUsd)} | ${fmtBps(row.avgNetBps)} | ${
        row.counterfactualSettled
      } | ${fmtPct(row.aiVetoAccuracyPct)} | ${fmtBps(row.alphaLiftBps)} |`,
    );
  }
  lines.push('');
}

function fundingBucketFor(decision: DecisionRowLite): FundingBucket {
  const rate = fundingRateFromSnapshot(decision.input_snapshot_json);
  const direction = decisionDirection(decision);
  if (rate === null || direction === null) return 'normal';
  const adverse =
    (direction === 'SHORT' && rate <= -0.0005) || (direction === 'LONG' && rate >= 0.001);
  if (adverse) return 'adverse_high';
  const favorable =
    (direction === 'SHORT' && rate >= 0.0005) || (direction === 'LONG' && rate <= -0.0005);
  return favorable ? 'favorable' : 'normal';
}

function fundingRateFromSnapshot(raw: string): number | null {
  try {
    const parsed = JSON.parse(raw) as { marketMicrostructure?: { fundingRate8h?: unknown } };
    const value = Number(parsed.marketMicrostructure?.fundingRate8h);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function tradeDirection(decision: DecisionRowLite, intent: IntentRowLite): 'LONG' | 'SHORT' {
  const direction = decisionDirection(decision);
  if (direction !== null) return direction;
  return intent.side === 'SELL' ? 'SHORT' : 'LONG';
}

function decisionDirection(decision: DecisionRowLite): 'LONG' | 'SHORT' | null {
  const direction = decision.plan_direction.toUpperCase();
  if (direction === 'LONG' || direction === 'SHORT') return direction;
  return null;
}

function isClosedTrade(intent: IntentRowLite): boolean {
  return intent.state === 'CLOSED' && finite(intent.net_filled_qty) > 0;
}

function finite(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function finiteOrNull(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeLimit(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const number = Math.floor(Number(value));
  return Number.isFinite(number) && number > 0 ? number : null;
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + (Number.isFinite(value) ? value : 0), 0);
}

function average(values: number[]): number | null {
  return values.length === 0 ? null : sum(values) / values.length;
}

function pct(part: number, total: number): number | null {
  return total <= 0 ? null : round((part / total) * 100, 2);
}

function ratioPct(numerator: number, denominator: number): number | null {
  return denominator <= 0 ? null : round((numerator / denominator) * 100, 2);
}

function percentile(values: number[], quantile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * quantile) - 1));
  return sorted[index] ?? 0;
}

function round(value: number, digits: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function chunk<T>(values: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < values.length; index += size) out.push(values.slice(index, index + size));
  return out;
}

function fmtNumber(value: number | null, digits: number): string {
  if (value === null || !Number.isFinite(value)) return 'n/a';
  return value.toFixed(digits);
}

function fmtPct(value: number | null): string {
  return value === null || !Number.isFinite(value) ? 'n/a' : `${value.toFixed(2)}%`;
}

function fmtUsd(value: number | null): string {
  return value === null || !Number.isFinite(value) ? 'n/a' : `${value.toFixed(4)} USD`;
}

function fmtBps(value: number | null): string {
  return value === null || !Number.isFinite(value) ? 'n/a' : `${value.toFixed(2)} bps`;
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, '\\|');
}
