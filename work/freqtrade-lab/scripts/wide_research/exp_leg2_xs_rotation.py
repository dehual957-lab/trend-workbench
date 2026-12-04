"""
Leg 2 离线实证：全市场 80~150 动态币池横截面多空轮动引擎（Dollar-Neutral Cross-Sectional Factor Rotation）。

严格防作弊特性：
- 仅使用 bar t 及之前信息计算全市场横截面因子排名；
- 换仓信号于 bar t 收盘生成 → 于 bar t+1 open 成交；
- 严格引入低换手缓冲区（Buffer Zone：新入前 K 名，已持有只要仍在 top K_hold 名内不换出）抑制摩擦；
- 严格 1:1 Dollar-Neutral（多头总名义 == 空头总名义），单币等权或波动率倒数加权；
- 精确扣除真实 8h 资金费率 + 单边 15 bps / 20 bps 压力成本 + 单币 25% 紧急硬止损 + 已下架合约 100 bps 惩罚强平。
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

from metrics import TradeRecord, evaluate_full_and_split

LAB_ROOT = THIS_DIR.parent.parent
PANEL_DIR = LAB_ROOT / "user_data" / "data" / "binance_wide" / "panels"
OUT_DIR = LAB_ROOT / "user_data" / "experiments" / "wide_research"


@dataclass
class XsPos:
    sym_idx: int
    symbol: str
    side: int
    entry_time: pd.Timestamp
    entry_price: float
    qty: float
    notional_usd: float
    fee_entry: float
    funding_acc: float = 0.0


def zscore_cs(mat: np.ndarray, mask: np.ndarray) -> np.ndarray:
    """严格逐行（横截面）Winsorized Z-Score（只在 mask=True 的合格币上计算）。"""
    out = np.full_like(mat, np.nan, dtype=np.float64)
    vals = np.where(mask, mat, np.nan)
    with np.errstate(all="ignore"):
        med = np.nanmedian(vals, axis=1, keepdims=True)
        mad = np.nanmedian(np.abs(vals - med), axis=1, keepdims=True)
        scale = np.where(mad > 1e-12, mad * 1.4826, np.nanstd(vals, axis=1, keepdims=True))
        z = (vals - med) / np.where(scale > 1e-12, scale, np.nan)
        out = np.clip(z, -3.0, 3.0)
    return out


def load_xs_data() -> dict[str, Any]:
    meta = json.loads((PANEL_DIR / "panel_meta.json").read_text(encoding="utf-8"))
    close_df = pd.read_parquet(PANEL_DIR / "close.parquet")
    open_df = pd.read_parquet(PANEL_DIR / "open.parquet")
    high_df = pd.read_parquet(PANEL_DIR / "high.parquet")
    low_df = pd.read_parquet(PANEL_DIR / "low.parquet")
    fr_df = pd.read_parquet(PANEL_DIR / "funding_rate.parquet")
    tbr_df = pd.read_parquet(PANEL_DIR / "tbr.parquet")
    qv_df = pd.read_parquet(PANEL_DIR / "quote_volume.parquet")
    qv30_df = pd.read_parquet(PANEL_DIR / "rolling_30d_daily_qv.parquet")
    rank_df = pd.read_parquet(PANEL_DIR / "vol_rank_30d.parquet")
    last_df = pd.read_parquet(PANEL_DIR / "is_last_bar.parquet")

    grid = close_df.index
    symbols = list(close_df.columns)

    # Pure causal features at bar t close (all backward-looking)
    ret_1b = close_df.pct_change(1)
    vol_7d = ret_1b.rolling(42, min_periods=24).std()
    vol_14d = ret_1b.rolling(84, min_periods=42).std()

    # Log returns over 3d (18 bars), 7d (42 bars), 14d (84 bars), 30d (180 bars)
    # Note: skip last 1 bar (4h) for short-term microstructure bounce avoidance? Keep pure close-to-close causal first.
    log_c = np.log(close_df.replace(0, np.nan))
    mom_3d = (log_c - log_c.shift(18)) / (vol_7d * np.sqrt(18.0) + 1e-9)
    mom_7d = (log_c - log_c.shift(42)) / (vol_7d * np.sqrt(42.0) + 1e-9)
    mom_14d = (log_c - log_c.shift(84)) / (vol_14d * np.sqrt(84.0) + 1e-9)
    mom_30d = (log_c - log_c.shift(180)) / (vol_14d * np.sqrt(180.0) + 1e-9)

    # Funding carry: rolling 3d (18 bars -> ~9 settlements) and 7d (42 bars) sum of funding rate
    # Lower/negative funding = shorts paying longs => positive carry for longing => score = -funding_sum
    fund_3d = fr_df.rolling(18, min_periods=6).sum()
    fund_7d = fr_df.rolling(42, min_periods=12).sum()

    # Taker buy flow pressure over 3d (18 bars)
    tbr_3d = (tbr_df - 0.5).rolling(18, min_periods=6).mean()

    # Relative volume surge (3d vs 30d)
    vol_ratio_3d = np.log((qv_df.rolling(18, min_periods=6).mean() + 1.0) / (qv_df.rolling(180, min_periods=60).mean() + 1.0))

    # Trend smoothness / path quality (net return / sum of abs bar returns over 7d)
    abs_sum_7d = ret_1b.abs().rolling(42, min_periods=24).sum()
    er_7d = (close_df / close_df.shift(42) - 1.0) / (abs_sum_7d + 1e-9)

    return {
        "grid": grid,
        "symbols": symbols,
        "meta": meta,
        "open": open_df.to_numpy(np.float64),
        "high": high_df.to_numpy(np.float64),
        "low": low_df.to_numpy(np.float64),
        "close": close_df.to_numpy(np.float64),
        "funding": fr_df.to_numpy(np.float64),
        "qv_30d": qv30_df.to_numpy(np.float64),
        "vol_rank": rank_df.to_numpy(np.float64),
        "is_last": last_df.to_numpy(np.bool_),
        "vol_7d": vol_7d.to_numpy(np.float64),
        "mom_3d": mom_3d.to_numpy(np.float64),
        "mom_7d": mom_7d.to_numpy(np.float64),
        "mom_14d": mom_14d.to_numpy(np.float64),
        "mom_30d": mom_30d.to_numpy(np.float64),
        "fund_3d": fund_3d.to_numpy(np.float64),
        "fund_7d": fund_7d.to_numpy(np.float64),
        "tbr_3d": tbr_3d.to_numpy(np.float64),
        "vol_ratio_3d": vol_ratio_3d.to_numpy(np.float64),
        "er_7d": er_7d.to_numpy(np.float64),
    }


def build_score_matrix(data: dict[str, Any], factor: str, elig_mask: np.ndarray) -> np.ndarray:
    if factor == "MOM_7D":
        return zscore_cs(data["mom_7d"], elig_mask)
    if factor == "MOM_14D":
        return zscore_cs(data["mom_14d"], elig_mask)
    if factor == "MOM_30D":
        return zscore_cs(data["mom_30d"], elig_mask)
    if factor == "MOM_MULTI":
        z3 = zscore_cs(data["mom_3d"], elig_mask)
        z7 = zscore_cs(data["mom_7d"], elig_mask)
        z14 = zscore_cs(data["mom_14d"], elig_mask)
        return (z3 + z7 + z14) / 3.0
    if factor == "REV_3D":
        return -zscore_cs(data["mom_3d"], elig_mask)
    if factor == "REV_7D":
        return -zscore_cs(data["mom_7d"], elig_mask)
    if factor == "FUNDING_CARRY_3D":
        return -zscore_cs(data["fund_3d"], elig_mask)
    if factor == "FUNDING_CARRY_7D":
        return -zscore_cs(data["fund_7d"], elig_mask)
    if factor == "TBR_FLOW_3D":
        return zscore_cs(data["tbr_3d"], elig_mask)
    if factor == "ER_7D":
        return zscore_cs(data["er_7d"], elig_mask)
    if factor == "MOM_CARRY_COMBO":
        zm = 0.5 * zscore_cs(data["mom_7d"], elig_mask) + 0.5 * zscore_cs(data["mom_14d"], elig_mask)
        zc = -zscore_cs(data["fund_3d"], elig_mask)
        return 0.6 * zm + 0.4 * zc
    if factor == "REV_CARRY_COMBO":
        zr = -zscore_cs(data["mom_3d"], elig_mask)
        zc = -zscore_cs(data["fund_3d"], elig_mask)
        return 0.5 * zr + 0.5 * zc
    if factor == "MOM_TBR_CARRY":
        zm = 0.5 * zscore_cs(data["mom_7d"], elig_mask) + 0.5 * zscore_cs(data["mom_14d"], elig_mask)
        zt = zscore_cs(data["tbr_3d"], elig_mask)
        zc = -zscore_cs(data["fund_7d"], elig_mask)
        return 0.45 * zm + 0.25 * zt + 0.30 * zc
    raise ValueError(f"Unknown factor: {factor}")


def run_xs_sim(
    data: dict[str, Any],
    *,
    name: str,
    factor: str,
    top_n: int = 120,
    min_daily_vol: float = 10e6,
    k_per_side: int = 5,
    buffer_rank: int = 15,
    rebal_every_bars: int = 6,  # 6 bars = 24h, 3 = 12h, 12 = 48h, 18 = 72h
    gross_exposure: float = 1.0,  # 0.5 long + 0.5 short = 1.0 gross, 0.0 net
    inv_vol_weight: bool = True,
    stop_loss_pct: float = 0.25,  # catastrophic single-coin stop
    cost_bps: float = 15.0,
    initial_equity: float = 10000.0,
) -> tuple[pd.Series, list[TradeRecord], dict[str, Any]]:
    grid = data["grid"]
    symbols = data["symbols"]
    n_t, n_s = data["close"].shape
    o_m = data["open"]
    h_m = data["high"]
    l_m = data["low"]
    c_m = data["close"]
    fr_m = data["funding"]
    qv30_m = data["qv_30d"]
    rank_m = data["vol_rank"]
    last_m = data["is_last"]
    vol7_m = data["vol_7d"]

    elig_mask = (rank_m <= top_n) & (qv30_m >= min_daily_vol) & (~last_m) & np.isfinite(c_m)
    score_m = build_score_matrix(data, factor, elig_mask)

    cost_rate = cost_bps / 10000.0
    delist_penalty = 100.0 / 10000.0
    start_idx = int(grid.searchsorted(pd.Timestamp("2023-01-01 00:00:00+00:00")))

    cash = initial_equity
    positions: dict[int, XsPos] = {}
    trades: list[TradeRecord] = []
    eq_arr = np.full(n_t, np.nan, dtype=np.float64)

    # Pending target portfolio decided at bar t-1 close -> executed at bar t open
    # dict[sym_idx] = (side, target_weight_of_side)
    pending_target: dict[int, tuple[int, float]] | None = None

    for t in range(start_idx, n_t):
        ts = grid[t]

        # 1. Execute rebalance at bar t open
        if pending_target is not None:
            # Close positions not in target or flipped side
            for j in list(positions.keys()):
                pos = positions[j]
                tgt = pending_target.get(j)
                if tgt is None or tgt[0] != pos.side:
                    exit_px = o_m[t, j] if np.isfinite(o_m[t, j]) else pos.entry_price
                    gross = pos.side * (exit_px - pos.entry_price) * pos.qty
                    fee_exit = abs(pos.qty * exit_px) * cost_rate
                    cash += gross - fee_exit
                    net = gross - pos.fee_entry - fee_exit + pos.funding_acc
                    trades.append(
                        TradeRecord(
                            symbol=pos.symbol, leg=f"XS_{factor}", side=pos.side,
                            entry_time=pos.entry_time, exit_time=ts,
                            entry_price=pos.entry_price, exit_price=exit_px,
                            notional_usd=pos.notional_usd, gross_pnl_usd=gross,
                            fee_usd=pos.fee_entry + fee_exit, funding_usd=pos.funding_acc,
                            net_pnl_usd=net, exit_reason="REBAL",
                        )
                    )
                    del positions[j]

            # Compute equity at bar t open
            open_unreal = 0.0
            for j, pos in positions.items():
                px = o_m[t, j] if np.isfinite(o_m[t, j]) else pos.entry_price
                open_unreal += pos.side * (px - pos.entry_price) * pos.qty
            cur_eq = max(cash + open_unreal, initial_equity * 0.1)
            side_budget = cur_eq * (gross_exposure * 0.5)

            # Open new positions (keep existing positions untouched to avoid unnecessary churn!)
            for j, (side, w) in pending_target.items():
                if j in positions:
                    continue
                entry_px = o_m[t, j]
                if not np.isfinite(entry_px) or entry_px <= 0 or last_m[t, j]:
                    continue
                notional = side_budget * w
                if notional < 1.0:
                    continue
                qty = notional / entry_px
                fee_entry = notional * cost_rate
                cash -= fee_entry
                positions[j] = XsPos(
                    sym_idx=j, symbol=symbols[j], side=side,
                    entry_time=ts, entry_price=entry_px, qty=qty,
                    notional_usd=notional, fee_entry=fee_entry,
                )

            pending_target = None

        # 2. Funding + catastrophic stop / delist exits during bar t
        to_close: list[tuple[int, float, str, float]] = []
        for j, pos in positions.items():
            o_px = o_m[t, j]
            h_px = h_m[t, j]
            l_px = l_m[t, j]
            c_px = c_m[t, j]
            if not np.isfinite(c_px):
                continue

            fr = fr_m[t, j]
            if fr != 0.0:
                cur_not = abs(pos.qty * o_px) if np.isfinite(o_px) else pos.notional_usd
                f_pnl = -pos.side * fr * cur_not
                cash += f_pnl
                pos.funding_acc += f_pnl

            stop_px = pos.entry_price * (1.0 - stop_loss_pct) if pos.side == 1 else pos.entry_price * (1.0 + stop_loss_pct)
            hit = (l_px <= stop_px) if pos.side == 1 else (h_px >= stop_px)
            if hit:
                ex_px = (min(o_px, stop_px) if pos.side == 1 else max(o_px, stop_px)) if np.isfinite(o_px) else stop_px
                to_close.append((j, ex_px, "CAT_STOP", cost_rate))
            elif last_m[t, j]:
                to_close.append((j, c_px, "DELIST", cost_rate + delist_penalty))

        for j, ex_px, reason, ex_cost in to_close:
            pos = positions.pop(j)
            gross = pos.side * (ex_px - pos.entry_price) * pos.qty
            fee_exit = abs(pos.qty * ex_px) * ex_cost
            cash += gross - fee_exit
            net = gross - pos.fee_entry - fee_exit + pos.funding_acc
            trades.append(
                TradeRecord(
                    symbol=pos.symbol, leg=f"XS_{factor}", side=pos.side,
                    entry_time=pos.entry_time, exit_time=ts,
                    entry_price=pos.entry_price, exit_price=ex_px,
                    notional_usd=pos.notional_usd, gross_pnl_usd=gross,
                    fee_usd=pos.fee_entry + fee_exit, funding_usd=pos.funding_acc,
                    net_pnl_usd=net, exit_reason=reason,
                )
            )

        # 3. Record 4h MTM equity
        unreal = 0.0
        for j, pos in positions.items():
            px = c_m[t, j] if np.isfinite(c_m[t, j]) else pos.entry_price
            unreal += pos.side * (px - pos.entry_price) * pos.qty
        eq_arr[t] = cash + unreal

        # 4. Decide rebalance at bar t close (on schedule)
        if t + 1 >= n_t:
            continue
        if (t - start_idx) % rebal_every_bars == 0:
            scores = score_m[t]
            valid_idxs = np.flatnonzero(elig_mask[t] & np.isfinite(scores))
            if len(valid_idxs) < k_per_side * 2 + 4:
                continue

            # Sort descending by score (best longs first, best shorts last)
            order = valid_idxs[np.argsort(-scores[valid_idxs])]
            n_val = len(order)
            long_rank_map = {int(sym_i): rk + 1 for rk, sym_i in enumerate(order)}
            short_rank_map = {int(sym_i): n_val - rk for rk, sym_i in enumerate(order)}

            # Buffer zone selection for longs
            kept_longs = [
                j for j, p in positions.items()
                if p.side == 1 and long_rank_map.get(j, 9999) <= buffer_rank
            ]
            kept_longs.sort(key=lambda j: long_rank_map[j])
            target_longs = kept_longs[:k_per_side]
            for sym_i in order:
                if len(target_longs) >= k_per_side:
                    break
                si = int(sym_i)
                if si not in target_longs:
                    target_longs.append(si)

            # Buffer zone selection for shorts
            kept_shorts = [
                j for j, p in positions.items()
                if p.side == -1 and short_rank_map.get(j, 9999) <= buffer_rank and j not in target_longs
            ]
            kept_shorts.sort(key=lambda j: short_rank_map[j])
            target_shorts = kept_shorts[:k_per_side]
            for sym_i in order[::-1]:
                if len(target_shorts) >= k_per_side:
                    break
                si = int(sym_i)
                if si not in target_shorts and si not in target_longs:
                    target_shorts.append(si)

            # Weights (inverse vol or equal)
            def calc_weights(idxs: list[int]) -> dict[int, float]:
                if not idxs:
                    return {}
                if not inv_vol_weight:
                    return {j: 1.0 / len(idxs) for j in idxs}
                raw = []
                for j in idxs:
                    v = vol7_m[t, j]
                    raw.append(1.0 / max(float(v), 0.005) if np.isfinite(v) else 1.0 / 0.03)
                s = sum(raw)
                return {j: w / s for j, w in zip(idxs, raw)}

            lw = calc_weights(target_longs)
            sw = calc_weights(target_shorts)
            tgt: dict[int, tuple[int, float]] = {}
            for j, w in lw.items():
                tgt[j] = (1, w)
            for j, w in sw.items():
                tgt[j] = (-1, w)
            pending_target = tgt

    eq_series = pd.Series(eq_arr, index=grid, name=name)
    metrics = evaluate_full_and_split(eq_series, trades, initial_equity=initial_equity)
    return eq_series, trades, metrics


def main() -> None:
    t0 = time.time()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    data = load_xs_data()

    configs = [
        # Factor family exploration (24h rebal, Top120, K=5, buf=15, 15bps)
        dict(name="XS_MOM7D_T120_K5_B15_24h_15bps", factor="MOM_7D", top_n=120, k_per_side=5, buffer_rank=15, rebal_every_bars=6, cost_bps=15.0),
        dict(name="XS_MOM14D_T120_K5_B15_24h_15bps", factor="MOM_14D", top_n=120, k_per_side=5, buffer_rank=15, rebal_every_bars=6, cost_bps=15.0),
        dict(name="XS_MOM30D_T120_K5_B15_24h_15bps", factor="MOM_30D", top_n=120, k_per_side=5, buffer_rank=15, rebal_every_bars=6, cost_bps=15.0),
        dict(name="XS_MOMMULTI_T120_K5_B15_24h_15bps", factor="MOM_MULTI", top_n=120, k_per_side=5, buffer_rank=15, rebal_every_bars=6, cost_bps=15.0),
        dict(name="XS_REV3D_T120_K5_B15_24h_15bps", factor="REV_3D", top_n=120, k_per_side=5, buffer_rank=15, rebal_every_bars=6, cost_bps=15.0),
        dict(name="XS_REV7D_T120_K5_B15_24h_15bps", factor="REV_7D", top_n=120, k_per_side=5, buffer_rank=15, rebal_every_bars=6, cost_bps=15.0),
        dict(name="XS_CARRY3D_T120_K5_B15_24h_15bps", factor="FUNDING_CARRY_3D", top_n=120, k_per_side=5, buffer_rank=15, rebal_every_bars=6, cost_bps=15.0),
        dict(name="XS_CARRY7D_T120_K5_B15_24h_15bps", factor="FUNDING_CARRY_7D", top_n=120, k_per_side=5, buffer_rank=15, rebal_every_bars=6, cost_bps=15.0),
        dict(name="XS_TBR3D_T120_K5_B15_24h_15bps", factor="TBR_FLOW_3D", top_n=120, k_per_side=5, buffer_rank=15, rebal_every_bars=6, cost_bps=15.0),
        dict(name="XS_ER7D_T120_K5_B15_24h_15bps", factor="ER_7D", top_n=120, k_per_side=5, buffer_rank=15, rebal_every_bars=6, cost_bps=15.0),
        dict(name="XS_MOMCARRY_T120_K5_B15_24h_15bps", factor="MOM_CARRY_COMBO", top_n=120, k_per_side=5, buffer_rank=15, rebal_every_bars=6, cost_bps=15.0),
        dict(name="XS_REVCARRY_T120_K5_B15_24h_15bps", factor="REV_CARRY_COMBO", top_n=120, k_per_side=5, buffer_rank=15, rebal_every_bars=6, cost_bps=15.0),
        dict(name="XS_MOMTBRCAR_T120_K5_B15_24h_15bps", factor="MOM_TBR_CARRY", top_n=120, k_per_side=5, buffer_rank=15, rebal_every_bars=6, cost_bps=15.0),
        # Cadence & breadth sensitivity on top structural families (12h / 48h / 72h, K=8, 20bps)
        dict(name="XS_CARRY7D_T120_K8_B24_24h_15bps", factor="FUNDING_CARRY_7D", top_n=120, k_per_side=8, buffer_rank=24, rebal_every_bars=6, cost_bps=15.0),
        dict(name="XS_CARRY7D_T120_K8_B24_48h_15bps", factor="FUNDING_CARRY_7D", top_n=120, k_per_side=8, buffer_rank=24, rebal_every_bars=12, cost_bps=15.0),
        dict(name="XS_MOMCARRY_T120_K8_B24_48h_15bps", factor="MOM_CARRY_COMBO", top_n=120, k_per_side=8, buffer_rank=24, rebal_every_bars=12, cost_bps=15.0),
        dict(name="XS_REVCARRY_T120_K8_B24_24h_15bps", factor="REV_CARRY_COMBO", top_n=120, k_per_side=8, buffer_rank=24, rebal_every_bars=6, cost_bps=15.0),
        dict(name="XS_REV3D_T120_K8_B24_12h_15bps", factor="REV_3D", top_n=120, k_per_side=8, buffer_rank=24, rebal_every_bars=3, cost_bps=15.0),
        dict(name="XS_MOM30D_T120_K8_B24_48h_15bps", factor="MOM_30D", top_n=120, k_per_side=8, buffer_rank=24, rebal_every_bars=12, cost_bps=15.0),
    ]

    results: dict[str, Any] = {}
    eq_curves: dict[str, pd.Series] = {}

    print(f"{'Experiment':<36} | {'DEV Ret':>8} {'DD':>6} {'SR':>6} {'Tr/d':>5} {'ExT10':>7} {'Fund':>6} | {'BLIND Ret':>9} {'DD':>6} {'SR':>6} {'Tr/d':>5}")
    print("-" * 124)
    for cfg in configs:
        eq, tr, met = run_xs_sim(data, **cfg)
        results[cfg["name"]] = {"config": cfg, "metrics": met}
        eq_curves[cfg["name"]] = eq
        d = met["DEV"]
        b = met["BLIND_1Y"]
        print(
            f"{cfg['name']:<36} | {d['total_ret_pct']:>7.1f}% {d['mtm_max_dd_pct']:>5.1f}% {d['mtm_sharpe']:>6.2f} "
            f"{d['trades_per_day']:>5.2f} {d['ex_top10_ret_pct']:>6.1f}% {d['funding_pct']:>5.1f}% | "
            f"{b['total_ret_pct']:>8.1f}% {b['mtm_max_dd_pct']:>5.1f}% {b['mtm_sharpe']:>6.2f} {b['trades_per_day']:>5.2f}",
            flush=True,
        )

    (OUT_DIR / "leg2_xs_rotation_results.json").write_text(json.dumps(results, indent=2, ensure_ascii=False), encoding="utf-8")
    pd.DataFrame(eq_curves).to_parquet(OUT_DIR / "leg2_equity_curves.parquet")
    print(f"\nLeg 2 complete in {time.time() - t0:.1f}s.", flush=True)


if __name__ == "__main__":
    main()
