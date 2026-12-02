"""
探索点 3 核心引擎：可控、高速、可复现的 Freqtrade 策略回测与矩阵实验编排器（lab_runner.py）。

能力清单：
1. 原生驱动 Freqtrade CLI（`freqtrade backtesting`），隔离临时配置与结果导出，支持任意币池切片
   （LIVE_16 / EXISTING_24 / NEW_OOS_24 / ALL_48 / HYPERLIQUID_11）、任意时间段、手续费、杠杆与资金规模；
2. 自动解析 Freqtrade 导出的逐笔成交明细（ZIP/JSON），精确计算：
   - 累计收益、CAGR、年化夏普（日收益）、索提诺、Calmar、最大回撤（闭仓与逐日）；
   - 胜率、Profit Factor、期望 R、多空归因、子策略/体制标签归因、年度拆解；
   - 尾部集中度（剔除 Top 5 / Top 10 交易后的净利占比）；
   - 统计学防过拟合指标：Deflated Sharpe Ratio (DSR N=10/50) 与经验 Kelly 最优风险比例；
3. 支持声明式 JSON 实验矩阵（`user_data/experiments/experiment_matrix.json`）批量执行与结果排行榜落盘。
"""

from __future__ import annotations

import json
import math
import os
import subprocess
import sys
import tempfile
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

import numpy as np
import pandas as pd

LAB_ROOT = Path(__file__).resolve().parent.parent
USER_DATA = LAB_ROOT / "user_data"
STRAT_DIR = USER_DATA / "strategies"
RESULTS_DIR = USER_DATA / "backtest_results"
BASE_BINANCE_CFG = USER_DATA / "config_binance_futures_base.json"
BASE_HL_CFG = USER_DATA / "config_hyperliquid_backtest.json"

sys.path.insert(0, str(STRAT_DIR))
from chan_lab.risk_math import annualized_sharpe, deflated_sharpe_ratio, empirical_kelly_analysis


def resolve_freqtrade_exe() -> str:
    env_json = USER_DATA / "runtime_env.json"
    if env_json.exists():
        data = json.loads(env_json.read_text(encoding="utf-8-sig"))
        if data.get("freqtradeExe") and Path(data["freqtradeExe"]).exists():
            return str(data["freqtradeExe"])
    return r"F:\codex_project\Freqtrade\freqtrade\.venv\Scripts\freqtrade.exe"


def load_universe_cohorts() -> dict[str, list[str]]:
    manifest = json.loads((USER_DATA / "universe_manifest.json").read_text(encoding="utf-8"))
    coins = manifest["coins"]
    live16 = [c["pair"] for c in coins if c["cohort"] == "LIVE_16"]
    ex24 = [c["pair"] for c in coins if c["cohort"] in ("LIVE_16", "EXISTING_8")]
    oos24 = [c["pair"] for c in coins if c["cohort"] == "NEW_OOS_26"]
    all48 = [c["pair"] for c in coins]
    # Full 5-year survivors (start <= 2022-01-15) for 2022 Bear Market tests
    full5y = [c["pair"] for c in coins if (c.get("start_utc") or "2099") <= "2022-01-15"]
    full5y_oos = [c["pair"] for c in coins if c["cohort"] == "NEW_OOS_26" and (c.get("start_utc") or "2099") <= "2022-01-15"]
    return {
        "LIVE_16": live16,
        "EXISTING_24": ex24,
        "NEW_OOS_24": oos24,
        "ALL_48": all48,
        "FULL5Y_ALL": full5y,
        "FULL5Y_OOS": full5y_oos,
    }


def parse_freqtrade_backtest_zip(zip_path: Path, initial_wallet: float, timerange: str) -> dict[str, Any]:
    """解析 Freqtrade 导出的 backtest-result-*.zip，计算全维度量化绩效与统计检验指标。"""
    with zipfile.ZipFile(zip_path, "r") as zf:
        json_names = [n for n in zf.namelist() if n.endswith(".json") and not n.endswith("_config.json") and not n.endswith(".meta.json")]
        if not json_names:
            raise RuntimeError(f"No backtest result JSON in {zip_path}")
        raw = json.loads(zf.read(json_names[0]).decode("utf-8"))

    strat_map = raw.get("strategy", {})
    strat_name = next(iter(strat_map.keys()))
    sdata = strat_map[strat_name]
    trades = sdata.get("trades", [])

    # Reconstruct daily PnL & equity curve from trades
    start_str, end_str = timerange.split("-")
    d_start = pd.Timestamp(start_str, tz="UTC")
    d_end = pd.Timestamp(end_str, tz="UTC")
    n_days = max(1, (d_end - d_start).days)
    years = n_days / 365.25

    daily_idx = pd.date_range(d_start.floor("D"), d_end.floor("D"), freq="D", tz="UTC")
    daily_pnl = pd.Series(0.0, index=daily_idx)

    long_pnl = 0.0
    short_pnl = 0.0
    long_cnt = 0
    short_cnt = 0
    win_cnt = 0
    gross_win = 0.0
    gross_loss = 0.0
    tag_stats: dict[str, dict[str, Any]] = {}
    yearly_pnl: dict[str, float] = {}
    trade_pnls: list[float] = []
    trade_returns_on_wallet: list[float] = []
    liquidated_cnt = 0

    for t in trades:
        p_abs = float(t.get("profit_abs", 0.0))
        is_s = bool(t.get("is_short", False))
        tag = str(t.get("enter_tag") or "DEFAULT")
        exit_reason = str(t.get("exit_reason") or "")
        if "liquidation" in exit_reason.lower():
            liquidated_cnt += 1

        close_ts = pd.Timestamp(t["close_date"])
        if close_ts.tzinfo is None:
            close_ts = close_ts.tz_localize("UTC")
        day_key = close_ts.floor("D")
        if day_key in daily_pnl.index:
            daily_pnl.loc[day_key] += p_abs

        yr = str(close_ts.year)
        yearly_pnl[yr] = yearly_pnl.get(yr, 0.0) + p_abs

        if is_s:
            short_pnl += p_abs
            short_cnt += 1
        else:
            long_pnl += p_abs
            long_cnt += 1

        if p_abs > 0:
            win_cnt += 1
            gross_win += p_abs
        else:
            gross_loss += abs(p_abs)

        ts_entry = tag_stats.setdefault(tag, {"trades": 0, "wins": 0, "pnl": 0.0})
        ts_entry["trades"] += 1
        if p_abs > 0:
            ts_entry["wins"] += 1
        ts_entry["pnl"] += p_abs

        trade_pnls.append(p_abs)
        trade_returns_on_wallet.append(p_abs / max(initial_wallet, 1e-9))

    equity_curve = initial_wallet + daily_pnl.cumsum()
    prev_eq = equity_curve.shift(1).fillna(initial_wallet)
    daily_ret = (daily_pnl / prev_eq.clip(lower=1.0)).to_numpy(dtype=np.float64)

    # Max drawdown from daily equity
    peak = np.maximum.accumulate(equity_curve.to_numpy(dtype=np.float64))
    dd_arr = (peak - equity_curve.to_numpy(dtype=np.float64)) / np.maximum(peak, 1e-9)
    max_dd_pct = float(np.max(dd_arr) * 100.0) if len(dd_arr) else 0.0
    ft_dd_pct = float(sdata.get("max_drawdown_account", 0.0) * 100.0)
    eff_dd_pct = max(max_dd_pct, ft_dd_pct)

    total_pnl = float(sum(trade_pnls))
    final_balance = initial_wallet + total_pnl
    total_ret_pct = (total_pnl / initial_wallet) * 100.0
    cagr_pct = ((max(final_balance, 1.0) / initial_wallet) ** (1.0 / max(years, 0.1)) - 1.0) * 100.0
    sr_ann = annualized_sharpe(daily_ret, 365.0)
    neg_ret = daily_ret[daily_ret < 0]
    downside_sd = float(np.std(neg_ret, ddof=1)) if len(neg_ret) > 5 else 1e-6
    sortino = float(np.mean(daily_ret) / max(downside_sd, 1e-9) * math.sqrt(365.0))
    calmar = (cagr_pct / eff_dd_pct) if eff_dd_pct > 0.1 else 0.0
    pf = (gross_win / gross_loss) if gross_loss > 1e-9 else (99.0 if gross_win > 0 else 0.0)
    win_rate = (win_cnt / len(trades) * 100.0) if trades else 0.0

    # Top-N tail concentration
    sorted_pnls = sorted(trade_pnls, reverse=True)
    ex_top5 = total_pnl - sum(sorted_pnls[:5])
    ex_top10 = total_pnl - sum(sorted_pnls[:10])
    top10_share_pct = (sum(sorted_pnls[:10]) / total_pnl * 100.0) if total_pnl > 1e-9 else 0.0

    dsr10 = deflated_sharpe_ratio(daily_ret, n_trials=10)
    dsr50 = deflated_sharpe_ratio(daily_ret, n_trials=50)

    # Approximate R-multiples assuming base risk ~1% of initial_wallet
    base_r_usd = max(initial_wallet * 0.01, 1e-6)
    r_mults = np.asarray(trade_pnls, dtype=np.float64) / base_r_usd
    kelly = empirical_kelly_analysis(r_mults)

    # Round tag stats
    for k, v in tag_stats.items():
        v["win_rate_pct"] = round(v["wins"] / v["trades"] * 100.0, 1) if v["trades"] else 0.0
        v["pnl"] = round(v["pnl"], 2)

    yearly_pct = {yr: round(val / initial_wallet * 100.0, 2) for yr, val in sorted(yearly_pnl.items())}

    return {
        "strategy": strat_name,
        "timerange": timerange,
        "initial_wallet": initial_wallet,
        "final_balance": round(final_balance, 2),
        "total_profit_usd": round(total_pnl, 2),
        "total_profit_pct": round(total_ret_pct, 2),
        "cagr_pct": round(cagr_pct, 2),
        "max_dd_pct": round(eff_dd_pct, 2),
        "sharpe_ann": round(sr_ann, 3),
        "sortino_ann": round(sortino, 3),
        "calmar": round(calmar, 3),
        "trades": len(trades),
        "win_rate_pct": round(win_rate, 2),
        "profit_factor": round(pf, 3),
        "long_trades": long_cnt,
        "short_trades": short_cnt,
        "long_profit_usd": round(long_pnl, 2),
        "short_profit_usd": round(short_pnl, 2),
        "liquidations": liquidated_cnt,
        "ex_top5_usd": round(ex_top5, 2),
        "ex_top10_usd": round(ex_top10, 2),
        "top10_share_pct": round(top10_share_pct, 1),
        "dsr_n10": dsr10["dsr"],
        "dsr_n50": dsr50["dsr"],
        "skew": dsr50["skew"],
        "kurt": dsr50["kurt"],
        "kelly_full_pct": kelly["kelly_full_pct"],
        "kelly_quarter_pct": kelly["kelly_quarter_pct"],
        "yearly_return_pct": yearly_pct,
        "tag_stats": tag_stats,
        "daily_returns": [round(float(x), 6) for x in daily_ret],
        "daily_dates": [d.strftime("%Y-%m-%d") for d in daily_idx],
        "equity_curve": [round(float(x), 2) for x in equity_curve.to_numpy()],
        "raw_trades_summary": [
            {
                "pair": t["pair"],
                "open_date": t["open_date"],
                "close_date": t["close_date"],
                "is_short": bool(t.get("is_short", False)),
                "enter_tag": str(t.get("enter_tag") or ""),
                "exit_reason": str(t.get("exit_reason") or ""),
                "stake_amount": round(float(t.get("stake_amount", 0.0)), 2),
                "leverage": float(t.get("leverage", 1.0)),
                "profit_abs": round(float(t.get("profit_abs", 0.0)), 4),
                "profit_ratio": round(float(t.get("profit_ratio", 0.0)), 5),
                "funding_fees": round(float(t.get("funding_fees", 0.0)), 4),
            }
            for t in trades
        ],
    }


def run_freqtrade_experiment(
    name: str,
    strategy: str,
    pairs: list[str],
    timerange: str = "20231204-20261130",
    wallet: float = 600.0,
    max_open_trades: int = 3,
    fee: float = 0.0012,
    exchange: str = "binance",
    env_overrides: Optional[dict[str, str]] = None,
    keep_trades: bool = False,
) -> dict[str, Any]:
    """执行一次隔离的原生 Freqtrade 回测并返回完整结构化指标。"""
    t0 = time.time()
    base_cfg = json.loads((BASE_HL_CFG if exchange == "hyperliquid" else BASE_BINANCE_CFG).read_text(encoding="utf-8"))
    base_cfg["dry_run_wallet"] = float(wallet)
    base_cfg["max_open_trades"] = int(max_open_trades)
    base_cfg["fee"] = float(fee)
    base_cfg["exchange"]["pair_whitelist"] = list(pairs)

    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    run_tmp_dir = Path(tempfile.mkdtemp(prefix=f"ft_exp_{name}_", dir=str(RESULTS_DIR)))

    cfg_path = run_tmp_dir / "config.json"
    cfg_path.write_text(json.dumps(base_cfg), encoding="utf-8")

    env = os.environ.copy()
    if env_overrides:
        env.update({k: str(v) for k, v in env_overrides.items()})

    ft_exe = resolve_freqtrade_exe()
    cmd = [
        ft_exe,
        "backtesting",
        "--config", str(cfg_path),
        "--userdir", str(USER_DATA),
        "--strategy-path", str(STRAT_DIR),
        "--strategy", strategy,
        "--timerange", timerange,
        "--timeframe", "1h",
        "--fee", str(fee),
        "--cache", "none",
        "--export", "trades",
        "--backtest-directory", str(run_tmp_dir),
    ]
    try:
        proc = None
        for attempt in range(3):
            proc = subprocess.run(cmd, env=env, capture_output=True, text=True)
            if proc.returncode == 0:
                break
            err_blob = (proc.stderr or "") + (proc.stdout or "")
            if any(k in err_blob for k in ("ExchangeNotAvailable", "TemporaryError", "RequestTimeout", "Could not load markets")):
                time.sleep(3.0 * (attempt + 1))
                continue
            break
        if proc is None or proc.returncode != 0:
            raise RuntimeError(f"Freqtrade failed ({name}):\n{(proc.stderr if proc else '')[-1500:]}\n{(proc.stdout if proc else '')[-1500:]}")
        zips = sorted(run_tmp_dir.glob("*.zip"), key=lambda p: p.stat().st_mtime, reverse=True)
        if not zips:
            raise RuntimeError(f"No export zip produced for {name} in {run_tmp_dir}\n{proc.stdout[-800:]}")
        res = parse_freqtrade_backtest_zip(zips[0], initial_wallet=wallet, timerange=timerange)
        res["name"] = name
        res["pairs_count"] = len(pairs)
        res["fee_bps"] = round(fee * 10_000, 1)
        res["max_open_trades"] = max_open_trades
        res["env_overrides"] = env_overrides or {}
        res["elapsed_s"] = round(time.time() - t0, 2)
        if not keep_trades:
            res.pop("raw_trades_summary", None)
        return res
    finally:
        import shutil
        shutil.rmtree(run_tmp_dir, ignore_errors=True)


def run_experiment_matrix(matrix_path: Path, out_path: Path) -> list[dict[str, Any]]:
    spec = json.loads(matrix_path.read_text(encoding="utf-8"))
    cohorts = load_universe_cohorts()
    results = []
    for item in spec["experiments"]:
        pairs = cohorts[item["cohort"]] if isinstance(item["cohort"], str) else item["cohort"]
        res = run_freqtrade_experiment(
            name=item["name"],
            strategy=item["strategy"],
            pairs=pairs,
            timerange=item.get("timerange", "20231204-20261130"),
            wallet=float(item.get("wallet", 600.0)),
            max_open_trades=int(item.get("max_open_trades", 3)),
            fee=float(item.get("fee", 0.0012)),
            env_overrides=item.get("env", {}),
        )
        # Strip heavy daily arrays in summary table
        compact = {k: v for k, v in res.items() if k not in ("daily_returns", "daily_dates", "equity_curve")}
        results.append(compact)
        print(
            f"  [EXP] {compact['name']:28s} | Ret={compact['total_profit_pct']:+7.2f}% | "
            f"CAGR={compact['cagr_pct']:+6.2f}% | DD={compact['max_dd_pct']:5.2f}% | "
            f"SR={compact['sharpe_ann']:5.2f} | PF={compact['profit_factor']:4.2f} | "
            f"N={compact['trades']:4d} | WR={compact['win_rate_pct']:4.1f}% ({compact['elapsed_s']}s)"
        )
    out_path.write_text(json.dumps({"generated_at": datetime.now(timezone.utc).isoformat(), "results": results}, indent=2, ensure_ascii=False), encoding="utf-8")
    return results


if __name__ == "__main__":
    if len(sys.argv) >= 2:
        mp = Path(sys.argv[1])
        op = Path(sys.argv[2]) if len(sys.argv) >= 3 else (USER_DATA / "experiments" / "matrix_output.json")
        run_experiment_matrix(mp, op)
    else:
        print("Usage: python lab_runner.py <experiment_matrix.json> [output.json]")
