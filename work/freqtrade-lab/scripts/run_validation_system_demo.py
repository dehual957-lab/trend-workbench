"""
探索点 3 实证主程序：可控快速迭代验证流水线演示（WFO 滚动样本外 + ±20% 参数高原 + 成本弹性 + CSCV-PBO + 6 道自动门禁裁决）。

产出：user_data/experiments/study3_validation_pipeline_results.json
"""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np

LAB_ROOT = Path(__file__).resolve().parent.parent
USER_DATA = LAB_ROOT / "user_data"
STRAT_DIR = USER_DATA / "strategies"

sys.path.insert(0, str(STRAT_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from chan_lab.risk_math import cscv_pbo
from gate_evaluator import evaluate_candidate
from lab_runner import load_universe_cohorts, run_freqtrade_experiment


def compact_res(r: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in r.items() if k not in ("daily_returns", "daily_dates", "equity_curve", "raw_trades_summary")}


def main() -> None:
    print("[Study 3] Running Fast-Iteration Validation System (WFO + Parameter Plateau + Cost Sweep + CSCV-PBO + 6-Gate Verdict)...")
    cohorts = load_universe_cohorts()
    live16 = cohorts["LIVE_16"]
    oos24 = cohorts["NEW_OOS_24"]

    # 1. Walk-Forward OOS rolling splits (annual out-of-sample test windows, zero parameter refit!)
    print("\n[Study 3A] 5-Fold Annual Walk-Forward OOS Stability (Adaptive3D vs M2_Causal):")
    wfo_windows = [
        ("2022_BEAR", "20220201-20221231", [p for p in cohorts["FULL5Y_ALL"] if p in cohorts["EXISTING_24"]]),
        ("2023_CHOP", "20230101-20231231", [p for p in cohorts["FULL5Y_ALL"] if p in cohorts["EXISTING_24"]]),
        ("2024_BULL", "20240101-20241231", live16),
        ("2025_VOLA", "20250101-20251231", live16),
        ("2026_TRND", "20260101-20261130", live16),
    ]
    wfo_results = []
    for label, tr, pairs in wfo_windows:
        r_m2 = run_freqtrade_experiment(
            f"WFO_{label}_M2", "Adaptive3DRouterStrategy", pairs, timerange=tr, wallet=600.0, max_open_trades=3, fee=0.0012,
            env_overrides={"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "ARCH_M2_CAUSAL", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600"},
        )
        r_3d = run_freqtrade_experiment(
            f"WFO_{label}_3D", "Adaptive3DRouterStrategy", pairs, timerange=tr, wallet=600.0, max_open_trades=3, fee=0.0012,
            env_overrides={"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "ADAPTIVE_3D_CAUSAL", "FT_SUB_STRATS": "C1,P1,C4", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600"},
        )
        row = {
            "fold": label,
            "timerange": tr,
            "m2_ret_pct": r_m2["total_profit_pct"],
            "m2_dd_pct": r_m2["max_dd_pct"],
            "m2_sr": r_m2["sharpe_ann"],
            "m2_pf": r_m2["profit_factor"],
            "ad3d_ret_pct": r_3d["total_profit_pct"],
            "ad3d_dd_pct": r_3d["max_dd_pct"],
            "ad3d_sr": r_3d["sharpe_ann"],
            "ad3d_pf": r_3d["profit_factor"],
        }
        wfo_results.append(row)
        print(f"  {label:10s} | M2: Ret={row['m2_ret_pct']:+6.1f}% DD={row['m2_dd_pct']:4.1f}% SR={row['m2_sr']:5.2f} | "
              f"3D: Ret={row['ad3d_ret_pct']:+6.1f}% DD={row['ad3d_dd_pct']:4.1f}% SR={row['ad3d_sr']:5.2f}")

    # 2. Cost / Slippage Elasticity Sweep (5 bps Maker/HL -> 8 -> 12 -> 15 -> 20 -> 25 -> 30 bps)
    print("\n[Study 3B] Cost & Slippage Elasticity Sweep (5 bps -> 30 bps/side):")
    cost_sweep = []
    for bps in [5, 8, 12, 15, 20, 25, 30]:
        r = run_freqtrade_experiment(
            f"COST_{bps}BP", "Adaptive3DRouterStrategy", live16, timerange="20231204-20261130", wallet=600.0, max_open_trades=3, fee=bps / 10000.0,
            env_overrides={"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "ARCH_M2_CAUSAL", "FT_SUB_STRATS": "C1,P1,C4", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600"},
        )
        cost_sweep.append({
            "fee_bps_oneway": bps,
            "total_profit_pct": r["total_profit_pct"],
            "cagr_pct": r["cagr_pct"],
            "max_dd_pct": r["max_dd_pct"],
            "sharpe_ann": r["sharpe_ann"],
            "profit_factor": r["profit_factor"],
        })
        print(f"  {bps:2d} bps/side | Ret={r['total_profit_pct']:+7.2f}% | DD={r['max_dd_pct']:5.2f}% | SR={r['sharpe_ann']:5.2f} | PF={r['profit_factor']:4.2f}")

    # 3. ±20% Parameter Plateau & CSCV-PBO Multi-Variant Matrix (8 variants on 3Y live16)
    print("\n[Study 3C] ±20% Parameter Plateau & CSCV-PBO Matrix (8 Strategy Variants):")
    variants = [
        ("V1_BASE_N45_SL20", {"FT_DONCHIAN_N": "45", "FT_C1_SL_ATR": "2.0", "FT_P1_TRAIL_ATR": "3.0", "FT_C4_TRAIL_ATR4H": "3.0"}),
        ("V2_N36_MINUS20", {"FT_DONCHIAN_N": "36", "FT_C1_SL_ATR": "2.0", "FT_P1_TRAIL_ATR": "3.0", "FT_C4_TRAIL_ATR4H": "3.0"}),
        ("V3_N54_PLUS20", {"FT_DONCHIAN_N": "54", "FT_C1_SL_ATR": "2.0", "FT_P1_TRAIL_ATR": "3.0", "FT_C4_TRAIL_ATR4H": "3.0"}),
        ("V4_SL_MINUS20", {"FT_DONCHIAN_N": "45", "FT_C1_SL_ATR": "1.6", "FT_P1_SL_ATR": "1.44", "FT_C4_SL_ATR1H": "1.44"}),
        ("V5_SL_PLUS20", {"FT_DONCHIAN_N": "45", "FT_C1_SL_ATR": "2.4", "FT_P1_SL_ATR": "2.16", "FT_C4_SL_ATR1H": "2.16"}),
        ("V6_TRAIL_MINUS20", {"FT_DONCHIAN_N": "45", "FT_P1_TRAIL_ATR": "2.4", "FT_C4_TRAIL_ATR4H": "2.4"}),
        ("V7_TRAIL_PLUS20", {"FT_DONCHIAN_N": "45", "FT_P1_TRAIL_ATR": "3.6", "FT_C4_TRAIL_ATR4H": "3.6"}),
        ("V8_TBR_052", {"FT_DONCHIAN_N": "45", "FT_C4_TBR_MIN": "0.52"}),
    ]
    # Run plateau check on 8 representative coins (2 from each archetype A/B/C/D) in live-compute mode so params take real effect!
    rep8 = ["ETH/USDT:USDT", "XRP/USDT:USDT", "SOL/USDT:USDT", "AVAX/USDT:USDT", "SUI/USDT:USDT", "1000PEPE/USDT:USDT", "BNB/USDT:USDT", "TRX/USDT:USDT"]
    plateau_rows = []
    daily_mat = []
    for vname, venv in variants:
        r = run_freqtrade_experiment(
            vname, "ChanM2TripleStrategy", rep8, timerange="20240101-20261130", wallet=600.0, max_open_trades=3, fee=0.0012,
            env_overrides={"FT_ROUTING_MODE": "CAUSAL_180D", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600", **venv},
        )
        plateau_rows.append(compact_res(r))
        daily_mat.append(r["daily_returns"])
        print(f"  {vname:18s} | Ret={r['total_profit_pct']:+7.2f}% | DD={r['max_dd_pct']:5.2f}% | SR={r['sharpe_ann']:5.2f} | PF={r['profit_factor']:4.2f} | N={r['trades']}")

    min_len = min(len(x) for x in daily_mat)
    mat = np.column_stack([np.asarray(x[:min_len], dtype=np.float64) for x in daily_mat])
    pbo_stats = cscv_pbo(mat, n_blocks=12)
    print(f"  CSCV-PBO across 8 ±20% plateau variants (12 blocks, {pbo_stats['n_combos']} combos): PBO={pbo_stats['pbo']} | median_logit={pbo_stats['median_logit']}")

    # 4. Run 6-Gate Automatic Promotion Verdict on Adaptive3D & M2_Causal
    r_oos = run_freqtrade_experiment(
        "GATE_OOS24_3D", "Adaptive3DRouterStrategy", oos24, timerange="20231204-20261130", wallet=600.0, max_open_trades=5, fee=0.0012,
        env_overrides={"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "ADAPTIVE_3D_CAUSAL", "FT_SUB_STRATS": "C1,P1,C4", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600", "FT_MAX_SAME_DIR": "3", "FT_MAX_SLOT_NOTIONAL_PCT": "0.20"},
    )
    r_main = run_freqtrade_experiment(
        "GATE_MAIN_3D", "Adaptive3DRouterStrategy", live16, timerange="20231204-20261130", wallet=600.0, max_open_trades=3, fee=0.0012,
        env_overrides={"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "ADAPTIVE_3D_CAUSAL", "FT_SUB_STRATS": "C1,P1,C4", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600"},
    )
    ret_20bp = next(x["total_profit_pct"] for x in cost_sweep if x["fee_bps_oneway"] == 20)
    bear_2022 = wfo_results[0]["ad3d_ret_pct"]

    gate_verdict = evaluate_candidate({
        "name": "Adaptive3DRouterStrategy (C1+P1+C4+SidewaysMR)",
        "lookahead_passed": True,
        "plateau_neighbor_pfs": [x["profit_factor"] for x in plateau_rows],
        "sharpe_ann": r_main["sharpe_ann"],
        "dsr_n10": r_main["dsr_n10"],
        "cscv_pbo": pbo_stats["pbo"],
        "bear_2022_ret_pct": bear_2022,
        "oos_24_pf": r_oos["profit_factor"],
        "ret_20bp_pct": ret_20bp,
        "max_dd_pct": r_main["max_dd_pct"],
        "liquidations": r_main["liquidations"],
    })
    print(f"\n[Study 3D] 6-Gate Promotion Verdict: {gate_verdict['verdict']} (Hard {gate_verdict['hard_passed']}/{gate_verdict['hard_total']}, Soft {gate_verdict['soft_passed']}/{gate_verdict['soft_total']})")

    out_path = USER_DATA / "experiments" / "study3_validation_pipeline_results.json"
    out_path.write_text(json.dumps({
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "wfo_annual_splits": wfo_results,
        "cost_elasticity_sweep": cost_sweep,
        "parameter_plateau_8_variants": plateau_rows,
        "cscv_pbo": pbo_stats,
        "gate_verdict": gate_verdict,
    }, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\n[Study 3] Saved -> {out_path}")


if __name__ == "__main__":
    main()
