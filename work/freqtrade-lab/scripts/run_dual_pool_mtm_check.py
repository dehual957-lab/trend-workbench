"""
执行层升级专项实证脚本（run_dual_pool_mtm_check.py）：
1. 精确复现现网 `CORE16 (1x, cap=30%)` vs 升级版 `CORE16 (1x, cap=60%)` 与 `OOS24 (纯4h C1+P1, 3槽/5槽)`，
   导出逐笔交易并用本地真实 1h OHLCV 重建 **逐小时盯市（Hourly Mark-to-Market, MTM）权益曲线**；
2. 量化对比 **已实现回撤 vs 真实逐小时 MTM 回撤** 及 MTM Sharpe，回答红队关于“已实现 Sharpe/DD 乐观偏差”的追问；
3. 模拟 **单账户逻辑双池（CORE16 + OOS24_4H）联合组合**：
   - 计算两池日/小时收益相关性、Top-10 利润集中度改善幅度、极端同时持仓数、同小时最大同时浮亏与 MTM 回撤；
   - 对比 `单池 CORE16` vs `双池 50/50 风险预算` vs `双池 0.75%/0.75%` vs `黄灯自动半仓降档（MTM DD>=10% 触发 0.5x, 回撤收复至 <=5% 或创局部新高复档）` 的真实风控效果！
"""

from __future__ import annotations

import json
import math
import sys
import tempfile
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

LAB_ROOT = Path(__file__).resolve().parent.parent
USER_DATA = LAB_ROOT / "user_data"
DATA_DIR = USER_DATA / "data" / "binance" / "futures"
EXP_DIR = USER_DATA / "experiments"

sys.path.insert(0, str(Path(__file__).resolve().parent))
import lab_runner as lr


def run_and_get_trades(
    name: str,
    pairs: list[str],
    max_open_trades: int,
    env_overrides: dict[str, str],
    timerange: str = "20231204-20261130",
    fee_bps: float = 12.0,
    wallet: float = 600.0,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """运行 Freqtrade 并返回 (summary, raw_trades)。"""
    ft_exe = lr.resolve_freqtrade_exe()
    base_cfg = json.loads(lr.BASE_BINANCE_CFG.read_text(encoding="utf-8"))
    base_cfg["exchange"]["pair_whitelist"] = pairs
    base_cfg["max_open_trades"] = max_open_trades
    base_cfg["dry_run_wallet"] = wallet
    base_cfg["fee"] = fee_bps / 10000.0
    base_cfg["stake_amount"] = "unlimited"

    with tempfile.TemporaryDirectory(prefix=f"ft_mtm_{name}_") as td:
        td_path = Path(td)
        cfg_path = td_path / "config.json"
        cfg_path.write_text(json.dumps(base_cfg, indent=2), encoding="utf-8")

        import os, subprocess

        env = os.environ.copy()
        for k, v in env_overrides.items():
            env[k] = str(v)

        cmd = [
            ft_exe,
            "backtesting",
            "--config",
            str(cfg_path),
            "--userdir",
            str(USER_DATA),
            "--strategy-path",
            str(lr.STRAT_DIR),
            "--strategy",
            "Adaptive3DRouterStrategy",
            "--timeframe",
            "1h",
            "--timerange",
            timerange,
            "--export",
            "trades",
            "--backtest-directory",
            str(td_path),
        ]
        res = subprocess.run(cmd, env=env, capture_output=True, text=True)
        if res.returncode != 0:
            raise RuntimeError(f"Backtest {name} failed:\n{res.stderr[-800:]}")
        zips = sorted(td_path.glob("backtest-result-*.zip"))
        if not zips:
            raise RuntimeError(f"No zip produced for {name}")
        zip_path = zips[-1]
        summary = lr.parse_freqtrade_backtest_zip(zip_path, wallet, timerange)
        with zipfile.ZipFile(zip_path, "r") as zf:
            jnames = [
                n for n in zf.namelist()
                if n.endswith(".json") and not n.endswith("_config.json") and not n.endswith(".meta.json")
            ]
            raw = json.loads(zf.read(jnames[0]).decode("utf-8"))
        skey = next(iter(raw["strategy"].keys()))
        trades = raw["strategy"][skey].get("trades", [])
        return summary, trades


def load_close_matrix(pairs: list[str], start_utc: str, end_utc: str) -> pd.DataFrame:
    """加载所有涉及币种的 1h 收盘价矩阵（用于精确重建逐小时 MTM 浮盈浮亏）。"""
    series_map = {}
    for pair in pairs:
        slug = pair.replace("/", "_").replace(":", "_")
        fpath = DATA_DIR / f"{slug}-1h-futures.feather"
        if not fpath.exists():
            continue
        df = pd.read_feather(fpath)[["date", "close", "low", "high"]].copy()
        df["date"] = pd.to_datetime(df["date"], utc=True)
        df = df[(df["date"] >= start_utc) & (df["date"] <= end_utc)].set_index("date")
        series_map[pair] = df["close"]
    mat = pd.DataFrame(series_map).sort_index().ffill()
    return mat


def reconstruct_hourly_mtm(
    trades: list[dict[str, Any]],
    close_mat: pd.DataFrame,
    initial_wallet: float = 600.0,
    scale: float = 1.0,
) -> dict[str, Any]:
    """基于逐笔开平仓记录 + 1h 收盘价矩阵，重建逐小时已实现与逐小时盯市（MTM）净值曲线。"""
    idx = close_mat.index
    realized_delta = np.zeros(len(idx), dtype=np.float64)
    unrealized_arr = np.zeros(len(idx), dtype=np.float64)
    open_cnt_arr = np.zeros(len(idx), dtype=np.int32)
    long_cnt_arr = np.zeros(len(idx), dtype=np.int32)
    short_cnt_arr = np.zeros(len(idx), dtype=np.int32)
    notional_arr = np.zeros(len(idx), dtype=np.float64)

    close_np = {col: close_mat[col].to_numpy(dtype=np.float64) for col in close_mat.columns}
    idx_ns = idx.asi8

    for t in trades:
        pair = t["pair"]
        if pair not in close_np:
            continue
        open_ts = pd.Timestamp(t["open_date"])
        close_ts = pd.Timestamp(t["close_date"])
        if open_ts.tzinfo is None:
            open_ts = open_ts.tz_localize("UTC")
        if close_ts.tzinfo is None:
            close_ts = close_ts.tz_localize("UTC")

        i0 = int(np.searchsorted(idx_ns, open_ts.value, side="left"))
        i1 = int(np.searchsorted(idx_ns, close_ts.value, side="left"))
        i0 = min(max(i0, 0), len(idx) - 1)
        i1 = min(max(i1, i0), len(idx) - 1)

        pnl_abs = float(t.get("profit_abs", 0.0)) * scale
        stake = float(t.get("stake_amount", 0.0)) * scale
        lev = float(t.get("leverage", 1.0))
        notional = stake * lev
        open_rate = float(t.get("open_rate", 0.0))
        is_short = bool(t.get("is_short", False))

        realized_delta[i1] += pnl_abs
        if i1 > i0 and open_rate > 0 and notional > 0:
            px = close_np[pair][i0:i1]
            if is_short:
                upnl = notional * (open_rate - px) / open_rate
            else:
                upnl = notional * (px - open_rate) / open_rate
            unrealized_arr[i0:i1] += np.nan_to_num(upnl, nan=0.0)
            open_cnt_arr[i0:i1] += 1
            if is_short:
                short_cnt_arr[i0:i1] += 1
            else:
                long_cnt_arr[i0:i1] += 1
            notional_arr[i0:i1] += notional

    realized_eq = initial_wallet + np.cumsum(realized_delta)
    mtm_eq = realized_eq + unrealized_arr

    # Realized & MTM drawdown
    r_peak = np.maximum.accumulate(realized_eq)
    r_dd_pct = float(np.max((r_peak - realized_eq) / np.maximum(r_peak, 1e-9)) * 100.0)
    m_peak = np.maximum.accumulate(mtm_eq)
    m_dd_arr = (m_peak - mtm_eq) / np.maximum(m_peak, 1e-9) * 100.0
    m_dd_pct = float(np.max(m_dd_arr))
    worst_mtm_idx = int(np.argmax(m_dd_arr))

    # Daily MTM Sharpe (sample end-of-day UTC MTM equity)
    mtm_s = pd.Series(mtm_eq, index=idx).resample("1D").last().dropna()
    daily_ret = mtm_s.pct_change().dropna()
    mtm_sharpe = float(daily_ret.mean() / daily_ret.std(ddof=1) * math.sqrt(365.0)) if daily_ret.std(ddof=1) > 1e-12 else 0.0

    # Realized daily Sharpe
    real_s = pd.Series(realized_eq, index=idx).resample("1D").last().dropna()
    r_daily_ret = real_s.pct_change().dropna()
    real_sharpe = float(r_daily_ret.mean() / r_daily_ret.std(ddof=1) * math.sqrt(365.0)) if r_daily_ret.std(ddof=1) > 1e-12 else 0.0

    return {
        "final_profit_pct": round((realized_eq[-1] - initial_wallet) / initial_wallet * 100.0, 2),
        "realized_max_dd_pct": round(r_dd_pct, 2),
        "hourly_mtm_max_dd_pct": round(m_dd_pct, 2),
        "mtm_vs_realized_dd_ratio": round(m_dd_pct / max(r_dd_pct, 0.01), 2),
        "worst_mtm_dd_time": idx[worst_mtm_idx].isoformat(),
        "realized_daily_sharpe": round(real_sharpe, 3),
        "mtm_daily_sharpe": round(mtm_sharpe, 3),
        "max_concurrent_open": int(np.max(open_cnt_arr)),
        "max_same_dir_open": int(max(np.max(long_cnt_arr), np.max(short_cnt_arr))),
        "p95_notional_pct": round(float(np.percentile(notional_arr / initial_wallet * 100.0, 95)), 1),
        "max_notional_pct": round(float(np.max(notional_arr / initial_wallet * 100.0)), 1),
        "pct_hours_over_90pct_notional": round(float(np.mean(notional_arr > initial_wallet * 0.90) * 100.0), 2),
        "mtm_daily_returns": daily_ret,
        "mtm_eq_hourly": mtm_eq,
        "realized_eq_hourly": realized_eq,
    }


def simulate_yellow_degrade(
    trades_with_pool: list[dict[str, Any]],
    close_mat: pd.DataFrame,
    initial_wallet: float = 600.0,
    yellow_trigger_dd_pct: float = 10.0,
    recover_dd_pct: float = 5.0,
    yellow_risk_mult: float = 0.5,
    pause_c4_in_yellow: bool = True,
) -> dict[str, Any]:
    """
    因果模拟【绿/黄/红平滑降档 + 复档回滞（Hysteresis）】状态机：
    - 使用截至每笔开仓时刻的真实 MTM 回撤（由先前已开持仓实时重建）；
    - 当 MTM 回撤 >= yellow_trigger_dd_pct，进入 YELLOW：单笔风险 × yellow_risk_mult，可选停开 C4；
    - 仅当 MTM 回撤收复至 <= recover_dd_pct（或连续 3 笔平仓净盈利且回撤 < 8%）才恢复 GREEN，防抖动且防死锁。
    """
    sorted_tr = sorted(trades_with_pool, key=lambda x: x["open_date"])
    idx = close_mat.index
    idx_ns = idx.asi8
    close_np = {col: close_mat[col].to_numpy(dtype=np.float64) for col in close_mat.columns}

    # Incremental tracking of active trades for causal MTM check at each open timestamp
    active: list[dict[str, Any]] = []
    realized = initial_wallet
    peak_mtm = initial_wallet
    state = "GREEN"
    yellow_entries = 0
    c4_skipped = 0
    yellow_trades = 0
    scaled_trades: list[dict[str, Any]] = []
    recent_closed_pnls: list[float] = []

    for t in sorted_tr:
        open_ts = pd.Timestamp(t["open_date"])
        if open_ts.tzinfo is None:
            open_ts = open_ts.tz_localize("UTC")
        i_open = int(np.searchsorted(idx_ns, open_ts.value, side="left"))
        i_open = min(max(i_open, 0), len(idx) - 1)

        # Settle trades closed <= open_ts
        still_active = []
        for a in active:
            if a["close_ts"] <= open_ts:
                realized += a["scaled_pnl"]
                recent_closed_pnls.append(a["scaled_pnl"])
            else:
                still_active.append(a)
        active = still_active

        # Compute current causal MTM equity
        upnl_now = 0.0
        for a in active:
            if a["pair"] in close_np and a["open_rate"] > 0:
                px = close_np[a["pair"]][i_open]
                if np.isfinite(px):
                    if a["is_short"]:
                        upnl_now += a["scaled_notional"] * (a["open_rate"] - px) / a["open_rate"]
                    else:
                        upnl_now += a["scaled_notional"] * (px - a["open_rate"]) / a["open_rate"]

        mtm_now = realized + upnl_now
        if mtm_now > peak_mtm:
            peak_mtm = mtm_now
        dd_now = (peak_mtm - mtm_now) / max(peak_mtm, 1e-9) * 100.0

        # State transitions with hysteresis
        if state == "GREEN" and dd_now >= yellow_trigger_dd_pct:
            state = "YELLOW"
            yellow_entries += 1
        elif state == "YELLOW":
            # Hysteresis recovery: DD <= recover_dd_pct OR last 3 trades net positive & DD <= 8%
            if dd_now <= recover_dd_pct or (
                len(recent_closed_pnls) >= 3
                and sum(recent_closed_pnls[-3:]) > 0
                and dd_now <= (yellow_trigger_dd_pct - 2.0)
            ):
                state = "GREEN"

        tag = str(t.get("enter_tag") or "")
        is_c4 = tag.startswith("C4")
        if state == "YELLOW" and pause_c4_in_yellow and is_c4:
            c4_skipped += 1
            continue

        mult = yellow_risk_mult if state == "YELLOW" else 1.0
        if state == "YELLOW":
            yellow_trades += 1

        t_copy = dict(t)
        t_copy["profit_abs"] = float(t["profit_abs"]) * mult
        t_copy["stake_amount"] = float(t["stake_amount"]) * mult
        scaled_trades.append(t_copy)

        close_ts = pd.Timestamp(t["close_date"])
        if close_ts.tzinfo is None:
            close_ts = close_ts.tz_localize("UTC")
        active.append({
            "pair": t["pair"],
            "open_rate": float(t["open_rate"]),
            "is_short": bool(t["is_short"]),
            "scaled_notional": float(t["stake_amount"]) * float(t.get("leverage", 1.0)) * mult,
            "scaled_pnl": float(t["profit_abs"]) * mult,
            "close_ts": close_ts,
        })

    mtm_stats = reconstruct_hourly_mtm(scaled_trades, close_mat, initial_wallet=initial_wallet, scale=1.0)
    return {
        "final_profit_pct": mtm_stats["final_profit_pct"],
        "realized_max_dd_pct": mtm_stats["realized_max_dd_pct"],
        "hourly_mtm_max_dd_pct": mtm_stats["hourly_mtm_max_dd_pct"],
        "mtm_daily_sharpe": mtm_stats["mtm_daily_sharpe"],
        "realized_daily_sharpe": mtm_stats["realized_daily_sharpe"],
        "trades_executed": len(scaled_trades),
        "yellow_entries": yellow_entries,
        "yellow_trades": yellow_trades,
        "c4_skipped_in_yellow": c4_skipped,
    }


def main() -> None:
    cohorts = lr.load_universe_cohorts()
    live16 = cohorts["LIVE_16"]
    oos24 = cohorts["NEW_OOS_24"]
    all40 = sorted(set(live16 + oos24))

    print("[1/4] Running clean Freqtrade backtests for Live16 (cap30 vs cap60) & OOS24 (3S vs 5S)...")
    runs = {
        "LIVE16_1X_CAP30_CURRENT": (
            live16, 3,
            {
                "FT_USE_FEATURE_CACHE": "1",
                "FT_ROUTER_MODE": "ARCH_M2_CAUSAL",
                "FT_SUB_STRATS": "C1,P1,C4",
                "FT_RISK_PCT": "0.01",
                "FT_EQUITY_CAP_USD": "600",
                "FT_LEVERAGE": "1.0",
                "FT_MAX_SLOT_NOTIONAL_PCT": "0.30",
            },
        ),
        "LIVE16_1X_CAP60_UPGRADE": (
            live16, 3,
            {
                "FT_USE_FEATURE_CACHE": "1",
                "FT_ROUTER_MODE": "ARCH_M2_CAUSAL",
                "FT_SUB_STRATS": "C1,P1,C4",
                "FT_RISK_PCT": "0.01",
                "FT_EQUITY_CAP_USD": "600",
                "FT_LEVERAGE": "1.0",
                "FT_MAX_SLOT_NOTIONAL_PCT": "0.60",
            },
        ),
        "OOS24_C1P1_3S_CAP33": (
            oos24, 3,
            {
                "FT_USE_FEATURE_CACHE": "1",
                "FT_ROUTER_MODE": "UNIFORM_M2",
                "FT_SUB_STRATS": "C1,P1",
                "FT_RISK_PCT": "0.01",
                "FT_EQUITY_CAP_USD": "600",
                "FT_LEVERAGE": "1.0",
                "FT_MAX_SAME_DIR": "2",
                "FT_MAX_SLOT_NOTIONAL_PCT": "0.33",
            },
        ),
        "OOS24_C1P1_5S_CAP20": (
            oos24, 5,
            {
                "FT_USE_FEATURE_CACHE": "1",
                "FT_ROUTER_MODE": "UNIFORM_M2",
                "FT_SUB_STRATS": "C1,P1",
                "FT_RISK_PCT": "0.01",
                "FT_EQUITY_CAP_USD": "600",
                "FT_LEVERAGE": "1.0",
                "FT_MAX_SAME_DIR": "3",
                "FT_MAX_SLOT_NOTIONAL_PCT": "0.20",
            },
        ),
    }

    raw_results: dict[str, dict[str, Any]] = {}
    raw_trades: dict[str, list[dict[str, Any]]] = {}
    for name, (pairs, slots, env_ov) in runs.items():
        summ, tr = run_and_get_trades(name, pairs, slots, env_ov)
        raw_results[name] = summ
        raw_trades[name] = tr
        print(f"  {name}: ret={summ['total_profit_pct']}% dd={summ['max_dd_pct']}% sr={summ['sharpe_ann']} pf={summ['profit_factor']} tr={summ['trades']}")

    print("[2/4] Loading 1h OHLCV matrix for 40 coins to reconstruct exact Hourly MTM curves...")
    close_mat = load_close_matrix(all40, "2023-12-04T00:00:00Z", "2026-11-30T23:00:00Z")

    mtm_report: dict[str, Any] = {}
    for name, tr in raw_trades.items():
        m = reconstruct_hourly_mtm(tr, close_mat, initial_wallet=600.0, scale=1.0)
        mtm_report[name] = {k: v for k, v in m.items() if k not in ("mtm_daily_returns", "mtm_eq_hourly", "realized_eq_hourly")}
        mtm_report[name]["freqtrade_realized_dd_pct"] = raw_results[name]["max_dd_pct"]
        mtm_report[name]["top10_share_pct"] = raw_results[name]["top10_share_pct"]
        mtm_report[name]["_daily_ret"] = m["mtm_daily_returns"]

    print("[3/4] Simulating Logical Dual-Pool Combinations & Correlation + Yellow-Light Degrade Guard...")
    # Correlation between Pool 1 (LIVE16 cap60) and Pool 2 (OOS24 C1+P1 3S & 5S)
    r_p1 = mtm_report["LIVE16_1X_CAP60_UPGRADE"]["_daily_ret"]
    r_p2_3s = mtm_report["OOS24_C1P1_3S_CAP33"]["_daily_ret"]
    r_p2_5s = mtm_report["OOS24_C1P1_5S_CAP20"]["_daily_ret"]
    corr_3s = float(r_p1.corr(r_p2_3s))
    corr_5s = float(r_p1.corr(r_p2_5s))

    # Build dual-pool combinations on same $600 account
    # Combo A: 50/50 risk split (0.5% CORE16 + 0.5% OOS24_3S) -> total 6 slots (3+3)
    # Combo B: 60/40 risk split (0.6% CORE16 + 0.4% OOS24_5S) -> total 8 slots (3+5)
    # Combo C: Full 1%+1% on $600 (requires 2x buffer) -> total 6 slots (3+3)
    # Combo D: 0.7% CORE16 + 0.5% OOS24_3S (1.2% blended budget)
    def build_combo(tr1, s1, tr2, s2, label):
        combined = []
        for t in tr1:
            c = dict(t)
            c["profit_abs"] = float(t["profit_abs"]) * s1
            c["stake_amount"] = float(t["stake_amount"]) * s1
            c["pool"] = "CORE16"
            combined.append(c)
        for t in tr2:
            c = dict(t)
            c["profit_abs"] = float(t["profit_abs"]) * s2
            c["stake_amount"] = float(t["stake_amount"]) * s2
            c["pool"] = "OOS_4H"
            combined.append(c)
        m = reconstruct_hourly_mtm(combined, close_mat, initial_wallet=600.0, scale=1.0)
        pnls = sorted([float(x["profit_abs"]) for x in combined], reverse=True)
        tot_pnl = sum(pnls)
        top10_share = (sum(pnls[:10]) / tot_pnl * 100.0) if tot_pnl > 0 else 0.0
        out = {k: v for k, v in m.items() if k not in ("mtm_daily_returns", "mtm_eq_hourly", "realized_eq_hourly")}
        out["trades"] = len(combined)
        out["top10_share_pct"] = round(top10_share, 1)
        out["label"] = label
        return out, combined

    combos = {}
    c_50_50, tr_50_50 = build_combo(raw_trades["LIVE16_1X_CAP60_UPGRADE"], 0.5, raw_trades["OOS24_C1P1_3S_CAP33"], 0.5, "DUAL_3S+3S_50_50_RISK (0.5%+0.5%)")
    c_60_40_5s, tr_60_40_5s = build_combo(raw_trades["LIVE16_1X_CAP60_UPGRADE"], 0.6, raw_trades["OOS24_C1P1_5S_CAP20"], 0.4, "DUAL_3S+5S_60_40_RISK (0.6%+0.4%)")
    c_100_100_3s, tr_100_100_3s = build_combo(raw_trades["LIVE16_1X_CAP60_UPGRADE"], 1.0, raw_trades["OOS24_C1P1_3S_CAP33"], 1.0, "DUAL_3S+3S_FULL_RISK (1.0%+1.0%, 需2x缓冲)")
    c_70_50_3s, tr_70_50_3s = build_combo(raw_trades["LIVE16_1X_CAP60_UPGRADE"], 0.7, raw_trades["OOS24_C1P1_3S_CAP33"], 0.5, "DUAL_3S+3S_70_50_RISK (0.7%+0.5%)")

    combos["DUAL_3S_3S_50_50"] = c_50_50
    combos["DUAL_3S_5S_60_40"] = c_60_40_5s
    combos["DUAL_3S_3S_70_50"] = c_70_50_3s
    combos["DUAL_3S_3S_100_100_2X"] = c_100_100_3s

    print("[4/4] Testing Yellow-Light Degrade Guard (Hysteresis) on CORE16 & Dual-Pool...")
    yellow_tests = {
        "CORE16_CAP60_NO_GUARD": {
            "final_profit_pct": mtm_report["LIVE16_1X_CAP60_UPGRADE"]["final_profit_pct"],
            "hourly_mtm_max_dd_pct": mtm_report["LIVE16_1X_CAP60_UPGRADE"]["hourly_mtm_max_dd_pct"],
            "mtm_daily_sharpe": mtm_report["LIVE16_1X_CAP60_UPGRADE"]["mtm_daily_sharpe"],
        },
        "CORE16_CAP60_YELLOW_10PCT_PAUSE_C4": simulate_yellow_degrade(
            raw_trades["LIVE16_1X_CAP60_UPGRADE"], close_mat, 600.0, 10.0, 5.0, 0.5, True
        ),
        "CORE16_CAP60_YELLOW_10PCT_KEEP_C4": simulate_yellow_degrade(
            raw_trades["LIVE16_1X_CAP60_UPGRADE"], close_mat, 600.0, 10.0, 5.0, 0.5, False
        ),
        "CORE16_CAP60_YELLOW_12PCT_KEEP_C4": simulate_yellow_degrade(
            raw_trades["LIVE16_1X_CAP60_UPGRADE"], close_mat, 600.0, 12.0, 6.0, 0.5, False
        ),
        "DUAL_100_100_NO_GUARD": {
            "final_profit_pct": c_100_100_3s["final_profit_pct"],
            "hourly_mtm_max_dd_pct": c_100_100_3s["hourly_mtm_max_dd_pct"],
            "mtm_daily_sharpe": c_100_100_3s["mtm_daily_sharpe"],
        },
        "DUAL_100_100_YELLOW_12PCT_KEEP_C4": simulate_yellow_degrade(
            tr_100_100_3s, close_mat, 600.0, 12.0, 6.0, 0.5, False
        ),
        "DUAL_100_100_YELLOW_12PCT_PAUSE_C4": simulate_yellow_degrade(
            tr_100_100_3s, close_mat, 600.0, 12.0, 6.0, 0.5, True
        ),
    }

    # Strip internal series before saving JSON
    for k in mtm_report:
        mtm_report[k].pop("_daily_ret", None)

    out = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "single_pool_mtm_audit": mtm_report,
        "pool_daily_mtm_correlation": {
            "CORE16_vs_OOS24_3S": round(corr_3s, 3),
            "CORE16_vs_OOS24_5S": round(corr_5s, 3),
        },
        "dual_pool_combinations": combos,
        "yellow_light_guard_ablation": yellow_tests,
    }
    out_path = EXP_DIR / "execution_plan_dual_pool_mtm_audit.json"
    out_path.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    print("\n=== DONE! Saved to", out_path, "===")
    print(json.dumps(out, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
