"""
Hyperliquid 原生永续合约近期快照（~5000根 1h / 4h K线 + 真实 1h 资金费率）拉取与 Freqtrade Feather 转换工具。

背景：Hyperliquid 官方 API 对历史 candleSnapshot 存在 5,000 根上限，Freqtrade 因此禁用原生
`download-data --exchange hyperliquid`。本脚本直接调用 Hyperliquid 公共 `/info` API 拉取
最近 ~200 天 1h 与 ~800 天 4h 真实永续 K 线与 1h 资金费率，写入 `user_data/data/hyperliquid/futures/`，
用于：
1. 在 Freqtrade 中直接跑通 `--config config_hyperliquid_backtest.json` 真实 Hyperliquid 回测；
2. 对比 Binance vs Hyperliquid 的资金费率差异与价格基差；
3. 配合 `config_hyperliquid_dryrun.json` 无缝启动实时行情 Dry-Run。
"""

from __future__ import annotations

import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pandas as pd
import requests

LAB_ROOT = Path(__file__).resolve().parent.parent
DATA_HL_FUT = LAB_ROOT / "user_data" / "data" / "hyperliquid" / "futures"
HL_INFO_URL = "https://api.hyperliquid.xyz/info"

HL_COINS = ["BTC", "ETH", "SOL", "XRP", "DOGE", "AVAX", "SUI", "ARB", "BNB", "INJ", "WIF"]


def get_proxies() -> dict[str, str]:
    hp = os.environ.get("HTTP_PROXY") or os.environ.get("http_proxy") or "http://127.0.0.1:7890"
    hsp = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy") or hp
    return {"http": hp, "https": hsp}


def _post_retry(sess: requests.Session, payload: dict[str, Any]) -> Any:
    for attempt in range(6):
        r = sess.post(HL_INFO_URL, json=payload, timeout=25)
        if r.status_code == 429:
            time.sleep(2.5 * (attempt + 1))
            continue
        r.raise_for_status()
        return r.json()
    r.raise_for_status()
    return []


def fetch_hl_candles(sess: requests.Session, coin: str, interval: str, days: int) -> pd.DataFrame:
    end_ms = int(time.time() * 1000)
    start_ms = end_ms - days * 86_400_000
    payload = {
        "type": "candleSnapshot",
        "req": {"coin": coin, "interval": interval, "startTime": start_ms, "endTime": end_ms},
    }
    data = _post_retry(sess, payload)
    if not data:
        return pd.DataFrame(columns=["date", "open", "high", "low", "close", "volume"])
    rows = [
        {
            "date": pd.to_datetime(int(x["t"]), unit="ms", utc=True),
            "open": float(x["o"]),
            "high": float(x["h"]),
            "low": float(x["l"]),
            "close": float(x["c"]),
            "volume": float(x["v"]),
        }
        for x in data
    ]
    return pd.DataFrame(rows).sort_values("date").drop_duplicates("date").reset_index(drop=True)


def fetch_hl_funding(sess: requests.Session, coin: str, days: int) -> pd.DataFrame:
    end_ms = int(time.time() * 1000)
    cur = end_ms - days * 86_400_000
    all_rows: list[dict[str, Any]] = []
    while cur < end_ms:
        payload = {"type": "fundingHistory", "coin": coin, "startTime": cur, "endTime": end_ms}
        batch = _post_retry(sess, payload)
        if not batch:
            break
        all_rows.extend(batch)
        last_ts = int(batch[-1]["time"])
        if len(batch) < 500 or last_ts + 1 <= cur:
            break
        cur = last_ts + 1
        time.sleep(0.45)
    if not all_rows:
        return pd.DataFrame(columns=["date", "open", "high", "low", "close", "volume"])
    df = pd.DataFrame([
        {
            "date": pd.to_datetime(int(x["time"]), unit="ms", utc=True).floor("h"),
            "open": float(x["fundingRate"]),
            "high": 0.0,
            "low": 0.0,
            "close": 0.0,
            "volume": 0.0,
        }
        for x in all_rows
    ])
    return df.sort_values("date").drop_duplicates("date").reset_index(drop=True)


def main() -> None:
    DATA_HL_FUT.mkdir(parents=True, exist_ok=True)
    sess = requests.Session()
    sess.proxies.update(get_proxies())
    summary = []
    for coin in HL_COINS:
        prefix = f"{coin}_USDC_USDC"
        df1 = fetch_hl_candles(sess, coin, "1h", days=200)
        df4 = fetch_hl_candles(sess, coin, "4h", days=800)
        df_fund = fetch_hl_funding(sess, coin, days=200)

        df1.to_feather(DATA_HL_FUT / f"{prefix}-1h-futures.feather")
        df4.to_feather(DATA_HL_FUT / f"{prefix}-4h-futures.feather")
        mark1 = df1.copy()
        mark1["volume"] = 0.0
        mark1.to_feather(DATA_HL_FUT / f"{prefix}-1h-mark.feather")
        df_fund.to_feather(DATA_HL_FUT / f"{prefix}-1h-funding_rate.feather")

        # Resample 1d from 4h
        d4 = df4.set_index("date").sort_index()
        d1 = pd.DataFrame({
            "open": d4["open"].resample("1D").first(),
            "high": d4["high"].resample("1D").max(),
            "low": d4["low"].resample("1D").min(),
            "close": d4["close"].resample("1D").last(),
            "volume": d4["volume"].resample("1D").sum(),
            "cnt": d4["close"].resample("1D").count(),
        })
        d1 = d1[d1["cnt"] == 6].drop(columns=["cnt"]).dropna().reset_index()
        d1.to_feather(DATA_HL_FUT / f"{prefix}-1d-futures.feather")

        ann_fund = float(df_fund["open"].mean() * 24 * 365 * 100) if len(df_fund) else 0.0
        info = {
            "coin": coin,
            "pair": f"{coin}/USDC:USDC",
            "bars_1h": int(len(df1)),
            "bars_4h": int(len(df4)),
            "funding_1h_rows": int(len(df_fund)),
            "mean_ann_funding_pct": round(ann_fund, 2),
            "start_1h": df1["date"].iloc[0].isoformat() if len(df1) else None,
            "end_1h": df1["date"].iloc[-1].isoformat() if len(df1) else None,
        }
        summary.append(info)
        print(f"  HL OK {coin:5s} | 1h={info['bars_1h']:4d} | 4h={info['bars_4h']:4d} | fund={info['funding_1h_rows']:4d} | annFund={info['mean_ann_funding_pct']:+.2f}%")
        time.sleep(0.15)

    out = LAB_ROOT / "user_data" / "hyperliquid_manifest.json"
    out.write_text(json.dumps({"generated_at": datetime.now(timezone.utc).isoformat(), "coins": summary}, indent=2), encoding="utf-8")
    print(f"[download_hyperliquid_snapshot] Saved {len(summary)} Hyperliquid perpetuals -> {out}")


if __name__ == "__main__":
    main()
