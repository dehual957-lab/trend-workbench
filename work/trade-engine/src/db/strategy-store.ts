/**
 * 多策略运行态配置覆盖持久化 & 实盘分策略真实归因统计。
 *
 * 所有实盘指标直接从 trade_intents + broker_orders 聚合，不掺杂任何模拟假设：
 *   - 实盘笔数、持仓中数量、胜率、真实净盈亏、手续费、资金费、盈亏比 (PF)、平均入场滑点 (bps)。
 */
import type { Db } from './client.ts';
import {
  ALL_MULTI_STRATEGY_IDS,
  type MultiStrategyId,
  type StrategyPresetId,
  type StrategyRoutingMode,
} from '../strategy/archetype.ts';

export interface SymbolStrategyOverride {
  enabled?: boolean;
  strategies?: MultiStrategyId[];
}

export interface RuntimeStrategyOverrides {
  preset: StrategyPresetId | null;
  routingMode: StrategyRoutingMode;
  enabledStrategies: MultiStrategyId[];
  symbolOverrides: Record<string, SymbolStrategyOverride>;
  updatedAtMs: number;
}

interface OverrideRow {
  id: number;
  preset: string | null;
  routing_mode: string;
  enabled_strategies_json: string;
  symbol_overrides_json: string;
  updated_at_ms: number;
}

const VALID_STRAT_SET = new Set<string>(ALL_MULTI_STRATEGY_IDS);

function sanitizeStrategies(raw: unknown): MultiStrategyId[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<MultiStrategyId>();
  for (const item of raw) {
    if (typeof item === 'string' && VALID_STRAT_SET.has(item)) {
      seen.add(item as MultiStrategyId);
    }
  }
  return [...seen];
}

export function readStrategyOverrides(db: Db): RuntimeStrategyOverrides | null {
  try {
    const row = db.get<OverrideRow>('SELECT * FROM runtime_strategy_overrides WHERE id = 1');
    if (!row) return null;
    const enabled = sanitizeStrategies(JSON.parse(row.enabled_strategies_json));
    const parsedOverrides = JSON.parse(row.symbol_overrides_json || '{}') as Record<string, SymbolStrategyOverride>;
    const cleanOverrides: Record<string, SymbolStrategyOverride> = {};
    if (parsedOverrides && typeof parsedOverrides === 'object') {
      for (const [sym, val] of Object.entries(parsedOverrides)) {
        if (!val || typeof val !== 'object') continue;
        const entry: SymbolStrategyOverride = {};
        if (typeof val.enabled === 'boolean') entry.enabled = val.enabled;
        if (Array.isArray(val.strategies)) entry.strategies = sanitizeStrategies(val.strategies);
        cleanOverrides[sym] = entry;
      }
    }
    const mode: StrategyRoutingMode = row.routing_mode === 'MANUAL_MATRIX' ? 'MANUAL_MATRIX' : 'ARCHETYPE_AUTO';
    const preset: StrategyPresetId | null =
      row.preset === 'M3_QUAD' || row.preset === 'M2_TRIPLE' || row.preset === 'M1_4H_DUAL' ? row.preset : null;
    return {
      preset,
      routingMode: mode,
      enabledStrategies: enabled,
      symbolOverrides: cleanOverrides,
      updatedAtMs: Number(row.updated_at_ms),
    };
  } catch {
    return null;
  }
}

export function writeStrategyOverrides(
  db: Db,
  input: {
    preset: StrategyPresetId | null;
    routingMode: StrategyRoutingMode;
    enabledStrategies: readonly MultiStrategyId[];
    symbolOverrides: Record<string, SymbolStrategyOverride>;
    nowMs: number;
  },
): RuntimeStrategyOverrides {
  const cleanEnabled = sanitizeStrategies(input.enabledStrategies);
  db.run(
    `INSERT INTO runtime_strategy_overrides (id, preset, routing_mode, enabled_strategies_json, symbol_overrides_json, updated_at_ms)
     VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       preset = excluded.preset,
       routing_mode = excluded.routing_mode,
       enabled_strategies_json = excluded.enabled_strategies_json,
       symbol_overrides_json = excluded.symbol_overrides_json,
       updated_at_ms = excluded.updated_at_ms`,
    [
      input.preset,
      input.routingMode,
      JSON.stringify(cleanEnabled),
      JSON.stringify(input.symbolOverrides),
      input.nowMs,
    ],
  );
  return {
    preset: input.preset,
    routingMode: input.routingMode,
    enabledStrategies: cleanEnabled,
    symbolOverrides: input.symbolOverrides,
    updatedAtMs: input.nowMs,
  };
}

export interface LiveStrategyPerformance {
  strategyId: string;
  closedTrades: number;
  openPositions: number;
  wins: number;
  losses: number;
  winRatePct: number | null;
  realizedPnlUsd: number;
  realizedFeeUsd: number;
  realizedFundingUsd: number;
  profitFactor: number | null;
  avgEntrySlippageBps: number | null;
  lastTradeAtMs: number | null;
}

interface IntentAttrRow {
  strategy_id: string | null;
  model_id: string | null;
  side: string;
  state: string;
  planned_entry: number;
  avg_entry_price: number | null;
  realized_pnl_usd: number | null;
  realized_fee_usd: number | null;
  realized_funding_usd: number | null;
  updated_at_ms: number;
}

function inferStrategyId(row: IntentAttrRow): string {
  if (row.strategy_id && row.strategy_id.trim()) return row.strategy_id.trim();
  const model = row.model_id ?? '';
  if (model.includes('chan_pullback_p1_4h')) return 'chan_pullback_p1_4h';
  if (model.includes('chan_mtf_c4_1h')) return 'chan_mtf_c4_1h';
  if (model.includes('impulse_f1_1h')) return 'impulse_f1_1h';
  if (model.includes('chan_trend_c1_4h')) return 'chan_trend_c1_4h';
  if (model.includes('donchian_trend_4h')) return 'donchian_trend_4h';
  return 'chan_trend_c1_4h';
}

export function computeLiveStrategyAttribution(db: Db): Record<string, LiveStrategyPerformance> {
  const rows = db.all<IntentAttrRow>(
    `SELECT ti.strategy_id, d.model_id, ti.side, ti.state, ti.planned_entry, ti.avg_entry_price,
            ti.realized_pnl_usd, ti.realized_fee_usd, ti.realized_funding_usd, ti.updated_at_ms
       FROM trade_intents ti
       LEFT JOIN ai_decisions d ON d.id = ti.decision_id`,
  );

  const buckets = new Map<
    string,
    {
      closedTrades: number;
      openPositions: number;
      wins: number;
      losses: number;
      pnl: number;
      fee: number;
      funding: number;
      grossWin: number;
      grossLoss: number;
      slipSum: number;
      slipCount: number;
      lastAt: number | null;
    }
  >();

  for (const id of ALL_MULTI_STRATEGY_IDS) {
    buckets.set(id, {
      closedTrades: 0,
      openPositions: 0,
      wins: 0,
      losses: 0,
      pnl: 0,
      fee: 0,
      funding: 0,
      grossWin: 0,
      grossLoss: 0,
      slipSum: 0,
      slipCount: 0,
      lastAt: null,
    });
  }

  for (const row of rows) {
    const sid = inferStrategyId(row);
    const b = buckets.get(sid) ?? {
      closedTrades: 0,
      openPositions: 0,
      wins: 0,
      losses: 0,
      pnl: 0,
      fee: 0,
      funding: 0,
      grossWin: 0,
      grossLoss: 0,
      slipSum: 0,
      slipCount: 0,
      lastAt: null,
    };
    buckets.set(sid, b);

    if (row.avg_entry_price && row.planned_entry > 0) {
      // 正数表示不利滑点（买贵/卖便宜），负数表示有利滑点
      const slipBps =
        row.side === 'BUY'
          ? ((row.avg_entry_price - row.planned_entry) / row.planned_entry) * 10_000
          : ((row.planned_entry - row.avg_entry_price) / row.planned_entry) * 10_000;
      if (Number.isFinite(slipBps)) {
        b.slipSum += slipBps;
        b.slipCount++;
      }
    }

    if (row.state === 'PENDING_SUBMIT' || row.state === 'ENTRY_FILLED' || row.state === 'EXIT_PROTECTED' || row.state === 'ERROR_RECONCILE') {
      b.openPositions++;
    } else if (row.state === 'CLOSED') {
      b.closedTrades++;
      const pnl = Number(row.realized_pnl_usd ?? 0);
      const fee = Number(row.realized_fee_usd ?? 0);
      const funding = Number(row.realized_funding_usd ?? 0);
      b.pnl += pnl;
      b.fee += fee;
      b.funding += funding;
      if (pnl > 0) {
        b.wins++;
        b.grossWin += pnl;
      } else if (pnl < 0) {
        b.losses++;
        b.grossLoss += Math.abs(pnl);
      }
      if (b.lastAt === null || row.updated_at_ms > b.lastAt) {
        b.lastAt = row.updated_at_ms;
      }
    }
  }

  const out: Record<string, LiveStrategyPerformance> = {};
  for (const [sid, b] of buckets.entries()) {
    out[sid] = {
      strategyId: sid,
      closedTrades: b.closedTrades,
      openPositions: b.openPositions,
      wins: b.wins,
      losses: b.losses,
      winRatePct: b.closedTrades > 0 ? Number(((b.wins / b.closedTrades) * 100).toFixed(1)) : null,
      realizedPnlUsd: Number(b.pnl.toFixed(4)),
      realizedFeeUsd: Number(b.fee.toFixed(4)),
      realizedFundingUsd: Number(b.funding.toFixed(4)),
      profitFactor: b.grossLoss > 1e-9 ? Number((b.grossWin / b.grossLoss).toFixed(2)) : b.grossWin > 0 ? 99 : null,
      avgEntrySlippageBps: b.slipCount > 0 ? Number((b.slipSum / b.slipCount).toFixed(2)) : null,
      lastTradeAtMs: b.lastAt,
    };
  }
  return out;
}
