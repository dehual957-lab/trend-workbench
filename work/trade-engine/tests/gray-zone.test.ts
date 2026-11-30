import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildGrayZonePrompt,
  detectGrayZone,
  estimateGrayZonePromptTokens,
  evaluateGrayZoneWithAi,
  parseGrayZoneVerdict,
  type GrayZoneInput,
} from '../src/ai/gray-zone.ts';
import { DeepSeekClient } from '../src/ai/deepseek-client.ts';
import { adverseWickRatioForBar, mapGrayZoneEvaluationToGate } from '../src/index.ts';

function input(overrides: Partial<GrayZoneInput> = {}): GrayZoneInput {
  return {
    symbol: 'ETHUSDT',
    direction: 'LONG',
    entryPrice: 100,
    stopLoss: 98,
    tp1: 104,
    netRr: 1.8,
    fundingRate8h: 0.0001,
    regime: 'trend',
    volatilityPercentile: 40,
    priceVsCenter: 'ABOVE',
    adverseWickRatio: 0.2,
    hasDivergenceCandidate: false,
    ...overrides,
  };
}

test('五类灰区触发条件分别命中 reason code', () => {
  assert.deepEqual(detectGrayZone(input({ direction: 'SHORT', fundingRate8h: -0.0005 })).triggers, [
    'EXTREME_ADVERSE_FUNDING',
  ]);
  assert.deepEqual(detectGrayZone(input({ direction: 'LONG', fundingRate8h: 0.001 })).triggers, [
    'EXTREME_ADVERSE_FUNDING',
  ]);

  assert.deepEqual(detectGrayZone(input({ netRr: 1 })).triggers, ['BORDERLINE_NET_RR']);
  assert.deepEqual(detectGrayZone(input({ netRr: 1.349 })).triggers, ['BORDERLINE_NET_RR']);
  assert.deepEqual(detectGrayZone(input({ netRr: 1.35 })).triggers, []);

  assert.deepEqual(detectGrayZone(input({ regime: 'volatile' })).triggers, ['EXTREME_VOLATILITY']);
  assert.deepEqual(detectGrayZone(input({ volatilityPercentile: 90 })).triggers, ['EXTREME_VOLATILITY']);

  assert.deepEqual(detectGrayZone(input({ adverseWickRatio: 0.55 })).triggers, ['ADVERSE_WICK_REJECTION']);
  assert.deepEqual(detectGrayZone(input({ priceVsCenter: 'INSIDE' })).triggers, ['STRUCTURAL_CONFLICT']);
  assert.deepEqual(detectGrayZone(input({ hasDivergenceCandidate: true })).triggers, ['STRUCTURAL_CONFLICT']);
});

test('非灰区直接跳过，evaluate 不调用模型', async () => {
  const sample = input();
  const check = detectGrayZone(sample);
  assert.equal(check.isGrayZone, false);
  assert.deepEqual(check.triggers, []);
  assert.equal(check.summary, '常规清晰信号，免调用 AI');

  let calls = 0;
  const result = await evaluateGrayZoneWithAi(sample, check, async () => {
    calls += 1;
    return '{}';
  });
  assert.equal(calls, 0);
  assert.equal(result.aiCalled, false);
  assert.equal(result.verdict.decision, 'PASS');
  assert.equal(result.fallback, false);
});

test('灰区 Prompt 紧凑且包含触发码，估算不超过 700 tokens', () => {
  const sample = input({
    symbol: `LONG-SYMBOL-${'X'.repeat(500)}`,
    direction: 'SHORT',
    fundingRate8h: -0.0006,
    netRr: 1.2,
    volatilityPercentile: 96,
  });
  const check = detectGrayZone(sample);
  const prompt = buildGrayZonePrompt(sample, check.triggers);
  assert.match(prompt.user, /TRIGGERS=EXTREME_ADVERSE_FUNDING,BORDERLINE_NET_RR,EXTREME_VOLATILITY/);
  assert.match(prompt.system, /PASS\|HALF_SIZE\|VETO/);
  assert.doesNotMatch(prompt.system, /confidence/);
  assert.ok(estimateGrayZonePromptTokens(prompt) <= 700, `tokens=${estimateGrayZonePromptTokens(prompt)}`);
});

test('解析灰区 JSON，reasoning 超过 200 字时先截断再校验', () => {
  const parsed = parseGrayZoneVerdict(
    `模型结论：${JSON.stringify({
      decision: 'HALF_SIZE',
      riskFlags: ['BORDERLINE_NET_RR'],
      reasoning: '边界'.repeat(180),
    })}`,
  );
  assert.equal(parsed.fallback, false);
  assert.equal(parsed.verdict.decision, 'HALF_SIZE');
  assert.equal(parsed.verdict.reasoning.length, 200);
});

test('灰区输出保持 strictObject：多余字段安全降级', () => {
  const parsed = parseGrayZoneVerdict(
    JSON.stringify({
      decision: 'PASS',
      riskFlags: [],
      reasoning: '没有额外风险。',
      confidence: 0.9,
    }),
    ['BORDERLINE_NET_RR'],
  );
  assert.equal(parsed.fallback, true);
  assert.equal(parsed.verdict.decision, 'HALF_SIZE');
  assert.match(parsed.failureReason ?? '', /schema/);
});

test('畸形 JSON 的普通灰区安全降级 HALF_SIZE', async () => {
  const sample = input({ netRr: 1.1 });
  const check = detectGrayZone(sample);
  const result = await evaluateGrayZoneWithAi(sample, check, async () => '这不是 JSON');
  assert.equal(result.aiCalled, true);
  assert.equal(result.fallback, true);
  assert.equal(result.verdict.decision, 'HALF_SIZE');
  assert.ok(result.verdict.riskFlags.includes('GRAY_ZONE_FALLBACK'));
  assert.match(result.failureReason ?? '', /JSON/);
});

test('模型超时且命中极端逆向资金费时安全降级 VETO', async () => {
  const sample = input({ direction: 'SHORT', fundingRate8h: -0.0005 });
  const check = detectGrayZone(sample);
  const result = await evaluateGrayZoneWithAi(sample, check, async () => {
    throw new DOMException('timed out', 'TimeoutError');
  });
  assert.equal(result.fallback, true);
  assert.equal(result.verdict.decision, 'VETO');
  assert.ok(result.verdict.riskFlags.includes('EXTREME_ADVERSE_FUNDING'));
  assert.match(result.failureReason ?? '', /TimeoutError/);
});

test('DeepSeekClient.completeText 支持 OpenAI 与 Anthropic 协议并可串联灰区裁决', async () => {
  const openaiClient = new DeepSeekClient({
    apiKey: 'test-key',
    baseUrl: 'https://mock.local/v1',
    model: 'deepseek-chat',
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '{"decision":"HALF_SIZE","riskFlags":["BORDERLINE_NET_RR"],"reasoning":"盈亏比偏紧，建议半仓。"}',
              },
              finish_reason: 'stop',
            },
          ],
        }),
        { status: 200 },
      )) as unknown as typeof fetch,
  });

  const sample = input({ netRr: 1.15 });
  const check = detectGrayZone(sample);
  const evalOpenai = await evaluateGrayZoneWithAi(sample, check, (sys, usr) =>
    openaiClient.completeText(sys, usr),
  );
  assert.equal(evalOpenai.fallback, false);
  assert.equal(evalOpenai.verdict.decision, 'HALF_SIZE');

  const mappedHalf = mapGrayZoneEvaluationToGate('LONG', evalOpenai);
  assert.equal(mappedHalf.gatePolicy, 'PLAN_FIRST');
  assert.equal(mappedHalf.decision.action, 'LONG');
  assert.equal(mappedHalf.decision.sizeMultiplier, 0.5);
  assert.equal(mappedHalf.aiFallback, false);

  const anthropicClient = new DeepSeekClient({
    apiKey: 'test-key',
    baseUrl: 'https://mock.local/anthropic/v1',
    model: 'deepseek-chat',
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          content: [
            {
              type: 'text',
              text: '{"decision":"VETO","riskFlags":["EXTREME_ADVERSE_FUNDING"],"reasoning":"空头资金费严重逆向，否决开仓。"}',
            },
          ],
          stop_reason: 'end_turn',
        }),
        { status: 200 },
      )) as unknown as typeof fetch,
  });

  const shortSample = input({ direction: 'SHORT', fundingRate8h: -0.0008 });
  const evalAnthropic = await evaluateGrayZoneWithAi(shortSample, detectGrayZone(shortSample), (sys, usr) =>
    anthropicClient.completeText(sys, usr),
  );
  assert.equal(evalAnthropic.fallback, false);
  const mappedVeto = mapGrayZoneEvaluationToGate('SHORT', evalAnthropic);
  assert.equal(mappedVeto.gatePolicy, 'AI_VETO');
  assert.equal(mappedVeto.decision.action, 'HOLD');
  assert.equal(mappedVeto.aiFallback, false);
});

test('adverseWickRatioForBar 正确区分多空不利影线占比', () => {
  const longRejectionBar = { time: 1, open: 100, high: 110, low: 99, close: 102, volume: 10, closed: true };
  const shortRejectionBar = { time: 1, open: 100, high: 101, low: 90, close: 98, volume: 10, closed: true };
  // LONG 看上影线: (110 - 102) / (110 - 99) = 8/11 ≈ 0.727
  const longRatio = adverseWickRatioForBar(longRejectionBar, 'LONG')!;
  assert.ok(Math.abs(longRatio - 8 / 11) < 1e-6);
  // SHORT 看下影线: (98 - 90) / (101 - 90) = 8/11 ≈ 0.727
  const shortRatio = adverseWickRatioForBar(shortRejectionBar, 'SHORT')!;
  assert.ok(Math.abs(shortRatio - 8 / 11) < 1e-6);
});
