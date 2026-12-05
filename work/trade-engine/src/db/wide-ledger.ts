import type { Db, SqlValue } from './client.ts';

export const WIDE_DIRECTIONS = ['LONG', 'SHORT'] as const;
export type WideDirection = (typeof WIDE_DIRECTIONS)[number];

export const POSITION_EVENT_TYPES = [
  'OPEN',
  'ADD',
  'TRIM',
  'CLOSE',
  'CAT_STOP',
  'EMERGENCY_FLATTEN',
  'FUNDING',
] as const;
export type PositionEventType = (typeof POSITION_EVENT_TYPES)[number];

export const POSITION_STATUSES = ['OPEN', 'CLOSING', 'CLOSED'] as const;
export type PositionStatus = (typeof POSITION_STATUSES)[number];

export const STOP_STATES = ['NONE', 'ACTIVE', 'SUPERSEDED_PENDING_CANCEL'] as const;
export type StopState = (typeof STOP_STATES)[number];

export const REBALANCE_PHASES = ['PLAN', 'CLOSING', 'TRIMMING', 'OPENING', 'DONE', 'ABORTED'] as const;
export type RebalancePhase = (typeof REBALANCE_PHASES)[number];

export const FLATTEN_JOB_STATUSES = ['PENDING', 'RETRYING', 'DONE', 'FAILED'] as const;
export type FlattenJobStatus = (typeof FLATTEN_JOB_STATUSES)[number];

export interface PortfolioPositionRow {
  id: number;
  portfolio_id: string;
  symbol: string;
  direction: WideDirection;
  qty: number;
  avg_entry_price: number | null;
  status: PositionStatus;
  active_stop_algo_id: string | null;
  active_stop_client_id: string | null;
  superseded_stop_algo_id: string | null;
  superseded_stop_client_id: string | null;
  stop_price: number | null;
  stop_state: StopState;
  realized_pnl_usd: number;
  realized_fee_usd: number;
  realized_funding_usd: number;
  opened_at_ms: number;
  updated_at_ms: number;
  closed_at_ms: number | null;
}

export interface PositionEventRow {
  id: number;
  portfolio_id: string;
  batch_id: string | null;
  symbol: string;
  direction: WideDirection;
  event_type: PositionEventType;
  qty_delta: number;
  price: number | null;
  notional_usd: number;
  realized_pnl_usd: number;
  fee_usd: number;
  funding_usd: number;
  client_order_id: string | null;
  exchange_order_id: string | null;
  slippage_bps: number | null;
  created_at_ms: number;
}

export interface RebalanceBatchRow {
  batch_id: string;
  portfolio_id: string;
  risk_generation: number;
  bar_close_ms: number;
  phase: RebalancePhase;
  universe_count: number;
  freshness_ratio: number;
  planned_orders: number;
  executed_orders: number;
  skipped_min_notional: number;
  avg_slippage_bps: number;
  abort_reason: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface ExecutionOrderRow {
  client_order_id: string;
  batch_id: string;
  portfolio_id: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  reduce_only: number;
  order_type: string;
  target_qty: number;
  filled_qty: number;
  avg_price: number | null;
  status: string;
  exchange_order_id: string | null;
  error_code: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface FlattenJobRow {
  id: number;
  risk_generation: number;
  symbol: string;
  direction: WideDirection;
  status: FlattenJobStatus;
  attempts: number;
  last_error: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface PortfolioVolStateRow {
  bar_close_ms: number;
  portfolio_id: string;
  equity_usd: number;
  /** 无缩放收益：已按当期生效的 applied_vol_scale 还原。 */
  bar_ret: number;
  /** 该根 bar 计算出的、将用于下一根 bar 的波动率缩放（v12+）。 */
  applied_vol_scale: number;
  /** 1 表示 applied_vol_scale 是该行真实记录的值；0 表示旧行未知，控制器必须排除。 */
  vol_scale_known: number;
  /** 该行收益的来源：NORMAL / NO_BASELINE / GAP / NON_MTM_FLOW / COLD_START / LEGACY。 */
  vol_reason: string;
  /** 参与本次 rv 计算的已知缩放样本数（含本根）。 */
  sample_count: number;
  created_at_ms: number;
}

/** 写入 vol 样本时可选的审计字段（缺省按旧行为补）；跳过不写行，改走 engine_events。 */
export interface VolBarAuditOptions {
  nowMs?: number;
  volReason?: string;
  sampleCount?: number;
}

/** 信号快照保留根数（12h 一根 → 540 根 ≈ 270 天）。 */
export const SIGNAL_SNAPSHOT_RETENTION_BARS = 540;

/** 写入一轮信号快照的最小字段集；`WideSignalSnapshotRow` 结构上与之兼容。 */
export interface SignalSnapshotInput {
  symbol: string;
  score: number | null;
  tstat: number | null;
  emaCross: number | null;
  donchPos: number | null;
  side: number;
  eligible: boolean;
  selected: boolean;
  weight: number;
  reason: string;
}

export interface SignalSnapshotDbRow {
  portfolio_id: string;
  bar_close_ms: number;
  symbol: string;
  score: number | null;
  tstat: number | null;
  ema_cross: number | null;
  donch_pos: number | null;
  side: number;
  eligible: number;
  selected: number;
  weight: number;
  reason: string;
  created_at_ms: number;
}

export interface ApplyFillEventInput {
  portfolioId: string;
  batchId?: string | null;
  symbol: string;
  direction: WideDirection;
  eventType: PositionEventType;
  /** 有符号数量变化：开/加仓为正，减/平仓为负；FUNDING 可为 0。 */
  qtyDelta: number;
  price?: number | null;
  notionalUsd?: number | null;
  realizedPnlUsd?: number | null;
  feeUsd?: number | null;
  fundingUsd?: number | null;
  clientOrderId?: string | null;
  exchangeOrderId?: string | null;
  slippageBps?: number | null;
  createdAtMs: number;
}

export interface RebalanceBatchInput {
  batchId: string;
  portfolioId: string;
  riskGeneration: number;
  barCloseMs: number;
  phase: RebalancePhase;
  universeCount?: number;
  freshnessRatio?: number;
  plannedOrders?: number;
  executedOrders?: number;
  skippedMinNotional?: number;
  avgSlippageBps?: number;
  abortReason?: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ExecutionOrderInput {
  clientOrderId: string;
  batchId: string;
  portfolioId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  reduceOnly: boolean;
  orderType: string;
  targetQty: number;
  filledQty?: number;
  avgPrice?: number | null;
  status: string;
  exchangeOrderId?: string | null;
  errorCode?: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface FlattenJobInput {
  riskGeneration: number;
  symbol: string;
  direction: WideDirection;
}

export interface RealizedDeltaComponents {
  realizedPnlUsd: number;
  realizedFeeUsd: number;
  realizedFundingUsd: number;
  netUsd: number;
}

const EPSILON = 1e-12;
const nz = (value: SqlValue | undefined): SqlValue => (value === undefined ? null : value);
const finiteOrZero = (value: number | null | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;

function assertDirection(value: string): asserts value is WideDirection {
  if (!(WIDE_DIRECTIONS as readonly string[]).includes(value)) {
    throw new Error(`非法方向: ${value}`);
  }
}

function assertEventType(value: string): asserts value is PositionEventType {
  if (!(POSITION_EVENT_TYPES as readonly string[]).includes(value)) {
    throw new Error(`非法持仓事件: ${value}`);
  }
}

/**
 * 宽池聚合账本唯一写入口。仓位更新和事件留痕在同一 BEGIN IMMEDIATE 事务内完成，
 * 避免出现「仓位已变但审计事件丢失」的半账状态。
 */
export class WidePortfolioLedger {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  getPosition(portfolioId: string, symbol: string, direction: WideDirection): PortfolioPositionRow | undefined {
    return this.db.get<PortfolioPositionRow>(
      `SELECT * FROM portfolio_positions
        WHERE portfolio_id = ? AND symbol = ? AND direction = ?`,
      [portfolioId, symbol, direction],
    );
  }

  listPositions(portfolioId: string, status?: PositionStatus): PortfolioPositionRow[] {
    if (status) {
      return this.db.all<PortfolioPositionRow>(
        `SELECT * FROM portfolio_positions
          WHERE portfolio_id = ? AND status = ?
          ORDER BY symbol ASC, direction ASC`,
        [portfolioId, status],
      );
    }
    return this.db.all<PortfolioPositionRow>(
      `SELECT * FROM portfolio_positions
        WHERE portfolio_id = ?
        ORDER BY symbol ASC, direction ASC`,
      [portfolioId],
    );
  }

  /** 已入账的资金费 tranId 集合（用于 income 回填去重）。 */
  listFundingTranIds(portfolioId: string, symbol: string, direction: WideDirection): string[] {
    return this.db
      .all<{ exchange_order_id: string | null }>(
        `SELECT exchange_order_id FROM position_events
          WHERE portfolio_id = ? AND symbol = ? AND direction = ?
            AND event_type = 'FUNDING' AND exchange_order_id IS NOT NULL`,
        [portfolioId, symbol, direction],
      )
      .map((row) => row.exchange_order_id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
  }

  listPositionEvents(portfolioId: string, limit = 100): PositionEventRow[] {
    return this.db.all<PositionEventRow>(
      `SELECT * FROM (
         SELECT * FROM position_events
          WHERE portfolio_id = ?
          ORDER BY created_at_ms DESC, id DESC
          LIMIT ?
       ) ORDER BY created_at_ms ASC, id ASC`,
      [portfolioId, Math.max(1, Math.trunc(limit))],
    );
  }

  /**
   * 应用一笔成交。OPEN/ADD 用成交名义加权 avg_entry_price；TRIM/CLOSE/CAT_STOP/
   * EMERGENCY_FLATTEN 按剩余均价计算已实现 PnL（若交易所回传 realizedPnlUsd，则以回传为准）。
   */
  applyFillEvent(input: ApplyFillEventInput): { position: PortfolioPositionRow; eventId: number } {
    assertDirection(input.direction);
    assertEventType(input.eventType);
    if (!Number.isFinite(input.qtyDelta)) throw new Error('qtyDelta 必须是有限数字');
    if (!Number.isFinite(input.createdAtMs)) throw new Error('createdAtMs 必须是有限数字');

    return this.db.transaction(() => {
      const existing = this.getPosition(input.portfolioId, input.symbol, input.direction);
      const oldQty = Math.max(0, finiteOrZero(existing?.qty));
      const oldAvg = existing?.avg_entry_price ?? null;
      const price = input.price ?? null;
      const eventType = input.eventType;
      const isOpen = eventType === 'OPEN' || eventType === 'ADD';
      const isReduce =
        eventType === 'TRIM' ||
        eventType === 'CLOSE' ||
        eventType === 'CAT_STOP' ||
        eventType === 'EMERGENCY_FLATTEN';
      const isFunding = eventType === 'FUNDING';

      if ((isReduce || isFunding) && !existing) {
        throw new Error(`仓位不存在: ${input.portfolioId}/${input.symbol}/${input.direction}`);
      }

      let nextQty = oldQty;
      let nextAvg = oldAvg;
      let computedPnl = 0;
      let status: PositionStatus = existing?.status ?? 'OPEN';
      let closedAtMs = existing?.closed_at_ms ?? null;

      if (isOpen) {
        const addQty = Math.abs(input.qtyDelta);
        if (addQty <= EPSILON || price === null || !(price > 0)) {
          throw new Error('OPEN/ADD 必须提供正 qtyDelta 与有效 price');
        }
        nextQty = oldQty + addQty;
        nextAvg =
          oldQty <= EPSILON || oldAvg === null
            ? price
            : (oldAvg * oldQty + price * addQty) / nextQty;
        status = 'OPEN';
        closedAtMs = null;
      } else if (isReduce) {
        const requestedReduce = Math.abs(input.qtyDelta);
        const reduceQty = requestedReduce <= EPSILON && eventType === 'CLOSE' ? oldQty : Math.min(requestedReduce, oldQty);
        if (reduceQty <= EPSILON) throw new Error('TRIM/CLOSE 的 qtyDelta 不得为 0');
        if (price === null || !(price > 0) || oldAvg === null) {
          throw new Error('减仓/平仓必须提供有效 price 和既有均价');
        }
        computedPnl =
          input.direction === 'LONG'
            ? (price - oldAvg) * reduceQty
            : (oldAvg - price) * reduceQty;
        nextQty = Math.max(0, oldQty - reduceQty);
        if (nextQty <= EPSILON) {
          nextQty = 0;
          status = 'CLOSED';
          closedAtMs = input.createdAtMs;
        } else {
          status = existing?.status === 'CLOSING' ? 'CLOSING' : 'OPEN';
        }
      } else {
        nextQty = oldQty;
        status = existing?.status ?? 'OPEN';
      }

      const realizedPnl = input.realizedPnlUsd ?? computedPnl;
      const fee = Math.max(0, finiteOrZero(input.feeUsd));
      const funding = finiteOrZero(input.fundingUsd);
      const notionalUsd =
        input.notionalUsd ??
        (price !== null ? Math.abs(input.qtyDelta) * price : 0);

      const insertEvent = this.db.run(
        `INSERT INTO position_events
          (portfolio_id, batch_id, symbol, direction, event_type, qty_delta, price, notional_usd,
           realized_pnl_usd, fee_usd, funding_usd, client_order_id, exchange_order_id, slippage_bps, created_at_ms)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          input.portfolioId,
          nz(input.batchId ?? null),
          input.symbol,
          input.direction,
          eventType,
          input.qtyDelta,
          nz(price),
          notionalUsd,
          realizedPnl,
          fee,
          funding,
          nz(input.clientOrderId ?? null),
          nz(input.exchangeOrderId ?? null),
          nz(input.slippageBps ?? null),
          input.createdAtMs,
        ],
      );

      if (existing) {
        this.db.run(
          `UPDATE portfolio_positions
              SET qty = ?, avg_entry_price = ?, status = ?,
                  realized_pnl_usd = realized_pnl_usd + ?,
                  realized_fee_usd = realized_fee_usd + ?,
                  realized_funding_usd = realized_funding_usd + ?,
                  updated_at_ms = ?, closed_at_ms = ?
            WHERE id = ?`,
          [
            nextQty,
            nz(nextAvg),
            status,
            realizedPnl,
            fee,
            funding,
            input.createdAtMs,
            nz(closedAtMs),
            existing.id,
          ],
        );
      } else {
        this.db.run(
          `INSERT INTO portfolio_positions
            (portfolio_id, symbol, direction, qty, avg_entry_price, status,
             realized_pnl_usd, realized_fee_usd, realized_funding_usd,
             opened_at_ms, updated_at_ms, closed_at_ms)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            input.portfolioId,
            input.symbol,
            input.direction,
            nextQty,
            nz(nextAvg),
            status,
            realizedPnl,
            fee,
            funding,
            input.createdAtMs,
            input.createdAtMs,
            nz(closedAtMs),
          ],
        );
      }

      const position = this.getPosition(input.portfolioId, input.symbol, input.direction);
      if (!position) throw new Error('仓位写入后不可见');
      return { position, eventId: insertEvent.lastInsertRowid };
    });
  }

  markStopActive(
    portfolioId: string,
    symbol: string,
    direction: WideDirection,
    algoId: string | null,
    clientId: string | null,
    stopPrice: number | null,
    nowMs: number,
  ): boolean {
    const result = this.db.run(
      `UPDATE portfolio_positions
          SET active_stop_algo_id = ?, active_stop_client_id = ?, stop_price = ?,
              superseded_stop_algo_id = NULL, superseded_stop_client_id = NULL,
              stop_state = ?, updated_at_ms = ?
        WHERE portfolio_id = ? AND symbol = ? AND direction = ?`,
      [
        nz(algoId),
        nz(clientId),
        nz(stopPrice),
        algoId || clientId ? 'ACTIVE' : 'NONE',
        nowMs,
        portfolioId,
        symbol,
        direction,
      ],
    );
    return result.changes > 0;
  }

  markStopSuperseded(
    portfolioId: string,
    symbol: string,
    direction: WideDirection,
    supersededAlgoId: string | null,
    supersededClientId: string | null,
    nowMs: number,
  ): boolean {
    const result = this.db.run(
      `UPDATE portfolio_positions
          SET superseded_stop_algo_id = ?, superseded_stop_client_id = ?,
              stop_state = 'SUPERSEDED_PENDING_CANCEL', updated_at_ms = ?
        WHERE portfolio_id = ? AND symbol = ? AND direction = ?`,
      [nz(supersededAlgoId), nz(supersededClientId), nowMs, portfolioId, symbol, direction],
    );
    return result.changes > 0;
  }

  clearSupersededStop(portfolioId: string, symbol: string, direction: WideDirection, nowMs: number): boolean {
    const result = this.db.run(
      `UPDATE portfolio_positions
          SET superseded_stop_algo_id = NULL, superseded_stop_client_id = NULL,
              stop_state = CASE
                WHEN active_stop_algo_id IS NOT NULL OR active_stop_client_id IS NOT NULL THEN 'ACTIVE'
                ELSE 'NONE'
              END,
              updated_at_ms = ?
        WHERE portfolio_id = ? AND symbol = ? AND direction = ?`,
      [nowMs, portfolioId, symbol, direction],
    );
    return result.changes > 0;
  }

  upsertRebalanceBatch(input: RebalanceBatchInput): void {
    if (!(REBALANCE_PHASES as readonly string[]).includes(input.phase)) {
      throw new Error(`非法调仓阶段: ${input.phase}`);
    }
    this.db.run(
      `INSERT INTO rebalance_batches
        (batch_id, portfolio_id, risk_generation, bar_close_ms, phase, universe_count, freshness_ratio,
         planned_orders, executed_orders, skipped_min_notional, avg_slippage_bps, abort_reason,
         created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(batch_id) DO UPDATE SET
         phase = excluded.phase,
         universe_count = excluded.universe_count,
         freshness_ratio = excluded.freshness_ratio,
         planned_orders = excluded.planned_orders,
         executed_orders = excluded.executed_orders,
         skipped_min_notional = excluded.skipped_min_notional,
         avg_slippage_bps = excluded.avg_slippage_bps,
         abort_reason = excluded.abort_reason,
         updated_at_ms = excluded.updated_at_ms`,
      [
        input.batchId,
        input.portfolioId,
        input.riskGeneration,
        input.barCloseMs,
        input.phase,
        Math.trunc(input.universeCount ?? 0),
        finiteOrZero(input.freshnessRatio),
        Math.trunc(input.plannedOrders ?? 0),
        Math.trunc(input.executedOrders ?? 0),
        Math.trunc(input.skippedMinNotional ?? 0),
        finiteOrZero(input.avgSlippageBps),
        nz(input.abortReason ?? null),
        input.createdAtMs,
        input.updatedAtMs,
      ],
    );
  }

  getRebalanceBatch(batchId: string): RebalanceBatchRow | undefined {
    return this.db.get<RebalanceBatchRow>('SELECT * FROM rebalance_batches WHERE batch_id = ?', [batchId]);
  }

  listRecentRebalanceBatches(portfolioId: string, limit = 20): RebalanceBatchRow[] {
    return this.db.all<RebalanceBatchRow>(
      `SELECT * FROM rebalance_batches
        WHERE portfolio_id = ?
        ORDER BY bar_close_ms DESC, created_at_ms DESC
        LIMIT ?`,
      [portfolioId, Math.max(1, Math.trunc(limit))],
    );
  }

  upsertExecutionOrder(input: ExecutionOrderInput): void {
    this.db.run(
      `INSERT INTO execution_orders
        (client_order_id, batch_id, portfolio_id, symbol, side, reduce_only, order_type, target_qty,
         filled_qty, avg_price, status, exchange_order_id, error_code, created_at_ms, updated_at_ms)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(client_order_id) DO UPDATE SET
         filled_qty = excluded.filled_qty,
         avg_price = excluded.avg_price,
         status = excluded.status,
         exchange_order_id = excluded.exchange_order_id,
         error_code = excluded.error_code,
         updated_at_ms = excluded.updated_at_ms`,
      [
        input.clientOrderId,
        input.batchId,
        input.portfolioId,
        input.symbol,
        input.side,
        input.reduceOnly ? 1 : 0,
        input.orderType,
        input.targetQty,
        finiteOrZero(input.filledQty),
        nz(input.avgPrice ?? null),
        input.status,
        nz(input.exchangeOrderId ?? null),
        nz(input.errorCode ?? null),
        input.createdAtMs,
        input.updatedAtMs,
      ],
    );
  }

  getExecutionOrder(clientOrderId: string): ExecutionOrderRow | undefined {
    return this.db.get<ExecutionOrderRow>('SELECT * FROM execution_orders WHERE client_order_id = ?', [clientOrderId]);
  }

  listExecutionOrders(batchId: string): ExecutionOrderRow[] {
    return this.db.all<ExecutionOrderRow>(
      'SELECT * FROM execution_orders WHERE batch_id = ? ORDER BY created_at_ms ASC, client_order_id ASC',
      [batchId],
    );
  }

  /**
   * P0-C：列出所有非终结的子单，供启动恢复与对账收敛。
   * @param options.minAgeMs 仅返回创建时间早于 nowMs - minAgeMs 的行（默认 0：全部）
   * @param options.maxAgeMs 仅返回创建时间晚于 nowMs - maxAgeMs 的行（默认不限）
   */
  listPendingExecutionOrders(
    portfolioId: string,
    nowMs: number,
    options: { minAgeMs?: number; maxAgeMs?: number } = {},
  ): ExecutionOrderRow[] {
    const params: Array<string | number> = [portfolioId];
    const clauses = [
      `portfolio_id = ?`,
      `UPPER(status) NOT IN ('FILLED','CANCELED','CANCELLED','EXPIRED','REJECTED','FINISHED','EXPIRED_IN_MATCH')`,
    ];
    const minAgeMs = Math.max(0, options.minAgeMs ?? 0);
    clauses.push('created_at_ms <= ?');
    params.push(nowMs - minAgeMs);
    if (options.maxAgeMs !== undefined && Number.isFinite(options.maxAgeMs)) {
      clauses.push('created_at_ms >= ?');
      params.push(nowMs - Math.max(0, options.maxAgeMs));
    }
    return this.db.all<ExecutionOrderRow>(
      `SELECT * FROM execution_orders WHERE ${clauses.join(' AND ')} ORDER BY created_at_ms ASC`,
      params,
    );
  }

  getRiskGeneration(): number {
    const row = this.db.get<{ risk_generation: number }>(
      'SELECT risk_generation FROM risk_runtime_state WHERE id = 1',
    );
    return Number(row?.risk_generation ?? 0);
  }

  bumpRiskGeneration(nowMs: number): number {
    return this.db.transaction(() => {
      this.db.run(
        `INSERT OR IGNORE INTO risk_runtime_state
        (id, tier, peak_equity_usd, peak_at_ms, last_evaluated_at_ms, last_bucket_hour_ms,
         last_mtm_dd_pct, yellow_confirm_hours, recovery_streak_hours, tier_since_ms,
         tier_reason, config_hash, risk_generation, updated_at_ms)
       VALUES (1, 'GREEN', 0, ?, ?, NULL, 0, 0, 0, ?, 'WIDE_LEDGER_BOOTSTRAP', 'wide-ledger', 0, ?)
      `,
        [nowMs, nowMs, nowMs, nowMs],
      );
      this.db.run(
        `UPDATE risk_runtime_state
            SET risk_generation = risk_generation + 1, updated_at_ms = ?
          WHERE id = 1`,
        [nowMs],
      );
      return this.getRiskGeneration();
    });
  }

  getTotalRealizedComponents(portfolioId?: string): RealizedDeltaComponents {
    const sql = portfolioId
      ? `SELECT
           COALESCE(SUM(realized_pnl_usd), 0) AS realized_pnl_usd,
           COALESCE(SUM(fee_usd), 0) AS realized_fee_usd,
           COALESCE(SUM(funding_usd), 0) AS realized_funding_usd
         FROM position_events
         WHERE portfolio_id = ?`
      : `SELECT
           COALESCE(SUM(realized_pnl_usd), 0) AS realized_pnl_usd,
           COALESCE(SUM(fee_usd), 0) AS realized_fee_usd,
           COALESCE(SUM(funding_usd), 0) AS realized_funding_usd
         FROM position_events`;
    const row = portfolioId
      ? this.db.get<{
          realized_pnl_usd: number;
          realized_fee_usd: number;
          realized_funding_usd: number;
        }>(sql, [portfolioId])
      : this.db.get<{
          realized_pnl_usd: number;
          realized_fee_usd: number;
          realized_funding_usd: number;
        }>(sql);
    const realizedPnlUsd = Number(row?.realized_pnl_usd ?? 0);
    const realizedFeeUsd = Number(row?.realized_fee_usd ?? 0);
    const realizedFundingUsd = Number(row?.realized_funding_usd ?? 0);
    return {
      realizedPnlUsd,
      realizedFeeUsd,
      realizedFundingUsd,
      netUsd: realizedPnlUsd - realizedFeeUsd + realizedFundingUsd,
    };
  }

  getTotalRealizedDelta(portfolioId?: string): number {
    return this.getTotalRealizedComponents(portfolioId).netUsd;
  }

  enqueueFlattenJobs(jobs: readonly FlattenJobInput[], nowMs: number): number {
    let inserted = 0;
    this.db.transaction(() => {
      for (const job of jobs) {
        if (!Number.isFinite(job.riskGeneration)) throw new Error('riskGeneration 必须是有限数字');
        const result = this.db.run(
          `INSERT OR IGNORE INTO emergency_flatten_jobs
            (risk_generation, symbol, direction, status, attempts, last_error, created_at_ms, updated_at_ms)
           VALUES (?,?,?, 'PENDING', 0, NULL, ?, ?)`,
          [job.riskGeneration, job.symbol, job.direction, nowMs, nowMs],
        );
        inserted += result.changes;
      }
    });
    return inserted;
  }

  listPendingFlattenJobs(riskGeneration?: number): FlattenJobRow[] {
    if (riskGeneration === undefined) {
      return this.db.all<FlattenJobRow>(
        `SELECT * FROM emergency_flatten_jobs
          WHERE status IN ('PENDING','RETRYING')
          ORDER BY risk_generation ASC, id ASC`,
      );
    }
    return this.db.all<FlattenJobRow>(
      `SELECT * FROM emergency_flatten_jobs
        WHERE status IN ('PENDING','RETRYING') AND risk_generation = ?
        ORDER BY id ASC`,
      [riskGeneration],
    );
  }

  markFlattenJobDone(id: number, nowMs: number): boolean {
    const result = this.db.run(
      `UPDATE emergency_flatten_jobs
          SET status = 'DONE', attempts = attempts + 1, last_error = NULL, updated_at_ms = ?
        WHERE id = ?`,
      [nowMs, id],
    );
    return result.changes > 0;
  }

  markFlattenJobRetry(id: number, lastError: string, nowMs: number): boolean {
    const result = this.db.run(
      `UPDATE emergency_flatten_jobs
          SET status = 'RETRYING', attempts = attempts + 1, last_error = ?, updated_at_ms = ?
        WHERE id = ?`,
      [lastError, nowMs, id],
    );
    return result.changes > 0;
  }

  markFlattenJobFailed(id: number, lastError: string, nowMs: number): boolean {
    const result = this.db.run(
      `UPDATE emergency_flatten_jobs
          SET status = 'FAILED', attempts = attempts + 1, last_error = ?, updated_at_ms = ?
        WHERE id = ?`,
      [lastError, nowMs, id],
    );
    return result.changes > 0;
  }

  /**
 * 单次原子写入一根 bar 的无缩放收益 + 「下一根生效的缩放」。
 *
 * 为什么必须一次写：若拆成「先写收益(known=0) → 再写缩放(known=1)」两步，
 * 同一根 bar 被重跑时 upsert 会保留上一轮的 known=1 与过期缩放；崩在两步之间也会
 * 留下「已知但过期」的行，构成 fails-open 状态漂移（安全审查 MEDIUM）。
 * 这里把收益与缩放放进同一条 INSERT，重写时同时覆盖 applied_vol_scale 与 vol_scale_known。
 *
 * 崩溃前未写入 => 该行不存在；由于 vol 写入发生在同一根 bar 的调仓之前，
 * 未写入意味着本根未调仓，上一根已知缩放仍真实生效，缺口回退到它是正确的。
 */
recordVolBar(
    barCloseMs: number,
    portfolioId: string,
    equityUsd: number,
    barRet: number,
    appliedVolScale: number,
    nowMs = Date.now(),
    audit: { volReason?: string; sampleCount?: number } = {},
  ): void {
    if (!Number.isFinite(appliedVolScale) || appliedVolScale <= 0) return;
    const volReason = audit.volReason ?? 'LEGACY';
    const sampleCount = Number.isFinite(audit.sampleCount) ? Math.max(0, Math.trunc(audit.sampleCount!)) : 0;
    this.db.run(
      `INSERT INTO portfolio_vol_state
        (bar_close_ms, portfolio_id, equity_usd, bar_ret, applied_vol_scale, vol_scale_known,
         vol_reason, sample_count, created_at_ms)
       VALUES (?,?,?,?,?,1,?,?,?)
       ON CONFLICT(portfolio_id, bar_close_ms) DO UPDATE SET
         portfolio_id = excluded.portfolio_id,
         equity_usd = excluded.equity_usd,
         bar_ret = excluded.bar_ret,
         applied_vol_scale = excluded.applied_vol_scale,
         vol_scale_known = 1,
         vol_reason = excluded.vol_reason,
         sample_count = excluded.sample_count,
         created_at_ms = excluded.created_at_ms`,
      [barCloseMs, portfolioId, equityUsd, barRet, appliedVolScale, volReason, sampleCount, nowMs],
    );
  }

  /**
   * 落盘一轮调仓的完整信号快照（v15）。
   *
   * 与 recordVolBar 一样按 (portfolio_id, bar_close_ms) 幂等覆盖：同一根 bar
   * 若因熔断抢占而重跑，后来的结果覆盖先前，不会留下两套互相矛盾的依据。
   * 保留策略按「最近 N 根调仓 bar」裁剪，避免无限增长。
   */
  recordSignalSnapshot(
    barCloseMs: number,
    portfolioId: string,
    rows: readonly SignalSnapshotInput[],
    options: { nowMs?: number; retentionBars?: number } = {},
  ): number {
    if (!Number.isFinite(barCloseMs) || rows.length === 0) return 0;
    const nowMs = options.nowMs ?? Date.now();
    const retentionBars = Math.max(1, Math.trunc(options.retentionBars ?? SIGNAL_SNAPSHOT_RETENTION_BARS));
    let written = 0;
    this.db.transaction(() => {
      for (const row of rows) {
        this.db.run(
          `INSERT INTO wide_signal_snapshots
            (portfolio_id, bar_close_ms, symbol, score, tstat, ema_cross, donch_pos,
             side, eligible, selected, weight, reason, created_at_ms)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(portfolio_id, bar_close_ms, symbol) DO UPDATE SET
             score = excluded.score,
             tstat = excluded.tstat,
             ema_cross = excluded.ema_cross,
             donch_pos = excluded.donch_pos,
             side = excluded.side,
             eligible = excluded.eligible,
             selected = excluded.selected,
             weight = excluded.weight,
             reason = excluded.reason,
             created_at_ms = excluded.created_at_ms`,
          [
            portfolioId,
            barCloseMs,
            row.symbol,
            row.score,
            row.tstat,
            row.emaCross,
            row.donchPos,
            row.side,
            row.eligible ? 1 : 0,
            row.selected ? 1 : 0,
            row.weight,
            row.reason,
            nowMs,
          ],
        );
        written += 1;
      }
      this.db.run(
        `DELETE FROM wide_signal_snapshots
          WHERE portfolio_id = ?
            AND bar_close_ms < (
              SELECT MIN(bar_close_ms) FROM (
                SELECT DISTINCT bar_close_ms FROM wide_signal_snapshots
                 WHERE portfolio_id = ?
                 ORDER BY bar_close_ms DESC
                 LIMIT ?
              )
            )`,
        [portfolioId, portfolioId, retentionBars],
      );
    });
    return written;
  }

  /** 最近若干轮的 bar 时间戳（新→旧），供审计工具定位。 */
  listRecentSignalBars(portfolioId: string, limit = 5): number[] {
    const bounded = Math.max(1, Math.trunc(limit));
    return this.db
      .all<{ bar_close_ms: number }>(
        `SELECT DISTINCT bar_close_ms FROM wide_signal_snapshots
          WHERE portfolio_id = ?
          ORDER BY bar_close_ms DESC
          LIMIT ?`,
        [portfolioId, bounded],
      )
      .map((row) => row.bar_close_ms);
  }

  /** 某一轮的全部信号明细，按「入选优先、|score| 降序」排序。 */
  listSignalSnapshot(portfolioId: string, barCloseMs: number): SignalSnapshotDbRow[] {
    return this.db.all<SignalSnapshotDbRow>(
      `SELECT portfolio_id, bar_close_ms, symbol, score, tstat, ema_cross, donch_pos,
              side, eligible, selected, weight, reason, created_at_ms
         FROM wide_signal_snapshots
        WHERE portfolio_id = ? AND bar_close_ms = ?
        ORDER BY selected DESC, ABS(COALESCE(score, 0)) DESC, symbol ASC`,
      [portfolioId, barCloseMs],
    );
  }

  getRecentVolReturns(limit = 120, portfolioId?: string): PortfolioVolStateRow[] {
    const boundedLimit = Math.max(1, Math.trunc(limit));
    if (portfolioId) {
      return this.db.all<PortfolioVolStateRow>(
        `SELECT * FROM (
           SELECT * FROM portfolio_vol_state
            WHERE portfolio_id = ?
            ORDER BY bar_close_ms DESC
            LIMIT ?
         ) ORDER BY bar_close_ms ASC`,
        [portfolioId, boundedLimit],
      );
    }
    return this.db.all<PortfolioVolStateRow>(
      `SELECT * FROM (
         SELECT * FROM portfolio_vol_state
          ORDER BY bar_close_ms DESC
          LIMIT ?
       ) ORDER BY bar_close_ms ASC`,
      [boundedLimit],
    );
  }
}
