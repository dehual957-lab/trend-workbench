import {
  BrokerError,
  type AccountSnapshot,
  type BookTicker,
  type BrokerAdapter,
  type CreateOrderRequest,
  type ExchangeSymbolFilters,
  type Kline,
  type OrderSnapshot,
  type PositionSnapshot,
  type PremiumIndex,
  type Ticker24hr,
} from '../../src/brokers/types.ts';

const FOUR_HOURS_SEC = 14_400;

export interface SimPosition {
  symbol: string;
  positionAmt: number;
  entryPrice: number;
}

/** 轻量内存仿真交易所：支持全市场 K 线、限价 GTX/市价、Algo 止损、以及故障注入。 */
export class ChaosSimBroker implements BrokerAdapter {
  readonly name = 'chaos-sim';
  readonly mode = 'PAPER' as const;

  walletBalanceUsd: number;
  readonly filters = new Map<string, ExchangeSymbolFilters>();
  readonly tickers: Ticker24hr[] = [];
  readonly klines = new Map<string, Kline[]>();
  readonly prices = new Map<string, number>();
  readonly positions = new Map<string, SimPosition>();
  readonly openOrders = new Map<string, OrderSnapshot>();
  readonly allOrders = new Map<string, OrderSnapshot>();
  readonly isolatedCalled = new Set<string>();
  readonly leverageCalled = new Map<string, number>();
  readonly klineFetchLimits: Array<{ symbol: string; limit: number }> = [];
  readonly canceledAllFor: string[] = [];
  /** 逐币杠杆/保证金模式覆盖：用于验证「持仓币被外部改成 2×/CROSS」的护栏。 */
  readonly positionLeverage = new Map<string, number>();
  readonly positionMarginType = new Map<string, 'ISOLATED' | 'CROSSED'>();

  failCancelPredicate?: (symbol: string, clientOrderId: string) => Error | null;
  /**
   * B7 保真：撤单瞬间成交竞态。
   * 返回 true 时，撤单请求到达交易所的那一刻订单已全部成交——真实交易所会返回 -2011，
   * 且持仓已经变化。旧实现直接删单置 CANCELED，executedQty 恒为 0，永远复现不出「撤单前成交」。
   */
  cancelRaceFillsPredicate?: (symbol: string, clientOrderId: string) => boolean;
  /**
   * B7 保真：查单失败。返回 Error 时 queryOrder 抛错，引擎侧 safeQueryOrder 会吞成 null。
   * 这是 P0-A 的核心触发条件——「撤单后查不到终态」不得被当成「没成交」。
   */
  failQueryPredicate?: (symbol: string, clientOrderId: string) => Error | null;
  /**
   * B7 保真：下单结果未知（POST 已到交易所但响应超时）。
   * 返回 Error 时 createOrder 抛出该错，持仓保持不变（成交与否未知由测试自行编排）。
   */
  createUnknownOutcomePredicate?: (req: CreateOrderRequest) => Error | null;
  /** createUnknownOutcomePredicate 命中时是否仍按请求成交（模拟「POST 已在交易所成交但响应丢失」）。 */
  createUnknownOutcomeAlsoFills = false;
  /** B7 保真：读仓位失败（V-4 熔断快照降级路径）。 */
  failGetPositionsPredicate?: (symbol?: string) => Error | null;
  /**
   * B7 保真：LIMIT/GTX 挂单留在簿上不立即成交（真实 Post-Only 行为）。
   * 默认 false 以保持既有用例语义；新用例应显式打开以覆盖追单/撤单生命周期。
   */
  restLimitOrders = false;

  failFlattenAttemptsRemaining = 0;
  /** 读仓调用计数：用于断言「正常周期性处理必须是纯 no-op，不得触碰账户」。 */
  getPositionsCalls = 0;
  onCreateOrderHook?: (req: CreateOrderRequest) => void;
  private orderSeq = 1;

  constructor(initialWalletUsd: number) {
    this.walletBalanceUsd = initialWalletUsd;
  }

  seedSymbol(input: {
    symbol: string;
    basePrice: number;
    trendPerBar: number;
    quoteVol24h: number;
    minNotional?: number;
    deliveryDate?: number | null;
    status?: string;
    bars: number;
    lastBarOpenSec: number;
  }): void {
    const startSec = input.lastBarOpenSec - (input.bars - 1) * FOUR_HOURS_SEC;
    const series: Kline[] = [];
    let price = input.basePrice;
    for (let i = 0; i < input.bars; i += 1) {
      const wave = 1 + input.trendPerBar + Math.sin(i * 0.35 + input.basePrice) * 0.004;
      const open = price;
      const close = Math.max(0.01, open * wave);
      const high = Math.max(open, close) * 1.006;
      const low = Math.min(open, close) * 0.994;
      const quoteVolume = input.quoteVol24h / 6;
      series.push({
        time: startSec + i * FOUR_HOURS_SEC,
        open,
        high,
        low,
        close,
        volume: quoteVolume / close,
        quoteVolume,
        closed: true,
      });
      price = close;
    }
    this.klines.set(input.symbol, series);
    this.prices.set(input.symbol, price);
    this.filters.set(input.symbol, {
      symbol: input.symbol,
      tickSize: 0.0001,
      stepSize: 0.001,
      minQty: 0.001,
      minNotional: input.minNotional ?? 5,
      quantityPrecision: 3,
      pricePrecision: 4,
      status: input.status ?? 'TRADING',
      contractType: 'PERPETUAL',
      quoteAsset: 'USDT',
      deliveryDate: input.deliveryDate ?? null,
    });
    this.tickers.push({
      symbol: input.symbol,
      quoteVolume: input.quoteVol24h,
      lastPrice: price,
    });
  }

  appendBar(barOpenSec: number): void {
    for (const [symbol, arr] of this.klines.entries()) {
      const prev = arr[arr.length - 1]!;
      const open = prev.close;
      const close = Math.max(0.01, open * 1.003);
      const next: Kline = {
        time: barOpenSec,
        open,
        high: close * 1.005,
        low: open * 0.995,
        close,
        volume: (prev.quoteVolume ?? 10_000_000) / close,
        quoteVolume: prev.quoteVolume ?? 10_000_000,
        closed: true,
      };
      arr.push(next);
      this.prices.set(symbol, close);
    }
  }

  async ping(): Promise<void> {}
  async getServerTimeMs(): Promise<number> {
    return Date.now();
  }
  async syncTime(): Promise<number> {
    return 0;
  }

  async getAllSymbolFilters(): Promise<Map<string, ExchangeSymbolFilters>> {
    return new Map(this.filters);
  }

  async getSymbolFilters(symbols: string[]): Promise<Map<string, ExchangeSymbolFilters>> {
    const out = new Map<string, ExchangeSymbolFilters>();
    for (const s of symbols) {
      const f = this.filters.get(s);
      if (f) out.set(s, f);
    }
    return out;
  }

  async get24hrTickers(): Promise<Ticker24hr[]> {
    return [...this.tickers];
  }

  async getAccount(): Promise<AccountSnapshot> {
    let unrealized = 0;
    for (const pos of this.positions.values()) {
      const mark = this.prices.get(pos.symbol) ?? pos.entryPrice;
      unrealized += (mark - pos.entryPrice) * pos.positionAmt;
    }
    return {
      totalEquityUsd: this.walletBalanceUsd + unrealized,
      walletBalanceUsd: this.walletBalanceUsd,
      availableUsd: this.walletBalanceUsd + unrealized,
      unrealizedPnlUsd: unrealized,
    };
  }

  async getPositions(symbol?: string): Promise<PositionSnapshot[]> {
    this.getPositionsCalls += 1;
    const injected = this.failGetPositionsPredicate?.(symbol);
    if (injected) throw injected;
    const out: PositionSnapshot[] = [];
    for (const pos of this.positions.values()) {
      if (symbol && pos.symbol !== symbol) continue;
      if (Math.abs(pos.positionAmt) <= 1e-12) continue;
      const mark = this.prices.get(pos.symbol) ?? pos.entryPrice;
      out.push({
        symbol: pos.symbol,
        positionAmt: pos.positionAmt,
        entryPrice: pos.entryPrice,
        markPrice: mark,
        unrealizedPnl: (mark - pos.entryPrice) * pos.positionAmt,
        liquidationPrice: null,
        leverage: this.positionLeverage.get(pos.symbol) ?? 1,
        marginType: this.positionMarginType.get(pos.symbol) ?? 'ISOLATED',
        positionSide: 'BOTH',
        updateTimeMs: Date.now(),
      });
    }
    return out;
  }

  async getOpenOrders(symbol?: string): Promise<OrderSnapshot[]> {
    const out: OrderSnapshot[] = [];
    for (const order of this.openOrders.values()) {
      if (symbol && order.symbol !== symbol) continue;
      out.push({ ...order });
    }
    return out;
  }

  async getOpenAlgoOrders(symbol?: string): Promise<OrderSnapshot[]> {
    return (await this.getOpenOrders(symbol)).filter(
      (o) => o.type === 'STOP_MARKET' || o.type === 'TAKE_PROFIT_MARKET',
    );
  }

  async getKlines(symbol: string, _interval: '1h' | '4h' | '5m', limit: number): Promise<Kline[]> {
    this.klineFetchLimits.push({ symbol, limit });
    const series = this.klines.get(symbol) ?? [];
    return series.slice(-limit).map((k) => ({ ...k }));
  }

  async getBookTicker(symbol: string): Promise<BookTicker> {
    const mid = this.prices.get(symbol) ?? 100;
    return {
      symbol,
      bidPrice: Number((mid * 0.9999).toFixed(4)),
      askPrice: Number((mid * 1.0001).toFixed(4)),
      timeMs: Date.now(),
    };
  }

  async getPremiumIndex(symbol: string): Promise<PremiumIndex> {
    return {
      symbol,
      markPrice: this.prices.get(symbol) ?? 100,
      fundingRate8h: 0.0001,
      nextFundingTimeMs: Date.now() + 3_600_000,
    };
  }

  async ensurePositionModeOneWay(): Promise<{ changed: boolean; mode: 'ONE_WAY' }> {
    return { changed: false, mode: 'ONE_WAY' };
  }

  async ensureIsolated(symbol: string): Promise<{ changed: boolean }> {
    this.isolatedCalled.add(symbol);
    return { changed: true };
  }

  async ensureLeverage(symbol: string, leverage: number): Promise<{ changed: boolean; leverage: number }> {
    this.leverageCalled.set(symbol, leverage);
    return { changed: true, leverage };
  }

  /**
   * B7 保真：reduceOnly 必须参与撮合约束。
   * 旧实现把 reduceOnly 只当快照字段透传，仿真器允许「reduceOnly 平仓单反向开仓」，
   * 这是 V-2（止损量 > 持仓）与 P0-A（超额兜底）在仿真里永远暴露不出来的根因。
   *
   * 真实币安行为：
   *  - 无持仓时 reduceOnly 单被拒（-2022）；
   *  - 方向会放大持仓时被拒（-2022）；
   *  - 数量超过持仓时按持仓量成交，不反向。
   * @returns 实际成交数量
   */
  private applyPositionFill(
    symbol: string,
    side: 'BUY' | 'SELL',
    qty: number,
    fillPrice: number,
    reduceOnly = false,
  ): number {
    const signed = side === 'BUY' ? qty : -qty;
    const prev = this.positions.get(symbol);
    const curAmt = prev?.positionAmt ?? 0;

    if (reduceOnly) {
      if (Math.abs(curAmt) <= 1e-12) {
        throw new BrokerError({
          kind: 'EXCHANGE',
          code: -2022,
          httpStatus: 400,
          message: 'ReduceOnly Order is rejected.',
        });
      }
      const reducingSide = curAmt > 0 ? -1 : 1;
      if (Math.sign(signed) !== reducingSide) {
        throw new BrokerError({
          kind: 'EXCHANGE',
          code: -2022,
          httpStatus: 400,
          message: 'ReduceOnly Order is rejected.',
        });
      }
      const closeQty = Math.min(Math.abs(curAmt), qty);
      if (closeQty <= 1e-12) return 0;
      const signedClose = Math.sign(signed) * closeQty;
      const realized =
        curAmt > 0
          ? (fillPrice - prev!.entryPrice) * closeQty
          : (prev!.entryPrice - fillPrice) * closeQty;
      this.walletBalanceUsd += realized;
      const remain = curAmt + signedClose;
      if (Math.abs(remain) <= 1e-9) {
        this.positions.delete(symbol);
      } else {
        this.positions.set(symbol, { symbol, positionAmt: remain, entryPrice: prev!.entryPrice });
      }
      return closeQty;
    }

    if (!prev || Math.abs(curAmt) <= 1e-12) {
      this.positions.set(symbol, { symbol, positionAmt: signed, entryPrice: fillPrice });
      return qty;
    }
    if (Math.sign(curAmt) === Math.sign(signed)) {
      const nextAmt = curAmt + signed;
      const nextAvg =
        (Math.abs(curAmt) * prev.entryPrice + Math.abs(signed) * fillPrice) / Math.abs(nextAmt);
      this.positions.set(symbol, { symbol, positionAmt: nextAmt, entryPrice: nextAvg });
      return qty;
    }
    const closeQty = Math.min(Math.abs(curAmt), Math.abs(signed));
    const realized =
      curAmt > 0
        ? (fillPrice - prev.entryPrice) * closeQty
        : (prev.entryPrice - fillPrice) * closeQty;
    this.walletBalanceUsd += realized;
    const remain = curAmt + signed;
    if (Math.abs(remain) <= 1e-9) {
      this.positions.delete(symbol);
    } else if (Math.sign(remain) === Math.sign(curAmt)) {
      this.positions.set(symbol, { symbol, positionAmt: remain, entryPrice: prev.entryPrice });
    } else {
      this.positions.set(symbol, { symbol, positionAmt: remain, entryPrice: fillPrice });
    }
    return qty;
  }

  async createOrder(request: CreateOrderRequest): Promise<OrderSnapshot> {
    this.onCreateOrderHook?.(request);
    if (request.clientOrderId.startsWith('tw_wf_') && this.failFlattenAttemptsRemaining > 0) {
      this.failFlattenAttemptsRemaining -= 1;
      throw new BrokerError({
        kind: 'RATE_LIMIT',
        httpStatus: 429,
        code: -1003,
        message: '429 Too Many Requests (chaos injected)',
        isUnknownOutcome: false,
      });
    }
    const unknown = this.createUnknownOutcomePredicate?.(request);
    const mid = this.prices.get(request.symbol) ?? 100;
    if (unknown) {
      if (
        this.createUnknownOutcomeAlsoFills &&
        request.type !== 'STOP_MARKET' &&
        request.type !== 'TAKE_PROFIT_MARKET'
      ) {
        const px = request.type === 'LIMIT' ? (request.price ?? mid) : mid;
        this.applyPositionFill(
          request.symbol,
          request.side,
          request.quantity ?? 0,
          px,
          Boolean(request.reduceOnly),
        );
      }
      throw unknown;
    }

    const exchangeOrderId = `sim_${this.orderSeq++}`;
    const qty = request.quantity ?? 0;

    if (request.type === 'STOP_MARKET' || request.type === 'TAKE_PROFIT_MARKET') {
      const snap: OrderSnapshot = {
        symbol: request.symbol,
        clientOrderId: request.clientOrderId,
        exchangeOrderId,
        side: request.side,
        type: request.type,
        status: 'NEW',
        origQty: qty,
        executedQty: 0,
        avgPrice: 0,
        price: 0,
        stopPrice: request.stopPrice ?? 0,
        reduceOnly: Boolean(request.reduceOnly),
        workingType: request.workingType ?? 'MARK_PRICE',
        updateTimeMs: Date.now(),
      };
      this.openOrders.set(request.clientOrderId, snap);
      this.allOrders.set(request.clientOrderId, snap);
      return { ...snap };
    }

    // B7 保真：Post-Only 挂单留在簿上，不立即成交（旧实现一律立即 FILLED，追单/撤单生命周期测不到）
    if (this.restLimitOrders && request.type === 'LIMIT') {
      const resting: OrderSnapshot = {
        symbol: request.symbol,
        clientOrderId: request.clientOrderId,
        exchangeOrderId,
        side: request.side,
        type: 'LIMIT',
        status: 'NEW',
        origQty: qty,
        executedQty: 0,
        avgPrice: 0,
        price: request.price ?? mid,
        stopPrice: 0,
        reduceOnly: Boolean(request.reduceOnly),
        workingType: null,
        updateTimeMs: Date.now(),
      };
      this.openOrders.set(request.clientOrderId, resting);
      this.allOrders.set(request.clientOrderId, resting);
      return { ...resting };
    }

    const fillPrice = request.type === 'LIMIT' ? (request.price ?? mid) : mid;
    // reduceOnly 由 applyPositionFill 参与撮合约束（可能抛 -2022 或按持仓量截断）
    const executedQty = this.applyPositionFill(
      request.symbol,
      request.side,
      qty,
      fillPrice,
      Boolean(request.reduceOnly),
    );
    const snap: OrderSnapshot = {
      symbol: request.symbol,
      clientOrderId: request.clientOrderId,
      exchangeOrderId,
      side: request.side,
      type: request.type,
      status: 'FILLED',
      origQty: qty,
      executedQty,
      avgPrice: executedQty > 0 ? fillPrice : 0,
      price: request.price ?? fillPrice,
      stopPrice: 0,
      reduceOnly: Boolean(request.reduceOnly),
      workingType: null,
      updateTimeMs: Date.now(),
    };
    this.allOrders.set(request.clientOrderId, snap);
    return { ...snap };
  }

  async queryOrder(symbol: string, clientOrderId: string): Promise<OrderSnapshot | null> {
    const injected = this.failQueryPredicate?.(symbol, clientOrderId);
    if (injected) throw injected;
    const order = this.allOrders.get(clientOrderId);
    return order ? { ...order } : null;
  }

  async cancelOrder(symbol: string, clientOrderId: string): Promise<void> {
    const injected = this.failCancelPredicate?.(symbol, clientOrderId);
    if (injected) throw injected;
    const order = this.openOrders.get(clientOrderId);
    if (!order) return;

    // B7 保真：撤单与成交竞态——请求到达时订单已全部成交，持仓必须真的变化
    if (this.cancelRaceFillsPredicate?.(symbol, clientOrderId)) {
      this.openOrders.delete(clientOrderId);
      const fillPrice = this.prices.get(symbol) ?? order.price ?? order.stopPrice ?? 100;
      const executedQty = this.applyPositionFill(
        symbol,
        order.side,
        order.origQty,
        fillPrice,
        Boolean(order.reduceOnly),
      );
      this.allOrders.set(clientOrderId, {
        ...order,
        status: 'FILLED',
        executedQty,
        avgPrice: executedQty > 0 ? fillPrice : 0,
      });
      return;
    }

    this.openOrders.delete(clientOrderId);
    this.allOrders.set(clientOrderId, { ...order, status: 'CANCELED' });
  }

  async cancelAllOpenOrders(symbol: string): Promise<void> {
    this.canceledAllFor.push(symbol);
    for (const [id, order] of [...this.openOrders.entries()]) {
      if (order.symbol === symbol) {
        this.openOrders.delete(id);
        this.allOrders.set(id, { ...order, status: 'CANCELED' });
      }
    }
  }

  async getApiRestrictions(): Promise<{ available: false; reason: string }> {
    return { available: false, reason: 'sim' };
  }
}
