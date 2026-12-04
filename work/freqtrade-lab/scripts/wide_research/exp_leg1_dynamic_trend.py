"""
Leg 1 离线实证：全市场动态大池 4h 趋势引擎（C1+P1 动态扩展 + 快慢双速消融 + 静态基线对照）。

严格防作弊特性：
- 信号确认于 bar t 收盘 → 于 bar t+1 open 成交；
- 盘内止损/追踪止盈使用保守顺序，跳空按更差开盘价成交；
- 追踪止盈水位严格于 bar 结束更新，仅用于下一根 bar；
- 精确扣除 8h 真实资金费率 + 单边 15 bps（及 12/20 bps 压测）；
- 已下架合约触及最后交易 bar 时按收盘价再扣 100 bps 惩罚强平。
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

CORE_16 = {
    "ETHUSDT", "XRPUSDT", "BCHUSDT", "SOLUSDT", "DOGEUSDT", "AVAXUSDT",
    "ADAUSDT", "UNIUSDT", "ARBUSDT", "NEARUSDT", "SUIUSDT", "APTUSDT",
    "1000PEPEUSDT", "BNBUSDT", "TRXUSDT", "1000SHIBUSDT",
}
OOS_24 = {
    "ALGOUSDT", "COMPUSDT", "CRVUSDT", "DYDXUSDT", "ENAUSDT", "FETUSDT",
    "FILUSDT", "GALAUSDT", "HBARUSDT", "ICPUSDT", "INJUSDT", "LDOUSDT",
    "ONDOUSDT", "PENDLEUSDT", "RUNEUSDT", "SEIUSDT", "SNXUSDT", "STXUSDT",
    "TAOUSDT", "TIAUSDT", "WIFUSDT", "WLDUSDT", "XLMUSDT", "ZECUSDT",
}


@dataclass
class OpenPos:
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
    fee_entry: float
    funding_acc: float = 0.0
    bars_held: int = 0


def load_panels() -> dict[str, Any]:
    meta = json.loads((PANEL_DIR / "panel_meta.json").read_text(encoding="utf-8"))
    close_df = pd.read_parquet(PANEL_DIR / "close.parquet")
    grid = close_df.index
    symbols = list(close_df.columns)
    data = {
        "grid": grid,
        "symbols": symbols,
        "meta": meta,
        "open": pd.read_parquet(PANEL_DIR / "open.parquet").to_numpy(np.float64),
        "high": pd.read_parquet(PANEL_DIR / "high.parquet").to_numpy(np.float64),
        "low": pd.read_parquet(PANEL_DIR / "low.parquet").to_numpy(np.float64),
        "close": close_df.to_numpy(np.float64),
        "atr14": pd.read_parquet(PANEL_DIR / "atr14.parquet").to_numpy(np.float64),
        "funding": pd.read_parquet(PANEL_DIR / "funding_rate.parquet").to_numpy(np.float64),
        "qv_30d": pd.read_parquet(PANEL_DIR / "rolling_30d_daily_qv.parquet").to_numpy(np.float64),
        "vol_rank": pd.read_parquet(PANEL_DIR / "vol_rank_30d.parquet").to_numpy(np.float64),
        "is_last": pd.read_parquet(PANEL_DIR / "is_last_bar.parquet").to_numpy(np.bool_),
        "c1_dir": pd.read_parquet(PANEL_DIR / "c1_dir.parquet").to_numpy(np.int8),
        "c1_sl": pd.read_parquet(PANEL_DIR / "c1_sl.parquet").to_numpy(np.float64),
        "p1_dir": pd.read_parquet(PANEL_DIR / "p1_dir.parquet").to_numpy(np.int8),
        "p1_sl": pd.read_parquet(PANEL_DIR / "p1_sl.parquet").to_numpy(np.float64),
        "htf_dir": pd.read_parquet(PANEL_DIR / "htf_dir.parquet").to_numpy(np.int8),
        "tbr": pd.read_parquet(PANEL_DIR / "tbr.parquet").to_numpy(np.float64),
        "quote_volume": pd.read_parquet(PANEL_DIR / "quote_volume.parquet").to_numpy(np.float64),
    }

    # Precompute Fast Donchian(20) breakout signals (strictly causal: prior 20 bars high/low)
    h_df = pd.DataFrame(data["high"], index=grid, columns=symbols)
    l_df = pd.DataFrame(data["low"], index=grid, columns=symbols)
    up20 = h_df.rolling(20, min_periods=20).max().shift(1).to_numpy(np.float64)
    lo20 = l_df.rolling(20, min_periods=20).min().shift(1).to_numpy(np.float64)
    dc20_dir = np.zeros_like(data["c1_dir"], dtype=np.int8)
    long_dc20 = (data["close"] > up20) & (data["htf_dir"] == 1) & np.isfinite(data["atr14"]) & (data["atr14"] > 0)
    short_dc20 = (data["close"] < lo20) & (data["htf_dir"] == -1) & np.isfinite(data["atr14"]) & (data["atr14"] > 0)
    dc20_dir[long_dc20] = 1
    dc20_dir[short_dc20] = -1
    data["dc20_dir"] = dc20_dir
    return data


def run_trend_sim(
    data: dict[str, Any],
    *,
    name: str,
    universe_mode: str,  # "STATIC_16", "STATIC_40", "DYNAMIC"
    top_n: int = 120,
    min_daily_vol: float = 10e6,
    signal_mode: str = "C1_P1",  # "C1_P1", "DC20", "C1_P1_DC20"
    max_slots: int = 10,
    max_same_dir: int = 5,
    risk_per_trade: float = 0.005,
    max_slot_notional_pct: float = 0.25,
    max_total_notional_pct: float = 1.0,
    cost_bps: float = 15.0,
    initial_equity: float = 10000.0,
    enforce_min_notional: bool = False,
    cooldown_bars: int = 2,
) -> tuple[pd.Series, list[TradeRecord], dict[str, Any]]:
    grid = data["grid"]
    symbols = data["symbols"]
    n_t, n_s = data["close"].shape
    o_m = data["open"]
    h_m = data["high"]
    l_m = data["low"]
    c_m = data["close"]
    atr_m = data["atr14"]
    fr_m = data["funding"]
    qv30_m = data["qv_30d"]
    rank_m = data["vol_rank"]
    last_m = data["is_last"]
    c1_dir = data["c1_dir"]
    c1_sl = data["c1_sl"]
    p1_dir = data["p1_dir"]
    p1_sl = data["p1_sl"]
    dc20_dir = data["dc20_dir"]
    min_not_map = data["meta"]["min_notional_map"]
    min_not_arr = np.array([min_not_map.get(s, 5.0) for s in symbols], dtype=np.float64)

    static_mask = np.zeros(n_s, dtype=np.bool_)
    if universe_mode == "STATIC_16":
        for j, s in enumerate(symbols):
            if s in CORE_16:
                static_mask[j] = True
    elif universe_mode == "STATIC_40":
        for j, s in enumerate(symbols):
            if s in CORE_16 or s in OOS_24:
                static_mask[j] = True

    cost_rate = cost_bps / 10000.0
    delist_penalty_rate = 100.0 / 10000.0

    # Start trading at 2023-01-01
    start_idx = int(grid.searchsorted(pd.Timestamp("2023-01-01 00:00:00+00:00")))

    cash = initial_equity
    positions: dict[int, OpenPos] = {}
    cooldown_until = np.full(n_s, -1, dtype=np.int32)
    trades: list[TradeRecord] = []
    eq_arr = np.full(n_t, np.nan, dtype=np.float64)
    min_not_rejects = 0

    # Pending entries generated at bar t-1 close, executed at bar t open
    # tuple: (sym_idx, side, leg, sl_dist, trail_mult)
    pending_entries: list[tuple[int, int, str, float, float]] = []

    for t in range(start_idx, n_t):
        ts = grid[t]

        # 1. Execute pending entries at bar t open
        if pending_entries:
            # Compute current MTM equity at bar t open for sizing
            open_unreal = 0.0
            for j, pos in positions.items():
                px = o_m[t, j] if np.isfinite(o_m[t, j]) else pos.entry_price
                open_unreal += pos.side * (px - pos.entry_price) * pos.qty
            sizing_eq = max(cash + open_unreal, initial_equity * 0.1)

            used_notional = sum(p.notional_usd for p in positions.values())
            long_cnt = sum(1 for p in positions.values() if p.side == 1)
            short_cnt = sum(1 for p in positions.values() if p.side == -1)

            for sym_idx, side, leg, sl_dist, trail_mult in pending_entries:
                if len(positions) >= max_slots:
                    break
                if sym_idx in positions:
                    continue
                if t < cooldown_until[sym_idx]:
                    continue
                if side == 1 and long_cnt >= max_same_dir:
                    continue
                if side == -1 and short_cnt >= max_same_dir:
                    continue
                entry_px = o_m[t, sym_idx]
                if not np.isfinite(entry_px) or entry_px <= 0 or not np.isfinite(sl_dist) or sl_dist <= 0:
                    continue
                if last_m[t, sym_idx]:
                    continue

                sl_pct = sl_dist / entry_px
                if sl_pct < 0.005 or sl_pct > 0.35:
                    continue

                raw_notional = (sizing_eq * risk_per_trade) / sl_pct
                rem_notional = max(0.0, sizing_eq * max_total_notional_pct - used_notional)
                notional = min(raw_notional, sizing_eq * max_slot_notional_pct, rem_notional)
                if enforce_min_notional and notional < min_not_arr[sym_idx]:
                    min_not_rejects += 1
                    continue
                if notional < 1.0:
                    continue

                qty = notional / entry_px
                fee_entry = notional * cost_rate
                cash -= fee_entry
                stop_px = entry_px - side * sl_dist

                positions[sym_idx] = OpenPos(
                    sym_idx=sym_idx,
                    symbol=symbols[sym_idx],
                    leg=leg,
                    side=side,
                    entry_time=ts,
                    entry_price=entry_px,
                    qty=qty,
                    notional_usd=notional,
                    stop_price=stop_px,
                    trail_atr_mult=trail_mult,
                    best_price=entry_px,
                    fee_entry=fee_entry,
                )
                used_notional += notional
                if side == 1:
                    long_cnt += 1
                else:
                    short_cnt += 1

            pending_entries = []

        # 2. Apply 8h funding at bar t + check intrabar stop/delist exits
        to_close: list[tuple[int, float, str, float]] = []
        for j, pos in positions.items():
            o_px = o_m[t, j]
            h_px = h_m[t, j]
            l_px = l_m[t, j]
            c_px = c_m[t, j]
            if not np.isfinite(c_px):
                continue

            # Funding payment at bar t timestamp (exact 8h settlement)
            fr = fr_m[t, j]
            if fr != 0.0:
                cur_not = abs(pos.qty * o_px) if np.isfinite(o_px) else pos.notional_usd
                f_pnl = -pos.side * fr * cur_not
                cash += f_pnl
                pos.funding_acc += f_pnl

            # Conservative stop check
            hit_stop = False
            exit_px = c_px
            if pos.side == 1:
                if l_px <= pos.stop_price:
                    hit_stop = True
                    exit_px = min(o_px, pos.stop_price) if np.isfinite(o_px) else pos.stop_price
            else:
                if h_px >= pos.stop_price:
                    hit_stop = True
                    exit_px = max(o_px, pos.stop_price) if np.isfinite(o_px) else pos.stop_price

            if hit_stop:
                to_close.append((j, exit_px, "STOP_OR_TRAIL", cost_rate))
            elif last_m[t, j]:
                to_close.append((j, c_px, "DELIST", cost_rate + delist_penalty_rate))
            else:
                # Update trailing stop at bar close for bar t+1
                pos.bars_held += 1
                atr_v = atr_m[t, j]
                if np.isfinite(atr_v) and atr_v > 0:
                    if pos.side == 1:
                        if h_px > pos.best_price:
                            pos.best_price = h_px
                        new_stop = pos.best_price - pos.trail_atr_mult * atr_v
                        if new_stop > pos.stop_price:
                            pos.stop_price = new_stop
                    else:
                        if l_px < pos.best_price:
                            pos.best_price = l_px
                        new_stop = pos.best_price + pos.trail_atr_mult * atr_v
                        if new_stop < pos.stop_price:
                            pos.stop_price = new_stop

        for j, exit_px, reason, ex_cost_rate in to_close:
            pos = positions.pop(j)
            gross = pos.side * (exit_px - pos.entry_price) * pos.qty
            fee_exit = abs(pos.qty * exit_px) * ex_cost_rate
            cash += gross - fee_exit
            net = gross - pos.fee_entry - fee_exit + pos.funding_acc
            trades.append(
                TradeRecord(
                    symbol=pos.symbol,
                    leg=pos.leg,
                    side=pos.side,
                    entry_time=pos.entry_time,
                    exit_time=ts,
                    entry_price=pos.entry_price,
                    exit_price=exit_px,
                    notional_usd=pos.notional_usd,
                    gross_pnl_usd=gross,
                    fee_usd=pos.fee_entry + fee_exit,
                    funding_usd=pos.funding_acc,
                    net_pnl_usd=net,
                    exit_reason=reason,
                )
            )
            cooldown_until[j] = t + cooldown_bars

        # 3. Record 4h MTM equity
        unreal = 0.0
        for j, pos in positions.items():
            px = c_m[t, j] if np.isfinite(c_m[t, j]) else pos.entry_price
            unreal += pos.side * (px - pos.entry_price) * pos.qty
        eq_arr[t] = cash + unreal

        # 4. Scan bar t close signals for bar t+1 open execution
        if t + 1 >= n_t:
            continue

        if universe_mode == "DYNAMIC":
            elig = (rank_m[t] <= top_n) & (qv30_m[t] >= min_daily_vol) & (~last_m[t])
        else:
            elig = static_mask & np.isfinite(c_m[t]) & (~last_m[t])

        cands: list[tuple[float, int, int, str, float, float]] = []
        elig_idxs = np.flatnonzero(elig)
        for j in elig_idxs:
            if j in positions or t + 1 < cooldown_until[j]:
                continue
            # Deterministic priority: C1 > P1 > DC20, tie-break by higher 30d liquidity (lower vol_rank)
            rk = float(rank_m[t, j]) if np.isfinite(rank_m[t, j]) else 9999.0
            if signal_mode in ("C1_P1", "C1_P1_DC20"):
                d_c1 = int(c1_dir[t, j])
                if d_c1 != 0 and np.isfinite(c1_sl[t, j]):
                    trail = 3.0 if d_c1 == 1 else 2.8
                    cands.append((0.0 + rk * 1e-4, int(j), d_c1, "C1", float(c1_sl[t, j]), trail))
                    continue
                d_p1 = int(p1_dir[t, j])
                if d_p1 != 0 and np.isfinite(p1_sl[t, j]):
                    cands.append((1.0 + rk * 1e-4, int(j), d_p1, "P1", float(p1_sl[t, j]), 3.0))
                    continue
            if signal_mode in ("DC20", "C1_P1_DC20"):
                d_dc = int(dc20_dir[t, j])
                if d_dc != 0 and np.isfinite(atr_m[t, j]) and atr_m[t, j] > 0:
                    cands.append((2.0 + rk * 1e-4, int(j), d_dc, "DC20", 2.0 * float(atr_m[t, j]), 3.0))

        if cands:
            cands.sort(key=lambda x: x[0])
            pending_entries = [(j, side, leg, sl_d, tr_m) for _, j, side, leg, sl_d, tr_m in cands]

    eq_series = pd.Series(eq_arr, index=grid, name=name)
    metrics = evaluate_full_and_split(eq_series, trades, initial_equity=initial_equity)
    metrics["min_notional_rejects"] = min_not_rejects
    return eq_series, trades, metrics


def main() -> None:
    t0 = time.time()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    data = load_panels()

    configs = [
        # Baselines
        dict(name="BASE_STATIC_16_3S_15bps", universe_mode="STATIC_16", signal_mode="C1_P1", max_slots=3, max_same_dir=2, risk_per_trade=0.005, max_slot_notional_pct=0.45, max_total_notional_pct=0.90, cost_bps=15.0),
        dict(name="BASE_STATIC_40_5S_15bps", universe_mode="STATIC_40", signal_mode="C1_P1", max_slots=5, max_same_dir=3, risk_per_trade=0.005, max_slot_notional_pct=0.35, max_total_notional_pct=0.90, cost_bps=15.0),
        # Dynamic Top N scaling (C1+P1)
        dict(name="DYN_TOP80_C1P1_8S_15bps", universe_mode="DYNAMIC", top_n=80, min_daily_vol=10e6, signal_mode="C1_P1", max_slots=8, max_same_dir=4, risk_per_trade=0.004, max_slot_notional_pct=0.20, max_total_notional_pct=1.00, cost_bps=15.0),
        dict(name="DYN_TOP120_C1P1_10S_15bps", universe_mode="DYNAMIC", top_n=120, min_daily_vol=10e6, signal_mode="C1_P1", max_slots=10, max_same_dir=5, risk_per_trade=0.0035, max_slot_notional_pct=0.18, max_total_notional_pct=1.00, cost_bps=15.0),
        dict(name="DYN_TOP150_C1P1_12S_15bps", universe_mode="DYNAMIC", top_n=150, min_daily_vol=5e6, signal_mode="C1_P1", max_slots=12, max_same_dir=6, risk_per_trade=0.003, max_slot_notional_pct=0.15, max_total_notional_pct=1.00, cost_bps=15.0),
        # Higher risk budget variants (keep total open risk <= 3.5~4%)
        dict(name="DYN_TOP120_C1P1_12S_R04_15bps", universe_mode="DYNAMIC", top_n=120, min_daily_vol=5e6, signal_mode="C1_P1", max_slots=12, max_same_dir=6, risk_per_trade=0.004, max_slot_notional_pct=0.18, max_total_notional_pct=1.00, cost_bps=15.0),
        # Fast breakout & dual-speed ablation
        dict(name="DYN_TOP120_DC20_10S_15bps", universe_mode="DYNAMIC", top_n=120, min_daily_vol=10e6, signal_mode="DC20", max_slots=10, max_same_dir=5, risk_per_trade=0.0035, max_slot_notional_pct=0.18, max_total_notional_pct=1.00, cost_bps=15.0),
        dict(name="DYN_TOP120_DUAL_SPEED_12S_15bps", universe_mode="DYNAMIC", top_n=120, min_daily_vol=10e6, signal_mode="C1_P1_DC20", max_slots=12, max_same_dir=6, risk_per_trade=0.0035, max_slot_notional_pct=0.18, max_total_notional_pct=1.00, cost_bps=15.0),
        # Stress cost 20bps on key dynamic candidates
        dict(name="DYN_TOP120_C1P1_10S_20bps", universe_mode="DYNAMIC", top_n=120, min_daily_vol=10e6, signal_mode="C1_P1", max_slots=10, max_same_dir=5, risk_per_trade=0.0035, max_slot_notional_pct=0.18, max_total_notional_pct=1.00, cost_bps=20.0),
        dict(name="DYN_TOP150_C1P1_12S_20bps", universe_mode="DYNAMIC", top_n=150, min_daily_vol=5e6, signal_mode="C1_P1", max_slots=12, max_same_dir=6, risk_per_trade=0.003, max_slot_notional_pct=0.15, max_total_notional_pct=1.00, cost_bps=20.0),
        dict(name="DYN_TOP120_DUAL_SPEED_12S_20bps", universe_mode="DYNAMIC", top_n=120, min_daily_vol=10e6, signal_mode="C1_P1_DC20", max_slots=12, max_same_dir=6, risk_per_trade=0.0035, max_slot_notional_pct=0.18, max_total_notional_pct=1.00, cost_bps=20.0),
    ]

    results: dict[str, Any] = {}
    eq_curves: dict[str, pd.Series] = {}

    print(f"{'Experiment':<34} | {'DEV Ret':>8} {'DD':>6} {'SR':>6} {'Tr/d':>5} {'ExT10':>7} {'Syms':>4} | {'BLIND Ret':>9} {'DD':>6} {'SR':>6} {'Tr/d':>5} {'ExT10':>7}")
    print("-" * 124)
    for cfg in configs:
        eq, tr, met = run_trend_sim(data, **cfg)
        results[cfg["name"]] = {"config": cfg, "metrics": met}
        eq_curves[cfg["name"]] = eq
        d = met["DEV"]
        b = met["BLIND_1Y"]
        print(
            f"{cfg['name']:<34} | {d['total_ret_pct']:>7.1f}% {d['mtm_max_dd_pct']:>5.1f}% {d['mtm_sharpe']:>6.2f} "
            f"{d['trades_per_day']:>5.2f} {d['ex_top10_ret_pct']:>6.1f}% {d['unique_symbols_traded']:>4d} | "
            f"{b['total_ret_pct']:>8.1f}% {b['mtm_max_dd_pct']:>5.1f}% {b['mtm_sharpe']:>6.2f} "
            f"{b['trades_per_day']:>5.2f} {b['ex_top10_ret_pct']:>6.1f}%",
            flush=True,
        )

    (OUT_DIR / "leg1_dynamic_trend_results.json").write_text(json.dumps(results, indent=2, ensure_ascii=False), encoding="utf-8")
    pd.DataFrame(eq_curves).to_parquet(OUT_DIR / "leg1_equity_curves.parquet")
    print(f"\nLeg 1 complete in {time.time() - t0:.1f}s.", flush=True)


if __name__ == "__main__":
    main()
