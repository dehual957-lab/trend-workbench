"""
探索点 1 实证主程序：牛市 / 熊市 / 震荡市 宏观体制识别与专精策略 Freqtrade 对比研究。

产出：user_data/experiments/study1_regime_results.json
"""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

LAB_ROOT = Path(__file__).resolve().parent.parent
USER_DATA = LAB_ROOT / "user_data"
STRAT_DIR = USER_DATA / "strategies"
DATA_FUT = USER_DATA / "data" / "binance" / "futures"

sys.path.insert(0, str(STRAT_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from chan_lab.macro_regime import classify_macro_regime_causal, classify_macro_regime_oracle
from lab_runner import load_universe_cohorts, run_freqtrade_experiment


def evaluate_macro_classifier_diagnostics() -> dict[str, Any]:
    """统计 5 年（2022-02 ~ 2026-11）因果宏观识别器 vs 事后 Oracle 混淆矩阵、切换频次与滞后天数。"""
    btc_1d = pd.read_feather(DATA_FUT / "BTC_USDT_USDT-1d-futures.feather").sort_values("date").reset_index(drop=True)
    df = classify_macro_regime_causal(btc_1d, confirm_days=4)
    df["regime_oracle"] = classify_macro_regime_oracle(btc_1d, half_window=30)
    sub = df[(df["date"] >= "2022-02-01") & (df["date"] <= "2026-11-30")].reset_index(drop=True)

    states = ["BULL", "BEAR", "SIDEWAYS"]
    causal_dist = {s: round(float((sub["regime_causal"] == s).mean() * 100.0), 1) for s in states}
    oracle_dist = {s: round(float((sub["regime_oracle"] == s).mean() * 100.0), 1) for s in states}
    accuracy = round(float((sub["regime_causal"] == sub["regime_oracle"]).mean() * 100.0), 1)
    switches = int((sub["regime_causal"] != sub["regime_causal"].shift(1)).sum() - 1)

    # Confusion matrix: rows=oracle, cols=causal
    conf = {}
    for o in states:
        m = sub["regime_oracle"] == o
        conf[o] = {c: int(((sub["regime_causal"] == c) & m).sum()) for c in states}

    # Yearly regime breakdown
    sub["year"] = sub["date"].dt.year.astype(str)
    yearly = {}
    for yr, grp in sub.groupby("year"):
        yearly[yr] = {
            "days": int(len(grp)),
            "btc_ret_pct": round(float((grp["close"].iloc[-1] / grp["close"].iloc[0] - 1.0) * 100.0), 1),
            "causal_bull_pct": round(float((grp["regime_causal"] == "BULL").mean() * 100.0), 1),
            "causal_bear_pct": round(float((grp["regime_causal"] == "BEAR").mean() * 100.0), 1),
            "causal_sideways_pct": round(float((grp["regime_causal"] == "SIDEWAYS").mean() * 100.0), 1),
        }

    # Average detection lag at oracle transition points
    lags = []
    orc = sub["regime_oracle"].to_numpy()
    cau = sub["regime_causal"].to_numpy()
    for i in range(1, len(sub)):
        if orc[i] != orc[i - 1] and orc[i] in ("BULL", "BEAR"):
            target = orc[i]
            for d in range(0, 60):
                if i + d < len(sub) and cau[i + d] == target:
                    lags.append(d)
                    break

    return {
        "window": "2022-02-01 ~ 2026-11-30",
        "total_days": int(len(sub)),
        "causal_distribution_pct": causal_dist,
        "oracle_distribution_pct": oracle_dist,
        "exact_match_accuracy_pct": accuracy,
        "causal_regime_switches": switches,
        "avg_switches_per_year": round(switches / (len(sub) / 365.25), 2),
        "median_detection_lag_days": round(float(np.median(lags)), 1) if lags else None,
        "mean_detection_lag_days": round(float(np.mean(lags)), 1) if lags else None,
        "confusion_matrix_oracle_vs_causal": conf,
        "yearly_macro_profile": yearly,
    }


def decompose_trades_by_regime(trades: list[dict[str, Any]], btc_macro: pd.DataFrame) -> dict[str, Any]:
    """按交易开仓时刻所处的因果宏观体制（BULL/BEAR/SIDEWAYS）归因拆解。"""
    avail = (btc_macro["available_at"].astype("int64") // 10**9).to_numpy()
    regs = btc_macro["regime_causal"].to_numpy()

    buckets: dict[str, list[dict[str, Any]]] = {"BULL": [], "BEAR": [], "SIDEWAYS": []}
    for t in trades:
        ots = int(pd.Timestamp(t["open_date"]).timestamp())
        idx = int(np.searchsorted(avail, ots, side="right")) - 1
        r = str(regs[idx]) if idx >= 0 else "SIDEWAYS"
        buckets[r].append(t)

    out = {}
    for r, items in buckets.items():
        n = len(items)
        pnl = sum(x["profit_abs"] for x in items)
        wins = sum(1 for x in items if x["profit_abs"] > 0)
        gw = sum(x["profit_abs"] for x in items if x["profit_abs"] > 0)
        gl = sum(abs(x["profit_abs"]) for x in items if x["profit_abs"] <= 0)
        lp = sum(x["profit_abs"] for x in items if not x["is_short"])
        sp = sum(x["profit_abs"] for x in items if x["is_short"])
        out[r] = {
            "trades": n,
            "win_rate_pct": round(wins / n * 100.0, 1) if n else 0.0,
            "total_pnl_usd": round(pnl, 2),
            "long_pnl_usd": round(lp, 2),
            "short_pnl_usd": round(sp, 2),
            "profit_factor": round(gw / gl, 2) if gl > 1e-9 else (99.0 if gw > 0 else 0.0),
        }
    return out


def compact_res(r: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in r.items() if k not in ("daily_returns", "daily_dates", "equity_curve", "raw_trades_summary")}


def main() -> None:
    print("[Study 1] Running Macro Regime Diagnostics & Freqtrade Regime-Specialist Experiments...")
    diag = evaluate_macro_classifier_diagnostics()
    print(f"  Macro Classifier 5Y Match={diag['exact_match_accuracy_pct']}% | Switches={diag['causal_regime_switches']} "
          f"({diag['avg_switches_per_year']}/yr) | MedianLag={diag['median_detection_lag_days']}d | Dist={diag['causal_distribution_pct']}")

    cohorts = load_universe_cohorts()
    live16 = cohorts["LIVE_16"]
    # 5-year full-cycle cohort (all LIVE_16 coins that existed in 2022 + BTC/ETH/etc.)
    full5y_live = [p for p in cohorts["FULL5Y_ALL"] if p in cohorts["EXISTING_24"]]

    btc_1d = pd.read_feather(DATA_FUT / "BTC_USDT_USDT-1d-futures.feather").sort_values("date").reset_index(drop=True)
    btc_macro = classify_macro_regime_causal(btc_1d, confirm_days=4)

    common_env = {"FT_USE_FEATURE_CACHE": "1", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600", "FT_LEVERAGE": "1.0"}

    # --- Part A: 5-Year Full-Cycle (2022 Bear + 2023 Sideways + 2024 Bull + 2025 Chop + 2026 Trend) ---
    print("\n[Study 1A] 5-Year Full-Cycle (20220201-20261130) on 19 Full-5Y Coins (12 bps, $600 capped, 1x):")
    exp_specs_5y = [
        ("5Y_BASE_M2_CAUSAL", "Adaptive3DRouterStrategy", {**common_env, "FT_ROUTER_MODE": "ARCH_M2_CAUSAL"}),
        ("5Y_REGIME_HARD_SWITCH", "Adaptive3DRouterStrategy", {**common_env, "FT_ROUTER_MODE": "REGIME_HARD_SWITCH"}),
        ("5Y_ADAPTIVE_3D_CAUSAL", "Adaptive3DRouterStrategy", {**common_env, "FT_ROUTER_MODE": "ADAPTIVE_3D_CAUSAL"}),
        ("5Y_ADAPTIVE_3D_ORACLE", "Adaptive3DRouterStrategy", {**common_env, "FT_ROUTER_MODE": "ADAPTIVE_3D_ORACLE"}),
        ("5Y_SPEC_BULL_ALWAYS", "RegimeBullBreakoutStrategy", {**common_env, "FT_BULL_GATE": "ALWAYS_ON"}),
        ("5Y_SPEC_BULL_CAUSAL", "RegimeBullBreakoutStrategy", {**common_env, "FT_BULL_GATE": "CAUSAL_BULL"}),
        ("5Y_SPEC_BULL_ORACLE", "RegimeBullBreakoutStrategy", {**common_env, "FT_BULL_GATE": "ORACLE_BULL"}),
        ("5Y_SPEC_BEAR_ALWAYS", "RegimeBearShortStrategy", {**common_env, "FT_BEAR_GATE": "ALWAYS_ON"}),
        ("5Y_SPEC_BEAR_CAUSAL", "RegimeBearShortStrategy", {**common_env, "FT_BEAR_GATE": "CAUSAL_BEAR"}),
        ("5Y_SPEC_BEAR_ORACLE", "RegimeBearShortStrategy", {**common_env, "FT_BEAR_GATE": "ORACLE_BEAR"}),
        ("5Y_SPEC_MR_ALWAYS", "RegimeSidewaysMRStrategy", {**common_env, "FT_MR_GATE": "ALWAYS_ON"}),
        ("5Y_SPEC_MR_CAUSAL", "RegimeSidewaysMRStrategy", {**common_env, "FT_MR_GATE": "CAUSAL_SIDEWAYS"}),
        ("5Y_SPEC_MR_ORACLE", "RegimeSidewaysMRStrategy", {**common_env, "FT_MR_GATE": "ORACLE_SIDEWAYS"}),
    ]

    results_5y = {}
    equity_curves_5y = {}
    regime_decomps = {}
    for name, strat, env in exp_specs_5y:
        res = run_freqtrade_experiment(name, strat, full5y_live, timerange="20220201-20261130", wallet=600.0, max_open_trades=3, fee=0.0012, env_overrides=env, keep_trades=True)
        decomp = decompose_trades_by_regime(res["raw_trades_summary"], btc_macro)
        regime_decomps[name] = decomp
        c = compact_res(res)
        c["by_macro_regime"] = decomp
        results_5y[name] = c
        if name in ("5Y_BASE_M2_CAUSAL", "5Y_REGIME_HARD_SWITCH", "5Y_ADAPTIVE_3D_CAUSAL", "5Y_ADAPTIVE_3D_ORACLE"):
            # Downsample weekly equity curve for charting
            equity_curves_5y[name] = {
                "dates": res["daily_dates"][::7],
                "equity": res["equity_curve"][::7],
            }
        print(
            f"  {name:24s} | Ret={c['total_profit_pct']:+7.2f}% | DD={c['max_dd_pct']:5.2f}% | "
            f"SR={c['sharpe_ann']:5.2f} | PF={c['profit_factor']:4.2f} | N={c['trades']:4d} | WR={c['win_rate_pct']:4.1f}% | "
            f"2022={c['yearly_return_pct'].get('2022', 0):+5.1f}% 2023={c['yearly_return_pct'].get('2023', 0):+5.1f}% "
            f"2024={c['yearly_return_pct'].get('2024', 0):+5.1f}% 2025={c['yearly_return_pct'].get('2025', 0):+5.1f}% 2026={c['yearly_return_pct'].get('2026', 0):+5.1f}%"
        )

    # --- Part B: 3-Year Live16 Window (20231204-20261130) ---
    print("\n[Study 1B] 3-Year Live16 Window (20231204-20261130) A/B Comparison (12 bps, $600 capped, 1x):")
    exp_specs_3y = [
        ("3Y_LIVE16_BASE_M2_CAUSAL", "Adaptive3DRouterStrategy", {**common_env, "FT_ROUTER_MODE": "ARCH_M2_CAUSAL"}),
        ("3Y_LIVE16_HARD_SWITCH", "Adaptive3DRouterStrategy", {**common_env, "FT_ROUTER_MODE": "REGIME_HARD_SWITCH"}),
        ("3Y_LIVE16_ADAPTIVE_3D_CAUSAL", "Adaptive3DRouterStrategy", {**common_env, "FT_ROUTER_MODE": "ADAPTIVE_3D_CAUSAL"}),
        ("3Y_LIVE16_ADAPTIVE_3D_ORACLE", "Adaptive3DRouterStrategy", {**common_env, "FT_ROUTER_MODE": "ADAPTIVE_3D_ORACLE"}),
    ]
    results_3y = {}
    for name, strat, env in exp_specs_3y:
        res = run_freqtrade_experiment(name, strat, live16, timerange="20231204-20261130", wallet=600.0, max_open_trades=3, fee=0.0012, env_overrides=env, keep_trades=True)
        c = compact_res(res)
        c["by_macro_regime"] = decompose_trades_by_regime(res["raw_trades_summary"], btc_macro)
        results_3y[name] = c
        print(
            f"  {name:30s} | Ret={c['total_profit_pct']:+7.2f}% | DD={c['max_dd_pct']:5.2f}% | "
            f"SR={c['sharpe_ann']:5.2f} | PF={c['profit_factor']:4.2f} | N={c['trades']:4d} | WR={c['win_rate_pct']:4.1f}%"
        )

    out_path = USER_DATA / "experiments" / "study1_regime_results.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps({
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "macro_diagnostics": diag,
        "full5y_coins": full5y_live,
        "results_5y": results_5y,
        "results_3y_live16": results_3y,
        "equity_curves_5y": equity_curves_5y,
    }, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\n[Study 1] Saved -> {out_path}")


if __name__ == "__main__":
    main()
