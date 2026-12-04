"""
全市场宽池面板与严格因果动态选币器构建脚本。

功能：
1. 读取 binance_wide/{ohlcv_4h, funding_8h} 中全部 250~360 个永续合约（含已下架合约）；
2. 对齐至统一 4h UTC 时间网格，构造高密度宽表矩阵（parquet 缓存）：
   - open, high, low, close, volume, quote_volume, taker_buy_ratio, funding_rate, atr14
   - vol_rank_30d（严格使用 t-1 及之前的 30 天滚动日均成交额排名，绝对零未来函数）
   - age_bars（严格因果累计已上市 4h bar 数）
   - is_last_bar（历史已下架合约的最后一根有效 bar，用于施加真实退市强平与 100 bps 惩罚滑点）
3. 多进程计算与实盘 trade-engine 100% 对齐的原版 C1 + P1 4h 信号面板（复用 chan_lab.signals_m2）。
"""

from __future__ import annotations

import concurrent.futures
import json
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

LAB_ROOT = Path(__file__).resolve().parent.parent.parent
STRAT_ROOT = LAB_ROOT / "user_data" / "strategies"
if str(STRAT_ROOT) not in sys.path:
    sys.path.insert(0, str(STRAT_ROOT))

from chan_lab.chan_regime import compute_causal_indicators
from chan_lab.signals_m2 import compute_m2_signals_for_symbol

WIDE_DIR = LAB_ROOT / "user_data" / "data" / "binance_wide"
OHLCV_DIR = WIDE_DIR / "ohlcv_4h"
FUNDING_DIR = WIDE_DIR / "funding_8h"
MANIFEST_PATH = WIDE_DIR / "full_universe_manifest.json"
PANEL_DIR = WIDE_DIR / "panels"

GRID_START = pd.Timestamp("2022-11-01 00:00:00+00:00")
GRID_END = pd.Timestamp("2026-11-30 20:00:00+00:00")


def _compute_symbol_signals(args: tuple[str, Path]) -> tuple[str, pd.DataFrame] | None:
    sym, ohlcv_path = args
    df = pd.read_parquet(ohlcv_path)
    if df.empty or len(df) < 35:
        return None
    df = df.sort_values("date").drop_duplicates("date").reset_index(drop=True)
    vol = df["volume"].to_numpy(dtype=np.float64)
    tbv = df["taker_buy_base_vol"].to_numpy(dtype=np.float64)
    tbr = np.full_like(vol, np.nan, dtype=np.float64)
    np.divide(tbv, vol, out=tbr, where=vol > 1e-12)
    tbr = np.clip(tbr, 0.0, 1.0)

    dummy_1h = df[["date", "open", "high", "low", "close", "volume"]].iloc[:20].copy()
    sig = compute_m2_signals_for_symbol(
        df_1h=dummy_1h,
        df_4h=df[["date", "open", "high", "low", "close", "volume"]],
        funding_df=None,
        tbr_1h=None,
        tbr_4h=tbr,
        compute_c4=False,
    )
    out = sig.df_4h[["date", "c1_dir", "c1_sl_dist", "p1_dir", "p1_sl_dist", "atr_4h", "donch_half_low", "donch_half_high"]].copy()
    # Encode htf_dir as int8: 1=long, -1=short, 0=neutral
    hd_map = {"long": 1, "short": -1, "neutral": 0}
    out["htf_dir_i"] = sig.df_4h["htf_dir"].map(hd_map).fillna(0).astype(np.int8)
    out["tbr_4h"] = np.where(np.isfinite(tbr), tbr, 0.5)
    return sym, out


def build_panels() -> None:
    t0 = time.time()
    PANEL_DIR.mkdir(parents=True, exist_ok=True)
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    meta_list = manifest["symbols"]
    symbols = [m["symbol"] for m in meta_list]
    delisted_set = {m["symbol"] for m in meta_list if m["is_delisted"]}
    min_notional_map = {m["symbol"]: float(m["min_notional"]) for m in meta_list}

    grid = pd.date_range(GRID_START, GRID_END, freq="4h", tz="UTC")
    n_t = len(grid)
    n_s = len(symbols)
    print(f"Building panels for {n_s} symbols x {n_t} 4h bars...", flush=True)

    # Pre-allocate float32/float64 matrices
    fields = ["open", "high", "low", "close", "volume", "quote_volume", "tbr", "funding_rate", "atr14"]
    mats: dict[str, np.ndarray] = {k: np.full((n_t, n_s), np.nan, dtype=np.float64) for k in fields}
    age_mat = np.zeros((n_t, n_s), dtype=np.int32)
    last_bar_mat = np.zeros((n_t, n_s), dtype=np.bool_)

    grid_index = pd.Index(grid)

    for j, sym in enumerate(symbols):
        df = pd.read_parquet(OHLCV_DIR / f"{sym}.parquet").sort_values("date").drop_duplicates("date")
        df = df[(df["date"] >= GRID_START) & (df["date"] <= GRID_END)]
        if df.empty:
            continue
        idx = grid_index.get_indexer(df["date"])
        valid = idx >= 0
        idx = idx[valid]
        df = df.iloc[valid].reset_index(drop=True)
        if len(idx) == 0:
            continue

        o = df["open"].to_numpy(np.float64)
        h = df["high"].to_numpy(np.float64)
        l = df["low"].to_numpy(np.float64)
        c = df["close"].to_numpy(np.float64)
        v = df["volume"].to_numpy(np.float64)
        qv = df["quote_volume"].to_numpy(np.float64)
        tbv = df["taker_buy_base_vol"].to_numpy(np.float64)
        tbr = np.full_like(v, 0.5, dtype=np.float64)
        np.divide(tbv, v, out=tbr, where=v > 1e-12)
        tbr = np.clip(tbr, 0.0, 1.0)
        ind = compute_causal_indicators(h, l, c)

        mats["open"][idx, j] = o
        mats["high"][idx, j] = h
        mats["low"][idx, j] = l
        mats["close"][idx, j] = c
        mats["volume"][idx, j] = v
        mats["quote_volume"][idx, j] = qv
        mats["tbr"][idx, j] = tbr
        mats["atr14"][idx, j] = ind.atr14
        age_mat[idx, j] = np.arange(1, len(idx) + 1, dtype=np.int32)

        # Mark delisted terminal bar if contract is delisted OR stopped trading >= 7 days before GRID_END
        last_idx = int(idx[-1])
        if sym in delisted_set or last_idx < n_t - 42:
            last_bar_mat[last_idx, j] = True

        # Funding rate (8h aligned to 4h grid; non-settlement bars are 0.0)
        fp = FUNDING_DIR / f"{sym}.parquet"
        if fp.exists():
            fdf = pd.read_parquet(fp)
            if not fdf.empty:
                fdf = fdf[(fdf["date"] >= GRID_START) & (fdf["date"] <= GRID_END)]
                fidx = grid_index.get_indexer(fdf["date"])
                fvalid = fidx >= 0
                mats["funding_rate"][fidx[fvalid], j] = fdf["funding_rate"].to_numpy(np.float64)[fvalid]

    # Fill missing funding rate with 0.0 where bar exists
    fr = mats["funding_rate"]
    fr[np.isnan(fr)] = 0.0

    # Strictly causal 30-day rolling daily quote volume (shift 1 bar so bar t decision only sees <= t-1)
    # 30 days = 180 4h bars; daily vol = sum of 180 bars / 30 = mean * 6
    qv_df = pd.DataFrame(mats["quote_volume"], index=grid, columns=symbols)
    rolling_30d_daily_qv = (qv_df.fillna(0.0).rolling(180, min_periods=60).mean() * 6.0).shift(1)
    # Require valid close at bar t and at least 5 of last 6 bars active (no stale/halted coin)
    active_df = pd.DataFrame(np.isfinite(mats["close"]), index=grid, columns=symbols)
    recent_active = active_df.rolling(6, min_periods=6).sum() >= 5
    age_df = pd.DataFrame(age_mat, index=grid, columns=symbols).shift(1).fillna(0)

    # Mask ineligible symbols before ranking (age >= 60 days = 360 4h bars, active now, 30d avg >= $2M)
    cand_qv = rolling_30d_daily_qv.where(active_df & recent_active & (age_df >= 360) & (rolling_30d_daily_qv >= 2e6))
    # Cross-sectional rank (1 = highest 30d daily volume)
    vol_rank_30d = cand_qv.rank(axis=1, ascending=False, method="first")

    # Save base panels
    for k in fields:
        pd.DataFrame(mats[k], index=grid, columns=symbols).to_parquet(PANEL_DIR / f"{k}.parquet")
    rolling_30d_daily_qv.to_parquet(PANEL_DIR / "rolling_30d_daily_qv.parquet")
    vol_rank_30d.to_parquet(PANEL_DIR / "vol_rank_30d.parquet")
    pd.DataFrame(age_mat, index=grid, columns=symbols).to_parquet(PANEL_DIR / "age_bars.parquet")
    pd.DataFrame(last_bar_mat, index=grid, columns=symbols).to_parquet(PANEL_DIR / "is_last_bar.parquet")

    print(f"Base OHLCV/funding/dynamic-rank panels saved in {time.time() - t0:.1f}s.", flush=True)

    # Report dynamic universe coverage over time
    study_rank = vol_rank_30d.loc["2023-01-01":"2026-11-30"]
    study_qv = rolling_30d_daily_qv.loc["2023-01-01":"2026-11-30"]
    cov = {}
    for thresh in [5e6, 10e6, 20e6]:
        cnt = ((study_rank.notna()) & (study_qv >= thresh)).sum(axis=1)
        cov[f"ge_{int(thresh/1e6)}M"] = {
            "min": int(cnt.min()), "p25": int(cnt.quantile(0.25)),
            "median": int(cnt.median()), "max": int(cnt.max()),
        }
    delisted_entered = [s for s in delisted_set if (study_rank[s] <= 150).any()]
    print(f"Dynamic universe coverage (age>=60d): {cov}", flush=True)
    print(f"Delisted symbols entering Top-150 historically: {len(delisted_entered)} -> {sorted(delisted_entered)[:15]}", flush=True)

    # Parallel compute exact C1 + P1 4h signals
    t1 = time.time()
    c1_dir = np.zeros((n_t, n_s), dtype=np.int8)
    c1_sl = np.full((n_t, n_s), np.nan, dtype=np.float64)
    p1_dir = np.zeros((n_t, n_s), dtype=np.int8)
    p1_sl = np.full((n_t, n_s), np.nan, dtype=np.float64)
    htf_dir_m = np.zeros((n_t, n_s), dtype=np.int8)
    half_low_m = np.full((n_t, n_s), np.nan, dtype=np.float64)
    half_high_m = np.full((n_t, n_s), np.nan, dtype=np.float64)

    sym_to_j = {s: j for j, s in enumerate(symbols)}
    tasks = [(sym, OHLCV_DIR / f"{sym}.parquet") for sym in symbols]
    done = 0
    with concurrent.futures.ProcessPoolExecutor(max_workers=8) as ex:
        for res in ex.map(_compute_symbol_signals, tasks):
            done += 1
            if res is not None:
                sym, sdf = res
                j = sym_to_j[sym]
                sdf = sdf[(sdf["date"] >= GRID_START) & (sdf["date"] <= GRID_END)]
                idx = grid_index.get_indexer(sdf["date"])
                v = idx >= 0
                idx = idx[v]
                sdf = sdf.iloc[v]
                c1_dir[idx, j] = sdf["c1_dir"].to_numpy(np.int8)
                c1_sl[idx, j] = sdf["c1_sl_dist"].to_numpy(np.float64)
                p1_dir[idx, j] = sdf["p1_dir"].to_numpy(np.int8)
                p1_sl[idx, j] = sdf["p1_sl_dist"].to_numpy(np.float64)
                htf_dir_m[idx, j] = sdf["htf_dir_i"].to_numpy(np.int8)
                half_low_m[idx, j] = sdf["donch_half_low"].to_numpy(np.float64)
                half_high_m[idx, j] = sdf["donch_half_high"].to_numpy(np.float64)
            if done % 60 == 0 or done == len(tasks):
                print(f"  C1/P1 signals computed: {done}/{len(tasks)} ({time.time()-t1:.1f}s)", flush=True)

    pd.DataFrame(c1_dir, index=grid, columns=symbols).to_parquet(PANEL_DIR / "c1_dir.parquet")
    pd.DataFrame(c1_sl, index=grid, columns=symbols).to_parquet(PANEL_DIR / "c1_sl.parquet")
    pd.DataFrame(p1_dir, index=grid, columns=symbols).to_parquet(PANEL_DIR / "p1_dir.parquet")
    pd.DataFrame(p1_sl, index=grid, columns=symbols).to_parquet(PANEL_DIR / "p1_sl.parquet")
    pd.DataFrame(htf_dir_m, index=grid, columns=symbols).to_parquet(PANEL_DIR / "htf_dir.parquet")
    pd.DataFrame(half_low_m, index=grid, columns=symbols).to_parquet(PANEL_DIR / "donch_half_low.parquet")
    pd.DataFrame(half_high_m, index=grid, columns=symbols).to_parquet(PANEL_DIR / "donch_half_high.parquet")

    meta_out = {
        "symbols": symbols,
        "delisted_symbols": sorted(delisted_set),
        "delisted_entered_top150": sorted(delisted_entered),
        "min_notional_map": min_notional_map,
        "coverage": cov,
        "total_c1_signals": int((c1_dir != 0).sum()),
        "total_p1_signals": int((p1_dir != 0).sum()),
        "build_seconds": round(time.time() - t0, 1),
    }
    (PANEL_DIR / "panel_meta.json").write_text(json.dumps(meta_out, indent=2, ensure_ascii=False), encoding="utf-8")
    print(
        f"ALL PANELS READY in {time.time() - t0:.1f}s! "
        f"C1 signals={meta_out['total_c1_signals']}, P1 signals={meta_out['total_p1_signals']}",
        flush=True,
    )


if __name__ == "__main__":
    build_panels()
