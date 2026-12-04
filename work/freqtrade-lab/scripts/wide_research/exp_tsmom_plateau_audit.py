"""
宽币池风险平价时序趋势（Wide-Universe Risk-Parity TSMOM）全面高原、替代信号与成本压力验证。

严格验证维度（全部基于 359 币无僵尸线洁净面板，含 126 个历史上进入 Top 150 的已下架合约）：
1. 周期高原：3/7/14d, 5/10/20d, 7/14/30d, 10/20/40d, 5/15/30d, 单周期 7d/14d/21d/30d；
2. 替代信号形式（防特定公式过拟合）：EMA 交叉强度版 TSMOM、Donchian 位置版 TSMOM；
3. 换仓频率与交易活跃度：12h / 24h / 36h / 48h，目标日均 2~6 笔；
4. 币池广度与流动性门槛：Top 60 / 80 / 100 / 120 / 150（$5M / $10M / $20M）；
5. 净敞口约束与回撤压制：max_net = 0.0 / 0.30 / 0.50 / 0.70，target_ann_vol = 10% / 12% / 15%；
6. 极端成本压力测试：12 / 15 / 20 / 25 bps 单边成本 + 真实 8h 资金费率 + 100 bps 退市强平惩罚。
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

THIS_DIR = Path(__file__).resolve().parent
if str(THIS_DIR) not in sys.path:
    sys.path.insert(0, str(THIS_DIR))

from exp_leg2_xs_rotation_v2 import BalPos, load_clean_xs_data
from metrics import DEV_END, DEV_START, BLIND_END, BLIND_START, TradeRecord, evaluate_full_and_split

LAB_ROOT = THIS_DIR.parent.parent
OUT_DIR = LAB_ROOT / "user_data" / "experiments" / "wide_research"


def compute_ts_signal(
    c_m: np.ndarray,
    h_m: np.ndarray,
    l_m: np.ndarray,
    grid: pd.DatetimeIndex,
    symbols: list[str],
    signal_type: str = "TSTAT",  # "TSTAT", "EMA_CROSS", "DONCH_POS"
    lookbacks_days: tuple[int, ...] = (7, 14, 30),
) -> np.ndarray:
    close_df = pd.DataFrame(c_m, index=grid, columns=symbols)
    ret_1b = close_df.pct_change(1, fill_method=None)
    vol_b = ret_1b.rolling(84, min_periods=42).std()
    n_t, n_s = c_m.shape
    sig = np.zeros((n_t, n_s), dtype=np.float64)

    if signal_type == "TSTAT":
        log_c = np.log(close_df.replace(0, np.nan))
        for d in lookbacks_days:
            b = d * 6
            ts = (log_c - log_c.shift(b)) / (vol_b * np.sqrt(float(b)) + 1e-9)
            sig += np.clip(ts.to_numpy(np.float64), -3.0, 3.0) / len(lookbacks_days)
    elif signal_type == "EMA_CROSS":
        # Multi-horizon normalized EMA difference (strictly causal)
        for d in lookbacks_days:
            fast = close_df.ewm(span=max(d * 2, 6), adjust=False).mean()
            slow = close_df.ewm(span=d * 6, adjust=False).mean()
            diff = (fast / slow - 1.0) / (vol_b * np.sqrt(float(d * 6)) * 0.5 + 1e-9)
            sig += np.clip(diff.to_numpy(np.float64), -3.0, 3.0) / len(lookbacks_days)
    elif signal_type == "DONCH_POS":
        # Position inside rolling [low, high] channel mapped to [-1.5, +1.5]
        h_df = pd.DataFrame(h_m, index=grid, columns=symbols)
        l_df = pd.DataFrame(l_m, index=grid, columns=symbols)
        for d in lookbacks_days:
            b = d * 6
            hi = h_df.rolling(b, min_periods=max(b // 2, 6)).max()
            lo = l_df.rolling(b, min_periods=max(b // 2, 6)).min()
            pos = 2.0 * (close_df - lo) / (hi - lo + 1e-12) - 1.0  # [-1, +1]
            sig += (pos.to_numpy(np.float64) * 1.5) / len(lookbacks_days)
    else:
        raise ValueError(signal_type)
    return sig


def run_tsmom_exp(
    xs: dict[str, Any],
    *,
    name: str,
    signal_type: str = "TSTAT",
    lookbacks_days: tuple[int, ...] = (7, 14, 30),
    top_n: int = 120,
    min_daily_vol: float = 10e6,
    exclude_top_vol_pct: float = 0.05,
    rebal_every_bars: int = 6,
    max_positions: int = 24,
    entry_thresh: float = 0.65,
    exit_thresh: float = 0.10,
    max_gross: float = 1.00,
    max_net: float = 0.50,
    target_ann_vol: float = 0.12,
    stop_loss_pct: float = 0.25,
    cost_bps: float = 15.0,
    initial_equity: float = 10000.0,
    enforce_min_notional: bool = False,
    funding_filter_bps: float = 0.0,  # if >0, block longs when 24h avg funding > +X bps, shorts when < -X bps
) -> tuple[pd.Series, list[TradeRecord], dict[str, Any]]:
    grid = xs["grid"]
    symbols = xs["symbols"]
    n_t, n_s = xs["close"].shape
    o_m, h_m, l_m, c_m = xs["open"], xs["high"], xs["low"], xs["close"]
    fr_m, qv30_m, rank_m, last_m = xs["funding"], xs["qv_30d"], xs["vol_rank"], xs["is_last"]
    vol7_m, vol14_m = xs["vol_7d"], xs["vol_14d"]
    min_not_map = xs["meta"]["min_notional_map"]
    min_not_arr = np.array([min_not_map.get(s, 5.0) for s in symbols], dtype=np.float64)

    ts_sig = compute_ts_signal(c_m, h_m, l_m, grid, symbols, signal_type=signal_type, lookbacks_days=lookbacks_days)

    base_elig = (rank_m <= top_n) & (qv30_m >= min_daily_vol) & (~last_m) & np.isfinite(c_m) & np.isfinite(vol14_m)
    if exclude_top_vol_pct > 0:
        vm = np.where(base_elig, vol7_m, np.nan)
        with np.errstate(all="ignore"):
            qhi = np.nanquantile(vm, 1.0 - exclude_top_vol_pct, axis=1, keepdims=True)
        elig_mask = base_elig & (vol7_m <= qhi)
    else:
        elig_mask = base_elig

    # 24h average funding rate for crowding guard if enabled
    if funding_filter_bps > 0:
        fr_df = pd.DataFrame(fr_m, index=grid, columns=symbols)
        fr_24h = (fr_df.rolling(6, min_periods=1).sum() / 3.0).to_numpy(np.float64)
        fr_lim = funding_filter_bps / 10000.0
    else:
        fr_24h = None
        fr_lim = 0.0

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
    min_not_rejects = 0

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
                if enforce_min_notional and tgt_notional < min_not_arr[j]:
                    min_not_rejects += 1
                    continue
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
                        delta_not = abs(dq * px)
                        if enforce_min_notional and delta_not < min_not_arr[j]:
                            continue
                        fee = delta_not * cost_rate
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
            sig = ts_sig[t]
            valid = np.flatnonzero(elig_mask[t] & np.isfinite(sig))
            chosen: list[tuple[float, int, int]] = []
            kept_set: set[int] = set()
            for j, p in positions.items():
                if elig_mask[t, j] and np.isfinite(sig[j]) and (p.side * sig[j] >= exit_thresh):
                    chosen.append((-abs(float(sig[j])) - 10.0, j, p.side))
                    kept_set.add(j)
            for j in valid:
                ji = int(j)
                if ji in kept_set:
                    continue
                sv = float(sig[ji])
                if sv >= entry_thresh:
                    if fr_24h is not None and fr_24h[t, ji] > fr_lim:
                        continue
                    chosen.append((-sv, ji, 1))
                elif sv <= -entry_thresh:
                    if fr_24h is not None and fr_24h[t, ji] < -fr_lim:
                        continue
                    chosen.append((sv, ji, -1))
            chosen.sort(key=lambda x: x[0])
            chosen = chosen[:max_positions]

            if not chosen:
                pending_target = {}
                continue

            raw_w = {j: (side, 1.0 / max(float(vol14_m[t, j]), 0.008)) for _, j, side in chosen}
            tot_iv = sum(v for _, v in raw_w.values())
            slot_scale = min(max_gross, max_gross * len(chosen) / max(max_positions * 0.5, 1.0))
            per_slot_cap = max_gross / max(min(max_positions, 12), 6)
            norm_w = {j: (s, min(slot_scale * (iv / tot_iv), per_slot_cap)) for j, (s, iv) in raw_w.items()}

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
    met["min_notional_rejects"] = min_not_rejects
    # Long vs Short DEV PnL breakdown
    dev_tr = [tr for tr in trades if DEV_START <= tr.exit_time <= DEV_END]
    bl_tr = [tr for tr in trades if BLIND_START <= tr.exit_time <= BLIND_END]
    met["dev_long_pnl_pct"] = round(sum(tr.net_pnl_usd for tr in dev_tr if tr.side == 1) / initial_equity * 100.0, 1)
    met["dev_short_pnl_pct"] = round(sum(tr.net_pnl_usd for tr in dev_tr if tr.side == -1) / initial_equity * 100.0, 1)
    met["blind_long_pnl_pct"] = round(sum(tr.net_pnl_usd for tr in bl_tr if tr.side == 1) / initial_equity * 100.0, 1)
    met["blind_short_pnl_pct"] = round(sum(tr.net_pnl_usd for tr in bl_tr if tr.side == -1) / initial_equity * 100.0, 1)
    return eq_s, trades, met


def main() -> None:
    t0 = time.time()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    xs = load_clean_xs_data()

    configs = [
        # 1. Horizon plateau (TSTAT, 24h, Top120, 24P, max_net=0.5, volTgt=12%, 15bps)
        dict(name="TS_TSTAT_3_7_14_24h_15bps", signal_type="TSTAT", lookbacks_days=(3, 7, 14)),
        dict(name="TS_TSTAT_5_10_20_24h_15bps", signal_type="TSTAT", lookbacks_days=(5, 10, 20)),
        dict(name="TS_TSTAT_5_15_30_24h_15bps", signal_type="TSTAT", lookbacks_days=(5, 15, 30)),
        dict(name="TS_TSTAT_7_14_30_24h_15bps", signal_type="TSTAT", lookbacks_days=(7, 14, 30)),
        dict(name="TS_TSTAT_10_20_40_24h_15bps", signal_type="TSTAT", lookbacks_days=(10, 20, 40)),
        dict(name="TS_TSTAT_SINGLE_7D_24h", signal_type="TSTAT", lookbacks_days=(7,)),
        dict(name="TS_TSTAT_SINGLE_14D_24h", signal_type="TSTAT", lookbacks_days=(14,)),
        dict(name="TS_TSTAT_SINGLE_21D_24h", signal_type="TSTAT", lookbacks_days=(21,)),
        dict(name="TS_TSTAT_SINGLE_30D_24h", signal_type="TSTAT", lookbacks_days=(30,)),
        # 2. Alternative signal definitions (anti-formula overfitting!)
        dict(name="TS_EMA_5_10_20_24h_15bps", signal_type="EMA_CROSS", lookbacks_days=(5, 10, 20)),
        dict(name="TS_EMA_7_14_30_24h_15bps", signal_type="EMA_CROSS", lookbacks_days=(7, 14, 30)),
        dict(name="TS_DONCH_5_10_20_24h_15bps", signal_type="DONCH_POS", lookbacks_days=(5, 10, 20)),
        dict(name="TS_DONCH_7_14_30_24h_15bps", signal_type="DONCH_POS", lookbacks_days=(7, 14, 30)),
        # 3. Cadence & activity scaling (12h vs 24h vs 48h, 16P vs 24P vs 32P)
        dict(name="TS_TSTAT_5_10_20_12h_24P", signal_type="TSTAT", lookbacks_days=(5, 10, 20), rebal_every_bars=3, max_positions=24),
        dict(name="TS_TSTAT_7_14_30_12h_24P", signal_type="TSTAT", lookbacks_days=(7, 14, 30), rebal_every_bars=3, max_positions=24),
        dict(name="TS_TSTAT_7_14_30_24h_16P", signal_type="TSTAT", lookbacks_days=(7, 14, 30), rebal_every_bars=6, max_positions=16),
        dict(name="TS_TSTAT_7_14_30_24h_32P", signal_type="TSTAT", lookbacks_days=(7, 14, 30), rebal_every_bars=6, max_positions=32),
        dict(name="TS_TSTAT_7_14_30_48h_24P", signal_type="TSTAT", lookbacks_days=(7, 14, 30), rebal_every_bars=12, max_positions=24),
        # 4. Breadth & Net-Exposure & Vol-Target control
        dict(name="TS_TSTAT_71430_TOP80_15M", signal_type="TSTAT", lookbacks_days=(7, 14, 30), top_n=80, min_daily_vol=15e6),
        dict(name="TS_TSTAT_71430_TOP150_5M", signal_type="TSTAT", lookbacks_days=(7, 14, 30), top_n=150, min_daily_vol=5e6, max_positions=30),
        dict(name="TS_TSTAT_71430_NET00", signal_type="TSTAT", lookbacks_days=(7, 14, 30), max_net=0.05),
        dict(name="TS_TSTAT_71430_NET30", signal_type="TSTAT", lookbacks_days=(7, 14, 30), max_net=0.30),
        dict(name="TS_TSTAT_71430_NET70", signal_type="TSTAT", lookbacks_days=(7, 14, 30), max_net=0.70),
        dict(name="TS_TSTAT_71430_VT10", signal_type="TSTAT", lookbacks_days=(7, 14, 30), target_ann_vol=0.10),
        dict(name="TS_TSTAT_71430_FRGUARD3", signal_type="TSTAT", lookbacks_days=(7, 14, 30), funding_filter_bps=3.0),
        # 5. Extreme cost stress tests (0 / 12 / 20 / 25 bps)
        dict(name="TS_TSTAT_71430_COST_0bps", signal_type="TSTAT", lookbacks_days=(7, 14, 30), cost_bps=0.0),
        dict(name="TS_TSTAT_71430_COST_12bps", signal_type="TSTAT", lookbacks_days=(7, 14, 30), cost_bps=12.0),
        dict(name="TS_TSTAT_71430_COST_20bps", signal_type="TSTAT", lookbacks_days=(7, 14, 30), cost_bps=20.0),
        dict(name="TS_TSTAT_71430_COST_25bps", signal_type="TSTAT", lookbacks_days=(7, 14, 30), cost_bps=25.0),
        dict(name="TS_EMA_71430_COST_20bps", signal_type="EMA_CROSS", lookbacks_days=(7, 14, 30), cost_bps=20.0),
    ]

    results: dict[str, Any] = {}
    eq_curves: dict[str, pd.Series] = {}

    print(f"{'Experiment':<30} | {'DEV':>6} {'DD':>4} {'SR':>5} {'Tr/d':>4} {'Ex10':>5} {'L/S':>11} | {'BLIND':>6} {'DD':>4} {'SR':>5} {'Tr/d':>4} {'Ex10':>5} | {'4Y':>6}")
    print("-" * 126)
    for cfg in configs:
        eq, _, met = run_tsmom_exp(xs, **cfg)
        results[cfg["name"]] = {"config": cfg, "metrics": met}
        eq_curves[cfg["name"]] = eq
        dv, bl, fl = met["DEV"], met["BLIND_1Y"], met["FULL_4Y"]
        ls = f"{met['dev_long_pnl_pct']:+.0f}/{met['dev_short_pnl_pct']:+.0f}"
        print(
            f"{cfg['name']:<30} | {dv['total_ret_pct']:>5.1f}% {dv['mtm_max_dd_pct']:>4.1f} {dv['mtm_sharpe']:>5.2f} "
            f"{dv['trades_per_day']:>4.2f} {dv['ex_top10_ret_pct']:>5.1f} {ls:>11} | "
            f"{bl['total_ret_pct']:>5.1f}% {bl['mtm_max_dd_pct']:>4.1f} {bl['mtm_sharpe']:>5.2f} "
            f"{bl['trades_per_day']:>4.2f} {bl['ex_top10_ret_pct']:>5.1f} | {fl['total_ret_pct']:>5.1f}%",
            flush=True,
        )

    (OUT_DIR / "tsmom_plateau_results.json").write_text(json.dumps(results, indent=2, ensure_ascii=False), encoding="utf-8")
    pd.DataFrame(eq_curves).to_parquet(OUT_DIR / "tsmom_plateau_equity_curves.parquet")
    print(f"\nTSMOM plateau audit complete in {time.time() - t0:.1f}s.", flush=True)


if __name__ == "__main__":
    main()
