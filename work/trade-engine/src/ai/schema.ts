/**
 * DeepSeek 强制输出契约（契约 §三 3.3）。
 *
 * 关键安全语义：
 *   - AI 输出的**字段集合是闭合的**：多出任何字段（尤其 stopLoss / leverage / quantity）
 *     都按「幻觉字段」拒绝并降级 HOLD。AI 只有 执行 / 缩放 / 否决 权。
 *   - sizeMultiplier 只允许 0.5 或 1.0；tpMode 只允许 TP1_FULL / SPLIT_50_50。
 *   - 解析永远不抛异常，只返回结果对象，调用方必须能把失败变成 HOLD。
 */
import { z } from 'zod';

export const AI_ACTIONS = ['LONG', 'SHORT', 'HOLD'] as const;
export type AiAction = (typeof AI_ACTIONS)[number];

export const TP_MODES = ['TP1_FULL', 'SPLIT_50_50'] as const;
export type TpMode = (typeof TP_MODES)[number];

export const SIZE_MULTIPLIERS = [0.5, 1.0] as const;

/** 契约 §3.3 原样 schema：6 个字段，闭合集合。 */
export const AiDecisionSchema = z.strictObject({
  action: z.enum(AI_ACTIONS),
  confidence: z.number().min(0).max(1),
  sizeMultiplier: z.union([z.literal(0.5), z.literal(1.0)]),
  tpMode: z.enum(TP_MODES),
  riskFlags: z.array(z.string()).max(6),
  reasoning: z.string().min(10).max(400),
});

export type AiDecision = z.infer<typeof AiDecisionSchema>;

/** 契约 §3.1：任何失败一律返回该安全决策，绝不影响已有持仓的保护单。 */
export function safeHold(reason: string): AiDecision {
  return {
    action: 'HOLD',
    confidence: 0,
    sizeMultiplier: 1,
    tpMode: 'TP1_FULL',
    riskFlags: ['AI_FALLBACK_HOLD'],
    reasoning: truncateReason(`安全降级 HOLD：${reason}`),
  };
}

function truncateReason(text: string): string {
  if (text.length >= 10 && text.length <= 400) return text;
  const padded = text.length < 10 ? `${text}（自动补足）` : text.slice(0, 400);
  return padded.length >= 10 ? padded : '安全降级 HOLD：输出不可用';
}

export type AiParseFailureCode =
  | 'EMPTY_RESPONSE'
  | 'NO_JSON_OBJECT'
  | 'INVALID_JSON'
  | 'SCHEMA_MISMATCH'
  | 'UNEXPECTED_FIELD';

export type AiParseResult =
  | { ok: true; decision: AiDecision }
  | { ok: false; code: AiParseFailureCode; message: string; raw?: string };

/**
 * 从模型返回文本里提取「第一个完整的 JSON 对象」。
 * 用于 deepseek-reasoner / 非 JSON 模式的兜底：允许模型在 JSON 前后写解释。
 * 采用括号配平扫描并跳过字符串内的括号与转义，避免被 reasoning 文本里的 } 截断。
 */
export function extractFirstJsonObject(text: string): string | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (start < 0) {
      if (ch === '{') {
        start = i;
        depth = 1;
      }
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** 解析模型输出 → 强类型决策，永不抛异常。 */
export function parseAiDecision(rawText: string): AiParseResult {
  const raw = typeof rawText === 'string' ? rawText.trim() : '';
  if (!raw) return { ok: false, code: 'EMPTY_RESPONSE', message: '模型返回为空' };

  const candidate = looksLikeJsonObject(raw) ? raw : extractFirstJsonObject(raw);
  if (!candidate) {
    return { ok: false, code: 'NO_JSON_OBJECT', message: '模型输出中没有完整 JSON 对象', raw: raw.slice(0, 800) };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch (error) {
    return {
      ok: false,
      code: 'INVALID_JSON',
      message: `JSON 解析失败: ${(error as Error).message}`,
      raw: candidate.slice(0, 800),
    };
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'SCHEMA_MISMATCH', message: 'JSON 顶层不是对象', raw: candidate.slice(0, 800) };
  }

  // reasoning 只是解释性字段，模型偶尔会写到 400 字以上；整条作废等于丢掉一次真实决策，
  // 这里按上限截断后继续校验，其余字段仍受严格 schema 约束。
  const record = parsed as Record<string, unknown>;
  if (typeof record.reasoning === 'string' && record.reasoning.length > 400) {
    record.reasoning = `${record.reasoning.slice(0, 399)}…`;
  }

  const allowed = new Set(Object.keys(AiDecisionSchema.shape));
  const unexpected = Object.keys(parsed as Record<string, unknown>).filter((key) => !allowed.has(key));
  if (unexpected.length > 0) {
    const noteLike = unexpected.filter((key) => /(^|_)note$|^notes?$|^comment$|^explanation$/i.test(key));
    return {
      ok: false,
      code: 'UNEXPECTED_FIELD',
      message:
        `幻觉字段: ${unexpected.join(',')}（AI 无权输出这些字段）` +
        (noteLike.length > 0 ? `；备注类键 ${noteLike.join(',')} 一律非法，解释只能写进 reasoning` : ''),
      raw: candidate.slice(0, 800),
    };
  }

  const result = AiDecisionSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    return { ok: false, code: 'SCHEMA_MISMATCH', message: issues, raw: candidate.slice(0, 800) };
  }
  return { ok: true, decision: result.data };
}

function looksLikeJsonObject(text: string): boolean {
  return text.startsWith('{') && text.endsWith('}');
}

/** 方向一致性硬校验所需的动作→方向映射（HOLD 没有方向）。 */
export function actionDirection(action: AiAction): 'LONG' | 'SHORT' | null {
  if (action === 'LONG') return 'LONG';
  if (action === 'SHORT') return 'SHORT';
  return null;
}
