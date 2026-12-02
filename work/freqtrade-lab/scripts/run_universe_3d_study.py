"""
探索点 2 实证主程序：扩充 48 币宇宙（含 24 全新严格样本外盲测币）× 3D「场景 × 空间 × 时间」路由矩阵研究。

产出：user_data/experiments/study2_universe_3d_results.json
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
CACHE_DIR = USER_DATA / "data" / "binance" / "causal_signal_cache"

sys.path.insert(0, str(STRAT_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from chan_lab.archetype_router import normalize_symbol
from chan_lab.macro_regime import classify_macro_regime_causal
from lab_runner import load_universe_cohorts, run_freqtrade_experiment


def compact_res(r: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in r.items() if k not in ("daily_returns", "daily_dates", "equity_curve", "raw_trades_summary")}


def build_3d_cell_matrix(trades: list[dict[str, Any]], btc_macro: pd.DataFrame) -> dict[str, Any]:
    """
    从 48 币全量 Freqtrade 成交明细中，按真实 3D 坐标：
      (宏观场景 BULL/BEAR/SIDEWAYS) × (币种空间分型 A/B/C/D) × (子策略/时间维度 C1_4h / P1_4h / C4_1h / MR_4h)
    构建全量经验绩效矩阵，精确回答“什么场景 × 什么时间 × 什么空间用什么策略”！
    """
    avail = (btc_macro["available_at"].astype("int64") // 10**9).to_numpy()
    regs = btc_macro["regime_causal"].to_numpy()

    # Load each coin's causal archetype timeline once
    arch_maps: dict[str, tuple[np.ndarray, np.ndarray]] = {}
    for f in CACHE_DIR.glob("*-4h-signals.feather"):
        sym = f.name.replace("-4h-signals.feather", "")
        df = pd.read_feather(f)[["date", "arch_causal"]]
        ts = (df["date"].astype("int64") // 10**9).to_numpy()
        arch_maps[sym] = (ts, df["arch_causal"].to_numpy())

    cells: dict[str, dict[str, Any]] = {}
    by_arch: dict[str, dict[str, Any]] = {}
    by_sector: dict[str, dict[str, Any]] = {}

    manifest = json.loads((USER_DATA / "universe_manifest.json").read_text(encoding="utf-8"))
    sec_map = {c["symbol"]: c["sector"] for c in manifest["coins"]}
    coh_map = {c["symbol"]: c["cohort"] for c in manifest["coins"]}

    for t in trades:
        sym = normalize_symbol(t["pair"])
        ots = int(pd.Timestamp(t["open_date"]).timestamp())
        # Macro regime
        r_idx = int(np.searchsorted(avail, ots, side="right")) - 1
        reg = str(regs[r_idx]) if r_idx >= 0 else "SIDEWAYS"
        # Archetype
        arch = "B_TREND_ALT"
        if sym in arch_maps:
            ats, av = arch_maps[sym]
            a_idx = int(np.searchsorted(ats, ots, side="right")) - 1
            if a_idx >= 0:
                arch = str(av[a_idx])
        sub = (t.get("enter_tag") or "C1").split("_")[0]
        pnl = float(t["profit_abs"])
        pr = float(t["profit_ratio"]) * 100.0
        sec = sec_map.get(sym, "Other")

        for store, key in [
            (cells, f"{reg}|{arch}|{sub}"),
            (by_arch, f"{arch}|{sub}"),
            (by_sector, f"{sec}|{sub}"),
        ]:
            b = store.setdefault(key, {"trades": 0, "wins": 0, "pnl": 0.0, "gross_win": 0.0, "gross_loss": 0.0, "ret_sum": 0.0, "oos_trades": 0, "oos_pnl": 0.0})
            b["trades"] += 1
            if pnl > 0:
                b["wins"] += 1
                b["gross_win"] += pnl
            else:
                b["gross_loss"] += abs(pnl)
            b["pnl"] += pnl
            b["ret_sum"] += pr
            if coh_map.get(sym) == "NEW_OOS_26":
                b["oos_trades"] += 1
                b["oos_pnl"] += pnl

    def finalize(d: dict[str, dict[str, Any]]) -> dict[str, Any]:
        out = {}
        for k, v in sorted(d.items()):
            n = v["trades"]
            out[k] = {
                "trades": n,
                "win_rate_pct": round(v["wins"] / n * 100.0, 1) if n else 0.0,
                "pnl_usd": round(v["pnl"], 2),
                "avg_ret_pct": round(v["ret_sum"] / n, 2) if n else 0.0,
                "profit_factor": round(v["gross_win"] / v["gross_loss"], 2) if v["gross_loss"] > 1e-9 else (99.0 if v["gross_win"] > 0 else 0.0),
                "oos_trades": v["oos_trades"],
                "oos_pnl_usd": round(v["oos_pnl"], 2),
            }
        return out

    return {
        "matrix_regime_arch_sub": finalize(cells),
        "matrix_arch_sub": finalize(by_arch),
        "matrix_sector_sub": finalize(by_sector),
    }


def main() -> None:
    print("[Study 2] Running 48-Coin Expanded Universe (incl. 24 Brand-New OOS) & 3D Routing Matrix...")
    cohorts = load_universe_cohorts()
    btc_1d = pd.read_feather(DATA_FUT / "BTC_USDT_USDT-1d-futures.feather").sort_values("date").reset_index(drop=True)
    btc_macro = classify_macro_regime_causal(btc_1d, confirm_days=4)

    common_env = {"FT_USE_FEATURE_CACHE": "1", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600", "FT_LEVERAGE": "1.0"}

    # --- Part A: Universe Expansion & Routing Ablation (Common 3Y window 20231204-20261130) ---
    # Note: coins listed in 2024-01~04 naturally join on their listing date (realistic no-future-listing!)
    specs = [
        # 16 Live Coins
        ("U16_UNIFORM_3S", cohorts["LIVE_16"], 3, 2, "UNIFORM_M2"),
        ("U16_ARCH_CAUSAL_3S", cohorts["LIVE_16"], 3, 2, "ARCH_M2_CAUSAL"),
        ("U16_ADAPTIVE_3D_3S", cohorts["LIVE_16"], 3, 2, "ADAPTIVE_3D_CAUSAL"),
        # 24 Existing Coins
        ("U24_ARCH_CAUSAL_3S", cohorts["EXISTING_24"], 3, 2, "ARCH_M2_CAUSAL"),
        ("U24_ADAPTIVE_3D_3S", cohorts["EXISTING_24"], 3, 2, "ADAPTIVE_3D_CAUSAL"),
        # 24 BRAND-NEW STRICTLY OOS COINS (never seen in prior research!)
        ("OOS24_UNIFORM_3S", cohorts["NEW_OOS_24"], 3, 2, "UNIFORM_M2"),
        ("OOS24_ARCH_CAUSAL_3S", cohorts["NEW_OOS_24"], 3, 2, "ARCH_M2_CAUSAL"),
        ("OOS24_ADAPTIVE_3D_3S", cohorts["NEW_OOS_24"], 3, 2, "ADAPTIVE_3D_CAUSAL"),
        ("OOS24_ADAPTIVE_3D_5S", cohorts["NEW_OOS_24"], 5, 3, "ADAPTIVE_3D_CAUSAL"),
        # FULL 48-COIN UNIVERSE (comparing 3 slots vs 5 slots vs 6 slots!)
        ("ALL48_UNIFORM_3S", cohorts["ALL_48"], 3, 2, "UNIFORM_M2"),
        ("ALL48_ARCH_CAUSAL_3S", cohorts["ALL_48"], 3, 2, "ARCH_M2_CAUSAL"),
        ("ALL48_ADAPTIVE_3D_3S", cohorts["ALL_48"], 3, 2, "ADAPTIVE_3D_CAUSAL"),
        ("ALL48_ARCH_CAUSAL_5S", cohorts["ALL_48"], 5, 3, "ARCH_M2_CAUSAL"),
        ("ALL48_ADAPTIVE_3D_5S", cohorts["ALL_48"], 5, 3, "ADAPTIVE_3D_CAUSAL"),
        ("ALL48_ADAPTIVE_3D_6S", cohorts["ALL_48"], 6, 4, "ADAPTIVE_3D_CAUSAL"),
    ]

    results_3y = {}
    for name, pairs, max_open, max_same, mode in specs:
        slot_cap = round(min(0.33, 0.90 / max_open), 3)
        env = {
            **common_env,
            "FT_ROUTER_MODE": mode,
            "FT_MAX_SAME_DIR": str(max_same),
            "FT_MAX_SLOT_NOTIONAL_PCT": str(slot_cap),
        }
        res = run_freqtrade_experiment(name, "Adaptive3DRouterStrategy", pairs, timerange="20231204-20261130", wallet=600.0, max_open_trades=max_open, fee=0.0012, env_overrides=env, keep_trades=False)
        c = compact_res(res)
        results_3y[name] = c
        print(
            f"  {name:24s} | Pairs={len(pairs):2d} | Slots={max_open} | Ret={c['total_profit_pct']:+7.2f}% | "
            f"DD={c['max_dd_pct']:5.2f}% | SR={c['sharpe_ann']:5.2f} | Cal={c['calmar']:5.2f} | "
            f"PF={c['profit_factor']:4.2f} | N={c['trades']:4d} | WR={c['win_rate_pct']:4.1f}%"
        )

    # --- Part B: 5-Year Full-Cycle on 11 Pure-OOS 2022 Survivors + All 30 Full-5Y Coins ---
    print("\n[Study 2B] 5-Year Full-Cycle (20220201-20261130) Pure-OOS Survivors & All-30 5Y Universe:")
    results_5y = {}
    for name, pairs, max_open, max_same, mode in [
        ("5Y_OOS11_ARCH_CAUSAL_3S", cohorts["FULL5Y_OOS"], 3, 2, "ARCH_M2_CAUSAL"),
        ("5Y_OOS11_ADAPTIVE_3D_3S", cohorts["FULL5Y_OOS"], 3, 2, "ADAPTIVE_3D_CAUSAL"),
        ("5Y_ALL30_ARCH_CAUSAL_5S", cohorts["FULL5Y_ALL"], 5, 3, "ARCH_M2_CAUSAL"),
        ("5Y_ALL30_ADAPTIVE_3D_5S", cohorts["FULL5Y_ALL"], 5, 3, "ADAPTIVE_3D_CAUSAL"),
    ]:
        slot_cap = round(min(0.33, 0.90 / max_open), 3)
        env = {**common_env, "FT_ROUTER_MODE": mode, "FT_MAX_SAME_DIR": str(max_same), "FT_MAX_SLOT_NOTIONAL_PCT": str(slot_cap)}
        res = run_freqtrade_experiment(name, "Adaptive3DRouterStrategy", pairs, timerange="20220201-20261130", wallet=600.0, max_open_trades=max_open, fee=0.0012, env_overrides=env, keep_trades=False)
        c = compact_res(res)
        results_5y[name] = c
        print(
            f"  {name:26s} | Pairs={len(pairs):2d} | Ret={c['total_profit_pct']:+7.2f}% | DD={c['max_dd_pct']:5.2f}% | "
            f"SR={c['sharpe_ann']:5.2f} | PF={c['profit_factor']:4.2f} | 2022={c['yearly_return_pct'].get('2022', 0):+5.1f}%"
        )

    # --- Part C: Unconstrained Single-Strategy 48-Coin 3D Matrix Attribution (max_open=48 so no slot distortion!) ---
    print("\n[Study 2C] Unconstrained 48-Coin 3D Cell Attribution (C1 / P1 / C4 / MR across all Regimes × Archetypes):")
    all_cell_trades: list[dict[str, Any]] = []
    for sub in ("C1", "P1", "C4", "MR"):
        env = {
            **common_env,
            "FT_ROUTER_MODE": "UNIFORM_M2" if sub != "MR" else "ADAPTIVE_3D_CAUSAL",
            "FT_SUB_STRATS": sub,
            "FT_MAX_SAME_DIR": "48",
            "FT_MAX_SLOT_NOTIONAL_PCT": "0.10",
            "FT_EQUITY_CAP_USD": "10000",
            "FT_CENTER_RATCHET": "0",  # Fast clean attribution across 48 unconstrained slots
        }
        # For MR run on all coins in all regimes by using RegimeSidewaysMRStrategy ALWAYS_ON? Better: run each strategy standalone!
        if sub == "MR":
            r = run_freqtrade_experiment(
                "CELL_ALL48_MR", "RegimeSidewaysMRStrategy", cohorts["ALL_48"],
                timerange="20231204-20261130", wallet=10000.0, max_open_trades=48, fee=0.0012,
                env_overrides={"FT_MR_GATE": "ALWAYS_ON", "FT_RISK_PCT": "0.005", "FT_EQUITY_CAP_USD": "10000", "FT_LEVERAGE": "1.0"},
                keep_trades=True,
            )
        else:
            r = run_freqtrade_experiment(
                f"CELL_ALL48_{sub}", "Adaptive3DRouterStrategy", cohorts["ALL_48"],
                timerange="20231204-20261130", wallet=10000.0, max_open_trades=48, fee=0.0012,
                env_overrides={**env, "FT_RISK_PCT": "0.005"},
                keep_trades=True,
            )
        print(f"  CELL {sub:3s} (48 coins unconstrained) | Trades={r['trades']:4d} | WR={r['win_rate_pct']:4.1f}% | PF={r['profit_factor']:4.2f} | Ret={r['total_profit_pct']:+6.2f}%")
        all_cell_trades.extend(r["raw_trades_summary"])

    matrix_3d = build_3d_cell_matrix(all_cell_trades, btc_macro)

    # Also summarize the 48-coin causal archetype distribution
    cache_sum = json.loads((CACHE_DIR / "cache_summary.json").read_text(encoding="utf-8"))
    arch_counts: dict[str, list[str]] = {}
    for row in cache_sum["coins"]:
        arch_counts.setdefault(row["latest_arch_causal"], []).append(row["symbol"])

    out_path = USER_DATA / "experiments" / "study2_universe_3d_results.json"
    out_path.write_text(json.dumps({
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "archetype_48_distribution": {k: {"count": len(v), "symbols": v} for k, v in sorted(arch_counts.items())},
        "results_3y_cohorts": results_3y,
        "results_5y_cohorts": results_5y,
        "matrix_3d": matrix_3d,
    }, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\n[Study 2] Saved -> {out_path}")


if __name__ == "__main__":
    main()
