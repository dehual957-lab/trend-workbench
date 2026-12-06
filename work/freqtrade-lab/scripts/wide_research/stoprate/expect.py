#!/usr/bin/env python
"""
把「2 次止损 / 32h」放进概率模型，判断到底是 regime 异常还是回测低估。

对每个持仓用它**自己的历史中位 4h 波动**，算 32h（8 根）内出现 ≥25% 逆行的概率。
用反射原理近似：P(max adverse >= a) ≈ 2·Φ(-a / (σ·√n))。
（漂移忽略；对空头用上行逆行，同一近似。）

然后把这个概率在 16 个仓上求和 = 该组合 32h 的期望止损次数，
与实盘 2 次、回测隐含 0.12 次三方对照。
"""

from __future__ import annotations

import io
import json
import math
from pathlib import Path

OUT = Path(__file__).resolve().parent
N_BARS = 8
STOP = 0.25


def phi(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def main() -> None:
    rows = json.load(io.open(OUT / "result.json", encoding="utf-8"))
    print(f"{'symbol':<12}{'histMedVol%':>12}{'σ√8 %':>9}{'z':>7}{'P(25%逆行)':>12}{'实盘MAE%':>10}  stop")
    tot_hist = 0.0
    tot_live = 0.0
    for r in sorted(rows, key=lambda x: -(x["hist_median_vol_pct"] or 0)):
        sig = (r["hist_median_vol_pct"] or 0) / 100.0
        sig8 = sig * math.sqrt(N_BARS)
        z = STOP / sig8 if sig8 > 0 else float("inf")
        p = min(1.0, 2 * phi(-z))
        tot_hist += p
        lv = (r["live_4h_vol_pct"] or 0) / 100.0
        lv8 = lv * math.sqrt(N_BARS)
        pl = min(1.0, 2 * phi(-(STOP / lv8))) if lv8 > 0 else 0.0
        tot_live += pl
        print(
            f"{r['symbol']:<12}{(r['hist_median_vol_pct'] or 0):>12.3f}{sig8*100:>9.2f}{z:>7.2f}"
            f"{p*100:>11.2f}%{r['mae_pct']:>10.2f}  {'YES' if r['stopped'] else ''}"
        )

    print("\n=== 32h 期望止损次数（16 仓合计）===")
    print(f"用各币历史中位波动:  {tot_hist:.3f} 次")
    print(f"用实盘窗口实际波动:  {tot_live:.3f} 次")
    print(f"回测隐含（135次/4年）: {135/1461*32.17/24:.3f} 次")
    print(f"实盘观测:            2 次")

    for name, lam in (("历史波动模型", tot_hist), ("实盘波动模型", tot_live), ("回测隐含", 135 / 1461 * 32.17 / 24)):
        if lam <= 0:
            continue
        p_ge2 = 1 - math.exp(-lam) * (1 + lam)
        print(f"  P(>=2次 | {name} λ={lam:.3f}) = {p_ge2*100:.2f}%")


if __name__ == "__main__":
    main()