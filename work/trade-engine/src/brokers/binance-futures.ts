/**
 * Binance USD-M Futures Broker（契约 §一 实盘通道 / §四 4.2）。
 *
 * 为什么自己签名而不是套一层 SDK：
 *   1. 契约要求「超时必先查单、严禁盲目重试」。要做对这件事，必须能精确判断
 *      「请求是否已经到达交易所」——只有自己控制 HTTP 才拿得到这个信号。
 *   2. clientOrderId（幂等键）、workingType=MARK_PRICE、reduceOnly、priceProtect
 *      这些字段必须在一条请求里精确送达，多一层映射就多一处静默漂移。
 *   3. 混沌测试需要对 HTTP 层注入 429/502/ETIMEDOUT，原生 fetch 是最好注入的位置。
 *
 * 所有写操作都不自动重试：重试决策属于状态机（先查单，再决定）。
 */
import crypto from 'node:crypto';

import {
  BrokerError,
  type AccountSnapshot,
  type BookTicker,
  type BrokerAdapter,
  type CreateOrderRequest,
  type ExchangeSymbolFilters,
  type Kline,
  type OrderSnapshot,
  type PositionSideMode,
  type PositionSnapshot,
  type PremiumIndex,
  type WorkingType,
} from './types.ts';

type ParamValue = string | number | boolean;

export interface BinanceFuturesOptions {
  apiKey: string;
  apiSecret: string;
  baseUrl: string;
  mode: 'PAPER' | 'LIVE';
  timeoutMs?: number;
  recvWindow?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  logger?: (line: string) => void;
  /** /sapi 提现权限探测的宿主（fapi 与 sapi 不同域） */
  restrictionsBaseUrl?: string;
}

export interface RawSymbolInfo {
  symbol: string;
  pricePrecision: number;
  quantityPrecision: number;
  status: string;
  filters: Array<Record<string, string>>;
}

/** 从 /fapi/v1/exchangeInfo 的 symbol 条目里抽出下单需要的最小规则集。 */
export function parseSymbolFilters(info: RawSymbolInfo): ExchangeSymbolFilters {
  const byType = new Map(info.filters.map((filter) => [filter.filterType, filter]));
  const price = byType.get('PRICE_FILTER');
  const lot = byType.get('LOT_SIZE');
  const notional = byType.get('MIN_NOTIONAL');
  const tickSize = Number(price?.tickSize ?? '0');
  const stepSize = Number(lot?.stepSize ?? '0');
  const minQty = Number(lot?.minQty ?? '0');
  const minNotional = Number(notional?.notional ?? '0');
  return {
    symbol: info.symbol,
    tickSize,
    stepSize,
    minQty,
    minNotional,
    quantityPrecision: Number(info.quantityPrecision ?? decimalsOfText(lot?.stepSize ?? '0')),
    pricePrecision: Number(info.pricePrecision ?? decimalsOfText(price?.tickSize ?? '0')),
    status: info.status ?? 'UNKNOWN',
  };
}

function decimalsOfText(text: string): number {
  const dot = text.indexOf('.');
  return dot < 0 ? 0 : text.replace(/0+$/, '').length - dot - 1 >= 0 ? text.length - dot - 1 : 0;
}

function num(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function normalizeOrder(raw: Record<string, unknown>): OrderSnapshot {
  return {
    symbol: String(raw.symbol ?? ''),
    clientOrderId: String(raw.clientOrderId ?? ''),
    exchangeOrderId: raw.orderId === undefined ? null : String(raw.orderId),
    side: String(raw.side ?? 'BUY') === 'SELL' ? 'SELL' : 'BUY',
    type: String(raw.type ?? 'MARKET'),
    status: String(raw.status ?? 'NEW'),
    origQty: num(raw.origQty),
    executedQty: num(raw.executedQty ?? raw.cumQty),
    avgPrice: num(raw.avgPrice ?? (num(raw.executedQty) > 0 ? num(raw.avgPrice) : 0)),
    price: num(raw.price),
    stopPrice: num(raw.stopPrice),
    reduceOnly: Boolean(raw.reduceOnly),
    workingType: raw.workingType === undefined ? null : String(raw.workingType),
    updateTimeMs: num(raw.updateTime ?? raw.time, Date.now()),
    raw,
  };
}

export class BinanceFuturesBroker implements BrokerAdapter {
  readonly name = 'binance-usdm-futures';
  readonly mode: 'PAPER' | 'LIVE';

  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly baseUrl: string;
  private readonly restrictionsBaseUrl: string;
  private readonly timeoutMs: number;
  private readonly recvWindow: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly logger: (line: string) => void;
  private timeOffsetMs = 0;

  constructor(options: BinanceFuturesOptions) {
    this.apiKey = options.apiKey;
    this.apiSecret = options.apiSecret;
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.restrictionsBaseUrl = (options.restrictionsBaseUrl ?? (options.mode === 'LIVE' ? 'https://api.binance.com' : this.baseUrl)).replace(
      /\/+$/,
      '',
    );
    this.mode = options.mode;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.recvWindow = options.recvWindow ?? 5000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger ?? (() => {});
  }

  get baseHost(): string {
    return this.baseUrl;
  }

  // ── HTTP 基础设施 ────────────────────────────────────────────────────

  private buildQuery(params: Record<string, ParamValue>): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null) continue;
      search.append(key, String(value));
    }
    return search.toString();
  }

  sign(query: string): string {
    return crypto.createHmac('sha256', this.apiSecret).update(query).digest('hex');
  }

  async syncTime(): Promise<number> {
    const serverTime = await this.getServerTimeMs();
    this.timeOffsetMs = serverTime - this.now();
    return this.timeOffsetMs;
  }

  get currentTimeOffsetMs(): number {
    return this.timeOffsetMs;
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    params: Record<string, ParamValue> = {},
    options: { signed?: boolean; baseUrlOverride?: string } = {},
  ): Promise<T> {
    const signed = options.signed ?? false;
    const payload: Record<string, ParamValue> = { ...params };
    if (signed) {
      payload.timestamp = this.now() + this.timeOffsetMs;
      payload.recvWindow = this.recvWindow;
    }
    let query = this.buildQuery(payload);
    if (signed) query = `${query}&signature=${this.sign(query)}`;

    const base = (options.baseUrlOverride ?? this.baseUrl).replace(/\/+$/, '');
    const url = `${base}${path}${query ? `?${query}` : ''}`;
    const headers: Record<string, string> = { 'X-MBX-APIKEY': this.apiKey };

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw this.mapTransportError(error);
    }

    const usedWeight = response.headers.get('x-mbx-used-weight-1m');
    if (usedWeight && Number(usedWeight) >= 900) {
      this.logger(`[binance] 权重告警 X-MBX-USED-WEIGHT-1M=${usedWeight}`);
    }

    const text = await response.text().catch(() => '');
    if (!response.ok) throw this.mapHttpError(response.status, text);
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch (error) {
      throw new BrokerError({
        kind: 'PARSE',
        message: `响应不是合法 JSON: ${(error as Error).message}`,
        httpStatus: response.status,
        body: text.slice(0, 500),
        isUnknownOutcome: false,
      });
    }
  }

  private mapTransportError(error: unknown): BrokerError {
    if (error instanceof BrokerError) return error;
    const name = (error as Error)?.name ?? '';
    const message = (error as Error)?.message ?? String(error);
    if (name === 'AbortError' || name === 'TimeoutError' || /timeout|aborted/i.test(message)) {
      return new BrokerError({ kind: 'TIMEOUT', message: `请求超时: ${message}`, isUnknownOutcome: true });
    }
    return new BrokerError({ kind: 'NETWORK', message: `网络错误: ${message}`, isUnknownOutcome: true });
  }

  private mapHttpError(status: number, text: string): BrokerError {
    let code: number | null = null;
    let message = text.slice(0, 500);
    try {
      const parsed = JSON.parse(text) as { code?: number; msg?: string };
      code = typeof parsed.code === 'number' ? parsed.code : null;
      if (parsed.msg) message = parsed.msg;
    } catch {
      /* 非 JSON 错误体，保留原文 */
    }
    if (status === 429) {
      return new BrokerError({ kind: 'RATE_LIMIT', message: `限频 429: ${message}`, httpStatus: status, code, body: text, isUnknownOutcome: false });
    }
    if (status === 418) {
      return new BrokerError({ kind: 'RATE_LIMIT', message: `IP 被封 418: ${message}`, httpStatus: status, code, body: text, isUnknownOutcome: false });
    }
    if (status === 401 || status === 403 || code === -2014 || code === -2015) {
      return new BrokerError({ kind: 'AUTH', message: `鉴权失败 ${status}: ${message}`, httpStatus: status, code, body: text, isUnknownOutcome: false });
    }
    if (status >= 500) {
      return new BrokerError({ kind: 'SERVER', message: `交易所 5xx ${status}: ${message}`, httpStatus: status, code, body: text, isUnknownOutcome: true });
    }
    return new BrokerError({ kind: 'EXCHANGE', message: `交易所拒绝 ${status}: ${message}`, httpStatus: status, code, body: text, isUnknownOutcome: false });
  }

  // ── 行情 / 账户 ──────────────────────────────────────────────────────

  async ping(): Promise<void> {
    await this.request<unknown>('GET', '/fapi/v1/ping');
  }

  async getServerTimeMs(): Promise<number> {
    const result = await this.request<{ serverTime: number }>('GET', '/fapi/v1/time');
    return Number(result.serverTime);
  }

  async getSymbolFilters(symbols: string[]): Promise<Map<string, ExchangeSymbolFilters>> {
    const info = await this.request<{ symbols: RawSymbolInfo[] }>('GET', '/fapi/v1/exchangeInfo');
    const wanted = new Set(symbols);
    const out = new Map<string, ExchangeSymbolFilters>();
    for (const item of info.symbols ?? []) {
      if (wanted.size > 0 && !wanted.has(item.symbol)) continue;
      out.set(item.symbol, parseSymbolFilters(item));
    }
    if (wanted.size > 0) {
      const missing = symbols.filter((symbol) => !out.has(symbol));
      if (missing.length > 0) {
        throw new BrokerError({
          kind: 'EXCHANGE',
          message: `exchangeInfo 未返回这些标的: ${missing.join(',')}`,
          isUnknownOutcome: false,
        });
      }
    }
    return out;
  }

  async getAccount(): Promise<AccountSnapshot> {
    // v3 优先，老测试网可能只有 v2
    let raw: Record<string, unknown>;
    try {
      raw = await this.request<Record<string, unknown>>('GET', '/fapi/v3/account', {}, { signed: true });
    } catch (error) {
      if (error instanceof BrokerError && error.httpStatus === 404) {
        raw = await this.request<Record<string, unknown>>('GET', '/fapi/v2/account', {}, { signed: true });
      } else {
        throw error;
      }
    }
    const wallet = num(raw.totalWalletBalance ?? raw.availableBalance);
    const unrealized = num(raw.totalUnrealizedProfit);
    return {
      totalEquityUsd: num(raw.totalMarginBalance, wallet + unrealized),
      walletBalanceUsd: wallet,
      availableUsd: num(raw.availableBalance),
      unrealizedPnlUsd: unrealized,
      raw,
    };
  }

  async getPositions(symbol?: string): Promise<PositionSnapshot[]> {
    const params: Record<string, ParamValue> = symbol ? { symbol } : {};
    const rows = await this.request<Array<Record<string, unknown>>>('GET', '/fapi/v2/positionRisk', params, { signed: true });
    return (Array.isArray(rows) ? rows : []).map((row) => ({
      symbol: String(row.symbol ?? ''),
      positionAmt: num(row.positionAmt),
      entryPrice: num(row.entryPrice),
      markPrice: num(row.markPrice),
      unrealizedPnl: num(row.unRealizedProfit ?? row.unrealizedProfit),
      leverage: num(row.leverage, 0),
      marginType: row.marginType === undefined ? null : String(row.marginType),
      positionSide: String(row.positionSide ?? 'BOTH'),
      updateTimeMs: num(row.updateTime, 0),
    }));
  }

  async getOpenOrders(symbol?: string): Promise<OrderSnapshot[]> {
    const params: Record<string, ParamValue> = symbol ? { symbol } : {};
    const rows = await this.request<Array<Record<string, unknown>>>('GET', '/fapi/v1/openOrders', params, { signed: true });
    return (Array.isArray(rows) ? rows : []).map(normalizeOrder);
  }

  async getKlines(symbol: string, interval: '1h' | '4h' | '5m', limit: number, endTimeMs?: number): Promise<Kline[]> {
    const params: Record<string, ParamValue> = { symbol, interval, limit: Math.min(1500, Math.max(1, Math.trunc(limit))) };
    if (endTimeMs !== undefined) params.endTime = Math.trunc(endTimeMs);
    const rows = await this.request<Array<Array<string | number>> | Array<Record<string, unknown>>>(
      'GET',
      '/fapi/v1/klines',
      params,
    );
    const nowMs = this.now();
    return (rows ?? []).map((row) => {
      if (Array.isArray(row)) {
        const closeTime = num(row[6]);
        return {
          time: Math.floor(num(row[0]) / 1000),
          open: num(row[1]),
          high: num(row[2]),
          low: num(row[3]),
          close: num(row[4]),
          volume: num(row[5]),
          closed: closeTime <= nowMs,
        };
      }
      const record = row as Record<string, unknown>;
      const openTime = num(record.openTime ?? record.open_time);
      return {
        time: Math.floor(openTime / 1000),
        open: num(record.open),
        high: num(record.high),
        low: num(record.low),
        close: num(record.close),
        volume: num(record.volume),
        closed: num(record.closeTime ?? openTime + 3_600_000) <= nowMs,
      };
    });
  }

  async getBookTicker(symbol: string): Promise<BookTicker> {
    const raw = await this.request<Record<string, unknown>>('GET', '/fapi/v1/ticker/bookTicker', { symbol });
    return {
      symbol: String(raw.symbol ?? symbol),
      bidPrice: num(raw.bidPrice),
      askPrice: num(raw.askPrice),
      timeMs: num(raw.time, this.now()),
    };
  }

  async getPremiumIndex(symbol: string): Promise<PremiumIndex> {
    const raw = await this.request<Record<string, unknown>>('GET', '/fapi/v1/premiumIndex', { symbol });
    const next = raw.nextFundingTime === undefined ? null : num(raw.nextFundingTime);
    return {
      symbol: String(raw.symbol ?? symbol),
      markPrice: num(raw.markPrice),
      fundingRate8h: num(raw.lastFundingRate),
      nextFundingTimeMs: next && next > 0 ? next : null,
    };
  }

  // ── 账户模式强制 ─────────────────────────────────────────────────────

  async ensurePositionModeOneWay(): Promise<{ changed: boolean; mode: PositionSideMode }> {
    const current = await this.request<{ dualSidePosition: boolean }>('GET', '/fapi/v1/positionSide/dual', {}, { signed: true });
    if (current?.dualSidePosition === false) return { changed: false, mode: 'ONE_WAY' };
    await this.request<unknown>('POST', '/fapi/v1/positionSide/dual', { dualSidePosition: 'false' }, { signed: true });
    return { changed: true, mode: 'ONE_WAY' };
  }

  async ensureIsolated(symbol: string): Promise<{ changed: boolean }> {
    try {
      await this.request<unknown>('POST', '/fapi/v1/marginType', { symbol, marginType: 'ISOLATED' }, { signed: true });
      return { changed: true };
    } catch (error) {
      // -4046: No need to change margin type（已经是逐仓）
      if (error instanceof BrokerError && error.code === -4046) return { changed: false };
      throw error;
    }
  }

  async ensureLeverage(symbol: string, leverage: number): Promise<{ changed: boolean; leverage: number }> {
    try {
      const raw = await this.request<{ leverage: number }>('POST', '/fapi/v1/leverage', { symbol, leverage }, { signed: true });
      return { changed: num(raw?.leverage, leverage) !== leverage, leverage: num(raw?.leverage, leverage) };
    } catch (error) {
      if (error instanceof BrokerError && error.code === -4028) {
        throw new BrokerError({
          kind: 'EXCHANGE',
          message: `${symbol} 交易所允许的杠杆范围不包含 ${leverage}×`,
          code: error.code,
          isUnknownOutcome: false,
        });
      }
      throw error;
    }
  }

  // ── 下单 / 查单 / 撤单 ───────────────────────────────────────────────

  async createOrder(request: CreateOrderRequest): Promise<OrderSnapshot> {
    const params: Record<string, ParamValue> = {
      symbol: request.symbol,
      side: request.side,
      type: request.type,
      quantity: request.quantity,
      newClientOrderId: request.clientOrderId,
      newOrderRespType: 'RESULT',
    };
    if (request.reduceOnly) params.reduceOnly = 'true';
    if (request.stopPrice !== undefined) params.stopPrice = request.stopPrice;
    if (request.workingType) params.workingType = request.workingType;
    if (request.priceProtect) params.priceProtect = 'true';
    const raw = await this.request<Record<string, unknown>>('POST', '/fapi/v1/order', params, { signed: true });
    return normalizeOrder(raw);
  }

  async queryOrder(symbol: string, clientOrderId: string): Promise<OrderSnapshot | null> {
    try {
      const raw = await this.request<Record<string, unknown>>(
        'GET',
        '/fapi/v1/order',
        { symbol, origClientOrderId: clientOrderId },
        { signed: true },
      );
      return normalizeOrder(raw);
    } catch (error) {
      if (error instanceof BrokerError && error.code === -2013) return null;
      throw error;
    }
  }

  async cancelOrder(symbol: string, clientOrderId: string): Promise<void> {
    try {
      await this.request<unknown>('DELETE', '/fapi/v1/order', { symbol, origClientOrderId: clientOrderId }, { signed: true });
    } catch (error) {
      if (error instanceof BrokerError && error.code === -2011) return; // Unknown order sent → 已不存在
      throw error;
    }
  }

  async cancelAllOpenOrders(symbol: string): Promise<void> {
    try {
      await this.request<unknown>('DELETE', '/fapi/v1/allOpenOrders', { symbol }, { signed: true });
    } catch (error) {
      if (error instanceof BrokerError && error.code === -2011) return;
      throw error;
    }
  }

  // ── 权限探测 ─────────────────────────────────────────────────────────

  async getApiRestrictions(): Promise<
    | { available: true; enableWithdrawals: boolean | null; enableFutures: boolean | null; raw: unknown }
    | { available: false; reason: string }
  > {
    try {
      const raw = await this.request<Record<string, unknown>>(
        'GET',
        '/sapi/v1/account/apiRestrictions',
        {},
        { signed: true, baseUrlOverride: this.restrictionsBaseUrl },
      );
      return {
        available: true,
        enableWithdrawals: typeof raw?.enableWithdrawals === 'boolean' ? raw.enableWithdrawals : null,
        enableFutures: typeof raw?.enableFutures === 'boolean' ? raw.enableFutures : null,
        raw,
      };
    } catch (error) {
      const detail = error instanceof BrokerError ? `${error.kind}/${error.httpStatus ?? '-'}/${error.code ?? '-'}: ${error.message}` : String(error);
      return { available: false, reason: `当前环境不可用 /sapi/v1/account/apiRestrictions（${detail}）` };
    }
  }
}

export const WORKING_TYPE_MARK: WorkingType = 'MARK_PRICE';

