/**
 * 2026-12-05 实盘故障回归：链路间歇 stall 期间，22% 熔断巡检连续 23 次读账户失败，
 * 但只打日志、无人知晓。修复后要求：
 *   - 连续失败达到阈值时发一次 CRITICAL 告警（不重复刷屏）；
 *   - 恢复时记录一条恢复日志并清零计数；
 *   - 再次失败重新计数、重新告警。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import type { BrokerAdapter } from '../src/brokers/types.ts';
import type { LiveConfigFile, WidePortfolioConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import { WidePortfolioLedger } from '../src/db/wide-ledger.ts';
import type { WideEmergencyFlattener } from '../src/execution/wide-emergency.ts';
import type { NetRebalancer } from '../src/execution/net-rebalancer.ts';
import { RISK_READ_FAILURE_ALERT_THRESHOLD, WidePortfolioRunner } from '../src/execution/wide-runner.ts';
import { RiskLedger } from '../src/risk/guard.ts';
import type { WideUniverseScanner } from '../src/scanner/wide-universe.ts';

const NOW = 1_796_500_000_000;
const PORTFOLIO = 'PORT_B_1000';

test('熔断巡检连续读账户失败达到阈值只告警一次，恢复后清零并可再次告警', async () => {
  const db = openDatabase({ filePath: ':memory:' });
  migrate(db, { nowMs: NOW });
  const wideLedger = new WidePortfolioLedger(db);
  const riskLedger = new RiskLedger(db, {
    initialEquityUsd: 1000,
    maxDailyLossPct: 0.05,
    maxTotalDrawdownPct: 0.22,
    maxConsecutiveLosses: 6,
    cooldownHours: 2,
    now: () => NOW,
  });

  let shouldFail = true;
  const broker = {
    name: 'stub-read-broker',
    mode: 'LIVE',
    getAccount: async () => {
      if (shouldFail) throw new Error('请求超时: The operation was aborted due to timeout');
      return { totalEquityUsd: 1000, walletBalanceUsd: 1000, availableUsd: 1000, unrealizedPnlUsd: 0 };
    },
  } as unknown as BrokerAdapter;

  const alerts: Array<{ level: string; title: string; detail: string }> = [];
  const logs: string[] = [];
  const runner = new WidePortfolioRunner({
    db,
    broker,
    liveConfig: {
      accountEquityUsd: 1000,
      equitySource: 'CONFIG',
      equityCapUsd: null,
      maxDailyLossPct: 0.05,
    } as unknown as LiveConfigFile,
    wideConfig: { emergencyKillDdPct: 0.22, slippageAlertBps: 22 } as unknown as WidePortfolioConfig,
    portfolioId: PORTFOLIO,
    wideLedger,
    riskLedger,
    universeScanner: {} as WideUniverseScanner,
    rebalancer: {} as NetRebalancer,
    emergencyFlattener: {} as WideEmergencyFlattener,
    clock: () => NOW,
    logger: (line) => logs.push(line),
    alert: (level, title, detail) => {
      alerts.push({ level, title, detail });
    },
  });

  // 连续失败到阈值：恰好告警一次
  for (let i = 0; i < RISK_READ_FAILURE_ALERT_THRESHOLD; i += 1) {
    await runner.evaluatePeriodicSafety(NOW, { processFlattenJobs: false });
  }
  assert.equal(alerts.length, 1, '达到阈值应恰好告警一次');
  assert.equal(alerts[0]!.level, 'CRITICAL');
  assert.match(alerts[0]!.title, /熔断巡检连续读账户失败/);

  // 继续失败：不重复告警
  await runner.evaluatePeriodicSafety(NOW, { processFlattenJobs: false });
  assert.equal(alerts.length, 1, '超过阈值不应重复告警');

  // 恢复：记录恢复日志并清零
  shouldFail = false;
  await runner.evaluatePeriodicSafety(NOW, { processFlattenJobs: false });
  assert.match(logs.join('\n'), /熔断巡检恢复/);

  // 再次失败达到阈值：重新告警
  shouldFail = true;
  for (let i = 0; i < RISK_READ_FAILURE_ALERT_THRESHOLD; i += 1) {
    await runner.evaluatePeriodicSafety(NOW, { processFlattenJobs: false });
  }
  assert.equal(alerts.length, 2, '恢复后再次连续失败应再次告警');

  db.close();
});