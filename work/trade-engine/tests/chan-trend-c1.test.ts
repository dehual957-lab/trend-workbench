import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import type { Kline } from '../src/brokers/types.ts';
import {
  DEFAULT_CHAN_TREND_C1_PARAMS,
  evaluateChanTrendC1Position,
  evaluateChanTrendC1Signal,
} from '../src/strategy/chan-trend-c1.ts';
import { loadConfig } from '../src/config.ts';

const FOUR_HOURS_SEC = 14_400;
const UTC_DAY_START_SEC = 1_704_067_200; // 2024-01-01T00:00:00Z

function build4hSeries(closes: number[], spreadPct = 0.008): Kline[] {
  return closes.map((close, index) => ({
    time: UTC_DAY_START_SEC + index * FOUR_HOURS_SEC,
    open: index > 0 ? closes[index - 1]! : close,
    high: close * (1 + spreadPct),
    low: close * (1 - spreadPct),
    close,
    volume: 1500,
    closed: true,
  }));
}

test('evaluateChanTrendC1Signal triggers LONG breakout when 1d EMA, Donchian(45), and dual center align', () => {
  // 360 4h bars = 60 full UTC days (enough for 50-day EMA warmup)
  const closes: number[] = [];
  for (let i = 0; i < 360; i += 1) {
    // Gentle uptrend then sideways box then clean breakout on last bar
    const base = 100 + i * 0.25;
    const wave = i >= 300 && i < 359 ? Math.sin(i * 0.7) * 1.2 : Math.sin(i * 0.3) * 0.8;
    closes.push(i === 359 ? 205 : base + wave);
  }
  const candles = build4hSeries(closes);
  const lastMs = candles.at(-1)!.time * 1000;

  const signal = evaluateChanTrendC1Signal({
    symbol: 'SOLUSDT',
    closedBarTimeMs: lastMs,
    candles4h: candles,
    referencePrice: 205,
  });

  assert.equal(signal.hasSignal, true);
  if (signal.hasSignal) {
    assert.equal(signal.direction, 'LONG');
    assert.equal(signal.htfDirection, 'long');
    assert.equal(signal.dualCenter.outsideBothForLong, true);
    assert.ok(signal.stopLoss < signal.entryMid);
    assert.ok(Math.abs((signal.entryMid - signal.stopLoss) / signal.atr14 - DEFAULT_CHAN_TREND_C1_PARAMS.slAtr) < 1e-6);
  }
});

test('evaluateChanTrendC1Position exits LONG on 22-bar Donchian half breakdown and trails SHORT at 2.8 ATR', () => {
  // Build 80 bars: rally up to bar 50, then drop sharply on bar 79 below 22-bar low
  const closes = Array.from({ length: 80 }, (_, i) => {
    if (i < 50) return 100 + i * 0.8;
    if (i < 79) return 140 + Math.sin(i * 0.5) * 2;
    return 130; // Breaks below 22-bar low (~136.9)
  });
  const candles = build4hSeries(closes, 0.006);
  const entryTimeMs = candles[45]!.time * 1000;
  const closedBarTimeMs = candles[79]!.time * 1000;

  const longDecision = evaluateChanTrendC1Position({
    direction: 'LONG',
    entryPrice: 136,
    initialStop: 130,
    currentStop: 130,
    entryTimeMs,
    closedBarTimeMs,
    candles4h: candles,
    divergenceTrimDone: false,
  });
  assert.equal(longDecision.action, 'EXIT_MARKET');
  assert.equal(longDecision.exitReason, 'DONCHIAN_HALF');

  // SHORT asymmetric trail: steady drop from 200 to 150 -> 2.8 ATR chandelier tightens stop strictly downward
  const shortCloses = Array.from({ length: 80 }, (_, i) => 200 - i * 0.65);
  const shortCandles = build4hSeries(shortCloses, 0.005);
  const shortDecision = evaluateChanTrendC1Position({
    direction: 'SHORT',
    entryPrice: 175,
    initialStop: 185,
    currentStop: 185,
    entryTimeMs: shortCandles[38]!.time * 1000,
    closedBarTimeMs: shortCandles[79]!.time * 1000,
    candles4h: shortCandles,
    divergenceTrimDone: false,
  });
  assert.equal(shortDecision.action, 'TIGHTEN_STOP');
  assert.equal(shortDecision.stopDriver, 'SHORT_TRAIL_2_8');
  assert.ok(shortDecision.nextStop < 185);
});

test('evaluateChanTrendC1Position tightens post-trim remaining position using 1.8 ATR', () => {
  const closes = Array.from({ length: 80 }, (_, i) => 100 + i * 1.2);
  const candles = build4hSeries(closes, 0.005);
  const decision = evaluateChanTrendC1Position({
    direction: 'LONG',
    entryPrice: 140,
    initialStop: 130,
    currentStop: 145,
    entryTimeMs: candles[35]!.time * 1000,
    closedBarTimeMs: candles[79]!.time * 1000,
    candles4h: candles,
    divergenceTrimDone: true,
  });
  assert.equal(decision.action, 'TIGHTEN_STOP');
  assert.equal(decision.stopDriver, 'POST_TRIM_TRAIL_1_8');
  assert.ok(decision.nextStop > 145);
});

test('config files ai-paper-chan-c1-4h.json and ai-live-chan-c1-4h.json pass Zod validation and safety gates', () => {
  const configDir = path.resolve(import.meta.dirname, '..', 'config');
  const paper = loadConfig({
    configPath: path.join(configDir, 'ai-paper-chan-c1-4h.json'),
    envPath: null,
    env: {},
  });
  assert.equal(paper.mode, 'PAPER');
  assert.equal(paper.live.strategy, 'chan_trend_c1_4h');
  assert.equal(paper.live.chanTrendC1.donchianN, 45);
  assert.equal(paper.live.chanTrendC1.doubleCenterGate, true);
  assert.equal(paper.live.chanTrendC1.shortTrailAtr, 2.8);

  // LIVE config must fail without CONFIRM_LIVE_TRADING
  assert.throws(() =>
    loadConfig({
      configPath: path.join(configDir, 'ai-live-chan-c1-4h.json'),
      envPath: null,
      env: {},
    }),
  );

  // LIVE config passes with explicit confirmation
  const live = loadConfig({
    configPath: path.join(configDir, 'ai-live-chan-c1-4h.json'),
    envPath: null,
    env: { CONFIRM_LIVE_TRADING: 'I_UNDERSTAND_THE_RISK' },
  });
  assert.equal(live.mode, 'LIVE');
  assert.equal(live.live.strategy, 'chan_trend_c1_4h');
  assert.equal(live.live.aiPolicy, 'OFF');
  assert.equal(live.live.leverage, 1);
});
