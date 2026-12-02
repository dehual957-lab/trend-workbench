"""
执行层上线前两项硬核离线补验脚本（run_prelive_gate_checks.py）：
1. OOS_4H 禁缓存全量复验（FT_USE_FEATURE_CACHE=0）：
   - 对首批预注册 8 币（FIL, XLM, INJ, SEI, TIA, ONDO, WLD, TAO）在原生计算模式下跑通 3 年纯 4h C1+P1（3 槽 & 2 槽）
   - 运行 freqtrade lookahead-analysis 验证 Adaptive3DRouterStrategy (UNIFORM_M2, C1+P1) 零前瞻
2. 5m 精细盘中路径核验（--timeframe-detail 5m）：
   - 下载 3 个代表币（ETH, SOL, 1000PEPE）近 6 个月（2026-06-01 ~ 2026-11-30）真实 5m K 线
   - 对比 1h vs 5m 精细路径在 1× (cap60%) 与 2× 逐仓下的收益、回撤、胜率与强平次数
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

LAB_ROOT = Path(__file__).resolve().parent.parent
USER_DATA = LAB_ROOT / "user_data"
EXP_DIR = USER_DATA / "experiments"
sys.path.insert(0, str(Path(__file__).resolve().parent))
import lab_runner as lr

OOS8_PAIRS = [
    "FIL/USDT:USDT",
    "XLM/USDT:USDT",
    "INJ/USDT:USDT",
    "SEI/USDT:USDT",
    "TIA/USDT:USDT",
    "ONDO/USDT:USDT",
    "WLD/USDT:USDT",
    "TAO/USDT:USDT",
]

DETAIL5M_PAIRS = [
    "ETH/USDT:USDT",
    "SOL/USDT:USDT",
    "1000PEPE/USDT:USDT",
]


def run_ft_backtest(
    name: str,
    strategy: str,
    pairs: list[str],
    max_open_trades: int,
    timerange: str,
    env_overrides: dict[str, str],
    timeframe_detail: str | None = None,
    fee_bps: float = 12.0,
    wallet: float = 600.0,
) -> dict[str, Any]:
    ft_exe = lr.resolve_freqtrade_exe()
    base_cfg = json.loads(lr.BASE_BINANCE_CFG.read_text(encoding="utf-8"))
    base_cfg["exchange"]["pair_whitelist"] = pairs
    base_cfg["max_open_trades"] = max_open_trades
    base_cfg["dry_run_wallet"] = wallet
    base_cfg["fee"] = fee_bps / 10000.0
    base_cfg["stake_amount"] = "unlimited"

    with tempfile.TemporaryDirectory(prefix=f"ft_gate_{name}_") as td:
        td_path = Path(td)
        cfg_path = td_path / "config.json"
        cfg_path.write_text(json.dumps(base_cfg, indent=2), encoding="utf-8")

        env = os.environ.copy()
        for k, v in env_overrides.items():
            env[k] = str(v)

        cmd = [
            ft_exe,
            "backtesting",
            "--config",
            str(cfg_path),
            "--userdir",
            str(USER_DATA),
            "--strategy-path",
            str(lr.STRAT_DIR),
            "--strategy",
            strategy,
            "--timeframe",
            "1h",
            "--timerange",
            timerange,
            "--export",
            "trades",
            "--backtest-directory",
            str(td_path),
        ]
        if timeframe_detail:
            cmd.extend(["--timeframe-detail", timeframe_detail])

        res = subprocess.run(cmd, env=env, capture_output=True, text=True)
        if res.returncode != 0:
            return {"name": name, "error": res.stderr[-1200:] or res.stdout[-1200:]}
        zips = sorted(td_path.glob("backtest-result-*.zip"))
        if not zips:
            return {"name": name, "error": "No backtest zip produced"}
        summary = lr.parse_freqtrade_backtest_zip(zips[-1], wallet, timerange)
        summary["name"] = name
        summary["timeframe_detail"] = timeframe_detail or "1h"
        summary["pairs_count"] = len(pairs)
        return summary


def download_5m_data() -> dict[str, Any]:
    ft_exe = lr.resolve_freqtrade_exe()
    base_cfg = json.loads(lr.BASE_BINANCE_CFG.read_text(encoding="utf-8"))
    base_cfg["exchange"]["pair_whitelist"] = DETAIL5M_PAIRS
    with tempfile.TemporaryDirectory(prefix="ft_dl5m_") as td:
        cfg_path = Path(td) / "config.json"
        cfg_path.write_text(json.dumps(base_cfg, indent=2), encoding="utf-8")
        cmd = [
            ft_exe,
            "download-data",
            "--config",
            str(cfg_path),
            "--userdir",
            str(USER_DATA),
            "--exchange",
            "binance",
            "--trading-mode",
            "futures",
            "-t",
            "5m",
            "--timerange",
            "20260525-20261201",
            "--pairs",
            *DETAIL5M_PAIRS,
        ]
        res = subprocess.run(cmd, capture_output=True, text=True)
        return {
            "returncode": res.returncode,
            "tail": (res.stdout + "\n" + res.stderr)[-800:],
        }


def run_oos_lookahead() -> dict[str, Any]:
    ft_exe = lr.resolve_freqtrade_exe()
    base_cfg = json.loads(lr.BASE_BINANCE_CFG.read_text(encoding="utf-8"))
    base_cfg["exchange"]["pair_whitelist"] = ["FIL/USDT:USDT", "INJ/USDT:USDT", "WLD/USDT:USDT"]
    with tempfile.TemporaryDirectory(prefix="ft_la_oos_") as td:
        cfg_path = Path(td) / "config.json"
        cfg_path.write_text(json.dumps(base_cfg, indent=2), encoding="utf-8")
        env = os.environ.copy()
        env["FT_USE_FEATURE_CACHE"] = "0"
        env["FT_ROUTER_MODE"] = "UNIFORM_M2"
        env["FT_SUB_STRATS"] = "C1,P1"
        env["FT_RISK_PCT"] = "0.01"
        env["FT_EQUITY_CAP_USD"] = "600"
        env["FT_LEVERAGE"] = "1.0"
        cmd = [
            ft_exe,
            "lookahead-analysis",
            "--config",
            str(cfg_path),
            "--userdir",
            str(USER_DATA),
            "--strategy-path",
            str(lr.STRAT_DIR),
            "--strategy",
            "Adaptive3DRouterStrategy",
            "--timeframe",
            "1h",
            "--timerange",
            "20250901-20260301",
            "--targeted-trade-amount",
            "10",
            "--minimum-trade-amount",
            "5",
        ]
        res = subprocess.run(cmd, env=env, capture_output=True, text=True)
        txt = res.stdout + "\n" + res.stderr
        has_no_bias = "no bias detected" in txt.lower() or "│       No │" in txt
        (EXP_DIR / "lookahead_oos_uniform_c1p1.txt").write_text(txt, encoding="utf-8")
        return {
            "returncode": res.returncode,
            "has_bias": not has_no_bias,
            "tail": txt[-1000:],
        }


def main() -> None:
    results: dict[str, Any] = {"generated_at": datetime.now(timezone.utc).isoformat()}

    print("[1/4] Running OOS_4H 8-coin cache-OFF (FT_USE_FEATURE_CACHE=0) backtest...")
    results["oos8_cache_off_2s_3y"] = run_ft_backtest(
        "OOS8_CACHE_OFF_2S",
        "Adaptive3DRouterStrategy",
        OOS8_PAIRS,
        max_open_trades=2,
        timerange="20231204-20261130",
        env_overrides={
            "FT_USE_FEATURE_CACHE": "0",
            "FT_ROUTER_MODE": "UNIFORM_M2",
            "FT_SUB_STRATS": "C1,P1",
            "FT_RISK_PCT": "0.005",
            "FT_EQUITY_CAP_USD": "600",
            "FT_LEVERAGE": "1.0",
            "FT_MAX_SAME_DIR": "2",
            "FT_MAX_SLOT_NOTIONAL_PCT": "0.20",
        },
    )
    results["oos8_cache_off_3s_1pct_3y"] = run_ft_backtest(
        "OOS8_CACHE_OFF_3S_1PCT",
        "Adaptive3DRouterStrategy",
        OOS8_PAIRS,
        max_open_trades=3,
        timerange="20231204-20261130",
        env_overrides={
            "FT_USE_FEATURE_CACHE": "0",
            "FT_ROUTER_MODE": "UNIFORM_M2",
            "FT_SUB_STRATS": "C1,P1",
            "FT_RISK_PCT": "0.01",
            "FT_EQUITY_CAP_USD": "600",
            "FT_LEVERAGE": "1.0",
            "FT_MAX_SAME_DIR": "2",
            "FT_MAX_SLOT_NOTIONAL_PCT": "0.30",
        },
    )
    print("  OOS8 2S (0.5%):", results["oos8_cache_off_2s_3y"].get("total_profit_pct"), "DD:", results["oos8_cache_off_2s_3y"].get("max_dd_pct"))
    print("  OOS8 3S (1.0%):", results["oos8_cache_off_3s_1pct_3y"].get("total_profit_pct"), "DD:", results["oos8_cache_off_3s_1pct_3y"].get("max_dd_pct"))

    print("[2/4] Running Adaptive3DRouterStrategy UNIFORM_M2 (C1+P1) lookahead-analysis...")
    results["oos_uniform_lookahead"] = run_oos_lookahead()
    print("  lookahead has_bias:", results["oos_uniform_lookahead"]["has_bias"])

    print("[3/4] Downloading 5m OHLCV for 3 representative coins (2026-06 ~ 2026-11)...")
    dl_info = download_5m_data()
    results["download_5m"] = dl_info
    print("  download_5m rc:", dl_info["returncode"])

    if dl_info["returncode"] == 0:
        print("[4/4] Comparing 1h vs --timeframe-detail 5m (1x cap60% & 2x cap60%)...")
        for lev, tag in [("1.0", "1X"), ("2.0", "2X")]:
            env_base = {
                "FT_USE_FEATURE_CACHE": "0",
                "FT_ROUTER_MODE": "ARCH_M2_CAUSAL",
                "FT_SUB_STRATS": "C1,P1,C4",
                "FT_RISK_PCT": "0.01",
                "FT_EQUITY_CAP_USD": "600",
                "FT_LEVERAGE": lev,
                "FT_MAX_SLOT_NOTIONAL_PCT": "0.60",
            }
            results[f"detail_cmp_{tag}_1h"] = run_ft_backtest(
                f"CMP_{tag}_1H",
                "Adaptive3DRouterStrategy",
                DETAIL5M_PAIRS,
                max_open_trades=3,
                timerange="20260601-20261130",
                env_overrides=env_base,
                timeframe_detail=None,
            )
            results[f"detail_cmp_{tag}_5m"] = run_ft_backtest(
                f"CMP_{tag}_5M",
                "Adaptive3DRouterStrategy",
                DETAIL5M_PAIRS,
                max_open_trades=3,
                timerange="20260601-20261130",
                env_overrides=env_base,
                timeframe_detail="5m",
            )
            print(
                f"  {tag}: 1h={results[f'detail_cmp_{tag}_1h'].get('total_profit_pct')}% "
                f"(dd={results[f'detail_cmp_{tag}_1h'].get('max_dd_pct')}%, liq={results[f'detail_cmp_{tag}_1h'].get('liquidations')}) "
                f"vs 5m={results[f'detail_cmp_{tag}_5m'].get('total_profit_pct')}% "
                f"(dd={results[f'detail_cmp_{tag}_5m'].get('max_dd_pct')}%, liq={results[f'detail_cmp_{tag}_5m'].get('liquidations')})"
            )

    out_path = EXP_DIR / "prelive_gate_cacheoff_5m_results.json"
    out_path.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    print("\n=== SAVED:", out_path, "===")


if __name__ == "__main__":
    main()
