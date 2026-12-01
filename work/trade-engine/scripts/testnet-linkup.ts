/**
 * Testnet 联调实录脚本（契约 §六 Stage 1 交付项 4）。
 *
 * 子命令：
 *   --status                          交易所持仓 / 挂单 / 权益
 *   --decide [--mode replay|live]     用真实 DeepSeek 产出 ai_decisions（含至少一条 HOLD）
 *   --execute --decision-id N         按某条 EXECUTED 决策在 Testnet 真实下单并挂保护单
 *   --drill                           链路演练：最小名义价值下单 + 保护单（决策行显式标注 DRILL）
 *   --live-micro-drill                实盘点火：SOLUSDT 最小名义（≤10 USDT）开仓 → 保护单 → 立即平仓，
 *                                     硬编码符号与名义上限，只允许 LIVE + 生产域名
 *   --receipts --intent-id N          打印本地订单映射 + 交易所原始回执
 *   --flatten                         市价平掉全部持仓
 *
 * 历史回放（--mode replay）会把该 K 线收盘价当作参考价/盘口，
 * 因此得到的是「收线瞬间」的决策；--mode live 才用实时盘口（只对最新已收盘 K 线有效）。
 */
import fs from 'node:fs';
import path from 'node:path';

import { loadConfig, enabledSymbols, PRODUCTION_HOST } from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import * as ledger from '../src/db/ledger.ts';
import { BinanceFuturesBroker } from '../src/brokers/binance-futures.ts';
import type { ExchangeSymbolFilters, Kline } from '../src/brokers/types.ts';
import { DeepSeekClient } from '../src/ai/deepseek-client.ts';
import { buildAiFeatureSnapshot } from '../src/scanner/feature-builder.ts';
import { RiskLedger, evaluateGate, gateLimitsFrom } from '../src/risk/guard.ts';
import { ceilToIncrement, floorToIncrement, roundStopForSide, roundTargetForSide, sizePosition } from '../src/risk/position-sizer.ts';
import { ExecutionEngine } from '../src/execution/engine.ts';
import { Reconciler } from '../src/execution/reconciler.ts';
import { applyProtectiveStopUpdate } from '../src/execution/trailing-stop.ts';
import { insertEngineEvent } from '../src/db/audit.ts';

interface Args {
  command: string;
  symbol: string | null;
  bars: number;
  want: number;
  mode: 'replay' | 'live';
  decisionId: number | null;
  intentId: number | null;
  dryRun: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { command: 'status', symbol: null, bars: 12, want: 2, mode: 'replay', decisionId: null, intentId: null, dryRun: false };
  const first = argv.find((token) => token.startsWith('--'));
  if (first) args.command = first.replace(/^--/, '');
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === '--symbol') args.symbol = argv[++index] ?? null;
    else if (token === '--bars') args.bars = Number(argv[++index] ?? '12');
    else if (token === '--want') args.want = Number(argv[++index] ?? '2');
    else if (token === '--mode') args.mode = (argv[++index] ?? 'replay') === 'live' ? 'live' : 'replay';
    else if (token === '--decision-id') args.decisionId = Number(argv[++index] ?? '0');
    else if (token === '--intent-id') args.intentId = Number(argv[++index] ?? '0');
    else if (token === '--dry-run') args.dryRun = true;
  }
  return args;
}

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

function setup() {
  const config = loadConfig();
  const db = openDatabase({ filePath: config.dbPath });
  migrate(db);
  const broker = new BinanceFuturesBroker({
    apiKey: config.binance.apiKey,
    apiSecret: config.binance.apiSecret,
    baseUrl: config.binance.baseUrl,
    mode: config.mode,
    timeoutMs: config.binance.timeoutMs,
    logger: log,
  });
  const deepseek = new DeepSeekClient({
    apiKey: config.ai.apiKey,
    baseUrl: config.ai.baseUrl,
    model: config.ai.model,
    timeoutMs: config.ai.timeoutMs,
    temperature: config.ai.temperature,
    maxTokens: config.ai.maxTokens,
    promptVersion: config.ai.promptVersion,
    jsonMode: config.ai.jsonMode,
    sessionHeader: config.ai.sessionHeader,
    extraHeaders: config.ai.extraHeaders,
    logger: log,
  });
  const riskLedger = new RiskLedger(db, {
    initialEquityUsd: config.live.accountEquityUsd,
    maxDailyLossPct: config.live.maxDailyLossPct,
    maxTotalDrawdownPct: config.live.maxTotalDrawdownPct,
    maxConsecutiveLosses: config.live.maxConsecutiveLosses,
    cooldownHours: config.live.cooldownHours,
  });
  const engine = new ExecutionEngine({
    db,
    broker,
    mode: config.mode,
    logger: log,
    alert: (level, title, detail) => log(`[alert][${level}] ${title} :: ${detail}`),
    stopLossRetries: config.live.protection.stopLossRetries,
    retryDelayMs: config.live.protection.retryDelayMs,
    workingType: config.live.protection.workingType,
    nakedPositionMaxMs: config.live.protection.nakedPositionMaxMs,
    onClosed: (event) => {
      ledger.settleDecision(db, event.decisionId, {
        labelSource: config.mode === 'LIVE' ? 'LIVE_FILL' : 'PAPER_FILL',
        netPnlBps: event.netPnlBps,
        mfeBps: null,
        maeBps: null,
        settledAtMs: event.nowMs,
      });
      log(`[linkup] 平仓结算 ${event.symbol} gross=${event.grossPnlUsd.toFixed(4)} fee=${event.feeUsd.toFixed(6)}(${event.feeSource}) funding=${event.fundingUsd.toFixed(6)}(${event.fundingSource}) net=${event.pnlUsd.toFixed(4)} (${event.netPnlBps.toFixed(1)}bps)`);
    },
  });
  const reconciler = new Reconciler({ db, broker, engine, logger: log, alert: (level, title, detail) => log(`[alert][${level}] ${title} :: ${detail}`) });
  return { config, db, broker, deepseek, riskLedger, engine, reconciler };
}

async function printStatus(broker: BinanceFuturesBroker): Promise<void> {
  const account = await broker.getAccount();
  const positions = (await broker.getPositions()).filter((position) => Math.abs(position.positionAmt) > 0);
  const orders = await broker.getOpenOrders();
  console.log(
    JSON.stringify(
      {
        baseUrl: broker.baseHost,
        account: { equity: account.totalEquityUsd, wallet: account.walletBalanceUsd, available: account.availableUsd },
        positions,
        openOrders: orders,
      },
      null,
      2,
    ),
  );
}

// ── 实盘最小仓位点火（硬编码敞口上限，不触碰全局安全门）──────────────
/** 只允许这一个标的与这一个名义上限；不要在运行时放宽。 */
const LIVE_MICRO_SYMBOL = 'SOLUSDT';
const LIVE_MICRO_MAX_NOTIONAL_USD = 10;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function runLiveMicroDrill(ctx: ReturnType<typeof setup>): Promise<void> {
  const { config, db, broker, engine, reconciler } = ctx;
  if (config.mode !== 'LIVE') {
    throw new Error('--live-micro-drill 只允许在 LIVE 模式下运行（当前 mode=' + config.mode + '）');
  }
  if (config.binance.baseUrl !== `https://${PRODUCTION_HOST}`) {
    throw new Error(`--live-micro-drill 必须指向生产域名 ${PRODUCTION_HOST}，当前 ${config.binance.baseUrl}`);
  }

  const symbol = LIVE_MICRO_SYMBOL;
  const positions = await broker.getPositions();
  const openPositions = positions.filter((position) => Math.abs(position.positionAmt) > 0);
  if (openPositions.length > 0) {
    throw new Error(
      `账户已有持仓，拒绝点火：${openPositions.map((position) => `${position.symbol}:${position.positionAmt}`).join(', ')}`,
    );
  }
  const openOrders = await broker.getOpenOrders();
  if (openOrders.length > 0) {
    throw new Error(`账户已有 ${openOrders.length} 张挂单，拒绝点火（先人工清空）`);
  }

  const symbolPosition = positions.find((position) => position.symbol === symbol);
  const leverageOk = symbolPosition?.leverage === config.live.leverage;
  const isolated = (symbolPosition?.marginType ?? '').toUpperCase() === 'ISOLATED';
  if (!leverageOk || !isolated) {
    throw new Error(
      `${symbol} 杠杆/保证金未确认为 ${config.live.leverage}× ISOLATED（leverage=${symbolPosition?.leverage} marginType=${symbolPosition?.marginType}）`,
    );
  }
  const positionMode = await broker.getPositionMode?.();
  if (positionMode !== 'ONE_WAY') {
    throw new Error(`${symbol} 持仓模式=${positionMode ?? 'UNKNOWN'}，要求 ONE_WAY`);
  }

  const filter = (await broker.getSymbolFilters([symbol])).get(symbol)!;
  const premium = await broker.getPremiumIndex(symbol);
  const book = await broker.getBookTicker(symbol);
  const markPrice = book.bidPrice > 0 && book.askPrice > 0 ? (book.bidPrice + book.askPrice) / 2 : premium.markPrice;
  const qty = Math.max(
    floorToIncrement(filter.minQty, filter.stepSize),
    ceilToIncrement(filter.minNotional / markPrice, filter.stepSize),
  );
  const notionalUsd = qty * markPrice;
  if (!(notionalUsd > 0) || notionalUsd > LIVE_MICRO_MAX_NOTIONAL_USD) {
    throw new Error(
      `最小可下单名义 ${notionalUsd.toFixed(4)} USDT 超过硬上限 ${LIVE_MICRO_MAX_NOTIONAL_USD} USDT，拒绝点火`,
    );
  }

  const direction: 'LONG' = 'LONG';
  const stopPrice = roundStopForSide(direction, markPrice * (1 - 0.01), filter.tickSize);
  const tp1 = roundTargetForSide(direction, markPrice * (1 + 0.02), filter.tickSize);
  const barSec = Math.floor(Date.now() / 1000);
  const riskUsd = qty * Math.abs(markPrice - stopPrice);

  const createdAtMs = Date.now();
  const inserted = ledger.insertDecision(db, {
    decisionHash: `live-micro-drill-${Date.now()}`,
    symbol,
    timeframe: '1h',
    closedBarTimeMs: barSec * 1000,
    modelId: 'linkup-drill',
    promptVersion: config.ai.promptVersion,
    latencyMs: 0,
    planDirection: direction,
    planEntryMid: markPrice,
    planStopLoss: stopPrice,
    planTp1: tp1,
    planTp2: null,
    inputSnapshotJson: JSON.stringify({
      drill: 'LIVE_MICRO_DRILL',
      symbol,
      markPrice,
      bid: book.bidPrice,
      ask: book.askPrice,
      qty,
      notionalUsd,
      maxNotionalUsd: LIVE_MICRO_MAX_NOTIONAL_USD,
    }),
    rawResponseText: null,
    aiAction: direction,
    aiConfidence: 1,
    aiSizeMultiplier: 1,
    aiTpMode: 'TP1_FULL',
    aiRiskFlagsJson: JSON.stringify(['LIVE_MICRO_DRILL']),
    aiReasoning:
      'LIVE MICRO DRILL：仅用于验证实盘签名、1× 逐仓、服务器端 STOP_MARKET 与平仓撤单链路，不代表模型判断，也不计入策略统计。',
    finalGateStatus: 'EXECUTED',
    rejectReason: 'DRILL_MODE: live-micro-drill 由脚本构造，非 DeepSeek 输出',
    createdAtMs,
  });

  log(
    `[live-drill] 计划 symbol=${symbol} direction=${direction} mark=${markPrice} qty=${qty} notional=${notionalUsd.toFixed(4)} USDT stop=${stopPrice} tp1=${tp1}`,
  );

  await reconciler.runStartup();
  const outcome = await engine.execute({
    decisionId: inserted.id,
    symbol,
    direction,
    markPrice,
    qty,
    stopPrice,
    tp1,
    tp2: null,
    tpMode: 'TP1_FULL',
    filters: filter,
    riskUsd,
    barSec,
  });
  log(`[live-drill] 执行结果 ${outcome.status}: ${outcome.detail}`);

  if (!outcome.intentId || outcome.status !== 'PROTECTED') {
    // 只要成交了就必须试图平掉，绝不留裸仓
    if (outcome.intentId && outcome.filledQty > 0) {
      await engine.flattenPosition({
        intentId: outcome.intentId,
        symbol,
        direction,
        qty: outcome.filledQty,
        reason: 'EMERGENCY_CLOSE',
        nowMs: Date.now(),
      });
    }
    throw new Error(`点火未拿到完整保护：status=${outcome.status} detail=${outcome.detail}`);
  }

  const intentId = outcome.intentId;
  const localOrders = ledger.ordersForIntent(db, intentId);
  const exchangeOrders: Record<string, unknown> = {};
  for (const row of localOrders) {
    exchangeOrders[row.role] = await broker.queryOrder(symbol, row.client_order_id).catch(() => null);
  }
  await sleep(2000);
  const protectedOrders = await broker.getOpenOrders(symbol);
  const protectedPosition = (await broker.getPositions(symbol)).find((position) => Math.abs(position.positionAmt) > 0) ?? null;

  // 立即平仓并撤销兄弟挂单（走同一条 reduceOnly 路径）
  const flattened = await engine.flattenPosition({
    intentId,
    symbol,
    direction,
    qty: outcome.filledQty,
    reason: 'MANUAL',
    nowMs: Date.now(),
  });
  await sleep(1500);

  let remainingPositionAmt =
    (await broker.getPositions(symbol)).find((position) => position.symbol === symbol)?.positionAmt ?? 0;
  let remainingOrders = await broker.getOpenOrders(symbol);
  if (Math.abs(remainingPositionAmt) > 0 || remainingOrders.length > 0) {
    await broker.cancelAllOpenOrders(symbol).catch(() => {});
    await sleep(1000);
    remainingPositionAmt =
      (await broker.getPositions(symbol)).find((position) => position.symbol === symbol)?.positionAmt ?? 0;
    remainingOrders = await broker.getOpenOrders(symbol);
  }

  const closedIntent = ledger.getIntent(db, intentId);
  const closedOrders = ledger.ordersForIntent(db, intentId);
  const userTrades = await broker.getUserTrades?.(symbol, {
    startTimeMs: createdAtMs - 60_000,
    endTimeMs: Date.now(),
    limit: 1000,
  });

  const evidence = {
    generatedAt: new Date().toISOString(),
    mode: config.mode,
    baseUrl: config.binance.baseUrl,
    symbol,
    decisionId: inserted.id,
    intentId,
    notionalUsd,
    maxNotionalUsd: LIVE_MICRO_MAX_NOTIONAL_USD,
    outcome,
    receiptsBeforeClose: { localOrders, exchangeOrders, openOrders: protectedOrders, position: protectedPosition },
    flattened,
    final: {
      remainingPositionAmt,
      remainingOrders,
      intent: closedIntent
        ? {
            state: closedIntent.state,
            realizedPnlUsd: closedIntent.realized_pnl_usd,
            realizedFeeUsd: closedIntent.realized_fee_usd,
            realizedFundingUsd: closedIntent.realized_funding_usd,
          }
        : null,
      localOrders: closedOrders,
      userTrades: userTrades ?? null,
    },
  };

  const outDir = path.resolve(config.engineRoot, 'logs', 'linkup');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(outDir, `live-micro-drill-${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify(evidence, null, 2), 'utf8');

  if (!flattened || Math.abs(remainingPositionAmt) > 0) {
    throw new Error(`平仓未完成：flattened=${flattened} positionAmt=${remainingPositionAmt}（必须人工介入）`);
  }
  if (remainingOrders.length > 0) {
    throw new Error(`仍有 ${remainingOrders.length} 张挂单未撤销`);
  }
  if (!(Number(closedIntent?.realized_fee_usd ?? 0) > 0)) {
    log('[live-drill] WARN 真实手续费未回填（可能尚未结算），请检查 userTrades 与账本');
  }

  console.log(
    JSON.stringify(
      {
        evidenceFile: file,
        symbol,
        notionalUsd,
        filledQty: outcome.filledQty,
        avgEntryPrice: outcome.avgEntryPrice,
        stopLossOrderId: outcome.stopLossOrderId,
        tpOrders: outcome.tpOrders,
        nakedMs: outcome.nakedMs,
        realizedPnlUsd: closedIntent?.realized_pnl_usd ?? null,
        realizedFeeUsd: closedIntent?.realized_fee_usd ?? null,
        realizedFundingUsd: closedIntent?.realized_funding_usd ?? null,
        positionAmtAfter: remainingPositionAmt,
        openOrdersAfter: remainingOrders.length,
      },
      null,
      2,
    ),
  );
}

const LIVE_C1_MAX_NOTIONAL_USD = 15;

/**
 * C1 全链路实盘微额点火（SOLUSDT ~$12，硬上限 $15）：
 *   1. 开仓 1× 逐仓 SOLUSDT（TRAILING_ONLY）+ 挂初始 _SL；
 *   2. 0ms 裸奔移动止损收紧（_SLR1，验证先挂新单再撤旧单）；
 *   3. 50% 锁利减仓（_T1，~$6）+ 立即缩量重挂止损（_SLR2，剩余 ~$6）+ Reconciler 零误差验真；
 *   4. 市价平掉剩余 50%（DONCHIAN_HALF）+ 撤残留挂单 + Reconciler 清零 + userTrades 多腿回填。
 */
async function runLiveC1Drill(ctx: ReturnType<typeof setup>): Promise<void> {
  const { config, db, broker, engine, reconciler } = ctx;
  const symbol = 'SOLUSDT';

  if (config.mode !== 'LIVE') {
    throw new Error(`live-c1-drill 只允许在 LIVE 模式运行，当前 mode=${config.mode}`);
  }
  const host = new URL(config.binance.baseUrl).hostname.toLowerCase();
  if (host !== PRODUCTION_HOST) {
    throw new Error(`live-c1-drill 必须指向 ${PRODUCTION_HOST}，当前为 ${host}`);
  }

  const positions = await broker.getPositions();
  const nonZero = positions.filter((position) => Math.abs(position.positionAmt) > 0);
  if (nonZero.length > 0) {
    throw new Error(
      `账户已有 ${nonZero.length} 个实盘持仓（${nonZero.map((p) => `${p.symbol}:${p.positionAmt}`).join(',')}），拒绝点火`,
    );
  }
  const openOrders = await broker.getOpenOrders();
  if (openOrders.length > 0) {
    throw new Error(`账户已有 ${openOrders.length} 张挂单，拒绝点火（先人工清空）`);
  }

  await broker.ensurePositionModeOneWay();
  await broker.ensureIsolated(symbol);
  await broker.ensureLeverage(symbol, config.live.leverage);

  const filterMap = await broker.getSymbolFilters([symbol]);
  const filter = filterMap.get(symbol)!;
  reconciler.seedFilters(filterMap);

  const premium = await broker.getPremiumIndex(symbol);
  const book = await broker.getBookTicker(symbol);
  const markPrice = book.bidPrice > 0 && book.askPrice > 0 ? (book.bidPrice + book.askPrice) / 2 : premium.markPrice;

  // 确保 50% 减仓腿与剩余 50% 腿均超过 minNotional（留 15% 余量防波动），总名义约 $12（<= $15 硬上限）
  const halfQty = Math.max(
    floorToIncrement(filter.minQty, filter.stepSize),
    ceilToIncrement((filter.minNotional * 1.15) / markPrice, filter.stepSize),
  );
  const qty = floorToIncrement(halfQty * 2, filter.stepSize);
  const notionalUsd = qty * markPrice;
  if (!(notionalUsd > 0) || notionalUsd > LIVE_C1_MAX_NOTIONAL_USD) {
    throw new Error(`C1 点火名义 ${notionalUsd.toFixed(4)} USDT 超出硬上限 ${LIVE_C1_MAX_NOTIONAL_USD} USDT`);
  }

  const direction: 'LONG' = 'LONG';
  const initStop = roundStopForSide(direction, markPrice * (1 - 0.02), filter.tickSize);
  const refTp1 = roundTargetForSide(direction, markPrice * (1 + 0.06), filter.tickSize);
  const barSec = Math.floor(Date.now() / 1000);
  const createdAtMs = Date.now();
  const traceId = `live-c1-drill-${createdAtMs}`;

  const inserted = ledger.insertDecision(db, {
    traceId,
    decisionHash: traceId,
    symbol,
    timeframe: '4h',
    closedBarTimeMs: barSec * 1000,
    modelId: 'strategy:chan_trend_c1_4h',
    promptVersion: config.ai.promptVersion,
    latencyMs: 0,
    planDirection: direction,
    planEntryMid: markPrice,
    planStopLoss: initStop,
    planTp1: refTp1,
    planTp2: null,
    inputSnapshotJson: JSON.stringify({
      drill: 'LIVE_C1_FULL_CHAIN_DRILL',
      donchianTrend: { strategy: 'chan_trend_c1_4h', upper: markPrice, lower: initStop, htfDirection: 'long', atr14: markPrice * 0.01, barsUsed: 420 },
      symbol,
      markPrice,
      qty,
      halfQty,
      notionalUsd,
    }),
    rawResponseText: null,
    aiAction: direction,
    aiConfidence: 1,
    aiSizeMultiplier: 1,
    aiTpMode: 'TRAILING_ONLY',
    aiRiskFlagsJson: JSON.stringify(['LIVE_C1_DRILL']),
    aiReasoning: 'LIVE C1 DRILL：验证实盘开仓 → _SL → 0ms _SLR1 移动止损 → _T1 50% 半仓锁利 + _SLR2 缩量止损 → DONCHIAN_HALF 剩余平仓全链路。',
    finalGateStatus: 'EXECUTED',
    rejectReason: 'DRILL_MODE: live-c1-drill 由脚本构造，非策略自然信号',
    createdAtMs,
  });

  log(`[c1-drill] Step 1/5 开仓 ${symbol} LONG qty=${qty} (~$${notionalUsd.toFixed(2)}) mark=${markPrice} initStop=${initStop}`);
  await reconciler.runStartup();

  let intentId: number | null = null;
  let step1Outcome: Awaited<ReturnType<ExecutionEngine['execute']>> | null = null;
  let step2Ratchet: Awaited<ReturnType<typeof applyProtectiveStopUpdate>> | null = null;
  let step3Trim: Awaited<ReturnType<ExecutionEngine['executePartialTrim']>> | null = null;
  let step4Resize: Awaited<ReturnType<typeof applyProtectiveStopUpdate>> | null = null;
  let step4Reconcile: Awaited<ReturnType<Reconciler['runCycle']>> | null = null;
  let step5Flattened = false;
  let step5Reconcile: Awaited<ReturnType<Reconciler['runCycle']>> | null = null;

  try {
    step1Outcome = await engine.execute({
      decisionId: inserted.id,
      symbol,
      direction,
      markPrice,
      qty,
      stopPrice: initStop,
      tp1: refTp1,
      tp2: null,
      tpMode: 'TRAILING_ONLY',
      filters: filter,
      riskUsd: qty * Math.abs(markPrice - initStop),
      barSec,
    });
    intentId = step1Outcome.intentId;
    log(`[c1-drill] Step 1 完成 status=${step1Outcome.status} filled=${step1Outcome.filledQty} avg=${step1Outcome.avgEntryPrice} sl=${step1Outcome.stopLossOrderId} nakedMs=${step1Outcome.nakedMs}`);
    if (!intentId || step1Outcome.status !== 'PROTECTED') {
      throw new Error(`Step 1 开仓未获保护: ${step1Outcome.status} ${step1Outcome.detail}`);
    }

    await sleep(2000);

    // Step 2: 0ms 裸奔移动止损收紧 (_SLR1)
    const freshMark2 = (await broker.getPremiumIndex(symbol)).markPrice || markPrice;
    const stopStep2 = roundStopForSide(direction, Math.min(freshMark2 * 0.985, markPrice * 0.985), filter.tickSize);
    const intentBeforeStep2 = ledger.getIntent(db, intentId)!;
    log(`[c1-drill] Step 2/5 移动止损收紧 ${intentBeforeStep2.planned_stop} → ${stopStep2} (mark=${freshMark2})`);
    step2Ratchet = await applyProtectiveStopUpdate({
      db,
      broker,
      intent: intentBeforeStep2,
      candidateStop: stopStep2,
      stopDriver: 'CENTER_PROTECT',
      markPrice: freshMark2,
      positionQty: step1Outcome.filledQty,
      filters: filter,
      workingType: config.live.protection.workingType,
      traceId,
      nowMs: Date.now(),
      logger: log,
    });
    log(`[c1-drill] Step 2 完成 status=${step2Ratchet.status} new=${step2Ratchet.clientOrderId} cancelled=${step2Ratchet.cancelledOldIds.join(',')}`);
    if (step2Ratchet.status !== 'UPDATED') {
      throw new Error(`Step 2 移动止损未更新: ${step2Ratchet.status} ${step2Ratchet.reason}`);
    }

    await sleep(1500);

    // Step 3: 50% 笔背驰锁利减仓 (_T1)
    const freshMark3 = (await broker.getPremiumIndex(symbol)).markPrice || freshMark2;
    log(`[c1-drill] Step 3/5 触发 50% 半仓锁利减仓 qty=${step1Outcome.filledQty} mark=${freshMark3}`);
    step3Trim = await engine.executePartialTrim({
      intentId,
      symbol,
      direction,
      positionQty: step1Outcome.filledQty,
      fraction: 0.5,
      markPrice: freshMark3,
      filters: filter,
      reason: 'live_c1_drill_3r_trim',
      traceId,
      nowMs: Date.now(),
    });
    insertEngineEvent(db, {
      atMs: Date.now(),
      traceId,
      kind: step3Trim.status === 'TRIMMED' ? 'PARTIAL_TRIM_EXECUTED' : 'PARTIAL_TRIM_FALLBACK_TIGHTEN',
      symbol,
      decisionId: inserted.id,
      intentId,
      detail: { ...step3Trim, drill: true },
    });
    log(`[c1-drill] Step 3 完成 status=${step3Trim.status} trimmed=${step3Trim.trimmedQty}@${step3Trim.avgFillPrice} remaining=${step3Trim.remainingQty}`);
    if (step3Trim.status !== 'TRIMMED') {
      throw new Error(`Step 3 半仓减仓未成交: ${step3Trim.status} ${step3Trim.detail}`);
    }

    // Step 4: 立即 0ms 缩量重挂止损 (_SLR2) + Reconciler 验真
    const freshMark4 = (await broker.getPremiumIndex(symbol)).markPrice || freshMark3;
    const stopStep4 = roundStopForSide(direction, Math.min(freshMark4 * 0.988, markPrice * 0.988), filter.tickSize);
    const intentBeforeStep4 = ledger.getIntent(db, intentId)!;
    log(`[c1-drill] Step 4/5 缩量并收紧止损 qty=${step3Trim.remainingQty} stop=${stopStep4}`);
    step4Resize = await applyProtectiveStopUpdate({
      db,
      broker,
      intent: intentBeforeStep4,
      candidateStop: stopStep4,
      stopDriver: 'POST_TRIM_TRAIL_1_8',
      allowSamePriceResize: true,
      markPrice: freshMark4,
      positionQty: step3Trim.remainingQty,
      filters: filter,
      workingType: config.live.protection.workingType,
      traceId,
      nowMs: Date.now(),
      logger: log,
    });
    log(`[c1-drill] Step 4 止损缩量完成 status=${step4Resize.status} new=${step4Resize.clientOrderId} cancelled=${step4Resize.cancelledOldIds.join(',')}`);
    if (step4Resize.status !== 'UPDATED') {
      throw new Error(`Step 4 缩量止损失败: ${step4Resize.status} ${step4Resize.reason}`);
    }

    await sleep(1500);
    step4Reconcile = await reconciler.runCycle('periodic');
    log(`[c1-drill] Step 4 对账结果 clean=${step4Reconcile.clean} blocking=${step4Reconcile.blocking} issues=${step4Reconcile.issues.length}`);

    // Step 5: 平掉剩余 50% (DONCHIAN_HALF) + 终态对账清零
    log(`[c1-drill] Step 5/5 平掉剩余仓位 qty=${step3Trim.remainingQty} reason=DONCHIAN_HALF`);
    insertEngineEvent(db, {
      atMs: Date.now(),
      traceId,
      kind: 'DONCHIAN_HALF_EXIT',
      symbol,
      decisionId: inserted.id,
      intentId,
      detail: { drill: true, remainingQty: step3Trim.remainingQty },
    });
    step5Flattened = await engine.flattenPosition({
      intentId,
      symbol,
      direction,
      qty: step3Trim.remainingQty,
      reason: 'DONCHIAN_HALF',
      nowMs: Date.now(),
    });
    await sleep(1500);
    step5Reconcile = await reconciler.runCycle('periodic');
    log(`[c1-drill] Step 5 完成 flattened=${step5Flattened} clean=${step5Reconcile.clean} blocking=${step5Reconcile.blocking}`);
  } finally {
    // 安全兜底：无论中途是否出错，绝不在实盘留下任何残留仓位或挂单
    const residualPos = (await broker.getPositions(symbol)).find((p) => Math.abs(p.positionAmt) > 0);
    if (residualPos) {
      log(`[c1-drill][CLEANUP] 检测到残留持仓 ${residualPos.positionAmt}，立即市价兜底平仓`);
      if (intentId) {
        await engine.flattenPosition({
          intentId,
          symbol,
          direction: residualPos.positionAmt > 0 ? 'LONG' : 'SHORT',
          qty: Math.abs(residualPos.positionAmt),
          reason: 'EMERGENCY_CLOSE',
          nowMs: Date.now(),
        });
      } else {
        await broker.createOrder({
          symbol,
          side: residualPos.positionAmt > 0 ? 'SELL' : 'BUY',
          type: 'MARKET',
          quantity: Math.abs(residualPos.positionAmt),
          clientOrderId: `tw_c1cleanup_${Date.now()}`,
          reduceOnly: true,
        });
      }
      await sleep(1000);
    }
    const residualOrders = await broker.getOpenOrders(symbol);
    if (residualOrders.length > 0) {
      log(`[c1-drill][CLEANUP] 撤销 ${residualOrders.length} 张残留挂单`);
      await broker.cancelAllOpenOrders(symbol).catch(() => {});
    }
  }

  const finalPositions = (await broker.getPositions(symbol)).filter((p) => Math.abs(p.positionAmt) > 0);
  const finalOrders = await broker.getOpenOrders(symbol);
  const closedIntent = intentId ? ledger.getIntent(db, intentId) : null;
  const localOrders = intentId ? ledger.ordersForIntent(db, intentId) : [];
  const userTrades = await broker.getUserTrades?.(symbol, {
    startTimeMs: createdAtMs - 60_000,
    endTimeMs: Date.now(),
    limit: 1000,
  });

  const evidence = {
    generatedAt: new Date().toISOString(),
    mode: config.mode,
    baseUrl: config.binance.baseUrl,
    symbol,
    decisionId: inserted.id,
    intentId,
    notionalUsd,
    step1Outcome,
    step2Ratchet,
    step3Trim,
    step4Resize,
    step4Reconcile,
    step5Flattened,
    step5Reconcile,
    final: {
      remainingPositions: finalPositions,
      remainingOpenOrders: finalOrders,
      intent: closedIntent,
      localOrders,
      userTrades: userTrades ?? null,
    },
  };

  const outDir = path.resolve(config.engineRoot, 'logs', 'linkup');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(outDir, `live-c1-drill-${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify(evidence, null, 2), 'utf8');

  if (finalPositions.length > 0 || finalOrders.length > 0) {
    throw new Error(`C1 点火结束后存在残留：positions=${finalPositions.length} orders=${finalOrders.length}`);
  }

  console.log(
    JSON.stringify(
      {
        evidenceFile: file,
        symbol,
        notionalUsd: Number(notionalUsd.toFixed(4)),
        decisionId: inserted.id,
        intentId,
        step1Status: step1Outcome?.status,
        step1NakedMs: step1Outcome?.nakedMs,
        step2Stop: step2Ratchet?.nextStop,
        step2ClientOrderId: step2Ratchet?.clientOrderId,
        step3TrimQty: step3Trim?.trimmedQty,
        step3TrimAvgPrice: step3Trim?.avgFillPrice,
        step4ResizeStop: step4Resize?.nextStop,
        step4ResizeClientOrderId: step4Resize?.clientOrderId,
        step4ReconcileClean: step4Reconcile?.clean,
        step5Flattened,
        step5ReconcileClean: step5Reconcile?.clean,
        realizedPnlUsd: closedIntent?.realized_pnl_usd ?? null,
        realizedFeeUsd: closedIntent?.realized_fee_usd ?? null,
        realizedFundingUsd: closedIntent?.realized_funding_usd ?? null,
        userTradesCount: userTrades?.length ?? 0,
        positionAmtAfter: 0,
        openOrdersAfter: 0,
      },
      null,
      2,
    ),
  );
}

async function run(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const { config, db, broker, deepseek, riskLedger, engine, reconciler } = setup();
  log(`[linkup] command=${args.command} mode=${config.mode} base=${config.binance.baseUrl}`);
  await broker.syncTime();

  if (args.command === 'status') {
    await printStatus(broker);
    db.close();
    return;
  }

  if (args.command === 'live-micro-drill') {
    await runLiveMicroDrill({ config, db, broker, deepseek, riskLedger, engine, reconciler });
    db.close();
    return;
  }

  if (args.command === 'live-c1-drill') {
    await runLiveC1Drill({ config, db, broker, deepseek, riskLedger, engine, reconciler });
    db.close();
    return;
  }

  if (args.command === 'flatten') {
    const positions = (await broker.getPositions()).filter((position) => Math.abs(position.positionAmt) > 0);
    for (const position of positions) {
      const direction = position.positionAmt > 0 ? 'LONG' : 'SHORT';
      const intent = ledger.allIntents(db).find((row) => row.symbol === position.symbol && (row.side === 'BUY' ? 'LONG' : 'SHORT') === direction);
      if (!intent) {
        log(`[linkup] ${position.symbol} 无本地意图，跳过（请人工处理）`);
        continue;
      }
      if (args.dryRun) {
        log(`[linkup] dry-run：将平掉 ${position.symbol} ${Math.abs(position.positionAmt)}`);
        continue;
      }
      const ok = await engine.flattenPosition({
        intentId: intent.id,
        symbol: position.symbol,
        direction,
        qty: Math.abs(position.positionAmt),
        reason: 'MANUAL',
        nowMs: Date.now(),
      });
      log(`[linkup] ${position.symbol} 平仓 ${ok ? '成功' : '失败'}`);
    }
    db.close();
    return;
  }

  if (args.command === 'receipts') {
    if (!args.intentId) throw new Error('需要 --intent-id');
    const intent = ledger.getIntent(db, args.intentId);
    if (!intent) throw new Error(`意图 ${args.intentId} 不存在`);
    const rows = ledger.ordersForIntent(db, args.intentId);
    const payload: unknown[] = [];
    for (const row of rows) {
      const live = await broker.queryOrder(intent.symbol, row.client_order_id).catch(() => null);
      payload.push({
        role: row.role,
        clientOrderId: row.client_order_id,
        local: row,
        exchange: live,
        // 交易所原始回执：STOP_MARKET 的 workingType=MARK_PRICE / reduceOnly=true 都在这里
        exchangeRaw: live?.raw ?? null,
      });
    }
    console.log(
      JSON.stringify(
        {
          intentId: args.intentId,
          symbol: intent.symbol,
          intent: {
            state: intent.state,
            side: intent.side,
            plannedEntry: intent.planned_entry,
            netFilledQty: intent.net_filled_qty,
            avgEntryPrice: intent.avg_entry_price,
            realizedPnlUsd: intent.realized_pnl_usd,
            realizedFeeUsd: intent.realized_fee_usd,
            realizedFundingUsd: intent.realized_funding_usd,
          },
          orders: payload,
        },
        null,
        2,
      ),
    );
    db.close();
    return;
  }

  if (args.command === 'decide') {
    const symbols = args.symbol ? [args.symbol] : enabledSymbols(config.live).map((item) => item.symbol);
    const filters = await broker.getSymbolFilters(symbols);
    // --decide 只需要公开行情 + DeepSeek，账户接口缺失（未填 Key）时退回配置权益
    let equityUsd = config.live.accountEquityUsd;
    if (config.live.equitySource === 'EXCHANGE') {
      try {
        const account = await broker.getAccount();
        equityUsd = account.totalEquityUsd;
      } catch (error) {
        log(`[linkup] 账户接口不可用（${(error as Error).message}），权益回退为配置值 ${equityUsd}`);
      }
    }
    const summary: unknown[] = [];
    let executed = 0;
    let holds = 0;

    for (const symbol of symbols) {
      const klines1h = await broker.getKlines(symbol, '1h', config.live.analysisWindowBars + 40);
      const klines4h = await broker.getKlines(symbol, '4h', 200);
      const closed = klines1h.filter((bar) => bar.closed === true);
      const newest = closed.at(-1)!;
      const book = await broker.getBookTicker(symbol);
      const premium = await broker.getPremiumIndex(symbol);
      const liveMid = book.bidPrice > 0 && book.askPrice > 0 ? (book.bidPrice + book.askPrice) / 2 : premium.markPrice;
      const filter = filters.get(symbol)!;

      let attempts = 0;
      for (let offset = 0; offset < args.bars && attempts < args.want + 4; offset += 1) {
        const bar = closed.at(-1 - offset);
        if (!bar) break;
        if (args.mode === 'live' && bar.time !== newest.time) break;
        const referencePrice = args.mode === 'live' ? liveMid : bar.close;
        const bookForBar = args.mode === 'live' ? { bestBid: book.bidPrice, bestAsk: book.askPrice } : { bestBid: bar.close, bestAsk: bar.close };
        const feature = buildAiFeatureSnapshot({
          symbol,
          closedBarTimeMs: bar.time * 1000,
          candles1h: klines1h,
          candles4h: klines4h,
          book: bookForBar,
          fundingRate8h: premium.fundingRate8h,
          account: { equityUsd, hasOpenPosition: ledger.countOpenPositions(db) > 0, dailyRealizedPnlUsd: 0, consecutiveLosses: 0, recentDecisions5: [] },
          promptVersion: config.ai.promptVersion,
          analysisWindowBars: config.live.analysisWindowBars,
          referencePrice,
        });
        // 已经有这条决策（同一 bar/同一 prompt 版本）就跳过，避免重复烧 token
        const existing = ledger.findDecisionByHash(
          db,
          ledger.decisionHash(symbol, '1h', bar.time * 1000, config.ai.promptVersion),
        );
        if (existing) {
          summary.push({ symbol, bar: new Date(bar.time * 1000).toISOString(), mode: args.mode, decisionId: existing.id, skipped: 'DUPLICATE_DECISION_HASH', gate: existing.final_gate_status });
          log(`[linkup] ${symbol} ${new Date(bar.time * 1000).toISOString()} 已有决策 #${existing.id}，跳过`);
          if (existing.final_gate_status === 'EXECUTED') executed += 1;
          else holds += 1;
          continue;
        }
        if (!feature.ok) {
          log(`[linkup] ${symbol} bar=${new Date(bar.time * 1000).toISOString()} 跳过: ${feature.code} ${feature.detail}`);
          continue;
        }
        attempts += 1;
        const aiOutcome = await deepseek.decide(feature.snapshot);
        const plan = feature.plan.plan;
        const entryMid = (plan.entryLow + plan.entryHigh) / 2;
        const verdict = evaluateGate({
          nowMs: Date.now(),
          planDirection: plan.direction,
          planEntryMid: entryMid,
          planEntryLow: plan.entryLow,
          planEntryHigh: plan.entryHigh,
          planStopLoss: plan.stopLoss,
          planTp1: plan.tp1,
          markPrice: referencePrice,
          atr14: feature.snapshot.marketMicrostructure.atr14,
          ai: aiOutcome.decision,
          aiFallback: aiOutcome.usedFallback,
          health: { feedStatus: 'HEALTHY', reconcileStatus: 'CLEAN' },
          risk: riskLedger.snapshot({ equityUsd, unrealizedPnlUsd: 0, openPositions: 0 }, Date.now()),
          limits: gateLimitsFrom(config.live),
          size: (stopPrice) =>
            sizePosition({
              equityUsd,
              riskPerTradePct: config.live.riskPerTradePct,
              maxNotionalPct: config.live.maxNotionalPct,
              roundTripCostPct: config.live.estimatedRoundTripCostPct,
              sizeMultiplier: aiOutcome.decision.sizeMultiplier,
              markPrice: referencePrice,
              stopPrice,
              filters: filter,
            }),
        });
        const inserted = ledger.insertDecision(db, {
          symbol,
          timeframe: '1h',
          closedBarTimeMs: bar.time * 1000,
          modelId: aiOutcome.modelId,
          promptVersion: config.ai.promptVersion,
          latencyMs: Math.round(aiOutcome.latencyMs),
          promptTokens: aiOutcome.promptTokens,
          completionTokens: aiOutcome.completionTokens,
          planDirection: plan.direction,
          planEntryMid: entryMid,
          planStopLoss: plan.stopLoss,
          planTp1: plan.tp1,
          planTp2: plan.tp2,
          inputSnapshotJson: JSON.stringify(feature.snapshot),
          rawResponseText: aiOutcome.rawText,
          aiAction: aiOutcome.decision.action,
          aiConfidence: aiOutcome.decision.confidence,
          aiSizeMultiplier: aiOutcome.decision.sizeMultiplier,
          aiTpMode: aiOutcome.decision.tpMode,
          aiRiskFlagsJson: JSON.stringify(aiOutcome.decision.riskFlags),
          aiReasoning: aiOutcome.decision.reasoning,
          finalGateStatus: verdict.status,
          rejectReason: verdict.reason ? `${verdict.reason}: ${verdict.detail}` : null,
          createdAtMs: Date.now(),
        });
        if (verdict.status === 'EXECUTED') executed += 1;
        else holds += 1;
        const row = {
          symbol,
          bar: new Date(bar.time * 1000).toISOString(),
          mode: args.mode,
          decisionId: inserted.id,
          duplicate: inserted.duplicate,
          planDirection: plan.direction,
          aiAction: aiOutcome.decision.action,
          confidence: aiOutcome.decision.confidence,
          latencyMs: Math.round(aiOutcome.latencyMs),
          modelId: aiOutcome.modelId,
          promptTokens: aiOutcome.promptTokens,
          completionTokens: aiOutcome.completionTokens,
          fallback: aiOutcome.usedFallback,
          gate: verdict.status,
          gateReason: verdict.reason,
          gateDetail: verdict.detail,
          riskFlags: aiOutcome.decision.riskFlags,
          reasoning: aiOutcome.decision.reasoning,
        };
        summary.push(row);
        log(`[linkup] ${symbol} ${row.bar} ai=${row.aiAction}/${row.confidence} gate=${row.gate}${row.gateReason ? `(${row.gateReason})` : ''} id=${row.decisionId}`);
        if (executed >= 1 && holds >= 1 && attempts >= args.want) break;
      }
    }
    console.log(JSON.stringify({ mode: args.mode, executed, holds, decisions: summary }, null, 2));
    db.close();
    return;
  }

  if (args.command === 'execute' || args.command === 'drill') {
    const symbols = args.symbol ? [args.symbol] : enabledSymbols(config.live).map((item) => item.symbol);
    const filters = await broker.getSymbolFilters(symbols);
    const account = await broker.getAccount();
    const equityUsd = config.live.equitySource === 'EXCHANGE' ? account.totalEquityUsd : config.live.accountEquityUsd;

    let decisionRow: ledger.DecisionRow | undefined;
    if (args.command === 'execute') {
      if (!args.decisionId) throw new Error('需要 --decision-id');
      decisionRow = ledger.getDecision(db, args.decisionId);
      if (!decisionRow) throw new Error(`决策 ${args.decisionId} 不存在`);
      if (decisionRow.final_gate_status !== 'EXECUTED') {
        throw new Error(`决策 ${args.decisionId} 的 final_gate_status=${decisionRow.final_gate_status}，不是 EXECUTED，拒绝下单`);
      }
    }

    const symbol = decisionRow?.symbol ?? symbols[0]!;
    const filter: ExchangeSymbolFilters = filters.get(symbol)!;
    const premium = await broker.getPremiumIndex(symbol);
    const book = await broker.getBookTicker(symbol);
    const markPrice = book.bidPrice > 0 && book.askPrice > 0 ? (book.bidPrice + book.askPrice) / 2 : premium.markPrice;

    let direction: 'LONG' | 'SHORT';
    let stopPrice: number;
    let tp1: number;
    let tp2: number | null;
    let qty: number;
    let riskUsd: number;
    let barSec: number;
    let decisionId: number;
    let tpMode: 'TP1_FULL' | 'SPLIT_50_50' = 'TP1_FULL';

    if (decisionRow) {
      direction = decisionRow.plan_direction === 'SHORT' ? 'SHORT' : 'LONG';
      stopPrice = decisionRow.plan_stop_loss;
      tp1 = decisionRow.plan_tp1;
      tp2 = decisionRow.plan_tp2;
      barSec = Math.floor(decisionRow.closed_bar_time_ms / 1000);
      decisionId = decisionRow.id;
      const sizing = sizePosition({
        equityUsd,
        riskPerTradePct: config.live.riskPerTradePct,
        maxNotionalPct: config.live.maxNotionalPct,
        roundTripCostPct: config.live.estimatedRoundTripCostPct,
        sizeMultiplier: decisionRow.ai_size_multiplier ?? 1,
        markPrice,
        stopPrice: roundStopForSide(direction, stopPrice, filter.tickSize),
        filters: filter,
      });
      if (!sizing.ok) throw new Error(`按当前价算仓失败: ${sizing.reason}/${sizing.subReason ?? ''} ${sizing.detail.message}`);
      qty = sizing.qty;
      riskUsd = sizing.riskUsd;
      tpMode = decisionRow.ai_tp_mode === 'SPLIT_50_50' ? 'SPLIT_50_50' : 'TP1_FULL';
    } else {
      // drill：最小名义价值下单，只为验证「下单 → 保护单 → 回执」链路
      const klines1h = await broker.getKlines(symbol, '1h', config.live.analysisWindowBars + 10);
      const klines4h = await broker.getKlines(symbol, '4h', 200);
      const newest = klines1h.filter((bar) => bar.closed === true).at(-1)!;
      const feature = buildAiFeatureSnapshot({
        symbol,
        closedBarTimeMs: newest.time * 1000,
        candles1h: klines1h,
        candles4h: klines4h,
        book: { bestBid: book.bidPrice, bestAsk: book.askPrice },
        fundingRate8h: premium.fundingRate8h,
        account: { equityUsd, hasOpenPosition: false, dailyRealizedPnlUsd: 0, consecutiveLosses: 0, recentDecisions5: [] },
        promptVersion: config.ai.promptVersion,
        referencePrice: markPrice,
      });
      if (!feature.ok) throw new Error(`构建快照失败: ${feature.code} ${feature.detail}`);
      const plan = feature.plan.plan;
      direction = plan.direction;
      barSec = Math.floor(newest.time * 1000 / 1000) + 1; // drill 用 +1 秒，避免与真实决策的 clientOrderId 冲突
      stopPrice = direction === 'LONG' ? markPrice * (1 - 0.01) : markPrice * (1 + 0.01);
      tp1 = direction === 'LONG' ? markPrice * (1 + 0.02) : markPrice * (1 - 0.02);
      tp2 = null;
      qty = Math.max(floorToIncrement(filter.minQty, filter.stepSize), ceilToIncrement(filter.minNotional / markPrice, filter.stepSize));
      riskUsd = qty * (Math.abs(markPrice - stopPrice) + markPrice * config.live.estimatedRoundTripCostPct);
      const inserted = ledger.insertDecision(db, {
        symbol,
        timeframe: '1h',
        closedBarTimeMs: newest.time * 1000,
        modelId: 'linkup-drill',
        promptVersion: config.ai.promptVersion,
        latencyMs: 0,
        planDirection: plan.direction,
        planEntryMid: (plan.entryLow + plan.entryHigh) / 2,
        planStopLoss: stopPrice,
        planTp1: tp1,
        planTp2: null,
        inputSnapshotJson: JSON.stringify(feature.snapshot),
        rawResponseText: null,
        aiAction: direction,
        aiConfidence: 1,
        aiSizeMultiplier: 1,
        aiTpMode: 'TP1_FULL',
        aiRiskFlagsJson: JSON.stringify(['LINKUP_DRILL']),
        aiReasoning: 'LINKUP DRILL：本行仅用于验证 Testnet 下单与服务器端保护单链路，不代表模型判断，也不计入策略统计。',
        finalGateStatus: 'EXECUTED',
        rejectReason: 'DRILL_MODE: linkup-drill 由脚本构造，非 DeepSeek 输出',
        createdAtMs: Date.now(),
      });
      decisionId = inserted.id;
    }

    const roundedStop = roundStopForSide(direction, stopPrice, filter.tickSize);
    const roundedTp1 = roundTargetForSide(direction, tp1, filter.tickSize);
    const payload = {
      symbol,
      direction,
      markPrice,
      qty,
      stopPrice: roundedStop,
      tp1: roundedTp1,
      tp2,
      riskUsd,
      barSec,
      decisionId,
      filters: filter,
    };
    log(`[linkup] ${args.command} 计划: ${JSON.stringify(payload)}`);
    if (args.dryRun) {
      console.log(JSON.stringify({ dryRun: true, payload }, null, 2));
      db.close();
      return;
    }

    await reconciler.runStartup();
    const outcome = await engine.execute({
      decisionId,
      symbol,
      direction,
      markPrice,
      qty,
      stopPrice: roundedStop,
      tp1: roundedTp1,
      tp2,
      tpMode,
      filters: filter,
      riskUsd,
      barSec,
    });
    log(`[linkup] 执行结果 ${outcome.status}: ${outcome.detail}`);

    const receipts: Record<string, unknown> = {};
    if (outcome.intentId) {
      const rows = ledger.ordersForIntent(db, outcome.intentId);
      receipts.localOrders = rows;
      receipts.exchangeOrders = {};
      for (const row of rows) {
        const exchange = await broker
          .queryOrder(symbol, row.client_order_id)
          .catch(() => null);
        (receipts.exchangeOrders as Record<string, unknown>)[row.role] = exchange;
      }
      receipts.openOrders = await broker.getOpenOrders(symbol);
      receipts.positions = (await broker.getPositions(symbol)).filter((position) => Math.abs(position.positionAmt) > 0);
    }
    const outDir = path.resolve(config.engineRoot, 'logs', 'linkup');
    fs.mkdirSync(outDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(outDir, `${args.command}-${stamp}.json`);
    fs.writeFileSync(file, JSON.stringify({ outcome, receipts }, null, 2), 'utf8');
    const stopLossSnapshot = (receipts.exchangeOrders as Record<string, { raw?: unknown; clientOrderId?: string; type?: string; workingType?: string | null; reduceOnly?: boolean; stopPrice?: number; status?: string } | null> | undefined)?.STOP_LOSS ?? null;
    console.log(
      JSON.stringify(
        {
          outcome,
          receiptsFile: file,
          outcomeSummary: {
            status: outcome.status,
            filledQty: outcome.filledQty,
            avgEntryPrice: outcome.avgEntryPrice,
            stopLossOrderId: outcome.stopLossOrderId,
            tpOrders: outcome.tpOrders,
            nakedMs: outcome.nakedMs,
          },
          stopLossReceipt: stopLossSnapshot
            ? {
                clientOrderId: stopLossSnapshot.clientOrderId,
                type: stopLossSnapshot.type,
                workingType: stopLossSnapshot.workingType,
                reduceOnly: stopLossSnapshot.reduceOnly,
                stopPrice: stopLossSnapshot.stopPrice,
                status: stopLossSnapshot.status,
                raw: stopLossSnapshot.raw ?? null,
              }
            : null,
        },
        null,
        2,
      ),
    );
    db.close();
    return;
  }

  throw new Error(`未知子命令: ${args.command}`);
}

await run();

