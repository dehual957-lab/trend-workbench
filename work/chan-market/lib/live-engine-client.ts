import type {
  ControlAuditView,
  DecisionDetail,
  EngineSnapshot,
  LedgerSummary,
  OfflineReviewReportView,
  PreflightReportView,
  RuntimeConfigView,
  StrategiesHubView,
} from './live-engine-types.ts';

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
    const response = await fetcher(`${basePath}${path}`, {
      ...init,
      headers: {
        Accept: 'application/json',
        ...(init.headers ?? {}),
      },
    });
    const text = await response.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!response.ok) {
      const error = (body as { error?: { code?: string; message?: string } } | null)?.error;
      throw new LiveEngineError(
        response.status,
        error?.code ?? 'ENGINE_ERROR',
        error?.message ?? `控制面请求失败（HTTP ${response.status}）`,
      );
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
    fetchControl: (id, signal) => read<ControlAuditView>(`/control/${id}`, { signal }),
    control: async (action, payload, idempotencyKey) => {
      const send = async () => {
        const token = await ensureNonce();
        return read<{ controlAuditId: number; status: string; result?: unknown }>(`/control/${action}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Control-Token': token,
            'X-Idempotency-Key': idempotencyKey,
          },
          body: JSON.stringify(payload),
        });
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
