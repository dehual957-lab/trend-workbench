/**
 * 受控操作：Pause / Reconcile / Kill。
 *
 * 所有执行都与 HTTP 请求生命周期解耦：
 *   - pause 只写持久标志，立即返回；
 *   - reconcile / kill 由 server 返回 202，这里在后台任务里跑；
 *   - kill 先落 global_killed，再等当前扫描结束，撤入场挂单，对账，平托管仓。
 */
import type { Db } from '../db/client.ts';
import type { RuntimeConfig } from '../config.ts';
import type { BrokerAdapter, PositionSnapshot } from '../brokers/types.ts';
import type { ExecutionEngine } from '../execution/engine.ts';
import { matchActiveIntent } from '../execution/intent-match.ts';
import { isProtectionClientOrderId } from '../execution/order-ids.ts';
import type { Reconciler } from '../execution/reconciler.ts';
import type { WideEmergencyFlattener } from '../execution/wide-emergency.ts';
import type { RiskLedger } from '../risk/guard.ts';
import * as ledger from '../db/ledger.ts';
import { insertEngineEvent, systemTraceId } from '../db/audit.ts';
import {
  computeLiveStrategyAttribution,
  writeStrategyOverrides,
  type LiveStrategyPerformance,
  type SymbolStrategyOverride,
} from '../db/strategy-store.ts';
import {
  ALL_MULTI_STRATEGY_IDS,
  BASELINE_CALIBRATED_DATE,
  BASELINE_WINDOW_LABEL,
  computeMacroMarketRegime,
  STRATEGY_CATALOG,
  STRATEGY_PRESETS,
  type MacroRegimeView,
  type MultiStrategyId,
  type StrategyPresetId,
  type StrategyRoutingMode,
} from '../strategy/archetype.ts';
import {
  getEffectiveMultiStrategyConfig,
  seedArchetypeRegistry,
  type LiveSymbolStrategyState,
} from '../strategy/multi-strategy-runner.ts';
import {
  applyDailyReviewDecision,
  DAILY_REVIEW_SCHEDULE_ZH,
  listDailyArchetypeReviews,
  runDailyArchetypeReview,
  type ArchetypeDailyReviewRecord,
} from '../strategy/daily-review.ts';
import { enabledSymbols } from '../config.ts';
import type { LiveState } from './state.ts';

export interface ControlDeps {
  db: Db;
  config: RuntimeConfig;
  state: LiveState;
  engine: ExecutionEngine;
  reconciler: Reconciler;
  broker: BrokerAdapter;
  riskLedger: RiskLedger;
  lock: AsyncMutex;
  wideEmergency?: WideEmergencyFlattener;
  archetypeRegistry?: Map<string, LiveSymbolStrategyState>;
  logger?: (line: string) => void;
}

export class AsyncMutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

export interface KillResult {
  paused: boolean;
  cancelledEntries: string[];
  flattenRequested: boolean;
  flattened: Array<{ symbol: string; intentId: number; qty: number; ok: boolean }>;
  skippedUnmanaged: Array<{ symbol: string; direction: 'LONG' | 'SHORT'; positionAmt: number }>;
  reconcileClean: boolean | null;
  errors: string[];
}

export function pauseEngine(deps: ControlDeps, reason: string, nowMs = Date.now()): { paused: boolean } {
  ledger.updateHealth(
    deps.db,
    {
      manualPause: true,
      pauseReason: reason,
      pausedAtMs: nowMs,
      lastError: `MANUAL_PAUSE: ${reason}`,
    },
    nowMs,
  );
  deps.state.setPhase('HALTED');
  insertEngineEvent(deps.db, {
    atMs: nowMs,
    traceId: systemTraceId('PAUSED', nowMs),
    kind: 'PAUSED',
    detail: { reason },
  });
  deps.logger?.(`[control] paused: ${reason}`);
  return { paused: true };
}

export function resumeEngine(deps: ControlDeps, nowMs = Date.now()): { resumed: boolean; reason?: string } {
  const health = ledger.getHealth(deps.db);
  const killed = deps.db.get<{ v: number }>('SELECT COALESCE(MAX(global_killed),0) AS v FROM risk_daily_state');
  if (Number(killed?.v ?? 0) === 1) {
    return { resumed: false, reason: 'KILL_SWITCH_ACTIVE' };
  }
  if (health.reconcileStatus !== 'CLEAN') {
    return { resumed: false, reason: 'RECONCILE_DIRTY' };
  }
  if (Number(health.manual_pause) === 1) {
    ledger.updateHealth(
      deps.db,
      { manualPause: false, pauseReason: null, pausedAtMs: null, lastError: null },
      nowMs,
    );
  }
  deps.state.setPhase('IDLE');
  insertEngineEvent(deps.db, {
    atMs: nowMs,
    traceId: systemTraceId('RESUMED', nowMs),
    kind: 'RESUMED',
  });
  deps.logger?.('[control] resumed');
  return { resumed: true };
}

export interface StrategiesHubPayload {
  engineStrategyMode: string;
  preset: StrategyPresetId | null;
  routingMode: StrategyRoutingMode;
  enabledStrategies: MultiStrategyId[];
  symbolOverrides: Record<string, SymbolStrategyOverride>;
  updatedAtMs: number | null;
  baselineCalibratedDate: string;
  baselineWindowLabel: string;
  dailyReviewScheduleZh: string;
  macroRegime: MacroRegimeView;
  hardLimits: {
    leverage: number;
    equityCapUsd: number | null;
    maxConcurrentPositions: number;
    maxSameDirectionPositions: number;
    riskPerTradePct: number;
    maxNotionalPct: number;
    maxDailyLossPct: number;
    maxTotalDrawdownPct: number;
  };
  catalog: typeof STRATEGY_CATALOG;
  presets: typeof STRATEGY_PRESETS;
  symbols: LiveSymbolStrategyState[];
  livePerformance: Record<string, LiveStrategyPerformance>;
  dailyReviews: ArchetypeDailyReviewRecord[];
}

export function buildStrategiesHubView(
  db: Db,
  config: RuntimeConfig,
  registry?: Map<string, LiveSymbolStrategyState>,
): StrategiesHubPayload {
  const reg = registry ?? new Map<string, LiveSymbolStrategyState>();
  seedArchetypeRegistry(config, db, config.live.symbols, reg);
  const eff = getEffectiveMultiStrategyConfig(config, db);
  const symbols = config.live.symbols
    .map((s) => reg.get(s.symbol))
    .filter((x): x is LiveSymbolStrategyState => x !== undefined);
  return {
    engineStrategyMode: config.live.strategy,
    preset: eff.preset,
    routingMode: eff.routingMode,
    enabledStrategies: eff.enabledStrategies,
    symbolOverrides: eff.symbolOverrides,
    updatedAtMs: eff.updatedAtMs,
    baselineCalibratedDate: BASELINE_CALIBRATED_DATE,
    baselineWindowLabel: BASELINE_WINDOW_LABEL,
    dailyReviewScheduleZh: DAILY_REVIEW_SCHEDULE_ZH,
    macroRegime: computeMacroMarketRegime(symbols),
    hardLimits: {
      leverage: config.live.leverage,
      equityCapUsd: config.live.equityCapUsd,
      maxConcurrentPositions: config.live.maxConcurrentPositions,
      maxSameDirectionPositions: config.live.multiStrategy.maxSameDirectionPositions,
      riskPerTradePct: config.live.riskPerTradePct,
      maxNotionalPct: config.live.maxNotionalPct,
      maxDailyLossPct: config.live.maxDailyLossPct,
      maxTotalDrawdownPct: config.live.maxTotalDrawdownPct,
    },
    catalog: STRATEGY_CATALOG,
    presets: STRATEGY_PRESETS,
    symbols,
    livePerformance: computeLiveStrategyAttribution(db),
    dailyReviews: listDailyArchetypeReviews(db, 30),
  };
}

const VALID_STRAT_IDS = new Set<string>(ALL_MULTI_STRATEGY_IDS);

export async function updateStrategiesControl(
  deps: ControlDeps,
  body: Record<string, unknown>,
  nowMs = Date.now(),
): Promise<StrategiesHubPayload> {
  const reg = deps.archetypeRegistry ?? new Map<string, LiveSymbolStrategyState>();

  if (body.mode === 'RUN_DAILY_REVIEW') {
    await runDailyArchetypeReview({
      config: deps.config,
      db: deps.db,
      broker: deps.broker,
      symbols: enabledSymbols(deps.config.live),
      registry: reg,
      triggerSource: 'MANUAL_REFRESH',
      log: (line) => deps.logger?.(line),
      nowMs,
    });
    return buildStrategiesHubView(deps.db, deps.config, reg);
  }

  if (body.mode === 'REVIEW_DECISION') {
    const reviewDateUtc = typeof body.reviewDateUtc === 'string' ? body.reviewDateUtc.trim() : '';
    const symbol = typeof body.symbol === 'string' ? body.symbol.trim().toUpperCase() : '';
    const decisionAction =
      body.decisionAction === 'ACCEPT_CHANGE' || body.decisionAction === 'CONFIRM_MAINTAIN'
        ? body.decisionAction
        : null;
    if (!reviewDateUtc || !symbol || !decisionAction) {
      throw new Error('缺少 reviewDateUtc / symbol / decisionAction 参数');
    }
    applyDailyReviewDecision({
      db: deps.db,
      config: deps.config,
      registry: reg,
      reviewDateUtc,
      symbol,
      decisionAction,
      nowMs,
      log: (line) => deps.logger?.(line),
    });
    return buildStrategiesHubView(deps.db, deps.config, reg);
  }
  const current = getEffectiveMultiStrategyConfig(deps.config, deps.db);
  let preset: StrategyPresetId | null = current.preset;
  let routingMode: StrategyRoutingMode = current.routingMode;
  let enabledStrategies: MultiStrategyId[] = [...current.enabledStrategies];
  let symbolOverrides: Record<string, SymbolStrategyOverride> = { ...current.symbolOverrides };

  if (typeof body.preset === 'string' && (body.preset === 'M3_QUAD' || body.preset === 'M2_TRIPLE' || body.preset === 'M1_4H_DUAL')) {
    const spec = STRATEGY_PRESETS[body.preset];
    preset = body.preset;
    routingMode = spec.routingMode;
    enabledStrategies = [...spec.enabledStrategies];
    if (body.resetSymbolOverrides === true) {
      symbolOverrides = {};
    }
  } else if (body.preset === null) {
    preset = null;
  }

  if (body.routingMode === 'ARCHETYPE_AUTO' || body.routingMode === 'MANUAL_MATRIX') {
    routingMode = body.routingMode;
  }

  if (Array.isArray(body.enabledStrategies)) {
    const next = body.enabledStrategies.filter(
      (id): id is MultiStrategyId => typeof id === 'string' && VALID_STRAT_IDS.has(id),
    );
    if (next.length === 0) {
      throw new Error('至少需要保留 1 个启用策略（如需停机请使用暂停/熔断）');
    }
    enabledStrategies = [...new Set(next)];
    // 若与当前预设不完全匹配则自动标记为自定义
    if (preset !== null) {
      const expected = new Set(STRATEGY_PRESETS[preset].enabledStrategies);
      const same = expected.size === enabledStrategies.length && enabledStrategies.every((x) => expected.has(x));
      if (!same) preset = null;
    }
  }

  if (body.symbolOverrides && typeof body.symbolOverrides === 'object' && !Array.isArray(body.symbolOverrides)) {
    const allowedSymbols = new Set(deps.config.live.symbols.map((s) => s.symbol));
    const cleaned: Record<string, SymbolStrategyOverride> = {};
    for (const [sym, raw] of Object.entries(body.symbolOverrides as Record<string, unknown>)) {
      if (!allowedSymbols.has(sym) || !raw || typeof raw !== 'object') continue;
      const obj = raw as Record<string, unknown>;
      const entry: SymbolStrategyOverride = {};
      if (typeof obj.enabled === 'boolean') entry.enabled = obj.enabled;
      if (Array.isArray(obj.strategies)) {
        entry.strategies = [
          ...new Set(
            obj.strategies.filter((id): id is MultiStrategyId => typeof id === 'string' && VALID_STRAT_IDS.has(id)),
          ),
        ];
      }
      if (entry.enabled !== undefined || entry.strategies !== undefined) {
        cleaned[sym] = entry;
      }
    }
    symbolOverrides = cleaned;
  }

  writeStrategyOverrides(deps.db, {
    preset,
    routingMode,
    enabledStrategies,
    symbolOverrides,
    nowMs,
  });

  if (deps.archetypeRegistry) {
    seedArchetypeRegistry(deps.config, deps.db, deps.config.live.symbols, deps.archetypeRegistry, nowMs);
  }

  insertEngineEvent(deps.db, {
    atMs: nowMs,
    traceId: systemTraceId('STRATEGY_CONFIG_UPDATED', nowMs),
    kind: 'STRATEGY_CONFIG_UPDATED',
    detail: {
      preset,
      routingMode,
      enabledStrategies,
      symbolOverrideCount: Object.keys(symbolOverrides).length,
    },
  });
  deps.logger?.(
    `[control] strategies updated: preset=${preset ?? 'CUSTOM'} mode=${routingMode} enabled=[${enabledStrategies.join(',')}]`,
  );

  return buildStrategiesHubView(deps.db, deps.config, deps.archetypeRegistry);
}

export async function reconcileNow(deps: ControlDeps): Promise<{ clean: boolean; blocking: number }> {
  return deps.lock.run(async () => {
    deps.state.setPhase('RECONCILING');
    insertEngineEvent(deps.db, {
      atMs: Date.now(),
      traceId: systemTraceId('RECONCILE_STARTED', Date.now()),
      kind: 'RECONCILE_STARTED',
      detail: { trigger: 'manual' },
    });
    try {
      const snapshot = await deps.state.captureExchange(deps.broker);
      const report = await deps.reconciler.runCycle('periodic', snapshot);
      deps.state.recordReconcile(report, 'manual');
      deps.logger?.(`[control] reconcile clean=${report.clean} blocking=${report.blocking}`);
      insertEngineEvent(deps.db, {
        atMs: Date.now(),
        traceId: systemTraceId('RECONCILE_FINISHED', Date.now()),
        kind: 'RECONCILE_FINISHED',
        detail: { clean: report.clean, blocking: report.blocking, trigger: 'manual' },
      });
      return { clean: report.clean, blocking: report.blocking };
    } finally {
      deps.state.markIdle();
    }
  });
}

/** 启动时若已有 global_killed，保持 HALTED；resume 不应自动清掉它。 */
export function applyKillFlags(deps: ControlDeps, reason: string, nowMs: number): void {
  deps.state.setKillRequested(true);
  deps.state.setPhase('HALTED');
  deps.state.setError(`KILL_SWITCH: ${reason}`);
  ledger.updateHealth(
    deps.db,
    {
      manualPause: true,
      pauseReason: reason,
      pausedAtMs: nowMs,
      lastError: `KILL_SWITCH: ${reason}`,
    },
    nowMs,
  );
  deps.riskLedger.killGlobal(reason, nowMs);
  deps.riskLedger.tripDaily(reason, nowMs);
}

async function cancelOpenEntryOrders(deps: ControlDeps): Promise<{ cancelled: string[]; errors: string[] }> {
  const cancelled: string[] = [];
  const errors: string[] = [];
  const intents = ledger.openIntents(deps.db);
  for (const intent of intents) {
    const orders = ledger.ordersForIntent(deps.db, intent.id);
    for (const order of orders) {
      if (order.role !== 'ENTRY') continue;
      if (order.status !== 'NEW' && order.status !== 'PARTIALLY_FILLED') continue;
      try {
        await deps.broker.cancelOrder(intent.symbol, order.client_order_id);
        ledger.updateBrokerOrderByClientId(deps.db, order.client_order_id, { status: 'CANCELED' }, Date.now());
        cancelled.push(order.client_order_id);
      } catch (error) {
        errors.push(`${order.client_order_id}: ${(error as Error).message}`);
      }
    }
  }
  // 本地状态可能过期：再按交易所挂单扫一遍入场单，避免本地已标 CANCELED 但交易所仍挂着。
  try {
    const exchangeOrders = await deps.broker.getOpenOrders();
    for (const order of exchangeOrders) {
      if (!order.clientOrderId.startsWith('tw_')) continue;
      if (isProtectionClientOrderId(order.clientOrderId)) continue;
      if (cancelled.includes(order.clientOrderId)) continue;
      try {
        await deps.broker.cancelOrder(order.symbol, order.clientOrderId);
        ledger.updateBrokerOrderByClientId(deps.db, order.clientOrderId, { status: 'CANCELED' }, Date.now());
        cancelled.push(order.clientOrderId);
      } catch (error) {
        errors.push(`${order.clientOrderId}: ${(error as Error).message}`);
      }
    }
  } catch (error) {
    errors.push(`getOpenOrders: ${(error as Error).message}`);
  }
  return { cancelled, errors };
}

function matchIntent(intents: ledger.IntentRow[], position: PositionSnapshot): ledger.IntentRow | null {
  return matchActiveIntent(intents, position);
}

export async function killEngine(
  deps: ControlDeps,
  options: { flatten: boolean; reason: string; auditId: number },
): Promise<KillResult> {
  const nowMs = Date.now();
  const result: KillResult = {
    paused: true,
    cancelledEntries: [],
    flattenRequested: options.flatten,
    flattened: [],
    skippedUnmanaged: [],
    reconcileClean: null,
    errors: [],
  };
  applyKillFlags(deps, options.reason, nowMs);
  insertEngineEvent(deps.db, {
    atMs: nowMs,
    traceId: `ctrl:kill:${options.auditId}`,
    kind: 'KILLED',
    detail: { flatten: options.flatten, reason: options.reason, auditId: options.auditId },
  });

  // 宽池模式：先立即递增 risk_generation 同步抢占任何在途调仓，再走持久化全平重试队列（确认归零才撤保护单）
  if (deps.config.live.strategy === 'wide_portfolio_b' && deps.wideEmergency) {
    const emergency = deps.wideEmergency;
    const killOutcome = await emergency.triggerEmergencyKill(options.reason, nowMs);
    return deps.lock.run(async () => {
      try {
        const cancel = await cancelOpenEntryOrders(deps);
        result.cancelledEntries = cancel.cancelled;
        result.errors.push(...cancel.errors);

        if (options.flatten) {
          const flattenOutcome = await emergency.processPendingFlattenJobs(Date.now());
          if (flattenOutcome.retrying > 0) {
            result.errors.push(
              `WIDE_FLATTEN_RETRYING gen=${killOutcome.riskGeneration} done=${flattenOutcome.done} retrying=${flattenOutcome.retrying}`,
            );
          }
          for (let i = 0; i < flattenOutcome.done; i += 1) {
            result.flattened.push({ symbol: 'WIDE_JOB', intentId: killOutcome.riskGeneration, qty: 0, ok: true });
          }
        }

        deps.state.setPhase('RECONCILING');
        const snapshot = await deps.state.captureExchange(deps.broker);
        const report = await deps.reconciler.runCycle('periodic', snapshot);
        result.reconcileClean = report.clean;
        deps.state.recordReconcile(report, 'kill');
        await deps.state.refreshExchange(deps.broker);
        deps.logger?.(
          `[control] wide kill gen=${killOutcome.riskGeneration} flatten=${options.flatten} ` +
            `enqueued=${killOutcome.enqueuedCount} errors=${result.errors.length}`,
        );
        return result;
      } catch (error) {
        result.errors.push((error as Error).message);
        deps.logger?.(`[control] wide kill 异常: ${(error as Error).message}`);
        return result;
      } finally {
        deps.state.setKillRequested(false);
        deps.state.markIdle();
      }
    });
  }

  return deps.lock.run(async () => {
    try {
      const cancel = await cancelOpenEntryOrders(deps);
      result.cancelledEntries = cancel.cancelled;
      result.errors.push(...cancel.errors);

      deps.state.setPhase('RECONCILING');
      const snapshot = await deps.state.captureExchange(deps.broker);
      const report = await deps.reconciler.runCycle('periodic', snapshot);
      result.reconcileClean = report.clean;
      deps.state.recordReconcile(report, 'kill');

      const positions = snapshot.positions.filter((position) => Math.abs(position.positionAmt) > 0);
      const intents = ledger.openIntents(deps.db);

      for (const position of positions) {
        const intent = matchIntent(intents, position);
        if (!intent) {
          result.skippedUnmanaged.push({
            symbol: position.symbol,
            direction: position.positionAmt > 0 ? 'LONG' : 'SHORT',
            positionAmt: position.positionAmt,
          });
          continue;
        }
        if (!options.flatten) continue;
        const ok = await deps.engine.flattenPosition({
          intentId: intent.id,
          symbol: position.symbol,
          direction: position.positionAmt > 0 ? 'LONG' : 'SHORT',
          qty: Math.abs(position.positionAmt),
          reason: 'MANUAL',
          nowMs: Date.now(),
        });
        result.flattened.push({
          symbol: position.symbol,
          intentId: intent.id,
          qty: Math.abs(position.positionAmt),
          ok,
        });
        if (!ok) result.errors.push(`FLATTEN_FAILED ${position.symbol} intent=${intent.id}`);
      }

      await deps.state.refreshExchange(deps.broker);
      deps.logger?.(
        `[control] kill flatten=${options.flatten} cancelled=${result.cancelledEntries.length} ` +
          `flattened=${result.flattened.length} unmanaged=${result.skippedUnmanaged.length}`,
      );
      return result;
    } catch (error) {
      result.errors.push((error as Error).message);
      deps.logger?.(`[control] kill 异常: ${(error as Error).message}`);
      return result;
    } finally {
      deps.state.setKillRequested(false);
      deps.state.markIdle();
    }
  });
}