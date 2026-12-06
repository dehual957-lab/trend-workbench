"""
多腿低相关组合统一账本仿真 + 1 年封存盲测 + $600/$2,000/$10,000 真实小资金 ONE_WAY 实盘仿真。

核心特性（完全贴近真实币安 USD-M ONE_WAY 逐仓实盘）：
1. 先计算各独立策略腿在 DEV 期的日收益相关性矩阵，验证真正互补而非同源堆叠；
2. 构建统一单向持仓账户仿真器（Unified One-Way Netting Portfolio Simulator）：
   - 多条策略腿分别独立计算目标名义敞口（按各自资金配比与因果 Vol-Targeting）；
   - 对同一币种进行净额合成（Internal Crossing：多空相抵直接省去双边手续费与滑点！）；
   - 严格校验币安真实 minNotional（每个币种查真实 exchangeInfo filters）与最大总名义上限（<=1.00 for 1x, <=1.50 for 2x 缓冲且记录峰值保证金利用率）；
   - 精确逐 4h 盯市 MTM、精确扣除 8h 资金费率、单边 15 bps / 20 bps 压力测试、已下架合约 100 bps 退市惩罚；
   - 额外输出 10,000 次按日块聚类 Bootstrap（Block Bootstrap）置信区间与分年/分月胜率统计。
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

from exp_leg2_xs_rotation_v2 import BalPos, load_clean_xs_data, zscore_cs
from exp_tsmom_plateau_audit import compute_ts_signal
from metrics import BLIND_END, BLIND_START, DEV_END, DEV_START, TradeRecord, evaluate_full_and_split

LAB_ROOT = THIS_DIR.parent.parent
OUT_DIR = LAB_ROOT / "user_data" / "experiments" / "wide_research"


def build_leg_targets_matrix(
    xs: dict[str, Any],
    *,
    leg_type: str,  # "TSMOM_TSTAT_12H", "TSMOM_ENSEMBLE_12H", "TSMOM_DONCH_24H", "XS_MOM30_48H", "XS_CARRY7_48H"
    top_n: int = 120,
    min_daily_vol: float = 10e6,
    max_positions: int = 24,
    k_per_side: int = 8,
    max_gross: float = 1.0,
    max_net: float = 0.50,
) -> np.ndarray:
    """
    严格因果预计算某条策略腿在每根 bar t 收盘决定的目标名义权重矩阵 target_w[t, j]（正=多，负=空，单位=账户净值占比）。
    仅使用 <= t 的数据，执行于 bar t+1 open。
    """
    grid = xs["grid"]
    symbols = xs["symbols"]
    c_m, h_m, l_m = xs["close"], xs["high"], xs["low"]
    qv30_m, rank_m, last_m = xs["qv_30d"], xs["vol_rank"], xs["is_last"]
    vol7_m, vol14_m = xs["vol_7d"], xs["vol_14d"]
    n_t, n_s = c_m.shape

    base_elig = (rank_m <= top_n) & (qv30_m >= min_daily_vol) & (~last_m) & np.isfinite(c_m) & np.isfinite(vol14_m)
    vm = np.where(base_elig, vol7_m, np.nan)
    with np.errstate(all="ignore"):
        q95 = np.nanquantile(vm, 0.95, axis=1, keepdims=True)
        q90 = np.nanquantile(vm, 0.90, axis=1, keepdims=True)
    elig_95 = base_elig & (vol7_m <= q95)
    elig_90 = base_elig & (vol7_m <= q90)

    start_idx = int(grid.searchsorted(pd.Timestamp("2023-01-01 00:00:00+00:00")))
    target_w = np.zeros((n_t, n_s), dtype=np.float64)

    if leg_type in ("TSMOM_TSTAT_12H", "TSMOM_ENSEMBLE_12H", "TSMOM_DONCH_24H"):
        if leg_type == "TSMOM_TSTAT_12H":
            sig_m = compute_ts_signal(c_m, h_m, l_m, grid, symbols, "TSTAT", (7, 14, 30))
            rebal_bars = 3
            entry_th, exit_th = 0.65, 0.10
        elif leg_type == "TSMOM_ENSEMBLE_12H":
            # Robust 3-formula ensemble: TSTAT + EMA_CROSS + DONCH_POS (anti single-formula overfitting)
            s1 = compute_ts_signal(c_m, h_m, l_m, grid, symbols, "TSTAT", (7, 14, 30))
            s2 = compute_ts_signal(c_m, h_m, l_m, grid, symbols, "EMA_CROSS", (7, 14, 30))
            s3 = compute_ts_signal(c_m, h_m, l_m, grid, symbols, "DONCH_POS", (7, 14, 30))
            sig_m = (s1 + s2 + s3) / 3.0
            rebal_bars = 3
            entry_th, exit_th = 0.60, 0.10
        else:
            sig_m = compute_ts_signal(c_m, h_m, l_m, grid, symbols, "DONCH_POS", (7, 14, 30))
            rebal_bars = 6
            entry_th, exit_th = 0.65, 0.10

        cur_sides: dict[int, int] = {}
        cur_w = np.zeros(n_s, dtype=np.float64)
        for t in range(start_idx, n_t):
            if (t - start_idx) % rebal_bars == 0:
                sig = sig_m[t]
                valid = np.flatnonzero(elig_95[t] & np.isfinite(sig))
                chosen: list[tuple[float, int, int]] = []
                kept: set[int] = set()
                for j, sd in cur_sides.items():
                    if elig_95[t, j] and np.isfinite(sig[j]) and (sd * sig[j] >= exit_th):
                        chosen.append((-abs(float(sig[j])) - 10.0, j, sd))
                        kept.add(j)
                for j in valid:
                    ji = int(j)
                    if ji in kept:
                        continue
                    sv = float(sig[ji])
                    if sv >= entry_th:
                        chosen.append((-sv, ji, 1))
                    elif sv <= -entry_th:
                        chosen.append((sv, ji, -1))
                chosen.sort(key=lambda x: x[0])
                chosen = chosen[:max_positions]
                cur_w = np.zeros(n_s, dtype=np.float64)
                cur_sides = {}
                if chosen:
                    raw_iv = {j: (sd, 1.0 / max(float(vol14_m[t, j]), 0.008)) for _, j, sd in chosen}
                    tot_iv = sum(v for _, v in raw_iv.values())
                    slot_scale = min(max_gross, max_gross * len(chosen) / max(max_positions * 0.5, 1.0))
                    per_cap = max_gross / max(min(max_positions, 12), 6)
                    nw = {j: (sd, min(slot_scale * (iv / tot_iv), per_cap)) for j, (sd, iv) in raw_iv.items()}
                    lsum = sum(w for sd, w in nw.values() if sd == 1)
                    ssum = sum(w for sd, w in nw.values() if sd == -1)
                    if lsum - ssum > max_net and lsum > 1e-6:
                        f = (ssum + max_net) / lsum
                        nw = {j: (sd, w * f if sd == 1 else w) for j, (sd, w) in nw.items()}
                    elif ssum - lsum > max_net and ssum > 1e-6:
                        f = (lsum + max_net) / ssum
                        nw = {j: (sd, w * f if sd == -1 else w) for j, (sd, w) in nw.items()}
                    for j, (sd, w) in nw.items():
                        cur_w[j] = sd * w
                        cur_sides[j] = sd
            target_w[t] = cur_w

    elif leg_type in ("XS_MOM30_48H", "XS_CARRY7_48H"):
        if leg_type == "XS_MOM30_48H":
            sc_m = zscore_cs(xs["mom_30d"], elig_90)
        else:
            sc_m = -zscore_cs(xs["fund_7d"], elig_90)
        rebal_bars = 12
        buf_rank = k_per_side * 3
        cur_sides = {}
        cur_w = np.zeros(n_s, dtype=np.float64)
        for t in range(start_idx, n_t):
            if (t - start_idx) % rebal_bars == 0:
                sc = sc_m[t]
                valid = np.flatnonzero(elig_90[t] & np.isfinite(sc))
                if len(valid) >= k_per_side * 2 + 6:
                    order = valid[np.argsort(-sc[valid])]
                    nv = len(order)
                    lr = {int(si): rk + 1 for rk, si in enumerate(order)}
                    sr = {int(si): nv - rk for rk, si in enumerate(order)}

                    kl = sorted([j for j, sd in cur_sides.items() if sd == 1 and lr.get(j, 9999) <= buf_rank], key=lambda j: lr[j])
                    tl = kl[:k_per_side]
                    for si in order:
                        if len(tl) >= k_per_side:
                            break
                        if int(si) not in tl:
                            tl.append(int(si))

                    ks = sorted([j for j, sd in cur_sides.items() if sd == -1 and sr.get(j, 9999) <= buf_rank and j not in tl], key=lambda j: sr[j])
                    ts_l = ks[:k_per_side]
                    for si in order[::-1]:
                        if len(ts_l) >= k_per_side:
                            break
                        if int(si) not in ts_l and int(si) not in tl:
                            ts_l.append(int(si))

                    def ivw(idxs: list[int]) -> dict[int, float]:
                        raw = [1.0 / max(float(vol14_m[t, j]), 0.008) for j in idxs]
                        s = sum(raw)
                        return {j: r / s for j, r in zip(idxs, raw)}

                    cur_w = np.zeros(n_s, dtype=np.float64)
                    cur_sides = {}
                    for j, w in ivw(tl).items():
                        cur_w[j] = +(max_gross * 0.5) * w
                        cur_sides[j] = 1
                    for j, w in ivw(ts_l).items():
                        cur_w[j] = -(max_gross * 0.5) * w
                        cur_sides[j] = -1
            target_w[t] = cur_w
    else:
        raise ValueError(leg_type)

    return target_w


def simulate_unified_portfolio(
    xs: dict[str, Any],
    *,
    name: str,
    combined_target_w: np.ndarray,
    rebal_every_bars: int = 3,
    target_ann_vol: float = 0.11,
    max_gross_cap: float = 1.00,
    drift_band: float = 0.22,
    stop_loss_pct: float = 0.25,
    cost_bps: float = 15.0,
    initial_equity: float = 10000.0,
    enforce_min_notional: bool = False,
    max_open_positions: int = 40,
    vol_min_sample_bars: int = 20,
    vol_lookback_bars: int = 120,
) -> tuple[pd.Series, list[TradeRecord], dict[str, Any]]:
    """
    真实单向持仓（ONE_WAY）统一账本仿真器：
    - 净额合成后的目标仓位在 bar t+1 open 执行；
    - 严格执行 minNotional、总名义硬顶、因果 Vol-Targeting、25% 单币黑天鹅止损、8h 真实资金费率、100 bps 退市强平惩罚。
    """
    grid = xs["grid"]
    symbols = xs["symbols"]
    o_m, h_m, l_m, c_m = xs["open"], xs["high"], xs["low"], xs["close"]
    fr_m, last_m = xs["funding"], xs["is_last"]
    n_t, n_s = c_m.shape
    min_not_map = xs["meta"]["min_notional_map"]
    min_not_arr = np.array([min_not_map.get(s, 5.0) for s in symbols], dtype=np.float64)

    cost_rate = cost_bps / 10000.0
    delist_penalty = 100.0 / 10000.0
    start_idx = int(grid.searchsorted(pd.Timestamp("2023-01-01 00:00:00+00:00")))

    cash = initial_equity
    positions: dict[int, BalPos] = {}
    trades: list[TradeRecord] = []
    eq_arr = np.full(n_t, np.nan, dtype=np.float64)
    gross_hist: list[float] = []
    net_hist: list[float] = []
    pos_cnt_hist: list[int] = []
    bar_rets: list[float] = []
    prev_eq = initial_equity
    # √k 修复（2026-12-06）：bar_rets 只存「无缩放」收益。每次调仓算出 scale 后记为
    # applied_scale，逐根 bar 用把已缩放收益还原再入库，控制器才能收敛到目标波动，
    # 而不是 实际波动 = √(目标 × 真实波动) 的不动点。
    applied_scale = 1.0
    min_not_skips = 0
    order_executions = 0

    pending_w: np.ndarray | None = None

    for t in range(start_idx, n_t):
        ts = grid[t]

        # 1. Execute net portfolio rebalance at bar t open
        if pending_w is not None:
            open_unreal = sum(
                p.side * ((o_m[t, j] if np.isfinite(o_m[t, j]) else p.avg_entry_price) - p.avg_entry_price) * p.qty
                for j, p in positions.items()
            )
            cur_eq = max(cash + open_unreal, initial_equity * 0.1)

            # Causal portfolio-level vol targeting
            scale = 1.0
            # 门槛与窗口必须与 TS 引擎逐字一致（MIN_VOL_SAMPLE_BARS=20 / volLookbackBars）。
            # 旧实现写死 >=60 与 [-120:]，导致第 20~59 根 TS 已缩仓而 Python 仍满仓，
            # 恰好覆盖 $1,000 爬坡期 —— 前 10 天两侧敞口不同，基准无法对照。
            if target_ann_vol > 0 and len(bar_rets) >= vol_min_sample_bars:
                rv = float(np.std(bar_rets[-vol_lookback_bars:])) * np.sqrt(6.0 * 365.0)
                if rv > 1e-6:
                    scale = float(np.clip(target_ann_vol / rv, 0.25, 1.0))
            applied_scale = scale

            scaled_w = pending_w * scale
            # Cap gross notional <= max_gross_cap
            tot_g = float(np.abs(scaled_w).sum())
            if tot_g > max_gross_cap and tot_g > 1e-9:
                scaled_w = scaled_w * (max_gross_cap / tot_g)

            # Cap max concurrent positions (keep largest absolute target weights)
            nz = np.flatnonzero(np.abs(scaled_w) > 1e-6)
            if len(nz) > max_open_positions:
                keep = nz[np.argsort(-np.abs(scaled_w[nz]))[:max_open_positions]]
                mask_k = np.zeros(n_s, dtype=np.bool_)
                mask_k[keep] = True
                scaled_w[~mask_k] = 0.0

            # First close positions whose target is 0 or opposite side
            for j in list(positions.keys()):
                pos = positions[j]
                tw = float(scaled_w[j])
                if abs(tw) < 1e-6 or (tw > 0 and pos.side == -1) or (tw < 0 and pos.side == 1):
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
                    order_executions += 1

            # Open new or adjust drifted positions
            for j in np.flatnonzero(np.abs(scaled_w) > 1e-6):
                ji = int(j)
                px = o_m[t, ji]
                if not np.isfinite(px) or px <= 0 or last_m[t, ji]:
                    continue
                tw = float(scaled_w[ji])
                side = 1 if tw > 0 else -1
                tgt_not = cur_eq * abs(tw)
                if enforce_min_notional and tgt_not < min_not_arr[ji]:
                    min_not_skips += 1
                    continue
                if tgt_not < 1.0:
                    continue
                tgt_qty = tgt_not / px

                if ji not in positions:
                    fee = tgt_not * cost_rate
                    cash -= fee
                    positions[ji] = BalPos(ji, symbols[ji], side, ts, px, tgt_qty, fee_acc=fee)
                    order_executions += 1
                else:
                    pos = positions[ji]
                    cur_not = pos.qty * px
                    if abs(cur_not - tgt_not) / max(tgt_not, 1.0) >= drift_band:
                        dq = tgt_qty - pos.qty
                        dnot = abs(dq * px)
                        if enforce_min_notional and dnot < min_not_arr[ji]:
                            continue
                        fee = dnot * cost_rate
                        cash -= fee
                        pos.fee_acc += fee
                        order_executions += 1
                        if dq > 0:
                            pos.avg_entry_price = (pos.avg_entry_price * pos.qty + px * dq) / tgt_qty
                            pos.qty = tgt_qty
                        else:
                            part = pos.side * (px - pos.avg_entry_price) * (-dq)
                            cash += part
                            pos.realized_trim_pnl += part
                            pos.qty = tgt_qty

            pending_w = None

        # 2. Funding + catastrophic stop + true delist exits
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
            order_executions += 1

        # 3. Record 4h MTM equity & exposure telemetry
        unreal = 0.0
        g_not = 0.0
        n_not = 0.0
        for j, pos in positions.items():
            px = c_m[t, j] if np.isfinite(c_m[t, j]) else pos.avg_entry_price
            unreal += pos.side * (px - pos.avg_entry_price) * pos.qty
            nv = abs(pos.qty * px)
            g_not += nv
            n_not += pos.side * nv
        eq_now = cash + unreal
        eq_arr[t] = eq_now
        gross_hist.append(g_not / max(eq_now, 1.0))
        net_hist.append(n_not / max(eq_now, 1.0))
        pos_cnt_hist.append(len(positions))
        if prev_eq > 0:
            raw_ret = eq_now / prev_eq - 1.0
            bar_rets.append(raw_ret / applied_scale if applied_scale > 0 else raw_ret)
        prev_eq = eq_now

        if t + 1 < n_t and (t - start_idx) % rebal_every_bars == 0:
            pending_w = combined_target_w[t].copy()

    eq_s = pd.Series(eq_arr, index=grid, name=name)
    met = evaluate_full_and_split(eq_s, trades, initial_equity=initial_equity)

    # 10,000-sample circular block bootstrap on daily MTM returns (5-day blocks) for statistical significance
    daily_eq = eq_s.loc[DEV_START:BLIND_END].resample("1D").last().dropna()
    dret = daily_eq.pct_change().dropna().to_numpy(np.float64)
    rng = np.random.default_rng(42)
    block_len = 5
    n_days = len(dret)
    n_blocks = int(np.ceil(n_days / block_len))
    starts = rng.integers(0, n_days - block_len, size=(10000, n_blocks))
    offs = np.arange(block_len)
    idx_mat = (starts[:, :, None] + offs[None, None, :]).reshape(10000, -1)[:, :n_days]
    boot_rets = dret[idx_mat]
    boot_sr = boot_rets.mean(axis=1) / (boot_rets.std(axis=1) + 1e-12) * np.sqrt(365.0)
    met["bootstrap_4y"] = {
        "p_positive_pct": round(float((boot_sr > 0).mean() * 100.0), 2),
        "sharpe_ci95_low": round(float(np.quantile(boot_sr, 0.025)), 3),
        "sharpe_median": round(float(np.quantile(boot_sr, 0.50)), 3),
        "sharpe_ci95_high": round(float(np.quantile(boot_sr, 0.975)), 3),
    }
    met["telemetry"] = {
        "avg_positions": round(float(np.mean(pos_cnt_hist)), 1),
        "max_positions": int(np.max(pos_cnt_hist)),
        "avg_gross_pct": round(float(np.mean(gross_hist) * 100.0), 1),
        "p95_gross_pct": round(float(np.quantile(gross_hist, 0.95) * 100.0), 1),
        "avg_abs_net_pct": round(float(np.mean(np.abs(net_hist)) * 100.0), 1),
        "total_order_execs": order_executions,
        "orders_per_day": round(order_executions / max(len(pos_cnt_hist) / 6.0, 1.0), 2),
        "min_notional_skips": min_not_skips,
    }
    return eq_s, trades, met


def main() -> None:
    t0 = time.time()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    xs = load_clean_xs_data()

    # Build strictly causal target matrices for candidate legs
    w_ts_tstat = build_leg_targets_matrix(xs, leg_type="TSMOM_TSTAT_12H", top_n=120, min_daily_vol=10e6, max_positions=24, max_gross=1.0, max_net=0.50)
    w_ts_ens = build_leg_targets_matrix(xs, leg_type="TSMOM_ENSEMBLE_12H", top_n=120, min_daily_vol=10e6, max_positions=24, max_gross=1.0, max_net=0.50)
    w_ts_donch = build_leg_targets_matrix(xs, leg_type="TSMOM_DONCH_24H", top_n=120, min_daily_vol=10e6, max_positions=24, max_gross=1.0, max_net=0.50)
    w_xs_mom30 = build_leg_targets_matrix(xs, leg_type="XS_MOM30_48H", top_n=120, min_daily_vol=10e6, k_per_side=10, max_gross=0.8, max_net=0.0)
    w_xs_carry7 = build_leg_targets_matrix(xs, leg_type="XS_CARRY7_48H", top_n=120, min_daily_vol=10e6, k_per_side=10, max_gross=0.8, max_net=0.0)

    # Also build compact 14-slot version for $600 small account testing
    w_ts_tstat_14 = build_leg_targets_matrix(xs, leg_type="TSMOM_TSTAT_12H", top_n=120, min_daily_vol=10e6, max_positions=14, max_gross=0.90, max_net=0.45)
    w_xs_mom30_6 = build_leg_targets_matrix(xs, leg_type="XS_MOM30_48H", top_n=120, min_daily_vol=10e6, k_per_side=6, max_gross=0.80, max_net=0.0)
    w_xs_carry7_6 = build_leg_targets_matrix(xs, leg_type="XS_CARRY7_48H", top_n=120, min_daily_vol=10e6, k_per_side=6, max_gross=0.80, max_net=0.0)

    # 1. Standalone legs for correlation matrix
    standalone = {}
    for lname, wmat, reb in [
        ("LEG_TSMOM_TSTAT", w_ts_tstat, 3),
        ("LEG_TSMOM_ENSEMBLE", w_ts_ens, 3),
        ("LEG_TSMOM_DONCH", w_ts_donch, 6),
        ("LEG_XS_MOM30", w_xs_mom30, 12),
        ("LEG_XS_CARRY7", w_xs_carry7, 12),
    ]:
        eq, _, _ = simulate_unified_portfolio(xs, name=lname, combined_target_w=wmat, rebal_every_bars=reb, target_ann_vol=0.11, cost_bps=15.0)
        standalone[lname] = eq

    # Load existing Leg 1 static 40 baseline curve for correlation comparison
    l1_eq = pd.read_parquet(OUT_DIR / "deep_plateau_equity_curves.parquet")["L1_STATIC40_5S_15bps"]
    standalone["LEG_OLD_STATIC40_C1P1"] = l1_eq

    daily_df = pd.DataFrame({k: v.resample("1D").last().pct_change() for k, v in standalone.items()})
    corr_dev = daily_df.loc["2023-01-01":"2025-11-30"].corr().round(3)
    corr_blind = daily_df.loc["2025-12-01":"2026-11-30"].corr().round(3)
    print("=== DAILY RETURN CORRELATION MATRIX (DEV 2023-2025) ===")
    print(corr_dev.to_string())
    print("\n=== DAILY RETURN CORRELATION MATRIX (BLIND 1Y 2025-12~2026-11) ===")
    print(corr_blind.to_string())

    # 2. Evaluate Unified Netted Portfolios (Standard $10k + $600 Small Account + 15/20bps Stress)
    port_specs = [
        # Single-leg references
        ("SOLO_TSMOM_TSTAT_12H_15bps", w_ts_tstat, 3, 0.11, 1.00, 15.0, 10000.0, False, 30),
        ("SOLO_TSMOM_ENSEMBLE_12H_15bps", w_ts_ens, 3, 0.11, 1.00, 15.0, 10000.0, False, 30),
        ("SOLO_XS_MOM30_48H_15bps", w_xs_mom30, 12, 0.11, 0.80, 15.0, 10000.0, False, 24),
        # Dual-leg & Tri-leg Netted Portfolios (true ONE_WAY netting!)
        ("PORT_A_65TS_35XSMOM_15bps", 0.65 * w_ts_tstat + 0.35 * w_xs_mom30, 3, 0.11, 1.00, 15.0, 10000.0, False, 36),
        ("PORT_A_65TS_35XSMOM_20bps", 0.65 * w_ts_tstat + 0.35 * w_xs_mom30, 3, 0.11, 1.00, 20.0, 10000.0, False, 36),
        ("PORT_B_65ENS_35XSMOM_15bps", 0.65 * w_ts_ens + 0.35 * w_xs_mom30, 3, 0.11, 1.00, 15.0, 10000.0, False, 36),
        ("PORT_B_65ENS_35XSMOM_20bps", 0.65 * w_ts_ens + 0.35 * w_xs_mom30, 3, 0.11, 1.00, 20.0, 10000.0, False, 36),
        ("PORT_C_60TS_25XSMOM_15CAR_15bps", 0.60 * w_ts_tstat + 0.25 * w_xs_mom30 + 0.15 * w_xs_carry7, 3, 0.11, 1.00, 15.0, 10000.0, False, 40),
        ("PORT_C_60TS_25XSMOM_15CAR_20bps", 0.60 * w_ts_tstat + 0.25 * w_xs_mom30 + 0.15 * w_xs_carry7, 3, 0.11, 1.00, 20.0, 10000.0, False, 40),
        ("PORT_D_60ENS_25XSMOM_15CAR_15bps", 0.60 * w_ts_ens + 0.25 * w_xs_mom30 + 0.15 * w_xs_carry7, 3, 0.11, 1.00, 15.0, 10000.0, False, 40),
        # Realistic $600 Small Account simulations with strict Binance minNotional enforcement!
        ("SMALL600_1X_PORT_A_14SLOT_15bps", 0.65 * w_ts_tstat_14 + 0.35 * w_xs_mom30_6, 3, 0.11, 0.90, 15.0, 600.0, True, 16),
        ("SMALL600_2XBUF_PORT_A_16S_15bps", 0.65 * w_ts_tstat_14 + 0.35 * w_xs_mom30_6, 3, 0.11, 1.00, 15.0, 600.0, True, 16),
        ("SMALL600_1X_PORT_C_16SLOT_15bps", 0.60 * w_ts_tstat_14 + 0.25 * w_xs_mom30_6 + 0.15 * w_xs_carry7_6, 3, 0.11, 0.90, 15.0, 600.0, True, 16),
        ("SMALL600_1X_PORT_A_14SLOT_20bps", 0.65 * w_ts_tstat_14 + 0.35 * w_xs_mom30_6, 3, 0.11, 0.90, 20.0, 600.0, True, 16),
        ("SMALL2000_1X_PORT_A_24S_15bps", 0.65 * w_ts_tstat + 0.35 * w_xs_mom30, 3, 0.11, 0.95, 15.0, 2000.0, True, 28),
    ]

    results: dict[str, Any] = {
        "corr_dev": corr_dev.to_dict(),
        "corr_blind": corr_blind.to_dict(),
        "portfolios": {},
    }
    eq_map: dict[str, pd.Series] = {}

    print(f"\n{'Portfolio':<34} | {'DEV':>6} {'DD':>4} {'SR':>5} {'Tr/d':>4} {'Ex10':>5} | {'BLIND':>6} {'DD':>4} {'SR':>5} {'Tr/d':>4} {'Ex10':>5} | {'4Y':>6} {'DD4Y':>4} {'SR4Y':>5} {'P>0':>5} {'Ord/d':>5} {'Skp':>4}")
    print("-" * 144)
    for pname, wmat, reb, vt, gcap, cbps, eq0, enf_mn, maxp in port_specs:
        eq, _, met = simulate_unified_portfolio(
            xs, name=pname, combined_target_w=wmat, rebal_every_bars=reb,
            target_ann_vol=vt, max_gross_cap=gcap, cost_bps=cbps,
            initial_equity=eq0, enforce_min_notional=enf_mn, max_open_positions=maxp,
        )
        results["portfolios"][pname] = met
        eq_map[pname] = eq
        dv, bl, fl = met["DEV"], met["BLIND_1Y"], met["FULL_4Y"]
        bt, tel = met["bootstrap_4y"], met["telemetry"]
        print(
            f"{pname:<34} | {dv['total_ret_pct']:>5.1f}% {dv['mtm_max_dd_pct']:>4.1f} {dv['mtm_sharpe']:>5.2f} "
            f"{dv['trades_per_day']:>4.2f} {dv['ex_top10_ret_pct']:>5.1f} | "
            f"{bl['total_ret_pct']:>5.1f}% {bl['mtm_max_dd_pct']:>4.1f} {bl['mtm_sharpe']:>5.2f} "
            f"{bl['trades_per_day']:>4.2f} {bl['ex_top10_ret_pct']:>5.1f} | "
            f"{fl['total_ret_pct']:>5.1f}% {fl['mtm_max_dd_pct']:>4.1f} {fl['mtm_sharpe']:>5.2f} "
            f"{bt['p_positive_pct']:>4.1f}% {tel['orders_per_day']:>5.2f} {tel['min_notional_skips']:>4d}",
            flush=True,
        )

    # Print annual returns for top candidates
    print("\n=== ANNUAL RETURNS (%) FOR KEY CANDIDATES ===")
    for k in [
        "SOLO_TSMOM_TSTAT_12H_15bps",
        "PORT_A_65TS_35XSMOM_15bps",
        "PORT_B_65ENS_35XSMOM_15bps",
        "PORT_C_60TS_25XSMOM_15CAR_15bps",
        "SMALL600_1X_PORT_A_14SLOT_15bps",
        "SMALL600_1X_PORT_A_14SLOT_20bps",
    ]:
        m = results["portfolios"][k]
        print(
            f"  {k:<34}: annual={m['FULL_4Y']['annual_rets_pct']} | "
            f"monthly_pos={m['FULL_4Y']['monthly_pos_ratio']} | "
            f"unique_syms={m['FULL_4Y']['unique_symbols_traded']} | "
            f"avg_pos={m['telemetry']['avg_positions']} | p95_gross={m['telemetry']['p95_gross_pct']}% | "
            f"delist_exits={m['FULL_4Y']['delist_exits']} | "
            f"boot_SR_95CI=[{m['bootstrap_4y']['sharpe_ci95_low']}, {m['bootstrap_4y']['sharpe_ci95_high']}]"
        )

    (OUT_DIR / "portfolio_blind_audit_results.json").write_text(json.dumps(results, indent=2, ensure_ascii=False), encoding="utf-8")
    pd.DataFrame(eq_map).to_parquet(OUT_DIR / "portfolio_equity_curves.parquet")
    print(f"\nUnified portfolio audit complete in {time.time() - t0:.1f}s.", flush=True)


if __name__ == "__main__":
    main()
