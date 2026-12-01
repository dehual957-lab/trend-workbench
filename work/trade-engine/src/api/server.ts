/**
 * 仅监听 127.0.0.1 的轻量控制面。
 *
 * 读接口只读内存快照与轻量 SQLite 查询；控制写接口返回 202，
 * 执行与 HTTP 生命周期解耦。所有 POST 必须带 Bearer + X-Idempotency-Key。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import type { Db } from '../db/client.ts';
import type { RuntimeConfig } from '../config.ts';
import { createControlAudit, getControlAudit, updateControlAudit } from '../db/audit.ts';
import { getDecisionDetail, ledgerSummary, listDecisions, listGlobalEvents, latestPreflightView, configView, recentScanEvents, reconcileReportViews } from './queries.ts';
import {
  buildOrderLogBundle,
  getOrderLogDetail,
  getOrderLogDetailByDecisionId,
  listOrderLogs,
} from '../logging/order-log-store.ts';
import { buildOfflineReviewReport } from '../training/offline-reviewer.ts';
import type { LiveState } from './state.ts';
import {
  buildStrategiesHubView,
  killEngine,
  pauseEngine,
  reconcileNow,
  updateStrategiesControl,
  type ControlDeps,
  type KillResult,
} from './control.ts';

export interface ControlApiOptions {
  db: Db;
  config: RuntimeConfig;
  state: LiveState;
  control: ControlDeps;
  logger?: (line: string) => void;
  port?: number;
}

export interface ControlApiHandle {
  port: number;
  tokenPath: string;
  close: () => Promise<void>;
}

const MAX_BODY_BYTES = 64 * 1024;
const CONTROL_ACTIONS = new Set(['pause', 'reconcile', 'kill', 'strategies']);

class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function json(res: http.ServerResponse, status: number, value: unknown): void {
  if (res.writableEnded) return;
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  });
  res.end(body);
}

function hostnameOf(hostHeader: string | undefined): string {
  if (!hostHeader) return '';
  try {
    return new URL(`http://${hostHeader}`).hostname;
  } catch {
    return '';
  }
}

function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new ApiError(413, 'BODY_TOO_LARGE', '请求体超过 64 KiB'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', (error) => reject(error));
  });
}

function parseJsonBody(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiError(400, 'INVALID_JSON', '请求体不是合法 JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ApiError(400, 'INVALID_JSON', '请求体必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

export function resolveApiToken(config: RuntimeConfig, env: Record<string, string | undefined> = process.env): {
  token: string;
  tokenPath: string;
} {
  const tokenPath = path.join(path.dirname(config.dbPath), 'api-token');
  const envToken = env.TRADE_ENGINE_API_TOKEN;
  if (envToken && envToken.length >= 16) return { token: envToken, tokenPath };
  try {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (existing.length >= 16) return { token: existing, tokenPath };
  } catch {
    /* 首次启动生成 */
  }
  const token = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  fs.writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(tokenPath, 0o600);
  } catch {
    /* Windows 上 chmod 语义有限，依赖用户目录权限 */
  }
  return { token, tokenPath };
}

export async function startControlApi(options: ControlApiOptions): Promise<ControlApiHandle> {
  const { db, config, state, control } = options;
  const log = options.logger ?? (() => {});
  const { token, tokenPath } = resolveApiToken(config);
  const requestedPort = options.port ?? Number(process.env.TRADE_ENGINE_API_PORT ?? '43128');
  const port = Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort < 65536 ? requestedPort : 43128;
  let actualPort = port;

  const lastActionAt = new Map<string, number>();

  const server = http.createServer(async (req, res) => {
    try {
      const host = hostnameOf(req.headers.host);
      if (!isLoopbackHost(host)) throw new ApiError(403, 'LOCAL_HOST_ONLY', '只接受回环 Host');
      if (req.method === 'OPTIONS') throw new ApiError(405, 'CORS_DISABLED', '不响应跨域预检');
      const auth = req.headers.authorization ?? '';
      if (!auth.startsWith('Bearer ') || !safeEqual(auth.slice(7), token)) {
        throw new ApiError(401, 'UNAUTHORIZED', '缺少或错误的 Bearer token');
      }

      const url = new URL(req.url ?? '/', `http://127.0.0.1:${actualPort}`);
      const pathname = url.pathname;

      if (req.method === 'GET') {
        if (pathname === '/api/v1/health') {
          return json(res, 200, { ok: true, engine: state.snapshot('live').engine });
        }
        if (pathname === '/api/v1/snapshot') {
          return json(res, 200, state.snapshot('live'));
        }
        if (pathname === '/api/v1/decisions') {
          return json(
            res,
            200,
            listDecisions(db, {
              limit: numberParam(url, 'limit', 50),
              before: optionalNumberParam(url, 'before'),
              symbol: url.searchParams.get('symbol') ?? undefined,
              action: url.searchParams.get('action') ?? undefined,
              status: url.searchParams.get('status') ?? undefined,
            }),
          );
        }
        const decisionMatch = /^\/api\/v1\/decisions\/(\d+)$/.exec(pathname);
        if (decisionMatch) {
          const detail = getDecisionDetail(db, Number(decisionMatch[1]));
          if (!detail) throw new ApiError(404, 'NOT_FOUND', '决策不存在');
          return json(res, 200, detail);
        }
        if (pathname === '/api/v1/ledger/summary') {
          return json(
            res,
            200,
            ledgerSummary(db, {
              fromMs: optionalNumberParam(url, 'fromMs'),
              toMs: optionalNumberParam(url, 'toMs'),
            }),
          );
        }
        if (pathname === '/api/v1/reconcile/reports') {
          return json(res, 200, reconcileReportViews(db, numberParam(url, 'limit', 20)));
        }
        if (pathname === '/api/v1/scans') {
          return json(res, 200, { scans: recentScanEvents(db, numberParam(url, 'limit', 5)) });
        }
        if (pathname === '/api/v1/logs/orders') {
          return json(
            res,
            200,
            {
              source: 'live',
              ...listOrderLogs(db, {
                limit: numberParam(url, 'limit', 30),
                beforeId: optionalNumberParam(url, 'beforeId'),
                symbol: url.searchParams.get('symbol') ?? undefined,
                strategyId: url.searchParams.get('strategyId') ?? undefined,
                direction: url.searchParams.get('direction') ?? undefined,
                stage: url.searchParams.get('stage') ?? undefined,
                gateStatus: url.searchParams.get('gateStatus') ?? undefined,
                anomaly: url.searchParams.get('anomaly') ?? undefined,
                fromMs: optionalNumberParam(url, 'fromMs'),
                toMs: optionalNumberParam(url, 'toMs'),
                q: url.searchParams.get('q') ?? undefined,
                configuredSymbols: config.live.symbols.map((item) => item.symbol),
              }),
            },
          );
        }
        const orderLogByDecisionMatch = /^\/api\/v1\/logs\/orders\/by-decision\/(\d+)$/.exec(pathname);
        if (orderLogByDecisionMatch) {
          const detail = getOrderLogDetailByDecisionId(db, Number(orderLogByDecisionMatch[1]));
          if (!detail) throw new ApiError(404, 'NOT_FOUND', '该决策暂无下单日志');
          return json(res, 200, { source: 'live', ...detail });
        }
        const orderLogBundleMatch = /^\/api\/v1\/logs\/orders\/(\d+)\/bundle$/.exec(pathname);
        if (orderLogBundleMatch) {
          const bundle = buildOrderLogBundle(db, Number(orderLogBundleMatch[1]));
          if (!bundle) throw new ApiError(404, 'NOT_FOUND', '下单日志不存在');
          const safeSym = bundle.orderLog.symbol.replace(/[^A-Z0-9_-]/gi, '');
          const safeStrat = bundle.orderLog.strategyCode.replace(/[^A-Z0-9_-]/gi, '');
          const filename = `order-log-${bundle.orderLog.id}-${safeSym}-${safeStrat}.json`;
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': `attachment; filename="${filename}"`,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
            'X-Frame-Options': 'DENY',
          });
          res.end(JSON.stringify(bundle, null, 2));
          return;
        }
        const orderLogDetailMatch = /^\/api\/v1\/logs\/orders\/(\d+)$/.exec(pathname);
        if (orderLogDetailMatch) {
          const detail = getOrderLogDetail(db, Number(orderLogDetailMatch[1]));
          if (!detail) throw new ApiError(404, 'NOT_FOUND', '下单日志不存在');
          return json(res, 200, { source: 'live', ...detail });
        }
        if (pathname === '/api/v1/logs/events') {
          return json(
            res,
            200,
            listGlobalEvents(db, {
              limit: numberParam(url, 'limit', 50),
              beforeId: optionalNumberParam(url, 'beforeId'),
              kind: url.searchParams.get('kind') ?? undefined,
              symbol: url.searchParams.get('symbol') ?? undefined,
              traceId: url.searchParams.get('traceId') ?? undefined,
              intentId: optionalNumberParam(url, 'intentId'),
              decisionId: optionalNumberParam(url, 'decisionId'),
              fromMs: optionalNumberParam(url, 'fromMs'),
              toMs: optionalNumberParam(url, 'toMs'),
            }),
          );
        }
        if (pathname === '/api/v1/config') {
          return json(res, 200, configView(config));
        }
        if (pathname === '/api/v1/strategies') {
          return json(res, 200, buildStrategiesHubView(db, config, control.archetypeRegistry));
        }
        if (pathname === '/api/v1/preflight/latest') {
          return json(res, 200, { report: latestPreflightView(db) });
        }
        if (pathname === '/api/v1/review/offline') {
          const rawSinceDays = url.searchParams.get('sinceDays');
          let sinceMs: number | undefined;
          if (rawSinceDays === null || rawSinceDays === '') {
            sinceMs = Date.now() - 30 * 86_400_000;
          } else {
            const parsedDays = Number(rawSinceDays);
            if (Number.isFinite(parsedDays) && parsedDays === 0) {
              sinceMs = undefined;
            } else {
              const days = Number.isFinite(parsedDays) && parsedDays > 0 ? Math.min(3650, parsedDays) : 30;
              sinceMs = Date.now() - days * 86_400_000;
            }
          }
          const limit = optionalNumberParam(url, 'limit');
          return json(res, 200, buildOfflineReviewReport(db, { sinceMs, limit }));
        }
        const controlMatch = /^\/api\/v1\/control\/(\d+)$/.exec(pathname);
        if (controlMatch) {
          const row = getControlAudit(db, Number(controlMatch[1]));
          if (!row) throw new ApiError(404, 'NOT_FOUND', '控制动作不存在');
          return json(res, 200, {
            id: row.id,
            action: row.action,
            status: row.status,
            ok: row.ok === null ? null : row.ok === 1,
            result: row.result_json ? JSON.parse(row.result_json) : null,
            requestedAtMs: row.requested_at_ms,
            startedAtMs: row.started_at_ms,
            completedAtMs: row.completed_at_ms,
          });
        }
        throw new ApiError(404, 'NOT_FOUND', '未知读接口');
      }

      if (req.method === 'POST') {
        const match = /^\/api\/v1\/control\/(pause|reconcile|kill|strategies)$/.exec(pathname);
        if (!match) throw new ApiError(404, 'NOT_FOUND', '未知控制接口');
        const action = match[1] as 'pause' | 'reconcile' | 'kill' | 'strategies';
        if (!CONTROL_ACTIONS.has(action)) throw new ApiError(404, 'NOT_FOUND', '未知控制动作');
        if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
          throw new ApiError(415, 'JSON_REQUIRED', 'Content-Type 必须是 application/json');
        }
        const idempotencyKey = String(req.headers['x-idempotency-key'] ?? '').trim();
        if (idempotencyKey.length < 8 || idempotencyKey.length > 128) {
          throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'X-Idempotency-Key 必须是 8–128 字符');
        }
        const now = Date.now();
        const raw = await readBody(req);
        const body = parseJsonBody(raw);
        const audit = createControlAudit(db, {
          idempotencyKey,
          action,
          payloadJson: raw || null,
          nowMs: now,
        });
        if (!audit.created) {
          return json(res, 202, { controlAuditId: audit.row.id, status: audit.row.status, duplicate: true });
        }
        const last = lastActionAt.get(action) ?? 0;
        if (now - last < 1_000) {
          updateControlAudit(db, audit.row.id, {
            status: 'FAILED',
            ok: false,
            resultJson: JSON.stringify({ error: 'RATE_LIMITED' }),
          });
          throw new ApiError(429, 'RATE_LIMITED', '控制动作至少间隔 1 秒');
        }
        const auditId = audit.row.id;

        if (action === 'pause') {
          lastActionAt.set(action, now);
          const reason = typeof body.reason === 'string' && body.reason.length <= 200 ? body.reason : 'MANUAL';
          pauseEngine(control, reason, now);
          updateControlAudit(db, auditId, {
            status: 'SUCCEEDED',
            ok: true,
            resultJson: JSON.stringify({ paused: true, reason }),
            completedAtMs: Date.now(),
          });
          return json(res, 200, { controlAuditId: auditId, status: 'SUCCEEDED', result: { paused: true, reason } });
        }

        if (action === 'strategies') {
          lastActionAt.set(action, now);
          try {
            const updated = await updateStrategiesControl(control, body, now);
            updateControlAudit(db, auditId, {
              status: 'SUCCEEDED',
              ok: true,
              resultJson: JSON.stringify({
                preset: updated.preset,
                routingMode: updated.routingMode,
                enabledStrategies: updated.enabledStrategies,
              }),
              completedAtMs: Date.now(),
            });
            return json(res, 200, { controlAuditId: auditId, status: 'SUCCEEDED', result: updated });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            updateControlAudit(db, auditId, {
              status: 'FAILED',
              ok: false,
              resultJson: JSON.stringify({ error: message }),
              completedAtMs: Date.now(),
            });
            throw new ApiError(400, 'INVALID_STRATEGY_CONFIG', message);
          }
        }

        if (action === 'reconcile') {
          lastActionAt.set(action, now);
          void (async () => {
            try {
              const result = await reconcileNow(control);
              updateControlAudit(db, auditId, {
                status: 'SUCCEEDED',
                ok: true,
                resultJson: JSON.stringify(result),
              });
            } catch (error) {
              updateControlAudit(db, auditId, {
                status: 'FAILED',
                ok: false,
                resultJson: JSON.stringify({ error: (error as Error).message }),
              });
              log(`[api] reconcile 失败: ${(error as Error).message}`);
            }
          })();
          return json(res, 202, { controlAuditId: auditId, status: 'IN_PROGRESS' });
        }

        if (body.confirm !== 'FLATTEN') {
          updateControlAudit(db, auditId, {
            status: 'FAILED',
            ok: false,
            resultJson: JSON.stringify({ error: 'confirm must be FLATTEN' }),
          });
          throw new ApiError(400, 'CONFIRM_REQUIRED', 'kill 需要 confirm: "FLATTEN"');
        }
        const flatten = body.flatten !== false;
        const reason = typeof body.reason === 'string' && body.reason.length <= 200 ? body.reason : 'KILL_SWITCH';
        lastActionAt.set(action, now);
        void (async () => {
          try {
            const result: KillResult = await killEngine(control, { flatten, reason, auditId });
            const ok = result.errors.length === 0;
            updateControlAudit(db, auditId, {
              status: ok ? 'SUCCEEDED' : 'FAILED',
              ok,
              resultJson: JSON.stringify(result),
            });
          } catch (error) {
            updateControlAudit(db, auditId, {
              status: 'FAILED',
              ok: false,
              resultJson: JSON.stringify({ error: (error as Error).message }),
            });
            log(`[api] kill 失败: ${(error as Error).message}`);
          }
        })();
        return json(res, 202, { controlAuditId: auditId, status: 'IN_PROGRESS' });
      }

      throw new ApiError(405, 'METHOD_NOT_ALLOWED', '只支持 GET/POST');
    } catch (error) {
      if (error instanceof ApiError) {
        return json(res, error.status, { error: { code: error.code, message: error.message } });
      }
      log(`[api] 未处理异常: ${(error as Error).stack ?? (error as Error).message}`);
      return json(res, 500, { error: { code: 'INTERNAL', message: '控制面内部错误' } });
    }
  });

  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  actualPort = typeof address === 'object' && address ? address.port : port;
  try {
    fs.writeFileSync(path.join(path.dirname(config.dbPath), 'api-port'), `${actualPort}\n`, { mode: 0o600 });
  } catch {
    /* 端口文件只用于本地 BFF 发现，失败不影响控制面 */
  }
  log(`[api] control plane listening on 127.0.0.1:${actualPort}`);

  return {
    port: actualPort,
    tokenPath,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function numberParam(url: URL, name: string, fallback: number): number {
  const value = Number(url.searchParams.get(name) ?? '');
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

function optionalNumberParam(url: URL, name: string): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.trunc(value) : undefined;
}