/**
 * 策略下单黑匣子确定性复现工具（CLI）。
 *
 * 用法：
 *   node --experimental-strip-types work/trade-engine/scripts/replay-order-log.ts --bundle ./order-log-12.json
 *   node --experimental-strip-types work/trade-engine/scripts/replay-order-log.ts --db work/trade-engine/data/trade-engine.sqlite --id 12
 *
 * 作用：
 *   直接用历史下单瞬间落盘的 K 线黑匣子与历史有效参数，重新执行当前代码里的策略纯函数，
 *   自动比对「实盘历史结论」vs「当前代码重算结论」，用于秒级区分策略逻辑 Bug、缓存脏读与滑点问题。
 */
import fs from 'node:fs';
import path from 'node:path';

import { openDatabase } from '../src/db/client.ts';
import { unpackKlines } from '../src/logging/diagnostics.ts';
import { buildOrderLogBundle } from '../src/logging/order-log-store.ts';
import type { OrderLogBundleView } from '../src/logging/order-log-types.ts';
import { evaluateChanTrendC1Signal } from '../src/strategy/chan-trend-c1.ts';
import { evaluateChanPullbackP1Signal } from '../src/strategy/chan-pullback-p1.ts';
import { evaluateChanMtfC4Signal } from '../src/strategy/chan-mtf-c4.ts';
import { evaluateImpulseF1Signal } from '../src/strategy/impulse-f1.ts';
import { evaluateDonchianTrendSignal } from '../src/strategy/donchian-trend.ts';

export interface ReplayDiffReport {
  orderLogId: number;
  symbol: string;
  strategyId: string;
  closedBarTimeMs: number;
  historicalDirection: 'LONG' | 'SHORT';
  historicalEntryMid: number | null;
  historicalStopLoss: number | null;
  replayedHasSignal: boolean;
  replayedDirection: 'LONG' | 'SHORT' | null;
  replayedEntryMid: number | null;
  replayedStopLoss: number | null;
  replayedReason: string | null;
  consistent: boolean;
  diffs: string[];
}

export function replayOrderLogBundle(bundle: OrderLogBundleView): ReplayDiffReport {
  const log = bundle.orderLog;
  const payload = bundle.replayPayload;
  if (!payload) {
    return {
      orderLogId: log.id,
      symbol: log.symbol,
      strategyId: log.strategyId,
      closedBarTimeMs: log.closedBarTimeMs,
      historicalDirection: log.direction,
      historicalEntryMid: log.plannedEntry,
      historicalStopLoss: log.plannedStop,
      replayedHasSignal: false,
      replayedDirection: null,
      replayedEntryMid: null,
      replayedStopLoss: null,
      replayedReason: 'NO_REPLAY_PAYLOAD',
      consistent: false,
      diffs: ['复现包中缺少 K 线黑匣子（replayPayload=null）'],
    };
  }

  const klines1h = unpackKlines(payload.klines1h);
  const klines4h = unpackKlines(payload.klines4h);
  const effectiveParams = (log.paramsSnapshot?.effectiveStrategyParams ?? {}) as Record<string, unknown>;
  const refPrice = log.plannedEntry ?? log.markPrice ?? 0;

  let replayedHasSignal = false;
  let replayedDirection: 'LONG' | 'SHORT' | null = null;
  let replayedEntryMid: number | null = null;
  let replayedStopLoss: number | null = null;
  let replayedReason: string | null = null;

  if (log.strategyId === 'chan_trend_c1_4h') {
    const res = evaluateChanTrendC1Signal({
      symbol: log.symbol,
      closedBarTimeMs: log.closedBarTimeMs,
      candles4h: klines4h,
      referencePrice: refPrice,
      params: effectiveParams,
    });
    if (res.hasSignal) {
      replayedHasSignal = true;
      replayedDirection = res.direction;
      replayedEntryMid = res.entryMid;
      replayedStopLoss = res.stopLoss;
    } else {
      replayedReason = res.reason;
    }
  } else if (log.strategyId === 'chan_pullback_p1_4h') {
    const triggerBar = klines4h.find((bar) => bar.time * 1000 === log.closedBarTimeMs);
    const tbs =
      triggerBar?.takerBuyVolume !== undefined && triggerBar.volume > 0
        ? triggerBar.takerBuyVolume / triggerBar.volume
        : null;
    const res = evaluateChanPullbackP1Signal({
      symbol: log.symbol,
      closedBarTimeMs: log.closedBarTimeMs,
      candles4h: klines4h,
      referencePrice: refPrice,
      takerBuyShare: tbs,
      params: effectiveParams,
    });
    if (res.hasSignal) {
      replayedHasSignal = true;
      replayedDirection = res.direction;
      replayedEntryMid = res.entryMid;
      replayedStopLoss = res.stopLoss;
    } else {
      replayedReason = res.reason;
    }
  } else if (log.strategyId === 'chan_mtf_c4_1h') {
    const triggerBar = klines1h.find((bar) => bar.time * 1000 === log.closedBarTimeMs);
    const tbs =
      triggerBar?.takerBuyVolume !== undefined && triggerBar.volume > 0
        ? triggerBar.takerBuyVolume / triggerBar.volume
        : null;
    const res = evaluateChanMtfC4Signal({
      symbol: log.symbol,
      closedBarTimeMs: log.closedBarTimeMs,
      candles1h: klines1h,
      candles4h: klines4h,
      referencePrice: refPrice,
      takerBuyShare1h: tbs,
      fundingBps: log.marketEnv?.fundingBps ?? 0,
      params: effectiveParams,
    });
    if (res.hasSignal) {
      replayedHasSignal = true;
      replayedDirection = res.direction;
      replayedEntryMid = res.entryMid;
      replayedStopLoss = res.stopLoss;
    } else {
      replayedReason = res.reason;
    }
  } else if (log.strategyId === 'impulse_f1_1h') {
    const res = evaluateImpulseF1Signal({
      symbol: log.symbol,
      closedBarTimeMs: log.closedBarTimeMs,
      candles1h: klines1h,
      referencePrice: refPrice,
      params: effectiveParams,
    });
    if (res.hasSignal) {
      replayedHasSignal = true;
      replayedDirection = res.direction;
      replayedEntryMid = res.entryMid;
      replayedStopLoss = res.stopLoss;
    } else {
      replayedReason = res.reason;
    }
  } else if (log.strategyId === 'donchian_trend_4h') {
    const res = evaluateDonchianTrendSignal({
      symbol: log.symbol,
      closedBarTimeMs: log.closedBarTimeMs,
      candles4h: klines4h,
      referencePrice: refPrice,
      params: effectiveParams,
    });
    if (res.hasSignal) {
      replayedHasSignal = true;
      replayedDirection = res.direction;
      replayedEntryMid = res.entryMid;
      replayedStopLoss = res.stopLoss;
    } else {
      replayedReason = res.reason;
    }
  } else {
    replayedReason = `UNSUPPORTED_STRATEGY:${log.strategyId}`;
  }

  const diffs: string[] = [];
  if (!replayedHasSignal) {
    diffs.push(`信号复现失败：历史触发 ${log.direction}，当前代码重算返回无信号 (${replayedReason ?? 'UNKNOWN'})`);
  } else {
    if (replayedDirection !== log.direction) {
      diffs.push(`方向不一致：历史=${log.direction}，重算=${replayedDirection}`);
    }
    const histStopRaw = log.strategyContext?.plan.stopLoss ?? log.plannedStop;
    if (histStopRaw !== null && replayedStopLoss !== null) {
      const relDiff = Math.abs(replayedStopLoss - histStopRaw) / Math.max(1e-9, Math.abs(histStopRaw));
      if (relDiff > 1e-4) {
        diffs.push(
          `原始止损不一致：历史=${histStopRaw}，重算=${replayedStopLoss}（偏差 ${(relDiff * 100).toFixed(4)}%）`,
        );
      }
    }
  }

  return {
    orderLogId: log.id,
    symbol: log.symbol,
    strategyId: log.strategyId,
    closedBarTimeMs: log.closedBarTimeMs,
    historicalDirection: log.direction,
    historicalEntryMid: log.plannedEntry,
    historicalStopLoss: log.strategyContext?.plan.stopLoss ?? log.plannedStop,
    replayedHasSignal,
    replayedDirection,
    replayedEntryMid,
    replayedStopLoss,
    replayedReason,
    consistent: diffs.length === 0,
    diffs,
  };
}

function parseArgs(argv: string[]): { bundle?: string; db?: string; id?: number } {
  const out: { bundle?: string; db?: string; id?: number } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--bundle' && argv[i + 1]) out.bundle = argv[++i];
    else if (arg === '--db' && argv[i + 1]) out.db = argv[++i];
    else if (arg === '--id' && argv[i + 1]) out.id = Number(argv[++i]);
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('replay-order-log.ts')) {
  const args = parseArgs(process.argv.slice(2));
  let bundle: OrderLogBundleView | null = null;
  if (args.bundle) {
    bundle = JSON.parse(fs.readFileSync(path.resolve(args.bundle), 'utf8')) as OrderLogBundleView;
  } else if (args.db && args.id) {
    const db = openDatabase({ filePath: path.resolve(args.db) });
    try {
      bundle = buildOrderLogBundle(db, args.id);
    } finally {
      db.close();
    }
  } else {
    console.error('用法：replay-order-log.ts --bundle <file.json> 或 --db <sqlite> --id <orderLogId>');
    process.exit(1);
  }
  if (!bundle) {
    console.error('未找到对应下单日志或复现包为空');
    process.exit(2);
  }
  const report = replayOrderLogBundle(bundle);
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.consistent ? 0 : 3);
}
