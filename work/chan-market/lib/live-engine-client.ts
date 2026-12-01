import type {
  ControlAuditView,
  DecisionDetail,
  EngineSnapshot,
  GlobalEventsResponse,
  LedgerSummary,
  OfflineReviewReportView,
  OrderLogBundleView,
  OrderLogDetailView,
  OrderLogsListResponse,
  OrderLogsQueryParams,
  PreflightReportView,
  RuntimeConfigView,
  StrategiesHubView,
} from './live-engine-types.ts';
import { recordClientDiagnostic } from './client-diagnostics.ts';

export class LiveEngineError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'LiveEngineError';
    this.status = status;
    this.code = code;
  }
}

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

export interface LiveEngineClientOptions {
  basePath?: string;
  fetchImpl?: Fetcher;
  now?: () => number;
}

export interface LiveEngineClient {
  fetchSnapshot(signal?: AbortSignal): Promise<EngineSnapshot>;
  fetchDecision(id: number, signal?: AbortSignal): Promise<DecisionDetail>;
  fetchLedgerSummary(params?: { fromMs?: number; toMs?: number }, signal?: AbortSignal): Promise<LedgerSummary>;
  fetchOfflineReview(params?: { sinceDays?: number; limit?: number }, signal?: AbortSignal): Promise<OfflineReviewReportView>;
  fetchPreflightLatest(signal?: AbortSignal): Promise<PreflightReportView | null>;
  fetchConfig(signal?: AbortSignal): Promise<RuntimeConfigView>;
  fetchStrategies(signal?: AbortSignal): Promise<StrategiesHubView>;
  fetchOrderLogs(params?: OrderLogsQueryParams, signal?: AbortSignal): Promise<OrderLogsListResponse>;
  fetchOrderLog(id: number, signal?: AbortSignal): Promise<OrderLogDetailView>;
  fetchOrderLogByDecision(decisionId: number, signal?: AbortSignal): Promise<OrderLogDetailView>;
  fetchOrderLogBundle(id: number, signal?: AbortSignal): Promise<OrderLogBundleView>;
  orderLogBundleUrl(id: number): string;
  fetchGlobalEvents(
    params?: { limit?: number; beforeId?: number; kind?: string; symbol?: string; traceId?: string; intentId?: number },
    signal?: AbortSignal,
  ): Promise<GlobalEventsResponse>;
  fetchControl(id: number, signal?: AbortSignal): Promise<ControlAuditView>;
  control(
    action: 'pause' | 'reconcile' | 'kill' | 'strategies',
    payload: Record<string, unknown>,
    idempotencyKey: string,
  ): Promise<{ controlAuditId: number; status: string; result?: unknown }>;
  controlNonce(): Promise<string>;
}

function randomKey(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID();
  return `ctl-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function createLiveEngineClient(options: LiveEngineClientOptions = {}): LiveEngineClient {
  const basePath = options.basePath ?? '/api/engine';
  const fetcher: Fetcher = options.fetchImpl ?? ((input, init) => fetch(input, init));
  let nonce: string | null = null;

  async function read<T>(path: string, init: RequestInit = {}): Promise<T> {
    const startedAt = options.now ? options.now() : Date.now();
    let response: Response;
    try {
      response = await fetcher(`${basePath}${path}`, {
        ...init,
        headers: {
          Accept: 'application/json',
          ...(init.headers ?? {}),
        },
      });
    } catch (caught) {
      const durationMs = (options.now ? options.now() : Date.now()) - startedAt;
      if (!(caught instanceof Error && caught.name === 'AbortError')) {
        recordClientDiagnostic({
          level: 'error',
          category: 'api',
          path,
          status: null,
          durationMs,
          code: 'NETWORK_ERROR',
          detail: caught instanceof Error ? caught.message : String(caught),
        });
      }
      throw caught;
    }
    const durationMs = (options.now ? options.now() : Date.now()) - startedAt;
    const text = await response.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!response.ok) {
      const error = (body as { error?: { code?: string; message?: string } } | null)?.error;
      const code = error?.code ?? 'ENGINE_ERROR';
      const message = error?.message ?? `控制面请求失败（HTTP ${response.status}）`;
      recordClientDiagnostic({
        level: response.status >= 500 ? 'error' : 'warn',
        category: 'api',
        path,
        status: response.status,
        durationMs,
        code,
        detail: message,
      });
      throw new LiveEngineError(response.status, code, message);
    }
    if (body && typeof body === 'object' && (body as { source?: string }).source === 'db-snapshot') {
      recordClientDiagnostic({
        level: 'warn',
        category: 'offline-fallback',
        path,
        status: response.status,
        durationMs,
        code: 'DB_SNAPSHOT',
        detail: '引擎离线，已降级读取本地 SQLite 快照',
      });
    }
    return body as T;
  }

  async function ensureNonce(): Promise<string> {
    if (nonce) return nonce;
    const body = await read<{ nonce: string }>('/control-nonce');
    nonce = body.nonce;
    return nonce;
  }

  return {
    fetchSnapshot: (signal) => read<EngineSnapshot>('/snapshot', { signal }),
    fetchDecision: (id, signal) => read<DecisionDetail>(`/decisions/${id}`, { signal }),
    fetchLedgerSummary: (params = {}, signal) => {
      const query = new URLSearchParams();
      if (params.fromMs !== undefined) query.set('fromMs', String(params.fromMs));
      if (params.toMs !== undefined) query.set('toMs', String(params.toMs));
      const suffix = query.toString() ? `?${query.toString()}` : '';
      return read<LedgerSummary>(`/ledger/summary${suffix}`, { signal });
    },
    fetchOfflineReview: (params = {}, signal) => {
      const query = new URLSearchParams();
      if (params.sinceDays !== undefined) query.set('sinceDays', String(params.sinceDays));
      if (params.limit !== undefined) query.set('limit', String(params.limit));
      const suffix = query.toString() ? `?${query.toString()}` : '';
      return read<OfflineReviewReportView>(`/review/offline${suffix}`, { signal });
    },
    fetchPreflightLatest: async (signal) => {
      const body = await read<{ report: PreflightReportView | null }>('/preflight/latest', { signal });
      return body.report;
    },
    fetchConfig: (signal) => read<RuntimeConfigView>('/config', { signal }),
    fetchStrategies: (signal) => read<StrategiesHubView>('/strategies', { signal }),
    fetchOrderLogs: (params = {}, signal) => {
      const query = new URLSearchParams();
      if (params.limit !== undefined) query.set('limit', String(params.limit));
      if (params.beforeId !== undefined) query.set('beforeId', String(params.beforeId));
      if (params.symbol) query.set('symbol', params.symbol);
      if (params.strategyId) query.set('strategyId', params.strategyId);
      if (params.direction) query.set('direction', params.direction);
      if (params.stage) query.set('stage', params.stage);
      if (params.gateStatus) query.set('gateStatus', params.gateStatus);
      if (params.anomaly) query.set('anomaly', params.anomaly);
      if (params.fromMs !== undefined) query.set('fromMs', String(params.fromMs));
      if (params.toMs !== undefined) query.set('toMs', String(params.toMs));
      if (params.q) query.set('q', params.q);
      const suffix = query.toString() ? `?${query.toString()}` : '';
      return read<OrderLogsListResponse>(`/logs/orders${suffix}`, { signal });
    },
    fetchOrderLog: (id, signal) => read<OrderLogDetailView>(`/logs/orders/${id}`, { signal }),
    fetchOrderLogByDecision: (decisionId, signal) =>
      read<OrderLogDetailView>(`/logs/orders/by-decision/${decisionId}`, { signal }),
    fetchOrderLogBundle: (id, signal) => read<OrderLogBundleView>(`/logs/orders/${id}/bundle`, { signal }),
    orderLogBundleUrl: (id) => `${basePath}/logs/orders/${id}/bundle`,
    fetchGlobalEvents: (params = {}, signal) => {
      const query = new URLSearchParams();
      if (params.limit !== undefined) query.set('limit', String(params.limit));
      if (params.beforeId !== undefined) query.set('beforeId', String(params.beforeId));
      if (params.kind) query.set('kind', params.kind);
      if (params.symbol) query.set('symbol', params.symbol);
      if (params.traceId) query.set('traceId', params.traceId);
      if (params.intentId !== undefined) query.set('intentId', String(params.intentId));
      const suffix = query.toString() ? `?${query.toString()}` : '';
      return read<GlobalEventsResponse>(`/logs/events${suffix}`, { signal });
    },
    fetchControl: (id, signal) => read<ControlAuditView>(`/control/${id}`, { signal }),
    control: async (action, payload, idempotencyKey) => {
      const send = async () => {
        const token = await ensureNonce();
        const res = await read<{ controlAuditId: number; status: string; result?: unknown }>(`/control/${action}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Control-Token': token,
            'X-Idempotency-Key': idempotencyKey,
          },
          body: JSON.stringify(payload),
        });
        recordClientDiagnostic({
          level: 'info',
          category: 'control',
          path: `/control/${action}`,
          status: 200,
          durationMs: null,
          code: res.status,
          detail: `audit=#${res.controlAuditId} key=${idempotencyKey.slice(0, 12)}`,
        });
        return res;
      };
      try {
        return await send();
      } catch (error) {
        // BFF 重启后 nonce 会换；重新取一次再提交，避免页面必须刷新。
        if (error instanceof LiveEngineError && error.status === 403) {
          nonce = null;
          return send();
        }
        throw error;
      }
    },
    controlNonce: ensureNonce,
  };
}

export function controlIdempotencyKey(): string {
  return randomKey();
}
