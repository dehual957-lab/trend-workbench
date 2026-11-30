import assert from 'node:assert/strict';
import test from 'node:test';

import { simulateFrozenForecast, type FrozenForecastObservation } from '../../chan-market/lib/forecast-validation.ts';
import type { ReadyForecastSide } from '../../chan-market/lib/forecast-types.ts';
import type { Candle, MarketData } from '../../chan-market/lib/market-types.ts';
import { confirmFrozenPlan, type PlanConfirmationStatus } from '../src/scanner/plan-confirmation.ts';

const T0 = 1_764_000_000;

function candle(time: number, close: number, low = close, high = close, open = close): Candle {
  return { time, open, high, low, close, volume: 1, closed: true };
}

const level = (price: number) => ({
  price,
  source: 'confirmed-stroke' as const,
  estimated: false,
  time: null,
  index: null,
  confirmedAt: null,
});

function side(overrides: Partial<ReadyForecastSide> = {}): ReadyForecastSide {
  return {
    side: 'long',
    kind: 'breakout',
    basis: ['confirmed-stroke', 'structural-target'],
    triggerRule: 'close-above',
    status: 'ready',
    id: 'side',
    zoneLow: 101,
    zoneHigh: 103,
    triggerPrice: 101,
    invalidationPrice: 99,
    targets: [level(105), level(110)],
    anchor: level(101),
    ...overrides,
  };
}

function data(bars: Candle[]): MarketData {
  const last = bars.at(-1)!;
  return {
    instrument: {
      id: 'crypto:ETHUSDT',
      market: 'crypto',
      symbol: 'ETHUSDT',
      name: 'ETH',
      exchange: 'Binance',
      currency: 'USDT',
    },
    interval: '1h',
    candles: bars,
    source: 'Binance USD-M Futures',
    asOf: new Date(last.time * 1000).toISOString(),
    delayNotice: '',
    adjustment: 'unadjusted',
    warnings: [],
    availableIntervals: ['1h'],
  };
}

function observation(bars: Candle[], overrides: Partial<ReadyForecastSide> = {}): FrozenForecastObservation {
  return {
    id: 'obs',
    publishedAt: bars[0]!.time + 3600,
    publicationIndex: 0,
    referencePrice: bars[0]!.close,
    modelVersion: 'm',
    parameterVersion: 'p',
    analysisVersion: 'a',
    window: bars.length,
    forecast: side(overrides),
    regime: undefined,
    shadowAccepted: false,
    duplicateGeometry: false,
  };
}

function ours(bars: Candle[], overrides: Partial<ReadyForecastSide> = {}): PlanConfirmationStatus {
  const s = side(overrides);
  let previousClose = bars[0]!.close;
  let last: PlanConfirmationStatus = 'untriggered';
  for (let i = 1; i < bars.length; i += 1) {
    last = confirmFrozenPlan(
      {
        direction: s.side,
        triggerRule: s.triggerRule,
        zoneLow: s.zoneLow,
        zoneHigh: s.zoneHigh,
        triggerPrice: s.triggerPrice,
        invalidationPrice: s.invalidationPrice,
        tp1: s.targets[0].price,
      },
      bars[i]!,
      previousClose,
      i,
      12,
    ).status;
    if (last !== 'untriggered') return last;
    previousClose = bars[i]!.close;
  }
  return last;
}

function expected(status: string): PlanConfirmationStatus | null {
  if (status === 'open' || status === 'closed') return 'triggered';
  if (status === 'invalidated-before-entry') return 'invalidated';
  if (status === 'ambiguous-confirmation') return 'ambiguous';
  if (status === 'missed-condition') return 'missed';
  if (status === 'expired') return 'expired';
  if (status === 'untriggered') return 'untriggered';
  return null;
}

function parity(bars: Candle[], overrides: Partial<ReadyForecastSide> = {}) {
  const simulated = simulateFrozenForecast(observation(bars, overrides), data(bars));
  return { simulated: simulated.status, mine: ours(bars, overrides), mapped: expected(simulated.status) };
}

test('parity：确认 bar 触发并成功入场 → 双方都是 triggered', () => {
  const bars = [
    candle(T0, 100),
    candle(T0 + 3600, 102, 101.5, 102.5),
    candle(T0 + 7200, 102, 101.5, 102.5, 102),
  ];
  const result = parity(bars);
  assert.equal(result.mine, 'triggered');
  assert.equal(result.mapped, 'triggered');
});

test('parity：入场前击穿失效价 → invalidated', () => {
  const bars = [candle(T0, 100), candle(T0 + 3600, 100, 98, 100.5)];
  const result = parity(bars);
  assert.equal(result.mine, 'invalidated');
  assert.equal(result.mapped, 'invalidated');
});

test('parity：确认与失效同 bar → ambiguous', () => {
  const bars = [candle(T0, 100), candle(T0 + 3600, 102, 98, 102.5)];
  const result = parity(bars);
  assert.equal(result.mine, 'ambiguous');
  assert.equal(result.mapped, 'ambiguous');
});

test('parity：确认收盘在区间外 → missed', () => {
  const bars = [candle(T0, 100), candle(T0 + 3600, 104, 101.5, 104.2)];
  const result = parity(bars);
  assert.equal(result.mine, 'missed');
  assert.equal(result.mapped, 'missed');
});

test('parity：12 根内无确认 → expired', () => {
  const bars = [candle(T0, 100)];
  for (let i = 1; i <= 12; i += 1) bars.push(candle(T0 + i * 3600, 100.5, 100, 100.6));
  const result = parity(bars);
  assert.equal(result.mine, 'expired');
  assert.equal(result.mapped, 'expired');
});

test('parity：窗口内未确认且未到 TTL → untriggered', () => {
  const bars = [candle(T0, 100), candle(T0 + 3600, 100.5, 100, 100.6), candle(T0 + 7200, 100.5, 100, 100.6)];
  const result = parity(bars);
  assert.equal(result.mine, 'untriggered');
  assert.equal(result.mapped, 'untriggered');
});