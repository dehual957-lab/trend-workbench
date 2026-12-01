import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  clearClientDiagnostics,
  formatClientDiagnosticsMarkdown,
  getClientDiagnostics,
  recordClientDiagnostic,
} from '../lib/client-diagnostics.ts';
import { createLiveEngineClient } from '../lib/live-engine-client.ts';
import {
  anomalyLabel,
  buildTroubleshootingMarkdown,
  formatSlippageBps,
  stageLabel,
} from '../lib/order-log-format.ts';
import type { OrderLogDetailView } from '../lib/live-engine-types.ts';

const zh = (z: string) => z;
const en = (_z: string, e: string) => e;

describe('前端下单日志格式化、客户端诊断缓冲与客户端查询', () => {
  it('双语异常与阶段标签覆盖完整', () => {
    assert.equal(anomalyLabel('HIGH_SLIPPAGE', zh).title, '高滑点');
    assert.equal(anomalyLabel('HIGH_SLIPPAGE', en).title, 'High slippage');
    assert.equal(anomalyLabel('QUICK_STOP_OUT', zh).tone, 'warn');
    assert.equal(stageLabel('PROTECTED', zh).tone, 'ok');
    assert.equal(stageLabel('FAILED', en).title, 'Failed');
    assert.equal(formatSlippageBps(-18.25), '-18.3 bps');
    assert.equal(formatSlippageBps(4.2), '+4.2 bps');
  });

  it('客户端诊断环形缓冲保留最新 100 条并正确渲染 Markdown', () => {
    clearClientDiagnostics();
    for (let i = 0; i < 110; i += 1) {
      recordClientDiagnostic({
        level: i % 2 === 0 ? 'warn' : 'error',
        category: 'api',
        path: `/logs/orders?i=${i}`,
        status: 503,
        durationMs: 120,
        code: 'ENGINE_UNREACHABLE',
        detail: `err-${i}`,
        atMs: 1_700_000_000_000 + i * 1000,
      });
    }
    const recent = getClientDiagnostics(100);
    assert.equal(recent.length, 100);
    assert.equal(recent[0]!.detail, 'err-109');
    const md = formatClientDiagnosticsMarkdown(3);
    assert.ok(md.includes('err-109'));
    assert.ok(md.includes('ENGINE_UNREACHABLE'));
  });

  it('LiveEngineClient 正确拼接 /logs/orders 参数并在离线快照时记录诊断', async () => {
    clearClientDiagnostics();
    const seenUrls: string[] = [];
    const client = createLiveEngineClient({
      basePath: '/api/engine',
      fetchImpl: async (input) => {
        seenUrls.push(String(input));
        return new Response(
          JSON.stringify({
            source: 'db-snapshot',
            items: [],
            nextBeforeId: null,
            stats: {
              total: 0,
              protectedCount: 0,
              closedCount: 0,
              rejectedCount: 0,
              failedCount: 0,
              anomalyCount: 0,
              avgSlippageVsSignalBps: null,
              p95BarCloseToSubmitMs: null,
              byStrategy: {},
              byAnomaly: {},
            },
            availableSymbols: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    const res = await client.fetchOrderLogs({
      symbol: 'SOLUSDT',
      strategyId: 'C1',
      anomaly: 'HIGH_SLIPPAGE',
      limit: 20,
    });
    assert.equal(res.source, 'db-snapshot');
    assert.equal(
      seenUrls[0],
      '/api/engine/logs/orders?limit=20&symbol=SOLUSDT&strategyId=C1&anomaly=HIGH_SLIPPAGE',
    );
    assert.equal(client.orderLogBundleUrl(42), '/api/engine/logs/orders/42/bundle');
    assert.equal(getClientDiagnostics(5)[0]?.category, 'offline-fallback');
  });

  it('排障 Markdown 摘要包含关键排障字段', () => {
    const detail = {
      id: 7,
      schemaVersion: 'order-log.v1',
      traceId: 'trace-xyz',
      scanTraceId: null,
      decisionId: 3,
      intentId: 9,
      clientOrderId: 'tw_SOLUSDT_100_L',
      symbol: 'SOLUSDT',
      timeframe: '4h',
      closedBarTimeMs: 1_700_000_000_000,
      barCloseTimeMs: 1_700_014_400_000,
      strategyId: 'chan_trend_c1_4h',
      strategyCode: 'C1',
      coinArchetype: 'C_HIGHVOL_BETA',
      direction: 'LONG',
      stage: 'PROTECTED',
      finalGateStatus: 'EXECUTED',
      rejectReason: null,
      execStatus: 'PROTECTED',
      exitReason: null,
      plannedEntry: 150,
      markPrice: 150.2,
      avgEntryPrice: 150.5,
      plannedStop: 144,
      plannedQty: 1.5,
      filledQty: 1.5,
      riskUsd: 9,
      slippageVsSignalBps: -33.3,
      slippageVsMarkBps: -20,
      barCloseToSubmitMs: 1800,
      nakedMs: 210,
      realizedPnlUsd: null,
      netPnlBps: null,
      gitCommit: 'abc1234',
      configVersion: 'v2-m3-multi',
      configHash: 'deadbeef',
      anomalyCount: 1,
      anomalyFlags: ['HIGH_SLIPPAGE'],
      createdAtMs: 1_700_014_402_000,
      updatedAtMs: 1_700_014_403_000,
      strategyContext: null,
      marketEnv: null,
      paramsSnapshot: null,
      runtimeEnv: null,
      executionSummary: null,
      replayMeta: { available: true, byteSize: 9800, digest: null },
      decision: null,
      intent: null,
      timeline: [],
      scanContext: null,
    } satisfies OrderLogDetailView;
    const md = buildTroubleshootingMarkdown(detail);
    assert.ok(md.includes('SOLUSDT'));
    assert.ok(md.includes('HIGH_SLIPPAGE'));
    assert.ok(md.includes('-33.3 bps'));
    assert.ok(md.includes('abc1234'));
  });
});
