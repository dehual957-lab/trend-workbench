"use client";

import { Activity, AlertTriangle, RefreshCw } from 'lucide-react';
import { useLanguage } from '@/lib/language';
import { useEngineStatus } from '@/hooks/use-engine-status';
import {
  decisionLabel,
  engineHealthLevel,
  engineStatusLabel,
  formatSignedUsd,
  type EngineDecision,
  type EnginePosition,
} from '@/lib/engine-status';

const ACTION_NAMES: Record<string, [string, string]> = {
  LONG: ['做多', 'Long'],
  SHORT: ['做空', 'Short'],
  HOLD: ['观望', 'Hold'],
};
const STATE_NAMES: Record<string, [string, string]> = {
  PENDING_SUBMIT: ['待提交', 'Pending'],
  ENTRY_FILLED: ['已入场', 'Filled'],
  EXIT_PROTECTED: ['保护中', 'Protected'],
  ERROR_RECONCILE: ['待对账', 'Reconcile'],
};
const REASON_NAMES: Record<string, [string, string]> = {
  ENGINE_DB_NOT_FOUND: ['找不到引擎账本', 'Engine ledger not found'],
  SQLITE_UNAVAILABLE: ['当前运行时不支持 SQLite', 'SQLite unavailable in this runtime'],
  ENGINE_DB_UNREADABLE: ['引擎账本不可读', 'Engine ledger unreadable'],
  ENGINE_DB_ERROR: ['读取引擎账本失败', 'Failed to read the engine ledger'],
};

export default function LiveEngineStatus() {
  const { t, language, locale } = useLanguage();
  const { status, stale, refresh } = useEngineStatus();

  // 桌面版没有配置引擎库：整个面板不出现，和改造前一致。
  if (!status) return null;
  if (!status.available && status.reason === 'ENGINE_DB_NOT_CONFIGURED') return null;

  const level = engineHealthLevel(status);
  const label = engineStatusLabel(status);
  const positions = status.openPositions ?? [];
  const decisions = (status.recentDecisions ?? []).slice(0, 8);
  const today = status.today;
  const allTime = status.allTime;
  const stamp = (ms: number | null | undefined) =>
    typeof ms === 'number' ? new Date(ms).toLocaleString(locale, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '—';
  const pair = (map: Record<string, [string, string]>, key: string) => {
    const entry = map[key] ?? [key, key];
    return language === 'zh' ? entry[0] : entry[1];
  };

  if (!status.available) {
    const reason = REASON_NAMES[status.reason ?? ''] ?? ['引擎状态不可用', 'Engine status unavailable'];
    return (
      <section className="live-engine panel" aria-label={t('实盘引擎状态', 'Live engine status')}>
        <div className="card-top">
          <span><Activity size={15} />{t('实盘引擎', 'Live engine')}</span>
          <span className="engine-pill bad">{t('未接入', 'Unavailable')}</span>
        </div>
        <p className="engine-empty"><AlertTriangle size={14} />{language === 'zh' ? reason[0] : reason[1]}<button type="button" className="engine-retry" onClick={refresh} aria-label={t('重试', 'Retry')}><RefreshCw size={12} /></button></p>
      </section>
    );
  }

  const positionLine = (position: EnginePosition) => (
    <div className="engine-position" key={position.id}>
      <b>{position.symbol}</b>
      <span>{pair(ACTION_NAMES, position.side === 'BUY' ? 'LONG' : 'SHORT')}</span>
      <span className="mini-tag">{pair(STATE_NAMES, position.state)}</span>
      <span>{t('数量', 'Qty')} {position.qty}</span>
      <span>{t('入场', 'Entry')} {position.entryPrice}</span>
      <span>{t('止损', 'Stop')} {position.stopPrice}</span>
      {position.tpMode === 'TRAILING_ONLY'
        ? <span className="mini-tag">{t('移动止损', 'Trailing stop')}</span>
        : <span>{t('止盈', 'TP1')} {position.tp1}</span>}
    </div>
  );

  const decisionRow = (decision: EngineDecision) => {
    const result = decisionLabel(decision.action, decision.gateStatus);
    return (
      <tr key={decision.id}>
        <td>{stamp(decision.createdAtMs)}</td>
        <td>{decision.symbol}</td>
        <td className={decision.action === 'SHORT' ? 'negative' : decision.action === 'LONG' ? 'positive' : ''}>{pair(ACTION_NAMES, decision.action)}</td>
        <td>{language === 'zh' ? result.zh : result.en}</td>
        <td className={typeof decision.netPnlBps === 'number' && decision.netPnlBps >= 0 ? 'positive' : 'negative'}>
          {typeof decision.netPnlBps === 'number' ? `${decision.netPnlBps.toFixed(1)} bps` : '—'}
        </td>
      </tr>
    );
  };

  return (
    <section className="live-engine panel" aria-label={t('实盘引擎状态', 'Live engine status')}>
      <div className="card-top">
        <span><Activity size={15} />{t('实盘引擎', 'Live engine')}</span>
        <span className={`engine-pill ${level}`}>{language === 'zh' ? label.zh : label.en}</span>
      </div>
      <div className="engine-tiles">
        <div>
          <small>{t('今日盈亏', 'Today P&L')}</small>
          <b className={(today?.realizedPnlUsd ?? 0) >= 0 ? 'positive' : 'negative'}>{formatSignedUsd(today?.realizedPnlUsd)}</b>
          <em>USDT</em>
        </div>
        <div>
          <small>{t('今日平仓', 'Closed today')}</small>
          <b>{today?.closedCount ?? 0}</b>
          <em>{t(`${today?.wins ?? 0} 胜 / ${today?.losses ?? 0} 负`, `${today?.wins ?? 0} win / ${today?.losses ?? 0} loss`)}</em>
        </div>
        <div>
          <small>{t('累计盈亏', 'All-time P&L')}</small>
          <b className={(allTime?.realizedPnlUsd ?? 0) >= 0 ? 'positive' : 'negative'}>{formatSignedUsd(allTime?.realizedPnlUsd)}</b>
          <em>{t(`${allTime?.closedCount ?? 0} 笔`, `${allTime?.closedCount ?? 0} trades`)}</em>
        </div>
        <div>
          <small>{t('当前持仓', 'Open position')}</small>
          <b>{positions.length ? positions[0].symbol : t('无', 'None')}</b>
          <em>{positions.length ? pair(STATE_NAMES, positions[0].state) : t('等待信号', 'Waiting for a signal')}</em>
        </div>
      </div>
      {positions.length > 0 && <div className="engine-positions">{positions.map(positionLine)}</div>}
      <details className="engine-decisions">
        <summary>{t('最近决策', 'Recent decisions')}<span>{decisions.length}</span></summary>
        {decisions.length === 0 ? (
          <p className="engine-empty">{t('暂无决策记录', 'No decisions yet')}</p>
        ) : (
          <div className="engine-table-scroll">
            <table className="engine-table">
              <thead><tr><th>{t('时间', 'Time')}</th><th>{t('标的', 'Symbol')}</th><th>{t('动作', 'Action')}</th><th>{t('结果', 'Result')}</th><th>{t('净盈亏', 'Net')}</th></tr></thead>
              <tbody>{decisions.map(decisionRow)}</tbody>
            </table>
          </div>
        )}
      </details>
      <p className="engine-meta">
        {t('只读数据 · 来自引擎账本', 'Read-only · engine ledger')} · {stamp(status.generatedAt)}
        {stale && <span className="engine-stale"> · {t('连接中断，显示最后数据', 'Disconnected; showing last data')}</span>}
      </p>
    </section>
  );
}
