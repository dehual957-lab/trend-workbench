/**
 * Strict causal per-bar Chan-theory & workbench feature snapshot contract.
 * Shared between `build-chan-features.ts` (producer), `scan-workbench-factors.ts`,
 * and all strategy backtest engines (consumers).
 */
import type { ResearchInterval } from './common.ts';

export type ChanRegimeStateV2 =
  | 'R1_IMPULSE_TREND'
  | 'R2_SQUEEZE_COMPRESSION'
  | 'R3_WIDE_CHOP'
  | 'R4_STRUCTURAL_PULLBACK'
  | 'R5_CLIMAX_SHOCK';

export type Direction3 = 'long' | 'short' | 'neutral';
export type CenterPosition = 'ABOVE' | 'INSIDE' | 'BELOW' | 'NONE';

export interface BarChanFeature {
  /** Global index in the candle array */
  idx: number;
  /** Bar open timestamp in Unix seconds */
  time: number;
  close: number;
  atr14: number | null;
  atrPct: number | null;
  adx14: number | null;
  adxSlope3: number | null;
  diDir: Direction3;
  volPct252: number | null;
  bbwPct100: number | null;
  shockRatio: number | null;
  volRatio: number | null;
  takerBuyShare: number;
  takerBuyShareMa5: number;

  // Original workbench outputs (causal at bar idx)
  biasLong: number;
  biasShort: number;
  biasDir: Direction3;
  origRegime: 'trend' | 'range' | 'transition' | 'volatile' | 'insufficient';
  macdDif: number;
  macdDea: number;
  macdHist: number;
  macdDir: Direction3;

  // Confirmed segment & segment center
  segDir: Direction3;
  segCenterLow: number | null;
  segCenterHigh: number | null;
  segCenterStatus: 'active' | 'broken' | 'none';
  priceVsSegCenter: CenterPosition;

  // Confirmed stroke & stroke center (pen layer)
  lastConfirmedStrokeDir: Direction3;
  devStrokeDir: Direction3;
  devStrokeToPrice: number | null;
  devStrokeFromPrice: number | null;
  /** Bars since devStroke.confirmedAt (0 = just confirmed on this bar) */
  devStrokeConfirmLag: number | null;
  stkCenterLow: number | null;
  stkCenterHigh: number | null;
  stkCenterStatus: 'active' | 'broken' | 'none';
  stkCenterWidthAtr: number | null;
  stkCenterFormedAtGlobal: number | null;
  priceVsStkCenter: CenterPosition;

  // Leave pen & retest tracking relative to latest stroke center
  /** Whether a confirmed leave pen broke out of stkCenter by >= 0.5 ATR */
  stkLeaveSide: Direction3;
  stkLeaveExtreme: number | null;
  stkLeaveMaxVolRatio: number | null;
  /** True when devStroke is the first reverse pen after stkLeaveSide */
  isFirstRetestPen: boolean;
  /** Min close (for long) or max close (for short) during retest pen */
  retestWorstClose: number | null;
  /** Anchored VWAP from first breakout bar of stkCenter up to idx */
  breakoutVwap: number | null;
  aboveBreakoutVwap: boolean | null;

  // Divergences (segment native + upgraded causal normalized stroke divergence)
  segDivSide: Direction3;
  segDivKind: 'trend' | 'range' | 'none';
  stkDivSide: Direction3;
  stkDivKind: 'trend' | 'range' | 'none';
  stkDivAreaRatio: number | null;
  stkDivPeakRatio: number | null;
  stkDivExtreme: number | null;
  /** Bars since latest stroke divergence confirmedAt */
  stkDivConfirmLag: number | null;

  // Classic 2B / 2S candidate (retest after a recent stroke divergence without breaking extreme)
  twoBuySide: Direction3;
  twoBuyFirstExtreme: number | null;
  twoBuySecondExtreme: number | null;
  twoBuyRetestVolRatio: number | null;

  // Higher timeframe causal context (15m->1h, 1h->4h, 4h->1d)
  htfSegDir: Direction3;
  htfStkDir: Direction3;
  htfEmaDir: Direction3;
  /** Robust 3-factor higher bias score in [-3, +3] */
  htfRobustScore: number;
  htfRobustBias: Direction3;

  // Upgraded 5-state ChanRegimeRouter v2
  centerTopology: 'OUTSIDE_HOLD' | 'RETESTING_EDGE' | 'INSIDE_BOX';
  outsideSide: Direction3;
  regimeV2: ChanRegimeStateV2;
  regimeV2AllowedDir: 'long' | 'short' | 'both' | 'none';
  regimeV2Scale: number;
}

export interface FeatureDataset {
  schema: 'chan-research-features-v1';
  symbol: string;
  interval: ResearchInterval;
  higherInterval: ResearchInterval;
  windowSize: number;
  startIndex: number;
  generatedAt: string;
  repaintAuditPassed: boolean;
  repaintCheckedPoints: number;
  features: BarChanFeature[];
}
