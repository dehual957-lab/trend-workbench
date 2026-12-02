"""
红队 P0 加固后的零回调前视（严格 date + 1h <= current_time）全量核心基准复验脚本。

专门回答两大红队审计提出的关键考题：
1. 修复 `_get_row_at()` 1h 回调前视与 `custom_stake_amount` 精确读入信号止损距后，核心指标变化几何？
2. 解耦「1× → 2× 逐仓杠杆」vs「1× 下直接放宽单槽名义上限至 66%（`slot_cap=0.66`）」：
   到底多少收益来自放宽名义上限，多少来自真实杠杆？
3. 在严格零回调前视 + 波动率优先分型下，复验：
   - 3Y LIVE_16 (1x cap33 / 1x cap66 / 2x cap33 / 10x cap33)
   - 3Y OOS24 (24 新币 · Vol-First · 5 槽) & ALL48 (48 币 · Vol-First · 5 槽)
   - 5Y 3 大主流币（BTC/ETH/SOL）& 5Y 14 币幸存者样本（3 主流 + 11 新 OOS）
   - 3Y LIVE_16 宏观硬切换 & 逆势 MR（证实负结果在修复后依然成立）
   - Hyperliquid 原生 11 币 5.5 月（完全隔离 Binance aux_metrics + 1h×8 资金费率归一化）

产出：user_data/experiments/clean_post_p0_benchmark.json
"""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lab_runner import load_universe_cohorts, run_freqtrade_experiment

USER_DATA = Path(__file__).resolve().parent.parent / "user_data"


def compact(r: dict) -> dict:
    return {k: v for k, v in r.items() if k not in ("daily_returns", "daily_dates", "equity_curve", "raw_trades_summary")}


def main() -> None:
    cohorts = load_universe_cohorts()
    live16 = cohorts["LIVE_16"]
    oos24 = cohorts["NEW_OOS_24"]
    all48 = cohorts["ALL_48"]
    full5y_3 = [p for p in cohorts["FULL5Y_ALL"] if p in cohorts["EXISTING_24"]]
    full5y_14 = cohorts["FULL5Y_ALL"]
    hl_pairs = [
        "BTC/USDC:USDC", "ETH/USDC:USDC", "SOL/USDC:USDC", "XRP/USDC:USDC",
        "DOGE/USDC:USDC", "AVAX/USDC:USDC", "SUI/USDC:USDC", "ARB/USDC:USDC",
        "BNB/USDC:USDC", "INJ/USDC:USDC", "WIF/USDC:USDC",
    ]

    print(f"[Post-P0 Clean Benchmark] 5Y existing={len(full5y_3)} coins, 5Y all={len(full5y_14)} coins, OOS24={len(oos24)} coins, ALL48={len(all48)} coins")

    specs = [
        # 1. Core 3Y Live16 & Slot-Cap vs Leverage Decoupling (Claude P1-7!)
        ("CLEAN_3Y_LIVE16_1X_CAP33", "Adaptive3DRouterStrategy", live16, "20231204-20261130", 600.0, 3, 0.0012, "binance",
         {"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "ARCH_M2_CAUSAL", "FT_SUB_STRATS": "C1,P1,C4", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600", "FT_LEVERAGE": "1.0", "FT_MAX_SLOT_NOTIONAL_PCT": "0.33"}),
        ("CLEAN_3Y_LIVE16_1X_CAP66", "Adaptive3DRouterStrategy", live16, "20231204-20261130", 600.0, 3, 0.0012, "binance",
         {"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "ARCH_M2_CAUSAL", "FT_SUB_STRATS": "C1,P1,C4", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600", "FT_LEVERAGE": "1.0", "FT_MAX_SLOT_NOTIONAL_PCT": "0.66"}),
        ("CLEAN_3Y_LIVE16_2X_CAP33", "Adaptive3DRouterStrategy", live16, "20231204-20261130", 600.0, 3, 0.0012, "binance",
         {"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "ARCH_M2_CAUSAL", "FT_SUB_STRATS": "C1,P1,C4", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600", "FT_LEVERAGE": "2.0", "FT_MAX_SLOT_NOTIONAL_PCT": "0.33"}),
        ("CLEAN_3Y_LIVE16_10X_CAP33", "Adaptive3DRouterStrategy", live16, "20231204-20261130", 600.0, 3, 0.0012, "binance",
         {"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "ARCH_M2_CAUSAL", "FT_SUB_STRATS": "C1,P1,C4", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600", "FT_LEVERAGE": "10.0", "FT_MAX_SLOT_NOTIONAL_PCT": "0.33"}),
        # 2. Pure-4h C1+P1 control (Claude Top-5 recommendation #3!)
        ("CLEAN_3Y_LIVE16_C1P1_ONLY", "Adaptive3DRouterStrategy", live16, "20231204-20261130", 600.0, 3, 0.0012, "binance",
         {"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "ARCH_M2_CAUSAL", "FT_SUB_STRATS": "C1,P1", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600", "FT_LEVERAGE": "1.0", "FT_MAX_SLOT_NOTIONAL_PCT": "0.33"}),
        # 3. Vol-First OOS24 & ALL48 (5 slots) + Pure 4h C1+P1 on OOS24
        ("CLEAN_3Y_OOS24_VOLFIRST_5S", "Adaptive3DRouterStrategy", oos24, "20231204-20261130", 600.0, 5, 0.0012, "binance",
         {"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "ARCH_M2_CAUSAL", "FT_SUB_STRATS": "C1,P1,C4", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600", "FT_LEVERAGE": "1.0", "FT_MAX_SAME_DIR": "3", "FT_MAX_SLOT_NOTIONAL_PCT": "0.20"}),
        ("CLEAN_3Y_OOS24_C1P1_5S", "Adaptive3DRouterStrategy", oos24, "20231204-20261130", 600.0, 5, 0.0012, "binance",
         {"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "UNIFORM_M2", "FT_SUB_STRATS": "C1,P1", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600", "FT_LEVERAGE": "1.0", "FT_MAX_SAME_DIR": "3", "FT_MAX_SLOT_NOTIONAL_PCT": "0.20"}),
        ("CLEAN_3Y_ALL48_VOLFIRST_5S", "Adaptive3DRouterStrategy", all48, "20231204-20261130", 600.0, 5, 0.0012, "binance",
         {"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "ARCH_M2_CAUSAL", "FT_SUB_STRATS": "C1,P1,C4", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600", "FT_LEVERAGE": "1.0", "FT_MAX_SAME_DIR": "3", "FT_MAX_SLOT_NOTIONAL_PCT": "0.20"}),
        # 4. 5Y 3-Majors & 14-Survivors (exact coin counts!)
        ("CLEAN_5Y_3MAJORS_M2", "Adaptive3DRouterStrategy", full5y_3, "20220201-20261130", 600.0, 3, 0.0012, "binance",
         {"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "ARCH_M2_CAUSAL", "FT_SUB_STRATS": "C1,P1,C4", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600", "FT_LEVERAGE": "1.0"}),
        ("CLEAN_5Y_14SURV_M2_5S", "Adaptive3DRouterStrategy", full5y_14, "20220201-20261130", 600.0, 5, 0.0012, "binance",
         {"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "ARCH_M2_CAUSAL", "FT_SUB_STRATS": "C1,P1,C4", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600", "FT_LEVERAGE": "1.0", "FT_MAX_SAME_DIR": "3", "FT_MAX_SLOT_NOTIONAL_PCT": "0.20"}),
        # 5. Confirm negative results (Hard Switch & MR) post-P0
        ("CLEAN_3Y_LIVE16_HARD_SW", "Adaptive3DRouterStrategy", live16, "20231204-20261130", 600.0, 3, 0.0012, "binance",
         {"FT_USE_FEATURE_CACHE": "1", "FT_ROUTER_MODE": "REGIME_HARD_SWITCH", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600", "FT_LEVERAGE": "1.0"}),
        # 6. Clean Hyperliquid Native (isolated aux_metrics + 1h*8 funding!)
        ("CLEAN_HL_NATIVE_6M", "ChanM2TripleStrategy", hl_pairs, "20260615-20261130", 600.0, 3, 0.00045, "hyperliquid",
         {"FT_ROUTING_MODE": "CAUSAL_180D", "FT_RISK_PCT": "0.01", "FT_EQUITY_CAP_USD": "600", "FT_LEVERAGE": "1.0"}),
    ]

    out = {}
    for name, strat, pairs, tr, w, slots, fee, exch, env in specs:
        r = run_freqtrade_experiment(name, strat, pairs, timerange=tr, wallet=w, max_open_trades=slots, fee=fee, exchange=exch, env_overrides=env)
        c = compact(r)
        out[name] = c
        print(
            f"  {name:28s} | P={len(pairs):2d} | Ret={c['total_profit_pct']:+7.2f}% | DD={c['max_dd_pct']:5.2f}% | "
            f"SR={c['sharpe_ann']:5.2f} | PF={c['profit_factor']:4.2f} | N={c['trades']:4d} | WR={c['win_rate_pct']:4.1f}% | "
            f"Liq={c['liquidations']} | Top10={c['top10_share_pct']:5.1f}%"
        )

    out_path = USER_DATA / "experiments" / "clean_post_p0_benchmark.json"
    out_path.write_text(json.dumps({"generated_at": datetime.now(timezone.utc).isoformat(), "results": out}, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\n[Post-P0 Clean Benchmark] Saved -> {out_path}")


if __name__ == "__main__":
    main()
