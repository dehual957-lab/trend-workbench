/**
 * 实盘下单的桌面通知：只做去重与文案，不直接依赖 DOM，便于单测。
 * 真正的 Notification 调用在 use-execution-notifications 中。
 */
import type { ExecutionEventView } from './live-engine-types';

export interface ExecutionNotification {
  id: number;
  title: string;
  body: string;
  critical: boolean;
}

function round(value: number): number {
  return Number(value.toFixed(6));
}

function displaySymbol(symbol: string | null): string {
  if (!symbol) return '未知标的';
  return symbol.replace(/USDT$/, '/USDT');
}

export function describeExecution(event: ExecutionEventView): ExecutionNotification | null {
  const symbol = displaySymbol(event.symbol);
  if (event.kind === 'ORDER_SUBMITTED') {
    const parts: string[] = [];
    if (event.filledQty !== null) parts.push(`数量 ${round(event.filledQty)}`);
    if (event.avgEntryPrice !== null) parts.push(`入场 ${round(event.avgEntryPrice)}`);
    if (event.stopLossOrderId) parts.push('止损已挂');
    if (event.tpOrders.length > 0) parts.push(`止盈 ${event.tpOrders.length} 张`);
    return { id: event.id, title: `实盘下单 · ${symbol}`, body: parts.join(' · ') || '入场单已成交', critical: false };
  }
  if (event.kind === 'EXECUTION_FINISHED') {
    const status = event.status ?? '';
    if (!['EMERGENCY_CLOSED', 'FAILED', 'ENTRY_NOT_FILLED'].includes(status)) return null;
    return {
      id: event.id,
      title: `执行异常 · ${symbol}`,
      body: `${status}${event.detail ? ` · ${event.detail}` : ''}`,
      critical: true,
    };
  }
  return null;
}

export function pickNewExecutions(
  events: ExecutionEventView[],
  lastSeenId: number,
): { notifications: ExecutionNotification[]; maxId: number } {
  let maxId = lastSeenId;
  const notifications: ExecutionNotification[] = [];
  for (const event of events) {
    if (event.id <= lastSeenId) continue;
    maxId = Math.max(maxId, event.id);
    const described = describeExecution(event);
    if (described) notifications.push(described);
  }
  notifications.sort((a, b) => a.id - b.id);
  return { notifications, maxId };
}

export function desktopNotificationsSupported(): boolean {
  return typeof window !== 'undefined' && typeof Notification !== 'undefined';
}

export async function requestDesktopNotificationPermission(): Promise<boolean> {
  if (!desktopNotificationsSupported()) return false;
  if (Notification.permission === 'granted') return true;
  if (Notification.permission === 'denied') return false;
  try {
    return (await Notification.requestPermission()) === 'granted';
  } catch {
    return false;
  }
}