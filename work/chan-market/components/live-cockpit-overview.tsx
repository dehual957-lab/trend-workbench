"use client";

import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bell,
  CheckCircle2,
  ChevronRight,
  Clock,
  Gauge,
  OctagonX,
  PauseCircle,
  ShieldAlert,
  ShieldCheck,
  TrendingDown,
  TrendingUp,
  Wallet,
} from 'lucide-react';

import { useLanguage } from '@/lib/language';
import {
  computePositionStopImpact,
  computeSafetyBudgets,
  formatScanCountdown,
  translateFeedStatus,
  translateReconcileStatus,
} from '@/lib/live-cockpit';
import {
  parseLiveConfigDetail,
  type EngineSnapshot,
  type LiveConnectionState,
  type RuntimeConfigView,
  type ScanEventView,
} from '@/lib/live-engine-types';
import type { LiveEngineClient } from '@/lib/live-engine-client';
import { nextBarCloseSchedule, strategyDisplay } from '@/lib/live-strategy-format';

interface Props {
  snapshot: EngineSnapshot | null;
  status: LiveConnectionState;
  error: string | null;
  busy: boolean;
  client: LiveEngineClient;
  desktopNotify: boolean;
  onOpenConsole: () => void;
  onOpenAutoTrade: () => void;
  onPause: () => void;
  onKill: () => void;
  onSelectDecision: (id: number) => void;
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
  return `${value > 0 ? '+' : value < 0 ? '-' : ''}${Math.abs(value).toFixed(2)}`;
}

function fmtUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return value.toFixed(2);
}

function fmtClock(ms: number | null | undefined, locale: string): string {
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

function barFillTone(safePct: number | null, tripped: boolean): 'ok' | 'warn' | 'bad' {
  if (tripped) return 'bad';
  if (safePct === null) return 'ok';
  if (safePct <= 25) return 'bad';
  if (safePct <= 55) return 'warn';
  return 'ok';
}

function scanDotClass(scan: ScanEventView): string {
  const failed = (scan.counts.EXEC_FAILED ?? 0) + (scan.counts.ERROR ?? 0);
  if (failed > 0) return 'bad';
  if ((scan.counts.EXECUTED ?? 0) > 0) return 'ok';
  if ((scan.counts.GATE_REJECTED ?? 0) > 0) return 'warn';
  return '';
}

/** 无成交时给出一眼的「为什么没开仓」：每个币种取第一个非命中策略状态。 */
function scanReasonPreview(scan: ScanEventView): string {
  const parts: string[] = [];
  for (const item of scan.symbols) {
    const status =
      item.strategies.find((strategy) => strategy.status !== 'SIGNAL' && strategy.status !== 'LOWER_PRIORITY_SKIPPED')?.status ??
      item.strategies[0]?.status ??
      item.outcome;
    parts.push(`${item.symbol.replace(/USDT$/, '')}:${status}`);
    if (parts.length >= 4) break;
  }
  return parts.join(' · ');
}

function scanDetailTitle(scan: ScanEventView): string {
  return scan.symbols
    .map(
      (item) =>
        `${item.symbol} ${item.outcome}` +
        (item.strategies.length > 0
          ? ` [${item.strategies.map((strategy) => `${strategy.code}:${strategy.status}`).join(', ')}]`
          : ''),
    )
    .join('\n');
}

export default function LiveCockpitOverview({
  snapshot,
  status,
  error,
  busy,
  client,
  desktopNotify,
  onOpenConsole,
  onOpenAutoTrade,
  onPause,
  onKill,
  onSelectDecision,
}: Props) {
  const { t, locale } = useLanguage();
  const [config, setConfig] = useState<RuntimeConfigView | null>(null);
  const [nowMs, setNowMs] = useState<number | null>(null);

  useEffect(() => {
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let cancelled = false;
    client
      .fetchConfig()
      .then((value) => {
        if (!cancelled) setConfig(value);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [client]);

  const engine = snapshot?.engine;
  const risk = snapshot?.risk ?? null;
  const account = snapshot?.account ?? null;
  const liveConfig = useMemo(() => parseLiveConfigDetail(config?.live), [config]);

  const online = status === 'online' || status === 'stale';
  const live = engine?.mode === 'LIVE';
  const paused = engine?.manualPaused === true;
  const killed = engine?.globalKilled === true;
  const stale = status === 'stale' || snapshot?.stale === true;

  const strategy = liveConfig?.strategy ?? engine?.strategy ?? 'donchian_trend_4h';
  const aiPolicy = liveConfig?.aiPolicy ?? engine?.aiPolicy;
  const barIntervalMs = liveConfig?.scheduler?.barIntervalMs ?? engine?.barIntervalMs ?? 14_400_000;
  const entryOffsetMs = liveConfig?.scheduler?.entryOffsetMs ?? 5_000;
  const intervalTag = barIntervalMs === 14_400_000 ? '4h' : barIntervalMs === 3_600_000 ? '1h' : '';

  const schedule = useMemo(
    () => (nowMs === null ? null : nextBarCloseSchedule(barIntervalMs, entryOffsetMs, nowMs)),
    [barIntervalMs, entryOffsetMs, nowMs],
  );
  const countdown = useMemo(
    () => (schedule && nowMs !== null ? formatScanCountdown(schedule.nextScanAtMs, nowMs, locale, t) : null),
    [locale, nowMs, schedule, t],
  );

  const feedCopy = translateFeedStatus(engine?.feedStatus, t);
  const reconcileCopy = translateReconcileStatus(engine?.reconcileStatus, t);
  const budgets = useMemo(() => computeSafetyBudgets(risk, account, t), [account, risk, t]);

  const managedPositions = useMemo(
    () => snapshot?.positions.filter((item) => item.managed) ?? [],
    [snapshot],
  );
  const unmanagedPositions = useMemo(
    () => snapshot?.positions.filter((item) => !item.managed) ?? [],
    [snapshot],
  );
  const orphanCount = snapshot?.orphanCount ?? unmanagedPositions.length;
  const recentScans = useMemo(
    () => (snapshot?.recentScans ?? []).slice(0, 5),
    [snapshot],
  );

  const entryGateCopy = killed
    ? { label: t('已停机熔断', 'Kill switch locked'), tone: 'bad' as const }
    : paused
      ? { label: t('已暂停开新仓', 'Entries paused'), tone: 'warn' as const }
      : risk?.dailyTripped
        ? { label: t('今日已熔断停开', 'Daily limit tripped'), tone: 'bad' as const }
        : engine?.feedStatus === 'HALT_NEW_ENTRIES' || engine?.reconcileStatus === 'DIRTY'
          ? { label: t('安全保护暂停开仓', 'Safety hold'), tone: 'warn' as const }
          : online
            ? { label: t('放行中 · 可自动开仓', 'Entries allowed'), tone: 'ok' as const }
            : { label: t('等待引擎连接', 'Waiting for engine'), tone: 'neutral' as const };

  const aiShortLabel = aiPolicy === 'OFF'
    ? t('纯策略 · 0 AI 干预', 'Pure strategy · AI off')
    : aiPolicy === 'GRAY_ZONE'
      ? t('灰区风控把关', 'Gray-zone filter')
      : aiPolicy === 'LEGACY'
        ? t('AI 协同决策', 'AI assisted')
        : null;

  return (
    <section
      className={`cockpit-overview panel ${live ? 'is-live' : ''} ${orphanCount > 0 || killed ? 'has-danger' : ''}`}
      aria-label={t('实盘核心总览', 'Live trading overview')}
    >
      <div className="cockpit-hero-bar">
        <div className="cockpit-hero-badges">
          <span className={`cockpit-mode-pill ${live ? 'live' : online ? 'paper' : 'offline'}`}>
            <Activity size={14} aria-hidden="true" />
            <b>
              {engine?.mode === 'LIVE'
                ? t('实盘 LIVE', 'LIVE')
                : engine?.mode === 'PAPER'
                  ? t('模拟 PAPER', 'PAPER')
                  : status === 'offline'
                    ? t('引擎离线', 'Engine offline')
                    : t('连接引擎中', 'Connecting')}
            </b>
          </span>

          <span className={`cockpit-gate-pill ${entryGateCopy.tone}`}>
            {entryGateCopy.tone === 'ok' ? <ShieldCheck size={14} aria-hidden="true" /> : <ShieldAlert size={14} aria-hidden="true" />}
            <span>{entryGateCopy.label}</span>
          </span>

          <span className="cockpit-strategy-tag">
            {strategyDisplay(strategy, t)}
            {aiShortLabel ? ` · ${aiShortLabel}` : ''}
          </span>
        </div>

        <div className="cockpit-hero-actions">
          <button type="button" className="cockpit-btn primary" onClick={onOpenConsole}>
            <Gauge size={15} aria-hidden="true" />
            <span>{t('实盘观测台', 'Live console')}</span>
          </button>
          <button type="button" className="cockpit-btn" onClick={onOpenAutoTrade}>
            <Bell size={15} aria-hidden="true" />
            <span>{desktopNotify ? t('策略与通知', 'Strategy & alerts') : t('开启通知/详情', 'Alerts & schedule')}</span>
          </button>
          <button
            type="button"
            className="cockpit-btn pause"
            disabled={!online || busy || paused || killed}
            onClick={onPause}
            title={t('暂停后续开新仓，已有持仓与保护单不受影响（需二次确认）', 'Pause new entries; existing positions stay protected')}
          >
            <PauseCircle size={15} aria-hidden="true" />
            <span>{paused ? t('已暂停开仓', 'Paused') : t('暂停开仓', 'Pause')}</span>
          </button>
          <button
            type="button"
            className="cockpit-btn kill"
            disabled={!online || busy || killed}
            onClick={onKill}
            title={t('立即触发紧急熔断并锁定策略（需输入 KILL 二次确认）', 'Trigger emergency kill switch (requires confirmation)')}
          >
            <OctagonX size={15} aria-hidden="true" />
            <span>{t('紧急熔断', 'Kill switch')}</span>
          </button>
        </div>
      </div>

      {(killed || orphanCount > 0 || status === 'offline' || stale || error) && (
        <div className={`cockpit-banner ${killed || orphanCount > 0 || status === 'offline' ? 'bad' : 'warn'}`} role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <p>
            {killed
              ? t(`已触发熔断锁定（${engine?.killReason ?? '人工熔断'}）。恢复需在服务器执行解锁命令。`, `Kill switch locked (${engine?.killReason ?? 'manual'}). Unlock on server via CLI.`)
              : orphanCount > 0
                ? t(`发现 ${orphanCount} 个未托管仓位，实盘引擎不会自动平仓，请尽快到交易所核对！`, `${orphanCount} unmanaged exchange position(s) found. Check the exchange directly.`)
                : status === 'offline'
                  ? t('当前无法连接本机实盘引擎，下方展示常规行情看盘；如实盘正在运行请检查引擎服务状态。', 'Cannot reach the local trade engine. Chart market data remains live.')
                  : stale
                    ? t('实盘快照更新略有延迟，系统正在重新同步最新状态。', 'Live snapshot is stale; resyncing with the engine.')
                    : error}
          </p>
        </div>
      )}

      <div className="cockpit-cards-grid">
        {/* 1. 运行状态与倒计时 */}
        <article className="cockpit-card cockpit-card-status">
          <header className="cockpit-card-head">
            <span><Clock size={15} aria-hidden="true" />{t('运行状态与扫描倒计时', 'Engine status & scan timer')}</span>
            <span className={`cockpit-dot-pill ${status === 'online' ? 'ok' : status === 'offline' ? 'bad' : 'warn'}`}>
              <i aria-hidden="true" />
              {status === 'online'
                ? t('在线同步中', 'Live synced')
                : status === 'stale'
                  ? t('快照略延迟', 'Stale')
                  : status === 'offline'
                    ? t('未连接', 'Offline')
                    : t('连接中', 'Connecting')}
            </span>
          </header>

          <div className="cockpit-countdown-box">
            <small>{t(`距离下次 ${intervalTag || '周期'} 收线扫描`, `Next ${intervalTag || 'bar'} close scan`)}</small>
            <strong>{countdown ? countdown.combinedLabel : '—'}</strong>
            <span>
              {t('上次扫描：', 'Last scan: ')}
              {fmtClock(engine?.lastScanAt, locale)}
            </span>
          </div>

          <div className="cockpit-health-list">
            <div className={`cockpit-health-item ${feedCopy.tone}`}>
              <div>
                <b>{feedCopy.title}</b>
                <small>{feedCopy.hint}</small>
              </div>
              <code>{engine?.feedStatus ?? '—'}</code>
            </div>
            <div className={`cockpit-health-item ${reconcileCopy.tone}`}>
              <div>
                <b>{reconcileCopy.title}</b>
                <small>{reconcileCopy.hint}</small>
              </div>
              <code>{engine?.reconcileStatus ?? '—'}</code>
            </div>
          </div>
        </article>

        {/* 2. 资金与保命线 */}
        <article className="cockpit-card cockpit-card-funds">
          <header className="cockpit-card-head">
            <span><Wallet size={15} aria-hidden="true" />{t('资金与保命线', 'Account & safety limits')}</span>
            <span className="cockpit-mono-tag">
              {t('可用', 'Avail')} {fmtUsd(budgets.availableUsd)} U
            </span>
          </header>

          <div className="cockpit-equity-row">
            <div>
              <small>{t('当前账户权益', 'Account equity')}</small>
              <strong className="cockpit-hero-number">
                {fmtUsd(budgets.equityUsd)} <span>USDT</span>
              </strong>
            </div>
            <div className="cockpit-today-pnl">
              <small>{t('今日盈亏', 'Today P&L')}</small>
              <b className={(budgets.todayPnlUsd ?? 0) > 0 ? 'positive' : (budgets.todayPnlUsd ?? 0) < 0 ? 'negative' : ''}>
                {fmtSignedUsd(budgets.todayPnlUsd)} <span>USDT</span>
              </b>
            </div>
          </div>

          <div className="cockpit-budget-bars">
            <div className="cockpit-budget-item">
              <div className="cockpit-budget-head">
                <span>{t('今日亏损熔断线 (5%)', 'Daily loss limit (5%)')}</span>
                <b>{budgets.daily.safePct !== null ? t(`安全 ${budgets.daily.safePct.toFixed(0)}%`, `${budgets.daily.safePct.toFixed(0)}% safe`) : '—'}</b>
              </div>
              <div className="cockpit-progress-track">
                <i
                  className={barFillTone(budgets.daily.safePct, budgets.daily.tripped)}
                  style={{ width: `${budgets.daily.safePct ?? 100}%` }}
                />
              </div>
              <small>{budgets.daily.summary}</small>
            </div>

            <div className="cockpit-budget-item">
              <div className="cockpit-budget-head">
                <span>{t('总回撤停机线 (20%)', 'Total drawdown limit (20%)')}</span>
                <b>{budgets.drawdown.safePct !== null ? t(`安全 ${budgets.drawdown.safePct.toFixed(0)}%`, `${budgets.drawdown.safePct.toFixed(0)}% safe`) : '—'}</b>
              </div>
              <div className="cockpit-progress-track">
                <i
                  className={barFillTone(budgets.drawdown.safePct, budgets.drawdown.tripped)}
                  style={{ width: `${budgets.drawdown.safePct ?? 100}%` }}
                />
              </div>
              <small>{budgets.drawdown.summary}</small>
            </div>
          </div>
        </article>

        {/* 3. 当前实盘持仓（最醒目） */}
        <article className={`cockpit-card cockpit-card-position ${managedPositions.length > 0 ? 'has-position' : 'is-flat'}`}>
          <header className="cockpit-card-head">
            <span>
              {managedPositions[0]?.direction === 'SHORT'
                ? <TrendingDown size={15} aria-hidden="true" />
                : <TrendingUp size={15} aria-hidden="true" />}
              {t('当前实盘持仓', 'Active live position')}
            </span>
            <span className="cockpit-mono-tag">
              {t('持仓数', 'Open')} {risk?.openPositions ?? managedPositions.length}/{risk?.maxConcurrentPositions ?? '—'}
            </span>
          </header>

          {managedPositions.length === 0 ? (
            <div className="cockpit-flat-box">
              <strong>{t('当前空仓等待 4h 突破信号', 'Flat — waiting for 4h breakout signal')}</strong>
              <p>
                {t(
                  '没有符合条件的趋势突破时，策略会自动空仓休息，不会盲目频繁交易。',
                  'When no breakout qualifies, the engine stays flat automatically instead of overtrading.',
                )}
              </p>
            </div>
          ) : (
            <div className="cockpit-position-list">
              {managedPositions.map((position) => {
                const impact = computePositionStopImpact(position, t);
                const isLong = position.direction === 'LONG';
                return (
                  <div key={`${position.symbol}-${position.intentId ?? 'pos'}`} className={`cockpit-position-item ${isLong ? 'long' : 'short'}`}>
                    <div className="cockpit-position-top">
                      <div className="cockpit-position-title">
                        <span className={`cockpit-dir-badge ${isLong ? 'long' : 'short'}`}>
                          {isLong ? t('做多 LONG', 'LONG') : t('做空 SHORT', 'SHORT')}
                        </span>
                        <b>{position.symbol.replace('USDT', '/USDT')}</b>
                        <small>{position.leverage}×</small>
                      </div>
                      <div className="cockpit-position-pnl">
                        <small>{t('未实现盈亏', 'Unrealized P&L')}</small>
                        <strong className={position.unrealizedPnl >= 0 ? 'positive' : 'negative'}>
                          {fmtSignedUsd(position.unrealizedPnl)} USDT
                        </strong>
                      </div>
                    </div>

                    <div className="cockpit-position-metrics">
                      <div>
                        <small>{t('开仓均价', 'Entry price')}</small>
                        <b>{fmtPrice(position.entryPrice)}</b>
                      </div>
                      <div>
                        <small>{t('当前现价', 'Mark price')}</small>
                        <b>{fmtPrice(position.markPrice)}</b>
                      </div>
                      <div>
                        <small>
                          {t('交易所移动止损价', 'Exchange trailing stop')}
                          {impact.revisionLabel ? ` · ${impact.revisionLabel}` : ''}
                        </small>
                        <b className="stop-price">{fmtPrice(impact.stopPrice)}</b>
                      </div>
                      <div>
                        <small>{t('保护状态', 'Protection')}</small>
                        <b className={impact.protectionComplete ? 'positive' : 'negative'}>
                          {impact.protectionComplete ? <CheckCircle2 size={13} aria-hidden="true" /> : <AlertTriangle size={13} aria-hidden="true" />}
                          {impact.protectionSummary}
                        </b>
                      </div>
                    </div>

                    <div className={`cockpit-stop-explain ${impact.kind}`}>
                      <strong>{impact.headline}</strong>
                      <span>{impact.tpModeTitle}（{impact.tpModeHint}）</span>
                    </div>

                    {position.decisionId && (
                      <div className="cockpit-position-foot">
                        <button type="button" className="cockpit-text-link" onClick={() => onSelectDecision(position.decisionId!)}>
                          {t(`查看本次开仓决策详情 #${position.decisionId}`, `View entry decision #${position.decisionId}`)}
                          <ChevronRight size={14} aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {unmanagedPositions.length > 0 && (
            <div className="cockpit-unmanaged-warn">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>
                {t(
                  `注意：交易所另有 ${unmanagedPositions.length} 笔未托管持仓（${unmanagedPositions.map((p) => p.symbol).join(', ')}），引擎不会自动平仓。`,
                  `Warning: ${unmanagedPositions.length} unmanaged position(s) on exchange (${unmanagedPositions.map((p) => p.symbol).join(', ')}).`,
                )}
              </span>
            </div>
          )}
        </article>

        {/* 4. 实盘最近动态（最近 5 条） */}
        <article className="cockpit-card cockpit-card-activity">
          <header className="cockpit-card-head">
            <span><Activity size={15} aria-hidden="true" />{t('实盘最近动态（近 5 次扫描）', 'Recent engine activity (last 5)')}</span>
            <button type="button" className="cockpit-text-link" onClick={onOpenConsole}>
              {t('完整账本与复盘', 'Full ledger & review')}
              <ChevronRight size={13} aria-hidden="true" />
            </button>
          </header>

          {recentScans.length === 0 ? (
            <p className="cockpit-empty-feed">
              {online
                ? t('暂无扫描审计，等待下一个收线周期后更新。', 'No scan records yet; updates after the next bar close.')
                : t('连接本机实盘引擎后，这里会展示最近 5 次扫描与每个币种未开仓的原因。', 'Connect to the local trade engine to see the latest 5 scans and why each symbol did not open.')}
            </p>
          ) : (
            <ul className="cockpit-feed-list">
              {recentScans.map((scan) => {
                const executed = scan.counts.EXECUTED ?? 0;
                const rejected = scan.counts.GATE_REJECTED ?? 0;
                const failed = (scan.counts.EXEC_FAILED ?? 0) + (scan.counts.ERROR ?? 0);
                const skipped = Math.max(0, scan.symbols.length - executed - rejected - failed);
                return (
                  <li key={scan.id}>
                    <button
                      type="button"
                      className="cockpit-feed-item"
                      onClick={onOpenConsole}
                      title={scanDetailTitle(scan)}
                    >
                      <span className={`cockpit-feed-dot ${scanDotClass(scan)}`} aria-hidden="true" />
                      <div className="cockpit-feed-main">
                        <div className="cockpit-feed-title">
                          <b>
                            {t(
                              `${scan.symbols.length} 个币种扫描`,
                              `Scan: ${scan.symbols.length} symbols`,
                            )}
                          </b>
                          <code>{scan.timeframe || '—'}</code>
                        </div>
                        <small>
                          {fmtClock(scan.barCloseMs, locale)} ·{' '}
                          {t(
                            `执行 ${executed} · 拒绝 ${rejected} · 跳过 ${skipped}`,
                            `executed ${executed} · rejected ${rejected} · skipped ${skipped}`,
                          )}
                          {failed > 0 ? t(` · 失败 ${failed}`, ` · failed ${failed}`) : ''}
                        </small>
                        <small>{scanReasonPreview(scan)}</small>
                      </div>
                      <ChevronRight size={15} className="cockpit-feed-arrow" aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </article>
      </div>
    </section>
  );
}
