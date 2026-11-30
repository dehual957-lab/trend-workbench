/**
 * 冻结计划的收盘确认（与 Phase 0 的 forecast-validation 同口径）。
 *
 * 规则来源：work/chan-market/lib/forecast-validation.ts 的 evaluateFrozenForecast。
 * 区别只在于数据源：这里吃交易所 1h K 线，不引入撮合/收益模型。
 */
export interface FrozenPlanGeometry {
  direction: 'long' | 'short';
  triggerRule: string;
  zoneLow: number;
  zoneHigh: number;
  triggerPrice: number;
  invalidationPrice: number;
  tp1: number;
}

export type PlanConfirmationStatus =
  | 'untriggered'
  | 'triggered'
  | 'invalidated'
  | 'ambiguous'
  | 'missed'
  | 'expired';

export interface PlanConfirmation {
  status: PlanConfirmationStatus;
  reason: string;
}

export function confirmFrozenPlan(
  plan: FrozenPlanGeometry,
  bar: { open: number; high: number; low: number; close: number },
  previousClose: number,
  observedBars: number,
  ttlBars = 12,
): PlanConfirmation {
  const buy = plan.direction === 'long';
  const stopped = buy ? bar.low <= plan.invalidationPrice : bar.high >= plan.invalidationPrice;
  const target1 = buy ? bar.high >= plan.tp1 : bar.low <= plan.tp1;
  const crossed = buy
    ? previousClose < plan.triggerPrice && bar.close >= plan.triggerPrice
    : previousClose > plan.triggerPrice && bar.close <= plan.triggerPrice;
  const touched = buy ? bar.low <= plan.zoneHigh : bar.high >= plan.zoneLow;
  const condition = plan.triggerRule.startsWith('touch-then')
    ? touched && (buy ? bar.close >= plan.triggerPrice : bar.close <= plan.triggerPrice)
    : crossed;
  const inside = bar.close >= plan.zoneLow && bar.close <= plan.zoneHigh;

  if (condition && (stopped || target1)) {
    return {
      status: 'ambiguous',
      reason: '确认 bar 同时触及失效价/目标，按 Phase 0 口径作废',
    };
  }
  if (stopped) {
    return { status: 'invalidated', reason: '入场前已击穿失效价' };
  }
  if ((condition && !inside) || target1) {
    return {
      status: 'missed',
      reason: target1 ? '确认前已触及目标' : '确认收盘落在冻结入场区间之外',
    };
  }
  if (condition && inside) {
    return { status: 'triggered', reason: '收盘确认通过且落在入场区间内' };
  }
  if (observedBars >= ttlBars) {
    return { status: 'expired', reason: `超过 ${ttlBars} 根确认窗口` };
  }
  return { status: 'untriggered', reason: '尚未满足确认条件' };
}

/** 实盘入场价允许的区间容差：0.15% 或 2 个 tick，取大者。 */
export function entryBandTolerance(markPrice: number, tickSize: number): number {
  return Math.max(Math.abs(markPrice) * 0.0015, Math.abs(tickSize) * 2);
}

export function isMarkInsideEntryZone(
  plan: Pick<FrozenPlanGeometry, 'zoneLow' | 'zoneHigh'>,
  markPrice: number,
  tickSize: number,
): boolean {
  const tolerance = entryBandTolerance(markPrice, tickSize);
  return markPrice >= plan.zoneLow - tolerance && markPrice <= plan.zoneHigh + tolerance;
}