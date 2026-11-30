/**
 * 无裸奔移动止损管理器（0 ms 裸奔不变量）。
 *
 * 严格顺序：
 *   1. 按交易所 tickSize 保守规整新止损价（roundStopForSide）；
 *   2. 校验严格有利收紧，且未穿越当前标记价（LONG < markPrice，SHORT > markPrice）；
 *   3. 先挂新 STOP_MARKET 单（使用 _SLR{rev} 序号），确认创建成功后才撤销旧 STOP_LOSS 挂单；
 *   4. 新止损挂出失败时绝不撤销旧止损单，保持原保护有效并记录告警。
 */
import type { Db } from '../db/client.ts';
import {
  ordersForIntent,
  updateBrokerOrderByClientId,
  updateIntent,
  upsertBrokerOrder,
  type IntentRow,
} from '../db/ledger.ts';
import { insertEngineEvent, systemTraceId } from '../db/audit.ts';
import {
  BrokerError,
  isUnknownOutcomeError,
  type BrokerAdapter,
  type ExchangeSymbolFilters,
  type Kline,
  type OrderSnapshot,
  type WorkingType,
} from '../brokers/types.ts';
import { roundStopForSide } from '../risk/position-sizer.ts';
import { nextStopLossRepairRevision, stopLossRepairClientOrderId } from './order-ids.ts';
import { describeError } from './engine.ts';
import { computeChandelierStop } from '../strategy/donchian-trend.ts';

export interface RatchetTrailingStopInput {
  db: Db;
  broker: BrokerAdapter;
  intent: IntentRow;
  candles4h: readonly Kline[];
  entryTimeMs: number;
  closedBarTimeMs: number;
  trailAtr: number;
  markPrice: number;
  positionQty: number;
  filters: ExchangeSymbolFilters;
  workingType?: WorkingType;
  traceId?: string;
  nowMs?: number;
  logger?: (line: string) => void;
  alert?: (level: 'INFO' | 'WARN' | 'CRITICAL', title: string, detail: string) => void | Promise<void>;
}

export interface RatchetTrailingStopOutcome {
  status: 'UPDATED' | 'UNCHANGED' | 'SKIPPED' | 'FAILED';
  previousStop: number;
  nextStop: number | null;
  clientOrderId: string | null;
  exchangeOrderId: string | null;
  cancelledOldIds: string[];
  reason: string;
}

export async function ratchetTrailingStop(input: RatchetTrailingStopInput): Promise<RatchetTrailingStopOutcome> {
  const { db, broker, intent, filters } = input;
  const nowMs = input.nowMs ?? Date.now();
  const log = input.logger ?? (() => {});
  const alert = input.alert ?? (() => {});
  const workingType: WorkingType = input.workingType ?? 'MARK_PRICE';
  const previousStop = intent.planned_stop;

  if (intent.state !== 'EXIT_PROTECTED') {
    return {
      status: 'SKIPPED',
      previousStop,
      nextStop: null,
      clientOrderId: null,
      exchangeOrderId: null,
      cancelledOldIds: [],
      reason: `NOT_EXIT_PROTECTED(${intent.state})`,
    };
  }
  if (!(input.positionQty > 0)) {
    return {
      status: 'SKIPPED',
      previousStop,
      nextStop: null,
      clientOrderId: null,
      exchangeOrderId: null,
      cancelledOldIds: [],
      reason: 'NO_POSITION',
    };
  }
  if (!Number.isFinite(input.markPrice) || !(input.markPrice > 0)) {
    return {
      status: 'SKIPPED',
      previousStop,
      nextStop: null,
      clientOrderId: null,
      exchangeOrderId: null,
      cancelledOldIds: [],
      reason: 'INVALID_MARK_PRICE',
    };
  }

  const direction: 'LONG' | 'SHORT' = intent.side === 'BUY' ? 'LONG' : 'SHORT';
  const chandelier = computeChandelierStop({
    direction,
    currentStop: previousStop,
    candles4h: input.candles4h,
    entryTimeMs: input.entryTimeMs,
    closedBarTimeMs: input.closedBarTimeMs,
    trailAtr: input.trailAtr,
  });

  if (!chandelier || !chandelier.changed) {
    return {
      status: 'UNCHANGED',
      previousStop,
      nextStop: previousStop,
      clientOrderId: null,
      exchangeOrderId: null,
      cancelledOldIds: [],
      reason: chandelier ? 'NO_FAVORABLE_MOVE' : 'CHANDELIER_UNAVAILABLE',
    };
  }

  const roundedNew = roundStopForSide(direction, chandelier.nextStop, filters.tickSize);
  const strictlyTighter = direction === 'LONG' ? roundedNew > previousStop : roundedNew < previousStop;
  if (!strictlyTighter) {
    return {
      status: 'UNCHANGED',
      previousStop,
      nextStop: roundedNew,
      clientOrderId: null,
      exchangeOrderId: null,
      cancelledOldIds: [],
      reason: 'ROUNDED_NO_TIGHTENING',
    };
  }

  const crossesMark = direction === 'LONG' ? roundedNew >= input.markPrice : roundedNew <= input.markPrice;
  if (crossesMark) {
    log(
      `[trailing] ${intent.symbol} 跳过移动止损：新止损 ${roundedNew} 已穿透标记价 ${input.markPrice}（保留原止损 ${previousStop}）`,
    );
    return {
      status: 'SKIPPED',
      previousStop,
      nextStop: roundedNew,
      clientOrderId: null,
      exchangeOrderId: null,
      cancelledOldIds: [],
      reason: 'CROSSED_MARK_PRICE',
    };
  }

  const existingOrders = ordersForIntent(db, intent.id);
  const nextRev = nextStopLossRepairRevision(existingOrders.map((row) => row.client_order_id));
  const newClientOrderId = stopLossRepairClientOrderId(intent.client_order_id, nextRev);
  const exitSide = direction === 'LONG' ? 'SELL' : 'BUY';

  // 1. 先挂新止损单（绝不先撤旧单，确保 0 ms 裸奔）
  let placed: OrderSnapshot | null = null;
  let createErrorMessage: string | null = null;
  try {
    placed = await broker.createOrder({
      symbol: intent.symbol,
      side: exitSide,
      type: 'STOP_MARKET',
      quantity: input.positionQty,
      clientOrderId: newClientOrderId,
      reduceOnly: true,
      stopPrice: roundedNew,
      workingType,
      priceProtect: true,
    });
  } catch (error) {
    createErrorMessage = describeError(error);
    if (isUnknownOutcomeError(error)) {
      try {
        const found = await broker.queryOrder(intent.symbol, newClientOrderId);
        if (found && found.status !== 'CANCELED' && found.status !== 'EXPIRED' && found.status !== 'REJECTED') {
          placed = found;
        }
      } catch (queryErr) {
        createErrorMessage = `${createErrorMessage}; queryOrder=${describeError(queryErr)}`;
      }
    }
  }

  if (!placed) {
    const detail = `${intent.symbol} ${direction} 新止损 ${newClientOrderId}@${roundedNew} 创建失败（保留原止损 ${previousStop}）: ${createErrorMessage ?? 'unknown'}`;
    log(`[trailing] ${detail}`);
    await alert('WARN', `移动止损挂单失败 ${intent.symbol}`, detail);
    return {
      status: 'FAILED',
      previousStop,
      nextStop: null,
      clientOrderId: newClientOrderId,
      exchangeOrderId: null,
      cancelledOldIds: [],
      reason: `CREATE_ORDER_FAILED: ${createErrorMessage ?? 'unknown'}`,
    };
  }

  upsertBrokerOrder(db, {
    intentId: intent.id,
    role: 'STOP_LOSS',
    clientOrderId: newClientOrderId,
    exchangeOrderId: placed.exchangeOrderId,
    orderType: 'STOP_MARKET',
    side: exitSide,
    reduceOnly: true,
    workingType,
    stopPrice: roundedNew,
    qty: input.positionQty,
    status: placed.status,
    rawResponseJson: safeJson(placed.raw ?? placed),
    nowMs,
  });

  // 2. 新止损确认落盘后，再撤销所有旧的 STOP_LOSS 活跃挂单
  const cancelledOldIds: string[] = [];
  const cancelErrors: string[] = [];
  for (const row of existingOrders) {
    if (row.role !== 'STOP_LOSS' || row.client_order_id === newClientOrderId) continue;
    if (row.status === 'CANCELED' || row.status === 'FILLED' || row.status === 'EXPIRED' || row.status === 'REJECTED') {
      continue;
    }
    try {
      await broker.cancelOrder(intent.symbol, row.client_order_id);
      updateBrokerOrderByClientId(db, row.client_order_id, { status: 'CANCELED' }, nowMs);
      cancelledOldIds.push(row.client_order_id);
    } catch (error) {
      const msg = describeError(error);
      const isUnknownOrder =
        (error instanceof BrokerError && error.code === -2011) ||
        /Unknown order|-2011|Order does not exist/i.test(msg);
      if (isUnknownOrder) {
        try {
          const queried = await broker.queryOrder(intent.symbol, row.client_order_id);
          if (!queried || queried.status === 'CANCELED' || queried.status === 'EXPIRED') {
            updateBrokerOrderByClientId(db, row.client_order_id, { status: 'CANCELED' }, nowMs);
            cancelledOldIds.push(row.client_order_id);
            continue;
          }
        } catch {
          /* fall through to cancelErrors */
        }
      }
      cancelErrors.push(`${row.client_order_id}: ${msg}`);
      log(`[trailing] 撤旧止损单失败 ${row.client_order_id}（交由 reconciler 清理）: ${msg}`);
    }
  }

  updateIntent(db, intent.id, { plannedStop: roundedNew }, nowMs);
  insertEngineEvent(db, {
    atMs: nowMs,
    traceId: input.traceId ?? systemTraceId('TRAILING_STOP', nowMs),
    kind: 'TRAILING_STOP_UPDATED',
    symbol: intent.symbol,
    decisionId: intent.decision_id,
    intentId: intent.id,
    detail: {
      direction,
      previousStop,
      nextStop: roundedNew,
      rawNextStop: chandelier.nextStop,
      extremePrice: chandelier.extremePrice,
      atr14: chandelier.atr14,
      newClientOrderId,
      exchangeOrderId: placed.exchangeOrderId,
      cancelledOldIds,
      cancelErrors,
    },
  });

  log(
    `[trailing] ${intent.symbol} ${direction} 移动止损收紧 ${previousStop} → ${roundedNew} (new=${newClientOrderId}, cancelled=${cancelledOldIds.join(',') || 'none'})`,
  );

  return {
    status: 'UPDATED',
    previousStop,
    nextStop: roundedNew,
    clientOrderId: newClientOrderId,
    exchangeOrderId: placed.exchangeOrderId,
    cancelledOldIds,
    reason: 'TRAILING_STOP_UPDATED',
  };
}

function safeJson(value: unknown): string | null {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}
