import assert from 'node:assert/strict';
import test from 'node:test';

import { getIntent, insertDecision, ordersForIntent } from '../src/db/ledger.ts';
import { ExecutionEngine } from '../src/execution/engine.ts';
import { Reconciler } from '../src/execution/reconciler.ts';
import { applyProtectiveStopUpdate } from '../src/execution/trailing-stop.ts';
import { EXECUTE_REQUEST_BASE, createEngineFixture } from './support/engine-fixture.ts';

function seedDecision(db: Parameters<typeof insertDecision>[0], symbol: string, barMs: number): number {
  return insertDecision(db, {
    traceId: `trace-${symbol}-${barMs}`,
    symbol,
    timeframe: '4h',
    closedBarTimeMs: barMs,
    modelId: 'strategy:chan_trend_c1_4h',
    promptVersion: 'v1',
    latencyMs: 0,
    planDirection: 'LONG',
    planEntryMid: 3500,
    planStopLoss: 3400,
    planTp1: 3800,
    inputSnapshotJson: '{}',
    aiAction: 'LONG',
    aiConfidence: 1,
    aiSizeMultiplier: 1,
    aiTpMode: 'TRAILING_ONLY',
    aiRiskFlagsJson: '[]',
    aiReasoning: 'test',
    finalGateStatus: 'EXECUTED',
    createdAtMs: barMs,
  }).id;
}

test('executePartialTrim + applyProtectiveStopUpdate：50% 锁利减仓、0ms 缩量重挂止损、幂等与多腿结算', async () => {
  const fx = await createEngineFixture();
  try {
    const engine = new ExecutionEngine({ db: fx.db, broker: fx.broker, mode: 'PAPER', sleep: async () => {} });
    const filters = fx.filters.get('ETHUSDT')!;
    const decisionId = seedDecision(fx.db, 'ETHUSDT', 1_740_000_000_000);

    // 0.04 ETH @ ~3500 = ~140 USDT（半仓 0.02 ETH = 70 USDT > 20 USDT minNotional）
    const open = await engine.execute({
      ...EXECUTE_REQUEST_BASE,
      decisionId,
      symbol: 'ETHUSDT',
      direction: 'LONG',
      qty: 0.04,
      stopPrice: 3400,
      tp1: 3800,
      tp2: null,
      tpMode: 'TRAILING_ONLY',
      filters,
      barSec: 1_740_000_000,
    });
    assert.equal(open.status, 'PROTECTED');
    assert.ok(open.intentId);

    const intent = getIntent(fx.db, open.intentId!)!;
    assert.equal(intent.initial_stop, intent.planned_stop);
    assert.equal(Number(intent.divergence_trim_done ?? 0), 0);

    // 1. 执行 50% 锁利减仓
    const trim = await engine.executePartialTrim({
      intentId: intent.id,
      symbol: 'ETHUSDT',
      direction: 'LONG',
      positionQty: 0.04,
      fraction: 0.5,
      markPrice: 3800,
      filters,
      reason: 'stroke_divergence_3r_trim',
    });
    assert.equal(trim.status, 'TRIMMED');
    assert.equal(trim.trimmedQty, 0.02);
    assert.equal(trim.remainingQty, 0.02);

    // 2. 幂等校验：再次调用必须返回 ALREADY_TRIMMED，不能二次减仓
    const secondTrim = await engine.executePartialTrim({
      intentId: intent.id,
      symbol: 'ETHUSDT',
      direction: 'LONG',
      positionQty: 0.02,
      fraction: 0.5,
      markPrice: 3800,
      filters,
    });
    assert.equal(secondTrim.status, 'ALREADY_TRIMMED');

    // 3. 紧接 0ms 缩量并收紧止损至 3430（高于原 3400 且低于仿真标记价 ~3470，剩余 0.02 ETH）
    const refreshed = getIntent(fx.db, intent.id)!;
    const stopUpdate = await applyProtectiveStopUpdate({
      db: fx.db,
      broker: fx.broker,
      intent: refreshed,
      candidateStop: 3430,
      stopDriver: 'POST_TRIM_TRAIL_1_8',
      allowSamePriceResize: true,
      markPrice: 3470,
      positionQty: 0.02,
      filters,
    });
    assert.equal(stopUpdate.status, 'UPDATED');
    assert.equal(stopUpdate.nextStop, 3430);
    assert.equal(stopUpdate.cancelledOldIds.length, 1);

    const afterStopIntent = getIntent(fx.db, intent.id)!;
    assert.equal(afterStopIntent.stop_driver, 'POST_TRIM_TRAIL_1_8');
    assert.equal(Number(afterStopIntent.divergence_trim_done), 1);

    // 4. 对账器应 100% CLEAN（无 qtyMismatch、无孤儿单）
    const reconciler = new Reconciler({ db: fx.db, broker: fx.broker, engine, initialFilters: fx.filters });
    const report = await reconciler.runCycle('periodic');
    assert.equal(report.clean, true);
    assert.equal(report.blocking, 0);

    // 5. 平掉剩余 0.02 ETH（模拟半通道退出），检查账本已平仓且订单映射包含 ENTRY + TP1 + STOP_LOSS + EMERGENCY_CLOSE
    const flattened = await engine.flattenPosition({
      intentId: intent.id,
      symbol: 'ETHUSDT',
      direction: 'LONG',
      qty: 0.02,
      reason: 'DONCHIAN_HALF',
      nowMs: Date.now(),
    });
    assert.equal(flattened, true);
    const closedIntent = getIntent(fx.db, intent.id)!;
    assert.equal(closedIntent.state, 'CLOSED');
    assert.equal(closedIntent.net_filled_qty, 0.04);
    assert.ok(ordersForIntent(fx.db, intent.id).some((o) => o.role === 'TP1' && o.status === 'FILLED'));
  } finally {
    await fx.close();
  }
});

test('executePartialTrim：小额账户半仓低于 minNotional 自动降级为 FALLBACK_TIGHTEN_ONLY 且不发交易所拒单', async () => {
  const fx = await createEngineFixture();
  try {
    const engine = new ExecutionEngine({ db: fx.db, broker: fx.broker, mode: 'PAPER', sleep: async () => {} });
    const ethFilters = fx.filters.get('ETHUSDT')!;
    // 模拟 221U 账户在 BTC 100U 门槛下总名义约 140U -> 半仓 70U < 100U
    const tightFilters = { ...ethFilters, minNotional: 100 };
    const decisionId = seedDecision(fx.db, 'ETHUSDT', 1_740_014_400_000);

    const open = await engine.execute({
      ...EXECUTE_REQUEST_BASE,
      decisionId,
      symbol: 'ETHUSDT',
      direction: 'LONG',
      qty: 0.04,
      stopPrice: 3400,
      tp1: 3800,
      tp2: null,
      tpMode: 'TRAILING_ONLY',
      filters: ethFilters,
      barSec: 1_740_014_400,
    });
    assert.equal(open.status, 'PROTECTED');

    const trim = await engine.executePartialTrim({
      intentId: open.intentId!,
      symbol: 'ETHUSDT',
      direction: 'LONG',
      positionQty: 0.04,
      fraction: 0.5,
      markPrice: 3600,
      filters: tightFilters,
    });
    assert.equal(trim.status, 'FALLBACK_TIGHTEN_ONLY');
    assert.equal(trim.trimmedQty, 0);
    assert.equal(trim.remainingQty, 0.04);

    // 降级后 divergence_trim_done 置 1，不再重复触发
    const updated = getIntent(fx.db, open.intentId!)!;
    assert.equal(Number(updated.divergence_trim_done), 1);
    const tp1Orders = ordersForIntent(fx.db, open.intentId!).filter((o) => o.role === 'TP1');
    assert.equal(tp1Orders.length, 0);
  } finally {
    await fx.close();
  }
});

test('Reconciler：减仓后若进程崩溃留下超量止损单，对账器自动 0ms 缩量重挂并撤销旧止损', async () => {
  const fx = await createEngineFixture();
  try {
    const engine = new ExecutionEngine({ db: fx.db, broker: fx.broker, mode: 'PAPER', sleep: async () => {} });
    const filters = fx.filters.get('ETHUSDT')!;
    const decisionId = seedDecision(fx.db, 'ETHUSDT', 1_740_028_800_000);

    const open = await engine.execute({
      ...EXECUTE_REQUEST_BASE,
      decisionId,
      symbol: 'ETHUSDT',
      direction: 'LONG',
      qty: 0.04,
      stopPrice: 3400,
      tp1: 3800,
      tp2: null,
      tpMode: 'TRAILING_ONLY',
      filters,
      barSec: 1_740_028_800,
    });
    assert.equal(open.status, 'PROTECTED');

    // 模拟只完成 50% 减仓但进程崩溃（未执行 applyProtectiveStopUpdate），此时交易所持仓 0.02 但旧止损仍为 0.04
    const trim = await engine.executePartialTrim({
      intentId: open.intentId!,
      symbol: 'ETHUSDT',
      direction: 'LONG',
      positionQty: 0.04,
      fraction: 0.5,
      markPrice: 3800,
      filters,
    });
    assert.equal(trim.status, 'TRIMMED');

    const reconciler = new Reconciler({ db: fx.db, broker: fx.broker, engine, initialFilters: fx.filters });
    const report1 = await reconciler.runCycle('startup');
    assert.equal(report1.blocking, 0);

    // 校验交易所活跃止损已自动缩量至 0.02 且只剩 1 张活跃止损单
    const activeStops = (await fx.broker.getOpenOrders('ETHUSDT')).filter((o) => o.type === 'STOP_MARKET');
    assert.equal(activeStops.length, 1);
    assert.equal(activeStops[0]!.origQty, 0.02);

    // 再跑一轮对账必须完全 CLEAN
    const report2 = await reconciler.runCycle('periodic');
    assert.equal(report2.clean, true);
  } finally {
    await fx.close();
  }
});
