"""
Study 1C: 剥离负期望逆势 MR 后，对比纯缠论三核（C1+P1+C4）的：
- 宏观无感知基线（ARCH_M2_CAUSAL）
- 因果宏观软预算倾斜（ADAPTIVE_3D_CAUSAL, 无 MR）
- 上帝视角宏观软预算倾斜（ADAPTIVE_3D_ORACLE, 无 MR）
精确验证宏观体制软倾斜（不含逆势 MR）能否战胜内生自带日线过滤的 M2_TRIPLE。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lab_runner import load_universe_cohorts, run_freqtrade_experiment

USER_DATA = Path(__file__).resolve().parent.parent / "user_data"


def main() -> None:
    cohorts = load_universe_cohorts()
    live16 = cohorts["LIVE_16"]
    full5y = [p for p in cohorts["FULL5Y_ALL"] if p in cohorts["EXISTING_24"]]
    out = {}
    specs = [
        ("5Y_PURE_CHAN_3D_CAUSAL", full5y, "20220201-20261130", "ADAPTIVE_3D_CAUSAL"),
        ("5Y_PURE_CHAN_3D_ORACLE", full5y, "20220201-20261130", "ADAPTIVE_3D_ORACLE"),
        ("3Y_PURE_CHAN_3D_CAUSAL", live16, "20231204-20261130", "ADAPTIVE_3D_CAUSAL"),
        ("3Y_PURE_CHAN_3D_ORACLE", live16, "20231204-20261130", "ADAPTIVE_3D_ORACLE"),
    ]
    for name, pairs, tr, mode in specs:
        r = run_freqtrade_experiment(
            name,
            "Adaptive3DRouterStrategy",
            pairs,
            timerange=tr,
            wallet=600.0,
            max_open_trades=3,
            fee=0.0012,
            env_overrides={
                "FT_USE_FEATURE_CACHE": "1",
                "FT_ROUTER_MODE": mode,
                "FT_SUB_STRATS": "C1,P1,C4",
                "FT_RISK_PCT": "0.01",
                "FT_EQUITY_CAP_USD": "600",
            },
        )
        c = {k: v for k, v in r.items() if k not in ("daily_returns", "daily_dates", "equity_curve")}
        out[name] = c
        print(
            f"  {name:26s} | Ret={c['total_profit_pct']:+7.2f}% | DD={c['max_dd_pct']:5.2f}% | "
            f"SR={c['sharpe_ann']:5.2f} | PF={c['profit_factor']:4.2f} | N={c['trades']:4d} | "
            f"WR={c['win_rate_pct']:4.1f}% | Yr={c['yearly_return_pct']}"
        )
    out_path = USER_DATA / "experiments" / "study1c_pure_chan_soft_tilt.json"
    out_path.write_text(json.dumps(out, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"[Study 1C] Saved -> {out_path}")


if __name__ == "__main__":
    main()
