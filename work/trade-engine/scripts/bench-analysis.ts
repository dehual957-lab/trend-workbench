import { analyze } from '../../chan-market/lib/chan.ts';
import { deriveHigherFromPrimary } from '../../chan-market/lib/higher-from-primary.ts';
import { evaluateMarketRegime } from '../../chan-market/lib/market-regime.ts';
import { buildForecast } from '../../chan-market/lib/forecast.ts';
import type { Candle, MarketData } from '../../chan-market/lib/market-types.ts';

// 合成 800 根 1h K 线
function synthetic(n: number): Candle[] {
  const out: Candle[] = [];
  let price = 3000;
  let t = 1_700_000_000;
  for (let i = 0; i < n; i += 1) {
    const drift = Math.sin(i / 7) * 0.004 + Math.sin(i / 31) * 0.008;
    const open = price;
    price = price * (1 + drift);
    const high = Math.max(open, price) * 1.003;
    const low = Math.min(open, price) * 0.997;
    out.push({ time: t, open, high, low, close: price, volume: 100 + (i % 17) * 5, closed: true });
    t += 3600;
  }
  return out;
}

const candles = synthetic(800);
const times: Record<string, number> = {};

let t0 = performance.now();
const withPlans = analyze(candles, { skipCalibration: true });
times['analyze+plans'] = performance.now() - t0;

t0 = performance.now();
const noPlans = analyze(candles, { skipCalibration: true, skipTradePlans: true });
times['analyze-noPlans'] = performance.now() - t0;

t0 = performance.now();
const regime = evaluateMarketRegime(candles);
times['regime'] = performance.now() - t0;

const primary: MarketData = {
  instrument: { id: 'ETHUSDT', symbol: 'ETHUSDT', name: 'ETH', market: 'crypto', exchange: 'Binance', currency: 'USDT' },
  interval: '1h',
  candles,
  source: 'Binance USD-M Futures',
  asOf: new Date(candles.at(-1)!.time * 1000 + 3600_000 + 5000).toISOString(),
  delayNotice: '',
  adjustment: 'none',
  warnings: [],
  availableIntervals: ['1h', '4h'],
};

t0 = performance.now();
const derived = deriveHigherFromPrimary(primary);
times['derive4h'] = performance.now() - t0;

t0 = performance.now();
const forecast = buildForecast(candles, noPlans, {
  market: 'crypto',
  symbol: 'ETHUSDT',
  interval: '1h',
  source: 'Binance USD-M Futures',
  adjustment: 'none',
});
times['forecast'] = performance.now() - t0;

console.log('times(ms):', JSON.stringify(times, null, 0));
console.log('plans(with):', withPlans.tradePlans.length, 'plans(skip):', noPlans.tradePlans.length);
console.log('plan sample:', JSON.stringify(withPlans.tradePlans[0] ?? null).slice(0, 400));
console.log('decision:', JSON.stringify(withPlans.decision));
console.log('bias:', JSON.stringify(withPlans.bias).slice(0, 300));
console.log('regime:', JSON.stringify(regime).slice(0, 300));
console.log('derived4h bars:', derived?.candles.length ?? null);
console.log('forecast:', JSON.stringify({
  status: forecast.status,
  mode: forecast.mode,
  direction: forecast.direction,
  atr: forecast.atr,
  long: forecast.long.status,
  short: forecast.short.status,
  longSide: forecast.long.status === 'ready' ? { zone: [forecast.long.zoneLow, forecast.long.zoneHigh], trigger: forecast.long.triggerPrice, inval: forecast.long.invalidationPrice, targets: forecast.long.targets.map(x => x.price), kind: forecast.long.kind } : null,
  shortSide: forecast.short.status === 'ready' ? { zone: [forecast.short.zoneLow, forecast.short.zoneHigh], trigger: forecast.short.triggerPrice, inval: forecast.short.invalidationPrice, targets: forecast.short.targets.map(x => x.price), kind: forecast.short.kind } : null,
}));
const last = candles.at(-1)!;
console.log('last close:', last.close, 'strokes:', withPlans.strokes.length, 'centers:', withPlans.centers.length);

