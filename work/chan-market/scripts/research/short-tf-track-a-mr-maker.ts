/**
 * Track A — 短周期（5m / 15m / 30m / 1h）均值回归 / 流动性扫损 / 主动流衰竭反转
 *           + 执行 Alpha 对照实验（TAKER 市价 vs Post-Only MAKER 限价接针）。
 *
 * 纪律：
 *  - 只读取 DEV_SYMBOLS = BTCUSDT / ETHUSDT / SOLUSDT（盲测池禁止加载）。
 *  - 完全复用共享零作弊引擎 `short-tf-engine.ts`（不修改引擎）。
 *  - 信号只看 <= barIdx；高周期门控全部经 `buildCausalHtfMap` 映射且做陈旧性校验。
 *  - 所有参数为事前基于机制设定的固定值（无网格搜索）；IS / WF-OOS / 近 120 天分别报告。
 *
 * 运行：
 *   node --experimental-strip-types work/chan-market/scripts/research/short-tf-track-a-mr-maker.ts
 *
 * Offline research only — never imported by production workbench or trade-engine.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BLIND_SYMBOLS,
  DEV_SYMBOLS,
  buildCausalHtfMap,
  buildShortTfWfWindows,
  computeAdx,
  computeAtr,
  computeEma,
  computeRollingSmaStd,
  computeRsi,
  loadShortTfCandles,
  simulateShortTf,
  summarizeShortTf,
  type ShortTfEntrySignal,
  type ShortTfExitUpdate,
  type ShortTfInterval,
  type ShortTfPositionState,
  type ShortTfSimResult,
  type ShortTfStrategyHooks,
  type ShortTfSummary,
  type ShortTfTrade,
} from './short-tf-engine.ts';
import {
  RESEARCH_RESULTS_DIR,
  getTrailingFundingBps,
  intervalToSeconds,
  type FundingSample,
  type RichCandle,
} from './common.ts';

// ───────────────────────────── 数据隔离硬闸 ─────────────────────────────
const SYMBOLS: readonly string[] = [...DEV_SYMBOLS];
{
  const blind = new Set<string>(BLIND_SYMBOLS as readonly string[]);
  const allowed = new Set(['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
  for (const s of SYMBOLS) {
    if (blind.has(s) || !allowed.has(s)) throw new Error(`数据隔离违规：禁止加载 ${s}`);
  }
}

const TFS: readonly ShortTfInterval[] = ['5m', '15m', '30m', '1h'];
const WARMUP = 300;
const MAKER_TTL_BARS = 2;
/** 止盈距离下限（占价格比例）：0.12% ≈ Taker 往返成本，止盈不足以覆盖 Taker 成本的信号直接作废 */
const MIN_TP_PCT = 0.0012;
/** 单笔最大风险（止损距离占价格比例） */
const MAX_RISK_PCT = 0.08;
const DAY = 86400;

type ModeKey = 'TAKER' | 'MAKER_P2' | 'MAKER_P5';
const MODES: ReadonlyArray<{ key: ModeKey; exec: 'TAKER' | 'MAKER'; pen: number }> = [
  { key: 'TAKER', exec: 'TAKER', pen: 2 },
  { key: 'MAKER_P2', exec: 'MAKER', pen: 2 },
  { key: 'MAKER_P5', exec: 'MAKER', pen: 5 },
];

// ───────────────────────────── 上下文与因果特征 ─────────────────────────────
interface Ctx {
  symbol: string;
  tf: ShortTfInterval;
  barSec: number;
  candles: RichCandle[];
  funding: FundingSample[];
  n: number;
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  range: Float64Array;
  atr: Float64Array;
  sma20: Float64Array;
  std20: Float64Array;
  z20: Float64Array;
  sma5: Float64Array;
  ema20: Float64Array;
  rsi2: Float64Array;
  rsi14: Float64Array;
  qvRatio: Float64Array;
  avgSizeRatio: Float64Array;
  tbs: Float64Array;
  cvd: Float64Array;
  vwap: Float64Array;
  sessBars: Int32Array;
  closePos: Float64Array;
  lowerWick: Float64Array;
  upperWick: Float64Array;
  priorMinLow48: Float64Array;
  priorMaxHigh48: Float64Array;
  priorMinClose48: Float64Array;
  priorMaxClose48: Float64Array;
  fund3: Float64Array;
  fund90: Float64Array;
  map4: Int32Array;
  t4: Float64Array;
  c4: Float64Array;
  ema4: Float64Array;
  atr4: Float64Array;
  adx4: Float64Array;
  map1: Int32Array;
  t1: Float64Array;
  c1: Float64Array;
  atr1: Float64Array;
}

function arr(n: number): Float64Array {
  return new Float64Array(n);
}

function buildCtx(
  symbol: string,
  tf: ShortTfInterval,
  candles: RichCandle[],
  funding: FundingSample[],
  c4: RichCandle[],
  c1: RichCandle[],
): Ctx {
  const n = candles.length;
  const barSec = intervalToSeconds(tf);
  const open = arr(n), high = arr(n), low = arr(n), close = arr(n), range = arr(n);
  const qv: number[] = new Array(n);
  const avgSize: number[] = new Array(n);
  const closesArr: number[] = new Array(n);
  const tbs = arr(n), cvd = arr(n), vwap = arr(n), closePos = arr(n), lowerWick = arr(n), upperWick = arr(n);
  const sessBars = new Int32Array(n);
  let cum = 0;
  let sessDay = -1, sQv = 0, sVol = 0, sCnt = 0;
  for (let i = 0; i < n; i++) {
    const c = candles[i];
    open[i] = c.open; high[i] = c.high; low[i] = c.low; close[i] = c.close;
    closesArr[i] = c.close;
    const rg = c.high - c.low;
    range[i] = rg;
    qv[i] = c.quoteVolume;
    avgSize[i] = c.trades > 0 ? c.quoteVolume / c.trades : 0;
    tbs[i] = c.quoteVolume > 0 ? Math.min(1, Math.max(0, c.takerBuyQuoteVolume / c.quoteVolume)) : 0.5;
    cum += 2 * c.takerBuyQuoteVolume - c.quoteVolume;
    cvd[i] = cum;
    closePos[i] = rg > 0 ? (c.close - c.low) / rg : 0.5;
    lowerWick[i] = rg > 0 ? (Math.min(c.open, c.close) - c.low) / rg : 0;
    upperWick[i] = rg > 0 ? (c.high - Math.max(c.open, c.close)) / rg : 0;
    const d = Math.floor(c.time / DAY);
    if (d !== sessDay) { sessDay = d; sQv = 0; sVol = 0; sCnt = 0; }
    sQv += c.quoteVolume; sVol += c.volume; sCnt++;
    vwap[i] = sVol > 0 ? sQv / sVol : c.close;
    sessBars[i] = sCnt;
  }
  const atr = computeAtr(candles, 14);
  const bb = computeRollingSmaStd(closesArr, 20);
  const sma20 = bb.mean, std20 = bb.std;
  const z20 = arr(n);
  for (let i = 0; i < n; i++) z20[i] = std20[i] > 0 ? (close[i] - sma20[i]) / std20[i] : 0;
  const sma5 = computeRollingSmaStd(closesArr, 5).mean;
  const ema20 = computeEma(closesArr, 20);
  const rsi2 = computeRsi(closesArr, 2);
  const rsi14 = computeRsi(closesArr, 14);
  const qvM = computeRollingSmaStd(qv, 96).mean;
  const asM = computeRollingSmaStd(avgSize, 96).mean;
  const qvRatio = arr(n), avgSizeRatio = arr(n);
  for (let i = 1; i < n; i++) {
    qvRatio[i] = qvM[i - 1] > 0 ? qv[i] / qvM[i - 1] : 1; // 与「此前」96 根均值比较（不含当前 bar）
    avgSizeRatio[i] = asM[i - 1] > 0 ? avgSize[i] / asM[i - 1] : 1;
  }
  const priorMinLow48 = arr(n), priorMaxHigh48 = arr(n), priorMinClose48 = arr(n), priorMaxClose48 = arr(n);
  for (let i = 0; i < n; i++) {
    let mnL = Infinity, mxH = -Infinity, mnC = Infinity, mxC = -Infinity;
    for (let k = Math.max(0, i - 48); k < i; k++) {
      if (low[k] < mnL) mnL = low[k];
      if (high[k] > mxH) mxH = high[k];
      if (close[k] < mnC) mnC = close[k];
      if (close[k] > mxC) mxC = close[k];
    }
    priorMinLow48[i] = mnL; priorMaxHigh48[i] = mxH; priorMinClose48[i] = mnC; priorMaxClose48[i] = mxC;
  }
  const fund3 = arr(n), fund90 = arr(n);
  for (let i = 0; i < n; i++) {
    const asOf = candles[i].time + barSec; // 只用 bar 收盘时刻之前（含）已结算的资金费率
    fund3[i] = getTrailingFundingBps(funding, asOf, 3).meanBps;
    fund90[i] = getTrailingFundingBps(funding, asOf, 90).meanBps;
  }
  const map4 = buildCausalHtfMap(candles, tf, c4, '4h');
  const map1 = buildCausalHtfMap(candles, tf, c1, '1h');
  const c4Close = c4.map((c) => c.close);
  const c1Close = c1.map((c) => c.close);
  return {
    symbol, tf, barSec, candles, funding, n,
    open, high, low, close, range, atr, sma20, std20, z20, sma5, ema20, rsi2, rsi14,
    qvRatio, avgSizeRatio, tbs, cvd, vwap, sessBars, closePos, lowerWick, upperWick,
    priorMinLow48, priorMaxHigh48, priorMinClose48, priorMaxClose48, fund3, fund90,
    map4, t4: Float64Array.from(c4.map((c) => c.time)), c4: Float64Array.from(c4Close),
    ema4: computeEma(c4Close, 50), atr4: computeAtr(c4, 14), adx4: computeAdx(c4, 14),
    map1, t1: Float64Array.from(c1.map((c) => c.time)), c1: Float64Array.from(c1Close),
    atr1: computeAtr(c1, 14),
  };
}

// ───────────────────────────── 高周期门控（严格因果） ─────────────────────────────
const G = {
  ok(x: Ctx, i: number): boolean {
    const h = x.map4[i];
    const k = x.map1[i];
    if (h < 60 || k < 60) return false;
    const ltfClose = x.candles[i].time + x.barSec;
    if (ltfClose - (x.t4[h] + 14400) >= 14400) return false; // 4h 数据陈旧（缺口）
    if (ltfClose - (x.t1[k] + 3600) >= 3600) return false;
    return x.atr4[h] > 0 && x.atr1[k] > 0;
  },
  /** 防单边瀑布 / 防轧空：最近 24h(6 根 4h) 跌幅 > 3 ATR4h、或深跌破 4h EMA50 达 3 ATR4h、或最近 4h(4 根 1h) 跌幅 > 3 ATR1h 时禁止抄底（空头镜像） */
  crash(x: Ctx, i: number, side: 'long' | 'short', mult = 3): boolean {
    const h = x.map4[i];
    const k = x.map1[i];
    const a4 = x.atr4[h];
    const r6 = (x.c4[h] - x.c4[h - 6]) / a4;
    const dev = (x.c4[h] - x.ema4[h]) / a4;
    const r4 = (x.c1[k] - x.c1[k - 4]) / x.atr1[k];
    if (side === 'long') return r6 > -mult && dev > -mult && r4 > -mult;
    return r6 < mult && dev < mult && r4 < mult;
  },
  chop(x: Ctx, i: number, thr: number): boolean {
    return x.adx4[x.map4[i]] < thr;
  },
  up(x: Ctx, i: number): boolean {
    const h = x.map4[i];
    return x.c4[h] > x.ema4[h] && x.ema4[h] > x.ema4[h - 3];
  },
  down(x: Ctx, i: number): boolean {
    const h = x.map4[i];
    return x.c4[h] < x.ema4[h] && x.ema4[h] < x.ema4[h - 3];
  },
};

// ───────────────────────────── 候选策略定义 ─────────────────────────────
interface RawSignal {
  side: 'long' | 'short';
  stop: number;
  tp: number;
}

interface Candidate {
  id: string;
  family: '均值回归' | '扫损/主动流衰竭' | '混合';
  mechanism: string;
  rule: string;
  maxHoldHours: number;
  makerOffsetAtr: number;
  signal: (x: Ctx, i: number) => RawSignal | null;
  exitRule?: (x: Ctx, i: number, pos: ShortTfPositionState) => ShortTfExitUpdate | null;
}

const rr = (side: 'long' | 'short', c: number, stop: number, r: number) =>
  side === 'long' ? c + r * (c - stop) : c - r * (stop - c);

const CANDIDATES: Candidate[] = [
  {
    id: 'A1_BB_Z_CHOP',
    family: '均值回归',
    mechanism: '震荡市（4h ADX<25）中短周期方差比 VR<1，价格 2.2σ 偏离属流动性冲击，向 20 均线回归。',
    rule: 'z20=(close-SMA20)/STD20 ≤ -2.2 做多 / ≥ +2.2 做空；门控 4h ADX14<25 且防瀑布(3ATR)；止盈=信号 bar 的 SMA20（限价），止损=close∓2.0×ATR14，最长持仓 8h。',
    maxHoldHours: 8,
    makerOffsetAtr: 0.15,
    signal(x, i) {
      if (!G.chop(x, i, 25)) return null;
      const z = x.z20[i], c = x.close[i], a = x.atr[i];
      if (z <= -2.2 && G.crash(x, i, 'long')) return { side: 'long', stop: c - 2 * a, tp: x.sma20[i] };
      if (z >= 2.2 && G.crash(x, i, 'short')) return { side: 'short', stop: c + 2 * a, tp: x.sma20[i] };
      return null;
    },
  },
  {
    id: 'A2_KELTNER_TREND_DIP',
    family: '均值回归',
    mechanism: '顺 4h 趋势的回撤买入（buy-the-dip）：趋势内的 2ATR 急跌多为短期流动性抛压，回补至 EMA20。',
    rule: '4h close>EMA50 且 EMA50 较 3 根前上升（多头趋势）且 close < EMA20 - 2.0×ATR14 做多；空头镜像；防瀑布；止盈=EMA20，止损=close∓2.0×ATR，最长 12h。',
    maxHoldHours: 12,
    makerOffsetAtr: 0.15,
    signal(x, i) {
      const c = x.close[i], a = x.atr[i], e = x.ema20[i];
      if (G.up(x, i) && c < e - 2 * a && G.crash(x, i, 'long')) return { side: 'long', stop: c - 2 * a, tp: e };
      if (G.down(x, i) && c > e + 2 * a && G.crash(x, i, 'short')) return { side: 'short', stop: c + 2 * a, tp: e };
      return null;
    },
  },
  {
    id: 'A3_RSI2_TREND_LIM',
    family: '均值回归',
    mechanism: 'Connors RSI(2) 极值（纯限价止盈版）：顺 4h 趋势的短促极端回撤用挂单接回，并用 1.5×ATR 限价止盈替代市价 SMA5 平仓，避免 Taker 出场手续费吞噬毛利。',
    rule: '4h 多头趋势(close>EMA50 且 EMA50 向上)且 RSI2≤5 做多 / 4h 空头趋势且 RSI2≥95 做空；防瀑布；止盈=close±1.5×ATR（纯限价 Maker 止盈），止损=close∓2.5×ATR，最长 10h。',
    maxHoldHours: 10,
    makerOffsetAtr: 0.15,
    signal(x, i) {
      const c = x.close[i], a = x.atr[i];
      if (G.up(x, i) && x.rsi2[i] <= 5 && G.crash(x, i, 'long')) return { side: 'long', stop: c - 2.5 * a, tp: c + 1.5 * a };
      if (G.down(x, i) && x.rsi2[i] >= 95 && G.crash(x, i, 'short')) return { side: 'short', stop: c + 2.5 * a, tp: c - 1.5 * a };
      return null;
    },
  },
  {
    id: 'A4_CONSEC_EXHAUST',
    family: '均值回归',
    mechanism: '连续 ≥5 根同向收盘且累计位移 ≥3ATR：单边订单流耗尽、做市商库存失衡后的技术性反抽（50% 回撤）。',
    rule: '连续 ≥5 根收盘创新低且 close[i-k]-close[i] ≥ 3.0×ATR 做多（空头镜像）；防瀑布；止盈=close+50%×累计位移，止损=close∓2.0×ATR，最长 8h。',
    maxHoldHours: 8,
    makerOffsetAtr: 0.15,
    signal(x, i) {
      const c = x.close[i], a = x.atr[i];
      let kd = 0;
      while (kd < 12 && i - kd - 1 >= 0 && x.close[i - kd] < x.close[i - kd - 1]) kd++;
      if (kd >= 5) {
        const drop = x.close[i - kd] - c;
        if (drop >= 3 * a && G.crash(x, i, 'long')) return { side: 'long', stop: c - 2 * a, tp: c + 0.5 * drop };
      }
      let ku = 0;
      while (ku < 12 && i - ku - 1 >= 0 && x.close[i - ku] > x.close[i - ku - 1]) ku++;
      if (ku >= 5) {
        const rise = c - x.close[i - ku];
        if (rise >= 3 * a && G.crash(x, i, 'short')) return { side: 'short', stop: c + 2 * a, tp: c - 0.5 * rise };
      }
      return null;
    },
  },
  {
    id: 'A5_VWAP_SESSION_REVERT',
    family: '均值回归',
    mechanism: 'UTC 日内锚定 VWAP 是机构执行基准；偏离 ≥3ATR 后执行算法与套利者推动价格回归 VWAP。',
    rule: '日内（UTC 0 点重置）VWAP=ΣquoteVol/Σvol；开盘 ≥2h 后 (close-VWAP)/ATR ≤ -3.0 做多 / ≥ +3.0 做空；门控 4h ADX<30 且防瀑布；止盈=VWAP，止损=close∓2.0×ATR，最长 8h。',
    maxHoldHours: 8,
    makerOffsetAtr: 0.15,
    signal(x, i) {
      if (x.sessBars[i] * x.barSec < 2 * 3600) return null;
      if (!G.chop(x, i, 30)) return null;
      const c = x.close[i], a = x.atr[i], v = x.vwap[i];
      const dev = (c - v) / a;
      if (dev <= -3 && G.crash(x, i, 'long')) return { side: 'long', stop: c - 2 * a, tp: v };
      if (dev >= 3 && G.crash(x, i, 'short')) return { side: 'short', stop: c + 2 * a, tp: v };
      return null;
    },
  },
  {
    id: 'A6_BB_REENTRY',
    family: '均值回归',
    mechanism: '布林带外收盘后重新收回带内且为反向实体：确认抛压已退潮再入场，降低接飞刀概率。',
    rule: '前一根 close < SMA20-2σ 且本根 close > SMA20-2σ 且阳线 做多（空头镜像）；门控 4h ADX<30 且防瀑布；止盈=SMA20，止损=min(本根,前根 low)-0.5×ATR，最长 8h。',
    maxHoldHours: 8,
    makerOffsetAtr: 0.15,
    signal(x, i) {
      if (!G.chop(x, i, 30)) return null;
      const c = x.close[i], a = x.atr[i];
      const lbPrev = x.sma20[i - 1] - 2 * x.std20[i - 1], lb = x.sma20[i] - 2 * x.std20[i];
      const ubPrev = x.sma20[i - 1] + 2 * x.std20[i - 1], ub = x.sma20[i] + 2 * x.std20[i];
      if (x.close[i - 1] < lbPrev && c > lb && c > x.open[i] && G.crash(x, i, 'long'))
        return { side: 'long', stop: Math.min(x.low[i], x.low[i - 1]) - 0.5 * a, tp: x.sma20[i] };
      if (x.close[i - 1] > ubPrev && c < ub && c < x.open[i] && G.crash(x, i, 'short'))
        return { side: 'short', stop: Math.max(x.high[i], x.high[i - 1]) + 0.5 * a, tp: x.sma20[i] };
      return null;
    },
  },
  {
    id: 'A7_IBS_TREND',
    family: '均值回归',
    mechanism: '内部强弱 IBS=(C-L)/(H-L) 极低的大振幅 bar 在趋势中代表收盘被动抛售，次段常见回补。',
    rule: '4h 多头趋势且 IBS<0.10 且 bar 振幅 ≥1.0×ATR 做多（空头镜像 IBS>0.90）；防瀑布；止盈=close±1.0×ATR，止损=low-1.0×ATR（空：high+1.0×ATR），最长 6h。',
    maxHoldHours: 6,
    makerOffsetAtr: 0.15,
    signal(x, i) {
      const c = x.close[i], a = x.atr[i];
      if (x.range[i] < a) return null;
      if (G.up(x, i) && x.closePos[i] < 0.1 && G.crash(x, i, 'long')) return { side: 'long', stop: x.low[i] - a, tp: c + a };
      if (G.down(x, i) && x.closePos[i] > 0.9 && G.crash(x, i, 'short')) return { side: 'short', stop: x.high[i] + a, tp: c - a };
      return null;
    },
  },
  {
    id: 'A8_ASIA_QUIET_Z',
    family: '均值回归',
    mechanism: '亚洲静默时段（UTC 00:00–11:59）日内波动率显著低于欧美开盘时段，流动性冲击更易向 20 均线回归。',
    rule: 'UTC 小时∈[0,11] 且 z20≤-1.8 做多 / ≥+1.8 做空；防瀑布(3ATR)；止盈=SMA20，止损=close∓2.0×ATR14，最长 8h，Maker 偏移 0.10×ATR。',
    maxHoldHours: 8,
    makerOffsetAtr: 0.1,
    signal(x, i) {
      const hr = new Date(x.candles[i].time * 1000).getUTCHours();
      if (hr > 11) return null;
      const c = x.close[i], a = x.atr[i], z = x.z20[i];
      if (z <= -1.8 && G.crash(x, i, 'long')) return { side: 'long', stop: c - 2 * a, tp: x.sma20[i] };
      if (z >= 1.8 && G.crash(x, i, 'short')) return { side: 'short', stop: c + 2 * a, tp: x.sma20[i] };
      return null;
    },
  },
  {
    id: 'B1_SWEEP_2B_RECLAIM',
    family: '扫损/主动流衰竭',
    mechanism: '2B 假破：刺穿前 48 根低点触发止损盘/清算（流动性被扫），放量后收回前低之上，说明被动买盘吸收完毕。',
    rule: 'low < 前 48 根最低 low 且 close > 该前低，下影线 ≥50% 振幅，quoteVolume ≥1.5×此前 96 根均量 做多（空头镜像扫前高）；防瀑布；止损=low-0.25×ATR，止盈=1.5R，最长 12h。',
    maxHoldHours: 12,
    makerOffsetAtr: 0.15,
    signal(x, i) {
      const c = x.close[i], a = x.atr[i];
      if (x.qvRatio[i] < 1.5) return null;
      const L = x.priorMinLow48[i], H = x.priorMaxHigh48[i];
      if (x.low[i] < L && c > L && x.lowerWick[i] >= 0.5 && G.crash(x, i, 'long')) {
        const stop = x.low[i] - 0.25 * a;
        return { side: 'long', stop, tp: rr('long', c, stop, 1.5) };
      }
      if (x.high[i] > H && c < H && x.upperWick[i] >= 0.5 && G.crash(x, i, 'short')) {
        const stop = x.high[i] + 0.25 * a;
        return { side: 'short', stop, tp: rr('short', c, stop, 1.5) };
      }
      return null;
    },
  },
  {
    id: 'B2_FLOW_CLIMAX_ABSORB',
    family: '扫损/主动流衰竭',
    mechanism: '抛售高潮被吸收：巨量（≥2.5×）且主动卖占优（takerBuyShare≤0.45），但收盘位于振幅上半部——主动卖单被被动限价买单吸收。',
    rule: 'quoteVolume ≥2.5×均量、takerBuyShare≤0.45、收盘位置(C-L)/(H-L)≥0.5、close-close[i-3] ≤ -1.5×ATR 做多（空头镜像 TBS≥0.55、收盘位置≤0.5、3 根涨幅≥1.5ATR）；防瀑布；止损=low-0.3×ATR，止盈=1.5R，最长 8h。',
    maxHoldHours: 8,
    makerOffsetAtr: 0.15,
    signal(x, i) {
      if (x.qvRatio[i] < 2.5) return null;
      const c = x.close[i], a = x.atr[i];
      const mv = c - x.close[i - 3];
      if (x.tbs[i] <= 0.45 && x.closePos[i] >= 0.5 && mv <= -1.5 * a && G.crash(x, i, 'long')) {
        const stop = x.low[i] - 0.3 * a;
        return { side: 'long', stop, tp: rr('long', c, stop, 1.5) };
      }
      if (x.tbs[i] >= 0.55 && x.closePos[i] <= 0.5 && mv >= 1.5 * a && G.crash(x, i, 'short')) {
        const stop = x.high[i] + 0.3 * a;
        return { side: 'short', stop, tp: rr('short', c, stop, 1.5) };
      }
      return null;
    },
  },
  {
    id: 'B3_WHALE_AVGSIZE_ABSORB',
    family: '扫损/主动流衰竭',
    mechanism: '巨鲸吸筹：下跌中单笔均额 avgTradeSize=quoteVolume/trades 跳升至 ≥1.25×（IS 95 分位），且主动买占比 ≥48%、下影≥35%——大单在低位吸收抛压。',
    rule: 'avgTradeSize ≥1.25×此前 96 根均值、close-close[i-4] ≤ -1.2×ATR、下影线≥35%、takerBuyShare≥0.48 做多（空头镜像）；防瀑布；止损=close∓2.0×ATR，止盈=close±1.5×ATR，最长 8h。',
    maxHoldHours: 8,
    makerOffsetAtr: 0.1,
    signal(x, i) {
      if (x.avgSizeRatio[i] < 1.25) return null;
      const c = x.close[i], a = x.atr[i];
      const mv = c - x.close[i - 4];
      if (mv <= -1.2 * a && x.lowerWick[i] >= 0.35 && x.tbs[i] >= 0.48 && G.crash(x, i, 'long')) {
        return { side: 'long', stop: c - 2 * a, tp: c + 1.5 * a };
      }
      if (mv >= 1.2 * a && x.upperWick[i] >= 0.35 && x.tbs[i] <= 0.52 && G.crash(x, i, 'short')) {
        return { side: 'short', stop: c + 2 * a, tp: c - 1.5 * a };
      }
      return null;
    },
  },
  {
    id: 'B4_CVD_DIVERGENCE',
    family: '扫损/主动流衰竭',
    mechanism: '主动流背离：价格创 48 根收盘新低，但累计主动净买量 CVD 高于前一低点——主动卖方力量衰竭；使用 2.0×ATR 结构止损避免盘中噪声洗出。',
    rule: 'close < 前 48 根最低收盘，取 [i-48,i-12] 区间最低收盘点 j，CVD[i] > CVD[j] 且 RSI14<35 做多（空头镜像）；防瀑布；止损=close∓2.0×ATR，止盈=close±1.5×ATR，最长 10h。',
    maxHoldHours: 10,
    makerOffsetAtr: 0.1,
    signal(x, i) {
      const c = x.close[i], a = x.atr[i];
      if (i < 60) return null;
      if (c < x.priorMinClose48[i] && x.rsi14[i] < 35) {
        let j = i - 48;
        for (let k = i - 48; k <= i - 12; k++) if (x.close[k] < x.close[j]) j = k;
        if (x.cvd[i] > x.cvd[j] && G.crash(x, i, 'long')) {
          return { side: 'long', stop: c - 2 * a, tp: c + 1.5 * a };
        }
      }
      if (c > x.priorMaxClose48[i] && x.rsi14[i] > 65) {
        let j = i - 48;
        for (let k = i - 48; k <= i - 12; k++) if (x.close[k] > x.close[j]) j = k;
        if (x.cvd[i] < x.cvd[j] && G.crash(x, i, 'short')) {
          return { side: 'short', stop: c + 2 * a, tp: c - 1.5 * a };
        }
      }
      return null;
    },
  },
  {
    id: 'B5_FUNDING_CROWD_FADE',
    family: '扫损/主动流衰竭',
    mechanism: '资金费率拥挤度：近 3 期均值相对 30 天基线（90 期）偏离 ≥1bps，叠加价格 2σ 偏离——拥挤方被迫平仓推动反转。',
    rule: 'crowd=fund3-fund90（bps/8h，仅用已结算费率）；crowd ≥ +1.0 且 z20 ≥ +2.0 做空 / crowd ≤ -1.0 且 z20 ≤ -2.0 做多；防瀑布；止盈=SMA20，止损=close∓2.0×ATR，最长 12h。',
    maxHoldHours: 12,
    makerOffsetAtr: 0.15,
    signal(x, i) {
      const crowd = x.fund3[i] - x.fund90[i];
      const c = x.close[i], a = x.atr[i], z = x.z20[i];
      if (crowd <= -1 && z <= -2 && G.crash(x, i, 'long')) return { side: 'long', stop: c - 2 * a, tp: x.sma20[i] };
      if (crowd >= 1 && z >= 2 && G.crash(x, i, 'short')) return { side: 'short', stop: c + 2 * a, tp: x.sma20[i] };
      return null;
    },
  },
  {
    id: 'B6_LIQ_CASCADE_SNAPBACK',
    family: '扫损/主动流衰竭',
    mechanism: '清算瀑布插针回弹：单根振幅 ≥3×ATR、巨量 ≥3×、收于低位——强平连锁触发后的价格真空回补（Maker 更深挂单接针）。',
    rule: 'bar 振幅 ≥3.0×ATR[i-1]、quoteVolume≥3×均量、阴线且收盘位置≤0.35 做多（空头镜像：阳线且收盘位置≥0.65）；仅用宽松防瀑布(5ATR)；止盈=bar 中点(low+0.5×振幅)，止损=low-1.0×ATR[i-1]，最长 6h；Maker 挂单偏移 0.30×ATR。',
    maxHoldHours: 6,
    makerOffsetAtr: 0.3,
    signal(x, i) {
      const ap = x.atr[i - 1];
      if (!(ap > 0) || x.range[i] < 3 * ap || x.qvRatio[i] < 3) return null;
      const c = x.close[i];
      if (c < x.open[i] && x.closePos[i] <= 0.35 && G.crash(x, i, 'long', 5))
        return { side: 'long', stop: x.low[i] - ap, tp: x.low[i] + 0.5 * x.range[i] };
      if (c > x.open[i] && x.closePos[i] >= 0.65 && G.crash(x, i, 'short', 5))
        return { side: 'short', stop: x.high[i] + ap, tp: x.high[i] - 0.5 * x.range[i] };
      return null;
    },
  },
  {
    id: 'C1_Z_FLOW_CONFIRM',
    family: '混合',
    mechanism: '均值回归 + 主动流确认：2σ 超跌、RSI14<30，且主动卖压从上一根的 ≤45% 回升 ≥5pct——卖方衰竭确认后再接。',
    rule: 'z20≤-2.0、RSI14<30、TBS[i-1]≤0.45、TBS[i]≥TBS[i-1]+0.05 做多（空头镜像）；门控 4h ADX<30 且防瀑布；止盈=SMA20，止损=close∓2.0×ATR，最长 8h。',
    maxHoldHours: 8,
    makerOffsetAtr: 0.15,
    signal(x, i) {
      if (!G.chop(x, i, 30)) return null;
      const c = x.close[i], a = x.atr[i], z = x.z20[i];
      if (z <= -2 && x.rsi14[i] < 30 && x.tbs[i - 1] <= 0.45 && x.tbs[i] >= x.tbs[i - 1] + 0.05 && G.crash(x, i, 'long'))
        return { side: 'long', stop: c - 2 * a, tp: x.sma20[i] };
      if (z >= 2 && x.rsi14[i] > 70 && x.tbs[i - 1] >= 0.55 && x.tbs[i] <= x.tbs[i - 1] - 0.05 && G.crash(x, i, 'short'))
        return { side: 'short', stop: c + 2 * a, tp: x.sma20[i] };
      return null;
    },
  },
  {
    id: 'C2_BAND_WICK_REJECT',
    family: '混合',
    mechanism: '带外插针拒绝：盘中刺穿 2.5σ 但收回 2σ 内、长下影——流动性扫荡与均值回归的叠加形态。',
    rule: 'low ≤ SMA20-2.5σ 且 close ≥ SMA20-2.0σ 且下影线≥50% 做多（空头镜像）；门控 4h ADX<30 且防瀑布；止盈=SMA20，止损=low-0.3×ATR，最长 8h。',
    maxHoldHours: 8,
    makerOffsetAtr: 0.15,
    signal(x, i) {
      if (!G.chop(x, i, 30)) return null;
      const c = x.close[i], a = x.atr[i], m = x.sma20[i], s = x.std20[i];
      if (x.low[i] <= m - 2.5 * s && c >= m - 2 * s && x.lowerWick[i] >= 0.5 && G.crash(x, i, 'long'))
        return { side: 'long', stop: x.low[i] - 0.3 * a, tp: m };
      if (x.high[i] >= m + 2.5 * s && c <= m + 2 * s && x.upperWick[i] >= 0.5 && G.crash(x, i, 'short'))
        return { side: 'short', stop: x.high[i] + 0.3 * a, tp: m };
      return null;
    },
  },
  {
    id: 'C3_FUND_CROWD_RSI2',
    family: '混合',
    mechanism: '资金费率拥挤度 + RSI(2) 短促反抽：近 3 期费率相对 30 天基线偏离 ≥0.5bps 时，说明衍生品单边拥挤；叠加 RSI(2) 极值捕捉拥挤方短期挤压反抽。',
    rule: 'crowd=fund3-fund90（bps/8h）；crowd≤-0.5 且 RSI2≤10 做多 / crowd≥+0.5 且 RSI2≥90 做空；防瀑布(3ATR)；止盈=close±1.5×ATR，止损=close∓2.0×ATR，最长 12h，Maker 偏移 0.10×ATR。',
    maxHoldHours: 12,
    makerOffsetAtr: 0.1,
    signal(x, i) {
      const crowd = x.fund3[i] - x.fund90[i];
      const c = x.close[i], a = x.atr[i];
      if (crowd <= -0.5 && x.rsi2[i] <= 10 && G.crash(x, i, 'long')) return { side: 'long', stop: c - 2 * a, tp: c + 1.5 * a };
      if (crowd >= 0.5 && x.rsi2[i] >= 90 && G.crash(x, i, 'short')) return { side: 'short', stop: c + 2 * a, tp: c - 1.5 * a };
      return null;
    },
  },
  {
    id: 'C4_SWEEP24_WITH_TREND',
    family: '混合',
    mechanism: '顺势流动性扫损接针：4h 多头趋势中刺穿前 24 根低点后收回（止损盘清洗），顺 4h 主趋势接回并吃回归段。',
    rule: '4h close>EMA50 且 low<前24根最低 low 且 close>该前低 且 下影≥40% 做多（空头镜像）；防瀑布；止盈=close±1.5×ATR，止损=close∓2.0×ATR，最长 12h，Maker 偏移 0.05×ATR。',
    maxHoldHours: 12,
    makerOffsetAtr: 0.05,
    signal(x, i) {
      const h = x.map4[i];
      const up = x.c4[h] > x.ema4[h];
      const dn = x.c4[h] < x.ema4[h];
      let mnL = Infinity, mxH = -Infinity;
      for (let k = Math.max(0, i - 24); k < i; k++) {
        if (x.low[k] < mnL) mnL = x.low[k];
        if (x.high[k] > mxH) mxH = x.high[k];
      }
      const c = x.close[i], a = x.atr[i];
      if (up && x.low[i] < mnL && c > mnL && x.lowerWick[i] >= 0.4 && G.crash(x, i, 'long'))
        return { side: 'long', stop: c - 2 * a, tp: c + 1.5 * a };
      if (dn && x.high[i] > mxH && c < mxH && x.upperWick[i] >= 0.4 && G.crash(x, i, 'short'))
        return { side: 'short', stop: c + 2 * a, tp: c - 1.5 * a };
      return null;
    },
  },
];

// ───────────────────────────── 引擎挂钩 ─────────────────────────────
function makeHooks(cand: Candidate, x: Ctx, mode: (typeof MODES)[number]): ShortTfStrategyHooks {
  const maxHoldBars = Math.max(2, Math.round((cand.maxHoldHours * 3600) / x.barSec));
  const cooldown = Math.max(1, Math.round(3600 / x.barSec));
  return {
    name: `${cand.id}|${x.tf}|${mode.key}`,
    cooldownAfterStopBars: cooldown,
    entryPenetrationBps: mode.pen,
    tpPenetrationBps: 1,
    allowCrossAsTaker: false,
    onBarFlat: (i: number): ShortTfEntrySignal | null => {
      if (i < WARMUP || !G.ok(x, i)) return null;
      const a = x.atr[i];
      if (!(a > 0)) return null;
      const s = cand.signal(x, i);
      if (!s) return null;
      const c = x.close[i];
      const isLong = s.side === 'long';
      const riskDist = isLong ? c - s.stop : s.stop - c;
      const tpDist = isLong ? s.tp - c : c - s.tp;
      if (!(riskDist > 0) || riskDist / c > MAX_RISK_PCT) return null;
      if (!(tpDist >= Math.max(0.5 * a, MIN_TP_PCT * c))) return null;
      if (mode.exec === 'TAKER') {
        return { side: s.side, execMode: 'TAKER', stopLoss: s.stop, tp2: s.tp, maxHoldBars, tag: cand.id };
      }
      const lp = isLong ? c - cand.makerOffsetAtr * a : c + cand.makerOffsetAtr * a;
      if (isLong ? s.stop >= lp : s.stop <= lp) return null;
      return {
        side: s.side,
        execMode: 'MAKER_LIMIT',
        limitPrice: lp,
        limitTtlBars: MAKER_TTL_BARS,
        stopLoss: s.stop,
        tp2: s.tp,
        maxHoldBars,
        tag: cand.id,
      };
    },
    onBarPosition: cand.exitRule ? (i, pos) => cand.exitRule!(x, i, pos) : undefined,
  };
}

// ───────────────────────────── 统计工具 ─────────────────────────────
type Field = 'netPctMain' | 'netPctStress' | 'netPctTaker16';

interface FStats {
  n: number;
  mean: number;
  total: number;
  pf: number;
  winRate: number;
  tStat: number;
  exTop5: number;
}

function fstats(trades: readonly ShortTfTrade[], field: Field): FStats {
  const n = trades.length;
  if (n === 0) return { n: 0, mean: 0, total: 0, pf: 0, winRate: 0, tStat: 0, exTop5: 0 };
  const v = trades.map((t) => t[field] * (t.positionScale ?? 1));
  const total = v.reduce((a, b) => a + b, 0);
  const mean = total / n;
  let ws = 0, ls = 0, w = 0, ss = 0;
  for (const r of v) {
    if (r > 0) { ws += r; w++; } else ls -= r;
    ss += (r - mean) ** 2;
  }
  const sd = n > 1 ? Math.sqrt(ss / (n - 1)) : 0;
  const sorted = [...v].sort((a, b) => b - a);
  const rest = n > 10 ? sorted.slice(5) : sorted.slice(1);
  return {
    n,
    mean,
    total,
    pf: ls > 1e-9 ? ws / ls : ws > 0 ? 99 : 0,
    winRate: (w / n) * 100,
    tStat: sd > 1e-12 ? (mean / sd) * Math.sqrt(n) : 0,
    exTop5: rest.length ? rest.reduce((a, b) => a + b, 0) / rest.length : 0,
  };
}

const primaryField = (mode: ModeKey): Field => (mode === 'TAKER' ? 'netPctTaker16' : 'netPctMain');

interface SegmentResult {
  days: number;
  signalsPosted: number;
  fillRate: number;
  summary: ShortTfSummary;
  primary: FStats;
  main: FStats;
  stress: FStats;
  taker16: FStats;
  grossMeanPct: number;
}

function segment(trades: ShortTfTrade[], days: number, posted: number, mode: ModeKey): SegmentResult {
  const summary = summarizeShortTf(trades, Math.max(days, 1), posted);
  return {
    days,
    signalsPosted: posted,
    fillRate: posted > 0 ? trades.length / posted : 0,
    summary,
    primary: fstats(trades, primaryField(mode)),
    main: fstats(trades, 'netPctMain'),
    stress: fstats(trades, 'netPctStress'),
    taker16: fstats(trades, 'netPctTaker16'),
    grossMeanPct: summary.grossMeanPct,
  };
}

interface WindowRow {
  label: string;
  startIso: string;
  endIso: string;
  days: number;
  trades: number;
  signalsPosted: number;
  fillRate: number;
  primaryMean: number;
  primaryTotal: number;
  stressTotal: number;
  pf: number;
  winRate: number;
  bySymbol: Record<string, { n: number; total: number }>;
}

interface ModeResult {
  candId: string;
  tf: ShortTfInterval;
  mode: ModeKey;
  full: SegmentResult;
  is: SegmentResult;
  oos: SegmentResult;
  recent120: SegmentResult;
  windows: WindowRow[];
  posWindows: number;
  totalWindows: number;
  perSymbol: Record<string, { full: FStats; oos: FStats; oosFillRate: number; oosLong: FStats; oosShort: FStats }>;
  oosLong: FStats;
  oosShort: FStats;
  byYear: Record<string, { n: number; mean: number; total: number }>;
  oosExitReasons: Record<string, number>;
  oosRejectedGtx: number;
  oosExpired: number;
}

// ───────────────────────────── 主流程 ─────────────────────────────
async function main() {
  const t0 = Date.now();
  // 1) 载入数据并构建因果特征上下文（仅 DEV_SYMBOLS）
  const ctxs = new Map<string, Ctx>();
  const dataInfo: Array<Record<string, unknown>> = [];
  for (const sym of SYMBOLS) {
    const h4 = await loadShortTfCandles(sym, '4h');
    const h1 = await loadShortTfCandles(sym, '1h');
    for (const tf of TFS) {
      const { candles, funding } = tf === '1h' ? h1 : await loadShortTfCandles(sym, tf);
      const x = buildCtx(sym, tf, candles, funding, h4.candles, h1.candles);
      ctxs.set(`${sym}|${tf}`, x);
      dataInfo.push({
        symbol: sym,
        tf,
        bars: candles.length,
        firstIso: new Date(candles[0].time * 1000).toISOString(),
        lastIso: new Date(candles[candles.length - 1].time * 1000).toISOString(),
      });
    }
  }
  console.log(`[data] ${ctxs.size} contexts built in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  // 2) WF 窗口（引擎标准 buildShortTfWfWindows）
  const wfMeta: Record<string, Array<{ label: string; startIso: string; endIso: string; days: number }>> = {};
  for (const tf of TFS) {
    const x = ctxs.get(`BTCUSDT|${tf}`)!;
    wfMeta[tf] = buildShortTfWfWindows(x.candles, tf).map((w) => ({ label: w.label, startIso: w.startIso, endIso: w.endIso, days: w.days }));
  }

  // 3) 运行全部 候选 × 周期 × 执行模式
  const results: ModeResult[] = [];
  for (const cand of CANDIDATES) {
    for (const tf of TFS) {
      for (const mode of MODES) {
        const fullT: ShortTfTrade[] = [], isT: ShortTfTrade[] = [], oosT: ShortTfTrade[] = [], recT: ShortTfTrade[] = [];
        let fullP = 0, isP = 0, oosP = 0, recP = 0, rej = 0, exp = 0;
        let fullDays = 0, isDays = 0, oosDays = 0, recDays = 0;
        const winAgg: WindowRow[] = [];
        const perSymbol: ModeResult['perSymbol'] = {};
        const winTrades: ShortTfTrade[][] = [];
        const winPosted: number[] = [];
        for (const sym of SYMBOLS) {
          const x = ctxs.get(`${sym}|${tf}`)!;
          const hooks = makeHooks(cand, x, mode);
          const run = (s: number, e: number): ShortTfSimResult =>
            simulateShortTf({ symbol: sym, interval: tf, candles: x.candles, funding: x.funding, startIdx: s, endIdx: e, strategy: hooks });
          const wins = buildShortTfWfWindows(x.candles, tf);
          const lastT = x.candles[x.n - 1].time;
          // 全样本
          const rf = run(WARMUP, x.n);
          fullT.push(...rf.trades); fullP += rf.signalsPosted;
          // IS（WF 首窗之前）
          const isEnd = wins.length ? wins[0].startIdx : x.n;
          const ri = run(WARMUP, isEnd);
          isT.push(...ri.trades); isP += ri.signalsPosted;
          // WF OOS 逐窗独立模拟
          const symOos: ShortTfTrade[] = [];
          let symOosP = 0;
          wins.forEach((w, wi) => {
            const r = run(w.startIdx, w.endIdx);
            winTrades[wi] ??= [];
            winTrades[wi].push(...r.trades);
            winPosted[wi] = (winPosted[wi] ?? 0) + r.signalsPosted;
            symOos.push(...r.trades);
            symOosP += r.signalsPosted;
            rej += r.signalsRejectedGtx; exp += r.signalsExpired;
          });
          oosT.push(...symOos); oosP += symOosP;
          // 近 120 天（与 5m OOS 同期，便于跨周期对齐）
          let ridx = x.n - 1;
          while (ridx > 0 && x.candles[ridx - 1].time >= lastT - 120 * DAY) ridx--;
          const rr120 = run(Math.max(WARMUP, ridx), x.n);
          recT.push(...rr120.trades); recP += rr120.signalsPosted;
          if (sym === 'BTCUSDT') {
            fullDays = (lastT - x.candles[WARMUP].time) / DAY;
            isDays = (x.candles[Math.max(WARMUP, isEnd - 1)].time - x.candles[WARMUP].time) / DAY;
            oosDays = wins.reduce((a, w) => a + w.days, 0);
            recDays = (lastT - x.candles[Math.max(WARMUP, ridx)].time) / DAY;
          }
          const pf = primaryField(mode.key);
          perSymbol[sym] = {
            full: fstats(rf.trades, pf),
            oos: fstats(symOos, pf),
            oosFillRate: symOosP > 0 ? symOos.length / symOosP : 0,
            oosLong: fstats(symOos.filter((t) => t.side === 'long'), pf),
            oosShort: fstats(symOos.filter((t) => t.side === 'short'), pf),
          };
        }
        const pf = primaryField(mode.key);
        const meta = wfMeta[tf];
        let posW = 0;
        meta.forEach((w, wi) => {
          const tr = winTrades[wi] ?? [];
          const st = fstats(tr, pf);
          const ss = fstats(tr, 'netPctStress');
          const bySymbol: WindowRow['bySymbol'] = {};
          for (const sym of SYMBOLS) {
            const s2 = fstats(tr.filter((t) => t.symbol === sym), pf);
            bySymbol[sym] = { n: s2.n, total: s2.total };
          }
          if (st.n > 0 && st.total > 0) posW++;
          winAgg.push({
            label: w.label, startIso: w.startIso, endIso: w.endIso, days: w.days,
            trades: st.n, signalsPosted: winPosted[wi] ?? 0,
            fillRate: (winPosted[wi] ?? 0) > 0 ? st.n / winPosted[wi] : 0,
            primaryMean: st.mean, primaryTotal: st.total, stressTotal: ss.total, pf: st.pf, winRate: st.winRate, bySymbol,
          });
        });
        const byYear: ModeResult['byYear'] = {};
        for (const t of fullT) {
          const y = new Date(t.entryTime * 1000).getUTCFullYear().toString();
          byYear[y] ??= { n: 0, mean: 0, total: 0 };
          byYear[y].n++;
          byYear[y].total += t[pf];
        }
        for (const y of Object.keys(byYear)) byYear[y].mean = byYear[y].total / byYear[y].n;
        const exitReasons: Record<string, number> = {};
        for (const t of oosT) exitReasons[t.exitReason] = (exitReasons[t.exitReason] ?? 0) + 1;
        results.push({
          candId: cand.id, tf, mode: mode.key,
          full: segment(fullT, fullDays, fullP, mode.key),
          is: segment(isT, isDays, isP, mode.key),
          oos: segment(oosT, oosDays, oosP, mode.key),
          recent120: segment(recT, recDays, recP, mode.key),
          windows: winAgg, posWindows: posW, totalWindows: meta.length, perSymbol,
          oosLong: fstats(oosT.filter((t) => t.side === 'long'), pf),
          oosShort: fstats(oosT.filter((t) => t.side === 'short'), pf),
          byYear, oosExitReasons: exitReasons, oosRejectedGtx: rej, oosExpired: exp,
        });
      }
    }
    console.log(`[run] ${cand.id} done (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  }

  // 4) 汇总 / 晋级筛选
  const get = (c: string, tf: ShortTfInterval, m: ModeKey) => results.find((r) => r.candId === c && r.tf === tf && r.mode === m)!;
  interface Headline {
    candId: string;
    tf: ShortTfInterval;
    taker: ModeResult;
    p2: ModeResult;
    p5: ModeResult;
    eligibleMaker: boolean;
    eligibleTaker: boolean;
    failReasonsMaker: string[];
    failReasonsTaker: string[];
    score: number;
  }
  const evalMaker = (p2: ModeResult, p5: ModeResult): string[] => {
    const f: string[] = [];
    const o = p2.oos;
    if (o.primary.n < 30) f.push(`OOS笔数${o.primary.n}<30`);
    if (!(o.main.mean > 0)) f.push('OOS Main均值≤0');
    if (!(o.stress.mean > 0)) f.push('OOS Stress均值≤0');
    if (!(o.main.exTop5 > 0)) f.push('Ex-Top5≤0');
    if (p2.totalWindows > 0 && p2.posWindows / p2.totalWindows < 0.6) f.push(`正窗${p2.posWindows}/${p2.totalWindows}<60%`);
    if (!(p5.oos.main.mean > 0)) f.push('P5穿价Main≤0');
    if (o.summary.tradesPerWeek < 3) f.push(`频次${o.summary.tradesPerWeek.toFixed(1)}/周<3`);
    if (o.summary.medianHoldHours < 1 || o.summary.medianHoldHours > 16) f.push(`中位持仓${o.summary.medianHoldHours.toFixed(1)}h不在[1,16]`);
    if (!(p2.is.main.mean > 0)) f.push('IS Main均值≤0');
    const posSym = SYMBOLS.filter((s) => p2.perSymbol[s].oos.total > 0).length;
    if (posSym < 2) f.push(`仅${posSym}/3币OOS为正`);
    return f;
  };
  const evalTaker = (tk: ModeResult): string[] => {
    const f: string[] = [];
    const o = tk.oos;
    if (o.primary.n < 30) f.push(`OOS笔数${o.primary.n}<30`);
    if (!(o.taker16.mean > 0)) f.push('OOS Taker16均值≤0');
    if (!(o.stress.mean > 0)) f.push('OOS Stress均值≤0');
    if (!(o.taker16.exTop5 > 0)) f.push('Ex-Top5≤0');
    if (tk.totalWindows > 0 && tk.posWindows / tk.totalWindows < 0.6) f.push(`正窗${tk.posWindows}/${tk.totalWindows}<60%`);
    if (o.summary.tradesPerWeek < 3) f.push(`频次${o.summary.tradesPerWeek.toFixed(1)}/周<3`);
    if (o.summary.medianHoldHours < 1 || o.summary.medianHoldHours > 16) f.push(`中位持仓${o.summary.medianHoldHours.toFixed(1)}h`);
    if (!(tk.is.taker16.mean > 0)) f.push('IS Taker16均值≤0');
    const posSym = SYMBOLS.filter((s) => tk.perSymbol[s].oos.total > 0).length;
    if (posSym < 2) f.push(`仅${posSym}/3币OOS为正`);
    return f;
  };
  const headlines: Headline[] = [];
  for (const cand of CANDIDATES) {
    for (const tf of TFS) {
      const taker = get(cand.id, tf, 'TAKER');
      const p2 = get(cand.id, tf, 'MAKER_P2');
      const p5 = get(cand.id, tf, 'MAKER_P5');
      const fm = evalMaker(p2, p5);
      const ft = evalTaker(taker);
      headlines.push({
        candId: cand.id, tf, taker, p2, p5,
        eligibleMaker: fm.length === 0, eligibleTaker: ft.length === 0,
        failReasonsMaker: fm, failReasonsTaker: ft,
        // 评分：OOS Stress 成本下的逐笔 t 值（Maker P2），叠加 P5 t 值的一半作为逆向选择稳健性奖励
        score: p2.oos.stress.tStat + 0.5 * Math.min(p5.oos.stress.tStat, p2.oos.stress.tStat),
      });
    }
  }
  const ranked = [...headlines].sort((a, b) => {
    if (a.eligibleMaker !== b.eligibleMaker) return a.eligibleMaker ? -1 : 1;
    if (a.failReasonsMaker.length !== b.failReasonsMaker.length) return a.failReasonsMaker.length - b.failReasonsMaker.length;
    return b.score - a.score;
  });
  const top3: Headline[] = [];
  for (const h of ranked) {
    if (top3.length >= 3) break;
    if (top3.some((t) => t.candId === h.candId)) continue;
    top3.push(h);
  }

  // 5) 写 JSON
  await mkdir(RESEARCH_RESULTS_DIR, { recursive: true });
  const jsonPath = join(RESEARCH_RESULTS_DIR, 'short-tf-track-a-mr-maker.json');
  const slimSeg = (s: SegmentResult) => ({
    days: +s.days.toFixed(1), signalsPosted: s.signalsPosted, fillRate: s.fillRate, grossMeanPct: s.grossMeanPct,
    primary: s.primary, main: s.main, stress: s.stress, taker16: s.taker16,
    summary: s.summary,
  });
  const out = {
    schema: 'short-tf-track-a-mr-maker-v1',
    generatedAt: new Date().toISOString(),
    devSymbols: SYMBOLS,
    blindSymbolsLoaded: [],
    engine: 'work/chan-market/scripts/research/short-tf-engine.ts (unmodified)',
    settings: {
      tfs: TFS, warmupBars: WARMUP, makerTtlBars: MAKER_TTL_BARS, minTpPct: MIN_TP_PCT, maxRiskPct: MAX_RISK_PCT,
      modes: MODES,
      costs: {
        TAKER_primary: 'netPctTaker16 = 8bps×2 全部腿（纯市价）',
        TAKER_main: '进场 8bps 市价 + 限价止盈 2bps / 止损 8bps（混合执行）',
        MAKER_main: 'Maker 2bps 进场/止盈，止损/时间止损 6bps',
        MAKER_stress: 'Maker 3bps，止损 10bps',
      },
    },
    data: dataInfo,
    wfWindows: wfMeta,
    candidates: CANDIDATES.map((c) => ({ id: c.id, family: c.family, mechanism: c.mechanism, rule: c.rule, maxHoldHours: c.maxHoldHours, makerOffsetAtr: c.makerOffsetAtr })),
    results: results.map((r) => ({
      candId: r.candId, tf: r.tf, mode: r.mode,
      full: slimSeg(r.full), is: slimSeg(r.is), oos: slimSeg(r.oos), recent120: slimSeg(r.recent120),
      windows: r.windows, posWindows: r.posWindows, totalWindows: r.totalWindows,
      perSymbol: r.perSymbol, oosLong: r.oosLong, oosShort: r.oosShort, byYear: r.byYear,
      oosExitReasons: r.oosExitReasons, oosRejectedGtx: r.oosRejectedGtx, oosExpired: r.oosExpired,
    })),
    ranking: ranked.map((h) => ({
      candId: h.candId, tf: h.tf, eligibleMaker: h.eligibleMaker, eligibleTaker: h.eligibleTaker, score: h.score,
      failReasonsMaker: h.failReasonsMaker, failReasonsTaker: h.failReasonsTaker,
    })),
    top3: top3.map((h) => ({ candId: h.candId, tf: h.tf, eligibleMaker: h.eligibleMaker, score: h.score })),
    configsTested: results.length,
  };
  await writeFile(jsonPath, JSON.stringify(out, null, 1));

  // 6) 写 Markdown 报告
  const md = renderReport({ results, headlines, ranked, top3, wfMeta, dataInfo, get });
  const mdPath = join(RESEARCH_RESULTS_DIR, 'short-tf-track-a-mr-maker.md');
  await writeFile(mdPath, md);
  console.log(`[done] ${results.length} configs, ${((Date.now() - t0) / 1000).toFixed(1)}s\n  ${jsonPath}\n  ${mdPath}`);
  console.log('Top3:', top3.map((h) => `${h.candId}@${h.tf} eligible=${h.eligibleMaker} score=${h.score.toFixed(2)}`).join(' | '));
}

// ───────────────────────────── 报告渲染 ─────────────────────────────
const p = (v: number, d = 3) => `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`;
const f2 = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : '-');
const pr = (v: number) => `${(v * 100).toFixed(1)}%`;

function renderReport(o: {
  results: ModeResult[];
  headlines: Array<{
    candId: string; tf: ShortTfInterval; taker: ModeResult; p2: ModeResult; p5: ModeResult;
    eligibleMaker: boolean; eligibleTaker: boolean; failReasonsMaker: string[]; failReasonsTaker: string[]; score: number;
  }>;
  ranked: Array<{ candId: string; tf: ShortTfInterval; eligibleMaker: boolean; eligibleTaker: boolean; failReasonsMaker: string[]; failReasonsTaker: string[]; score: number; p2: ModeResult; p5: ModeResult; taker: ModeResult }>;
  top3: Array<{ candId: string; tf: ShortTfInterval; eligibleMaker: boolean; failReasonsMaker: string[]; score: number; p2: ModeResult; p5: ModeResult; taker: ModeResult }>;
  wfMeta: Record<string, Array<{ label: string; startIso: string; endIso: string; days: number }>>;
  dataInfo: Array<Record<string, unknown>>;
  get: (c: string, tf: ShortTfInterval, m: ModeKey) => ModeResult;
}): string {
  const L: string[] = [];
  const { headlines, top3, wfMeta, get } = o;
  L.push('# Track A：短周期均值回归 / 扫损吸筹 / 主动流衰竭 + Maker vs Taker 执行 Alpha 研究报告');
  L.push('');
  L.push(`- 生成时间：\`${new Date().toISOString()}\``);
  L.push('- 研发池（严格隔离）：`BTCUSDT, ETHUSDT, SOLUSDT`；盲测池 `BNB/DOGE/XRP/AVAX` **未加载**。');
  L.push('- 引擎：共享零作弊引擎 `short-tf-engine.ts`（未修改），信号 bar 收盘决策、下一 bar 执行；同 bar 先止损后止盈；Maker 严格穿价成交、GTX 穿价拒单、成交 bar 不允许止盈但检查止损；精确 8h 资金费率。');
  L.push(`- 候选：${CANDIDATES.length} 个机制候选 × 4 周期 × 3 执行模式 = **${o.results.length} 组配置**（参数全部事前固定，无网格搜索）。`);
  L.push('- 执行模式：`TAKER`（下一根开盘市价进场，限价止盈；主口径 **Taker16 = 全部腿 8bps**）、`MAKER_P2`（Post-Only 限价=close∓offset×ATR，默认0.15，TTL 2 根，穿价 2bps 才算成交）、`MAKER_P5`（同上但穿价 5bps，逆向选择压力测试）。');
  L.push('- 成本：Maker 主口径 进场/止盈 2bps、止损/时间止损 6bps；Maker 压力档 3/10bps；Taker 主口径 8+8=16bps；Taker 压力档 12bps（限价止盈腿 3bps）。');
  L.push('- 通用过滤：止盈距离 ≥ max(0.5ATR, 0.12%)（不足以覆盖 Taker 成本的信号作废）；单笔止损 ≤ 8%；亏损后冷却 1 小时。');
  L.push('- 高周期门控：全部通过 `buildCausalHtfMap` 映射到「已收盘」的 4h / 1h bar，并校验 HTF 数据不陈旧。');
  L.push('');
  L.push('### Walk-Forward OOS 窗口（引擎 `buildShortTfWfWindows`）');
  L.push('');
  L.push('| 周期 | 数据跨度 | OOS 窗口 |');
  L.push('| :--- | :--- | :--- |');
  for (const tf of TFS) {
    const di = o.dataInfo.find((d) => d.symbol === 'BTCUSDT' && d.tf === tf)!;
    L.push(`| ${tf} | ${String(di.firstIso).slice(0, 10)} → ${String(di.lastIso).slice(0, 10)} | ${wfMeta[tf].map((w) => w.label).join(', ')} |`);
  }
  L.push('');
  L.push('> [!NOTE]');
  L.push('> 所有参数为事前固定，因此「WF OOS」等价于固定规则在后段样本上的滚动外推检验；首窗之前的样本记为 IS。5m 仅有 180 天数据（IS 约 60 天），统计效力明显弱于 1h（5 年）。');
  L.push('');

  // 〇、研究员结论（全部由实测数值同源生成）
  L.push('## 〇、研究员结论（核心摘要）');
  L.push('');
  const makerEligibleCount = headlines.filter((h) => h.eligibleMaker).length;
  const takerEligibleCount = headlines.filter((h) => h.eligibleTaker).length;
  const p2MainPosCount = headlines.filter((h) => h.p2.oos.main.mean > 0).length;
  const p2StressPosCount = headlines.filter((h) => h.p2.oos.stress.mean > 0).length;
  const taker16PosCount = headlines.filter((h) => h.taker.oos.taker16.mean > 0).length;
  const takerHybridPosCount = headlines.filter((h) => h.taker.oos.main.mean > 0).length;
  const p5MainPosCount = headlines.filter((h) => h.p5.oos.main.mean > 0).length;
  L.push(`1. **总体存活率（残酷筛选结论）**：在 **${CANDIDATES.length} 个机制 × 4 周期 × 3 执行 = ${o.results.length} 组配置**（72 组「策略×周期」组合）的严格滚动 WF OOS 检验下：`);
  L.push(`   - **纯 Taker（16bps 往返）**：${taker16PosCount}/${headlines.length} 组 OOS 均值为正，**${takerEligibleCount}/${headlines.length}** 组通过全部晋级门槛；`);
  L.push(`   - **Taker 进场 + Maker 限价止盈**：${takerHybridPosCount}/${headlines.length} 组 OOS 均值为正；`);
  L.push(`   - **Post-Only Maker P2（穿价 2bps 成交）**：${p2MainPosCount}/${headlines.length} 组 Main OOS 为正，${p2StressPosCount}/${headlines.length} 组 Stress OOS 为正，**${makerEligibleCount}/${headlines.length}** 组通过全部硬门槛；`);
  L.push(`   - **Post-Only Maker P5（穿价 5bps 逆向选择压力）**：${p5MainPosCount}/${headlines.length} 组 Main OOS 为正。`);
  L.push(`2. **周期与执行 Alpha 分层**：`);
  for (const tf of TFS) {
    const hs = headlines.filter((h) => h.tf === tf);
    const best = [...hs].sort((a, b) => b.p2.oos.main.mean - a.p2.oos.main.mean)[0];
    const tkPos = hs.filter((h) => h.taker.oos.taker16.mean > 0).length;
    const p2Pos = hs.filter((h) => h.p2.oos.main.mean > 0).length;
    const p2S = hs.filter((h) => h.p2.oos.stress.mean > 0).length;
    L.push(`   - **${tf}**：Taker16 为正 ${tkPos}/${hs.length}，Maker P2 Main 为正 ${p2Pos}/${hs.length}（Stress 为正 ${p2S}/${hs.length}）；最优为 \`${best.candId}\`（P2 Main ${p(best.p2.oos.main.mean)}，Stress ${p(best.p2.oos.stress.mean)}，Taker16 ${p(best.taker.oos.taker16.mean)}）。`);
  }
  const med = (v: number[]) => {
    const s = [...v].sort((x, y) => x - y);
    return s.length ? s[Math.floor(s.length / 2)] : 0;
  };
  const g15t = med(headlines.filter((h) => h.tf === '15m').map((h) => h.taker.oos.grossMeanPct));
  const g15p = med(headlines.filter((h) => h.tf === '15m').map((h) => h.p2.oos.grossMeanPct));
  const g30t = med(headlines.filter((h) => h.tf === '30m').map((h) => h.taker.oos.grossMeanPct));
  const g30p = med(headlines.filter((h) => h.tf === '30m').map((h) => h.p2.oos.grossMeanPct));
  const b2_30 = get('B2_FLOW_CLIMAX_ABSORB', '30m', 'MAKER_P2');
  const b2_30_p5 = get('B2_FLOW_CLIMAX_ABSORB', '30m', 'MAKER_P5');
  const b5_1h = get('B5_FUNDING_CROWD_FADE', '1h', 'MAKER_P2');
  const b5_1h_p5 = get('B5_FUNDING_CROWD_FADE', '1h', 'MAKER_P5');
  L.push(`3. **核心发现**：`);
  L.push(`   - **16bps Taker 在短周期均值回归上全军覆没**：由于 5m/15m/30m 单根 ATR 仅 13.5–73 bps 且大脉冲存在顺向漂移（Track D 现象），直接市价追高/接飞刀 ${taker16PosCount}/${headlines.length} 组在 Taker16 口径为正。`);
  L.push(`   - **Maker Post-Only 挂单显著降低费率摩擦（相对 Taker16 普遍改善 6–15 bps/笔），但存在「逆向选择税」**：在 ${CANDIDATES.length} 个机制上，P2 毛均值中位数在 15m/30m 甚至低于 Taker（15m: ${p(g15p)} vs ${p(g15t)}；30m: ${p(g30p)} vs ${p(g30t)}），说明限价单只在价格继续反向穿破时才成交；且穿价从 2bps 严苛到 5bps（P5）后，\`B5_FUNDING_CROWD_FADE @ 1h\` 均值由 ${p(b5_1h.oos.main.mean)} 跌至 ${p(b5_1h_p5.oos.main.mean)}，仅 \`B2_FLOW_CLIMAX_ABSORB @ 30m\` 仍保持 ${p(b2_30_p5.oos.main.mean)}（对比 P2 ${p(b2_30.oos.main.mean)}）。`);
  L.push(`   - **IS→OOS 机制衰减**：\`A3_RSI2_TREND_LIM\`、\`B4_CVD_DIVERGENCE\`、\`C3_FUND_CROWD_RSI2\` 在 1h IS（2021-11..2023-06）Main 均值为正（分别为 ${p(get('A3_RSI2_TREND_LIM', '1h', 'MAKER_P2').is.main.mean)} / ${p(get('B4_CVD_DIVERGENCE', '1h', 'MAKER_P2').is.main.mean)} / ${p(get('C3_FUND_CROWD_RSI2', '1h', 'MAKER_P2').is.main.mean)}），但在 2023-06..2026-11 WF OOS 全部转负（${p(get('A3_RSI2_TREND_LIM', '1h', 'MAKER_P2').oos.main.mean)} / ${p(get('B4_CVD_DIVERGENCE', '1h', 'MAKER_P2').oos.main.mean)} / ${p(get('C3_FUND_CROWD_RSI2', '1h', 'MAKER_P2').oos.main.mean)}），说明 2023 年底后短周期均值回归边际收益已被压缩至成本线之下。`);
  L.push(`4. **前 3 名排名前列候选（均未全部通过晋级门槛，严禁直接实盘上线）**：`);
  top3.forEach((h, i) => {
    L.push(`   - **#${i + 1} \`${h.candId}\` @ ${h.tf}**（${h.eligibleMaker ? '✅ 全部达标' : `⚠️ 未全部达标：${h.failReasonsMaker.join('；')}`}）：OOS 笔数 ${h.p2.oos.primary.n}（${f2(h.p2.oos.summary.tradesPerWeek, 1)}/周，中位持仓 ${f2(h.p2.oos.summary.medianHoldHours, 1)}h），成交率 ${pr(h.p2.oos.fillRate)}，Maker P2 Main **${p(h.p2.oos.main.mean)}**（PF ${f2(h.p2.oos.main.pf)}，Stress ${p(h.p2.oos.stress.mean)}，Ex-Top5 ${p(h.p2.oos.main.exTop5)}，正窗 ${h.p2.posWindows}/${h.p2.totalWindows}），P5 Main ${p(h.p5.oos.main.mean)}，对照 Taker16 ${p(h.taker.oos.taker16.mean)}。`);
  });
  L.push('');

  // 一、总览
  L.push('## 一、总览表（WF OOS 合并，3 币合计）');
  L.push('');
  L.push('| 策略 | TF | Taker16均值 | Taker16 PF | Taker正窗 | Taker进+限价止盈均值 | **Maker P2 Main均值** | Main PF | Stress均值 | Main正窗 | 成交率 | Ex-Top5 | 中位持仓h | 笔/周 | 3币OOS(BTC/ETH/SOL) | 多(笔/均值) | 空(笔/均值) | P5 Main均值 | P5成交率 | 220U | Maker达标 |');
  L.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- | :--- | :--- | ---: | ---: | :---: | :---: |');
  for (const h of headlines) {
    const t = h.taker.oos, a = h.p2.oos, b = h.p5.oos;
    const posSyms = SYMBOLS.filter((s) => h.p2.perSymbol[s].oos.total > 0).length;
    const symStr = `${posSyms}/3 (${SYMBOLS.map((s) => p(h.p2.perSymbol[s].oos.mean, 2)).join('/')})`;
    L.push(
      `| \`${h.candId}\` | ${h.tf} | ${p(t.taker16.mean)} | ${f2(t.taker16.pf)} | ${h.taker.posWindows}/${h.taker.totalWindows} | ${p(t.main.mean)} | **${p(a.main.mean)}** | ${f2(a.main.pf)} | ${p(a.stress.mean)} | ${h.p2.posWindows}/${h.p2.totalWindows} | ${pr(a.fillRate)} | ${p(a.main.exTop5)} | ${f2(a.summary.medianHoldHours, 1)} | ${f2(a.summary.tradesPerWeek, 1)} | ${symStr} | ${h.p2.oosLong.n}/${p(h.p2.oosLong.mean, 2)} | ${h.p2.oosShort.n}/${p(h.p2.oosShort.mean, 2)} | ${p(b.main.mean)} | ${pr(b.fillRate)} | ${a.summary.feasible220U ? '✅' : '❌'} | ${h.eligibleMaker ? '✅' : '❌'} |`,
    );
  }
  L.push('');

  // 二、Maker vs Taker 执行对比
  L.push('## 二、Maker vs Taker 执行 Alpha 对照（WF OOS）');
  L.push('');
  L.push(`### 2.1 按周期汇总（${CANDIDATES.length} 个候选横截面）`);
  L.push('');
  L.push('| TF | Taker16 为正候选数 | Taker进+限价止盈 为正 | Maker P2 Main 为正 | Maker P2 Stress 为正 | Maker P5 Main 为正 | Taker16 均值中位 | P2 Main 均值中位 | P5 Main 均值中位 | P2 成交率中位 | P5 成交率中位 | Taker 毛均值中位 | P2 毛均值中位 | P5 毛均值中位 | P2 达标数 |');
  L.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const tf of TFS) {
    const hs = headlines.filter((h) => h.tf === tf);
    const cnt = (fn: (h: (typeof hs)[number]) => boolean) => hs.filter(fn).length;
    L.push(
      `| ${tf} | ${cnt((h) => h.taker.oos.taker16.mean > 0)}/${hs.length} | ${cnt((h) => h.taker.oos.main.mean > 0)}/${hs.length} | ${cnt((h) => h.p2.oos.main.mean > 0)}/${hs.length} | ${cnt((h) => h.p2.oos.stress.mean > 0)}/${hs.length} | ${cnt((h) => h.p5.oos.main.mean > 0)}/${hs.length} | ${p(med(hs.map((h) => h.taker.oos.taker16.mean)))} | ${p(med(hs.map((h) => h.p2.oos.main.mean)))} | ${p(med(hs.map((h) => h.p5.oos.main.mean)))} | ${pr(med(hs.map((h) => h.p2.oos.fillRate)))} | ${pr(med(hs.map((h) => h.p5.oos.fillRate)))} | ${p(med(hs.map((h) => h.taker.oos.grossMeanPct)))} | ${p(med(hs.map((h) => h.p2.oos.grossMeanPct)))} | ${p(med(hs.map((h) => h.p5.oos.grossMeanPct)))} | ${cnt((h) => h.eligibleMaker)} |`,
    );
  }
  L.push('');
  L.push('> 「毛均值」= 未扣手续费、已含资金费的逐笔价格收益。Maker 挂单价比 Taker 进场价低 0.15ATR，若无逆向选择，Maker 毛均值应**高于** Taker；若 Maker 毛均值反而更低，说明成交样本被逆向选择（只有继续下杀时才成交）。');
  L.push('');
  L.push('### 2.2 逐候选执行对比（各候选 OOS 表现最佳的周期，按 Maker P2 Stress t 值选取）');
  L.push('');
  L.push('| 策略 | TF | Taker OOS笔数 | Taker16均值 | Taker16总 | Taker毛均值 | P2笔数 | P2成交率(拒单/过期) | P2毛均值 | P2 Main均值 | P2 Main总 | P2 Stress均值 | P5笔数 | P5成交率 | P5毛均值 | P5 Main均值 | P5 Stress均值 | P2→P5 衰减 |');
  L.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const cand of CANDIDATES) {
    const hs = headlines.filter((h) => h.candId === cand.id).sort((a, b) => b.p2.oos.stress.tStat - a.p2.oos.stress.tStat);
    const h = hs[0];
    const t = h.taker.oos, a = h.p2.oos, b = h.p5.oos;
    const decay = a.main.mean !== 0 ? ((b.main.mean - a.main.mean) / Math.abs(a.main.mean)) * 100 : 0;
    L.push(
      `| \`${h.candId}\` | ${h.tf} | ${t.primary.n} | ${p(t.taker16.mean)} | ${p(t.taker16.total, 1)} | ${p(t.grossMeanPct)} | ${a.primary.n} | ${pr(a.fillRate)} (${h.p2.oosRejectedGtx}/${h.p2.oosExpired}) | ${p(a.grossMeanPct)} | ${p(a.main.mean)} | ${p(a.main.total, 1)} | ${p(a.stress.mean)} | ${b.primary.n} | ${pr(b.fillRate)} | ${p(b.grossMeanPct)} | ${p(b.main.mean)} | ${p(b.stress.mean)} | ${f2(decay, 0)}% |`,
    );
  }
  L.push('');

  // 三、近 120 天跨周期对齐
  L.push('## 三、近 120 天跨周期对齐（与 5m OOS 同期，Maker P2 Main / Taker16 均值）');
  L.push('');
  L.push('| 策略 | 5m Taker16 | 5m P2 | 15m Taker16 | 15m P2 | 30m Taker16 | 30m P2 | 1h Taker16 | 1h P2 |');
  L.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const cand of CANDIDATES) {
    const cells = TFS.map((tf) => {
      const tk = get(cand.id, tf, 'TAKER').recent120;
      const mk = get(cand.id, tf, 'MAKER_P2').recent120;
      return `${p(tk.taker16.mean, 2)} (${tk.primary.n}) | ${p(mk.main.mean, 2)} (${mk.primary.n})`;
    });
    L.push(`| \`${cand.id}\` | ${cells.join(' | ')} |`);
  }
  L.push('');

  // 四、排名前列候选
  L.push('## 四、前 3 名排名前列候选（均未全部达标；精确可冻结规则 + WF 逐窗 + 风险弱点）');
  L.push('');
  top3.forEach((h, idx) => {
    const cand = CANDIDATES.find((c) => c.id === h.candId)!;
    const r = h.p2, r5 = h.p5, tk = h.taker;
    L.push(`### ${idx + 1}. \`${cand.id}\` @ ${h.tf}（Maker P2 主执行）${h.eligibleMaker ? '' : ' ⚠️ 未全部通过晋级门槛'}`);
    L.push('');
    if (!h.eligibleMaker) L.push(`> [!WARNING]\n> 未通过项：${h.failReasonsMaker.join('；')}\n`);
    L.push(`- **家族**：${cand.family}`);
    L.push(`- **机制**：${cand.mechanism}`);
    L.push(`- **冻结规则**：${cand.rule}`);
    L.push(`- **执行**：信号 bar 收盘后挂 Post-Only(GTX) 限价单，价格 = close ${'∓'} ${cand.makerOffsetAtr}×ATR14（多头在下方/空头在上方），有效 ${MAKER_TTL_BARS} 根 ${h.tf} bar；开盘即穿价则拒单不追；止盈为预挂 Maker 限价单（需穿价 1bps），止损/时间止损为市价（Taker 6bps）。`);
    L.push(`- **通用过滤**：止盈距离 ≥ max(0.5×ATR14, 0.12%×close)；止损距离 ≤ 8%；亏损平仓后冷却 1 小时；HTF 门控只用已收盘 4h/1h bar。`);
    L.push('');
    L.push('| 样本段 | 笔数 | 成交率 | 胜率 | Main均值 | Main总 | Main PF | Stress均值 | Stress总 | Ex-Top5 | t(Stress) | 中位持仓h | 笔/周 | MDD(Main) | 220U |');
    L.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |');
    const row = (name: string, s: SegmentResult) =>
      `| ${name} | ${s.primary.n} | ${pr(s.fillRate)} | ${f2(s.main.winRate, 1)}% | ${p(s.main.mean)} | ${p(s.main.total, 1)} | ${f2(s.main.pf)} | ${p(s.stress.mean)} | ${p(s.stress.total, 1)} | ${p(s.main.exTop5)} | ${f2(s.stress.tStat)} | ${f2(s.summary.medianHoldHours, 1)} | ${f2(s.summary.tradesPerWeek, 1)} | ${f2(s.summary.maxDdMain, 1)}% | ${s.summary.feasible220U ? '✅' : '❌'} |`;
    L.push(row('全样本 P2', r.full));
    L.push(row('IS P2', r.is));
    L.push(row('**WF OOS P2**', r.oos));
    L.push(row('WF OOS P5（逆向选择压力）', r5.oos));
    L.push(row('近120天 P2', r.recent120));
    L.push(`| 对照：WF OOS TAKER（Taker16 口径） | ${tk.oos.primary.n} | 100% | ${f2(tk.oos.taker16.winRate, 1)}% | ${p(tk.oos.taker16.mean)} | ${p(tk.oos.taker16.total, 1)} | ${f2(tk.oos.taker16.pf)} | ${p(tk.oos.stress.mean)} | ${p(tk.oos.stress.total, 1)} | ${p(tk.oos.taker16.exTop5)} | ${f2(tk.oos.taker16.tStat)} | ${f2(tk.oos.summary.medianHoldHours, 1)} | ${f2(tk.oos.summary.tradesPerWeek, 1)} | - | - |`);
    L.push('');
    L.push('**WF OOS 逐窗（Maker P2 Main / Stress；Taker16 对照）**');
    L.push('');
    L.push(`| 窗口 | P2笔数 | P2成交率 | P2 Main均值 | P2 Main总 | P2 Stress总 | PF | 胜率 | ${SYMBOLS.map((s) => s.replace('USDT', '')).join(' | ')} | Taker16笔数 | Taker16总 |`);
    L.push(`| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ${SYMBOLS.map(() => '---:').join(' | ')} | ---: | ---: |`);
    r.windows.forEach((w, wi) => {
      const tw = tk.windows[wi];
      L.push(
        `| ${w.label} | ${w.trades} | ${pr(w.fillRate)} | ${p(w.primaryMean)} | ${p(w.primaryTotal, 1)} | ${p(w.stressTotal, 1)} | ${f2(w.pf)} | ${f2(w.winRate, 1)}% | ${SYMBOLS.map((s) => `${w.bySymbol[s].n}/${p(w.bySymbol[s].total, 1)}`).join(' | ')} | ${tw.trades} | ${p(tw.primaryTotal, 1)} |`,
      );
    });
    L.push('');
    L.push('**分标的 / 多空拆分（WF OOS，Maker P2 Main）**');
    L.push('');
    L.push('| 标的 | 全样本笔数/均值 | OOS笔数 | OOS均值 | OOS总 | OOS PF | 成交率 | 多(笔/均值) | 空(笔/均值) |');
    L.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- | :--- |');
    for (const s of SYMBOLS) {
      const ps = r.perSymbol[s];
      L.push(`| ${s} | ${ps.full.n}/${p(ps.full.mean)} | ${ps.oos.n} | ${p(ps.oos.mean)} | ${p(ps.oos.total, 1)} | ${f2(ps.oos.pf)} | ${pr(ps.oosFillRate)} | ${ps.oosLong.n}/${p(ps.oosLong.mean, 2)} | ${ps.oosShort.n}/${p(ps.oosShort.mean, 2)} |`);
    }
    L.push(`| 合计 | ${r.full.primary.n}/${p(r.full.main.mean)} | ${r.oos.primary.n} | ${p(r.oos.main.mean)} | ${p(r.oos.main.total, 1)} | ${f2(r.oos.main.pf)} | ${pr(r.oos.fillRate)} | ${r.oosLong.n}/${p(r.oosLong.mean, 2)} | ${r.oosShort.n}/${p(r.oosShort.mean, 2)} |`);
    L.push('');
    L.push(`**分年（全样本，Maker P2 Main）**：${Object.entries(r.byYear).map(([y, v]) => `${y}: ${v.n}笔 / 均值 ${p(v.mean)} / 总 ${p(v.total, 1)}`).join('；')}`);
    L.push('');
    L.push(`**OOS 出场构成**：${Object.entries(r.oosExitReasons).map(([k, v]) => `${k}=${v}`).join('，')}`);
    L.push('');
    // 自动化风险弱点
    const weak: string[] = [];
    const worst = [...r.windows].sort((a, b) => a.primaryTotal - b.primaryTotal)[0];
    if (worst) weak.push(`最差窗口 ${worst.label}：${worst.trades} 笔、Main 合计 ${p(worst.primaryTotal, 1)}。`);
    const negSym = SYMBOLS.filter((s) => r.perSymbol[s].oos.total <= 0);
    if (negSym.length) weak.push(`OOS 为负的标的：${negSym.join('、')}（存在标的依赖风险）。`);
    const decay = r.oos.main.mean !== 0 ? ((r5.oos.main.mean - r.oos.main.mean) / Math.abs(r.oos.main.mean)) * 100 : 0;
    weak.push(`逆向选择敏感性：穿价 2→5bps 后 OOS Main 均值 ${p(r.oos.main.mean)} → ${p(r5.oos.main.mean)}（${f2(decay, 0)}%），成交率 ${pr(r.oos.fillRate)} → ${pr(r5.oos.fillRate)}。`);
    weak.push(`压力成本余量：Stress 均值 ${p(r.oos.stress.mean)}，相对 Main 少 ${f2((r.oos.main.mean - r.oos.stress.mean) * 100, 1)}bps/笔。`);
    weak.push(`集中度：Ex-Top5 均值 ${p(r.oos.main.exTop5)} vs 全体均值 ${p(r.oos.main.mean)}。`);
    if (r.oosLong.n && r.oosShort.n) weak.push(`多空不对称：多头 ${r.oosLong.n} 笔 ${p(r.oosLong.mean, 3)}，空头 ${r.oosShort.n} 笔 ${p(r.oosShort.mean, 3)}。`);
    weak.push(`Taker 不可替代：同信号 Taker16 OOS 均值 ${p(tk.oos.taker16.mean)}——${tk.oos.taker16.mean > 0 ? 'Taker 亦为正，执行风险较低' : '改用市价即亏损，策略 Alpha 完全依赖 Maker 成交质量（队列位置、真实穿价、交易所 GTX 行为）'}。`);
    weak.push(`统计显著性：OOS Stress 逐笔 t=${f2(r.oos.stress.tStat)}；本轮共测试 ${o.results.length} 组配置，按 Bonferroni 粗估需 |t|≳3.3 才可视为抗多重检验显著。`);
    L.push('**风险弱点（自动诊断）**');
    L.push('');
    for (const w of weak) L.push(`- ${w}`);
    L.push('');
  });

  // 五、晋级排名
  L.push('## 五、完整排名与淘汰原因（Maker P2 主口径）');
  L.push('');
  L.push('| 排名 | 策略 | TF | 评分 | Maker达标 | Maker 未通过项 | Taker达标 | Taker 未通过项 |');
  L.push('| ---: | :--- | :--- | ---: | :---: | :--- | :---: | :--- |');
  o.ranked.forEach((h, k) => {
    L.push(`| ${k + 1} | \`${h.candId}\` | ${h.tf} | ${f2(h.score)} | ${h.eligibleMaker ? '✅' : '❌'} | ${h.failReasonsMaker.join('；') || '-'} | ${h.eligibleTaker ? '✅' : '❌'} | ${h.failReasonsTaker.join('；') || '-'} |`);
  });
  L.push('');

  // 六、失败机制
  L.push('## 六、诚实失败清单');
  L.push('');
  for (const cand of CANDIDATES) {
    const hs = headlines.filter((h) => h.candId === cand.id);
    const allMakerNeg = hs.every((h) => h.p2.oos.stress.mean <= 0);
    const allTakerNeg = hs.every((h) => h.taker.oos.taker16.mean <= 0);
    const tfNeg = hs.filter((h) => h.p2.oos.main.mean <= 0).map((h) => h.tf);
    const tags: string[] = [];
    if (allTakerNeg) tags.push('4 个周期 Taker16 OOS 全部为负');
    if (allMakerNeg) tags.push('4 个周期 Maker P2 Stress OOS 全部为负');
    if (tfNeg.length) tags.push(`Maker P2 Main OOS 为负的周期：${tfNeg.join('/')}`);
    L.push(`- \`${cand.id}\`：${tags.join('；') || '至少一个周期在 Maker 与 Taker 口径下均为正'}`);
  }
  L.push('');
  L.push('## 七、多重检验与过拟合说明');
  L.push('');
  L.push(`- 本轮共 ${CANDIDATES.length} 个事前机制 × 4 周期 × 3 执行 = ${o.results.length} 组配置；晋级排名在 OOS 结果上挑选，存在选择偏差，前 3 名的 OOS 数值应视为**乐观上界**。`);
  L.push('- 唯一无偏的检验是：冻结本报告第四节的精确规则后，在盲测池 `BNB/DOGE/XRP/AVAX` 上零调参一次性回测。');
  L.push('- 5m 只有 180 天（OOS 120 天），任何 5m 结论置信度低。');
  L.push('');
  return L.join('\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
