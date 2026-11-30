import type { Db } from '../db/client.ts';
import type { Kline } from '../brokers/types.ts';
import type { PlanSelection, PlanView } from './feature-builder.ts';
import { confirmFrozenPlan } from './plan-confirmation.ts';
import {
  insertPendingPlan,
  isCoolingDown,
  listOpenPlans,
  planAnchorKey,
  recoverTriggeredPlans,
  updatePlan,
  expireStalePlans,
  type PendingPlanRow,
} from './plan-store.ts';

export interface PlanLifecycleInput {
  db: Db;
  symbol: string;
  timeframe: string;
  intervalMs: number;
  barOpenMs: number;
  /** 已收盘 1h K 线（升序） */
  klines: Kline[];
  ttlBars: number;
  nowMs: number;
}

export interface PlanLifecycleResult {
  triggered: PendingPlanRow | null;
  evaluated: number;
  expired: number;
  invalidated: number;
  missed: number;
  cooldownMissed: number;
}

function geometry(plan: PendingPlanRow) {
  return {
    direction: plan.direction,
    triggerRule: plan.trigger_rule,
    zoneLow: plan.zone_low,
    zoneHigh: plan.zone_high,
    triggerPrice: plan.trigger_price,
    invalidationPrice: plan.invalidation_price,
    tp1: plan.tp1,
  };
}

/**
 * 逐根回放 PENDING 计划到当前 bar：
 *   - 只有「当前 bar 触发」才可执行；
 *   - 停机期间已触发/失效 → 标记，不在当前价追单；
 *   - 冷却期内触发 → MISSED(STOP_COOLDOWN)。
 */
export function evaluatePendingPlans(input: PlanLifecycleInput): PlanLifecycleResult {
  const result: PlanLifecycleResult = {
    triggered: null,
    evaluated: 0,
    expired: 0,
    invalidated: 0,
    missed: 0,
    cooldownMissed: 0,
  };
  const closed = input.klines.filter((bar) => bar.closed !== false).sort((a, b) => a.time - b.time);
  const byMs = new Map(closed.map((bar) => [bar.time * 1000, bar]));
  if (!byMs.has(input.barOpenMs)) return result;

  // 上一次扫描留下 TRIGGERED（崩溃/拒单）先按意图/决策结算，避免永久卡住。
  recoverTriggeredPlans(input.db, input.nowMs);
  expireStalePlans(input.db, input.barOpenMs, input.nowMs);
  const open = listOpenPlans(input.db, input.symbol, input.barOpenMs);

  const candidates: PendingPlanRow[] = [];
  for (const plan of open) {
    const startMs = Math.max(plan.generated_bar_ms + input.intervalMs, plan.last_evaluated_bar_ms + input.intervalMs);
    if (startMs > input.barOpenMs) continue;
    let previousClose = plan.last_close;
    let observed = plan.observed_bars;
    for (let t = startMs; t <= input.barOpenMs; t += input.intervalMs) {
      const bar = byMs.get(t);
      if (!bar) {
        result.missed += 1;
        updatePlan(input.db, plan.id, { state: 'MISSED', reason: 'DATA_GAP' }, input.nowMs);
        break;
      }
      observed += 1;
      result.evaluated += 1;
      const confirmation = confirmFrozenPlan(geometry(plan), bar, previousClose, observed, input.ttlBars);
      if (confirmation.status === 'triggered') {
        const cooling = isCoolingDown(
          input.db,
          `${input.symbol}:${plan.direction}`,
          input.barOpenMs,
        );
        if (cooling) {
          result.cooldownMissed += 1;
          updatePlan(
            input.db,
            plan.id,
            { state: 'MISSED', reason: 'STOP_COOLDOWN', observedBars: observed, lastEvaluatedBarMs: t, lastClose: bar.close },
            input.nowMs,
          );
          break;
        }
        if (t !== input.barOpenMs) {
          result.missed += 1;
          updatePlan(
            input.db,
            plan.id,
            {
              state: 'MISSED',
              reason: 'TRIGGERED_OFFLINE',
              observedBars: observed,
              lastEvaluatedBarMs: t,
              lastClose: bar.close,
            },
            input.nowMs,
          );
          break;
        }
        updatePlan(
          input.db,
          plan.id,
          {
            state: 'TRIGGERED',
            reason: confirmation.reason,
            observedBars: observed,
            lastEvaluatedBarMs: t,
            lastClose: bar.close,
          },
          input.nowMs,
        );
        candidates.push({ ...plan, state: 'TRIGGERED', observed_bars: observed, last_evaluated_bar_ms: t, last_close: bar.close });
        break;
      }
      if (confirmation.status !== 'untriggered') {
        const nextState =
          confirmation.status === 'invalidated' ? 'INVALIDATED' : confirmation.status === 'expired' ? 'EXPIRED' : 'MISSED';
        if (nextState === 'INVALIDATED') result.invalidated += 1;
        else if (nextState === 'EXPIRED') result.expired += 1;
        else result.missed += 1;
        updatePlan(
          input.db,
          plan.id,
          {
            state: nextState,
            reason: confirmation.reason,
            observedBars: observed,
            lastEvaluatedBarMs: t,
            lastClose: bar.close,
          },
          input.nowMs,
        );
        break;
      }
      previousClose = bar.close;
      updatePlan(
        input.db,
        plan.id,
        { observedBars: observed, lastEvaluatedBarMs: t, lastClose: bar.close },
        input.nowMs,
      );
    }
  }

  if (candidates.length > 1) {
    const [first, ...rest] = candidates;
    for (const plan of rest) {
      result.missed += 1;
      updatePlan(input.db, plan.id, { state: 'MISSED', reason: 'NOT_SELECTED' }, input.nowMs);
    }
    result.triggered = first ?? null;
  } else {
    result.triggered = candidates[0] ?? null;
  }
  return result;
}

/** 从当前 forecast 生成冻结计划；同一锚点只生成一次，冷却期内跳过。 */
export function generatePendingPlan(input: {
  db: Db;
  symbol: string;
  timeframe: string;
  intervalMs: number;
  barOpenMs: number;
  barClose: number;
  selection: PlanSelection | null;
  ttlBars: number;
  nowMs: number;
}): { id: number; inserted: boolean } | null {
  const selection = input.selection;
  if (!selection || selection.anchorEstimated) return null;
  if (selection.anchorSource === undefined || selection.anchorPrice === undefined) return null;
  const plan = selection.plan;
  const direction = plan.direction === 'LONG' ? 'long' : 'short';
  if (isCoolingDown(input.db, `${input.symbol}:${direction}`, input.barOpenMs)) return null;
  const anchorKey = planAnchorKey(
    input.symbol,
    input.timeframe,
    direction,
    plan.setupType,
    selection.anchorSource,
    selection.anchorPrice,
  );
  return insertPendingPlan(input.db, {
    symbol: input.symbol,
    timeframe: input.timeframe,
    direction,
    kind: plan.setupType,
    triggerRule: plan.triggerRule,
    zoneLow: plan.entryLow,
    zoneHigh: plan.entryHigh,
    triggerPrice: plan.triggerPrice,
    invalidationPrice: plan.stopLoss,
    tp1: plan.tp1,
    tp2: plan.tp2,
    anchorSource: selection.anchorSource,
    anchorPrice: selection.anchorPrice,
    anchorKey,
    generatedBarMs: input.barOpenMs,
    expiresBarMs: input.barOpenMs + input.ttlBars * input.intervalMs,
    lastClose: input.barClose,
    nowMs: input.nowMs,
  });
}

export function planToSelection(plan: PendingPlanRow, barOpenMs: number, intervalMs: number): PlanSelection {
  const direction = plan.direction === 'long' ? 'LONG' : 'SHORT';
  const mid = (plan.zone_low + plan.zone_high) / 2;
  const risk = Math.abs(mid - plan.invalidation_price);
  const view: PlanView = {
    direction,
    entryLow: plan.zone_low,
    entryHigh: plan.zone_high,
    triggerPrice: plan.trigger_price,
    triggerRule: plan.trigger_rule,
    stopLoss: plan.invalidation_price,
    tp1: plan.tp1,
    tp2: plan.tp2,
    rrTp1: risk > 0 ? Math.abs(plan.tp1 - mid) / risk : 0,
    setupType: plan.kind,
    status: 'forecast-confirmed',
    priority: 'primary',
    ageBars: Math.max(0, Math.round((barOpenMs - plan.generated_bar_ms) / intervalMs)),
  };
  return {
    plan: view,
    source: 'forecast',
    planId: plan.anchor_key,
    status: 'forecast-confirmed',
    priority: 'primary',
    ageBars: view.ageBars,
    anchorSource: plan.anchor_source,
    anchorPrice: plan.anchor_price,
    anchorEstimated: false,
  };
}

/** 执行结果回写：有意图 → CONSUMED；无意图 → MISSED。 */
export function finalizePlan(
  db: Db,
  planId: number,
  input: { outcome: string; decisionId?: number | null; intentId?: number | null },
  nowMs: number,
): void {
  if (input.intentId) {
    updatePlan(
      db,
      planId,
      { state: 'CONSUMED', decisionId: input.decisionId ?? null, intentId: input.intentId, reason: input.outcome },
      nowMs,
    );
    return;
  }
  updatePlan(
    db,
    planId,
    { state: 'MISSED', decisionId: input.decisionId ?? null, reason: input.outcome },
    nowMs,
  );
}