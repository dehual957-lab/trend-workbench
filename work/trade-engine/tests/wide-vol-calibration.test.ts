/**
 * 2026-12-06 √k 标定修复回归。
 *
 * 旧实现拿「已缩放」的组合收益再算 targetVol / realizedVol，不动点为
 * `实际波动 = √(目标 × 真实波动)`（0.11/0.33 → 0.19）。修复后先把收益还原成
 * 无缩放收益，控制器应收敛到 `实际波动 ≈ 目标`。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import { WidePortfolioLedger } from '../src/db/wide-ledger.ts';
import { unscaleVolBarReturn } from '../src/execution/wide-runner.ts';

const BARS_PER_YEAR = 6 * 365;

test('√k 修复：还原无缩放收益后控制器收敛到目标波动', () => {
  const target = 0.11;
  const minScale = 0.25;
  const trueAnnVol = 0.33;
  const barVol = trueAnnVol / Math.sqrt(BARS_PER_YEAR);
  // 确定性方波，保证标准差稳定 = barVol
  const truth = Array.from({ length: 600 }, (_, i) => (i % 2 === 0 ? barVol : -barVol));

  const stored: number[] = [];
  let applied = 1;
  for (const r of truth) {
    // 账户实际拿到的是「真实收益 × 上一根生效的缩放」
    const rawScaled = r * applied;
    const step = unscaleVolBarReturn({
      priorUnscaledRets: stored,
      rawBarRet: rawScaled,
      targetAnnVol: target,
      minVolScale: minScale,
    });
    stored.push(step.unscaledBarRet);
    applied = step.appliedScale;
  }

  // 收敛值应 ≈ target / trueAnnVol = 0.3333
  assert.ok(Math.abs(applied - target / trueAnnVol) < 0.01, `scale=${applied}`);
  // 实现波动应回到目标附近，而不是 √(0.11×0.33)=0.19
  const realized = trueAnnVol * applied;
  assert.ok(Math.abs(realized - target) < 0.005, `realized=${realized}`);
  assert.ok(Math.abs(applied - Math.sqrt(target * trueAnnVol)) > 0.1, '不应停在 √k 不动点');
});

test('recordVolReturn 持久化 applied_vol_scale 与无缩放 bar_ret', () => {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: 1_796_500_000_000 });
  const ledger = new WidePortfolioLedger(db);
  ledger.recordVolReturn(1_796_500_000_000, 'P1', 1000, 0.02, 1_796_500_000_000, 0.5);
  ledger.recordVolReturn(1_796_514_400_000, 'P1', 1010, -0.01, 1_796_514_400_000, 0.5);
  const rows = ledger.getRecentVolReturns(10, 'P1');
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.bar_ret, 0.02);
  assert.equal(rows[0]!.applied_vol_scale, 0.5);
  assert.equal(rows[1]!.bar_ret, -0.01);
  db.close();
});