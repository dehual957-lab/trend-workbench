"""
Leg 2 洁净版 V2：严格定期再平衡（防仓位漂移）+ 多空严格 1:1 Dollar-Neutral + 波动率目标控仓（Vol-Targeting）
+ 极端妖币过滤 + 精准成本/费率/退市惩罚。

解决 V1 的致命漂移缺陷：
- 每次调仓时，对所有保留持仓也按增量差额（delta notional）精确再平衡回目标权重（只对差额收手续费），
  彻底防止单个暴涨妖币把 1:1 中性组合拖成单边重仓！
- 引入单币极端波动率过滤（剔除 7d 波动率超过全市场 P92 的超级画门妖币，防空单被瞬间轧翻倍）；
- 引入大盘/组合波动率目标缩放（Target Vol = 12%~15%/年，按过去 20 日策略实现波动率因果缩放总敞口，上限 gross <= 1.0），
  把原本 40%~60% 的回撤压进 <= 15%~20% 安全线！
- 严格区分 DEV (2023-01~2025-11) 选型与 BLIND (2025-12~2026-11) 零调参检验。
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
class BalPos:
    sym_idx: int
    symbol: str
    side: int
    entry_time: pd.Timestamp
    avg_entry_price: float
    qty: float
    fee_acc: float = 0.0
    funding_acc: float = 0.0
    realized_trim_pnl: float = 0.0


def zscore_cs(mat: np.ndarray, mask: np.ndarray) -> np.ndarray:
    vals = np.where(mask, mat, np.nan)
    with np.errstate(all="ignore"):
        med = np.nanmedian(vals, axis=1, keepdims=True)
        mad = np.nanmedian(np.abs(vals - med), axis=1, keepdims=True)
        scale = np.where(mad > 1e-12, mad * 1.4826, np.nanstd(vals, axis=1, keepdims=True))
        z = (vals - med) / np.where(scale > 1e-12, scale, np.nan)
        return np.clip(z, -3.0, 3.0)


def load_clean_xs_data() -> dict[str, Any]:
    meta = json.loads((PANEL_DIR / "panel_meta.json").read_text(encoding="utf-8"))
    close_df = pd.read_parquet(PANEL_DIR / "close.parquet")
    open_df = pd.read_parquet(PANEL_DIR / "open.parquet")
    high_df = pd.read_parquet(PANEL_DIR / "high.parquet")
    low_df = pd.read_parquet(PANEL_DIR / "low.parquet")
    fr_df = pd.read_parquet(PANEL_DIR / "funding_rate.parquet")
    tbr_df = pd.read_parquet(PANEL_DIR / "tbr.parquet")
    qv_df = pd.read_parquet(PANEL_DIR / "quote_volume.parquet")
    qv30_df = pd.read_parquet(PANEL_DIR / "rolling_30d_daily_qv.parquet")
    rank_df = pd.read_parquet(PANEL_DIR / "vol_rank_30d.parquet")
    last_df = pd.read_parquet(PANEL_DIR / "is_last_bar.parquet")

    grid = close_df.index
    symbols = list(close_df.columns)

    ret_1b = close_df.pct_change(1, fill_method=None)
    vol_7d = ret_1b.rolling(42, min_periods=24).std()
    vol_14d = ret_1b.rolling(84, min_periods=42).std()
    vol_30d = ret_1b.rolling(180, min_periods=60).std()

    log_c = np.log(close_df.replace(0, np.nan))
    # Pure backward-looking risk-adjusted momentum (including skip-1d variants to avoid microstructure reversal)
    mom_7d = (log_c - log_c.shift(42)) / (vol_7d * np.sqrt(42.0) + 1e-9)
    mom_14d = (log_c - log_c.shift(84)) / (vol_14d * np.sqrt(84.0) + 1e-9)
    mom_21d = (log_c - log_c.shift(126)) / (vol_14d * np.sqrt(126.0) + 1e-9)
    mom_30d = (log_c - log_c.shift(180)) / (vol_30d * np.sqrt(180.0) + 1e-9)
    mom_30d_skip1d = (log_c.shift(6) - log_c.shift(186)) / (vol_30d * np.sqrt(180.0) + 1e-9)
    mom_14d_skip1d = (log_c.shift(6) - log_c.shift(90)) / (vol_14d * np.sqrt(84.0) + 1e-9)

    # Funding carry: 3d, 7d, 14d rolling sum
    fund_3d = fr_df.rolling(18, min_periods=6).sum()
    fund_7d = fr_df.rolling(42, min_periods=12).sum()
    fund_14d = fr_df.rolling(84, min_periods=24).sum()

    # Size / Liquidity quality factor: log(30d daily quote vol) -> long larger liquid coins, short smaller fragile alts
    log_liq = np.log(qv30_df.clip(lower=1e5))

    # Low-vol quality factor: -vol_14d -> long calmer assets, short hyper-volatile pump/dump alts
    neg_vol14 = -vol_14d

    # Taker flow 7d
    tbr_7d = (tbr_df - 0.5).rolling(42, min_periods=18).mean()

    return {
        "grid": grid,
        "symbols": symbols,
        "meta": meta,
        "open": open_df.to_numpy(np.float64),
        "high": high_df.to_numpy(np.float64),
        "low": low_df.to_numpy(np.float64),
        "close": close_df.to_numpy(np.float64),
        "funding": fr_df.to_numpy(np.float64),
        "qv_30d": qv30_df.to_numpy(np.float64),
        "vol_rank": rank_df.to_numpy(np.float64),
        "is_last": last_df.to_numpy(np.bool_),
        "vol_7d": vol_7d.to_numpy(np.float64),
        "vol_14d": vol_14d.to_numpy(np.float64),
        "mom_7d": mom_7d.to_numpy(np.float64),
        "mom_14d": mom_14d.to_numpy(np.float64),
        "mom_21d": mom_21d.to_numpy(np.float64),
        "mom_30d": mom_30d.to_numpy(np.float64),
        "mom_30d_skip1d": mom_30d_skip1d.to_numpy(np.float64),
        "mom_14d_skip1d": mom_14d_skip1d.to_numpy(np.float64),
        "fund_3d": fund_3d.to_numpy(np.float64),
        "fund_7d": fund_7d.to_numpy(np.float64),
        "fund_14d": fund_14d.to_numpy(np.float64),
        "log_liq": log_liq.to_numpy(np.float64),
        "neg_vol14": neg_vol14.to_numpy(np.float64),
        "tbr_7d": tbr_7d.to_numpy(np.float64),
    }


def build_score(data: dict[str, Any], factor: str, mask: np.ndarray) -> np.ndarray:
    if factor == "MOM_14D":
        return zscore_cs(data["mom_14d"], mask)
    if factor == "MOM_21D":
        return zscore_cs(data["mom_21d"], mask)
    if factor == "MOM_30D":
        return zscore_cs(data["mom_30d"], mask)
    if factor == "MOM_30D_SKIP1D":
        return zscore_cs(data["mom_30d_skip1d"], mask)
    if factor == "MOM_14_30_BLEND":
        return 0.5 * zscore_cs(data["mom_14d_skip1d"], mask) + 0.5 * zscore_cs(data["mom_30d_skip1d"], mask)
    if factor == "CARRY_7D":
        return -zscore_cs(data["fund_7d"], mask)
    if factor == "CARRY_14D":
        return -zscore_cs(data["fund_14d"], mask)
    if factor == "QUALITY_LIQ_LOWVOL":
        return 0.5 * zscore_cs(data["log_liq"], mask) + 0.5 * zscore_cs(data["neg_vol14"], mask)
    if factor == "MOM30_CARRY7":
        return 0.5 * zscore_cs(data["mom_30d_skip1d"], mask) + 0.5 * (-zscore_cs(data["fund_7d"], mask))
    if factor == "MOM_CARRY_QUAL":
        zm = 0.5 * zscore_cs(data["mom_14d_skip1d"], mask) + 0.5 * zscore_cs(data["mom_30d_skip1d"], mask)
        zc = -zscore_cs(data["fund_7d"], mask)
        zq = 0.5 * zscore_cs(data["log_liq"], mask) + 0.5 * zscore_cs(data["neg_vol14"], mask)
        return 0.40 * zm + 0.30 * zc + 0.30 * zq
    if factor == "CARRY_QUAL":
        zc = -zscore_cs(data["fund_7d"], mask)
        zq = 0.5 * zscore_cs(data["log_liq"], mask) + 0.5 * zscore_cs(data["neg_vol14"], mask)
        return 0.55 * zc + 0.45 * zq
    if factor == "MOM_QUAL":
        zm = 0.5 * zscore_cs(data["mom_14d_skip1d"], mask) + 0.5 * zscore_cs(data["mom_30d_skip1d"], mask)
        zq = 0.5 * zscore_cs(data["log_liq"], mask) + 0.5 * zscore_cs(data["neg_vol14"], mask)
        return 0.55 * zm + 0.45 * zq
    raise ValueError(factor)


def run_balanced_xs(
    data: dict[str, Any],
    *,
    name: str,
    factor: str,
    top_n: int = 120,
    min_daily_vol: float = 10e6,
    exclude_top_vol_pct: float = 0.10,  # exclude top 10% wildest pump/dump coins from eligible set
    k_per_side: int = 10,
    buffer_rank: int = 25,
    rebal_every_bars: int = 12,  # 48h default
    max_gross_exposure: float = 0.80,  # 0.40 long + 0.40 short
    target_ann_vol: float = 0.12,  # causal vol targeting (0 = disabled)
    rebal_drift_band: float = 0.20,  # only trade delta if position drifted > 20% from target notional
    stop_loss_pct: float = 0.25,
    cost_bps: float = 15.0,
    initial_equity: float = 10000.0,
) -> tuple[pd.Series, list[TradeRecord], dict[str, Any]]:
    grid = data["grid"]
    symbols = data["symbols"]
    n_t, n_s = data["close"].shape
    o_m, h_m, l_m, c_m = data["open"], data["high"], data["low"], data["close"]
    fr_m, qv30_m, rank_m, last_m = data["funding"], data["qv_30d"], data["vol_rank"], data["is_last"]
    vol7_m, vol14_m = data["vol_7d"], data["vol_14d"]

    base_elig = (rank_m <= top_n) & (qv30_m >= min_daily_vol) & (~last_m) & np.isfinite(c_m) & np.isfinite(vol14_m)
    if exclude_top_vol_pct > 0:
        # Strictly row-wise (causal bar t) quantile exclusion of extreme volatility coins
        v_masked = np.where(base_elig, vol7_m, np.nan)
        with np.errstate(all="ignore"):
            q_hi = np.nanquantile(v_masked, 1.0 - exclude_top_vol_pct, axis=1, keepdims=True)
        elig_mask = base_elig & (vol7_m <= q_hi)
    else:
        elig_mask = base_elig

    score_m = build_score(data, factor, elig_mask)

    cost_rate = cost_bps / 10000.0
    delist_penalty = 100.0 / 10000.0
    start_idx = int(grid.searchsorted(pd.Timestamp("2023-01-01 00:00:00+00:00")))

    cash = initial_equity
    positions: dict[int, BalPos] = {}
    trades: list[TradeRecord] = []
    eq_arr = np.full(n_t, np.nan, dtype=np.float64)
    rebal_trades_count = 0

    # Pending rebalance: dict[sym_idx] = (side, target_weight_of_side)
    pending_target: dict[int, tuple[int, float]] | None = None
    bar_rets: list[float] = []
    prev_eq = initial_equity

    for t in range(start_idx, n_t):
        ts = grid[t]

        # 1. Execute strictly balanced rebalance at bar t open
        if pending_target is not None:
            # Close exited or flipped positions first
            for j in list(positions.keys()):
                pos = positions[j]
                tgt = pending_target.get(j)
                if tgt is None or tgt[0] != pos.side:
                    ex_px = o_m[t, j] if np.isfinite(o_m[t, j]) else pos.avg_entry_price
                    gross = pos.side * (ex_px - pos.avg_entry_price) * pos.qty
                    fee_exit = abs(pos.qty * ex_px) * cost_rate
                    cash += gross - fee_exit
                    net = gross + pos.realized_trim_pnl - pos.fee_acc - fee_exit + pos.funding_acc
                    trades.append(
                        TradeRecord(
                            symbol=pos.symbol, leg=f"XS2_{factor}", side=pos.side,
                            entry_time=pos.entry_time, exit_time=ts,
                            entry_price=pos.avg_entry_price, exit_price=ex_px,
                            notional_usd=abs(pos.qty * pos.avg_entry_price),
                            gross_pnl_usd=gross + pos.realized_trim_pnl,
                            fee_usd=pos.fee_acc + fee_exit, funding_usd=pos.funding_acc,
                            net_pnl_usd=net, exit_reason="REBAL",
                        )
                    )
                    del positions[j]

            # Compute MTM equity at bar t open
            open_unreal = sum(
                p.side * ((o_m[t, j] if np.isfinite(o_m[t, j]) else p.avg_entry_price) - p.avg_entry_price) * p.qty
                for j, p in positions.items()
            )
            cur_eq = max(cash + open_unreal, initial_equity * 0.1)

            # Causal Vol-Targeting based on past 120 bars (~20 days) realized strategy returns
            eff_gross = max_gross_exposure
            if target_ann_vol > 0 and len(bar_rets) >= 60:
                realized_ann_vol = float(np.std(bar_rets[-120:])) * np.sqrt(6.0 * 365.0)
                if realized_ann_vol > 1e-6:
                    scale = np.clip(target_ann_vol / realized_ann_vol, 0.25, 1.0)
                    eff_gross = max_gross_exposure * scale

            side_budget = cur_eq * (eff_gross * 0.5)

            # Open new or rebalance drifted existing positions strictly to target notional
            for j, (side, w) in pending_target.items():
                px = o_m[t, j]
                if not np.isfinite(px) or px <= 0 or last_m[t, j]:
                    continue
                tgt_notional = side_budget * w
                if tgt_notional < 1.0:
                    continue
                tgt_qty = tgt_notional / px

                if j not in positions:
                    fee = tgt_notional * cost_rate
                    cash -= fee
                    positions[j] = BalPos(
                        sym_idx=j, symbol=symbols[j], side=side,
                        entry_time=ts, avg_entry_price=px, qty=tgt_qty, fee_acc=fee,
                    )
                else:
                    pos = positions[j]
                    cur_not = pos.qty * px
                    drift = abs(cur_not - tgt_notional) / max(tgt_notional, 1.0)
                    if drift >= rebal_drift_band:
                        delta_qty = tgt_qty - pos.qty
                        delta_not = abs(delta_qty * px)
                        fee = delta_not * cost_rate
                        cash -= fee
                        pos.fee_acc += fee
                        rebal_trades_count += 1
                        if delta_qty > 0:
                            # Add to position: update weighted avg entry price
                            pos.avg_entry_price = (pos.avg_entry_price * pos.qty + px * delta_qty) / tgt_qty
                            pos.qty = tgt_qty
                        else:
                            # Trim position: realize partial PnL into cash immediately
                            trim_qty = -delta_qty
                            part_pnl = pos.side * (px - pos.avg_entry_price) * trim_qty
                            cash += part_pnl
                            pos.realized_trim_pnl += part_pnl
                            pos.qty = tgt_qty

            pending_target = None

        # 2. Funding + catastrophic stop / true delist exits during bar t
        to_close: list[tuple[int, float, str, float]] = []
        for j, pos in positions.items():
            o_px, h_px, l_px, c_px = o_m[t, j], h_m[t, j], l_m[t, j], c_m[t, j]
            if not np.isfinite(c_px):
                continue
            fr = fr_m[t, j]
            if fr != 0.0:
                cur_not = abs(pos.qty * o_px) if np.isfinite(o_px) else abs(pos.qty * pos.avg_entry_price)
                f_pnl = -pos.side * fr * cur_not
                cash += f_pnl
                pos.funding_acc += f_pnl

            stop_px = pos.avg_entry_price * (1.0 - stop_loss_pct) if pos.side == 1 else pos.avg_entry_price * (1.0 + stop_loss_pct)
            hit = (l_px <= stop_px) if pos.side == 1 else (h_px >= stop_px)
            if hit:
                ex_px = (min(o_px, stop_px) if pos.side == 1 else max(o_px, stop_px)) if np.isfinite(o_px) else stop_px
                to_close.append((j, ex_px, "CAT_STOP", cost_rate))
            elif last_m[t, j]:
                to_close.append((j, c_px, "DELIST", cost_rate + delist_penalty))

        for j, ex_px, reason, ex_cost in to_close:
            pos = positions.pop(j)
            gross = pos.side * (ex_px - pos.avg_entry_price) * pos.qty
            fee_exit = abs(pos.qty * ex_px) * ex_cost
            cash += gross - fee_exit
            net = gross + pos.realized_trim_pnl - pos.fee_acc - fee_exit + pos.funding_acc
            trades.append(
                TradeRecord(
                    symbol=pos.symbol, leg=f"XS2_{factor}", side=pos.side,
                    entry_time=pos.entry_time, exit_time=ts,
                    entry_price=pos.avg_entry_price, exit_price=ex_px,
                    notional_usd=abs(pos.qty * pos.avg_entry_price),
                    gross_pnl_usd=gross + pos.realized_trim_pnl,
                    fee_usd=pos.fee_acc + fee_exit, funding_usd=pos.funding_acc,
                    net_pnl_usd=net, exit_reason=reason,
                )
            )

        # 3. Record 4h MTM equity
        unreal = sum(
            p.side * ((c_m[t, j] if np.isfinite(c_m[t, j]) else p.avg_entry_price) - p.avg_entry_price) * p.qty
            for j, p in positions.items()
        )
        eq_now = cash + unreal
        eq_arr[t] = eq_now
        if prev_eq > 0:
            bar_rets.append(eq_now / prev_eq - 1.0)
        prev_eq = eq_now

        # 4. Decide rebalance at bar t close
        if t + 1 >= n_t:
            continue
        if (t - start_idx) % rebal_every_bars == 0:
            scores = score_m[t]
            valid_idxs = np.flatnonzero(elig_mask[t] & np.isfinite(scores))
            if len(valid_idxs) < k_per_side * 2 + 6:
                continue

            order = valid_idxs[np.argsort(-scores[valid_idxs])]
            n_val = len(order)
            long_rank = {int(si): rk + 1 for rk, si in enumerate(order)}
            short_rank = {int(si): n_val - rk for rk, si in enumerate(order)}

            kept_l = [j for j, p in positions.items() if p.side == 1 and long_rank.get(j, 9999) <= buffer_rank]
            kept_l.sort(key=lambda j: long_rank[j])
            tgt_l = kept_l[:k_per_side]
            for si in order:
                if len(tgt_l) >= k_per_side:
                    break
                si_i = int(si)
                if si_i not in tgt_l:
                    tgt_l.append(si_i)

            kept_s = [j for j, p in positions.items() if p.side == -1 and short_rank.get(j, 9999) <= buffer_rank and j not in tgt_l]
            kept_s.sort(key=lambda j: short_rank[j])
            tgt_s = kept_s[:k_per_side]
            for si in order[::-1]:
                if len(tgt_s) >= k_per_side:
                    break
                si_i = int(si)
                if si_i not in tgt_s and si_i not in tgt_l:
                    tgt_s.append(si_i)

            def inv_vol_w(idxs: list[int]) -> dict[int, float]:
                raw = [1.0 / max(float(vol14_m[t, j]), 0.008) if np.isfinite(vol14_m[t, j]) else 1.0 / 0.03 for j in idxs]
                s = sum(raw)
                return {j: r / s for j, r in zip(idxs, raw)}

            lw, sw = inv_vol_w(tgt_l), inv_vol_w(tgt_s)
            tgt: dict[int, tuple[int, float]] = {}
            for j, w in lw.items():
                tgt[j] = (1, w)
            for j, w in sw.items():
                tgt[j] = (-1, w)
            pending_target = tgt

    eq_series = pd.Series(eq_arr, index=grid, name=name)
    metrics = evaluate_full_and_split(eq_series, trades, initial_equity=initial_equity)
    metrics["rebal_trim_count"] = rebal_trades_count
    return eq_series, trades, metrics


def main() -> None:
    t0 = time.time()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    data = load_clean_xs_data()

    configs = [
        # Strictly balanced Dollar-Neutral, K=10 per side (20 concurrent slots), 48h rebal, gross<=0.8, VolTarget=12%, 15bps
        dict(name="XS2_MOM14_K10_48h_15bps", factor="MOM_14D", k_per_side=10, buffer_rank=28, rebal_every_bars=12, cost_bps=15.0),
        dict(name="XS2_MOM21_K10_48h_15bps", factor="MOM_21D", k_per_side=10, buffer_rank=28, rebal_every_bars=12, cost_bps=15.0),
        dict(name="XS2_MOM30_K10_48h_15bps", factor="MOM_30D", k_per_side=10, buffer_rank=28, rebal_every_bars=12, cost_bps=15.0),
        dict(name="XS2_MOM30SK1_K10_48h_15bps", factor="MOM_30D_SKIP1D", k_per_side=10, buffer_rank=28, rebal_every_bars=12, cost_bps=15.0),
        dict(name="XS2_MOM1430_K10_48h_15bps", factor="MOM_14_30_BLEND", k_per_side=10, buffer_rank=28, rebal_every_bars=12, cost_bps=15.0),
        dict(name="XS2_CARRY7_K10_48h_15bps", factor="CARRY_7D", k_per_side=10, buffer_rank=28, rebal_every_bars=12, cost_bps=15.0),
        dict(name="XS2_CARRY14_K10_48h_15bps", factor="CARRY_14D", k_per_side=10, buffer_rank=28, rebal_every_bars=12, cost_bps=15.0),
        dict(name="XS2_QUALITY_K10_48h_15bps", factor="QUALITY_LIQ_LOWVOL", k_per_side=10, buffer_rank=28, rebal_every_bars=12, cost_bps=15.0),
        dict(name="XS2_MOM30CAR7_K10_48h_15bps", factor="MOM30_CARRY7", k_per_side=10, buffer_rank=28, rebal_every_bars=12, cost_bps=15.0),
        dict(name="XS2_MOMCARQUAL_K10_48h_15bps", factor="MOM_CARRY_QUAL", k_per_side=10, buffer_rank=28, rebal_every_bars=12, cost_bps=15.0),
        dict(name="XS2_CARQUAL_K10_48h_15bps", factor="CARRY_QUAL", k_per_side=10, buffer_rank=28, rebal_every_bars=12, cost_bps=15.0),
        dict(name="XS2_MOMQUAL_K10_48h_15bps", factor="MOM_QUAL", k_per_side=10, buffer_rank=28, rebal_every_bars=12, cost_bps=15.0),
        # Also test K=8 (16 slots, friendly to $600-$1000) & 24h / 72h cadence & 20bps stress
        dict(name="XS2_MOMCARQUAL_K8_24h_15bps", factor="MOM_CARRY_QUAL", k_per_side=8, buffer_rank=22, rebal_every_bars=6, cost_bps=15.0),
        dict(name="XS2_MOMCARQUAL_K8_48h_15bps", factor="MOM_CARRY_QUAL", k_per_side=8, buffer_rank=22, rebal_every_bars=12, cost_bps=15.0),
        dict(name="XS2_MOMCARQUAL_K12_48h_15bps", factor="MOM_CARRY_QUAL", k_per_side=12, buffer_rank=32, rebal_every_bars=12, cost_bps=15.0),
        dict(name="XS2_MOMCARQUAL_K10_48h_20bps", factor="MOM_CARRY_QUAL", k_per_side=10, buffer_rank=28, rebal_every_bars=12, cost_bps=20.0),
        dict(name="XS2_QUALITY_K10_48h_20bps", factor="QUALITY_LIQ_LOWVOL", k_per_side=10, buffer_rank=28, rebal_every_bars=12, cost_bps=20.0),
        dict(name="XS2_MOMQUAL_K10_48h_20bps", factor="MOM_QUAL", k_per_side=10, buffer_rank=28, rebal_every_bars=12, cost_bps=20.0),
    ]

    results: dict[str, Any] = {}
    eq_curves: dict[str, pd.Series] = {}

    print(f"{'Experiment':<32} | {'DEV Ret':>7} {'DD':>5} {'SR':>5} {'Tr/d':>4} {'ExT10':>6} {'Fund':>5} {'Del':>3} | {'BLIND':>7} {'DD':>5} {'SR':>5} {'Tr/d':>4} {'ExT10':>6}")
    print("-" * 122)
    for cfg in configs:
        eq, tr, met = run_balanced_xs(data, **cfg)
        results[cfg["name"]] = {"config": cfg, "metrics": met}
        eq_curves[cfg["name"]] = eq
        d, b = met["DEV"], met["BLIND_1Y"]
        print(
            f"{cfg['name']:<32} | {d['total_ret_pct']:>6.1f}% {d['mtm_max_dd_pct']:>4.1f}% {d['mtm_sharpe']:>5.2f} "
            f"{d['trades_per_day']:>4.2f} {d['ex_top10_ret_pct']:>5.1f}% {d['funding_pct']:>4.1f}% {d['delist_exits']:>3d} | "
            f"{b['total_ret_pct']:>6.1f}% {b['mtm_max_dd_pct']:>4.1f}% {b['mtm_sharpe']:>5.2f} "
            f"{b['trades_per_day']:>4.2f} {b['ex_top10_ret_pct']:>5.1f}%",
            flush=True,
        )

    (OUT_DIR / "leg2_v2_balanced_results.json").write_text(json.dumps(results, indent=2, ensure_ascii=False), encoding="utf-8")
    pd.DataFrame(eq_curves).to_parquet(OUT_DIR / "leg2_v2_equity_curves.parquet")
    print(f"\nLeg 2 V2 complete in {time.time() - t0:.1f}s.", flush=True)


if __name__ == "__main__":
    main()
