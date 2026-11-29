/**
 * Testnet 联调实录脚本（契约 §六 Stage 1 交付项 4）。
 *
 * 子命令：
 *   --status                          交易所持仓 / 挂单 / 权益
 *   --decide [--mode replay|live]     用真实 DeepSeek 产出 ai_decisions（含至少一条 HOLD）
 *   --execute --decision-id N         按某条 EXECUTED 决策在 Testnet 真实下单并挂保护单
 *   --drill                           链路演练：最小名义价值下单 + 保护单（决策行显式标注 DRILL）
 *   --receipts --intent-id N          打印本地订单映射 + 交易所原始回执
 *   --flatten                         市价平掉全部持仓
 *
 * 历史回放（--mode replay）会把该 K 线收盘价当作参考价/盘口，
 * 因此得到的是「收线瞬间」的决策；--mode live 才用实时盘口（只对最新已收盘 K 线有效）。
 */
import fs from 'node:fs';
import path from 'node:path';

import { loadConfig, enabledSymbols } from '../src/config.ts';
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
      log(`[linkup] 平仓结算 ${event.symbol} net=${event.pnlUsd.toFixed(4)} (${event.netPnlBps.toFixed(1)}bps)`);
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
    const rows = ledger.ordersForIntent(db, args.intentId);
    const payload: unknown[] = [];
    for (const row of rows) {
      const live = await broker.queryOrder(row.client_order_id.split('_').slice(0, 4).join('_'), row.client_order_id).catch(() => null);
      payload.push({
        local: row,
        exchange: live,
      });
    }
    console.log(JSON.stringify({ intentId: args.intentId, orders: payload }, null, 2));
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
          planStopLoss: plan.stopLoss,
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
    console.log(JSON.stringify({ outcome, receiptsFile: file, outcomeSummary: { status: outcome.status, filledQty: outcome.filledQty, avgEntryPrice: outcome.avgEntryPrice, stopLossOrderId: outcome.stopLossOrderId, tpOrders: outcome.tpOrders, nakedMs: outcome.nakedMs } }, null, 2));
    db.close();
    return;
  }

  throw new Error(`未知子命令: ${args.command}`);
}

await run();

