/**
 * 切换 LIVE 前的自动核验（契约 §六 Stage 1 交付项 5）。
 *
 * 检查项：
 *   1. 配置合法性（mode / leverage / 逐仓 / 单向持仓）
 *   2. 时钟偏差（|serverTime − localTime|，LIVE 门槛 2000ms）
 *   3. 余额与 200U 算仓可行性（用 exchangeInfo 的 minNotional 反算还能不能下单）
 *   4. 杠杆与保证金模式（读交易所真实状态，不改）
 *   5. API Key 提现权限（能读到就必须是禁提现；读不到要明确报「未知」）
 *   6. DeepSeek 连通性与 JSON 模式（--skip-ai 可跳）
 *   7. SQLite 可写 + schema 版本
 *
 * 退出码：0 = 全通过；1 = 有 FAIL；2 = 有 WARN 但无 FAIL。
 */
import { loadConfig, enabledSymbols } from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';
import { currentVersion, migrate } from '../src/db/migrations.ts';
import { BinanceFuturesBroker } from '../src/brokers/binance-futures.ts';
import { DeepSeekClient } from '../src/ai/deepseek-client.ts';
import { sizePosition } from '../src/risk/position-sizer.ts';

type Level = 'PASS' | 'WARN' | 'FAIL';

interface CheckResult {
  name: string;
  level: Level;
  detail: string;
}

const results: CheckResult[] = [];
function add(name: string, level: Level, detail: string): void {
  results.push({ name, level, detail });
  const prefix = level === 'PASS' ? 'PASS' : level === 'WARN' ? 'WARN' : 'FAIL';
  console.log(`[${prefix}] ${name}: ${detail}`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const skipAi = argv.includes('--skip-ai');
  const json = argv.includes('--json');

  let config;
  try {
    config = loadConfig();
    add('配置加载', 'PASS', `mode=${config.mode} base=${config.binance.baseUrl} leverage=${config.live.leverage}× ${config.live.marginType} ${config.live.positionMode}`);
  } catch (error) {
    add('配置加载', 'FAIL', (error as Error).message);
    process.exit(1);
  }

  if (config.mode === 'PAPER') {
    add('模式闸门', 'PASS', `PAPER（${config.binance.baseUrl}）—— 允许联调，禁止真实资金`);
  } else {
    add('模式闸门', process.env.CONFIRM_LIVE_TRADING === 'I_UNDERSTAND_THE_RISK' ? 'PASS' : 'FAIL', 'LIVE 需要 CONFIRM_LIVE_TRADING=I_UNDERSTAND_THE_RISK');
  }

  // ── SQLite ─────────────────────────────────────────────────────────
  try {
    const db = openDatabase({ filePath: config.dbPath });
    migrate(db);
    const version = currentVersion(db);
    db.close();
    add('SQLite 可写', 'PASS', `${config.dbPath} schema v${version}`);
  } catch (error) {
    add('SQLite 可写', 'FAIL', (error as Error).message);
  }

  // ── 交易所 ─────────────────────────────────────────────────────────
  const broker = new BinanceFuturesBroker({
    apiKey: config.binance.apiKey,
    apiSecret: config.binance.apiSecret,
    baseUrl: config.binance.baseUrl,
    mode: config.mode,
    logger: (line) => console.log(`[broker] ${line}`),
  });

  try {
    await broker.ping();
    add('交易所连通', 'PASS', config.binance.baseUrl);
  } catch (error) {
    add('交易所连通', 'FAIL', (error as Error).message);
  }

  let offsetMs: number | null = null;
  try {
    offsetMs = await broker.syncTime();
    const threshold = config.mode === 'LIVE' ? 2000 : 5000;
    add('时钟偏差', Math.abs(offsetMs) <= threshold ? 'PASS' : 'FAIL', `${offsetMs}ms（阈值 ${threshold}ms）`);
  } catch (error) {
    add('时钟偏差', 'FAIL', (error as Error).message);
  }

  const symbols = enabledSymbols(config.live);
  let filters = new Map<string, Awaited<ReturnType<typeof broker.getSymbolFilters>> extends Map<string, infer V> ? V : never>();
  try {
    filters = await broker.getSymbolFilters(symbols.map((item) => item.symbol));
    for (const [symbol, filter] of filters) {
      add(
        `合约规则 ${symbol}`,
        filter.status === 'TRADING' ? 'PASS' : 'FAIL',
        `tick=${filter.tickSize} step=${filter.stepSize} minQty=${filter.minQty} minNotional=${filter.minNotional} status=${filter.status}`,
      );
    }
  } catch (error) {
    add('合约规则', 'FAIL', (error as Error).message);
  }

  let equityUsd = 0;
  try {
    const account = await broker.getAccount();
    equityUsd = account.totalEquityUsd;
    add(
      '账户余额',
      equityUsd > 0 ? 'PASS' : 'FAIL',
      `equity=${equityUsd.toFixed(2)} wallet=${account.walletBalanceUsd.toFixed(2)} available=${account.availableUsd.toFixed(2)} unrealized=${account.unrealizedPnlUsd.toFixed(2)}`,
    );
  } catch (error) {
    add('账户余额', 'FAIL', (error as Error).message);
  }

  try {
    const positions = await broker.getPositions();
    for (const item of symbols) {
      const position = positions.find((candidate) => candidate.symbol === item.symbol);
      if (!position) continue;
      const leverageOk = position.leverage === config.live.leverage;
      const isolated = (position.marginType ?? '').toUpperCase() === 'ISOLATED';
      add(
        `杠杆/保证金 ${item.symbol}`,
        leverageOk && isolated ? 'PASS' : 'WARN',
        `leverage=${position.leverage}× marginType=${position.marginType}（期望 ${config.live.leverage}× ISOLATED；守护进程启动时会强制纠正）`,
      );
    }
  } catch (error) {
    add('杠杆/保证金', 'FAIL', (error as Error).message);
  }

  try {
    const dual = await broker.ensurePositionModeOneWay();
    add('持仓模式', 'PASS', `ONE_WAY（本次 changed=${dual.changed}）`);
  } catch (error) {
    add('持仓模式', 'FAIL', (error as Error).message);
  }

  // ── 提现权限 ───────────────────────────────────────────────────────
  const restrictions = await broker.getApiRestrictions();
  if (restrictions.available) {
    const withdrawOk = restrictions.enableWithdrawals === false;
    add(
      'API 提现权限',
      withdrawOk ? 'PASS' : 'FAIL',
      `enableWithdrawals=${String(restrictions.enableWithdrawals)} enableFutures=${String(restrictions.enableFutures)}` +
        (withdrawOk ? '' : ' —— 必须关闭提现权限后才允许 LIVE'),
    );
  } else {
    add(
      'API 提现权限',
      config.mode === 'LIVE' ? 'FAIL' : 'WARN',
      `${restrictions.reason}；请在交易所后台人工确认「禁止提现/禁止划转」后再切 LIVE`,
    );
  }

  // ── 200U 算仓可行性 ────────────────────────────────────────────────
  const riskEquity = config.live.equitySource === 'EXCHANGE' && equityUsd > 0 ? equityUsd : config.live.accountEquityUsd;
  for (const item of symbols) {
    const filter = filters.get(item.symbol);
    if (!filter) continue;
    let markPrice = 0;
    try {
      markPrice = (await broker.getPremiumIndex(item.symbol)).markPrice;
    } catch {
      continue;
    }
    const stopDistance = markPrice * 0.01;
    const sizing = sizePosition({
      equityUsd: riskEquity,
      riskPerTradePct: config.live.riskPerTradePct,
      maxNotionalPct: config.live.maxNotionalPct,
      roundTripCostPct: config.live.estimatedRoundTripCostPct,
      sizeMultiplier: 1,
      markPrice,
      stopPrice: markPrice - stopDistance,
      filters: filter,
    });
    if (sizing.ok) {
      add(
        `200U 算仓 ${item.symbol}`,
        'PASS',
        `mark=${markPrice} 假想止损 1% → qty=${sizing.qty} notional=${sizing.notionalUsd.toFixed(2)} risk=${sizing.riskUsd.toFixed(2)} 受限于 ${sizing.binding}`,
      );
    } else {
      add(
        `200U 算仓 ${item.symbol}`,
        'WARN',
        `${sizing.reason}/${sizing.subReason ?? '-'}: ${sizing.detail.message}（该标的在 ${riskEquity}U 下会被强制拒单，这是契约要求的行为）`,
      );
    }
  }

  // ── DeepSeek ───────────────────────────────────────────────────────
  if (skipAi) {
    add('DeepSeek 连通', 'WARN', '已跳过（--skip-ai）');
  } else if (!config.ai.apiKey) {
    add('DeepSeek 连通', 'FAIL', '缺少 DEEPSEEK_API_KEY');
  } else {
    const client = new DeepSeekClient({
      apiKey: config.ai.apiKey,
      baseUrl: config.ai.baseUrl,
      model: config.ai.model,
      timeoutMs: config.ai.timeoutMs,
      promptVersion: config.ai.promptVersion,
      jsonMode: config.ai.jsonMode,
      sessionHeader: config.ai.sessionHeader,
      extraHeaders: config.ai.extraHeaders,
      logger: (line) => console.log(`[deepseek] ${line}`),
    });
    const probe = await client.probe();
    add(
      'DeepSeek 连通',
      probe.ok ? 'PASS' : 'FAIL',
      probe.ok
        ? `model=${probe.model} latency=${probe.latencyMs}ms jsonMode=${probe.jsonModeSupported}`
        : `${probe.error ?? 'unknown'}（model=${probe.model}）`,
    );
  }

  const failures = results.filter((item) => item.level === 'FAIL');
  const warnings = results.filter((item) => item.level === 'WARN');
  console.log(`\n[preflight] 汇总: PASS=${results.length - failures.length - warnings.length} WARN=${warnings.length} FAIL=${failures.length}`);
  if (json) console.log(JSON.stringify({ mode: config.mode, results }, null, 2));
  if (failures.length > 0) process.exitCode = 1;
  else if (warnings.length > 0) process.exitCode = 2;
}

await main();

