import type { AiPolicyView, DecisionPolicyView, StrategyView } from './live-engine-types.ts';

export type StrategyTranslator = (zh: string, en: string) => string;

export interface NextBarCloseSchedule {
  nextScanAtMs: number;
  remainingMs: number;
  remainingMinutes: number;
  remainingSeconds: number;
  utcClock: string;
  frequencyZh: string;
  frequencyEn: string;
}

const HOUR_MS = 3_600_000;
const FOUR_HOURS_MS = 14_400_000;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function offsetSuffix(offsetMs: number): string {
  const seconds = Math.max(0, Math.floor(offsetMs / 1000));
  return `:${pad2(Math.floor(seconds / 60) % 60)}:${pad2(seconds % 60)}`;
}

function utcClock(ms: number): string {
  const date = new Date(ms);
  return `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}:${pad2(date.getUTCSeconds())}`;
}

export function strategyDisplay(strategy: StrategyView | null | undefined, t: StrategyTranslator): string {
  if (strategy === 'wide_portfolio_b') {
    return t('宽池动态组合 (PORT_B)', 'Wide dynamic portfolio (PORT_B)');
  }
  if (strategy === 'multi_strategy') {
    return t('多策略分型并行 (C1+P1+C4+F1)', 'Multi-strategy archetype hub');
  }
  if (strategy === 'chan_trend_c1_4h') {
    return t('4h 缠论装甲趋势 (C1·N45)', '4h Chan-armored trend (C1·N45)');
  }
  if (strategy === 'donchian_trend_4h') {
    return t('4h 趋势突破 (Donchian N55)', '4h trend breakout (Donchian N55)');
  }
  if (strategy === 'chan_forecast') {
    return t('缠论看盘计划 (1h)', 'Chan forecast plan (1h)');
  }
  return t('未识别策略', 'Unknown strategy');
}

export function stopDriverDisplay(driver: string | null | undefined, t: StrategyTranslator): string {
  if (driver === 'CATASTROPHIC_25PCT') return t('25% 灾难止损', '25% Catastrophic SL');
  if (driver === 'CENTER_PROTECT') return t('新笔中枢垫高', 'New stroke center');
  if (driver === 'SHORT_TRAIL_2_8') return t('空头 2.8×ATR', 'Short 2.8×ATR');
  if (driver === 'POST_TRIM_TRAIL_1_8') return t('锁利后 1.8×ATR', 'Post-trim 1.8×ATR');
  if (driver === 'TRAIL_3_0') return t('P1 3.0×ATR', 'P1 3.0×ATR');
  if (driver === 'TRAIL_4H_3_0') return t('C4 4h 3.0×ATR', 'C4 4h 3.0×ATR');
  if (driver === 'INITIAL') return t('初始止损', 'Initial stop');
  return driver ?? '';
}

export function aiPolicyDisplay(
  aiPolicy: AiPolicyView | null | undefined,
  decisionPolicy: DecisionPolicyView | null | undefined,
  t: StrategyTranslator,
): string {
  if (aiPolicy === 'OFF') {
    return t('纯策略（AI 已关闭）', 'Pure strategy (AI off)');
  }
  if (aiPolicy === 'GRAY_ZONE') {
    return t('灰区离散风控（按需触发）', 'Gray-zone discrete risk control (on demand)');
  }
  if (decisionPolicy === 'PLAN_FIRST') {
    return t('传统模式 · 计划直驱（AI 并行）', 'Legacy mode · plan-first (AI in parallel)');
  }
  return t('传统模式 · AI 否决', 'Legacy mode · AI veto');
}

export function nextBarCloseSchedule(
  barIntervalMs: number,
  entryOffsetMs: number,
  nowMs: number,
): NextBarCloseSchedule {
  const intervalMs = Number.isFinite(barIntervalMs) && barIntervalMs > 0
    ? Math.floor(barIntervalMs)
    : HOUR_MS;
  const rawOffsetMs = Number.isFinite(entryOffsetMs) && entryOffsetMs > 0
    ? Math.floor(entryOffsetMs)
    : 0;
  const offsetMs = rawOffsetMs % intervalMs;
  const currentMs = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
  const aligned = Math.floor((currentMs - offsetMs) / intervalMs) * intervalMs + offsetMs;
  const nextScanAtMs = aligned > currentMs ? aligned : aligned + intervalMs;
  const remainingMs = Math.max(0, nextScanAtMs - currentMs);
  const suffix = offsetSuffix(offsetMs);

  let frequencyZh: string;
  let frequencyEn: string;
  if (intervalMs === HOUR_MS) {
    frequencyZh = `每小时 ${suffix} UTC`;
    frequencyEn = `Every hour at ${suffix} UTC`;
  } else if (intervalMs === FOUR_HOURS_MS) {
    frequencyZh = `每 4 小时 UTC 00/04/08/12/16/20${suffix}`;
    frequencyEn = `Every 4h at 00/04/08/12/16/20${suffix} UTC`;
  } else {
    const hours = intervalMs / HOUR_MS;
    const every = Number.isInteger(hours) ? `${hours} 小时` : `${intervalMs}ms`;
    const everyEn = Number.isInteger(hours) ? `${hours}h` : `${intervalMs}ms`;
    frequencyZh = `每 ${every} UTC ${suffix}`;
    frequencyEn = `Every ${everyEn} at ${suffix} UTC`;
  }

  return {
    nextScanAtMs,
    remainingMs,
    remainingMinutes: Math.floor(remainingMs / 60_000),
    remainingSeconds: Math.ceil(remainingMs / 1000),
    utcClock: utcClock(nextScanAtMs),
    frequencyZh,
    frequencyEn,
  };
}

/** 标记价到止损价的有符号百分比；多头止损在下方为负，空头止损在上方为正。 */
export function stopDistancePct(
  direction: 'LONG' | 'SHORT',
  markPrice: number,
  stopPrice: number,
): number | null {
  if (
    (direction !== 'LONG' && direction !== 'SHORT')
    || !Number.isFinite(markPrice)
    || !Number.isFinite(stopPrice)
    || markPrice === 0
  ) {
    return null;
  }
  const value = ((stopPrice - markPrice) / Math.abs(markPrice)) * 100;
  return Math.round(value * 10_000) / 10_000;
}

export function formatTrailingRevision(
  clientOrderId: string | null | undefined,
  t?: StrategyTranslator,
): string {
  const match = clientOrderId?.match(/_SLR(\d+)$/);
  if (!match) return t ? t('初始 SL', 'Initial SL') : '初始 SL';
  const revision = match[1];
  return t ? t(`移动 #${revision}`, `Trailing #${revision}`) : `移动 #${revision}`;
}
