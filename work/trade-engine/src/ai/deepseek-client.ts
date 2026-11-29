/**
 * DeepSeek API 客户端（契约 §三 3.1）。
 *
 * 铁律：
 *   - 标准 OpenAI 兼容端点 ${baseUrl}/chat/completions，原生 fetch，零 SDK。
 *   - 单次请求硬超时 AbortSignal.timeout(timeoutMs)，默认 15 s。
 *   - 网络错误 / HTTP 非 200 / 超时 / Zod 校验失败 → **禁止重试**，记录错误原文，
 *     强制返回安全决策 HOLD；绝不影响已有持仓的保护单（本客户端不碰订单）。
 *   - deepseek-reasoner 这类推理模型自动关闭 temperature 与 response_format，
 *     并从响应里提取第一个完整 JSON 对象再送 Zod 校验。
 *
 * 实测环境（OpenCode Go 网关）额外要求 x-opencode-session 头，因此会话头做成可配置的
 * 通用能力，而不是写死某个供应商分支。
 */
import crypto from 'node:crypto';

import type { AiFeatureSnapshot } from '../scanner/feature-builder.ts';
import { buildPrompt } from './prompt.ts';
import { parseAiDecision, safeHold, type AiDecision } from './schema.ts';

export interface DeepSeekClientOptions {
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
  promptVersion?: string;
  /** 'auto'：先用 json_object，被 400 明确拒绝后自动降级并记住；'on' / 'off' 强制。 */
  jsonMode?: 'auto' | 'on' | 'off';
  sessionHeader?: string | null;
  extraHeaders?: Record<string, string>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  logger?: (line: string) => void;
  sessionId?: string;
}

export type AiFailureCode =
  | 'TIMEOUT'
  | 'NETWORK'
  | 'HTTP_ERROR'
  | 'EMPTY_CHOICES'
  | 'TRUNCATED'
  | 'PARSE'
  | 'UNEXPECTED_FIELD'
  | 'SCHEMA_MISMATCH';

export interface AiCallOutcome {
  ok: boolean;
  decision: AiDecision;
  usedFallback: boolean;
  failureCode: AiFailureCode | null;
  errorText: string | null;
  latencyMs: number;
  httpStatus: number | null;
  modelId: string;
  promptVersion: string;
  promptTokens: number | null;
  completionTokens: number | null;
  rawText: string | null;
  finishReason: string | null;
  jsonModeUsed: boolean;
}

export interface ProbeResult {
  ok: boolean;
  latencyMs: number;
  httpStatus: number | null;
  jsonModeSupported: boolean;
  error: string | null;
  model: string;
}

interface ChatCompletionResponse {
  id?: string;
  model?: string;
  choices?: Array<{
    message?: { content?: string | null; reasoning_content?: string | null };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string; type?: string; code?: string };
}

function looksLikeReasoner(model: string): boolean {
  return /reasoner|thinking|reasoning/i.test(model);
}

export class DeepSeekClient {
  private readonly options: Required<Omit<DeepSeekClientOptions, 'sessionHeader' | 'sessionId'>> & {
    sessionHeader: string | null;
    sessionId: string;
  };
  private jsonModeDisabled: boolean;

  constructor(options: DeepSeekClientOptions) {
    this.options = {
      apiKey: options.apiKey,
      baseUrl: options.baseUrl.replace(/\/+$/, ''),
      model: options.model,
      timeoutMs: options.timeoutMs ?? 15_000,
      temperature: options.temperature ?? 0.1,
      maxTokens: options.maxTokens ?? 800,
      promptVersion: options.promptVersion ?? 'tw-ai-prompt-v1.0.0',
      jsonMode: options.jsonMode ?? 'auto',
      extraHeaders: options.extraHeaders ?? {},
      fetchImpl: options.fetchImpl ?? fetch,
      now: options.now ?? (() => Date.now()),
      logger: options.logger ?? (() => {}),
      sessionHeader: options.sessionHeader ?? null,
      sessionId: options.sessionId ?? crypto.randomUUID(),
    };
    this.jsonModeDisabled = this.options.jsonMode === 'off' || looksLikeReasoner(this.options.model);
  }

  get modelId(): string {
    return this.options.model;
  }

  get promptVersion(): string {
    return this.options.promptVersion;
  }

  get jsonModeActive(): boolean {
    return !this.jsonModeDisabled;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      authorization: `Bearer ${this.options.apiKey}`,
      ...this.options.extraHeaders,
    };
    if (this.options.sessionHeader) headers[this.options.sessionHeader] = this.options.sessionId;
    return headers;
  }

  private body(input: { system: string; user: string }, useJsonMode: boolean): Record<string, unknown> {
    // 推理模型（deepseek-reasoner / v4.1-flash 等）会先花预算在 reasoning 上，
    // 800 会频繁触发 finish_reason=length（实测 7/14 次被截断）。这里对推理模型
    // 抬到至少 1600；普通 deepseek-chat 仍严格保持契约的 800。
    const tokenBudget = looksLikeReasoner(this.options.model)
      ? Math.max(this.options.maxTokens, 1600)
      : this.options.maxTokens;
    const payload: Record<string, unknown> = {
      model: this.options.model,
      messages: [
        { role: 'system', content: input.system },
        { role: 'user', content: input.user },
      ],
      max_tokens: tokenBudget,
      stream: false,
    };
    if (!looksLikeReasoner(this.options.model)) payload.temperature = this.options.temperature;
    if (useJsonMode) payload.response_format = { type: 'json_object' };
    return payload;
  }

  private async postChat(payload: Record<string, unknown>): Promise<{ status: number; text: string; latencyMs: number }> {
    const started = this.options.now();
    const response = await this.options.fetchImpl(`${this.options.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.options.timeoutMs),
    });
    const text = await response.text();
    return { status: response.status, text, latencyMs: this.options.now() - started };
  }

  /**
   * 单次决策调用。永不抛异常：任何失败都变成 ok=false + safeHold()。
   */
  async decide(snapshot: AiFeatureSnapshot): Promise<AiCallOutcome> {
    const prompt = buildPrompt(snapshot, { promptVersion: this.options.promptVersion });
    const input = { system: prompt.system, user: prompt.user };
    const started = this.options.now();
    const useJsonMode = !this.jsonModeDisabled;

    let status = 0;
    let text = '';
    try {
      const result = await this.postChat(this.body(input, useJsonMode));
      status = result.status;
      text = result.text;
    } catch (error) {
      const latencyMs = this.options.now() - started;
      const name = (error as Error)?.name ?? '';
      const message = (error as Error)?.message ?? String(error);
      const code: AiFailureCode = name === 'AbortError' || name === 'TimeoutError' || /timeout|aborted/i.test(message) ? 'TIMEOUT' : 'NETWORK';
      return this.fallback(code, `${name || 'Error'}: ${message}`, latencyMs, null, null);
    }
    const latencyMs = this.options.now() - started;

    if (status !== 200) {
      // 契约：不重试。但如果是 json_object 不被支持导致的 400，记住能力位，
      // 让**下一次**调用改用纯文本模式（本次仍按铁律降级 HOLD）。
      if (status === 400 && useJsonMode && /response_format|json_object|json mode/i.test(text)) {
        this.jsonModeDisabled = true;
        this.options.logger('[deepseek] 上游不支持 response_format=json_object，后续调用改为纯文本 + JSON 提取');
      }
      return this.fallback('HTTP_ERROR', `HTTP ${status}: ${text.slice(0, 400)}`, latencyMs, status, null);
    }

    let parsed: ChatCompletionResponse;
    try {
      parsed = JSON.parse(text) as ChatCompletionResponse;
    } catch (error) {
      return this.fallback('PARSE', `响应不是合法 JSON: ${(error as Error).message}`, latencyMs, status, text);
    }

    const choice = parsed.choices?.[0];
    if (!choice) {
      return this.fallback('EMPTY_CHOICES', '响应中没有 choices', latencyMs, status, text);
    }
    if (choice.finish_reason === 'length') {
      // 推理模型把预算烧在 reasoning 上会被截断，此时内容不可信
      this.options.logger('[deepseek] finish_reason=length（输出被截断），按契约降级 HOLD');
    }
    const content = choice.message?.content ?? '';
    const decision = parseAiDecision(content);
    const usage = {
      promptTokens: parsed.usage?.prompt_tokens ?? null,
      completionTokens: parsed.usage?.completion_tokens ?? null,
    };
    const modelId = parsed.model ?? this.options.model;

    if (!decision.ok) {
      const code: AiFailureCode =
        decision.code === 'UNEXPECTED_FIELD'
          ? 'UNEXPECTED_FIELD'
          : decision.code === 'INVALID_JSON' || decision.code === 'NO_JSON_OBJECT' || decision.code === 'EMPTY_RESPONSE'
            ? 'PARSE'
            : 'SCHEMA_MISMATCH';
      if (choice.finish_reason === 'length') {
        return this.terminal('TRUNCATED', '输出被 max_tokens 截断，无法得到完整决策', latencyMs, status, text, content, usage, modelId, choice.finish_reason ?? null, useJsonMode);
      }
      return this.terminal(code, decision.message, latencyMs, status, text, content, usage, modelId, choice.finish_reason ?? null, useJsonMode);
    }

    return {
      ok: true,
      decision: decision.decision,
      usedFallback: false,
      failureCode: null,
      errorText: null,
      latencyMs,
      httpStatus: status,
      modelId,
      promptVersion: this.options.promptVersion,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      rawText: content,
      finishReason: choice.finish_reason ?? null,
      jsonModeUsed: useJsonMode,
    };
  }

  private fallback(
    code: AiFailureCode,
    errorText: string,
    latencyMs: number,
    httpStatus: number | null,
    rawText: string | null,
  ): AiCallOutcome {
    return {
      ok: false,
      decision: safeHold(`${code}: ${errorText}`),
      usedFallback: true,
      failureCode: code,
      errorText,
      latencyMs,
      httpStatus,
      modelId: this.options.model,
      promptVersion: this.options.promptVersion,
      promptTokens: null,
      completionTokens: null,
      rawText,
      finishReason: null,
      jsonModeUsed: false,
    };
  }

  private terminal(
    code: AiFailureCode,
    errorText: string,
    latencyMs: number,
    httpStatus: number,
    rawText: string,
    content: string,
    usage: { promptTokens: number | null; completionTokens: number | null },
    modelId: string,
    finishReason: string | null,
    jsonModeUsed: boolean,
  ): AiCallOutcome {
    return {
      ok: false,
      decision: safeHold(`${code}: ${errorText}`),
      usedFallback: true,
      failureCode: code,
      errorText,
      latencyMs,
      httpStatus,
      modelId,
      promptVersion: this.options.promptVersion,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      rawText: content || rawText,
      finishReason,
      jsonModeUsed,
    };
  }

  /** 启动/预检用的能力探测：一次极小的请求，确认鉴权、连通性、JSON 模式。 */
  async probe(): Promise<ProbeResult> {
    const started = this.options.now();
    const payload: Record<string, unknown> = {
      model: this.options.model,
      messages: [{ role: 'user', content: 'Return exactly {"ok":true} and nothing else.' }],
      max_tokens: 32,
      temperature: this.options.temperature,
      stream: false,
      response_format: { type: 'json_object' },
    };
    try {
      const result = await this.postChat(payload);
      const latencyMs = this.options.now() - started;
      if (result.status === 200) {
        return { ok: true, latencyMs, httpStatus: 200, jsonModeSupported: true, error: null, model: this.options.model };
      }
      if (result.status === 400 && /response_format|json_object|json mode/i.test(result.text)) {
        this.jsonModeDisabled = true;
        const retryPayload = { ...payload };
        delete retryPayload.response_format;
        const retry = await this.postChat(retryPayload);
        return {
          ok: retry.status === 200,
          latencyMs: this.options.now() - started,
          httpStatus: retry.status,
          jsonModeSupported: false,
          error: retry.status === 200 ? null : `HTTP ${retry.status}: ${retry.text.slice(0, 300)}`,
          model: this.options.model,
        };
      }
      return {
        ok: false,
        latencyMs,
        httpStatus: result.status,
        jsonModeSupported: !this.jsonModeDisabled,
        error: `HTTP ${result.status}: ${result.text.slice(0, 300)}`,
        model: this.options.model,
      };
    } catch (error) {
      return {
        ok: false,
        latencyMs: this.options.now() - started,
        httpStatus: null,
        jsonModeSupported: !this.jsonModeDisabled,
        error: `${(error as Error).name}: ${(error as Error).message}`,
        model: this.options.model,
      };
    }
  }
}

