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
  type IncomeRecord,
  type Kline,
  type OrderSnapshot,
  type PositionSideMode,
  type PositionSnapshot,
  type PremiumIndex,
  type Ticker24hr,
  type UserTrade,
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
  /** 只读 GET 的最大尝试次数（含首次），默认 3；写操作永不自动重试。 */
  readRetryAttempts?: number;
  /** 只读 GET 指数退避基准毫秒，默认 200ms。 */
  readRetryBaseDelayMs?: number;
  /** 测试用：可注入的 sleep，默认 setTimeout。 */
  sleepImpl?: (ms: number) => Promise<void>;
  /** 全局每分钟权重软/硬上限（默认 1800 / 2100，预留 300 给订单写） */
  rateLimitSoftWeightPerMin?: number;
  rateLimitHardWeightPerMin?: number;
}

/**
 * Binance Futures 全局请求权重滑动窗口调度器：
 *   - 软上限（默认 1800/min）：平滑退避让出权重（写请求不额外延迟，保持时效）；
 *   - 硬上限（默认 2100/min）：读写一律拦截，绝不允许写请求绕过本地预算撞 2400/min 红线；
 *   - HTTP 418：立即切换 BANNED 状态，读写一律停止（封禁期继续写只会延长封禁）。
 */
export class BinanceRequestScheduler {
  private readonly entries: Array<{ atMs: number; weight: number }> = [];
  private readonly softCap: number;
  private readonly hardCap: number;
  private serverReportedWeight = 0;
  private serverReportedAtMs = 0;
  private bannedUntilMs = 0;

  constructor(options: { softCap?: number; hardCap?: number } = {}) {
    this.softCap = options.softCap ?? 1800;
    this.hardCap = options.hardCap ?? 2100;
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - 60_000;
    while (this.entries.length > 0 && this.entries[0]!.atMs < cutoff) {
      this.entries.shift();
    }
  }

  currentUsedWeight(nowMs: number): number {
    this.prune(nowMs);
    let localSum = 0;
    for (const item of this.entries) localSum += item.weight;
    const serverValid = nowMs - this.serverReportedAtMs <= 60_000 ? this.serverReportedWeight : 0;
    return Math.max(localSum, serverValid);
  }

  state(nowMs: number): { usedWeight1m: number; state: 'OK' | 'THROTTLED' | 'BANNED' } {
    const used = this.currentUsedWeight(nowMs);
    if (nowMs < this.bannedUntilMs) return { usedWeight1m: used, state: 'BANNED' };
    if (used >= this.softCap) return { usedWeight1m: used, state: 'THROTTLED' };
    return { usedWeight1m: used, state: 'OK' };
  }

  checkBeforeSend(
    nowMs: number,
    weight: number,
    isWrite: boolean,
    isSafetyRead = false,
  ): { ok: boolean; delayMs: number; reason?: string } {
    // V-7：418/IP 封禁与权重硬限必须同时约束「写」请求。
    // 旧实现三个门禁全部带 !isWrite，下单请求在封禁期继续发出，
    // 既延长封禁，也完全绕过本地权重预算（2100/1m）。
    if (nowMs < this.bannedUntilMs) {
      return { ok: false, delayMs: 0, reason: 'HTTP_418_BANNED' };
    }
    const used = this.currentUsedWeight(nowMs);
    if (used + weight > this.hardCap) {
      return { ok: false, delayMs: 0, reason: `WEIGHT_HARD_CAP(${used}+${weight}>${this.hardCap})` };
    }
    if (!isWrite && !isSafetyRead && used + weight > this.softCap) {
      return { ok: true, delayMs: 250 };
    }
    return { ok: true, delayMs: 0 };
  }

  /**
   * 同步原子校验并立即写入 entries 占坑，防止并发 Promise.all 绕过 hardCap。
   */
  reserveWeight(
    nowMs: number,
    weight: number,
    isWrite: boolean,
    isSafetyRead = false,
  ): { ok: boolean; delayMs: number; reason?: string } {
    const budget = this.checkBeforeSend(nowMs, weight, isWrite, isSafetyRead);
    if (!budget.ok) return budget;
    this.entries.push({ atMs: nowMs, weight });
    return budget;
  }

  recordRequest(nowMs: number, weight: number): void {
    this.prune(nowMs);
    this.entries.push({ atMs: nowMs, weight });
  }

  recordServerWeight(nowMs: number, usedWeight1m: number): void {
    if (Number.isFinite(usedWeight1m) && usedWeight1m >= 0) {
      this.serverReportedWeight = usedWeight1m;
      this.serverReportedAtMs = nowMs;
    }
  }

  markBanned(nowMs: number, durationMs = 120_000): void {
    this.bannedUntilMs = Math.max(this.bannedUntilMs, nowMs + durationMs);
  }
}

export function isSafetyReadEndpoint(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  params: Record<string, ParamValue> = {},
): boolean {
  if (method !== 'GET') return false;
  if (path.endsWith('/klines')) {
    const limit = Number(params.limit ?? 500);
    return Number.isFinite(limit) && limit > 0 && limit <= 5;
  }
  return (
    path.endsWith('/account') ||
    path.endsWith('/positionRisk') ||
    path.endsWith('/openOrders') ||
    path.endsWith('/openAlgoOrders') ||
    path.endsWith('/order') ||
    path.endsWith('/algoOrder') ||
    path.endsWith('/time') ||
    path.endsWith('/ping')
  );
}

export function estimateEndpointWeight(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  params: Record<string, ParamValue> = {},
): number {
  if (path.endsWith('/allOpenOrders')) return 1;
  if (method !== 'GET') return 1;
  if (path.endsWith('/klines')) {
    const limit = Number(params.limit ?? 500);
    if (limit >= 1000) return 10;
    if (limit >= 500) return 5;
    if (limit >= 100) return 2;
    return 1;
  }
  if (path.endsWith('/ticker/24hr')) return params.symbol ? 1 : 40;
  if (path.endsWith('/premiumIndex')) return params.symbol ? 1 : 10;
  if (path.endsWith('/ticker/bookTicker')) return params.symbol ? 2 : 5;
  if (path.endsWith('/openOrders') || path.endsWith('/openAlgoOrders')) return params.symbol ? 1 : 40;
  if (path.endsWith('/positionRisk') || path.endsWith('/account')) return 5;
  if (path.endsWith('/userTrades')) return 5;
  if (path.endsWith('/income')) return 30;
  if (path.endsWith('/exchangeInfo')) return 1;
  return 1;
}

export interface RawSymbolInfo {
  symbol: string;
  pricePrecision: number;
  quantityPrecision: number;
  status: string;
  deliveryDate?: number | string | null;
  contractType?: string;
  quoteAsset?: string;
  filters: Array<Record<string, string>>;
}

/** 从 /fapi/v1/exchangeInfo 的 symbol 条目里抽出下单需要的最小规则集。 */
export function parseSymbolFilters(info: RawSymbolInfo): ExchangeSymbolFilters {
  const byType = new Map(info.filters.map((filter) => [filter.filterType, filter]));
  const price = byType.get('PRICE_FILTER');
  const lot = byType.get('LOT_SIZE');
  const notional = byType.get('MIN_NOTIONAL') ?? byType.get('NOTIONAL');
  const tickSize = Number(price?.tickSize ?? '0');
  const stepSize = Number(lot?.stepSize ?? '0');
  const minQty = Number(lot?.minQty ?? '0');
  const minNotional = Number(notional?.notional ?? notional?.minNotional ?? '0');
  return {
    symbol: info.symbol,
    tickSize,
    stepSize,
    minQty,
    minNotional,
    quantityPrecision: Number(info.quantityPrecision ?? decimalsOfText(lot?.stepSize ?? '0')),
    pricePrecision: Number(info.pricePrecision ?? decimalsOfText(price?.tickSize ?? '0')),
    status: info.status ?? 'UNKNOWN',
    deliveryDate: finiteOrNull(info.deliveryDate),
    ...(info.contractType !== undefined ? { contractType: String(info.contractType) } : {}),
    ...(info.quoteAsset !== undefined ? { quoteAsset: String(info.quoteAsset) } : {}),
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

function finiteOrNull(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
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

/** /fapi/v1/algoOrder 的响应（条件单在 2026 年起不再接受 /fapi/v1/order）。 */
export function normalizeAlgoOrder(raw: Record<string, unknown>): OrderSnapshot {
  return {
    symbol: String(raw.symbol ?? ''),
    clientOrderId: String(raw.clientAlgoId ?? ''),
    exchangeOrderId: raw.algoId === undefined ? null : String(raw.algoId),
    side: String(raw.side ?? 'BUY') === 'SELL' ? 'SELL' : 'BUY',
    type: String(raw.orderType ?? 'STOP_MARKET'),
    status: String(raw.algoStatus ?? 'NEW'),
    origQty: num(raw.quantity),
    executedQty: num(raw.actualQty),
    avgPrice: 0,
    price: num(raw.price),
    stopPrice: num(raw.triggerPrice),
    reduceOnly: Boolean(raw.reduceOnly),
    workingType: raw.workingType === undefined ? null : String(raw.workingType),
    updateTimeMs: num(raw.updateTime ?? raw.createTime, Date.now()),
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
  private readonly readRetryAttempts: number;
  private readonly readRetryBaseDelayMs: number;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly scheduler: BinanceRequestScheduler;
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
    this.readRetryAttempts = Math.max(1, Math.trunc(options.readRetryAttempts ?? 3));
    this.readRetryBaseDelayMs = Math.max(0, options.readRetryBaseDelayMs ?? 200);
    this.sleepImpl = options.sleepImpl ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.scheduler = new BinanceRequestScheduler({
      softCap: options.rateLimitSoftWeightPerMin ?? 1800,
      hardCap: options.rateLimitHardWeightPerMin ?? 2100,
    });
  }

  getRateLimitState(): { usedWeight1m: number; state: 'OK' | 'THROTTLED' | 'BANNED' } {
    return this.scheduler.state(this.now());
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

  /**
   * 测量与交易所的时钟偏差，**扣除往返延迟**：
   *   offset = serverTime − (t0 + rtt/2)
   * 直接用「收到响应后的本地时间」会把半个 RTT 算进偏差里（Testnet 实测 200–300ms，
   * 网络抖动大时可达 1s+），500ms/1000ms 的新门槛下必须做 RTT 补偿。
   */
  async measureClockOffset(): Promise<{ offsetMs: number; rttMs: number }> {
    const startedAt = this.now();
    const serverTime = await this.getServerTimeMs();
    const finishedAt = this.now();
    const rttMs = Math.max(0, finishedAt - startedAt);
    const offsetMs = Math.round(serverTime - (startedAt + rttMs / 2));
    this.timeOffsetMs = offsetMs;
    return { offsetMs, rttMs };
  }

  async syncTime(): Promise<number> {
    const { offsetMs } = await this.measureClockOffset();
    return offsetMs;
  }

  get currentTimeOffsetMs(): number {
    return this.timeOffsetMs;
  }

  /**
   * 只读 GET 允许有限重试：跨境链路偶发超时/502 时，单次失败不应直接把对账打成 DIRTY。
   * 写操作（POST/DELETE）绝不自动重试——重复下单风险由状态机（先查单）兜底。
   */
  private async request<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    params: Record<string, ParamValue> = {},
    options: { signed?: boolean; baseUrlOverride?: string } = {},
  ): Promise<T> {
    if (method !== 'GET') return this.requestOnce<T>(method, path, params, options);
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.readRetryAttempts; attempt += 1) {
      try {
        return await this.requestOnce<T>(method, path, params, options);
      } catch (error) {
        lastError = error;
        const retriable = this.isRetriableReadError(error);
        if (!retriable || attempt >= this.readRetryAttempts) break;
        if (error instanceof BrokerError && error.code === -1021) {
          // recvWindow 校验失败说明本地时钟已漂移：重签时间戳前先重新校准。
          try {
            await this.measureClockOffset();
          } catch (syncError) {
            this.logger(`[binance] -1021 后重新校时失败: ${(syncError as Error).message}`);
          }
        }
        const delayMs = this.readRetryBaseDelayMs * 2 ** (attempt - 1);
        this.logger(
          `[binance] GET ${path} 第 ${attempt}/${this.readRetryAttempts} 次失败（${(error as Error).message}），` +
            `${delayMs}ms 后重试`,
        );
        if (delayMs > 0) await this.sleepImpl(delayMs);
      }
    }
    throw lastError;
  }

  private isRetriableReadError(error: unknown): boolean {
    if (!(error instanceof BrokerError)) return false;
    if (error.code === -1021) return true;
    // HTTP 429 瞬时限频可退避重试；HTTP 418 IP 封禁绝不继续轰炸
    if (error.kind === 'RATE_LIMIT' && error.httpStatus === 429) return true;
    return error.kind === 'TIMEOUT' || error.kind === 'NETWORK' || error.kind === 'SERVER';
  }

  private async requestOnce<T>(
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

    const weight = estimateEndpointWeight(method, path, params);
    const isWrite = method !== 'GET';
    const isSafetyRead = isSafetyReadEndpoint(method, path, params);
    const budget = this.scheduler.reserveWeight(this.now(), weight, isWrite, isSafetyRead);
    if (!budget.ok) {
      throw new BrokerError({
        kind: 'RATE_LIMIT',
        httpStatus: 429,
        message: `本地权重限流拦截 ${method} ${path}: ${budget.reason ?? 'THROTTLED'}`,
        isUnknownOutcome: false,
      });
    }
    if (budget.delayMs > 0) {
      await this.sleepImpl(budget.delayMs);
    }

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
    if (usedWeight) {
      const parsedWeight = Number(usedWeight);
      // bookTicker 的官方 weight header 已知可能失真，仅在非 bookTicker 端点采信服务端上报值
      if (!path.endsWith('/ticker/bookTicker') && Number.isFinite(parsedWeight)) {
        this.scheduler.recordServerWeight(this.now(), parsedWeight);
      }
      if (parsedWeight >= 900) {
        this.logger(`[binance] 权重告警 X-MBX-USED-WEIGHT-1M=${usedWeight}`);
      }
    }

    const text = await response.text().catch(() => '');
    if (!response.ok) {
      if (response.status === 418) {
        const retryAfterSec = Number(response.headers.get('retry-after') ?? '120');
        this.scheduler.markBanned(this.now(), Math.max(60_000, (Number.isFinite(retryAfterSec) ? retryAfterSec : 120) * 1000));
      }
      throw this.mapHttpError(response.status, text);
    }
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

  /** 拉取全市场 /fapi/v1/exchangeInfo 标的过滤器。 */
  async getAllSymbolFilters(): Promise<Map<string, ExchangeSymbolFilters>> {
    return this.getSymbolFilters([]);
  }

  /** 拉取全市场 /fapi/v1/ticker/24hr（权重 40）。 */
  async get24hrTickers(): Promise<Ticker24hr[]> {
    const rows = await this.request<Array<Record<string, unknown>>>('GET', '/fapi/v1/ticker/24hr', {});
    const out: Ticker24hr[] = [];
    for (const raw of Array.isArray(rows) ? rows : []) {
      const symbol = String(raw.symbol ?? '');
      if (!symbol) continue;
      out.push({
        symbol,
        quoteVolume: num(raw.quoteVolume),
        lastPrice: num(raw.lastPrice),
        ...(raw.count !== undefined ? { count: num(raw.count) } : {}),
      });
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
      liquidationPrice: finiteOrNull(row.liquidationPrice),
      leverage: num(row.leverage, 0),
      marginType: row.marginType === undefined ? null : String(row.marginType),
      positionSide: String(row.positionSide ?? 'BOTH'),
      updateTimeMs: num(row.updateTime, 0),
    }));
  }

  async getOpenOrders(symbol?: string): Promise<OrderSnapshot[]> {
    const params: Record<string, ParamValue> = symbol ? { symbol } : {};
    const [rows, algoOrders] = await Promise.all([
      this.request<Array<Record<string, unknown>>>('GET', '/fapi/v1/openOrders', params, { signed: true }),
      this.getOpenAlgoOrders(symbol),
    ]);
    const normal = (Array.isArray(rows) ? rows : []).map(normalizeOrder);
    return [...normal, ...algoOrders];
  }

  /** 条件单（STOP_MARKET / TAKE_PROFIT_MARKET）在 /fapi/v1/openAlgoOrders 里。 */
  async getOpenAlgoOrders(symbol?: string): Promise<OrderSnapshot[]> {
    const params: Record<string, ParamValue> = symbol ? { symbol } : {};
    // 严禁将 404/-2013 静默吞成空列表，否则对账器会误判“有保护仓位裸奔”并触发强平；抛出异常让对账器安全置 DIRTY
    const rows = await this.request<Array<Record<string, unknown>>>('GET', '/fapi/v1/openAlgoOrders', params, { signed: true });
    return (Array.isArray(rows) ? rows : []).map(normalizeAlgoOrder);
  }

  async getKlines(symbol: string, interval: '1h' | '4h' | '5m', limit: number, endTimeMs?: number): Promise<Kline[]> {
    const params: Record<string, ParamValue> = { symbol, interval, limit: Math.min(1500, Math.max(1, Math.trunc(limit))) };
    if (endTimeMs !== undefined) params.endTime = Math.trunc(endTimeMs);
    const rows = await this.request<Array<Array<string | number>> | Array<Record<string, unknown>>>(
      'GET',
      '/fapi/v1/klines',
      params,
    );
    const nowMs = this.now() + this.timeOffsetMs;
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
          quoteVolume: row[7] !== undefined ? num(row[7]) : undefined,
          takerBuyVolume: row[9] !== undefined ? num(row[9]) : undefined,
          closed: closeTime <= nowMs,
        };
      }
      const record = row as Record<string, unknown>;
      const openTime = num(record.openTime ?? record.open_time);
      const rawQuoteVolume = record.quoteVolume ?? record.quote_volume;
      return {
        time: Math.floor(openTime / 1000),
        open: num(record.open),
        high: num(record.high),
        low: num(record.low),
        close: num(record.close),
        volume: num(record.volume),
        quoteVolume: rawQuoteVolume !== undefined ? num(rawQuoteVolume) : undefined,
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

  /** 批量拉取全市场最优挂单（5 权重替代 40×2=80 权重）。 */
  async getAllBookTickers(): Promise<Map<string, BookTicker>> {
    const rows = await this.request<Array<Record<string, unknown>>>('GET', '/fapi/v1/ticker/bookTicker', {});
    const map = new Map<string, BookTicker>();
    for (const raw of Array.isArray(rows) ? rows : []) {
      const symbol = String(raw.symbol ?? '');
      if (!symbol) continue;
      map.set(symbol, {
        symbol,
        bidPrice: num(raw.bidPrice),
        askPrice: num(raw.askPrice),
        timeMs: num(raw.time, this.now()),
      });
    }
    return map;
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

  /** 批量拉取全市场标记价与资金费率（10 权重替代 40×1=40 权重）。 */
  async getAllPremiumIndices(): Promise<Map<string, PremiumIndex>> {
    const rows = await this.request<Array<Record<string, unknown>>>('GET', '/fapi/v1/premiumIndex', {});
    const map = new Map<string, PremiumIndex>();
    for (const raw of Array.isArray(rows) ? rows : []) {
      const symbol = String(raw.symbol ?? '');
      if (!symbol) continue;
      const next = raw.nextFundingTime === undefined ? null : num(raw.nextFundingTime);
      map.set(symbol, {
        symbol,
        markPrice: num(raw.markPrice),
        fundingRate8h: num(raw.lastFundingRate),
        nextFundingTimeMs: next && next > 0 ? next : null,
      });
    }
    return map;
  }

  // ── 成交与资金流水（结算回填）─────────────────────────────────────────

  async getUserTrades(
    symbol: string,
    options: { startTimeMs?: number; endTimeMs?: number; limit?: number } = {},
  ): Promise<UserTrade[]> {
    const params: Record<string, ParamValue> = {
      symbol,
      limit: Math.min(1000, Math.max(1, Math.trunc(options.limit ?? 500))),
    };
    if (options.startTimeMs !== undefined) params.startTime = Math.trunc(options.startTimeMs);
    if (options.endTimeMs !== undefined) params.endTime = Math.trunc(options.endTimeMs);
    const rows = await this.request<Array<Record<string, unknown>>>('GET', '/fapi/v1/userTrades', params, { signed: true });
    return (Array.isArray(rows) ? rows : []).map((row) => ({
      symbol: String(row.symbol ?? symbol),
      tradeId: String(row.id ?? ''),
      orderId: String(row.orderId ?? ''),
      clientOrderId: String(row.clientOrderId ?? ''),
      side: String(row.side ?? 'BUY') === 'SELL' ? 'SELL' : 'BUY',
      price: num(row.price),
      qty: num(row.qty),
      quoteQty: num(row.quoteQty),
      commission: num(row.commission),
      commissionAsset: String(row.commissionAsset ?? ''),
      realizedPnl: num(row.realizedPnl),
      timeMs: num(row.time, this.now()),
      isMaker: Boolean(row.maker),
    }));
  }

  async getIncome(options: {
    symbol?: string;
    incomeType: string;
    startTimeMs: number;
    endTimeMs: number;
    limit?: number;
  }): Promise<IncomeRecord[]> {
    const params: Record<string, ParamValue> = {
      incomeType: options.incomeType,
      startTime: Math.trunc(options.startTimeMs),
      endTime: Math.trunc(options.endTimeMs),
      limit: Math.min(1000, Math.max(1, Math.trunc(options.limit ?? 1000))),
    };
    if (options.symbol) params.symbol = options.symbol;
    const rows = await this.request<Array<Record<string, unknown>>>('GET', '/fapi/v1/income', params, { signed: true });
    return (Array.isArray(rows) ? rows : []).map((row) => ({
      symbol: String(row.symbol ?? ''),
      incomeType: String(row.incomeType ?? options.incomeType),
      income: num(row.income),
      asset: String(row.asset ?? ''),
      timeMs: num(row.time, this.now()),
      tranId: String(row.tranId ?? ''),
    }));
  }

  // ── 账户模式强制 ─────────────────────────────────────────────────────

  async getPositionMode(): Promise<PositionSideMode> {
    const current = await this.request<{ dualSidePosition: boolean }>('GET', '/fapi/v1/positionSide/dual', {}, { signed: true });
    return current?.dualSidePosition === true ? 'HEDGE' : 'ONE_WAY';
  }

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
      // -4067 / -4048: 标的存在在途挂单或持仓时，Binance 会在判定 -4046 前先拒绝 marginType 变更请求；
      // 必须实查 /fapi/v2/positionRisk 确认当前确为 ISOLATED 才幂等放行，若是 CROSS 仍 fail-closed 抛出原异常。
      if (error instanceof BrokerError && (error.code === -4067 || error.code === -4048)) {
        const rows = await this.getPositions(symbol);
        const target = rows.find((row) => row.symbol === symbol);
        if (target && String(target.marginType ?? '').toUpperCase() === 'ISOLATED') {
          return { changed: false };
        }
      }
      throw error;
    }
  }

  async ensureLeverage(symbol: string, leverage: number): Promise<{ changed: boolean; leverage: number }> {
    if (leverage !== 1 && leverage !== 2) {
      throw new BrokerError({
        kind: 'EXCHANGE',
        message: `LEVERAGE_MISMATCH: ${symbol} 仅允许 1× 或 2× 逐仓，拒绝设置 ${leverage}×`,
        isUnknownOutcome: false,
      });
    }
    try {
      const raw = await this.request<{ leverage: number }>('POST', '/fapi/v1/leverage', { symbol, leverage }, { signed: true });
      const actual = num(raw?.leverage, NaN);
      if (!Number.isFinite(actual) || actual !== leverage) {
        throw new BrokerError({
          kind: 'EXCHANGE',
          message: `LEVERAGE_MISMATCH: ${symbol} 请求设置 ${leverage}×，交易所实际返回 ${String(raw?.leverage)}`,
          isUnknownOutcome: false,
        });
      }
      return { changed: false, leverage: actual };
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
    if (request.type === 'STOP_MARKET' || request.type === 'TAKE_PROFIT_MARKET') {
      return this.createAlgoOrder(request);
    }
    if (request.closePosition === true) {
      throw new BrokerError({
        kind: 'EXCHANGE',
        message: `closePosition=true 仅允许用于条件单（STOP_MARKET / TAKE_PROFIT_MARKET），禁止用于 ${request.type}`,
        isUnknownOutcome: false,
      });
    }
    if (!(request.quantity !== undefined && Number.isFinite(request.quantity) && request.quantity > 0)) {
      throw new BrokerError({
        kind: 'EXCHANGE',
        code: -1102,
        httpStatus: 400,
        message: `${request.type} 单必须提供正数 quantity`,
        isUnknownOutcome: false,
      });
    }
    const params: Record<string, ParamValue> = {
      symbol: request.symbol,
      side: request.side,
      type: request.type,
      quantity: request.quantity,
      newClientOrderId: request.clientOrderId,
      newOrderRespType: 'RESULT',
    };
    if (request.reduceOnly) params.reduceOnly = 'true';
    if (request.type === 'LIMIT') {
      if (!(request.price !== undefined && request.price > 0)) {
        throw new BrokerError({
          kind: 'EXCHANGE',
          code: -1102,
          httpStatus: 400,
          message: 'LIMIT 单缺少有效委托价',
          isUnknownOutcome: false,
        });
      }
      params.price = request.price;
      params.timeInForce = request.timeInForce ?? 'GTC';
    }
    const raw = await this.request<Record<string, unknown>>('POST', '/fapi/v1/order', params, { signed: true });
    return normalizeOrder(raw);
  }

  /**
   * 条件单专用通道：2026 起 /fapi/v1/order 不再接受 STOP_MARKET / TAKE_PROFIT_MARKET（-4120），
   * 必须使用 algoOrder（algoType=CONDITIONAL，触发价字段是 triggerPrice 而不是 stopPrice）。
   * 严格执行 closePosition=true 与 quantity / reduceOnly 的协议互斥（fail-closed）。
   */
  private async createAlgoOrder(request: CreateOrderRequest): Promise<OrderSnapshot> {
    const params: Record<string, ParamValue> = {
      symbol: request.symbol,
      side: request.side,
      algoType: 'CONDITIONAL',
      type: request.type,
      clientAlgoId: request.clientOrderId,
    };
    if (request.closePosition === true) {
      if (request.reduceOnly === true || (request.quantity !== undefined && request.quantity > 0)) {
        throw new BrokerError({
          kind: 'EXCHANGE',
          message: '条件单 closePosition=true 严禁同时传入 reduceOnly=true 或正数 quantity',
          isUnknownOutcome: false,
        });
      }
      params.closePosition = 'true';
    } else {
      if (!(request.quantity !== undefined && Number.isFinite(request.quantity) && request.quantity > 0)) {
        throw new BrokerError({
          kind: 'EXCHANGE',
          code: -1102,
          httpStatus: 400,
          message: '非 closePosition 条件单必须提供正数 quantity',
          isUnknownOutcome: false,
        });
      }
      params.quantity = request.quantity;
      if (request.reduceOnly) params.reduceOnly = 'true';
    }
    if (request.stopPrice !== undefined && request.stopPrice > 0) params.triggerPrice = request.stopPrice;
    if (request.workingType) params.workingType = request.workingType;
    if (request.priceProtect) params.priceProtect = 'true';
    const raw = await this.request<Record<string, unknown>>('POST', '/fapi/v1/algoOrder', params, { signed: true });
    return normalizeAlgoOrder(raw);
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
      if (!(error instanceof BrokerError) || error.code !== -2013) throw error;
    }
    try {
      const raw = await this.request<Record<string, unknown>>(
        'GET',
        '/fapi/v1/algoOrder',
        { clientAlgoId: clientOrderId },
        { signed: true },
      );
      // 触发后父单只留 actualOrderId：真正的成交数量与价格在普通订单里。
      // 兼容字符串/数字两种返回，且 '0' 视为未触发。
      const rawActualOrderId = raw.actualOrderId;
      const actualOrderId =
        rawActualOrderId === undefined || rawActualOrderId === null ? '' : String(rawActualOrderId).trim();
      if (actualOrderId.length > 0 && actualOrderId !== '0') {
        const actual = await this.request<Record<string, unknown>>(
          'GET',
          '/fapi/v1/order',
          { symbol, orderId: actualOrderId },
          { signed: true },
        );
        return normalizeOrder(actual);
      }
      return normalizeAlgoOrder(raw);
    } catch (error) {
      if (error instanceof BrokerError && error.code === -2013) return null;
      throw error;
    }
  }

  async cancelOrder(symbol: string, clientOrderId: string): Promise<void> {
    const results = await Promise.allSettled([
      this.request<unknown>('DELETE', '/fapi/v1/order', { symbol, origClientOrderId: clientOrderId }, { signed: true }),
      this.request<unknown>('DELETE', '/fapi/v1/algoOrder', { clientAlgoId: clientOrderId }, { signed: true }),
    ]);
    if (results.some((result) => result.status === 'fulfilled')) return;
    const errors = results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason);
    const allGone = errors.every(
      (error) => error instanceof BrokerError && (error.code === -2011 || error.code === -2013),
    );
    if (allGone) return; // 两边都说「不存在」= 已经撤掉了
    throw errors[0];
  }

  async cancelAllOpenOrders(symbol: string): Promise<void> {
    try {
      await this.request<unknown>('DELETE', '/fapi/v1/allOpenOrders', { symbol }, { signed: true });
    } catch (error) {
      if (!(error instanceof BrokerError) || error.code !== -2011) throw error;
    }
    const algoOrders = await this.getOpenAlgoOrders(symbol);
    for (const order of algoOrders) {
      await this.cancelOrder(symbol, order.clientOrderId).catch(() => {});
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

