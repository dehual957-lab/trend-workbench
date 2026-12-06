/**
 * 多策略并发调度与分型路由执行器（4h + 1h 双轨共享调度）。
 *
 * 硬安全不变量：
 *   1. 同一币种全局最多持有 1 个仓位，多个策略绝不互相打架；
 *   2. 同一根 K 线多策略同时命中时，严格按 priority 降序仲裁，只取最高优先级信号；
 *   3. 严格执行 maxConcurrentPositions (<=3)、maxSameDirectionPositions (<=2)、
 *      maxNotionalPct (<=90%)、1× 逐仓及现有 RiskLedger 全部日亏/总回撤/连亏熔断；
 *   4. 所有持仓动态管理（F1 16h 强平、C4 4h 追踪、C1 半通道/3R减半/中枢护盘、P1 中枢护盘/追踪）
 *      均在开新仓前优先执行，且每笔决策与意图均持久化 strategy_id 与 coin_archetype。
 */
import {
  computeDegradeConfigHash,
  resolveMaxSlotNotionalPct,
  resolvePoolIdForSymbol,
  type RuntimeConfig,
  type SymbolConfig,
} from '../config.ts';
import type { Db } from '../db/client.ts';
import * as ledger from '../db/ledger.ts';
import { insertEngineEvent, traceIdFor, upsertDecisionAudit } from '../db/audit.ts';
import {
  readStrategyOverrides,
  type RuntimeStrategyOverrides,
  type SymbolStrategyOverride,
} from '../db/strategy-store.ts';
import type { BrokerAdapter, ExchangeSymbolFilters, Kline } from '../brokers/types.ts';
import type { ExecutionEngine, ExecutionTpMode } from '../execution/engine.ts';
import { applyProtectiveStopUpdate } from '../execution/trailing-stop.ts';
import { computeManagedUnrealizedPnl, evaluateGate, gateLimitsFrom, type RiskLedger } from '../risk/guard.ts';
import { PoolArbitrator, resolvePoolDefinition, type ActivePoolId } from '../risk/pool-arbiter.ts';
import type { MtmRiskStore } from '../risk/degrade-guard.ts';
import { sizePosition } from '../risk/position-sizer.ts';
import { isCoolingDown } from '../scanner/plan-store.ts';
import type { StaleGuard } from '../scanner/stale-guard.ts';
import { isCatchUpBar } from '../scanner/scheduler.ts';
import type { ScanStrategyAudit } from '../scanner/scan-audit.ts';
import type { LiveState } from '../api/state.ts';
import type { AiDecision } from '../ai/schema.ts';
import {
  archetypeLabels,
  bannedStrategiesForArchetype,
  classifyCoinArchetypeFrom4h,
  recommendedStrategiesForArchetype,
  resolveStrategiesForSymbol,
  STRATEGY_CATALOG,
  type ArchetypeMetrics,
  type CoinArchetype,
  type MultiStrategyId,
  type StrategyRoutingMode,
} from './archetype.ts';
import {
  evaluateChanTrendC1Position,
  evaluateChanTrendC1Signal,
} from './chan-trend-c1.ts';
import {
  evaluateChanPullbackP1Position,
  evaluateChanPullbackP1Signal,
} from './chan-pullback-p1.ts';
import {
  evaluateChanMtfC4Position,
  evaluateChanMtfC4Signal,
} from './chan-mtf-c4.ts';
import {
  evaluateImpulseF1Position,
  evaluateImpulseF1Signal,
} from './impulse-f1.ts';
import { causalDailyEmaSnapshot } from './donchian-trend.ts';
import {
  buildTriggerBarSnapshot,
  computeSignedSlippageBps,
  detectOrderAnomalies,
} from '../logging/diagnostics.ts';
import { captureRuntimeEnv, resolveBuildVersion } from '../logging/runtime-env.ts';
import {
  appendOrderAuditJsonl,
  insertOrderLog,
  saveOrderReplaySnapshot,
  updateOrderLogExecution,
} from '../logging/order-log-store.ts';
import type {
  ExecutionSummarySnapshot,
  MarketEnvSnapshot,
  OrderLogStage,
  ParamsSnapshot,
  StrategyCompetitionCandidate,
  StrategyContextSnapshot,
} from '../logging/order-log-types.ts';

const MS_1H = 3_600_000;
const MS_4H = 14_400_000;

export interface LiveSymbolStrategyState {
  symbol: string;
  enabled: boolean;
  archetype: CoinArchetype;
  archetypeLabelZh: string;
  archetypeLabelEn: string;
  metrics: ArchetypeMetrics;
  recommendedStrategies: MultiStrategyId[];
  bannedStrategies: MultiStrategyId[];
  activeStrategies: Array<{ strategyId: MultiStrategyId; riskWeight: number; priority: number }>;
  lastEvaluatedAtMs: number;
}

export interface MultiStrategyScanOutcome {
  symbol: string;
  outcome:
    | 'EXECUTED'
    | 'GATE_HOLD'
    | 'GATE_REJECTED'
    | 'SKIPPED_NO_PLAN'
    | 'SKIPPED_STALE'
    | 'SKIPPED_NO_TARGET_BAR'
    | 'SKIPPED_NOT_LATEST'
    | 'SKIPPED_DUPLICATE'
    | 'EXEC_FAILED'
    | 'ERROR';
  decisionId: number | null;
  gateStatus: string | null;
  detail: string;
  /** 性格分型与逐策略判定状态：扫描审计落库与控制台展示使用。 */
  archetype?: CoinArchetype | null;
  archetypeLabelZh?: string | null;
  strategies?: ScanStrategyAudit[];
}

export interface MultiStrategyRunnerDeps {
  config: RuntimeConfig;
  db: Db;
  broker: BrokerAdapter;
  engine: ExecutionEngine;
  guard: StaleGuard;
  riskLedger: RiskLedger;
  state: LiveState;
  filters: Map<string, ExchangeSymbolFilters>;
  symbols: readonly SymbolConfig[];
  log: (line: string) => void;
  alert: (level: 'INFO' | 'WARN' | 'CRITICAL', title: string, detail: string) => Promise<void>;
  archetypeRegistry: Map<string, LiveSymbolStrategyState>;
  /** 可选：深尾 MTM 降档状态机（向后兼容，缺省时按 GREEN 直通） */
  mtmStore?: MtmRiskStore;
}

export function getEffectiveMultiStrategyConfig(
  config: RuntimeConfig,
  db: Db,
): {
  preset: 'M3_QUAD' | 'M2_TRIPLE' | 'M1_4H_DUAL' | null;
  routingMode: StrategyRoutingMode;
  enabledStrategies: MultiStrategyId[];
  symbolOverrides: Record<string, SymbolStrategyOverride>;
  updatedAtMs: number | null;
} {
  const saved: RuntimeStrategyOverrides | null = readStrategyOverrides(db);
  if (saved) {
    return {
      preset: saved.preset,
      routingMode: saved.routingMode,
      enabledStrategies: saved.enabledStrategies,
      symbolOverrides: saved.symbolOverrides,
      updatedAtMs: saved.updatedAtMs,
    };
  }
  const base = config.live.multiStrategy;
  return {
    preset: base.preset,
    routingMode: base.routingMode,
    enabledStrategies: [...base.enabledStrategies],
    symbolOverrides: base.symbolOverrides,
    updatedAtMs: null,
  };
}

function barTakerBuyShare(bar: Kline | undefined): number | null {
  if (!bar) return null;
  if (bar.takerBuyVolume !== undefined && bar.volume > 0 && Number.isFinite(bar.takerBuyVolume)) {
    return Math.max(0, Math.min(1, bar.takerBuyVolume / bar.volume));
  }
  return null;
}

function latestClosedBarMs(klines: readonly Kline[]): number | null {
  let max = -1;
  for (const bar of klines) {
    if (bar.closed && bar.time > max) max = bar.time;
  }
  return max > 0 ? max * 1000 : null;
}

interface CandidateEntry {
  symbol: string;
  poolId: ActivePoolId;
  poolPriority: number;
  poolRiskPerTradePct: number;
  strategyId: MultiStrategyId;
  timeframe: '1h' | '4h';
  closedBarTimeMs: number;
  direction: 'LONG' | 'SHORT';
  entryMid: number;
  stopLoss: number;
  tp1: number;
  atrForGate: number;
  riskWeight: number;
  priority: number;
  archetype: CoinArchetype;
  archetypeLabelZh: string;
  maxHoldExitAtMs: number | null;
  signalClosePrice: number;
  referencePrice: number;
  reasoning: string;
  snapshotMeta: Record<string, unknown>;
  triggerBar: Kline | undefined;
  takerBuySource?: 'KLINE_TAKER_VOL' | 'CLV_PROXY' | null;
  strategyAudits: ScanStrategyAudit[];
}

async function runPool<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

/** 初始化或刷新全部币种的性格分型与推荐路由缓存（即使暂无持仓也可供前端读取）。 */
export function seedArchetypeRegistry(
  config: RuntimeConfig,
  db: Db,
  symbols: readonly SymbolConfig[],
  registry: Map<string, LiveSymbolStrategyState>,
  nowMs = Date.now(),
): void {
  const eff = getEffectiveMultiStrategyConfig(config, db);
  for (const sc of symbols) {
    const existing = registry.get(sc.symbol);
    const metrics = existing?.metrics ?? classifyCoinArchetypeFrom4h(sc.symbol, []);
    const arch = metrics.archetype;
    const lbl = archetypeLabels(arch);
    const symOverride = eff.symbolOverrides[sc.symbol];
    const active = resolveStrategiesForSymbol({
      symbol: sc.symbol,
      archetype: arch,
      enabledStrategies: eff.enabledStrategies,
      routingMode: eff.routingMode,
      symbolOverride: symOverride,
      customBudgets: config.live.multiStrategy.strategyBudgets,
    });
    registry.set(sc.symbol, {
      symbol: sc.symbol,
      enabled: sc.enabled && symOverride?.enabled !== false,
      archetype: arch,
      archetypeLabelZh: lbl.zh,
      archetypeLabelEn: lbl.en,
      metrics,
      recommendedStrategies: recommendedStrategiesForArchetype(arch),
      bannedStrategies: bannedStrategiesForArchetype(arch),
      activeStrategies: active,
      lastEvaluatedAtMs: existing?.lastEvaluatedAtMs ?? nowMs,
    });
  }
}

// 4h K 线在非 4h 收线整点不会变化，按最近已收盘 4h 桶缓存，将常规 1h 扫描 REST 请求量减少 2/3。
const kline4hCache = new Map<string, { bucketMs: number; klines: Kline[] }>();
const ARCHETYPE_LOOKBACK_4H_BARS = 1080; // 180 天 4h K 线（单次 Binance REST 请求上限 1500，缓存 4h 复用）

/** 校验 4h K 线集合确实包含目标已闭合 4h 桶，避免收线延迟时把未闭合数据写入缓存污染后续 3 小时。 */
function hasClosed4hBar(klines: readonly Kline[], expectedClosed4hOpenMs: number): boolean {
  const latestMs = latestClosedBarMs(klines);
  return latestMs !== null && latestMs >= expectedClosed4hOpenMs;
}

/** 清空 4h 缓存（主要用于测试隔离或强制冷刷新）。 */
export function clearKline4hCache(): void {
  kline4hCache.clear();
}

/** 启动后异步预热全部币种的 180 天滚动 ATR4h%/Beta 与宏观 60d VR12，并填好 4h 缓存，避免重启后界面空等整点。 */
export async function warmupArchetypeRegistry(params: {
  config: RuntimeConfig;
  db: Db;
  broker: BrokerAdapter;
  symbols: readonly SymbolConfig[];
  registry: Map<string, LiveSymbolStrategyState>;
  log: (line: string) => void;
}): Promise<void> {
  const { config, db, broker, symbols, registry, log } = params;
  const nowMs = Date.now();
  const latest4hBucketMs = Math.floor(nowMs / MS_4H) * MS_4H;
  const expectedClosed4hOpenMs = latest4hBucketMs - MS_4H;
  const limit4h = Math.max(ARCHETYPE_LOOKBACK_4H_BARS, config.live.analysisWindowBars);
  const eff = getEffectiveMultiStrategyConfig(config, db);

  const btc4h = await broker
    .getKlines('BTCUSDT', '4h', limit4h)
    .then((bars) => {
      if (bars.length > 0 && hasClosed4hBar(bars, expectedClosed4hOpenMs)) {
        kline4hCache.set('BTCUSDT', { bucketMs: latest4hBucketMs, klines: bars });
      }
      return bars;
    })
    .catch(() => [] as Kline[]);

  let warmed = 0;
  let drifts = 0;
  await runPool(symbols, 6, async (sc) => {
    try {
      const k4 = await broker.getKlines(sc.symbol, '4h', limit4h);
      if (k4.length === 0) return;
      if (hasClosed4hBar(k4, expectedClosed4hOpenMs)) {
        kline4hCache.set(sc.symbol, { bucketMs: latest4hBucketMs, klines: k4 });
      }
      const metrics = classifyCoinArchetypeFrom4h(sc.symbol, k4, btc4h, Date.now());
      const arch = metrics.archetype;
      const lbl = archetypeLabels(arch);
      const symOverride = eff.symbolOverrides[sc.symbol];
      const active = resolveStrategiesForSymbol({
        symbol: sc.symbol,
        archetype: arch,
        enabledStrategies: eff.enabledStrategies,
        routingMode: eff.routingMode,
        symbolOverride: symOverride,
        customBudgets: config.live.multiStrategy.strategyBudgets,
      });
      registry.set(sc.symbol, {
        symbol: sc.symbol,
        enabled: sc.enabled && symOverride?.enabled !== false,
        archetype: arch,
        archetypeLabelZh: lbl.zh,
        archetypeLabelEn: lbl.en,
        metrics,
        recommendedStrategies: recommendedStrategiesForArchetype(arch),
        bannedStrategies: bannedStrategiesForArchetype(arch),
        activeStrategies: active,
        lastEvaluatedAtMs: metrics.evaluatedAtMs ?? Date.now(),
      });
      warmed += 1;
      if (metrics.driftDetected) drifts += 1;
    } catch {
      /* 单个币预热失败不影响实盘，下根整点会自动补齐 */
    }
  });
  log(`[boot] 180d 性格分型预热完成 warmed=${warmed}/${symbols.length} drifts=${drifts}`);
}

export async function scanMultiStrategyBar(
  deps: MultiStrategyRunnerDeps,
  barOpenMs: number,
): Promise<MultiStrategyScanOutcome[]> {
  const { config, db, broker, engine, guard, riskLedger, state, filters, symbols, log, alert, archetypeRegistry, mtmStore } = deps;
  const scanStartedAtMs = Date.now();
  const barCloseMs = barOpenMs + MS_1H;
  const is4hClose = barCloseMs % MS_4H === 0;
  const bar4hOpenMs = barCloseMs - MS_4H;
  const latest4hBucketMs = Math.floor(barCloseMs / MS_4H) * MS_4H;
  const expectedClosed4hOpenMs = latest4hBucketMs - MS_4H;

  const eff = getEffectiveMultiStrategyConfig(config, db);
  const msCfg = config.live.multiStrategy;
  const c1Params = config.live.chanTrendC1;

  interface FetchedSymbolData {
    sc: SymbolConfig;
    klines1h: Kline[];
    klines4h: Kline[];
    referencePrice: number;
    fundingBps: number;
    used4hCache: boolean;
    cached4hBucketMs: number | null;
    error?: string;
  }

  const fetchLimit4h = Math.max(ARCHETYPE_LOOKBACK_4H_BARS, config.live.analysisWindowBars);
  // 首个币种拿到新鲜收盘 K 线后立即向 StaleGuard 报到，避免 16 币串行/并发总耗时被误判为「交易所收盘延迟」
  let freshReported = false;
  const reportFirstFresh = (klines1h: readonly Kline[]) => {
    if (freshReported) return;
    const closedMs = latestClosedBarMs(klines1h);
    if (closedMs !== null) {
      freshReported = true;
      guard.recordSuccess(closedMs, Date.now());
      state.touchMarket();
    }
  };

  // 并行拉取 BTC 4h（命中同 4h 桶且已闭合缓存时 0 次请求）与全部 16 币行情（并发 6，非 4h 收线复用已闭合 4h 缓存，延迟拉取 premiumIndex）
  const cachedBtc4h = kline4hCache.get('BTCUSDT');
  const btc4hPromise =
    !is4hClose && cachedBtc4h && cachedBtc4h.bucketMs === latest4hBucketMs && hasClosed4hBar(cachedBtc4h.klines, expectedClosed4hOpenMs)
      ? Promise.resolve(cachedBtc4h.klines)
      : broker
          .getKlines('BTCUSDT', '4h', fetchLimit4h)
          .then((bars) => {
            if (bars.length > 0 && hasClosed4hBar(bars, expectedClosed4hOpenMs)) {
              kline4hCache.set('BTCUSDT', { bucketMs: latest4hBucketMs, klines: bars });
            }
            return bars;
          })
          .catch(() => cachedBtc4h?.klines ?? ([] as Kline[]));

  const [btc4h, fetched] = await Promise.all([
    btc4hPromise,
    runPool(symbols, 6, async (sc): Promise<FetchedSymbolData> => {
      try {
        const cached4h = kline4hCache.get(sc.symbol);
        const cacheValid =
          !is4hClose &&
          cached4h !== undefined &&
          cached4h.bucketMs === latest4hBucketMs &&
          hasClosed4hBar(cached4h.klines, expectedClosed4hOpenMs);
        const k1Promise = broker.getKlines(sc.symbol, '1h', Math.max(600, config.live.analysisWindowBars)).then((k1) => {
          reportFirstFresh(k1);
          return k1;
        });
        const k4Promise = cacheValid
          ? Promise.resolve(cached4h.klines)
          : broker.getKlines(sc.symbol, '4h', fetchLimit4h).then((k4) => {
              if (k4.length > 0 && hasClosed4hBar(k4, expectedClosed4hOpenMs)) {
                kline4hCache.set(sc.symbol, { bucketMs: latest4hBucketMs, klines: k4 });
              }
              return k4;
            });
        const [k1, k4] = await Promise.all([k1Promise, k4Promise]);
        const latest1h = k1.filter((b) => b.closed).at(-1);
        return {
          sc,
          klines1h: k1,
          klines4h: k4,
          referencePrice: latest1h?.close ?? 0,
          fundingBps: 0,
          used4hCache: cacheValid,
          cached4hBucketMs: cacheValid ? cached4h?.bucketMs ?? null : latest4hBucketMs,
        };
      } catch (error) {
        return {
          sc,
          klines1h: [],
          klines4h: [],
          referencePrice: 0,
          fundingBps: 0,
          used4hCache: false,
          cached4hBucketMs: null,
          error: (error as Error).message,
        };
      }
    }),
  ]);

  const dataBySymbol = new Map<string, FetchedSymbolData>();
  let anySuccess = false;
  for (const item of fetched) {
    dataBySymbol.set(item.sc.symbol, item);
    if (!item.error && item.klines1h.length > 0) {
      anySuccess = true;
    }
  }

  if (anySuccess) {
    if (!freshReported) {
      guard.recordSuccess(null, Date.now());
      state.touchMarket();
    }
  } else {
    guard.recordError('multi_strategy 全部标的 K 线拉取失败');
  }
  ledger.updateHealth(db, { feedStatus: guard.state().status }, Date.now());

  // ---------- Phase 1: 优先管理全部已有持仓（不受行情健康门控阻断，已有仓位必须善始善终） ----------
  const openIntentsBefore = ledger.openIntents(db);
  const activePositions = await broker.getPositions().catch(() => []);
  const results = new Map<string, MultiStrategyScanOutcome>();
  let phase1Mutated = false;

  const fireAlert = (level: 'INFO' | 'WARN' | 'CRITICAL', title: string, detail: string) => {
    void alert(level, title, detail).catch((err) => {
      log(`[multi:alert] 异步通知失败 (${title}): ${(err as Error).message}`);
    });
  };

  const applyStopOrFlatten = async (params: {
    intent: ledger.IntentRow;
    direction: 'LONG' | 'SHORT';
    stratId: MultiStrategyId;
    candidateStop: number;
    stopDriver: string;
    allowSamePriceResize?: boolean;
    markPrice: number;
    positionQty: number;
    filters: ExchangeSymbolFilters;
    traceId: string;
  }) => {
    const res = await applyProtectiveStopUpdate({
      db,
      broker,
      intent: params.intent,
      candidateStop: params.candidateStop,
      stopDriver: params.stopDriver,
      allowSamePriceResize: params.allowSamePriceResize,
      markPrice: params.markPrice,
      positionQty: params.positionQty,
      filters: params.filters,
      workingType: config.live.protection.workingType,
      traceId: params.traceId,
      logger: log,
    });
    if (res.status === 'BREACHED_FLATTEN') {
      const flattened = await engine.flattenPosition({
        intentId: params.intent.id,
        symbol: params.intent.symbol,
        direction: params.direction,
        qty: params.positionQty,
        reason: 'STOP_LOSS',
        nowMs: Date.now(),
      });
      phase1Mutated = true;
      log(
        `[multi:${STRATEGY_CATALOG[params.stratId].code}] ${params.intent.symbol} 新止损 ${res.nextStop} 穿透标记价 ${params.markPrice}，穿透即平 flattened=${flattened}`,
      );
      fireAlert(
        'WARN',
        `移动止损穿透即平 ${params.intent.symbol} [${STRATEGY_CATALOG[params.stratId].code}]`,
        `新止损 ${res.nextStop} 已穿透标记价 ${params.markPrice}（driver=${params.stopDriver}），reduceOnly 平仓=${flattened}`,
      );
    } else if (res.status === 'UPDATED') {
      phase1Mutated = true;
    }
    return res;
  };

  for (const intent of openIntentsBefore) {
    if (intent.state !== 'EXIT_PROTECTED') {
      const stratId = (intent.strategy_id || 'chan_trend_c1_4h') as MultiStrategyId;
      results.set(intent.symbol, {
        symbol: intent.symbol,
        outcome: 'SKIPPED_NO_PLAN',
        decisionId: intent.decision_id,
        gateStatus: null,
        detail: `已有未结意图 #${intent.id} (${intent.state})`,
        archetype: archetypeRegistry.get(intent.symbol)?.archetype ?? null,
        archetypeLabelZh: archetypeRegistry.get(intent.symbol)?.archetypeLabelZh ?? null,
        strategies: [
          {
            strategyId: stratId,
            code: STRATEGY_CATALOG[stratId]?.code ?? stratId,
            status: 'POSITION_MANAGED',
            detail: intent.state,
          },
        ],
      });
      continue;
    }

    const symData = dataBySymbol.get(intent.symbol);
    const symFilters = filters.get(intent.symbol);
    const direction: 'LONG' | 'SHORT' = intent.side === 'BUY' ? 'LONG' : 'SHORT';
    const pos = activePositions.find(
      (p) => p.symbol === intent.symbol && Math.abs(p.positionAmt) > 0 && (p.positionAmt > 0 ? 'LONG' : 'SHORT') === direction,
    );
    const stratId = (intent.strategy_id || 'chan_trend_c1_4h') as MultiStrategyId;
    const traceId = traceIdFor(intent.symbol, is4hClose ? '4h' : '1h', barOpenMs);

    // F1 16h 时间退出仅依赖持仓时钟，即使单币行情拉取失败或行情门禁熔断也必须准点平仓
    if (pos && stratId === 'impulse_f1_1h') {
      const posQty = Math.abs(pos.positionAmt);
      try {
        const dec = evaluateImpulseF1Position({
          entryTimeMs: intent.created_at_ms,
          nowMs: barCloseMs,
          maxHoldExitAtMs: intent.max_hold_exit_at_ms,
          maxHoldHours: msCfg.f1.maxHoldHours,
        });
        if (dec.action === 'EXIT_MARKET') {
          insertEngineEvent(db, {
            atMs: Date.now(),
            traceId,
            kind: 'TIME_STOP_16H_EXIT',
            symbol: intent.symbol,
            decisionId: intent.decision_id,
            intentId: intent.id,
            detail: { strategyId: stratId, heldHours: dec.heldHours, detail: dec.detail },
          });
          const flattened = await engine.flattenPosition({
            intentId: intent.id,
            symbol: intent.symbol,
            direction,
            qty: posQty,
            reason: 'TIME_STOP_16H',
            nowMs: Date.now(),
          });
          phase1Mutated = true;
          log(`[multi:F1] ${intent.symbol} 16h 时间退出 flattened=${flattened}`);
        }
      } catch (err) {
        log(`[multi] ${intent.symbol} 持仓管理异常 (${stratId}): ${(err as Error).message}`);
      }
    } else if (pos && symData && !symData.error && symFilters) {
      const posQty = Math.abs(pos.positionAmt);
      const markPrice = pos.markPrice > 0 ? pos.markPrice : symData.referencePrice;
      const entryPrice = intent.avg_entry_price ?? pos.entryPrice ?? intent.planned_entry;
      const initialStop = intent.initial_stop ?? intent.planned_stop;

      try {
        if (stratId === 'chan_mtf_c4_1h') {
          const dec = evaluateChanMtfC4Position({
            direction,
            entryPrice,
            currentStop: intent.planned_stop,
            entryTimeMs: intent.created_at_ms,
            closedBarTimeMs: barOpenMs,
            candles1h: symData.klines1h,
            candles4h: symData.klines4h,
            params: msCfg.c4,
          });
          if (dec.action === 'TIGHTEN_STOP' && dec.stopChanged) {
            await applyStopOrFlatten({
              intent,
              direction,
              stratId,
              candidateStop: dec.nextStop,
              stopDriver: dec.stopDriver ?? 'TRAIL_4H_3_0',
              markPrice,
              positionQty: posQty,
              filters: symFilters,
              traceId,
            });
          }
        } else if (stratId === 'chan_pullback_p1_4h' && is4hClose) {
          const dec = evaluateChanPullbackP1Position({
            direction,
            entryPrice,
            currentStop: intent.planned_stop,
            entryTimeMs: Math.floor(intent.created_at_ms / MS_4H) * MS_4H,
            closedBarTimeMs: bar4hOpenMs,
            candles4h: symData.klines4h,
            params: msCfg.p1,
          });
          if (dec.action === 'TIGHTEN_STOP' && dec.stopChanged) {
            await applyStopOrFlatten({
              intent,
              direction,
              stratId,
              candidateStop: dec.nextStop,
              stopDriver: dec.stopDriver ?? 'TRAIL_3_0',
              markPrice,
              positionQty: posQty,
              filters: symFilters,
              traceId,
            });
          }
        } else if (stratId === 'chan_trend_c1_4h' && is4hClose) {
          const dec = evaluateChanTrendC1Position({
            direction,
            entryPrice,
            initialStop,
            currentStop: intent.planned_stop,
            entryTimeMs: Math.floor(intent.created_at_ms / MS_4H) * MS_4H,
            closedBarTimeMs: bar4hOpenMs,
            candles4h: symData.klines4h,
            divergenceTrimDone: Number(intent.divergence_trim_done ?? 0) === 1,
            params: c1Params,
          });
          if (dec.action === 'EXIT_MARKET') {
            insertEngineEvent(db, {
              atMs: Date.now(),
              traceId,
              kind: 'DONCHIAN_HALF_EXIT',
              symbol: intent.symbol,
              decisionId: intent.decision_id,
              intentId: intent.id,
              detail: { strategyId: stratId, direction, halfLow: dec.halfLow, detail: dec.detail },
            });
            await engine.flattenPosition({
              intentId: intent.id,
              symbol: intent.symbol,
              direction,
              qty: posQty,
              reason: 'DONCHIAN_HALF',
              nowMs: Date.now(),
            });
            phase1Mutated = true;
          } else if (dec.action === 'PARTIAL_TRIM_AND_TIGHTEN') {
            const trim = await engine.executePartialTrim({
              intentId: intent.id,
              symbol: intent.symbol,
              direction,
              positionQty: posQty,
              fraction: dec.trimFraction ?? c1Params.divergenceTrimFraction,
              markPrice,
              filters: symFilters,
              reason: 'stroke_divergence_3r_trim',
              traceId,
            });
            if (trim.status === 'TRIMMED' || trim.status === 'FALLBACK_TIGHTEN_ONLY') {
              phase1Mutated = true;
              ledger.updateIntent(db, intent.id, { divergenceTrimDone: true }, Date.now());
              const refreshed = ledger.getIntent(db, intent.id) ?? intent;
              await applyStopOrFlatten({
                intent: refreshed,
                direction,
                stratId,
                candidateStop: dec.nextStop,
                stopDriver: dec.stopDriver ?? 'POST_TRIM_TRAIL_1_8',
                allowSamePriceResize: trim.status === 'TRIMMED',
                markPrice,
                positionQty: trim.remainingQty > 0 ? trim.remainingQty : posQty,
                filters: symFilters,
                traceId,
              });
            }
          } else if (dec.action === 'TIGHTEN_STOP' && dec.stopChanged) {
            await applyStopOrFlatten({
              intent,
              direction,
              stratId,
              candidateStop: dec.nextStop,
              stopDriver: dec.stopDriver ?? 'CENTER_PROTECT',
              markPrice,
              positionQty: posQty,
              filters: symFilters,
              traceId,
            });
          }
        }
      } catch (err) {
        log(`[multi] ${intent.symbol} 持仓管理异常 (${stratId}): ${(err as Error).message}`);
      }
    }

    results.set(intent.symbol, {
      symbol: intent.symbol,
      outcome: 'SKIPPED_NO_PLAN',
      decisionId: intent.decision_id,
      gateStatus: null,
      detail: `已有活跃仓位 #${intent.id} (${stratId})，已执行持仓维护`,
      archetype: archetypeRegistry.get(intent.symbol)?.archetype ?? null,
      archetypeLabelZh: archetypeRegistry.get(intent.symbol)?.archetypeLabelZh ?? null,
      strategies: [
        {
          strategyId: stratId,
          code: STRATEGY_CATALOG[stratId]?.code ?? stratId,
          status: 'POSITION_MANAGED',
          detail: pos ? '持仓维护完成' : '交易所暂无对应持仓',
        },
      ],
    });
  }

  if (phase1Mutated) {
    await state.refreshExchange(broker);
  }

  // 行情健康门控仅阻断新开仓，绝不阻断上述 Phase 1 已有持仓保护与时间退出
  if (!guard.isHealthy) {
    return symbols.map(
      (sc) =>
        results.get(sc.symbol) ?? {
          symbol: sc.symbol,
          outcome: 'SKIPPED_STALE',
          decisionId: null,
          gateStatus: null,
          detail: guard.state().detail,
        },
    );
  }

  // ---------- Phase 2: 评估所有空仓币种的分型/逻辑池路由策略并汇总候选信号 ----------
  const openSymbolsAfterManage = new Set(ledger.openIntents(db).map((i) => i.symbol));
  const candidates: CandidateEntry[] = [];
  const targetSec1h = Math.floor(barOpenMs / 1000);
  const premiumBySymbol = new Map<string, Awaited<ReturnType<BrokerAdapter['getPremiumIndex']>> | null>();
  // 币种 >= 11 时批量拉取全市场 premiumIndex（10 权重替代 40×1 权重，且避免 Phase 2 逐币串行等待）
  if (symbols.length >= 11 && broker.getAllPremiumIndices) {
    try {
      const batch = await broker.getAllPremiumIndices();
      for (const [k, v] of batch) premiumBySymbol.set(k, v);
    } catch (error) {
      log(`[multi] 批量拉取 premiumIndex 失败，回退逐币按需拉取: ${(error as Error).message}`);
    }
  }
  const getLivePremium = async (sym: string) => {
    if (premiumBySymbol.has(sym)) return premiumBySymbol.get(sym) ?? null;
    const prem = await broker.getPremiumIndex(sym).catch(() => null);
    premiumBySymbol.set(sym, prem);
    return prem;
  };

  for (const sc of symbols) {
    const sym = sc.symbol;
    const data = dataBySymbol.get(sym);
    if (!data || data.error || data.klines1h.length === 0) {
      if (!results.has(sym)) {
        results.set(sym, {
          symbol: sym,
          outcome: 'SKIPPED_STALE',
          decisionId: null,
          gateStatus: null,
          detail: `行情拉取失败: ${data?.error ?? '无数据'}`,
          archetype: archetypeRegistry.get(sym)?.archetype ?? null,
          archetypeLabelZh: archetypeRegistry.get(sym)?.archetypeLabelZh ?? null,
          strategies: (archetypeRegistry.get(sym)?.activeStrategies ?? []).map((assign) => ({
            strategyId: assign.strategyId,
            code: STRATEGY_CATALOG[assign.strategyId].code,
            status: 'NO_DATA',
          })),
        });
      }
      continue;
    }

    // 刷新该币种分型与推荐状态（若启用逻辑双池，OOS_4H 强制走 UNIFORM 绕过旧 ARCHETYPE_AUTO 的 C 类 P1 禁令）
    const metrics = classifyCoinArchetypeFrom4h(sym, data.klines4h, btc4h);
    const arch = metrics.archetype;
    const lbl = archetypeLabels(arch);
    const symOverride = eff.symbolOverrides[sym];
    const resolvedPoolId: ActivePoolId = config.live.pools?.enabled
      ? (resolvePoolIdForSymbol(config.live, sym) ?? 'LEGACY')
      : 'LEGACY';
    const poolDef = resolvePoolDefinition(config.live, resolvedPoolId);
    const poolPriority = poolDef?.priority ?? 100;
    const poolRiskPerTradePct = poolDef?.riskPerTradePct ?? config.live.riskPerTradePct;

    const assignments =
      poolDef && poolDef.routingMode === 'UNIFORM'
        ? poolDef.strategies.map((sid) => ({
            strategyId: sid,
            riskWeight: msCfg.strategyBudgets[sid]?.riskWeight ?? STRATEGY_CATALOG[sid].defaultRiskWeight,
            priority: msCfg.strategyBudgets[sid]?.priority ?? STRATEGY_CATALOG[sid].defaultPriority,
          })).sort((a, b) => b.priority - a.priority)
        : resolveStrategiesForSymbol({
            symbol: sym,
            archetype: arch,
            enabledStrategies: poolDef ? poolDef.strategies : eff.enabledStrategies,
            routingMode: eff.routingMode,
            symbolOverride: symOverride,
            customBudgets: msCfg.strategyBudgets,
          });
    archetypeRegistry.set(sym, {
      symbol: sym,
      enabled: sc.enabled && symOverride?.enabled !== false,
      archetype: arch,
      archetypeLabelZh: lbl.zh,
      archetypeLabelEn: lbl.en,
      metrics,
      recommendedStrategies: recommendedStrategiesForArchetype(arch),
      bannedStrategies: bannedStrategiesForArchetype(arch),
      activeStrategies: assignments,
      lastEvaluatedAtMs: Date.now(),
    });

    if (openSymbolsAfterManage.has(sym)) continue;
    if (!sc.enabled || symOverride?.enabled === false || assignments.length === 0) {
      results.set(sym, {
        symbol: sym,
        outcome: 'SKIPPED_NO_PLAN',
        decisionId: null,
        gateStatus: null,
        detail: `分型 ${lbl.zh}，当前未分配启用策略`,
        archetype: arch,
        archetypeLabelZh: lbl.zh,
        strategies: assignments.map((assign) => ({
          strategyId: assign.strategyId,
          code: STRATEGY_CATALOG[assign.strategyId].code,
          status: 'NOT_SCHEDULED',
          detail: '策略未启用或该分型未分配',
        })),
      });
      continue;
    }

    const closed1hTimes = data.klines1h.filter((b) => b.closed).map((b) => b.time);
    if (!closed1hTimes.includes(targetSec1h)) {
      results.set(sym, {
        symbol: sym,
        outcome: 'SKIPPED_NO_TARGET_BAR',
        decisionId: null,
        gateStatus: null,
        detail: `目标 1h K 线 ${targetSec1h} 未收盘`,
        archetype: arch,
        archetypeLabelZh: lbl.zh,
        strategies: assignments.map((assign) => ({
          strategyId: assign.strategyId,
          code: STRATEGY_CATALOG[assign.strategyId].code,
          status: 'MISSING_TARGET_BAR',
        })),
      });
      continue;
    }
    const latestClosed1h = closed1hTimes.at(-1) ?? null;
    if (latestClosed1h === null || isCatchUpBar(targetSec1h * 1000, latestClosed1h * 1000)) {
      results.set(sym, {
        symbol: sym,
        outcome: 'SKIPPED_NOT_LATEST',
        decisionId: null,
        gateStatus: null,
        detail: `目标 1h K 线 ${targetSec1h} 非最新收盘 (${latestClosed1h})，跳过补跑开仓`,
        archetype: arch,
        archetypeLabelZh: lbl.zh,
        strategies: assignments.map((assign) => ({
          strategyId: assign.strategyId,
          code: STRATEGY_CATALOG[assign.strategyId].code,
          status: 'SKIPPED_NOT_LATEST',
        })),
      });
      continue;
    }

    const latest1hBar = data.klines1h.find((b) => b.time === targetSec1h);
    const targetSec4h = Math.floor(bar4hOpenMs / 1000);
    const latest4hBar = is4hClose ? data.klines4h.find((b) => b.time === targetSec4h && b.closed) : undefined;

    // 按优先级遍历该币种分配的策略，同一币种只取优先级最高的第一个触发信号（严防互相打架）
    let matchedForSymbol: CandidateEntry | null = null;
    const strategyAudits: ScanStrategyAudit[] = [];
    for (const assign of assignments) {
      const sid = assign.strategyId;
      const code = STRATEGY_CATALOG[sid].code;
      const stratMeta = STRATEGY_CATALOG[sid];
      if (stratMeta.interval === '4h' && (!is4hClose || !latest4hBar)) {
        strategyAudits.push({ strategyId: sid, code, status: 'NOT_SCHEDULED', detail: '4h 策略仅在 4h 收线评估' });
        continue;
      }

      const coolKey = `${sym}:${sid}`;
      if (isCoolingDown(db, coolKey, barOpenMs)) {
        strategyAudits.push({ strategyId: sid, code, status: 'COOLDOWN' });
        continue;
      }

      if (sid === 'chan_trend_c1_4h') {
        const res = evaluateChanTrendC1Signal({
          symbol: sym,
          closedBarTimeMs: bar4hOpenMs,
          candles4h: data.klines4h,
          referencePrice: data.referencePrice,
          params: c1Params,
        });
        if (res.hasSignal) {
          strategyAudits.push({ strategyId: sid, code, status: 'SIGNAL', detail: res.direction });
          const dailyEma = causalDailyEmaSnapshot(data.klines4h, bar4hOpenMs);
          matchedForSymbol = {
            symbol: sym,
            poolId: resolvedPoolId,
            poolPriority,
            poolRiskPerTradePct,
            strategyId: sid,
            timeframe: '4h',
            closedBarTimeMs: bar4hOpenMs,
            direction: res.direction,
            entryMid: res.entryMid,
            stopLoss: res.stopLoss,
            tp1: res.tp1,
            atrForGate: res.atr14,
            riskWeight: assign.riskWeight,
            priority: assign.priority,
            archetype: arch,
            archetypeLabelZh: lbl.zh,
            maxHoldExitAtMs: null,
            signalClosePrice: data.referencePrice,
            referencePrice: data.referencePrice,
            reasoning: `C1_4H_N45(${lbl.zh}, htf=${res.htfDirection}, dualCenter=OUTSIDE)`,
            snapshotMeta: {
              strategy: sid,
              archetype: arch,
              upper: res.upper,
              lower: res.lower,
              halfLow: res.halfLow,
              halfHigh: res.halfHigh,
              atr14: res.atr14,
              htfDirection: res.htfDirection,
              dailyEma,
              dualCenter: res.dualCenter,
              divergence: res.divergence,
              barsUsed: res.barsUsed,
            },
            triggerBar: latest4hBar,
            takerBuySource: null,
            strategyAudits,
          };
          break;
        }
        strategyAudits.push({ strategyId: sid, code, status: res.reason, detail: res.htfDirection });
      } else if (sid === 'chan_pullback_p1_4h') {
        const res = evaluateChanPullbackP1Signal({
          symbol: sym,
          closedBarTimeMs: bar4hOpenMs,
          candles4h: data.klines4h,
          referencePrice: data.referencePrice,
          takerBuyShare: barTakerBuyShare(latest4hBar),
          params: msCfg.p1,
        });
        if (res.hasSignal) {
          strategyAudits.push({ strategyId: sid, code, status: 'SIGNAL', detail: res.direction });
          const dailyEma = causalDailyEmaSnapshot(data.klines4h, bar4hOpenMs);
          matchedForSymbol = {
            symbol: sym,
            poolId: resolvedPoolId,
            poolPriority,
            poolRiskPerTradePct,
            strategyId: sid,
            timeframe: '4h',
            closedBarTimeMs: bar4hOpenMs,
            direction: res.direction,
            entryMid: res.entryMid,
            stopLoss: res.stopLoss,
            tp1: res.tp1,
            atrForGate: res.atr14,
            riskWeight: assign.riskWeight,
            priority: assign.priority,
            archetype: arch,
            archetypeLabelZh: lbl.zh,
            maxHoldExitAtMs: null,
            signalClosePrice: data.referencePrice,
            referencePrice: data.referencePrice,
            reasoning: `P1_4H_PULLBACK(${lbl.zh}, htf=${res.htfDirection}, tbs=${res.takerBuyShare.toFixed(2)})`,
            snapshotMeta: {
              strategy: sid,
              archetype: arch,
              centerLow: res.centerLow,
              centerHigh: res.centerHigh,
              zoneLow: res.zoneLow ?? null,
              zoneHigh: res.zoneHigh ?? null,
              atr14: res.atr14,
              shockRatio: res.shockRatio ?? null,
              htfDirection: res.htfDirection,
              dailyEma,
              tbs: res.takerBuyShare,
              takerBuySource: res.takerBuySource ?? null,
              barsUsed: res.barsUsed,
            },
            triggerBar: latest4hBar,
            takerBuySource: res.takerBuySource ?? null,
            strategyAudits,
          };
          break;
        }
        strategyAudits.push({ strategyId: sid, code, status: res.reason, detail: res.htfDirection });
      } else if (sid === 'chan_mtf_c4_1h') {
        const res = evaluateChanMtfC4Signal({
          symbol: sym,
          closedBarTimeMs: barOpenMs,
          candles1h: data.klines1h,
          candles4h: data.klines4h,
          referencePrice: data.referencePrice,
          takerBuyShare1h: barTakerBuyShare(latest1hBar),
          fundingBps: data.fundingBps,
          params: msCfg.c4,
        });
        if (res.hasSignal) {
          // 懒加载并校验实时资金费率：若拥挤或拉取失败则不 break，允许评估该币种后续低优先级策略
          const livePrem = await getLivePremium(sym);
          if (!livePrem || !(livePrem.markPrice > 0)) {
            strategyAudits.push({ strategyId: sid, code, status: 'PREMIUM_UNAVAILABLE', detail: 'fail-closed' });
            log(`[multi:C4] ${sym} 无法获取实时资金费率/标记价(premiumIndex)，fail-closed 跳过 C4，继续评估后备策略`);
            continue;
          }
          const liveFundingBps = livePrem.fundingRate8h * 10_000;
          const crowdedLong = res.direction === 'LONG' && liveFundingBps > msCfg.c4.maxLongFundingBps;
          const crowdedShort = res.direction === 'SHORT' && liveFundingBps < msCfg.c4.minShortFundingBps;
          if (crowdedLong || crowdedShort) {
            strategyAudits.push({ strategyId: sid, code, status: 'FUNDING_CROWDED', detail: `${liveFundingBps.toFixed(2)}bps` });
            log(
              `[multi:C4] ${sym} ${res.direction} 资金费率拥挤(${liveFundingBps.toFixed(2)}bps 超出 [${msCfg.c4.minShortFundingBps}, ${msCfg.c4.maxLongFundingBps}])，跳过 C4 并继续评估后备策略`,
            );
            continue;
          }
          strategyAudits.push({ strategyId: sid, code, status: 'SIGNAL', detail: res.direction });
          const dailyEma = causalDailyEmaSnapshot(data.klines4h, barCloseMs - MS_4H);
          matchedForSymbol = {
            symbol: sym,
            poolId: resolvedPoolId,
            poolPriority,
            poolRiskPerTradePct,
            strategyId: sid,
            timeframe: '1h',
            closedBarTimeMs: barOpenMs,
            direction: res.direction,
            entryMid: res.entryMid,
            stopLoss: res.stopLoss,
            tp1: res.tp1,
            atrForGate: res.atr1h,
            riskWeight: assign.riskWeight,
            priority: assign.priority,
            archetype: arch,
            archetypeLabelZh: lbl.zh,
            maxHoldExitAtMs: null,
            signalClosePrice: data.referencePrice,
            referencePrice: data.referencePrice,
            reasoning: `C4_MTF_1H(${lbl.zh}, htf=${res.htfDirection}, tbs=${res.takerBuyShare.toFixed(2)}, fund=${liveFundingBps.toFixed(2)}bp)`,
            snapshotMeta: {
              strategy: sid,
              archetype: arch,
              atr1h: res.atr1h,
              atr4h: res.atr4h,
              fundingBps: liveFundingBps,
              center4hLow: res.center4hLow ?? null,
              center4hHigh: res.center4hHigh ?? null,
              zone4hLow: res.zone4hLow ?? null,
              zone4hHigh: res.zone4hHigh ?? null,
              shock4hRatio: res.shock4hRatio ?? null,
              causal4hCloseBoundaryMs: res.causal4hCloseBoundaryMs ?? null,
              latest1hStroke: res.latest1hStroke ?? null,
              htfDirection: res.htfDirection,
              dailyEma,
              takerBuyShare: res.takerBuyShare,
              takerBuySource: res.takerBuySource ?? null,
            },
            triggerBar: latest1hBar,
            takerBuySource: res.takerBuySource ?? null,
            strategyAudits,
          };
          break;
        }
        strategyAudits.push({ strategyId: sid, code, status: res.reason, detail: res.htfDirection });
      } else if (sid === 'impulse_f1_1h') {
        const res = evaluateImpulseF1Signal({
          symbol: sym,
          closedBarTimeMs: barOpenMs,
          candles1h: data.klines1h,
          referencePrice: data.referencePrice,
          params: msCfg.f1,
        });
        if (res.hasSignal) {
          strategyAudits.push({ strategyId: sid, code, status: 'SIGNAL', detail: res.direction });
          matchedForSymbol = {
            symbol: sym,
            poolId: resolvedPoolId,
            poolPriority,
            poolRiskPerTradePct,
            strategyId: sid,
            timeframe: '1h',
            closedBarTimeMs: barOpenMs,
            direction: res.direction,
            entryMid: res.entryMid,
            stopLoss: res.stopLoss,
            tp1: res.tp1,
            atrForGate: res.atr1h,
            riskWeight: assign.riskWeight,
            priority: assign.priority,
            archetype: arch,
            archetypeLabelZh: lbl.zh,
            maxHoldExitAtMs: Date.now() + res.maxHoldMs,
            signalClosePrice: data.referencePrice,
            referencePrice: data.referencePrice,
            reasoning: `F1_1H_IMPULSE(${lbl.zh}, |body|/ATR=${res.bodyAtrRatio.toFixed(2)}, hold=${msCfg.f1.maxHoldHours}h)`,
            snapshotMeta: {
              strategy: sid,
              archetype: arch,
              atr1h: res.atr1h,
              bodyAtrRatio: res.bodyAtrRatio,
              maxHoldHours: msCfg.f1.maxHoldHours,
              maxHoldMs: res.maxHoldMs,
            },
            triggerBar: latest1hBar,
            takerBuySource: null,
            strategyAudits,
          };
          break;
        }
        strategyAudits.push({ strategyId: sid, code, status: res.reason });
      }
    }

    // 已命中更高优先级策略时，后续策略本轮不再评估，显式标记避免被误解为「无信号」。
    for (const assign of assignments.slice(strategyAudits.length)) {
      strategyAudits.push({
        strategyId: assign.strategyId,
        code: STRATEGY_CATALOG[assign.strategyId].code,
        status: 'LOWER_PRIORITY_SKIPPED',
      });
    }

    if (matchedForSymbol) {
      candidates.push(matchedForSymbol);
    } else {
      results.set(sym, {
        symbol: sym,
        outcome: 'SKIPPED_NO_PLAN',
        decisionId: null,
        gateStatus: null,
        detail: `${lbl.zh} · 本根无信号 (${assignments.map((a) => STRATEGY_CATALOG[a.strategyId].code).join('+')})`,
        archetype: arch,
        archetypeLabelZh: lbl.zh,
        strategies: strategyAudits,
      });
    }
  }

  // ---------- Phase 3: 池优先级/策略优先级确定性排序 + 双池配额/开放风险/MTM 降档仲裁执行 ----------
  candidates.sort((a, b) => b.poolPriority - a.poolPriority || b.priority - a.priority || a.symbol.localeCompare(b.symbol));
  const roundCandidatesBrief: StrategyCompetitionCandidate[] = candidates.map((c, idx) => ({
    symbol: c.symbol,
    strategyId: c.strategyId,
    strategyCode: STRATEGY_CATALOG[c.strategyId].code,
    direction: c.direction,
    priority: c.priority,
    riskWeight: c.riskWeight,
    selectedRank: idx + 1,
  }));
  const buildVersion = resolveBuildVersion(config);
  const scanTraceId = `scan:${barCloseMs}`;

  if (candidates.length > 0) {
    let account = await broker.getAccount();
    let rawEquityUsd =
      config.live.equitySource === 'EXCHANGE' && account.totalEquityUsd > 0
        ? account.totalEquityUsd
        : config.live.accountEquityUsd;
    const managedUnrealizedPnlUsd = computeManagedUnrealizedPnl(
      activePositions,
      ledger.openIntents(db),
      account.unrealizedPnlUsd,
    );
    let riskUnrealizedPnlUsd =
      config.live.equityCapUsd !== null && config.live.equityCapUsd > 0
        ? managedUnrealizedPnlUsd
        : account.unrealizedPnlUsd;
    // 双轨解耦：
    //   1) 绩效回撤轨（strategyNavUsd）：免疫外部划转与同账户非托管手工仓，专供回撤熔断、次日基准与 MTM 降档；
    //   2) 执行仓位轨（sizingEquityUsd）：保守取 min(rawEquityUsd, strategyNavUsd, cap)，外部出金后绝不超额下注。
    let strategyNavUsd = riskLedger.strategyNavUsd(
      rawEquityUsd,
      riskUnrealizedPnlUsd,
      config.live.equityCapUsd,
    );
    let effectiveEquityUsd = riskLedger.effectiveEquityUsd(
      rawEquityUsd,
      riskUnrealizedPnlUsd,
      config.live.equityCapUsd,
    );
    let sizingEquityUsd =
      config.live.equityCapUsd !== null && config.live.equityCapUsd > 0
        ? Math.min(effectiveEquityUsd, config.live.equityCapUsd)
        : effectiveEquityUsd;
    if (
      config.live.equityCapUsd !== null &&
      config.live.equityCapUsd > 0 &&
      rawEquityUsd < strategyNavUsd * 0.9
    ) {
      log(
        `[risk] 检测到外部资金划出: rawEquity=${rawEquityUsd.toFixed(2)} < strategyNav=${strategyNavUsd.toFixed(2)} ` +
          `(available=${account.availableUsd.toFixed(2)})，保持策略回撤独立核算，开仓将按可用保证金约束`,
      );
      insertEngineEvent(db, {
        atMs: Date.now(),
        traceId: scanTraceId,
        kind: 'EXTERNAL_OUTFLOW_WARNING',
        detail: {
          rawEquityUsd: Number(rawEquityUsd.toFixed(2)),
          strategyNavUsd: Number(strategyNavUsd.toFixed(2)),
          availableUsd: Number(account.availableUsd.toFixed(2)),
          equityCapUsd: config.live.equityCapUsd,
        },
      });
    }
    const health = ledger.getHealth(db);

    // 刷新并持久化逐小时 MTM 回撤与深尾降档状态机（使用 strategyNavUsd 避免外部出金打红）
    const degradeConfigHash = computeDegradeConfigHash(config.live);
    let degradeDirective = mtmStore?.currentDirective(Date.now()) ?? null;
    if (mtmStore) {
      const mtmEval = mtmStore.evaluateAndPersist({
        nowMs: Date.now(),
        walletBalanceUsd: account.walletBalanceUsd,
        totalEquityUsd: rawEquityUsd,
        unrealizedPnlUsd: riskUnrealizedPnlUsd,
        equityCapUsd: config.live.equityCapUsd,
        strategyNavUsd,
        configHash: degradeConfigHash,
      });
      degradeDirective = mtmEval.directive;
      if (mtmEval.tierChanged) {
        insertEngineEvent(db, {
          atMs: Date.now(),
          traceId: scanTraceId,
          kind: 'RISK_TIER_CHANGED',
          detail: {
            from: mtmEval.previousTier,
            to: degradeDirective.tier,
            mtmDdPct: Number(degradeDirective.mtmDdPct.toFixed(4)),
            reason: degradeDirective.reason,
          },
        });
        log(`[degrade] 状态切换 ${mtmEval.previousTier} -> ${degradeDirective.tier} (${degradeDirective.reason ?? 'ok'})`);
      }
    }

    const effectiveMaxSlots =
      degradeDirective?.maxSlotsOverride !== null && degradeDirective?.maxSlotsOverride !== undefined
        ? Math.min(config.live.maxConcurrentPositions, degradeDirective.maxSlotsOverride)
        : config.live.maxConcurrentPositions;
    const effectiveMaxSameDir =
      degradeDirective?.maxSameDirOverride !== null && degradeDirective?.maxSameDirOverride !== undefined
        ? Math.min(msCfg.maxSameDirectionPositions, degradeDirective.maxSameDirOverride)
        : msCfg.maxSameDirectionPositions;
    const degradeRiskMult = degradeDirective ? degradeDirective.riskMultiplier : 1.0;

    // 候选 >= 3 时批量拉取全市场 bookTicker（5 权重替代 N×2）
    const bookBySymbol = new Map<string, Awaited<ReturnType<BrokerAdapter['getBookTicker']>> | null>();
    if (candidates.length >= 3 && broker.getAllBookTickers) {
      try {
        const batchBooks = await broker.getAllBookTickers();
        for (const [k, v] of batchBooks) bookBySymbol.set(k, v);
      } catch {
        /* 失败回退按需单币拉取 */
      }
    }

    const arbiter = new PoolArbitrator({
      live: config.live,
      sizingEquityUsd,
      openIntents: ledger.openIntents(db),
      limitsOverride: {
        globalMaxSlots: effectiveMaxSlots,
        globalMaxSameDir: effectiveMaxSameDir,
      },
    });

    const execGuard = config.live.executionGuard;
    const marginBufferPct = execGuard?.marginBufferPct ?? 0.15;
    const maxNewEntriesPerScan = execGuard?.maxNewEntriesPerScan ?? 6;
    const liqSafetyMult = execGuard?.liquidationSafetyMultiple ?? 2.0;
    // 逐候选扫描耗时截止时间：以本轮扫描启动时刻为基准，防止 40 币慢扫描跨越信号有效期（同时不误杀历史时间戳单测）
    const scanBudgetMs = Math.max(5_000, config.live.staleGuard.closeDelayToleranceMs);
    const scanDeadlineMs = scanStartedAtMs + scanBudgetMs;
    const enforceWallDeadline = config.live.staleGuard.closeDelayToleranceMs > 0;

    let phase3Mutated = false;
    let newEntriesThisScan = 0;
    let marginExhaustedInScan = false;

    for (let candIdx = 0; candIdx < candidates.length; candIdx += 1) {
      const cand = candidates[candIdx]!;
      const sym = cand.symbol;
      const symFilters = filters.get(sym);
      const symData = dataBySymbol.get(sym);
      const signalReadyAtMs = Date.now();

      if (marginExhaustedInScan) {
        results.set(sym, {
          symbol: sym,
          outcome: 'GATE_REJECTED',
          decisionId: null,
          gateStatus: 'REJECTED_BY_RISK',
          detail: 'INSUFFICIENT_MARGIN_BUFFER: 本轮已触发保证金不足(-2019)，中止剩余候选',
          archetype: cand.archetype,
          archetypeLabelZh: cand.archetypeLabelZh,
          strategies: cand.strategyAudits,
        });
        continue;
      }

      if (newEntriesThisScan >= maxNewEntriesPerScan) {
        results.set(sym, {
          symbol: sym,
          outcome: 'GATE_REJECTED',
          decisionId: null,
          gateStatus: 'REJECTED_BY_RISK',
          detail: `MAX_NEW_ENTRIES_PER_SCAN: 单轮已达新开仓上限 (${newEntriesThisScan}/${maxNewEntriesPerScan})`,
          archetype: cand.archetype,
          archetypeLabelZh: cand.archetypeLabelZh,
          strategies: cand.strategyAudits,
        });
        continue;
      }

      if (enforceWallDeadline && Date.now() > scanDeadlineMs) {
        results.set(sym, {
          symbol: sym,
          outcome: 'SKIPPED_STALE',
          decisionId: null,
          gateStatus: null,
          detail: `SKIPPED_STALE_SIGNAL: 扫描超过有效期截止时间 (${Date.now() - barCloseMs}ms > ${config.live.staleGuard.closeDelayToleranceMs}ms)`,
          archetype: cand.archetype,
          archetypeLabelZh: cand.archetypeLabelZh,
          strategies: cand.strategyAudits,
        });
        continue;
      }

      if (!symFilters) {
        results.set(sym, {
          symbol: sym,
          outcome: 'ERROR',
          decisionId: null,
          gateStatus: null,
          detail: '缺少交易所过滤器',
          archetype: cand.archetype,
          archetypeLabelZh: cand.archetypeLabelZh,
          strategies: cand.strategyAudits,
        });
        continue;
      }

      // 实时标记价 fail-closed（同时可选拉取盘口 bid/ask 用于微结构日志）：拉取失败绝不退化为陈旧收盘价，防止追高门失效
      const [livePremium, liveBook] = await Promise.all([
        getLivePremium(sym),
        bookBySymbol.has(sym)
          ? Promise.resolve(bookBySymbol.get(sym) ?? null)
          : broker.getBookTicker(sym).catch(() => null),
      ]);
      if (!livePremium || !(livePremium.markPrice > 0)) {
        log(`[multi] ${sym} 无法获取实时标记价(premiumIndex)，fail-closed 跳过开仓`);
        results.set(sym, {
          symbol: sym,
          outcome: 'SKIPPED_STALE',
          decisionId: null,
          gateStatus: null,
          detail: '实时标记价(premiumIndex)拉取失败，fail-closed 跳过开仓',
          archetype: cand.archetype,
          archetypeLabelZh: cand.archetypeLabelZh,
          strategies: cand.strategyAudits,
        });
        continue;
      }
      cand.referencePrice = livePremium.markPrice;
      const liveFundingBps = livePremium.fundingRate8h * 10_000;
      cand.snapshotMeta = { ...cand.snapshotMeta, fundingBps: liveFundingBps };

      const traceId = traceIdFor(sym, cand.timeframe, cand.closedBarTimeMs);
      state.setScanStarted(sym);

      const liveOpen = ledger.openIntents(db);
      const openSameDir = liveOpen.filter((i) => (i.side === 'BUY' ? 'LONG' : 'SHORT') === cand.direction).length;
      const usedNotional = liveOpen.reduce((sum, i) => sum + ledger.intentNotionalUsd(i), 0);
      const remainingNotionalPct = Math.max(
        0,
        config.live.maxNotionalPct - (sizingEquityUsd > 0 ? usedNotional / sizingEquityUsd : 1),
      );

      const otherPoolHasSameDirCandidate = candidates
        .slice(candIdx + 1)
        .some((other) => other.poolId !== cand.poolId && other.direction === cand.direction);
      const plannedRiskPct = cand.poolRiskPerTradePct * cand.riskWeight * degradeRiskMult;
      const arb = arbiter.evaluate({
        symbol: sym,
        poolId: cand.poolId,
        strategyId: cand.strategyId,
        direction: cand.direction,
        plannedRiskPct,
        otherPoolHasSameDirCandidate,
      });
      const fallbackSlotCap = Math.min(
        remainingNotionalPct,
        resolveMaxSlotNotionalPct(config.live, resolvePoolDefinition(config.live, cand.poolId)),
      );
      const perSlotMaxNotionalPct = arb.allowed ? arb.effectiveSlotCapPct : fallbackSlotCap;

      const risk = riskLedger.snapshot(
        { equityUsd: strategyNavUsd, unrealizedPnlUsd: riskUnrealizedPnlUsd, openPositions: liveOpen.length },
        Date.now(),
      );
      const aiForGate: AiDecision = {
        action: cand.direction,
        confidence: 1,
        sizeMultiplier: 1,
        tpMode: 'TP1_FULL',
        riskFlags: [],
        reasoning: cand.reasoning,
      };

      // 单向防追高入场区间：顺势更优回踩价（在止损安全侧）偏差恒为 0，仅拦截不利方向追高滑点
      const stopDistAbs = Math.abs(cand.entryMid - cand.stopLoss);
      const directionalEntryLow =
        cand.direction === 'LONG'
          ? Math.max(cand.stopLoss + symFilters.tickSize, cand.entryMid - 0.5 * stopDistAbs)
          : cand.entryMid;
      const directionalEntryHigh =
        cand.direction === 'SHORT'
          ? Math.min(cand.stopLoss - symFilters.tickSize, cand.entryMid + 0.5 * stopDistAbs)
          : cand.entryMid;

      const effectiveLimits = {
        ...gateLimitsFrom(config.live),
        maxConcurrentPositions: effectiveMaxSlots,
      };
      const verdict = evaluateGate({
        nowMs: Date.now(),
        planDirection: cand.direction,
        planEntryMid: cand.entryMid,
        planEntryLow: directionalEntryLow,
        planEntryHigh: directionalEntryHigh,
        planStopLoss: cand.stopLoss,
        planTp1: cand.tp1,
        markPrice: cand.referencePrice,
        roundTripCostPct: config.live.estimatedRoundTripCostPct,
        tickSize: symFilters.tickSize,
        atr14: cand.atrForGate,
        ai: aiForGate,
        aiFallback: false,
        policy: 'PLAN_FIRST',
        manualPause: Number(health.manual_pause) === 1,
        health: { feedStatus: health.feedStatus, reconcileStatus: health.reconcileStatus },
        risk,
        limits: effectiveLimits,
        size: (stopPrice) =>
          sizePosition({
            equityUsd: sizingEquityUsd,
            riskPerTradePct: plannedRiskPct,
            maxNotionalPct: perSlotMaxNotionalPct,
            roundTripCostPct: config.live.estimatedRoundTripCostPct,
            sizeMultiplier: 1,
            markPrice: cand.referencePrice,
            stopPrice,
            filters: symFilters,
          }),
      });

      // 叠加三道执行层新门禁：深尾 MTM 红灯/采样过期 → 逻辑双池仲裁/开放风险/公平同向 → 保证金缓冲预检
      let finalStatus = verdict.status;
      let rejectReason = verdict.reason ? `${verdict.reason}: ${verdict.detail}` : null;
      const gateChecks = [...(verdict.checks ?? [])];

      if (finalStatus === 'EXECUTED' && degradeDirective?.blocksNewEntries) {
        finalStatus = 'REJECTED_BY_RISK';
        const code = degradeDirective.sampleStale ? 'MTM_SAMPLE_STALE' : 'DEGRADE_RED_BLOCKED';
        rejectReason = `${code}: ${degradeDirective.reason ?? 'MTM 红灯禁止新开仓'}`;
        gateChecks.push({
          gate: code,
          passed: false,
          actual: degradeDirective.mtmDdPct,
          limit: config.live.degradeGuard?.redMtmDdPct ?? 0.15,
        });
      }

      if (finalStatus === 'EXECUTED' && !arb.allowed) {
        finalStatus = 'REJECTED_BY_RISK';
        const code = arb.reasonCode ?? 'POOL_SLOT_FULL';
        rejectReason = `${code}: ${arb.detail}`;
        gateChecks.push({
          gate: code,
          passed: false,
          actual: arb.poolSlotsUsedBefore,
          limit: arb.poolSlotLimit,
          note: arb.detail,
        });
      } else {
        gateChecks.push({
          gate: 'POOL_ARBITRATION',
          passed: arb.allowed,
          actual: `${cand.poolId}(${arb.poolSlotsUsedBefore}/${arb.poolSlotLimit})`,
          limit: `openRisk=${(arb.projectedOpenRiskPct * 100).toFixed(2)}%`,
        });
      }

      if (finalStatus === 'EXECUTED' && openSameDir >= effectiveMaxSameDir) {
        finalStatus = 'REJECTED_BY_RISK';
        rejectReason = `SAME_DIRECTION_CAP: 当前同向(${cand.direction})已有 ${openSameDir}/${effectiveMaxSameDir} 仓`;
        gateChecks.push({
          gate: 'SAME_DIRECTION_CAP',
          passed: false,
          actual: openSameDir,
          limit: effectiveMaxSameDir,
        });
      } else {
        gateChecks.push({
          gate: 'SAME_DIRECTION_CAP',
          passed: true,
          actual: openSameDir,
          limit: effectiveMaxSameDir,
        });
      }

      // 下单前保证金缓冲预检（防 -2019；LIVE 模式下 availableUsd <= 0 亦须严格拦截，防止零余额穿透）
      const enforceAvailableMargin = config.mode === 'LIVE' || account.availableUsd > 0;
      if (finalStatus === 'EXECUTED' && verdict.sizing?.ok && enforceAvailableMargin) {
        const requiredMargin = (verdict.sizing.notionalUsd / config.live.leverage) * (1 + marginBufferPct);
        if (account.availableUsd <= 0 || requiredMargin > account.availableUsd) {
          finalStatus = 'REJECTED_BY_RISK';
          rejectReason = `INSUFFICIENT_MARGIN_BUFFER: 需保证金 $${requiredMargin.toFixed(2)} > 可用 $${account.availableUsd.toFixed(2)}`;
          gateChecks.push({
            gate: 'INSUFFICIENT_MARGIN_BUFFER',
            passed: false,
            actual: Number(requiredMargin.toFixed(2)),
            limit: Number(account.availableUsd.toFixed(2)),
          });
        }
      }
      const gateDoneAtMs = Date.now();

      const currentTier = degradeDirective?.tier ?? 'GREEN';
      const currentMtmDd = degradeDirective?.mtmDdPct ?? 0;

      const tpMode: ExecutionTpMode = 'TRAILING_ONLY';
      const inserted = ledger.insertDecision(db, {
        decisionHash: ledger.decisionHash(sym, `${cand.timeframe}:${cand.strategyId}`, cand.closedBarTimeMs, config.ai.promptVersion),
        traceId,
        symbol: sym,
        timeframe: cand.timeframe,
        closedBarTimeMs: cand.closedBarTimeMs,
        modelId: `strategy:${cand.strategyId}`,
        promptVersion: config.ai.promptVersion,
        latencyMs: 0,
        planDirection: cand.direction,
        planEntryMid: cand.entryMid,
        planStopLoss: cand.stopLoss,
        planTp1: cand.tp1,
        planTp2: null,
        inputSnapshotJson: JSON.stringify(cand.snapshotMeta),
        rawResponseText: null,
        aiAction: cand.direction,
        aiConfidence: 1,
        aiSizeMultiplier: cand.riskWeight,
        aiTpMode: tpMode,
        aiRiskFlagsJson: '[]',
        aiReasoning: cand.reasoning,
        finalGateStatus: finalStatus,
        rejectReason,
        strategyId: cand.strategyId,
        coinArchetype: cand.archetype,
        poolId: cand.poolId,
        degradeTier: currentTier,
        mtmDdPct: currentMtmDd,
        createdAtMs: gateDoneAtMs,
      });

      upsertDecisionAudit(
        db,
        {
          decisionId: inserted.id,
          traceId,
          sizingJson: verdict.sizing ? JSON.stringify(verdict.sizing) : null,
          gateJson: JSON.stringify({
            status: finalStatus,
            reason: rejectReason,
            strategyId: cand.strategyId,
            archetype: cand.archetype,
            checks: gateChecks,
          }),
          aiFailureCode: null,
        },
        gateDoneAtMs,
      );

      if (inserted.duplicate) {
        results.set(sym, {
          symbol: sym,
          outcome: 'SKIPPED_DUPLICATE',
          decisionId: inserted.id,
          gateStatus: finalStatus,
          detail: '重复决策已幂等跳过',
          archetype: cand.archetype,
          archetypeLabelZh: cand.archetypeLabelZh,
          strategies: cand.strategyAudits,
        });
        continue;
      }

      // 组装 6 域结构化下单日志上下文（所有写盘包裹在 try/catch，绝不阻断实盘热路径）
      const archState = archetypeRegistry.get(sym);
      const effectiveStrategyParams: Record<string, unknown> =
        cand.strategyId === 'chan_trend_c1_4h'
          ? { ...c1Params }
          : cand.strategyId === 'chan_pullback_p1_4h'
            ? { ...msCfg.p1 }
            : cand.strategyId === 'chan_mtf_c4_1h'
              ? { ...msCfg.c4 }
              : { ...msCfg.f1 };
      const strategyContext: StrategyContextSnapshot = {
        strategyId: cand.strategyId,
        strategyCode: STRATEGY_CATALOG[cand.strategyId].code,
        timeframe: cand.timeframe,
        higherTimeframe: cand.timeframe === '4h' ? '1d' : '4h',
        direction: cand.direction,
        reasoning: cand.reasoning,
        triggerBar: buildTriggerBarSnapshot(cand.triggerBar),
        indicators: cand.snapshotMeta,
        plan: {
          entryMid: cand.entryMid,
          entryLow: cand.entryMid,
          entryHigh: cand.entryMid,
          stopLoss: cand.stopLoss,
          tp1: cand.tp1,
          tp2: null,
          tpMode,
          maxHoldExitAtMs: cand.maxHoldExitAtMs,
        },
        symbolStrategyAudits: cand.strategyAudits,
        roundCandidates: roundCandidatesBrief,
        competition: {
          openPositionsBefore: liveOpen.map((item) => ({
            symbol: item.symbol,
            strategyId: item.strategy_id ?? null,
            direction: item.side === 'BUY' ? 'LONG' : 'SHORT',
            notionalUsd: Number((item.planned_qty * (item.avg_entry_price ?? item.planned_entry)).toFixed(2)),
            plannedStop: item.planned_stop,
            state: item.state,
          })),
          openCountBefore: liveOpen.length,
          openSameDirBefore: openSameDir,
          usedNotionalUsd: Number(usedNotional.toFixed(2)),
          remainingNotionalPct: Number(remainingNotionalPct.toFixed(4)),
          perSlotMaxNotionalPct: Number(perSlotMaxNotionalPct.toFixed(4)),
        },
      };

      const bestBid = liveBook && liveBook.bidPrice > 0 ? liveBook.bidPrice : null;
      const bestAsk = liveBook && liveBook.askPrice > 0 ? liveBook.askPrice : null;
      const spreadBps =
        bestBid !== null && bestAsk !== null
          ? Math.round(((bestAsk - bestBid) / ((bestAsk + bestBid) / 2)) * 10_000 * 100) / 100
          : null;
      const signalToMarkBps = computeSignedSlippageBps(cand.direction, cand.entryMid, cand.referencePrice);
      const marketEnv: MarketEnvSnapshot = {
        signalEntryMid: cand.entryMid,
        markPrice: cand.referencePrice,
        indexPrice: null,
        bestBid,
        bestAsk,
        spreadBps,
        signalToMarkBps,
        fundingRate8h: livePremium ? livePremium.fundingRate8h : null,
        fundingBps: livePremium ? Math.round(livePremium.fundingRate8h * 10_000 * 100) / 100 : null,
        nextFundingTimeMs: livePremium ? livePremium.nextFundingTimeMs : null,
        archetype: archState
          ? {
              code: archState.archetype,
              labelZh: archState.archetypeLabelZh,
              source: archState.metrics.source ?? null,
              medAtr4hPct: archState.metrics.medAtr4hPct,
              betaToBtc4h: archState.metrics.betaToBtc4h,
              vr12_60d: archState.metrics.vr12_60d ?? null,
              driftDetected: archState.metrics.driftDetected ?? null,
            }
          : null,
        macroRegime: null,
      };

      const paramsSnapshot: ParamsSnapshot = {
        buildVersion,
        engineStrategyMode: config.live.strategy,
        aiPolicy: config.live.aiPolicy,
        decisionPolicy: config.live.decisionPolicy,
        routingMode: eff.routingMode,
        preset: eff.preset,
        enabledStrategies: eff.enabledStrategies,
        symbolOverride: eff.symbolOverrides[sym] ? { ...eff.symbolOverrides[sym] } : null,
        strategyBudget: { riskWeight: cand.riskWeight, priority: cand.priority },
        effectiveStrategyParams,
        riskAndEquity: {
          equitySource: config.live.equitySource,
          rawExchangeEquityUsd: rawEquityUsd,
          equityCapUsd: config.live.equityCapUsd,
          effectiveEquityUsd,
          sizingEquityUsd,
          unrealizedPnlUsd: account.unrealizedPnlUsd,
          leverage: config.live.leverage,
          riskPerTradePct: config.live.riskPerTradePct,
          effectiveRiskPct: config.live.riskPerTradePct * cand.riskWeight,
          maxNotionalPct: config.live.maxNotionalPct,
          estimatedRoundTripCostPct: config.live.estimatedRoundTripCostPct,
          maxConcurrentPositions: config.live.maxConcurrentPositions,
          maxSameDirectionPositions: msCfg.maxSameDirectionPositions,
          riskLedger: { ...risk },
        },
        gateChecks,
        sizing: verdict.sizing,
        exchangeFilters: {
          tickSize: symFilters.tickSize,
          stepSize: symFilters.stepSize,
          minQty: symFilters.minQty,
          minNotional: symFilters.minNotional,
          pricePrecision: symFilters.pricePrecision,
          quantityPrecision: symFilters.quantityPrecision,
          status: symFilters.status,
        },
      };

      const snapEngine = state.snapshot('live').engine;
      const initialRuntimeEnv = captureRuntimeEnv({
        config,
        nowMs: gateDoneAtMs,
        exchangeClockOffsetMs: broker.currentTimeOffsetMs ?? null,
        barCloseMs,
        scanStartedAtMs,
        signalReadyAtMs,
        gateDoneAtMs,
        feedStatus: health.feedStatus,
        reconcileStatus: health.reconcileStatus,
        wsLastFrameAgeMs: snapEngine.ages.marketDataMs,
        lastReconcileAgeMs:
          health.last_reconcile_ms !== null ? Math.max(0, gateDoneAtMs - health.last_reconcile_ms) : null,
        used4hCache: symData?.used4hCache ?? null,
        cached4hBucketMs: symData?.cached4hBucketMs ?? null,
        expected4hBucketMs: latest4hBucketMs,
        kline1hCount: symData?.klines1h.length ?? 0,
        kline1hLastClosedMs: symData ? latestClosedBarMs(symData.klines1h) : null,
        kline4hCount: symData?.klines4h.length ?? 0,
        kline4hLastClosedMs: symData ? latestClosedBarMs(symData.klines4h) : null,
        premiumFetchOk: livePremium !== null,
        bookFetchOk: liveBook !== null,
      });

      const initialAnomalies = detectOrderAnomalies({
        takerBuySource: cand.takerBuySource ?? null,
        runtimeEnv: initialRuntimeEnv,
      });

      const initialStage: OrderLogStage =
        finalStatus === 'EXECUTED' && verdict.sizing?.ok
          ? 'SUBMITTED'
          : finalStatus === 'VETOED_BY_AI' || finalStatus === 'AI_FALLBACK_HOLD'
            ? 'VETOED'
            : 'REJECTED';

      let orderLogId: number | null = null;
      try {
        orderLogId = insertOrderLog(db, {
          traceId,
          scanTraceId,
          decisionId: inserted.id,
          symbol: sym,
          timeframe: cand.timeframe,
          closedBarTimeMs: cand.closedBarTimeMs,
          barCloseTimeMs: barCloseMs,
          strategyId: cand.strategyId,
          strategyCode: STRATEGY_CATALOG[cand.strategyId].code,
          coinArchetype: cand.archetype,
          poolId: cand.poolId,
          degradeTier: currentTier,
          mtmDdPct: currentMtmDd,
          direction: cand.direction,
          stage: initialStage,
          finalGateStatus: finalStatus,
          rejectReason,
          plannedEntry: cand.entryMid,
          markPrice: cand.referencePrice,
          plannedStop: verdict.stopPrice ?? cand.stopLoss,
          plannedQty: verdict.sizing?.ok ? verdict.sizing.qty : null,
          riskUsd: verdict.sizing?.ok ? verdict.sizing.riskUsd : null,
          anomalyFlags: initialAnomalies,
          strategyContext,
          marketEnv,
          paramsSnapshot,
          runtimeEnv: initialRuntimeEnv,
          nowMs: gateDoneAtMs,
        });
      } catch (err) {
        log(`[order-log] 写入初始日志失败（不阻断交易）: ${(err as Error).message}`);
      }

      if (finalStatus !== 'EXECUTED' || !verdict.sizing || !verdict.sizing.ok) {
        if (orderLogId !== null) {
          try {
            if (symData) {
              saveOrderReplaySnapshot(db, orderLogId, {
                klines1h: symData.klines1h,
                klines4h: symData.klines4h,
                btc4h,
                nowMs: gateDoneAtMs,
              });
            }
            appendOrderAuditJsonl(
              config.logDir,
              {
                event: 'ORDER_LOG_REJECTED',
                orderLogId,
                traceId,
                decisionId: inserted.id,
                symbol: sym,
                strategyId: cand.strategyId,
                direction: cand.direction,
                finalGateStatus: finalStatus,
                rejectReason,
                anomalyFlags: initialAnomalies,
                paramsVersion: buildVersion,
              },
              gateDoneAtMs,
            );
          } catch (err) {
            log(`[order-log] 拒绝单黑匣子写入失败: ${(err as Error).message}`);
          }
        }
        results.set(sym, {
          symbol: sym,
          outcome: 'GATE_REJECTED',
          decisionId: inserted.id,
          gateStatus: finalStatus,
          detail: rejectReason ?? '风控拒绝',
          archetype: cand.archetype,
          archetypeLabelZh: cand.archetypeLabelZh,
          strategies: cand.strategyAudits,
        });
        continue;
      }

      const orderSubmitAtMs = Date.now();
      const submitAtMs = orderSubmitAtMs;
      // 原子占位 + 提交执行
      arbiter.claim({
        symbol: sym,
        poolId: cand.poolId,
        direction: cand.direction,
        strategyId: cand.strategyId,
        notionalUsd: verdict.sizing.notionalUsd,
        openRiskUsd: verdict.sizing.riskUsd,
      });
      const execOutcome = await engine.execute({
        decisionId: inserted.id,
        symbol: sym,
        direction: cand.direction,
        markPrice: cand.referencePrice,
        qty: verdict.sizing.qty,
        stopPrice: verdict.stopPrice ?? cand.stopLoss,
        tp1: cand.tp1,
        tp2: null,
        tpMode,
        filters: symFilters,
        riskUsd: verdict.sizing.riskUsd,
        barSec: Math.floor(cand.closedBarTimeMs / 1000),
        strategyId: cand.strategyId,
        coinArchetype: cand.archetype,
        maxHoldExitAtMs: cand.maxHoldExitAtMs,
        poolId: cand.poolId,
        entryDegradeTier: currentTier,
        entryMtmDdPct: currentMtmDd,
        leverage: config.live.leverage,
        maxSlotNotionalPct: perSlotMaxNotionalPct,
        liquidationSafetyMultiple: liqSafetyMult,
      });
      if (execOutcome.status === 'PROTECTED') {
        newEntriesThisScan += 1;
        // 若本轮还有后续候选，仅刷新 account（5 权重）更新 availableUsd，避免用过期余额连下多单
        if (candIdx + 1 < candidates.length && newEntriesThisScan < maxNewEntriesPerScan) {
          try {
            account = await broker.getAccount();
            rawEquityUsd =
              config.live.equitySource === 'EXCHANGE' && account.totalEquityUsd > 0
                ? account.totalEquityUsd
                : config.live.accountEquityUsd;
            const refreshedPositions = await broker.getPositions().catch(() => activePositions);
            const refreshedUnreal =
              config.live.equityCapUsd !== null && config.live.equityCapUsd > 0
                ? computeManagedUnrealizedPnl(refreshedPositions, ledger.openIntents(db), account.unrealizedPnlUsd)
                : account.unrealizedPnlUsd;
            riskUnrealizedPnlUsd = refreshedUnreal;
            strategyNavUsd = riskLedger.strategyNavUsd(
              rawEquityUsd,
              refreshedUnreal,
              config.live.equityCapUsd,
            );
            effectiveEquityUsd = riskLedger.effectiveEquityUsd(
              rawEquityUsd,
              refreshedUnreal,
              config.live.equityCapUsd,
            );
            sizingEquityUsd =
              config.live.equityCapUsd !== null && config.live.equityCapUsd > 0
                ? Math.min(effectiveEquityUsd, config.live.equityCapUsd)
                : effectiveEquityUsd;
          } catch {
            /* 刷新失败不阻断已保护仓位 */
          }
        }
      } else {
        arbiter.release(sym);
        if (execOutcome.errors.some((e) => e.includes('-2019') || e.toLowerCase().includes('margin is insufficient'))) {
          marginExhaustedInScan = true;
          insertEngineEvent(db, {
            atMs: Date.now(),
            traceId,
            kind: 'MARGIN_INSUFFICIENT',
            symbol: sym,
            decisionId: inserted.id,
            detail: { errors: execOutcome.errors },
          });
        }
      }
      const filledAtMs = Date.now();
      const protectedAtMs = filledAtMs;
      phase3Mutated = true;

      const signalClose = cand.signalClosePrice;
      const fillPrice = execOutcome.avgEntryPrice;
      const signalToFillSlippageBps =
        signalClose > 0 && fillPrice !== null && fillPrice > 0
          ? ((cand.direction === 'LONG' ? fillPrice - signalClose : signalClose - fillPrice) / signalClose) * 10_000
          : null;
      const isFundingSettlementHour = Math.floor(barCloseMs / MS_1H) % 8 === 0;

      const entryFilledAtMs =
        execOutcome.status === 'PROTECTED' || execOutcome.status === 'EMERGENCY_CLOSED'
          ? Math.max(orderSubmitAtMs, protectedAtMs - Math.max(0, execOutcome.nakedMs))
          : null;
      const slipVsSignal = computeSignedSlippageBps(cand.direction, cand.entryMid, execOutcome.avgEntryPrice);
      const slipVsMark = computeSignedSlippageBps(cand.direction, cand.referencePrice, execOutcome.avgEntryPrice);
      const roundedStop = verdict.stopPrice ?? cand.stopLoss;
      const stopDistancePct =
        execOutcome.avgEntryPrice && execOutcome.avgEntryPrice > 0
          ? Number(((Math.abs(execOutcome.avgEntryPrice - roundedStop) / execOutcome.avgEntryPrice) * 100).toFixed(4))
          : null;
      const barCloseToSubmitMs = Math.max(0, orderSubmitAtMs - barCloseMs);

      const finalRuntimeEnv = captureRuntimeEnv({
        config,
        nowMs: protectedAtMs,
        exchangeClockOffsetMs: broker.currentTimeOffsetMs ?? null,
        barCloseMs,
        scanStartedAtMs,
        signalReadyAtMs,
        gateDoneAtMs,
        orderSubmitAtMs,
        entryFilledAtMs,
        protectedAtMs,
        nakedMs: execOutcome.nakedMs,
        feedStatus: health.feedStatus,
        reconcileStatus: health.reconcileStatus,
        wsLastFrameAgeMs: snapEngine.ages.marketDataMs,
        lastReconcileAgeMs:
          health.last_reconcile_ms !== null ? Math.max(0, protectedAtMs - health.last_reconcile_ms) : null,
        used4hCache: symData?.used4hCache ?? null,
        cached4hBucketMs: symData?.cached4hBucketMs ?? null,
        expected4hBucketMs: latest4hBucketMs,
        kline1hCount: symData?.klines1h.length ?? 0,
        kline1hLastClosedMs: symData ? latestClosedBarMs(symData.klines1h) : null,
        kline4hCount: symData?.klines4h.length ?? 0,
        kline4hLastClosedMs: symData ? latestClosedBarMs(symData.klines4h) : null,
        premiumFetchOk: livePremium !== null,
        bookFetchOk: liveBook !== null,
      });

      const executionSummary: ExecutionSummarySnapshot = {
        status: execOutcome.status,
        intentId: execOutcome.intentId,
        clientOrderId: execOutcome.clientOrderId,
        plannedEntry: cand.entryMid,
        markPriceAtSubmit: cand.referencePrice,
        avgEntryPrice: execOutcome.avgEntryPrice,
        plannedQty: verdict.sizing.qty,
        filledQty: execOutcome.filledQty,
        fillRatio:
          verdict.sizing.qty > 0
            ? Number((execOutcome.filledQty / verdict.sizing.qty).toFixed(4))
            : null,
        slippageVsSignalBps: slipVsSignal,
        slippageVsMarkBps: slipVsMark,
        plannedStopRaw: cand.stopLoss,
        roundedStop,
        stopDistancePct,
        stopLossOrderId: execOutcome.stopLossOrderId,
        stopLossAttempts: execOutcome.stopLossAttempts ?? null,
        tpOrders: execOutcome.tpOrders,
        nakedMs: execOutcome.nakedMs,
        errors: execOutcome.errors,
        detail: execOutcome.detail,
      };

      const execAnomalies = detectOrderAnomalies({
        slippageVsSignalBps: slipVsSignal,
        slippageVsMarkBps: slipVsMark,
        barCloseToSubmitMs,
        nakedMs: execOutcome.nakedMs,
        stopLossAttempts: execOutcome.stopLossAttempts ?? null,
        plannedQty: verdict.sizing.qty,
        filledQty: execOutcome.filledQty,
        execStatus: execOutcome.status,
        takerBuySource: cand.takerBuySource ?? null,
        runtimeEnv: finalRuntimeEnv,
      });

      const finalStage: OrderLogStage =
        execOutcome.status === 'PROTECTED'
          ? 'PROTECTED'
          : execOutcome.status === 'EMERGENCY_CLOSED'
            ? 'CLOSED'
            : execOutcome.status === 'PAUSED_BEFORE_SUBMIT' || execOutcome.status === 'DUPLICATE_SUPPRESSED'
              ? 'CANCELED'
              : 'FAILED';

      // 补写 decision_audit.execution_json（修复多策略模式下长期为 null 的盲区）
      try {
        upsertDecisionAudit(
          db,
          {
            decisionId: inserted.id,
            traceId,
            executionJson: JSON.stringify(executionSummary),
          },
          protectedAtMs,
        );
      } catch (err) {
        log(`[order-log] 回写 decision_audit.execution_json 失败: ${(err as Error).message}`);
      }

      // 保护单落定后再补写 order_logs 与压缩黑匣子，确保热路径 0ms 增量延迟
      if (orderLogId !== null) {
        try {
          updateOrderLogExecution(db, orderLogId, {
            stage: finalStage,
            intentId: execOutcome.intentId,
            clientOrderId: execOutcome.clientOrderId,
            execStatus: execOutcome.status,
            avgEntryPrice: execOutcome.avgEntryPrice,
            filledQty: execOutcome.filledQty,
            slippageVsSignalBps: slipVsSignal,
            slippageVsMarkBps: slipVsMark,
            barCloseToSubmitMs,
            nakedMs: execOutcome.nakedMs,
            anomalyFlags: execAnomalies,
            runtimeEnv: finalRuntimeEnv,
            executionSummary,
            nowMs: protectedAtMs,
          });
          if (symData) {
            saveOrderReplaySnapshot(db, orderLogId, {
              klines1h: symData.klines1h,
              klines4h: symData.klines4h,
              btc4h,
              nowMs: protectedAtMs,
            });
          }
          appendOrderAuditJsonl(
            config.logDir,
            {
              event: 'ORDER_LOG_EXECUTED',
              orderLogId,
              traceId,
              decisionId: inserted.id,
              intentId: execOutcome.intentId,
              clientOrderId: execOutcome.clientOrderId,
              symbol: sym,
              strategyId: cand.strategyId,
              direction: cand.direction,
              stage: finalStage,
              execStatus: execOutcome.status,
              slippageVsSignalBps: slipVsSignal,
              slippageVsMarkBps: slipVsMark,
              barCloseToSubmitMs,
              nakedMs: execOutcome.nakedMs,
              anomalyFlags: execAnomalies,
              paramsVersion: buildVersion,
            },
            protectedAtMs,
          );
        } catch (err) {
          log(`[order-log] 补写执行日志/黑匣子失败（不阻断交易）: ${(err as Error).message}`);
        }
      }
      insertEngineEvent(db, {
        atMs: filledAtMs,
        traceId,
        kind: 'EXECUTION_FINISHED',
        symbol: sym,
        decisionId: inserted.id,
        intentId: execOutcome.intentId ?? undefined,
        detail: {
          orderLogId,
          strategyId: cand.strategyId,
          archetype: cand.archetype,
          status: execOutcome.status,
          filledQty: execOutcome.filledQty,
          avgEntryPrice: execOutcome.avgEntryPrice,
          slippageVsSignalBps: slipVsSignal,
          nakedMs: execOutcome.nakedMs,
          anomalyFlags: execAnomalies,
          tca: {
            barCloseMs,
            scanStartedAtMs,
            submitAtMs,
            filledAtMs,
            signalToSubmitLagMs: submitAtMs - barCloseMs,
            scanToSubmitLagMs: submitAtMs - scanStartedAtMs,
            submitToFillMs: filledAtMs - submitAtMs,
            markAtSignal: signalClose,
            markAtSubmit: cand.referencePrice,
            avgFillPrice: fillPrice,
            signalToFillSlippageBps:
              signalToFillSlippageBps === null ? null : Number(signalToFillSlippageBps.toFixed(2)),
            fundingBps: Number(liveFundingBps.toFixed(3)),
            isFundingSettlementHour,
          },
        },
      });
      fireAlert(
        execOutcome.status === 'PROTECTED' ? 'INFO' : 'WARN',
        `${sym} [${STRATEGY_CATALOG[cand.strategyId].code}] ${cand.direction} ${execOutcome.status}`,
        `${cand.reasoning} · qty=${execOutcome.filledQty} @ ${execOutcome.avgEntryPrice ?? cand.referencePrice}`,
      );
      log(`[multi:${STRATEGY_CATALOG[cand.strategyId].code}] ${sym} ${cand.direction} -> ${execOutcome.status} (intent=${execOutcome.intentId} orderLog=${orderLogId ?? '-'})`);

      results.set(sym, {
        symbol: sym,
        outcome: execOutcome.status === 'PROTECTED' ? 'EXECUTED' : 'EXEC_FAILED',
        decisionId: inserted.id,
        gateStatus: finalStatus,
        detail: `${cand.strategyId}: ${execOutcome.detail}`,
        archetype: cand.archetype,
        archetypeLabelZh: cand.archetypeLabelZh,
        strategies: cand.strategyAudits,
      });
    }

    if (phase3Mutated) {
      await state.refreshExchange(broker);
    }
  }

  return symbols.map(
    (sc) =>
      results.get(sc.symbol) ?? {
        symbol: sc.symbol,
        outcome: 'SKIPPED_NO_PLAN',
        decisionId: null,
        gateStatus: null,
        detail: '扫描完成',
        archetype: archetypeRegistry.get(sc.symbol)?.archetype ?? null,
        archetypeLabelZh: archetypeRegistry.get(sc.symbol)?.archetypeLabelZh ?? null,
        strategies: [],
      },
  );
}
