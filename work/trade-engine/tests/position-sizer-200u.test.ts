import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ceilToIncrement,
  decimalsOf,
  floorToIncrement,
  halfSlicePassesMinNotional,
  roundPriceToTick,
  roundStopForSide,
  roundTargetForSide,
  sizePosition,
  type SymbolFilters,
} from '../src/risk/position-sizer.ts';

const ETH: SymbolFilters = {
  symbol: 'ETHUSDT',
  tickSize: 0.01,
  stepSize: 0.001,
  minQty: 0.001,
  minNotional: 20,
  quantityPrecision: 3,
  pricePrecision: 2,
  status: 'TRADING',
};

const BTC: SymbolFilters = {
  symbol: 'BTCUSDT',
  tickSize: 0.1,
  stepSize: 0.001,
  minQty: 0.001,
  minNotional: 100,
  quantityPrecision: 3,
  pricePrecision: 1,
  status: 'TRADING',
};

const BASE = {
  equityUsd: 200,
  riskPerTradePct: 0.015,
  maxNotionalPct: 0.85,
  roundTripCostPct: 0.0016,
  sizeMultiplier: 1,
};

test('200U：风险预算 = 3.00 USDT，半仓 = 1.50 USDT', () => {
  const full = sizePosition({ ...BASE, markPrice: 3000, stopPrice: 2970, filters: ETH });
  const half = sizePosition({ ...BASE, sizeMultiplier: 0.5, markPrice: 3000, stopPrice: 2970, filters: ETH });
  assert.ok(full.ok && half.ok);
  assert.equal(round2(full.riskBudgetUsd), 3);
  assert.equal(round2(half.riskBudgetUsd), 1.5);
  // 风险敞口不超过预算（向下取整只会更小）
  assert.ok(full.riskUsd <= 3.0000001, `riskUsd=${full.riskUsd}`);
  assert.ok(half.riskUsd <= 1.5000001);
});

test('以损定仓公式逐项复算（Q_risk 与 Q_cap 取小后向下取整）', () => {
  const markPrice = 3472.21;
  const stopPrice = 3408.34;
  const result = sizePosition({ ...BASE, markPrice, stopPrice, filters: ETH });
  assert.ok(result.ok);
  const stopDistance = Math.abs(markPrice - stopPrice);
  const costPerUnit = markPrice * 0.0016;
  const qRisk = 3 / (stopDistance + costPerUnit);
  const qCap = (200 * 0.85) / markPrice;
  assert.equal(result.binding, qRisk <= qCap ? 'RISK' : 'NOTIONAL');
  assert.equal(result.qty, floorToIncrement(Math.min(qRisk, qCap), ETH.stepSize));
  assert.equal(result.rawQty, Math.min(qRisk, qCap));
  assert.ok(Math.abs(result.notionalUsd - result.qty * markPrice) < 1e-9);
  assert.ok(Math.abs(result.riskUsd - result.qty * (stopDistance + costPerUnit)) < 1e-9);
});

test('名义价值上限 85%：200U 下单笔不超过 170 USDT', () => {
  const result = sizePosition({ ...BASE, markPrice: 100, stopPrice: 99.99, filters: ETH });
  assert.ok(result.ok);
  assert.equal(result.binding, 'NOTIONAL');
  assert.ok(result.notionalUsd <= 170 + 1e-9, `notional=${result.notionalUsd}`);
  assert.ok(result.notionalUsd > 169, `notional=${result.notionalUsd}`);
});

test('minNotional 铁律：低于门槛一律拒单，且绝不向上凑单', () => {
  const strict: SymbolFilters = { ...ETH, minNotional: 200 };
  const result = sizePosition({ ...BASE, markPrice: 3472.21, stopPrice: 3408.34, filters: strict });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.reason, 'BELOW_MIN_NOTIONAL');
  assert.equal(result.subReason, 'MIN_NOTIONAL');
  assert.ok((result.detail.notionalUsd ?? 0) < 200);
  assert.match(result.detail.message, /严禁向上凑单/);
  // 拒单时不能返回任何可用数量
  assert.equal((result as { qty?: number }).qty, undefined);
});

test('BTCUSDT 100U minNotional 场景：200U 下宽止损被拒（QTY_ROUNDED_TO_ZERO）', () => {
  const result = sizePosition({ ...BASE, markPrice: 100_000, stopPrice: 95_000, filters: BTC });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.reason, 'BELOW_MIN_NOTIONAL');
  assert.equal(result.subReason, 'QTY_ROUNDED_TO_ZERO');
});

test('minQty 拦截：数量小于最小下单量', () => {
  const filters: SymbolFilters = { ...ETH, minQty: 1 };
  const result = sizePosition({ ...BASE, markPrice: 3472.21, stopPrice: 3408.34, filters });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.reason, 'BELOW_MIN_NOTIONAL');
  assert.equal(result.subReason, 'MIN_QTY');
});

test('stepSize 向下取整：0.0489 → 0.048（绝不上取）', () => {
  assert.equal(floorToIncrement(0.0489, 0.001), 0.048);
  assert.equal(floorToIncrement(0.0489999, 0.001), 0.048);
  assert.equal(floorToIncrement(1.239, 0.01), 1.23);
  assert.equal(floorToIncrement(0.0009, 0.001), 0);
  assert.equal(ceilToIncrement(0.0489, 0.001), 0.049);
  assert.equal(decimalsOf(0.001), 3);
  assert.equal(decimalsOf(1e-8), 8);
  assert.equal(decimalsOf(1), 0);
});

test('止损价规整方向：LONG 向下、SHORT 向上（宁可更远）', () => {
  assert.equal(roundStopForSide('LONG', 3408.347, 0.01), 3408.34);
  assert.equal(roundStopForSide('SHORT', 3512.341, 0.01), 3512.35);
  assert.equal(roundTargetForSide('LONG', 3585.479, 0.01), 3585.47);
  assert.equal(roundTargetForSide('SHORT', 3300.011, 0.01), 3300.02);
  assert.equal(roundPriceToTick(3472.214, 0.01, 'nearest'), 3472.21);
});

test('SPLIT_50_50 拆半后每笔都必须过 minNotional', () => {
  const halfQty = 0.0215;
  assert.equal(halfSlicePassesMinNotional(halfQty, 3585.47, ETH), true);
  assert.equal(halfSlicePassesMinNotional(halfQty, 3585.47, { ...ETH, minNotional: 100 }), false);
  assert.equal(halfSlicePassesMinNotional(0.0001, 3585.47, ETH), false);
});

test('非法输入一律拒单而不是抛异常', () => {
  assert.equal(sizePosition({ ...BASE, markPrice: 0, stopPrice: 1, filters: ETH }).ok, false);
  assert.equal(sizePosition({ ...BASE, markPrice: 3000, stopPrice: 3000, filters: ETH }).ok, false);
  const bad = sizePosition({ ...BASE, markPrice: 3000, stopPrice: 2900, filters: { ...ETH, stepSize: 0 } });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.reason, 'INVALID_SYMBOL_FILTERS');
});

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
