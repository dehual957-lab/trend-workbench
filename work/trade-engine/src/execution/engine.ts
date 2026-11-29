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
} from '../brokers/types.ts';
import { floorToIncrement, halfSlicePassesMinNotional, roundStopForSide, roundTargetForSide } from '../risk/position-sizer.ts';
import type { TpMode } from '../ai/schema.ts';

export const CLIENT_ORDER_ID_MAX = 36;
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
}

export interface ClosedEvent {
  intentId: number;
  decisionId: number;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  entryPrice: number;
  exitPrice: number;
  qty: number;
  pnlUsd: number;
  feeUsd: number;
  netPnlBps: number;
  reason: ExitReason;
  nowMs: number;
}

export type ExitReason = 'STOP_LOSS' | 'TP1' | 'TP2' | 'EMERGENCY_CLOSE' | 'MANUAL';

export interface ExecuteRequest {
  decisionId: number;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  markPrice: number;
  qty: number;
  stopPrice: number;
  tp1: number;
  tp2: number | null;
  tpMode: TpMode;
  filters: ExchangeSymbolFilters;
  riskUsd: number;
  /** 该 1h K 线的开盘秒（clientOrderId 的确定性组成部分） */
  barSec: number;
}

export type ExecuteStatus =
  | 'PROTECTED'
  | 'DUPLICATE_SUPPRESSED'
  | 'ENTRY_NOT_FILLED'
  | 'EMERGENCY_CLOSED'
  | 'FAILED';

export interface ExecuteOutcome {
  status: ExecuteStatus;
  intentId: number | null;
  clientOrderId: string;
  filledQty: number;
  avgEntryPrice: number | null;
  stopLossOrderId: string | null;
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
  /** 可选：交易所回报的手续费；缺省用 TAKER_FEE_BPS 估算 */
  feeUsd?: number | null;
  fundingUsd?: number | null;
}

/** 契约 §4.2-2：tw_{SYM}_{barSec}_{L|S}，长度 ≤ 36 */
export function entryClientOrderId(symbol: string, barSec: number, direction: 'LONG' | 'SHORT'): string {
  const id = `tw_${symbol}_${Math.trunc(barSec)}_${direction === 'LONG' ? 'L' : 'S'}`;
  if (id.length > CLIENT_ORDER_ID_MAX) {
    throw new Error(`clientOrderId 超长(${id.length} > ${CLIENT_ORDER_ID_MAX}): ${id}`);
  }
  return id;
}

export type ChildRole = 'STOP_LOSS' | 'TP1' | 'TP2' | 'EMERGENCY_CLOSE';

const ROLE_SUFFIX: Record<ChildRole, string> = {
  STOP_LOSS: 'SL',
  TP1: 'T1',
  TP2: 'T2',
  EMERGENCY_CLOSE: 'EM',
};

export function childClientOrderId(base: string, role: ChildRole): string {
  const id = `${base}_${ROLE_SUFFIX[role]}`;
  if (id.length > CLIENT_ORDER_ID_MAX) {
    throw new Error(`子单 clientOrderId 超长(${id.length} > ${CLIENT_ORDER_ID_MAX}): ${id}`);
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

    const filledQty = entry.executedQty;
    const avgPrice = entry.avgPrice > 0 ? entry.avgPrice : request.markPrice;
    const filledAtMs = this.clock();
    updateIntent(this.db, intentId, { state: 'ENTRY_FILLED', netFilledQty: filledQty, avgEntryPrice: avgPrice }, filledAtMs);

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
        tpOrders: protection.tpOrders,
        nakedMs,
        errors,
        detail: closed ? '止损挂不上，已市价 reduceOnly 紧急平仓' : '止损挂不上且紧急平仓也失败（需人工介入）',
      };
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
      tpOrders: protection.tpOrders,
      nakedMs,
      errors,
      detail: `入场 ${filledQty}@${avgPrice}，保护单已全部挂上`,
    };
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
        // I2：超时/5xx 必先查单
        const found = await this.queryOrderSafe(request.symbol, cid, errors);
        if (found) {
          this.log(`[engine] 入场结果未知但查到了订单 ${cid}（status=${found.status} executedQty=${found.executedQty}）`);
          order = found;
        } else {
          this.log(`[engine] 入场结果未知且查不到订单 ${cid}，判定交易所未收到`);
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
  ): Promise<{ stopLossOrderId: string | null; tpOrders: string[] }> {
    const { symbol, direction, filters } = request;
    const exitSide = OPPOSITE(ENTRY_SIDE(direction));
    const stopPrice = roundStopForSide(direction, request.stopPrice, filters.tickSize);

    const slClientId = childClientOrderId(cidBase, 'STOP_LOSS');
    let stopLossOrderId: string | null = null;
    let lastStopError: string | null = null;
    for (let attempt = 1; attempt <= this.stopLossRetries; attempt += 1) {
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
    } else {
      errors.push(`STOP_LOSS 全部失败: ${lastStopError ?? 'unknown'}`);
    }

    return { stopLossOrderId, tpOrders };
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
      return order;
    } catch (error) {
      if (isUnknownOutcomeError(error)) {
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
          return found;
        }
      }
      throw error;
    }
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
        qty: input.qty,
        reason: input.reason,
        nowMs: input.nowMs,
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

  /** 供 reconciler 用：按既有意图补挂保护单（clientOrderId 保持不变，天然幂等）。 */
  async reprotect(input: {
    intentId: number;
    symbol: string;
    direction: 'LONG' | 'SHORT';
    qty: number;
    stopPrice: number;
    tp1: number;
    tp2: number | null;
    tpMode: TpMode;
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

  // ── 平仓结算 ─────────────────────────────────────────────────────────

  async closeIntent(input: SettleIntentInput): Promise<ClosedEvent | null> {
    const intent = getIntent(this.db, input.intentId);
    if (!intent) return null;
    if (intent.state === 'CLOSED') return null;
    const direction: 'LONG' | 'SHORT' = intent.side === 'BUY' ? 'LONG' : 'SHORT';
    const entryPrice = intent.avg_entry_price ?? intent.planned_entry;
    const qty = input.qty > 0 ? input.qty : intent.net_filled_qty;
    if (!(qty > 0) || !(entryPrice > 0) || !(input.exitPrice > 0)) return null;

    const gross = (input.exitPrice - entryPrice) * qty * (direction === 'LONG' ? 1 : -1);
    const notional = (entryPrice + input.exitPrice) * qty;
    const feeUsd = input.feeUsd ?? (notional * TAKER_FEE_BPS) / 10_000;
    const net = gross - feeUsd - (input.fundingUsd ?? 0);
    const notionalBase = entryPrice * qty;
    const netPnlBps = notionalBase > 0 ? (net / notionalBase) * 10_000 : 0;

    updateIntent(
      this.db,
      intent.id,
      {
        state: 'CLOSED',
        netFilledQty: qty,
        realizedPnlUsd: net,
        realizedFeeUsd: feeUsd,
        realizedFundingUsd: input.fundingUsd ?? 0,
      },
      input.nowMs,
    );

    await this.cancelSiblings(intent, intent.client_order_id, input.nowMs);

    const event: ClosedEvent = {
      intentId: intent.id,
      decisionId: intent.decision_id,
      symbol: intent.symbol,
      direction,
      entryPrice,
      exitPrice: input.exitPrice,
      qty,
      pnlUsd: net,
      feeUsd,
      netPnlBps,
      reason: input.reason,
      nowMs: input.nowMs,
    };
    this.log(
      `[engine] CLOSED ${intent.symbol} ${direction} qty=${qty} entry=${entryPrice} exit=${input.exitPrice} net=${net.toFixed(4)} (${netPnlBps.toFixed(1)}bps) reason=${input.reason}`,
    );
    if (this.onClosed) await this.onClosed(event);
    return event;
  }

  /** 契约 §4.2-5：任一退出单完全平仓后，立刻撤销残余兄弟挂单。 */
  private async cancelSiblings(intent: IntentRow, cidBase: string, nowMs: number): Promise<void> {
    const locals = openOrdersForIntent(this.db, intent.id);
    for (const row of locals) {
      if (row.role === 'ENTRY') continue;
      try {
        await this.broker.cancelOrder(intent.symbol, row.client_order_id);
        updateBrokerOrderByClientId(this.db, row.client_order_id, { status: 'CANCELED' }, nowMs);
      } catch (error) {
        const message = describeError(error);
        this.log(`[engine] 撤销兄弟单失败 ${row.client_order_id}: ${message}（交由 reconciler 清理）`);
      }
    }
    void cidBase;
  }

  async queryOrderSafe(symbol: string, clientOrderId: string, errors: string[]): Promise<OrderSnapshot | null> {
    try {
      return await this.broker.queryOrder(symbol, clientOrderId);
    } catch (error) {
      errors.push(`queryOrder ${clientOrderId}: ${describeError(error)}`);
      return null;
    }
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
