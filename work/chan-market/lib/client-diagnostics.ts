/**
 * 前端轻量诊断环形缓冲（仅存浏览器内存，上限 100 条，不含任何密钥或凭证）。
 *
 * 用于排障前后端联动问题：记录 BFF 请求错误、超时、离线 db-snapshot 降级、
 * 以及控制动作的 idempotencyKey / controlAuditId。
 */

export type ClientDiagnosticLevel = 'info' | 'warn' | 'error';

export interface ClientDiagnosticEntry {
  id: number;
  atMs: number;
  level: ClientDiagnosticLevel;
  category: 'api' | 'offline-fallback' | 'control';
  path: string;
  status: number | null;
  durationMs: number | null;
  code: string | null;
  detail: string;
}

const MAX_ENTRIES = 100;
let seq = 1;
const buffer: ClientDiagnosticEntry[] = [];

export function recordClientDiagnostic(
  input: Omit<ClientDiagnosticEntry, 'id' | 'atMs'> & { atMs?: number },
): ClientDiagnosticEntry {
  const entry: ClientDiagnosticEntry = {
    id: seq++,
    atMs: input.atMs ?? Date.now(),
    level: input.level,
    category: input.category,
    path: input.path,
    status: input.status,
    durationMs: input.durationMs,
    code: input.code,
    detail: input.detail,
  };
  buffer.push(entry);
  if (buffer.length > MAX_ENTRIES) {
    buffer.splice(0, buffer.length - MAX_ENTRIES);
  }
  return entry;
}

export function getClientDiagnostics(limit = 50): ClientDiagnosticEntry[] {
  return buffer.slice(-Math.max(1, Math.min(MAX_ENTRIES, limit))).reverse();
}

export function clearClientDiagnostics(): void {
  buffer.length = 0;
}

export function formatClientDiagnosticsMarkdown(limit = 20): string {
  const items = getClientDiagnostics(limit);
  if (items.length === 0) return '（前端诊断缓冲为空：近期无异常请求或控制动作记录）';
  const lines = ['### 前端诊断摘要（最近记录）', ''];
  for (const item of items) {
    const ts = new Date(item.atMs).toISOString();
    const status = item.status !== null ? ` HTTP ${item.status}` : '';
    const dur = item.durationMs !== null ? ` (${item.durationMs}ms)` : '';
    const code = item.code ? ` [${item.code}]` : '';
    lines.push(`- \`${ts}\` **${item.level.toUpperCase()}** \`${item.category}\` \`${item.path}\`${status}${dur}${code}: ${item.detail}`);
  }
  return lines.join('\n');
}
