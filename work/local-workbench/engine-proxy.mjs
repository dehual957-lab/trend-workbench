/**
 * 同源 BFF 到 trade-engine 控制面的代理。
 *
 * 浏览器只访问 /api/engine/*；token 永远留在本进程。
 * 引擎离线时，源码模式下降级只读 SQLite，打包桌面版没有数据库则明确返回离线。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MAX_BODY_BYTES = 64 * 1024;
const ACTIVE_ORDER_STATES = new Set(['NEW', 'PARTIALLY_FILLED']);

function json(res, status, value) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  });
  res.end(JSON.stringify(value));
}

function safeJson(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function hostnameOf(hostHeader) {
  if (!hostHeader) return '';
  try {
    return new URL(`http://${hostHeader}`).hostname;
  } catch {
    return '';
  }
}

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function mapPath(pathname) {
  return `/api/v1/${pathname.slice('/api/engine/'.length)}`;
}

function isEnginePath(pathname) {
  return pathname === '/api/engine' || pathname.startsWith('/api/engine/');
}

function isControlPath(pathname) {
  const match = /^\/api\/engine\/control\/(pause|reconcile|kill|strategies)$/.exec(pathname);
  return match ? match[1] : null;
}

export function readOfflineSnapshot(dbPath, riskConfig) {
  if (!fs.existsSync(dbPath)) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const runtime = db.prepare('SELECT * FROM runtime_status WHERE id = 1').get();
    if (!runtime) return null;
    const health = db.prepare('SELECT * FROM engine_health WHERE id = 1').get();
    const risk = db.prepare('SELECT * FROM risk_daily_state ORDER BY trade_date_utc DESC LIMIT 1').get();
    const firstRisk = db.prepare('SELECT start_equity_usd FROM risk_daily_state ORDER BY trade_date_utc ASC LIMIT 1').get();
    const globalRisk = db
      .prepare('SELECT global_killed, trip_reason, updated_at_ms FROM risk_daily_state WHERE global_killed = 1 ORDER BY updated_at_ms DESC LIMIT 1')
      .get();
    const saved = db.prepare('SELECT * FROM last_exchange_snapshot WHERE id = 1').get();
    const account = saved ? safeJson(saved.snapshot_json)?.account ?? null : null;
    const exchangePositions = saved ? safeJson(saved.snapshot_json)?.positions ?? [] : [];
    const exchangeOrders = saved ? safeJson(saved.snapshot_json)?.orders ?? [] : [];
    const intents = db
      .prepare(
        `SELECT * FROM trade_intents WHERE state IN ('PENDING_SUBMIT','ENTRY_FILLED','EXIT_PROTECTED','ERROR_RECONCILE') ORDER BY id ASC`,
      )
      .all();
    const orders = db.prepare('SELECT * FROM broker_orders ORDER BY id ASC').all();
    const decisions = db
      .prepare(
        `SELECT id, trace_id, symbol, timeframe, closed_bar_time_ms, model_id, prompt_version, latency_ms,
                prompt_tokens, completion_tokens, plan_direction, plan_entry_mid, plan_stop_loss, plan_tp1, plan_tp2,
                ai_action, ai_confidence, ai_size_multiplier, ai_tp_mode, ai_risk_flags_json, ai_reasoning,
                final_gate_status, reject_reason, label_source, net_pnl_bps, max_favorable_excursion_bps,
                max_adverse_excursion_bps, settled_at_ms, created_at_ms
           FROM ai_decisions ORDER BY id DESC LIMIT 20`,
      )
      .all();
    const reconcile = db.prepare('SELECT * FROM reconcile_reports ORDER BY id DESC LIMIT 1').get();
    // 旧库可能还没有 engine_events（或尚未升级到 v8），离线模式退化为空扫描审计。
    let scanEvents = [];
    try {
      scanEvents = db
        .prepare(`SELECT id, at_ms, detail_json FROM engine_events WHERE kind = 'SCAN_COMPLETED' ORDER BY id DESC LIMIT 5`)
        .all();
    } catch {
      scanEvents = [];
    }
    const recentScans = scanEvents.flatMap((row) => {
      const detail = safeJson(row.detail_json);
      if (!detail || typeof detail.barCloseMs !== 'number') return [];
      return [
        {
          id: row.id,
          atMs: row.at_ms,
          barOpenMs: Number(detail.barOpenMs ?? 0),
          barCloseMs: Number(detail.barCloseMs),
          timeframe: detail.timeframe ?? '',
          trigger: detail.trigger ?? '',
          startedAtMs: Number(detail.startedAtMs ?? row.at_ms),
          finishedAtMs: Number(detail.finishedAtMs ?? row.at_ms),
          durationMs: Number(detail.durationMs ?? 0),
          counts: detail.counts ?? {},
          strategyCounts: detail.strategyCounts ?? {},
          symbols: Array.isArray(detail.symbols) ? detail.symbols : [],
        },
      ];
    });
    const ordersByClientId = new Map(exchangeOrders.map((order) => [order.clientOrderId, order]));
    const ordersByIntent = new Map();
    for (const order of orders) {
      const list = ordersByIntent.get(order.intent_id) ?? [];
      list.push(order);
      ordersByIntent.set(order.intent_id, list);
    }
    const positions = exchangePositions
      .filter((position) => Math.abs(Number(position.positionAmt)) > 0)
      .map((position) => {
        const direction = Number(position.positionAmt) > 0 ? 'LONG' : 'SHORT';
        const intent = intents
          .filter(
            (item) =>
              item.symbol === position.symbol && (item.side === 'BUY' ? 'LONG' : 'SHORT') === direction,
          )
          .sort((a, b) => b.id - a.id)[0];
        const localOrders = intent ? ordersByIntent.get(intent.id) ?? [] : [];
        const protectionOrders = localOrders
          .filter((order) => order.role === 'STOP_LOSS' || order.role === 'TP1' || order.role === 'TP2')
          .map((order) => {
            const exchange = ordersByClientId.get(order.client_order_id);
            return {
              localId: Number(order.id ?? 0),
              view: {
                role: order.role,
                orderId: exchange?.exchangeOrderId ?? order.exchange_order_id ?? null,
                clientOrderId: order.client_order_id,
                status: exchange?.status ?? order.status,
                qty: Number(exchange?.origQty ?? order.qty),
                stopPrice: Number(exchange?.stopPrice ?? order.stop_price),
                workingType: exchange?.workingType ?? order.working_type ?? null,
              },
            };
          });
        const stopLoss =
          protectionOrders
            .filter((item) => item.view.role === 'STOP_LOSS')
            .sort((a, b) => {
              const aActive = ACTIVE_ORDER_STATES.has(a.view.status) ? 1 : 0;
              const bActive = ACTIVE_ORDER_STATES.has(b.view.status) ? 1 : 0;
              if (bActive !== aActive) return bActive - aActive;
              if (b.view.qty !== a.view.qty) return b.view.qty - a.view.qty;
              if (b.view.stopPrice !== a.view.stopPrice) {
                return direction === 'LONG'
                  ? b.view.stopPrice - a.view.stopPrice
                  : a.view.stopPrice - b.view.stopPrice;
              }
              return b.localId - a.localId;
            })[0]?.view ?? null;
        const takeProfits = protectionOrders
          .filter((item) => item.view.role !== 'STOP_LOSS')
          .map((item) => item.view);
        const positionQty = Math.abs(Number(position.positionAmt));
        const qtyMismatch = stopLoss !== null && Math.abs(stopLoss.qty - positionQty) > Math.max(1e-9, positionQty * 1e-6);
        const decision = intent
          ? db.prepare('SELECT trace_id, ai_tp_mode FROM ai_decisions WHERE id = ?').get(intent.decision_id)
          : null;
        return {
          symbol: position.symbol,
          direction,
          positionAmt: Number(position.positionAmt),
          entryPrice: Number(position.entryPrice),
          markPrice: Number(position.markPrice),
          liquidationPrice: position.liquidationPrice ?? null,
          unrealizedPnl: Number(position.unrealizedPnl ?? 0),
          leverage: Number(position.leverage ?? 0),
          marginType: position.marginType ?? null,
          managed: Boolean(intent),
          intentId: intent?.id ?? null,
          decisionId: intent?.decision_id ?? null,
          traceId: decision?.trace_id ?? null,
          protection: intent
            ? {
                complete: false,
                stopLoss,
                takeProfits,
                nakedSinceMs: null,
                positionQty,
                qtyMismatch,
                protectionStale: stopLoss !== null && stopLoss.qty > positionQty,
                exchangeConfirmed: false,
                tpMode: decision?.ai_tp_mode ?? null,
                stopDriver: intent.stop_driver ?? null,
                initialStop: intent.initial_stop ?? intent.planned_stop ?? null,
                divergenceTrimDone: Number(intent.divergence_trim_done ?? 0) === 1,
              }
            : null,
          qtyMismatch,
        };
      });
    const orphanCount = positions.filter((item) => !item.managed).length;
    const equityUsd = Number(account?.totalEquityUsd ?? risk?.start_equity_usd ?? 0);
    const startEquity = Number(risk?.start_equity_usd ?? 0);
    const initialEquity = Number(firstRisk?.start_equity_usd ?? startEquity);
    return {
      source: 'db-snapshot',
      stale: true,
      staleReason: null,
      generatedAt: Date.now(),
      engine: {
        mode: runtime.mode,
        baseUrlHost: String(runtime.base_url ?? '').replace(/^https?:\/\//, '').split('/')[0],
        strategy: riskConfig?.strategy ?? 'chan_forecast',
        aiPolicy: riskConfig?.aiPolicy ?? 'LEGACY',
        decisionPolicy: riskConfig?.decisionPolicy ?? 'PLAN_FIRST',
        barIntervalMs: Number(riskConfig?.scheduler?.barIntervalMs ?? 3_600_000),
        phase: runtime.phase,
        lastEventLoopTickAt: runtime.last_event_loop_tick_at_ms ?? null,
        lastLoopTickAt: runtime.last_loop_tick_at_ms ?? null,
        lastMarketDataAt: runtime.last_market_data_at_ms ?? null,
        ages: { eventLoopMs: null, tradingLoopMs: null, marketDataMs: null },
        feedStatus: health?.feed_status ?? 'HALT_NEW_ENTRIES',
        reconcileStatus: health?.reconcile_status ?? 'DIRTY',
        manualPaused: Number(health?.manual_pause ?? 0) === 1,
        pauseReason: health?.pause_reason ?? null,
        globalKilled: globalRisk !== undefined,
        killReason: globalRisk?.trip_reason ?? null,
        killedAtMs: globalRisk?.updated_at_ms ?? null,
        lastScanAt: health?.last_scan_ms ?? null,
        lastReconcileAt: health?.last_reconcile_ms ?? null,
        lastError: health?.last_error ?? runtime.last_error ?? null,
      },
      account: account
        ? {
            equityUsd: Number(account.totalEquityUsd ?? equityUsd),
            availableUsd: Number(account.availableUsd ?? 0),
            unrealizedPnlUsd: Number(account.unrealizedPnlUsd ?? 0),
            realizedPnlTodayUsd: Number(risk?.realized_pnl_usd ?? 0),
          }
        : null,
      positions,
      orphanCount,
      risk: risk
        ? {
            tradeDateUtc: risk.trade_date_utc,
            equityUsd,
            realizedPnlUsd: Number(risk.realized_pnl_usd ?? 0),
            unrealizedPnlUsd: Number(account?.unrealizedPnlUsd ?? 0),
            dayLossUsd: Number(risk.realized_pnl_usd ?? 0) + Number(account?.unrealizedPnlUsd ?? 0),
            dailyLimitUsd: startEquity * Number(riskConfig.maxDailyLossPct ?? 0.05),
            drawdownUsd: initialEquity - equityUsd,
            drawdownLimitUsd: initialEquity * Number(riskConfig.maxTotalDrawdownPct ?? 0.2),
            consecutiveLosses: Number(risk.consecutive_losses ?? 0),
            cooldownUntilMs: Number(risk.cooldown_until_ms ?? 0),
            dailyTripped: Number(risk.daily_tripped ?? 0) === 1,
            globalKilled: globalRisk !== undefined,
            openPositions: positions.filter((item) => item.managed).length,
            maxConcurrentPositions: Number(riskConfig.maxConcurrentPositions ?? 1),
            riskPerTradePct: Number(riskConfig.riskPerTradePct ?? 0.015),
            maxNotionalPct: Number(riskConfig.maxNotionalPct ?? 0.85),
          }
        : null,
      lastReconcile: reconcile
        ? {
            id: reconcile.id,
            trigger: reconcile.trigger,
            startedAtMs: reconcile.started_at_ms,
            finishedAtMs: reconcile.finished_at_ms,
            durationMs: Math.max(0, reconcile.finished_at_ms - reconcile.started_at_ms),
            clean: reconcile.clean === 1,
            blocking: reconcile.blocking,
            issues: safeJson(reconcile.issues_json, []),
            summary: safeJson(reconcile.summary_json, {}),
            createdAtMs: reconcile.created_at_ms,
          }
        : null,
      recentDecisions: decisions.map((row) => ({
        id: row.id,
        traceId: row.trace_id,
        symbol: row.symbol,
        timeframe: row.timeframe,
        closedBarTimeMs: row.closed_bar_time_ms,
        modelId: row.model_id,
        promptVersion: row.prompt_version,
        latencyMs: row.latency_ms,
        promptTokens: row.prompt_tokens,
        completionTokens: row.completion_tokens,
        planDirection: row.plan_direction,
        planEntryMid: row.plan_entry_mid,
        planStopLoss: row.plan_stop_loss,
        planTp1: row.plan_tp1,
        planTp2: row.plan_tp2,
        aiAction: row.ai_action,
        aiConfidence: row.ai_confidence,
        aiSizeMultiplier: row.ai_size_multiplier,
        aiTpMode: row.ai_tp_mode,
        aiRiskFlags: safeJson(row.ai_risk_flags_json, []),
        aiReasoning: row.ai_reasoning,
        finalGateStatus: row.final_gate_status,
        rejectReason: row.reject_reason,
        labelSource: row.label_source,
        netPnlBps: row.net_pnl_bps,
        mfeBps: row.max_favorable_excursion_bps,
        maeBps: row.max_adverse_excursion_bps,
        settledAtMs: row.settled_at_ms,
        createdAtMs: row.created_at_ms,
      })),
      recentScans,
      capturedAt: saved?.captured_at_ms ?? null,
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

export function createEngineProxy(options = {}) {
  const env = options.env ?? process.env;
  const repoRoot = options.repoRoot ?? process.cwd();
  const engineUrl = (env.TRADE_ENGINE_API_URL ?? 'http://127.0.0.1:43128').replace(/\/+$/, '');
  const dbPath =
    env.TRADE_ENGINE_DB_PATH ?? path.join(repoRoot, 'work', 'trade-engine', 'data', 'trade-engine.sqlite');
  const tokenFile =
    env.TRADE_ENGINE_TOKEN_FILE ?? path.join(path.dirname(dbPath), 'api-token');
  const configPath =
    env.TRADE_ENGINE_CONFIG ?? path.join(repoRoot, 'work', 'trade-engine', 'config', 'ai-live.json');
  const nonce = crypto.randomBytes(18).toString('hex');
  let cachedToken = env.TRADE_ENGINE_API_TOKEN ?? null;

  function readRiskConfig() {
    try {
      return JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch {
      return {};
    }
  }

  function readToken(force = false) {
    if (!force && cachedToken) return cachedToken;
    if (env.TRADE_ENGINE_API_TOKEN) {
      cachedToken = env.TRADE_ENGINE_API_TOKEN;
      return cachedToken;
    }
    try {
      cachedToken = fs.readFileSync(tokenFile, 'utf8').trim() || null;
    } catch {
      cachedToken = null;
    }
    return cachedToken;
  }

  async function proxyRequest(req, res, pathname, search, body) {
    let token = readToken();
    if (!token) {
      json(res, 503, {
        error: {
          code: 'ENGINE_TOKEN_MISSING',
          message: '找不到引擎 API token：请先启动 trade-engine，或设置 TRADE_ENGINE_API_TOKEN',
        },
      });
      return;
    }
    const makeHeaders = (value) => {
      const headers = {
        Authorization: `Bearer ${value}`,
        'X-Requested-With': 'trend-workbench-bff',
      };
      if (req.headers['content-type']) headers['Content-Type'] = String(req.headers['content-type']);
      if (req.headers['x-idempotency-key']) headers['X-Idempotency-Key'] = String(req.headers['x-idempotency-key']);
      return headers;
    };
    const doFetch = (value) =>
      fetch(`${engineUrl}${mapPath(pathname)}${search}`, {
        method: req.method,
        headers: makeHeaders(value),
        body: body || undefined,
        signal: controller.signal,
      });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      let response = await doFetch(token);
      if (response.status === 401 && !env.TRADE_ENGINE_API_TOKEN) {
        const fresh = readToken(true);
        if (fresh && fresh !== token) {
          token = fresh;
          response = await doFetch(token);
        }
      }
      const text = await response.text();
      if (!response.ok) {
        res.writeHead(response.status, {
          'Content-Type': response.headers.get('content-type') ?? 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'X-Frame-Options': 'DENY',
        });
        res.end(text);
        return;
      }
      res.writeHead(200, {
        'Content-Type': response.headers.get('content-type') ?? 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
      });
      res.end(text);
    } catch (error) {
      const snapshot = pathname === '/api/engine/snapshot' ? readOfflineSnapshot(dbPath, readRiskConfig()) : null;
      if (snapshot) {
        json(res, 200, snapshot);
        return;
      }
      const aborted = controller.signal.aborted;
      json(res, 503, {
        error: {
          code: aborted ? 'ENGINE_NO_RESPONSE' : 'ENGINE_UNREACHABLE',
          message: aborted
            ? '引擎端口可达，但 12 秒内没有响应（可能是隧道已通、引擎假死）'
            : '引擎端口不可达（本地未启动，或 SSH 隧道未建立）',
        },
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async function handle(req, res, url, authContext = null) {
    if (!isEnginePath(url.pathname)) return false;
    const isVerifiedRemote = Boolean(authContext && authContext.mode === 'cf-access' && authContext.verified === true);
    const host = hostnameOf(req.headers.host);
    if (!isVerifiedRemote && !isLoopbackHost(host)) {
      json(res, 403, { error: { code: 'LOCAL_HOST_ONLY', message: '只接受回环 Host' } });
      return true;
    }
    if (url.pathname === '/api/engine/control-nonce') {
      if (req.method !== 'GET') {
        json(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'control-nonce 只支持 GET' } });
        return true;
      }
      const fetchSite = String(req.headers['sec-fetch-site'] ?? '');
      if (fetchSite && fetchSite !== 'same-origin') {
        json(res, 403, { error: { code: 'CROSS_SITE', message: 'control-nonce 只允许同源读取' } });
        return true;
      }
      json(res, 200, { nonce });
      return true;
    }
    if (req.method === 'POST') {
      const action = isControlPath(url.pathname);
      if (!action) {
        json(res, 404, { error: { code: 'NOT_FOUND', message: '未知控制接口' } });
        return true;
      }
      if (String(req.headers['x-control-token'] ?? '') !== nonce) {
        json(res, 403, { error: { code: 'CONTROL_TOKEN_REQUIRED', message: '缺少或错误的 X-Control-Token' } });
        return true;
      }
      if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
        json(res, 415, { error: { code: 'JSON_REQUIRED', message: 'Content-Type 必须是 application/json' } });
        return true;
      }
      const idempotencyKey = String(req.headers['x-idempotency-key'] ?? '').trim();
      if (idempotencyKey.length < 8 || idempotencyKey.length > 128) {
        json(res, 400, {
          error: { code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'X-Idempotency-Key 必须是 8–128 字符' },
        });
        return true;
      }
      let body;
      try {
        body = await readBody(req);
      } catch {
        json(res, 413, { error: { code: 'BODY_TOO_LARGE', message: '请求体超过 64 KiB' } });
        return true;
      }
      if (isVerifiedRemote) {
        console.log(`[remote-access] control ${action} by ${authContext.email ?? 'unknown'}`);
      }
      await proxyRequest(req, res, url.pathname, url.search, body);
      return true;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      json(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: '只支持 GET/HEAD/POST' } });
      return true;
    }
    await proxyRequest(req, res, url.pathname, url.search, null);
    return true;
  }

  return {
    handle,
    isEnginePath,
    controlNonce: nonce,
    engineUrl,
    tokenFile,
    dbPath,
  };
}