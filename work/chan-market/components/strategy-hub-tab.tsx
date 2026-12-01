"use client";

import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CalendarClock, CheckCircle2, RefreshCw, RotateCcw, ShieldCheck, Sparkles } from 'lucide-react';

import { useLanguage } from '@/lib/language';
import type { LiveEngineClient } from '@/lib/live-engine-client';
import type {
  CoinArchetypeView,
  DailyReviewDecisionView,
  MultiStrategyIdView,
  StrategiesHubView,
  StrategyPresetIdView,
  StrategyRoutingModeView,
} from '@/lib/live-engine-types';
import { strategyShortCode } from '@/lib/strategy-recommender';

interface Props {
  client: LiveEngineClient;
  busy: boolean;
  onSaveStrategies: (payload: Record<string, unknown>) => Promise<unknown>;
}

const ORDERED_STRATEGIES: readonly MultiStrategyIdView[] = [
  'chan_trend_c1_4h',
  'chan_pullback_p1_4h',
  'chan_mtf_c4_1h',
  'impulse_f1_1h',
];

const ORDERED_PRESETS: readonly StrategyPresetIdView[] = ['M3_QUAD', 'M2_TRIPLE', 'M1_4H_DUAL'];

const ARCHETYPE_ORDER: readonly CoinArchetypeView[] = [
  'A_MAJOR_TREND',
  'B_TREND_ALT',
  'C_HIGHVOL_BETA',
  'D_MEAN_REVERT',
];

function money(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return `${val > 0 ? '+' : val < 0 ? '-' : ''}$${Math.abs(val).toFixed(2)}`;
}

function fmtDateTime(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function StrategyHubTab({ client, busy, onSaveStrategies }: Props) {
  const { t } = useLanguage();
  const [hub, setHub] = useState<StrategiesHubView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // 本地草稿状态（用户多选勾选后点击保存才写入实盘引擎）
  const [draftPreset, setDraftPreset] = useState<StrategyPresetIdView | null>(null);
  const [draftRouting, setDraftRouting] = useState<StrategyRoutingModeView>('ARCHETYPE_AUTO');
  const [draftEnabled, setDraftEnabled] = useState<MultiStrategyIdView[]>([]);
  const [draftSymbolEnabled, setDraftSymbolEnabled] = useState<Record<string, boolean>>({});
  const [draftSymbolStrategies, setDraftSymbolStrategies] = useState<Record<string, MultiStrategyIdView[] | undefined>>({});
  const [dirty, setDirty] = useState(false);
  const [selectedReviewDate, setSelectedReviewDate] = useState<string | null>(null);
  const [reviewOnlyAttention, setReviewOnlyAttention] = useState(false);
  const [reviewBusy, setReviewBusy] = useState(false);

  const loadHub = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await client.fetchStrategies();
      setHub(data);
      setDraftPreset(data.preset);
      setDraftRouting(data.routingMode);
      setDraftEnabled(data.enabledStrategies);
      const symMap: Record<string, boolean> = {};
      const symStratMap: Record<string, MultiStrategyIdView[] | undefined> = {};
      for (const s of data.symbols) {
        symMap[s.symbol] = s.enabled;
        const ov = data.symbolOverrides?.[s.symbol];
        if (ov?.strategies && ov.strategies.length > 0) {
          symStratMap[s.symbol] = [...ov.strategies];
        }
      }
      setDraftSymbolEnabled(symMap);
      setDraftSymbolStrategies(symStratMap);
      setSelectedReviewDate((prev) => {
        const list = data.dailyReviews ?? [];
        if (prev && list.some((r) => r.reviewDateUtc === prev)) return prev;
        return list[0]?.reviewDateUtc ?? null;
      });
      setDirty(false);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void loadHub();
  }, [loadHub]);

  const applyPresetDraft = (presetId: StrategyPresetIdView) => {
    if (!hub) return;
    const spec = hub.presets[presetId];
    if (!spec) return;
    setDraftPreset(presetId);
    setDraftRouting(spec.routingMode);
    setDraftEnabled([...spec.enabledStrategies]);
    setDirty(true);
    setNotice(null);
  };

  const toggleStrategyDraft = (sid: MultiStrategyIdView) => {
    setDraftEnabled((prev) => {
      const exists = prev.includes(sid);
      const next = exists ? prev.filter((x) => x !== sid) : [...prev, sid];
      if (next.length === 0) return prev; // 至少保留 1 个
      return next;
    });
    setDraftPreset(null);
    setDirty(true);
    setNotice(null);
  };

  const toggleSymbolDraft = (symbol: string) => {
    setDraftSymbolEnabled((prev) => ({ ...prev, [symbol]: !(prev[symbol] ?? true) }));
    setDirty(true);
    setNotice(null);
  };

  const toggleSymbolStrategyDraft = (
    symbol: string,
    strategyId: MultiStrategyIdView,
    defaultActive: MultiStrategyIdView[],
  ) => {
    setDraftSymbolStrategies((prev) => {
      const current = prev[symbol] ?? defaultActive;
      const exists = current.includes(strategyId);
      const next = exists ? current.filter((x) => x !== strategyId) : [...current, strategyId];
      if (next.length === 0) return prev; // 若想停掉整个币，请取消左侧启用勾选
      return { ...prev, [symbol]: next };
    });
    setDirty(true);
    setNotice(null);
  };

  const resetSymbolStrategyOverride = (symbol: string) => {
    setDraftSymbolStrategies((prev) => {
      const copy = { ...prev };
      delete copy[symbol];
      return copy;
    });
    setDirty(true);
    setNotice(null);
  };

  const handleSave = async () => {
    if (!hub || draftEnabled.length === 0) return;
    const enabledCodes = draftEnabled.map((s) => strategyShortCode(s)).join('+');
    const customCoinCount = Object.values(draftSymbolStrategies).filter((arr) => arr && arr.length > 0).length;
    const ok = window.confirm(
      t(
        `确认将多策略运行配置写入实盘引擎？\n启用策略：${enabledCodes}\n路由模式：${draftRouting === 'ARCHETYPE_AUTO' ? '按币种分型自动推荐' : '手动全币矩阵'}${customCoinCount > 0 ? `\n单币手工覆写：${customCoinCount} 个币` : ''}\n\n说明：1× 逐仓杠杆与日亏/总回撤熔断仍硬锁定；已有持仓按原策略善始善终。`,
        `Apply multi-strategy config to live engine?\nEnabled: ${enabledCodes}\nRouting: ${draftRouting}${customCoinCount > 0 ? `\nManual per-coin overrides: ${customCoinCount}` : ''}\n\nNote: 1x isolated leverage and drawdown kill-switches remain hard-locked.`,
      ),
    );
    if (!ok) return;

    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const symbolOverrides: Record<string, { enabled?: boolean; strategies?: MultiStrategyIdView[] }> = {};
      for (const s of hub.symbols) {
        const want = draftSymbolEnabled[s.symbol] ?? true;
        const customStrats = draftSymbolStrategies[s.symbol];
        const entry: { enabled?: boolean; strategies?: MultiStrategyIdView[] } = {};
        if (!want) entry.enabled = false;
        if (customStrats && customStrats.length > 0) entry.strategies = customStrats;
        if (entry.enabled !== undefined || entry.strategies !== undefined) {
          symbolOverrides[s.symbol] = entry;
        }
      }
      await onSaveStrategies({
        preset: draftPreset,
        routingMode: draftRouting,
        enabledStrategies: draftEnabled,
        symbolOverrides,
      });
      setNotice(t('已保存并即时生效（下根收线按新矩阵扫描）。', 'Saved and applied immediately for next bar close.'));
      await loadHub();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  };

  const handleRunDailyReview = async () => {
    setReviewBusy(true);
    setError(null);
    setNotice(null);
    try {
      await onSaveStrategies({ mode: 'RUN_DAILY_REVIEW' });
      setNotice(t('已完成最新 180d 性格分型巡检并写入今日日志。', 'Daily archetype review refreshed and saved.'));
      await loadHub();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setReviewBusy(false);
    }
  };

  const handleReviewDecision = async (
    reviewDateUtc: string,
    symbol: string,
    decisionAction: 'ACCEPT_CHANGE' | 'CONFIRM_MAINTAIN',
    proposedLabel?: string,
  ) => {
    if (decisionAction === 'ACCEPT_CHANGE') {
      const ok = window.confirm(
        t(
          `确认采纳 ${symbol} 的漂移变更建议？\n策略将调整为：${proposedLabel ?? '建议策略'}\n\n说明：该决定与量化理由将永久记入 ${reviewDateUtc} 巡检日志；已有持仓按原策略善始善终。`,
          `Accept strategy change for ${symbol} -> ${proposedLabel ?? 'proposed'}?`,
        ),
      );
      if (!ok) return;
    }
    setReviewBusy(true);
    setError(null);
    setNotice(null);
    try {
      await onSaveStrategies({
        mode: 'REVIEW_DECISION',
        reviewDateUtc,
        symbol,
        decisionAction,
      });
      setNotice(
        decisionAction === 'ACCEPT_CHANGE'
          ? t(`已采纳 ${symbol} 策略变更并写入 ${reviewDateUtc} 巡检日志。`, `Accepted change for ${symbol}.`)
          : t(`已确认维持 ${symbol} 原路由并写入 ${reviewDateUtc} 巡检日志。`, `Confirmed maintain for ${symbol}.`),
      );
      await loadHub();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setReviewBusy(false);
    }
  };

  const decisionBadgeLabel = (decision: DailyReviewDecisionView): string => {
    switch (decision) {
      case 'MAINTAIN':
        return t('维持', 'Maintain');
      case 'WATCH_DRIFT':
        return t('维持·观察', 'Watch Drift');
      case 'RECOMMEND_CHANGE':
        return t('建议变更', 'Recommend');
      case 'ACCEPTED_CHANGE':
        return t('已采纳变更', 'Accepted');
      case 'DISMISSED_MAINTAIN':
        return t('人工确认维持', 'Confirmed Keep');
      case 'MANUAL_OVERRIDE':
        return t('人工覆写', 'Manual');
    }
  };

  const triggerLabel = (src: 'SCHEDULED_DAILY' | 'BOOT_INIT' | 'MANUAL_REFRESH'): string => {
    if (src === 'SCHEDULED_DAILY') return t('每日定时 08:05', 'Scheduled 08:05');
    if (src === 'MANUAL_REFRESH') return t('手动刷新', 'Manual');
    return t('启动自动补齐', 'Boot init');
  };

  const groupedSymbols = useMemo(() => {
    if (!hub) return [];
    return ARCHETYPE_ORDER.map((arch) => ({
      arch,
      items: hub.symbols.filter((s) => s.archetype === arch),
    })).filter((g) => g.items.length > 0);
  }, [hub]);

  if (loading && !hub) {
    return <p className="live-empty">{t('正在读取多策略中心与实盘归因数据…', 'Loading Strategy Hub & live attribution…')}</p>;
  }

  if (!hub) {
    return (
      <div className="live-console-body">
        <p className="live-error">{error ?? t('无法读取策略中心接口（请确认 trade-engine 已升级至多策略版本）。', 'Strategy Hub unavailable.')}</p>
        <button type="button" className="live-btn" onClick={() => void loadHub()}>
          <RefreshCw size={14} /> {t('重试', 'Retry')}
        </button>
      </div>
    );
  }

  const disabled = busy || saving;

  return (
    <div className="live-console-body strategy-hub" data-testid="strategy-hub-tab">
      {error && <p className="live-error">{error}</p>}
      {notice && <p className="live-notice">{notice}</p>}

      {/* 1. 一键推荐预设 */}
      <section className="live-console-block">
        <div className="live-block-head">
          <h3><Sparkles size={14} aria-hidden="true" /> {t('一键实证推荐预设（可随时自由多选覆盖）', 'Empirical presets (customizable)')}</h3>
          <span className="strategy-hardlock">
            <ShieldCheck size={13} aria-hidden="true" />
            {t(
              `硬风控锁定：${hub.hardLimits.leverage}×逐仓${hub.hardLimits.equityCapUsd ? ` · 预算上限$${hub.hardLimits.equityCapUsd.toFixed(0)}` : ''} · ${hub.hardLimits.maxConcurrentPositions}并发槽/同向≤${hub.hardLimits.maxSameDirectionPositions} · 单笔${(hub.hardLimits.riskPerTradePct * 100).toFixed(1)}% · 敞口≤${(hub.hardLimits.maxNotionalPct * 100).toFixed(0)}%`,
              `Locked: ${hub.hardLimits.leverage}x${hub.hardLimits.equityCapUsd ? ` · Cap $${hub.hardLimits.equityCapUsd.toFixed(0)}` : ''} · ${hub.hardLimits.maxConcurrentPositions} slots (same-dir≤${hub.hardLimits.maxSameDirectionPositions}) · ${(hub.hardLimits.riskPerTradePct * 100).toFixed(1)}% risk`,
            )}
          </span>
        </div>
        <div className="strategy-preset-grid">
          {ORDERED_PRESETS.map((pid) => {
            const spec = hub.presets[pid];
            if (!spec) return null;
            const active = draftPreset === pid;
            return (
              <button
                key={pid}
                type="button"
                className={`strategy-preset-card ${active ? 'active' : ''}`}
                disabled={disabled}
                onClick={() => applyPresetDraft(pid)}
              >
                <div className="strategy-preset-top">
                  <strong>{t(spec.nameZh, spec.nameEn)}</strong>
                  <span className="strategy-freq">{spec.expectedTradesPerWeek}</span>
                </div>
                <p>{t(spec.summaryZh, spec.summaryEn)}</p>
              </button>
            );
          })}
        </div>
      </section>

      {/* 2. 多策略并发勾选 + 实盘真实归因 PK 榜 */}
      <section className="live-console-block">
        <div className="live-block-head">
          <h3>{t('多策略并行勾选 & 实盘真实绩效 PK 榜', 'Concurrent strategy toggles & live PnL PK')}</h3>
          <div className="strategy-routing-switch">
            <button
              type="button"
              className={draftRouting === 'ARCHETYPE_AUTO' ? 'active' : ''}
              disabled={disabled}
              onClick={() => { setDraftRouting('ARCHETYPE_AUTO'); setDirty(true); }}
            >
              {t('按币种性格分型自动路由（推荐）', 'Auto archetype routing')}
            </button>
            <button
              type="button"
              className={draftRouting === 'MANUAL_MATRIX' ? 'active' : ''}
              disabled={disabled}
              onClick={() => { setDraftRouting('MANUAL_MATRIX'); setDirty(true); }}
            >
              {t('全币统一运行所选策略', 'Run selected on all coins')}
            </button>
          </div>
        </div>

        <div className="live-table-wrap">
          <table className="live-table strategy-pk-table">
            <thead>
              <tr>
                <th>{t('启用', 'On')}</th>
                <th>{t('策略内核', 'Strategy')}</th>
                <th>{t('周期', 'TF')}</th>
                <th>{t('历史实证基线', 'Backtest baseline')}</th>
                <th>{t('实盘已结 / 持仓', 'Live closed / open')}</th>
                <th>{t('实盘胜率', 'Live WR')}</th>
                <th>{t('实盘净盈亏', 'Live Net PnL')}</th>
                <th>{t('实盘入场滑点', 'Live Slippage')}</th>
              </tr>
            </thead>
            <tbody>
              {ORDERED_STRATEGIES.map((sid) => {
                const meta = hub.catalog[sid];
                const perf = hub.livePerformance[sid];
                const checked = draftEnabled.includes(sid);
                return (
                  <tr key={sid} className={checked ? 'strategy-row-on' : 'strategy-row-off'}>
                    <td>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabled || (checked && draftEnabled.length <= 1)}
                        onChange={() => toggleStrategyDraft(sid)}
                        aria-label={t(meta.nameZh, meta.nameEn)}
                      />
                    </td>
                    <td>
                      <div className="strategy-name-cell">
                        <strong>{t(meta.nameZh, meta.nameEn)}</strong>
                        <span>{t(meta.backtestSummary.noteZh, meta.backtestSummary.noteEn)}</span>
                      </div>
                    </td>
                    <td className="mono">{meta.interval}</td>
                    <td>
                      <div className="strategy-bt-cell">
                        <span>{meta.backtestSummary.positiveCoins}</span>
                        <small>PF {meta.backtestSummary.profitFactor8.toFixed(2)} · BE {meta.backtestSummary.breakevenSlippageBps.toFixed(0)}bp</small>
                      </div>
                    </td>
                    <td className="mono">
                      {perf ? `${perf.closedTrades} / ${perf.openPositions}` : '0 / 0'}
                    </td>
                    <td className="mono">
                      {perf?.winRatePct !== null && perf?.winRatePct !== undefined ? `${perf.winRatePct.toFixed(1)}%` : '—'}
                    </td>
                    <td className={`mono ${(perf?.realizedPnlUsd ?? 0) > 0 ? 'positive' : (perf?.realizedPnlUsd ?? 0) < 0 ? 'negative' : ''}`}>
                      {perf && perf.closedTrades > 0 ? money(perf.realizedPnlUsd) : t('待实盘首单', 'Pending')}
                    </td>
                    <td className="mono">
                      {perf?.avgEntrySlippageBps !== null && perf?.avgEntrySlippageBps !== undefined
                        ? `${perf.avgEntrySlippageBps > 0 ? '+' : ''}${perf.avgEntrySlippageBps.toFixed(1)} bps`
                        : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="strategy-save-bar">
          <span>
            {dirty
              ? t('有未保存的策略更改 — 点击右侧按钮写入实盘引擎。', 'Unsaved changes — click Apply to update live engine.')
              : t(
                  `当前实盘生效：${hub.enabledStrategies.map((s) => strategyShortCode(s)).join(' + ')}（${hub.routingMode === 'ARCHETYPE_AUTO' ? '分型自动路由' : '全币统一'}）`,
                  `Live active: ${hub.enabledStrategies.map((s) => strategyShortCode(s)).join(' + ')}`,
                )}
          </span>
          <button
            type="button"
            className="live-btn primary"
            disabled={disabled || !dirty}
            onClick={() => void handleSave()}
          >
            <CheckCircle2 size={14} />
            {saving ? t('保存中…', 'Saving…') : t('保存并应用到实盘引擎', 'Apply to live engine')}
          </button>
        </div>
      </section>

      {/* 3. 16 币性格分型 × 策略路由矩阵 */}
      <section className="live-console-block">
        <div className="live-block-head">
          <h3>{t(`币种性格分型 × 路由矩阵（共 ${hub.symbols.length} 币）`, `Coin archetype routing matrix (${hub.symbols.length})`)}</h3>
          <span>
            {t(
              `基线标定：${hub.baselineCalibratedDate ?? '2026-12-01'}（${hub.baselineWindowLabel ?? '2021-12 ~ 2026-11 5年实证'}）· 近180d ATR/Beta 实时监测漂移`,
              `Baseline: ${hub.baselineCalibratedDate ?? '2026-12-01'} · Live 180d ATR/Beta drift monitor`,
            )}
          </span>
        </div>

        {hub.macroRegime && (
          <div className={`strategy-macro-banner regime-${hub.macroRegime.regime}`}>
            <div className="strategy-macro-top">
              <strong>
                {t(`宏观市场状态：${hub.macroRegime.labelZh}`, `Macro Regime: ${hub.macroRegime.labelEn}`)}
              </strong>
              <span className="mono">
                {hub.macroRegime.medianVr12_60d !== null
                  ? `60d中位VR12=${hub.macroRegime.medianVr12_60d.toFixed(2)}`
                  : t('预热中', 'Warming up')}
                {hub.macroRegime.medianAtr4hPct_180d !== null
                  ? ` · 180d中位ATR4h=${hub.macroRegime.medianAtr4hPct_180d.toFixed(2)}%`
                  : ''}
                {hub.macroRegime.asOfMs
                  ? ` · ${t('更新于', 'As of')} ${fmtDateTime(hub.macroRegime.asOfMs)}`
                  : ''}
              </span>
            </div>
            <p>{t(hub.macroRegime.noteZh, hub.macroRegime.noteEn)}</p>
          </div>
        )}

        <div className="live-table-wrap">
          <table className="live-table">
            <thead>
              <tr>
                <th>{t('启用', 'On')}</th>
                <th>{t('币种', 'Symbol')}</th>
                <th>{t('生效分型 & 标定日期', 'Archetype & Calibrated')}</th>
                <th>{t('近 180d 实测 (ATR4h / Beta) & 漂移预警', 'Live 180d (ATR4h / Beta) & Drift')}</th>
                <th>{t('推荐 / 禁用', 'Rec / Ban')}</th>
                <th>{t('当前实际运行（点击可单币手工覆写）', 'Active now (click to override)')}</th>
              </tr>
            </thead>
            <tbody>
              {groupedSymbols.flatMap((group) =>
                group.items.map((item) => {
                  const symOn = draftSymbolEnabled[item.symbol] ?? item.enabled;
                  const autoCodes =
                    draftRouting === 'ARCHETYPE_AUTO'
                      ? item.recommendedStrategies.filter((s) => draftEnabled.includes(s))
                      : draftEnabled;
                  const manualOverride = draftSymbolStrategies[item.symbol];
                  const effectiveCodes = !symOn
                    ? []
                    : manualOverride && manualOverride.length > 0
                      ? manualOverride.filter((s) => draftEnabled.includes(s))
                      : autoCodes;
                  const m = item.metrics;
                  const hasLive180 = m.medAtr4hPct !== null && m.betaToBtc4h !== null;
                  return (
                    <tr key={item.symbol} className={!symOn ? 'strategy-row-off' : ''}>
                      <td>
                        <input
                          type="checkbox"
                          checked={symOn}
                          disabled={disabled}
                          onChange={() => toggleSymbolDraft(item.symbol)}
                          aria-label={item.symbol}
                        />
                      </td>
                      <td className="mono"><strong>{item.symbol}</strong></td>
                      <td>
                        <div className="strategy-arch-cell">
                          <span className={`arch-pill arch-${item.archetype}`}>
                            {t(item.archetypeLabelZh, item.archetypeLabelEn)}
                          </span>
                          <small className="strategy-meta-sub mono">
                            {t(
                              `基线 ${m.baselineCalibratedDate ?? hub.baselineCalibratedDate ?? '2026-12-01'}`,
                              `Base ${m.baselineCalibratedDate ?? hub.baselineCalibratedDate ?? '2026-12-01'}`,
                            )}
                          </small>
                        </div>
                      </td>
                      <td>
                        <div className="strategy-drift-cell">
                          <span className="mono">
                            {hasLive180
                              ? `ATR ${m.medAtr4hPct!.toFixed(2)}% · β ${m.betaToBtc4h!.toFixed(2)}`
                              : t('180d 窗口预热中…', '180d warming up…')}
                          </span>
                          {m.evaluatedAtMs && (
                            <small className="strategy-meta-sub mono">
                              {t(`${m.rollingWindowDays ?? 180}d 截至 `, `${m.rollingWindowDays ?? 180}d @ `)}
                              {fmtDateTime(m.evaluatedAtMs)}
                            </small>
                          )}
                          {m.driftDetected && (
                            <span className="drift-pill" title={t(m.driftNoteZh ?? '', m.driftNoteEn ?? '')}>
                              <AlertTriangle size={11} aria-hidden="true" />
                              {t(m.driftNoteZh ?? '180d 波动漂移', m.driftNoteEn ?? '180d drift')}
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        <div className="strategy-bt-cell mono">
                          <span>{item.recommendedStrategies.map((s) => strategyShortCode(s)).join('·')}</span>
                          {item.bannedStrategies.length > 0 && (
                            <small className="negative">
                              {t('禁 ', 'Ban ')}
                              {item.bannedStrategies.map((s) => strategyShortCode(s)).join('·')}
                            </small>
                          )}
                        </div>
                      </td>
                      <td>
                        {!symOn ? (
                          <span className="mono strategy-meta-sub">{t('休眠', 'Off')}</span>
                        ) : (
                          <div className="strategy-chip-row">
                            {ORDERED_STRATEGIES.filter((s) => draftEnabled.includes(s)).map((sid) => {
                              const active = effectiveCodes.includes(sid);
                              const banned = item.bannedStrategies.includes(sid);
                              return (
                                <button
                                  key={sid}
                                  type="button"
                                  disabled={disabled}
                                  className={`strategy-chip mono ${active ? 'on' : ''} ${banned ? 'banned' : ''}`}
                                  title={
                                    banned
                                      ? t('历史实证该分型禁用此策略（点击可强制手工覆写）', 'Empirically banned for this archetype (click to override)')
                                      : t('点击切换该币此策略', 'Click to toggle strategy for this coin')
                                  }
                                  onClick={() => toggleSymbolStrategyDraft(item.symbol, sid, autoCodes)}
                                >
                                  {strategyShortCode(sid)}
                                </button>
                              );
                            })}
                            {manualOverride && manualOverride.length > 0 && (
                              <button
                                type="button"
                                className="strategy-chip-reset"
                                disabled={disabled}
                                title={t('恢复按分型自动推荐', 'Reset to automatic routing')}
                                onClick={() => resetSymbolStrategyOverride(item.symbol)}
                              >
                                <RotateCcw size={11} aria-hidden="true" />
                                {t('自动', 'Auto')}
                              </button>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                }),
              )}
            </tbody>
          </table>
        </div>
        {dirty && (
          <div className="strategy-save-bar">
            <span>{t('单币开关或策略覆写尚未保存，点击右侧按钮立即应用。', 'Unsaved per-coin changes — click Apply to save.')}</span>
            <button
              type="button"
              className="live-btn primary"
              disabled={disabled}
              onClick={() => void handleSave()}
            >
              <CheckCircle2 size={14} />
              {saving ? t('保存中…', 'Saving…') : t('保存矩阵变更', 'Save Matrix Changes')}
            </button>
          </div>
        )}
      </section>

      {/* 4. 每日性格分型巡检日志（维持 / 漂移观察 / 建议变更与理由 + 半自动审批） */}
      <section className="live-console-block">
        <div className="live-block-head">
          <h3>
            <CalendarClock size={14} aria-hidden="true" />{' '}
            {t('每日分型巡检日志（维持 / 变更与量化理由）', 'Daily Archetype Review Log')}
          </h3>
          <div className="review-head-actions">
            <span className="strategy-meta-sub">
              {hub.dailyReviewScheduleZh ?? t('每日 08:05（UTC 00:05）自动巡检', 'Daily 08:05 (UTC 00:05) auto-review')}
            </span>
            <button
              type="button"
              className="live-btn"
              disabled={disabled || reviewBusy}
              onClick={() => void handleRunDailyReview()}
            >
              <RefreshCw size={13} />
              {reviewBusy ? t('巡检中…', 'Running…') : t('立即执行今日巡检', 'Run Review Now')}
            </button>
          </div>
        </div>

        {(() => {
          const reviews = hub.dailyReviews ?? [];
          if (reviews.length === 0) {
            return (
              <p className="live-empty">
                {t('暂无巡检日志，点击右上角「立即执行今日巡检」即可生成今日 16 币完整记录。', 'No daily review logs yet.')}
              </p>
            );
          }
          const activeReview = reviews.find((r) => r.reviewDateUtc === selectedReviewDate) ?? reviews[0]!;
          const visibleItems = reviewOnlyAttention
            ? activeReview.items.filter((x) => x.decision !== 'MAINTAIN')
            : activeReview.items;

          return (
            <>
              <div className="review-date-strip">
                {reviews.map((rev) => (
                  <button
                    key={rev.reviewDateUtc}
                    type="button"
                    className={`review-date-pill mono ${rev.reviewDateUtc === activeReview.reviewDateUtc ? 'active' : ''}`}
                    onClick={() => setSelectedReviewDate(rev.reviewDateUtc)}
                  >
                    <span>{rev.reviewDateUtc}</span>
                    {rev.recommendCount > 0 && <em className="review-pill-alert">建议{rev.recommendCount}</em>}
                    {rev.recommendCount === 0 && rev.watchDriftCount > 0 && (
                      <em className="review-pill-watch">观察{rev.watchDriftCount}</em>
                    )}
                  </button>
                ))}
              </div>

              <div className="review-summary-bar">
                <div className="review-summary-meta">
                  <strong>{activeReview.reviewDateUtc}</strong>
                  <span className="mono">{triggerLabel(activeReview.triggerSource)} · {fmtDateTime(activeReview.reviewedAtMs)}</span>
                  <span>{activeReview.summaryZh}</span>
                </div>
                <label className="review-filter-toggle">
                  <input
                    type="checkbox"
                    checked={reviewOnlyAttention}
                    onChange={(e) => setReviewOnlyAttention(e.target.checked)}
                  />
                  {t('仅看漂移/建议/已变更', 'Only drift / actions')}
                </label>
              </div>

              <div className="live-table-wrap">
                <table className="live-table">
                  <thead>
                    <tr>
                      <th>{t('币种', 'Symbol')}</th>
                      <th>{t('今日结论', 'Decision')}</th>
                      <th>{t('180d 实测 & 连续天数', '180d Metrics & Streak')}</th>
                      <th>{t('路由策略', 'Strategies')}</th>
                      <th>{t('量化理由 & 人工审批', 'Quantitative Reason & Approval')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleItems.map((item) => {
                      const currCodes = item.currentStrategies.map((s) => strategyShortCode(s)).join('+');
                      const propCodes = item.proposedStrategies?.map((s) => strategyShortCode(s)).join('+') ?? null;
                      const canApprove =
                        (item.decision === 'RECOMMEND_CHANGE' || item.decision === 'WATCH_DRIFT') &&
                        propCodes !== null &&
                        propCodes !== currCodes;
                      return (
                        <tr key={item.symbol}>
                          <td className="mono"><strong>{item.symbol}</strong></td>
                          <td>
                            <span className={`review-badge decision-${item.decision}`}>
                              {decisionBadgeLabel(item.decision)}
                            </span>
                          </td>
                          <td className="mono">
                            <div>
                              {item.medAtr4hPct !== null && item.betaToBtc4h !== null
                                ? `ATR ${item.medAtr4hPct.toFixed(2)}% · β ${item.betaToBtc4h.toFixed(2)}`
                                : '—'}
                            </div>
                            {item.driftStreakDays > 0 && (
                              <small className="strategy-meta-sub">
                                {t(`连续漂移 ${item.driftStreakDays}/${item.confirmThresholdDays} 天`, `Streak ${item.driftStreakDays}/${item.confirmThresholdDays}d`)}
                              </small>
                            )}
                          </td>
                          <td className="mono">
                            <span>{currCodes || t('休眠', 'Off')}</span>
                            {propCodes && propCodes !== currCodes && (
                              <div className="review-proposed">→ {propCodes}</div>
                            )}
                          </td>
                          <td>
                            <div className="review-reason-cell">
                              <span>{item.reasonZh}</span>
                              {item.operatorActionAtMs && (
                                <small className="strategy-meta-sub mono">
                                  {item.operatorNoteZh ?? ''} · {fmtDateTime(item.operatorActionAtMs)}
                                </small>
                              )}
                              {canApprove && (
                                <div className="review-actions">
                                  <button
                                    type="button"
                                    className="review-action-btn accept"
                                    disabled={disabled || reviewBusy}
                                    onClick={() =>
                                      void handleReviewDecision(
                                        activeReview.reviewDateUtc,
                                        item.symbol,
                                        'ACCEPT_CHANGE',
                                        propCodes ?? undefined,
                                      )
                                    }
                                  >
                                    {t(`采纳变更 (${propCodes})`, `Accept (${propCodes})`)}
                                  </button>
                                  <button
                                    type="button"
                                    className="review-action-btn keep"
                                    disabled={disabled || reviewBusy}
                                    onClick={() =>
                                      void handleReviewDecision(
                                        activeReview.reviewDateUtc,
                                        item.symbol,
                                        'CONFIRM_MAINTAIN',
                                      )
                                    }
                                  >
                                    {t('确认维持', 'Confirm Keep')}
                                  </button>
                                </div>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          );
        })()}
      </section>
    </div>
  );
}
