/**
 * 切换 LIVE 前的自动核验（契约 §六 Stage 1 交付项 5）。
 *
 * 检查项：
 *   1. 配置合法性（mode / leverage / 逐仓 / 单向持仓）
 *   2. 时钟偏差（RTT 补偿后 |serverTime − localTime|，PASS ≤500ms / WARN >500ms / FAIL >1000ms）
 *   3. LIVE 模式禁止任何测试钩子 env（TRADE_ENGINE_* 等），出现即 FAIL
 *   4. 余额与 200U 算仓可行性（用 exchangeInfo 的 minNotional 反算还能不能下单）
 *   5. 杠杆与保证金模式（读交易所真实状态，不改；LIVE 下无法确认 1× 逐仓直接 FAIL）
 *   6. 持仓模式（只读；LIVE 下无法确认单向持仓直接 FAIL）
 *   7. API Key 提现权限（能读到就必须是禁提现；读不到要明确报「未知」）
 *   8. DeepSeek 连通性与 JSON 模式（--skip-ai 可跳）
 *   9. SQLite 可写 + schema 版本
 *
 * 退出码：0 = 全通过；1 = 有 FAIL；2 = 有 WARN 但无 FAIL。
 */
import { loadConfig, enabledSymbols } from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';
import { currentVersion, migrate } from '../src/db/migrations.ts';
import { recordPreflightReport } from '../src/db/audit.ts';
import { BinanceFuturesBroker } from '../src/brokers/binance-futures.ts';
import { DeepSeekClient } from '../src/ai/deepseek-client.ts';
import { sizePosition } from '../src/risk/position-sizer.ts';
import { WidePortfolioLedger } from '../src/db/wide-ledger.ts';
import { assertWideCutoverClean } from '../src/execution/reconciler.ts';

type Level = 'PASS' | 'WARN' | 'FAIL';

/** Stage 1.5 收紧后的时钟门槛（RTT 补偿之后判定）。 */
export const CLOCK_WARN_MS = 500;
export const CLOCK_FAIL_MS = 1000;

/**
 * LIVE 模式下不允许出现的测试钩子：任何 TRADE_ENGINE_*（4 个运维白名单除外）
 * 以及会改变超时/预算的覆盖项。PAPER 下它们是混沌测试与本地联调的正常手段。
 */
export function detectTestHookEnv(env: Record<string, string | undefined>): string[] {
  const operational = new Set([
    'TRADE_ENGINE_MODE',
    'TRADE_ENGINE_CONFIG',
    'TRADE_ENGINE_DB_PATH',
    'TRADE_ENGINE_LOG_DIR',
    'TRADE_ENGINE_API_PORT',
    'TRADE_ENGINE_API_TOKEN',
    'TRADE_ENGINE_TOKEN_FILE',
  ]);
  const names = new Set<string>();
  for (const key of Object.keys(env)) {
    if (key.startsWith('TRADE_ENGINE_') && !operational.has(key)) names.add(key);
    if (key === 'BINANCE_HTTP_TIMEOUT_MS' || key === 'DEEPSEEK_MAX_TOKENS' || key === 'DEEPSEEK_TIMEOUT_MS') names.add(key);
  }
  return [...names].filter((key) => (env[key] ?? '').length > 0).sort();
}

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
  const record = argv.includes('--record');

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

  // ── 测试钩子（仅 LIVE 禁止）─────────────────────────────────────────
  const testHooks = detectTestHookEnv(process.env);
  if (config.mode === 'LIVE') {
    add(
      '测试钩子',
      testHooks.length === 0 ? 'PASS' : 'FAIL',
      testHooks.length === 0
        ? 'LIVE 模式未检测到任何测试钩子 env'
        : `LIVE 模式禁止测试钩子，检测到: ${testHooks.join(', ')}`,
    );
  } else {
    add('测试钩子', 'PASS', testHooks.length === 0 ? '未设置（PAPER）' : `PAPER 允许: ${testHooks.join(', ')}`);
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

  try {
    const clock = await broker.measureClockOffset();
    const absMs = Math.abs(clock.offsetMs);
    const level: Level = absMs > CLOCK_FAIL_MS ? 'FAIL' : absMs > CLOCK_WARN_MS ? 'WARN' : 'PASS';
    add(
      '时钟偏差',
      level,
      `${clock.offsetMs}ms（RTT 补偿后，rtt=${clock.rttMs}ms；PASS ≤${CLOCK_WARN_MS}ms / WARN >${CLOCK_WARN_MS}ms / FAIL >${CLOCK_FAIL_MS}ms）`,
    );
  } catch (error) {
    add('时钟偏差', 'FAIL', (error as Error).message);
  }

  const symbols = enabledSymbols(config.live);
  const isWide = config.live.strategy === 'wide_portfolio_b';
  const liveMode = config.mode === 'LIVE';
  const wide = config.live.widePortfolio;

  if (isWide) {
    if (!wide) {
      add('宽池配置', 'FAIL', 'strategy=wide_portfolio_b 但缺少 widePortfolio');
    } else {
      const equityPerSlot = config.live.accountEquityUsd / config.live.maxConcurrentPositions;
      const configOk =
        config.live.leverage === 1 && config.live.maxNotionalPct <= 0.95 && equityPerSlot >= 45;
      add(
        '宽池配置',
        configOk ? 'PASS' : 'FAIL',
        `leverage=${config.live.leverage}× maxNotional=${config.live.maxNotionalPct} slots=${config.live.maxConcurrentPositions} ` +
          `equity/slot=${equityPerSlot.toFixed(2)}U topN=${wide.topN} stopProtocol=${wide.stopProtocol}`,
      );
    }
  }

  let filters = new Map<string, Awaited<ReturnType<typeof broker.getSymbolFilters>> extends Map<string, infer V> ? V : never>();
  if (isWide) {
    if (!broker.getAllSymbolFilters) {
      add('宽池合约池', 'FAIL', '当前 broker 缺少 getAllSymbolFilters 实现');
    } else {
      try {
        filters = await broker.getAllSymbolFilters();
        const eligible = [...filters.values()].filter(
          (filter) =>
            filter.status === 'TRADING' &&
            (filter.contractType === undefined || filter.contractType === 'PERPETUAL') &&
            (filter.quoteAsset === undefined ? filter.symbol.endsWith('USDT') : filter.quoteAsset === 'USDT'),
        );
        const expected = wide?.topN ?? 120;
        add(
          '宽池合约池',
          eligible.length >= expected ? 'PASS' : 'FAIL',
          `全市场=${filters.size} 可用 USDT 永续=${eligible.length} 期望 topN=${expected}`,
        );
      } catch (error) {
        add('宽池合约池', 'FAIL', (error as Error).message);
      }
    }

    if (!broker.get24hrTickers) {
      add('宽池 24h 行情', 'FAIL', '当前 broker 缺少 get24hrTickers 实现');
    } else {
      try {
        const tickers = await broker.get24hrTickers();
        add('宽池 24h 行情', tickers.length > 0 ? 'PASS' : 'FAIL', `/fapi/v1/ticker/24hr 返回 ${tickers.length} 条`);
      } catch (error) {
        add('宽池 24h 行情', 'FAIL', (error as Error).message);
      }
    }

    if (!broker.getOpenAlgoOrders) {
      add('条件单端点', 'FAIL', '当前 broker 缺少 getOpenAlgoOrders 实现');
    } else {
      try {
        const algoOrders = await broker.getOpenAlgoOrders();
        add('条件单端点', 'PASS', `/fapi/v1/openAlgoOrders 可读，当前 ${algoOrders.length} 条`);
      } catch (error) {
        add('条件单端点', 'FAIL', `无法读取 /fapi/v1/openAlgoOrders: ${(error as Error).message}`);
      }
    }

    // Cutover fail-closed 门禁：宽池冷启动前交易所必须零残仓、零挂单（含 Algo 单）
    try {
      const db = openDatabase({ filePath: config.dbPath });
      migrate(db, { nowMs: Date.now() });
      const ledger = new WidePortfolioLedger(db);
      const portfolioId = config.live.configVersion;
      const activeWide = ledger
        .listPositions(portfolioId)
        .filter((row) => row.status === 'OPEN' || row.status === 'CLOSING');
      const positions = await broker.getPositions();
      const orders = await broker.getOpenOrders();
      if (activeWide.length > 0) {
        add('宽池 Cutover 门禁', 'PASS', `已有 ${activeWide.length} 个宽池活跃仓位，非冷启动，跳过洁净门禁`);
        const bySymbol = new Map(positions.map((item) => [item.symbol, item]));
        for (const row of activeWide) {
          const live = bySymbol.get(row.symbol);
          if (!live || Math.abs(live.positionAmt) <= 0) {
            add(`宽池持仓一致性 ${row.symbol}`, liveMode ? 'FAIL' : 'WARN', '本地 OPEN 但交易所无仓位');
            continue;
          }
          const leverageOk = live.leverage === config.live.leverage;
          const isolated = (live.marginType ?? '').toUpperCase() === 'ISOLATED';
          add(
            `宽池持仓一致性 ${row.symbol}`,
            leverageOk && isolated ? 'PASS' : liveMode ? 'FAIL' : 'WARN',
            `leverage=${live.leverage}× marginType=${live.marginType}`,
          );
        }
      } else {
        const check = assertWideCutoverClean({ positions, orders }, ledger, portfolioId);
        add('宽池 Cutover 门禁', check.ok ? 'PASS' : 'FAIL', check.ok ? '交易所无残留仓位/挂单' : check.reason);
      }
      db.close();
    } catch (error) {
      add('宽池 Cutover 门禁', 'FAIL', (error as Error).message);
    }
  }
  if (!isWide) {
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
      if (!position) {
        add(
          `杠杆/保证金 ${item.symbol}`,
          liveMode ? 'FAIL' : 'WARN',
          `交易所未返回该标的仓位信息，无法确认 ${config.live.leverage}× ${config.live.marginType}`,
        );
        continue;
      }
      const leverageOk = position.leverage === config.live.leverage;
      const isolated = (position.marginType ?? '').toUpperCase() === 'ISOLATED';
      add(
        `杠杆/保证金 ${item.symbol}`,
        leverageOk && isolated ? 'PASS' : liveMode ? 'FAIL' : 'WARN',
        `leverage=${position.leverage}× marginType=${position.marginType}（期望 ${config.live.leverage}× ISOLATED${liveMode ? '' : '；守护进程启动时会强制纠正'}）`,
      );
      if (config.live.leverage === 2 && Math.abs(position.positionAmt) > 0 && position.entryPrice > 0) {
        const liq = position.liquidationPrice ?? null;
        const liqDistPct = liq && liq > 0 ? Math.abs(liq - position.entryPrice) / position.entryPrice : 0;
        const safe = liq !== null && liqDistPct >= 0.30;
        add(
          `2× 强平安全距离 ${item.symbol}`,
          safe ? 'PASS' : liveMode ? 'FAIL' : 'WARN',
          `entry=${position.entryPrice} liq=${String(liq)} 强平距离=${(liqDistPct * 100).toFixed(1)}%（2× 下需 ≥30%）`,
        );
      }
    }
  } catch (error) {
    add('杠杆/保证金', 'FAIL', (error as Error).message);
  }

  try {
    if (!broker.getPositionMode) throw new Error('当前 broker 不支持只读查询持仓模式');
    const positionMode = await broker.getPositionMode();
    const oneWay = positionMode === 'ONE_WAY';
    add(
      '持仓模式',
      oneWay ? 'PASS' : liveMode ? 'FAIL' : 'WARN',
      `当前=${positionMode}（期望 ONE_WAY${liveMode ? '' : '；守护进程启动时会强制纠正'}）`,
    );
  } catch (error) {
    add(
      '持仓模式',
      liveMode ? 'FAIL' : 'WARN',
      `无法读取持仓模式（LIVE 下无法确认单向持仓即禁止启动）: ${(error as Error).message}`,
    );
  }

  // ── 提现权限 ───────────────────────────────────────────────────────
  const restrictions = await broker.getApiRestrictions();
  if (restrictions.available) {
    const withdrawals = restrictions.enableWithdrawals;
    const withdrawOk = withdrawals === false;
    const unknown = withdrawals === null || withdrawals === undefined;
    add(
      'API 提现权限',
      withdrawOk ? 'PASS' : unknown && !liveMode ? 'WARN' : 'FAIL',
      `enableWithdrawals=${String(withdrawals)} enableFutures=${String(restrictions.enableFutures)}` +
        (withdrawOk
          ? ''
          : unknown
            ? ' —— 测试网未返回提现权限，PAPER 下仅告警；LIVE 前必须人工确认'
            : ' —— 必须关闭提现权限后才允许 LIVE'),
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
  if (record) {
    try {
      const db = openDatabase({ filePath: config.dbPath });
      migrate(db);
      recordPreflightReport(db, {
        mode: config.mode,
        passCount: results.filter((item) => item.level === 'PASS').length,
        warnCount: warnings.length,
        failCount: failures.length,
        results,
        source: 'cli',
      });
      db.close();
      console.log('[preflight] 已写入 preflight_reports');
    } catch (error) {
      console.error(`[preflight] 写入 preflight_reports 失败: ${(error as Error).message}`);
    }
  }
  if (failures.length > 0) process.exitCode = 1;
  else if (warnings.length > 0) process.exitCode = 2;
}

await main();

