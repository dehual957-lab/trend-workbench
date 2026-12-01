/**
 * 扫描审计（契约补丁）：每轮扫描落一条幂等的 SCAN_COMPLETED 事件。
 *
 * 目的不是回测，而是回答「这一单为什么没开」：
 *   - 逐币种记录性格分型、已分配策略；
 *   - 每个策略记录本根 K 线的判定状态（NO_4H_ZONE / COOLDOWN / NOT_SCHEDULED ...）；
 *   - 汇总执行/拒绝/跳过计数，供控制台与日志直接读取。
 *
 * 只做数据整形，不读写数据库，避免与 db/audit 形成循环依赖。
 */
export interface ScanStrategyAudit {
  strategyId: string;
  /** 策略短代码（C1/P1/C4/F1），便于紧凑日志与前端展示。 */
  code: string;
  status: string;
  detail?: string | null;
}

export interface ScanSymbolAudit {
  symbol: string;
  outcome: string;
  detail: string;
  archetype: string | null;
  archetypeLabelZh: string | null;
  strategies: ScanStrategyAudit[];
}

export interface ScanCompletedPayload {
  barOpenMs: number;
  barCloseMs: number;
  timeframe: string;
  trigger: string;
  startedAtMs: number;
  finishedAtMs: number;
  durationMs: number;
  /** 按 outcome 计数（EXECUTED / GATE_REJECTED / SKIPPED_NO_PLAN ...）。 */
  counts: Record<string, number>;
  /** 按策略判定状态计数（NO_4H_ZONE / COOLDOWN / NOT_SCHEDULED ...）。 */
  strategyCounts: Record<string, number>;
  symbols: ScanSymbolAudit[];
}

export function countScanOutcomes(items: ReadonlyArray<{ outcome: string }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) counts[item.outcome] = (counts[item.outcome] ?? 0) + 1;
  return counts;
}

export function countStrategyStatuses(
  symbols: ReadonlyArray<{ strategies?: ReadonlyArray<{ status: string }> }>,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of symbols) {
    for (const strategy of item.strategies ?? []) {
      counts[strategy.status] = (counts[strategy.status] ?? 0) + 1;
    }
  }
  return counts;
}

export function buildScanCompletedPayload(input: {
  barOpenMs: number;
  barCloseMs: number;
  timeframe: string;
  trigger: string;
  startedAtMs: number;
  finishedAtMs: number;
  symbols: ScanSymbolAudit[];
}): ScanCompletedPayload {
  return {
    barOpenMs: input.barOpenMs,
    barCloseMs: input.barCloseMs,
    timeframe: input.timeframe,
    trigger: input.trigger,
    startedAtMs: input.startedAtMs,
    finishedAtMs: input.finishedAtMs,
    durationMs: Math.max(0, input.finishedAtMs - input.startedAtMs),
    counts: countScanOutcomes(input.symbols),
    strategyCounts: countStrategyStatuses(input.symbols),
    symbols: input.symbols,
  };
}

/** 例如 `ETHUSDT SKIPPED_NO_PLAN | C4=NO_1H_STROKE_TRIGGER`，每轮每币一行。 */
export function formatScanLogLine(item: ScanSymbolAudit): string {
  const strategyText = item.strategies
    .map((strategy) => `${strategy.code || strategy.strategyId}=${strategy.status}`)
    .join(' ');
  return `${item.symbol} ${item.outcome}${strategyText ? ` | ${strategyText}` : ''}`;
}