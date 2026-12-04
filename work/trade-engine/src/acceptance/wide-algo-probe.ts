/**
 * 宽池阶段 1：币安 `/fapi/v1/algoOrder` 真实参数矩阵探针（测试网专用）。
 *
 * 验证两套互斥协议：
 *   1. `closePosition=true`（不得同时传 quantity/reduceOnly）；
 *   2. 显式 `quantity` + `reduceOnly=true`（不得同时传 closePosition）。
 *
 * 流程：最小市价开仓 → 分别挂两种 STOP_MARKET → 查询 → 撤销 → 市价平仓归零。
 * 任何一步失败都会记录错误码（-4120/-2019 等），并在 finally 中强制清理残仓。
 *
 * 该模块只接受 PAPER broker；生产域名/模式拦截由调用方（CLI）负责。
 */
import { BrokerError, type BrokerAdapter, type ExchangeSymbolFilters } from '../brokers/types.ts';
import { ceilToIncrement, floorToIncrement } from '../risk/position-sizer.ts';

export interface AlgoProbeStep {
  step: string;
  ok: boolean;
  code: number | null;
  detail: string;
}

export interface AlgoProbeOutcome {
  symbol: string;
  results: AlgoProbeStep[];
  pass: boolean;
  cleaned: boolean;
  residualQty: number;
}

export interface AlgoProbeOptions {
  symbol: string;
  /** 开仓后止损触发价距 mark 的比例，默认 30%。 */
  stopDistancePct?: number;
}

const PROBE_PREFIX = 'tw_probe_';

function probeClientId(kind: string): string {
  return `${PROBE_PREFIX}${kind}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.slice(0, 36);
}

function errorCode(error: unknown): number | null {
  return error instanceof BrokerError ? error.code : null;
}

export async function probeWideAlgoProtocol(
  broker: BrokerAdapter,
  options: AlgoProbeOptions,
): Promise<AlgoProbeOutcome> {
  if (broker.mode !== 'PAPER') {
    throw new Error(`algo 探针只允许 PAPER，当前 broker.mode=${broker.mode}`);
  }
  const symbol = options.symbol.toUpperCase();
  const stopDistancePct = options.stopDistancePct ?? 0.3;
  const results: AlgoProbeStep[] = [];
  const record = (step: string, ok: boolean, detail: string, code: number | null = null) => {
    results.push({ step, ok, code, detail });
  };

  let filter: ExchangeSymbolFilters | null = null;
  let cleaned = false;
  let residualQty = 0;

  try {
    const filters = await broker.getSymbolFilters([symbol]);
    filter = filters.get(symbol) ?? null;
    if (!filter) throw new Error(`交易所未返回 ${symbol} 合约规则`);
    record('合约规则', filter.status === 'TRADING', `minQty=${filter.minQty} minNotional=${filter.minNotional}`);

    const existing = (await broker.getPositions(symbol)).filter((item) => Math.abs(item.positionAmt) > 0);
    if (existing.length > 0) {
      throw new Error(`${symbol} 已有残仓 ${existing.map((item) => item.positionAmt).join(',')}，拒绝探针`);
    }

    await broker.ensurePositionModeOneWay();
    await broker.ensureIsolated(symbol);
    const leverage = await broker.ensureLeverage(symbol, 1);
    record('逐仓/杠杆', leverage.leverage === 1, `leverage=${leverage.leverage}×`);

    const premium = await broker.getPremiumIndex(symbol);
    const markPrice = premium.markPrice;
    if (!(markPrice > 0)) throw new Error(`markPrice 非法: ${markPrice}`);
    const qty = Math.max(
      filter.minQty,
      ceilToIncrement((filter.minNotional * 1.2) / markPrice, filter.stepSize),
    );
    if (!(qty > 0)) throw new Error('探针数量计算失败');

    const entry = await broker.createOrder({
      symbol,
      side: 'BUY',
      type: 'MARKET',
      quantity: qty,
      clientOrderId: probeClientId('entry'),
    });
    record(
      '市价开仓',
      entry.status === 'FILLED' || entry.executedQty > 0,
      `qty=${qty} avg=${entry.avgPrice}`,
    );

    // 1) closePosition=true 协议
    const closePositionClientId = probeClientId('cp');
    try {
      const order = await broker.createOrder({
        symbol,
        side: 'SELL',
        type: 'STOP_MARKET',
        closePosition: true,
        stopPrice: Number((markPrice * (1 - stopDistancePct)).toFixed(filter.pricePrecision)),
        workingType: 'MARK_PRICE',
        clientOrderId: closePositionClientId,
      });
      record('algo closePosition=true', true, `algoId=${order.exchangeOrderId ?? '-'} status=${order.status}`);
      const queried = await broker.queryOrder(symbol, closePositionClientId);
      record('查询 closePosition 止损', queried !== null, `status=${queried?.status ?? '-'}`);
      await broker.cancelOrder(symbol, closePositionClientId);
      record('撤销 closePosition 止损', true, 'ok');
    } catch (error) {
      record('algo closePosition=true', false, (error as Error).message, errorCode(error));
    }

    // 2) 显式 quantity + reduceOnly 协议
    const explicitClientId = probeClientId('qty');
    const stopQty = floorToIncrement(qty, filter.stepSize);
    try {
      const order = await broker.createOrder({
        symbol,
        side: 'SELL',
        type: 'STOP_MARKET',
        quantity: stopQty,
        reduceOnly: true,
        stopPrice: Number((markPrice * (1 - stopDistancePct - 0.01)).toFixed(filter.pricePrecision)),
        workingType: 'MARK_PRICE',
        clientOrderId: explicitClientId,
      });
      record('algo quantity+reduceOnly', true, `algoId=${order.exchangeOrderId ?? '-'} status=${order.status}`);
      const queried = await broker.queryOrder(symbol, explicitClientId);
      record('查询显式止损', queried !== null, `status=${queried?.status ?? '-'}`);
      await broker.cancelOrder(symbol, explicitClientId);
      record('撤销显式止损', true, 'ok');
    } catch (error) {
      record('algo quantity+reduceOnly', false, (error as Error).message, errorCode(error));
    }
  } catch (error) {
    record('探针主流程', false, (error as Error).message, errorCode(error));
  } finally {
    try {
      const positions = filter ? await broker.getPositions(symbol) : [];
      const position = positions.find((item) => Math.abs(item.positionAmt) > 0);
      if (position) {
        await broker.createOrder({
          symbol,
          side: position.positionAmt > 0 ? 'SELL' : 'BUY',
          type: 'MARKET',
          quantity: Math.abs(position.positionAmt),
          reduceOnly: true,
          clientOrderId: probeClientId('clean'),
        });
      }
      const remaining = filter ? (await broker.getPositions(symbol)).filter((item) => Math.abs(item.positionAmt) > 0) : [];
      residualQty = remaining.reduce((sum, item) => sum + Math.abs(item.positionAmt), 0);
      cleaned = residualQty === 0;
      record('残仓归零', cleaned, cleaned ? '0' : `residual=${residualQty}`);
    } catch (error) {
      record('残仓清理', false, (error as Error).message, errorCode(error));
    }
  }

  return {
    symbol,
    results,
    pass: results.every((item) => item.ok),
    cleaned,
    residualQty,
  };
}