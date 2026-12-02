"""
严格对齐 work/trade-engine/src/strategy/chan-regime.ts 的因果五态缠论市场状态机（R1~R5）。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, Optional

import numpy as np

from .chan_core import (
    Center,
    ChanAnalysisResult,
    Direction3,
    StructureLine,
    detect_stroke_divergence,
    wilder_atr14_np,
)

ChanRegimeStateV2 = Literal[
    "R1_IMPULSE_TREND",
    "R2_SQUEEZE_COMPRESSION",
    "R3_WIDE_CHOP",
    "R4_STRUCTURAL_PULLBACK",
    "R5_CLIMAX_SHOCK",
]


@dataclass(slots=True)
class CausalIndicatorArrays:
    atr14: np.ndarray
    shock_ratio: np.ndarray
    vol_pct252: np.ndarray
    adx14: np.ndarray
    adx_slope3: np.ndarray
    di_dir: list[Direction3]


@dataclass(slots=True)
class CausalChanRegimeSnapshot:
    regime_v2: ChanRegimeStateV2
    shock_ratio: float
    stk_leave_side: Direction3
    outside_side: Direction3
    center_topology: Literal["OUTSIDE_HOLD", "RETESTING_EDGE", "INSIDE_BOX"]
    latest_stroke_center: Optional[Center]


def compute_causal_indicators(
    high: np.ndarray, low: np.ndarray, close: np.ndarray
) -> CausalIndicatorArrays:
    """精确对齐 chan-regime.ts:computeCausalIndicators。"""
    n = len(close)
    atr_arr = wilder_atr14_np(high, low, close)
    tr = np.zeros(n, dtype=np.float64)
    plus_dm = np.zeros(n, dtype=np.float64)
    minus_dm = np.zeros(n, dtype=np.float64)

    if n > 1:
        tr[1:] = np.maximum.reduce([
            high[1:] - low[1:],
            np.abs(high[1:] - close[:-1]),
            np.abs(low[1:] - close[:-1]),
        ])
        up = high[1:] - high[:-1]
        down = low[:-1] - low[1:]
        plus_dm[1:] = np.where((up > down) & (up > 0.0), up, 0.0)
        minus_dm[1:] = np.where((down > up) & (down > 0.0), down, 0.0)

    period = 14
    adx = np.full(n, np.nan, dtype=np.float64)
    plus_di = np.full(n, np.nan, dtype=np.float64)
    minus_di = np.full(n, np.nan, dtype=np.float64)

    if n > period * 2:
        sm_tr = float(np.sum(tr[1 : period + 1]))
        sm_plus = float(np.sum(plus_dm[1 : period + 1]))
        sm_minus = float(np.sum(minus_dm[1 : period + 1]))
        dx = np.full(n, np.nan, dtype=np.float64)
        for i in range(period, n):
            if i > period:
                sm_tr = sm_tr - sm_tr / period + tr[i]
                sm_plus = sm_plus - sm_plus / period + plus_dm[i]
                sm_minus = sm_minus - sm_minus / period + minus_dm[i]
            if sm_tr > 1e-12:
                p_di = (sm_plus / sm_tr) * 100.0
                m_di = (sm_minus / sm_tr) * 100.0
                plus_di[i] = p_di
                minus_di[i] = m_di
                s_di = p_di + m_di
                dx[i] = (abs(p_di - m_di) / s_di) * 100.0 if s_di > 1e-12 else 0.0
        first_adx = period * 2 - 1
        if first_adx < n:
            seg_dx = dx[period : first_adx + 1]
            if np.all(np.isfinite(seg_dx)):
                cur_adx = float(np.mean(seg_dx))
                adx[first_adx] = cur_adx
                for i in range(first_adx + 1, n):
                    if np.isfinite(dx[i]):
                        cur_adx = (cur_adx * (period - 1) + dx[i]) / period
                        adx[i] = cur_adx

    adx_slope3 = np.full(n, np.nan, dtype=np.float64)
    if n > 3:
        adx_slope3[3:] = adx[3:] - adx[:-3]

    # shockRatio uses prevAtr = atr[i-1] (fallback to atr[i])
    prev_atr = np.empty(n, dtype=np.float64)
    prev_atr[0] = atr_arr[0]
    if n > 1:
        prev_atr[1:] = np.where(np.isfinite(atr_arr[:-1]), atr_arr[:-1], atr_arr[1:])
    shock_ratio = np.where(np.isfinite(prev_atr) & (prev_atr > 1e-12), tr / prev_atr, 0.0)

    atr_pct = np.where(np.isfinite(atr_arr) & (close > 0), (atr_arr / close) * 100.0, np.nan)
    vol_pct252 = np.full(n, np.nan, dtype=np.float64)
    for i in range(251, n):
        cur = atr_pct[i]
        if not np.isfinite(cur):
            continue
        win = atr_pct[i - 251 : i + 1]
        valid_mask = np.isfinite(win)
        vcnt = int(np.sum(valid_mask))
        if vcnt >= 60:
            le = int(np.sum(win[valid_mask] <= cur))
            vol_pct252[i] = (le / vcnt) * 100.0

    di_dir: list[Direction3] = ["neutral"] * n
    for i in range(n):
        p = plus_di[i]
        m = minus_di[i]
        if np.isfinite(p) and np.isfinite(m):
            if p > m:
                di_dir[i] = "long"
            elif m > p:
                di_dir[i] = "short"

    return CausalIndicatorArrays(atr_arr, shock_ratio, vol_pct252, adx, adx_slope3, di_dir)


def is_causal_r5_shock(
    ind: CausalIndicatorArrays, idx: int, has_active_exhaustion: bool = False
) -> bool:
    if idx < 0 or idx >= len(ind.shock_ratio):
        return False
    sr = float(ind.shock_ratio[idx])
    vp = float(ind.vol_pct252[idx]) if np.isfinite(ind.vol_pct252[idx]) else 50.0
    slp = float(ind.adx_slope3[idx]) if np.isfinite(ind.adx_slope3[idx]) else 0.0
    return sr >= 3.2 or (vp >= 96.0 and (slp < -1.5 or has_active_exhaustion))


def _opp3(d: Direction3) -> Direction3:
    if d == "long":
        return "short"
    if d == "short":
        return "long"
    return "neutral"


def evaluate_causal_chan_regime(
    analysis: ChanAnalysisResult,
    ind: CausalIndicatorArrays,
    global_idx: int,
    higher_bias: Direction3,
) -> CausalChanRegimeSnapshot:
    """精确对齐 chan-regime.ts:evaluateCausalChanRegime。"""
    local_index = len(analysis.bars) - 1
    close = analysis.bars[local_index].close if local_index >= 0 else 0.0
    atr14 = float(ind.atr14[global_idx]) if np.isfinite(ind.atr14[global_idx]) else 0.0
    sr = float(ind.shock_ratio[global_idx])

    stroke_center: Optional[Center] = None
    for c in reversed(analysis.stroke_centers):
        if c.high > c.low:
            stroke_center = c
            break
    seg_center = analysis.segment_centers[-1] if analysis.segment_centers else None
    working_center = stroke_center if stroke_center is not None else seg_center

    div = detect_stroke_divergence(analysis, local_index)
    has_exhaustion = (div is not None) and ((local_index - div.confirmed_at) <= 2)

    visible = [s for s in analysis.strokes if s.confirmed_at <= local_index and s.to_pt.index <= local_index]
    dev_stroke: Optional[StructureLine] = visible[-1] if visible else None

    stk_leave_side: Direction3 = "neutral"
    is_first_retest = False
    retest_worst_close: Optional[float] = None

    if stroke_center is not None:
        leave_i = -1
        for i, s in enumerate(visible):
            if s.from_pt.index < stroke_center.formation_end_index or s.confirmed_at > local_index:
                continue
            is_long_leave = (
                s.direction == "up"
                and s.from_pt.price <= stroke_center.high
                and s.to_pt.price >= stroke_center.high + 0.5 * max(atr14, 0.0)
            )
            is_short_leave = (
                s.direction == "down"
                and s.from_pt.price >= stroke_center.low
                and s.to_pt.price <= stroke_center.low - 0.5 * max(atr14, 0.0)
            )
            if is_long_leave or is_short_leave:
                leave_i = i
        if leave_i >= 0:
            leave = visible[leave_i]
            stk_leave_side = "long" if leave.direction == "up" else "short"
            if leave_i + 1 < len(visible):
                retest = visible[leave_i + 1]
                is_first_retest = (
                    dev_stroke is not None
                    and retest.from_pt.index == dev_stroke.from_pt.index
                    and retest.to_pt.index == dev_stroke.to_pt.index
                )
                r_start = max(0, retest.from_pt.index)
                r_end = local_index if is_first_retest else min(retest.to_pt.index, local_index)
                idx_map = {b.index: b.close for b in analysis.bars}
                vals = [idx_map[bi] for bi in range(r_start, r_end + 1) if bi in idx_map]
                if vals:
                    retest_worst_close = min(vals) if stk_leave_side == "long" else max(vals)

    # latest confirmed stroke & segment direction
    latest_stroke_dir: Direction3 = "neutral"
    for s in reversed(analysis.strokes):
        if s.confirmed and s.confirmed_at <= local_index:
            latest_stroke_dir = "long" if s.direction == "up" else "short"
            break
    latest_seg_dir: Direction3 = "neutral"
    for s in reversed(analysis.segments):
        if s.confirmed and s.confirmed_at <= local_index:
            latest_seg_dir = "long" if s.direction == "up" else "short"
            break

    def in_ctr(ctr: Optional[Center], val: float) -> bool:
        return ctr is not None and ctr.low <= val <= ctr.high

    center_topology: Literal["OUTSIDE_HOLD", "RETESTING_EDGE", "INSIDE_BOX"] = "INSIDE_BOX"
    outside_side: Direction3 = "neutral"

    if working_center is not None:
        mid = (working_center.low + working_center.high) / 2.0
        edge_tol = 0.35 * max(0.0, atr14)
        out_band = 0.6 * max(0.0, atr14)
        retest_hit = False
        if stk_leave_side != "neutral" and is_first_retest and retest_worst_close is not None:
            if (
                stk_leave_side == "long"
                and (working_center.high - edge_tol) <= close <= (working_center.high + out_band)
                and retest_worst_close >= mid
            ):
                center_topology = "RETESTING_EDGE"
                outside_side = "long"
                retest_hit = True
            elif (
                stk_leave_side == "short"
                and (working_center.low - out_band) <= close <= (working_center.low + edge_tol)
                and retest_worst_close <= mid
            ):
                center_topology = "RETESTING_EDGE"
                outside_side = "short"
                retest_hit = True
        if not retest_hit:
            if in_ctr(stroke_center, close) or in_ctr(seg_center, close) or in_ctr(working_center, close):
                center_topology = "INSIDE_BOX"
                outside_side = "neutral"
            else:
                outside_side = "long" if close > working_center.high else ("short" if close < working_center.low else "neutral")
                if outside_side != "neutral" and (latest_stroke_dir == outside_side or latest_seg_dir == outside_side):
                    center_topology = "OUTSIDE_HOLD"
                else:
                    center_topology = "INSIDE_BOX"

    adx_val = float(ind.adx14[global_idx]) if np.isfinite(ind.adx14[global_idx]) else 18.0
    slope_val = float(ind.adx_slope3[global_idx]) if np.isfinite(ind.adx_slope3[global_idx]) else 0.0
    vol_pct = float(ind.vol_pct252[global_idx]) if np.isfinite(ind.vol_pct252[global_idx]) else 50.0
    di_dir = ind.di_dir[global_idx]
    cw_atr = (working_center.high - working_center.low) / atr14 if (working_center is not None and atr14 > 0) else 999.0

    if is_causal_r5_shock(ind, global_idx, has_exhaustion):
        regime_v2: ChanRegimeStateV2 = "R5_CLIMAX_SHOCK"
    elif center_topology == "RETESTING_EDGE" and outside_side != "neutral" and (higher_bias == outside_side or higher_bias == "neutral"):
        regime_v2 = "R4_STRUCTURAL_PULLBACK"
    elif (
        center_topology == "OUTSIDE_HOLD"
        and outside_side != "neutral"
        and di_dir == outside_side
        and higher_bias != _opp3(outside_side)
        and (adx_val >= 24.0 or (adx_val >= 19.0 and slope_val >= 1.5))
        and not has_exhaustion
    ):
        regime_v2 = "R1_IMPULSE_TREND"
    elif center_topology == "INSIDE_BOX" and adx_val < 22.0 and (vol_pct <= 30.0 or cw_atr < 2.2):
        regime_v2 = "R2_SQUEEZE_COMPRESSION"
    else:
        regime_v2 = "R3_WIDE_CHOP"

    return CausalChanRegimeSnapshot(
        regime_v2=regime_v2,
        shock_ratio=sr,
        stk_leave_side=stk_leave_side,
        outside_side=outside_side,
        center_topology=center_topology,
        latest_stroke_center=stroke_center,
    )
