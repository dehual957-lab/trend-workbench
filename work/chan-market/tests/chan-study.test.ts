import assert from 'node:assert/strict';
import test from 'node:test';

import { analyze } from '../lib/chan.ts';
import { buildStrokeCenters } from '../lib/center-layers.ts';
import {
  buildChanStudySnapshot,
  computeWilderAtr14Series,
  FRESH_CENTER_MAX_BARS,
  type StudyBuySellPoint,
  type StudySnapshot,
} from '../lib/chan-study.ts';
import type { Candle } from '../lib/market-types.ts';

/**
 * 构造带有“下跌走势 -> 震荡构筑笔中枢 -> 向上突破后回踩中枢上沿再拉升 -> 高位震荡背驰”的合成 K 线，
 * 稳定触发分型、有效笔、笔中枢、3买/P1回踩及笔背驰等缠论结构。
 */
function buildSyntheticStudyCandles(): Candle[] {
  const anchors: Array<[number, number]> = [
    [0, 120],
    [8, 108],
    [16, 114],
    [24, 102],
    [32, 110],
    [40, 100], // 下跌减速/盘整底
    [48, 109],
    [56, 103],
    [64, 111],
    [72, 104],
    [80, 112],
    [90, 125], // 放量脱离第一个中枢向上
    [98, 113], // 回踩不破 ZG=111 左右（3B / P1B 候选）
    [108, 132],
    [116, 124],
    [124, 134],
    [132, 125],
    [140, 135],
    [148, 126],
    [156, 139], // 温和创新高但力度收敛
    [164, 128],
    [174, 121],
  ];

  const totalBars = 175;
  const candles: Candle[] = [];
  const startSec = Math.floor(Date.UTC(2026, 0, 1, 0, 0, 0) / 1000);
  const stepSec = 4 * 3600;

  let segIdx = 0;
  for (let i = 0; i < totalBars; i += 1) {
    while (segIdx + 1 < anchors.length - 1 && i > anchors[segIdx + 1]![0]) {
      segIdx += 1;
    }
    const [i0, p0] = anchors[segIdx]!;
    const [i1, p1] = anchors[segIdx + 1]!;
    const span = Math.max(1, i1 - i0);
    const ratio = Math.min(1, Math.max(0, (i - i0) / span));
    const mid = p0 + (p1 - p0) * ratio;
    const prevMid =
      i === 0
        ? mid
        : candles[i - 1]!.close;
    const isUp = mid >= prevMid;
    const body = Math.max(0.45, Math.abs(mid - prevMid) * 0.72);
    const open = isUp ? mid - body : mid + body;
    const close = mid;
    // 在第 97~99 根制造明显的回踩下影 + 强势收回，便于校验 P1 狙击条件与插针保护
    const extraWickLow = i === 97 || i === 98 ? 1.8 : 0.75;
    const high = Math.max(open, close) + 0.75;
    const low = Math.min(open, close) - extraWickLow;

    candles.push({
      time: startSec + i * stepSec,
      open: Number(open.toFixed(4)),
      high: Number(high.toFixed(4)),
      low: Number(low.toFixed(4)),
      close: Number(close.toFixed(4)),
      volume: 10_000 + (i % 7) * 800,
      closed: true,
    });
  }
  return candles;
}

test('computeWilderAtr14Series 严格因果：截断未来 K 线不影响历史 ATR14', () => {
  const full = buildSyntheticStudyCandles();
  const fullAtr = computeWilderAtr14Series(full);
  const prefix = full.slice(0, 100);
  const prefixAtr = computeWilderAtr14Series(prefix);

  assert.ok(Number.isNaN(fullAtr[13]!));
  assert.ok(Number.isFinite(fullAtr[14]!));
  for (let i = 0; i < prefix.length; i += 1) {
    if (Number.isNaN(prefixAtr[i]!)) {
      assert.ok(Number.isNaN(fullAtr[i]!));
    } else {
      assert.equal(prefixAtr[i], fullAtr[i]);
    }
  }
});

test('buildChanStudySnapshot 生成中枢生命周期、新鲜度、白话解释与加密货币止损缓冲', () => {
  const candles = buildSyntheticStudyCandles();
  const analysis = analyze(candles, { penMode: 'new', horizon: 12, skipTradePlans: true });
  const strokeCenters = buildStrokeCenters(analysis.strokes);

  const study = buildChanStudySnapshot({
    symbol: 'SOLUSDT',
    market: 'crypto',
    interval: '4h',
    candles,
    analysis,
    strokeCenters,
    higherDirection: 'long',
  });

  assert.ok(study !== null);
  assert.equal(study.symbol, 'SOLUSDT');
  assert.equal(study.interval, '4h');
  assert.ok(study.atr14 !== null && study.atr14 > 0);
  assert.ok(study.centers.length >= 1, '合成走势应识别出至少 1 个缠论中枢');

  for (const center of study.centers) {
    assert.ok(center.high >= center.low);
    assert.ok(center.plainTitleZh.length > 0 && center.plainTitleEn.length > 0);
    assert.ok(center.invalidationZh.length > 0 && center.cryptoHintZh.length > 0);
    assert.equal(center.isFresh, center.ageSinceFormedBars <= FRESH_CENTER_MAX_BARS);
    assert.ok(['NEWBORN', 'EXTENDING', 'EXPANDING', 'BROKEN'].includes(center.lifecycle));
  }

  assert.ok(study.points.length >= 1, '合成走势应产生至少 1 个缠论买卖点或 P1 回踩点');
  for (const pt of study.points) {
    assert.equal(pt.cryptoChecks.length, 5, '每个信号点都应附带 5 维加密适配体检');
    assert.ok(pt.barIndex >= 0 && pt.barIndex < candles.length);
    assert.ok(pt.extremeIndex >= 0 && pt.extremeIndex < candles.length);
    assert.ok(pt.whyFormedZh.length > 0 && pt.howCalculatedZh.length > 0);
    // 多头加密 ATR 止损不应高于结构入场参考（应留出下影插针缓冲）
    if (pt.side === 'long') {
      assert.ok(pt.cryptoStopPrice < pt.price);
    } else {
      assert.ok(pt.cryptoStopPrice > pt.price);
    }
  }
});

test('加密货币 5 维过滤：15m 杂波周期会被直接拦截，且只保留已确认结构', () => {
  const candles = buildSyntheticStudyCandles();
  const analysis = analyze(candles, { penMode: 'new', horizon: 12, skipTradePlans: true });
  const strokeCenters = buildStrokeCenters(analysis.strokes);

  const study15m = buildChanStudySnapshot({
    symbol: 'BTCUSDT',
    market: 'crypto',
    interval: '15m',
    candles,
    analysis,
    strokeCenters,
    higherDirection: 'long',
  });

  assert.ok(study15m !== null);
  assert.ok(study15m.points.length >= 1);
  for (const pt of study15m.points) {
    assert.equal(pt.cryptoVerdict, 'FILTERED');
    const tfCheck = pt.cryptoChecks.find((c) => c.key === 'timeframe');
    assert.equal(tfCheck?.status, 'FILTERED');
  }
});

test('回放零未来函数：截断未来 K 线后，已完成区间内的信号时间、价格与判定完全一致', () => {
  const full = buildSyntheticStudyCandles();
  const cutoff = 115;
  const prefix = full.slice(0, cutoff);

  const analysisFull = analyze(full, { penMode: 'new', horizon: 12, skipTradePlans: true });
  const studyFull = buildChanStudySnapshot({
    symbol: 'ETHUSDT',
    market: 'crypto',
    interval: '4h',
    candles: full,
    analysis: analysisFull,
    strokeCenters: buildStrokeCenters(analysisFull.strokes),
    higherDirection: 'long',
  });

  const analysisPrefix = analyze(prefix, { penMode: 'new', horizon: 12, skipTradePlans: true });
  const studyPrefix = buildChanStudySnapshot({
    symbol: 'ETHUSDT',
    market: 'crypto',
    interval: '4h',
    candles: prefix,
    analysis: analysisPrefix,
    strokeCenters: buildStrokeCenters(analysisPrefix.strokes),
    higherDirection: 'long',
  });

  if (!studyFull || !studyPrefix) {
    assert.fail('studyFull 与 studyPrefix 都不应为空');
  }
  const resolvedFull: StudySnapshot = studyFull;
  const resolvedPrefix: StudySnapshot = studyPrefix;
  for (const pt of resolvedPrefix.points) {
    assert.ok(pt.barIndex < prefix.length, '回放截断模式下不能出现越界未来 barIndex');
    assert.ok(pt.extremeIndex < prefix.length);
  }
  for (const div of resolvedPrefix.divergences) {
    assert.ok(div.confirmedAt < prefix.length);
  }

  // 在截断安全边际以内（确认位置 <= cutoff - 6）确认过的买卖点，不会因后面追加未来 K 线而改变极值或价格
  const safeBoundary = cutoff - 6;
  const earlyPrefixPoints = resolvedPrefix.points.filter((p) => p.barIndex <= safeBoundary);
  for (const pt of earlyPrefixPoints) {
    const matchedInFull: StudyBuySellPoint | undefined = resolvedFull.points.find(
      (f) => f.kind === pt.kind && f.extremeIndex === pt.extremeIndex && f.barIndex === pt.barIndex,
    );
    if (!matchedInFull) {
      assert.fail(`截断前已确认的 ${pt.kind} @ bar ${pt.barIndex} 不应受未来 K 线扰动`);
    }
    assert.equal(matchedInFull.price, pt.price);
    assert.equal(matchedInFull.invalidationPrice, pt.invalidationPrice);
  }
});
