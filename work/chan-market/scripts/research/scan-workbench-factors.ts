/**
 * Workbench Full-Factor Conditional Win-Rate & Frontier Exploration Scanner.
 *
 * Scans all original workbench & upgraded Chan-theory factors across:
 *   - Multiple symbols & timeframes (e.g. BTCUSDT, ETHUSDT, SOLUSDT x 4h, 1h)
 *   - Strict forward return horizons H in [3, 6, 12, 24] (entry at i+1 open, exit at i+H close)
 *   - Round-trip transaction cost (default 16 bps = 8 bps/side)
 *   - MFE / MAE in both % and ATR14[i] multiples
 *   - Deduplicated independent sampling (gap >= max(3, floor(H / 2)))
 *   - Strict chronological IS (first 65%) / OOS (last 35%) + calendar-year breakdown
 *   - Regime V2 & origRegime conditional slicing for key signals (including high-vol R1)
 *
 * Offline research only — never imported by production workbench or trade-engine.
 *
 * Usage:
 *   node --experimental-strip-types work/chan-market/scripts/research/scan-workbench-factors.ts \
 *     --symbols BTCUSDT,ETHUSDT,SOLUSDT \
 *     --intervals 4h,1h \
 *     --out outputs/chan-research-results/factor-scan.json
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  DEV_SYMBOLS,
  RESEARCH_CACHE_DIR,
  RESEARCH_RESULTS_DIR,
  loadKlines,
  type ResearchInterval,
  type RichCandle,
} from './common.ts';
import type {
  BarChanFeature,
  ChanRegimeStateV2,
  Direction3,
  FeatureDataset,
} from './feature-types.ts';

type TradeSide = 'long' | 'short';
type SplitKind = 'IS' | 'OOS';
type OrigRegime = BarChanFeature['origRegime'];

type FactorFamily =
  | 'A_ORIG_WORKBENCH'
  | 'B_CHAN_GEOMETRY'
  | 'C_ORDERFLOW_VOL'
  | 'D_REGIME_SLICE';

interface FactorDefinition {
  id: string;
  family: Exclude<FactorFamily, 'D_REGIME_SLICE'>;
  nameZh: string;
  descriptionZh: string;
  evaluate: (
    f: BarChanFeature,
    prev: BarChanFeature | null,
    features: readonly BarChanFeature[],
    fi: number,
  ) => TradeSide | null;
}

interface CliOptions {
  symbols: string[];
  intervals: ResearchInterval[];
  outPath: string;
  mdPath: string;
  cacheDir: string;
  horizons: number[];
  isRatio: number;
  costBps: number;
}

interface EventSample {
  factorId: string;
  symbol: string;
  interval: ResearchInterval;
  horizon: number;
  side: TradeSide;
  barIdx: number;
  time: number;
  year: number;
  split: SplitKind;
  grossRet: number;
  netRet8: number;
  mfePct: number;
  maePct: number;
  mfeAtr: number | null;
  maeAtr: number | null;
  regimeV2: ChanRegimeStateV2;
  origRegime: OrigRegime;
  volPct252: number | null;
}

interface DistributionStats {
  count: number;
  mean: number | null;
  median: number | null;
  p75: number | null;
  p90: number | null;
}

interface BucketMetrics {
  count: number;
  longCount: number;
  shortCount: number;
  winRateGrossPct: number;
  winRateNet8Pct: number;
  meanGrossPct: number;
  meanNet8Pct: number;
  medianNet8Pct: number;
  stdNet8Pct: number | null;
  tStatNet8: number | null;
  profitFactorNet8: number | null;
  mfePct: DistributionStats;
  maePct: DistributionStats;
  mfeAtr: DistributionStats;
  maeAtr: DistributionStats;
  mfeToMaeMedianRatio: number | null;
}

interface SplitBucketStats {
  ALL: BucketMetrics;
  IS: BucketMetrics;
  OOS: BucketMetrics;
}

interface YearlyBucketStats {
  year: number;
  stats: BucketMetrics;
}

interface DatasetMeta {
  symbol: string;
  interval: ResearchInterval;
  higherInterval: ResearchInterval;
  candleCount: number;
  featureCount: number;
  startTimeIso: string;
  splitTimeIso: string;
  endTimeIso: string;
  repaintAuditPassed: boolean;
}

interface RegimeSliceReport {
  factorId: string;
  interval: ResearchInterval;
  symbol: string; // 'ALL' or symbol
  horizon: number;
  byRegimeV2: Record<ChanRegimeStateV2, SplitBucketStats>;
  byOrigRegime: Record<OrigRegime, SplitBucketStats>;
  r1HighVolPct90: SplitBucketStats;
  r1HighVolKilledByOrigVolatile: SplitBucketStats;
}

interface TimeframeReversalItem {
  factorId: string;
  family: string;
  horizon: number;
  intervalA: ResearchInterval;
  intervalB: ResearchInterval;
  oosMeanNet8A: number;
  oosMeanNet8B: number;
  oosWinRateA: number;
  oosWinRateB: number;
  oosCountA: number;
  oosCountB: number;
  isSignReversed: boolean;
  spreadPct: number;
}

interface SymbolDivergenceItem {
  factorId: string;
  interval: ResearchInterval;
  horizon: number;
  perSymbol: Array<{
    symbol: string;
    oosCount: number;
    oosWinRateNet8Pct: number;
    oosMeanNet8Pct: number;
  }>;
  hasSignReversal: boolean;
  spreadPct: number;
}

interface RegimeDivergenceItem {
  factorId: string;
  interval: ResearchInterval;
  horizon: number;
  bestRegimeV2: ChanRegimeStateV2 | null;
  bestOosMeanNet8Pct: number | null;
  bestOosWinRatePct: number | null;
  bestOosCount: number;
  worstRegimeV2: ChanRegimeStateV2 | null;
  worstOosMeanNet8Pct: number | null;
  worstOosWinRatePct: number | null;
  worstOosCount: number;
  spreadPct: number;
  flipsSignAcrossRegimes: boolean;
}

const DEFAULT_HORIZONS = [3, 6, 12, 24] as const;

const REGIME_V2_STATES: readonly ChanRegimeStateV2[] = [
  'R1_IMPULSE_TREND',
  'R2_SQUEEZE_COMPRESSION',
  'R3_WIDE_CHOP',
  'R4_STRUCTURAL_PULLBACK',
  'R5_CLIMAX_SHOCK',
] as const;

const ORIG_REGIME_STATES: readonly OrigRegime[] = [
  'trend',
  'range',
  'transition',
  'volatile',
  'insufficient',
] as const;

const FAMILY_D_KEY_FACTORS = [
  'ORIG_BIAS_HTF_ALIGNED',
  'ORIG_BIAS_OUTSIDE_SEG_CENTER',
  'STK_CENTER_LEAVE',
  'STK_CENTER_TRUE_3B_3S',
  'STK_DIV_REVERSAL',
  'FLOW_SURGE_BREAKOUT',
] as const;

function isTradeSide(dir: Direction3): dir is TradeSide {
  return dir === 'long' || dir === 'short';
}

function isTrue3B3S(f: BarChanFeature): TradeSide | null {
  if (!isTradeSide(f.stkLeaveSide)) return null;
  if (!f.isFirstRetestPen) return null;
  if (f.devStrokeConfirmLag === null || f.devStrokeConfirmLag > 1) return null;

  // Must not break the stroke center mid-axis during the retest pen
  if (f.stkCenterLow !== null && f.stkCenterHigh !== null) {
    const midAxis = (f.stkCenterLow + f.stkCenterHigh) / 2;
    const worst = f.retestWorstClose ?? f.close;
    if (f.stkLeaveSide === 'long' && worst < midAxis) return null;
    if (f.stkLeaveSide === 'short' && worst > midAxis) return null;
  }

  return f.stkLeaveSide;
}

function hasPriorSqueeze(
  features: readonly BarChanFeature[],
  fi: number,
  currentBarIdx: number,
  lookbackBars = 10,
  bbwThreshold = 25,
): boolean {
  for (let k = fi - 1; k >= 0; k--) {
    const pf = features[k];
    if (currentBarIdx - pf.idx > lookbackBars) break;
    if (pf.bbwPct100 !== null && pf.bbwPct100 <= bbwThreshold) {
      return true;
    }
  }
  return false;
}

const FACTOR_DEFINITIONS: readonly FactorDefinition[] = [
  // ================= Family A: Original Workbench Signals =================
  {
    id: 'ORIG_BIAS_LONG',
    family: 'A_ORIG_WORKBENCH',
    nameZh: '原看板多头偏向',
    descriptionZh: "原看板 biasDir === 'long'",
    evaluate: (f) => (f.biasDir === 'long' ? 'long' : null),
  },
  {
    id: 'ORIG_BIAS_SHORT',
    family: 'A_ORIG_WORKBENCH',
    nameZh: '原看板空头偏向',
    descriptionZh: "原看板 biasDir === 'short'",
    evaluate: (f) => (f.biasDir === 'short' ? 'short' : null),
  },
  {
    id: 'ORIG_BIAS_HTF_ALIGNED',
    family: 'A_ORIG_WORKBENCH',
    nameZh: '原看板偏向与高周期一致',
    descriptionZh: 'biasDir === htfRobustBias (非 neutral)',
    evaluate: (f) =>
      isTradeSide(f.biasDir) && f.biasDir === f.htfRobustBias ? f.biasDir : null,
  },
  {
    id: 'ORIG_BIAS_OUTSIDE_SEG_CENTER',
    family: 'A_ORIG_WORKBENCH',
    nameZh: '原看板偏向且在活跃线段中枢外',
    descriptionZh: '顺 biasDir 且不在活跃线段中枢内部',
    evaluate: (f) => {
      if (!isTradeSide(f.biasDir)) return null;
      const insideActiveSeg =
        f.segCenterStatus === 'active' && f.priceVsSegCenter === 'INSIDE';
      return insideActiveSeg ? null : f.biasDir;
    },
  },
  {
    id: 'ORIG_BIAS_INSIDE_SEG_CENTER',
    family: 'A_ORIG_WORKBENCH',
    nameZh: '原看板偏向但在线段中枢内追单',
    descriptionZh: '顺 biasDir 但处于活跃线段中枢内部 (对照组/证伪)',
    evaluate: (f) => {
      if (!isTradeSide(f.biasDir)) return null;
      return f.segCenterStatus === 'active' && f.priceVsSegCenter === 'INSIDE'
        ? f.biasDir
        : null;
    },
  },

  // ================= Family B: Chan Geometry & Buy/Sell Points =================
  {
    id: 'STK_CENTER_LEAVE',
    family: 'B_CHAN_GEOMETRY',
    nameZh: '笔中枢强力离开笔',
    descriptionZh: 'stkLeaveSide 非 neutral 且非首次回试笔 (!isFirstRetestPen)',
    evaluate: (f) =>
      isTradeSide(f.stkLeaveSide) && !f.isFirstRetestPen ? f.stkLeaveSide : null,
  },
  {
    id: 'STK_CENTER_TRUE_3B_3S',
    family: 'B_CHAN_GEOMETRY',
    nameZh: '笔中枢首次回试真三买/三卖',
    descriptionZh:
      'isFirstRetestPen && devStrokeConfirmLag <= 1 且 retestWorstClose 未破笔中枢中轴',
    evaluate: (f) => isTrue3B3S(f),
  },
  {
    id: 'STK_3B_WITH_VWAP',
    family: 'B_CHAN_GEOMETRY',
    nameZh: '真三买/三卖 + 锚定突破 VWAP 站稳',
    descriptionZh:
      '真三买/三卖叠加突破 VWAP 顺向站稳 (做多 aboveBreakoutVwap === true; 做空 false)',
    evaluate: (f) => {
      const side = isTrue3B3S(f);
      if (!side) return null;
      if (side === 'long' && f.aboveBreakoutVwap === true) return 'long';
      if (side === 'short' && f.aboveBreakoutVwap === false) return 'short';
      return null;
    },
  },
  {
    id: 'STK_3B_WITH_TAKER_FLOW',
    family: 'B_CHAN_GEOMETRY',
    nameZh: '真三买/三卖 + 主动买卖盘流共振',
    descriptionZh:
      '真三买/三卖叠加 takerBuyShare >= 0.54 (做多) / <= 0.46 (做空)',
    evaluate: (f) => {
      const side = isTrue3B3S(f);
      if (!side) return null;
      if (side === 'long' && f.takerBuyShare >= 0.54) return 'long';
      if (side === 'short' && f.takerBuyShare <= 0.46) return 'short';
      return null;
    },
  },
  {
    id: 'STK_DIV_REVERSAL',
    family: 'B_CHAN_GEOMETRY',
    nameZh: '笔级背驰刚确认 (一买/一卖)',
    descriptionZh: 'stkDivSide 非 neutral 且 stkDivConfirmLag === 0',
    evaluate: (f) =>
      isTradeSide(f.stkDivSide) && f.stkDivConfirmLag === 0 ? f.stkDivSide : null,
  },
  {
    id: 'STK_DIV_INSIDE_CHOP',
    family: 'B_CHAN_GEOMETRY',
    nameZh: '宽幅震荡态下的笔级背驰',
    descriptionZh: "stkDivConfirmLag === 0 且 regimeV2 === 'R3_WIDE_CHOP'",
    evaluate: (f) =>
      isTradeSide(f.stkDivSide) &&
      f.stkDivConfirmLag === 0 &&
      f.regimeV2 === 'R3_WIDE_CHOP'
        ? f.stkDivSide
        : null,
  },
  {
    id: 'SEG_DIV_REVERSAL',
    family: 'B_CHAN_GEOMETRY',
    nameZh: '原看板线段级背驰',
    descriptionZh: 'segDivSide 非 neutral',
    evaluate: (f) => (isTradeSide(f.segDivSide) ? f.segDivSide : null),
  },
  {
    id: 'CLASSIC_2B_2S',
    family: 'B_CHAN_GEOMETRY',
    nameZh: '右侧二买/二卖刚确认',
    descriptionZh:
      'twoBuySide 非 neutral 且 (devStrokeConfirmLag === 0 或刚切换)',
    evaluate: (f, prev) => {
      if (!isTradeSide(f.twoBuySide)) return null;
      const justConfirmed =
        f.devStrokeConfirmLag === 0 || prev?.twoBuySide !== f.twoBuySide;
      return justConfirmed ? f.twoBuySide : null;
    },
  },

  // ================= Family C: Micro Orderflow & Volatility =================
  {
    id: 'FLOW_SURGE_BREAKOUT',
    family: 'C_ORDERFLOW_VOL',
    nameZh: '笔中枢外放量主动流突破',
    descriptionZh:
      'priceVsStkCenter 在中枢外侧 + volRatio >= 1.5 + takerBuyShare >= 0.58 (多) / <= 0.42 (空)',
    evaluate: (f) => {
      if (f.volRatio === null || f.volRatio < 1.5) return null;
      if (f.priceVsStkCenter === 'ABOVE' && f.takerBuyShare >= 0.58) return 'long';
      if (f.priceVsStkCenter === 'BELOW' && f.takerBuyShare <= 0.42) return 'short';
      return null;
    },
  },
  {
    id: 'SQUEEZE_BREAKOUT',
    family: 'C_ORDERFLOW_VOL',
    nameZh: '低波挤压后放量突破笔中枢',
    descriptionZh:
      '前10根内存在 bbwPct100 <= 25 + 刚突破笔中枢外侧 + volRatio >= 1.3',
    evaluate: (f, prev, features, fi) => {
      if (f.volRatio === null || f.volRatio < 1.3) return null;
      if (f.priceVsStkCenter !== 'ABOVE' && f.priceVsStkCenter !== 'BELOW') {
        return null;
      }
      const side: TradeSide = f.priceVsStkCenter === 'ABOVE' ? 'long' : 'short';
      const consecutivePrev = prev !== null && prev.idx === f.idx - 1 ? prev : null;
      const justBrokeBox =
        consecutivePrev?.priceVsStkCenter === 'INSIDE' ||
        (f.stkLeaveSide === side && consecutivePrev?.stkLeaveSide !== side);
      if (!justBrokeBox) return null;
      if (!hasPriorSqueeze(features, fi, f.idx, 10, 25)) return null;
      return side;
    },
  },
];

function printUsage(): void {
  console.log(`Usage:
  node --experimental-strip-types work/chan-market/scripts/research/scan-workbench-factors.ts [options]

Options:
  --symbols <list>     Comma-separated symbols (default: ${DEV_SYMBOLS.join(',')})
  --intervals <list>   Comma-separated intervals (default: 4h,1h)
  --horizons <list>    Comma-separated forward bar horizons (default: ${DEFAULT_HORIZONS.join(',')})
  --out <path>         Output JSON path (default: outputs/chan-research-results/factor-scan.json)
  --cache-dir <path>   Cache directory containing klines & features JSON
  --is-ratio <num>     In-sample fraction in (0, 1) (default: 0.65)
  --cost-bps <num>     Round-trip transaction cost in bps (default: 16)
  --help               Show this help message`);
}

function parseArgs(argv: readonly string[]): CliOptions {
  let symbols: string[] = [...DEV_SYMBOLS];
  let intervals: ResearchInterval[] = ['4h', '1h'];
  let horizons: number[] = [...DEFAULT_HORIZONS];
  let outPath = join(RESEARCH_RESULTS_DIR, 'factor-scan.json');
  let cacheDir = RESEARCH_CACHE_DIR;
  let isRatio = 0.65;
  let costBps = 16;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    }
    const next = argv[i + 1];
    if (!next && arg.startsWith('--')) {
      throw new Error(`Missing value for CLI flag: ${arg}`);
    }
    switch (arg) {
      case '--symbols':
        symbols = next
          .split(',')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean);
        i++;
        break;
      case '--intervals':
        intervals = next
          .split(',')
          .map((s) => s.trim() as ResearchInterval)
          .filter(Boolean);
        i++;
        break;
      case '--horizons':
        horizons = next
          .split(',')
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isInteger(n) && n > 0);
        i++;
        break;
      case '--out':
        outPath = resolve(next);
        i++;
        break;
      case '--cache-dir':
        cacheDir = resolve(next);
        i++;
        break;
      case '--is-ratio':
        isRatio = Number(next);
        i++;
        break;
      case '--cost-bps':
        costBps = Number(next);
        i++;
        break;
      default:
        throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (symbols.length === 0) throw new Error('At least one symbol is required');
  if (intervals.length === 0) throw new Error('At least one interval is required');
  if (horizons.length === 0) throw new Error('At least one positive integer horizon is required');
  if (!(isRatio > 0 && isRatio < 1)) throw new Error(`Invalid --is-ratio: ${isRatio}`);
  if (!(costBps >= 0 && Number.isFinite(costBps))) throw new Error(`Invalid --cost-bps: ${costBps}`);

  const mdPath = /\.json$/i.test(outPath)
    ? outPath.replace(/\.json$/i, '.md')
    : `${outPath}.md`;

  return {
    symbols,
    intervals,
    outPath,
    mdPath,
    cacheDir,
    horizons,
    isRatio,
    costBps,
  };
}

async function loadFeatures(
  symbol: string,
  interval: ResearchInterval,
  cacheDir: string,
): Promise<FeatureDataset> {
  const file = join(cacheDir, `features-${symbol}-${interval}.json`);
  const raw = await readFile(file, 'utf8');
  return JSON.parse(raw) as FeatureDataset;
}

function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  const frac = pos - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

function computeDist(values: readonly number[]): DistributionStats {
  if (values.length === 0) {
    return { count: 0, mean: null, median: null, p75: null, p90: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  let sum = 0;
  for (const v of sorted) sum += v;
  return {
    count: sorted.length,
    mean: sum / sorted.length,
    median: quantile(sorted, 0.5),
    p75: quantile(sorted, 0.75),
    p90: quantile(sorted, 0.9),
  };
}

function summarizeEvents(events: readonly EventSample[]): BucketMetrics {
  const n = events.length;
  if (n === 0) {
    const emptyDist: DistributionStats = {
      count: 0,
      mean: null,
      median: null,
      p75: null,
      p90: null,
    };
    return {
      count: 0,
      longCount: 0,
      shortCount: 0,
      winRateGrossPct: 0,
      winRateNet8Pct: 0,
      meanGrossPct: 0,
      meanNet8Pct: 0,
      medianNet8Pct: 0,
      stdNet8Pct: null,
      tStatNet8: null,
      profitFactorNet8: null,
      mfePct: emptyDist,
      maePct: emptyDist,
      mfeAtr: emptyDist,
      maeAtr: emptyDist,
      mfeToMaeMedianRatio: null,
    };
  }

  let longCount = 0;
  let shortCount = 0;
  let grossWins = 0;
  let netWins = 0;
  let sumGrossPct = 0;
  let sumNet8Pct = 0;
  let posNet8 = 0;
  let negNet8 = 0;

  const net8Pcts: number[] = new Array(n);
  const mfePcts: number[] = new Array(n);
  const maePcts: number[] = new Array(n);
  const mfeAtrs: number[] = [];
  const maeAtrs: number[] = [];

  for (let i = 0; i < n; i++) {
    const e = events[i];
    if (e.side === 'long') longCount++;
    else shortCount++;

    const gPct = e.grossRet * 100;
    const nPct = e.netRet8 * 100;
    if (e.grossRet > 0) grossWins++;
    if (e.netRet8 > 0) {
      netWins++;
      posNet8 += nPct;
    } else if (e.netRet8 < 0) {
      negNet8 += Math.abs(nPct);
    }

    sumGrossPct += gPct;
    sumNet8Pct += nPct;
    net8Pcts[i] = nPct;
    mfePcts[i] = e.mfePct * 100;
    maePcts[i] = e.maePct * 100;
    if (e.mfeAtr !== null) mfeAtrs.push(e.mfeAtr);
    if (e.maeAtr !== null) maeAtrs.push(e.maeAtr);
  }

  const meanGrossPct = sumGrossPct / n;
  const meanNet8Pct = sumNet8Pct / n;
  const sortedNet = [...net8Pcts].sort((a, b) => a - b);
  const medianNet8Pct = quantile(sortedNet, 0.5) ?? 0;

  let stdNet8Pct: number | null = null;
  let tStatNet8: number | null = null;
  if (n > 1) {
    let sqDiff = 0;
    for (const v of net8Pcts) sqDiff += (v - meanNet8Pct) ** 2;
    stdNet8Pct = Math.sqrt(sqDiff / (n - 1));
    if (stdNet8Pct > 1e-12) {
      tStatNet8 = meanNet8Pct / (stdNet8Pct / Math.sqrt(n));
    } else {
      tStatNet8 = meanNet8Pct === 0 ? 0 : null;
    }
  }

  const profitFactorNet8 =
    negNet8 > 1e-12 ? posNet8 / negNet8 : posNet8 > 0 ? 99 : 0;

  const mfeAtrDist = computeDist(mfeAtrs);
  const maeAtrDist = computeDist(maeAtrs);
  const mfeToMaeMedianRatio =
    mfeAtrDist.median !== null &&
    maeAtrDist.median !== null &&
    maeAtrDist.median > 1e-9
      ? mfeAtrDist.median / maeAtrDist.median
      : null;

  return {
    count: n,
    longCount,
    shortCount,
    winRateGrossPct: (grossWins / n) * 100,
    winRateNet8Pct: (netWins / n) * 100,
    meanGrossPct,
    meanNet8Pct,
    medianNet8Pct,
    stdNet8Pct,
    tStatNet8,
    profitFactorNet8,
    mfePct: computeDist(mfePcts),
    maePct: computeDist(maePcts),
    mfeAtr: mfeAtrDist,
    maeAtr: maeAtrDist,
    mfeToMaeMedianRatio,
  };
}

function summarizeSplitBuckets(events: readonly EventSample[]): SplitBucketStats {
  const isEvents: EventSample[] = [];
  const oosEvents: EventSample[] = [];
  for (const e of events) {
    if (e.split === 'IS') isEvents.push(e);
    else oosEvents.push(e);
  }
  return {
    ALL: summarizeEvents(events),
    IS: summarizeEvents(isEvents),
    OOS: summarizeEvents(oosEvents),
  };
}

function summarizeByYear(events: readonly EventSample[]): YearlyBucketStats[] {
  const byYear = new Map<number, EventSample[]>();
  for (const e of events) {
    let list = byYear.get(e.year);
    if (!list) {
      list = [];
      byYear.set(e.year, list);
    }
    list.push(e);
  }
  return [...byYear.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([year, list]) => ({
      year,
      stats: summarizeEvents(list),
    }));
}

function resolveCandleIndex(
  f: BarChanFeature,
  candles: readonly RichCandle[],
  timeToIdx: ReadonlyMap<number, number>,
): number {
  if (
    f.idx >= 0 &&
    f.idx < candles.length &&
    candles[f.idx].time === f.time
  ) {
    return f.idx;
  }
  return timeToIdx.get(f.time) ?? -1;
}

function evaluateForwardWindow(
  candles: readonly RichCandle[],
  signalCandleIdx: number,
  horizon: number,
  side: TradeSide,
  atr14: number | null,
  costDecimal: number,
): {
  grossRet: number;
  netRet8: number;
  mfePct: number;
  maePct: number;
  mfeAtr: number | null;
  maeAtr: number | null;
} | null {
  const entryIdx = signalCandleIdx + 1;
  const exitIdx = signalCandleIdx + horizon;
  if (entryIdx < 0 || exitIdx >= candles.length) return null;

  const entry = candles[entryIdx].open;
  const exit = candles[exitIdx].close;
  if (!(entry > 0 && exit > 0 && Number.isFinite(entry) && Number.isFinite(exit))) {
    return null;
  }

  let maxHigh = -Infinity;
  let minLow = Infinity;
  for (let k = entryIdx; k <= exitIdx; k++) {
    const c = candles[k];
    if (c.high > maxHigh) maxHigh = c.high;
    if (c.low < minLow) minLow = c.low;
  }

  const sign = side === 'long' ? 1 : -1;
  const grossRet = (sign * (exit - entry)) / entry;
  const netRet8 = grossRet - costDecimal;

  const favMove = side === 'long' ? Math.max(0, maxHigh - entry) : Math.max(0, entry - minLow);
  const advMove = side === 'long' ? Math.max(0, entry - minLow) : Math.max(0, maxHigh - entry);

  const mfePct = favMove / entry;
  const maePct = advMove / entry;
  const hasAtr = atr14 !== null && atr14 > 0 && Number.isFinite(atr14);

  return {
    grossRet,
    netRet8,
    mfePct,
    maePct,
    mfeAtr: hasAtr ? favMove / atr14 : null,
    maeAtr: hasAtr ? advMove / atr14 : null,
  };
}

function scanDatasetFactors(
  symbol: string,
  interval: ResearchInterval,
  candles: readonly RichCandle[],
  featureDataset: FeatureDataset,
  horizons: readonly number[],
  isRatio: number,
  costDecimal: number,
): { meta: DatasetMeta; events: EventSample[] } {
  const features = featureDataset.features;
  if (features.length === 0) {
    throw new Error(`Empty features array for ${symbol}-${interval}`);
  }

  const splitIdx = Math.min(
    features.length - 1,
    Math.max(1, Math.floor(features.length * isRatio)),
  );
  const splitTime = features[splitIdx].time;

  const timeToIdx = new Map<number, number>();
  for (let i = 0; i < candles.length; i++) {
    timeToIdx.set(candles[i].time, i);
  }

  const meta: DatasetMeta = {
    symbol,
    interval,
    higherInterval: featureDataset.higherInterval,
    candleCount: candles.length,
    featureCount: features.length,
    startTimeIso: new Date(features[0].time * 1000).toISOString(),
    splitTimeIso: new Date(splitTime * 1000).toISOString(),
    endTimeIso: new Date(features[features.length - 1].time * 1000).toISOString(),
    repaintAuditPassed: featureDataset.repaintAuditPassed,
  };

  const events: EventSample[] = [];

  // Track last accepted candle index per (factorId, horizon) for overlap deduplication
  const lastAcceptedByFactorHorizon = new Map<string, number>();

  for (let fi = 0; fi < features.length; fi++) {
    const f = features[fi];
    const prev = fi > 0 ? features[fi - 1] : null;
    const candleIdx = resolveCandleIndex(f, candles, timeToIdx);
    if (candleIdx < 0) continue;

    const split: SplitKind = f.time < splitTime ? 'IS' : 'OOS';
    const year = new Date(f.time * 1000).getUTCFullYear();

    for (const factor of FACTOR_DEFINITIONS) {
      const side = factor.evaluate(f, prev, features, fi);
      if (!side) continue;

      for (const h of horizons) {
        const minGap = Math.max(3, Math.floor(h / 2));
        const key = `${factor.id}::${h}`;
        const lastIdx = lastAcceptedByFactorHorizon.get(key) ?? -Infinity;
        if (candleIdx - lastIdx < minGap) continue;

        const outcome = evaluateForwardWindow(
          candles,
          candleIdx,
          h,
          side,
          f.atr14,
          costDecimal,
        );
        if (!outcome) continue;

        lastAcceptedByFactorHorizon.set(key, candleIdx);
        events.push({
          factorId: factor.id,
          symbol,
          interval,
          horizon: h,
          side,
          barIdx: candleIdx,
          time: f.time,
          year,
          split,
          grossRet: outcome.grossRet,
          netRet8: outcome.netRet8,
          mfePct: outcome.mfePct,
          maePct: outcome.maePct,
          mfeAtr: outcome.mfeAtr,
          maeAtr: outcome.maeAtr,
          regimeV2: f.regimeV2,
          origRegime: f.origRegime,
          volPct252: f.volPct252,
        });
      }
    }
  }

  return { meta, events };
}

function buildRegimeSlice(
  factorId: string,
  interval: ResearchInterval,
  symbol: string,
  horizon: number,
  events: readonly EventSample[],
): RegimeSliceReport {
  const byRegimeV2 = {} as Record<ChanRegimeStateV2, SplitBucketStats>;
  for (const state of REGIME_V2_STATES) {
    byRegimeV2[state] = summarizeSplitBuckets(
      events.filter((e) => e.regimeV2 === state),
    );
  }

  const byOrigRegime = {} as Record<OrigRegime, SplitBucketStats>;
  for (const state of ORIG_REGIME_STATES) {
    byOrigRegime[state] = summarizeSplitBuckets(
      events.filter((e) => e.origRegime === state),
    );
  }

  const r1HighVolEvents = events.filter(
    (e) =>
      e.regimeV2 === 'R1_IMPULSE_TREND' &&
      e.volPct252 !== null &&
      e.volPct252 >= 90,
  );
  const r1KilledEvents = r1HighVolEvents.filter(
    (e) => e.origRegime === 'volatile',
  );

  return {
    factorId,
    interval,
    symbol,
    horizon,
    byRegimeV2,
    byOrigRegime,
    r1HighVolPct90: summarizeSplitBuckets(r1HighVolEvents),
    r1HighVolKilledByOrigVolatile: summarizeSplitBuckets(r1KilledEvents),
  };
}

function fmtNum(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '-';
  return v.toFixed(digits);
}

function fmtSignedPct(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '-';
  const sign = v > 0 ? '+' : '';
  return `${sign}${v.toFixed(digits)}%`;
}

function fmtPct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '-';
  return `${v.toFixed(digits)}%`;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const costDecimal = opts.costBps / 10_000;

  const loadedMetas: DatasetMeta[] = [];
  const missingPairs: Array<{ symbol: string; interval: ResearchInterval; reason: string }> = [];
  const allEvents: EventSample[] = [];

  for (const symbol of opts.symbols) {
    for (const interval of opts.intervals) {
      const klineFile = join(opts.cacheDir, `${symbol}-${interval}.json`);
      const featureFile = join(opts.cacheDir, `features-${symbol}-${interval}.json`);
      if (!existsSync(klineFile) || !existsSync(featureFile)) {
        const missing = [
          !existsSync(klineFile) ? `${symbol}-${interval}.json` : null,
          !existsSync(featureFile) ? `features-${symbol}-${interval}.json` : null,
        ]
          .filter(Boolean)
          .join(', ');
        missingPairs.push({ symbol, interval, reason: `Missing ${missing}` });
        console.warn(`[WARN] Skip ${symbol} ${interval}: missing ${missing}`);
        continue;
      }

      const [klineDataset, featureDataset] = await Promise.all([
        loadKlines(symbol, interval, opts.cacheDir),
        loadFeatures(symbol, interval, opts.cacheDir),
      ]);

      const { meta, events } = scanDatasetFactors(
        symbol,
        interval,
        klineDataset.candles,
        featureDataset,
        opts.horizons,
        opts.isRatio,
        costDecimal,
      );
      loadedMetas.push(meta);
      for (const ev of events) allEvents.push(ev);
      console.log(
        `[SCAN] ${symbol} ${interval}: ${meta.featureCount} feature bars -> ${events.length} deduplicated samples`,
      );
    }
  }

  if (loadedMetas.length === 0) {
    throw new Error(
      `No (symbol, interval) pairs could be loaded from ${opts.cacheDir}. ` +
        `Missing: ${missingPairs.map((m) => `${m.symbol}-${m.interval} (${m.reason})`).join('; ')}`,
    );
  }

  const loadedIntervals = [...new Set(loadedMetas.map((m) => m.interval))];
  const loadedSymbols = [...new Set(loadedMetas.map((m) => m.symbol))];

  // Index events by factorId -> interval -> symbol -> horizon
  const byFactorIntervalHorizon = new Map<string, EventSample[]>();
  const byFactorIntervalSymbolHorizon = new Map<string, EventSample[]>();

  for (const e of allEvents) {
    const k1 = `${e.factorId}::${e.interval}::${e.horizon}`;
    let l1 = byFactorIntervalHorizon.get(k1);
    if (!l1) {
      l1 = [];
      byFactorIntervalHorizon.set(k1, l1);
    }
    l1.push(e);

    const k2 = `${e.factorId}::${e.interval}::${e.symbol}::${e.horizon}`;
    let l2 = byFactorIntervalSymbolHorizon.get(k2);
    if (!l2) {
      l2 = [];
      byFactorIntervalSymbolHorizon.set(k2, l2);
    }
    l2.push(e);
  }

  // Build factor summary tables
  const factorReports = FACTOR_DEFINITIONS.map((def) => {
    const byInterval: Record<
      string,
      {
        pooledByHorizon: Record<number, SplitBucketStats>;
        yearlyByHorizon: Record<number, YearlyBucketStats[]>;
        bySymbolByHorizon: Record<string, Record<number, SplitBucketStats>>;
      }
    > = {};

    for (const interval of loadedIntervals) {
      const pooledByHorizon: Record<number, SplitBucketStats> = {};
      const yearlyByHorizon: Record<number, YearlyBucketStats[]> = {};
      const bySymbolByHorizon: Record<string, Record<number, SplitBucketStats>> = {};

      for (const symbol of loadedSymbols) {
        bySymbolByHorizon[symbol] = {};
      }

      for (const h of opts.horizons) {
        const pooledEvents =
          byFactorIntervalHorizon.get(`${def.id}::${interval}::${h}`) ?? [];
        pooledByHorizon[h] = summarizeSplitBuckets(pooledEvents);
        yearlyByHorizon[h] = summarizeByYear(pooledEvents);

        for (const symbol of loadedSymbols) {
          const symEvents =
            byFactorIntervalSymbolHorizon.get(
              `${def.id}::${interval}::${symbol}::${h}`,
            ) ?? [];
          bySymbolByHorizon[symbol][h] = summarizeSplitBuckets(symEvents);
        }
      }

      byInterval[interval] = {
        pooledByHorizon,
        yearlyByHorizon,
        bySymbolByHorizon,
      };
    }

    return {
      factorId: def.id,
      family: def.family,
      nameZh: def.nameZh,
      descriptionZh: def.descriptionZh,
      byInterval,
    };
  });

  // Family D: Regime V2 & origRegime conditional slicing for the 6 key factors
  const regimeSlices: RegimeSliceReport[] = [];
  for (const factorId of FAMILY_D_KEY_FACTORS) {
    for (const interval of loadedIntervals) {
      for (const h of opts.horizons) {
        const pooledEvents =
          byFactorIntervalHorizon.get(`${factorId}::${interval}::${h}`) ?? [];
        regimeSlices.push(buildRegimeSlice(factorId, interval, 'ALL', h, pooledEvents));
      }
    }
  }

  // Diagnostic 1: OOS Rankings for H=12 and H=24 per interval
  const rankingsByIntervalHorizon: Record<
    string,
    Array<{
      rank: number;
      factorId: string;
      family: string;
      nameZh: string;
      oosCount: number;
      oosWinRateNet8Pct: number;
      oosMeanNet8Pct: number;
      oosTStatNet8: number | null;
      isMeanNet8Pct: number;
      isWinRateNet8Pct: number;
      oosMaeAtrMedian: number | null;
      oosMaeAtrP75: number | null;
      oosMaeAtrP90: number | null;
      oosMfeAtrMedian: number | null;
      oosMfeToMaeRatio: number | null;
    }>
  > = {};

  const primaryHorizons = opts.horizons.filter((h) => h === 12 || h === 24);
  const rankHorizons =
    primaryHorizons.length > 0 ? primaryHorizons : [opts.horizons[opts.horizons.length - 1]];

  for (const interval of loadedIntervals) {
    for (const h of rankHorizons) {
      const rows = factorReports
        .map((fr) => {
          const splitStats = fr.byInterval[interval]?.pooledByHorizon[h];
          const oos = splitStats?.OOS ?? summarizeEvents([]);
          const is = splitStats?.IS ?? summarizeEvents([]);
          return {
            factorId: fr.factorId,
            family: fr.family,
            nameZh: fr.nameZh,
            oosCount: oos.count,
            oosWinRateNet8Pct: oos.winRateNet8Pct,
            oosMeanNet8Pct: oos.meanNet8Pct,
            oosTStatNet8: oos.tStatNet8,
            isMeanNet8Pct: is.meanNet8Pct,
            isWinRateNet8Pct: is.winRateNet8Pct,
            oosMaeAtrMedian: oos.maeAtr.median,
            oosMaeAtrP75: oos.maeAtr.p75,
            oosMaeAtrP90: oos.maeAtr.p90,
            oosMfeAtrMedian: oos.mfeAtr.median,
            oosMfeToMaeRatio: oos.mfeToMaeMedianRatio,
          };
        })
        .sort(
          (a, b) =>
            b.oosMeanNet8Pct - a.oosMeanNet8Pct ||
            b.oosWinRateNet8Pct - a.oosWinRateNet8Pct,
        )
        .map((row, idx) => ({ rank: idx + 1, ...row }));

      rankingsByIntervalHorizon[`${interval}::H${h}`] = rows;
    }
  }

  // Diagnostic 2: Timeframe Reversals (e.g. 1h vs 4h)
  const timeframeReversals: TimeframeReversalItem[] = [];
  if (loadedIntervals.length >= 2) {
    const intA: ResearchInterval = loadedIntervals.includes('1h')
      ? '1h'
      : loadedIntervals[0];
    const intB: ResearchInterval = loadedIntervals.includes('4h')
      ? '4h'
      : loadedIntervals[1];
    if (intA !== intB) {
      for (const h of rankHorizons) {
        for (const fr of factorReports) {
          const a = fr.byInterval[intA]?.pooledByHorizon[h]?.OOS;
          const b = fr.byInterval[intB]?.pooledByHorizon[h]?.OOS;
          if (!a || !b || a.count < 5 || b.count < 5) continue;
          const isSignReversed =
            (a.meanNet8Pct > 0 && b.meanNet8Pct < 0) ||
            (a.meanNet8Pct < 0 && b.meanNet8Pct > 0);
          timeframeReversals.push({
            factorId: fr.factorId,
            family: fr.family,
            horizon: h,
            intervalA: intA,
            intervalB: intB,
            oosMeanNet8A: a.meanNet8Pct,
            oosMeanNet8B: b.meanNet8Pct,
            oosWinRateA: a.winRateNet8Pct,
            oosWinRateB: b.winRateNet8Pct,
            oosCountA: a.count,
            oosCountB: b.count,
            isSignReversed,
            spreadPct: Math.abs(a.meanNet8Pct - b.meanNet8Pct),
          });
        }
      }
      timeframeReversals.sort(
        (a, b) =>
          Number(b.isSignReversed) - Number(a.isSignReversed) ||
          b.spreadPct - a.spreadPct,
      );
    }
  }

  // Diagnostic 3: Regime Sensitivity across the 6 key factors
  const regimeDivergences: RegimeDivergenceItem[] = [];
  for (const slice of regimeSlices) {
    if (!rankHorizons.includes(slice.horizon)) continue;
    const populated = REGIME_V2_STATES.map((state) => ({
      state,
      oos: slice.byRegimeV2[state].OOS,
    })).filter((item) => item.oos.count >= 5);

    if (populated.length < 2) continue;
    populated.sort((a, b) => b.oos.meanNet8Pct - a.oos.meanNet8Pct);
    const best = populated[0];
    const worst = populated[populated.length - 1];
    const flipsSign =
      best.oos.meanNet8Pct > 0 && worst.oos.meanNet8Pct < 0;

    regimeDivergences.push({
      factorId: slice.factorId,
      interval: slice.interval,
      horizon: slice.horizon,
      bestRegimeV2: best.state,
      bestOosMeanNet8Pct: best.oos.meanNet8Pct,
      bestOosWinRatePct: best.oos.winRateNet8Pct,
      bestOosCount: best.oos.count,
      worstRegimeV2: worst.state,
      worstOosMeanNet8Pct: worst.oos.meanNet8Pct,
      worstOosWinRatePct: worst.oos.winRateNet8Pct,
      worstOosCount: worst.oos.count,
      spreadPct: best.oos.meanNet8Pct - worst.oos.meanNet8Pct,
      flipsSignAcrossRegimes: flipsSign,
    });
  }
  regimeDivergences.sort((a, b) => b.spreadPct - a.spreadPct);

  // Diagnostic 4: Cross-Symbol Divergence
  const symbolDivergences: SymbolDivergenceItem[] = [];
  if (loadedSymbols.length >= 2) {
    for (const interval of loadedIntervals) {
      for (const h of rankHorizons) {
        for (const fr of factorReports) {
          const perSymbol = loadedSymbols.map((sym) => {
            const oos =
              fr.byInterval[interval]?.bySymbolByHorizon[sym]?.[h]?.OOS ??
              summarizeEvents([]);
            return {
              symbol: sym,
              oosCount: oos.count,
              oosWinRateNet8Pct: oos.winRateNet8Pct,
              oosMeanNet8Pct: oos.meanNet8Pct,
            };
          });
          const valid = perSymbol.filter((s) => s.oosCount >= 5);
          if (valid.length < 2) continue;
          const means = valid.map((s) => s.oosMeanNet8Pct);
          const minMean = Math.min(...means);
          const maxMean = Math.max(...means);
          symbolDivergences.push({
            factorId: fr.factorId,
            interval,
            horizon: h,
            perSymbol,
            hasSignReversal: maxMean > 0 && minMean < 0,
            spreadPct: maxMean - minMean,
          });
        }
      }
    }
    symbolDivergences.sort(
      (a, b) =>
        Number(b.hasSignReversal) - Number(a.hasSignReversal) ||
        b.spreadPct - a.spreadPct,
    );
  }

  const outputPayload = {
    schema: 'chan-research-factor-scan-v1',
    generatedAt: new Date().toISOString(),
    config: {
      symbols: opts.symbols,
      intervals: opts.intervals,
      horizons: opts.horizons,
      isRatio: opts.isRatio,
      costBpsRoundTrip: opts.costBps,
      dedupMinGapFormula: 'Math.max(3, Math.floor(H / 2))',
    },
    datasets: loadedMetas,
    missingPairs,
    factors: factorReports,
    regimeSlices,
    diagnostics: {
      rankingsByIntervalHorizon,
      timeframeReversals,
      regimeDivergences,
      symbolDivergences,
    },
  };

  const mdContent = buildMarkdownReport(
    outputPayload,
    loadedIntervals,
    loadedSymbols,
    rankHorizons,
  );

  await mkdir(dirname(opts.outPath), { recursive: true });
  await mkdir(dirname(opts.mdPath), { recursive: true });
  await Promise.all([
    writeFile(opts.outPath, `${JSON.stringify(outputPayload, null, 2)}\n`, 'utf8'),
    writeFile(opts.mdPath, mdContent, 'utf8'),
  ]);

  console.log(`[DONE] JSON written to: ${opts.outPath}`);
  console.log(`[DONE] Markdown written to: ${opts.mdPath}`);
}

function buildMarkdownReport(
  payload: {
    generatedAt: string;
    config: {
      symbols: string[];
      intervals: ResearchInterval[];
      horizons: number[];
      isRatio: number;
      costBpsRoundTrip: number;
    };
    datasets: DatasetMeta[];
    missingPairs: Array<{ symbol: string; interval: ResearchInterval; reason: string }>;
    factors: Array<{
      factorId: string;
      family: string;
      nameZh: string;
      descriptionZh: string;
      byInterval: Record<
        string,
        {
          pooledByHorizon: Record<number, SplitBucketStats>;
          yearlyByHorizon: Record<number, YearlyBucketStats[]>;
          bySymbolByHorizon: Record<string, Record<number, SplitBucketStats>>;
        }
      >;
    }>;
    regimeSlices: RegimeSliceReport[];
    diagnostics: {
      rankingsByIntervalHorizon: Record<
        string,
        Array<{
          rank: number;
          factorId: string;
          family: string;
          nameZh: string;
          oosCount: number;
          oosWinRateNet8Pct: number;
          oosMeanNet8Pct: number;
          oosTStatNet8: number | null;
          isMeanNet8Pct: number;
          isWinRateNet8Pct: number;
          oosMaeAtrMedian: number | null;
          oosMaeAtrP75: number | null;
          oosMaeAtrP90: number | null;
          oosMfeAtrMedian: number | null;
          oosMfeToMaeRatio: number | null;
        }>
      >;
      timeframeReversals: TimeframeReversalItem[];
      regimeDivergences: RegimeDivergenceItem[];
      symbolDivergences: SymbolDivergenceItem[];
    };
  },
  loadedIntervals: readonly ResearchInterval[],
  loadedSymbols: readonly string[],
  rankHorizons: readonly number[],
): string {
  const lines: string[] = [];

  lines.push('# 趋势工作台全因子条件胜率与前沿探索扫描报告');
  lines.push('');
  lines.push(`- 生成时间：\`${payload.generatedAt}\``);
  lines.push(`- 扫描币种：\`${loadedSymbols.join(', ')}\``);
  lines.push(`- 扫描周期：\`${loadedIntervals.join(', ')}\``);
  lines.push(`- 前向窗口 (H)：\`${payload.config.horizons.join(', ')}\` 根 K 线（信号 bar \`i\` 收盘触发，\`i+1\` 开盘建仓，\`i+H\` 收盘平仓）`);
  lines.push(
    `- 样本切分：IS 前 \`${(payload.config.isRatio * 100).toFixed(0)}%\` / OOS 后 \`${((1 - payload.config.isRatio) * 100).toFixed(0)}%\`，去重最小间隔 \`max(3, floor(H/2))\` 根 K 线`,
  );
  lines.push(`- 交易成本：往返 \`${payload.config.costBpsRoundTrip} bps\`（双边各 \`${payload.config.costBpsRoundTrip / 2} bps\`）`);
  lines.push('');

  if (payload.missingPairs.length > 0) {
    lines.push('## 缺失数据集提醒');
    lines.push('');
    for (const m of payload.missingPairs) {
      lines.push(`- \`${m.symbol}-${m.interval}\`：${m.reason}`);
    }
    lines.push('');
  }

  lines.push('## 一、数据集与样本区间快照');
  lines.push('');
  lines.push('| 币种 | 周期 | 高周期 | K线数 | 特征bar数 | 起始时间 (UTC) | IS/OOS 切分点 (UTC) | 结束时间 (UTC) | 防未来函数审计 |');
  lines.push('| :--- | :--- | :--- | ---: | ---: | :--- | :--- | :--- | :--- |');
  for (const d of payload.datasets) {
    lines.push(
      `| ${d.symbol} | ${d.interval} | ${d.higherInterval} | ${d.candleCount} | ${d.featureCount} | ${d.startTimeIso.slice(0, 10)} | ${d.splitTimeIso.slice(0, 10)} | ${d.endTimeIso.slice(0, 10)} | ${d.repaintAuditPassed ? '通过' : '未通过'} |`,
    );
  }
  lines.push('');

  lines.push('## 二、OOS 净收益与胜率总榜（12-bar / 24-bar 全币种汇总）');
  lines.push('');
  for (const interval of loadedIntervals) {
    for (const h of rankHorizons) {
      const key = `${interval}::H${h}`;
      const rows = payload.diagnostics.rankingsByIntervalHorizon[key] ?? [];
      lines.push(`### ${interval} 周期 · 未来 ${h} 根 K 线（按 OOS 净均值降序）`);
      lines.push('');
      lines.push(
        '| 排名 | 因子 ID | 家族 | OOS 样本 | OOS 净胜率 | OOS 净均值 | t-stat | IS 样本胜率/净均值 | MAE_ATR (Med / P75 / P90) | MFE_ATR (Med) | MFE/MAE 比 |',
      );
      lines.push(
        '| ---: | :--- | :--- | ---: | ---: | ---: | ---: | :--- | :--- | ---: | ---: |',
      );
      for (const r of rows) {
        const isRow = payload.factors
          .find((f) => f.factorId === r.factorId)
          ?.byInterval[interval]?.pooledByHorizon[h]?.IS;
        const isSummary = isRow
          ? `${fmtPct(isRow.winRateNet8Pct)} / ${fmtSignedPct(isRow.meanNet8Pct)}`
          : '-';
        const maeTriplet = `${fmtNum(r.oosMaeAtrMedian)} / ${fmtNum(r.oosMaeAtrP75)} / ${fmtNum(r.oosMaeAtrP90)}`;
        lines.push(
          `| ${r.rank} | \`${r.factorId}\` | ${r.family} | ${r.oosCount} | ${fmtPct(r.oosWinRateNet8Pct)} | ${fmtSignedPct(r.oosMeanNet8Pct)} | ${fmtNum(r.oosTStatNet8)} | ${isSummary} | ${maeTriplet} | ${fmtNum(r.oosMfeAtrMedian)} | ${fmtNum(r.oosMfeToMaeRatio)} |`,
        );
      }
      lines.push('');
    }
  }

  lines.push('## 三、核心诊断透视');
  lines.push('');

  // 1. Timeframe Reversals
  lines.push('### 3.1 跨周期反转因子诊断（1h vs 4h）');
  lines.push('');
  if (payload.diagnostics.timeframeReversals.length === 0) {
    lines.push('- 当前仅加载了单一周期或有效配对不足，暂无跨周期对比结果。');
  } else {
    lines.push(
      '| 因子 ID | H | 周期 A OOS (样本/胜率/净均值) | 周期 B OOS (样本/胜率/净均值) | 净均值差 | 符号是否反转 |',
    );
    lines.push('| :--- | ---: | :--- | :--- | ---: | :--- |');
    for (const item of payload.diagnostics.timeframeReversals) {
      const aStr = `${item.intervalA}: ${item.oosCountA} / ${fmtPct(item.oosWinRateA)} / ${fmtSignedPct(item.oosMeanNet8A)}`;
      const bStr = `${item.intervalB}: ${item.oosCountB} / ${fmtPct(item.oosWinRateB)} / ${fmtSignedPct(item.oosMeanNet8B)}`;
      lines.push(
        `| \`${item.factorId}\` | ${item.horizon} | ${aStr} | ${bStr} | ${fmtPct(item.spreadPct, 2)} | ${item.isSignReversed ? '**反转**' : '同向'} |`,
      );
    }
  }
  lines.push('');

  // 2. Regime V2 Divergence + High-Vol R1 Check
  lines.push('### 3.2 Regime V2 条件切片与高波 R1 错杀检验（家族 D）');
  lines.push('');
  if (payload.diagnostics.regimeDivergences.length === 0) {
    lines.push('- 暂无满足最小样本阈值（>= 5）的多 Regime 切片对比。');
  } else {
    lines.push('#### 各因子在不同 Regime V2 下的极差对比（OOS）');
    lines.push('');
    lines.push(
      '| 因子 ID | 周期 | H | 最优 Regime V2 (样本/胜率/净均值) | 最差 Regime V2 (样本/胜率/净均值) | 净均值极差 | 是否正负切换 |',
    );
    lines.push('| :--- | :--- | ---: | :--- | :--- | ---: | :--- |');
    for (const d of payload.diagnostics.regimeDivergences) {
      const bestStr = `${d.bestRegimeV2}: ${d.bestOosCount} / ${fmtPct(d.bestOosWinRatePct)} / ${fmtSignedPct(d.bestOosMeanNet8Pct)}`;
      const worstStr = `${d.worstRegimeV2}: ${d.worstOosCount} / ${fmtPct(d.worstOosWinRatePct)} / ${fmtSignedPct(d.worstOosMeanNet8Pct)}`;
      lines.push(
        `| \`${d.factorId}\` | ${d.interval} | ${d.horizon} | ${bestStr} | ${worstStr} | ${fmtPct(d.spreadPct, 2)} | ${d.flipsSignAcrossRegimes ? '**判若两人**' : '同向'} |`,
      );
    }
    lines.push('');
  }

  lines.push('#### 关键 6 信号在 Regime V2 五态与高波 `R1_IMPULSE_TREND (volPct252 >= 90)` 下的详细表现（H=12 / H=24）');
  lines.push('');
  for (const h of rankHorizons) {
    for (const interval of loadedIntervals) {
      const slices = payload.regimeSlices.filter(
        (s) => s.interval === interval && s.horizon === h,
      );
      if (slices.length === 0) continue;
      lines.push(`##### ${interval} · H=${h}（OOS 净胜率 / 净均值 / 样本数 / MAE_ATR_Med）`);
      lines.push('');
      lines.push(
        '| 因子 ID | R1_IMPULSE | R2_SQUEEZE | R3_WIDE_CHOP | R4_PULLBACK | R5_CLIMAX | R1且vol>=90 | R1高波被orig_volatile误杀 |',
      );
      lines.push('| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |');
      for (const s of slices) {
        const cell = (b: BucketMetrics) =>
          b.count === 0
            ? '-'
            : `${fmtPct(b.winRateNet8Pct, 0)} / ${fmtSignedPct(b.meanNet8Pct)} (n=${b.count}, mae=${fmtNum(b.maeAtr.median)})`;
        lines.push(
          `| \`${s.factorId}\` | ${cell(s.byRegimeV2.R1_IMPULSE_TREND.OOS)} | ${cell(s.byRegimeV2.R2_SQUEEZE_COMPRESSION.OOS)} | ${cell(s.byRegimeV2.R3_WIDE_CHOP.OOS)} | ${cell(s.byRegimeV2.R4_STRUCTURAL_PULLBACK.OOS)} | ${cell(s.byRegimeV2.R5_CLIMAX_SHOCK.OOS)} | ${cell(s.r1HighVolPct90.OOS)} | ${cell(s.r1HighVolKilledByOrigVolatile.OOS)} |`,
        );
      }
      lines.push('');
    }
  }

  // Also show origRegime comparison for H=12 / H=24
  lines.push('#### 关键 6 信号在原看板 `origRegime` 下的 OOS 表现对照');
  lines.push('');
  for (const h of rankHorizons) {
    for (const interval of loadedIntervals) {
      const slices = payload.regimeSlices.filter(
        (s) => s.interval === interval && s.horizon === h,
      );
      if (slices.length === 0) continue;
      lines.push(`##### ${interval} · H=${h}（origRegime OOS）`);
      lines.push('');
      lines.push('| 因子 ID | trend | range | transition | volatile | insufficient |');
      lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |');
      for (const s of slices) {
        const cell = (b: BucketMetrics) =>
          b.count === 0
            ? '-'
            : `${fmtPct(b.winRateNet8Pct, 0)} / ${fmtSignedPct(b.meanNet8Pct)} (n=${b.count})`;
        lines.push(
          `| \`${s.factorId}\` | ${cell(s.byOrigRegime.trend.OOS)} | ${cell(s.byOrigRegime.range.OOS)} | ${cell(s.byOrigRegime.transition.OOS)} | ${cell(s.byOrigRegime.volatile.OOS)} | ${cell(s.byOrigRegime.insufficient.OOS)} |`,
        );
      }
      lines.push('');
    }
  }

  // 3. Cross-Symbol Divergence
  lines.push('### 3.3 跨币种表现差异诊断（BTC / ETH / SOL）');
  lines.push('');
  if (payload.diagnostics.symbolDivergences.length === 0) {
    lines.push('- 暂无多币种可比样本。');
  } else {
    const symHeaders = loadedSymbols.join(' | ');
    const symAlign = loadedSymbols.map(() => ':---').join(' | ');
    lines.push(`| 因子 ID | 周期 | H | ${symHeaders} | 跨币种净均值极差 | 方向分化 |`);
    lines.push(`| :--- | :--- | ---: | ${symAlign} | ---: | :--- |`);
    for (const item of payload.diagnostics.symbolDivergences) {
      const symCells = loadedSymbols
        .map((sym) => {
          const found = item.perSymbol.find((p) => p.symbol === sym);
          if (!found || found.oosCount === 0) return '-';
          return `${fmtPct(found.oosWinRateNet8Pct, 0)} / ${fmtSignedPct(found.oosMeanNet8Pct)} (n=${found.oosCount})`;
        })
        .join(' | ');
      lines.push(
        `| \`${item.factorId}\` | ${item.interval} | ${item.horizon} | ${symCells} | ${fmtPct(item.spreadPct, 2)} | ${item.hasSignReversal ? '**迥异(正负分化)**' : '一致'} |`,
      );
    }
  }
  lines.push('');

  // 4. Physical Stop-Loss Floor (MAE_ATR & MFE_ATR across all horizons)
  lines.push('## 四、止损物理底线与盈亏空间分布（全样本 & OOS `MAE_ATR` / `MFE_ATR`）');
  lines.push('');
  for (const interval of loadedIntervals) {
    lines.push(`### ${interval} 周期 MAE_ATR 与 MFE_ATR 分布（全周期 H=${payload.config.horizons.join('/')}）`);
    lines.push('');
    lines.push(
      '| 因子 ID | H | OOS 样本 | OOS MAE_ATR (Med / P75 / P90) | OOS MFE_ATR (Med / P75 / P90) | ALL MAE_ATR (Med / P75 / P90) | ALL MFE_ATR (Med / P75) |',
    );
    lines.push('| :--- | ---: | ---: | :--- | :--- | :--- | :--- |');
    for (const fr of payload.factors) {
      for (const h of payload.config.horizons) {
        const splitStats = fr.byInterval[interval]?.pooledByHorizon[h];
        if (!splitStats || splitStats.ALL.count === 0) continue;
        const oos = splitStats.OOS;
        const all = splitStats.ALL;
        const oosMae = `${fmtNum(oos.maeAtr.median)} / ${fmtNum(oos.maeAtr.p75)} / ${fmtNum(oos.maeAtr.p90)}`;
        const oosMfe = `${fmtNum(oos.mfeAtr.median)} / ${fmtNum(oos.mfeAtr.p75)} / ${fmtNum(oos.mfeAtr.p90)}`;
        const allMae = `${fmtNum(all.maeAtr.median)} / ${fmtNum(all.maeAtr.p75)} / ${fmtNum(all.maeAtr.p90)}`;
        const allMfe = `${fmtNum(all.mfeAtr.median)} / ${fmtNum(all.mfeAtr.p75)}`;
        lines.push(
          `| \`${fr.factorId}\` | ${h} | ${oos.count} | ${oosMae} | ${oosMfe} | ${allMae} | ${allMfe} |`,
        );
      }
    }
    lines.push('');
  }

  // 5. Calendar Year Stability
  lines.push('## 五、分自然年净收益与胜率轨迹（2022–2026）');
  lines.push('');
  const allYears = new Set<number>();
  for (const fr of payload.factors) {
    for (const interval of loadedIntervals) {
      for (const h of rankHorizons) {
        for (const y of fr.byInterval[interval]?.yearlyByHorizon[h] ?? []) {
          allYears.add(y.year);
        }
      }
    }
  }
  const sortedYears = [...allYears].sort((a, b) => a - b);
  if (sortedYears.length > 0) {
    for (const interval of loadedIntervals) {
      for (const h of rankHorizons) {
        lines.push(`### ${interval} · H=${h} 分自然年表现（样本/净胜率/净均值）`);
        lines.push('');
        lines.push(`| 因子 ID | ${sortedYears.join(' | ')} |`);
        lines.push(`| :--- | ${sortedYears.map(() => ':---').join(' | ')} |`);
        for (const fr of payload.factors) {
          const yList = fr.byInterval[interval]?.yearlyByHorizon[h] ?? [];
          const yCells = sortedYears
            .map((yr) => {
              const found = yList.find((item) => item.year === yr);
              if (!found || found.stats.count === 0) return '-';
              return `${found.stats.count} / ${fmtPct(found.stats.winRateNet8Pct, 0)} / ${fmtSignedPct(found.stats.meanNet8Pct)}`;
            })
            .join(' | ');
          lines.push(`| \`${fr.factorId}\` | ${yCells} |`);
        }
        lines.push('');
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

main().catch((err) => {
  console.error('[FATAL]', err instanceof Error ? err.stack ?? err.message : err);
  process.exit(1);
});
