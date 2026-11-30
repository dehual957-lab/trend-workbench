/**
 * 实盘引擎状态只读视图（给看板用）。
 *
 * 只做一件事：以 readOnly 打开引擎的 SQLite，读出健康、持仓、最近决策与盈亏，
 * 组装成前端可直接渲染的 JSON。任何异常都返回 available:false，绝不写入引擎库。
 */
import { existsSync } from 'node:fs';

const OPEN_STATES = ['PENDING_SUBMIT', 'ENTRY_FILLED', 'EXIT_PROTECTED', 'ERROR_RECONCILE'];
const RECENT_LIMIT = 20;
const REASONING_LIMIT = 200;

function utcDayStart(ms) {
  return Math.floor(ms / 86_400_000) * 86_400_000;
}

function utcDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function clip(value, limit) {
  const text = typeof value === 'string' ? value : '';
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/**
 * @param {string | null | undefined} dbPath
 * @param {{ nowMs?: number, sqlite?: typeof import('node:sqlite') }} [options]
 */
export async function readEngineStatus(dbPath, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  if (!dbPath) return { available: false, reason: 'ENGINE_DB_NOT_CONFIGURED' };
  if (!existsSync(dbPath)) return { available: false, reason: 'ENGINE_DB_NOT_FOUND' };

  let sqlite;
  try {
    sqlite = options.sqlite ?? (await import('node:sqlite'));
  } catch (error) {
    return { available: false, reason: 'SQLITE_UNAVAILABLE', detail: error?.message ?? String(error) };
  }

  let db;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
  } catch (error) {
    return { available: false, reason: 'ENGINE_DB_UNREADABLE', detail: error?.message ?? String(error) };
  }

  try {
    const health = db
      .prepare('SELECT feed_status, reconcile_status, last_scan_ms, last_reconcile_ms, last_error, updated_at_ms FROM engine_health WHERE id = 1')
      .get();

    const openRows = db
      .prepare(
        `SELECT t.id, t.symbol, t.side, t.state, t.mode, t.net_filled_qty, t.avg_entry_price,
                t.planned_entry, t.planned_stop, t.planned_tp1, t.risk_usd, t.created_at_ms, t.updated_at_ms,
                d.ai_tp_mode AS tp_mode
           FROM trade_intents t
           LEFT JOIN ai_decisions d ON d.id = t.decision_id
          WHERE t.state IN (${OPEN_STATES.map(() => '?').join(',')})
          ORDER BY t.id DESC`,
      )
      .all(...OPEN_STATES);

    const decisionRows = db
      .prepare(
        `SELECT id, symbol, closed_bar_time_ms, ai_action, ai_confidence, final_gate_status,
                reject_reason, ai_reasoning, net_pnl_bps, label_source, created_at_ms
           FROM ai_decisions
          ORDER BY id DESC
          LIMIT ?`,
      )
      .all(RECENT_LIMIT);

    const dayStart = utcDayStart(nowMs);
    const today = db
      .prepare(
        `SELECT COUNT(*) AS closed_count,
                COALESCE(SUM(realized_pnl_usd), 0) AS pnl,
                COALESCE(SUM(CASE WHEN realized_pnl_usd > 0 THEN 1 ELSE 0 END), 0) AS wins,
                COALESCE(SUM(CASE WHEN realized_pnl_usd < 0 THEN 1 ELSE 0 END), 0) AS losses
           FROM trade_intents
          WHERE state = 'CLOSED' AND updated_at_ms >= ?`,
      )
      .get(dayStart);

    const allTime = db
      .prepare(
        `SELECT COUNT(*) AS closed_count, COALESCE(SUM(realized_pnl_usd), 0) AS pnl
           FROM trade_intents WHERE state = 'CLOSED'`,
      )
      .get();

    return {
      available: true,
      generatedAt: nowMs,
      health: {
        feedStatus: health?.feed_status ?? 'UNKNOWN',
        reconcileStatus: health?.reconcile_status ?? 'UNKNOWN',
        lastScanMs: health?.last_scan_ms ?? null,
        lastReconcileMs: health?.last_reconcile_ms ?? null,
        lastError: health?.last_error ?? null,
        updatedAtMs: health?.updated_at_ms ?? null,
        staleMs: health?.updated_at_ms ? Math.max(0, nowMs - health.updated_at_ms) : null,
      },
      openPositions: openRows.map((row) => ({
        id: row.id,
        symbol: row.symbol,
        side: row.side,
        state: row.state,
        mode: row.mode,
        qty: row.net_filled_qty,
        entryPrice: row.avg_entry_price ?? row.planned_entry,
        stopPrice: row.planned_stop,
        tp1: row.planned_tp1,
        riskUsd: row.risk_usd,
        tpMode: row.tp_mode ?? null,
        createdAtMs: row.created_at_ms,
        updatedAtMs: row.updated_at_ms,
      })),
      recentDecisions: decisionRows.map((row) => ({
        id: row.id,
        symbol: row.symbol,
        closedBarTimeMs: row.closed_bar_time_ms,
        action: row.ai_action,
        confidence: row.ai_confidence,
        gateStatus: row.final_gate_status,
        rejectReason: row.reject_reason,
        reasoning: clip(row.ai_reasoning, REASONING_LIMIT),
        netPnlBps: row.net_pnl_bps,
        labelSource: row.label_source,
        createdAtMs: row.created_at_ms,
      })),
      today: {
        date: utcDate(nowMs),
        realizedPnlUsd: Number(today?.pnl ?? 0),
        closedCount: Number(today?.closed_count ?? 0),
        wins: Number(today?.wins ?? 0),
        losses: Number(today?.losses ?? 0),
      },
      allTime: {
        closedCount: Number(allTime?.closed_count ?? 0),
        realizedPnlUsd: Number(allTime?.pnl ?? 0),
      },
    };
  } catch (error) {
    return { available: false, reason: 'ENGINE_DB_ERROR', detail: error?.message ?? String(error) };
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}