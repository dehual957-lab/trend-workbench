/** Phase 0 research engine: all-cost IS/OOS backtest with execution-model variants.
 *
 * This module is additive research infrastructure. It does NOT place orders, read
 * credentials or change production behaviour: the production engine
 * (lib/forecast-validation.ts) keeps its defaults and remains the source of truth
 * for the dashboard's own report. Here we reuse the production observation freeze
 * and market-entry simulation, then add the Phase 0 gate parameters required by
 * the execution contract: funding, entry mode (market vs zone-mid limit with TTL),
 * entry-deviation circuit breaker, pessimistic same-bar resolution and a strict
 * chronological IS/OOS split with extended statistics.
 */
import { analyze } from './chan.ts';
import { buildForecast } from './forecast.ts';
import {
  enforceSinglePosition, freezeValidationForecast, simulateFrozenForecast,
  validationClosedBars, type ForecastValidationOutcome, type FrozenForecastObservation,
} from './forecast-validation.ts';
import { deriveHigherFromPrimary } from './higher-from-primary.ts';
import { candleAvailableAt } from './timeframe-context.ts';
import type { Candle, MarketData } from './market-types';

export type Phase0EntryMode = 'market' | 'limit_mid';

/** Research-only outcome that adds the Phase 0 entry-deviation rejection reason.
 * The production union keeps its existing statuses; this file never mutates it. */
export type Phase0Outcome = ForecastValidationOutcome | (Omit<ForecastValidationOutcome, 'status'> & { status: 'skipped-chase-limit' });

export interface Phase0Options {
  /** Per-side taker fee in basis points. */
  feeBps: number;
  /** Per-side adverse slippage in basis points (market entry/exit only). */
  slippageBps: number;
  /** Estimated funding in basis points per 8 hours, charged over the holding time. 0 for spot. */
  fundingBps8h: number;
  entryMode: Phase0EntryMode;
  /** Force stop-first when one bar covers both stop and target2. */
  pessimisticIntrabar: boolean;
  /** Fraction of the post-warmup sample used as out-of-sample (0 < r < 1). */
  oosRatio: number;
  /** Enable the entry-deviation circuit breaker (SKIPPED_CHASE_LIMIT). */
  chaseLimit?: boolean;
  /** Limit-order time to live, in bars. Contract caps it at 2 bars. */
  limitTtlBars?: number;
  warmupFraction?: number;
  minimumCompleted?: number;
  /** Rolling window fed to the strategy chain per step (0 = full growing prefix).
   * analyze() is quadratic, so two-year hourly replays need a bounded window. */
  analysisWindow?: number;
  /** 出场目标：实盘 PLAN_FIRST 固定 TP1_FULL；默认 tp2 保持旧报告口径。 */
  exitTarget?: 'tp1' | 'tp2';
  /** 同一结构锚点只交易一次（对应实盘 anchor_key 去重）。 */
  anchorDedup?: boolean;
  /** 止损平仓后同方向冷却 bar 数（对应实盘 stopCooldownBars）。 */
  stopCooldownBars?: number;
  /** 入场时的净盈亏比下限（对应实盘 net RR 门槛的回测变体）。 */
  minNetRr?: number;
  /** 与实盘 buildPlanFromForecast 对齐：跳过 estimated 锚点。 */
  requireStructuralAnchor?: boolean;
}

export interface Phase0TradeStats {
  published: number;
  conditionsMet: number;
  modeledEntries: number;
  completed: number;
  outcomesByStatus: Record<string, number>;
  wins: number;
  losses: number;
  winRatePct: number | null;
  profitFactor: number | null;
  netReturnPctSum: number | null;
  meanNetReturnPct: number | null;
  medianNetReturnPct: number | null;
  meanNetR: number | null;
  medianNetR: number | null;
  sharpeAnnualized: number | null;
  maxDrawdownPct: number | null;
  skippedChaseLimit: number;
  limitTtlMissed: number;
  ambiguousExits: number;
  fundingPaidPct: number;
  sampleStatus: 'insufficient' | 'unvalidated';
  minimumCompleted: number;
}

export interface Phase0Block {
  label: 'in-sample' | 'out-of-sample';
  startIndex: number;
  endIndex: number;
  startTime: number;
  endTime: number;
  bars: number;
  stats: Phase0TradeStats;
}

export interface Phase0Result {
  schemaVersion: 1;
  phase: 'phase0-cost-grid';
  data: {
    market: string; symbol: string; interval: string; source: string;
    closedBars: number; firstTime: number | null; lastTime: number | null; capturedAt: string;
  };
  method: {
    entryMode: Phase0EntryMode;
    chaseLimit: boolean;
    limitTtlBars: number;
    pessimisticIntrabar: boolean;
    oosRatio: number;
    warmupFraction: number;
    warmupBars: number;
    splitIndex: number;
    analysisWindow: number;
    fees: { feeBps: number; slippageBps: number; fundingBps8h: number };
    positionPolicy: string;
    exit: string;
    note: string;
  };
  inSample: Phase0Block;
  outOfSample: Phase0Block;
  gate: {
    oosCompleted: number;
    oosCompletedThreshold: number;
    oosMeanNetReturnPct: number | null;
    oosSharpeAnnualized: number | null;
    oosMaxDrawdownPct: number | null;
    oosNetExpectancyPositive: boolean;
    oosSharpeAtLeast1_2: boolean;
    drawdownWithin15Pct: boolean;
    sampleLargeEnough: boolean;
    passes: boolean;
  };
}

const SPAN: Record<string, number> = { '1m': 60, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400, '1d': 86400, '1w': 604800 };
const FINITE_POSITIVE = (n: number) => Number.isFinite(n) && n > 0;

function mean(values: readonly number[]): number | null {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}
function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const v = [...values].sort((a, b) => a - b);
  const mid = (v[Math.floor((v.length - 1) / 2)] + v[Math.floor(v.length / 2)]) / 2;
  return Number.isFinite(mid) ? mid : null;
}
function stdDev(values: readonly number[]): number | null {
  if (values.length < 2) return null;
  const m = mean(values);
  if (m === null) return null;
  const variance = values.reduce((sum, v) => sum + (v - m) * (v - m), 0) / (values.length - 1);
  return Math.sqrt(variance);
}

/** Average True Range over the last `period` closed bars ending at `endIndex`. */
export function atrAt(candles: readonly Candle[], endIndex: number, period = 14): number {
  const from = Math.max(1, endIndex - period + 1);
  const ranges: number[] = [];
  for (let i = from; i <= endIndex; i++) {
    const bar = candles[i], prev = candles[i - 1];
    if (!bar || !prev) continue;
    ranges.push(Math.max(bar.high - bar.low, Math.abs(bar.high - prev.close), Math.abs(bar.low - prev.close)));
  }
  const value = mean(ranges);
  return value && Number.isFinite(value) ? value : 0;
}

interface Phase0Observation {
  observation: FrozenForecastObservation;
  atr14: number;
}

/** Build one frozen production forecast per closed bar.
 *
 * `analysisWindow` bounds how many bars are fed to the strategy chain on each
 * step. analyze() is quadratic in input length, so a full-prefix replay over two
 * years of hourly bars is not tractable; a rolling window of 800 bars matches the
 * workbench's own default fetch depth and keeps every snapshot production-shaped.
 * `publicationIndex` stays the ABSOLUTE index in the closed series so the
 * production execution model can still look forward to the next bar. */
function buildObservations(primary: MarketData, candles: readonly Candle[], fromIndex: number, toIndex: number, analysisWindow: number): Phase0Observation[] {
  const out: Phase0Observation[] = [];
  const seen = new Set<string>();
  for (let index = fromIndex; index <= toIndex; index++) {
    const windowStart = analysisWindow > 0 ? Math.max(0, index - analysisWindow + 1) : 0;
    const prefix = candles.slice(windowStart, index + 1);
    const asOf = candleAvailableAt(candles[index], primary.instrument.market, primary.interval, primary.source);
    const snapshot: MarketData = { ...primary, candles: prefix, asOf: new Date(asOf * 1000).toISOString() };
    const higher = deriveHigherFromPrimary(snapshot);
    const context = { market: primary.instrument.market, symbol: primary.instrument.symbol, interval: primary.interval, source: primary.source, adjustment: primary.adjustment };
    const analysis = analyze(prefix, {
      penMode: 'new', skipCalibration: true, skipTradePlans: true,
      context: { ...context, higher: higher ? { interval: higher.interval, status: 'ready', data: higher } : { interval: primary.interval, status: 'none' } },
    } as Parameters<typeof analyze>[1]);
    const forecast = buildForecast(prefix, analysis, { ...context, asOf });
    const observation = freezeValidationForecast(forecast, index, 1, analysis.ruleVersion);
    if (!observation || seen.has(observation.id)) continue;
    seen.add(observation.id);
    out.push({ observation, atr14: atrAt(candles, index) });
  }
  return out;
}

function planEntryReference(observation: FrozenForecastObservation, mode: Phase0EntryMode): number {
  const p = observation.forecast;
  return mode === 'limit_mid' ? (p.zoneLow + p.zoneHigh) / 2 : p.triggerPrice;
}

/** Entry-deviation circuit breaker: |actual - planned| must stay below
 * min(0.25*ATR14, 0.25*|planned - stop|). */
export function chaseLimitBreached(observation: FrozenForecastObservation, atr14: number, actualEntry: number, mode: Phase0EntryMode): { breached: boolean; deviation: number; threshold: number } {
  const reference = planEntryReference(observation, mode);
  const stop = observation.forecast.invalidationPrice;
  const threshold = Math.min(0.25 * atr14, 0.25 * Math.abs(reference - stop));
  const deviation = Math.abs(actualEntry - reference);
  return { breached: threshold > 0 && deviation > threshold, deviation, threshold };
}

function fundingPct(options: Phase0Options, entryAt: number, exitAt: number): number {
  if (!options.fundingBps8h) return 0;
  const hours = Math.max(0, exitAt - entryAt) / 3600;
  return (options.fundingBps8h / 10000) * (hours / 8) * 100;
}

/** Resolve a same-bar stop/target2 ambiguity pessimistically: assume the stop
 * filled first, using the production stop price and the same all-cost formula. */
function pessimisticResolve(outcome: ForecastValidationOutcome, observation: FrozenForecastObservation, options: Phase0Options): ForecastValidationOutcome {
  if (!options.pessimisticIntrabar || outcome.status !== 'ambiguous-exit') return outcome;
  const entry = outcome.entryPrice;
  if (entry === undefined || outcome.exitIndex === undefined) return outcome;
  const p = observation.forecast, buy = p.side === 'long', sign = buy ? 1 : -1;
  const slip = options.slippageBps / 10000, fee = options.feeBps / 10000;
  const exit = p.invalidationPrice * (1 - sign * slip);
  const net = sign * (exit - entry) - (entry + exit) * fee;
  return {
    ...outcome, status: 'closed', exitPrice: exit, exitReason: 'stop', intrabarResolution: undefined,
    netReturnPct: (net / entry) * 100, netR: net / Math.abs(entry - p.invalidationPrice),
    reason: 'Pessimistic same-bar resolution: stop assumed to fill before target2.',
  };
}

function applyFundingToClosed(outcomes: Phase0Outcome[], options: Phase0Options): { outcomes: Phase0Outcome[]; fundingTotalPct: number } {
  let fundingTotalPct = 0;
  const mapped = outcomes.map(outcome => {
    if (outcome.status !== 'closed' || outcome.entryAt === undefined || outcome.exitAt === undefined || outcome.entryPrice === undefined || outcome.netReturnPct === undefined) return outcome;
    const costPct = fundingPct(options, outcome.entryAt, outcome.exitAt);
    if (!costPct) return outcome;
    fundingTotalPct += costPct;
    return { ...outcome, netReturnPct: outcome.netReturnPct - costPct };
  });
  return { outcomes: mapped, fundingTotalPct };
}

/** Limit entry at the entry-zone mid with strict penetration and a bounded TTL. */
function simulateLimitEntry(observation: FrozenForecastObservation, data: MarketData, options: Phase0Options, endIndex: number): ForecastValidationOutcome {
  const trigger = simulateFrozenForecast(observation, data, { feeBps: options.feeBps, slippageBps: 0 }, endIndex, undefined, options.exitTarget ?? 'tp2');
  const base: ForecastValidationOutcome = { ...trigger, shadowAccepted: observation.shadowAccepted, duplicateGeometry: observation.duplicateGeometry };
  if (trigger.conditionIndex === undefined) return { ...base, entryPrice: undefined };
  const bars = data.candles, p = observation.forecast, buy = p.side === 'long';
  const exitTargetIndex = (options.exitTarget ?? 'tp2') === 'tp1' ? 0 : 1;
  const exitTargetPrice = p.targets[exitTargetIndex].price;
  const exitLabel: ForecastValidationOutcome['exitReason'] = options.exitTarget === 'tp1' ? 'target1' : 'target2';
  const limit = (p.zoneLow + p.zoneHigh) / 2;
  const ttl = Math.max(1, Math.min(2, options.limitTtlBars ?? 2));
  const span = SPAN[data.interval] ?? 3600;
  let entryIndex = -1, entryPrice = Number.NaN;
  for (let j = trigger.conditionIndex + 1; j <= Math.min(endIndex, trigger.conditionIndex + ttl); j++) {
    const bar = bars[j];
    if (!bar || bar.closed !== true) break;
    if (bar.time - bars[j - 1].time > span + 1) {
      return { ...base, status: 'data-gap', reason: 'A missing bar inside the limit-order TTL prevents a defensible fill.' };
    }
    const penetrated = buy ? bar.low < limit : bar.high > limit;
    if (penetrated) { entryIndex = j; entryPrice = limit; break; }
  }
  if (entryIndex < 0) {
    return { ...base, status: 'skipped-entry', reason: `Zone-mid limit was not penetrated within ${ttl} bars; order expired unfilled (TTL).` };
  }
  const conditionAt = base.conditionAt as number;
  const entered: ForecastValidationOutcome = {
    ...base, status: 'open', entryAt: candleAvailableAt(bars[entryIndex], data.instrument.market, data.interval, data.source),
    entryIndex, entryPrice, reason: 'Resolved at the window end; excluded from completed outcome statistics.',
  };
  if (entered.entryAt !== undefined && entered.entryAt < conditionAt) {
    return { ...base, status: 'unavailable-entry', reason: 'The limit fill became available before the confirmation was known.' };
  }
  const fee = options.feeBps / 10000;
  for (let i = entryIndex; i <= endIndex; i++) {
    const bar = bars[i];
    if (!bar || bar.closed !== true) break;
    if (i > entryIndex && bar.time - bars[i - 1].time > span + 1) {
      return { ...entered, status: 'data-gap', reason: 'A post-entry data gap leaves the modeled position outcome unknown.' };
    }
    const gapStop = buy ? bar.open <= p.invalidationPrice : bar.open >= p.invalidationPrice;
    const stopped = buy ? bar.low <= p.invalidationPrice : bar.high >= p.invalidationPrice;
    const targeted = buy ? bar.high >= exitTargetPrice : bar.low <= exitTargetPrice;
    if (!stopped && !targeted) continue;
    const opensAtTarget = buy ? bar.open >= exitTargetPrice : bar.open <= exitTargetPrice;
    let exitReason: ForecastValidationOutcome['exitReason'] = gapStop ? 'gap-stop' : opensAtTarget || !stopped ? exitLabel : 'stop';
    let rawExit = gapStop ? bar.open : exitReason === 'stop' ? p.invalidationPrice : exitTargetPrice;
    let exitAt = candleAvailableAt(bar, data.instrument.market, data.interval, data.source);
    if (stopped && targeted && !gapStop && !opensAtTarget) {
      if (options.pessimisticIntrabar) exitReason = 'stop';
      else {
        return {
          ...entered, status: 'ambiguous-exit', exitIndex: i, exitAt,
          reason: 'Both exit levels were touched inside the fill bar; their order is unknown and no return is credited.',
        };
      }
    }
    // Limit fills take the limit price without adverse slippage; exits still pay slippage.
    const exit = rawExit * (1 - Math.sign(buy ? 1 : -1) * (options.slippageBps / 10000));
    const net = (buy ? 1 : -1) * (exit - entryPrice) - (entryPrice + exit) * fee;
    return {
      ...entered, status: 'closed', exitAt, exitIndex: i, exitPrice: exit, exitReason,
      netReturnPct: (net / entryPrice) * 100,
      netR: net / Math.abs(entryPrice - p.invalidationPrice),
      reason: 'One-unit hypothetical event outcome with frozen stop/T2, zone-mid limit entry and all-cost accounting.',
    };
  }
  return entered;
}

export function summarizePhase0(outcomes: readonly Phase0Outcome[], minimumCompleted: number, blockYears: number, fundingTotalPct: number): Phase0TradeStats {
  const completed = outcomes.filter(o => o.status === 'closed');
  const returns = completed.map(o => o.netReturnPct!).filter(Number.isFinite);
  const risks = completed.map(o => o.netR!).filter(Number.isFinite);
  const wins = returns.filter(r => r > 0), losses = returns.filter(r => r <= 0);
  const grossWin = wins.reduce((a, b) => a + b, 0);
  const grossLoss = Math.abs(losses.reduce((a, b) => a + b, 0));
  const sd = stdDev(returns);
  const tradesPerYear = blockYears > 0 ? completed.length / blockYears : null;
  const sharpe = sd && sd > 0 && tradesPerYear !== null ? (mean(returns)! / sd) * Math.sqrt(tradesPerYear) : null;
  let equity = 0, peak = 0, maxDrawdown = 0;
  for (const r of returns) {
    equity += r;
    if (equity > peak) peak = equity;
    const drawdown = peak - equity;
    if (drawdown > maxDrawdown) maxDrawdown = drawdown;
  }
  const byStatus: Record<string, number> = {};
  for (const o of outcomes) byStatus[o.status] = (byStatus[o.status] ?? 0) + 1;
  return {
    published: outcomes.length,
    conditionsMet: outcomes.filter(o => o.conditionAt !== undefined).length,
    modeledEntries: outcomes.filter(o => o.entryPrice !== undefined).length,
    completed: completed.length,
    outcomesByStatus: byStatus,
    wins: wins.length,
    losses: losses.length,
    winRatePct: completed.length ? (wins.length / completed.length) * 100 : null,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : null,
    netReturnPctSum: completed.length ? returns.reduce((a, b) => a + b, 0) : null,
    meanNetReturnPct: mean(returns),
    medianNetReturnPct: median(returns),
    meanNetR: mean(risks),
    medianNetR: median(risks),
    sharpeAnnualized: sharpe,
    maxDrawdownPct: completed.length ? maxDrawdown : null,
    skippedChaseLimit: byStatus['skipped-chase-limit'] ?? 0,
    limitTtlMissed: byStatus['skipped-entry'] ?? 0,
    ambiguousExits: byStatus['ambiguous-exit'] ?? 0,
    fundingPaidPct: fundingTotalPct,
    sampleStatus: completed.length < minimumCompleted ? 'insufficient' : 'unvalidated',
    minimumCompleted,
  };
}

function planAnchorOf(observation: FrozenForecastObservation): string {
  const p = observation.forecast;
  return `${p.side}:${p.kind}:${p.anchor.source}:${p.anchor.price.toPrecision(10)}`;
}

/** 实盘同口径过滤：同一锚点只交易一次 + 止损后 N 根冷却。 */
function applyAnchorPolicy(
  outcomes: Phase0Outcome[],
  observations: readonly Phase0Observation[],
  options: Phase0Options,
): Phase0Outcome[] {
  const dedup = options.anchorDedup ?? false;
  const cooldownBars = options.stopCooldownBars ?? 0;
  if (!dedup && cooldownBars <= 0) return outcomes;
  const byId = new Map(observations.map((entry) => [entry.observation.id, entry.observation]));
  const consumed = new Set<string>();
  let cooldownUntil = -1;
  return outcomes.map((outcome) => {
    const observation = byId.get(outcome.id);
    const entering = outcome.status === 'open' || outcome.status === 'closed';
    if (!observation || !entering) return outcome;
    const anchor = planAnchorOf(observation);
    const entryIndex = outcome.conditionIndex ?? outcome.entryIndex;
    if (cooldownBars > 0 && entryIndex !== undefined && entryIndex <= cooldownUntil) {
      return {
        ...outcome,
        status: 'overlap-rejected',
        reason: `STOP_COOLDOWN: entry within ${cooldownBars} bars after a stop`,
        entryPrice: undefined,
        entryIndex: undefined,
      };
    }
    if (dedup && consumed.has(anchor)) {
      return {
        ...outcome,
        status: 'overlap-rejected',
        reason: 'DUPLICATE_ANCHOR: same structural anchor already traded',
        entryPrice: undefined,
        entryIndex: undefined,
      };
    }
    if (dedup) consumed.add(anchor);
    if (cooldownBars > 0 && outcome.exitReason === 'stop' && outcome.exitIndex !== undefined) {
      cooldownUntil = Math.max(cooldownUntil, outcome.exitIndex + cooldownBars);
    }
    return outcome;
  });
}

/** 净 RR 过滤：只在入场时按冻结止损/目标与往返成本计算。 */
function filterByNetRr(
  outcomes: Phase0Outcome[],
  observations: readonly Phase0Observation[],
  options: Phase0Options,
): Phase0Outcome[] {
  const min = options.minNetRr;
  if (!min || min <= 0) return outcomes;
  const byId = new Map(observations.map((entry) => [entry.observation.id, entry.observation]));
  const cost = (2 * options.feeBps + 2 * options.slippageBps) / 10000;
  return outcomes.map((outcome) => {
    if (!(outcome.status === 'open' || outcome.status === 'closed') || outcome.entryPrice === undefined) return outcome;
    const observation = byId.get(outcome.id);
    if (!observation) return outcome;
    const p = observation.forecast;
    const target = (options.exitTarget ?? 'tp2') === 'tp1' ? p.targets[0].price : p.targets[1].price;
    const reward = Math.abs(target - outcome.entryPrice);
    const risk = Math.abs(outcome.entryPrice - p.invalidationPrice);
    const netRr = risk > 0 ? (reward - outcome.entryPrice * cost) / (risk + outcome.entryPrice * cost) : 0;
    if (netRr >= min) return outcome;
    return {
      ...outcome,
      status: 'skipped-entry',
      reason: `LOW_NET_RR: ${netRr.toFixed(3)} < ${min}`,
      entryPrice: undefined,
      entryIndex: undefined,
    };
  });
}

function evaluateBlock(
  observations: readonly Phase0Observation[], data: MarketData, options: Phase0Options,
  startIndex: number, endIndex: number, label: 'in-sample' | 'out-of-sample',
): Phase0Block {
  const inside = observations.filter(o => o.observation.publicationIndex >= startIndex && o.observation.publicationIndex <= endIndex);
  const eligible = options.requireStructuralAnchor
    ? inside.filter(entry => !entry.observation.forecast.anchor.estimated)
    : inside;
  const raw = eligible.map(entry => {
    const outcome = options.entryMode === 'limit_mid'
      ? simulateLimitEntry(entry.observation, data, options, endIndex)
      : simulateFrozenForecast(entry.observation, data, { feeBps: options.feeBps, slippageBps: options.slippageBps }, endIndex, undefined, options.exitTarget ?? 'tp2');
    if (options.chaseLimit && outcome.entryPrice !== undefined) {
      const gate = chaseLimitBreached(entry.observation, entry.atr14, outcome.entryPrice, options.entryMode);
      if (gate.breached) {
        return {
          ...outcome, status: 'skipped-chase-limit' as const, entryPrice: undefined, entryAt: undefined, entryIndex: undefined,
          exitAt: undefined, exitIndex: undefined, exitPrice: undefined, exitReason: undefined, netReturnPct: undefined, netR: undefined,
          reason: `Entry deviation ${gate.deviation.toFixed(4)} exceeded the chase limit ${gate.threshold.toFixed(4)}.`,
        };
      }
    }
    return pessimisticResolve(outcome, entry.observation, options);
  });
  const single = enforceSinglePosition(raw as readonly ForecastValidationOutcome[]) as Phase0Outcome[];
  const rrFiltered = filterByNetRr(single, eligible, options);
  const policed = applyAnchorPolicy(rrFiltered, eligible, options);
  const funded = applyFundingToClosed(policed, options);
  const startTime = data.candles[startIndex]?.time ?? 0, endTime = data.candles[endIndex]?.time ?? 0;
  const blockYears = Math.max(0, endTime - startTime) / (365.25 * 86400);
  return {
    label, startIndex, endIndex, startTime, endTime, bars: endIndex - startIndex + 1,
    stats: summarizePhase0(funded.outcomes, options.minimumCompleted ?? 30, blockYears, funded.fundingTotalPct),
  };
}

interface Prepared { candles: Candle[]; data: MarketData; observations: Phase0Observation[]; warmup: number; splitIndex: number; replayable: number }

function prepare(primary: MarketData, options: Phase0Options): Prepared {
  const candles = validationClosedBars(primary);
  if (!candles.length) throw new Error('No closed candles available for the Phase 0 backtest.');
  const warmupFraction = options.warmupFraction ?? 0.4;
  if (!(options.oosRatio > 0 && options.oosRatio < 1)) throw new Error('--oos-ratio must be strictly between 0 and 1.');
  if (!Number.isFinite(options.feeBps) || options.feeBps < 0 || options.feeBps >= 1000) throw new Error('--fee-bps must be finite and between 0 and 1000.');
  if (!Number.isFinite(options.slippageBps) || options.slippageBps < 0 || options.slippageBps >= 1000) throw new Error('--slippage-bps must be finite and between 0 and 1000.');
  if (!Number.isFinite(options.fundingBps8h) || options.fundingBps8h < 0 || options.fundingBps8h >= 1000) throw new Error('--funding-bps-8h must be finite and between 0 and 1000.');
  const warmup = Math.max(60, Math.floor(candles.length * warmupFraction));
  if (candles.length - warmup < 60) throw new Error('Not enough post-warmup bars for an IS/OOS split.');
  const replayable = candles.length - 1;
  const splitIndex = warmup + Math.floor((replayable - warmup + 1) * (1 - options.oosRatio));
  const analysisWindow = options.analysisWindow ?? 0;
  const observations = buildObservations(primary, candles, warmup, replayable, analysisWindow);
  return { candles, data: { ...primary, candles }, observations, warmup, splitIndex, replayable };
}

/** Reuse one observation pass across cost/entry-mode variants (the chain is the
 * expensive part; execution modelling is cheap and identical in inputs). */
export function runPhase0Variants(primary: MarketData, base: Phase0Options, variants: readonly Phase0Options[]): Phase0Result[] {
  const prepared = prepare(primary, base);
  return variants.map(variant => finish(primary, variant, prepared));
}

export function runPhase0Backtest(primary: MarketData, options: Phase0Options): Phase0Result {
  return finish(primary, options, prepare(primary, options));
}

function finish(primary: MarketData, options: Phase0Options, prepared: Prepared): Phase0Result {
  const { candles, data, observations, warmup, splitIndex, replayable } = prepared;
  const warmupFraction = options.warmupFraction ?? 0.4;
  const minimumCompleted = options.minimumCompleted ?? 30;
  const analysisWindow = options.analysisWindow ?? 0;

  const inSample = evaluateBlock(observations, data, options, warmup, splitIndex - 1, 'in-sample');
  const outOfSample = evaluateBlock(observations, data, options, splitIndex, replayable, 'out-of-sample');
  const threshold = primary.interval === '4h' ? 80 : 200;
  const gate = {
    oosCompleted: outOfSample.stats.completed,
    oosCompletedThreshold: threshold,
    oosMeanNetReturnPct: outOfSample.stats.meanNetReturnPct,
    oosSharpeAnnualized: outOfSample.stats.sharpeAnnualized,
    oosMaxDrawdownPct: outOfSample.stats.maxDrawdownPct,
    oosNetExpectancyPositive: (outOfSample.stats.meanNetReturnPct ?? -1) > 0,
    oosSharpeAtLeast1_2: (outOfSample.stats.sharpeAnnualized ?? -Infinity) >= 1.2,
    drawdownWithin15Pct: (outOfSample.stats.maxDrawdownPct ?? Infinity) <= 15,
    sampleLargeEnough: outOfSample.stats.completed >= threshold,
    passes: false,
  };
  gate.passes = gate.oosNetExpectancyPositive && gate.oosSharpeAtLeast1_2 && gate.drawdownWithin15Pct && gate.sampleLargeEnough;
  return {
    schemaVersion: 1,
    phase: 'phase0-cost-grid',
    data: {
      market: primary.instrument.market, symbol: primary.instrument.symbol, interval: primary.interval,
      source: primary.source, closedBars: candles.length,
      firstTime: candles[0]?.time ?? null, lastTime: candles.at(-1)?.time ?? null, capturedAt: primary.asOf,
    },
    method: {
      entryMode: options.entryMode, chaseLimit: options.chaseLimit ?? true,
      limitTtlBars: options.limitTtlBars ?? 2, pessimisticIntrabar: options.pessimisticIntrabar,
      oosRatio: options.oosRatio, warmupFraction, warmupBars: warmup, splitIndex, analysisWindow,
      fees: { feeBps: options.feeBps, slippageBps: options.slippageBps, fundingBps8h: options.fundingBps8h },
      positionPolicy: 'one open position per instrument per block; earliest publication wins',
      exit: `frozen stop or ${options.exitTarget ?? 'tp2'}; no partial target1 exit`,
      note: 'Observations are frozen from prefix-only analysis. Fees/slippage are per side; funding is charged over holding time. Statistics use one-unit notional without compounding.',
    },
    inSample, outOfSample, gate,
  };
}
