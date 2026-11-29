"use client";

import { useEffect, useState } from 'react';
import { ClipboardCopy, X } from 'lucide-react';

import { useLanguage } from '@/lib/language';
import type { LiveEngineClient } from '@/lib/live-engine-client';
import type { DecisionDetail } from '@/lib/live-engine-types';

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
            <section>
              <h3>{t('结论', 'Verdict')}</h3>
              <dl className="live-kv">
                <div><dt>{t('AI 动作', 'AI action')}</dt><dd>{detail.aiAction} ({detail.aiConfidence ?? '—'})</dd></div>
                <div><dt>{t('门禁', 'Gate')}</dt><dd>{detail.finalGateStatus}</dd></div>
                <div><dt>{t('拒绝原因', 'Reason')}</dt><dd>{detail.rejectReason ?? '—'}</dd></div>
                <div><dt>{t('模型', 'Model')}</dt><dd>{detail.modelId}</dd></div>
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
                  <li key={event.id}>
                    <time>{new Date(event.atMs).toLocaleTimeString(locale, { hour12: false })}</time>
                    <b>{event.kind}</b>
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