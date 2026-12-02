"""
Freqtrade 缠论回测实验室核心单元测试：
1. 缠论与基础指标严格前缀不变性（Prefix Invariance — 零未来函数数学证明）；
2. 因果宏观市场环境识别器零前视检验；
3. 180d 滚动币种性格分型严格因果检验；
4. 风险数学库（DSR / CSCV-PBO / Empirical Kelly / Square-root Market Impact）正确性验证；
5. 6 道上线门禁裁决引擎（PROMOTE / CONDITIONAL / REJECT）边界验证。
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

import numpy as np
import pandas as pd

LAB_ROOT = Path(__file__).resolve().parent.parent
STRAT_DIR = LAB_ROOT / "user_data" / "strategies"
DATA_FUT = LAB_ROOT / "user_data" / "data" / "binance" / "futures"

sys.path.insert(0, str(STRAT_DIR))
sys.path.insert(0, str(LAB_ROOT / "scripts"))

from chan_lab.archetype_router import classify_archetype_causal_window, compute_rolling_archetype_series
from chan_lab.chan_core import causal_daily_ema_direction_from_4h, wilder_atr14_np
from chan_lab.macro_regime import classify_macro_regime_causal
from chan_lab.risk_math import cscv_pbo, deflated_sharpe_ratio, empirical_kelly_analysis, market_impact_bps_oneway
from chan_lab.signals_m2 import compute_m2_signals_for_symbol
from gate_evaluator import evaluate_candidate


class TestChanLabCausalityAndMath(unittest.TestCase):
    def test_prefix_invariance_signals_m2(self) -> None:
        """截断未来 50 根 4h K 线前后，历史任意时点 C1/P1/C4 全部信号必须 100% 比特一致（零未来函数）。"""
        f1 = DATA_FUT / "ETH_USDT_USDT-1h-futures.feather"
        f4 = DATA_FUT / "ETH_USDT_USDT-4h-futures.feather"
        if not (f1.exists() and f4.exists()):
            self.skipTest("ETH feather data not present")

        df_4h = pd.read_feather(f4).tail(750).reset_index(drop=True)
        df_1h = pd.read_feather(f1)
        df_1h = df_1h[df_1h["date"] >= df_4h["date"].iloc[0]].head(3000).reset_index(drop=True)

        full_sig = compute_m2_signals_for_symbol(df_1h, df_4h, compute_c4=True)
        cut_4h = len(df_4h) - 50
        trunc_4h = df_4h.iloc[:cut_4h].reset_index(drop=True)
        trunc_end = trunc_4h["date"].iloc[-1] + pd.Timedelta(hours=3)
        trunc_1h = df_1h[df_1h["date"] <= trunc_end].reset_index(drop=True)
        trunc_sig = compute_m2_signals_for_symbol(trunc_1h, trunc_4h, compute_c4=True)

        np.testing.assert_array_equal(
            full_sig.df_4h["c1_dir"].to_numpy()[:cut_4h],
            trunc_sig.df_4h["c1_dir"].to_numpy(),
        )
        np.testing.assert_array_equal(
            full_sig.df_4h["p1_dir"].to_numpy()[:cut_4h],
            trunc_sig.df_4h["p1_dir"].to_numpy(),
        )
        cut_1h = len(trunc_1h)
        np.testing.assert_array_equal(
            full_sig.df_1h["c4_dir"].to_numpy()[:cut_1h],
            trunc_sig.df_1h["c4_dir"].to_numpy(),
        )

    def test_callback_get_row_at_strictly_closed(self) -> None:
        """回归验证红队 P0-1：_get_row_at(current_time) 严禁返回 date + 1h > current_time 的未收盘 K 线。"""
        from datetime import datetime, timezone
        from ChanM2TripleStrategy import ChanM2TripleStrategy

        class _DummyDP:
            def __init__(self, frame: pd.DataFrame) -> None:
                self._f = frame
            def get_analyzed_dataframe(self, pair: str, tf: str):
                return self._f, None

        dates = pd.date_range("2025-01-01 00:00:00", periods=6, freq="1h", tz="UTC")
        df = pd.DataFrame({"date": dates, "close": [100, 101, 102, 103, 104, 105]})
        strat = ChanM2TripleStrategy.__new__(ChanM2TripleStrategy)
        strat.timeframe = "1h"
        strat.dp = _DummyDP(df)
        row = strat._get_row_at("ETH/USDT:USDT", datetime(2025, 1, 1, 4, 0, tzinfo=timezone.utc))
        self.assertIsNotNone(row)
        # At 04:00 UTC, the 04:00 bar is unclosed! Must return 03:00 bar (close=103), NOT 04:00 (close=104)!
        self.assertEqual(row["date"], pd.Timestamp("2025-01-01 03:00:00", tz="UTC"))
        self.assertEqual(row["close"], 103)

    def test_macro_regime_strict_causality(self) -> None:
        """宏观牛/熊/震荡识别器在截断未来 100 天后，历史状态序列 100% 不变。"""
        f1d = DATA_FUT / "BTC_USDT_USDT-1d-futures.feather"
        if not f1d.exists():
            self.skipTest("BTC 1d feather not present")
        btc = pd.read_feather(f1d).sort_values("date").reset_index(drop=True)
        full = classify_macro_regime_causal(btc, confirm_days=4)
        cut = len(btc) - 100
        trunc = classify_macro_regime_causal(btc.iloc[:cut].reset_index(drop=True), confirm_days=4)
        self.assertEqual(
            list(full["regime_causal"].iloc[:cut]),
            list(trunc["regime_causal"]),
        )

    def test_rolling_archetype_causality(self) -> None:
        """180d 滚动币种分型截断未来 80 根 4h 后，历史分型序列 100% 不变。"""
        f4 = DATA_FUT / "SOL_USDT_USDT-4h-futures.feather"
        fb = DATA_FUT / "BTC_USDT_USDT-4h-futures.feather"
        if not (f4.exists() and fb.exists()):
            self.skipTest("SOL/BTC 4h feather not present")
        d4 = pd.read_feather(f4).tail(1500).reset_index(drop=True)
        db = pd.read_feather(fb).tail(1500).reset_index(drop=True)
        t4 = (d4["date"].astype("int64") // 10**9).to_numpy()
        tb = (db["date"].astype("int64") // 10**9).to_numpy()

        full = compute_rolling_archetype_series(
            d4["close"].to_numpy(), d4["high"].to_numpy(), d4["low"].to_numpy(), t4,
            db["close"].to_numpy(), tb, symbol="SOLUSDT", use_static_for_known=False,
        )
        cut = len(d4) - 80
        trunc = compute_rolling_archetype_series(
            d4["close"].to_numpy()[:cut], d4["high"].to_numpy()[:cut], d4["low"].to_numpy()[:cut], t4[:cut],
            db["close"].to_numpy(), tb, symbol="SOLUSDT", use_static_for_known=False,
        )
        self.assertEqual(full[:cut], trunc)

    def test_risk_math_invariants(self) -> None:
        rng = np.random.default_rng(7)
        # Positive edge series
        r_good = rng.normal(0.0020, 0.01, size=1000)
        dsr = deflated_sharpe_ratio(r_good, n_trials=10)
        self.assertGreater(dsr["sr_ann"], 1.5)
        self.assertGreater(dsr["dsr"], 0.90)

        # Market impact strictly increasing with order notional
        c_small = market_impact_bps_oneway(1000.0, 5_000_000.0, 2.0)
        c_large = market_impact_bps_oneway(200_000.0, 5_000_000.0, 2.0)
        self.assertGreater(c_large, c_small)

        # Empirical Kelly on fat-tail positive expectancy R distribution
        r_mults = np.array([-1.0] * 70 + [3.5] * 25 + [10.0] * 5, dtype=np.float64)
        k = empirical_kelly_analysis(r_mults)
        self.assertGreater(k["kelly_full_pct"], 0.5)
        self.assertAlmostEqual(k["kelly_quarter_pct"], k["kelly_full_pct"] * 0.25, places=1)

        # CSCV-PBO returns valid probability in [0, 1]
        mat = rng.normal(0.0005, 0.01, size=(360, 6))
        pbo = cscv_pbo(mat, n_blocks=8)
        self.assertGreaterEqual(pbo["pbo"], 0.0)
        self.assertLessEqual(pbo["pbo"], 1.0)

    def test_gate_evaluator_rejects_spike_and_promotes_robust(self) -> None:
        bad = evaluate_candidate({
            "name": "SpikeStrategy",
            "lookahead_passed": True,
            "plateau_neighbor_pfs": [0.92, 1.30, 0.88, 0.95],  # F1-style spike!
            "sharpe_ann": 1.2,
            "dsr_n10": 0.7,
            "cscv_pbo": 0.2,
            "bear_2022_ret_pct": -5.0,
            "oos_24_pf": 1.15,
            "ret_20bp_pct": 15.0,
            "max_dd_pct": 15.0,
            "liquidations": 0,
        })
        self.assertEqual(bad["verdict"], "REJECT")

        good = evaluate_candidate({
            "name": "RobustStrategy",
            "lookahead_passed": True,
            "lookahead_evidence": "lookahead-analysis:0-bias + callback-closed-unit-test",
            "plateau_neighbor_pfs": [1.22, 1.28, 1.30, 1.25],
            "sharpe_ann": 1.15,
            "dsr_n10": 0.72,
            "cscv_pbo": 0.25,
            "bear_2022_ret_pct": -3.2,
            "oos_24_pf": 1.21,
            "oos_24_trades": 500,
            "ret_20bp_pct": 42.0,
            "max_dd_pct": 14.5,
            "liquidations": 0,
            "top10_share_pct": 55.0,
        })
        self.assertEqual(good["verdict"], "PROMOTE_TO_DRYRUN_SHADOW")

        # PBO=0.60 must now be HARD REJECT!
        overfit = dict(good)
        overfit = evaluate_candidate({
            "name": "HighPboStrategy",
            "lookahead_passed": True,
            "lookahead_evidence": "verified",
            "plateau_neighbor_pfs": [1.22, 1.28, 1.30, 1.25],
            "sharpe_ann": 1.15,
            "dsr_n10": 0.72,
            "cscv_pbo": 0.60,
            "bear_2022_ret_pct": -3.2,
            "oos_24_pf": 1.21,
            "oos_24_trades": 500,
            "ret_20bp_pct": 42.0,
            "max_dd_pct": 14.5,
            "liquidations": 0,
        })
        self.assertEqual(overfit["verdict"], "REJECT")


if __name__ == "__main__":
    unittest.main()
