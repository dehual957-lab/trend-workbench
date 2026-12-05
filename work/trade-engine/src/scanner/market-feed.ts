/**
 * 行情 WebSocket 看门狗（契约 §二 + §四 4.2 的「WS 断流」混沌用例）。
 *
 * 定位很重要：**K 线数据仍然由 REST 在收线 + 5s 拉取**（这样分析输入与工作台一致、
 * 可复现、可回放）。WS 在这里只承担一件事——证明「交易所的实时通道还活着」。
 * 一旦 60s 没有收到任何帧（含握手停滞、半开连接、限频被踢），立即把
 * feed_status 打成 HALT_NEW_ENTRIES；恢复需要同时满足「帧重新流动」和
 * 「连续 2 个健康周期」，避免抖动期间刚好撞上下一根收线就下单。
 */
export type FeedEvent =
  | { type: 'frame'; atMs: number }
  | { type: 'bar_closed'; symbol: string; barOpenMs: number; receivedAtMs: number }
  | { type: 'stalled'; silentMs: number; atMs: number; reason: string }
  | { type: 'recovered'; atMs: number; lastFrameAtMs: number }
  | { type: 'error'; message: string; atMs: number }
  | { type: 'reconnect'; attempt: number; delayMs: number; atMs: number };

export interface MarketFeedOptions {
  wsBaseUrl: string;
  symbols: string[];
  interval: '1h' | '4h';
  /**
   * stream（默认）：订阅合约行情流，用推送帧证明通道活着。
   * wsapi：行情流被地区限制时，改用合约 WebSocket API 的 ping/pong 作为活性信号；
   *         K 线仍来自 REST，不影响分析输入。
   */
  mode?: 'stream' | 'wsapi';
  wsApiUrl?: string;
  heartbeatMs?: number;
  stallMs?: number;
  reconnectBaseMs?: number;
  maxReconnectDelayMs?: number;
  /** 连接稳定存活达到该时长且收到有效帧后，才重置重连退避计数（防秒连秒断风暴） */
  stableResetMs?: number;
  watchdogIntervalMs?: number;
  WebSocketImpl?: typeof WebSocket;
  now?: () => number;
  logger?: (line: string) => void;
}

export interface FeedStatus {
  connected: boolean;
  stalled: boolean;
  silentMs: number;
  lastFrameAtMs: number | null;
  lastStallAtMs: number | null;
  reconnects: number;
  frames: number;
}

export const DEFAULT_WS_STALL_MS = 60_000;
export const DEFAULT_WS_API_URL = 'wss://ws-fapi.binance.com/ws-fapi/v1';

export function buildStreamUrl(base: string, symbols: string[], interval: '1h' | '4h'): string {
  const root = base.replace(/\/+$/, '').replace(/\/ws$/, '').replace(/\/stream$/, '');
  const streams = symbols.map((symbol) => `${symbol.toLowerCase()}@kline_${interval}`);
  if (streams.length === 1) return `${root}/ws/${streams[0]}`;
  return `${root}/stream?streams=${streams.join('/')}`;
}

type ResolvedFeedOptions = Omit<
    MarketFeedOptions,
    'mode' | 'wsApiUrl' | 'heartbeatMs' | 'stallMs' | 'reconnectBaseMs' | 'maxReconnectDelayMs' | 'stableResetMs' | 'watchdogIntervalMs'
  > & {
    mode: 'stream' | 'wsapi';
    wsApiUrl: string;
    heartbeatMs: number;
    stallMs: number;
    reconnectBaseMs: number;
    maxReconnectDelayMs: number;
    stableResetMs: number;
    watchdogIntervalMs: number;
  };

export class KlineFeed {
  private readonly options: ResolvedFeedOptions;
  private readonly now: () => number;
  private readonly logger: (line: string) => void;
  private socket: WebSocket | null = null;
  private listeners: Array<(event: FeedEvent) => void> = [];
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private stopped = true;
  private attempt = 0;
  private lastConnectAtMs: number | null = null;
  private connectedAtMs: number | null = null;
  private lastFrameAtMs: number | null = null;
  private lastStallAtMs: number | null = null;
  private stalled = false;
  private connected = false;
  private frames = 0;
  private reconnects = 0;
  private readonly closedBars = new Map<string, number>();

  constructor(options: MarketFeedOptions) {
    this.options = {
      ...options,
      stallMs: options.stallMs ?? DEFAULT_WS_STALL_MS,
      reconnectBaseMs: options.reconnectBaseMs ?? 1000,
      maxReconnectDelayMs: options.maxReconnectDelayMs ?? 60_000,
      stableResetMs: options.stableResetMs ?? 30_000,
      watchdogIntervalMs: options.watchdogIntervalMs ?? Math.max(250, Math.min(1000, (options.stallMs ?? DEFAULT_WS_STALL_MS) / 4)),
      mode: options.mode ?? 'stream',
      wsApiUrl: options.wsApiUrl ?? DEFAULT_WS_API_URL,
      heartbeatMs: options.heartbeatMs ?? 15_000,
    };
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger ?? (() => {});
  }

  subscribe(listener: (event: FeedEvent) => void): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((item) => item !== listener);
    };
  }

  private emit(event: FeedEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.logger(`[feed] listener 抛错: ${(error as Error).message}`);
      }
    }
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
    this.watchdog = setInterval(() => this.checkStall(), this.options.watchdogIntervalMs);
    if (typeof this.watchdog === 'object' && this.watchdog && 'unref' in this.watchdog) {
      (this.watchdog as unknown as { unref: () => void }).unref();
    }
  }

  private detachAndCloseSocket(): void {
    const prev = this.socket;
    this.socket = null;
    this.connected = false;
    this.connectedAtMs = null;
    this.stopHeartbeat();
    if (!prev) return;
    try {
      prev.close();
    } catch {
      /* ignore */
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.detachAndCloseSocket();
  }

  private connect(): void {
    if (this.stopped) return;
    // 先把旧连接摘除再关闭，杜绝旧 socket 的异步 close 回调追杀新连接形成每秒断连风暴
    this.detachAndCloseSocket();
    const url =
      this.options.mode === 'wsapi'
        ? this.options.wsApiUrl
        : buildStreamUrl(this.options.wsBaseUrl, this.options.symbols, this.options.interval);
    const Impl = this.options.WebSocketImpl ?? (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
    if (!Impl) {
      this.emit({ type: 'error', message: '当前运行时没有 WebSocket 实现', atMs: this.now() });
      return;
    }
    this.logger(`[feed] 连接 ${url}`);
    this.lastConnectAtMs = this.now();
    // 起始活动时间设为 now：握手停滞同样会被看门狗判成断流
    if (this.lastFrameAtMs === null) this.lastFrameAtMs = this.now();
    let socket: WebSocket;
    try {
      socket = new Impl(url);
    } catch (error) {
      this.emit({ type: 'error', message: `创建 WebSocket 失败: ${(error as Error).message}`, atMs: this.now() });
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.addEventListener('open', () => {
      if (this.socket !== socket || this.stopped) return;
      this.connected = true;
      this.connectedAtMs = this.now();
      this.logger('[feed] WS 已连接');
      if (this.options.mode === 'wsapi') this.startHeartbeat();
      // 不在 open 时清零 attempt 或伪造帧/解除 stalled：
      // 必须等真正收到有效帧（且稳定存活达 stableResetMs）才认定恢复，彻底杜绝空连闪断伪装 HEALTHY
    });

    socket.addEventListener('message', (event: MessageEvent) => {
      if (this.socket !== socket || this.stopped) return;
      const nowMs = this.now();
      this.lastFrameAtMs = nowMs;
      this.frames += 1;
      if (this.connectedAtMs !== null && nowMs - this.connectedAtMs >= this.options.stableResetMs) {
        this.attempt = 0;
      }
      // 每一帧都是「实时通道还活着」的证据：StaleGuard 只认这条证据来解除 WS 断流
      this.emit({ type: 'frame', atMs: this.lastFrameAtMs });
      if (this.stalled) {
        this.stalled = false;
        this.emit({ type: 'recovered', atMs: nowMs, lastFrameAtMs: this.lastFrameAtMs });
      }
      this.handleFrame(typeof event.data === 'string' ? event.data : String(event.data));
    });

    socket.addEventListener('error', () => {
      if (this.socket !== socket || this.stopped) return;
      this.emit({ type: 'error', message: 'WS 错误事件', atMs: this.now() });
    });

    socket.addEventListener('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.connected = false;
      this.connectedAtMs = null;
      this.stopHeartbeat();
      if (!this.stopped) this.scheduleReconnect();
    });
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const send = () => {
      if (!this.socket || this.socket.readyState !== 1) return;
      try {
        this.socket.send(JSON.stringify({ id: Date.now(), method: 'ping' }));
      } catch {
        /* 由 close/watchdog 路径处理 */
      }
    };
    send();
    this.heartbeat = setInterval(send, this.options.heartbeatMs);
    if (typeof this.heartbeat === 'object' && this.heartbeat && 'unref' in this.heartbeat) {
      (this.heartbeat as unknown as { unref: () => void }).unref();
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }

  private handleFrame(raw: string): void {
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      return;
    }
    const envelope = payload as { stream?: string; data?: unknown };
    const data = (envelope.data ?? payload) as {
      e?: string;
      s?: string;
      k?: { t?: number; x?: boolean };
    };
    if (data?.e !== 'kline' || !data.k || data.k.x !== true) return;
    const symbol = String(data.s ?? envelope.stream?.split('@')[0] ?? '');
    const barOpenMs = Number(data.k.t);
    if (!symbol || !Number.isFinite(barOpenMs)) return;
    this.closedBars.set(symbol, barOpenMs);
    this.emit({ type: 'bar_closed', symbol, barOpenMs, receivedAtMs: this.now() });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.attempt += 1;
    this.reconnects += 1;
    const base = this.options.reconnectBaseMs * 2 ** Math.min(6, this.attempt - 1);
    const delayMs = Math.min(this.options.maxReconnectDelayMs, base);
    this.emit({ type: 'reconnect', attempt: this.attempt, delayMs, atMs: this.now() });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped) return;
      this.connect();
    }, delayMs);
    if (typeof this.reconnectTimer === 'object' && this.reconnectTimer && 'unref' in this.reconnectTimer) {
      (this.reconnectTimer as unknown as { unref: () => void }).unref();
    }
  }

  private checkStall(): void {
    if (this.stopped) return;
    const nowMs = this.now();
    const silentMs = this.lastFrameAtMs === null ? Number.POSITIVE_INFINITY : nowMs - this.lastFrameAtMs;
    if (silentMs > this.options.stallMs) {
      if (!this.stalled) {
        this.stalled = true;
        this.lastStallAtMs = nowMs;
        const reason = `WS 静默 ${Math.round(silentMs / 1000)}s > 阈值 ${Math.round(this.options.stallMs / 1000)}s`;
        this.logger(`[feed] ${reason}`);
        this.emit({ type: 'stalled', silentMs, atMs: nowMs, reason });
      }
      // 静默期间主动重连：半开连接不会自己触发 close；
      // 但若刚刚才新建连接（尚未超过 stallMs 握手/首帧宽限期），绝不可提前砍死新连接！
      const sinceConnectMs = this.lastConnectAtMs === null ? Number.POSITIVE_INFINITY : nowMs - this.lastConnectAtMs;
      if (this.socket && sinceConnectMs > this.options.stallMs) {
        this.detachAndCloseSocket();
        this.scheduleReconnect();
      } else if (!this.socket) {
        this.scheduleReconnect();
      }
    }
  }

  status(): FeedStatus {
    const nowMs = this.now();
    return {
      connected: this.connected,
      stalled: this.stalled,
      silentMs: this.lastFrameAtMs === null ? Number.POSITIVE_INFINITY : nowMs - this.lastFrameAtMs,
      lastFrameAtMs: this.lastFrameAtMs,
      lastStallAtMs: this.lastStallAtMs,
      reconnects: this.reconnects,
      frames: this.frames,
    };
  }

  latestClosedBarMs(symbol: string): number | null {
    const value = this.closedBars.get(symbol.toUpperCase());
    return value === undefined ? null : value;
  }
}
