"use client";

import { Activity, AlertTriangle, Gauge, OctagonX, PauseCircle, Radio, ShieldAlert, ShieldCheck } from 'lucide-react';

import { useLanguage } from '@/lib/language';
import type { EngineSnapshot, LiveConnectionState } from '@/lib/live-engine-types';

interface Props {
  snapshot: EngineSnapshot | null;
  status: LiveConnectionState;
  error: string | null;
  busy: boolean;
  onOpen: () => void;
  onPause: () => void;
  onKill: () => void;
}

function money(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value >= 0 ? '' : '-'}${Math.abs(value).toFixed(2)}`;
}

function ageSeconds(value: number | null): string {
  if (value === null) return '—';
  return `${Math.max(0, Math.round(value / 1000))}s`;
}

export default function LiveSafetyBar({ snapshot, status, error, busy, onOpen, onPause, onKill }: Props) {
  const { t, locale } = useLanguage();
  const engine = snapshot?.engine;
  const risk = snapshot?.risk;
  const account = snapshot?.account;
  const online = status === 'online' || status === 'stale';
  const mode = engine?.mode ?? '—';
  const live = engine?.mode === 'LIVE';
  const stale = status === 'stale' || snapshot?.stale === true;
  const orphan = snapshot?.orphanCount ?? 0;
  const incomplete = snapshot?.positions.filter((item) => item.managed && item.protection && !item.protection.complete).length ?? 0;
  const paused = engine?.manualPaused === true;
  const killed = engine?.globalKilled === true;
  const remaining = risk ? Math.max(0, risk.dailyLimitUsd - Math.max(0, -risk.dayLossUsd)) : null;
  const remainingPct = risk && risk.dailyLimitUsd > 0 ? Math.max(0, Math.min(100, (remaining! / risk.dailyLimitUsd) * 100)) : null;
  const engineTone = status === 'offline' ? 'bad' : stale || status === 'connecting' ? 'warn' : 'ok';
  const feedTone = engine?.feedStatus === 'HEALTHY' ? 'ok' : 'warn';
  const reconcileTone = engine?.reconcileStatus === 'CLEAN' ? 'ok' : 'warn';
  const orphanTone = orphan > 0 ? 'bad' : incomplete > 0 ? 'warn' : 'ok';
  const statusLabel = status === 'connecting'
    ? t('连接引擎', 'Connecting')
    : status === 'offline'
      ? t('引擎离线', 'Engine offline')
      : stale
        ? t('快照已过期', 'Stale snapshot')
        : t('引擎在线', 'Engine online');
  const alertText = killed
    ? t(`熔断已锁定：${engine?.killReason ?? '人工熔断'}。解除需 SSH 执行 control.ts unlock。`, `Kill switch locked: ${engine?.killReason ?? 'manual'}. Unlock via SSH.`)
    : orphan > 0
      ? t(`检测到 ${orphan} 个未托管仓，引擎不会自动平仓，请前往交易所处理。`, `${orphan} unmanaged position(s). The engine will not flatten them.`)
      : error;

  return (
    <div className={`live-safety-bar ${live ? 'is-live' : 'is-paper'} ${orphan > 0 || killed ? 'has-alert' : ''}`} role="status" aria-live="polite">
      <div className="live-safety-main">
        <button type="button" className="live-mode-badge" onClick={onOpen} title={t('打开实盘观测台', 'Open live console')}>
          <Activity size={14} aria-hidden="true" />
          <b>{mode === 'LIVE' ? t('实盘 LIVE', 'LIVE') : mode === 'PAPER' ? t('仿真 PAPER', 'PAPER') : t('引擎未连接', 'No engine')}</b>
          {engine?.baseUrlHost && <span>{engine.baseUrlHost}</span>}
        </button>
        <div className="live-lights" aria-label={t('引擎健康灯', 'Engine health lights')}>
          <span className={`live-light ${engineTone}`}><i />{t('引擎', 'Engine')} <small>{statusLabel}</small></span>
          <span className={`live-light ${feedTone}`}><i />{t('行情', 'Feed')} <small>{engine?.feedStatus === 'HEALTHY' ? t('新鲜', 'fresh') : t('熔断', 'halt')}</small></span>
          <span className={`live-light ${reconcileTone}`}><i />{t('对账', 'Reconcile')} <small>{engine?.reconcileStatus ?? '—'}</small></span>
          <span className={`live-light ${orphanTone}`}><i />{t('持仓', 'Positions')} <small>{orphan > 0 ? `${orphan} ${t('未托管', 'unmanaged')}` : incomplete > 0 ? `${incomplete} ${t('保护不全', 'unprotected')}` : t('正常', 'ok')}</small></span>
        </div>
        <div className="live-account">
          <span>{t('权益', 'Equity')} <b>{money(account?.equityUsd ?? risk?.equityUsd)}</b> USDT</span>
          <span>{t('持仓', 'Positions')} <b>{risk?.openPositions ?? 0}/{risk?.maxConcurrentPositions ?? '—'}</b></span>
          <span>{t('今日', 'Today')} <b className={(risk?.dayLossUsd ?? 0) < 0 ? 'negative' : 'positive'}>{money(risk?.dayLossUsd)}</b></span>
          {remainingPct !== null && (
            <span className="live-budget" title={t('距离日内止损线的剩余额度', 'Remaining daily loss budget')}>
              {t('日内余量', 'Daily left')} <b>{remainingPct.toFixed(0)}%</b>
              <i><em style={{ width: `${remainingPct}%` }} /></i>
            </span>
          )}
        </div>
      </div>

      <div className="live-safety-actions">
        {paused && !killed && <span className="live-state-pill warn"><PauseCircle size={13} />{t('已暂停开仓', 'Entries paused')}</span>}
        {killed && <span className="live-state-pill bad"><OctagonX size={13} />{t('熔断锁定', 'Kill switch locked')}</span>}
        {orphan > 0 && (
          <span className="live-state-pill bad">
            <AlertTriangle size={13} />{t(`未托管仓 ${orphan}`, `${orphan} unmanaged`)}
          </span>
        )}
        <button type="button" className="live-action" onClick={onOpen}>
          <Gauge size={14} />{t('实盘观测', 'Live console')}
        </button>
        <button type="button" className="live-action pause" disabled={!online || busy || paused || killed} onClick={onPause}>
          <PauseCircle size={14} />{t('暂停开仓', 'Pause')}
        </button>
        <button type="button" className="live-action kill" disabled={!online || busy || killed} onClick={onKill}>
          <OctagonX size={14} />{t('紧急熔断', 'Kill')}
        </button>
      </div>

      {(error || orphan > 0 || killed) && (
        <div className="live-safety-alert" title={alertText ?? undefined}>
          {killed ? <ShieldAlert size={14} /> : orphan > 0 ? <AlertTriangle size={14} /> : <Radio size={14} />}
          <span>{alertText}</span>
        </div>
      )}
      {!snapshot && status !== 'offline' && (
        <div className="live-safety-alert"><ShieldCheck size={14} /><span>{t('正在连接本机实盘引擎…', 'Connecting to the local engine…')}</span></div>
      )}
      {snapshot?.capturedAt && (
        <div className="live-safety-meta">
          {t('快照', 'Snapshot')} {new Date(snapshot.capturedAt).toLocaleTimeString(locale, { hour12: false })}
          {' · '}
          {t('主循环', 'Loop')} {ageSeconds(engine?.ages.tradingLoopMs ?? null)}
        </div>
      )}
    </div>
  );
}