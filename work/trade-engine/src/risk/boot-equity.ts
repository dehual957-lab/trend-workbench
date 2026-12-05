/**
 * 启动权益播种（A1）：峰值/当日起始权益必须与 equitySource 同源。
 *
 * - equitySource=CONFIG：以配置预算 + 已实现盈亏为基准，绝不能拿交易所大钱包播种，
 *   否则 wallet/config ≥ 1.2821 时会在第一天误触 22% 组合熔断（$1,000 爬坡必踩）。
 * - equitySource=EXCHANGE：以交易所钱包为基准（保留 equityCapUsd 现金垫语义）。
 */
export interface BootEquityInput {
  equitySource: 'CONFIG' | 'EXCHANGE';
  accountEquityUsd: number;
  equityCapUsd: number | null;
  walletBalanceUsd: number;
  totalEquityUsd: number;
  unrealizedPnlUsd: number;
  /** wide 账本或 risk_daily_state 的累计已实现盈亏（仅 CONFIG 口径使用）。 */
  configRealizedDeltaUsd?: number;
}

export interface BootEquityResult {
  startEquityUsd: number;
  rawUsd: number;
  source: 'CONFIG' | 'EXCHANGE';
  capped: boolean;
}

export function resolveBootStartEquity(input: BootEquityInput): BootEquityResult {
  const wallet = Number(input.walletBalanceUsd);
  const unrealized = Number.isFinite(input.unrealizedPnlUsd) ? input.unrealizedPnlUsd : 0;
  const walletRaw =
    Number.isFinite(wallet) && wallet > 0
      ? wallet
      : Number(input.totalEquityUsd) - unrealized;
  const configRaw = Number(input.accountEquityUsd) + (input.configRealizedDeltaUsd ?? 0);
  const rawUsd = input.equitySource === 'CONFIG' ? configRaw : walletRaw;
  const cap = input.equityCapUsd;
  // CONFIG 口径已由 accountEquityUsd 隔离大钱包，绝不可再用 equityCapUsd 截顶已实现盈利，
  // 否则盈利重启后峰值被拍扁回预算上限，导致 22% 组合硬熔断失明；EXCHANGE 口径仍保留现金垫封顶语义。
  const capped = input.equitySource === 'EXCHANGE' && cap !== null && cap !== undefined && cap > 0 && rawUsd > cap;
  return {
    startEquityUsd: capped ? cap : rawUsd,
    rawUsd,
    source: input.equitySource,
    capped,
  };
}