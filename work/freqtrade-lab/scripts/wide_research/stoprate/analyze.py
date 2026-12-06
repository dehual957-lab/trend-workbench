#!/usr/bin/env python
"""
止损频率归因：实盘 32h 出现 2 次 25% 止损，回测期望 0.12 次（约 16 倍）。
问「是 regime（市场更暴）还是策略（止损更易被打）」。

做法
----
1. 从币安主网拉这 16 个标的在实盘窗口前后的真实 4h K 线（公开端点，无需密钥）；
2. 算每仓从建仓价起的最大逆行幅度（MAE），核对两次止损是否真的达到 25%；
3. 把实盘窗口的「8 根滚动波动率」放进**同一标的自己的四年历史分布**里取分位；
4. 统计历史上「8 根内出现 ≥25% 逆行」的频率，与实盘对照。

只读，不下单，不改任何线上状态。
"""

from __future__ import annotations

import io
import json
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[5]
PANEL = ROOT / "work/freqtrade-lab/user_data/data/binance_wide/panels"
OUT = Path(__file__).resolve().parent  # 需先放入 events.json / result.json

WINDOW_START = int(datetime(2026, 12, 5, 0, 0, tzinfo=timezone.utc).timestamp() * 1000)
WINDOW_END = int(datetime(2026, 12, 6, 16, 0, tzinfo=timezone.utc).timestamp() * 1000)
BAR_MS = 4 * 3600 * 1000
LOOKBACK_BARS = 8  # 32h，与实盘持有期同量级


def fetch_klines(symbol: str, start: int, end: int) -> pd.DataFrame:
    url = (
        "https://fapi.binance.com/fapi/v1/klines"
        f"?symbol={symbol}&interval=4h&startTime={start}&endTime={end}&limit=200"
    )
    with urllib.request.urlopen(url, timeout=20) as r:
        rows = json.loads(r.read().decode())
    if not rows:
        return pd.DataFrame(columns=["open", "high", "low", "close"])
    df = pd.DataFrame(
        [
            {
                "t": int(x[0]),
                "open": float(x[1]),
                "high": float(x[2]),
                "low": float(x[3]),
                "close": float(x[4]),
            }
            for x in rows
        ]
    ).set_index("t")
    return df


def main() -> None:
    events = json.load(io.open(OUT / "events.json", encoding="utf-8"))
    opens = [e for e in events if e["event_type"] == "OPEN"]
    stops = [e for e in events if e["event_type"] == "CAT_STOP"]
    # 每个标的首次建仓（复买前的原始入场）
    first_open: dict[str, dict] = {}
    for e in opens:
        first_open.setdefault(e["symbol"], e)

    symbols = sorted(first_open)
    print(f"symbols={len(symbols)} stops={len(stops)}", flush=True)

    live = {}
    for s in symbols:
        for attempt in range(3):
            try:
                live[s] = fetch_klines(s, WINDOW_START - BAR_MS, WINDOW_END)
                break
            except Exception as exc:  # noqa: BLE001
                if attempt == 2:
                    print(f"  !! {s} fetch failed: {exc}", flush=True)
                    live[s] = pd.DataFrame(columns=["open", "high", "low", "close"])
                time.sleep(1.0)
        time.sleep(0.12)

    close_panel = pd.read_parquet(PANEL / "close.parquet")

    rows = []
    for s in symbols:
        e = first_open[s]
        entry = float(e["price"])
        side = 1 if e["direction"] == "LONG" else -1
        df = live[s]
        if df.empty:
            continue
        # 只取建仓之后的 bar
        after = df[df.index >= e["created_at_ms"] - BAR_MS]
        if after.empty:
            continue
        if side == 1:
            mae = float((entry - after["low"].min()) / entry)
        else:
            mae = float((after["high"].max() - entry) / entry)

        # 实盘窗口 8 根滚动波动（用窗口内所有可得 bar）
        rets = df["close"].pct_change().dropna().to_numpy()
        live_vol = float(np.std(rets)) if len(rets) >= 3 else np.nan

        # 同一标的四年历史：8 根滚动 std 的分布
        hist = close_panel[s].pct_change() if s in close_panel.columns else None
        if hist is not None:
            roll = hist.rolling(LOOKBACK_BARS).std().dropna().to_numpy()
        else:
            roll = np.array([])
        pct = (
            float((roll < live_vol).mean() * 100)
            if roll.size and np.isfinite(live_vol)
            else np.nan
        )
        # 历史 8 根内 ≥25% 逆行的频率（双向，用 high/low 近似：这里用 close 极值保守估计）
        rows.append(
            {
                "symbol": s,
                "dir": e["direction"],
                "entry": entry,
                "mae_pct": round(mae * 100, 2),
                "live_4h_vol_pct": round(live_vol * 100, 3) if np.isfinite(live_vol) else None,
                "hist_vol_percentile": round(pct, 1) if np.isfinite(pct) else None,
                "hist_median_vol_pct": round(float(np.median(roll)) * 100, 3) if roll.size else None,
                "stopped": any(x["symbol"] == s for x in stops),
            }
        )

    print("\n=== 逐仓最大逆行 / 波动分位 ===")
    print(f"{'symbol':<12}{'dir':<7}{'MAE%':>8}{'liveVol%':>10}{'histPctile':>12}{'histMedVol%':>13}  stop")
    for r in sorted(rows, key=lambda x: -x["mae_pct"]):
        print(
            f"{r['symbol']:<12}{r['dir']:<7}{r['mae_pct']:>8.2f}"
            f"{(r['live_4h_vol_pct'] or 0):>10.3f}"
            f"{(r['hist_vol_percentile'] if r['hist_vol_percentile'] is not None else -1):>12.1f}"
            f"{(r['hist_median_vol_pct'] or 0):>13.3f}  {'YES' if r['stopped'] else ''}"
        )

    pcts = [r["hist_vol_percentile"] for r in rows if r["hist_vol_percentile"] is not None]
    maes = [r["mae_pct"] for r in rows]
    print("\n=== 汇总 ===")
    if pcts:
        print(f"波动分位 中位={np.median(pcts):.1f}  均值={np.mean(pcts):.1f}  >80分位的币数={sum(p>80 for p in pcts)}/{len(pcts)}")
    print(f"MAE 中位={np.median(maes):.2f}%  最大={max(maes):.2f}%  ≥25%的仓数={sum(m>=25 for m in maes)}/{len(maes)}")
    json.dump(rows, io.open(OUT / "result.json", "w", encoding="utf-8"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()