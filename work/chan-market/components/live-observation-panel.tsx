"use client";

import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, OctagonX, PauseCircle, RefreshCw, X, XCircle } from 'lucide-react';

import { useLanguage } from '@/lib/language';
import { LiveEngineError, type LiveEngineClient } from '@/lib/live-engine-client';
import {
  parseLiveConfigDetail,
  type AiPolicyView,
  type DecisionSummary,
  EngineSnapshot,
  LedgerSummary,
  LiveConnectionState,
  OfflineReviewReportView,
  OfflineReviewSliceView,
  PreflightReportView,
  ProtectionView,
  RuntimeConfigView,
} from '@/lib/live-engine-types';
import {
  aiPolicyDisplay,
  formatTrailingRevision,
  stopDistancePct,
  stopDriverDisplay,
  strategyDisplay,
} from '@/lib/live-strategy-format';
import { strategyShortCode } from '@/lib/strategy-recommender';
import OrderLogsTab from './order-logs-tab';
import StrategyHubTab from './strategy-hub-tab';
import {
  translateDecisionHeadline,
  translateReconcileStatus,
  translateStatusCode,
  translateTpMode,
} from '@/lib/live-cockpit';

type Tab = 'positions' | 'logs' | 'strategies' | 'ledger' | 'counterfactual' | 'review' | 'config';
type ReviewAttribution = 'symbol' | 'direction' | 'funding' | 'exit';

interface Props {
  snapshot: EngineSnapshot | null;
  status: LiveConnectionState;
  error: string | null;
  client: LiveEngineClient;
  busy: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onControl: (action: 'pause' | 'reconcile' | 'kill' | 'strategies', payload?: Record<string, unknown>) => Promise<unknown>;
  onDecision: (id: number) => void;
  onOrderLog?: (id: number) => void;
  onJumpToChart?: (target: { symbol: string; timeframe: string; barTimeMs: number }) => void;
  autoKill?: boolean;
  onAutoKillConsumed?: () => void;
  autoPause?: boolean;
  onAutoPauseConsumed?: () => void;
}

function money(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value >= 0 ? '' : '-'}${Math.abs(value).toFixed(2)}`;
}

function pct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${(value * 100).toFixed(1)}%`;
}

function pctValue(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value.toFixed(1)}%`;
}

function signedNumber(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : ''}${value.toFixed(digits)}`;
}

function timeText(ms: number | null | undefined, locale: string): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString(locale, { hour12: false });
}

function decisionModeLabel(
  decision: DecisionSummary,
  aiPolicy: AiPolicyView | undefined,
  t: (zh: string, en: string) => string,
): string {
  const multiplier = decision.aiSizeMultiplier ?? 1;
  const grayZone = decision.modelId.includes('gray-zone')
    || decision.aiRiskFlags.some((flag) => flag.startsWith('GRAY_ZONE'));
  if (decision.modelId.startsWith('strategy:') || aiPolicy === 'OFF') {
    return t('纯策略', 'Pure strategy');
  }
  if (grayZone) {
    const vetoed = decision.finalGateStatus.includes('VETO')
      || decision.finalGateStatus === 'AI_FALLBACK_HOLD';
    return vetoed
      ? t('灰区否决', 'Gray-zone veto')
      : t(`灰区 ${multiplier.toFixed(1)}×`, `Gray-zone ${multiplier.toFixed(1)}×`);
  }
  return t(`AI ${multiplier.toFixed(1)}×`, `AI ${multiplier.toFixed(1)}×`);
}

function protectionLabel(protection: ProtectionView | null, t: (zh: string, en: string) => string): string {
  if (!protection) return t('缺失', 'Missing');
  if (!protection.complete) return t('不完整', 'Incomplete');
  const driver = protection.stopDriver ? ` · ${stopDriverDisplay(protection.stopDriver, t)}` : '';
  const trimmed = protection.divergenceTrimDone ? t(' · 已半仓锁利', ' · 50% trimmed') : '';
  if (protection.tpMode === 'TRAILING_ONLY') {
    const mode = translateTpMode('TRAILING_ONLY', t);
    return `${t('完整', 'Complete')} · ${mode.title}（${mode.hint}）${driver}${trimmed}`;
  }
  return `${t('完整 · SL+TP', 'Complete · SL+TP')}${trimmed}`;
}

function reviewSlices(report: OfflineReviewReportView, attribution: ReviewAttribution): OfflineReviewSliceView[] {
  if (attribution === 'direction') return report.byDirection;
  if (attribution === 'funding') return report.byFundingBucket;
  if (attribution === 'exit') return report.byExitReason;
  return report.bySymbol;
}

function EquityCurve({ points }: { points: LedgerSummary['equityCurve'] }) {
  const { t } = useLanguage();
  if (points.length < 2) return <p className="live-empty">{t('暂无足够的已平仓样本。', 'Not enough closed trades yet.')}</p>;
  const values = points.map((point) => point.cumulativeUsd);
  const min = Math.min(...values, 0);
  const max = Math.max(...values, 0);
  const span = max - min || 1;
  const width = 640;
  const height = 150;
  const path = points
    .map((point, index) => {
      const x = (index / Math.max(1, points.length - 1)) * width;
      const y = height - ((point.cumulativeUsd - min) / span) * height;
      return `${index === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <svg className="live-equity-curve" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={t('已实现净收益曲线', 'Realized net PnL curve')}>
      <line x1="0" x2={width} y1={height - ((0 - min) / span) * height} y2={height - ((0 - min) / span) * height} className="zero" />
      <path d={path} />
    </svg>
  );
}

function PreflightList({ report }: { report: PreflightReportView | null }) {
  const { t, locale } = useLanguage();
  if (!report) return <p className="live-empty">{t('还没有 Preflight 记录。运行 npm run preflight:record 后可在此查看。', 'No preflight report yet. Run npm run preflight:record.')}</p>;
  const results = Array.isArray(report.results) ? (report.results as Array<{ name?: string; level?: string; detail?: string }>) : [];
  return (
    <div className="live-preflight">
      <p>
        <b>{report.mode}</b> · PASS {report.passCount} / WARN {report.warnCount} / FAIL {report.failCount}
        <small>{timeText(report.createdAtMs, locale)} · {report.source}</small>
      </p>
      <ul>
        {results.map((item, index) => (
          <li key={`${item.name}-${index}`} className={item.level?.toLowerCase()}>
            {item.level === 'PASS' ? <CheckCircle2 size={14} /> : item.level === 'WARN' ? <AlertTriangle size={14} /> : <XCircle size={14} />}
            <b>{item.name}</b>
            <span>{item.detail}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function LiveObservationPanel({
  snapshot,
  status,
  error,
  client,
  busy,
  onClose,
  onRefresh,
  onControl,
  onDecision,
  onOrderLog,
  onJumpToChart,
  autoKill = false,
  onAutoKillConsumed,
  autoPause = false,
  onAutoPauseConsumed,
}: Props) {
  const { t, locale } = useLanguage();
  const [tab, setTab] = useState<Tab>('positions');
  const [ledger, setLedger] = useState<LedgerSummary | null>(null);
  const [preflight, setPreflight] = useState<PreflightReportView | null>(null);
  const [config, setConfig] = useState<RuntimeConfigView | null>(null);
  const [dataError, setDataError] = useState<string | null>(null);
  const [review, setReview] = useState<OfflineReviewReportView | null>(null);
  const [reviewDays, setReviewDays] = useState(30);
  const [reviewRefreshKey, setReviewRefreshKey] = useState(0);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [reviewUnsupported, setReviewUnsupported] = useState(false);
  const [reviewAttribution, setReviewAttribution] = useState<ReviewAttribution>('symbol');
  const [decisionSymbol, setDecisionSymbol] = useState<string>('ALL');
  const [killOpen, setKillOpen] = useState(false);
  const [killConfirm, setKillConfirm] = useState('');
  const [killReason, setKillReason] = useState('MANUAL_KILL');
  const [actionBusy, setActionBusy] = useState(false);
  const [pauseConfirm, setPauseConfirm] = useState(false);
  const [lastResult, setLastResult] = useState<string | null>(null);

  useEffect(() => {
    if (!autoKill) return;
    setKillConfirm('');
    setKillOpen(true);
    onAutoKillConsumed?.();
  }, [autoKill, onAutoKillConsumed]);

  useEffect(() => {
    if (!autoPause) return;
    setPauseConfirm(true);
    onAutoPauseConsumed?.();
  }, [autoPause, onAutoPauseConsumed]);

  useEffect(() => {
    if (tab !== 'ledger' && tab !== 'counterfactual' && tab !== 'review' && tab !== 'config') return;
    const controller = new AbortController();
    setDataError(null);
    const load = async () => {
      try {
        if (tab === 'ledger' || tab === 'counterfactual') {
          const summary = await client.fetchLedgerSummary({}, controller.signal);
          if (!controller.signal.aborted) setLedger(summary);
        } else if (tab === 'review') {
          setReviewLoading(true);
          setReviewError(null);
          setReviewUnsupported(false);
          try {
            const report = await client.fetchOfflineReview({ sinceDays: reviewDays }, controller.signal);
            if (!controller.signal.aborted) setReview(report);
          } catch (caught) {
            if (controller.signal.aborted) return;
            if (caught instanceof LiveEngineError && caught.status === 404) {
              setReview(null);
              setReviewUnsupported(true);
            } else {
              setReviewError(caught instanceof Error ? caught.message : String(caught));
            }
          } finally {
            if (!controller.signal.aborted) setReviewLoading(false);
          }
        } else {
          const [nextConfig, report] = await Promise.all([
            client.fetchConfig(controller.signal),
            client.fetchPreflightLatest(controller.signal),
          ]);
          if (!controller.signal.aborted) {
            setConfig(nextConfig);
            setPreflight(report);
          }
        }
      } catch (caught) {
        if (!controller.signal.aborted) setDataError(caught instanceof Error ? caught.message : String(caught));
      }
    };
    void load();
    return () => controller.abort();
  }, [client, reviewDays, reviewRefreshKey, tab]);

  const managed = useMemo(() => snapshot?.positions.filter((item) => item.managed) ?? [], [snapshot]);
  const unmanaged = useMemo(() => snapshot?.positions.filter((item) => !item.managed) ?? [], [snapshot]);
  const risk = snapshot?.risk;
  const engine = snapshot?.engine;
  const liveConfig = useMemo(() => parseLiveConfigDetail(config?.live), [config]);
  const strategy = liveConfig?.strategy ?? engine?.strategy ?? 'chan_forecast';
  const aiPolicy = liveConfig?.aiPolicy ?? engine?.aiPolicy;
  const decisionPolicy = liveConfig?.decisionPolicy ?? engine?.decisionPolicy;
  const donchian = liveConfig?.donchianTrend;
  const decisionSymbols = useMemo(() => {
    const set = new Set<string>(['ALL']);
    for (const item of snapshot?.recentDecisions ?? []) {
      set.add(item.symbol.replace(/USDT$/, ''));
    }
    return [...set];
  }, [snapshot?.recentDecisions]);
  const filteredDecisions = useMemo(
    () => (snapshot?.recentDecisions ?? []).filter((decision) => (
      decisionSymbol === 'ALL' || decision.symbol.replace(/USDT$/, '') === decisionSymbol
    )),
    [decisionSymbol, snapshot?.recentDecisions],
  );
  const attributionRows = review ? reviewSlices(review, reviewAttribution) : [];
  const topLosingClusters = useMemo(
    () => [...(review?.losingClusters ?? [])]
      .sort((left, right) => right.lossSharePct - left.lossSharePct)
      .slice(0, 3),
    [review],
  );

  async function runControl(action: 'pause' | 'reconcile' | 'kill', payload: Record<string, unknown> = {}) {
    setActionBusy(true);
    setLastResult(null);
    try {
      const result = await onControl(action, payload);
      const status = (result as { status?: string } | null)?.status;
      setLastResult(
        status === 'FAILED'
          ? t('控制动作失败，请查看审计结果。', 'Control action failed; check the audit result.')
          : status === 'SUCCEEDED'
            ? t('控制动作已完成。', 'Control action completed.')
            : status === 'IN_PROGRESS'
              ? t('控制动作已受理，正在轮询结果…', 'Control action accepted; polling result…')
              : t('控制动作结果未知（轮询超时）。', 'Control result unknown (polling timed out).'),
      );
    } finally {
      setActionBusy(false);
    }
  }

  return (
    <div className="live-drawer-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="live-drawer live-console" role="dialog" aria-modal="true" aria-labelledby="live-console-title">
        <header className="live-drawer-head">
          <div>
            <span className="eyebrow">{t('自动实盘观测台', 'Auto-live console')}</span>
            <h2 id="live-console-title">
              {engine
                ? `${engine.mode} · ${engine.baseUrlHost} · ${engine.phase}`
                : t('引擎未连接', 'Engine offline')}
            </h2>
            <p className="live-sub">{status === 'online' ? t('引擎在线', 'Engine online') : status === 'stale' ? t('快照已过期', 'Stale snapshot') : status === 'offline' ? t('引擎离线', 'Engine offline') : t('连接中', 'Connecting')}</p>
          </div>
          <div className="live-head-actions">
            <button type="button" className="live-icon-button" onClick={onRefresh} aria-label={t('刷新', 'Refresh')}><RefreshCw size={17} /></button>
            <button type="button" className="live-icon-button" onClick={onClose} aria-label={t('关闭', 'Close')}><X size={18} /></button>
          </div>
        </header>

        <nav className="live-tabs" aria-label={t('实盘视图', 'Live views')}>
          {([
            ['positions', t('持仓与风控', 'Positions & risk')],
            ['logs', t('下单日志', 'Order logs')],
            ['strategies', t('策略中心', 'Strategy hub')],
            ['ledger', t('账本绩效', 'Ledger')],
            ['counterfactual', t('反事实复盘', 'Counterfactual')],
            ['config', t('配置与预检', 'Config & preflight')],
            ['review', t('复盘归因', 'Review attribution')],
          ] as const).map(([key, label]) => (
            <button type="button" key={key} className={tab === key ? 'active' : ''} onClick={() => setTab(key)}>{label}</button>
          ))}
        </nav>

        {error && <p className="live-error">{error}</p>}
        {dataError && <p className="live-error">{dataError}</p>}
        {lastResult && <p className="live-notice">{lastResult}</p>}

        {tab === 'logs' && (
          <OrderLogsTab
            client={client}
            onSelectOrderLog={(id) => (onOrderLog ? onOrderLog(id) : onDecision(id))}
            onJumpToChart={onJumpToChart}
          />
        )}

        {tab === 'strategies' && (
          <StrategyHubTab
            client={client}
            busy={busy || actionBusy}
            onSaveStrategies={(payload) => onControl('strategies', payload)}
          />
        )}

        {tab === 'positions' && (
          <div className="live-console-body">
            <section className="live-console-block">
              <div className="live-block-head"><h3>{t('托管仓', 'Managed positions')}</h3><span>{managed.length}</span></div>
              {managed.length === 0 ? <p className="live-empty">{t('当前没有托管持仓。', 'No managed positions.')}</p> : (
                <div className="live-table-wrap">
                  <table className="live-table">
                    <thead><tr>
                      <th>{t('标的', 'Symbol')}</th><th>{t('方向', 'Side')}</th><th>{t('数量', 'Qty')}</th><th>{t('开仓', 'Entry')}</th><th>{t('标记', 'Mark')}</th><th>{t('止损价 / 距离', 'Stop / distance')}</th><th>{t('未实现', 'uPnL')}</th><th>{t('强平', 'Liq.')}</th><th>{t('保护', 'Protection')}</th><th>{t('决策', 'Decision')}</th>
                    </tr></thead>
                    <tbody>
                      {managed.map((position) => {
                        const stop = position.protection?.stopLoss;
                        const distance = stop ? stopDistancePct(position.direction, position.markPrice, stop.stopPrice) : null;
                        return (
                          <tr key={`${position.symbol}-${position.intentId}`} className={!position.protection?.complete ? 'warn-row' : ''}>
                            <td>
                              {position.symbol}
                              {position.strategyId && (
                                <span className="strategy-mini-badge">{strategyShortCode(position.strategyId)}</span>
                              )}
                            </td>
                            <td className={position.direction === 'LONG' ? 'positive' : 'negative'}>{position.direction}</td>
                            <td>{Math.abs(position.positionAmt)}</td>
                            <td>{position.entryPrice}</td>
                            <td>{position.markPrice}</td>
                            <td className="live-stop-cell">
                              {stop ? (
                                <>
                                  <b>{stop.stopPrice}</b>
                                  <span>{formatTrailingRevision(stop.clientOrderId, t)}</span>
                                  <em>{distance === null ? '—' : `${distance > 0 ? '+' : ''}${distance.toFixed(2)}%`}</em>
                                </>
                              ) : '—'}
                            </td>
                            <td className={position.unrealizedPnl >= 0 ? 'positive' : 'negative'}>{money(position.unrealizedPnl)}</td>
                            <td>{position.liquidationPrice ?? '—'}</td>
                            <td>
                              <span className={`live-chip ${position.protection?.complete ? 'ok' : 'bad'}`}>
                                {protectionLabel(position.protection, t)}
                              </span>
                            </td>
                            <td>{position.decisionId ? <button type="button" className="live-link" onClick={() => onDecision(position.decisionId!)}>#{position.decisionId}</button> : '—'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {unmanaged.length > 0 && (
              <section className="live-console-block danger">
                <div className="live-block-head"><h3><AlertTriangle size={15} />{t('未托管仓', 'Unmanaged positions')}</h3><span>{unmanaged.length}</span></div>
                <p className="live-warning">{t('这些仓位没有本地意图，Kill Switch 不会自动平仓。请前往交易所处理。', 'These positions have no local intent. Kill Switch will not flatten them.')}</p>
                <div className="live-table-wrap">
                  <table className="live-table">
                    <thead><tr><th>{t('标的', 'Symbol')}</th><th>{t('方向', 'Side')}</th><th>{t('数量', 'Qty')}</th><th>{t('开仓', 'Entry')}</th><th>{t('标记', 'Mark')}</th><th>{t('未实现', 'uPnL')}</th><th>{t('强平', 'Liq.')}</th></tr></thead>
                    <tbody>
                      {unmanaged.map((position) => (
                        <tr key={`${position.symbol}-${position.direction}`}>
                          <td>{position.symbol}</td>
                          <td className={position.direction === 'LONG' ? 'positive' : 'negative'}>{position.direction}</td>
                          <td>{Math.abs(position.positionAmt)}</td>
                          <td>{position.entryPrice}</td>
                          <td>{position.markPrice}</td>
                          <td className={position.unrealizedPnl >= 0 ? 'positive' : 'negative'}>{money(position.unrealizedPnl)}</td>
                          <td>{position.liquidationPrice ?? '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            <section className="live-console-block">
              <div className="live-block-head"><h3>{t('风控水位', 'Risk waterline')}</h3></div>
              {risk ? (
                <div className="live-risk-grid">
                  <div><small>{t('日内亏损', 'Daily loss')}</small><b>{money(risk.dayLossUsd)}</b><span>/ {money(risk.dailyLimitUsd)}</span><i><em className={(risk.dayLossUsd ?? 0) < 0 ? 'bad' : 'ok'} style={{ width: `${Math.min(100, Math.abs(risk.dayLossUsd) / Math.max(1, risk.dailyLimitUsd) * 100)}%` }} /></i></div>
                  <div><small>{t('总回撤', 'Drawdown')}</small><b>{money(risk.drawdownUsd)}</b><span>/ {money(risk.drawdownLimitUsd)}</span><i><em className="warn" style={{ width: `${Math.min(100, Math.abs(risk.drawdownUsd) / Math.max(1, risk.drawdownLimitUsd) * 100)}%` }} /></i></div>
                  <div><small>{t('连续亏损', 'Consecutive losses')}</small><b>{risk.consecutiveLosses}</b><span>{risk.cooldownUntilMs > Date.now() ? t('冷静期中', 'cooling down') : t('未触发', 'none')}</span></div>
                  <div><small>{t('单笔风险', 'Risk / trade')}</small><b>{pct(risk.riskPerTradePct)}</b><span>{t('名义上限', 'notional cap')} {pct(risk.maxNotionalPct)}</span></div>
                </div>
              ) : <p className="live-empty">{t('暂无风控水位。', 'No risk state yet.')}</p>}
            </section>

            <section className="live-console-block">
              <div className="live-block-head">
                <h3>{t('最近对账', 'Latest reconcile')}</h3>
                <span>
                  {snapshot?.lastReconcile
                    ? translateReconcileStatus(snapshot.lastReconcile.clean ? 'CLEAN' : 'DIRTY', t).title
                    : t('未核对', 'pending')}
                </span>
              </div>
              {snapshot?.lastReconcile ? (
                <>
                  <p className="live-sub">
                    {timeText(snapshot.lastReconcile.finishedAtMs, locale)} · {snapshot.lastReconcile.durationMs}ms · blocking {snapshot.lastReconcile.blocking}
                  </p>
                  {snapshot.lastReconcile.issues.length === 0 ? <p className="live-empty">{t('本轮没有对账差异。', 'No reconcile issues.')}</p> : (
                    <ul className="live-issues">
                      {snapshot.lastReconcile.issues.map((issue, index) => (
                        <li key={`${issue.kind}-${index}`} className={issue.blocking ? 'bad' : ''}>
                          <b>{issue.kind}</b><span>{issue.symbol} · {issue.detail}</span><small>{issue.resolution}</small>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              ) : <p className="live-empty">{t('还没有对账报告。', 'No reconcile report yet.')}</p>}
            </section>

            <section className="live-console-block">
              <div className="live-block-head"><h3>{t('最近决策', 'Recent decisions')}</h3><span>{filteredDecisions.length}</span></div>
              {snapshot?.recentDecisions.length ? (
                <>
                  <div className="live-decision-filter" role="group" aria-label={t('按标的筛选决策', 'Filter decisions by symbol')}>
                    {decisionSymbols.map((symbol) => (
                      <button type="button" key={symbol} className={decisionSymbol === symbol ? 'active' : ''} onClick={() => setDecisionSymbol(symbol)}>
                        {symbol === 'ALL' ? t('全部', 'All') : symbol}
                      </button>
                    ))}
                  </div>
                  <div className="live-table-wrap">
                    <table className="live-table">
                      <thead><tr><th>{t('时间', 'Time')}</th><th>{t('标的', 'Symbol')}</th><th>{t('周期', 'TF')}</th><th>{t('动作', 'Action')}</th><th>{t('模式 / 倍率', 'Mode / size')}</th><th>{t('门禁', 'Gate')}</th><th>{t('风险标记', 'Risk flags')}</th><th>{t('置信度', 'Conf.')}</th><th>{t('耗时', 'Latency')}</th><th /></tr></thead>
                      <tbody>
                        {filteredDecisions.length === 0 && <tr><td colSpan={10} className="live-empty">{t('该标的暂无决策记录。', 'No decisions for this symbol.')}</td></tr>}
                        {filteredDecisions.slice(0, 12).map((decision) => {
                          const headline = translateDecisionHeadline(decision, t);
                          return (
                          <tr key={decision.id}>
                            <td>{timeText(decision.createdAtMs, locale)}</td>
                            <td>{decision.symbol}</td>
                            <td>{decision.timeframe}</td>
                            <td>{decision.aiAction}</td>
                            <td>{decisionModeLabel(decision, aiPolicy, t)}</td>
                            <td title={headline.hint}>
                              <span>{headline.title}</span>
                              <small className="live-code-sub">{decision.finalGateStatus}</small>
                            </td>
                            <td><span className={`live-risk-count ${decision.aiRiskFlags.length ? 'warn' : ''}`}>{decision.aiRiskFlags.length}</span></td>
                            <td>{decision.aiConfidence ?? '—'}</td>
                            <td>{decision.latencyMs}ms</td>
                            <td><button type="button" className="live-link" onClick={() => onDecision(decision.id)}>{t('详情', 'Detail')}</button></td>
                          </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </>
              ) : <p className="live-empty">{t('还没有决策记录。', 'No decisions yet.')}</p>}
            </section>

            <section className="live-console-block controls">
              <div className="live-block-head"><h3>{t('保命操作', 'Safety controls')}</h3><span>{busy || actionBusy ? t('执行中', 'working') : ''}</span></div>
              <div className="live-control-row">
                <button type="button" className="live-action pause" disabled={status === 'offline' || actionBusy || engine?.manualPaused || engine?.globalKilled} onClick={() => setPauseConfirm(true)}>
                  <PauseCircle size={14} />{t('暂停开仓', 'Pause entries')}
                </button>
                <button type="button" className="live-action" disabled={status === 'offline' || actionBusy} onClick={() => void runControl('reconcile')}>
                  <RefreshCw size={14} />{t('立即对账', 'Reconcile now')}
                </button>
                <button type="button" className="live-action kill" disabled={status === 'offline' || actionBusy || engine?.globalKilled} onClick={() => { setKillConfirm(''); setKillOpen(true); }}>
                  <OctagonX size={14} />{t('紧急熔断', 'Kill switch')}
                </button>
              </div>
              {engine?.manualPaused && !engine.globalKilled && <p className="live-warning">{t('已暂停开仓。恢复请通过 SSH 执行 control.ts resume。', 'Entries paused. Resume via SSH control.ts resume.')}</p>}
              {engine?.globalKilled && <p className="live-error">{t(`熔断锁定：${engine.killReason ?? '人工熔断'}。解锁请通过 SSH 执行 control.ts unlock --confirm UNLOCK --reason ...。`, `Kill switch locked: ${engine.killReason ?? 'manual'}. Unlock via SSH.`)}</p>}
            </section>
          </div>
        )}

        {tab === 'ledger' && (
          <div className="live-console-body">
            {ledger ? (
              <>
                <section className="live-console-block">
                  <div className="live-block-head"><h3>{t('已实现绩效', 'Realized performance')}</h3><span>{ledger.closedTrades} {t('笔', 'trades')}</span></div>
                  <div className="live-metric-grid">
                    <div><small>{t('净收益', 'Net PnL')}</small><b className={ledger.netPnlUsd >= 0 ? 'positive' : 'negative'}>{money(ledger.netPnlUsd)}</b></div>
                    <div><small>{t('胜率', 'Win rate')}</small><b>{pct(ledger.winRate)}</b><span>{ledger.wins}W / {ledger.losses}L</span></div>
                    <div><small>{t('盈亏比', 'Profit factor')}</small><b>{ledger.profitFactor ?? '—'}</b></div>
                    <div><small>{t('手续费', 'Fees')}</small><b>{money(ledger.feesUsd)}</b></div>
                    <div><small>{t('资金费', 'Funding')}</small><b>{money(ledger.fundingUsd)}</b></div>
                    <div><small>{t('平均净 bps', 'Avg net bps')}</small><b>{ledger.averageNetBps ?? '—'}</b></div>
                  </div>
                </section>
                <section className="live-console-block">
                  <div className="live-block-head"><h3>{t('净值曲线', 'Equity curve')}</h3></div>
                  <EquityCurve points={ledger.equityCurve} />
                </section>
                <section className="live-console-block">
                  <div className="live-block-head"><h3>{t('决策分布', 'Decision mix')}</h3></div>
                  <ul className="live-status-list">
                    {ledger.decisionsByStatus.map((item) => {
                      const translated = translateStatusCode(item.status, t);
                      return (
                        <li key={item.status} title={translated.hint}>
                          <span>{translated.title} <small>({item.status})</small></span>
                          <b>{item.count}</b>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              </>
            ) : <p className="live-empty">{dataError ?? t('正在读取账本…', 'Loading ledger…')}</p>}
          </div>
        )}

        {tab === 'counterfactual' && (
          <div className="live-console-body">
            <section className="live-console-block">
              <div className="live-block-head"><h3>{t('反事实复盘', 'Counterfactual review')}</h3></div>
              <p className="live-sub">{t('统计 AI 观望 / 被风控拦截后，如果当时入场会怎样。', 'What would have happened if the vetoed signals had been entered.')}</p>
              {ledger?.counterfactual.length ? (
                <div className="live-table-wrap">
                  <table className="live-table">
                    <thead><tr><th>{t('门禁', 'Gate')}</th><th>{t('结果', 'Outcome')}</th><th>{t('样本', 'Count')}</th><th>{t('平均净 bps', 'Avg net bps')}</th><th>MFE</th><th>MAE</th></tr></thead>
                    <tbody>
                      {ledger.counterfactual.map((row, index) => (
                        <tr key={`${row.status}-${row.outcome}-${index}`}>
                          <td>{row.status}</td>
                          <td>{row.outcome ?? '—'}</td>
                          <td>{row.count}</td>
                          <td className={(row.averageNetBps ?? 0) >= 0 ? 'positive' : 'negative'}>{row.averageNetBps ?? '—'}</td>
                          <td>{row.averageMfeBps ?? '—'}</td>
                          <td>{row.averageMaeBps ?? '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : <p className="live-empty">{ledger ? t('还没有满 24h 的反事实样本。', 'No settled counterfactual samples yet.') : t('正在读取…', 'Loading…')}</p>}
            </section>
          </div>
        )}

        {tab === 'review' && (
          <div className="live-console-body">
            <section className="live-console-block">
              <div className="review-toolbar">
                <div>
                  <h3>{t('离线复盘归因', 'Offline review attribution')}</h3>
                  <p>{t('确定性汇总决策、成交、成本与反事实结果；不调用 AI。', 'Deterministic review of decisions, fills, costs and counterfactuals; no AI calls.')}</p>
                </div>
                <div className="review-controls">
                  <div className="review-window-switch" role="group" aria-label={t('复盘时间窗口', 'Review window')}>
                    {([[7, t('7 天', '7d')], [30, t('30 天', '30d')], [0, t('全部', 'All')]] as const).map(([days, label]) => (
                      <button type="button" key={days} className={reviewDays === days ? 'active' : ''} onClick={() => setReviewDays(days)}>{label}</button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="live-action"
                    disabled={reviewLoading}
                    onClick={() => setReviewRefreshKey((value) => value + 1)}
                  >
                    <RefreshCw size={14} className={reviewLoading ? 'spin' : ''} />
                    {t('刷新', 'Refresh')}
                  </button>
                </div>
              </div>

              {reviewUnsupported ? (
                <p className="live-empty">{t('当前引擎版本未启用离线复盘接口。', 'This engine version does not expose the offline review endpoint.')}</p>
              ) : reviewLoading && !review ? (
                <p className="live-empty">{t('正在生成离线复盘…', 'Building offline review…')}</p>
              ) : reviewError ? (
                <p className="live-error">{reviewError}</p>
              ) : review ? (
                <>
                  <div className="review-meta">
                    <span>{t('生成于', 'Generated')} {timeText(review.generatedAtMs, locale)}</span>
                    <span>{reviewDays === 0 ? t('全量历史', 'All history') : t(`最近 ${reviewDays} 天`, `Last ${reviewDays} days`)}</span>
                    <span>{t('决策', 'Decisions')} {review.summary.totalDecisions}</span>
                  </div>
                  <div className="review-metric-grid">
                    <div><small>{t('总净盈亏', 'Total net PnL')}</small><b className={review.summary.totalNetPnlUsd >= 0 ? 'positive' : 'negative'}>{signedNumber(review.summary.totalNetPnlUsd)}</b><span>USDT</span></div>
                    <div><small>{t('已平仓 / 胜率', 'Closed / win rate')}</small><b>{review.summary.closedTrades} · {pctValue(review.summary.winRatePct)}</b><span>{review.summary.winningTrades}W / {Math.max(0, review.summary.closedTrades - review.summary.winningTrades)}L</span></div>
                    <div><small>{t('手续费 / 亏损', 'Fees / loss')}</small><b>{pctValue(review.summary.feeToLossRatioPct)}</b><span>{money(review.summary.totalFeesUsd)} USDT</span></div>
                    <div><small>{t('资金费 / 亏损', 'Funding / loss')}</small><b>{pctValue(review.summary.fundingToLossRatioPct)}</b><span>{money(review.summary.totalFundingUsd)} USDT</span></div>
                    <div><small>{t('AI 否决准确率', 'AI veto accuracy')}</small><b>{pctValue(review.summary.aiVetoAccuracyPct)}</b><span>{t('反事实已结算', 'Counterfactuals settled')} {review.summary.counterfactualSettled}</span></div>
                    <div><small>Alpha Lift</small><b>{signedNumber(review.summary.alphaLiftBps, 1)}</b><span>bps</span></div>
                    <div><small>{t('P95 延迟 / Fallback', 'P95 latency / fallback')}</small><b>{Math.round(review.summary.p95LatencyMs)}ms</b><span>{pctValue(review.summary.fallbackRatePct)} · {t('均值', 'avg')} {Math.round(review.summary.averageLatencyMs)}ms</span></div>
                    <div><small>{t('总成本 / 亏损', 'Total cost / loss')}</small><b>{pctValue(review.summary.totalCostToLossRatioPct)}</b><span>{t('均净', 'Avg net')} {signedNumber(review.summary.avgNetBps, 1)} bps</span></div>
                  </div>
                </>
              ) : (
                <p className="live-empty">{t('暂无复盘数据。', 'No review data yet.')}</p>
              )}
            </section>

            {review && !reviewUnsupported && !reviewError && (
              <>
                <section className="live-console-block">
                  <div className="live-block-head"><h3>{t('异常告警', 'Anomaly alerts')}</h3><span>{review.anomalies.length}</span></div>
                  {review.anomalies.length ? (
                    <ul className="review-alert-list">
                      {review.anomalies.map((item, index) => (
                        <li key={`${item.code}-${index}`} className={item.severity === 'CRITICAL' ? 'critical' : 'warn'}>
                          <AlertTriangle size={15} />
                          <div>
                            <b>{item.code}</b>
                            <span>{item.message}</span>
                          </div>
                          <small>
                            {item.value === null ? '—' : item.value}
                            {item.threshold === null ? '' : ` / ${item.threshold}`}
                          </small>
                        </li>
                      ))}
                    </ul>
                  ) : <p className="live-empty">{t('当前窗口没有触发异常阈值。', 'No anomaly threshold was triggered in this window.')}</p>}
                </section>

                <section className="live-console-block">
                  <div className="live-block-head"><h3>{t('多维归因', 'Multi-dimensional attribution')}</h3><span>{attributionRows.length}</span></div>
                  <div className="review-attribution-tabs" role="group" aria-label={t('归因维度', 'Attribution dimension')}>
                    {([
                      ['symbol', t('按标的', 'By symbol')],
                      ['direction', t('按方向', 'By direction')],
                      ['funding', t('按资金费环境', 'By funding')],
                      ['exit', t('按退出原因', 'By exit reason')],
                    ] as const).map(([key, label]) => (
                      <button type="button" key={key} className={reviewAttribution === key ? 'active' : ''} onClick={() => setReviewAttribution(key)}>{label}</button>
                    ))}
                  </div>
                  {attributionRows.length ? (
                    <div className="live-table-wrap">
                      <table className="live-table review-table">
                        <thead><tr>
                          <th>{t('分组', 'Group')}</th><th>{t('决策', 'Decisions')}</th><th>{t('平仓', 'Closed')}</th><th>{t('胜率', 'Win rate')}</th><th>{t('净盈亏', 'Net PnL')}</th><th>{t('手续费', 'Fees')}</th><th>{t('资金费', 'Funding')}</th><th>{t('均净 bps', 'Avg net bps')}</th><th>{t('反事实', 'Counterfactual')}</th><th>{t('否决准确率', 'Veto accuracy')}</th><th>Alpha Lift</th>
                        </tr></thead>
                        <tbody>
                          {attributionRows.map((row) => (
                            <tr key={row.key}>
                              <td>{row.key}</td>
                              <td>{row.decisions}</td>
                              <td>{row.closedTrades}</td>
                              <td>{pctValue(row.winRatePct)}</td>
                              <td className={row.netPnlUsd >= 0 ? 'positive' : 'negative'}>{signedNumber(row.netPnlUsd)}</td>
                              <td>{money(row.feesUsd)}</td>
                              <td>{money(row.fundingUsd)}</td>
                              <td>{signedNumber(row.avgNetBps, 1)}</td>
                              <td>{row.counterfactualSettled}</td>
                              <td>{pctValue(row.aiVetoAccuracyPct)}</td>
                              <td>{signedNumber(row.alphaLiftBps, 1)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : <p className="live-empty">{t('当前维度没有可归因样本。', 'No attributable samples in this dimension.')}</p>}
                </section>

                <section className="live-console-block">
                  <div className="live-block-head"><h3>{t('Top 3 亏损簇', 'Top 3 losing clusters')}</h3><span>{topLosingClusters.length}</span></div>
                  {topLosingClusters.length ? (
                    <div className="review-cluster-list">
                      {topLosingClusters.map((cluster) => (
                        <article key={cluster.key} className="review-cluster">
                          <header>
                            <b>{cluster.symbol} · {cluster.direction}</b>
                            <span>{cluster.lossSharePct.toFixed(1)}% {t('亏损占比', 'loss share')}</span>
                          </header>
                          <p>{cluster.fundingBucket} · {cluster.exitReason}</p>
                          <dl>
                            <div><dt>{t('笔数', 'Trades')}</dt><dd>{cluster.tradeCount}</dd></div>
                            <div><dt>{t('净盈亏', 'Net')}</dt><dd className="negative">{signedNumber(cluster.netPnlUsd)}</dd></div>
                            <div><dt>{t('手续费', 'Fees')}</dt><dd>{money(cluster.feesUsd)}</dd></div>
                            <div><dt>{t('资金费', 'Funding')}</dt><dd>{money(cluster.fundingUsd)}</dd></div>
                            <div><dt>{t('均净', 'Avg net')}</dt><dd>{signedNumber(cluster.avgNetBps, 1)} bps</dd></div>
                          </dl>
                        </article>
                      ))}
                    </div>
                  ) : <p className="live-empty">{t('没有形成亏损簇。', 'No losing clusters formed.')}</p>}
                </section>
              </>
            )}
          </div>
        )}

        {tab === 'config' && (
          <div className="live-console-body">
            <section className="live-console-block">
              <div className="live-block-head"><h3>{t('当前配置（只读）', 'Current config (read-only)')}</h3></div>
              {config ? (
                <>
                  <dl className="live-kv live-config-grid">
                    <div><dt>{t('模式', 'Mode')}</dt><dd>{config.mode} · {config.baseUrlHost}</dd></div>
                    <div><dt>{t('策略内核', 'Strategy kernel')}</dt><dd>{strategy === 'chan_trend_c1_4h'
                      ? t(`4h 缠论装甲趋势 C1 (N${liveConfig?.chanTrendC1?.donchianN ?? 45})`, `4h Chan-armored C1 (N${liveConfig?.chanTrendC1?.donchianN ?? 45})`)
                      : strategy === 'donchian_trend_4h'
                        ? t(`4h 趋势突破 (Donchian N${donchian?.donchianN ?? 55})`, `4h trend breakout (Donchian N${donchian?.donchianN ?? 55})`)
                        : strategyDisplay(strategy, t)}</dd></div>
                    <div><dt>{t('AI 策略', 'AI policy')}</dt><dd>{aiPolicyDisplay(aiPolicy, decisionPolicy, t)}</dd></div>
                    <div><dt>{t('决策模式', 'Decision policy')}</dt><dd>{decisionPolicy === 'PLAN_FIRST' ? t('计划直驱', 'Plan-first') : t('AI 否决', 'AI veto')}</dd></div>
                    <div><dt>{t('入场方式', 'Entry mode')}</dt><dd>{liveConfig?.entryMode === 'limit' ? t('限价入场', 'Limit entry') : t('市价入场', 'Market entry')}</dd></div>
                    <div><dt>{t('账户权益', 'Account equity')}</dt><dd>{money(liveConfig?.accountEquityUsd)} USDT</dd></div>
                    <div><dt>{t('权益来源', 'Equity source')}</dt><dd>{liveConfig?.equitySource === 'EXCHANGE' ? t('交易所实时权益', 'Exchange equity') : t('配置固定权益', 'Configured equity')}</dd></div>
                    <div><dt>{t('杠杆', 'Leverage')}</dt><dd>{liveConfig?.leverage ?? '—'}×</dd></div>
                    <div><dt>{t('单笔风险', 'Risk / trade')}</dt><dd>{pct(liveConfig?.riskPerTradePct)}</dd></div>
                    <div><dt>{t('名义上限', 'Notional cap')}</dt><dd>{pct(liveConfig?.maxNotionalPct)}</dd></div>
                    <div><dt>{t('配置路径', 'Config path')}</dt><dd><code>{config.configPath}</code></dd></div>
                    <div><dt>{t('AI 模型', 'AI model')}</dt><dd>{config.ai.model} · {config.ai.baseUrlHost}</dd></div>
                    <div><dt>{t('Prompt', 'Prompt')}</dt><dd>{config.ai.promptVersion} · schema {config.ai.schemaVersion}</dd></div>
                    <div><dt>{t('温度 / Token', 'Temp / tokens')}</dt><dd>{config.ai.temperature} · {config.ai.maxTokens}</dd></div>
                  </dl>
                  <p className="live-warning">{t('配置没有热加载；修改文件后需重启引擎，前端不提供编辑入口。', 'Config is not hot-reloaded. Edit the file and restart the engine.')}</p>
                  {strategy === 'chan_trend_c1_4h' && (
                    <div className="donchian-config-card">
                      <div className="live-block-head"><h3>{t('C1 缠论装甲趋势参数', 'C1 Chan-armored trend parameters')}</h3><span>4h</span></div>
                      <div className="donchian-config-grid">
                        <div><small>{t('Donchian N / 半通道', 'Donchian N / half')}</small><b>{liveConfig?.chanTrendC1?.donchianN ?? 45} / {Math.floor((liveConfig?.chanTrendC1?.donchianN ?? 45) / 2)}</b></div>
                        <div><small>{t('双中枢外门控', 'Dual-center gate')}</small><b>{liveConfig?.chanTrendC1?.doubleCenterGate === false ? t('关闭', 'Off') : t('开启', 'On')}</b></div>
                        <div><small>{t('初始止损 / 空头追踪', 'Init SL / short trail')}</small><b>{liveConfig?.chanTrendC1?.slAtr ?? 2.0}× / {liveConfig?.chanTrendC1?.shortTrailAtr ?? 2.8}×ATR</b></div>
                        <div><small>{t('新笔中枢垫高缓冲', 'New center buffer')}</small><b>±{liveConfig?.chanTrendC1?.centerProtectAtr ?? 0.5}×ATR</b></div>
                        <div><small>{t('3R 笔背驰半仓锁利', '3R div 50% trim')}</small><b>{liveConfig?.chanTrendC1?.divergenceTrimEnabled === false ? t('关闭', 'Off') : `${liveConfig?.chanTrendC1?.divergenceTrimMinR ?? 3}R · ${Math.round((liveConfig?.chanTrendC1?.divergenceTrimFraction ?? 0.5) * 100)}%`}</b></div>
                        <div><small>{t('锁利后追踪止损', 'Post-trim trail')}</small><b>{liveConfig?.chanTrendC1?.postTrimTrailAtr ?? 1.8}×ATR</b></div>
                      </div>
                    </div>
                  )}
                  {strategy === 'donchian_trend_4h' && (
                    <div className="donchian-config-card">
                      <div className="live-block-head"><h3>{t('Donchian 趋势参数', 'Donchian trend parameters')}</h3><span>4h</span></div>
                      <div className="donchian-config-grid">
                        <div><small>{t('Donchian N', 'Donchian N')}</small><b>{donchian?.donchianN ?? '—'}</b></div>
                        <div><small>{t('初始止损 ATR', 'Initial stop ATR')}</small><b>{donchian?.slAtr ?? '—'}×</b></div>
                        <div><small>{t('移动止损 ATR', 'Trailing stop ATR')}</small><b>{donchian?.trailAtr ?? '—'}×</b></div>
                        <div><small>{t('HTF 过滤', 'HTF filter')}</small><b>{donchian?.htfFilter === 'OFF' ? t('关闭', 'Off') : t('EMA 趋势过滤', 'EMA trend filter')}</b></div>
                        <div><small>{t('止损冷却 K 线', 'Stop cooldown bars')}</small><b>{donchian?.cooldownBars ?? '—'}</b></div>
                        <div><small>{t('移动止损开关', 'Trailing stop switch')}</small><b>{donchian?.trailingStopEnabled === false ? t('关闭', 'Off') : t('开启', 'On')}</b></div>
                      </div>
                    </div>
                  )}
                  {config.mode === 'LIVE'
                    && typeof liveConfig?.accountEquityUsd === 'number'
                    && liveConfig.accountEquityUsd >= 60
                    && liveConfig.accountEquityUsd <= 300 && (
                      <p className="live-config-hint">
                        {t(
                          `${Math.round(liveConfig.accountEquityUsd)}U 级别资金（1× 逐仓、85% 名义上限、1.5% 单笔风险）已覆盖 BTC/ETH/SOL 全部三标的最小名义门槛；请确认资金已从币安现货账户划转至 U 本位合约账户。`,
                          `A ${Math.round(liveConfig.accountEquityUsd)}U account (1× isolated, 85% notional cap, 1.5% risk per trade) covers the minimum notional for BTC/ETH/SOL. Confirm the funds were transferred from Binance Spot to the USDⓈ-M Futures account.`,
                        )}
                      </p>
                    )}
                  <div className="live-symbol-list">
                    {config.symbols.map((symbol) => <span key={symbol.symbol} className={symbol.enabled ? 'ok' : ''}>{symbol.symbol} · {symbol.timeframe}/{symbol.higherTimeframe} · {symbol.enabled ? t('启用', 'on') : t('停用', 'off')}</span>)}
                  </div>
                </>
              ) : <p className="live-empty">{t('正在读取配置…', 'Loading config…')}</p>}
            </section>
            <section className="live-console-block">
              <div className="live-block-head"><h3>{t('最近一次 Preflight', 'Latest preflight')}</h3></div>
              <PreflightList report={preflight} />
            </section>
          </div>
        )}

        {pauseConfirm && (
          <div className="live-modal-backdrop">
            <div className="live-modal" role="dialog" aria-modal="true">
              <h3>{t('暂停自动开仓？', 'Pause new entries?')}</h3>
              <p>{t('已有持仓与交易所保护单不受影响；恢复需 SSH 执行 control.ts resume。', 'Existing positions and exchange protection stay intact. Resume via SSH control.ts resume.')}</p>
              <div className="live-modal-actions">
                <button type="button" className="live-action" onClick={() => setPauseConfirm(false)}>{t('取消', 'Cancel')}</button>
                <button type="button" className="live-action pause" onClick={() => { setPauseConfirm(false); void runControl('pause', { reason: 'MANUAL_PAUSE' }); }}>{t('确认暂停', 'Pause')}</button>
              </div>
            </div>
          </div>
        )}

        {killOpen && (
          <div className="live-modal-backdrop">
            <div className="live-modal danger" role="dialog" aria-modal="true">
              <h3><OctagonX size={18} />{t('紧急熔断', 'Kill switch')}</h3>
              <p>{t('这会锁定引擎、撤销未成交入场挂单，并市价平掉所有托管仓。此操作不可撤销。', 'This locks the engine, cancels open entry orders, and market-closes all managed positions. This cannot be undone.')}</p>
              {unmanaged.length > 0 && (
                <div className="live-warning">
                  <b>{t(`以下 ${unmanaged.length} 个未托管仓不会被自动平仓：`, `${unmanaged.length} unmanaged position(s) will NOT be flattened:`)}</b>
                  <ul>{unmanaged.map((position) => <li key={`${position.symbol}-${position.direction}`}>{position.symbol} {position.direction} {Math.abs(position.positionAmt)}</li>)}</ul>
                </div>
              )}
              <label>
                {t('输入 FLATTEN 确认', 'Type FLATTEN to confirm')}
                <input value={killConfirm} onChange={(event) => setKillConfirm(event.target.value)} autoFocus />
              </label>
              <label>
                {t('原因', 'Reason')}
                <input value={killReason} onChange={(event) => setKillReason(event.target.value)} />
              </label>
              <div className="live-modal-actions">
                <button type="button" className="live-action" onClick={() => setKillOpen(false)}>{t('取消', 'Cancel')}</button>
                <button
                  type="button"
                  className="live-action kill"
                  disabled={killConfirm !== 'FLATTEN' || actionBusy}
                  onClick={() => { setKillOpen(false); void runControl('kill', { flatten: true, confirm: 'FLATTEN', reason: killReason || 'MANUAL_KILL' }); }}
                >
                  {t('确认熔断', 'Kill now')}
                </button>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
