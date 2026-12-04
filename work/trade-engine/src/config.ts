/**
 * Zod 强类型配置校验（契约 §二 目录结构 / §四 4.1）。
 *
 * 两层来源：
 *   1. config/ai-live.json —— 200U 风控常量、标的池、AI 超时与 Prompt 版本号（硬编码兜底，AI 无权覆盖）
 *   2. .env —— 密钥与模式开关（.env 绝不入库）
 *
 * 安全铁律：
 *   - 默认 mode = "PAPER"，LIVE 必须同时满足 config.mode === "LIVE" 与
 *     CONFIRM_LIVE_TRADING === "I_UNDERSTAND_THE_RISK"，否则启动直接失败。
 *   - PAPER 模式的 baseUrl 不得指向生产 fapi.binance.com；LIVE 模式必须指向生产域名。
 *   - MVP 杠杆固定 1×，任何其它配置一律视为配置错误。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import dotenv from 'dotenv';

export const LIVE_CONFIRMATION = 'I_UNDERSTAND_THE_RISK';
export const PRODUCTION_HOST = 'fapi.binance.com';
export const TESTNET_HOST = 'testnet.binancefuture.com';

export type EngineMode = 'PAPER' | 'LIVE';

const SymbolConfigSchema = z.object({
  symbol: z.string().min(3).regex(/^[A-Z0-9]+USDT$/),
  enabled: z.boolean().default(true),
  timeframe: z.enum(['1h', '4h']).default('1h'),
  higherTimeframe: z.enum(['4h', '1d']).default('4h'),
});

export const DonchianTrendConfigSchema = z.object({
  donchianN: z.number().int().min(10).max(200).default(55),
  slAtr: z.number().positive().max(20).default(2.0),
  trailAtr: z.number().positive().max(20).default(3.0),
  htfFilter: z.enum(['HTF_EMA', 'OFF']).default('HTF_EMA'),
  cooldownBars: z.number().int().min(0).max(48).default(2),
  trailingStopEnabled: z.boolean().default(true),
});

export const ChanTrendC1ConfigSchema = z.object({
  donchianN: z.number().int().min(20).max(120).default(45),
  doubleCenterGate: z.boolean().default(true),
  htfFilter: z.enum(['HTF_EMA', 'OFF']).default('HTF_EMA'),
  slAtr: z.number().positive().max(10).default(2.0),
  shortTrailAtr: z.number().positive().max(10).default(2.8),
  centerProtectAtr: z.number().min(0).max(5).default(0.5),
  divergenceTrimEnabled: z.boolean().default(true),
  divergenceTrimMinR: z.number().positive().max(20).default(3.0),
  divergenceTrimFraction: z.number().gt(0).lt(1).default(0.5),
  postTrimTrailAtr: z.number().positive().max(10).default(1.8),
  cooldownBars: z.number().int().min(0).max(48).default(2),
});

export const MultiStrategyIdSchema = z.enum([
  'chan_trend_c1_4h',
  'chan_pullback_p1_4h',
  'chan_mtf_c4_1h',
  'impulse_f1_1h',
]);

export const MultiStrategyConfigSchema = z.object({
  preset: z.enum(['M3_QUAD', 'M2_TRIPLE', 'M1_4H_DUAL']).nullable().default('M3_QUAD'),
  routingMode: z.enum(['ARCHETYPE_AUTO', 'MANUAL_MATRIX']).default('ARCHETYPE_AUTO'),
  enabledStrategies: z
    .array(MultiStrategyIdSchema)
    .default(['chan_trend_c1_4h', 'chan_pullback_p1_4h', 'chan_mtf_c4_1h', 'impulse_f1_1h']),
  maxSameDirectionPositions: z.number().int().min(1).max(3).default(2),
  strategyBudgets: z
    .record(
      z.string(),
      z.object({
        riskWeight: z.number().gt(0).lte(2).optional(),
        priority: z.number().int().min(1).max(100).optional(),
      }),
    )
    .default({}),
  symbolOverrides: z
    .record(
      z.string(),
      z.object({
        enabled: z.boolean().optional(),
        strategies: z.array(MultiStrategyIdSchema).optional(),
      }),
    )
    .default({}),
  p1: z
    .object({
      zoneAboveAtr: z.number().positive().max(3).default(0.6),
      zoneBelowAtr: z.number().positive().max(3).default(0.8),
      takerBuyMin: z.number().min(0.5).max(0.8).default(0.54),
      slAtr: z.number().positive().max(8).default(1.8),
      trailAtr: z.number().positive().max(10).default(3.0),
      centerProtectAtr: z.number().min(0).max(5).default(0.5),
      cooldownBars: z.number().int().min(0).max(48).default(2),
    })
    .default({
      zoneAboveAtr: 0.6,
      zoneBelowAtr: 0.8,
      takerBuyMin: 0.54,
      slAtr: 1.8,
      trailAtr: 3.0,
      centerProtectAtr: 0.5,
      cooldownBars: 2,
    }),
  c4: z
    .object({
      slAtr1h: z.number().positive().max(8).default(1.8),
      trailAtr4h: z.number().positive().max(10).default(3.0),
      takerBuyMin: z.number().min(0.5).max(0.8).default(0.54),
      maxLongFundingBps: z.number().positive().max(20).default(3.0),
      minShortFundingBps: z.number().negative().min(-20).default(-2.0),
      cooldownBars: z.number().int().min(0).max(48).default(3),
    })
    .default({
      slAtr1h: 1.8,
      trailAtr4h: 3.0,
      takerBuyMin: 0.54,
      maxLongFundingBps: 3.0,
      minShortFundingBps: -2.0,
      cooldownBars: 3,
    }),
  f1: z
    .object({
      bodyAtrMin: z.number().positive().max(6).default(2.2),
      slAtr: z.number().positive().max(8).default(2.0),
      maxHoldHours: z.number().int().min(4).max(48).default(16),
      cooldownBars: z.number().int().min(0).max(48).default(2),
    })
    .default({
      bodyAtrMin: 2.2,
      slAtr: 2.0,
      maxHoldHours: 16,
      cooldownBars: 2,
    }),
});

export type PoolId = 'CORE16' | 'OOS_4H';
export type PoolRoutingMode = 'ARCHETYPE_AUTO' | 'UNIFORM';

export const PoolDefinitionSchema = z.object({
  symbols: z.array(z.string().min(3).regex(/^[A-Z0-9]+USDT$/)).min(1),
  routingMode: z.enum(['ARCHETYPE_AUTO', 'UNIFORM']).default('ARCHETYPE_AUTO'),
  strategies: z.array(MultiStrategyIdSchema).min(1),
  maxConcurrentPositions: z.number().int().min(1).max(6),
  maxSlotNotionalPct: z.number().gt(0).lte(0.7).optional(),
  maxPoolNotionalPct: z.number().gt(0).lte(1.0).optional(),
  c4SubCapNotionalPct: z.number().gt(0).lte(0.7).optional(),
  riskPerTradePct: z.number().gt(0).lt(0.5).optional(),
  newEntriesEnabled: z.boolean().default(true),
  priority: z.number().int().min(1).max(1000).default(100),
});

export type PoolDefinition = z.infer<typeof PoolDefinitionSchema>;

export const PoolsConfigSchema = z.object({
  enabled: z.boolean().default(false),
  arbitration: z.enum(['FAIR_SHARE', 'PRIORITY']).default('FAIR_SHARE'),
  CORE16: PoolDefinitionSchema.optional(),
  OOS_4H: PoolDefinitionSchema.optional(),
});

export type PoolsConfig = z.infer<typeof PoolsConfigSchema>;

export const DegradeGuardConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** 黄灯深尾触发阈值（MTM 回撤小数，默认 0.12 = 12%） */
  yellowMtmDdPct: z.number().gt(0).lt(1).default(0.12),
  /** 红灯防熔断阈值（MTM 回撤小数，默认 0.15 = 15%，须严格小于 maxTotalDrawdownPct） */
  redMtmDdPct: z.number().gt(0).lt(1).default(0.15),
  /** 黄灯连续确认小时数（防单针误触，默认 2h） */
  yellowConfirmHours: z.number().int().min(1).max(24).default(2),
  /** 黄灯压缩总并发槽位（保留单笔风险 0.5% 防 minNotional 逆向选择，默认 3 槽） */
  yellowMaxSlots: z.number().int().min(1).max(6).default(3),
  /** 黄灯压缩同向最大持仓数（默认 2） */
  yellowMaxSameDir: z.number().int().min(1).max(3).default(2),
  /** 黄灯单笔风险乘数（默认 1.0：采用缩槽而非砍半仓；设为 <1 时同步缩减风险） */
  yellowRiskMultiplier: z.number().gt(0).lte(1).default(1.0),
  /** 红灯是否禁止新开仓（默认 true，保留在途止损管理） */
  redBlocksNewEntries: z.boolean().default(true),
  /** 复档回滞目标（MTM 回撤收复至 <= yellow - hysteresis，默认 0.04 即 8%） */
  recoveryHysteresisPct: z.number().gt(0).lt(0.5).default(0.04),
  /** 复档连续稳定小时数（默认 48h，防抖动） */
  recoveryHours: z.number().int().min(1).max(336).default(48),
  /** MTM 采样最大容忍过期时间（默认 2h，过期则 fail-closed 禁新开仓） */
  staleSampleMaxAgeMs: z.number().int().min(60_000).default(7_200_000),
  /** 近 10 笔滑点超过模型倍数的运营黄灯阈值（默认 2.0×） */
  slippageAlertMult: z.number().gt(1).max(10).default(2.0),
  /** 3 日平均资金费率拖累运营黄灯阈值（bps/日，默认 25） */
  dailyFundingDragBps: z.number().gt(0).max(200).default(25),
});

export type DegradeGuardConfig = z.infer<typeof DegradeGuardConfigSchema>;

export const ExecutionGuardConfigSchema = z.object({
  /** 下单前保证金安全缓冲比例（默认 0.15 = 15%） */
  marginBufferPct: z.number().min(0).lte(0.5).default(0.15),
  /** 2× 逐仓成交后强平距离必须 >= liquidationSafetyMultiple × 止损距离（默认 2.0×） */
  liquidationSafetyMultiple: z.number().gte(1.5).lte(10).default(2.0),
  /** 单轮扫描最多新开仓笔数（防 40 币同时触发串行跨越有效期，默认 2） */
  maxNewEntriesPerScan: z.number().int().min(1).max(6).default(2),
  /** C4 子策略名义上限（防高频 C4 饿死 4h C1/P1，缺省不限制） */
  c4SubCapNotionalPct: z.number().gt(0).lte(0.7).optional(),
  /** 全局每分钟 API 权重软/硬上限（防 40 币峰值触及币安 2400/min 红线） */
  rateLimitSoftWeightPerMin: z.number().int().min(400).max(2200).default(1800),
  rateLimitHardWeightPerMin: z.number().int().min(600).max(2300).default(2100),
});

export type ExecutionGuardConfig = z.infer<typeof ExecutionGuardConfigSchema>;

export const WidePortfolioConfigSchema = z
  .object({
    topN: z.number().int().min(20).max(200).default(120),
    minDailyQuoteVolUsd: z.number().positive().default(10_000_000),
    minAgeBars: z.number().int().min(180).default(360),
    delistGuardDays: z.number().int().min(1).max(30).default(7),
    freshnessMinRatio: z.number().min(0.8).max(1.0).default(0.95),
    legAWeight: z.number().min(0).max(1).default(0.65),
    legBWeight: z.number().min(0).max(1).default(0.35),
    legAMaxPositions: z.number().int().min(1).max(36).default(15),
    legAMaxGross: z.number().min(0.1).max(1.0).default(0.9),
    legAMaxNet: z.number().min(0).max(1.0).default(0.45),
    legAEntryThreshold: z.number().min(0).max(1).default(0.6),
    legAExitThreshold: z.number().min(0).max(1).default(0.1),
    legAExcludeVolTopPct: z.number().min(0).max(1).default(0.05),
    legBKPerSide: z.number().int().min(0).max(20).default(5),
    legBBufferRank: z.number().int().min(0).max(60).default(15),
    legBMaxGross: z.number().min(0).max(1.0).default(0.8),
    legBExcludeVolTopPct: z.number().min(0).max(1).default(0.1),
    rebalanceHoursA: z.number().int().min(4).max(48).default(12),
    rebalanceHoursB: z.number().int().min(12).max(168).default(48),
    executionDelayMinutes: z.number().int().min(0).max(30).default(4),
    executionJitterMaxSeconds: z.number().int().min(0).max(60).default(30),
    postOnlyChaseSeconds: z.number().int().min(0).max(60).default(15),
    postOnlyRepriceIntervalMs: z.number().int().min(500).max(10_000).default(3000),
    maxSpreadBps: z.number().min(5).max(100).default(30),
    driftBandPct: z.number().min(0.05).max(0.5).default(0.28),
    minOrderNotionalFloorUsd: z.number().min(5).default(10),
    excludeMinNotionalAboveUsd: z.number().min(5).default(100),
    targetAnnVol: z.number().min(0.05).max(0.3).default(0.11),
    volLookbackBars: z.number().int().min(60).max(240).default(120),
    minVolScale: z.number().min(0.1).max(1.0).default(0.25),
    catastrophicStopPct: z.number().min(0.1).max(0.4).default(0.25),
    emergencyKillDdPct: z.number().min(0.15).max(0.3).default(0.22),
    slippageAlertBps: z.number().min(10).max(50).default(22),
    stopProtocol: z.enum(['CLOSE_POSITION', 'EXPLICIT_QTY']).default('EXPLICIT_QTY'),
  })
  .superRefine((cfg, ctx) => {
    if (Math.abs(cfg.legAWeight + cfg.legBWeight - 1) > 1e-6) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['legBWeight'],
        message: `legAWeight + legBWeight 必须等于 1（当前 ${cfg.legAWeight + cfg.legBWeight}）`,
      });
    }
  });

export type WidePortfolioConfig = z.infer<typeof WidePortfolioConfigSchema>;

export const STRATEGY_IDS = [
  'chan_forecast',
  'donchian_trend_4h',
  'chan_trend_c1_4h',
  'multi_strategy',
  'wide_portfolio_b',
] as const;
export type StrategyId = (typeof STRATEGY_IDS)[number];

const LiveConfigFileSchemaInternal = z
  .object({
    configVersion: z.string().min(1),
    mode: z.enum(['PAPER', 'LIVE']).default('PAPER'),
    strategy: z.enum(STRATEGY_IDS).default('chan_forecast'),
    aiPolicy: z.enum(['LEGACY', 'OFF', 'GRAY_ZONE']).default('LEGACY'),
    /**
     * AI_VETO：AI 拥有最终否决权（默认，安全模式）。
     * PLAN_FIRST：工作台计划触发即按风控下单，AI 并行评估并回填记录，不阻塞、不否决。
     */
    decisionPolicy: z.enum(['AI_VETO', 'PLAN_FIRST']).default('AI_VETO'),
    accountEquityUsd: z.number().positive(),
    /** 可选：实盘交易预算硬上限（USD）。设置后算仓与风控水位按 min(交易所真实权益, equityCapUsd) 计算，其余留作现金安全垫。 */
    equityCapUsd: z.number().positive().nullable().default(null),
    equitySource: z.enum(['CONFIG', 'EXCHANGE']).default('CONFIG'),
    leverage: z.union([z.literal(1), z.literal(2)]).default(1),
    marginType: z.literal('ISOLATED'),
    positionMode: z.literal('ONE_WAY'),
    maxConcurrentPositions: z.number().int().min(1).max(36),
    riskPerTradePct: z.number().gt(0).lt(0.5),
    /** 无论 1× 或 2×（保证金缓冲），组合总名义硬顶严锁 <= 1.00（1× <= 0.90，2× <= 1.00）。 */
    maxNotionalPct: z.number().gt(0).lte(1.0),
    /** 可选：单槽名义上限（解耦原 30% 硬编码；缺省走旧兼容公式 min(0.45, maxNotionalPct / min(slots, 3))）。 */
    maxSlotNotionalPct: z.number().gt(0).lte(0.7).optional(),
    /** 可选：组合开放风险硬顶（所有持仓到止损的风险占比总和，双池建议 <= 0.025）。 */
    maxOpenRiskPct: z.number().gt(0).lte(0.05).optional(),
    /** 可选：单进程逻辑双池配额配置（默认关闭，向后兼容单池）。 */
    pools: PoolsConfigSchema.optional(),
    /** 可选：深尾保命型 MTM 降档状态机配置（默认关闭，向后兼容）。 */
    degradeGuard: DegradeGuardConfigSchema.optional(),
    /** 可选：2× 保证金/强平/扫描限流保护配置。 */
    executionGuard: ExecutionGuardConfigSchema.optional(),
    /** 宽池目标权重策略参数；strategy=wide_portfolio_b 时必填。 */
    widePortfolio: WidePortfolioConfigSchema.optional(),
    estimatedRoundTripCostPct: z.number().gt(0).lt(0.1),
    maxDailyLossPct: z.number().gt(0).lt(1),
    maxTotalDrawdownPct: z.number().gt(0).lt(1),
    maxConsecutiveLosses: z.number().int().min(1),
    cooldownHours: z.number().gt(0),
    /** 冻结计划生命周期：生成 → 后续收盘确认 → 一次性消费。 */
    planLifecycle: z.boolean().default(false),
    planTtlBars: z.number().int().min(1).max(48).default(12),
    stopCooldownBars: z.number().int().min(0).max(48).default(4),
    /** 预留：当前实现仅在 gate 放行后调用 AI；'everyBar' 尚未启用。 */
    aiTriggerMode: z.enum(['trigger', 'everyBar']).default('trigger'),
    /** market：收盘确认后市价入场；limit：在入场区（触发价）挂限价单等待成交。 */
    entryMode: z.enum(['market', 'limit']).default('market'),
    /** 计划方向与 4h 高周期方向相反时直接跳过（作者原则：不要与大趋势反着干）。 */
    counterTrendGuard: z.boolean().default(true),
    entryDeviation: z.object({
      atrMultiplier: z.number().gt(0),
      stopDistanceMultiplier: z.number().gt(0),
    }),
    donchianTrend: DonchianTrendConfigSchema.default({
      donchianN: 55,
      slAtr: 2.0,
      trailAtr: 3.0,
      htfFilter: 'HTF_EMA',
      cooldownBars: 2,
      trailingStopEnabled: true,
    }),
    chanTrendC1: ChanTrendC1ConfigSchema.default({
      donchianN: 45,
      doubleCenterGate: true,
      htfFilter: 'HTF_EMA',
      slAtr: 2.0,
      shortTrailAtr: 2.8,
      centerProtectAtr: 0.5,
      divergenceTrimEnabled: true,
      divergenceTrimMinR: 3.0,
      divergenceTrimFraction: 0.5,
      postTrimTrailAtr: 1.8,
      cooldownBars: 2,
    }),
    multiStrategy: MultiStrategyConfigSchema.default({
      preset: 'M3_QUAD',
      routingMode: 'ARCHETYPE_AUTO',
      enabledStrategies: ['chan_trend_c1_4h', 'chan_pullback_p1_4h', 'chan_mtf_c4_1h', 'impulse_f1_1h'],
      maxSameDirectionPositions: 2,
      strategyBudgets: {},
      symbolOverrides: {},
      p1: {
        zoneAboveAtr: 0.6,
        zoneBelowAtr: 0.8,
        takerBuyMin: 0.54,
        slAtr: 1.8,
        trailAtr: 3.0,
        centerProtectAtr: 0.5,
        cooldownBars: 2,
      },
      c4: {
        slAtr1h: 1.8,
        trailAtr4h: 3.0,
        takerBuyMin: 0.54,
        maxLongFundingBps: 3.0,
        minShortFundingBps: -2.0,
        cooldownBars: 3,
      },
      f1: {
        bodyAtrMin: 2.2,
        slAtr: 2.0,
        maxHoldHours: 16,
        cooldownBars: 2,
      },
    }),
    minConfidence: z.number().min(0).max(1),
    symbols: z.array(SymbolConfigSchema).default([]),
    analysisWindowBars: z.number().int().min(200),
    entryDelayMs: z.number().int().min(0),
    staleGuard: z.object({
      closeDelayToleranceMs: z.number().int().min(0),
      consecutiveErrorsToHalt: z.number().int().min(1),
      recoveryCycles: z.number().int().min(1),
    }),
    reconcileIntervalMs: z.number().int().min(1000),
    protection: z.object({
      stopLossRetries: z.number().int().min(1).max(10),
      retryDelayMs: z.number().int().min(0),
      workingType: z.literal('MARK_PRICE'),
      nakedPositionMaxMs: z.number().int().min(0),
    }),
    ai: z.object({
      baseUrl: z.string().min(1),
      model: z.string().min(1),
      temperature: z.number().min(0).max(2),
      maxTokens: z.number().int().min(16),
      timeoutMs: z.number().int().min(1000).max(120000),
      promptVersion: z.string().min(1),
      schemaVersion: z.literal('v1'),
      maxFeatureTokens: z.number().int().min(500),
    }),
    counterfactual: z.object({
      settleAfterHours: z.number().int().min(1),
      klineInterval: z.literal('5m'),
      roundTripCostBps: z.number().gt(0).max(200),
      intervalMs: z.number().int().min(60000),
    }),
    scheduler: z.object({
      barIntervalMs: z.number().int().positive(),
      entryOffsetMs: z.number().int().min(0),
      catchUpMaxBars: z.number().int().min(0),
    }),
  })
  .superRefine((cfg, ctx) => {
    const wide = cfg.strategy === 'wide_portfolio_b';

    if (wide) {
      if (!cfg.widePortfolio) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['widePortfolio'],
          message: 'strategy=wide_portfolio_b 时必须配置 widePortfolio',
        });
      }
      if (cfg.leverage !== 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['leverage'],
          message: '宽池模式硬锁 leverage=1',
        });
      }
      if (cfg.maxNotionalPct > 0.95 + 1e-9) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['maxNotionalPct'],
          message: `宽池模式 maxNotionalPct 不得超过 0.95（当前 ${cfg.maxNotionalPct}）`,
        });
      }
      if (cfg.accountEquityUsd / cfg.maxConcurrentPositions < 45 - 1e-9) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['accountEquityUsd'],
          message:
            `账户权益 / maxConcurrentPositions 必须 >= 45 USD，` +
            `当前 ${cfg.accountEquityUsd} / ${cfg.maxConcurrentPositions} = ${(cfg.accountEquityUsd / cfg.maxConcurrentPositions).toFixed(2)}`,
        });
      }
    } else {
      // 旧策略保持原始硬约束：最多 6 槽、至少 1 个币、1× 总名义 <= 0.90。
      if (cfg.maxConcurrentPositions > 6) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['maxConcurrentPositions'],
          message: `旧策略 maxConcurrentPositions 必须 <= 6（当前 ${cfg.maxConcurrentPositions}）`,
        });
      }
      if (cfg.symbols.length < 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['symbols'],
          message: '旧策略 symbols 至少需要 1 个币种',
        });
      }
      const maxAllowedNotional = cfg.leverage === 1 ? 0.9 : 1.0;
      if (cfg.maxNotionalPct > maxAllowedNotional + 1e-9) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['maxNotionalPct'],
          message: `${cfg.leverage}× 逐仓下 maxNotionalPct 不得超过 ${maxAllowedNotional}（当前 ${cfg.maxNotionalPct}）`,
        });
      }
    }

    // 2. 单槽名义上限不得大于组合总名义
    if (cfg.maxSlotNotionalPct !== undefined && cfg.maxSlotNotionalPct > cfg.maxNotionalPct + 1e-9) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['maxSlotNotionalPct'],
        message: `maxSlotNotionalPct (${cfg.maxSlotNotionalPct}) 不得大于 maxNotionalPct (${cfg.maxNotionalPct})`,
      });
    }

    // 3. 深尾降档门禁层级校验：0 < yellow < red < maxTotalDrawdownPct
    if (cfg.degradeGuard?.enabled) {
      const dg = cfg.degradeGuard;
      if (!(dg.yellowMtmDdPct < dg.redMtmDdPct && dg.redMtmDdPct < cfg.maxTotalDrawdownPct)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['degradeGuard'],
          message: `degradeGuard 须满足 yellow (${dg.yellowMtmDdPct}) < red (${dg.redMtmDdPct}) < maxTotalDrawdownPct (${cfg.maxTotalDrawdownPct})`,
        });
      }
      if (dg.recoveryHysteresisPct >= dg.yellowMtmDdPct) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['degradeGuard', 'recoveryHysteresisPct'],
          message: `recoveryHysteresisPct (${dg.recoveryHysteresisPct}) 必须小于 yellowMtmDdPct (${dg.yellowMtmDdPct})`,
        });
      }
    }

    // 4. 逻辑双池严格校验
    if (cfg.pools?.enabled) {
      const core = cfg.pools.CORE16;
      const oos = cfg.pools.OOS_4H;
      if (!core || !oos) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['pools'],
          message: 'pools.enabled=true 时必须同时配置 CORE16 与 OOS_4H',
        });
        return;
      }

      const topSymbols = new Set(cfg.symbols.map((s) => s.symbol));
      const coreSet = new Set(core.symbols);
      for (const sym of core.symbols) {
        if (!topSymbols.has(sym)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['pools', 'CORE16', 'symbols'],
            message: `CORE16 币种 ${sym} 未出现在顶层 symbols 中`,
          });
        }
      }
      for (const sym of oos.symbols) {
        if (!topSymbols.has(sym)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['pools', 'OOS_4H', 'symbols'],
            message: `OOS_4H 币种 ${sym} 未出现在顶层 symbols 中`,
          });
        }
        if (coreSet.has(sym)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['pools', 'OOS_4H', 'symbols'],
            message: `CORE16 与 OOS_4H 币种必须严格互斥，重复币种: ${sym}`,
          });
        }
      }

      if (core.maxConcurrentPositions + oos.maxConcurrentPositions > cfg.maxConcurrentPositions) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['pools'],
          message: `双池槽位之和 (${core.maxConcurrentPositions + oos.maxConcurrentPositions}) 不得超过全局 maxConcurrentPositions (${cfg.maxConcurrentPositions})`,
        });
      }

      // 策略隔离校验：CORE16 禁止过拟合 F1；OOS_4H 仅允许纯 4h C1+P1 且强制 UNIFORM
      if (core.strategies.includes('impulse_f1_1h')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['pools', 'CORE16', 'strategies'],
          message: 'CORE16 禁止启用已下线的 impulse_f1_1h',
        });
      }
      for (const s of oos.strategies) {
        if (s !== 'chan_trend_c1_4h' && s !== 'chan_pullback_p1_4h') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['pools', 'OOS_4H', 'strategies'],
            message: `OOS_4H 仅允许纯 4h 策略 (chan_trend_c1_4h / chan_pullback_p1_4h)，禁止 ${s}`,
          });
        }
      }
      if (oos.routingMode !== 'UNIFORM') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['pools', 'OOS_4H', 'routingMode'],
          message: 'OOS_4H 必须使用 UNIFORM 路由（避免旧 ARCHETYPE_AUTO 静默禁用 C 类 P1）',
        });
      }

      // 池级名义校验
      const corePoolNotional = core.maxPoolNotionalPct ?? cfg.maxNotionalPct;
      const oosPoolNotional = oos.maxPoolNotionalPct ?? cfg.maxNotionalPct;
      if (core.maxPoolNotionalPct !== undefined && oos.maxPoolNotionalPct !== undefined) {
        if (corePoolNotional + oosPoolNotional > cfg.maxNotionalPct + 1e-9) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['pools'],
            message: `双池名义配额之和 (${(corePoolNotional + oosPoolNotional).toFixed(2)}) 不得超过全局 maxNotionalPct (${cfg.maxNotionalPct})`,
          });
        }
      }
      for (const [poolName, pool] of [
        ['CORE16', core],
        ['OOS_4H', oos],
      ] as const) {
        if (pool.maxSlotNotionalPct !== undefined && pool.maxSlotNotionalPct > cfg.maxNotionalPct + 1e-9) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['pools', poolName, 'maxSlotNotionalPct'],
            message: `${poolName}.maxSlotNotionalPct 不得大于全局 maxNotionalPct`,
          });
        }
      }

      // 组合开放风险硬顶校验（防 1.0% × 6 槽 越界击穿 20% 硬熔断）
      if (cfg.maxOpenRiskPct !== undefined) {
        const coreRisk = core.riskPerTradePct ?? cfg.riskPerTradePct;
        const oosRisk = oos.riskPerTradePct ?? cfg.riskPerTradePct;
        const theoreticalMaxOpenRisk =
          core.maxConcurrentPositions * coreRisk + oos.maxConcurrentPositions * oosRisk;
        if (theoreticalMaxOpenRisk > cfg.maxOpenRiskPct + 1e-6) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['maxOpenRiskPct'],
            message: `双池满槽理论开放风险 (${(theoreticalMaxOpenRisk * 100).toFixed(2)}%) 超过硬顶 maxOpenRiskPct (${(cfg.maxOpenRiskPct * 100).toFixed(2)}%)，请降低单笔风险或减少槽位`,
          });
        }
      }
    }
  });

export type ParsedLiveConfigFile = z.infer<typeof LiveConfigFileSchemaInternal>;
export type LiveConfigFile = ParsedLiveConfigFile;
export const LiveConfigFileSchema = LiveConfigFileSchemaInternal;
export type SymbolConfig = z.infer<typeof SymbolConfigSchema>;
export type WidePortfolioLiveConfig = Omit<LiveConfigFile, 'strategy'> & {
  strategy: 'wide_portfolio_b';
  widePortfolio: WidePortfolioConfig;
};

export function isWidePortfolioConfig(
  live: unknown,
): live is WidePortfolioLiveConfig {
  const candidate = live as { strategy?: string; widePortfolio?: WidePortfolioConfig };
  return candidate.strategy === 'wide_portfolio_b' && candidate.widePortfolio !== undefined;
}

export const EnvSchema = z.object({
  TRADE_ENGINE_MODE: z.enum(['PAPER', 'LIVE']).optional(),
  CONFIRM_LIVE_TRADING: z.string().optional(),
  BINANCE_API_KEY: z.string().optional(),
  BINANCE_API_SECRET: z.string().optional(),
  BINANCE_FUTURES_BASE_URL: z.string().optional(),
  BINANCE_FUTURES_WS_URL: z.string().optional(),
  BINANCE_WS_MODE: z.enum(['stream', 'wsapi']).optional(),
  BINANCE_FUTURES_WS_API_URL: z.string().optional(),
  BINANCE_HTTP_TIMEOUT_MS: z.string().regex(/^\d+$/).optional(),
  DEEPSEEK_API_KEY: z.string().optional(),
  DEEPSEEK_BASE_URL: z.string().optional(),
  DEEPSEEK_MODEL: z.string().optional(),
  DEEPSEEK_JSON_MODE: z.enum(['auto', 'on', 'off']).optional(),
  DEEPSEEK_SESSION_HEADER: z.string().optional(),
  DEEPSEEK_TIMEOUT_MS: z.string().regex(/^\d+$/).optional(),
  DEEPSEEK_MAX_TOKENS: z.string().regex(/^\d+$/).optional(),
  DEEPSEEK_EXTRA_HEADERS: z.string().optional(),
  TRADE_ENGINE_CONFIG: z.string().optional(),
  TRADE_ENGINE_DB_PATH: z.string().optional(),
  TRADE_ENGINE_LOG_DIR: z.string().optional(),
  TRADE_ENGINE_API_PORT: z.string().regex(/^\d+$/).optional(),
  TRADE_ENGINE_API_TOKEN: z.string().optional(),
  TRADE_ENGINE_TOKEN_FILE: z.string().optional(),
  TRADE_ENGINE_WS_STALL_MS: z.string().regex(/^\d+$/).optional(),
  TRADE_ENGINE_RECONCILE_MS: z.string().regex(/^\d+$/).optional(),
  NOTIFY_FEISHU_WEBHOOK: z.string().optional(),
  NOTIFY_FEISHU_APP_ID: z.string().optional(),
  NOTIFY_FEISHU_APP_SECRET: z.string().optional(),
  NOTIFY_FEISHU_CHAT_ID: z.string().optional(),
  NOTIFY_FEISHU_RECEIVE_ID_TYPE: z.enum(['chat_id', 'open_id', 'email', 'user_id']).optional(),
  NOTIFY_TELEGRAM_BOT_TOKEN: z.string().optional(),
  NOTIFY_TELEGRAM_CHAT_ID: z.string().optional(),
  ENGINE_ROOT: z.string().optional(),
});

export type EngineEnv = z.infer<typeof EnvSchema>;

export interface AiRuntimeConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  promptVersion: string;
  schemaVersion: 'v1';
  maxFeatureTokens: number;
  jsonMode: 'auto' | 'on' | 'off';
  sessionHeader: string | null;
  extraHeaders: Record<string, string>;
}

export interface BinanceRuntimeConfig {
  apiKey: string;
  apiSecret: string;
  baseUrl: string;
  wsUrl: string;
  /** stream = 合约行情流；wsapi = 合约 WebSocket API 心跳（行情流被地区限制时使用） */
  wsMode: 'stream' | 'wsapi';
  wsApiUrl: string;
  timeoutMs: number;
}

export interface NotifyRuntimeConfig {
  feishuWebhook: string | null;
  /** 飞书应用机器人（tenant_access_token + im/v1/messages），优先于 Webhook。 */
  feishuAppId: string | null;
  feishuAppSecret: string | null;
  feishuChatId: string | null;
  feishuReceiveIdType: 'chat_id' | 'open_id' | 'email' | 'user_id';
  telegramBotToken: string | null;
  telegramChatId: string | null;
}

export interface RuntimeConfig {
  mode: EngineMode;
  engineRoot: string;
  configPath: string;
  dbPath: string;
  logDir: string;
  live: LiveConfigFile;
  ai: AiRuntimeConfig;
  binance: BinanceRuntimeConfig;
  notify: NotifyRuntimeConfig;
  wsStallMs: number | null;
}

export type ConfigErrorCode =
  | 'MISSING_CONFIG_FILE'
  | 'INVALID_CONFIG_JSON'
  | 'INVALID_CONFIG_SHAPE'
  | 'INVALID_ENV'
  | 'LIVE_NOT_CONFIRMED'
  | 'MODE_BASEURL_CONFLICT'
  | 'LEVERAGE_NOT_ONE'
  | 'MISSING_API_KEY'
  | 'MISSING_AI_KEY';

export class ConfigError extends Error {
  readonly code: ConfigErrorCode;
  readonly detail: unknown;

  constructor(code: ConfigErrorCode, message: string, detail?: unknown) {
    super(`[${code}] ${message}`);
    this.name = 'ConfigError';
    this.code = code;
    this.detail = detail;
  }
}

export interface LoadConfigOptions {
  engineRoot?: string;
  configPath?: string;
  envPath?: string | null;
  env?: Record<string, string | undefined>;
}

function pickEnv(): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const key of Object.keys(EnvSchema.shape)) out[key] = process.env[key];
  return out;
}

function parseJsonFile(file: string): unknown {
  if (!fs.existsSync(file)) {
    throw new ConfigError('MISSING_CONFIG_FILE', `配置文件不存在: ${file}`);
  }
  const text = fs.readFileSync(file, 'utf8');
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ConfigError('INVALID_CONFIG_JSON', `配置文件不是合法 JSON: ${file}`, String(error));
  }
}

function formatIssues(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`).join('; ');
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function defaultBaseUrl(mode: EngineMode): string {
  return mode === 'LIVE' ? `https://${PRODUCTION_HOST}` : `https://${TESTNET_HOST}`;
}

function defaultWsUrl(mode: EngineMode): string {
  return mode === 'LIVE' ? 'wss://fstream.binance.com/ws' : 'wss://fstream.binancefuture.com/ws';
}

export function loadConfig(options: LoadConfigOptions = {}): RuntimeConfig {
  const engineRoot = path.resolve(options.engineRoot ?? path.resolve(import.meta.dirname, '..'));
  const envPath = options.envPath === undefined ? path.join(engineRoot, '.env') : options.envPath;
  if (envPath && fs.existsSync(envPath)) {
    dotenv.config({ path: envPath, override: false, quiet: true });
  }

  const envParsed = EnvSchema.safeParse(options.env ?? pickEnv());
  if (!envParsed.success) {
    throw new ConfigError('INVALID_ENV', formatIssues(envParsed.error), envParsed.error.issues);
  }
  const env = envParsed.data;

  const configPath = path.resolve(
    options.configPath ?? env.TRADE_ENGINE_CONFIG ?? path.join(engineRoot, 'config', 'ai-live.json'),
  );
  const rawJson = parseJsonFile(configPath);
  if (rawJson && typeof rawJson === 'object' && 'leverage' in rawJson) {
    const rawLev = (rawJson as Record<string, unknown>).leverage;
    if (typeof rawLev === 'number' && rawLev !== 1 && rawLev !== 2) {
      throw new ConfigError('LEVERAGE_NOT_ONE', `逐仓杠杆硬锁仅允许 1× 或 2×（保证金缓冲），配置为 ${rawLev}×`);
    }
  }
  const parsed = LiveConfigFileSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new ConfigError('INVALID_CONFIG_SHAPE', formatIssues(parsed.error), parsed.error.issues);
  }
  const live = parsed.data as LiveConfigFile;

  if (live.leverage !== 1 && live.leverage !== 2) {
    throw new ConfigError('LEVERAGE_NOT_ONE', `逐仓杠杆硬锁仅允许 1× 或 2×（保证金缓冲），配置为 ${live.leverage}×`);
  }

  const mode: EngineMode = env.TRADE_ENGINE_MODE ?? live.mode;

  if (mode === 'LIVE' && env.CONFIRM_LIVE_TRADING !== LIVE_CONFIRMATION) {
    throw new ConfigError(
      'LIVE_NOT_CONFIRMED',
      `LIVE 模式必须显式设置 CONFIRM_LIVE_TRADING=${LIVE_CONFIRMATION}；Stage 1 禁止启动 LIVE`,
    );
  }

  const baseUrl = (env.BINANCE_FUTURES_BASE_URL ?? defaultBaseUrl(mode)).replace(/\/+$/, '');
  const baseHost = hostOf(baseUrl);
  const isLoopback = baseHost === '127.0.0.1' || baseHost === 'localhost' || baseHost === '::1';
  if (mode === 'PAPER' && baseHost === PRODUCTION_HOST) {
    throw new ConfigError(
      'MODE_BASEURL_CONFLICT',
      `PAPER 模式禁止连接生产域名 ${PRODUCTION_HOST}；请使用 ${TESTNET_HOST} 或本地仿真服务`,
    );
  }
  if (mode === 'LIVE' && !isLoopback && baseHost !== PRODUCTION_HOST) {
    throw new ConfigError(
      'MODE_BASEURL_CONFLICT',
      `LIVE 模式必须指向 ${PRODUCTION_HOST}，当前为 ${baseHost}`,
    );
  }

  const wsUrl = (env.BINANCE_FUTURES_WS_URL ?? defaultWsUrl(mode)).replace(/\/+$/, '');
  const wsMode: 'stream' | 'wsapi' = env.BINANCE_WS_MODE ?? 'stream';
  const wsApiUrl = (env.BINANCE_FUTURES_WS_API_URL ?? 'wss://ws-fapi.binance.com/ws-fapi/v1').replace(/\/+$/, '');

  const ai: AiRuntimeConfig = {
    apiKey: env.DEEPSEEK_API_KEY ?? '',
    baseUrl: (env.DEEPSEEK_BASE_URL ?? live.ai.baseUrl).replace(/\/+$/, ''),
    model: env.DEEPSEEK_MODEL ?? live.ai.model,
    temperature: live.ai.temperature,
    maxTokens: env.DEEPSEEK_MAX_TOKENS ? Number(env.DEEPSEEK_MAX_TOKENS) : live.ai.maxTokens,
    timeoutMs: env.DEEPSEEK_TIMEOUT_MS ? Number(env.DEEPSEEK_TIMEOUT_MS) : live.ai.timeoutMs,
    promptVersion: live.ai.promptVersion,
    schemaVersion: live.ai.schemaVersion,
    maxFeatureTokens: live.ai.maxFeatureTokens,
    jsonMode: env.DEEPSEEK_JSON_MODE ?? 'auto',
    sessionHeader: env.DEEPSEEK_SESSION_HEADER === '' ? null : (env.DEEPSEEK_SESSION_HEADER ?? 'x-opencode-session'),
    extraHeaders: parseExtraHeaders(env.DEEPSEEK_EXTRA_HEADERS),
  };

  const dbPath = path.resolve(engineRoot, env.TRADE_ENGINE_DB_PATH ?? path.join('data', 'trade-engine.sqlite'));
  const logDir = path.resolve(engineRoot, env.TRADE_ENGINE_LOG_DIR ?? 'logs');

  const binance: BinanceRuntimeConfig = {
    apiKey: env.BINANCE_API_KEY ?? '',
    apiSecret: env.BINANCE_API_SECRET ?? '',
    baseUrl,
    wsUrl,
    wsMode,
    wsApiUrl,
    timeoutMs: env.BINANCE_HTTP_TIMEOUT_MS ? Number(env.BINANCE_HTTP_TIMEOUT_MS) : 10_000,
  };

  return {
    mode,
    engineRoot,
    configPath,
    dbPath,
    logDir,
    live: env.TRADE_ENGINE_RECONCILE_MS
      ? { ...live, reconcileIntervalMs: Math.max(200, Number(env.TRADE_ENGINE_RECONCILE_MS)) }
      : live,
    ai,
    binance,
    notify: {
      feishuWebhook: env.NOTIFY_FEISHU_WEBHOOK || null,
      feishuAppId: env.NOTIFY_FEISHU_APP_ID || null,
      feishuAppSecret: env.NOTIFY_FEISHU_APP_SECRET || null,
      feishuChatId: env.NOTIFY_FEISHU_CHAT_ID || null,
      feishuReceiveIdType: env.NOTIFY_FEISHU_RECEIVE_ID_TYPE ?? 'chat_id',
      telegramBotToken: env.NOTIFY_TELEGRAM_BOT_TOKEN || null,
      telegramChatId: env.NOTIFY_TELEGRAM_CHAT_ID || null,
    },
    wsStallMs: env.TRADE_ENGINE_WS_STALL_MS ? Number(env.TRADE_ENGINE_WS_STALL_MS) : null,
  };
}

function parseExtraHeaders(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

/** 交易所凭据缺失时给出明确错误，而不是等到下单才 401。 */
export function assertBinanceCredentials(config: RuntimeConfig): void {
  if (!config.binance.apiKey || !config.binance.apiSecret) {
    throw new ConfigError('MISSING_API_KEY', '缺少 BINANCE_API_KEY / BINANCE_API_SECRET');
  }
}

export function assertAiCredentials(config: RuntimeConfig): void {
  if (!config.ai.apiKey) {
    throw new ConfigError('MISSING_AI_KEY', '缺少 DEEPSEEK_API_KEY');
  }
}

export function enabledSymbols(live: LiveConfigFile): SymbolConfig[] {
  return live.symbols.filter((item) => item.enabled);
}

/**
 * 解析单槽名义上限：优先取池级覆盖，其次取全局 maxSlotNotionalPct，
 * 缺省回退至旧公式 min(0.45, maxNotionalPct / min(maxConcurrentPositions, 3))，确保现网配置 100% 等价兼容。
 */
export function resolveMaxSlotNotionalPct(live: LiveConfigFile, pool?: PoolDefinition | null): number {
  const explicit = pool?.maxSlotNotionalPct ?? live.maxSlotNotionalPct;
  if (explicit !== undefined) return explicit;
  const legacySlots = Math.max(1, Math.min(live.maxConcurrentPositions, 3));
  return Math.min(0.45, live.maxNotionalPct / legacySlots);
}

/** 根据配置解析某币种当前所属逻辑池（未启用双池或未命中时返回 null）。 */
export function resolvePoolIdForSymbol(live: LiveConfigFile, symbol: string): PoolId | null {
  if (!live.pools?.enabled) return null;
  if (live.pools.CORE16?.symbols.includes(symbol)) return 'CORE16';
  if (live.pools.OOS_4H?.symbols.includes(symbol)) return 'OOS_4H';
  return null;
}

/** 计算风控/降档相关配置指纹（用于重启后检测阈值变更，避免静默重置降档状态）。 */
export function computeDegradeConfigHash(live: LiveConfigFile): string {
  const payload = {
    leverage: live.leverage,
    maxNotionalPct: live.maxNotionalPct,
    maxConcurrentPositions: live.maxConcurrentPositions,
    maxTotalDrawdownPct: live.maxTotalDrawdownPct,
    degradeGuard: live.degradeGuard ?? null,
    poolsEnabled: Boolean(live.pools?.enabled),
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

