import assert from 'node:assert/strict';
import test from 'node:test';

import type { Kline } from '../src/brokers/types.ts';
import {
  causalDailyEmaDirection,
  computeChandelierStop,
  evaluateDonchianTrendSignal,
  wilderAtr14,
} from '../src/strategy/donchian-trend.ts';

const FOUR_H_SEC = 14_400;
const FOUR_H_MS = 14_400_000;
const DAY_SEC = 86_400;

function make4hSeries(count: number, opts: {
  startSec?: number;
  priceAt?: (index: number) => { open: number; high: number; low: number; close: number };
} = {}): Kline[] {
  const startSec = opts.startSec ?? Date.UTC(2025, 0, 1, 0, 0, 0) / 1000;
  const out: Kline[] = [];
  for (let i = 0; i < count; i += 1) {
    const p = opts.priceAt
      ? opts.priceAt(i)
      : { open: 100 + i * 0.5, high: 102 + i * 0.5, low: 98 + i * 0.5, close: 101 + i * 0.5 };
    out.push({
      time: startSec + i * FOUR_H_SEC,
      open: p.open,
      high: p.high,
      low: p.low,
      close: p.close,
      volume: 1000,
      closed: true,
    });
  }
  return out;
}

test('wilderAtr14 与 phase2-walkforward-5y 同口径且忽略未收盘 K 线', () => {
  const candles = make4hSeries(20, {
    priceAt: (i) => ({
      open: 100 + i,
      high: 105 + i,
      low: 95 + i,
      close: 100 + i,
    }),
  });
  // 追加一根未收盘异常巨幅 K 线，不得污染结果
  candles.push({
    time: candles.at(-1)!.time + FOUR_H_SEC,
    open: 100,
    high: 9999,
    low: 1,
    close: 500,
    volume: 10,
    closed: false,
  });

  const atr = wilderAtr14(candles);
  assert.equal(atr.length, 20, '未收盘 K 线应被剔除');
  for (let i = 0; i < 14; i += 1) {
    assert.ok(Number.isNaN(atr[i]), `index ${i} 尚未满 14 根应为 NaN`);
  }
  // TR = max(10, |(105+i)-(99+i)|=6, |(95+i)-(99+i)|=4) = 10 -> 前 14 均值与衰减均为 10
  for (let i = 14; i < 20; i += 1) {
    assert.ok(Math.abs(atr[i]! - 10) < 1e-9, `index ${i} ATR 应为 10，实际 ${atr[i]}`);
  }
});

test('causalDailyEmaDirection 严格因果聚合：未满 6 根 4h 不提前泄漏且满 50 日才出方向', () => {
  // 51 天共 306 根，每天 6 根；最后一天故意只给 5 根且在中间改写为暴跌，验证未凑齐 6 根时不更新 EMA
  const totalBars = 50 * 6 + 5;
  const startSec = Date.UTC(2025, 0, 1, 0, 0, 0) / 1000;
  const candles = make4hSeries(totalBars, {
    startSec,
    priceAt: (i) => {
      if (i >= 50 * 6) {
        return { open: 10, high: 12, low: 5, close: 6 };
      }
      const price = 100 + Math.floor(i / 6) * 2;
      return { open: price, high: price + 2, low: price - 2, close: price + 1 };
    },
  });

  const dirs = causalDailyEmaDirection(candles);
  assert.equal(dirs.length, totalBars);
  // 第 0..49 天的第 0..4 根以及第 49 天未收盘完之前应为 neutral；第 50 天首根（index 299 收盘即满 50 根 1d）变为 long
  assert.equal(dirs[298], 'neutral', '第 50 个日线尚未完整收盘前必须为 neutral');
  assert.equal(dirs[299], 'long', '满 50 根完整日线且持续上行后应输出 long');
  // 第 51 天未满 6 根暴跌不得提前翻转或影响
  assert.equal(dirs[totalBars - 1], 'long', '未满 6 根 4h 的日内暴跌不得提前更新 1d EMA');

  // 如果存在时间缺口（同一天 6 根但间隔不是 4h），该日也不得参与日线聚合
  const gapped = make4hSeries(6, { startSec });
  gapped[5] = { ...gapped[5]!, time: gapped[4]!.time + FOUR_H_SEC * 2 };
  const gappedDirs = causalDailyEmaDirection(gapped);
  assert.ok(gappedDirs.every((d) => d === 'neutral'));
});

test('evaluateDonchianTrendSignal：N=55 多空突破触发、HTF_EMA 逆势过滤与 320 根门禁', () => {
  const startSec = Date.UTC(2025, 0, 1, 0, 0, 0) / 1000;
  // 不足 320 根 → INSUFFICIENT_BARS
  const shortSeries = make4hSeries(319, { startSec });
  const insufficient = evaluateDonchianTrendSignal({
    symbol: 'BTCUSDT',
    closedBarTimeMs: shortSeries.at(-1)!.time * 1000,
    candles4h: shortSeries,
    referencePrice: 500,
  });
  assert.equal(insufficient.hasSignal, false);
  assert.equal(insufficient.reason, 'INSUFFICIENT_BARS');

  // 构造 340 根上行趋势序列，末根收盘突破前 55 根最高价
  const uptrend = make4hSeries(340, {
    startSec,
    priceAt: (i) => {
      if (i === 339) {
        return { open: 260, high: 350, low: 258, close: 345 };
      }
      const base = 100 + i * 0.4;
      return { open: base, high: base + 2, low: base - 2, close: base + 1 };
    },
  });
  // 追加一根未来 K 线和一根未收盘 K 线，验证严格截断至 closedBarTimeMs
  const targetMs = uptrend.at(-1)!.time * 1000;
  const withFuture: Kline[] = [
    ...uptrend,
    {
      time: uptrend.at(-1)!.time + FOUR_H_SEC,
      open: 345,
      high: 999,
      low: 10,
      close: 50,
      volume: 1000,
      closed: true,
    },
    {
      time: uptrend.at(-1)!.time + 2 * FOUR_H_SEC,
      open: 50,
      high: 999,
      low: 10,
      close: 10,
      volume: 1000,
      closed: false,
    },
  ];

  const longSig = evaluateDonchianTrendSignal({
    symbol: 'BTCUSDT',
    closedBarTimeMs: targetMs,
    candles4h: withFuture,
    referencePrice: 346,
  });
  assert.equal(longSig.hasSignal, true);
  if (longSig.hasSignal) {
    assert.equal(longSig.direction, 'LONG');
    assert.equal(longSig.htfDirection, 'long');
    assert.equal(longSig.entryMid, 346);
    assert.equal(longSig.tp2, null);
    assert.ok(Math.abs(longSig.stopLoss - (346 - 2 * longSig.atr14)) < 1e-9);
    assert.ok(Math.abs(longSig.tp1 - (346 + 6 * longSig.atr14)) < 1e-9);
  }

  // 上行趋势中突然向下破位（close < lower），在 HTF_EMA 下应被过滤为 HTF_FILTERED，OFF 下则触发 SHORT
  const counterBreak = [...uptrend];
  counterBreak[339] = { ...counterBreak[339]!, open: 230, high: 232, low: 150, close: 155 };
  const filtered = evaluateDonchianTrendSignal({
    symbol: 'BTCUSDT',
    closedBarTimeMs: targetMs,
    candles4h: counterBreak,
    referencePrice: 155,
    params: { htfFilter: 'HTF_EMA' },
  });
  assert.equal(filtered.hasSignal, false);
  assert.equal(filtered.reason, 'HTF_FILTERED');

  const unfiltered = evaluateDonchianTrendSignal({
    symbol: 'BTCUSDT',
    closedBarTimeMs: targetMs,
    candles4h: counterBreak,
    referencePrice: 155,
    params: { htfFilter: 'OFF' },
  });
  assert.equal(unfiltered.hasSignal, true);
  if (unfiltered.hasSignal) {
    assert.equal(unfiltered.direction, 'SHORT');
    assert.ok(Math.abs(unfiltered.stopLoss - (155 + 2 * unfiltered.atr14)) < 1e-9);
    assert.ok(Math.abs(unfiltered.tp1 - (155 - 6 * unfiltered.atr14)) < 1e-9);
  }
});

test('computeChandelierStop：严格单向有利收紧且无状态重启恢复一致', () => {
  const startSec = Date.UTC(2025, 0, 1, 0, 0, 0) / 1000;
  const candles = make4hSeries(40, {
    startSec,
    priceAt: (i) => {
      // bar 25 冲高到 150，bar 26..35 回落到 130（ATR 恒为 ~10）
      if (i === 25) return { open: 130, high: 150, low: 128, close: 145 };
      if (i >= 26) return { open: 132, high: 135, low: 125, close: 130 };
      return { open: 100, high: 105, low: 95, close: 100 };
    },
  });
  const entryTimeMs = candles[20]!.time * 1000;
  const bar25Ms = candles[25]!.time * 1000;
  const bar30Ms = candles[30]!.time * 1000;

  // 1. 逐根推进：bar 25 时止损抬高到 150 - 3 * atr
  const step1 = computeChandelierStop({
    direction: 'LONG',
    currentStop: 90,
    candles4h: candles,
    entryTimeMs,
    closedBarTimeMs: bar25Ms,
    trailAtr: 3.0,
  });
  assert.ok(step1 && step1.changed);
  assert.equal(step1.extremePrice, 150);

  // 2. bar 30 回落，止损绝不向不利方向放松
  const step2 = computeChandelierStop({
    direction: 'LONG',
    currentStop: step1.nextStop,
    candles4h: candles,
    entryTimeMs,
    closedBarTimeMs: bar30Ms,
    trailAtr: 3.0,
  });
  assert.ok(step2);
  assert.ok(step2.nextStop >= step1.nextStop, 'LONG 移动止损绝不能下调');

  // 3. 进程重启后只拿 initialStop=90 与完整 K 线在 bar 30 直接恢复，与逐根推进一致（同一持仓期极值 150）
  const restarted = computeChandelierStop({
    direction: 'LONG',
    currentStop: 90,
    candles4h: candles,
    entryTimeMs,
    closedBarTimeMs: bar30Ms,
    trailAtr: 3.0,
  });
  assert.ok(restarted);
  assert.equal(restarted.extremePrice, 150);
  assert.ok(Math.abs(restarted.nextStop - (150 - 3 * restarted.atr14)) < 1e-9);

  // 4. SHORT 对称测试：严格只降不升
  const shortCandles = make4hSeries(40, {
    startSec,
    priceAt: (i) => {
      if (i === 25) return { open: 90, high: 95, low: 60, close: 65 };
      if (i >= 26) return { open: 75, high: 80, low: 70, close: 76 };
      return { open: 100, high: 105, low: 95, close: 100 };
    },
  });
  const shortStep1 = computeChandelierStop({
    direction: 'SHORT',
    currentStop: 120,
    candles4h: shortCandles,
    entryTimeMs,
    closedBarTimeMs: shortCandles[25]!.time * 1000,
    trailAtr: 3.0,
  });
  assert.ok(shortStep1 && shortStep1.changed && shortStep1.nextStop < 120);
  const shortStep2 = computeChandelierStop({
    direction: 'SHORT',
    currentStop: shortStep1.nextStop,
    candles4h: shortCandles,
    entryTimeMs,
    closedBarTimeMs: shortCandles[30]!.time * 1000,
    trailAtr: 3.0,
  });
  assert.ok(shortStep2);
  assert.ok(shortStep2.nextStop <= shortStep1.nextStop, 'SHORT 移动止损绝不能上调');
  void DAY_SEC;
  void FOUR_H_MS;
});
