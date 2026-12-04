/**
 * P0-C：宽池子单的断电幂等恢复。
 *
 * 契约 2.1 第 4 条承诺 `execution_orders` 支持断电幂等续跑，但旧实现里
 * `getExecutionOrder` / `listExecutionOrders` 都是死代码，唯一消费者是对账的
 * 「孤儿单豁免」。进程在「下单已提交、终态尚未写库」之间被杀时：
 *   - 没有任何路径去交易所查真实终态；
 *   - 对账反而把这些非终结单无条件豁免，既不清掉也不收敛。
 *
 * 本模块在启动时逐条向交易所实查、写回真实终态，交给后续对账（V-2 数量核对）收敛仓位。
 */
import type { BrokerAdapter } from '../brokers/types.ts';
import type { WidePortfolioLedger } from '../db/wide-ledger.ts';

export interface WideOrderRecoveryDeps {
  broker: BrokerAdapter;
  ledger: WidePortfolioLedger;
  portfolioId: string;
  clock?: () => number;
  log?: (line: string) => void;
  /** 只看创建时间早于 nowMs - minAgeMs 的在途单（默认 0：全部） */
  minAgeMs?: number;
}

export interface WideOrderRecoveryDetail {
  clientOrderId: string;
  symbol: string;
  before: string;
  after: string;
  reason: 'EXCHANGE_STATE' | 'NOT_FOUND' | 'QUERY_FAILED';
}

export interface WideOrderRecoveryResult {
  checked: number;
  resolved: number;
  unknown: number;
  failed: number;
  details: WideOrderRecoveryDetail[];
}

export async function recoverPendingWideOrders(
  deps: WideOrderRecoveryDeps,
): Promise<WideOrderRecoveryResult> {
  const clock = deps.clock ?? (() => Date.now());
  const log = deps.log ?? (() => {});
  const nowMs = clock();
  const pending = deps.ledger.listPendingExecutionOrders(deps.portfolioId, nowMs, {
    minAgeMs: deps.minAgeMs ?? 0,
  });

  const result: WideOrderRecoveryResult = {
    checked: pending.length,
    resolved: 0,
    unknown: 0,
    failed: 0,
    details: [],
  };

  for (const row of pending) {
    try {
      const snapshot = await deps.broker.queryOrder(row.symbol, row.client_order_id);
      if (!snapshot) {
        // 交易所查不到：可能是从未到达，也可能是超出保留窗口。保持非终结状态并显式标注。
        deps.ledger.upsertExecutionOrder({
          clientOrderId: row.client_order_id,
          batchId: row.batch_id,
          portfolioId: row.portfolio_id,
          symbol: row.symbol,
          side: row.side,
          reduceOnly: row.reduce_only === 1,
          orderType: row.order_type,
          targetQty: row.target_qty,
          filledQty: row.filled_qty,
          avgPrice: row.avg_price,
          status: 'UNKNOWN',
          exchangeOrderId: row.exchange_order_id ?? undefined,
          createdAtMs: row.created_at_ms,
          updatedAtMs: nowMs,
        });
        result.unknown += 1;
        result.details.push({
          clientOrderId: row.client_order_id,
          symbol: row.symbol,
          before: row.status,
          after: 'UNKNOWN',
          reason: 'NOT_FOUND',
        });
        continue;
      }

      deps.ledger.upsertExecutionOrder({
        clientOrderId: row.client_order_id,
        batchId: row.batch_id,
        portfolioId: row.portfolio_id,
        symbol: row.symbol,
        side: row.side,
        reduceOnly: row.reduce_only === 1,
        orderType: row.order_type,
        targetQty: row.target_qty,
        filledQty: snapshot.executedQty,
        avgPrice: snapshot.avgPrice > 0 ? snapshot.avgPrice : null,
        status: snapshot.status,
        exchangeOrderId: snapshot.exchangeOrderId ?? row.exchange_order_id ?? undefined,
        createdAtMs: row.created_at_ms,
        updatedAtMs: nowMs,
      });
      result.resolved += 1;
      result.details.push({
        clientOrderId: row.client_order_id,
        symbol: row.symbol,
        before: row.status,
        after: snapshot.status,
        reason: 'EXCHANGE_STATE',
      });
    } catch (error) {
      result.failed += 1;
      result.details.push({
        clientOrderId: row.client_order_id,
        symbol: row.symbol,
        before: row.status,
        after: row.status,
        reason: 'QUERY_FAILED',
      });
      log(`[wide-recovery] 查询 ${row.symbol}/${row.client_order_id} 失败: ${(error as Error).message}`);
    }
  }

  if (result.checked > 0) {
    log(
      `[wide-recovery] 在途子单恢复：checked=${result.checked} resolved=${result.resolved} ` +
        `unknown=${result.unknown} failed=${result.failed}`,
    );
  }
  return result;
}