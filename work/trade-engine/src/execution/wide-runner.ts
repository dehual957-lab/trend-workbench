/**
 * 宽池 PORT_B / TSMOM_ENSEMBLE 主流程编排器（Wave 3）。
 *
 * 端到端串联：
 *   1. 读取账户实时权益 → 记录 4h MTM 收益率至 portfolio_vol_state（续算 rv_20d）；
 *   2. 评估三道宽池风控红线（22% 终极硬熔断、5% 当日禁开新仓、连续 2 批均滑点 >22bps 停开新仓）；
 *   3. 22% 触发立即走 WideEmergencyFlattener（递增 risk_generation + 持久化重试全平至归零后才撤保护单）；
 *   4. 判定 12h/24h/48h 调仓周期 → WideUniverseScanner 刷新 220 币动态选币池与 >=95% 完整率门禁；
 *   5. computeWidePortfolioStep + 单窗 rv_20d Vol-Target 缩放 + 退市清零 + 逐仓 1× 按需初始化；
 *   6. NetRebalancer 执行 +4min 错峰、15s Post-Only(GTX) 追单、三阶段净额调仓与 25% 灾难止损单活状态机；
 *   7. 持久化双腿权重快照至 engine_events（重启无损续跑）。
 */
import type { Db } from '../db/client.ts';
import type { BrokerAdapter } from '../brokers/types.ts';
import type { LiveConfigFile, WidePortfolioConfig } from '../config.ts';
import { insertEngineEvent, systemTraceId } from '../db/audit.ts';
import * as ledger from '../db/ledger.ts';
import { WidePortfolioLedger } from '../db/wide-ledger.ts';
import { evaluateWidePortfolioRisk, type RiskLedger, type WidePortfolioRiskVerdict } from '../risk/guard.ts';
import { WideUniverseScanner } from '../scanner/wide-universe.ts';
import {
  capWeightsToMaxPositions,
  computeCausalVolScale,
  computeWidePortfolioStep,
  type WidePortfolioParams,
} from '../strategy/wide-portfolio-b.ts';
import { NetRebalancer, type RebalanceBatchResult } from './net-rebalancer.ts';
import { WideEmergencyFlattener } from './wide-emergency.ts';
import { WideFundingSynchronizer } from './wide-funding.ts';

const FOUR_HOURS_MS = 14_400_000;
const WEIGHTS_SNAPSHOT_KIND = 'WIDE_WEIGHTS_SNAPSHOT';
/** 非持仓候选的逐仓/杠杆校验缓存时长；持仓币不受此缓存保护，每根调仓 bar 强制复检。 */
const CONFIGURED_SYMBOL_TTL_MS = 6 * 3_600_000;
/** 单根 4h 组合收益超过该阈值即视为出入金/规格变更，不计入波动率。 */
const MAX_SINGLE_BAR_RETURN = 0.35;

/**
 * 22% 熔断巡检连续读账户失败达到该次数时升级告警。
 * 2026-12-05 实盘：链路间歇 stall 期间该巡检连续失败 23 次，此前只打日志，
 * 导致「熔断与日亏闸门实际未评估」这件事无人知晓。到阈值告警一次，恢复时记录。
 */
export const RISK_READ_FAILURE_ALERT_THRESHOLD = 3;

/**
 * P0-F：计算单根 4h 组合收益率。
 *
 * 只有「紧邻上一根」且「未超出入金/规格变更阈值」时才返回真实收益；
 * 其余情况返回 0 并给出原因，避免把停机缺口或入金当成市场波动污染 rv_20d。
 */
export function computeVolBarReturn(params: {
  prevBarCloseMs?: number;
  prevEquityUsd?: number;
  barCloseMs: number;
  equityUsd: number;
  maxAbsReturn?: number;
}): { barRet: number; reason: 'OK' | 'NO_BASELINE' | 'GAP' | 'NON_MTM_FLOW' } {
  const { prevBarCloseMs, prevEquityUsd, barCloseMs, equityUsd } = params;
  const maxAbs = params.maxAbsReturn ?? MAX_SINGLE_BAR_RETURN;
  if (
    prevBarCloseMs === undefined ||
    prevEquityUsd === undefined ||
    !(prevEquityUsd > 0) ||
    !Number.isFinite(equityUsd)
  ) {
    return { barRet: 0, reason: 'NO_BASELINE' };
  }
  if (prevBarCloseMs !== barCloseMs - FOUR_HOURS_MS) {
    return { barRet: 0, reason: 'GAP' };
  }
  const rawRet = (equityUsd - prevEquityUsd) / prevEquityUsd;
  if (Math.abs(rawRet) > maxAbs) return { barRet: 0, reason: 'NON_MTM_FLOW' };
  return { barRet: rawRet, reason: 'OK' };
}

export interface VolBarUnscaleResult {
  /** 还原后的无缩放收益；非有限或超限时置 0。 */
  unscaledBarRet: number;
  /** 是否因非有限或超过单根上限被拒（按 0 计入）。 */
  rejected: boolean;
}

/**
 * √k 标定修复：用「该根 bar 实际生效的缩放」把已缩放组合收益还原。
 *
 * 关键：appliedScale 必须来自上一根 bar 持久化的真实生效值（vol_scale_known=1），
 * 不能现场重算——调度 stall 造成 bar 缺口、或触到 0.25 地板时，重算值会与真实值分叉，
 * 形成风险控制绕过。校验上限作用在「入库值」上，避免还原后的极端值污染 rv。
 */
export function unscaleVolBarReturn(params: {
  appliedScale: number;
  rawBarRet: number;
  maxAbsReturn?: number;
}): VolBarUnscaleResult {
  const maxAbs = params.maxAbsReturn ?? MAX_SINGLE_BAR_RETURN;
  const scale = params.appliedScale;
  if (!Number.isFinite(scale) || scale <= 0 || !Number.isFinite(params.rawBarRet)) {
    return { unscaledBarRet: 0, rejected: true };
  }
  const unscaled = params.rawBarRet / scale;
  if (!Number.isFinite(unscaled) || Math.abs(unscaled) > maxAbs) {
    return { unscaledBarRet: 0, rejected: true };
  }
  return { unscaledBarRet: unscaled, rejected: false };
}

/**
 * 幽灵槽位修复：只保留「批次结束后真实 OPEN」的标的。
 *
 * 目标权重里未成交（skipMin / 点差 / 保证金不足）又没有持仓的币，若继续写入
 * previousLegAWeights，下一轮会拿到 `-|score|-10` 的保留优先级，白占一个槽并挤掉
 * 可成交的新候选。
 */
export function retainOpenLegWeights(
  weights: Readonly<Record<string, number>>,
  openSymbols: ReadonlySet<string>,
): Record<string, number> {
  const next: Record<string, number> = {};
  for (const [symbol, weight] of Object.entries(weights)) {
    if (openSymbols.has(symbol)) next[symbol] = weight;
  }
  return next;
}

export interface WideRunnerDeps {
  db: Db;
  broker: BrokerAdapter;
  liveConfig: LiveConfigFile;
  wideConfig: WidePortfolioConfig;
  portfolioId: string;
  wideLedger: WidePortfolioLedger;
  riskLedger: RiskLedger;
  universeScanner: WideUniverseScanner;
  rebalancer: NetRebalancer;
  emergencyFlattener: WideEmergencyFlattener;
  clock?: () => number;
  logger?: (line: string) => void;
  alert?: (level: 'INFO' | 'WARN' | 'CRITICAL', title: string, detail: string) => void | Promise<void>;
  onExchangeRefresh?: () => Promise<void>;
}

export interface WideBarRunResult {
  status:
    | 'REBALANCED'
    | 'HOLD_NON_REBALANCE_BAR'
    | 'EMERGENCY_KILLED'
    | 'HALTED_KILLED'
    | 'HALTED_PAUSED'
    | 'HALTED_DIRTY'
    | 'SKIPPED_UNIVERSE_STALE'
    | 'ABORTED';
  barOpenMs: number;
  barCloseMs: number;
  equityUsd: number;
  volScale: number;
  riskVerdict: WidePortfolioRiskVerdict | null;
  batchResult?: RebalanceBatchResult;
  detail: string;
}

interface PersistedLegWeights {
  portfolioId: string;
  barCloseMs: number;
  legAWeights: Record<string, number>;
  legBWeights: Record<string, number>;
}

function toStrategyParams(cfg: WidePortfolioConfig): WidePortfolioParams {
  return {
    topN: cfg.topN,
    minDailyQuoteVolUsd: cfg.minDailyQuoteVolUsd,
    minAgeBars: cfg.minAgeBars,
    legAWeight: cfg.legAWeight,
    legBWeight: cfg.legBWeight,
    legAMaxPositions: cfg.legAMaxPositions,
    legAMaxGross: cfg.legAMaxGross,
    legAMaxNet: cfg.legAMaxNet,
    legAEntryThreshold: cfg.legAEntryThreshold,
    legAExitThreshold: cfg.legAExitThreshold,
    legAExcludeVolTopPct: cfg.legAExcludeVolTopPct,
    legBKPerSide: cfg.legBKPerSide,
    legBBufferRank: cfg.legBBufferRank,
    legBMaxGross: cfg.legBMaxGross,
    legBExcludeVolTopPct: cfg.legBExcludeVolTopPct,
    rebalanceHoursA: cfg.rebalanceHoursA,
    rebalanceHoursB: cfg.rebalanceHoursB,
  };
}

export function scaleWeightsToMaxGross(
  weights: Readonly<Record<string, number>>,
  scale: number,
  maxGross: number,
): Record<string, number> {
  const scaled: Record<string, number> = {};
  let gross = 0;
  for (const [symbol, w] of Object.entries(weights)) {
    if (!Number.isFinite(w) || Math.abs(w) <= 1e-12) continue;
    const next = w * scale;
    if (Math.abs(next) <= 1e-12) continue;
    scaled[symbol] = next;
    gross += Math.abs(next);
  }
  if (gross > maxGross && gross > 1e-12) {
    const capRatio = maxGross / gross;
    for (const symbol of Object.keys(scaled)) {
      scaled[symbol] = scaled[symbol]! * capRatio;
    }
  }
  return scaled;
}

export class WidePortfolioRunner {
  private readonly deps: WideRunnerDeps;
  private readonly clock: () => number;
  private readonly log: (line: string) => void;
  private readonly alert: (level: 'INFO' | 'WARN' | 'CRITICAL', title: string, detail: string) => void | Promise<void>;
  private readonly configuredSymbols = new Map<string, number>();
  private readonly funding: WideFundingSynchronizer;
  private previousLegAWeights: Record<string, number> = {};
  private previousLegBWeights: Record<string, number> = {};
  /** 22% 熔断巡检连续读账户失败计数（成功即清零）。 */
  private consecutiveRiskReadFailures = 0;

  constructor(deps: WideRunnerDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? (() => Date.now());
    this.log = deps.logger ?? (() => {});
    this.alert = deps.alert ?? (() => {});
    this.funding = new WideFundingSynchronizer({
      broker: deps.broker,
      ledger: deps.wideLedger,
      portfolioId: deps.portfolioId,
      logger: this.log,
      clock: this.clock,
    });
    this.hydrateLegWeights();
  }

  private hydrateLegWeights(): void {
    try {
      const row = this.deps.db.get<{ detail_json: string | null }>(
        `SELECT detail_json FROM engine_events
          WHERE kind = ?
          ORDER BY id DESC
          LIMIT 1`,
        [WEIGHTS_SNAPSHOT_KIND],
      );
      if (!row?.detail_json) return;
      const parsed = JSON.parse(row.detail_json) as Partial<PersistedLegWeights>;
      if (parsed.portfolioId !== this.deps.portfolioId) return;
      if (parsed.legAWeights && typeof parsed.legAWeights === 'object') {
        this.previousLegAWeights = { ...parsed.legAWeights };
      }
      if (parsed.legBWeights && typeof parsed.legBWeights === 'object') {
        this.previousLegBWeights = { ...parsed.legBWeights };
      }
    } catch (error) {
      this.log(`[wide-runner] 读取历史权重快照失败，按空权重启动: ${(error as Error).message}`);
    }
  }

  private persistLegWeights(barCloseMs: number, nowMs: number): void {
    const payload: PersistedLegWeights = {
      portfolioId: this.deps.portfolioId,
      barCloseMs,
      legAWeights: this.previousLegAWeights,
      legBWeights: this.previousLegBWeights,
    };
    insertEngineEvent(this.deps.db, {
      atMs: nowMs,
      traceId: systemTraceId('WIDE_WEIGHTS', barCloseMs),
      kind: WEIGHTS_SNAPSHOT_KIND,
      detail: payload,
    });
  }

  /**
   * 真实 MTM 策略净值（严禁被 equityCapUsd 截顶）。
   * 专供 rv_20d 波动率估算、峰值记录与 22% 硬熔断评估，杜绝盈利期削平正收益波动或锁死峰值导致熔断失明。
   */
  private resolveMtmEquityUsd(account: { totalEquityUsd: number; unrealizedPnlUsd: number }): number {
    if (this.deps.liveConfig.equitySource === 'EXCHANGE') {
      return account.totalEquityUsd;
    }
    const wideDelta = this.deps.wideLedger.getTotalRealizedDelta(this.deps.portfolioId);
    return this.deps.liveConfig.accountEquityUsd + wideDelta + account.unrealizedPnlUsd;
  }

  /**
   * 下单名义预算（受 equityCapUsd 硬封顶约束，仅用于目标仓位名义金额计算）。
   */
  private resolveSizingEquityUsd(
    account: { totalEquityUsd: number; unrealizedPnlUsd: number },
    mtmEquityUsd: number,
  ): number {
    if (this.deps.liveConfig.equitySource === 'EXCHANGE') {
      return this.deps.riskLedger.effectiveEquityUsd(
        account.totalEquityUsd,
        account.unrealizedPnlUsd,
        this.deps.liveConfig.equityCapUsd,
      );
    }
    const cap = this.deps.liveConfig.equityCapUsd;
    return cap !== null && cap > 0 ? Math.min(mtmEquityUsd, cap) : mtmEquityUsd;
  }

  /**
   * 逐仓 + 1× 校验（V-1：安全红线）。
   *
   * 旧实现把「已配置过」的标的永久缓存且对持仓币豁免校验，导致：
   * 外部把杠杆改成 2× 或保证金改成 CROSS 后，引擎永远发现不了，并继续 ADD / FLIP 开新腿。
   * 现规则：
   *   - 持仓币每根调仓 bar 强制复检（数量 <= 槽位上限，成本可忽略）；
   *   - 非持仓候选按 TTL 缓存，避免每轮 120 币 × 2 次权重开销；
   *   - 校验失败只代表「不允许新增敞口」，减仓/平仓不受影响（由 blockedAddSymbols 表达）。
   */
  private async ensureMarginAndLeverage(
    symbols: readonly string[],
    heldSet: ReadonlySet<string>,
  ): Promise<Set<string>> {
    const ready = new Set<string>();
    const leverage = this.deps.liveConfig.leverage;
    const now = this.clock();
    for (const symbol of symbols) {
      const held = heldSet.has(symbol);
      const lastVerifiedAt = this.configuredSymbols.get(symbol);
      if (!held && lastVerifiedAt !== undefined && now - lastVerifiedAt < CONFIGURED_SYMBOL_TTL_MS) {
        ready.add(symbol);
        continue;
      }
      try {
        await this.deps.broker.ensureIsolated(symbol);
        const res = await this.deps.broker.ensureLeverage(symbol, leverage);
        if (res.leverage !== leverage) {
          this.log(`[wide-runner] ${symbol} 杠杆校验失败: 期望 ${leverage}× 实际 ${res.leverage}×，禁止新增敞口`);
          this.configuredSymbols.delete(symbol);
          continue;
        }
        this.configuredSymbols.set(symbol, now);
        ready.add(symbol);
      } catch (error) {
        this.log(`[wide-runner] ${symbol} 初始化逐仓/杠杆失败: ${(error as Error).message}，禁止新增敞口`);
        this.configuredSymbols.delete(symbol);
      }
    }
    return ready;
  }

  /** 回填宽池持仓的资金费（income FUNDING_FEE），按 tranId 去重。 */
  async syncFunding(nowMs = this.clock()): Promise<{
    symbols: number;
    fetched: number;
    applied: number;
    skipped: number;
    errors: string[];
  }> {
    try {
      return await this.funding.sync(nowMs);
    } catch (error) {
      this.log(`[wide-runner] 资金费回填异常: ${(error as Error).message}`);
      return { symbols: 0, fetched: 0, applied: 0, skipped: 0, errors: [(error as Error).message] };
    }
  }

  /**
   * 周期巡检用（每 60s 调用）：实时盯住 22% MTM 终极熔断，并推进任何待重试全平队列。
   *
   * `processFlattenJobs=false` 时只做锁外的熔断检测与 `risk_generation` 同步抢占，
   * 不执行全平（全平必须在 operationLock 内进行，避免与在途普通调仓批次并发下单）。
   */
  async evaluatePeriodicSafety(
    nowMs = this.clock(),
    options: { processFlattenJobs?: boolean } = {},
  ): Promise<{
    emergencyTriggered: boolean;
    flattenProcessed: number;
    flattenRetrying: number;
  }> {
    let emergencyTriggered = false;
    const processFlattenJobs = options.processFlattenJobs !== false;
    const pendingBefore = this.deps.wideLedger.listPendingFlattenJobs();
    if (pendingBefore.length > 0) {
      if (!processFlattenJobs) {
        return { emergencyTriggered: false, flattenProcessed: 0, flattenRetrying: pendingBefore.length };
      }
      const outcome = await this.deps.emergencyFlattener.processPendingFlattenJobs(nowMs);
      return {
        emergencyTriggered: false,
        flattenProcessed: outcome.processed,
        flattenRetrying: outcome.retrying,
      };
    }

    const globalKilled =
      (this.deps.db.get<{ v: number }>('SELECT COALESCE(MAX(global_killed),0) AS v FROM risk_daily_state')?.v ?? 0) ===
      1;
    if (globalKilled) {
      return { emergencyTriggered: false, flattenProcessed: 0, flattenRetrying: 0 };
    }

    try {
      const account = await this.deps.broker.getAccount();
      this.noteRiskReadRecovered();
      const equityUsd = this.resolveMtmEquityUsd(account);
      const dayRow = this.deps.riskLedger.ensureDay(nowMs, equityUsd);
      const verdict = evaluateWidePortfolioRisk({
        equityUsd,
        peakEquityUsd: Math.max(this.deps.riskLedger.globalPeakEquityUsd(), dayRow.peak_equity_usd),
        initialEquityUsd: this.deps.riskLedger.initialEquityUsd(),
        dayStartEquityUsd: dayRow.start_equity_usd,
        maxDailyLossPct: this.deps.liveConfig.maxDailyLossPct,
        emergencyKillDdPct: this.deps.wideConfig.emergencyKillDdPct,
        slippageAlertBps: this.deps.wideConfig.slippageAlertBps,
        recentBatchAvgSlippagesBps: [],
      });
      if (verdict.emergencyKill) {
        emergencyTriggered = true;
        const reason = `WIDE_MTM_EMERGENCY_KILL dd=${(verdict.mtmDdPct * 100).toFixed(2)}% >= ${(
          this.deps.wideConfig.emergencyKillDdPct * 100
        ).toFixed(1)}%`;
        this.log(`[wide-runner][CRITICAL] 周期风控触发 22% 终极硬熔断: ${reason}`);
        await this.deps.emergencyFlattener.triggerEmergencyKill(reason, nowMs);
        if (!processFlattenJobs) {
          await this.alert(
            'CRITICAL',
            '宽池触发 22% 终极硬熔断（已抢占在途批次）',
            `${reason} | flatten 将在对账锁内执行`,
          );
          return { emergencyTriggered, flattenProcessed: 0, flattenRetrying: 0 };
        }
        const outcome = await this.deps.emergencyFlattener.processPendingFlattenJobs(this.clock());
        await this.alert('CRITICAL', '宽池触发 22% 终极硬熔断', `${reason} | flattened=${outcome.done} retrying=${outcome.retrying}`);
        return {
          emergencyTriggered,
          flattenProcessed: outcome.processed,
          flattenRetrying: outcome.retrying,
        };
      }
    } catch (error) {
      await this.noteRiskReadFailure(error as Error);
    }

    return { emergencyTriggered: false, flattenProcessed: 0, flattenRetrying: 0 };
  }

  /** 读账户成功后清零连续失败；此前越过告警阈值时补一条恢复日志。 */
  private noteRiskReadRecovered(): void {
    if (this.consecutiveRiskReadFailures >= RISK_READ_FAILURE_ALERT_THRESHOLD) {
      this.log(
        `[wide-runner] 22% 熔断巡检恢复：连续 ${this.consecutiveRiskReadFailures} 次读账户失败后已恢复`,
      );
    }
    this.consecutiveRiskReadFailures = 0;
  }

  /** 读账户失败累加；首次达到阈值发一次 CRITICAL，避免巡检失明被静默吞掉。 */
  private async noteRiskReadFailure(error: Error): Promise<void> {
    this.consecutiveRiskReadFailures += 1;
    const streak = this.consecutiveRiskReadFailures;
    this.log(`[wide-runner] 周期 MTM 熔断检查读取账户失败（连续 ${streak} 次）: ${error.message}`);
    if (streak !== RISK_READ_FAILURE_ALERT_THRESHOLD) return;
    try {
      await this.alert(
        'CRITICAL',
        '宽池 22% 熔断巡检连续读账户失败',
        `连续 ${streak} 次读取账户失败，期间 22% 硬熔断与 5% 日亏闸门均未评估；` +
          `交易所侧 25% STOP_MARKET 仍在保护。最近错误: ${error.message}`,
      );
    } catch (alertError) {
      this.log(`[wide-runner] 熔断巡检告警发送失败: ${(alertError as Error).message}`);
    }
  }

  /** 在对账锁内推进持久化全平队列（锁外只做抢占，真正平仓必须串行执行）。 */
  async processPendingFlattenJobs(nowMs = this.clock()): Promise<{
    flattenProcessed: number;
    flattenRetrying: number;
  }> {
    const outcome = await this.deps.emergencyFlattener.processPendingFlattenJobs(nowMs);
    return { flattenProcessed: outcome.processed, flattenRetrying: outcome.retrying };
  }

  /**
   * 每根 4h K 线收盘触发一次。
   */
  async runBar(
    barOpenMs: number,
    options: { skipDelay?: boolean; forceRebalance?: boolean } = {},
  ): Promise<WideBarRunResult> {
    const nowMs = this.clock();
    const barCloseMs = barOpenMs + FOUR_HOURS_MS;

    // 1. 若已有待处理紧急全平任务，最高优先级推进
    const pendingJobs = this.deps.wideLedger.listPendingFlattenJobs();
    if (pendingJobs.length > 0) {
      const outcome = await this.deps.emergencyFlattener.processPendingFlattenJobs(nowMs);
      return {
        status: 'HALTED_KILLED',
        barOpenMs,
        barCloseMs,
        equityUsd: 0,
        volScale: 1,
        riskVerdict: null,
        detail: `紧急全平重试队列推进 done=${outcome.done} retrying=${outcome.retrying}`,
      };
    }

    // 2. 拉取实时权益并记录 4h MTM 收益率（续算 rv_20d）
    // 每根 4h K 线先回填资金费，保证净值和 assertBaseline 含真实 funding。
    // MTM 净值永不被 equityCapUsd 截顶，仅下单预算 sizingEquityUsd 受 cap 约束。
    await this.syncFunding(nowMs);
    const account = await this.deps.broker.getAccount();
    const equityUsd = this.resolveMtmEquityUsd(account);
    const sizingEquityUsd = this.resolveSizingEquityUsd(account, equityUsd);
    const recentVolRows = this.deps.wideLedger.getRecentVolReturns(
      this.deps.wideConfig.volLookbackBars,
      this.deps.portfolioId,
    );
    const prevRow = recentVolRows.filter((row) => row.bar_close_ms < barCloseMs).at(-1);
    // P0-F：收益率只有在「紧邻上一根 4h」且「不是出入金/规格变更」时才是真实波动。
    // 旧实现直接相减，停机跨 bar 会把 3 根累计收益记成 1 根，入金会把 +100% 记成波动，
    // 进而把 volScale 焊死在 minVolScale 长达 120 根（20 天）。
    const volBar = computeVolBarReturn({
      prevBarCloseMs: prevRow?.bar_close_ms,
      prevEquityUsd: prevRow?.equity_usd,
      barCloseMs,
      equityUsd,
    });
    if (volBar.reason === 'GAP') {
      this.log(
        `[wide-runner][WARN] vol_state 缺口：上一根 ${prevRow?.bar_close_ms} 与当前 ${barCloseMs} 不连续，本根按 0 计入`,
      );
    } else if (volBar.reason === 'NON_MTM_FLOW') {
      this.log('[wide-runner][WARN] vol_state 疑似出入金/规格变更，单根收益超阈值，本根按 0 计入');
    }
    // √k 标定修复（2026-12-06）：用「上一根真实生效的缩放」还原本根已缩放收益，
    // 而不是现场重算（缺口/地板时会分叉）。控制器只吃无缩放收益，避免
    // 「实际波动 = √(目标 × 真实波动)」的不动点。
    const knownVolRows = recentVolRows.filter((row) => row.vol_scale_known === 1);
    const lastKnownScale =
      knownVolRows.length > 0 ? knownVolRows[knownVolRows.length - 1]!.applied_vol_scale : null;
    // 本根 bar 真实生效的缩放必须取「紧邻上一根」的已确认值：
    // - 上一根行存在且 known=1 → 用它的 applied_vol_scale；
    // - 上一根行不存在 → 本根之前没有 runBar，缩放未变，最近已知值仍真实生效（有据，不是猜测）；
    // - 上一根行存在但 known=0（旧行/异常）→ 缩放未知，不猜，跳过本根样本并持有上次已知缩放。
    const prevBarRow = recentVolRows.find((row) => row.bar_close_ms === barCloseMs - FOUR_HOURS_MS);
    let appliedScale: number | null;
    if (prevBarRow) {
      appliedScale = prevBarRow.vol_scale_known === 1 ? prevBarRow.applied_vol_scale : null;
    } else if (lastKnownScale !== null) {
      appliedScale = lastKnownScale;
    } else {
      // 冷启动：尚无任何已知缩放，初始仓位按 1 建立（有据可依，不是静默兜底）。
      appliedScale = 1;
    }

    let volScale: number;
    // 跳过不写 vol 行（写了会让下一根看到 known=0 的紧邻行，永久跳过），
    // 改记 engine_events，既可直接聚合，又不污染控制器状态。
    const noteVolSkip = (reason: 'SKIP_PREV_UNKNOWN' | 'REJECT_RETURN'): void => {
      const traceId = systemTraceId('WIDE_VOL_SKIP', barCloseMs);
      try {
        const exists = this.deps.db.get<{ id: number }>(
          'SELECT id FROM engine_events WHERE trace_id = ? LIMIT 1',
          [traceId],
        );
        if (exists) return;
        insertEngineEvent(this.deps.db, {
          atMs: nowMs,
          traceId,
          kind: 'WIDE_VOL_SKIP',
          detail: {
            reason,
            barCloseMs,
            barReturnReason: volBar.reason,
            knownSamples: knownVolRows.length,
            portfolioId: this.deps.portfolioId,
          },
        });
      } catch {
        // 审计写入失败绝不能影响交易主流程
      }
    };
    if (appliedScale === null || !(appliedScale > 0)) {
      volScale = lastKnownScale !== null && lastKnownScale > 0 ? lastKnownScale : 1;
      if (volBar.reason === 'OK') {
        this.log('[wide-runner][WARN] 紧邻上一根 vol 缩放未知，跳过本根 vol 样本（fail-closed）');
      }
      noteVolSkip('SKIP_PREV_UNKNOWN');
    } else {
      const unscaled = unscaleVolBarReturn({
        appliedScale,
        rawBarRet: volBar.barRet,
        maxAbsReturn: MAX_SINGLE_BAR_RETURN,
      });
      if (unscaled.rejected) {
        // 不能把 0 写进 rv：那会低估波动、反向放大敞口。整根跳过，持有上次已知缩放。
        volScale = lastKnownScale !== null && lastKnownScale > 0 ? lastKnownScale : 1;
        if (volBar.reason === 'OK') {
          this.log('[wide-runner][WARN] vol_state 还原后收益非有限或超限，跳过本根样本（不写 0）');
        }
        noteVolSkip('REJECT_RETURN');
      } else {
        // 用「上一根真实生效缩放」还原本根收益，再把它与下一根生效缩放一次原子写入。
        // 只喂已知缩放的历史行 + 当前行；旧行（vol_scale_known=0）的 bar_ret 已缩放，不得混入。
        volScale = computeCausalVolScale(
          [...knownVolRows.map((row) => row.bar_ret), unscaled.unscaledBarRet],
          this.deps.wideConfig.targetAnnVol,
          this.deps.wideConfig.minVolScale,
          this.deps.wideConfig.volLookbackBars,
        );
        const sampleCount = knownVolRows.length + 1;
        this.deps.wideLedger.recordVolBar(
          barCloseMs,
          this.deps.portfolioId,
          equityUsd,
          unscaled.unscaledBarRet,
          volScale,
          nowMs,
          {
            // 尚无任何已知样本时，appliedScale=1 是冷启动假设而非实测值，必须区分开。
            volReason: knownVolRows.length === 0 ? 'COLD_START' : volBar.reason,
            sampleCount,
          },
        );
      }
    }

    // 3. 三道宽池风控红线评估
    const dayRow = this.deps.riskLedger.ensureDay(nowMs, equityUsd);
    const recentBatches = this.deps.wideLedger
      .listRecentRebalanceBatches(this.deps.portfolioId, 5)
      .filter((batch) => batch.phase === 'DONE' && batch.executed_orders > 0)
      .reverse();
    const riskVerdict = evaluateWidePortfolioRisk({
      equityUsd,
      peakEquityUsd: Math.max(this.deps.riskLedger.globalPeakEquityUsd(), dayRow.peak_equity_usd),
      initialEquityUsd: this.deps.riskLedger.initialEquityUsd(),
      dayStartEquityUsd: dayRow.start_equity_usd,
      maxDailyLossPct: this.deps.liveConfig.maxDailyLossPct,
      emergencyKillDdPct: this.deps.wideConfig.emergencyKillDdPct,
      slippageAlertBps: this.deps.wideConfig.slippageAlertBps,
      recentBatchAvgSlippagesBps: recentBatches.map((batch) => batch.avg_slippage_bps),
    });

    if (riskVerdict.emergencyKill) {
      const reason = `WIDE_MTM_EMERGENCY_KILL dd=${(riskVerdict.mtmDdPct * 100).toFixed(2)}%`;
      this.log(`[wide-runner][CRITICAL] 触发 22% 终极硬熔断: ${reason}`);
      await this.deps.emergencyFlattener.triggerEmergencyKill(reason, nowMs);
      const outcome = await this.deps.emergencyFlattener.processPendingFlattenJobs(this.clock());
      await this.alert('CRITICAL', '宽池触发 22% 终极硬熔断', `${reason} | done=${outcome.done} retrying=${outcome.retrying}`);
      await this.deps.onExchangeRefresh?.();
      return {
        status: 'EMERGENCY_KILLED',
        barOpenMs,
        barCloseMs,
        equityUsd,
        volScale,
        riskVerdict,
        detail: `${reason}; flatten done=${outcome.done} retrying=${outcome.retrying}`,
      };
    }

    const globalKilled =
      (this.deps.db.get<{ v: number }>('SELECT COALESCE(MAX(global_killed),0) AS v FROM risk_daily_state')?.v ?? 0) ===
      1;
    if (globalKilled) {
      return {
        status: 'HALTED_KILLED',
        barOpenMs,
        barCloseMs,
        equityUsd,
        volScale,
        riskVerdict,
        detail: 'global_killed 已激活，禁止调仓',
      };
    }

    const health = ledger.getHealth(this.deps.db);
    if (Number(health.manual_pause) === 1) {
      return {
        status: 'HALTED_PAUSED',
        barOpenMs,
        barCloseMs,
        equityUsd,
        volScale,
        riskVerdict,
        detail: `manual_pause=${health.pause_reason ?? 'PAUSED'}`,
      };
    }
    // P0 修复（对账死锁的第二道闸）：DIRTY 不再硬停整个组合。
    // 旧实现见非 CLEAN 直接 return HALTED_DIRTY，连减仓/平仓都不执行 ——
    // 一次 dust 残差或外部改仓就能让 12 个仓位带着 25% 止损永久冻结。
    // 现在降级为「只减仓/平仓」：禁止任何 OPEN / ADD / FLIP 开新腿，风险仍可下降。
    const reconcileDirty = health.reconcileStatus !== 'CLEAN';
    if (reconcileDirty) {
      this.log('[wide-runner][WARN] reconcileStatus=DIRTY：本轮降级为只减仓/平仓，禁止新开仓与加仓');
      await this.alert(
        'WARN',
        '宽池对账 DIRTY，降级为只减仓',
        'reconcileStatus!=CLEAN，本轮仅允许 CLOSE / TRIM / FLIP 平旧腿，禁止开新腿',
      );
    }

    // 4. 判定是否到 LegA 或 LegB 调仓整点
    const barSlot = Math.floor(barCloseMs / FOUR_HOURS_MS);
    const stepA = Math.max(1, Math.floor(this.deps.wideConfig.rebalanceHoursA / 4));
    const stepB = Math.max(1, Math.floor(this.deps.wideConfig.rebalanceHoursB / 4));
    const rebalanceLegA =
      this.deps.wideConfig.legAWeight > 1e-12 && (options.forceRebalance === true || barSlot % stepA === 0);
    const rebalanceLegB =
      this.deps.wideConfig.legBWeight > 1e-12 && (options.forceRebalance === true || barSlot % stepB === 0);

    if (!rebalanceLegA && !rebalanceLegB) {
      return {
        status: 'HOLD_NON_REBALANCE_BAR',
        barOpenMs,
        barCloseMs,
        equityUsd,
        volScale,
        riskVerdict,
        detail: `非调仓整点（barSlot=${barSlot}, stepA=${stepA}, stepB=${stepB}），已完成 MTM 波动率与熔断巡检`,
      };
    }

    // 5. 刷新 220 币动态选币池与 >=95% 完整率门禁
    const heldSymbols = [
      ...new Set(
        this.deps.wideLedger
          .listPositions(this.deps.portfolioId, 'OPEN')
          .map((pos) => pos.symbol),
      ),
    ];
    const snapshot = await this.deps.universeScanner.refreshUniverse(heldSymbols, barCloseMs);
    if (!snapshot.canRebalance) {
      const detail = `候选池完整率不足 freshness=${(snapshot.freshnessRatio * 100).toFixed(1)}% missingHeld=[${snapshot.missingHeldSymbols.join(',')}]，跳过本轮调仓`;
      this.log(`[wide-runner][WARN] ${detail}`);
      await this.alert('WARN', '宽池行情完整率不达标，跳过本轮调仓', detail);
      insertEngineEvent(this.deps.db, {
        atMs: this.clock(),
        traceId: systemTraceId('WIDE_STALE', barCloseMs),
        kind: 'WIDE_UNIVERSE_STALE',
        detail: {
          barCloseMs,
          freshnessRatio: snapshot.freshnessRatio,
          missingHeldSymbols: snapshot.missingHeldSymbols,
          failedSymbols: snapshot.failedSymbols.slice(0, 20),
        },
      });
      return {
        status: 'SKIPPED_UNIVERSE_STALE',
        barOpenMs,
        barCloseMs,
        equityUsd,
        volScale,
        riskVerdict,
        detail,
      };
    }

    // 6. 纯策略核计算目标权重 + rv_20d Vol-Target 缩放 + 退市强制归零
    const stepResult = computeWidePortfolioStep({
      symbols: snapshot.symbols,
      barIndex: snapshot.barIndex,
      series: snapshot.series,
      previousLegAWeights: this.previousLegAWeights,
      previousLegBWeights: this.previousLegBWeights,
      rebalanceLegA,
      rebalanceLegB,
      params: toStrategyParams(this.deps.wideConfig),
    });

    const delistingSet = new Set(snapshot.delistingSymbols);
    const filteredCombined: Record<string, number> = {};
    for (const [symbol, weight] of Object.entries(stepResult.combinedWeights)) {
      if (delistingSet.has(symbol)) continue;
      filteredCombined[symbol] = weight;
    }
    const scaledTargetWeights = capWeightsToMaxPositions(
      scaleWeightsToMaxGross(filteredCombined, volScale, this.deps.liveConfig.maxNotionalPct),
      this.deps.liveConfig.maxConcurrentPositions,
    );

    // 7. 对新目标币按需配置逐仓 + 1× 杠杆（V-1：校验失败只冻结新增敞口，绝不放行 ADD/FLIP 开新腿）
    const heldSet = new Set(heldSymbols);
    const candidateOpenSymbols = Object.keys(scaledTargetWeights);
    const readySymbols = await this.ensureMarginAndLeverage(candidateOpenSymbols, heldSet);
    const executableWeights: Record<string, number> = {};
    const blockedAddSymbols: string[] = [];
    for (const [symbol, weight] of Object.entries(scaledTargetWeights)) {
      if (readySymbols.has(symbol)) {
        executableWeights[symbol] = weight;
        continue;
      }
      if (heldSet.has(symbol)) {
        // 持仓币校验失败：保留目标权重以便 CLOSE/TRIM，但禁止任何加仓或反手开新腿
        executableWeights[symbol] = weight;
        blockedAddSymbols.push(symbol);
        this.log(`[wide-runner][WARN] ${symbol} 逐仓/1× 校验未通过，本轮回调仅允许减仓，禁止加仓/反手`);
      }
      // 非持仓且未就绪：直接丢弃，不开新仓
    }

    // 8. 净额三阶段调仓（含 +4min 错峰、15s Post-Only GTX 追单、risk_generation 抢占校验、25% 灾难止损）
    const batchId = `wb_${Math.floor(barCloseMs / 1000)}`;
    if (!riskVerdict.allowNewEntries) {
      this.log(`[wide-runner][WARN] 风控限制新开仓（仅放行减仓/平仓）: ${riskVerdict.reasons.join('; ')}`);
    }
    const batchResult = await this.deps.rebalancer.executeRebalanceBatch({
      batchId,
      barCloseMs,
      targetWeights: executableWeights,
      equityUsd: sizingEquityUsd,
      prices: snapshot.prices,
      filters: snapshot.filters,
      universeCount: snapshot.universeCount,
      freshnessRatio: snapshot.freshnessRatio,
      allowNewEntries: riskVerdict.allowNewEntries && !reconcileDirty,
      skipDelay: options.skipDelay,
      maxConcurrentPositions: this.deps.liveConfig.maxConcurrentPositions,
      blockedAddSymbols,
    });

    // 9. 更新并持久化双腿权重快照（若被熔断抢占中止则不推进状态）
    // DIRTY 降级轮只执行了减仓/平仓，并未真正到达目标权重，绝不能推进权重状态，
    // 否则下一轮会误以为已在目标位而不再补齐。
    if (!batchResult.aborted && !reconcileDirty) {
      const openSymbols = new Set(
        this.deps.wideLedger
          .listPositions(this.deps.portfolioId, 'OPEN')
          .filter((position) => Math.abs(position.qty) > 0)
          .map((position) => position.symbol),
      );
      this.previousLegAWeights = retainOpenLegWeights(stepResult.legAWeights, openSymbols);
      this.previousLegBWeights = retainOpenLegWeights(stepResult.legBWeights, openSymbols);
      this.persistLegWeights(barCloseMs, this.clock());
    }

    // 10. 决策依据落库：无论本轮是否被执行，都记录当时的分数与理由。
    // 这是审计能力而非交易逻辑 —— 失败只告警，绝不阻断调仓。
    try {
      const written = this.deps.wideLedger.recordSignalSnapshot(
        barCloseMs,
        this.deps.portfolioId,
        stepResult.signalSnapshot,
        { nowMs: this.clock() },
      );
      if (written > 0) {
        this.log(
          `[wide-runner] 信号快照 ${written} 条已落库 bar=${new Date(barCloseMs).toISOString()}`,
        );
      }
    } catch (error) {
      this.log(`[wide-runner][WARN] 信号快照落库失败（不影响交易）: ${String(error)}`);
    }

    await this.deps.onExchangeRefresh?.();

    const detail =
      `batch=${batchId} phase=${batchResult.phase} volScale=${volScale.toFixed(3)} ` +
      `planned=${batchResult.plannedOrders} executed=${batchResult.executedOrders} ` +
      `skipMin=${batchResult.skippedMinNotional} skipSpread=${batchResult.skippedSpread} ` +
      `avgSlip=${batchResult.avgSlippageBps.toFixed(1)}bps` +
      (reconcileDirty ? ' mode=DIRTY_REDUCE_ONLY' : '');
    this.log(`[wide-runner] ${detail}`);

    return {
      status: batchResult.aborted ? 'ABORTED' : 'REBALANCED',
      barOpenMs,
      barCloseMs,
      equityUsd,
      volScale,
      riskVerdict,
      batchResult,
      detail,
    };
  }
}
