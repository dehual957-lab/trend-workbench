import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

import {
  createEngineProxy,
  readOfflineOrderLogDetail,
  readOfflineOrderLogs,
  readOfflineSnapshot,
} from './engine-proxy.mjs';

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function close(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

async function readJson(response) {
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

test('engine proxy: forwards reads, enforces NONCE/JSON/idempotency, and degrades offline', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-proxy-'));
  const seen = [];
  const engine = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({ url: req.url, method: req.method, auth: req.headers.authorization, body: Buffer.concat(chunks).toString('utf8') });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/v1/snapshot') return res.end(JSON.stringify({ source: 'live', stale: false, positions: [] }));
      if (req.url === '/api/v1/control/pause') return res.end(JSON.stringify({ controlAuditId: 7, status: 'SUCCEEDED' }));
      res.statusCode = 404;
      res.end('{}');
    });
  });

  const proxy = createEngineProxy({
    env: {
      TRADE_ENGINE_API_URL: `http://127.0.0.1:${engine.port}`,
      TRADE_ENGINE_API_TOKEN: 'test-token',
      TRADE_ENGINE_DB_PATH: path.join(tmp, 'missing.sqlite'),
      TRADE_ENGINE_CONFIG: path.join(tmp, 'missing.json'),
    },
    repoRoot: tmp,
  });
  let origin = '';
  const bff = await startServer(async (req, res) => {
    const url = new URL(req.url, origin);
    if (await proxy.handle(req, res, url)) return;
    res.statusCode = 404;
    res.end('{}');
  });
  origin = `http://127.0.0.1:${bff.port}`;

  try {
    const snapshot = await fetch(`${origin}/api/engine/snapshot`);
    assert.equal(snapshot.status, 200);
    assert.equal((await readJson(snapshot)).source, 'live');
    assert.equal(seen.at(-1).auth, 'Bearer test-token');

    const nonceResponse = await fetch(`${origin}/api/engine/control-nonce`);
    assert.equal(nonceResponse.status, 200);
    assert.equal(nonceResponse.headers.get('cache-control'), 'no-store');
    assert.equal(nonceResponse.headers.get('access-control-allow-origin'), null);
    const { nonce } = await readJson(nonceResponse);
    assert.ok(nonce.length >= 16);

    const crossSite = await fetch(`${origin}/api/engine/control-nonce`, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(crossSite.status, 403);

    const missingToken = await fetch(`${origin}/api/engine/control/pause`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Idempotency-Key': 'pause-key-1' },
      body: '{}',
    });
    assert.equal(missingToken.status, 403);

    const accepted = await fetch(`${origin}/api/engine/control/pause`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Control-Token': nonce,
        'X-Idempotency-Key': 'pause-key-2',
      },
      body: JSON.stringify({ reason: 'TEST' }),
    });
    assert.equal(accepted.status, 200);
    assert.equal((await readJson(accepted)).controlAuditId, 7);
    assert.equal(seen.at(-1).url, '/api/v1/control/pause');

    await close(engine.server);
    const offline = await fetch(`${origin}/api/engine/snapshot`);
    assert.equal(offline.status, 503);
    const body = await readJson(offline);
    assert.ok(['ENGINE_UNREACHABLE', 'ENGINE_NO_RESPONSE'].includes(body.error.code));
  } finally {
    await close(bff.server).catch(() => {});
    await close(engine.server).catch(() => {});
  }
});

test('offline snapshot: read-only SQLite fallback marks source/stale and keeps orphan positions', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-offline-'));
  const dbPath = path.join(tmp, 'ledger.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE runtime_status (id INTEGER PRIMARY KEY, mode TEXT, base_url TEXT, phase TEXT,
        last_event_loop_tick_at_ms INTEGER, last_loop_tick_at_ms INTEGER, last_market_data_at_ms INTEGER,
        last_scan_started_ms INTEGER, last_scan_finished_ms INTEGER, last_scan_outcome TEXT, last_error TEXT);
      CREATE TABLE engine_health (id INTEGER PRIMARY KEY, feed_status TEXT, reconcile_status TEXT, last_scan_ms INTEGER,
        last_reconcile_ms INTEGER, last_error TEXT, manual_pause INTEGER, pause_reason TEXT);
      CREATE TABLE risk_daily_state (trade_date_utc TEXT PRIMARY KEY, start_equity_usd REAL, realized_pnl_usd REAL,
        consecutive_losses INTEGER, cooldown_until_ms INTEGER, daily_tripped INTEGER, global_killed INTEGER,
        trip_reason TEXT, updated_at_ms INTEGER);
      CREATE TABLE last_exchange_snapshot (id INTEGER PRIMARY KEY, snapshot_json TEXT, captured_at_ms INTEGER);
      CREATE TABLE trade_intents (id INTEGER PRIMARY KEY, decision_id INTEGER, symbol TEXT, side TEXT, state TEXT);
      CREATE TABLE broker_orders (id INTEGER PRIMARY KEY, intent_id INTEGER);
      CREATE TABLE reconcile_reports (id INTEGER PRIMARY KEY, trigger TEXT, started_at_ms INTEGER, finished_at_ms INTEGER,
        clean INTEGER, blocking INTEGER, issues_json TEXT, summary_json TEXT, created_at_ms INTEGER);
      CREATE TABLE ai_decisions (id INTEGER PRIMARY KEY, trace_id TEXT, symbol TEXT, timeframe TEXT,
        closed_bar_time_ms INTEGER, model_id TEXT, prompt_version TEXT, latency_ms INTEGER, prompt_tokens INTEGER,
        completion_tokens INTEGER, plan_direction TEXT, plan_entry_mid REAL, plan_stop_loss REAL, plan_tp1 REAL,
        plan_tp2 REAL, ai_action TEXT, ai_confidence REAL, ai_size_multiplier REAL, ai_tp_mode TEXT,
        ai_risk_flags_json TEXT, ai_reasoning TEXT, final_gate_status TEXT, reject_reason TEXT, label_source TEXT,
        net_pnl_bps REAL, max_favorable_excursion_bps REAL, max_adverse_excursion_bps REAL, settled_at_ms INTEGER,
        created_at_ms INTEGER);
      CREATE TABLE engine_events (id INTEGER PRIMARY KEY, at_ms INTEGER, trace_id TEXT, kind TEXT, symbol TEXT,
        decision_id INTEGER, intent_id INTEGER, detail_json TEXT);
      INSERT INTO runtime_status VALUES (1, 'PAPER', 'https://testnet.binancefuture.com', 'IDLE', 1, 1, 1, NULL, NULL, NULL, NULL);
      INSERT INTO engine_health VALUES (1, 'HEALTHY', 'CLEAN', 1, 1, NULL, 0, NULL);
      INSERT INTO risk_daily_state VALUES ('2026-11-30', 200, 0, 0, 0, 0, 0, NULL, 1);
      INSERT INTO ai_decisions VALUES (1, 'trace-1', 'ETHUSDT', '1h', 1, 'model', 'p', 10, 1, 1, 'LONG', 3000, 2900, 3100, NULL, 'LONG', 0.8, 1, 'TP1_FULL', '[]', 'reason', 'EXECUTED', NULL, NULL, NULL, NULL, NULL, NULL, 1);
    `);
    db.prepare('INSERT INTO last_exchange_snapshot VALUES (1, ?, 1)').run(JSON.stringify({
      account: { totalEquityUsd: 200, availableUsd: 180, unrealizedPnlUsd: 0 },
      positions: [{ symbol: 'ETHUSDT', positionAmt: 0.5, entryPrice: 3000, markPrice: 3010, unrealizedPnl: 5, leverage: 1, marginType: 'isolated', positionSide: 'BOTH', updateTimeMs: 1 }],
      orders: [],
    }));
    db.prepare('INSERT INTO engine_events (id, at_ms, trace_id, kind, symbol, decision_id, intent_id, detail_json) VALUES (1, 2, ?, ?, NULL, NULL, NULL, ?)').run(
      'scan:3600000',
      'SCAN_COMPLETED',
      JSON.stringify({
        barOpenMs: 0,
        barCloseMs: 3_600_000,
        timeframe: '1h',
        trigger: 'scheduled',
        startedAtMs: 1,
        finishedAtMs: 2,
        durationMs: 1,
        counts: { SKIPPED_NO_PLAN: 1 },
        strategyCounts: { NO_4H_ZONE: 1 },
        symbols: [{ symbol: 'ETHUSDT', outcome: 'SKIPPED_NO_PLAN', detail: '无信号', archetype: null, archetypeLabelZh: null, strategies: [{ strategyId: 'chan_mtf_c4_1h', code: 'C4', status: 'NO_4H_ZONE' }] }],
      }),
    );
  } finally {
    db.close();
  }
  const snapshot = readOfflineSnapshot(dbPath, {
    strategy: 'donchian_trend_4h',
    aiPolicy: 'OFF',
    decisionPolicy: 'PLAN_FIRST',
    scheduler: { barIntervalMs: 14_400_000 },
    maxDailyLossPct: 0.05,
    maxTotalDrawdownPct: 0.2,
    maxConcurrentPositions: 1,
    riskPerTradePct: 0.015,
    maxNotionalPct: 0.85,
  });
  assert.equal(snapshot.source, 'db-snapshot');
  assert.equal(snapshot.stale, true);
  assert.equal(snapshot.positions.length, 1);
  assert.equal(snapshot.positions[0].managed, false);
  assert.equal(snapshot.orphanCount, 1);
  assert.equal(snapshot.engine.feedStatus, 'HEALTHY');
  assert.equal(snapshot.engine.strategy, 'donchian_trend_4h');
  assert.equal(snapshot.engine.aiPolicy, 'OFF');
  assert.equal(snapshot.engine.decisionPolicy, 'PLAN_FIRST');
  assert.equal(snapshot.engine.barIntervalMs, 14_400_000);
  assert.equal(snapshot.recentScans.length, 1);
  assert.equal(snapshot.recentScans[0].strategyCounts.NO_4H_ZONE, 1);
  assert.equal(snapshot.recentScans[0].symbols[0].strategies[0].code, 'C4');
});

test('offline snapshot: TRAILING_ONLY 暴露 tpMode 且优先选中活跃止损单 _SLR1', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-offline-trailing-'));
  const dbPath = path.join(tmp, 'ledger.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE runtime_status (id INTEGER PRIMARY KEY, mode TEXT, base_url TEXT, phase TEXT,
        last_event_loop_tick_at_ms INTEGER, last_loop_tick_at_ms INTEGER, last_market_data_at_ms INTEGER,
        last_scan_started_ms INTEGER, last_scan_finished_ms INTEGER, last_scan_outcome TEXT, last_error TEXT);
      CREATE TABLE engine_health (id INTEGER PRIMARY KEY, feed_status TEXT, reconcile_status TEXT, last_scan_ms INTEGER,
        last_reconcile_ms INTEGER, last_error TEXT, manual_pause INTEGER, pause_reason TEXT);
      CREATE TABLE risk_daily_state (trade_date_utc TEXT PRIMARY KEY, start_equity_usd REAL, realized_pnl_usd REAL,
        consecutive_losses INTEGER, cooldown_until_ms INTEGER, daily_tripped INTEGER, global_killed INTEGER,
        trip_reason TEXT, updated_at_ms INTEGER);
      CREATE TABLE last_exchange_snapshot (id INTEGER PRIMARY KEY, snapshot_json TEXT, captured_at_ms INTEGER);
      CREATE TABLE trade_intents (id INTEGER PRIMARY KEY, decision_id INTEGER, symbol TEXT, side TEXT, state TEXT);
      CREATE TABLE broker_orders (id INTEGER PRIMARY KEY, intent_id INTEGER, role TEXT, client_order_id TEXT,
        exchange_order_id TEXT, status TEXT, qty REAL, stop_price REAL, working_type TEXT);
      CREATE TABLE reconcile_reports (id INTEGER PRIMARY KEY, trigger TEXT, started_at_ms INTEGER, finished_at_ms INTEGER,
        clean INTEGER, blocking INTEGER, issues_json TEXT, summary_json TEXT, created_at_ms INTEGER);
      CREATE TABLE ai_decisions (id INTEGER PRIMARY KEY, trace_id TEXT, symbol TEXT, timeframe TEXT,
        closed_bar_time_ms INTEGER, model_id TEXT, prompt_version TEXT, latency_ms INTEGER, prompt_tokens INTEGER,
        completion_tokens INTEGER, plan_direction TEXT, plan_entry_mid REAL, plan_stop_loss REAL, plan_tp1 REAL,
        plan_tp2 REAL, ai_action TEXT, ai_confidence REAL, ai_size_multiplier REAL, ai_tp_mode TEXT,
        ai_risk_flags_json TEXT, ai_reasoning TEXT, final_gate_status TEXT, reject_reason TEXT, label_source TEXT,
        net_pnl_bps REAL, max_favorable_excursion_bps REAL, max_adverse_excursion_bps REAL, settled_at_ms INTEGER,
        created_at_ms INTEGER);
      INSERT INTO runtime_status VALUES (1, 'LIVE', 'https://fapi.binance.com', 'IDLE', 1, 1, 1, NULL, NULL, NULL, NULL);
      INSERT INTO engine_health VALUES (1, 'HEALTHY', 'CLEAN', 1, 1, NULL, 0, NULL);
      INSERT INTO risk_daily_state VALUES ('2026-11-30', 221, 0, 0, 0, 0, 0, NULL, 1);
      INSERT INTO ai_decisions VALUES (1, 'trace-4h', 'ETHUSDT', '4h', 1, 'model', 'p', 0, NULL, NULL, 'LONG', 3500, 3400, 3700, NULL, 'LONG', 1, 1, 'TRAILING_ONLY', '[]', 'reason', 'EXECUTED', NULL, NULL, NULL, NULL, NULL, NULL, 1);
      INSERT INTO trade_intents VALUES (10, 1, 'ETHUSDT', 'BUY', 'EXIT_PROTECTED');
      INSERT INTO broker_orders VALUES (1, 10, 'STOP_LOSS', 'tw_ETH_SL', '101', 'CANCELED', 0.04, 3400, 'MARK_PRICE');
      INSERT INTO broker_orders VALUES (2, 10, 'STOP_LOSS', 'tw_ETH_SLR1', '102', 'NEW', 0.04, 3480, 'MARK_PRICE');
    `);
    db.prepare('INSERT INTO last_exchange_snapshot VALUES (1, ?, 1)').run(JSON.stringify({
      account: { totalEquityUsd: 221, availableUsd: 100, unrealizedPnlUsd: 2 },
      positions: [{ symbol: 'ETHUSDT', positionAmt: 0.04, entryPrice: 3500, markPrice: 3550, unrealizedPnl: 2, leverage: 1, marginType: 'isolated', positionSide: 'BOTH', updateTimeMs: 1 }],
      orders: [{ clientOrderId: 'tw_ETH_SLR1', exchangeOrderId: '102', status: 'NEW', origQty: 0.04, stopPrice: 3480, workingType: 'MARK_PRICE' }],
    }));
  } finally {
    db.close();
  }
  const snapshot = readOfflineSnapshot(dbPath, {});
  assert.equal(snapshot.engine.strategy, 'chan_forecast');
  assert.equal(snapshot.engine.aiPolicy, 'LEGACY');
  assert.equal(snapshot.engine.decisionPolicy, 'PLAN_FIRST');
  assert.equal(snapshot.engine.barIntervalMs, 3_600_000);
  assert.equal(snapshot.positions.length, 1);
  assert.equal(snapshot.positions[0].protection.tpMode, 'TRAILING_ONLY');
  assert.equal(snapshot.positions[0].protection.stopLoss.clientOrderId, 'tw_ETH_SLR1');
  assert.equal(snapshot.positions[0].protection.stopLoss.status, 'NEW');
});

test('offline snapshot: chan_trend_c1_4h 暴露 stopDriver / initialStop / divergenceTrimDone', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-offline-c1-'));
  const dbPath = path.join(tmp, 'ledger.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE runtime_status (id INTEGER PRIMARY KEY, mode TEXT, base_url TEXT, phase TEXT,
        last_event_loop_tick_at_ms INTEGER, last_loop_tick_at_ms INTEGER, last_market_data_at_ms INTEGER,
        last_scan_started_ms INTEGER, last_scan_finished_ms INTEGER, last_scan_outcome TEXT, last_error TEXT);
      CREATE TABLE engine_health (id INTEGER PRIMARY KEY, feed_status TEXT, reconcile_status TEXT, last_scan_ms INTEGER,
        last_reconcile_ms INTEGER, last_error TEXT, manual_pause INTEGER, pause_reason TEXT);
      CREATE TABLE risk_daily_state (trade_date_utc TEXT PRIMARY KEY, start_equity_usd REAL, realized_pnl_usd REAL,
        consecutive_losses INTEGER, cooldown_until_ms INTEGER, daily_tripped INTEGER, global_killed INTEGER,
        trip_reason TEXT, updated_at_ms INTEGER);
      CREATE TABLE last_exchange_snapshot (id INTEGER PRIMARY KEY, snapshot_json TEXT, captured_at_ms INTEGER);
      CREATE TABLE trade_intents (id INTEGER PRIMARY KEY, decision_id INTEGER, symbol TEXT, side TEXT, state TEXT,
        planned_stop REAL, initial_stop REAL, divergence_trim_done INTEGER, stop_driver TEXT);
      CREATE TABLE broker_orders (id INTEGER PRIMARY KEY, intent_id INTEGER, role TEXT, client_order_id TEXT,
        exchange_order_id TEXT, status TEXT, qty REAL, stop_price REAL, working_type TEXT);
      CREATE TABLE reconcile_reports (id INTEGER PRIMARY KEY, trigger TEXT, started_at_ms INTEGER, finished_at_ms INTEGER,
        clean INTEGER, blocking INTEGER, issues_json TEXT, summary_json TEXT, created_at_ms INTEGER);
      CREATE TABLE ai_decisions (id INTEGER PRIMARY KEY, trace_id TEXT, symbol TEXT, timeframe TEXT,
        closed_bar_time_ms INTEGER, model_id TEXT, prompt_version TEXT, latency_ms INTEGER, prompt_tokens INTEGER,
        completion_tokens INTEGER, plan_direction TEXT, plan_entry_mid REAL, plan_stop_loss REAL, plan_tp1 REAL,
        plan_tp2 REAL, ai_action TEXT, ai_confidence REAL, ai_size_multiplier REAL, ai_tp_mode TEXT,
        ai_risk_flags_json TEXT, ai_reasoning TEXT, final_gate_status TEXT, reject_reason TEXT, label_source TEXT,
        net_pnl_bps REAL, max_favorable_excursion_bps REAL, max_adverse_excursion_bps REAL, settled_at_ms INTEGER,
        created_at_ms INTEGER);
      INSERT INTO runtime_status VALUES (1, 'LIVE', 'https://fapi.binance.com', 'IDLE', 1, 1, 1, NULL, NULL, NULL, NULL);
      INSERT INTO engine_health VALUES (1, 'HEALTHY', 'CLEAN', 1, 1, NULL, 0, NULL);
      INSERT INTO risk_daily_state VALUES ('2026-12-01', 221, 0, 0, 0, 0, 0, NULL, 1);
      INSERT INTO ai_decisions VALUES (1, 'trace-c1', 'SOLUSDT', '4h', 1, 'strategy:chan_trend_c1_4h', 'p', 0, NULL, NULL, 'LONG', 150, 140, 180, NULL, 'LONG', 1, 1, 'TRAILING_ONLY', '[]', 'c1', 'EXECUTED', NULL, NULL, NULL, NULL, NULL, NULL, 1);
      INSERT INTO trade_intents VALUES (10, 1, 'SOLUSDT', 'BUY', 'EXIT_PROTECTED', 165, 140, 1, 'POST_TRIM_TRAIL_1_8');
      INSERT INTO broker_orders VALUES (1, 10, 'TP1', 'tw_SOL_T1', '201', 'FILLED', 0.5, 0, 'MARK_PRICE');
      INSERT INTO broker_orders VALUES (2, 10, 'STOP_LOSS', 'tw_SOL_SLR2', '202', 'NEW', 0.5, 165, 'MARK_PRICE');
    `);
    db.prepare('INSERT INTO last_exchange_snapshot VALUES (1, ?, 1)').run(JSON.stringify({
      account: { totalEquityUsd: 235, availableUsd: 160, unrealizedPnlUsd: 10 },
      positions: [{ symbol: 'SOLUSDT', positionAmt: 0.5, entryPrice: 150, markPrice: 170, unrealizedPnl: 10, leverage: 1, marginType: 'isolated', positionSide: 'BOTH', updateTimeMs: 1 }],
      orders: [{ clientOrderId: 'tw_SOL_SLR2', exchangeOrderId: '202', status: 'NEW', origQty: 0.5, stopPrice: 165, workingType: 'MARK_PRICE' }],
    }));
  } finally {
    db.close();
  }
  const snapshot = readOfflineSnapshot(dbPath, {
    strategy: 'chan_trend_c1_4h',
    aiPolicy: 'OFF',
    decisionPolicy: 'PLAN_FIRST',
    scheduler: { barIntervalMs: 14_400_000 },
  });
  assert.equal(snapshot.engine.strategy, 'chan_trend_c1_4h');
  assert.equal(snapshot.positions[0].protection.stopDriver, 'POST_TRIM_TRAIL_1_8');
  assert.equal(snapshot.positions[0].protection.initialStop, 140);
  assert.equal(snapshot.positions[0].protection.divergenceTrimDone, true);
});

test('offline order logs: read-only SQLite fallback serves list, detail, and gunzipped bundle', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-offline-order-logs-'));
  const dbPath = path.join(tmp, 'ledger.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE ai_decisions (id INTEGER PRIMARY KEY, model_id TEXT, prompt_version TEXT, latency_ms INTEGER,
        ai_action TEXT, ai_confidence REAL, ai_size_multiplier REAL, ai_tp_mode TEXT, ai_risk_flags_json TEXT,
        ai_reasoning TEXT, raw_response_text TEXT, label_source TEXT, net_pnl_bps REAL);
      CREATE TABLE trade_intents (id INTEGER PRIMARY KEY, decision_id INTEGER, mode TEXT, client_order_id TEXT,
        symbol TEXT, side TEXT, planned_entry REAL, planned_qty REAL, net_filled_qty REAL, avg_entry_price REAL,
        planned_stop REAL, initial_stop REAL, stop_driver TEXT, divergence_trim_done INTEGER, planned_tp1 REAL,
        planned_tp2 REAL, risk_usd REAL, state TEXT, exit_reason TEXT, realized_pnl_usd REAL, realized_fee_usd REAL,
        realized_funding_usd REAL, max_hold_exit_at_ms INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER);
      CREATE TABLE broker_orders (id INTEGER PRIMARY KEY, intent_id INTEGER, role TEXT, client_order_id TEXT,
        exchange_order_id TEXT, order_type TEXT, side TEXT, reduce_only INTEGER, working_type TEXT, price REAL,
        stop_price REAL, qty REAL, filled_qty REAL, avg_fill_price REAL, fee_usd REAL, status TEXT,
        raw_response_json TEXT, updated_at_ms INTEGER);
      CREATE TABLE engine_events (id INTEGER PRIMARY KEY, at_ms INTEGER, trace_id TEXT, kind TEXT, symbol TEXT,
        decision_id INTEGER, intent_id INTEGER, detail_json TEXT);
      CREATE TABLE order_logs (
        id INTEGER PRIMARY KEY, schema_version TEXT, trace_id TEXT, scan_trace_id TEXT, decision_id INTEGER,
        intent_id INTEGER, client_order_id TEXT, symbol TEXT, timeframe TEXT, closed_bar_time_ms INTEGER,
        bar_close_time_ms INTEGER, strategy_id TEXT, strategy_code TEXT, coin_archetype TEXT, direction TEXT,
        stage TEXT, final_gate_status TEXT, reject_reason TEXT, exec_status TEXT, exit_reason TEXT,
        planned_entry REAL, mark_price REAL, avg_entry_price REAL, planned_stop REAL, planned_qty REAL,
        filled_qty REAL, risk_usd REAL, slippage_vs_signal_bps REAL, slippage_vs_mark_bps REAL,
        bar_close_to_submit_ms INTEGER, naked_ms INTEGER, realized_pnl_usd REAL, net_pnl_bps REAL,
        git_commit TEXT, config_version TEXT, config_hash TEXT, anomaly_count INTEGER, anomaly_flags_json TEXT,
        strategy_context_json TEXT, market_env_json TEXT, params_snapshot_json TEXT, runtime_env_json TEXT,
        execution_summary_json TEXT, created_at_ms INTEGER, updated_at_ms INTEGER
      );
      CREATE TABLE order_replay_snapshots (
        order_log_id INTEGER PRIMARY KEY, encoding TEXT, kline_digest_json TEXT, kline_window_blob BLOB,
        byte_size INTEGER, created_at_ms INTEGER
      );
    `);
    db.prepare(
      `INSERT INTO order_logs VALUES (
        1, 'order-log.v1', 'trace-sol-1', NULL, 5, 11, 'tw_SOLUSDT_100_L', 'SOLUSDT', '4h', 100000, 114400,
        'chan_trend_c1_4h', 'C1', 'C_HIGHVOL_BETA', 'LONG', 'PROTECTED', 'EXECUTED', NULL, 'PROTECTED', NULL,
        150, 150.2, 150.5, 145, 1.5, 1.5, 7.5, -33.3, -20.0, 2100, 320, NULL, NULL,
        'abc1234', 'v2-m3-multi', 'hash1234', 1, '["HIGH_SLIPPAGE"]',
        '{"strategyId":"chan_trend_c1_4h"}', '{"markPrice":150.2}', '{"configVersion":"v2-m3-multi"}',
        '{"mode":"LIVE"}', '{"status":"PROTECTED"}', 200000, 200500
      )`,
    ).run();
    const payload = { v: 1, barFormat: ['t', 'o', 'h', 'l', 'c', 'v', 'tbv'], klines1h: [[100, 1, 2, 0.5, 1.5, 10, 6]], klines4h: [], btc4hTail: [] };
    const blob = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
    db.prepare('INSERT INTO order_replay_snapshots VALUES (1, ?, ?, ?, ?, 200500)').run(
      'gzip+json',
      JSON.stringify({ count1h: 1 }),
      blob,
      blob.length,
    );
  } finally {
    db.close();
  }

  const list = readOfflineOrderLogs(dbPath, new URLSearchParams('anomaly=HIGH_SLIPPAGE'), { symbols: [{ symbol: 'ETHUSDT' }] });
  assert.equal(list.source, 'db-snapshot');
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].symbol, 'SOLUSDT');
  assert.equal(list.stats.anomalyCount, 1);
  assert.ok(list.availableSymbols.includes('ETHUSDT'));
  assert.ok(list.availableSymbols.includes('SOLUSDT'));

  const detail = readOfflineOrderLogDetail(dbPath, 1);
  assert.equal(detail.source, 'db-snapshot');
  assert.equal(detail.replayMeta.available, true);

  const bundle = readOfflineOrderLogDetail(dbPath, 1, { includeBundle: true });
  assert.equal(bundle.replayPayload.klines1h.length, 1);
});