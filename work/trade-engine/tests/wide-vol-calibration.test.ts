/**
 * 2026-12-06 √k 标定修复回归（v13：读回真实生效缩放 + 入库值上限 + 旧行隔离）。
 *
 * 旧实现拿「已缩放」的组合收益再算 targetVol / realizedVol，不动点为
 * `实际波动 = √(目标 × 真实波动)`（0.11/0.33 → 0.19）。修复后按上一根真实生效的
 * 缩放还原本根收益，控制器收敛到 `实际波动 ≈ 目标`。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import { WidePortfolioLedger } from '../src/db/wide-ledger.ts';
import { retainOpenLegWeights, unscaleVolBarReturn } from '../src/execution/wide-runner.ts';
import { computeCausalVolScale } from '../src/strategy/wide-portfolio-b.ts';

const NOW = 1_796_500_000_000;
const BARS_PER_YEAR = 6 * 365;
const TARGET = 0.11;
const MIN_SCALE = 0.25;
const TRUE_VOL = 0.33;
const BAR_VOL = TRUE_VOL / Math.sqrt(BARS_PER_YEAR);
const FOUR_HOURS_MS = 14_400_000;

test('√k 修复：按持久化的真实生效缩放还原，控制器收敛到目标波动', () => {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: NOW });
  const ledger = new WidePortfolioLedger(db);
  const pid = 'P1';
  const truth = Array.from({ length: 600 }, (_, i) => (i % 2 === 0 ? BAR_VOL : -BAR_VOL));

  let t = NOW;
  for (const r of truth) {
    const known = ledger.getRecentVolReturns(120, pid).filter((row) => row.vol_scale_known === 1);
    const applied = known.length > 0 ? known[known.length - 1]!.applied_vol_scale : 1;
    const raw = r * applied; // 账户拿到的是「真实收益 × 上一根生效缩放」
    const { unscaledBarRet } = unscaleVolBarReturn({ appliedScale: applied, rawBarRet: raw });
    const scale = computeCausalVolScale(
      [...known.map((row) => row.bar_ret), unscaledBarRet],
      TARGET,
      MIN_SCALE,
      120,
    );
    ledger.recordVolBar(t, pid, 1000, unscaledBarRet, scale, t);
    t += FOUR_HOURS_MS;
  }

  const rows = ledger.getRecentVolReturns(120, pid);
  const last = rows[rows.length - 1]!;
  assert.equal(last.vol_scale_known, 1);
  // 收敛值 ≈ target / trueVol = 0.3333
  assert.ok(Math.abs(last.applied_vol_scale - TARGET / TRUE_VOL) < 0.01, `scale=${last.applied_vol_scale}`);
  assert.ok(Math.abs(TRUE_VOL * last.applied_vol_scale - TARGET) < 0.005);
  assert.ok(Math.abs(last.applied_vol_scale - Math.sqrt(TARGET * TRUE_VOL)) > 0.1, '不应停在 √k 不动点');
  db.close();
});

test('上限校验作用在入库值上：超限标记 rejected（调用方整根跳过，不写 0）', () => {
  const ok = unscaleVolBarReturn({ appliedScale: 0.5, rawBarRet: 0.1 });
  assert.equal(ok.rejected, false);
  assert.ok(Math.abs(ok.unscaledBarRet - 0.2) < 1e-12);
  // 0.35 / 0.25 = 1.4 > MAX_SINGLE_BAR_RETURN(0.35) → 拒绝
  const bad = unscaleVolBarReturn({ appliedScale: 0.25, rawBarRet: 0.35 });
  assert.equal(bad.rejected, true);
  assert.equal(bad.unscaledBarRet, 0);
  // 非法缩放同样拒绝（fail-closed）
  assert.equal(unscaleVolBarReturn({ appliedScale: 0, rawBarRet: 0.1 }).rejected, true);
});

test('旧行 vol_scale_known=0 被控制器排除，不污染 rv', () => {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: NOW });
  const ledger = new WidePortfolioLedger(db);
  // 模拟 v12 前旧行：直接插入，vol_scale_known 走默认 0
  db.run(
    `INSERT INTO portfolio_vol_state (bar_close_ms, portfolio_id, equity_usd, bar_ret, created_at_ms)
     VALUES (?,?,?,?,?)`,
    [NOW, 'P1', 1000, 0.02, NOW],
  );
  const rows = ledger.getRecentVolReturns(10, 'P1');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.vol_scale_known, 0);
  const inputs = rows.filter((row) => row.vol_scale_known === 1).map((row) => row.bar_ret);
  assert.equal(computeCausalVolScale(inputs, TARGET, MIN_SCALE, 120), 1);
  db.close();
});

test('v14 复合主键：两个组合同一根 bar 互不覆盖', () => {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: NOW });
  const ledger = new WidePortfolioLedger(db);
  ledger.recordVolBar(NOW, 'A', 1000, 0.01, 1, NOW);
  ledger.recordVolBar(NOW, 'B', 2000, -0.02, 0.5, NOW);
  const a = ledger.getRecentVolReturns(10, 'A');
  const b = ledger.getRecentVolReturns(10, 'B');
  assert.equal(a.length, 1);
  assert.equal(a[0]!.bar_ret, 0.01);
  assert.equal(b.length, 1);
  assert.equal(b[0]!.bar_ret, -0.02);
  assert.equal(b[0]!.applied_vol_scale, 0.5);
  db.close();
});

test('幽灵槽位：未成交目标不写入 previousLegAWeights', () => {
  const next = retainOpenLegWeights({ A: 0.1, B: 0.2, C: 0.3 }, new Set(['A', 'C']));
  assert.deepEqual(next, { A: 0.1, C: 0.3 });
  assert.deepEqual(retainOpenLegWeights({ X: -0.05 }, new Set<string>()), {});
  assert.deepEqual(retainOpenLegWeights({}, new Set(['Y'])), {});
});