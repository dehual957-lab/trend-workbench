"use client";

import { useEffect, useState } from 'react';
import { Activity, Bell, Bot, PauseCircle, ShieldCheck, Wallet, X } from 'lucide-react';

import { useLanguage } from '@/lib/language';
import type { LiveEngineClient } from '@/lib/live-engine-client';
import type { EngineSnapshot, LiveConnectionState, RuntimeConfigView } from '@/lib/live-engine-types';

interface Props {
  snapshot: EngineSnapshot | null;
  status: LiveConnectionState;
  error: string | null;
  busy: boolean;
  client: LiveEngineClient;
  onPause: () => void;
  onOpenObservation: () => void;
  onClose: () => void;
  desktopNotify: boolean;
  onEnableDesktopNotify: () => void;
}

function usd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value < 0 ? '-' : ''}${Math.abs(value).toFixed(2)}`;
}

function clock(value: number | null | undefined, locale: string): string {
  if (!value) return '—';
  return new Date(value).toLocaleString(locale, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export default function AutoTradePanel({ snapshot, status, error, busy, client, onPause, onOpenObservation, onClose, desktopNotify, onEnableDesktopNotify }: Props) {
  const { t, locale } = useLanguage();
  const [config, setConfig] = useState<RuntimeConfigView | null>(null);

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

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const engine = snapshot?.engine;
  const account = snapshot?.account;
  const online = status === 'online' || status === 'stale';
  const paused = engine?.manualPaused === true;
  const killed = engine?.globalKilled === true;
  const live = engine?.mode === 'LIVE';
  const managedPositions = snapshot?.positions.filter((position) => position.managed) ?? [];
  const enabledSymbols = config?.symbols.filter((item) => item.enabled) ?? [];
  const policy = (config?.live as { decisionPolicy?: string } | null)?.decisionPolicy;
  const strategyLabel = killed
    ? t('熔断锁定', 'Kill switch locked')
    : paused
      ? t('已暂停新开仓', 'New entries paused')
      : online
        ? t('策略运行中', 'Strategy running')
        : t('引擎离线', 'Engine offline');
  const strategyTone = killed ? 'bad' : paused ? 'warn' : online ? 'ok' : 'bad';
  const decisionPolicyLabel = policy === 'PLAN_FIRST'
    ? t('工作台计划直驱 · AI 顾问并行', 'Plan-driven · AI advisory')
    : t('AI 否决制', 'AI veto policy');
  const lastScan = engine?.lastScanAt ?? null;
  const nextHint = t('每小时 :00:05（UTC）收线后扫描', 'Scans after each 1h close (:00:05 UTC)');

  return (
    <div className="live-drawer-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="live-drawer auto-trade-drawer" role="dialog" aria-modal="true" aria-label={t('自动交易', 'Auto trading')}>
        <header className="live-drawer-head">
          <div>
            <span className="eyebrow">{t('实盘引擎', 'Live engine')}</span>
            <h2><Activity size={18} /> {t('自动交易', 'Auto trading')}</h2>
          </div>
          <button type="button" className="live-copy" onClick={onClose} aria-label={t('关闭', 'Close')}><X size={16} /></button>
        </header>

        <div className="auto-trade-body">
          <section className="auto-trade-card">
            <div className="auto-trade-card-head">
              <span><Wallet size={15} /> {t('交易账户', 'Trading account')}</span>
              <span className={`live-state-pill ${online ? '' : 'bad'}`}>{engine?.mode ?? '—'} · {engine?.baseUrlHost ?? '—'}</span>
            </div>
            <div className="auto-trade-metrics">
              <div><small>{t('账户权益', 'Equity')}</small><b>{usd(account?.equityUsd)} USDT</b></div>
              <div><small>{t('可用', 'Available')}</small><b>{usd(account?.availableUsd)} USDT</b></div>
              <div><small>{t('未实现盈亏', 'Unrealized')}</small><b className={(account?.unrealizedPnlUsd ?? 0) >= 0 ? 'positive' : 'negative'}>{usd(account?.unrealizedPnlUsd)}</b></div>
              <div><small>{t('持仓', 'Positions')}</small><b>{managedPositions.length}</b></div>
            </div>
            {account === null && <p className="auto-trade-note">{t('引擎离线或尚未完成首次账户刷新。', 'Engine offline or account not refreshed yet.')}</p>}
          </section>

          <section className="auto-trade-card">
            <div className="auto-trade-card-head">
              <span><Bot size={15} /> {t('自动策略', 'Auto strategy')}</span>
              <span className={`live-state-pill ${strategyTone === 'ok' ? '' : strategyTone}`}>{strategyLabel}</span>
            </div>
            <dl className="live-kv auto-trade-kv">
              <div><dt>{t('标的', 'Symbols')}</dt><dd>{enabledSymbols.length ? enabledSymbols.map((item) => `${item.symbol.replace('USDT', '/USDT')} · ${item.timeframe}`).join(' / ') : '—'}</dd></div>
              <div><dt>{t('决策策略', 'Decision policy')}</dt><dd>{decisionPolicyLabel}</dd></div>
              <div><dt>{t('最近检查', 'Last check')}</dt><dd>{clock(lastScan, locale)}</dd></div>
              <div><dt>{t('下次检查', 'Next check')}</dt><dd>{nextHint}</dd></div>
            </dl>
            <div className="live-lights auto-trade-lights">
              <span className={`live-light ${engine?.feedStatus === 'HEALTHY' ? 'ok' : 'warn'}`}><i />{t('行情', 'Feed')}</span>
              <span className={`live-light ${engine?.reconcileStatus === 'CLEAN' ? 'ok' : 'warn'}`}><i />{t('对账', 'Reconcile')}</span>
              <span className={`live-light ${paused ? 'warn' : 'ok'}`}><i />{paused ? t('暂停开仓', 'Entries paused') : t('允许开仓', 'Entries allowed')}</span>
              <span className={`live-light ${live ? 'ok' : 'warn'}`}><i />{live ? t('实盘模式', 'LIVE') : t('模拟模式', 'PAPER')}</span>
            </div>
            <p className="auto-trade-note">
              <ShieldCheck size={13} /> {t(
                '止损与止盈由引擎挂在交易所侧；暂停后仍监控已有仓位。恢复开仓请通过 SSH 执行 scripts/control.ts resume。',
                'Stop-loss and take-profit live on the exchange. Pausing keeps existing positions monitored. Resume via SSH: scripts/control.ts resume.',
              )}
            </p>
            <div className="auto-trade-actions">
              <button type="button" className="live-action pause" disabled={!online || paused || killed || busy} onClick={onPause}>
                <PauseCircle size={14} /> {busy ? t('提交中…', 'Submitting…') : t('暂停新开仓', 'Pause new entries')}
              </button>
              <button type="button" className="live-action" onClick={onOpenObservation}>
                {t('打开实盘观测', 'Open live view')}
              </button>
            </div>
            {error && <p className="live-safety-alert">{error}</p>}
          </section>

          <section className="auto-trade-card">
            <div className="auto-trade-card-head">
              <span><Bell size={15} /> {t('下单提醒', 'Execution alerts')}</span>
              <span className={`live-state-pill ${desktopNotify ? '' : 'warn'}`}>
                {desktopNotify ? t('桌面通知已开启', 'Desktop on') : t('桌面通知未开启', 'Desktop off')}
              </span>
            </div>
            <dl className="live-kv auto-trade-kv">
              <div><dt>{t('桌面通知', 'Desktop notifications')}</dt><dd>{desktopNotify ? t('已开启', 'On') : t('未开启', 'Off')}</dd></div>
              <div><dt>{t('飞书提醒', 'Feishu')}</dt><dd>{config?.notify?.feishu ? t('已配置', 'Configured') : t('未配置', 'Not configured')}</dd></div>
            </dl>
            <p className="auto-trade-note">
              <ShieldCheck size={13} /> {t(
                '下单成交后会在电脑右下角弹出通知；浏览器打开、页面在后台时仍可见。关闭浏览器后不再提醒，飞书消息由引擎直接推送。',
                'A notification appears when an order is filled; it stays visible while the browser is open in the background. Feishu messages are sent by the engine directly.',
              )}
            </p>
            <div className="auto-trade-actions">
              <button type="button" className="live-action" disabled={desktopNotify} onClick={onEnableDesktopNotify}>
                <Bell size={14} /> {desktopNotify ? t('通知已开启', 'Notifications on') : t('开启桌面通知', 'Enable desktop notifications')}
              </button>
            </div>
          </section>

          {snapshot && snapshot.recentDecisions.length > 0 && (
            <section className="auto-trade-card">
              <div className="auto-trade-card-head"><span>{t('最近决策', 'Recent decisions')}</span></div>
              <ul className="auto-trade-decisions">
                {snapshot.recentDecisions.slice(0, 3).map((item) => (
                  <li key={item.id}>
                    <b>{item.symbol.replace('USDT', '/USDT')}</b>
                    <span>{item.aiAction} · {item.finalGateStatus}</span>
                    <time>{clock(item.closedBarTimeMs, locale)}</time>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </section>
    </div>
  );
}