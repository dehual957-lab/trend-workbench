/**
 * 宽池阶段 2 放行前 P0 回归测试（先红后绿）。
 *
 * 每个用例都必须能在修复前复现真实事故；修复后必须仍然守住不变量。
 * 破坏这里的任何一条，都意味着「真金双倍仓位 / 半裸仓 / 熔断失效」重新打开。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { BrokerError, type ExchangeSymbolFilters } from '../src/brokers/types.ts';
import { WidePortfolioConfigSchema, type WidePortfolioConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import { WidePortfolioLedger } from '../src/db/wide-ledger.ts';
import { NetRebalancer } from '../src/execution/net-rebalancer.ts';
import { ChaosSimBroker } from './support/chaos-sim-broker.ts';

const NOW = 1_796_300_000_000;
const PORTFOLIO_ID = 'PORT_B_2000';
const SYMBOL = 'AAAUSDT';
const PRICE = 100;

function makeConfig(overrides: Partial<WidePortfolioConfig> = {}): WidePortfolioConfig {
  return WidePortfolioConfigSchema.parse({
    executionDelayMinutes: 0,
    executionJitterMaxSeconds: 0,
    postOnlyChaseSeconds: 1,
    postOnlyRepriceIntervalMs: 500,
    maxSpreadBps: 30,
    driftBandPct: 0.2,
    minOrderNotionalFloorUsd: 10,
    catastrophicStopPct: 0.25,
    stopProtocol: 'EXPLICIT_QTY',
    ...overrides,
  });
}

function makeFilter(): ExchangeSymbolFilters {
  return {
    symbol: SYMBOL,
    tickSize: 0.01,
    stepSize: 0.001,
    minQty: 0.001,
    minNotional: 5,
    quantityPrecision: 3,
    pricePrecision: 2,
    status: 'TRADING',
  };
}

function freshLedger() {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: NOW });
  return { db, ledger: new WidePortfolioLedger(db) };
}

function makeBroker(): ChaosSimBroker {
  const broker = new ChaosSimBroker(2000);
  broker.seedSymbol({
    symbol: SYMBOL,
    basePrice: PRICE,
    trendPerBar: 0.001,
    quoteVol24h: 50_000_000,
    bars: 380,
    lastBarOpenSec: Math.floor(NOW / 1000) - 14_400,
  });
  broker.prices.set(SYMBOL, PRICE);
  broker.restLimitOrders = true;
  return broker;
}

function makeRebalancer(
  broker: ChaosSimBroker,
  ledger: WidePortfolioLedger,
  config: WidePortfolioConfig,
  clock: () => number = () => NOW,
): NetRebalancer {
  return new NetRebalancer({
    broker,
    ledger,
    config,
    portfolioId: PORTFOLIO_ID,
    maxConcurrentPositions: 24,
    clock,
    sleep: async () => {
      // 立即推进逻辑时钟，避免真实等待
    },
    random: () => 0,
  });
}

/** 目标：开一条 0.1 权重 = $200 = 2.0 枚的多头。 */
function openLegInput() {
  return {
    batchId: 'p0_batch',
    barCloseMs: NOW,
    targetWeights: { [SYMBOL]: 0.1 },
    equityUsd: 2000,
    prices: { [SYMBOL]: PRICE },
    filters: new Map([[SYMBOL, makeFilter()]]),
    universeCount: 1,
    freshnessRatio: 1,
    allowNewEntries: true,
    skipDelay: true,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// P0-A：未知终态绝不能触发市价兜底（否则非 reduceOnly 腿双倍开仓）
// ─────────────────────────────────────────────────────────────────────────────

test('P0-A① 撤单瞬间成交 + 查单失败：必须按未知处理，绝不市价兜底再买一次', async () => {
  const { db, ledger } = freshLedger();
  const broker = makeBroker();
  let nowMs = NOW;

  // 撤单请求到达时订单已全额成交（真实 -2011 竞态）
  broker.cancelRaceFillsPredicate = () => true;
  // 紧接着的查单全部失败——这正是旧实现把「已成交」误判成「未成交」的窗口
  broker.failQueryPredicate = () => new BrokerError({ kind: 'NETWORK', message: 'query timeout' });

  const rebalancer = makeRebalancer(broker, ledger, makeConfig(), () => nowMs);

  const result = await rebalancer.executeRebalanceBatch(openLegInput());

  const position = broker.positions.get(SYMBOL);
  assert.ok(position, '撤单竞态里那笔成交必须真实落账到交易所侧');
  assert.equal(
    Math.abs(position!.positionAmt),
    2,
    `目标 2.0 枚，撤单前已成交 2.0 枚；绝不能再兜底买入变成 4.0（实际 ${position!.positionAmt}）`,
  );

  const marketOrders = [...broker.allOrders.values()].filter((o) => o.type === 'MARKET');
  assert.equal(marketOrders.length, 0, '终态未知时绝不允许发市价兜底单');

  assert.equal(result.legs[0]!.status, 'FAILED', '未知终态必须显式失败，交给对账收敛');
  assert.equal(result.legs[0]!.reason, 'UNKNOWN_FINAL_STATE');
  db.close();
});

test('P0-A② 下单响应丢失但交易所已成交 + 查单失败：同样不得兜底', async () => {
  const { db, ledger } = freshLedger();
  const broker = makeBroker();
  let nowMs = NOW;

  // POST 已在交易所成交，但响应超时（unknown outcome）
  broker.createUnknownOutcomeAlsoFills = true;
  broker.createUnknownOutcomePredicate = (req) =>
    req.type === 'LIMIT'
      ? new BrokerError({
          kind: 'NETWORK',
          message: 'connect ETIMEDOUT',
          isUnknownOutcome: true,
        })
      : null;
  broker.failQueryPredicate = () => new BrokerError({ kind: 'NETWORK', message: 'query timeout' });

  const rebalancer = makeRebalancer(broker, ledger, makeConfig(), () => nowMs);

  await rebalancer.executeRebalanceBatch(openLegInput());

  const position = broker.positions.get(SYMBOL);
  assert.equal(
    Math.abs(position?.positionAmt ?? 0),
    2,
    `已成交 2.0 枚后必须停止；旧实现会再兜底 2.0 变成 4.0（实际 ${position?.positionAmt ?? 0}）`,
  );
  const marketOrders = [...broker.allOrders.values()].filter((o) => o.type === 'MARKET');
  assert.equal(marketOrders.length, 0, '未知结果后绝不允许市价兜底');
  db.close();
});

test('P0-A③ 查单失败但订单其实没成交：宁可欠配一轮，也不得猜测后兜底', async () => {
  const { db, ledger } = freshLedger();
  const broker = makeBroker();
  let nowMs = NOW;

  broker.failQueryPredicate = () => new BrokerError({ kind: 'NETWORK', message: 'query timeout' });

  const rebalancer = makeRebalancer(broker, ledger, makeConfig(), () => nowMs);
  await rebalancer.executeRebalanceBatch(openLegInput());

  const marketOrders = [...broker.allOrders.values()].filter((o) => o.type === 'MARKET');
  assert.equal(marketOrders.length, 0, '无法确认终态时不得猜测性兜底');
  const exec = ledger.listExecutionOrders('p0_batch');
  assert.ok(
    exec.some((row) => row.status === 'UNKNOWN'),
    '无法确认终态的订单必须落库为 UNKNOWN，供启动恢复与对账收敛',
  );
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// V-1：逐仓/1× 校验未通过的持仓币只许减仓，绝不许加仓/反手（安全红线）
// ─────────────────────────────────────────────────────────────────────────────

function seedLong(ledger: WidePortfolioLedger, qty: number): void {
  ledger.applyFillEvent({
    portfolioId: PORTFOLIO_ID,
    symbol: SYMBOL,
    direction: 'LONG',
    eventType: 'OPEN',
    qtyDelta: qty,
    price: PRICE,
    createdAtMs: NOW,
  });
}

test('V-1 冻结标的：目标权重要求加仓，但只允许减仓 → 不得发出任何开仓单', async () => {
  const { db, ledger } = freshLedger();
  seedLong(ledger, 1);
  const broker = makeBroker();
  broker.positions.set(SYMBOL, { symbol: SYMBOL, positionAmt: 1, entryPrice: PRICE });

  const rebalancer = makeRebalancer(broker, ledger, makeConfig());

  const result = await rebalancer.executeRebalanceBatch({
    ...openLegInput(),
    // 目标 $200 = 2.0 枚，当前 1.0 枚 → 本应 ADD 1.0
    targetWeights: { [SYMBOL]: 0.1 },
    blockedAddSymbols: [SYMBOL],
  });

  const openingLegs = result.legs.filter((leg) => leg.phase === 'OPENING');
  assert.equal(openingLegs.length, 0, '冻结标的绝不能出现在 OPENING 阶段');
  assert.equal(
    broker.positions.get(SYMBOL)?.positionAmt,
    1,
    '未通过 1× 校验时不得加仓（旧实现会绕过校验直接 ADD）',
  );
  db.close();
});

test('V-1 对照：未冻结时同样的目标权重必须正常 ADD（证明上一例不是被别的原因挡住）', async () => {
  const { db, ledger } = freshLedger();
  seedLong(ledger, 1);
  const broker = makeBroker();
  broker.positions.set(SYMBOL, { symbol: SYMBOL, positionAmt: 1, entryPrice: PRICE });

  const rebalancer = makeRebalancer(broker, ledger, makeConfig());
  await rebalancer.executeRebalanceBatch({
    ...openLegInput(),
    targetWeights: { [SYMBOL]: 0.1 },
  });

  assert.equal(broker.positions.get(SYMBOL)?.positionAmt, 2, '对照组的 ADD 必须真的执行');
  db.close();
});

test('V-1 冻结标的仍可减仓：目标归零时必须平掉，不得把仓位锁死', async () => {
  const { db, ledger } = freshLedger();
  seedLong(ledger, 1);
  const broker = makeBroker();
  broker.positions.set(SYMBOL, { symbol: SYMBOL, positionAmt: 1, entryPrice: PRICE });

  const rebalancer = makeRebalancer(broker, ledger, makeConfig());
  await rebalancer.executeRebalanceBatch({
    ...openLegInput(),
    targetWeights: {},
    blockedAddSymbols: [SYMBOL],
  });

  assert.equal(broker.positions.get(SYMBOL), undefined, '冻结只限制新增敞口，平仓必须照常生效');
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// P0-G：人工急停必须在宽池下真正全平（旧实现按 trade_intents 匹配 → 全部跳过）
// ─────────────────────────────────────────────────────────────────────────────

test('P0-G 人工急停：宽池仓位必须真的被平掉，不能以「未托管」跳过', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { LiveConfigFileSchema } = await import('../src/config.ts');
  const { runWideKillSwitch } = await import('../src/execution/wide-kill-switch.ts');

  const raw = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'config/ai-live-wide-portb-2000.json'), 'utf8'),
  );
  const live = LiveConfigFileSchema.parse(raw);

  const { db, ledger } = freshLedger();
  const broker = makeBroker();
  // 交易所已有宽池持仓，本地账本也记着——但 trade_intents 里没有任何意图
  await broker.createOrder({
    symbol: SYMBOL,
    side: 'BUY',
    type: 'MARKET',
    quantity: 2,
    clientOrderId: 'P0G_SEED',
  });
  ledger.applyFillEvent({
    portfolioId: live.configVersion,
    symbol: SYMBOL,
    direction: 'LONG',
    eventType: 'OPEN',
    qtyDelta: 2,
    price: PRICE,
    createdAtMs: NOW,
  });

  const result = await runWideKillSwitch({
    db,
    broker,
    live,
    reason: 'TEST_P0G',
    dryRun: false,
    maxRounds: 3,
    sleep: async () => {},
    log: () => {},
  });

  assert.equal(result.ok, true, `必须全平成功，residual=${JSON.stringify(result.residual)}`);
  assert.equal(broker.positions.get(SYMBOL), undefined, '交易所仓位必须归零');
  assert.ok(result.targets.some((t) => t.symbol === SYMBOL), '急停目标必须包含宽池仓位');
  db.close();
});

test('P0-G 人工急停 dry-run：只打印目标，绝不真的平仓', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { LiveConfigFileSchema } = await import('../src/config.ts');
  const { runWideKillSwitch } = await import('../src/execution/wide-kill-switch.ts');

  const raw = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'config/ai-live-wide-portb-2000.json'), 'utf8'),
  );
  const live = LiveConfigFileSchema.parse(raw);
  const { db } = freshLedger();
  const broker = makeBroker();
  await broker.createOrder({
    symbol: SYMBOL,
    side: 'BUY',
    type: 'MARKET',
    quantity: 2,
    clientOrderId: 'P0G_DRY',
  });

  const result = await runWideKillSwitch({
    db,
    broker,
    live,
    reason: 'TEST_DRY',
    dryRun: true,
    log: () => {},
  });

  assert.equal(result.dryRun, true);
  assert.equal(broker.positions.get(SYMBOL)?.positionAmt, 2, 'dry-run 绝不能动仓');
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// P0-E：槽位溢出必须按 |weight| 降序截断（与 Python 一致），不能按字母序
// ─────────────────────────────────────────────────────────────────────────────

test('P0-E 槽位截断：25 个非零权重、24 槽 → 必须砍掉权重最小的，而不是字母序最后', async () => {
  const { capWeightsToMaxPositions } = await import('../src/strategy/wide-portfolio-b.ts');

  // 24 个 A* 权重较大；ZZZ 权重最小且字母序最后。
  // 字母序实现会先砍 A00…，而权重序实现必须砍 ZZZ——两种口径结果完全相反。
  const weights: Record<string, number> = {};
  for (let index = 0; index < 24; index += 1) {
    weights[`A${String(index).padStart(2, '0')}USDT`] = 0.01 + index * 0.001;
  }
  weights.ZZZUSDT = 0.0005;

  const capped = capWeightsToMaxPositions(weights, 24);
  assert.equal(Object.keys(capped).length, 24, '只能保留 24 个标的');
  assert.equal(capped.ZZZUSDT, undefined, '权重最小的 ZZZ 必须被截断（按字母序会保留它）');
  assert.ok(capped.A00USDT !== undefined, '权重较大的 A00 必须保留（按字母序会砍掉它）');
});

test('P0-E 槽位截断：未超限时原样返回，不改变任何权重', async () => {
  const { capWeightsToMaxPositions } = await import('../src/strategy/wide-portfolio-b.ts');
  const weights = { AUSDT: 0.1, BUSDT: -0.2, CUSDT: 0.05 };
  assert.deepEqual(capWeightsToMaxPositions(weights, 24), weights);
});

// ─────────────────────────────────────────────────────────────────────────────
// P0-F：波动率续算不得把停机缺口与出入金当成市场波动
// ─────────────────────────────────────────────────────────────────────────────

const FOUR_H = 14_400_000;

test('P0-F 波动率：跨 bar 停机缺口必须记 0，不能把 3 根累计收益当成 1 根', async () => {
  const { computeVolBarReturn } = await import('../src/execution/wide-runner.ts');
  const result = computeVolBarReturn({
    prevBarCloseMs: NOW - 3 * FOUR_H,
    prevEquityUsd: 1000,
    barCloseMs: NOW,
    equityUsd: 1300, // 真实涨 30%，但跨了 3 根
  });
  assert.equal(result.barRet, 0);
  assert.equal(result.reason, 'GAP');
});

test('P0-F 波动率：入金造成的单根暴涨必须剥离', async () => {
  const { computeVolBarReturn } = await import('../src/execution/wide-runner.ts');
  const result = computeVolBarReturn({
    prevBarCloseMs: NOW - FOUR_H,
    prevEquityUsd: 1000,
    barCloseMs: NOW,
    equityUsd: 2000, // $1,000 → $2,000 爬坡加仓
  });
  assert.equal(result.barRet, 0);
  assert.equal(result.reason, 'NON_MTM_FLOW');
});

test('P0-F 波动率：连续且幅度正常时必须是真实收益率', async () => {
  const { computeVolBarReturn } = await import('../src/execution/wide-runner.ts');
  const result = computeVolBarReturn({
    prevBarCloseMs: NOW - FOUR_H,
    prevEquityUsd: 1000,
    barCloseMs: NOW,
    equityUsd: 1010,
  });
  assert.equal(result.barRet, 0.01);
  assert.equal(result.reason, 'OK');
});

test('P0-F Vol-Target：20 根即可生效（旧实现要 60 根 = 10 天失效）', async () => {
  const { computeCausalVolScale } = await import('../src/strategy/wide-portfolio-b.ts');
  const highVol = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? 0.03 : -0.03));
  const scale = computeCausalVolScale(highVol, 0.11, 0.25, 120);
  assert.ok(scale < 1, `高波动必须缩仓，实际 ${scale}`);
  assert.equal(scale, 0.25, '应压到下限 0.25');

  const tooFew = Array.from({ length: 19 }, (_, i) => (i % 2 === 0 ? 0.03 : -0.03));
  assert.equal(computeCausalVolScale(tooFew, 0.11, 0.25, 120), 1, '样本不足应保守返回 1');
});

test('P0-F Vol-Target：窗口长度必须使用配置值而非硬编码 120', async () => {
  const { computeCausalVolScale } = await import('../src/strategy/wide-portfolio-b.ts');
  // 前 30 根高波、后 30 根低波；lookback=30 只应看到低波段
  const series = [
    ...Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? 0.05 : -0.05)),
    ...Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? 0.001 : -0.001)),
  ];
  const shortWindow = computeCausalVolScale(series, 0.11, 0.25, 30);
  const longWindow = computeCausalVolScale(series, 0.11, 0.25, 120);
  assert.ok(shortWindow > longWindow, `短窗只看低波段应给出更大缩放：${shortWindow} vs ${longWindow}`);
});

// ─────────────────────────────────────────────────────────────────────────────
// V-4：熔断快照之后才落地的仓位必须被全账户补扫接管
// ─────────────────────────────────────────────────────────────────────────────

test('V-4 熔断后落地的仓位：全账户补扫必须接管并平掉', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { LiveConfigFileSchema } = await import('../src/config.ts');
  const { RiskLedger } = await import('../src/risk/guard.ts');
  const { WideEmergencyFlattener } = await import('../src/execution/wide-emergency.ts');

  const raw = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'config/ai-live-wide-portb-2000.json'), 'utf8'),
  );
  const live = LiveConfigFileSchema.parse(raw);

  const { db, ledger } = freshLedger();
  const broker = makeBroker();

  // 熔断触发时读仓失败 → 只能回退本地账本（本地为空）→ 一个目标都入不了队
  broker.failGetPositionsPredicate = () => new Error('positions api timeout');

  const riskLedger = new RiskLedger(db, {
    initialEquityUsd: live.accountEquityUsd,
    maxDailyLossPct: live.maxDailyLossPct,
    maxTotalDrawdownPct: live.maxTotalDrawdownPct,
    maxConsecutiveLosses: live.maxConsecutiveLosses,
    cooldownHours: live.cooldownHours,
    now: () => NOW,
  });
  const flattener = new WideEmergencyFlattener({
    db,
    broker,
    wideLedger: ledger,
    riskLedger,
    portfolioId: live.configVersion,
    clock: () => NOW,
    logger: () => {},
  });

  await flattener.triggerEmergencyKill('TEST_V4', NOW);

  // 熔断之后，一笔在途 POST 才落地成仓位
  broker.positions.set(SYMBOL, { symbol: SYMBOL, positionAmt: 3, entryPrice: PRICE });
  broker.failGetPositionsPredicate = undefined;

  await flattener.processPendingFlattenJobs(NOW);
  await flattener.processPendingFlattenJobs(NOW);

  assert.equal(
    broker.positions.get(SYMBOL),
    undefined,
    '快照之后落地的仓位必须被补扫接管并平掉，否则就是熔断后的裸仓',
  );
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// P0-C：在途子单的断电恢复（契约承诺，旧实现完全没有）
// ─────────────────────────────────────────────────────────────────────────────

test('P0-C 断电恢复：SUBMITTING 子单必须向交易所实查并写回真实终态', async () => {
  const { recoverPendingWideOrders } = await import('../src/execution/wide-recovery.ts');
  const { db, ledger } = freshLedger();
  const broker = makeBroker();
  const clientOrderId = 'tw_wb_recover_1';

  ledger.upsertExecutionOrder({
    clientOrderId,
    batchId: 'p0c_batch',
    portfolioId: PORTFOLIO_ID,
    symbol: SYMBOL,
    side: 'BUY',
    reduceOnly: false,
    orderType: 'GTX',
    targetQty: 2,
    filledQty: 0,
    avgPrice: null,
    status: 'SUBMITTING',
    createdAtMs: NOW - 120_000,
    updatedAtMs: NOW - 120_000,
  });

  // 交易所侧实际已经全部成交，但进程在写库前被杀
  broker.allOrders.set(clientOrderId, {
    symbol: SYMBOL,
    clientOrderId,
    exchangeOrderId: 'sim_recover',
    side: 'BUY',
    type: 'LIMIT',
    status: 'FILLED',
    origQty: 2,
    executedQty: 2,
    avgPrice: PRICE,
    price: PRICE,
    stopPrice: 0,
    reduceOnly: false,
    workingType: null,
    updateTimeMs: NOW,
  });

  const result = await recoverPendingWideOrders({
    broker,
    ledger,
    portfolioId: PORTFOLIO_ID,
    clock: () => NOW,
    log: () => {},
  });

  assert.equal(result.checked, 1);
  assert.equal(result.resolved, 1);
  const row = ledger.getExecutionOrder(clientOrderId);
  assert.equal(row?.status, 'FILLED', '必须写回交易所真实终态，而不是永远停在 SUBMITTING');
  assert.equal(row?.filled_qty, 2);
  db.close();
});

test('P0-C 断电恢复：交易所查不到时标注 UNKNOWN，不得假装成功', async () => {
  const { recoverPendingWideOrders } = await import('../src/execution/wide-recovery.ts');
  const { db, ledger } = freshLedger();
  const broker = makeBroker();
  const clientOrderId = 'tw_wb_recover_missing';

  ledger.upsertExecutionOrder({
    clientOrderId,
    batchId: 'p0c_batch2',
    portfolioId: PORTFOLIO_ID,
    symbol: SYMBOL,
    side: 'BUY',
    reduceOnly: false,
    orderType: 'MARKET',
    targetQty: 1,
    filledQty: 0,
    avgPrice: null,
    status: 'SUBMITTING',
    createdAtMs: NOW - 60_000,
    updatedAtMs: NOW - 60_000,
  });

  const result = await recoverPendingWideOrders({
    broker,
    ledger,
    portfolioId: PORTFOLIO_ID,
    clock: () => NOW,
    log: () => {},
  });

  assert.equal(result.unknown, 1);
  assert.equal(ledger.getExecutionOrder(clientOrderId)?.status, 'UNKNOWN');
  db.close();
});

test('P0-C 豁免窗口：超时未终结的子单不再享受对账豁免', async () => {
  const { db, ledger } = freshLedger();
  const base = {
    batchId: 'p0c_window',
    portfolioId: PORTFOLIO_ID,
    symbol: SYMBOL,
    side: 'BUY' as const,
    reduceOnly: false,
    orderType: 'GTX',
    targetQty: 1,
    filledQty: 0,
    avgPrice: null,
    status: 'NEW',
  };
  ledger.upsertExecutionOrder({
    ...base,
    clientOrderId: 'tw_wb_old',
    createdAtMs: NOW - 60 * 60_000,
    updatedAtMs: NOW - 60 * 60_000,
  });
  ledger.upsertExecutionOrder({
    ...base,
    clientOrderId: 'tw_wb_fresh',
    createdAtMs: NOW - 60_000,
    updatedAtMs: NOW - 60_000,
  });

  const exemptable = ledger.listPendingExecutionOrders(PORTFOLIO_ID, NOW, { maxAgeMs: 15 * 60_000 });
  assert.deepEqual(
    exemptable.map((row) => row.client_order_id),
    ['tw_wb_fresh'],
    '一小时前的在途单必须退出豁免窗口，交给恢复/孤儿清理',
  );
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// V-7：418 封禁与权重硬限必须约束写请求（旧实现三个门禁全带 !isWrite）
// ─────────────────────────────────────────────────────────────────────────────

test('V-7 限流：418 封禁期间写请求同样必须被拦截', async () => {
  const { BinanceRequestScheduler } = await import('../src/brokers/binance-futures.ts');
  const scheduler = new BinanceRequestScheduler({ softCap: 1800, hardCap: 2100 });
  scheduler.markBanned(NOW, 60_000);

  const write = scheduler.checkBeforeSend(NOW + 1_000, 5, true);
  assert.equal(write.ok, false, '封禁期继续写只会延长封禁，必须拦截');
  assert.equal(write.reason, 'HTTP_418_BANNED');

  const read = scheduler.checkBeforeSend(NOW + 1_000, 5, false);
  assert.equal(read.ok, false, '封禁期读请求同样拦截');
});

test('V-7 限流：权重硬上限必须约束写请求', async () => {
  const { BinanceRequestScheduler } = await import('../src/brokers/binance-futures.ts');
  const scheduler = new BinanceRequestScheduler({ softCap: 10, hardCap: 20 });
  // 本分钟内已用 15 权重；再发一笔 6 权重写请求 → 21 > 20 硬上限
  scheduler.recordRequest(NOW, 15);
  const write = scheduler.checkBeforeSend(NOW, 6, true);
  assert.equal(write.ok, false, '写请求不得绕过本地权重硬限');
  assert.ok(String(write.reason).startsWith('WEIGHT_HARD_CAP'), String(write.reason));
});

// ─────────────────────────────────────────────────────────────────────────────
// V-6：assertBaseline 必须按组合隔离 position_events
// ─────────────────────────────────────────────────────────────────────────────

test('V-6 基线核账：其他组合的盈亏不得污染本组合基线', async () => {
  const { RiskLedger } = await import('../src/risk/guard.ts');
  const { db, ledger } = freshLedger();
  void ledger;

  const insertEvent = (portfolioId: string, pnl: number) => {
    db.run(
      `INSERT INTO position_events
        (portfolio_id, batch_id, symbol, direction, event_type, qty_delta, price, notional_usd,
         realized_pnl_usd, fee_usd, funding_usd, client_order_id, created_at_ms)
       VALUES (?,?,?,'LONG','CLOSE',-1,100,100,?,0,0,NULL,?)`,
      [portfolioId, 'b', SYMBOL, pnl, NOW],
    );
  };
  // 另一个组合亏了 $500，绝不能算到 PORT_B_2000 头上
  insertEvent('OTHER_PORTFOLIO', -500);

  const riskLedger = new RiskLedger(db, {
    initialEquityUsd: 1000,
    maxDailyLossPct: 0.05,
    maxTotalDrawdownPct: 0.22,
    maxConsecutiveLosses: 6,
    cooldownHours: 2,
    now: () => NOW,
  });

  const withoutFilter = riskLedger.assertBaseline(
    { walletBalanceUsd: 1000, totalEquityUsd: 1000, unrealizedPnlUsd: 0 },
    'PAPER',
  );
  assert.equal(withoutFilter.ok, false, '不加隔离时会被其他组合的 -500 污染（旧行为）');

  const withFilter = riskLedger.assertBaseline(
    { walletBalanceUsd: 1000, totalEquityUsd: 1000, unrealizedPnlUsd: 0 },
    'PAPER',
    { portfolioId: PORTFOLIO_ID },
  );
  assert.equal(withFilter.ok, true, `按组合隔离后应通过：${withFilter.message}`);
  assert.equal(withFilter.realizedPnlUsd, 0);
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// V-4 回归（P0）：正常周期性处理绝不允许补扫账户、误平正常持仓
// ─────────────────────────────────────────────────────────────────────────────

async function makeWideFlattener(
  broker: ChaosSimBroker,
  ledger: WidePortfolioLedger,
  db: ReturnType<typeof freshLedger>['db'],
  live: { accountEquityUsd: number; maxDailyLossPct: number; maxTotalDrawdownPct: number; maxConsecutiveLosses: number; cooldownHours: number; configVersion: string; strategy: string },
  clock: (() => number) | undefined = undefined,
) {
  const { RiskLedger } = await import('../src/risk/guard.ts');
  const { WideEmergencyFlattener } = await import('../src/execution/wide-emergency.ts');
  const riskLedger = new RiskLedger(db, {
    initialEquityUsd: live.accountEquityUsd,
    maxDailyLossPct: live.maxDailyLossPct,
    maxTotalDrawdownPct: live.maxTotalDrawdownPct,
    maxConsecutiveLosses: live.maxConsecutiveLosses,
    cooldownHours: live.cooldownHours,
    now: () => NOW,
  });
  return new WideEmergencyFlattener({
    db,
    broker,
    wideLedger: ledger,
    riskLedger,
    portfolioId: live.configVersion,
    clock: clock ?? (() => NOW),
    logger: () => {},
  });
}

async function loadLive() {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { LiveConfigFileSchema } = await import('../src/config.ts');
  const raw = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'config/ai-live-wide-portb-2000.json'), 'utf8'),
  );
  return LiveConfigFileSchema.parse(raw);
}

test('V-4 回归：无急停、无待办时 processPendingFlattenJobs 必须是纯 no-op（不读账户、不平仓）', async () => {
  const { db, ledger } = freshLedger();
  const broker = makeBroker();
  const live = await loadLive();
  // 本地 3 个正常 OPEN 仓位 + 交易所 3 个持仓
  const symbols = ['AAAUSDT', 'BBBUSDT', 'CCCUSDT'];
  for (const symbol of symbols) {
    ledger.applyFillEvent({
      portfolioId: live.configVersion,
      symbol,
      direction: 'LONG',
      eventType: 'OPEN',
      qtyDelta: 2,
      price: PRICE,
      createdAtMs: NOW,
    });
    broker.positions.set(symbol, { symbol, positionAmt: 2, entryPrice: PRICE });
  }

  const flattener = await makeWideFlattener(broker, ledger, db, live);
  const outcome = await flattener.processPendingFlattenJobs(NOW);

  assert.deepEqual(outcome, { processed: 0, done: 0, retrying: 0 });
  assert.equal(broker.getPositionsCalls, 0, '正常周期性处理绝不能扫描账户');
  for (const symbol of symbols) {
    assert.equal(broker.positions.get(symbol)?.positionAmt, 2, `${symbol} 正常持仓绝不能被平`);
  }
  db.close();
});

test('V-4 回归：急停补扫只接管真正未托管的仓位，本地 OPEN 持仓不得被扫进来', async () => {
  const { db, ledger } = freshLedger();
  const broker = makeBroker();
  const live = await loadLive();

  // 触发急停时读仓失败、本地账本为空 → 一个目标都入不了队，但急停窗口被打开
  broker.failGetPositionsPredicate = () => new Error('positions api timeout');
  const flattener = await makeWideFlattener(broker, ledger, db, live);
  await flattener.triggerEmergencyKill('TEST_V4_GUARD', NOW);
  broker.failGetPositionsPredicate = undefined;

  // 急停之后：交易所出现 A（本地也记为正常 OPEN）与 B（真正未托管）
  const managed = 'AAAUSDT';
  const untracked = 'BBBUSDT';
  ledger.applyFillEvent({
    portfolioId: live.configVersion,
    symbol: managed,
    direction: 'LONG',
    eventType: 'OPEN',
    qtyDelta: 2,
    price: PRICE,
    createdAtMs: NOW,
  });
  broker.positions.set(managed, { symbol: managed, positionAmt: 2, entryPrice: PRICE });
  broker.positions.set(untracked, { symbol: untracked, positionAmt: 3, entryPrice: PRICE });

  await flattener.processPendingFlattenJobs(NOW);
  await flattener.processPendingFlattenJobs(NOW);

  assert.equal(broker.positions.get(untracked), undefined, '真正未托管的仓位必须被平掉');
  assert.equal(
    broker.positions.get(managed)?.positionAmt,
    2,
    '本地 OPEN 的正常持仓绝不能被补扫当成未接管平掉',
  );
  db.close();
});

test('V-4 回归：急停窗口过期后，空队列处理重新回到纯 no-op', async () => {
  const { db, ledger } = freshLedger();
  const broker = makeBroker();
  const live = await loadLive();

  let nowMs = NOW;
  const flattener = await makeWideFlattener(broker, ledger, db, live, () => nowMs);
  broker.failGetPositionsPredicate = () => new Error('down');
  await flattener.triggerEmergencyKill('TEST_V4_WINDOW', nowMs);
  broker.failGetPositionsPredicate = undefined;

  // 窗口（10min）之后仍有持仓，但既无任务也不在急停窗口 → 不得再扫
  nowMs = NOW + 11 * 60_000;
  broker.getPositionsCalls = 0;
  const outcome = await flattener.processPendingFlattenJobs(nowMs);
  assert.deepEqual(outcome, { processed: 0, done: 0, retrying: 0 });
  assert.equal(broker.getPositionsCalls, 0);
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// B7：仿真器保真度自检（防止未来把测试夹具改回「不会出事」的样子）
// ─────────────────────────────────────────────────────────────────────────────

test('B7 仿真器：reduceOnly 无持仓必须被拒（-2022），不得反向开仓', async () => {
  const broker = makeBroker();
  await assert.rejects(
    () =>
      broker.createOrder({
        symbol: SYMBOL,
        side: 'SELL',
        type: 'MARKET',
        quantity: 1,
        reduceOnly: true,
        clientOrderId: 'B7_RO_NO_POS',
      }),
    (error: unknown) => error instanceof BrokerError && error.code === -2022,
  );
  assert.equal(broker.positions.get(SYMBOL), undefined, '被拒的 reduceOnly 单不得留下任何持仓');
});

test('B7 仿真器：reduceOnly 数量超过持仓时按持仓量成交，不得反向', async () => {
  const broker = makeBroker();
  await broker.createOrder({
    symbol: SYMBOL,
    side: 'BUY',
    type: 'MARKET',
    quantity: 1,
    clientOrderId: 'B7_OPEN',
  });
  const closed = await broker.createOrder({
    symbol: SYMBOL,
    side: 'SELL',
    type: 'MARKET',
    quantity: 5,
    reduceOnly: true,
    clientOrderId: 'B7_OVER_CLOSE',
  });
  assert.equal(closed.executedQty, 1, 'reduceOnly 只能吃掉持仓量');
  assert.equal(broker.positions.get(SYMBOL), undefined, '不得反手做空');
});

test('B7 仿真器：撤单竞态确实改变持仓（否则 P0-A 回归测试是假的）', async () => {
  const broker = makeBroker();
  broker.cancelRaceFillsPredicate = () => true;
  const order = await broker.createOrder({
    symbol: SYMBOL,
    side: 'BUY',
    type: 'LIMIT',
    timeInForce: 'GTX',
    price: PRICE,
    quantity: 2,
    clientOrderId: 'B7_RACE',
  });
  assert.equal(order.status, 'NEW');
  await broker.cancelOrder(SYMBOL, 'B7_RACE');
  assert.equal(broker.positions.get(SYMBOL)?.positionAmt, 2, '撤单瞬间成交必须真实改变持仓');
  const snapshot = await broker.queryOrder(SYMBOL, 'B7_RACE');
  assert.equal(snapshot?.status, 'FILLED');
});

test('B7 仿真器：查单失败可注入且不影响持仓真相', async () => {
  const broker = makeBroker();
  broker.failQueryPredicate = () => new Error('boom');
  await assert.rejects(() => broker.queryOrder(SYMBOL, 'anything'));
});