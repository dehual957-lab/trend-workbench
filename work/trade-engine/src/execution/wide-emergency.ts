/**
 * 宽池 22% 组合级终极熔断与持久化急停平仓执行器（F-07）。
 *
 * 核心安全红线：
 *   1. 触发熔断时必须先同步写入 global_killed + engine_health 停机态并立即递增
 *      risk_generation，第一时间作废所有在途普通调仓批次。
 *   2. 逐币平仓严格遵循「先市价 reduceOnly 平仓 → 复查交易所 positionRisk === 0
 *      → 确认归零后再撤该币所有普通挂单与 Algo 保护单」的顺序；
 *      若平仓失败或仍有残仓，严禁撤止损单，留待下一轮重试。
 */
import type { Db } from '../db/client.ts';
import type { BrokerAdapter, PositionSnapshot } from '../brokers/types.ts';
import { updateHealth } from '../db/ledger.ts';
import type {
  FlattenJobInput,
  PortfolioPositionRow,
  WideDirection,
  WidePortfolioLedger,
} from '../db/wide-ledger.ts';
import type { RiskLedger } from '../risk/guard.ts';
import { describeError } from './engine.ts';

const ZERO_EPSILON = 1e-12;
const CLIENT_ORDER_ID_MAX = 36;
/** 急停触发后允许「空队列补扫」的时间窗，用于接管快照之后才落地的成交。 */
const EMERGENCY_RESCAN_WINDOW_MS = 10 * 60_000;

export interface WideEmergencyFlattenerDeps {
  db: Db;
  broker: BrokerAdapter;
  wideLedger: WidePortfolioLedger;
  riskLedger: RiskLedger;
  portfolioId: string;
  clock?: () => number;
  logger?: (line: string) => void;
  alert?: (level: 'INFO' | 'WARN' | 'CRITICAL', title: string, detail: string) => void | Promise<void>;
}

export interface EmergencyKillOutcome {
  riskGeneration: number;
  enqueuedCount: number;
}

export interface ProcessFlattenOutcome {
  processed: number;
  done: number;
  retrying: number;
}

/** 构造 <= 36 字符的急停平仓单 clientOrderId：tw_wf_{gen}_{sym}_{attempt} */
export function wideFlattenClientOrderId(riskGeneration: number, symbol: string, attempt: number): string {
  const prefix = `tw_wf_${Math.trunc(riskGeneration)}_`;
  const suffix = `_${Math.trunc(attempt)}`;
  const maxSymLen = Math.max(1, CLIENT_ORDER_ID_MAX - prefix.length - suffix.length);
  const cleanSym = symbol.replace(/[^A-Za-z0-9]/g, '').slice(0, maxSymLen);
  return `${prefix}${cleanSym}${suffix}`.slice(0, CLIENT_ORDER_ID_MAX);
}

export class WideEmergencyFlattener {
  private readonly db: Db;
  private readonly broker: BrokerAdapter;
  private readonly wideLedger: WidePortfolioLedger;
  private readonly riskLedger: RiskLedger;
  private readonly portfolioId: string;
  private readonly clock: () => number;
  private readonly log: (line: string) => void;
  private readonly alert: (level: 'INFO' | 'WARN' | 'CRITICAL', title: string, detail: string) => void | Promise<void>;
  /**
   * V-4：急停补扫窗口。
   *
   * 只有真正的急停（triggerEmergencyKill）才会把它推到未来；窗口内允许在队列空时补扫账户，
   * 用于接管「快照之后才落地」的成交。正常周期性调用（无任务、无急停）必须保持纯 no-op——
   * 旧实现无条件补扫，导致重启后 17 个正常持仓被误判为未接管并全部市价平仓。
   */
  private emergencyActiveUntilMs = 0;

  constructor(deps: WideEmergencyFlattenerDeps) {
    this.db = deps.db;
    this.broker = deps.broker;
    this.wideLedger = deps.wideLedger;
    this.riskLedger = deps.riskLedger;
    this.portfolioId = deps.portfolioId;
    this.clock = deps.clock ?? (() => Date.now());
    this.log = deps.logger ?? (() => {});
    this.alert = deps.alert ?? (() => {});
  }

  async triggerEmergencyKill(reason: string, nowMs = this.clock()): Promise<EmergencyKillOutcome> {
    // 1. 同步写入全局熔断与停机健康标志，并立刻抢占递增 risk_generation
    this.riskLedger.killGlobal(reason, nowMs);
    updateHealth(
      this.db,
      {
        manualPause: true,
        pauseReason: reason,
        pausedAtMs: nowMs,
        lastError: `EMERGENCY_KILL: ${reason}`,
      },
      nowMs,
    );
    const riskGeneration = this.wideLedger.bumpRiskGeneration(nowMs);
    // 只有真实急停才开启补扫窗口；正常周期性 process 不得触发任何账户扫描
    this.emergencyActiveUntilMs = nowMs + EMERGENCY_RESCAN_WINDOW_MS;

    // 2. 收集待平仓目标：交易所真实非零持仓 ∪ 本地 OPEN/CLOSING 宽池持仓
    const targets = new Map<string, FlattenJobInput>();
    const addTarget = (symbol: string, direction: WideDirection) => {
      const key = `${symbol}|${direction}`;
      if (!targets.has(key)) {
        targets.set(key, { riskGeneration, symbol, direction });
      }
    };

    try {
      const exchangePositions = await this.broker.getPositions();
      for (const pos of exchangePositions) {
        if (Math.abs(pos.positionAmt) <= ZERO_EPSILON) continue;
        const direction: WideDirection = pos.positionAmt > 0 ? 'LONG' : 'SHORT';
        addTarget(pos.symbol, direction);
      }
    } catch (error) {
      const errMsg = describeError(error);
      this.log(`[wide-emergency] triggerEmergencyKill 读取交易所仓位失败，回退本地仓位清单: ${errMsg}`);
    }

    for (const status of ['OPEN', 'CLOSING'] as const) {
      for (const pos of this.wideLedger.listPositions(this.portfolioId, status)) {
        addTarget(pos.symbol, pos.direction);
      }
    }

    const enqueuedCount = this.wideLedger.enqueueFlattenJobs([...targets.values()], nowMs);
    this.log(
      `[wide-emergency] 触发全局急停熔断 reason=${reason} riskGeneration=${riskGeneration} enqueued=${enqueuedCount}`,
    );
    await this.alert(
      'CRITICAL',
      '宽池组合触发终极急停熔断',
      `reason=${reason} riskGeneration=${riskGeneration} enqueued=${enqueuedCount}`,
    );
    return { riskGeneration, enqueuedCount };
  }

  async processPendingFlattenJobs(nowMs = this.clock()): Promise<ProcessFlattenOutcome> {
    // V-4 修正（P0 回归）：**只有在急停真正激活时才允许补扫账户**。
    //
    // 旧实现每轮无条件 rescanAndEnqueueMissing()，而周期性对账每 60s 都会调用本方法——
    // 于是一次正常重启后，17 个 status=OPEN 的正常宽池持仓被当成「未接管」全部市价平掉。
    // 现在：
    //   - 没有任何待处理任务、且不在急停时间窗内 → 纯 no-op，绝不读账户、绝不入队；
    //   - 急停触发后 10 分钟窗口内才补扫（用于接管快照之后才落地的成交）。
    const pendingBefore = this.wideLedger.listPendingFlattenJobs();
    const emergencyActive = pendingBefore.length > 0 || nowMs < this.emergencyActiveUntilMs;
    if (!emergencyActive) {
      return { processed: 0, done: 0, retrying: 0 };
    }
    await this.rescanAndEnqueueMissing(nowMs);
    const jobs = this.wideLedger.listPendingFlattenJobs();
    let processed = 0;
    let done = 0;
    let retrying = 0;

    for (const job of jobs) {
      processed += 1;
      try {
        const positions = await this.broker.getPositions(job.symbol);
        const livePos = this.findLivePosition(positions, job.symbol);
        const posAmt = livePos ? livePos.positionAmt : 0;

        if (Math.abs(posAmt) <= ZERO_EPSILON) {
          // 交易所仓位已归零：安全清理残留普通挂单与 Algo 保护单
          await this.broker.cancelAllOpenOrders(job.symbol);
          await this.closeLocalPositionIfNeeded(job.symbol, job.direction, livePos?.markPrice ?? null, null, null, nowMs);
          this.wideLedger.markFlattenJobDone(job.id, nowMs);
          this.log(`[wide-emergency] ${job.symbol} 仓位已归零并清理挂单，任务 #${job.id} DONE`);
          done += 1;
          continue;
        }

        // 仍有持仓：绝不先撤止损单！先发 MARKET + reduceOnly 平仓，复查归零后再撤保护单
        const actualDirection: WideDirection = posAmt > 0 ? 'LONG' : 'SHORT';
        const exitSide: 'BUY' | 'SELL' = actualDirection === 'LONG' ? 'SELL' : 'BUY';
        const qty = Math.abs(posAmt);
        const clientOrderId = wideFlattenClientOrderId(job.risk_generation, job.symbol, job.attempts + 1);

        const order = await this.broker.createOrder({
          symbol: job.symbol,
          side: exitSide,
          type: 'MARKET',
          quantity: qty,
          clientOrderId,
          reduceOnly: true,
        });

        const afterPositions = await this.broker.getPositions(job.symbol);
        const remainingPos = this.findLivePosition(afterPositions, job.symbol);
        const remainingAmt = remainingPos ? Math.abs(remainingPos.positionAmt) : 0;
        const fillPrice =
          order.avgPrice > 0
            ? order.avgPrice
            : livePos && livePos.markPrice > 0
              ? livePos.markPrice
              : null;

        if (remainingAmt <= ZERO_EPSILON) {
          await this.closeLocalPositionIfNeeded(
            job.symbol,
            actualDirection,
            fillPrice,
            clientOrderId,
            order.exchangeOrderId,
            nowMs,
          );
          if (actualDirection !== job.direction) {
            await this.closeLocalPositionIfNeeded(
              job.symbol,
              job.direction,
              fillPrice,
              clientOrderId,
              order.exchangeOrderId,
              nowMs,
            );
          }
          // 确认归零后才撤销该币普通挂单与 Algo 保护单
          await this.broker.cancelAllOpenOrders(job.symbol);
          this.wideLedger.markFlattenJobDone(job.id, nowMs);
          this.log(
            `[wide-emergency] ${job.symbol} 市价急停平仓完成 qty=${qty} cid=${clientOrderId}，已撤保护单，任务 #${job.id} DONE`,
          );
          done += 1;
        } else {
          // 仍有残余仓位：绝不撤保护单！仅同步局部减仓并标记 RETRYING
          this.recordPartialFlattenIfNeeded(
            job.symbol,
            actualDirection,
            remainingAmt,
            fillPrice,
            clientOrderId,
            order.exchangeOrderId,
            nowMs,
          );
          const errMsg = `平仓后交易所仍有残余仓位 remaining=${remainingAmt}（保留保护单待重试）`;
          this.wideLedger.markFlattenJobRetry(job.id, errMsg, nowMs);
          this.log(`[wide-emergency] ${job.symbol} ${errMsg}`);
          retrying += 1;
        }
      } catch (error) {
        // 下单或查仓异常：绝不撤保护单！留待下一轮继续重试
        const errMsg = describeError(error);
        this.wideLedger.markFlattenJobRetry(job.id, errMsg, nowMs);
        this.log(`[wide-emergency] ${job.symbol} 急停平仓异常（保留保护单待重试）: ${errMsg}`);
        retrying += 1;
      }
    }

    return { processed, done, retrying };
  }

  /**
   * V-4：全账户补扫，把「真正未接管」的仓位补进急停队列。
   *
   * 调用方必须先确认急停处于激活状态（见 processPendingFlattenJobs 的门禁）。
   * 这里再排除一层：本地 `portfolio_positions` 中同为 OPEN/CLOSING 的 symbol+direction 属于
   * 正常托管仓位，绝不能被当成孤儿。旧实现只与 pending 队列比对、不看本地账本，
   * 一次正常重启就把 17 个 OPEN 持仓全部误平。
   */
  private async rescanAndEnqueueMissing(nowMs: number): Promise<void> {
    try {
      const managedKeys = new Set(
        this.wideLedger
          .listPositions(this.portfolioId)
          .filter((row) => row.status === 'OPEN' || row.status === 'CLOSING')
          .map((row) => `${row.symbol}|${row.direction}`),
      );
      const positions = await this.broker.getPositions();
      const pendingKeys = new Set(
        this.wideLedger
          .listPendingFlattenJobs()
          .map((job) => `${job.symbol}|${job.direction}`),
      );
      const riskGeneration = this.wideLedger.getRiskGeneration();
      const toEnqueue: FlattenJobInput[] = [];
      for (const position of positions) {
        if (Math.abs(position.positionAmt) <= ZERO_EPSILON) continue;
        const direction: WideDirection = position.positionAmt > 0 ? 'LONG' : 'SHORT';
        const key = `${position.symbol}|${direction}`;
        if (managedKeys.has(key)) continue;
        if (pendingKeys.has(key)) continue;
        pendingKeys.add(key);
        toEnqueue.push({ riskGeneration, symbol: position.symbol, direction });
      }
      if (toEnqueue.length > 0) {
        const enqueued = this.wideLedger.enqueueFlattenJobs(toEnqueue, nowMs);
        this.log(
          `[wide-emergency] 全账户补扫发现 ${toEnqueue.length} 个未接管仓位（${toEnqueue
            .map((job) => job.symbol)
            .join(',')}），已入队 ${enqueued} 条`,
        );
      }
    } catch (error) {
      this.log(`[wide-emergency] 全账户补扫读取仓位失败（下轮重试）：${describeError(error)}`);
    }
  }

  private findLivePosition(positions: PositionSnapshot[], symbol: string): PositionSnapshot | undefined {
    return positions.find((pos) => pos.symbol === symbol && Math.abs(pos.positionAmt) > ZERO_EPSILON);
  }

  private recordPartialFlattenIfNeeded(
    symbol: string,
    direction: WideDirection,
    remainingExchangeQty: number,
    fillPrice: number | null,
    clientOrderId: string,
    exchangeOrderId: string | null,
    nowMs: number,
  ): void {
    const localPos = this.wideLedger.getPosition(this.portfolioId, symbol, direction);
    if (!localPos || localPos.status === 'CLOSED') return;
    if (localPos.qty <= remainingExchangeQty + ZERO_EPSILON) return;
    const price = fillPrice && fillPrice > 0 ? fillPrice : localPos.avg_entry_price;
    if (!price || !(price > 0) || !localPos.avg_entry_price || !(localPos.avg_entry_price > 0)) return;
    const reducedQty = localPos.qty - remainingExchangeQty;
    this.wideLedger.applyFillEvent({
      portfolioId: this.portfolioId,
      symbol,
      direction,
      eventType: 'EMERGENCY_FLATTEN',
      qtyDelta: -reducedQty,
      price,
      clientOrderId,
      exchangeOrderId,
      createdAtMs: nowMs,
    });
  }

  private async closeLocalPositionIfNeeded(
    symbol: string,
    direction: WideDirection,
    preferredPrice: number | null,
    clientOrderId: string | null,
    exchangeOrderId: string | null,
    nowMs: number,
  ): Promise<void> {
    const localPos = this.wideLedger.getPosition(this.portfolioId, symbol, direction);
    if (!localPos || localPos.status === 'CLOSED') return;
    if (localPos.qty > ZERO_EPSILON && localPos.avg_entry_price && localPos.avg_entry_price > 0) {
      const price = await this.resolveClosePrice(symbol, preferredPrice, localPos);
      if (price > 0) {
        this.wideLedger.applyFillEvent({
          portfolioId: this.portfolioId,
          symbol,
          direction,
          eventType: 'EMERGENCY_FLATTEN',
          qtyDelta: -localPos.qty,
          price,
          clientOrderId,
          exchangeOrderId,
          createdAtMs: nowMs,
        });
        this.wideLedger.markStopActive(this.portfolioId, symbol, direction, null, null, null, nowMs);
        return;
      }
    }
    this.forceMarkClosed(localPos.id, nowMs);
  }

  private async resolveClosePrice(
    symbol: string,
    preferredPrice: number | null,
    localPos: PortfolioPositionRow,
  ): Promise<number> {
    if (preferredPrice !== null && Number.isFinite(preferredPrice) && preferredPrice > 0) {
      return preferredPrice;
    }
    try {
      const idx = await this.broker.getPremiumIndex(symbol);
      if (Number.isFinite(idx.markPrice) && idx.markPrice > 0) return idx.markPrice;
    } catch {
      /* 标记价查询失败时回退持仓均价，确保本地账本能收口 */
    }
    return localPos.avg_entry_price ?? 0;
  }

  private forceMarkClosed(positionId: number, nowMs: number): void {
    this.db.run(
      `UPDATE portfolio_positions
          SET qty = 0, status = 'CLOSED',
              active_stop_algo_id = NULL, active_stop_client_id = NULL,
              superseded_stop_algo_id = NULL, superseded_stop_client_id = NULL,
              stop_price = NULL, stop_state = 'NONE',
              closed_at_ms = COALESCE(closed_at_ms, ?), updated_at_ms = ?
        WHERE id = ?`,
      [nowMs, nowMs, positionId],
    );
  }
}
