import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { LiveConfigFileSchema } from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import * as ledger from '../src/db/ledger.ts';
import {
  computeLiveStrategyAttribution,
  readStrategyOverrides,
  writeStrategyOverrides,
} from '../src/db/strategy-store.ts';
import {
  bannedStrategiesForArchetype,
  classifyCoinArchetypeFrom4h,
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
  it('validates config/ai-live-m3-multi.json strictly (16 coins, 1x isolated, 3 slots)', () => {
    const cfgPath = path.resolve(import.meta.dirname, '..', 'config', 'ai-live-m3-multi.json');
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const parsed = LiveConfigFileSchema.parse(raw);
    assert.equal(parsed.strategy, 'multi_strategy');
    assert.equal(parsed.leverage, 1);
    assert.equal(parsed.marginType, 'ISOLATED');
    assert.equal(parsed.maxConcurrentPositions, 3);
    assert.equal(parsed.multiStrategy.maxSameDirectionPositions, 2);
    assert.equal(parsed.symbols.length, 16);
    assert.deepEqual(parsed.multiStrategy.enabledStrategies, [
      'chan_trend_c1_4h',
      'chan_pullback_p1_4h',
      'chan_mtf_c4_1h',
      'impulse_f1_1h',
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
});
