/**
 * 无裸奔移动止损与减仓缩量管理器（0 ms 裸奔不变量）。
 *
 * 严格顺序：
 *   1. 按交易所 tickSize 保守规整新止损价（roundStopForSide）；
 *   2. 校验严格有利收紧（或减仓后的同价/更紧缩量替换），且未穿越当前标记价（LONG < markPrice，SHORT > markPrice）；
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

export interface ApplyProtectiveStopUpdateInput {
  db: Db;
  broker: BrokerAdapter;
  intent: IntentRow;
  candidateStop: number;
  stopDriver?: string | null;
  allowSamePriceResize?: boolean;
  extremePrice?: number | null;
  atr14?: number | null;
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
  status: 'UPDATED' | 'UNCHANGED' | 'SKIPPED' | 'BREACHED_FLATTEN' | 'FAILED';
  previousStop: number;
  nextStop: number | null;
  clientOrderId: string | null;
  exchangeOrderId: string | null;
  cancelledOldIds: string[];
  reason: string;
}

export async function applyProtectiveStopUpdate(
  input: ApplyProtectiveStopUpdateInput,
): Promise<RatchetTrailingStopOutcome> {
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
  if (!Number.isFinite(input.candidateStop) || !(input.candidateStop > 0)) {
    return {
      status: 'UNCHANGED',
      previousStop,
      nextStop: previousStop,
      clientOrderId: null,
      exchangeOrderId: null,
      cancelledOldIds: [],
      reason: 'INVALID_CANDIDATE_STOP',
    };
  }

  const direction: 'LONG' | 'SHORT' = intent.side === 'BUY' ? 'LONG' : 'SHORT';
  const clampedRaw =
    direction === 'LONG'
      ? Math.max(previousStop, input.candidateStop)
      : Math.min(previousStop, input.candidateStop);
  let roundedNew = roundStopForSide(direction, clampedRaw, filters.tickSize);
  const strictlyTighter = direction === 'LONG' ? roundedNew > previousStop : roundedNew < previousStop;

  if (!strictlyTighter) {
    if (!input.allowSamePriceResize) {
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
    // 减仓缩量重挂：禁止放宽原止损，沿用原止损价（规整至 tickSize）
    roundedNew = roundStopForSide(direction, previousStop, filters.tickSize);
    if (direction === 'LONG' ? roundedNew < previousStop : roundedNew > previousStop) {
      roundedNew = previousStop;
    }
  }

  const crossesMark = direction === 'LONG' ? roundedNew >= input.markPrice : roundedNew <= input.markPrice;
  if (crossesMark) {
    const traceId = input.traceId ?? systemTraceId('TRAILING_STOP', nowMs);
    insertEngineEvent(db, {
      atMs: nowMs,
      traceId,
      kind: 'TRAILING_STOP_BREACHED',
      symbol: intent.symbol,
      decisionId: intent.decision_id,
      intentId: intent.id,
      detail: {
        direction,
        previousStop,
        candidateStop: roundedNew,
        markPrice: input.markPrice,
        stopDriver: input.stopDriver ?? null,
        extremePrice: input.extremePrice ?? null,
        atr14: input.atr14 ?? null,
      },
    });
    log(
      `[trailing] ${intent.symbol} 新止损 ${roundedNew} 已穿透标记价 ${input.markPrice}（原止损 ${previousStop}），返回 BREACHED_FLATTEN 交由调用方立即市价平仓`,
    );
    return {
      status: 'BREACHED_FLATTEN',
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
    const detail = `${intent.symbol} ${direction} 新止损 ${newClientOrderId}@${roundedNew} qty=${input.positionQty} 创建失败（保留原止损 ${previousStop}）: ${createErrorMessage ?? 'unknown'}`;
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

  updateIntent(
    db,
    intent.id,
    {
      plannedStop: roundedNew,
      ...(input.stopDriver !== undefined ? { stopDriver: input.stopDriver } : {}),
    },
    nowMs,
  );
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
      rawNextStop: clampedRaw,
      positionQty: input.positionQty,
      stopDriver: input.stopDriver ?? null,
      resized: Boolean(input.allowSamePriceResize && !strictlyTighter),
      extremePrice: input.extremePrice ?? null,
      atr14: input.atr14 ?? null,
      newClientOrderId,
      exchangeOrderId: placed.exchangeOrderId,
      cancelledOldIds,
      cancelErrors,
    },
  });

  log(
    `[trailing] ${intent.symbol} ${direction} 保护止损更新 ${previousStop} → ${roundedNew} qty=${input.positionQty} driver=${input.stopDriver ?? '-'} (new=${newClientOrderId}, cancelled=${cancelledOldIds.join(',') || 'none'})`,
  );

  return {
    status: 'UPDATED',
    previousStop,
    nextStop: roundedNew,
    clientOrderId: newClientOrderId,
    exchangeOrderId: placed.exchangeOrderId,
    cancelledOldIds,
    reason: input.allowSamePriceResize && !strictlyTighter ? 'STOP_RESIZED_AFTER_TRIM' : 'TRAILING_STOP_UPDATED',
  };
}

export async function ratchetTrailingStop(input: RatchetTrailingStopInput): Promise<RatchetTrailingStopOutcome> {
  const previousStop = input.intent.planned_stop;
  if (input.intent.state !== 'EXIT_PROTECTED') {
    return {
      status: 'SKIPPED',
      previousStop,
      nextStop: null,
      clientOrderId: null,
      exchangeOrderId: null,
      cancelledOldIds: [],
      reason: `NOT_EXIT_PROTECTED(${input.intent.state})`,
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

  const direction: 'LONG' | 'SHORT' = input.intent.side === 'BUY' ? 'LONG' : 'SHORT';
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

  return applyProtectiveStopUpdate({
    db: input.db,
    broker: input.broker,
    intent: input.intent,
    candidateStop: chandelier.nextStop,
    extremePrice: chandelier.extremePrice,
    atr14: chandelier.atr14,
    markPrice: input.markPrice,
    positionQty: input.positionQty,
    filters: input.filters,
    workingType: input.workingType,
    traceId: input.traceId,
    nowMs: input.nowMs,
    logger: input.logger,
    alert: input.alert,
  });
}

function safeJson(value: unknown): string | null {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}
