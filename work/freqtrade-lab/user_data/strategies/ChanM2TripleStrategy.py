"""
现役实盘核心策略 M2_TRIPLE（C1 4h 缠论装甲趋势 + P1 4h 顺势中枢回踩 + C4 1d->4h->1h 跨周期区间套）
Freqtrade 完整高保真实现。

支持：
- Binance USD-M Futures 历史回测 & Dry-Run（自动加载 aux_metrics 精确 takerBuyRatio 与 8h funding_rate）
- Hyperliquid 永续合约历史回测 & 实时行情 Dry-Run（无缝降级 CLV 主动流代理，无需额外旁路文件）
- 严格因果 180d 滚动币种分型路由（支持 STATIC_24 或 CAUSAL_180D 切换）
- 完整持仓管理：初始 ATR 止损、C1 多头半通道退出（DONCHIAN_HALF）、C1 >=3R 笔背驰 50% 减仓、
  P1/C1 新笔中枢护盘（Center Ratchet）、C1空/P1/C4 4h ATR 移动止损、同向最大持仓数硬风控。
"""

from __future__ import annotations

import logging
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Optional

import numpy as np
import pandas as pd
from freqtrade.persistence import Trade
from freqtrade.strategy import IStrategy, merge_informative_pair

STRAT_DIR = Path(__file__).resolve().parent
if str(STRAT_DIR) not in sys.path:
    sys.path.insert(0, str(STRAT_DIR))

from chan_lab.archetype_router import (
    compute_rolling_archetype_series,
    normalize_symbol,
    resolve_m2_routes,
)
from chan_lab.chan_core import (
    analyze_chan_window,
    detect_stroke_divergence,
    evaluate_dual_center_position,
)
from chan_lab.signals_m2 import (
    CHAN_WINDOW_BARS,
    compute_m2_signals_for_symbol,
    load_aux_tbr,
)

logger = logging.getLogger(__name__)


class ChanM2TripleStrategy(IStrategy):
    INTERFACE_VERSION = 3

    timeframe = "1h"
    informative_timeframe = "4h"
    can_short = True
    process_only_new_candles = True
    startup_candle_count = 650

    # 硬兜底止损（实际由 custom_stoploss 精确控制到单笔 ATR 止损与移动止损）
    stoploss = -0.25
    use_custom_stoploss = True
    position_adjustment_enable = True
    max_entry_position_adjustment = 0

    minimal_roi = {"0": 100.0}  # 趋势肥尾策略严禁固定止盈封顶

    use_exit_signal = True
    exit_profit_only = False
    ignore_roi_if_entry_signal = True

    order_types = {
        "entry": "market",
        "exit": "market",
        "stoploss": "market",
        "stoploss_on_exchange": False,
    }

    # --- 可通过环境变量或子类覆写的实验参数（便于探索点 1~4 批量矩阵自动化运行） ---
    risk_per_trade_pct: float = float(os.environ.get("FT_RISK_PCT", "0.01"))
    equity_cap_usd: float = float(os.environ.get("FT_EQUITY_CAP_USD", "600.0"))  # <=0 表示全额复利
    max_same_dir_positions: int = int(os.environ.get("FT_MAX_SAME_DIR", "2"))
    strategy_leverage: float = float(os.environ.get("FT_LEVERAGE", "1.0"))
    max_slot_notional_pct: float = float(os.environ.get("FT_MAX_SLOT_NOTIONAL_PCT", "0.33"))
    routing_mode: str = os.environ.get("FT_ROUTING_MODE", "CAUSAL_180D")  # CAUSAL_180D | STATIC_24 | UNIFORM
    enabled_sub_strategies: str = os.environ.get("FT_SUB_STRATS", "C1,P1,C4")
    enable_c1_trim: bool = os.environ.get("FT_C1_TRIM", "1") == "1"
    # 供参数高原扰动用
    donchian_n: int = int(os.environ.get("FT_DONCHIAN_N", "45"))
    c1_sl_atr: float = float(os.environ.get("FT_C1_SL_ATR", "2.0"))
    p1_sl_atr: float = float(os.environ.get("FT_P1_SL_ATR", "1.8"))
    p1_trail_atr: float = float(os.environ.get("FT_P1_TRAIL_ATR", "3.0"))
    c4_sl_atr1h: float = float(os.environ.get("FT_C4_SL_ATR1H", "1.8"))
    c4_trail_atr4h: float = float(os.environ.get("FT_C4_TRAIL_ATR4H", "3.0"))
    c4_tbr_min: float = float(os.environ.get("FT_C4_TBR_MIN", "0.54"))

    def __init__(self, config: dict[str, Any]) -> None:
        super().__init__(config)
        self._exchange_name = str(config.get("exchange", {}).get("name", "binance")).lower()
        # 严禁将 Binance 的 aux_metrics (takerBuyRatio) 跨交易所混入 Hyperliquid！
        self._aux_dir = (
            Path(config.get("user_data_dir", STRAT_DIR.parent)) / "data" / "binance" / "aux_metrics"
            if self._exchange_name == "binance"
            else None
        )
        self._data_dir = Path(config.get("datadir", Path(config.get("user_data_dir", STRAT_DIR.parent)) / "data" / self._exchange_name))
        self._df4_cache: dict[str, pd.DataFrame] = {}
        self._trade_state: dict[str, dict[str, Any]] = {}
        self._btc_4h_cache: Optional[pd.DataFrame] = None

    def informative_pairs(self) -> list[tuple[str, str, str]]:
        pairs = self.dp.current_whitelist()
        stake = self.config.get("stake_currency", "USDT")
        btc_pair = f"BTC/{stake}:{stake}"
        inf: list[tuple[str, str, str]] = [(p, self.informative_timeframe, "futures") for p in pairs]
        if btc_pair not in pairs:
            inf.append((btc_pair, self.informative_timeframe, "futures"))
        return inf

    def _load_btc_4h(self) -> Optional[pd.DataFrame]:
        if self._btc_4h_cache is not None and not self._btc_4h_cache.empty:
            return self._btc_4h_cache
        stake = self.config.get("stake_currency", "USDT")
        btc_pair = f"BTC/{stake}:{stake}"
        try:
            df = self.dp.get_pair_dataframe(pair=btc_pair, timeframe=self.informative_timeframe, candle_type="futures")
            if df is not None and not df.empty:
                self._btc_4h_cache = df.sort_values("date").reset_index(drop=True)
                return self._btc_4h_cache
        except Exception:
            pass
        # Fallback: direct feather load for Binance
        f = self._data_dir / "futures" / f"BTC_{stake}_{stake}-4h-futures.feather"
        if f.exists():
            self._btc_4h_cache = pd.read_feather(f).sort_values("date").reset_index(drop=True)
            return self._btc_4h_cache
        return None

    def _load_funding_df(self, pair: str) -> Optional[pd.DataFrame]:
        try:
            df = self.dp.get_pair_dataframe(pair=pair, timeframe="1h", candle_type="funding_rate")
            if df is not None and not df.empty:
                return df
        except Exception:
            pass
        # Direct feather fallback
        prefix = pair.replace("/", "_").replace(":", "_")
        f = self._data_dir / "futures" / f"{prefix}-1h-funding_rate.feather"
        if f.exists():
            return pd.read_feather(f)
        return None

    def populate_indicators(self, dataframe: pd.DataFrame, metadata: dict[str, Any]) -> pd.DataFrame:
        pair = metadata["pair"]
        symbol = normalize_symbol(pair)
        df_4h = self.dp.get_pair_dataframe(pair=pair, timeframe=self.informative_timeframe, candle_type="futures")
        if df_4h is None or df_4h.empty or len(df_4h) < 60:
            for col in ("sig_sub", "sig_dir", "sig_sl_dist", "sig_risk_w", "atr_4h", "atr_1h", "donch_half_low", "donch_half_high"):
                dataframe[col] = np.nan if col != "sig_sub" else ""
            return dataframe

        df_4h = df_4h.sort_values("date").reset_index(drop=True)
        # Strict causal truncation to match dataframe end (essential for lookahead-analysis!)
        max_1h_close = dataframe["date"].iloc[-1] + pd.Timedelta(hours=1)
        df_4h = df_4h[df_4h["date"] + pd.Timedelta(hours=4) <= max_1h_close].reset_index(drop=True)
        if len(df_4h) < 60:
            for col in ("sig_sub", "sig_dir", "sig_sl_dist", "sig_risk_w", "atr_4h", "atr_1h", "donch_half_low", "donch_half_high"):
                dataframe[col] = np.nan if col != "sig_sub" else ""
            return dataframe

        tbr_1h = load_aux_tbr(self._aux_dir, symbol, "1h", dataframe["date"]) if self._aux_dir is not None else None
        tbr_4h = load_aux_tbr(self._aux_dir, symbol, "4h", df_4h["date"]) if self._aux_dir is not None else None
        funding_df = self._load_funding_df(pair)
        if funding_df is not None and not funding_df.empty:
            funding_df = funding_df[funding_df["date"] <= max_1h_close].reset_index(drop=True).copy()
            # Hyperliquid 资金费率为 1h 结算，需 ×8 归一化至 8h 等效口径再与 C4 阈值比对
            if self._exchange_name == "hyperliquid":
                funding_df["open"] = funding_df["open"].astype("float64") * 8.0

        enabled_set = {x.strip().upper() for x in self.enabled_sub_strategies.split(",") if x.strip()}
        sigs = compute_m2_signals_for_symbol(
            df_1h=dataframe,
            df_4h=df_4h,
            funding_df=funding_df,
            tbr_1h=tbr_1h,
            tbr_4h=tbr_4h,
            donchian_n=self.donchian_n,
            c1_sl_atr=self.c1_sl_atr,
            p1_sl_atr=self.p1_sl_atr,
            c4_sl_atr1h=self.c4_sl_atr1h,
            c4_tbr_min=self.c4_tbr_min,
            compute_c4=("C4" in enabled_set),
        )

        # Causal 180d Archetype series on 4h
        btc_4h = self._load_btc_4h()
        btc_c = None
        btc_t = None
        if btc_4h is not None and not btc_4h.empty:
            btc_sub = btc_4h[btc_4h["date"] + pd.Timedelta(hours=4) <= max_1h_close]
            if not btc_sub.empty:
                btc_c = btc_sub["close"].to_numpy(dtype=np.float64)
                btc_t = (btc_sub["date"].astype("int64") // 10**9).to_numpy(dtype=np.int64)

        d4 = sigs.df_4h.copy()
        t4_sec = (d4["date"].astype("int64") // 10**9).to_numpy(dtype=np.int64)
        arch_series = compute_rolling_archetype_series(
            d4["close"].to_numpy(dtype=np.float64),
            d4["high"].to_numpy(dtype=np.float64),
            d4["low"].to_numpy(dtype=np.float64),
            t4_sec,
            btc_c,
            btc_t,
            symbol=symbol,
            use_static_for_known=(self.routing_mode == "STATIC_24"),
        )
        d4["archetype"] = arch_series

        # Cache 4h dataframe for exit management (center ratchet & 3R divergence)
        self._df4_cache[pair] = d4

        # Merge 4h -> 1h via Freqtrade's strictly causal merge_informative_pair
        # Note: 4h bar `00:00` merges onto 1h bar `03:00` (both close at 04:00 UTC!)
        d4_merge = d4[[
            "date", "atr_4h", "donch_half_low", "donch_half_high", "htf_dir",
            "c1_dir", "c1_sl_dist", "p1_dir", "p1_sl_dist", "archetype",
        ]].copy()
        d4_merge["bar4_open_ts"] = t4_sec

        df = dataframe.copy()
        df["atr_1h"] = sigs.df_1h["atr_1h"].to_numpy()
        df["c4_dir"] = sigs.df_1h["c4_dir"].to_numpy()
        df["c4_sl_dist"] = sigs.df_1h["c4_sl_dist"].to_numpy()

        df = merge_informative_pair(df, d4_merge, self.timeframe, self.informative_timeframe, ffill=True)

        # 4h signals (C1 & P1) fire ONLY on the exact 1h bar where the 4h bar just closed!
        # That is when bar4_open_ts changes (i.e. 1h_open + 1h == 4h_open + 4h -> hour % 4 == 3)
        t1_sec = (df["date"].astype("int64") // 10**9).to_numpy(dtype=np.int64)
        b4_ts = df["bar4_open_ts_4h"].fillna(-1).to_numpy(dtype=np.int64)
        is_4h_close_bar = (t1_sec + 3600) == (b4_ts + 14400)

        c1_d = np.where(is_4h_close_bar, df["c1_dir_4h"].fillna(0).to_numpy(dtype=np.int8), 0)
        p1_d = np.where(is_4h_close_bar, df["p1_dir_4h"].fillna(0).to_numpy(dtype=np.int8), 0)
        c4_d = df["c4_dir"].fillna(0).to_numpy(dtype=np.int8)
        c1_sl = df["c1_sl_dist_4h"].to_numpy(dtype=np.float64)
        p1_sl = df["p1_sl_dist_4h"].to_numpy(dtype=np.float64)
        c4_sl = df["c4_sl_dist"].to_numpy(dtype=np.float64)
        arch_arr = df["archetype_4h"].fillna("B_TREND_ALT").to_numpy()

        n = len(df)
        sig_sub = np.full(n, "", dtype=object)
        sig_dir = np.zeros(n, dtype=np.int8)
        sig_sl_dist = np.full(n, np.nan, dtype=np.float64)
        sig_risk_w = np.ones(n, dtype=np.float64)

        for i in range(n):
            if c1_d[i] == 0 and p1_d[i] == 0 and c4_d[i] == 0:
                continue
            if self.routing_mode == "UNIFORM":
                routes = [
                    ("C1", 1.0),
                    ("P1", 1.0),
                    ("C4", 0.85),
                ]
            else:
                routes = [(r.strategy_id, r.risk_weight) for r in resolve_m2_routes(arch_arr[i])]

            for sid, rw in routes:
                if sid not in enabled_set:
                    continue
                if sid == "C1" and c1_d[i] != 0:
                    sig_sub[i] = "C1"
                    sig_dir[i] = c1_d[i]
                    sig_sl_dist[i] = c1_sl[i]
                    sig_risk_w[i] = rw
                    break
                if sid == "P1" and p1_d[i] != 0:
                    sig_sub[i] = "P1"
                    sig_dir[i] = p1_d[i]
                    sig_sl_dist[i] = p1_sl[i]
                    sig_risk_w[i] = rw
                    break
                if sid == "C4" and c4_d[i] != 0:
                    sig_sub[i] = "C4"
                    sig_dir[i] = c4_d[i]
                    sig_sl_dist[i] = c4_sl[i]
                    sig_risk_w[i] = rw
                    break

        df["sig_sub"] = sig_sub
        df["sig_dir"] = sig_dir
        df["sig_sl_dist"] = sig_sl_dist
        df["sig_risk_w"] = sig_risk_w
        df["atr_4h"] = df["atr_4h_4h"]
        df["donch_half_low"] = df["donch_half_low_4h"]
        df["donch_half_high"] = df["donch_half_high_4h"]
        df["is_4h_close_bar"] = is_4h_close_bar
        return df

    def populate_entry_trend(self, dataframe: pd.DataFrame, metadata: dict[str, Any]) -> pd.DataFrame:
        dataframe["enter_long"] = 0
        dataframe["enter_short"] = 0
        dataframe["enter_tag"] = ""

        long_mask = dataframe["sig_dir"] == 1
        short_mask = dataframe["sig_dir"] == -1
        dataframe.loc[long_mask, "enter_long"] = 1
        dataframe.loc[long_mask, "enter_tag"] = dataframe.loc[long_mask, "sig_sub"].astype(str) + "_L"
        dataframe.loc[short_mask, "enter_short"] = 1
        dataframe.loc[short_mask, "enter_tag"] = dataframe.loc[short_mask, "sig_sub"].astype(str) + "_S"
        return dataframe

    def populate_exit_trend(self, dataframe: pd.DataFrame, metadata: dict[str, Any]) -> pd.DataFrame:
        dataframe["exit_long"] = 0
        dataframe["exit_short"] = 0
        return dataframe

    def leverage(
        self,
        pair: str,
        current_time: datetime,
        current_rate: float,
        proposed_leverage: float,
        max_leverage: float,
        entry_tag: Optional[str],
        side: str,
        **kwargs: Any,
    ) -> float:
        return min(float(self.strategy_leverage), float(max_leverage))

    def confirm_trade_entry(
        self,
        pair: str,
        order_type: str,
        amount: float,
        rate: float,
        time_in_force: str,
        current_time: datetime,
        entry_tag: Optional[str],
        side: str,
        **kwargs: Any,
    ) -> bool:
        open_trades = Trade.get_open_trades()
        same_dir = sum(1 for t in open_trades if (t.is_short and side == "short") or ((not t.is_short) and side == "long"))
        if same_dir >= self.max_same_dir_positions:
            return False
        return True

    def _get_row_at(self, pair: str, current_time: datetime) -> Optional[pd.Series]:
        """严格零前视：仅返回 date + 1h <= current_time 的最后一根已完全收盘 1h K 线。"""
        df, _ = self.dp.get_analyzed_dataframe(pair, self.timeframe)
        if df is None or df.empty:
            return None
        ts = pd.Timestamp(current_time)
        if ts.tzinfo is None:
            ts = ts.tz_localize("UTC")
        cutoff = ts - pd.Timedelta(hours=1)
        sub = df[df["date"] <= cutoff]
        if sub.empty:
            return None
        return sub.iloc[-1]

    def custom_stake_amount(
        self,
        pair: str,
        current_time: datetime,
        current_rate: float,
        proposed_stake: float,
        min_stake: Optional[float],
        max_stake: float,
        leverage: float,
        entry_tag: Optional[str],
        side: str,
        **kwargs: Any,
    ) -> float:
        row = self._get_row_at(pair, current_time)
        if row is None or current_rate <= 0:
            return proposed_stake
        sl_dist = float(row.get("sig_sl_dist", np.nan))
        risk_w = float(row.get("sig_risk_w", 1.0))
        if not np.isfinite(sl_dist) or sl_dist <= 0:
            return proposed_stake

        total_wallet = self.wallets.get_total_stake_amount() if self.wallets else proposed_stake * 3.0
        eff_equity = min(total_wallet, self.equity_cap_usd) if self.equity_cap_usd > 0 else total_wallet
        risk_usd = eff_equity * self.risk_per_trade_pct * risk_w
        sl_pct = sl_dist / current_rate
        if sl_pct <= 1e-4:
            return proposed_stake

        target_notional = risk_usd / sl_pct
        # Margin stake = notional / leverage; cap slot margin at max_slot_notional_pct * eff_equity
        max_notional_slot = eff_equity * self.max_slot_notional_pct * leverage
        notional = min(target_notional, max_notional_slot)
        stake = notional / max(1.0, leverage)
        stake = min(stake, max_stake)
        if min_stake is not None and stake < min_stake:
            return 0.0
        return float(stake)

    def _persist_trade_state(self, trade: Trade, st: dict[str, Any]) -> None:
        """将持仓追踪状态持久化到 Freqtrade SQLite custom_data，防止进程重启丢失止损/减仓状态。"""
        try:
            trade.set_custom_data("chan_state", st)
        except Exception:
            pass

    def _get_or_init_trade_state(self, trade: Trade, current_rate: float) -> dict[str, Any]:
        tid = f"{trade.pair}|{trade.open_date_utc.isoformat()}|{trade.is_short}"
        st = self._trade_state.get(tid)
        if st is not None:
            return st
        try:
            persisted = trade.get_custom_data("chan_state")
            if isinstance(persisted, dict) and "stop_price" in persisted:
                self._trade_state[tid] = persisted
                return persisted
        except Exception:
            pass

        tag = (trade.enter_tag or "C1_L").split("_")[0]
        row = self._get_row_at(trade.pair, trade.open_date_utc)
        atr4 = float(row["atr_4h"]) if (row is not None and np.isfinite(row.get("atr_4h", np.nan))) else current_rate * 0.02
        atr1 = float(row["atr_1h"]) if (row is not None and np.isfinite(row.get("atr_1h", np.nan))) else current_rate * 0.01
        sl_dist = float(row["sig_sl_dist"]) if (row is not None and np.isfinite(row.get("sig_sl_dist", np.nan))) else (
            self.c4_sl_atr1h * atr1 if tag == "C4" else (self.p1_sl_atr * atr4 if tag == "P1" else self.c1_sl_atr * atr4)
        )
        init_stop = (trade.open_rate + sl_dist) if trade.is_short else (trade.open_rate - sl_dist)
        st = {
            "sub": tag,
            "initial_sl_dist": max(sl_dist, current_rate * 1e-4),
            "stop_price": init_stop,
            "extreme_price": trade.open_rate,
            "trimmed": False,
            "last_4h_ts": -1,
        }
        self._trade_state[tid] = st
        self._persist_trade_state(trade, st)
        return st

    def _compute_new_center_stop_and_div(
        self, pair: str, current_time: datetime, trade: Trade, atr4: float, cur_close: float
    ) -> tuple[Optional[float], bool]:
        """在 4h 收盘时按 600-bar 窗口计算新活跃笔中枢护盘位与反向笔背驰。"""
        d4 = self._df4_cache.get(pair)
        if d4 is None or d4.empty:
            return None, False
        ts = pd.Timestamp(current_time)
        if ts.tzinfo is None:
            ts = ts.tz_localize("UTC")
        sub = d4[d4["date"] + pd.Timedelta(hours=4) <= ts]
        if len(sub) < 60:
            return None, False
        win = sub.iloc[-CHAN_WINDOW_BARS:]
        t4 = (win["date"].astype("int64") // 10**9).to_numpy(dtype=np.int64)
        an = analyze_chan_window(
            t4,
            win["open"].to_numpy(dtype=np.float64),
            win["high"].to_numpy(dtype=np.float64),
            win["low"].to_numpy(dtype=np.float64),
            win["close"].to_numpy(dtype=np.float64),
            win["volume"].to_numpy(dtype=np.float64),
        )
        local_i = len(an.bars) - 1
        entry_ms = int(trade.open_date_utc.replace(tzinfo=timezone.utc).timestamp() // 14400) * 14400
        dc = evaluate_dual_center_position(cur_close, an.stroke_centers, an.segment_centers, local_i)
        ctr = dc["latest_stroke_center"]
        center_stop: Optional[float] = None
        if ctr is not None and ctr.status == "active" and ctr.formed_at < len(t4) and int(t4[ctr.formed_at]) > entry_ms:
            if not trade.is_short and dc["price_vs_stroke_center"] == "ABOVE" and cur_close > ctr.low:
                cand = ctr.low - 0.5 * atr4
                if 0 < cand < cur_close:
                    center_stop = cand
            elif trade.is_short and dc["price_vs_stroke_center"] == "BELOW" and cur_close < ctr.high:
                cand = ctr.high + 0.5 * atr4
                if cand > cur_close:
                    center_stop = cand

        div = detect_stroke_divergence(an, local_i)
        opp_div = (div is not None) and ((not trade.is_short and div.side == "short") or (trade.is_short and div.side == "long"))
        return center_stop, opp_div

    def adjust_trade_position(
        self,
        trade: Trade,
        current_time: datetime,
        current_rate: float,
        current_profit: float,
        min_stake: Optional[float],
        max_stake: float,
        current_entry_rate: float,
        current_exit_rate: float,
        current_entry_profit: float,
        current_exit_profit: float,
        **kwargs: Any,
    ) -> Optional[float]:
        """精确实现 C1 >= 3.0R 反向笔背驰 50% 减仓。"""
        if not self.enable_c1_trim:
            return None
        st = self._get_or_init_trade_state(trade, current_rate)
        if st["sub"] != "C1" or st["trimmed"]:
            return None
        row = self._get_row_at(trade.pair, current_time)
        if row is None or not bool(row.get("is_4h_close_bar", False)):
            return None

        hi = float(row["high"])
        lo = float(row["low"])
        if trade.is_short:
            st["extreme_price"] = min(st["extreme_price"], lo)
            best_r = (trade.open_rate - st["extreme_price"]) / st["initial_sl_dist"]
        else:
            st["extreme_price"] = max(st["extreme_price"], hi)
            best_r = (st["extreme_price"] - trade.open_rate) / st["initial_sl_dist"]

        if best_r < 3.0:
            return None

        atr4 = float(row.get("atr_4h", np.nan))
        if not np.isfinite(atr4) or atr4 <= 0:
            return None
        _, opp_div = self._compute_new_center_stop_and_div(trade.pair, current_time, trade, atr4, float(row["close"]))
        if opp_div:
            st["trimmed"] = True
            self._persist_trade_state(trade, st)
            return -float(trade.stake_amount) * 0.5
        return None

    def custom_exit(
        self,
        pair: str,
        trade: Trade,
        current_time: datetime,
        current_rate: float,
        current_profit: float,
        **kwargs: Any,
    ) -> Optional[str]:
        """精确实现 C1 未减仓多头 22-bar 半通道市价离场（DONCHIAN_HALF）。"""
        st = self._get_or_init_trade_state(trade, current_rate)
        if st["sub"] != "C1" or trade.is_short or st["trimmed"]:
            return None
        row = self._get_row_at(pair, current_time)
        if row is None or not bool(row.get("is_4h_close_bar", False)):
            return None
        half_lo = float(row.get("donch_half_low", np.nan))
        if np.isfinite(half_lo) and float(row["close"]) < half_lo:
            return "c1_donchian_half"
        return None

    def custom_stoploss(
        self,
        pair: str,
        trade: Trade,
        current_time: datetime,
        current_rate: float,
        current_profit: float,
        after_fill: bool,
        **kwargs: Any,
    ) -> Optional[float]:
        """精确实现 C1/P1/C4 初始止损 + 新中枢护盘 + ATR 移动追踪止损。"""
        st = self._get_or_init_trade_state(trade, current_rate)
        row = self._get_row_at(pair, current_time)
        if row is not None:
            hi = float(row["high"])
            lo = float(row["low"])
            cls = float(row["close"])
            atr4 = float(row.get("atr_4h", np.nan))
            is_4h = bool(row.get("is_4h_close_bar", False))

            if trade.is_short:
                st["extreme_price"] = min(st["extreme_price"], lo)
            else:
                st["extreme_price"] = max(st["extreme_price"], hi)

            cands: list[float] = [st["stop_price"]]
            sub = st["sub"]

            if np.isfinite(atr4) and atr4 > 0:
                if sub == "C4":
                    trail = (st["extreme_price"] + self.c4_trail_atr4h * atr4) if trade.is_short else (st["extreme_price"] - self.c4_trail_atr4h * atr4)
                    cands.append(trail)
                elif sub == "P1" and is_4h:
                    trail = (st["extreme_price"] + self.p1_trail_atr * atr4) if trade.is_short else (st["extreme_price"] - self.p1_trail_atr * atr4)
                    cands.append(trail)
                    cstop, _ = self._compute_new_center_stop_and_div(pair, current_time, trade, atr4, cls)
                    if cstop is not None:
                        cands.append(cstop)
                elif sub == "C1" and is_4h:
                    cstop, _ = self._compute_new_center_stop_and_div(pair, current_time, trade, atr4, cls)
                    if cstop is not None:
                        cands.append(cstop)
                    if st["trimmed"]:
                        trail = (st["extreme_price"] + 1.8 * atr4) if trade.is_short else (st["extreme_price"] - 1.8 * atr4)
                        cands.append(trail)
                    elif trade.is_short:
                        trail = st["extreme_price"] + 2.8 * atr4
                        cands.append(trail)

            if trade.is_short:
                st["stop_price"] = min(cands)
            else:
                st["stop_price"] = max(cands)
            self._persist_trade_state(trade, st)

        # Convert absolute stop_price to Freqtrade relative stoploss from current_rate
        # Note: in Freqtrade custom_stoploss returns a negative number relative to current_rate (unleveraged price move * leverage? No! Freqtrade docs: relative to current_rate WITHOUT leverage, or let's use stoploss_from_absolute!)
        from freqtrade.strategy import stoploss_from_absolute
        lev = float(trade.leverage or 1.0)
        return stoploss_from_absolute(st["stop_price"], current_rate=current_rate, is_short=trade.is_short, leverage=lev)
