"use client";

import { useMemo } from 'react';
import { Flame, ShieldAlert, Sparkles, TrendingDown, TrendingUp } from 'lucide-react';
import type { Analysis, Candle, Interval } from '@/lib/market-types';
import type { StrokeCenter } from '@/lib/center-layers';
import { evaluateChanFourLights } from '@/lib/chan-divergence';
import { useLanguage } from '@/lib/language';
import { recommendStrategiesForChart, strategyShortCode } from '@/lib/strategy-recommender';
import { priceText } from './terminal-chart';

interface Props {
  symbol?: string;
  candles: Candle[];
  analysis: Analysis | null;
  strokeCenters: StrokeCenter[];
  interval: Interval;
  higherDirection?: 'long' | 'short' | 'neutral';
}

export default function ChanStrategyBar({
  symbol = 'BTCUSDT',
  candles,
  analysis,
  strokeCenters,
  interval,
  higherDirection = 'neutral',
}: Props) {
  const { t } = useLanguage();

  const lights = useMemo(() => {
    if (!analysis || candles.length < 30) return null;
    return evaluateChanFourLights({
      candles,
      strokes: analysis.strokes,
      strokeCenters,
      segmentCenters: analysis.centers,
      macd: analysis.macd,
      dailyDirection: higherDirection,
      donchianN: 45,
    });
  }, [analysis, candles, strokeCenters, higherDirection]);

  const recommendation = useMemo(
    () => recommendStrategiesForChart({ symbol, candles, lights }),
    [symbol, candles, lights],
  );

  if (!lights) return null;

  const centerTone = lights.isJunkTime
    ? 'bad'
    : lights.dualCenter.outsideBothForLong
      ? 'long'
      : lights.dualCenter.outsideBothForShort
        ? 'short'
        : 'neutral';

  const centerText = lights.isJunkTime
    ? t('中枢箱体内（垃圾时间·宜空仓）', 'Inside center (chop · stay flat)')
    : lights.dualCenter.outsideBothForLong
      ? t('双中枢上方（多头结构区）', 'Above both centers (bullish zone)')
      : lights.dualCenter.outsideBothForShort
        ? t('双中枢下方（空头结构区）', 'Below both centers (bearish zone)')
        : t('双中枢分化（观望）', 'Mixed centers (wait)');

  const channelTone = lights.donchian.longBreakout
    ? 'long'
    : lights.donchian.shortBreakout
      ? 'short'
      : 'neutral';

  const channelText = lights.donchian.longBreakout
    ? t(`上破 N45 (${priceText(lights.donchian.upper!)})`, `Break > N45 (${priceText(lights.donchian.upper!)})`)
    : lights.donchian.shortBreakout
      ? t(`下破 N45 (${priceText(lights.donchian.lower!)})`, `Break < N45 (${priceText(lights.donchian.lower!)})`)
      : lights.donchian.halfLow !== null
        ? t(`半通道22低 ${priceText(lights.donchian.halfLow)}`, `Half-22 low ${priceText(lights.donchian.halfLow)}`)
        : t('通道预热中', 'Channel warming up');

  const htfTone = lights.dailyDirection === 'long' ? 'long' : lights.dailyDirection === 'short' ? 'short' : 'neutral';
  const htfText =
    lights.dailyDirection === 'long'
      ? t('高周期偏多', 'HTF bullish')
      : lights.dailyDirection === 'short'
        ? t('高周期偏空', 'HTF bearish')
        : t('高周期中性', 'HTF neutral');

  const regimeText = lights.regime.isHighVolBreakout
    ? lights.regime.trendDirection === 'long'
      ? t('高波突破主升（强窗口）', 'High-vol bullish breakout')
      : t('高波突破主跌（强窗口）', 'High-vol bearish breakout')
    : lights.regime.state === 'trend'
      ? lights.regime.direction === 'long'
        ? t('趋势偏多', 'Uptrend')
        : t('趋势偏空', 'Downtrend')
      : lights.regime.state === 'volatile'
        ? t('无向高波', 'Directionless high vol')
        : lights.regime.state === 'range'
          ? t('震荡盘整', 'Range')
          : t('过渡期', 'Transition');

  const regimeTone = lights.regime.isHighVolBreakout
    ? lights.regime.trendDirection === 'long'
      ? 'long'
      : 'short'
    : lights.regime.state === 'trend'
      ? lights.regime.direction === 'long'
        ? 'long'
        : 'short'
      : 'neutral';

  return (
    <div
      className="chan-strategy-bar"
      data-testid="chan-strategy-bar"
      role="region"
      aria-label={t('C1 缠论四灯场景诊断', 'C1 Chan four-light regime bar')}
    >
      <span className="chan-bar-title">
        {t(`C1 四灯 · ${interval}`, `C1 4-Lights · ${interval}`)}
      </span>
      <span className={`chan-light ${htfTone}`} title={t('更高周期方向过滤', 'Higher-timeframe bias')}>
        <i />
        {htfText}
      </span>
      <span
        className={`chan-light ${centerTone}`}
        title={t('45.5% 时间困在双中枢内部，实证为主要亏损区', 'Price inside centers is the primary chop/loss zone')}
      >
        <i />
        {lights.isJunkTime && <ShieldAlert size={12} aria-hidden="true" />}
        {centerText}
      </span>
      <span className={`chan-light ${channelTone}`} title={t('Donchian(45) 突破与 22 根多头半通道离场位', 'Donchian(45) breakout & 22-bar long half-channel exit')}>
        <i />
        {channelText}
      </span>
      <span className={`chan-light ${regimeTone}`} title={t('已修复 volatile 遮蔽 4h 高波主升/主跌趋势问题', 'Exposes directional high-volatility breakouts separately from choppy volatility')}>
        <i />
        {lights.regime.isHighVolBreakout && <Flame size={12} aria-hidden="true" />}
        {regimeText}
      </span>
      {lights.divergence && (
        <span
          className={`chan-light ${lights.divergence.side === 'long' ? 'long' : 'short'}`}
          title={t(
            `已确认笔级 MACD 面积背驰 · 面积比 ${(lights.divergence.areaRatio * 100).toFixed(0)}%`,
            `Confirmed stroke MACD divergence · area ratio ${(lights.divergence.areaRatio * 100).toFixed(0)}%`,
          )}
        >
          {lights.divergence.side === 'long' ? <TrendingUp size={12} aria-hidden="true" /> : <TrendingDown size={12} aria-hidden="true" />}
          {lights.divergence.side === 'long' ? t('笔底背驰', 'Bull stroke div') : t('笔顶背驰', 'Bear stroke div')}
          {' '}
          {(lights.divergence.areaRatio * 100).toFixed(0)}%
        </span>
      )}
      {lights.trendWindowSide !== 'none' && (
        <span className={`chan-light highlight ${lights.trendWindowSide}`}>
          {lights.trendWindowSide === 'long'
            ? t('四灯共振 · 多', 'All-lights · LONG')
            : t('四灯共振 · 空', 'All-lights · SHORT')}
        </span>
      )}
      <span
        className={`chan-light ${recommendation.tone === 'warn' ? 'bad' : recommendation.tone}`}
        data-testid="chan-strategy-recommendation"
        title={t(
          `${recommendation.archetypeShortZh} · 推荐：${recommendation.recommended.map(strategyShortCode).join('+')} · 禁用：${recommendation.banned.length > 0 ? recommendation.banned.map(strategyShortCode).join('/') : '无'}`,
          `${recommendation.archetypeShortEn} · Recommended: ${recommendation.recommended.map(strategyShortCode).join('+')} · Banned: ${recommendation.banned.length > 0 ? recommendation.banned.map(strategyShortCode).join('/') : 'None'}`,
        )}
      >
        <Sparkles size={12} aria-hidden="true" />
        {t(recommendation.archetypeShortZh, recommendation.archetypeShortEn)}
        {' · '}
        {t(recommendation.liveAdviceZh, recommendation.liveAdviceEn)}
      </span>
    </div>
  );
}
