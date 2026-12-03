import type { Interval } from './market-types.ts';
import type {
  DecisionSummary,
  EngineSnapshot,
  FeedStatus,
  PositionView,
  ReconcileStatus,
  RiskView,
} from './live-engine-types.ts';
import { formatTrailingRevision, stopDistancePct } from './live-strategy-format.ts';

export type WorkspaceMode = 'cockpit' | 'pro' | 'study';
export type CockpitTone = 'ok' | 'warn' | 'bad' | 'neutral';
export type CockpitTranslator = (zh: string, en: string) => string;

export const WORKSPACE_MODE_STORAGE_KEY = 'tw-workspace-mode-v1';

export interface CockpitBadgeCopy {
  title: string;
  hint: string;
  tone: CockpitTone;
}

export interface ScanCountdownCopy {
  clockLabel: string;
  remainingLabel: string;
  combinedLabel: string;
}

export interface SafetyLineView {
  limitUsd: number | null;
  usedUsd: number | null;
  remainingUsd: number | null;
  safePct: number | null;
  tripped: boolean;
  summary: string;
}

export interface SafetyBudgetsView {
  equityUsd: number | null;
  availableUsd: number | null;
  todayPnlUsd: number | null;
  daily: SafetyLineView;
  drawdown: SafetyLineView;
}

export interface PositionStopImpact {
  stopPrice: number | null;
  revisionLabel: string | null;
  pnlAtStopUsd: number | null;
  kind: 'locked_profit' | 'max_loss' | 'unknown';
  distancePct: number | null;
  headline: string;
  tpModeTitle: string;
  tpModeHint: string;
  protectionComplete: boolean;
  protectionSummary: string;
}

export interface DecisionHeadline {
  title: string;
  hint: string;
  rawCode: string;
  tone: CockpitTone;
}

const BAR_MS_INTERVALS: Array<[number, Interval]> = [
  [60_000, '1m'],
  [300_000, '5m'],
  [900_000, '15m'],
  [1_800_000, '30m'],
  [3_600_000, '1h'],
  [14_400_000, '4h'],
  [86_400_000, '1d'],
  [604_800_000, '1w'],
];

const RISK_REASON_CODES: Array<[string, string, string, CockpitTone]> = [
  ['MANUAL_PAUSED', '已暂停开仓，跳过本次信号', 'Skipped (entries paused)', 'warn'],
  ['KILL_SWITCH_ACTIVE', '熔断锁定中，禁止开新仓', 'Blocked by active kill switch', 'bad'],
  ['GLOBAL_DRAWDOWN_LIMIT', '触及总回撤停机线，禁止开仓', 'Blocked by 20% drawdown stop', 'bad'],
  ['DAILY_LOSS_LIMIT', '触及今日亏损熔断线，今日停开', 'Blocked by 5% daily loss limit', 'bad'],
  ['MAX_CONCURRENT_POSITIONS', '已有持仓占满上限，不再加仓', 'Skipped (max open positions reached)', 'neutral'],
  ['SKIPPED_CHASE_LIMIT', '价格偏离过大，防追高已放弃', 'Skipped (anti-chase price guard)', 'warn'],
  ['COOLDOWN_AFTER_LOSSES', '连亏冷静期中，暂不开新仓', 'In post-loss cooldown', 'warn'],
  ['FEED_STALE', '行情不够新鲜，安全暂停开仓', 'Skipped (stale market feed)', 'warn'],
  ['RECONCILE_DIRTY', '账本待核对一致，暂不开新仓', 'Skipped (reconcile mismatch)', 'warn'],
  ['BELOW_MIN_NOTIONAL', '下单金额低于交易所最小限制', 'Skipped (below exchange minimum)', 'neutral'],
  ['LOW_RR_LIVE', '盈亏比不达标，放弃本次入场', 'Skipped (reward/risk too low)', 'neutral'],
  ['DIRECTION_CONFLICT', '多空方向冲突，安全观望', 'Skipped (direction conflict)', 'neutral'],
  ['LOW_CONFIDENCE', '信号把握度不足，继续观望', 'Skipped (confidence too low)', 'neutral'],
  ['INVALID_STOP', '止损位置异常，安全放弃开仓', 'Skipped (invalid stop anchor)', 'warn'],
];

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear()
    && a.getMonth() === b.getMonth()
    && a.getDate() === b.getDate();
}

export function parseWorkspaceMode(raw: string | null | undefined): WorkspaceMode {
  if (raw === 'pro') return 'pro';
  if (raw === 'study') return 'study';
  return 'cockpit';
}

export function intervalFromBarMs(barIntervalMs: number | null | undefined): Interval | null {
  if (typeof barIntervalMs !== 'number' || !Number.isFinite(barIntervalMs)) return null;
  const rounded = Math.round(barIntervalMs);
  for (const [ms, interval] of BAR_MS_INTERVALS) {
    if (ms === rounded) return interval;
  }
  return null;
}

export function formatScanCountdown(
  nextScanAtMs: number,
  nowMs: number,
  locale: string,
  t: CockpitTranslator,
): ScanCountdownCopy {
  const target = new Date(nextScanAtMs);
  const now = new Date(nowMs);
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);

  const timePart = `${pad2(target.getHours())}:${pad2(target.getMinutes())}:${pad2(target.getSeconds())}`;
  let dayPart: string;
  if (sameLocalDay(target, now)) {
    dayPart = t('今天', 'Today');
  } else if (sameLocalDay(target, tomorrow)) {
    dayPart = t('明天', 'Tomorrow');
  } else {
    dayPart = target.toLocaleDateString(locale, { month: '2-digit', day: '2-digit' });
  }
  const clockLabel = `${dayPart} ${timePart}`;

  const totalSeconds = Math.max(0, Math.ceil((nextScanAtMs - nowMs) / 1000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;

  let remainingLabel: string;
  if (hours > 0) {
    remainingLabel = t(`还有 ${hours}小时${minutes}分`, `in ${hours}h ${minutes}m`);
  } else if (minutes > 0) {
    remainingLabel = t(`还有 ${minutes}分${seconds}秒`, `in ${minutes}m ${seconds}s`);
  } else {
    remainingLabel = t(`还有 ${seconds}秒`, `in ${seconds}s`);
  }

  return {
    clockLabel,
    remainingLabel,
    combinedLabel: `${clockLabel} · ${remainingLabel}`,
  };
}

export function translateFeedStatus(
  status: FeedStatus | null | undefined,
  t: CockpitTranslator,
): CockpitBadgeCopy {
  if (status === 'HEALTHY') {
    return {
      title: t('行情流正常', 'Market feed healthy'),
      hint: t('实时 K 线与价格同步正常', 'Candles and prices are updating on time'),
      tone: 'ok',
    };
  }
  if (status === 'HALT_NEW_ENTRIES') {
    return {
      title: t('行情异常已停开', 'Feed halted (no new entries)'),
      hint: t('行情延迟或中断，已自动禁止开新仓', 'Feed stale or delayed; new entries paused'),
      tone: 'bad',
    };
  }
  return {
    title: t('等待行情检测', 'Awaiting feed status'),
    hint: t('连接引擎后显示实时行情健康状态', 'Feed health appears once the engine connects'),
    tone: 'neutral',
  };
}

export function translateReconcileStatus(
  status: ReconcileStatus | null | undefined,
  t: CockpitTranslator,
): CockpitBadgeCopy {
  if (status === 'CLEAN') {
    return {
      title: t('账本核对一致', 'Ledger reconciled'),
      hint: t('本地账本与交易所持仓、保护单完全一致', 'Local ledger matches exchange positions and orders'),
      tone: 'ok',
    };
  }
  if (status === 'DIRTY') {
    return {
      title: t('账本存在差异', 'Reconcile mismatch'),
      hint: t('本地与交易所记录存在差异，暂停开新仓', 'Mismatch detected; new entries paused until reconciled'),
      tone: 'warn',
    };
  }
  return {
    title: t('等待对账', 'Awaiting reconcile'),
    hint: t('连接引擎后核对本地与交易所状态', 'Reconcile status appears once connected'),
    tone: 'neutral',
  };
}

export function translateTpMode(
  tpMode: string | null | undefined,
  t: CockpitTranslator,
): { title: string; hint: string } {
  if (tpMode === 'TRAILING_ONLY') {
    return {
      title: t('移动止损跟踪', 'Trailing-stop only'),
      hint: t('让利润奔跑，不设死止盈', 'Let profits run with no fixed take-profit'),
    };
  }
  if (tpMode === 'TP1_FULL') {
    return {
      title: t('固定止盈全平', 'Fixed TP1 full exit'),
      hint: t('到达目标位后一次性平仓', 'Close full position at TP1'),
    };
  }
  if (tpMode === 'SPLIT_50_50') {
    return {
      title: t('分批止盈 (50/50)', 'Split TP1 / TP2 (50/50)'),
      hint: t('先止盈一半，剩余继续跟踪', 'Take half at TP1, trail the rest'),
    };
  }
  return {
    title: t('保护跟踪中', 'Protection active'),
    hint: t('由交易所保护单看守当前仓位', 'Protected by exchange-side orders'),
  };
}

export function translateStatusCode(
  code: string,
  t: CockpitTranslator,
): { title: string; hint: string } {
  switch (code) {
    case 'TRAILING_ONLY':
      return translateTpMode('TRAILING_ONLY', t);
    case 'CLEAN': {
      const copy = translateReconcileStatus('CLEAN', t);
      return { title: copy.title, hint: copy.hint };
    }
    case 'DIRTY': {
      const copy = translateReconcileStatus('DIRTY', t);
      return { title: copy.title, hint: copy.hint };
    }
    case 'HEALTHY': {
      const copy = translateFeedStatus('HEALTHY', t);
      return { title: copy.title, hint: copy.hint };
    }
    case 'HALT_NEW_ENTRIES': {
      const copy = translateFeedStatus('HALT_NEW_ENTRIES', t);
      return { title: copy.title, hint: copy.hint };
    }
    case 'EXECUTED':
      return {
        title: t('已按计划开仓', 'Opened per plan'),
        hint: t('满足突破条件且通过风控，已下单并挂好保护单', 'Breakout and risk checks passed; order and protection placed'),
      };
    case 'SKIPPED_NO_PLAN':
      return {
        title: t('未触发突破，继续空仓', 'No breakout — stayed flat'),
        hint: t('本次 4h 收线未满足突破条件，保持空仓等待', 'No qualifying breakout at bar close; staying flat'),
      };
    case 'VETOED_BY_AI':
      return {
        title: t('AI 认为风险偏高，已拦下观望', 'Vetoed by AI — stayed flat'),
        hint: t('风控顾问认为当前边界风险偏大，放弃本次开仓', 'AI risk check vetoed this entry'),
      };
    case 'AI_FALLBACK_HOLD':
      return {
        title: t('AI 服务异常，保守空仓观望', 'AI fallback — stayed flat'),
        hint: t('未能取得有效风控答复，按保守原则观望', 'Could not reach AI check; stayed flat safely'),
      };
    case 'REJECTED_BY_RISK':
      return {
        title: t('风控拦截未开仓', 'Blocked by risk guard'),
        hint: t('触发风控保护规则，本次不开仓', 'Risk guard prevented this entry'),
      };
    default:
      return { title: code, hint: '' };
  }
}

export function translateDecisionHeadline(
  decision: Pick<DecisionSummary, 'aiAction' | 'finalGateStatus' | 'rejectReason' | 'planDirection'>,
  t: CockpitTranslator,
): DecisionHeadline {
  const status = decision.finalGateStatus;
  const reason = decision.rejectReason ?? '';

  if (status === 'EXECUTED') {
    const dir = decision.aiAction === 'LONG' || decision.planDirection === 'LONG'
      ? t('已按计划开多', 'Opened long per plan')
      : decision.aiAction === 'SHORT' || decision.planDirection === 'SHORT'
        ? t('已按计划开空', 'Opened short per plan')
        : t('已按计划开仓', 'Opened per plan');
    return {
      title: dir,
      hint: t('通过风控核验并已在交易所挂好止损保护单', 'Passed risk checks with exchange stop protection'),
      rawCode: status,
      tone: 'ok',
    };
  }

  if (status === 'VETOED_BY_AI') {
    return {
      title: t('AI 认为风险偏高，已拦下观望', 'Vetoed by AI — stayed flat'),
      hint: reason || t('灰区风控判定边界风险偏大，不追单', 'Gray-zone filter flagged elevated risk'),
      rawCode: status,
      tone: 'warn',
    };
  }

  if (status === 'AI_FALLBACK_HOLD') {
    return {
      title: t('AI 响应异常，保守空仓观望', 'AI fallback — stayed flat'),
      hint: reason || t('未获有效风控结论，按安全原则观望', 'No valid AI response; safely stayed flat'),
      rawCode: status,
      tone: 'warn',
    };
  }

  if (status === 'SKIPPED_NO_PLAN') {
    return {
      title: t('未触发突破，继续空仓', 'No breakout — stayed flat'),
      hint: t('当前未走出有效突破信号，耐心等待下一根 K 线', 'No valid breakout signal; waiting for next bar'),
      rawCode: status,
      tone: 'neutral',
    };
  }

  if (status === 'REJECTED_BY_RISK') {
    for (const [code, zh, en, tone] of RISK_REASON_CODES) {
      if (reason.includes(code)) {
        return {
          title: t(zh, en),
          hint: reason,
          rawCode: code,
          tone,
        };
      }
    }
    if (decision.aiAction === 'HOLD') {
      return {
        title: t('未触发突破，继续空仓', 'No breakout — stayed flat'),
        hint: reason || t('当前处于观望状态，未产生开仓指令', 'Holding flat; no entry signal'),
        rawCode: 'HOLD',
        tone: 'neutral',
      };
    }
    return {
      title: t('风控拦截未开仓', 'Blocked by risk guard'),
      hint: reason || t('硬风控未放行，已保护资金安全', 'Risk rules blocked entry'),
      rawCode: status,
      tone: 'warn',
    };
  }

  if (decision.aiAction === 'HOLD') {
    return {
      title: t('未触发突破，继续空仓', 'No breakout — stayed flat'),
      hint: reason || t('保持空仓等待', 'Staying flat'),
      rawCode: status || 'HOLD',
      tone: 'neutral',
    };
  }

  const fallback = translateStatusCode(status, t);
  return {
    title: fallback.title,
    hint: reason || fallback.hint,
    rawCode: status,
    tone: 'neutral',
  };
}

function fmtUsd(value: number): string {
  return Math.abs(value).toFixed(2);
}

export function computeSafetyBudgets(
  risk: RiskView | null,
  account: EngineSnapshot['account'],
  t: CockpitTranslator,
): SafetyBudgetsView {
  const equityUsd = account?.equityUsd ?? risk?.equityUsd ?? null;
  const availableUsd = account?.availableUsd ?? null;
  const todayPnlUsd = risk
    ? risk.dayLossUsd
    : account
      ? account.realizedPnlTodayUsd + account.unrealizedPnlUsd
      : null;

  const dailyLimitUsd = risk?.dailyLimitUsd ?? null;
  const dailyUsed = risk ? Math.max(0, -risk.dayLossUsd) : null;
  const dailyRemaining = dailyLimitUsd !== null && dailyUsed !== null
    ? Math.max(0, dailyLimitUsd - dailyUsed)
    : null;
  const dailySafePct = dailyLimitUsd !== null && dailyLimitUsd > 0 && dailyRemaining !== null
    ? Math.max(0, Math.min(100, (dailyRemaining / dailyLimitUsd) * 100))
    : null;

  let dailySummary: string;
  if (!risk || dailyLimitUsd === null || dailyRemaining === null || dailyUsed === null) {
    dailySummary = t('等待同步今日亏损熔断线额度', 'Waiting for daily loss limit data');
  } else if (risk.dailyTripped) {
    dailySummary = t('已触及今日 5% 亏损熔断线，今日禁止开新仓', 'Daily 5% loss limit tripped — new entries paused today');
  } else if (risk.dayLossUsd >= 0) {
    dailySummary = t(
      `今日盈利中，5% 熔断线还有 ${fmtUsd(dailyRemaining)} U 安全缓冲`,
      `In profit today · ${fmtUsd(dailyRemaining)} USDT buffer to 5% daily limit`,
    );
  } else {
    dailySummary = t(
      `今日已用亏损 ${fmtUsd(dailyUsed)} U，距 5% 熔断线还剩 ${fmtUsd(dailyRemaining)} U`,
      `Used ${fmtUsd(dailyUsed)} USDT today · ${fmtUsd(dailyRemaining)} USDT left before 5% limit`,
    );
  }

  const drawdownLimitUsd = risk?.drawdownLimitUsd ?? null;
  const drawdownUsed = risk ? Math.max(0, risk.drawdownUsd) : null;
  const drawdownRemaining = drawdownLimitUsd !== null && drawdownUsed !== null
    ? Math.max(0, drawdownLimitUsd - drawdownUsed)
    : null;
  const drawdownSafePct = drawdownLimitUsd !== null && drawdownLimitUsd > 0 && drawdownRemaining !== null
    ? Math.max(0, Math.min(100, (drawdownRemaining / drawdownLimitUsd) * 100))
    : null;

  let drawdownSummary: string;
  if (!risk || drawdownLimitUsd === null || drawdownRemaining === null || drawdownUsed === null) {
    drawdownSummary = t('等待同步总回撤停机线额度', 'Waiting for total drawdown limit data');
  } else if (risk.globalKilled) {
    drawdownSummary = t('已触发总停机或人工熔断，须人工核查解锁', 'Global kill switch locked — manual unlock required');
  } else if (risk.drawdownUsd <= 0) {
    drawdownSummary = t(
      `账户处于净盈利区，20% 停机线还有 ${fmtUsd(drawdownRemaining)} U 缓冲`,
      `Net profitable vs start · ${fmtUsd(drawdownRemaining)} USDT buffer to 20% stop`,
    );
  } else {
    drawdownSummary = t(
      `当前回撤 ${fmtUsd(drawdownUsed)} U，距 20% 停机线还剩 ${fmtUsd(drawdownRemaining)} U`,
      `Drawdown ${fmtUsd(drawdownUsed)} USDT · ${fmtUsd(drawdownRemaining)} USDT left before 20% stop`,
    );
  }

  return {
    equityUsd,
    availableUsd,
    todayPnlUsd,
    daily: {
      limitUsd: dailyLimitUsd,
      usedUsd: dailyUsed,
      remainingUsd: dailyRemaining,
      safePct: dailySafePct,
      tripped: risk?.dailyTripped ?? false,
      summary: dailySummary,
    },
    drawdown: {
      limitUsd: drawdownLimitUsd,
      usedUsd: drawdownUsed,
      remainingUsd: drawdownRemaining,
      safePct: drawdownSafePct,
      tripped: risk?.globalKilled ?? false,
      summary: drawdownSummary,
    },
  };
}

export function computePositionStopImpact(
  position: PositionView,
  t: CockpitTranslator,
): PositionStopImpact {
  const protection = position.protection;
  const stop = protection?.stopLoss ?? null;
  const stopPrice = stop && Number.isFinite(stop.stopPrice) ? stop.stopPrice : null;
  const revisionLabel = stop ? formatTrailingRevision(stop.clientOrderId, t) : null;
  const tpInfo = translateTpMode(protection?.tpMode, t);
  const protectionComplete = Boolean(protection?.complete && protection?.exchangeConfirmed);
  const protectionSummary = !protection
    ? t('缺少保护单，请立即核对交易所', 'Missing protection orders — check exchange')
    : !protectionComplete
      ? t('保护单待补齐或未完全确认', 'Protection incomplete or awaiting exchange confirm')
      : t('保护单完整 · 交易所已托管', 'Protection complete · guarded on exchange');

  if (stopPrice === null || !Number.isFinite(position.entryPrice)) {
    return {
      stopPrice: null,
      revisionLabel,
      pnlAtStopUsd: null,
      kind: 'unknown',
      distancePct: null,
      headline: t('暂无有效交易所止损单，请前往观测台核对', 'No active exchange stop-loss found — verify in console'),
      tpModeTitle: tpInfo.title,
      tpModeHint: tpInfo.hint,
      protectionComplete,
      protectionSummary,
    };
  }

  const qty = Math.abs(position.positionAmt);
  const pnlAtStopUsd = position.direction === 'LONG'
    ? (stopPrice - position.entryPrice) * qty
    : (position.entryPrice - stopPrice) * qty;
  const distanceRaw = stopDistancePct(position.direction, position.markPrice, stopPrice);
  const distancePct = distanceRaw === null ? null : Math.abs(distanceRaw);
  const distanceText = distancePct !== null
    ? t(` · 距现价 ${distancePct.toFixed(2)}%`, ` · ${distancePct.toFixed(2)}% from mark`)
    : '';

  if (pnlAtStopUsd >= 0) {
    return {
      stopPrice,
      revisionLabel,
      pnlAtStopUsd,
      kind: 'locked_profit',
      distancePct,
      headline: t(
        `已锁住约 +${pnlAtStopUsd.toFixed(2)} U 利润${distanceText}`,
        `Locked ~ +${pnlAtStopUsd.toFixed(2)} USDT profit${distanceText}`,
      ),
      tpModeTitle: tpInfo.title,
      tpModeHint: tpInfo.hint,
      protectionComplete,
      protectionSummary,
    };
  }

  return {
    stopPrice,
    revisionLabel,
    pnlAtStopUsd,
    kind: 'max_loss',
    distancePct,
    headline: t(
      `最坏情况约亏 -${Math.abs(pnlAtStopUsd).toFixed(2)} U${distanceText}`,
      `Worst-case stop loss ~ -${Math.abs(pnlAtStopUsd).toFixed(2)} USDT${distanceText}`,
    ),
    tpModeTitle: tpInfo.title,
    tpModeHint: tpInfo.hint,
    protectionComplete,
    protectionSummary,
  };
}
