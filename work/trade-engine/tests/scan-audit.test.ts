/**
 * 扫描审计补丁：每根已收盘 K 线只落一条 SCAN_COMPLETED，且逐币种/逐策略原因可查。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { insertScanCompletedEvent, listScanCompletedEvents } from '../src/db/audit.ts';
import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import { recentScanEvents } from '../src/api/queries.ts';
import {
  buildScanCompletedPayload,
  countScanOutcomes,
  countStrategyStatuses,
  formatScanLogLine,
  type ScanSymbolAudit,
} from '../src/scanner/scan-audit.ts';

const NOW = 1_764_403_200_000;
const BAR_OPEN = 1_764_396_000_000;
const BAR_CLOSE = BAR_OPEN + 3_600_000;

function symbolAudit(overrides: Partial<ScanSymbolAudit> = {}): ScanSymbolAudit {
  return {
    symbol: 'ETHUSDT',
    outcome: 'SKIPPED_NO_PLAN',
    detail: '趋势山寨 · 本根无信号 (C1+P1+C4+F1)',
    archetype: 'B_TREND_ALT',
    archetypeLabelZh: '趋势山寨',
    strategies: [
      { strategyId: 'chan_trend_c1_4h', code: 'C1', status: 'NOT_SCHEDULED' },
      { strategyId: 'chan_pullback_p1_4h', code: 'P1', status: 'NOT_SCHEDULED' },
      { strategyId: 'chan_mtf_c4_1h', code: 'C4', status: 'NO_1H_STROKE_TRIGGER' },
      { strategyId: 'impulse_f1_1h', code: 'F1', status: 'NO_IMPULSE' },
    ],
    ...overrides,
  };
}

test('扫描审计：汇总计数与紧凑日志行', () => {
  const symbols = [
    symbolAudit(),
    symbolAudit({
      symbol: 'SOLUSDT',
      strategies: [
        { strategyId: 'chan_mtf_c4_1h', code: 'C4', status: 'COOLDOWN' },
        { strategyId: 'impulse_f1_1h', code: 'F1', status: 'NO_IMPULSE' },
      ],
    }),
  ];
  assert.deepEqual(countScanOutcomes(symbols), { SKIPPED_NO_PLAN: 2 });
  assert.deepEqual(countStrategyStatuses(symbols), {
    NOT_SCHEDULED: 2,
    NO_1H_STROKE_TRIGGER: 1,
    NO_IMPULSE: 2,
    COOLDOWN: 1,
  });
  assert.equal(
    formatScanLogLine(symbols[0]!),
    'ETHUSDT SKIPPED_NO_PLAN | C1=NOT_SCHEDULED P1=NOT_SCHEDULED C4=NO_1H_STROKE_TRIGGER F1=NO_IMPULSE',
  );
});

test('SCAN_COMPLETED：同一根 K 线幂等写入，并可按最近扫描查询', () => {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: NOW });
  try {
    const payload = buildScanCompletedPayload({
      barOpenMs: BAR_OPEN,
      barCloseMs: BAR_CLOSE,
      timeframe: '1h',
      trigger: 'scheduled',
      startedAtMs: NOW,
      finishedAtMs: NOW + 1200,
      symbols: [
        symbolAudit(),
        symbolAudit({
          symbol: 'BTCUSDT',
          outcome: 'GATE_REJECTED',
          archetype: 'A_MAJOR_TREND',
          archetypeLabelZh: '主流趋势',
          strategies: [{ strategyId: 'chan_mtf_c4_1h', code: 'C4', status: 'SIGNAL' }],
        }),
      ],
    });

    const first = insertScanCompletedEvent(db, payload);
    assert.equal(first.inserted, true);
    assert.equal(first.traceId, `scan:${BAR_CLOSE}`);

    const replay = insertScanCompletedEvent(db, payload);
    assert.equal(replay.inserted, false, '重启补跑同一根 K 线不得重复写入');
    assert.equal(listScanCompletedEvents(db, 5).length, 1);

    const [scan] = recentScanEvents(db, 5);
    assert.ok(scan);
    assert.equal(scan!.barCloseMs, BAR_CLOSE);
    assert.equal(scan!.timeframe, '1h');
    assert.equal(scan!.counts.SKIPPED_NO_PLAN, 1);
    assert.equal(scan!.counts.GATE_REJECTED, 1);
    assert.equal(scan!.strategyCounts.NO_1H_STROKE_TRIGGER, 1);
    const eth = scan!.symbols.find((item) => item.symbol === 'ETHUSDT');
    assert.equal(eth?.archetype, 'B_TREND_ALT');
    assert.equal(
      eth?.strategies.find((strategy) => strategy.code === 'C4')?.status,
      'NO_1H_STROKE_TRIGGER',
    );
  } finally {
    db.close();
  }
});

test('SCAN_COMPLETED：不同收盘时间各自保留', () => {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: NOW });
  try {
    for (const offset of [0, 3_600_000]) {
      const payload = buildScanCompletedPayload({
        barOpenMs: BAR_OPEN + offset,
        barCloseMs: BAR_CLOSE + offset,
        timeframe: '1h',
        trigger: 'scheduled',
        startedAtMs: NOW + offset,
        finishedAtMs: NOW + offset + 500,
        symbols: [symbolAudit()],
      });
      assert.equal(insertScanCompletedEvent(db, payload).inserted, true);
    }
    assert.equal(listScanCompletedEvents(db, 5).length, 2);
  } finally {
    db.close();
  }
});