/**
 * Stage 1.5 收口抽测：用真实 DeepSeek 对 N 根已收盘 K 线各跑一次决策，
 * 统计解析失败分类，重点是 UNEXPECTED_FIELD（幻觉字段，例如 *_note）必须为 0。
 *
 *   node --experimental-strip-types scripts/ai-field-probe.ts --samples 10
 *   node --experimental-strip-types scripts/ai-field-probe.ts --samples 10 --symbol ETHUSDT
 *
 * 只读公开行情 + 模型调用，不碰任何下单接口。
 */
import fs from 'node:fs';
import path from 'node:path';

import { enabledSymbols, loadConfig } from '../src/config.ts';
import { BinanceFuturesBroker } from '../src/brokers/binance-futures.ts';
import { DeepSeekClient } from '../src/ai/deepseek-client.ts';
import { extractFirstJsonObject } from '../src/ai/schema.ts';
import { buildAiFeatureSnapshot } from '../src/scanner/feature-builder.ts';

interface Sample {
  index: number;
  symbol: string;
  barOpenMs: number;
  ok: boolean;
  failureCode: string | null;
  latencyMs: number;
  action: string | null;
  confidence: number | null;
  unexpectedKeys: string[];
  noteKeys: string[];
  rawText: string | null;
}

function argValue(argv: string[], name: string): string | null {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? (argv[index + 1] ?? null) : null;
}

const NOTE_KEY = /(^|_)note$|^notes?$|^comment$|^explanation$/i;

function keysOf(rawText: string | null): { keys: string[]; noteKeys: string[] } {
  if (!rawText) return { keys: [], noteKeys: [] };
  const candidate = rawText.trim().startsWith('{') && rawText.trim().endsWith('}')
    ? rawText.trim()
    : extractFirstJsonObject(rawText);
  if (!candidate) return { keys: [], noteKeys: [] };
  try {
    const parsed = JSON.parse(candidate) as Record<string, unknown>;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { keys: [], noteKeys: [] };
    const keys = Object.keys(parsed);
    return { keys, noteKeys: keys.filter((key) => NOTE_KEY.test(key)) };
  } catch {
    return { keys: [], noteKeys: [] };
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const samplesWanted = Number(argValue(argv, 'samples') ?? '10');
  const onlySymbol = argValue(argv, 'symbol');
  const config = loadConfig();
  const broker = new BinanceFuturesBroker({
    apiKey: config.binance.apiKey,
    apiSecret: config.binance.apiSecret,
    baseUrl: config.binance.baseUrl,
    mode: config.mode,
    timeoutMs: config.binance.timeoutMs,
    logger: (line) => console.log(`[broker] ${line}`),
  });
  const deepseek = new DeepSeekClient({
    apiKey: config.ai.apiKey,
    baseUrl: config.ai.baseUrl,
    model: config.ai.model,
    timeoutMs: config.ai.timeoutMs,
    temperature: config.ai.temperature,
    maxTokens: config.ai.maxTokens,
    promptVersion: config.ai.promptVersion,
    jsonMode: config.ai.jsonMode,
    sessionHeader: config.ai.sessionHeader,
    extraHeaders: config.ai.extraHeaders,
    logger: (line) => console.log(`[deepseek] ${line}`),
  });

  const symbols = onlySymbol ? [onlySymbol] : enabledSymbols(config.live).map((item) => item.symbol);
  const samples: Sample[] = [];
  const startedAt = Date.now();

  for (const symbol of symbols) {
    if (samples.length >= samplesWanted) break;
    const klines1h = await broker.getKlines(symbol, '1h', config.live.analysisWindowBars + 40);
    const klines4h = await broker.getKlines(symbol, '4h', 200);
    const closed = klines1h.filter((bar) => bar.closed === true);

    for (let offset = 0; offset < 30 && samples.length < samplesWanted; offset += 1) {
      const bar = closed.at(-1 - offset);
      if (!bar) break;
      const feature = buildAiFeatureSnapshot({
        symbol,
        closedBarTimeMs: bar.time * 1000,
        candles1h: klines1h,
        candles4h: klines4h,
        book: { bestBid: bar.close, bestAsk: bar.close },
        fundingRate8h: 0,
        account: { equityUsd: config.live.accountEquityUsd, hasOpenPosition: false, dailyRealizedPnlUsd: 0, consecutiveLosses: 0, recentDecisions5: [] },
        promptVersion: config.ai.promptVersion,
        analysisWindowBars: config.live.analysisWindowBars,
        referencePrice: bar.close,
      });
      if (!feature.ok) continue;
      const outcome = await deepseek.decide(feature.snapshot);
      const { keys, noteKeys } = keysOf(outcome.rawText);
      const allowed = new Set(['action', 'confidence', 'sizeMultiplier', 'tpMode', 'riskFlags', 'reasoning']);
      const unexpectedKeys = keys.filter((key) => !allowed.has(key));
      const sample: Sample = {
        index: samples.length + 1,
        symbol,
        barOpenMs: bar.time * 1000,
        ok: outcome.ok,
        failureCode: outcome.failureCode,
        latencyMs: Math.round(outcome.latencyMs),
        action: outcome.ok ? outcome.decision.action : null,
        confidence: outcome.ok ? outcome.decision.confidence : null,
        unexpectedKeys,
        noteKeys,
        rawText: outcome.rawText,
      };
      samples.push(sample);
      console.log(
        `[probe] ${sample.index}/${samplesWanted} ${symbol} ${new Date(sample.barOpenMs).toISOString()} ok=${sample.ok} failure=${sample.failureCode ?? '-'} keys=[${keys.join(',')}] latency=${sample.latencyMs}ms`,
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  const unexpected = samples.filter((item) => item.failureCode === 'UNEXPECTED_FIELD');
  const noteHits = samples.filter((item) => item.noteKeys.length > 0);
  const byCode: Record<string, number> = {};
  for (const sample of samples) {
    const code = sample.ok ? 'OK' : (sample.failureCode ?? 'UNKNOWN');
    byCode[code] = (byCode[code] ?? 0) + 1;
  }
  const summary = {
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    promptVersion: config.ai.promptVersion,
    model: config.ai.model,
    requested: samplesWanted,
    completed: samples.length,
    ok: samples.filter((item) => item.ok).length,
    UNEXPECTED_FIELD: unexpected.length,
    noteKeyHits: noteHits.length,
    byCode,
    samples,
  };
  const outDir = path.resolve(config.engineRoot, 'docs', 'stage1.5');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const jsonFile = path.join(outDir, `ai-field-probe-${stamp}.json`);
  fs.writeFileSync(jsonFile, JSON.stringify(summary, null, 2), 'utf8');
  const logFile = path.join(outDir, `ai-field-probe-${stamp}.log`);
  fs.writeFileSync(
    logFile,
    [
      `# AI 字段合规抽测 ${summary.generatedAt}`,
      `# promptVersion=${summary.promptVersion} model=${summary.model}`,
      `# samples=${summary.completed}/${summary.requested} ok=${summary.ok}`,
      `# UNEXPECTED_FIELD = ${summary.UNEXPECTED_FIELD}`,
      `# noteLikeKeyHits = ${summary.noteKeyHits}`,
      `# byCode = ${JSON.stringify(byCode)}`,
      '',
      ...samples.map(
        (item) =>
          `${item.index}\t${item.symbol}\t${new Date(item.barOpenMs).toISOString()}\tok=${item.ok}\tfailure=${item.failureCode ?? '-'}\tunexpected=[${item.unexpectedKeys.join(',')}]\tlatency=${item.latencyMs}\traw=${(item.rawText ?? '').replace(/\s+/g, ' ').slice(0, 400)}`,
      ),
    ].join('\n'),
    'utf8',
  );

  console.log(
    JSON.stringify({ summary: { ...summary, samples: undefined }, jsonFile, logFile }, null, 2),
  );
  if (samples.length < samplesWanted) {
    console.error(`[probe] 只完成 ${samples.length}/${samplesWanted} 条样本（可交易窗口不足）`);
    process.exitCode = 1;
  } else if (summary.UNEXPECTED_FIELD > 0) {
    console.error(`[probe] UNEXPECTED_FIELD=${summary.UNEXPECTED_FIELD}，必须为 0`);
    process.exitCode = 1;
  }
}

await main();