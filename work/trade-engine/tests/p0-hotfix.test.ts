import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import type { BrokerAdapter, Kline } from '../src/brokers/types.ts';
import { LiveConfigFileSchema, loadConfig, type RuntimeConfig, type SymbolConfig } from '../src/config.ts';
import { listEngineEvents } from '../src/db/audit.ts';
import * as ledger from '../src/db/ledger.ts';
import { ExecutionEngine } from '../src/execution/engine.ts';
import { RiskLedger } from '../src/risk/guard.ts';
import { StaleGuard } from '../src/scanner/stale-guard.ts';
import { LiveState } from '../src/api/state.ts';
import { evaluateChanMtfC4Position } from '../src/strategy/chan-mtf-c4.ts';
import { evaluateChanPullbackP1Position } from '../src/strategy/chan-pullback-p1.ts';
import {
  clearKline4hCache,
  scanMultiStrategyBar,
  type LiveSymbolStrategyState,
} from '../src/strategy/multi-strategy-runner.ts';
import { createEngineFixture, hookBroker } from './support/engine-fixture.ts';

function wrapBroker(
  base: BrokerAdapter,
  overrides: Partial<Pick<BrokerAdapter, 'getKlines' | 'getPremiumIndex'>>,
): BrokerAdapter {
  const hooked = hookBroker(base, {});
  return {
    ...hooked,
    getKlines: overrides.getKlines ?? hooked.getKlines,
    getPremiumIndex: overrides.getPremiumIndex ?? hooked.getPremiumIndex,
  };
}

const MS_1H = 3_600_000;
const MS_4H = 14_400_000;

function makeRuntimeConfig(symbols: SymbolConfig[]): RuntimeConfig {
  const base = loadConfig({ envPath: null, env: { TRADE_ENGINE_MODE: 'PAPER' } });
  const cfgPath = path.resolve(import.meta.dirname, '..', 'config', 'ai-live-m3-multi.json');
  const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const live = LiveConfigFileSchema.parse({
    ...raw,
    mode: 'PAPER',
    equitySource: 'CONFIG',
    accountEquityUsd: 600,
    equityCapUsd: 600,
    multiStrategy: {
      ...raw.multiStrategy,
      preset: 'M3_QUAD',
      enabledStrategies: ['chan_trend_c1_4h', 'chan_pullback_p1_4h', 'chan_mtf_c4_1h', 'impulse_f1_1h'],
    },
    symbols,
  });
  return {
    ...base,
    live,
    configPath: cfgPath,
  };
}

function makeBars(count: number, startMs: number, stepMs: number, basePrice = 100): Kline[] {
  const out: Kline[] = [];
  for (let i = 0; i < count; i += 1) {
    const t = Math.floor((startMs + i * stepMs) / 1000);
    const open = basePrice + Math.sin(i * 0.2) * 0.4;
    const close = open + 0.1;
    out.push({
      time: t,
      open,
      high: Math.max(open, close) + 0.4,
      low: Math.min(open, close) - 0.4,
      close,
      volume: 1000,
      takerBuyVolume: 550,
      closed: true,
    });
  }
  return out;
}

function makeImpulse1hBars(count: number, targetOpenMs: number, basePrice = 100): Kline[] {
  const startMs = targetOpenMs - (count - 1) * MS_1H;
  const bars = makeBars(count, startMs, MS_1H, basePrice);
  const last = bars[bars.length - 1]!;
  // 大实体突破 >= 2.2 × ATR(1h)，触发 F1 LONG
  last.open = basePrice;
  last.close = basePrice + 4.5;
  last.high = basePrice + 4.8;
  last.low = basePrice - 0.2;
  last.closed = true;
  return bars;
}

test('P1 与 C4 仓位管理：冲高暴跌导致追踪止损穿透收盘价时不再静默 HOLD，返回 TIGHTEN_STOP 交由穿透即平处理', () => {
  const start4hMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const bars4h = makeBars(45, start4hMs, MS_4H, 100);
  const entryIdx = 38;
  // 入场后拉升到 130，最后一根砸回 112（远低于 130 - 3*ATR，但高于初始止损 95）
  bars4h[40]!.high = 130;
  bars4h[40]!.close = 128;
  const last4h = bars4h[bars4h.length - 1]!;
  last4h.open = 125;
  last4h.high = 126;
  last4h.low = 110;
  last4h.close = 112;

  const p1 = evaluateChanPullbackP1Position({
    direction: 'LONG',
    entryPrice: 100,
    currentStop: 95,
    entryTimeMs: bars4h[entryIdx]!.time * 1000,
    closedBarTimeMs: last4h.time * 1000,
    candles4h: bars4h,
  });
  assert.equal(p1.action, 'TIGHTEN_STOP', 'P1 不应因 cand >= latest.close 而静默 HOLD');
  assert.equal(p1.stopChanged, true);
  assert.ok(p1.nextStop > last4h.close, `期望 nextStop(${p1.nextStop}) > latest.close(${last4h.close})`);

  // C4：同样场景，1h 极值冲到 130 后砸回 112
  const last1hOpenMs = last4h.time * 1000 + 3 * MS_1H;
  const bars1h = makeBars(24, last1hOpenMs - 23 * MS_1H, MS_1H, 105);
  bars1h[18]!.high = 130;
  bars1h[23]!.close = 112;
  const c4 = evaluateChanMtfC4Position({
    direction: 'LONG',
    entryPrice: 100,
    currentStop: 95,
    entryTimeMs: bars1h[15]!.time * 1000,
    closedBarTimeMs: last1hOpenMs,
    candles1h: bars1h,
    candles4h: bars4h,
  });
  assert.equal(c4.action, 'TIGHTEN_STOP', 'C4 不应因 cand >= latest1h.close 而静默 HOLD');
  assert.equal(c4.stopChanged, true);
  assert.ok(c4.nextStop > bars1h[23]!.close);
});

test('P0-1/P0-2/P0-3：行情门控熔断时不阻断已有 F1 16h 时间退出；premiumIndex 失败必须 fail-closed', async () => {
  clearKline4hCache();
  const fx = await createEngineFixture({ symbol: 'SOLUSDT' });
  try {
    const barCloseMs = Math.floor(Date.now() / MS_1H) * MS_1H;
    const barOpenMs = barCloseMs - MS_1H;
    const entryCreatedMs = barCloseMs - 17 * MS_1H; // 已持仓 17h > 16h
    fx.mock.setPrice('SOLUSDT', 105);
    const engine = new ExecutionEngine({ db: fx.db, broker: fx.broker, mode: 'PAPER', sleep: async () => {} });
    const filters = await fx.broker.getSymbolFilters(['SOLUSDT']);

    // 先建立一笔 F1 持仓
    const exec = await engine.execute({
      decisionId: fx.decisionId,
      symbol: 'SOLUSDT',
      direction: 'LONG',
      markPrice: 105,
      qty: 1,
      stopPrice: 98,
      tp1: 120,
      tp2: null,
      tpMode: 'TRAILING_ONLY',
      filters: filters.get('SOLUSDT')!,
      riskUsd: 7,
      barSec: Math.floor(entryCreatedMs / 1000),
      strategyId: 'impulse_f1_1h',
      coinArchetype: 'B_TREND_ALT',
      maxHoldExitAtMs: entryCreatedMs + 16 * MS_1H,
    });
    assert.equal(exec.status, 'PROTECTED');

    // 人为制造 StaleGuard 熔断（行情断流）+ 令 getKlines 全部抛错
    const guard = new StaleGuard({
      barIntervalMs: MS_1H,
      entryOffsetMs: 6_000,
      closeDelayToleranceMs: 25_000,
      consecutiveErrorsToHalt: 1,
      recoveryCycles: 2,
    });
    guard.recordError('ws disconnected');
    assert.equal(guard.isHealthy, false);

    const symbols: SymbolConfig[] = [
      { symbol: 'SOLUSDT', enabled: true, timeframe: '1h', higherTimeframe: '4h' },
      { symbol: 'ETHUSDT', enabled: true, timeframe: '1h', higherTimeframe: '4h' },
    ];
    const config = makeRuntimeConfig(symbols);
    const riskLedger = new RiskLedger(fx.db, {
      initialEquityUsd: 600,
      maxDailyLossPct: 0.05,
      maxTotalDrawdownPct: 0.2,
      maxConsecutiveLosses: 6,
      cooldownHours: 2,
    });
    const state = new LiveState({ db: fx.db, config });
    const brokenKlinesBroker = wrapBroker(fx.broker, {
      getKlines: async () => {
        throw new Error('kline rest down');
      },
    });

    const outcomes = await scanMultiStrategyBar(
      {
        config,
        db: fx.db,
        broker: brokenKlinesBroker,
        engine,
        guard,
        riskLedger,
        state,
        filters,
        symbols,
        log: (l) => fx.logs.push(l),
        alert: async (level, title) => {
          fx.alerts.push({ level, title });
        },
        archetypeRegistry: new Map<string, LiveSymbolStrategyState>(),
      },
      barOpenMs,
    );

    // 关键断言 1：即便 guard 不健康且 K 线拉取失败，已有 F1 仓位仍必须按 16h 到期平仓！
    const intentAfter = ledger.getIntent(fx.db, exec.intentId!)!;
    assert.equal(intentAfter.state, 'CLOSED', '行情熔断不得阻断已有 F1 仓位的 16h 时间退出');
    // 关键断言 2：空仓币种 ETHUSDT 仍被行情门控拦截不开新仓
    assert.equal(outcomes.find((o) => o.symbol === 'ETHUSDT')?.outcome, 'SKIPPED_STALE');

    // 场景 B：行情恢复健康 + SOLUSDT 出现 F1 信号，但 getPremiumIndex 失败 → 必须 fail-closed 跳过开仓
    const nowFresh = Date.now();
    const freshGuard = new StaleGuard({
      barIntervalMs: MS_1H,
      entryOffsetMs: 6_000,
      closeDelayToleranceMs: MS_1H,
      consecutiveErrorsToHalt: 3,
      recoveryCycles: 1,
    });
    freshGuard.recordFrame(nowFresh);
    freshGuard.recordSuccess(barOpenMs, nowFresh);
    assert.equal(freshGuard.isHealthy, true);
    ledger.updateHealth(fx.db, { feedStatus: 'HEALTHY', reconcileStatus: 'CLEAN' }, Date.now());

    const impulse1h = makeImpulse1hBars(80, barOpenMs, 100);
    const latestClosed4hOpenMs = Math.floor(barCloseMs / MS_4H) * MS_4H - MS_4H;
    const bars4h = makeBars(340, latestClosed4hOpenMs - 339 * MS_4H, MS_4H, 100);
    const noPremiumBroker = wrapBroker(fx.broker, {
      getKlines: async (_sym, interval) => (interval === '1h' ? impulse1h : bars4h),
      getPremiumIndex: async () => {
        throw new Error('premiumIndex timeout');
      },
    });
    const outcomesFailClosed = await scanMultiStrategyBar(
      {
        config: makeRuntimeConfig([{ symbol: 'SOLUSDT', enabled: true, timeframe: '1h', higherTimeframe: '4h' }]),
        db: fx.db,
        broker: noPremiumBroker,
        engine,
        guard: freshGuard,
        riskLedger,
        state,
        filters,
        symbols: [{ symbol: 'SOLUSDT', enabled: true, timeframe: '1h', higherTimeframe: '4h' }],
        log: (l) => fx.logs.push(l),
        alert: async () => {},
        archetypeRegistry: new Map<string, LiveSymbolStrategyState>(),
      },
      barOpenMs,
    );
    assert.equal(outcomesFailClosed[0]!.outcome, 'SKIPPED_STALE');
    assert.match(outcomesFailClosed[0]!.detail, /fail-closed/);
    assert.equal(ledger.openIntents(fx.db).length, 0, 'premiumIndex 失败不得退化为陈旧收盘价开仓');
  } finally {
    clearKline4hCache();
    await fx.close();
  }
});

test('P0-4/P0-5：异步不阻塞 alert + 合并 refreshExchange + TCA 埋点 + 未闭合 4h K 线不污染缓存', async () => {
  clearKline4hCache();
  const fx = await createEngineFixture({ symbol: 'SOLUSDT' });
  try {
    const barCloseMs = Math.floor(Date.now() / MS_1H) * MS_1H;
    const barOpenMs = barCloseMs - MS_1H;
    const latestClosed4hOpenMs = Math.floor(barCloseMs / MS_4H) * MS_4H - MS_4H;
    fx.mock.setPrice('SOLUSDT', 104.55);
    fx.mock.setPrice('ETHUSDT', 104.55);
    const filters = await fx.broker.getSymbolFilters(['SOLUSDT', 'ETHUSDT']);
    const engine = new ExecutionEngine({ db: fx.db, broker: fx.broker, mode: 'PAPER', sleep: async () => {} });
    ledger.updateHealth(fx.db, { feedStatus: 'HEALTHY', reconcileStatus: 'CLEAN' }, Date.now());

    const symbols: SymbolConfig[] = [
      { symbol: 'SOLUSDT', enabled: true, timeframe: '1h', higherTimeframe: '4h' },
      { symbol: 'ETHUSDT', enabled: true, timeframe: '1h', higherTimeframe: '4h' },
    ];
    const baseCfg = makeRuntimeConfig(symbols);
    const config: RuntimeConfig = {
      ...baseCfg,
      live: {
        ...baseCfg.live,
        multiStrategy: {
          ...baseCfg.live.multiStrategy,
          routingMode: 'MANUAL_MATRIX',
          enabledStrategies: ['impulse_f1_1h'],
        },
      },
    };
    const riskLedger = new RiskLedger(fx.db, {
      initialEquityUsd: 600,
      maxDailyLossPct: 0.05,
      maxTotalDrawdownPct: 0.2,
      maxConsecutiveLosses: 6,
      cooldownHours: 2,
    });

    const nowFresh = Date.now();
    const guard = new StaleGuard({
      barIntervalMs: MS_1H,
      entryOffsetMs: 6_000,
      closeDelayToleranceMs: MS_1H,
      consecutiveErrorsToHalt: 3,
      recoveryCycles: 1,
    });
    guard.recordFrame(nowFresh);
    guard.recordSuccess(barOpenMs, nowFresh);

    // 统计 refreshExchange 调用次数
    let refreshCount = 0;
    const state = new LiveState({ db: fx.db, config });
    const origRefresh = state.refreshExchange.bind(state);
    state.refreshExchange = async (b) => {
      refreshCount += 1;
      return origRefresh(b);
    };

    const impulse1h = makeImpulse1hBars(80, barOpenMs, 100);
    // 故意让最新目标 4h K 线仍未闭合 (closed=false)，验证缓存不被污染
    const unclosed4h = makeBars(340, latestClosed4hOpenMs - 339 * MS_4H, MS_4H, 100);
    unclosed4h[unclosed4h.length - 1]!.closed = false;

    let fetch4hCount = 0;
    const customBroker = wrapBroker(fx.broker, {
      getKlines: async (sym, interval) => {
        if (interval === '4h') {
          if (sym === 'SOLUSDT') fetch4hCount += 1;
          return unclosed4h;
        }
        return impulse1h;
      },
      getPremiumIndex: async (sym) => ({
        symbol: sym,
        markPrice: 104.55,
        indexPrice: 104.54,
        fundingRate8h: 0.0001,
        nextFundingTimeMs: barOpenMs + MS_1H + 8 * MS_1H,
      }),
    });

    // 故意放一个 2 秒慢 alert，验证不会阻塞 scanMultiStrategyBar 返回
    const startedMs = Date.now();
    const outcomes = await scanMultiStrategyBar(
      {
        config,
        db: fx.db,
        broker: customBroker,
        engine,
        guard,
        riskLedger,
        state,
        filters,
        symbols,
        log: (l) => fx.logs.push(l),
        alert: async () => {
          await new Promise<void>((r) => {
            const t = setTimeout(r, 2000);
            t.unref();
          });
        },
        archetypeRegistry: new Map<string, LiveSymbolStrategyState>(),
      },
      barOpenMs,
    );
    const elapsedMs = Date.now() - startedMs;

    assert.equal(outcomes.filter((o) => o.outcome === 'EXECUTED').length, 2, '2 个并发信号应均成功执行');
    assert.ok(elapsedMs < 1500, `alert 必须异步不阻塞下单循环，实测耗时 ${elapsedMs}ms`);
    assert.equal(refreshCount, 1, '多候选成交后 refreshExchange 应合并为 1 次调用');

    // 验证 EXECUTION_FINISHED 中包含完整 TCA 字段
    const events = listEngineEvents(fx.db, { limit: 30 }).filter((e) => e.kind === 'EXECUTION_FINISHED');
    assert.equal(events.length, 2);
    const detail = JSON.parse(events[0]!.detail_json ?? '{}') as {
      tca?: {
        barCloseMs: number;
        scanStartedAtMs: number;
        submitAtMs: number;
        signalToSubmitLagMs: number;
        scanToSubmitLagMs: number;
        markAtSignal: number;
        markAtSubmit: number;
        avgFillPrice: number;
        signalToFillSlippageBps: number;
        isFundingSettlementHour: boolean;
      };
    };
    assert.ok(detail.tca, 'EXECUTION_FINISHED 必须包含 tca 埋点');
    assert.equal(detail.tca.barCloseMs, barCloseMs);
    assert.equal(detail.tca.markAtSignal, 104.5);
    assert.equal(detail.tca.markAtSubmit, 104.55);
    assert.equal(detail.tca.isFundingSettlementHour, Math.floor(barCloseMs / MS_1H) % 8 === 0);
    assert.equal(typeof detail.tca.signalToFillSlippageBps, 'number');

    // 验证未闭合的 4h K 线未污染缓存：同 4h 桶再次扫描必须重新拉取 4h K 线，而不是复用陈旧缓存
    const prevFetch4h = fetch4hCount;
    await scanMultiStrategyBar(
      {
        config,
        db: fx.db,
        broker: customBroker,
        engine,
        guard,
        riskLedger,
        state,
        filters,
        symbols,
        log: (l) => fx.logs.push(l),
        alert: async () => {},
        archetypeRegistry: new Map<string, LiveSymbolStrategyState>(),
      },
      barOpenMs,
    );
    assert.equal(fetch4hCount, prevFetch4h + 1, '未闭合 4h K 线不得写入缓存，下一次扫描必须重拉');
  } finally {
    clearKline4hCache();
    await fx.close();
  }
});
