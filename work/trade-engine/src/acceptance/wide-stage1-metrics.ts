/**
 * 宽池 PORT_B 阶段 1（0~72h 测试网 / PAPER 验机）四项硬指标聚合器。
 *
 * 数据来源（全部只读）：
 *   - reconcile_reports.summary_json.nakedRecoveries → 裸仓恢复时长；
 *   - engine_events(kind=WIDE_STOP_SYNC_FAILED)        → 灾难止损挂单失败（-4120/-2019 等）；
 *   - position_events.slippage_bps                     → GTX/市价实际滑点；
 *   - rebalance_batches                                → 调仓批次、完整率、执行单数；
 *   - portfolio_positions                              → 当前持仓保护完整度。
 *
 * 验收线（契约阶段 1）：
 *   1. 裸仓 > 5s 的次数 = 0；
 *   2. 未处理的止损同步失败（含 -4120/-2019）= 0；
 *   3. 滑点中位数 ≤ 12 bps（样本 ≥ 30 才判定，否则记 WARN）；
 *   4. 存在已完成的调仓批次（否则没有可验收样本）。
 */
import type { Db } from '../db/client.ts';

export const DEFAULT_NAKED_VIOLATION_MS = 5_000;
export const DEFAULT_MAX_SLIPPAGE_MEDIAN_BPS = 12;
export const DEFAULT_MIN_SLIPPAGE_SAMPLES = 30;
/** P0-D：计划单的最低成交完成率（成交 / 计划）。 */
export const DEFAULT_MIN_EXECUTION_COMPLETION_RATIO = 0.8;
/** P0-D：调仓批次的最低候选池完整率。 */
export const DEFAULT_MIN_FRESHNESS_RATIO = 0.95;
export const DEFAULT_WINDOW_HOURS = 72;

export interface WideStage1MetricOptions {
  nowMs?: number;
  windowHours?: number;
  nakedViolationMs?: number;
  maxSlippageMedianBps?: number;
  minSlippageSamples?: number;
  minExecutionCompletionRatio?: number;
  minFreshnessRatio?: number;
  /** 算仓基准（配置层 accountEquityUsd）。缺省时 equity 段全部为 null。 */
  accountEquityUsd?: number;
  /** 下单名义硬上限；null/缺省表示不封顶。 */
  equityCapUsd?: number | null;
  /** 组合 ID（= configVersion）；缺省时从持仓/事件表推断。 */
  portfolioId?: string;
}

export interface StopSyncFailureDetail {
  atMs: number;
  symbol: string;
  direction: string | null;
  code: string | null;
  message: string | null;
  unhandled: boolean;
}

export interface WideStage1Metrics {
  generatedAtMs: number;
  windowHours: number;
  fromMs: number;
  applicable: boolean;
  tables: {
    wideLedger: boolean;
    reconcileReports: boolean;
    engineEvents: boolean;
  };
  reconcile: {
    total: number;
    dirty: number;
    nakedRecoveries: number;
    nakedViolations: number;
    maxNakedMs: number | null;
  };
  stopSyncFailures: {
    total: number;
    unhandled: number;
    byCode: Record<string, number>;
    recent: StopSyncFailureDetail[];
  };
  slippage: {
    samples: number;
    medianAbsBps: number | null;
    p90AbsBps: number | null;
    maxAbsBps: number | null;
  };
  batches: {
    total: number;
    done: number;
    aborted: number;
    executedOrders: number;
    plannedOrders: number;
    minFreshnessRatio: number | null;
    latestBarCloseMs: number | null;
  };
  /** 以 execution_orders 为真源的真实提交质量（P0-D 修正）。 */
  executionOrders: {
    submitted: number;
    errors: number;
    unknown: number;
    rejectedGtx: number;
    errorCodes: Record<string, number>;
  };
  positions: {
    open: number;
    missingActiveStop: number;
  };
  /**
   * 权益口径（对应 wide-runner 的 resolveMtmEquityUsd / resolveSizingEquityUsd）。
   * mtmEquityUsd 供波动率与硬熔断；sizingEquityUsd 是真正用于目标名义的预算（受 equityCapUsd 封顶）。
   * 两者分离后，「净值涨了但仓位没涨」在日报里可见。
   */
  equity: {
    portfolioId: string | null;
    accountEquityUsd: number | null;
    realizedDeltaUsd: number | null;
    unrealizedPnlUsd: number | null;
    mtmEquityUsd: number | null;
    sizingEquityUsd: number | null;
    equityCapUsd: number | null;
    /** sizing 是否已被 equityCapUsd 封顶（true 表示当前不随净值复利）。 */
    sizingCapped: boolean | null;
  };
  /**
   * 敞口与 P&L 分解：用来识别「伪分散」（空头簇）与成本侵蚀。
   * netUsd 为带符号净敞口（LONG 为正、SHORT 为负）。
   */
  exposure: {
    openPositions: number;
    grossUsd: number | null;
    netUsd: number | null;
    /** 空头名义占总毛敞口的百分比。 */
    shortSharePct: number | null;
    realizedSignalPnlUsd: number | null;
    realizedFeeUsd: number | null;
    realizedFundingUsd: number | null;
    /** 按 position_events 的 slippage_bps 估算的滑点成本（绝对值）。 */
    estimatedSlippageCostUsd: number | null;
  };
  verdict: {
    pass: boolean;
    thresholds: {
      nakedViolationMs: number;
      maxSlippageMedianBps: number;
      minSlippageSamples: number;
      minExecutionCompletionRatio: number;
      minFreshnessRatio: number;
    };
    failures: string[];
    warnings: string[];
  };
}

function hasTable(db: Db, name: string): boolean {
  return Boolean(
    db.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name]),
  );
}

function parseJson<T>(text: unknown): T | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function percentileAbs(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].map((value) => Math.abs(value)).sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? null;
}

/** 中位数：偶数样本取中间两个的均值（与 pandas/numpy 口径一致）。 */
function medianAbs(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].map((value) => Math.abs(value)).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

export function computeWideStage1Metrics(
  db: Db,
  options: WideStage1MetricOptions = {},
): WideStage1Metrics {
  const nowMs = options.nowMs ?? Date.now();
  const windowHours = Math.max(1, Math.trunc(options.windowHours ?? DEFAULT_WINDOW_HOURS));
  const fromMs = nowMs - windowHours * 3_600_000;
  const thresholds = {
    nakedViolationMs: options.nakedViolationMs ?? DEFAULT_NAKED_VIOLATION_MS,
    maxSlippageMedianBps: options.maxSlippageMedianBps ?? DEFAULT_MAX_SLIPPAGE_MEDIAN_BPS,
    minSlippageSamples: options.minSlippageSamples ?? DEFAULT_MIN_SLIPPAGE_SAMPLES,
    minExecutionCompletionRatio:
      options.minExecutionCompletionRatio ?? DEFAULT_MIN_EXECUTION_COMPLETION_RATIO,
    minFreshnessRatio: options.minFreshnessRatio ?? DEFAULT_MIN_FRESHNESS_RATIO,
  };

  const tables = {
    wideLedger: hasTable(db, 'portfolio_positions') && hasTable(db, 'rebalance_batches'),
    reconcileReports: hasTable(db, 'reconcile_reports'),
    engineEvents: hasTable(db, 'engine_events'),
  };

  const failures: string[] = [];
  const warnings: string[] = [];

  // ── 1. 裸仓恢复 ─────────────────────────────────────────────────────
  let reconcileTotal = 0;
  let reconcileDirty = 0;
  let nakedRecoveries = 0;
  let nakedViolations = 0;
  let maxNakedMs: number | null = null;
  if (tables.reconcileReports) {
    const rows = db.all<{ clean: number; summary_json: string | null }>(
      'SELECT clean, summary_json FROM reconcile_reports WHERE started_at_ms >= ?',
      [fromMs],
    );
    reconcileTotal = rows.length;
    for (const row of rows) {
      if (Number(row.clean) === 0) reconcileDirty += 1;
      const summary = parseJson<{ nakedRecoveries?: Array<{ nakedMs?: number }> }>(row.summary_json);
      for (const item of summary?.nakedRecoveries ?? []) {
        if (typeof item.nakedMs !== 'number' || !Number.isFinite(item.nakedMs)) continue;
        nakedRecoveries += 1;
        if (maxNakedMs === null || item.nakedMs > maxNakedMs) maxNakedMs = item.nakedMs;
        if (item.nakedMs > thresholds.nakedViolationMs) nakedViolations += 1;
      }
    }
  } else {
    warnings.push('reconcile_reports 表不存在，无法验收裸仓指标');
  }
  if (nakedViolations > 0) failures.push(`naked_gt_${thresholds.nakedViolationMs}ms=${nakedViolations}`);
  // P0-D：对账健康必须是放行证据，不能只是输出字段
  if (tables.reconcileReports) {
    if (reconcileTotal === 0) failures.push('reconcile_reports_empty');
    if (reconcileDirty > 0) failures.push(`reconcile_dirty=${reconcileDirty}`);
  }

  // ── 2. 止损同步失败（-4120/-2019 等）────────────────────────────────
  const openPositions = tables.wideLedger
    ? db.all<{ symbol: string; direction: string; stop_state: string; active_stop_client_id: string | null }>(
      `SELECT symbol, direction, stop_state, active_stop_client_id
         FROM portfolio_positions WHERE status IN ('OPEN','CLOSING')`,
    )
    : [];
  const positionKey = (symbol: string, direction: string | null): string => `${symbol}|${direction ?? ''}`;
  const openByKey = new Map(openPositions.map((row) => [positionKey(row.symbol, row.direction), row]));

  const stopFailures: StopSyncFailureDetail[] = [];
  let unhandledStopFailures = 0;
  const byCode: Record<string, number> = {};
  if (tables.engineEvents) {
    const rows = db.all<{ at_ms: number; symbol: string | null; detail_json: string | null }>(
      `SELECT at_ms, symbol, detail_json FROM engine_events
        WHERE kind = 'WIDE_STOP_SYNC_FAILED' AND at_ms >= ?
        ORDER BY at_ms ASC, id ASC`,
      [fromMs],
    );
    for (const row of rows) {
      const detail = parseJson<{ direction?: string; code?: string | number | null; message?: string }>(
        row.detail_json,
      );
      const code = detail?.code === null || detail?.code === undefined ? null : String(detail.code);
      if (code) byCode[code] = (byCode[code] ?? 0) + 1;
      const direction = detail?.direction ?? null;
      const pos = row.symbol ? openByKey.get(positionKey(row.symbol, direction)) : undefined;
      // 已平仓/换向（无对应持仓）视为已解除；持仓仍开但止损未 ACTIVE 才计“未处理”。
      const unhandled = Boolean(pos && (pos.stop_state !== 'ACTIVE' || !pos.active_stop_client_id));
      if (unhandled) unhandledStopFailures += 1;
      stopFailures.push({
        atMs: Number(row.at_ms),
        symbol: row.symbol ?? 'UNKNOWN',
        direction,
        code,
        message: detail?.message ?? null,
        unhandled,
      });
    }
  } else {
    warnings.push('engine_events 表不存在，无法验收止损同步失败');
  }
  if (openPositions.length > 0 && !tables.engineEvents) {
    warnings.push('无法排除历史止损失败，engine_events 缺失');
  }
  if (unhandledStopFailures > 0) failures.push(`unhandled_stop_sync_failures=${unhandledStopFailures}`);

  // ── 3. 实际滑点 ─────────────────────────────────────────────────────
  let slippageSamples: number[] = [];
  if (tables.wideLedger) {
    const rows = db.all<{ slippage_bps: number | null }>(
      `SELECT slippage_bps FROM position_events
        WHERE created_at_ms >= ? AND slippage_bps IS NOT NULL`,
      [fromMs],
    );
    slippageSamples = rows
      .map((row) => row.slippage_bps)
      .filter((value): value is number => value !== null && Number.isFinite(value))
      .map((value) => Math.abs(value));
  }
  const medianAbsBps = medianAbs(slippageSamples);
  const p90AbsBps = percentileAbs(slippageSamples, 90);
  const maxAbsBps = slippageSamples.length > 0 ? Math.max(...slippageSamples) : null;
  if (slippageSamples.length < thresholds.minSlippageSamples) {
    // P0-D：样本不足 = 没有取得放行证据，必须判 FAIL（旧实现只给 warning）
    failures.push(`slippage_samples=${slippageSamples.length}<${thresholds.minSlippageSamples}`);
  } else if (medianAbsBps !== null && medianAbsBps > thresholds.maxSlippageMedianBps) {
    failures.push(
      `slippage_median=${medianAbsBps.toFixed(2)}bps>${thresholds.maxSlippageMedianBps}bps`,
    );
  }

  // ── 4. 调仓批次与持仓保护 ──────────────────────────────────────────
  let batchTotal = 0;
  let doneBatches = 0;
  let abortedBatches = 0;
  let executedOrders = 0;
  let plannedOrders = 0;
  let minFreshnessRatio: number | null = null;
  let latestBarCloseMs: number | null = null;
  if (tables.wideLedger) {
    const batches = db.all<{
      phase: string;
      planned_orders: number;
      executed_orders: number;
      freshness_ratio: number;
      bar_close_ms: number;
    }>(
      `SELECT phase, planned_orders, executed_orders, freshness_ratio, bar_close_ms
         FROM rebalance_batches WHERE updated_at_ms >= ?`,
      [fromMs],
    );
    batchTotal = batches.length;
    for (const batch of batches) {
      if (batch.phase === 'DONE') doneBatches += 1;
      if (batch.phase === 'ABORTED') abortedBatches += 1;
      plannedOrders += Number(batch.planned_orders ?? 0);
      executedOrders += Number(batch.executed_orders ?? 0);
      if (batch.phase === 'DONE' && Number.isFinite(batch.freshness_ratio)) {
        minFreshnessRatio =
          minFreshnessRatio === null
            ? Number(batch.freshness_ratio)
            : Math.min(minFreshnessRatio, Number(batch.freshness_ratio));
      }
      if (latestBarCloseMs === null || Number(batch.bar_close_ms) > latestBarCloseMs) {
        latestBarCloseMs = Number(batch.bar_close_ms);
      }
    }
  }
  if (!tables.wideLedger) {
    warnings.push('宽池账本表不存在，无法验收调仓批次');
  } else if (doneBatches === 0) {
    failures.push('no_done_rebalance_batches');
  }

  // P0-D：批次 DONE 不等于「真的成交了」。
  // 旧实现只判 doneBatches === 0，一个 15 条腿全部失败的批次仍然写 DONE、仍然 PASS，
  // 「72h 什么都没成交」与「72h 健康运行」在判定上不可区分。
  //
  // 但「完成率 < 80% 即 FAIL」是错的：planned 里含 SPREAD_TOO_WIDE / BELOW_MIN_NOTIONAL /
  // MISSING_FILTER / INVALID_PRICE 这类市场条件合法跳过。VPS 真实长跑实测
  // planned=36 / executed=20 = 0.556，而实际 17 个持仓、0 裸仓、0 止损失败、滑点中位 0bps。
  // 且旧库 rebalance_batches 没有 skipped_spread 列，无法回补分子分母。
  //
  // 因此改为以 execution_orders（真实提交记录）为真源：
  //   - 窗口内 executed=0 → FAIL
  //   - 出现真实提交失败（status=ERROR）→ FAIL（-5022 Post-Only 拒单与 UNKNOWN 不算）
  //   - 完成率降级为 warning，仅供参考
  let submittedOrders = 0;
  let orderErrors = 0;
  let unknownOrders = 0;
  let rejectedGtx = 0;
  const orderErrorCodes: Record<string, number> = {};
  if (tables.wideLedger) {
    const rows = db.all<{ status: string | null; order_type: string | null; error_code: string | null }>(
      `SELECT status, order_type, error_code FROM execution_orders WHERE created_at_ms >= ?`,
      [fromMs],
    );
    for (const row of rows) {
      const status = String(row.status ?? '').toUpperCase();
      const orderType = String(row.order_type ?? '').toUpperCase();
      if (orderType !== 'GTX' && orderType !== 'MARKET') continue;
      submittedOrders += 1;
      if (status === 'REJECTED_GTX') {
        rejectedGtx += 1;
        continue;
      }
      if (status === 'UNKNOWN') {
        unknownOrders += 1;
        continue;
      }
      if (status === 'ERROR') {
        orderErrors += 1;
        const code = row.error_code ?? 'UNKNOWN';
        orderErrorCodes[code] = (orderErrorCodes[code] ?? 0) + 1;
      }
    }
    if (orderErrors > 0) failures.push(`execution_errors=${orderErrors}`);
  }

  if (tables.wideLedger) {
    if (plannedOrders > 0 && executedOrders === 0) {
      failures.push(`zero_executed_orders(planned=${plannedOrders})`);
    }
    if (plannedOrders > 0) {
      const completion = executedOrders / plannedOrders;
      if (completion < thresholds.minExecutionCompletionRatio) {
        // 含合法价差/最小下单额跳过，不作为放行判据
        warnings.push(
          `execution_completion=${completion.toFixed(3)}<${thresholds.minExecutionCompletionRatio}` +
            `(executed=${executedOrders}/planned=${plannedOrders})，含合法市场条件跳过，仅供参考`,
        );
      }
    }
    if (minFreshnessRatio !== null && minFreshnessRatio < thresholds.minFreshnessRatio) {
      failures.push(`min_freshness=${minFreshnessRatio.toFixed(3)}<${thresholds.minFreshnessRatio}`);
    }
  }

  const missingActiveStop = openPositions.filter(
    (row) => row.stop_state !== 'ACTIVE' || !row.active_stop_client_id,
  ).length;
  if (missingActiveStop > 0) failures.push(`open_positions_without_active_stop=${missingActiveStop}`);

  const applicable = tables.wideLedger;
  if (!applicable) failures.push('wide_ledger_not_present');

  // 组合 ID 对不上时 fail-closed。
  // 典型触发：手动跑 `--metrics` 忘了 TRADE_ENGINE_CONFIG，loadConfig 读到默认
  // config/ai-live.json（configVersion="v1"），而实盘组合是 "v1-wide-tsmom-1000-16s"。
  // 此时 equity/exposure 会按空结果静默算出 0，输出看着像「空仓、无盈亏」的正常数据，
  // 极易被当成真实状态。只有「库里有别的组合、却没有被查询的这个」才判错，
  // 库真的为空时不误报（那是另一条 no_done_rebalance_batches 的路径）。
  if (tables.wideLedger) {
    const knownPortfolioIds = [
      ...new Set([
        ...(hasTable(db, 'portfolio_positions')
          ? db.all<{ portfolio_id: string }>('SELECT DISTINCT portfolio_id FROM portfolio_positions').map(
              (row) => row.portfolio_id,
            )
          : []),
        ...(hasTable(db, 'position_events')
          ? db.all<{ portfolio_id: string }>('SELECT DISTINCT portfolio_id FROM position_events').map(
              (row) => row.portfolio_id,
            )
          : []),
      ]),
    ];
    if (options.portfolioId && knownPortfolioIds.length > 0 && !knownPortfolioIds.includes(options.portfolioId)) {
      failures.push(
        `portfolio_id_mismatch(configured=${options.portfolioId}, in_db=${knownPortfolioIds.join('|')})`,
      );
    }
  }

  // —— 权益口径：复刻 wide-runner 的 MTM / sizing 分离 ——
  const inferredPortfolioId =
    options.portfolioId ??
    (tables.wideLedger
      ? db.get<{ portfolio_id: string }>(
          "SELECT portfolio_id FROM portfolio_positions WHERE status = 'OPEN' ORDER BY id DESC LIMIT 1",
        )?.portfolio_id
      : undefined) ??
    (hasTable(db, 'position_events')
      ? db.get<{ portfolio_id: string }>('SELECT portfolio_id FROM position_events ORDER BY id DESC LIMIT 1')
          ?.portfolio_id
      : undefined) ??
    null;
  const accountEquityUsd =
    typeof options.accountEquityUsd === 'number' && Number.isFinite(options.accountEquityUsd)
      ? options.accountEquityUsd
      : null;
  const equityCapUsd =
    typeof options.equityCapUsd === 'number' && Number.isFinite(options.equityCapUsd) && options.equityCapUsd > 0
      ? options.equityCapUsd
      : null;

  let realizedDeltaUsd: number | null = null;
  if (inferredPortfolioId && hasTable(db, 'position_events')) {
    const row = db.get<{ net: number }>(
      `SELECT COALESCE(SUM(realized_pnl_usd), 0) - COALESCE(SUM(fee_usd), 0) + COALESCE(SUM(funding_usd), 0) AS net
         FROM position_events WHERE portfolio_id = ?`,
      [inferredPortfolioId],
    );
    realizedDeltaUsd = Number(row?.net ?? 0);
  }

  let unrealizedPnlUsd: number | null = null;
  if (hasTable(db, 'last_exchange_snapshot')) {
    const row = db.get<{ snapshot_json: string }>(
      'SELECT snapshot_json FROM last_exchange_snapshot ORDER BY rowid DESC LIMIT 1',
    );
    const snapshot = parseJson<{ account?: { unrealizedPnlUsd?: number } }>(row?.snapshot_json);
    const value = snapshot?.account?.unrealizedPnlUsd;
    if (typeof value === 'number' && Number.isFinite(value)) unrealizedPnlUsd = value;
  }

  const mtmEquityUsd =
    accountEquityUsd !== null && realizedDeltaUsd !== null && unrealizedPnlUsd !== null
      ? accountEquityUsd + realizedDeltaUsd + unrealizedPnlUsd
      : null;
  const sizingEquityUsd =
    mtmEquityUsd === null ? null : equityCapUsd === null ? mtmEquityUsd : Math.min(mtmEquityUsd, equityCapUsd);
  const sizingCapped =
    mtmEquityUsd === null || equityCapUsd === null ? null : mtmEquityUsd > equityCapUsd + 1e-9;

  // —— 敞口与 P&L 分解（识别伪分散与成本侵蚀）——
  const exposure: WideStage1Metrics['exposure'] = {
    openPositions: 0,
    grossUsd: null,
    netUsd: null,
    shortSharePct: null,
    realizedSignalPnlUsd: null,
    realizedFeeUsd: null,
    realizedFundingUsd: null,
    estimatedSlippageCostUsd: null,
  };
  if (tables.wideLedger) {
    const rows = inferredPortfolioId
      ? db.all<{ direction: string; notional: number }>(
          `SELECT direction, qty * COALESCE(avg_entry_price, 0) AS notional
             FROM portfolio_positions WHERE status = 'OPEN' AND portfolio_id = ?`,
          [inferredPortfolioId],
        )
      : db.all<{ direction: string; notional: number }>(
          `SELECT direction, qty * COALESCE(avg_entry_price, 0) AS notional
             FROM portfolio_positions WHERE status = 'OPEN'`,
        );
    let gross = 0;
    let net = 0;
    let shortGross = 0;
    for (const row of rows) {
      const notional = Number(row.notional) || 0;
      gross += notional;
      net += row.direction === 'LONG' ? notional : -notional;
      if (row.direction === 'SHORT') shortGross += notional;
    }
    exposure.openPositions = rows.length;
    exposure.grossUsd = gross;
    exposure.netUsd = net;
    exposure.shortSharePct = gross > 0 ? (shortGross / gross) * 100 : null;
  }
  if (inferredPortfolioId && hasTable(db, 'position_events')) {
    const row = db.get<{ signal: number; fee: number; funding: number; slip: number }>(
      `SELECT COALESCE(SUM(realized_pnl_usd), 0) AS signal,
              COALESCE(SUM(fee_usd), 0) AS fee,
              COALESCE(SUM(funding_usd), 0) AS funding,
              COALESCE(SUM(CASE WHEN slippage_bps IS NOT NULL THEN notional_usd * ABS(slippage_bps) / 10000.0 ELSE 0 END), 0) AS slip
         FROM position_events WHERE portfolio_id = ?`,
      [inferredPortfolioId],
    );
    exposure.realizedSignalPnlUsd = Number(row?.signal ?? 0);
    exposure.realizedFeeUsd = Number(row?.fee ?? 0);
    exposure.realizedFundingUsd = Number(row?.funding ?? 0);
    exposure.estimatedSlippageCostUsd = Number(row?.slip ?? 0);
  }
  if (exposure.shortSharePct !== null && exposure.shortSharePct > 70) {
    warnings.push(`short_cluster=${exposure.shortSharePct.toFixed(1)}%>70%`);
  }
  if (
    exposure.grossUsd !== null &&
    exposure.grossUsd > 0 &&
    Math.abs(exposure.netUsd ?? 0) / exposure.grossUsd > 0.8
  ) {
    warnings.push(`net_gross_ratio=${(Math.abs(exposure.netUsd ?? 0) / exposure.grossUsd).toFixed(2)}>0.8`);
  }

  return {
    generatedAtMs: nowMs,
    windowHours,
    fromMs,
    applicable,
    tables,
    reconcile: {
      total: reconcileTotal,
      dirty: reconcileDirty,
      nakedRecoveries,
      nakedViolations,
      maxNakedMs,
    },
    stopSyncFailures: {
      total: stopFailures.length,
      unhandled: unhandledStopFailures,
      byCode,
      recent: stopFailures.slice(-20),
    },
    slippage: {
      samples: slippageSamples.length,
      medianAbsBps,
      p90AbsBps,
      maxAbsBps,
    },
    batches: {
      total: batchTotal,
      done: doneBatches,
      aborted: abortedBatches,
      executedOrders,
      plannedOrders,
      minFreshnessRatio,
      latestBarCloseMs,
    },
    executionOrders: {
      submitted: submittedOrders,
      errors: orderErrors,
      unknown: unknownOrders,
      rejectedGtx,
      errorCodes: orderErrorCodes,
    },
    positions: {
      open: openPositions.length,
      missingActiveStop,
    },
    equity: {
      portfolioId: inferredPortfolioId,
      accountEquityUsd,
      realizedDeltaUsd,
      unrealizedPnlUsd,
      mtmEquityUsd,
      sizingEquityUsd,
      equityCapUsd,
      sizingCapped,
    },
    exposure,
    verdict: {
      pass: failures.length === 0,
      thresholds,
      failures,
      warnings,
    },
  };
}