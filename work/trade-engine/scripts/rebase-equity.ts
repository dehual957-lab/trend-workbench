/**
 * 人工修正权益基线（只在人工复核后运行）。
 *
 *   node --experimental-strip-types scripts/rebase-equity.ts --to 60.2
 *   node --experimental-strip-types scripts/rebase-equity.ts --to 60.2 --apply
 *   ... --apply --unlock   # 同时清 global_killed / daily_tripped
 *
 * 背景：`recordClosedTrade` 在当日行不存在时曾用静态 200 播种，
 * 使首日 start_equity_usd 与本机/VPS 真实余额脱节。此脚本把最早一行与
 * 当日行改写为 `目标权益 - 已实现盈亏`，使 `initial + realized ≈ wallet`。
 * 默认 dry-run；写入需要 CONFIRM_EQUITY_REBASE=I_ACCEPT_THE_NEW_BASELINE。
 */
import { loadConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import { RiskLedger, utcDateOf } from '../src/risk/guard.ts';

interface Args {
  to: number | null;
  apply: boolean;
  unlock: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { to: null, apply: false, unlock: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === '--to') {
      const value = Number(argv[++index]);
      args.to = Number.isFinite(value) && value > 0 ? value : null;
    } else if (token === '--apply') args.apply = true;
    else if (token === '--unlock') args.unlock = true;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.to === null) {
  console.error('[rebase-equity] 用法: --to <当前交易所钱包权益> [--apply] [--unlock]');
  process.exit(2);
}

const config = loadConfig();
const db = openDatabase({ filePath: config.dbPath });
migrate(db);
const nowMs = Date.now();
const today = utcDateOf(nowMs);
const mode = config.mode;

const realized = Number(
  db.get<{ v: number }>('SELECT COALESCE(SUM(realized_pnl_usd),0) AS v FROM trade_intents WHERE mode = ?', [mode])?.v ?? 0,
);
const fee = Number(
  db.get<{ v: number }>('SELECT COALESCE(SUM(realized_fee_usd),0) AS v FROM trade_intents WHERE mode = ?', [mode])?.v ?? 0,
);
const initial = args.to - realized;
const first = db.get<{ trade_date_utc: string; start_equity_usd: number; peak_equity_usd: number }>(
  'SELECT trade_date_utc, start_equity_usd, peak_equity_usd FROM risk_daily_state ORDER BY trade_date_utc ASC LIMIT 1',
);
const todayRow = db.get<{ trade_date_utc: string }>('SELECT trade_date_utc FROM risk_daily_state WHERE trade_date_utc = ?', [today]);

console.log(`[rebase-equity] mode=${mode} db=${config.dbPath} dryRun=${!args.apply}`);
console.log(
  `[rebase-equity] 当前钱包权益=${args.to.toFixed(2)} 已实现盈亏=${realized.toFixed(4)} ` +
    `累计手续费=${fee.toFixed(4)} => 新 initial=${initial.toFixed(2)}`,
);
console.log(
  `[rebase-equity] 最早行: ${first ? `${first.trade_date_utc} start=${first.start_equity_usd} peak=${first.peak_equity_usd}` : '无'}；当日行: ${todayRow ? '存在' : '不存在'}`,
);
console.log(
  `[rebase-equity] 新日亏上限=${(initial * config.live.maxDailyLossPct).toFixed(2)} ` +
    `新总回撤线=${(initial * config.live.maxTotalDrawdownPct).toFixed(2)}`,
);
if (Math.abs(fee) > 0.0001) {
  console.log(
    `[rebase-equity] 注意：累计手续费 ${fee.toFixed(4)} 可能是 BNB 抵扣，钱包不会按该金额下降；` +
      '如偏差来自 BNB，请人工决定是否把该差额计入基线。',
  );
}

if (initial <= 0) {
  console.error('[rebase-equity] 新 initial <= 0，拒绝写入');
  db.close();
  process.exit(1);
}

if (!args.apply) {
  console.log('[rebase-equity] dry-run：未写库。确认无误后加 --apply');
  db.close();
  process.exit(0);
}

if (process.env.CONFIRM_EQUITY_REBASE !== 'I_ACCEPT_THE_NEW_BASELINE') {
  console.error('[rebase-equity] 写入需要 CONFIRM_EQUITY_REBASE=I_ACCEPT_THE_NEW_BASELINE');
  db.close();
  process.exit(1);
}

if (first) {
  db.run('UPDATE risk_daily_state SET start_equity_usd = ?, peak_equity_usd = ?, updated_at_ms = ? WHERE trade_date_utc = ?', [
    initial,
    initial,
    nowMs,
    first.trade_date_utc,
  ]);
} else {
  db.run(
    `INSERT INTO risk_daily_state
       (trade_date_utc, start_equity_usd, peak_equity_usd, realized_pnl_usd, consecutive_losses,
        cooldown_until_ms, daily_tripped, global_killed, trip_reason, updated_at_ms)
     VALUES (?,?,?,0,0,0,0,0,NULL,?)`,
    [today, initial, initial, nowMs],
  );
}
if (todayRow && todayRow.trade_date_utc !== first?.trade_date_utc) {
  db.run('UPDATE risk_daily_state SET start_equity_usd = ?, peak_equity_usd = ?, updated_at_ms = ? WHERE trade_date_utc = ?', [
    initial,
    initial,
    nowMs,
    todayRow.trade_date_utc,
  ]);
}
if (args.unlock) {
  new RiskLedger(db, {
    initialEquityUsd: initial,
    maxDailyLossPct: config.live.maxDailyLossPct,
    maxTotalDrawdownPct: config.live.maxTotalDrawdownPct,
    maxConsecutiveLosses: config.live.maxConsecutiveLosses,
    cooldownHours: config.live.cooldownHours,
  }).unlock(nowMs);
  console.log('[rebase-equity] 已清 global_killed / daily_tripped / 冷静期');
}
console.log('[rebase-equity] 已写入新基线');
db.close();