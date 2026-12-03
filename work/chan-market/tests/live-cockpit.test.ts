import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import test from 'node:test';
import { build } from 'esbuild';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  computePositionStopImpact,
  computeSafetyBudgets,
  formatScanCountdown,
  intervalFromBarMs,
  parseWorkspaceMode,
  translateDecisionHeadline,
  translateFeedStatus,
  translateReconcileStatus,
  translateStatusCode,
  translateTpMode,
} from '../lib/live-cockpit.ts';
import type { PositionView, RiskView } from '../lib/live-engine-types.ts';

const zh = (value: string) => value;
const en = (_zh: string, value: string) => value;

function baseRisk(overrides: Partial<RiskView> = {}): RiskView {
  return {
    tradeDateUtc: '2026-12-01',
    equityUsd: 221,
    realizedPnlUsd: 0,
    unrealizedPnlUsd: 0,
    dayLossUsd: 0,
    dailyLimitUsd: 11.05,
    drawdownUsd: 0,
    drawdownLimitUsd: 44.2,
    consecutiveLosses: 0,
    cooldownUntilMs: 0,
    dailyTripped: false,
    globalKilled: false,
    openPositions: 0,
    maxConcurrentPositions: 1,
    riskPerTradePct: 0.015,
    maxNotionalPct: 0.85,
    ...overrides,
  };
}

function basePosition(overrides: Partial<PositionView> = {}): PositionView {
  return {
    symbol: 'BTCUSDT',
    direction: 'LONG',
    positionAmt: 0.002,
    entryPrice: 95000,
    markPrice: 96000,
    liquidationPrice: 48000,
    unrealizedPnl: 2.0,
    leverage: 1,
    marginType: 'isolated',
    managed: true,
    intentId: 1,
    decisionId: 10,
    traceId: 'trace-1',
    qtyMismatch: false,
    protection: {
      complete: true,
      exchangeConfirmed: true,
      nakedSinceMs: null,
      positionQty: 0.002,
      qtyMismatch: false,
      protectionStale: false,
      tpMode: 'TRAILING_ONLY',
      takeProfits: [],
      stopLoss: {
        role: 'STOP_LOSS',
        orderId: 'sl-1',
        clientOrderId: 'BTCUSDT-SL_SLR2',
        status: 'NEW',
        qty: 0.002,
        stopPrice: 95500,
        workingType: 'MARK_PRICE',
      },
    },
    ...overrides,
  };
}

test('视图模式默认进入实盘驾驶舱，支持 pro 与 study 切换', () => {
  assert.equal(parseWorkspaceMode(null), 'cockpit');
  assert.equal(parseWorkspaceMode(undefined), 'cockpit');
  assert.equal(parseWorkspaceMode('unknown'), 'cockpit');
  assert.equal(parseWorkspaceMode('cockpit'), 'cockpit');
  assert.equal(parseWorkspaceMode('pro'), 'pro');
  assert.equal(parseWorkspaceMode('study'), 'study');
});

test('barIntervalMs 自动匹配 K 线周期', () => {
  assert.equal(intervalFromBarMs(14_400_000), '4h');
  assert.equal(intervalFromBarMs(3_600_000), '1h');
  assert.equal(intervalFromBarMs(900_000), '15m');
  assert.equal(intervalFromBarMs(12345), null);
  assert.equal(intervalFromBarMs(null), null);
});

test('扫描倒计时支持今天/明天与中英文输出', () => {
  const now = new Date(2026, 11, 1, 1, 45, 5).getTime();
  const nextSameDay = new Date(2026, 11, 1, 4, 0, 5).getTime();
  const sameDayZh = formatScanCountdown(nextSameDay, now, 'zh-CN', zh);
  assert.equal(sameDayZh.clockLabel, '今天 04:00:05');
  assert.equal(sameDayZh.remainingLabel, '还有 2小时15分');
  assert.equal(sameDayZh.combinedLabel, '今天 04:00:05 · 还有 2小时15分');

  const sameDayEn = formatScanCountdown(nextSameDay, now, 'en-US', en);
  assert.equal(sameDayEn.combinedLabel, 'Today 04:00:05 · in 2h 15m');

  const late = new Date(2026, 11, 1, 23, 50, 0).getTime();
  const nextDay = new Date(2026, 11, 2, 0, 0, 5).getTime();
  const tomorrowZh = formatScanCountdown(nextDay, late, 'zh-CN', zh);
  assert.equal(tomorrowZh.clockLabel, '明天 00:00:05');
  assert.equal(tomorrowZh.remainingLabel, '还有 10分5秒');
});

test('英文状态码与术语翻译覆盖中文与英文', () => {
  assert.equal(translateFeedStatus('HEALTHY', zh).title, '行情流正常');
  assert.equal(translateFeedStatus('HEALTHY', en).title, 'Market feed healthy');
  assert.equal(translateReconcileStatus('CLEAN', zh).title, '账本核对一致');
  assert.equal(translateReconcileStatus('CLEAN', en).title, 'Ledger reconciled');

  const trailingZh = translateTpMode('TRAILING_ONLY', zh);
  assert.equal(trailingZh.title, '移动止损跟踪');
  assert.equal(trailingZh.hint, '让利润奔跑，不设死止盈');

  const trailingEn = translateTpMode('TRAILING_ONLY', en);
  assert.equal(trailingEn.title, 'Trailing-stop only');

  assert.equal(translateStatusCode('SKIPPED_NO_PLAN', zh).title, '未触发突破，继续空仓');
  assert.equal(translateStatusCode('EXECUTED', zh).title, '已按计划开仓');
  assert.equal(translateStatusCode('VETOED_BY_AI', zh).title, 'AI 认为风险偏高，已拦下观望');
});

test('最近动态决策翻译覆盖执行、否决与各类风控拒绝原因', () => {
  const execLong = translateDecisionHeadline({
    aiAction: 'LONG',
    finalGateStatus: 'EXECUTED',
    rejectReason: null,
    planDirection: 'LONG',
  }, zh);
  assert.equal(execLong.title, '已按计划开多');
  assert.equal(execLong.tone, 'ok');

  const vetoed = translateDecisionHeadline({
    aiAction: 'HOLD',
    finalGateStatus: 'VETOED_BY_AI',
    rejectReason: 'AI_VETO_HOLD',
    planDirection: 'LONG',
  }, zh);
  assert.equal(vetoed.title, 'AI 认为风险偏高，已拦下观望');
  assert.equal(vetoed.tone, 'warn');

  const chase = translateDecisionHeadline({
    aiAction: 'LONG',
    finalGateStatus: 'REJECTED_BY_RISK',
    rejectReason: 'SKIPPED_CHASE_LIMIT: deviation',
    planDirection: 'LONG',
  }, zh);
  assert.equal(chase.title, '价格偏离过大，防追高已放弃');
  assert.equal(chase.rawCode, 'SKIPPED_CHASE_LIMIT');

  const daily = translateDecisionHeadline({
    aiAction: 'SHORT',
    finalGateStatus: 'REJECTED_BY_RISK',
    rejectReason: 'DAILY_LOSS_LIMIT',
    planDirection: 'SHORT',
  }, en);
  assert.equal(daily.title, 'Blocked by 5% daily loss limit');
  assert.equal(daily.tone, 'bad');
});

test('保命线额度计算正确处理盈利缓冲与当日亏损消耗', () => {
  const healthy = computeSafetyBudgets(baseRisk({ dayLossUsd: 3.5, drawdownUsd: -4 }), {
    equityUsd: 225,
    availableUsd: 200,
    unrealizedPnlUsd: 1.5,
    realizedPnlTodayUsd: 2,
  }, zh);
  assert.equal(healthy.daily.safePct, 100);
  assert.equal(healthy.daily.remainingUsd, 11.05);
  assert.equal(healthy.drawdown.safePct, 100);
  assert.ok(healthy.daily.summary.includes('安全缓冲'));

  const losing = computeSafetyBudgets(baseRisk({ dayLossUsd: -5.525, drawdownUsd: 22.1 }), null, zh);
  assert.equal(Math.round(losing.daily.safePct!), 50);
  assert.equal(Math.round(losing.drawdown.safePct!), 50);
  assert.ok(losing.daily.summary.includes('已用亏损 5.53 U'));
});

test('持仓止损影响计算区分已锁利润与最坏亏损', () => {
  const locked = computePositionStopImpact(basePosition(), zh);
  assert.equal(locked.kind, 'locked_profit');
  assert.equal(locked.pnlAtStopUsd, 1);
  assert.equal(locked.revisionLabel, '移动 #2');
  assert.ok(locked.headline.includes('已锁住约 +1.00 U 利润'));
  assert.equal(locked.protectionComplete, true);

  const initialLoss = computePositionStopImpact(basePosition({
    protection: {
      complete: true,
      exchangeConfirmed: true,
      nakedSinceMs: null,
      positionQty: 0.002,
      qtyMismatch: false,
      protectionStale: false,
      tpMode: 'TRAILING_ONLY',
      takeProfits: [],
      stopLoss: {
        role: 'STOP_LOSS',
        orderId: 'sl-0',
        clientOrderId: 'BTCUSDT-SL',
        status: 'NEW',
        qty: 0.002,
        stopPrice: 93000,
        workingType: 'MARK_PRICE',
      },
    },
  }), zh);
  assert.equal(initialLoss.kind, 'max_loss');
  assert.equal(initialLoss.pnlAtStopUsd, -4);
  assert.ok(initialLoss.headline.includes('最坏情况约亏 -4.00 U'));

  const shortLocked = computePositionStopImpact(basePosition({
    direction: 'SHORT',
    positionAmt: -0.002,
    entryPrice: 95000,
    markPrice: 93500,
    protection: {
      complete: true,
      exchangeConfirmed: true,
      nakedSinceMs: null,
      positionQty: 0.002,
      qtyMismatch: false,
      protectionStale: false,
      tpMode: 'TRAILING_ONLY',
      takeProfits: [],
      stopLoss: {
        role: 'STOP_LOSS',
        orderId: 'sl-3',
        clientOrderId: 'BTCUSDT-SL_SLR1',
        status: 'NEW',
        qty: 0.002,
        stopPrice: 94200,
        workingType: 'MARK_PRICE',
      },
    },
  }), zh);
  assert.equal(shortLocked.kind, 'locked_profit');
  assert.equal(Math.round(shortLocked.pnlAtStopUsd! * 100) / 100, 1.6);
});

test('首页默认以极简实盘驾驶舱模式渲染，隐藏缠论分析栏与非加密市场并默认选中 4h', async () => {
  const project = fileURLToPath(new URL('../', import.meta.url));
  const bundle = await build({
    absWorkingDir: project,
    entryPoints: ['app/page.tsx'],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    alias: { '@': project },
    jsx: 'automatic',
  });
  const compiled = { exports: {} as { default: ComponentType } };
  compileFunction(bundle.outputFiles[0].text, ['module', 'exports', 'require'])(
    compiled,
    compiled.exports,
    createRequire(import.meta.url),
  );
  const html = renderToStaticMarkup(createElement(compiled.exports.default));

  assert.match(html, /class="[^"]*cockpit-layout[^"]*"/);
  assert.match(html, /class="[^"]*cockpit-overview[^"]*"/);
  assert.match(html, /当前空仓等待 4h 突破信号/);
  assert.match(html, /<button class="active"[^>]*>4小时<\/button>/);
  assert.doesNotMatch(html, /class="sidebar"/);
  assert.doesNotMatch(html, /class="analysis-rail"/);
  assert.doesNotMatch(html, /class="outlook-panel"/);
  assert.doesNotMatch(html, /class="[^"]*watch-monitor[^"]*"/);
  assert.doesNotMatch(html, /class="[^"]*forecast-activity[^"]*"/);
});
