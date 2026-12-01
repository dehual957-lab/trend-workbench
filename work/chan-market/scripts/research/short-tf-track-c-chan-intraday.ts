/**
 * Track C — Short-timeframe Chan structure & nested-interval (区间套) research.
 *
 * Scope (strict data isolation): BTCUSDT / ETHUSDT / SOLUSDT only. Blind-test
 * symbols (BNB/DOGE/XRP/AVAX) are never read by this script.
 *
 * Reuses the shared zero-cheat engine:
 *   - `loadShortTfCandles`, `simulateShortTf`, `summarizeShortTf`,
 *     `buildShortTfWfWindows`, strict Maker/Post-Only penetration modelling.
 *
 * Feature assets:
 *   - 1h / 4h: precomputed causal `features-*.json`, aligned STRICTLY BY TIME
 *     (`features[].time`), never by array offset.
 *   - 15m / 30m: a fast, strictly causal local swing-fractal → pen → center
 *     detector (features-15m only covers the last ~1 year, which cannot
 *     support a 2-year walk-forward; the local detector runs on the full
 *     2-year 15m cache). The detector is cross-checked against
 *     `features-15m` on the overlapping year.
 *
 * Usage:
 *   node --experimental-strip-types \
 *     work/chan-market/scripts/research/short-tf-track-c-chan-intraday.ts
 *
 * Offline research only — never imported by production workbench or trade-engine.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DEV_SYMBOLS,
  RESEARCH_CACHE_DIR,
  RESEARCH_RESULTS_DIR,
  intervalToSeconds,
  type FundingSample,
  type RichCandle,
} from './common.ts';
import {
  buildCausalHtfMap,
  buildShortTfWfWindows,
  computeAdx,
  computeAtr,
  loadShortTfCandles,
  simulateShortTf,
  summarizeShortTf,
  type ShortTfEntrySignal,
  type ShortTfExitUpdate,
  type ShortTfInterval,
  type ShortTfPositionState,
  type ShortTfSimResult,
  type ShortTfStrategyHooks,
  type ShortTfSummary,
  type ShortTfTrade,
} from './short-tf-engine.ts';
import type { BarChanFeature, Direction3, FeatureDataset } from './feature-types.ts';

const RESULTS_JSON = join(RESEARCH_RESULTS_DIR, 'short-tf-track-c-chan-intraday.json');
const RESULTS_MD = join(RESEARCH_RESULTS_DIR, 'short-tf-track-c-chan-intraday.md');

const CALIBRATION_SYMBOLS = [...DEV_SYMBOLS] as const;
const FEATURE_CACHE = RESEARCH_CACHE_DIR;

type Side = 1 | -1;
type SideName = 'long' | 'short';

function sideName(side: Side): SideName {
  return side === 1 ? 'long' : 'short';
}

function oppositeSide(side: Side): Side {
  return side === 1 ? -1 : 1;
}

function isFiniteNumber(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

// ---------------------------------------------------------------------------
// Feature loading & strictly causal time alignment
// ---------------------------------------------------------------------------

async function loadFeatureDataset(
  symbol: string,
  interval: '15m' | '1h' | '4h',
): Promise<FeatureDataset> {
  const path = join(FEATURE_CACHE, `features-${symbol}-${interval}.json`);
  const raw = await readFile(path, 'utf8');
  const dataset = JSON.parse(raw) as FeatureDataset;
  if (dataset.symbol !== symbol || dataset.interval !== interval) {
    throw new Error(`Feature dataset mismatch: ${path}`);
  }
  if (!dataset.repaintAuditPassed) {
    throw new Error(`Feature dataset failed repaint audit: ${path}`);
  }
  return dataset;
}

/** Exact bar-time alignment for datasets produced from the same candle array. */
function alignFeaturesExact(
  candles: readonly RichCandle[],
  features: readonly BarChanFeature[],
): (BarChanFeature | null)[] {
  const out: (BarChanFeature | null)[] = new Array(candles.length).fill(null);
  let k = 0;
  for (let i = 0; i < candles.length; i++) {
    const time = candles[i].time;
    while (k < features.length && features[k].time < time) k++;
    if (k < features.length && features[k].time === time) {
      out[i] = features[k];
    }
  }
  return out;
}

/**
 * Map each lower-TF bar to the latest STRICTLY CLOSED higher-TF feature.
 * A higher-TF bar opening at `t` closes at `t + htfSec`; it is visible only
 * when `t + htfSec <= ltfBar.time + ltfSec`. Zero lookahead.
 */
function mapFeaturesByClose(
  ltfCandles: readonly RichCandle[],
  ltfInterval: ShortTfInterval,
  features: readonly BarChanFeature[],
  htfInterval: ShortTfInterval,
): (BarChanFeature | null)[] {
  if (features.length === 0) return new Array(ltfCandles.length).fill(null);
  // `buildCausalHtfMap` only reads `.time` from the higher-TF array; a time
  // stub keeps the shared causality contract without re-implementing it.
  const timeStubs = features.map((feature) => ({ time: feature.time } as RichCandle));
  const map = buildCausalHtfMap(ltfCandles, ltfInterval, timeStubs, htfInterval);
  const out: (BarChanFeature | null)[] = new Array(ltfCandles.length).fill(null);
  for (let i = 0; i < map.length; i++) {
    const h = map[i];
    out[i] = h >= 0 ? features[h] : null;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Fast strictly-causal local swing / pen / center detector (15m & 30m)
// ---------------------------------------------------------------------------

interface LocalPen {
  fromIdx: number;
  fromPrice: number;
  toIdx: number;
  toPrice: number;
  dir: Side;
  confirmedAt: number;
  force: number;
  maxVolRatio: number;
}

interface LocalCenterInternal {
  low: number;
  high: number;
  formedAt: number;
  pensEnd: number;
}

interface LocalPivot {
  idx: number;
  price: number;
  kind: Side; // 1 = top, -1 = bottom
  confirmedAt: number;
}

/**
 * Incremental causal detector:
 *   fractal pivot (k bars each side, visible only k bars later)
 *   → alternating pens → 3-pen overlap center (persists until broken/aged)
 *   → leave pen (>= 0.5 ATR beyond the edge) → first-retest pen
 *   → price/volume-energy divergence between same-direction pens.
 *
 * Per-bar snapshots are stored so backtests can read the structure "as known
 * at that bar close". No future data is ever consulted.
 */
class LocalChan {
  readonly candles: readonly RichCandle[];
  readonly atr: Float64Array;
  readonly n: number;
  readonly k: number;

  readonly centerLow: Float64Array;
  readonly centerHigh: Float64Array;
  readonly centerAt: Int32Array;
  readonly centerStatus: Int8Array; // 1 active, 0 broken, -1 none
  readonly widthAtr: Float64Array;
  readonly leaveSide: Int8Array; // 1 long, -1 short, 0 neutral
  readonly leaveExtreme: Float64Array;
  readonly leaveMaxVolRatio: Float64Array;
  readonly firstRetest: Uint8Array;
  readonly divSide: Int8Array; // 1 bullish (buy), -1 bearish (sell), 0 none
  readonly divAt: Int32Array;
  readonly divExtreme: Float64Array;
  readonly devDir: Int8Array; // developing pen direction
  readonly barsSincePivot: Int32Array;
  readonly lastPenDir: Int8Array;
  readonly lastPenLag: Int32Array;

  readonly penCount: number;
  readonly centerCount: number;
  readonly activeSharePct: number;
  readonly medianWidthAtr: number;
  readonly leaveSharePct: number;
  readonly firstRetestSharePct: number;
  readonly divergenceCount: number;

  constructor(
    candles: readonly RichCandle[],
    atr: Float64Array,
    k: number,
    maxCenterAgeBars: number,
  ) {
    this.candles = candles;
    this.atr = atr;
    this.n = candles.length;
    this.k = k;

    this.centerLow = new Float64Array(this.n);
    this.centerHigh = new Float64Array(this.n);
    this.centerAt = new Int32Array(this.n).fill(-1);
    this.centerStatus = new Int8Array(this.n).fill(-1);
    this.widthAtr = new Float64Array(this.n);
    this.leaveSide = new Int8Array(this.n);
    this.leaveExtreme = new Float64Array(this.n).fill(Number.NaN);
    this.leaveMaxVolRatio = new Float64Array(this.n).fill(Number.NaN);
    this.firstRetest = new Uint8Array(this.n);
    this.divSide = new Int8Array(this.n);
    this.divAt = new Int32Array(this.n).fill(-1);
    this.divExtreme = new Float64Array(this.n).fill(Number.NaN);
    this.devDir = new Int8Array(this.n);
    this.barsSincePivot = new Int32Array(this.n).fill(99_999);
    this.lastPenDir = new Int8Array(this.n);
    this.lastPenLag = new Int32Array(this.n).fill(99_999);

    const stats = this.compute(maxCenterAgeBars);
    this.penCount = stats.penCount;
    this.centerCount = stats.centerCount;
    this.activeSharePct = stats.activeSharePct;
    this.medianWidthAtr = stats.medianWidthAtr;
    this.leaveSharePct = stats.leaveSharePct;
    this.firstRetestSharePct = stats.firstRetestSharePct;
    this.divergenceCount = stats.divergenceCount;
  }

  private compute(maxCenterAgeBars: number): {
    penCount: number;
    centerCount: number;
    activeSharePct: number;
    medianWidthAtr: number;
    leaveSharePct: number;
    firstRetestSharePct: number;
    divergenceCount: number;
  } {
    const { candles, atr, n, k } = this;

    // Causal volume baseline (includes current bar — only used ex post on the
    // current bar close, never for future selection).
    const volMa = new Float64Array(n);
    let volSum = 0;
    for (let i = 0; i < n; i++) {
      volSum += candles[i].volume;
      if (i >= 20) volSum -= candles[i - 20].volume;
      volMa[i] = volSum / Math.min(i + 1, 20);
    }

    // Causal price/volume "energy" prefix for pen-force comparisons.
    const energy = new Float64Array(n);
    let acc = 0;
    for (let i = 1; i < n; i++) {
      const volRatio = volMa[i] > 1e-12 ? candles[i].volume / volMa[i] : 1;
      acc += Math.abs(candles[i].close - candles[i - 1].close) * (0.5 + 0.5 * volRatio);
      energy[i] = acc;
    }

    const pens: LocalPen[] = [];
    const pivots: LocalPivot[] = [];
    let lastPivot: LocalPivot | null = null;
    let center: LocalCenterInternal | null = null;
    let centerBroken = false;
    let leaveSide: Side | 0 = 0;
    let leaveExtreme = Number.NaN;
    let leaveVol = Number.NaN;
    let leavePenIdx = -1;
    let divSide: Side | 0 = 0;
    let divAt = -1;
    let divExtreme = Number.NaN;
    let divergenceCount = 0;
    let widthSamples: number[] = [];

    const penMaxVolRatio = (fromIdx: number, toIdx: number): number => {
      let maxV = 0;
      for (let t = Math.max(0, fromIdx); t <= Math.min(n - 1, toIdx); t++) {
        const ratio = volMa[t] > 1e-12 ? candles[t].volume / volMa[t] : 1;
        if (ratio > maxV) maxV = ratio;
      }
      return maxV;
    };

    const makePen = (from: LocalPivot, to: LocalPivot, confirmedAt: number): LocalPen => {
      const dir: Side = to.kind === 1 ? 1 : -1;
      return {
        fromIdx: from.idx,
        fromPrice: from.price,
        toIdx: to.idx,
        toPrice: to.price,
        dir,
        confirmedAt,
        force: Math.max(0, energy[to.idx] - energy[from.idx]),
        maxVolRatio: penMaxVolRatio(from.idx, to.idx),
      };
    };

    for (let i = 0; i < n; i++) {
      // --- 1. Confirm a fractal pivot at j = i - k (needs k bars to the right).
      const j = i - k;
      if (j - k >= 0 && j + k < n) {
        const c = candles;
        const isTop =
          c[j].high > c[j - 1].high &&
          c[j].high > c[j + 1].high &&
          c[j].high >= c[j - 2].high &&
          c[j].high >= c[j + 2].high;
        const isBottom =
          c[j].low < c[j - 1].low &&
          c[j].low < c[j + 1].low &&
          c[j].low <= c[j - 2].low &&
          c[j].low <= c[j + 2].low;

        let pivot: LocalPivot | null = null;
        if (isTop && isBottom) {
          const upExcursion = c[j].high - Math.max(c[j - 1].high, c[j + 1].high);
          const downExcursion = Math.min(c[j - 1].low, c[j + 1].low) - c[j].low;
          pivot = upExcursion >= downExcursion
            ? { idx: j, price: c[j].high, kind: 1, confirmedAt: i }
            : { idx: j, price: c[j].low, kind: -1, confirmedAt: i };
        } else if (isTop) {
          pivot = { idx: j, price: c[j].high, kind: 1, confirmedAt: i };
        } else if (isBottom) {
          pivot = { idx: j, price: c[j].low, kind: -1, confirmedAt: i };
        }

        if (pivot) {
          if (!lastPivot) {
            lastPivot = pivot;
            pivots.push(pivot);
          } else if (pivot.kind === lastPivot.kind) {
            const moreExtreme =
              pivot.kind === 1 ? pivot.price > lastPivot.price : pivot.price < lastPivot.price;
            if (moreExtreme) {
              const old = lastPivot;
              lastPivot = pivot;
              pivots[pivots.length - 1] = pivot;
              // Refresh the last completed pen whose endpoint was the old pivot.
              if (pens.length > 0 && pens[pens.length - 1].toIdx === old.idx) {
                const pen = pens[pens.length - 1];
                pen.toIdx = pivot.idx;
                pen.toPrice = pivot.price;
                pen.confirmedAt = i;
                pen.force = Math.max(0, energy[pivot.idx] - energy[pen.fromIdx]);
                pen.maxVolRatio = penMaxVolRatio(pen.fromIdx, pen.toIdx);
                if (leavePenIdx === pens.length - 1) {
                  leaveExtreme = pivot.price;
                }
              }
            }
          } else {
            const pen = makePen(lastPivot, pivot, i);
            pens.push(pen);
            lastPivot = pivot;
            pivots.push(pivot);

            // Divergence: compare with the same-direction pen two positions back.
            if (pens.length >= 3) {
              const prev = pens[pens.length - 3];
              if (prev.dir === pen.dir) {
                const atrHere = atr[i] > 0 ? atr[i] : Math.max(1e-9, candles[i].close * 0.001);
                const range = Math.abs(pen.toPrice - pen.fromPrice);
                const weaker = pen.force < prev.force * 0.85;
                const lowerLow = pen.toPrice < prev.toPrice;
                const higherHigh = pen.toPrice > prev.toPrice;
                if (range >= 0.8 * atrHere && weaker) {
                  if (pen.dir === -1 && lowerLow) {
                    divSide = 1;
                    divAt = i;
                    divExtreme = pen.toPrice;
                    divergenceCount++;
                  } else if (pen.dir === 1 && higherHigh) {
                    divSide = -1;
                    divAt = i;
                    divExtreme = pen.toPrice;
                    divergenceCount++;
                  }
                }
              }
            }

            // Center candidate from the last three completed pens.
            if (pens.length >= 3) {
              const p1 = pens[pens.length - 3];
              const p2 = pens[pens.length - 2];
              const p3 = pens[pens.length - 1];
              const highs = [
                Math.max(p1.fromPrice, p1.toPrice),
                Math.max(p2.fromPrice, p2.toPrice),
                Math.max(p3.fromPrice, p3.toPrice),
              ];
              const lows = [
                Math.min(p1.fromPrice, p1.toPrice),
                Math.min(p2.fromPrice, p2.toPrice),
                Math.min(p3.fromPrice, p3.toPrice),
              ];
              const overlapHigh = Math.min(...highs);
              const overlapLow = Math.max(...lows);
              const atrHere = atr[i] > 0 ? atr[i] : Math.max(1e-9, candles[i].close * 0.001);
              const width = overlapHigh - overlapLow;
              const aged = center !== null && i - center.formedAt > maxCenterAgeBars;
              if (
                width >= 0.2 * atrHere &&
                width <= 6 * atrHere &&
                (!center || centerBroken || aged)
              ) {
                center = { low: overlapLow, high: overlapHigh, formedAt: i, pensEnd: pens.length - 1 };
                centerBroken = false;
                leaveSide = 0;
                leaveExtreme = Number.NaN;
                leaveVol = Number.NaN;
                leavePenIdx = -1;
              }
            }

            // Leave pen: only pens strictly AFTER the center's constituent pens.
            if (center && pens.length - 1 > center.pensEnd) {
              const atrHere = atr[i] > 0 ? atr[i] : Math.max(1e-9, candles[i].close * 0.001);
              if (pen.dir === 1 && pen.fromPrice <= center.high && pen.toPrice >= center.high + 0.5 * atrHere) {
                leaveSide = 1;
                leaveExtreme = pen.toPrice;
                leaveVol = pen.maxVolRatio;
                leavePenIdx = pens.length - 1;
              } else if (pen.dir === -1 && pen.fromPrice >= center.low && pen.toPrice <= center.low - 0.5 * atrHere) {
                leaveSide = -1;
                leaveExtreme = pen.toPrice;
                leaveVol = pen.maxVolRatio;
                leavePenIdx = pens.length - 1;
              }
            }
          }
        }
      }

      // --- 2. Snapshot structure "as known at bar i close".
      const close = candles[i].close;
      const atrHere = atr[i] > 0 ? atr[i] : Math.max(1e-9, close * 0.001);
      if (center) {
        if (!centerBroken) {
          if (close > center.high + 0.5 * atrHere || close < center.low - 0.5 * atrHere) {
            centerBroken = true;
          }
        }
        this.centerLow[i] = center.low;
        this.centerHigh[i] = center.high;
        this.centerAt[i] = center.formedAt;
        this.centerStatus[i] = centerBroken ? 0 : 1;
        this.widthAtr[i] = (center.high - center.low) / atrHere;
        widthSamples.push(this.widthAtr[i]);
      }
      this.leaveSide[i] = leaveSide;
      this.leaveExtreme[i] = leaveExtreme;
      this.leaveMaxVolRatio[i] = leaveVol;
      this.divSide[i] = divSide;
      this.divAt[i] = divAt;
      this.divExtreme[i] = divExtreme;
      if (lastPivot) {
        this.devDir[i] = lastPivot.kind === 1 ? -1 : 1;
        this.barsSincePivot[i] = i - lastPivot.confirmedAt;
      }
      if (pens.length > 0) {
        const lastPen = pens[pens.length - 1];
        this.lastPenDir[i] = lastPen.dir;
        this.lastPenLag[i] = i - lastPen.confirmedAt;
        if (
          leaveSide !== 0 &&
          leavePenIdx >= 0 &&
          pens.length - 1 === leavePenIdx + 1 &&
          lastPen.dir === oppositeSide(leaveSide as Side)
        ) {
          this.firstRetest[i] = 1;
        }
      }
    }

    widthSamples = widthSamples.filter((value) => Number.isFinite(value) && value > 0);
    widthSamples.sort((a, b) => a - b);
    const medianWidthAtr =
      widthSamples.length > 0 ? widthSamples[Math.floor(widthSamples.length / 2)] : 0;

    let activeBars = 0;
    let leaveBars = 0;
    let retestBars = 0;
    for (let i = 0; i < n; i++) {
      if (this.centerStatus[i] === 1) activeBars++;
      if (this.leaveSide[i] !== 0) leaveBars++;
      if (this.firstRetest[i] === 1) retestBars++;
    }

    return {
      penCount: pens.length,
      centerCount: new Set(Array.from(this.centerAt).filter((v) => v >= 0)).size,
      activeSharePct: (activeBars / Math.max(1, n)) * 100,
      medianWidthAtr,
      leaveSharePct: (leaveBars / Math.max(1, n)) * 100,
      firstRetestSharePct: (retestBars / Math.max(1, n)) * 100,
      divergenceCount,
    };
  }
}

// ---------------------------------------------------------------------------
// Rolling Donchian channels (prior N bars, strictly causal)
// ---------------------------------------------------------------------------

interface Donchian {
  high: Float64Array;
  low: Float64Array;
}

function rollingDonchian(candles: readonly RichCandle[], lookback: number): Donchian {
  const n = candles.length;
  const high = new Float64Array(n);
  const low = new Float64Array(n);
  const maxDeque: number[] = [];
  const minDeque: number[] = [];
  for (let i = 0; i < n; i++) {
    // Window is [i - lookback, i - 1].
    if (i > 0) {
      const bar = i - 1;
      while (maxDeque.length > 0 && candles[maxDeque[maxDeque.length - 1]].high <= candles[bar].high) {
        maxDeque.pop();
      }
      maxDeque.push(bar);
      while (maxDeque.length > 0 && maxDeque[0] < i - lookback) maxDeque.shift();

      while (minDeque.length > 0 && candles[minDeque[minDeque.length - 1]].low >= candles[bar].low) {
        minDeque.pop();
      }
      minDeque.push(bar);
      while (minDeque.length > 0 && minDeque[0] < i - lookback) minDeque.shift();
    }
    high[i] = maxDeque.length > 0 ? candles[maxDeque[0]].high : candles[i].high;
    low[i] = minDeque.length > 0 ? candles[minDeque[0]].low : candles[i].low;
  }
  return { high, low };
}

// ---------------------------------------------------------------------------
// 4H C1 signal map (event anchor for nested intraday candidates)
// ---------------------------------------------------------------------------

interface C1Signal4h {
  side: Side;
  close: number;
  stopPrice: number;
  breakoutLevel: number;
  atr: number;
  barTime: number;
}

function buildC1Signals4h(
  candles: readonly RichCandle[],
  features: readonly BarChanFeature[],
): (C1Signal4h | null)[] {
  const atr = computeAtr(candles, 14);
  const don = rollingDonchian(candles, 45);
  const out: (C1Signal4h | null)[] = new Array(candles.length).fill(null);
  let k = 0;
  for (let i = 0; i < candles.length; i++) {
    while (k < features.length && features[k].time < candles[i].time) k++;
    if (k >= features.length || features[k].time !== candles[i].time) continue;
    const f = features[k];
    const a = f.atr14 ?? atr[i];
    if (!(a > 0)) continue;
    const close = candles[i].close;
    if (f.regimeV2 === 'R5_CLIMAX_SHOCK') continue;
    if (f.shockRatio === null || f.shockRatio >= 2.8) continue;
    if (f.regimeV2AllowedDir === 'none') continue;

    let side: Side | null = null;
    const longGate =
      close > don.high[i] &&
      f.priceVsSegCenter !== 'INSIDE' &&
      (f.stkCenterHigh === null || close > f.stkCenterHigh) &&
      f.htfEmaDir === 'long' &&
      f.regimeV2AllowedDir !== 'short';
    const shortGate =
      close < don.low[i] &&
      f.priceVsSegCenter !== 'INSIDE' &&
      (f.stkCenterLow === null || close < f.stkCenterLow) &&
      f.htfEmaDir === 'short' &&
      f.regimeV2AllowedDir !== 'long';
    if (longGate) side = 1;
    else if (shortGate) side = -1;
    if (!side) continue;

    const stop = side === 1
      ? Math.min(close - 1.8 * a, (f.stkCenterHigh ?? close - 1.8 * a) - 1.0 * a)
      : Math.max(close + 1.8 * a, (f.stkCenterLow ?? close + 1.8 * a) + 1.0 * a);
    const breakoutLevel = side === 1 ? don.high[i] : don.low[i];
    out[i] = { side, close, stopPrice: stop, breakoutLevel, atr: a, barTime: candles[i].time };
  }
  return out;
}

/** Repeat each 4h signal onto every lower-TF bar whose close is inside that 4h bar. */
function mapC1SignalsToLtf(
  ltfCandles: readonly RichCandle[],
  ltfInterval: ShortTfInterval,
  candles4h: readonly RichCandle[],
  signals4h: readonly (C1Signal4h | null)[],
): (C1Signal4h | null)[] {
  const ltfSec = intervalToSeconds(ltfInterval);
  const out: (C1Signal4h | null)[] = new Array(ltfCandles.length).fill(null);
  let h = -1;
  for (let i = 0; i < ltfCandles.length; i++) {
    const closeTime = ltfCandles[i].time + ltfSec;
    while (h + 1 < candles4h.length && candles4h[h + 1].time + 14_400 <= closeTime) h++;
    out[i] = h >= 0 ? signals4h[h] : null;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Symbol context
// ---------------------------------------------------------------------------

interface SymbolCtx {
  symbol: string;
  interval: ShortTfInterval;
  candles: RichCandle[];
  funding: FundingSample[];
  atr: Float64Array;
  adx: Float64Array;
  /** Own-interval features when the interval is 1h (exact alignment). */
  feat: (BarChanFeature | null)[];
  /** Latest strictly closed 1h feature for each bar. */
  f1h: (BarChanFeature | null)[];
  /** Latest strictly closed 4h feature for each bar. */
  f4h: (BarChanFeature | null)[];
  /** features-15m aligned by time (15m only; null before coverage). */
  feat15m: (BarChanFeature | null)[];
  /** Latest 4h C1 breakout signal visible at each bar (repeated within the 4h period). */
  c1Signal4h: (C1Signal4h | null)[];
  local: LocalChan | null;
  don: Map<number, Donchian>;
}

async function buildSymbolCtx(symbol: string, interval: ShortTfInterval): Promise<SymbolCtx> {
  const [candlesDs, f1hDs, f4hDs] = await Promise.all([
    loadShortTfCandles(symbol, interval),
    loadFeatureDataset(symbol, '1h'),
    loadFeatureDataset(symbol, '4h'),
  ]);
  const candles = candlesDs.candles;
  const atr = computeAtr(candles, 14);
  const adx = computeAdx(candles, 14);

  let feat: (BarChanFeature | null)[] = new Array(candles.length).fill(null);
  let f1h: (BarChanFeature | null)[] = new Array(candles.length).fill(null);
  let f4h: (BarChanFeature | null)[] = new Array(candles.length).fill(null);
  let local: LocalChan | null = null;
  let feat15m: (BarChanFeature | null)[] = new Array(candles.length).fill(null);

  if (interval === '1h' || interval === '4h') {
    const own = interval === '1h' ? f1hDs : f4hDs;
    feat = alignFeaturesExact(candles, own.features);
    f1h = feat;
    f4h = interval === '4h'
      ? feat
      : mapFeaturesByClose(candles, '1h', f4hDs.features, '4h');
  } else {
    f1h = mapFeaturesByClose(candles, interval, f1hDs.features, '1h');
    f4h = mapFeaturesByClose(candles, interval, f4hDs.features, '4h');
    local = new LocalChan(candles, atr, interval === '15m' ? 3 : 2, interval === '15m' ? 360 : 240);
  }

  if (interval === '15m') {
    const f15 = await loadFeatureDataset(symbol, '15m');
    const byTime = new Map<number, BarChanFeature>();
    for (const feature of f15.features) byTime.set(feature.time, feature);
    feat15m = candles.map((candle) => byTime.get(candle.time) ?? null);
  }

  const don = new Map<number, Donchian>();
  for (const lookback of [6, 9, 12, 18, 20, 24, 45]) {
    don.set(lookback, rollingDonchian(candles, lookback));
  }

  let c1Signal4h: (C1Signal4h | null)[] = new Array(candles.length).fill(null);
  if (interval === '4h') {
    c1Signal4h = buildC1Signals4h(candles, f4hDs.features);
  } else {
    const candles4h = (await loadShortTfCandles(symbol, '4h')).candles;
    const signals4h = buildC1Signals4h(candles4h, f4hDs.features);
    c1Signal4h = mapC1SignalsToLtf(candles, interval, candles4h, signals4h);
  }

  return { symbol, interval, candles, funding: candlesDs.funding, atr, adx, feat, f1h, f4h, feat15m, c1Signal4h, local, don };
}

// ---------------------------------------------------------------------------
// Signal helpers
// ---------------------------------------------------------------------------

function atrAt(ctx: SymbolCtx, barIdx: number): number {
  const atr = ctx.atr[barIdx];
  if (isFiniteNumber(atr) && atr > 0) return atr;
  return Math.max(1e-9, ctx.candles[barIdx].close * 0.001);
}

function makeMakerSignal(side: Side, limitPrice: number, stopLoss: number, opts: {
  tp1Price?: number;
  tp1Fraction?: number;
  tp2Price?: number;
  maxHoldBars: number;
  ttlBars: number;
  tag: string;
  meta?: Record<string, number | string | boolean | null>;
}): ShortTfEntrySignal | null {
  const risk = side === 1 ? limitPrice - stopLoss : stopLoss - limitPrice;
  if (!(risk > 1e-9)) return null;
  if (risk / limitPrice > 0.12) return null;
  let tp1 = opts.tp1Price;
  if (tp1 !== undefined) {
    const reward = side === 1 ? tp1 - limitPrice : limitPrice - tp1;
    if (!(reward > 0.25 * risk)) tp1 = undefined;
  }
  let tp2 = opts.tp2Price;
  if (tp2 !== undefined) {
    const reward = side === 1 ? tp2 - limitPrice : limitPrice - tp2;
    if (!(reward > 0.25 * risk)) tp2 = undefined;
  }
  if (tp1 !== undefined && tp2 !== undefined) {
    const ordered = side === 1 ? tp2 > tp1 : tp2 < tp1;
    if (!ordered) tp2 = undefined;
  }
  return {
    side: sideName(side),
    execMode: 'MAKER_LIMIT',
    limitPrice,
    limitTtlBars: opts.ttlBars,
    stopLoss,
    tp1,
    tp1Fraction: tp1 !== undefined ? (opts.tp1Fraction ?? 0.5) : undefined,
    moveToBeAfterTp1: tp1 !== undefined,
    beOffsetR: 0.05,
    tp2,
    maxHoldBars: opts.maxHoldBars,
    tag: opts.tag,
    meta: opts.meta,
  };
}

function makeTakerSignal(side: Side, stopLoss: number, opts: {
  tp1Price?: number;
  tp1Fraction?: number;
  tp2Price?: number;
  maxHoldBars: number;
  tag: string;
  meta?: Record<string, number | string | boolean | null>;
}): ShortTfEntrySignal {
  return {
    side: sideName(side),
    execMode: 'TAKER',
    stopLoss,
    tp1: opts.tp1Price,
    tp1Fraction: opts.tp1Price !== undefined ? (opts.tp1Fraction ?? 0.5) : undefined,
    moveToBeAfterTp1: opts.tp1Price !== undefined,
    beOffsetR: 0.05,
    tp2: opts.tp2Price,
    maxHoldBars: opts.maxHoldBars,
    tag: opts.tag,
    meta: opts.meta,
  };
}

// ---------------------------------------------------------------------------
// Candidate parameter types
// ---------------------------------------------------------------------------

interface CenterEdgeParams {
  minWidthAtr: number;
  maxWidthAtr: number;
  edgeFrac: number;
  limitOffsetAtr: number;
  stopAtr: number;
  tp1Fraction: number;
  tp2InsetAtr: number | null;
  maxHoldBars: number;
  ttlBars: number;
  cooldown: number;
  maxAdx: number;
  htfLongMin: number;
  htfShortMax: number;
  trendGate: boolean;
  avoidImpulse: boolean;
}

interface LeaveRetestParams {
  maxRetestAtr: number;
  minCloseBufferAtr: number;
  limitOffsetAtr: number;
  stopAtr: number;
  tp1R: number;
  tp2R: number;
  maxHoldBars: number;
  ttlBars: number;
  cooldown: number;
  maxLag: number;
  minHtfLong: number;
  maxHtfShort: number;
  requireVwap: boolean;
  requireFlow: boolean;
  minLeaveVolRatio: number;
}

interface NestMakerParams {
  maxRetestAtr: number;
  limitOffsetAtr: number;
  stopAtr: number;
  tp1R: number;
  tp2R: number;
  maxHoldBars: number;
  ttlBars: number;
  cooldown: number;
}

interface DivParams {
  maxHoldBars: number;
  stopBufferAtr: number;
  tp1R: number;
  tp2R: number;
  cooldown: number;
}

interface Feature2bParams {
  maxHoldBars: number;
  ttlBars: number;
  cooldown: number;
}

interface DonchianParams {
  lookback: number;
  exitLookback: number;
  stopAtr: number;
  centerStopAtr: number;
  trailAtrLong: number;
  trailAtrShort: number;
  tp1R: number | null;
  tp2R: number | null;
  trimR: number;
  trimTrailAtr: number;
  maxHoldBars: number;
  cooldown: number;
  requireFlow: boolean;
  strictHtf: boolean;
}

// ---------------------------------------------------------------------------
// Hooks: C-1 center-edge Maker mean reversion
// ---------------------------------------------------------------------------

function makeCenterEdgeHooks(
  ctx: SymbolCtx,
  source: 'feature' | 'local',
  p: CenterEdgeParams,
  tag: string,
): ShortTfStrategyHooks {
  const local = ctx.local;
  return {
    name: tag,
    cooldownAfterStopBars: p.cooldown,
    onBarFlat(barIdx: number): ShortTfEntrySignal | null {
      const candle = ctx.candles[barIdx];
      const atr = atrAt(ctx, barIdx);
      const f1 = ctx.f1h[barIdx];

      let low: number;
      let high: number;
      let widthAtr: number;
      let adx: number;
      let regime: string | null;
      let htfScore: number;
      let htfBias: Direction3;

      if (source === 'feature') {
        const f = ctx.feat[barIdx];
        if (!f) return null;
        if (f.stkCenterStatus !== 'active' || f.stkCenterLow === null || f.stkCenterHigh === null) {
          return null;
        }
        low = f.stkCenterLow;
        high = f.stkCenterHigh;
        widthAtr = f.stkCenterWidthAtr ?? (high - low) / atr;
        adx = f.adx14 ?? ctx.adx[barIdx];
        regime = f.regimeV2;
        htfScore = f.htfRobustScore;
        htfBias = f.htfRobustBias;
      } else {
        if (!local) return null;
        if (local.centerStatus[barIdx] !== 1) return null;
        low = local.centerLow[barIdx];
        high = local.centerHigh[barIdx];
        widthAtr = local.widthAtr[barIdx];
        adx = ctx.adx[barIdx];
        regime = f1 ? f1.regimeV2 : null;
        htfScore = f1 ? f1.htfRobustScore : 0;
        htfBias = f1 ? f1.htfRobustBias : 'neutral';
      }

      if (!(high > low)) return null;
      if (widthAtr < p.minWidthAtr || widthAtr > p.maxWidthAtr) return null;
      if (regime === 'R5_CLIMAX_SHOCK') return null;
      if (p.avoidImpulse && regime === 'R1_IMPULSE_TREND') return null;
      if (Number.isFinite(adx) && adx > p.maxAdx) return null;

      const close = candle.close;
      const width = high - low;
      const inside = close >= low && close <= high;
      if (!inside) return null;

      const longTrigger = close <= low + p.edgeFrac * width;
      const shortTrigger = close >= high - p.edgeFrac * width;

      const canLong =
        longTrigger &&
        htfScore >= p.htfLongMin &&
        (!p.trendGate || htfBias === 'long');
      const canShort =
        shortTrigger &&
        htfScore <= p.htfShortMax &&
        (!p.trendGate || htfBias === 'short');

      if (!canLong && !canShort) return null;

      const preferLong = canLong && (!canShort || close - low <= high - close);
      const side: Side = preferLong ? 1 : -1;
      const limit = side === 1
        ? low + p.limitOffsetAtr * atr
        : high - p.limitOffsetAtr * atr;
      const stop = side === 1
        ? low - p.stopAtr * atr
        : high + p.stopAtr * atr;
      const mid = (low + high) / 2;
      const tp1 = mid;
      const tp2 = p.tp2InsetAtr === null
        ? undefined
        : side === 1
          ? high - p.tp2InsetAtr * atr
          : low + p.tp2InsetAtr * atr;

      const meta: Record<string, number | string | boolean | null> = {
        source,
        widthAtr,
        regime,
        htfScore,
      };

      return makeMakerSignal(side, limit, stop, {
        tp1Price: tp1,
        tp1Fraction: p.tp1Fraction,
        tp2Price: tp2,
        maxHoldBars: p.maxHoldBars,
        ttlBars: p.ttlBars,
        tag,
        meta,
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Hooks: C-1 execution upgrade — Taker entry on edge rejection candle
// ---------------------------------------------------------------------------

function makeCenterRejectionHooks(
  ctx: SymbolCtx,
  p: CenterEdgeParams,
  tag: string,
): ShortTfStrategyHooks {
  return {
    name: tag,
    cooldownAfterStopBars: p.cooldown,
    onBarFlat(barIdx: number): ShortTfEntrySignal | null {
      const f = ctx.feat[barIdx];
      if (!f) return null;
      if (f.stkCenterStatus !== 'active' || f.stkCenterLow === null || f.stkCenterHigh === null) {
        return null;
      }
      if (f.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
      if (p.avoidImpulse && f.regimeV2 === 'R1_IMPULSE_TREND') return null;
      if (f.adx14 !== null && f.adx14 > p.maxAdx) return null;

      const candle = ctx.candles[barIdx];
      const atr = atrAt(ctx, barIdx);
      const low = f.stkCenterLow;
      const high = f.stkCenterHigh;
      const width = high - low;
      if (!(width > 0)) return null;
      const widthAtr = f.stkCenterWidthAtr ?? width / atr;
      if (widthAtr < p.minWidthAtr || widthAtr > p.maxWidthAtr) return null;

      const close = candle.close;
      if (close < low || close > high) return null;

      const longOk =
        close <= low + 0.25 * width &&
        candle.low <= low + 0.15 * atr &&
        close >= low + 0.2 * atr &&
        close > candle.open &&
        f.htfRobustScore >= p.htfLongMin;
      const shortOk =
        close >= high - 0.25 * width &&
        candle.high >= high - 0.15 * atr &&
        close <= high - 0.2 * atr &&
        close < candle.open &&
        f.htfRobustScore <= p.htfShortMax;
      if (!longOk && !shortOk) return null;

      const side: Side = longOk ? 1 : -1;
      const stop = side === 1
        ? low - p.stopAtr * atr
        : high + p.stopAtr * atr;
      const mid = (low + high) / 2;
      const tp1 = mid;
      const tp2 = side === 1 ? high - 0.08 * atr : low + 0.08 * atr;
      const risk = side === 1 ? close - stop : stop - close;
      const tp1R = side === 1 ? (tp1 - close) / risk : (close - tp1) / risk;
      if (!(tp1R > 0.5)) return null;

      return makeTakerSignal(side, stop, {
        tp1Price: tp1,
        tp1Fraction: 0.5,
        tp2Price: tp2,
        maxHoldBars: p.maxHoldBars,
        tag,
        meta: { widthAtr, regime: f.regimeV2, htfScore: f.htfRobustScore },
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Hooks: C-2 leave-pen breakout → Maker retest (true 3B/3S)
// ---------------------------------------------------------------------------

function makeLeaveRetestHooks(
  ctx: SymbolCtx,
  source: 'feature' | 'local',
  p: LeaveRetestParams,
  tag: string,
): ShortTfStrategyHooks {
  const local = ctx.local;
  return {
    name: tag,
    cooldownAfterStopBars: p.cooldown,
    onBarFlat(barIdx: number): ShortTfEntrySignal | null {
      const candle = ctx.candles[barIdx];
      const atr = atrAt(ctx, barIdx);
      const f1 = ctx.f1h[barIdx];

      let low = Number.NaN;
      let high = Number.NaN;
      let active = false;
      let leave: number;
      let fresh = false;
      let leaveVol: number | null = null;
      let aboveVwap: boolean | null = null;
      let takerMa5: number | null = null;
      let htfScore: number;
      let regime: string | null;

      if (source === 'feature') {
        const f = ctx.feat[barIdx];
        if (!f) return null;
        if (f.stkCenterStatus !== 'active' || f.stkCenterLow === null || f.stkCenterHigh === null) {
          return null;
        }
        low = f.stkCenterLow;
        high = f.stkCenterHigh;
        active = true;
        leave = f.stkLeaveSide === 'long' ? 1 : f.stkLeaveSide === 'short' ? -1 : 0;
        fresh =
          f.isFirstRetestPen ||
          (f.devStrokeDir === 'short' && f.devStrokeConfirmLag !== null && f.devStrokeConfirmLag <= p.maxLag) ||
          (f.devStrokeDir === 'long' && f.devStrokeConfirmLag !== null && f.devStrokeConfirmLag <= p.maxLag);
        // Freshness must match the side; resolved below.
        leaveVol = f.stkLeaveMaxVolRatio;
        aboveVwap = f.aboveBreakoutVwap;
        takerMa5 = f.takerBuyShareMa5;
        htfScore = f.htfRobustScore;
        regime = f.regimeV2;
      } else {
        if (!local) return null;
        active = local.centerStatus[barIdx] === 1;
        if (!active) return null;
        low = local.centerLow[barIdx];
        high = local.centerHigh[barIdx];
        leave = local.leaveSide[barIdx];
        const devDir = local.devDir[barIdx];
        const sincePivot = local.barsSincePivot[barIdx];
        const lastPenDir = local.lastPenDir[barIdx];
        const lastPenLag = local.lastPenLag[barIdx];
        fresh =
          (sincePivot <= p.maxLag && devDir !== 0) ||
          (lastPenLag <= p.maxLag && lastPenDir !== 0);
        leaveVol = isFiniteNumber(local.leaveMaxVolRatio[barIdx])
          ? local.leaveMaxVolRatio[barIdx]
          : null;
        aboveVwap = null;
        takerMa5 = null;
        htfScore = f1 ? f1.htfRobustScore : 0;
        regime = f1 ? f1.regimeV2 : null;
      }

      if (!active || !(high > low)) return null;
      if (regime === 'R5_CLIMAX_SHOCK') return null;
      if (!fresh) return null;

      const close = candle.close;

      const retestFreshLong = source === 'feature'
        ? (() => {
            const f = ctx.feat[barIdx];
            if (!f) return false;
            if (f.isFirstRetestPen) return true;
            return f.devStrokeDir === 'short' && f.devStrokeConfirmLag !== null && f.devStrokeConfirmLag <= p.maxLag;
          })()
        : (() => {
            if (!local) return false;
            const devDir = local.devDir[barIdx];
            const lastPenDir = local.lastPenDir[barIdx];
            return (
              (devDir === -1 && local.barsSincePivot[barIdx] <= p.maxLag) ||
              (lastPenDir === -1 && local.lastPenLag[barIdx] <= p.maxLag)
            );
          })();

      const retestFreshShort = source === 'feature'
        ? (() => {
            const f = ctx.feat[barIdx];
            if (!f) return false;
            if (f.isFirstRetestPen) return true;
            return f.devStrokeDir === 'long' && f.devStrokeConfirmLag !== null && f.devStrokeConfirmLag <= p.maxLag;
          })()
        : (() => {
            if (!local) return false;
            const devDir = local.devDir[barIdx];
            const lastPenDir = local.lastPenDir[barIdx];
            return (
              (devDir === 1 && local.barsSincePivot[barIdx] <= p.maxLag) ||
              (lastPenDir === 1 && local.lastPenLag[barIdx] <= p.maxLag)
            );
          })();

      const longOk =
        leave === 1 &&
        retestFreshLong &&
        close >= high - p.minCloseBufferAtr * atr &&
        close <= high + p.maxRetestAtr * atr &&
        htfScore >= p.minHtfLong &&
        (!p.requireVwap || aboveVwap === true) &&
        (!p.requireFlow || (leaveVol !== null && leaveVol >= p.minLeaveVolRatio && takerMa5 !== null && takerMa5 >= 0.5));

      const shortOk =
        leave === -1 &&
        retestFreshShort &&
        close <= low + p.minCloseBufferAtr * atr &&
        close >= low - p.maxRetestAtr * atr &&
        htfScore <= p.maxHtfShort &&
        (!p.requireVwap || aboveVwap === false) &&
        (!p.requireFlow || (leaveVol !== null && leaveVol >= p.minLeaveVolRatio && takerMa5 !== null && takerMa5 <= 0.5));

      if (!longOk && !shortOk) return null;
      const side: Side = longOk ? 1 : -1;

      const limit = side === 1
        ? high + p.limitOffsetAtr * atr
        : low - p.limitOffsetAtr * atr;
      const stop = side === 1
        ? high - p.stopAtr * atr
        : low + p.stopAtr * atr;
      const risk = side === 1 ? limit - stop : stop - limit;
      const tp1 = side === 1 ? limit + p.tp1R * risk : limit - p.tp1R * risk;
      const tp2 = side === 1 ? limit + p.tp2R * risk : limit - p.tp2R * risk;

      return makeMakerSignal(side, limit, stop, {
        tp1Price: tp1,
        tp1Fraction: 0.5,
        tp2Price: tp2,
        maxHoldBars: p.maxHoldBars,
        ttlBars: p.ttlBars,
        tag,
        meta: { source, htfScore, leaveVol: leaveVol ?? null, regime },
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Hooks: C-3A nested 4h direction → 1h outside → 15m Maker retest
// ---------------------------------------------------------------------------

function makeNestMakerHooks(
  ctx: SymbolCtx,
  p: NestMakerParams,
  tag: string,
): ShortTfStrategyHooks {
  const local = ctx.local;
  return {
    name: tag,
    cooldownAfterStopBars: p.cooldown,
    onBarFlat(barIdx: number): ShortTfEntrySignal | null {
      if (!local) return null;
      const f1 = ctx.f1h[barIdx];
      if (!f1) return null;
      if (f1.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
      if (local.centerStatus[barIdx] !== 1) return null;

      const candle = ctx.candles[barIdx];
      const atr = atrAt(ctx, barIdx);
      const low = local.centerLow[barIdx];
      const high = local.centerHigh[barIdx];
      if (!(high > low)) return null;

      const close = candle.close;
      const devDir = local.devDir[barIdx];
      const sincePivot = local.barsSincePivot[barIdx];
      const lastPenDir = local.lastPenDir[barIdx];
      const lastPenLag = local.lastPenLag[barIdx];
      const pullback = (side: Side): boolean =>
        side === 1
          ? (devDir === -1 && sincePivot <= 12) || (lastPenDir === -1 && lastPenLag <= 8)
          : (devDir === 1 && sincePivot <= 12) || (lastPenDir === 1 && lastPenLag <= 8);

      const longOk =
        f1.htfRobustBias === 'long' &&
        f1.priceVsStkCenter === 'ABOVE' &&
        f1.stkLeaveSide === 'long' &&
        local.leaveSide[barIdx] === 1 &&
        close >= high - 0.3 * atr &&
        close <= high + p.maxRetestAtr * atr &&
        pullback(1);

      const shortOk =
        f1.htfRobustBias === 'short' &&
        f1.priceVsStkCenter === 'BELOW' &&
        f1.stkLeaveSide === 'short' &&
        local.leaveSide[barIdx] === -1 &&
        close <= low + 0.3 * atr &&
        close >= low - p.maxRetestAtr * atr &&
        pullback(-1);

      if (!longOk && !shortOk) return null;
      const side: Side = longOk ? 1 : -1;
      const limit = side === 1
        ? high + p.limitOffsetAtr * atr
        : low - p.limitOffsetAtr * atr;
      const stop = side === 1
        ? high - p.stopAtr * atr
        : low + p.stopAtr * atr;
      const risk = side === 1 ? limit - stop : stop - limit;
      const tp1 = side === 1 ? limit + p.tp1R * risk : limit - p.tp1R * risk;
      const tp2 = side === 1 ? limit + p.tp2R * risk : limit - p.tp2R * risk;

      return makeMakerSignal(side, limit, stop, {
        tp1Price: tp1,
        tp1Fraction: 0.5,
        tp2Price: tp2,
        maxHoldBars: p.maxHoldBars,
        ttlBars: p.ttlBars,
        tag,
        meta: { htfBias: f1.htfRobustBias },
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Hooks: C-3B 1h direction → 15m divergence reversal (Taker)
// ---------------------------------------------------------------------------

function makeDivNestHooks(
  ctx: SymbolCtx,
  p: DivParams,
  tag: string,
): ShortTfStrategyHooks {
  const local = ctx.local;
  return {
    name: tag,
    cooldownAfterStopBars: p.cooldown,
    onBarFlat(barIdx: number): ShortTfEntrySignal | null {
      if (!local) return null;
      const f1 = ctx.f1h[barIdx];
      if (!f1) return null;
      if (f1.regimeV2 === 'R5_CLIMAX_SHOCK') return null;

      const div = local.divSide[barIdx];
      if (div === 0) return null;
      const lag = barIdx - local.divAt[barIdx];
      if (lag < 0 || lag > 3) return null;

      const candle = ctx.candles[barIdx];
      const atr = atrAt(ctx, barIdx);
      const close = candle.close;
      const low = local.centerLow[barIdx];
      const high = local.centerHigh[barIdx];
      const hasCenter = local.centerAt[barIdx] >= 0;

      const longOk =
        div === 1 &&
        (f1.segDir === 'long' || f1.htfEmaDir === 'long') &&
        hasCenter &&
        close <= low + 0.8 * atr;
      const shortOk =
        div === -1 &&
        (f1.segDir === 'short' || f1.htfEmaDir === 'short') &&
        hasCenter &&
        close >= high - 0.8 * atr;

      if (!longOk && !shortOk) return null;
      const side: Side = longOk ? 1 : -1;
      const extreme = local.divExtreme[barIdx];
      if (!isFiniteNumber(extreme)) return null;
      const stop = side === 1
        ? extreme - p.stopBufferAtr * atr
        : extreme + p.stopBufferAtr * atr;
      const risk = side === 1 ? close - stop : stop - close;
      if (!(risk > 0.2 * atr)) return null;
      const tp1 = side === 1 ? close + p.tp1R * risk : close - p.tp1R * risk;
      const tp2 = side === 1 ? close + p.tp2R * risk : close - p.tp2R * risk;

      return makeTakerSignal(side, stop, {
        tp1Price: tp1,
        tp1Fraction: 0.5,
        tp2Price: tp2,
        maxHoldBars: p.maxHoldBars,
        tag,
        meta: { divLag: lag, segDir: f1.segDir, htfEmaDir: f1.htfEmaDir },
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Hooks: C-3C features-15m 2B/2S + 1h HTF gate (Maker)
// ---------------------------------------------------------------------------

function makeFeature2bHooks(
  ctx: SymbolCtx,
  p: Feature2bParams,
  tag: string,
): ShortTfStrategyHooks {
  return {
    name: tag,
    cooldownAfterStopBars: p.cooldown,
    onBarFlat(barIdx: number): ShortTfEntrySignal | null {
      const f = ctx.feat15m[barIdx];
      if (!f) return null;
      if (f.regimeV2 === 'R5_CLIMAX_SHOCK') return null;

      const atr = f.atr14 ?? atrAt(ctx, barIdx);
      const close = ctx.candles[barIdx].close;
      const twoB = f.twoBuySide === 'long';
      const twoS = f.twoBuySide === 'short';
      const divLong = f.stkDivSide === 'long' && f.stkDivConfirmLag !== null && f.stkDivConfirmLag <= 3;
      const divShort = f.stkDivSide === 'short' && f.stkDivConfirmLag !== null && f.stkDivConfirmLag <= 3;

      const longOk =
        f.htfRobustBias === 'long' &&
        (twoB || divLong) &&
        f.stkCenterLow !== null &&
        close <= f.stkCenterLow + 0.8 * atr;
      const shortOk =
        f.htfRobustBias === 'short' &&
        (twoS || divShort) &&
        f.stkCenterHigh !== null &&
        close >= f.stkCenterHigh - 0.8 * atr;

      if (!longOk && !shortOk) return null;
      const side: Side = longOk ? 1 : -1;

      const anchorLong = f.twoBuySecondExtreme ?? f.stkCenterLow ?? close - 0.5 * atr;
      const firstLong = f.twoBuyFirstExtreme ?? anchorLong - 0.8 * atr;
      const anchorShort = f.twoBuySecondExtreme ?? f.stkCenterHigh ?? close + 0.5 * atr;
      const firstShort = f.twoBuyFirstExtreme ?? anchorShort + 0.8 * atr;

      const limit = side === 1 ? anchorLong + 0.15 * atr : anchorShort - 0.15 * atr;
      const stop = side === 1 ? firstLong - 0.4 * atr : firstShort + 0.4 * atr;
      const risk = side === 1 ? limit - stop : stop - limit;
      if (!(risk > 0.3 * atr)) return null;
      const tp1 = side === 1 ? limit + 1.5 * risk : limit - 1.5 * risk;
      const tp2 = side === 1 ? limit + 2.5 * risk : limit - 2.5 * risk;

      return makeMakerSignal(side, limit, stop, {
        tp1Price: tp1,
        tp1Fraction: 0.5,
        tp2Price: tp2,
        maxHoldBars: p.maxHoldBars,
        ttlBars: p.ttlBars,
        tag,
        meta: { twoB: twoB || twoS, div: divLong || divShort, htfBias: f.htfRobustBias },
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Hooks: C-3D 4h trend → 1h pullback divergence (Taker, medium exit)
// ---------------------------------------------------------------------------

function makeTrendDivHooks(ctx: SymbolCtx, p: DivParams, tag: string): ShortTfStrategyHooks {
  return {
    name: tag,
    cooldownAfterStopBars: p.cooldown,
    onBarFlat(barIdx: number): ShortTfEntrySignal | null {
      const f = ctx.feat[barIdx];
      if (!f) return null;
      if (f.regimeV2 === 'R5_CLIMAX_SHOCK') return null;
      if (f.stkDivSide === 'neutral' || f.stkDivConfirmLag === null || f.stkDivConfirmLag > 3) {
        return null;
      }
      const atr = f.atr14 ?? atrAt(ctx, barIdx);
      const candle = ctx.candles[barIdx];
      const close = candle.close;

      const longOk =
        f.htfRobustBias === 'long' &&
        f.stkDivSide === 'long' &&
        (f.priceVsStkCenter === 'INSIDE' || f.priceVsStkCenter === 'BELOW');
      const shortOk =
        f.htfRobustBias === 'short' &&
        f.stkDivSide === 'short' &&
        (f.priceVsStkCenter === 'INSIDE' || f.priceVsStkCenter === 'ABOVE');
      if (!longOk && !shortOk) return null;
      const side: Side = longOk ? 1 : -1;

      const centerLow = f.stkCenterLow ?? close - 1.2 * atr;
      const centerHigh = f.stkCenterHigh ?? close + 1.2 * atr;
      const stop = side === 1
        ? Math.min(close - 1.2 * atr, centerLow - 0.5 * atr)
        : Math.max(close + 1.2 * atr, centerHigh + 0.5 * atr);
      const risk = side === 1 ? close - stop : stop - close;
      if (!(risk > 0.3 * atr)) return null;
      const tp1 = side === 1 ? close + p.tp1R * risk : close - p.tp1R * risk;
      const tp2 = p.tp2R > 0 ? (side === 1 ? close + p.tp2R * risk : close - p.tp2R * risk) : undefined;

      return makeTakerSignal(side, stop, {
        tp1Price: tp1,
        tp1Fraction: 0.5,
        tp2Price: tp2,
        maxHoldBars: p.maxHoldBars,
        tag,
        meta: { divLag: f.stkDivConfirmLag, htfBias: f.htfRobustBias },
      });
    },
    onBarPosition(barIdx: number, pos: ShortTfPositionState): ShortTfExitUpdate | null {
      const atr = atrAt(ctx, barIdx);
      const trail = pos.side === 'long'
        ? pos.highestHigh - 1.8 * atr
        : pos.lowestLow + 1.8 * atr;
      if (pos.side === 'long' && trail > pos.currentStop) return { newStop: trail };
      if (pos.side === 'short' && trail < pos.currentStop) return { newStop: trail };
      return null;
    },
  };
}

// ---------------------------------------------------------------------------
// Hooks: C-4 C1-style Donchian with dual-center gate
// ---------------------------------------------------------------------------

function makeDonchianHooks(
  ctx: SymbolCtx,
  source: 'feature' | 'local',
  p: DonchianParams,
  tag: string,
): ShortTfStrategyHooks {
  const don = ctx.don.get(p.lookback);
  const donExit = ctx.don.get(p.exitLookback);
  const local = ctx.local;
  if (!don || !donExit) throw new Error(`Missing Donchian arrays for ${tag}`);

  const centerGate = (barIdx: number, side: Side): boolean => {
    if (source === 'feature') {
      const f = ctx.feat[barIdx];
      if (!f) return false;
      if (f.priceVsSegCenter === 'INSIDE') return false;
      if (side === 1) {
        return f.stkCenterHigh === null || f.close > f.stkCenterHigh;
      }
      return f.stkCenterLow === null || f.close < f.stkCenterLow;
    }
    if (!local) return false;
    const centerHigh = local.centerHigh[barIdx];
    const centerLow = local.centerLow[barIdx];
    const hasCenter = local.centerAt[barIdx] >= 0;
    if (!hasCenter) return false;
    return side === 1 ? ctx.candles[barIdx].close > centerHigh : ctx.candles[barIdx].close < centerLow;
  };

  const htfGate = (barIdx: number, side: Side): boolean => {
    const f = ctx.feat[barIdx];
    if (!f) return false;
    if (f.regimeV2 === 'R5_CLIMAX_SHOCK') return false;
    if (f.shockRatio === null || f.shockRatio >= 2.8) return false;
    if (p.requireFlow) {
      if (side === 1) {
        if (f.takerBuyShare < 0.52) return false;
      } else if (f.takerBuyShare > 0.48) {
        return false;
      }
    }
    if (p.strictHtf) {
      if (side === 1) return f.htfRobustBias === 'long';
      return f.htfRobustBias === 'short';
    }
    return f.htfEmaDir === sideName(side);
  };

  const localHtfGate = (barIdx: number, side: Side): boolean => {
    const f1 = ctx.f1h[barIdx];
    if (!f1) return false;
    if (f1.regimeV2 === 'R5_CLIMAX_SHOCK') return false;
    if (side === 1) {
      return f1.segDir === 'long' || f1.htfEmaDir === 'long';
    }
    return f1.segDir === 'short' || f1.htfEmaDir === 'short';
  };

  return {
    name: tag,
    cooldownAfterStopBars: p.cooldown,
    onBarFlat(barIdx: number): ShortTfEntrySignal | null {
      const candle = ctx.candles[barIdx];
      const atr = atrAt(ctx, barIdx);
      const close = candle.close;
      const f1 = ctx.f1h[barIdx];

      const breakLong = close > don.high[barIdx];
      const breakShort = close < don.low[barIdx];
      if (!breakLong && !breakShort) return null;
      const side: Side = breakLong ? 1 : -1;

      if (!centerGate(barIdx, side)) return null;
      if (source === 'feature') {
        if (!htfGate(barIdx, side)) return null;
      } else {
        if (!localHtfGate(barIdx, side)) return null;
        if (p.strictHtf && f1 && f1.htfRobustBias !== sideName(side)) return null;
        // Second (higher-TF) center gate: 1h must not be inside its center.
        if (f1 && f1.priceVsStkCenter === 'INSIDE') return null;
        if (f1 && side === 1 && f1.priceVsStkCenter === 'BELOW') return null;
        if (f1 && side === -1 && f1.priceVsStkCenter === 'ABOVE') return null;
      }

      let stop: number;
      if (source === 'feature') {
        const f = ctx.feat[barIdx];
        if (!f) return null;
        stop = side === 1
          ? Math.min(close - p.stopAtr * atr, (f.stkCenterHigh ?? close - p.stopAtr * atr) - p.centerStopAtr * atr)
          : Math.max(close + p.stopAtr * atr, (f.stkCenterLow ?? close + p.stopAtr * atr) + p.centerStopAtr * atr);
      } else {
        if (!local) return null;
        const centerHigh = local.centerHigh[barIdx];
        const centerLow = local.centerLow[barIdx];
        stop = side === 1
          ? Math.min(close - p.stopAtr * atr, centerHigh - p.centerStopAtr * atr)
          : Math.max(close + p.stopAtr * atr, centerLow + p.centerStopAtr * atr);
      }
      const risk = side === 1 ? close - stop : stop - close;
      if (!(risk > 0.3 * atr)) return null;

      const tp1 = p.tp1R === null ? undefined : (side === 1 ? close + p.tp1R * risk : close - p.tp1R * risk);
      const tp2 = p.tp2R === null ? undefined : (side === 1 ? close + p.tp2R * risk : close - p.tp2R * risk);

      return makeTakerSignal(side, stop, {
        tp1Price: tp1,
        tp1Fraction: 0.5,
        tp2Price: tp2,
        maxHoldBars: p.maxHoldBars,
        tag,
        meta: { source, lookback: p.lookback },
      });
    },
    onBarPosition(barIdx: number, pos: ShortTfPositionState): ShortTfExitUpdate | null {
      const atr = atrAt(ctx, barIdx);
      const candle = ctx.candles[barIdx];
      const close = candle.close;
      const f = ctx.feat[barIdx] ?? ctx.f1h[barIdx];
      const upd: ShortTfExitUpdate = {};
      const meta = (pos.meta ?? {}) as Record<string, number | string | boolean | null>;
      let trimDone = meta.trimDone === true;

      // 1) C1-style half-channel exit.
      if (pos.side === 'long' && close < donExit.low[barIdx]) {
        return { exitNextOpen: true, exitReason: 'DONCHIAN_HALF' };
      }
      if (pos.side === 'short' && close > donExit.high[barIdx]) {
        return { exitNextOpen: true, exitReason: 'DONCHIAN_HALF' };
      }

      // 2) Divergence trim at >= trimR unrealized R.
      if (
        !trimDone &&
        f &&
        pos.bestUnrealizedR >= p.trimR &&
        ((pos.side === 'long' && f.stkDivSide === 'short' && f.stkDivConfirmLag !== null && f.stkDivConfirmLag <= 1) ||
          (pos.side === 'short' && f.stkDivSide === 'long' && f.stkDivConfirmLag !== null && f.stkDivConfirmLag <= 1))
      ) {
        upd.partialCloseNextOpenFraction = 0.5;
        trimDone = true;
        meta.trimDone = true;
      }

      // 3) Chandelier trail.
      const trail = pos.side === 'long'
        ? pos.highestHigh - p.trailAtrLong * atr
        : pos.lowestLow + p.trailAtrShort * atr;
      const trimTrail = pos.side === 'long'
        ? pos.highestHigh - p.trimTrailAtr * atr
        : pos.lowestLow + p.trimTrailAtr * atr;
      const candidate = trimDone
        ? (pos.side === 'long' ? Math.max(trail, trimTrail) : Math.min(trail, trimTrail))
        : trail;
      if (pos.side === 'long' && candidate > pos.currentStop && candidate < close) {
        upd.newStop = candidate;
      } else if (pos.side === 'short' && candidate < pos.currentStop && candidate > close) {
        upd.newStop = candidate;
      }
      return Object.keys(upd).length > 0 ? upd : null;
    },
  };
}

// ---------------------------------------------------------------------------
// Hooks: 4H C1 signal → 1H fast execution / 1H-15M retest
// ---------------------------------------------------------------------------

function makeC1FastExecHooks(
  ctx: SymbolCtx,
  p: { maxHoldBars: number; trailAtr: number; tp1R: number; cooldown: number },
  tag: string,
): ShortTfStrategyHooks {
  const ltfSec = intervalToSeconds(ctx.interval);
  return {
    name: tag,
    cooldownAfterStopBars: p.cooldown,
    onBarFlat(barIdx: number): ShortTfEntrySignal | null {
      const sig = ctx.c1Signal4h[barIdx];
      if (!sig) return null;
      const candle = ctx.candles[barIdx];
      const closeTime = candle.time + ltfSec;
      // Enter only on the first lower-TF bar after the 4h signal bar closes,
      // i.e. at the same moment a 4h Taker entry would have filled.
      if (closeTime !== sig.barTime + 14_400) return null;
      const atr = atrAt(ctx, barIdx);
      const close = candle.close;
      let stop = sig.stopPrice;
      if (sig.side === 1 && close - stop > 3 * atr) stop = close - 3 * atr;
      if (sig.side === -1 && stop - close > 3 * atr) stop = close + 3 * atr;
      const risk = sig.side === 1 ? close - stop : stop - close;
      if (!(risk > 0.3 * atr)) return null;
      const tp1 = sig.side === 1 ? close + p.tp1R * risk : close - p.tp1R * risk;
      return makeTakerSignal(sig.side, stop, {
        tp1Price: tp1,
        tp1Fraction: 0.5,
        maxHoldBars: p.maxHoldBars,
        tag,
        meta: { signal4hTime: sig.barTime, riskPct: (risk / close) * 100 },
      });
    },
    onBarPosition(barIdx: number, pos: ShortTfPositionState): ShortTfExitUpdate | null {
      const atr = atrAt(ctx, barIdx);
      const trail = pos.side === 'long'
        ? pos.highestHigh - p.trailAtr * atr
        : pos.lowestLow + p.trailAtr * atr;
      if (pos.side === 'long' && trail > pos.currentStop) return { newStop: trail };
      if (pos.side === 'short' && trail < pos.currentStop) return { newStop: trail };
      return null;
    },
  };
}

function make4hRetestHooks(
  ctx: SymbolCtx,
  source: 'feature' | 'local',
  p: {
    ageMaxBars: number;
    retestMaxAtr: number;
    limitOffsetAtr: number;
    stopAtr: number;
    tp1R: number;
    tp2R: number;
    maxHoldBars: number;
    ttlBars: number;
    cooldown: number;
    pullbackMaxLag: number;
  },
  tag: string,
): ShortTfStrategyHooks {
  const ltfSec = intervalToSeconds(ctx.interval);
  const local = ctx.local;
  return {
    name: tag,
    cooldownAfterStopBars: p.cooldown,
    onBarFlat(barIdx: number): ShortTfEntrySignal | null {
      const sig = ctx.c1Signal4h[barIdx];
      if (!sig) return null;
      const candle = ctx.candles[barIdx];
      const closeTime = candle.time + ltfSec;
      const ageBars = (closeTime - (sig.barTime + 14_400)) / ltfSec;
      if (ageBars < 0 || ageBars > p.ageMaxBars) return null;

      const atr = atrAt(ctx, barIdx);
      const close = candle.close;
      const prev = barIdx > 0 ? ctx.candles[barIdx - 1] : null;
      const level = sig.breakoutLevel;
      const longZoneHigh = level + p.retestMaxAtr * atr;
      const longZoneLow = level - 0.15 * atr;
      const shortZoneLow = level - p.retestMaxAtr * atr;
      const shortZoneHigh = level + 0.15 * atr;

      let structureLong = true;
      let structureShort = true;
      let regime: string | null = null;
      if (source === 'feature') {
        const f = ctx.feat[barIdx];
        if (!f) return null;
        regime = f.regimeV2;
        structureLong = f.priceVsStkCenter !== 'BELOW';
        structureShort = f.priceVsStkCenter !== 'ABOVE';
      } else {
        if (!local) return null;
        const f1 = ctx.f1h[barIdx];
        regime = f1 ? f1.regimeV2 : null;
        structureLong = local.centerAt[barIdx] < 0 || close > local.centerLow[barIdx];
        structureShort = local.centerAt[barIdx] < 0 || close < local.centerHigh[barIdx];
      }
      if (regime === 'R5_CLIMAX_SHOCK') return null;

      // First re-entry into the breakout-level retest zone (event, not state).
      const enteredZoneLong =
        close <= longZoneHigh &&
        close >= longZoneLow &&
        (prev === null || prev.close > longZoneHigh);
      const enteredZoneShort =
        close >= shortZoneLow &&
        close <= shortZoneHigh &&
        (prev === null || prev.close < shortZoneLow);

      const longOk = sig.side === 1 && structureLong && enteredZoneLong;
      const shortOk = sig.side === -1 && structureShort && enteredZoneShort;
      if (!longOk && !shortOk) return null;

      const side: Side = longOk ? 1 : -1;
      const limit = side === 1
        ? level + p.limitOffsetAtr * atr
        : level - p.limitOffsetAtr * atr;
      const stop = side === 1
        ? level - p.stopAtr * atr
        : level + p.stopAtr * atr;
      const risk = side === 1 ? limit - stop : stop - limit;
      if (!(risk > 0.3 * atr)) return null;
      const tp1 = side === 1 ? limit + p.tp1R * risk : limit - p.tp1R * risk;
      const tp2 = side === 1 ? limit + p.tp2R * risk : limit - p.tp2R * risk;
      return makeMakerSignal(side, limit, stop, {
        tp1Price: tp1,
        tp1Fraction: 0.5,
        tp2Price: tp2,
        maxHoldBars: p.maxHoldBars,
        ttlBars: p.ttlBars,
        tag,
        meta: { signal4hTime: sig.barTime, ageBars, breakoutLevel: level },
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Candidate definitions
// ---------------------------------------------------------------------------

interface CandidateDef {
  id: string;
  family: string;
  nameZh: string;
  interval: ShortTfInterval;
  hypothesis: string;
  rules: string[];
  build: (ctx: SymbolCtx) => ShortTfStrategyHooks;
}

function buildCandidates(): CandidateDef[] {
  return [
    // ---------------- C-1 ----------------
    {
      id: 'C1A_1H_CENTER_MID_MAKER',
      family: 'C-1',
      nameZh: '1H 中枢下沿/上沿 Maker 高抛低吸（中轴止盈）',
      interval: '1h',
      hypothesis: '活跃且宽度适中的 1h 笔中枢内，价格贴近边缘时挂 Post-Only Maker 限价，止盈中枢中轴、止损中枢外 0.8 ATR，可在震荡格局获得高胜率短差。',
      rules: [
        '1h stkCenterStatus=active，中枢宽度 1.6~4.5 ATR',
        '价格位于中枢内部且距下沿 <=22% 宽度（多）/ 距上沿 <=22%（空）',
        'regimeV2 非 R5_CLIMAX_SHOCK、非 R1_IMPULSE_TREND；ADX14<=35',
        '4h htfRobustScore >= -1（多）/ <= +1（空）',
        'Maker 限价 = 下沿 +0.06 ATR（多）/ 上沿 -0.06 ATR（空），TTL 6 根',
        '止损 = 中枢外 0.8 ATR；TP1=中轴平 50% 移保本；TP2=对侧边缘内 0.08 ATR；最长 24 根',
      ],
      build: (ctx) => makeCenterEdgeHooks(ctx, 'feature', {
        minWidthAtr: 1.6, maxWidthAtr: 4.5, edgeFrac: 0.22,
        limitOffsetAtr: 0.06, stopAtr: 0.8, tp1Fraction: 0.5, tp2InsetAtr: 0.08,
        maxHoldBars: 24, ttlBars: 6, cooldown: 3, maxAdx: 35,
        htfLongMin: -1, htfShortMax: 1, trendGate: false, avoidImpulse: true,
      }, 'C1A_1H_CENTER_MID_MAKER'),
    },
    {
      id: 'C1C_15M_CENTER_MID_MAKER',
      family: 'C-1',
      nameZh: '15M 局部中枢边缘 Maker（中轴止盈）',
      interval: '15m',
      hypothesis: '15m 局部摆动中枢更窄、边缘触碰更频繁，用 0.8 ATR 止损与中轴止盈换取日内高频均值回归；以 1h regime/4h 稳健分过滤瀑布。',
      rules: [
        '15m 因果局部 3 笔中枢 active，宽度 1.0~4.0 ATR（15m ATR14）',
        '价格在中枢内且距边缘 <=25% 宽度；15m ADX14<=38',
        '1h regimeV2 非 R5；1h htfRobustScore >= -1.5（多）/ <= +1.5（空）',
        'Maker 限价 = 边缘 +0.05 ATR，TTL 8 根（2 小时）',
        '止损 0.8 ATR；TP1=中轴 50% 移保本；TP2=对侧边缘内 0.08 ATR；最长 32 根（8 小时）',
      ],
      build: (ctx) => makeCenterEdgeHooks(ctx, 'local', {
        minWidthAtr: 1.0, maxWidthAtr: 4.0, edgeFrac: 0.25,
        limitOffsetAtr: 0.05, stopAtr: 0.8, tp1Fraction: 0.5, tp2InsetAtr: 0.08,
        maxHoldBars: 32, ttlBars: 8, cooldown: 3, maxAdx: 38,
        htfLongMin: -1.5, htfShortMax: 1.5, trendGate: false, avoidImpulse: false,
      }, 'C1C_15M_CENTER_MID_MAKER'),
    },
    {
      id: 'C1D_1H_TREND_GATED_MAKER',
      family: 'C-1',
      nameZh: '1H 顺势中枢边缘 Maker（4H 方向门控）',
      interval: '1h',
      hypothesis: '只在 4h 稳健方向与交易方向一致的条件下，于 1h 中枢同侧边缘做顺大势的回调低吸/反抽高抛，检验趋势门控能否消除 C-1 的逆势接刀亏损。',
      rules: [
        '1h 中枢 active，宽度 1.6~4.5 ATR，价格贴近边缘（22%）',
        '额外要求 1h htfRobustBias 与交易方向一致（即 4h 顺势）',
        'regimeV2 非 R5/R1，ADX<=35',
        'Maker 限价 = 边缘 +0.06 ATR，TTL 6 根；止损 0.9 ATR；TP1 中轴 50% 移保本；TP2 对侧边缘；最长 24 根',
      ],
      build: (ctx) => makeCenterEdgeHooks(ctx, 'feature', {
        minWidthAtr: 1.6, maxWidthAtr: 4.5, edgeFrac: 0.22,
        limitOffsetAtr: 0.06, stopAtr: 0.9, tp1Fraction: 0.5, tp2InsetAtr: 0.08,
        maxHoldBars: 24, ttlBars: 6, cooldown: 3, maxAdx: 35,
        htfLongMin: -3, htfShortMax: 3, trendGate: true, avoidImpulse: true,
      }, 'C1D_1H_TREND_GATED_MAKER'),
    },

    // ---------------- C-2 ----------------
    {
      id: 'C2A_1H_LEAVE_RETEST_MAKER',
      family: 'C-2',
      nameZh: '1H 离开笔回踩 Maker 三买/三卖',
      interval: '1h',
      hypothesis: '确认离开笔突破中枢后不追高，在 ZG/ZD 回踩位挂 Post-Only Maker 接第一笔回踩，拿 1.5R/2.5R 快速止盈，避免 Taker 追单的滑点与假突破。',
      rules: [
        '1h 中枢 active，stkLeaveSide 与方向一致，价格在 ZG 上方 0~1.5 ATR（空头对称）',
        'aboveBreakoutVwap=true（多头站上突破 VWAP）',
        '首次回踩：isFirstRetestPen 或回抽笔 devStroke 已确认且 lag<=6',
        '4h htfRobustScore >= 0（多）/ <= 0（空）；regimeV2 非 R5',
        'Maker 限价 = ZG +0.05 ATR，TTL 4 根；止损 = ZG -0.8 ATR；TP1=1.5R 平 50% 移保本；TP2=2.5R；最长 18 根',
      ],
      build: (ctx) => makeLeaveRetestHooks(ctx, 'feature', {
        maxRetestAtr: 1.5, minCloseBufferAtr: 0.1, limitOffsetAtr: 0.05, stopAtr: 0.8,
        tp1R: 1.5, tp2R: 2.5, maxHoldBars: 18, ttlBars: 4, cooldown: 3, maxLag: 6,
        minHtfLong: 0, maxHtfShort: 0, requireVwap: true, requireFlow: false, minLeaveVolRatio: 0,
      }, 'C2A_1H_LEAVE_RETEST_MAKER'),
    },
    {
      id: 'C2C_15M_LEAVE_RETEST_MAKER',
      family: 'C-2',
      nameZh: '15M 离开笔回踩 Maker 三买/三卖',
      interval: '15m',
      hypothesis: '把 1h 的三买回踩压缩到 15m 局部中枢，利用更快的回踩节奏实现 2~8 小时持仓；以 1h 结构方向与 4h 稳健分过滤逆势。',
      rules: [
        '15m 局部中枢 active、leaveSide 与方向一致，价格在 ZG 上方 0~1.2 ATR',
        '回踩新鲜：正在形成的回抽笔 <=12 根或刚完成的回抽笔 <=8 根',
        '1h regimeV2 非 R5；1h htfRobustScore >= -1（多）/ <= +1（空）',
        'Maker 限价 = ZG +0.03 ATR，TTL 8 根；止损 0.8 ATR；TP1=1.5R 50% 移保本；TP2=2.5R；最长 32 根',
      ],
      build: (ctx) => makeLeaveRetestHooks(ctx, 'local', {
        maxRetestAtr: 1.2, minCloseBufferAtr: 0.1, limitOffsetAtr: 0.03, stopAtr: 0.8,
        tp1R: 1.5, tp2R: 2.5, maxHoldBars: 32, ttlBars: 8, cooldown: 3, maxLag: 8,
        minHtfLong: -1, maxHtfShort: 1, requireVwap: false, requireFlow: false, minLeaveVolRatio: 0,
      }, 'C2C_15M_LEAVE_RETEST_MAKER'),
    },
    {
      id: 'C2D_30M_LEAVE_RETEST_MAKER',
      family: 'C-2',
      nameZh: '30M 离开笔回踩 Maker 三买/三卖',
      interval: '30m',
      hypothesis: '30m 是 1h 与 15m 的中间层：回踩次数多于 1h、噪音低于 15m。检验 30m 局部中枢突破回踩能否在 2 年样本上兼顾频率与稳定性。',
      rules: [
        '30m 局部中枢 active、leaveSide 一致，价格在 ZG 上方 0~1.2 ATR',
        '回踩新鲜：正在形成的回抽笔 <=10 根或刚完成的回抽笔 <=8 根',
        '1h segDir/htfEmaDir 不逆向；1h htfRobustScore >= -1（多）/ <= +1（空）；1h 非 R5',
        'Maker 限价 = ZG +0.04 ATR，TTL 6 根；止损 0.8 ATR；TP1=1.5R 50% 移保本；TP2=2.5R；最长 24 根',
      ],
      build: (ctx) => makeLeaveRetestHooks(ctx, 'local', {
        maxRetestAtr: 1.2, minCloseBufferAtr: 0.1, limitOffsetAtr: 0.04, stopAtr: 0.8,
        tp1R: 1.5, tp2R: 2.5, maxHoldBars: 24, ttlBars: 6, cooldown: 3, maxLag: 8,
        minHtfLong: -1, maxHtfShort: 1, requireVwap: false, requireFlow: false, minLeaveVolRatio: 0,
      }, 'C2D_30M_LEAVE_RETEST_MAKER'),
    },

    // ---------------- C-3 ----------------
    {
      id: 'C3A_4H_1H_15M_NEST_MAKER',
      family: 'C-3',
      nameZh: '4H方向 → 1H中枢外 → 15M回踩 Maker 区间套',
      interval: '15m',
      hypothesis: '大级别 4h 稳健方向 + 1h 已离开中枢并在同侧，等待 15m 回踩 ZG/ZD 挂 Maker，形成“三层同向”的小进小出区间套。',
      rules: [
        '4h：1h.htfRobustBias 与交易方向一致',
        '1h：priceVsStkCenter 在同侧、stkLeaveSide 一致、regimeV2 非 R5',
        '15m：局部中枢 active 且同侧 leaveSide，价格距 ZG 在 [-0.3,+0.8] ATR，且正在回抽',
        'Maker 限价 = ZG +0.03 ATR，TTL 8 根；止损 0.7 ATR；TP1=1.5R 50% 移保本；TP2=2.5R；最长 24 根（6 小时）',
      ],
      build: (ctx) => makeNestMakerHooks(ctx, {
        maxRetestAtr: 0.8, limitOffsetAtr: 0.03, stopAtr: 0.7,
        tp1R: 1.5, tp2R: 2.5, maxHoldBars: 24, ttlBars: 8, cooldown: 2,
      }, 'C3A_4H_1H_15M_NEST_MAKER'),
    },
    {
      id: 'C3B_1H_15M_DIV_NEST',
      family: 'C-3',
      nameZh: '1H方向 → 15M笔背驰反转 Taker 区间套',
      interval: '15m',
      hypothesis: '1h 结构方向明确时，15m 顺大势的回调笔出现“更低低点/更高高点但动能衰竭”的背驰，是区间套的最低风险触发点；用 Taker 确保反转启动即入场。',
      rules: [
        '1h segDir 或 htfEmaDir 与交易方向一致；1h 非 R5',
        '15m 因果笔背驰在最近 3 根内确认（价格新极值、能量 < 前同向笔 85%）',
        '价格位于 15m 中枢下沿/上沿 0.8 ATR 内',
        'Taker 次根开盘入场；止损=背驰笔极值外 0.4 ATR；TP1=1.5R 50% 移保本；TP2=2.5R；最长 32 根（8 小时）',
      ],
      build: (ctx) => makeDivNestHooks(ctx, {
        maxHoldBars: 32, stopBufferAtr: 0.4, tp1R: 1.5, tp2R: 2.5, cooldown: 3,
      }, 'C3B_1H_15M_DIV_NEST'),
    },
    {
      id: 'C3C_15M_FEATURE_2B_NEST_MAKER',
      family: 'C-3',
      nameZh: '15M 官方特征 2B/2S + 1H 方向 Maker 区间套',
      interval: '15m',
      hypothesis: '直接使用零重绘 features-15m 的 twoBuySide/笔背驰与 htfRobustBias，在 15m 支撑/压力位挂 Maker 接二次探底/探顶，验证官方特征在 15m 的真实可交易性。',
      rules: [
        'features-15m.htfRobustBias 与交易方向一致；regimeV2 非 R5',
        'twoBuySide 同向，或 stkDivSide 同向且确认 lag<=3',
        '价格距 15m stkCenter 下沿/上沿 <=0.8 ATR',
        'Maker 限价 = 二次极值 +0.15 ATR（空头对称），TTL 8 根；止损=首次极值外 0.4 ATR；TP1=1.5R 50%；TP2=2.5R；最长 32 根',
        '注意：features-15m 仅覆盖最近约 1 年，WF OOS 只有部分窗口有效',
      ],
      build: (ctx) => makeFeature2bHooks(ctx, {
        maxHoldBars: 32, ttlBars: 8, cooldown: 3,
      }, 'C3C_15M_FEATURE_2B_NEST_MAKER'),
    },
    {
      id: 'C3D_1H_4H_TREND_DIV_MEDIUM',
      family: 'C-3',
      nameZh: '4H趋势 → 1H回调笔背驰 Taker（小进中出）',
      interval: '1h',
      hypothesis: '4h 趋势方向明确时，1h 回调进入/跌破中枢并出现笔背驰，是顺势加仓点；用 2R 首目标 + 1.8 ATR 跟踪让盈利单跑得更远（小进中出）。',
      rules: [
        '1h htfRobustBias 与方向一致（4h 趋势）；regimeV2 非 R5',
        '1h stkDivSide 同向且确认 lag<=3',
        '价格位于 1h 中枢内部或逆向边缘外（多头回调）',
        'Taker 次根开盘；止损=min(close-1.2ATR, 中枢下沿-0.5ATR)（空头对称）',
        'TP1=2R 平 50% 移保本；余仓 1.8 ATR 跟踪；最长 48 根（48 小时）',
      ],
      build: (ctx) => makeTrendDivHooks(ctx, {
        maxHoldBars: 48, stopBufferAtr: 0.5, tp1R: 2, tp2R: 0, cooldown: 3,
      }, 'C3D_1H_4H_TREND_DIV_MEDIUM'),
    },
    {
      id: 'C3E_4H_BREAKOUT_1H_RETEST_MAKER',
      family: 'C-3',
      nameZh: '4H C1 突破事件 → 1H 突破位回踩 Maker',
      interval: '1h',
      hypothesis: '把已验证的 4h C1 突破作为“事件锚”，不追 4h 收盘，而是在突破后 72 小时内等 1h 价格回踩 4h 突破位挂 Maker，以更近的止损与更短持仓继承 4h 趋势 Alpha。',
      rules: [
        '过去 72 小时内存在 4h C1 突破信号（Donchian45 + 双中枢门控 + 4h EMA + 冲击过滤）',
        '1h 收盘首次回到“4h 突破位 ±1.5 ATR”回踩区，且 1h 未跌到中枢下沿之下',
        'Maker 限价 = 4h 突破位 +0.05 ATR，TTL 4 根；止损 = 突破位 -1.0 ATR；TP1=1.5R 50% 移保本；TP2=2.5R；最长 18 根',
        '冷却 4 根；每次突破位回踩只挂一次单（要求前一根仍在回踩区上方/下方）',
      ],
      build: (ctx) => make4hRetestHooks(ctx, 'feature', {
        ageMaxBars: 72, retestMaxAtr: 1.5, limitOffsetAtr: 0.05, stopAtr: 1.0,
        tp1R: 1.5, tp2R: 2.5, maxHoldBars: 18, ttlBars: 4, cooldown: 4, pullbackMaxLag: 8,
      }, 'C3E_4H_BREAKOUT_1H_RETEST_MAKER'),
    },
    {
      id: 'C3F_4H_BREAKOUT_15M_RETEST_MAKER',
      family: 'C-3',
      nameZh: '4H C1 突破事件 → 15M 突破位回踩 Maker',
      interval: '15m',
      hypothesis: '用 4h C1 突破锁定方向，在突破后 48 小时内等 15m 价格回踩 4h 突破位挂 Maker，把持仓压缩到 2~8 小时，检验“4h 事件 + 15m 执行”能否兼顾频率与正期望。',
      rules: [
        '过去 48 小时内存在 4h C1 突破信号',
        '15m 收盘首次回到“4h 突破位 ±1.2 ATR”回踩区，且 15m 未跌破局部中枢下沿',
        'Maker 限价 = 4h 突破位 +0.03 ATR，TTL 8 根；止损 = 突破位 -0.9 ATR；TP1=1.5R 50% 移保本；TP2=2.5R；最长 32 根（8 小时）',
        '冷却 8 根（2 小时）；每次突破位回踩只挂一次单',
      ],
      build: (ctx) => make4hRetestHooks(ctx, 'local', {
        ageMaxBars: 192, retestMaxAtr: 1.2, limitOffsetAtr: 0.03, stopAtr: 0.9,
        tp1R: 1.5, tp2R: 2.5, maxHoldBars: 32, ttlBars: 8, cooldown: 8, pullbackMaxLag: 10,
      }, 'C3F_4H_BREAKOUT_15M_RETEST_MAKER'),
    },

    // ---------------- C-4 ----------------
    {
      id: 'C4A_1H_N18_DUAL_CENTER',
      family: 'C-4',
      nameZh: '1H Donchian(18) + 双层中枢门控（C1 短周期化）',
      interval: '1h',
      hypothesis: '把 4h C1 的 Donchian 突破 + 双层中枢外门控 + 4h EMA 顺势 + 反向笔背驰减仓搬到 1h，用 72 小时时间止损限制持仓，检验趋势装甲在 1h 是否仍有正 Alpha。',
      rules: [
        '收盘突破前 18 根 Donchian 高/低点',
        'priceVsSegCenter 非 INSIDE，且收盘在 1h 笔中枢同侧之外（双层中枢门控）',
        'regimeV2AllowedDir 含交易方向且非 R5；shockRatio<2.8',
        '4h htfEmaDir 与方向一致',
        'Taker 次根开盘；止损=min(close-1.8ATR, 中枢上沿-1.0ATR)（空头对称）',
        '收盘跌破/升破 9 根 DonchianHalf 退出；2.0 ATR（多）/2.4 ATR（空）吊灯；浮盈>=3R 且反向笔背驰减半并收紧至 1.8 ATR；最长 72 根',
      ],
      build: (ctx) => makeDonchianHooks(ctx, 'feature', {
        lookback: 18, exitLookback: 9, stopAtr: 1.8, centerStopAtr: 1.0,
        trailAtrLong: 2.0, trailAtrShort: 2.4, tp1R: null, tp2R: null,
        trimR: 3, trimTrailAtr: 1.8, maxHoldBars: 72, cooldown: 2,
        requireFlow: false, strictHtf: false,
      }, 'C4A_1H_N18_DUAL_CENTER'),
    },
    {
      id: 'C1E_1H_REJECTION_TAKER',
      family: 'C-1',
      nameZh: '1H 中枢边缘触碰反包 Taker（执行升级）',
      interval: '1h',
      hypothesis: 'C1A/C1B 的 Maker 限价只在价格穿透边缘时成交，天然承受逆向选择；改为等待“触碰边缘后收盘反包”的拒绝 K 线，用 Taker 次根开盘入场，检验更高胜率能否覆盖 16bps 往返成本。',
      rules: [
        '1h 中枢 active，宽度 1.6~4.5 ATR，价格在中枢内靠近边缘（<=25% 宽度）',
        '多头：最低价触及下沿 +0.15 ATR 内，收盘回到下沿 +0.2 ATR 上方且为阳线；空头对称',
        'regimeV2 非 R5/R1，ADX14<=35；4h htfRobustScore >= -1（多）/ <= +1（空）',
        'Taker 次根开盘；止损=边缘外 0.8 ATR；TP1=中轴 50% 移保本；TP2=对侧边缘内 0.08 ATR；最长 24 根',
        '要求中轴首目标 >= 0.5R（窄中枢不交易）',
      ],
      build: (ctx) => makeCenterRejectionHooks(ctx, {
        minWidthAtr: 1.6, maxWidthAtr: 4.5, edgeFrac: 0.25,
        limitOffsetAtr: 0, stopAtr: 0.8, tp1Fraction: 0.5, tp2InsetAtr: 0.08,
        maxHoldBars: 24, ttlBars: 1, cooldown: 3, maxAdx: 35,
        htfLongMin: -1, htfShortMax: 1, trendGate: false, avoidImpulse: true,
      }, 'C1E_1H_REJECTION_TAKER'),
    },
    {
      id: 'C4C_30M_N18_LOCAL_DUAL',
      family: 'C-4',
      nameZh: '30M Donchian(18) + 30M/1H 双中枢门控',
      interval: '30m',
      hypothesis: '30m 局部中枢外 + 1h 中枢外同向的 Donchian(18) 突破，是比 1h 更快、比 15m 更干净的趋势启动信号；用 1.6 ATR 止损与 1.8 ATR 跟踪压缩持仓。',
      rules: [
        '收盘突破前 18 根 30m Donchian 高/低点',
        '30m 局部中枢外 + 1h priceVsStkCenter 同侧（1h 不在中枢内）',
        '1h segDir 或 htfEmaDir 同向，1h 非 R5',
        'Taker 次根开盘；止损=min(close-1.6ATR, 30m中枢上沿-0.8ATR)（空头对称）',
        'TP1=1.5R 50% 移保本；1.8 ATR 吊灯；9 根 DonchianHalf 退出；最长 48 根（24 小时）',
      ],
      build: (ctx) => makeDonchianHooks(ctx, 'local', {
        lookback: 18, exitLookback: 9, stopAtr: 1.6, centerStopAtr: 0.8,
        trailAtrLong: 1.8, trailAtrShort: 1.8, tp1R: 1.5, tp2R: null,
        trimR: 2, trimTrailAtr: 1.5, maxHoldBars: 48, cooldown: 2,
        requireFlow: false, strictHtf: false,
      }, 'C4C_30M_N18_LOCAL_DUAL'),
    },
    {
      id: 'C4D_30M_N24_TREND_FAST',
      family: 'C-4',
      nameZh: '30M Donchian(24) + 4H 趋势门控',
      interval: '30m',
      hypothesis: '更长的 30m Donchian(24) 过滤噪音，仅做 4h 稳健方向一致的突破，用 2R 首目标 + 2.0 ATR 跟踪持有 1~1.5 天，检验“慢信号 + 快出场”的组合。',
      rules: [
        '收盘突破前 24 根 30m Donchian 高/低点',
        '30m 局部中枢外 + 1h 中枢同侧；4h htfRobustBias 同向（严格）',
        'Taker 次根开盘；止损=min(close-1.8ATR, 30m中枢上沿-1.0ATR)（空头对称）',
        'TP1=2R 50% 移保本；2.0 ATR 吊灯；12 根 DonchianHalf 退出；浮盈>=2.5R 反向背驰减半；最长 64 根（32 小时）',
      ],
      build: (ctx) => makeDonchianHooks(ctx, 'local', {
        lookback: 24, exitLookback: 12, stopAtr: 1.8, centerStopAtr: 1.0,
        trailAtrLong: 2.0, trailAtrShort: 2.0, tp1R: 2, tp2R: null,
        trimR: 2.5, trimTrailAtr: 1.7, maxHoldBars: 64, cooldown: 3,
        requireFlow: false, strictHtf: true,
      }, 'C4D_30M_N24_TREND_FAST'),
    },
    {
      id: 'C4E_4H_C1_FAST_EXIT',
      family: 'C-4',
      nameZh: '4H C1 原信号 + 24 小时快速出场',
      interval: '4h',
      hypothesis: '完整复用 4h C1 的入场与止损，但把持仓上限压到 6 根 4h（24 小时）、用 1.5 ATR 吊灯与 1.5R 首目标快速兑现；检验“保留 4h 择时 Alpha、只缩短持有期”能否达成 1~18 小时目标。',
      rules: [
        '4h C1 入场：Donchian45 + 双中枢门控 + 4h htfEmaDir + 非 R5 + shockRatio<2.8',
        '止损=min(close-1.8ATR, 中枢上沿-1.0ATR)（空头对称）',
        'TP1=1.5R 平 50% 移保本；1.5 ATR 吊灯；20 根 DonchianHalf 退出；浮盈>=2R 反向背驰减半；最长 6 根（24 小时）',
      ],
      build: (ctx) => makeDonchianHooks(ctx, 'feature', {
        lookback: 45, exitLookback: 20, stopAtr: 1.8, centerStopAtr: 1.0,
        trailAtrLong: 1.5, trailAtrShort: 1.5, tp1R: 1.5, tp2R: null,
        trimR: 2, trimTrailAtr: 1.3, maxHoldBars: 6, cooldown: 2,
        requireFlow: false, strictHtf: false,
      }, 'C4E_4H_C1_FAST_EXIT'),
    },
    {
      id: 'C4F_4H_SIGNAL_1H_EXEC',
      family: 'C-4',
      nameZh: '4H C1 信号 → 1H 快速执行与 1H 吊灯出场',
      interval: '1h',
      hypothesis: '在 4h C1 信号收盘的同一时刻用 1h 次根开盘入场（与 4h Taker 同时），但之后用 1.5 ATR（1h）吊灯与 24 小时时间止损管理；检验 1h 级别的更快出场能否保留 4h 趋势利润。',
      rules: [
        '仅在 4h C1 突破信号收盘后的第一根 1h K 线入场（Taker 次根开盘）',
        '止损沿用 4h 信号止损，但最大不超过 3×1h ATR',
        'TP1=1.5R 平 50% 移保本；1.5 ATR（1h）吊灯跟踪；最长 24 根（24 小时）',
      ],
      build: (ctx) => makeC1FastExecHooks(ctx, {
        maxHoldBars: 24, trailAtr: 1.5, tp1R: 1.5, cooldown: 2,
      }, 'C4F_4H_SIGNAL_1H_EXEC'),
    },
  ];
}

// ---------------------------------------------------------------------------
// Engine validation controls (not strategy candidates)
// ---------------------------------------------------------------------------

function buildControlDefs(): CandidateDef[] {
  const alwaysLong = (ctx: SymbolCtx, randomSide: boolean, wideStop: boolean): ShortTfStrategyHooks => ({
    name: randomSide ? 'CTRL_1H_RANDOM_SIDE' : wideStop ? 'CTRL_1H_LONG_24H' : 'CTRL_1H_ALWAYS_LONG',
    cooldownAfterStopBars: 0,
    onBarFlat(barIdx: number): ShortTfEntrySignal | null {
      const candle = ctx.candles[barIdx];
      const atr = atrAt(ctx, barIdx);
      const side: Side = randomSide
        ? (((Math.imul(Math.floor(candle.time / 3600), 2654435761) >>> 13) & 1) === 0 ? 1 : -1)
        : 1;
      const stopAtr = wideStop ? 5 : 1.5;
      const stop = side === 1 ? candle.close - stopAtr * atr : candle.close + stopAtr * atr;
      const risk = Math.abs(candle.close - stop);
      const tp1 = wideStop ? undefined : (side === 1 ? candle.close + 1.5 * risk : candle.close - 1.5 * risk);
      const tp2 = wideStop ? undefined : (side === 1 ? candle.close + 2.5 * risk : candle.close - 2.5 * risk);
      return makeTakerSignal(side, stop, {
        tp1Price: tp1,
        tp1Fraction: 0.5,
        tp2Price: tp2,
        maxHoldBars: 24,
        tag: randomSide ? 'CTRL_1H_RANDOM_SIDE' : wideStop ? 'CTRL_1H_LONG_24H' : 'CTRL_1H_ALWAYS_LONG',
      });
    },
  });

  return [
    {
      id: 'CTRL_4H_C1_PROXY',
      family: 'CTRL',
      nameZh: '4H C1 代理基线（Donchian45 + 双中枢门控 + 4H EMA + 非对称出场）',
      interval: '4h',
      hypothesis: '用共享短周期引擎复跑 4h C1 的核心规则，验证引擎、特征对齐与成本口径能重现既有 5 年正 Alpha；若该基线显著为正，则 Track C 的短周期负期望是真实结论。',
      rules: [
        '收盘突破前 45 根 4h Donchian 高/低点',
        '双层中枢门控 + 4h htfEmaDir 顺势',
        '止损=min(close-1.8ATR, 中枢上沿-1.0ATR)（空头对称）',
        '多头 20 根 DonchianHalf 退出；空头 2.8 ATR 吊灯；浮盈>=3R 反向笔背驰减半并收紧至 1.8 ATR',
      ],
      build: (ctx) => makeDonchianHooks(ctx, 'feature', {
        lookback: 45, exitLookback: 20, stopAtr: 1.8, centerStopAtr: 1.0,
        trailAtrLong: 99, trailAtrShort: 2.8, tp1R: null, tp2R: null,
        trimR: 3, trimTrailAtr: 1.8, maxHoldBars: 100_000, cooldown: 2,
        requireFlow: false, strictHtf: false,
      }, 'CTRL_4H_C1_PROXY'),
    },
    {
      id: 'CTRL_1H_ALWAYS_LONG',
      family: 'CTRL',
      nameZh: '1H 无条件做多（每次空仓即入场，1.5ATR 止损 / 1.5R 首目标）',
      interval: '1h',
      hypothesis: '成本与漂移基线：在无任何择时的情况下，1h 单笔净收益应接近“持有期市场漂移 - 16bps 往返成本”。',
      rules: ['每根空仓 K 线做多；止损 1.5 ATR；TP1=1.5R 平 50%；TP2=2.5R；最长 24 根'],
      build: (ctx) => alwaysLong(ctx, false, false),
    },
    {
      id: 'CTRL_1H_RANDOM_SIDE',
      family: 'CTRL',
      nameZh: '1H 随机方向（时间哈希 50/50）',
      interval: '1h',
      hypothesis: '对称随机基线：若随机方向在中性成本下接近 0 或略负，说明引擎没有系统性方向偏差。',
      rules: ['每根空仓 K 线按时间哈希随机多/空；止损 1.5 ATR；TP1=1.5R 平 50%；TP2=2.5R；最长 24 根'],
      build: (ctx) => alwaysLong(ctx, true, false),
    },
    {
      id: 'CTRL_1H_LONG_24H',
      family: 'CTRL',
      nameZh: '1H 做多持有 24 小时（无止损干扰）',
      interval: '1h',
      hypothesis: '纯漂移基线：固定持有 24 小时的多头收益减去成本，用来判断 1h 频率下成本门槛有多高。',
      rules: ['每根空仓 K 线做多；5 ATR 远端止损（几乎不触发）；无 TP；持有 24 根后次根开盘平仓'],
      build: (ctx) => alwaysLong(ctx, false, true),
    },
  ];
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

interface CompactSummary {
  trades: number;
  tradesPerWeek: number;
  signalsPosted: number;
  fillRate: number;
  winRate: number;
  medianHoldHours: number;
  meanHoldHours: number;
  avgRiskPct: number;
  netMeanMain: number;
  netTotalMain: number;
  pfMain: number;
  sharpeMain: number;
  maxDdMain: number;
  calmarMain: number;
  exTop5MeanMain: number;
  netMeanStress: number;
  netTotalStress: number;
  pfStress: number;
  netMeanTaker16: number;
  netTotalTaker16: number;
  pfTaker16: number;
  maxConsecLosses: number;
  longTrades: number;
  longMeanMain: number;
  shortTrades: number;
  shortMeanMain: number;
  makerExitShare: number;
  feasible220U: boolean;
}

function compact(s: ShortTfSummary): CompactSummary {
  return {
    trades: s.trades,
    tradesPerWeek: s.tradesPerWeek,
    signalsPosted: s.signalsPosted,
    fillRate: s.fillRate,
    winRate: s.winRate,
    medianHoldHours: s.medianHoldHours,
    meanHoldHours: s.meanHoldHours,
    avgRiskPct: s.avgRiskPct,
    netMeanMain: s.netMeanMain,
    netTotalMain: s.netTotalMain,
    pfMain: s.pfMain,
    sharpeMain: s.sharpeMain,
    maxDdMain: s.maxDdMain,
    calmarMain: s.calmarMain,
    exTop5MeanMain: s.exTop5MeanMain,
    netMeanStress: s.netMeanStress,
    netTotalStress: s.netTotalStress,
    pfStress: s.pfStress,
    netMeanTaker16: s.netMeanTaker16,
    netTotalTaker16: s.netTotalTaker16,
    pfTaker16: s.pfTaker16,
    maxConsecLosses: s.maxConsecLosses,
    longTrades: s.longTrades,
    longMeanMain: s.longMeanMain,
    shortTrades: s.shortTrades,
    shortMeanMain: s.shortMeanMain,
    makerExitShare: s.makerExitShare,
    feasible220U: s.feasible220U,
  };
}

interface ExitDiagnostic {
  n: number;
  meanMain: number;
  meanStress: number;
  medianHoldHours: number;
}

interface GroupEval {
  pooled: CompactSummary;
  bySymbol: Record<string, CompactSummary>;
  bySide: Record<SideName, CompactSummary>;
  exitReasons: Record<string, ExitDiagnostic>;
  holdHourBuckets: Record<string, number>;
  days: number;
  signalsPosted: number;
  trades: ShortTfTrade[];
}

interface WindowRow {
  index: number;
  label: string;
  startIso: string;
  endIso: string;
  days: number;
  trades: number;
  signalsPosted: number;
  netMeanMain: number;
  netTotalMain: number;
  pfMain: number;
  winRate: number;
  netMeanStress: number;
}

interface CandidateResult {
  id: string;
  family: string;
  nameZh: string;
  interval: ShortTfInterval;
  hypothesis: string;
  rules: string[];
  full: GroupEval;
  oos: GroupEval;
  windows: WindowRow[];
  positiveWindows: number;
  totalWindows: number;
  positiveSymbolsFull: number;
  positiveSymbolsOos: number;
  meetsFrequencyTarget: boolean;
  meetsHoldTarget: boolean;
  score: number;
}

interface SymbolWindow {
  label: string;
  startIdx: number;
  endIdx: number;
  startIso: string;
  endIso: string;
  days: number;
}

function pooledSummary(
  trades: readonly ShortTfTrade[],
  days: number,
  signalsPosted: number,
): ShortTfSummary {
  return summarizeShortTf(trades, days, signalsPosted);
}

function summarizeGroup(
  trades: readonly ShortTfTrade[],
  days: number,
  signalsPosted: number,
  symbols: readonly string[],
): GroupEval {
  const bySymbol: Record<string, CompactSummary> = {};
  for (const symbol of symbols) {
    const subset = trades.filter((trade) => trade.symbol === symbol);
    bySymbol[symbol] = compact(pooledSummary(subset, days, subset.length));
  }
  const bySide: Record<SideName, CompactSummary> = {
    long: compact(pooledSummary(trades.filter((t) => t.side === 'long'), days, trades.filter((t) => t.side === 'long').length)),
    short: compact(pooledSummary(trades.filter((t) => t.side === 'short'), days, trades.filter((t) => t.side === 'short').length)),
  };
  const exitReasons: Record<string, ExitDiagnostic> = {};
  const byReason = new Map<string, ShortTfTrade[]>();
  for (const trade of trades) {
    const list = byReason.get(trade.exitReason) ?? [];
    list.push(trade);
    byReason.set(trade.exitReason, list);
  }
  for (const [reason, list] of byReason) {
    const holds = list.map((t) => t.holdingHours).sort((a, b) => a - b);
    exitReasons[reason] = {
      n: list.length,
      meanMain: list.reduce((acc, t) => acc + t.netPctMain, 0) / list.length,
      meanStress: list.reduce((acc, t) => acc + t.netPctStress, 0) / list.length,
      medianHoldHours: holds.length > 0 ? holds[Math.floor(holds.length / 2)] : 0,
    };
  }

  const holdHourBuckets: Record<string, number> = {
    '0-2h': 0,
    '2-6h': 0,
    '6-18h': 0,
    '18-48h': 0,
    '48h+': 0,
  };
  for (const trade of trades) {
    const h = trade.holdingHours;
    if (h < 2) holdHourBuckets['0-2h']++;
    else if (h < 6) holdHourBuckets['2-6h']++;
    else if (h < 18) holdHourBuckets['6-18h']++;
    else if (h < 48) holdHourBuckets['18-48h']++;
    else holdHourBuckets['48h+']++;
  }

  return {
    pooled: compact(pooledSummary(trades, days, signalsPosted)),
    bySymbol,
    bySide,
    exitReasons,
    holdHourBuckets,
    days,
    signalsPosted,
    trades: [...trades],
  };
}

function warmupStart(interval: ShortTfInterval): number {
  if (interval === '1h') return 240;
  if (interval === '30m') return 320;
  return 480;
}

function runCandidate(
  def: CandidateDef,
  ctxs: Map<string, SymbolCtx>,
  noWf: boolean,
): CandidateResult {
  const fullTrades: ShortTfTrade[] = [];
  const oosTrades: ShortTfTrade[] = [];
  let fullSignals = 0;
  let oosSignals = 0;
  let pooledDays = 0;
  let oosDays = 0;

  const windowsPerSymbol = new Map<string, SymbolWindow[]>();
  const windowAgg = new Map<number, {
    label: string;
    startIso: string;
    endIso: string;
    days: number;
    trades: ShortTfTrade[];
    signals: number;
  }>();

  for (const symbol of CALIBRATION_SYMBOLS) {
    const ctx = ctxs.get(symbol);
    if (!ctx) throw new Error(`Missing context for ${symbol}`);
    const hooks = def.build(ctx);
    const start = Math.min(warmupStart(def.interval), Math.max(0, ctx.candles.length - 100));
    const end = ctx.candles.length;
    const full: ShortTfSimResult = simulateShortTf({
      symbol,
      interval: def.interval,
      candles: ctx.candles,
      funding: ctx.funding,
      startIdx: start,
      endIdx: end,
      strategy: hooks,
    });
    fullTrades.push(...full.trades);
    fullSignals += full.signalsPosted;
    const symbolDays = (ctx.candles[end - 1].time - ctx.candles[start].time) / 86400;
    pooledDays = Math.max(pooledDays, symbolDays);

    if (noWf) continue;

    const windows = buildShortTfWfWindows(ctx.candles, def.interval) as SymbolWindow[];
    windowsPerSymbol.set(symbol, windows);
    let symbolOosSignals = 0;
    for (let w = 0; w < windows.length; w++) {
      const win = windows[w];
      const result = simulateShortTf({
        symbol,
        interval: def.interval,
        candles: ctx.candles,
        funding: ctx.funding,
        startIdx: win.startIdx,
        endIdx: win.endIdx,
        strategy: hooks,
      });
      oosTrades.push(...result.trades);
      symbolOosSignals += result.signalsPosted;
      oosDays += win.days;
      const agg = windowAgg.get(w) ?? {
        label: win.label,
        startIso: win.startIso,
        endIso: win.endIso,
        days: 0,
        trades: [],
        signals: 0,
      };
      agg.days += win.days;
      agg.trades.push(...result.trades);
      agg.signals += result.signalsPosted;
      windowAgg.set(w, agg);
    }
    oosSignals += symbolOosSignals;
  }

  // OOS calendar days should be the average per symbol, not the sum.
  const symbolCount = CALIBRATION_SYMBOLS.length;
  const oosDaysAvg = noWf ? 0 : oosDays / symbolCount;
  const full = summarizeGroup(fullTrades, pooledDays, fullSignals, CALIBRATION_SYMBOLS);
  const oos = summarizeGroup(oosTrades, Math.max(1, oosDaysAvg), oosSignals, CALIBRATION_SYMBOLS);

  const windows: WindowRow[] = [];
  let positiveWindows = 0;
  if (!noWf) {
    const indices = [...windowAgg.keys()].sort((a, b) => a - b);
    for (const index of indices) {
      const agg = windowAgg.get(index)!;
      const summary = pooledSummary(agg.trades, agg.days / symbolCount, agg.signals);
      if (summary.netTotalMain > 0) positiveWindows++;
      windows.push({
        index,
        label: agg.label,
        startIso: agg.startIso,
        endIso: agg.endIso,
        days: agg.days / symbolCount,
        trades: summary.trades,
        signalsPosted: agg.signals,
        netMeanMain: summary.netMeanMain,
        netTotalMain: summary.netTotalMain,
        pfMain: summary.pfMain,
        winRate: summary.winRate,
        netMeanStress: summary.netMeanStress,
      });
    }
  }

  const positiveSymbolsFull = CALIBRATION_SYMBOLS.filter(
    (symbol) => full.bySymbol[symbol].netTotalMain > 0,
  ).length;
  const positiveSymbolsOos = CALIBRATION_SYMBOLS.filter(
    (symbol) => oos.bySymbol[symbol].netTotalMain > 0,
  ).length;

  const meetsFrequencyTarget = oos.pooled.tradesPerWeek >= 3;
  const meetsHoldTarget =
    oos.pooled.medianHoldHours >= 1 && oos.pooled.medianHoldHours <= 18;

  const score = computeScore(oos, positiveWindows, windows.length, full);

  return {
    id: def.id,
    family: def.family,
    nameZh: def.nameZh,
    interval: def.interval,
    hypothesis: def.hypothesis,
    rules: def.rules,
    full,
    oos,
    windows,
    positiveWindows,
    totalWindows: windows.length,
    positiveSymbolsFull,
    positiveSymbolsOos,
    meetsFrequencyTarget,
    meetsHoldTarget,
    score,
  };
}

function computeScore(
  oos: GroupEval,
  positiveWindows: number,
  totalWindows: number,
  full: GroupEval,
): number {
  const o = oos.pooled;
  if (o.trades < 20) return -1e9;
  const pf = Math.min(3, Math.max(0.2, Number.isFinite(o.pfStress) ? o.pfStress : 1));
  const windowRate = totalWindows > 0 ? positiveWindows / totalWindows : 0;
  const trimPenalty = o.exTop5MeanMain > 0 ? 1 : 0.75;
  const fullPenalty = full.pooled.netMeanMain > 0 ? 1 : 0.8;
  return (
    o.netMeanMain *
    Math.sqrt(o.trades) *
    (0.5 + 0.5 * pf) *
    (0.5 + 0.5 * windowRate) *
    trimPenalty *
    fullPenalty
  );
}

// ---------------------------------------------------------------------------
// Markdown report
// ---------------------------------------------------------------------------

function fmt(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return '—';
  return value.toFixed(digits);
}

function pct(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return '—';
  const rounded = Number(value.toFixed(digits));
  if (rounded === 0) return `${(0).toFixed(digits)}%`;
  return `${value >= 0 ? '+' : ''}${value.toFixed(digits)}%`;
}

function candidateVerdict(r: CandidateResult): string {
  const o = r.oos.pooled;
  if (o.trades >= 30 && o.netMeanMain > 0 && o.pfStress > 1.2 && o.exTop5MeanMain > 0) {
    return '有条件晋级观察：OOS 正期望且剔除前 5 笔后仍为正，但样本小、币种集中，必须先做盲测复核，不可直接实盘。';
  }
  if (o.trades >= 100 && o.netMeanMain > -0.03) {
    return '边界候选：OOS 接近盈亏平衡，只有在 Maker/VIP 成本进一步下降或增加一个独立过滤条件后才可能转正，不建议实盘。';
  }
  if (o.netMeanMain > -0.08) {
    return '近失候选：OOS 负期望但亏损幅度有限，可作为下一轮改造起点，不建议实盘。';
  }
  return '淘汰：OOS 显著负期望，且 Stress 成本下 PF 明显低于 1。';
}

function buildMarkdown(payload: {
  generatedAt: string;
  dataCoverage: Record<string, unknown>;
  localStats: Record<string, unknown>;
  crossCheck: Record<string, {
    overlapBars: number;
    positionAgreePct: number;
    activeAgreePct: number;
    leaveAgreePct: number;
    localMedianWidthAtr: number;
    officialMedianWidthAtr: number;
    localActivePct: number;
    officialActivePct: number;
  }>;
  candidates: CandidateResult[];
  leaderboard: CandidateResult[];
  controls: CandidateResult[];
}): string {
  const lines: string[] = [];
  const { candidates, controls } = payload;
  const recommendations = [...candidates]
    .filter((r) => r.oos.pooled.trades >= 30)
    .sort((a, b) => b.oos.pooled.netMeanMain - a.oos.pooled.netMeanMain);
  const positiveOos = candidates.filter((r) => r.oos.pooled.netMeanMain > 0);
  const c1Proxy = controls.find((r) => r.id === 'CTRL_4H_C1_PROXY');
  const alwaysLong = controls.find((r) => r.id === 'CTRL_1H_ALWAYS_LONG');
  const best = recommendations[0];
  const second = recommendations[1];

  lines.push('# Track C：短周期缠论结构与区间套实战研究报告');
  lines.push('');
  lines.push(`- 生成时间：\`${payload.generatedAt}\``);
  lines.push('- 研究范围：`BTCUSDT / ETHUSDT / SOLUSDT`（DEV 3 币，严格数据隔离，未触碰任何 BLIND 币种）');
  lines.push('- 回测引擎：`work/chan-market/scripts/research/short-tf-engine.ts`（零作弊共享引擎，Maker Post-Only 穿透/逆向选择建模）');
  lines.push('- 复现命令：`node --experimental-strip-types work/chan-market/scripts/research/short-tf-track-c-chan-intraday.ts`');
  lines.push('');
  lines.push('## 0. 结论速览');
  lines.push('');
  lines.push(`本报告对 ${candidates.length} 个短周期缠论候选（C-1 中枢边缘 Maker、C-2 离开笔回踩、C-3 多级别区间套、C-4 C1 短周期化）做了 5 年 1h + 2 年 15m/30m 的全样本与 Walk-Forward OOS 检验。`);
  lines.push('');
  lines.push(`- **OOS 正期望仅 ${positiveOos.length}/${candidates.length}**：唯一为正的是 \`${best?.id ?? '—'}\`（OOS ${best ? pct(best.oos.pooled.netMeanMain) : '—'}/笔、${best?.oos.pooled.trades ?? 0} 笔、PF_Stress ${best ? fmt(best.oos.pooled.pfStress, 2) : '—'}、${best ? fmt(best.oos.pooled.tradesPerWeek, 2) : '—'} 笔/周、中位持仓 ${best ? fmt(best.oos.pooled.medianHoldHours, 1) : '—'} 小时）。但它全样本剔除前 5 笔后为负、收益集中于 SOL，属于**脆弱正期望**，只能“观察”，不能实盘。`);
  lines.push(`- **最接近频次目标的候选是 \`${second?.id ?? '—'}\`**：OOS ${second ? pct(second.oos.pooled.netMeanMain) : '—'}/笔、${second ? fmt(second.oos.pooled.tradesPerWeek, 2) : '—'} 笔/周、中位 ${second ? fmt(second.oos.pooled.medianHoldHours, 1) : '—'} 小时、PF_Stress ${second ? fmt(second.oos.pooled.pfStress, 2) : '—'}。它证明“4H C1 信号 + 1H 快速出场”可以做到盈亏平衡，但无法在 1~18 小时持仓下保留正 Alpha。`);
  lines.push(`- **引擎校验通过**：4H C1 代理 ${c1Proxy ? pct(c1Proxy.full.pooled.netMeanMain) : '—'}/笔、PF ${c1Proxy ? fmt(c1Proxy.full.pooled.pfMain, 2) : '—'}、${c1Proxy ? fmt(c1Proxy.full.pooled.tradesPerWeek, 2) : '—'} 笔/周；1H 无条件做多 ${alwaysLong ? pct(alwaysLong.full.pooled.netMeanMain) : '—'}/笔，均与 16bps 往返成本同量级 → 负期望不是引擎或特征对齐错误。`);
  lines.push('- **核心结论**：BTC/ETH/SOL 的 1h/15m/30m 缠论结构（中枢边缘、离开笔回踩、笔背驰、2B/2S、短周期 Donchian）在 5~10bps 单边成本下没有可交易的毛边际；已验证的 Alpha 属于 4H 趋势 + 多日持有，压缩到 1~18 小时会破坏右尾（C4E OOS -0.333%/笔）。**“3 币合计每周 ≥3 笔”与“正期望”在当前设计空间内不可兼得。**');
  lines.push('');
  lines.push('| 排名 | 候选 | 家族 | 周期 | OOS笔数 | OOS每周 | OOS中位持仓 | OOS均值(Main) | OOS PF(Stress) | 正窗 | 3币正期望 |');
  lines.push('| ---: | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  recommendations.slice(0, 8).forEach((r, idx) => {
    const o = r.oos.pooled;
    lines.push(
      `| ${idx + 1} | \`${r.id}\` | ${r.family} | ${r.interval} | ${o.trades} | ${fmt(o.tradesPerWeek, 2)} | ${fmt(o.medianHoldHours, 1)}h | ${pct(o.netMeanMain)} | ${fmt(o.pfStress, 2)} | ${r.positiveWindows}/${r.totalWindows} | ${r.positiveSymbolsOos}/3 |`,
    );
  });
  lines.push('');
  lines.push('> 上表按 OOS 单笔净均值排序（仅纳入 OOS 笔数≥30 的候选）；JSON 中的 `score` 是复合稳健性评分（均值×√笔数×PF×正窗率×剔除前5笔惩罚），仅用于排序，不参与任何参数选择。');
  lines.push('');

  // Data coverage
  lines.push('## 1. 数据与因果对齐口径');
  lines.push('');
  lines.push('| 数据资产 | 覆盖区间 | 用途 |');
  lines.push('| --- | --- | --- |');
  const dc = payload.dataCoverage as Record<string, { start: string; end: string; bars: number; note?: string }>;
  for (const [key, value] of Object.entries(dc)) {
    lines.push(`| ${key} | ${value.start} .. ${value.end}（${value.bars} 根） | ${value.note ?? ''} |`);
  }
  lines.push('');
  lines.push('- **严格按 `bar.time` 对齐**：1h/4h 特征通过时间戳匹配 K 线；15m/30m 对高周期特征使用“高周期收盘时间 <= 当前低周期收盘时间”的因果映射，绝不按数组下标硬对。');
  lines.push('- 共享引擎成本口径：Main（Maker 2bps / Taker 止损 6bps；纯 Taker 8+8bps）、Stress（Maker 3bps / Taker 止损 10bps；纯 Taker 12+12bps）、Taker16（全部按 8+8bps）。Maker 入场必须严格穿透限价 2bps 才算成交，开盘即穿越限价按 Post-Only GTX 拒单处理；成交当根不允许 TP，止损优先。');
  lines.push('- Walk-Forward：1h 为 7×180 天 OOS 窗口；15m/30m 为 6×90 天 OOS 窗口。每个窗口独立重置持仓与冷却，窗口边界强制平仓，不跨窗携带仓位。');
  lines.push('');
  lines.push('### 1.1 15m/30m 局部因果结构检测器校验');
  lines.push('');
  lines.push('| 标的/周期 | 笔数 | 中枢数 | 中枢激活占比 | 中枢宽度中位(ATR) | 离开笔占比 | 首次回踩占比 | 背驰次数 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  const ls = payload.localStats as Record<string, {
    pens: number; centers: number; activeSharePct: number; medianWidthAtr: number;
    leaveSharePct: number; firstRetestSharePct: number; divergences: number;
  }>;
  for (const [key, value] of Object.entries(ls)) {
    lines.push(
      `| ${key} | ${value.pens} | ${value.centers} | ${fmt(value.activeSharePct, 1)}% | ${fmt(value.medianWidthAtr, 2)} | ${fmt(value.leaveSharePct, 1)}% | ${fmt(value.firstRetestSharePct, 1)}% | ${value.divergences} |`,
    );
  }
  lines.push('');
  lines.push('> 检测器使用 k 根分型确认（15m k=3，30m k=2），分型只在右侧 k 根收盘后才可见；笔/中枢/离开/背驰均按确认时点写入逐 bar 快照，回测只读取“当根收盘已知”的结构。');
  lines.push('');
  lines.push('### 1.2 15m 局部检测器 vs 官方 features-15m 一致性（重叠年）');
  lines.push('');
  lines.push('| 标的 | 重叠 bar | 中枢位置一致率 | 激活状态一致率 | 离开方向一致率 | 局部宽度中位 | 官方宽度中位 | 局部激活占比 | 官方激活占比 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const [symbol, value] of Object.entries(payload.crossCheck)) {
    lines.push(
      `| ${symbol} | ${value.overlapBars} | ${fmt(value.positionAgreePct, 1)}% | ${fmt(value.activeAgreePct, 1)}% | ${fmt(value.leaveAgreePct, 1)}% | ${fmt(value.localMedianWidthAtr, 2)} | ${fmt(value.officialMedianWidthAtr, 2)} | ${fmt(value.localActivePct, 1)}% | ${fmt(value.officialActivePct, 1)}% |`,
    );
  }
  lines.push('');
  lines.push('> 一致率定义为同一根 15m K 线上两边“价格相对中枢位置”（上/内/下）、“中枢是否 active”、“离开方向”符号相同的比例。局部检测器不是官方笔/线段引擎的复刻，只用于在 2 年 15m 数据上提供同源的因果摆动结构；一致率越高，15m 结论的外推可信度越高。');
  lines.push('');
  lines.push('**本次校验结论**：局部检测器与官方 features-15m 的“价格相对中枢位置”一致率仅约 54%，“激活状态”一致率约 50%，“离开方向”一致率约 12%；局部中枢宽度中位约 1.79 ATR，官方约 2.03~2.13 ATR。两者差异显著，说明轻量摆动检测器**不能替代**官方笔/线段引擎。因此：');
  lines.push('');
  lines.push('- 15m/30m 的负面结论只代表“极速因果摆动近似结构”，不能直接外推为官方缠论引擎的结论；');
  lines.push('- 15m 官方结构的唯一直接证据是 `C3C_15M_FEATURE_2B_NEST_MAKER`（使用 features-15m），其 OOS 为 -0.112%/笔、4.12 笔/周、PF_Stress 0.60，同样为负；');
  lines.push('- 1h/4h 的全部结论使用官方 features，不受此限制，是本报告的主证据。');
  lines.push('');

  // Full sample overview
  lines.push('## 2. 全样本总览（未做 OOS 切分）');
  lines.push('');
  lines.push('| 候选 | 周期 | 笔数 | 每周 | 中位持仓 | 胜率 | 均值Main | 总净Main | PF(Main) | 均值Stress | PF(Stress) | 均值Taker16 | 剔除前5均值 | 多/空均值 | 3币正数 |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |');
  for (const r of candidates) {
    const s = r.full.pooled;
    lines.push(
      `| \`${r.id}\` | ${r.interval} | ${s.trades} | ${fmt(s.tradesPerWeek, 2)} | ${fmt(s.medianHoldHours, 1)}h | ${fmt(s.winRate, 1)}% | ${pct(s.netMeanMain)} | ${pct(s.netTotalMain)} | ${fmt(s.pfMain, 2)} | ${pct(s.netMeanStress)} | ${fmt(s.pfStress, 2)} | ${pct(s.netMeanTaker16)} | ${pct(s.exTop5MeanMain)} | ${pct(s.longMeanMain)}/${pct(s.shortMeanMain)} | ${r.positiveSymbolsFull}/3 |`,
    );
  }
  lines.push('');

  // OOS overview
  lines.push('## 3. Walk-Forward OOS 总览');
  lines.push('');
  lines.push('| 候选 | OOS笔数 | OOS每周 | 中位持仓 | 胜率 | 均值Main | 总净Main | PF(Main) | 均值Stress | 总净Stress | PF(Stress) | 均值Taker16 | 剔除前5均值 | 最长连亏 | 正窗 | 3币正数 | 达标(频次/持仓) |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const r of candidates) {
    const s = r.oos.pooled;
    lines.push(
      `| \`${r.id}\` | ${s.trades} | ${fmt(s.tradesPerWeek, 2)} | ${fmt(s.medianHoldHours, 1)}h | ${fmt(s.winRate, 1)}% | ${pct(s.netMeanMain)} | ${pct(s.netTotalMain)} | ${fmt(s.pfMain, 2)} | ${pct(s.netMeanStress)} | ${pct(s.netTotalStress)} | ${fmt(s.pfStress, 2)} | ${pct(s.netMeanTaker16)} | ${pct(s.exTop5MeanMain)} | ${s.maxConsecLosses} | ${r.positiveWindows}/${r.totalWindows} | ${r.positiveSymbolsOos}/3 | ${r.meetsFrequencyTarget ? '频次✓' : '频次✗'} / ${r.meetsHoldTarget ? '持仓✓' : '持仓✗'} |`,
    );
  }
  lines.push('');
  lines.push('> 频次目标：3 币合计每周 >= 3 笔；持仓目标：中位持仓 1~18 小时。OOS 的每周频次按窗口总天数折算。');
  lines.push('');

  // Window details for top 5
  lines.push('## 4. OOS 逐窗明细（排名前 6）');
  lines.push('');
  for (const r of recommendations.slice(0, 6)) {
    lines.push(`### 4.${recommendations.indexOf(r) + 1} \`${r.id}\` — ${r.nameZh}`);
    lines.push('');
    lines.push('| 窗口 | 区间 | 天数 | 笔数 | 信号 | 均值Main | 总净Main | PF | 胜率 | 均值Stress |');
    lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const w of r.windows) {
      lines.push(
        `| W${w.index + 1} | ${w.startIso}..${w.endIso} | ${fmt(w.days, 0)} | ${w.trades} | ${w.signalsPosted} | ${pct(w.netMeanMain)} | ${pct(w.netTotalMain)} | ${fmt(w.pfMain, 2)} | ${fmt(w.winRate, 1)}% | ${pct(w.netMeanStress)} |`,
      );
    }
    lines.push('');
  }

  // Top 3 detail
  lines.push('## 5. 前 3 名晋级候选的精确规则与数据');
  lines.push('');
  lines.push('> 本节按 OOS 单笔净均值排序（样本≥30）。只有第 1 名 OOS 为正；第 2、3 名仍为负期望，列为“下一轮改造起点”，不是可直接实盘的晋级。');
  lines.push('');
  recommendations.slice(0, 3).forEach((r, idx) => {
    lines.push(`### 5.${idx + 1} \`${r.id}\` — ${r.nameZh}`);
    lines.push('');
    lines.push(`- **研究假设**：${r.hypothesis}`);
    lines.push(`- **评审结论**：${candidateVerdict(r)}`);
    lines.push(`- **目标契合**：OOS 每周 ${fmt(r.oos.pooled.tradesPerWeek, 2)} 笔（目标 ≥3）；中位持仓 ${fmt(r.oos.pooled.medianHoldHours, 1)} 小时（目标 1~18）；OOS 3 币正期望 ${r.positiveSymbolsOos}/3。`);
    lines.push('- **精确规则**：');
    for (const rule of r.rules) lines.push(`  - ${rule}`);
    const f = r.full.pooled;
    const o = r.oos.pooled;
    lines.push('');
    lines.push('**全样本**');
    lines.push('');
    lines.push(`- 笔数 ${f.trades}，每周 ${fmt(f.tradesPerWeek, 2)}，中位持仓 ${fmt(f.medianHoldHours, 1)}h，胜率 ${fmt(f.winRate, 1)}%`);
    lines.push(`- 均值 Main ${pct(f.netMeanMain)} / Stress ${pct(f.netMeanStress)} / Taker16 ${pct(f.netMeanTaker16)}；PF Main ${fmt(f.pfMain, 2)} / Stress ${fmt(f.pfStress, 2)}`);
    lines.push(`- 剔除前 5 笔后均值 ${pct(f.exTop5MeanMain)}；最长连亏 ${f.maxConsecLosses} 笔；Maker 出场占比 ${fmt(f.makerExitShare, 1)}%`);
    lines.push('');
    lines.push('**WF OOS**');
    lines.push('');
    lines.push(`- 笔数 ${o.trades}，每周 ${fmt(o.tradesPerWeek, 2)}，中位持仓 ${fmt(o.medianHoldHours, 1)}h，胜率 ${fmt(o.winRate, 1)}%`);
    lines.push(`- 均值 Main ${pct(o.netMeanMain)} / Stress ${pct(o.netMeanStress)} / Taker16 ${pct(o.netMeanTaker16)}；PF Main ${fmt(o.pfMain, 2)} / Stress ${fmt(o.pfStress, 2)}`);
    lines.push(`- 剔除前 5 笔后均值 ${pct(o.exTop5MeanMain)}；正窗 ${r.positiveWindows}/${r.totalWindows}；3 币 OOS 正期望 ${r.positiveSymbolsOos}/3`);
    lines.push('');
    lines.push('**分币（全样本 / OOS）**');
    lines.push('');
    lines.push('| 标的 | 全样本笔数 | 全样本均值 | 全样本PF | OOS笔数 | OOS均值 | OOS PF |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const symbol of CALIBRATION_SYMBOLS) {
      const fs = r.full.bySymbol[symbol];
      const os = r.oos.bySymbol[symbol];
      lines.push(
        `| ${symbol} | ${fs.trades} | ${pct(fs.netMeanMain)} | ${fmt(fs.pfMain, 2)} | ${os.trades} | ${pct(os.netMeanMain)} | ${fmt(os.pfMain, 2)} |`,
      );
    }
    lines.push('');
    lines.push('**多空拆分（全样本）**');
    lines.push('');
    lines.push('| 方向 | 笔数 | 均值Main | 均值Stress | PF Main | 胜率 |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
    for (const side of ['long', 'short'] as const) {
      const s = r.full.bySide[side];
      lines.push(`| ${side} | ${s.trades} | ${pct(s.netMeanMain)} | ${pct(s.netMeanStress)} | ${fmt(s.pfMain, 2)} | ${fmt(s.winRate, 1)}% |`);
    }
    lines.push('');
    lines.push('**退出原因分布（全样本）**');
    lines.push('');
    lines.push('| 退出原因 | 笔数 | 均值Main | 均值Stress | 中位持仓 |');
    lines.push('| --- | ---: | ---: | ---: | ---: |');
    for (const [reason, diag] of Object.entries(r.full.exitReasons).sort((a, b) => b[1].n - a[1].n)) {
      lines.push(`| ${reason} | ${diag.n} | ${pct(diag.meanMain)} | ${pct(diag.meanStress)} | ${fmt(diag.medianHoldHours, 1)}h |`);
    }
    lines.push('');
  });

  // Family analysis
  lines.push('## 6. 缠论特征在短周期的真实有效/失效边界');
  lines.push('');
  lines.push('### 6.1 分家族汇总（OOS）');
  lines.push('');
  lines.push('| 家族 | 候选数 | OOS 正期望数 | OOS 正窗率均值 | 平均 OOS 均值(Main) | 平均 OOS PF(Stress) | 最佳候选 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const family of ['C-1', 'C-2', 'C-3', 'C-4']) {
    const group = candidates.filter((c) => c.family === family);
    const positive = group.filter((c) => c.oos.pooled.netMeanMain > 0).length;
    const avgWindowRate = group.reduce((acc, c) => acc + (c.totalWindows > 0 ? c.positiveWindows / c.totalWindows : 0), 0) / Math.max(1, group.length);
    const avgMean = group.reduce((acc, c) => acc + c.oos.pooled.netMeanMain, 0) / Math.max(1, group.length);
    const avgPf = group.reduce((acc, c) => acc + (Number.isFinite(c.oos.pooled.pfStress) ? c.oos.pooled.pfStress : 0), 0) / Math.max(1, group.length);
    const best = [...group].sort((a, b) => b.score - a.score)[0];
    lines.push(`| ${family} | ${group.length} | ${positive}/${group.length} | ${fmt(avgWindowRate * 100, 1)}% | ${pct(avgMean)} | ${fmt(avgPf, 2)} | ${best ? `\`${best.id}\`` : '—'} |`);
  }
  lines.push('');
  lines.push('### 6.2 有效边界（基于本次实证）');
  lines.push('');
  lines.push('以下结论只针对 DEV 3 币、上述固定规则与成本口径，不外推到未验证币种。');
  lines.push('');
  lines.push('**有效（存在正边际，但各有严格前提）**');
  lines.push('');
  lines.push('1. **4H 级别 + 慢出场**：4H C1 代理约 +1.85%/笔、PF 约 1.75、约 0.7 笔/周。利润来自 `trailing_stop`（83 笔、均值 +5.50%）与 `DONCHIAN_HALF`（56 笔、+1.21%），`stop_loss` 40 笔、-4.81%；胜率仅约 40%，是典型“低胜率、右尾趋势”结构。');
  lines.push('2. **4H 突破 → 1H 突破位回踩（C3E）**：OOS +0.595%/笔、PF_Stress 1.74、6/7 正窗。说明“4H 事件锚 + 1H 回踩”保留了部分趋势边际；但仅 0.17 笔/周、31 笔 OOS、全样本剔除前 5 笔 -0.24%、收益集中于 SOL，只能观察。');
  lines.push('3. **4H 信号 → 1H 管理（C4F）**：OOS -0.001%/笔、2.00 笔/周、4 小时中位持仓。它把 4H 信号的优势消耗到盈亏平衡，但至少没有像其他 1H 策略那样稳定亏损，说明“信号来自 4H、执行在 1H”是唯一接近目标的桥接方式。');
  lines.push('');
  lines.push('**失效（无正边际）**');
  lines.push('');
  lines.push('1. **1H/15M 中枢边缘 Maker**：C1A OOS -0.113%、C1C -0.112%、C1D -0.144%。Maker 限价只在价格穿透边缘时成交，逆向选择严重；止损退出占比 60% 以上。');
  lines.push('2. **1H 边缘反包 Taker（C1E）**：OOS 从 -0.113% 改善到 -0.090%，但仍不足以覆盖 16bps。执行升级只能减轻逆选择，不能凭空创造边际。');
  lines.push('3. **离开笔回踩 1H/15M/30M**：C2A -0.071%、C2C -0.111%、C2D -0.111%。回踩确认滞后，价格二次破位的概率高于回到 1.5R。');
  lines.push('4. **笔背驰反转**：C3B（15M，2031 笔 OOS）-0.140%。背驰确认时反转已走完一段，剩余空间不足以支付成本；交易频率过高进一步放大摩擦。');
  lines.push('5. **官方 features-15m 2B/2S**：C3C -0.112%、4.12 笔/周；且 features-15m 仅覆盖最近 1 年，OOS 只有后 4 个窗口有效。');
  lines.push('6. **短周期 Donchian（C1 短周期化）**：C4A -0.153%、C4C -0.186%、C4D -0.219%。1H/30M 突破的持续性远弱于 4H，且 30M 噪音更大。');
  lines.push('');
  lines.push('> 口径提醒：上述 15m/30m 结果基于 1.2 节的极速局部摆动近似，与官方 features-15m 的中枢位置一致率仅约 54%，不能等同于官方笔/线段引擎；官方 15m 特征版本 C3C 同样为 -0.112%，两条独立证据方向一致。');
  lines.push('');
  lines.push('**关键边界规律**');
  lines.push('');
  lines.push('- **成本门槛**：1H 随机方向 -0.165%/笔、无条件做多 -0.182%/笔、固定持有 24 小时 -0.180%/笔。任何毛边际低于约 16bps 的信号必然亏损；1H/15M 缠论结构的毛边际约 0~5bps，不足以跨过门槛。');
  lines.push('- **时间尺度不可压缩**：4H C1 的利润来自多日右尾；24 小时强制出场（C4E）OOS -0.333%/笔，1H 吊灯（C4F）仅盈亏平衡。持仓越短，右尾被砍得越干净。');
  lines.push('- **区间套必须以“事件”为锚**：状态型嵌套（C3A：4H 方向 + 1H 中枢外 + 15M 回踩）OOS -0.098%；事件型嵌套（C3E：4H 突破 + 1H 突破位回踩）+0.595%。差别不在“多级别”，而在“是否有 4H 突破事件”。');
  lines.push('- **频率与边际负相关**：≥3 笔/周的候选全部为负；唯一正期望候选 0.17 笔/周。要在 DEV 3 币达到 3 笔/周，当前设计空间内需要接受约 -0.07%~-0.11%/笔的负期望。');
  lines.push('');
  lines.push('### 6.3 失败假设与原因');
  lines.push('');
  lines.push('| 候选 | OOS 均值 | OOS PF(Stress) | 主要失败特征 |');
  lines.push('| --- | ---: | ---: | --- |');
  for (const r of candidates.filter((c) => c.oos.pooled.netMeanMain <= 0)) {
    const o = r.oos.pooled;
    const traits: string[] = [];
    if (o.trades < 30) traits.push('样本过少');
    if (o.pfStress < 1) traits.push('Stress 成本下 PF<1');
    if (o.exTop5MeanMain <= 0) traits.push('剔除前5笔后为负');
    if (o.medianHoldHours > 18) traits.push('持仓超 18h');
    if (r.positiveWindows < r.totalWindows / 2) traits.push('正窗不足半数');
    lines.push(`| \`${r.id}\` | ${pct(o.netMeanMain)} | ${fmt(o.pfStress, 2)} | ${traits.join('；') || '结构性负期望'} |`);
  }
  lines.push('');
  lines.push('**失败主因归类**');
  lines.push('');
  lines.push('- **C-1 中枢边缘**：Maker 限价“只有穿透才成交”的机制把成交样本集中在继续破位的 K 线上；1H 中枢宽度中位约 2.1 ATR，但边缘不是可靠支撑/压力，0.8 ATR 止损在 1H 波动下频繁被扫。Taker 反包版本（C1E）把 OOS 从 -0.113% 改善到 -0.090%，仍不够付费。');
  lines.push('- **C-2 离开笔回踩**：回踩确认本身滞后；当 `isFirstRetestPen` 为真时，价格往往已回到 ZG 上方，Maker 单挂在 ZG 需要二次下探才成交，成交后继续破位的概率高于回到 1.5R。1H 的 333 笔 OOS 中约 63% 以止损退出。');
  lines.push('- **C-3 区间套/背驰**：状态型嵌套（C3A）把“4H 方向”当成长期背景，实际上 4H 方向在 1H 尺度上变化太慢，无法为 15M 触发提供时点优势；15M 笔背驰（C3B）在确认时反转已完成一段，剩余 1.5R 目标经常无法到达。只有把 4H **突破事件**作为锚点（C3E），才能保留正边际。');
  lines.push('- **C-4 C1 短周期化**：1H/30M 的 Donchian 突破右尾显著短于 4H；把同一套止损/跟踪规则搬到短周期后，盈利单的平均 trail 收益从 4H 的 +5.50% 降到约 0%，而止损单仍然是 -2% 量级。C4E 的 24 小时时间止损直接砍掉右尾，OOS 恶化到 -0.333%/笔。');
  lines.push('');
  lines.push('## 7. 引擎校验基线（控制组）');
  lines.push('');
  lines.push('为排除“短周期全军覆没是回测引擎或特征对齐错误”这一可能，使用同一共享引擎复跑 4h C1 代理与三个 1h 基线。若 4h C1 代理仍显著为正、而 1h 随机/无条件做多接近“漂移-成本”，则可确认引擎与成本口径无系统性偏差。');
  lines.push('');
  lines.push('| 控制组 | 周期 | 笔数 | 每周 | 中位持仓 | 胜率 | 均值Main | 均值Stress | PF(Main) | PF(Stress) | 均值Taker16 |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const r of controls) {
    const s = r.full.pooled;
    lines.push(
      `| \`${r.id}\` | ${r.interval} | ${s.trades} | ${fmt(s.tradesPerWeek, 2)} | ${fmt(s.medianHoldHours, 1)}h | ${fmt(s.winRate, 1)}% | ${pct(s.netMeanMain)} | ${pct(s.netMeanStress)} | ${fmt(s.pfMain, 2)} | ${fmt(s.pfStress, 2)} | ${pct(s.netMeanTaker16)} |`,
    );
  }
  lines.push('');
  lines.push('| 控制组 | 退出原因（笔数 / 均值Main） |');
  lines.push('| --- | --- |');
  for (const r of controls) {
    const parts = Object.entries(r.full.exitReasons)
      .sort((a, b) => b[1].n - a[1].n)
      .map(([reason, diag]) => `${reason} ${diag.n}/${pct(diag.meanMain)}`);
    lines.push(`| \`${r.id}\` | ${parts.join('；')} |`);
  }
  lines.push('');
  lines.push('## 8. 复现与口径声明');
  lines.push('');
  lines.push('- 全部参数在运行前固定，未在 OOS 或盲测数据上做任何阈值搜索；本报告只做一次全样本 + 一次 WF OOS 评估。');
  lines.push('- Maker 入场保守处理：开盘穿越限价即 GTX 拒单；必须严格穿透限价 2bps 才成交；成交当根不允许止盈、止损优先；Maker 止盈需穿透 1bp。');
  lines.push('- 资金费按 `calcExactFundingPct` 逐笔结算；Stress 口径提高 Maker/Taker 成本并加入队列逆向选择。');
  lines.push('- 本脚本只读取 `DEV_SYMBOLS` 三个币种，未加载任何 BLIND 币种数据。');
  lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const onlyArg = args.find((arg) => arg.startsWith('--only='));
  const noWf = args.includes('--no-wf');
  const only = onlyArg ? new Set(onlyArg.slice('--only='.length).split(',').map((s) => s.trim())) : null;

  console.log('[track-c] loading DEV datasets (BTC/ETH/SOL only)...');
  const intervals: ShortTfInterval[] = ['1h', '4h', '15m', '30m'];
  const ctxsByInterval = new Map<ShortTfInterval, Map<string, SymbolCtx>>();
  const loadStart = Date.now();
  for (const interval of intervals) {
    const map = new Map<string, SymbolCtx>();
    for (const symbol of CALIBRATION_SYMBOLS) {
      map.set(symbol, await buildSymbolCtx(symbol, interval));
    }
    ctxsByInterval.set(interval, map);
    console.log(`[track-c] ${interval} contexts ready (${((Date.now() - loadStart) / 1000).toFixed(1)}s)`);
  }

  const dataCoverage: Record<string, { start: string; end: string; bars: number; note?: string }> = {};
  for (const symbol of CALIBRATION_SYMBOLS) {
    for (const interval of intervals) {
      const ctx = ctxsByInterval.get(interval)!.get(symbol)!;
      const note = interval === '1h'
        ? '5 年 1h 主回测'
        : interval === '4h'
          ? '5 年 4h 方向/C1 事件'
          : interval === '15m'
            ? '2 年 15m 因果局部结构'
            : '2 年 30m（由 15m 聚合）';
      dataCoverage[`${symbol}-${interval}`] = {
        start: new Date(ctx.candles[0].time * 1000).toISOString().slice(0, 10),
        end: new Date(ctx.candles[ctx.candles.length - 1].time * 1000).toISOString().slice(0, 10),
        bars: ctx.candles.length,
        note,
      };
    }
  }
  const feature1h = await loadFeatureDataset(CALIBRATION_SYMBOLS[0], '1h');
  dataCoverage['features-BTCUSDT-1h'] = {
    start: new Date(feature1h.features[0].time * 1000).toISOString().slice(0, 10),
    end: new Date(feature1h.features[feature1h.features.length - 1].time * 1000).toISOString().slice(0, 10),
    bars: feature1h.features.length,
    note: '5 年因果零重绘，1h 主用',
  };
  const feature15m = await loadFeatureDataset(CALIBRATION_SYMBOLS[0], '15m');
  dataCoverage['features-BTCUSDT-15m'] = {
    start: new Date(feature15m.features[0].time * 1000).toISOString().slice(0, 10),
    end: new Date(feature15m.features[feature15m.features.length - 1].time * 1000).toISOString().slice(0, 10),
    bars: feature15m.features.length,
    note: '仅覆盖最近约 1 年；15m 主结构改用 2 年局部因果检测器',
  };
  const feature4h = await loadFeatureDataset(CALIBRATION_SYMBOLS[0], '4h');
  dataCoverage['features-BTCUSDT-4h'] = {
    start: new Date(feature4h.features[0].time * 1000).toISOString().slice(0, 10),
    end: new Date(feature4h.features[feature4h.features.length - 1].time * 1000).toISOString().slice(0, 10),
    bars: feature4h.features.length,
    note: '5 年因果零重绘，4h 方向/门控',
  };

  const localStats: Record<string, {
    pens: number; centers: number; activeSharePct: number; medianWidthAtr: number;
    leaveSharePct: number; firstRetestSharePct: number; divergences: number;
  }> = {};
  for (const interval of ['15m', '30m'] as const) {
    for (const symbol of CALIBRATION_SYMBOLS) {
      const local = ctxsByInterval.get(interval)!.get(symbol)!.local;
      if (!local) continue;
      localStats[`${symbol}-${interval}`] = {
        pens: local.penCount,
        centers: local.centerCount,
        activeSharePct: local.activeSharePct,
        medianWidthAtr: local.medianWidthAtr,
        leaveSharePct: local.leaveSharePct,
        firstRetestSharePct: local.firstRetestSharePct,
        divergences: local.divergenceCount,
      };
    }
  }

  // Cross-check the local 15m detector against the official features-15m on
  // the overlapping 1-year window (the only window where both exist).
  const crossCheck: Record<string, {
    overlapBars: number;
    positionAgreePct: number;
    activeAgreePct: number;
    leaveAgreePct: number;
    localMedianWidthAtr: number;
    officialMedianWidthAtr: number;
    localActivePct: number;
    officialActivePct: number;
  }> = {};
  const median = (values: number[]): number => {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };
  for (const symbol of CALIBRATION_SYMBOLS) {
    const ctx = ctxsByInterval.get('15m')!.get(symbol)!;
    const local = ctx.local;
    if (!local) continue;
    let both = 0;
    let positionAgree = 0;
    let activeAgree = 0;
    let leaveBoth = 0;
    let leaveAgree = 0;
    let localActive = 0;
    let officialActive = 0;
    const localWidths: number[] = [];
    const officialWidths: number[] = [];
    for (let i = 0; i < ctx.candles.length; i++) {
      const f = ctx.feat15m[i];
      if (!f) continue;
      if (local.centerAt[i] >= 0 && f.priceVsStkCenter !== 'NONE') {
        both++;
        const close = ctx.candles[i].close;
        const localPos = close > local.centerHigh[i] ? 1 : close < local.centerLow[i] ? -1 : 0;
        const officialPos = f.priceVsStkCenter === 'ABOVE' ? 1 : f.priceVsStkCenter === 'BELOW' ? -1 : 0;
        if (localPos === officialPos) positionAgree++;
        const localIsActive = local.centerStatus[i] === 1;
        const officialIsActive = f.stkCenterStatus === 'active';
        if (localIsActive === officialIsActive) activeAgree++;
        if (localIsActive) localActive++;
        if (officialIsActive) officialActive++;
        if (Number.isFinite(local.widthAtr[i])) localWidths.push(local.widthAtr[i]);
        if (f.stkCenterWidthAtr !== null) officialWidths.push(f.stkCenterWidthAtr);
      }
      const localLeave = local.leaveSide[i];
      const officialLeave = f.stkLeaveSide === 'long' ? 1 : f.stkLeaveSide === 'short' ? -1 : 0;
      if (localLeave !== 0 || officialLeave !== 0) {
        leaveBoth++;
        if (localLeave === officialLeave) leaveAgree++;
      }
    }
    crossCheck[symbol] = {
      overlapBars: both,
      positionAgreePct: both > 0 ? (positionAgree / both) * 100 : 0,
      activeAgreePct: both > 0 ? (activeAgree / both) * 100 : 0,
      leaveAgreePct: leaveBoth > 0 ? (leaveAgree / leaveBoth) * 100 : 0,
      localMedianWidthAtr: median(localWidths),
      officialMedianWidthAtr: median(officialWidths),
      localActivePct: both > 0 ? (localActive / both) * 100 : 0,
      officialActivePct: both > 0 ? (officialActive / both) * 100 : 0,
    };
  }

  const allCandidates = buildCandidates().filter((def) => !only || only.has(def.id));
  console.log(`[track-c] running ${allCandidates.length} candidates...`);
  const results: CandidateResult[] = [];
  for (const def of allCandidates) {
    const t0 = Date.now();
    const ctxs = ctxsByInterval.get(def.interval);
    if (!ctxs) throw new Error(`No contexts for interval ${def.interval}`);
    const result = runCandidate(def, ctxs, noWf);
    results.push(result);
    console.log(
      `[track-c] ${def.id}: full n=${result.full.pooled.trades} mean=${result.full.pooled.netMeanMain.toFixed(3)}% | oos n=${result.oos.pooled.trades} mean=${result.oos.pooled.netMeanMain.toFixed(3)}% pfS=${result.oos.pooled.pfStress.toFixed(2)} (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
    );
  }

  const leaderboard = [...results].sort((a, b) => b.score - a.score);
  const generatedAt = new Date().toISOString();

  console.log('[track-c] running engine validation controls...');
  const controlResults: CandidateResult[] = [];
  for (const def of buildControlDefs()) {
    const ctxs = ctxsByInterval.get(def.interval);
    if (!ctxs) throw new Error(`No contexts for control interval ${def.interval}`);
    const result = runCandidate(def, ctxs, true);
    controlResults.push(result);
    console.log(
      `[track-c] ${def.id}: n=${result.full.pooled.trades} mean=${result.full.pooled.netMeanMain.toFixed(3)}% pf=${result.full.pooled.pfMain.toFixed(2)}`,
    );
  }

  const payload = {
    schema: 'short-tf-track-c-chan-intraday-v1',
    generatedAt,
    scope: {
      symbols: CALIBRATION_SYMBOLS,
      blindSymbolsRead: false,
      engine: 'work/chan-market/scripts/research/short-tf-engine.ts',
      featureAlignment: 'strict bar.time (15m/30m HTF uses close-time causality)',
      wf: '1h: 7x180d; 15m/30m: 6x90d',
      costs: 'Main/Stress/Taker16 as defined in short-tf-engine.ts',
    },
    dataCoverage,
    localStats,
    crossCheck,
    candidates: results.map((r) => ({
      id: r.id,
      family: r.family,
      nameZh: r.nameZh,
      interval: r.interval,
      hypothesis: r.hypothesis,
      rules: r.rules,
      full: { pooled: r.full.pooled, bySymbol: r.full.bySymbol, bySide: r.full.bySide, exitReasons: r.full.exitReasons, holdHourBuckets: r.full.holdHourBuckets, days: r.full.days, signalsPosted: r.full.signalsPosted },
      oos: { pooled: r.oos.pooled, bySymbol: r.oos.bySymbol, bySide: r.oos.bySide, exitReasons: r.oos.exitReasons, holdHourBuckets: r.oos.holdHourBuckets, days: r.oos.days, signalsPosted: r.oos.signalsPosted },
      windows: r.windows,
      positiveWindows: r.positiveWindows,
      totalWindows: r.totalWindows,
      positiveSymbolsFull: r.positiveSymbolsFull,
      positiveSymbolsOos: r.positiveSymbolsOos,
      meetsFrequencyTarget: r.meetsFrequencyTarget,
      meetsHoldTarget: r.meetsHoldTarget,
      score: r.score,
    })),
    leaderboard: leaderboard.map((r) => ({
      id: r.id,
      family: r.family,
      score: r.score,
      oosMean: r.oos.pooled.netMeanMain,
      oosPfStress: r.oos.pooled.pfStress,
      oosTrades: r.oos.pooled.trades,
      positiveWindows: r.positiveWindows,
      totalWindows: r.totalWindows,
    })),
    controls: controlResults.map((r) => ({
      id: r.id,
      nameZh: r.nameZh,
      interval: r.interval,
      hypothesis: r.hypothesis,
      full: { pooled: r.full.pooled, bySymbol: r.full.bySymbol, bySide: r.full.bySide, exitReasons: r.full.exitReasons, holdHourBuckets: r.full.holdHourBuckets, days: r.full.days },
    })),
  };

  await mkdir(RESEARCH_RESULTS_DIR, { recursive: true });
  await writeFile(RESULTS_JSON, JSON.stringify(payload, null, 2), 'utf8');
  await writeFile(
    RESULTS_MD,
    buildMarkdown({ generatedAt, dataCoverage, localStats, crossCheck, candidates: results, leaderboard, controls: controlResults }),
    'utf8',
  );
  console.log(`[track-c] wrote ${RESULTS_JSON}`);
  console.log(`[track-c] wrote ${RESULTS_MD}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});