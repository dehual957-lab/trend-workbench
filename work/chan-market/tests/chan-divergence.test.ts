import assert from 'node:assert/strict';
import test from 'node:test';

import type { Candle, Center, StructureLine } from '../lib/market-types.ts';
import { buildStrokeCenters } from '../lib/center-layers.ts';
import {
  collectStrokeDivergences,
  computeDonchianLevels,
  detectStrokeDivergence,
  evaluateChanFourLights,
  evaluateDualCenterPosition,
  type MacdPoint,
} from '../lib/chan-divergence.ts';

function makeCandles(closes: number[]): Candle[] {
  return closes.map((close, index) => ({
    time: 1_700_000_000 + index * 14_400,
    open: close * 0.998,
    high: close * 1.005,
    low: close * 0.995,
    close,
    volume: 1000,
    closed: true,
  }));
}

function stroke(
  fromIdx: number,
  fromPrice: number,
  toIdx: number,
  toPrice: number,
  confirmedAt: number,
  candles: readonly Candle[],
): StructureLine {
  return {
    from: { index: fromIdx, time: candles[fromIdx]!.time, price: fromPrice },
    to: { index: toIdx, time: candles[toIdx]!.time, price: toPrice },
    direction: toPrice > fromPrice ? 'up' : 'down',
    confirmed: true,
    confirmedAt,
  };
}

test('detectStrokeDivergence catches bullish bottom divergence strictly causally without repainting', () => {
  const closes = Array.from({ length: 40 }, (_, i) => 100 - i * 0.2);
  const candles = makeCandles(closes);
  const macd: MacdPoint[] = candles.map((c, idx) => ({
    time: c.time,
    dif: -1,
    dea: -0.5,
    // First downstroke (2..10): strong negative hist (-3.0)
    // Second downstroke (18..26): weaker negative hist (-1.0) despite lower price
    hist: idx >= 2 && idx <= 10 ? -3.0 : idx >= 18 && idx <= 26 ? -1.0 : 0.4,
  }));

  const strokes: StructureLine[] = [
    stroke(2, 110, 10, 95, 12, candles),
    stroke(10, 95, 18, 104, 20, candles),
    stroke(18, 104, 26, 90, 28, candles),
  ];

  // Before confirmedAt (28), must NOT emit divergence (zero look-ahead)
  assert.equal(detectStrokeDivergence(strokes, [], candles, macd, 27), null);

  // At confirmedAt (28), emits bullish bottom divergence
  const signalAt28 = detectStrokeDivergence(strokes, [], candles, macd, 28);
  assert.ok(signalAt28);
  assert.equal(signalAt28.side, 'long');
  assert.equal(signalAt28.extremeIndex, 26);
  assert.equal(signalAt28.confirmedAt, 28);
  assert.ok(signalAt28.areaRatio < 0.5);

  // Appending extreme future candles + unconfirmed/later strokes must not mutate signal at index 28
  const extendedCandles = [...candles, ...makeCandles([500, 10, 999]).map((c, i) => ({ ...c, time: candles.at(-1)!.time + (i + 1) * 14_400 }))];
  const extendedMacd = [...macd, ...[1, 2, 3].map((i) => ({ time: extendedCandles[candles.length + i - 1]!.time, dif: 50, dea: 10, hist: 40 }))];
  const extendedStrokes = [...strokes, stroke(26, 90, 35, 130, 37, extendedCandles)];
  const signalAfterFuture = detectStrokeDivergence(extendedStrokes, [], extendedCandles, extendedMacd, 28);
  assert.deepEqual(signalAfterFuture, signalAt28);

  const collected = collectStrokeDivergences(strokes, [], candles, macd);
  assert.equal(collected.length, 1);
  assert.equal(collected[0]!.side, 'long');
});

test('evaluateDualCenterPosition enforces both stroke and segment center gates', () => {
  const candles = makeCandles(Array.from({ length: 30 }, () => 100));
  const strokes: StructureLine[] = [
    stroke(0, 90, 5, 110, 7, candles),
    stroke(5, 110, 10, 95, 12, candles),
    stroke(10, 95, 15, 108, 17, candles),
  ];
  const strokeCenters = buildStrokeCenters(strokes);
  assert.equal(strokeCenters.length, 1);
  // strokeCenter is [95, 108], formedAt = 17
  const segmentCenters: Center[] = [
    { startIndex: 0, endIndex: 15, low: 92, high: 112, level: '线段中枢', status: 'active' },
  ];

  // Inside segment center (110 > stroke.high 108, but inside segment [92, 112]) => blocked for long & junk time
  const mid = evaluateDualCenterPosition(110, strokeCenters, segmentCenters, 20);
  assert.equal(mid.priceVsStrokeCenter, 'ABOVE');
  assert.equal(mid.priceVsSegmentCenter, 'INSIDE');
  assert.equal(mid.outsideBothForLong, false);
  assert.equal(mid.insideAnyCenter, true);

  // Above both (115 > 108 and 115 > 112) => passes long gate
  const high = evaluateDualCenterPosition(115, strokeCenters, segmentCenters, 20);
  assert.equal(high.outsideBothForLong, true);
  assert.equal(high.outsideBothForShort, false);
  assert.equal(high.insideAnyCenter, false);

  // Below both (90 < 95 and 90 < 92) => passes short gate
  const low = evaluateDualCenterPosition(90, strokeCenters, segmentCenters, 20);
  assert.equal(low.outsideBothForShort, true);
  assert.equal(low.outsideBothForLong, false);
});

test('computeDonchianLevels uses strictly prior bars without lookahead and computes half channel', () => {
  const closes = Array.from({ length: 50 }, (_, i) => (i === 49 ? 150 : 100 + (i % 5)));
  const candles = makeCandles(closes);
  const levels = computeDonchianLevels(candles, 45);
  assert.equal(levels.halfLookback, 22);
  assert.equal(levels.longBreakout, true);
  assert.equal(levels.shortBreakout, false);
  assert.ok(levels.upper !== null && levels.upper < 150);
  assert.ok(levels.halfLow !== null && levels.halfLow > 95);

  const fourLights = evaluateChanFourLights({
    candles,
    strokes: [],
    segmentCenters: [],
    macd: candles.map((c) => ({ time: c.time, dif: 1, dea: 0.5, hist: 0.5 })),
    dailyDirection: 'long',
    donchianN: 45,
  });
  assert.equal(fourLights.trendWindowSide, 'long');
  assert.equal(fourLights.isJunkTime, false);
});
