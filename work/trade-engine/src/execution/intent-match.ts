import type { PositionSnapshot } from '../brokers/types.ts';
import type { IntentRow } from '../db/ledger.ts';

/**
 * 交易所持仓 → 本地活跃意图。只用于 openIntents 的结果；
 * 历史 CLOSED/CANCELED 意图绝不能参与匹配，否则 emergency flatten 会平错账。
 */
export function matchActiveIntent(intents: IntentRow[], position: PositionSnapshot): IntentRow | null {
  const direction = position.positionAmt > 0 ? 'LONG' : 'SHORT';
  return (
    intents
      .filter(
        (intent) =>
          intent.symbol === position.symbol && (intent.side === 'BUY' ? 'LONG' : 'SHORT') === direction,
      )
      .sort((a, b) => b.id - a.id)[0] ?? null
  );
}