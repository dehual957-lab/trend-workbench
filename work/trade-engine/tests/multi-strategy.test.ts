import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { LiveConfigFileSchema, loadConfig } from '../src/config.ts';
import { RiskLedger } from '../src/risk/guard.ts';
import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import * as ledger from '../src/db/ledger.ts';
import {
  computeLiveStrategyAttribution,
  readStrategyOverrides,
  writeStrategyOverrides,
} from '../src/db/strategy-store.ts';
import {
  applyDailyReviewDecision,
  buildDailyArchetypeReview,
  listDailyArchetypeReviews,
  saveDailyArchetypeReview,
} from '../src/strategy/daily-review.ts';
import type { LiveSymbolStrategyState } from '../src/strategy/multi-strategy-runner.ts';
import {
  bannedStrategiesForArchetype,
  BASELINE_CALIBRATED_DATE,
  classifyCoinArchetypeFrom4h,
  computeMacroMarketRegime,
  recommendedStrategiesForArchetype,
  resolveStrategiesForSymbol,
  STRATEGY_PRESETS,
} from '../src/strategy/archetype.ts';
import { evaluateImpulseF1Position, evaluateImpulseF1Signal } from '../src/strategy/impulse-f1.ts';
import { evaluateChanPullbackP1Signal } from '../src/strategy/chan-pullback-p1.ts';
import { evaluateChanMtfC4Signal } from '../src/strategy/chan-mtf-c4.ts';
import type { Kline } from '../src/brokers/types.ts';

function makeSyntheticKlines(count: number, startSec: number, stepSec: number, basePrice = 100): Kline[] {
  const out: Kline[] = [];
  let price = basePrice;
  for (let i = 0; i < count; i++) {
    const open = price;
    const delta = Math.sin(i * 0.25) * 0.6;
    const close = Math.max(1, open + delta);
    const high = Math.max(open, close) + 0.5;
    const low = Math.min(open, close) - 0.5;
    out.push({
      time: startSec + i * stepSec,
      open,
      high,
      low,
      close,
      volume: 1000,
      takerBuyVolume: 520,
      closed: true,
    });
    price = close;
  }
  return out;
}

describe('multi-strategy archetype routing & plugins', () => {
  it('validates config/ai-live-m3-multi.json strictly (16 coins, 1x isolated, 3 slots, M2_TRIPLE 0.5% launch)', () => {
    const cfgPath = path.resolve(import.meta.dirname, '..', 'config', 'ai-live-m3-multi.json');
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const parsed = LiveConfigFileSchema.parse(raw);
    assert.equal(parsed.strategy, 'multi_strategy');
    assert.equal(parsed.leverage, 1);
    assert.equal(parsed.marginType, 'ISOLATED');
    assert.equal(parsed.equityCapUsd, 600);
    assert.equal(parsed.riskPerTradePct, 0.005);
    assert.equal(parsed.analysisWindowBars, 600);
    assert.equal(parsed.counterTrendGuard, false);
    assert.equal(parsed.staleGuard.closeDelayToleranceMs, 25000);
    assert.equal(parsed.maxConcurrentPositions, 3);
    assert.equal(parsed.multiStrategy.preset, 'M2_TRIPLE');
    assert.equal(parsed.multiStrategy.maxSameDirectionPositions, 2);
    assert.equal(parsed.symbols.length, 16);
    assert.deepEqual(parsed.multiStrategy.enabledStrategies, [
      'chan_trend_c1_4h',
      'chan_pullback_p1_4h',
      'chan_mtf_c4_1h',
    ]);
  });

  it('enforces empirical coin-archetype routing (D-type BNB -> P1 only; C-type PEPE -> C4+C1+F1)', () => {
    const allEnabled = STRATEGY_PRESETS.M3_QUAD.enabledStrategies;

    const bnbArch = classifyCoinArchetypeFrom4h('BNBUSDT', []);
    assert.equal(bnbArch.archetype, 'D_MEAN_REVERT');
    const bnbRouted = resolveStrategiesForSymbol({
      symbol: 'BNBUSDT',
      archetype: bnbArch.archetype,
      enabledStrategies: allEnabled,
      routingMode: 'ARCHETYPE_AUTO',
    });
    assert.deepEqual(
      bnbRouted.map((a) => a.strategyId),
      ['chan_pullback_p1_4h'],
    );
    assert.ok(bannedStrategiesForArchetype('D_MEAN_REVERT').includes('impulse_f1_1h'));

    const pepeArch = classifyCoinArchetypeFrom4h('1000PEPEUSDT', []);
    assert.equal(pepeArch.archetype, 'C_HIGHVOL_BETA');
    const pepeRouted = resolveStrategiesForSymbol({
      symbol: '1000PEPEUSDT',
      archetype: pepeArch.archetype,
      enabledStrategies: allEnabled,
      routingMode: 'ARCHETYPE_AUTO',
    });
    assert.deepEqual(
      pepeRouted.map((a) => a.strategyId),
      ['chan_mtf_c4_1h', 'chan_trend_c1_4h', 'impulse_f1_1h'],
    );
    assert.ok(bannedStrategiesForArchetype('C_HIGHVOL_BETA').includes('chan_pullback_p1_4h'));

    // Manual matrix overrides archetype restriction when explicitly chosen
    const bnbManual = resolveStrategiesForSymbol({
      symbol: 'BNBUSDT',
      archetype: 'D_MEAN_REVERT',
      enabledStrategies: ['chan_trend_c1_4h', 'chan_pullback_p1_4h'],
      routingMode: 'MANUAL_MATRIX',
    });
    assert.equal(bnbManual.length, 2);
    assert.equal(recommendedStrategiesForArchetype('A_MAJOR_TREND')[0], 'chan_pullback_p1_4h');
  });

  it('evaluates F1 impulse entry and 16h time stop accurately', () => {
    const startSec = 1_700_000_000;
    const bars = makeSyntheticKlines(70, startSec, 3600, 100);
    // Replace final bar with a huge bullish impulse bar (|body| >> 2.2 ATR)
    const last = bars[bars.length - 1]!;
    last.open = 100;
    last.close = 106;
    last.high = 106.5;
    last.low = 99.8;

    const sig = evaluateImpulseF1Signal({
      symbol: 'SOLUSDT',
      closedBarTimeMs: last.time * 1000,
      candles1h: bars,
      referencePrice: 106,
    });
    assert.equal(sig.hasSignal, true);
    if (sig.hasSignal) {
      assert.equal(sig.direction, 'LONG');
      assert.ok(sig.stopLoss < sig.entryMid);
      assert.equal(sig.maxHoldMs, 16 * 3_600_000);
    }

    const entryMs = 1_700_000_000_000;
    const hold = evaluateImpulseF1Position({ entryTimeMs: entryMs, nowMs: entryMs + 10 * 3_600_000 });
    assert.equal(hold.action, 'HOLD');
    const exit = evaluateImpulseF1Position({ entryTimeMs: entryMs, nowMs: entryMs + 16 * 3_600_000 });
    assert.equal(exit.action, 'EXIT_MARKET');
    assert.equal(exit.exitReason, 'TIME_STOP_16H');
  });

  it('handles insufficient bars cleanly for P1 and C4 plugins', () => {
    const shortBars = makeSyntheticKlines(20, 1_700_000_000, 14_400);
    const p1 = evaluateChanPullbackP1Signal({
      symbol: 'BNBUSDT',
      closedBarTimeMs: shortBars[shortBars.length - 1]!.time * 1000,
      candles4h: shortBars,
      referencePrice: 100,
    });
    assert.equal(p1.hasSignal, false);
    if (!p1.hasSignal) assert.equal(p1.reason, 'INSUFFICIENT_BARS');

    const c4 = evaluateChanMtfC4Signal({
      symbol: 'SUIUSDT',
      closedBarTimeMs: shortBars[shortBars.length - 1]!.time * 1000,
      candles1h: shortBars,
      candles4h: shortBars,
      referencePrice: 100,
    });
    assert.equal(c4.hasSignal, false);
    if (!c4.hasSignal) assert.equal(c4.reason, 'INSUFFICIENT_BARS');
  });

  it('persists runtime strategy overrides and aggregates live per-strategy attribution', () => {
    const db = openDatabase({ filePath: ':memory:' });
    migrate(db);
    assert.equal(readStrategyOverrides(db), null);

    writeStrategyOverrides(db, {
      preset: 'M2_TRIPLE',
      routingMode: 'ARCHETYPE_AUTO',
      enabledStrategies: ['chan_trend_c1_4h', 'chan_pullback_p1_4h', 'chan_mtf_c4_1h'],
      symbolOverrides: { TRXUSDT: { enabled: false } },
      nowMs: 1_700_000_000_000,
    });
    const loaded = readStrategyOverrides(db);
    assert.ok(loaded);
    assert.equal(loaded.preset, 'M2_TRIPLE');
    assert.equal(loaded.enabledStrategies.length, 3);
    assert.equal(loaded.symbolOverrides.TRXUSDT?.enabled, false);

    // Seed two closed intents across C1 and F1 and verify exact slippage & PnL attribution
    const dec1 = ledger.insertDecision(db, {
      symbol: 'SOLUSDT',
      timeframe: '4h',
      closedBarTimeMs: 1_700_000_000_000,
      modelId: 'strategy:chan_trend_c1_4h',
      promptVersion: 'v1',
      latencyMs: 0,
      planDirection: 'LONG',
      planEntryMid: 100,
      planStopLoss: 96,
      planTp1: 112,
      inputSnapshotJson: '{}',
      aiAction: 'LONG',
      finalGateStatus: 'EXECUTED',
      strategyId: 'chan_trend_c1_4h',
      coinArchetype: 'B_TREND_ALT',
      createdAtMs: 1_700_000_001_000,
    });
    const intent1 = ledger.insertIntent(db, {
      decisionId: dec1.id,
      mode: 'LIVE',
      clientOrderId: 'tw_SOLUSDT_1700000000_L',
      symbol: 'SOLUSDT',
      side: 'BUY',
      plannedEntry: 100,
      plannedQty: 1,
      plannedStop: 96,
      plannedTp1: 112,
      riskUsd: 4,
      strategyId: 'chan_trend_c1_4h',
      coinArchetype: 'B_TREND_ALT',
      state: 'CLOSED',
      nowMs: 1_700_000_002_000,
    });
    ledger.updateIntent(
      db,
      intent1!,
      { avgEntryPrice: 100.05, realizedPnlUsd: 3.5, realizedFeeUsd: 0.1, realizedFundingUsd: 0.02 },
      1_700_010_000_000,
    );

    const perf = computeLiveStrategyAttribution(db);
    assert.equal(perf.chan_trend_c1_4h?.closedTrades, 1);
    assert.equal(perf.chan_trend_c1_4h?.winRatePct, 100);
    assert.equal(perf.chan_trend_c1_4h?.realizedPnlUsd, 3.5);
    assert.equal(perf.chan_trend_c1_4h?.avgEntrySlippageBps, 5);
    assert.equal(perf.impulse_f1_1h?.closedTrades, 0);
    db.close();
  });

  it('enforces virtual equityCapUsd budget accounting & 20% drawdown kill-switch even with cash cushion', () => {
    const db = openDatabase({ filePath: ':memory:' });
    migrate(db);
    const rl = new RiskLedger(db, {
      initialEquityUsd: 600,
      maxDailyLossPct: 0.05,
      maxTotalDrawdownPct: 0.2,
      maxConsecutiveLosses: 3,
      cooldownHours: 24,
    });
    const t0 = Date.UTC(2026, 11, 1, 9, 0, 0);
    rl.ensureDay(t0, 600);

    // Wallet has $1,718.62 (excess $1,118.62 cash cushion) while active cap is $600
    const baseOk = rl.assertBaseline(
      { walletBalanceUsd: 1718.62, totalEquityUsd: 1718.62, unrealizedPnlUsd: 0 },
      'LIVE',
      { equityCapUsd: 600 },
    );
    assert.equal(baseOk.ok, true);
    assert.equal(rl.effectiveEquityUsd(1718.62, 0, 600), 600);

    // Losing $120 inside the $600 budget MUST trip 20% global kill-switch even while wallet is $1,598.62
    const postLossEq = rl.effectiveEquityUsd(1598.62, 0, 600, -120);
    assert.equal(postLossEq, 480);
    const afterLoss = rl.recordClosedTrade({ pnlUsd: -120, equityUsd: postLossEq, reason: 'STOP_LOSS' }, t0 + 60_000);
    assert.equal(afterLoss.global_killed, 1);
    assert.equal(afterLoss.trip_reason, 'MAX_TOTAL_DRAWDOWN');

    // Wallet below remaining budget fails baseline & clamps effective equity
    const baseLow = rl.assertBaseline(
      { walletBalanceUsd: 300, totalEquityUsd: 300, unrealizedPnlUsd: 0 },
      'LIVE',
      { equityCapUsd: 600 },
    );
    assert.equal(baseLow.ok, false);
    assert.equal(rl.effectiveEquityUsd(300, 0, 600), 300);
    db.close();
  });

  it('uses 180d persistent ATR/Beta for drift detection and separates 60d macro VR12', () => {
    // High-volatility synthetic 4h bars (>3.2% ATR) on a B-type coin (UNIUSDT) -> triggers C-tier drift warning
    const startSec = 1_700_000_000;
    const highVolBars: Kline[] = [];
    let p = 10;
    for (let i = 0; i < 400; i++) {
      const open = p;
      const close = i % 2 === 0 ? open * 1.03 : open / 1.03; // oscillating -> low VR12, high ATR (~3.5%)
      highVolBars.push({
        time: startSec + i * 14_400,
        open,
        high: Math.max(open, close) * 1.01,
        low: Math.min(open, close) * 0.99,
        close,
        volume: 1000,
        takerBuyVolume: 500,
        closed: true,
      });
      p = close;
    }
    const nowMs = Date.UTC(2026, 11, 1, 9, 45, 0);
    const m = classifyCoinArchetypeFrom4h('UNIUSDT', highVolBars, undefined, nowMs);
    assert.equal(m.archetype, 'B_TREND_ALT');
    assert.equal(m.baselineCalibratedDate, BASELINE_CALIBRATED_DATE);
    assert.equal(m.evaluatedAtMs, nowMs);
    assert.equal(m.rollingSuggestedArchetype, 'C_HIGHVOL_BETA');
    assert.equal(m.driftDetected, true);
    assert.ok(m.driftNoteZh?.includes('C类高波区'));

    // Unknown coin with oscillating 60d VR12 but high ATR should NOT be misclassified as D_MEAN_REVERT
    const unknown = classifyCoinArchetypeFrom4h('NEWCOINUSDT', highVolBars, undefined, nowMs);
    assert.equal(unknown.archetype, 'C_HIGHVOL_BETA');

    // Macro regime aggregates 60d VR12 across coins into MACRO_CHOP cleanly
    const macro = computeMacroMarketRegime([{ metrics: m }, { metrics: m }, { metrics: m }]);
    assert.equal(macro.regime, 'MACRO_CHOP');
    assert.equal(macro.asOfMs, nowMs);
    assert.equal(macro.sampleCoins, 3);
  });

  it('tracks multi-day drift streaks in daily reviews and persists operator accept/maintain decisions', () => {
    const db = openDatabase({ filePath: ':memory:' });
    migrate(db);
    const cfgPath = path.resolve(import.meta.dirname, '..', 'config', 'ai-live-m3-multi.json');
    const config = loadConfig({
      configPath: cfgPath,
      env: {
        TRADE_ENGINE_MODE: 'PAPER',
        BINANCE_BASE_URL: 'https://testnet.binancefuture.com',
        LIVE_TRADING_CONFIRM: '',
      },
    });
    const startSec = 1_700_000_000;
    const highVolBars: Kline[] = [];
    let p = 10;
    for (let i = 0; i < 400; i++) {
      const open = p;
      const close = i % 2 === 0 ? open * 1.03 : open / 1.03;
      highVolBars.push({
        time: startSec + i * 14_400,
        open,
        high: Math.max(open, close) * 1.01,
        low: Math.min(open, close) * 0.99,
        close,
        volume: 1000,
        takerBuyVolume: 500,
        closed: true,
      });
      p = close;
    }

    const reg = new Map<string, LiveSymbolStrategyState>();
    const day1Ms = Date.UTC(2026, 11, 1, 0, 5, 0);
    const uniMetrics = classifyCoinArchetypeFrom4h('UNIUSDT', highVolBars, undefined, day1Ms);
    reg.set('UNIUSDT', {
      symbol: 'UNIUSDT',
      enabled: true,
      archetype: 'B_TREND_ALT',
      archetypeLabelZh: 'B类 · 核心趋势山寨',
      archetypeLabelEn: 'B · Trend Alt',
      metrics: uniMetrics,
      recommendedStrategies: recommendedStrategiesForArchetype('B_TREND_ALT'),
      bannedStrategies: [],
      activeStrategies: resolveStrategiesForSymbol({
        symbol: 'UNIUSDT',
        archetype: 'B_TREND_ALT',
        enabledStrategies: STRATEGY_PRESETS.M3_QUAD.enabledStrategies,
        routingMode: 'ARCHETYPE_AUTO',
      }),
      lastEvaluatedAtMs: day1Ms,
    });

    // Day 1 -> WATCH_DRIFT (1/14)
    const d1 = buildDailyArchetypeReview({ db, config, registry: reg, triggerSource: 'SCHEDULED_DAILY', nowMs: day1Ms });
    saveDailyArchetypeReview(db, d1);
    const uniD1 = d1.items.find((x) => x.symbol === 'UNIUSDT')!;
    assert.equal(uniD1.decision, 'WATCH_DRIFT');
    assert.equal(uniD1.driftStreakDays, 1);
    assert.ok(uniD1.proposedStrategies?.includes('chan_mtf_c4_1h'));
    assert.ok(!uniD1.proposedStrategies?.includes('chan_pullback_p1_4h'));

    // Simulate Day 13 streak in DB -> Day 14 flips to RECOMMEND_CHANGE (14/14)
    const d13 = structuredClone(d1);
    d13.reviewDateUtc = '2026-12-13';
    d13.items.find((x) => x.symbol === 'UNIUSDT')!.driftStreakDays = 13;
    saveDailyArchetypeReview(db, d13);

    const day14Ms = Date.UTC(2026, 11, 14, 0, 5, 0);
    const d14 = buildDailyArchetypeReview({ db, config, registry: reg, triggerSource: 'SCHEDULED_DAILY', nowMs: day14Ms });
    saveDailyArchetypeReview(db, d14);
    const uniD14 = d14.items.find((x) => x.symbol === 'UNIUSDT')!;
    assert.equal(uniD14.decision, 'RECOMMEND_CHANGE');
    assert.equal(uniD14.driftStreakDays, 14);
    assert.equal(d14.recommendCount, 1);

    // Operator accepts change -> writes override & updates review row cleanly
    const accepted = applyDailyReviewDecision({
      db,
      config,
      registry: reg,
      reviewDateUtc: '2026-12-14',
      symbol: 'UNIUSDT',
      decisionAction: 'ACCEPT_CHANGE',
      nowMs: day14Ms + 60_000,
    });
    const uniAfter = accepted.items.find((x) => x.symbol === 'UNIUSDT')!;
    assert.equal(uniAfter.decision, 'ACCEPTED_CHANGE');
    const storedOverrides = readStrategyOverrides(db);
    assert.deepEqual(storedOverrides?.symbolOverrides.UNIUSDT?.strategies, uniD14.proposedStrategies);
    assert.equal(listDailyArchetypeReviews(db, 10).length, 3);
    db.close();
  });

  it('preserves C_HIGHVOL_BETA C4 > C1 priority & archetype weights even when catalog defaults are passed', () => {
    const cfgPath = path.resolve(import.meta.dirname, '..', 'config', 'ai-live-m3-multi.json');
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const parsed = LiveConfigFileSchema.parse(raw);
    assert.deepEqual(parsed.multiStrategy.strategyBudgets, {});

    // Even if a config passes catalog base defaults, ARCHETYPE_AUTO preserves C4(34) > C1(32) on C_HIGHVOL_BETA
    const routedC = resolveStrategiesForSymbol({
      symbol: '1000PEPEUSDT',
      archetype: 'C_HIGHVOL_BETA',
      enabledStrategies: parsed.multiStrategy.enabledStrategies,
      routingMode: 'ARCHETYPE_AUTO',
      customBudgets: {
        chan_trend_c1_4h: { riskWeight: 1.0, priority: 32 },
        chan_mtf_c4_1h: { riskWeight: 0.85, priority: 28 },
      },
    });
    assert.equal(routedC[0]!.strategyId, 'chan_mtf_c4_1h');
    assert.equal(routedC[0]!.priority, 34);
    assert.equal(routedC[0]!.riskWeight, 0.9);
    assert.equal(routedC[1]!.strategyId, 'chan_trend_c1_4h');
    assert.equal(routedC[1]!.priority, 32);

    // Explicit non-default override still works
    const routedOverride = resolveStrategiesForSymbol({
      symbol: '1000PEPEUSDT',
      archetype: 'C_HIGHVOL_BETA',
      enabledStrategies: parsed.multiStrategy.enabledStrategies,
      routingMode: 'ARCHETYPE_AUTO',
      customBudgets: {
        chan_mtf_c4_1h: { riskWeight: 0.5, priority: 20 },
      },
    });
    assert.equal(routedOverride[0]!.strategyId, 'chan_trend_c1_4h');
    assert.equal(routedOverride.find((x) => x.strategyId === 'chan_mtf_c4_1h')!.priority, 20);
  });
});
