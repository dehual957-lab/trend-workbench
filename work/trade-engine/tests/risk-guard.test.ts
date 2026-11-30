import assert from 'node:assert/strict';
import test from 'node:test';

import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import {
  RiskLedger,
  entryDeviationBudget,
  entryZoneDeviation,
  evaluateGate,
  liveRiskReward,
  netRiskReward,
  type GateInput,
  type RiskSnapshot,
} from '../src/risk/guard.ts';
import { sizePosition, type SizeResult, type SymbolFilters } from '../src/risk/position-sizer.ts';

const FILTERS: SymbolFilters = {
  symbol: 'ETHUSDT',
  tickSize: 0.01,
  stepSize: 0.001,
  minQty: 0.001,
  minNotional: 20,
  quantityPrecision: 3,
  pricePrecision: 2,
};

const LIMITS = {
  minConfidence: 0.62,
  maxConcurrentPositions: 1,
  maxDailyLossPct: 0.05,
  maxTotalDrawdownPct: 0.2,
  entryDeviationAtrMultiplier: 0.25,
  entryDeviationStopMultiplier: 0.25,
};

const RISK: RiskSnapshot = {
  tradeDateUtc: '2026-11-29',
  initialEquityUsd: 200,
  startEquityUsd: 200,
  peakEquityUsd: 200,
  equityUsd: 200,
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
};

function sizing(overrides: Partial<Parameters<typeof sizePosition>[0]> = {}): SizeResult {
  return sizePosition({
    equityUsd: 200,
    riskPerTradePct: 0.015,
    maxNotionalPct: 0.85,
    roundTripCostPct: 0.0016,
    sizeMultiplier: 1,
    markPrice: 3472.21,
    stopPrice: 3408.34,
    filters: FILTERS,
    ...overrides,
  });
}

const AI_OK = {
  action: 'LONG' as const,
  confidence: 0.86,
  sizeMultiplier: 1 as const,
  tpMode: 'TP1_FULL' as const,
  riskFlags: [],
  reasoning: '结构方向与高周期一致，盈亏比可接受，满仓执行。',
};

function gate(overrides: Partial<GateInput> = {}): GateInput {
  return {
    nowMs: 1_764_400_000_000,
    planDirection: 'LONG',
    planEntryMid: 3475.25,
    planEntryLow: 3473.5,
    planEntryHigh: 3477.0,
    planStopLoss: 3408.34,
    planTp1: 3570,
    markPrice: 3472.21,
    atr14: 32.8,
    ai: AI_OK,
    aiFallback: false,
    health: { feedStatus: 'HEALTHY', reconcileStatus: 'CLEAN' },
    risk: RISK,
    limits: LIMITS,
    size: () => sizing(),
    ...overrides,
  };
}

test('全部条件满足 → EXECUTED', () => {
  const verdict = evaluateGate(gate());
  assert.equal(verdict.status, 'EXECUTED');
  assert.equal(verdict.reason, null);
  assert.equal(verdict.stopPrice, 3408.34);
  assert.ok(verdict.sizing?.ok);
});

test('AI 降级 → AI_FALLBACK_HOLD（优先于一切硬约束）', () => {
  const verdict = evaluateGate(gate({ aiFallback: true, health: { feedStatus: 'HALT_NEW_ENTRIES', reconcileStatus: 'DIRTY' } }));
  assert.equal(verdict.status, 'AI_FALLBACK_HOLD');
  assert.equal(verdict.reason, 'AI_FALLBACK');
});

test('PLAN_FIRST：AI HOLD / 降级 不否决，计划仍按风控执行', () => {
  const hold = evaluateGate(gate({ policy: 'PLAN_FIRST', ai: { ...AI_OK, action: 'HOLD' } }));
  assert.equal(hold.status, 'EXECUTED');
  const fallback = evaluateGate(gate({ policy: 'PLAN_FIRST', aiFallback: true, ai: { ...AI_OK, action: 'HOLD', confidence: 0 } }));
  assert.equal(fallback.status, 'EXECUTED');
});

test('PLAN_FIRST：人工暂停与持仓上限等硬门禁仍然生效', () => {
  const paused = evaluateGate(gate({ policy: 'PLAN_FIRST', manualPause: true }));
  assert.equal(paused.status, 'REJECTED_BY_RISK');
  assert.equal(paused.reason, 'MANUAL_PAUSED');
  const tooMany = evaluateGate(gate({ policy: 'PLAN_FIRST', risk: { ...RISK, openPositions: 1 } }));
  assert.equal(tooMany.status, 'REJECTED_BY_RISK');
  assert.equal(tooMany.reason, 'MAX_CONCURRENT_POSITIONS');
});

test('AI 主动 HOLD → VETOED_BY_AI', () => {
  const verdict = evaluateGate(gate({ ai: { ...AI_OK, action: 'HOLD' } }));
  assert.equal(verdict.status, 'VETOED_BY_AI');
  assert.equal(verdict.reason, 'AI_VETO_HOLD');
});

test('AI 反向 → REJECTED_BY_RISK/DIRECTION_CONFLICT（禁止反向瞎猜）', () => {
  const verdict = evaluateGate(gate({ ai: { ...AI_OK, action: 'SHORT' } }));
  assert.equal(verdict.status, 'REJECTED_BY_RISK');
  assert.equal(verdict.reason, 'DIRECTION_CONFLICT');
});

test('置信度 0.619 < 门槛 0.62 → LOW_CONFIDENCE', () => {
  const verdict = evaluateGate(gate({ ai: { ...AI_OK, confidence: 0.619 } }));
  assert.equal(verdict.reason, 'LOW_CONFIDENCE');
  const edge = evaluateGate(gate({ ai: { ...AI_OK, confidence: 0.62 } }));
  assert.equal(edge.status, 'EXECUTED', '恰好等于门槛应当放行');
});

test('feed_status=HALT → FEED_STALE；reconcile_status=DIRTY → RECONCILE_DIRTY', () => {
  assert.equal(evaluateGate(gate({ health: { feedStatus: 'HALT_NEW_ENTRIES', reconcileStatus: 'CLEAN' } })).reason, 'FEED_STALE');
  assert.equal(evaluateGate(gate({ health: { feedStatus: 'HEALTHY', reconcileStatus: 'DIRTY' } })).reason, 'RECONCILE_DIRTY');
});

test('人工暂停 → MANUAL_PAUSED，优先于行情健康', () => {
  const verdict = evaluateGate(gate({ manualPause: true, health: { feedStatus: 'HEALTHY', reconcileStatus: 'CLEAN' } }));
  assert.equal(verdict.status, 'REJECTED_BY_RISK');
  assert.equal(verdict.reason, 'MANUAL_PAUSED');
});

test('Kill Switch 锁定 → KILL_SWITCH_ACTIVE；真实回撤仍用 GLOBAL_DRAWDOWN_LIMIT', () => {
  const killed = evaluateGate(gate({ risk: { ...RISK, globalKilled: true, tripReason: 'KILL_SWITCH' } }));
  assert.equal(killed.reason, 'KILL_SWITCH_ACTIVE');
  const drawdown = evaluateGate(gate({ risk: { ...RISK, globalKilled: true, tripReason: 'MAX_TOTAL_DRAWDOWN' } }));
  assert.equal(drawdown.reason, 'GLOBAL_DRAWDOWN_LIMIT');
});

test('当日亏损 10 USDT（5%）→ DAILY_LOSS_LIMIT', () => {
  const verdict = evaluateGate(gate({ risk: { ...RISK, dayLossUsd: -10, realizedPnlUsd: -10 } }));
  assert.equal(verdict.reason, 'DAILY_LOSS_LIMIT');
  const justUnder = evaluateGate(gate({ risk: { ...RISK, dayLossUsd: -9.99, realizedPnlUsd: -9.99 } }));
  assert.equal(justUnder.status, 'EXECUTED');
});

test('总回撤 40 USDT（20%）→ GLOBAL_DRAWDOWN_LIMIT', () => {
  const verdict = evaluateGate(gate({ risk: { ...RISK, equityUsd: 160, drawdownUsd: 40 } }));
  assert.equal(verdict.reason, 'GLOBAL_DRAWDOWN_LIMIT');
  const flagged = evaluateGate(gate({ risk: { ...RISK, globalKilled: true } }));
  assert.equal(flagged.reason, 'GLOBAL_DRAWDOWN_LIMIT');
});

test('连亏冷静期 → COOLDOWN_AFTER_LOSSES', () => {
  const verdict = evaluateGate(gate({ risk: { ...RISK, consecutiveLosses: 3, cooldownUntilMs: 1_764_400_000_001 } }));
  assert.equal(verdict.reason, 'COOLDOWN_AFTER_LOSSES');
});

test('已有 1 笔持仓 → MAX_CONCURRENT_POSITIONS', () => {
  const verdict = evaluateGate(gate({ risk: { ...RISK, openPositions: 1 } }));
  assert.equal(verdict.reason, 'MAX_CONCURRENT_POSITIONS');
});

test('止损锚定：LONG 止损必须在入场中轴与标记价下方', () => {
  const bad = evaluateGate(gate({ planStopLoss: 3500 }));
  assert.equal(bad.reason, 'INVALID_STOP_ANCHOR');
  const badShort = evaluateGate(gate({ planDirection: 'SHORT', ai: { ...AI_OK, action: 'SHORT' }, planStopLoss: 3400 }));
  assert.equal(badShort.reason, 'INVALID_STOP_ANCHOR');
});

test('追高偏离门：盘口距入场区间外沿 > min(0.25·ATR, 0.25·|E−SL|) → SKIPPED_CHASE_LIMIT', () => {
  assert.equal(entryDeviationBudget(32.8, 3475.25, 3408.34, LIMITS), 8.2);
  // 区间 [3473.5, 3477]，盘口 3490 → 距外沿 13 > 8.2
  const verdict = evaluateGate(gate({ markPrice: 3490 }));
  assert.equal(verdict.reason, 'SKIPPED_CHASE_LIMIT');
  assert.match(verdict.detail, /预算 8\.2/);
});

test('偏离门修订：盘口在入场区间内时距离恒为 0（不会因为离中轴远而被误杀）', () => {
  assert.equal(entryZoneDeviation(3400, 3500, 3472.21), 0);
  assert.equal(entryZoneDeviation(3400, 3500, 3520), 20);
  assert.equal(entryZoneDeviation(3400, 3500, 3380), 20);
  // 旧口径 |3472.21 − 3450| = 22.21 会被拦；新口径区间内 = 0，应当放行
  const verdict = evaluateGate(
    gate({ planEntryMid: 3450, planEntryLow: 3400, planEntryHigh: 3500, markPrice: 3472.21, planTp1: 3570 }),
  );
  assert.equal(verdict.status, 'EXECUTED');
});

test('偏离门修订：区间外但未超预算 → 放行', () => {
  const verdict = evaluateGate(gate({ markPrice: 3482, planTp1: 3590 }));
  assert.equal(verdict.status, 'EXECUTED', '外沿 5 < 预算 8.2，应当放行');
});

test('实时 RR 门：盘口算出的 RR_TP1 < 1.0 → LOW_RR_LIVE', () => {
  assert.equal(liveRiskReward(100, 90, 110), 1.0);
  // (3530 − 3472.21) / (3472.21 − 3408.34) ≈ 0.905 < 1.0
  const verdict = evaluateGate(gate({ planTp1: 3530 }));
  assert.equal(verdict.status, 'REJECTED_BY_RISK');
  assert.equal(verdict.reason, 'LOW_RR_LIVE');
  const edge = evaluateGate(gate({ planTp1: 3540 })); // RR≈1.06，新门槛下放行
  assert.equal(edge.status, 'EXECUTED');
  const strong = evaluateGate(gate({ planTp1: 3605 })); // 2.08 倍止损距离
  assert.equal(strong.status, 'EXECUTED');
});

test('算仓失败（minNotional）→ REJECTED_BY_RISK 且 reason 为 sizer 的码', () => {
  const verdict = evaluateGate(gate({ size: () => sizing({ filters: { ...FILTERS, minNotional: 200 } }) }));
  assert.equal(verdict.status, 'REJECTED_BY_RISK');
  assert.equal(verdict.reason, 'BELOW_MIN_NOTIONAL');
  assert.ok(verdict.codes.includes('BELOW_MIN_NOTIONAL'));
});

test('net-rr-gate：毛 RR 1.094、往返成本 16 bps（净 RR < 1.0）被 LOW_RR_LIVE 拒绝，且限价模式下 markPrice 穿止损被 INVALID_STOP_ANCHOR 拒绝', () => {
  // 毛 RR = 1.094 / 1.0 = 1.094；扣 16 bps 后净 RR ≈ 0.805 < 1.0
  const rr = netRiskReward(100, 99, 101.094, 0.0016);
  assert.ok(rr < 1.0 && rr > 0.75, `期望净 RR 在 0.75~1.0 之间，实际 ${rr}`);

  const solLike = evaluateGate(
    gate({
      planEntryMid: 100,
      planEntryLow: 99.5,
      planEntryHigh: 100.5,
      planStopLoss: 99,
      planTp1: 101.094,
      markPrice: 100,
      atr14: 1.5,
      roundTripCostPct: 0.0016,
      tickSize: 0.01,
      size: (stopPrice) => sizing({ markPrice: 100, stopPrice }),
    }),
  );
  assert.equal(solLike.status, 'REJECTED_BY_RISK');
  assert.equal(solLike.reason, 'LOW_RR_LIVE');

  // 限价模式下，即使 plannedEntryPrice 在止损上方，若真实盘口 markPrice 已低于止损，必须被 INVALID_STOP_ANCHOR 拦截
  const brokenMark = evaluateGate(
    gate({
      planDirection: 'LONG',
      planEntryMid: 100,
      planEntryLow: 99.5,
      planEntryHigh: 100.5,
      planStopLoss: 99,
      planTp1: 105,
      markPrice: 98.5,
      plannedEntryPrice: 100,
      roundTripCostPct: 0.0016,
      tickSize: 0.01,
    }),
  );
  assert.equal(brokenMark.status, 'REJECTED_BY_RISK');
  assert.equal(brokenMark.reason, 'INVALID_STOP_ANCHOR');

  // 限价模式下，若真实盘口 markPrice 在入场区上方等待回踩且止损/净 RR 均合法，应当放行
  const validLimit = evaluateGate(
    gate({
      planDirection: 'LONG',
      planEntryMid: 100,
      planEntryLow: 99.5,
      planEntryHigh: 100.5,
      planStopLoss: 96,
      planTp1: 106,
      markPrice: 105,
      plannedEntryPrice: 100,
      atr14: 2,
      roundTripCostPct: 0.0016,
      tickSize: 0.01,
      size: (stopPrice) => sizing({ markPrice: 100, stopPrice }),
    }),
  );
  assert.equal(validLimit.status, 'EXECUTED', validLimit.detail);
});

test('RiskLedger：当日亏损达 5% 即熔断，连亏 3 笔进冷静期', () => {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db);
  const now = 1_764_400_000_000;
  const ledger = new RiskLedger(db, {
    initialEquityUsd: 200,
    maxDailyLossPct: 0.05,
    maxTotalDrawdownPct: 0.2,
    maxConsecutiveLosses: 3,
    cooldownHours: 4,
    now: () => now,
  });
  ledger.ensureDay(now, 200);
  ledger.recordClosedTrade({ pnlUsd: -9.5, equityUsd: 190.5 }, now);
  let snapshot = ledger.snapshot({ equityUsd: 190.5, unrealizedPnlUsd: 0, openPositions: 0 }, now);
  assert.equal(snapshot.dailyTripped, false);
  ledger.recordClosedTrade({ pnlUsd: -0.6, equityUsd: 189.9 }, now);
  snapshot = ledger.snapshot({ equityUsd: 189.9, unrealizedPnlUsd: 0, openPositions: 0 }, now);
  assert.equal(snapshot.dailyTripped, true, '累计亏损 10.1 ≥ 10 应熔断');
  assert.equal(snapshot.consecutiveLosses, 2);

  const verdict = evaluateGate(gate({ risk: snapshot, limits: LIMITS }));
  assert.equal(verdict.reason, 'DAILY_LOSS_LIMIT');

  ledger.recordClosedTrade({ pnlUsd: -1, equityUsd: 188.9 }, now);
  const third = ledger.snapshot({ equityUsd: 188.9, unrealizedPnlUsd: 0, openPositions: 0 }, now);
  assert.equal(third.consecutiveLosses, 3);
  assert.equal(third.cooldownUntilMs, now + 4 * 3_600_000, '3 连亏后进入 4h 冷静期');
  db.close();
});

test('RiskLedger：回撤 20% 触发永久停机，且不会因为次日而自动解锁', () => {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db);
  const now = 1_764_400_000_000;
  const ledger = new RiskLedger(db, {
    initialEquityUsd: 200,
    maxDailyLossPct: 0.05,
    maxTotalDrawdownPct: 0.2,
    maxConsecutiveLosses: 3,
    cooldownHours: 4,
    now: () => now,
  });
  ledger.ensureDay(now, 200);
  ledger.recordClosedTrade({ pnlUsd: -41, equityUsd: 159 }, now);
  const snapshot = ledger.snapshot({ equityUsd: 159, unrealizedPnlUsd: 0, openPositions: 0 }, now);
  assert.equal(snapshot.globalKilled, true);
  const nextDay = now + 86_400_000;
  const next = ledger.ensureDay(nextDay, 159);
  assert.equal(next.global_killed, 1, '永久停机必须跨日保留');
  assert.equal(ledger.snapshot({ equityUsd: 159, unrealizedPnlUsd: 0, openPositions: 0 }, nextDay).globalKilled, true);
  ledger.unlock(nextDay);
  assert.equal(ledger.snapshot({ equityUsd: 200, unrealizedPnlUsd: 0, openPositions: 0 }, nextDay).globalKilled, false);
  db.close();
});

test('RiskLedger：跨日继承连亏与冷静期', () => {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db);
  const day1 = 1_764_400_000_000;
  const ledger = new RiskLedger(db, {
    initialEquityUsd: 200,
    maxDailyLossPct: 0.05,
    maxTotalDrawdownPct: 0.2,
    maxConsecutiveLosses: 3,
    cooldownHours: 4,
    now: () => day1,
  });
  ledger.ensureDay(day1, 200);
  ledger.recordClosedTrade({ pnlUsd: -1, equityUsd: 199 }, day1);
  ledger.recordClosedTrade({ pnlUsd: -1, equityUsd: 198 }, day1);
  ledger.recordClosedTrade({ pnlUsd: -1, equityUsd: 197 }, day1);
  const day2 = day1 + 86_400_000;
  const row = ledger.ensureDay(day2, 197);
  assert.equal(row.consecutive_losses, 3);
  assert.ok(row.cooldown_until_ms > day1);
  db.close();
});
