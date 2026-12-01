/**
 * Unified pessimistic event-driven backtest engine, partial-exit simulator,
 * exact funding-rate accounting, natural-year slicer, and 18m/6m Walk-Forward
 * evaluator for Chan-theory & workbench multi-regime strategy research.
 *
 * Offline research only — never touches production trade-engine.
 */
import {
  calcExactFundingPct,
  summarizeTrades,
  type FundingSample,
  type PerformanceSummary,
  type ResearchInterval,
  type RichCandle,
  type TradeRecord,
} from './common.ts';

export interface EntrySignal {
  side: 'long' | 'short';
  /** Initial hard stop price */
  stopLoss: number;
  /** Optional partial take-profit target (TP1) */
  tp1?: number;
  /** Fraction of position closed at TP1 (0..1), default 0 */
  tp1Fraction?: number;
  /** Move remaining stop to entry + breakevenOffsetR * risk after TP1 */
  moveToBeAfterTp1?: boolean;
  beOffsetR?: number;
  /** Optional final hard take-profit target (TP2) */
  tp2?: number;
  /** Optional time stop in bars (exit on next bar open after holdingBars >= maxHoldBars) */
  maxHoldBars?: number;
  /** Position scaling factor from regime router (default 1.0) */
  positionScale?: number;
  /** Optional regime label for attribution */
  regime?: string;
  /** Custom metadata passed to dynamic exit hook */
  meta?: Record<string, number | string | boolean | null>;
}

export interface PositionState {
  side: 'long' | 'short';
  entryIdx: number;
  entryTime: number;
  entryPrice: number;
  initialStop: number;
  currentStop: number;
  initialRisk: number;
  tp1?: number;
  tp1Fraction: number;
  tp1Hit: boolean;
  tp2?: number;
  moveToBeAfterTp1: boolean;
  beOffsetR: number;
  maxHoldBars?: number;
  remainingWeight: number;
  realizedGrossWeighted: number;
  realizedFundingWeighted: number;
  highestHigh: number;
  lowestLow: number;
  bestUnrealizedR: number;
  positionScale: number;
  regime?: string;
  divergenceTrimDone: boolean;
  meta?: Record<string, number | string | boolean | null>;
}

export interface ExitUpdate {
  /** Tighten stop loss (only moves favorably; takes effect on NEXT bar) */
  newStop?: number;
  /** Close entire remaining position at NEXT bar open */
  exitNextOpen?: boolean;
  exitReason?: string;
  /** Partial close fraction of ORIGINAL size at NEXT bar open (e.g., 0.5 on divergence) */
  partialCloseNextOpenFraction?: number;
  partialReason?: string;
}

export interface StrategyHooks {
  name: string;
  cooldownAfterStopBars?: number;
  /**
   * Called on closed bar `barIdx` when flat (and not in cooldown).
   * Must only inspect data <= barIdx. Entry fills at `candles[barIdx + 1].open`.
   */
  onBarFlat: (barIdx: number) => EntrySignal | null;
  /**
   * Called on closed bar `barIdx` while holding a position (after intra-bar stop/TP checks).
   * Any returned stop update or exit decision takes effect starting on `barIdx + 1`.
   */
  onBarPosition?: (barIdx: number, pos: PositionState) => ExitUpdate | null;
}

export interface SimulateOptions {
  symbol: string;
  interval: ResearchInterval;
  candles: readonly RichCandle[];
  funding: readonly FundingSample[];
  startIdx: number;
  /** Exclusive end index (last bar allowed for exit is endIdx - 1) */
  endIdx: number;
  strategy: StrategyHooks;
}

/**
 * Strictly causal bar-by-bar simulation on `[startIdx, endIdx)`.
 * - Signal on bar `t` close -> fills at `t + 1` open.
 * - Same-bar stop vs TP conflict -> stop ALWAYS wins (pessimistic).
 * - Gap through stop -> fills at bar `open`.
 * - Positions still open at `endIdx - 1` are dropped (not force-closed at slice end,
 *   matching strict Walk-Forward boundary isolation).
 */
export function simulateStrategy(opts: SimulateOptions): TradeRecord[] {
  const { symbol, interval, candles, funding, startIdx, endIdx, strategy } = opts;
  const cooldownBars = strategy.cooldownAfterStopBars ?? 2;
  const trades: TradeRecord[] = [];

  let pos: PositionState | null = null;
  let pendingEntry: { signalIdx: number; signal: EntrySignal } | null = null;
  let pendingExitNextOpen: { reason: string } | null = null;
  let pendingPartialNextOpen: { fraction: number; reason: string } | null = null;
  let cooldownUntilIdx = -1;

  const limit = Math.min(endIdx, candles.length);

  for (let i = Math.max(0, startIdx); i < limit; i++) {
    const bar = candles[i];

    // 1. Execute pending exit/partial from previous bar close at current bar OPEN
    if (pos && pendingExitNextOpen) {
      const exitPrice = bar.open;
      const grossLeg = pos.side === 'long'
        ? ((exitPrice - pos.entryPrice) / pos.entryPrice) * 100
        : ((pos.entryPrice - exitPrice) / pos.entryPrice) * 100;
      const fundLeg = calcExactFundingPct(funding, pos.side, pos.entryTime, bar.time);
      const totalGross = pos.realizedGrossWeighted + pos.remainingWeight * grossLeg;
      const totalFund = pos.realizedFundingWeighted + pos.remainingWeight * fundLeg;
      const riskPct = (pos.initialRisk / pos.entryPrice) * 100;
      const net5 = totalGross - 0.10 - totalFund;
      const net8 = totalGross - 0.16 - totalFund;
      const net12 = totalGross - 0.24 - totalFund;
      trades.push({
        symbol,
        interval,
        strategy: strategy.name,
        side: pos.side,
        regime: pos.regime,
        signalTime: candles[Math.max(0, pos.entryIdx - 1)].time,
        entryTime: pos.entryTime,
        exitTime: bar.time,
        entryPrice: pos.entryPrice,
        exitPrice,
        initialStop: pos.initialStop,
        riskPct,
        holdingBars: i - pos.entryIdx,
        grossPct: totalGross,
        fundingPct: totalFund,
        netPct5: net5,
        netPct8: net8,
        netPct12: net12,
        netR8: riskPct > 1e-6 ? net8 / riskPct : 0,
        exitReason: pendingExitNextOpen.reason,
        positionScale: pos.positionScale,
      });
      pos = null;
      pendingExitNextOpen = null;
      pendingPartialNextOpen = null;
    }

    if (pos && pendingPartialNextOpen) {
      const closeFrac = Math.min(pos.remainingWeight, pendingPartialNextOpen.fraction);
      if (closeFrac > 1e-6) {
        const fill = bar.open;
        const grossLeg = pos.side === 'long'
          ? ((fill - pos.entryPrice) / pos.entryPrice) * 100
          : ((pos.entryPrice - fill) / pos.entryPrice) * 100;
        const fundLeg = calcExactFundingPct(funding, pos.side, pos.entryTime, bar.time);
        pos.realizedGrossWeighted += closeFrac * grossLeg;
        pos.realizedFundingWeighted += closeFrac * fundLeg;
        pos.remainingWeight -= closeFrac;
      }
      pendingPartialNextOpen = null;
      if (pos.remainingWeight <= 1e-6) {
        const riskPct = (pos.initialRisk / pos.entryPrice) * 100;
        const totalGross = pos.realizedGrossWeighted;
        const totalFund = pos.realizedFundingWeighted;
        const net8 = totalGross - 0.16 - totalFund;
        trades.push({
          symbol,
          interval,
          strategy: strategy.name,
          side: pos.side,
          regime: pos.regime,
          signalTime: candles[Math.max(0, pos.entryIdx - 1)].time,
          entryTime: pos.entryTime,
          exitTime: bar.time,
          entryPrice: pos.entryPrice,
          exitPrice: bar.open,
          initialStop: pos.initialStop,
          riskPct,
          holdingBars: i - pos.entryIdx,
          grossPct: totalGross,
          fundingPct: totalFund,
          netPct5: totalGross - 0.10 - totalFund,
          netPct8: net8,
          netPct12: totalGross - 0.24 - totalFund,
          netR8: riskPct > 1e-6 ? net8 / riskPct : 0,
          exitReason: 'partial_full',
          positionScale: pos.positionScale,
        });
        pos = null;
      }
    }

    // 2. Execute pending entry at current bar OPEN
    if (!pos && pendingEntry) {
      const sig = pendingEntry.signal;
      const entryPrice = bar.open;
      const validStop = sig.side === 'long' ? sig.stopLoss < entryPrice : sig.stopLoss > entryPrice;
      const initialRisk = Math.abs(entryPrice - sig.stopLoss);
      if (validStop && initialRisk > 1e-9 && (initialRisk / entryPrice) <= 0.25) {
        pos = {
          side: sig.side,
          entryIdx: i,
          entryTime: bar.time,
          entryPrice,
          initialStop: sig.stopLoss,
          currentStop: sig.stopLoss,
          initialRisk,
          tp1: sig.tp1,
          tp1Fraction: sig.tp1 !== undefined ? (sig.tp1Fraction ?? 0.5) : 0,
          tp1Hit: false,
          tp2: sig.tp2,
          moveToBeAfterTp1: sig.moveToBeAfterTp1 ?? false,
          beOffsetR: sig.beOffsetR ?? 0.1,
          maxHoldBars: sig.maxHoldBars,
          remainingWeight: 1.0,
          realizedGrossWeighted: 0,
          realizedFundingWeighted: 0,
          highestHigh: bar.open,
          lowestLow: bar.open,
          bestUnrealizedR: 0,
          positionScale: sig.positionScale ?? 1.0,
          regime: sig.regime,
          divergenceTrimDone: false,
          meta: sig.meta,
        };
      }
      pendingEntry = null;
    }

    // 3. Intra-bar stop & target checks on active position (pessimistic: stop ALWAYS checked first)
    if (pos) {
      const isLong = pos.side === 'long';
      const stopHit = isLong ? bar.low <= pos.currentStop : bar.high >= pos.currentStop;
      if (stopHit) {
        // Gap stop fills at open; otherwise fills at stop price
        const fill = isLong
          ? (bar.open <= pos.currentStop ? bar.open : pos.currentStop)
          : (bar.open >= pos.currentStop ? bar.open : pos.currentStop);
        const grossLeg = isLong
          ? ((fill - pos.entryPrice) / pos.entryPrice) * 100
          : ((pos.entryPrice - fill) / pos.entryPrice) * 100;
        const fundLeg = calcExactFundingPct(funding, pos.side, pos.entryTime, bar.time);
        const totalGross = pos.realizedGrossWeighted + pos.remainingWeight * grossLeg;
        const totalFund = pos.realizedFundingWeighted + pos.remainingWeight * fundLeg;
        const riskPct = (pos.initialRisk / pos.entryPrice) * 100;
        const net8 = totalGross - 0.16 - totalFund;
        const wasInitialStop = Math.abs(pos.currentStop - pos.initialStop) < 1e-9;
        trades.push({
          symbol,
          interval,
          strategy: strategy.name,
          side: pos.side,
          regime: pos.regime,
          signalTime: candles[Math.max(0, pos.entryIdx - 1)].time,
          entryTime: pos.entryTime,
          exitTime: bar.time,
          entryPrice: pos.entryPrice,
          exitPrice: fill,
          initialStop: pos.initialStop,
          riskPct,
          holdingBars: i - pos.entryIdx,
          grossPct: totalGross,
          fundingPct: totalFund,
          netPct5: totalGross - 0.10 - totalFund,
          netPct8: net8,
          netPct12: totalGross - 0.24 - totalFund,
          netR8: riskPct > 1e-6 ? net8 / riskPct : 0,
          exitReason: wasInitialStop ? 'stop_loss' : 'trailing_stop',
          positionScale: pos.positionScale,
        });
        if (net8 < 0) cooldownUntilIdx = i + cooldownBars;
        pos = null;
      } else {
        // Update running extremes
        if (bar.high > pos.highestHigh) pos.highestHigh = bar.high;
        if (bar.low < pos.lowestLow) pos.lowestLow = bar.low;
        const favMove = isLong ? pos.highestHigh - pos.entryPrice : pos.entryPrice - pos.lowestLow;
        pos.bestUnrealizedR = Math.max(pos.bestUnrealizedR, favMove / pos.initialRisk);

        // Check TP1 (partial)
        if (!pos.tp1Hit && pos.tp1 !== undefined && pos.tp1Fraction > 0) {
          const tp1Hit = isLong ? bar.high >= pos.tp1 : bar.low <= pos.tp1;
          if (tp1Hit) {
            const closeFrac = Math.min(pos.remainingWeight, pos.tp1Fraction);
            const grossLeg = isLong
              ? ((pos.tp1 - pos.entryPrice) / pos.entryPrice) * 100
              : ((pos.entryPrice - pos.tp1) / pos.entryPrice) * 100;
            const fundLeg = calcExactFundingPct(funding, pos.side, pos.entryTime, bar.time);
            pos.realizedGrossWeighted += closeFrac * grossLeg;
            pos.realizedFundingWeighted += closeFrac * fundLeg;
            pos.remainingWeight -= closeFrac;
            pos.tp1Hit = true;
            if (pos.moveToBeAfterTp1) {
              const beStop = isLong
                ? pos.entryPrice + pos.beOffsetR * pos.initialRisk
                : pos.entryPrice - pos.beOffsetR * pos.initialRisk;
              pos.currentStop = isLong
                ? Math.max(pos.currentStop, beStop)
                : Math.min(pos.currentStop, beStop);
            }
          }
        }

        // Check TP2 (final)
        if (pos.remainingWeight <= 1e-6 || (pos.tp2 !== undefined && (isLong ? bar.high >= pos.tp2 : bar.low <= pos.tp2))) {
          if (pos.remainingWeight > 1e-6 && pos.tp2 !== undefined) {
            const grossLeg = isLong
              ? ((pos.tp2 - pos.entryPrice) / pos.entryPrice) * 100
              : ((pos.entryPrice - pos.tp2) / pos.entryPrice) * 100;
            const fundLeg = calcExactFundingPct(funding, pos.side, pos.entryTime, bar.time);
            pos.realizedGrossWeighted += pos.remainingWeight * grossLeg;
            pos.realizedFundingWeighted += pos.remainingWeight * fundLeg;
            pos.remainingWeight = 0;
          }
          const riskPct = (pos.initialRisk / pos.entryPrice) * 100;
          const totalGross = pos.realizedGrossWeighted;
          const totalFund = pos.realizedFundingWeighted;
          const net8 = totalGross - 0.16 - totalFund;
          trades.push({
            symbol,
            interval,
            strategy: strategy.name,
            side: pos.side,
            regime: pos.regime,
            signalTime: candles[Math.max(0, pos.entryIdx - 1)].time,
            entryTime: pos.entryTime,
            exitTime: bar.time,
            entryPrice: pos.entryPrice,
            exitPrice: pos.tp2 ?? pos.tp1 ?? bar.close,
            initialStop: pos.initialStop,
            riskPct,
            holdingBars: i - pos.entryIdx,
            grossPct: totalGross,
            fundingPct: totalFund,
            netPct5: totalGross - 0.10 - totalFund,
            netPct8: net8,
            netPct12: totalGross - 0.24 - totalFund,
            netR8: riskPct > 1e-6 ? net8 / riskPct : 0,
            exitReason: pos.tp2 !== undefined ? 'tp2' : 'tp1_full',
            positionScale: pos.positionScale,
          });
          pos = null;
        }
      }
    }

    // 4. End-of-bar hook (updates take effect on bar i + 1)
    if (i + 1 >= limit) continue;

    if (pos) {
      // Check time stop
      const held = i - pos.entryIdx + 1;
      if (pos.maxHoldBars !== undefined && held >= pos.maxHoldBars && !pos.tp1Hit) {
        pendingExitNextOpen = { reason: 'time_stop' };
      } else if (strategy.onBarPosition) {
        const upd = strategy.onBarPosition(i, pos);
        if (upd) {
          if (upd.newStop !== undefined && Number.isFinite(upd.newStop)) {
            pos.currentStop = pos.side === 'long'
              ? Math.max(pos.currentStop, upd.newStop)
              : Math.min(pos.currentStop, upd.newStop);
          }
          if (upd.exitNextOpen) {
            pendingExitNextOpen = { reason: upd.exitReason ?? 'signal_exit' };
          } else if (upd.partialCloseNextOpenFraction && upd.partialCloseNextOpenFraction > 0) {
            pendingPartialNextOpen = {
              fraction: upd.partialCloseNextOpenFraction,
              reason: upd.partialReason ?? 'partial_exit',
            };
          }
        }
      }
    } else if (i > cooldownUntilIdx) {
      const sig = strategy.onBarFlat(i);
      if (sig) {
        pendingEntry = { signalIdx: i, signal: sig };
      }
    }
  }

  return trades;
}

export interface WalkForwardWindow {
  windowId: number;
  isStartSec: number;
  isEndSec: number;
  oosStartSec: number;
  oosEndSec: number;
  label: string;
}

/**
 * Generates rolling 18m IS / 6m OOS windows across a 5-year dataset
 * (identical cadence to Phase 2 5y Walk-Forward: 7 non-overlapping OOS windows).
 */
export function buildRollingWalkForwardWindows(
  firstTimeSec: number,
  lastTimeSec: number,
  isDays = 540,
  oosDays = 180,
): WalkForwardWindow[] {
  const DAY = 86400;
  const windows: WalkForwardWindow[] = [];
  let cursor = firstTimeSec;
  let id = 1;
  while (cursor + (isDays + oosDays) * DAY <= lastTimeSec + 15 * DAY) {
    const isStart = cursor;
    const isEnd = isStart + isDays * DAY;
    const oosStart = isEnd;
    const oosEnd = Math.min(lastTimeSec + DAY, oosStart + oosDays * DAY);
    if (oosEnd - oosStart < 90 * DAY) break;
    const s1 = new Date(oosStart * 1000).toISOString().slice(0, 7);
    const s2 = new Date(oosEnd * 1000).toISOString().slice(0, 7);
    windows.push({
      windowId: id++,
      isStartSec: isStart,
      isEndSec: isEnd,
      oosStartSec: oosStart,
      oosEndSec: oosEnd,
      label: `W${id - 1}(${s1}..${s2})`,
    });
    cursor += oosDays * DAY;
  }
  return windows;
}

export interface YearlyBreakdown {
  year: number;
  summary: PerformanceSummary;
}

export function sliceYearlyPerformance(trades: readonly TradeRecord[]): YearlyBreakdown[] {
  const years = [2022, 2023, 2024, 2025, 2026];
  return years.map((year) => {
    const start = Date.UTC(year, 0, 1) / 1000;
    const end = Date.UTC(year + 1, 0, 1) / 1000;
    const sub = trades.filter((t) => t.entryTime >= start && t.entryTime < end);
    return { year, summary: summarizeTrades(sub, 1.0) };
  });
}

export function findIndexByTime(candles: readonly RichCandle[], targetSec: number): number {
  let lo = 0;
  let hi = candles.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (candles[mid].time < targetSec) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
