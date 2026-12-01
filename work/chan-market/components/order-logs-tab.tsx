"use client";

import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Crosshair, FileSearch, RefreshCw, Search } from 'lucide-react';

import { useLanguage } from '@/lib/language';
import { LiveEngineError, type LiveEngineClient } from '@/lib/live-engine-client';
import type {
  AnomalyFlagCodeView,
  OrderLogsListResponse,
  OrderLogSummaryView,
} from '@/lib/live-engine-types';
import { anomalyLabel, formatSlippageBps, stageLabel } from '@/lib/order-log-format';

const STRATEGY_FILTERS = ['ALL', 'C1', 'P1', 'C4', 'F1', 'DONCHIAN', 'FORECAST'] as const;
const STAGE_FILTERS = ['ALL', 'PROTECTED', 'CLOSED', 'REJECTED', 'VETOED', 'FAILED'] as const;
const ANOMALY_FILTERS: Array<'ALL' | 'ANY' | AnomalyFlagCodeView> = [
  'ALL',
  'ANY',
  'HIGH_SLIPPAGE',
  'SLOW_SUBMIT',
  'NAKED_DELAY',
  'SL_RETRY',
  'PARTIAL_FILL',
  'CLV_PROXY_USED',
  'CACHE_4H_STALE',
  'CLOCK_DRIFT',
  'QUICK_STOP_OUT',
  'EXEC_FAILED',
];
const WINDOW_FILTERS = [
  { key: '24h', ms: 24 * 3_600_000, zh: '24 小时', en: '24h' },
  { key: '7d', ms: 7 * 86_400_000, zh: '7 天', en: '7d' },
  { key: '30d', ms: 30 * 86_400_000, zh: '30 天', en: '30d' },
  { key: 'all', ms: 0, zh: '全部', en: 'All' },
] as const;

interface Props {
  client: LiveEngineClient;
  onSelectOrderLog: (id: number) => void;
  onJumpToChart?: (target: { symbol: string; timeframe: string; barTimeMs: number }) => void;
}

function fmtTime(ms: number | null | undefined, locale: string): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleString(locale, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function fmtPrice(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return value.toLocaleString('en-US', {
    minimumFractionDigits: value < 1 ? 4 : 2,
    maximumFractionDigits: value < 1 ? 6 : 2,
  });
}

function fmtSignedUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : value < 0 ? '-' : ''}${Math.abs(value).toFixed(2)} U`;
}

export default function OrderLogsTab({ client, onSelectOrderLog, onJumpToChart }: Props) {
  const { t, locale } = useLanguage();
  const [symbol, setSymbol] = useState('ALL');
  const [strategyId, setStrategyId] = useState<string>('ALL');
  const [stage, setStage] = useState<string>('ALL');
  const [anomaly, setAnomaly] = useState<string>('ALL');
  const [windowKey, setWindowKey] = useState<'24h' | '7d' | '30d' | 'all'>('30d');
  const [searchInput, setSearchInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');

  const [data, setData] = useState<OrderLogsListResponse | null>(null);
  const [items, setItems] = useState<OrderLogSummaryView[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);

  const buildQuery = useCallback(
    (beforeId?: number) => {
      const win = WINDOW_FILTERS.find((item) => item.key === windowKey);
      const fromMs = win && win.ms > 0 ? Date.now() - win.ms : undefined;
      return {
        limit: 30,
        beforeId,
        symbol: symbol === 'ALL' ? undefined : symbol,
        strategyId: strategyId === 'ALL' ? undefined : strategyId,
        stage: stage === 'ALL' ? undefined : stage,
        anomaly: anomaly === 'ALL' ? undefined : anomaly,
        fromMs,
        q: appliedQuery.trim() || undefined,
      };
    },
    [anomaly, appliedQuery, stage, strategyId, symbol, windowKey],
  );

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setUnsupported(false);
    void client
      .fetchOrderLogs(buildQuery(), controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setData(res);
        setItems(res.items);
      })
      .catch((caught) => {
        if (controller.signal.aborted) return;
        if (caught instanceof LiveEngineError && caught.status === 404) {
          setUnsupported(true);
          setData(null);
          setItems([]);
        } else {
          setError(caught instanceof Error ? caught.message : String(caught));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [buildQuery, client, refreshTick]);

  async function loadMore() {
    if (!data?.nextBeforeId || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await client.fetchOrderLogs(buildQuery(data.nextBeforeId));
      setData((prev) => (prev ? { ...res, stats: prev.stats } : res));
      setItems((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...res.items.filter((item) => !seen.has(item.id))];
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoadingMore(false);
    }
  }

  const stats = data?.stats;
  const availableSymbols = data?.availableSymbols ?? [];

  return (
    <div className="live-console-body order-logs-tab">
      <section className="live-console-block">
        <div className="review-toolbar">
          <div>
            <h3>
              <FileSearch size={15} /> {t('策略下单与全链路回溯日志', 'Order & strategy forensic logs')}
            </h3>
            <p>
              {t(
                '记录每笔下单/拒绝时的策略信号、有效参数、风控算仓、运行环境与滑点诊断，用于策略回溯与 Bug 定位。',
                'Captures strategy signals, effective parameters, risk sizing, runtime telemetry, and slippage diagnostics for every order.',
              )}
              {data?.source === 'db-snapshot' && (
                <span className="live-chip warn order-log-offline-pill">
                  {t('离线只读快照', 'Offline SQLite snapshot')}
                </span>
              )}
            </p>
          </div>
          <div className="review-controls">
            <div className="review-window-switch" role="group" aria-label={t('日志时间窗', 'Log window')}>
              {WINDOW_FILTERS.map((win) => (
                <button
                  type="button"
                  key={win.key}
                  className={windowKey === win.key ? 'active' : ''}
                  onClick={() => setWindowKey(win.key)}
                >
                  {t(win.zh, win.en)}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="live-action"
              disabled={loading}
              onClick={() => setRefreshTick((v) => v + 1)}
            >
              <RefreshCw size={14} className={loading ? 'spin' : ''} />
              {t('刷新', 'Refresh')}
            </button>
          </div>
        </div>

        <div className="order-logs-filters">
          <label>
            <span>{t('标的', 'Symbol')}</span>
            <select value={symbol} onChange={(e) => setSymbol(e.target.value)}>
              <option value="ALL">{t('全部标的', 'All symbols')} ({availableSymbols.length})</option>
              {availableSymbols.map((sym) => (
                <option key={sym} value={sym}>{sym}</option>
              ))}
            </select>
          </label>
          <label>
            <span>{t('策略', 'Strategy')}</span>
            <select value={strategyId} onChange={(e) => setStrategyId(e.target.value)}>
              {STRATEGY_FILTERS.map((item) => (
                <option key={item} value={item}>{item === 'ALL' ? t('全部策略', 'All') : item}</option>
              ))}
            </select>
          </label>
          <label>
            <span>{t('阶段', 'Stage')}</span>
            <select value={stage} onChange={(e) => setStage(e.target.value)}>
              {STAGE_FILTERS.map((item) => (
                <option key={item} value={item}>
                  {item === 'ALL' ? t('全部阶段', 'All') : stageLabel(item, t).title}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>{t('异常诊断', 'Anomaly')}</span>
            <select value={anomaly} onChange={(e) => setAnomaly(e.target.value)}>
              {ANOMALY_FILTERS.map((item) => (
                <option key={item} value={item}>
                  {item === 'ALL'
                    ? t('全部记录', 'All logs')
                    : item === 'ANY'
                      ? t('仅看带异常标签', 'Anomalies only')
                      : anomalyLabel(item, t).title}
                </option>
              ))}
            </select>
          </label>
          <form
            className="order-logs-search"
            onSubmit={(e) => {
              e.preventDefault();
              setAppliedQuery(searchInput);
            }}
          >
            <Search size={13} />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder={t('搜 #ID / traceId / clientOrderId / 拒绝原因', 'Search #id / traceId / clientOrderId')}
            />
            {appliedQuery && (
              <button
                type="button"
                className="live-link"
                onClick={() => {
                  setSearchInput('');
                  setAppliedQuery('');
                }}
              >
                {t('清空', 'Clear')}
              </button>
            )}
          </form>
        </div>

        {stats && (
          <div className="order-logs-kpis">
            <div>
              <small>{t('匹配记录', 'Matched logs')}</small>
              <b>{stats.total}</b>
              <span>
                {t('持仓', 'Open')} {stats.protectedCount} · {t('平仓', 'Closed')} {stats.closedCount} ·{' '}
                {t('拒绝', 'Rej')} {stats.rejectedCount} · {t('失败', 'Fail')} {stats.failedCount}
              </span>
            </div>
            <div>
              <small>{t('平均信号滑点', 'Avg signal slippage')}</small>
              <b className={(stats.avgSlippageVsSignalBps ?? 0) < -10 ? 'negative' : ''}>
                {formatSlippageBps(stats.avgSlippageVsSignalBps)}
              </b>
              <span>{t('负值 = 不利滑点', 'Negative = unfavorable')}</span>
            </div>
            <div>
              <small>{t('P95 收线→下单延迟', 'P95 close→submit')}</small>
              <b className={(stats.p95BarCloseToSubmitMs ?? 0) > 15_000 ? 'negative' : ''}>
                {stats.p95BarCloseToSubmitMs !== null ? `${stats.p95BarCloseToSubmitMs} ms` : '—'}
              </b>
              <span>{t('目标 < 15,000 ms', 'Target < 15,000 ms')}</span>
            </div>
            <button
              type="button"
              className={`order-logs-kpi-btn ${anomaly === 'ANY' ? 'active' : ''}`}
              onClick={() => setAnomaly((prev) => (prev === 'ANY' ? 'ALL' : 'ANY'))}
            >
              <small>
                <AlertTriangle size={12} /> {t('带异常诊断单', 'Flagged anomalies')}
              </small>
              <b className={stats.anomalyCount > 0 ? 'negative' : ''}>{stats.anomalyCount}</b>
              <span>{anomaly === 'ANY' ? t('点击显示全部', 'Click to show all') : t('点击一键筛选异常单', 'Click to filter anomalies')}</span>
            </button>
          </div>
        )}
      </section>

      <section className="live-console-block">
        {unsupported ? (
          <p className="live-empty">
            {t('当前引擎版本尚未启用下单日志接口（/api/v1/logs/orders）。', 'Order logs API is not enabled on this engine version.')}
          </p>
        ) : error ? (
          <p className="live-error">{error}</p>
        ) : loading && items.length === 0 ? (
          <p className="live-empty">{t('正在读取下单回溯日志…', 'Loading order logs…')}</p>
        ) : items.length === 0 ? (
          <p className="live-empty">{t('当前筛选条件下没有下单日志记录。', 'No order logs match the current filters.')}</p>
        ) : (
          <>
            <div className="live-table-wrap">
              <table className="live-table order-logs-table">
                <thead>
                  <tr>
                    <th>{t('ID / 时间', 'ID / Time')}</th>
                    <th>{t('标的 / 策略', 'Symbol / Strategy')}</th>
                    <th>{t('方向', 'Side')}</th>
                    <th>{t('信号 → 成交 / 滑点', 'Signal → Fill / Slip')}</th>
                    <th>{t('数量 / 风险', 'Qty / Risk')}</th>
                    <th>{t('状态 / 盈亏', 'Stage / PnL')}</th>
                    <th>{t('延迟', 'Latency')}</th>
                    <th>{t('异常诊断', 'Anomalies')}</th>
                    <th>{t('操作', 'Actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => {
                    const st = stageLabel(item.stage, t);
                    const slipBad = item.slippageVsSignalBps !== null && item.slippageVsSignalBps < -15;
                    return (
                      <tr key={item.id} className={item.anomalyCount > 0 ? 'warn-row' : ''}>
                        <td>
                          <b>#{item.id}</b>
                          <small className="live-code-sub">{fmtTime(item.createdAtMs, locale)}</small>
                          <small className="live-code-sub">{item.timeframe} · {fmtTime(item.closedBarTimeMs, locale)}</small>
                        </td>
                        <td>
                          <b>{item.symbol}</b>
                          <span className="strategy-mini-badge">{item.strategyCode}</span>
                          {item.coinArchetype && (
                            <small className="live-code-sub">{item.coinArchetype}</small>
                          )}
                        </td>
                        <td className={item.direction === 'LONG' ? 'positive' : 'negative'}>
                          <b>{item.direction}</b>
                        </td>
                        <td>
                          <span>
                            {fmtPrice(item.plannedEntry)} → {fmtPrice(item.avgEntryPrice)}
                          </span>
                          <small className={`live-code-sub ${slipBad ? 'negative' : ''}`}>
                            {formatSlippageBps(item.slippageVsSignalBps)}
                          </small>
                        </td>
                        <td>
                          <span>{item.filledQty ?? 0}/{item.plannedQty ?? '—'}</span>
                          <small className="live-code-sub">
                            {item.riskUsd !== null ? `${item.riskUsd.toFixed(2)} U` : '—'}
                          </small>
                        </td>
                        <td>
                          <span className={`live-chip ${st.tone}`}>{st.title}</span>
                          {item.realizedPnlUsd !== null ? (
                            <small className={`live-code-sub ${item.realizedPnlUsd >= 0 ? 'positive' : 'negative'}`}>
                              {fmtSignedUsd(item.realizedPnlUsd)} {item.exitReason ? `· ${item.exitReason}` : ''}
                            </small>
                          ) : item.rejectReason ? (
                            <small className="live-code-sub" title={item.rejectReason}>
                              {item.rejectReason.slice(0, 32)}
                            </small>
                          ) : null}
                        </td>
                        <td>
                          <span>{item.barCloseToSubmitMs !== null ? `${item.barCloseToSubmitMs}ms` : '—'}</span>
                          <small className="live-code-sub">
                            {item.nakedMs !== null ? `SL ${item.nakedMs}ms` : '—'}
                          </small>
                        </td>
                        <td>
                          {item.anomalyFlags.length === 0 ? (
                            <span className="live-chip ok">OK</span>
                          ) : (
                            <div className="order-log-anomaly-list">
                              {item.anomalyFlags.map((flag) => {
                                const meta = anomalyLabel(flag, t);
                                return (
                                  <span key={flag} className={`live-chip ${meta.tone}`} title={meta.hint}>
                                    {meta.title}
                                  </span>
                                );
                              })}
                            </div>
                          )}
                        </td>
                        <td className="order-log-actions-cell">
                          <button type="button" className="live-link" onClick={() => onSelectOrderLog(item.id)}>
                            {t('剖析', 'Inspect')}
                          </button>
                          {onJumpToChart && (
                            <button
                              type="button"
                              className="live-link"
                              title={t('跳转到主图对应标的与周期', 'Jump chart to symbol & timeframe')}
                              onClick={() =>
                                onJumpToChart({
                                  symbol: item.symbol,
                                  timeframe: item.timeframe,
                                  barTimeMs: item.closedBarTimeMs,
                                })
                              }
                            >
                              <Crosshair size={13} />
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {data?.nextBeforeId && (
              <div className="order-logs-more">
                <button type="button" className="live-action" disabled={loadingMore} onClick={() => void loadMore()}>
                  {loadingMore ? t('加载中…', 'Loading…') : t('加载更早记录', 'Load older logs')}
                </button>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
