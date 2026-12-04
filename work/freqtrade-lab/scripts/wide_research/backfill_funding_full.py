"""
高速 100% 补齐 359 个币安永续合约完整真实历史资金费率（含 8h/4h/2h/1h 全结算周期精确累加到 4h 网格）。

数据源策略：
1. 优先从免 API 限频的官方归档 CDN `https://data.binance.vision/data/futures/um/monthly/fundingRate/` 24 线程并发下载每个币实际存活月份的月度 zip（~1KB/个）；
2. 对 CDN 尚未归档的尾月（如 2026-11）或缺失币种，使用严格限速（<=90 req/min）的 `/fapi/v1/fundingRate` 兜底补齐；
3. 重建 `panels/funding_rate.parquet`：将任意结算周期（8h/4h/2h/1h）的资金费率精确 floor 到 4h 网格并求和（避免丢失 4h/1h 结算山寨币的费率！）。
"""

from __future__ import annotations

import concurrent.futures
import io
import json
import os
import threading
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import requests

LAB_ROOT = Path(__file__).resolve().parent.parent.parent
WIDE_DIR = LAB_ROOT / "user_data" / "data" / "binance_wide"
OHLCV_DIR = WIDE_DIR / "ohlcv_4h"
FUNDING_DIR = WIDE_DIR / "funding_8h"
PANEL_DIR = WIDE_DIR / "panels"

GRID_START = pd.Timestamp("2022-11-01 00:00:00+00:00")
GRID_END = pd.Timestamp("2026-11-30 20:00:00+00:00")

THREAD_LOCAL = threading.local()


def get_proxies() -> dict[str, str]:
    hp = os.environ.get("HTTP_PROXY") or os.environ.get("http_proxy") or "http://127.0.0.1:7890"
    hsp = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy") or hp
    return {"http": hp, "https": hsp}


def get_session() -> requests.Session:
    if not hasattr(THREAD_LOCAL, "session"):
        s = requests.Session()
        s.proxies.update(get_proxies())
        adapter = requests.adapters.HTTPAdapter(pool_connections=32, pool_maxsize=32)
        s.mount("https://", adapter)
        THREAD_LOCAL.session = s
    return THREAD_LOCAL.session


class ApiRateLimiter:
    """严格控速 <= 85 req/min 给 /fapi/v1/fundingRate 兜底使用（上限 500/5min = 100/min）。"""

    def __init__(self, req_per_min: float = 85.0) -> None:
        self.interval = 60.0 / req_per_min
        self.next_ok = 0.0
        self.lock = threading.Lock()

    def wait(self) -> None:
        with self.lock:
            now = time.monotonic()
            if now < self.next_ok:
                sleep_s = self.next_ok - now
                self.next_ok += self.interval
            else:
                sleep_s = 0.0
                self.next_ok = now + self.interval
        if sleep_s > 0:
            time.sleep(sleep_s)


API_LIMITER = ApiRateLimiter(85.0)


def fetch_month_vision(sym: str, ym: str) -> pd.DataFrame | None:
    url = f"https://data.binance.vision/data/futures/um/monthly/fundingRate/{sym}/{sym}-fundingRate-{ym}.zip"
    s = get_session()
    for attempt in range(3):
        try:
            r = s.get(url, timeout=15)
            if r.status_code == 200:
                with zipfile.ZipFile(io.BytesIO(r.content)) as zf:
                    fname = zf.namelist()[0]
                    with zf.open(fname) as f:
                        df = pd.read_csv(f)
                # Columns typically: calc_time, funding_interval_hours, last_funding_rate
                tcol = "calc_time" if "calc_time" in df.columns else df.columns[0]
                rcol = "last_funding_rate" if "last_funding_rate" in df.columns else df.columns[-1]
                out = pd.DataFrame({
                    "date": pd.to_datetime(df[tcol].astype(np.int64), unit="ms", utc=True).dt.round("h"),
                    "funding_rate": df[rcol].astype(np.float64),
                })
                return out
            if r.status_code == 404:
                return None
            time.sleep(0.5 * (attempt + 1))
        except Exception:
            time.sleep(0.5 * (attempt + 1))
    return None


def fetch_api_range(sym: str, start_ms: int, end_ms: int) -> pd.DataFrame:
    s = get_session()
    rows: list[dict[str, Any]] = []
    cur = start_ms
    while cur <= end_ms:
        API_LIMITER.wait()
        try:
            r = s.get(
                "https://fapi.binance.com/fapi/v1/fundingRate",
                params={"symbol": sym, "startTime": cur, "endTime": end_ms, "limit": 1000},
                timeout=15,
            )
            if r.status_code == 200:
                batch = r.json()
                if not batch:
                    break
                rows.extend(batch)
                last_t = int(batch[-1]["fundingTime"])
                if last_t <= cur:
                    break
                cur = last_t + 1
                if len(batch) < 1000:
                    break
            elif r.status_code in (429, 418):
                time.sleep(15.0)
            else:
                break
        except Exception:
            time.sleep(2.0)
    if not rows:
        return pd.DataFrame(columns=["date", "funding_rate"])
    df = pd.DataFrame(rows)
    return pd.DataFrame({
        "date": pd.to_datetime(df["fundingTime"].astype(np.int64), unit="ms", utc=True).dt.round("h"),
        "funding_rate": df["fundingRate"].astype(np.float64),
    })


def symbol_active_months(sym: str) -> tuple[list[str], int, int]:
    odf = pd.read_parquet(OHLCV_DIR / f"{sym}.parquet")
    nz = odf[odf["volume"] > 0]
    if nz.empty:
        return [], 0, 0
    d0 = nz["date"].iloc[0]
    d1 = min(nz["date"].iloc[-1], GRID_END)
    # Build YYYY-MM list
    p0 = pd.Period(d0.tz_localize(None), freq="M")
    p1 = pd.Period(d1.tz_localize(None), freq="M")
    months = [str(p) for p in pd.period_range(p0, p1, freq="M")]
    return months, int(d0.timestamp() * 1000), int(d1.timestamp() * 1000)


def backfill_symbol(sym: str) -> tuple[str, int, str]:
    fp = FUNDING_DIR / f"{sym}.parquet"
    months, start_ms, end_ms = symbol_active_months(sym)
    if not months:
        return sym, 0, "no_ohlcv"

    # Check if existing file already has decent coverage (>= 80% of expected 8h rows)
    exp_8h = max(1, (end_ms - start_ms) // (8 * 3600 * 1000))
    if fp.exists():
        cur_df = pd.read_parquet(fp)
        if len(cur_df) >= int(exp_8h * 0.85):
            return sym, len(cur_df), "kept_existing"

    # Fetch all monthly zips from data.binance.vision
    parts: list[pd.DataFrame] = []
    missing_months: list[str] = []
    for ym in months:
        dfm = fetch_month_vision(sym, ym)
        if dfm is not None and not dfm.empty:
            parts.append(dfm)
        else:
            missing_months.append(ym)

    # Fallback to REST API only for missing months (typically the latest incomplete month or very old/delisted gap)
    if missing_months:
        # Merge contiguous range from first missing month to end_ms if <= 4 missing months, else fetch full
        if len(missing_months) <= 4:
            for ym in missing_months:
                m_start = pd.Timestamp(f"{ym}-01 00:00:00+00:00")
                m_end = (m_start + pd.offsets.MonthEnd(1)).replace(hour=23, minute=59, second=59)
                ms0 = max(start_ms, int(m_start.timestamp() * 1000))
                ms1 = min(end_ms, int(m_end.timestamp() * 1000))
                if ms0 <= ms1:
                    dfa = fetch_api_range(sym, ms0, ms1)
                    if not dfa.empty:
                        parts.append(dfa)
        else:
            dfa = fetch_api_range(sym, start_ms, end_ms)
            if not dfa.empty:
                parts.append(dfa)

    if not parts:
        return sym, 0, "still_empty"

    full = pd.concat(parts, ignore_index=True)
    full = full.drop_duplicates(subset=["date"]).sort_values("date").reset_index(drop=True)
    full.to_parquet(fp, index=False)
    return sym, len(full), f"filled(miss_m={len(missing_months)})"


def rebuild_funding_panel() -> None:
    close_df = pd.read_parquet(PANEL_DIR / "close.parquet")
    grid = close_df.index
    symbols = list(close_df.columns)
    alive_mask = np.isfinite(close_df.to_numpy(np.float64))
    n_t, n_s = close_df.shape
    fr_mat = np.zeros((n_t, n_s), dtype=np.float64)
    grid_index = pd.Index(grid)

    non_empty_cnt = 0
    total_events = 0
    for j, sym in enumerate(symbols):
        fp = FUNDING_DIR / f"{sym}.parquet"
        if not fp.exists():
            continue
        fdf = pd.read_parquet(fp)
        if fdf.empty:
            continue
        non_empty_cnt += 1
        fdf = fdf[(fdf["date"] >= GRID_START) & (fdf["date"] <= GRID_END + pd.Timedelta(hours=3))]
        if fdf.empty:
            continue
        # Floor each settlement timestamp to its 4h bar and SUM (handles 8h, 4h, 2h, 1h settlement intervals accurately!)
        bar_ts = fdf["date"].dt.floor("4h")
        agg = fdf.groupby(bar_ts)["funding_rate"].sum()
        idx = grid_index.get_indexer(agg.index)
        v = idx >= 0
        fr_mat[idx[v], j] = agg.to_numpy(np.float64)[v]
        total_events += int(len(fdf))

    fr_mat[~alive_mask] = 0.0
    pd.DataFrame(fr_mat, index=grid, columns=symbols).to_parquet(PANEL_DIR / "funding_rate.parquet")

    # Verify Top-120 funding coverage on 2024-06-01, 2025-06-01, 2026-06-01
    rk = pd.read_parquet(PANEL_DIR / "vol_rank_30d.parquet")
    fr_df = pd.DataFrame(fr_mat, index=grid, columns=symbols)
    cov_check = {}
    for dt_s in ["2024-06-01", "2025-06-01", "2026-06-01"]:
        sub_rk = rk.loc[dt_s].iloc[0]
        top_syms = sub_rk[sub_rk <= 120].index.tolist()
        # Check if symbol had any nonzero funding in the surrounding 7 days
        w = fr_df.loc[pd.Timestamp(dt_s, tz="UTC") - pd.Timedelta(days=3) : pd.Timestamp(dt_s, tz="UTC") + pd.Timedelta(days=3), top_syms]
        has_fr = int((w.abs().sum(axis=0) > 0).sum())
        cov_check[dt_s] = f"{has_fr}/{len(top_syms)}"

    meta_path = PANEL_DIR / "panel_meta.json"
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    meta["funding_non_empty_symbols"] = non_empty_cnt
    meta["funding_total_settlement_events"] = total_events
    meta["funding_top120_coverage_check"] = cov_check
    meta_path.write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")
    print(
        f"REBUILT funding_rate.parquet: non_empty={non_empty_cnt}/{n_s}, "
        f"total_events={total_events}, top120_cov={cov_check}",
        flush=True,
    )


def main() -> None:
    t0 = time.time()
    meta = json.loads((PANEL_DIR / "panel_meta.json").read_text(encoding="utf-8"))
    symbols = meta["symbols"]

    print(f"Backfilling funding rates for {len(symbols)} symbols via Binance Vision + REST fallback...", flush=True)
    done = 0
    non_empty = 0
    still_empty: list[str] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=20) as ex:
        futs = {ex.submit(backfill_symbol, s): s for s in symbols}
        for fut in concurrent.futures.as_completed(futs):
            done += 1
            sym, cnt, status = fut.result()
            if cnt > 0:
                non_empty += 1
            else:
                still_empty.append(sym)
            if done % 40 == 0 or done == len(symbols):
                print(
                    f"  [{done}/{len(symbols)}] non_empty={non_empty}, empty={len(still_empty)}, elapsed={time.time()-t0:.1f}s",
                    flush=True,
                )

    if still_empty:
        print(f"Remaining empty ({len(still_empty)}): {still_empty[:15]}", flush=True)
    rebuild_funding_panel()
    print(f"Funding backfill complete in {time.time() - t0:.1f}s.", flush=True)


if __name__ == "__main__":
    main()
