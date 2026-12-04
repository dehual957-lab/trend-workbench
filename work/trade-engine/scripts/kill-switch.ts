/**
 * 独立紧急停机脚本（契约 §二 kill-switch.ts）。
 *
 *   node --experimental-strip-types scripts/kill-switch.ts            # 只锁死新开仓
 *   node --experimental-strip-types scripts/kill-switch.ts --flatten  # 再市价全平
 *   ... --dry-run                                                     # 只打印将要做什么
 *
 * 它故意不走守护进程：进程已经卡死/被杀时，这条命令仍然要能生效。
 */
import { loadConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import * as ledger from '../src/db/ledger.ts';
import { BinanceFuturesBroker } from '../src/brokers/binance-futures.ts';
import { ExecutionEngine } from '../src/execution/engine.ts';
import { matchActiveIntent } from '../src/execution/intent-match.ts';
import { isProtectionClientOrderId } from '../src/execution/order-ids.ts';
import { runWideKillSwitch } from '../src/execution/wide-kill-switch.ts';
import type { RuntimeConfig } from '../src/config.ts';

interface Args {
  flatten: boolean;
  dryRun: boolean;
  reason: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { flatten: false, dryRun: false, reason: 'KILL_SWITCH' };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === '--flatten') args.flatten = true;
    else if (token === '--dry-run') args.dryRun = true;
    else if (token === '--reason') args.reason = argv[++index] ?? 'KILL_SWITCH';
  }
  return args;
}

async function readWalletEquity(config: RuntimeConfig): Promise<number | null> {
  try {
    const broker = new BinanceFuturesBroker({
      apiKey: config.binance.apiKey,
      apiSecret: config.binance.apiSecret,
      baseUrl: config.binance.baseUrl,
      mode: config.mode,
      timeoutMs: 3000,
      logger: () => {},
    });
    await broker.syncTime();
    const account = await broker.getAccount();
    const wallet = Number(account.walletBalanceUsd);
    if (Number.isFinite(wallet) && wallet > 0) return wallet;
    const derived = account.totalEquityUsd - account.unrealizedPnlUsd;
    return Number.isFinite(derived) && derived > 0 ? derived : null;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const db = openDatabase({ filePath: config.dbPath });
  migrate(db);
  const nowMs = Date.now();

  console.log(`[kill-switch] mode=${config.mode} db=${config.dbPath} dryRun=${args.dryRun}`);
  const open = ledger.openIntents(db);
  console.log(`[kill-switch] 未结意图 ${open.length} 条：${open.map((intent) => `#${intent.id} ${intent.symbol} ${intent.state}`).join(', ') || '无'}`);

  if (!args.dryRun) {
    ledger.updateHealth(db, { feedStatus: 'HALT_NEW_ENTRIES', reconcileStatus: 'DIRTY', lastError: `KILL_SWITCH: ${args.reason}` }, nowMs);
    const row = db.get<{ trade_date_utc: string }>('SELECT trade_date_utc FROM risk_daily_state ORDER BY trade_date_utc DESC LIMIT 1');
    if (row) {
      db.run(
        'UPDATE risk_daily_state SET global_killed = 1, daily_tripped = 1, trip_reason = ?, updated_at_ms = ? WHERE trade_date_utc = ?',
        [args.reason, nowMs, row.trade_date_utc],
      );
    } else {
      const walletEquity = await readWalletEquity(config);
      const seedEquity = walletEquity ?? config.live.accountEquityUsd;
      const seedNote = walletEquity === null ? `${args.reason}:BASELINE_PLACEHOLDER` : args.reason;
      if (walletEquity === null) {
        console.error('[kill-switch][CRITICAL] 无法读取交易所钱包权益，首日基线使用配置值，已标注 BASELINE_PLACEHOLDER');
      }
      db.run(
        `INSERT INTO risk_daily_state (trade_date_utc, start_equity_usd, peak_equity_usd, realized_pnl_usd, consecutive_losses,
           cooldown_until_ms, daily_tripped, global_killed, trip_reason, updated_at_ms)
         VALUES (?,?,?,0,0,0,1,1,?,?)`,
        [new Date(nowMs).toISOString().slice(0, 10), seedEquity, seedEquity, seedNote, nowMs],
      );
    }
    console.log('[kill-switch] 已锁定：feed_status=HALT_NEW_ENTRIES / reconcile_status=DIRTY / global_killed=1');
  } else {
    console.log('[kill-switch] dry-run：不写库');
  }

  if (!args.flatten) {
    console.log('[kill-switch] 未指定 --flatten，持仓保持原样（交易所保护单继续生效）');
    db.close();
    return;
  }

  if (config.mode === 'LIVE' && process.env.CONFIRM_LIVE_TRADING !== 'I_UNDERSTAND_THE_RISK') {
    console.error('[kill-switch] LIVE 模式下 --flatten 需要 CONFIRM_LIVE_TRADING');
    db.close();
    process.exitCode = 1;
    return;
  }

  const broker = new BinanceFuturesBroker({
    apiKey: config.binance.apiKey,
    apiSecret: config.binance.apiSecret,
    baseUrl: config.binance.baseUrl,
    mode: config.mode,
    logger: (line) => console.log(`[broker] ${line}`),
  });
  await broker.syncTime();
  const positions = (await broker.getPositions()).filter((position) => Math.abs(position.positionAmt) > 0);
  console.log(`[kill-switch] 交易所持仓 ${positions.length} 个`);
  const entryOrders = (await broker.getOpenOrders()).filter(
    (order) => order.clientOrderId.startsWith('tw_') && !isProtectionClientOrderId(order.clientOrderId),
  );
  for (const order of entryOrders) {
    if (args.dryRun) {
      console.log(`[kill-switch] dry-run：将撤销未成交入场单 ${order.symbol} ${order.clientOrderId}`);
      continue;
    }
    try {
      await broker.cancelOrder(order.symbol, order.clientOrderId);
      console.log(`[kill-switch] 撤销未成交入场单 ${order.symbol} ${order.clientOrderId}`);
    } catch (error) {
      console.error(`[kill-switch] 撤单失败 ${order.clientOrderId}: ${(error as Error).message}`);
    }
  }
  const engine = new ExecutionEngine({ db, broker, mode: config.mode, logger: (line) => console.log(`[engine] ${line}`) });

  // ── P0-G：宽池组合模式的仓位在 portfolio_positions，不在 trade_intents ──────
  // 旧实现按 trade_intents 匹配意图，宽池仓位全部「未托管，跳过」——操作员的最后手段静默失效。
  if (config.live.strategy === 'wide_portfolio_b') {
    const result = await runWideKillSwitch({
      db,
      broker,
      live: config.live,
      reason: args.reason,
      dryRun: args.dryRun,
      log: (line) => console.log(line),
    });
    if (!result.ok) process.exitCode = 1;
    db.close();
    return;
  }

  for (const position of positions) {
    const direction = position.positionAmt > 0 ? 'LONG' : 'SHORT';
    const intent = matchActiveIntent(open, position);
    if (!intent) {
      console.log(`[kill-switch] ${position.symbol} 有持仓 ${position.positionAmt} 但无本地活跃意图（未托管），跳过，请人工处理`);
      continue;
    }
    if (args.dryRun) {
      console.log(`[kill-switch] dry-run：将市价平掉 ${position.symbol} ${direction} qty=${Math.abs(position.positionAmt)}`);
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
    console.log(`[kill-switch] ${position.symbol} 平仓 ${ok ? '成功' : '失败'}`);
  }
  db.close();
}

await main();
