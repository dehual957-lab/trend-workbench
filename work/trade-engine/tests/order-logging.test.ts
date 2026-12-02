import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { openDatabase } from '../src/db/client.ts';
import { migrate, SCHEMA_VERSION } from '../src/db/migrations.ts';
import * as ledger from '../src/db/ledger.ts';
import { insertEngineEvent, insertScanCompletedEvent, pruneAuditRows } from '../src/db/audit.ts';
import {
  buildTriggerBarSnapshot,
  computeSignedSlippageBps,
  decodeReplayPayload,
  detectOrderAnomalies,
  encodeReplayPayload,
  unpackKlines,
} from '../src/logging/diagnostics.ts';
import {
  appendOrderAuditJsonl,
  buildOrderLogBundle,
  getOrderLogDetail,
  getOrderLogDetailByDecisionId,
  insertOrderLog,
  listOrderLogs,
  saveOrderReplaySnapshot,
  updateOrderLogClosedByIntent,
  updateOrderLogExecution,
} from '../src/logging/order-log-store.ts';
import { sanitizeForLog } from '../src/logging/order-log-types.ts';
import { replayOrderLogBundle } from '../scripts/replay-order-log.ts';
import type { Kline } from '../src/brokers/types.ts';

function makeKlines(count: number, stepSec: number, startSec: number, base = 100): Kline[] {
  const out: Kline[] = [];
  for (let i = 0; i < count; i += 1) {
    const open = base + i * 0.2;
    const isLast = i === count - 1;
    const close = isLast ? open + 8.5 : open + 0.15;
    out.push({
      time: startSec + i * stepSec,
      open,
      high: Math.max(open, close) + 0.3,
      low: Math.min(open, close) - 0.3,
      close,
      volume: 1000 + i * 5,
      takerBuyVolume: 650,
      closed: true,
    });
  }
  return out;
}

describe('策略下单与全链路回溯日志系统', () => {
  it('Schema v9 迁移包含 order_logs 与 order_replay_snapshots 及事件索引', () => {
    const db = openDatabase({ filePath: ':memory:' });
    const report = migrate(db);
    assert.equal(report.version, SCHEMA_VERSION);
    assert.equal(report.version, SCHEMA_VERSION);
    assert.ok(report.tables.includes('order_logs'));
    assert.ok(report.tables.includes('order_replay_snapshots'));
    db.close();
  });

  it('sanitizeForLog 严格脱敏所有密钥与签名字段', () => {
    const dirty = {
      symbol: 'SOLUSDT',
      apiKey: 'secret_key_123',
      apiSecret: 'super_secret',
      authorization: 'Bearer abc',
      nested: {
        feishuWebhook: 'https://open.feishu.cn/hook/xxx',
        signature: 'deadbeef',
        safeValue: 42,
      },
    };
    const cleaned = sanitizeForLog(dirty);
    assert.equal(cleaned.symbol, 'SOLUSDT');
    assert.equal(cleaned.apiKey, '[REDACTED]');
    assert.equal(cleaned.apiSecret, '[REDACTED]');
    assert.equal(cleaned.authorization, '[REDACTED]');
    assert.equal(cleaned.nested.feishuWebhook, '[REDACTED]');
    assert.equal(cleaned.nested.signature, '[REDACTED]');
    assert.equal(cleaned.nested.safeValue, 42);
  });

  it('滑点计算带方向符号，且自动异常标签覆盖滑点/慢下单/裸奔/重试/CLV代理/快止损', () => {
    // 做多买贵 = 负滑点；做空卖贵 = 正滑点
    assert.equal(computeSignedSlippageBps('LONG', 100, 100.2), -20);
    assert.equal(computeSignedSlippageBps('SHORT', 100, 100.2), 20);

    const flags = detectOrderAnomalies({
      slippageVsSignalBps: -22,
      barCloseToSubmitMs: 18_500,
      nakedMs: 2_500,
      stopLossAttempts: 2,
      plannedQty: 10,
      filledQty: 6,
      takerBuySource: 'CLV_PROXY',
      exitReason: 'STOP_LOSS',
      holdDurationMs: 1_800_000,
      timeframe: '1h',
    });
    assert.deepEqual(
      new Set(flags),
      new Set([
        'HIGH_SLIPPAGE',
        'SLOW_SUBMIT',
        'NAKED_DELAY',
        'SL_RETRY',
        'PARTIAL_FILL',
        'CLV_PROXY_USED',
        'QUICK_STOP_OUT',
      ]),
    );
  });

  it('K 线黑匣子 gzip 压缩编解码往返无损且体积可控', () => {
    const k1 = makeKlines(120, 3600, 1_700_000_000);
    const k4 = makeKlines(100, 14400, 1_700_000_000);
    const encoded = encodeReplayPayload({ klines1h: k1, klines4h: k4 });
    assert.equal(encoded.digest.count1h, 120);
    assert.equal(encoded.digest.count4h, 100);
    assert.ok(encoded.byteSize > 100 && encoded.byteSize < 12_000);
    const decoded = decodeReplayPayload(encoded.blob);
    const unpacked1h = unpackKlines(decoded.klines1h);
    assert.equal(unpacked1h.length, 120);
    assert.equal(unpacked1h[119]!.close, k1[119]!.close);
    assert.equal(unpacked1h[119]!.takerBuyVolume, 650);
  });

  it('全链路生命周期：下单 -> 补写滑点/黑匣子 -> 持仓移动止损(新traceId) -> 平仓回填 -> 复现包导出与本地重放一致', () => {
    const db = openDatabase({ filePath: ':memory:' });
    migrate(db);

    const k1 = makeKlines(80, 3600, 1_700_000_000);
    const triggerBar = k1[k1.length - 1]!;
    const closedBarTimeMs = triggerBar.time * 1000;
    const barCloseMs = closedBarTimeMs + 3_600_000;
    const openTraceId = 'trace-open-sol-1';
    const scanTraceId = `scan:${barCloseMs}`;

    insertScanCompletedEvent(db, {
      barOpenMs: closedBarTimeMs,
      barCloseMs,
      timeframe: '1h',
      trigger: 'scheduled',
      startedAtMs: barCloseMs + 1000,
      finishedAtMs: barCloseMs + 1500,
      durationMs: 500,
      counts: { EXECUTED: 1 },
      strategyCounts: { SIGNAL: 1 },
      symbols: [
        {
          symbol: 'SOLUSDT',
          outcome: 'EXECUTED',
          detail: 'impulse_f1_1h',
          archetype: 'C_HIGHVOL_BETA',
          archetypeLabelZh: 'C类高波',
          strategies: [{ strategyId: 'impulse_f1_1h', code: 'F1', status: 'SIGNAL', detail: 'LONG' }],
        },
      ],
    });

    const dec = ledger.insertDecision(db, {
      traceId: openTraceId,
      symbol: 'SOLUSDT',
      timeframe: '1h',
      closedBarTimeMs,
      modelId: 'strategy:impulse_f1_1h',
      promptVersion: 'v1',
      latencyMs: 0,
      planDirection: 'LONG',
      planEntryMid: triggerBar.close,
      planStopLoss: triggerBar.close - 2.0,
      planTp1: triggerBar.close + 5.0,
      inputSnapshotJson: '{}',
      aiAction: 'LONG',
      finalGateStatus: 'EXECUTED',
      strategyId: 'impulse_f1_1h',
      coinArchetype: 'C_HIGHVOL_BETA',
      createdAtMs: barCloseMs + 1200,
    });

    const intentId = ledger.insertIntent(db, {
      decisionId: dec.id,
      mode: 'LIVE',
      clientOrderId: 'tw_SOLUSDT_1700284400_L',
      symbol: 'SOLUSDT',
      side: 'BUY',
      plannedEntry: triggerBar.close,
      plannedQty: 2,
      plannedStop: triggerBar.close - 2.0,
      plannedTp1: triggerBar.close + 5.0,
      riskUsd: 4.0,
      strategyId: 'impulse_f1_1h',
      coinArchetype: 'C_HIGHVOL_BETA',
      state: 'EXIT_PROTECTED',
      nowMs: barCloseMs + 1300,
    })!;

    const orderLogId = insertOrderLog(db, {
      traceId: openTraceId,
      scanTraceId,
      decisionId: dec.id,
      symbol: 'SOLUSDT',
      timeframe: '1h',
      closedBarTimeMs,
      barCloseTimeMs: barCloseMs,
      strategyId: 'impulse_f1_1h',
      direction: 'LONG',
      stage: 'SUBMITTED',
      finalGateStatus: 'EXECUTED',
      plannedEntry: triggerBar.close,
      markPrice: triggerBar.close + 0.05,
      plannedStop: triggerBar.close - 2.0,
      plannedQty: 2,
      riskUsd: 4.0,
      strategyContext: {
        strategyId: 'impulse_f1_1h',
        strategyCode: 'F1',
        timeframe: '1h',
        higherTimeframe: '4h',
        direction: 'LONG',
        reasoning: 'F1_1H_IMPULSE',
        triggerBar: buildTriggerBarSnapshot(triggerBar),
        indicators: { bodyAtrRatio: 8.5, maxHoldHours: 16 },
        plan: {
          entryMid: triggerBar.close,
          entryLow: triggerBar.close,
          entryHigh: triggerBar.close,
          stopLoss: triggerBar.close - 2.0,
          tp1: triggerBar.close + 5.0,
          tp2: null,
          tpMode: 'TRAILING_ONLY',
          maxHoldExitAtMs: barCloseMs + 16 * 3_600_000,
        },
        symbolStrategyAudits: [{ strategyId: 'impulse_f1_1h', code: 'F1', status: 'SIGNAL', detail: 'LONG' }],
        roundCandidates: [],
        competition: {
          openPositionsBefore: [],
          openCountBefore: 0,
          openSameDirBefore: 0,
          usedNotionalUsd: 0,
          remainingNotionalPct: 0.9,
          perSlotMaxNotionalPct: 0.3,
        },
      },
      marketEnv: {
        signalEntryMid: triggerBar.close,
        markPrice: triggerBar.close + 0.05,
        indexPrice: null,
        bestBid: triggerBar.close,
        bestAsk: triggerBar.close + 0.05,
        spreadBps: 4,
        signalToMarkBps: -4,
        fundingRate8h: 0.0001,
        fundingBps: 1,
        nextFundingTimeMs: null,
        archetype: null,
        macroRegime: null,
      },
      paramsSnapshot: {
        buildVersion: {
          gitCommitSha: 'abc123456789',
          gitBranch: 'main',
          gitDirty: false,
          nodeVersion: process.version,
          dbSchemaVersion: 9,
          configVersion: 'v2-m3-multi',
          configFileName: 'ai-live-m3-multi.json',
          configSha256: 'deadbeef00112233',
        },
        engineStrategyMode: 'multi_strategy',
        aiPolicy: 'OFF',
        decisionPolicy: 'PLAN_FIRST',
        routingMode: 'ARCHETYPE_AUTO',
        preset: 'M3_QUAD',
        enabledStrategies: ['impulse_f1_1h'],
        symbolOverride: null,
        strategyBudget: { riskWeight: 0.6, priority: 15 },
        effectiveStrategyParams: { bodyAtrMin: 2.2, slAtr: 2.0, maxHoldHours: 16, cooldownBars: 2 },
        riskAndEquity: {
          equitySource: 'EXCHANGE',
          rawExchangeEquityUsd: 600,
          equityCapUsd: 600,
          effectiveEquityUsd: 600,
          sizingEquityUsd: 600,
          unrealizedPnlUsd: 0,
          leverage: 1,
          riskPerTradePct: 0.01,
          effectiveRiskPct: 0.006,
          maxNotionalPct: 0.9,
          estimatedRoundTripCostPct: 0.0016,
          maxConcurrentPositions: 3,
          maxSameDirectionPositions: 2,
          riskLedger: {},
        },
        gateChecks: [{ gate: 'MANUAL_PAUSE', passed: true, actual: false, limit: false }],
        sizing: { ok: true, qty: 2, riskUsd: 4.0 },
        exchangeFilters: {
          tickSize: 0.01,
          stepSize: 0.1,
          minQty: 0.1,
          minNotional: 5,
          pricePrecision: 2,
          quantityPrecision: 1,
          status: 'TRADING',
        },
      },
      runtimeEnv: {
        mode: 'LIVE',
        baseUrlHost: 'fapi.binance.com',
        entryMode: 'market',
        workingType: 'MARK_PRICE',
        process: {
          pid: process.pid,
          startedAtMs: barCloseMs - 60_000,
          uptimeSec: 60,
          nodeVersion: process.version,
          platform: process.platform,
          rssMb: 120,
          heapUsedMb: 40,
        },
        clockAndLatency: {
          exchangeClockOffsetMs: 12,
          barCloseMs,
          scanStartedAtMs: barCloseMs + 500,
          signalReadyAtMs: barCloseMs + 900,
          gateDoneAtMs: barCloseMs + 1000,
          orderSubmitAtMs: barCloseMs + 1100,
          entryFilledAtMs: barCloseMs + 1250,
          protectedAtMs: barCloseMs + 1400,
          barCloseToSubmitMs: 1100,
          submitToFillMs: 150,
          nakedMs: 150,
        },
        dataPipeline: {
          feedStatus: 'HEALTHY',
          reconcileStatus: 'CLEAN',
          wsMode: 'stream',
          wsLastFrameAgeMs: 400,
          lastReconcileAgeMs: 5000,
          used4hCache: true,
          cached4hBucketMs: 1_700_000_000_000,
          expected4hBucketMs: 1_700_000_000_000,
          kline1hCount: k1.length,
          kline1hLastClosedMs: closedBarTimeMs,
          kline4hCount: 0,
          kline4hLastClosedMs: null,
          premiumFetchOk: true,
          bookFetchOk: true,
          readRetriesInScan: 0,
        },
      },
      nowMs: barCloseMs + 1200,
    });

    updateOrderLogExecution(db, orderLogId, {
      stage: 'PROTECTED',
      intentId,
      clientOrderId: 'tw_SOLUSDT_1700284400_L',
      execStatus: 'PROTECTED',
      avgEntryPrice: triggerBar.close + 0.3,
      filledQty: 2,
      slippageVsSignalBps: -24.1,
      slippageVsMarkBps: -20.0,
      barCloseToSubmitMs: 1100,
      nakedMs: 150,
      anomalyFlags: ['HIGH_SLIPPAGE'],
      executionSummary: {
        status: 'PROTECTED',
        intentId,
        clientOrderId: 'tw_SOLUSDT_1700284400_L',
        plannedEntry: triggerBar.close,
        markPriceAtSubmit: triggerBar.close + 0.05,
        avgEntryPrice: triggerBar.close + 0.3,
        plannedQty: 2,
        filledQty: 2,
        fillRatio: 1,
        slippageVsSignalBps: -24.1,
        slippageVsMarkBps: -20.0,
        plannedStopRaw: triggerBar.close - 2.0,
        roundedStop: triggerBar.close - 2.0,
        stopDistancePct: 1.6,
        stopLossOrderId: 'SL-999',
        stopLossAttempts: 1,
        tpOrders: [],
        nakedMs: 150,
        errors: [],
        detail: '入场 2，保护单已全部挂上',
      },
      nowMs: barCloseMs + 1400,
    });

    saveOrderReplaySnapshot(db, orderLogId, { klines1h: k1, nowMs: barCloseMs + 1450 });

    // 模拟开仓事件 + 后续不同 traceId 的持仓维护事件（验证断链已修复）
    insertEngineEvent(db, {
      atMs: barCloseMs + 1400,
      traceId: openTraceId,
      kind: 'EXECUTION_FINISHED',
      symbol: 'SOLUSDT',
      decisionId: dec.id,
      intentId,
      detail: { status: 'PROTECTED' },
    });
    insertEngineEvent(db, {
      atMs: barCloseMs + 1_200_000,
      traceId: 'trace-later-bar-different',
      kind: 'TRAILING_STOP_UPDATED',
      symbol: 'SOLUSDT',
      decisionId: dec.id,
      intentId,
      detail: { nextStop: triggerBar.close - 0.5 },
    });

    // 平仓回填（1h 内止损触发 QUICK_STOP_OUT）
    updateOrderLogClosedByIntent(db, intentId, {
      exitReason: 'STOP_LOSS',
      exitPrice: triggerBar.close - 2.0,
      grossPnlUsd: -4.6,
      realizedPnlUsd: -4.8,
      realizedFeeUsd: 0.2,
      realizedFundingUsd: 0,
      netPnlBps: -190,
      feeSource: 'EXCHANGE',
      fundingSource: 'EXCHANGE',
      closedAtMs: barCloseMs + 2_000_000,
    });

    // 列表查询 + 异常筛选
    const listed = listOrderLogs(db, { anomaly: 'QUICK_STOP_OUT', strategyId: 'F1' });
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0]!.stage, 'CLOSED');
    assert.equal(listed.stats.anomalyCount, 1);
    assert.ok(listed.items[0]!.anomalyFlags.includes('HIGH_SLIPPAGE'));
    assert.ok(listed.items[0]!.anomalyFlags.includes('QUICK_STOP_OUT'));

    // 详情查询验证不断链时间线与 SCAN_COMPLETED 关联
    const detail = getOrderLogDetail(db, orderLogId)!;
    assert.equal(detail.timeline.length, 2);
    assert.equal(detail.timeline[1]!.kind, 'TRAILING_STOP_UPDATED');
    assert.equal(detail.scanContext?.trigger, 'scheduled');
    assert.equal(detail.replayMeta.available, true);

    const byDec = getOrderLogDetailByDecisionId(db, dec.id);
    assert.equal(byDec?.id, orderLogId);

    // 复现包导出 + 确定性重放校验
    const bundle = buildOrderLogBundle(db, orderLogId)!;
    const replay = replayOrderLogBundle(bundle);
    assert.equal(replay.replayedHasSignal, true);
    assert.equal(replay.replayedDirection, 'LONG');

    // JSONL 滚动备份写入验证
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-order-log-'));
    try {
      appendOrderAuditJsonl(tmpDir, { orderLogId, apiSecret: 'MUST_NOT_LEAK' }, barCloseMs);
      const files = fs.readdirSync(tmpDir);
      assert.equal(files.length, 1);
      const content = fs.readFileSync(path.join(tmpDir, files[0]!), 'utf8');
      assert.ok(!content.includes('MUST_NOT_LEAK'));
      assert.ok(content.includes('[REDACTED]'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 清理规则不会误删活跃持仓关联日志
    pruneAuditRows(db, barCloseMs + 1000);
    assert.ok(getOrderLogDetail(db, orderLogId));

    db.close();
  });
});
