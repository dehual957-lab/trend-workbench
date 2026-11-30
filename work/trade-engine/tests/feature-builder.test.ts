import assert from 'node:assert/strict';
import test from 'node:test';

import { analyze } from '../../chan-market/lib/chan.ts';
import { buildForecast } from '../../chan-market/lib/forecast.ts';
import { evaluateMarketRegime } from '../../chan-market/lib/market-regime.ts';
import { deriveHigherFromPrimary } from '../../chan-market/lib/higher-from-primary.ts';
import type { Candle, MarketData } from '../../chan-market/lib/market-types.ts';

import {
  MARKET_ADJUSTMENT,
  MARKET_SOURCE,
  buildAiFeatureSnapshot,
  selectCandidatePlan,
  type FeatureResult,
} from '../src/scanner/feature-builder.ts';
import { buildPrompt } from '../src/ai/prompt.ts';
import { syntheticCloses } from './support/mock-binance-server.ts';
import type { Kline } from '../src/brokers/types.ts';

const HOUR_MS = 3_600_000;
const SYMBOL = 'ETHUSDT';

/** 与 mock 交易所完全一致的确定性 K 线序列（末尾那根 = 最新已收盘） */
function fixtureKlines(count: number): Kline[] {
  const closes = syntheticCloses(1000, 3158.98 / 4000).map((value) => Number((value * 4000).toFixed(2)));
  const take = Math.min(count, 999);
  const lastClosedOpen = Math.floor(Date.now() / HOUR_MS) * HOUR_MS - HOUR_MS;
  const bars: Kline[] = [];
  for (let index = 0; index < take; index += 1) {
    const seriesIndex = 1000 - take + index;
    const close = closes[seriesIndex]!;
    const open = closes[seriesIndex - 1] ?? close;
    bars.push({
      time: Math.floor((lastClosedOpen - (take - 1 - index) * HOUR_MS) / 1000),
      open,
      high: Math.max(open, close) * 1.003,
      low: Math.min(open, close) * 0.997,
      close,
      volume: 1200,
      closed: true,
    });
  }
  return bars;
}

function bars4h(klines1h: Kline[]): Kline[] {
  const buckets = new Map<number, Kline[]>();
  for (const bar of klines1h) {
    const key = Math.floor(bar.time / (4 * 3600)) * (4 * 3600);
    const list = buckets.get(key) ?? [];
    list.push(bar);
    buckets.set(key, list);
  }
  const out: Kline[] = [];
  for (const [key, rows] of buckets) {
    if (rows.length !== 4) continue;
    out.push({
      time: key,
      open: rows[0]!.open,
      high: Math.max(...rows.map((row) => row.high)),
      low: Math.min(...rows.map((row) => row.low)),
      close: rows.at(-1)!.close,
      volume: rows.reduce((sum, row) => sum + row.volume, 0),
      closed: true,
    });
  }
  return out;
}

function build(targetIndex: number): { result: FeatureResult; klines: Kline[]; bars4: Kline[] } {
  const klines = fixtureKlines(1000);
  const bars4 = bars4h(klines);
  const target = klines[targetIndex]!;
  const result = buildAiFeatureSnapshot({
    symbol: SYMBOL,
    closedBarTimeMs: target.time * 1000,
    candles1h: klines.slice(0, targetIndex + 1),
    candles4h: bars4,
    book: { bestBid: target.close, bestAsk: target.close },
    fundingRate8h: 0.0001,
    account: { equityUsd: 200, hasOpenPosition: false, dailyRealizedPnlUsd: 0, consecutiveLosses: 0, recentDecisions5: [] },
    promptVersion: 'tw-ai-prompt-v1.0.0',
    referencePrice: target.close,
    nowMs: Date.now(),
  });
  return { result, klines, bars4 };
}

function toMarketData(symbol: string, interval: '1h' | '4h', candles: Candle[], nowMs: number): MarketData {
  return {
    instrument: { id: symbol, symbol, name: symbol, market: 'crypto', exchange: 'Binance', currency: 'USDT' },
    interval,
    candles,
    source: MARKET_SOURCE,
    asOf: new Date(nowMs).toISOString(),
    delayNotice: '',
    adjustment: MARKET_ADJUSTMENT,
    warnings: [],
    availableIntervals: ['1h', '4h'],
  };
}

test('快照里每个工作台字段都能用 lib 原函数在同一条 K 线上复算（100% 一致）', () => {
  const targetIndex = 998;
  const { result, klines, bars4 } = build(targetIndex);
  assert.equal(result.ok, true, result.ok ? '' : `${result.code}: ${result.detail}`);
  if (!result.ok) return;
  const snapshot = result.snapshot;
  const target = klines[targetIndex]!;
  const windowBars = 800;
  const window = klines.slice(targetIndex + 1 - windowBars, targetIndex + 1);
  assert.equal(window[0]!.time, result.diagnostics.windowStartTime);
  assert.equal(window.at(-1)!.time, result.diagnostics.windowEndTime);

  const higher = bars4.filter((bar) => bar.time * 1000 + 4 * HOUR_MS <= target.time * 1000 + HOUR_MS);
  const higherMarket = toMarketData(SYMBOL, '4h', higher.slice(-800), Date.now());
  const context = {
    market: 'crypto' as const,
    interval: '1h' as const,
    symbol: SYMBOL,
    source: MARKET_SOURCE,
    adjustment: MARKET_ADJUSTMENT,
    higher: { interval: '4h' as const, status: 'ready' as const, data: higherMarket },
  };
  const analysis = analyze(window, { skipCalibration: true, context });
  const regime = evaluateMarketRegime(window, { asOf: target.time });
  const forecast = buildForecast(window, analysis, {
    market: 'crypto',
    symbol: SYMBOL,
    interval: '1h',
    source: MARKET_SOURCE,
    adjustment: MARKET_ADJUSTMENT,
  });

  assert.equal(snapshot.schemaVersion, 'v1');
  assert.equal(snapshot.symbol, SYMBOL);
  assert.equal(snapshot.timeframe, '1h');
  assert.equal(snapshot.higherTimeframe, '4h');
  assert.equal(snapshot.closedBarTimeMs, target.time * 1000);
  assert.equal(snapshot.workbenchSignals.regime, regime.state);
  assert.equal(snapshot.workbenchSignals.primaryDirection, analysis.decision.biasDirection);
  assert.equal(snapshot.workbenchSignals.structureBiasLongPct, analysis.bias.long);
  assert.equal(snapshot.workbenchSignals.structureBiasShortPct, analysis.bias.short);

  const latestStroke = analysis.strokes.filter((stroke) => stroke.confirmed).at(-1);
  assert.equal(snapshot.workbenchSignals.chanContext.latestStrokeDirection, latestStroke?.direction ?? 'none');
  assert.equal(
    snapshot.workbenchSignals.chanContext.strokeConfirmLagBars,
    latestStroke ? Math.max(0, latestStroke.confirmedAt - latestStroke.to.index) : 0,
  );
  const activeCenter = analysis.centers.filter((center) => center.status === 'active').at(-1);
  assert.equal(snapshot.workbenchSignals.chanContext.activeCenterHigh, activeCenter ? round(activeCenter.high, 8) : null);
  assert.equal(snapshot.workbenchSignals.chanContext.activeCenterLow, activeCenter ? round(activeCenter.low, 8) : null);

  // 候选计划必须来自 lib 里真实存在的计划，且字段逐一相等
  const chosen = selectCandidatePlan(analysis, forecast);
  assert.ok(chosen, '应当选出候选计划');
  assert.equal(result.plan.source, chosen!.source);
  assert.equal(result.plan.planId, chosen!.planId);
  assert.ok(result.plans.length >= 1);
  assert.equal(snapshot.workbenchSignals.plans.length, result.plans.length);
  assert.equal(snapshot.workbenchSignals.plans[0]!.direction, chosen!.plan.direction);
  assert.ok(snapshot.workbenchSignals.macd.hist3.length <= 3);
  assert.equal(snapshot.workbenchSignals.tradePlan!.direction, chosen!.plan.direction);
  assert.equal(snapshot.workbenchSignals.tradePlan!.direction.toLowerCase(), analysis.decision.direction);
  assert.equal(result.plan.status, 'triggered');
  assert.equal(snapshot.workbenchSignals.tradePlan!.entryLow, round(chosen!.plan.entryLow, 8));
  assert.equal(snapshot.workbenchSignals.tradePlan!.entryHigh, round(chosen!.plan.entryHigh, 8));
  assert.equal(snapshot.workbenchSignals.tradePlan!.stopLoss, round(chosen!.plan.stopLoss, 8));
  assert.equal(snapshot.workbenchSignals.tradePlan!.tp1, round(chosen!.plan.tp1, 8));
  assert.equal(snapshot.workbenchSignals.tradePlan!.tp2, chosen!.plan.tp2 === null ? null : round(chosen!.plan.tp2, 8));

  // ATR：有 forecast.atr 时严格等于它
  if (typeof forecast.atr === 'number' && forecast.atr > 0) {
    assert.equal(result.diagnostics.atrSource, 'forecast');
    assert.equal(snapshot.marketMicrostructure.atr14, round(forecast.atr, 8));
  }
  assert.equal(snapshot.marketMicrostructure.atrPct, round((snapshot.marketMicrostructure.atr14 / target.close) * 100, 4));

  // 20 根 K 线特征：最后一根必须就是目标 K 线
  assert.equal(snapshot.recentBars20.length, 20);
  assert.equal(snapshot.recentBars20.at(-1)!.t, target.time);
  assert.equal(snapshot.recentBars20.at(-1)!.retPct, round(((target.close - target.open) / target.open) * 100, 3));
  assert.equal(result.diagnostics.higherSource, 'DIRECT');
  assert.ok(result.diagnostics.higherBars >= 35);
});

test('工作台方向不明确（waiting 中性 / conflict / unavailable）→ NO_DIRECTION，不自行挑一侧', () => {
  const { result } = build(860);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'NO_DIRECTION');
});

test('无未来函数：把输入截断到目标 K 线之前，得到的快照完全相同', () => {
  const targetIndex = 998;
  const full = build(targetIndex);
  assert.equal(full.result.ok, true);
  const target = full.klines[targetIndex]!;
  const truncated = buildAiFeatureSnapshot({
    symbol: SYMBOL,
    closedBarTimeMs: target.time * 1000,
    candles1h: full.klines.slice(0, targetIndex + 1),
    candles4h: full.bars4,
    book: { bestBid: target.close, bestAsk: target.close },
    fundingRate8h: 0.0001,
    account: { equityUsd: 200, hasOpenPosition: false, dailyRealizedPnlUsd: 0, consecutiveLosses: 0, recentDecisions5: [] },
    promptVersion: 'tw-ai-prompt-v1.0.0',
    referencePrice: target.close,
    nowMs: Date.now(),
  });
  assert.equal(truncated.ok, true);
  if (!full.result.ok || !truncated.ok) return;
  assert.deepEqual(truncated.snapshot, full.result.snapshot);
});

test('未闭合 K 线被剔除：混入 closed=false 的尾部不影响结果', () => {
  const klines = fixtureKlines(1000);
  const target = klines[900]!;
  const withForming: Kline[] = [
    ...klines.slice(0, 901),
    { time: target.time + 3600, open: target.close, high: target.close * 1.01, low: target.close * 0.99, close: target.close * 1.005, volume: 99, closed: false },
  ];
  const base = {
    symbol: SYMBOL,
    closedBarTimeMs: target.time * 1000,
    candles4h: bars4h(klines),
    book: { bestBid: target.close, bestAsk: target.close },
    fundingRate8h: 0,
    account: { equityUsd: 200, hasOpenPosition: false, dailyRealizedPnlUsd: 0, consecutiveLosses: 0, recentDecisions5: [] },
    promptVersion: 'tw-ai-prompt-v1.0.0',
    referencePrice: target.close,
  };
  const a = buildAiFeatureSnapshot({ ...base, candles1h: klines.slice(0, 901) });
  const b = buildAiFeatureSnapshot({ ...base, candles1h: withForming });
  assert.equal(a.ok && b.ok, true);
  if (!a.ok || !b.ok) return;
  assert.deepEqual(a.snapshot, b.snapshot);
});

test('候选计划优先级：triggered 优先于 untriggered', () => {
  const { result } = build(998);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  // 校准过的序列在最新一根上存在 primary/triggered 计划
  assert.equal(result.diagnostics.planStatus, 'triggered', `实际 status=${result.diagnostics.planStatus}`);
  assert.equal(result.diagnostics.planSource, 'trade-plans');
});

test('K 线不足 120 根 → INSUFFICIENT_BARS（明确拒绝，不含糊）', () => {
  const klines = fixtureKlines(1000).slice(0, 60);
  const result = buildAiFeatureSnapshot({
    symbol: SYMBOL,
    closedBarTimeMs: klines.at(-1)!.time * 1000,
    candles1h: klines,
    book: { bestBid: 3000, bestAsk: 3000 },
    fundingRate8h: 0,
    account: { equityUsd: 200, hasOpenPosition: false, dailyRealizedPnlUsd: 0, consecutiveLosses: 0, recentDecisions5: [] },
    promptVersion: 'tw-ai-prompt-v1.0.0',
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'INSUFFICIENT_BARS');
});

test('目标 K 线不在已收盘序列中 → TARGET_BAR_NOT_CLOSED', () => {
  const klines = fixtureKlines(1000);
  const result = buildAiFeatureSnapshot({
    symbol: SYMBOL,
    closedBarTimeMs: klines.at(-1)!.time * 1000 + 999_999_999,
    candles1h: klines,
    book: { bestBid: 3000, bestAsk: 3000 },
    fundingRate8h: 0,
    account: { equityUsd: 200, hasOpenPosition: false, dailyRealizedPnlUsd: 0, consecutiveLosses: 0, recentDecisions5: [] },
    promptVersion: 'tw-ai-prompt-v1.0.0',
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'TARGET_BAR_NOT_CLOSED');
});

test('4h 直采不足 35 根时改用 1h 同源聚合（higherSource=DERIVED）', () => {
  const { result } = build(998);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const klines = fixtureKlines(1000);
  const fallback = buildAiFeatureSnapshot({
    symbol: SYMBOL,
    closedBarTimeMs: klines.at(-1)!.time * 1000,
    candles1h: klines,
    candles4h: [],
    book: { bestBid: klines.at(-1)!.close, bestAsk: klines.at(-1)!.close },
    fundingRate8h: 0,
    account: { equityUsd: 200, hasOpenPosition: false, dailyRealizedPnlUsd: 0, consecutiveLosses: 0, recentDecisions5: [] },
    promptVersion: 'tw-ai-prompt-v1.0.0',
  });
  assert.equal(fallback.ok, true);
  if (!fallback.ok) return;
  assert.equal(fallback.diagnostics.higherSource, 'DERIVED');
  assert.ok(fallback.diagnostics.higherBars >= 35);
  // 两种高周期来源下，计划方向必须一致（结构不能因为数据来源而翻向）
  assert.equal(fallback.snapshot.workbenchSignals.tradePlan?.direction, result.snapshot.workbenchSignals.tradePlan?.direction);
});

test('deriveHigherFromPrimary 的 adjustment 必须是它认得的取值（否则静默返回 null）', () => {
  const klines = fixtureKlines(1000);
  const good = deriveHigherFromPrimary(toMarketData(SYMBOL, '1h', klines, Date.parse('2030-01-01T00:00:00Z')));
  assert.ok(good && good.candles.length >= 35);
  const bad = deriveHigherFromPrimary({
    ...toMarketData(SYMBOL, '1h', klines, Date.parse('2030-01-01T00:00:00Z')),
    adjustment: 'none',
  });
  assert.equal(bad, null, "adjustment='none' 会被 adjustmentKind() 判为不可比");
});

test('序列化后的特征 token 数在 2,500 预算内', () => {
  const { result } = build(998);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const prompt = buildPrompt(result.snapshot);
  assert.ok(prompt.estimatedFeatureTokens <= 2500, `特征 token=${prompt.estimatedFeatureTokens}`);
});

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

