/**
 * 启动自愈对账 + 每 60 秒周期巡检（契约 §四 4.2-6）。
 *
 * 启动时先锁 reconcile_status='DIRTY'，然后：
 *   1. Write-Ahead 意图查单：PENDING_SUBMIT 但交易所已成交 → 采纳（绝不重新下单）。
 *   2. 持仓无止损 → 补挂；标记价已击穿止损 → 立刻市价 reduceOnly 平仓。
 *   3. 孤儿挂单 / 重复保护单 → 撤销。
 *   4. 退出单成交但本地未平仓 → 用交易所真实成交价补记平仓。
 * 全部清零才置 CLEAN 并放开新开仓。
 */
import type { Db } from '../db/client.ts';
import {
  allIntents,
  findIntentByClientOrderId,
  getHealth,
  openIntents,
  ordersForIntent,
  updateBrokerOrderByClientId,
  updateHealth,
  updateIntent,
  type IntentRow,
} from '../db/ledger.ts';
import { BrokerError, type BrokerAdapter, type ExchangeSymbolFilters, type OrderSnapshot, type PositionSnapshot } from '../brokers/types.ts';
import type { ExecutionEngine, ExecutionTpMode } from './engine.ts';
import { describeError } from './engine.ts';
import { baseOfClientOrderId, nextStopLossRepairRevision } from './order-ids.ts';
import { findPlanByEntryClientOrderId, markPlanConsumedByClientOrderId, updatePlan } from '../scanner/plan-store.ts';
import { insertEngineEvent, systemTraceId } from '../db/audit.ts';
import type { TpMode } from '../ai/schema.ts';

export { baseOfClientOrderId } from './order-ids.ts';

export interface ReconcileIssue {
  kind:
    | 'ENTRY_NOT_FOUND'
    | 'ENTRY_PENDING'
    | 'ENTRY_PENDING_LIMIT'
    | 'ENTRY_CANCELLED_PAUSED'
    | 'ADOPTED_ENTRY'
    | 'POSITION_WITHOUT_STOP'
    | 'STOP_BREACHED_FLATTEN'
    | 'DUPLICATE_STOP'
    | 'ORPHAN_ORDER'
    | 'EXIT_DETECTED'
    | 'POSITION_MISSING_UNEXPLAINED'
    | 'UNTRACKED_POSITION'
    | 'REPROTECT_FAILED'
    | 'CANCEL_FAILED';
  symbol: string;
  intentId: number | null;
  detail: string;
  resolution: string;
  blocking: boolean;
}

export interface ReconcileReport {
  startedAtMs: number;
  finishedAtMs: number;
  durationMs: number;
  clean: boolean;
  blocking: number;
  issues: ReconcileIssue[];
  openIntents: number;
  exchangePositions: number;
  exchangeOrders: number;
  adoptedEntries: number;
  reattachedStops: number;
  cancelledOrphans: number;
  flattened: number;
  nakedRecoveries: Array<{ intentId: number; nakedMs: number }>;
}

export interface ReconcilerDeps {
  db: Db;
  broker: BrokerAdapter;
  engine: ExecutionEngine;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  filterRetryDelayMs?: number;
  initialFilters?: Map<string, ExchangeSymbolFilters>;
  logger?: (line: string) => void;
  alert?: (level: 'INFO' | 'WARN' | 'CRITICAL', title: string, detail: string) => void | Promise<void>;
  nakedPositionMaxMs?: number;
  /** 默认 true：撤销孤儿挂单 */
  cancelOrphanOrders?: boolean;
}

export type ReconcileStatus = 'CLEAN' | 'DIRTY';

/**
 * 一个对账周期由调用方只读一次交易所状态后传入，避免 Reconciler 与界面刷新各读一遍。
 * errors 非空（账户/仓位/挂单任一失败）时本轮必须保持 DIRTY。
 */
export interface ReconcileExchangeSnapshot {
  positions: PositionSnapshot[];
  orders: OrderSnapshot[];
  errors?: string[];
}

export class Reconciler {
  private readonly db: Db;
  private readonly broker: BrokerAdapter;
  private readonly engine: ExecutionEngine;
  private readonly clock: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly filterRetryDelayMs: number;
  private readonly filterCache = new Map<string, ExchangeSymbolFilters>();
  private readonly log: (line: string) => void;
  private readonly alert: (level: 'INFO' | 'WARN' | 'CRITICAL', title: string, detail: string) => void | Promise<void>;
  private readonly nakedPositionMaxMs: number;
  private readonly cancelOrphanOrders: boolean;
  private lastReport: ReconcileReport | null = null;

  constructor(deps: ReconcilerDeps) {
    this.db = deps.db;
    this.broker = deps.broker;
    this.engine = deps.engine;
    this.clock = deps.clock ?? (() => Date.now());
    this.sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.filterRetryDelayMs = deps.filterRetryDelayMs ?? 300;
    if (deps.initialFilters) {
      this.seedFilters(deps.initialFilters);
    }
    this.log = deps.logger ?? (() => {});
    this.alert = deps.alert ?? (() => {});
    this.nakedPositionMaxMs = deps.nakedPositionMaxMs ?? 5000;
    this.cancelOrphanOrders = deps.cancelOrphanOrders ?? true;
  }

  seedFilters(filters: Map<string, ExchangeSymbolFilters>): void {
    for (const [symbol, filter] of filters) {
      this.filterCache.set(symbol, filter);
    }
  }

  get report(): ReconcileReport | null {
    return this.lastReport;
  }

  /** 启动自愈：先 DIRTY，跑完再决定是否 CLEAN。 */
  async runStartup(snapshot?: ReconcileExchangeSnapshot): Promise<ReconcileReport> {
    updateHealth(this.db, { reconcileStatus: 'DIRTY' }, this.clock());
    this.log('[reconcile] 启动自愈开始，reconcile_status=DIRTY');
    const report = await this.runCycle('startup', snapshot);
    return report;
  }

  async runCycle(trigger: 'startup' | 'periodic' = 'periodic', snapshot?: ReconcileExchangeSnapshot): Promise<ReconcileReport> {
    const startedAtMs = this.clock();
    const issues: ReconcileIssue[] = [];
    const nakedRecoveries: Array<{ intentId: number; nakedMs: number }> = [];
    let adoptedEntries = 0;
    let reattachedStops = 0;
    let cancelledOrphans = 0;
    let flattened = 0;

    let positions: PositionSnapshot[] = [];
    let exchangeOrders: OrderSnapshot[] = [];
    if (snapshot) {
      positions = snapshot.positions.filter((position) => Math.abs(position.positionAmt) > 0);
      exchangeOrders = snapshot.orders;
      const errors = snapshot.errors ?? [];
      if (errors.length > 0) {
        // 账户/仓位/挂单任一读取失败都保持 DIRTY，但继续用已拿到的数据做安全修复。
        const missingExchangeState = errors.some((item) => /^(positions|orders):/.test(item));
        issues.push({
          kind: 'ENTRY_PENDING',
          symbol: '*',
          intentId: null,
          detail: `交易所状态读取失败（保持 DIRTY）: ${errors.join(' | ')}`,
          resolution: '等待下一轮；本轮不清零',
          blocking: true,
        });
        if (missingExchangeState) {
          const report = this.finish(
            startedAtMs,
            issues,
            { adoptedEntries, reattachedStops, cancelledOrphans, flattened, nakedRecoveries, positions, exchangeOrders },
            trigger,
          );
          this.persistHealth(report, issues);
          this.lastReport = report;
          return report;
        }
      }
    } else {
      try {
        positions = (await this.broker.getPositions()).filter((position) => Math.abs(position.positionAmt) > 0);
        exchangeOrders = await this.broker.getOpenOrders();
      } catch (error) {
        const message = describeError(error);
        issues.push({
          kind: 'ENTRY_PENDING',
          symbol: '*',
          intentId: null,
          detail: `交易所状态不可读: ${message}`,
          resolution: '保持 DIRTY，等待下一轮',
          blocking: true,
        });
        const report = this.finish(
          startedAtMs,
          issues,
          { adoptedEntries, reattachedStops, cancelledOrphans, flattened, nakedRecoveries, positions, exchangeOrders },
          trigger,
        );
        // 旧实现这里直接 return，periodic 失败时 engine_health 会停留在上一轮的 CLEAN。
        this.persistHealth(report, issues);
        this.lastReport = report;
        return report;
      }
    }

    const filtersBySymbol = await this.loadFilters([...new Set(openIntents(this.db).map((intent) => intent.symbol))], issues);
    const intents = openIntents(this.db);

    // 反向扫描：交易所存在非零持仓，但本地没有任何活跃意图 → 必须保持 DIRTY
    const activeKeys = new Set(intents.map((intent) => `${intent.symbol}|${intent.side === 'BUY' ? 'LONG' : 'SHORT'}`));
    for (const position of positions) {
      const direction = position.positionAmt > 0 ? 'LONG' : 'SHORT';
      if (activeKeys.has(`${position.symbol}|${direction}`)) continue;
      issues.push({
        kind: 'UNTRACKED_POSITION',
        symbol: position.symbol,
        intentId: null,
        detail: `交易所存在 ${position.symbol} ${direction} ${position.positionAmt}（entry=${position.entryPrice}），本地无活跃意图`,
        resolution: '保持 DIRTY，需人工核对/接管',
        blocking: true,
      });
      await this.alert(
        'CRITICAL',
        '检测到无本地意图的持仓',
        `${position.symbol} ${direction} positionAmt=${position.positionAmt} entry=${position.entryPrice} mark=${position.markPrice}`,
      );
    }

    for (const intent of intents) {
      await this.reconcileIntent(intent, positions, exchangeOrders, filtersBySymbol, issues, {
        onAdopted: () => {
          adoptedEntries += 1;
        },
        onReattached: (nakedMs) => {
          reattachedStops += 1;
          nakedRecoveries.push({ intentId: intent.id, nakedMs });
        },
        onFlattened: () => {
          flattened += 1;
        },
      });
    }

    // 孤儿挂单与重复保护单
    const liveIntents = new Map<intentKey, IntentRow>();
    for (const intent of allIntents(this.db)) liveIntents.set(intent.symbol + '|' + intent.client_order_id, intent);

    for (const order of exchangeOrders) {
      if (!order.clientOrderId.startsWith('tw_')) continue;
      const base = baseOfClientOrderId(order.clientOrderId);
      const intent = findIntentByClientOrderId(this.db, base);
      if (!intent) {
        if (this.cancelOrphanOrders) {
          const cancelled = await this.safeCancel(order.symbol, order.clientOrderId, issues);
          if (cancelled) {
            cancelledOrphans += 1;
            issues.push({
              kind: 'ORPHAN_ORDER',
              symbol: order.symbol,
              intentId: null,
              detail: `本地无对应意图的挂单 ${order.clientOrderId}（${order.type} ${order.side}）`,
              resolution: '已撤销',
              blocking: false,
            });
          }
        }
        continue;
      }
      if (intent.state === 'CLOSED' || intent.state === 'CANCELED') {
        if (this.cancelOrphanOrders) {
          const cancelled = await this.safeCancel(order.symbol, order.clientOrderId, issues);
          if (cancelled) cancelledOrphans += 1;
        }
        continue;
      }
      // 同一意图的重复止损单：优先保留足量且最紧（最有利）的那张，避免把刚挂的紧止损撤掉。
      if (order.type === 'STOP_MARKET' || order.type === 'STOP') {
        const siblings = exchangeOrders.filter(
          (candidate) =>
            candidate.symbol === order.symbol &&
            baseOfClientOrderId(candidate.clientOrderId) === base &&
            (candidate.type === 'STOP_MARKET' || candidate.type === 'STOP'),
        );
        if (siblings.length > 1) {
          const direction: 'LONG' | 'SHORT' = intent.side === 'BUY' ? 'LONG' : 'SHORT';
          const position = positions.find(
            (candidate) =>
              candidate.symbol === order.symbol &&
              (candidate.positionAmt > 0 ? 'LONG' : 'SHORT') === direction,
          );
          const positionQty = position ? Math.abs(position.positionAmt) : 0;
          const sorted = [...siblings].sort((a, b) => {
            const coversA = positionQty > 0 && a.origQty >= positionQty - 1e-9 ? 1 : 0;
            const coversB = positionQty > 0 && b.origQty >= positionQty - 1e-9 ? 1 : 0;
            if (coversA !== coversB) return coversB - coversA;
            if (a.stopPrice > 0 && b.stopPrice > 0 && a.stopPrice !== b.stopPrice) {
              return direction === 'LONG' ? b.stopPrice - a.stopPrice : a.stopPrice - b.stopPrice;
            }
            return b.origQty - a.origQty || b.updateTimeMs - a.updateTimeMs;
          });
          const best = sorted[0]!;
          const bestCovers = positionQty > 0 && best.origQty >= positionQty - 1e-9;
          if (order.clientOrderId === best.clientOrderId && bestCovers) {
            if (
              best.stopPrice > 0 &&
              (direction === 'LONG' ? best.stopPrice > intent.planned_stop + 1e-9 : best.stopPrice < intent.planned_stop - 1e-9)
            ) {
              updateIntent(this.db, intent.id, { plannedStop: best.stopPrice }, this.clock());
            }
            for (const sibling of sorted.slice(1)) {
              const cancelled = await this.safeCancel(order.symbol, sibling.clientOrderId, issues);
              if (cancelled) {
                cancelledOrphans += 1;
                issues.push({
                  kind: 'DUPLICATE_STOP',
                  symbol: order.symbol,
                  intentId: intent.id,
                  detail: `意图 ${intent.id} 有 ${siblings.length} 张止损单`,
                  resolution: `保留最紧足量 ${best.clientOrderId}(stop=${best.stopPrice})，撤销 ${sibling.clientOrderId}`,
                  blocking: false,
                });
              }
            }
          }
        }
      }
    }

    const report = this.finish(
      startedAtMs,
      issues,
      { adoptedEntries, reattachedStops, cancelledOrphans, flattened, nakedRecoveries, positions, exchangeOrders },
      trigger,
    );
    const blocking = report.blocking;
    this.persistHealth(report, issues);
    if (blocking === 0 && getHealth(this.db).reconcileStatus !== 'CLEAN') {
      this.log('[reconcile] 对账清零，reconcile_status=CLEAN');
    }
    this.lastReport = report;
    return report;
  }

  /** 对账结果落 engine_health；失败路径也必须调用，避免上一轮 CLEAN 被误当成最新状态。 */
  private persistHealth(report: ReconcileReport, issues: ReconcileIssue[]): void {
    updateHealth(
      this.db,
      {
        reconcileStatus: report.blocking === 0 ? 'CLEAN' : 'DIRTY',
        lastReconcileMs: report.finishedAtMs,
        lastError:
          report.blocking === 0
            ? null
            : issues
                .filter((issue) => issue.blocking)
                .map((issue) => `${issue.kind}:${issue.detail}`)
                .join(' | ')
                .slice(0, 500),
      },
      report.finishedAtMs,
    );
  }

  private async reconcileIntent(
    intent: IntentRow,
    positions: PositionSnapshot[],
    exchangeOrders: OrderSnapshot[],
    filtersBySymbol: Map<string, ExchangeSymbolFilters>,
    issues: ReconcileIssue[],
    counters: {
      onAdopted: () => void;
      onReattached: (nakedMs: number) => void;
      onFlattened: () => void;
    },
  ): Promise<void> {
    const direction: 'LONG' | 'SHORT' = intent.side === 'BUY' ? 'LONG' : 'SHORT';

    // ① PENDING_SUBMIT：可能已经下出去了（进程被杀在「下单成功但还没落库成交」之间）
    if (intent.state === 'PENDING_SUBMIT') {
      const queried = await this.safeQuery(intent.symbol, intent.client_order_id, issues);
      if (!queried.ok) {
        // 查单本身失败（429/超时/网络抖动）绝不等价于「交易所未收到」：严禁标 CANCELED，保持 PENDING_SUBMIT + DIRTY 等待下轮确认。
        return;
      }
      const order = queried.order;
      if (!order) {
        updateIntent(this.db, intent.id, { state: 'CANCELED' }, this.clock());
        updateBrokerOrderByClientId(this.db, intent.client_order_id, { status: 'NOT_FOUND' }, this.clock());
        issues.push({
          kind: 'ENTRY_NOT_FOUND',
          symbol: intent.symbol,
          intentId: intent.id,
          detail: `PENDING_SUBMIT 意图 ${intent.client_order_id} 在交易所确认不存在`,
          resolution: '标记 CANCELED（交易所明确未收到，没有重复下单风险）',
          blocking: false,
        });
        return;
      }
      if (order.executedQty <= 0) {
        if (order.type === 'LIMIT') {
          const health = getHealth(this.db);
          const killed =
            Number(this.db.get<{ v: number }>('SELECT COALESCE(MAX(global_killed),0) AS v FROM risk_daily_state')?.v ?? 0) === 1;
          const feedUnhealthy = health.feedStatus !== 'HEALTHY';
          if (Number(health.manual_pause) === 1 || killed || feedUnhealthy) {
            const cancelled = await this.safeCancel(intent.symbol, intent.client_order_id, issues);
            if (cancelled) {
              const feedOnly = feedUnhealthy && Number(health.manual_pause) !== 1 && !killed;
              updateIntent(this.db, intent.id, { state: 'CANCELED' }, this.clock());
              updateBrokerOrderByClientId(this.db, intent.client_order_id, { status: 'CANCELED' }, this.clock());
              const plan = findPlanByEntryClientOrderId(this.db, intent.client_order_id);
              if (plan) {
                updatePlan(
                  this.db,
                  plan.id,
                  { state: 'MISSED', reason: feedOnly ? 'FEED_STALE' : 'PAUSED_OR_KILLED' },
                  this.clock(),
                );
              }
              issues.push({
                kind: 'ENTRY_CANCELLED_PAUSED',
                symbol: intent.symbol,
                intentId: intent.id,
                detail: feedOnly
                  ? `行情异常(${health.feedStatus})撤销未成交限价单 ${intent.client_order_id}`
                  : `暂停/熔断后撤销未成交限价单 ${intent.client_order_id}`,
                resolution: '已撤销，等待恢复',
                blocking: false,
              });
            }
            return;
          }
          issues.push({
            kind: 'ENTRY_PENDING_LIMIT',
            symbol: intent.symbol,
            intentId: intent.id,
            detail: `限价入场单 ${order.clientOrderId} 等待成交（price=${order.price} status=${order.status}）`,
            resolution: '保持等待；TTL/失效/暂停时撤销',
            blocking: false,
          });
          return;
        }
        issues.push({
          kind: 'ENTRY_PENDING',
          symbol: intent.symbol,
          intentId: intent.id,
          detail: `入场单 ${order.clientOrderId} 已存在但未成交（status=${order.status}）`,
          resolution: '保持 DIRTY，等待成交或人工处理',
          blocking: true,
        });
        return;
      }
      const avg = order.avgPrice > 0 ? order.avgPrice : intent.planned_entry;
      updateIntent(
        this.db,
        intent.id,
        { state: 'ENTRY_FILLED', netFilledQty: order.executedQty, avgEntryPrice: avg },
        this.clock(),
      );
      updateBrokerOrderByClientId(
        this.db,
        intent.client_order_id,
        { exchangeOrderId: order.exchangeOrderId, status: order.status, filledQty: order.executedQty, avgFillPrice: avg },
        this.clock(),
      );
      if (order.type === 'LIMIT' && (order.status === 'PARTIALLY_FILLED' || order.origQty > order.executedQty + 1e-9)) {
        await this.safeCancel(intent.symbol, intent.client_order_id, issues);
      }
      counters.onAdopted();
      markPlanConsumedByClientOrderId(this.db, intent.client_order_id, this.clock());
      insertEngineEvent(this.db, {
        atMs: this.clock(),
        traceId: systemTraceId('ORDER_FILLED', this.clock()),
        kind: 'ORDER_SUBMITTED',
        symbol: intent.symbol,
        decisionId: intent.decision_id,
        intentId: intent.id,
        detail: {
          status: 'FILLED',
          filledQty: order.executedQty,
          avgEntryPrice: avg,
          stopLossOrderId: null,
          tpOrders: [],
          detail: '限价入场成交，正在补挂保护单',
        },
      });
      await this.alert(
        'INFO',
        `实盘下单 ${intent.symbol}`,
        `限价入场成交 ${order.executedQty}@${avg}，正在补挂止损/止盈`,
      );
      issues.push({
        kind: 'ADOPTED_ENTRY',
        symbol: intent.symbol,
        intentId: intent.id,
        detail: `重启后发现入场单已成交 ${order.executedQty}@${avg}，采纳既有成交（不重复下单）`,
        resolution: '转为 ENTRY_FILLED 并补挂保护单',
        blocking: false,
      });
      intent = { ...intent, state: 'ENTRY_FILLED', net_filled_qty: order.executedQty, avg_entry_price: avg };
    }

    const qty = intent.net_filled_qty;
    const position = positions.find(
      (candidate) => candidate.symbol === intent.symbol && Math.sign(candidate.positionAmt) === (direction === 'LONG' ? 1 : -1),
    );

    // ② 持仓已消失：说明止损/止盈在停机期间成交了
    if (!position) {
      const detected = await this.detectExitFill(intent, issues);
      if (detected) {
        await this.engine.closeIntent({
          intentId: intent.id,
          exitPrice: detected.price,
          qty: detected.qty,
          reason: detected.reason,
          nowMs: this.clock(),
          exitClientOrderId: detected.clientOrderId,
        });
        issues.push({
          kind: 'EXIT_DETECTED',
          symbol: intent.symbol,
          intentId: intent.id,
          detail: `停机期间 ${detected.clientOrderId} 已成交 ${detected.qty}@${detected.price}`,
          resolution: '按交易所成交价补齐平仓记录',
          blocking: false,
        });
      } else if (intent.state === 'ENTRY_FILLED' || intent.state === 'EXIT_PROTECTED' || intent.state === 'ERROR_RECONCILE') {
        updateIntent(this.db, intent.id, { state: 'ERROR_RECONCILE' }, this.clock());
        issues.push({
          kind: 'POSITION_MISSING_UNEXPLAINED',
          symbol: intent.symbol,
          intentId: intent.id,
          detail: `意图 ${intent.id} 仍为 ${intent.state}，但交易所已无持仓且找不到成交回报`,
          resolution: '标记 ERROR_RECONCILE，需人工核对',
          blocking: true,
        });
      }
      return;
    }

    // ③ 有持仓：必须确认保护单在场
    const base = intent.client_order_id;
    const ownOrders = exchangeOrders.filter((order) => baseOfClientOrderId(order.clientOrderId) === base);
    const stopOrders = ownOrders.filter((order) => order.type === 'STOP_MARKET' || order.type === 'STOP');
    const exchangeQty = Math.abs(position.positionAmt);

    if (stopOrders.length === 0) {
      const stopPrice = intent.planned_stop;
      const breached =
        direction === 'LONG' ? position.markPrice <= stopPrice : position.markPrice >= stopPrice;
      const nakedFromMs = this.nakedSince(intent);
      const nakedMs = Math.max(0, this.clock() - nakedFromMs);

      if (breached) {
        const okFlatten = await this.engine.flattenPosition({
          intentId: intent.id,
          symbol: intent.symbol,
          direction,
          qty: exchangeQty,
          reason: 'EMERGENCY_CLOSE',
          nowMs: this.clock(),
        });
        counters.onFlattened();
        await this.alert(
          'CRITICAL',
          '裸奔仓位已击穿止损，已市价平仓',
          `${intent.symbol} ${direction} mark=${position.markPrice} stop=${stopPrice} qty=${exchangeQty}`,
        );
        issues.push({
          kind: 'STOP_BREACHED_FLATTEN',
          symbol: intent.symbol,
          intentId: intent.id,
          detail: `无止损且标记价 ${position.markPrice} 已越过止损 ${stopPrice}（裸奔 ${nakedMs}ms）`,
          resolution: okFlatten ? '已市价 reduceOnly 平仓' : '平仓失败，需人工介入',
          blocking: !okFlatten,
        });
        return;
      }

      const filters = filtersBySymbol.get(intent.symbol);
      if (!filters) {
        if (nakedMs > this.nakedPositionMaxMs) {
          const okFlatten = await this.engine.flattenPosition({
            intentId: intent.id,
            symbol: intent.symbol,
            direction,
            qty: exchangeQty,
            reason: 'EMERGENCY_CLOSE',
            nowMs: this.clock(),
          });
          counters.onFlattened();
          await this.alert(
            'CRITICAL',
            okFlatten ? '拿不到过滤器且裸奔超阈值，已紧急平仓' : '拿不到过滤器、裸奔超阈值且平仓失败',
            `${intent.symbol} ${direction} nakedMs=${nakedMs} > ${this.nakedPositionMaxMs} qty=${exchangeQty}`,
          );
          issues.push({
            kind: 'REPROTECT_FAILED',
            symbol: intent.symbol,
            intentId: intent.id,
            detail: `拿不到交易所过滤器且裸奔 ${nakedMs}ms 超阈值`,
            resolution: okFlatten ? '已市价 reduceOnly 紧急平仓' : '平仓失败，需人工介入',
            blocking: !okFlatten,
          });
          return;
        }
        issues.push({
          kind: 'REPROTECT_FAILED',
          symbol: intent.symbol,
          intentId: intent.id,
          detail: '拿不到交易所过滤器，无法补挂止损',
          resolution: '保持 DIRTY',
          blocking: true,
        });
        return;
      }
      const repair = await this.engine.reprotect({
        intentId: intent.id,
        symbol: intent.symbol,
        direction,
        qty: exchangeQty,
        stopPrice,
        tp1: intent.planned_tp1,
        tp2: intent.planned_tp2,
        tpMode: this.resolveTpMode(intent),
        filters,
      });
      if (repair.stopLossOrderId) {
        updateIntent(this.db, intent.id, { state: 'EXIT_PROTECTED' }, this.clock());
        counters.onReattached(nakedMs);
        this.log(
          `[reconcile] NAKED_POSITION_RECOVERED intentId=${intent.id} symbol=${intent.symbol} nakedMs=${nakedMs} stop=${repair.stopLossOrderId}`,
        );
        if (nakedMs > this.nakedPositionMaxMs) {
          await this.alert('CRITICAL', '裸奔仓位超时未保护', `${intent.symbol} 裸奔 ${nakedMs}ms > ${this.nakedPositionMaxMs}ms`);
        }
        issues.push({
          kind: 'POSITION_WITHOUT_STOP',
          symbol: intent.symbol,
          intentId: intent.id,
          detail: `持仓 ${exchangeQty} 无止损（裸奔 ${nakedMs}ms）`,
          resolution: `已补挂 STOP_MARKET ${repair.stopLossOrderId}`,
          blocking: false,
        });
      } else {
        // 补挂失败且裸奔已超阈值：不再等待下一轮，立刻市价 reduceOnly 平仓保底
        if (nakedMs > this.nakedPositionMaxMs) {
          const okFlatten = await this.engine.flattenPosition({
            intentId: intent.id,
            symbol: intent.symbol,
            direction,
            qty: exchangeQty,
            reason: 'EMERGENCY_CLOSE',
            nowMs: this.clock(),
          });
          counters.onFlattened();
          await this.alert(
            'CRITICAL',
            okFlatten ? '裸奔超阈值且补挂失败，已紧急平仓' : '裸奔超阈值、补挂与平仓均失败',
            `${intent.symbol} ${direction} nakedMs=${nakedMs} > ${this.nakedPositionMaxMs} qty=${exchangeQty} errors=${repair.errors.join(' | ')}`,
          );
          issues.push({
            kind: 'REPROTECT_FAILED',
            symbol: intent.symbol,
            intentId: intent.id,
            detail: `补挂止损失败且裸奔 ${nakedMs}ms 超阈值: ${repair.errors.join(' | ')}`,
            resolution: okFlatten ? '已市价 reduceOnly 紧急平仓' : '平仓失败，需人工介入',
            blocking: !okFlatten,
          });
          return;
        }
        issues.push({
          kind: 'REPROTECT_FAILED',
          symbol: intent.symbol,
          intentId: intent.id,
          detail: `补挂止损失败: ${repair.errors.join(' | ')}`,
          resolution: '保持 DIRTY，等待下一轮或人工介入',
          blocking: true,
        });
      }
      return;
    }

    // 保护单在场但数量与持仓不一致（部分成交后会这样）→ 用交易所持仓数量校正
    const stopQty = Math.max(...stopOrders.map((order) => order.origQty));
    if (stopQty < exchangeQty - 1e-9) {
      const filters = filtersBySymbol.get(intent.symbol);
      if (!filters) {
        issues.push({
          kind: 'REPROTECT_FAILED',
          symbol: intent.symbol,
          intentId: intent.id,
          detail: '拿不到交易所过滤器，无法修复不足量止损',
          resolution: '保持 DIRTY',
          blocking: true,
        });
      } else {
        const revision = nextStopLossRepairRevision(
          ordersForIntent(this.db, intent.id).map((row) => row.client_order_id),
        );
        const repair = await this.engine.repairStop({
          intentId: intent.id,
          symbol: intent.symbol,
          direction,
          qty: exchangeQty,
          stopPrice: intent.planned_stop,
          filters,
          revision,
        });
        if (repair.ok) {
          await this.alert(
            'WARN',
            '止损数量已修复',
            `${intent.symbol} stopQty=${stopQty} → position=${exchangeQty}，新止损 ${repair.stopLossOrderId}` +
              (repair.errors.length ? `；撤旧单部分失败: ${repair.errors.join(' | ')}` : ''),
          );
          issues.push({
            kind: 'POSITION_WITHOUT_STOP',
            symbol: intent.symbol,
            intentId: intent.id,
            detail: `止损数量 ${stopQty} 小于持仓 ${exchangeQty}（已修复）`,
            resolution:
              `已挂 ${repair.stopLossOrderId} 并撤销旧止损` +
              (repair.errors.length ? `；撤旧单部分失败: ${repair.errors.join(' | ')}` : ''),
            blocking: repair.errors.length > 0,
          });
        } else {
          await this.alert(
            'CRITICAL',
            '止损数量不足且修复失败',
            `${intent.symbol} stopQty=${stopQty} < position=${exchangeQty}: ${repair.errors.join(' | ')}`,
          );
          issues.push({
            kind: 'POSITION_WITHOUT_STOP',
            symbol: intent.symbol,
            intentId: intent.id,
            detail: `止损数量 ${stopQty} 小于持仓 ${exchangeQty}（部分保护）`,
            resolution: '修复失败，保持 DIRTY，需人工介入',
            blocking: true,
          });
        }
      }
    } else if (Math.abs(stopQty - exchangeQty) > 1e-9) {
      // 减仓锁利后若进程中断导致止损数量大于剩余持仓，同样通过 0ms 裸奔 repairStop 自动缩量修复
      const filters = filtersBySymbol.get(intent.symbol);
      if (!filters) {
        issues.push({
          kind: 'POSITION_WITHOUT_STOP',
          symbol: intent.symbol,
          intentId: intent.id,
          detail: `止损数量 ${stopQty} 大于持仓 ${exchangeQty}（缺过滤器）`,
          resolution: '保持原止损，待获取过滤器后缩量',
          blocking: false,
        });
      } else {
        const revision = nextStopLossRepairRevision(
          ordersForIntent(this.db, intent.id).map((row) => row.client_order_id),
        );
        const repair = await this.engine.repairStop({
          intentId: intent.id,
          symbol: intent.symbol,
          direction,
          qty: exchangeQty,
          stopPrice: intent.planned_stop,
          filters,
          revision,
        });
        issues.push({
          kind: 'POSITION_WITHOUT_STOP',
          symbol: intent.symbol,
          intentId: intent.id,
          detail: `止损数量 ${stopQty} 与持仓 ${exchangeQty} 不一致`,
          resolution: repair.ok
            ? `已按剩余持仓 ${exchangeQty} 重挂 ${repair.stopLossOrderId} 并撤销超量旧止损`
            : `缩量重挂失败（保留原止损保护）: ${repair.errors.join(' | ')}`,
          blocking: false,
        });
      }
    }
  }

  private nakedSince(intent: IntentRow): number {
    const entryOrder = ordersForIntent(this.db, intent.id).find((row) => row.role === 'ENTRY');
    if (entryOrder?.updated_at_ms) return entryOrder.updated_at_ms;
    return intent.updated_at_ms;
  }

  private async detectExitFill(
    intent: IntentRow,
    issues: ReconcileIssue[],
  ): Promise<{
    clientOrderId: string;
    price: number;
    qty: number;
    reason: 'STOP_LOSS' | 'TP1' | 'TP2' | 'EMERGENCY_CLOSE';
  } | null> {
    const locals = ordersForIntent(this.db, intent.id);
    const fills: Array<{ clientOrderId: string; price: number; qty: number; reason: 'STOP_LOSS' | 'TP1' | 'TP2' | 'EMERGENCY_CLOSE' }> = [];

    // SPLIT_50_50 可能两条腿都成交：必须合并全部成交腿，不能只取第一条
    for (const row of locals) {
      if (row.role === 'ENTRY') continue;
      const queried = await this.safeQuery(intent.symbol, row.client_order_id, issues);
      const order = queried.ok ? queried.order : null;
      if (!order || order.executedQty <= 0) continue;
      const reason =
        row.role === 'STOP_LOSS'
          ? 'STOP_LOSS'
          : row.role === 'TP2'
            ? 'TP2'
            : row.role === 'EMERGENCY_CLOSE'
              ? 'EMERGENCY_CLOSE'
              : 'TP1';
      const price = order.avgPrice > 0 ? order.avgPrice : order.stopPrice;
      updateBrokerOrderByClientId(
        this.db,
        row.client_order_id,
        {
          exchangeOrderId: order.exchangeOrderId,
          status: order.status,
          filledQty: order.executedQty,
          avgFillPrice: price,
        },
        this.clock(),
      );
      fills.push({ clientOrderId: row.client_order_id, price, qty: order.executedQty, reason });
    }

    if (fills.length === 0) return null;
    const totalQty = fills.reduce((sum, fill) => sum + fill.qty, 0);
    const weightedPrice = fills.reduce((sum, fill) => sum + fill.price * fill.qty, 0) / totalQty;
    // 主导腿的 clientOrderId / reason 作为代表（用于日志与手续费定位）
    const dominant = fills.reduce((best, fill) => (fill.qty > best.qty ? fill : best));
    return {
      clientOrderId: dominant.clientOrderId,
      price: Number(weightedPrice.toFixed(8)),
      qty: Number(totalQty.toFixed(8)),
      reason: dominant.reason,
    };
  }

  private resolveTpMode(intent: IntentRow): ExecutionTpMode {
    const row = this.db.get<{ ai_tp_mode: string | null }>(
      'SELECT ai_tp_mode FROM ai_decisions WHERE id = ?',
      [intent.decision_id],
    );
    if (
      row?.ai_tp_mode === 'TP1_FULL' ||
      row?.ai_tp_mode === 'SPLIT_50_50' ||
      row?.ai_tp_mode === 'TRAILING_ONLY'
    ) {
      return row.ai_tp_mode;
    }
    return tpModeOf(intent);
  }

  private async loadFilters(symbols: string[], issues: ReconcileIssue[]): Promise<Map<string, ExchangeSymbolFilters>> {
    void issues;
    if (symbols.length === 0) return new Map();
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const fetched = await this.broker.getSymbolFilters(symbols);
        this.seedFilters(fetched);
        return fetched;
      } catch (error) {
        lastError = error;
        if (attempt < 3 && this.filterRetryDelayMs > 0) {
          await this.sleep(this.filterRetryDelayMs);
        }
      }
    }
    const fallback = new Map<string, ExchangeSymbolFilters>();
    const missing: string[] = [];
    for (const symbol of symbols) {
      const cached = this.filterCache.get(symbol);
      if (cached) fallback.set(symbol, cached);
      else missing.push(symbol);
    }
    this.log(
      `[reconcile] 拉取 exchangeInfo 重试 3 次失败（${describeError(lastError)}）` +
        (fallback.size > 0 ? `，回退缓存 [${[...fallback.keys()].join(',')}]` : '') +
        (missing.length > 0 ? `，无缓存 [${missing.join(',')}]` : ''),
    );
    return fallback;
  }

  private async safeQuery(
    symbol: string,
    clientOrderId: string,
    issues: ReconcileIssue[],
  ): Promise<{ ok: true; order: OrderSnapshot | null } | { ok: false }> {
    try {
      const order = await this.broker.queryOrder(symbol, clientOrderId);
      return { ok: true, order };
    } catch (error) {
      issues.push({
        kind: 'ENTRY_PENDING',
        symbol,
        intentId: null,
        detail: `查单失败 ${clientOrderId}: ${describeError(error)}`,
        resolution: '保持 DIRTY，严禁据此将意图判死',
        blocking: true,
      });
      return { ok: false };
    }
  }

  private async safeCancel(symbol: string, clientOrderId: string, issues: ReconcileIssue[]): Promise<boolean> {
    try {
      await this.broker.cancelOrder(symbol, clientOrderId);
      updateBrokerOrderByClientId(this.db, clientOrderId, { status: 'CANCELED' }, this.clock());
      return true;
    } catch (error) {
      const message = describeError(error);
      const isUnknownOrder =
        (error instanceof BrokerError && error.code === -2011) ||
        /Unknown order|-2011|Order does not exist/i.test(message);
      if (isUnknownOrder) {
        try {
          const queried = await this.broker.queryOrder(symbol, clientOrderId);
          if (queried && (queried.executedQty > 0 || queried.status === 'FILLED' || queried.status === 'PARTIALLY_FILLED')) {
            updateBrokerOrderByClientId(
              this.db,
              clientOrderId,
              {
                exchangeOrderId: queried.exchangeOrderId,
                status: queried.status,
                filledQty: queried.executedQty,
                avgFillPrice: queried.avgPrice > 0 ? queried.avgPrice : null,
              },
              this.clock(),
            );
            return false;
          }
          if (!queried || queried.status === 'CANCELED' || queried.status === 'EXPIRED') {
            updateBrokerOrderByClientId(this.db, clientOrderId, { status: 'CANCELED' }, this.clock());
            return true;
          }
        } catch (queryError) {
          issues.push({
            kind: 'CANCEL_FAILED',
            symbol,
            intentId: null,
            detail: `撤单 -2011 后查单失败 ${clientOrderId}: ${describeError(queryError)}`,
            resolution: '保持 DIRTY 阻断新开仓，防止孤儿挂单误平未来同币新仓',
            blocking: true,
          });
          return false;
        }
      }
      issues.push({
        kind: 'CANCEL_FAILED',
        symbol,
        intentId: null,
        detail: `撤单失败 ${clientOrderId}: ${message}`,
        resolution: '保持 DIRTY 阻断新开仓，防止孤儿挂单误平未来同币新仓',
        blocking: true,
      });
      return false;
    }
  }

  private finish(
    startedAtMs: number,
    issues: ReconcileIssue[],
    counters: {
      adoptedEntries: number;
      reattachedStops: number;
      cancelledOrphans: number;
      flattened: number;
      nakedRecoveries: Array<{ intentId: number; nakedMs: number }>;
      positions: PositionSnapshot[];
      exchangeOrders: OrderSnapshot[];
    },
    trigger: 'startup' | 'periodic',
  ): ReconcileReport {
    const finishedAtMs = this.clock();
    const blocking = issues.filter((issue) => issue.blocking).length;
    const report: ReconcileReport = {
      startedAtMs,
      finishedAtMs,
      durationMs: finishedAtMs - startedAtMs,
      clean: blocking === 0,
      blocking,
      issues,
      openIntents: openIntents(this.db).length,
      exchangePositions: counters.positions.length,
      exchangeOrders: counters.exchangeOrders.length,
      adoptedEntries: counters.adoptedEntries,
      reattachedStops: counters.reattachedStops,
      cancelledOrphans: counters.cancelledOrphans,
      flattened: counters.flattened,
      nakedRecoveries: counters.nakedRecoveries,
    };
    this.log(
      `[reconcile] ${trigger} 完成 clean=${report.clean} blocking=${blocking} adopted=${report.adoptedEntries} reattached=${report.reattachedStops} orphanCancelled=${report.cancelledOrphans} flattened=${report.flattened} durationMs=${report.durationMs}`,
    );
    return report;
  }
}

type intentKey = string;

export function tpModeOf(intent: IntentRow): TpMode {
  return intent.planned_tp2 === null ? 'TP1_FULL' : 'SPLIT_50_50';
}
