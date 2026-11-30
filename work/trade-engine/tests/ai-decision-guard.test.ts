import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { DeepSeekClient } from '../src/ai/deepseek-client.ts';
import { AiDecisionSchema, extractFirstJsonObject, parseAiDecision, safeHold } from '../src/ai/schema.ts';
import { buildPrompt } from '../src/ai/prompt.ts';
import type { AiFeatureSnapshot } from '../src/scanner/feature-builder.ts';

const SNAPSHOT: AiFeatureSnapshot = {
  schemaVersion: 'v1',
  promptVersion: 'tw-ai-prompt-v1.0.0',
  symbol: 'ETHUSDT',
  timeframe: '1h',
  higherTimeframe: '4h',
  closedBarTimeMs: 1_764_440_400_000,
  marketMicrostructure: {
    bestBid: 3472.2,
    bestAsk: 3472.22,
    spreadBps: 0.06,
    fundingRate8h: 0.0001,
    atr14: 32.8,
    atrPct: 0.94,
    entryDeviationPct: 0.09,
  },
  workbenchSignals: {
    regime: 'trend',
    higherDirection: 'long',
    primaryDirection: 'long',
    structureBiasLongPct: 67,
    structureBiasShortPct: 33,
    toolDecision: { direction: 'long', state: 'tracking', biasLabel: '结构偏多' },
    marketState: { adx: 28.4, volatilityPercentile: 62, direction: 'long' },
    higherContext: {
      regime: 'trend',
      latestStrokeDirection: 'up',
      activeCenterHigh: null,
      activeCenterLow: null,
      biasLongPct: 64,
    },
    macd: { dif: 12.3, dea: 9.8, hist: 2.5, hist3: [1.2, 1.9, 2.5] },
    confluence: {
      macdDirection: 'long',
      macdMomentum: 'strengthening',
      volumeRatio: 1.18,
      volumeParticipation: 'normal',
      higherDirection: 'long',
      longStatus: 'aligned',
      shortStatus: 'opposed',
    },
    signals: [{ side: 'long', type: 'second-buy', price: 3450.2, confirmed: true }],
    chanContext: {
      latestStrokeDirection: 'up',
      strokeConfirmLagBars: 13,
      activeCenterHigh: null,
      activeCenterLow: null,
      priceVsCenter: 'NONE',
    },
    tradePlan: {
      direction: 'LONG',
      entryLow: 3473.1,
      entryHigh: 3477.4,
      triggerPrice: 3477.4,
      triggerRule: 'close-above',
      stopLoss: 3408.34,
      tp1: 3585.47,
      tp2: null,
      rrTp1: 1.5,
      setupType: '近端结构突破',
      status: 'forecast-confirmed',
      priority: 'primary',
      ageBars: 2,
    },
    plans: [
      {
        direction: 'LONG',
        entryLow: 3473.1,
        entryHigh: 3477.4,
        triggerPrice: 3477.4,
        triggerRule: 'close-above',
        stopLoss: 3408.34,
        tp1: 3585.47,
        tp2: null,
        rrTp1: 1.5,
        setupType: '近端结构突破',
        status: 'forecast-confirmed',
        priority: 'primary',
        ageBars: 2,
      },
    ],
    breakoutFlow: { activeBuyRatio: null, vwapAligned: null },
  },
  recentBars20: Array.from({ length: 20 }, (_, index) => ({
    t: 1_764_400_400 - (19 - index) * 3600,
    retPct: 0.12,
    bodyRatio: 0.6,
    upperWickRatio: 0.2,
    lowerWickRatio: 0.2,
    volRatioToMa20: 1.1,
  })),
  accountContext: { equityUsd: 200, hasOpenPosition: false, dailyRealizedPnlUsd: 0, consecutiveLosses: 0, recentDecisions5: [] },
};

function validDecision(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: 'LONG',
    confidence: 0.71,
    sizeMultiplier: 1,
    tpMode: 'TP1_FULL',
    riskFlags: ['HIGH_CONFIRM_LAG'],
    reasoning: '结构方向与高周期一致，盈亏比 1.5，按满仓执行。',
    ...overrides,
  };
}

/** 起一个可控的 AI 上游，用来注入超时/非法 JSON/幻觉字段。 */
async function withUpstream(
  handler: (body: string, res: http.ServerResponse) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => handler(Buffer.concat(chunks).toString('utf8'), res));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  try {
    await run(`http://127.0.0.1:${port}/v1`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function client(baseUrl: string, overrides: Partial<ConstructorParameters<typeof DeepSeekClient>[0]> = {}): DeepSeekClient {
  return new DeepSeekClient({
    apiKey: 'test-key',
    baseUrl,
    model: 'deepseek-chat',
    timeoutMs: 600,
    promptVersion: 'tw-ai-prompt-v1.0.0',
    jsonMode: 'on',
    sessionHeader: null,
    ...overrides,
  });
}

test('正常 JSON → 解析为强类型决策', async () => {
  await withUpstream(
    (_body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'deepseek-chat',
          choices: [{ message: { content: JSON.stringify(validDecision()) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1500, completion_tokens: 80 },
        }),
      );
    },
    async (baseUrl) => {
      const outcome = await client(baseUrl).decide(SNAPSHOT);
      assert.equal(outcome.ok, true);
      assert.equal(outcome.usedFallback, false);
      assert.equal(outcome.decision.action, 'LONG');
      assert.equal(outcome.decision.confidence, 0.71);
      assert.equal(outcome.promptTokens, 1500);
      assert.equal(outcome.completionTokens, 80);
    },
  );
});

test('超时 → 安全降级 HOLD，且不做第二次请求（禁止重试）', async () => {
  let calls = 0;
  await withUpstream(
    (_body, _res) => {
      calls += 1;
      // 故意不响应
    },
    async (baseUrl) => {
      const outcome = await client(baseUrl, { timeoutMs: 300 }).decide(SNAPSHOT);
      assert.equal(outcome.ok, false);
      assert.equal(outcome.usedFallback, true);
      assert.equal(outcome.failureCode, 'TIMEOUT');
      assert.equal(outcome.decision.action, 'HOLD');
      assert.equal(calls, 1, '超时后不允许重试');
    },
  );
});

test('HTTP 500 → HOLD（记录错误原文）', async () => {
  await withUpstream(
    (_body, res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'boom' } }));
    },
    async (baseUrl) => {
      const outcome = await client(baseUrl).decide(SNAPSHOT);
      assert.equal(outcome.ok, false);
      assert.equal(outcome.failureCode, 'HTTP_ERROR');
      assert.equal(outcome.httpStatus, 500);
      assert.match(outcome.errorText ?? '', /500/);
      assert.equal(outcome.decision.action, 'HOLD');
    },
  );
});

test('非法 JSON（模型写了一堆解释文字）→ 提取首个对象后仍然可用', async () => {
  await withUpstream(
    (_body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: { content: `好的，我的判断是：\n${JSON.stringify(validDecision())}\n以上。` },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    },
    async (baseUrl) => {
      const outcome = await client(baseUrl, { jsonMode: 'off' }).decide(SNAPSHOT);
      assert.equal(outcome.ok, true);
      assert.equal(outcome.decision.action, 'LONG');
    },
  );
});

test('完全没有 JSON → HOLD', async () => {
  await withUpstream(
    (_body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '我认为应该观望，不做任何操作。' }, finish_reason: 'stop' }] }));
    },
    async (baseUrl) => {
      const outcome = await client(baseUrl).decide(SNAPSHOT);
      assert.equal(outcome.ok, false);
      assert.equal(outcome.failureCode, 'PARSE');
      assert.equal(outcome.decision.action, 'HOLD');
    },
  );
});

test('reasoning 超过 400 字：截断后仍按有效决策解析', () => {
  const parsed = parseAiDecision(JSON.stringify(validDecision({ reasoning: '结'.repeat(500) })));
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.ok(parsed.decision.reasoning.length <= 400);
    assert.ok(parsed.decision.reasoning.endsWith('…'));
  }
});

test('幻觉字段（模型想自己定止损/杠杆）→ HOLD', async () => {
  await withUpstream(
    (_body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: { content: JSON.stringify(validDecision({ stopLoss: 3000, leverage: 5, quantity: 10 })) },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    },
    async (baseUrl) => {
      const outcome = await client(baseUrl).decide(SNAPSHOT);
      assert.equal(outcome.ok, false);
      assert.equal(outcome.failureCode, 'UNEXPECTED_FIELD');
      assert.match(outcome.errorText ?? '', /stopLoss/);
      assert.equal(outcome.decision.action, 'HOLD');
    },
  );
});

test('字段类型错（confidence 是字符串）→ HOLD', async () => {
  await withUpstream(
    (_body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(validDecision({ confidence: '0.9' })) } }] }));
    },
    async (baseUrl) => {
      const outcome = await client(baseUrl).decide(SNAPSHOT);
      assert.equal(outcome.ok, false);
      assert.equal(outcome.failureCode, 'SCHEMA_MISMATCH');
      assert.equal(outcome.decision.action, 'HOLD');
    },
  );
});

test('sizeMultiplier 只接受 0.5 / 1.0；tpMode 只接受两种', () => {
  assert.equal(AiDecisionSchema.safeParse(validDecision({ sizeMultiplier: 0.75 })).success, false);
  assert.equal(AiDecisionSchema.safeParse(validDecision({ sizeMultiplier: 0.5 })).success, true);
  assert.equal(AiDecisionSchema.safeParse(validDecision({ sizeMultiplier: 1.0 })).success, true);
  assert.equal(AiDecisionSchema.safeParse(validDecision({ tpMode: 'TP1_HALF' })).success, false);
  assert.equal(AiDecisionSchema.safeParse(validDecision({ riskFlags: Array.from({ length: 7 }, () => 'X') })).success, false);
  assert.equal(AiDecisionSchema.safeParse(validDecision({ reasoning: '太短' })).success, false);
  assert.equal(AiDecisionSchema.safeParse(validDecision({ confidence: 1.2 })).success, false);
});

test('finish_reason=length（推理模型截断）→ 明确标记 TRUNCATED', async () => {
  await withUpstream(
    (_body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"action":"LON' }, finish_reason: 'length' }] }));
    },
    async (baseUrl) => {
      const outcome = await client(baseUrl).decide(SNAPSHOT);
      assert.equal(outcome.ok, false);
      assert.equal(outcome.failureCode, 'TRUNCATED');
      assert.equal(outcome.decision.action, 'HOLD');
    },
  );
});

test('reasoner 模型自动关闭 temperature 与 response_format', async () => {
  let received: Record<string, unknown> = {};
  await withUpstream(
    (body, res) => {
      received = JSON.parse(body) as Record<string, unknown>;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(validDecision()) }, finish_reason: 'stop' }] }));
    },
    async (baseUrl) => {
      await client(baseUrl, { model: 'deepseek-reasoner' }).decide(SNAPSHOT);
      assert.equal(received.temperature, undefined);
      assert.equal(received.response_format, undefined);
      assert.equal(received.max_tokens, 1600, '推理模型抬到 1600，避免 800 被 reasoning 烧光');
    },
  );
});

test('会话头（OpenCode Go 网关要求）被正确带上', async () => {
  await withUpstream(
    (_body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(validDecision()) }, finish_reason: 'stop' }] }));
    },
    async (baseUrl) => {
      let captured: Record<string, string> = {};
      const probe = new DeepSeekClient({
        apiKey: 'test-key',
        baseUrl,
        model: 'deepseek-chat',
        timeoutMs: 600,
        promptVersion: 'tw-ai-prompt-v1.0.0',
        jsonMode: 'on',
        sessionHeader: 'x-opencode-session',
        fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) => {
          captured = (init?.headers ?? {}) as Record<string, string>;
          return fetch(input as string, init);
        }) as typeof fetch,
      });
      const outcome = await probe.decide(SNAPSHOT);
      assert.equal(outcome.ok, true);
      assert.ok(captured['x-opencode-session'], '缺少会话头');
      assert.equal(captured['authorization'], 'Bearer test-key');
    },
  );
});

test('extractFirstJsonObject 跳过字符串里的花括号与转义', () => {
  // 从第一个 { 开始的配平对象（前面没有花括号的干扰）
  assert.equal(extractFirstJsonObject('前言：{"a":{"b":"}"},"c":1} 后记'), '{"a":{"b":"}"},"c":1}');
  // 括号出现在字符串里不影响配平
  assert.equal(extractFirstJsonObject('{"a":"\\"}"}'), '{"a":"\\"}"}');
  assert.equal(extractFirstJsonObject('no json here'), null);
  const parsed = parseAiDecision('{"action":"HOLD","confidence":0,"sizeMultiplier":1,"tpMode":"TP1_FULL","riskFlags":[],"reasoning":"数据自相矛盾，观望。","extra":1}');
  assert.equal(parsed.ok, false);
  if (!parsed.ok) assert.equal(parsed.code, 'UNEXPECTED_FIELD');
});

test('safeHold 永远产出合法 schema', () => {
  const fallback = safeHold('超时');
  assert.equal(AiDecisionSchema.safeParse(fallback).success, true);
  assert.equal(fallback.action, 'HOLD');
  assert.equal(fallback.confidence, 0);
  assert.ok(AiDecisionSchema.safeParse(safeHold('')).success);
});

test('prompt 里包含版本号、计划方向与全部关键字段，且特征 token 数在预算内', () => {
  const prompt = buildPrompt(SNAPSHOT);
  assert.match(prompt.system, /TW-EXEC-REVIEWER/);
  assert.match(prompt.system, /tw-ai-prompt-v1\.0\.0/);
  assert.match(prompt.user, /PLAN_L zone=/);
  assert.match(prompt.user, /PLAN_PREF dir=LONG/);
  assert.match(prompt.user, /CONFLUENCE macd=long\/strengthening/);
  assert.match(prompt.user, /MACD dif=12.3/);
  assert.match(prompt.user, /TOOL dir=long/);
  assert.match(prompt.user, /confirmLagBars=13/);
  assert.match(prompt.user, /BARS20/);
  assert.ok(prompt.estimatedFeatureTokens < 2500, `特征 token=${prompt.estimatedFeatureTokens}`);
  assert.ok(prompt.estimatedTotalTokens < 3500, `总 token=${prompt.estimatedTotalTokens}`);
  assert.doesNotMatch(prompt.system, /\{\{PROMPT_VERSION\}\}/);
});


test('Anthropic Messages 协议：/anthropic 网关自动切换，解析 text 块并忽略 thinking', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
  const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(url),
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return new Response(
      JSON.stringify({
        id: 'msg_1',
        model: 'deepseek-x',
        content: [
          { type: 'thinking', thinking: '先想一想' },
          { type: 'text', text: JSON.stringify(validDecision()) },
        ],
        usage: { input_tokens: 1200, output_tokens: 90 },
        stop_reason: 'end_turn',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  const client = new DeepSeekClient({
    apiKey: 'k',
    baseUrl: 'https://gw.example/apps/anthropic',
    model: 'deepseek-x',
    fetchImpl,
    promptVersion: 'tw-ai-prompt-v1.0.1',
  });
  assert.equal(client.apiStyleUsed, 'anthropic');
  const outcome = await client.decide(SNAPSHOT);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.decision.action, 'LONG');
  assert.equal(outcome.promptTokens, 1200);
  assert.equal(outcome.completionTokens, 90);
  assert.equal(outcome.jsonModeUsed, false);
  assert.match(calls[0]!.url, /\/apps\/anthropic\/v1\/messages$/);
  assert.equal(typeof calls[0]!.body.system, 'string');
  assert.equal(calls[0]!.body.response_format, undefined);
  assert.equal(calls[0]!.headers['anthropic-version'], '2023-06-01');
});

test('OpenAI 兼容端点仍走 chat/completions（不误切协议）', async () => {
  const urls: string[] = [];
  const fetchImpl = (async (url: RequestInfo | URL) => {
    urls.push(String(url));
    return new Response(
      JSON.stringify({
        model: 'deepseek-chat',
        choices: [{ message: { content: JSON.stringify(validDecision()) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1000, completion_tokens: 80 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;
  const client = new DeepSeekClient({ apiKey: 'k', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', fetchImpl });
  assert.equal(client.apiStyleUsed, 'openai');
  const outcome = await client.decide(SNAPSHOT);
  assert.equal(outcome.ok, true);
  assert.match(urls[0]!, /\/v1\/chat\/completions$/);
});
