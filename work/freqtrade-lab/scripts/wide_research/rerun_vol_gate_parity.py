#!/usr/bin/env python
"""
vol 控制器样本门槛对照重跑（可复现，入库）。

背景
----
TS 引擎 P0-F 已把最少样本从 60 降到 20（`MIN_VOL_SAMPLE_BARS`），窗口由
`volLookbackBars` 配置；但 Python 参照仍写死 `>=60` / `[-120:]`。
实测第 20~59 根两侧分叉：TS 已缩仓、Python 仍满仓 —— 恰好覆盖 $1,000 爬坡期。

本脚本在**同一 harness、同一宇宙、同一参数**下只切换门槛，量化该分叉对
4 年绩效的影响。绝对值可能与其他报告不同（harness 细节差异），
**有意义的是同 harness 内的差值**。

运行
----
    python -I work/freqtrade-lab/scripts/wide_research/rerun_vol_gate_parity.py
    python -I ... --costs 15,20 --slots 16
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

THIS_DIR = Path(__file__).resolve().parent
if str(THIS_DIR) not in sys.path:
    sys.path.insert(0, str(THIS_DIR))

from exp_leg2_xs_rotation_v2 import load_clean_xs_data  # noqa: E402
from exp_portfolio_blind_audit import (  # noqa: E402
    build_leg_targets_matrix,
    simulate_unified_portfolio,
)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--costs", default="15")
    ap.add_argument("--slots", type=int, default=16)
    ap.add_argument("--equity", type=float, default=1000.0)
    ap.add_argument("--lookback", type=int, default=120)
    args = ap.parse_args()

    t0 = time.time()
    xs = load_clean_xs_data()
    print(f"[load] {len(xs['symbols'])} symbols, {len(xs['grid'])} bars, {time.time()-t0:.1f}s", flush=True)

    # 单腿 TSMOM_ENSEMBLE，与线上 ai-live-wide-tsmom-1000-16s 一致
    w = build_leg_targets_matrix(
        xs,
        leg_type="TSMOM_ENSEMBLE_12H",
        top_n=120,
        min_daily_vol=10e6,
        max_positions=args.slots,
        k_per_side=0,
        max_gross=0.90,
        max_net=0.45,
    )
    print(f"[targets] built {time.time()-t0:.1f}s", flush=True)

    out = []
    for cost in [float(c) for c in args.costs.split(",")]:
        for gate in (60, 20):
            t1 = time.time()
            eq, trades, info = simulate_unified_portfolio(
                xs,
                name=f"gate{gate}_c{cost:g}",
                combined_target_w=w,
                rebal_every_bars=3,
                target_ann_vol=0.11,
                max_gross_cap=0.95,
                cost_bps=cost,
                initial_equity=args.equity,
                enforce_min_notional=True,
                max_open_positions=args.slots,
                vol_min_sample_bars=gate,
                vol_lookback_bars=args.lookback,
            )
            s = eq.dropna()
            ret = float(s.iloc[-1] / args.equity - 1.0)
            daily = s.resample("1D").last().dropna()
            dr = daily.pct_change().dropna()
            sr = float(dr.mean() / dr.std() * np.sqrt(365)) if dr.std() > 0 else 0.0
            dd = float((1 - s / s.cummax()).max())
            row = {
                "gate": gate,
                "cost_bps": cost,
                "ret4y_pct": round(ret * 100, 2),
                "sharpe": round(sr, 3),
                "maxdd_pct": round(dd * 100, 2),
                "final": round(float(s.iloc[-1]), 2),
                "trades": len(trades),
                "secs": round(time.time() - t1, 1),
            }
            out.append(row)
            print(json.dumps(row, ensure_ascii=False), flush=True)

    print("\n=== 同 harness 门槛对照 ===")
    for cost in sorted({r["cost_bps"] for r in out}):
        a = next(r for r in out if r["cost_bps"] == cost and r["gate"] == 60)
        b = next(r for r in out if r["cost_bps"] == cost and r["gate"] == 20)
        print(
            f"cost={cost:g}bps  收益 {a['ret4y_pct']}% -> {b['ret4y_pct']}% "
            f"(Δ{b['ret4y_pct']-a['ret4y_pct']:+.2f}pp)  "
            f"夏普 {a['sharpe']} -> {b['sharpe']}  "
            f"回撤 {a['maxdd_pct']}% -> {b['maxdd_pct']}%"
        )
    print(f"\ntotal {time.time()-t0:.1f}s")


if __name__ == "__main__":
    main()