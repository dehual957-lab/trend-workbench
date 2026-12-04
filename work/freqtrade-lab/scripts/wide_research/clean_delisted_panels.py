"""
清洗 134 个已下架合约的零成交量僵尸 K 线，并精准重算 vol_rank_30d 与真实 is_last_bar。
直接基于本地已下载 parquet 在 ~15 秒内完成增量重建与掩码更新。
"""

from __future__ import annotations

import json
import time
from pathlib import Path

import numpy as np
import pandas as pd

LAB_ROOT = Path(__file__).resolve().parent.parent.parent
WIDE_DIR = LAB_ROOT / "user_data" / "data" / "binance_wide"
OHLCV_DIR = WIDE_DIR / "ohlcv_4h"
PANEL_DIR = WIDE_DIR / "panels"
MANIFEST_PATH = WIDE_DIR / "full_universe_manifest.json"


def main() -> None:
    t0 = time.time()
    meta = json.loads((PANEL_DIR / "panel_meta.json").read_text(encoding="utf-8"))
    delisted_set = set(meta["delisted_symbols"])

    close_df = pd.read_parquet(PANEL_DIR / "close.parquet")
    vol_df = pd.read_parquet(PANEL_DIR / "volume.parquet")
    qv_df = pd.read_parquet(PANEL_DIR / "quote_volume.parquet")
    age_df = pd.read_parquet(PANEL_DIR / "age_bars.parquet")

    grid = close_df.index
    symbols = list(close_df.columns)
    n_t, n_s = close_df.shape

    close_m = close_df.to_numpy(np.float64)
    vol_m = vol_df.to_numpy(np.float64)
    valid_mask = np.isfinite(close_m) & np.isfinite(vol_m) & (vol_m > 0.0)

    # For each symbol, find last bar with volume > 0; mask everything strictly after it
    alive_mask = np.zeros((n_t, n_s), dtype=np.bool_)
    last_bar_mat = np.zeros((n_t, n_s), dtype=np.bool_)
    true_delist_dates: dict[str, str] = {}
    zombie_bars_removed = 0

    for j, sym in enumerate(symbols):
        nz = np.flatnonzero(valid_mask[:, j])
        if len(nz) == 0:
            continue
        first_i = int(nz[0])
        last_i = int(nz[-1])
        alive_mask[first_i : last_i + 1, j] = np.isfinite(close_m[first_i : last_i + 1, j])
        zombie_bars_removed += int(np.isfinite(close_m[last_i + 1 :, j]).sum())
        if sym in delisted_set or last_i < n_t - 42:
            last_bar_mat[last_i, j] = True
            true_delist_dates[sym] = grid[last_i].isoformat()[:10]

    # Mask all float panels where not alive
    for fname in [
        "open.parquet", "high.parquet", "low.parquet", "close.parquet",
        "volume.parquet", "quote_volume.parquet", "tbr.parquet", "atr14.parquet",
        "c1_sl.parquet", "p1_sl.parquet", "donch_half_low.parquet", "donch_half_high.parquet",
    ]:
        p = PANEL_DIR / fname
        if not p.exists():
            continue
        df = pd.read_parquet(p)
        arr = df.to_numpy(np.float64)
        arr[~alive_mask] = np.nan
        pd.DataFrame(arr, index=grid, columns=symbols).to_parquet(p)

    # Mask int/zero panels
    for fname in ["c1_dir.parquet", "p1_dir.parquet", "htf_dir.parquet"]:
        p = PANEL_DIR / fname
        if not p.exists():
            continue
        df = pd.read_parquet(p)
        arr = df.to_numpy(np.int8)
        arr[~alive_mask] = 0
        pd.DataFrame(arr, index=grid, columns=symbols).to_parquet(p)

    # Zero funding where not alive
    fp = PANEL_DIR / "funding_rate.parquet"
    fdf = pd.read_parquet(fp)
    farr = fdf.to_numpy(np.float64)
    farr[~alive_mask] = 0.0
    pd.DataFrame(farr, index=grid, columns=symbols).to_parquet(fp)

    # Recompute strictly causal age_bars, rolling_30d_daily_qv, vol_rank_30d
    age_clean = np.zeros((n_t, n_s), dtype=np.int32)
    for j in range(n_s):
        age_clean[:, j] = np.cumsum(alive_mask[:, j]).astype(np.int32)
        age_clean[~alive_mask[:, j], j] = 0

    qv_clean = pd.read_parquet(PANEL_DIR / "quote_volume.parquet")
    rolling_30d_daily_qv = (qv_clean.fillna(0.0).rolling(180, min_periods=60).mean() * 6.0).shift(1)
    active_df = pd.DataFrame(alive_mask & (vol_m > 0.0), index=grid, columns=symbols)
    recent_active = active_df.rolling(6, min_periods=6).sum() >= 5
    age_shift = pd.DataFrame(age_clean, index=grid, columns=symbols).shift(1).fillna(0)

    cand_qv = rolling_30d_daily_qv.where(active_df & recent_active & (age_shift >= 360) & (rolling_30d_daily_qv >= 2e6))
    vol_rank_30d = cand_qv.rank(axis=1, ascending=False, method="first")

    rolling_30d_daily_qv.to_parquet(PANEL_DIR / "rolling_30d_daily_qv.parquet")
    vol_rank_30d.to_parquet(PANEL_DIR / "vol_rank_30d.parquet")
    pd.DataFrame(age_clean, index=grid, columns=symbols).to_parquet(PANEL_DIR / "age_bars.parquet")
    pd.DataFrame(last_bar_mat, index=grid, columns=symbols).to_parquet(PANEL_DIR / "is_last_bar.parquet")

    # Summary stats
    study_rank = vol_rank_30d.loc["2023-01-01":"2026-11-30"]
    study_qv = rolling_30d_daily_qv.loc["2023-01-01":"2026-11-30"]
    cov = {}
    for thresh in [5e6, 10e6, 20e6]:
        cnt = ((study_rank.notna()) & (study_qv >= thresh)).sum(axis=1)
        cov[f"ge_{int(thresh/1e6)}M"] = {
            "min": int(cnt.min()), "p25": int(cnt.quantile(0.25)),
            "median": int(cnt.median()), "max": int(cnt.max()),
        }
    delisted_in_top150 = sorted(s for s in delisted_set if (study_rank[s] <= 150).any())
    meta["zombie_bars_removed"] = zombie_bars_removed
    meta["delisted_entered_top150"] = delisted_in_top150
    meta["coverage"] = cov
    meta["true_delist_count_2023_2026"] = sum(1 for d in true_delist_dates.values() if "2023-01-01" <= d <= "2026-11-29")
    (PANEL_DIR / "panel_meta.json").write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")

    print(
        f"CLEANED in {time.time()-t0:.1f}s: zombie_bars_removed={zombie_bars_removed}, "
        f"true_delists_in_window={meta['true_delist_count_2023_2026']}, "
        f"delisted_entered_top150={len(delisted_in_top150)}, cov={cov}",
        flush=True,
    )


if __name__ == "__main__":
    main()
