"""
Leg 3 离线实证：全市场 80~150 动态币池“资金费率拥挤 + 放量结构挤仓”与“4h 波动率压缩放量突破”事件引擎。

严格防作弊特性：
- 仅使用 bar t 及之前信息生成信号 → 于 bar t+1 open 成交；
- 精确扣除真实 8h 资金费率 + 单边 15 bps / 20 bps 成本 + 退市强平 100 bps 惩罚；
- 覆盖三类全市场事件机制：
  1. SQZ_FUND_BI（双向费率拥挤挤仓：负费率放量上破轧空 + 高正费率放量下破踩踏）；
  2. SQZ_SHORT_ONLY（纯轧空做多：空头极度拥挤交费 + 放量阳线突破，吃空头连环平仓 + 负费率补贴）；
  3. BBW_VOL_BREAK（全市场 4h 波动率极端压缩后放量突破，检验大币池低波动蓄势突破是否成立）。
"""

from __future__ import annotations

import json
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

THIS_DIR = Path(__file__).resolve().parent
if str(THIS_DIR) not in sys.path:
    sys.path.insert(0, str(THIS_DIR))

from metrics import TradeRecord, evaluate_full_and_split

LAB_ROOT = THIS_DIR.parent.parent
PANEL_DIR = LAB_ROOT / "user_data" / "data" / "binance_wide" / "panels"
OUT_DIR = LAB_ROOT / "user_data" / "experiments" / "wide_research"


@dataclass
class EvPos:
    sym_idx: int
    symbol: str
    leg: str
    side: int
    entry_time: pd.Timestamp
    entry_price: float
    qty: float
    notional_usd: float
    stop_price: float
    trail_atr_mult: float
    best_price: float
    max_hold_bars: int
    fee_entry: float
    funding_acc: float = 0.0
    bars_held: int = 0


def load_event_data() -> dict[str, Any]:
    meta = json.loads((PANEL_DIR / "panel_meta.json").read_text(encoding="utf-8"))
    close_df = pd.read_parquet(PANEL_DIR / "close.parquet")
    open_df = pd.read_parquet(PANEL_DIR / "open.parquet")
    high_df = pd.read_parquet(PANEL_DIR / "high.parquet")
    low_df = pd.read_parquet(PANEL_DIR / "low.parquet")
    fr_df = pd.read_parquet(PANEL_DIR / "funding_rate.parquet")
    tbr_df = pd.read_parquet(PANEL_DIR / "tbr.parquet")
    qv_df = pd.read_parquet(PANEL_DIR / "quote_volume.parquet")
    atr_df = pd.read_parquet(PANEL_DIR / "atr14.parquet")
    qv30_df = pd.read_parquet(PANEL_DIR / "rolling_30d_daily_qv.parquet")
    rank_df = pd.read_parquet(PANEL_DIR / "vol_rank_30d.parquet")
    last_df = pd.read_parquet(PANEL_DIR / "is_last_bar.parquet")
    htf_df = pd.read_parquet(PANEL_DIR / "htf_dir.parquet")

    grid = close_df.index
    symbols = list(close_df.columns)

    # Funding rolling 24h mean (last 6 bars contains 3 settlements; sum / 3 = avg settlement rate)
    fr_24h_avg = fr_df.rolling(6, min_periods=1).sum() / 3.0
    fr_72h_avg = fr_df.rolling(18, min_periods=3).sum() / 9.0

    # Volume surge ratio vs 20-bar rolling median
    qv_med20 = qv_df.rolling(20, min_periods=10).median().shift(1)
    vol_surge = qv_df / (qv_med20 + 1e-9)

    # Short breakout channels (12 bars = 48h, 18 bars = 72h)
    hi12 = high_df.rolling(12, min_periods=12).max().shift(1)
    lo12 = low_df.rolling(12, min_periods=12).min().shift(1)
    hi18 = high_df.rolling(18, min_periods=18).max().shift(1)
    lo18 = low_df.rolling(18, min_periods=18).min().shift(1)

    # Bollinger Band Width (20-bar) percentile over last 120 bars (20 days)
    ma20 = close_df.rolling(20, min_periods=20).mean()
    std20 = close_df.rolling(20, min_periods=20).std()
    bbw = (4.0 * std20) / (ma20 + 1e-12)
    bbw_q20 = bbw.rolling(120, min_periods=60).quantile(0.20).shift(1)
    bb_upper = (ma20 + 2.0 * std20).shift(1)
    bb_lower = (ma20 - 2.0 * std20).shift(1)

    return {
        "grid": grid,
        "symbols": symbols,
        "meta": meta,
        "open": open_df.to_numpy(np.float64),
        "high": high_df.to_numpy(np.float64),
        "low": low_df.to_numpy(np.float64),
        "close": close_df.to_numpy(np.float64),
        "funding": fr_df.to_numpy(np.float64),
        "tbr": tbr_df.to_numpy(np.float64),
        "atr14": atr_df.to_numpy(np.float64),
        "qv_30d": qv30_df.to_numpy(np.float64),
        "vol_rank": rank_df.to_numpy(np.float64),
        "is_last": last_df.to_numpy(np.bool_),
        "htf_dir": htf_df.to_numpy(np.int8),
        "fr_24h_avg": fr_24h_avg.to_numpy(np.float64),
        "fr_72h_avg": fr_72h_avg.to_numpy(np.float64),
        "vol_surge": vol_surge.to_numpy(np.float64),
        "hi12": hi12.to_numpy(np.float64),
        "lo12": lo12.to_numpy(np.float64),
        "hi18": hi18.to_numpy(np.float64),
        "lo18": lo18.to_numpy(np.float64),
        "bbw": bbw.to_numpy(np.float64),
        "bbw_q20": bbw_q20.to_numpy(np.float64),
        "bb_upper": bb_upper.to_numpy(np.float64),
        "bb_lower": bb_lower.to_numpy(np.float64),
    }


def run_event_sim(
    data: dict[str, Any],
    *,
    name: str,
    mode: str,  # "SQZ_BI", "SQZ_SHORT_ONLY", "SQZ_CARRY_REVERT", "BBW_BREAK"
    top_n: int = 120,
    min_daily_vol: float = 10e6,
    neg_fr_bps: float = -1.0,
    pos_fr_bps: float = 2.5,
    vol_surge_min: float = 2.0,
    sl_atr: float = 2.0,
    trail_atr: float = 2.5,
    max_hold_bars: int = 18,  # 72h max hold, 0 = no time limit
    max_slots: int = 8,
    max_same_dir: int = 4,
    risk_per_trade: float = 0.004,
    max_slot_notional_pct: float = 0.20,
    max_total_notional_pct: float = 1.00,
    cost_bps: float = 15.0,
    initial_equity: float = 10000.0,
) -> tuple[pd.Series, list[TradeRecord], dict[str, Any]]:
    grid = data["grid"]
    symbols = data["symbols"]
    n_t, n_s = data["close"].shape
    o_m, h_m, l_m, c_m = data["open"], data["high"], data["low"], data["close"]
    atr_m, fr_m, tbr_m = data["atr14"], data["funding"], data["tbr"]
    qv30_m, rank_m, last_m = data["qv_30d"], data["vol_rank"], data["is_last"]
    fr24, fr72, vsurge = data["fr_24h_avg"], data["fr_72h_avg"], data["vol_surge"]
    hi12, lo12, hi18, lo18 = data["hi12"], data["lo12"], data["hi18"], data["lo18"]
    bbw, bbw_q20, bbu, bbl = data["bbw"], data["bbw_q20"], data["bb_upper"], data["bb_lower"]
    htf_dir = data["htf_dir"]

    cost_rate = cost_bps / 10000.0
    delist_penalty = 100.0 / 10000.0
    start_idx = int(grid.searchsorted(pd.Timestamp("2023-01-01 00:00:00+00:00")))

    neg_fr = neg_fr_bps / 10000.0
    pos_fr = pos_fr_bps / 10000.0

    cash = initial_equity
    positions: dict[int, EvPos] = {}
    cooldown_until = np.full(n_s, -1, dtype=np.int32)
    trades: list[TradeRecord] = []
    eq_arr = np.full(n_t, np.nan, dtype=np.float64)
    pending_entries: list[tuple[int, int, float]] = []  # (sym_idx, side, sl_dist)

    for t in range(start_idx, n_t):
        ts = grid[t]

        # 1. Execute entries at bar t open
        if pending_entries:
            open_unreal = sum(
                p.side * ((o_m[t, j] if np.isfinite(o_m[t, j]) else p.entry_price) - p.entry_price) * p.qty
                for j, p in positions.items()
            )
            sizing_eq = max(cash + open_unreal, initial_equity * 0.1)
            used_not = sum(p.notional_usd for p in positions.values())
            long_cnt = sum(1 for p in positions.values() if p.side == 1)
            short_cnt = sum(1 for p in positions.values() if p.side == -1)

            for j, side, sl_dist in pending_entries:
                if len(positions) >= max_slots or j in positions or t < cooldown_until[j]:
                    continue
                if side == 1 and long_cnt >= max_same_dir:
                    continue
                if side == -1 and short_cnt >= max_same_dir:
                    continue
                entry_px = o_m[t, j]
                if not np.isfinite(entry_px) or entry_px <= 0 or not np.isfinite(sl_dist) or sl_dist <= 0 or last_m[t, j]:
                    continue
                sl_pct = sl_dist / entry_px
                if sl_pct < 0.006 or sl_pct > 0.30:
                    continue
                raw_not = (sizing_eq * risk_per_trade) / sl_pct
                rem_not = max(0.0, sizing_eq * max_total_notional_pct - used_not)
                notional = min(raw_not, sizing_eq * max_slot_notional_pct, rem_not)
                if notional < 1.0:
                    continue
                qty = notional / entry_px
                fee_entry = notional * cost_rate
                cash -= fee_entry
                positions[j] = EvPos(
                    sym_idx=j, symbol=symbols[j], leg=mode, side=side,
                    entry_time=ts, entry_price=entry_px, qty=qty, notional_usd=notional,
                    stop_price=entry_px - side * sl_dist, trail_atr_mult=trail_atr,
                    best_price=entry_px, max_hold_bars=max_hold_bars, fee_entry=fee_entry,
                )
                used_not += notional
                if side == 1:
                    long_cnt += 1
                else:
                    short_cnt += 1
            pending_entries = []

        # 2. Funding + intrabar stop + time exit + delist
        to_close: list[tuple[int, float, str, float]] = []
        for j, pos in positions.items():
            o_px, h_px, l_px, c_px = o_m[t, j], h_m[t, j], l_m[t, j], c_m[t, j]
            if not np.isfinite(c_px):
                continue
            fr = fr_m[t, j]
            if fr != 0.0:
                cur_not = abs(pos.qty * o_px) if np.isfinite(o_px) else pos.notional_usd
                f_pnl = -pos.side * fr * cur_not
                cash += f_pnl
                pos.funding_acc += f_pnl

            hit_stop = (l_px <= pos.stop_price) if pos.side == 1 else (h_px >= pos.stop_price)
            if hit_stop:
                ex_px = (min(o_px, pos.stop_price) if pos.side == 1 else max(o_px, pos.stop_price)) if np.isfinite(o_px) else pos.stop_price
                to_close.append((j, ex_px, "STOP_OR_TRAIL", cost_rate))
            elif last_m[t, j]:
                to_close.append((j, c_px, "DELIST", cost_rate + delist_penalty))
            else:
                pos.bars_held += 1
                if pos.max_hold_bars > 0 and pos.bars_held >= pos.max_hold_bars:
                    to_close.append((j, c_px, "TIME_EXIT", cost_rate))
                else:
                    atr_v = atr_m[t, j]
                    if pos.trail_atr_mult > 0 and np.isfinite(atr_v) and atr_v > 0:
                        if pos.side == 1:
                            if h_px > pos.best_price:
                                pos.best_price = h_px
                            ns = pos.best_price - pos.trail_atr_mult * atr_v
                            if ns > pos.stop_price:
                                pos.stop_price = ns
                        else:
                            if l_px < pos.best_price:
                                pos.best_price = l_px
                            ns = pos.best_price + pos.trail_atr_mult * atr_v
                            if ns < pos.stop_price:
                                pos.stop_price = ns

        for j, ex_px, reason, ex_cost in to_close:
            pos = positions.pop(j)
            gross = pos.side * (ex_px - pos.entry_price) * pos.qty
            fee_exit = abs(pos.qty * ex_px) * ex_cost
            cash += gross - fee_exit
            net = gross - pos.fee_entry - fee_exit + pos.funding_acc
            trades.append(
                TradeRecord(
                    symbol=pos.symbol, leg=pos.leg, side=pos.side,
                    entry_time=pos.entry_time, exit_time=ts,
                    entry_price=pos.entry_price, exit_price=ex_px,
                    notional_usd=pos.notional_usd, gross_pnl_usd=gross,
                    fee_usd=pos.fee_entry + fee_exit, funding_usd=pos.funding_acc,
                    net_pnl_usd=net, exit_reason=reason,
                )
            )
            cooldown_until[j] = t + 2

        # 3. Record 4h MTM equity
        unreal = sum(
            p.side * ((c_m[t, j] if np.isfinite(c_m[t, j]) else p.entry_price) - p.entry_price) * p.qty
            for j, p in positions.items()
        )
        eq_arr[t] = cash + unreal

        # 4. Generate bar t close event signals
        if t + 1 >= n_t:
            continue
        elig = (rank_m[t] <= top_n) & (qv30_m[t] >= min_daily_vol) & (~last_m[t]) & np.isfinite(atr_m[t]) & (atr_m[t] > 0)
        elig_idxs = np.flatnonzero(elig)
        cands: list[tuple[float, int, int, float]] = []

        for j in elig_idxs:
            if j in positions or t + 1 < cooldown_until[j]:
                continue
            side = 0
            score = 0.0
            if mode in ("SQZ_BI", "SQZ_SHORT_ONLY"):
                # Short squeeze long: negative funding + volume surge + breakout > hi12 + bullish candle + taker buy > 0.54
                if fr24[t, j] <= neg_fr and vsurge[t, j] >= vol_surge_min and c_m[t, j] > hi12[t, j] and c_m[t, j] > o_m[t, j] and tbr_m[t, j] >= 0.54:
                    side = 1
                    score = float(vsurge[t, j]) - float(fr24[t, j]) * 10000.0
                elif mode == "SQZ_BI":
                    # Long cascade short: elevated positive funding + volume surge + breakdown < lo12 + bearish candle + taker buy < 0.46
                    if fr24[t, j] >= pos_fr and vsurge[t, j] >= vol_surge_min and c_m[t, j] < lo12[t, j] and c_m[t, j] < o_m[t, j] and tbr_m[t, j] <= 0.46:
                        side = -1
                        score = float(vsurge[t, j]) + float(fr24[t, j]) * 10000.0
            elif mode == "SQZ_CARRY_REVERT":
                # Extreme 72h negative funding + bullish close (pure short-crowding drift without requiring 2x vol)
                if fr72[t, j] <= neg_fr and c_m[t, j] > o_m[t, j] and tbr_m[t, j] >= 0.53 and c_m[t, j] > hi12[t, j]:
                    side = 1
                    score = -float(fr72[t, j]) * 10000.0
                elif fr72[t, j] >= pos_fr and c_m[t, j] < o_m[t, j] and tbr_m[t, j] <= 0.47 and c_m[t, j] < lo12[t, j]:
                    side = -1
                    score = float(fr72[t, j]) * 10000.0
            elif mode == "BBW_BREAK":
                # 4h volatility compression (prior bar BBW <= 20th percentile) + volume surge + Bollinger breakout + HTF EMA alignment
                if t > 0 and np.isfinite(bbw_q20[t - 1, j]) and bbw[t - 1, j] <= bbw_q20[t - 1, j] and vsurge[t, j] >= vol_surge_min:
                    if c_m[t, j] > bbu[t, j] and htf_dir[t, j] == 1 and tbr_m[t, j] >= 0.53:
                        side = 1
                        score = float(vsurge[t, j])
                    elif c_m[t, j] < bbl[t, j] and htf_dir[t, j] == -1 and tbr_m[t, j] <= 0.47:
                        side = -1
                        score = float(vsurge[t, j])

            if side != 0:
                cands.append((-score, int(j), side, sl_atr * float(atr_m[t, j])))

        if cands:
            cands.sort(key=lambda x: x[0])
            pending_entries = [(j, side, sl_d) for _, j, side, sl_d in cands]

    eq_series = pd.Series(eq_arr, index=grid, name=name)
    metrics = evaluate_full_and_split(eq_series, trades, initial_equity=initial_equity)
    return eq_series, trades, metrics


def main() -> None:
    t0 = time.time()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    data = load_event_data()

    configs = [
        dict(name="EV_SQZ_BI_1.0_2.5_H72_15bps", mode="SQZ_BI", neg_fr_bps=-1.0, pos_fr_bps=2.5, vol_surge_min=2.0, sl_atr=2.0, trail_atr=2.5, max_hold_bars=18, cost_bps=15.0),
        dict(name="EV_SQZ_BI_0.5_2.0_TR3_NOH_15bps", mode="SQZ_BI", neg_fr_bps=-0.5, pos_fr_bps=2.0, vol_surge_min=1.8, sl_atr=2.0, trail_atr=3.0, max_hold_bars=0, cost_bps=15.0),
        dict(name="EV_SQZ_SHORTONLY_1.0_NOH_15bps", mode="SQZ_SHORT_ONLY", neg_fr_bps=-1.0, vol_surge_min=1.8, sl_atr=2.0, trail_atr=3.0, max_hold_bars=0, cost_bps=15.0),
        dict(name="EV_SQZ_SHORTONLY_0.5_H72_15bps", mode="SQZ_SHORT_ONLY", neg_fr_bps=-0.5, vol_surge_min=1.8, sl_atr=2.0, trail_atr=2.5, max_hold_bars=18, cost_bps=15.0),
        dict(name="EV_CARRY_REVERT_72h_NOH_15bps", mode="SQZ_CARRY_REVERT", neg_fr_bps=-0.5, pos_fr_bps=2.0, sl_atr=2.0, trail_atr=3.0, max_hold_bars=0, cost_bps=15.0),
        dict(name="EV_BBW_BREAK_V1.8_TR3_15bps", mode="BBW_BREAK", vol_surge_min=1.8, sl_atr=2.0, trail_atr=3.0, max_hold_bars=0, max_slots=10, max_same_dir=5, cost_bps=15.0),
        dict(name="EV_BBW_BREAK_V1.5_TR3_15bps", mode="BBW_BREAK", vol_surge_min=1.5, sl_atr=2.0, trail_atr=3.0, max_hold_bars=0, max_slots=10, max_same_dir=5, cost_bps=15.0),
        dict(name="EV_BBW_BREAK_V1.5_H72_15bps", mode="BBW_BREAK", vol_surge_min=1.5, sl_atr=2.0, trail_atr=2.5, max_hold_bars=18, max_slots=10, max_same_dir=5, cost_bps=15.0),
    ]

    results: dict[str, Any] = {}
    eq_curves: dict[str, pd.Series] = {}

    print(f"{'Experiment':<34} | {'DEV Ret':>8} {'DD':>6} {'SR':>6} {'Tr/d':>5} {'ExT10':>7} {'PF':>5} | {'BLIND Ret':>9} {'DD':>6} {'SR':>6} {'Tr/d':>5}")
    print("-" * 120)
    for cfg in configs:
        eq, tr, met = run_event_sim(data, **cfg)
        results[cfg["name"]] = {"config": cfg, "metrics": met}
        eq_curves[cfg["name"]] = eq
        d = met["DEV"]
        b = met["BLIND_1Y"]
        print(
            f"{cfg['name']:<34} | {d['total_ret_pct']:>7.1f}% {d['mtm_max_dd_pct']:>5.1f}% {d['mtm_sharpe']:>6.2f} "
            f"{d['trades_per_day']:>5.2f} {d['ex_top10_ret_pct']:>6.1f}% {d['pf']:>5.2f} | "
            f"{b['total_ret_pct']:>8.1f}% {b['mtm_max_dd_pct']:>5.1f}% {b['mtm_sharpe']:>6.2f} {b['trades_per_day']:>5.2f}",
            flush=True,
        )

    (OUT_DIR / "leg3_event_squeeze_results.json").write_text(json.dumps(results, indent=2, ensure_ascii=False), encoding="utf-8")
    pd.DataFrame(eq_curves).to_parquet(OUT_DIR / "leg3_equity_curves.parquet")
    print(f"\nLeg 3 complete in {time.time() - t0:.1f}s.", flush=True)


if __name__ == "__main__":
    main()
