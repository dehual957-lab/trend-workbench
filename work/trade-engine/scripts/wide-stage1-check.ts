/**
 * 宽池 PORT_B 阶段 1 验机工具（0~72h 测试网 / PAPER）。
 *
 * 子命令：
 *   --metrics [--hours 72] [--json]   读取本地账本，验收四项硬指标
 *                                     （裸仓 >5s=0 / 未处理 -4120·-2019=0 / 滑点中位数 ≤12bps / 有完成批次）
 *   --signals [--bars 1] [--top 30]   打印最近若干轮调仓的信号快照（v15）：
 *                                     每个币的 score、三子信号、方向、是否入选以及原因
 *   --universe [--top 120]            只读拉取全市场合约与 24h 行情，打印动态候选池规模
 *   --algo-drill [--symbol ETHUSDT] [--yes]
 *                                     测试网真实参数矩阵探针：
 *                                     最小市价开仓 → closePosition 止损 + 显式 qty 止损 → 查询 → 全部撤销 → 市价平仓归零
 *                                     严禁生产域名；必须显式 --yes；结束时强制清仓。
 *
 * 退出码：0 全部通过；1 存在失败；2 仅 WARN。
 */
import { loadConfig, PRODUCTION_HOST } from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import { WidePortfolioLedger } from '../src/db/wide-ledger.ts';
import { BinanceFuturesBroker } from '../src/brokers/binance-futures.ts';
import { computeWideStage1Metrics } from '../src/acceptance/wide-stage1-metrics.ts';
import { probeWideAlgoProtocol } from '../src/acceptance/wide-algo-probe.ts';

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

interface Args {
  command: 'metrics' | 'universe' | 'signals' | 'algo-drill';
  hours: number;
  top: number;
  bars: number;
  symbol: string;
  json: boolean;
  yes: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    command: 'metrics',
    hours: 72,
    top: 30,
    bars: 1,
    symbol: 'ETHUSDT',
    json: false,
    yes: false,
  };
  const first = argv.find((token) => token.startsWith('--'));
  if (first) {
    const name = first.replace(/^--/, '');
    if (name === 'metrics' || name === 'universe' || name === 'signals' || name === 'algo-drill') {
      args.command = name;
    }
  }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === '--hours') args.hours = Number(argv[++index] ?? '72');
    else if (token === '--top') args.top = Number(argv[++index] ?? '30');
    else if (token === '--bars') args.bars = Number(argv[++index] ?? '1');
    else if (token === '--symbol') args.symbol = (argv[++index] ?? 'ETHUSDT').toUpperCase();
    else if (token === '--json') args.json = true;
    else if (token === '--yes') args.yes = true;
  }
  return args;
}

function setupBroker() {
  const config = loadConfig();
  const broker = new BinanceFuturesBroker({
    apiKey: config.binance.apiKey,
    apiSecret: config.binance.apiSecret,
    baseUrl: config.binance.baseUrl,
    mode: config.mode,
    timeoutMs: config.binance.timeoutMs,
    logger: log,
  });
  return { config, broker };
}

function printMetrics(metrics: ReturnType<typeof computeWideStage1Metrics>): void {
  const med = metrics.slippage.medianAbsBps;
  console.log('\n===== 宽池阶段 1 验收指标 =====');
  console.log(
    `窗口: ${metrics.windowHours}h（${new Date(metrics.fromMs).toISOString()} ~ ${new Date(metrics.generatedAtMs).toISOString()}）`,
  );
  console.log(
    `裸仓: recoveries=${metrics.reconcile.nakedRecoveries} violations(>${metrics.verdict.thresholds.nakedViolationMs}ms)=${metrics.reconcile.nakedViolations} max=${metrics.reconcile.maxNakedMs ?? '-'}ms`,
  );
  console.log(
    `止损失败: total=${metrics.stopSyncFailures.total} unhandled=${metrics.stopSyncFailures.unhandled} byCode=${
      Object.entries(metrics.stopSyncFailures.byCode)
        .map(([code, count]) => `${code}:${count}`)
        .join(',') || '-'
    }`,
  );
  console.log(
    `滑点: samples=${metrics.slippage.samples} median=${med === null ? '-' : `${med.toFixed(2)}bps`} p90=${
      metrics.slippage.p90AbsBps === null ? '-' : `${metrics.slippage.p90AbsBps.toFixed(2)}bps`
    } max=${metrics.slippage.maxAbsBps === null ? '-' : `${metrics.slippage.maxAbsBps.toFixed(2)}bps`}`,
  );
  console.log(
    `批次: total=${metrics.batches.total} done=${metrics.batches.done} aborted=${metrics.batches.aborted} planned=${metrics.batches.plannedOrders} executed=${metrics.batches.executedOrders} minFreshness=${
      metrics.batches.minFreshnessRatio === null ? '-' : `${(metrics.batches.minFreshnessRatio * 100).toFixed(1)}%`
    }`,
  );
  console.log(
    `子单: submitted=${metrics.executionOrders.submitted} errors=${metrics.executionOrders.errors} ` +
      `unknown=${metrics.executionOrders.unknown} rejectedGtx=${metrics.executionOrders.rejectedGtx}` +
      (Object.keys(metrics.executionOrders.errorCodes).length > 0
        ? ` codes=${JSON.stringify(metrics.executionOrders.errorCodes)}`
        : ''),
  );
  console.log(
    `持仓: open=${metrics.positions.open} missingActiveStop=${metrics.positions.missingActiveStop}`,
  );
  const eq = metrics.equity;
  const fmtUsd = (v: number | null) => (v === null ? '-' : v.toFixed(2));
  console.log(
    `权益: portfolio=${eq.portfolioId ?? '-'} mtm=${fmtUsd(eq.mtmEquityUsd)} sizing=${fmtUsd(eq.sizingEquityUsd)}` +
      ` cap=${fmtUsd(eq.equityCapUsd)} capped=${eq.sizingCapped === null ? '-' : eq.sizingCapped ? 'YES' : 'no'}` +
      ` (realized=${fmtUsd(eq.realizedDeltaUsd)} unrealized=${fmtUsd(eq.unrealizedPnlUsd)})`,
  );
  const ex = metrics.exposure;
  console.log(
    `敞口: open=${ex.openPositions} gross=${fmtUsd(ex.grossUsd)} net=${fmtUsd(ex.netUsd)}` +
      ` shortShare=${ex.shortSharePct === null ? '-' : `${ex.shortSharePct.toFixed(1)}%`}`,
  );
  console.log(
    `分解: 信号=${fmtUsd(ex.realizedSignalPnlUsd)} 费=${fmtUsd(ex.realizedFeeUsd)}` +
      ` 资金费=${fmtUsd(ex.realizedFundingUsd)} 滑点≈${fmtUsd(ex.estimatedSlippageCostUsd)}`,
  );
  for (const warning of metrics.verdict.warnings) console.log(`[WARN] ${warning}`);
  for (const failure of metrics.verdict.failures) console.log(`[FAIL] ${failure}`);
  console.log(`结论: ${metrics.verdict.pass ? 'PASS' : 'FAIL'}`);
}

async function runMetrics(args: Args): Promise<number> {
  // 纯本地账本验收，不需要交易所连接或 API Key。
  const config = loadConfig();
  const db = openDatabase({ filePath: config.dbPath });
  migrate(db, { nowMs: Date.now() });
  const metrics = computeWideStage1Metrics(db, {
    windowHours: args.hours,
    accountEquityUsd: config.live.accountEquityUsd,
    equityCapUsd: config.live.equityCapUsd ?? null,
    portfolioId: config.live.configVersion || undefined,
  });
  db.close();
  if (args.json) {
    console.log(JSON.stringify(metrics, null, 2));
  } else {
    printMetrics(metrics);
  }
  if (metrics.verdict.failures.length > 0) return 1;
  if (metrics.verdict.warnings.length > 0) return 2;
  return 0;
}

async function runSignals(args: Args): Promise<number> {
  // 纯本地账本读取，不需要交易所连接或 API Key。
  const config = loadConfig();
  const portfolioId = config.live.configVersion;
  const db = openDatabase({ filePath: config.dbPath });
  migrate(db, { nowMs: Date.now() });
  const ledger = new WidePortfolioLedger(db);
  const bars = ledger.listRecentSignalBars(portfolioId, Math.max(1, args.bars));
  if (bars.length === 0) {
    db.close();
    console.error(`[signals] 组合 ${portfolioId} 尚无信号快照（v15 起才会记录）。`);
    return 1;
  }

  const fmt = (value: number | null, digits = 2) =>
    value === null || !Number.isFinite(value) ? '-' : value.toFixed(digits);

  for (const barCloseMs of bars) {
    const rows = ledger.listSignalSnapshot(portfolioId, barCloseMs);
    const selected = rows.filter((row) => row.selected === 1);
    const longs = selected.filter((row) => row.side > 0).length;
    const shorts = selected.filter((row) => row.side < 0).length;
    const reasons = new Map<string, number>();
    for (const row of rows) reasons.set(row.reason, (reasons.get(row.reason) ?? 0) + 1);
    const reasonText = [...reasons.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([reason, count]) => `${reason}=${count}`)
      .join(' ');

    console.log(`\n===== 信号快照 ${new Date(barCloseMs).toISOString()} =====`);
    console.log(`组合: ${portfolioId}  评估 ${rows.length} 币  入选 ${selected.length}（多 ${longs} / 空 ${shorts}）`);
    console.log(`原因: ${reasonText}`);
    console.log('');
    console.log('  #  SYMBOL        SCORE  TSTAT   EMA   DONCH  SIDE SEL  WEIGHT   REASON');
    for (const [index, row] of rows.slice(0, Math.max(1, args.top)).entries()) {
      const side = row.side > 0 ? '+1' : row.side < 0 ? '-1' : ' 0';
      console.log(
        `  ${String(index + 1).padStart(2)}  ${row.symbol.padEnd(12)} ` +
          `${fmt(row.score).padStart(6)} ${fmt(row.tstat, 1).padStart(6)} ${fmt(row.ema_cross, 1).padStart(5)} ` +
          `${fmt(row.donch_pos, 1).padStart(6)}  ${side.padStart(3)}  ${row.selected ? ' Y' : ' n'}  ` +
          `${row.weight.toFixed(4).padStart(6)}   ${row.reason}`,
      );
    }
  }
  db.close();
  return 0;
}

async function runUniverse(args: Args): Promise<number> {
  const { broker } = setupBroker();
  if (!broker.getAllSymbolFilters || !broker.get24hrTickers) {
    console.error('[universe] broker 缺少 getAllSymbolFilters/get24hrTickers');
    return 1;
  }
  const [filters, tickers] = await Promise.all([broker.getAllSymbolFilters(), broker.get24hrTickers()]);
  const tickerBySymbol = new Map(tickers.map((ticker) => [ticker.symbol, ticker]));
  const eligible = [...filters.values()].filter(
    (filter) =>
      filter.status === 'TRADING' &&
      (filter.contractType === undefined || filter.contractType === 'PERPETUAL') &&
      (filter.quoteAsset === undefined ? filter.symbol.endsWith('USDT') : filter.quoteAsset === 'USDT'),
  );
  const ranked = eligible
    .map((filter) => ({
      symbol: filter.symbol,
      quoteVolume: tickerBySymbol.get(filter.symbol)?.quoteVolume ?? 0,
      minNotional: filter.minNotional,
    }))
    .sort((a, b) => b.quoteVolume - a.quoteVolume || a.symbol.localeCompare(b.symbol));
  const top = ranked.slice(0, Math.max(1, args.top));
  const result = {
    totalSymbols: filters.size,
    eligibleUsdtPerpetual: eligible.length,
    tickers: tickers.length,
    top: args.top,
    topSymbols: top.slice(0, 20).map((item) => item.symbol),
    topGrossQuoteVolumeUsd: top.reduce((sum, item) => sum + item.quoteVolume, 0),
    minNotionalAbove100: top.filter((item) => item.minNotional > 100).map((item) => item.symbol),
  };
  console.log(JSON.stringify(result, null, 2));
  return eligible.length >= 20 ? 0 : 1;
}

async function runAlgoDrill(args: Args): Promise<number> {
  const { config, broker } = setupBroker();
  const baseUrl = config.binance.baseUrl;
  if (baseUrl.includes(PRODUCTION_HOST)) {
    console.error(`[algo-drill] 拒绝执行：baseUrl=${baseUrl} 是生产域名。该探针只允许测试网。`);
    return 1;
  }
  if (config.mode !== 'PAPER') {
    console.error(`[algo-drill] 拒绝执行：mode=${config.mode}。探针只允许 PAPER/测试网。`);
    return 1;
  }
  if (!args.yes) {
    console.error('[algo-drill] 会真实下测试网订单。确认请追加 --yes。');
    return 1;
  }

  const outcome = await probeWideAlgoProtocol(broker, { symbol: args.symbol });
  for (const step of outcome.results) {
    log(`[algo-drill] ${step.ok ? 'PASS' : 'FAIL'} ${step.step}: ${step.detail}${step.code === null ? '' : ` (code=${step.code})`}`);
  }
  console.log(JSON.stringify({ baseUrl, ...outcome }, null, 2));
  return outcome.pass ? 0 : 1;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  let code = 1;
  if (args.command === 'metrics') code = await runMetrics(args);
  else if (args.command === 'signals') code = await runSignals(args);
  else if (args.command === 'universe') code = await runUniverse(args);
  else code = await runAlgoDrill(args);
  process.exitCode = code;
}

await main();