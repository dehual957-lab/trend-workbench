/**
 * 内存运行态 + 快照聚合。
 *
 * 读接口永远不现场打交易所：引擎每轮对账/执行后刷新这里，
 * API 只读内存与一次轻量 SQLite 查询。
 */
import type { Db } from '../db/client.ts';
import type { RuntimeConfig } from '../config.ts';
import type { AccountSnapshot, OrderSnapshot, PositionSnapshot } from '../brokers/types.ts';
import type { ReconcileReport } from '../execution/reconciler.ts';
import * as ledger from '../db/ledger.ts';
import { WidePortfolioLedger, type PortfolioPositionRow } from '../db/wide-ledger.ts';
import { computeManagedUnrealizedPnl } from '../risk/guard.ts';
import type { MtmRiskStore } from '../risk/degrade-guard.ts';
import { PoolArbitrator } from '../risk/pool-arbiter.ts';
import {
  getLastExchangeSnapshot,
  getRuntimeStatus,
  markStaleControlAudits,
  saveLastExchangeSnapshot,
  insertReconcileReport,
  upsertRuntimeStatus,
  type EnginePhase,
} from '../db/audit.ts';
import { listDecisions, recentExecutionEvents, recentScanEvents, reconcileReportViews } from './queries.ts';
import type {
  EngineHealthView,
  EngineSnapshot,
  PositionView,
  ProtectionOrderView,
  ProtectionView,
  ReconcileReportView,
  RiskView,
  StaleReason,
  WidePortfolioBatchSummary,
  WidePortfolioView,
} from './types.ts';

export interface ExchangeState {
  account: AccountSnapshot | null;
  positions: PositionSnapshot[];
  orders: OrderSnapshot[];
  capturedAtMs: number | null;
}

/** 一次对账只允许读取一次交易所状态；失败项以 errors 返回，由 Reconciler 保持 DIRTY。 */
export interface ExchangeCapture {
  account: AccountSnapshot | null;
  positions: PositionSnapshot[];
  orders: OrderSnapshot[];
  capturedAtMs: number;
  errors: string[];
}

interface StateOptions {
  db: Db;
  config: RuntimeConfig;
  logger?: (line: string) => void;
  clock?: () => number;
  mtmStore?: MtmRiskStore;
  rateLimitProvider?: () => { usedWeight1m: number; state: 'OK' | 'THROTTLED' | 'BANNED' };
  widePortfolioId?: string;
}

const OPEN_INTENT_STATES = new Set(['PENDING_SUBMIT', 'ENTRY_FILLED', 'EXIT_PROTECTED', 'ERROR_RECONCILE']);
const ACTIVE_ORDER_STATES = new Set(['NEW', 'PARTIALLY_FILLED']);

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function toleranceFor(qty: number): number {
  return Math.max(1e-9, Math.abs(qty) * 1e-6);
}

export class LiveState {
  private readonly db: Db;
  private readonly config: RuntimeConfig;
  private readonly log: (line: string) => void;
  private readonly clock: () => number;

  private startedAtMs: number;
  private phase: EnginePhase = 'IDLE';
  private phaseSinceMs: number;
  private currentSymbol: string | null = null;
  private lastEventLoopTickAt: number | null = null;
  private lastLoopTickAt: number | null = null;
  private lastMarketDataAt: number | null = null;
  private lastScanStartedMs: number | null = null;
  private lastScanFinishedMs: number | null = null;
  private lastScanOutcome: string | null = null;
  private lastError: string | null = null;
  private killRequested = false;
  private exchange: ExchangeState = { account: null, positions: [], orders: [], capturedAtMs: null };
  private lastReconcile: ReconcileReport | null = null;
  private nakedSince = new Map<number, number>();
  private eventLoopTimer: ReturnType<typeof setInterval> | null = null;
  private persistTimer: ReturnType<typeof setInterval> | null = null;
  private readonly mtmStore?: MtmRiskStore;
  private readonly rateLimitProvider?: () => { usedWeight1m: number; state: 'OK' | 'THROTTLED' | 'BANNED' };
  private readonly widePortfolioId?: string;

  constructor(options: StateOptions) {
    this.db = options.db;
    this.config = options.config;
    this.log = options.logger ?? (() => {});
    this.clock = options.clock ?? (() => Date.now());
    this.mtmStore = options.mtmStore;
    this.rateLimitProvider = options.rateLimitProvider;
    this.widePortfolioId = options.widePortfolioId;
    this.startedAtMs = this.clock();
    this.phaseSinceMs = this.startedAtMs;
    this.hydrateFromDb();
  }

  private hydrateFromDb(): void {
    try {
      const runtime = getRuntimeStatus(this.db);
      if (!runtime) return;
      // 运行态是「本进程」的心跳；启动时间与阶段起点不能沿用上一个进程。
      this.phaseSinceMs = this.clock();
      this.phase = (runtime.phase as EnginePhase) ?? 'IDLE';
      this.currentSymbol = runtime.current_symbol;
      this.lastEventLoopTickAt = runtime.last_event_loop_tick_at_ms;
      this.lastLoopTickAt = runtime.last_loop_tick_at_ms;
      this.lastMarketDataAt = runtime.last_market_data_at_ms;
      this.lastScanStartedMs = runtime.last_scan_started_ms;
      this.lastScanFinishedMs = runtime.last_scan_finished_ms;
      this.lastScanOutcome = runtime.last_scan_outcome;
      this.lastError = runtime.last_error;
    } catch (error) {
      this.log(`[state] 读取 runtime_status 失败: ${(error as Error).message}`);
    }
    try {
      const saved = getLastExchangeSnapshot(this.db);
      if (saved) {
        const parsed = JSON.parse(saved.snapshot_json) as Partial<ExchangeState>;
        this.exchange = {
          account: parsed.account ?? null,
          positions: Array.isArray(parsed.positions) ? parsed.positions : [],
          orders: Array.isArray(parsed.orders) ? parsed.orders : [],
          capturedAtMs: saved.captured_at_ms,
        };
      }
    } catch (error) {
      this.log(`[state] 读取最后交易所快照失败: ${(error as Error).message}`);
    }
  }

  start(): void {
    if (this.eventLoopTimer) return;
    const now = this.clock();
    this.lastEventLoopTickAt = now;
    this.lastLoopTickAt = now;
    this.persist(now);
    markStaleControlAudits(this.db, now);
    this.eventLoopTimer = setInterval(() => {
      this.lastEventLoopTickAt = this.clock();
    }, 1_000);
    this.persistTimer = setInterval(() => this.persist(this.clock()), 30_000);
    this.eventLoopTimer.unref?.();
    this.persistTimer.unref?.();
  }

  stop(): void {
    if (this.eventLoopTimer) clearInterval(this.eventLoopTimer);
    if (this.persistTimer) clearInterval(this.persistTimer);
    this.eventLoopTimer = null;
    this.persistTimer = null;
    this.persist(this.clock());
  }

  touchLoop(): void {
    this.lastLoopTickAt = this.clock();
    this.persist(this.clock());
  }

  touchMarket(): void {
    this.lastMarketDataAt = this.clock();
  }

  setPhase(phase: EnginePhase, symbol: string | null = this.currentSymbol): void {
    if (this.phase !== phase) {
      this.phase = phase;
      this.phaseSinceMs = this.clock();
    }
    this.currentSymbol = symbol;
    this.persist(this.clock());
  }

  /** 每轮扫描开始时立刻记录，保证 16 币全部无信号时也能看到扫描确实执行过。 */
  beginScan(): void {
    this.lastScanStartedMs = this.clock();
    this.setPhase('SCANNING', null);
  }

  setScanStarted(symbol: string): void {
    // 逐币种的阶段切换只更新当前标的；扫描开始时间由 beginScan() 统一记录，避免被候选币种覆盖。
    this.setPhase('SCANNING', symbol);
  }

  setScanFinished(outcome: string): void {
    this.lastScanFinishedMs = this.clock();
    this.lastScanOutcome = outcome;
    this.setPhase(this.blockedByFlags() ? 'HALTED' : 'IDLE', null);
  }

  markIdle(): void {
    this.setPhase(this.blockedByFlags() ? 'HALTED' : 'IDLE', null);
  }

  private blockedByFlags(): boolean {
    if (this.killRequested) return true;
    const health = ledger.getHealth(this.db);
    if (Number(health.manual_pause) === 1) return true;
    const killed = this.db.get<{ v: number }>('SELECT COALESCE(MAX(global_killed),0) AS v FROM risk_daily_state');
    return Number(killed?.v ?? 0) === 1;
  }

  setError(message: string | null): void {
    this.lastError = message;
  }

  setKillRequested(value: boolean): void {
    this.killRequested = value;
  }

  isKillRequested(): boolean {
    return this.killRequested;
  }

  setExchangeSnapshot(account: AccountSnapshot | null, positions: PositionSnapshot[], orders: OrderSnapshot[]): void {
    const capturedAtMs = this.clock();
    this.exchange = { account, positions, orders, capturedAtMs };
    saveLastExchangeSnapshot(
      this.db,
      JSON.stringify({ account, positions, orders, capturedAtMs }),
      capturedAtMs,
    );
  }

  async refreshExchange(broker: {
    getAccount(): Promise<AccountSnapshot>;
    getPositions(): Promise<PositionSnapshot[]>;
    getOpenOrders(): Promise<OrderSnapshot[]>;
  }): Promise<void> {
    try {
      const [account, positions, orders] = await Promise.all([
        broker.getAccount(),
        broker.getPositions(),
        broker.getOpenOrders(),
      ]);
      this.setExchangeSnapshot(account, positions, orders);
    } catch (error) {
      this.log(`[state] 刷新交易所快照失败: ${(error as Error).message}`);
    }
  }

  /**
   * 对账周期专用：account + positions + openOrders 只读一次，返回给 Reconciler 复用。
   * 任一接口失败都记录在 errors 中（对账必须保持 DIRTY），且不会用空数组覆盖界面最后一份有效快照。
   */
  async captureExchange(broker: {
    getAccount(): Promise<AccountSnapshot>;
    getPositions(): Promise<PositionSnapshot[]>;
    getOpenOrders(): Promise<OrderSnapshot[]>;
  }): Promise<ExchangeCapture> {
    const capturedAtMs = this.clock();
    const [accountResult, positionsResult, ordersResult] = await Promise.allSettled([
      broker.getAccount(),
      broker.getPositions(),
      broker.getOpenOrders(),
    ]);
    const errors: string[] = [];
    const describe = (label: string, result: PromiseSettledResult<unknown>): string | null => {
      if (result.status === 'fulfilled') return null;
      return `${label}: ${(result.reason as Error)?.message ?? String(result.reason)}`;
    };
    for (const message of [
      describe('account', accountResult),
      describe('positions', positionsResult),
      describe('orders', ordersResult),
    ]) {
      if (message) errors.push(message);
    }
    const capture: ExchangeCapture = {
      account: accountResult.status === 'fulfilled' ? accountResult.value : null,
      positions: positionsResult.status === 'fulfilled' ? positionsResult.value : [],
      orders: ordersResult.status === 'fulfilled' ? ordersResult.value : [],
      capturedAtMs,
      errors,
    };
    if (errors.length === 0) {
      this.setExchangeSnapshot(capture.account, capture.positions, capture.orders);
    } else {
      this.log(`[state] 交易所快照读取失败（本轮对账保持 DIRTY）: ${errors.join(' | ')}`);
    }
    return capture;
  }

  recordReconcile(report: ReconcileReport, trigger: string): void {
    this.lastReconcile = report;
    try {
      insertReconcileReport(this.db, report, trigger);
    } catch (error) {
      this.log(`[state] 写对账报告失败: ${(error as Error).message}`);
    }
    this.lastLoopTickAt = this.clock();
    this.persist(this.clock());
  }

  private persist(nowMs: number): void {
    try {
      upsertRuntimeStatus(
        this.db,
        {
          pid: process.pid,
          mode: this.config.mode,
          baseUrl: this.config.binance.baseUrl,
          startedAtMs: this.startedAtMs,
          lastPersistedAtMs: nowMs,
          lastEventLoopTickAtMs: this.lastEventLoopTickAt,
          lastLoopTickAtMs: this.lastLoopTickAt,
          lastMarketDataAtMs: this.lastMarketDataAt,
          phase: this.phase,
          phaseSinceMs: this.phaseSinceMs,
          currentSymbol: this.currentSymbol,
          lastScanStartedMs: this.lastScanStartedMs,
          lastScanFinishedMs: this.lastScanFinishedMs,
          lastScanOutcome: this.lastScanOutcome,
          lastError: this.lastError,
        },
        nowMs,
      );
    } catch (error) {
      this.log(`[state] 写 runtime_status 失败: ${(error as Error).message}`);
    }
  }

  snapshot(source: EngineSnapshot['source'] = 'live'): EngineSnapshot {
    const nowMs = this.clock();
    const health = ledger.getHealth(this.db);
    const account = this.exchange.account;
    const positions = this.exchange.positions;
    const orders = this.exchange.orders;
    const risk = this.riskView();
    const managedPositions = this.positionsView(positions, orders, nowMs);
    const orphanCount = managedPositions.filter((item) => !item.managed).length;
    const lastReconcile = this.lastReconcile
      ? this.reconcileView(this.lastReconcile)
      : reconcileReportViews(this.db, 1)[0] ?? null;
    const ages = this.ages(nowMs);
    const staleReason = this.staleReason(ages);
    const openPositions = managedPositions.filter((item) => item.managed).length;

    const blocked = this.blockedByFlags();
    const degrade = this.mtmStore?.currentDirective(nowMs) ?? null;
    const rateLimit = this.rateLimitProvider?.() ?? null;
    const sizingEq =
      this.config.live.equityCapUsd !== null && this.config.live.equityCapUsd > 0
        ? Math.min(account?.totalEquityUsd ?? this.config.live.accountEquityUsd, this.config.live.equityCapUsd)
        : (account?.totalEquityUsd ?? this.config.live.accountEquityUsd);
    const poolViews = this.config.live.pools?.enabled
      ? new PoolArbitrator({
          live: this.config.live,
          sizingEquityUsd: Math.max(1, sizingEq),
          openIntents: ledger.openIntents(this.db),
        }).snapshotViews()
      : [];

    const isWide = this.isWideStrategy();
    const widePortfolio = isWide ? this.widePortfolioView(positions) : undefined;

    const engine: EngineHealthView = {
      mode: this.config.mode,
      baseUrlHost: hostOf(this.config.binance.baseUrl),
      strategy: this.config.live.strategy as EngineHealthView['strategy'],
      aiPolicy: this.config.live.aiPolicy,
      decisionPolicy: this.config.live.decisionPolicy,
      barIntervalMs: this.config.live.scheduler.barIntervalMs,
      phase:
        blocked && this.phase === 'IDLE'
          ? 'HALTED'
          : !blocked && this.phase === 'HALTED'
            ? 'IDLE'
            : this.phase,
      lastEventLoopTickAt: this.lastEventLoopTickAt,
      lastLoopTickAt: this.lastLoopTickAt,
      lastMarketDataAt: this.lastMarketDataAt,
      ages,
      feedStatus: health.feedStatus,
      reconcileStatus: health.reconcileStatus,
      manualPaused: Number(health.manual_pause) === 1,
      pauseReason: health.pause_reason,
      globalKilled: risk?.globalKilled ?? false,
      killReason: risk?.globalKilled ? risk.tripReason : null,
      killedAtMs: risk?.globalKilled ? risk.updatedAtMs : null,
      lastScanAt: health.last_scan_ms,
      lastReconcileAt: health.last_reconcile_ms,
      lastError: health.last_error ?? this.lastError,
      degradeTier: degrade?.tier ?? 'GREEN',
      mtmDdPct: degrade?.mtmDdPct ?? 0,
      mtmPeakEquityUsd: degrade?.peakEquityUsd,
      mtmLastEvaluatedAt: degrade?.lastEvaluatedAtMs ?? null,
      mtmSampleStale: degrade?.sampleStale ?? false,
      degradeReason: degrade?.reason ?? null,
      rateLimitUsedWeight: rateLimit?.usedWeight1m ?? null,
      rateLimitState: rateLimit?.state ?? null,
    };

    return {
      source,
      stale: source !== 'live' || staleReason !== null,
      staleReason,
      generatedAt: nowMs,
      engine,
      account: account
        ? {
            equityUsd: account.totalEquityUsd,
            availableUsd: account.availableUsd,
            unrealizedPnlUsd: account.unrealizedPnlUsd,
            realizedPnlTodayUsd: risk?.realizedPnlUsd ?? 0,
          }
        : null,
      positions: managedPositions,
      orphanCount,
      risk: risk
        ? {
            ...risk,
            openPositions,
            maxConcurrentPositions: this.config.live.maxConcurrentPositions,
            degradeTier: degrade?.tier ?? 'GREEN',
            mtmDdPct: degrade?.mtmDdPct ?? 0,
            mtmPeakEquityUsd: degrade?.peakEquityUsd,
            mtmSampleStale: degrade?.sampleStale ?? false,
            degradeReason: degrade?.reason ?? null,
          }
        : null,
      pools: poolViews,
      ...(widePortfolio ? { widePortfolio } : {}),
      lastReconcile,
      recentDecisions: listDecisions(this.db, { limit: 20 }),
      recentScans: recentScanEvents(this.db, 5),
      recentExecutions: recentExecutionEvents(this.db, 8),
      capturedAt: this.exchange.capturedAtMs,
    };
  }

  private ages(nowMs: number): EngineHealthView['ages'] {
    return {
      eventLoopMs: this.lastEventLoopTickAt === null ? null : Math.max(0, nowMs - this.lastEventLoopTickAt),
      tradingLoopMs: this.lastLoopTickAt === null ? null : Math.max(0, nowMs - this.lastLoopTickAt),
      marketDataMs: this.lastMarketDataAt === null ? null : Math.max(0, nowMs - this.lastMarketDataAt),
    };
  }

  private staleReason(ages: EngineHealthView['ages']): StaleReason {
    if (ages.eventLoopMs !== null && ages.eventLoopMs > 3_000) return 'BLOCKED_EVENT_LOOP';
    const tradingLimit = Math.max(3 * this.config.live.reconcileIntervalMs, 180_000);
    if (ages.tradingLoopMs !== null && ages.tradingLoopMs > tradingLimit) return 'STALE_TRADING_LOOP';
    if (
      ages.marketDataMs !== null &&
      ages.marketDataMs > 2 * this.config.live.scheduler.barIntervalMs
    ) {
      return 'STALE_MARKET';
    }
    return null;
  }

  private riskView(): (RiskView & { updatedAtMs: number; tripReason: string | null }) | null {
    const today = new Date(this.clock()).toISOString().slice(0, 10);
    const row = this.db.get<{
      trade_date_utc: string;
      start_equity_usd: number;
      realized_pnl_usd: number;
      consecutive_losses: number;
      cooldown_until_ms: number;
      daily_tripped: number;
      global_killed: number;
      trip_reason: string | null;
      updated_at_ms: number;
    }>('SELECT * FROM risk_daily_state WHERE trade_date_utc = ?', [today]);
    const first = this.db.get<{ start_equity_usd: number }>(
      'SELECT start_equity_usd FROM risk_daily_state ORDER BY trade_date_utc ASC LIMIT 1',
    );
    const global = this.db.get<{ global_killed: number; trip_reason: string | null; updated_at_ms: number }>(
      `SELECT global_killed, trip_reason, updated_at_ms
         FROM risk_daily_state WHERE global_killed = 1
        ORDER BY updated_at_ms DESC LIMIT 1`,
    );
    const account = this.exchange.account;
    const rawEquityUsd = account?.totalEquityUsd ?? this.config.live.accountEquityUsd;
    const openIntents = ledger.allIntents(this.db).filter((intent) => OPEN_INTENT_STATES.has(intent.state));
    const managedUnrealized = computeManagedUnrealizedPnl(
      this.exchange.positions,
      openIntents,
      account?.unrealizedPnlUsd ?? 0,
    );
    const equityCapUsd = this.config.live.equityCapUsd;
    const cumRealized = Number(
      this.db.get<{ v: number }>('SELECT COALESCE(SUM(realized_pnl_usd),0) AS v FROM risk_daily_state')?.v ?? 0,
    );
    const rawInitialEquity =
      first?.start_equity_usd ??
      (equityCapUsd !== null && equityCapUsd > 0 ? Math.min(rawEquityUsd, equityCapUsd) : rawEquityUsd);
    const initialEquity =
      equityCapUsd !== null && equityCapUsd > 0 ? Math.min(rawInitialEquity, equityCapUsd) : rawInitialEquity;
    // 绩效回撤轨：启用 equityCapUsd 时使用策略虚拟净值，彻底免疫外部划转与非托管手工单
    const equityUsd =
      equityCapUsd !== null && equityCapUsd > 0
        ? Math.max(0, initialEquity + cumRealized + managedUnrealized)
        : rawEquityUsd;
    const externalOutflowDetected =
      equityCapUsd !== null && equityCapUsd > 0 && rawEquityUsd < equityUsd * 0.9;
    const unrealized = equityCapUsd !== null && equityCapUsd > 0 ? managedUnrealized : (account?.unrealizedPnlUsd ?? 0);
    const peakRow =
      equityCapUsd !== null && equityCapUsd > 0 && rawInitialEquity > equityCapUsd * 1.05
        ? this.db.get<{ v: number }>(
            'SELECT COALESCE(MAX(peak_equity_usd), 0) AS v FROM risk_daily_state WHERE start_equity_usd <= ?',
            [equityCapUsd * 1.05],
          )
        : this.db.get<{ v: number }>('SELECT COALESCE(MAX(peak_equity_usd), 0) AS v FROM risk_daily_state');
    const globalPeak = Math.max(initialEquity, Number(peakRow?.v ?? 0), equityUsd);
    const initialDdUsd = Math.max(0, initialEquity - equityUsd);
    const peakDdUsd = Math.max(0, globalPeak - equityUsd);
    const initialLimitUsd = initialEquity * this.config.live.maxTotalDrawdownPct;
    const peakLimitUsd = globalPeak * this.config.live.maxTotalDrawdownPct;
    const usePeakTrack =
      peakLimitUsd > 0 && peakDdUsd / peakLimitUsd >= (initialLimitUsd > 0 ? initialDdUsd / initialLimitUsd : 0);
    const startEquity = row?.start_equity_usd ?? equityUsd;
    const realized = row?.realized_pnl_usd ?? 0;
    return {
      tradeDateUtc: row?.trade_date_utc ?? today,
      equityUsd,
      rawExchangeEquityUsd: rawEquityUsd,
      externalOutflowDetected,
      realizedPnlUsd: realized,
      unrealizedPnlUsd: unrealized,
      dayLossUsd: realized + unrealized,
      dailyLimitUsd: startEquity * this.config.live.maxDailyLossPct,
      drawdownUsd: usePeakTrack ? peakDdUsd : initialDdUsd,
      drawdownLimitUsd: usePeakTrack ? peakLimitUsd : initialLimitUsd,
      consecutiveLosses: row?.consecutive_losses ?? 0,
      cooldownUntilMs: row?.cooldown_until_ms ?? 0,
      dailyTripped: (row?.daily_tripped ?? 0) === 1,
      globalKilled: global !== undefined && Number(global.global_killed) === 1,
      openPositions: 0,
      maxConcurrentPositions: this.config.live.maxConcurrentPositions,
      riskPerTradePct: this.config.live.riskPerTradePct,
      maxNotionalPct: this.config.live.maxNotionalPct,
      updatedAtMs: row?.updated_at_ms ?? this.clock(),
      tripReason: global?.trip_reason ?? null,
    };
  }

  private isWideStrategy(): boolean {
    return (this.config.live.strategy as string) === 'wide_portfolio_b';
  }

  private hasWideTables(): boolean {
    return Boolean(
      this.db.get<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'portfolio_positions'",
      ),
    );
  }

  private resolveWidePortfolioId(): string {
    if (this.widePortfolioId) return this.widePortfolioId;
    if (this.hasWideTables()) {
      const openRow = this.db.get<{ portfolio_id: string }>(
        `SELECT portfolio_id FROM portfolio_positions
          WHERE status IN ('OPEN','CLOSING')
          ORDER BY updated_at_ms DESC LIMIT 1`,
      );
      if (openRow?.portfolio_id) return openRow.portfolio_id;
      const batchRow = this.db.get<{ portfolio_id: string }>(
        `SELECT portfolio_id FROM rebalance_batches
          ORDER BY bar_close_ms DESC, created_at_ms DESC LIMIT 1`,
      );
      if (batchRow?.portfolio_id) return batchRow.portfolio_id;
    }
    return 'wide_portfolio_b';
  }

  private widePortfolioView(positions: PositionSnapshot[]): WidePortfolioView {
    const portfolioId = this.resolveWidePortfolioId();
    if (!this.hasWideTables()) {
      return {
        portfolioId,
        riskGeneration: 0,
        openPositionsCount: 0,
        grossNotionalUsd: 0,
        netNotionalUsd: 0,
        pendingFlattenJobs: 0,
        latestBatch: null,
      };
    }
    const wideLedger = new WidePortfolioLedger(this.db);
    const activeWide = wideLedger
      .listPositions(portfolioId)
      .filter((row) => row.status === 'OPEN' || row.status === 'CLOSING');
    const liveByKey = new Map<string, PositionSnapshot>();
    for (const pos of positions) {
      if (Math.abs(pos.positionAmt) <= 0) continue;
      const dir = pos.positionAmt > 0 ? 'LONG' : 'SHORT';
      liveByKey.set(`${pos.symbol}|${dir}`, pos);
    }

    let grossNotionalUsd = 0;
    let netNotionalUsd = 0;
    for (const widePos of activeWide) {
      const live = liveByKey.get(`${widePos.symbol}|${widePos.direction}`);
      const notional = live
        ? Math.abs(live.positionAmt) * (live.markPrice > 0 ? live.markPrice : live.entryPrice)
        : Math.abs(widePos.qty) * Math.max(0, widePos.avg_entry_price ?? 0);
      if (!Number.isFinite(notional)) continue;
      grossNotionalUsd += notional;
      netNotionalUsd += widePos.direction === 'LONG' ? notional : -notional;
    }

    const latestRow = wideLedger.listRecentRebalanceBatches(portfolioId, 1)[0] ?? null;
    const latestBatch: WidePortfolioBatchSummary | null = latestRow
      ? {
          batchId: latestRow.batch_id,
          riskGeneration: latestRow.risk_generation,
          barCloseMs: latestRow.bar_close_ms,
          phase: latestRow.phase,
          universeCount: latestRow.universe_count,
          freshnessRatio: latestRow.freshness_ratio,
          plannedOrders: latestRow.planned_orders,
          executedOrders: latestRow.executed_orders,
          skippedMinNotional: latestRow.skipped_min_notional,
          avgSlippageBps: latestRow.avg_slippage_bps,
          abortReason: latestRow.abort_reason,
          createdAtMs: latestRow.created_at_ms,
          updatedAtMs: latestRow.updated_at_ms,
        }
      : null;

    return {
      portfolioId,
      riskGeneration: wideLedger.getRiskGeneration(),
      openPositionsCount: activeWide.length,
      grossNotionalUsd: Number(grossNotionalUsd.toFixed(4)),
      netNotionalUsd: Number(netNotionalUsd.toFixed(4)),
      pendingFlattenJobs: wideLedger.listPendingFlattenJobs().length,
      latestBatch,
    };
  }

  private wideProtectionView(
    widePos: PortfolioPositionRow,
    position: PositionSnapshot,
    exchangeOrders: OrderSnapshot[],
    nowMs: number,
  ): ProtectionView {
    const positionQty = Math.abs(position.positionAmt);
    const exchangeByClientId = new Map(exchangeOrders.map((order) => [order.clientOrderId, order]));
    const activeClientId = widePos.active_stop_client_id;
    const supersededClientId = widePos.superseded_stop_client_id;
    const exStop =
      (activeClientId ? exchangeByClientId.get(activeClientId) : undefined) ??
      (supersededClientId ? exchangeByClientId.get(supersededClientId) : undefined);

    const stopLoss: ProtectionOrderView | null =
      exStop || activeClientId
        ? {
            role: 'STOP_LOSS',
            orderId: exStop?.exchangeOrderId ?? widePos.active_stop_algo_id,
            clientOrderId: exStop?.clientOrderId ?? activeClientId!,
            status: exStop?.status ?? (widePos.stop_state === 'ACTIVE' ? 'NEW' : 'UNKNOWN'),
            qty: Number(exStop?.origQty ?? widePos.qty),
            stopPrice: Number(exStop?.stopPrice ?? widePos.stop_price ?? 0),
            workingType: exStop?.workingType ?? 'MARK_PRICE',
          }
        : null;

    const exchangeConfirmed = exStop !== undefined;
    const slActive = stopLoss !== null && ACTIVE_ORDER_STATES.has(stopLoss.status);
    const tolerance = toleranceFor(positionQty);
    const slMismatch = stopLoss !== null && Math.abs(stopLoss.qty - positionQty) > tolerance;
    const protectionStale = stopLoss !== null && stopLoss.qty > positionQty + tolerance;
    const complete = exchangeConfirmed && slActive && !slMismatch;

    const nakedKey = -widePos.id;
    if (complete) {
      this.nakedSince.delete(nakedKey);
    } else if (!this.nakedSince.has(nakedKey)) {
      this.nakedSince.set(nakedKey, nowMs);
    }
    const since = this.nakedSince.get(nakedKey) ?? null;

    return {
      complete,
      stopLoss,
      takeProfits: [],
      nakedSinceMs: since === null ? null : Math.max(0, nowMs - since),
      positionQty,
      qtyMismatch: slMismatch,
      protectionStale,
      exchangeConfirmed,
      tpMode: 'TRAILING_ONLY',
      stopDriver: 'CATASTROPHIC_25PCT',
      initialStop: widePos.stop_price,
      divergenceTrimDone: false,
    };
  }

  private positionsView(positions: PositionSnapshot[], orders: OrderSnapshot[], nowMs: number): PositionView[] {
    const widePositionsByKey = new Map<string, PortfolioPositionRow>();
    if (this.isWideStrategy() && this.hasWideTables()) {
      const wideLedger = new WidePortfolioLedger(this.db);
      const portfolioId = this.resolveWidePortfolioId();
      for (const row of wideLedger.listPositions(portfolioId)) {
        if (row.status === 'OPEN' || row.status === 'CLOSING') {
          widePositionsByKey.set(`${row.symbol}|${row.direction}`, row);
        }
      }
    }

    const intents = ledger
      .allIntents(this.db)
      .filter((intent) => OPEN_INTENT_STATES.has(intent.state));
    return positions
      .filter((position) => Math.abs(position.positionAmt) > 0)
      .map((position) => {
        const direction: 'LONG' | 'SHORT' = position.positionAmt > 0 ? 'LONG' : 'SHORT';
        const widePos = widePositionsByKey.get(`${position.symbol}|${direction}`) ?? null;
        if (widePos) {
          const protection = this.wideProtectionView(widePos, position, orders, nowMs);
          return {
            symbol: position.symbol,
            direction,
            positionAmt: position.positionAmt,
            entryPrice: position.entryPrice,
            markPrice: position.markPrice,
            liquidationPrice: position.liquidationPrice ?? null,
            unrealizedPnl: position.unrealizedPnl,
            leverage: position.leverage,
            marginType: position.marginType,
            managed: true,
            intentId: null,
            decisionId: null,
            traceId: null,
            strategyId: 'wide_portfolio_b',
            coinArchetype: null,
            poolId: widePos.portfolio_id,
            entryDegradeTier: null,
            entryMtmDdPct: null,
            maxHoldExitAtMs: null,
            protection,
            qtyMismatch: protection.qtyMismatch,
          };
        }

        const intent =
          intents
            .filter(
              (candidate) =>
                candidate.symbol === position.symbol &&
                (candidate.side === 'BUY' ? 'LONG' : 'SHORT') === direction,
            )
            .sort((a, b) => b.id - a.id)[0] ?? null;
        const protection = intent ? this.protectionView(intent, position, orders, nowMs) : null;
        const decision = intent
          ? this.db.get<{ trace_id: string | null }>('SELECT trace_id FROM ai_decisions WHERE id = ?', [
              intent.decision_id,
            ])
          : undefined;
        return {
          symbol: position.symbol,
          direction,
          positionAmt: position.positionAmt,
          entryPrice: position.entryPrice,
          markPrice: position.markPrice,
          liquidationPrice: position.liquidationPrice ?? null,
          unrealizedPnl: position.unrealizedPnl,
          leverage: position.leverage,
          marginType: position.marginType,
          managed: intent !== null,
          intentId: intent?.id ?? null,
          decisionId: intent?.decision_id ?? null,
          traceId: decision?.trace_id ?? null,
          strategyId: intent?.strategy_id ?? null,
          coinArchetype: intent?.coin_archetype ?? null,
          poolId: intent?.pool_id ?? 'LEGACY',
          entryDegradeTier: intent?.entry_degrade_tier ?? null,
          entryMtmDdPct: intent?.entry_mtm_dd_pct ?? null,
          maxHoldExitAtMs: intent?.max_hold_exit_at_ms ?? null,
          protection,
          qtyMismatch: protection?.qtyMismatch ?? false,
        };
      });
  }

  private protectionView(
    intent: ledger.IntentRow,
    position: PositionSnapshot,
    exchangeOrders: OrderSnapshot[],
    nowMs: number,
  ): ProtectionView {
    const locals = ledger.ordersForIntent(this.db, intent.id);
    const decision = this.db.get<{ ai_tp_mode: string | null }>(
      'SELECT ai_tp_mode FROM ai_decisions WHERE id = ?',
      [intent.decision_id],
    );
    const tpMode = decision?.ai_tp_mode ?? null;
    const positionQty = Math.abs(position.positionAmt);
    const direction: 'LONG' | 'SHORT' = position.positionAmt > 0 ? 'LONG' : 'SHORT';
    const exchangeByClientId = new Map(exchangeOrders.map((order) => [order.clientOrderId, order]));
    const views: ProtectionOrderView[] = [];
    for (const role of ['STOP_LOSS', 'TP1', 'TP2'] as const) {
      const candidates = locals
        .filter((row) => row.role === role)
        .map((local) => {
          const exchange = exchangeByClientId.get(local.client_order_id);
          return {
            id: local.id,
            view: {
              role,
              orderId: exchange?.exchangeOrderId ?? local.exchange_order_id,
              clientOrderId: local.client_order_id,
              status: exchange?.status ?? local.status,
              qty: Number(exchange?.origQty ?? local.qty),
              stopPrice: Number(exchange?.stopPrice ?? local.stop_price),
              workingType: exchange?.workingType ?? local.working_type,
            } satisfies ProtectionOrderView,
          };
        });
      // 处理 _SL 与 _SLR1/_SLR2 共存：优先活跃单 → 覆盖数量最足 → 按方向最紧止损 → 最新 id。
      const selected =
        candidates.length === 0
          ? undefined
          : [...candidates].sort((a, b) => {
              if (role === 'STOP_LOSS') {
                const aActive = ACTIVE_ORDER_STATES.has(a.view.status) ? 1 : 0;
                const bActive = ACTIVE_ORDER_STATES.has(b.view.status) ? 1 : 0;
                if (bActive !== aActive) return bActive - aActive;
                if (b.view.qty !== a.view.qty) return b.view.qty - a.view.qty;
                if (b.view.stopPrice !== a.view.stopPrice) {
                  return direction === 'LONG'
                    ? b.view.stopPrice - a.view.stopPrice
                    : a.view.stopPrice - b.view.stopPrice;
                }
              }
              return b.id - a.id;
            })[0];
      if (selected) views.push(selected.view);
    }
    const stopLoss = views.find((view) => view.role === 'STOP_LOSS') ?? null;
    const takeProfits = views.filter((view) => view.role !== 'STOP_LOSS');
    const filledTps = takeProfits.filter((view) => view.status === 'FILLED').length;
    const exchangeConfirmed =
      views.length > 0 &&
      views.every(
        (view) =>
          exchangeByClientId.has(view.clientOrderId) || view.status === 'FILLED' || view.status === 'CANCELED',
      );
    const slActive = stopLoss !== null && ACTIVE_ORDER_STATES.has(stopLoss.status);
    const tpsActive = takeProfits.filter((view) => ACTIVE_ORDER_STATES.has(view.status));
    const trailingOnly = tpMode === 'TRAILING_ONLY';
    const tolerance = toleranceFor(positionQty);
    const slMismatch = stopLoss !== null && Math.abs(stopLoss.qty - positionQty) > tolerance;
    const tpTotal = tpsActive.reduce((sum, view) => sum + view.qty, 0);
    const tpMismatch = tpTotal > positionQty + tolerance;
    const protectionStale = (stopLoss !== null && stopLoss.qty > positionQty + tolerance) || tpMismatch;
    const complete =
      exchangeConfirmed &&
      slActive &&
      (trailingOnly || tpsActive.length > 0 || filledTps > 0) &&
      !slMismatch &&
      !tpMismatch;
    if (complete) {
      this.nakedSince.delete(intent.id);
    } else if (!this.nakedSince.has(intent.id)) {
      this.nakedSince.set(intent.id, nowMs);
    }
    const since = this.nakedSince.get(intent.id) ?? null;
    return {
      complete,
      stopLoss,
      takeProfits,
      nakedSinceMs: since === null ? null : Math.max(0, nowMs - since),
      positionQty,
      qtyMismatch: slMismatch || tpMismatch,
      protectionStale,
      exchangeConfirmed,
      tpMode,
      stopDriver: intent.stop_driver ?? null,
      initialStop: intent.initial_stop ?? intent.planned_stop,
      divergenceTrimDone: Number(intent.divergence_trim_done ?? 0) === 1,
    };
  }

  private reconcileView(report: ReconcileReport): ReconcileReportView {
    return {
      id: 0,
      trigger: 'memory',
      startedAtMs: report.startedAtMs,
      finishedAtMs: report.finishedAtMs,
      durationMs: report.durationMs,
      clean: report.clean,
      blocking: report.blocking,
      issues: report.issues,
      summary: {
        openIntents: report.openIntents,
        exchangePositions: report.exchangePositions,
        exchangeOrders: report.exchangeOrders,
        adoptedEntries: report.adoptedEntries,
        reattachedStops: report.reattachedStops,
        cancelledOrphans: report.cancelledOrphans,
        flattened: report.flattened,
        nakedRecoveries: report.nakedRecoveries,
      },
      createdAtMs: report.finishedAtMs,
    };
  }
}
