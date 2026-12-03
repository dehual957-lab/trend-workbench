"use client";

import { ArrowLeft, BookOpen, CheckCircle2, Compass, Layers3, PlayCircle, RotateCcw, ShieldAlert, Sparkles } from 'lucide-react';
import { useLanguage } from '@/lib/language';
import {
  type CryptoVerdict,
  type StudyBuySellPoint,
  type StudyCenterDetail,
  type StudyDivergenceItem,
  type StudyLayerMode,
  type StudyPointFilter,
  type StudySnapshot,
} from '@/lib/chan-study';
import type { EngineSnapshot } from '@/lib/live-engine-types';
import type { StudySelectedRef } from './terminal-chart';
import { priceText } from './terminal-chart';

export const STUDY_CRYPTO_SYMBOLS = [
  'BTCUSDT',
  'ETHUSDT',
  'SOLUSDT',
  'BNBUSDT',
  'XRPUSDT',
  'DOGEUSDT',
  '1000SHIBUSDT',
  '1000PEPEUSDT',
  'SUIUSDT',
  'NEARUSDT',
] as const;

function displayPair(s: string): string {
  return s.endsWith('USDT') ? `${s.slice(0, -4)}/USDT` : s;
}

function fmtStamp(sec: number, locale: string): string {
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  return new Date(sec * 1000).toLocaleString(locale, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function verdictMeta(verdict: CryptoVerdict, t: (zh: string, en: string) => string) {
  if (verdict === 'PASS') return { label: t('绿灯放行', 'Pass'), cls: 'ok' };
  if (verdict === 'WARN') return { label: t('谨慎确认', 'Caution'), cls: 'warn' };
  return { label: t('加密过滤拦截', 'Filtered'), cls: 'bad' };
}

export function ChanStudyToolbar({
  currentSymbol,
  archetypeLabel,
  layerMode,
  filter,
  onSelectSymbol,
  onChangeLayerMode,
  onChangeFilter,
}: {
  currentSymbol: string;
  archetypeLabel: string | null;
  layerMode: StudyLayerMode;
  filter: StudyPointFilter;
  onSelectSymbol: (symbol: string) => void;
  onChangeLayerMode: (next: StudyLayerMode) => void;
  onChangeFilter: (next: StudyPointFilter) => void;
}) {
  const { t } = useLanguage();

  return (
    <section className="chan-study-toolbar" data-testid="chan-study-toolbar" aria-label={t('缠论研学控制栏', 'Chan Study controls')}>
      <div className="chan-study-row">
        <span className="chan-study-label">
          <Compass size={13} aria-hidden="true" />
          {t('核心加密币', 'Core Crypto')}
        </span>
        <div className="chan-study-pills" role="group" aria-label={t('切换研究币种', 'Switch study symbol')}>
          {STUDY_CRYPTO_SYMBOLS.map((sym) => (
            <button
              type="button"
              key={sym}
              className={currentSymbol === sym ? 'active' : ''}
              onClick={() => onSelectSymbol(sym)}
            >
              {sym.replace('USDT', '')}
            </button>
          ))}
        </div>
        {archetypeLabel && (
          <span className="chan-study-arch-badge" title={t('5年实证性格分型', '5y empirical coin archetype')}>
            {archetypeLabel}
          </span>
        )}
      </div>

      <div className="chan-study-row">
        <span className="chan-study-label">
          <Layers3 size={13} aria-hidden="true" />
          {t('视图层级', 'View Layer')}
        </span>
        <div className="chan-study-mode-group" role="group" aria-label={t('视图层级切换', 'Study view layer')}>
          {(
            [
              ['dual', '双层对比', 'Dual (Chan + Crypto)'],
              ['teaching', '教学全景', 'Teaching Only'],
              ['crypto', '加密实战', 'Crypto Filtered'],
            ] as const
          ).map(([id, zh, en]) => (
            <button
              type="button"
              key={id}
              aria-pressed={layerMode === id}
              className={layerMode === id ? 'active' : ''}
              onClick={() => onChangeLayerMode(id)}
            >
              {t(zh, en)}
            </button>
          ))}
        </div>

        <div className="chan-study-filter-group" role="group" aria-label={t('买卖点筛选', 'Buy/Sell Point Filters')}>
          {(
            [
              ['show1BS', '1买/卖', '1B/1S'],
              ['show2BS', '2买/卖', '2B/2S'],
              ['show3BS', '3买/卖', '3B/3S'],
              ['showP1', 'P1回踩', 'P1 Pullback'],
              ['showDiv', '笔背驰', 'Stroke Div'],
            ] as const
          ).map(([key, zh, en]) => (
            <button
              type="button"
              key={key}
              aria-pressed={filter[key]}
              className={filter[key] ? 'active' : ''}
              onClick={() => onChangeFilter({ ...filter, [key]: !filter[key] })}
            >
              {t(zh, en)}
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}

export function ChanStudyPanel({
  study,
  selectedRef,
  onSelectRef,
  onReplayToTime,
}: {
  study: StudySnapshot | null;
  selectedRef: StudySelectedRef | null;
  onSelectRef: (ref: StudySelectedRef | null) => void;
  onReplayToTime: (timeSec: number, label: string) => void;
}) {
  const { t, language, locale } = useLanguage();

  if (!study) {
    return (
      <aside className="chan-study-card panel" data-testid="chan-study-panel">
        <div className="chan-study-head">
          <span><BookOpen size={15} /> {t('缠论白话解析卡', 'Chan Study Card')}</span>
        </div>
        <p className="chan-study-empty">{t('等待 K 线载入后，这里将用大白话逐项解读当前盘面的中枢、笔背驰与买卖点。', 'Loading candles to generate plain-language Chan explanations.')}</p>
      </aside>
    );
  }

  const selectedPoint: StudyBuySellPoint | null =
    selectedRef?.kind === 'point' ? study.points.find((p) => p.id === selectedRef.id) ?? null : null;
  const selectedCenter: StudyCenterDetail | null =
    selectedRef?.kind === 'center' ? study.centers.find((c) => c.id === selectedRef.id) ?? null : null;
  const selectedDiv: StudyDivergenceItem | null =
    selectedRef?.kind === 'divergence' ? study.divergences.find((d) => d.id === selectedRef.id) ?? null : null;

  if (selectedPoint) {
    const meta = verdictMeta(selectedPoint.cryptoVerdict, t);
    return (
      <aside className="chan-study-card panel" data-testid="chan-study-panel">
        <div className="chan-study-head">
          <button type="button" className="chan-study-back" onClick={() => onSelectRef(null)}>
            <ArrowLeft size={14} /> {t('返回总览', 'Overview')}
          </button>
          <span className={`chan-study-verdict ${meta.cls}`}>{meta.label}</span>
        </div>

        <div className="chan-study-title-block">
          <span className={`chan-study-kind ${selectedPoint.side}`}>
            {language === 'zh' ? selectedPoint.shortLabelZh : selectedPoint.shortLabelEn}
          </span>
          <div>
            <h3>{language === 'zh' ? selectedPoint.titleZh : selectedPoint.titleEn}</h3>
            <small>
              {t('极值时间', 'Extreme')}: {fmtStamp(selectedPoint.extremeTime, locale)} · {t('价格', 'Price')} {priceText(selectedPoint.price)}
            </small>
          </div>
        </div>

        <div className="chan-study-section">
          <h4>{t('① 为什么这里会出现这个信号？', '1. Why did this point form?')}</h4>
          <p>{language === 'zh' ? selectedPoint.whyFormedZh : selectedPoint.whyFormedEn}</p>
          <p className="chan-study-sub">{language === 'zh' ? selectedPoint.howCalculatedZh : selectedPoint.howCalculatedEn}</p>
        </div>

        <div className="chan-study-section">
          <h4>{t('② 失效边界与加密抗插针止损', '2. Invalidation & Crypto ATR Stop')}</h4>
          <div className="chan-study-price-grid">
            <div>
              <small>{t('传统结构失效位', 'Chan Invalidation')}</small>
              <b>{priceText(selectedPoint.invalidationPrice)}</b>
            </div>
            <div>
              <small>{t('加密 ATR 安全止损', 'Crypto ATR Stop')}</small>
              <b className="negative">{priceText(selectedPoint.cryptoStopPrice)}</b>
            </div>
          </div>
          <p>{language === 'zh' ? selectedPoint.invalidationZh : selectedPoint.invalidationEn}</p>
        </div>

        <div className="chan-study-section">
          <h4>{t('③ 加密货币 5 维实战体检', '3. Crypto 5-Dim Reality Check')}</h4>
          <ul className="chan-study-checks">
            {selectedPoint.cryptoChecks.map((ck) => {
              const cm = verdictMeta(ck.status, t);
              return (
                <li key={ck.key} className={`check-${cm.cls}`}>
                  <div className="check-head">
                    <b>{language === 'zh' ? ck.labelZh : ck.labelEn}</b>
                    <span>{ck.status === 'PASS' ? '✅' : ck.status === 'WARN' ? '⚠️' : '❌'}</span>
                  </div>
                  <p>{language === 'zh' ? ck.detailZh : ck.detailEn}</p>
                </li>
              );
            })}
          </ul>
          <p className="chan-study-advice">{language === 'zh' ? selectedPoint.cryptoAdviceZh : selectedPoint.cryptoAdviceEn}</p>
        </div>

        <div className="chan-study-actions">
          <button
            type="button"
            className="chan-study-primary-btn"
            onClick={() => onReplayToTime(selectedPoint.confirmedTime, language === 'zh' ? selectedPoint.titleZh : selectedPoint.titleEn)}
          >
            <PlayCircle size={15} />
            {t('回放至该点确认瞬间', 'Replay to confirmation bar')}
          </button>
        </div>
      </aside>
    );
  }

  if (selectedCenter) {
    return (
      <aside className="chan-study-card panel" data-testid="chan-study-panel">
        <div className="chan-study-head">
          <button type="button" className="chan-study-back" onClick={() => onSelectRef(null)}>
            <ArrowLeft size={14} /> {t('返回总览', 'Overview')}
          </button>
          <span className={`chan-study-verdict ${selectedCenter.isFresh ? 'ok' : selectedCenter.lifecycle === 'BROKEN' ? 'neutral' : 'warn'}`}>
            {language === 'zh' ? selectedCenter.lifecycleLabelZh : selectedCenter.lifecycleLabelEn}
          </span>
        </div>

        <div className="chan-study-title-block">
          <span className="chan-study-kind neutral">
            {selectedCenter.layer === 'stroke' ? t(`笔#${selectedCenter.sequence}`, `B#${selectedCenter.sequence}`) : t(`段#${selectedCenter.sequence}`, `S#${selectedCenter.sequence}`)}
          </span>
          <div>
            <h3>{language === 'zh' ? selectedCenter.plainTitleZh : selectedCenter.plainTitleEn}</h3>
            <small>{t('形成至今', 'Age')}: {selectedCenter.ageSinceFormedBars} {t('根K线', 'bars')}</small>
          </div>
        </div>

        <div className="chan-study-price-grid">
          <div>
            <small>{t('箱顶上沿 ZG', 'Upper ZG')}</small>
            <b>{priceText(selectedCenter.high)}</b>
          </div>
          <div>
            <small>{t('箱底下沿 ZD', 'Lower ZD')}</small>
            <b>{priceText(selectedCenter.low)}</b>
          </div>
        </div>

        <div className="chan-study-section">
          <h4>{t('① 这个箱子代表什么？', '1. What is this center?')}</h4>
          <p>{language === 'zh' ? selectedCenter.plainDetailZh : selectedCenter.plainDetailEn}</p>
        </div>

        <div className="chan-study-section">
          <h4>{t('② 怎么看离开与演化？', '2. Departure & Evolution')}</h4>
          <p>{language === 'zh' ? selectedCenter.invalidationZh : selectedCenter.invalidationEn}</p>
        </div>

        <div className="chan-study-section">
          <h4>{t('③ 加密实战怎么用？', '3. Crypto Practical Guidance')}</h4>
          <p className="chan-study-advice">{language === 'zh' ? selectedCenter.cryptoHintZh : selectedCenter.cryptoHintEn}</p>
        </div>
      </aside>
    );
  }

  if (selectedDiv) {
    return (
      <aside className="chan-study-card panel" data-testid="chan-study-panel">
        <div className="chan-study-head">
          <button type="button" className="chan-study-back" onClick={() => onSelectRef(null)}>
            <ArrowLeft size={14} /> {t('返回总览', 'Overview')}
          </button>
          <span className="chan-study-verdict warn">{t('力度衰竭', 'Momentum Weak')}</span>
        </div>

        <div className="chan-study-title-block">
          <span className={`chan-study-kind ${selectedDiv.side}`}>
            {selectedDiv.side === 'long' ? t('笔底背', 'BD') : t('笔顶背', 'TD')}
          </span>
          <div>
            <h3>{language === 'zh' ? selectedDiv.titleZh : selectedDiv.titleEn}</h3>
            <small>{fmtStamp(selectedDiv.extremeTime, locale)} · {priceText(selectedDiv.extremePrice)}</small>
          </div>
        </div>

        <div className="chan-study-section">
          <h4>{t('① 为什么算背驰？', '1. Why is this a divergence?')}</h4>
          <p>{language === 'zh' ? selectedDiv.whyFormedZh : selectedDiv.whyFormedEn}</p>
        </div>

        <div className="chan-study-section">
          <h4>{t('② 加密市场实战用法', '2. How to use in Crypto')}</h4>
          <p className="chan-study-advice">{language === 'zh' ? selectedDiv.cryptoAdviceZh : selectedDiv.cryptoAdviceEn}</p>
        </div>

        <div className="chan-study-actions">
          <button
            type="button"
            className="chan-study-primary-btn"
            onClick={() => onReplayToTime(selectedDiv.confirmedTime, language === 'zh' ? selectedDiv.titleZh : selectedDiv.titleEn)}
          >
            <PlayCircle size={15} />
            {t('回放至背驰确认瞬间', 'Replay to confirmation bar')}
          </button>
        </div>
      </aside>
    );
  }

  const recentPoints = [...study.points].reverse().slice(0, 8);
  const recentCenters = [...study.centers.filter((c) => c.layer === 'stroke')].reverse().slice(0, 4);

  return (
    <aside className="chan-study-card panel" data-testid="chan-study-panel">
      <div className="chan-study-head">
        <span><BookOpen size={15} /> {t('当前盘面缠论白话体检', 'Live Chan Study Diagnosis')}</span>
        <span className={`chan-study-verdict ${study.summary.statusTone === 'long' ? 'ok' : study.summary.statusTone === 'short' ? 'bad' : study.summary.statusTone === 'warn' ? 'warn' : 'neutral'}`}>
          {language === 'zh' ? study.archetypeLabelZh : study.archetypeLabelEn}
        </span>
      </div>

      <p className="chan-study-headline">
        {language === 'zh' ? study.summary.headlineZh : study.summary.headlineEn}
      </p>

      <ul className="chan-study-bullets">
        {(language === 'zh' ? study.summary.bulletsZh : study.summary.bulletsEn).map((line, i) => (
          <li key={i}>{line}</li>
        ))}
      </ul>

      <div className="chan-study-section">
        <h4><Sparkles size={13} /> {t('点击下方或图中节点，查看白话解剖', 'Click any point or box on chart')}</h4>
        {recentPoints.length > 0 ? (
          <div className="chan-study-list">
            {recentPoints.map((pt) => {
              const vm = verdictMeta(pt.cryptoVerdict, t);
              return (
                <button
                  type="button"
                  key={pt.id}
                  className="chan-study-list-item"
                  onClick={() => onSelectRef({ kind: 'point', id: pt.id })}
                >
                  <span className={`chan-study-kind small ${pt.side}`}>
                    {language === 'zh' ? pt.shortLabelZh : pt.shortLabelEn}
                  </span>
                  <span className="item-main">
                    <b>{priceText(pt.price)}</b>
                    <small>{fmtStamp(pt.extremeTime, locale)}</small>
                  </span>
                  <span className={`chan-study-mini-tag ${vm.cls}`}>
                    {pt.cryptoVerdict === 'PASS' ? <CheckCircle2 size={12} /> : <ShieldAlert size={12} />}
                    {vm.label}
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <p className="chan-study-empty">{t('当前可见 K 线内暂无 1/2/3 类买卖点或 P1 信号，可拖动或加载更早历史查看。', 'No 1B/2B/3B or P1 points in this window yet.')}</p>
        )}
      </div>

      {recentCenters.length > 0 && (
        <div className="chan-study-section">
          <h4>{t('近期笔中枢状态', 'Recent Stroke Centers')}</h4>
          <div className="chan-study-center-chips">
            {recentCenters.map((c) => (
              <button
                type="button"
                key={c.id}
                className="chan-study-center-chip"
                onClick={() => onSelectRef({ kind: 'center', id: c.id })}
              >
                <b>#{c.sequence} · {language === 'zh' ? c.lifecycleLabelZh : c.lifecycleLabelEn}</b>
                <small>[{priceText(c.low)} - {priceText(c.high)}]{c.isFresh ? t(' · 新鲜', ' · Fresh') : ''}</small>
              </button>
            ))}
          </div>
        </div>
      )}
    </aside>
  );
}

export function ChanStudyReplayBar({
  snapshot,
  onReplayOrder,
}: {
  snapshot: EngineSnapshot | null;
  onReplayOrder: (target: { symbol: string; timeframe: string; barTimeMs: number; label: string }) => void;
}) {
  const { t, locale } = useLanguage();
  if (!snapshot) return null;

  const managedPositions = snapshot.positions.filter((p) => p.managed);
  const recentInteresting = snapshot.recentDecisions.slice(0, 6);

  if (managedPositions.length === 0 && recentInteresting.length === 0) return null;

  return (
    <section className="chan-study-replay-bar panel" data-testid="chan-study-replay-bar" aria-label={t('实盘与近期决策一键图上复盘', 'Live position & decision replay')}>
      <div className="chan-study-replay-head">
        <span><RotateCcw size={14} /> {t('实盘单据 & 近期决策 · 一键回到开仓现场复盘', 'Live Trades & Decisions · One-Click Replay')}</span>
        <small>{t('点击后主图将自动切到对应币种 4h 周期并定格到开仓/信号那一根 K 线（严格无未来函数）', 'Switches chart & enters zero-future-leak replay at the exact trigger bar')}</small>
      </div>

      {managedPositions.length > 0 && (
        <div className="chan-study-pos-list">
          {managedPositions.map((pos) => {
            const matchedDecision =
              (pos.decisionId !== null ? snapshot.recentDecisions.find((d) => d.id === pos.decisionId) : undefined) ??
              snapshot.recentDecisions.find((d) => d.symbol === pos.symbol && d.finalGateStatus === 'EXECUTED') ??
              null;
            const barMs = matchedDecision?.closedBarTimeMs ?? snapshot.generatedAt;
            const tf = matchedDecision?.timeframe ?? '4h';
            const stopPrice = pos.protection?.stopLoss?.stopPrice ?? null;
            return (
              <div key={`${pos.symbol}:${pos.direction}`} className="chan-study-pos-row">
                <div className="pos-meta">
                  <span className={`chan-study-kind small ${pos.direction === 'LONG' ? 'long' : 'short'}`}>
                    {pos.direction === 'LONG' ? t('实盘多', 'LONG') : t('实盘空', 'SHORT')}
                  </span>
                  <b>{displayPair(pos.symbol)}</b>
                  <span>{t('均价', 'Avg')} {priceText(pos.entryPrice)}</span>
                  {stopPrice !== null && <span>{t('当前保护止损', 'Stop')} {priceText(stopPrice)}</span>}
                  <span className={pos.unrealizedPnl >= 0 ? 'positive' : 'negative'}>
                    {pos.unrealizedPnl >= 0 ? '+' : ''}{pos.unrealizedPnl.toFixed(2)} U
                  </span>
                  {matchedDecision?.aiReasoning && <small>{matchedDecision.aiReasoning}</small>}
                </div>
                <button
                  type="button"
                  className="chan-study-primary-btn"
                  onClick={() =>
                    onReplayOrder({
                      symbol: pos.symbol,
                      timeframe: tf,
                      barTimeMs: barMs,
                      label: `${pos.symbol} ${pos.direction} ${t('开仓现场', 'entry')}`,
                    })
                  }
                >
                  <PlayCircle size={14} />
                  {t('一键复盘开仓现场', 'Replay entry scene')}
                </button>
              </div>
            );
          })}
        </div>
      )}

      {recentInteresting.length > 0 && (
        <div className="chan-study-dec-grid">
          {recentInteresting.map((dec) => {
            const isExec = dec.finalGateStatus === 'EXECUTED';
            return (
              <button
                type="button"
                key={dec.id}
                className={`chan-study-dec-chip ${isExec ? 'exec' : ''}`}
                onClick={() =>
                  onReplayOrder({
                    symbol: dec.symbol,
                    timeframe: dec.timeframe,
                    barTimeMs: dec.closedBarTimeMs,
                    label: `#${dec.id} ${dec.symbol} ${dec.aiAction}`,
                  })
                }
              >
                <span className="dec-top">
                  <b>{displayPair(dec.symbol)}</b>
                  <span>{dec.timeframe} · {dec.aiAction}</span>
                  <small>{dec.finalGateStatus}</small>
                </span>
                <span className="dec-time">
                  {new Date(dec.closedBarTimeMs).toLocaleString(locale, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
