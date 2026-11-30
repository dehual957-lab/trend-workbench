import assert from 'node:assert/strict';
import test from 'node:test';

import type { PositionSnapshot } from '../src/brokers/types.ts';
import type { IntentRow } from '../src/db/ledger.ts';
import { matchActiveIntent } from '../src/execution/intent-match.ts';

function position(overrides: Partial<PositionSnapshot> = {}): PositionSnapshot {
  return {
    symbol: 'ETHUSDT',
    positionAmt: 1,
    entryPrice: 100,
    markPrice: 100,
    unrealizedPnl: 0,
    leverage: 1,
    marginType: 'isolated',
    positionSide: 'BOTH',
    updateTimeMs: 0,
    ...overrides,
  };
}

function intent(overrides: Partial<IntentRow> = {}): IntentRow {
  return {
    id: 1,
    decision_id: 1,
    mode: 'LIVE',
    client_order_id: 'tw_ETHUSDT_1_L',
    symbol: 'ETHUSDT',
    side: 'BUY',
    planned_entry: 100,
    planned_qty: 1,
    net_filled_qty: 1,
    avg_entry_price: 100,
    planned_stop: 99,
    planned_tp1: 101,
    planned_tp2: null,
    risk_usd: 1,
    state: 'EXIT_PROTECTED',
    realized_pnl_usd: null,
    realized_fee_usd: null,
    realized_funding_usd: null,
    created_at_ms: 0,
    updated_at_ms: 0,
    ...overrides,
  } as IntentRow;
}

test('matchActiveIntent：同标的同方向多意图时取最新', () => {
  const intents = [intent({ id: 1 }), intent({ id: 2, client_order_id: 'tw_ETHUSDT_2_L' })];
  const match = matchActiveIntent(intents, position());
  assert.equal(match?.id, 2);
});

test('matchActiveIntent：方向不匹配时不命中', () => {
  const match = matchActiveIntent([intent()], position({ positionAmt: -1 }));
  assert.equal(match, null);
});

test('matchActiveIntent：只传 openIntents 时历史 CLOSED 不会参与匹配', () => {
  const open = [intent({ id: 9, client_order_id: 'tw_ETHUSDT_9_L' })];
  const match = matchActiveIntent(open, position());
  assert.equal(match?.id, 9);
});