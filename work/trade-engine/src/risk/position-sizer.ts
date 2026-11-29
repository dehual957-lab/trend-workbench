/**
 * 200U 以损定仓 + minNotional 强拦截 + 精度规整（契约 §四 4.1）。
 *
 *   Q_risk = E·r·m_ai / (|P_mark − P_stop| + P_mark·0.0016)
 *   Q_cap  = E·0.85 / P_mark
 *   Q      = floor_to_step(min(Q_risk, Q_cap))
 *
 * 铁律：
 *   - 名义价值 < minNotional（或数量 < minQty）→ 拒单，reason 固定 "BELOW_MIN_NOTIONAL"，
 *     绝**不**向上凑单放大风险。
 *   - 任何取整都向下（floor），取整后为 0 一律拒单。
 *   - 费用按契约前置计入分母：每 1 单位名义价值预留 roundTripCostPct，
 *     所以 riskUsd 已经是「滑点+双边 Taker 之后」的真实亏损上限。
 */

export interface SymbolFilters {
  symbol: string;
  tickSize: number;
  stepSize: number;
  minQty: number;
  minNotional: number;
  quantityPrecision: number;
  pricePrecision: number;
  status?: string;
}

export interface SizeRequest {
  equityUsd: number;
  riskPerTradePct: number;
  maxNotionalPct: number;
  roundTripCostPct: number;
  sizeMultiplier: number;
  markPrice: number;
  stopPrice: number;
  filters: SymbolFilters;
}

export type SizeRejectCode =
  | 'BELOW_MIN_NOTIONAL'
  | 'INVALID_MARK_PRICE'
  | 'INVALID_STOP_PRICE'
  | 'INVALID_SYMBOL_FILTERS';

export type SizeRejectSubReason = 'MIN_NOTIONAL' | 'MIN_QTY' | 'QTY_ROUNDED_TO_ZERO';

export interface SizeOk {
  ok: true;
  symbol: string;
  /** 向下取整到 stepSize 的最终下单数量 */
  qty: number;
  /** 取整前的理论数量（审计用） */
  rawQty: number;
  notionalUsd: number;
  /** 真实风险敞口：qty × (|mark−stop| + mark·cost) */
  riskUsd: number;
  /** 允许的风险预算：equity·riskPerTradePct·m_ai */
  riskBudgetUsd: number;
  notionalCapUsd: number;
  binding: 'RISK' | 'NOTIONAL';
  stopDistance: number;
  stopDistancePct: number;
  costUsd: number;
}

export interface SizeReject {
  ok: false;
  symbol: string;
  reason: SizeRejectCode;
  subReason?: SizeRejectSubReason;
  detail: {
    rawQty?: number;
    qty?: number;
    notionalUsd?: number;
    minNotional?: number;
    minQty?: number;
    markPrice?: number;
    stopPrice?: number;
    message: string;
  };
}

export type SizeResult = SizeOk | SizeReject;

/** 从 stepSize/tickSize 这种小数字符串（0.001）里数出小数位数。 */
export function decimalsOf(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const text = String(value);
  const expMatch = /e-(\d+)$/.exec(text);
  if (expMatch) {
    const mantissa = text.slice(0, text.indexOf('e'));
    const fraction = mantissa.includes('.') ? mantissa.split('.')[1]!.length : 0;
    return fraction + Number(expMatch[1]);
  }
  const dot = text.indexOf('.');
  return dot < 0 ? 0 : text.length - dot - 1;
}

/** 向下取整到 increment 的整数倍（绝不上取整）。 */
export function floorToIncrement(value: number, increment: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(increment) || increment <= 0) return 0;
  const decimals = Math.min(12, decimalsOf(increment));
  const scale = 10 ** decimals;
  const scaledValue = value * scale;
  const scaledIncrement = Math.round(increment * scale);
  if (scaledIncrement <= 0) return 0;
  // 注意：这里**不能**先 Math.round(scaledValue)，否则 0.0489 会先被舍成 0.049 再向下取整。
  // +1e-6 只用于吸收浮点误差（0.3*1000 = 299.99999999999994 必须算作 300）。
  const steps = Math.floor((scaledValue + 1e-6) / scaledIncrement);
  if (steps <= 0) return 0;
  return Number(((steps * scaledIncrement) / scale).toFixed(decimals));
}

/** 向上取整到 increment（止损价用：宁可更远也不要因为精度不足被拒单）。 */
export function ceilToIncrement(value: number, increment: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(increment) || increment <= 0) return 0;
  const decimals = Math.min(12, decimalsOf(increment));
  const scale = 10 ** decimals;
  const scaledValue = value * scale;
  const scaledIncrement = Math.round(increment * scale);
  if (scaledIncrement <= 0) return 0;
  const steps = Math.ceil((scaledValue - 1e-6) / scaledIncrement);
  return Number(((steps * scaledIncrement) / scale).toFixed(decimals));
}

export type PriceRoundingDirection = 'nearest' | 'down' | 'up';

export function roundPriceToTick(price: number, tickSize: number, direction: PriceRoundingDirection = 'nearest'): number {
  if (!Number.isFinite(price) || !Number.isFinite(tickSize) || tickSize <= 0) return price;
  if (direction === 'down') return floorToIncrement(price, tickSize);
  if (direction === 'up') return ceilToIncrement(price, tickSize);
  const decimals = Math.min(12, decimalsOf(tickSize));
  const scale = 10 ** decimals;
  const steps = Math.round((price * scale) / Math.round(tickSize * scale));
  return Number(((steps * Math.round(tickSize * scale)) / scale).toFixed(decimals));
}

/**
 * 保护单价格规整：
 *   - 止损：LONG 向下取整（更远）、SHORT 向上取整（更远）—— 触发价宁可更保守，
 *     也不允许因为精度四舍五入把止损挪近导致风险变大。
 *   - 止盈：LONG 向下、SHORT 向上 —— 目标价更靠近入场，更容易成交（保守承诺收益）。
 */
export function roundStopForSide(side: 'LONG' | 'SHORT', price: number, tickSize: number): number {
  return roundPriceToTick(price, tickSize, side === 'LONG' ? 'down' : 'up');
}

export function roundTargetForSide(side: 'LONG' | 'SHORT', price: number, tickSize: number): number {
  return roundPriceToTick(price, tickSize, side === 'LONG' ? 'down' : 'up');
}

function invalid(symbol: string, reason: SizeRejectCode, message: string, detail: Partial<SizeReject['detail']> = {}): SizeReject {
  return { ok: false, symbol, reason, detail: { message, ...detail } };
}

export function sizePosition(request: SizeRequest): SizeResult {
  const { filters, markPrice, stopPrice, equityUsd, riskPerTradePct, maxNotionalPct, roundTripCostPct, sizeMultiplier } = request;
  const symbol = filters?.symbol ?? '<unknown>';

  if (!filters || !(filters.stepSize > 0) || !(filters.tickSize > 0) || !(filters.minQty > 0) || !(filters.minNotional > 0)) {
    return invalid(symbol, 'INVALID_SYMBOL_FILTERS', '交易所过滤器缺失或非法（stepSize/minQty/minNotional）');
  }
  if (!Number.isFinite(markPrice) || markPrice <= 0) {
    return invalid(symbol, 'INVALID_MARK_PRICE', `标记价非法: ${String(markPrice)}`);
  }
  if (!Number.isFinite(stopPrice) || stopPrice <= 0 || stopPrice === markPrice) {
    return invalid(symbol, 'INVALID_STOP_PRICE', `止损价非法: ${String(stopPrice)}`, { markPrice, stopPrice });
  }

  const stopDistance = Math.abs(markPrice - stopPrice);
  const costPerUnit = markPrice * roundTripCostPct;
  const riskBudgetUsd = equityUsd * riskPerTradePct * sizeMultiplier;
  const notionalCapUsd = equityUsd * maxNotionalPct;

  const denom = stopDistance + costPerUnit;
  if (!(denom > 0) || !(riskBudgetUsd > 0) || !(notionalCapUsd > 0)) {
    return invalid(symbol, 'INVALID_STOP_PRICE', '风险分母或预算非法，无法算仓', { markPrice, stopPrice });
  }

  const qRisk = riskBudgetUsd / denom;
  const qCap = notionalCapUsd / markPrice;
  const rawQty = Math.min(qRisk, qCap);
  const binding: 'RISK' | 'NOTIONAL' = qRisk <= qCap ? 'RISK' : 'NOTIONAL';
  const qty = floorToIncrement(rawQty, filters.stepSize);
  const notionalUsd = qty * markPrice;

  if (qty <= 0) {
    return {
      ok: false,
      symbol,
      reason: 'BELOW_MIN_NOTIONAL',
      subReason: 'QTY_ROUNDED_TO_ZERO',
      detail: {
        rawQty,
        qty: 0,
        notionalUsd: 0,
        minNotional: filters.minNotional,
        minQty: filters.minQty,
        markPrice,
        stopPrice,
        message: `按 stepSize=${filters.stepSize} 向下取整后数量为 0（rawQty=${rawQty.toPrecision(6)}）`,
      },
    };
  }
  if (qty < filters.minQty) {
    return {
      ok: false,
      symbol,
      reason: 'BELOW_MIN_NOTIONAL',
      subReason: 'MIN_QTY',
      detail: {
        rawQty,
        qty,
        notionalUsd,
        minNotional: filters.minNotional,
        minQty: filters.minQty,
        markPrice,
        stopPrice,
        message: `数量 ${qty} < minQty ${filters.minQty}`,
      },
    };
  }
  if (notionalUsd < filters.minNotional) {
    return {
      ok: false,
      symbol,
      reason: 'BELOW_MIN_NOTIONAL',
      subReason: 'MIN_NOTIONAL',
      detail: {
        rawQty,
        qty,
        notionalUsd,
        minNotional: filters.minNotional,
        minQty: filters.minQty,
        markPrice,
        stopPrice,
        message: `名义价值 ${notionalUsd.toFixed(4)} USDT < minNotional ${filters.minNotional} USDT，严禁向上凑单`,
      },
    };
  }

  return {
    ok: true,
    symbol,
    qty,
    rawQty,
    notionalUsd,
    riskUsd: qty * denom,
    riskBudgetUsd,
    notionalCapUsd,
    binding,
    stopDistance,
    stopDistancePct: (stopDistance / markPrice) * 100,
    costUsd: qty * costPerUnit,
  };
}

/** 止损单需要的最小名义价值校验（SPLIT_50_50 拆半后每笔都要过这一关）。 */
export function halfSlicePassesMinNotional(halfQty: number, price: number, filters: SymbolFilters): boolean {
  if (!(halfQty > 0)) return false;
  const rounded = floorToIncrement(halfQty, filters.stepSize);
  if (rounded < filters.minQty) return false;
  return rounded * price >= filters.minNotional;
}
