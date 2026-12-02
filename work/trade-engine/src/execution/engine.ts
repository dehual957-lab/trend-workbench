/**
 * 实盘执行引擎：Write-Ahead 意图状态机 + 服务器端保护单 + 超时先查单（契约 §四 4.2）。
 *
 * 四条不变量（混沌测试逐条验）：
 *   I1. 下单前 PENDING_SUBMIT 意图必须已落库；client_order_id 唯一约束是最后一道闸门，
 *       因此「同一根 K 线的同一方向」最多产生一笔入场单（重复下单 = 0）。
 *   I2. 超时 / 5xx / 连接中断后**禁止**直接重试：先按 clientOrderId 查单，
 *       查不到才算失败。子单（止损/止盈/紧急平仓）同理。
 *   I3. 保护单数量严格等于**实际成交** filledQty（部分成交就按部分挂），
 *       因此永远不会出现「反向开仓」或超量 reduceOnly。
 *   I4. 止损连续 N 次挂不上 → 立刻市价 reduceOnly 紧急平仓 + 最高级告警，
 *       绝不留下裸奔仓位。
 */
import type { Db } from '../db/client.ts';
import {
  findIntentByClientOrderId,
  getIntent,
  insertBrokerOrder,
  insertIntent,
  openOrdersForIntent,
  ordersForIntent,
  updateBrokerOrderByClientId,
  updateHealth,
  updateIntent,
  upsertBrokerOrder,
  type IntentRow,
} from '../db/ledger.ts';
import {
  BrokerError,
  isUnknownOutcomeError,
  type BrokerAdapter,
  type ExchangeSymbolFilters,
  type OrderSnapshot,
  type UserTrade,
} from '../brokers/types.ts';
import { floorToIncrement, halfSlicePassesMinNotional, roundStopForSide, roundTargetForSide } from '../risk/position-sizer.ts';
import type { TpMode } from '../ai/schema.ts';

export type ExecutionTpMode = TpMode | 'TRAILING_ONLY';

import {
  CLIENT_ORDER_ID_MAX,
  childClientOrderId,
  stopLossRepairClientOrderId,
  type ChildRole,
} from './order-ids.ts';

export { CLIENT_ORDER_ID_MAX, childClientOrderId } from './order-ids.ts';
export type { ChildRole } from './order-ids.ts';
/** 合约单边 Taker 费率假设（契约 §四 4.1：双边 Taker 10 bps） */
export const TAKER_FEE_BPS = 5;

export interface EngineDeps {
  db: Db;
  broker: BrokerAdapter;
  mode: 'PAPER' | 'LIVE';
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  logger?: (line: string) => void;
  alert?: (level: 'INFO' | 'WARN' | 'CRITICAL', title: string, detail: string) => void | Promise<void>;
  stopLossRetries?: number;
  retryDelayMs?: number;
  workingType?: 'MARK_PRICE' | 'CONTRACT_PRICE';
  nakedPositionMaxMs?: number;
  onClosed?: (event: ClosedEvent) => void | Promise<void>;
  /** 提交入场单前的最后一道闸门（人工暂停 / Kill 请求）。 */
  guardBeforeSubmit?: () => { ok: boolean; reason?: string };
}

export interface ClosedEvent {
  intentId: number;
  decisionId: number;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  entryPrice: number;
  exitPrice: number;
  qty: number;
  /** 毛利（未扣手续费与资金费）；有交易所成交回报时直接取平仓腿 realizedPnl 之和 */
  grossPnlUsd: number;
  /** 净盈亏 = 毛利 − 手续费 − 资金费 */
  pnlUsd: number;
  feeUsd: number;
  fundingUsd: number;
  /** EXCHANGE = 逐笔成交回填；ESTIMATED = TAKER_FEE_BPS 估算；EXPLICIT = 调用方直接给定 */
  feeSource: 'EXCHANGE' | 'ESTIMATED' | 'EXPLICIT';
  /** EXCHANGE = /fapi/v1/income 回填；UNKNOWN = 查询不可用，按 0 计 */
  fundingSource: 'EXCHANGE' | 'UNKNOWN';
  netPnlBps: number;
  reason: ExitReason;
  nowMs: number;
}

export type ExitReason = 'STOP_LOSS' | 'TP1' | 'TP2' | 'DONCHIAN_HALF' | 'TIME_STOP_16H' | 'EMERGENCY_CLOSE' | 'MANUAL';

export interface PartialTrimInput {
  intentId: number;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  positionQty: number;
  fraction: number;
  markPrice: number;
  filters: ExchangeSymbolFilters;
  reason?: string;
  traceId?: string;
  nowMs?: number;
}

export interface PartialTrimOutcome {
  status: 'TRIMMED' | 'FALLBACK_TIGHTEN_ONLY' | 'ALREADY_TRIMMED' | 'FAILED';
  clientOrderId: string | null;
  exchangeOrderId: string | null;
  trimmedQty: number;
  remainingQty: number;
  avgFillPrice: number | null;
  detail: string;
}

export interface ExecuteRequest {
  decisionId: number;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  markPrice: number;
  qty: number;
  stopPrice: number;
  tp1: number;
  tp2: number | null;
  tpMode: ExecutionTpMode;
  filters: ExchangeSymbolFilters;
  riskUsd: number;
  /** 该 K 线的开盘秒（clientOrderId 的确定性组成部分） */
  barSec: number;
  /** 多策略归因元数据（可选，向后兼容） */
  strategyId?: string | null;
  coinArchetype?: string | null;
  maxHoldExitAtMs?: number | null;
  /** 逻辑双池与深尾 MTM 降档留痕元数据（可选，向后兼容） */
  poolId?: string;
  entryDegradeTier?: string | null;
  entryMtmDdPct?: number | null;
  /** 本单期望逐仓杠杆（1 或 2）；为 2 时下单前强制 ensureLeverage 且成交后校验强平安全距离 */
  leverage?: 1 | 2;
  maxSlotNotionalPct?: number | null;
  /** 2× 逐仓强平距离安全倍数（默认 2.0：|liq - entry| >= 2 * |stop - entry|） */
  liquidationSafetyMultiple?: number;
}

export type ExecuteStatus =
  | 'PROTECTED'
  | 'DUPLICATE_SUPPRESSED'
  | 'ENTRY_NOT_FILLED'
  | 'EMERGENCY_CLOSED'
  | 'PAUSED_BEFORE_SUBMIT'
  | 'FAILED';

export type LimitEntryStatus =
  | 'ENTRY_PENDING'
  | 'ENTRY_FILLED_PROTECTED'
  | 'ENTRY_FILLED_FAILED'
  | 'ENTRY_NOT_PLACED'
  | 'DUPLICATE_SUPPRESSED'
  | 'PAUSED_BEFORE_SUBMIT';

export interface LimitEntryOutcome {
  status: LimitEntryStatus;
  intentId: number | null;
  clientOrderId: string;
  exchangeOrderId: string | null;
  errors: string[];
  detail: string;
}

export interface ExecuteOutcome {
  status: ExecuteStatus;
  intentId: number | null;
  clientOrderId: string;
  filledQty: number;
  avgEntryPrice: number | null;
  stopLossOrderId: string | null;
  stopLossAttempts?: number;
  tpOrders: string[];
  nakedMs: number;
  errors: string[];
  detail: string;
}

export interface SettleIntentInput {
  intentId: number;
  exitPrice: number;
  qty: number;
  reason: ExitReason;
  nowMs: number;
  /** 可选：交易所回报的手续费；缺省先尝试 userTrades 回填，再退回 TAKER_FEE_BPS 估算 */
  feeUsd?: number | null;
  fundingUsd?: number | null;
  /** 可选：成交的那条退出单 clientOrderId（精确回填该腿手续费） */
  exitClientOrderId?: string | null;
}

/** 契约 §4.2-2：tw_{SYM}_{barSec}_{L|S}，长度 ≤ 36 */
export function entryClientOrderId(symbol: string, barSec: number, direction: 'LONG' | 'SHORT'): string {
  const id = `tw_${symbol}_${Math.trunc(barSec)}_${direction === 'LONG' ? 'L' : 'S'}`;
  if (id.length > CLIENT_ORDER_ID_MAX) {
    throw new Error(`clientOrderId 超长(${id.length} > ${CLIENT_ORDER_ID_MAX}): ${id}`);
  }
  return id;
}

const OPPOSITE = (side: 'BUY' | 'SELL'): 'BUY' | 'SELL' => (side === 'BUY' ? 'SELL' : 'BUY');
const ENTRY_SIDE = (direction: 'LONG' | 'SHORT'): 'BUY' | 'SELL' => (direction === 'LONG' ? 'BUY' : 'SELL');

export class ExecutionEngine {
  private readonly db: Db;
  private readonly broker: BrokerAdapter;
  private readonly mode: 'PAPER' | 'LIVE';
  private readonly clock: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (line: string) => void;
  private readonly alert: (level: 'INFO' | 'WARN' | 'CRITICAL', title: string, detail: string) => void | Promise<void>;
  private readonly stopLossRetries: number;
  private readonly retryDelayMs: number;
  private readonly workingType: 'MARK_PRICE' | 'CONTRACT_PRICE';
  private readonly nakedPositionMaxMs: number;
  private readonly onClosed?: (event: ClosedEvent) => void | Promise<void>;
  private readonly guardBeforeSubmit?: () => { ok: boolean; reason?: string };

  constructor(deps: EngineDeps) {
    this.db = deps.db;
    this.broker = deps.broker;
    this.mode = deps.mode;
    this.clock = deps.clock ?? (() => Date.now());
    this.sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.log = deps.logger ?? (() => {});
    this.alert = deps.alert ?? (() => {});
    this.stopLossRetries = deps.stopLossRetries ?? 3;
    this.retryDelayMs = deps.retryDelayMs ?? 400;
    this.workingType = deps.workingType ?? 'MARK_PRICE';
    this.nakedPositionMaxMs = deps.nakedPositionMaxMs ?? 5000;
    this.onClosed = deps.onClosed;
    this.guardBeforeSubmit = deps.guardBeforeSubmit;
  }

  // ── 入口 ─────────────────────────────────────────────────────────────

  async execute(request: ExecuteRequest): Promise<ExecuteOutcome> {
    const errors: string[] = [];
    const cid = entryClientOrderId(request.symbol, request.barSec, request.direction);
    const existing = findIntentByClientOrderId(this.db, cid);
    if (existing) {
      this.log(`[engine] 幂等命中 ${cid}（state=${existing.state}），不下单`);
      return {
        status: 'DUPLICATE_SUPPRESSED',
        intentId: existing.id,
        clientOrderId: cid,
        filledQty: existing.net_filled_qty,
        avgEntryPrice: existing.avg_entry_price,
        stopLossOrderId: null,
        tpOrders: [],
        nakedMs: 0,
        errors,
        detail: `clientOrderId ${cid} 已存在（state=${existing.state}）`,
      };
    }

    const gate = this.guardBeforeSubmit?.();
    if (gate && !gate.ok) {
      return {
        status: 'PAUSED_BEFORE_SUBMIT',
        intentId: null,
        clientOrderId: cid,
        filledQty: 0,
        avgEntryPrice: null,
        stopLossOrderId: null,
        tpOrders: [],
        nakedMs: 0,
        errors,
        detail: `提交前闸门拦截：${gate.reason ?? 'manual pause / kill requested'}`,
      };
    }

    // 2× 逐仓安全硬约束：落库前同步校验交易所杠杆，不等或不成功则绝不落 intent、绝不下单
    if (request.leverage !== undefined && request.leverage > 1) {
      try {
        const levCheck = await this.broker.ensureLeverage(request.symbol, request.leverage);
        if (levCheck.leverage !== request.leverage) {
          const msg = `LEVERAGE_MISMATCH: ${request.symbol} 期望 ${request.leverage}×，实际 ${levCheck.leverage}×`;
          errors.push(msg);
          return {
            status: 'FAILED',
            intentId: null,
            clientOrderId: cid,
            filledQty: 0,
            avgEntryPrice: null,
            stopLossOrderId: null,
            tpOrders: [],
            nakedMs: 0,
            errors,
            detail: msg,
          };
        }
      } catch (error) {
        const msg = `LEVERAGE_MISMATCH: ${(error as Error).message}`;
        errors.push(msg);
        return {
          status: 'FAILED',
          intentId: null,
          clientOrderId: cid,
          filledQty: 0,
          avgEntryPrice: null,
          stopLossOrderId: null,
          tpOrders: [],
          nakedMs: 0,
          errors,
          detail: msg,
        };
      }
    }

    const intentId = this.writeAheadIntent(request, cid);
    if (intentId === null) {
      return {
        status: 'DUPLICATE_SUPPRESSED',
        intentId: null,
        clientOrderId: cid,
        filledQty: 0,
        avgEntryPrice: null,
        stopLossOrderId: null,
        tpOrders: [],
        nakedMs: 0,
        errors,
        detail: `并发写入冲突：${cid}`,
      };
    }

    const side = ENTRY_SIDE(request.direction);
    const entry = await this.submitEntry(intentId, request, cid, side, errors);
    if (!entry || entry.executedQty <= 0) {
      return {
        status: 'ENTRY_NOT_FILLED',
        intentId,
        clientOrderId: cid,
        filledQty: 0,
        avgEntryPrice: null,
        stopLossOrderId: null,
        tpOrders: [],
        nakedMs: 0,
        errors,
        detail: entry ? `入场单未成交（status=${entry.status}）` : '入场单提交失败',
      };
    }

    return this.completeEntryFill(intentId, request, cid, entry, errors);
  }

  /** 入场成交后的公共收尾：落成交、挂保护单、紧急平仓。市价与限价共用。 */
  private async completeEntryFill(
    intentId: number,
    request: ExecuteRequest,
    cid: string,
    entry: OrderSnapshot,
    errors: string[],
  ): Promise<ExecuteOutcome> {
    const filledQty = entry.executedQty;
    let resolvedEntry = entry;
    if (!(resolvedEntry.avgPrice > 0) && resolvedEntry.executedQty > 0) {
      // 市价 RESULT 偶尔 avgPrice=0：再查一次订单拿真实加权均价（账本滑点分析依赖它）
      const fresh = await this.queryOrderSafe(request.symbol, cid, errors);
      if (fresh && fresh.executedQty > 0 && fresh.avgPrice > 0) resolvedEntry = fresh;
    }
    const avgPrice = resolvedEntry.avgPrice > 0 ? resolvedEntry.avgPrice : request.markPrice;
    const filledAtMs = this.clock();
    updateIntent(this.db, intentId, { state: 'ENTRY_FILLED', netFilledQty: filledQty, avgEntryPrice: avgPrice }, filledAtMs);
    updateBrokerOrderByClientId(
      this.db,
      cid,
      { filledQty, avgFillPrice: resolvedEntry.avgPrice > 0 ? resolvedEntry.avgPrice : null },
      filledAtMs,
    );

    // 保护单一律基于实际成交数量
    const protection = await this.protectPosition(intentId, request, cid, filledQty, errors);
    const nakedMs = this.clock() - filledAtMs;

    if (!protection.stopLossOrderId) {
      await this.alert(
        'CRITICAL',
        '止损单连续失败，已紧急平仓',
        `${request.symbol} ${request.direction} filledQty=${filledQty} 止损挂单 ${this.stopLossRetries} 次全部失败`,
      );
      const closed = await this.emergencyClose(intentId, request, cid, filledQty, avgPrice, errors);
      return {
        status: closed ? 'EMERGENCY_CLOSED' : 'FAILED',
        intentId,
        clientOrderId: cid,
        filledQty,
        avgEntryPrice: avgPrice,
        stopLossOrderId: null,
        stopLossAttempts: protection.stopLossAttempts,
        tpOrders: protection.tpOrders,
        nakedMs,
        errors,
        detail: closed ? '止损挂不上，已市价 reduceOnly 紧急平仓' : '止损挂不上且紧急平仓也失败（需人工介入）',
      };
    }

    // 2× 逐仓成交后强平距离安全核验（fail-closed：若强平价缺失/方向错/距离不足 2×止损距离，立即撤保护并紧急平仓）
    if (request.leverage !== undefined && request.leverage > 1) {
      const safetyMult = request.liquidationSafetyMultiple ?? 2.0;
      const stopDist = Math.abs(avgPrice - request.stopPrice);
      let liqOk = false;
      let liqDetail = '';
      try {
        const positions = await this.broker.getPositions(request.symbol);
        const pos = positions.find((p) => p.symbol === request.symbol && Math.abs(p.positionAmt) > 0);
        const liqPx = pos?.liquidationPrice ?? null;
        if (liqPx === null || !Number.isFinite(liqPx) || liqPx <= 0) {
          liqDetail = `LIQUIDATION_TOO_CLOSE: ${request.symbol} 2× 持仓未返回有效 liquidationPrice`;
        } else {
          const validSide = request.direction === 'LONG' ? liqPx < avgPrice : liqPx > avgPrice;
          const liqDist = Math.abs(liqPx - avgPrice);
          if (!validSide || liqDist < safetyMult * stopDist) {
            liqDetail = `LIQUIDATION_TOO_CLOSE: ${request.symbol} liq=${liqPx} entry=${avgPrice} liqDist=${liqDist.toFixed(4)} < ${safetyMult}×stopDist(${stopDist.toFixed(4)})`;
          } else {
            liqOk = true;
          }
        }
      } catch (error) {
        liqDetail = `LIQUIDATION_TOO_CLOSE: 查询强平价失败 ${(error as Error).message}`;
      }

      if (!liqOk) {
        errors.push(liqDetail);
        await this.alert('CRITICAL', `2× 强平安全距离不足，已触发紧急平仓 ${request.symbol}`, liqDetail);
        try {
          await this.broker.cancelAllOpenOrders(request.symbol);
        } catch {
          /* 撤单失败不阻塞紧急平仓 */
        }
        const closed = await this.emergencyClose(intentId, request, cid, filledQty, avgPrice, errors);
        return {
          status: closed ? 'EMERGENCY_CLOSED' : 'FAILED',
          intentId,
          clientOrderId: cid,
          filledQty,
          avgEntryPrice: avgPrice,
          stopLossOrderId: null,
          stopLossAttempts: protection.stopLossAttempts,
          tpOrders: protection.tpOrders,
          nakedMs,
          errors,
          detail: liqDetail,
        };
      }
    }

    updateIntent(this.db, intentId, { state: 'EXIT_PROTECTED' }, this.clock());
    if (nakedMs > this.nakedPositionMaxMs) {
      await this.alert(
        'WARN',
        '保护单挂出耗时超阈值',
        `${request.symbol} nakedMs=${nakedMs} > ${this.nakedPositionMaxMs}`,
      );
    }
    this.log(
      `[engine] EXIT_PROTECTED ${request.symbol} ${request.direction} qty=${filledQty} entry=${avgPrice} sl=${protection.stopLossOrderId} tp=[${protection.tpOrders.join(',')}] nakedMs=${nakedMs}`,
    );
    return {
      status: 'PROTECTED',
      intentId,
      clientOrderId: cid,
      filledQty,
      avgEntryPrice: avgPrice,
      stopLossOrderId: protection.stopLossOrderId,
      stopLossAttempts: protection.stopLossAttempts,
      tpOrders: protection.tpOrders,
      nakedMs,
      errors,
      detail: `入场 ${filledQty}@${avgPrice}，保护单已全部挂上`,
    };
  }

  /**
   * 在入场区挂 LIMIT 单（不立即挂保护单）：成交由对账器采纳后补保护。
   * 返回 ENTRY_PENDING 表示已挂单等待；若立即成交则直接走完保护流程。
   */
  async submitLimitEntry(request: ExecuteRequest, limitPrice: number): Promise<LimitEntryOutcome> {
    const errors: string[] = [];
    const cid = entryClientOrderId(request.symbol, request.barSec, request.direction);
    const existing = findIntentByClientOrderId(this.db, cid);
    if (existing) {
      return {
        status: 'DUPLICATE_SUPPRESSED',
        intentId: existing.id,
        clientOrderId: cid,
        exchangeOrderId: null,
        errors,
        detail: `clientOrderId ${cid} 已存在（state=${existing.state}）`,
      };
    }
    const gate = this.guardBeforeSubmit?.();
    if (gate && !gate.ok) {
      return {
        status: 'PAUSED_BEFORE_SUBMIT',
        intentId: null,
        clientOrderId: cid,
        exchangeOrderId: null,
        errors,
        detail: `提交前闸门拦截：${gate.reason ?? 'manual pause / kill requested'}`,
      };
    }
    const intentId = this.writeAheadIntent({ ...request, markPrice: limitPrice }, cid);
    if (intentId === null) {
      return {
        status: 'DUPLICATE_SUPPRESSED',
        intentId: null,
        clientOrderId: cid,
        exchangeOrderId: null,
        errors,
        detail: `并发写入冲突：${cid}`,
      };
    }
    const side = ENTRY_SIDE(request.direction);
    let order: OrderSnapshot | null = null;
    try {
      order = await this.broker.createOrder({
        symbol: request.symbol,
        side,
        type: 'LIMIT',
        quantity: request.qty,
        clientOrderId: cid,
        price: limitPrice,
      });
    } catch (error) {
      const message = describeError(error);
      errors.push(message);
      if (isUnknownOutcomeError(error)) {
        const found = await this.queryOrderSafe(request.symbol, cid, errors);
        order = found ?? null;
      }
      if (!order) {
        this.markEntryFailed(intentId, cid, message);
        return { status: 'ENTRY_NOT_PLACED', intentId, clientOrderId: cid, exchangeOrderId: null, errors, detail: message };
      }
    }
    updateBrokerOrderByClientId(
      this.db,
      cid,
      { exchangeOrderId: order.exchangeOrderId, status: order.status },
      this.clock(),
    );
    this.log(
      `[engine] LIMIT 挂单 ${request.symbol} ${request.direction} qty=${request.qty} price=${limitPrice} cid=${cid} status=${order.status}`,
    );
    if (order.executedQty > 0) {
      const filled = await this.completeEntryFill(intentId, request, cid, order, errors);
      return {
        status: filled.status === 'PROTECTED' ? 'ENTRY_FILLED_PROTECTED' : 'ENTRY_FILLED_FAILED',
        intentId,
        clientOrderId: cid,
        exchangeOrderId: order.exchangeOrderId,
        errors,
        detail: filled.detail,
      };
    }
    return {
      status: 'ENTRY_PENDING',
      intentId,
      clientOrderId: cid,
      exchangeOrderId: order.exchangeOrderId,
      errors,
      detail: `限价 ${limitPrice} 已挂，等待成交`,
    };
  }

  /** 撤销未成交的入场限价单（TTL/失效/暂停）。返回 true 表示确认已撤销；false 表示撤单失败或实际已成交。 */
  async cancelEntry(intentId: number, symbol: string, clientOrderId: string, reason: string): Promise<boolean> {
    try {
      await this.broker.cancelOrder(symbol, clientOrderId);
    } catch (error) {
      const message = describeError(error);
      const isUnknownOrder =
        (error instanceof BrokerError && error.code === -2011) ||
        /Unknown order|-2011|Order does not exist/i.test(message);
      if (!isUnknownOrder) {
        this.log(`[engine] 撤单失败 ${clientOrderId}: ${message}`);
        return false;
      }
      let queried: OrderSnapshot | null = null;
      try {
        queried = await this.broker.queryOrder(symbol, clientOrderId);
      } catch (queryError) {
        this.log(`[engine] 撤单遇 -2011 后查单失败 ${clientOrderId}: ${describeError(queryError)}`);
        return false;
      }
      if (queried) {
        const hasFill =
          queried.executedQty > 0 ||
          queried.status === 'FILLED' ||
          queried.status === 'PARTIALLY_FILLED';
        if (hasFill) {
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
          this.log(
            `[engine] 撤单 ${clientOrderId} 遇 -2011 且查单显示已成交（status=${queried.status} qty=${queried.executedQty}），保留等待对账采纳`,
          );
          return false;
        }
        if (queried.status !== 'CANCELED' && queried.status !== 'EXPIRED') {
          this.log(`[engine] 撤单 ${clientOrderId} 遇 -2011 但查单状态为 ${queried.status}，暂不标 CANCELED`);
          return false;
        }
      }
    }
    updateIntent(this.db, intentId, { state: 'CANCELED' }, this.clock());
    updateBrokerOrderByClientId(this.db, clientOrderId, { status: 'CANCELED' }, this.clock());
    this.log(`[engine] 入场限价单已撤销 ${clientOrderId}（${reason}）`);
    return true;
  }

  // ── I1：Write-Ahead ──────────────────────────────────────────────────

  private writeAheadIntent(request: ExecuteRequest, cid: string): number | null {
    let intentId: number | null = null;
    this.db.transaction(() => {
      const again = findIntentByClientOrderId(this.db, cid);
      if (again) {
        intentId = again.id;
        return;
      }
      const nowMs = this.clock();
      const inserted = insertIntent(this.db, {
        decisionId: request.decisionId,
        mode: this.mode,
        clientOrderId: cid,
        symbol: request.symbol,
        side: ENTRY_SIDE(request.direction),
        plannedEntry: request.markPrice,
        plannedQty: request.qty,
        plannedStop: request.stopPrice,
        plannedTp1: request.tp1,
        plannedTp2: request.tp2,
        riskUsd: request.riskUsd,
        strategyId: request.strategyId ?? null,
        coinArchetype: request.coinArchetype ?? null,
        maxHoldExitAtMs: request.maxHoldExitAtMs ?? null,
        poolId: request.poolId ?? 'LEGACY',
        entryDegradeTier: request.entryDegradeTier ?? null,
        entryMtmDdPct: request.entryMtmDdPct ?? null,
        leverage: request.leverage ?? 1,
        maxSlotNotionalPct: request.maxSlotNotionalPct ?? null,
        state: 'PENDING_SUBMIT',
        nowMs,
      });
      if (inserted === null) {
        const raced = findIntentByClientOrderId(this.db, cid);
        intentId = raced?.id ?? null;
        return;
      }
      insertBrokerOrder(this.db, {
        intentId: inserted,
        role: 'ENTRY',
        clientOrderId: cid,
        orderType: 'MARKET',
        side: ENTRY_SIDE(request.direction),
        reduceOnly: false,
        qty: request.qty,
        status: 'PENDING_SUBMIT',
        nowMs,
      });
      intentId = inserted;
    });
    return intentId;
  }

  // ── 入场 ─────────────────────────────────────────────────────────────

  private async submitEntry(
    intentId: number,
    request: ExecuteRequest,
    cid: string,
    side: 'BUY' | 'SELL',
    errors: string[],
  ): Promise<OrderSnapshot | null> {
    let order: OrderSnapshot | null = null;
    try {
      order = await this.broker.createOrder({
        symbol: request.symbol,
        side,
        type: 'MARKET',
        quantity: request.qty,
        clientOrderId: cid,
      });
    } catch (error) {
      const message = describeError(error);
      errors.push(message);
      if (isUnknownOutcomeError(error)) {
        // I2：超时/5xx 必先查单；查单本身失败绝不等价于「交易所未收到」
        const checked = await this.queryOrderChecked(request.symbol, cid, errors);
        if (!checked.ok) {
          this.log(`[engine] 入场结果未知且查单异常 ${cid}，保留 PENDING_SUBMIT 并置 DIRTY 交由对账器确认`);
          updateHealth(this.db, { reconcileStatus: 'DIRTY' }, this.clock());
          await this.alert(
            'CRITICAL',
            `入场结果未知且查单失败 ${request.symbol}`,
            `${cid} 保持 PENDING_SUBMIT 且对账已锁 DIRTY，禁止判死以免遗留裸仓: ${errors.join('; ')}`,
          );
          return null;
        }
        if (checked.order) {
          this.log(`[engine] 入场结果未知但查到了订单 ${cid}（status=${checked.order.status} executedQty=${checked.order.executedQty}）`);
          order = checked.order;
        } else {
          this.log(`[engine] 入场结果未知且交易所确认查无此单 ${cid}，判定未收到`);
          this.markEntryFailed(intentId, cid, `UNKNOWN_OUTCOME_NOT_FOUND: ${message}`);
          return null;
        }
      } else {
        this.markEntryFailed(intentId, cid, message);
        return null;
      }
    }

    if (!order) return null;

    // market 单偶发返回 NEW + executedQty=0，短暂轮询后仍为 0 才算未成交
    let resolved = order;
    let attempts = 0;
    while (resolved.executedQty <= 0 && attempts < 3) {
      attempts += 1;
      await this.sleep(250);
      const polled = await this.queryOrderSafe(request.symbol, cid, errors);
      if (polled) resolved = polled;
      if (resolved.executedQty > 0) break;
    }

    updateBrokerOrderByClientId(
      this.db,
      cid,
      {
        exchangeOrderId: resolved.exchangeOrderId,
        status: resolved.status,
        filledQty: resolved.executedQty,
        avgFillPrice: resolved.avgPrice > 0 ? resolved.avgPrice : null,
        rawResponseJson: safeJson(resolved.raw ?? resolved),
      },
      this.clock(),
    );

    if (resolved.executedQty <= 0) {
      this.markEntryFailed(intentId, cid, `入场单未成交 status=${resolved.status}`);
      return resolved;
    }
    return resolved;
  }

  private markEntryFailed(intentId: number, cid: string, reason: string): void {
    const nowMs = this.clock();
    updateIntent(this.db, intentId, { state: 'CANCELED' }, nowMs);
    updateBrokerOrderByClientId(this.db, cid, { status: 'FAILED' }, nowMs);
    this.log(`[engine] 入场失败 ${cid}: ${reason}`);
  }

  // ── I3/I4：保护单 ────────────────────────────────────────────────────

  private async protectPosition(
    intentId: number,
    request: ExecuteRequest,
    cidBase: string,
    filledQty: number,
    errors: string[],
  ): Promise<{ stopLossOrderId: string | null; stopLossAttempts: number; tpOrders: string[] }> {
    const { symbol, direction, filters } = request;
    const exitSide = OPPOSITE(ENTRY_SIDE(direction));
    const stopPrice = roundStopForSide(direction, request.stopPrice, filters.tickSize);

    const slClientId = childClientOrderId(cidBase, 'STOP_LOSS');
    let stopLossOrderId: string | null = null;
    let stopLossAttempts = 0;
    let lastStopError: string | null = null;
    for (let attempt = 1; attempt <= this.stopLossRetries; attempt += 1) {
      stopLossAttempts = attempt;
      try {
        const placed = await this.placeChild({
          intentId,
          role: 'STOP_LOSS',
          clientOrderId: slClientId,
          symbol,
          side: exitSide,
          type: 'STOP_MARKET',
          quantity: filledQty,
          reduceOnly: true,
          stopPrice,
          errors,
        });
        stopLossOrderId = placed?.exchangeOrderId ?? slClientId;
        break;
      } catch (error) {
        lastStopError = describeError(error);
        errors.push(`STOP_LOSS attempt ${attempt}/${this.stopLossRetries}: ${lastStopError}`);
        this.log(`[engine] 止损挂单失败 ${attempt}/${this.stopLossRetries}: ${lastStopError}`);
        if (attempt < this.stopLossRetries) await this.sleep(this.retryDelayMs);
      }
    }

    const tpOrders: string[] = [];
    if (stopLossOrderId) {
      if (request.tpMode !== 'TRAILING_ONLY') {
        const tp1Price = roundTargetForSide(direction, request.tp1, filters.tickSize);
        const split = request.tpMode === 'SPLIT_50_50' && request.tp2 !== null;
        const halfQty = floorToIncrement(filledQty / 2, filters.stepSize);
        const canSplit =
          split && halfQty > 0 && halfQty < filledQty && halfSlicePassesMinNotional(halfQty, tp1Price, filters);

        if (canSplit && request.tp2 !== null) {
          const tp2Price = roundTargetForSide(direction, request.tp2, filters.tickSize);
          const secondQty = floorToIncrement(filledQty - halfQty, filters.stepSize);
          if (secondQty >= filters.minQty && secondQty * tp2Price >= filters.minNotional) {
            const first = await this.tryPlaceTp(intentId, cidBase, 'TP1', symbol, exitSide, halfQty, tp1Price, errors);
            const second = await this.tryPlaceTp(intentId, cidBase, 'TP2', symbol, exitSide, secondQty, tp2Price, errors);
            if (first) tpOrders.push(first);
            if (second) tpOrders.push(second);
          }
        }
        if (tpOrders.length === 0) {
          const single = await this.tryPlaceTp(intentId, cidBase, 'TP1', symbol, exitSide, filledQty, tp1Price, errors);
          if (single) tpOrders.push(single);
        }
      }
    } else {
      errors.push(`STOP_LOSS 全部失败: ${lastStopError ?? 'unknown'}`);
    }

    return { stopLossOrderId, stopLossAttempts, tpOrders };
  }

  private async tryPlaceTp(
    intentId: number,
    cidBase: string,
    role: 'TP1' | 'TP2',
    symbol: string,
    side: 'BUY' | 'SELL',
    quantity: number,
    price: number,
    errors: string[],
  ): Promise<string | null> {
    const clientOrderId = childClientOrderId(cidBase, role);
    try {
      const placed = await this.placeChild({
        intentId,
        role,
        clientOrderId,
        symbol,
        side,
        type: 'TAKE_PROFIT_MARKET',
        quantity,
        reduceOnly: true,
        stopPrice: price,
        errors,
      });
      return placed?.exchangeOrderId ?? clientOrderId;
    } catch (error) {
      // 止盈挂不上不致命：止损已在，仓位仍在保护之下
      const message = describeError(error);
      errors.push(`${role} 挂单失败: ${message}`);
      this.log(`[engine] ${role} 挂单失败（不致命，止损已在）: ${message}`);
      await this.alert('WARN', `${role} 挂单失败`, `${symbol} ${role} qty=${quantity} price=${price}: ${message}`);
      return null;
    }
  }

  /** 子单统一下单入口：未知结果先查单，绝不盲目重发。 */
  private async placeChild(input: {
    intentId: number;
    role: ChildRole;
    clientOrderId: string;
    symbol: string;
    side: 'BUY' | 'SELL';
    type: 'MARKET' | 'STOP_MARKET' | 'TAKE_PROFIT_MARKET';
    quantity: number;
    reduceOnly: boolean;
    stopPrice: number;
    errors: string[];
  }): Promise<OrderSnapshot | null> {
    const nowMs = this.clock();
    try {
      const order = await this.broker.createOrder({
        symbol: input.symbol,
        side: input.side,
        type: input.type,
        quantity: input.quantity,
        clientOrderId: input.clientOrderId,
        reduceOnly: input.reduceOnly,
        stopPrice: input.stopPrice,
        workingType: this.workingType,
        priceProtect: true,
      });
      upsertBrokerOrder(this.db, {
        intentId: input.intentId,
        role: input.role,
        clientOrderId: input.clientOrderId,
        exchangeOrderId: order.exchangeOrderId,
        orderType: input.type,
        side: input.side,
        reduceOnly: input.reduceOnly,
        workingType: this.workingType,
        stopPrice: input.stopPrice,
        qty: input.quantity,
        status: order.status,
        rawResponseJson: safeJson(order.raw ?? order),
        nowMs,
      });
      this.recordChildFill(input.clientOrderId, order, nowMs);
      return order;
    } catch (error) {
      const isDuplicateCid = error instanceof BrokerError && error.code === -4116;
      if (isUnknownOutcomeError(error) || isDuplicateCid) {
        const found = await this.queryOrderSafe(input.symbol, input.clientOrderId, input.errors);
        if (found) {
          upsertBrokerOrder(this.db, {
            intentId: input.intentId,
            role: input.role,
            clientOrderId: input.clientOrderId,
            exchangeOrderId: found.exchangeOrderId,
            orderType: input.type,
            side: input.side,
            reduceOnly: input.reduceOnly,
            workingType: this.workingType,
            stopPrice: input.stopPrice,
            qty: input.quantity,
            status: found.status,
            rawResponseJson: safeJson(found.raw ?? found),
            nowMs,
          });
          this.recordChildFill(input.clientOrderId, found, nowMs);
          return found;
        }
      }
      throw error;
    }
  }

  /** 子单落盘时就带上真实成交量/均价（尚未触发的条件单这两个字段为 0，跳过）。 */
  private recordChildFill(clientOrderId: string, order: OrderSnapshot, nowMs: number): void {
    if (!(order.executedQty > 0)) return;
    updateBrokerOrderByClientId(
      this.db,
      clientOrderId,
      { filledQty: order.executedQty, avgFillPrice: order.avgPrice > 0 ? order.avgPrice : null },
      nowMs,
    );
  }

  // ── I4：紧急平仓 ─────────────────────────────────────────────────────

  /**
   * 通用市价 reduceOnly 平仓：紧急平仓、击穿止损、人工 flatten 都走这一条路径，
   * 保证「任何平仓」都经过同一个 clientOrderId + 同一套未知结果查单逻辑。
   */
  async flattenPosition(input: {
    intentId: number;
    symbol: string;
    direction: 'LONG' | 'SHORT';
    qty: number;
    reason: ExitReason;
    nowMs: number;
    errors?: string[];
  }): Promise<boolean> {
    const intent = getIntent(this.db, input.intentId);
    const errors = input.errors ?? [];
    if (!intent) return false;
    try {
      const order = await this.placeChild({
        intentId: intent.id,
        role: 'EMERGENCY_CLOSE',
        clientOrderId: childClientOrderId(intent.client_order_id, 'EMERGENCY_CLOSE'),
        symbol: input.symbol,
        side: OPPOSITE(ENTRY_SIDE(input.direction)),
        type: 'MARKET',
        quantity: input.qty,
        reduceOnly: true,
        stopPrice: 0,
        errors,
      });
      const executedQty = order?.executedQty ?? 0;
      if (order && executedQty > 0 && executedQty < input.qty * 0.999) {
        const remnant = Number((input.qty - executedQty).toFixed(8));
        const detail = `平仓单仅部分成交 executed=${executedQty} < requested=${input.qty}（残余仓位 ${remnant} 严禁标 CLOSED 或撤旧止损）`;
        errors.push(detail);
        this.log(`[engine] ${input.symbol} ${detail}`);
        updateIntent(this.db, intent.id, { state: 'ERROR_RECONCILE' }, this.clock());
        updateHealth(this.db, { reconcileStatus: 'DIRTY' }, this.clock());
        await this.alert('CRITICAL', `平仓部分成交，残余仓位需立即接管 ${input.symbol}`, detail);
        return false;
      }
      let exitPrice = order && order.avgPrice > 0 ? order.avgPrice : 0;
      if (!(exitPrice > 0)) {
        const mark = await this.broker
          .getPremiumIndex(input.symbol)
          .then((index) => index.markPrice)
          .catch(() => 0);
        if (!(mark > 0)) throw new Error('平仓成交价与标记价均不可用，无法记账');
        exitPrice = mark;
      }
      await this.closeIntent({
        intentId: intent.id,
        exitPrice,
        qty: executedQty > 0 ? executedQty : input.qty,
        reason: input.reason,
        nowMs: input.nowMs,
        exitClientOrderId: childClientOrderId(intent.client_order_id, 'EMERGENCY_CLOSE'),
      });
      return true;
    } catch (error) {
      const message = describeError(error);
      errors.push(`FLATTEN 失败: ${message}`);
      this.log(`[engine] 平仓失败 ${input.symbol}: ${message}`);
      updateIntent(this.db, intent.id, { state: 'ERROR_RECONCILE' }, this.clock());
      await this.alert('CRITICAL', '平仓失败，必须人工介入', `${input.symbol} ${input.direction} qty=${input.qty}: ${message}`);
      return false;
    }
  }

  async emergencyClose(
    intentId: number,
    request: ExecuteRequest,
    cidBase: string,
    filledQty: number,
    entryPrice: number,
    errors: string[],
  ): Promise<boolean> {
    void cidBase;
    void entryPrice;
    return this.flattenPosition({
      intentId,
      symbol: request.symbol,
      direction: request.direction,
      qty: filledQty,
      reason: 'EMERGENCY_CLOSE',
      nowMs: this.clock(),
      errors,
    });
  }

  /**
   * 3R 反向笔背驰 50% 锁利减仓（使用确定性 _T1 子单号，天然幂等）。
   * 若减仓腿或剩余仓位任一侧低于交易所 minQty / minNotional，则不向交易所发必拒单，
   * 直接置 divergence_trim_done=1 并返回 FALLBACK_TIGHTEN_ONLY，由调用方立刻收紧全仓止损。
   */
  async executePartialTrim(input: PartialTrimInput): Promise<PartialTrimOutcome> {
    const nowMs = input.nowMs ?? this.clock();
    const intent = getIntent(this.db, input.intentId);
    if (!intent || intent.state !== 'EXIT_PROTECTED') {
      return {
        status: 'FAILED',
        clientOrderId: null,
        exchangeOrderId: null,
        trimmedQty: 0,
        remainingQty: input.positionQty,
        avgFillPrice: null,
        detail: intent ? `意图状态非 EXIT_PROTECTED(${intent.state})` : '意图不存在',
      };
    }

    const existingOrders = ordersForIntent(this.db, intent.id);
    const filledTp1 = existingOrders.find((row) => row.role === 'TP1' && row.status === 'FILLED');
    if (Number(intent.divergence_trim_done ?? 0) === 1 || filledTp1) {
      return {
        status: 'ALREADY_TRIMMED',
        clientOrderId: filledTp1?.client_order_id ?? null,
        exchangeOrderId: filledTp1?.exchange_order_id ?? null,
        trimmedQty: filledTp1?.filled_qty ?? 0,
        remainingQty: input.positionQty,
        avgFillPrice: filledTp1?.avg_fill_price ?? null,
        detail: '该意图已完成过笔背驰减仓或已降级处理（幂等跳过）',
      };
    }

    const { filters, positionQty, markPrice, fraction } = input;
    const trimQty = floorToIncrement(positionQty * fraction, filters.stepSize);
    const remainingQty = floorToIncrement(positionQty - trimQty, filters.stepSize);
    const minNotionalFloor = filters.minNotional * 1.02;
    const trimNotional = trimQty * markPrice;
    const remainingNotional = remainingQty * markPrice;

    const bothLegsValid =
      trimQty >= filters.minQty &&
      remainingQty >= filters.minQty &&
      trimNotional >= minNotionalFloor &&
      remainingNotional >= minNotionalFloor;

    if (!bothLegsValid) {
      updateIntent(this.db, intent.id, { divergenceTrimDone: true }, nowMs);
      const detail = `半仓或余仓低于交易所门槛(trim=${trimQty}/${trimNotional.toFixed(2)}U, rem=${remainingQty}/${remainingNotional.toFixed(2)}U, minNotional=${filters.minNotional}U)，自动降级为仅紧收止损`;
      this.log(`[engine] ${input.symbol} ${detail}`);
      return {
        status: 'FALLBACK_TIGHTEN_ONLY',
        clientOrderId: null,
        exchangeOrderId: null,
        trimmedQty: 0,
        remainingQty: positionQty,
        avgFillPrice: null,
        detail,
      };
    }

    const clientOrderId = childClientOrderId(intent.client_order_id, 'TP1');
    const errors: string[] = [];
    // 崩溃幂等防二次减仓：发新减仓单前先向交易所查 _T1，若上次成交后落库前崩溃则直接采纳；
    // 若查单本身异常（429/网络超时）则 fail-closed 放弃本轮减仓，严禁盲目重复发市价减半单。
    const priorRemote = await this.queryOrderChecked(input.symbol, clientOrderId, errors);
    if (!priorRemote.ok) {
      const detail = `查单确认 _T1 失败（fail-closed 防二次减仓）：${errors.join('; ') || 'unknown'}`;
      this.log(`[engine] ${input.symbol} ${detail}`);
      return {
        status: 'FAILED',
        clientOrderId,
        exchangeOrderId: null,
        trimmedQty: 0,
        remainingQty: positionQty,
        avgFillPrice: null,
        detail,
      };
    }
    if (priorRemote.order && priorRemote.order.executedQty > 0) {
      const avgFill = priorRemote.order.avgPrice > 0 ? priorRemote.order.avgPrice : markPrice;
      upsertBrokerOrder(this.db, {
        intentId: intent.id,
        role: 'TP1',
        clientOrderId,
        exchangeOrderId: priorRemote.order.exchangeOrderId,
        orderType: 'MARKET',
        side: OPPOSITE(ENTRY_SIDE(input.direction)),
        reduceOnly: true,
        workingType: this.workingType,
        stopPrice: 0,
        qty: priorRemote.order.origQty > 0 ? priorRemote.order.origQty : trimQty,
        status: priorRemote.order.status,
        rawResponseJson: safeJson(priorRemote.order.raw ?? priorRemote.order),
        nowMs,
      });
      updateBrokerOrderByClientId(
        this.db,
        clientOrderId,
        { filledQty: priorRemote.order.executedQty, avgFillPrice: avgFill },
        nowMs,
      );
      updateIntent(this.db, intent.id, { divergenceTrimDone: true }, nowMs);
      return {
        status: 'ALREADY_TRIMMED',
        clientOrderId,
        exchangeOrderId: priorRemote.order.exchangeOrderId,
        trimmedQty: priorRemote.order.executedQty,
        remainingQty: positionQty,
        avgFillPrice: avgFill,
        detail: `交易所已存在成交减仓单 ${clientOrderId}（防崩溃二次减仓，已回填）`,
      };
    }
    try {
      const order = await this.placeChild({
        intentId: intent.id,
        role: 'TP1',
        clientOrderId,
        symbol: input.symbol,
        side: OPPOSITE(ENTRY_SIDE(input.direction)),
        type: 'MARKET',
        quantity: trimQty,
        reduceOnly: true,
        stopPrice: 0,
        errors,
      });
      let resolved = order;
      if (resolved && !(resolved.avgPrice > 0) && resolved.executedQty > 0) {
        const fresh = await this.queryOrderSafe(input.symbol, clientOrderId, errors);
        if (fresh && fresh.executedQty > 0) resolved = fresh;
      }
      const executedQty = resolved?.executedQty ?? 0;
      if (!(executedQty > 0)) {
        return {
          status: 'FAILED',
          clientOrderId,
          exchangeOrderId: resolved?.exchangeOrderId ?? null,
          trimmedQty: 0,
          remainingQty: positionQty,
          avgFillPrice: null,
          detail: `减仓单未成交(${resolved?.status ?? 'null'}) ${errors.join('; ')}`,
        };
      }
      const avgFillPrice = resolved!.avgPrice > 0 ? resolved!.avgPrice : markPrice;
      const actualRemaining = Math.max(0, floorToIncrement(positionQty - executedQty, filters.stepSize));
      updateBrokerOrderByClientId(
        this.db,
        clientOrderId,
        {
          exchangeOrderId: resolved!.exchangeOrderId,
          status: resolved!.status,
          filledQty: executedQty,
          avgFillPrice,
        },
        nowMs,
      );
      updateIntent(this.db, intent.id, { divergenceTrimDone: true }, nowMs);
      this.log(
        `[engine] ${input.symbol} ${input.direction} 3R笔背驰半仓锁利成交 ${clientOrderId} trimmed=${executedQty}@${avgFillPrice} remaining=${actualRemaining}`,
      );
      return {
        status: 'TRIMMED',
        clientOrderId,
        exchangeOrderId: resolved!.exchangeOrderId,
        trimmedQty: executedQty,
        remainingQty: actualRemaining,
        avgFillPrice,
        detail: `已市价减仓 ${executedQty}@${avgFillPrice}，剩余 ${actualRemaining}`,
      };
    } catch (error) {
      const msg = describeError(error);
      this.log(`[engine] ${input.symbol} 3R半仓锁利失败: ${msg}`);
      await this.alert('WARN', `半仓锁利减仓失败 ${input.symbol}`, `${clientOrderId} qty=${trimQty}: ${msg}`);
      return {
        status: 'FAILED',
        clientOrderId,
        exchangeOrderId: null,
        trimmedQty: 0,
        remainingQty: positionQty,
        avgFillPrice: null,
        detail: msg,
      };
    }
  }

  /** 供 reconciler 用：按既有意图补挂保护单（clientOrderId 保持不变，天然幂等）。 */
  async reprotect(input: {
    intentId: number;
    symbol: string;
    direction: 'LONG' | 'SHORT';
    qty: number;
    stopPrice: number;
    tp1: number;
    tp2: number | null;
    tpMode: ExecutionTpMode;
    filters: ExchangeSymbolFilters;
  }): Promise<{ stopLossOrderId: string | null; tpOrders: string[]; errors: string[] }> {
    const errors: string[] = [];
    const intent = getIntent(this.db, input.intentId);
    if (!intent) return { stopLossOrderId: null, tpOrders: [], errors: ['意图不存在'] };
    const protection = await this.protectPosition(
      intent.id,
      {
        decisionId: intent.decision_id,
        symbol: input.symbol,
        direction: input.direction,
        markPrice: intent.avg_entry_price ?? intent.planned_entry,
        qty: input.qty,
        stopPrice: input.stopPrice,
        tp1: input.tp1,
        tp2: input.tp2,
        tpMode: input.tpMode,
        filters: input.filters,
        riskUsd: intent.risk_usd,
        barSec: Math.floor(intent.created_at_ms / 1000),
      },
      intent.client_order_id,
      input.qty,
      errors,
    );
    return { ...protection, errors };
  }

  /**
   * 部分保护修复：先挂一张覆盖实际持仓量的新止损，交易所受理后再撤销旧止损。
   * 不复用原 _SL 的 clientOrderId（旧单仍在交易所时会撞号）；role 仍记 STOP_LOSS。
   */
  async repairStop(input: {
    intentId: number;
    symbol: string;
    direction: 'LONG' | 'SHORT';
    qty: number;
    stopPrice: number;
    filters: ExchangeSymbolFilters;
    revision: number;
  }): Promise<{ ok: boolean; stopLossOrderId: string | null; errors: string[] }> {
    const errors: string[] = [];
    const intent = getIntent(this.db, input.intentId);
    if (!intent) return { ok: false, stopLossOrderId: null, errors: ['意图不存在'] };
    let clientOrderId: string;
    try {
      clientOrderId = stopLossRepairClientOrderId(intent.client_order_id, input.revision);
    } catch (error) {
      errors.push(describeError(error));
      return { ok: false, stopLossOrderId: null, errors };
    }
    const stopPrice = roundStopForSide(input.direction, input.stopPrice, input.filters.tickSize);
    let placed: OrderSnapshot | null = null;
    try {
      placed = await this.placeChild({
        intentId: intent.id,
        role: 'STOP_LOSS',
        clientOrderId,
        symbol: input.symbol,
        side: OPPOSITE(ENTRY_SIDE(input.direction)),
        type: 'STOP_MARKET',
        quantity: input.qty,
        reduceOnly: true,
        stopPrice,
        errors,
      });
    } catch (error) {
      errors.push(`修复止损失败: ${describeError(error)}`);
    }
    if (!placed) return { ok: false, stopLossOrderId: null, errors };

    // 新单已受理，才撤旧单；撤旧失败留待 reconciler 的 DUPLICATE_STOP 清理。
    for (const row of ordersForIntent(this.db, intent.id)) {
      if (row.role !== 'STOP_LOSS' || row.client_order_id === clientOrderId) continue;
      if (row.status === 'CANCELED' || row.status === 'FILLED') continue;
      try {
        await this.broker.cancelOrder(intent.symbol, row.client_order_id);
        updateBrokerOrderByClientId(this.db, row.client_order_id, { status: 'CANCELED' }, this.clock());
      } catch (error) {
        errors.push(`撤旧止损失败 ${row.client_order_id}: ${describeError(error)}`);
      }
    }
    return { ok: true, stopLossOrderId: placed.exchangeOrderId ?? clientOrderId, errors };
  }

  // ── 平仓结算 ─────────────────────────────────────────────────────────

  async closeIntent(input: SettleIntentInput): Promise<ClosedEvent | null> {
    const intent = getIntent(this.db, input.intentId);
    if (!intent) return null;
    if (intent.state === 'CLOSED') return null;
    const direction: 'LONG' | 'SHORT' = intent.side === 'BUY' ? 'LONG' : 'SHORT';
    const storedEntryPrice = intent.avg_entry_price ?? intent.planned_entry;
    const qty = input.qty > 0 ? input.qty : intent.net_filled_qty;
    if (!(qty > 0) || !(storedEntryPrice > 0) || !(input.exitPrice > 0)) return null;
    // 账本里的成交量只能由交易所成交回填决定，不能被单腿回报缩小（SPLIT_50_50 场景）
    const bookQty = Math.max(qty, intent.net_filled_qty);

    // 真实回填（契约偏差 5 的修正）：先问交易所，再退回估算
    const accounting = await this.resolveExchangeAccounting(intent, input);
    // 交易所逐笔成交的加权均价优先于计划价（滑点分析使用）
    const entryPrice = accounting?.entryVwap ?? storedEntryPrice;
    const sign = direction === 'LONG' ? 1 : -1;
    // 无 userTrades 回填时，把之前已成交的半仓锁利腿（TP1）一并计入毛利与估算手续费
    const priorTrimLegs = ordersForIntent(this.db, intent.id).filter(
      (row) =>
        row.role === 'TP1' &&
        row.client_order_id !== input.exitClientOrderId &&
        row.filled_qty > 0 &&
        (row.avg_fill_price ?? 0) > 0,
    );
    const priorTrimQty = priorTrimLegs.reduce((sum, row) => sum + row.filled_qty, 0);
    const includePriorTrim = priorTrimQty > 0 && qty + priorTrimQty <= bookQty + 1e-6;
    const priorTrimGross = includePriorTrim
      ? priorTrimLegs.reduce((sum, row) => sum + ((row.avg_fill_price ?? entryPrice) - entryPrice) * row.filled_qty * sign, 0)
      : 0;
    const priorTrimNotional = includePriorTrim
      ? priorTrimLegs.reduce((sum, row) => sum + (entryPrice + (row.avg_fill_price ?? entryPrice)) * row.filled_qty, 0)
      : 0;
    const priceGross = (input.exitPrice - entryPrice) * qty * sign + priorTrimGross;
    const gross = accounting?.grossPnlUsd ?? priceGross;
    const notional = (entryPrice + input.exitPrice) * qty + priorTrimNotional;
    const estimatedFee = (notional * TAKER_FEE_BPS) / 10_000;
    const exchangeFee = accounting?.feeUsd ?? null;
    const feeUsd = input.feeUsd ?? exchangeFee ?? estimatedFee;
    const feeSource: 'EXCHANGE' | 'ESTIMATED' | 'EXPLICIT' =
      input.feeUsd !== undefined && input.feeUsd !== null ? (exchangeFee !== null ? 'EXCHANGE' : 'EXPLICIT') : exchangeFee !== null ? 'EXCHANGE' : 'ESTIMATED';
    const exchangeFunding = accounting?.fundingUsd ?? null;
    const fundingUsd = input.fundingUsd ?? exchangeFunding ?? 0;
    const fundingSource: 'EXCHANGE' | 'UNKNOWN' | 'EXPLICIT' =
      input.fundingUsd !== undefined && input.fundingUsd !== null ? (exchangeFunding !== null ? 'EXCHANGE' : 'EXPLICIT') : exchangeFunding !== null ? 'EXCHANGE' : 'UNKNOWN';
    const net = gross - feeUsd - fundingUsd;
    const notionalBase = entryPrice * bookQty;
    const netPnlBps = notionalBase > 0 ? (net / notionalBase) * 10_000 : 0;

    updateIntent(
      this.db,
      intent.id,
      {
        state: 'CLOSED',
        netFilledQty: bookQty,
        avgEntryPrice: entryPrice,
        realizedPnlUsd: net,
        realizedFeeUsd: feeUsd,
        realizedFundingUsd: fundingUsd,
        exitReason: input.reason,
      },
      input.nowMs,
    );

    await this.cancelSiblings(intent);

    const event: ClosedEvent = {
      intentId: intent.id,
      decisionId: intent.decision_id,
      symbol: intent.symbol,
      direction,
      entryPrice,
      exitPrice: input.exitPrice,
      qty,
      grossPnlUsd: gross,
      pnlUsd: net,
      feeUsd,
      fundingUsd,
      feeSource,
      fundingSource: fundingSource === 'EXPLICIT' ? 'EXCHANGE' : fundingSource,
      netPnlBps,
      reason: input.reason,
      nowMs: input.nowMs,
    };
    this.log(
      `[engine] CLOSED ${intent.symbol} ${direction} qty=${qty} entry=${entryPrice} exit=${input.exitPrice} gross=${gross.toFixed(4)} fee=${feeUsd.toFixed(6)}(${feeSource}) funding=${fundingUsd.toFixed(6)}(${event.fundingSource}) net=${net.toFixed(4)} (${netPnlBps.toFixed(1)}bps) reason=${input.reason}`,
    );
    if (this.onClosed) await this.onClosed(event);
    return event;
  }

  /**
   * 从交易所回填真实结算数据：
   *   - /fapi/v1/userTrades：入场腿 + 出场腿逐笔手续费、平仓腿 realizedPnl 之和
   *   - /fapi/v1/income(FUNDING_FEE)：持仓期间的资金费（income 为负=付出，取反记成本）
   * 任何一步不可用都只降级不抛错：结算账必须落库，不能因为查询失败而卡住。
   */
  private async resolveExchangeAccounting(
    intent: IntentRow,
    input: SettleIntentInput,
  ): Promise<{
    feeUsd: number | null;
    fundingUsd: number | null;
    grossPnlUsd: number | null;
    entryVwap: number | null;
  } | null> {
    let feeUsd: number | null = null;
    let grossPnlUsd: number | null = null;
    let entryVwap: number | null = null;

    if (this.broker.getUserTrades) {
      try {
        const trades = await this.broker.getUserTrades(intent.symbol, {
          startTimeMs: Math.max(0, intent.created_at_ms - 60_000),
          endTimeMs: input.nowMs + 60_000,
          limit: 1000,
        });
        // futures userTrades 不返回 clientOrderId，只能用本地订单映射里的 exchange_order_id 关联
        const localOrders = ordersForIntent(this.db, intent.id);
        const orderIdSet = new Set(
          localOrders
            .map((row) => row.exchange_order_id)
            .filter((orderId): orderId is string => typeof orderId === 'string' && orderId.length > 0),
        );
        // 只统计属于本意图的订单，禁止把 60s 窗口内其它订单的盈亏/手续费混算进来
        const scoped = orderIdSet.size > 0 ? trades.filter((trade) => orderIdSet.has(trade.orderId)) : trades;
        const entryOrderId = localOrders.find((row) => row.role === 'ENTRY')?.exchange_order_id ?? null;
        const exitTrades = entryOrderId ? scoped.filter((trade) => trade.orderId !== entryOrderId) : scoped.slice(1);
        const completeRoundTrip = entryOrderId ? exitTrades.length > 0 : scoped.length >= 2;

        // 按 orderId 汇总真实成交量与加权成交均价（滑点分析与训练标签的唯一可信来源）
        const perOrder = new Map<string, { qty: number; notional: number }>();
        for (const trade of scoped) {
          if (!(trade.qty > 0)) continue;
          const current = perOrder.get(trade.orderId) ?? { qty: 0, notional: 0 };
          current.qty += trade.qty;
          current.notional += trade.price * trade.qty;
          perOrder.set(trade.orderId, current);
        }
        const vwapOf = (orderId: string): number | null => {
          const stat = perOrder.get(orderId);
          return stat && stat.qty > 0 ? round6(stat.notional / stat.qty) : null;
        };

        if (entryOrderId) entryVwap = vwapOf(entryOrderId);

        // 每张单的真实成交量 / 均价 / 手续费写回 broker_orders
        for (const row of localOrders) {
          if (!row.exchange_order_id) continue;
          const stat = perOrder.get(row.exchange_order_id);
          if (!stat || !(stat.qty > 0)) continue;
          const rowTrades = scoped.filter((trade) => trade.orderId === row.exchange_order_id);
          const rowFee = await this.sumFeesInUsd(rowTrades);
          updateBrokerOrderByClientId(
            this.db,
            row.client_order_id,
            {
              filledQty: round6(stat.qty),
              avgFillPrice: round6(stat.notional / stat.qty),
              ...(rowFee !== null ? { feeUsd: rowFee } : {}),
            },
            input.nowMs,
          );
        }

        if (completeRoundTrip) {
          const feeUsdTotal = await this.sumFeesInUsd(scoped);
          if (feeUsdTotal === null) {
            this.log(`[engine] 手续费资产无法折算为 USDT，按 ${TAKER_FEE_BPS}bps 估算口径记账`);
          } else {
            feeUsd = feeUsdTotal;
          }
          grossPnlUsd = round6(scoped.reduce((sum, trade) => sum + trade.realizedPnl, 0));
        }
        this.log(
          `[engine] 成交回填 ${intent.symbol} trades=${scoped.length}/${trades.length} exitTrades=${exitTrades.length} fee=${feeUsd === null ? 'n/a' : feeUsd} gross=${grossPnlUsd === null ? 'n/a' : grossPnlUsd} entryVwap=${entryVwap === null ? 'n/a' : entryVwap}`,
        );
      } catch (error) {
        this.log(`[engine] userTrades 回填失败（${describeError(error)}），手续费按 ${TAKER_FEE_BPS}bps 估算`);
      }
    }

    let fundingUsd: number | null = null;
    if (this.broker.getIncome) {
      try {
        const rows = await this.broker.getIncome({
          symbol: intent.symbol,
          incomeType: 'FUNDING_FEE',
          startTimeMs: intent.created_at_ms,
          endTimeMs: input.nowMs,
          limit: 1000,
        });
        fundingUsd = round6(-rows.reduce((sum, row) => sum + row.income, 0));
        this.log(`[engine] 资金费回填 ${intent.symbol} records=${rows.length} funding=${fundingUsd}`);
      } catch (error) {
        this.log(`[engine] income(FUNDING_FEE) 回填失败（${describeError(error)}），资金费按 0 计`);
      }
    }

    if (feeUsd === null && fundingUsd === null && grossPnlUsd === null && entryVwap === null) return null;
    return { feeUsd, fundingUsd, grossPnlUsd, entryVwap };
  }

  /** 把一组成交的手续费折算成 USDT；任一资产报价不可得时返回 null（调用方退回估算）。 */
  private async sumFeesInUsd(trades: UserTrade[]): Promise<number | null> {
    const byAsset = new Map<string, number>();
    for (const trade of trades) {
      if (!(trade.commission > 0)) continue;
      const asset = trade.commissionAsset || 'USDT';
      byAsset.set(asset, (byAsset.get(asset) ?? 0) + trade.commission);
    }
    let total = 0;
    for (const [asset, amount] of byAsset) {
      const price = await this.assetPriceUsd(asset);
      if (price === null) return null;
      total += amount * price;
    }
    return round6(total);
  }

  /** BNB 抵扣等非 USDT 手续费按 XUSDT 标记价折算。 */
  private async assetPriceUsd(asset: string): Promise<number | null> {
    if (asset === 'USDT' || asset === 'USDC' || asset === 'BUSD' || asset === 'FDUSD') return 1;
    try {
      const index = await this.broker.getPremiumIndex(`${asset}USDT`);
      return index.markPrice > 0 ? index.markPrice : null;
    } catch {
      return null;
    }
  }

  /** 契约 §4.2-5：任一退出单完全平仓后，立刻撤销残余兄弟挂单。 */
  private async cancelSiblings(intent: IntentRow): Promise<void> {
    const locals = openOrdersForIntent(this.db, intent.id);
    for (const row of locals) {
      if (row.role === 'ENTRY') continue;
      try {
        // 先撤单、拿到交易所确认，再标记本地状态；时间戳取确认时刻而不是平仓时刻
        await this.broker.cancelOrder(intent.symbol, row.client_order_id);
        updateBrokerOrderByClientId(this.db, row.client_order_id, { status: 'CANCELED' }, this.clock());
      } catch (error) {
        const message = describeError(error);
        this.log(`[engine] 撤销兄弟单失败 ${row.client_order_id}: ${message}（交由 reconciler 清理）`);
      }
    }
  }

  async queryOrderChecked(
    symbol: string,
    clientOrderId: string,
    errors: string[],
  ): Promise<{ ok: true; order: OrderSnapshot | null } | { ok: false }> {
    try {
      const order = await this.broker.queryOrder(symbol, clientOrderId);
      return { ok: true, order };
    } catch (error) {
      errors.push(`queryOrder ${clientOrderId}: ${describeError(error)}`);
      return { ok: false };
    }
  }

  async queryOrderSafe(symbol: string, clientOrderId: string, errors: string[]): Promise<OrderSnapshot | null> {
    const res = await this.queryOrderChecked(symbol, clientOrderId, errors);
    return res.ok ? res.order : null;
  }

  /** 供 reconciler / 测试直接读取意图快照 */
  intentSnapshot(intentId: number): IntentRow | undefined {
    return getIntent(this.db, intentId);
  }

  /** 供 reconciler 判定「本地认为还挂着」的保护单 */
  localOrders(intentId: number) {
    return ordersForIntent(this.db, intentId);
  }
}

export function describeError(error: unknown): string {
  if (error instanceof BrokerError) {
    return `BrokerError(${error.kind}${error.httpStatus ? `/${error.httpStatus}` : ''}${error.code ? `/${error.code}` : ''}${error.isUnknownOutcome ? '/unknown-outcome' : ''}): ${error.message}`;
  }
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

function safeJson(value: unknown): string | null {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

function round6(value: number): number {
  return Number(value.toFixed(6));
}
