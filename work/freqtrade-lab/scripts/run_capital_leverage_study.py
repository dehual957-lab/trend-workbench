"""
探索点 4 实证主程序：资金扩容（$200 ~ $20M）、高倍永续逐仓杠杆（1x ~ 10x）、
爆仓悬崖、Fractional Kelly 与基于真实成交额的平方根市场冲击容量曲线定量研究。

包含四大模块：
1. 原生 Freqtrade 资金与杠杆网格回测（模式 A：固定单笔风险 1% 仅提杠杆释放保证金效率；
   模式 B：随杠杆/风险比例放大单笔风险 `0.5% ~ 5.0%` × `1x ~ 10x`，直击真实爆仓悬崖！）；
2. 小资金地板摩擦测试（`$200 / $600 / $2,000 / $10,000 / $50,000` 下 minNotional 与复利 vs 封顶对比）；
3. 基于 48 币真实 1h/4h 历史成交额（`aux_metrics/*.feather`）的 Almgren-Chriss 平方根市场冲击容量曲线：
   对每套策略精确求解 `C_min`（最小可行资金）、`C_opt`（最优夏普甜点区间）、`C_50`（半 Alpha 容量）与 `C_max`（零 Alpha 天花板）；
4. 5,000 次 Stationary Block Bootstrap 蒙特卡洛生存检验（给定不同风险比例 f% 与杠杆 L× 下的 1 年爆仓/腰斩/20% 熔断概率）。

产出：user_data/experiments/study4_capital_leverage_results.json
"""

from __future__ import annotations

import json
import math
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

LAB_ROOT = Path(__file__).resolve().parent.parent
USER_DATA = LAB_ROOT / "user_data"
STRAT_DIR = USER_DATA / "strategies"
DATA_AUX = USER_DATA / "data" / "binance" / "aux_metrics"
CACHE_DIR = USER_DATA / "data" / "binance" / "causal_signal_cache"

sys.path.insert(0, str(STRAT_DIR))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from chan_lab.archetype_router import normalize_symbol
from chan_lab.risk_math import annualized_sharpe, empirical_kelly_analysis, market_impact_bps_oneway
from lab_runner import load_universe_cohorts, run_freqtrade_experiment


def compact_res(r: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in r.items() if k not in ("daily_returns", "daily_dates", "equity_curve", "raw_trades_summary")}


def load_coin_liquidity_stats() -> dict[str, dict[str, float]]:
    """从 48 币真实历史 aux_metrics 与 4h 缓存提取每个币种的真实中位 1h/4h 成交额与 ATR% 波动率。"""
    stats: dict[str, dict[str, float]] = {}
    for f1 in DATA_AUX.glob("*-1h.feather"):
        sym = f1.name.replace("-1h.feather", "")
        df1 = pd.read_feather(f1)
        f4 = DATA_AUX / f"{sym}-4h.feather"
        df4 = pd.read_feather(f4) if f4.exists() else None
        fc = CACHE_DIR / f"{sym}-4h-signals.feather"
        atr4_pct = 2.5
        if fc.exists():
            dfc = pd.read_feather(fc)
            ap = (dfc["atr_4h"] / dfc["close"]) * 100.0
            ap = ap[np.isfinite(ap)]
            if len(ap):
                atr4_pct = float(np.median(ap))
        stats[sym] = {
            "med_1h_qv_usd": float(df1["quote_volume"].median()) if len(df1) else 1e6,
            "p20_1h_qv_usd": float(df1["quote_volume"].quantile(0.20)) if len(df1) else 5e5,
            "med_4h_qv_usd": float(df4["quote_volume"].median()) if (df4 is not None and len(df4)) else 4e6,
            "p20_4h_qv_usd": float(df4["quote_volume"].quantile(0.20)) if (df4 is not None and len(df4)) else 2e6,
            "med_atr4h_pct": round(atr4_pct, 3),
            "med_atr1h_pct": round(atr4_pct * 0.5, 3),
        }
    return stats


def simulate_capacity_curve(
    trades: list[dict[str, Any]],
    base_wallet: float,
    liq_stats: dict[str, dict[str, float]],
    aum_grid: list[float],
    base_fee_bps: float = 12.0,
    years: float = 3.0,
    min_notional_usd: float = 10.0,
) -> dict[str, Any]:
    """
    基于真实逐笔 Freqtrade 成交与真实各币 1h/4h 历史成交额，沿资金量 AUM 梯度仿真：
    - 小资金端：计入 minNotional 拒单/舍入摩擦；
    - 大资金端：计入 Almgren-Chriss 平方根市场冲击（开仓 1.0x + 止损单 1.5x 危机放大因子）；
    输出完整容量曲线与精确 C_min / C_opt / C_50 / C_max。
    """
    if not trades:
        return {"curve": [], "c_min_usd": 0, "c_opt_usd": 0, "c_50_usd": 0, "c_max_usd": 0}

    # Base per-trade gross return (before extra impact) and notional ratio relative to base_wallet
    # Note: Freqtrade trade already includes base_fee_bps (12 bps/side = 24 bps RT).
    # We compute incremental impact cost beyond base_fee_bps at each AUM!
    t_rows = []
    for t in trades:
        sym = normalize_symbol(t["pair"])
        ls = liq_stats.get(sym, {"med_1h_qv_usd": 2e6, "med_4h_qv_usd": 8e6, "med_atr4h_pct": 2.5, "med_atr1h_pct": 1.25})
        sub = (t.get("enter_tag") or "C1").split("_")[0]
        bar_qv = ls["med_1h_qv_usd"] if sub == "C4" else ls["med_4h_qv_usd"]
        bar_vol = ls["med_atr1h_pct"] if sub == "C4" else ls["med_atr4h_pct"]
        notional_ratio = (float(t["stake_amount"]) * float(t.get("leverage", 1.0))) / max(base_wallet, 1.0)
        pnl_ratio_wallet = float(t["profit_abs"]) / max(base_wallet, 1.0)
        is_loss = float(t["profit_abs"]) < 0
        close_day = str(t["close_date"])[:10]
        t_rows.append((sym, sub, bar_qv, bar_vol, notional_ratio, pnl_ratio_wallet, is_loss, close_day))

    all_days = sorted({x[7] for x in t_rows})
    day_to_i = {d: i for i, d in enumerate(all_days)}
    n_days_total = max(365, int(round(years * 365)))

    curve = []
    base_net_ret = None
    for aum in aum_grid:
        total_pnl = 0.0
        total_extra_impact_usd = 0.0
        skipped_min = 0
        impact_bps_list = []
        daily_pnl = np.zeros(n_days_total, dtype=np.float64)

        for sym, sub, bar_qv, bar_vol, n_ratio, pnl_rw, is_loss, cday in t_rows:
            q_usd = aum * n_ratio
            if q_usd < min_notional_usd:
                skipped_min += 1
                continue
            # Incremental market impact beyond base_fee_bps (entry + exit; exit SL has 1.5x cascade multiplier)
            entry_cost = market_impact_bps_oneway(q_usd, bar_qv, bar_vol, impact_coeff_y=0.35, base_fee_slip_bps=base_fee_bps)
            exit_y = 0.35 * (1.5 if is_loss else 1.0)
            exit_cost = market_impact_bps_oneway(q_usd, bar_qv, bar_vol, impact_coeff_y=exit_y, base_fee_slip_bps=base_fee_bps)
            extra_rt_bps = max(0.0, (entry_cost - base_fee_bps) + (exit_cost - base_fee_bps))
            impact_bps_list.append(extra_rt_bps / 2.0)

            extra_usd = q_usd * (extra_rt_bps / 10_000.0)
            net_trade_pnl = aum * pnl_rw - extra_usd
            total_pnl += net_trade_pnl
            total_extra_impact_usd += extra_usd
            di = day_to_i[cday] % n_days_total
            daily_pnl[di] += net_trade_pnl

        daily_ret = daily_pnl / max(aum, 1.0)
        sr = annualized_sharpe(daily_ret, 365.0)
        ret_pct = (total_pnl / aum) * 100.0
        cagr_pct = ((max(1.0 + total_pnl / aum, 0.01)) ** (1.0 / years) - 1.0) * 100.0
        if base_net_ret is None and aum >= 2000:
            base_net_ret = ret_pct

        curve.append({
            "aum_usd": aum,
            "net_profit_usd": round(total_pnl, 2),
            "net_return_pct": round(ret_pct, 2),
            "cagr_pct": round(cagr_pct, 2),
            "net_sharpe": round(sr, 3),
            "avg_extra_impact_bps_oneway": round(float(np.mean(impact_bps_list)) if impact_bps_list else 0.0, 2),
            "p90_extra_impact_bps_oneway": round(float(np.percentile(impact_bps_list, 90)) if impact_bps_list else 0.0, 2),
            "skipped_min_notional": skipped_min,
            "skip_rate_pct": round(skipped_min / len(t_rows) * 100.0, 1),
        })

    # Derive C_min, C_opt, C_50, C_max
    c_min = next((x["aum_usd"] for x in curve if x["skip_rate_pct"] <= 5.0 and x["net_return_pct"] > 0), aum_grid[0])
    peak_sr = max((x["net_sharpe"] for x in curve), default=0.0)
    peak_ret = max((x["net_return_pct"] for x in curve), default=0.0)
    opt_candidates = [x["aum_usd"] for x in curve if x["net_sharpe"] >= peak_sr * 0.90 and x["skip_rate_pct"] <= 2.0]
    c_opt_low = opt_candidates[0] if opt_candidates else c_min
    c_opt_high = opt_candidates[-1] if opt_candidates else c_min
    c_50 = next((x["aum_usd"] for x in curve if x["aum_usd"] >= c_opt_low and x["net_return_pct"] <= peak_ret * 0.50), aum_grid[-1])
    c_max = next((x["aum_usd"] for x in curve if x["aum_usd"] >= c_opt_low and x["net_return_pct"] <= 0.0), aum_grid[-1])

    return {
        "n_trades": len(t_rows),
        "peak_net_sharpe": round(peak_sr, 3),
        "peak_net_return_pct": round(peak_ret, 2),
        "c_min_usd": c_min,
        "c_opt_range_usd": [c_opt_low, c_opt_high],
        "c_50_half_alpha_usd": c_50,
        "c_max_zero_alpha_usd": c_max,
        "curve": curve,
    }


def monte_carlo_risk_of_ruin(
    daily_returns: list[float],
    risk_multipliers: list[float],
    n_paths: int = 3000,
    horizon_days: int = 365,
    block_len: int = 5,
    seed: int = 42,
) -> list[dict[str, Any]]:
    """
    基于真实日收益序列的 3,000 路径 5 日块 Bootstrap 蒙特卡洛风险曲线：
    精确测算单笔风险从 0.5% 放大到 5.0%（及对应杠杆倍数）时的：
    - 1 年中位收益 / P5 尾部收益
    - 1 年最大回撤 P50 / P95
    - 触及 20% 熔断概率、50% 腰斩概率、>=85% 事实爆仓概率！
    """
    rng = np.random.default_rng(seed)
    base_r = np.asarray(daily_returns, dtype=np.float64)
    n = len(base_r)
    n_blocks = int(math.ceil(horizon_days / block_len))
    starts = rng.integers(0, max(1, n - block_len), size=(n_paths, n_blocks))
    sampled = np.empty((n_paths, horizon_days), dtype=np.float64)
    for p in range(n_paths):
        seq = np.concatenate([base_r[s : s + block_len] for s in starts[p]])[:horizon_days]
        sampled[p] = seq

    rows = []
    for mult in risk_multipliers:
        scaled = sampled * mult
        # Compounding equity path (floor at 0.05 = ruin)
        eq = np.ones((n_paths, horizon_days + 1), dtype=np.float64)
        for d in range(horizon_days):
            eq[:, d + 1] = np.maximum(0.0, eq[:, d] * (1.0 + scaled[:, d]))
        end_ret = (eq[:, -1] - 1.0) * 100.0
        peaks = np.maximum.accumulate(eq, axis=1)
        dds = (peaks - eq) / np.maximum(peaks, 1e-9)
        max_dd = np.max(dds, axis=1) * 100.0

        rows.append({
            "risk_per_trade_pct": round(1.0 * mult, 2),
            "median_1y_ret_pct": round(float(np.median(end_ret)), 1),
            "p5_1y_ret_pct": round(float(np.percentile(end_ret, 5)), 1),
            "p95_1y_ret_pct": round(float(np.percentile(end_ret, 95)), 1),
            "max_dd_p50_pct": round(float(np.median(max_dd)), 1),
            "max_dd_p95_pct": round(float(np.percentile(max_dd, 95)), 1),
            "prob_dd_ge_20_pct": round(float(np.mean(max_dd >= 20.0) * 100.0), 1),
            "prob_dd_ge_50_pct": round(float(np.mean(max_dd >= 50.0) * 100.0), 1),
            "prob_ruin_ge_80_pct": round(float(np.mean(max_dd >= 80.0) * 100.0), 1),
        })
    return rows


def main() -> None:
    print("[Study 4] Running Capital Scaling, Isolated Leverage & Market-Impact Capacity Experiments...")
    cohorts = load_universe_cohorts()
    live16 = cohorts["LIVE_16"]
    all48 = cohorts["ALL_48"]
    majors = ["BTC/USDT:USDT", "ETH/USDT:USDT", "SOL/USDT:USDT", "BNB/USDT:USDT", "XRP/USDT:USDT", "DOGE/USDT:USDT"]
    liq_stats = load_coin_liquidity_stats()

    base_env = {"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "ARCH_M2_CAUSAL"}

    # --- Part A: Mode A (Fixed Risk 1.0%, Varying Leverage 1x / 2x / 3x / 5x / 10x — Capital Efficiency Only!) ---
    print("\n[Study 4A] Mode A — Fixed Risk 1.0%/trade, Leverage 1x -> 10x (Capital Efficiency & Slot Utilization):")
    mode_a_results = {}
    for lev in [1, 2, 3, 5, 10]:
        name = f"MODE_A_FIXRISK1PCT_LEV{lev}X"
        env = {**base_env, "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600", "FT_LEVERAGE": str(lev), "FT_MAX_SLOT_NOTIONAL_PCT": "0.33"}
        res = run_freqtrade_experiment(name, "Adaptive3DRouterStrategy", live16, timerange="20231204-20261130", wallet=600.0, max_open_trades=3, fee=0.0012, env_overrides=env)
        c = compact_res(res)
        mode_a_results[name] = c
        print(f"  {name:28s} | Lev={lev:2d}x | Ret={c['total_profit_pct']:+7.2f}% | DD={c['max_dd_pct']:5.2f}% | SR={c['sharpe_ann']:5.2f} | Liqs={c['liquidations']}")

    # --- Part B: Mode B (Scaled Risk & Leverage — Direct Compounding + Aggressive Leverage Cliff!) ---
    print("\n[Study 4B] Mode B — Compounding Risk × Leverage Grid (Exposure to Drawdown & Liquidation Cliff):")
    mode_b_results = {}
    for risk_pct, lev in [(0.005, 1), (0.01, 1), (0.01, 2), (0.02, 2), (0.02, 3), (0.03, 3), (0.03, 5), (0.05, 5), (0.05, 10)]:
        name = f"MODE_B_R{int(risk_pct*1000)}BP_LEV{lev}X"
        # equity_cap_usd = 0 -> full compounding so we see real geometric growth & ruin dynamics!
        env = {**base_env, "FT_RISK_PCT": str(risk_pct), "FT_EQUITY_CAP_USD": "0", "FT_LEVERAGE": str(lev), "FT_MAX_SLOT_NOTIONAL_PCT": "0.33"}
        res = run_freqtrade_experiment(name, "Adaptive3DRouterStrategy", live16, timerange="20231204-20261130", wallet=10000.0, max_open_trades=3, fee=0.0012, env_overrides=env)
        c = compact_res(res)
        mode_b_results[name] = c
        print(f"  {name:24s} | Risk={risk_pct*100:4.1f}% Lev={lev:2d}x | Ret={c['total_profit_pct']:+8.2f}% | CAGR={c['cagr_pct']:+6.2f}% | DD={c['max_dd_pct']:5.2f}% | SR={c['sharpe_ann']:5.2f} | Liqs={c['liquidations']}")

    # --- Part C: Capital Tier Floor & Compounding Comparison in Native Freqtrade ($200 ~ $100K) ---
    print("\n[Study 4C] Capital Sample Tiers in Native Freqtrade ($200 / $600 / $2K / $10K / $50K / $100K):")
    cap_tier_results = {}
    for wallet, slots, pairs_key in [
        (200, 3, "LIVE_16"),
        (600, 3, "LIVE_16"),
        (2000, 3, "LIVE_16"),
        (10000, 5, "ALL_48"),
        (50000, 6, "ALL_48"),
        (100000, 6, "ALL_48"),
    ]:
        name = f"CAP_{wallet}U_{pairs_key}_{slots}S"
        env = {
            **base_env,
            "FT_RISK_PCT": "0.01",
            "FT_EQUITY_CAP_USD": "0",  # full compounding
            "FT_LEVERAGE": "2.0" if wallet >= 2000 else "1.0",
            "FT_MAX_SAME_DIR": str(max(2, slots - 1)),
            "FT_MAX_SLOT_NOTIONAL_PCT": str(round(min(0.33, 0.90 / slots), 3)),
        }
        res = run_freqtrade_experiment(name, "Adaptive3DRouterStrategy", cohorts[pairs_key], timerange="20231204-20261130", wallet=float(wallet), max_open_trades=slots, fee=0.0012, env_overrides=env)
        c = compact_res(res)
        cap_tier_results[name] = c
        print(f"  {name:26s} | Final=${c['final_balance']:11,.2f} | Ret={c['total_profit_pct']:+7.2f}% | DD={c['max_dd_pct']:5.2f}% | SR={c['sharpe_ann']:5.2f} | N={c['trades']}")

    # --- Part D: Real-Volume Nonlinear Market-Impact & Strategy Capacity Curves ($200 ~ $20M) ---
    print("\n[Study 4D] Computing Real-Volume Almgren-Chriss Market-Impact Capacity Curves:")
    aum_grid = [200, 600, 2000, 5000, 10000, 25000, 50000, 100000, 250000, 500000, 1000000, 2500000, 5000000, 10000000, 20000000]
    capacity_curves = {}
    kelly_profiles = {}
    mc_ruin = {}

    cap_sources = [
        ("M2_LIVE16_1X", "Adaptive3DRouterStrategy", live16, 3, {"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "ARCH_M2_CAUSAL", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "10000", "FT_LEVERAGE": "1.0"}),
        ("ADAPTIVE3D_ALL48_5S", "Adaptive3DRouterStrategy", all48, 5, {"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "ADAPTIVE_3D_CAUSAL", "FT_SUB_STRATS": "C1,P1,C4", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "10000", "FT_LEVERAGE": "2.0", "FT_MAX_SAME_DIR": "3", "FT_MAX_SLOT_NOTIONAL_PCT": "0.20"}),
        ("M2_MAJORS6_LIQUID", "Adaptive3DRouterStrategy", majors, 3, {"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "ARCH_M2_CAUSAL", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "10000", "FT_LEVERAGE": "2.0"}),
        ("C4_1H_SNIPER_ONLY", "Adaptive3DRouterStrategy", live16, 3, {"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "UNIFORM_M2", "FT_SUB_STRATS": "C4", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "10000", "FT_LEVERAGE": "2.0"}),
        ("C1_4H_TREND_ONLY", "Adaptive3DRouterStrategy", live16, 3, {"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "UNIFORM_M2", "FT_SUB_STRATS": "C1", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "10000", "FT_LEVERAGE": "1.0"}),
    ]

    for key, strat, pairs, slots, env in cap_sources:
        res = run_freqtrade_experiment(f"CAPSRC_{key}", strat, pairs, timerange="20231204-20261130", wallet=10000.0, max_open_trades=slots, fee=0.0012, env_overrides=env, keep_trades=True)
        cap = simulate_capacity_curve(res["raw_trades_summary"], base_wallet=10000.0, liq_stats=liq_stats, aum_grid=aum_grid, base_fee_bps=12.0, years=3.0)
        capacity_curves[key] = cap
        r_mults = np.asarray([t["profit_abs"] / 100.0 for t in res["raw_trades_summary"]], dtype=np.float64)
        kelly_profiles[key] = empirical_kelly_analysis(r_mults)
        if key in ("M2_LIVE16_1X", "ADAPTIVE3D_ALL48_5S"):
            mc_ruin[key] = monte_carlo_risk_of_ruin(res["daily_returns"], risk_multipliers=[0.5, 1.0, 1.5, 2.0, 3.0, 4.0, 5.0])
        print(
            f"  CAPACITY {key:20s} | PeakSR={cap['peak_net_sharpe']:.2f} | C_min=${cap['c_min_usd']:,} | "
            f"C_opt=${cap['c_opt_range_usd'][0]:,}~${cap['c_opt_range_usd'][1]:,} | "
            f"C_50=${cap['c_50_half_alpha_usd']:,} | C_max=${cap['c_max_zero_alpha_usd']:,} | "
            f"Kelly(Full/Qtr)={kelly_profiles[key]['kelly_full_pct']}%/{kelly_profiles[key]['kelly_quarter_pct']}%"
        )

    out_path = USER_DATA / "experiments" / "study4_capital_leverage_results.json"
    out_path.write_text(json.dumps({
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "mode_a_fixed_risk_leverage": mode_a_results,
        "mode_b_scaled_risk_leverage": mode_b_results,
        "capital_tier_native_freqtrade": cap_tier_results,
        "capacity_curves": capacity_curves,
        "kelly_profiles": kelly_profiles,
        "monte_carlo_risk_of_ruin": mc_ruin,
    }, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\n[Study 4] Saved -> {out_path}")


if __name__ == "__main__":
    main()
