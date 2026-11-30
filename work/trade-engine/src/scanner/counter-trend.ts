/**
 * 大趋势过滤：计划方向与 4h 高周期方向相反时不进场。
 *
 * 作者原则：「不要与大趋势反着干」。4h 中性时不做限制，交给计划自身的结构与门禁。
 */
export function isCounterHigherTrend(
  planDirection: 'LONG' | 'SHORT',
  higherDirection: string | null | undefined,
): boolean {
  if (!higherDirection) return false;
  const higher = higherDirection.toLowerCase();
  if (higher === 'long') return planDirection === 'SHORT';
  if (higher === 'short') return planDirection === 'LONG';
  return false;
}