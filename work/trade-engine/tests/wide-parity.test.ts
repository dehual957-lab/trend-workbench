import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  computeCausalVolScale,
  computeNetRebalanceDeltas,
  computeWidePortfolioStep,
  linearQuantile,
  type NumberSeries,
} from '../src/strategy/wide-portfolio-b.ts';

interface ParityStep {
  barIndex: number;
  timestamp: string;
  rebalanceLegB: boolean;
  legAWeights: Record<string, number>;
  legBWeights: Record<string, number>;
  combinedWeights: Record<string, number>;
}

interface ParitySegment {
  name: string;
  legBKPerSide?: number;
  warmupBars: number;
  symbols: string[];
  timestamps: string[];
  close: Record<string, NumberSeries>;
  high: Record<string, NumberSeries>;
  low: Record<string, NumberSeries>;
  qv30d: Record<string, NumberSeries>;
  isLast: Record<string, boolean[]>;
  ageBars: Record<string, NumberSeries>;
  volRank: Record<string, NumberSeries>;
  initialLegAWeights: Record<string, number>;
  initialLegBWeights: Record<string, number>;
  steps: ParityStep[];
}

interface ParityFixture {
  description: string;
  generator: string;
  segments: ParitySegment[];
}

/**
 * 夹具由 `work/freqtrade-lab/scripts/wide_research/emit_portb_parity_fixture.py`
 * 以 `exp_portfolio_blind_audit.py::build_leg_targets_matrix()` 为唯一权威实现生成。
 * 四段分别覆盖：正常、退市 is_last、topN 流动性边界、>24 槽溢出（k_per_side=6 参数变体）。
 */
const fixture = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'wide-portb-parity.json'), 'utf8'),
) as ParityFixture;

function weightError(actual: Readonly<Record<string, number>>, expected: Readonly<Record<string, number>>): number {
  const keys = new Set([...Object.keys(actual), ...Object.keys(expected)]);
  let maxError = 0;
  for (const key of keys) {
    maxError = Math.max(maxError, Math.abs((actual[key] ?? 0) - (expected[key] ?? 0)));
  }
  return maxError;
}

function assertSameSymbols(actual: Readonly<Record<string, number>>, expected: Readonly<Record<string, number>>): void {
  assert.deepEqual(
    Object.keys(actual).sort(),
    Object.keys(expected).sort(),
    '币种集合必须与 Python 黄金夹具 100% 一致',
  );
}

test('PORT_B_2000 Python 黄金夹具：4 段逐币误差 < 1e-6', () => {
  let maxLegAError = 0;
  let maxLegBError = 0;
  let maxCombinedError = 0;
  let totalSteps = 0;
  let maxNonzero = 0;
  let sawDelisting = false;

  for (const segment of fixture.segments) {
    // 每段从「场景中心之前的最后一次 rebalance」状态起算，保证与 Python 严格同起点
    let previousLegAWeights: Record<string, number> = { ...segment.initialLegAWeights };
    let previousLegBWeights: Record<string, number> = { ...segment.initialLegBWeights };
    const params =
      segment.legBKPerSide && segment.legBKPerSide !== 5
        ? { legBKPerSide: segment.legBKPerSide, legBBufferRank: segment.legBKPerSide * 3 }
        : undefined;

    for (const step of segment.steps) {
      const result = computeWidePortfolioStep({
        symbols: segment.symbols,
        barIndex: step.barIndex,
        close: segment.close,
        high: segment.high,
        low: segment.low,
        qv30d: segment.qv30d,
        isLast: segment.isLast,
        ageBars: segment.ageBars,
        volRank: segment.volRank,
        previousLegAWeights,
        previousLegBWeights,
        rebalanceLegA: true,
        rebalanceLegB: step.rebalanceLegB,
        params,
      });

      assertSameSymbols(result.legAWeights, step.legAWeights);
      assertSameSymbols(result.legBWeights, step.legBWeights);
      assertSameSymbols(result.combinedWeights, step.combinedWeights);
      const legAError = weightError(result.legAWeights, step.legAWeights);
      const legBError = weightError(result.legBWeights, step.legBWeights);
      const combinedError = weightError(result.combinedWeights, step.combinedWeights);
      assert.ok(legAError < 1e-6, `${segment.name} bar ${step.barIndex} legA error=${legAError}`);
      assert.ok(legBError < 1e-6, `${segment.name} bar ${step.barIndex} legB error=${legBError}`);
      assert.ok(combinedError < 1e-6, `${segment.name} bar ${step.barIndex} combined error=${combinedError}`);

      maxLegAError = Math.max(maxLegAError, legAError);
      maxLegBError = Math.max(maxLegBError, legBError);
      maxCombinedError = Math.max(maxCombinedError, combinedError);
      maxNonzero = Math.max(maxNonzero, Object.keys(step.combinedWeights).length);
      if (Object.values(segment.isLast).some((arr) => arr.some(Boolean))) sawDelisting = true;
      totalSteps += 1;
      previousLegAWeights = result.legAWeights;
      previousLegBWeights = result.legBWeights;
    }
  }

  // 覆盖度门禁：不能让夹具再退回「几个正常截面」
  assert.ok(totalSteps >= 30, `夹具步数不足：${totalSteps}`);
  assert.ok(maxNonzero > 24, `缺少 >24 槽溢出样本（实际最大 ${maxNonzero}）`);
  assert.ok(sawDelisting, '缺少退市 is_last 样本');

  console.log(
    `[wide-parity] segments=${fixture.segments.length} steps=${totalSteps} maxNonzero=${maxNonzero} ` +
      `max errors: legA=${maxLegAError.toExponential(3)} legB=${maxLegBError.toExponential(3)} ` +
      `combined=${maxCombinedError.toExponential(3)}`,
  );
  assert.ok(Math.max(maxLegAError, maxLegBError, maxCombinedError) < 1e-6);
});

test('legBWeight=0 时 TSMOM_ENSEMBLE 单腿不产生 LegB 残留', () => {
  const segment = fixture.segments[0]!;
  const step = segment.steps[0]!;
  const result = computeWidePortfolioStep({
    symbols: segment.symbols,
    barIndex: step.barIndex,
    close: segment.close,
    high: segment.high,
    low: segment.low,
    qv30d: segment.qv30d,
    isLast: segment.isLast,
    ageBars: segment.ageBars,
    volRank: segment.volRank,
    rebalanceLegA: true,
    rebalanceLegB: true,
    params: { legAWeight: 1, legBWeight: 0, legAMaxPositions: 20, rebalanceHoursA: 24 },
  });
  assert.deepEqual(result.legBWeights, {});
  assert.deepEqual(result.combinedWeights, result.legAWeights);
  assert.equal(result.rebalanceLegB, false);
});

test('linear quantile / causal vol scale 对齐 numpy/pandas 口径', () => {
  assert.ok(Math.abs(linearQuantile([4, 1, 3, 2], 0.95) - 3.85) < 1e-12);
  assert.equal(linearQuantile([0, 10], 0.25), 2.5);
  const alternating = Array.from({ length: 120 }, (_, index) => (index % 2 === 0 ? 0.01 : -0.01));
  assert.equal(computeCausalVolScale(alternating, 0.11, 0.25), 0.25);
  assert.equal(computeCausalVolScale([0, 0, 0], 0.11, 0.25), 1);
});

test('computeNetRebalanceDeltas 保留平仓、过滤小额漂移并识别反向', () => {
  const deltas = computeNetRebalanceDeltas(
    { BTCUSDT: 1, ETHUSDT: -2, SOLUSDT: 0 },
    { BTCUSDT: 0.2, ETHUSDT: 0.05, SOLUSDT: 0 },
    1000,
    { BTCUSDT: 100, ETHUSDT: 100, SOLUSDT: 10 },
    { BTCUSDT: 10, ETHUSDT: 10, SOLUSDT: 10 },
    0.28,
    10,
  );
  assert.deepEqual(deltas.map((item) => item.symbol), ['BTCUSDT', 'ETHUSDT']);
  assert.equal(deltas[0]?.action, 'ADD');
  assert.equal(deltas[0]?.deltaQty, 1);
  assert.equal(deltas[1]?.action, 'FLIP');
  assert.equal(deltas[1]?.targetQty, 0.5);
});
test('信号快照与目标权重严格一致：入选集合 = legA 权重键，方向 = 权重符号', () => {
  let checkedSteps = 0;
  let sawEntry = false;
  let sawReject = false;
  let sawSlotLimit = false;

  for (const segment of fixture.segments) {
    let previousLegAWeights: Record<string, number> = { ...segment.initialLegAWeights };
    let previousLegBWeights: Record<string, number> = { ...segment.initialLegBWeights };
    const params =
      segment.legBKPerSide && segment.legBKPerSide !== 5
        ? { legBKPerSide: segment.legBKPerSide, legBBufferRank: segment.legBKPerSide * 3 }
        : undefined;

    for (const step of segment.steps) {
      const result = computeWidePortfolioStep({
        symbols: segment.symbols,
        barIndex: step.barIndex,
        close: segment.close,
        high: segment.high,
        low: segment.low,
        qv30d: segment.qv30d,
        isLast: segment.isLast,
        ageBars: segment.ageBars,
        volRank: segment.volRank,
        previousLegAWeights,
        previousLegBWeights,
        rebalanceLegA: true,
        rebalanceLegB: step.rebalanceLegB,
        params,
      });

      const snapshot = result.signalSnapshot;
      assert.equal(
        snapshot.length,
        segment.symbols.length,
        `${segment.name} bar ${step.barIndex}：每个候选币都必须有一条决策记录`,
      );

      // 入选集合必须与 legA 目标权重完全一致 —— 否则快照就是假的审计证据
      const selectedFromSnapshot = snapshot
        .filter((row) => row.selected)
        .map((row) => row.symbol)
        .sort();
      assert.deepEqual(
        selectedFromSnapshot,
        Object.keys(result.legAWeights).sort(),
        `${segment.name} bar ${step.barIndex}：快照入选集合与权重键不一致`,
      );

      for (const row of snapshot) {
        if (row.selected) {
          assert.ok(Math.abs(row.weight) > 0, `${row.symbol} 标为入选但权重为 0`);
          assert.equal(
            row.side,
            row.weight > 0 ? 1 : -1,
            `${row.symbol} 方向与权重符号不一致（side=${row.side}, weight=${row.weight}）`,
          );
        } else {
          assert.equal(row.weight, 0, `${row.symbol} 未入选却带有权重 ${row.weight}`);
        }
        if (row.reason === 'entry') sawEntry = true;
        if (row.reason === 'entry_slot_limit') sawSlotLimit = true;
        if (row.reason === 'below_threshold' || row.reason === 'not_eligible' || row.reason === 'vol_excluded') {
          sawReject = true;
        }
      }

      previousLegAWeights = result.legAWeights;
      previousLegBWeights = result.legBWeights;
      checkedSteps += 1;
    }
  }

  assert.ok(checkedSteps >= 30, `夹具步数不足：${checkedSteps}`);
  assert.ok(sawEntry, '夹具必须覆盖至少一笔真实入场');
  assert.ok(sawReject, '夹具必须覆盖至少一次未达标拒绝');
  // >24 槽溢出那段应出现「信号够但被挤掉」，否则 side/selected 分离无意义
  assert.ok(sawSlotLimit, '缺少 entry_slot_limit 样本');
});

test('非 LegA 调仓轮不产出信号快照', () => {
  const segment = fixture.segments[0]!;
  const result = computeWidePortfolioStep({
    symbols: segment.symbols,
    barIndex: segment.steps[0]!.barIndex,
    close: segment.close,
    high: segment.high,
    low: segment.low,
    qv30d: segment.qv30d,
    isLast: segment.isLast,
    ageBars: segment.ageBars,
    volRank: segment.volRank,
    previousLegAWeights: segment.initialLegAWeights,
    previousLegBWeights: segment.initialLegBWeights,
    rebalanceLegA: false,
    rebalanceLegB: false,
  });
  assert.deepEqual(result.signalSnapshot, []);
});
