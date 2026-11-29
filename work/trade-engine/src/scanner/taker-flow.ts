/**
 * 目标 1h K 线内最后 60 根 1m K 线的主动买卖占比（USD-M 永续，公开接口）。
 *
 * 只作 AI 快照的辅助证据：任何失败（网络、非 200、字段异常）都返回 null，
 * 绝不影响扫描主流程，也绝不参与下单授权。
 */
export interface TakerFlow {
  buyShare: number;
  buyVolume: number;
  sellVolume: number;
  minutes: number;
}

export interface TakerFlowOptions {
  baseUrl: string;
  symbol: string;
  /** 目标 K 线的收盘时间（毫秒），只统计 closeTime < endMs 的 1m K 线 */
  endMs: number;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

type KlineRow = Array<string | number>;

export function parseTakerFlow(rows: KlineRow[], endMs: number): TakerFlow | null {
  let buyVolume = 0;
  let sellVolume = 0;
  let minutes = 0;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 10) return null;
    const closeTime = Number(row[6]);
    const totalVolume = Number(row[5]);
    const takerBuy = Number(row[9]);
    if (!Number.isFinite(closeTime) || !Number.isFinite(totalVolume) || !Number.isFinite(takerBuy)) return null;
    if (closeTime >= endMs) continue;
    if (totalVolume <= 0 || takerBuy < 0 || takerBuy > totalVolume) continue;
    buyVolume += takerBuy;
    sellVolume += totalVolume - takerBuy;
    minutes += 1;
  }
  const total = buyVolume + sellVolume;
  if (minutes === 0 || total <= 0) return null;
  return { buyShare: buyVolume / total, buyVolume, sellVolume, minutes };
}

export async function fetchTakerFlow(options: TakerFlowOptions): Promise<TakerFlow | null> {
  const fetcher = options.fetcher ?? fetch;
  const base = options.baseUrl.replace(/\/+$/, '');
  const params = new URLSearchParams({
    symbol: options.symbol,
    interval: '1m',
    limit: '60',
    endTime: String(Math.trunc(options.endMs - 1)),
  });
  try {
    const response = await fetcher(`${base}/fapi/v1/klines?${params.toString()}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(options.timeoutMs ?? 6500),
    });
    if (!response.ok) return null;
    const rows = (await response.json()) as KlineRow[];
    if (!Array.isArray(rows)) return null;
    return parseTakerFlow(rows, options.endMs);
  } catch {
    return null;
  }
}