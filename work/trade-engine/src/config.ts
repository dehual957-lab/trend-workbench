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

export const LiveConfigFileSchema = z.object({
  configVersion: z.string().min(1),
  mode: z.enum(['PAPER', 'LIVE']).default('PAPER'),
  strategy: z
    .enum(['chan_forecast', 'donchian_trend_4h', 'chan_trend_c1_4h', 'multi_strategy'])
    .default('chan_forecast'),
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
  leverage: z.number().int().positive(),
  marginType: z.literal('ISOLATED'),
  positionMode: z.literal('ONE_WAY'),
  maxConcurrentPositions: z.number().int().min(1).max(3),
  riskPerTradePct: z.number().gt(0).lt(0.5),
  maxNotionalPct: z.number().gt(0).lte(1),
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
  symbols: z.array(SymbolConfigSchema).min(1),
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
});

export type LiveConfigFile = z.infer<typeof LiveConfigFileSchema>;
export type SymbolConfig = z.infer<typeof SymbolConfigSchema>;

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
  const parsed = LiveConfigFileSchema.safeParse(parseJsonFile(configPath));
  if (!parsed.success) {
    throw new ConfigError('INVALID_CONFIG_SHAPE', formatIssues(parsed.error), parsed.error.issues);
  }
  const live = parsed.data;

  if (live.leverage !== 1) {
    throw new ConfigError('LEVERAGE_NOT_ONE', `MVP 杠杆固定 1×（逐仓），配置为 ${live.leverage}×`);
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

