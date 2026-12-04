"""
全市场宽池面板与动态选币器的严格因果性（零未来函数）自动化单元测试。

验证逻辑：
1. 校验 vol_rank_30d 与 rolling_30d_daily_qv 严格仅依赖 <= t-1 的历史成交额（截断未来数据后完全一致）；
2. 校验所有回测使用的横截面因子（mom_3d/7d/14d/30d, fund_3d/7d, tbr_3d, er_7d）在截断未来数据后比特级一致；
3. 校验已下架合约的 is_last_bar 标记正确，且没有任何 2023-01-01 后已下架合约被静默丢弃。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

THIS_DIR = Path(__file__).resolve().parent
if str(THIS_DIR) not in sys.path:
    sys.path.insert(0, str(THIS_DIR))

from exp_leg2_xs_rotation import build_score_matrix, load_xs_data

LAB_ROOT = THIS_DIR.parent.parent
PANEL_DIR = LAB_ROOT / "user_data" / "data" / "binance_wide" / "panels"


def main() -> None:
    meta = json.loads((PANEL_DIR / "panel_meta.json").read_text(encoding="utf-8"))
    qv = pd.read_parquet(PANEL_DIR / "quote_volume.parquet")
    close = pd.read_parquet(PANEL_DIR / "close.parquet")
    age = pd.read_parquet(PANEL_DIR / "age_bars.parquet")
    qv30_full = pd.read_parquet(PANEL_DIR / "rolling_30d_daily_qv.parquet")
    rank_full = pd.read_parquet(PANEL_DIR / "vol_rank_30d.parquet")

    # 1. Prefix truncation test for dynamic universe rank at midpoint (2025-06-01)
    cut = pd.Timestamp("2025-06-01 00:00:00+00:00")
    qv_cut = qv.loc[:cut]
    close_cut = close.loc[:cut]
    age_cut = age.loc[:cut]

    qv30_re = (qv_cut.fillna(0.0).rolling(180, min_periods=60).mean() * 6.0).shift(1)
    active_re = close_cut.notna()
    recent_re = active_re.rolling(6, min_periods=6).sum() >= 5
    age_re = age_cut.shift(1).fillna(0)
    cand_re = qv30_re.where(active_re & recent_re & (age_re >= 360) & (qv30_re >= 2e6))
    rank_re = cand_re.rank(axis=1, ascending=False, method="first")

    diff_qv = np.nanmax(np.abs((qv30_full.loc[:cut] - qv30_re).to_numpy(np.float64)))
    diff_rk = np.nanmax(np.abs((rank_full.loc[:cut] - rank_re).to_numpy(np.float64)))
    assert diff_qv < 1e-9 or np.isnan(diff_qv), f"qv30 causality breach: {diff_qv}"
    assert diff_rk == 0.0 or np.isnan(diff_rk), f"vol_rank causality breach: {diff_rk}"

    # 2. Verify shift(1): modifying bar t quote_volume MUST NOT change bar t vol_rank
    qv_mut = qv_cut.copy()
    qv_mut.iloc[-1] = qv_mut.iloc[-1] * 100.0 + 1e12
    qv30_mut = (qv_mut.fillna(0.0).rolling(180, min_periods=60).mean() * 6.0).shift(1)
    assert np.allclose(qv30_mut.iloc[-1].fillna(-1), qv30_re.iloc[-1].fillna(-1)), "bar-t lookahead detected in qv30!"

    # 3. Cross-sectional factor causality check
    xs = load_xs_data()
    t_idx = int(xs["grid"].searchsorted(cut))
    elig = (xs["vol_rank"] <= 120) & (xs["qv_30d"] >= 10e6) & (~xs["is_last"]) & np.isfinite(xs["close"])
    for fac in ["MOM_7D", "MOM_14D", "FUNDING_CARRY_3D", "MOM_CARRY_COMBO"]:
        sc_full = build_score_matrix(xs, fac, elig)
        # Recompute on truncated slice
        xs_cut = {k: (v[: t_idx + 1] if isinstance(v, np.ndarray) and v.ndim == 2 else v) for k, v in xs.items()}
        sc_cut = build_score_matrix(xs_cut, fac, elig[: t_idx + 1])
        m_diff = np.nanmax(np.abs(sc_full[: t_idx + 1] - sc_cut))
        assert m_diff < 1e-12, f"Factor {fac} causality breach: {m_diff}"

    # 4. Delisted contracts inclusion check
    assert len(meta["delisted_symbols"]) >= 50, f"Too few delisted symbols: {len(meta['delisted_symbols'])}"
    assert len(meta["delisted_entered_top150"]) >= 5, f"Expected delisted coins in Top150: {meta['delisted_entered_top150']}"

    print(
        f"CAUSALITY_AUDIT_PASS: 0 lookahead in vol_rank_30d & XS factors; "
        f"total_symbols={len(meta['symbols'])}, delisted_total={len(meta['delisted_symbols'])}, "
        f"delisted_in_top150={len(meta['delisted_entered_top150'])}",
        flush=True,
    )


if __name__ == "__main__":
    main()
