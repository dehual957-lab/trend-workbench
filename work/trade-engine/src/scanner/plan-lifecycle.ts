import type { Db } from '../db/client.ts';
import type { Kline } from '../brokers/types.ts';
import type { FeatureResult, PlanSelection, PlanView } from './feature-builder.ts';
import { confirmFrozenPlan } from './plan-confirmation.ts';
import {
  insertPendingPlan,
  isCoolingDown,
  listOpenPlans,
  listRestingPlans,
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

export type LifecycleEntryOutcome =
  | {
      status: 'PROCEED';
      feature: Extract<FeatureResult, { ok: true }>;
      activePlan: PendingPlanRow;
      limitEntryPrice: number | null;
    }
  | {
      status: 'SKIP';
      outcome: 'PLAN_PENDING_LIMIT' | 'PLAN_GENERATED' | 'SKIPPED_NO_PLAN' | 'ERROR';
      detail: string;
    };

/**
 * 统一计划生命周期推进（市价/限价共用同一套收盘确认门禁）：
 *   1. limit 模式先检查在途限价单 TTL/失效撤单；若撤单未确认（已成交或失败），绝不置终态。
 *   2. 无论 market 还是 limit，一律先跑 evaluatePendingPlans + generatePendingPlan，
 *      只有已经通过收盘确认（lifecycle.triggered）的计划才允许继续进入门禁与下单。
 */
export async function resolvePlanLifecycleForEntry(input: {
  db: Db;
  symbol: string;
  timeframe: string;
  intervalMs: number;
  barOpenMs: number;
  klines: Kline[];
  ttlBars: number;
  entryMode: 'market' | 'limit';
  feature: FeatureResult;
  openPositionsCount: number;
  cancelRestingEntry: (plan: PendingPlanRow, reason: 'TTL' | 'INVALIDATED') => Promise<boolean>;
  onLimitCanceled?: (plan: PendingPlanRow, reason: 'TTL' | 'INVALIDATED') => void;
  nowMs?: number;
  log?: (line: string) => void;
}): Promise<LifecycleEntryOutcome> {
  const nowMs = input.nowMs ?? Date.now();
  const log = input.log ?? (() => {});
  const targetBar = input.klines.find((bar) => bar.time * 1000 === input.barOpenMs) ?? null;
  const targetBarClose = targetBar?.close ?? 0;

  if (input.entryMode === 'limit') {
    for (const plan of listRestingPlans(input.db, input.symbol)) {
      const expired = input.barOpenMs + input.intervalMs > plan.expires_bar_ms;
      const invalidated = Boolean(
        targetBar &&
          (plan.direction === 'long'
            ? targetBar.close <= plan.invalidation_price
            : targetBar.close >= plan.invalidation_price),
      );
      if (!expired && !invalidated) continue;
      const reason = expired ? 'TTL' : 'INVALIDATED';
      const canceled = await input.cancelRestingEntry(plan, reason);
      if (!canceled) {
        log(
          `[plan] ${input.symbol} 撤销限价单 ${plan.entry_client_order_id ?? '-'} 未确认撤销（可能已成交或撤单失败），保留计划等待对账/重试`,
        );
        continue;
      }
      updatePlan(
        input.db,
        plan.id,
        {
          state: expired ? 'EXPIRED' : 'INVALIDATED',
          reason: expired ? 'TTL' : 'INVALIDATED_BEFORE_FILL',
        },
        nowMs,
      );
      input.onLimitCanceled?.(plan, reason);
    }
    const resting = listRestingPlans(input.db, input.symbol);
    if (resting.length > 0) {
      return {
        status: 'SKIP',
        outcome: 'PLAN_PENDING_LIMIT',
        detail: `限价单等待成交（计划 #${resting[0]!.id}）`,
      };
    }
    if (input.openPositionsCount > 0) {
      return {
        status: 'SKIP',
        outcome: 'SKIPPED_NO_PLAN',
        detail: '已有持仓，暂不挂新限价单',
      };
    }
  }

  const lifecycle = evaluatePendingPlans({
    db: input.db,
    symbol: input.symbol,
    timeframe: input.timeframe,
    intervalMs: input.intervalMs,
    barOpenMs: input.barOpenMs,
    klines: input.klines,
    ttlBars: input.ttlBars,
    nowMs,
  });
  const generated = generatePendingPlan({
    db: input.db,
    symbol: input.symbol,
    timeframe: input.timeframe,
    intervalMs: input.intervalMs,
    barOpenMs: input.barOpenMs,
    barClose: targetBarClose,
    selection: input.feature.generationPlan ?? null,
    ttlBars: input.ttlBars,
    nowMs,
  });
  log(
    `[plan] ${input.symbol} evaluated=${lifecycle.evaluated} triggered=${lifecycle.triggered?.id ?? '-'} ` +
      `generated=${generated?.inserted ? generated.id : '-'}`,
  );
  if (!lifecycle.triggered) {
    return {
      status: 'SKIP',
      outcome: input.feature.ok ? 'PLAN_GENERATED' : 'SKIPPED_NO_PLAN',
      detail: input.feature.ok
        ? (generated?.inserted ? `生成冻结计划 #${generated.id}` : '无新计划（等待确认或冷却）')
        : `${input.feature.code}: ${input.feature.detail}`,
    };
  }
  if (!input.feature.snapshot) {
    finalizePlan(input.db, lifecycle.triggered.id, { outcome: 'NO_SNAPSHOT' }, nowMs);
    return {
      status: 'SKIP',
      outcome: 'ERROR',
      detail: '缺少快照，无法执行冻结计划',
    };
  }
  const activePlan = lifecycle.triggered;
  if (input.entryMode === 'limit' && activePlan.kind !== 'pullback' && activePlan.kind !== 'rebound') {
    finalizePlan(input.db, activePlan.id, { outcome: 'LIMIT_UNSUPPORTED_KIND' }, nowMs);
    return {
      status: 'SKIP',
      outcome: 'PLAN_GENERATED',
      detail: `跳过非回踩类计划 ${activePlan.kind}`,
    };
  }

  const frozen = planToSelection(activePlan, input.barOpenMs, input.intervalMs);
  const limitEntryPrice = input.entryMode === 'limit' ? frozen.plan.triggerPrice : null;
  if (limitEntryPrice !== null) {
    log(
      `[plan] ${input.symbol} LIMIT 已确认候选 #${activePlan.id} ${frozen.plan.direction} trigger=${limitEntryPrice} zone=[${activePlan.zone_low},${activePlan.zone_high}]`,
    );
  }
  const executionFeature: Extract<FeatureResult, { ok: true }> = {
    ok: true,
    snapshot: input.feature.snapshot,
    plan: frozen,
    generationPlan: input.feature.generationPlan ?? null,
    plans: [frozen],
    diagnostics: input.feature.diagnostics,
  };
  executionFeature.snapshot.workbenchSignals.tradePlan = frozen.plan;
  executionFeature.snapshot.workbenchSignals.plans = [frozen.plan];
  executionFeature.snapshot.workbenchSignals.planContext = {
    planId: frozen.planId,
    anchorKey: activePlan.anchor_key,
    generatedBarMs: activePlan.generated_bar_ms,
    ageBars: frozen.ageBars,
  };
  return {
    status: 'PROCEED',
    feature: executionFeature,
    activePlan,
    limitEntryPrice,
  };
}