import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { recommendStrategiesForChart, strategyShortCode } from '../lib/strategy-recommender.ts';

describe('strategy-recommender', () => {
  it('routes D-type BNBUSDT to P1 only and bans C1/C4/F1', () => {
    const rec = recommendStrategiesForChart({ symbol: 'BNBUSDT', candles: [], lights: null });
    assert.equal(rec.archetype, 'D_MEAN_REVERT');
    assert.deepEqual(rec.recommended, ['chan_pullback_p1_4h']);
    assert.ok(rec.banned.includes('chan_trend_c1_4h'));
    assert.ok(rec.banned.includes('impulse_f1_1h'));
    assert.equal(strategyShortCode(rec.primaryNow), 'P1');
  });

  it('routes C-type 1000PEPEUSDT to C4+C1+F1 and bans P1', () => {
    const rec = recommendStrategiesForChart({ symbol: '1000PEPEUSDT', candles: [], lights: null });
    assert.equal(rec.archetype, 'C_HIGHVOL_BETA');
    assert.deepEqual(rec.recommended, ['chan_mtf_c4_1h', 'chan_trend_c1_4h', 'impulse_f1_1h']);
    assert.deepEqual(rec.banned, ['chan_pullback_p1_4h']);
  });

  it('routes B-type SOLUSDT to C1+P1+F1 and A-type BTCUSDT to P1+C1+C4', () => {
    const sol = recommendStrategiesForChart({ symbol: 'SOLUSDT', candles: [], lights: null });
    assert.equal(sol.archetype, 'B_TREND_ALT');
    assert.deepEqual(sol.recommended, ['chan_trend_c1_4h', 'chan_pullback_p1_4h', 'impulse_f1_1h']);

    const btc = recommendStrategiesForChart({ symbol: 'BTCUSDT', candles: [], lights: null });
    assert.equal(btc.archetype, 'A_MAJOR_TREND');
    assert.deepEqual(btc.recommended, ['chan_pullback_p1_4h', 'chan_trend_c1_4h', 'chan_mtf_c4_1h']);
    assert.deepEqual(btc.banned, ['impulse_f1_1h']);
  });
});
