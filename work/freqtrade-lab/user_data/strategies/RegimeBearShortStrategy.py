"""
探索点 1：熊市专精策略（RegimeBearShortStrategy）

核心经济机理：
- 加密熊市并非牛市的简单镜像：下跌呈现“瀑布急跌 + 暴力死猫跳（48h 内反弹 +15%~+30%）”特征；
- 若沿用宽止损长尾追踪，空单浮盈常在暴力反抽中大幅回吐；
- 本策略采用“双引擎顺势做空（死猫跳反抽 EMA20 遇阻做空 + 非恐慌期破位做空）”配合“熊市快节奏利润保护”：
  盈利达 +2.0R 后将追踪止损从 3.0×ATR 收紧至 1.8×ATR，并在 +2.5R 处自动落袋 50% 仓位。
"""

from __future__ import annotations

import os
import sys
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

import numpy as np
import pandas as pd
from freqtrade.persistence import Trade
from freqtrade.strategy import IStrategy, merge_informative_pair, stoploss_from_absolute

STRAT_DIR = Path(__file__).resolve().parent
if str(STRAT_DIR) not in sys.path:
    sys.path.insert(0, str(STRAT_DIR))

from chan_lab.chan_core import causal_daily_ema_direction_from_4h, compute_donchian_arrays
from chan_lab.chan_regime import compute_causal_indicators, is_causal_r5_shock
from chan_lab.macro_regime import classify_macro_regime_causal, classify_macro_regime_oracle


class RegimeBearShortStrategy(IStrategy):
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
    use_exit_signal = False
    order_types = {"entry": "market", "exit": "market", "stoploss": "market", "stoploss_on_exchange": False}

    gate_mode: str = os.environ.get("FT_BEAR_GATE", "CAUSAL_BEAR")  # CAUSAL_BEAR | ORACLE_BEAR | ALWAYS_ON
    risk_per_trade_pct: float = float(os.environ.get("FT_RISK_PCT", "0.01"))
    equity_cap_usd: float = float(os.environ.get("FT_EQUITY_CAP_USD", "600.0"))
    strategy_leverage: float = float(os.environ.get("FT_LEVERAGE", "1.0"))
    donchian_n: int = int(os.environ.get("FT_BEAR_N", "30"))
    sl_atr: float = float(os.environ.get("FT_BEAR_SL_ATR", "1.8"))
    trail_atr: float = float(os.environ.get("FT_BEAR_TRAIL_ATR", "2.6"))
    fast_trail_atr: float = float(os.environ.get("FT_BEAR_FAST_TRAIL", "1.6"))

    def __init__(self, config: dict[str, Any]) -> None:
        super().__init__(config)
        self._data_dir = Path(config.get("datadir", Path(config.get("user_data_dir", STRAT_DIR.parent)) / "data" / "binance"))
        self._trade_state: dict[int, dict[str, Any]] = {}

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
        btc_d = pd.read_feather(f1d)
        btc_d = btc_d[btc_d["date"] + pd.Timedelta(days=1) <= max_date + pd.Timedelta(hours=1)].reset_index(drop=True)
        res = classify_macro_regime_causal(btc_d, confirm_days=4)
        if self.gate_mode == "ORACLE_BEAR":
            full_btc = pd.read_feather(f1d).sort_values("date").reset_index(drop=True)
            full_btc["regime_oracle"] = classify_macro_regime_oracle(full_btc, half_window=30)
            res = res.merge(full_btc[["date", "regime_oracle"]], on="date", how="left")
        return res

    def populate_indicators(self, dataframe: pd.DataFrame, metadata: dict[str, Any]) -> pd.DataFrame:
        pair = metadata["pair"]
        df_4h = self.dp.get_pair_dataframe(pair=pair, timeframe=self.informative_timeframe, candle_type="futures")
        if df_4h is None or len(df_4h) < 100:
            dataframe["bear_sig"] = 0
            dataframe["sl_dist"] = np.nan
            dataframe["atr_4h"] = np.nan
            return dataframe

        max_1h_close = dataframe["date"].iloc[-1] + pd.Timedelta(hours=1)
        d4 = df_4h[df_4h["date"] + pd.Timedelta(hours=4) <= max_1h_close].sort_values("date").reset_index(drop=True).copy()
        t4 = (d4["date"].astype("int64") // 10**9).to_numpy(dtype=np.int64)
        o4 = d4["open"].to_numpy(dtype=np.float64)
        h4 = d4["high"].to_numpy(dtype=np.float64)
        l4 = d4["low"].to_numpy(dtype=np.float64)
        c4 = d4["close"].to_numpy(dtype=np.float64)

        ind4 = compute_causal_indicators(h4, l4, c4)
        htf_dir = causal_daily_ema_direction_from_4h(t4, c4)
        _, lower, _, _ = compute_donchian_arrays(h4, l4, c4, lookback=self.donchian_n)
        ema20 = pd.Series(c4).ewm(span=20, adjust=False).mean().to_numpy()
        ema50 = pd.Series(c4).ewm(span=50, adjust=False).mean().to_numpy()

        macro = self._get_macro_table(dataframe["date"].iloc[-1])
        reg_col = "regime_oracle" if self.gate_mode == "ORACLE_BEAR" else "regime_causal"
        m_avail = (macro["available_at"].astype("int64") // 10**9).to_numpy(dtype=np.int64)
        m_vals = macro[reg_col].to_numpy()

        sig = np.zeros(len(d4), dtype=np.int8)
        sl_dist = np.full(len(d4), np.nan, dtype=np.float64)
        mp = 0
        nm = len(m_avail)

        for i in range(60, len(d4)):
            bar_close_s = int(t4[i]) + 14400
            while mp < nm and m_avail[mp] <= bar_close_s:
                mp += 1
            cur_reg = m_vals[mp - 1] if mp > 0 else "SIDEWAYS"
            if self.gate_mode in ("CAUSAL_BEAR", "ORACLE_BEAR") and cur_reg != "BEAR":
                continue
            atr = ind4.atr14[i]
            if not np.isfinite(atr) or atr <= 0:
                continue
            # 避开极端恐慌暴跌底部（shockRatio >= 2.8 极易触发暴力死猫跳轧空）
            if is_causal_r5_shock(ind4, i, False) or ind4.shock_ratio[i] >= 2.8:
                continue
            if htf_dir[i] != "short":
                continue

            # 熊市双做空引擎：B1 死猫跳反抽 EMA20 遇阻转阴；B2 顺势破位 Donchian 低点
            dcb_short = (
                ema20[i] < ema50[i]
                and h4[i] >= ema20[i] - 0.3 * atr
                and h4[i] <= ema20[i] + 1.2 * atr
                and c4[i] < ema20[i]
                and c4[i] < o4[i]
            )
            bo_short = (
                np.isfinite(lower[i])
                and c4[i] < lower[i]
                and ema20[i] < ema50[i]
                and (ind4.adx14[i] if np.isfinite(ind4.adx14[i]) else 0.0) >= 20.0
            )
            if dcb_short or bo_short:
                sig[i] = -1
                sl_dist[i] = self.sl_atr * atr

        d4["atr_4h"] = ind4.atr14
        d4["bear_sig"] = sig
        d4["sl_dist"] = sl_dist
        d4["bar4_open_ts"] = t4

        df = merge_informative_pair(dataframe, d4[["date", "atr_4h", "bear_sig", "sl_dist", "bar4_open_ts"]], "1h", "4h", ffill=True)
        t1_s = (df["date"].astype("int64") // 10**9).to_numpy(dtype=np.int64)
        b4_s = df["bar4_open_ts_4h"].fillna(-1).to_numpy(dtype=np.int64)
        is_4h_close = (t1_s + 3600) == (b4_s + 14400)
        df["bear_sig"] = np.where(is_4h_close, df["bear_sig_4h"].fillna(0).to_numpy(dtype=np.int8), 0)
        df["sl_dist"] = df["sl_dist_4h"]
        df["atr_4h"] = df["atr_4h_4h"]
        df["is_4h_close"] = is_4h_close
        return df

    def populate_entry_trend(self, dataframe: pd.DataFrame, metadata: dict[str, Any]) -> pd.DataFrame:
        dataframe["enter_long"] = 0
        dataframe["enter_short"] = (dataframe["bear_sig"] == -1).astype(int)
        dataframe["enter_tag"] = np.where(dataframe["bear_sig"] == -1, "BEAR_S", "")
        return dataframe

    def populate_exit_trend(self, dataframe: pd.DataFrame, metadata: dict[str, Any]) -> pd.DataFrame:
        dataframe["exit_long"] = 0
        dataframe["exit_short"] = 0
        return dataframe

    def leverage(self, pair: str, current_time: datetime, current_rate: float, proposed_leverage: float, max_leverage: float, entry_tag: Optional[str], side: str, **kwargs: Any) -> float:
        return min(float(self.strategy_leverage), float(max_leverage))

    def custom_stake_amount(self, pair: str, current_time: datetime, current_rate: float, proposed_stake: float, min_stake: Optional[float], max_stake: float, leverage: float, entry_tag: Optional[str], side: str, **kwargs: Any) -> float:
        df, _ = self.dp.get_analyzed_dataframe(pair, self.timeframe)
        if df is None or df.empty or current_rate <= 0:
            return proposed_stake
        ts = pd.Timestamp(current_time)
        ts = ts.tz_localize("UTC") if ts.tzinfo is None else ts
        sub = df[df["date"] <= (ts - pd.Timedelta(hours=1))]
        if sub.empty:
            return proposed_stake
        sl_dist = float(sub.iloc[-1].get("sl_dist", np.nan))
        if not np.isfinite(sl_dist) or sl_dist <= 0:
            return proposed_stake
        total = self.wallets.get_total_stake_amount() if self.wallets else proposed_stake * 3.0
        eff = min(total, self.equity_cap_usd) if self.equity_cap_usd > 0 else total
        notional = min((eff * self.risk_per_trade_pct) / (sl_dist / current_rate), eff * 0.33 * leverage)
        stake = min(notional / max(1.0, leverage), max_stake)
        return 0.0 if (min_stake is not None and stake < min_stake) else float(stake)

    def adjust_trade_position(self, trade: Trade, current_time: datetime, current_rate: float, current_profit: float, min_stake: Optional[float], max_stake: float, current_entry_rate: float, current_exit_rate: float, current_entry_profit: float, current_exit_profit: float, **kwargs: Any) -> Optional[float]:
        tid = f"{trade.pair}|{trade.open_date_utc.isoformat()}|{trade.is_short}"
        st = self._trade_state.get(tid)
        if st is None or st.get("trimmed"):
            return None
        best_r = (trade.open_rate - st["ext"]) / max(st["init_sl"], 1e-8)
        if best_r >= 2.5:
            st["trimmed"] = True
            return -float(trade.stake_amount) * 0.5
        return None

    def custom_stoploss(self, pair: str, trade: Trade, current_time: datetime, current_rate: float, current_profit: float, after_fill: bool, **kwargs: Any) -> Optional[float]:
        tid = f"{trade.pair}|{trade.open_date_utc.isoformat()}|{trade.is_short}"
        df, _ = self.dp.get_analyzed_dataframe(pair, self.timeframe)
        ts = pd.Timestamp(current_time)
        ts = ts.tz_localize("UTC") if ts.tzinfo is None else ts
        closed_sub = df[df["date"] <= (ts - pd.Timedelta(hours=1))] if (df is not None and not df.empty) else pd.DataFrame()
        row = closed_sub.iloc[-1] if not closed_sub.empty else None
        if tid not in self._trade_state:
            atr4 = float(row["atr_4h"]) if (row is not None and np.isfinite(row.get("atr_4h", np.nan))) else current_rate * 0.02
            sl = self.sl_atr * atr4
            self._trade_state[tid] = {"stop": trade.open_rate + sl, "ext": trade.open_rate, "init_sl": sl, "trimmed": False}
        st = self._trade_state[tid]
        if row is not None:
            st["ext"] = min(st["ext"], float(row["low"]))
            atr4 = float(row.get("atr_4h", np.nan))
            if bool(row.get("is_4h_close", False)) and np.isfinite(atr4) and atr4 > 0:
                best_r = (trade.open_rate - st["ext"]) / max(st["init_sl"], 1e-8)
                mult = self.fast_trail_atr if (best_r >= 2.0 or st["trimmed"]) else self.trail_atr
                st["stop"] = min(st["stop"], st["ext"] + mult * atr4)
        return stoploss_from_absolute(st["stop"], current_rate=current_rate, is_short=True, leverage=float(trade.leverage or 1.0))
