/**
 * 实盘引擎状态的纯展示逻辑（可单测，不依赖 React）。
 * 数据来自 /api/engine/status（只读 SQLite 视图）。
 */

export interface EnginePosition {
  id: number;
  symbol: string;
  side: string;
  state: string;
  mode: string;
  qty: number;
  entryPrice: number;
  stopPrice: number;
  tp1: number;
  tpMode?: string | null;
  riskUsd: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface EngineDecision {
  id: number;
  symbol: string;
  closedBarTimeMs: number;
  action: string;
  confidence: number | null;
  gateStatus: string;
  rejectReason: string | null;
  reasoning: string;
  netPnlBps: number | null;
  labelSource: string | null;
  createdAtMs: number;
}

export interface EngineStatusPayload {
  available: boolean;
  reason?: string;
  generatedAt?: number;
  health?: {
    feedStatus: string;
    reconcileStatus: string;
    lastScanMs: number | null;
    lastReconcileMs: number | null;
    lastError: string | null;
    updatedAtMs: number | null;
    staleMs: number | null;
  };
  openPositions?: EnginePosition[];
  recentDecisions?: EngineDecision[];
  today?: { date: string; realizedPnlUsd: number; closedCount: number; wins: number; losses: number };
  allTime?: { closedCount: number; realizedPnlUsd: number };
}

export type EngineLevel = 'ok' | 'warn' | 'bad' | 'unknown';

/** 健康度：只有 feed=HEALTHY 且 reconcile=CLEAN 才算 ok；对账/行情任一异常都不能算健康。 */
export function engineHealthLevel(payload: EngineStatusPayload | null): EngineLevel {
  const health = payload?.health;
  if (!payload?.available || !health) return 'unknown';
  if (health.feedStatus !== 'HEALTHY' || health.reconcileStatus !== 'CLEAN') return 'bad';
  if (typeof health.staleMs === 'number' && health.staleMs > 120_000) return 'warn';
  return 'ok';
}

/** 带符号的 USDT 金额；小额保留 4 位，避免 -0.0066 被显示成 0.00。 */
export function formatSignedUsd(value: number | null | undefined, digits = 4): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const fixed = value.toFixed(digits);
  return value > 0 ? `+${fixed}` : fixed;
}

/** 面板标题右侧的状态说明，中文/英文各一份。 */
export function engineStatusLabel(payload: EngineStatusPayload | null): { zh: string; en: string } {
  const health = payload?.health;
  if (!payload?.available) return { zh: '引擎未接入', en: 'Engine not connected' };
  if (!health) return { zh: '状态未知', en: 'Status unknown' };
  if (health.feedStatus !== 'HEALTHY') return { zh: '行情熔断', en: 'Feed halted' };
  if (health.reconcileStatus !== 'CLEAN') return { zh: '对账异常', en: 'Reconcile dirty' };
  if (typeof health.staleMs === 'number' && health.staleMs > 120_000) return { zh: '心跳滞后', en: 'Heartbeat stale' };
  return { zh: '运行正常', en: 'Healthy' };
}

/** 决策结果标签：把 final_gate_status 翻成一眼能看懂的中文/英文。 */
export function decisionLabel(action: string, gateStatus: string): { zh: string; en: string } {
  if (gateStatus === 'EXECUTED') return { zh: '已执行', en: 'Executed' };
  if (gateStatus === 'VETOED_BY_AI') return { zh: 'AI 否决', en: 'AI veto' };
  if (gateStatus === 'AI_FALLBACK_HOLD') return { zh: '降级 HOLD', en: 'Fallback hold' };
  if (action === 'HOLD') return { zh: '观望', en: 'Hold' };
  return { zh: '风控拦截', en: 'Risk rejected' };
}
