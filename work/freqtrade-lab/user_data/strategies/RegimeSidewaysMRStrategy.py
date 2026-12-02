"""
探索点 1：震荡市专精策略（RegimeSidewaysMRStrategy）

核心经济机理与防爆仓护栏：
- 在宏观震荡市（SIDEWAYS）及单币低趋势强度区间（ADX14_4h < 24、无 R5 巨震、均线粘合），突破策略易遭假突破磨损；
- 本策略采用“Z-Score(20) 极值 + 反转 K 线确认 + 均线中轴止盈 + 48h 时间止损 + 1.6×ATR 硬止损”，
  绝不马丁加仓，专门收割震荡箱体高抛低吸；
- 同时测试：全市场无门控（暴露在单边牛熊中是否爆亏）vs 仅在因果 SIDEWAYS 宏观体制下运行 vs 叠加 A/D 类低波均值回归币过滤！
"""

from __future__ import annotations

import os
import sys
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Optional

import numpy as np
import pandas as pd
from freqtrade.persistence import Trade
from freqtrade.strategy import IStrategy, merge_informative_pair, stoploss_from_absolute

STRAT_DIR = Path(__file__).resolve().parent
if str(STRAT_DIR) not in sys.path:
    sys.path.insert(0, str(STRAT_DIR))

from chan_lab.chan_regime import compute_causal_indicators, is_causal_r5_shock
from chan_lab.macro_regime import classify_macro_regime_causal, classify_macro_regime_oracle


class RegimeSidewaysMRStrategy(IStrategy):
    INTERFACE_VERSION = 3
    timeframe = "1h"
    informative_timeframe = "4h"
    can_short = True
    process_only_new_candles = True
    startup_candle_count = 650

    stoploss = -0.25
    use_custom_stoploss = True
    minimal_roi = {"0": 100.0}
    use_exit_signal = True
    order_types = {"entry": "market", "exit": "market", "stoploss": "market", "stoploss_on_exchange": False}

    gate_mode: str = os.environ.get("FT_MR_GATE", "CAUSAL_SIDEWAYS")  # CAUSAL_SIDEWAYS | ORACLE_SIDEWAYS | ALWAYS_ON
    risk_per_trade_pct: float = float(os.environ.get("FT_RISK_PCT", "0.01"))
    equity_cap_usd: float = float(os.environ.get("FT_EQUITY_CAP_USD", "600.0"))
    strategy_leverage: float = float(os.environ.get("FT_LEVERAGE", "1.0"))
    z_thresh: float = float(os.environ.get("FT_MR_Z", "1.8"))
    adx_max: float = float(os.environ.get("FT_MR_ADX_MAX", "24.0"))
    sl_atr: float = float(os.environ.get("FT_MR_SL_ATR", "1.6"))
    max_hold_hours: int = int(os.environ.get("FT_MR_MAX_HOLD_H", "48"))

    def __init__(self, config: dict[str, Any]) -> None:
        super().__init__(config)
        self._data_dir = Path(config.get("datadir", Path(config.get("user_data_dir", STRAT_DIR.parent)) / "data" / "binance"))
        self._trade_state: dict[int, dict[str, float]] = {}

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
        if self.gate_mode == "ORACLE_SIDEWAYS":
            full_btc = pd.read_feather(f1d).sort_values("date").reset_index(drop=True)
            full_btc["regime_oracle"] = classify_macro_regime_oracle(full_btc, half_window=30)
            res = res.merge(full_btc[["date", "regime_oracle"]], on="date", how="left")
        return res

    def populate_indicators(self, dataframe: pd.DataFrame, metadata: dict[str, Any]) -> pd.DataFrame:
        pair = metadata["pair"]
        df_4h = self.dp.get_pair_dataframe(pair=pair, timeframe=self.informative_timeframe, candle_type="futures")
        if df_4h is None or len(df_4h) < 100:
            dataframe["mr_sig"] = 0
            dataframe["sl_dist"] = np.nan
            dataframe["mr_mid"] = np.nan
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
        s_close = pd.Series(c4)
        ma20 = s_close.rolling(20).mean().to_numpy()
        sd20 = s_close.rolling(20).std(ddof=1).to_numpy()
        z20 = np.where(sd20 > 1e-12, (c4 - ma20) / sd20, 0.0)
        ema20 = s_close.ewm(span=20, adjust=False).mean().to_numpy()
        ema50 = s_close.ewm(span=50, adjust=False).mean().to_numpy()

        macro = self._get_macro_table(dataframe["date"].iloc[-1])
        reg_col = "regime_oracle" if self.gate_mode == "ORACLE_SIDEWAYS" else "regime_causal"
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
            if self.gate_mode in ("CAUSAL_SIDEWAYS", "ORACLE_SIDEWAYS") and cur_reg != "SIDEWAYS":
                continue
            atr = ind4.atr14[i]
            adx = ind4.adx14[i]
            if not (np.isfinite(atr) and atr > 0 and np.isfinite(adx)):
                continue
            # 严格震荡护盾：单币低 ADX + 均线粘合 + 非 R5 冲击
            if adx >= self.adx_max or is_causal_r5_shock(ind4, i, False) or ind4.shock_ratio[i] >= 2.5:
                continue
            if abs(ema20[i] - ema50[i]) / max(c4[i], 1e-12) > 0.045:
                continue

            # 前一根触及 Z-Score 极值且当前根出现企稳反转 K 线
            if z20[i - 1] <= -self.z_thresh and c4[i] > o4[i] and c4[i] < ma20[i]:
                sig[i] = 1
                sl_dist[i] = self.sl_atr * atr
            elif z20[i - 1] >= self.z_thresh and c4[i] < o4[i] and c4[i] > ma20[i]:
                sig[i] = -1
                sl_dist[i] = self.sl_atr * atr

        d4["atr_4h"] = ind4.atr14
        d4["mr_sig"] = sig
        d4["sl_dist"] = sl_dist
        d4["mr_mid"] = ma20
        d4["bar4_open_ts"] = t4

        df = merge_informative_pair(dataframe, d4[["date", "atr_4h", "mr_sig", "sl_dist", "mr_mid", "bar4_open_ts"]], "1h", "4h", ffill=True)
        t1_s = (df["date"].astype("int64") // 10**9).to_numpy(dtype=np.int64)
        b4_s = df["bar4_open_ts_4h"].fillna(-1).to_numpy(dtype=np.int64)
        is_4h_close = (t1_s + 3600) == (b4_s + 14400)
        df["mr_sig"] = np.where(is_4h_close, df["mr_sig_4h"].fillna(0).to_numpy(dtype=np.int8), 0)
        df["sl_dist"] = df["sl_dist_4h"]
        df["mr_mid"] = df["mr_mid_4h"]
        df["atr_4h"] = df["atr_4h_4h"]
        return df

    def populate_entry_trend(self, dataframe: pd.DataFrame, metadata: dict[str, Any]) -> pd.DataFrame:
        dataframe["enter_long"] = (dataframe["mr_sig"] == 1).astype(int)
        dataframe["enter_short"] = (dataframe["mr_sig"] == -1).astype(int)
        dataframe["enter_tag"] = np.where(dataframe["mr_sig"] == 1, "MR_L", np.where(dataframe["mr_sig"] == -1, "MR_S", ""))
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

    def custom_exit(self, pair: str, trade: Trade, current_time: datetime, current_rate: float, current_profit: float, **kwargs: Any) -> Optional[str]:
        if current_time - trade.open_date_utc >= timedelta(hours=self.max_hold_hours):
            return "mr_time_stop"
        df, _ = self.dp.get_analyzed_dataframe(pair, self.timeframe)
        if df is None or df.empty:
            return None
        ts = pd.Timestamp(current_time)
        ts = ts.tz_localize("UTC") if ts.tzinfo is None else ts
        sub = df[df["date"] <= (ts - pd.Timedelta(hours=1))]
        if sub.empty:
            return None
        mid = float(sub.iloc[-1].get("mr_mid", np.nan))
        if np.isfinite(mid):
            if (not trade.is_short) and current_rate >= mid:
                return "mr_mean_reverted"
            if trade.is_short and current_rate <= mid:
                return "mr_mean_reverted"
        return None

    def custom_stoploss(self, pair: str, trade: Trade, current_time: datetime, current_rate: float, current_profit: float, after_fill: bool, **kwargs: Any) -> Optional[float]:
        tid = f"{trade.pair}|{trade.open_date_utc.isoformat()}|{trade.is_short}"
        if tid not in self._trade_state:
            df, _ = self.dp.get_analyzed_dataframe(pair, self.timeframe)
            ts = pd.Timestamp(current_time)
            ts = ts.tz_localize("UTC") if ts.tzinfo is None else ts
            closed_sub = df[df["date"] <= (ts - pd.Timedelta(hours=1))] if (df is not None and not df.empty) else pd.DataFrame()
            row = closed_sub.iloc[-1] if not closed_sub.empty else None
            atr4 = float(row["atr_4h"]) if (row is not None and np.isfinite(row.get("atr_4h", np.nan))) else current_rate * 0.02
            sl = self.sl_atr * atr4
            self._trade_state[tid] = {"stop": (trade.open_rate + sl) if trade.is_short else (trade.open_rate - sl)}
        return stoploss_from_absolute(self._trade_state[tid]["stop"], current_rate=current_rate, is_short=trade.is_short, leverage=float(trade.leverage or 1.0))
