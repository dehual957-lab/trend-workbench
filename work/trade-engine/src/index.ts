/**
 * 守护进程主入口（契约 §二 index.ts）：优雅退出 SIGINT/SIGTERM。
 *
 * 一次收线扫描的完整链路：
 *   行情新鲜度 → 特征快照 → DeepSeek 决策 → 硬风控裁决 → 落库 ai_decisions
 *   → （仅 EXECUTED）执行引擎下单 + 挂保护单 → 通知
 * 任何一步失败都不会让「已有持仓的保护单」失去维护：保护单由引擎与 reconciler 独立负责，
 * 扫描链路只是「开新仓」的唯一入口。
 */
import fs from 'node:fs';
import path from 'node:path';

import { loadConfig, enabledSymbols, assertAiCredentials, assertBinanceCredentials, type RuntimeConfig } from './config.ts';
import { openDatabase, type Db } from './db/client.ts';
import { migrate } from './db/migrations.ts';
import * as ledger from './db/ledger.ts';
import { BinanceFuturesBroker } from './brokers/binance-futures.ts';
import type { BrokerAdapter, ExchangeSymbolFilters, Kline } from './brokers/types.ts';
import { DeepSeekClient } from './ai/deepseek-client.ts';
import type { AiDecision } from './ai/schema.ts';
import { buildAiFeatureSnapshot } from './scanner/feature-builder.ts';
import { evaluatePendingPlans, finalizePlan, generatePendingPlan, planToSelection } from './scanner/plan-lifecycle.ts';
import { isMarkInsideEntryZone } from './scanner/plan-confirmation.ts';
import {
  expireStalePlans,
  getPlanById,
  listOpenPlans,
  listRestingPlans,
  markPlanEntryPlaced,
  prunePlans,
  recoverTriggeredPlans,
  setCooldown,
  updatePlan,
  type PendingPlanRow,
} from './scanner/plan-store.ts';
import { StaleGuard, expectedLatestClosedBarOpenMs } from './scanner/stale-guard.ts';
import { fetchTakerFlow } from './scanner/taker-flow.ts';
import { isCounterHigherTrend } from './scanner/counter-trend.ts';
import { BarScheduler, isCatchUpBar } from './scanner/scheduler.ts';
import { KlineFeed } from './scanner/market-feed.ts';
import { RiskLedger, evaluateGate, gateLimitsFrom } from './risk/guard.ts';
import { sizePosition } from './risk/position-sizer.ts';
import { ExecutionEngine, type ClosedEvent } from './execution/engine.ts';
import { Reconciler } from './execution/reconciler.ts';
import { CounterfactualSettler } from './training/counterfactual.ts';
import { createNotifierFromConfig, type Notifier } from './notify/webhook.ts';
import { LiveState } from './api/state.ts';
import { AsyncMutex, type ControlDeps } from './api/control.ts';
import { startControlApi, type ControlApiHandle } from './api/server.ts';
import {
  insertEngineEvent,
  pruneAuditRows,
  systemTraceId,
  traceIdFor,
  upsertDecisionAudit,
} from './db/audit.ts';

/** PLAN_FIRST 下 AI 结果尚未返回时使用的占位决策（仅用于门禁签名，AI 层已被策略跳过）。 */
const ADVISORY_STUB: AiDecision = {
  action: 'HOLD',
  confidence: 0,
  sizeMultiplier: 1,
  tpMode: 'TP1_FULL',
  riskFlags: [],
  reasoning: 'PLAN_FIRST：AI 顾问并行评估中',
};

export interface EngineLogger {
  (line: string): void;
  close?: () => void;
}

export function createLogger(logDir: string, options: { stdout?: boolean } = {}): EngineLogger {
  fs.mkdirSync(logDir, { recursive: true });
  const day = new Date().toISOString().slice(0, 10);
  const file = path.join(logDir, `engine-${day}.log`);
  const stream = fs.createWriteStream(file, { flags: 'a' });
  const logger = ((line: string) => {
    const stamped = `${new Date().toISOString()} ${line}`;
    if (options.stdout !== false) console.log(stamped);
    stream.write(`${stamped}\n`);
  }) as EngineLogger;
  logger.close = () => stream.end();
  return logger;
}

export interface RuntimeHandle {
  config: RuntimeConfig;
  db: Db;
  broker: BrokerAdapter;
  engine: ExecutionEngine;
  reconciler: Reconciler;
  guard: StaleGuard;
  feed: KlineFeed;
  scheduler: BarScheduler;
  deepseek: DeepSeekClient;
  filters: Map<string, ExchangeSymbolFilters>;
  log: EngineLogger;
  shutdown: (reason: string) => Promise<void>;
  /** 测试/运维用：立刻跑一次指定收盘 K 线的扫描 */
  scanOnce: (barOpenMs: number) => Promise<ScanResult[]>;
  riskLedger: RiskLedger;
  notifier: Notifier;
  state: LiveState;
  operationLock: AsyncMutex;
  api: ControlApiHandle | null;
}

export interface ScanResult {
  symbol: string;
  outcome:
    | 'SKIPPED_STALE'
    | 'SKIPPED_NOT_LATEST'
    | 'PLAN_GENERATED'
    | 'PLAN_PENDING_LIMIT'
    | 'ENTRY_PENDING'
    | 'SKIPPED_NO_TARGET_BAR'
    | 'SKIPPED_NO_PLAN'
    | 'SKIPPED_DUPLICATE'
    | 'GATE_HOLD'
    | 'GATE_REJECTED'
    | 'EXECUTED'
    | 'EXEC_FAILED'
    | 'ERROR';
  decisionId: number | null;
  gateStatus: string | null;
  detail: string;
}

function latestClosedBarMs(klines: Kline[]): number | null {
  const closed = klines.filter((bar) => bar.closed === true);
  const last = closed.at(-1);
  return last ? last.time * 1000 : null;
}

export async function startEngine(options: { config?: RuntimeConfig; stdoutLog?: boolean } = {}): Promise<RuntimeHandle> {
  const config = options.config ?? loadConfig();
  const log = createLogger(config.logDir, { stdout: options.stdoutLog ?? true });
  log(`[boot] pid=${process.pid} mode=${config.mode} base=${config.binance.baseUrl} db=${config.dbPath} cfg=${config.configPath}`);
  log(`[boot] ai model=${config.ai.model} base=${config.ai.baseUrl} prompt=${config.ai.promptVersion}`);
  if (config.mode === 'LIVE') {
    log('[boot] LIVE 模式已确认（CONFIRM_LIVE_TRADING 有效，Stage 2）');
  }

  const db = openDatabase({ filePath: config.dbPath });
  const migration = migrate(db);
  log(`[boot] schema v${migration.version} tables=${migration.tables.join(',')}`);
  try {
    const recovered = recoverTriggeredPlans(db, Date.now());
    if (recovered > 0) log(`[boot] 恢复上次未结算的 TRIGGERED 计划 ${recovered} 条`);
  } catch (error) {
    log(`[boot] 计划恢复失败: ${(error as Error).message}`);
  }
  try {
    pruneAuditRows(db, Date.now());
  } catch (error) {
    log(`[boot] 审计保留清理失败: ${(error as Error).message}`);
  }

  assertBinanceCredentials(config);
  assertAiCredentials(config);

  const broker: BrokerAdapter = new BinanceFuturesBroker({
    apiKey: config.binance.apiKey,
    apiSecret: config.binance.apiSecret,
    baseUrl: config.binance.baseUrl,
    mode: config.mode,
    timeoutMs: config.binance.timeoutMs,
    logger: log,
  });

  const notifier = createNotifierFromConfig(config, log);
  const deepseek = new DeepSeekClient({
    apiKey: config.ai.apiKey,
    baseUrl: config.ai.baseUrl,
    model: config.ai.model,
    timeoutMs: config.ai.timeoutMs,
    temperature: config.ai.temperature,
    maxTokens: config.ai.maxTokens,
    promptVersion: config.ai.promptVersion,
    jsonMode: config.ai.jsonMode,
    sessionHeader: config.ai.sessionHeader,
    extraHeaders: config.ai.extraHeaders,
    logger: log,
  });

  const riskLedger = new RiskLedger(db, {
    initialEquityUsd: config.live.accountEquityUsd,
    maxDailyLossPct: config.live.maxDailyLossPct,
    maxTotalDrawdownPct: config.live.maxTotalDrawdownPct,
    maxConsecutiveLosses: config.live.maxConsecutiveLosses,
    cooldownHours: config.live.cooldownHours,
  });
  // 平仓结算拿不到交易所权益时的兜底；绝不再回落到静态 accountEquityUsd。
  let lastKnownEquityUsd = config.live.accountEquityUsd;

  const state = new LiveState({ db, config, logger: log });
  const operationLock = new AsyncMutex();

  const alert = async (level: 'INFO' | 'WARN' | 'CRITICAL', title: string, detail: string) => {
    log(`[alert][${level}] ${title} :: ${detail}`);
    await notifier.send({ level, title, detail, atMs: Date.now() });
  };

  const engine = new ExecutionEngine({
    db,
    broker,
    mode: config.mode,
    logger: log,
    alert,
    stopLossRetries: config.live.protection.stopLossRetries,
    retryDelayMs: config.live.protection.retryDelayMs,
    workingType: config.live.protection.workingType,
    nakedPositionMaxMs: config.live.protection.nakedPositionMaxMs,
    guardBeforeSubmit: () => {
      const health = ledger.getHealth(db);
      if (Number(health.manual_pause) === 1) return { ok: false, reason: 'MANUAL_PAUSED' };
      if (state.isKillRequested()) return { ok: false, reason: 'KILL_REQUESTED' };
      const killed = db.get<{ v: number }>('SELECT COALESCE(MAX(global_killed),0) AS v FROM risk_daily_state');
      if (Number(killed?.v ?? 0) === 1) return { ok: false, reason: 'KILL_SWITCH_ACTIVE' };
      return { ok: true };
    },
    onClosed: async (event: ClosedEvent) => {
      const label = config.mode === 'LIVE' ? 'LIVE_FILL' : 'PAPER_FILL';
      try {
        ledger.settleDecision(db, event.decisionId, {
          labelSource: label,
          netPnlBps: event.netPnlBps,
          mfeBps: null,
          maeBps: null,
          settledAtMs: event.nowMs,
        });
      } catch (error) {
        log(`[risk][CRITICAL] settleDecision 失败: ${(error as Error).message}`);
      }
      let settledEquityUsd = lastKnownEquityUsd + event.pnlUsd;
      try {
        const sizing = await equityForSizing();
        if (Number.isFinite(sizing.equityUsd) && sizing.equityUsd > 0) {
          settledEquityUsd = sizing.equityUsd;
          lastKnownEquityUsd = sizing.equityUsd;
        }
      } catch (error) {
        log(`[risk] 平仓后读取交易所权益失败，使用 lastKnown+pnl: ${(error as Error).message}`);
      }
      try {
        riskLedger.recordClosedTrade(
          { pnlUsd: event.pnlUsd, equityUsd: settledEquityUsd, reason: event.reason },
          event.nowMs,
        );
      } catch (error) {
        // onClosed 在 engine.closeIntent 中被 await；抛错会把已成功的平仓标成 ERROR_RECONCILE。
        log(`[risk][CRITICAL] recordClosedTrade 失败: ${(error as Error).message}`);
      }
      if (event.reason === 'STOP_LOSS') {
        try {
          const intervalMs = config.live.scheduler.barIntervalMs;
          const nextBarMs = Math.floor(event.nowMs / intervalMs) * intervalMs + intervalMs;
          setCooldown(
            db,
            `${event.symbol}:${event.direction.toLowerCase()}`,
            nextBarMs + config.live.stopCooldownBars * intervalMs,
            'STOP_LOSS',
            event.nowMs,
          );
        } catch (error) {
          log(`[plan] 写入止损冷却失败: ${(error as Error).message}`);
        }
      }
      try {
        await alert('INFO', `平仓 ${event.symbol}`, `${event.direction} ${event.qty}@${event.exitPrice} net=${event.pnlUsd.toFixed(4)} (${event.netPnlBps.toFixed(1)}bps) ${event.reason}`);
      } catch (error) {
        log(`[alert] 平仓通知失败: ${(error as Error).message}`);
      }
    },
  });

  const reconciler = new Reconciler({
    db,
    broker,
    engine,
    logger: log,
    alert,
    nakedPositionMaxMs: config.live.protection.nakedPositionMaxMs,
  });

  // ── 启动前置校验 ────────────────────────────────────────────────────
  // 交易所网络偶发超时不应让守护进程崩溃：重试 3 次，仍失败才退出交给 systemd。
  const bootProbe = async (): Promise<number> => {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await broker.ping();
        return await broker.syncTime();
      } catch (error) {
        lastError = error;
        log(`[boot] 交易所连通探针失败 ${attempt}/3: ${(error as Error).message}`);
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  };
  const offset = await bootProbe();
  log(`[boot] 交易所时钟偏移 ${offset}ms`);
  if (Math.abs(offset) > 5000) {
    log('[boot] 时钟偏移 > 5s，签名可能被拒');
    if (config.mode === 'LIVE') throw new Error(`时钟偏移 ${offset}ms 超过 5000ms，LIVE 模式拒绝启动`);
  }

  // ── 权益基线：用交易所真实余额播种当日行，并校验首日基线 ────────────
  try {
    const account = await broker.getAccount();
    lastKnownEquityUsd = account.totalEquityUsd;
    const wallet = Number(account.walletBalanceUsd);
    const bootEquity = Number.isFinite(wallet) && wallet > 0 ? wallet : account.totalEquityUsd - account.unrealizedPnlUsd;
    if (Number.isFinite(bootEquity) && bootEquity > 0) {
      const seeded = riskLedger.ensureDay(Date.now(), bootEquity);
      log(
        `[boot] 账户 wallet=${wallet.toFixed(2)} total=${account.totalEquityUsd.toFixed(2)} unrealized=${account.unrealizedPnlUsd.toFixed(4)} ` +
          `当日 start_equity=${seeded.start_equity_usd.toFixed(2)} initial=${riskLedger.initialEquityUsd().toFixed(2)}`,
      );
    }
    const baseline = riskLedger.assertBaseline(account, config.mode);
    log(`[boot] ${baseline.ok ? 'OK' : 'CRITICAL'} ${baseline.message}`);
    if (!baseline.ok && config.mode === 'LIVE') {
      ledger.updateHealth(
        db,
        { manualPause: true, pauseReason: 'BASELINE_MISMATCH', pausedAtMs: Date.now(), lastError: baseline.message },
        Date.now(),
      );
      await alert('CRITICAL', '权益基线不一致，已暂停开新仓', baseline.message);
    }
  } catch (error) {
    log(`[boot] 账户权益读取失败，跳过基线校验: ${(error as Error).message}`);
  }
  const initialEquity = riskLedger.initialEquityUsd();
  log(
    `[boot] 风控线 initial=${initialEquity.toFixed(2)} ` +
      `dailyLossLimit=${(initialEquity * config.live.maxDailyLossPct).toFixed(2)} ` +
      `globalDrawdownLimit=${(initialEquity * config.live.maxTotalDrawdownPct).toFixed(2)}`,
  );

  const symbols = enabledSymbols(config.live);
  // exchangeInfo 较大，跨境路由偶发超时；重试 3 次仍失败才交给 systemd。
  const filters = await (async () => {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        return await broker.getSymbolFilters(symbols.map((item) => item.symbol));
      } catch (error) {
        lastError = error;
        log(`[boot] 合约过滤器拉取失败 ${attempt}/3: ${(error as Error).message}`);
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 3000));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  })();
  for (const [symbol, filter] of filters) {
    log(
      `[boot] ${symbol} tick=${filter.tickSize} step=${filter.stepSize} minQty=${filter.minQty} minNotional=${filter.minNotional} status=${filter.status}`,
    );
  }
  const positionMode = await broker.ensurePositionModeOneWay();
  log(`[boot] 持仓模式 ONE_WAY（changed=${positionMode.changed}）`);
  for (const item of symbols) {
    const margin = await broker.ensureIsolated(item.symbol);
    const leverage = await broker.ensureLeverage(item.symbol, config.live.leverage);
    log(`[boot] ${item.symbol} 逐仓(changed=${margin.changed}) 杠杆=${leverage.leverage}×`);
  }

  // ── 启动自愈对账 ────────────────────────────────────────────────────
  const startupReport = await reconciler.runStartup();
  log(`[boot] 启动对账 clean=${startupReport.clean} blocking=${startupReport.blocking} adopted=${startupReport.adoptedEntries} reattached=${startupReport.reattachedStops}`);
  state.recordReconcile(startupReport, 'startup');
  await state.refreshExchange(broker);
  state.start();
  state.markIdle();

  // ── 行情新鲜度 ──────────────────────────────────────────────────────
  const guard = new StaleGuard(
    {
      barIntervalMs: config.live.scheduler.barIntervalMs,
      entryOffsetMs: config.live.scheduler.entryOffsetMs,
      closeDelayToleranceMs: config.live.staleGuard.closeDelayToleranceMs,
      consecutiveErrorsToHalt: config.live.staleGuard.consecutiveErrorsToHalt,
      recoveryCycles: config.live.staleGuard.recoveryCycles,
    },
    log,
  );

  // 启动探针：连续 2 个健康周期才放行开新仓（契约：连续 2 周期恢复后解除）
  for (let probe = 0; probe < config.live.staleGuard.recoveryCycles; probe += 1) {
    try {
      const probeKlines = await broker.getKlines(symbols[0]!.symbol, '1h', 3);
      guard.recordSuccess(latestClosedBarMs(probeKlines), Date.now(), { skipDelayCheck: true });
      state.touchMarket();
    } catch (error) {
      guard.recordError(`启动探针失败: ${(error as Error).message}`);
    }
  }
  ledger.updateHealth(db, { feedStatus: guard.state().status, lastScanMs: null }, Date.now());
  log(`[boot] feed_status=${guard.state().status} (${guard.state().detail})`);

  const feed = new KlineFeed({
    wsBaseUrl: config.binance.wsUrl,
    symbols: symbols.map((item) => item.symbol),
    interval: config.live.scheduler.barIntervalMs === 14_400_000 ? '4h' : '1h',
    stallMs: config.wsStallMs ?? undefined,
    mode: config.binance.wsMode,
    wsApiUrl: config.binance.wsApiUrl,
    logger: log,
  });
  feed.subscribe((event) => {
    if (event.type === 'frame') {
      guard.recordFrame(event.atMs);
      state.touchMarket();
    }
    if (event.type === 'stalled') guard.recordWsStall(event.reason);
    if (event.type === 'recovered') log('[feed] WS 有帧了，等待连续健康证据');
  });
  feed.start();

  // ── 工具函数 ────────────────────────────────────────────────────────
  function currentEquityUsd(): number {
    if (config.live.equitySource === 'CONFIG') {
      const realized = db.get<{ v: number }>('SELECT COALESCE(SUM(realized_pnl_usd),0) AS v FROM trade_intents');
      return config.live.accountEquityUsd + Number(realized?.v ?? 0);
    }
    return config.live.accountEquityUsd;
  }

  async function equityForSizing(): Promise<{ equityUsd: number; unrealizedPnlUsd: number }> {
    if (config.live.equitySource === 'EXCHANGE') {
      const account = await broker.getAccount();
      lastKnownEquityUsd = account.totalEquityUsd;
      return { equityUsd: account.totalEquityUsd, unrealizedPnlUsd: account.unrealizedPnlUsd };
    }
    let unrealized = 0;
    try {
      const positions = await broker.getPositions();
      unrealized = positions.reduce((sum, position) => sum + position.unrealizedPnl, 0);
    } catch {
      /* 拿不到未实现盈亏时按 0 计，风控仍以已实现亏损为主要判据 */
    }
    const equityUsd = currentEquityUsd();
    lastKnownEquityUsd = equityUsd;
    return { equityUsd, unrealizedPnlUsd: unrealized };
  }

  async function scanOnce(barOpenMs: number): Promise<ScanResult[]> {
    return operationLock.run(() => scanOnceInner(barOpenMs));
  }

  async function scanOnceInner(barOpenMs: number): Promise<ScanResult[]> {
    const results: ScanResult[] = [];
    for (const item of symbols) {
      try {
        results.push(await scanSymbol(item.symbol, barOpenMs));
      } catch (error) {
        const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        log(`[scan] ${item.symbol} 异常: ${message}`);
        state.setError(message);
        insertEngineEvent(db, {
          atMs: Date.now(),
          traceId: traceIdFor(item.symbol, '1h', barOpenMs),
          kind: 'ERROR',
          symbol: item.symbol,
          detail: { message },
        });
        results.push({ symbol: item.symbol, outcome: 'ERROR', decisionId: null, gateStatus: null, detail: message });
      }
    }
    ledger.updateHealth(db, { lastScanMs: Date.now(), feedStatus: guard.state().status }, Date.now());
    state.setScanFinished(results.map((item) => `${item.symbol}:${item.outcome}`).join(','));
    state.touchLoop();
    return results;
  }

  async function scanSymbol(symbol: string, barOpenMs: number): Promise<ScanResult> {
    const traceId = traceIdFor(symbol, '1h', barOpenMs);
    let activePlan: PendingPlanRow | null = null;
    state.setScanStarted(symbol);
    insertEngineEvent(db, {
      atMs: Date.now(),
      traceId,
      kind: 'SCAN_STARTED',
      symbol,
      detail: { barOpenMs },
    });
    const windowBars = config.live.analysisWindowBars;
    let klines1h: Kline[];
    try {
      klines1h = await broker.getKlines(symbol, '1h', windowBars + 20);
    } catch (error) {
      guard.recordError(`getKlines(${symbol}) 失败: ${(error as Error).message}`);
      return { symbol, outcome: 'SKIPPED_STALE', decisionId: null, gateStatus: null, detail: `行情拉取失败: ${(error as Error).message}` };
    }
    guard.recordSuccess(latestClosedBarMs(klines1h), Date.now());
    state.touchMarket();
    ledger.updateHealth(db, { feedStatus: guard.state().status }, Date.now());
    if (!guard.isHealthy) {
      return { symbol, outcome: 'SKIPPED_STALE', decisionId: null, gateStatus: null, detail: guard.state().detail };
    }

    const targetSec = Math.floor(barOpenMs / 1000);
    const closedTimes = klines1h.filter((bar) => bar.closed).map((bar) => bar.time);
    if (!closedTimes.includes(targetSec)) {
      return { symbol, outcome: 'SKIPPED_NO_TARGET_BAR', decisionId: null, gateStatus: null, detail: `目标 K 线 ${targetSec} 不在已收盘序列中` };
    }
    const latestClosedSec = closedTimes.at(-1) ?? null;
    if (latestClosedSec === null || isCatchUpBar(targetSec * 1000, latestClosedSec * 1000)) {
      insertEngineEvent(db, {
        atMs: Date.now(),
        traceId,
        kind: 'STALE_TARGET_SKIPPED',
        symbol,
        detail: { targetSec, latestClosedSec, barOpenMs },
      });
      return {
        symbol,
        outcome: 'SKIPPED_NOT_LATEST',
        decisionId: null,
        gateStatus: null,
        detail: `目标 K 线 ${targetSec} 不是最新已收盘 K 线（${latestClosedSec}），补跑不执行交易`,
      };
    }

    const [klines4h, book, premium, takerFlow] = await Promise.all([
      broker.getKlines(symbol, '4h', 200).catch(() => [] as Kline[]),
      broker.getBookTicker(symbol),
      broker.getPremiumIndex(symbol),
      fetchTakerFlow({ baseUrl: config.binance.baseUrl, symbol, endMs: barOpenMs + 3_600_000 }).catch(() => null),
    ]);
    const referencePrice = book.bidPrice > 0 && book.askPrice > 0 ? (book.bidPrice + book.askPrice) / 2 : premium.markPrice;

    const account = await equityForSizing();
    const todayRow = riskLedger.ensureDay(Date.now(), account.equityUsd);
    const recent = ledger.recentDecisions(db, 5).map((row) => ({
      symbol: row.symbol,
      action: row.ai_action,
      realizedOrCfPnlBps: row.net_pnl_bps,
      reasoningSummary: (row.ai_reasoning ?? row.reject_reason ?? '').slice(0, 80),
    }));

    let feature = buildAiFeatureSnapshot({
      symbol,
      closedBarTimeMs: barOpenMs,
      candles1h: klines1h,
      candles4h: klines4h,
      book: { bestBid: book.bidPrice, bestAsk: book.askPrice },
      fundingRate8h: premium.fundingRate8h,
      activeBuyRatio: takerFlow?.buyShare ?? null,
      account: {
        equityUsd: account.equityUsd,
        hasOpenPosition: ledger.countOpenPositions(db) > 0,
        dailyRealizedPnlUsd: todayRow.realized_pnl_usd,
        consecutiveLosses: todayRow.consecutive_losses,
        recentDecisions5: recent,
      },
      promptVersion: config.ai.promptVersion,
      analysisWindowBars: windowBars,
      referencePrice,
      allowUntriggered: config.live.planLifecycle,
    });

    log(
      `[scan] ${symbol} bars=${feature.diagnostics.barsUsed} plan=${feature.diagnostics.planSource ?? 'none'}/${feature.diagnostics.planStatus ?? '-'} higher=${feature.diagnostics.higherSource} analysisMs=${feature.diagnostics.analysisMs}`,
    );
    insertEngineEvent(db, {
      atMs: Date.now(),
      traceId,
      kind: 'FEATURE_READY',
      symbol,
      detail: feature.diagnostics,
    });
    let limitEntryPrice: number | null = null;
    if (config.live.planLifecycle && config.live.entryMode === 'limit') {
      const intervalMs = config.live.scheduler.barIntervalMs;
      const nowMs = Date.now();
      const targetBar = klines1h.find((bar) => bar.time * 1000 === barOpenMs) ?? null;

      // 1) 已挂限价单：TTL 到期或收盘越过失效价 → 撤单
      for (const plan of listRestingPlans(db, symbol)) {
        const expired = barOpenMs + intervalMs > plan.expires_bar_ms;
        const invalidated = Boolean(
          targetBar &&
            (plan.direction === 'long'
              ? targetBar.close <= plan.invalidation_price
              : targetBar.close >= plan.invalidation_price),
        );
        if (!expired && !invalidated) continue;
        if (plan.entry_intent_id && plan.entry_client_order_id) {
          await engine.cancelEntry(
            plan.entry_intent_id,
            plan.symbol,
            plan.entry_client_order_id,
            expired ? 'TTL' : 'INVALIDATED',
          );
        }
        updatePlan(db, plan.id, {
          state: expired ? 'EXPIRED' : 'INVALIDATED',
          reason: expired ? 'TTL' : 'INVALIDATED_BEFORE_FILL',
        }, nowMs);
        insertEngineEvent(db, {
          atMs: nowMs,
          traceId,
          kind: 'LIMIT_CANCELED',
          symbol,
          detail: { planId: plan.id, reason: expired ? 'TTL' : 'INVALIDATED' },
        });
      }
      const resting = listRestingPlans(db, symbol);
      if (resting.length > 0) {
        return {
          symbol,
          outcome: 'PLAN_PENDING_LIMIT',
          decisionId: null,
          gateStatus: null,
          detail: `限价单等待成交（计划 #${resting[0]!.id}）`,
        };
      }
      if (ledger.countOpenPositions(db) > 0) {
        return { symbol, outcome: 'SKIPPED_NO_PLAN', decisionId: null, gateStatus: null, detail: '已有持仓，暂不挂新限价单' };
      }

      // 2) 生成计划：只有回踩/反弹类适合在入场区挂限价
      expireStalePlans(db, barOpenMs, nowMs);
      const generated = generatePendingPlan({
        db,
        symbol,
        timeframe: '1h',
        intervalMs,
        barOpenMs,
        barClose: targetBar?.close ?? 0,
        selection: feature.generationPlan ?? null,
        ttlBars: config.live.planTtlBars,
        nowMs,
      });
      // 同一锚点已存在时复用旧计划（它尚未挂单），避免锚点去重把可执行计划挡掉
      const reusable = listOpenPlans(db, symbol, barOpenMs).filter((plan) => !plan.entry_client_order_id);
      const planRow = generated?.inserted ? getPlanById(db, generated.id) : reusable.at(-1);
      if (!planRow) {
        return { symbol, outcome: 'PLAN_GENERATED', decisionId: null, gateStatus: null, detail: '无新计划（等待确认或冷却）' };
      }
      if (planRow.kind !== 'pullback' && planRow.kind !== 'rebound') {
        updatePlan(db, planRow.id, { state: 'MISSED', reason: 'LIMIT_UNSUPPORTED_KIND' }, nowMs);
        return { symbol, outcome: 'PLAN_GENERATED', decisionId: null, gateStatus: null, detail: `跳过非回踩类计划 ${planRow.kind}` };
      }
      const snapshot = feature.snapshot;
      if (!snapshot) {
        updatePlan(db, planRow.id, { state: 'MISSED', reason: 'NO_SNAPSHOT' }, nowMs);
        return { symbol, outcome: 'ERROR', decisionId: null, gateStatus: null, detail: '缺少快照，无法挂限价单' };
      }
      activePlan = planRow;
      const frozen = planToSelection(planRow, barOpenMs, intervalMs);
      limitEntryPrice = frozen.plan.triggerPrice;
      feature = {
        ok: true as const,
        snapshot,
        plan: frozen,
        generationPlan: feature.generationPlan ?? null,
        plans: [frozen],
        diagnostics: feature.diagnostics,
      };
      snapshot.workbenchSignals.tradePlan = frozen.plan;
      snapshot.workbenchSignals.plans = [frozen.plan];
      snapshot.workbenchSignals.planContext = {
        planId: frozen.planId,
        anchorKey: planRow.anchor_key,
        generatedBarMs: planRow.generated_bar_ms,
        ageBars: frozen.ageBars,
      };
      log(
        `[plan] ${symbol} LIMIT 候选 #${planRow.id} ${frozen.plan.direction} trigger=${limitEntryPrice} zone=[${planRow.zone_low},${planRow.zone_high}]`,
      );
    } else if (config.live.planLifecycle) {
      const intervalMs = config.live.scheduler.barIntervalMs;
      const targetBarClose = klines1h.find((bar) => bar.time * 1000 === barOpenMs)?.close ?? 0;
      const lifecycle = evaluatePendingPlans({
        db,
        symbol,
        timeframe: '1h',
        intervalMs,
        barOpenMs,
        klines: klines1h,
        ttlBars: config.live.planTtlBars,
        nowMs: Date.now(),
      });
      const generated = generatePendingPlan({
        db,
        symbol,
        timeframe: '1h',
        intervalMs,
        barOpenMs,
        barClose: targetBarClose,
        selection: feature.generationPlan ?? null,
        ttlBars: config.live.planTtlBars,
        nowMs: Date.now(),
      });
      log(
        `[plan] ${symbol} evaluated=${lifecycle.evaluated} triggered=${lifecycle.triggered?.id ?? '-'} ` +
          `generated=${generated?.inserted ? generated.id : '-'}`,
      );
      if (!lifecycle.triggered) {
        return {
          symbol,
          outcome: feature.ok ? 'PLAN_GENERATED' : 'SKIPPED_NO_PLAN',
          decisionId: null,
          gateStatus: null,
          detail: feature.ok
            ? (generated?.inserted ? `生成冻结计划 #${generated.id}` : '无新计划（等待确认或冷却）')
            : `${feature.code}: ${feature.detail}`,
        };
      }
      if (!feature.snapshot) {
        finalizePlan(db, lifecycle.triggered.id, { outcome: 'NO_SNAPSHOT' }, Date.now());
        return { symbol, outcome: 'ERROR', decisionId: null, gateStatus: null, detail: '缺少快照，无法执行冻结计划' };
      }
      activePlan = lifecycle.triggered;
      const frozen = planToSelection(activePlan, barOpenMs, intervalMs);
      // 当前 forecast 可能没有可执行方向；冻结计划已确认，用现有快照继续走决策与执行。
      const executionFeature = {
        ok: true as const,
        snapshot: feature.snapshot,
        plan: frozen,
        generationPlan: feature.generationPlan ?? null,
        plans: [frozen],
        diagnostics: feature.diagnostics,
      };
      feature = executionFeature;
      executionFeature.snapshot.workbenchSignals.tradePlan = frozen.plan;
      executionFeature.snapshot.workbenchSignals.plans = [frozen.plan];
      executionFeature.snapshot.workbenchSignals.planContext = {
        planId: frozen.planId,
        anchorKey: activePlan.anchor_key,
        generatedBarMs: activePlan.generated_bar_ms,
        ageBars: frozen.ageBars,
      };
    }

    if (!feature.ok) {
      return { symbol, outcome: 'SKIPPED_NO_PLAN', decisionId: null, gateStatus: null, detail: `${feature.code}: ${feature.detail}` };
    }

    // 作者原则：不要与大趋势反着干。4h 反向时直接跳过，连 AI 都不调用。
    const higherDirection = feature.snapshot.workbenchSignals.higherDirection;
    const planDirection = feature.plan.plan.direction;
    if (config.live.counterTrendGuard && isCounterHigherTrend(planDirection, higherDirection)) {
      if (activePlan) finalizePlan(db, activePlan.id, { outcome: 'COUNTER_HIGHER_TREND' }, Date.now());
      insertEngineEvent(db, {
        atMs: Date.now(),
        traceId,
        kind: 'COUNTER_TREND_SKIPPED',
        symbol,
        detail: { plan: planDirection, higher: higherDirection },
      });
      log(`[scan] ${symbol} 计划 ${planDirection} 与 4h 趋势 ${higherDirection} 相反，跳过`);
      return {
        symbol,
        outcome: 'SKIPPED_NO_PLAN',
        decisionId: null,
        gateStatus: null,
        detail: `COUNTER_HIGHER_TREND: plan=${planDirection} higher=${higherDirection}`,
      };
    }

    // 契约 §3.2 前置预过滤已通过，才允许花 DeepSeek 的钱
    state.setPhase('DECIDING', symbol);
    const advisory = config.live.decisionPolicy === 'PLAN_FIRST';
    // AI_VETO：等待 AI 裁决；PLAN_FIRST：AI 是顾问，等 gate 放行后再调用，避免拒单也烧 token。
    let aiOutcome: Awaited<ReturnType<typeof deepseek.decide>> | null = null;
    if (!advisory) {
      insertEngineEvent(db, { atMs: Date.now(), traceId, kind: 'AI_CALL_STARTED', symbol });
      aiOutcome = await deepseek.decide(feature.snapshot);
    }
    if (aiOutcome) {
      insertEngineEvent(db, {
        atMs: Date.now(),
        traceId,
        kind: 'AI_CALL_FINISHED',
        symbol,
        detail: {
          ok: aiOutcome.ok,
          usedFallback: aiOutcome.usedFallback,
          failureCode: aiOutcome.failureCode,
          latencyMs: Math.round(aiOutcome.latencyMs),
        },
      });
    }
    // 工作台决定方向：执行计划固定为工具当前方向对应的计划；AI 只能在该计划上执行/缩放/否决。
    const selection = feature.plan;
    const plan = selection.plan;
    if (aiOutcome && aiOutcome.decision.action !== 'HOLD') {
      const aiDirection = aiOutcome.decision.action === 'LONG' ? 'LONG' : 'SHORT';
      if (aiDirection !== plan.direction) {
        log(`[scan] ${symbol} AI 方向 ${aiDirection} 与工作台计划 ${plan.direction} 冲突，按方向冲突拦截`);
      }
    }
    if (advisory) {
      log(`[scan] ${symbol} PLAN_FIRST 采用工作台计划 ${plan.direction}/${selection.planId}（status=${selection.status} age=${selection.ageBars}），AI 顾问在 gate 放行后调用`);
    }
    const entryMid = (plan.entryLow + plan.entryHigh) / 2;

    const health = ledger.getHealth(db);
    let openPositions = 0;
    try {
      const positions = await broker.getPositions();
      openPositions = positions.filter((position) => Math.abs(position.positionAmt) > 0).length;
    } catch {
      openPositions = ledger.countOpenPositions(db);
    }
    const risk = riskLedger.snapshot(
      { equityUsd: account.equityUsd, unrealizedPnlUsd: account.unrealizedPnlUsd, openPositions },
      Date.now(),
    );
    const symbolFilters = filters.get(symbol);
    if (!symbolFilters) {
      if (activePlan) finalizePlan(db, activePlan.id, { outcome: 'NO_FILTERS' }, Date.now());
      return { symbol, outcome: 'ERROR', decisionId: null, gateStatus: null, detail: '缺少交易所过滤器' };
    }
    // 市价模式才要求「当前价已在入场区内」；限价模式下订单会在触发价等待成交，
// 现价在区外是正常状态，应由限价单本身完成入场，不能提前作废计划。
    if (limitEntryPrice === null && activePlan && !isMarkInsideEntryZone({ zoneLow: plan.entryLow, zoneHigh: plan.entryHigh }, referencePrice, symbolFilters.tickSize)) {
      finalizePlan(db, activePlan.id, { outcome: 'ENTRY_OUTSIDE_ZONE' }, Date.now());
      return {
        symbol,
        outcome: 'GATE_REJECTED',
        decisionId: null,
        gateStatus: 'REJECTED_BY_RISK',
        detail: `ENTRY_OUTSIDE_ZONE: mark=${referencePrice} zone=[${plan.entryLow},${plan.entryHigh}]`,
      };
    }

    const verdict = evaluateGate({
      nowMs: Date.now(),
      planDirection: plan.direction,
      planEntryMid: entryMid,
      planEntryLow: plan.entryLow,
      planEntryHigh: plan.entryHigh,
      planStopLoss: plan.stopLoss,
      planTp1: plan.tp1,
      markPrice: limitEntryPrice ?? referencePrice,
      atr14: feature.snapshot.marketMicrostructure.atr14,
      ai: aiOutcome?.decision ?? ADVISORY_STUB,
      aiFallback: aiOutcome?.usedFallback ?? false,
      policy: config.live.decisionPolicy,
      manualPause: Number(health.manual_pause) === 1,
      health: { feedStatus: health.feedStatus, reconcileStatus: health.reconcileStatus },
      risk,
      limits: gateLimitsFrom(config.live),
      size: (stopPrice) =>
        sizePosition({
          equityUsd: account.equityUsd,
          riskPerTradePct: config.live.riskPerTradePct,
          maxNotionalPct: config.live.maxNotionalPct,
          roundTripCostPct: config.live.estimatedRoundTripCostPct,
          sizeMultiplier: advisory ? 1 : (aiOutcome?.decision.sizeMultiplier ?? 1),
          markPrice: limitEntryPrice ?? referencePrice,
          stopPrice,
          filters: symbolFilters,
        }),
    });

    const inserted = ledger.insertDecision(db, {
      traceId,
      symbol,
      timeframe: '1h',
      closedBarTimeMs: barOpenMs,
      modelId: aiOutcome?.modelId ?? deepseek.modelId,
      promptVersion: config.ai.promptVersion,
      latencyMs: aiOutcome ? Math.round(aiOutcome.latencyMs) : 0,
      promptTokens: aiOutcome?.promptTokens ?? null,
      completionTokens: aiOutcome?.completionTokens ?? null,
      planDirection: plan.direction,
      planEntryMid: entryMid,
      planStopLoss: plan.stopLoss,
      planTp1: plan.tp1,
      planTp2: plan.tp2,
      inputSnapshotJson: JSON.stringify(feature.snapshot),
      rawResponseText: aiOutcome?.rawText ?? null,
      aiAction: aiOutcome?.decision.action ?? 'HOLD',
      aiConfidence: aiOutcome?.decision.confidence ?? 0,
      aiSizeMultiplier: aiOutcome?.decision.sizeMultiplier ?? 1,
      aiTpMode: aiOutcome?.decision.tpMode ?? 'TP1_FULL',
      aiRiskFlagsJson: JSON.stringify(aiOutcome?.decision.riskFlags ?? []),
      aiReasoning: aiOutcome?.decision.reasoning ?? 'PLAN_FIRST：AI 顾问并行评估中',
      finalGateStatus: verdict.status,
      rejectReason: verdict.reason ? `${verdict.reason}: ${verdict.detail}` : null,
      createdAtMs: Date.now(),
    });
    if (activePlan && !inserted.duplicate) {
      db.run('UPDATE ai_decisions SET plan_id = ?, plan_anchor_key = ? WHERE id = ?', [
        activePlan.id,
        activePlan.anchor_key,
        inserted.id,
      ]);
    }

    if (aiOutcome) {
      log(
        `[scan] ${symbol} ai=${aiOutcome.decision.action}/${aiOutcome.decision.confidence} latencyMs=${Math.round(aiOutcome.latencyMs)} fallback=${aiOutcome.usedFallback} gate=${verdict.status}${verdict.reason ? `(${verdict.reason})` : ''} decisionId=${inserted.id}`,
      );
    } else {
      log(`[scan] ${symbol} plan-first gate=${verdict.status}${verdict.reason ? `(${verdict.reason})` : ''} decisionId=${inserted.id}`);
    }
    insertEngineEvent(db, {
      atMs: Date.now(),
      traceId,
      kind: 'GATE_VERDICT',
      symbol,
      decisionId: inserted.id,
      detail: {
        status: verdict.status,
        reason: verdict.reason,
        codes: verdict.codes,
        stopPrice: verdict.stopPrice,
      },
    });
    upsertDecisionAudit(
      db,
      {
        decisionId: inserted.id,
        traceId,
        sizingJson: verdict.sizing ? JSON.stringify(verdict.sizing) : null,
        gateJson: JSON.stringify({
          status: verdict.status,
          reason: verdict.reason,
          detail: verdict.detail,
          codes: verdict.codes,
          stopPrice: verdict.stopPrice,
        }),
        aiFailureCode: aiOutcome?.failureCode ?? null,
      },
      Date.now(),
    );
    if (inserted.duplicate) {
      if (activePlan) {
        finalizePlan(db, activePlan.id, { outcome: 'DUPLICATE_DECISION', decisionId: inserted.id }, Date.now());
      }
      return { symbol, outcome: 'SKIPPED_DUPLICATE', decisionId: inserted.id, gateStatus: verdict.status, detail: '同一根 K 线的决策已存在（幂等）' };
    }

    if (verdict.status !== 'EXECUTED') {
      if (activePlan) {
        finalizePlan(db, activePlan.id, { outcome: verdict.reason ?? verdict.status, decisionId: inserted.id }, Date.now());
      }
      await alert(
        verdict.status === 'VETOED_BY_AI' ? 'INFO' : 'WARN',
        `${symbol} ${verdict.status}`,
        `${verdict.reason ?? ''} ${verdict.detail} | AI: ${aiOutcome?.decision.reasoning.slice(0, 160) ?? 'PLAN_FIRST（AI 顾问并行）'}`,
      );
      return {
        symbol,
        outcome: verdict.reason === 'AI_VETO_HOLD' || verdict.status === 'VETOED_BY_AI' ? 'GATE_HOLD' : 'GATE_REJECTED',
        decisionId: inserted.id,
        gateStatus: verdict.status,
        detail: `${verdict.reason}: ${verdict.detail}`,
      };
    }

    const sizing = verdict.sizing;
    if (!sizing || !sizing.ok) {
      if (activePlan) {
        finalizePlan(db, activePlan.id, { outcome: 'NO_SIZING', decisionId: inserted.id }, Date.now());
      }
      return { symbol, outcome: 'ERROR', decisionId: inserted.id, gateStatus: verdict.status, detail: 'EXECUTED 但缺少算仓结果' };
    }

    if (advisory) {
      const decisionId = inserted.id;
      insertEngineEvent(db, { atMs: Date.now(), traceId, kind: 'AI_CALL_STARTED', symbol, decisionId });
      // gate 已放行才调用 AI 顾问；结果异步回填，不阻塞下单。
      void deepseek
        .decide(feature.snapshot)
        .then((out) => {
          ledger.updateDecisionAi(db, decisionId, {
            modelId: out.modelId,
            latencyMs: Math.round(out.latencyMs),
            promptTokens: out.promptTokens,
            completionTokens: out.completionTokens,
            rawResponseText: out.rawText,
            aiAction: out.decision.action,
            aiConfidence: out.decision.confidence,
            aiSizeMultiplier: out.decision.sizeMultiplier,
            aiTpMode: out.decision.tpMode,
            aiRiskFlagsJson: JSON.stringify(out.decision.riskFlags),
            aiReasoning: out.decision.reasoning,
          });
          upsertDecisionAudit(db, { decisionId, traceId, aiFailureCode: out.failureCode }, Date.now());
          insertEngineEvent(db, {
            atMs: Date.now(),
            traceId,
            kind: 'AI_CALL_FINISHED',
            symbol,
            decisionId,
            detail: {
              ok: out.ok,
              usedFallback: out.usedFallback,
              failureCode: out.failureCode,
              latencyMs: Math.round(out.latencyMs),
              advisory: true,
            },
          });
          log(`[scan] ${symbol} AI 顾问 ${out.decision.action}/${out.decision.confidence} fallback=${out.usedFallback} latencyMs=${Math.round(out.latencyMs)}`);
        })
        .catch((error) => log(`[scan] ${symbol} AI 顾问回填失败: ${(error as Error).message}`));
    }

    state.setPhase('EXECUTING', symbol);
    if (limitEntryPrice !== null) {
      const limit = await engine.submitLimitEntry(
        {
          decisionId: inserted.id,
          symbol,
          direction: plan.direction,
          markPrice: limitEntryPrice,
          qty: sizing.qty,
          stopPrice: verdict.stopPrice ?? plan.stopLoss,
          tp1: plan.tp1,
          tp2: plan.tp2,
          tpMode: aiOutcome?.decision.tpMode ?? 'TP1_FULL',
          filters: symbolFilters,
          riskUsd: sizing.riskUsd,
          barSec: Math.floor(barOpenMs / 1000),
        },
        limitEntryPrice,
      );
      if (activePlan) {
        if (limit.intentId) {
          db.run('UPDATE trade_intents SET plan_id = ? WHERE id = ?', [activePlan.id, limit.intentId]);
          markPlanEntryPlaced(db, activePlan.id, limit.clientOrderId, limit.intentId, Date.now());
        }
        if (limit.status !== 'ENTRY_PENDING' && limit.status !== 'ENTRY_FILLED_PROTECTED') {
          finalizePlan(db, activePlan.id, { outcome: limit.status, decisionId: inserted.id, intentId: limit.intentId }, Date.now());
        }
      }
      upsertDecisionAudit(
        db,
        {
          decisionId: inserted.id,
          traceId,
          executionJson: JSON.stringify({
            status: limit.status,
            intentId: limit.intentId,
            clientOrderId: limit.clientOrderId,
            exchangeOrderId: limit.exchangeOrderId,
            detail: limit.detail,
            errors: limit.errors,
          }),
        },
        Date.now(),
      );
      insertEngineEvent(db, {
        atMs: Date.now(),
        traceId,
        kind: limit.status === 'ENTRY_PENDING' ? 'LIMIT_PLACED' : 'EXECUTION_FINISHED',
        symbol,
        decisionId: inserted.id,
        intentId: limit.intentId,
        detail: {
          status: limit.status,
          price: limitEntryPrice,
          clientOrderId: limit.clientOrderId,
          errors: limit.errors,
        },
      });
      if (limit.status === 'ENTRY_FILLED_PROTECTED') {
        // 限价立即成交：补一条 ORDER_SUBMITTED，让看板弹下单通知
        insertEngineEvent(db, {
          atMs: Date.now(),
          traceId,
          kind: 'ORDER_SUBMITTED',
          symbol,
          decisionId: inserted.id,
          intentId: limit.intentId,
          detail: {
            status: 'FILLED',
            filledQty: sizing.qty,
            avgEntryPrice: limitEntryPrice,
            stopLossOrderId: null,
            tpOrders: [],
            detail: '限价立即成交',
          },
        });
        await alert('INFO', `实盘下单 ${symbol} ${plan.direction}`, `限价立即成交 ${sizing.qty}@${limitEntryPrice}`);
      } else if (limit.status !== 'ENTRY_PENDING') {
        await alert('WARN', `${symbol} 限价单未挂出`, `${limit.status}: ${limit.detail}`);
      }
      await state.refreshExchange(broker);
      return {
        symbol,
        outcome: limit.status === 'ENTRY_PENDING' ? 'ENTRY_PENDING' : limit.status === 'ENTRY_FILLED_PROTECTED' ? 'EXECUTED' : 'EXEC_FAILED',
        decisionId: inserted.id,
        gateStatus: verdict.status,
        detail: limit.detail,
      };
    }
    const outcome = await engine.execute({
      decisionId: inserted.id,
      symbol,
      direction: plan.direction,
      markPrice: referencePrice,
      qty: sizing.qty,
      stopPrice: verdict.stopPrice ?? plan.stopLoss,
      tp1: plan.tp1,
      tp2: plan.tp2,
      tpMode: aiOutcome?.decision.tpMode ?? 'TP1_FULL',
      filters: symbolFilters,
      riskUsd: sizing.riskUsd,
      barSec: Math.floor(barOpenMs / 1000),
    });
    if (activePlan) {
      if (outcome.intentId) {
        db.run('UPDATE trade_intents SET plan_id = ? WHERE id = ?', [activePlan.id, outcome.intentId]);
      }
      const intentState = outcome.intentId
        ? db.get<{ state: string }>('SELECT state FROM trade_intents WHERE id = ?', [outcome.intentId])?.state ?? null
        : null;
      const consumedIntentId = intentState && intentState !== 'CANCELED' ? outcome.intentId : null;
      finalizePlan(
        db,
        activePlan.id,
        { outcome: outcome.status, decisionId: inserted.id, intentId: consumedIntentId },
        Date.now(),
      );
    }

    log(`[scan] ${symbol} execute=${outcome.status} ${outcome.detail}`);
    insertEngineEvent(db, {
      atMs: Date.now(),
      traceId,
      kind: outcome.status === 'PROTECTED' ? 'ORDER_SUBMITTED' : 'EXECUTION_FINISHED',
      symbol,
      decisionId: inserted.id,
      intentId: outcome.intentId,
      detail: {
        status: outcome.status,
        filledQty: outcome.filledQty,
        avgEntryPrice: outcome.avgEntryPrice,
        stopLossOrderId: outcome.stopLossOrderId,
        tpOrders: outcome.tpOrders,
        nakedMs: outcome.nakedMs,
        errors: outcome.errors,
      },
    });
    upsertDecisionAudit(
      db,
      {
        decisionId: inserted.id,
        traceId,
        executionJson: JSON.stringify({
          status: outcome.status,
          intentId: outcome.intentId,
          clientOrderId: outcome.clientOrderId,
          filledQty: outcome.filledQty,
          avgEntryPrice: outcome.avgEntryPrice,
          stopLossOrderId: outcome.stopLossOrderId,
          tpOrders: outcome.tpOrders,
          nakedMs: outcome.nakedMs,
          errors: outcome.errors,
          detail: outcome.detail,
        }),
      },
      Date.now(),
    );
    await state.refreshExchange(broker);
    await alert(
      outcome.status === 'PROTECTED' ? 'INFO' : 'CRITICAL',
      `实盘下单 ${symbol} ${plan.direction}`,
      `${outcome.status} | qty=${outcome.filledQty} 入场=${outcome.avgEntryPrice} 止损=${plan.stopLoss} ` +
        `TP1=${plan.tp1} TP2=${plan.tp2 ?? '—'} SL单=${outcome.stopLossOrderId ?? '—'} ` +
        `TP单=${outcome.tpOrders.join('/') || '—'} nakedMs=${outcome.nakedMs}${outcome.errors.length ? ` errors=${outcome.errors.join('; ')}` : ''}`,
    );
    return {
      symbol,
      outcome: outcome.status === 'PROTECTED' ? 'EXECUTED' : 'EXEC_FAILED',
      decisionId: inserted.id,
      gateStatus: verdict.status,
      detail: `${outcome.status}: ${outcome.detail}`,
    };
  }

  // ── 调度 ────────────────────────────────────────────────────────────
  const scheduler = new BarScheduler({
    barIntervalMs: config.live.scheduler.barIntervalMs,
    entryOffsetMs: config.live.scheduler.entryOffsetMs,
    catchUpMaxBars: config.live.scheduler.catchUpMaxBars,
    onTick: async (tick) => {
      const latest = expectedLatestClosedBarOpenMs(Date.now(), config.live.scheduler.barIntervalMs);
      if (isCatchUpBar(tick.barOpenMs, latest)) {
        log(
          `[scheduler] 跳过补跑 bar=${new Date(tick.barOpenMs).toISOString()}（最新已收盘=${new Date(latest).toISOString()}），不执行交易`,
        );
        return;
      }
      log(`[scheduler] 收线扫描 bar=${new Date(tick.barOpenMs).toISOString()} catchUp=${tick.catchUpBars}`);
      await scanOnce(tick.barOpenMs);
    },
    logger: log,
  });

  const counterfactual = new CounterfactualSettler({
    db,
    broker,
    logger: log,
    settleAfterHours: config.live.counterfactual.settleAfterHours,
    roundTripCostBps: config.live.counterfactual.roundTripCostBps,
  });

  const reconcileTimer = setInterval(() => {
    void operationLock.run(async () => {
      state.setPhase('RECONCILING');
      try {
        const feedState = feed.status();
        // 判据是「最近真的收到过帧」，而不是「socket 连上了」：
        // 断流后 feed 会重连，open 事件会把 stalled 复位，但如果没有帧进来，
        // 仍必须继续 HALT——否则会在「重连成功但依然静默」的空隙里误判健康并下单。
        const frameWindowMs = config.wsStallMs ?? 60_000;
        const framesFresh = feedState.lastFrameAtMs !== null && Date.now() - feedState.lastFrameAtMs <= frameWindowMs;
        if (feedState.stalled || !framesFresh) {
          guard.recordWsStall(
            `WS 静默 ${Number.isFinite(feedState.silentMs) ? Math.round(feedState.silentMs / 1000) : '∞'}s`,
          );
        } else {
          try {
            await broker.ping();
            const probe = await broker.getKlines(symbols[0]!.symbol, '1h', 3);
            guard.recordSuccess(latestClosedBarMs(probe), Date.now());
            state.touchMarket();
          } catch (error) {
            guard.recordError(`周期探针失败: ${(error as Error).message}`);
          }
        }
        ledger.updateHealth(db, { feedStatus: guard.state().status }, Date.now());
        const report = await reconciler.runCycle('periodic');
        state.recordReconcile(report, 'periodic');
        await state.refreshExchange(broker);
        log(`[reconcile] periodic clean=${report.clean} blocking=${report.blocking}`);
      } catch (error) {
        log(`[reconcile] periodic 异常: ${(error as Error).message}`);
      } finally {
        state.markIdle();
        state.touchLoop();
      }
    });
  }, config.live.reconcileIntervalMs);

  const counterfactualTimer = setInterval(() => {
    void counterfactual.runOnce().catch((error) => log(`[counterfactual] 异常: ${(error as Error).message}`));
  }, config.live.counterfactual.intervalMs);

  // 长期运行会累积时钟漂移，签名时间戳每 6 小时重新校准一次
  const clockSyncTimer = setInterval(() => {
    void broker.syncTime().catch((error) => log(`[clock] 同步失败: ${(error as Error).message}`));
  }, 6 * 3_600_000);

  const auditPruneTimer = setInterval(() => {
    try {
      pruneAuditRows(db, Date.now());
      prunePlans(db, Date.now() - 90 * 86_400_000);
    } catch (error) {
      log(`[audit] 保留清理失败: ${(error as Error).message}`);
    }
  }, 24 * 3_600_000);
  auditPruneTimer.unref?.();

  const shutdown = async (reason: string): Promise<void> => {
    log(`[shutdown] 收到 ${reason}，开始优雅退出`);
    scheduler.stop();
    feed.stop();
    clearInterval(reconcileTimer);
    clearInterval(counterfactualTimer);
    clearInterval(clockSyncTimer);
    clearInterval(auditPruneTimer);
    try {
      await api?.close();
    } catch (error) {
      log(`[shutdown] 关闭控制面失败: ${(error as Error).message}`);
    }
    state.stop();
    try {
      await operationLock.run(() => reconciler.runCycle('periodic'));
    } catch (error) {
      log(`[shutdown] 末次对账失败: ${(error as Error).message}`);
    }
    insertEngineEvent(db, {
      atMs: Date.now(),
      traceId: systemTraceId('SHUTDOWN', Date.now()),
      kind: 'SHUTDOWN',
      detail: { reason },
    });
    db.close();
    log('[shutdown] 已关闭数据库，进程退出');
    log.close?.();
  };

  const controlDeps: ControlDeps = {
    db,
    config,
    state,
    engine,
    reconciler,
    broker,
    riskLedger,
    lock: operationLock,
    logger: log,
  };
  let api: ControlApiHandle | null = null;
  try {
    api = await startControlApi({ db, config, state, control: controlDeps, logger: log });
  } catch (error) {
    // 控制面失败不阻止交易主进程；UI 会显示离线。
    log(`[api] 控制面启动失败: ${(error as Error).message}`);
  }

  scheduler.start();

  // 运维/混沌测试用：启动后 N 毫秒立刻对最新已收盘 K 线跑一次扫描（0 = 关闭）。
  // 生产环境不设置该变量，扫描完全由「收线 + 5s」调度驱动。
  const scanOnStartMs = Number(process.env.TRADE_ENGINE_SCAN_ON_START_MS ?? '0');
  if (scanOnStartMs > 0) {
    const targetBar = expectedLatestClosedBarOpenMs(Date.now(), config.live.scheduler.barIntervalMs);
    setTimeout(() => {
      log(`[scan] 启动扫描触发 TRADE_ENGINE_SCAN_ON_START_MS=${scanOnStartMs} bar=${new Date(targetBar).toISOString()}`);
      void scanOnce(targetBar);
    }, scanOnStartMs);
  }

  return {
    config,
    db,
    broker,
    engine,
    reconciler,
    guard,
    feed,
    scheduler,
    deepseek,
    filters,
    log,
    shutdown,
    scanOnce,
    riskLedger,
    notifier,
    state,
    operationLock,
    api,
  };
}

async function main(): Promise<void> {
  const handle = await startEngine();
  let closing = false;
  const onSignal = (signal: string) => {
    if (closing) return;
    closing = true;
    void handle.shutdown(signal).then(() => process.exit(0));
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    handle.log(`[fatal] unhandledRejection: ${String(reason)}`);
  });
  process.on('uncaughtException', (error) => {
    handle.log(`[fatal] uncaughtException: ${error.stack ?? error.message}`);
  });
}

const isDirectRun = process.argv[1] !== undefined && /index\.ts$/.test(process.argv[1]);
if (isDirectRun) {
  await main();
}

