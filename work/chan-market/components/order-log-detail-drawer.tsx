"use client";

import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCopy,
  Crosshair,
  Download,
  FileCode2,
  X,
  XCircle,
} from 'lucide-react';

import { useLanguage } from '@/lib/language';
import { formatClientDiagnosticsMarkdown } from '@/lib/client-diagnostics';
import type { LiveEngineClient } from '@/lib/live-engine-client';
import type { OrderLogDetailView, RuntimeConfigView } from '@/lib/live-engine-types';
import {
  anomalyLabel,
  buildTroubleshootingMarkdown,
  formatSlippageBps,
  stageLabel,
} from '@/lib/order-log-format';

type SectionTab = 'signal' | 'params' | 'risk' | 'execution' | 'env' | 'timeline';

interface Props {
  orderLogId: number | null;
  client: LiveEngineClient;
  onClose: () => void;
  onJumpToChart?: (target: { symbol: string; timeframe: string; barTimeMs: number }) => void;
}

function pretty(value: unknown): string {
  if (value === null || value === undefined) return '—';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function fmtTime(ms: number | null | undefined, locale: string): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString(locale, { hour12: false });
}

function fmtNum(value: number | null | undefined, digits = 4): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return Number(value.toFixed(digits)).toString();
}

function kvEntries(obj: Record<string, unknown> | null | undefined): Array<[string, string]> {
  if (!obj) return [];
  return Object.entries(obj).map(([key, value]) => [
    key,
    value === null || value === undefined
      ? '—'
      : typeof value === 'object'
        ? JSON.stringify(value)
        : String(value),
  ]);
}

function extractCurrentStrategyParams(
  config: RuntimeConfigView | null,
  strategyId: string,
): Record<string, unknown> | null {
  const live = config?.live as Record<string, unknown> | null | undefined;
  if (!live) return null;
  if (strategyId === 'chan_trend_c1_4h') return (live.chanTrendC1 as Record<string, unknown>) ?? null;
  if (strategyId === 'donchian_trend_4h') return (live.donchianTrend as Record<string, unknown>) ?? null;
  const ms = live.multiStrategy as Record<string, unknown> | undefined;
  if (!ms) return null;
  if (strategyId === 'chan_pullback_p1_4h') return (ms.p1 as Record<string, unknown>) ?? null;
  if (strategyId === 'chan_mtf_c4_1h') return (ms.c4 as Record<string, unknown>) ?? null;
  if (strategyId === 'impulse_f1_1h') return (ms.f1 as Record<string, unknown>) ?? null;
  return null;
}

export default function OrderLogDetailDrawer({ orderLogId, client, onClose, onJumpToChart }: Props) {
  const { t, locale } = useLanguage();
  const [detail, setDetail] = useState<OrderLogDetailView | null>(null);
  const [liveConfig, setLiveConfig] = useState<RuntimeConfigView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [section, setSection] = useState<SectionTab>('signal');
  const [copied, setCopied] = useState('');
  const [showRawJson, setShowRawJson] = useState(false);

  useEffect(() => {
    if (orderLogId === null) {
      setDetail(null);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setSection('signal');
    setShowRawJson(false);
    void Promise.all([
      client.fetchOrderLog(orderLogId, controller.signal),
      client.fetchConfig(controller.signal).catch(() => null),
    ])
      .then(([logDetail, cfg]) => {
        if (controller.signal.aborted) return;
        setDetail(logDetail);
        setLiveConfig(cfg);
      })
      .catch((caught) => {
        if (!controller.signal.aborted) {
          setError(caught instanceof Error ? caught.message : String(caught));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [client, orderLogId]);

  useEffect(() => {
    if (orderLogId === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, orderLogId]);

  if (orderLogId === null) return null;

  async function copyText(tag: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(tag);
      window.setTimeout(() => setCopied(''), 1800);
    } catch {
      setCopied('');
    }
  }

  function downloadBundle() {
    if (!detail) return;
    const a = document.createElement('a');
    a.href = client.orderLogBundleUrl(detail.id);
    a.download = `order-log-${detail.id}-${detail.symbol}-${detail.strategyCode}.json`;
    a.click();
  }

  const st = detail ? stageLabel(detail.stage, t) : null;
  const currentParams = detail ? extractCurrentStrategyParams(liveConfig, detail.strategyId) : null;
  const clock = detail?.runtimeEnv?.clockAndLatency;
  const pipeline = detail?.runtimeEnv?.dataPipeline;

  return (
    <div
      className="live-drawer-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="live-drawer order-log-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="order-log-title"
      >
        <header className="live-drawer-head">
          <div>
            <span className="eyebrow">
              {t('策略下单全链路回溯', 'Strategy order forensic trace')}
              {detail?.source === 'db-snapshot' ? ` · ${t('离线快照', 'Offline')}` : ''}
            </span>
            <h2 id="order-log-title">
              {detail
                ? `#${detail.id} · ${detail.symbol} · ${detail.timeframe} · [${detail.strategyCode}] ${detail.direction}`
                : t('加载下单日志…', 'Loading order log…')}
            </h2>
            {detail && (
              <div className="order-log-head-meta">
                {st && <span className={`live-chip ${st.tone}`}>{st.title}</span>}
                <code className="live-trace" title="traceId">{detail.traceId.slice(0, 20)}…</code>
                {detail.clientOrderId && <code className="live-trace">{detail.clientOrderId}</code>}
                {detail.gitCommit && <span className="live-chip">git:{detail.gitCommit.slice(0, 7)}</span>}
                {detail.configVersion && <span className="live-chip">{detail.configVersion}</span>}
              </div>
            )}
          </div>
          <div className="order-log-head-actions">
            {detail && onJumpToChart && (
              <button
                type="button"
                className="live-action"
                onClick={() => {
                  onJumpToChart({
                    symbol: detail.symbol,
                    timeframe: detail.timeframe,
                    barTimeMs: detail.closedBarTimeMs,
                  });
                  onClose();
                }}
              >
                <Crosshair size={14} /> {t('定位 K 线', 'Jump chart')}
              </button>
            )}
            {detail && (
              <>
                <button
                  type="button"
                  className="live-action"
                  onClick={() =>
                    void copyText(
                      'summary',
                      buildTroubleshootingMarkdown(detail, formatClientDiagnosticsMarkdown()),
                    )
                  }
                >
                  <ClipboardCopy size={14} />
                  {copied === 'summary' ? t('已复制摘要', 'Copied') : t('复制排障摘要', 'Copy summary')}
                </button>
                <button
                  type="button"
                  className="live-action"
                  onClick={downloadBundle}
                  title={
                    detail.replayMeta.available
                      ? t(
                          `含 K 线黑匣子（${Math.round((detail.replayMeta.byteSize ?? 0) / 1024)} KB gzip），可直接用于本地重放`,
                          `Includes K-line replay blackbox (${Math.round((detail.replayMeta.byteSize ?? 0) / 1024)} KB gzip)`,
                        )
                      : t('导出完整脱敏日志 JSON', 'Export sanitized order log JSON')
                  }
                >
                  <Download size={14} /> {t('导出复现包', 'Export bundle')}
                </button>
              </>
            )}
            <button type="button" className="live-icon-button" onClick={onClose} aria-label={t('关闭', 'Close')}>
              <X size={18} />
            </button>
          </div>
        </header>

        {loading && <p className="live-empty">{t('正在加载全链路日志…', 'Loading forensic trace…')}</p>}
        {error && <p className="live-error">{error}</p>}

        {detail && (
          <div className="order-log-body">
            {detail.anomalyFlags.length > 0 && (
              <div className="order-log-anomaly-banner">
                <AlertTriangle size={15} />
                <div>
                  <b>{t(`检测到 ${detail.anomalyFlags.length} 项自动排障告警`, `${detail.anomalyFlags.length} diagnostic anomalies flagged`)}</b>
                  <div className="order-log-anomaly-list">
                    {detail.anomalyFlags.map((flag) => {
                      const meta = anomalyLabel(flag, t);
                      return (
                        <span key={flag} className={`live-chip ${meta.tone}`} title={meta.hint}>
                          {meta.title} · {meta.hint}
                        </span>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            <nav className="live-tabs order-log-subtabs" aria-label={t('回溯信息域', 'Forensic sections')}>
              {([
                ['signal', t('1. 信号与背景', '1. Signal & context')],
                ['params', t('2. 参数与版本', '2. Params & version')],
                ['risk', t('3. 风控与算仓', '3. Risk & sizing')],
                ['execution', t('4. 执行与滑点', '4. Execution & orders')],
                ['env', t('5. 运行环境', '5. Runtime env')],
                ['timeline', t(`6. 全生命线 (${detail.timeline.length})`, `6. Timeline (${detail.timeline.length})`)],
              ] as const).map(([key, label]) => (
                <button
                  type="button"
                  key={key}
                  className={section === key ? 'active' : ''}
                  onClick={() => setSection(key)}
                >
                  {label}
                </button>
              ))}
            </nav>

            {section === 'signal' && (
              <div className="order-log-section">
                <section className="live-console-block">
                  <div className="live-block-head">
                    <h3>{t('策略触发依据与计划价位', 'Strategy trigger & plan')}</h3>
                    <span>{detail.strategyId}</span>
                  </div>
                  <p className="live-reasoning">{detail.strategyContext?.reasoning ?? detail.rejectReason ?? '—'}</p>
                  <div className="order-log-kv-grid">
                    <div><small>{t('触发 K 线开盘', 'Bar open')}</small><b>{fmtTime(detail.closedBarTimeMs, locale)}</b></div>
                    <div><small>{t('触发 K 线收盘', 'Bar close')}</small><b>{fmtTime(detail.barCloseTimeMs, locale)}</b></div>
                    <div><small>{t('计划入场', 'Planned entry')}</small><b>{fmtNum(detail.plannedEntry, 6)}</b></div>
                    <div><small>{t('初始止损', 'Initial stop')}</small><b>{fmtNum(detail.plannedStop, 6)}</b></div>
                    <div><small>{t('参考 TP1', 'Ref TP1')}</small><b>{fmtNum(detail.strategyContext?.plan.tp1, 6)}</b></div>
                    <div><small>{t('止盈模式', 'TP mode')}</small><b>{detail.strategyContext?.plan.tpMode ?? '—'}</b></div>
                  </div>
                  {detail.strategyContext?.triggerBar && (
                    <>
                      <h4>{t('触发 K 线实值（OHLCV & 实体/影线）', 'Trigger candle OHLCV')}</h4>
                      <div className="order-log-kv-grid">
                        <div><small>O / H / L / C</small><b>{`${detail.strategyContext.triggerBar.open} / ${detail.strategyContext.triggerBar.high} / ${detail.strategyContext.triggerBar.low} / ${detail.strategyContext.triggerBar.close}`}</b></div>
                        <div><small>{t('成交量', 'Volume')}</small><b>{fmtNum(detail.strategyContext.triggerBar.volume, 2)}</b></div>
                        <div><small>{t('主动买占比', 'Taker buy share')}</small><b>{detail.strategyContext.triggerBar.takerBuyShare !== null ? `${(detail.strategyContext.triggerBar.takerBuyShare * 100).toFixed(1)}%` : '—'}</b></div>
                        <div><small>{t('实体 / 上影 / 下影', 'Body / Upper / Lower')}</small><b>{`${(detail.strategyContext.triggerBar.bodyRatio * 100).toFixed(0)}% / ${(detail.strategyContext.triggerBar.upperWickRatio * 100).toFixed(0)}% / ${(detail.strategyContext.triggerBar.lowerWickRatio * 100).toFixed(0)}%`}</b></div>
                      </div>
                    </>
                  )}
                  <h4>{t('策略原生指标快照', 'Native strategy indicators')}</h4>
                  <dl className="live-kv order-log-dl">
                    {kvEntries(detail.strategyContext?.indicators).map(([k, v]) => (
                      <div key={k}><dt>{k}</dt><dd>{v}</dd></div>
                    ))}
                  </dl>
                </section>

                <section className="live-console-block">
                  <div className="live-block-head"><h3>{t('市场微结构与分型背景', 'Market microstructure & archetype')}</h3></div>
                  <div className="order-log-kv-grid">
                    <div><small>{t('标记价 Mark', 'Mark price')}</small><b>{fmtNum(detail.marketEnv?.markPrice, 6)}</b></div>
                    <div><small>{t('盘口 Bid / Ask', 'Bid / Ask')}</small><b>{`${fmtNum(detail.marketEnv?.bestBid, 6)} / ${fmtNum(detail.marketEnv?.bestAsk, 6)}`}</b></div>
                    <div><small>{t('盘口点差', 'Spread')}</small><b>{detail.marketEnv?.spreadBps !== null && detail.marketEnv?.spreadBps !== undefined ? `${detail.marketEnv.spreadBps} bps` : '—'}</b></div>
                    <div><small>{t('信号→标记偏移', 'Signal→Mark')}</small><b>{formatSlippageBps(detail.marketEnv?.signalToMarkBps)}</b></div>
                    <div><small>{t('资金费率 (8h)', 'Funding (8h)')}</small><b>{detail.marketEnv?.fundingBps !== null && detail.marketEnv?.fundingBps !== undefined ? `${detail.marketEnv.fundingBps} bps` : '—'}</b></div>
                    <div><small>{t('币种分型', 'Archetype')}</small><b>{detail.marketEnv?.archetype?.labelZh ?? detail.coinArchetype ?? '—'}</b></div>
                  </div>
                </section>

                {detail.strategyContext && (detail.strategyContext.roundCandidates.length > 0 || detail.strategyContext.symbolStrategyAudits.length > 0) && (
                  <section className="live-console-block">
                    <div className="live-block-head"><h3>{t('同轮多策略评估与槽位竞争现场', 'Same-bar strategy audits & slot competition')}</h3></div>
                    {detail.strategyContext.symbolStrategyAudits.length > 0 && (
                      <div className="order-log-chip-row">
                        {detail.strategyContext.symbolStrategyAudits.map((a, idx) => (
                          <span key={`${a.strategyId}-${idx}`} className={`live-chip ${a.status === 'SIGNAL' ? 'ok' : ''}`}>
                            {a.code}: {a.status}{a.detail ? ` (${a.detail})` : ''}
                          </span>
                        ))}
                      </div>
                    )}
                    {detail.strategyContext.roundCandidates.length > 0 && (
                      <div className="live-table-wrap">
                        <table className="live-table">
                          <thead>
                            <tr><th>#</th><th>{t('标的', 'Symbol')}</th><th>{t('策略', 'Strategy')}</th><th>{t('方向', 'Side')}</th><th>{t('优先级', 'Priority')}</th><th>{t('风险权重', 'Weight')}</th></tr>
                          </thead>
                          <tbody>
                            {detail.strategyContext.roundCandidates.map((cand) => (
                              <tr key={`${cand.symbol}-${cand.strategyId}`} className={cand.symbol === detail.symbol ? 'order-log-highlight-row' : ''}>
                                <td>{cand.selectedRank}</td>
                                <td><b>{cand.symbol}</b></td>
                                <td>{cand.strategyCode}</td>
                                <td className={cand.direction === 'LONG' ? 'positive' : 'negative'}>{cand.direction}</td>
                                <td>{cand.priority}</td>
                                <td>{cand.riskWeight}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </section>
                )}
              </div>
            )}

            {section === 'params' && (
              <div className="order-log-section">
                <section className="live-console-block">
                  <div className="live-block-head"><h3>{t('代码与配置指纹', 'Build & config fingerprint')}</h3></div>
                  <dl className="live-kv order-log-dl">
                    <div><dt>Git Commit</dt><dd>{detail.paramsSnapshot?.buildVersion.gitCommitSha ?? '—'} ({detail.paramsSnapshot?.buildVersion.gitBranch ?? '—'})</dd></div>
                    <div><dt>Config</dt><dd>{detail.paramsSnapshot?.buildVersion.configFileName ?? '—'} · {detail.paramsSnapshot?.buildVersion.configVersion ?? '—'} · sha:{detail.paramsSnapshot?.buildVersion.configSha256 ?? '—'}</dd></div>
                    <div><dt>Node / Schema</dt><dd>{detail.paramsSnapshot?.buildVersion.nodeVersion ?? '—'} · DB v{detail.paramsSnapshot?.buildVersion.dbSchemaVersion ?? '—'}</dd></div>
                    <div><dt>{t('路由与预设', 'Routing / Preset')}</dt><dd>{detail.paramsSnapshot?.preset ?? '—'} · {detail.paramsSnapshot?.routingMode ?? '—'}</dd></div>
                    <div><dt>{t('风险权重 / 优先级', 'Weight / Priority')}</dt><dd>{detail.paramsSnapshot?.strategyBudget ? `${detail.paramsSnapshot.strategyBudget.riskWeight} / P${detail.paramsSnapshot.strategyBudget.priority}` : '—'}</dd></div>
                  </dl>
                </section>

                <section className="live-console-block">
                  <div className="live-block-head">
                    <h3>{t('下单时有效策略参数（含与当前配置自动 Diff）', 'Effective strategy params (diff vs current)')}</h3>
                  </div>
                  <div className="live-table-wrap">
                    <table className="live-table">
                      <thead>
                        <tr><th>{t('参数名', 'Param')}</th><th>{t('下单时实值', 'At order time')}</th><th>{t('当前运行值', 'Current live')}</th><th>{t('对比', 'Diff')}</th></tr>
                      </thead>
                      <tbody>
                        {kvEntries(detail.paramsSnapshot?.effectiveStrategyParams).map(([key, val]) => {
                          const curRaw = currentParams ? currentParams[key] : undefined;
                          const curVal = curRaw === undefined ? '—' : typeof curRaw === 'object' ? JSON.stringify(curRaw) : String(curRaw);
                          const changed = currentParams !== null && curRaw !== undefined && curVal !== val;
                          return (
                            <tr key={key} className={changed ? 'warn-row' : ''}>
                              <td><code>{key}</code></td>
                              <td><b>{val}</b></td>
                              <td>{curVal}</td>
                              <td>{changed ? <span className="live-chip warn">{t('已变更', 'Changed')}</span> : <span className="live-chip ok">{t('一致', 'Same')}</span>}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </section>

                {detail.paramsSnapshot?.exchangeFilters && (
                  <section className="live-console-block">
                    <div className="live-block-head"><h3>{t('交易所合约精度过滤器快照', 'Exchange symbol filters snapshot')}</h3></div>
                    <div className="order-log-kv-grid">
                      <div><small>tickSize</small><b>{detail.paramsSnapshot.exchangeFilters.tickSize}</b></div>
                      <div><small>stepSize</small><b>{detail.paramsSnapshot.exchangeFilters.stepSize}</b></div>
                      <div><small>minQty</small><b>{detail.paramsSnapshot.exchangeFilters.minQty}</b></div>
                      <div><small>minNotional</small><b>{detail.paramsSnapshot.exchangeFilters.minNotional}</b></div>
                      <div><small>price / qty prec</small><b>{detail.paramsSnapshot.exchangeFilters.pricePrecision} / {detail.paramsSnapshot.exchangeFilters.quantityPrecision}</b></div>
                      <div><small>status</small><b>{detail.paramsSnapshot.exchangeFilters.status}</b></div>
                    </div>
                  </section>
                )}
              </div>
            )}

            {section === 'risk' && (
              <div className="order-log-section">
                <section className="live-console-block">
                  <div className="live-block-head"><h3>{t('逐道风控门禁实值检查清单', 'Per-gate verification checklist')}</h3></div>
                  {detail.paramsSnapshot?.gateChecks?.length ? (
                    <div className="live-table-wrap">
                      <table className="live-table">
                        <thead>
                          <tr><th>{t('结果', 'Pass')}</th><th>{t('门禁项', 'Gate')}</th><th>{t('当时实值', 'Actual')}</th><th>{t('限制阈值', 'Limit')}</th></tr>
                        </thead>
                        <tbody>
                          {detail.paramsSnapshot.gateChecks.map((chk, idx) => (
                            <tr key={`${chk.gate}-${idx}`} className={!chk.passed ? 'warn-row' : ''}>
                              <td>{chk.passed ? <CheckCircle2 size={14} className="positive" /> : <XCircle size={14} className="negative" />}</td>
                              <td><code>{chk.gate}</code></td>
                              <td>{typeof chk.actual === 'object' ? JSON.stringify(chk.actual) : String(chk.actual ?? '—')}</td>
                              <td>{typeof chk.limit === 'object' ? JSON.stringify(chk.limit) : String(chk.limit ?? '—')}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <p className="live-empty">{t('无逐道门禁明细。', 'No per-gate checks recorded.')}</p>
                  )}
                </section>

                <section className="live-console-block">
                  <div className="live-block-head"><h3>{t('权益口径与算仓公式推导', 'Equity & sizing derivation')}</h3></div>
                  {detail.paramsSnapshot?.riskAndEquity && (
                    <div className="order-log-kv-grid">
                      <div><small>{t('权益来源 / 原始权益', 'Source / Raw equity')}</small><b>{detail.paramsSnapshot.riskAndEquity.equitySource} · {fmtNum(detail.paramsSnapshot.riskAndEquity.rawExchangeEquityUsd, 2)} U</b></div>
                      <div><small>{t('预算上限 / 算仓权益', 'Cap / Sizing equity')}</small><b>{fmtNum(detail.paramsSnapshot.riskAndEquity.equityCapUsd, 2)} / {fmtNum(detail.paramsSnapshot.riskAndEquity.sizingEquityUsd, 2)} U</b></div>
                      <div><small>{t('基础风险 / 有效风险', 'Base / Effective risk')}</small><b>{(detail.paramsSnapshot.riskAndEquity.riskPerTradePct * 100).toFixed(2)}% → {(detail.paramsSnapshot.riskAndEquity.effectiveRiskPct * 100).toFixed(2)}%</b></div>
                      <div><small>{t('最大敞口 / 并发 / 同向', 'Max notional / Slots / Same-dir')}</small><b>{(detail.paramsSnapshot.riskAndEquity.maxNotionalPct * 100).toFixed(0)}% / {detail.paramsSnapshot.riskAndEquity.maxConcurrentPositions} / {detail.paramsSnapshot.riskAndEquity.maxSameDirectionPositions ?? '—'}</b></div>
                    </div>
                  )}
                  <pre className="live-json">{pretty(detail.paramsSnapshot?.sizing)}</pre>
                </section>
              </div>
            )}

            {section === 'execution' && (
              <div className="order-log-section">
                <section className="live-console-block">
                  <div className="live-block-head"><h3>{t('执行滑点与耗时分解', 'Slippage & latency breakdown')}</h3></div>
                  <div className="order-log-kv-grid">
                    <div><small>{t('执行状态', 'Exec status')}</small><b>{detail.execStatus ?? '—'}</b></div>
                    <div><small>{t('信号价 → 成交均价', 'Signal → Fill')}</small><b>{fmtNum(detail.plannedEntry, 6)} → {fmtNum(detail.avgEntryPrice, 6)}</b></div>
                    <div><small>{t('相对信号滑点', 'Slippage vs signal')}</small><b className={(detail.slippageVsSignalBps ?? 0) < -15 ? 'negative' : ''}>{formatSlippageBps(detail.slippageVsSignalBps)}</b></div>
                    <div><small>{t('相对盘口滑点', 'Slippage vs mark')}</small><b className={(detail.slippageVsMarkBps ?? 0) < -15 ? 'negative' : ''}>{formatSlippageBps(detail.slippageVsMarkBps)}</b></div>
                    <div><small>{t('收线 → 下单延迟', 'BarClose → Submit')}</small><b>{detail.barCloseToSubmitMs !== null ? `${detail.barCloseToSubmitMs} ms` : '—'}</b></div>
                    <div><small>{t('裸奔保护耗时', 'Naked protection ms')}</small><b className={(detail.nakedMs ?? 0) > 2000 ? 'negative' : ''}>{detail.nakedMs !== null ? `${detail.nakedMs} ms` : '—'}</b></div>
                    <div><small>{t('止损挂单尝试次数', 'SL attempts')}</small><b>{detail.executionSummary?.stopLossAttempts ?? '—'}</b></div>
                    <div><small>{t('成交率', 'Fill ratio')}</small><b>{detail.executionSummary?.fillRatio !== null && detail.executionSummary?.fillRatio !== undefined ? `${(detail.executionSummary.fillRatio * 100).toFixed(1)}%` : '—'}</b></div>
                  </div>
                  {detail.executionSummary?.errors?.length ? (
                    <ul className="live-issues">
                      {detail.executionSummary.errors.map((err, i) => (
                        <li key={i} className="bad"><b>ERROR</b><span>{err}</span></li>
                      ))}
                    </ul>
                  ) : null}
                  {detail.executionSummary?.closed && (
                    <div className="order-log-closed-box">
                      <h4>{t('平仓结算回填', 'Closed settlement')}</h4>
                      <div className="order-log-kv-grid">
                        <div><small>{t('退出原因', 'Exit reason')}</small><b>{detail.executionSummary.closed.exitReason}</b></div>
                        <div><small>{t('平仓价', 'Exit price')}</small><b>{fmtNum(detail.executionSummary.closed.exitPrice, 6)}</b></div>
                        <div><small>{t('持仓时长', 'Hold duration')}</small><b>{(detail.executionSummary.closed.holdDurationMs / 3_600_000).toFixed(2)} h</b></div>
                        <div><small>{t('净盈亏 / 净 bps', 'Net PnL / bps')}</small><b className={detail.executionSummary.closed.realizedPnlUsd >= 0 ? 'positive' : 'negative'}>{detail.executionSummary.closed.realizedPnlUsd.toFixed(4)} U ({detail.executionSummary.closed.netPnlBps.toFixed(1)} bps)</b></div>
                        <div><small>{t('手续费 / 来源', 'Fee / Source')}</small><b>{detail.executionSummary.closed.realizedFeeUsd.toFixed(4)} U ({detail.executionSummary.closed.feeSource})</b></div>
                        <div><small>{t('资金费 / 来源', 'Funding / Source')}</small><b>{detail.executionSummary.closed.realizedFundingUsd.toFixed(4)} U ({detail.executionSummary.closed.fundingSource})</b></div>
                      </div>
                    </div>
                  )}
                </section>

                <section className="live-console-block">
                  <div className="live-block-head"><h3>{t('意图与交易所子单全表', 'Intent & broker orders')}</h3></div>
                  {detail.intent ? (
                    <div className="live-table-wrap">
                      <table className="live-table">
                        <thead>
                          <tr><th>{t('角色', 'Role')}</th><th>clientOrderId</th><th>{t('类型', 'Type')}</th><th>{t('状态', 'Status')}</th><th>{t('成交/委托', 'Fill/Qty')}</th><th>{t('触发/均价', 'Stop/Avg')}</th><th>{t('时间', 'Updated')}</th></tr>
                        </thead>
                        <tbody>
                          {detail.intent.orders.map((order) => (
                            <tr key={order.id}>
                              <td><b>{order.role}</b></td>
                              <td><code>{order.clientOrderId}</code></td>
                              <td>{order.orderType}</td>
                              <td>{order.status}</td>
                              <td>{order.filledQty}/{order.qty}</td>
                              <td>{order.stopPrice || order.avgFillPrice || order.price || '—'}</td>
                              <td>{fmtTime(order.updatedAtMs, locale)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <p className="live-empty">{t('本记录未创建交易意图（风控拦截或 AI 观望）。', 'No trade intent was created.')}</p>
                  )}
                </section>
              </div>
            )}

            {section === 'env' && (
              <div className="order-log-section">
                <section className="live-console-block">
                  <div className="live-block-head"><h3>{t('运行环境与数据管道遥测', 'Runtime environment & pipeline telemetry')}</h3></div>
                  <div className="order-log-kv-grid">
                    <div><small>{t('模式 / 域名', 'Mode / Host')}</small><b>{detail.runtimeEnv?.mode ?? '—'} · {detail.runtimeEnv?.baseUrlHost ?? '—'}</b></div>
                    <div><small>{t('入场模式 / 止损基准', 'Entry / Working type')}</small><b>{detail.runtimeEnv?.entryMode ?? '—'} · {detail.runtimeEnv?.workingType ?? '—'}</b></div>
                    <div><small>{t('交易所时钟偏移', 'Clock offset')}</small><b className={Math.abs(clock?.exchangeClockOffsetMs ?? 0) > 1500 ? 'negative' : ''}>{clock?.exchangeClockOffsetMs !== null && clock?.exchangeClockOffsetMs !== undefined ? `${clock.exchangeClockOffsetMs} ms` : '—'}</b></div>
                    <div><small>{t('行情 / 对账健康', 'Feed / Reconcile')}</small><b>{pipeline?.feedStatus ?? '—'} · {pipeline?.reconcileStatus ?? '—'}</b></div>
                    <div><small>{t('WS 模式 / 帧龄', 'WS mode / Frame age')}</small><b>{pipeline?.wsMode ?? '—'} · {pipeline?.wsLastFrameAgeMs !== null && pipeline?.wsLastFrameAgeMs !== undefined ? `${pipeline.wsLastFrameAgeMs} ms` : '—'}</b></div>
                    <div><small>{t('4h 缓存命中', '4h cache hit')}</small><b>{pipeline?.used4hCache === null || pipeline?.used4hCache === undefined ? '—' : pipeline.used4hCache ? t('命中缓存', 'Cache hit') : t('实时拉取', 'Fresh fetch')}</b></div>
                    <div><small>{t('1h / 4h K线数', '1h / 4h bars')}</small><b>{pipeline ? `${pipeline.kline1hCount} / ${pipeline.kline4hCount}` : '—'}</b></div>
                    <div><small>{t('进程 PID / 内存 / 运行时长', 'PID / RSS / Uptime')}</small><b>{detail.runtimeEnv?.process ? `${detail.runtimeEnv.process.pid} · ${detail.runtimeEnv.process.rssMb}MB · ${detail.runtimeEnv.process.uptimeSec}s` : '—'}</b></div>
                  </div>
                  {detail.replayMeta.available && (
                    <div className="order-log-replay-meta">
                      <h4>{t('确定性复现黑匣子摘要', 'Deterministic replay blackbox digest')}</h4>
                      <pre className="live-json">{pretty(detail.replayMeta.digest)}</pre>
                    </div>
                  )}
                </section>
              </div>
            )}

            {section === 'timeline' && (
              <div className="order-log-section">
                <section className="live-console-block">
                  <div className="live-block-head">
                    <h3>{t('全生命周期事件时间线（含持仓期移动止损 / 减仓 / 平仓）', 'Full lifecycle timeline (unbroken)')}</h3>
                    <button type="button" className="live-copy" onClick={() => setShowRawJson((v) => !v)}>
                      <FileCode2 size={13} /> {showRawJson ? t('隐藏原始 JSON', 'Hide raw JSON') : t('查看原始 JSON', 'Show raw JSON')}
                    </button>
                  </div>
                  {detail.timeline.length === 0 ? (
                    <p className="live-empty">{t('暂无关联事件。', 'No lifecycle events recorded.')}</p>
                  ) : (
                    <ol className="live-timeline">
                      {detail.timeline.map((event) => (
                        <li key={event.id}>
                          <time>{fmtTime(event.atMs, locale)}</time>
                          <b>{event.kind}<small>{event.intentId ? `intent#${event.intentId}` : ''}</small></b>
                          {event.detail !== null && <span>{pretty(event.detail)}</span>}
                        </li>
                      ))}
                    </ol>
                  )}
                  {showRawJson && (
                    <div className="order-log-raw-box">
                      <div className="decision-section-head">
                        <h4>{t('完整脱敏日志对象', 'Full sanitized order log JSON')}</h4>
                        <button type="button" className="live-copy" onClick={() => void copyText('raw', pretty(detail))}>
                          <ClipboardCopy size={13} /> {copied === 'raw' ? t('已复制', 'Copied') : t('复制 JSON', 'Copy JSON')}
                        </button>
                      </div>
                      <pre className="live-json tall">{pretty(detail)}</pre>
                    </div>
                  )}
                </section>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
