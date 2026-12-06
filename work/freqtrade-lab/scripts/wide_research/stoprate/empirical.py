#!/usr/bin/env python
"""
决定性检验：不用正态假设，直接从四年面板数「8 根内 ≥25% 逆行」的经验频率。

对每个标的、每个历史起点 t：
  多头逆行 = (close[t] - min(low[t+1..t+8])) / close[t]
  空头逆行 = (max(high[t+1..t+8]) - close[t]) / close[t]
统计 ≥25% 的比例，再按实盘方向加权求和 = 该组合 32h 的经验期望止损次数。

这绕开了正态/反射原理对厚尾的低估。
"""

from __future__ import annotations

import io
import json
import math
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[5]
PANEL = ROOT / "work/freqtrade-lab/user_data/data/binance_wide/panels"
OUT = Path(__file__).resolve().parent  # 需先放入 events.json / result.json
N = 8
STOP = 0.25


def main() -> None:
    rows = json.load(io.open(OUT / "result.json", encoding="utf-8"))
    close = pd.read_parquet(PANEL / "close.parquet")
    high = pd.read_parquet(PANEL / "high.parquet")
    low = pd.read_parquet(PANEL / "low.parquet")

    print(f"{'symbol':<12}{'dir':<7}{'样本数':>8}{'经验P(25%)':>12}{'高斯P':>9}{'倍数':>7}")
    tot = 0.0
    detail = []
    for r in rows:
        s = r["symbol"]
        if s not in close.columns:
            print(f"{s:<12} 面板无此币（新上市），跳过")
            continue
        c = close[s].to_numpy(dtype=float)
        h = high[s].to_numpy(dtype=float)
        l = low[s].to_numpy(dtype=float)
        n = len(c)
        long_hits = 0
        short_hits = 0
        valid = 0
        for t in range(n - N):
            base = c[t]
            if not np.isfinite(base) or base <= 0:
                continue
            seg_h = h[t + 1 : t + 1 + N]
            seg_l = l[t + 1 : t + 1 + N]
            if not np.isfinite(seg_h).any() or not np.isfinite(seg_l).any():
                continue
            valid += 1
            lo = np.nanmin(seg_l)
            hi = np.nanmax(seg_h)
            if (base - lo) / base >= STOP:
                long_hits += 1
            if (hi - base) / base >= STOP:
                short_hits += 1
        if valid == 0:
            continue
        hits = long_hits if r["dir"] == "LONG" else short_hits
        p = hits / valid
        tot += p
        sig = (r["hist_median_vol_pct"] or 0) / 100.0
        sig8 = sig * math.sqrt(N)
        pg = min(1.0, 2 * 0.5 * (1 + math.erf(-(STOP / sig8) / math.sqrt(2)))) if sig8 > 0 else 0.0
        ratio = p / pg if pg > 1e-9 else float("inf")
        detail.append({"symbol": s, "dir": r["dir"], "n": valid, "p_emp": p, "p_gauss": pg})
        print(f"{s:<12}{r['dir']:<7}{valid:>8}{p*100:>11.3f}%{pg*100:>8.3f}%{ratio:>7.1f}")

    print("\n=== 组合 32h 经验期望止损次数 ===")
    print(f"经验（厚尾真实分布）: {tot:.3f} 次")
    print(f"回测隐含:            {135/1461*32.17/24:.3f} 次")
    print(f"实盘观测:            2 次")
    if tot > 0:
        p_ge2 = 1 - math.exp(-tot) * (1 + tot)
        print(f"P(>=2次 | 经验 λ={tot:.3f}) = {p_ge2*100:.2f}%")
    json.dump(detail, io.open(OUT / "empirical.json", "w", encoding="utf-8"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()