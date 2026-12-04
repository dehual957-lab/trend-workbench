/**
 * 宽池净增量调仓执行引擎 + 微结构 Post-Only(GTX) 追单 + 25% 灾难止损单活状态机（F-06 / F-07 / F-08）。
 *
 * 核心安全与微结构不变量：
 *   1. 信号与执行解耦：+executionDelayMinutes 分钟 + [0, executionJitterMaxSeconds] 秒抖动避开整点费率/波动峰值；
 *   2. 严格三阶段：Phase 1 CLOSING（平仓与 FLIP 平旧腿）→ Phase 2 TRIMMING（减仓）→ Phase 3 OPENING（开新/加仓/FLIP 开新腿）；
 *   3. 同步抢占：每阶段、每腿、每笔 broker.createOrder 前强检 ledger.getRiskGeneration() === batchRiskGeneration，
 *      一旦变化立即 ABORT 并撤掉在途挂单，绝不再发任何新单；
 *   4. 微结构降摩擦：新开/加仓前点差门禁（<= maxSpreadBps），优先 Post-Only(GTX) 盘口追单，遇 -5022 退避重挂，
 *      漂移或超时撤单后必先 queryOrder 确认精确已成交量，残量市价兜底；
 *   5. 灾难止损单活状态机：先挂新止损 → markStopActive → markStopSuperseded（保留旧单待撤）→ 撤旧单 → clearSupersededStop；
 *      撤旧失败保留 SUPERSEDED_PENDING_CANCEL 交由 Reconciler 后续收敛，绝不出现裸仓空窗。
 */
import crypto from 'node:crypto';

import {
  BrokerError,
  type BookTicker,
  type BrokerAdapter,
  type CreateOrderRequest,
  type ExchangeSymbolFilters,
  type OrderSide,
  type OrderSnapshot,
} from '../brokers/types.ts';
import type { WidePortfolioConfig } from '../config.ts';
import type { Db } from '../db/client.ts';
import { insertEngineEvent, systemTraceId } from '../db/audit.ts';
import type {
  PositionEventType,
  RebalancePhase,
  WideDirection,
  WidePortfolioLedger,
} from '../db/wide-ledger.ts';
import {
  ceilToIncrement,
  floorToIncrement,
  roundStopForSide,
} from '../risk/position-sizer.ts';
import {
  computeNetRebalanceDeltas,
  type NetRebalanceAction,
  type NetRebalanceDelta,
} from '../strategy/wide-portfolio-b.ts';

export const WIDE_CLIENT_ORDER_ID_MAX = 36;
const EPSILON = 1e-12;

function shortHash(text: string, len: number): string {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, len);
}

function sanitizeToken(raw: string): string {
  return raw.replace(/[^A-Za-z0-9]/g, '');
}

function compactSymbolTag(symbol: string, maxLen: number): string {
  const base = symbol.endsWith('USDT') && symbol.length > 4 ? symbol.slice(0, -4) : symbol;
  const clean = sanitizeToken(base).toUpperCase() || 'SYM';
  if (clean.length <= maxLen) return clean;
  const hashLen = Math.min(4, Math.max(2, maxLen - 2));
  return `${clean.slice(0, maxLen - hashLen)}${shortHash(symbol, hashLen)}`;
}

function compactBatchTag(batchId: string, maxLen: number): string {
  const clean = sanitizeToken(batchId);
  if (clean.length > 0 && clean.length <= maxLen && clean === batchId) return clean;
  return shortHash(batchId, maxLen);
}

function assertValidClientOrderId(id: string): string {
  if (id.length === 0 || id.length > WIDE_CLIENT_ORDER_ID_MAX) {
    throw new Error(`clientOrderId 长度非法 (${id.length} > ${WIDE_CLIENT_ORDER_ID_MAX}): ${id}`);
  }
  return id;
}

/** 宽池执行子单 clientOrderId：tw_wb_<batch>_<sym>_<seq>（总长 <= 36） */
export function makeWideExecOrderId(batchId: string, symbol: string, seq: number): string {
  const seqStr = String(Math.max(0, Math.trunc(seq)));
  const bTag = compactBatchTag(batchId, 8);
  const symMax = Math.max(4, WIDE_CLIENT_ORDER_ID_MAX - ('tw_wb_'.length + bTag.length + 1 + 1 + seqStr.length));
  const sTag = compactSymbolTag(symbol, Math.min(10, symMax));
  const candidate = `tw_wb_${bTag}_${sTag}_${seqStr}`;
  if (candidate.length <= WIDE_CLIENT_ORDER_ID_MAX) return assertValidClientOrderId(candidate);
  return assertValidClientOrderId(`tw_wb_${shortHash(`${batchId}:${symbol}:${seqStr}`, 24)}`);
}

/** 宽池 25% 灾难止损单 clientAlgoId：tw_ws_<sym>_<L|S>_<rev>（总长 <= 36） */
export function makeWideStopOrderId(symbol: string, direction: WideDirection, rev: number): string {
  const dirTag = direction === 'LONG' ? 'L' : 'S';
  const revStr = String(Math.max(1, Math.trunc(rev)));
  const symMax = Math.max(4, WIDE_CLIENT_ORDER_ID_MAX - ('tw_ws_'.length + 1 + dirTag.length + 1 + revStr.length));
  const sTag = compactSymbolTag(symbol, Math.min(16, symMax));
  const candidate = `tw_ws_${sTag}_${dirTag}_${revStr}`;
  if (candidate.length <= WIDE_CLIENT_ORDER_ID_MAX) return assertValidClientOrderId(candidate);
  return assertValidClientOrderId(`tw_ws_${shortHash(`${symbol}:${dirTag}:${revStr}`, 24)}`);
}

/** 宽池熔断紧急全平单 clientOrderId：tw_wf_g<gen>_<sym>_a<attempt>（总长 <= 36） */
export function makeWideFlattenOrderId(riskGeneration: number, symbol: string, attempt: number): string {
  const genTag = `g${Math.max(0, Math.trunc(riskGeneration))}`;
  const attTag = `a${Math.max(1, Math.trunc(attempt))}`;
  const symMax = Math.max(4, WIDE_CLIENT_ORDER_ID_MAX - ('tw_wf_'.length + genTag.length + 1 + 1 + attTag.length));
  const sTag = compactSymbolTag(symbol, Math.min(14, symMax));
  const candidate = `tw_wf_${genTag}_${sTag}_${attTag}`;
  if (candidate.length <= WIDE_CLIENT_ORDER_ID_MAX) return assertValidClientOrderId(candidate);
  return assertValidClientOrderId(`tw_wf_${shortHash(`${riskGeneration}:${symbol}:${attempt}`, 24)}`);
}

export function isWideExecOrderId(clientOrderId: string): boolean {
  return clientOrderId.startsWith('tw_wb_');
}

export function isWideStopOrderId(clientOrderId: string): boolean {
  return clientOrderId.startsWith('tw_ws_');
}

export function isWideFlattenOrderId(clientOrderId: string): boolean {
  return clientOrderId.startsWith('tw_wf_');
}

export type ParsedWideOrderId =
  | { kind: 'EXEC'; batchTag: string; symbolTag: string; seq: number }
  | { kind: 'STOP'; symbolTag: string; direction: WideDirection; rev: number }
  | { kind: 'FLATTEN'; riskGeneration: number; symbolTag: string; attempt: number }
  | null;

export function parseWideOrderId(clientOrderId: string): ParsedWideOrderId {
  const execMatch = /^tw_wb_([A-Za-z0-9]+)_([A-Za-z0-9]+)_(\d+)$/.exec(clientOrderId);
  if (execMatch) {
    return {
      kind: 'EXEC',
      batchTag: execMatch[1]!,
      symbolTag: execMatch[2]!,
      seq: Number(execMatch[3]!),
    };
  }
  const stopMatch = /^tw_ws_([A-Za-z0-9]+)_(L|S)_(\d+)$/.exec(clientOrderId);
  if (stopMatch) {
    return {
      kind: 'STOP',
      symbolTag: stopMatch[1]!,
      direction: stopMatch[2] === 'L' ? 'LONG' : 'SHORT',
      rev: Number(stopMatch[3]!),
    };
  }
  const flattenMatch = /^tw_wf_g(\d+)_([A-Za-z0-9]+)_a(\d+)$/.exec(clientOrderId);
  if (flattenMatch) {
    return {
      kind: 'FLATTEN',
      riskGeneration: Number(flattenMatch[1]!),
      symbolTag: flattenMatch[2]!,
      attempt: Number(flattenMatch[3]!),
    };
  }
  return null;
}

export interface NetRebalancerOptions {
  broker: BrokerAdapter;
  ledger: WidePortfolioLedger;
  config: WidePortfolioConfig;
  portfolioId: string;
  /** 可选：用于持久化止损同步失败等验收事件（-4120/-2019 等）。 */
  db?: Db;
  maxConcurrentPositions?: number;
  /** 单边估算手续费率（如 0.0015 往返成本的 1/2 = 0.00075），用于 position_events 精确核账；缺省 0。 */
  feeRateOneWayPct?: number;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  logger?: (line: string) => void;
}

export interface RebalanceBatchExecuteInput {
  batchId: string;
  barCloseMs: number;
  targetWeights: Readonly<Record<string, number>>;
  equityUsd: number;
  prices: Readonly<Record<string, number>>;
  filters: ReadonlyMap<string, ExchangeSymbolFilters> | Readonly<Record<string, ExchangeSymbolFilters>>;
  universeCount: number;
  freshnessRatio: number;
  allowNewEntries: boolean;
  skipDelay?: boolean;
  maxConcurrentPositions?: number;
  /**
   * V-1：这些标的的逐仓/1× 校验未通过（或被外部改成 2×/CROSS），
   * 本轮只允许 CLOSE / TRIM / FLIP 平旧腿，禁止 ADD / OPEN / FLIP 开新腿。
   */
  blockedAddSymbols?: readonly string[];
}

export interface RebalanceLegResult {
  symbol: string;
  direction: WideDirection;
  action: NetRebalanceAction;
  phase: 'CLOSING' | 'TRIMMING' | 'OPENING';
  side: OrderSide;
  reduceOnly: boolean;
  targetQty: number;
  filledQty: number;
  avgPrice: number | null;
  arrivalPrice: number;
  slippageBps: number | null;
  status: 'FILLED' | 'PARTIAL' | 'SKIPPED' | 'ABORTED' | 'FAILED';
  reason?: string;
  gtxFilledQty: number;
  marketFilledQty: number;
  stopSynced: boolean;
}

export interface RebalanceBatchResult {
  batchId: string;
  portfolioId: string;
  riskGeneration: number;
  phase: RebalancePhase;
  aborted: boolean;
  abortReason: string | null;
  plannedOrders: number;
  executedOrders: number;
  skippedMinNotional: number;
  skippedSpread: number;
  avgSlippageBps: number;
  legs: RebalanceLegResult[];
}

export interface StopSyncResult {
  status: 'NONE' | 'ACTIVE' | 'SUPERSEDED_PENDING_CANCEL' | 'UNCHANGED';
  activeStopClientId: string | null;
  activeStopAlgoId: string | null;
  supersededStopClientId: string | null;
  stopPrice: number | null;
}

interface PlannedLeg {
  symbol: string;
  direction: WideDirection;
  action: NetRebalanceAction;
  eventType: PositionEventType;
  phase: 'CLOSING' | 'TRIMMING' | 'OPENING';
  side: OrderSide;
  reduceOnly: boolean;
  targetQty: number;
  isFlipOpen?: boolean;
}

function getFilterFromCollection(
  filters: ReadonlyMap<string, ExchangeSymbolFilters> | Readonly<Record<string, ExchangeSymbolFilters>>,
  symbol: string,
): ExchangeSymbolFilters | undefined {
  if (filters instanceof Map) return filters.get(symbol);
  return (filters as Readonly<Record<string, ExchangeSymbolFilters>>)[symbol];
}

function buildMinNotionalMap(
  filters: ReadonlyMap<string, ExchangeSymbolFilters> | Readonly<Record<string, ExchangeSymbolFilters>>,
): Record<string, number> {
  const out: Record<string, number> = {};
  if (filters instanceof Map) {
    for (const [symbol, f] of filters.entries()) out[symbol] = f.minNotional;
  } else {
    for (const [symbol, f] of Object.entries(filters)) out[symbol] = f.minNotional;
  }
  return out;
}

function computeSlippageBps(side: OrderSide, arrivalPrice: number, avgFillPrice: number): number | null {
  if (!(arrivalPrice > 0) || !(avgFillPrice > 0)) return null;
  return side === 'BUY'
    ? ((avgFillPrice - arrivalPrice) / arrivalPrice) * 10_000
    : ((arrivalPrice - avgFillPrice) / arrivalPrice) * 10_000;
}

export class NetRebalancer {
  private readonly broker: BrokerAdapter;
  private readonly ledger: WidePortfolioLedger;
  private readonly config: WidePortfolioConfig;
  private readonly portfolioId: string;
  private readonly db: Db | null;
  private readonly defaultMaxConcurrentPositions: number;
  private readonly feeRateOneWayPct: number;
  private readonly clock: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly logger: (line: string) => void;
  private readonly stopRevCounters = new Map<string, number>();

  constructor(options: NetRebalancerOptions) {
    this.broker = options.broker;
    this.ledger = options.ledger;
    this.config = options.config;
    this.portfolioId = options.portfolioId;
    this.db = options.db ?? null;
    const derivedMax =
      options.config.legAMaxPositions +
      (options.config.legBWeight > EPSILON ? options.config.legBKPerSide * 2 : 0);
    this.defaultMaxConcurrentPositions = Math.max(
      1,
      Math.trunc(options.maxConcurrentPositions ?? Math.min(36, derivedMax)),
    );
    this.feeRateOneWayPct = Math.max(0, options.feeRateOneWayPct ?? 0);
    this.clock = options.clock ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? (() => Math.random());
    this.logger = options.logger ?? (() => {});
  }

  /** 计算整点后 +executionDelayMinutes 分钟 + [0, executionJitterMaxSeconds] 秒随机抖动的剩余等待毫秒数（>=0）。 */
  computeExecutionDelayMs(barCloseMs: number, nowMs = this.clock()): number {
    const baseDelayMs = Math.max(0, this.config.executionDelayMinutes) * 60_000;
    const jitterMaxMs = Math.max(0, this.config.executionJitterMaxSeconds) * 1_000;
    const sample = Math.min(1, Math.max(0, this.random()));
    const jitterMs = Math.round(sample * jitterMaxMs);
    const targetExecMs = barCloseMs + baseDelayMs + jitterMs;
    return Math.max(0, targetExecMs - nowMs);
  }

  private nextStopRevision(symbol: string, direction: WideDirection, existingClientId: string | null): number {
    const key = `${symbol}:${direction}`;
    let current = this.stopRevCounters.get(key) ?? 0;
    if (existingClientId) {
      const parsed = parseWideOrderId(existingClientId);
      if (parsed?.kind === 'STOP') {
        current = Math.max(current, parsed.rev);
      } else {
        const trailing = /_(\d+)$/.exec(existingClientId);
        if (trailing) current = Math.max(current, Number(trailing[1]!));
      }
    }
    const next = current + 1;
    this.stopRevCounters.set(key, next);
    return next;
  }

  /**
   * 25% 灾难止损单活状态机：
   *   - 仓位归零：撤销既有 active 与 superseded 止损单，清空状态；
   *   - 仓位存活：先挂新止损 → markStopActive →（若有旧单）markStopSuperseded → 撤旧单 → clearSupersededStop；
   *     若撤旧单失败，保留 SUPERSEDED_PENDING_CANCEL 交由 Reconciler 后续收敛，绝不丢保护。
   */
  async syncCatastrophicStop(
    symbol: string,
    direction: WideDirection,
    filter: ExchangeSymbolFilters,
  ): Promise<StopSyncResult> {
    const pos = this.ledger.getPosition(this.portfolioId, symbol, direction);
    const nowMs = this.clock();

    if (!pos) {
      return {
        status: 'NONE',
        activeStopClientId: null,
        activeStopAlgoId: null,
        supersededStopClientId: null,
        stopPrice: null,
      };
    }

    // 仓位归零：撤销所有残留保护单并清空止损字段
    if (!(pos.qty > EPSILON) || pos.status === 'CLOSED') {
      const oldActiveClientId = pos.active_stop_client_id;
      const oldActiveAlgoId = pos.active_stop_algo_id;
      const oldSupersededClientId = pos.superseded_stop_client_id;
      let pendingCancelAlgoId: string | null = null;
      let pendingCancelClientId: string | null = null;

      if (oldSupersededClientId) {
        try {
          await this.broker.cancelOrder(symbol, oldSupersededClientId);
        } catch (error) {
          this.logger(
            `[net-rebalancer] 平仓后撤旧 superseded 止损失败 ${symbol}/${oldSupersededClientId}: ${(error as Error).message}`,
          );
          pendingCancelAlgoId = pos.superseded_stop_algo_id;
          pendingCancelClientId = oldSupersededClientId;
        }
      }
      if (oldActiveClientId) {
        try {
          await this.broker.cancelOrder(symbol, oldActiveClientId);
        } catch (error) {
          this.logger(
            `[net-rebalancer] 平仓后撤旧 active 止损失败 ${symbol}/${oldActiveClientId}: ${(error as Error).message}`,
          );
          pendingCancelAlgoId = oldActiveAlgoId;
          pendingCancelClientId = oldActiveClientId;
        }
      }

      this.ledger.markStopActive(this.portfolioId, symbol, direction, null, null, null, this.clock());
      if (pendingCancelClientId) {
        this.ledger.markStopSuperseded(
          this.portfolioId,
          symbol,
          direction,
          pendingCancelAlgoId,
          pendingCancelClientId,
          this.clock(),
        );
        return {
          status: 'SUPERSEDED_PENDING_CANCEL',
          activeStopClientId: null,
          activeStopAlgoId: null,
          supersededStopClientId: pendingCancelClientId,
          stopPrice: null,
        };
      }
      return {
        status: 'NONE',
        activeStopClientId: null,
        activeStopAlgoId: null,
        supersededStopClientId: null,
        stopPrice: null,
      };
    }

    // 仓位存活：按 avg_entry_price ± catastrophicStopPct 计算保守取整触发价
    if (!(pos.avg_entry_price !== null && pos.avg_entry_price > 0)) {
      throw new Error(`持仓 ${symbol}/${direction} 缺少有效 avg_entry_price，无法挂灾难止损`);
    }

    const rawStopPrice =
      direction === 'LONG'
        ? pos.avg_entry_price * (1 - this.config.catastrophicStopPct)
        : pos.avg_entry_price * (1 + this.config.catastrophicStopPct);
    const stopPrice =
      filter.tickSize > 0 ? roundStopForSide(direction, rawStopPrice, filter.tickSize) : rawStopPrice;
    if (!(stopPrice > 0)) {
      throw new Error(`持仓 ${symbol}/${direction} 计算止损价非法: ${stopPrice}`);
    }

    // CLOSE_POSITION 模式下若触发价未变且已有 ACTIVE 止损，无需无意义撤重挂
    if (
      this.config.stopProtocol === 'CLOSE_POSITION' &&
      pos.active_stop_client_id &&
      pos.stop_state === 'ACTIVE' &&
      pos.stop_price !== null &&
      Math.abs(pos.stop_price - stopPrice) < 1e-12
    ) {
      return {
        status: 'UNCHANGED',
        activeStopClientId: pos.active_stop_client_id,
        activeStopAlgoId: pos.active_stop_algo_id,
        supersededStopClientId: null,
        stopPrice: pos.stop_price,
      };
    }

    const closeSide: OrderSide = direction === 'LONG' ? 'SELL' : 'BUY';
    const rev = this.nextStopRevision(symbol, direction, pos.active_stop_client_id);
    const newClientId = makeWideStopOrderId(symbol, direction, rev);

    let stopRequest: CreateOrderRequest;
    if (this.config.stopProtocol === 'CLOSE_POSITION') {
      stopRequest = {
        symbol,
        side: closeSide,
        type: 'STOP_MARKET',
        closePosition: true,
        stopPrice,
        workingType: 'MARK_PRICE',
        priceProtect: true,
        clientOrderId: newClientId,
      };
    } else {
      const stopQty = filter.stepSize > 0 ? floorToIncrement(pos.qty, filter.stepSize) : pos.qty;
      if (!(stopQty > 0)) {
        throw new Error(`持仓 ${symbol}/${direction} 量化止损数量为 0 (qty=${pos.qty})`);
      }
      stopRequest = {
        symbol,
        side: closeSide,
        type: 'STOP_MARKET',
        quantity: stopQty,
        reduceOnly: true,
        stopPrice,
        workingType: 'MARK_PRICE',
        priceProtect: true,
        clientOrderId: newClientId,
      };
    }

    // 1. 先挂新止损（新单未确认前绝不撤旧单）
    let newOrder: OrderSnapshot;
    try {
      newOrder = await this.broker.createOrder(stopRequest);
    } catch (error) {
      const code = error instanceof BrokerError ? error.code : null;
      if (this.db) {
        try {
          insertEngineEvent(this.db, {
            atMs: this.clock(),
            traceId: systemTraceId('WIDE_STOP_SYNC_FAILED', this.clock()),
            kind: 'WIDE_STOP_SYNC_FAILED',
            symbol,
            detail: {
              symbol,
              direction,
              code,
              stopProtocol: this.config.stopProtocol,
              message: (error as Error).message.slice(0, 400),
            },
          });
        } catch {
          // 验收留痕失败不得掩盖原始下单错误
        }
      }
      throw error;
    }
    const newAlgoId = newOrder.exchangeOrderId;
    const oldActiveAlgoId = pos.active_stop_algo_id;
    const oldActiveClientId = pos.active_stop_client_id;

    // 2. 先更新 active，再 markStopSuperseded（避免 markStopActive 把 superseded 字段清零）
    this.ledger.markStopActive(
      this.portfolioId,
      symbol,
      direction,
      newAlgoId,
      newClientId,
      stopPrice,
      this.clock(),
    );

    if (!oldActiveClientId) {
      return {
        status: 'ACTIVE',
        activeStopClientId: newClientId,
        activeStopAlgoId: newAlgoId,
        supersededStopClientId: null,
        stopPrice,
      };
    }

    this.ledger.markStopSuperseded(
      this.portfolioId,
      symbol,
      direction,
      oldActiveAlgoId,
      oldActiveClientId,
      this.clock(),
    );

    // 3. 再撤旧止损；撤单成功则 clearSupersededStop，失败则保留 SUPERSEDED_PENDING_CANCEL 交由 Reconciler 收敛
    try {
      await this.broker.cancelOrder(symbol, oldActiveClientId);
      this.ledger.clearSupersededStop(this.portfolioId, symbol, direction, this.clock());
      return {
        status: 'ACTIVE',
        activeStopClientId: newClientId,
        activeStopAlgoId: newAlgoId,
        supersededStopClientId: null,
        stopPrice,
      };
    } catch (error) {
      this.logger(
        `[net-rebalancer] 撤旧止损失败，保留 SUPERSEDED_PENDING_CANCEL ${symbol}/${oldActiveClientId}: ${(error as Error).message}`,
      );
      return {
        status: 'SUPERSEDED_PENDING_CANCEL',
        activeStopClientId: newClientId,
        activeStopAlgoId: newAlgoId,
        supersededStopClientId: oldActiveClientId,
        stopPrice,
      };
    }
  }

  /** 从 /fapi/v1/userTrades 取本腿真实手续费（USD）；任一步不可用返回 null，调用方退回估算。 */
  private async resolveActualFeeUsd(params: {
    symbol: string;
    clientOrderIds: ReadonlySet<string>;
    exchangeOrderIds: ReadonlySet<string>;
    startTimeMs: number;
    endTimeMs: number;
  }): Promise<number | null> {
    if (!this.broker.getUserTrades) return null;
    if (params.clientOrderIds.size === 0 && params.exchangeOrderIds.size === 0) return null;
    try {
      const trades = await this.broker.getUserTrades(params.symbol, {
        startTimeMs: Math.max(0, params.startTimeMs - 60_000),
        endTimeMs: params.endTimeMs + 60_000,
        limit: 1000,
      });
      const scoped = trades.filter(
        (trade) =>
          params.clientOrderIds.has(trade.clientOrderId) ||
          params.exchangeOrderIds.has(trade.orderId),
      );
      if (scoped.length === 0) return null;
      const byAsset = new Map<string, number>();
      for (const trade of scoped) {
        if (!(trade.commission > 0)) continue;
        const asset = trade.commissionAsset || 'USDT';
        byAsset.set(asset, (byAsset.get(asset) ?? 0) + trade.commission);
      }
      let total = 0;
      for (const [asset, amount] of byAsset) {
        const price = await this.assetPriceUsd(asset);
        if (price === null) return null;
        total += amount * price;
      }
      return Math.round(total * 1e6) / 1e6;
    } catch (error) {
      this.logger(`[net-rebalancer] userTrades 手续费回填失败 ${params.symbol}: ${(error as Error).message}`);
      return null;
    }
  }

  /** BNB 抵扣等非稳定币手续费按 XUSDT 标记价折算为 USD。 */
  private async assetPriceUsd(asset: string): Promise<number | null> {
    if (asset === 'USDT' || asset === 'USDC' || asset === 'BUSD' || asset === 'FDUSD') return 1;
    try {
      const index = await this.broker.getPremiumIndex(`${asset}USDT`);
      return index.markPrice > 0 ? index.markPrice : null;
    } catch {
      return null;
    }
  }

  private async cancelOrderQuietly(symbol: string, clientOrderId: string): Promise<void> {
    try {
      await this.broker.cancelOrder(symbol, clientOrderId);
    } catch (error) {
      if (error instanceof BrokerError && (error.code === -2011 || error.code === -2013)) {
        return;
      }
      this.logger(`[net-rebalancer] 撤单异常 ${symbol}/${clientOrderId}: ${(error as Error).message}`);
    }
  }

  private async safeQueryOrder(symbol: string, clientOrderId: string): Promise<OrderSnapshot | null> {
    try {
      return await this.broker.queryOrder(symbol, clientOrderId);
    } catch (error) {
      this.logger(`[net-rebalancer] 查单异常 ${symbol}/${clientOrderId}: ${(error as Error).message}`);
      return null;
    }
  }

  /**
   * 单腿微结构执行引擎：点差门禁 → Post-Only(GTX) 盘口追单 → 超时市价兜底 → 记账 + 同步灾难止损。
   */
  private async executeLegWithPostOnlyChase(params: {
    batchId: string;
    batchRiskGeneration: number;
    leg: PlannedLeg;
    refPrice: number;
    filter: ExchangeSymbolFilters;
    nextSeq: () => number;
  }): Promise<{ result: RebalanceLegResult; preempted: boolean; skippedMinNotional: boolean; skippedSpread: boolean }> {
    const { batchId, batchRiskGeneration, leg, refPrice, filter, nextSeq } = params;
    const isPreempted = () => this.ledger.getRiskGeneration() !== batchRiskGeneration;

    const quantizedQty = filter.stepSize > 0 ? floorToIncrement(leg.targetQty, filter.stepSize) : leg.targetQty;
    if (!(quantizedQty > EPSILON) || quantizedQty < filter.minQty) {
      return {
        preempted: false,
        skippedMinNotional: !leg.reduceOnly,
        skippedSpread: false,
        result: {
          symbol: leg.symbol,
          direction: leg.direction,
          action: leg.action,
          phase: leg.phase,
          side: leg.side,
          reduceOnly: leg.reduceOnly,
          targetQty: leg.targetQty,
          filledQty: 0,
          avgPrice: null,
          arrivalPrice: refPrice,
          slippageBps: null,
          status: 'SKIPPED',
          reason: leg.reduceOnly ? 'DUST_BELOW_MIN_QTY' : 'BELOW_MIN_QTY',
          gtxFilledQty: 0,
          marketFilledQty: 0,
          stopSynced: false,
        },
      };
    }

    if (!leg.reduceOnly && quantizedQty * refPrice + EPSILON < filter.minNotional) {
      return {
        preempted: false,
        skippedMinNotional: true,
        skippedSpread: false,
        result: {
          symbol: leg.symbol,
          direction: leg.direction,
          action: leg.action,
          phase: leg.phase,
          side: leg.side,
          reduceOnly: false,
          targetQty: quantizedQty,
          filledQty: 0,
          avgPrice: null,
          arrivalPrice: refPrice,
          slippageBps: null,
          status: 'SKIPPED',
          reason: 'BELOW_MIN_NOTIONAL',
          gtxFilledQty: 0,
          marketFilledQty: 0,
          stopSynced: false,
        },
      };
    }

    if (isPreempted()) {
      return {
        preempted: true,
        skippedMinNotional: false,
        skippedSpread: false,
        result: {
          symbol: leg.symbol,
          direction: leg.direction,
          action: leg.action,
          phase: leg.phase,
          side: leg.side,
          reduceOnly: leg.reduceOnly,
          targetQty: quantizedQty,
          filledQty: 0,
          avgPrice: null,
          arrivalPrice: refPrice,
          slippageBps: null,
          status: 'ABORTED',
          reason: 'RISK_GENERATION_PREEMPTED',
          gtxFilledQty: 0,
          marketFilledQty: 0,
          stopSynced: false,
        },
      };
    }

    // 盘口点差检查（新开/加仓必须 <= maxSpreadBps）
    let initialTicker: BookTicker | null = null;
    try {
      initialTicker = await this.broker.getBookTicker(leg.symbol);
    } catch (error) {
      if (!leg.reduceOnly) {
        return {
          preempted: false,
          skippedMinNotional: false,
          skippedSpread: true,
          result: {
            symbol: leg.symbol,
            direction: leg.direction,
            action: leg.action,
            phase: leg.phase,
            side: leg.side,
            reduceOnly: false,
            targetQty: quantizedQty,
            filledQty: 0,
            avgPrice: null,
            arrivalPrice: refPrice,
            slippageBps: null,
            status: 'SKIPPED',
            reason: `BOOK_TICKER_ERROR:${(error as Error).message}`,
            gtxFilledQty: 0,
            marketFilledQty: 0,
            stopSynced: false,
          },
        };
      }
    }

    let arrivalPrice = refPrice;
    if (initialTicker && initialTicker.bidPrice > 0 && initialTicker.askPrice > 0) {
      const mid = (initialTicker.bidPrice + initialTicker.askPrice) / 2;
      if (mid > 0) {
        arrivalPrice = mid;
        const spreadBps = ((initialTicker.askPrice - initialTicker.bidPrice) / mid) * 10_000;
        if (!leg.reduceOnly && (initialTicker.askPrice < initialTicker.bidPrice || spreadBps > this.config.maxSpreadBps)) {
          return {
            preempted: false,
            skippedMinNotional: false,
            skippedSpread: true,
            result: {
              symbol: leg.symbol,
              direction: leg.direction,
              action: leg.action,
              phase: leg.phase,
              side: leg.side,
              reduceOnly: false,
              targetQty: quantizedQty,
              filledQty: 0,
              avgPrice: null,
              arrivalPrice,
              slippageBps: null,
              status: 'SKIPPED',
              reason: `SPREAD_TOO_WIDE(${spreadBps.toFixed(1)}bps>${this.config.maxSpreadBps}bps)`,
              gtxFilledQty: 0,
              marketFilledQty: 0,
              stopSynced: false,
            },
          };
        }
      }
    }

    let totalFilledQty = 0;
    let totalFilledNotional = 0;
    let gtxFilledQty = 0;
    let marketFilledQty = 0;
    let lastClientOrderId: string | null = null;
    let lastExchangeOrderId: string | null = null;
    let preempted = false;
    let fatalErrorReason: string | undefined;
    /**
     * P0-A：任一笔下单/撤单的终态无法确认时置位。
     * 一旦置位，本腿禁止市价兜底——宁可欠配一轮交给对账收敛，也绝不猜测后重复成交。
     */
    let unknownOutcome = false;
    const submittedClientIds = new Set<string>();
    const submittedExchangeIds = new Set<string>();
    const legStartedAtMs = this.clock();

    const remainingQtyOf = () => {
      const rem = Math.max(0, quantizedQty - totalFilledQty);
      return filter.stepSize > 0 ? floorToIncrement(rem, filter.stepSize) : rem;
    };

    // 1. Post-Only (GTX) 盘口追单阶段
    const chaseDurationMs = Math.max(0, this.config.postOnlyChaseSeconds) * 1_000;
    const repriceIntervalMs = Math.max(1, this.config.postOnlyRepriceIntervalMs);

    if (chaseDurationMs > 0) {
      const chaseStartMs = this.clock();
      let sleptMs = 0;
      const remainingChaseMs = () => Math.max(0, chaseDurationMs - Math.max(this.clock() - chaseStartMs, sleptMs));
      const maxRounds = Math.max(2, Math.ceil(chaseDurationMs / repriceIntervalMs) + 4);
      let round = 0;
      let cachedTicker: BookTicker | null = initialTicker;

      while (remainingQtyOf() >= filter.minQty && remainingChaseMs() > 0 && round < maxRounds) {
        round += 1;
        if (isPreempted()) {
          preempted = true;
          break;
        }

        let ticker = cachedTicker;
        cachedTicker = null;
        if (!ticker) {
          try {
            ticker = await this.broker.getBookTicker(leg.symbol);
          } catch {
            break;
          }
        }
        if (!(ticker.bidPrice > 0 && ticker.askPrice > 0)) break;

        const limitPrice =
          leg.side === 'BUY'
            ? (filter.tickSize > 0 ? floorToIncrement(ticker.bidPrice, filter.tickSize) : ticker.bidPrice)
            : (filter.tickSize > 0 ? ceilToIncrement(ticker.askPrice, filter.tickSize) : ticker.askPrice);
        if (!(limitPrice > 0)) break;

        const attemptQty = remainingQtyOf();
        if (attemptQty < filter.minQty) break;
        if (!leg.reduceOnly && attemptQty * limitPrice + EPSILON < filter.minNotional) break;

        // 下单前强检 risk_generation
        if (isPreempted()) {
          preempted = true;
          break;
        }

        const clientOrderId = makeWideExecOrderId(batchId, leg.symbol, nextSeq());
        submittedClientIds.add(clientOrderId);
        const submitAtMs = this.clock();
        this.ledger.upsertExecutionOrder({
          clientOrderId,
          batchId,
          portfolioId: this.portfolioId,
          symbol: leg.symbol,
          side: leg.side,
          reduceOnly: leg.reduceOnly,
          orderType: 'GTX',
          targetQty: attemptQty,
          filledQty: 0,
          avgPrice: null,
          status: 'SUBMITTING',
          createdAtMs: submitAtMs,
          updatedAtMs: submitAtMs,
        });

        let order: OrderSnapshot | null = null;
        try {
          order = await this.broker.createOrder({
            symbol: leg.symbol,
            side: leg.side,
            type: 'LIMIT',
            timeInForce: 'GTX',
            price: limitPrice,
            quantity: attemptQty,
            reduceOnly: leg.reduceOnly,
            clientOrderId,
          });
        } catch (error) {
          const code = error instanceof BrokerError ? error.code : null;
          if (error instanceof BrokerError && code === -5022) {
            // Post-Only 会立即吃单被拒：记录并等下一轮重挂
            this.ledger.upsertExecutionOrder({
              clientOrderId,
              batchId,
              portfolioId: this.portfolioId,
              symbol: leg.symbol,
              side: leg.side,
              reduceOnly: leg.reduceOnly,
              orderType: 'GTX',
              targetQty: attemptQty,
              filledQty: 0,
              avgPrice: null,
              status: 'REJECTED_GTX',
              errorCode: '-5022',
              createdAtMs: submitAtMs,
              updatedAtMs: this.clock(),
            });
            const waitMs = Math.min(repriceIntervalMs, remainingChaseMs());
            if (waitMs > 0) {
              await this.sleep(waitMs);
              sleptMs += waitMs;
            }
            continue;
          }
          if (error instanceof BrokerError && error.isUnknownOutcome) {
            order = await this.safeQueryOrder(leg.symbol, clientOrderId);
            if (!order) {
              this.ledger.upsertExecutionOrder({
                clientOrderId,
                batchId,
                portfolioId: this.portfolioId,
                symbol: leg.symbol,
                side: leg.side,
                reduceOnly: leg.reduceOnly,
                orderType: 'GTX',
                targetQty: attemptQty,
                filledQty: 0,
                avgPrice: null,
                status: 'UNKNOWN',
                errorCode: code !== null ? String(code) : error.kind,
                createdAtMs: submitAtMs,
                updatedAtMs: this.clock(),
              });
              // P0-A：下单结果未知 → 禁止本腿后续任何市价兜底
              unknownOutcome = true;
              break;
            }
          } else {
            this.ledger.upsertExecutionOrder({
              clientOrderId,
              batchId,
              portfolioId: this.portfolioId,
              symbol: leg.symbol,
              side: leg.side,
              reduceOnly: leg.reduceOnly,
              orderType: 'GTX',
              targetQty: attemptQty,
              filledQty: 0,
              avgPrice: null,
              status: 'ERROR',
              errorCode: code !== null ? String(code) : (error as Error).message.slice(0, 64),
              createdAtMs: submitAtMs,
              updatedAtMs: this.clock(),
            });
            if (!leg.reduceOnly) {
              fatalErrorReason = (error as Error).message;
            }
            break;
          }
        }

        if (!order) break;

        this.ledger.upsertExecutionOrder({
          clientOrderId,
          batchId,
          portfolioId: this.portfolioId,
          symbol: leg.symbol,
          side: leg.side,
          reduceOnly: leg.reduceOnly,
          orderType: 'GTX',
          targetQty: attemptQty,
          filledQty: order.executedQty,
          avgPrice: order.avgPrice > 0 ? order.avgPrice : null,
          status: order.status,
          exchangeOrderId: order.exchangeOrderId,
          createdAtMs: submitAtMs,
          updatedAtMs: this.clock(),
        });

        const recordOrderFill = (snap: OrderSnapshot) => {
          if (snap.exchangeOrderId) submittedExchangeIds.add(snap.exchangeOrderId);
          if (snap.executedQty > EPSILON) {
            const fillPx = snap.avgPrice > 0 ? snap.avgPrice : limitPrice;
            totalFilledQty += snap.executedQty;
            gtxFilledQty += snap.executedQty;
            totalFilledNotional += snap.executedQty * fillPx;
            lastClientOrderId = clientOrderId;
            lastExchangeOrderId = snap.exchangeOrderId ?? lastExchangeOrderId;
          }
        };

        if (order.status === 'FILLED') {
          recordOrderFill(order);
          break;
        }
        if (order.status === 'CANCELED' || order.status === 'EXPIRED' || order.status === 'REJECTED') {
          recordOrderFill(order);
          const waitMs = Math.min(repriceIntervalMs, remainingChaseMs());
          if (waitMs > 0) {
            await this.sleep(waitMs);
            sleptMs += waitMs;
          }
          continue;
        }

        // 挂单在簿：每 postOnlyRepriceIntervalMs 轮询成交与盘口漂移，超时或漂移则撤单并查精确终态
        let activeOrder = order;
        let pollGuards = 0;
        while (pollGuards < maxRounds) {
          pollGuards += 1;
          const waitMs = Math.min(repriceIntervalMs, remainingChaseMs());
          if (waitMs > 0) {
            await this.sleep(waitMs);
            sleptMs += waitMs;
          }

          const polled = await this.safeQueryOrder(leg.symbol, clientOrderId);
          if (polled) activeOrder = polled;

          if (
            activeOrder.status === 'FILLED' ||
            activeOrder.status === 'CANCELED' ||
            activeOrder.status === 'EXPIRED' ||
            activeOrder.status === 'REJECTED'
          ) {
            this.ledger.upsertExecutionOrder({
              clientOrderId,
              batchId,
              portfolioId: this.portfolioId,
              symbol: leg.symbol,
              side: leg.side,
              reduceOnly: leg.reduceOnly,
              orderType: 'GTX',
              targetQty: attemptQty,
              filledQty: activeOrder.executedQty,
              avgPrice: activeOrder.avgPrice > 0 ? activeOrder.avgPrice : null,
              status: activeOrder.status,
              exchangeOrderId: activeOrder.exchangeOrderId,
              createdAtMs: submitAtMs,
              updatedAtMs: this.clock(),
            });
            recordOrderFill(activeOrder);
            break;
          }

          const timedOut = remainingChaseMs() <= 0;
          const hitPreempt = isPreempted();
          let drifted = false;
          if (!timedOut && !hitPreempt) {
            try {
              const latestTicker = await this.broker.getBookTicker(leg.symbol);
              cachedTicker = latestTicker;
              const nextPrice =
                leg.side === 'BUY'
                  ? (filter.tickSize > 0 ? floorToIncrement(latestTicker.bidPrice, filter.tickSize) : latestTicker.bidPrice)
                  : (filter.tickSize > 0 ? ceilToIncrement(latestTicker.askPrice, filter.tickSize) : latestTicker.askPrice);
              if (nextPrice > 0 && Math.abs(nextPrice - limitPrice) > EPSILON) {
                drifted = true;
              }
            } catch {
              drifted = true;
            }
          }

          if (hitPreempt || timedOut || drifted) {
            await this.cancelOrderQuietly(leg.symbol, clientOrderId);
            // P0-A：撤单后必须确认终态。查单失败 ⇒ 成交与否未知，绝不能用撤单前的陈旧快照
            // 推断残量再市价兜底（撤单瞬间成交会让非 reduceOnly 腿双倍开仓）。
            const queried = await this.safeQueryOrder(leg.symbol, clientOrderId);
            const finalResolved = queried !== null;
            const finalSnap = queried ?? activeOrder;
            const stillLive =
              finalSnap.status === 'NEW' || finalSnap.status === 'PARTIALLY_FILLED';
            this.ledger.upsertExecutionOrder({
              clientOrderId,
              batchId,
              portfolioId: this.portfolioId,
              symbol: leg.symbol,
              side: leg.side,
              reduceOnly: leg.reduceOnly,
              orderType: 'GTX',
              targetQty: attemptQty,
              filledQty: finalSnap.executedQty,
              avgPrice: finalSnap.avgPrice > 0 ? finalSnap.avgPrice : null,
              status: finalResolved ? finalSnap.status : 'UNKNOWN',
              exchangeOrderId: finalSnap.exchangeOrderId,
              createdAtMs: submitAtMs,
              updatedAtMs: this.clock(),
            });
            recordOrderFill(finalSnap);
            if (!finalResolved || stillLive) {
              // 终态未知，或撤单未生效仍有成交可能 → 禁止兜底，交给对账收敛
              unknownOutcome = true;
            }
            if (hitPreempt) preempted = true;
            break;
          }
        }

        if (preempted) break;
      }
    }

    // 2. 超时残量市价兜底
    const fallbackQty = remainingQtyOf();
    const canFallback =
      !preempted &&
      !fatalErrorReason &&
      !unknownOutcome &&
      fallbackQty >= filter.minQty &&
      (leg.reduceOnly || fallbackQty * arrivalPrice + EPSILON >= filter.minNotional);

    if (canFallback) {
      if (isPreempted()) {
        preempted = true;
      } else {
        const clientOrderId = makeWideExecOrderId(batchId, leg.symbol, nextSeq());
        submittedClientIds.add(clientOrderId);
        const submitAtMs = this.clock();
        this.ledger.upsertExecutionOrder({
          clientOrderId,
          batchId,
          portfolioId: this.portfolioId,
          symbol: leg.symbol,
          side: leg.side,
          reduceOnly: leg.reduceOnly,
          orderType: 'MARKET',
          targetQty: fallbackQty,
          filledQty: 0,
          avgPrice: null,
          status: 'SUBMITTING',
          createdAtMs: submitAtMs,
          updatedAtMs: submitAtMs,
        });

        let marketOrder: OrderSnapshot | null = null;
        try {
          marketOrder = await this.broker.createOrder({
            symbol: leg.symbol,
            side: leg.side,
            type: 'MARKET',
            quantity: fallbackQty,
            reduceOnly: leg.reduceOnly,
            clientOrderId,
          });
        } catch (error) {
          const code = error instanceof BrokerError ? error.code : null;
          if (error instanceof BrokerError && error.isUnknownOutcome) {
            marketOrder = await this.safeQueryOrder(leg.symbol, clientOrderId);
          }
          if (!marketOrder) {
            this.ledger.upsertExecutionOrder({
              clientOrderId,
              batchId,
              portfolioId: this.portfolioId,
              symbol: leg.symbol,
              side: leg.side,
              reduceOnly: leg.reduceOnly,
              orderType: 'MARKET',
              targetQty: fallbackQty,
              filledQty: 0,
              avgPrice: null,
              status: 'ERROR',
              errorCode: code !== null ? String(code) : (error as Error).message.slice(0, 64),
              createdAtMs: submitAtMs,
              updatedAtMs: this.clock(),
            });
            fatalErrorReason = (error as Error).message;
          }
        }

        if (marketOrder) {
          if (marketOrder.exchangeOrderId) submittedExchangeIds.add(marketOrder.exchangeOrderId);
          const executed = marketOrder.executedQty > EPSILON ? marketOrder.executedQty : 0;
          const fillPx = marketOrder.avgPrice > 0 ? marketOrder.avgPrice : arrivalPrice;
          this.ledger.upsertExecutionOrder({
            clientOrderId,
            batchId,
            portfolioId: this.portfolioId,
            symbol: leg.symbol,
            side: leg.side,
            reduceOnly: leg.reduceOnly,
            orderType: 'MARKET',
            targetQty: fallbackQty,
            filledQty: executed,
            avgPrice: executed > 0 ? fillPx : null,
            status: marketOrder.status,
            exchangeOrderId: marketOrder.exchangeOrderId,
            createdAtMs: submitAtMs,
            updatedAtMs: this.clock(),
          });
          if (executed > EPSILON) {
            totalFilledQty += executed;
            marketFilledQty += executed;
            totalFilledNotional += executed * fillPx;
            lastClientOrderId = clientOrderId;
            lastExchangeOrderId = marketOrder.exchangeOrderId ?? lastExchangeOrderId;
          }
        }
      }
    }

    // 3. 写入账本成交事件并同步 25% 灾难止损
    let avgPrice: number | null = null;
    let slippageBps: number | null = null;
    let stopSynced = false;

    if (totalFilledQty > EPSILON) {
      avgPrice = totalFilledNotional / totalFilledQty;
      slippageBps = computeSlippageBps(leg.side, arrivalPrice, avgPrice);
      const qtyDelta = leg.reduceOnly ? -totalFilledQty : totalFilledQty;
      const estimatedFeeUsd = totalFilledNotional * this.feeRateOneWayPct;
      const actualFeeUsd = await this.resolveActualFeeUsd({
        symbol: leg.symbol,
        clientOrderIds: submittedClientIds,
        exchangeOrderIds: submittedExchangeIds,
        startTimeMs: legStartedAtMs,
        endTimeMs: this.clock(),
      });
      this.ledger.applyFillEvent({
        portfolioId: this.portfolioId,
        batchId,
        symbol: leg.symbol,
        direction: leg.direction,
        eventType: leg.eventType,
        qtyDelta,
        price: avgPrice,
        notionalUsd: totalFilledNotional,
        feeUsd: actualFeeUsd ?? estimatedFeeUsd,
        clientOrderId: lastClientOrderId,
        exchangeOrderId: lastExchangeOrderId,
        slippageBps,
        createdAtMs: this.clock(),
      });

      if (!preempted && !isPreempted()) {
        try {
          await this.syncCatastrophicStop(leg.symbol, leg.direction, filter);
          stopSynced = true;
        } catch (error) {
          this.logger(
            `[net-rebalancer] 同步灾难止损失败 ${leg.symbol}/${leg.direction}: ${(error as Error).message}`,
          );
        }
      }
    }

    const fullyFilled = totalFilledQty + filter.minQty > quantizedQty || Math.abs(quantizedQty - totalFilledQty) <= EPSILON;
    const legReason = preempted
      ? 'RISK_GENERATION_PREEMPTED'
      : unknownOutcome
        ? 'UNKNOWN_FINAL_STATE'
        : fatalErrorReason;
    const status: RebalanceLegResult['status'] = preempted
      ? 'ABORTED'
      : totalFilledQty > EPSILON
        ? (fullyFilled && !unknownOutcome ? 'FILLED' : 'PARTIAL')
        : (fatalErrorReason || unknownOutcome ? 'FAILED' : 'SKIPPED');

    return {
      preempted,
      skippedMinNotional: false,
      skippedSpread: false,
      result: {
        symbol: leg.symbol,
        direction: leg.direction,
        action: leg.action,
        phase: leg.phase,
        side: leg.side,
        reduceOnly: leg.reduceOnly,
        targetQty: quantizedQty,
        filledQty: totalFilledQty,
        avgPrice,
        arrivalPrice,
        slippageBps,
        status,
        reason: legReason,
        gtxFilledQty,
        marketFilledQty,
        stopSynced,
      },
    };
  }

  /**
   * 执行一个完整的宽池调仓批次（含延迟避峰、三阶段排序、risk_generation 同步抢占、GTX 追单与灾难止损单活更新）。
   */
  async executeRebalanceBatch(input: RebalanceBatchExecuteInput): Promise<RebalanceBatchResult> {
    const startedAtMs = this.clock();
    const batchRiskGeneration = this.ledger.getRiskGeneration();
    const maxSlots = Math.max(
      1,
      Math.trunc(input.maxConcurrentPositions ?? this.defaultMaxConcurrentPositions),
    );
    const isPreempted = () => this.ledger.getRiskGeneration() !== batchRiskGeneration;

    let plannedOrders = 0;
    let executedOrders = 0;
    let skippedMinNotional = 0;
    let skippedSpread = 0;
    let slippageWeightedSum = 0;
    let slippageNotionalSum = 0;
    const legs: RebalanceLegResult[] = [];

    const currentAvgSlippage = () =>
      slippageNotionalSum > EPSILON ? slippageWeightedSum / slippageNotionalSum : 0;

    const persistBatch = (phase: RebalancePhase, abortReason: string | null = null) => {
      this.ledger.upsertRebalanceBatch({
        batchId: input.batchId,
        portfolioId: this.portfolioId,
        riskGeneration: batchRiskGeneration,
        barCloseMs: input.barCloseMs,
        phase,
        universeCount: input.universeCount,
        freshnessRatio: input.freshnessRatio,
        plannedOrders,
        executedOrders,
        skippedMinNotional,
        avgSlippageBps: currentAvgSlippage(),
        abortReason,
        createdAtMs: startedAtMs,
        updatedAtMs: this.clock(),
      });
    };

    const abortBatch = (reason = 'RISK_GENERATION_PREEMPTED'): RebalanceBatchResult => {
      persistBatch('ABORTED', reason);
      return {
        batchId: input.batchId,
        portfolioId: this.portfolioId,
        riskGeneration: batchRiskGeneration,
        phase: 'ABORTED',
        aborted: true,
        abortReason: reason,
        plannedOrders,
        executedOrders,
        skippedMinNotional,
        skippedSpread,
        avgSlippageBps: currentAvgSlippage(),
        legs,
      };
    };

    // 1. 写入初始 PLAN 批次记录
    persistBatch('PLAN');

    // 2. 整点避峰延迟 + 抖动
    if (!input.skipDelay) {
      // 分片睡眠：延迟期间每 1s 检查一次 risk_generation，22% 熔断可在 +4min 错峰窗口内立即抢占，
      // 而不是等满整个延迟才作废批次。
      let remainingMs = this.computeExecutionDelayMs(input.barCloseMs, this.clock());
      const sliceMs = 1_000;
      while (remainingMs > 0) {
        if (isPreempted()) return abortBatch();
        const step = Math.min(sliceMs, remainingMs);
        await this.sleep(step);
        remainingMs -= step;
      }
      if (isPreempted()) return abortBatch();
    }

    // 3. 从宽池账本计算当前净持仓并生成净增量计划
    const openPositions = this.ledger.listPositions(this.portfolioId, 'OPEN');
    const currentPositions: Record<string, number> = {};
    for (const pos of openPositions) {
      if (!(pos.qty > EPSILON)) continue;
      const signed = pos.direction === 'LONG' ? pos.qty : -pos.qty;
      currentPositions[pos.symbol] = (currentPositions[pos.symbol] ?? 0) + signed;
    }

    const minNotionalMap = buildMinNotionalMap(input.filters);
    // V-1：校验未通过的标的只允许收缩敞口
    const blockedAdd = new Set(input.blockedAddSymbols ?? []);

    // 统计因 minNotional / 最低下单额门槛被 computeNetRebalanceDeltas 跳过的纯新开标的
    for (const [symbol, weight] of Object.entries(input.targetWeights)) {
      if (Math.abs(weight) <= EPSILON) continue;
      const curQty = currentPositions[symbol] ?? 0;
      if (Math.abs(curQty) > EPSILON) continue;
      const price = input.prices[symbol];
      if (!(typeof price === 'number' && Number.isFinite(price) && price > 0)) continue;
      const targetNotional = Math.abs(weight * input.equityUsd);
      const minFloor = Math.max(
        minNotionalMap[symbol] ?? 0,
        this.config.minOrderNotionalFloorUsd,
      );
      if (targetNotional + EPSILON < minFloor) {
        skippedMinNotional += 1;
      }
    }

    const deltas: NetRebalanceDelta[] = computeNetRebalanceDeltas(
      currentPositions,
      input.targetWeights,
      input.equityUsd,
      input.prices,
      minNotionalMap,
      this.config.driftBandPct,
      this.config.minOrderNotionalFloorUsd,
    );

    // 拆分为严格三阶段
    const closingLegs: PlannedLeg[] = [];
    const trimmingLegs: PlannedLeg[] = [];
    const openingLegs: PlannedLeg[] = [];

    for (const delta of deltas) {
      if (delta.action === 'CLOSE') {
        const direction: WideDirection = delta.currentQty > 0 ? 'LONG' : 'SHORT';
        closingLegs.push({
          symbol: delta.symbol,
          direction,
          action: 'CLOSE',
          eventType: 'CLOSE',
          phase: 'CLOSING',
          side: direction === 'LONG' ? 'SELL' : 'BUY',
          reduceOnly: true,
          targetQty: Math.abs(delta.currentQty),
        });
      } else if (delta.action === 'FLIP') {
        const oldDir: WideDirection = delta.currentQty > 0 ? 'LONG' : 'SHORT';
        const newDir: WideDirection = delta.targetQty > 0 ? 'LONG' : 'SHORT';
        closingLegs.push({
          symbol: delta.symbol,
          direction: oldDir,
          action: 'FLIP',
          eventType: 'CLOSE',
          phase: 'CLOSING',
          side: oldDir === 'LONG' ? 'SELL' : 'BUY',
          reduceOnly: true,
          targetQty: Math.abs(delta.currentQty),
        });
        // V-1：冻结标的只平不开，绝不在未确认 1× 的情况下反手建立新腿
        if (!blockedAdd.has(delta.symbol)) {
          openingLegs.push({
            symbol: delta.symbol,
            direction: newDir,
            action: 'FLIP',
            eventType: 'OPEN',
            phase: 'OPENING',
            side: newDir === 'LONG' ? 'BUY' : 'SELL',
            reduceOnly: false,
            targetQty: Math.abs(delta.targetQty),
            isFlipOpen: true,
          });
        }
      } else if (delta.action === 'TRIM') {
        const direction: WideDirection = delta.currentQty > 0 ? 'LONG' : 'SHORT';
        trimmingLegs.push({
          symbol: delta.symbol,
          direction,
          action: 'TRIM',
          eventType: 'TRIM',
          phase: 'TRIMMING',
          side: delta.side,
          reduceOnly: true,
          targetQty: Math.abs(delta.deltaQty),
        });
      } else if (delta.action === 'OPEN' || delta.action === 'ADD') {
        // V-1：冻结标的禁止新增敞口
        if (blockedAdd.has(delta.symbol)) continue;
        const direction: WideDirection = delta.targetQty > 0 ? 'LONG' : 'SHORT';
        openingLegs.push({
          symbol: delta.symbol,
          direction,
          action: delta.action,
          eventType: delta.action,
          phase: 'OPENING',
          side: delta.side,
          reduceOnly: false,
          targetQty: Math.abs(delta.deltaQty),
        });
      }
    }

    plannedOrders =
      closingLegs.length + trimmingLegs.length + (input.allowNewEntries ? openingLegs.length : 0);
    persistBatch('PLAN');

    let orderSeq = 0;
    const nextSeq = () => {
      orderSeq += 1;
      return orderSeq;
    };

    const closedFlipSymbols = new Set<string>();

    const runPhase = async (
      phase: 'CLOSING' | 'TRIMMING' | 'OPENING',
      phaseLegs: readonly PlannedLeg[],
    ): Promise<boolean> => {
      if (isPreempted()) return false;
      persistBatch(phase);

      for (const leg of phaseLegs) {
        if (isPreempted()) return false;

        const refPrice = input.prices[leg.symbol] ?? 0;
        const filter = getFilterFromCollection(input.filters, leg.symbol);
        if (!filter || !(refPrice > 0)) {
          legs.push({
            symbol: leg.symbol,
            direction: leg.direction,
            action: leg.action,
            phase,
            side: leg.side,
            reduceOnly: leg.reduceOnly,
            targetQty: leg.targetQty,
            filledQty: 0,
            avgPrice: null,
            arrivalPrice: refPrice,
            slippageBps: null,
            status: 'SKIPPED',
            reason: !filter ? 'MISSING_FILTER' : 'INVALID_PRICE',
            gtxFilledQty: 0,
            marketFilledQty: 0,
            stopSynced: false,
          });
          continue;
        }

        if (phase === 'OPENING') {
          if (!input.allowNewEntries) {
            legs.push({
              symbol: leg.symbol,
              direction: leg.direction,
              action: leg.action,
              phase,
              side: leg.side,
              reduceOnly: false,
              targetQty: leg.targetQty,
              filledQty: 0,
              avgPrice: null,
              arrivalPrice: refPrice,
              slippageBps: null,
              status: 'SKIPPED',
              reason: 'NEW_ENTRIES_DISABLED',
              gtxFilledQty: 0,
              marketFilledQty: 0,
              stopSynced: false,
            });
            continue;
          }

          if (leg.isFlipOpen && !closedFlipSymbols.has(leg.symbol)) {
            legs.push({
              symbol: leg.symbol,
              direction: leg.direction,
              action: leg.action,
              phase,
              side: leg.side,
              reduceOnly: false,
              targetQty: leg.targetQty,
              filledQty: 0,
              avgPrice: null,
              arrivalPrice: refPrice,
              slippageBps: null,
              status: 'SKIPPED',
              reason: 'FLIP_CLOSE_NOT_COMPLETED',
              gtxFilledQty: 0,
              marketFilledQty: 0,
              stopSynced: false,
            });
            continue;
          }

          // 槽位上限校验（ADD 复用原槽位，OPEN / FLIP 开新腿占用新槽位）
          if (leg.eventType === 'OPEN') {
            const currentOpenCount = this.ledger
              .listPositions(this.portfolioId, 'OPEN')
              .filter((p) => p.qty > EPSILON).length;
            if (currentOpenCount >= maxSlots) {
              legs.push({
                symbol: leg.symbol,
                direction: leg.direction,
                action: leg.action,
                phase,
                side: leg.side,
                reduceOnly: false,
                targetQty: leg.targetQty,
                filledQty: 0,
                avgPrice: null,
                arrivalPrice: refPrice,
                slippageBps: null,
                status: 'SKIPPED',
                reason: `MAX_CONCURRENT_POSITIONS(${currentOpenCount}>=${maxSlots})`,
                gtxFilledQty: 0,
                marketFilledQty: 0,
                stopSynced: false,
              });
              continue;
            }
          }
        }

        const outcome = await this.executeLegWithPostOnlyChase({
          batchId: input.batchId,
          batchRiskGeneration,
          leg,
          refPrice,
          filter,
          nextSeq,
        });

        legs.push(outcome.result);
        if (outcome.skippedMinNotional) skippedMinNotional += 1;
        if (outcome.skippedSpread) skippedSpread += 1;
        if (outcome.result.filledQty > EPSILON) {
          executedOrders += 1;
          if (outcome.result.slippageBps !== null && outcome.result.avgPrice !== null) {
            const notional = outcome.result.filledQty * outcome.result.avgPrice;
            slippageWeightedSum += outcome.result.slippageBps * notional;
            slippageNotionalSum += notional;
          }
          if (phase === 'CLOSING' && leg.action === 'FLIP') {
            const remainingOld = this.ledger.getPosition(this.portfolioId, leg.symbol, leg.direction);
            if (!remainingOld || remainingOld.qty <= EPSILON || remainingOld.status === 'CLOSED') {
              closedFlipSymbols.add(leg.symbol);
            }
          }
        }

        if (outcome.preempted || isPreempted()) return false;
      }

      return true;
    };

    if (!(await runPhase('CLOSING', closingLegs))) return abortBatch();
    if (!(await runPhase('TRIMMING', trimmingLegs))) return abortBatch();
    if (!(await runPhase('OPENING', openingLegs))) return abortBatch();

    persistBatch('DONE');
    // P0-D：批次写 DONE 不代表成交。零成交必须留下可审计痕迹，而不是静默「完成」。
    if (plannedOrders > 0 && executedOrders === 0) {
      try {
        if (this.db) {
          insertEngineEvent(this.db, {
            atMs: this.clock(),
            traceId: systemTraceId('WIDE_BATCH_ZERO_FILLED', input.barCloseMs),
            kind: 'WIDE_BATCH_ZERO_FILLED',
            detail: {
              batchId: input.batchId,
              plannedOrders,
              skippedMinNotional,
              skippedSpread,
              legStatuses: legs.map((leg) => `${leg.symbol}:${leg.status}`),
            },
          });
        }
        this.logger(
          `[net-rebalancer][WARN] 批次 ${input.batchId} 计划 ${plannedOrders} 单但零成交（skipMin=${skippedMinNotional} skipSpread=${skippedSpread}）`,
        );
      } catch (error) {
        this.logger(`[net-rebalancer] 零成交事件写入失败: ${(error as Error).message}`);
      }
    }
    return {
      batchId: input.batchId,
      portfolioId: this.portfolioId,
      riskGeneration: batchRiskGeneration,
      phase: 'DONE',
      aborted: false,
      abortReason: null,
      plannedOrders,
      executedOrders,
      skippedMinNotional,
      skippedSpread,
      avgSlippageBps: currentAvgSlippage(),
      legs,
    };
  }
}
