"""
全市场 Binance USD-M 永续合约历史数据并发下载器（含已下架合约，零幸存者偏差底座）。

目标范围：
- 时间窗口：2022-11-01 00:00 UTC ~ 2026-11-30 20:00 UTC（含 2 个月预热期，正式研究 2023-01-01 ~ 2026-11-30）
- 币种范围：
  1. 当前 TRADING 状态的 USDT 永续合约（剔除稳定币/指数），按 24h 成交额取 Top 220（并强制包含原 48 币基准）；
  2. 非 TRADING（历史已下架）的 USDT 永续合约中，2023-01-01 之后仍有交易记录的全部合约（消除幸存者偏差）。
- 数据字段：
  - 4h OHLCV + quote_volume + trades + taker_buy_base_vol + taker_buy_quote_vol
  - 8h funding_rate
  - exchangeInfo 元数据（status, onboardDate, deliveryDate, minNotional）
"""

from __future__ import annotations

import concurrent.futures
import json
import os
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import requests

LAB_ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = LAB_ROOT / "user_data" / "data" / "binance_wide"
OHLCV_DIR = OUT_DIR / "ohlcv_4h"
FUNDING_DIR = OUT_DIR / "funding_8h"
MANIFEST_PATH = OUT_DIR / "full_universe_manifest.json"

BASE_URL = "https://fapi.binance.com"
START_MS = int(datetime(2022, 11, 1, 0, 0, tzinfo=timezone.utc).timestamp() * 1000)
STUDY_START_MS = int(datetime(2023, 1, 1, 0, 0, tzinfo=timezone.utc).timestamp() * 1000)
END_MS = int(datetime(2026, 11, 30, 20, 0, tzinfo=timezone.utc).timestamp() * 1000)
FOUR_HOURS_MS = 4 * 3600 * 1000

STABLE_BASES = {
    "USDC", "BUSD", "TUSD", "USDP", "FDUSD", "DAI", "USDE", "EUR", "GBP",
    "AEUR", "EURI", "PAXG", "XAUT", "USD1", "RLUSD", "BFUSD",
}
INDEX_BASES = {"DEFI", "BTCDOM", "BLUEBIRD", "FOOTBALL", "ALL"}

CORE_MUST_INCLUDE = {
    "BTCUSDT", "ETHUSDT", "XRPUSDT", "BCHUSDT", "SOLUSDT", "DOGEUSDT", "AVAXUSDT",
    "ADAUSDT", "UNIUSDT", "ARBUSDT", "NEARUSDT", "SUIUSDT", "APTUSDT", "1000PEPEUSDT",
    "BNBUSDT", "TRXUSDT", "1000SHIBUSDT", "ETCUSDT", "LINKUSDT", "DOTUSDT", "AAVEUSDT",
    "OPUSDT", "LTCUSDT", "ATOMUSDT", "FILUSDT", "ICPUSDT", "HBARUSDT", "ALGOUSDT",
    "XLMUSDT", "ZECUSDT", "CRVUSDT", "LDOUSDT", "RUNEUSDT", "DYDXUSDT", "SNXUSDT",
    "COMPUSDT", "PENDLEUSDT", "ONDOUSDT", "ENAUSDT", "INJUSDT", "SEIUSDT", "STXUSDT",
    "TIAUSDT", "IMXUSDT", "ENSUSDT", "FETUSDT", "WLDUSDT", "TAOUSDT", "GALAUSDT",
    "WIFUSDT",
}


class RateLimiter:
    """线程安全的令牌桶限速器（目标 <= 1600 weight/min，远低于 2400 硬顶）。"""

    def __init__(self, max_weight_per_min: float = 1500.0) -> None:
        self.capacity = max_weight_per_min
        self.tokens = max_weight_per_min * 0.4
        self.rate = max_weight_per_min / 60.0
        self.last = time.monotonic()
        self.lock = threading.Lock()

    def acquire(self, weight: float) -> None:
        while True:
            with self.lock:
                now = time.monotonic()
                elapsed = now - self.last
                self.last = now
                self.tokens = min(self.capacity, self.tokens + elapsed * self.rate)
                if self.tokens >= weight:
                    self.tokens -= weight
                    return
                wait_s = (weight - self.tokens) / self.rate
            time.sleep(min(wait_s, 1.0))


LIMITER = RateLimiter(1500.0)
THREAD_LOCAL = threading.local()


def get_proxies() -> dict[str, str]:
    hp = os.environ.get("HTTP_PROXY") or os.environ.get("http_proxy") or "http://127.0.0.1:7890"
    hsp = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy") or hp
    return {"http": hp, "https": hsp}


def get_session() -> requests.Session:
    if not hasattr(THREAD_LOCAL, "session"):
        s = requests.Session()
        s.proxies.update(get_proxies())
        adapter = requests.adapters.HTTPAdapter(pool_connections=16, pool_maxsize=16)
        s.mount("https://", adapter)
        THREAD_LOCAL.session = s
    return THREAD_LOCAL.session


def api_get(path: str, params: dict[str, Any] | None = None, weight: float = 5.0) -> Any:
    url = f"{BASE_URL}{path}"
    for attempt in range(5):
        LIMITER.acquire(weight)
        try:
            r = get_session().get(url, params=params, timeout=20)
            if r.status_code == 200:
                return r.json()
            if r.status_code in (429, 418):
                retry_after = float(r.headers.get("Retry-After", 10))
                time.sleep(max(retry_after, 5.0) * (attempt + 1))
                continue
            if r.status_code >= 500:
                time.sleep(1.5 * (attempt + 1))
                continue
            return None
        except Exception:
            time.sleep(1.5 * (attempt + 1))
    return None


def fetch_klines_4h(symbol: str, start_ms: int, end_ms: int) -> pd.DataFrame:
    rows: list[list[Any]] = []
    cur = start_ms
    while cur <= end_ms:
        batch = api_get(
            "/fapi/v1/klines",
            {"symbol": symbol, "interval": "4h", "startTime": cur, "endTime": end_ms, "limit": 1500},
            weight=5.0,
        )
        if not batch:
            break
        rows.extend(batch)
        last_open = int(batch[-1][0])
        if last_open <= cur:
            break
        cur = last_open + FOUR_HOURS_MS
        if len(batch) < 1500:
            break
    if not rows:
        return pd.DataFrame()
    df = pd.DataFrame(
        rows,
        columns=[
            "open_time", "open", "high", "low", "close", "volume",
            "close_time", "quote_volume", "trades",
            "taker_buy_base_vol", "taker_buy_quote_vol", "ignore",
        ],
    )
    df["date"] = pd.to_datetime(df["open_time"].astype(np.int64), unit="ms", utc=True)
    for c in ["open", "high", "low", "close", "volume", "quote_volume", "taker_buy_base_vol", "taker_buy_quote_vol"]:
        df[c] = df[c].astype(np.float64)
    df["trades"] = df["trades"].astype(np.int64)
    df = df[
        ["date", "open", "high", "low", "close", "volume", "quote_volume", "trades", "taker_buy_base_vol", "taker_buy_quote_vol"]
    ].drop_duplicates(subset=["date"]).sort_values("date").reset_index(drop=True)
    return df


def fetch_funding_8h(symbol: str, start_ms: int, end_ms: int) -> pd.DataFrame:
    rows: list[dict[str, Any]] = []
    cur = start_ms
    while cur <= end_ms:
        batch = api_get(
            "/fapi/v1/fundingRate",
            {"symbol": symbol, "startTime": cur, "endTime": end_ms, "limit": 1000},
            weight=1.0,
        )
        if not batch:
            break
        rows.extend(batch)
        last_t = int(batch[-1]["fundingTime"])
        if last_t <= cur:
            break
        cur = last_t + 1
        if len(batch) < 1000:
            break
    if not rows:
        return pd.DataFrame(columns=["date", "funding_rate"])
    df = pd.DataFrame(rows)
    # Round fundingTime to nearest hour (Binance occasionally reports +1ms..+15ms jitter)
    ft = pd.to_datetime(df["fundingTime"].astype(np.int64), unit="ms", utc=True).dt.round("h")
    out = pd.DataFrame({
        "date": ft,
        "funding_rate": df["fundingRate"].astype(np.float64),
    }).drop_duplicates(subset=["date"]).sort_values("date").reset_index(drop=True)
    return out


def download_one(meta: dict[str, Any]) -> dict[str, Any] | None:
    sym = meta["symbol"]
    ohlcv_path = OHLCV_DIR / f"{sym}.parquet"
    fund_path = FUNDING_DIR / f"{sym}.parquet"

    if ohlcv_path.exists() and fund_path.exists():
        df = pd.read_parquet(ohlcv_path)
        fdf = pd.read_parquet(fund_path)
    else:
        sym_start = max(START_MS, int(meta.get("onboardDate", START_MS)))
        df = fetch_klines_4h(sym, sym_start, END_MS)
        if df.empty or len(df) < 30:
            return None
        # For delisted symbols, ensure they actually traded after STUDY_START_MS
        if meta["status"] != "TRADING":
            last_ms = int(df["date"].iloc[-1].timestamp() * 1000)
            if last_ms < STUDY_START_MS:
                return None
        fdf = fetch_funding_8h(sym, int(df["date"].iloc[0].timestamp() * 1000), END_MS)
        df.to_parquet(ohlcv_path, index=False)
        fdf.to_parquet(fund_path, index=False)

    if df.empty:
        return None

    # Gap check
    diffs = df["date"].diff().dropna()
    gaps = int((diffs > pd.Timedelta(hours=4)).sum())
    daily_qv = df.set_index("date")["quote_volume"].resample("1D").sum()
    med_qv = float(daily_qv[daily_qv > 0].median()) if (daily_qv > 0).any() else 0.0

    return {
        "symbol": sym,
        "base_asset": meta["baseAsset"],
        "status": meta["status"],
        "is_delisted": meta["status"] != "TRADING",
        "onboard_utc": datetime.fromtimestamp(meta["onboardDate"] / 1000, tz=timezone.utc).isoformat()
        if meta.get("onboardDate") else None,
        "min_notional": meta["minNotional"],
        "current_24h_vol_usd": meta["current24hVol"],
        "bars_4h": int(len(df)),
        "funding_rows": int(len(fdf)),
        "gaps_4h": gaps,
        "start_utc": df["date"].iloc[0].isoformat(),
        "end_utc": df["date"].iloc[-1].isoformat(),
        "median_daily_quote_vol_usd": round(med_qv, 2),
    }


def main() -> None:
    t0 = time.time()
    OHLCV_DIR.mkdir(parents=True, exist_ok=True)
    FUNDING_DIR.mkdir(parents=True, exist_ok=True)

    info = api_get("/fapi/v1/exchangeInfo", weight=40.0)
    tickers = api_get("/fapi/v1/ticker/24hr", weight=40.0)
    if not info or not tickers:
        raise RuntimeError("Failed to fetch Binance exchangeInfo or 24hr tickers")

    vol_map = {t["symbol"]: float(t.get("quoteVolume", 0.0)) for t in tickers}

    trading_metas: list[dict[str, Any]] = []
    delisted_metas: list[dict[str, Any]] = []

    for s in info["symbols"]:
        if s.get("contractType") != "PERPETUAL" or s.get("quoteAsset") != "USDT":
            continue
        base = s.get("baseAsset", "")
        if base in STABLE_BASES or base in INDEX_BASES:
            continue
        mn = 5.0
        for f in s.get("filters", []):
            if f.get("filterType") == "MIN_NOTIONAL":
                mn = float(f.get("notional", 5.0))
        meta = {
            "symbol": s["symbol"],
            "baseAsset": base,
            "status": s.get("status", "UNKNOWN"),
            "onboardDate": int(s.get("onboardDate", 0)),
            "minNotional": mn,
            "current24hVol": vol_map.get(s["symbol"], 0.0),
        }
        if meta["status"] == "TRADING":
            trading_metas.append(meta)
        else:
            # Skip contracts onboarded after END_MS or never launched
            if 0 < meta["onboardDate"] < END_MS:
                delisted_metas.append(meta)

    # Sort trading by current 24h volume and select top 220 + all CORE_MUST_INCLUDE
    trading_metas.sort(key=lambda x: -x["current24hVol"])
    selected_trading: list[dict[str, Any]] = []
    seen: set[str] = set()
    for m in trading_metas:
        if len(selected_trading) < 220 or m["symbol"] in CORE_MUST_INCLUDE:
            if m["symbol"] not in seen:
                selected_trading.append(m)
                seen.add(m["symbol"])

    # Include ALL delisted USDT perps that may have traded in 2023~2026
    targets = selected_trading + [m for m in delisted_metas if m["symbol"] not in seen]
    print(
        f"Targets prepared: {len(selected_trading)} TRADING + {len(targets) - len(selected_trading)} DELISTED "
        f"= {len(targets)} total symbols",
        flush=True,
    )

    records: list[dict[str, Any]] = []
    done = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=10) as ex:
        futs = {ex.submit(download_one, m): m["symbol"] for m in targets}
        for fut in concurrent.futures.as_completed(futs):
            done += 1
            res = fut.result()
            if res is not None:
                records.append(res)
            if done % 30 == 0 or done == len(targets):
                elapsed = time.time() - t0
                n_del = sum(1 for r in records if r["is_delisted"])
                print(
                    f"[{done}/{len(targets)}] kept={len(records)} (trading={len(records)-n_del}, delisted={n_del}) "
                    f"elapsed={elapsed:.1f}s",
                    flush=True,
                )

    records.sort(key=lambda x: x["symbol"])
    n_trading = sum(1 for r in records if not r["is_delisted"])
    n_delisted = sum(1 for r in records if r["is_delisted"])
    manifest = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "study_start_utc": "2023-01-01T00:00:00+00:00",
        "study_end_utc": "2026-11-30T20:00:00+00:00",
        "total_symbols": len(records),
        "trading_symbols": n_trading,
        "delisted_symbols": n_delisted,
        "symbols": records,
    }
    MANIFEST_PATH.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
    print(
        f"DONE in {time.time() - t0:.1f}s: total={len(records)} (trading={n_trading}, delisted={n_delisted}). "
        f"Manifest -> {MANIFEST_PATH}",
        flush=True,
    )


if __name__ == "__main__":
    main()
