// 校准 mock 行情序列的相位：让「最新已收盘 K 线」上存在一个可执行的触发计划。
import { analyze } from '../../chan-market/lib/chan.ts';
import { buildForecast } from '../../chan-market/lib/forecast.ts';
import type { Candle } from '../../chan-market/lib/market-types.ts';

function series(count: number, base: number, phase: number): number[] {
  let price = base;
  const out: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const drift = Math.sin((index + phase) / 7) * 0.004 + Math.sin((index + phase) / 31) * 0.008;
    price = price * (1 + drift);
    out.push(price);
  }
  return out;
}

function bars(closes: number[], intervalMs = 3_600_000, endOpen = 1_800_000_000_000): Candle[] {
  return closes.map((close, index) => {
    const open = closes[index - 1] ?? close;
    return {
      time: Math.floor((endOpen - (closes.length - 1 - index) * intervalMs) / 1000),
      open,
      high: Math.max(open, close) * 1.003,
      low: Math.min(open, close) * 0.997,
      close,
      volume: 1200,
      closed: true,
    };
  });
}

const results: string[] = [];
for (let phase = 0; phase <= 60; phase += 1) {
  const closes = series(1000, 3158.98 / 4000, phase).map((value) => Number((value * 4000).toFixed(2)));
  const window = bars(closes).slice(-800);
  const analysis = analyze(window, { skipCalibration: true });
  const forecast = buildForecast(window, analysis, {
    market: 'crypto',
    symbol: 'ETHUSDT',
    interval: '1h',
    source: 'Binance USD-M Futures',
    adjustment: 'unadjusted',
  });
  const atr = forecast.atr ?? 0;
  const close = window.at(-1)!.close;
  const triggered = analysis.tradePlans.filter((plan) => plan.status === 'triggered');
  const untriggered = analysis.tradePlans.filter((plan) => plan.status === 'untriggered');
  const pick = [...triggered, ...untriggered].find((plan) => plan.priority === 'primary') ?? triggered[0] ?? untriggered[0] ?? null;
  if (!pick) {
    results.push(`phase=${phase} 无计划 plans=${analysis.tradePlans.length}`);
    continue;
  }
  const mid = (pick.entryLow + pick.entryHigh) / 2;
  const deviation = Math.abs(close - mid);
  const budget = Math.min(0.25 * atr, 0.25 * Math.abs(mid - pick.stopLoss));
  results.push(
    `phase=${phase} plans=${analysis.tradePlans.length} trig=${triggered.length} untrig=${untriggered.length} pick=${pick.side}/${pick.status}/${pick.priority} close=${close} mid=${mid.toFixed(2)} dev=${deviation.toFixed(2)} budget=${budget.toFixed(2)} pass=${deviation <= budget && deviation > 0} rr1=${pick.rr1.toFixed(2)}`,
  );
}
console.log(results.join('\n'));
