import assert from 'node:assert/strict';
import test from 'node:test';

import type { BrokerAdapter, ExchangeSymbolFilters, Kline, Ticker24hr } from '../src/brokers/types.ts';
import { WidePortfolioConfigSchema, type WidePortfolioConfig } from '../src/config.ts';
import { WideUniverseScanner } from '../src/scanner/wide-universe.ts';
import { computeWidePortfolioStep } from '../src/strategy/wide-portfolio-b.ts';

const BAR_SEC = 14_400;
const BAR_MS = BAR_SEC * 1_000;
const DAY_MS = 86_400_000;
const BASE_OPEN_SEC = 1_700_000_000; // 非整除时间戳同样要工作

function makeConfig(overrides: Partial<WidePortfolioConfig> = {}): WidePortfolioConfig {
  return WidePortfolioConfigSchema.parse({
    topN: 20,
    minDailyQuoteVolUsd: 1_000_000,
    minAgeBars: 180,
    delistGuardDays: 7,
    freshnessMinRatio: 0.95,
    excludeMinNotionalAboveUsd: 20,
    ...overrides,
  });
}

function makeFilter(
  symbol: string,
  overrides: Partial<ExchangeSymbolFilters> = {},
): ExchangeSymbolFilters {
  return {
    symbol,
    tickSize: 0.01,
    stepSize: 0.01,
    minQty: 0.01,
    minNotional: 5,
    quantityPrecision: 2,
    pricePrecision: 2,
    status: 'TRADING',
    deliveryDate: 4_133_404_800_000,
    contractType: 'PERPETUAL',
    quoteAsset: 'USDT',
    ...overrides,
  };
}

function makeBars(
  count: number,
  endCloseMs: number,
  options: {
    basePrice?: number;
    quoteVolume?: number;
    includeUnclosed?: boolean;
    omitQuoteVolume?: boolean;
    volume?: number;
  } = {},
): Kline[] {
  const basePrice = options.basePrice ?? 100;
  const volume = options.volume ?? 1_000;
  const lastOpenSec = Math.floor(endCloseMs / 1000) - BAR_SEC;
  const bars: Kline[] = [];
  for (let i = count - 1; i >= 0; i -= 1) {
    const t = lastOpenSec - i * BAR_SEC;
    const px = basePrice * (1 + (count - 1 - i) * 0.001);
    const k: Kline = {
      time: t,
      open: px * 0.995,
      high: px * 1.01,
      low: px * 0.99,
      close: px,
      volume,
      closed: true,
    };
    if (!options.omitQuoteVolume) {
      k.quoteVolume = options.quoteVolume ?? 2_000_000;
    }
    bars.push(k);
  }
  if (options.includeUnclosed) {
    bars.push({
      time: lastOpenSec + BAR_SEC,
      open: basePrice,
      high: basePrice * 1.02,
      low: basePrice * 0.98,
      close: basePrice * 1.01,
      volume,
      quoteVolume: options.quoteVolume ?? 2_000_000,
      closed: false,
    });
  }
  return bars;
}

function makeStubBroker(handlers: {
  filters: Map<string, ExchangeSymbolFilters>;
  tickers: Ticker24hr[];
  getKlines: (symbol: string, interval: '1h' | '4h' | '5m', limit: number) => Promise<Kline[]>;
}): BrokerAdapter {
  return {
    name: 'stub',
    mode: 'PAPER',
    ping: async () => {},
    getServerTimeMs: async () => Date.now(),
    syncTime: async () => 0,
    getSymbolFilters: async (syms) => new Map(syms.map((s) => [s, handlers.filters.get(s)!])),
    getAllSymbolFilters: async () => handlers.filters,
    get24hrTickers: async () => handlers.tickers,
    getAccount: async () => ({ totalEquityUsd: 2000, walletBalanceUsd: 2000, availableUsd: 2000, unrealizedPnlUsd: 0 }),
    getPositions: async () => [],
    getOpenOrders: async () => [],
    getKlines: (symbol, interval, limit) => handlers.getKlines(symbol, interval, limit),
    getBookTicker: async (symbol) => ({ symbol, bidPrice: 100, askPrice: 100.1, timeMs: Date.now() }),
    getPremiumIndex: async (symbol) => ({ symbol, markPrice: 100, fundingRate8h: 0, nextFundingTimeMs: null }),
    ensurePositionModeOneWay: async () => ({ changed: false, mode: 'ONE_WAY' }),
    ensureIsolated: async () => ({ changed: false }),
    ensureLeverage: async (_s, leverage) => ({ changed: false, leverage }),
    createOrder: async () => {
      throw new Error('unused');
    },
    queryOrder: async () => null,
    cancelOrder: async () => {},
    cancelAllOpenOrders: async () => {},
    getApiRestrictions: async () => ({ available: false, reason: 'stub' }),
  };
}

test('候选池筛选：仅保留 USDT 永续 TRADING、剔除高 minNotional 非持仓、Top poolSize 并集在途持仓', async () => {
  const barCloseMs = (BASE_OPEN_SEC + 20 * BAR_SEC) * 1_000;
  const filters = new Map<string, ExchangeSymbolFilters>([
    ['BTCUSDT', makeFilter('BTCUSDT', { minNotional: 100 })], // 超出 20 且未持仓 → 排除
    ['ETHUSDT', makeFilter('ETHUSDT', { minNotional: 50 })],  // 超出 20 但在途持仓 → 保留
    ['SOLUSDT', makeFilter('SOLUSDT', { minNotional: 5 })],
    ['ADAUSDT', makeFilter('ADAUSDT', { minNotional: 5, contractType: undefined, quoteAsset: undefined })], // stub 省略字段
    ['XRPUSDT', makeFilter('XRPUSDT', { minNotional: 5 })],
    ['DOGEUSDT', makeFilter('DOGEUSDT', { minNotional: 5 })],
    ['BTCUSD_260626', makeFilter('BTCUSD_260626', { contractType: 'CURRENT_QUARTER', quoteAsset: 'USDT' })],
    ['BNBUSDC', makeFilter('BNBUSDC', { quoteAsset: 'USDC' })],
    ['DEADUSDT', makeFilter('DEADUSDT', { status: 'SETTLING' })],
  ]);

  const tickers: Ticker24hr[] = [
    { symbol: 'BTCUSDT', quoteVolume: 900_000_000, lastPrice: 90_000 },
    { symbol: 'ETHUSDT', quoteVolume: 800_000_000, lastPrice: 3_000 },
    { symbol: 'SOLUSDT', quoteVolume: 500_000_000, lastPrice: 150 },
    { symbol: 'ADAUSDT', quoteVolume: 400_000_000, lastPrice: 0.5 },
    { symbol: 'XRPUSDT', quoteVolume: 300_000_000, lastPrice: 0.6 },
    { symbol: 'DOGEUSDT', quoteVolume: 100_000_000, lastPrice: 0.15 },
    { symbol: 'BNBUSDC', quoteVolume: 700_000_000, lastPrice: 600 },
  ];

  const broker = makeStubBroker({
    filters,
    tickers,
    getKlines: async (_sym, _interval, limit) => makeBars(Math.min(limit, 20), barCloseMs, { includeUnclosed: true }),
  });

  const scanner = new WideUniverseScanner({
    broker,
    config: makeConfig({ excludeMinNotionalAboveUsd: 20 }),
    poolSize: 2, // Top 2 候选 = SOLUSDT, ADAUSDT
    warmupBars: 20,
    clock: () => barCloseMs,
  });

  // ETHUSDT(高minNotional) 与 DOGEUSDT(排在Top2外) 作为在途持仓并集进入
  const snap = await scanner.refreshUniverse(['ETHUSDT', 'DOGEUSDT'], barCloseMs);
  assert.deepEqual(snap.excludedMinNotionalSymbols, ['BTCUSDT']);
  assert.deepEqual(snap.symbols, ['ADAUSDT', 'DOGEUSDT', 'ETHUSDT', 'SOLUSDT']);
  assert.equal(snap.canRebalance, true);
  assert.equal(snap.freshnessRatio, 1);
  assert.equal(snap.timeline.length, 20, '未闭合 K 线必须被过滤掉');
  assert.equal(snap.minNotionalMap.ETHUSDT, 50);
  assert.equal(snap.minNotionalMap.SOLUSDT, 5);
  assert.ok(snap.prices.SOLUSDT! > 0);
});

test('退市预警（F-09）：交割倒计时 < delistGuardDays 或 status!=TRADING 标记 delistingSymbols 与 isLast=true', async () => {
  const barCloseMs = (BASE_OPEN_SEC + 25 * BAR_SEC) * 1_000;
  const filters = new Map<string, ExchangeSymbolFilters>([
    ['GOODUSDT', makeFilter('GOODUSDT', { deliveryDate: barCloseMs + 30 * DAY_MS })],
    ['SOONUSDT', makeFilter('SOONUSDT', { deliveryDate: barCloseMs + 3 * DAY_MS })], // < 7d 退市预警
    ['HALTUSDT', makeFilter('HALTUSDT', { status: 'BREAK', deliveryDate: barCloseMs + 30 * DAY_MS })],
  ]);

  const tickers: Ticker24hr[] = [
    { symbol: 'GOODUSDT', quoteVolume: 200_000_000, lastPrice: 100 },
    { symbol: 'SOONUSDT', quoteVolume: 150_000_000, lastPrice: 50 },
    { symbol: 'HALTUSDT', quoteVolume: 100_000_000, lastPrice: 20 },
  ];

  const broker = makeStubBroker({
    filters,
    tickers,
    getKlines: async () => makeBars(25, barCloseMs),
  });

  const scanner = new WideUniverseScanner({
    broker,
    config: makeConfig({ delistGuardDays: 7 }),
    poolSize: 10,
    warmupBars: 25,
    clock: () => barCloseMs,
  });

  const snap = await scanner.refreshUniverse(['HALTUSDT'], barCloseMs);
  assert.deepEqual(snap.delistingSymbols, ['HALTUSDT', 'SOONUSDT']);
  assert.equal(snap.series.isLast!.GOODUSDT![snap.barIndex], false);
  assert.equal(snap.series.isLast!.SOONUSDT![snap.barIndex], true);
  assert.equal(snap.series.isLast!.HALTUSDT![snap.barIndex], true);

  // 直接喂给策略核：退市预警币被自动排除，目标权重归 0
  const step = computeWidePortfolioStep({
    symbols: snap.symbols,
    barIndex: snap.barIndex,
    series: snap.series,
    previousLegAWeights: { SOONUSDT: 0.2, HALTUSDT: -0.2 },
    rebalanceLegA: true,
    rebalanceLegB: false,
    params: { minAgeBars: 10, legAWeight: 1, legBWeight: 0, legAExcludeVolTopPct: 0 },
  });
  assert.equal(step.combinedWeights.SOONUSDT ?? 0, 0);
  assert.equal(step.combinedWeights.HALTUSDT ?? 0, 0);
});

test('受控并发冷启动（limit=warmupBars）与增量续拉（limit=3）+ 缓存裁剪', async () => {
  const t1 = (BASE_OPEN_SEC + 30 * BAR_SEC) * 1_000;
  const t2 = t1 + BAR_MS;
  const syms = Array.from({ length: 12 }, (_, i) => `COIN${i}USDT`);
  const filters = new Map(syms.map((s) => [s, makeFilter(s)]));
  const tickers = syms.map((s, i) => ({ symbol: s, quoteVolume: (20 - i) * 10_000_000, lastPrice: 10 + i }));

  const recordedLimits: Array<{ symbol: string; limit: number }> = [];
  let currentBarCloseMs = t1;
  let inflight = 0;
  let maxInflight = 0;

  const broker = makeStubBroker({
    filters,
    tickers,
    getKlines: async (symbol, _interval, limit) => {
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      recordedLimits.push({ symbol, limit });
      await new Promise((resolve) => setTimeout(resolve, 5));
      inflight -= 1;
      return makeBars(limit, currentBarCloseMs);
    },
  });

  const scanner = new WideUniverseScanner({
    broker,
    config: makeConfig(),
    poolSize: 20,
    warmupBars: 30,
    concurrency: 3,
    clock: () => currentBarCloseMs,
  });

  // 第一次：冷启动，拉 limit = 30
  const snap1 = await scanner.refreshUniverse([], t1);
  assert.equal(snap1.canRebalance, true);
  assert.ok(maxInflight <= 3, `并发度 ${maxInflight} 不得超过 3`);
  assert.ok(recordedLimits.every((r) => r.limit === 30));
  assert.equal(scanner.getCachedBarCount('COIN0USDT'), 30);

  // 第二次：增量更新，全部仅拉 limit = 3
  recordedLimits.length = 0;
  currentBarCloseMs = t2;
  const snap2 = await scanner.refreshUniverse([], t2);
  assert.equal(snap2.canRebalance, true);
  assert.equal(recordedLimits.length, 12);
  assert.ok(recordedLimits.every((r) => r.limit === 3), '已缓存币种必须增量仅拉 limit=3');
  assert.equal(scanner.getCachedBarCount('COIN0USDT'), 31, '按 time 去重合并新增 1 根');
  assert.equal(snap2.timeline.length, 30, '输出序列对齐最近 warmupBars 根');
});

test('完整率门禁：freshnessRatio < 0.95 或在途持仓缺失/滞后时禁止调仓', async () => {
  const barCloseMs = (BASE_OPEN_SEC + 20 * BAR_SEC) * 1_000;
  const syms = Array.from({ length: 10 }, (_, i) => `S${i}USDT`);
  const filters = new Map(syms.map((s) => [s, makeFilter(s)]));
  const tickers = syms.map((s) => ({ symbol: s, quoteVolume: 50_000_000, lastPrice: 10 }));

  // 场景 A：10 币中 1 币失败 → freshnessRatio = 0.9 < 0.95 → canRebalance=false
  const brokerFailOne = makeStubBroker({
    filters,
    tickers,
    getKlines: async (symbol) => {
      if (symbol === 'S9USDT') throw new Error('timeout');
      return makeBars(20, barCloseMs);
    },
  });
  const scannerA = new WideUniverseScanner({
    broker: brokerFailOne,
    config: makeConfig({ freshnessMinRatio: 0.95 }),
    poolSize: 10,
    warmupBars: 20,
    clock: () => barCloseMs,
  });
  const snapA = await scannerA.refreshUniverse([], barCloseMs);
  assert.equal(snapA.freshnessRatio, 0.9);
  assert.equal(snapA.canRebalance, false);
  assert.deepEqual(snapA.failedSymbols, ['S9USDT']);

  // 场景 B：freshnessRatio = 0.9 >= 0.85 达标，但该滞后币是在途持仓 → missingHeldSymbols 非空 → canRebalance=false
  const brokerLagHeld = makeStubBroker({
    filters,
    tickers,
    getKlines: async (symbol) => {
      if (symbol === 'S0USDT') {
        return makeBars(20, barCloseMs - BAR_MS); // 落后 1 根 4h K 线
      }
      return makeBars(20, barCloseMs);
    },
  });
  const scannerB = new WideUniverseScanner({
    broker: brokerLagHeld,
    config: makeConfig({ freshnessMinRatio: 0.85 }),
    poolSize: 10,
    warmupBars: 20,
    clock: () => barCloseMs,
  });
  const snapB = await scannerB.refreshUniverse(['S0USDT'], barCloseMs);
  assert.equal(snapB.freshnessRatio, 0.9);
  assert.deepEqual(snapB.missingHeldSymbols, ['S0USDT']);
  assert.equal(snapB.canRebalance, false);
});

test('qv30d 计算：优先 quoteVolume、缺省回退 close*volume、有效不足 6 根为 NaN', async () => {
  const barCloseMs = (BASE_OPEN_SEC + 12 * BAR_SEC) * 1_000;
  const filters = new Map([
    ['AUSDT', makeFilter('AUSDT')],
    ['BUSDT', makeFilter('BUSDT')],
  ]);
  const tickers = [
    { symbol: 'AUSDT', quoteVolume: 10_000_000, lastPrice: 100 },
    { symbol: 'BUSDT', quoteVolume: 10_000_000, lastPrice: 50 },
  ];
  const broker = makeStubBroker({
    filters,
    tickers,
    getKlines: async (symbol) => {
      if (symbol === 'AUSDT') {
        return makeBars(12, barCloseMs, { quoteVolume: 1_500_000 });
      }
      return makeBars(12, barCloseMs, { basePrice: 50, volume: 10_000, omitQuoteVolume: true });
    },
  });

  const scanner = new WideUniverseScanner({
    broker,
    config: makeConfig(),
    poolSize: 10,
    warmupBars: 12,
    clock: () => barCloseMs,
  });
  const snap = await scanner.refreshUniverse([], barCloseMs);
  const qvA = snap.series.qv30d.AUSDT!;
  const qvB = snap.series.qv30d.BUSDT!;

  // 前 5 根（index 0..4）有效数 < 6，必为 NaN；第 6 根起（index 5..11）为日均成交额 = barQv * 6
  for (let i = 0; i < 5; i += 1) {
    assert.ok(Number.isNaN(qvA[i]!));
  }
  assert.equal(qvA[5], 1_500_000 * 6);
  assert.equal(qvA[11], 1_500_000 * 6);
  // BUSDT 回退 close * volume（close ≈ 50 * (1 + i*0.001)）
  assert.ok(Number.isFinite(qvB[11]!));
  assert.ok(qvB[11]! > 50 * 10_000 * 6 * 0.99);
});

// ─────────────────────────────────────────────────────────────────────────────
// V-3：/ticker/24hr 空列表必须禁用调仓；poolSize 必须可接线
// ─────────────────────────────────────────────────────────────────────────────

test('V-3 空 ticker 列表：必须禁用本轮调仓，禁止退化成字母序残池下单', async () => {
  const barCloseMs = (BASE_OPEN_SEC + 25 * BAR_SEC) * 1_000;
  const filters = new Map<string, ExchangeSymbolFilters>([
    ['AAAUSDT', makeFilter('AAAUSDT')],
    ['ZZZUSDT', makeFilter('ZZZUSDT')],
  ]);

  // 交易所行情接口异常返回 []
  const broker = makeStubBroker({
    filters,
    tickers: [],
    getKlines: async (_sym, _interval, limit) => makeBars(Math.min(limit, 20), barCloseMs, { includeUnclosed: true }),
  });

  const scanner = new WideUniverseScanner({
    broker,
    config: makeConfig({ topN: 20 }),
    warmupBars: 20,
    concurrency: 2,
    clock: () => barCloseMs,
  });

  const snap = await scanner.refreshUniverse([], barCloseMs);
  assert.equal(snap.canRebalance, false, '空 ticker 绝不能放行调仓');
});

test('V-3 poolSize 接线：容量大于 topN 时必须按 poolSize 预筛', async () => {
  const barCloseMs = (BASE_OPEN_SEC + 25 * BAR_SEC) * 1_000;
  const filters = new Map<string, ExchangeSymbolFilters>();
  const tickers: Ticker24hr[] = [];
  for (let index = 0; index < 6; index += 1) {
    const symbol = `POOL${index}USDT`;
    filters.set(symbol, makeFilter(symbol));
    tickers.push({ symbol, quoteVolume: 100_000_000 - index * 1_000_000, lastPrice: 10 });
  }

  const broker = makeStubBroker({
    filters,
    tickers,
    getKlines: async (_sym, _interval, limit) => makeBars(Math.min(limit, 20), barCloseMs, { includeUnclosed: true }),
  });

  const scanner = new WideUniverseScanner({
    broker,
    config: makeConfig({ topN: 20 }),
    poolSize: 5, // 显式接线：必须覆盖 topN
    warmupBars: 20,
    concurrency: 2,
    clock: () => barCloseMs,
  });

  const snap = await scanner.refreshUniverse([], barCloseMs);
  assert.equal(snap.universeCount, 5, 'poolSize 必须生效，而不是恒等于 topN');
});
