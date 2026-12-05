import assert from 'node:assert/strict';
import test from 'node:test';

import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import { SIGNAL_SNAPSHOT_RETENTION_BARS, WidePortfolioLedger, type SignalSnapshotInput } from '../src/db/wide-ledger.ts';

const NOW = 1_796_300_000_000;
const HOUR = 3_600_000;
const PORTFOLIO = 'v1-wide-tsmom-1000-16s';

function freshLedger() {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: NOW });
  return { db, ledger: new WidePortfolioLedger(db) };
}

function row(symbol: string, overrides: Partial<SignalSnapshotInput> = {}): SignalSnapshotInput {
  return {
    symbol,
    score: -1.2,
    tstat: -1.5,
    emaCross: -1.2,
    donchPos: -0.9,
    side: -1,
    eligible: true,
    selected: true,
    weight: 0.05,
    reason: 'entry',
    ...overrides,
  };
}

test('信号快照：写入后可按 bar 读回，字段保真', () => {
  const { db, ledger } = freshLedger();
  const bar = NOW;
  const written = ledger.recordSignalSnapshot(bar, PORTFOLIO, [
    row('XRPUSDT'),
    row('AAAUSDT', { score: 0.2, side: 0, selected: false, weight: 0, reason: 'below_threshold' }),
  ]);
  assert.equal(written, 2);

  const rows = ledger.listSignalSnapshot(PORTFOLIO, bar);
  assert.equal(rows.length, 2);
  // 排序：入选优先、|score| 降序 → XRP 在前
  assert.equal(rows[0]!.symbol, 'XRPUSDT');
  assert.equal(rows[0]!.selected, 1);
  assert.equal(rows[0]!.side, -1);
  assert.equal(rows[0]!.reason, 'entry');
  assert.ok(Math.abs(rows[0]!.score! - -1.2) < 1e-9);
  assert.ok(Math.abs(rows[0]!.tstat! - -1.5) < 1e-9);
  assert.ok(Math.abs(rows[0]!.ema_cross! - -1.2) < 1e-9);
  assert.ok(Math.abs(rows[0]!.donch_pos! - -0.9) < 1e-9);

  assert.equal(rows[1]!.symbol, 'AAAUSDT');
  assert.equal(rows[1]!.selected, 0);
  assert.equal(rows[1]!.eligible, 1);
  assert.equal(rows[1]!.reason, 'below_threshold');

  assert.deepEqual(ledger.listRecentSignalBars(PORTFOLIO, 5), [bar]);
  db.close();
});

test('信号快照：同一根 bar 重跑幂等覆盖，不产生重复行', () => {
  const { db, ledger } = freshLedger();
  const bar = NOW;
  ledger.recordSignalSnapshot(bar, PORTFOLIO, [row('XRPUSDT', { score: -0.9 })]);
  ledger.recordSignalSnapshot(bar, PORTFOLIO, [row('XRPUSDT', { score: -1.4, reason: 'entry' })]);

  const rows = ledger.listSignalSnapshot(PORTFOLIO, bar);
  assert.equal(rows.length, 1, '同 bar/symbol 必须覆盖而非追加');
  assert.ok(Math.abs(rows[0]!.score! - -1.4) < 1e-9, '后一次决策必须覆盖前一次');
  db.close();
});

test('信号快照：不同组合同 bar 互不覆盖（复合主键）', () => {
  const { db, ledger } = freshLedger();
  const bar = NOW;
  ledger.recordSignalSnapshot(bar, 'port-a', [row('XRPUSDT', { score: -0.5 })]);
  ledger.recordSignalSnapshot(bar, 'port-b', [row('XRPUSDT', { score: -2.0 })]);

  assert.ok(Math.abs(ledger.listSignalSnapshot('port-a', bar)[0]!.score! - -0.5) < 1e-9);
  assert.ok(Math.abs(ledger.listSignalSnapshot('port-b', bar)[0]!.score! - -2.0) < 1e-9);
  db.close();
});

test('信号快照：保留策略按「最近 N 根 bar」裁剪，不会无限增长', () => {
  const { db, ledger } = freshLedger();
  const base = NOW;
  for (let i = 0; i < 4; i += 1) {
    ledger.recordSignalSnapshot(base + i * 12 * HOUR, PORTFOLIO, [row('XRPUSDT', { score: -1 - i / 10 })], {
      retentionBars: 2,
    });
  }
  const bars = ledger.listRecentSignalBars(PORTFOLIO, 10);
  assert.equal(bars.length, 2, `应只保留最近 2 根，实际 ${bars.length}`);
  assert.deepEqual(bars, [base + 3 * 12 * HOUR, base + 2 * 12 * HOUR]);
  db.close();
});

test('信号快照：空行或非法 bar 不写入', () => {
  const { db, ledger } = freshLedger();
  assert.equal(ledger.recordSignalSnapshot(NOW, PORTFOLIO, []), 0);
  assert.equal(ledger.recordSignalSnapshot(Number.NaN, PORTFOLIO, [row('XRPUSDT')]), 0);
  assert.deepEqual(ledger.listRecentSignalBars(PORTFOLIO, 5), []);
  db.close();
});

test('信号快照：默认保留量足够覆盖 270 天（12h 一根）', () => {
  assert.equal(SIGNAL_SNAPSHOT_RETENTION_BARS, 540);
  assert.ok((SIGNAL_SNAPSHOT_RETENTION_BARS * 12) / 24 >= 180);
});