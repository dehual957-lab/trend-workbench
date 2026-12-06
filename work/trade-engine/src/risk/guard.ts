/**
 * 独立硬风控（契约 §四 4.1 + 4.2）—— AI 无权覆盖。
 *
 * 两道东西在这里：
 *   1. evaluateGate()：单一入口，按固定顺序把「AI 输出 + 引擎健康 + 风控水位 + 算仓结果」
 *      裁决成四种 final_gate_status 之一（EXECUTED / VETOED_BY_AI / REJECTED_BY_RISK /
 *      AI_FALLBACK_HOLD）。任何一条硬约束命中都只能落到 REJECTED_BY_RISK。
 *   2. RiskLedger：risk_daily_state 的读写器（当日已实现盈亏、连续亏损、冷静期、
 *      当日熔断、全局永久停机水位）。
 *
 * 顺序刻意如此：先看 AI 是否给出可执行指令（AI 层面否决最便宜），
 * 再逐条过硬约束（健康 → 水位 → 并发 → 止损锚定 → 追高偏离 → 算仓）。
 */
import type { Db } from '../db/client.ts';
import type { AiDecision } from '../ai/schema.ts';
import {
  roundStopForSide,
  roundTargetForSide,
  type SizeResult,
  type SymbolFilters,
} from './position-sizer.ts';

export const FINAL_GATE_STATUSES = [
  'EXECUTED',
  'VETOED_BY_AI',
  'REJECTED_BY_RISK',
  'AI_FALLBACK_HOLD',
] as const;
export type FinalGateStatus = (typeof FINAL_GATE_STATUSES)[number];

export function isFinalGateStatus(value: unknown): value is FinalGateStatus {
  return typeof value === 'string' && (FINAL_GATE_STATUSES as readonly string[]).includes(value);
}

export const GATE_REASON_CODES = [
  'AI_FALLBACK',
  'AI_VETO_HOLD',
  'DIRECTION_CONFLICT',
  'LOW_CONFIDENCE',
  'MANUAL_PAUSED',
  'KILL_SWITCH_ACTIVE',
  'FEED_STALE',
  'RECONCILE_DIRTY',
  'DAILY_LOSS_LIMIT',
  'GLOBAL_DRAWDOWN_LIMIT',
  'COOLDOWN_AFTER_LOSSES',
  'MAX_CONCURRENT_POSITIONS',
  'INVALID_STOP_ANCHOR',
  'SKIPPED_CHASE_LIMIT',
  'LOW_RR_LIVE',
  'BELOW_MIN_NOTIONAL',
  'INVALID_SYMBOL_FILTERS',
  'INVALID_MARK_PRICE',
  'INVALID_STOP_PRICE',
  'POOL_SLOT_FULL',
  'POOL_ENTRIES_DISABLED',
  'POOL_MEMBERSHIP_DRIFT',
  'GLOBAL_SAME_DIRECTION_CAP',
  'GLOBAL_NOTIONAL_CAP',
  'OPEN_RISK_CAP',
  'INSUFFICIENT_MARGIN_BUFFER',
  'DEGRADE_RED_BLOCKED',
  'MTM_SAMPLE_STALE',
  'SKIPPED_STALE_SIGNAL',
  'LIQUIDATION_TOO_CLOSE',
  'LEVERAGE_MISMATCH',
] as const;
export type GateReasonCode = (typeof GATE_REASON_CODES)[number];

export interface HealthState {
  feedStatus: 'HEALTHY' | 'HALT_NEW_ENTRIES';
  reconcileStatus: 'CLEAN' | 'DIRTY';
}

export interface RiskSnapshot {
  tradeDateUtc: string;
  initialEquityUsd: number;
  startEquityUsd: number;
  peakEquityUsd: number;
  equityUsd: number;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  dayLossUsd: number;
  drawdownUsd: number;
  consecutiveLosses: number;
  cooldownUntilMs: number;
  dailyTripped: boolean;
  globalKilled: boolean;
  tripReason: string | null;
  openPositions: number;
}

export interface GateLimits {
  minConfidence: number;
  maxConcurrentPositions: number;
  maxDailyLossPct: number;
  maxTotalDrawdownPct: number;
  entryDeviationAtrMultiplier: number;
  entryDeviationStopMultiplier: number;
}

export interface GateInput {
  nowMs: number;
  planDirection: 'LONG' | 'SHORT';
  planEntryMid: number;
  /** 工作台入场区间；追高门按「盘口到区间外沿的距离」判定（区间内 = 0） */
  planEntryLow: number;
  planEntryHigh: number;
  planStopLoss: number;
  planTp1: number;
  markPrice: number;
  /** 限价模式下计划入场价（缺省按 markPrice 处理）；不得替代 markPrice 做盘口止损锚定校验。 */
  plannedEntryPrice?: number;
  /** 往返交易成本率（含双边手续费与滑点，缺省 0）。 */
  roundTripCostPct?: number;
  /** 交易所价格最小跳动（传入时先按保守方向规整止损与止盈，再算净 RR 并作为最终止损返回）。 */
  tickSize?: number;
  atr14: number;
  ai: AiDecision;
  aiFallback: boolean;
  /** 默认 AI_VETO；PLAN_FIRST 时 AI 只是顾问，不参与否决。 */
  policy?: 'AI_VETO' | 'PLAN_FIRST';
  /** 人工暂停：独立于行情健康，避免暂停被误记为 FEED_STALE。 */
  manualPause?: boolean;
  health: HealthState;
  risk: RiskSnapshot;
  limits: GateLimits;
  /** 由调用方注入算仓函数：只有在方向/止损锚定都通过后才会被调用。 */
  size: (stopPrice: number) => SizeResult;
}

export interface GateCheckRecord {
  gate: string;
  passed: boolean;
  actual: unknown;
  limit: unknown;
  note?: string;
}

export interface GateVerdict {
  status: FinalGateStatus;
  reason: GateReasonCode | null;
  detail: string;
  codes: GateReasonCode[];
  sizing: SizeResult | null;
  /** 供执行层直接使用的最终止损（当前严格等于工作台结构止损） */
  stopPrice: number | null;
  /** 逐道风控门禁实值与阈值留痕（仅用于日志回溯，不影响裁决逻辑） */
  checks?: GateCheckRecord[];
}

interface RejectDetail {
  code: GateReasonCode;
  detail: string;
  status: FinalGateStatus;
}

function reject(status: FinalGateStatus, code: GateReasonCode, detail: string): RejectDetail {
  return { status, code, detail };
}

/**
 * 追踪门（契约 §四 4.1 maxEntryDeviationRule 的 Stage 1.5 修订）：
 *   只在**盘口跑到入场区间之外**时才算偏离，区间内一律为 0：
 *     d = mark > entryHigh ? mark − entryHigh : mark < entryLow ? entryLow − mark : 0
 *     d > min(0.25·ATR14, 0.25·|E − SL|) → SKIPPED_CHASE_LIMIT
 * 旧实现用 |mark − 入场中轴|，区间内正常波动也会被误杀。
 */
export function entryZoneDeviation(entryLow: number, entryHigh: number, markPrice: number): number {
  const low = Math.min(entryLow, entryHigh);
  const high = Math.max(entryLow, entryHigh);
  if (!Number.isFinite(low) || !Number.isFinite(high) || !Number.isFinite(markPrice)) return Number.POSITIVE_INFINITY;
  if (!(low > 0) || !(high > 0)) return Number.POSITIVE_INFINITY;
  if (markPrice > high) return markPrice - high;
  if (markPrice < low) return low - markPrice;
  return 0;
}

export function entryDeviationBudget(atr14: number, planEntryMid: number, planStopLoss: number, input: GateLimits): number {
  const atrBudget = input.entryDeviationAtrMultiplier * Math.abs(atr14);
  const stopBudget = input.entryDeviationStopMultiplier * Math.abs(planEntryMid - planStopLoss);
  const budgets = [atrBudget, stopBudget].filter((value) => Number.isFinite(value) && value > 0);
  return budgets.length === 0 ? 0 : Math.min(...budgets);
}

/** 实时盘口下的实际 TP1 盈亏比：(TP1 − mark) / (mark − SL)，方向取绝对值。 */
export function liveRiskReward(markPrice: number, stopPrice: number, tp1: number): number {
  const risk = Math.abs(markPrice - stopPrice);
  if (!(risk > 0) || !Number.isFinite(tp1)) return 0;
  return Math.abs(tp1 - markPrice) / risk;
}

/** 扣完双边手续费与滑点后的净盈亏比。 */
export function netRiskReward(entryPrice: number, stopPrice: number, tp1: number, roundTripCostPct: number): number {
  if (!Number.isFinite(entryPrice) || !(entryPrice > 0) || !Number.isFinite(stopPrice) || !Number.isFinite(tp1)) {
    return 0;
  }
  const costPct = Number.isFinite(roundTripCostPct) && roundTripCostPct > 0 ? roundTripCostPct : 0;
  const cost = entryPrice * costPct;
  const reward = Math.abs(tp1 - entryPrice) - cost;
  const risk = Math.abs(entryPrice - stopPrice) + cost;
  return risk > 0 && reward > 0 ? reward / risk : 0;
}

/** 实时盘口净 RR_TP1 的硬门槛：扣完双边成本后仍必须 ≥ 1.0。 */
export const MIN_LIVE_RR_TP1 = 1.0;

export function evaluateGate(input: GateInput): GateVerdict {
  const codes: GateReasonCode[] = [];
  const checks: GateCheckRecord[] = [];
  const recordCheck = (gate: string, passed: boolean, actual: unknown, limit: unknown, note?: string) => {
    checks.push(note === undefined ? { gate, passed, actual, limit } : { gate, passed, actual, limit, note });
  };
  const collected = (detail: RejectDetail): GateVerdict => {
    codes.push(detail.code);
    return { status: detail.status, reason: detail.code, detail: detail.detail, codes, sizing: null, stopPrice: null, checks };
  };

  // ── 1. AI 层（仅 AI_VETO；PLAN_FIRST 下 AI 是异步顾问，不参与裁决）────
  const aiVeto = (input.policy ?? 'AI_VETO') === 'AI_VETO';
  if (aiVeto) {
    if (input.aiFallback) {
      recordCheck('AI_FALLBACK', false, true, false);
      return collected(reject('AI_FALLBACK_HOLD', 'AI_FALLBACK', 'DeepSeek 调用失败/输出非法，强制降级 HOLD'));
    }
    if (input.ai.action === 'HOLD') {
      recordCheck('AI_ACTION', false, 'HOLD', input.planDirection);
      return collected(reject('VETOED_BY_AI', 'AI_VETO_HOLD', `AI 主动否决（confidence=${input.ai.confidence}）`));
    }
    const aiDirection = input.ai.action === 'LONG' ? 'LONG' : 'SHORT';
    if (aiDirection !== input.planDirection) {
      recordCheck('DIRECTION_CONFLICT', false, aiDirection, input.planDirection);
      return collected(
        reject(
          'REJECTED_BY_RISK',
          'DIRECTION_CONFLICT',
          `AI 输出 ${aiDirection} 与工作台候选计划 ${input.planDirection} 相反（禁止反向瞎猜）`,
        ),
      );
    }
    if (!(input.ai.confidence >= input.limits.minConfidence)) {
      recordCheck('MIN_CONFIDENCE', false, input.ai.confidence, input.limits.minConfidence);
      return collected(
        reject(
          'REJECTED_BY_RISK',
          'LOW_CONFIDENCE',
          `confidence ${input.ai.confidence} < 门槛 ${input.limits.minConfidence}`,
        ),
      );
    }
    recordCheck('AI_VETO_LAYER', true, { action: aiDirection, confidence: input.ai.confidence }, { minConfidence: input.limits.minConfidence });
  }

  // ── 2. 人工暂停 / 熔断锁定 / 引擎健康 ─────────────────────────────
  if (input.manualPause) {
    recordCheck('MANUAL_PAUSE', false, true, false);
    return collected(reject('REJECTED_BY_RISK', 'MANUAL_PAUSED', '人工暂停：只监控持仓与保护单，禁止开新仓'));
  }
  recordCheck('MANUAL_PAUSE', true, false, false);
  if (input.risk.globalKilled) {
    // tripReason 为 MAX_TOTAL_DRAWDOWN 或空时沿用旧语义；人工 Kill 写 KILL_SWITCH。
    const drawdownKill = input.risk.tripReason === 'MAX_TOTAL_DRAWDOWN' || input.risk.tripReason === null;
    recordCheck('GLOBAL_KILL', false, input.risk.tripReason ?? 'GLOBAL_KILLED', false);
    return collected(
      reject(
        'REJECTED_BY_RISK',
        drawdownKill ? 'GLOBAL_DRAWDOWN_LIMIT' : 'KILL_SWITCH_ACTIVE',
        drawdownKill
          ? `总回撤 ${input.risk.drawdownUsd.toFixed(2)} USDT 触及永久停机线，须人工复核解锁`
          : `Kill Switch 已锁定：${input.risk.tripReason ?? '人工熔断'}，须人工复核解锁`,
      ),
    );
  }
  recordCheck('GLOBAL_KILL', true, false, false);
  if (input.health.feedStatus !== 'HEALTHY') {
    recordCheck('FEED_HEALTH', false, input.health.feedStatus, 'HEALTHY');
    codes.push('FEED_STALE');
    return collected(reject('REJECTED_BY_RISK', 'FEED_STALE', '行情新鲜度熔断：feed_status=HALT_NEW_ENTRIES'));
  }
  recordCheck('FEED_HEALTH', true, input.health.feedStatus, 'HEALTHY');
  if (input.health.reconcileStatus !== 'CLEAN') {
    recordCheck('RECONCILE_HEALTH', false, input.health.reconcileStatus, 'CLEAN');
    codes.push('RECONCILE_DIRTY');
    return collected(reject('REJECTED_BY_RISK', 'RECONCILE_DIRTY', '启动对账未清零：reconcile_status=DIRTY'));
  }
  recordCheck('RECONCILE_HEALTH', true, input.health.reconcileStatus, 'CLEAN');

  // ── 3. 水位闸门 ─────────────────────────────────────────────────────
  const { risk, limits } = input;
  const dailyLimitUsd = risk.startEquityUsd * limits.maxDailyLossPct;
  if (risk.dailyTripped || (Number.isFinite(dailyLimitUsd) && dailyLimitUsd > 0 && risk.dayLossUsd <= -dailyLimitUsd)) {
    recordCheck('DAILY_LOSS_LIMIT', false, Number(risk.dayLossUsd.toFixed(4)), -Number(dailyLimitUsd.toFixed(4)));
    codes.push('DAILY_LOSS_LIMIT');
    return collected(
      reject(
        'REJECTED_BY_RISK',
        'DAILY_LOSS_LIMIT',
        `当日亏损 ${risk.dayLossUsd.toFixed(2)} USDT 触及上限 ${dailyLimitUsd.toFixed(2)} USDT`,
      ),
    );
  }
  recordCheck('DAILY_LOSS_LIMIT', true, Number(risk.dayLossUsd.toFixed(4)), -Number(dailyLimitUsd.toFixed(4)));
  const drawdownAnchorUsd = Math.max(risk.initialEquityUsd, risk.peakEquityUsd);
  const drawdownLimitUsd = drawdownAnchorUsd * limits.maxTotalDrawdownPct;
  if (Number.isFinite(drawdownLimitUsd) && drawdownLimitUsd > 0 && risk.drawdownUsd >= drawdownLimitUsd) {
    recordCheck('GLOBAL_DRAWDOWN_LIMIT', false, Number(risk.drawdownUsd.toFixed(4)), Number(drawdownLimitUsd.toFixed(4)));
    codes.push('GLOBAL_DRAWDOWN_LIMIT');
    return collected(
      reject(
        'REJECTED_BY_RISK',
        'GLOBAL_DRAWDOWN_LIMIT',
        `总回撤 ${risk.drawdownUsd.toFixed(2)} USDT ≥ 永久停机线 ${drawdownLimitUsd.toFixed(2)} USDT（基准 ${drawdownAnchorUsd.toFixed(2)}），须人工复核解锁`,
      ),
    );
  }
  recordCheck('GLOBAL_DRAWDOWN_LIMIT', true, Number(risk.drawdownUsd.toFixed(4)), Number(drawdownLimitUsd.toFixed(4)));
  if (risk.cooldownUntilMs > input.nowMs) {
    recordCheck('LOSS_COOLDOWN', false, risk.cooldownUntilMs, input.nowMs);
    codes.push('COOLDOWN_AFTER_LOSSES');
    return collected(
      reject(
        'REJECTED_BY_RISK',
        'COOLDOWN_AFTER_LOSSES',
        `${risk.consecutiveLosses} 连亏后冷静期至 ${new Date(risk.cooldownUntilMs).toISOString()}`,
      ),
    );
  }
  recordCheck('LOSS_COOLDOWN', true, risk.consecutiveLosses, 'not cooling');
  if (risk.openPositions >= limits.maxConcurrentPositions) {
    recordCheck('MAX_CONCURRENT_POSITIONS', false, risk.openPositions, limits.maxConcurrentPositions);
    codes.push('MAX_CONCURRENT_POSITIONS');
    return collected(
      reject(
        'REJECTED_BY_RISK',
        'MAX_CONCURRENT_POSITIONS',
        `已有 ${risk.openPositions} 笔持仓（上限 ${limits.maxConcurrentPositions}）`,
      ),
    );
  }
  recordCheck('MAX_CONCURRENT_POSITIONS', true, risk.openPositions, limits.maxConcurrentPositions);

  // ── 4. 止损锚定（AI 只能在更保守范围内收紧或沿用）─────────────────
  if (!Number.isFinite(input.markPrice) || !(input.markPrice > 0)) {
    recordCheck('STOP_ANCHOR', false, input.markPrice, '> 0');
    return collected(reject('REJECTED_BY_RISK', 'INVALID_MARK_PRICE', `盘口参考价非法: ${String(input.markPrice)}`));
  }
  const hasPlannedEntry = input.plannedEntryPrice !== undefined;
  const plannedEntry = input.plannedEntryPrice ?? input.markPrice;
  if (!Number.isFinite(plannedEntry) || !(plannedEntry > 0)) {
    recordCheck('STOP_ANCHOR', false, plannedEntry, '> 0');
    return collected(reject('REJECTED_BY_RISK', 'INVALID_MARK_PRICE', `计划入场价非法: ${String(input.plannedEntryPrice)}`));
  }
  if (!Number.isFinite(input.planStopLoss) || !(input.planStopLoss > 0)) {
    recordCheck('STOP_ANCHOR', false, input.planStopLoss, '> 0');
    return collected(reject('REJECTED_BY_RISK', 'INVALID_STOP_ANCHOR', `工作台止损位非法: ${String(input.planStopLoss)}`));
  }
  const hasTickSize = input.tickSize !== undefined && Number.isFinite(input.tickSize) && input.tickSize > 0;
  const stop = hasTickSize ? roundStopForSide(input.planDirection, input.planStopLoss, input.tickSize!) : input.planStopLoss;
  const tp1 = hasTickSize ? roundTargetForSide(input.planDirection, input.planTp1, input.tickSize!) : input.planTp1;
  if (!Number.isFinite(stop) || !(stop > 0)) {
    recordCheck('STOP_ANCHOR', false, stop, '> 0');
    return collected(reject('REJECTED_BY_RISK', 'INVALID_STOP_ANCHOR', `规整后止损位非法: ${String(stop)}`));
  }
  if (input.planDirection === 'LONG') {
    if (!(stop < Math.min(input.planEntryMid, input.markPrice, plannedEntry))) {
      recordCheck('STOP_ANCHOR', false, stop, `< ${Math.min(input.planEntryMid, input.markPrice, plannedEntry)}`);
      return collected(
        reject(
          'REJECTED_BY_RISK',
          'INVALID_STOP_ANCHOR',
          `LONG 止损 ${stop} 必须低于入场中轴 ${input.planEntryMid}、盘口价 ${input.markPrice} 与计划入场 ${plannedEntry}`,
        ),
      );
    }
  } else if (!(stop > Math.max(input.planEntryMid, input.markPrice, plannedEntry))) {
    recordCheck('STOP_ANCHOR', false, stop, `> ${Math.max(input.planEntryMid, input.markPrice, plannedEntry)}`);
    return collected(
      reject(
        'REJECTED_BY_RISK',
        'INVALID_STOP_ANCHOR',
        `SHORT 止损 ${stop} 必须高于入场中轴 ${input.planEntryMid}、盘口价 ${input.markPrice} 与计划入场 ${plannedEntry}`,
      ),
    );
  }
  recordCheck('STOP_ANCHOR', true, stop, { markPrice: input.markPrice, planEntryMid: input.planEntryMid, tickSize: input.tickSize ?? null });

  // ── 5. 追高偏离门 + 扣费后净 RR 门 ─────────────────────────────────
  const low = Math.min(input.planEntryLow, input.planEntryHigh);
  const high = Math.max(input.planEntryLow, input.planEntryHigh);
  const isPointEntry = Math.abs(high - low) <= 1e-12;
  const pointChaseDeviation = (price: number) =>
    input.planDirection === 'LONG' ? Math.max(0, price - high) : Math.max(0, low - price);
  const deviation = hasPlannedEntry
    ? Math.max(
        isPointEntry ? pointChaseDeviation(plannedEntry) : entryZoneDeviation(low, high, plannedEntry),
        input.planDirection === 'LONG'
          ? input.markPrice < low
            ? low - input.markPrice
            : 0
          : input.markPrice > high
            ? input.markPrice - high
            : 0,
      )
    : isPointEntry
      ? pointChaseDeviation(input.markPrice)
      : entryZoneDeviation(low, high, input.markPrice);
  const budget = entryDeviationBudget(input.atr14, input.planEntryMid, stop, limits);
  if (budget > 0 && deviation > budget) {
    recordCheck('CHASE_LIMIT', false, Number(deviation.toFixed(6)), Number(budget.toFixed(6)));
    return collected(
      reject(
        'REJECTED_BY_RISK',
        'SKIPPED_CHASE_LIMIT',
        `盘口距入场区间 [${input.planEntryLow}, ${input.planEntryHigh}] 外沿 ${deviation.toFixed(6)} > 预算 ${budget.toFixed(6)}（min(0.25·ATR14, 0.25·|E−SL|)）`,
      ),
    );
  }
  recordCheck('CHASE_LIMIT', true, Number(deviation.toFixed(6)), Number(budget.toFixed(6)));
  const rrEntry = plannedEntry;
  const roundTripCostPct = input.roundTripCostPct ?? 0;
  const validTargetSide = input.planDirection === 'LONG' ? tp1 > rrEntry : tp1 < rrEntry;
  const liveRr = validTargetSide ? netRiskReward(rrEntry, stop, tp1, roundTripCostPct) : 0;
  if (!(liveRr >= MIN_LIVE_RR_TP1)) {
    recordCheck('NET_RR_TP1', false, Number(liveRr.toFixed(3)), MIN_LIVE_RR_TP1);
    return collected(
      reject(
        'REJECTED_BY_RISK',
        'LOW_RR_LIVE',
        `扣费后净 RR_TP1=${liveRr.toFixed(3)} < 门槛 ${MIN_LIVE_RR_TP1}（entry=${rrEntry} SL=${stop} TP1=${tp1} cost=${roundTripCostPct}）`,
      ),
    );
  }
  recordCheck('NET_RR_TP1', true, Number(liveRr.toFixed(3)), MIN_LIVE_RR_TP1);

  // ── 6. 算仓（minNotional 铁律在这里落地）───────────────────────────
  const sizing = input.size(stop);
  if (!sizing.ok) {
    recordCheck('POSITION_SIZING', false, sizing.reason, sizing.detail.message);
    codes.push(sizing.reason === 'BELOW_MIN_NOTIONAL' ? 'BELOW_MIN_NOTIONAL' : sizing.reason);
    return {
      status: 'REJECTED_BY_RISK',
      reason: sizing.reason,
      detail: sizing.detail.message,
      codes,
      sizing,
      stopPrice: stop,
      checks,
    };
  }
  recordCheck('POSITION_SIZING', true, { qty: sizing.qty, notionalUsd: Number(sizing.notionalUsd.toFixed(2)), riskUsd: Number(sizing.riskUsd.toFixed(2)) }, 'ok');

  return {
    status: 'EXECUTED',
    reason: null,
    detail: `通过全部硬约束：qty=${sizing.qty} notional=${sizing.notionalUsd.toFixed(2)} risk=${sizing.riskUsd.toFixed(2)}`,
    codes,
    sizing,
    stopPrice: stop,
    checks,
  };
}

// ══════════════════════════════════════════════════════════════════════
// RiskLedger —— risk_daily_state 的读写器
// ══════════════════════════════════════════════════════════════════════

export interface DailyRiskRow {
  trade_date_utc: string;
  start_equity_usd: number;
  peak_equity_usd: number;
  realized_pnl_usd: number;
  consecutive_losses: number;
  cooldown_until_ms: number;
  daily_tripped: number;
  global_killed: number;
  trip_reason: string | null;
  updated_at_ms: number;
}

export interface RiskLedgerOptions {
  initialEquityUsd: number;
  /** 可选：启用虚拟预算硬上限模式时（如 600U），用于防止存量历史库首日行高于预算上限导致误熔断。 */
  equityCapUsd?: number | null;
  maxDailyLossPct: number;
  maxTotalDrawdownPct: number;
  maxConsecutiveLosses: number;
  cooldownHours: number;
  now?: () => number;
}

export interface LedgerSnapshotInput {
  equityUsd: number;
  unrealizedPnlUsd: number;
  openPositions: number;
}

export interface ClosedTradeInput {
  pnlUsd: number;
  equityUsd: number;
  reason?: string;
}

export interface BaselineCheck {
  ok: boolean;
  initialEquityUsd: number;
  realizedPnlUsd: number;
  realizedFeeUsd: number;
  expectedUsd: number;
  actualUsd: number;
  deviationUsd: number;
  toleranceUsd: number;
  message: string;
}

export function utcDateOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export class RiskLedger {
  private readonly db: Db;
  private readonly options: RiskLedgerOptions;

  constructor(db: Db, options: RiskLedgerOptions) {
    this.db = db;
    this.options = options;
  }

  private clock(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  /** 建当日行；跨日时继承连续亏损与冷静期（契约把这两个字段放在日表里，跨日不能丢）。 */
  ensureDay(nowMs = this.clock(), equityUsd = this.options.initialEquityUsd): DailyRiskRow {
    const date = utcDateOf(nowMs);
    const existing = this.getDay(date);
    if (existing) {
      const peak = Math.max(existing.peak_equity_usd, equityUsd);
      if (peak !== existing.peak_equity_usd) {
        this.db.run('UPDATE risk_daily_state SET peak_equity_usd = ?, updated_at_ms = ? WHERE trade_date_utc = ?', [
          peak,
          nowMs,
          date,
        ]);
      }
      return { ...existing, peak_equity_usd: peak };
    }
    const previous = this.db.get<DailyRiskRow>('SELECT * FROM risk_daily_state ORDER BY trade_date_utc DESC LIMIT 1');
    const consecutive = previous?.consecutive_losses ?? 0;
    const cooldown = previous ? Math.max(0, previous.cooldown_until_ms) : 0;
    const globalKilled = this.db.get<{ v: number }>('SELECT COALESCE(MAX(global_killed),0) AS v FROM risk_daily_state')?.v ?? 0;
    this.db.run(
      `INSERT INTO risk_daily_state
        (trade_date_utc, start_equity_usd, peak_equity_usd, realized_pnl_usd, consecutive_losses,
         cooldown_until_ms, daily_tripped, global_killed, trip_reason, updated_at_ms)
       VALUES (?,?,?,0,?,?,0,?,NULL,?)`,
      [date, equityUsd, equityUsd, consecutive, cooldown, globalKilled, nowMs],
    );
    return this.getDay(date)!;
  }

  getDay(date: string): DailyRiskRow | undefined {
    return this.db.get<DailyRiskRow>('SELECT * FROM risk_daily_state WHERE trade_date_utc = ?', [date]);
  }

  private firstDay(): DailyRiskRow | undefined {
    return this.db.get<DailyRiskRow>('SELECT * FROM risk_daily_state ORDER BY trade_date_utc ASC LIMIT 1');
  }

  initialEquityUsd(): number {
    const raw = this.firstDay()?.start_equity_usd ?? this.options.initialEquityUsd;
    const cap = this.options.equityCapUsd;
    if (cap !== null && cap !== undefined && cap > 0) {
      return Math.min(raw, cap);
    }
    return raw;
  }

  /** 全历史最高权益峰值（跨 UTC 日保留，防止盈利后从高点大幅回吐而不熔断）。 */
  globalPeakEquityUsd(): number {
    const cap = this.options.equityCapUsd;
    const rowsPeak = Number(
      this.db.get<{ v: number }>('SELECT COALESCE(MAX(peak_equity_usd), 0) AS v FROM risk_daily_state')?.v ?? 0,
    );
    const initial = this.initialEquityUsd();
    if (cap !== null && cap !== undefined && cap > 0) {
      // 忽略历史上超出虚拟子账户口径的旧大钱包峰值（未 rebase 前残留行），只采纳合理子账户行
      const rawFirst = this.firstDay()?.start_equity_usd ?? initial;
      if (rawFirst > cap * 1.05) {
        const subPeak = Number(
          this.db.get<{ v: number }>(
            'SELECT COALESCE(MAX(peak_equity_usd), 0) AS v FROM risk_daily_state WHERE start_equity_usd <= ?',
            [cap * 1.05],
          )?.v ?? 0,
        );
        return Math.max(initial, subPeak);
      }
    }
    return Math.max(initial, rowsPeak);
  }

  /** 是否已存在任意历史风控日行（供启动播种区分首次初始化与历史续跑）。 */
  hasHistory(): boolean {
    return this.firstDay() !== undefined;
  }

  /** 累计已在风控日表记账的已实现盈亏（用于预算硬上限模式下的虚拟子账户回撤核算）。 */
  cumulativeRealizedPnlUsd(): number {
    return Number(
      this.db.get<{ v: number }>('SELECT COALESCE(SUM(realized_pnl_usd),0) AS v FROM risk_daily_state')?.v ?? 0,
    );
  }

  /**
   * 策略绩效与回撤净值（绩效轨，彻底隔离外部划转与同账户非托管手工单）：
   *   - 设定 equityCapUsd（如 600U）时，严格按策略虚拟子账户账本核算：
   *     min(initialEquityUsd, equityCapUsd) + 累计已实现盈亏 + extraRealizedPnlUsd + 受管持仓未实现盈亏；
   *     不再对 rawEquityUsd 取 min，避免外部出金被误判为策略亏损并触发 20% 永久停机或污染次日基准。
   *   - 未设 equityCapUsd 时，返回剔除外部划转净额后的真实净值 rawEquityUsd - netExternalTransferUsd。
   */
  strategyNavUsd(
    rawEquityUsd: number,
    managedUnrealizedPnlUsd: number,
    equityCapUsd: number | null | undefined,
    extraRealizedPnlUsd = 0,
    netExternalTransferUsd = 0,
  ): number {
    if (equityCapUsd === null || equityCapUsd === undefined || !(equityCapUsd > 0)) {
      const transfer = Number.isFinite(netExternalTransferUsd) ? netExternalTransferUsd : 0;
      const adjusted = rawEquityUsd - transfer;
      return Number.isFinite(adjusted) ? Math.max(0, adjusted) : 0;
    }
    const base = Math.min(this.initialEquityUsd(), equityCapUsd);
    const unreal = Number.isFinite(managedUnrealizedPnlUsd) ? managedUnrealizedPnlUsd : 0;
    const extra = Number.isFinite(extraRealizedPnlUsd) ? extraRealizedPnlUsd : 0;
    const nav = base + this.cumulativeRealizedPnlUsd() + extra + unreal;
    return Number.isFinite(nav) ? Math.max(0, nav) : Math.max(0, base);
  }

  /**
   * 预算硬上限模式下的有效执行权益（仓位轨）：
   *   - 未设 equityCapUsd 时，直接返回交易所真实权益；
   *   - 设定 equityCapUsd（如 600U，而钱包有 1718U）时，保守取 min(rawEquityUsd, strategyNavUsd)，
   *     既避免把多余现金垫误算进仓位，又确保外部出金后绝不按虚高预算超额下单。
   */
  effectiveEquityUsd(
    rawEquityUsd: number,
    unrealizedPnlUsd: number,
    equityCapUsd: number | null | undefined,
    extraRealizedPnlUsd = 0,
  ): number {
    if (equityCapUsd === null || equityCapUsd === undefined || !(equityCapUsd > 0)) {
      return rawEquityUsd;
    }
    const virtualBudget = this.strategyNavUsd(rawEquityUsd, unrealizedPnlUsd, equityCapUsd, extraRealizedPnlUsd);
    const clamped = Math.min(rawEquityUsd, virtualBudget);
    const base = Math.min(this.initialEquityUsd(), equityCapUsd);
    return Number.isFinite(clamped) ? Math.max(0, clamped) : Math.max(0, base);
  }

  /**
   * 启动基线校验：首日权益 + 已实现盈亏 应约等于交易所钱包余额。
   * 用 walletBalanceUsd（不含未实现盈亏）比对，避免重启时持仓浮盈浮亏误报；
   * BNB 抵扣手续费会让钱包高于账本，容差里必须计入累计手续费。
   * 启用 equityCapUsd 时，允许交易所钱包高于活跃交易预算（多出部分作为现金安全垫），仅校验钱包不低于预算。
   */
  assertBaseline(
    account: { walletBalanceUsd: number; totalEquityUsd: number; unrealizedPnlUsd: number },
    mode: 'PAPER' | 'LIVE',
    options: {
      tolerancePct?: number;
      minToleranceUsd?: number;
      equityCapUsd?: number | null;
      /** V-6：只汇总该组合的 position_events，避免同库多组合/PAPER-LIVE 互相污染基线。 */
      portfolioId?: string | null;
    } = {},
  ): BaselineCheck {
    const initial = this.initialEquityUsd();
    const legacyRealized = Number(
      this.db.get<{ v: number }>('SELECT COALESCE(SUM(realized_pnl_usd),0) AS v FROM trade_intents WHERE mode = ?', [mode])?.v ?? 0,
    );
    const legacyFee = Number(
      this.db.get<{ v: number }>('SELECT COALESCE(SUM(realized_fee_usd),0) AS v FROM trade_intents WHERE mode = ?', [mode])?.v ?? 0,
    );
    const hasPositionEvents = Boolean(
      this.db.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'position_events'"),
    );
    let wideNetRealized = 0;
    let wideFee = 0;
    if (hasPositionEvents) {
      const portfolioFilter =
        options.portfolioId !== undefined && options.portfolioId !== null
          ? ' WHERE portfolio_id = ?'
          : '';
      const params: string[] =
        options.portfolioId !== undefined && options.portfolioId !== null ? [options.portfolioId] : [];
      const wideRow = this.db.get<{ pnl: number; fee: number; funding: number }>(
        `SELECT
           COALESCE(SUM(realized_pnl_usd), 0) AS pnl,
           COALESCE(SUM(fee_usd), 0) AS fee,
           COALESCE(SUM(funding_usd), 0) AS funding
         FROM position_events` + portfolioFilter,
        params,
      );
      const widePnl = Number(wideRow?.pnl ?? 0);
      wideFee = Number(wideRow?.fee ?? 0);
      const wideFunding = Number(wideRow?.funding ?? 0);
      // trade_intents.realized_pnl_usd 已是净值（毛利 - fee - funding），
      // position_events 存的是毛 realized_pnl_usd、正向 fee_usd 与带符号 funding_usd，
      // 须按 net = realized_pnl_usd - fee_usd + funding_usd 折算后再与旧账汇总。
      wideNetRealized = widePnl - wideFee + wideFunding;
    }
    const realized = legacyRealized + wideNetRealized;
    const fee = legacyFee + wideFee;
    const wallet = Number(account.walletBalanceUsd);
    const actualUsd =
      Number.isFinite(wallet) && wallet > 0
        ? wallet
        : Number(account.totalEquityUsd) - Number(account.unrealizedPnlUsd);
    const cap = options.equityCapUsd;
    if (cap !== null && cap !== undefined && cap > 0) {
      const rawFirst = this.firstDay()?.start_equity_usd;
      // 存量旧库保护：若历史首日行明显低于当前预算上限（例如 200U 时代旧库切 600U 未 rebase），必须拦截以防 20% 熔断失灵
      if (rawFirst !== undefined && rawFirst < cap * 0.85) {
        return {
          ok: false,
          initialEquityUsd: rawFirst,
          realizedPnlUsd: realized,
          realizedFeeUsd: fee,
          expectedUsd: cap,
          actualUsd,
          deviationUsd: rawFirst - cap,
          toleranceUsd: cap * 0.15,
          message: `存量库首日基线(${rawFirst.toFixed(2)}U)远低于当前预算上限(${cap.toFixed(2)}U)，请先执行 rebase-equity 避免 20% 回撤熔断失灵`,
        };
      }
      const budgetBase = Math.min(initial, cap);
      const expectedUsd = budgetBase + this.cumulativeRealizedPnlUsd();
      const toleranceUsd = Math.max(
        options.minToleranceUsd ?? 5,
        Math.abs(budgetBase) * (options.tolerancePct ?? 0.2),
        Math.abs(fee) * 2,
      );
      const deviationUsd = actualUsd - expectedUsd;
      const ok = Number.isFinite(deviationUsd) && actualUsd + toleranceUsd >= expectedUsd;
      const cushion = Math.max(0, actualUsd - expectedUsd);
      const detail =
        `cap=${cap.toFixed(2)} budget=${expectedUsd.toFixed(2)} wallet=${actualUsd.toFixed(2)} ` +
        `cushion=${cushion.toFixed(2)} tolerance=${toleranceUsd.toFixed(2)}`;
      return {
        ok,
        initialEquityUsd: initial,
        realizedPnlUsd: realized,
        realizedFeeUsd: fee,
        expectedUsd,
        actualUsd,
        deviationUsd,
        toleranceUsd,
        message: ok ? `预算上限基线一致（${detail}）` : `钱包余额低于交易预算（${detail}）`,
      };
    }
    const expectedUsd = initial + realized;
    const toleranceUsd = Math.max(
      options.minToleranceUsd ?? 5,
      Math.abs(initial) * (options.tolerancePct ?? 0.2),
      Math.abs(fee) * 2,
    );
    const deviationUsd = actualUsd - expectedUsd;
    const ok = Number.isFinite(deviationUsd) && Math.abs(deviationUsd) <= toleranceUsd;
    const detail =
      `initial=${initial.toFixed(2)} realized=${realized.toFixed(4)} fee=${fee.toFixed(4)} ` +
      `expected=${expectedUsd.toFixed(2)} wallet=${actualUsd.toFixed(2)} ` +
      `deviation=${deviationUsd.toFixed(2)} tolerance=${toleranceUsd.toFixed(2)}`;
    return {
      ok,
      initialEquityUsd: initial,
      realizedPnlUsd: realized,
      realizedFeeUsd: fee,
      expectedUsd,
      actualUsd,
      deviationUsd,
      toleranceUsd,
      message: ok ? `权益基线一致（${detail}）` : `权益基线不一致（${detail}）`,
    };
  }

  snapshot(input: LedgerSnapshotInput, nowMs = this.clock()): RiskSnapshot {
    const row = this.ensureDay(nowMs, input.equityUsd);
    const initial = this.initialEquityUsd();
    const peakRef = Math.max(initial, this.globalPeakEquityUsd(), row.peak_equity_usd, input.equityUsd);
    const globalKilled =
      (this.db.get<{ v: number }>('SELECT COALESCE(MAX(global_killed),0) AS v FROM risk_daily_state')?.v ?? 0) === 1;
    const dayLossUsd = row.realized_pnl_usd + (Number.isFinite(input.unrealizedPnlUsd) ? input.unrealizedPnlUsd : 0);
    const drawdownFromInitial = initial - input.equityUsd;
    const drawdownFromPeak = peakRef - input.equityUsd;
    return {
      tradeDateUtc: row.trade_date_utc,
      initialEquityUsd: initial,
      startEquityUsd: row.start_equity_usd,
      peakEquityUsd: peakRef,
      equityUsd: input.equityUsd,
      realizedPnlUsd: row.realized_pnl_usd,
      unrealizedPnlUsd: input.unrealizedPnlUsd,
      dayLossUsd,
      drawdownUsd: Math.max(drawdownFromInitial, drawdownFromPeak),
      consecutiveLosses: row.consecutive_losses,
      cooldownUntilMs: row.cooldown_until_ms,
      dailyTripped: row.daily_tripped === 1,
      globalKilled,
      tripReason: row.trip_reason,
      openPositions: input.openPositions,
    };
  }

  /** 一笔交易完全平仓后记账：当日已实现盈亏、连亏计数、冷静期、当日/全局（初始+峰值双轨）熔断。 */
  recordClosedTrade(input: ClosedTradeInput, nowMs = this.clock()): DailyRiskRow {
    const row = this.ensureDay(nowMs, input.equityUsd);
    const realized = row.realized_pnl_usd + input.pnlUsd;
    const consecutive = input.pnlUsd < 0 ? row.consecutive_losses + 1 : 0;
    let cooldownUntil = row.cooldown_until_ms;
    if (consecutive >= this.options.maxConsecutiveLosses) {
      cooldownUntil = Math.max(cooldownUntil, nowMs + this.options.cooldownHours * 3_600_000);
    }
    const dailyLimit = row.start_equity_usd * this.options.maxDailyLossPct;
    const tripped = realized <= -dailyLimit;
    const initial = this.initialEquityUsd();
    const peakRef = Math.max(initial, this.globalPeakEquityUsd(), row.peak_equity_usd);
    const initialDrawdownKill = input.equityUsd <= initial * (1 - this.options.maxTotalDrawdownPct);
    const peakDrawdownKill =
      peakRef > 0 && (peakRef - input.equityUsd) / peakRef >= this.options.maxTotalDrawdownPct;
    const drawdownKill = initialDrawdownKill || peakDrawdownKill;
    const tripReason = drawdownKill
      ? 'MAX_TOTAL_DRAWDOWN'
      : tripped
        ? (input.reason ?? 'MAX_DAILY_LOSS')
        : row.trip_reason;

    this.db.run(
      `UPDATE risk_daily_state
         SET realized_pnl_usd = ?, consecutive_losses = ?, cooldown_until_ms = ?,
             daily_tripped = ?, global_killed = ?, trip_reason = ?, updated_at_ms = ?
       WHERE trade_date_utc = ?`,
      [
        realized,
        consecutive,
        cooldownUntil,
        tripped || row.daily_tripped === 1 ? 1 : 0,
        drawdownKill || row.global_killed === 1 ? 1 : 0,
        tripReason,
        nowMs,
        row.trade_date_utc,
      ],
    );
    return this.getDay(row.trade_date_utc)!;
  }

  tripDaily(reason: string, nowMs = this.clock(), equityUsd = this.options.initialEquityUsd): void {
    const row = this.ensureDay(nowMs, equityUsd);
    this.db.run(
      'UPDATE risk_daily_state SET daily_tripped = 1, trip_reason = ?, updated_at_ms = ? WHERE trade_date_utc = ?',
      [reason, nowMs, row.trade_date_utc],
    );
  }

  killGlobal(reason: string, nowMs = this.clock(), equityUsd = this.options.initialEquityUsd): void {
    const row = this.ensureDay(nowMs, equityUsd);
    this.db.run(
      'UPDATE risk_daily_state SET global_killed = 1, trip_reason = ?, updated_at_ms = ? WHERE trade_date_utc = ?',
      [reason, nowMs, row.trade_date_utc],
    );
  }

  /** 人工复核后显式解锁（只在运维脚本里调用，AI 与守护进程都不允许）。 */
  unlock(nowMs = this.clock()): void {
    const latest = this.db.get<{ start_equity_usd: number; realized_pnl_usd: number }>(
      'SELECT start_equity_usd, realized_pnl_usd FROM risk_daily_state ORDER BY trade_date_utc DESC LIMIT 1',
    );
    if (latest) {
      const watermark = Math.max(0, Number(latest.start_equity_usd) + Number(latest.realized_pnl_usd));
      this.db.run(
        'UPDATE risk_daily_state SET global_killed = 0, daily_tripped = 0, consecutive_losses = 0, cooldown_until_ms = 0, trip_reason = NULL, peak_equity_usd = MIN(peak_equity_usd, ?), updated_at_ms = ?',
        [watermark, nowMs],
      );
      return;
    }
    this.db.run(
      'UPDATE risk_daily_state SET global_killed = 0, daily_tripped = 0, consecutive_losses = 0, cooldown_until_ms = 0, trip_reason = NULL, updated_at_ms = ?',
      [nowMs],
    );
  }
}

export interface SizingLimits {
  equityUsd: number;
  riskPerTradePct: number;
  maxNotionalPct: number;
  roundTripCostPct: number;
}

/** 把 config 与 200U 常量拼成 evaluateGate 需要的 limits。 */
export function gateLimitsFrom(
  live: {
    minConfidence: number;
    maxConcurrentPositions: number;
    maxDailyLossPct: number;
    maxTotalDrawdownPct: number;
    entryDeviation: { atrMultiplier: number; stopDistanceMultiplier: number };
  },
): GateLimits {
  return {
    minConfidence: live.minConfidence,
    maxConcurrentPositions: live.maxConcurrentPositions,
    maxDailyLossPct: live.maxDailyLossPct,
    maxTotalDrawdownPct: live.maxTotalDrawdownPct,
    entryDeviationAtrMultiplier: live.entryDeviation.atrMultiplier,
    entryDeviationStopMultiplier: live.entryDeviation.stopDistanceMultiplier,
  };
}

/** 记录用的 200U 算式快照，便于报表复核（不含任何下单副作用）。 */
export function describeBudget(equityUsd: number, riskPerTradePct: number, maxNotionalPct: number, sizeMultiplier: number) {
  return {
    equityUsd,
    riskBudgetUsd: Number((equityUsd * riskPerTradePct * sizeMultiplier).toFixed(4)),
    notionalCapUsd: Number((equityUsd * maxNotionalPct).toFixed(4)),
  };
}

export interface WidePortfolioRiskInput {
  equityUsd: number;
  peakEquityUsd: number;
  initialEquityUsd: number;
  dayStartEquityUsd: number;
  maxDailyLossPct?: number;
  emergencyKillDdPct?: number;
  slippageAlertBps?: number;
  recentBatchAvgSlippagesBps: number[];
}

export interface WidePortfolioRiskVerdict {
  allowNewEntries: boolean;
  emergencyKill: boolean;
  dailyLossBlocked: boolean;
  slippageAlert: boolean;
  mtmDdPct: number;
  dayLossPct: number;
  reasons: string[];
}

/**
 * 宽池组合风控纯评估器（F-01）：
 *   - 明确不设 12% 黄灯砍半与 15% 红灯禁开新仓（杜绝空仓死锁），不启用传统单笔连亏冷却；
 *   - 保留三道硬线：22% 组合级 MTM 终极熔断、5% 当日 MTM 亏损禁开新仓、连续 2 批均滑点 > 22bps 停开新仓。
 */
export function evaluateWidePortfolioRisk(input: WidePortfolioRiskInput): WidePortfolioRiskVerdict {
  const maxDailyLossPct =
    input.maxDailyLossPct !== undefined && Number.isFinite(input.maxDailyLossPct) && input.maxDailyLossPct > 0
      ? input.maxDailyLossPct
      : 0.05;
  const emergencyKillDdPct =
    input.emergencyKillDdPct !== undefined && Number.isFinite(input.emergencyKillDdPct) && input.emergencyKillDdPct > 0
      ? input.emergencyKillDdPct
      : 0.22;
  const slippageAlertBps =
    input.slippageAlertBps !== undefined && Number.isFinite(input.slippageAlertBps) && input.slippageAlertBps > 0
      ? input.slippageAlertBps
      : 22;

  const equityUsd = Number.isFinite(input.equityUsd) ? input.equityUsd : 0;
  const initialEquityUsd = Number.isFinite(input.initialEquityUsd) ? input.initialEquityUsd : 0;
  const peakEquityUsd = Number.isFinite(input.peakEquityUsd) ? input.peakEquityUsd : 0;
  const dayStartEquityUsd = Number.isFinite(input.dayStartEquityUsd) ? input.dayStartEquityUsd : 0;

  const peakRef = Math.max(0, initialEquityUsd, peakEquityUsd, equityUsd);
  const mtmDdPct = peakRef > 0 ? Math.max(0, (peakRef - equityUsd) / peakRef) : 0;
  const emergencyKill = mtmDdPct >= emergencyKillDdPct;

  const dayLossPct = dayStartEquityUsd > 0 ? Math.max(0, (dayStartEquityUsd - equityUsd) / dayStartEquityUsd) : 0;
  const dailyLossBlocked = dayLossPct >= maxDailyLossPct;

  const lastTwo = input.recentBatchAvgSlippagesBps.slice(-2);
  const slippageAlert =
    input.recentBatchAvgSlippagesBps.length >= 2 &&
    lastTwo.every((value) => Number.isFinite(value) && value > slippageAlertBps);

  const reasons: string[] = [];
  if (emergencyKill) {
    reasons.push(`EMERGENCY_KILL_DD:${(mtmDdPct * 100).toFixed(2)}%>=${(emergencyKillDdPct * 100).toFixed(2)}%`);
  }
  if (dailyLossBlocked) {
    reasons.push(`DAILY_LOSS_LIMIT:${(dayLossPct * 100).toFixed(2)}%>=${(maxDailyLossPct * 100).toFixed(2)}%`);
  }
  if (slippageAlert) {
    reasons.push(
      `SLIPPAGE_ALERT:${lastTwo.map((value) => value.toFixed(1)).join(',')}>${slippageAlertBps}bps`,
    );
  }

  const allowNewEntries = !emergencyKill && !dailyLossBlocked && !slippageAlert;
  return {
    allowNewEntries,
    emergencyKill,
    dailyLossBlocked,
    slippageAlert,
    mtmDdPct,
    dayLossPct,
    reasons,
  };
}

/**
 * 计算系统托管持仓的未实现盈亏之和（隔离同合约账户中的非托管手工仓位）。
 *
 * 规则：
 *   - 无活跃托管 intent 时恒返回 0（完全忽略同账户手工仓浮盈亏）；
 *   - 有活跃托管 intent 且交易所持仓列表非空时，仅累加 symbol + 方向匹配的持仓 unrealizedPnl；
 *   - 仅当存在活跃 intent 但调用方未提供交易所持仓列表（如简化单测 mock）时，回退到 fallbackAccountUnrealizedPnl。
 */
export function computeManagedUnrealizedPnl(
  positions: ReadonlyArray<{ symbol: string; positionAmt: number; unrealizedPnl: number }>,
  openIntents: ReadonlyArray<{ symbol: string; side: string }>,
  fallbackAccountUnrealizedPnl = 0,
): number {
  if (openIntents.length === 0) return 0;
  const nonZero = positions.filter((p) => Number.isFinite(p.positionAmt) && Math.abs(p.positionAmt) > 0);
  if (nonZero.length === 0) {
    return Number.isFinite(fallbackAccountUnrealizedPnl) ? fallbackAccountUnrealizedPnl : 0;
  }
  const managedKeys = new Set(
    openIntents.map((intent) => `${intent.symbol}:${intent.side === 'BUY' ? 'LONG' : 'SHORT'}`),
  );
  let sum = 0;
  for (const pos of nonZero) {
    const dir = pos.positionAmt > 0 ? 'LONG' : 'SHORT';
    if (managedKeys.has(`${pos.symbol}:${dir}`) && Number.isFinite(pos.unrealizedPnl)) {
      sum += pos.unrealizedPnl;
    }
  }
  return sum;
}

export type { SizeResult, SymbolFilters };
