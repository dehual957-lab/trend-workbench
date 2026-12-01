/**
 * 滑点计算、自动异常诊断打标与 K 线黑匣子压缩编解码（纯函数）。
 *
 * 约定：
 *   - 滑点统一带方向符号：负值 = 不利滑点（买贵 / 卖便宜），正值 = 有利滑点；
 *   - K 线黑匣子使用紧凑二维数组 + gzip 压缩，单笔约 8–12 KB，便于本地确定性重放。
 */
import crypto from 'node:crypto';
import zlib from 'node:zlib';

import type { Kline } from '../brokers/types.ts';
import type {
  AnomalyFlagCode,
  CompactReplayPayload,
  KlineDigest,
  RuntimeEnvSnapshot,
  TriggerBarSnapshot,
} from './order-log-types.ts';

export const ANOMALY_THRESHOLDS = {
  highSlippageBps: 15,
  slowSubmitMs: 15_000,
  nakedDelayMs: 2_000,
  clockDriftMs: 1_500,
} as const;

/** 带方向符号的滑点（bps）：负值=不利滑点，正值=有利滑点。 */
export function computeSignedSlippageBps(
  direction: 'LONG' | 'SHORT',
  referencePrice: number | null | undefined,
  fillPrice: number | null | undefined,
): number | null {
  if (
    referencePrice === null ||
    referencePrice === undefined ||
    fillPrice === null ||
    fillPrice === undefined ||
    !Number.isFinite(referencePrice) ||
    !Number.isFinite(fillPrice) ||
    !(referencePrice > 0) ||
    !(fillPrice > 0)
  ) {
    return null;
  }
  const rawPct =
    direction === 'LONG'
      ? (referencePrice - fillPrice) / referencePrice
      : (fillPrice - referencePrice) / referencePrice;
  return Math.round(rawPct * 10_000 * 100) / 100;
}

export function buildTriggerBarSnapshot(bar: Kline | undefined): TriggerBarSnapshot | null {
  if (!bar) return null;
  const range = Math.max(bar.high - bar.low, 1e-12);
  const body = Math.abs(bar.close - bar.open);
  const upperWick = Math.max(0, bar.high - Math.max(bar.open, bar.close));
  const lowerWick = Math.max(0, Math.min(bar.open, bar.close) - bar.low);
  const tbv =
    bar.takerBuyVolume !== undefined && Number.isFinite(bar.takerBuyVolume)
      ? bar.takerBuyVolume
      : null;
  const tbs =
    tbv !== null && bar.volume > 0
      ? Math.round(Math.max(0, Math.min(1, tbv / bar.volume)) * 10_000) / 10_000
      : null;
  return {
    time: bar.time,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
    takerBuyVolume: tbv,
    takerBuyShare: tbs,
    bodyRatio: Math.round((body / range) * 10_000) / 10_000,
    upperWickRatio: Math.round((upperWick / range) * 10_000) / 10_000,
    lowerWickRatio: Math.round((lowerWick / range) * 10_000) / 10_000,
  };
}

export interface AnomalyDetectionInput {
  slippageVsSignalBps?: number | null;
  slippageVsMarkBps?: number | null;
  barCloseToSubmitMs?: number | null;
  nakedMs?: number | null;
  stopLossAttempts?: number | null;
  plannedQty?: number | null;
  filledQty?: number | null;
  execStatus?: string | null;
  takerBuySource?: string | null;
  runtimeEnv?: RuntimeEnvSnapshot | null;
  reconcileAdopted?: boolean;
  /** 平仓时传入，用于判定 1 根策略周期内快速止损 */
  exitReason?: string | null;
  holdDurationMs?: number | null;
  timeframe?: string | null;
}

export function detectOrderAnomalies(input: AnomalyDetectionInput): AnomalyFlagCode[] {
  const flags = new Set<AnomalyFlagCode>();

  if (
    (input.slippageVsSignalBps !== null &&
      input.slippageVsSignalBps !== undefined &&
      input.slippageVsSignalBps < -ANOMALY_THRESHOLDS.highSlippageBps) ||
    (input.slippageVsMarkBps !== null &&
      input.slippageVsMarkBps !== undefined &&
      input.slippageVsMarkBps < -ANOMALY_THRESHOLDS.highSlippageBps)
  ) {
    flags.add('HIGH_SLIPPAGE');
  }

  if (
    input.barCloseToSubmitMs !== null &&
    input.barCloseToSubmitMs !== undefined &&
    input.barCloseToSubmitMs > ANOMALY_THRESHOLDS.slowSubmitMs
  ) {
    flags.add('SLOW_SUBMIT');
  }

  if (
    input.nakedMs !== null &&
    input.nakedMs !== undefined &&
    input.nakedMs > ANOMALY_THRESHOLDS.nakedDelayMs
  ) {
    flags.add('NAKED_DELAY');
  }

  if (
    input.stopLossAttempts !== null &&
    input.stopLossAttempts !== undefined &&
    input.stopLossAttempts > 1
  ) {
    flags.add('SL_RETRY');
  }

  if (
    input.plannedQty !== null &&
    input.plannedQty !== undefined &&
    input.filledQty !== null &&
    input.filledQty !== undefined &&
    input.filledQty > 0 &&
    input.filledQty < input.plannedQty * 0.9999
  ) {
    flags.add('PARTIAL_FILL');
  }

  if (input.takerBuySource === 'CLV_PROXY') {
    flags.add('CLV_PROXY_USED');
  }

  const pipeline = input.runtimeEnv?.dataPipeline;
  if (
    pipeline?.used4hCache === true &&
    pipeline.cached4hBucketMs !== null &&
    pipeline.expected4hBucketMs !== null &&
    pipeline.cached4hBucketMs !== pipeline.expected4hBucketMs
  ) {
    flags.add('CACHE_4H_STALE');
  }

  const clockOffset = input.runtimeEnv?.clockAndLatency.exchangeClockOffsetMs;
  if (
    clockOffset !== null &&
    clockOffset !== undefined &&
    Math.abs(clockOffset) > ANOMALY_THRESHOLDS.clockDriftMs
  ) {
    flags.add('CLOCK_DRIFT');
  }

  if (input.execStatus === 'EMERGENCY_CLOSED') {
    flags.add('EMERGENCY_CLOSED');
  } else if (
    input.execStatus === 'FAILED' ||
    input.execStatus === 'ENTRY_NOT_FILLED' ||
    input.execStatus === 'ENTRY_FILLED_FAILED'
  ) {
    flags.add('EXEC_FAILED');
  }

  if (input.reconcileAdopted) {
    flags.add('RECONCILE_ADOPTED');
  }

  if (
    input.exitReason === 'STOP_LOSS' &&
    input.holdDurationMs !== null &&
    input.holdDurationMs !== undefined
  ) {
    const barMs = input.timeframe === '4h' ? 14_400_000 : 3_600_000;
    if (input.holdDurationMs <= barMs) {
      flags.add('QUICK_STOP_OUT');
    }
  }

  return [...flags];
}

export function mergeAnomalyFlags(
  existing: readonly AnomalyFlagCode[],
  added: readonly AnomalyFlagCode[],
): AnomalyFlagCode[] {
  return [...new Set([...existing, ...added])];
}

function packKlines(klines: readonly Kline[], maxBars: number): number[][] {
  const closed = klines
    .filter((bar) => bar.closed === true)
    .sort((a, b) => a.time - b.time)
    .slice(-maxBars);
  return closed.map((bar) => [
    bar.time,
    bar.open,
    bar.high,
    bar.low,
    bar.close,
    bar.volume,
    bar.takerBuyVolume !== undefined && Number.isFinite(bar.takerBuyVolume) ? bar.takerBuyVolume : -1,
  ]);
}

function sha256Compact(rows: number[][]): string | null {
  if (rows.length === 0) return null;
  return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16);
}

export function encodeReplayPayload(input: {
  klines1h?: readonly Kline[];
  klines4h?: readonly Kline[];
  btc4h?: readonly Kline[];
  max1hBars?: number;
  max4hBars?: number;
  maxBtc4hBars?: number;
}): {
  payload: CompactReplayPayload;
  digest: KlineDigest;
  blob: Uint8Array;
  byteSize: number;
} {
  const klines1h = packKlines(input.klines1h ?? [], input.max1hBars ?? 340);
  const klines4h = packKlines(input.klines4h ?? [], input.max4hBars ?? 360);
  const btc4hTail = packKlines(input.btc4h ?? [], input.maxBtc4hBars ?? 120);

  const payload: CompactReplayPayload = {
    v: 1,
    barFormat: ['t', 'o', 'h', 'l', 'c', 'v', 'tbv'],
    klines1h,
    klines4h,
    btc4hTail,
  };

  const digest: KlineDigest = {
    count1h: klines1h.length,
    first1hMs: klines1h.length > 0 ? klines1h[0]![0]! * 1000 : null,
    last1hMs: klines1h.length > 0 ? klines1h[klines1h.length - 1]![0]! * 1000 : null,
    sha256_1h: sha256Compact(klines1h),
    count4h: klines4h.length,
    first4hMs: klines4h.length > 0 ? klines4h[0]![0]! * 1000 : null,
    last4hMs: klines4h.length > 0 ? klines4h[klines4h.length - 1]![0]! * 1000 : null,
    sha256_4h: sha256Compact(klines4h),
    countBtc4h: btc4hTail.length,
    sha256_btc4h: sha256Compact(btc4hTail),
  };

  const gzipped = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 6 });
  return {
    payload,
    digest,
    blob: new Uint8Array(gzipped.buffer, gzipped.byteOffset, gzipped.byteLength),
    byteSize: gzipped.byteLength,
  };
}

export function decodeReplayPayload(blob: Uint8Array | Buffer): CompactReplayPayload {
  const inflated = zlib.gunzipSync(blob);
  return JSON.parse(inflated.toString('utf8')) as CompactReplayPayload;
}

export function unpackKlines(rows: readonly number[][]): Kline[] {
  return rows.map((row) => ({
    time: Number(row[0] ?? 0),
    open: Number(row[1] ?? 0),
    high: Number(row[2] ?? 0),
    low: Number(row[3] ?? 0),
    close: Number(row[4] ?? 0),
    volume: Number(row[5] ?? 0),
    ...(row[6] !== undefined && row[6] >= 0 ? { takerBuyVolume: Number(row[6]) } : {}),
    closed: true,
  }));
}
