import assert from 'node:assert/strict';
import test from 'node:test';

import { BrokerError, type BrokerAdapter, type CreateOrderRequest, type OrderSnapshot, type PositionSnapshot } from '../src/brokers/types.ts';
import { probeWideAlgoProtocol } from '../src/acceptance/wide-algo-probe.ts';

const NOW = 1_760_400_000_000;

function orderFrom(req: CreateOrderRequest): OrderSnapshot {
  return {
    symbol: req.symbol,
    clientOrderId: req.clientOrderId,
    exchangeOrderId: `ex_${req.clientOrderId}`,
    side: req.side,
    type: req.type,
    status: 'NEW',
    origQty: req.quantity ?? 0,
    executedQty: 0,
    avgPrice: 0,
    price: req.price ?? 0,
    stopPrice: req.stopPrice ?? 0,
    reduceOnly: Boolean(req.reduceOnly),
    workingType: req.workingType ?? null,
    updateTimeMs: NOW,
  };
}

function makeProbeBroker(options: { failClosePositionCode?: number } = {}) {
  const requests: CreateOrderRequest[] = [];
  const openOrders = new Map<string, OrderSnapshot>();
  let positionQty = 0;
  const canceled: string[] = [];

  const broker = {
    name: 'probe-fake',
    mode: 'PAPER',
    getSymbolFilters: async () =>
      new Map([
        [
          'ETHUSDT',
          {
            symbol: 'ETHUSDT',
            tickSize: 0.01,
            stepSize: 0.001,
            minQty: 0.001,
            minNotional: 5,
            quantityPrecision: 3,
            pricePrecision: 2,
            status: 'TRADING',
            contractType: 'PERPETUAL',
            quoteAsset: 'USDT',
          },
        ],
      ]),
    getPositions: async (): Promise<PositionSnapshot[]> =>
      positionQty === 0
        ? []
        : [
            {
              symbol: 'ETHUSDT',
              positionAmt: positionQty,
              entryPrice: 100,
              markPrice: 100,
              unrealizedPnl: 0,
              leverage: 1,
              marginType: 'ISOLATED',
              positionSide: 'BOTH',
              updateTimeMs: NOW,
            },
          ],
    getPremiumIndex: async () => ({ symbol: 'ETHUSDT', markPrice: 100, fundingRate8h: 0, nextFundingTimeMs: null }),
    ensurePositionModeOneWay: async () => ({ changed: false, mode: 'ONE_WAY' as const }),
    ensureIsolated: async () => ({ changed: false }),
    ensureLeverage: async (_symbol: string, leverage: number) => ({ changed: false, leverage }),
    createOrder: async (req: CreateOrderRequest) => {
      requests.push(req);
      if (req.type === 'MARKET') {
        positionQty += req.side === 'BUY' ? (req.quantity ?? 0) : -(req.quantity ?? 0);
        return { ...orderFrom(req), status: 'FILLED', executedQty: req.quantity ?? 0, avgPrice: 100 };
      }
      if (req.type === 'STOP_MARKET' && req.closePosition === true && options.failClosePositionCode) {
        throw new BrokerError({
          kind: 'EXCHANGE',
          code: options.failClosePositionCode,
          httpStatus: 400,
          message: 'CI validation failed / order type not supported',
        });
      }
      const order = orderFrom(req);
      openOrders.set(req.clientOrderId, order);
      return order;
    },
    queryOrder: async (_symbol: string, clientOrderId: string) => openOrders.get(clientOrderId) ?? null,
    cancelOrder: async (_symbol: string, clientOrderId: string) => {
      canceled.push(clientOrderId);
      openOrders.delete(clientOrderId);
    },
  } as unknown as BrokerAdapter;

  return { broker, requests, openOrders, canceled, positionQty: () => positionQty };
}

test('algo 探针：两种协议参数矩阵正确、查询与撤销完整、残仓归零', async () => {
  const fake = makeProbeBroker();
  const outcome = await probeWideAlgoProtocol(fake.broker, { symbol: 'ETHUSDT' });

  assert.equal(outcome.pass, true, JSON.stringify(outcome.results));
  assert.equal(outcome.cleaned, true);
  assert.equal(outcome.residualQty, 0);

  const closePositionReq = fake.requests.find((req) => req.closePosition === true);
  assert.ok(closePositionReq, '必须实际发出 closePosition=true 请求');
  assert.equal(closePositionReq!.quantity, undefined);
  assert.equal(closePositionReq!.reduceOnly, undefined);
  assert.equal(closePositionReq!.type, 'STOP_MARKET');

  const explicitReq = fake.requests.find(
    (req) => req.type === 'STOP_MARKET' && typeof req.quantity === 'number' && req.closePosition !== true,
  );
  assert.ok(explicitReq, '必须实际发出显式 quantity 请求');
  assert.equal(explicitReq!.reduceOnly, true);
  assert.ok((explicitReq!.quantity ?? 0) > 0);

  // 两笔条件单都被撤销
  const stopIds = fake.requests.filter((req) => req.type === 'STOP_MARKET').map((req) => req.clientOrderId);
  assert.deepEqual(fake.canceled.sort(), stopIds.sort());
  // 最后市价 reduceOnly 平仓归零
  assert.equal(fake.positionQty(), 0);
});

test('algo 探针：closePosition 返回 -4120 时记录错误码，仍验证显式协议并清仓', async () => {
  const fake = makeProbeBroker({ failClosePositionCode: -4120 });
  const outcome = await probeWideAlgoProtocol(fake.broker, { symbol: 'ETHUSDT' });

  assert.equal(outcome.pass, false);
  const failed = outcome.results.find((step) => step.step === 'algo closePosition=true');
  assert.ok(failed);
  assert.equal(failed!.ok, false);
  assert.equal(failed!.code, -4120);
  assert.ok(outcome.results.find((step) => step.step === 'algo quantity+reduceOnly' && step.ok));
  assert.equal(outcome.cleaned, true);
  assert.equal(fake.positionQty(), 0);
});