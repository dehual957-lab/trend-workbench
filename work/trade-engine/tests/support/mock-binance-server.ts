/**
 * 本地 Binance USD-M Futures 仿真服务 + OpenAI 兼容 AI 仿真（测试专用）。
 *
 * 目的：让守护进程以**真实子进程 + 真实 HTTP + 真实 HMAC 签名**跑混沌测试，
 * 而不是在进程内 mock 掉网络层——后者测不出「超时先查单」「重复下单」这类问题。
 *
 * 实现的端点足够覆盖本项目用到的全部路径：
 *   /fapi/v1/ping|time|exchangeInfo|ticker/bookTicker|premiumIndex|klines
 *   /fapi/v2/account|positionRisk|openOrders|order(POST/GET/DELETE)|allOpenOrders
 *   /fapi/v1/positionSide/dual|marginType|leverage
 *   /sapi/v1/account/apiRestrictions  （故意 404，模拟 testnet 不可用）
 *   /v1/chat/completions              （DeepSeek 兼容 mock）
 *   /__state /__config /__wait /__reset（测试控制面）
 */
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockSymbolConfig {
  symbol: string;
  tickSize: number;
  stepSize: number;
  minQty: number;
  minNotional: number;
  pricePrecision: number;
  quantityPrecision: number;
  basePrice: number;
}

export interface MockOrder {
  orderId: number;
  clientOrderId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  type: string;
  status: 'NEW' | 'PARTIALLY_FILLED' | 'FILLED' | 'CANCELED' | 'REJECTED' | 'EXPIRED';
  origQty: number;
  executedQty: number;
  avgPrice: number;
  price: number;
  stopPrice: number;
  reduceOnly: boolean;
  workingType: string | null;
  updateTime: number;
  createdAtMs: number;
  filledAtMs: number | null;
}

export interface MockFault {
  kind: 'http429' | 'http502' | 'http502-after' | 'timeout' | 'network' | 'delay';
  remaining: number;
  delayMs?: number;
}

export interface MockConfig {
  markPrice: Record<string, number>;
  /** 入场 MARKET 单响应延迟（毫秒）：用于「发包后 50ms 强杀」用例 */
  holdEntryResponseMs: number;
  /** 部分成交比例（0-1）；1 表示全部成交 */
  fillFraction: number;
  faults: Record<string, MockFault>;
  /** 是否校验 HMAC 签名 */
  verifySignature: boolean;
  /** /fapi/v1/time 的时钟偏移（毫秒），用于验证 preflight 的时钟偏差检测 */
  timeOffsetMs: number;
  /** /sapi/v1/account/apiRestrictions 的返回值；null = 404（模拟 testnet 不可用） */
  apiRestrictions: { enableWithdrawals: boolean; enableFutures: boolean } | null;
  aiResponse:
    | { kind: 'json'; body: Record<string, unknown> }
    | { kind: 'plan-echo' }
    | { kind: 'raw'; text: string }
    | { kind: 'http500' }
    | { kind: 'timeout' }
    | { kind: 'delay'; delayMs: number; body: Record<string, unknown> };
}

export interface MockPosition {
  symbol: string;
  positionAmt: number;
  entryPrice: number;
  markPrice: number;
  leverage: number;
  marginType: string;
}

export interface MockState {
  orders: MockOrder[];
  positions: MockPosition[];
  account: { wallet: number; equity: number };
  counters: {
    totalRequests: number;
    orderRequests: number;
    marketOrderRequests: number;
    duplicateClientOrderId: number;
    rejected: number;
    reversed: number;
    aiRequests: number;
  };
  config: MockConfig;
  positionModeDual: boolean;
  leverage: Record<string, number>;
  marginType: Record<string, string>;
}

export const DEFAULT_SYMBOLS: MockSymbolConfig[] = [
  { symbol: 'ETHUSDT', tickSize: 0.01, stepSize: 0.001, minQty: 0.001, minNotional: 20, pricePrecision: 2, quantityPrecision: 3, basePrice: 3158.98 },
  { symbol: 'SOLUSDT', tickSize: 0.01, stepSize: 0.01, minQty: 0.01, minNotional: 5, pricePrecision: 2, quantityPrecision: 2, basePrice: 158.42 },
];

const INTERVAL_MS: Record<string, number> = { '5m': 300_000, '1h': 3_600_000, '4h': 14_400_000 };
/** 固定的确定性行情序列长度：末尾那根即「最新已收盘」 */
const SERIES_LENGTH = 1000;

/**
 * 确定性「趋势 + 波动」序列（phase=12 校准）：
 * 最新已收盘那根 K 线上能形成工作台 forecast 的已确认方向计划（bias 偏多、
 * 收盘触发确认），因此「扫描 → forecast 计划 → 风控 → 下单 → 保护单」可稳定复现。
 */
export const MOCK_PHASE = 10.5;

export function syntheticCloses(count: number, base: number, phase = MOCK_PHASE): number[] {
  const out: number[] = [];
  for (let index = 0; index < count; index += 1) {
    // 末根锚定在 base×1.099，向前回溯形成上行趋势；保证测试里的固定价位（约 3472）仍有效，
    // 同时在最新已收盘 K 线上形成已确认的 forecast 方向计划。
    const multiplier = 1.09914 - (count - 1 - index) * 0.0006 + Math.sin((index + phase) / 7) * 0.01;
    out.push(base * multiplier);
  }
  return out;
}

export class MockBinanceServer {
  readonly symbols: MockSymbolConfig[];
  readonly secret: string;
  private server: http.Server | null = null;
  private port = 0;
  private state: MockState;
  private orderSeq = 1;
  private readonly waiters: Array<{ predicate: (state: MockState) => boolean; resolve: () => void; timer: NodeJS.Timeout }> = [];

  constructor(options: { symbols?: MockSymbolConfig[]; secret?: string } = {}) {
    this.symbols = options.symbols ?? DEFAULT_SYMBOLS;
    this.secret = options.secret ?? 'test-secret';
    this.state = {
      orders: [],
      positions: [],
      account: { wallet: 200, equity: 200 },
      counters: { totalRequests: 0, orderRequests: 0, marketOrderRequests: 0, duplicateClientOrderId: 0, rejected: 0, reversed: 0, aiRequests: 0 },
      config: {
        markPrice: Object.fromEntries(this.symbols.map((item) => [item.symbol, this.defaultMarkPrice(item.symbol)])),
        holdEntryResponseMs: 0,
        fillFraction: 1,
        faults: {},
        verifySignature: true,
        timeOffsetMs: 0,
        apiRestrictions: null,
        // 默认回显快照里的 PLAN dir：任何确定性行情序列都能自洽地通过方向一致性校验
        aiResponse: { kind: 'plan-echo' },
      },
      positionModeDual: false,
      leverage: Object.fromEntries(this.symbols.map((item) => [item.symbol, 1])),
      marginType: Object.fromEntries(this.symbols.map((item) => [item.symbol, 'ISOLATED'])),
    };
  }

  async start(): Promise<number> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });
    this.port = (this.server!.address() as AddressInfo).port;
    return this.port;
  }

  async stop(): Promise<void> {
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
    }
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get listenPort(): number {
    return this.port;
  }

  snapshot(): MockState {
    this.evaluateTriggers();
    return JSON.parse(JSON.stringify(this.state)) as MockState;
  }

  configure(patch: Partial<MockConfig>): void {
    Object.assign(this.state.config, patch);
    if (patch.markPrice) this.state.config.markPrice = { ...this.state.config.markPrice, ...patch.markPrice };
    this.evaluateTriggers();
  }

  setFault(endpoint: string, fault: MockFault | null): void {
    if (fault) this.state.config.faults[endpoint] = fault;
    else delete this.state.config.faults[endpoint];
  }

  setPrice(symbol: string, price: number): void {
    this.state.config.markPrice[symbol] = price;
    this.evaluateTriggers();
  }

  reset(): void {
    this.state.orders = [];
    this.state.positions = [];
    this.state.counters = { totalRequests: 0, orderRequests: 0, marketOrderRequests: 0, duplicateClientOrderId: 0, rejected: 0, reversed: 0, aiRequests: 0 };
    this.state.config.holdEntryResponseMs = 0;
    this.state.config.fillFraction = 1;
    this.state.config.faults = {};
    this.orderSeq = 1;
  }

  /** 等到满足条件（用于「等守护进程下出入场单」）。 */
  async waitFor(predicate: (state: MockState) => boolean, timeoutMs = 15_000): Promise<boolean> {
    if (predicate(this.state)) return true;
    return new Promise<boolean>((resolve) => {
      const waiter = {
        predicate,
        resolve: () => {
          clearTimeout(waiter.timer);
          resolve(true);
        },
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          resolve(false);
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  private notifyWaiters(): void {
    for (const waiter of [...this.waiters]) {
      if (waiter.predicate(this.state)) {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        waiter.resolve();
      }
    }
  }

  // ── 撮合 ───────────────────────────────────────────────────────────

  private markPrice(symbol: string): number {
    return this.state.config.markPrice[symbol] ?? this.symbols.find((item) => item.symbol === symbol)?.basePrice ?? 0;
  }

  private positionOf(symbol: string): MockPosition {
    const existing = this.state.positions.find((position) => position.symbol === symbol);
    if (existing) return existing;
    return { symbol, positionAmt: 0, entryPrice: 0, markPrice: this.markPrice(symbol), leverage: 1, marginType: 'ISOLATED' };
  }

  private applyFill(order: MockOrder, qty: number, price: number): void {
    const position = this.positionOf(order.symbol);
    if (order.side === 'BUY') {
      const newAmt = position.positionAmt + qty;
      const newEntry = position.positionAmt >= 0
        ? (position.entryPrice * position.positionAmt + price * qty) / (position.positionAmt + qty || 1)
        : price;
      position.positionAmt = newAmt;
      position.entryPrice = newAmt === 0 ? 0 : newEntry;
    } else {
      const closing = Math.min(qty, Math.max(0, position.positionAmt));
      position.positionAmt = position.positionAmt - qty;
      // 防反手：reduceOnly 平仓后持仓绝不能翻向
      if (position.positionAmt < -1e-9) this.state.counters.reversed += 1;
      if (Math.abs(position.positionAmt) < 1e-12) {
        position.positionAmt = 0;
        position.entryPrice = 0;
      }
      void closing;
    }
    if (!this.state.positions.some((item) => item.symbol === position.symbol)) this.state.positions.push(position);
    this.state.positions = this.state.positions.filter((item) => Math.abs(item.positionAmt) > 1e-12);
    this.state.account.equity = this.state.account.wallet;
  }

  private evaluateTriggers(): void {
    for (const order of this.state.orders) {
      if (order.status !== 'NEW') continue;
      if (order.type === 'LIMIT') {
        const mark = this.markPrice(order.symbol);
        const triggered = order.side === 'BUY' ? mark <= order.price : mark >= order.price;
        if (!triggered) continue;
        const config = this.symbols.find((item) => item.symbol === order.symbol);
        if (!config) continue;
        if (order.reduceOnly) {
          const position = this.positionOf(order.symbol);
          const closable = order.side === 'SELL' ? Math.max(0, position.positionAmt) : Math.max(0, -position.positionAmt);
          const qty = Math.min(order.origQty, closable);
          if (qty <= 0) {
            order.status = 'EXPIRED';
            order.updateTime = Date.now();
            continue;
          }
          order.status = 'FILLED';
          order.executedQty = qty;
          order.avgPrice = order.price;
          order.filledAtMs = Date.now();
          order.updateTime = Date.now();
          this.applyFill(order, qty, order.price);
          continue;
        }
        const rawFill = order.origQty * this.state.config.fillFraction;
        const fillQty = floorToStep(rawFill, config.stepSize);
        if (fillQty <= 0) continue;
        order.status = fillQty >= order.origQty - 1e-12 ? 'FILLED' : 'PARTIALLY_FILLED';
        order.executedQty = fillQty;
        order.avgPrice = order.price;
        order.filledAtMs = Date.now();
        order.updateTime = Date.now();
        this.applyFill(order, fillQty, order.price);
        continue;
      }
      if (order.type !== 'STOP_MARKET' && order.type !== 'TAKE_PROFIT_MARKET') continue;
      const mark = this.markPrice(order.symbol);
      const triggered =
        order.type === 'STOP_MARKET'
          ? order.side === 'SELL'
            ? mark <= order.stopPrice
            : mark >= order.stopPrice
          : order.side === 'SELL'
            ? mark >= order.stopPrice
            : mark <= order.stopPrice;
      if (!triggered) continue;
      const position = this.positionOf(order.symbol);
      const closable = order.side === 'SELL' ? Math.max(0, position.positionAmt) : Math.max(0, -position.positionAmt);
      const qty = Math.min(order.origQty, closable);
      if (qty <= 0) {
        order.status = 'EXPIRED';
        order.updateTime = Date.now();
        continue;
      }
      order.status = 'FILLED';
      order.executedQty = qty;
      order.avgPrice = order.stopPrice;
      order.filledAtMs = Date.now();
      order.updateTime = Date.now();
      this.applyFill(order, qty, order.stopPrice);
    }
    this.state.positions.forEach((position) => {
      position.markPrice = this.markPrice(position.symbol);
    });
  }

  // ── HTTP ───────────────────────────────────────────────────────────

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathName = url.pathname;
    this.state.counters.totalRequests += 1;

    if (pathName.startsWith('/__')) {
      await this.handleControl(pathName, url, req, res);
      return;
    }
    if (pathName === '/v1/chat/completions') {
      await this.handleAi(req, res);
      return;
    }

    const fault = this.state.config.faults[pathName];
    if (fault && fault.remaining > 0) {
      fault.remaining -= 1;
      if (fault.remaining <= 0) delete this.state.config.faults[pathName];
      if (fault.kind === 'http429') return this.json(res, 429, { code: -1003, msg: 'Too many requests' });
      if (fault.kind === 'http502') return this.json(res, 502, { code: -1001, msg: 'Internal error; unable to process your request' });
      if (fault.kind === 'network') {
        req.socket.destroy();
        return;
      }
      if (fault.kind === 'timeout') {
        // 故意不响应：让客户端 AbortSignal.timeout 触发
        return;
      }
      if (fault.kind === 'delay') {
        await sleep(fault.delayMs ?? 500);
      }
      // http502-after：先把请求真正处理掉（订单进交易所），再回一个 502，
      // 这是「结果未知」最危险的那种情形——必须靠查单兜底。
      if (fault.kind === 'http502-after') {
        this.evaluateTriggers();
        try {
          await this.route(pathName, req, url, res);
        } catch (error) {
          void error;
        }
        return;
      }
    }

    const signed = pathName !== '/fapi/v1/ping'
      && pathName !== '/fapi/v1/time'
      && pathName !== '/fapi/v1/exchangeInfo'
      && pathName !== '/fapi/v1/klines'
      && pathName !== '/fapi/v1/ticker/bookTicker'
      && pathName !== '/fapi/v1/premiumIndex'
      && pathName !== '/sapi/v1/account/apiRestrictions';

    if (signed && this.state.config.verifySignature) {
      const signature = url.searchParams.get('signature');
      if (!signature) return this.json(res, 401, { code: -2014, msg: 'API-key format invalid.' });
      const raw = url.search.slice(1);
      const index = raw.lastIndexOf('&signature=');
      const payload = index >= 0 ? raw.slice(0, index) : raw;
      const expected = crypto.createHmac('sha256', this.secret).update(payload).digest('hex');
      if (signature !== expected) return this.json(res, 400, { code: -1022, msg: 'Signature for this request is not valid.' });
      if (!req.headers['x-mbx-apikey']) return this.json(res, 401, { code: -2014, msg: 'API-key format invalid.' });
    }

    this.evaluateTriggers();

    try {
      await this.route(pathName, req, url, res);
    } catch (error) {
      this.json(res, 500, { code: -1000, msg: (error as Error).message });
    }
  }

  private async route(pathName: string, req: http.IncomingMessage, url: URL, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    switch (pathName) {
      case '/fapi/v1/ping':
        return this.json(res, 200, {});
      case '/fapi/v1/time':
        return this.json(res, 200, { serverTime: Date.now() + this.state.config.timeOffsetMs });
      case '/fapi/v1/exchangeInfo':
        return this.json(res, 200, {
          symbols: this.symbols.map((item) => ({
            symbol: item.symbol,
            pricePrecision: item.pricePrecision,
            quantityPrecision: item.quantityPrecision,
            status: 'TRADING',
            filters: [
              { filterType: 'PRICE_FILTER', tickSize: String(item.tickSize) },
              { filterType: 'LOT_SIZE', stepSize: String(item.stepSize), minQty: String(item.minQty) },
              { filterType: 'MIN_NOTIONAL', notional: String(item.minNotional) },
            ],
          })),
        });
      case '/fapi/v1/ticker/bookTicker': {
        const symbol = url.searchParams.get('symbol') ?? '';
        const mark = this.markPrice(symbol);
        return this.json(res, 200, { symbol, bidPrice: String(mark), askPrice: String(mark), time: Date.now() });
      }
      case '/fapi/v1/premiumIndex': {
        const symbol = url.searchParams.get('symbol') ?? '';
        return this.json(res, 200, {
          symbol,
          markPrice: String(this.markPrice(symbol)),
          lastFundingRate: '0.00010000',
          nextFundingTime: Date.now() + 3_600_000,
        });
      }
      case '/fapi/v1/klines':
        return this.handleKlines(url, res);
      case '/fapi/v2/account':
        return this.json(res, 200, {
          totalWalletBalance: String(this.state.account.wallet),
          totalMarginBalance: String(this.state.account.equity),
          availableBalance: String(this.state.account.wallet),
          totalUnrealizedProfit: '0',
        });
      case '/fapi/v3/account':
        return this.json(res, 404, { code: -1000, msg: 'Not found (mock: use v2)' });
      case '/fapi/v2/positionRisk':
        return this.json(
          res,
          200,
          this.symbols.map((item) => {
            const position = this.positionOf(item.symbol);
            return {
              symbol: item.symbol,
              positionAmt: String(position.positionAmt),
              entryPrice: String(position.entryPrice),
              markPrice: String(this.markPrice(item.symbol)),
              unRealizedProfit: '0',
              leverage: String(this.state.leverage[item.symbol] ?? 1),
              marginType: this.state.marginType[item.symbol] ?? 'ISOLATED',
              positionSide: 'BOTH',
              updateTime: Date.now(),
            };
          }),
        );
      case '/fapi/v1/openOrders':
        return this.json(
          res,
          200,
          this.state.orders
            .filter(
              (order) =>
                (order.status === 'NEW' || order.status === 'PARTIALLY_FILLED') &&
                order.type !== 'STOP_MARKET' &&
                order.type !== 'TAKE_PROFIT_MARKET',
            )
            .map((order) => this.orderPayload(order)),
        );
      case '/fapi/v1/openAlgoOrders':
        return this.json(
          res,
          200,
          this.state.orders
            .filter(
              (order) =>
                (order.status === 'NEW' || order.status === 'PARTIALLY_FILLED') &&
                (order.type === 'STOP_MARKET' || order.type === 'TAKE_PROFIT_MARKET'),
            )
            .map((order) => this.algoPayload(order)),
        );
      case '/fapi/v1/algoOrder':
        if (method === 'POST') return this.handleCreateAlgoOrder(url, res);
        if (method === 'GET') return this.handleQueryAlgoOrder(url, res);
        if (method === 'DELETE') return this.handleCancelAlgoOrder(url, res);
        return this.json(res, 405, { code: -1000, msg: 'method not allowed' });
      case '/fapi/v1/order':
        if (method === 'POST') return this.handleCreateOrder(req, url, res);
        if (method === 'GET') return this.handleQueryOrder(url, res);
        if (method === 'DELETE') return this.handleCancelOrder(url, res);
        return this.json(res, 405, { code: -1000, msg: 'method not allowed' });
      case '/fapi/v1/allOpenOrders':
        if (method === 'DELETE') {
          const symbol = url.searchParams.get('symbol');
          for (const order of this.state.orders) {
            if ((order.status === 'NEW' || order.status === 'PARTIALLY_FILLED') && (!symbol || order.symbol === symbol)) {
              order.status = 'CANCELED';
              order.updateTime = Date.now();
            }
          }
          return this.json(res, 200, { code: 200, msg: 'The operation of cancel all open order is done.' });
        }
        return this.json(res, 405, { code: -1000, msg: 'method not allowed' });
      case '/fapi/v1/positionSide/dual':
        if (method === 'POST') {
          this.state.positionModeDual = url.searchParams.get('dualSidePosition') === 'true';
          return this.json(res, 200, { code: 200, msg: 'success' });
        }
        return this.json(res, 200, { dualSidePosition: this.state.positionModeDual });
      case '/fapi/v1/marginType': {
        const symbol = url.searchParams.get('symbol') ?? '';
        const target = url.searchParams.get('marginType') ?? 'ISOLATED';
        if ((this.state.marginType[symbol] ?? 'ISOLATED') === target) {
          return this.json(res, 400, { code: -4046, msg: 'No need to change margin type.' });
        }
        this.state.marginType[symbol] = target;
        return this.json(res, 200, { code: 200, msg: 'success' });
      }
      case '/fapi/v1/leverage': {
        const symbol = url.searchParams.get('symbol') ?? '';
        const leverage = Number(url.searchParams.get('leverage') ?? '1');
        this.state.leverage[symbol] = leverage;
        return this.json(res, 200, { symbol, leverage, maxNotionalValue: '1000000' });
      }
      case '/sapi/v1/account/apiRestrictions': {
        const restrictions = this.state.config.apiRestrictions;
        if (!restrictions) {
          return this.json(res, 404, { code: -1000, msg: 'Not found (mock: restrictions unavailable)' });
        }
        return this.json(res, 200, {
          enableWithdrawals: restrictions.enableWithdrawals,
          enableFutures: restrictions.enableFutures,
          ipRestrict: true,
        });
      }
      default:
        return this.json(res, 404, { code: -1000, msg: `mock: 未实现的端点 ${pathName}` });
    }
  }

  private handleKlines(url: URL, res: http.ServerResponse): void {
    const symbol = url.searchParams.get('symbol') ?? this.symbols[0]!.symbol;
    const interval = url.searchParams.get('interval') ?? '1h';
    const limit = Math.min(1500, Math.max(1, Number(url.searchParams.get('limit') ?? '500')));
    const intervalMs = INTERVAL_MS[interval] ?? 3_600_000;
    const lastClosedOpen = Math.floor(Date.now() / intervalMs) * intervalMs - intervalMs;
    // 序列形状与 limit 无关：始终取同一条 1000 根序列的尾部，保证「最新已收盘收盘价」
    // 在任何 limit 下都相同（否则 markPrice 与 K 线会对不上，偏离门会乱判）。
    const closes = syntheticCloses(SERIES_LENGTH, this.sourceBaseFor(symbol));
    const take = Math.min(limit, SERIES_LENGTH - 1);
    const rows: Array<Array<string | number>> = [];
    for (let index = 0; index < take; index += 1) {
      const seriesIndex = SERIES_LENGTH - take + index;
      const openTime = lastClosedOpen - (take - 1 - index) * intervalMs;
      const close = closes[seriesIndex]! * 4000;
      const open = (closes[seriesIndex - 1] ?? closes[seriesIndex]!) * 4000;
      const high = Math.max(open, close) * 1.003;
      const low = Math.min(open, close) * 0.997;
      rows.push([
        openTime,
        open.toFixed(2),
        high.toFixed(2),
        low.toFixed(2),
        close.toFixed(2),
        '1200',
        openTime + intervalMs - 1,
        '0',
        10,
        '0',
        '0',
        '0',
      ]);
    }
    // 最后一根是「还在形成」的 K 线
    const formingOpen = lastClosedOpen + intervalMs;
    const formingClose = (closes[SERIES_LENGTH - 1]! * (1 + Math.sin(SERIES_LENGTH / 7) * 0.004)) * 4000;
    rows.push([
      formingOpen,
      formingClose.toFixed(2),
      (formingClose * 1.001).toFixed(2),
      (formingClose * 0.999).toFixed(2),
      formingClose.toFixed(2),
      '10',
      formingOpen + intervalMs - 1,
      '0',
      1,
      '0',
      '0',
      '0',
    ]);
    this.json(res, 200, rows);
  }

  private sourceBaseFor(symbol: string): number {
    const config = this.symbols.find((item) => item.symbol === symbol);
    return (config?.basePrice ?? 100) / 4000;
  }

  /** 最新已收盘那根 K 线的收盘价（与 klines 端点严格一致）。 */
  defaultMarkPrice(symbol: string): number {
    const closes = syntheticCloses(SERIES_LENGTH, this.sourceBaseFor(symbol));
    return closes[SERIES_LENGTH - 1]! * 4000;
  }

  private orderPayload(order: MockOrder): Record<string, unknown> {
    return {
      orderId: order.orderId,
      clientOrderId: order.clientOrderId,
      symbol: order.symbol,
      side: order.side,
      type: order.type,
      status: order.status,
      origQty: String(order.origQty),
      executedQty: String(order.executedQty),
      avgPrice: String(order.avgPrice),
      price: String(order.price),
      stopPrice: String(order.stopPrice),
      reduceOnly: order.reduceOnly,
      workingType: order.workingType,
      updateTime: order.updateTime,
      time: order.createdAtMs,
    };
  }

  private async handleCreateOrder(req: http.IncomingMessage, url: URL, res: http.ServerResponse): Promise<void> {
    this.state.counters.orderRequests += 1;
    const params = url.searchParams;
    const symbol = params.get('symbol') ?? '';
    const side = (params.get('side') ?? 'BUY') as 'BUY' | 'SELL';
    const type = params.get('type') ?? 'MARKET';
    const quantity = Number(params.get('quantity') ?? '0');
    const clientOrderId = params.get('newClientOrderId') ?? `auto-${this.orderSeq}`;
    const reduceOnly = params.get('reduceOnly') === 'true';
    const stopPrice = Number(params.get('stopPrice') ?? '0');
    const limitPrice = Number(params.get('price') ?? '0');
    if (type === 'LIMIT' && !(limitPrice > 0)) {
      return this.json(res, 400, { code: -1102, msg: 'Mandatory parameter price was not sent' });
    }
    const workingType = params.get('workingType');

    const duplicate = this.state.orders.find((order) => order.clientOrderId === clientOrderId);
    if (duplicate) {
      this.state.counters.duplicateClientOrderId += 1;
      return this.json(res, 400, { code: -4015, msg: 'Client order id is duplicated.' });
    }
    const config = this.symbols.find((item) => item.symbol === symbol);
    if (!config) return this.json(res, 400, { code: -1121, msg: 'Invalid symbol.' });
    if (!(quantity > 0)) return this.json(res, 400, { code: -1102, msg: 'Mandatory parameter quantity was not sent' });
    if (quantity < config.minQty) {
      this.state.counters.rejected += 1;
      return this.json(res, 400, { code: -1013, msg: 'Filter failure: LOT_SIZE' });
    }
    if (quantity * this.markPrice(symbol) < config.minNotional) {
      this.state.counters.rejected += 1;
      return this.json(res, 400, { code: -1013, msg: 'Filter failure: MIN_NOTIONAL' });
    }
    const position = this.positionOf(symbol);
    if (reduceOnly) {
      const closable = side === 'SELL' ? position.positionAmt : -position.positionAmt;
      if (closable <= 0) {
        this.state.counters.rejected += 1;
        return this.json(res, 400, { code: -2022, msg: 'ReduceOnly Order is rejected.' });
      }
      if (quantity > closable + 1e-12) {
        this.state.counters.rejected += 1;
        return this.json(res, 400, { code: -2022, msg: 'ReduceOnly Order is rejected (qty exceeds position).' });
      }
    }

    const now = Date.now();
    const order: MockOrder = {
      orderId: this.orderSeq++,
      clientOrderId,
      symbol,
      side,
      type,
      status: 'NEW',
      origQty: quantity,
      executedQty: 0,
      avgPrice: 0,
      price: type === 'LIMIT' ? limitPrice : 0,
      stopPrice,
      reduceOnly,
      workingType: workingType ?? null,
      updateTime: now,
      createdAtMs: now,
      filledAtMs: null,
    };
    // 计数器先更新，再通知等待者：否则「订单已受理」这个事实要等到响应发出后
    // 才被测试观察到，会把 50ms 强杀的时机整体推后。
    if (type === 'MARKET') this.state.counters.marketOrderRequests += 1;
    this.state.orders.push(order);
    this.notifyWaiters();

    if (type === 'MARKET') {
      const rawFill = quantity * this.state.config.fillFraction;
      // 真实交易所的成交数量永远对齐 stepSize
      const fillQty = floorToStep(rawFill, config.stepSize);
      // 先成交，再把响应拖住：模拟「交易所已经成交，但客户端没收到响应就被杀」
      this.applyFill(order, fillQty, this.markPrice(symbol));
      order.executedQty = fillQty;
      order.avgPrice = this.markPrice(symbol);
      order.status = fillQty >= quantity - 1e-12 ? 'FILLED' : 'PARTIALLY_FILLED';
      order.filledAtMs = Date.now();
      order.updateTime = Date.now();
      await sleep(this.state.config.holdEntryResponseMs);
    }
    this.notifyWaiters();
    return this.json(res, 200, this.orderPayload(order));
  }

  private handleQueryOrder(url: URL, res: http.ServerResponse): void {
    const clientOrderId = url.searchParams.get('origClientOrderId');
    const orderId = url.searchParams.get('orderId');
    const order = this.state.orders.find(
      (candidate) => (clientOrderId && candidate.clientOrderId === clientOrderId) || (orderId && String(candidate.orderId) === orderId),
    );
    if (!order) return this.json(res, 400, { code: -2013, msg: 'Order does not exist.' });
    return this.json(res, 200, this.orderPayload(order));
  }

  private handleCancelOrder(url: URL, res: http.ServerResponse): void {
    const clientOrderId = url.searchParams.get('origClientOrderId');
    const order = this.state.orders.find((candidate) => candidate.clientOrderId === clientOrderId);
    if (!order) return this.json(res, 400, { code: -2011, msg: 'Unknown order sent.' });
    if (order.status === 'NEW' || order.status === 'PARTIALLY_FILLED') {
      order.status = 'CANCELED';
      order.updateTime = Date.now();
    }
    return this.json(res, 200, this.orderPayload(order));
  }

  /** 条件单 payload：与真实 /fapi/v1/algoOrder 的字段名保持一致。 */
  private algoPayload(order: MockOrder): Record<string, unknown> {
    return {
      algoId: order.orderId,
      clientAlgoId: order.clientOrderId,
      algoType: 'CONDITIONAL',
      orderType: order.type,
      symbol: order.symbol,
      side: order.side,
      positionSide: 'BOTH',
      quantity: String(order.origQty),
      algoStatus: order.status,
      triggerPrice: String(order.stopPrice),
      price: '0',
      workingType: order.workingType,
      priceProtect: true,
      reduceOnly: order.reduceOnly,
      createTime: order.createdAtMs,
      updateTime: order.updateTime,
      actualOrderId: order.executedQty > 0 ? String(order.orderId) : '',
      actualQty: String(order.executedQty),
    };
  }

  private handleCreateAlgoOrder(url: URL, res: http.ServerResponse): void {
    this.state.counters.orderRequests += 1;
    const params = url.searchParams;
    const symbol = params.get('symbol') ?? '';
    const side = (params.get('side') ?? 'BUY') as 'BUY' | 'SELL';
    const type = params.get('type') ?? '';
    const algoType = params.get('algoType') ?? '';
    const quantity = Number(params.get('quantity') ?? '0');
    const clientOrderId = params.get('clientAlgoId') ?? `algo-${this.orderSeq}`;
    const reduceOnly = params.get('reduceOnly') === 'true';
    const stopPrice = Number(params.get('triggerPrice') ?? '0');
    const workingType = params.get('workingType');

    if (algoType !== 'CONDITIONAL') return this.json(res, 400, { code: -1102, msg: 'Invalid algoType.' });
    if (type !== 'STOP_MARKET' && type !== 'TAKE_PROFIT_MARKET') {
      return this.json(res, 400, { code: -1102, msg: 'Invalid type for algo order.' });
    }
    if (this.state.orders.some((order) => order.clientOrderId === clientOrderId)) {
      this.state.counters.duplicateClientOrderId += 1;
      return this.json(res, 400, { code: -4015, msg: 'Client order id is duplicated.' });
    }
    const config = this.symbols.find((item) => item.symbol === symbol);
    if (!config) return this.json(res, 400, { code: -1121, msg: 'Invalid symbol.' });
    if (!(quantity > 0)) return this.json(res, 400, { code: -1102, msg: 'Mandatory parameter quantity was not sent' });
    if (quantity < config.minQty) return this.json(res, 400, { code: -1013, msg: 'Filter failure: LOT_SIZE' });
    if (!(stopPrice > 0)) return this.json(res, 400, { code: -1102, msg: 'Mandatory parameter triggerPrice was not sent' });
    const position = this.positionOf(symbol);
    if (reduceOnly) {
      const closable = side === 'SELL' ? position.positionAmt : -position.positionAmt;
      if (closable <= 0 || quantity > closable + 1e-12) {
        this.state.counters.rejected += 1;
        return this.json(res, 400, { code: -2022, msg: 'ReduceOnly Order is rejected.' });
      }
    }

    const now = Date.now();
    const order: MockOrder = {
      orderId: this.orderSeq++,
      clientOrderId,
      symbol,
      side,
      type,
      status: 'NEW',
      origQty: quantity,
      executedQty: 0,
      avgPrice: 0,
      price: 0,
      stopPrice,
      reduceOnly,
      workingType: workingType ?? null,
      updateTime: now,
      createdAtMs: now,
      filledAtMs: null,
    };
    this.state.orders.push(order);
    this.notifyWaiters();
    return this.json(res, 200, this.algoPayload(order));
  }

  private handleQueryAlgoOrder(url: URL, res: http.ServerResponse): void {
    const clientAlgoId = url.searchParams.get('clientAlgoId');
    const algoId = url.searchParams.get('algoId');
    const order = this.state.orders.find(
      (candidate) =>
        (clientAlgoId && candidate.clientOrderId === clientAlgoId) || (algoId && String(candidate.orderId) === algoId),
    );
    if (!order) return this.json(res, 400, { code: -2013, msg: 'Order does not exist.' });
    return this.json(res, 200, this.algoPayload(order));
  }

  private handleCancelAlgoOrder(url: URL, res: http.ServerResponse): void {
    const clientAlgoId = url.searchParams.get('clientAlgoId');
    const order = this.state.orders.find((candidate) => candidate.clientOrderId === clientAlgoId);
    if (!order) return this.json(res, 400, { code: -2011, msg: 'Unknown order sent.' });
    if (order.status === 'NEW' || order.status === 'PARTIALLY_FILLED') {
      order.status = 'CANCELED';
      order.updateTime = Date.now();
    }
    return this.json(res, 200, this.algoPayload(order));
  }

  /** 把请求 prompt 里的首选计划方向回显成动作：让 mock 对任何确定性行情序列都自洽。 */
  private planEcho(body: string): Record<string, unknown> {
    const preferred = /PLAN_PREF dir=(LONG|SHORT)/.exec(body)?.[1];
    const side = /PLAN_(L|S) zone=/.exec(body)?.[1];
    const action = preferred ?? (side === 'L' ? 'LONG' : side === 'S' ? 'SHORT' : 'HOLD');
    return {
      action,
      confidence: 0.86,
      sizeMultiplier: 1,
      tpMode: 'TP1_FULL',
      riskFlags: ['HIGH_CONFIRM_LAG'],
      reasoning: `回显工作台候选计划方向 ${action}；结构与高周期一致，按满仓执行。`,
    };
  }

  private async handleAi(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    this.state.counters.aiRequests += 1;
    const body = await readBody(req);
    const response = this.state.config.aiResponse;
    if (response.kind === 'http500') return this.json(res, 500, { error: { message: 'upstream exploded' } });
    if (response.kind === 'timeout') return; // 不响应，触发客户端超时
    if (response.kind === 'delay') await sleep(response.delayMs);
    let content: string;
    if (response.kind === 'raw') content = response.text;
    else if (response.kind === 'delay') content = JSON.stringify(response.body);
    else if (response.kind === 'plan-echo') content = JSON.stringify(this.planEcho(body));
    else content = JSON.stringify(response.body);
    return this.json(res, 200, {
      id: 'mock-chatcmpl',
      model: 'mock-deepseek',
      choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1200, completion_tokens: 90 },
    });
  }

  private async handleControl(pathName: string, url: URL, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (pathName === '/__state') return this.json(res, 200, this.snapshot());
    if (pathName === '/__reset') {
      this.reset();
      return this.json(res, 200, { ok: true });
    }
    if (pathName === '/__config') {
      const body = await readBody(req);
      this.configure(JSON.parse(body || '{}') as Partial<MockConfig>);
      return this.json(res, 200, { ok: true });
    }
    if (pathName === '/__price') {
      const symbol = url.searchParams.get('symbol') ?? '';
      const price = Number(url.searchParams.get('price') ?? '0');
      this.setPrice(symbol, price);
      return this.json(res, 200, { ok: true });
    }
    if (pathName === '/__fault') {
      const endpoint = url.searchParams.get('endpoint') ?? '';
      const kind = url.searchParams.get('kind') ?? '';
      const remaining = Number(url.searchParams.get('remaining') ?? '1');
      if (!endpoint || !kind) return this.json(res, 400, { error: 'endpoint/kind required' });
      this.setFault(endpoint, { kind: kind as MockFault['kind'], remaining, delayMs: Number(url.searchParams.get('delayMs') ?? '500') });
      return this.json(res, 200, { ok: true });
    }
    if (pathName === '/__wait') {
      const timeoutMs = Number(url.searchParams.get('timeout') ?? '15000');
      const target = url.searchParams.get('for') ?? 'marketOrder';
      const predicate = (state: MockState): boolean =>
        target === 'marketOrder'
          ? state.counters.marketOrderRequests > 0
          : target === 'anyOrder'
            ? state.orders.length > 0
            : false;
      // 注意：waitFor 直接读内部 state，避免递归触发 evaluateTriggers
      if (predicate(this.state)) return this.json(res, 200, { ok: true });
      const ok = await new Promise<boolean>((resolve) => {
        const waiter = {
          predicate,
          resolve: () => {
            clearTimeout(waiter.timer);
            resolve(true);
          },
          timer: setTimeout(() => {
            const index = this.waiters.indexOf(waiter);
            if (index >= 0) this.waiters.splice(index, 1);
            resolve(false);
          }, timeoutMs),
        };
        this.waiters.push(waiter);
      });
      return this.json(res, 200, { ok });
    }
    return this.json(res, 404, { error: 'unknown control endpoint' });
  }

  private json(res: http.ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  }
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

export function floorToStep(value: number, step: number): number {
  if (!(step > 0)) return value;
  const decimals = Math.min(12, (String(step).split('.')[1] ?? '').length);
  const scale = 10 ** decimals;
  return Number((Math.floor((value * scale + 1e-6) / (step * scale)) * step).toFixed(decimals));
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}


