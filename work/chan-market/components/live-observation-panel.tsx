"use client";

import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, OctagonX, PauseCircle, RefreshCw, X, XCircle } from 'lucide-react';

import { useLanguage } from '@/lib/language';
import type { LiveEngineClient } from '@/lib/live-engine-client';
import type {
  EngineSnapshot,
  LedgerSummary,
  LiveConnectionState,
  PreflightReportView,
  RuntimeConfigView,
} from '@/lib/live-engine-types';

type Tab = 'positions' | 'ledger' | 'counterfactual' | 'config';

interface Props {
  snapshot: EngineSnapshot | null;
  status: LiveConnectionState;
  error: string | null;
  client: LiveEngineClient;
  busy: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onControl: (action: 'pause' | 'reconcile' | 'kill', payload?: Record<string, unknown>) => Promise<unknown>;
  onDecision: (id: number) => void;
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

function timeText(ms: number | null | undefined, locale: string): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString(locale, { hour12: false });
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
    if (tab !== 'ledger' && tab !== 'counterfactual' && tab !== 'config') return;
    const controller = new AbortController();
    setDataError(null);
    const load = async () => {
      try {
        if (tab === 'ledger' || tab === 'counterfactual') {
          const summary = await client.fetchLedgerSummary({}, controller.signal);
          if (!controller.signal.aborted) setLedger(summary);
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
  }, [client, tab]);

  const managed = useMemo(() => snapshot?.positions.filter((item) => item.managed) ?? [], [snapshot]);
  const unmanaged = useMemo(() => snapshot?.positions.filter((item) => !item.managed) ?? [], [snapshot]);
  const risk = snapshot?.risk;
  const engine = snapshot?.engine;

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
            ['ledger', t('账本绩效', 'Ledger')],
            ['counterfactual', t('反事实复盘', 'Counterfactual')],
            ['config', t('配置与预检', 'Config & preflight')],
          ] as const).map(([key, label]) => (
            <button type="button" key={key} className={tab === key ? 'active' : ''} onClick={() => setTab(key)}>{label}</button>
          ))}
        </nav>

        {error && <p className="live-error">{error}</p>}
        {dataError && <p className="live-error">{dataError}</p>}
        {lastResult && <p className="live-notice">{lastResult}</p>}

        {tab === 'positions' && (
          <div className="live-console-body">
            <section className="live-console-block">
              <div className="live-block-head"><h3>{t('托管仓', 'Managed positions')}</h3><span>{managed.length}</span></div>
              {managed.length === 0 ? <p className="live-empty">{t('当前没有托管持仓。', 'No managed positions.')}</p> : (
                <div className="live-table-wrap">
                  <table className="live-table">
                    <thead><tr>
                      <th>{t('标的', 'Symbol')}</th><th>{t('方向', 'Side')}</th><th>{t('数量', 'Qty')}</th><th>{t('开仓', 'Entry')}</th><th>{t('标记', 'Mark')}</th><th>{t('未实现', 'uPnL')}</th><th>{t('强平', 'Liq.')}</th><th>{t('保护', 'Protection')}</th><th>{t('决策', 'Decision')}</th>
                    </tr></thead>
                    <tbody>
                      {managed.map((position) => (
                        <tr key={`${position.symbol}-${position.intentId}`} className={position.protection && !position.protection.complete ? 'warn-row' : ''}>
                          <td>{position.symbol}</td>
                          <td className={position.direction === 'LONG' ? 'positive' : 'negative'}>{position.direction}</td>
                          <td>{Math.abs(position.positionAmt)}</td>
                          <td>{position.entryPrice}</td>
                          <td>{position.markPrice}</td>
                          <td className={position.unrealizedPnl >= 0 ? 'positive' : 'negative'}>{money(position.unrealizedPnl)}</td>
                          <td>{position.liquidationPrice ?? '—'}</td>
                          <td>
                            {position.protection
                              ? position.protection.complete
                                ? <span className="live-chip ok">{t('完整', 'complete')}</span>
                                : <span className="live-chip bad">{position.protection.exchangeConfirmed ? t('不完整', 'incomplete') : t('未确认', 'unconfirmed')}</span>
                              : <span className="live-chip bad">{t('缺失', 'missing')}</span>}
                          </td>
                          <td>{position.decisionId ? <button type="button" className="live-link" onClick={() => onDecision(position.decisionId!)}>#{position.decisionId}</button> : '—'}</td>
                        </tr>
                      ))}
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
              <div className="live-block-head"><h3>{t('最近对账', 'Latest reconcile')}</h3><span>{snapshot?.lastReconcile?.clean ? t('干净', 'clean') : t('需关注', 'attention')}</span></div>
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
              <div className="live-block-head"><h3>{t('最近决策', 'Recent decisions')}</h3></div>
              {snapshot?.recentDecisions.length ? (
                <div className="live-table-wrap">
                  <table className="live-table">
                    <thead><tr><th>{t('时间', 'Time')}</th><th>{t('标的', 'Symbol')}</th><th>{t('AI', 'AI')}</th><th>{t('门禁', 'Gate')}</th><th>{t('置信度', 'Conf.')}</th><th>{t('耗时', 'Latency')}</th><th /></tr></thead>
                    <tbody>
                      {snapshot.recentDecisions.slice(0, 12).map((decision) => (
                        <tr key={decision.id}>
                          <td>{timeText(decision.createdAtMs, locale)}</td>
                          <td>{decision.symbol}</td>
                          <td>{decision.aiAction}</td>
                          <td>{decision.finalGateStatus}</td>
                          <td>{decision.aiConfidence ?? '—'}</td>
                          <td>{decision.latencyMs}ms</td>
                          <td><button type="button" className="live-link" onClick={() => onDecision(decision.id)}>{t('详情', 'Detail')}</button></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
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
                    {ledger.decisionsByStatus.map((item) => <li key={item.status}><span>{item.status}</span><b>{item.count}</b></li>)}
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

        {tab === 'config' && (
          <div className="live-console-body">
            <section className="live-console-block">
              <div className="live-block-head"><h3>{t('当前配置（只读）', 'Current config (read-only)')}</h3></div>
              {config ? (
                <>
                  <dl className="live-kv">
                    <div><dt>{t('模式', 'Mode')}</dt><dd>{config.mode} · {config.baseUrlHost}</dd></div>
                    <div><dt>{t('配置路径', 'Config path')}</dt><dd><code>{config.configPath}</code></dd></div>
                    <div><dt>{t('AI 模型', 'AI model')}</dt><dd>{config.ai.model} · {config.ai.baseUrlHost}</dd></div>
                    <div><dt>{t('Prompt', 'Prompt')}</dt><dd>{config.ai.promptVersion} · schema {config.ai.schemaVersion}</dd></div>
                    <div><dt>{t('温度 / Token', 'Temp / tokens')}</dt><dd>{config.ai.temperature} · {config.ai.maxTokens}</dd></div>
                  </dl>
                  <p className="live-warning">{t('配置没有热加载；修改文件后需重启引擎，前端不提供编辑入口。', 'Config is not hot-reloaded. Edit the file and restart the engine.')}</p>
                  <div className="live-symbol-list">
                    {config.symbols.map((symbol) => <span key={symbol.symbol} className={symbol.enabled ? 'ok' : ''}>{symbol.symbol} · {symbol.enabled ? t('启用', 'on') : t('停用', 'off')}</span>)}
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