"use client";

import { useEffect, useState } from 'react';
import { ClipboardCopy, X } from 'lucide-react';

import { useLanguage } from '@/lib/language';
import { translateDecisionHeadline, translateTpMode } from '@/lib/live-cockpit';
import type { LiveEngineClient } from '@/lib/live-engine-client';
import type { DecisionDetail } from '@/lib/live-engine-types';

type Translator = (zh: string, en: string) => string;

interface DonchianSnapshot {
  upper: number | null;
  lower: number | null;
  atr14: number | null;
  htfDirection: string | null;
  barsUsed: number | null;
}

function pretty(value: unknown): string {
  if (value === null || value === undefined) return '—';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function timeText(ms: number, locale: string): string {
  return new Date(ms).toLocaleString(locale, { hour12: false });
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function donchianSnapshot(value: unknown): DonchianSnapshot | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const trend = (value as Record<string, unknown>).donchianTrend;
  if (trend === null || typeof trend !== 'object' || Array.isArray(trend)) return null;
  const item = trend as Record<string, unknown>;
  return {
    upper: finiteNumber(item.upper),
    lower: finiteNumber(item.lower),
    atr14: finiteNumber(item.atr14),
    htfDirection: typeof item.htfDirection === 'string' ? item.htfDirection : null,
    barsUsed: finiteNumber(item.barsUsed),
  };
}

function sourceLabel(modelId: string, t: Translator): string {
  if (modelId === 'strategy:chan_trend_c1_4h') return t('4h 缠论装甲趋势 C1 内核', '4h Chan-armored C1 kernel');
  if (modelId === 'strategy:donchian_trend_4h') return t('4h 趋势策略内核', '4h trend strategy kernel');
  if (modelId.startsWith('strategy:')) return t(`策略内核 · ${modelId.slice(9)}`, `Strategy kernel · ${modelId.slice(9)}`);
  if (modelId.startsWith('gray-zone:')) {
    const outcome = modelId.slice(10);
    if (outcome === 'pass') return t('灰区检查通过', 'Gray-zone check passed');
    if (outcome === 'veto') return t('灰区否决', 'Gray-zone veto');
    if (outcome === 'fallback') return t('灰区降级', 'Gray-zone fallback');
    return t(`灰区风控 · ${outcome}`, `Gray-zone · ${outcome}`);
  }
  if (modelId.includes('gray-zone')) return t('灰区离散风控', 'Gray-zone risk control');
  return modelId || '—';
}

function takeProfitModeLabel(value: string | null, t: Translator): string {
  if (value === 'TRAILING_ONLY' || value === 'TP1_FULL' || value === 'SPLIT_50_50') {
    const mode = translateTpMode(value, t);
    return `${mode.title}（${mode.hint}）`;
  }
  return value ?? '—';
}

function eventMeta(kind: string, t: Translator): { label: string; tone: string } {
  if (kind === 'TRAILING_STOP_UPDATED') return { label: t('移动止损收紧', 'Trailing stop tightened'), tone: 'trailing' };
  if (kind === 'PARTIAL_TRIM_EXECUTED') return { label: t('3R 笔背驰半仓锁利', '3R divergence 50% trim'), tone: 'trailing' };
  if (kind === 'PARTIAL_TRIM_FALLBACK_TIGHTEN') return { label: t('3R 小额降级紧收止损', '3R small-size tighten fallback'), tone: 'gray-zone' };
  if (kind === 'DONCHIAN_HALF_EXIT') return { label: t('多头半通道离场', 'Long half-channel exit'), tone: 'trailing' };
  if (kind === 'GRAY_ZONE_CHECKED') return { label: t('灰区检查', 'Gray-zone check'), tone: 'gray-zone' };
  return { label: kind, tone: '' };
}

export default function DecisionDetailDrawer({
  decisionId,
  client,
  onClose,
}: {
  decisionId: number | null;
  client: LiveEngineClient;
  onClose: () => void;
}) {
  const { t, locale } = useLanguage();
  const [detail, setDetail] = useState<DecisionDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState('');

  useEffect(() => {
    if (decisionId === null) {
      setDetail(null);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void client
      .fetchDecision(decisionId, controller.signal)
      .then((value) => setDetail(value))
      .catch((caught) => {
        if (!controller.signal.aborted) setError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [client, decisionId]);

  if (decisionId === null) return null;
  const donchian = donchianSnapshot(detail?.inputSnapshot);
  const htfLabel = donchian?.htfDirection === 'long'
    ? t('多', 'Long')
    : donchian?.htfDirection === 'short'
      ? t('空', 'Short')
      : t('中性', 'Neutral');

  async function copy(label: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
      window.setTimeout(() => setCopied(''), 1600);
    } catch {
      setCopied('');
    }
  }

  return (
    <div className="live-drawer-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="live-drawer decision-drawer" role="dialog" aria-modal="true" aria-labelledby="decision-title">
        <header className="live-drawer-head">
          <div>
            <span className="eyebrow">{t('AI 决策审计', 'AI decision audit')}</span>
            <h2 id="decision-title">{detail ? `${detail.symbol} · ${detail.timeframe} · #${detail.id}` : t('加载决策…', 'Loading decision…')}</h2>
            {detail?.traceId && <code className="live-trace">{detail.traceId}</code>}
          </div>
          <button type="button" className="live-icon-button" onClick={onClose} aria-label={t('关闭', 'Close')}><X size={18} /></button>
        </header>

        {loading && <p className="live-empty">{t('正在读取决策详情…', 'Loading decision detail…')}</p>}
        {error && <p className="live-error">{error}</p>}
        {detail && (
          <div className="decision-detail-grid">
            {donchian && (
              <section className="donchian-summary" aria-label={t('4h 趋势信号摘要', '4h trend signal summary')}>
                <div className="decision-section-head">
                  <h3>{t('4h 趋势信号摘要', '4h trend signal summary')}</h3>
                  <span className="live-chip ok">Donchian</span>
                </div>
                <div className="donchian-summary-grid">
                  <div><small>{t('上轨', 'Upper band')}</small><b>{donchian.upper?.toFixed(4) ?? '—'}</b></div>
                  <div><small>{t('下轨', 'Lower band')}</small><b>{donchian.lower?.toFixed(4) ?? '—'}</b></div>
                  <div><small>ATR14</small><b>{donchian.atr14?.toFixed(4) ?? '—'}</b></div>
                  <div><small>{t('1d HTF 方向', '1d HTF direction')}</small><b>{htfLabel}</b></div>
                  <div><small>{t('使用 K 线数', 'Bars used')}</small><b>{donchian.barsUsed?.toLocaleString(locale) ?? '—'}</b></div>
                </div>
              </section>
            )}
            <section>
              <h3>{t('结论', 'Verdict')}</h3>
              <dl className="live-kv">
                <div><dt>{t('AI 动作', 'AI action')}</dt><dd>{detail.aiAction} ({detail.aiConfidence ?? '—'})</dd></div>
                <div><dt>{t('门禁', 'Gate')}</dt><dd>{detail ? `${translateDecisionHeadline(detail, t).title} (${detail.finalGateStatus})` : '—'}</dd></div>
                <div><dt>{t('止盈模式', 'Take-profit mode')}</dt><dd>{takeProfitModeLabel(detail.aiTpMode, t)}</dd></div>
                <div><dt>{t('仓位倍率', 'Size multiplier')}</dt><dd>{detail.aiSizeMultiplier === null ? '—' : `${detail.aiSizeMultiplier.toFixed(2)}×`}</dd></div>
                <div><dt>{t('AI / 策略来源', 'AI / strategy source')}</dt><dd>{sourceLabel(detail.modelId, t)}<small className="decision-source-id">{detail.modelId}</small></dd></div>
                <div><dt>{t('拒绝原因', 'Reason')}</dt><dd>{detail.rejectReason ?? '—'}</dd></div>
                <div><dt>{t('耗时', 'Latency')}</dt><dd>{detail.latencyMs}ms</dd></div>
                <div><dt>{t('Token', 'Tokens')}</dt><dd>{detail.promptTokens ?? '—'} / {detail.completionTokens ?? '—'}</dd></div>
                <div><dt>{t('K 线', 'Bar')}</dt><dd>{timeText(detail.closedBarTimeMs, locale)}</dd></div>
                <div><dt>{t('结算', 'Settlement')}</dt><dd>{detail.labelSource ?? '—'} {detail.netPnlBps === null ? '' : `${detail.netPnlBps.toFixed(1)}bps`}</dd></div>
              </dl>
              <h3>{t('推理理由', 'Reasoning')}</h3>
              <p className="live-reasoning">{detail.aiReasoning ?? '—'}</p>
              {detail.aiRiskFlags.length > 0 && (
                <div className="live-flags">{detail.aiRiskFlags.map((flag) => <span key={flag}>{flag}</span>)}</div>
              )}
            </section>

            <section>
              <h3>{t('风控与执行', 'Risk & execution')}</h3>
              <pre className="live-json">{pretty(detail.audit?.sizing)}</pre>
              <pre className="live-json">{pretty(detail.audit?.gate)}</pre>
              <pre className="live-json">{pretty(detail.audit?.execution)}</pre>
              {detail.audit?.aiFailureCode && <p className="live-error">{t('AI 失败码', 'AI failure')}: {detail.audit.aiFailureCode}</p>}
              {detail.audit?.counterfactualOutcome && <p>{t('反事实结果', 'Counterfactual')}: {detail.audit.counterfactualOutcome}</p>}
            </section>

            <section className="decision-input">
              <div className="decision-section-head">
                <h3>{t('输入快照', 'Input snapshot')}</h3>
                <button type="button" className="live-copy" onClick={() => void copy('input', pretty(detail.inputSnapshot))}>
                  <ClipboardCopy size={13} />{copied === 'input' ? t('已复制', 'Copied') : t('复制', 'Copy')}
                </button>
              </div>
              <pre className="live-json tall">{pretty(detail.inputSnapshot)}</pre>
            </section>

            <section className="decision-raw">
              <div className="decision-section-head">
                <h3>{t('模型原始输出', 'Raw model output')}</h3>
                <button type="button" className="live-copy" onClick={() => void copy('raw', detail.rawResponseText ?? '')}>
                  <ClipboardCopy size={13} />{copied === 'raw' ? t('已复制', 'Copied') : t('复制', 'Copy')}
                </button>
              </div>
              <pre className="live-json">{detail.rawResponseText ?? '—'}</pre>
            </section>

            <section className="decision-intents">
              <h3>{t('意图与订单', 'Intents & orders')}</h3>
              {detail.intents.length === 0 && <p className="live-empty">{t('未生成交易意图（AI 观望或被风控拒绝）。', 'No intent was created.')}</p>}
              {detail.intents.map((intent) => (
                <article key={intent.id} className="live-intent">
                  <div><b>#{intent.id} {intent.symbol} {intent.side}</b><span>{intent.state}</span></div>
                  <dl className="live-kv">
                    <div><dt>{t('计划入场', 'Planned entry')}</dt><dd>{intent.plannedEntry}</dd></div>
                    <div><dt>{t('成交', 'Filled')}</dt><dd>{intent.netFilledQty} @ {intent.avgEntryPrice ?? '—'}</dd></div>
                    <div><dt>{t('止损', 'Stop')}</dt><dd>{intent.plannedStop}</dd></div>
                    <div><dt>{t('净盈亏', 'Net PnL')}</dt><dd>{intent.realizedPnlUsd ?? '—'}</dd></div>
                  </dl>
                  <table className="live-mini-table">
                    <thead><tr><th>{t('角色', 'Role')}</th><th>{t('状态', 'Status')}</th><th>{t('数量', 'Qty')}</th><th>{t('价格', 'Price')}</th></tr></thead>
                    <tbody>
                      {intent.orders.map((order) => (
                        <tr key={order.id}>
                          <td>{order.role}</td><td>{order.status}</td><td>{order.filledQty}/{order.qty}</td><td>{order.stopPrice || order.price || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </article>
              ))}
            </section>

            <section className="decision-events">
              <h3>{t('事件时间线', 'Event timeline')}</h3>
              <ol className="live-timeline">
                {detail.events.map((event) => (
                  <li key={event.id} className={eventMeta(event.kind, t).tone}>
                    <time>{new Date(event.atMs).toLocaleTimeString(locale, { hour12: false })}</time>
                    <b>{eventMeta(event.kind, t).label}<small>{event.kind}</small></b>
                    {event.detail !== null && <span>{pretty(event.detail)}</span>}
                  </li>
                ))}
              </ol>
            </section>
          </div>
        )}
      </section>
    </div>
  );
}
