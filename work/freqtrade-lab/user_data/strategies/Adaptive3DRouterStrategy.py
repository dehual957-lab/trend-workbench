"""
探索点 1 + 2 核心策略：3D「场景 (牛/熊/震荡) × 空间 (A/B/C/D 性格分型) × 时间 (4h/1h)」全自动自适应路由策略。

支持通过环境变量 `FT_ROUTER_MODE` 一键切换 6 种严格对照实验模式（全部共用同一套 Freqtrade 撮合、费用与资金费率内核）：
1. `UNIFORM_M2`       : 无分型、无宏观体制路由（所有币混跑 C1+P1+C4）
2. `ARCH_M2_CAUSAL`   : 仅按 180d 严格因果性格分型路由（现役 M2_TRIPLE 基准）
3. `ARCH_M2_STATIC`   : 按 24 币静态分型路由（仅用于静态 vs 因果对照）
4. `REGIME_HARD_SWITCH`: 按因果宏观体制硬切换专精策略（BULL->BullOnly, BEAR->BearShort, SIDEWAYS->MR）
5. `ADAPTIVE_3D_CAUSAL`: ★ 旗舰方案：因果宏观体制 × 因果180d分型 × 4h/1h 多时间维度软预算倾斜 + A/D类震荡MR融合
6. `ADAPTIVE_3D_ORACLE`: 事后上帝视角 Oracle 宏观体制上界对照（仅用于精确度量“宏观识别滞后税”，严禁实盘！）

同时支持 `FT_USE_FEATURE_CACHE=1` 启用 5 年零前视预计算信号缓存（25x 加速批量矩阵回测），
以及 `FT_USE_FEATURE_CACHE=0` 实时逐根重算（用于 `lookahead-analysis` 与 Dry-Run）。
"""

from __future__ import annotations

import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Optional

import numpy as np
import pandas as pd
from freqtrade.persistence import Trade
from freqtrade.strategy import IStrategy, merge_informative_pair, stoploss_from_absolute

STRAT_DIR = Path(__file__).resolve().parent
if str(STRAT_DIR) not in sys.path:
    sys.path.insert(0, str(STRAT_DIR))

from chan_lab.archetype_router import (
    compute_rolling_archetype_series,
    normalize_symbol,
    resolve_3d_adaptive_routes,
    resolve_m2_routes,
)
from chan_lab.chan_core import (
    analyze_chan_window,
    detect_stroke_divergence,
    evaluate_dual_center_position,
)
from chan_lab.macro_regime import classify_macro_regime_causal, classify_macro_regime_oracle
from chan_lab.signals_m2 import (
    CHAN_WINDOW_BARS,
    compute_m2_signals_for_symbol,
    load_aux_tbr,
)


class Adaptive3DRouterStrategy(IStrategy):
    INTERFACE_VERSION = 3
    timeframe = "1h"
    informative_timeframe = "4h"
    can_short = True
    process_only_new_candles = True
    startup_candle_count = 650

    stoploss = -0.25
    use_custom_stoploss = True
    position_adjustment_enable = True
    max_entry_position_adjustment = 0
    minimal_roi = {"0": 100.0}
    use_exit_signal = True
    order_types = {"entry": "market", "exit": "market", "stoploss": "market", "stoploss_on_exchange": False}

    # --- 实验控制参数 ---
    router_mode: str = os.environ.get("FT_ROUTER_MODE", "ADAPTIVE_3D_CAUSAL")
    use_feature_cache: bool = os.environ.get("FT_USE_FEATURE_CACHE", "0") == "1"
    risk_per_trade_pct: float = float(os.environ.get("FT_RISK_PCT", "0.01"))
    equity_cap_usd: float = float(os.environ.get("FT_EQUITY_CAP_USD", "600.0"))
    max_same_dir_positions: int = int(os.environ.get("FT_MAX_SAME_DIR", "2"))
    strategy_leverage: float = float(os.environ.get("FT_LEVERAGE", "1.0"))
    max_slot_notional_pct: float = float(os.environ.get("FT_MAX_SLOT_NOTIONAL_PCT", "0.33"))
    enabled_sub_strategies: str = os.environ.get("FT_SUB_STRATS", "C1,P1,C4,MR")
    enable_center_ratchet: bool = os.environ.get("FT_CENTER_RATCHET", "1") == "1"

    def __init__(self, config: dict[str, Any]) -> None:
        super().__init__(config)
        user_dir = Path(config.get("user_data_dir", STRAT_DIR.parent))
        self._data_dir = Path(config.get("datadir", user_dir / "data" / "binance"))
        self._aux_dir = user_dir / "data" / "binance" / "aux_metrics"
        self._cache_dir = user_dir / "data" / "binance" / "causal_signal_cache"
        self._df4_cache: dict[str, pd.DataFrame] = {}
        self._trade_state: dict[int, dict[str, Any]] = {}
        self._btc_4h_cache: Optional[pd.DataFrame] = None
        self._macro_cache: Optional[pd.DataFrame] = None

    def informative_pairs(self) -> list[tuple[str, str, str]]:
        pairs = self.dp.current_whitelist()
        stake = self.config.get("stake_currency", "USDT")
        inf = [(p, self.informative_timeframe, "futures") for p in pairs]
        btc_pair = f"BTC/{stake}:{stake}"
        if btc_pair not in pairs:
            inf.append((btc_pair, self.informative_timeframe, "futures"))
        return inf

    def _get_macro_table(self, max_date: pd.Timestamp) -> pd.DataFrame:
        stake = self.config.get("stake_currency", "USDT")
        f1d = self._data_dir / "futures" / f"BTC_{stake}_{stake}-1d-futures.feather"
        if f1d.exists():
            full_btc = pd.read_feather(f1d).sort_values("date").reset_index(drop=True)
        else:
            b4 = self.dp.get_pair_dataframe(f"BTC/{stake}:{stake}", "4h", "futures").set_index("date").sort_index()
            full_btc = pd.DataFrame({
                "open": b4["open"].resample("1D").first(),
                "high": b4["high"].resample("1D").max(),
                "low": b4["low"].resample("1D").min(),
                "close": b4["close"].resample("1D").last(),
            }).dropna().reset_index()

        # Strictly causal truncation for causal classifier
        btc_trunc = full_btc[full_btc["date"] + pd.Timedelta(days=1) <= max_date + pd.Timedelta(hours=1)].reset_index(drop=True)
        res = classify_macro_regime_causal(btc_trunc, confirm_days=4)
        if "ORACLE" in self.router_mode:
            full_btc["regime_oracle"] = classify_macro_regime_oracle(full_btc, half_window=30)
            res = res.merge(full_btc[["date", "regime_oracle"]], on="date", how="left")
        else:
            res["regime_oracle"] = res["regime_causal"]
        return res

    def _load_btc_4h(self) -> Optional[pd.DataFrame]:
        if self._btc_4h_cache is not None:
            return self._btc_4h_cache
        stake = self.config.get("stake_currency", "USDT")
        f = self._data_dir / "futures" / f"BTC_{stake}_{stake}-4h-futures.feather"
        if f.exists():
            self._btc_4h_cache = pd.read_feather(f).sort_values("date").reset_index(drop=True)
            return self._btc_4h_cache
        try:
            self._btc_4h_cache = self.dp.get_pair_dataframe(f"BTC/{stake}:{stake}", "4h", "futures").sort_values("date").reset_index(drop=True)
            return self._btc_4h_cache
        except Exception:
            return None

    def _load_or_compute_signals(self, pair: str, symbol: str, dataframe: pd.DataFrame) -> tuple[pd.DataFrame, pd.DataFrame]:
        max_1h_close = dataframe["date"].iloc[-1] + pd.Timedelta(hours=1)

        if self.use_feature_cache:
            f4 = self._cache_dir / f"{symbol}-4h-signals.feather"
            f1 = self._cache_dir / f"{symbol}-1h-signals.feather"
            if f4.exists() and f1.exists():
                d4 = pd.read_feather(f4)
                d4 = d4[d4["date"] + pd.Timedelta(hours=4) <= max_1h_close].reset_index(drop=True)
                d1_full = pd.read_feather(f1)[["date", "atr_1h", "c4_dir", "c4_sl_dist", "funding_bps"]]
                d1 = dataframe.merge(d1_full, on="date", how="left")
                return d4, d1

        # Live strict causal compute (zero cache — used for lookahead-analysis & Dry-Run)
        df_4h = self.dp.get_pair_dataframe(pair=pair, timeframe=self.informative_timeframe, candle_type="futures")
        df_4h = df_4h[df_4h["date"] + pd.Timedelta(hours=4) <= max_1h_close].sort_values("date").reset_index(drop=True)
        tbr_1h = load_aux_tbr(self._aux_dir, symbol, "1h", dataframe["date"])
        tbr_4h = load_aux_tbr(self._aux_dir, symbol, "4h", df_4h["date"])
        prefix = pair.replace("/", "_").replace(":", "_")
        ff = self._data_dir / "futures" / f"{prefix}-1h-funding_rate.feather"
        df_fund = pd.read_feather(ff) if ff.exists() else None
        if df_fund is not None:
            df_fund = df_fund[df_fund["date"] <= max_1h_close].reset_index(drop=True)

        sigs = compute_m2_signals_for_symbol(dataframe, df_4h, df_fund, tbr_1h, tbr_4h, compute_c4=True)
        d4 = sigs.df_4h.copy()
        t4_sec = (d4["date"].astype("int64") // 10**9).to_numpy(dtype=np.int64)
        btc4 = self._load_btc_4h()
        btc_c = btc_t = None
        if btc4 is not None and not btc4.empty:
            bs = btc4[btc4["date"] + pd.Timedelta(hours=4) <= max_1h_close]
            if not bs.empty:
                btc_c = bs["close"].to_numpy(dtype=np.float64)
                btc_t = (bs["date"].astype("int64") // 10**9).to_numpy(dtype=np.int64)
        d4["arch_causal"] = compute_rolling_archetype_series(
            d4["close"].to_numpy(dtype=np.float64),
            d4["high"].to_numpy(dtype=np.float64),
            d4["low"].to_numpy(dtype=np.float64),
            t4_sec, btc_c, btc_t, symbol=symbol, use_static_for_known=False,
        )
        d4["arch_static"] = compute_rolling_archetype_series(
            d4["close"].to_numpy(dtype=np.float64),
            d4["high"].to_numpy(dtype=np.float64),
            d4["low"].to_numpy(dtype=np.float64),
            t4_sec, btc_c, btc_t, symbol=symbol, use_static_for_known=True,
        )
        s_close = pd.Series(d4["close"].to_numpy(dtype=np.float64))
        d4["ma20_4h"] = s_close.rolling(20).mean().to_numpy()
        d4["sd20_4h"] = s_close.rolling(20).std(ddof=1).to_numpy()
        d4["z20_4h"] = np.where(d4["sd20_4h"] > 1e-12, (d4["close"] - d4["ma20_4h"]) / d4["sd20_4h"], 0.0)
        d4["ema20_4h"] = s_close.ewm(span=20, adjust=False).mean().to_numpy()
        d4["ema50_4h"] = s_close.ewm(span=50, adjust=False).mean().to_numpy()
        d1 = dataframe.copy()
        for col in ("atr_1h", "c4_dir", "c4_sl_dist", "funding_bps"):
            d1[col] = sigs.df_1h[col].to_numpy()
        return d4, d1

    def populate_indicators(self, dataframe: pd.DataFrame, metadata: dict[str, Any]) -> pd.DataFrame:
        pair = metadata["pair"]
        symbol = normalize_symbol(pair)
        if len(dataframe) < 120:
            for col in ("sig_sub", "sig_dir", "sig_sl_dist", "sig_risk_w", "sig_regime", "atr_4h", "mr_mid"):
                dataframe[col] = np.nan if col not in ("sig_sub", "sig_regime") else ""
            return dataframe

        d4, d1 = self._load_or_compute_signals(pair, symbol, dataframe)
        if len(d4) < 60:
            for col in ("sig_sub", "sig_dir", "sig_sl_dist", "sig_risk_w", "sig_regime", "atr_4h", "mr_mid"):
                dataframe[col] = np.nan if col not in ("sig_sub", "sig_regime") else ""
            return dataframe

        # Compute Sideways MR signal strictly causally on 4h
        n4 = len(d4)
        o4 = d4["open"].to_numpy(dtype=np.float64)
        c4_px = d4["close"].to_numpy(dtype=np.float64)
        atr4 = d4["atr_4h"].to_numpy(dtype=np.float64)
        adx4 = d4["adx_4h"].to_numpy(dtype=np.float64)
        shk4 = d4["shock_4h"].to_numpy(dtype=np.float64)
        z20 = d4["z20_4h"].to_numpy(dtype=np.float64)
        ma20 = d4["ma20_4h"].to_numpy(dtype=np.float64)
        ema20 = d4["ema20_4h"].to_numpy(dtype=np.float64)
        ema50 = d4["ema50_4h"].to_numpy(dtype=np.float64)

        mr_dir = np.zeros(n4, dtype=np.int8)
        mr_sl = np.full(n4, np.nan, dtype=np.float64)
        for i in range(60, n4):
            if not (np.isfinite(atr4[i]) and atr4[i] > 0 and np.isfinite(adx4[i])):
                continue
            if adx4[i] >= 24.0 or shk4[i] >= 2.5:
                continue
            if abs(ema20[i] - ema50[i]) / max(c4_px[i], 1e-12) > 0.045:
                continue
            if z20[i - 1] <= -1.8 and c4_px[i] > o4[i] and c4_px[i] < ma20[i]:
                mr_dir[i] = 1
                mr_sl[i] = 1.6 * atr4[i]
            elif z20[i - 1] >= 1.8 and c4_px[i] < o4[i] and c4_px[i] > ma20[i]:
                mr_dir[i] = -1
                mr_sl[i] = 1.6 * atr4[i]

        d4["mr_dir"] = mr_dir
        d4["mr_sl_dist"] = mr_sl
        t4_sec = (d4["date"].astype("int64") // 10**9).to_numpy(dtype=np.int64)
        d4["bar4_open_ts"] = t4_sec

        # Attach macro regime strictly causally
        macro = self._get_macro_table(dataframe["date"].iloc[-1])
        reg_col = "regime_oracle" if "ORACLE" in self.router_mode else "regime_causal"
        m_avail = (macro["available_at"].astype("int64") // 10**9).to_numpy(dtype=np.int64)
        m_vals = macro[reg_col].to_numpy()
        reg4 = np.full(n4, "SIDEWAYS", dtype=object)
        mp = 0
        nm = len(m_avail)
        for i in range(n4):
            bar_close = int(t4_sec[i]) + 14400
            while mp < nm and m_avail[mp] <= bar_close:
                mp += 1
            if mp > 0:
                reg4[i] = m_vals[mp - 1]
        d4["macro_regime"] = reg4
        self._df4_cache[pair] = d4

        d4_merge = d4[[
            "date", "atr_4h", "donch_half_low", "donch_half_high", "htf_dir",
            "c1_dir", "c1_sl_dist", "p1_dir", "p1_sl_dist", "mr_dir", "mr_sl_dist", "ma20_4h",
            "arch_causal", "arch_static", "macro_regime", "bar4_open_ts",
        ]].copy()

        df = merge_informative_pair(d1, d4_merge, self.timeframe, self.informative_timeframe, ffill=True)
        t1_sec = (df["date"].astype("int64") // 10**9).to_numpy(dtype=np.int64)
        b4_ts = df["bar4_open_ts_4h"].fillna(-1).to_numpy(dtype=np.int64)
        is_4h_close = (t1_sec + 3600) == (b4_ts + 14400)

        c1_d = np.where(is_4h_close, df["c1_dir_4h"].fillna(0).to_numpy(dtype=np.int8), 0)
        p1_d = np.where(is_4h_close, df["p1_dir_4h"].fillna(0).to_numpy(dtype=np.int8), 0)
        mr_d = np.where(is_4h_close, df["mr_dir_4h"].fillna(0).to_numpy(dtype=np.int8), 0)
        c4_d = df["c4_dir"].fillna(0).to_numpy(dtype=np.int8)

        c1_sl = df["c1_sl_dist_4h"].to_numpy(dtype=np.float64)
        p1_sl = df["p1_sl_dist_4h"].to_numpy(dtype=np.float64)
        mr_sl_a = df["mr_sl_dist_4h"].to_numpy(dtype=np.float64)
        c4_sl = df["c4_sl_dist"].to_numpy(dtype=np.float64)

        arch_col = "arch_static_4h" if self.router_mode == "ARCH_M2_STATIC" else "arch_causal_4h"
        arch_arr = df[arch_col].fillna("B_TREND_ALT").to_numpy()
        reg_arr = df["macro_regime_4h"].fillna("SIDEWAYS").to_numpy()
        enabled_set = {x.strip().upper() for x in self.enabled_sub_strategies.split(",") if x.strip()}

        n = len(df)
        sig_sub = np.full(n, "", dtype=object)
        sig_dir = np.zeros(n, dtype=np.int8)
        sig_sl = np.full(n, np.nan, dtype=np.float64)
        sig_rw = np.ones(n, dtype=np.float64)

        for i in range(n):
            if c1_d[i] == 0 and p1_d[i] == 0 and c4_d[i] == 0 and mr_d[i] == 0:
                continue
            reg = reg_arr[i]
            arch = arch_arr[i]

            if self.router_mode == "UNIFORM_M2":
                routes = [("C1", 1.0), ("P1", 1.0), ("C4", 0.85)]
                dir_bias = (1.0, 1.0)
            elif self.router_mode in ("ARCH_M2_CAUSAL", "ARCH_M2_STATIC"):
                routes = [(r.strategy_id, r.risk_weight) for r in resolve_m2_routes(arch)]
                dir_bias = (1.0, 1.0)
            elif self.router_mode == "REGIME_HARD_SWITCH":
                if reg == "BULL":
                    routes = [("C1", 1.0), ("P1", 1.0), ("C4", 0.85)]
                    dir_bias = (1.15, 0.0)  # 硬切换：牛市纯多
                elif reg == "BEAR":
                    routes = [("C1", 1.0), ("P1", 1.0), ("C4", 0.85)]
                    dir_bias = (0.0, 1.15)  # 硬切换：熊市纯空
                else:
                    routes = [("MR", 1.0)]  # 硬切换：震荡纯均值回归
                    dir_bias = (1.0, 1.0)
            else:
                # ADAPTIVE_3D_CAUSAL or ADAPTIVE_3D_ORACLE: 3D 场景 × 空间 × 时间 软预算倾斜
                routes = [(r.strategy_id, r.risk_weight) for r in resolve_3d_adaptive_routes(arch, reg)]
                if reg == "BULL":
                    dir_bias = (1.15, 0.70)
                elif reg == "BEAR":
                    dir_bias = (0.65, 1.15)
                else:
                    dir_bias = (1.0, 1.0)

            for sid, rw in routes:
                if sid not in enabled_set:
                    continue
                d_val = 0
                sl_val = np.nan
                if sid == "C1" and c1_d[i] != 0:
                    d_val, sl_val = int(c1_d[i]), c1_sl[i]
                elif sid == "P1" and p1_d[i] != 0:
                    d_val, sl_val = int(p1_d[i]), p1_sl[i]
                elif sid == "C4" and c4_d[i] != 0:
                    d_val, sl_val = int(c4_d[i]), c4_sl[i]
                elif sid == "MR" and mr_d[i] != 0:
                    d_val, sl_val = int(mr_d[i]), mr_sl_a[i]

                if d_val != 0:
                    mult = dir_bias[0] if d_val == 1 else dir_bias[1]
                    if mult <= 0.0:
                        continue
                    sig_sub[i] = sid
                    sig_dir[i] = d_val
                    sig_sl[i] = sl_val
                    sig_rw[i] = rw * mult
                    break

        df["sig_sub"] = sig_sub
        df["sig_dir"] = sig_dir
        df["sig_sl_dist"] = sig_sl
        df["sig_risk_w"] = sig_rw
        df["sig_regime"] = reg_arr
        df["atr_4h"] = df["atr_4h_4h"]
        df["donch_half_low"] = df["donch_half_low_4h"]
        df["mr_mid"] = df["ma20_4h_4h"]
        df["is_4h_close_bar"] = is_4h_close
        return df

    def populate_entry_trend(self, dataframe: pd.DataFrame, metadata: dict[str, Any]) -> pd.DataFrame:
        dataframe["enter_long"] = (dataframe["sig_dir"] == 1).astype(int)
        dataframe["enter_short"] = (dataframe["sig_dir"] == -1).astype(int)
        dataframe["enter_tag"] = np.where(
            dataframe["sig_dir"] == 1,
            dataframe["sig_sub"].astype(str) + "_" + dataframe["sig_regime"].astype(str) + "_L",
            np.where(
                dataframe["sig_dir"] == -1,
                dataframe["sig_sub"].astype(str) + "_" + dataframe["sig_regime"].astype(str) + "_S",
                "",
            ),
        )
        return dataframe

    def populate_exit_trend(self, dataframe: pd.DataFrame, metadata: dict[str, Any]) -> pd.DataFrame:
        dataframe["exit_long"] = 0
        dataframe["exit_short"] = 0
        return dataframe

    def leverage(self, pair: str, current_time: datetime, current_rate: float, proposed_leverage: float, max_leverage: float, entry_tag: Optional[str], side: str, **kwargs: Any) -> float:
        return min(float(self.strategy_leverage), float(max_leverage))

    def confirm_trade_entry(self, pair: str, order_type: str, amount: float, rate: float, time_in_force: str, current_time: datetime, entry_tag: Optional[str], side: str, **kwargs: Any) -> bool:
        open_trades = Trade.get_open_trades()
        same_dir = sum(1 for t in open_trades if (t.is_short and side == "short") or ((not t.is_short) and side == "long"))
        return same_dir < self.max_same_dir_positions

    def _get_row_at(self, pair: str, current_time: datetime) -> Optional[pd.Series]:
        """严格零前视：仅返回 date + 1h <= current_time 的最后一根已完全收盘 1h K 线。"""
        df, _ = self.dp.get_analyzed_dataframe(pair, self.timeframe)
        if df is None or df.empty:
            return None
        ts = pd.Timestamp(current_time)
        ts = ts.tz_localize("UTC") if ts.tzinfo is None else ts
        sub = df[df["date"] <= (ts - pd.Timedelta(hours=1))]
        return sub.iloc[-1] if not sub.empty else None

    def custom_stake_amount(self, pair: str, current_time: datetime, current_rate: float, proposed_stake: float, min_stake: Optional[float], max_stake: float, leverage: float, entry_tag: Optional[str], side: str, **kwargs: Any) -> float:
        row = self._get_row_at(pair, current_time)
        if row is None or current_rate <= 0:
            return proposed_stake
        sl_dist = float(row.get("sig_sl_dist", np.nan))
        risk_w = float(row.get("sig_risk_w", 1.0))
        if not np.isfinite(sl_dist) or sl_dist <= 0:
            return proposed_stake
        total = self.wallets.get_total_stake_amount() if self.wallets else proposed_stake * 3.0
        eff = min(total, self.equity_cap_usd) if self.equity_cap_usd > 0 else total
        notional = min((eff * self.risk_per_trade_pct * risk_w) / (sl_dist / current_rate), eff * self.max_slot_notional_pct * leverage)
        stake = min(notional / max(1.0, leverage), max_stake)
        return 0.0 if (min_stake is not None and stake < min_stake) else float(stake)

    def _get_state(self, trade: Trade, current_rate: float) -> dict[str, Any]:
        tid = f"{trade.pair}|{trade.open_date_utc.isoformat()}|{trade.is_short}"
        if tid in self._trade_state:
            return self._trade_state[tid]
        parts = (trade.enter_tag or "C1_SIDEWAYS_L").split("_")
        sub = parts[0]
        reg = parts[1] if len(parts) >= 3 else "SIDEWAYS"
        row = self._get_row_at(trade.pair, trade.open_date_utc)
        atr4 = float(row["atr_4h"]) if (row is not None and np.isfinite(row.get("atr_4h", np.nan))) else current_rate * 0.02
        sl_dist = float(row["sig_sl_dist"]) if (row is not None and np.isfinite(row.get("sig_sl_dist", np.nan))) else 2.0 * atr4
        init_stop = (trade.open_rate + sl_dist) if trade.is_short else (trade.open_rate - sl_dist)
        st = {"sub": sub, "reg": reg, "init_sl": max(sl_dist, current_rate * 1e-4), "stop": init_stop, "ext": trade.open_rate, "trimmed": False}
        self._trade_state[tid] = st
        return st

    def _center_stop_and_div(self, pair: str, current_time: datetime, trade: Trade, atr4: float, cur_close: float) -> tuple[Optional[float], bool]:
        if not self.enable_center_ratchet:
            return None, False
        d4 = self._df4_cache.get(pair)
        if d4 is None or d4.empty:
            return None, False
        ts = pd.Timestamp(current_time)
        ts = ts.tz_localize("UTC") if ts.tzinfo is None else ts
        sub = d4[d4["date"] + pd.Timedelta(hours=4) <= ts]
        if len(sub) < 60:
            return None, False
        win = sub.iloc[-CHAN_WINDOW_BARS:]
        t4 = (win["date"].astype("int64") // 10**9).to_numpy(dtype=np.int64)
        an = analyze_chan_window(
            t4, win["open"].to_numpy(dtype=np.float64), win["high"].to_numpy(dtype=np.float64),
            win["low"].to_numpy(dtype=np.float64), win["close"].to_numpy(dtype=np.float64), win["volume"].to_numpy(dtype=np.float64),
        )
        local_i = len(an.bars) - 1
        entry_s = int(trade.open_date_utc.replace(tzinfo=timezone.utc).timestamp() // 14400) * 14400
        dc = evaluate_dual_center_position(cur_close, an.stroke_centers, an.segment_centers, local_i)
        ctr = dc["latest_stroke_center"]
        cstop: Optional[float] = None
        if ctr is not None and ctr.status == "active" and ctr.formed_at < len(t4) and int(t4[ctr.formed_at]) > entry_s:
            if not trade.is_short and dc["price_vs_stroke_center"] == "ABOVE" and cur_close > ctr.low:
                cand = ctr.low - 0.5 * atr4
                if 0 < cand < cur_close:
                    cstop = cand
            elif trade.is_short and dc["price_vs_stroke_center"] == "BELOW" and cur_close < ctr.high:
                cand = ctr.high + 0.5 * atr4
                if cand > cur_close:
                    cstop = cand
        div = detect_stroke_divergence(an, local_i)
        opp_div = (div is not None) and ((not trade.is_short and div.side == "short") or (trade.is_short and div.side == "long"))
        return cstop, opp_div

    def adjust_trade_position(self, trade: Trade, current_time: datetime, current_rate: float, current_profit: float, min_stake: Optional[float], max_stake: float, current_entry_rate: float, current_exit_rate: float, current_entry_profit: float, current_exit_profit: float, **kwargs: Any) -> Optional[float]:
        st = self._get_state(trade, current_rate)
        if st["trimmed"]:
            return None
        row = self._get_row_at(trade.pair, current_time)
        if row is None or not bool(row.get("is_4h_close_bar", False)):
            return None
        if trade.is_short:
            st["ext"] = min(st["ext"], float(row["low"]))
            best_r = (trade.open_rate - st["ext"]) / st["init_sl"]
        else:
            st["ext"] = max(st["ext"], float(row["high"]))
            best_r = (st["ext"] - trade.open_rate) / st["init_sl"]

        # 熊市空单快节奏落袋（防死猫跳反抽）或 C1 3R 笔背驰减半
        if self.router_mode in ("ADAPTIVE_3D_CAUSAL", "ADAPTIVE_3D_ORACLE") and st["reg"] == "BEAR" and trade.is_short and best_r >= 2.5:
            st["trimmed"] = True
            return -float(trade.stake_amount) * 0.5
        if st["sub"] == "C1" and best_r >= 3.0:
            atr4 = float(row.get("atr_4h", np.nan))
            if np.isfinite(atr4) and atr4 > 0:
                _, opp_div = self._center_stop_and_div(trade.pair, current_time, trade, atr4, float(row["close"]))
                if opp_div:
                    st["trimmed"] = True
                    return -float(trade.stake_amount) * 0.5
        return None

    def custom_exit(self, pair: str, trade: Trade, current_time: datetime, current_rate: float, current_profit: float, **kwargs: Any) -> Optional[str]:
        st = self._get_state(trade, current_rate)
        row = self._get_row_at(pair, current_time)
        if st["sub"] == "MR":
            if current_time - trade.open_date_utc >= timedelta(hours=48):
                return "mr_time_stop"
            if row is not None:
                mid = float(row.get("mr_mid", np.nan))
                if np.isfinite(mid):
                    if (not trade.is_short and current_rate >= mid) or (trade.is_short and current_rate <= mid):
                        return "mr_mean_reverted"
            return None
        if st["sub"] == "C1" and (not trade.is_short) and (not st["trimmed"]) and row is not None and bool(row.get("is_4h_close_bar", False)):
            half_lo = float(row.get("donch_half_low", np.nan))
            if np.isfinite(half_lo) and float(row["close"]) < half_lo:
                return "c1_donchian_half"
        return None

    def custom_stoploss(self, pair: str, trade: Trade, current_time: datetime, current_rate: float, current_profit: float, after_fill: bool, **kwargs: Any) -> Optional[float]:
        st = self._get_state(trade, current_rate)
        row = self._get_row_at(pair, current_time)
        if row is not None and st["sub"] != "MR":
            atr4 = float(row.get("atr_4h", np.nan))
            is_4h = bool(row.get("is_4h_close_bar", False))
            if trade.is_short:
                st["ext"] = min(st["ext"], float(row["low"]))
            else:
                st["ext"] = max(st["ext"], float(row["high"]))
            cands = [st["stop"]]
            if np.isfinite(atr4) and atr4 > 0:
                sub = st["sub"]
                # 熊市空单在 3D 模式下收紧追踪防暴力反弹
                bear_tight = (self.router_mode in ("ADAPTIVE_3D_CAUSAL", "ADAPTIVE_3D_ORACLE") and st["reg"] == "BEAR" and trade.is_short)
                if sub == "C4":
                    mult = 2.4 if (bear_tight and st["trimmed"]) else 3.0
                    cands.append((st["ext"] + mult * atr4) if trade.is_short else (st["ext"] - mult * atr4))
                elif sub == "P1" and is_4h:
                    mult = 2.4 if (bear_tight and st["trimmed"]) else 3.0
                    cands.append((st["ext"] + mult * atr4) if trade.is_short else (st["ext"] - mult * atr4))
                    cstop, _ = self._center_stop_and_div(pair, current_time, trade, atr4, float(row["close"]))
                    if cstop is not None:
                        cands.append(cstop)
                elif sub == "C1" and is_4h:
                    cstop, _ = self._center_stop_and_div(pair, current_time, trade, atr4, float(row["close"]))
                    if cstop is not None:
                        cands.append(cstop)
                    if st["trimmed"]:
                        cands.append((st["ext"] + 1.8 * atr4) if trade.is_short else (st["ext"] - 1.8 * atr4))
                    elif trade.is_short:
                        cands.append(st["ext"] + 2.8 * atr4)
            st["stop"] = min(cands) if trade.is_short else max(cands)

        return stoploss_from_absolute(st["stop"], current_rate=current_rate, is_short=trade.is_short, leverage=float(trade.leverage or 1.0))
