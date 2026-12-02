/**
 * 单进程逻辑双池配额、组合开放风险硬顶与 FAIR_SHARE 跨池仲裁器（pool-arbiter.ts）。
 *
 * 硬安全不变量：
 *   1. 数据库 trade_intents.pool_id 为活跃持仓池归属的唯一真相（含 PENDING_SUBMIT），跨重启自动恢复；
 *   2. 若某活跃持仓的 DB pool_id 与当前配置的 symbol -> pool 映射冲突，标记 POOL_MEMBERSHIP_DRIFT 并 fail-closed 禁开新仓；
 *   3. 强制执行五道预算：池级槽位上限、全局槽位上限、全局同向上限（支持 FAIR_SHARE 双池各留 1 槽）、
 *      组合开放风险硬顶（maxOpenRiskPct）与 池/全局剩余名义上限（含 C4 子上限防饿死 4h C1/P1）；
 *   4. 原子 claim() / release() 防止单轮多候选串行评估时重复占槽或透支名义。
 */
import type {
  LiveConfigFile,
  PoolDefinition,
  PoolId,
  PoolRoutingMode,
} from '../config.ts';
import { resolveMaxSlotNotionalPct, resolvePoolIdForSymbol } from '../config.ts';
import {
  intentNotionalUsd,
  intentOpenRiskUsd,
  type IntentRow,
} from '../db/ledger.ts';
import type { MultiStrategyId } from '../strategy/archetype.ts';
import type { GateReasonCode } from './guard.ts';

export type ActivePoolId = PoolId | 'LEGACY';

export interface PoolRuntimeView {
  id: PoolId;
  enabled: boolean;
  newEntriesEnabled: boolean;
  routingMode: PoolRoutingMode;
  symbols: string[];
  strategies: MultiStrategyId[];
  slotsUsed: number;
  slotLimit: number;
  usedNotionalPct: number;
  maxPoolNotionalPct: number;
  maxSlotNotionalPct: number;
  usedOpenRiskPct: number;
  priority: number;
  driftSymbols: string[];
}

export interface ArbitrateCandidateInput {
  symbol: string;
  poolId: ActivePoolId;
  strategyId: MultiStrategyId;
  direction: 'LONG' | 'SHORT';
  /** 计划单笔风险占比（已乘以 riskWeight 与降档系数） */
  plannedRiskPct: number;
  /** 同轮另一池是否也存在同方向候选（用于 FAIR_SHARE 各保留 1 个同向名额） */
  otherPoolHasSameDirCandidate?: boolean;
}

export interface ArbitrateDecision {
  allowed: boolean;
  reasonCode: GateReasonCode | null;
  detail: string;
  effectiveSlotCapPct: number;
  poolRemainingNotionalPct: number;
  globalRemainingNotionalPct: number;
  usedOpenRiskPctBefore: number;
  projectedOpenRiskPct: number;
  poolSlotsUsedBefore: number;
  poolSlotLimit: number;
  reservedFairShare: boolean;
}

interface PoolClaim {
  symbol: string;
  poolId: ActivePoolId;
  direction: 'LONG' | 'SHORT';
  strategyId: MultiStrategyId;
  notionalUsd: number;
  openRiskUsd: number;
}

export interface ArbitratorLimits {
  globalMaxSlots: number;
  globalMaxSameDir: number;
  globalMaxNotionalPct: number;
  maxOpenRiskPct: number | null;
  c4SubCapNotionalPct: number | null;
}

export function resolvePoolDefinition(live: LiveConfigFile, poolId: ActivePoolId): PoolDefinition | null {
  if (!live.pools?.enabled || poolId === 'LEGACY') return null;
  return poolId === 'CORE16' ? (live.pools.CORE16 ?? null) : (live.pools.OOS_4H ?? null);
}

/**
 * 逻辑双池仲裁器（每次扫描轮次基于最新 DB openIntents 构造，并通过 claim/release 原子更新内存占用）。
 */
export class PoolArbitrator {
  private readonly live: LiveConfigFile;
  private readonly sizingEquityUsd: number;
  private readonly limits: ArbitratorLimits;
  private readonly openRows: IntentRow[];
  private readonly exchangeOrphanNotionalUsd: number;
  private readonly driftSymbols = new Set<string>();
  private readonly claims: PoolClaim[] = [];

  constructor(options: {
    live: LiveConfigFile;
    sizingEquityUsd: number;
    openIntents: IntentRow[];
    exchangeOrphanNotionalUsd?: number;
    limitsOverride?: Partial<ArbitratorLimits>;
  }) {
    this.live = options.live;
    this.sizingEquityUsd = Math.max(1e-9, options.sizingEquityUsd);
    this.openRows = [...options.openIntents];
    this.exchangeOrphanNotionalUsd = Math.max(0, options.exchangeOrphanNotionalUsd ?? 0);
    this.limits = {
      globalMaxSlots: options.limitsOverride?.globalMaxSlots ?? options.live.maxConcurrentPositions,
      globalMaxSameDir: options.limitsOverride?.globalMaxSameDir ?? options.live.multiStrategy.maxSameDirectionPositions,
      globalMaxNotionalPct: options.limitsOverride?.globalMaxNotionalPct ?? options.live.maxNotionalPct,
      maxOpenRiskPct: options.limitsOverride?.maxOpenRiskPct ?? options.live.maxOpenRiskPct ?? null,
      c4SubCapNotionalPct:
        options.limitsOverride?.c4SubCapNotionalPct ?? options.live.executionGuard?.c4SubCapNotionalPct ?? null,
    };

    // 启动/扫描前校验 DB pool_id 与当前配置的币种归属一致性
    if (this.live.pools?.enabled) {
      for (const row of this.openRows) {
        const dbPool = (row.pool_id ?? 'LEGACY') as ActivePoolId;
        if (dbPool === 'LEGACY') continue;
        const cfgPool = resolvePoolIdForSymbol(this.live, row.symbol);
        if (cfgPool !== dbPool) {
          this.driftSymbols.add(row.symbol);
        }
      }
    }
  }

  hasDrift(symbol: string): boolean {
    return this.driftSymbols.has(symbol);
  }

  allDriftSymbols(): string[] {
    return [...this.driftSymbols];
  }

  private globalOpenCount(): number {
    return this.openRows.length + this.claims.length;
  }

  private globalSameDirCount(direction: 'LONG' | 'SHORT'): number {
    const targetSide = direction === 'LONG' ? 'BUY' : 'SELL';
    let count = 0;
    for (const row of this.openRows) {
      if (row.side === targetSide) count += 1;
    }
    for (const c of this.claims) {
      if (c.direction === direction) count += 1;
    }
    return count;
  }

  private poolOpenCount(poolId: ActivePoolId): number {
    let count = 0;
    for (const row of this.openRows) {
      if ((row.pool_id ?? 'LEGACY') === poolId) count += 1;
    }
    for (const c of this.claims) {
      if (c.poolId === poolId) count += 1;
    }
    return count;
  }

  private poolSameDirCount(poolId: ActivePoolId, direction: 'LONG' | 'SHORT'): number {
    const targetSide = direction === 'LONG' ? 'BUY' : 'SELL';
    let count = 0;
    for (const row of this.openRows) {
      if ((row.pool_id ?? 'LEGACY') === poolId && row.side === targetSide) count += 1;
    }
    for (const c of this.claims) {
      if (c.poolId === poolId && c.direction === direction) count += 1;
    }
    return count;
  }

  private globalUsedNotionalUsd(): number {
    let sum = this.exchangeOrphanNotionalUsd;
    for (const row of this.openRows) sum += intentNotionalUsd(row);
    for (const c of this.claims) sum += c.notionalUsd;
    return sum;
  }

  private poolUsedNotionalUsd(poolId: ActivePoolId): number {
    let sum = 0;
    for (const row of this.openRows) {
      if ((row.pool_id ?? 'LEGACY') === poolId) sum += intentNotionalUsd(row);
    }
    for (const c of this.claims) {
      if (c.poolId === poolId) sum += c.notionalUsd;
    }
    return sum;
  }

  private c4UsedNotionalUsd(): number {
    let sum = 0;
    for (const row of this.openRows) {
      if (row.strategy_id === 'chan_mtf_c4_1h') sum += intentNotionalUsd(row);
    }
    for (const c of this.claims) {
      if (c.strategyId === 'chan_mtf_c4_1h') sum += c.notionalUsd;
    }
    return sum;
  }

  private globalUsedOpenRiskUsd(): number {
    let sum = 0;
    for (const row of this.openRows) sum += intentOpenRiskUsd(row);
    for (const c of this.claims) sum += c.openRiskUsd;
    return sum;
  }

  /** 评估某候选是否获准入场，并返回精确的有效单槽名义上限。 */
  evaluate(cand: ArbitrateCandidateInput): ArbitrateDecision {
    const usedOpenRiskPct = this.globalUsedOpenRiskUsd() / this.sizingEquityUsd;
    const projectedOpenRiskPct = usedOpenRiskPct + Math.max(0, cand.plannedRiskPct);
    const globalUsedNotionalPct = this.globalUsedNotionalUsd() / this.sizingEquityUsd;
    const globalRemainingNotionalPct = Math.max(0, this.limits.globalMaxNotionalPct - globalUsedNotionalPct);

    const poolDef = resolvePoolDefinition(this.live, cand.poolId);
    const poolSlotsUsed = this.poolOpenCount(cand.poolId);
    const poolSlotLimit = poolDef ? poolDef.maxConcurrentPositions : this.limits.globalMaxSlots;
    const poolMaxNotionalPct = poolDef?.maxPoolNotionalPct ?? this.limits.globalMaxNotionalPct;
    const poolUsedNotionalPct = poolDef ? this.poolUsedNotionalUsd(cand.poolId) / this.sizingEquityUsd : globalUsedNotionalPct;
    const poolRemainingNotionalPct = Math.max(0, poolMaxNotionalPct - poolUsedNotionalPct);

    const deny = (code: GateReasonCode, detail: string, reservedFairShare = false): ArbitrateDecision => ({
      allowed: false,
      reasonCode: code,
      detail,
      effectiveSlotCapPct: 0,
      poolRemainingNotionalPct,
      globalRemainingNotionalPct,
      usedOpenRiskPctBefore: usedOpenRiskPct,
      projectedOpenRiskPct,
      poolSlotsUsedBefore: poolSlotsUsed,
      poolSlotLimit,
      reservedFairShare,
    });

    // 0. 池归属漂移硬拦截
    if (this.driftSymbols.has(cand.symbol)) {
      return deny('POOL_MEMBERSHIP_DRIFT', `币种 ${cand.symbol} 存在数据库 pool_id 与配置归属冲突，禁止新开仓`);
    }

    // 1. 池级新开仓开关（用于灰度放开与安全只平不开回滚）
    if (poolDef && !poolDef.newEntriesEnabled) {
      return deny('POOL_ENTRIES_DISABLED', `逻辑池 ${cand.poolId} 当前禁止新开仓（只管已有持仓）`);
    }

    // 2. 全局槽位检查
    if (this.globalOpenCount() >= this.limits.globalMaxSlots) {
      return deny(
        'MAX_CONCURRENT_POSITIONS',
        `全局并发槽位已满 (${this.globalOpenCount()}/${this.limits.globalMaxSlots})`,
      );
    }

    // 3. 池级槽位检查
    if (poolDef && poolSlotsUsed >= poolDef.maxConcurrentPositions) {
      return deny(
        'POOL_SLOT_FULL',
        `逻辑池 ${cand.poolId} 槽位已满 (${poolSlotsUsed}/${poolDef.maxConcurrentPositions})`,
      );
    }

    // 4. 全局同向限额 + FAIR_SHARE 跨池保留检查
    const sameDirNow = this.globalSameDirCount(cand.direction);
    if (sameDirNow >= this.limits.globalMaxSameDir) {
      return deny(
        'GLOBAL_SAME_DIRECTION_CAP',
        `全局同向(${cand.direction})已达上限 (${sameDirNow}/${this.limits.globalMaxSameDir})`,
      );
    }

    let reservedFairShare = false;
    if (
      this.live.pools?.enabled &&
      this.live.pools.arbitration === 'FAIR_SHARE' &&
      cand.poolId !== 'LEGACY' &&
      cand.otherPoolHasSameDirCandidate
    ) {
      const otherPool: PoolId = cand.poolId === 'CORE16' ? 'OOS_4H' : 'CORE16';
      const otherDef = resolvePoolDefinition(this.live, otherPool);
      const otherCanOpen =
        otherDef !== null &&
        otherDef.newEntriesEnabled &&
        this.poolOpenCount(otherPool) < otherDef.maxConcurrentPositions;
      const otherSameDir = this.poolSameDirCount(otherPool, cand.direction);
      const remainingSameDirAfterThis = this.limits.globalMaxSameDir - (sameDirNow + 1);
      // 若另一池尚无该方向持仓且本轮有同向候选，则必须至少留出 1 个同向名额给另一池
      if (otherCanOpen && otherSameDir === 0 && remainingSameDirAfterThis < 1) {
        reservedFairShare = true;
        return deny(
          'GLOBAL_SAME_DIRECTION_CAP',
          `FAIR_SHARE 保留 1 个 ${cand.direction} 名额给 ${otherPool}（当前全局同向 ${sameDirNow}/${this.limits.globalMaxSameDir}）`,
          true,
        );
      }
    }

    // 5. 组合开放风险硬顶检查（防 1.0% × 6 槽击穿 20% 熔断）
    if (this.limits.maxOpenRiskPct !== null && projectedOpenRiskPct > this.limits.maxOpenRiskPct + 1e-6) {
      return deny(
        'OPEN_RISK_CAP',
        `组合开放风险越界: 当前 ${(usedOpenRiskPct * 100).toFixed(2)}% + 新单 ${(cand.plannedRiskPct * 100).toFixed(2)}% > 硬顶 ${(this.limits.maxOpenRiskPct * 100).toFixed(2)}%`,
      );
    }

    // 6. 单槽/池/全局/C4 子名义上限综合裁剪
    const baseSlotCap = resolveMaxSlotNotionalPct(this.live, poolDef);
    let effectiveSlotCapPct = Math.min(baseSlotCap, poolRemainingNotionalPct, globalRemainingNotionalPct);

    if (cand.strategyId === 'chan_mtf_c4_1h') {
      const c4Cap = poolDef?.c4SubCapNotionalPct ?? this.limits.c4SubCapNotionalPct;
      if (c4Cap !== null && c4Cap !== undefined) {
        const c4RemainingPct = Math.max(0, c4Cap - this.c4UsedNotionalUsd() / this.sizingEquityUsd);
        effectiveSlotCapPct = Math.min(effectiveSlotCapPct, c4RemainingPct);
      }
    }

    if (effectiveSlotCapPct <= 1e-6) {
      return deny(
        'GLOBAL_NOTIONAL_CAP',
        `剩余名义不足: poolRem=${(poolRemainingNotionalPct * 100).toFixed(1)}%, globalRem=${(globalRemainingNotionalPct * 100).toFixed(1)}%`,
      );
    }

    return {
      allowed: true,
      reasonCode: null,
      detail: `ARBITRATED_OK(pool=${cand.poolId}, slotCap=${(effectiveSlotCapPct * 100).toFixed(1)}%, openRisk=${(projectedOpenRiskPct * 100).toFixed(2)}%)`,
      effectiveSlotCapPct,
      poolRemainingNotionalPct,
      globalRemainingNotionalPct,
      usedOpenRiskPctBefore: usedOpenRiskPct,
      projectedOpenRiskPct,
      poolSlotsUsedBefore: poolSlotsUsed,
      poolSlotLimit,
      reservedFairShare,
    };
  }

  /** 原子占位：下单前锁定内存槽位与名义，防止同轮后续候选透支。 */
  claim(claim: PoolClaim): void {
    this.claims.push(claim);
  }

  /** 若下单失败/未落库，释放内存占位。 */
  release(symbol: string): void {
    const idx = this.claims.findIndex((c) => c.symbol === symbol);
    if (idx >= 0) this.claims.splice(idx, 1);
  }

  /** 输出控制台与日志所需的逐池运行态快照。 */
  snapshotViews(): PoolRuntimeView[] {
    if (!this.live.pools?.enabled) return [];
    const views: PoolRuntimeView[] = [];
    for (const id of ['CORE16', 'OOS_4H'] as const) {
      const def = resolvePoolDefinition(this.live, id);
      if (!def) continue;
      const usedNotional = this.poolUsedNotionalUsd(id);
      let usedRisk = 0;
      for (const row of this.openRows) {
        if ((row.pool_id ?? 'LEGACY') === id) usedRisk += intentOpenRiskUsd(row);
      }
      for (const c of this.claims) {
        if (c.poolId === id) usedRisk += c.openRiskUsd;
      }
      views.push({
        id,
        enabled: true,
        newEntriesEnabled: def.newEntriesEnabled,
        routingMode: def.routingMode,
        symbols: [...def.symbols],
        strategies: [...def.strategies],
        slotsUsed: this.poolOpenCount(id),
        slotLimit: def.maxConcurrentPositions,
        usedNotionalPct: Number((usedNotional / this.sizingEquityUsd).toFixed(4)),
        maxPoolNotionalPct: def.maxPoolNotionalPct ?? this.limits.globalMaxNotionalPct,
        maxSlotNotionalPct: resolveMaxSlotNotionalPct(this.live, def),
        usedOpenRiskPct: Number((usedRisk / this.sizingEquityUsd).toFixed(4)),
        priority: def.priority,
        driftSymbols: [...this.driftSymbols].filter((s) => def.symbols.includes(s)),
      });
    }
    return views;
  }
}
