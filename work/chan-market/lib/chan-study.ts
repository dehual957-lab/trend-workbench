/**
 * 缠论研学与加密货币适配纯函数引擎（只读可视化与教学复盘，零未来函数）。
 *
 * 设计原则：
 *   1. 严格复用 chan.ts (analyze)、center-layers.ts (buildStrokeCenters) 与 chan-divergence.ts，
 *      绝不改动既有策略或实盘模块的任何数学定义。
 *   2. 所有结构、买卖点（1买/2买/3买、1卖/2卖/3卖、P1顺势回踩）与加密 5 维体检均严格因果：
 *      仅使用 confirmedAt <= lastClosedIndex 的历史结构，回放模式下零未来泄漏。
 *   3. 为每个中枢、笔背驰与买卖点生成零基础双语大白话解析与结构失效边界。
 */
import type { Analysis, Candle, Center, Interval, Market, StructureLine } from './market-types.ts';
import type { StrokeCenter } from './center-layers.ts';
import {
  collectStrokeDivergences,
  evaluateDualCenterPosition,
  type DualCenterPosition,
  type StrokeDivergenceSignal,
} from './chan-divergence.ts';
import {
  recommendStrategiesForChart,
  type CoinArchetypeCode,
} from './strategy-recommender.ts';

export type StudyLayerMode = 'dual' | 'teaching' | 'crypto';
export type StudyPointKind = '1B' | '2B' | '3B' | '1S' | '2S' | '3S' | 'P1B' | 'P1S';
export type CryptoVerdict = 'PASS' | 'WARN' | 'FILTERED';
export type CenterLifecycle = 'NEWBORN' | 'EXTENDING' | 'EXPANDING' | 'BROKEN';

export interface StudyPointFilter {
  show1BS: boolean;
  show2BS: boolean;
  show3BS: boolean;
  showP1: boolean;
  showDiv: boolean;
}

export const DEFAULT_STUDY_FILTER: StudyPointFilter = {
  show1BS: true,
  show2BS: true,
  show3BS: true,
  showP1: true,
  showDiv: true,
};

export interface StudyCenterDetail {
  id: string;
  layer: 'stroke' | 'segment';
  sequence: number;
  low: number;
  high: number;
  startIndex: number;
  endIndex: number;
  formationEndIndex: number;
  formedAt: number;
  startTime: number;
  endTime: number;
  lifecycle: CenterLifecycle;
  lifecycleLabelZh: string;
  lifecycleLabelEn: string;
  constituentCount: number;
  ageSinceFormedBars: number;
  isFresh: boolean;
  plainTitleZh: string;
  plainTitleEn: string;
  plainDetailZh: string;
  plainDetailEn: string;
  invalidationZh: string;
  invalidationEn: string;
  cryptoHintZh: string;
  cryptoHintEn: string;
}

export interface CryptoCheckItem {
  key: 'timeframe' | 'archetype' | 'stopWick' | 'freshness' | 'htf';
  labelZh: string;
  labelEn: string;
  status: CryptoVerdict;
  detailZh: string;
  detailEn: string;
}

export interface StudyBuySellPoint {
  id: string;
  kind: StudyPointKind;
  side: 'long' | 'short';
  extremeIndex: number;
  extremeTime: number;
  barIndex: number;
  confirmedTime: number;
  price: number;
  invalidationPrice: number;
  cryptoStopPrice: number;
  atr14: number | null;
  centerId: string | null;
  centerRange: { low: number; high: number; isFresh: boolean; ageBars: number } | null;
  cryptoVerdict: CryptoVerdict;
  cryptoChecks: CryptoCheckItem[];
  shortLabelZh: string;
  shortLabelEn: string;
  titleZh: string;
  titleEn: string;
  whyFormedZh: string;
  whyFormedEn: string;
  howCalculatedZh: string;
  howCalculatedEn: string;
  invalidationZh: string;
  invalidationEn: string;
  cryptoAdviceZh: string;
  cryptoAdviceEn: string;
}

export interface StudyDivergenceItem {
  id: string;
  side: 'long' | 'short';
  kind: StrokeDivergenceSignal['kind'];
  extremeIndex: number;
  extremeTime: number;
  confirmedAt: number;
  confirmedTime: number;
  extremePrice: number;
  areaRatio: number;
  peakRatio: number;
  titleZh: string;
  titleEn: string;
  whyFormedZh: string;
  whyFormedEn: string;
  cryptoAdviceZh: string;
  cryptoAdviceEn: string;
}

export interface StudySummary {
  headlineZh: string;
  headlineEn: string;
  statusTone: 'long' | 'short' | 'warn' | 'neutral';
  bulletsZh: string[];
  bulletsEn: string[];
}

export interface StudySnapshot {
  symbol: string;
  market: Market;
  interval: Interval;
  archetype: CoinArchetypeCode;
  archetypeLabelZh: string;
  archetypeLabelEn: string;
  higherDirection: 'long' | 'short' | 'neutral';
  atr14: number | null;
  atrPct: number | null;
  dualCenter: DualCenterPosition;
  centers: StudyCenterDetail[];
  points: StudyBuySellPoint[];
  divergences: StudyDivergenceItem[];
  summary: StudySummary;
}

export const FRESH_CENTER_MAX_BARS = 36;

function fmtPrice(n: number): string {
  if (!Number.isFinite(n)) return '—';
  const decimals = n === 0 ? 2 : Math.min(8, Math.max(2, 4 - Math.floor(Math.log10(Math.abs(n)))));
  return n.toLocaleString('en-US', {
    minimumFractionDigits: Math.min(decimals, n < 1 ? 4 : 2),
    maximumFractionDigits: decimals,
  });
}

/** 严格因果 Wilder ATR14（只读已闭合 K 线）。 */
export function computeWilderAtr14Series(candles: readonly Candle[]): number[] {
  const out = Array<number>(candles.length).fill(Number.NaN);
  if (candles.length <= 14) return out;
  const decay = 13 / 14;
  let atr = 0;
  for (let i = 1; i < candles.length; i += 1) {
    const prev = candles[i - 1]!;
    const curr = candles[i]!;
    const tr = Math.max(
      curr.high - curr.low,
      Math.abs(curr.high - prev.close),
      Math.abs(curr.low - prev.close),
    );
    if (i <= 14) atr += tr / 14;
    else atr = atr * decay + tr / 14;
    if (i >= 14) out[i] = atr;
  }
  return out;
}

function lineBounds(line: StructureLine): { low: number; high: number } {
  return {
    low: Math.min(line.from.price, line.to.price),
    high: Math.max(line.from.price, line.to.price),
  };
}

function overlapsRange(a: { low: number; high: number }, b: { low: number; high: number }): boolean {
  return Math.max(a.low, b.low) <= Math.min(a.high, b.high);
}

function lifecycleLabels(lc: CenterLifecycle): { zh: string; en: string } {
  switch (lc) {
    case 'NEWBORN':
      return { zh: '新生中枢', en: 'Newborn' };
    case 'EXTENDING':
      return { zh: '延伸震荡中', en: 'Extending' };
    case 'EXPANDING':
      return { zh: '扩展放大中', en: 'Expanding' };
    case 'BROKEN':
      return { zh: '已离开破坏', en: 'Broken' };
  }
}

function buildCenterDetails(input: {
  candles: readonly Candle[];
  strokes: readonly StructureLine[];
  segments: readonly StructureLine[];
  strokeCenters: readonly StrokeCenter[];
  segmentCenters: readonly Center[];
  lastIdx: number;
}): StudyCenterDetail[] {
  const { candles, strokes, segments, strokeCenters, segmentCenters, lastIdx } = input;
  const out: StudyCenterDetail[] = [];

  const visibleStroke = strokeCenters
    .filter((c) => c.formedAt <= lastIdx)
    .sort((a, b) => a.startIndex - b.startIndex);

  for (let i = 0; i < visibleStroke.length; i += 1) {
    const c = visibleStroke[i]!;
    const prev = i > 0 ? visibleStroke[i - 1]! : null;
    const constituentCount = strokes.filter(
      (s) => s.confirmed && s.from.index >= c.startIndex && s.to.index <= c.endIndex && overlapsRange(lineBounds(s), c),
    ).length;

    let lifecycle: CenterLifecycle = 'NEWBORN';
    if (c.status === 'broken') lifecycle = 'BROKEN';
    else if (prev && prev.status !== 'broken' && overlapsRange(prev, c)) lifecycle = 'EXPANDING';
    else if (constituentCount > 3) lifecycle = 'EXTENDING';

    const labels = lifecycleLabels(lifecycle);
    const ageSinceFormedBars = Math.max(0, lastIdx - c.formationEndIndex);
    const isFresh = lifecycle !== 'BROKEN' && ageSinceFormedBars <= FRESH_CENTER_MAX_BARS;
    const endTime = candles[Math.min(c.endIndex, lastIdx)]?.time ?? c.startTime;

    out.push({
      id: `stroke:${c.id}`,
      layer: 'stroke',
      sequence: c.sequence,
      low: c.low,
      high: c.high,
      startIndex: c.startIndex,
      endIndex: c.endIndex,
      formationEndIndex: c.formationEndIndex,
      formedAt: c.formedAt,
      startTime: c.startTime,
      endTime,
      lifecycle,
      lifecycleLabelZh: labels.zh,
      lifecycleLabelEn: labels.en,
      constituentCount: Math.max(3, constituentCount),
      ageSinceFormedBars,
      isFresh,
      plainTitleZh: `笔中枢 #${c.sequence}（${labels.zh}${isFresh ? ' · 新鲜' : ''}）`,
      plainTitleEn: `Stroke Center #${c.sequence} (${labels.en}${isFresh ? ' · Fresh' : ''})`,
      plainDetailZh: `由 ${Math.max(3, constituentCount)} 根连续已确认笔的重叠价格构成箱体 [下沿 ZD=${fmtPrice(c.low)}，上沿 ZG=${fmtPrice(c.high)}]。这是多空双方最近反复换手争夺的核心筹码区。`,
      plainDetailEn: `Built from ${Math.max(3, constituentCount)} overlapping confirmed strokes between ZD=${fmtPrice(c.low)} and ZG=${fmtPrice(c.high)}.`,
      invalidationZh: `收盘有效站稳上沿 ${fmtPrice(c.high)} 上方视为多头脱离，有效跌破下沿 ${fmtPrice(c.low)} 下方视为空头脱离；若后续回踩不回箱体则演化为三买/三卖。`,
      invalidationEn: `Sustained departure above ${fmtPrice(c.high)} or below ${fmtPrice(c.low)} ends consolidation; first retest holding outside forms 3B/3S.`,
      cryptoHintZh:
        lifecycle === 'BROKEN'
          ? '该中枢已被后续走势彻底离开，只作历史结构参考或等待新中枢生成。'
          : isFresh
            ? `形成仅 ${ageSinceFormedBars} 根 K 线（≤36 根新鲜期），中枢边缘回踩/突破往往质量较高；切忌在箱体内部来回追单。`
            : `已持续 ${ageSinceFormedBars} 根 K 线（偏老箱体），多空分歧钝化，需等明确走出盒子外再做顺势单。`,
      cryptoHintEn:
        lifecycle === 'BROKEN'
          ? 'Broken center; kept for structural reference.'
          : isFresh
            ? `Fresh active center (${ageSinceFormedBars} bars <= 36). Avoid chopping inside the box.`
            : `Aging center (${ageSinceFormedBars} bars > 36); wait for a clean exit outside the box.`,
    });
  }

  const visibleSegment = segmentCenters
    .filter((c) => c.endIndex <= lastIdx)
    .sort((a, b) => a.startIndex - b.startIndex);

  for (let i = 0; i < visibleSegment.length; i += 1) {
    const c = visibleSegment[i]!;
    const prev = i > 0 ? visibleSegment[i - 1]! : null;
    const constituentSegments = segments.filter(
      (s) => s.confirmed && s.from.index >= c.startIndex && s.to.index <= c.endIndex && overlapsRange(lineBounds(s), c),
    );
    const constituentCount = Math.max(3, constituentSegments.length);
    const formationEndIndex = constituentSegments[2]?.to.index ?? c.endIndex;

    let lifecycle: CenterLifecycle = 'NEWBORN';
    if (c.status === 'broken') lifecycle = 'BROKEN';
    else if (prev && prev.status !== 'broken' && overlapsRange(prev, c)) lifecycle = 'EXPANDING';
    else if (constituentCount > 3) lifecycle = 'EXTENDING';

    const labels = lifecycleLabels(lifecycle);
    const ageSinceFormedBars = Math.max(0, lastIdx - formationEndIndex);
    const isFresh = lifecycle !== 'BROKEN' && ageSinceFormedBars <= FRESH_CENTER_MAX_BARS;

    out.push({
      id: `segment:${i + 1}:${c.startIndex}:${c.endIndex}`,
      layer: 'segment',
      sequence: i + 1,
      low: c.low,
      high: c.high,
      startIndex: c.startIndex,
      endIndex: c.endIndex,
      formationEndIndex,
      formedAt: c.endIndex,
      startTime: candles[c.startIndex]?.time ?? 0,
      endTime: candles[Math.min(c.endIndex, lastIdx)]?.time ?? 0,
      lifecycle,
      lifecycleLabelZh: labels.zh,
      lifecycleLabelEn: labels.en,
      constituentCount,
      ageSinceFormedBars,
      isFresh,
      plainTitleZh: `线段中枢 #${i + 1}（${labels.zh}）`,
      plainTitleEn: `Segment Center #${i + 1} (${labels.en})`,
      plainDetailZh: `更大一级的大箱体 [ZD=${fmtPrice(c.low)}，ZG=${fmtPrice(c.high)}]，代表主周期上的大筹码密集区。`,
      plainDetailEn: `Higher-level segment box [ZD=${fmtPrice(c.low)}, ZG=${fmtPrice(c.high)}] representing major liquidity consolidation.`,
      invalidationZh: `大箱体上下沿是中长期强支撑/强阻力；只有在双中枢（笔中枢+线段中枢）同时被走出后，单边行情才算彻底打开空间。`,
      invalidationEn: `Major structural support/resistance; best trends unfold once price exits both stroke and segment centers.`,
      cryptoHintZh:
        lifecycle === 'BROKEN'
          ? '大中枢已被破坏离开，观察其边缘是否成为后续大级别回踩支撑/压力。'
          : '加密货币 45% 的时间困在箱体内，大盒子内部切忌重仓追涨杀跌。',
      cryptoHintEn: 'Crypto spends ~45% of time inside boxes; stay patient inside segment centers.',
    });
  }

  return out;
}

function evaluateCryptoChecks(input: {
  market: Market;
  interval: Interval;
  archetype: CoinArchetypeCode;
  kind: StudyPointKind;
  side: 'long' | 'short';
  price: number;
  invalidationPrice: number;
  atr14: number | null;
  higherDirection: 'long' | 'short' | 'neutral';
  centerDetail: StudyCenterDetail | null;
}): { verdict: CryptoVerdict; checks: CryptoCheckItem[]; cryptoStopPrice: number; adviceZh: string; adviceEn: string } {
  const { market, interval, archetype, kind, side, price, invalidationPrice, atr14, higherDirection, centerDetail } = input;
  const checks: CryptoCheckItem[] = [];

  // 1. 周期适配性
  if (interval === '1m' || interval === '5m' || interval === '15m') {
    checks.push({
      key: 'timeframe',
      labelZh: '周期摩擦检验',
      labelEn: 'Timeframe friction',
      status: 'FILTERED',
      detailZh: `${interval} 周期单边手续费+滑点会吞掉大量波动（5年实证 30/30 组负期望），严禁独立用于实盘开单，仅作看盘细节参考。`,
      detailEn: `${interval} has negative expectancy under perp fees/slippage; study only, do not trade standalone.`,
    });
  } else if (interval === '30m' || interval === '1h') {
    checks.push({
      key: 'timeframe',
      labelZh: '周期噪声检验',
      labelEn: 'Timeframe noise',
      status: 'WARN',
      detailZh: `${interval} 周期噪声较多，单独操作易被洗盘；建议先切到 4h 确认大结构，再把 1h 当作“区间套”精细扳机。`,
      detailEn: `${interval} is noisy standalone; use primarily as a 1h trigger inside 4h structure.`,
    });
  } else {
    checks.push({
      key: 'timeframe',
      labelZh: '黄金周期检验',
      labelEn: 'Golden timeframe',
      status: 'PASS',
      detailZh: `${interval} 周期信噪比高、交易成本占比低，是加密货币缠论实战的主战场。`,
      detailEn: `${interval} offers clean signal-to-noise and low fee drag.`,
    });
  }

  // 2. 币种性格分型匹配（仅加密市场细分 A/B/C/D）
  if (market === 'crypto') {
    if ((kind === '3B' || kind === '3S') && archetype === 'D_MEAN_REVERT') {
      checks.push({
        key: 'archetype',
        labelZh: '币种性格分型',
        labelEn: 'Coin DNA match',
        status: 'FILTERED',
        detailZh: '当前币种属 D 类强均值回归，突破后极易假破回抽；5 年实证禁用三买/三卖追单，建议改等 P1 中枢边缘回踩。',
        detailEn: 'D-class mean-reverting coin: breakout 3B/3S often whipsaws; prefer P1 pullback.',
      });
    } else if ((kind === '3B' || kind === '3S') && archetype === 'C_HIGHVOL_BETA') {
      checks.push({
        key: 'archetype',
        labelZh: '币种性格分型',
        labelEn: 'Coin DNA match',
        status: 'WARN',
        detailZh: 'C 类高波币妖针多，直接做 4h 裸三买曾出现盲测大回撤；需等站稳 VWAP 或用 1h 区间套（C4）缩窄止损。',
        detailEn: 'C-class high-vol coin: naked 3B is prone to fakeouts; confirm with VWAP or 1h C4.',
      });
    } else if (kind === 'P1B' || kind === 'P1S') {
      if (archetype === 'C_HIGHVOL_BETA') {
        checks.push({
          key: 'archetype',
          labelZh: '币种性格分型',
          labelEn: 'Coin DNA match',
          status: 'FILTERED',
          detailZh: 'C 类超高波币回撤深、插针猛，5 年多策略路由建议禁用 P1，改用 C4 区间套或 C1。',
          detailEn: 'P1 is disabled on C-class high-vol coins; prefer C4 or C1.',
        });
      } else {
        checks.push({
          key: 'archetype',
          labelZh: '币种性格分型',
          labelEn: 'Coin DNA match',
          status: 'PASS',
          detailZh: '顺日线大趋势在 4h 中枢边缘狙击（P1），对 D 类币 5/5 全正、A 类 4/5 正期望。',
          detailEn: 'P1 pullback matches this coin archetype (5/5 positive on D-class, 4/5 on A-class).',
        });
      }
    } else if (kind === '1B' || kind === '1S') {
      checks.push({
        key: 'archetype',
        labelZh: '拐点背驰定位',
        labelEn: 'Divergence role',
        status: 'WARN',
        detailZh: '加密单边行情经常“背了又背”，一买/一卖左摸拐点只适合教学观察或 ≥3R 浮盈时减半锁利，不建议重仓盲目抄底摸顶。',
        detailEn: 'Crypto trends often diverge repeatedly; treat 1B/1S as profit-trim alerts rather than blind reversal bets.',
      });
    } else {
      checks.push({
        key: 'archetype',
        labelZh: '二买/二卖确认',
        labelEn: '2B/2S confirmation',
        status: 'WARN',
        detailZh: '4h 右侧二买/二卖笔确认滞后较明显，需确认价格已脱离老中枢且顺应日线趋势再介入。',
        detailEn: '4h 2B/2S confirmation has lag; ensure price clears prior center and aligns with daily trend.',
      });
    }
  }

  // 3. ATR 抗插针止损带检验
  const atrMult = kind === 'P1B' || kind === 'P1S' ? 1.8 : 2.0;
  const fallbackStop = invalidationPrice;
  const cryptoStopPrice =
    atr14 !== null && atr14 > 0
      ? side === 'long'
        ? Math.min(invalidationPrice, price - atrMult * atr14)
        : Math.max(invalidationPrice, price + atrMult * atr14)
      : fallbackStop;

  if (atr14 !== null && atr14 > 0) {
    const structDist = Math.abs(price - invalidationPrice);
    const ratio = structDist / atr14;
    if (ratio < 1.5) {
      checks.push({
        key: 'stopWick',
        labelZh: 'ATR 抗插针校验',
        labelEn: 'ATR wick survival',
        status: 'WARN',
        detailZh: `传统结构失效位距入场仅 ${ratio.toFixed(2)}×ATR14（<1.5×），极易被单根影线扫爆；加密实战需按 ${atrMult}×ATR 放宽至 ${fmtPrice(cryptoStopPrice)} 并反推减仓以锁死单笔风险。`,
        detailEn: `Raw stop is only ${ratio.toFixed(2)}×ATR (<1.5×); widen to ${atrMult}×ATR (${fmtPrice(cryptoStopPrice)}) and size down by risk.`,
      });
    } else {
      checks.push({
        key: 'stopWick',
        labelZh: 'ATR 抗插针校验',
        labelEn: 'ATR wick survival',
        status: 'PASS',
        detailZh: `结构止损宽度达 ${ratio.toFixed(2)}×ATR14，配合 ${atrMult}×ATR 安全垫（${fmtPrice(cryptoStopPrice)}）不易被常规毛刺打损。`,
        detailEn: `Stop distance (${ratio.toFixed(2)}×ATR) clears typical wick noise; crypto pad ${fmtPrice(cryptoStopPrice)}.`,
      });
    }
  }

  // 4. 高周期方向一致性
  if (higherDirection === 'neutral') {
    checks.push({
      key: 'htf',
      labelZh: '高周期大势',
      labelEn: 'Higher-TF bias',
      status: 'WARN',
      detailZh: '高周期目前中性，缺少顺风推力，宜轻仓或等待大方向明朗。',
      detailEn: 'Higher timeframe is neutral; treat cautiously.',
    });
  } else if (higherDirection !== side) {
    checks.push({
      key: 'htf',
      labelZh: '高周期大势',
      labelEn: 'Higher-TF bias',
      status: 'FILTERED',
      detailZh: `逆大势信号！当前高周期偏${higherDirection === 'long' ? '多' : '空'}，此处做${side === 'long' ? '多' : '空'}属于逆大周期接飞刀。`,
      detailEn: `Counter-trend vs higher timeframe (${higherDirection}); blocked by trend alignment rule.`,
    });
  } else {
    checks.push({
      key: 'htf',
      labelZh: '高周期大势',
      labelEn: 'Higher-TF bias',
      status: 'PASS',
      detailZh: `与高周期（${higherDirection === 'long' ? '偏多' : '偏空'}）完全同向，符合“顺大势、逆小势回踩”原则。`,
      detailEn: `Aligned with higher timeframe (${higherDirection}).`,
    });
  }

  // 5. 中枢新鲜度
  if (centerDetail) {
    if (centerDetail.ageSinceFormedBars <= FRESH_CENTER_MAX_BARS) {
      checks.push({
        key: 'freshness',
        labelZh: '中枢新鲜度',
        labelEn: 'Center freshness',
        status: 'PASS',
        detailZh: `关联中枢形成至今 ${centerDetail.ageSinceFormedBars} 根（≤36 根新鲜黄金期），回测表现显著优于老旧中枢。`,
        detailEn: `Linked center age is ${centerDetail.ageSinceFormedBars} bars (<= 36 fresh window).`,
      });
    } else {
      checks.push({
        key: 'freshness',
        labelZh: '中枢新鲜度',
        labelEn: 'Center freshness',
        status: 'WARN',
        detailZh: `关联中枢已存在 ${centerDetail.ageSinceFormedBars} 根（>36 根偏老），结构动能可能钝化。`,
        detailEn: `Linked center is aging (${centerDetail.ageSinceFormedBars} bars > 36).`,
      });
    }
  }

  const hasFiltered = checks.some((c) => c.status === 'FILTERED');
  const hasWarn = checks.some((c) => c.status === 'WARN');
  const verdict: CryptoVerdict = hasFiltered ? 'FILTERED' : hasWarn ? 'WARN' : 'PASS';
  const blocking = checks.filter((c) => c.status === 'FILTERED').map((c) => c.labelZh);
  const warnings = checks.filter((c) => c.status === 'WARN').map((c) => c.labelZh);

  const adviceZh =
    verdict === 'PASS'
      ? `加密 5 维体检全绿放行：顺大周期、周期摩擦低、且契合当前币种性格，建议用 ${atrMult}×ATR 止损位 ${fmtPrice(cryptoStopPrice)} 做以损定仓。`
      : verdict === 'FILTERED'
        ? `加密实战建议拦截（未过：${blocking.join('、')}）：虽然符合传统缠论几何形态，但在加密货币实证中属于高风险陷阱，只作教学对照。`
        : `加密实战提示谨慎（注意：${warnings.join('、')}）：建议叠加高周期同向与 VWAP/主动买盘确认，并采用 ${fmtPrice(cryptoStopPrice)} 宽止损防插针。`;

  const adviceEn =
    verdict === 'PASS'
      ? `All crypto filters passed. Use ATR-padded stop ${fmtPrice(cryptoStopPrice)} with risk-based sizing.`
      : verdict === 'FILTERED'
        ? `Filtered out in crypto adaptation (${checks.filter((c) => c.status === 'FILTERED').map((c) => c.labelEn).join(', ')}).`
        : `Proceed with caution (${checks.filter((c) => c.status === 'WARN').map((c) => c.labelEn).join(', ')}); prefer ATR stop ${fmtPrice(cryptoStopPrice)}.`;

  return { verdict, checks, cryptoStopPrice, adviceZh, adviceEn };
}

export function buildChanStudySnapshot(input: {
  symbol: string;
  market: Market;
  interval: Interval;
  candles: readonly Candle[];
  analysis: Analysis | null;
  strokeCenters: readonly StrokeCenter[];
  higherDirection?: 'long' | 'short' | 'neutral';
}): StudySnapshot | null {
  const { symbol, market, interval, candles, analysis, strokeCenters } = input;
  const closed = candles.filter((c) => c.closed !== false);
  if (!analysis || closed.length < 15) return null;

  const lastIdx = closed.length - 1;
  const lastBar = closed[lastIdx]!;
  const atrSeries = computeWilderAtr14Series(closed);
  const latestAtr = Number.isFinite(atrSeries[lastIdx]) ? atrSeries[lastIdx]! : null;
  const atrPct = latestAtr !== null && lastBar.close > 0 ? (latestAtr / lastBar.close) * 100 : null;
  const higherDirection = input.higherDirection ?? analysis.confluence?.higher.direction ?? 'neutral';

  const dualCenter = evaluateDualCenterPosition(lastBar.close, strokeCenters, analysis.centers, lastIdx);
  const rec = recommendStrategiesForChart({ symbol, candles: closed, lights: null });

  const confirmedStrokes = analysis.strokes.filter(
    (s) => s.confirmed === true && s.confirmedAt <= lastIdx && s.to.index <= lastIdx,
  );
  const confirmedSegments = analysis.segments.filter(
    (s) => s.confirmed === true && s.confirmedAt <= lastIdx && s.to.index <= lastIdx,
  );

  const centers = buildCenterDetails({
    candles: closed,
    strokes: confirmedStrokes,
    segments: confirmedSegments,
    strokeCenters,
    segmentCenters: analysis.centers,
    lastIdx,
  });

  const strokeCenterBySeq = new Map<number, StudyCenterDetail>();
  for (const cd of centers) {
    if (cd.layer === 'stroke') strokeCenterBySeq.set(cd.sequence, cd);
  }

  const rawDivs = collectStrokeDivergences(confirmedStrokes, strokeCenters, closed, analysis.macd);
  const divergences: StudyDivergenceItem[] = rawDivs.map((d, idx) => ({
    id: `div:${d.side}:${d.extremeIndex}:${d.confirmedAt}:${idx}`,
    side: d.side,
    kind: d.kind,
    extremeIndex: d.extremeIndex,
    extremeTime: d.extremeTime,
    confirmedAt: d.confirmedAt,
    confirmedTime: d.confirmedTime,
    extremePrice: d.extremePrice,
    areaRatio: d.areaRatio,
    peakRatio: d.peakRatio,
    titleZh: d.side === 'long' ? '笔底背驰（下跌力度衰竭）' : '笔顶背驰（上涨力度衰竭）',
    titleEn: d.side === 'long' ? 'Bullish Stroke Divergence' : 'Bearish Stroke Divergence',
    whyFormedZh: `同向新${d.side === 'long' ? '低' : '高'}价 ${fmtPrice(d.extremePrice)}，但该笔内价格归一化 MACD 柱面积仅为前一段的 ${(d.areaRatio * 100).toFixed(0)}%（峰值比 ${(d.peakRatio * 100).toFixed(0)}%），属于${d.kind === 'trend-stroke-div' ? '两个同向中枢后的趋势背驰' : '中枢盘整背驰'}。`,
    whyFormedEn: `Price reached ${fmtPrice(d.extremePrice)} while normalized MACD area shrank to ${(d.areaRatio * 100).toFixed(0)}% of the prior same-direction stroke.`,
    cryptoAdviceZh: '实证经验：加密单边极易“背了又背”，最稳健用法是在顺势单浮盈 ≥3R 后作为“半仓减仓锁利”警报，不建议单凭背驰重仓反手抄底/摸顶。',
    cryptoAdviceEn: 'Best used as a >=3R profit-trim signal rather than blind counter-trend reversal.',
  }));

  const points: StudyBuySellPoint[] = [];
  const seenPointIds = new Set<string>();
  const pushPoint = (pt: StudyBuySellPoint) => {
    if (seenPointIds.has(pt.id)) return;
    seenPointIds.add(pt.id);
    points.push(pt);
  };

  // 1. 1买 / 1卖（基于因果笔背驰）+ 2买 / 2卖（后续次笔回踩/反抽不破极值）
  for (const div of rawDivs) {
    const kind1: StudyPointKind = div.side === 'long' ? '1B' : '1S';
    const atrAtBar = Number.isFinite(atrSeries[div.confirmedAt]) ? atrSeries[div.confirmedAt]! : latestAtr;
    const nearestCenter =
      centers
        .filter((c) => c.layer === 'stroke' && c.formedAt <= div.confirmedAt)
        .sort((a, b) => b.endIndex - a.endIndex)[0] ?? null;

    const eval1 = evaluateCryptoChecks({
      market,
      interval,
      archetype: rec.archetype,
      kind: kind1,
      side: div.side,
      price: div.extremePrice,
      invalidationPrice: div.extremePrice,
      atr14: atrAtBar,
      higherDirection,
      centerDetail: nearestCenter,
    });

    pushPoint({
      id: `${kind1}:${div.extremeIndex}:${div.confirmedAt}`,
      kind: kind1,
      side: div.side,
      extremeIndex: div.extremeIndex,
      extremeTime: div.extremeTime,
      barIndex: div.confirmedAt,
      confirmedTime: div.confirmedTime,
      price: div.extremePrice,
      invalidationPrice: div.extremePrice,
      cryptoStopPrice: eval1.cryptoStopPrice,
      atr14: atrAtBar,
      centerId: nearestCenter?.id ?? null,
      centerRange: nearestCenter
        ? { low: nearestCenter.low, high: nearestCenter.high, isFresh: nearestCenter.isFresh, ageBars: nearestCenter.ageSinceFormedBars }
        : null,
      cryptoVerdict: eval1.verdict,
      cryptoChecks: eval1.checks,
      shortLabelZh: div.side === 'long' ? '1买' : '1卖',
      shortLabelEn: div.side === 'long' ? '1B' : '1S',
      titleZh: div.side === 'long' ? '第一类买点（一买 · 底背驰）' : '第一类卖点（一卖 · 顶背驰）',
      titleEn: div.side === 'long' ? '1st Buy Point (1B · Divergence)' : '1st Sell Point (1S · Divergence)',
      whyFormedZh: `价格创出阶段性${div.side === 'long' ? '新低' : '新高'} ${fmtPrice(div.extremePrice)}，但 MACD 动能面积缩水至前同向笔的 ${(div.areaRatio * 100).toFixed(0)}%，${div.kind === 'trend-stroke-div' ? '构成趋势末端背驰拐点' : '构成盘整力度减弱拐点'}。`,
      whyFormedEn: `New ${div.side === 'long' ? 'low' : 'high'} at ${fmtPrice(div.extremePrice)} with normalized MACD area down to ${(div.areaRatio * 100).toFixed(0)}%.`,
      howCalculatedZh: `比较最近两根同向已确认笔的价格极值与归一化 MACD 同向柱面积（面积比 ${(div.areaRatio * 100).toFixed(0)}% ≤ 78%），在反向次笔确立分型（索引 #${div.confirmedAt}）后正式确认，绝无未来函数。`,
      howCalculatedEn: `Compares consecutive same-direction strokes using price-normalized MACD histogram area (${(div.areaRatio * 100).toFixed(0)}% <= 78%), confirmed at bar #${div.confirmedAt}.`,
      invalidationZh: `若后续价格再次${div.side === 'long' ? '跌破' : '升破'} ${fmtPrice(div.extremePrice)} 且动能重新放大，说明发生“背了又背”，该一${div.side === 'long' ? '买' : '卖'}失效。`,
      invalidationEn: `Invalidated if price breaks ${fmtPrice(div.extremePrice)} with renewed momentum.`,
      cryptoAdviceZh: eval1.adviceZh,
      cryptoAdviceEn: eval1.adviceEn,
    });

    // 查找紧跟在 1B/1S 极值后的两根确认笔，判定 2B / 2S
    const strokePos = confirmedStrokes.findIndex((s) => s.to.index === div.extremeIndex);
    if (strokePos >= 0 && strokePos + 2 < confirmedStrokes.length) {
      const bounce = confirmedStrokes[strokePos + 1]!;
      const retest = confirmedStrokes[strokePos + 2]!;
      const valid2B =
        div.side === 'long' &&
        bounce.direction === 'up' &&
        retest.direction === 'down' &&
        retest.to.price > div.extremePrice;
      const valid2S =
        div.side === 'short' &&
        bounce.direction === 'down' &&
        retest.direction === 'up' &&
        retest.to.price < div.extremePrice;

      if (valid2B || valid2S) {
        const kind2: StudyPointKind = div.side === 'long' ? '2B' : '2S';
        const atr2 = Number.isFinite(atrSeries[retest.confirmedAt]) ? atrSeries[retest.confirmedAt]! : latestAtr;
        const eval2 = evaluateCryptoChecks({
          market,
          interval,
          archetype: rec.archetype,
          kind: kind2,
          side: div.side,
          price: retest.to.price,
          invalidationPrice: div.extremePrice,
          atr14: atr2,
          higherDirection,
          centerDetail: nearestCenter,
        });

        pushPoint({
          id: `${kind2}:${retest.to.index}:${retest.confirmedAt}`,
          kind: kind2,
          side: div.side,
          extremeIndex: retest.to.index,
          extremeTime: retest.to.time,
          barIndex: retest.confirmedAt,
          confirmedTime: closed[retest.confirmedAt]?.time ?? retest.to.time,
          price: retest.to.price,
          invalidationPrice: div.extremePrice,
          cryptoStopPrice: eval2.cryptoStopPrice,
          atr14: atr2,
          centerId: nearestCenter?.id ?? null,
          centerRange: nearestCenter
            ? { low: nearestCenter.low, high: nearestCenter.high, isFresh: nearestCenter.isFresh, ageBars: nearestCenter.ageSinceFormedBars }
            : null,
          cryptoVerdict: eval2.verdict,
          cryptoChecks: eval2.checks,
          shortLabelZh: div.side === 'long' ? '2买' : '2卖',
          shortLabelEn: div.side === 'long' ? '2B' : '2S',
          titleZh: div.side === 'long' ? '第二类买点（二买 · 不创新低）' : '第二类卖点（二卖 · 不创新高）',
          titleEn: div.side === 'long' ? '2nd Buy Point (2B · Higher Low)' : '2nd Sell Point (2S · Lower High)',
          whyFormedZh:
            div.side === 'long'
              ? `一买（${fmtPrice(div.extremePrice)}）反弹至 ${fmtPrice(bounce.to.price)} 后，再次回踩只跌到 ${fmtPrice(retest.to.price)} 便止跌回升，确认买盘守住了前低。`
              : `一卖（${fmtPrice(div.extremePrice)}）下杀至 ${fmtPrice(bounce.to.price)} 后，反抽最高仅摸到 ${fmtPrice(retest.to.price)} 便受阻回落，确认空头压制前高。`,
          whyFormedEn:
            div.side === 'long'
              ? `After 1B (${fmtPrice(div.extremePrice)}), pullback held at ${fmtPrice(retest.to.price)} > prior low.`
              : `After 1S (${fmtPrice(div.extremePrice)}), rebound failed at ${fmtPrice(retest.to.price)} < prior high.`,
          howCalculatedZh: `在一买/一卖确认后跟踪第 1 根反向笔与第 2 根回试笔，检查回试终点是否严格未破一买/一卖极值（${fmtPrice(div.extremePrice)}）。`,
          howCalculatedEn: `Tracks the bounce + retest strokes following 1B/1S and verifies the extreme ${fmtPrice(div.extremePrice)} held.`,
          invalidationZh: `若价格后续${div.side === 'long' ? '跌破一买最低点' : '升破一卖最高点'} ${fmtPrice(div.extremePrice)}，则本次二次确认结构失效。`,
          invalidationEn: `Invalidated if price breaks ${fmtPrice(div.extremePrice)}.`,
          cryptoAdviceZh: eval2.adviceZh,
          cryptoAdviceEn: eval2.adviceEn,
        });
      }
    }
  }

  // 2. 3买 / 3卖（笔中枢被彻底离开后，第一根完全停留在中枢外部的反向笔）
  for (const sc of strokeCenters) {
    if (sc.formedAt > lastIdx || sc.status !== 'broken') continue;
    const departureStroke = confirmedStrokes.find(
      (s) => s.from.index >= sc.endIndex && !overlapsRange(lineBounds(s), sc),
    );
    if (!departureStroke) continue;
    const cd = strokeCenterBySeq.get(sc.sequence) ?? null;
    const b = lineBounds(departureStroke);
    const is3B = departureStroke.direction === 'down' && b.low > sc.high;
    const is3S = departureStroke.direction === 'up' && b.high < sc.low;
    if (!is3B && !is3S) continue;

    const side: 'long' | 'short' = is3B ? 'long' : 'short';
    const kind3: StudyPointKind = is3B ? '3B' : '3S';
    const invalidation = is3B ? sc.high : sc.low;
    const atr3 = Number.isFinite(atrSeries[departureStroke.confirmedAt]) ? atrSeries[departureStroke.confirmedAt]! : latestAtr;
    const eval3 = evaluateCryptoChecks({
      market,
      interval,
      archetype: rec.archetype,
      kind: kind3,
      side,
      price: departureStroke.to.price,
      invalidationPrice: invalidation,
      atr14: atr3,
      higherDirection,
      centerDetail: cd,
    });

    pushPoint({
      id: `${kind3}:${sc.sequence}:${departureStroke.to.index}`,
      kind: kind3,
      side,
      extremeIndex: departureStroke.to.index,
      extremeTime: departureStroke.to.time,
      barIndex: departureStroke.confirmedAt,
      confirmedTime: closed[departureStroke.confirmedAt]?.time ?? departureStroke.to.time,
      price: departureStroke.to.price,
      invalidationPrice: invalidation,
      cryptoStopPrice: eval3.cryptoStopPrice,
      atr14: atr3,
      centerId: cd?.id ?? null,
      centerRange: cd ? { low: cd.low, high: cd.high, isFresh: cd.isFresh, ageBars: cd.ageSinceFormedBars } : null,
      cryptoVerdict: eval3.verdict,
      cryptoChecks: eval3.checks,
      shortLabelZh: is3B ? '3买' : '3卖',
      shortLabelEn: is3B ? '3B' : '3S',
      titleZh: is3B ? `第三类买点（三买 · 脱离中枢 #${sc.sequence}）` : `第三类卖点（三卖 · 跌离中枢 #${sc.sequence}）`,
      titleEn: is3B ? `3rd Buy Point (3B · Center #${sc.sequence})` : `3rd Sell Point (3S · Center #${sc.sequence})`,
      whyFormedZh: is3B
        ? `向上冲出笔中枢 #${sc.sequence} [${fmtPrice(sc.low)}, ${fmtPrice(sc.high)}] 后，首次回踩最低仅到 ${fmtPrice(departureStroke.to.price)}，稳稳站在箱顶 ZG=${fmtPrice(sc.high)} 之上，不回旧箱体。`
        : `向下跌出笔中枢 #${sc.sequence} [${fmtPrice(sc.low)}, ${fmtPrice(sc.high)}] 后，首次反抽最高仅到 ${fmtPrice(departureStroke.to.price)}，被箱底 ZD=${fmtPrice(sc.low)} 牢牢压住，无法重返箱体。`,
      whyFormedEn: is3B
        ? `Left stroke center #${sc.sequence} upward; first pullback low ${fmtPrice(departureStroke.to.price)} stayed above ZG=${fmtPrice(sc.high)}.`
        : `Left stroke center #${sc.sequence} downward; first rebound high ${fmtPrice(departureStroke.to.price)} stayed below ZD=${fmtPrice(sc.low)}.`,
      howCalculatedZh: `沿中枢 #${sc.sequence} 结束点向后检查首根与区间 [${fmtPrice(sc.low)}, ${fmtPrice(sc.high)}] 完全不重叠的确认笔，严格满足经典三买/三卖不重返箱体定义。`,
      howCalculatedEn: `Detects the first confirmed stroke after center #${sc.sequence} whose entire price range stays strictly outside [${fmtPrice(sc.low)}, ${fmtPrice(sc.high)}].`,
      invalidationZh: is3B
        ? `一旦跌回旧中枢上沿 ${fmtPrice(sc.high)} 下方，说明是假突破诱多，三买失效。`
        : `一旦站回旧中枢下沿 ${fmtPrice(sc.low)} 上方，说明是假跌破诱空，三卖失效。`,
      invalidationEn: `Invalidated on return inside center boundary ${fmtPrice(invalidation)}.`,
      cryptoAdviceZh: eval3.adviceZh,
      cryptoAdviceEn: eval3.adviceEn,
    });
  }

  // 3. P1 顺势中枢回踩/反抽信号（与实盘策略 chan-pullback-p1.ts 同口径，方便新手对照实盘）
  if (higherDirection !== 'neutral') {
    let lastP1Bar = -999;
    for (let t = 20; t <= lastIdx; t += 1) {
      if (t - lastP1Bar <= 2) continue;
      const atr = atrSeries[t];
      if (!Number.isFinite(atr) || !(atr! > 0)) continue;
      const activeCenter =
        centers
          .filter((c) => c.layer === 'stroke' && c.formedAt <= t && (c.lifecycle !== 'BROKEN' || c.endIndex >= t - 1))
          .sort((a, b) => b.formedAt - a.formedAt)[0] ?? null;
      if (!activeCenter) continue;

      const bar = closed[t]!;
      const range = bar.high - bar.low;
      const clv = range > 1e-12 ? Math.max(0, Math.min(1, (bar.close - bar.low) / range)) : 0.5;
      const isLong =
        higherDirection === 'long' &&
        bar.low <= activeCenter.high + 0.6 * atr! &&
        bar.low >= activeCenter.high - 0.8 * atr! &&
        bar.close > activeCenter.high &&
        bar.close > bar.open &&
        clv >= 0.54;
      const isShort =
        higherDirection === 'short' &&
        bar.high >= activeCenter.low - 0.6 * atr! &&
        bar.high <= activeCenter.low + 0.8 * atr! &&
        bar.close < activeCenter.low &&
        bar.close < bar.open &&
        clv <= 0.46;

      if (!isLong && !isShort) continue;
      lastP1Bar = t;
      const side: 'long' | 'short' = isLong ? 'long' : 'short';
      const kindP1: StudyPointKind = isLong ? 'P1B' : 'P1S';
      const structStop = isLong ? bar.close - 1.8 * atr! : bar.close + 1.8 * atr!;
      const evalP1 = evaluateCryptoChecks({
        market,
        interval,
        archetype: rec.archetype,
        kind: kindP1,
        side,
        price: bar.close,
        invalidationPrice: structStop,
        atr14: atr!,
        higherDirection,
        centerDetail: activeCenter,
      });

      pushPoint({
        id: `${kindP1}:${t}:${bar.time}`,
        kind: kindP1,
        side,
        extremeIndex: t,
        extremeTime: bar.time,
        barIndex: t,
        confirmedTime: bar.time,
        price: bar.close,
        invalidationPrice: structStop,
        cryptoStopPrice: evalP1.cryptoStopPrice,
        atr14: atr!,
        centerId: activeCenter.id,
        centerRange: {
          low: activeCenter.low,
          high: activeCenter.high,
          isFresh: activeCenter.isFresh,
          ageBars: t - activeCenter.formationEndIndex,
        },
        cryptoVerdict: evalP1.verdict,
        cryptoChecks: evalP1.checks,
        shortLabelZh: isLong ? 'P1回' : 'P1反',
        shortLabelEn: isLong ? 'P1-L' : 'P1-S',
        titleZh: isLong ? 'P1 顺势中枢回踩买点（实盘同款）' : 'P1 顺势中枢反抽卖点（实盘同款）',
        titleEn: isLong ? 'P1 Trend Pullback Long' : 'P1 Trend Rebound Short',
        whyFormedZh: isLong
          ? `高周期大方向偏多，本根 K 线回踩笔中枢 #${activeCenter.sequence} 上沿 ZG=${fmtPrice(activeCenter.high)} 支撑区后收阳站回上方，收盘强势度 ${(clv * 100).toFixed(0)}%。`
          : `高周期大方向偏空，本根 K 线反弹摸进笔中枢 #${activeCenter.sequence} 下沿 ZD=${fmtPrice(activeCenter.low)} 压力区后收阴压回下方，空头收阴强度 ${((1 - clv) * 100).toFixed(0)}%。`,
        whyFormedEn: isLong
          ? `Aligned with bullish HTF; bar tested ZG=${fmtPrice(activeCenter.high)} zone and closed bullish above.`
          : `Aligned with bearish HTF; bar tested ZD=${fmtPrice(activeCenter.low)} zone and closed bearish below.`,
        howCalculatedZh: `高周期同向 + 触及 [中枢边缘 -0.6/+0.8 ATR14] 狙击区 + 收盘回到中枢外侧 + 实盘以 1.8×ATR14 设为初始止损（${fmtPrice(structStop)}）。`,
        howCalculatedEn: `HTF trend + center-edge ATR zone touch + close reclaim outside boundary + 1.8×ATR14 initial stop.`,
        invalidationZh: `初始 1.8×ATR14 止损位于 ${fmtPrice(structStop)}；实盘持仓后每根 4h 收盘用 3.0×ATR 吊灯与新笔中枢护盘自动收紧。`,
        invalidationEn: `Initial 1.8×ATR14 stop at ${fmtPrice(structStop)}; trailed via 3.0×ATR Chandelier + new center guard.`,
        cryptoAdviceZh: evalP1.adviceZh,
        cryptoAdviceEn: evalP1.adviceEn,
      });
    }
  }

  points.sort((a, b) => a.barIndex - b.barIndex || a.extremeIndex - b.extremeIndex);

  // 当前盘面总结
  const activeStrokeCenter = dualCenter.latestStrokeCenter;
  const activeCenterDetail = activeStrokeCenter ? strokeCenterBySeq.get(activeStrokeCenter.sequence) ?? null : null;
  const recentPoint = points.at(-1) ?? null;

  let headlineZh = '当前处于结构观察期，等待更清晰的中枢边缘或脱离信号';
  let headlineEn = 'Observing structure; waiting for a clear center boundary or departure';
  let statusTone: StudySummary['statusTone'] = 'neutral';

  if (dualCenter.insideAnyCenter) {
    headlineZh = '价格正被困在中枢箱体内部（垃圾震荡区），新手最忌在这里来回追单';
    headlineEn = 'Price is trapped inside a center box (chop zone); stay patient and avoid chasing';
    statusTone = 'warn';
  } else if (dualCenter.outsideBothForLong) {
    headlineZh = '价格已站在双层中枢上方，处于多头结构主导区';
    headlineEn = 'Price holds above both centers (bullish structural zone)';
    statusTone = higherDirection === 'short' ? 'warn' : 'long';
  } else if (dualCenter.outsideBothForShort) {
    headlineZh = '价格已压在双层中枢下方，处于空头结构主导区';
    headlineEn = 'Price holds below both centers (bearish structural zone)';
    statusTone = higherDirection === 'long' ? 'warn' : 'short';
  }

  const bulletsZh: string[] = [
    activeCenterDetail
      ? `最新笔中枢 #${activeCenterDetail.sequence} [${fmtPrice(activeCenterDetail.low)}, ${fmtPrice(activeCenterDetail.high)}] 当前状态为「${activeCenterDetail.lifecycleLabelZh}」，已形成 ${activeCenterDetail.ageSinceFormedBars} 根 K 线${activeCenterDetail.isFresh ? '（≤36 根新鲜黄金期）' : '（>36 根偏老箱体）'}。`
      : '当前窗口尚无已确认的活跃笔中枢，先看分型与笔如何走出第一组三笔重叠。',
    `高周期大方向当前为「${higherDirection === 'long' ? '偏多' : higherDirection === 'short' ? '偏空' : '中性'}」，本币属「${rec.archetypeShortZh}」（${rec.liveAdviceZh}）。`,
    latestAtr !== null && atrPct !== null
      ? `当前 14 周期真实波幅 ATR14 = ${fmtPrice(latestAtr)}（约 ${atrPct.toFixed(2)}%/根），加密抗插针建议止损至少留出 ${(1.8 * atrPct).toFixed(2)}% ~ ${(2.0 * atrPct).toFixed(2)}%。`
      : '历史 K 线样本较少，ATR14 尚在预热中。',
    recentPoint
      ? `最近出现的结构点是 ${recentPoint.titleZh}（@ ${fmtPrice(recentPoint.price)}），加密 5 维体检结果：${recentPoint.cryptoVerdict === 'PASS' ? '绿灯放行 ✅' : recentPoint.cryptoVerdict === 'WARN' ? '需谨慎确认 ⚠️' : '建议拦截 ❌'}。`
      : '本段 K 线暂未触发 1/2/3 类买卖点或 P1 回踩点。',
  ];

  const bulletsEn: string[] = [
    activeCenterDetail
      ? `Latest stroke center #${activeCenterDetail.sequence} [${fmtPrice(activeCenterDetail.low)}, ${fmtPrice(activeCenterDetail.high)}] is ${activeCenterDetail.lifecycleLabelEn} (${activeCenterDetail.ageSinceFormedBars} bars old).`
      : 'No confirmed stroke center yet in this window.',
    `Higher-TF bias: ${higherDirection}. Coin profile: ${rec.archetypeShortEn} (${rec.liveAdviceEn}).`,
    latestAtr !== null && atrPct !== null
      ? `ATR14 = ${fmtPrice(latestAtr)} (${atrPct.toFixed(2)}% per bar); use 1.8–2.0×ATR stop padding in crypto.`
      : 'ATR14 warming up.',
    recentPoint
      ? `Latest point: ${recentPoint.titleEn} @ ${fmtPrice(recentPoint.price)} (${recentPoint.cryptoVerdict}).`
      : 'No 1B/2B/3B or P1 point detected in this window yet.',
  ];

  return {
    symbol,
    market,
    interval,
    archetype: rec.archetype,
    archetypeLabelZh: rec.archetypeShortZh,
    archetypeLabelEn: rec.archetypeShortEn,
    higherDirection,
    atr14: latestAtr,
    atrPct,
    dualCenter,
    centers,
    points,
    divergences,
    summary: {
      headlineZh,
      headlineEn,
      statusTone,
      bulletsZh,
      bulletsEn,
    },
  };
}
