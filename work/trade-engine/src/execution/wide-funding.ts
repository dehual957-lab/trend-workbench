/**
 * 宽池资金费回填（Stage 1 账本精度）。
 *
 * Binance `/fapi/v1/income` 的 `FUNDING_FEE`：income 为正=收取，为负=支付。
 * 每次回填按 `tranId` 去重（写入 position_events.exchange_order_id），
 * 以带符号 `funding_usd` 落账，net = realized_pnl - fee + funding。
 */
import type { BrokerAdapter, IncomeRecord } from '../brokers/types.ts';
import type { WidePortfolioLedger, PortfolioPositionRow } from '../db/wide-ledger.ts';

export interface WideFundingSyncResult {
  symbols: number;
  fetched: number;
  applied: number;
  skipped: number;
  errors: string[];
}

export interface WideFundingSynchronizerDeps {
  broker: BrokerAdapter;
  ledger: WidePortfolioLedger;
  portfolioId: string;
  logger?: (line: string) => void;
  clock?: () => number;
  /** 每次回填的最长回溯（默认 7 天），避免遗漏跨日资金费。 */
  lookbackMs?: number;
}

export class WideFundingSynchronizer {
  private readonly broker: BrokerAdapter;
  private readonly ledger: WidePortfolioLedger;
  private readonly portfolioId: string;
  private readonly log: (line: string) => void;
  private readonly clock: () => number;
  private readonly lookbackMs: number;

  constructor(deps: WideFundingSynchronizerDeps) {
    this.broker = deps.broker;
    this.ledger = deps.ledger;
    this.portfolioId = deps.portfolioId;
    this.log = deps.logger ?? (() => {});
    this.clock = deps.clock ?? (() => Date.now());
    this.lookbackMs = deps.lookbackMs ?? 7 * 24 * 3_600_000;
  }

  private existingTranIds(position: PortfolioPositionRow): Set<string> {
    return new Set(
      this.ledger.listFundingTranIds(this.portfolioId, position.symbol, position.direction),
    );
  }

  async sync(nowMs = this.clock()): Promise<WideFundingSyncResult> {
    const result: WideFundingSyncResult = { symbols: 0, fetched: 0, applied: 0, skipped: 0, errors: [] };
    if (!this.broker.getIncome) {
      result.errors.push('broker 不支持 getIncome');
      return result;
    }

    const positions = this.ledger
      .listPositions(this.portfolioId)
      .filter((position) => position.status === 'OPEN' || position.status === 'CLOSING');
    for (const position of positions) {
      result.symbols += 1;
      const startTimeMs = Math.max(0, Math.max(position.opened_at_ms, nowMs - this.lookbackMs));
      let rows: IncomeRecord[];
      try {
        rows = await this.broker.getIncome({
          symbol: position.symbol,
          incomeType: 'FUNDING_FEE',
          startTimeMs,
          endTimeMs: nowMs + 60_000,
          limit: 1000,
        });
      } catch (error) {
        result.errors.push(`${position.symbol}: ${(error as Error).message}`);
        this.log(`[wide-funding] ${position.symbol} 资金费查询失败: ${(error as Error).message}`);
        continue;
      }
      result.fetched += rows.length;
      const known = this.existingTranIds(position);
      for (const row of rows) {
        if (row.incomeType !== 'FUNDING_FEE') continue;
        if (row.symbol && row.symbol !== position.symbol) continue;
        if (row.timeMs < position.opened_at_ms) {
          result.skipped += 1;
          continue;
        }
        const tranId = row.tranId || `funding_${row.symbol}_${row.timeMs}_${row.income}`;
        if (known.has(tranId)) {
          result.skipped += 1;
          continue;
        }
        if (!Number.isFinite(row.income) || row.income === 0) {
          result.skipped += 1;
          continue;
        }
        try {
          this.ledger.applyFillEvent({
            portfolioId: this.portfolioId,
            symbol: position.symbol,
            direction: position.direction,
            eventType: 'FUNDING',
            qtyDelta: 0,
            price: null,
            notionalUsd: 0,
            realizedPnlUsd: 0,
            feeUsd: 0,
            fundingUsd: row.income,
            exchangeOrderId: tranId,
            createdAtMs: row.timeMs,
          });
          known.add(tranId);
          result.applied += 1;
        } catch (error) {
          result.errors.push(`${position.symbol} ${tranId}: ${(error as Error).message}`);
        }
      }
    }

    if (result.applied > 0 || result.errors.length > 0) {
      this.log(
        `[wide-funding] 回填完成 symbols=${result.symbols} fetched=${result.fetched} ` +
          `applied=${result.applied} skipped=${result.skipped} errors=${result.errors.length}`,
      );
    }
    return result;
  }
}