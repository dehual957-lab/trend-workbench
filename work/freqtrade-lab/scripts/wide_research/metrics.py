"""
统一严苛回测指标核算器（逐 4h 真实 MTM 盯市、去肥尾、成本敏感性、DEV/BLIND 严格拆分）。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import numpy as np
import pandas as pd

DEV_START = pd.Timestamp("2023-01-01 00:00:00+00:00")
DEV_END = pd.Timestamp("2025-11-30 20:00:00+00:00")
BLIND_START = pd.Timestamp("2025-12-01 00:00:00+00:00")
BLIND_END = pd.Timestamp("2026-11-30 20:00:00+00:00")


@dataclass
class TradeRecord:
    symbol: str
    leg: str
    side: int  # +1 long, -1 short
    entry_time: pd.Timestamp
    exit_time: pd.Timestamp
    entry_price: float
    exit_price: float
    notional_usd: float
    gross_pnl_usd: float
    fee_usd: float
    funding_usd: float
    net_pnl_usd: float
    exit_reason: str


def compute_period_metrics(
    equity_4h: pd.Series,
    trades: list[TradeRecord],
    start: pd.Timestamp,
    end: pd.Timestamp,
    initial_equity: float = 10000.0,
) -> dict[str, Any]:
    eq = equity_4h.loc[(equity_4h.index >= start) & (equity_4h.index <= end)].dropna()
    if len(eq) < 10:
        return {"error": "insufficient_bars", "bars": int(len(eq))}

    # Normalize to period start equity so DEV and BLIND returns are standalone
    base_eq = float(eq.iloc[0])
    if base_eq <= 0:
        base_eq = initial_equity
    eq_norm = eq / base_eq * initial_equity

    total_ret = float(eq_norm.iloc[-1] / eq_norm.iloc[0] - 1.0)
    days = max((eq_norm.index[-1] - eq_norm.index[0]).total_seconds() / 86400.0, 1.0)
    years = days / 365.25
    cagr = float((max(eq_norm.iloc[-1] / eq_norm.iloc[0], 1e-6)) ** (1.0 / years) - 1.0) if years > 0 else 0.0

    roll_max = eq_norm.cummax()
    dd_series = (roll_max - eq_norm) / roll_max.replace(0, np.nan)
    max_dd = float(dd_series.max()) if len(dd_series) else 0.0

    # Daily MTM Sharpe & Sortino
    daily_eq = eq_norm.resample("1D").last().dropna()
    daily_ret = daily_eq.pct_change().dropna()
    if len(daily_ret) > 5 and daily_ret.std() > 1e-12:
        sharpe = float(daily_ret.mean() / daily_ret.std() * np.sqrt(365.0))
        down = daily_ret[daily_ret < 0]
        sortino = float(daily_ret.mean() / down.std() * np.sqrt(365.0)) if len(down) > 2 and down.std() > 1e-12 else 0.0
    else:
        sharpe = 0.0
        sortino = 0.0

    calmar = float(cagr / max_dd) if max_dd > 1e-6 else 0.0

    # Monthly win rate
    monthly_eq = eq_norm.resample("ME").last().dropna()
    monthly_ret = monthly_eq.pct_change().dropna()
    monthly_pos = int((monthly_ret > 0).sum())
    monthly_total = int(len(monthly_ret))

    # Annual returns
    annual_rets: dict[str, float] = {}
    for yr, grp in eq_norm.groupby(eq_norm.index.year):
        if len(grp) >= 2:
            # Find prior bar if available
            idx_pos = eq_norm.index.get_loc(grp.index[0])
            start_v = float(eq_norm.iloc[idx_pos - 1]) if isinstance(idx_pos, int) and idx_pos > 0 else float(grp.iloc[0])
            annual_rets[str(yr)] = round((float(grp.iloc[-1]) / start_v - 1.0) * 100.0, 2)

    # Trade statistics within period (by exit_time)
    p_trades = [t for t in trades if start <= t.exit_time <= end]
    n_trades = len(p_trades)
    if n_trades > 0:
        pnls = np.array([t.net_pnl_usd for t in p_trades], dtype=np.float64)
        # Scale trade PnLs relative to period base_eq so Ex-Top10 matches period return scale
        scale = initial_equity / base_eq
        pnls_s = pnls * scale
        gross_wins = float(pnls_s[pnls_s > 0].sum())
        gross_losses = float(-pnls_s[pnls_s < 0].sum())
        pf = float(gross_wins / gross_losses) if gross_losses > 1e-9 else (99.0 if gross_wins > 0 else 0.0)
        wr = float((pnls_s > 0).mean())
        holds_h = np.array([(t.exit_time - t.entry_time).total_seconds() / 3600.0 for t in p_trades])
        med_hold_h = float(np.median(holds_h))
        total_trade_pnl = float(pnls_s.sum())
        sorted_desc = np.sort(pnls_s)[::-1]
        top10_sum = float(sorted_desc[:10].sum())
        ex_top10_pnl = total_trade_pnl - top10_sum
        top10_share = float(top10_sum / total_trade_pnl * 100.0) if total_trade_pnl > 1e-6 else 999.0
        ex_top10_ret_pct = float(ex_top10_pnl / initial_equity * 100.0)
        total_fees_pct = float(sum(t.fee_usd for t in p_trades) * scale / initial_equity * 100.0)
        total_funding_pct = float(sum(t.funding_usd for t in p_trades) * scale / initial_equity * 100.0)
        delist_exits = sum(1 for t in p_trades if t.exit_reason == "DELIST")
        unique_syms = len({t.symbol for t in p_trades})
    else:
        pf = 0.0
        wr = 0.0
        med_hold_h = 0.0
        top10_share = 0.0
        ex_top10_ret_pct = 0.0
        total_fees_pct = 0.0
        total_funding_pct = 0.0
        delist_exits = 0
        unique_syms = 0

    return {
        "days": round(days, 1),
        "total_ret_pct": round(total_ret * 100.0, 2),
        "cagr_pct": round(cagr * 100.0, 2),
        "mtm_max_dd_pct": round(max_dd * 100.0, 2),
        "mtm_sharpe": round(sharpe, 3),
        "mtm_sortino": round(sortino, 3),
        "calmar": round(calmar, 3),
        "trades": n_trades,
        "trades_per_day": round(n_trades / days, 2),
        "unique_symbols_traded": unique_syms,
        "win_rate_pct": round(wr * 100.0, 1),
        "pf": round(pf, 3),
        "median_hold_h": round(med_hold_h, 1),
        "top10_profit_share_pct": round(top10_share, 1),
        "ex_top10_ret_pct": round(ex_top10_ret_pct, 2),
        "monthly_pos_ratio": f"{monthly_pos}/{monthly_total}",
        "fees_pct": round(total_fees_pct, 2),
        "funding_pct": round(total_funding_pct, 2),
        "delist_exits": delist_exits,
        "annual_rets_pct": annual_rets,
    }


def evaluate_full_and_split(
    equity_4h: pd.Series,
    trades: list[TradeRecord],
    initial_equity: float = 10000.0,
) -> dict[str, Any]:
    return {
        "DEV": compute_period_metrics(equity_4h, trades, DEV_START, DEV_END, initial_equity),
        "BLIND_1Y": compute_period_metrics(equity_4h, trades, BLIND_START, BLIND_END, initial_equity),
        "FULL_4Y": compute_period_metrics(equity_4h, trades, DEV_START, BLIND_END, initial_equity),
    }
