"use client";

import { useEffect, useState } from 'react';
import { Activity, Bell, Bot, ChevronRight, PauseCircle, ShieldCheck, Wallet, X } from 'lucide-react';

import { useLanguage } from '@/lib/language';
import { translateDecisionHeadline } from '@/lib/live-cockpit';
import type { LiveEngineClient } from '@/lib/live-engine-client';
import {
  parseLiveConfigDetail,
  type EngineSnapshot,
  type LiveConnectionState,
  type RuntimeConfigView,
} from '@/lib/live-engine-types';
import {
  aiPolicyDisplay,
  nextBarCloseSchedule,
  strategyDisplay,
} from '@/lib/live-strategy-format';

interface Props {
  snapshot: EngineSnapshot | null;
  status: LiveConnectionState;
  error: string | null;
  busy: boolean;
  client: LiveEngineClient;
  onPause: () => void;
  onOpenObservation: () => void;
  onSelectDecision?: (id: number) => void;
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

function countdownText(remainingMs: number, t: (zh: string, en: string) => string): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return t(`约 ${hours}h ${minutes}m 后`, `in ~${hours}h ${minutes}m`);
  if (minutes > 0) return t(`约 ${minutes}m ${seconds}s 后`, `in ~${minutes}m ${seconds}s`);
  return t(`约 ${seconds}s 后`, `in ~${seconds}s`);
}

export default function AutoTradePanel({ snapshot, status, error, busy, client, onPause, onOpenObservation, onSelectDecision, onClose, desktopNotify, onEnableDesktopNotify }: Props) {
  const { t, locale } = useLanguage();
  const [config, setConfig] = useState<RuntimeConfigView | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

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

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const engine = snapshot?.engine;
  const account = snapshot?.account;
  const online = status === 'online' || status === 'stale';
  const paused = engine?.manualPaused === true;
  const killed = engine?.globalKilled === true;
  const live = engine?.mode === 'LIVE';
  const managedPositions = snapshot?.positions.filter((position) => position.managed) ?? [];
  const enabledSymbols = config?.symbols.filter((item) => item.enabled) ?? [];
  const liveConfig = parseLiveConfigDetail(config?.live);
  const strategy = liveConfig?.strategy ?? engine?.strategy ?? 'chan_forecast';
  const aiPolicy = liveConfig?.aiPolicy ?? engine?.aiPolicy ?? 'LEGACY';
  const decisionPolicy = liveConfig?.decisionPolicy ?? engine?.decisionPolicy ?? 'AI_VETO';
  const barIntervalMs = liveConfig?.scheduler?.barIntervalMs ?? engine?.barIntervalMs ?? 3_600_000;
  const entryOffsetMs = liveConfig?.scheduler?.entryOffsetMs ?? 5_000;
  const schedule = nextBarCloseSchedule(barIntervalMs, entryOffsetMs, nowMs);
  const nextLocal = new Date(schedule.nextScanAtMs).toLocaleTimeString(locale, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const higherTimeframe = enabledSymbols[0]?.higherTimeframe ?? '1d';
  const donchian = liveConfig?.donchianTrend;
  const chanC1 = liveConfig?.chanTrendC1;
  const strategyKernel = strategy === 'multi_strategy'
    ? t(
      `多策略分型并行（C1 4h突破 + P1 4h回踩 + C4 1h区间套 + F1 1h脉冲轻仓 · ${enabledSymbols.length} 币 3 槽并发）`,
      `Multi-strategy archetype hub (C1 + P1 + C4 + micro F1 · ${enabledSymbols.length} coins, 3 slots)`,
    )
    : strategy === 'chan_trend_c1_4h'
    ? t(
      `4h 缠论装甲趋势 C1（Donchian N${chanC1?.donchianN ?? 45} · 双中枢外门控 · 多头半通道/空头${chanC1?.shortTrailAtr ?? 2.8}ATR · 3R笔背驰半锁利）`,
      `4h Chan-armored trend C1 (Donchian N${chanC1?.donchianN ?? 45} · dual-center gate · long half-ch / short ${chanC1?.shortTrailAtr ?? 2.8}ATR · 3R div trim)`,
    )
    : strategy === 'donchian_trend_4h'
      ? t(
        `4h 趋势突破（Donchian N${donchian?.donchianN ?? 55} · ${donchian?.trailAtr ?? 3}×ATR 移动止损 · ${higherTimeframe} EMA 过滤）`,
        `4h trend breakout (Donchian N${donchian?.donchianN ?? 55} · ${donchian?.trailAtr ?? 3}×ATR trailing stop · ${higherTimeframe} EMA filter)`,
      )
      : strategyDisplay(strategy, t);
  const aiStrategy = aiPolicy === 'OFF'
    ? t('纯策略（AI 关闭，0 Token）', 'Pure strategy (AI off, 0 tokens)')
    : aiPolicy === 'GRAY_ZONE'
      ? t('灰区风控（仅边界触发）', 'Gray-zone risk control (boundary only)')
      : aiPolicyDisplay(aiPolicy, decisionPolicy, t);
  const symbolCycle = enabledSymbols.length
    ? enabledSymbols.map((item) => `${item.symbol.replace('USDT', '/USDT')} · ${item.timeframe}/${item.higherTimeframe}`).join(' / ')
    : '—';
  const strategyLabel = killed
    ? t('熔断锁定', 'Kill switch locked')
    : paused
      ? t('已暂停新开仓', 'New entries paused')
      : online
        ? t('策略运行中', 'Strategy running')
        : t('引擎离线', 'Engine offline');
  const strategyTone = killed ? 'bad' : paused ? 'warn' : online ? 'ok' : 'bad';
  const lastScan = engine?.lastScanAt ?? null;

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
              <div><dt>{t('策略内核', 'Strategy kernel')}</dt><dd>{strategyKernel}</dd></div>
              <div><dt>{t('AI 策略', 'AI strategy')}</dt><dd>{aiStrategy}</dd></div>
              <div><dt>{t('标的池与周期', 'Symbols & timeframes')}</dt><dd>{symbolCycle}</dd></div>
              <div><dt>{t('最近检查', 'Last check')}</dt><dd>{clock(lastScan, locale)}</dd></div>
              <div className="auto-trade-next"><dt>{t('下次扫描', 'Next scan')}</dt><dd>{nextLocal}<small>{countdownText(schedule.remainingMs, t)}</small></dd></div>
            </dl>
            <p className="auto-trade-scan-frequency">{t(schedule.frequencyZh, schedule.frequencyEn)}</p>
            <div className="live-lights auto-trade-lights">
              <span className={`live-light ${engine?.feedStatus === 'HEALTHY' ? 'ok' : 'warn'}`}><i />{t('行情', 'Feed')}</span>
              <span className={`live-light ${engine?.reconcileStatus === 'CLEAN' ? 'ok' : 'warn'}`}><i />{t('对账', 'Reconcile')}</span>
              <span className={`live-light ${paused ? 'warn' : 'ok'}`}><i />{paused ? t('暂停开仓', 'Entries paused') : t('允许开仓', 'Entries allowed')}</span>
              <span className={`live-light ${live ? 'ok' : 'warn'}`}><i />{live ? t('实盘模式', 'LIVE') : t('模拟模式', 'PAPER')}</span>
            </div>
            <p className="auto-trade-note">
              <ShieldCheck size={13} /> {strategy === 'chan_trend_c1_4h'
                ? t(
                  '交易所侧 0 ms 裸奔非对称保护：新笔中枢垫高止损、空头 2.8×ATR 快收、浮盈 ≥3R 笔背驰自动半仓锁利（小额不足门槛自动降级紧收止损）。',
                  'Exchange-side 0 ms asymmetric protection: new stroke-center stop ratchet, 2.8×ATR short trail, and >=3R stroke-divergence 50% trim (auto tighten fallback on small notional).',
                )
                : strategy === 'donchian_trend_4h'
                  ? t(
                    '交易所侧 0 ms 裸奔移动止损（Chandelier 3×ATR），不设固定止盈，让肥尾趋势奔跑。',
                    'Exchange-side 0 ms trailing stop (Chandelier 3×ATR), with no fixed take-profit so fat-tail trends can run.',
                  )
                  : t(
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
                {snapshot.recentDecisions.slice(0, 3).map((item) => {
                  const headline = translateDecisionHeadline(item, t);
                  return (
                  <li key={item.id}>
                    <button
                      type="button"
                      className="auto-trade-decision-button"
                      disabled={!onSelectDecision}
                      onClick={() => onSelectDecision?.(item.id)}
                      aria-label={t(`查看决策 #${item.id}`, `View decision #${item.id}`)}
                    >
                      <b>{item.symbol.replace('USDT', '/USDT')}</b>
                      <span title={headline.hint}>{item.timeframe} · {headline.title}</span>
                      <time>{clock(item.closedBarTimeMs, locale)}</time>
                      {onSelectDecision && <ChevronRight size={14} />}
                    </button>
                  </li>
                  );
                })}
              </ul>
            </section>
          )}
        </div>
      </section>
    </div>
  );
}
