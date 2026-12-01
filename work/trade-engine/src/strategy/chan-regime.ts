/**
 * 严格因果的缠论市场状态分类器（对齐研究内核 `chan-feature-worker.ts`）。
 *
 * 供 P1 / C4 共享，消除实盘与离线研究之间的 R5 巨震门控、R1/R4 结构状态与离开笔漂移：
 *   - Wilder ADX14 / +DI / -DI / adxSlope3
 *   - 252 根滚动波动分位 volPct252（atrPct 百分位）与单根 shockRatio = TR / prevATR
 *   - 活跃笔中枢离开笔 stkLeaveSide、中枢拓扑 centerTopology 与 outsideSide
 *   - 五态因果状态机 classifyChanRegimeV2（R1/R2/R3/R4/R5）
 */
import type { Candle, StructureLine } from '../../../chan-market/lib/market-types.ts';
import type { analyze } from '../../../chan-market/lib/chan.ts';
import type { StrokeCenter } from '../../../chan-market/lib/center-layers.ts';
type ChanAnalysis = ReturnType<typeof analyze>;
import { detectStrokeDivergence } from '../../../chan-market/lib/chan-divergence.ts';
import type { Kline } from '../brokers/types.ts';
import { wilderAtr14 } from './donchian-trend.ts';

export type Direction3 = 'long' | 'short' | 'neutral';
export type ChanRegimeStateV2 =
  | 'R1_IMPULSE_TREND'
  | 'R2_SQUEEZE_COMPRESSION'
  | 'R3_WIDE_CHOP'
  | 'R4_STRUCTURAL_PULLBACK'
  | 'R5_CLIMAX_SHOCK';

export interface CausalIndicatorPoint {
  atr14: number | null;
  shockRatio: number;
  volPct252: number | null;
  adx14: number | null;
  adxSlope3: number | null;
  diDir: Direction3;
}

export interface CausalChanRegimeSnapshot {
  regimeV2: ChanRegimeStateV2;
  shockRatio: number;
  stkLeaveSide: Direction3;
  outsideSide: Direction3;
  centerTopology: 'OUTSIDE_HOLD' | 'RETESTING_EDGE' | 'INSIDE_BOX';
  latestStrokeCenter: StrokeCenter | null;
}

function directionFromLine(line: StructureLine | undefined): Direction3 {
  if (!line) return 'neutral';
  return line.direction === 'up' ? 'long' : 'short';
}

function latestConfirmed(lines: readonly StructureLine[], localIndex: number): StructureLine | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (line.confirmed && line.confirmedAt <= localIndex) return line;
  }
  return undefined;
}

function latestVisible(lines: readonly StructureLine[], localIndex: number): StructureLine | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (line.confirmedAt <= localIndex && line.to.index <= localIndex) return line;
  }
  return undefined;
}

function isInsideCenter(center: { low: number; high: number } | undefined, close: number): boolean {
  return !!center && close >= center.low && close <= center.high;
}

/** 计算整段已收盘 K 线的严格因果 Wilder ATR14 / ADX14 / 252 根波动分位 / ShockRatio。 */
export function computeCausalIndicators(closed: readonly Kline[]): CausalIndicatorPoint[] {
  const n = closed.length;
  const atrArr = wilderAtr14(closed);
  const out: CausalIndicatorPoint[] = new Array(n);

  const trArr = new Array<number>(n).fill(0);
  const plusDm = new Array<number>(n).fill(0);
  const minusDm = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) {
    const cur = closed[i]!;
    const prev = closed[i - 1]!;
    trArr[i] = Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close));
    const up = cur.high - prev.high;
    const down = prev.low - cur.low;
    plusDm[i] = up > down && up > 0 ? up : 0;
    minusDm[i] = down > up && down > 0 ? down : 0;
  }

  const period = 14;
  const adxArr: (number | null)[] = new Array(n).fill(null);
  const plusDiArr: (number | null)[] = new Array(n).fill(null);
  const minusDiArr: (number | null)[] = new Array(n).fill(null);

  if (n > period * 2) {
    let smTr = 0;
    let smPlus = 0;
    let smMinus = 0;
    for (let i = 1; i <= period; i++) {
      smTr += trArr[i]!;
      smPlus += plusDm[i]!;
      smMinus += minusDm[i]!;
    }
    const dxArr: (number | null)[] = new Array(n).fill(null);
    for (let i = period; i < n; i++) {
      if (i > period) {
        smTr = smTr - smTr / period + trArr[i]!;
        smPlus = smPlus - smPlus / period + plusDm[i]!;
        smMinus = smMinus - smMinus / period + minusDm[i]!;
      }
      if (smTr > 1e-12) {
        const pDi = (smPlus / smTr) * 100;
        const mDi = (smMinus / smTr) * 100;
        plusDiArr[i] = pDi;
        minusDiArr[i] = mDi;
        const sumDi = pDi + mDi;
        dxArr[i] = sumDi > 1e-12 ? (Math.abs(pDi - mDi) / sumDi) * 100 : 0;
      }
    }
    const firstAdxIdx = period * 2 - 1;
    let dxSum = 0;
    let dxCnt = 0;
    for (let i = period; i <= firstAdxIdx && i < n; i++) {
      if (dxArr[i] !== null) {
        dxSum += dxArr[i]!;
        dxCnt++;
      }
    }
    if (dxCnt === period && firstAdxIdx < n) {
      let adx = dxSum / period;
      adxArr[firstAdxIdx] = adx;
      for (let i = firstAdxIdx + 1; i < n; i++) {
        const dx = dxArr[i];
        if (dx !== null) {
          adx = (adx * (period - 1) + dx) / period;
          adxArr[i] = adx;
        }
      }
    }
  }

  const atrPctArr: (number | null)[] = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const a = atrArr[i];
    const c = closed[i]!.close;
    atrPctArr[i] = a !== undefined && Number.isFinite(a) && c > 0 ? (a / c) * 100 : null;
  }

  for (let i = 0; i < n; i++) {
    const atr = atrArr[i] !== undefined && Number.isFinite(atrArr[i]) ? atrArr[i]! : null;
    const prevAtr = i > 0 && atrArr[i - 1] !== undefined && Number.isFinite(atrArr[i - 1]) ? atrArr[i - 1]! : atr;
    const shockRatio = prevAtr && prevAtr > 1e-12 ? trArr[i]! / prevAtr : 0;
    const adx14 = adxArr[i] ?? null;
    const prevAdx3 = i >= 3 ? (adxArr[i - 3] ?? null) : null;
    const adxSlope3 = adx14 !== null && prevAdx3 !== null ? adx14 - prevAdx3 : null;
    const pDi = plusDiArr[i];
    const mDi = minusDiArr[i];
    const diDir: Direction3 =
      pDi !== null && mDi !== null ? (pDi > mDi ? 'long' : mDi > pDi ? 'short' : 'neutral') : 'neutral';

    let volPct252: number | null = null;
    const curPct = atrPctArr[i];
    if (curPct !== null && i >= 251) {
      let le = 0;
      let valid = 0;
      for (let k = i - 251; k <= i; k++) {
        const v = atrPctArr[k];
        if (v !== null) {
          valid++;
          if (v <= curPct) le++;
        }
      }
      if (valid >= 60) volPct252 = (le / valid) * 100;
    }

    out[i] = { atr14: atr, shockRatio, volPct252, adx14, adxSlope3, diDir };
  }

  return out;
}

/** 仅按严格因果指标判定单根 K 线是否触发 R5_CLIMAX_SHOCK（供快速前一根/1h 门控）。 */
export function isCausalR5Shock(
  ind: CausalIndicatorPoint | undefined,
  hasActiveExhaustion = false,
): boolean {
  if (!ind) return false;
  const volPct = ind.volPct252 ?? 50;
  const slope = ind.adxSlope3 ?? 0;
  return ind.shockRatio >= 3.2 || (volPct >= 96 && (slope < -1.5 || hasActiveExhaustion));
}

/** 计算给定局部窗口最后一根 K 线的完整因果缠论状态（对齐研究 `chan-feature-worker.ts`）。 */
export function evaluateCausalChanRegime(input: {
  prefix: readonly Candle[];
  analysis: ChanAnalysis;
  strokeCenters: readonly StrokeCenter[];
  indicator: CausalIndicatorPoint;
  higherBias: Direction3;
}): CausalChanRegimeSnapshot {
  const { prefix, analysis, strokeCenters, indicator, higherBias } = input;
  const localIndex = prefix.length - 1;
  const close = prefix[localIndex]?.close ?? 0;
  const atr14 = indicator.atr14 ?? 0;

  // 最新有效笔中枢 & 线段中枢
  let strokeCenter: StrokeCenter | null = null;
  for (let i = strokeCenters.length - 1; i >= 0; i--) {
    const c = strokeCenters[i]!;
    if (c.high > c.low) {
      strokeCenter = c;
      break;
    }
  }
  const segCenter = analysis.centers.length > 0 ? analysis.centers[analysis.centers.length - 1] : undefined;

  // 笔背驰判定（用于 R5 exhaustion 与 R1 过滤）
  const divergence = detectStrokeDivergence(
    analysis.strokes,
    strokeCenters,
    prefix,
    analysis.macd,
    localIndex,
  );
  const hasActiveExhaustion = divergence !== null && localIndex - divergence.confirmedAt <= 2;

  // 离开笔追踪（严格对齐 strokeCenterTracking）
  const visible = analysis.strokes.filter(
    (s) => s.confirmedAt <= localIndex && s.to.index <= localIndex,
  );
  const devStroke = latestVisible(analysis.strokes, localIndex);
  let stkLeaveSide: Direction3 = 'neutral';
  let isFirstRetestPen = false;
  let retestWorstClose: number | null = null;

  if (strokeCenter) {
    let leaveIndex = -1;
    for (let i = 0; i < visible.length; i++) {
      const s = visible[i]!;
      if (s.from.index < strokeCenter.formationEndIndex || s.confirmedAt > localIndex) continue;
      const isLongLeave =
        s.direction === 'up' &&
        s.from.price <= strokeCenter.high &&
        s.to.price >= strokeCenter.high + 0.5 * Math.max(atr14, 0);
      const isShortLeave =
        s.direction === 'down' &&
        s.from.price >= strokeCenter.low &&
        s.to.price <= strokeCenter.low - 0.5 * Math.max(atr14, 0);
      if (isLongLeave || isShortLeave) leaveIndex = i;
    }
    if (leaveIndex >= 0) {
      const leave = visible[leaveIndex]!;
      stkLeaveSide = leave.direction === 'up' ? 'long' : 'short';
      const retest = visible[leaveIndex + 1];
      isFirstRetestPen =
        !!retest &&
        !!devStroke &&
        retest.from.index === devStroke.from.index &&
        retest.to.index === devStroke.to.index &&
        retest.direction === devStroke.direction &&
        devStroke.confirmedAt <= localIndex;
      if (retest) {
        const end = isFirstRetestPen ? localIndex : Math.min(retest.to.index, localIndex);
        for (let i = Math.max(0, retest.from.index); i <= end; i++) {
          const c = prefix[i]?.close ?? 0;
          if (!(c > 0)) continue;
          retestWorstClose =
            retestWorstClose === null
              ? c
              : stkLeaveSide === 'long'
                ? Math.min(retestWorstClose, c)
                : Math.max(retestWorstClose, c);
        }
      }
    }
  }

  // 中枢拓扑与 outsideSide（严格对齐 topologyAt）
  const workingCenter = strokeCenter ?? segCenter;
  const centerWidthAtr = workingCenter && atr14 > 0 ? (workingCenter.high - workingCenter.low) / atr14 : 999;
  const latestStrokeDir = directionFromLine(latestConfirmed(analysis.strokes, localIndex));
  const segmentDir = directionFromLine(latestConfirmed(analysis.segments, localIndex));

  let centerTopology: 'OUTSIDE_HOLD' | 'RETESTING_EDGE' | 'INSIDE_BOX' = 'INSIDE_BOX';
  let outsideSide: Direction3 = 'neutral';

  if (workingCenter) {
    let matchedRetest = false;
    if (stkLeaveSide !== 'neutral' && isFirstRetestPen && retestWorstClose !== null) {
      const middle = (workingCenter.low + workingCenter.high) / 2;
      const edgeTolerance = 0.35 * Math.max(0, atr14);
      const outsideBand = 0.6 * Math.max(0, atr14);
      if (
        stkLeaveSide === 'long' &&
        close >= workingCenter.high - edgeTolerance &&
        close <= workingCenter.high + outsideBand &&
        retestWorstClose >= middle
      ) {
        centerTopology = 'RETESTING_EDGE';
        outsideSide = 'long';
        matchedRetest = true;
      } else if (
        stkLeaveSide === 'short' &&
        close <= workingCenter.low + edgeTolerance &&
        close >= workingCenter.low - outsideBand &&
        retestWorstClose <= middle
      ) {
        centerTopology = 'RETESTING_EDGE';
        outsideSide = 'short';
        matchedRetest = true;
      }
    }
    if (!matchedRetest) {
      if (
        isInsideCenter(strokeCenter ?? undefined, close) ||
        isInsideCenter(segCenter, close) ||
        (close >= workingCenter.low && close <= workingCenter.high)
      ) {
        centerTopology = 'INSIDE_BOX';
        outsideSide = 'neutral';
      } else {
        outsideSide = close > workingCenter.high ? 'long' : close < workingCenter.low ? 'short' : 'neutral';
        const dirConfirmed =
          outsideSide !== 'neutral' && (latestStrokeDir === outsideSide || segmentDir === outsideSide);
        centerTopology = dirConfirmed ? 'OUTSIDE_HOLD' : 'INSIDE_BOX';
      }
    }
  }

  // 五态因果状态机（严格对齐 classifyChanRegimeV2）
  const adx = indicator.adx14 ?? 18;
  const slope = indicator.adxSlope3 ?? 0;
  const volPercentile = indicator.volPct252 ?? 50;

  let regimeV2: ChanRegimeStateV2 = 'R3_WIDE_CHOP';
  if (isCausalR5Shock(indicator, hasActiveExhaustion)) {
    regimeV2 = 'R5_CLIMAX_SHOCK';
  } else if (
    centerTopology === 'RETESTING_EDGE' &&
    outsideSide !== 'neutral' &&
    (higherBias === outsideSide || higherBias === 'neutral')
  ) {
    regimeV2 = 'R4_STRUCTURAL_PULLBACK';
  } else {
    const trendStrengthOk = adx >= 24 || (adx >= 19 && slope >= 1.5);
    const opposite: Direction3 = outsideSide === 'long' ? 'short' : 'long';
    if (
      centerTopology === 'OUTSIDE_HOLD' &&
      outsideSide !== 'neutral' &&
      indicator.diDir === outsideSide &&
      higherBias !== opposite &&
      trendStrengthOk &&
      !hasActiveExhaustion
    ) {
      regimeV2 = 'R1_IMPULSE_TREND';
    } else if (centerTopology === 'INSIDE_BOX' && adx < 22 && (volPercentile <= 30 || centerWidthAtr < 2.2)) {
      regimeV2 = 'R2_SQUEEZE_COMPRESSION';
    }
  }

  return {
    regimeV2,
    shockRatio: indicator.shockRatio,
    stkLeaveSide,
    outsideSide,
    centerTopology,
    latestStrokeCenter: strokeCenter,
  };
}
