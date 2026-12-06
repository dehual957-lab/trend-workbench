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

import {
  loadConfig,
  enabledSymbols,
  assertAiCredentials,
  assertBinanceCredentials,
  computeDegradeConfigHash,
  type RuntimeConfig,
  type SymbolConfig,
} from './config.ts';
import { MtmRiskStore } from './risk/degrade-guard.ts';
import { openDatabase, type Db } from './db/client.ts';
import { migrate } from './db/migrations.ts';
import * as ledger from './db/ledger.ts';
import { BinanceFuturesBroker } from './brokers/binance-futures.ts';
import type { BrokerAdapter, ExchangeSymbolFilters, Kline } from './brokers/types.ts';
import { DeepSeekClient } from './ai/deepseek-client.ts';
import {
  detectGrayZone,
  evaluateGrayZoneWithAi,
  type GrayZoneEvaluation,
  type GrayZoneInput,
} from './ai/gray-zone.ts';
import type { AiDecision } from './ai/schema.ts';
import { buildAiFeatureSnapshot, type AiFeatureSnapshot } from './scanner/feature-builder.ts';
import { finalizePlan, resolvePlanLifecycleForEntry } from './scanner/plan-lifecycle.ts';
import { isMarkInsideEntryZone } from './scanner/plan-confirmation.ts';
import {
  isCoolingDown,
  markPlanEntryPlaced,
  prunePlans,
  recoverTriggeredPlans,
  setCooldown,
  type PendingPlanRow,
} from './scanner/plan-store.ts';
import { StaleGuard, expectedLatestClosedBarOpenMs } from './scanner/stale-guard.ts';
import { fetchTakerFlow } from './scanner/taker-flow.ts';
import { isCounterHigherTrend } from './scanner/counter-trend.ts';
import { BarScheduler, isCatchUpBar } from './scanner/scheduler.ts';
import { KlineFeed } from './scanner/market-feed.ts';
import {
  RiskLedger,
  computeManagedUnrealizedPnl,
  evaluateGate,
  gateLimitsFrom,
  netRiskReward,
} from './risk/guard.ts';
import { resolveBootStartEquity } from './risk/boot-equity.ts';
import { sizePosition } from './risk/position-sizer.ts';
import { ExecutionEngine, type ClosedEvent, type ExecutionTpMode } from './execution/engine.ts';
import { Reconciler, assertWideCutoverClean } from './execution/reconciler.ts';
import { recoverPendingWideOrders } from './execution/wide-recovery.ts';
import { NetRebalancer } from './execution/net-rebalancer.ts';
import { WideEmergencyFlattener } from './execution/wide-emergency.ts';
import { WidePortfolioRunner } from './execution/wide-runner.ts';
import { PeriodicGuard } from './execution/periodic-guard.ts';
import { WidePortfolioLedger } from './db/wide-ledger.ts';
import { WideUniverseScanner } from './scanner/wide-universe.ts';
import { applyProtectiveStopUpdate, ratchetTrailingStop } from './execution/trailing-stop.ts';
import { evaluateDonchianTrendSignal, type DonchianSignalMatch } from './strategy/donchian-trend.ts';
import {
  evaluateChanTrendC1Position,
  evaluateChanTrendC1Signal,
  type ChanTrendC1SignalMatch,
} from './strategy/chan-trend-c1.ts';
import {
  scanMultiStrategyBar,
  seedArchetypeRegistry,
  warmupArchetypeRegistry,
  type LiveSymbolStrategyState,
} from './strategy/multi-strategy-runner.ts';
import {
  getDailyArchetypeReview,
  runDailyArchetypeReview,
} from './strategy/daily-review.ts';
import { CounterfactualSettler } from './training/counterfactual.ts';
import { createNotifierFromConfig, type Notifier } from './notify/webhook.ts';
import { LiveState } from './api/state.ts';
import { AsyncMutex, type ControlDeps } from './api/control.ts';
import { startControlApi, type ControlApiHandle } from './api/server.ts';
import {
  insertEngineEvent,
  insertScanCompletedEvent,
  pruneAuditRows,
  systemTraceId,
  traceIdFor,
  upsertDecisionAudit,
} from './db/audit.ts';
import {
  buildScanCompletedPayload,
  formatScanLogLine,
  type ScanSymbolAudit,
} from './scanner/scan-audit.ts';
import {
  buildTriggerBarSnapshot,
  computeSignedSlippageBps,
  detectOrderAnomalies,
} from './logging/diagnostics.ts';
import { captureRuntimeEnv, resolveBuildVersion } from './logging/runtime-env.ts';
import {
  appendOrderAuditJsonl,
  insertOrderLog,
  saveOrderReplaySnapshot,
  updateOrderLogClosedByIntent,
} from './logging/order-log-store.ts';
import { strategyCodeOf, type ExecutionSummarySnapshot, type OrderLogStage } from './logging/order-log-types.ts';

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
  scanOnce: (barOpenMs: number, trigger?: string) => Promise<ScanResult[]>;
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

/** 计算目标已收盘 K 线相对计划方向的不利影线占比（多看上影，空看下影）。 */
export function adverseWickRatioForBar(bar: Kline | undefined, direction: 'LONG' | 'SHORT'): number | null {
  if (!bar) return null;
  const range = bar.high - bar.low;
  if (!(range > 0)) return 0;
  const adverseWick =
    direction === 'LONG'
      ? bar.high - Math.max(bar.open, bar.close)
      : Math.min(bar.open, bar.close) - bar.low;
  return Math.max(0, Math.min(1, adverseWick / range));
}

export interface GrayZoneGateMapping {
  decision: AiDecision;
  gatePolicy: 'AI_VETO' | 'PLAN_FIRST';
  aiFallback: boolean;
  failureCode: string | null;
}

/** 将灰区离散裁决映射为 evaluateGate 与 ai_decisions 所需的统一结构。 */
export function mapGrayZoneEvaluationToGate(
  direction: 'LONG' | 'SHORT',
  evaluation: GrayZoneEvaluation,
): GrayZoneGateMapping {
  const { verdict, fallback } = evaluation;
  const failureCode = fallback ? 'GRAY_ZONE_FALLBACK' : null;
  if (verdict.decision === 'VETO') {
    return {
      decision: {
        action: 'HOLD',
        confidence: 0,
        sizeMultiplier: 1,
        tpMode: 'TP1_FULL',
        riskFlags: verdict.riskFlags,
        reasoning: verdict.reasoning,
      },
      gatePolicy: 'AI_VETO',
      aiFallback: fallback,
      failureCode,
    };
  }
  return {
    decision: {
      action: direction,
      confidence: 1,
      sizeMultiplier: verdict.decision === 'HALF_SIZE' ? 0.5 : 1,
      tpMode: 'TP1_FULL',
      riskFlags: verdict.riskFlags,
      reasoning: verdict.reasoning,
    },
    gatePolicy: 'PLAN_FIRST',
    aiFallback: false,
    failureCode,
  };
}

function buildDonchianSnapshot(input: {
  symbolConfig: SymbolConfig;
  closedBarTimeMs: number;
  candles: Kline[];
  signal: DonchianSignalMatch;
  bestBid: number;
  bestAsk: number;
  fundingRate8h: number;
  promptVersion: string;
  equityUsd: number;
  hasOpenPosition: boolean;
  dailyRealizedPnlUsd: number;
  consecutiveLosses: number;
  recentDecisions5: AiFeatureSnapshot['accountContext']['recentDecisions5'];
}): AiFeatureSnapshot & { donchianTrend: Record<string, unknown> } {
  const { symbolConfig, closedBarTimeMs, signal, bestBid, bestAsk, fundingRate8h } = input;
  const closed = input.candles.filter((bar) => bar.closed && bar.time * 1000 <= closedBarTimeMs);
  const tail20 = closed.slice(-20);
  const avgVol =
    tail20.length > 0 ? tail20.reduce((sum, bar) => sum + bar.volume, 0) / tail20.length : 0;
  const recentBars20 = tail20.map((bar, idx) => {
    const prevClose = idx > 0 ? tail20[idx - 1]!.close : bar.open;
    const range = Math.max(bar.high - bar.low, 1e-12);
    const body = Math.abs(bar.close - bar.open);
    const upperWick = bar.high - Math.max(bar.open, bar.close);
    const lowerWick = Math.min(bar.open, bar.close) - bar.low;
    return {
      t: bar.time,
      retPct: prevClose > 0 ? Number((((bar.close - prevClose) / prevClose) * 100).toFixed(4)) : 0,
      bodyRatio: Number((body / range).toFixed(4)),
      upperWickRatio: Number((upperWick / range).toFixed(4)),
      lowerWickRatio: Number((lowerWick / range).toFixed(4)),
      volRatioToMa20: avgVol > 0 ? Number((bar.volume / avgVol).toFixed(4)) : 1,
    };
  });
  const spreadBps =
    bestBid > 0 && bestAsk > 0 ? Number((((bestAsk - bestBid) / ((bestAsk + bestBid) / 2)) * 10_000).toFixed(4)) : 0;
  const rrTp1 =
    Math.abs(signal.entryMid - signal.stopLoss) > 0
      ? Number((Math.abs(signal.tp1 - signal.entryMid) / Math.abs(signal.entryMid - signal.stopLoss)).toFixed(4))
      : 0;

  return {
    schemaVersion: 'v1',
    promptVersion: input.promptVersion,
    symbol: symbolConfig.symbol,
    timeframe: symbolConfig.timeframe as '1h',
    higherTimeframe: symbolConfig.higherTimeframe as '4h',
    closedBarTimeMs,
    marketMicrostructure: {
      bestBid,
      bestAsk,
      spreadBps,
      fundingRate8h,
      atr14: Number(signal.atr14.toFixed(8)),
      atrPct: signal.entryMid > 0 ? Number(((signal.atr14 / signal.entryMid) * 100).toFixed(4)) : 0,
      entryDeviationPct: 0,
    },
    workbenchSignals: {
      regime: 'TREND_BREAKOUT',
      higherDirection: signal.htfDirection,
      primaryDirection: signal.direction.toLowerCase(),
      structureBiasLongPct: signal.direction === 'LONG' ? 100 : 0,
      structureBiasShortPct: signal.direction === 'SHORT' ? 100 : 0,
      toolDecision: {
        direction: signal.direction.toLowerCase(),
        state: 'TRIGGERED',
        biasLabel: `donchian_trend_4h:${signal.direction}`,
      },
      marketState: {
        adx: null,
        volatilityPercentile: null,
        direction: signal.htfDirection,
      },
      higherContext: null,
      macd: { dif: 0, dea: 0, hist: 0, hist3: [0, 0, 0] },
      confluence: null,
      signals: [
        {
          side: signal.direction.toLowerCase(),
          type: 'DONCHIAN_BREAKOUT',
          price: signal.entryMid,
          confirmed: true,
        },
      ],
      chanContext: {
        latestStrokeDirection: 'neutral',
        strokeConfirmLagBars: 0,
        activeCenterHigh: signal.upper,
        activeCenterLow: signal.lower,
        priceVsCenter: signal.direction === 'LONG' ? 'ABOVE' : 'BELOW',
      },
      tradePlan: {
        direction: signal.direction,
        entryLow: signal.entryMid,
        entryHigh: signal.entryMid,
        triggerPrice: signal.entryMid,
        triggerRule: 'DONCHIAN_CLOSE_BREAKOUT',
        stopLoss: signal.stopLoss,
        tp1: signal.tp1,
        tp2: null,
        rrTp1,
        setupType: 'DONCHIAN_TREND_4H',
        status: 'TRIGGERED',
        priority: 'PRIMARY',
        ageBars: 0,
      },
      plans: [],
      breakoutFlow: { activeBuyRatio: null, vwapAligned: null },
    },
    recentBars20,
    accountContext: {
      equityUsd: input.equityUsd,
      hasOpenPosition: input.hasOpenPosition,
      dailyRealizedPnlUsd: input.dailyRealizedPnlUsd,
      consecutiveLosses: input.consecutiveLosses,
      recentDecisions5: input.recentDecisions5,
    },
    donchianTrend: {
      strategy: 'donchian_trend_4h',
      timeframe: symbolConfig.timeframe,
      higherTimeframe: symbolConfig.higherTimeframe,
      upper: signal.upper,
      lower: signal.lower,
      htfDirection: signal.htfDirection,
      atr14: signal.atr14,
      barsUsed: signal.barsUsed,
    },
  };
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
  if (config.live.aiPolicy !== 'OFF') {
    assertAiCredentials(config);
  }

  const broker: BrokerAdapter = new BinanceFuturesBroker({
    apiKey: config.binance.apiKey,
    apiSecret: config.binance.apiSecret,
    baseUrl: config.binance.baseUrl,
    mode: config.mode,
    timeoutMs: config.binance.timeoutMs,
    // 测试网的 X-MBX-USED-WEIGHT-1M 常返回异常高值（实测 3411），会误触本地硬限流；
    // 仅对测试网放宽本地预算，生产仍沿用配置/默认 2100。
    rateLimitSoftWeightPerMin: config.binance.baseUrl.includes('testnet.binancefuture.com')
      ? 5000
      : config.live.executionGuard?.rateLimitSoftWeightPerMin,
    rateLimitHardWeightPerMin: config.binance.baseUrl.includes('testnet.binancefuture.com')
      ? 6000
      : config.live.executionGuard?.rateLimitHardWeightPerMin,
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
    equityCapUsd: config.live.equityCapUsd,
    maxDailyLossPct: config.live.maxDailyLossPct,
    maxTotalDrawdownPct: config.live.maxTotalDrawdownPct,
    maxConsecutiveLosses: config.live.maxConsecutiveLosses,
    cooldownHours: config.live.cooldownHours,
  });
  // 平仓结算拿不到交易所权益时的兜底；绝不再回落到静态 accountEquityUsd。
  let lastKnownEquityUsd = config.live.accountEquityUsd;

  const mtmStore = new MtmRiskStore(db, config.live.degradeGuard, config.live.accountEquityUsd);
  mtmStore.hydrate(Date.now(), computeDegradeConfigHash(config.live));
  const state = new LiveState({
    db,
    config,
    logger: log,
    mtmStore,
    rateLimitProvider: () => broker.getRateLimitState?.() ?? { usedWeight1m: 0, state: 'OK' },
  });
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
        if (config.live.equitySource === 'EXCHANGE') {
          const acc = await broker.getAccount();
          // 绩效回撤轨：平仓结算以 strategyNavUsd 记账，彻底避免外部出金时因正常盈利平仓误触发 global_killed=1
          const nav = riskLedger.strategyNavUsd(acc.totalEquityUsd, 0, config.live.equityCapUsd, event.pnlUsd);
          if (Number.isFinite(nav) && nav > 0) {
            settledEquityUsd = nav;
            lastKnownEquityUsd = nav;
          }
        } else {
          const sizing = await equityForSizing();
          if (Number.isFinite(sizing.navEquityUsd) && sizing.navEquityUsd > 0) {
            settledEquityUsd = sizing.navEquityUsd;
            lastKnownEquityUsd = sizing.navEquityUsd;
          }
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
        await alert('CRITICAL', '平仓风控记账失败，需核查账本一致性', `${event.symbol} pnl=${event.pnlUsd.toFixed(4)} err=${(error as Error).message}`);
      }
      if (event.reason === 'STOP_LOSS') {
        try {
          const intervalMs = config.live.scheduler.barIntervalMs;
          const nextBarMs = Math.floor(event.nowMs / intervalMs) * intervalMs + intervalMs;
          const cooldownBars =
            config.live.strategy === 'chan_trend_c1_4h'
              ? config.live.chanTrendC1.cooldownBars
              : config.live.strategy === 'donchian_trend_4h'
                ? config.live.donchianTrend.cooldownBars
                : config.live.stopCooldownBars;
          if (config.live.strategy === 'multi_strategy') {
            const intentRow = ledger.getIntent(db, event.intentId);
            const stratId = intentRow?.strategy_id ?? 'chan_trend_c1_4h';
            const stratBarMs = stratId === 'chan_trend_c1_4h' || stratId === 'chan_pullback_p1_4h' ? 14_400_000 : 3_600_000;
            const stratCooldown =
              stratId === 'chan_mtf_c4_1h'
                ? config.live.multiStrategy.c4.cooldownBars
                : stratId === 'impulse_f1_1h'
                  ? config.live.multiStrategy.f1.cooldownBars
                  : stratId === 'chan_pullback_p1_4h'
                    ? config.live.multiStrategy.p1.cooldownBars
                    : config.live.chanTrendC1.cooldownBars;
            const currentStratBar = Math.floor(event.nowMs / stratBarMs) * stratBarMs;
            setCooldown(db, `${event.symbol}:${stratId}`, currentStratBar + stratCooldown * stratBarMs, 'STOP_LOSS', event.nowMs);
          } else {
            setCooldown(
              db,
              `${event.symbol}:${event.direction.toLowerCase()}`,
              nextBarMs + cooldownBars * intervalMs,
              'STOP_LOSS',
              event.nowMs,
            );
          }
        } catch (error) {
          log(`[plan] 写入止损冷却失败: ${(error as Error).message}`);
        }
      }
      try {
        const closedOrderLogId = updateOrderLogClosedByIntent(db, event.intentId, {
          exitReason: event.reason,
          exitPrice: event.exitPrice,
          grossPnlUsd: event.grossPnlUsd,
          realizedPnlUsd: event.pnlUsd,
          realizedFeeUsd: event.feeUsd,
          realizedFundingUsd: event.fundingUsd,
          netPnlBps: event.netPnlBps,
          feeSource: event.feeSource,
          fundingSource: event.fundingSource,
          closedAtMs: event.nowMs,
        });
        appendOrderAuditJsonl(
          config.logDir,
          {
            event: 'ORDER_LOG_CLOSED',
            orderLogId: closedOrderLogId,
            intentId: event.intentId,
            decisionId: event.decisionId,
            symbol: event.symbol,
            direction: event.direction,
            exitPrice: event.exitPrice,
            exitReason: event.reason,
            pnlUsd: event.pnlUsd,
            feeUsd: event.feeUsd,
            fundingUsd: event.fundingUsd,
            netPnlBps: event.netPnlBps,
          },
          event.nowMs,
        );
      } catch (error) {
        log(`[order-log] 平仓回填失败（不影响结算）: ${(error as Error).message}`);
      }
      try {
        await alert('INFO', `平仓 ${event.symbol}`, `${event.direction} ${event.qty}@${event.exitPrice} net=${event.pnlUsd.toFixed(4)} (${event.netPnlBps.toFixed(1)}bps) ${event.reason}`);
      } catch (error) {
        log(`[alert] 平仓通知失败: ${(error as Error).message}`);
      }
    },
  });

  const isWide = config.live.strategy === 'wide_portfolio_b';
  const wideConfig = isWide ? config.live.widePortfolio! : null;
  const widePortfolioId = config.live.configVersion || 'wide_portfolio_b';
  const wideLedger = isWide ? new WidePortfolioLedger(db) : null;
  const wideEmergency =
    isWide && wideLedger
      ? new WideEmergencyFlattener({
          db,
          broker,
          wideLedger,
          riskLedger,
          portfolioId: widePortfolioId,
          logger: log,
          alert,
        })
      : null;

  const reconciler = new Reconciler({
    db,
    broker,
    engine,
    logger: log,
    alert,
    nakedPositionMaxMs: config.live.protection.nakedPositionMaxMs,
    wideMode:
      isWide && wideConfig
        ? {
            enabled: true,
            portfolioId: widePortfolioId,
            catastrophicStopPct: wideConfig.catastrophicStopPct,
          }
        : undefined,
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
    const equityCapUsd = config.live.equityCapUsd;
    const wallet = Number(account.walletBalanceUsd);
    const configRealizedDelta =
      isWide && wideLedger ? wideLedger.getTotalRealizedDelta(widePortfolioId) : riskLedger.cumulativeRealizedPnlUsd();
    const rawBootEquity = Number.isFinite(wallet) && wallet > 0 ? wallet : account.totalEquityUsd - account.unrealizedPnlUsd;
    const hasHistory = riskLedger.hasHistory();
    const boot =
      config.live.equitySource === 'CONFIG'
        ? resolveBootStartEquity({
            equitySource: 'CONFIG',
            accountEquityUsd: config.live.accountEquityUsd,
            equityCapUsd,
            walletBalanceUsd: wallet,
            totalEquityUsd: account.totalEquityUsd,
            unrealizedPnlUsd: account.unrealizedPnlUsd,
            configRealizedDeltaUsd: configRealizedDelta,
          })
        : {
            startEquityUsd:
              equityCapUsd !== null && equityCapUsd > 0
                ? hasHistory
                  ? riskLedger.strategyNavUsd(account.totalEquityUsd, 0, equityCapUsd)
                  : Math.min(rawBootEquity, equityCapUsd)
                : rawBootEquity,
            rawUsd: rawBootEquity,
            source: 'EXCHANGE' as const,
            capped:
              equityCapUsd !== null &&
              equityCapUsd > 0 &&
              !hasHistory &&
              rawBootEquity > equityCapUsd,
          };
    const bootEquity = boot.startEquityUsd;
    if (Number.isFinite(bootEquity) && bootEquity > 0) {
      const seeded = riskLedger.ensureDay(Date.now(), bootEquity);
      lastKnownEquityUsd =
        config.live.equitySource === 'CONFIG'
          ? bootEquity + account.unrealizedPnlUsd
          : riskLedger.strategyNavUsd(account.totalEquityUsd, account.unrealizedPnlUsd, equityCapUsd);
      log(
        `[boot] 账户 wallet=${wallet.toFixed(2)} total=${account.totalEquityUsd.toFixed(2)} unrealized=${account.unrealizedPnlUsd.toFixed(4)} ` +
          `equitySource=${boot.source}${boot.capped ? ' capped' : ''} ` +
          (equityCapUsd !== null && equityCapUsd > 0 ? `equityCap=${equityCapUsd.toFixed(2)} effective=${lastKnownEquityUsd.toFixed(2)} ` : '') +
          `当日 start_equity=${seeded.start_equity_usd.toFixed(2)} initial=${riskLedger.initialEquityUsd().toFixed(2)}`,
      );
    } else {
      lastKnownEquityUsd = account.totalEquityUsd;
    }
    const baseline = riskLedger.assertBaseline(account, config.mode, {
      equityCapUsd,
      // V-6：宽池只汇总本组合的 position_events，并将容差从 20% 收紧到 2%
      portfolioId: isWide ? widePortfolioId : null,
      tolerancePct: isWide ? 0.02 : undefined,
    });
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
        if (isWide && broker.getAllSymbolFilters) {
          return await broker.getAllSymbolFilters();
        }
        return await broker.getSymbolFilters(symbols.map((item) => item.symbol));
      } catch (error) {
        lastError = error;
        log(`[boot] 合约过滤器拉取失败 ${attempt}/3: ${(error as Error).message}`);
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 3000));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  })();
  if (isWide) {
    log(`[boot] 宽池全市场合约过滤器已加载: ${filters.size} 个标的`);
  } else {
    for (const [symbol, filter] of filters) {
      log(
        `[boot] ${symbol} tick=${filter.tickSize} step=${filter.stepSize} minQty=${filter.minQty} minNotional=${filter.minNotional} status=${filter.status}`,
      );
    }
  }
  reconciler.seedFilters(filters);
  const positionMode = await broker.ensurePositionModeOneWay();
  log(`[boot] 持仓模式 ONE_WAY（changed=${positionMode.changed}）`);
  if (!isWide) {
    for (const item of symbols) {
      const margin = await broker.ensureIsolated(item.symbol);
      const leverage = await broker.ensureLeverage(item.symbol, config.live.leverage);
      if (leverage.leverage !== config.live.leverage) {
        throw new Error(`[boot] LEVERAGE_MISMATCH: ${item.symbol} 期望 ${config.live.leverage}×，实际 ${leverage.leverage}×`);
      }
      log(`[boot] ${item.symbol} 逐仓(changed=${margin.changed}) 杠杆=${leverage.leverage}×`);
    }
  } else {
    log(`[boot] 宽池模式将在新入选标的下单前按需初始化逐仓 + ${config.live.leverage}× 杠杆`);
  }

  // ── 启动自愈对账（宽池首切执行 Cutover fail-closed 门禁） ───────────
  // 启动、定时与手工对账统一只读一次 account/positions/openOrders，同一份快照同时喂给对账与界面。
  const startupSnapshot = await state.captureExchange(broker);
  if (isWide && wideLedger) {
    const cutover = assertWideCutoverClean(startupSnapshot, wideLedger, widePortfolioId);
    if (!cutover.ok) {
      const msg = `[boot][CRITICAL] 宽池 Cutover fail-closed 拒绝启动: ${cutover.reason}`;
      log(msg);
      insertEngineEvent(db, {
        atMs: Date.now(),
        traceId: systemTraceId('WIDE_CUTOVER_BLOCKED', Date.now()),
        kind: 'ERROR',
        detail: {
          reason: cutover.reason,
          residualPositions: cutover.residualPositions.map((p) => ({ symbol: p.symbol, amt: p.positionAmt })),
          residualOrders: cutover.residualOrders.map((o) => ({ symbol: o.symbol, id: o.clientOrderId, type: o.type })),
        },
      });
      await alert('CRITICAL', '宽池 Cutover fail-closed 拒绝启动', cutover.reason);
      throw new Error(msg);
    }
  }
  // P0-C：启动时先向交易所实查所有非终结子单，写回真实终态，再交给对账收敛。
  if (isWide && wideLedger) {
    try {
      const recovery = await recoverPendingWideOrders({
        broker,
        ledger: wideLedger,
        portfolioId: widePortfolioId,
        clock: () => Date.now(),
        log: (line) => log(line),
      });
      if (recovery.checked > 0) {
        log(
          `[boot] 宽池在途子单恢复：checked=${recovery.checked} resolved=${recovery.resolved} ` +
            `unknown=${recovery.unknown} failed=${recovery.failed}`,
        );
      }
    } catch (error) {
      log(`[boot][WARN] 宽池在途子单恢复失败: ${(error as Error).message}`);
    }
  }
  const startupReport = await reconciler.runStartup(startupSnapshot);
  log(`[boot] 启动对账 clean=${startupReport.clean} blocking=${startupReport.blocking} adopted=${startupReport.adoptedEntries} reattached=${startupReport.reattachedStops}`);
  state.recordReconcile(startupReport, 'startup');
  // V-5：宽池下启动对账存在 blocking 项必须 fail-closed。
  // 旧实现只打印 blocking 数字就继续 state.start()，账本与交易所不一致时照样接线交易。
  if (isWide && startupReport.blocking > 0) {
    const blockingKinds = [...new Set(startupReport.issues.filter((issue) => issue.blocking).map((issue) => issue.kind))];
    const msg = `[boot][CRITICAL] 宽池启动对账存在 ${startupReport.blocking} 项阻断问题 (${blockingKinds.join(',')})，拒绝启动`;
    log(msg);
    await alert('CRITICAL', '宽池启动对账 DIRTY，拒绝启动', blockingKinds.join(','));
    throw new Error(msg);
  }
  state.start();
  state.markIdle();

  const wideRunner =
    isWide && wideConfig && wideLedger && wideEmergency
      ? new WidePortfolioRunner({
          db,
          broker,
          liveConfig: config.live,
          wideConfig,
          portfolioId: widePortfolioId,
          wideLedger,
          riskLedger,
          universeScanner: new WideUniverseScanner({
            broker,
            config: wideConfig,
            // V-3：契约要求 220 币预筛池；旧实现 poolSize 从未接线，恒等于 topN=120，
            // 单日拉盘币抢走名额后又在策略核被剔除，实际合格池长期缩水。
            poolSize: Math.max(wideConfig.topN, 220),
            logger: log,
          }),
          rebalancer: new NetRebalancer({
            broker,
            ledger: wideLedger,
            config: wideConfig,
            portfolioId: widePortfolioId,
            db,
            maxConcurrentPositions: config.live.maxConcurrentPositions,
            feeRateOneWayPct: config.live.estimatedRoundTripCostPct / 2,
            logger: log,
          }),
          emergencyFlattener: wideEmergency,
          logger: log,
          alert,
          onExchangeRefresh: async () => {
            await state.refreshExchange(broker);
          },
        })
      : null;

  if (wideRunner) {
    // 启动即回填一次资金费，避免重启期间漏记 FUNDING_FEE。
    try {
      await wideRunner.syncFunding(Date.now());
    } catch (error) {
      log(`[boot] 宽池资金费回填失败（不阻断启动）: ${(error as Error).message}`);
    }
  }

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

  const probeSymbol = symbols[0]?.symbol ?? 'BTCUSDT';
  const schedulerInterval: '1h' | '4h' = config.live.scheduler.barIntervalMs === 14_400_000 ? '4h' : '1h';
  const probeInterval: '1h' | '4h' =
    config.live.scheduler.barIntervalMs === 14_400_000 ? '4h' : (symbols[0]?.timeframe ?? '4h');

  // 启动探针：连续 2 个健康周期才放行开新仓（契约：连续 2 周期恢复后解除）
  for (let probe = 0; probe < config.live.staleGuard.recoveryCycles; probe += 1) {
    try {
      const probeKlines = await broker.getKlines(probeSymbol, probeInterval, 3);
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
    symbols: symbols.length > 0 ? symbols.map((item) => item.symbol) : [probeSymbol],
    interval: schedulerInterval,
    stallMs: config.wsStallMs ?? undefined,
    mode: config.binance.wsMode,
    wsApiUrl: config.binance.wsApiUrl,
    logger: log,
  });
  feed.subscribe((event) => {
    const prevFeedStatus = guard.state().status;
    if (event.type === 'frame') {
      guard.recordFrame(event.atMs);
      state.touchMarket();
    }
    if (event.type === 'stalled') guard.recordWsStall(event.reason);
    if (event.type === 'recovered') log('[feed] WS 有帧了，等待连续健康证据');
    const nextFeedStatus = guard.state().status;
    if (nextFeedStatus !== prevFeedStatus) {
      ledger.updateHealth(db, { feedStatus: nextFeedStatus }, Date.now());
    }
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

  async function equityForSizing(): Promise<{ equityUsd: number; navEquityUsd: number; unrealizedPnlUsd: number }> {
    if (config.live.equitySource === 'EXCHANGE') {
      const account = await broker.getAccount();
      let managedUnreal = account.unrealizedPnlUsd;
      if (config.live.equityCapUsd !== null && config.live.equityCapUsd > 0) {
        try {
          const positions = await broker.getPositions();
          managedUnreal = computeManagedUnrealizedPnl(positions, ledger.openIntents(db), account.unrealizedPnlUsd);
        } catch {
          managedUnreal = ledger.openIntents(db).length === 0 ? 0 : account.unrealizedPnlUsd;
        }
      }
      const nav = riskLedger.strategyNavUsd(account.totalEquityUsd, managedUnreal, config.live.equityCapUsd);
      const eff = riskLedger.effectiveEquityUsd(
        account.totalEquityUsd,
        managedUnreal,
        config.live.equityCapUsd,
      );
      lastKnownEquityUsd = nav;
      return { equityUsd: eff, navEquityUsd: nav, unrealizedPnlUsd: managedUnreal };
    }
    let unrealized = 0;
    try {
      const positions = await broker.getPositions();
      unrealized = computeManagedUnrealizedPnl(positions, ledger.openIntents(db), 0);
    } catch {
      /* 拿不到未实现盈亏时按 0 计，风控仍以已实现亏损为主要判据 */
    }
    const equityUsd = currentEquityUsd();
    lastKnownEquityUsd = equityUsd;
    return { equityUsd, navEquityUsd: equityUsd, unrealizedPnlUsd: unrealized };
  }

  const archetypeRegistry = new Map<string, LiveSymbolStrategyState>();
  seedArchetypeRegistry(config, db, config.live.symbols, archetypeRegistry);

  const buildVersion = resolveBuildVersion(config);

  function recordSingleStrategyOrderLog(input: {
    traceId: string;
    decisionId: number;
    symbol: string;
    timeframe: '1h' | '4h';
    higherTimeframe: '4h' | '1d';
    closedBarTimeMs: number;
    strategyId: string;
    direction: 'LONG' | 'SHORT';
    reasoning: string;
    planEntryMid: number;
    planEntryLow: number;
    planEntryHigh: number;
    planStopLoss: number;
    planTp1: number;
    planTp2: number | null;
    tpMode: string | null;
    markPrice: number;
    bestBid: number | null;
    bestAsk: number | null;
    fundingRate8h: number | null;
    nextFundingTimeMs?: number | null;
    indicators: Record<string, unknown>;
    effectiveStrategyParams: Record<string, unknown>;
    equityUsd: number;
    unrealizedPnlUsd: number;
    risk: Record<string, unknown>;
    verdict: ReturnType<typeof evaluateGate>;
    filters: ExchangeSymbolFilters;
    outcome: Awaited<ReturnType<ExecutionEngine['execute']>> | null;
    orderSubmitAtMs: number | null;
    klines1h?: readonly Kline[];
    klines4h?: readonly Kline[];
    triggerBar?: Kline;
  }): void {
    try {
      const nowMs = Date.now();
      const barMs = input.timeframe === '4h' ? 14_400_000 : 3_600_000;
      const barCloseMs = input.closedBarTimeMs + barMs;
      const healthNow = ledger.getHealth(db);
      const snapEngine = state.snapshot('live').engine;
      const slipVsSignal = input.outcome
        ? computeSignedSlippageBps(input.direction, input.planEntryMid, input.outcome.avgEntryPrice)
        : null;
      const slipVsMark = input.outcome
        ? computeSignedSlippageBps(input.direction, input.markPrice, input.outcome.avgEntryPrice)
        : null;
      const barCloseToSubmitMs =
        input.orderSubmitAtMs !== null ? Math.max(0, input.orderSubmitAtMs - barCloseMs) : null;
      const runtimeEnv = captureRuntimeEnv({
        config,
        nowMs,
        exchangeClockOffsetMs: broker.currentTimeOffsetMs ?? null,
        barCloseMs,
        orderSubmitAtMs: input.orderSubmitAtMs,
        protectedAtMs: input.outcome ? nowMs : null,
        nakedMs: input.outcome?.nakedMs ?? null,
        feedStatus: healthNow.feedStatus,
        reconcileStatus: healthNow.reconcileStatus,
        wsLastFrameAgeMs: snapEngine.ages.marketDataMs,
        lastReconcileAgeMs:
          healthNow.last_reconcile_ms !== null ? Math.max(0, nowMs - healthNow.last_reconcile_ms) : null,
        kline1hCount: input.klines1h?.length ?? 0,
        kline1hLastClosedMs: input.klines1h ? latestClosedBarMs([...input.klines1h]) : null,
        kline4hCount: input.klines4h?.length ?? 0,
        kline4hLastClosedMs: input.klines4h ? latestClosedBarMs([...input.klines4h]) : null,
        premiumFetchOk: input.fundingRate8h !== null,
        bookFetchOk: input.bestBid !== null && input.bestAsk !== null,
      });
      const roundedStop = input.verdict.stopPrice ?? input.planStopLoss;
      const plannedQty = input.verdict.sizing?.ok ? input.verdict.sizing.qty : null;
      const executionSummary: ExecutionSummarySnapshot | null = input.outcome
        ? {
            status: input.outcome.status,
            intentId: input.outcome.intentId,
            clientOrderId: input.outcome.clientOrderId,
            plannedEntry: input.planEntryMid,
            markPriceAtSubmit: input.markPrice,
            avgEntryPrice: input.outcome.avgEntryPrice,
            plannedQty,
            filledQty: input.outcome.filledQty,
            fillRatio:
              plannedQty && plannedQty > 0 ? Number((input.outcome.filledQty / plannedQty).toFixed(4)) : null,
            slippageVsSignalBps: slipVsSignal,
            slippageVsMarkBps: slipVsMark,
            plannedStopRaw: input.planStopLoss,
            roundedStop,
            stopDistancePct:
              input.outcome.avgEntryPrice && input.outcome.avgEntryPrice > 0
                ? Number(((Math.abs(input.outcome.avgEntryPrice - roundedStop) / input.outcome.avgEntryPrice) * 100).toFixed(4))
                : null,
            stopLossOrderId: input.outcome.stopLossOrderId,
            stopLossAttempts: input.outcome.stopLossAttempts ?? null,
            tpOrders: input.outcome.tpOrders,
            nakedMs: input.outcome.nakedMs,
            errors: input.outcome.errors,
            detail: input.outcome.detail,
          }
        : null;
      const stage: OrderLogStage = input.outcome
        ? input.outcome.status === 'PROTECTED'
          ? 'PROTECTED'
          : input.outcome.status === 'EMERGENCY_CLOSED'
            ? 'CLOSED'
            : input.outcome.status === 'PAUSED_BEFORE_SUBMIT' || input.outcome.status === 'DUPLICATE_SUPPRESSED'
              ? 'CANCELED'
              : 'FAILED'
        : input.verdict.status === 'VETOED_BY_AI' || input.verdict.status === 'AI_FALLBACK_HOLD'
          ? 'VETOED'
          : 'REJECTED';
      const anomalyFlags = detectOrderAnomalies({
        slippageVsSignalBps: slipVsSignal,
        slippageVsMarkBps: slipVsMark,
        barCloseToSubmitMs,
        nakedMs: input.outcome?.nakedMs ?? null,
        stopLossAttempts: input.outcome?.stopLossAttempts ?? null,
        plannedQty,
        filledQty: input.outcome?.filledQty ?? null,
        execStatus: input.outcome?.status ?? null,
        runtimeEnv,
      });
      const spreadBps =
        input.bestBid && input.bestAsk
          ? Math.round(((input.bestAsk - input.bestBid) / ((input.bestAsk + input.bestBid) / 2)) * 10_000 * 100) / 100
          : null;
      const orderLogId = insertOrderLog(db, {
        traceId: input.traceId,
        scanTraceId: `scan:${barCloseMs}`,
        decisionId: input.decisionId,
        intentId: input.outcome?.intentId ?? null,
        clientOrderId: input.outcome?.clientOrderId ?? null,
        symbol: input.symbol,
        timeframe: input.timeframe,
        closedBarTimeMs: input.closedBarTimeMs,
        barCloseTimeMs: barCloseMs,
        strategyId: input.strategyId,
        strategyCode: strategyCodeOf(input.strategyId),
        direction: input.direction,
        stage,
        finalGateStatus: input.verdict.status,
        rejectReason: input.verdict.reason ? `${input.verdict.reason}: ${input.verdict.detail}` : null,
        execStatus: input.outcome?.status ?? null,
        plannedEntry: input.planEntryMid,
        markPrice: input.markPrice,
        plannedStop: roundedStop,
        plannedQty,
        riskUsd: input.verdict.sizing?.ok ? input.verdict.sizing.riskUsd : null,
        anomalyFlags,
        strategyContext: {
          strategyId: input.strategyId,
          strategyCode: strategyCodeOf(input.strategyId),
          timeframe: input.timeframe,
          higherTimeframe: input.higherTimeframe,
          direction: input.direction,
          reasoning: input.reasoning,
          triggerBar: buildTriggerBarSnapshot(input.triggerBar),
          indicators: input.indicators,
          plan: {
            entryMid: input.planEntryMid,
            entryLow: input.planEntryLow,
            entryHigh: input.planEntryHigh,
            stopLoss: input.planStopLoss,
            tp1: input.planTp1,
            tp2: input.planTp2,
            tpMode: input.tpMode,
            maxHoldExitAtMs: null,
          },
          symbolStrategyAudits: [],
          roundCandidates: [],
          competition: {
            openPositionsBefore: [],
            openCountBefore: Number(input.risk.openPositions ?? 0),
            openSameDirBefore: 0,
            usedNotionalUsd: 0,
            remainingNotionalPct: null,
            perSlotMaxNotionalPct: null,
          },
        },
        marketEnv: {
          signalEntryMid: input.planEntryMid,
          markPrice: input.markPrice,
          indexPrice: null,
          bestBid: input.bestBid,
          bestAsk: input.bestAsk,
          spreadBps,
          signalToMarkBps: computeSignedSlippageBps(input.direction, input.planEntryMid, input.markPrice),
          fundingRate8h: input.fundingRate8h,
          fundingBps:
            input.fundingRate8h !== null ? Math.round(input.fundingRate8h * 10_000 * 100) / 100 : null,
          nextFundingTimeMs: input.nextFundingTimeMs ?? null,
          archetype: null,
          macroRegime: null,
        },
        paramsSnapshot: {
          buildVersion,
          engineStrategyMode: config.live.strategy,
          aiPolicy: config.live.aiPolicy,
          decisionPolicy: config.live.decisionPolicy,
          routingMode: null,
          preset: null,
          enabledStrategies: [input.strategyId],
          symbolOverride: null,
          strategyBudget: null,
          effectiveStrategyParams: input.effectiveStrategyParams,
          riskAndEquity: {
            equitySource: config.live.equitySource,
            rawExchangeEquityUsd: input.equityUsd,
            equityCapUsd: config.live.equityCapUsd,
            effectiveEquityUsd: input.equityUsd,
            sizingEquityUsd: input.equityUsd,
            unrealizedPnlUsd: input.unrealizedPnlUsd,
            leverage: config.live.leverage,
            riskPerTradePct: config.live.riskPerTradePct,
            effectiveRiskPct: config.live.riskPerTradePct,
            maxNotionalPct: config.live.maxNotionalPct,
            estimatedRoundTripCostPct: config.live.estimatedRoundTripCostPct,
            maxConcurrentPositions: config.live.maxConcurrentPositions,
            maxSameDirectionPositions: null,
            riskLedger: input.risk,
          },
          gateChecks: input.verdict.checks ?? [],
          sizing: input.verdict.sizing,
          exchangeFilters: {
            tickSize: input.filters.tickSize,
            stepSize: input.filters.stepSize,
            minQty: input.filters.minQty,
            minNotional: input.filters.minNotional,
            pricePrecision: input.filters.pricePrecision,
            quantityPrecision: input.filters.quantityPrecision,
            status: input.filters.status,
          },
        },
        runtimeEnv,
        executionSummary,
        nowMs,
      });
      if (input.outcome) {
        db.run(
          `UPDATE order_logs
              SET avg_entry_price = ?, filled_qty = ?, slippage_vs_signal_bps = ?,
                  slippage_vs_mark_bps = ?, bar_close_to_submit_ms = ?, naked_ms = ?
            WHERE id = ?`,
          [
            input.outcome.avgEntryPrice,
            input.outcome.filledQty,
            slipVsSignal,
            slipVsMark,
            barCloseToSubmitMs,
            input.outcome.nakedMs,
            orderLogId,
          ],
        );
      }
      if ((input.klines1h?.length ?? 0) > 0 || (input.klines4h?.length ?? 0) > 0) {
        saveOrderReplaySnapshot(db, orderLogId, {
          klines1h: input.klines1h,
          klines4h: input.klines4h,
          nowMs,
        });
      }
      appendOrderAuditJsonl(
        config.logDir,
        {
          event: input.outcome ? 'ORDER_LOG_EXECUTED' : 'ORDER_LOG_REJECTED',
          orderLogId,
          traceId: input.traceId,
          decisionId: input.decisionId,
          intentId: input.outcome?.intentId ?? null,
          symbol: input.symbol,
          strategyId: input.strategyId,
          direction: input.direction,
          stage,
          anomalyFlags,
          paramsVersion: buildVersion,
        },
        nowMs,
      );
    } catch (error) {
      log(`[order-log] 单策略日志写入失败（不阻断交易）: ${(error as Error).message}`);
    }
  }

  async function scanOnce(barOpenMs: number, trigger = 'scheduled'): Promise<ScanResult[]> {
    return operationLock.run(() => scanOnceInner(barOpenMs, trigger));
  }

  function recordScanAudit(input: {
    barOpenMs: number;
    barCloseMs: number;
    timeframe: string;
    trigger: string;
    startedAtMs: number;
    symbols: ScanSymbolAudit[];
  }): void {
    const payload = buildScanCompletedPayload({ ...input, finishedAtMs: Date.now() });
    for (const item of payload.symbols) log(`[scan] ${formatScanLogLine(item)}`);
    const countsText = Object.entries(payload.counts)
      .map(([key, value]) => `${key}=${value}`)
      .join(',');
    try {
      const { inserted } = insertScanCompletedEvent(db, payload);
      log(
        `[scan] SCAN_COMPLETED bar=${new Date(payload.barCloseMs).toISOString()} trigger=${payload.trigger} ` +
          `durationMs=${payload.durationMs} ${countsText} inserted=${inserted}`,
      );
    } catch (error) {
      log(`[scan] 写入 SCAN_COMPLETED 失败: ${(error as Error).message}`);
    }
    return;
  }

  async function scanOnceInner(barOpenMs: number, trigger = 'scheduled'): Promise<ScanResult[]> {
    const scanStartedAtMs = Date.now();
    state.beginScan();
    if (isWide && wideRunner) {
      const runResult = await wideRunner.runBar(barOpenMs);
      ledger.updateHealth(db, { lastScanMs: Date.now(), feedStatus: guard.state().status }, Date.now());
      const mappedOutcome: ScanResult['outcome'] =
        runResult.status === 'REBALANCED'
          ? 'EXECUTED'
          : runResult.status === 'SKIPPED_UNIVERSE_STALE'
            ? 'SKIPPED_STALE'
            : runResult.status === 'EMERGENCY_KILLED' || runResult.status === 'ABORTED'
              ? 'EXEC_FAILED'
              : 'GATE_HOLD';
      recordScanAudit({
        barOpenMs,
        barCloseMs: runResult.barCloseMs,
        timeframe: '4h',
        trigger,
        startedAtMs: scanStartedAtMs,
        symbols: [
          {
            symbol: widePortfolioId,
            outcome: mappedOutcome,
            detail: runResult.detail,
            archetype: null,
            archetypeLabelZh: null,
            strategies: [],
          },
        ],
      });
      state.setScanFinished(`${runResult.status}:${runResult.batchResult?.executedOrders ?? 0}`);
      state.touchLoop();
      return [
        {
          symbol: widePortfolioId,
          outcome: mappedOutcome,
          decisionId: null,
          gateStatus: runResult.status,
          detail: runResult.detail,
        },
      ];
    }
    if (config.live.strategy === 'multi_strategy') {
      const multiResults = await scanMultiStrategyBar(
        {
          config,
          db,
          broker,
          engine,
          guard,
          riskLedger,
          state,
          filters,
          symbols,
          log,
          alert,
          archetypeRegistry,
          mtmStore,
        },
        barOpenMs,
      );
      ledger.updateHealth(db, { lastScanMs: Date.now(), feedStatus: guard.state().status }, Date.now());
      recordScanAudit({
        barOpenMs,
        barCloseMs: barOpenMs + 3_600_000,
        timeframe: '1h',
        trigger,
        startedAtMs: scanStartedAtMs,
        symbols: multiResults.map((item) => ({
          symbol: item.symbol,
          outcome: item.outcome,
          detail: item.detail,
          archetype: item.archetype ?? null,
          archetypeLabelZh: item.archetypeLabelZh ?? null,
          strategies: item.strategies ?? [],
        })),
      });
      const summary = multiResults
        .reduce<Record<string, number>>((acc, item) => {
          acc[item.outcome] = (acc[item.outcome] ?? 0) + 1;
          return acc;
        }, {});
      state.setScanFinished(Object.entries(summary).map(([key, value]) => `${key}:${value}`).join(','));
      state.touchLoop();
      return multiResults;
    }
    const results: ScanResult[] = [];
    for (const item of symbols) {
      try {
        results.push(await scanSymbol(item, barOpenMs));
      } catch (error) {
        const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        log(`[scan] ${item.symbol} 异常: ${message}`);
        state.setError(message);
        insertEngineEvent(db, {
          atMs: Date.now(),
          traceId: traceIdFor(item.symbol, item.timeframe, barOpenMs),
          kind: 'ERROR',
          symbol: item.symbol,
          detail: { message },
        });
        results.push({ symbol: item.symbol, outcome: 'ERROR', decisionId: null, gateStatus: null, detail: message });
      }
    }
    ledger.updateHealth(db, { lastScanMs: Date.now(), feedStatus: guard.state().status }, Date.now());
    const barMs = config.live.scheduler.barIntervalMs === 14_400_000 ? 14_400_000 : 3_600_000;
    recordScanAudit({
      barOpenMs,
      barCloseMs: barOpenMs + barMs,
      timeframe: barMs === 14_400_000 ? '4h' : '1h',
      trigger,
      startedAtMs: scanStartedAtMs,
      symbols: results.map((item) => ({
        symbol: item.symbol,
        outcome: item.outcome,
        detail: item.detail,
        archetype: null,
        archetypeLabelZh: null,
        strategies: [],
      })),
    });
    state.setScanFinished(results.map((item) => `${item.symbol}:${item.outcome}`).join(','));
    state.touchLoop();
    return results;
  }

  async function runGrayZoneGuard(
    input: GrayZoneInput,
    traceId: string,
  ): Promise<{
    evaluation: GrayZoneEvaluation;
    mapped: GrayZoneGateMapping;
    latencyMs: number;
    modelId: string;
    rawText: string | null;
  }> {
    const check = detectGrayZone(input);
    insertEngineEvent(db, {
      atMs: Date.now(),
      traceId,
      kind: 'GRAY_ZONE_CHECKED',
      symbol: input.symbol,
      detail: {
        isGrayZone: check.isGrayZone,
        triggers: check.triggers,
        summary: check.summary,
      },
    });
    let rawText: string | null = null;
    const startedMs = Date.now();
    if (check.isGrayZone) {
      insertEngineEvent(db, {
        atMs: startedMs,
        traceId,
        kind: 'AI_CALL_STARTED',
        symbol: input.symbol,
        detail: { grayZone: true, triggers: check.triggers },
      });
    }
    const evaluation = await evaluateGrayZoneWithAi(input, check, async (system, user) => {
      rawText = await deepseek.completeText(system, user);
      return rawText;
    });
    const latencyMs = evaluation.aiCalled ? Date.now() - startedMs : 0;
    const mapped = mapGrayZoneEvaluationToGate(input.direction, evaluation);
    if (evaluation.aiCalled) {
      insertEngineEvent(db, {
        atMs: Date.now(),
        traceId,
        kind: 'AI_CALL_FINISHED',
        symbol: input.symbol,
        detail: {
          ok: !evaluation.fallback,
          usedFallback: evaluation.fallback,
          failureCode: mapped.failureCode,
          latencyMs,
          grayZone: true,
          grayZoneDecision: evaluation.verdict.decision,
          triggers: check.triggers,
        },
      });
    }
    const modelId = evaluation.aiCalled ? deepseek.modelId : 'gray-zone:pass';
    return { evaluation, mapped, latencyMs, modelId, rawText };
  }

  async function scanSymbol(symbolConfig: SymbolConfig, barOpenMs: number): Promise<ScanResult> {
    if (config.live.strategy === 'chan_trend_c1_4h') {
      return scanChanTrendC1Symbol(symbolConfig, barOpenMs);
    }
    if (config.live.strategy === 'donchian_trend_4h') {
      return scanDonchianTrendSymbol(symbolConfig, barOpenMs);
    }
    const symbol = symbolConfig.symbol;
    const timeframe = symbolConfig.timeframe;
    const traceId = traceIdFor(symbol, timeframe, barOpenMs);
    let activePlan: PendingPlanRow | null = null;
    state.setScanStarted(symbol);
    insertEngineEvent(db, {
      atMs: Date.now(),
      traceId,
      kind: 'SCAN_STARTED',
      symbol,
      detail: { barOpenMs, timeframe },
    });
    const windowBars = config.live.analysisWindowBars;
    let klines1h: Kline[];
    try {
      klines1h = await broker.getKlines(symbol, timeframe, windowBars + 20);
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
    const todayRow = riskLedger.ensureDay(Date.now(), account.navEquityUsd);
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
    if (config.live.planLifecycle) {
      const lifecycleOutcome = await resolvePlanLifecycleForEntry({
        db,
        symbol,
        timeframe,
        intervalMs: config.live.scheduler.barIntervalMs,
        barOpenMs,
        klines: klines1h,
        ttlBars: config.live.planTtlBars,
        entryMode: config.live.entryMode,
        feature,
        openPositionsCount: ledger.countOpenPositions(db),
        cancelRestingEntry: async (plan, reason) => {
          if (plan.entry_intent_id && plan.entry_client_order_id) {
            return engine.cancelEntry(plan.entry_intent_id, plan.symbol, plan.entry_client_order_id, reason);
          }
          return true;
        },
        onLimitCanceled: (plan, reason) => {
          insertEngineEvent(db, {
            atMs: Date.now(),
            traceId,
            kind: 'LIMIT_CANCELED',
            symbol,
            detail: { planId: plan.id, reason },
          });
        },
        nowMs: Date.now(),
        log,
      });
      if (lifecycleOutcome.status === 'SKIP') {
        return {
          symbol,
          outcome: lifecycleOutcome.outcome,
          decisionId: null,
          gateStatus: null,
          detail: lifecycleOutcome.detail,
        };
      }
      activePlan = lifecycleOutcome.activePlan;
      limitEntryPrice = lifecycleOutcome.limitEntryPrice;
      feature = lifecycleOutcome.feature;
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
    const aiPolicy = config.live.aiPolicy;
    const aiOff = aiPolicy === 'OFF';
    const aiGrayZone = aiPolicy === 'GRAY_ZONE';
    // 仅 LEGACY + PLAN_FIRST 保留历史异步顾问回填；OFF 与 GRAY_ZONE 均禁止事后白烧 token。
    const advisory = aiPolicy === 'LEGACY' && config.live.decisionPolicy === 'PLAN_FIRST';
    const selection = feature.plan;
    const plan = selection.plan;
    const entryMid = (plan.entryLow + plan.entryHigh) / 2;

    let aiOutcome: Awaited<ReturnType<typeof deepseek.decide>> | null = null;
    let grayZoneRun: Awaited<ReturnType<typeof runGrayZoneGuard>> | null = null;
    if (aiGrayZone) {
      const targetBar = klines1h.find((bar) => bar.closed && bar.time === targetSec);
      const plannedEntryForRr = limitEntryPrice ?? referencePrice;
      const computedNetRr = netRiskReward(
        plannedEntryForRr,
        plan.stopLoss,
        plan.tp1,
        config.live.estimatedRoundTripCostPct,
      );
      grayZoneRun = await runGrayZoneGuard(
        {
          symbol,
          direction: plan.direction,
          entryPrice: plannedEntryForRr,
          stopLoss: plan.stopLoss,
          tp1: plan.tp1,
          netRr: computedNetRr,
          fundingRate8h: feature.snapshot.marketMicrostructure.fundingRate8h,
          regime: feature.snapshot.workbenchSignals.regime,
          volatilityPercentile: feature.snapshot.workbenchSignals.marketState.volatilityPercentile,
          priceVsCenter: feature.snapshot.workbenchSignals.chanContext.priceVsCenter,
          adverseWickRatio: adverseWickRatioForBar(targetBar, plan.direction),
          hasDivergenceCandidate: feature.snapshot.workbenchSignals.signals.some((sig) =>
            /diverg/i.test(sig.type),
          ),
        },
        traceId,
      );
    } else if (!aiOff && !advisory) {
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
    if (aiOutcome && aiOutcome.decision.action !== 'HOLD') {
      const aiDirection = aiOutcome.decision.action === 'LONG' ? 'LONG' : 'SHORT';
      if (aiDirection !== plan.direction) {
        log(`[scan] ${symbol} AI 方向 ${aiDirection} 与工作台计划 ${plan.direction} 冲突，按方向冲突拦截`);
      }
    }
    if (advisory) {
      log(`[scan] ${symbol} PLAN_FIRST 采用工作台计划 ${plan.direction}/${selection.planId}（status=${selection.status} age=${selection.ageBars}），AI 顾问在 gate 放行后调用`);
    }

    const health = ledger.getHealth(db);
    let openPositions = 0;
    try {
      const positions = await broker.getPositions();
      openPositions = positions.filter((position) => Math.abs(position.positionAmt) > 0).length;
    } catch {
      openPositions = ledger.countOpenPositions(db);
    }
    const risk = riskLedger.snapshot(
      { equityUsd: account.navEquityUsd, unrealizedPnlUsd: account.unrealizedPnlUsd, openPositions },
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

    const aiForGate: AiDecision = grayZoneRun
      ? grayZoneRun.mapped.decision
      : (aiOutcome?.decision ??
        (aiOff
          ? { ...ADVISORY_STUB, action: plan.direction, confidence: 1, reasoning: 'aiPolicy=OFF' }
          : ADVISORY_STUB));
    const gatePolicy = grayZoneRun
      ? grayZoneRun.mapped.gatePolicy
      : aiOff
        ? 'PLAN_FIRST'
        : config.live.decisionPolicy;
    const effectiveSizeMultiplier = grayZoneRun
      ? grayZoneRun.mapped.decision.sizeMultiplier
      : advisory
        ? 1
        : (aiOutcome?.decision.sizeMultiplier ?? 1);

    const verdict = evaluateGate({
      nowMs: Date.now(),
      planDirection: plan.direction,
      planEntryMid: entryMid,
      planEntryLow: plan.entryLow,
      planEntryHigh: plan.entryHigh,
      planStopLoss: plan.stopLoss,
      planTp1: plan.tp1,
      markPrice: referencePrice,
      plannedEntryPrice: limitEntryPrice ?? undefined,
      roundTripCostPct: config.live.estimatedRoundTripCostPct,
      tickSize: symbolFilters.tickSize,
      atr14: feature.snapshot.marketMicrostructure.atr14,
      ai: aiForGate,
      aiFallback: grayZoneRun ? grayZoneRun.mapped.aiFallback : (aiOutcome?.usedFallback ?? false),
      policy: gatePolicy,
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
          sizeMultiplier: effectiveSizeMultiplier,
          markPrice: limitEntryPrice ?? referencePrice,
          stopPrice,
          filters: symbolFilters,
        }),
    });

    const inserted = ledger.insertDecision(db, {
      traceId,
      symbol,
      timeframe,
      closedBarTimeMs: barOpenMs,
      modelId: grayZoneRun
        ? grayZoneRun.modelId
        : aiOff
          ? 'strategy:chan_forecast'
          : (aiOutcome?.modelId ?? deepseek.modelId),
      promptVersion: config.ai.promptVersion,
      latencyMs: grayZoneRun
        ? Math.round(grayZoneRun.latencyMs)
        : aiOutcome
          ? Math.round(aiOutcome.latencyMs)
          : 0,
      promptTokens: aiOutcome?.promptTokens ?? null,
      completionTokens: aiOutcome?.completionTokens ?? null,
      planDirection: plan.direction,
      planEntryMid: entryMid,
      planStopLoss: plan.stopLoss,
      planTp1: plan.tp1,
      planTp2: plan.tp2,
      inputSnapshotJson: JSON.stringify(feature.snapshot),
      rawResponseText: grayZoneRun ? grayZoneRun.rawText : (aiOutcome?.rawText ?? null),
      aiAction: grayZoneRun
        ? grayZoneRun.mapped.decision.action
        : aiOff
          ? plan.direction
          : (aiOutcome?.decision.action ?? 'HOLD'),
      aiConfidence: grayZoneRun
        ? grayZoneRun.mapped.decision.confidence
        : aiOff
          ? 1
          : (aiOutcome?.decision.confidence ?? 0),
      aiSizeMultiplier: grayZoneRun
        ? grayZoneRun.mapped.decision.sizeMultiplier
        : aiOff
          ? 1
          : (aiOutcome?.decision.sizeMultiplier ?? 1),
      aiTpMode: grayZoneRun
        ? grayZoneRun.mapped.decision.tpMode
        : (aiOutcome?.decision.tpMode ?? 'TP1_FULL'),
      aiRiskFlagsJson: JSON.stringify(
        grayZoneRun ? grayZoneRun.mapped.decision.riskFlags : (aiOutcome?.decision.riskFlags ?? []),
      ),
      aiReasoning: grayZoneRun
        ? grayZoneRun.mapped.decision.reasoning
        : aiOff
          ? 'aiPolicy=OFF'
          : (aiOutcome?.decision.reasoning ?? 'PLAN_FIRST：AI 顾问并行评估中'),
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

    if (grayZoneRun) {
      log(
        `[scan] ${symbol} gray-zone=${grayZoneRun.evaluation.verdict.decision} called=${grayZoneRun.evaluation.aiCalled} triggers=${grayZoneRun.evaluation.check.triggers.join(',') || 'none'} gate=${verdict.status}${verdict.reason ? `(${verdict.reason})` : ''} decisionId=${inserted.id}`,
      );
    } else if (aiOutcome) {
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
        aiFailureCode: grayZoneRun ? grayZoneRun.mapped.failureCode : (aiOutcome?.failureCode ?? null),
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
      const alertAiSummary = (
        grayZoneRun?.mapped.decision.reasoning ??
        aiOutcome?.decision.reasoning ??
        (aiOff ? 'aiPolicy=OFF' : 'PLAN_FIRST（AI 顾问并行）')
      ).slice(0, 160);
      await alert(
        verdict.status === 'VETOED_BY_AI' ? 'INFO' : 'WARN',
        `${symbol} ${verdict.status}`,
        `${verdict.reason ?? ''} ${verdict.detail} | AI: ${alertAiSummary}`,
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
          if (limit.status === 'ENTRY_PENDING') {
            markPlanEntryPlaced(db, activePlan.id, limit.clientOrderId, limit.intentId, Date.now());
          }
        }
        if (limit.status !== 'ENTRY_PENDING') {
          const intentState = limit.intentId
            ? db.get<{ state: string }>('SELECT state FROM trade_intents WHERE id = ?', [limit.intentId])?.state ?? null
            : null;
          const consumedIntentId = intentState && intentState !== 'CANCELED' ? limit.intentId : null;
          finalizePlan(db, activePlan.id, { outcome: limit.status, decisionId: inserted.id, intentId: consumedIntentId }, Date.now());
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
    const orderSubmitAtMs = Date.now();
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
    recordSingleStrategyOrderLog({
      traceId,
      decisionId: inserted.id,
      symbol,
      timeframe: timeframe as '1h' | '4h',
      higherTimeframe: symbolConfig.higherTimeframe,
      closedBarTimeMs: barOpenMs,
      strategyId: 'chan_forecast',
      direction: plan.direction,
      reasoning: aiForGate.reasoning,
      planEntryMid: entryMid,
      planEntryLow: plan.entryLow,
      planEntryHigh: plan.entryHigh,
      planStopLoss: plan.stopLoss,
      planTp1: plan.tp1,
      planTp2: plan.tp2,
      tpMode: aiOutcome?.decision.tpMode ?? 'TP1_FULL',
      markPrice: referencePrice,
      bestBid: book.bidPrice > 0 ? book.bidPrice : null,
      bestAsk: book.askPrice > 0 ? book.askPrice : null,
      fundingRate8h: premium.fundingRate8h,
      nextFundingTimeMs: premium.nextFundingTimeMs,
      indicators: feature.snapshot.workbenchSignals as unknown as Record<string, unknown>,
      effectiveStrategyParams: {
        aiPolicy: config.live.aiPolicy,
        decisionPolicy: config.live.decisionPolicy,
        entryMode: config.live.entryMode,
        planLifecycle: config.live.planLifecycle,
        counterTrendGuard: config.live.counterTrendGuard,
      },
      equityUsd: account.equityUsd,
      unrealizedPnlUsd: account.unrealizedPnlUsd,
      risk: { ...risk },
      verdict,
      filters: symbolFilters,
      outcome,
      orderSubmitAtMs,
      klines1h,
      klines4h,
      triggerBar: klines1h.find((bar) => bar.closed && bar.time === targetSec),
    });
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

  async function scanDonchianTrendSymbol(symbolConfig: SymbolConfig, barOpenMs: number): Promise<ScanResult> {
    const symbol = symbolConfig.symbol;
    const timeframe = symbolConfig.timeframe;
    const traceId = traceIdFor(symbol, timeframe, barOpenMs);
    state.setScanStarted(symbol);
    insertEngineEvent(db, {
      atMs: Date.now(),
      traceId,
      kind: 'SCAN_STARTED',
      symbol,
      detail: { barOpenMs, timeframe, strategy: 'donchian_trend_4h' },
    });

    const fetchLimit = Math.max(400, config.live.analysisWindowBars);
    let klines: Kline[];
    try {
      klines = await broker.getKlines(symbol, timeframe, fetchLimit);
    } catch (error) {
      guard.recordError(`getKlines(${symbol}) 失败: ${(error as Error).message}`);
      return {
        symbol,
        outcome: 'SKIPPED_STALE',
        decisionId: null,
        gateStatus: null,
        detail: `行情拉取失败: ${(error as Error).message}`,
      };
    }
    guard.recordSuccess(latestClosedBarMs(klines), Date.now());
    state.touchMarket();
    ledger.updateHealth(db, { feedStatus: guard.state().status }, Date.now());
    if (!guard.isHealthy) {
      return { symbol, outcome: 'SKIPPED_STALE', decisionId: null, gateStatus: null, detail: guard.state().detail };
    }

    const targetSec = Math.floor(barOpenMs / 1000);
    const closedTimes = klines.filter((bar) => bar.closed).map((bar) => bar.time);
    if (!closedTimes.includes(targetSec)) {
      return {
        symbol,
        outcome: 'SKIPPED_NO_TARGET_BAR',
        decisionId: null,
        gateStatus: null,
        detail: `目标 K 线 ${targetSec} 不在已收盘序列中`,
      };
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

    const symbolFilters = filters.get(symbol);
    if (!symbolFilters) {
      return { symbol, outcome: 'ERROR', decisionId: null, gateStatus: null, detail: '缺少交易所过滤器' };
    }

    // 若该标的已有活跃意图：优先在 EXIT_PROTECTED 且开启移动止损时收紧止损；有持仓时不新开仓
    const symbolOpenIntents = ledger.openIntents(db).filter((intent) => intent.symbol === symbol);
    if (symbolOpenIntents.length > 0) {
      const protectedIntent = symbolOpenIntents.find((intent) => intent.state === 'EXIT_PROTECTED');
      if (protectedIntent && config.live.donchianTrend.trailingStopEnabled) {
        const direction: 'LONG' | 'SHORT' = protectedIntent.side === 'BUY' ? 'LONG' : 'SHORT';
        try {
          const [positions, premium] = await Promise.all([
            broker.getPositions(symbol),
            broker.getPremiumIndex(symbol).catch(() => null),
          ]);
          const pos = positions.find(
            (candidate) =>
              candidate.symbol === symbol &&
              Math.abs(candidate.positionAmt) > 0 &&
              (candidate.positionAmt > 0 ? 'LONG' : 'SHORT') === direction,
          );
          if (pos) {
            const markPrice = pos.markPrice > 0 ? pos.markPrice : (premium?.markPrice ?? 0);
            const intervalMs = config.live.scheduler.barIntervalMs;
            const entryTimeMs = Math.floor(protectedIntent.created_at_ms / intervalMs) * intervalMs;
            const ratchet = await ratchetTrailingStop({
              db,
              broker,
              intent: protectedIntent,
              candles4h: klines,
              entryTimeMs,
              closedBarTimeMs: barOpenMs,
              trailAtr: config.live.donchianTrend.trailAtr,
              markPrice,
              positionQty: Math.abs(pos.positionAmt),
              filters: symbolFilters,
              workingType: config.live.protection.workingType,
              traceId,
              nowMs: Date.now(),
              logger: log,
              alert,
            });
            if (ratchet.status === 'BREACHED_FLATTEN') {
              const flattened = await engine.flattenPosition({
                intentId: protectedIntent.id,
                symbol,
                direction,
                qty: Math.abs(pos.positionAmt),
                reason: 'STOP_LOSS',
                nowMs: Date.now(),
              });
              await state.refreshExchange(broker);
              void alert(
                'WARN',
                `移动止损穿透即平 ${symbol}`,
                `新止损 ${ratchet.nextStop} 已穿透标记价 ${markPrice}，flatten=${flattened}`,
              ).catch(() => {});
            } else if (ratchet.status === 'UPDATED') {
              await state.refreshExchange(broker);
            }
          }
        } catch (error) {
          log(`[trailing] ${symbol} 移动止损检查异常: ${(error as Error).message}`);
        }
      }
      return {
        symbol,
        outcome: 'SKIPPED_NO_PLAN',
        decisionId: null,
        gateStatus: null,
        detail: `已有活跃意图(${symbolOpenIntents.map((item) => item.state).join(',')})，跳过开仓`,
      };
    }

    const [book, premium] = await Promise.all([
      broker.getBookTicker(symbol),
      broker.getPremiumIndex(symbol),
    ]);
    const referencePrice =
      book.bidPrice > 0 && book.askPrice > 0 ? (book.bidPrice + book.askPrice) / 2 : premium.markPrice;

    const signal = evaluateDonchianTrendSignal({
      symbol,
      closedBarTimeMs: barOpenMs,
      candles4h: klines,
      referencePrice,
      params: {
        donchianN: config.live.donchianTrend.donchianN,
        slAtr: config.live.donchianTrend.slAtr,
        trailAtr: config.live.donchianTrend.trailAtr,
        htfFilter: config.live.donchianTrend.htfFilter,
      },
    });

    if (!signal.hasSignal) {
      return {
        symbol,
        outcome: 'SKIPPED_NO_PLAN',
        decisionId: null,
        gateStatus: null,
        detail: `DONCHIAN_${signal.reason}(htf=${signal.htfDirection},bars=${signal.barsUsed})`,
      };
    }

    if (isCoolingDown(db, `${symbol}:${signal.direction.toLowerCase()}`, barOpenMs)) {
      return {
        symbol,
        outcome: 'SKIPPED_NO_PLAN',
        decisionId: null,
        gateStatus: null,
        detail: `STOP_COOLDOWN(${signal.direction})`,
      };
    }

    const account = await equityForSizing();
    const todayRow = riskLedger.ensureDay(Date.now(), account.navEquityUsd);
    const recent = ledger.recentDecisions(db, 5).map((row) => ({
      symbol: row.symbol,
      action: row.ai_action,
      realizedOrCfPnlBps: row.net_pnl_bps,
      reasoningSummary: (row.ai_reasoning ?? row.reject_reason ?? '').slice(0, 80),
    }));

    const snapshot = buildDonchianSnapshot({
      symbolConfig,
      closedBarTimeMs: barOpenMs,
      candles: klines,
      signal,
      bestBid: book.bidPrice,
      bestAsk: book.askPrice,
      fundingRate8h: premium.fundingRate8h,
      promptVersion: config.ai.promptVersion,
      equityUsd: account.equityUsd,
      hasOpenPosition: ledger.countOpenPositions(db) > 0,
      dailyRealizedPnlUsd: todayRow.realized_pnl_usd,
      consecutiveLosses: todayRow.consecutive_losses,
      recentDecisions5: recent,
    });

    insertEngineEvent(db, {
      atMs: Date.now(),
      traceId,
      kind: 'FEATURE_READY',
      symbol,
      detail: {
        strategy: 'donchian_trend_4h',
        direction: signal.direction,
        upper: signal.upper,
        lower: signal.lower,
        htfDirection: signal.htfDirection,
        atr14: signal.atr14,
        barsUsed: signal.barsUsed,
      },
    });

    state.setPhase('DECIDING', symbol);
    const aiPolicy = config.live.aiPolicy;
    const aiOff = aiPolicy === 'OFF';
    const aiGrayZone = aiPolicy === 'GRAY_ZONE';
    // 仅 LEGACY + PLAN_FIRST 保留历史异步顾问回填；OFF 与 GRAY_ZONE 均禁止事后白烧 token。
    const advisory = aiPolicy === 'LEGACY' && config.live.decisionPolicy === 'PLAN_FIRST';
    let aiOutcome: Awaited<ReturnType<typeof deepseek.decide>> | null = null;
    let grayZoneRun: Awaited<ReturnType<typeof runGrayZoneGuard>> | null = null;
    if (aiGrayZone) {
      const targetBar = klines.find((bar) => bar.closed && bar.time === targetSec);
      grayZoneRun = await runGrayZoneGuard(
        {
          symbol,
          direction: signal.direction,
          entryPrice: referencePrice,
          stopLoss: signal.stopLoss,
          tp1: null,
          netRr: null,
          fundingRate8h: premium.fundingRate8h,
          regime: snapshot.workbenchSignals.regime,
          volatilityPercentile: snapshot.workbenchSignals.marketState.volatilityPercentile,
          priceVsCenter: snapshot.workbenchSignals.chanContext.priceVsCenter,
          adverseWickRatio: adverseWickRatioForBar(targetBar, signal.direction),
          hasDivergenceCandidate: false,
        },
        traceId,
      );
    } else if (!aiOff && !advisory) {
      insertEngineEvent(db, { atMs: Date.now(), traceId, kind: 'AI_CALL_STARTED', symbol });
      aiOutcome = await deepseek.decide(snapshot);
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

    const health = ledger.getHealth(db);
    let openPositions = 0;
    try {
      const positions = await broker.getPositions();
      openPositions = positions.filter((position) => Math.abs(position.positionAmt) > 0).length;
    } catch {
      openPositions = ledger.countOpenPositions(db);
    }
    const risk = riskLedger.snapshot(
      { equityUsd: account.navEquityUsd, unrealizedPnlUsd: account.unrealizedPnlUsd, openPositions },
      Date.now(),
    );

    const aiStubForGate: AiDecision = {
      action: signal.direction,
      confidence: 1,
      sizeMultiplier: 1,
      tpMode: 'TP1_FULL',
      riskFlags: [],
      reasoning: aiOff ? 'donchian_trend_4h (aiPolicy=OFF)' : 'PLAN_FIRST：AI 顾问并行评估中',
    };
    const aiForGate = grayZoneRun ? grayZoneRun.mapped.decision : (aiOutcome?.decision ?? aiStubForGate);
    const gatePolicy = grayZoneRun
      ? grayZoneRun.mapped.gatePolicy
      : aiOff
        ? 'PLAN_FIRST'
        : config.live.decisionPolicy;
    const effectiveSizeMultiplier = grayZoneRun
      ? grayZoneRun.mapped.decision.sizeMultiplier
      : aiOff || advisory
        ? 1
        : (aiOutcome?.decision.sizeMultiplier ?? 1);

    const verdict = evaluateGate({
      nowMs: Date.now(),
      planDirection: signal.direction,
      planEntryMid: signal.entryMid,
      planEntryLow: signal.entryMid,
      planEntryHigh: signal.entryMid,
      planStopLoss: signal.stopLoss,
      planTp1: signal.tp1,
      markPrice: referencePrice,
      roundTripCostPct: config.live.estimatedRoundTripCostPct,
      tickSize: symbolFilters.tickSize,
      atr14: signal.atr14,
      ai: aiForGate,
      aiFallback: grayZoneRun ? grayZoneRun.mapped.aiFallback : (aiOutcome?.usedFallback ?? false),
      policy: gatePolicy,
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
          sizeMultiplier: effectiveSizeMultiplier,
          markPrice: referencePrice,
          stopPrice,
          filters: symbolFilters,
        }),
    });

    const tpMode: ExecutionTpMode = 'TRAILING_ONLY';
    const inserted = ledger.insertDecision(db, {
      traceId,
      symbol,
      timeframe,
      closedBarTimeMs: barOpenMs,
      modelId: grayZoneRun
        ? grayZoneRun.modelId
        : aiOff
          ? 'strategy:donchian_trend_4h'
          : (aiOutcome?.modelId ?? deepseek.modelId),
      promptVersion: config.ai.promptVersion,
      latencyMs: grayZoneRun
        ? Math.round(grayZoneRun.latencyMs)
        : aiOutcome
          ? Math.round(aiOutcome.latencyMs)
          : 0,
      promptTokens: aiOutcome?.promptTokens ?? null,
      completionTokens: aiOutcome?.completionTokens ?? null,
      planDirection: signal.direction,
      planEntryMid: signal.entryMid,
      planStopLoss: signal.stopLoss,
      planTp1: signal.tp1,
      planTp2: null,
      inputSnapshotJson: JSON.stringify(snapshot),
      rawResponseText: grayZoneRun ? grayZoneRun.rawText : (aiOutcome?.rawText ?? null),
      aiAction: grayZoneRun
        ? grayZoneRun.mapped.decision.action
        : aiOff
          ? signal.direction
          : (aiOutcome?.decision.action ?? 'HOLD'),
      aiConfidence: grayZoneRun
        ? grayZoneRun.mapped.decision.confidence
        : aiOff
          ? 1
          : (aiOutcome?.decision.confidence ?? 0),
      aiSizeMultiplier: grayZoneRun
        ? grayZoneRun.mapped.decision.sizeMultiplier
        : aiOff
          ? 1
          : (aiOutcome?.decision.sizeMultiplier ?? 1),
      aiTpMode: tpMode,
      aiRiskFlagsJson: JSON.stringify(
        grayZoneRun ? grayZoneRun.mapped.decision.riskFlags : (aiOutcome?.decision.riskFlags ?? []),
      ),
      aiReasoning: grayZoneRun
        ? grayZoneRun.mapped.decision.reasoning
        : aiOff
          ? `donchian_trend_4h(N=${config.live.donchianTrend.donchianN}, htf=${signal.htfDirection})`
          : (aiOutcome?.decision.reasoning ?? 'PLAN_FIRST：AI 顾问并行评估中'),
      finalGateStatus: verdict.status,
      rejectReason: verdict.reason ? `${verdict.reason}: ${verdict.detail}` : null,
      createdAtMs: Date.now(),
    });

    if (grayZoneRun) {
      log(
        `[scan] ${symbol} donchian gray-zone=${grayZoneRun.evaluation.verdict.decision} called=${grayZoneRun.evaluation.aiCalled} triggers=${grayZoneRun.evaluation.check.triggers.join(',') || 'none'} gate=${verdict.status}${verdict.reason ? `(${verdict.reason})` : ''} decisionId=${inserted.id}`,
      );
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
        aiFailureCode: grayZoneRun ? grayZoneRun.mapped.failureCode : (aiOutcome?.failureCode ?? null),
      },
      Date.now(),
    );

    if (inserted.duplicate) {
      return {
        symbol,
        outcome: 'SKIPPED_DUPLICATE',
        decisionId: inserted.id,
        gateStatus: verdict.status,
        detail: '同一根 K 线的决策已存在（幂等）',
      };
    }

    if (verdict.status !== 'EXECUTED') {
      await alert(
        verdict.status === 'VETOED_BY_AI' ? 'INFO' : 'WARN',
        `${symbol} ${verdict.status}`,
        `${verdict.reason ?? ''} ${verdict.detail}`,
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
      return { symbol, outcome: 'ERROR', decisionId: inserted.id, gateStatus: verdict.status, detail: 'EXECUTED 但缺少算仓结果' };
    }

    if (advisory) {
      const decisionId = inserted.id;
      insertEngineEvent(db, { atMs: Date.now(), traceId, kind: 'AI_CALL_STARTED', symbol, decisionId });
      void deepseek
        .decide(snapshot)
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
          // 保留 TRAILING_ONLY 口径，防止重启对账时误补挂 TP1/TP2
          db.run('UPDATE ai_decisions SET ai_tp_mode = ? WHERE id = ?', ['TRAILING_ONLY', decisionId]);
          upsertDecisionAudit(db, { decisionId, traceId, aiFailureCode: out.failureCode }, Date.now());
        })
        .catch((error) => log(`[scan] ${symbol} AI 顾问回填失败: ${(error as Error).message}`));
    }

    state.setPhase('EXECUTING', symbol);
    const stopPrice = verdict.stopPrice ?? signal.stopLoss;
    const orderSubmitAtMs = Date.now();
    const outcome = await engine.execute({
      decisionId: inserted.id,
      symbol,
      direction: signal.direction,
      markPrice: referencePrice,
      qty: sizing.qty,
      stopPrice,
      tp1: signal.tp1,
      tp2: null,
      tpMode,
      filters: symbolFilters,
      riskUsd: sizing.riskUsd,
      barSec: Math.floor(barOpenMs / 1000),
    });

    log(`[scan] ${symbol} donchian execute=${outcome.status} ${outcome.detail}`);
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
    recordSingleStrategyOrderLog({
      traceId,
      decisionId: inserted.id,
      symbol,
      timeframe: '4h',
      higherTimeframe: symbolConfig.higherTimeframe,
      closedBarTimeMs: barOpenMs,
      strategyId: 'donchian_trend_4h',
      direction: signal.direction,
      reasoning: aiForGate.reasoning,
      planEntryMid: signal.entryMid,
      planEntryLow: signal.entryMid,
      planEntryHigh: signal.entryMid,
      planStopLoss: signal.stopLoss,
      planTp1: signal.tp1,
      planTp2: null,
      tpMode,
      markPrice: referencePrice,
      bestBid: book.bidPrice > 0 ? book.bidPrice : null,
      bestAsk: book.askPrice > 0 ? book.askPrice : null,
      fundingRate8h: premium.fundingRate8h,
      nextFundingTimeMs: premium.nextFundingTimeMs,
      indicators: {
        upper: signal.upper,
        lower: signal.lower,
        atr14: signal.atr14,
        htfDirection: signal.htfDirection,
        barsUsed: signal.barsUsed,
      },
      effectiveStrategyParams: { ...config.live.donchianTrend },
      equityUsd: account.equityUsd,
      unrealizedPnlUsd: account.unrealizedPnlUsd,
      risk: { ...risk },
      verdict,
      filters: symbolFilters,
      outcome,
      orderSubmitAtMs,
      klines4h: klines,
      triggerBar: klines.find((bar) => bar.closed && bar.time === targetSec),
    });
    await state.refreshExchange(broker);
    await alert(
      outcome.status === 'PROTECTED' ? 'INFO' : 'CRITICAL',
      `Donchian 下单 ${symbol} ${signal.direction}`,
      `${outcome.status} | qty=${outcome.filledQty} 入场=${outcome.avgEntryPrice} 止损=${stopPrice} SL单=${outcome.stopLossOrderId ?? '—'} mode=TRAILING_ONLY`,
    );
    return {
      symbol,
      outcome: outcome.status === 'PROTECTED' ? 'EXECUTED' : 'EXEC_FAILED',
      decisionId: inserted.id,
      gateStatus: verdict.status,
      detail: `${outcome.status}: ${outcome.detail}`,
    };
  }

  async function scanChanTrendC1Symbol(symbolConfig: SymbolConfig, barOpenMs: number): Promise<ScanResult> {
    const symbol = symbolConfig.symbol;
    const timeframe = symbolConfig.timeframe;
    const traceId = traceIdFor(symbol, timeframe, barOpenMs);
    state.setScanStarted(symbol);
    insertEngineEvent(db, {
      atMs: Date.now(),
      traceId,
      kind: 'SCAN_STARTED',
      symbol,
      detail: { barOpenMs, timeframe, strategy: 'chan_trend_c1_4h' },
    });

    const fetchLimit = Math.max(420, config.live.analysisWindowBars);
    let klines: Kline[];
    try {
      klines = await broker.getKlines(symbol, timeframe, fetchLimit);
    } catch (error) {
      guard.recordError(`getKlines(${symbol}) 失败: ${(error as Error).message}`);
      return {
        symbol,
        outcome: 'SKIPPED_STALE',
        decisionId: null,
        gateStatus: null,
        detail: `行情拉取失败: ${(error as Error).message}`,
      };
    }
    guard.recordSuccess(latestClosedBarMs(klines), Date.now());
    state.touchMarket();
    ledger.updateHealth(db, { feedStatus: guard.state().status }, Date.now());
    if (!guard.isHealthy) {
      return { symbol, outcome: 'SKIPPED_STALE', decisionId: null, gateStatus: null, detail: guard.state().detail };
    }

    const targetSec = Math.floor(barOpenMs / 1000);
    const closedTimes = klines.filter((bar) => bar.closed).map((bar) => bar.time);
    if (!closedTimes.includes(targetSec)) {
      return {
        symbol,
        outcome: 'SKIPPED_NO_TARGET_BAR',
        decisionId: null,
        gateStatus: null,
        detail: `目标 K 线 ${targetSec} 不在已收盘序列中`,
      };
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

    const symbolFilters = filters.get(symbol);
    if (!symbolFilters) {
      return { symbol, outcome: 'ERROR', decisionId: null, gateStatus: null, detail: '缺少交易所过滤器' };
    }

    const c1Params = config.live.chanTrendC1;

    // 已有活跃意图：优先执行 C1 持仓动态管理（半通道市价离场 / 3R笔背驰50%锁利减仓 / 新笔中枢或非对称止损收紧）
    const symbolOpenIntents = ledger.openIntents(db).filter((intent) => intent.symbol === symbol);
    if (symbolOpenIntents.length > 0) {
      const protectedIntent = symbolOpenIntents.find((intent) => intent.state === 'EXIT_PROTECTED');
      if (protectedIntent) {
        const direction: 'LONG' | 'SHORT' = protectedIntent.side === 'BUY' ? 'LONG' : 'SHORT';
        try {
          const [positions, premium] = await Promise.all([
            broker.getPositions(symbol),
            broker.getPremiumIndex(symbol).catch(() => null),
          ]);
          const pos = positions.find(
            (candidate) =>
              candidate.symbol === symbol &&
              Math.abs(candidate.positionAmt) > 0 &&
              (candidate.positionAmt > 0 ? 'LONG' : 'SHORT') === direction,
          );
          if (pos) {
            const markPrice = pos.markPrice > 0 ? pos.markPrice : (premium?.markPrice ?? 0);
            const posQty = Math.abs(pos.positionAmt);
            const intervalMs = config.live.scheduler.barIntervalMs;
            const entryTimeMs = Math.floor(protectedIntent.created_at_ms / intervalMs) * intervalMs;
            const entryPrice = protectedIntent.avg_entry_price ?? pos.entryPrice ?? protectedIntent.planned_entry;
            const initialStop = protectedIntent.initial_stop ?? protectedIntent.planned_stop;
            const decision = evaluateChanTrendC1Position({
              direction,
              entryPrice,
              initialStop,
              currentStop: protectedIntent.planned_stop,
              entryTimeMs,
              closedBarTimeMs: barOpenMs,
              candles4h: klines,
              divergenceTrimDone: Number(protectedIntent.divergence_trim_done ?? 0) === 1,
              params: c1Params,
            });

            if (decision.action === 'EXIT_MARKET') {
              insertEngineEvent(db, {
                atMs: Date.now(),
                traceId,
                kind: 'DONCHIAN_HALF_EXIT',
                symbol,
                decisionId: protectedIntent.decision_id,
                intentId: protectedIntent.id,
                detail: {
                  direction,
                  halfLow: decision.halfLow,
                  bestUnrealizedR: decision.bestUnrealizedR,
                  detail: decision.detail,
                },
              });
              const flattened = await engine.flattenPosition({
                intentId: protectedIntent.id,
                symbol,
                direction,
                qty: posQty,
                reason: 'DONCHIAN_HALF',
                nowMs: Date.now(),
              });
              await state.refreshExchange(broker);
              log(`[c1] ${symbol} 多头半通道离场 flattened=${flattened} (${decision.detail})`);
            } else if (decision.action === 'PARTIAL_TRIM_AND_TIGHTEN') {
              const trim = await engine.executePartialTrim({
                intentId: protectedIntent.id,
                symbol,
                direction,
                positionQty: posQty,
                fraction: decision.trimFraction ?? c1Params.divergenceTrimFraction,
                markPrice,
                filters: symbolFilters,
                reason: 'stroke_divergence_3r_trim',
                traceId,
                nowMs: Date.now(),
              });
              insertEngineEvent(db, {
                atMs: Date.now(),
                traceId,
                kind:
                  trim.status === 'TRIMMED'
                    ? 'PARTIAL_TRIM_EXECUTED'
                    : trim.status === 'FALLBACK_TIGHTEN_ONLY'
                      ? 'PARTIAL_TRIM_FALLBACK_TIGHTEN'
                      : 'PARTIAL_TRIM_SKIPPED',
                symbol,
                decisionId: protectedIntent.decision_id,
                intentId: protectedIntent.id,
                detail: {
                  status: trim.status,
                  trimmedQty: trim.trimmedQty,
                  remainingQty: trim.remainingQty,
                  avgFillPrice: trim.avgFillPrice,
                  bestUnrealizedR: decision.bestUnrealizedR,
                  divergence: decision.divergence,
                  detail: trim.detail,
                },
              });
              if (trim.status === 'TRIMMED' || trim.status === 'FALLBACK_TIGHTEN_ONLY') {
                const refreshedIntent = ledger.getIntent(db, protectedIntent.id) ?? protectedIntent;
                const remainingQty = trim.remainingQty > 0 ? trim.remainingQty : posQty;
                const stopRes = await applyProtectiveStopUpdate({
                  db,
                  broker,
                  intent: refreshedIntent,
                  candidateStop: decision.nextStop,
                  stopDriver: decision.stopDriver ?? 'POST_TRIM_TRAIL_1_8',
                  allowSamePriceResize: trim.status === 'TRIMMED',
                  extremePrice: decision.extremePrice,
                  atr14: decision.atr14,
                  markPrice,
                  positionQty: remainingQty,
                  filters: symbolFilters,
                  workingType: config.live.protection.workingType,
                  traceId,
                  nowMs: Date.now(),
                  logger: log,
                  alert,
                });
                if (stopRes.status === 'BREACHED_FLATTEN') {
                  const flattened = await engine.flattenPosition({
                    intentId: refreshedIntent.id,
                    symbol,
                    direction,
                    qty: remainingQty,
                    reason: 'STOP_LOSS',
                    nowMs: Date.now(),
                  });
                  log(`[c1] ${symbol} 3R 减仓后剩余止损穿透即平 flattened=${flattened}`);
                }
                await state.refreshExchange(broker);
                await alert(
                  'INFO',
                  `3R笔背驰锁利 ${symbol}`,
                  `${trim.status} | ${trim.detail} | 新止损=${decision.nextStop.toFixed(4)} (${decision.stopDriver ?? 'POST_TRIM_TRAIL_1_8'}) | stop=${stopRes.status}`,
                );
              }
            } else if (decision.action === 'TIGHTEN_STOP' && decision.stopChanged) {
              const ratchet = await applyProtectiveStopUpdate({
                db,
                broker,
                intent: protectedIntent,
                candidateStop: decision.nextStop,
                stopDriver: decision.stopDriver,
                extremePrice: decision.extremePrice,
                atr14: decision.atr14,
                markPrice,
                positionQty: posQty,
                filters: symbolFilters,
                workingType: config.live.protection.workingType,
                traceId,
                nowMs: Date.now(),
                logger: log,
                alert,
              });
              if (ratchet.status === 'BREACHED_FLATTEN') {
                const flattened = await engine.flattenPosition({
                  intentId: protectedIntent.id,
                  symbol,
                  direction,
                  qty: posQty,
                  reason: 'STOP_LOSS',
                  nowMs: Date.now(),
                });
                await state.refreshExchange(broker);
                void alert(
                  'WARN',
                  `C1 保护止损穿透即平 ${symbol}`,
                  `新止损 ${ratchet.nextStop} 已穿透标记价 ${markPrice}，flatten=${flattened}`,
                ).catch(() => {});
              } else if (ratchet.status === 'UPDATED') {
                await state.refreshExchange(broker);
              }
            }
          }
        } catch (error) {
          log(`[c1] ${symbol} 持仓管理异常: ${(error as Error).message}`);
        }
      }
      return {
        symbol,
        outcome: 'SKIPPED_NO_PLAN',
        decisionId: null,
        gateStatus: null,
        detail: `已有活跃意图(${symbolOpenIntents.map((item) => item.state).join(',')})，已完成 C1 持仓管理`,
      };
    }

    const [book, premium] = await Promise.all([
      broker.getBookTicker(symbol),
      broker.getPremiumIndex(symbol),
    ]);
    const referencePrice =
      book.bidPrice > 0 && book.askPrice > 0 ? (book.bidPrice + book.askPrice) / 2 : premium.markPrice;

    const signal = evaluateChanTrendC1Signal({
      symbol,
      closedBarTimeMs: barOpenMs,
      candles4h: klines,
      referencePrice,
      params: c1Params,
    });

    if (!signal.hasSignal) {
      return {
        symbol,
        outcome: 'SKIPPED_NO_PLAN',
        decisionId: null,
        gateStatus: null,
        detail: `C1_${signal.reason}(htf=${signal.htfDirection},bars=${signal.barsUsed})`,
      };
    }

    if (isCoolingDown(db, `${symbol}:${signal.direction.toLowerCase()}`, barOpenMs)) {
      return {
        symbol,
        outcome: 'SKIPPED_NO_PLAN',
        decisionId: null,
        gateStatus: null,
        detail: `STOP_COOLDOWN(${signal.direction})`,
      };
    }

    const account = await equityForSizing();
    const todayRow = riskLedger.ensureDay(Date.now(), account.navEquityUsd);
    const recent = ledger.recentDecisions(db, 5).map((row) => ({
      symbol: row.symbol,
      action: row.ai_action,
      realizedOrCfPnlBps: row.net_pnl_bps,
      reasoningSummary: (row.ai_reasoning ?? row.reject_reason ?? '').slice(0, 80),
    }));

    const baseSnapshot = buildDonchianSnapshot({
      symbolConfig,
      closedBarTimeMs: barOpenMs,
      candles: klines,
      signal: signal as ChanTrendC1SignalMatch as unknown as DonchianSignalMatch,
      bestBid: book.bidPrice,
      bestAsk: book.askPrice,
      fundingRate8h: premium.fundingRate8h,
      promptVersion: config.ai.promptVersion,
      equityUsd: account.equityUsd,
      hasOpenPosition: ledger.countOpenPositions(db) > 0,
      dailyRealizedPnlUsd: todayRow.realized_pnl_usd,
      consecutiveLosses: todayRow.consecutive_losses,
      recentDecisions5: recent,
    });
    const snapshot = {
      ...baseSnapshot,
      workbenchSignals: {
        ...baseSnapshot.workbenchSignals,
        toolDecision: {
          direction: signal.direction.toLowerCase(),
          state: 'TRIGGERED',
          biasLabel: `chan_trend_c1_4h:${signal.direction}`,
        },
        chanContext: {
          ...baseSnapshot.workbenchSignals.chanContext,
          activeCenterHigh: signal.dualCenter.latestStrokeCenter?.high ?? signal.upper,
          activeCenterLow: signal.dualCenter.latestStrokeCenter?.low ?? signal.lower,
          priceVsCenter: signal.dualCenter.priceVsStrokeCenter,
          priceVsSegmentCenter: signal.dualCenter.priceVsSegmentCenter,
          outsideBothCenters:
            signal.direction === 'LONG' ? signal.dualCenter.outsideBothForLong : signal.dualCenter.outsideBothForShort,
        },
        tradePlan: {
          ...baseSnapshot.workbenchSignals.tradePlan,
          setupType: 'CHAN_TREND_C1_4H',
          triggerRule: 'DONCHIAN45_DUAL_CENTER_1D_EMA',
        },
      },
      donchianTrend: {
        ...baseSnapshot.donchianTrend,
        strategy: 'chan_trend_c1_4h',
        donchianN: c1Params.donchianN,
        halfLow: signal.halfLow,
        halfHigh: signal.halfHigh,
        priceVsStrokeCenter: signal.dualCenter.priceVsStrokeCenter,
        priceVsSegmentCenter: signal.dualCenter.priceVsSegmentCenter,
        divergence: signal.divergence,
      },
    };

    insertEngineEvent(db, {
      atMs: Date.now(),
      traceId,
      kind: 'FEATURE_READY',
      symbol,
      detail: {
        strategy: 'chan_trend_c1_4h',
        direction: signal.direction,
        upper: signal.upper,
        lower: signal.lower,
        halfLow: signal.halfLow,
        htfDirection: signal.htfDirection,
        priceVsStrokeCenter: signal.dualCenter.priceVsStrokeCenter,
        priceVsSegmentCenter: signal.dualCenter.priceVsSegmentCenter,
        atr14: signal.atr14,
        barsUsed: signal.barsUsed,
      },
    });

    state.setPhase('DECIDING', symbol);
    const aiPolicy = config.live.aiPolicy;
    const aiOff = aiPolicy === 'OFF';
    const aiGrayZone = aiPolicy === 'GRAY_ZONE';
    let grayZoneRun: Awaited<ReturnType<typeof runGrayZoneGuard>> | null = null;
    if (aiGrayZone) {
      const targetBar = klines.find((bar) => bar.closed && bar.time === targetSec);
      grayZoneRun = await runGrayZoneGuard(
        {
          symbol,
          direction: signal.direction,
          entryPrice: referencePrice,
          stopLoss: signal.stopLoss,
          tp1: null,
          netRr: null,
          fundingRate8h: premium.fundingRate8h,
          regime: snapshot.workbenchSignals.regime,
          volatilityPercentile: null,
          priceVsCenter: signal.dualCenter.priceVsStrokeCenter,
          adverseWickRatio: adverseWickRatioForBar(targetBar, signal.direction),
          hasDivergenceCandidate: signal.divergence !== null,
        },
        traceId,
      );
    }

    const health = ledger.getHealth(db);
    let openPositions = 0;
    try {
      const positions = await broker.getPositions();
      openPositions = positions.filter((position) => Math.abs(position.positionAmt) > 0).length;
    } catch {
      openPositions = ledger.countOpenPositions(db);
    }
    const risk = riskLedger.snapshot(
      { equityUsd: account.navEquityUsd, unrealizedPnlUsd: account.unrealizedPnlUsd, openPositions },
      Date.now(),
    );

    const aiForGate: AiDecision = grayZoneRun
      ? grayZoneRun.mapped.decision
      : {
          action: signal.direction,
          confidence: 1,
          sizeMultiplier: 1,
          tpMode: 'TP1_FULL',
          riskFlags: [],
          reasoning: `chan_trend_c1_4h(N=${c1Params.donchianN}, htf=${signal.htfDirection}, center=OUTSIDE_BOTH)`,
        };
    const gatePolicy = grayZoneRun ? grayZoneRun.mapped.gatePolicy : 'PLAN_FIRST';
    const effectiveSizeMultiplier = grayZoneRun ? grayZoneRun.mapped.decision.sizeMultiplier : 1;

    const verdict = evaluateGate({
      nowMs: Date.now(),
      planDirection: signal.direction,
      planEntryMid: signal.entryMid,
      planEntryLow: signal.entryMid,
      planEntryHigh: signal.entryMid,
      planStopLoss: signal.stopLoss,
      planTp1: signal.tp1,
      markPrice: referencePrice,
      roundTripCostPct: config.live.estimatedRoundTripCostPct,
      tickSize: symbolFilters.tickSize,
      atr14: signal.atr14,
      ai: aiForGate,
      aiFallback: grayZoneRun ? grayZoneRun.mapped.aiFallback : false,
      policy: gatePolicy,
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
          sizeMultiplier: effectiveSizeMultiplier,
          markPrice: referencePrice,
          stopPrice,
          filters: symbolFilters,
        }),
    });

    const tpMode: ExecutionTpMode = 'TRAILING_ONLY';
    const inserted = ledger.insertDecision(db, {
      traceId,
      symbol,
      timeframe,
      closedBarTimeMs: barOpenMs,
      modelId: grayZoneRun ? grayZoneRun.modelId : aiOff ? 'strategy:chan_trend_c1_4h' : 'strategy:chan_trend_c1_4h',
      promptVersion: config.ai.promptVersion,
      latencyMs: grayZoneRun ? Math.round(grayZoneRun.latencyMs) : 0,
      promptTokens: null,
      completionTokens: null,
      planDirection: signal.direction,
      planEntryMid: signal.entryMid,
      planStopLoss: signal.stopLoss,
      planTp1: signal.tp1,
      planTp2: null,
      inputSnapshotJson: JSON.stringify(snapshot),
      rawResponseText: grayZoneRun ? grayZoneRun.rawText : null,
      aiAction: aiForGate.action,
      aiConfidence: aiForGate.confidence,
      aiSizeMultiplier: aiForGate.sizeMultiplier,
      aiTpMode: tpMode,
      aiRiskFlagsJson: JSON.stringify(aiForGate.riskFlags),
      aiReasoning: aiForGate.reasoning,
      finalGateStatus: verdict.status,
      rejectReason: verdict.reason ? `${verdict.reason}: ${verdict.detail}` : null,
      createdAtMs: Date.now(),
    });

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
        aiFailureCode: grayZoneRun ? grayZoneRun.mapped.failureCode : null,
      },
      Date.now(),
    );

    if (inserted.duplicate) {
      return {
        symbol,
        outcome: 'SKIPPED_DUPLICATE',
        decisionId: inserted.id,
        gateStatus: verdict.status,
        detail: '同一根 K 线的决策已存在（幂等）',
      };
    }
    if (verdict.status !== 'EXECUTED') {
      await alert(
        verdict.status === 'VETOED_BY_AI' ? 'INFO' : 'WARN',
        `${symbol} ${verdict.status}`,
        `${verdict.reason ?? ''} ${verdict.detail}`,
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
      return { symbol, outcome: 'ERROR', decisionId: inserted.id, gateStatus: verdict.status, detail: 'EXECUTED 但缺少算仓结果' };
    }

    state.setPhase('EXECUTING', symbol);
    const stopPrice = verdict.stopPrice ?? signal.stopLoss;
    const orderSubmitAtMs = Date.now();
    const outcome = await engine.execute({
      decisionId: inserted.id,
      symbol,
      direction: signal.direction,
      markPrice: referencePrice,
      qty: sizing.qty,
      stopPrice,
      tp1: signal.tp1,
      tp2: null,
      tpMode,
      filters: symbolFilters,
      riskUsd: sizing.riskUsd,
      barSec: Math.floor(barOpenMs / 1000),
    });

    log(`[scan] ${symbol} chan_trend_c1 execute=${outcome.status} ${outcome.detail}`);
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
    recordSingleStrategyOrderLog({
      traceId,
      decisionId: inserted.id,
      symbol,
      timeframe: '4h',
      higherTimeframe: symbolConfig.higherTimeframe,
      closedBarTimeMs: barOpenMs,
      strategyId: 'chan_trend_c1_4h',
      direction: signal.direction,
      reasoning: aiForGate.reasoning,
      planEntryMid: signal.entryMid,
      planEntryLow: signal.entryMid,
      planEntryHigh: signal.entryMid,
      planStopLoss: signal.stopLoss,
      planTp1: signal.tp1,
      planTp2: null,
      tpMode,
      markPrice: referencePrice,
      bestBid: book.bidPrice > 0 ? book.bidPrice : null,
      bestAsk: book.askPrice > 0 ? book.askPrice : null,
      fundingRate8h: premium.fundingRate8h,
      nextFundingTimeMs: premium.nextFundingTimeMs,
      indicators: {
        upper: signal.upper,
        lower: signal.lower,
        halfLow: signal.halfLow,
        halfHigh: signal.halfHigh,
        atr14: signal.atr14,
        htfDirection: signal.htfDirection,
        dualCenter: signal.dualCenter,
        divergence: signal.divergence,
        barsUsed: signal.barsUsed,
      },
      effectiveStrategyParams: { ...config.live.chanTrendC1 },
      equityUsd: account.equityUsd,
      unrealizedPnlUsd: account.unrealizedPnlUsd,
      risk: { ...risk },
      verdict,
      filters: symbolFilters,
      outcome,
      orderSubmitAtMs,
      klines4h: klines,
      triggerBar: klines.find((bar) => bar.closed && bar.time === targetSec),
    });
    await state.refreshExchange(broker);
    await alert(
      outcome.status === 'PROTECTED' ? 'INFO' : 'CRITICAL',
      `C1 缠论趋势下单 ${symbol} ${signal.direction}`,
      `${outcome.status} | qty=${outcome.filledQty} 入场=${outcome.avgEntryPrice} 止损=${stopPrice} SL单=${outcome.stopLossOrderId ?? '—'} mode=TRAILING_ONLY`,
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
  // 注入交易所对齐时钟：避免本机时钟偏快抢跑（提前扫描导致最新 K 线尚未闭合）
  const exchangeNowMs = () => Date.now() + (broker.currentTimeOffsetMs ?? 0);
  const scheduler = new BarScheduler({
    barIntervalMs: config.live.scheduler.barIntervalMs,
    entryOffsetMs: config.live.scheduler.entryOffsetMs,
    catchUpMaxBars: config.live.scheduler.catchUpMaxBars,
    now: exchangeNowMs,
    onTick: async (tick) => {
      const latest = expectedLatestClosedBarOpenMs(exchangeNowMs(), config.live.scheduler.barIntervalMs);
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

  // 2026-12-05 实盘故障修复：两个 60s 周期任务都必须单飞。
  // 链路抖动时一次对账可因 10s 超时 × 重试远超 60s，setInterval 会把下一轮叠上来形成雪崩；
  // 熔断巡检与对账也会互相抢带宽。重叠轮次直接跳过，不做排队。
  const riskTickGuard = new PeriodicGuard('宽池熔断巡检', log);
  const reconcileTickGuard = new PeriodicGuard('周期对账', log);

  const reconcileTimer = setInterval(() => {
    void (async () => {
      // 宽池：先在锁外做 22% 熔断检测与 risk_generation 同步抢占，保证 +4min 错峰延迟或
      // 批次执行期间也能立即作废在途普通调仓；真正全平仍在对账锁内串行执行。
      if (isWide && wideRunner) {
        await riskTickGuard.run(async () => {
          try {
            await wideRunner.evaluatePeriodicSafety(Date.now(), { processFlattenJobs: false });
          } catch (error) {
            log(`[reconcile] 锁外宽池熔断检测异常: ${(error as Error).message}`);
          }
        });
      }
      await reconcileTickGuard.run(async () => {
      await operationLock.run(async () => {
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
            const probe = await broker.getKlines(probeSymbol, probeInterval, 3);
            guard.recordSuccess(latestClosedBarMs(probe), Date.now());
            state.touchMarket();
          } catch (error) {
            guard.recordError(`周期探针失败: ${(error as Error).message}`);
          }
        }
        ledger.updateHealth(db, { feedStatus: guard.state().status }, Date.now());
        if (isWide && wideRunner) {
          await wideRunner.processPendingFlattenJobs(Date.now());
        }
        const snapshot = await state.captureExchange(broker);
        const report = await reconciler.runCycle('periodic', snapshot);
        state.recordReconcile(report, 'periodic');
        log(`[reconcile] periodic clean=${report.clean} blocking=${report.blocking}`);
      } catch (error) {
        log(`[reconcile] periodic 异常: ${(error as Error).message}`);
      } finally {
        state.markIdle();
        state.touchLoop();
      }
      });
      });
    })();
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

  let dailyReviewTimer: ReturnType<typeof setInterval> | null = null;
  let dailyReviewRunning = false;

  const shutdown = async (reason: string): Promise<void> => {
    log(`[shutdown] 收到 ${reason}，开始优雅退出`);
    scheduler.stop();
    feed.stop();
    clearInterval(reconcileTimer);
    clearInterval(counterfactualTimer);
    clearInterval(clockSyncTimer);
    clearInterval(auditPruneTimer);
    if (dailyReviewTimer) clearInterval(dailyReviewTimer);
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
    wideEmergency: wideEmergency ?? undefined,
    archetypeRegistry,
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

  if (config.live.strategy === 'multi_strategy') {
    void (async () => {
      await warmupArchetypeRegistry({
        config,
        db,
        broker,
        symbols,
        registry: archetypeRegistry,
        log,
      });
      const todayUtc = new Date().toISOString().slice(0, 10);
      if (!getDailyArchetypeReview(db, todayUtc)) {
        try {
          await runDailyArchetypeReview({
            config,
            db,
            broker,
            symbols,
            registry: archetypeRegistry,
            triggerSource: 'BOOT_INIT',
            log,
            skipFetch: true,
          });
        } catch (error) {
          log(`[daily-review] 启动首日巡检落库失败: ${(error as Error).message}`);
        }
      }
    })();

    // 每日 UTC 00:05（北京时间 08:05 日线收盘后）定时刷新 180d 性格分型并写入每日巡检日志
    dailyReviewTimer = setInterval(() => {
      if (dailyReviewRunning) return;
      const now = new Date();
      if (now.getUTCHours() === 0 && now.getUTCMinutes() < 5) return;
      const todayUtc = now.toISOString().slice(0, 10);
      const existing = getDailyArchetypeReview(db, todayUtc);
      if (existing && existing.triggerSource === 'SCHEDULED_DAILY') return;
      // 当天还未做过定时巡检（例如刚过 UTC 00:05）则立即执行一次并持久化
      if (existing && now.getUTCHours() > 0) return;
      dailyReviewRunning = true;
      void runDailyArchetypeReview({
        config,
        db,
        broker,
        symbols,
        registry: archetypeRegistry,
        triggerSource: 'SCHEDULED_DAILY',
        log,
      })
        .catch((error) => log(`[daily-review] 每日定时巡检失败: ${(error as Error).message}`))
        .finally(() => {
          dailyReviewRunning = false;
        });
    }, 60_000);
  }

  // 运维/混沌测试用：启动后 N 毫秒立刻对最新已收盘 K 线跑一次扫描（0 = 关闭）。
  // 生产环境不设置该变量，扫描完全由「收线 + 5s」调度驱动。
  const scanOnStartMs = Number(process.env.TRADE_ENGINE_SCAN_ON_START_MS ?? '0');
  if (scanOnStartMs > 0) {
    const targetBar = expectedLatestClosedBarOpenMs(Date.now(), config.live.scheduler.barIntervalMs);
    setTimeout(() => {
      void (async () => {
        // 混沌/验机专用：必须等行情源真正 HEALTHY 再扫描。
        // 否则守护进程可能在 WS 就绪前扫描，行情被判 stale 而整轮跳过（SKIPPED_STALE），
        // 导致 C1 这类「发包后强杀」用例间歇性拿不到入场单——这是测试启动时序抖动，不是引擎故障。
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          const status = ledger.getHealth(db)?.feedStatus;
          if (status === 'HEALTHY') break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        log(`[scan] 启动扫描触发 TRADE_ENGINE_SCAN_ON_START_MS=${scanOnStartMs} bar=${new Date(targetBar).toISOString()}`);
        await scanOnce(targetBar, 'startup');
      })();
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

