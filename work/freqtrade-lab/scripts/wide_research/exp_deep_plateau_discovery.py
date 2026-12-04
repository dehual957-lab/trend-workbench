"""
深度高原检验与三大宽池机制实证（基于已清洗 321,528 根僵尸线的洁净 359 币面板）。

严格纪律：
- 仅在 DEV (2023-01~2025-11) 评估高原稳健性与机制优劣；
- BLIND_1Y (2025-12~2026-11) 同步输出以便透明存档，但不用于事后挑参；
- 覆盖：
  Part A: Leg 1 动态龙头趋势池（Top 30 / 40 / 50 / 60, 日成交额 >= $20M/$30M）vs 静态基线；
  Part B: Leg 2 横截面动量高原（14d/20d/30d/45d/60d/90d/多周期集成 × 48h/72h/120h/168h × 0/15/20 bps）；
  Part C: Leg 2B 全市场宽分散时序趋势（TSMOM: 动态 Top 80/120 币 × 波动率倒数小仓位 × 趋势共振 × 波动率目标 12%~15%）。
"""

from __future__ import annotations

import json
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

THIS_DIR = Path(__file__).resolve().parent
if str(THIS_DIR) not in sys.path:
    sys.path.insert(0, str(THIS_DIR))

from exp_leg1_dynamic_trend import load_panels, run_trend_sim
from exp_leg2_xs_rotation_v2 import BalPos, load_clean_xs_data, run_balanced_xs, zscore_cs
from metrics import DEV_END, DEV_START, TradeRecord, evaluate_full_and_split

LAB_ROOT = THIS_DIR.parent.parent
PANEL_DIR = LAB_ROOT / "user_data" / "data" / "binance_wide" / "panels"
OUT_DIR = LAB_ROOT / "user_data" / "experiments" / "wide_research"


def extend_xs_mom_features(xs: dict[str, Any]) -> dict[str, Any]:
    close_df = pd.DataFrame(xs["close"], index=xs["grid"], columns=xs["symbols"])
    ret_1b = close_df.pct_change(1, fill_method=None)
    vol_30d = ret_1b.rolling(180, min_periods=60).std()
    log_c = np.log(close_df.replace(0, np.nan))
    for days in [15, 20, 30, 45, 60, 90]:
        bars = days * 6
        xs[f"mom_{days}d"] = ((log_c - log_c.shift(bars)) / (vol_30d * np.sqrt(float(bars)) + 1e-9)).to_numpy(np.float64)
    return xs


def run_xs_mom_custom(
    xs: dict[str, Any],
    *,
    name: str,
    score_m: np.ndarray,
    top_n: int = 120,
    min_daily_vol: float = 10e6,
    exclude_top_vol_pct: float = 0.10,
    k_per_side: int = 10,
    buffer_rank: int = 28,
    rebal_every_bars: int = 12,
    max_gross_exposure: float = 0.80,
    target_ann_vol: float = 0.12,
    rebal_drift_band: float = 0.20,
    stop_loss_pct: float = 0.25,
    cost_bps: float = 15.0,
    initial_equity: float = 10000.0,
) -> tuple[pd.Series, list[TradeRecord], dict[str, Any]]:
    """复用严格防漂移再平衡内核，接受自定义因子矩阵。"""
    grid = xs["grid"]
    symbols = xs["symbols"]
    n_t, n_s = xs["close"].shape
    o_m, h_m, l_m, c_m = xs["open"], xs["high"], xs["low"], xs["close"]
    fr_m, qv30_m, rank_m, last_m = xs["funding"], xs["qv_30d"], xs["vol_rank"], xs["is_last"]
    vol7_m, vol14_m = xs["vol_7d"], xs["vol_14d"]

    base_elig = (rank_m <= top_n) & (qv30_m >= min_daily_vol) & (~last_m) & np.isfinite(c_m) & np.isfinite(vol14_m)
    if exclude_top_vol_pct > 0:
        v_masked = np.where(base_elig, vol7_m, np.nan)
        with np.errstate(all="ignore"):
            q_hi = np.nanquantile(v_masked, 1.0 - exclude_top_vol_pct, axis=1, keepdims=True)
        elig_mask = base_elig & (vol7_m <= q_hi)
    else:
        elig_mask = base_elig

    cost_rate = cost_bps / 10000.0
    delist_penalty = 100.0 / 10000.0
    start_idx = int(grid.searchsorted(pd.Timestamp("2023-01-01 00:00:00+00:00")))

    cash = initial_equity
    positions: dict[int, BalPos] = {}
    trades: list[TradeRecord] = []
    eq_arr = np.full(n_t, np.nan, dtype=np.float64)
    pending_target: dict[int, tuple[int, float]] | None = None
    bar_rets: list[float] = []
    prev_eq = initial_equity

    for t in range(start_idx, n_t):
        ts = grid[t]
        if pending_target is not None:
            for j in list(positions.keys()):
                pos = positions[j]
                tgt = pending_target.get(j)
                if tgt is None or tgt[0] != pos.side:
                    ex_px = o_m[t, j] if np.isfinite(o_m[t, j]) else pos.avg_entry_price
                    gross = pos.side * (ex_px - pos.avg_entry_price) * pos.qty
                    fee_exit = abs(pos.qty * ex_px) * cost_rate
                    cash += gross - fee_exit
                    net = gross + pos.realized_trim_pnl - pos.fee_acc - fee_exit + pos.funding_acc
                    trades.append(
                        TradeRecord(
                            symbol=pos.symbol, leg=name, side=pos.side,
                            entry_time=pos.entry_time, exit_time=ts,
                            entry_price=pos.avg_entry_price, exit_price=ex_px,
                            notional_usd=abs(pos.qty * pos.avg_entry_price),
                            gross_pnl_usd=gross + pos.realized_trim_pnl,
                            fee_usd=pos.fee_acc + fee_exit, funding_usd=pos.funding_acc,
                            net_pnl_usd=net, exit_reason="REBAL",
                        )
                    )
                    del positions[j]

            open_unreal = sum(
                p.side * ((o_m[t, j] if np.isfinite(o_m[t, j]) else p.avg_entry_price) - p.avg_entry_price) * p.qty
                for j, p in positions.items()
            )
            cur_eq = max(cash + open_unreal, initial_equity * 0.1)
            eff_gross = max_gross_exposure
            if target_ann_vol > 0 and len(bar_rets) >= 60:
                rv = float(np.std(bar_rets[-120:])) * np.sqrt(6.0 * 365.0)
                if rv > 1e-6:
                    eff_gross = max_gross_exposure * float(np.clip(target_ann_vol / rv, 0.25, 1.0))
            side_budget = cur_eq * (eff_gross * 0.5)

            for j, (side, w) in pending_target.items():
                px = o_m[t, j]
                if not np.isfinite(px) or px <= 0 or last_m[t, j]:
                    continue
                tgt_notional = side_budget * w
                if tgt_notional < 1.0:
                    continue
                tgt_qty = tgt_notional / px
                if j not in positions:
                    fee = tgt_notional * cost_rate
                    cash -= fee
                    positions[j] = BalPos(j, symbols[j], side, ts, px, tgt_qty, fee_acc=fee)
                else:
                    pos = positions[j]
                    cur_not = pos.qty * px
                    if abs(cur_not - tgt_notional) / max(tgt_notional, 1.0) >= rebal_drift_band:
                        dq = tgt_qty - pos.qty
                        fee = abs(dq * px) * cost_rate
                        cash -= fee
                        pos.fee_acc += fee
                        if dq > 0:
                            pos.avg_entry_price = (pos.avg_entry_price * pos.qty + px * dq) / tgt_qty
                            pos.qty = tgt_qty
                        else:
                            part = pos.side * (px - pos.avg_entry_price) * (-dq)
                            cash += part
                            pos.realized_trim_pnl += part
                            pos.qty = tgt_qty
            pending_target = None

        to_close: list[tuple[int, float, str, float]] = []
        for j, pos in positions.items():
            o_px, h_px, l_px, c_px = o_m[t, j], h_m[t, j], l_m[t, j], c_m[t, j]
            if not np.isfinite(c_px):
                continue
            fr = fr_m[t, j]
            if fr != 0.0:
                cur_not = abs(pos.qty * o_px) if np.isfinite(o_px) else abs(pos.qty * pos.avg_entry_price)
                f_pnl = -pos.side * fr * cur_not
                cash += f_pnl
                pos.funding_acc += f_pnl
            stop_px = pos.avg_entry_price * (1.0 - stop_loss_pct) if pos.side == 1 else pos.avg_entry_price * (1.0 + stop_loss_pct)
            hit = (l_px <= stop_px) if pos.side == 1 else (h_px >= stop_px)
            if hit:
                ex_px = (min(o_px, stop_px) if pos.side == 1 else max(o_px, stop_px)) if np.isfinite(o_px) else stop_px
                to_close.append((j, ex_px, "CAT_STOP", cost_rate))
            elif last_m[t, j]:
                to_close.append((j, c_px, "DELIST", cost_rate + delist_penalty))

        for j, ex_px, reason, ex_cost in to_close:
            pos = positions.pop(j)
            gross = pos.side * (ex_px - pos.avg_entry_price) * pos.qty
            fee_exit = abs(pos.qty * ex_px) * ex_cost
            cash += gross - fee_exit
            net = gross + pos.realized_trim_pnl - pos.fee_acc - fee_exit + pos.funding_acc
            trades.append(
                TradeRecord(
                    symbol=pos.symbol, leg=name, side=pos.side,
                    entry_time=pos.entry_time, exit_time=ts,
                    entry_price=pos.avg_entry_price, exit_price=ex_px,
                    notional_usd=abs(pos.qty * pos.avg_entry_price),
                    gross_pnl_usd=gross + pos.realized_trim_pnl,
                    fee_usd=pos.fee_acc + fee_exit, funding_usd=pos.funding_acc,
                    net_pnl_usd=net, exit_reason=reason,
                )
            )

        unreal = sum(
            p.side * ((c_m[t, j] if np.isfinite(c_m[t, j]) else p.avg_entry_price) - p.avg_entry_price) * p.qty
            for j, p in positions.items()
        )
        eq_now = cash + unreal
        eq_arr[t] = eq_now
        if prev_eq > 0:
            bar_rets.append(eq_now / prev_eq - 1.0)
        prev_eq = eq_now

        if t + 1 >= n_t:
            continue
        if (t - start_idx) % rebal_every_bars == 0:
            sc = score_m[t]
            valid = np.flatnonzero(elig_mask[t] & np.isfinite(sc))
            if len(valid) < k_per_side * 2 + 6:
                continue
            order = valid[np.argsort(-sc[valid])]
            nv = len(order)
            lr = {int(si): rk + 1 for rk, si in enumerate(order)}
            sr = {int(si): nv - rk for rk, si in enumerate(order)}

            kept_l = sorted([j for j, p in positions.items() if p.side == 1 and lr.get(j, 9999) <= buffer_rank], key=lambda j: lr[j])
            tgt_l = kept_l[:k_per_side]
            for si in order:
                if len(tgt_l) >= k_per_side:
                    break
                si_i = int(si)
                if si_i not in tgt_l:
                    tgt_l.append(si_i)

            kept_s = sorted([j for j, p in positions.items() if p.side == -1 and sr.get(j, 9999) <= buffer_rank and j not in tgt_l], key=lambda j: sr[j])
            tgt_s = kept_s[:k_per_side]
            for si in order[::-1]:
                if len(tgt_s) >= k_per_side:
                    break
                si_i = int(si)
                if si_i not in tgt_s and si_i not in tgt_l:
                    tgt_s.append(si_i)

            def ivw(idxs: list[int]) -> dict[int, float]:
                raw = [1.0 / max(float(vol14_m[t, j]), 0.008) if np.isfinite(vol14_m[t, j]) else 1.0 / 0.03 for j in idxs]
                s = sum(raw)
                return {j: r / s for j, r in zip(idxs, raw)}

            tgt: dict[int, tuple[int, float]] = {}
            for j, w in ivw(tgt_l).items():
                tgt[j] = (1, w)
            for j, w in ivw(tgt_s).items():
                tgt[j] = (-1, w)
            pending_target = tgt

    eq_s = pd.Series(eq_arr, index=grid, name=name)
    met = evaluate_full_and_split(eq_s, trades, initial_equity=initial_equity)
    return eq_s, trades, met


def run_wide_tsmom(
    xs: dict[str, Any],
    *,
    name: str,
    top_n: int = 120,
    min_daily_vol: float = 10e6,
    lookbacks_days: tuple[int, ...] = (7, 14, 30),
    rebal_every_bars: int = 6,  # 24h
    max_positions: int = 24,
    entry_thresh: float = 0.6,  # min trend strength (z-score / t-stat)
    exit_thresh: float = 0.1,   # hysteresis exit threshold to reduce churn
    max_gross: float = 1.0,
    max_net: float = 0.50,      # cap directional beta exposure!
    target_ann_vol: float = 0.15,
    cost_bps: float = 15.0,
    initial_equity: float = 10000.0,
) -> tuple[pd.Series, list[TradeRecord], dict[str, Any]]:
    """
    宽币池风险平价时序趋势引擎（Wide-Universe Risk-Parity TSMOM）：
    - 在动态 Top N 币池中，对每个币计算多周期风险调整时序趋势强度（纯自身时间序列，不强制买垃圾币或空强币）；
    - 使用带回滞的入场/出场阈值（> entry_thresh 开仓，回落 < exit_thresh 才平仓），极大压低换手且避免单币紧硬止损被插针打掉；
    - 限制最大净方向敞口（max_net <= 0.50）+ 组合波动率目标控仓（Vol-Targeting）+ 单币 25% 黑天鹅兜底止损。
    """
    grid = xs["grid"]
    symbols = xs["symbols"]
    n_t, n_s = xs["close"].shape
    o_m, h_m, l_m, c_m = xs["open"], xs["high"], xs["low"], xs["close"]
    fr_m, qv30_m, rank_m, last_m = xs["funding"], xs["qv_30d"], xs["vol_rank"], xs["is_last"]
    vol14_m = xs["vol_14d"]

    # Compute time-series trend t-stat (strictly backward-looking)
    close_df = pd.DataFrame(c_m, index=grid, columns=symbols)
    log_c = np.log(close_df.replace(0, np.nan))
    ret_1b = close_df.pct_change(1, fill_method=None)
    vol_b = ret_1b.rolling(84, min_periods=42).std()
    ts_sig = np.zeros((n_t, n_s), dtype=np.float64)
    for d in lookbacks_days:
        b = d * 6
        tstat = (log_c - log_c.shift(b)) / (vol_b * np.sqrt(float(b)) + 1e-9)
        ts_sig += np.clip(tstat.to_numpy(np.float64), -3.0, 3.0) / len(lookbacks_days)

    elig_mask = (rank_m <= top_n) & (qv30_m >= min_daily_vol) & (~last_m) & np.isfinite(c_m) & np.isfinite(vol14_m)
    cost_rate = cost_bps / 10000.0
    delist_penalty = 100.0 / 10000.0
    start_idx = int(grid.searchsorted(pd.Timestamp("2023-01-01 00:00:00+00:00")))

    cash = initial_equity
    positions: dict[int, BalPos] = {}
    trades: list[TradeRecord] = []
    eq_arr = np.full(n_t, np.nan, dtype=np.float64)
    pending_target: dict[int, tuple[int, float]] | None = None
    bar_rets: list[float] = []
    prev_eq = initial_equity

    for t in range(start_idx, n_t):
        ts = grid[t]
        if pending_target is not None:
            for j in list(positions.keys()):
                pos = positions[j]
                tgt = pending_target.get(j)
                if tgt is None or tgt[0] != pos.side:
                    ex_px = o_m[t, j] if np.isfinite(o_m[t, j]) else pos.avg_entry_price
                    gross = pos.side * (ex_px - pos.avg_entry_price) * pos.qty
                    fee_exit = abs(pos.qty * ex_px) * cost_rate
                    cash += gross - fee_exit
                    net = gross + pos.realized_trim_pnl - pos.fee_acc - fee_exit + pos.funding_acc
                    trades.append(
                        TradeRecord(
                            symbol=pos.symbol, leg=name, side=pos.side,
                            entry_time=pos.entry_time, exit_time=ts,
                            entry_price=pos.avg_entry_price, exit_price=ex_px,
                            notional_usd=abs(pos.qty * pos.avg_entry_price),
                            gross_pnl_usd=gross + pos.realized_trim_pnl,
                            fee_usd=pos.fee_acc + fee_exit, funding_usd=pos.funding_acc,
                            net_pnl_usd=net, exit_reason="SIG_EXIT",
                        )
                    )
                    del positions[j]

            open_unreal = sum(
                p.side * ((o_m[t, j] if np.isfinite(o_m[t, j]) else p.avg_entry_price) - p.avg_entry_price) * p.qty
                for j, p in positions.items()
            )
            cur_eq = max(cash + open_unreal, initial_equity * 0.1)
            scale = 1.0
            if target_ann_vol > 0 and len(bar_rets) >= 60:
                rv = float(np.std(bar_rets[-120:])) * np.sqrt(6.0 * 365.0)
                if rv > 1e-6:
                    scale = float(np.clip(target_ann_vol / rv, 0.25, 1.0))

            for j, (side, w_not_frac) in pending_target.items():
                px = o_m[t, j]
                if not np.isfinite(px) or px <= 0 or last_m[t, j]:
                    continue
                tgt_notional = cur_eq * w_not_frac * scale
                if tgt_notional < 1.0:
                    continue
                tgt_qty = tgt_notional / px
                if j not in positions:
                    fee = tgt_notional * cost_rate
                    cash -= fee
                    positions[j] = BalPos(j, symbols[j], side, ts, px, tgt_qty, fee_acc=fee)
                else:
                    pos = positions[j]
                    cur_not = pos.qty * px
                    if abs(cur_not - tgt_notional) / max(tgt_notional, 1.0) >= 0.25:
                        dq = tgt_qty - pos.qty
                        fee = abs(dq * px) * cost_rate
                        cash -= fee
                        pos.fee_acc += fee
                        if dq > 0:
                            pos.avg_entry_price = (pos.avg_entry_price * pos.qty + px * dq) / tgt_qty
                            pos.qty = tgt_qty
                        else:
                            part = pos.side * (px - pos.avg_entry_price) * (-dq)
                            cash += part
                            pos.realized_trim_pnl += part
                            pos.qty = tgt_qty
            pending_target = None

        to_close: list[tuple[int, float, str, float]] = []
        for j, pos in positions.items():
            o_px, h_px, l_px, c_px = o_m[t, j], h_m[t, j], l_m[t, j], c_m[t, j]
            if not np.isfinite(c_px):
                continue
            fr = fr_m[t, j]
            if fr != 0.0:
                cur_not = abs(pos.qty * o_px) if np.isfinite(o_px) else abs(pos.qty * pos.avg_entry_price)
                f_pnl = -pos.side * fr * cur_not
                cash += f_pnl
                pos.funding_acc += f_pnl
            stop_px = pos.avg_entry_price * 0.75 if pos.side == 1 else pos.avg_entry_price * 1.25
            hit = (l_px <= stop_px) if pos.side == 1 else (h_px >= stop_px)
            if hit:
                ex_px = (min(o_px, stop_px) if pos.side == 1 else max(o_px, stop_px)) if np.isfinite(o_px) else stop_px
                to_close.append((j, ex_px, "CAT_STOP", cost_rate))
            elif last_m[t, j]:
                to_close.append((j, c_px, "DELIST", cost_rate + delist_penalty))

        for j, ex_px, reason, ex_cost in to_close:
            pos = positions.pop(j)
            gross = pos.side * (ex_px - pos.avg_entry_price) * pos.qty
            fee_exit = abs(pos.qty * ex_px) * ex_cost
            cash += gross - fee_exit
            net = gross + pos.realized_trim_pnl - pos.fee_acc - fee_exit + pos.funding_acc
            trades.append(
                TradeRecord(
                    symbol=pos.symbol, leg=name, side=pos.side,
                    entry_time=pos.entry_time, exit_time=ts,
                    entry_price=pos.avg_entry_price, exit_price=ex_px,
                    notional_usd=abs(pos.qty * pos.avg_entry_price),
                    gross_pnl_usd=gross + pos.realized_trim_pnl,
                    fee_usd=pos.fee_acc + fee_exit, funding_usd=pos.funding_acc,
                    net_pnl_usd=net, exit_reason=reason,
                )
            )

        unreal = sum(
            p.side * ((c_m[t, j] if np.isfinite(c_m[t, j]) else p.avg_entry_price) - p.avg_entry_price) * p.qty
            for j, p in positions.items()
        )
        eq_now = cash + unreal
        eq_arr[t] = eq_now
        if prev_eq > 0:
            bar_rets.append(eq_now / prev_eq - 1.0)
        prev_eq = eq_now

        if t + 1 >= n_t:
            continue
        if (t - start_idx) % rebal_every_bars == 0:
            sig = ts_sig[t]
            valid = np.flatnonzero(elig_mask[t] & np.isfinite(sig))
            # Keep existing if signal still supports same direction >= exit_thresh
            chosen: list[tuple[float, int, int]] = []  # (-strength, sym_idx, side)
            kept_set: set[int] = set()
            for j, p in positions.items():
                if elig_mask[t, j] and np.isfinite(sig[j]) and (p.side * sig[j] >= exit_thresh):
                    chosen.append((-abs(float(sig[j])) - 10.0, j, p.side))  # prioritize keeping existing
                    kept_set.add(j)
            for j in valid:
                ji = int(j)
                if ji in kept_set:
                    continue
                sv = float(sig[ji])
                if sv >= entry_thresh:
                    chosen.append((-sv, ji, 1))
                elif sv <= -entry_thresh:
                    chosen.append((sv, ji, -1))
            chosen.sort(key=lambda x: x[0])
            chosen = chosen[:max_positions]

            if not chosen:
                pending_target = {}
                continue

            # Inverse-vol weights normalized to max_gross, with net exposure cap
            raw_w = {}
            for _, j, side in chosen:
                v = max(float(vol14_m[t, j]), 0.008)
                raw_w[j] = (side, 1.0 / v)
            tot_iv = sum(v for _, v in raw_w.values())
            # Scale so total gross <= max_gross (and per-slot capped at max_gross / max(len, 12))
            slot_scale = min(max_gross, max_gross * len(chosen) / max(max_positions * 0.5, 1.0))
            norm_w = {j: (s, min(slot_scale * (iv / tot_iv), max_gross / 8.0)) for j, (s, iv) in raw_w.items()}
            # Enforce net exposure cap <= max_net
            long_sum = sum(w for s, w in norm_w.values() if s == 1)
            short_sum = sum(w for s, w in norm_w.values() if s == -1)
            if long_sum - short_sum > max_net and long_sum > 1e-6:
                f = (short_sum + max_net) / long_sum
                norm_w = {j: (s, w * f if s == 1 else w) for j, (s, w) in norm_w.items()}
            elif short_sum - long_sum > max_net and short_sum > 1e-6:
                f = (long_sum + max_net) / short_sum
                norm_w = {j: (s, w * f if s == -1 else w) for j, (s, w) in norm_w.items()}
            pending_target = norm_w

    eq_s = pd.Series(eq_arr, index=grid, name=name)
    met = evaluate_full_and_split(eq_s, trades, initial_equity=initial_equity)
    return eq_s, trades, met


def main() -> None:
    t0 = time.time()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    l1_data = load_panels()
    xs = extend_xs_mom_features(load_clean_xs_data())
    all_res: dict[str, Any] = {}
    eq_map: dict[str, pd.Series] = {}

    def report(label: str, eq: pd.Series, met: dict[str, Any]) -> None:
        all_res[label] = met
        eq_map[label] = eq
        dv, bl, fl = met["DEV"], met["BLIND_1Y"], met["FULL_4Y"]
        print(
            f"{label:<36} | DEV:{dv['total_ret_pct']:>6.1f}% DD:{dv['mtm_max_dd_pct']:>4.1f}% SR:{dv['mtm_sharpe']:>5.2f} "
            f"Tr/d:{dv['trades_per_day']:>4.2f} Ex10:{dv['ex_top10_ret_pct']:>5.1f}% | "
            f"BLIND:{bl['total_ret_pct']:>6.1f}% DD:{bl['mtm_max_dd_pct']:>4.1f}% SR:{bl['mtm_sharpe']:>5.2f} Tr/d:{bl['trades_per_day']:>4.2f}",
            flush=True,
        )

    print("=== PART A: LEG 1 DYNAMIC LEADER POOL (CLEAN PANELS, 15bps) ===")
    for cfg in [
        dict(name="L1_STATIC16_3S_15bps", universe_mode="STATIC_16", signal_mode="C1_P1", max_slots=3, max_same_dir=2, risk_per_trade=0.005, max_slot_notional_pct=0.45, max_total_notional_pct=0.90, cost_bps=15.0),
        dict(name="L1_STATIC40_5S_15bps", universe_mode="STATIC_40", signal_mode="C1_P1", max_slots=5, max_same_dir=3, risk_per_trade=0.005, max_slot_notional_pct=0.35, max_total_notional_pct=0.90, cost_bps=15.0),
        dict(name="L1_DYN_TOP30_20M_5S_15bps", universe_mode="DYNAMIC", top_n=30, min_daily_vol=20e6, signal_mode="C1_P1", max_slots=5, max_same_dir=3, risk_per_trade=0.005, max_slot_notional_pct=0.35, max_total_notional_pct=0.90, cost_bps=15.0),
        dict(name="L1_DYN_TOP40_20M_6S_15bps", universe_mode="DYNAMIC", top_n=40, min_daily_vol=20e6, signal_mode="C1_P1", max_slots=6, max_same_dir=3, risk_per_trade=0.0045, max_slot_notional_pct=0.30, max_total_notional_pct=0.95, cost_bps=15.0),
        dict(name="L1_DYN_TOP50_20M_6S_15bps", universe_mode="DYNAMIC", top_n=50, min_daily_vol=20e6, signal_mode="C1_P1", max_slots=6, max_same_dir=3, risk_per_trade=0.0045, max_slot_notional_pct=0.30, max_total_notional_pct=0.95, cost_bps=15.0),
        dict(name="L1_DYN_TOP60_15M_7S_15bps", universe_mode="DYNAMIC", top_n=60, min_daily_vol=15e6, signal_mode="C1_P1", max_slots=7, max_same_dir=4, risk_per_trade=0.004, max_slot_notional_pct=0.25, max_total_notional_pct=0.95, cost_bps=15.0),
    ]:
        eq, _, met = run_trend_sim(l1_data, **cfg)
        report(cfg["name"], eq, met)

    print("\n=== PART B: LEG 2 XS MOMENTUM PLATEAU & COST AUDIT (NO SKIP-1D) ===")
    base_elig_120 = (xs["vol_rank"] <= 120) & (xs["qv_30d"] >= 10e6) & (~xs["is_last"]) & np.isfinite(xs["close"]) & np.isfinite(xs["vol_14d"])
    v_m = np.where(base_elig_120, xs["vol_7d"], np.nan)
    with np.errstate(all="ignore"):
        q90 = np.nanquantile(v_m, 0.90, axis=1, keepdims=True)
    elig_120 = base_elig_120 & (xs["vol_7d"] <= q90)

    # Individual lookback plateau: 15d, 20d, 30d, 45d, 60d, 90d
    for days in [15, 20, 30, 45, 60, 90]:
        sc = zscore_cs(xs[f"mom_{days}d"], elig_120)
        eq, _, met = run_xs_mom_custom(xs, name=f"XS_MOM{days}D_K10_48h_15bps", score_m=sc, k_per_side=10, buffer_rank=28, rebal_every_bars=12, cost_bps=15.0)
        report(f"XS_MOM{days}D_K10_48h_15bps", eq, met)

    # Multi-horizon blend (20d+30d+60d) across cadences (48h/72h/120h) and costs (0/15/20bps) and K=8/10/15
    sc_blend = (
        zscore_cs(xs["mom_20d"], elig_120)
        + zscore_cs(xs["mom_30d"], elig_120)
        + zscore_cs(xs["mom_60d"], elig_120)
    ) / 3.0
    sc_blend_carry = 0.75 * sc_blend + 0.25 * (-zscore_cs(xs["fund_7d"], elig_120))

    for label, sc, k, buf, reb, cbps in [
        ("XS_BLEND203060_K10_48h_0bps", sc_blend, 10, 28, 12, 0.0),
        ("XS_BLEND203060_K10_48h_15bps", sc_blend, 10, 28, 12, 15.0),
        ("XS_BLEND203060_K10_48h_20bps", sc_blend, 10, 28, 12, 20.0),
        ("XS_BLEND203060_K10_72h_15bps", sc_blend, 10, 28, 18, 15.0),
        ("XS_BLEND203060_K10_120h_15bps", sc_blend, 10, 28, 30, 15.0),
        ("XS_BLEND203060_K15_72h_15bps", sc_blend, 15, 40, 18, 15.0),
        ("XS_BLEND203060_K8_72h_15bps", sc_blend, 8, 22, 18, 15.0),
        ("XS_BLEND_CARRY_K10_72h_15bps", sc_blend_carry, 10, 28, 18, 15.0),
        ("XS_BLEND_CARRY_K15_72h_15bps", sc_blend_carry, 15, 40, 18, 15.0),
        ("XS_MOM4560_K12_72h_15bps", 0.5 * zscore_cs(xs["mom_45d"], elig_120) + 0.5 * zscore_cs(xs["mom_60d"], elig_120), 12, 32, 18, 15.0),
        ("XS_MOM4560_K12_72h_20bps", 0.5 * zscore_cs(xs["mom_45d"], elig_120) + 0.5 * zscore_cs(xs["mom_60d"], elig_120), 12, 32, 18, 20.0),
    ]:
        eq, _, met = run_xs_mom_custom(xs, name=label, score_m=sc, k_per_side=k, buffer_rank=buf, rebal_every_bars=reb, cost_bps=cbps)
        report(label, eq, met)

    print("\n=== PART C: WIDE-UNIVERSE RISK-PARITY TSMOM (DYNAMIC TOP 80/120/150) ===")
    for cfg in [
        dict(name="TSMOM_T120_7_14_30_24h_24P_15bps", top_n=120, min_daily_vol=10e6, lookbacks_days=(7, 14, 30), rebal_every_bars=6, max_positions=24, entry_thresh=0.65, exit_thresh=0.10, max_net=0.50, cost_bps=15.0),
        dict(name="TSMOM_T120_14_30_60_48h_24P_15bps", top_n=120, min_daily_vol=10e6, lookbacks_days=(14, 30, 60), rebal_every_bars=12, max_positions=24, entry_thresh=0.60, exit_thresh=0.10, max_net=0.50, cost_bps=15.0),
        dict(name="TSMOM_T150_14_30_60_48h_30P_15bps", top_n=150, min_daily_vol=5e6, lookbacks_days=(14, 30, 60), rebal_every_bars=12, max_positions=30, entry_thresh=0.60, exit_thresh=0.10, max_net=0.50, cost_bps=15.0),
        dict(name="TSMOM_T80_14_30_60_48h_20P_15bps", top_n=80, min_daily_vol=15e6, lookbacks_days=(14, 30, 60), rebal_every_bars=12, max_positions=20, entry_thresh=0.60, exit_thresh=0.10, max_net=0.50, cost_bps=15.0),
        dict(name="TSMOM_T120_14_30_60_48h_24P_20bps", top_n=120, min_daily_vol=10e6, lookbacks_days=(14, 30, 60), rebal_every_bars=12, max_positions=24, entry_thresh=0.60, exit_thresh=0.10, max_net=0.50, cost_bps=20.0),
        dict(name="TSMOM_T120_14_30_60_48h_NET1_15bps", top_n=120, min_daily_vol=10e6, lookbacks_days=(14, 30, 60), rebal_every_bars=12, max_positions=24, entry_thresh=0.60, exit_thresh=0.10, max_net=1.00, cost_bps=15.0),
    ]:
        eq, _, met = run_wide_tsmom(xs, **cfg)
        report(cfg["name"], eq, met)

    (OUT_DIR / "deep_plateau_results.json").write_text(json.dumps(all_res, indent=2, ensure_ascii=False), encoding="utf-8")
    pd.DataFrame(eq_map).to_parquet(OUT_DIR / "deep_plateau_equity_curves.parquet")
    print(f"\nDeep plateau study complete in {time.time() - t0:.1f}s.", flush=True)


if __name__ == "__main__":
    main()
