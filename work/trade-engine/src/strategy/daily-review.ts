/**
 * 每日币种性格分型与策略路由巡检日志（模式 A：半自动审批流）。
 *
 * - 每日 UTC 00:05（北京时间 08:05 日线收盘后）自动刷新 180d 稳定指标并落库；
 * - 逐币记录：维持（MAINTAIN）/ 漂移观察第 N/14 天（WATCH_DRIFT）/ 满 14 天建议变更（RECOMMEND_CHANGE）/
 *   人工已采纳变更（ACCEPTED_CHANGE）/ 人工确认维持（DISMISSED_MAINTAIN）/ 人工覆写（MANUAL_OVERRIDE）；
 * - 所有操作与维持决定均附带精确的量化理由与时间戳，支持事后复盘与一键审批。
 */
import type { BrokerAdapter } from '../brokers/types.ts';
import type { RuntimeConfig, SymbolConfig } from '../config.ts';
import type { Db } from '../db/client.ts';
import { insertEngineEvent, systemTraceId } from '../db/audit.ts';
import { writeStrategyOverrides } from '../db/strategy-store.ts';
import {
  archetypeLabels,
  computeMacroMarketRegime,
  recommendedStrategiesForArchetype,
  STRATEGY_CATALOG,
  type CoinArchetype,
  type MultiStrategyId,
} from './archetype.ts';
import {
  getEffectiveMultiStrategyConfig,
  seedArchetypeRegistry,
  warmupArchetypeRegistry,
  type LiveSymbolStrategyState,
} from './multi-strategy-runner.ts';

export const DAILY_DRIFT_CONFIRM_DAYS = 14;
export const DAILY_REVIEW_SCHEDULE_ZH = '每日 08:05（UTC 00:05 日线收盘后）自动巡检';

export type DailyReviewTrigger = 'SCHEDULED_DAILY' | 'BOOT_INIT' | 'MANUAL_REFRESH';

export type DailyReviewDecision =
  | 'MAINTAIN'
  | 'WATCH_DRIFT'
  | 'RECOMMEND_CHANGE'
  | 'ACCEPTED_CHANGE'
  | 'DISMISSED_MAINTAIN'
  | 'MANUAL_OVERRIDE';

export interface ArchetypeDailyReviewItem {
  symbol: string;
  enabled: boolean;
  activeArchetype: CoinArchetype;
  activeArchetypeLabelZh: string;
  rollingSuggestedArchetype: CoinArchetype | null;
  medAtr4hPct: number | null;
  betaToBtc4h: number | null;
  vr12_60d: number | null;
  rollingWindowDays: number | null;
  driftStreakDays: number;
  confirmThresholdDays: number;
  decision: DailyReviewDecision;
  currentStrategies: MultiStrategyId[];
  proposedStrategies: MultiStrategyId[] | null;
  reasonZh: string;
  operatorActionAtMs: number | null;
  operatorNoteZh: string | null;
}

export interface ArchetypeDailyReviewRecord {
  reviewDateUtc: string;
  reviewedAtMs: number;
  triggerSource: DailyReviewTrigger;
  macroRegime: string;
  macroVr12_60d: number | null;
  macroAtr4h_180d: number | null;
  macroNoteZh: string;
  maintainCount: number;
  watchDriftCount: number;
  recommendCount: number;
  changedCount: number;
  summaryZh: string;
  items: ArchetypeDailyReviewItem[];
}

interface RawDailyReviewRow {
  review_date_utc: string;
  reviewed_at_ms: number;
  trigger_source: DailyReviewTrigger;
  macro_regime: string;
  macro_vr12_60d: number | null;
  macro_atr4h_180d: number | null;
  macro_note_zh: string;
  maintain_count: number;
  watch_drift_count: number;
  recommend_count: number;
  changed_count: number;
  summary_zh: string;
  items_json: string;
}

function utcDateKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function codesOf(list: readonly MultiStrategyId[]): string {
  return list.length > 0 ? list.map((id) => STRATEGY_CATALOG[id].code).join('+') : '无';
}

function parseRow(row: RawDailyReviewRow): ArchetypeDailyReviewRecord {
  let items: ArchetypeDailyReviewItem[] = [];
  try {
    const parsed = JSON.parse(row.items_json);
    if (Array.isArray(parsed)) items = parsed as ArchetypeDailyReviewItem[];
  } catch {
    items = [];
  }
  return {
    reviewDateUtc: row.review_date_utc,
    reviewedAtMs: Number(row.reviewed_at_ms),
    triggerSource: row.trigger_source,
    macroRegime: row.macro_regime,
    macroVr12_60d: row.macro_vr12_60d,
    macroAtr4h_180d: row.macro_atr4h_180d,
    macroNoteZh: row.macro_note_zh,
    maintainCount: Number(row.maintain_count),
    watchDriftCount: Number(row.watch_drift_count),
    recommendCount: Number(row.recommend_count),
    changedCount: Number(row.changed_count),
    summaryZh: row.summary_zh,
    items,
  };
}

export function getDailyArchetypeReview(db: Db, reviewDateUtc: string): ArchetypeDailyReviewRecord | null {
  const row = db.get<RawDailyReviewRow>(
    'SELECT * FROM archetype_daily_reviews WHERE review_date_utc = ?',
    [reviewDateUtc],
  );
  return row ? parseRow(row) : null;
}

export function listDailyArchetypeReviews(db: Db, limit = 30): ArchetypeDailyReviewRecord[] {
  const safeLimit = Math.max(1, Math.min(90, Math.floor(limit)));
  const rows = db.all<RawDailyReviewRow>(
    'SELECT * FROM archetype_daily_reviews ORDER BY review_date_utc DESC LIMIT ?',
    [safeLimit],
  );
  return rows.map(parseRow);
}

function computeCountsAndSummary(
  items: readonly ArchetypeDailyReviewItem[],
  macroLabelZh: string,
): {
  maintainCount: number;
  watchDriftCount: number;
  recommendCount: number;
  changedCount: number;
  summaryZh: string;
} {
  let maintainCount = 0;
  let watchDriftCount = 0;
  let recommendCount = 0;
  let changedCount = 0;
  for (const item of items) {
    if (item.decision === 'MAINTAIN' || item.decision === 'DISMISSED_MAINTAIN') maintainCount += 1;
    else if (item.decision === 'WATCH_DRIFT') watchDriftCount += 1;
    else if (item.decision === 'RECOMMEND_CHANGE') recommendCount += 1;
    else if (item.decision === 'ACCEPTED_CHANGE' || item.decision === 'MANUAL_OVERRIDE') changedCount += 1;
  }
  const parts: string[] = [
    `宏观：${macroLabelZh}`,
    `维持 ${maintainCount}`,
    `漂移观察 ${watchDriftCount}`,
  ];
  if (recommendCount > 0) parts.push(`待审批建议变更 ${recommendCount}`);
  if (changedCount > 0) parts.push(`已变更/覆写 ${changedCount}`);
  return {
    maintainCount,
    watchDriftCount,
    recommendCount,
    changedCount,
    summaryZh: parts.join(' · '),
  };
}

export function saveDailyArchetypeReview(db: Db, record: ArchetypeDailyReviewRecord): void {
  db.run(
    `INSERT INTO archetype_daily_reviews
      (review_date_utc, reviewed_at_ms, trigger_source, macro_regime, macro_vr12_60d, macro_atr4h_180d,
       macro_note_zh, maintain_count, watch_drift_count, recommend_count, changed_count, summary_zh, items_json)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(review_date_utc) DO UPDATE SET
       reviewed_at_ms = excluded.reviewed_at_ms,
       trigger_source = excluded.trigger_source,
       macro_regime = excluded.macro_regime,
       macro_vr12_60d = excluded.macro_vr12_60d,
       macro_atr4h_180d = excluded.macro_atr4h_180d,
       macro_note_zh = excluded.macro_note_zh,
       maintain_count = excluded.maintain_count,
       watch_drift_count = excluded.watch_drift_count,
       recommend_count = excluded.recommend_count,
       changed_count = excluded.changed_count,
       summary_zh = excluded.summary_zh,
       items_json = excluded.items_json`,
    [
      record.reviewDateUtc,
      record.reviewedAtMs,
      record.triggerSource,
      record.macroRegime,
      record.macroVr12_60d,
      record.macroAtr4h_180d,
      record.macroNoteZh,
      record.maintainCount,
      record.watchDriftCount,
      record.recommendCount,
      record.changedCount,
      record.summaryZh,
      JSON.stringify(record.items),
    ],
  );
}

function sameStrategySet(a: readonly MultiStrategyId[], b: readonly MultiStrategyId[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((x) => setA.has(x));
}

function buildProposedStrategies(
  suggested: CoinArchetype,
  enabledGlobal: readonly MultiStrategyId[],
): MultiStrategyId[] {
  const enabledSet = new Set(enabledGlobal);
  const rec = recommendedStrategiesForArchetype(suggested).filter((id) => enabledSet.has(id));
  return rec.length > 0 ? rec : [...enabledGlobal];
}

export function buildDailyArchetypeReview(params: {
  db: Db;
  config: RuntimeConfig;
  registry: Map<string, LiveSymbolStrategyState>;
  triggerSource: DailyReviewTrigger;
  nowMs?: number;
}): ArchetypeDailyReviewRecord {
  const { db, config, registry, triggerSource } = params;
  const nowMs = params.nowMs ?? Date.now();
  const reviewDateUtc = utcDateKey(nowMs);
  seedArchetypeRegistry(config, db, config.live.symbols, registry, nowMs);
  const eff = getEffectiveMultiStrategyConfig(config, db);

  const states = config.live.symbols
    .map((sc) => registry.get(sc.symbol))
    .filter((x): x is LiveSymbolStrategyState => x !== undefined);
  const macro = computeMacroMarketRegime(states);

  // 读取前一日日志计算连续漂移天数（Streak），以及读取今日已有日志保留当日已做的人工审批记录
  const prevRow = db.get<RawDailyReviewRow>(
    'SELECT * FROM archetype_daily_reviews WHERE review_date_utc < ? ORDER BY review_date_utc DESC LIMIT 1',
    [reviewDateUtc],
  );
  const prevMap = new Map<string, ArchetypeDailyReviewItem>();
  if (prevRow) {
    for (const item of parseRow(prevRow).items) prevMap.set(item.symbol, item);
  }
  const existingToday = getDailyArchetypeReview(db, reviewDateUtc);
  const todayMap = new Map<string, ArchetypeDailyReviewItem>();
  if (existingToday) {
    for (const item of existingToday.items) todayMap.set(item.symbol, item);
  }

  const items: ArchetypeDailyReviewItem[] = states.map((st) => {
    const m = st.metrics;
    const prev = prevMap.get(st.symbol);
    const todayPrev = todayMap.get(st.symbol);
    const symOverride = eff.symbolOverrides[st.symbol];
    const currentStrategies = st.activeStrategies.map((a) => a.strategyId);
    const suggested = m.rollingSuggestedArchetype;

    let driftStreakDays = 0;
    if (m.driftDetected && suggested) {
      if (prev && prev.driftStreakDays > 0 && prev.rollingSuggestedArchetype === suggested) {
        driftStreakDays = prev.driftStreakDays + 1;
      } else {
        driftStreakDays = 1;
      }
    }

    const proposedStrategies =
      m.driftDetected && suggested ? buildProposedStrategies(suggested, eff.enabledStrategies) : null;
    const hasManualOverride = Boolean(symOverride?.strategies && symOverride.strategies.length > 0);
    const metricsSummary =
      m.medAtr4hPct !== null && m.betaToBtc4h !== null
        ? `近${m.rollingWindowDays ?? 180}d ATR4h=${m.medAtr4hPct.toFixed(2)}% · β=${m.betaToBtc4h.toFixed(2)}`
        : '180d 滚动窗口预热中';

    let decision: DailyReviewDecision = 'MAINTAIN';
    let reasonZh: string;
    let operatorActionAtMs: number | null = todayPrev?.operatorActionAtMs ?? null;
    let operatorNoteZh: string | null = todayPrev?.operatorNoteZh ?? null;

    if (!st.enabled) {
      decision = 'MAINTAIN';
      reasonZh = `该币已手工休眠（${metricsSummary}），暂不参与扫描。`;
    } else if (todayPrev && (todayPrev.decision === 'ACCEPTED_CHANGE' || todayPrev.decision === 'DISMISSED_MAINTAIN')) {
      decision = todayPrev.decision;
      reasonZh = todayPrev.reasonZh;
    } else if (hasManualOverride) {
      decision = 'MANUAL_OVERRIDE';
      reasonZh = `当前按人工覆写运行 ${codesOf(currentStrategies)}（${metricsSummary}${m.driftDetected && m.driftNoteZh ? `；监测提示：${m.driftNoteZh}` : ''}）。`;
    } else if (m.driftDetected && suggested && proposedStrategies && !sameStrategySet(currentStrategies, proposedStrategies)) {
      const targetLabel = archetypeLabels(suggested).zh;
      if (driftStreakDays >= DAILY_DRIFT_CONFIRM_DAYS) {
        decision = 'RECOMMEND_CHANGE';
        reasonZh = `${metricsSummary}，已连续 ${driftStreakDays}/${DAILY_DRIFT_CONFIRM_DAYS} 天落入「${targetLabel}」（${m.driftNoteZh ?? '波动/弹性跨档'}），满足防抖确认期，建议将策略由 ${codesOf(currentStrategies)} 调整为 ${codesOf(proposedStrategies)}（待人工审批）。`;
      } else {
        decision = 'WATCH_DRIFT';
        reasonZh = `${metricsSummary}，连续第 ${driftStreakDays}/${DAILY_DRIFT_CONFIRM_DAYS} 天偏离至「${targetLabel}」（${m.driftNoteZh ?? '波动/弹性跨档'}）；未满 ${DAILY_DRIFT_CONFIRM_DAYS} 天防抖观察期，暂维持 ${codesOf(currentStrategies)} 继续观察。`;
      }
    } else {
      decision = 'MAINTAIN';
      reasonZh = `${metricsSummary}，稳定处于「${st.archetypeLabelZh}」舒适区间，无跨档漂移，维持 ${codesOf(currentStrategies)}。`;
    }

    return {
      symbol: st.symbol,
      enabled: st.enabled,
      activeArchetype: st.archetype,
      activeArchetypeLabelZh: st.archetypeLabelZh,
      rollingSuggestedArchetype: suggested,
      medAtr4hPct: m.medAtr4hPct,
      betaToBtc4h: m.betaToBtc4h,
      vr12_60d: m.vr12_60d,
      rollingWindowDays: m.rollingWindowDays,
      driftStreakDays,
      confirmThresholdDays: DAILY_DRIFT_CONFIRM_DAYS,
      decision,
      currentStrategies,
      proposedStrategies,
      reasonZh,
      operatorActionAtMs,
      operatorNoteZh,
    };
  });

  const stats = computeCountsAndSummary(items, macro.labelZh);
  return {
    reviewDateUtc,
    reviewedAtMs: nowMs,
    triggerSource,
    macroRegime: macro.regime,
    macroVr12_60d: macro.medianVr12_60d,
    macroAtr4h_180d: macro.medianAtr4hPct_180d,
    macroNoteZh: macro.noteZh,
    ...stats,
    items,
  };
}

export async function runDailyArchetypeReview(params: {
  config: RuntimeConfig;
  db: Db;
  broker: BrokerAdapter;
  symbols: readonly SymbolConfig[];
  registry: Map<string, LiveSymbolStrategyState>;
  triggerSource: DailyReviewTrigger;
  log: (line: string) => void;
  nowMs?: number;
  skipFetch?: boolean;
}): Promise<ArchetypeDailyReviewRecord> {
  const { config, db, broker, symbols, registry, triggerSource, log, skipFetch } = params;
  if (!skipFetch) {
    await warmupArchetypeRegistry({ config, db, broker, symbols, registry, log });
  }
  const nowMs = params.nowMs ?? Date.now();
  const record = buildDailyArchetypeReview({ db, config, registry, triggerSource, nowMs });
  saveDailyArchetypeReview(db, record);
  log(`[daily-review] ${record.reviewDateUtc} (${triggerSource}) ${record.summaryZh}`);
  return record;
}

export function applyDailyReviewDecision(params: {
  db: Db;
  config: RuntimeConfig;
  registry: Map<string, LiveSymbolStrategyState>;
  reviewDateUtc: string;
  symbol: string;
  decisionAction: 'ACCEPT_CHANGE' | 'CONFIRM_MAINTAIN';
  nowMs?: number;
  log?: (line: string) => void;
}): ArchetypeDailyReviewRecord {
  const { db, config, registry, reviewDateUtc, symbol, decisionAction, log } = params;
  const nowMs = params.nowMs ?? Date.now();
  const record = getDailyArchetypeReview(db, reviewDateUtc);
  if (!record) {
    throw new Error(`未找到 ${reviewDateUtc} 的每日巡检日志`);
  }
  const target = record.items.find((x) => x.symbol === symbol);
  if (!target) {
    throw new Error(`巡检日志中不存在币种 ${symbol}`);
  }

  if (decisionAction === 'ACCEPT_CHANGE') {
    if (!target.proposedStrategies || target.proposedStrategies.length === 0) {
      throw new Error(`${symbol} 当前无可采纳的变更建议`);
    }
    const eff = getEffectiveMultiStrategyConfig(config, db);
    const nextOverrides = {
      ...eff.symbolOverrides,
      [symbol]: {
        ...(eff.symbolOverrides[symbol] ?? {}),
        strategies: [...target.proposedStrategies],
      },
    };
    writeStrategyOverrides(db, {
      preset: eff.preset,
      routingMode: eff.routingMode,
      enabledStrategies: eff.enabledStrategies,
      symbolOverrides: nextOverrides,
      nowMs,
    });
    seedArchetypeRegistry(config, db, config.live.symbols, registry, nowMs);

    const prevCodes = codesOf(target.currentStrategies);
    const nextCodes = codesOf(target.proposedStrategies);
    target.decision = 'ACCEPTED_CHANGE';
    target.currentStrategies = [...target.proposedStrategies];
    target.operatorActionAtMs = nowMs;
    target.operatorNoteZh = `人工采纳变更：${prevCodes} → ${nextCodes}`;
    target.reasonZh = `已由人工采纳 180d 漂移建议，策略由 ${prevCodes} 变更为 ${nextCodes}（原评估：${target.reasonZh}）`;

    insertEngineEvent(db, {
      atMs: nowMs,
      traceId: systemTraceId('STRATEGY_CONFIG_UPDATED', nowMs),
      kind: 'STRATEGY_CONFIG_UPDATED',
      symbol,
      detail: {
        source: 'DAILY_REVIEW_ACCEPT',
        reviewDateUtc,
        symbol,
        strategies: target.proposedStrategies,
      },
    });
    log?.(`[daily-review] 人工采纳 ${symbol} 策略变更: ${prevCodes} -> ${nextCodes}`);
  } else {
    target.decision = 'DISMISSED_MAINTAIN';
    target.operatorActionAtMs = nowMs;
    target.operatorNoteZh = `人工复核确认维持 ${codesOf(target.currentStrategies)}`;
    target.reasonZh = `人工复核确认维持原路由 ${codesOf(target.currentStrategies)}（原评估：${target.reasonZh}）`;
    log?.(`[daily-review] 人工确认维持 ${symbol} 原策略: ${codesOf(target.currentStrategies)}`);
  }

  const macroLabel =
    record.macroRegime === 'MACRO_CHOP'
      ? '宏观震荡期'
      : record.macroRegime === 'MACRO_TREND'
        ? '宏观趋势期'
        : record.macroRegime === 'MACRO_NEUTRAL'
          ? '宏观中性期'
          : '宏观状态预热中';
  const stats = computeCountsAndSummary(record.items, macroLabel);
  const updated: ArchetypeDailyReviewRecord = {
    ...record,
    ...stats,
  };
  saveDailyArchetypeReview(db, updated);
  return updated;
}
