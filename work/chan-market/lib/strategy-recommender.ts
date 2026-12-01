/**
 * 客户端币种性格分型与实时策略推荐器（纯函数，无副作用）。
 *
 * 与后端 trade-engine/src/strategy/archetype.ts 共享完全一致的 24 币实证分型矩阵：
 *   - 任意币种加载 K 线即可实时识别 A/B/C/D 分型 + 当前 4 灯场景，
 *     给出「当前最推荐策略 + 严禁策略警示 + 实时操作提示」。
 */
import type { evaluateChanFourLights } from './chan-divergence.ts';
import type { Candle } from './market-types.ts';

export type ChanFourLights = ReturnType<typeof evaluateChanFourLights>;

export type CoinArchetypeCode =
  | 'A_MAJOR_TREND'
  | 'B_TREND_ALT'
  | 'C_HIGHVOL_BETA'
  | 'D_MEAN_REVERT';

export type MultiStrategyCode =
  | 'chan_trend_c1_4h'
  | 'chan_pullback_p1_4h'
  | 'chan_mtf_c4_1h'
  | 'impulse_f1_1h';

export const EMPIRICAL_SYMBOL_ARCHETYPES: Record<string, CoinArchetypeCode> = {
  BTCUSDT: 'A_MAJOR_TREND',
  ETHUSDT: 'A_MAJOR_TREND',
  XRPUSDT: 'A_MAJOR_TREND',
  BCHUSDT: 'A_MAJOR_TREND',
  ETCUSDT: 'A_MAJOR_TREND',
  SOLUSDT: 'B_TREND_ALT',
  DOGEUSDT: 'B_TREND_ALT',
  AVAXUSDT: 'B_TREND_ALT',
  ADAUSDT: 'B_TREND_ALT',
  LINKUSDT: 'B_TREND_ALT',
  DOTUSDT: 'B_TREND_ALT',
  UNIUSDT: 'B_TREND_ALT',
  AAVEUSDT: 'B_TREND_ALT',
  ARBUSDT: 'B_TREND_ALT',
  NEARUSDT: 'C_HIGHVOL_BETA',
  SUIUSDT: 'C_HIGHVOL_BETA',
  APTUSDT: 'C_HIGHVOL_BETA',
  OPUSDT: 'C_HIGHVOL_BETA',
  '1000PEPEUSDT': 'C_HIGHVOL_BETA',
  BNBUSDT: 'D_MEAN_REVERT',
  LTCUSDT: 'D_MEAN_REVERT',
  TRXUSDT: 'D_MEAN_REVERT',
  ATOMUSDT: 'D_MEAN_REVERT',
  '1000SHIBUSDT': 'D_MEAN_REVERT',
};

export interface LiveStrategyRecommendation {
  symbol: string;
  archetype: CoinArchetypeCode;
  archetypeShortZh: string;
  archetypeShortEn: string;
  recommended: MultiStrategyCode[];
  banned: MultiStrategyCode[];
  primaryNow: MultiStrategyCode | null;
  liveAdviceZh: string;
  liveAdviceEn: string;
  tone: 'long' | 'short' | 'warn' | 'neutral';
}

export function strategyShortCode(id: string | null | undefined): string {
  switch (id) {
    case 'chan_trend_c1_4h':
      return 'C1';
    case 'chan_pullback_p1_4h':
      return 'P1';
    case 'chan_mtf_c4_1h':
      return 'C4';
    case 'impulse_f1_1h':
      return 'F1';
    default:
      return id ?? '—';
  }
}

export function strategyBadgeZh(id: string | null | undefined): string {
  switch (id) {
    case 'chan_trend_c1_4h':
      return 'C1 4h突破';
    case 'chan_pullback_p1_4h':
      return 'P1 4h回踩';
    case 'chan_mtf_c4_1h':
      return 'C4 1h区间套';
    case 'impulse_f1_1h':
      return 'F1 1h脉冲(轻)';
    default:
      return id ?? '—';
  }
}

export function strategyBadgeEn(id: string | null | undefined): string {
  switch (id) {
    case 'chan_trend_c1_4h':
      return 'C1 4h Break';
    case 'chan_pullback_p1_4h':
      return 'P1 4h Pullback';
    case 'chan_mtf_c4_1h':
      return 'C4 1h Nest';
    case 'impulse_f1_1h':
      return 'F1 1h Impulse';
    default:
      return id ?? '—';
  }
}

function estimateArchetypeFromCandles(symbol: string, candles: readonly Candle[]): CoinArchetypeCode {
  const norm = symbol.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (EMPIRICAL_SYMBOL_ARCHETYPES[norm]) return EMPIRICAL_SYMBOL_ARCHETYPES[norm]!;
  if (candles.length < 40) return 'B_TREND_ALT';

  const rets: number[] = [];
  const ranges: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const prev = candles[i - 1]!.close;
    const cur = candles[i]!;
    if (prev > 0 && cur.close > 0) {
      rets.push(Math.log(cur.close / prev));
      ranges.push(((cur.high - cur.low) / cur.close) * 100);
    }
  }
  const sortedRange = [...ranges].sort((a, b) => a - b);
  const medRange = sortedRange[Math.floor(sortedRange.length / 2)] ?? 2.0;

  // Variance ratio q=12
  let vr12 = 1.0;
  if (rets.length >= 60) {
    const m1 = rets.reduce((a, b) => a + b, 0) / rets.length;
    const v1 = rets.reduce((a, r) => a + (r - m1) ** 2, 0) / Math.max(1, rets.length - 1);
    if (v1 > 1e-12) {
      const qRets: number[] = [];
      let acc = 0;
      for (let i = 0; i < rets.length; i++) {
        acc += rets[i]!;
        if (i >= 12) acc -= rets[i - 12]!;
        if (i >= 11) qRets.push(acc);
      }
      const mq = qRets.reduce((a, b) => a + b, 0) / qRets.length;
      const vq = qRets.reduce((a, r) => a + (r - mq) ** 2, 0) / Math.max(1, qRets.length - 1);
      vr12 = vq / (12 * v1);
    }
  }

  if (vr12 < 0.935) return 'D_MEAN_REVERT';
  if (medRange >= 2.95) return 'C_HIGHVOL_BETA';
  if (medRange <= 2.2) return 'A_MAJOR_TREND';
  return 'B_TREND_ALT';
}

export function recommendStrategiesForChart(input: {
  symbol: string;
  candles: readonly Candle[];
  lights: ChanFourLights | null;
}): LiveStrategyRecommendation {
  const archetype = estimateArchetypeFromCandles(input.symbol, input.candles);
  let archetypeShortZh: string;
  let archetypeShortEn: string;
  let recommended: MultiStrategyCode[];
  let banned: MultiStrategyCode[];

  switch (archetype) {
    case 'A_MAJOR_TREND':
      archetypeShortZh = 'A类·大盘趋势';
      archetypeShortEn = 'A·Major';
      recommended = ['chan_pullback_p1_4h', 'chan_trend_c1_4h', 'chan_mtf_c4_1h'];
      banned = ['impulse_f1_1h'];
      break;
    case 'B_TREND_ALT':
      archetypeShortZh = 'B类·趋势山寨';
      archetypeShortEn = 'B·Trend Alt';
      recommended = ['chan_trend_c1_4h', 'chan_pullback_p1_4h', 'impulse_f1_1h'];
      banned = [];
      break;
    case 'C_HIGHVOL_BETA':
      archetypeShortZh = 'C类·高波Beta';
      archetypeShortEn = 'C·High-Beta';
      recommended = ['chan_mtf_c4_1h', 'chan_trend_c1_4h', 'impulse_f1_1h'];
      banned = ['chan_pullback_p1_4h'];
      break;
    case 'D_MEAN_REVERT':
      archetypeShortZh = 'D类·均值回归';
      archetypeShortEn = 'D·Mean-Rev';
      recommended = ['chan_pullback_p1_4h'];
      banned = ['chan_trend_c1_4h', 'chan_mtf_c4_1h', 'impulse_f1_1h'];
      break;
  }

  const lights = input.lights;
  let primaryNow: MultiStrategyCode | null = recommended[0] ?? null;
  let liveAdviceZh = `首选 ${strategyBadgeZh(primaryNow)}`;
  let liveAdviceEn = `Prefer ${strategyBadgeEn(primaryNow)}`;
  let tone: LiveStrategyRecommendation['tone'] = 'neutral';

  if (archetype === 'D_MEAN_REVERT') {
    primaryNow = 'chan_pullback_p1_4h';
    if (lights?.isJunkTime) {
      liveAdviceZh = '箱体震荡中 · 仅等待 P1 顺势中枢回踩（严禁追突破/脉冲）';
      liveAdviceEn = 'Range chop · wait for P1 pullback only (ban C1/F1)';
      tone = 'warn';
    } else {
      liveAdviceZh = '仅运行 P1 4h回踩（5/5正）· 禁 C1/C4/F1';
      liveAdviceEn = 'Run P1 Pullback only (5/5) · ban C1/C4/F1';
      tone = lights?.dailyDirection === 'long' ? 'long' : lights?.dailyDirection === 'short' ? 'short' : 'neutral';
    }
  } else if (lights?.isJunkTime) {
    if (archetype === 'B_TREND_ALT' || archetype === 'C_HIGHVOL_BETA') {
      primaryNow = 'impulse_f1_1h';
      liveAdviceZh = '4h中枢箱体内 · 4h趋势休眠，仅 F1 轻仓捕捉1h脉冲';
      liveAdviceEn = 'Inside 4h box · wait on 4h, allow micro F1 1h impulse';
      tone = 'warn';
    } else {
      primaryNow = 'chan_pullback_p1_4h';
      liveAdviceZh = '中枢内震荡 · 耐心等待离开段回踩 (P1) 或突破 (C1)';
      liveAdviceEn = 'Inside center · wait for P1 pullback or C1 breakout';
      tone = 'warn';
    }
  } else if (lights && (lights.donchian.longBreakout || lights.donchian.shortBreakout)) {
    primaryNow = 'chan_trend_c1_4h';
    tone = lights.donchian.longBreakout ? 'long' : 'short';
    liveAdviceZh = `正在突破通道 · 优先 C1 趋势突破${recommended.includes('chan_mtf_c4_1h') ? ' + C4 区间套' : ''}`;
    liveAdviceEn = `Channel breakout · prioritize C1${recommended.includes('chan_mtf_c4_1h') ? ' + C4' : ''}`;
  } else if (lights && (lights.dualCenter.outsideBothForLong || lights.dualCenter.outsideBothForShort)) {
    primaryNow = archetype === 'C_HIGHVOL_BETA' ? 'chan_mtf_c4_1h' : 'chan_pullback_p1_4h';
    tone = lights.dualCenter.outsideBothForLong ? 'long' : 'short';
    liveAdviceZh =
      archetype === 'C_HIGHVOL_BETA'
        ? '双中枢外趋势区 · 首选 C4 区间套控损 + C1'
        : '双中枢外趋势区 · 首选 P1 回踩狙击 + C1 突破';
    liveAdviceEn =
      archetype === 'C_HIGHVOL_BETA'
        ? 'Outside centers · prioritize C4 sniper + C1'
        : 'Outside centers · prioritize P1 pullback + C1';
  }

  return {
    symbol: input.symbol,
    archetype,
    archetypeShortZh,
    archetypeShortEn,
    recommended,
    banned,
    primaryNow,
    liveAdviceZh,
    liveAdviceEn,
    tone,
  };
}
