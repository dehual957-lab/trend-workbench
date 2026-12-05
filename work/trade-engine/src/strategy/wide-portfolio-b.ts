/**
 * 宽池 PORT_B / TSMOM_ENSEMBLE 纯函数核。
 *
 * 该模块不读写数据库、不访问网络，指标口径对齐 wide_research Python 脚本：
 * - pandas pct_change(fill_method=None)
 * - rolling(...).std(ddof=1)
 * - ewm(span=s, adjust=False)
 * - rolling(max/min, min_periods=max(b//2, 6))
 * - numpy.nanquantile(method="linear")
 */

export interface WidePortfolioParams {
  topN: number;
  minDailyQuoteVolUsd: number;
  minAgeBars: number;
  legAWeight: number;
  legBWeight: number;
  legAMaxPositions: number;
  legAMaxGross: number;
  legAMaxNet: number;
  legAEntryThreshold: number;
  legAExitThreshold: number;
  legAExcludeVolTopPct: number;
  legBKPerSide: number;
  legBBufferRank: number;
  legBMaxGross: number;
  legBExcludeVolTopPct: number;
  rebalanceHoursA: number;
  rebalanceHoursB: number;
}

export const DEFAULT_WIDE_PORTFOLIO_PARAMS: WidePortfolioParams = {
  topN: 120,
  minDailyQuoteVolUsd: 10_000_000,
  minAgeBars: 360,
  legAWeight: 0.65,
  legBWeight: 0.35,
  legAMaxPositions: 15,
  legAMaxGross: 0.9,
  legAMaxNet: 0.45,
  legAEntryThreshold: 0.6,
  legAExitThreshold: 0.1,
  legAExcludeVolTopPct: 0.05,
  legBKPerSide: 5,
  legBBufferRank: 15,
  legBMaxGross: 0.8,
  legBExcludeVolTopPct: 0.1,
  rebalanceHoursA: 12,
  rebalanceHoursB: 48,
};

export type NumberSeries = readonly (number | null | undefined)[];
export type BooleanSeries = readonly boolean[];

export interface WidePortfolioSeries {
  close: Readonly<Record<string, NumberSeries>>;
  high: Readonly<Record<string, NumberSeries>>;
  low: Readonly<Record<string, NumberSeries>>;
  qv30d: Readonly<Record<string, NumberSeries>>;
  isLast?: Readonly<Record<string, BooleanSeries>>;
  ageBars?: Readonly<Record<string, NumberSeries>>;
  volRank?: Readonly<Record<string, NumberSeries>>;
}

export interface WidePortfolioStepInput {
  symbols: readonly string[];
  barIndex: number;
  series?: WidePortfolioSeries;
  close?: Readonly<Record<string, NumberSeries>>;
  high?: Readonly<Record<string, NumberSeries>>;
  low?: Readonly<Record<string, NumberSeries>>;
  qv30d?: Readonly<Record<string, NumberSeries>>;
  isLast?: Readonly<Record<string, BooleanSeries>>;
  ageBars?: Readonly<Record<string, NumberSeries>>;
  volRank?: Readonly<Record<string, NumberSeries>>;
  previousLegAWeights?: Readonly<Record<string, number>>;
  previousLegBWeights?: Readonly<Record<string, number>>;
  rebalanceLegA?: boolean;
  rebalanceLegB?: boolean;
  params?: Partial<WidePortfolioParams>;
}

export interface WidePortfolioStepResult {
  legAWeights: Record<string, number>;
  legBWeights: Record<string, number>;
  combinedWeights: Record<string, number>;
  rebalanceLegA: boolean;
  rebalanceLegB: boolean;
  eligibleCountA: number;
  eligibleCountB: number;
  /** 本轮决策依据逐币明细；非 LegA 调仓轮为空数组。 */
  signalSnapshot: WideSignalSnapshotRow[];
}

/** 决策原因：区分「信号不够」「信号够但被槽位挤掉」「被波动率剔除」。 */
export type WideSignalReason =
  | 'no_score'
  | 'not_eligible'
  | 'vol_excluded'
  | 'held'
  | 'held_slot_limit'
  | 'flip'
  | 'exit_decay'
  | 'entry'
  | 'entry_slot_limit'
  | 'below_threshold';

export interface WideSignalSnapshotRow {
  symbol: string;
  score: number | null;
  tstat: number | null;
  emaCross: number | null;
  donchPos: number | null;
  /** 决策方向：+1 多 / -1 空 / 0 无方向。 */
  side: 1 | -1 | 0;
  /** 通过基础资格（成交量/上市时长/排名）。 */
  eligible: boolean;
  /** 最终目标组合是否包含它。 */
  selected: boolean;
  /**
   * 策略原始目标权重，**未经** volScale、总敞口缩放与退市剔除。
   * 想知道实际下单量请看 position_events / execution_orders；这里回答的是「策略想要多少」。
   */
  weight: number;
  reason: WideSignalReason;
}

export interface CurrentNetPosition {
  symbol: string;
  qty: number;
}

export type NetRebalanceAction = 'OPEN' | 'ADD' | 'TRIM' | 'CLOSE' | 'FLIP';

export interface NetRebalanceDelta {
  symbol: string;
  currentQty: number;
  targetQty: number;
  deltaQty: number;
  deltaNotionalUsd: number;
  targetNotionalUsd: number;
  side: 'BUY' | 'SELL';
  reduceOnly: boolean;
  action: NetRebalanceAction;
}

interface DerivedSymbolSeries {
  close: number[];
  high: number[];
  low: number[];
  qv30d: number[];
  isLast: boolean[];
  ageBars: number[] | null;
  volRank: number[] | null;
  ret: number[];
  vol7: number[];
  vol14: number[];
  vol30: number[];
  momentum30: number[];
  tstat: number[];
  emaCross: number[];
  donchPos: number[];
}

interface Candidate {
  symbol: string;
  score: number;
  side: 1 | -1;
}

const EPSILON = 1e-12;
const VOL_FLOOR = 0.008;
const BARS_PER_YEAR = 6 * 365;

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clip(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

function pctChange(series: readonly number[]): number[] {
  const out = new Array<number>(series.length).fill(Number.NaN);
  for (let i = 1; i < series.length; i += 1) {
    const prev = series[i - 1]!;
    const curr = series[i]!;
    if (Number.isFinite(prev) && Number.isFinite(curr) && Math.abs(prev) > EPSILON) {
      out[i] = curr / prev - 1;
    }
  }
  return out;
}

function rollingStd(series: readonly number[], window: number, minPeriods: number): number[] {
  const out = new Array<number>(series.length).fill(Number.NaN);
  for (let i = 0; i < series.length; i += 1) {
    const start = Math.max(0, i - window + 1);
    const values: number[] = [];
    for (let j = start; j <= i; j += 1) {
      const value = finite(series[j]);
      if (value !== null) values.push(value);
    }
    if (values.length < minPeriods || values.length < 2) continue;
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance =
      values.reduce((sum, value) => sum + (value - mean) * (value - mean), 0) /
      (values.length - 1);
    out[i] = Math.sqrt(variance);
  }
  return out;
}

function rollingExtreme(
  series: readonly number[],
  window: number,
  minPeriods: number,
  mode: 'max' | 'min',
): number[] {
  const out = new Array<number>(series.length).fill(Number.NaN);
  for (let i = 0; i < series.length; i += 1) {
    const start = Math.max(0, i - window + 1);
    let value: number | null = null;
    let count = 0;
    for (let j = start; j <= i; j += 1) {
      const current = finite(series[j]);
      if (current === null) continue;
      count += 1;
      if (value === null) value = current;
      else value = mode === 'max' ? Math.max(value, current) : Math.min(value, current);
    }
    if (count >= minPeriods && value !== null) out[i] = value;
  }
  return out;
}

function ewmAdjustFalse(series: readonly number[], span: number): number[] {
  const alpha = 2 / (span + 1);
  const out = new Array<number>(series.length).fill(Number.NaN);
  let prev: number | null = null;
  for (let i = 0; i < series.length; i += 1) {
    const current = finite(series[i]);
    if (current === null) {
      out[i] = prev ?? Number.NaN;
      continue;
    }
    prev = prev === null ? current : prev + alpha * (current - prev);
    out[i] = prev;
  }
  return out;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function linearQuantile(values: readonly number[], q: number): number {
  const finiteValues = values.filter((value): value is number => Number.isFinite(value)).sort((a, b) => a - b);
  if (finiteValues.length === 0) return Number.NaN;
  const boundedQ = clip(q, 0, 1);
  const position = (finiteValues.length - 1) * boundedQ;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return finiteValues[lower]!;
  const weight = position - lower;
  return finiteValues[lower]! * (1 - weight) + finiteValues[upper]! * weight;
}

function populationStd(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - mean) * (value - mean), 0) / values.length;
  return Math.sqrt(variance);
}

function zScoreCrossSection(values: readonly number[], mask: readonly boolean[]): number[] {
  const selected = values
    .map((value, index) => (mask[index] && Number.isFinite(value) ? value : Number.NaN))
    .filter((value): value is number => Number.isFinite(value));
  if (selected.length === 0) return new Array<number>(values.length).fill(Number.NaN);

  const med = median(selected);
  const mad = median(selected.map((value) => Math.abs(value - med)));
  const scale = mad > EPSILON ? mad * 1.4826 : populationStd(selected);
  if (!(scale > EPSILON)) return new Array<number>(values.length).fill(Number.NaN);
  return values.map((value, index) =>
    mask[index] && Number.isFinite(value) ? clip((value - med) / scale, -3, 3) : Number.NaN,
  );
}

function asNumberSeries(series: NumberSeries | undefined, length: number): number[] {
  const out = new Array<number>(length).fill(Number.NaN);
  if (!series) return out;
  for (let i = 0; i < length; i += 1) {
    const value = finite(series[i]);
    if (value !== null) out[i] = value;
  }
  return out;
}

function asBooleanSeries(series: BooleanSeries | undefined, length: number): boolean[] {
  const out = new Array<boolean>(length).fill(false);
  if (!series) return out;
  for (let i = 0; i < length; i += 1) out[i] = series[i] === true;
  return out;
}

function resolveSeries(input: WidePortfolioStepInput): WidePortfolioSeries {
  const series = input.series ?? {
    close: input.close,
    high: input.high,
    low: input.low,
    qv30d: input.qv30d,
    isLast: input.isLast,
    ageBars: input.ageBars,
    volRank: input.volRank,
  };
  if (!series.close || !series.high || !series.low || !series.qv30d) {
    throw new Error('computeWidePortfolioStep 需要 close/high/low/qv30d 序列');
  }
  return {
    close: series.close,
    high: series.high,
    low: series.low,
    qv30d: series.qv30d,
    isLast: series.isLast,
    ageBars: series.ageBars,
    volRank: series.volRank,
  };
}

function seriesLength(series: WidePortfolioSeries): number {
  let length = 0;
  for (const symbol of Object.keys(series.close)) {
    length = Math.max(length, series.close[symbol]?.length ?? 0);
  }
  return length;
}

function deriveSymbolSeries(
  symbol: string,
  series: WidePortfolioSeries,
  length: number,
): DerivedSymbolSeries {
  const close = asNumberSeries(series.close[symbol], length);
  const high = asNumberSeries(series.high[symbol], length);
  const low = asNumberSeries(series.low[symbol], length);
  const qv30d = asNumberSeries(series.qv30d[symbol], length);
  const isLast = asBooleanSeries(series.isLast?.[symbol], length);
  const ageRaw = series.ageBars?.[symbol] ? asNumberSeries(series.ageBars[symbol], length) : null;
  const volRankRaw = series.volRank?.[symbol] ? asNumberSeries(series.volRank[symbol], length) : null;
  const ret = pctChange(close);
  const vol7 = rollingStd(ret, 42, 24);
  const vol14 = rollingStd(ret, 84, 42);
  const vol30 = rollingStd(ret, 180, 60);
  const logClose = close.map((value) => (value > 0 ? Math.log(value) : Number.NaN));
  const momentum30 = new Array<number>(length).fill(Number.NaN);
  const tstat = new Array<number>(length).fill(0);
  const emaCross = new Array<number>(length).fill(0);
  const donchPos = new Array<number>(length).fill(0);
  const tstatValid = new Array<boolean>(length).fill(true);
  const emaValid = new Array<boolean>(length).fill(true);
  const donchValid = new Array<boolean>(length).fill(true);

  for (let i = 0; i < length; i += 1) {
    const prev30 = i >= 180 ? logClose[i - 180]! : Number.NaN;
    if (Number.isFinite(logClose[i]!) && Number.isFinite(prev30) && Number.isFinite(vol30[i]!)) {
      momentum30[i] = (logClose[i]! - prev30) / (vol30[i]! * Math.sqrt(180) + 1e-9);
    }
  }

  for (const days of [7, 14, 30]) {
    const bars = days * 6;
    const hi = rollingExtreme(high, bars, Math.max(Math.floor(bars / 2), 6), 'max');
    const lo = rollingExtreme(low, bars, Math.max(Math.floor(bars / 2), 6), 'min');
    const emaFast = ewmAdjustFalse(close, Math.max(days * 2, 6));
    const emaSlow = ewmAdjustFalse(close, days * 6);

    for (let i = 0; i < length; i += 1) {
      const vol = vol14[i]!;
      const logNow = logClose[i]!;
      const logPrev = i >= bars ? logClose[i - bars]! : Number.NaN;
      if (Number.isFinite(logNow) && Number.isFinite(logPrev) && Number.isFinite(vol)) {
        tstat[i] += clip((logNow - logPrev) / (vol * Math.sqrt(bars) + 1e-9), -3, 3) / 3;
      } else tstatValid[i] = false;

      if (Number.isFinite(emaFast[i]!) && Number.isFinite(emaSlow[i]!) && Number.isFinite(vol)) {
        const diff = (emaFast[i]! / emaSlow[i]! - 1) / (vol * Math.sqrt(bars) * 0.5 + 1e-9);
        emaCross[i] += clip(diff, -3, 3) / 3;
      } else emaValid[i] = false;

      if (Number.isFinite(high[i]!) && Number.isFinite(low[i]!) && Number.isFinite(hi[i]!) && Number.isFinite(lo[i]!)) {
        const position = (2 * (close[i]! - lo[i]!) / (hi[i]! - lo[i]! + 1e-12)) - 1;
        donchPos[i] += (position * 1.5) / 3;
      } else donchValid[i] = false;
    }
  }

  for (let i = 0; i < length; i += 1) {
    if (!tstatValid[i]) tstat[i] = Number.NaN;
    if (!emaValid[i]) emaCross[i] = Number.NaN;
    if (!donchValid[i]) donchPos[i] = Number.NaN;
  }

  return {
    close,
    high,
    low,
    qv30d,
    isLast,
    ageBars: ageRaw,
    volRank: volRankRaw,
    ret,
    vol7,
    vol14,
    vol30,
    momentum30,
    tstat,
    emaCross,
    donchPos,
  };
}

function activeAt(close: readonly number[], index: number): boolean {
  if (!Number.isFinite(close[index]!)) return false;
  let count = 0;
  for (let i = Math.max(0, index - 5); i <= index; i += 1) {
    if (Number.isFinite(close[i]!)) count += 1;
  }
  return count >= 5;
}

function inferredAge(close: readonly number[], index: number): number {
  let age = 0;
  for (let i = 0; i <= index; i += 1) {
    if (Number.isFinite(close[i]!)) age += 1;
  }
  return age;
}

function derivedVolumeRanks(
  symbols: readonly string[],
  derived: ReadonlyMap<string, DerivedSymbolSeries>,
  index: number,
  minAgeBars: number,
): Map<string, number> {
  const candidates = symbols
    .map((symbol) => {
      const item = derived.get(symbol)!;
      const age = item.ageBars ? item.ageBars[index]! : inferredAge(item.close, index);
      const qv = finite(item.qv30d[index]);
      return {
        symbol,
        qv,
        eligible:
          Number.isFinite(age) &&
          age >= minAgeBars &&
          activeAt(item.close, index) &&
          !item.isLast[index] &&
          qv !== null &&
          qv >= 2_000_000,
      };
    })
    .filter((item): item is { symbol: string; qv: number; eligible: boolean } => item.eligible)
    .sort((a, b) => b.qv - a.qv || a.symbol.localeCompare(b.symbol));

  const ranks = new Map<string, number>();
  candidates.forEach((item, indexInCandidates) => ranks.set(item.symbol, indexInCandidates + 1));
  return ranks;
}

function eligibilityAt(
  symbols: readonly string[],
  derived: ReadonlyMap<string, DerivedSymbolSeries>,
  index: number,
  params: WidePortfolioParams,
  volumeRanks: ReadonlyMap<string, number>,
): boolean[] {
  return symbols.map((symbol) => {
    const item = derived.get(symbol)!;
    const age = item.ageBars ? item.ageBars[index]! : inferredAge(item.close, index);
    const rank = item.volRank ? item.volRank[index]! : (volumeRanks.get(symbol) ?? Number.POSITIVE_INFINITY);
    return (
      rank <= params.topN &&
      Number.isFinite(item.qv30d[index]!) &&
      item.qv30d[index]! >= params.minDailyQuoteVolUsd &&
      Number.isFinite(age) &&
      age >= params.minAgeBars &&
      activeAt(item.close, index) &&
      !item.isLast[index] &&
      Number.isFinite(item.close[index]!) &&
      Number.isFinite(item.vol14[index]!)
    );
  });
}

function applyVolatilityExclusion(
  symbols: readonly string[],
  derived: ReadonlyMap<string, DerivedSymbolSeries>,
  index: number,
  eligibility: readonly boolean[],
  percentileExclusion: number,
): boolean[] {
  if (percentileExclusion <= 0) return [...eligibility];
  const values = symbols
    .map((symbol, symbolIndex) => (eligibility[symbolIndex] ? finite(derived.get(symbol)!.vol7[index]) : null))
    .filter((value): value is number => value !== null);
  const cutoff = linearQuantile(values, 1 - percentileExclusion);
  if (!Number.isFinite(cutoff)) return new Array<boolean>(symbols.length).fill(false);
  return symbols.map((symbol, symbolIndex) => {
    const vol = derived.get(symbol)!.vol7[index]!;
    return eligibility[symbolIndex] === true && Number.isFinite(vol) && vol <= cutoff;
  });
}

function chooseLegA(
  symbols: readonly string[],
  derived: ReadonlyMap<string, DerivedSymbolSeries>,
  index: number,
  eligibility: readonly boolean[],
  previousWeights: Readonly<Record<string, number>>,
  params: WidePortfolioParams,
): { weights: Record<string, number>; count: number } {
  const signal = new Map<string, number>();
  for (const symbol of symbols) {
    const item = derived.get(symbol)!;
    signal.set(symbol, (item.tstat[index]! + item.emaCross[index]! + item.donchPos[index]!) / 3);
  }

  const previousSides = new Map<string, 1 | -1>();
  for (const [symbol, weight] of Object.entries(previousWeights)) {
    if (Math.abs(weight) > EPSILON) previousSides.set(symbol, weight > 0 ? 1 : -1);
  }

  const chosen: Array<Candidate & { priority: number }> = [];
  const kept = new Set<string>();
  for (const [symbol, side] of previousSides) {
    const symbolIndex = symbols.indexOf(symbol);
    const score = signal.get(symbol);
    if (
      symbolIndex >= 0 &&
      eligibility[symbolIndex] &&
      score !== undefined &&
      Number.isFinite(score) &&
      side * score >= params.legAExitThreshold
    ) {
      chosen.push({ symbol, score, side, priority: -Math.abs(score) - 10 });
      kept.add(symbol);
    }
  }

  for (const symbol of symbols) {
    const symbolIndex = symbols.indexOf(symbol);
    if (!eligibility[symbolIndex] || kept.has(symbol)) continue;
    const score = signal.get(symbol);
    if (score === undefined || !Number.isFinite(score)) continue;
    if (score >= params.legAEntryThreshold) chosen.push({ symbol, score, side: 1, priority: -score });
    else if (score <= -params.legAEntryThreshold) chosen.push({ symbol, score, side: -1, priority: score });
  }

  chosen.sort((a, b) => a.priority - b.priority || a.symbol.localeCompare(b.symbol));
  const selected = chosen.slice(0, params.legAMaxPositions);
  if (selected.length === 0) return { weights: {}, count: 0 };

  const raw = selected.map((item) => {
    const vol = derived.get(item.symbol)!.vol14[index]!;
    return { ...item, inverseVol: 1 / Math.max(vol, VOL_FLOOR) };
  });
  const inverseVolTotal = raw.reduce((sum, item) => sum + item.inverseVol, 0);
  const slotScale = Math.min(
    params.legAMaxGross,
    (params.legAMaxGross * raw.length) / Math.max(params.legAMaxPositions * 0.5, 1),
  );
  const perSlotCap = params.legAMaxGross / Math.max(Math.min(params.legAMaxPositions, 12), 6);
  const normalized = raw.map((item) => ({
    symbol: item.symbol,
    side: item.side,
    weight: Math.min((slotScale * item.inverseVol) / inverseVolTotal, perSlotCap),
  }));

  let longSum = normalized.reduce((sum, item) => sum + (item.side === 1 ? item.weight : 0), 0);
  let shortSum = normalized.reduce((sum, item) => sum + (item.side === -1 ? item.weight : 0), 0);
  if (longSum - shortSum > params.legAMaxNet && longSum > 1e-6) {
    const factor = (shortSum + params.legAMaxNet) / longSum;
    for (const item of normalized) if (item.side === 1) item.weight *= factor;
    longSum *= factor;
  } else if (shortSum - longSum > params.legAMaxNet && shortSum > 1e-6) {
    const factor = (longSum + params.legAMaxNet) / shortSum;
    for (const item of normalized) if (item.side === -1) item.weight *= factor;
    shortSum *= factor;
  }

  const weights: Record<string, number> = {};
  for (const item of normalized) weights[item.symbol] = item.side * item.weight;
  return { weights, count: selected.length };
}

function chooseLegB(
  symbols: readonly string[],
  derived: ReadonlyMap<string, DerivedSymbolSeries>,
  index: number,
  eligibility: readonly boolean[],
  previousWeights: Readonly<Record<string, number>>,
  params: WidePortfolioParams,
): { weights: Record<string, number>; count: number } {
  const values = symbols.map((symbol) => derived.get(symbol)!.momentum30[index]!);
  const scores = zScoreCrossSection(values, eligibility);
  const validIndexes = scores
    .map((score, symbolIndex) => ({ score, symbolIndex }))
    .filter((item) => eligibility[item.symbolIndex] && Number.isFinite(item.score));
  if (validIndexes.length < params.legBKPerSide * 2 + 6) {
    return { weights: { ...previousWeights }, count: validIndexes.length };
  }

  validIndexes.sort(
    (a, b) => b.score - a.score || symbols[a.symbolIndex]!.localeCompare(symbols[b.symbolIndex]!),
  );
  const order = validIndexes.map((item) => item.symbolIndex);
  const longRank = new Map<number, number>();
  const shortRank = new Map<number, number>();
  order.forEach((symbolIndex, rankIndex) => {
    longRank.set(symbolIndex, rankIndex + 1);
    shortRank.set(symbolIndex, order.length - rankIndex);
  });

  const previousSides = new Map<number, 1 | -1>();
  for (const [symbol, weight] of Object.entries(previousWeights)) {
    const symbolIndex = symbols.indexOf(symbol);
    if (symbolIndex >= 0 && Math.abs(weight) > EPSILON) previousSides.set(symbolIndex, weight > 0 ? 1 : -1);
  }

  const keptLong = [...previousSides.entries()]
    .filter(([symbolIndex, side]) => side === 1 && (longRank.get(symbolIndex) ?? Number.POSITIVE_INFINITY) <= params.legBBufferRank)
    .sort((a, b) => (longRank.get(a[0]) ?? 9999) - (longRank.get(b[0]) ?? 9999))
    .slice(0, params.legBKPerSide)
    .map(([symbolIndex]) => symbolIndex);
  const targetLong = [...keptLong];
  for (const symbolIndex of order) {
    if (targetLong.length >= params.legBKPerSide) break;
    if (!targetLong.includes(symbolIndex)) targetLong.push(symbolIndex);
  }

  const keptShort = [...previousSides.entries()]
    .filter(
      ([symbolIndex, side]) =>
        side === -1 &&
        (shortRank.get(symbolIndex) ?? Number.POSITIVE_INFINITY) <= params.legBBufferRank &&
        !targetLong.includes(symbolIndex),
    )
    .sort((a, b) => (shortRank.get(a[0]) ?? 9999) - (shortRank.get(b[0]) ?? 9999))
    .slice(0, params.legBKPerSide)
    .map(([symbolIndex]) => symbolIndex);
  const targetShort = [...keptShort];
  for (let i = order.length - 1; i >= 0; i -= 1) {
    if (targetShort.length >= params.legBKPerSide) break;
    const symbolIndex = order[i]!;
    if (!targetShort.includes(symbolIndex) && !targetLong.includes(symbolIndex)) targetShort.push(symbolIndex);
  }

  function inverseVolWeights(indexes: readonly number[]): Array<{ symbolIndex: number; weight: number }> {
    if (indexes.length === 0) return [];
    const raw = indexes.map((symbolIndex) => {
      const vol = derived.get(symbols[symbolIndex]!)!.vol14[index]!;
      return { symbolIndex, inverseVol: 1 / Math.max(vol, VOL_FLOOR) };
    });
    const total = raw.reduce((sum, item) => sum + item.inverseVol, 0);
    return raw.map((item) => ({ symbolIndex: item.symbolIndex, weight: item.inverseVol / total }));
  }

  const weights: Record<string, number> = {};
  for (const item of inverseVolWeights(targetLong)) {
    weights[symbols[item.symbolIndex]!] = params.legBMaxGross * 0.5 * item.weight;
  }
  for (const item of inverseVolWeights(targetShort)) {
    weights[symbols[item.symbolIndex]!] = -params.legBMaxGross * 0.5 * item.weight;
  }
  return { weights, count: targetLong.length + targetShort.length };
}

function combineWeights(
  legAWeights: Readonly<Record<string, number>>,
  legBWeights: Readonly<Record<string, number>>,
  legAWeight: number,
  legBWeight: number,
): Record<string, number> {
  const out: Record<string, number> = {};
  const symbols = [...new Set([...Object.keys(legAWeights), ...Object.keys(legBWeights)])].sort();
  for (const symbol of symbols) {
    const weight = legAWeight * (legAWeights[symbol] ?? 0) + legBWeight * (legBWeights[symbol] ?? 0);
    if (Math.abs(weight) > 1e-15) out[symbol] = weight;
  }
  return out;
}

/**
 * 把本轮决策依据展开成逐币明细，供落库审计。
 *
 * side 与 selected 刻意分开：
 *   - side=0, selected=false            → 信号没到位（below_threshold）
 *   - side=±1, selected=false, slot_limit → 信号够，但被 16 槽挤掉
 *   - side=±1, selected=true            → 真正进了目标组合
 * 三者混在一起就无法解释「为什么池子里有它却没开」。
 */
function buildSignalSnapshot(
  symbols: readonly string[],
  derived: ReadonlyMap<string, DerivedSymbolSeries>,
  index: number,
  baseEligibility: readonly boolean[],
  eligibilityA: readonly boolean[],
  previousWeights: Readonly<Record<string, number>>,
  legAWeights: Readonly<Record<string, number>>,
  params: WidePortfolioParams,
): WideSignalSnapshotRow[] {
  const rows: WideSignalSnapshotRow[] = [];
  for (let i = 0; i < symbols.length; i += 1) {
    const symbol = symbols[i]!;
    const item = derived.get(symbol)!;
    const tstat = finite(item.tstat[index]!);
    const emaCross = finite(item.emaCross[index]!);
    const donchPos = finite(item.donchPos[index]!);
    const score = tstat !== null && emaCross !== null && donchPos !== null ? (tstat + emaCross + donchPos) / 3 : null;

    const weight = finite(legAWeights[symbol]) ?? 0;
    const selected = Math.abs(weight) > EPSILON;
    const prevWeight = finite(previousWeights[symbol]) ?? 0;
    const prevSide: 1 | -1 | 0 = Math.abs(prevWeight) > EPSILON ? (prevWeight > 0 ? 1 : -1) : 0;

    let side: 1 | -1 | 0 = 0;
    if (score !== null) {
      if (selected) side = weight > 0 ? 1 : -1;
      else if (score >= params.legAEntryThreshold) side = 1;
      else if (score <= -params.legAEntryThreshold) side = -1;
    }

    let reason: WideSignalReason;
    if (score === null) {
      reason = 'no_score';
    } else if (baseEligibility[i] !== true) {
      reason = 'not_eligible';
    } else if (eligibilityA[i] !== true) {
      reason = 'vol_excluded';
    } else if (prevSide !== 0 && prevSide * score >= params.legAExitThreshold) {
      reason = selected ? 'held' : 'held_slot_limit';
    } else if (prevSide !== 0 && side !== 0 && side !== prevSide) {
      reason = 'flip';
    } else if (prevSide !== 0) {
      reason = 'exit_decay';
    } else if (Math.abs(score) >= params.legAEntryThreshold) {
      reason = selected ? 'entry' : 'entry_slot_limit';
    } else {
      reason = 'below_threshold';
    }

    rows.push({
      symbol,
      score,
      tstat,
      emaCross,
      donchPos,
      side,
      eligible: eligibilityA[i] === true,
      selected,
      weight,
      reason,
    });
  }
  return rows;
}

export function computeWidePortfolioStep(input: WidePortfolioStepInput): WidePortfolioStepResult {
  const params: WidePortfolioParams = { ...DEFAULT_WIDE_PORTFOLIO_PARAMS, ...input.params };
  const series = resolveSeries(input);
  const length = seriesLength(series);
  const index = Math.trunc(input.barIndex);
  if (!Number.isInteger(index) || index < 0 || index >= length) {
    throw new Error(`barIndex 越界: ${input.barIndex} / ${length}`);
  }
  if (Math.abs(params.legAWeight + params.legBWeight - 1) > 1e-6) {
    throw new Error('legAWeight + legBWeight 必须等于 1');
  }

  const symbols = [...input.symbols].sort((a, b) => a.localeCompare(b));
  const derived = new Map<string, DerivedSymbolSeries>();
  for (const symbol of symbols) derived.set(symbol, deriveSymbolSeries(symbol, series, length));

  const inferredRanks = derivedVolumeRanks(symbols, derived, index, params.minAgeBars);
  const baseEligibility = eligibilityAt(symbols, derived, index, params, inferredRanks);
  const eligibilityA = applyVolatilityExclusion(
    symbols,
    derived,
    index,
    baseEligibility,
    params.legAExcludeVolTopPct,
  );
  const eligibilityB = applyVolatilityExclusion(
    symbols,
    derived,
    index,
    baseEligibility,
    params.legBExcludeVolTopPct,
  );

  const rebalanceLegA =
    params.legAWeight > EPSILON &&
    (input.rebalanceLegA ?? index % Math.max(1, Math.floor(params.rebalanceHoursA / 4)) === 0);
  const rebalanceLegB =
    params.legBWeight > EPSILON &&
    (input.rebalanceLegB ?? index % Math.max(1, Math.floor(params.rebalanceHoursB / 4)) === 0);

  let legAWeights = rebalanceLegA
    ? chooseLegA(
        symbols,
        derived,
        index,
        eligibilityA,
        input.previousLegAWeights ?? {},
        params,
      ).weights
    : { ...(input.previousLegAWeights ?? {}) };
  let legBWeights =
    params.legBWeight <= EPSILON
      ? {}
      : rebalanceLegB
        ? chooseLegB(
            symbols,
            derived,
            index,
            eligibilityB,
            input.previousLegBWeights ?? {},
            params,
          ).weights
        : { ...(input.previousLegBWeights ?? {}) };

  if (params.legAWeight <= EPSILON) legAWeights = {};
  if (params.legBWeight <= EPSILON) legBWeights = {};

  return {
    legAWeights,
    legBWeights,
    combinedWeights: combineWeights(legAWeights, legBWeights, params.legAWeight, params.legBWeight),
    rebalanceLegA,
    rebalanceLegB,
    eligibleCountA: eligibilityA.filter(Boolean).length,
    eligibleCountB: eligibilityB.filter(Boolean).length,
    signalSnapshot: rebalanceLegA
      ? buildSignalSnapshot(
          symbols,
          derived,
          index,
          baseEligibility,
          eligibilityA,
          input.previousLegAWeights ?? {},
          legAWeights,
          params,
        )
      : [],
  };
}

/** Vol-Target 允许启用缩放所需的最少样本根数（4h × 20 = ~3.3 天）。 */
export const MIN_VOL_SAMPLE_BARS = 20;

/**
 * 因果组合波动率缩放。
 *
 * P0-F：窗口长度由调用方传入（配置 volLookbackBars），不再硬编码 120；
 * 最少样本从 60 根降为 20 根——旧实现在新库前 60 根（10 天）恒返回 1，
 * Vol-Target 完全失效，恰好覆盖 $1,000 半仓爬坡期。
 */
export function computeCausalVolScale(
  recentBarRets: readonly number[],
  targetAnnVol: number,
  minVolScale: number,
  lookbackBars = 120,
): number {
  if (!(targetAnnVol > 0)) return 1;
  const lookback = Math.max(MIN_VOL_SAMPLE_BARS, Math.trunc(lookbackBars) || 120);
  const window = recentBarRets
    .slice(-lookback)
    .filter((value) => Number.isFinite(value));
  if (window.length < MIN_VOL_SAMPLE_BARS) return 1;
  const realizedAnnVol = populationStd(window) * Math.sqrt(BARS_PER_YEAR);
  if (!(realizedAnnVol > 1e-6)) return 1;
  return clip(targetAnnVol / realizedAnnVol, minVolScale, 1);
}

/**
 * 把目标权重转为净数量差额。平仓永远输出；同向加/减仓仅在差额超过
 * max(目标名义×driftBand、交易所 minNotional、$floor) 时输出。
 */
export function computeNetRebalanceDeltas(
  currentPositions: Readonly<Record<string, number>> | readonly CurrentNetPosition[],
  targetWeights: Readonly<Record<string, number>>,
  equityUsd: number,
  prices: Readonly<Record<string, number>>,
  minNotionalMap: Readonly<Record<string, number>>,
  driftBandPct: number,
  minOrderFloorUsd: number,
): NetRebalanceDelta[] {
  if (!(equityUsd > 0)) return [];
  const current = new Map<string, number>();
  if (Array.isArray(currentPositions)) {
    for (const position of currentPositions) current.set(position.symbol, position.qty);
  } else {
    for (const [symbol, qty] of Object.entries(currentPositions)) current.set(symbol, qty);
  }

  const symbols = [...new Set([...current.keys(), ...Object.keys(targetWeights)])].sort((a, b) => a.localeCompare(b));
  const deltas: NetRebalanceDelta[] = [];
  for (const symbol of symbols) {
    const price = prices[symbol];
    if (!(typeof price === 'number' && Number.isFinite(price) && price > 0)) continue;
    const currentQty = finite(current.get(symbol) ?? 0) ?? 0;
    const targetWeight = finite(targetWeights[symbol] ?? 0) ?? 0;
    const targetNotionalUsd = equityUsd * targetWeight;
    const targetQty = targetNotionalUsd / price;
    const deltaQty = targetQty - currentQty;
    const deltaNotionalUsd = deltaQty * price;
    const currentAbsNotional = Math.abs(currentQty * price);
    const targetAbsNotional = Math.abs(targetNotionalUsd);
    const minThreshold = Math.max(
      targetAbsNotional * driftBandPct,
      Math.max(0, finite(minNotionalMap[symbol] ?? 0) ?? 0),
      Math.max(0, minOrderFloorUsd),
    );

    if (Math.abs(deltaNotionalUsd) <= EPSILON) continue;
    const isClose = Math.abs(targetWeight) <= EPSILON && currentAbsNotional > EPSILON;
    if (!isClose && Math.abs(deltaNotionalUsd) + EPSILON < minThreshold) continue;

    const action: NetRebalanceAction = isClose
      ? 'CLOSE'
      : Math.abs(currentQty) <= EPSILON
        ? 'OPEN'
        : Math.sign(currentQty) !== Math.sign(targetQty)
          ? 'FLIP'
          : Math.abs(targetQty) > Math.abs(currentQty)
            ? 'ADD'
            : 'TRIM';
    deltas.push({
      symbol,
      currentQty,
      targetQty,
      deltaQty,
      deltaNotionalUsd,
      targetNotionalUsd,
      side: deltaQty > 0 ? 'BUY' : 'SELL',
      reduceOnly: action === 'TRIM' || action === 'CLOSE',
      action,
    });
  }
  return deltas;
}

/**
 * P0-E：与 Python 回测（`exp_portfolio_blind_audit.py` 的 `max_open_positions` 截断）保持一致——
 * 当非零目标权重标的数超过槽位上限时，按 |weight| 降序保留前 N，其余目标权重归零（即平仓）。
 *
 * 旧 TS 实现完全没有这一步：组合可以有 15+5+5=25 个非零权重，超出 24 槽后由执行层
 * 按 `symbol.localeCompare` 的字母序 Σskip，砍掉的是「字母表靠后」的标的，
 * 而 Python 砍掉的是「权重最小」的标的——同一信号在两个实现里选出不同的组合。
 */
export function capWeightsToMaxPositions(
  weights: Readonly<Record<string, number>>,
  maxPositions: number,
): Record<string, number> {
  const entries = Object.entries(weights).filter(
    ([, weight]) => Number.isFinite(weight) && Math.abs(weight) > 1e-12,
  );
  if (!(maxPositions > 0)) return {};
  if (entries.length <= maxPositions) {
    const out: Record<string, number> = {};
    for (const [symbol, weight] of entries) out[symbol] = weight;
    return out;
  }
  entries.sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]) || a[0].localeCompare(b[0]));
  const kept = new Set(entries.slice(0, maxPositions).map(([symbol]) => symbol));
  const out: Record<string, number> = {};
  for (const [symbol, weight] of entries) {
    if (kept.has(symbol)) out[symbol] = weight;
  }
  return out;
}
