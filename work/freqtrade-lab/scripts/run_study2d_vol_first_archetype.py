"""
Study 2D: 验证扩充 48 币宇宙的关键工程修正 —— 「波动率优先（Vol-First）分型规则」vs「旧 VR12 优先分型规则」。

问题根因（已在 Study 2 实证暴露）：
- 旧规则先查 `VR12 < 0.935 & VR24 < 0.97 -> D_MEAN_REVERT`（禁用 C1/C4，仅跑 P1），导致 24 个全新高波动山寨币
  （WLD/TIA/ONDO/PENDLE/FIL/ICP/DYDX 等，ATR4h 3.0%~4.5%）中有 13 个被误判为 D 类低波均值回归币，
  把 OOS24 收益从 UNIFORM 的 +33.9% 拖至 -15.2%！
- 修正规则（对齐生产 archetype.ts 的持续性特征优先级）：
  1. 先查高波：`med_atr4h_pct >= 2.95 or beta >= 1.42` -> `C_HIGHVOL_BETA`（绝不误归 D 类！）
  2. 仅在中低波区间（`med_atr4h_pct < 2.50`）才按 `vr12 < 0.92 and vr24 < 0.96`（或 `med_atr <= 1.65 & beta <= 0.90`）判为 `D_MEAN_REVERT`
  3. 其余按 `med_atr <= 2.35 & beta <= 1.22` 判为 `A_MAJOR_TREND`，否则 `B_TREND_ALT`。

本脚本在 OOS24、LIVE16 与 ALL48（3/5/6 槽）上做严格因果 A/B 对照，实证修复效果！
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

LAB_ROOT = Path(__file__).resolve().parent.parent
USER_DATA = LAB_ROOT / "user_data"
DATA_FUT = USER_DATA / "data" / "binance" / "futures"
CACHE_DIR = USER_DATA / "data" / "binance" / "causal_signal_cache"
STRAT_DIR = USER_DATA / "strategies"

sys.path.insert(0, str(STRAT_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from chan_lab.archetype_router import variance_ratio
from chan_lab.chan_core import wilder_atr14_np
from lab_runner import load_universe_cohorts, run_freqtrade_experiment


def classify_vol_first_series(
    closes: np.ndarray, highs: np.ndarray, lows: np.ndarray, times: np.ndarray,
    btc_c: np.ndarray, btc_t: np.ndarray, symbol: str, recalc_every: int = 42,
) -> list[str]:
    n = len(closes)
    out = ["B_TREND_ALT"] * n
    cur = "A_MAJOR_TREND" if symbol == "BTCUSDT" else "B_TREND_ALT"
    btc_map = {int(btc_t[i]): float(btc_c[i]) for i in range(len(btc_t))}

    for i in range(n):
        if i < 220:
            out[i] = cur
            continue
        if i == 220 or (i - 220) % recalc_every == 0:
            st = max(0, i - 1079)
            c, h, l, t = closes[st : i + 1], highs[st : i + 1], lows[st : i + 1], times[st : i + 1]
            atr = wilder_atr14_np(h, l, c)
            idxs = np.arange(30, len(c), 2)
            vp = (atr[idxs] / c[idxs]) * 100.0
            vp = vp[np.isfinite(vp)]
            med_atr = float(np.median(vp)) if len(vp) else 2.5

            lr = np.diff(np.log(np.maximum(c, 1e-12)))
            vr12 = variance_ratio(lr, 12)
            vr24 = variance_ratio(lr, 24)

            beta = 1.0 if symbol == "BTCUSDT" else 1.15
            if symbol != "BTCUSDT":
                xs, ys = [], []
                for k in range(1, len(t)):
                    t0, t1 = int(t[k - 1]), int(t[k])
                    if t0 in btc_map and t1 in btc_map and btc_map[t0] > 0 and btc_map[t1] > 0 and c[k - 1] > 0 and c[k] > 0:
                        xs.append(float(np.log(btc_map[t1] / btc_map[t0])))
                        ys.append(float(np.log(c[k] / c[k - 1])))
                if len(xs) >= 80:
                    xa, ya = np.asarray(xs), np.asarray(ys)
                    vx = float(np.sum((xa - xa.mean()) ** 2))
                    if vx > 1e-12:
                        beta = float(np.sum((xa - xa.mean()) * (ya - ya.mean())) / vx)

            # Vol-First strict causal hierarchy!
            if med_atr >= 2.95 or beta >= 1.42:
                cur = "C_HIGHVOL_BETA"
            elif (med_atr <= 2.45 and vr12 < 0.92 and vr24 < 0.96) or (med_atr <= 1.65 and beta <= 0.90):
                cur = "D_MEAN_REVERT"
            elif med_atr <= 2.35 and beta <= 1.22:
                cur = "A_MAJOR_TREND"
            else:
                cur = "B_TREND_ALT"
        out[i] = cur
    return out


def main() -> None:
    print("[Study 2D] Updating causal signal cache with Vol-First Archetype column (`arch_vol_first`)...")
    btc4 = pd.read_feather(DATA_FUT / "BTC_USDT_USDT-4h-futures.feather").sort_values("date").reset_index(drop=True)
    btc_c = btc4["close"].to_numpy(dtype=np.float64)
    btc_t = (btc4["date"].astype("int64") // 10**9).to_numpy(dtype=np.int64)

    dist_old: dict[str, int] = {}
    dist_new: dict[str, int] = {}
    for f in sorted(CACHE_DIR.glob("*-4h-signals.feather")):
        sym = f.name.replace("-4h-signals.feather", "")
        df = pd.read_feather(f)
        t4 = (df["date"].astype("int64") // 10**9).to_numpy(dtype=np.int64)
        new_s = classify_vol_first_series(
            df["close"].to_numpy(dtype=np.float64),
            df["high"].to_numpy(dtype=np.float64),
            df["low"].to_numpy(dtype=np.float64),
            t4, btc_c, btc_t, sym,
        )
        old_last = str(df["arch_causal"].iloc[-1])
        new_last = str(new_s[-1])
        dist_old[old_last] = dist_old.get(old_last, 0) + 1
        dist_new[new_last] = dist_new.get(new_last, 0) + 1
        df["arch_vr_first"] = df["arch_causal"]
        df["arch_causal"] = new_s
        df.to_feather(f)

    print(f"  Old VR-First 48-coin dist: {dist_old}")
    print(f"  New Vol-First 48-coin dist: {dist_new}")

    cohorts = load_universe_cohorts()
    results = {}
    specs = [
        ("V2_LIVE16_VOLFIRST_3S", cohorts["LIVE_16"], 3, 2, 1.0),
        ("V2_OOS24_VOLFIRST_3S", cohorts["NEW_OOS_24"], 3, 2, 1.0),
        ("V2_OOS24_VOLFIRST_5S", cohorts["NEW_OOS_24"], 5, 3, 1.0),
        ("V2_ALL48_VOLFIRST_3S", cohorts["ALL_48"], 3, 2, 1.0),
        ("V2_ALL48_VOLFIRST_5S", cohorts["ALL_48"], 5, 3, 1.0),
        ("V2_ALL48_VOLFIRST_6S_2X", cohorts["ALL_48"], 6, 4, 2.0),
        ("V2_5Y_OOS11_VOLFIRST_3S", cohorts["FULL5Y_OOS"], 3, 2, 1.0),
        ("V2_5Y_ALL30_VOLFIRST_5S", cohorts["FULL5Y_ALL"], 5, 3, 1.0),
    ]
    for name, pairs, slots, same_dir, lev in specs:
        tr = "20220201-20261130" if "5Y_" in name else "20231204-20261130"
        slot_cap = round(min(0.33, 0.90 / slots), 3)
        r = run_freqtrade_experiment(
            name, "Adaptive3DRouterStrategy", pairs, timerange=tr, wallet=600.0, max_open_trades=slots, fee=0.0012,
            env_overrides={
                "FT_USE_FEATURE_CACHE": "1",
                "FT_ROUTER_MODE": "ARCH_M2_CAUSAL",
                "FT_SUB_STRATS": "C1,P1,C4",
                "FT_RISK_PCT": "0.01",
                "FT_EQUITY_CAP_USD": "600",
                "FT_LEVERAGE": str(lev),
                "FT_MAX_SAME_DIR": str(same_dir),
                "FT_MAX_SLOT_NOTIONAL_PCT": str(slot_cap),
            },
        )
        c = {k: v for k, v in r.items() if k not in ("daily_returns", "daily_dates", "equity_curve")}
        results[name] = c
        print(
            f"  {name:26s} | Pairs={len(pairs):2d} | Slots={slots} | Lev={lev:.0f}x | Ret={c['total_profit_pct']:+7.2f}% | "
            f"DD={c['max_dd_pct']:5.2f}% | SR={c['sharpe_ann']:5.2f} | Cal={c['calmar']:5.2f} | PF={c['profit_factor']:4.2f} | N={c['trades']:4d}"
        )

    out = USER_DATA / "experiments" / "study2d_vol_first_archetype.json"
    out.write_text(json.dumps({"dist_old": dist_old, "dist_new": dist_new, "results": results}, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"[Study 2D] Saved -> {out}")


if __name__ == "__main__":
    main()
