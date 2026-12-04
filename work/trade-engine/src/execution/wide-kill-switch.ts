/**
 * P0-G：人工急停的宽池分支。
 *
 * 旧 kill-switch 只按 trade_intents 匹配「活跃意图」平仓；宽池仓位记录在
 * portfolio_positions，永远匹配不到，于是全部打印「未托管，跳过」——
 * 操作员在真金出事时以为已经全平，实际 24 个仓位一个都没动。
 *
 * 本模块把宽池急停抽成可测试函数：复用 WideEmergencyFlattener 的
 * 「先平仓确认归零、再撤保护单」持久化队列，重试到交易所实查归零为止。
 */
import type { Db } from '../db/client.ts';
import type { BrokerAdapter } from '../brokers/types.ts';
import type { LiveConfigFile } from '../config.ts';
import { WidePortfolioLedger } from '../db/wide-ledger.ts';
import { RiskLedger } from '../risk/guard.ts';
import { WideEmergencyFlattener } from './wide-emergency.ts';

export interface WideKillSwitchOptions {
  db: Db;
  broker: BrokerAdapter;
  live: LiveConfigFile;
  reason: string;
  dryRun: boolean;
  clock?: () => number;
  log?: (line: string) => void;
  /** 全平重试轮数（每轮前会重新读交易所仓位） */
  maxRounds?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface WideKillSwitchResult {
  ok: boolean;
  dryRun: boolean;
  targets: Array<{ symbol: string; qty: number }>;
  riskGeneration: number;
  enqueued: number;
  rounds: number;
  residual: Array<{ symbol: string; qty: number }>;
}

export async function runWideKillSwitch(options: WideKillSwitchOptions): Promise<WideKillSwitchResult> {
  const clock = options.clock ?? (() => Date.now());
  const log = options.log ?? ((line: string) => console.log(line));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxRounds = Math.max(1, options.maxRounds ?? 5);

  const wideLedger = new WidePortfolioLedger(options.db);
  const riskLedger = new RiskLedger(options.db, {
    initialEquityUsd: options.live.accountEquityUsd,
    maxDailyLossPct: options.live.maxDailyLossPct,
    maxTotalDrawdownPct: options.live.maxTotalDrawdownPct,
    maxConsecutiveLosses: options.live.maxConsecutiveLosses,
    cooldownHours: options.live.cooldownHours,
    now: clock,
  });
  const portfolioId = options.live.configVersion ?? options.live.strategy;
  const flattener = new WideEmergencyFlattener({
    db: options.db,
    broker: options.broker,
    wideLedger,
    riskLedger,
    portfolioId,
    clock,
    logger: (line) => log(`[wide-emergency] ${line}`),
  });

  const readTargets = async (): Promise<Array<{ symbol: string; qty: number }>> => {
    const out: Array<{ symbol: string; qty: number }> = [];
    const seen = new Set<string>();
    try {
      for (const position of await options.broker.getPositions()) {
        if (Math.abs(position.positionAmt) <= 1e-12) continue;
        out.push({ symbol: position.symbol, qty: Math.abs(position.positionAmt) });
        seen.add(position.symbol);
      }
    } catch (error) {
      log(`[kill-switch] 读取交易所仓位失败，回退本地账本: ${(error as Error).message}`);
    }
    for (const position of wideLedger.listPositions(portfolioId)) {
      if (position.status !== 'OPEN' && position.status !== 'CLOSING') continue;
      if (seen.has(position.symbol)) continue;
      out.push({ symbol: position.symbol, qty: Math.abs(position.qty) });
    }
    return out;
  };

  const targets = await readTargets();

  if (options.dryRun) {
    for (const target of targets) {
      log(`[kill-switch] dry-run：宽池将市价全平 ${target.symbol} qty=${target.qty}`);
    }
    return { ok: true, dryRun: true, targets, riskGeneration: 0, enqueued: 0, rounds: 0, residual: [] };
  }

  if (targets.length === 0) {
    log('[kill-switch] 宽池模式：无持仓，无需平仓');
    return { ok: true, dryRun: false, targets, riskGeneration: 0, enqueued: 0, rounds: 0, residual: [] };
  }

  const outcome = await flattener.triggerEmergencyKill(`${options.reason}:KILL_SWITCH`, clock());
  log(
    `[kill-switch] 宽池急停已触发 riskGeneration=${outcome.riskGeneration} enqueued=${outcome.enqueuedCount}`,
  );

  let rounds = 0;
  for (let attempt = 1; attempt <= maxRounds; attempt += 1) {
    rounds = attempt;
    const processed = await flattener.processPendingFlattenJobs(clock());
    log(
      `[kill-switch] 宽池全平第 ${attempt} 轮：processed=${processed.processed} done=${processed.done} retrying=${processed.retrying}`,
    );
    if (processed.retrying === 0) break;
    if (attempt < maxRounds) await sleep(2_000);
  }

  // 归零判定必须以交易所实查为准，不能只看本地队列
  const residual = (await options.broker.getPositions())
    .filter((position) => Math.abs(position.positionAmt) > 0)
    .map((position) => ({ symbol: position.symbol, qty: Math.abs(position.positionAmt) }));

  if (residual.length > 0) {
    log(
      `[kill-switch][CRITICAL] 宽池仍有 ${residual.length} 个残仓未平：` +
        residual.map((target) => `${target.symbol}:${target.qty}`).join(', ') +
        '（保护单未撤，请人工复核）',
    );
  } else {
    log('[kill-switch] 宽池全部仓位已归零');
  }

  return {
    ok: residual.length === 0,
    dryRun: false,
    targets,
    riskGeneration: outcome.riskGeneration,
    enqueued: outcome.enqueuedCount,
    rounds,
    residual,
  };
}