/**
 * 在线灰区风控器。
 *
 * 常规清晰信号不调用模型；只有确定性规则命中灰区时，才把少量风险上下文交给
 * 轻量离散模型。模型只能 PASS / HALF_SIZE / VETO，不允许输出概率或交易价位。
 */
import { z } from 'zod';

import { extractFirstJsonObject } from './schema.ts';

export const GRAY_ZONE_TRIGGER_CODES = [
  'EXTREME_ADVERSE_FUNDING',
  'BORDERLINE_NET_RR',
  'EXTREME_VOLATILITY',
  'ADVERSE_WICK_REJECTION',
  'STRUCTURAL_CONFLICT',
] as const;

export type GrayZoneTriggerCode = (typeof GRAY_ZONE_TRIGGER_CODES)[number];

export interface GrayZoneInput {
  symbol: string;
  direction: 'LONG' | 'SHORT';
  entryPrice: number;
  stopLoss: number;
  tp1: number | null;
  netRr: number | null;
  fundingRate8h: number;
  regime?: string;
  volatilityPercentile?: number | null;
  priceVsCenter?: string;
  adverseWickRatio?: number | null;
  hasDivergenceCandidate?: boolean;
}

export interface GrayZoneCheck {
  isGrayZone: boolean;
  triggers: GrayZoneTriggerCode[];
  summary: string;
}

export const GrayZoneVerdictSchema = z.strictObject({
  decision: z.enum(['PASS', 'HALF_SIZE', 'VETO']),
  riskFlags: z.array(z.string()).max(5),
  reasoning: z.string().min(5).max(200),
});

export type GrayZoneVerdict = z.infer<typeof GrayZoneVerdictSchema>;

export interface GrayZoneParseResult {
  verdict: GrayZoneVerdict;
  fallback: boolean;
  failureReason: string | null;
}

export interface GrayZoneEvaluation extends GrayZoneParseResult {
  check: GrayZoneCheck;
  aiCalled: boolean;
}

export type GrayZoneModelCall = (system: string, user: string) => Promise<string>;

const TRIGGER_LABELS: Record<GrayZoneTriggerCode, string> = {
  EXTREME_ADVERSE_FUNDING: '极端逆向资金费',
  BORDERLINE_NET_RR: '扣费后盈亏比处于边界',
  EXTREME_VOLATILITY: '极端波动环境',
  ADVERSE_WICK_REJECTION: '不利长影线拒绝',
  STRUCTURAL_CONFLICT: '结构位置或背驰冲突',
};

export function detectGrayZone(input: GrayZoneInput): GrayZoneCheck {
  const triggers: GrayZoneTriggerCode[] = [];

  const adverseFunding =
    (input.direction === 'SHORT' && input.fundingRate8h <= -0.0005) ||
    (input.direction === 'LONG' && input.fundingRate8h >= 0.001);
  if (adverseFunding) triggers.push('EXTREME_ADVERSE_FUNDING');

  if (input.netRr !== null && input.netRr >= 1 && input.netRr < 1.35) {
    triggers.push('BORDERLINE_NET_RR');
  }

  if (
    input.regime === 'volatile' ||
    (input.volatilityPercentile !== null &&
      input.volatilityPercentile !== undefined &&
      input.volatilityPercentile >= 90)
  ) {
    triggers.push('EXTREME_VOLATILITY');
  }

  if (input.adverseWickRatio !== null && input.adverseWickRatio !== undefined && input.adverseWickRatio >= 0.55) {
    triggers.push('ADVERSE_WICK_REJECTION');
  }

  if (input.priceVsCenter === 'INSIDE' || input.hasDivergenceCandidate === true) {
    triggers.push('STRUCTURAL_CONFLICT');
  }

  if (triggers.length === 0) {
    return { isGrayZone: false, triggers: [], summary: '常规清晰信号，免调用 AI' };
  }

  return {
    isGrayZone: true,
    triggers,
    summary: `灰区触发: ${triggers.map((code) => TRIGGER_LABELS[code]).join('；')}`,
  };
}

export function buildGrayZonePrompt(
  input: GrayZoneInput,
  triggers: readonly GrayZoneTriggerCode[],
): { system: string; user: string } {
  const system = [
    '你是交易计划的灰区风险审查器，只审查列出的确定性风险点。',
    '只输出一个严格 JSON 对象，不得输出 markdown、解释段落或额外字段：',
    '{"decision":"PASS|HALF_SIZE|VETO","riskFlags":["触发码"],"reasoning":"5-200字"}',
    'PASS=全仓放行；HALF_SIZE=仓位减半；VETO=否决开仓。',
    'riskFlags 只能引用给定触发码，最多 5 个；reasoning 只写关键依据，不做长链推理。',
    '极端逆向资金费优先考虑 VETO；普通边界风险优先 HALF_SIZE。',
  ].join('\n');

  const focus = triggers.length > 0 ? triggers.join(',') : 'NONE';
  const user = [
    `SYM=${clip(input.symbol, 24)} DIR=${input.direction} TRIGGERS=${focus}`,
    `PRICE entry=${fmt(input.entryPrice)} stop=${fmt(input.stopLoss)} tp1=${fmt(input.tp1)} netRR=${fmt(input.netRr)}`,
    `FUNDING rate8h=${fmt(input.fundingRate8h, 8)} regime=${clip(input.regime ?? 'unknown', 20)} volPct=${fmt(input.volatilityPercentile)}`,
    `STRUCTURE priceVsCenter=${clip(input.priceVsCenter ?? 'UNKNOWN', 16)} adverseWick=${fmt(input.adverseWickRatio)} divergence=${input.hasDivergenceCandidate === true}`,
    '只针对 TRIGGERS 中的风险点裁决，不要发明新风险，不要输出 confidence 或交易价位。',
  ].join('\n');

  return { system, user };
}

/** 与 feature-builder 同口径的保守 token 估算，供离线测试预算断言。 */
export function estimateGrayZonePromptTokens(prompt: { system: string; user: string }): number {
  const text = `${prompt.system}\n${prompt.user}`;
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  return Math.ceil(cjk + (text.length - cjk) / 4);
}

/**
 * 解析灰区离散裁决。任何异常都返回可执行的安全降级，不向调用方抛错。
 * 第二个参数只用于让降级策略知道是否命中极端逆向资金费，省略时按普通灰区处理。
 */
export function parseGrayZoneVerdict(
  rawText: string,
  triggers: readonly GrayZoneTriggerCode[] = [],
): GrayZoneParseResult {
  const raw = typeof rawText === 'string' ? rawText.trim() : '';
  if (!raw) return fallbackResult(triggers, '模型返回为空');

  const candidate = raw.startsWith('{') && raw.endsWith('}') ? raw : extractFirstJsonObject(raw);
  if (!candidate) return fallbackResult(triggers, '模型输出中没有完整 JSON 对象');

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch (error) {
    return fallbackResult(triggers, `JSON 解析失败: ${(error as Error).message}`);
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fallbackResult(triggers, 'JSON 顶层不是对象');
  }

  const record = parsed as Record<string, unknown>;
  if (typeof record.reasoning === 'string' && record.reasoning.length > 200) {
    record.reasoning = record.reasoning.slice(0, 200);
  }

  const result = GrayZoneVerdictSchema.safeParse(record);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    return fallbackResult(triggers, `输出不符合离散裁决 schema: ${issues}`);
  }

  return { verdict: result.data, fallback: false, failureReason: null };
}

export async function evaluateGrayZoneWithAi(
  input: GrayZoneInput,
  check: GrayZoneCheck,
  callModel: GrayZoneModelCall,
): Promise<GrayZoneEvaluation> {
  if (!check.isGrayZone) {
    return {
      check,
      verdict: {
        decision: 'PASS',
        riskFlags: [],
        reasoning: '常规清晰信号，无需 AI 审查。',
      },
      fallback: false,
      failureReason: null,
      aiCalled: false,
    };
  }

  const prompt = buildGrayZonePrompt(input, check.triggers);
  let rawText: string;
  try {
    rawText = await callModel(prompt.system, prompt.user);
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return { check, ...fallbackResult(check.triggers, `模型调用失败: ${message}`), aiCalled: true };
  }

  return {
    check,
    ...parseGrayZoneVerdict(rawText, check.triggers),
    aiCalled: true,
  };
}

function fallbackResult(
  triggers: readonly GrayZoneTriggerCode[],
  reason: string,
): GrayZoneParseResult {
  const extremeFunding = triggers.includes('EXTREME_ADVERSE_FUNDING');
  return {
    verdict: {
      decision: extremeFunding ? 'VETO' : 'HALF_SIZE',
      riskFlags: extremeFunding ? ['EXTREME_ADVERSE_FUNDING', 'GRAY_ZONE_FALLBACK'] : ['GRAY_ZONE_FALLBACK'],
      reasoning: extremeFunding
        ? '灰区模型不可用且命中极端逆向资金费，按保守原则降级为否决。'
        : '灰区模型不可用，按保守原则降级为半仓。',
    },
    fallback: true,
    failureReason: reason,
  };
}

function fmt(value: number | null | undefined, digits = 6): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'null';
  return String(Number(value.toFixed(digits)));
}

function clip(value: string, maxLength: number): string {
  return value.replace(/\s+/g, '_').slice(0, maxLength);
}
