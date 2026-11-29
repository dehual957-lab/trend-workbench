/**
 * 反事实结算（契约 §五 末段 / §三 训练账本沉淀）。
 *
 * 对每一条「没有下单」的决策（VETOED_BY_AI / REJECTED_BY_RISK / AI_FALLBACK_HOLD），
 * 满 24h 后用 Binance Futures 5m K 线回算「如果当时市价入场会怎样」：
 *   - 同根 K 线同时触及止损与止盈 → 按契约一律先止损（悲观口径）
 *   - 固定 16 bps 双边摩擦
 *   - 同时记 MFE / MAE（最大有利/不利偏移，bps），用于后续识别「否决对了但没赚到」
 *     与「否决错了、错过多大」两类样本
 * 这是量化 DeepSeek 相对原始策略 Alpha Lift 的分母。
 */
import type { Db } from '../db/client.ts';
import { pendingSettlements, settleDecision, type DecisionRow } from '../db/ledger.ts';
import { systemTraceId, upsertDecisionAudit } from '../db/audit.ts';
import type { BrokerAdapter, Kline } from '../brokers/types.ts';
import { describeError } from '../execution/engine.ts';

export const FIVE_MINUTES_MS = 5 * 60 * 1000;
export const HOURS_24_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_ROUND_TRIP_COST_BPS = 16;

export type CounterfactualOutcome = 'TP1' | 'TP2' | 'STOP' | 'TIMEOUT';

export interface CounterfactualSimulationInput {
  direction: 'LONG' | 'SHORT';
  entryPrice: number;
  stopPrice: number;
  tp1: number;
  tp2: number | null;
  /** 5m K 线，升序，仅包含 closed=true */
  bars: Kline[];
  /** 双边摩擦，bps（契约默认 16） */
  roundTripCostBps?: number;
}

export interface CounterfactualSimulationResult {
  outcome: CounterfactualOutcome;
  exitPrice: number;
  grossPnlBps: number;
  netPnlBps: number;
  mfeBps: number;
  maeBps: number;
  barsHeld: number;
  /** 是否发生「同一根 K 线双触」 */
  doubleTouch: boolean;
}

export function simulateCounterfactual(input: CounterfactualSimulationInput): CounterfactualSimulationResult {
  const costBps = input.roundTripCostBps ?? DEFAULT_ROUND_TRIP_COST_BPS;
  const long = input.direction === 'LONG';
  const entry = input.entryPrice;
  let mfeBps = 0;
  let maeBps = 0;
  let barsHeld = 0;
  let doubleTouch = false;

  for (const bar of input.bars) {
    if (bar.closed !== true) break;
    barsHeld += 1;
    const favorablePrice = long ? bar.high : bar.low;
    const adversePrice = long ? bar.low : bar.high;
    const favorableBps = (long ? favorablePrice - entry : entry - favorablePrice) / entry * 10_000;
    const adverseBps = (long ? entry - adversePrice : adversePrice - entry) / entry * 10_000;
    if (favorableBps > mfeBps) mfeBps = favorableBps;
    if (adverseBps > maeBps) maeBps = adverseBps;

    const hitStop = long ? bar.low <= input.stopPrice : bar.high >= input.stopPrice;
    const hitTp1 = long ? bar.high >= input.tp1 : bar.low <= input.tp1;
    const hitTp2 = input.tp2 !== null && (long ? bar.high >= input.tp2 : bar.low <= input.tp2);

    if (hitStop) {
      // 同根双触：契约要求按先止损处理，不给改善
      doubleTouch = hitTp1 || hitTp2;
      const gross = ((long ? input.stopPrice - entry : entry - input.stopPrice) / entry) * 10_000;
      return { outcome: 'STOP', exitPrice: input.stopPrice, grossPnlBps: gross, netPnlBps: gross - costBps, mfeBps, maeBps, barsHeld, doubleTouch };
    }
    if (hitTp2 && input.tp2 !== null) {
      const gross = ((long ? input.tp2 - entry : entry - input.tp2) / entry) * 10_000;
      return { outcome: 'TP2', exitPrice: input.tp2, grossPnlBps: gross, netPnlBps: gross - costBps, mfeBps, maeBps, barsHeld, doubleTouch };
    }
    if (hitTp1) {
      const gross = ((long ? input.tp1 - entry : entry - input.tp1) / entry) * 10_000;
      return { outcome: 'TP1', exitPrice: input.tp1, grossPnlBps: gross, netPnlBps: gross - costBps, mfeBps, maeBps, barsHeld, doubleTouch };
    }
  }

  const last = input.bars.at(-1);
  const exitPrice = last?.close ?? entry;
  const gross = ((long ? exitPrice - entry : entry - exitPrice) / entry) * 10_000;
  return { outcome: 'TIMEOUT', exitPrice, grossPnlBps: gross, netPnlBps: gross - costBps, mfeBps, maeBps, barsHeld, doubleTouch };
}

/** 决策 → 反事实入场参数。entry 用快照里的盘口中轴（等价于「当时市价入场」）。 */
export function counterfactualInputFromDecision(row: DecisionRow): {
  direction: 'LONG' | 'SHORT';
  entryPrice: number;
  stopPrice: number;
  tp1: number;
  tp2: number | null;
} | null {
  const direction = row.plan_direction === 'SHORT' ? 'SHORT' : row.plan_direction === 'LONG' ? 'LONG' : null;
  if (!direction) return null;
  let entryPrice = row.plan_entry_mid;
  try {
    const snapshot = JSON.parse(row.input_snapshot_json) as {
      marketMicrostructure?: { bestBid?: number; bestAsk?: number };
    };
    const bid = Number(snapshot.marketMicrostructure?.bestBid);
    const ask = Number(snapshot.marketMicrostructure?.bestAsk);
    if (Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > 0) entryPrice = (bid + ask) / 2;
  } catch {
    /* 快照损坏时退回计划入场中轴 */
  }
  if (!(entryPrice > 0) || !(row.plan_stop_loss > 0) || !(row.plan_tp1 > 0)) return null;
  return { direction, entryPrice, stopPrice: row.plan_stop_loss, tp1: row.plan_tp1, tp2: row.plan_tp2 };
}

export interface CounterfactualDeps {
  db: Db;
  broker: BrokerAdapter;
  clock?: () => number;
  logger?: (line: string) => void;
  settleAfterHours?: number;
  roundTripCostBps?: number;
  limit?: number;
}

export interface CounterfactualReport {
  scanned: number;
  settled: number;
  skipped: Array<{ id: number; reason: string }>;
  rows: Array<{ id: number; symbol: string; outcome: CounterfactualOutcome; netPnlBps: number; mfeBps: number; maeBps: number }>;
}

export class CounterfactualSettler {
  private readonly deps: CounterfactualDeps;
  private readonly clock: () => number;
  private readonly log: (line: string) => void;

  constructor(deps: CounterfactualDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? (() => Date.now());
    this.log = deps.logger ?? (() => {});
  }

  async runOnce(): Promise<CounterfactualReport> {
    const nowMs = this.clock();
    const settleAfterMs = (this.deps.settleAfterHours ?? 24) * 3_600_000;
    const rows = pendingSettlements(this.deps.db, nowMs, settleAfterMs, this.deps.limit ?? 50);
    const report: CounterfactualReport = { scanned: rows.length, settled: 0, skipped: [], rows: [] };
    for (const row of rows) {
      const input = counterfactualInputFromDecision(row);
      if (!input) {
        report.skipped.push({ id: row.id, reason: '快照/计划字段不可用' });
        continue;
      }
      const endTimeMs = row.closed_bar_time_ms + HOURS_24_MS;
      let bars: Kline[];
      try {
        bars = await this.deps.broker.getKlines(row.symbol, '5m', 288, endTimeMs);
      } catch (error) {
        report.skipped.push({ id: row.id, reason: `拉取 5m K 线失败: ${describeError(error)}` });
        continue;
      }
      const closed = bars.filter((bar) => bar.closed === true && bar.time * 1000 >= row.closed_bar_time_ms);
      if (closed.length < 12) {
        report.skipped.push({ id: row.id, reason: `可用 5m K 线不足（${closed.length} 根）` });
        continue;
      }
      const simulation = simulateCounterfactual({
        ...input,
        bars: closed,
        roundTripCostBps: this.deps.roundTripCostBps ?? DEFAULT_ROUND_TRIP_COST_BPS,
      });
      settleDecision(this.deps.db, row.id, {
        labelSource: 'COUNTERFACTUAL',
        netPnlBps: round2(simulation.netPnlBps),
        mfeBps: round2(simulation.mfeBps),
        maeBps: round2(simulation.maeBps),
        settledAtMs: nowMs,
      });
      upsertDecisionAudit(
        this.deps.db,
        {
          decisionId: row.id,
          traceId: row.trace_id ?? systemTraceId('COUNTERFACTUAL', nowMs),
          counterfactualOutcome: simulation.outcome,
        },
        nowMs,
      );
      report.settled += 1;
      report.rows.push({
        id: row.id,
        symbol: row.symbol,
        outcome: simulation.outcome,
        netPnlBps: round2(simulation.netPnlBps),
        mfeBps: round2(simulation.mfeBps),
        maeBps: round2(simulation.maeBps),
      });
    }
    this.log(`[counterfactual] 扫描 ${report.scanned} 条，结算 ${report.settled} 条，跳过 ${report.skipped.length} 条`);
    return report;
  }
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
