/**
 * BrokerAdapter 统一接口（契约 §二）。执行引擎只依赖这个接口，
 * 因此同一套状态机既能跑 Binance 真实/测试网，也能跑混沌测试里的本地仿真。
 */
import type { Candle } from '../../../chan-market/lib/market-types.ts';

export type OrderSide = 'BUY' | 'SELL';
export type OrderType = 'MARKET' | 'LIMIT' | 'STOP_MARKET' | 'TAKE_PROFIT_MARKET';
export type WorkingType = 'MARK_PRICE' | 'CONTRACT_PRICE';
export type PositionSideMode = 'ONE_WAY' | 'HEDGE';

/** K 线：字段与 work/chan-market lib 的 Candle 结构兼容，可直接喂给 analyze()。 */
export interface Kline {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quoteVolume?: number;
  takerBuyVolume?: number;
  closed: boolean;
}

export function toCandle(kline: Kline): Candle {
  return {
    time: kline.time,
    open: kline.open,
    high: kline.high,
    low: kline.low,
    close: kline.close,
    volume: kline.volume,
    closed: kline.closed,
  };
}

export interface ExchangeSymbolFilters {
  symbol: string;
  tickSize: number;
  stepSize: number;
  minQty: number;
  minNotional: number;
  quantityPrecision: number;
  pricePrecision: number;
  status: string;
  deliveryDate?: number | null;
  contractType?: string;
  quoteAsset?: string;
}

export interface Ticker24hr {
  symbol: string;
  quoteVolume: number;
  lastPrice: number;
  count?: number;
}

export interface BookTicker {
  symbol: string;
  bidPrice: number;
  askPrice: number;
  timeMs: number;
}

export interface PremiumIndex {
  symbol: string;
  markPrice: number;
  /** 每 8 小时资金费率（小数，0.0001 = 1bp/8h） */
  fundingRate8h: number;
  nextFundingTimeMs: number | null;
}

export interface AccountSnapshot {
  totalEquityUsd: number;
  walletBalanceUsd: number;
  availableUsd: number;
  unrealizedPnlUsd: number;
  raw?: unknown;
}

export interface PositionSnapshot {
  symbol: string;
  positionAmt: number;
  entryPrice: number;
  markPrice: number;
  unrealizedPnl: number;
  /** 强平价；部分仿真环境不返回，保持 null 而不是 0。 */
  liquidationPrice?: number | null;
  leverage: number;
  marginType: string | null;
  positionSide: string;
  updateTimeMs: number;
}

export interface OrderSnapshot {
  symbol: string;
  clientOrderId: string;
  exchangeOrderId: string | null;
  side: OrderSide;
  type: string;
  status: string;
  origQty: number;
  executedQty: number;
  avgPrice: number;
  price: number;
  stopPrice: number;
  reduceOnly: boolean;
  workingType: string | null;
  updateTimeMs: number;
  raw?: unknown;
}

/** /fapi/v1/userTrades 一条成交记录（只保留结算需要的字段）。 */
export interface UserTrade {
  symbol: string;
  tradeId: string;
  orderId: string;
  clientOrderId: string;
  side: OrderSide;
  price: number;
  qty: number;
  quoteQty: number;
  /** 该笔成交的手续费（单位见 commissionAsset） */
  commission: number;
  commissionAsset: string;
  /** 平仓腿才有非零值；开仓腿恒为 0 */
  realizedPnl: number;
  timeMs: number;
  isMaker: boolean;
}

/** /fapi/v1/income 一条资金流水（FUNDING_FEE 等）。 */
export interface IncomeRecord {
  symbol: string;
  incomeType: string;
  /** 正数=收入，负数=支出（资金费付出时为负） */
  income: number;
  asset: string;
  timeMs: number;
  tranId: string;
}

export type TimeInForce = 'GTC' | 'GTX' | 'IOC' | 'FOK';

export interface CreateOrderRequest {
  symbol: string;
  side: OrderSide;
  type: OrderType;
  /** 非 closePosition=true 时必须为正数；closePosition=true 时严禁同时传入正数 quantity。 */
  quantity?: number;
  clientOrderId: string;
  reduceOnly?: boolean;
  /** 仅限条件单（STOP_MARKET / TAKE_PROFIT_MARKET）使用，与 quantity / reduceOnly 互斥。 */
  closePosition?: boolean;
  /** LIMIT 单的有效期策略，默认 GTC；Post-Only 追单使用 GTX。 */
  timeInForce?: TimeInForce;
  /** LIMIT 单的委托价 */
  price?: number;
  stopPrice?: number;
  workingType?: WorkingType;
  priceProtect?: boolean;
}

export type BrokerErrorKind =
  | 'TIMEOUT'
  | 'NETWORK'
  | 'RATE_LIMIT'
  | 'SERVER'
  | 'AUTH'
  | 'EXCHANGE'
  | 'PARSE'
  | 'UNKNOWN';

export class BrokerError extends Error {
  readonly kind: BrokerErrorKind;
  readonly httpStatus: number | null;
  readonly code: number | null;
  readonly body: string | null;
  /**
   * true 表示「请求已发出但结果未知」（超时 / 连接中断 / 5xx）。
   * 这类错误绝不允许直接重试下单，必须先按 clientOrderId 查单。
   */
  readonly isUnknownOutcome: boolean;

  constructor(input: {
    kind: BrokerErrorKind;
    message: string;
    httpStatus?: number | null;
    code?: number | null;
    body?: string | null;
    isUnknownOutcome?: boolean;
  }) {
    super(input.message);
    this.name = 'BrokerError';
    this.kind = input.kind;
    this.httpStatus = input.httpStatus ?? null;
    this.code = input.code ?? null;
    this.body = input.body ?? null;
    this.isUnknownOutcome = input.isUnknownOutcome ?? (input.kind === 'TIMEOUT' || input.kind === 'NETWORK' || input.kind === 'SERVER');
  }
}

export function isUnknownOutcomeError(error: unknown): boolean {
  return error instanceof BrokerError && error.isUnknownOutcome;
}

export interface BrokerAdapter {
  readonly name: string;
  readonly mode: 'PAPER' | 'LIVE';
  /** 当前校准后的本地与交易所时钟偏移（毫秒，正数表示本地慢；可选） */
  readonly currentTimeOffsetMs?: number;

  ping(): Promise<void>;
  getServerTimeMs(): Promise<number>;
  /** 校准本地与交易所的时钟偏移（毫秒，正数表示本地慢） */
  syncTime(): Promise<number>;
  getSymbolFilters(symbols: string[]): Promise<Map<string, ExchangeSymbolFilters>>;
  /** 拉取全市场 /fapi/v1/exchangeInfo 过滤器（宽池扫描用，可选） */
  getAllSymbolFilters?(): Promise<Map<string, ExchangeSymbolFilters>>;
  /** 拉取全市场 /fapi/v1/ticker/24hr 24 小时行情（宽池扫描用，可选） */
  get24hrTickers?(): Promise<Ticker24hr[]>;
  getAccount(): Promise<AccountSnapshot>;
  getPositions(symbol?: string): Promise<PositionSnapshot[]>;
  getOpenOrders(symbol?: string): Promise<OrderSnapshot[]>;
  /** 仅拉取条件单 /fapi/v1/openAlgoOrders（可选） */
  getOpenAlgoOrders?(symbol?: string): Promise<OrderSnapshot[]>;
  getKlines(symbol: string, interval: '1h' | '4h' | '5m', limit: number, endTimeMs?: number): Promise<Kline[]>;
  getBookTicker(symbol: string): Promise<BookTicker>;
  getPremiumIndex(symbol: string): Promise<PremiumIndex>;
  /** 批量拉取全市场最优挂单（5 权重替代 40×2=80 权重，可选） */
  getAllBookTickers?(): Promise<Map<string, BookTicker>>;
  /** 批量拉取全市场标记价与资金费率（10 权重替代 40×1=40 权重，可选） */
  getAllPremiumIndices?(): Promise<Map<string, PremiumIndex>>;
  /** 当前限频权重状态快照（用于健康视图与限流告警，可选） */
  getRateLimitState?(): { usedWeight1m: number; state: 'OK' | 'THROTTLED' | 'BANNED' };

  /** 只读查询当前持仓模式；读取失败时抛出。preflight 用（不改交易所设置）。 */
  getPositionMode?(): Promise<PositionSideMode>;
  /** 逐笔成交查询（真实手续费 / 平仓腿 realizedPnl 的唯一来源）。 */
  getUserTrades?(
    symbol: string,
    options?: { startTimeMs?: number; endTimeMs?: number; limit?: number },
  ): Promise<UserTrade[]>;
  /** 资金流水查询（FUNDING_FEE 回填）。 */
  getIncome?(options: {
    symbol?: string;
    incomeType: string;
    startTimeMs: number;
    endTimeMs: number;
    limit?: number;
  }): Promise<IncomeRecord[]>;

  /** 强制逐仓 + 1× + 单向持仓；返回是否需要变更。 */
  ensurePositionModeOneWay(): Promise<{ changed: boolean; mode: PositionSideMode }>;
  ensureIsolated(symbol: string): Promise<{ changed: boolean }>;
  ensureLeverage(symbol: string, leverage: number): Promise<{ changed: boolean; leverage: number }>;

  createOrder(request: CreateOrderRequest): Promise<OrderSnapshot>;
  queryOrder(symbol: string, clientOrderId: string): Promise<OrderSnapshot | null>;
  cancelOrder(symbol: string, clientOrderId: string): Promise<void>;
  cancelAllOpenOrders(symbol: string): Promise<void>;

  /** 提现权限等 API Key 范围探测（部分环境不可用，返回值需允许 unknown）。 */
  getApiRestrictions(): Promise<
    | { available: true; enableWithdrawals: boolean | null; enableFutures: boolean | null; raw: unknown }
    | { available: false; reason: string }
  >;
}
