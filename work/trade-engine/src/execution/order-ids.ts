/** 子单 clientOrderId 的唯一生成/解析入口。 */

export const CLIENT_ORDER_ID_MAX = 36;

export type ChildRole = 'STOP_LOSS' | 'TP1' | 'TP2' | 'EMERGENCY_CLOSE';

const ROLE_SUFFIX: Record<ChildRole, string> = {
  STOP_LOSS: 'SL',
  TP1: 'T1',
  TP2: 'T2',
  EMERGENCY_CLOSE: 'EM',
};

/**
 * 保护单后缀：_SL / _SLR1.._SLRn / _T1 / _T2 / _EM。
 * 任何新的保护单后缀都必须加进这里，reconciler / control / kill-switch 共用。
 */
const PROTECTION_SUFFIX = /_(?:SL|SLR\d+|T1|T2|EM)$/;

export function isProtectionClientOrderId(clientOrderId: string): boolean {
  return PROTECTION_SUFFIX.test(clientOrderId) || clientOrderId.startsWith('tw_ws_');
}

export function baseOfClientOrderId(clientOrderId: string): string {
  return clientOrderId.replace(PROTECTION_SUFFIX, '');
}

function assertLength(id: string): string {
  if (id.length > CLIENT_ORDER_ID_MAX) {
    throw new Error(`clientOrderId 超长(${id.length} > ${CLIENT_ORDER_ID_MAX}): ${id}`);
  }
  return id;
}

export function childClientOrderId(base: string, role: ChildRole): string {
  return assertLength(`${base}_${ROLE_SUFFIX[role]}`);
}

/** 部分保护修复单：_SLR1、_SLR2…（role 仍记 STOP_LOSS，避免动 DB CHECK）。 */
export function stopLossRepairClientOrderId(base: string, revision: number): string {
  if (!Number.isInteger(revision) || revision <= 0) {
    throw new Error(`非法的止损修复序号: ${String(revision)}`);
  }
  return assertLength(`${base}_SLR${revision}`);
}

/** 下一次修复序号 = 已有 _SLR 最大编号 + 1。 */
export function nextStopLossRepairRevision(clientOrderIds: string[]): number {
  let max = 0;
  for (const id of clientOrderIds) {
    const match = /_SLR(\d+)$/.exec(id);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max + 1;
}