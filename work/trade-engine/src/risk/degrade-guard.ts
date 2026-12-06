/**
 * 深尾保命型 MTM 自动降档状态机与 SQLite 持久化（degrade-guard.ts）。
 *
 * 多方研讨与实证消融定案：
 *   1. 常态下不因浅回撤（6%~10%）盲目缩半仓或停 C4（实证会导致 -48pp~-143pp 踏空与 $600 minNotional 逆向拒单）；
 *   2. 仅在深尾回撤（默认 YELLOW >= 12% 连续 2h / RED >= 15%）或运营微结构异常（滑点 >2x / 日费率 >25bps）介入：
 *      - YELLOW：压缩总槽位与同向限额（默认保留单笔 0.5% 风险与 C4，避免踏空与拒单）；
 *      - RED：暂停一切新开仓（为 20% 永久硬熔断留 5pp 缓冲带），保留在途持仓追踪止损；
 *   3. 严格持久化至 risk_runtime_state + risk_mtm_hourly，重启不丢状态；采样超龄 fail-closed 禁新开仓；
 *   4. 复档回滞（Hysteresis）：需回撤收复至 <= yellow - hysteresis（默认 <= 8%）并连续稳定 recoveryHours（默认 48h），
 *      且 RED 不允许直接跳级回 GREEN。
 */
import type { Db } from '../db/client.ts';
import type { DegradeGuardConfig } from '../config.ts';

export type DegradeTier = 'GREEN' | 'YELLOW' | 'RED';

export interface DegradeRuntimeStateRow {
  id: number;
  tier: DegradeTier;
  peak_equity_usd: number;
  peak_at_ms: number;
  last_evaluated_at_ms: number;
  last_bucket_hour_ms: number | null;
  last_mtm_dd_pct: number;
  yellow_confirm_hours: number;
  recovery_streak_hours: number;
  tier_since_ms: number;
  tier_reason: string | null;
  config_hash: string;
  updated_at_ms: number;
}

export interface MtmHourlyRow {
  bucket_hour_ms: number;
  evaluated_at_ms: number;
  wallet_balance_usd: number;
  total_equity_usd: number;
  unrealized_pnl_usd: number;
  effective_equity_usd: number;
  peak_equity_usd: number;
  mtm_dd_pct: number;
  tier: DegradeTier;
  tier_reason: string | null;
  recovery_streak_hours: number;
  yellow_confirm_hours: number;
  config_hash: string;
}

export interface MtmSampleInput {
  nowMs: number;
  walletBalanceUsd: number;
  totalEquityUsd: number;
  unrealizedPnlUsd: number;
  equityCapUsd: number | null;
  /** 可选策略虚拟净值（绩效轨，剥离外部划转与非托管手工单）；提供时优先用于 MTM 回撤计算 */
  strategyNavUsd?: number | null;
  configHash: string;
  /** 可选运营微结构告警（近 10 笔中位滑点超标或 3 日资金费率拖累超标） */
  operationalAlertReason?: string | null;
}

export interface DegradeDirective {
  enabled: boolean;
  tier: DegradeTier;
  reason: string | null;
  mtmDdPct: number;
  peakEquityUsd: number;
  lastEvaluatedAtMs: number | null;
  tierSinceMs: number | null;
  sampleStale: boolean;
  blocksNewEntries: boolean;
  maxSlotsOverride: number | null;
  maxSameDirOverride: number | null;
  riskMultiplier: number;
  recoveryStreakHours: number;
  yellowConfirmHours: number;
}

const MS_1H = 3_600_000;
const TIER_SEVERITY: Record<DegradeTier, number> = { GREEN: 0, YELLOW: 1, RED: 2 };

export function hourBucketMs(nowMs: number): number {
  return Math.floor(nowMs / MS_1H) * MS_1H;
}

export function effectiveMtmEquity(totalEquityUsd: number, equityCapUsd: number | null): number {
  const safeEq = Math.max(0, Number.isFinite(totalEquityUsd) ? totalEquityUsd : 0);
  if (equityCapUsd !== null && equityCapUsd > 0) {
    return Math.min(safeEq, equityCapUsd);
  }
  return safeEq;
}

export class MtmRiskStore {
  private readonly db: Db;
  private readonly cfg: DegradeGuardConfig;
  private readonly initialEquityUsd: number;

  constructor(db: Db, cfg: DegradeGuardConfig | undefined, initialEquityUsd: number) {
    this.db = db;
    this.cfg = cfg ?? {
      enabled: false,
      yellowMtmDdPct: 0.12,
      redMtmDdPct: 0.15,
      yellowConfirmHours: 2,
      yellowMaxSlots: 3,
      yellowMaxSameDir: 2,
      yellowRiskMultiplier: 1.0,
      redBlocksNewEntries: true,
      recoveryHysteresisPct: 0.04,
      recoveryHours: 48,
      staleSampleMaxAgeMs: 7_200_000,
      slippageAlertMult: 2.0,
      dailyFundingDragBps: 25,
    };
    this.initialEquityUsd = Math.max(1, initialEquityUsd);
  }

  get config(): DegradeGuardConfig {
    return this.cfg;
  }

  readState(): DegradeRuntimeStateRow | undefined {
    return this.db.get<DegradeRuntimeStateRow>('SELECT * FROM risk_runtime_state WHERE id = 1');
  }

  /** 启动恢复：若配置指纹变更，按更保守等级重新校验，绝不静默重置为 GREEN。 */
  hydrate(nowMs: number, configHash: string): DegradeRuntimeStateRow | null {
    const existing = this.readState();
    if (!existing) return null;
    if (existing.config_hash === configHash) return existing;

    const recomputed = this.computeTargetTierFromDd(existing.last_mtm_dd_pct);
    const conservativeTier: DegradeTier =
      TIER_SEVERITY[recomputed] >= TIER_SEVERITY[existing.tier] ? recomputed : existing.tier;
    const reason =
      conservativeTier !== existing.tier
        ? `CONFIG_HASH_CHANGED_ESCALATED(${existing.tier}->${conservativeTier})`
        : existing.tier_reason;

    this.db.run(
      `UPDATE risk_runtime_state
          SET tier = ?, tier_reason = ?, config_hash = ?, updated_at_ms = ?
        WHERE id = 1`,
      [conservativeTier, reason ?? null, configHash, nowMs],
    );
    return this.readState() ?? null;
  }

  private computeTargetTierFromDd(ddPct: number): DegradeTier {
    if (ddPct >= this.cfg.redMtmDdPct) return 'RED';
    if (ddPct >= this.cfg.yellowMtmDdPct) return 'YELLOW';
    return 'GREEN';
  }

  /** 采样、推演状态机并原子持久化至 risk_runtime_state 与 risk_mtm_hourly。 */
  evaluateAndPersist(input: MtmSampleInput): {
    directive: DegradeDirective;
    previousTier: DegradeTier;
    tierChanged: boolean;
  } {
    const effEq =
      input.strategyNavUsd !== null &&
      input.strategyNavUsd !== undefined &&
      Number.isFinite(input.strategyNavUsd)
        ? Math.max(0, input.strategyNavUsd)
        : effectiveMtmEquity(input.totalEquityUsd, input.equityCapUsd);
    const bucket = hourBucketMs(input.nowMs);
    const prev = this.readState();
    const prevTier: DegradeTier = prev?.tier ?? 'GREEN';

    const basePeak = prev ? Math.max(prev.peak_equity_usd, effEq) : Math.max(this.initialEquityUsd, effEq);
    const peakAtMs = prev && basePeak <= prev.peak_equity_usd ? prev.peak_at_ms : input.nowMs;
    const mtmDdPct = basePeak > 0 ? Math.max(0, (basePeak - effEq) / basePeak) : 0;

    const isNewHour = !prev || prev.last_bucket_hour_ms === null || bucket > prev.last_bucket_hour_ms;
    const hoursElapsed =
      prev && prev.last_bucket_hour_ms !== null && bucket > prev.last_bucket_hour_ms
        ? Math.min(24, Math.max(1, Math.round((bucket - prev.last_bucket_hour_ms) / MS_1H)))
        : isNewHour
          ? 1
          : 0;

    let tier: DegradeTier = prevTier;
    let yellowConfirmHours = prev?.yellow_confirm_hours ?? 0;
    let recoveryStreakHours = prev?.recovery_streak_hours ?? 0;
    let tierSinceMs = prev?.tier_since_ms ?? input.nowMs;
    let tierReason = prev?.tier_reason ?? null;

    const opAlert = input.operationalAlertReason?.trim() || null;
    const yellowRecoveryTarget = Math.max(0, this.cfg.yellowMtmDdPct - this.cfg.recoveryHysteresisPct);
    const redRecoveryTarget = Math.max(yellowRecoveryTarget, this.cfg.redMtmDdPct - this.cfg.recoveryHysteresisPct);
    const redRecoveryMinHours = Math.min(24, this.cfg.recoveryHours);

    if (mtmDdPct >= this.cfg.redMtmDdPct) {
      // 红灯立即降档，绝不延迟
      tier = 'RED';
      recoveryStreakHours = 0;
      yellowConfirmHours = this.cfg.yellowConfirmHours;
      if (prevTier !== 'RED') tierSinceMs = input.nowMs;
      tierReason = `MTM_DD_RED(${(mtmDdPct * 100).toFixed(2)}% >= ${(this.cfg.redMtmDdPct * 100).toFixed(1)}%)`;
    } else if (tier === 'RED') {
      // RED 只能降一级回 YELLOW，绝不直接跳回 GREEN
      if (mtmDdPct <= redRecoveryTarget && !opAlert) {
        recoveryStreakHours += hoursElapsed;
        if (recoveryStreakHours >= redRecoveryMinHours) {
          tier = 'YELLOW';
          tierSinceMs = input.nowMs;
          recoveryStreakHours = 0;
          tierReason = `RECOVERED_RED_TO_YELLOW(dd=${(mtmDdPct * 100).toFixed(2)}%)`;
        }
      } else {
        recoveryStreakHours = 0;
      }
    } else if (opAlert) {
      // 运营微结构异常（滑点/资金费率超标）立即进 YELLOW
      tier = 'YELLOW';
      recoveryStreakHours = 0;
      yellowConfirmHours = this.cfg.yellowConfirmHours;
      if (prevTier !== 'YELLOW') tierSinceMs = input.nowMs;
      tierReason = `OP_ALERT(${opAlert})`;
    } else if (mtmDdPct >= this.cfg.yellowMtmDdPct) {
      recoveryStreakHours = 0;
      yellowConfirmHours = prevTier === 'YELLOW' ? this.cfg.yellowConfirmHours : yellowConfirmHours + (isNewHour ? 1 : 0);
      if (yellowConfirmHours >= this.cfg.yellowConfirmHours) {
        tier = 'YELLOW';
        if (prevTier !== 'YELLOW') tierSinceMs = input.nowMs;
        tierReason = `MTM_DD_YELLOW(${(mtmDdPct * 100).toFixed(2)}% >= ${(this.cfg.yellowMtmDdPct * 100).toFixed(1)}%)`;
      }
    } else {
      yellowConfirmHours = 0;
      if (tier === 'YELLOW') {
        if (mtmDdPct <= yellowRecoveryTarget) {
          recoveryStreakHours += hoursElapsed;
          if (recoveryStreakHours >= this.cfg.recoveryHours) {
            tier = 'GREEN';
            tierSinceMs = input.nowMs;
            recoveryStreakHours = 0;
            tierReason = null;
          }
        } else {
          // 仍处于回滞带内（yellowRecoveryTarget < dd < yellowMtmDdPct），维持 YELLOW 不抖动
          recoveryStreakHours = 0;
        }
      } else {
        recoveryStreakHours = 0;
        tierReason = null;
      }
    }

    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO risk_runtime_state
          (id, tier, peak_equity_usd, peak_at_ms, last_evaluated_at_ms, last_bucket_hour_ms,
           last_mtm_dd_pct, yellow_confirm_hours, recovery_streak_hours, tier_since_ms,
           tier_reason, config_hash, updated_at_ms)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           tier = excluded.tier,
           peak_equity_usd = excluded.peak_equity_usd,
           peak_at_ms = excluded.peak_at_ms,
           last_evaluated_at_ms = excluded.last_evaluated_at_ms,
           last_bucket_hour_ms = excluded.last_bucket_hour_ms,
           last_mtm_dd_pct = excluded.last_mtm_dd_pct,
           yellow_confirm_hours = excluded.yellow_confirm_hours,
           recovery_streak_hours = excluded.recovery_streak_hours,
           tier_since_ms = excluded.tier_since_ms,
           tier_reason = excluded.tier_reason,
           config_hash = excluded.config_hash,
           updated_at_ms = excluded.updated_at_ms`,
        [
          tier,
          basePeak,
          peakAtMs,
          input.nowMs,
          bucket,
          mtmDdPct,
          yellowConfirmHours,
          recoveryStreakHours,
          tierSinceMs,
          tierReason,
          input.configHash,
          input.nowMs,
        ],
      );

      this.db.run(
        `INSERT INTO risk_mtm_hourly
          (bucket_hour_ms, evaluated_at_ms, wallet_balance_usd, total_equity_usd, unrealized_pnl_usd,
           effective_equity_usd, peak_equity_usd, mtm_dd_pct, tier, tier_reason,
           recovery_streak_hours, yellow_confirm_hours, config_hash, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(bucket_hour_ms) DO UPDATE SET
           evaluated_at_ms = excluded.evaluated_at_ms,
           wallet_balance_usd = excluded.wallet_balance_usd,
           total_equity_usd = excluded.total_equity_usd,
           unrealized_pnl_usd = excluded.unrealized_pnl_usd,
           effective_equity_usd = excluded.effective_equity_usd,
           peak_equity_usd = excluded.peak_equity_usd,
           mtm_dd_pct = excluded.mtm_dd_pct,
           tier = excluded.tier,
           tier_reason = excluded.tier_reason,
           recovery_streak_hours = excluded.recovery_streak_hours,
           yellow_confirm_hours = excluded.yellow_confirm_hours,
           config_hash = excluded.config_hash,
           updated_at_ms = excluded.updated_at_ms`,
        [
          bucket,
          input.nowMs,
          input.walletBalanceUsd,
          input.totalEquityUsd,
          input.unrealizedPnlUsd,
          effEq,
          basePeak,
          mtmDdPct,
          tier,
          tierReason,
          recoveryStreakHours,
          yellowConfirmHours,
          input.configHash,
          input.nowMs,
          input.nowMs,
        ],
      );
    });

    const directive = this.currentDirective(input.nowMs);
    return { directive, previousTier: prevTier, tierChanged: prevTier !== tier };
  }

  /** 输出当前生效的风控指令；若已启用但采样超龄/缺失，按 fail-closed 禁新开仓。 */
  currentDirective(nowMs: number): DegradeDirective {
    const state = this.readState();
    if (!this.cfg.enabled) {
      return {
        enabled: false,
        tier: 'GREEN',
        reason: null,
        mtmDdPct: state?.last_mtm_dd_pct ?? 0,
        peakEquityUsd: state?.peak_equity_usd ?? this.initialEquityUsd,
        lastEvaluatedAtMs: state?.last_evaluated_at_ms ?? null,
        tierSinceMs: state?.tier_since_ms ?? null,
        sampleStale: false,
        blocksNewEntries: false,
        maxSlotsOverride: null,
        maxSameDirOverride: null,
        riskMultiplier: 1.0,
        recoveryStreakHours: state?.recovery_streak_hours ?? 0,
        yellowConfirmHours: state?.yellow_confirm_hours ?? 0,
      };
    }

    const ageMs = state ? nowMs - state.last_evaluated_at_ms : Number.POSITIVE_INFINITY;
    const sampleStale = !state || ageMs > this.cfg.staleSampleMaxAgeMs;
    if (sampleStale) {
      return {
        enabled: true,
        tier: 'RED',
        reason: state ? `MTM_SAMPLE_STALE(age=${Math.round(ageMs / 1000)}s)` : 'MTM_SAMPLE_MISSING',
        mtmDdPct: state?.last_mtm_dd_pct ?? 0,
        peakEquityUsd: state?.peak_equity_usd ?? this.initialEquityUsd,
        lastEvaluatedAtMs: state?.last_evaluated_at_ms ?? null,
        tierSinceMs: state?.tier_since_ms ?? null,
        sampleStale: true,
        blocksNewEntries: true,
        maxSlotsOverride: 0,
        maxSameDirOverride: 0,
        riskMultiplier: 0,
        recoveryStreakHours: state?.recovery_streak_hours ?? 0,
        yellowConfirmHours: state?.yellow_confirm_hours ?? 0,
      };
    }

    if (state.tier === 'RED') {
      return {
        enabled: true,
        tier: 'RED',
        reason: state.tier_reason,
        mtmDdPct: state.last_mtm_dd_pct,
        peakEquityUsd: state.peak_equity_usd,
        lastEvaluatedAtMs: state.last_evaluated_at_ms,
        tierSinceMs: state.tier_since_ms,
        sampleStale: false,
        blocksNewEntries: this.cfg.redBlocksNewEntries,
        maxSlotsOverride: this.cfg.redBlocksNewEntries ? 0 : this.cfg.yellowMaxSlots,
        maxSameDirOverride: this.cfg.redBlocksNewEntries ? 0 : this.cfg.yellowMaxSameDir,
        riskMultiplier: this.cfg.redBlocksNewEntries ? 0 : this.cfg.yellowRiskMultiplier,
        recoveryStreakHours: state.recovery_streak_hours,
        yellowConfirmHours: state.yellow_confirm_hours,
      };
    }

    if (state.tier === 'YELLOW') {
      return {
        enabled: true,
        tier: 'YELLOW',
        reason: state.tier_reason,
        mtmDdPct: state.last_mtm_dd_pct,
        peakEquityUsd: state.peak_equity_usd,
        lastEvaluatedAtMs: state.last_evaluated_at_ms,
        tierSinceMs: state.tier_since_ms,
        sampleStale: false,
        blocksNewEntries: false,
        maxSlotsOverride: this.cfg.yellowMaxSlots,
        maxSameDirOverride: this.cfg.yellowMaxSameDir,
        riskMultiplier: this.cfg.yellowRiskMultiplier,
        recoveryStreakHours: state.recovery_streak_hours,
        yellowConfirmHours: state.yellow_confirm_hours,
      };
    }

    return {
      enabled: true,
      tier: 'GREEN',
      reason: null,
      mtmDdPct: state.last_mtm_dd_pct,
      peakEquityUsd: state.peak_equity_usd,
      lastEvaluatedAtMs: state.last_evaluated_at_ms,
      tierSinceMs: state.tier_since_ms,
      sampleStale: false,
      blocksNewEntries: false,
      maxSlotsOverride: null,
      maxSameDirOverride: null,
      riskMultiplier: 1.0,
      recoveryStreakHours: state.recovery_streak_hours,
      yellowConfirmHours: state.yellow_confirm_hours,
    };
  }

  recentHourlySamples(limit = 48): MtmHourlyRow[] {
    return this.db.all<MtmHourlyRow>(
      'SELECT * FROM risk_mtm_hourly ORDER BY bucket_hour_ms DESC LIMIT ?',
      [Math.max(1, Math.min(limit, 720))],
    );
  }
}
