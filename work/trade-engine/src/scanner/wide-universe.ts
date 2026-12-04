/**
 * 宽池动态候选池扫描器与 4h K 线增量缓存（F-09）。
 *
 * 职责：
 *   1. 全市场拉取 /fapi/v1/exchangeInfo + /fapi/v1/ticker/24hr，筛选 USDT 永续 TRADING 合约，
 *      剔除超出 excludeMinNotionalAboveUsd 的非持仓候选币，按 24h quoteVolume 取 Top poolSize，再并集在途持仓；
 *   2. 退市预警：status !== 'TRADING' 或交割倒计时 < delistGuardDays → 纳入 delistingSymbols 并在 isLast 末尾置 true；
 *   3. 受控并发 K 线缓存：冷启动拉 warmupBars（默认 380），后续增量仅拉 limit=3 按 time 去重合并；
 *   4. 完整率门禁：freshnessRatio >= config.freshnessMinRatio 且在途持仓币 100% 齐全才放行调仓；
 *   5. 对齐统一 4h 时间轴，计算 30d 日均成交额 qv30d 与最新价格/minNotionalMap，产出 WidePortfolioSeries。
 */
import type { BrokerAdapter, ExchangeSymbolFilters, Kline, Ticker24hr } from '../brokers/types.ts';
import type { WidePortfolioConfig } from '../config.ts';
import type { WidePortfolioSeries } from '../strategy/wide-portfolio-b.ts';

const BAR_INTERVAL_SEC = 14_400; // 4h
const BAR_INTERVAL_MS = BAR_INTERVAL_SEC * 1_000;
const DAY_MS = 86_400_000;
const QV30D_WINDOW_BARS = 180;
const QV30D_MIN_VALID_BARS = 6;
const INCREMENTAL_FETCH_LIMIT = 3;
const CACHE_BUFFER_BARS = 20;

export interface WideUniverseScannerOptions {
  broker: BrokerAdapter;
  config: WidePortfolioConfig;
  poolSize?: number;
  warmupBars?: number;
  concurrency?: number;
  clock?: () => number;
  logger?: (line: string) => void;
}

export interface WideUniverseSnapshot {
  barCloseMs: number;
  symbols: string[];
  timeline: number[];
  barIndex: number;
  series: WidePortfolioSeries;
  prices: Record<string, number>;
  minNotionalMap: Record<string, number>;
  filters: Map<string, ExchangeSymbolFilters>;
  delistingSymbols: string[];
  excludedMinNotionalSymbols: string[];
  missingHeldSymbols: string[];
  failedSymbols: string[];
  universeCount: number;
  freshCount: number;
  freshnessRatio: number;
  canRebalance: boolean;
}

function isEligiblePerpetualUsdt(filter: ExchangeSymbolFilters): boolean {
  if (filter.status !== 'TRADING') return false;
  if (filter.contractType !== undefined && filter.contractType !== 'PERPETUAL') return false;
  if (filter.quoteAsset !== undefined) {
    return filter.quoteAsset === 'USDT';
  }
  return filter.symbol.endsWith('USDT');
}

function isClosedAtOrBefore(kline: Kline, barCloseMs: number): boolean {
  if (!kline.closed) return false;
  if (!Number.isFinite(kline.time)) return false;
  return (kline.time + BAR_INTERVAL_SEC) * 1_000 <= barCloseMs + 1;
}

function isFreshForBar(kline: Kline | undefined, barCloseMs: number): boolean {
  if (!kline) return false;
  const klineCloseMs = (kline.time + BAR_INTERVAL_SEC) * 1_000;
  return klineCloseMs > barCloseMs - BAR_INTERVAL_MS && klineCloseMs <= barCloseMs + 1;
}

function barQuoteVolume(kline: Kline | undefined): number {
  if (!kline) return Number.NaN;
  if (kline.quoteVolume !== undefined && Number.isFinite(kline.quoteVolume)) {
    return kline.quoteVolume;
  }
  const fallback = kline.close * kline.volume;
  return Number.isFinite(fallback) ? fallback : Number.NaN;
}

export class WideUniverseScanner {
  private readonly broker: BrokerAdapter;
  private readonly config: WidePortfolioConfig;
  private readonly poolSize: number;
  private readonly warmupBars: number;
  private readonly concurrency: number;
  private readonly clock?: () => number;
  private readonly logger: (line: string) => void;
  private readonly klineCache = new Map<string, Kline[]>();

  constructor(options: WideUniverseScannerOptions) {
    this.broker = options.broker;
    this.config = options.config;
    this.poolSize = Math.max(1, Math.trunc(options.poolSize ?? this.config.topN));
    this.warmupBars = Math.max(10, Math.trunc(options.warmupBars ?? 380));
    this.concurrency = Math.max(1, Math.trunc(options.concurrency ?? 6));
    this.clock = options.clock;
    this.logger = options.logger ?? (() => {});
  }

  getCachedBarCount(symbol: string): number {
    return this.klineCache.get(symbol)?.length ?? 0;
  }

  clearCache(): void {
    this.klineCache.clear();
  }

  async refreshUniverse(heldSymbols: readonly string[], barCloseMs: number): Promise<WideUniverseSnapshot> {
    if (!this.broker.getAllSymbolFilters) {
      throw new Error('BrokerAdapter 缺少 getAllSymbolFilters 实现');
    }
    if (!this.broker.get24hrTickers) {
      throw new Error('BrokerAdapter 缺少 get24hrTickers 实现');
    }

    const [allFilters, tickers] = await Promise.all([
      this.broker.getAllSymbolFilters(),
      this.broker.get24hrTickers(),
    ]);

    const tickerBySymbol = new Map<string, Ticker24hr>();
    for (const ticker of tickers) {
      if (ticker.symbol) tickerBySymbol.set(ticker.symbol, ticker);
    }

    // V-3：/ticker/24hr 返回空列表时，quoteVolume 全为 0，排序会退化成「按字母序取前 N」，
    // 而新鲜度是按 K 线算的、仍可能 100%，于是会拿一个随机字母序残池去下单。
    // 这种情况必须直接禁用本轮调仓。
    const tickerListEmpty = tickers.length === 0;
    if (tickerListEmpty) {
      this.logger(
        '[wide-universe][CRITICAL] /ticker/24hr 返回空列表：禁用本轮调仓（禁止字母序残池选币）',
      );
    }

    const heldSet = new Set(heldSymbols.filter((s) => Boolean(s)));
    const excludedMinNotionalSymbols: string[] = [];
    const rankedCandidates: Array<{ symbol: string; quoteVolume: number }> = [];

    for (const [symbol, filter] of allFilters.entries()) {
      if (!isEligiblePerpetualUsdt(filter)) continue;
      if (filter.minNotional > this.config.excludeMinNotionalAboveUsd) {
        if (!heldSet.has(symbol)) {
          excludedMinNotionalSymbols.push(symbol);
        }
        continue;
      }
      const qv = tickerBySymbol.get(symbol)?.quoteVolume ?? 0;
      rankedCandidates.push({ symbol, quoteVolume: Number.isFinite(qv) ? qv : 0 });
    }

    excludedMinNotionalSymbols.sort((a, b) => a.localeCompare(b));
    rankedCandidates.sort((a, b) => b.quoteVolume - a.quoteVolume || a.symbol.localeCompare(b.symbol));

    const universeSet = new Set<string>();
    for (const candidate of rankedCandidates.slice(0, this.poolSize)) {
      universeSet.add(candidate.symbol);
    }
    for (const symbol of heldSet) {
      universeSet.add(symbol);
    }

    const symbols = [...universeSet].sort((a, b) => a.localeCompare(b));
    const refNowMs = this.clock ? this.clock() : barCloseMs;
    const delistThresholdMs = this.config.delistGuardDays * DAY_MS;

    const delistingSet = new Set<string>();
    for (const symbol of symbols) {
      const filter = allFilters.get(symbol);
      if (
        !filter ||
        filter.status !== 'TRADING' ||
        (filter.deliveryDate != null &&
          filter.deliveryDate > 0 &&
          filter.deliveryDate - refNowMs < delistThresholdMs)
      ) {
        delistingSet.add(symbol);
      }
    }

    // 受控并发拉取 / 增量更新 4h K 线
    const failedSet = new Set<string>();
    const fetchSucceeded = new Set<string>();
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < symbols.length) {
        const index = cursor;
        cursor += 1;
        const symbol = symbols[index]!;
        const existing = this.klineCache.get(symbol);
        const isCached = existing !== undefined && existing.length > 0;
        const limit = isCached ? INCREMENTAL_FETCH_LIMIT : this.warmupBars;
        try {
          const fetched = await this.broker.getKlines(symbol, '4h', limit);
          const merged = new Map<number, Kline>();
          if (existing) {
            for (const bar of existing) {
              if (isClosedAtOrBefore(bar, barCloseMs)) merged.set(bar.time, bar);
            }
          }
          for (const bar of fetched) {
            if (isClosedAtOrBefore(bar, barCloseMs)) merged.set(bar.time, bar);
          }
          const sorted = [...merged.values()]
            .sort((a, b) => a.time - b.time)
            .slice(-(this.warmupBars + CACHE_BUFFER_BARS));
          this.klineCache.set(symbol, sorted);
          fetchSucceeded.add(symbol);
        } catch (error) {
          failedSet.add(symbol);
          this.logger(
            `[wide-universe] 拉取 ${symbol} 4h K 线失败(limit=${limit}): ${(error as Error).message}`,
          );
        }
      }
    };

    const workerCount = Math.min(this.concurrency, Math.max(1, symbols.length));
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    // 统计新鲜度与在途持仓完整率
    let freshCount = 0;
    const missingHeldSymbols: string[] = [];
    const allTimesSet = new Set<number>();

    for (const symbol of symbols) {
      const bars = (this.klineCache.get(symbol) ?? []).filter((bar) => isClosedAtOrBefore(bar, barCloseMs));
      for (const bar of bars) allTimesSet.add(bar.time);
      const lastBar = bars.at(-1);
      const isFresh = fetchSucceeded.has(symbol) && isFreshForBar(lastBar, barCloseMs);
      if (isFresh) {
        freshCount += 1;
      } else if (heldSet.has(symbol)) {
        missingHeldSymbols.push(symbol);
      }
    }

    const timeline = [...allTimesSet].sort((a, b) => a - b).slice(-this.warmupBars);
    const barIndex = timeline.length - 1;
    const universeCount = symbols.length;
    const freshnessRatio = universeCount === 0 ? 0 : freshCount / universeCount;
    const canRebalance =
      !tickerListEmpty &&
      universeCount > 0 &&
      timeline.length > 0 &&
      freshnessRatio >= this.config.freshnessMinRatio &&
      missingHeldSymbols.length === 0;

    // 构建 WidePortfolioSeries 与辅助元数据
    const closeSeries: Record<string, number[]> = {};
    const highSeries: Record<string, number[]> = {};
    const lowSeries: Record<string, number[]> = {};
    const qv30dSeries: Record<string, number[]> = {};
    const isLastSeries: Record<string, boolean[]> = {};
    const prices: Record<string, number> = {};
    const minNotionalMap: Record<string, number> = {};
    const filters = new Map<string, ExchangeSymbolFilters>();

    for (const symbol of symbols) {
      const filter = allFilters.get(symbol);
      if (filter) {
        filters.set(symbol, filter);
        minNotionalMap[symbol] = filter.minNotional;
      } else {
        minNotionalMap[symbol] = 0;
      }

      const bars = (this.klineCache.get(symbol) ?? []).filter((bar) => isClosedAtOrBefore(bar, barCloseMs));
      const byTime = new Map<number, Kline>();
      for (const bar of bars) byTime.set(bar.time, bar);

      const closeArr = new Array<number>(timeline.length).fill(Number.NaN);
      const highArr = new Array<number>(timeline.length).fill(Number.NaN);
      const lowArr = new Array<number>(timeline.length).fill(Number.NaN);
      const qv30dArr = new Array<number>(timeline.length).fill(Number.NaN);
      const isLastArr = new Array<boolean>(timeline.length).fill(false);

      // 滑动窗口 O(N) 计算 180 根 4h bar 的日均成交额：sum(qv) / (validCount / 6)
      const qvWindow = new Array<number>(timeline.length).fill(Number.NaN);
      let runningSum = 0;
      let runningValid = 0;

      for (let i = 0; i < timeline.length; i += 1) {
        const bar = byTime.get(timeline[i]!);
        if (bar) {
          closeArr[i] = bar.close;
          highArr[i] = bar.high;
          lowArr[i] = bar.low;
        }
        const qv = barQuoteVolume(bar);
        qvWindow[i] = qv;
        if (Number.isFinite(qv)) {
          runningSum += qv;
          runningValid += 1;
        }
        if (i >= QV30D_WINDOW_BARS) {
          const expired = qvWindow[i - QV30D_WINDOW_BARS]!;
          if (Number.isFinite(expired)) {
            runningSum -= expired;
            runningValid -= 1;
          }
        }
        if (runningValid >= QV30D_MIN_VALID_BARS) {
          qv30dArr[i] = runningSum / (runningValid / 6);
        }
      }

      if (delistingSet.has(symbol) && timeline.length > 0) {
        isLastArr[timeline.length - 1] = true;
      }

      closeSeries[symbol] = closeArr;
      highSeries[symbol] = highArr;
      lowSeries[symbol] = lowArr;
      qv30dSeries[symbol] = qv30dArr;
      isLastSeries[symbol] = isLastArr;

      const latestBar = bars.at(-1);
      const latestPrice =
        latestBar && Number.isFinite(latestBar.close) && latestBar.close > 0
          ? latestBar.close
          : (tickerBySymbol.get(symbol)?.lastPrice ?? 0);
      if (Number.isFinite(latestPrice) && latestPrice > 0) {
        prices[symbol] = latestPrice;
      }
    }

    return {
      barCloseMs,
      symbols,
      timeline,
      barIndex,
      series: {
        close: closeSeries,
        high: highSeries,
        low: lowSeries,
        qv30d: qv30dSeries,
        isLast: isLastSeries,
      },
      prices,
      minNotionalMap,
      filters,
      delistingSymbols: [...delistingSet].sort((a, b) => a.localeCompare(b)),
      excludedMinNotionalSymbols,
      missingHeldSymbols: missingHeldSymbols.sort((a, b) => a.localeCompare(b)),
      failedSymbols: [...failedSet].sort((a, b) => a.localeCompare(b)),
      universeCount,
      freshCount,
      freshnessRatio,
      canRebalance,
    };
  }
}
