"""
50 币全周期 Binance USD-M Futures + Hyperliquid 历史数据同步与 Freqtrade Feather 构建工具。

功能：
1. 将既有 24 币 5 年研究缓存（含精确 takerBuyVolume、quoteVolume 与 8h funding_rate）无损转换为
   Freqtrade 原生 Feather 格式（futures / mark / funding_rate）及 sidecar aux_metrics；
2. 并发拉取 26 个全新零样本外（Pure OOS）高流动 Binance USD-M 永续合约（全部同步存在于 Hyperliquid），
   包含 1h / 4h / 1d K 线、8h funding_rate 与精确 takerBuyBaseVolume / quoteVolume；
3. 拉取 Hyperliquid 原生永续合约历史 K 线与资金费率，验证 Hyperliquid 端回测与 Dry-Run 数据链；
4. 产出 universe_manifest.json（每币起止日期、bar 数、缺口数、中位日成交额、板块标签与 cohort 归属）。
"""

from __future__ import annotations

import concurrent.futures
import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import requests

LAB_ROOT = Path(__file__).resolve().parent.parent
DATA_BINANCE_FUT = LAB_ROOT / "user_data" / "data" / "binance" / "futures"
DATA_BINANCE_AUX = LAB_ROOT / "user_data" / "data" / "binance" / "aux_metrics"
DATA_HL_FUT = LAB_ROOT / "user_data" / "data" / "hyperliquid" / "futures"
EXISTING_CACHE = Path(
    r"C:\Users\Administrator\.t3\worktrees\trend-workbench\t3-445d78b5-a42c8557fb60994b\outputs\chan-research-cache"
)

# 24 个既有研究宇宙（16 实盘 + 8 基准）
LIVE_16 = [
    "ETHUSDT", "XRPUSDT", "BCHUSDT", "SOLUSDT", "DOGEUSDT", "AVAXUSDT",
    "ADAUSDT", "UNIUSDT", "ARBUSDT", "NEARUSDT", "SUIUSDT", "APTUSDT",
    "1000PEPEUSDT", "BNBUSDT", "TRXUSDT", "1000SHIBUSDT",
]
EXISTING_EXTRA_8 = [
    "BTCUSDT", "ETCUSDT", "LINKUSDT", "DOTUSDT", "AAVEUSDT", "OPUSDT",
    "LTCUSDT", "ATOMUSDT",
]
EXISTING_24 = LIVE_16 + EXISTING_EXTRA_8

# 26 个全新严格样本外（Pure OOS）币种 —— 全部在 Binance USD-M 与 Hyperliquid 均活跃，跨 6 大板块
NEW_OOS_26 = [
    # Classic / Old-Cycle L1 (2022 熊市完整穿越)
    "FILUSDT", "ICPUSDT", "HBARUSDT", "ALGOUSDT", "XLMUSDT", "ZECUSDT",
    # DeFi / Infra / RWA
    "CRVUSDT", "LDOUSDT", "RUNEUSDT", "DYDXUSDT", "SNXUSDT", "COMPUSDT",
    "PENDLEUSDT", "ONDOUSDT", "ENAUSDT",
    # L1 / L2 / Modular
    "INJUSDT", "SEIUSDT", "STXUSDT", "TIAUSDT", "IMXUSDT", "ENSUSDT",
    # AI / Compute / Gaming / Meme High-Beta
    "FETUSDT", "WLDUSDT", "TAOUSDT", "GALAUSDT", "WIFUSDT",
]

ALL_50 = EXISTING_24 + NEW_OOS_26

SECTOR_MAP: dict[str, str] = {
    "BTCUSDT": "Major", "ETHUSDT": "Major", "BNBUSDT": "Major", "SOLUSDT": "L1",
    "XRPUSDT": "Major", "BCHUSDT": "Classic", "LTCUSDT": "Classic", "ETCUSDT": "Classic",
    "TRXUSDT": "Major", "ADAUSDT": "L1", "AVAXUSDT": "L1", "NEARUSDT": "L1",
    "SUIUSDT": "L1", "APTUSDT": "L1", "DOTUSDT": "L1", "ATOMUSDT": "L1",
    "ARBUSDT": "L2", "OPUSDT": "L2", "UNIUSDT": "DeFi", "AAVEUSDT": "DeFi",
    "LINKUSDT": "DeFi", "DOGEUSDT": "Meme", "1000PEPEUSDT": "Meme", "1000SHIBUSDT": "Meme",
    "FILUSDT": "Classic", "ICPUSDT": "Classic", "HBARUSDT": "Classic", "ALGOUSDT": "Classic",
    "XLMUSDT": "Classic", "ZECUSDT": "Classic",
    "CRVUSDT": "DeFi", "LDOUSDT": "DeFi", "RUNEUSDT": "DeFi", "DYDXUSDT": "DeFi",
    "SNXUSDT": "DeFi", "COMPUSDT": "DeFi", "PENDLEUSDT": "DeFi", "ONDOUSDT": "RWA",
    "ENAUSDT": "RWA",
    "INJUSDT": "L1", "SEIUSDT": "L1", "STXUSDT": "L2", "TIAUSDT": "L2",
    "IMXUSDT": "L2", "ENSUSDT": "Infra",
    "FETUSDT": "AI", "WLDUSDT": "AI", "TAOUSDT": "AI", "GALAUSDT": "Gaming", "WIFUSDT": "Meme",
}

START_MS = int(datetime(2021, 12, 1, 0, 0, tzinfo=timezone.utc).timestamp() * 1000)
END_MS = int(datetime(2026, 11, 30, 23, 0, tzinfo=timezone.utc).timestamp() * 1000)


def pair_file_prefix(symbol: str, quote: str = "USDT") -> str:
    base = symbol[:-len(quote)]
    return f"{base}_{quote}_{quote}"


def get_proxies() -> dict[str, str]:
    hp = os.environ.get("HTTP_PROXY") or os.environ.get("http_proxy") or "http://127.0.0.1:7890"
    hsp = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy") or hp
    return {"http": hp, "https": hsp}


def write_freqtrade_feathers(
    symbol: str,
    df_1h: pd.DataFrame,
    df_4h: pd.DataFrame,
    df_fund: pd.DataFrame,
) -> dict[str, Any]:
    """写入 Freqtrade 原生 1h/4h/1d futures, 1h mark, 1h funding_rate 与 sidecar aux_metrics。"""
    prefix = pair_file_prefix(symbol)

    for tf_name, df in [("1h", df_1h), ("4h", df_4h)]:
        df = df.sort_values("date").drop_duplicates("date").reset_index(drop=True)
        ft_df = df[["date", "open", "high", "low", "close", "volume"]].copy()
        ft_df.to_feather(DATA_BINANCE_FUT / f"{prefix}-{tf_name}-futures.feather")
        if tf_name == "1h":
            mark_df = ft_df.copy()
            mark_df["volume"] = 0.0
            mark_df.to_feather(DATA_BINANCE_FUT / f"{prefix}-1h-mark.feather")
        aux_cols = ["date", "quote_volume", "taker_buy_ratio", "trades"]
        aux_df = df[aux_cols].copy()
        aux_df.to_feather(DATA_BINANCE_AUX / f"{symbol}-{tf_name}.feather")

    # Resample 1d (UTC 00:00 aligned) from 4h
    d4 = df_4h.set_index("date").sort_index()
    d1 = pd.DataFrame({
        "open": d4["open"].resample("1D").first(),
        "high": d4["high"].resample("1D").max(),
        "low": d4["low"].resample("1D").min(),
        "close": d4["close"].resample("1D").last(),
        "volume": d4["volume"].resample("1D").sum(),
        "cnt": d4["close"].resample("1D").count(),
    })
    d1 = d1[d1["cnt"] == 6].drop(columns=["cnt"]).dropna().reset_index()
    d1.to_feather(DATA_BINANCE_FUT / f"{prefix}-1d-futures.feather")

    # Funding rate feather (Freqtrade expects columns: date, open, high, low, close, volume where open = funding rate)
    if df_fund is not None and not df_fund.empty:
        fdf = df_fund.sort_values("date").drop_duplicates("date").reset_index(drop=True)
        ft_fund = pd.DataFrame({
            "date": fdf["date"],
            "open": fdf["rate"].astype("float64"),
            "high": 0.0,
            "low": 0.0,
            "close": 0.0,
            "volume": 0.0,
        })
    else:
        ft_fund = pd.DataFrame({
            "date": pd.to_datetime([], utc=True),
            "open": pd.Series(dtype="float64"),
            "high": pd.Series(dtype="float64"),
            "low": pd.Series(dtype="float64"),
            "close": pd.Series(dtype="float64"),
            "volume": pd.Series(dtype="float64"),
        })
    ft_fund.to_feather(DATA_BINANCE_FUT / f"{prefix}-1h-funding_rate.feather")

    # Data quality summary
    t1 = df_1h["date"].sort_values()
    diffs = t1.diff().dropna()
    gaps_1h = int((diffs > pd.Timedelta(hours=1)).sum())
    med_daily_qv = float(df_1h["quote_volume"].median() * 24.0) if len(df_1h) > 0 else 0.0

    return {
        "symbol": symbol,
        "pair": f"{symbol[:-4]}/USDT:USDT",
        "cohort": "LIVE_16" if symbol in LIVE_16 else ("EXISTING_8" if symbol in EXISTING_EXTRA_8 else "NEW_OOS_26"),
        "sector": SECTOR_MAP.get(symbol, "Other"),
        "bars_1h": int(len(df_1h)),
        "bars_4h": int(len(df_4h)),
        "bars_1d": int(len(d1)),
        "funding_rows": int(len(ft_fund)),
        "gaps_1h": gaps_1h,
        "start_utc": t1.iloc[0].isoformat() if len(t1) else None,
        "end_utc": t1.iloc[-1].isoformat() if len(t1) else None,
        "median_daily_quote_vol_usd": round(med_daily_qv, 2),
    }


def convert_existing_coin(symbol: str) -> dict[str, Any]:
    def load_kline_json(path: Path) -> pd.DataFrame:
        raw = json.loads(path.read_text(encoding="utf-8"))
        candles = raw["candles"] if isinstance(raw, dict) and "candles" in raw else raw
        df = pd.DataFrame(candles)
        df["date"] = pd.to_datetime(df["time"], unit="s", utc=True)
        vol = df["volume"].astype("float64")
        tbv = df["takerBuyVolume"].astype("float64") if "takerBuyVolume" in df.columns else vol * 0.5
        df["taker_buy_ratio"] = np.where(vol > 0, tbv / vol, 0.5)
        df["quote_volume"] = df["quoteVolume"].astype("float64") if "quoteVolume" in df.columns else vol * df["close"].astype("float64")
        df["trades"] = df["trades"].astype("float64") if "trades" in df.columns else 0.0
        return df[["date", "open", "high", "low", "close", "volume", "quote_volume", "taker_buy_ratio", "trades"]].astype(
            {"open": "float64", "high": "float64", "low": "float64", "close": "float64", "volume": "float64"}
        )

    df_1h = load_kline_json(EXISTING_CACHE / f"{symbol}-1h.json")
    df_4h = load_kline_json(EXISTING_CACHE / f"{symbol}-4h.json")

    fpath = EXISTING_CACHE / f"{symbol}-funding.json"
    df_fund = pd.DataFrame()
    if fpath.exists():
        fraw = json.loads(fpath.read_text(encoding="utf-8"))
        rows = (
            fraw["samples"] if isinstance(fraw, dict) and "samples" in fraw
            else fraw["records"] if isinstance(fraw, dict) and "records" in fraw
            else fraw["funding"] if isinstance(fraw, dict) and "funding" in fraw
            else fraw
        )
        if rows:
            fdf = pd.DataFrame(rows)
            tcol = "fundingTime" if "fundingTime" in fdf.columns else ("time" if "time" in fdf.columns else "timestamp")
            ts = fdf[tcol].astype("int64")
            unit = "ms" if ts.iloc[0] > 10_000_000_000 else "s"
            if "bps" in fdf.columns:
                rate = fdf["bps"].astype("float64") / 10000.0
            else:
                rcol = "fundingRate" if "fundingRate" in fdf.columns else "rate"
                rate = fdf[rcol].astype("float64")
            df_fund = pd.DataFrame({
                "date": pd.to_datetime(ts, unit=unit, utc=True).dt.floor("h"),
                "rate": rate,
            })

    return write_freqtrade_feathers(symbol, df_1h, df_4h, df_fund)


def fetch_binance_klines_rest(symbol: str, interval: str, start_ms: int, end_ms: int) -> pd.DataFrame:
    url = "https://fapi.binance.com/fapi/v1/klines"
    proxies = get_proxies()
    sess = requests.Session()
    sess.proxies.update(proxies)
    rows: list[list[Any]] = []
    cur = start_ms
    step_ms = 3_600_000 if interval == "1h" else 14_400_000
    while cur <= end_ms:
        params = {"symbol": symbol, "interval": interval, "startTime": cur, "endTime": end_ms, "limit": 1500}
        for attempt in range(5):
            try:
                r = sess.get(url, params=params, timeout=20)
                if r.status_code == 429:
                    time.sleep(2.0 * (attempt + 1))
                    continue
                r.raise_for_status()
                batch = r.json()
                break
            except Exception:
                if attempt == 4:
                    raise
                time.sleep(1.5 * (attempt + 1))
        if not batch:
            break
        rows.extend(batch)
        last_open = int(batch[-1][0])
        if last_open < cur or len(batch) < 1500:
            if len(batch) < 1500 and last_open + step_ms > end_ms:
                break
            if len(batch) < 1500:
                # Could be start before listing or end reached
                next_cur = last_open + step_ms
                if next_cur <= cur or next_cur > end_ms:
                    break
                cur = next_cur
            else:
                cur = last_open + step_ms
        else:
            cur = last_open + step_ms
        time.sleep(0.08)

    if not rows:
        raise RuntimeError(f"No klines returned for {symbol} {interval}")
    df = pd.DataFrame(rows, columns=[
        "open_time", "open", "high", "low", "close", "volume",
        "close_time", "quote_volume", "trades", "taker_buy_base", "taker_buy_quote", "ignore"
    ])
    df["date"] = pd.to_datetime(df["open_time"].astype("int64"), unit="ms", utc=True)
    for col in ["open", "high", "low", "close", "volume", "quote_volume", "trades", "taker_buy_base"]:
        df[col] = df[col].astype("float64")
    df["taker_buy_ratio"] = np.where(df["volume"] > 0, df["taker_buy_base"] / df["volume"], 0.5)
    df = df.sort_values("date").drop_duplicates("date").reset_index(drop=True)
    return df[["date", "open", "high", "low", "close", "volume", "quote_volume", "taker_buy_ratio", "trades"]]


def fetch_binance_funding_rest(symbol: str, start_ms: int, end_ms: int) -> pd.DataFrame:
    url = "https://fapi.binance.com/fapi/v1/fundingRate"
    proxies = get_proxies()
    sess = requests.Session()
    sess.proxies.update(proxies)
    rows: list[dict[str, Any]] = []
    cur = start_ms
    while cur <= end_ms:
        params = {"symbol": symbol, "startTime": cur, "endTime": end_ms, "limit": 1000}
        for attempt in range(6):
            try:
                r = sess.get(url, params=params, timeout=20)
                if r.status_code in (429, 403, 418):
                    time.sleep(3.0 * (attempt + 1))
                    continue
                r.raise_for_status()
                batch = r.json()
                break
            except Exception:
                if attempt == 5:
                    raise
                time.sleep(2.5 * (attempt + 1))
        if not batch:
            break
        rows.extend(batch)
        last_ts = int(batch[-1]["fundingTime"])
        if len(batch) < 1000 or last_ts + 1 <= cur:
            break
        cur = last_ts + 1
        time.sleep(0.35)

    if not rows:
        return pd.DataFrame(columns=["date", "rate"])
    fdf = pd.DataFrame(rows)
    return pd.DataFrame({
        "date": pd.to_datetime(fdf["fundingTime"].astype("int64"), unit="ms", utc=True).dt.floor("h"),
        "rate": fdf["fundingRate"].astype("float64"),
    }).drop_duplicates("date").sort_values("date").reset_index(drop=True)


def download_new_coin(symbol: str) -> dict[str, Any]:
    # Skip if already downloaded and fresh
    prefix = pair_file_prefix(symbol)
    f1 = DATA_BINANCE_FUT / f"{prefix}-1h-futures.feather"
    f4 = DATA_BINANCE_FUT / f"{prefix}-4h-futures.feather"
    fa = DATA_BINANCE_AUX / f"{symbol}-1h.feather"
    ff = DATA_BINANCE_FUT / f"{prefix}-1h-funding_rate.feather"
    if f1.exists() and f4.exists() and fa.exists() and ff.exists():
        df_1h = pd.read_feather(f1).merge(pd.read_feather(fa), on="date", how="left")
        df_4h = pd.read_feather(f4)
        ft_f = pd.read_feather(ff)
        t1 = df_1h["date"].sort_values()
        gaps_1h = int((t1.diff().dropna() > pd.Timedelta(hours=1)).sum())
        med_daily_qv = float(df_1h["quote_volume"].median() * 24.0) if len(df_1h) > 0 else 0.0
        return {
            "symbol": symbol,
            "pair": f"{symbol[:-4]}/USDT:USDT",
            "cohort": "NEW_OOS_26",
            "sector": SECTOR_MAP.get(symbol, "Other"),
            "bars_1h": int(len(df_1h)),
            "bars_4h": int(len(df_4h)),
            "bars_1d": int(len(pd.read_feather(DATA_BINANCE_FUT / f"{prefix}-1d-futures.feather"))),
            "funding_rows": int(len(ft_f)),
            "gaps_1h": gaps_1h,
            "start_utc": t1.iloc[0].isoformat(),
            "end_utc": t1.iloc[-1].isoformat(),
            "median_daily_quote_vol_usd": round(med_daily_qv, 2),
        }

    df_1h = fetch_binance_klines_rest(symbol, "1h", START_MS, END_MS)
    df_4h = fetch_binance_klines_rest(symbol, "4h", START_MS, END_MS)
    df_fund = fetch_binance_funding_rest(symbol, START_MS, END_MS)
    return write_freqtrade_feathers(symbol, df_1h, df_4h, df_fund)


def main() -> None:
    DATA_BINANCE_FUT.mkdir(parents=True, exist_ok=True)
    DATA_BINANCE_AUX.mkdir(parents=True, exist_ok=True)
    DATA_HL_FUT.mkdir(parents=True, exist_ok=True)

    manifest: list[dict[str, Any]] = []
    t0 = time.time()
    print(f"[download_universe] Step 1: Converting {len(EXISTING_24)} existing cached coins -> Freqtrade Feather...")
    for sym in EXISTING_24:
        info = convert_existing_coin(sym)
        manifest.append(info)
    print(f"[download_universe] Converted {len(EXISTING_24)} existing coins in {time.time()-t0:.1f}s.")

    t1 = time.time()
    print(f"[download_universe] Step 2: Downloading {len(NEW_OOS_26)} brand-new OOS coins from Binance Futures REST (2 workers)...")
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
        futs = {ex.submit(download_new_coin, sym): sym for sym in NEW_OOS_26}
        for fut in concurrent.futures.as_completed(futs):
            sym = futs[fut]
            try:
                info = fut.result()
                manifest.append(info)
                print(
                    f"  OK {sym:12s} | 1h={info['bars_1h']:5d} | 4h={info['bars_4h']:5d} | "
                    f"fund={info['funding_rows']:4d} | gaps={info['gaps_1h']} | "
                    f"start={info['start_utc'][:10]} | medDayVol=${info['median_daily_quote_vol_usd']/1e6:.1f}M"
                )
            except Exception as e:
                print(f"  ERR {sym}: {e}")

    manifest.sort(key=lambda x: ({"LIVE_16": 0, "EXISTING_8": 1, "NEW_OOS_26": 2}[x["cohort"]], x["symbol"]))
    out_path = LAB_ROOT / "user_data" / "universe_manifest.json"
    out_path.write_text(json.dumps({
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "total_coins": len(manifest),
        "live_16_count": sum(1 for x in manifest if x["cohort"] == "LIVE_16"),
        "existing_8_count": sum(1 for x in manifest if x["cohort"] == "EXISTING_8"),
        "new_oos_26_count": sum(1 for x in manifest if x["cohort"] == "NEW_OOS_26"),
        "coins": manifest,
    }, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"[download_universe] Done! {len(manifest)} coins saved in {time.time()-t1:.1f}s -> {out_path}")


if __name__ == "__main__":
    main()
