"""
严格因果、与 work/trade-engine/src/strategy/{chan-trend-c1,chan-pullback-p1,chan-mtf-c4}.ts
逐行数学对齐的 Python 向量化+预过滤信号生成器，以及牛/熊/震荡专精策略信号核。

关键性能优化（100% 比特级无损等价）：
- C1 仅在 Donchian(45) 突破且日线 EMA 顺向的 4h bar 上才执行 600-bar 缠论分析（加速 ~50x）；
- P1 仅在日线非中性 + 非 R5 巨震 + 阳/阴线 + 主动流达标的 4h bar 上才执行 600-bar 缠论分析（加速 ~10x）；
- C4 仅在 4h 结构区通过 + 1h 非 R5 + 主动流达标 + 资金费率通过的 1h bar 上才执行 1h 600-bar 缠论分析（加速 ~20x）。
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Optional

import numpy as np
import pandas as pd

from .chan_core import (
    ChanAnalysisResult,
    Direction3,
    analyze_chan_window,
    causal_daily_ema_direction_from_4h,
    compute_donchian_arrays,
    evaluate_dual_center_position,
)
from .chan_regime import (
    CausalChanRegimeSnapshot,
    compute_causal_indicators,
    evaluate_causal_chan_regime,
    is_causal_r5_shock,
)

CHAN_WINDOW_BARS = 600


def clv_proxy(o: np.ndarray, h: np.ndarray, l: np.ndarray, c: np.ndarray) -> np.ndarray:
    rng = h - l
    return np.where(rng > 1e-12, np.clip((c - l) / rng, 0.0, 1.0), 0.5)


def load_aux_tbr(aux_dir: Path, symbol: str, tf: str, dates: pd.Series) -> Optional[np.ndarray]:
    p = aux_dir / f"{symbol}-{tf}.feather"
    if not p.exists():
        return None
    aux = pd.read_feather(p)[["date", "taker_buy_ratio"]].drop_duplicates("date")
    merged = pd.DataFrame({"date": dates}).merge(aux, on="date", how="left")
    arr = merged["taker_buy_ratio"].to_numpy(dtype=np.float64)
    if np.all(np.isnan(arr)):
        return None
    return arr


@dataclass
class M2SignalTables:
    df_4h: pd.DataFrame  # 含 c1_dir, c1_sl_dist, p1_dir, p1_sl_dist, atr_4h, half_low, half_high, htf_dir, regime4h_v2 等
    df_1h: pd.DataFrame  # 含 c4_dir, c4_sl_dist, atr_1h 等


def compute_m2_signals_for_symbol(
    df_1h: pd.DataFrame,
    df_4h: pd.DataFrame,
    funding_df: Optional[pd.DataFrame] = None,
    tbr_1h: Optional[np.ndarray] = None,
    tbr_4h: Optional[np.ndarray] = None,
    donchian_n: int = 45,
    c1_sl_atr: float = 2.0,
    p1_sl_atr: float = 1.8,
    p1_zone_above: float = 0.6,
    p1_zone_below: float = 0.8,
    p1_tbr_min: float = 0.54,
    c4_sl_atr1h: float = 1.8,
    c4_tbr_min: float = 0.54,
    c4_max_long_funding_bps: float = 3.0,
    c4_min_short_funding_bps: float = -2.0,
    c4_max_shock_4h: float = 2.5,
    compute_c4: bool = True,
) -> M2SignalTables:
    """严格因果计算单币种的 C1 / P1 / C4 全部入场信号与辅助管理列。"""
    d4 = df_4h.sort_values("date").reset_index(drop=True).copy()
    n4 = len(d4)
    t4 = (d4["date"].astype("int64") // 10**9).to_numpy(dtype=np.int64)
    o4 = d4["open"].to_numpy(dtype=np.float64)
    h4 = d4["high"].to_numpy(dtype=np.float64)
    l4 = d4["low"].to_numpy(dtype=np.float64)
    c4_px = d4["close"].to_numpy(dtype=np.float64)
    v4 = d4["volume"].to_numpy(dtype=np.float64)
    tbs4 = clv_proxy(o4, h4, l4, c4_px) if tbr_4h is None else np.where(np.isfinite(tbr_4h), np.clip(tbr_4h, 0.0, 1.0), clv_proxy(o4, h4, l4, c4_px))

    ind4 = compute_causal_indicators(h4, l4, c4_px)
    htf_dir = causal_daily_ema_direction_from_4h(t4, c4_px)
    upper45, lower45, half_low, half_high = compute_donchian_arrays(h4, l4, c4_px, lookback=donchian_n)

    c1_dir = np.zeros(n4, dtype=np.int8)  # 1=long, -1=short
    c1_sl_dist = np.full(n4, np.nan, dtype=np.float64)
    p1_dir = np.zeros(n4, dtype=np.int8)
    p1_sl_dist = np.full(n4, np.nan, dtype=np.float64)

    # Cache 4h chan analysis & regime snapshots for C4 reuse
    chan4_cache: dict[int, tuple[ChanAnalysisResult, CausalChanRegimeSnapshot]] = {}

    def get_chan4(i: int) -> tuple[ChanAnalysisResult, CausalChanRegimeSnapshot]:
        hit = chan4_cache.get(i)
        if hit is not None:
            return hit
        st = max(0, i - CHAN_WINDOW_BARS + 1)
        an = analyze_chan_window(t4[st : i + 1], o4[st : i + 1], h4[st : i + 1], l4[st : i + 1], c4_px[st : i + 1], v4[st : i + 1], tbs4[st : i + 1])
        reg = evaluate_causal_chan_regime(an, ind4, i, htf_dir[i])
        chan4_cache[i] = (an, reg)
        return an, reg

    min_c1 = max(320, donchian_n + 1)
    min_p1 = 260

    for i in range(n4):
        atr4 = ind4.atr14[i]
        if not np.isfinite(atr4) or atr4 <= 0:
            continue
        hd = htf_dir[i]

        # ---- C1 4h Trend Breakout ----
        if i >= min_c1 - 1 and hd != "neutral":
            long_bo = np.isfinite(upper45[i]) and c4_px[i] > upper45[i]
            short_bo = np.isfinite(lower45[i]) and c4_px[i] < lower45[i]
            cand_side: Optional[str] = None
            if long_bo and hd == "long":
                cand_side = "long"
            elif (not long_bo) and short_bo and hd == "short":
                cand_side = "short"
            if cand_side is not None:
                an, _ = get_chan4(i)
                local_i = len(an.bars) - 1
                dc = evaluate_dual_center_position(c4_px[i], an.stroke_centers, an.segment_centers, local_i)
                if cand_side == "long":
                    gate_ok = (
                        dc["price_vs_stroke_center"] == "ABOVE"
                        or dc["price_vs_segment_center"] == "ABOVE"
                        or bool(dc["outside_both_for_long"])
                    )
                    if gate_ok:
                        c1_dir[i] = 1
                        c1_sl_dist[i] = c1_sl_atr * atr4
                else:
                    gate_ok = (
                        dc["price_vs_stroke_center"] == "BELOW"
                        or dc["price_vs_segment_center"] == "BELOW"
                        or bool(dc["outside_both_for_short"])
                    )
                    if gate_ok:
                        c1_dir[i] = -1
                        c1_sl_dist[i] = c1_sl_atr * atr4

        # ---- P1 4h Center Pullback ----
        if i >= min_p1 - 1 and hd != "neutral":
            if ind4.shock_ratio[i] < 3.2 and not is_causal_r5_shock(ind4, i, False):
                if hd == "long" and c4_px[i] > o4[i] and tbs4[i] >= p1_tbr_min:
                    _, reg = get_chan4(i)
                    if reg.regime_v2 != "R5_CLIMAX_SHOCK" and reg.latest_stroke_center is not None:
                        zg = reg.latest_stroke_center.high
                        if (zg - p1_zone_below * atr4) <= l4[i] <= (zg + p1_zone_above * atr4) and c4_px[i] > zg:
                            p1_dir[i] = 1
                            p1_sl_dist[i] = p1_sl_atr * atr4
                elif hd == "short" and c4_px[i] < o4[i] and tbs4[i] <= (1.0 - p1_tbr_min):
                    _, reg = get_chan4(i)
                    if reg.regime_v2 != "R5_CLIMAX_SHOCK" and reg.latest_stroke_center is not None:
                        zd = reg.latest_stroke_center.low
                        if (zd - p1_zone_above * atr4) <= h4[i] <= (zd + p1_zone_below * atr4) and c4_px[i] < zd:
                            p1_dir[i] = -1
                            p1_sl_dist[i] = p1_sl_atr * atr4

    d4["atr_4h"] = ind4.atr14
    d4["adx_4h"] = ind4.adx14
    d4["shock_4h"] = ind4.shock_ratio
    d4["htf_dir"] = htf_dir
    d4["donch_upper"] = upper45
    d4["donch_lower"] = lower45
    d4["donch_half_low"] = half_low
    d4["donch_half_high"] = half_high
    d4["c1_dir"] = c1_dir
    d4["c1_sl_dist"] = c1_sl_dist
    d4["p1_dir"] = p1_dir
    d4["p1_sl_dist"] = p1_sl_dist

    # ---- C4 1d -> 4h -> 1h MTF Interval Nesting ----
    d1 = df_1h.sort_values("date").reset_index(drop=True).copy()
    n1 = len(d1)
    t1 = (d1["date"].astype("int64") // 10**9).to_numpy(dtype=np.int64)
    o1 = d1["open"].to_numpy(dtype=np.float64)
    h1 = d1["high"].to_numpy(dtype=np.float64)
    l1 = d1["low"].to_numpy(dtype=np.float64)
    c1_px = d1["close"].to_numpy(dtype=np.float64)
    v1 = d1["volume"].to_numpy(dtype=np.float64)
    tbs1 = clv_proxy(o1, h1, l1, c1_px) if tbr_1h is None else np.where(np.isfinite(tbr_1h), np.clip(tbr_1h, 0.0, 1.0), clv_proxy(o1, h1, l1, c1_px))

    ind1 = compute_causal_indicators(h1, l1, c1_px)
    c4_dir = np.zeros(n1, dtype=np.int8)
    c4_sl_dist = np.full(n1, np.nan, dtype=np.float64)

    # Funding bps alignment (strictly causal: latest funding <= bar_close)
    f_bps = np.zeros(n1, dtype=np.float64)
    f_mean3_bps = np.zeros(n1, dtype=np.float64)
    if funding_df is not None and not funding_df.empty:
        fdf = funding_df.sort_values("date").reset_index(drop=True)
        ft = (fdf["date"].astype("int64") // 10**9).to_numpy(dtype=np.int64)
        fr = fdf["open"].to_numpy(dtype=np.float64) * 10_000.0  # bps/8h
        fp = 0
        nf = len(ft)
        for i in range(n1):
            bar_close = int(t1[i]) + 3600
            while fp < nf and ft[fp] <= bar_close:
                fp += 1
            if fp > 0:
                f_bps[i] = fr[fp - 1]
                lo_f = max(0, fp - 3)
                f_mean3_bps[i] = float(np.mean(fr[lo_f:fp]))

    if compute_c4 and n4 >= 220 and n1 >= 120:
        # Strict causal pointer: latest 4h bar whose close (t4 + 14400) <= t1 + 3600
        ptr4 = -1
        for i in range(119, n1):
            close_1h = int(t1[i]) + 3600
            while ptr4 + 1 < n4 and int(t4[ptr4 + 1]) + 14400 <= close_1h:
                ptr4 += 1
            if ptr4 < 219:
                continue
            hd = htf_dir[ptr4]
            if hd == "neutral":
                continue
            atr1 = ind1.atr14[i]
            atr4 = ind4.atr14[ptr4]
            if not (np.isfinite(atr1) and atr1 > 0 and np.isfinite(atr4) and atr4 > 0):
                continue

            # Taker flow & funding fast pre-filter (zero loss of parity)
            if hd == "long":
                if tbs1[i] < c4_tbr_min:
                    continue
                if f_bps[i] >= c4_max_long_funding_bps or f_mean3_bps[i] >= c4_max_long_funding_bps:
                    continue
            else:
                if tbs1[i] > (1.0 - c4_tbr_min):
                    continue
                if f_bps[i] <= c4_min_short_funding_bps or f_mean3_bps[i] <= c4_min_short_funding_bps:
                    continue

            # Fourfold shock gate (fast pre-filter)
            if is_causal_r5_shock(ind1, i, False):
                continue
            if is_causal_r5_shock(ind4, ptr4, False):
                continue
            if ind4.shock_ratio[ptr4] >= c4_max_shock_4h:
                continue
            if ptr4 > 0 and is_causal_r5_shock(ind4, ptr4 - 1, False):
                continue

            # 4h Chan structure gate (cached per ptr4)
            _, reg4 = get_chan4(ptr4)
            if reg4.regime_v2 == "R5_CLIMAX_SHOCK" or reg4.latest_stroke_center is None:
                continue
            opp: Direction3 = "short" if hd == "long" else "long"
            struct_ok = (
                (reg4.regime_v2 == "R1_IMPULSE_TREND" and reg4.outside_side == hd)
                or (reg4.regime_v2 == "R4_STRUCTURAL_PULLBACK" and reg4.outside_side == hd)
                or (reg4.stk_leave_side == hd and reg4.outside_side != opp)
            )
            if not struct_ok:
                continue

            ctr4 = reg4.latest_stroke_center
            px1 = c1_px[i]
            if hd == "long":
                in_zone = (ctr4.high - 0.5 * atr4) <= px1 <= (ctr4.high + 1.2 * atr4)
            else:
                in_zone = (ctr4.low - 1.2 * atr4) <= px1 <= (ctr4.low + 0.5 * atr4)
            if not in_zone:
                continue

            # 1h Chan interval nesting trigger (600-bar window)
            st1 = max(0, i - CHAN_WINDOW_BARS + 1)
            an1 = analyze_chan_window(t1[st1 : i + 1], o1[st1 : i + 1], h1[st1 : i + 1], l1[st1 : i + 1], c1_px[st1 : i + 1], v1[st1 : i + 1], tbs1[st1 : i + 1])
            reg1 = evaluate_causal_chan_regime(an1, ind1, i, hd)
            if reg1.regime_v2 == "R5_CLIMAX_SHOCK":
                continue
            local_last = len(an1.bars) - 1
            vis1 = [s for s in an1.strokes if s.confirmed_at <= local_last and s.to_pt.index <= local_last]
            if not vis1:
                continue
            last_s = vis1[-1]
            need_dir = "down" if hd == "long" else "up"
            if last_s.direction == need_dir and (local_last - last_s.confirmed_at) == 0:
                c4_dir[i] = 1 if hd == "long" else -1
                c4_sl_dist[i] = c4_sl_atr1h * atr1

    d1["atr_1h"] = ind1.atr14
    d1["adx_1h"] = ind1.adx14
    d1["shock_1h"] = ind1.shock_ratio
    d1["funding_bps"] = f_bps
    d1["c4_dir"] = c4_dir
    d1["c4_sl_dist"] = c4_sl_dist

    return M2SignalTables(df_4h=d4, df_1h=d1)
