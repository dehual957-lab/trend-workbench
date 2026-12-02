"""
Python (Freqtrade) vs TypeScript (work/trade-engine 实盘源码) 逐根信号 Parity 对账脚本。

直接通过 Node `--experimental-strip-types` 调用现役实盘源码：
  - evaluateChanTrendC1Signal (chan-trend-c1.ts)
  - evaluateChanPullbackP1Signal (chan-pullback-p1.ts)
  - evaluateChanMtfC4Signal (chan-mtf-c4.ts)
与 Python `chan_lab/signals_m2.py` 在 4 个跨分型代表币种（ETHUSDT, SOLUSDT, 1000PEPEUSDT, BNBUSDT）
最近 1.5 年全量 K 线上逐根比对信号时间、方向与止损价，输出 Jaccard / Precision / Recall 验收报告！
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
import pandas as pd

LAB_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = LAB_ROOT.parent.parent
STRAT_DIR = LAB_ROOT / "user_data" / "strategies"
DATA_FUT = LAB_ROOT / "user_data" / "data" / "binance" / "futures"
DATA_AUX = LAB_ROOT / "user_data" / "data" / "binance" / "aux_metrics"
EXISTING_CACHE = Path(
    r"C:\Users\Administrator\.t3\worktrees\trend-workbench\t3-445d78b5-a42c8557fb60994b\outputs\chan-research-cache"
)

sys.path.insert(0, str(STRAT_DIR))
from chan_lab.signals_m2 import compute_m2_signals_for_symbol, load_aux_tbr

TS_HARNESS = r"""
import fs from 'node:fs';
import { evaluateChanTrendC1Signal, DEFAULT_CHAN_TREND_C1_PARAMS } from './work/trade-engine/src/strategy/chan-trend-c1.ts';
import { evaluateChanPullbackP1Signal, DEFAULT_CHAN_PULLBACK_P1_PARAMS } from './work/trade-engine/src/strategy/chan-pullback-p1.ts';
import { evaluateChanMtfC4Signal, DEFAULT_CHAN_MTF_C4_PARAMS } from './work/trade-engine/src/strategy/chan-mtf-c4.ts';

const [cacheDir, symbol, startSecStr] = process.argv.slice(2);
const startSec = Number(startSecStr);

function loadKlines(fp) {
  const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
  return (raw.candles || raw).map(c => ({
    time: c.time,
    open: Number(c.open),
    high: Number(c.high),
    low: Number(c.low),
    close: Number(c.close),
    volume: Number(c.volume),
    takerBuyBaseVolume: c.takerBuyVolume !== undefined ? Number(c.takerBuyVolume) : undefined,
    closed: true,
  }));
}

const k4 = loadKlines(`${cacheDir}/${symbol}-4h.json`);
const k1 = loadKlines(`${cacheDir}/${symbol}-1h.json`);
const fundRaw = JSON.parse(fs.readFileSync(`${cacheDir}/${symbol}-funding.json`, 'utf8'));
const funds = (fundRaw.samples || []).map(x => ({ time: Number(x.time), bps: Number(x.bps) }));

const c1Sigs = [];
const p1Sigs = [];
for (let i = 320; i < k4.length; i++) {
  const bar = k4[i];
  if (bar.time < startSec) continue;
  const ms = bar.time * 1000;
  const slice = k4.slice(Math.max(0, i - 1300), i + 1);
  const r1 = evaluateChanTrendC1Signal({ symbol, closedBarTimeMs: ms, candles4h: slice, referencePrice: bar.close, params: DEFAULT_CHAN_TREND_C1_PARAMS });
  if (r1.hasSignal) c1Sigs.push([bar.time, r1.direction === 'LONG' ? 1 : -1, Number(r1.stopLoss.toFixed(6))]);
  const tbs4 = bar.volume > 0 && bar.takerBuyBaseVolume !== undefined ? Math.min(1, Math.max(0, bar.takerBuyBaseVolume / bar.volume)) : null;
  const r2 = evaluateChanPullbackP1Signal({ symbol, closedBarTimeMs: ms, candles4h: slice, referencePrice: bar.close, takerBuyShare: tbs4, params: DEFAULT_CHAN_PULLBACK_P1_PARAMS });
  if (r2.hasSignal) p1Sigs.push([bar.time, r2.direction === 'LONG' ? 1 : -1, Number(r2.stopLoss.toFixed(6))]);
}

const c4Sigs = [];
let fp = 0;
let p4 = -1;
const c4Start = Math.max(startSec, k1[Math.max(0, k1.length - 4500)].time);
for (let i = 120; i < k1.length; i++) {
  const bar = k1[i];
  if (bar.time < c4Start) continue;
  const closeMs = bar.time * 1000 + 3600_000;
  while (p4 + 1 < k4.length && k4[p4 + 1].time * 1000 + 14400_000 <= closeMs) p4++;
  while (fp < funds.length && funds[fp].time <= bar.time + 3600) fp++;
  const fBps = fp > 0 ? funds[fp - 1].bps : 0;
  const fMean = fp > 0 ? funds.slice(Math.max(0, fp - 3), fp).reduce((a, b) => a + b.bps, 0) / Math.min(3, fp) : 0;
  if (p4 < 220) continue;
  const s1 = k1.slice(Math.max(0, i - 700), i + 1);
  const s4 = k4.slice(Math.max(0, p4 - 1300), p4 + 1);
  const tbs1 = bar.volume > 0 && bar.takerBuyBaseVolume !== undefined ? Math.min(1, Math.max(0, bar.takerBuyBaseVolume / bar.volume)) : null;
  const r4 = evaluateChanMtfC4Signal({
    symbol,
    closedBarTimeMs: bar.time * 1000,
    candles1h: s1,
    candles4h: s4,
    referencePrice: bar.close,
    takerBuyShare1h: tbs1,
    fundingBps: fBps,
    fundingMeanBps: fMean,
    params: DEFAULT_CHAN_MTF_C4_PARAMS,
  });
  if (r4.hasSignal) c4Sigs.push([bar.time, r4.direction === 'LONG' ? 1 : -1, Number(r4.stopLoss.toFixed(6))]);
}

console.log(JSON.stringify({ symbol, c1: c1Sigs, p1: p1Sigs, c4: c4Sigs, c4Start }));
"""


def jaccard_stats(py_set: set[tuple[int, int]], ts_set: set[tuple[int, int]]) -> dict[str, float]:
    inter = len(py_set & ts_set)
    union = len(py_set | ts_set)
    j = inter / union if union > 0 else 1.0
    prec = inter / len(py_set) if len(py_set) > 0 else 1.0
    rec = inter / len(ts_set) if len(ts_set) > 0 else 1.0
    return {
        "py": len(py_set),
        "ts": len(ts_set),
        "both": inter,
        "only_py": len(py_set - ts_set),
        "only_ts": len(ts_set - py_set),
        "jaccard_pct": round(j * 100.0, 2),
        "precision_pct": round(prec * 100.0, 2),
        "recall_pct": round(rec * 100.0, 2),
    }


def main() -> None:
    symbols = ["ETHUSDT", "SOLUSDT", "1000PEPEUSDT", "BNBUSDT"]
    # Check 18 months window for 4h C1/P1, 6 months window for 1h C4
    start_sec = int(pd.Timestamp("2025-06-01T00:00:00Z").timestamp())

    with tempfile.NamedTemporaryFile("w", suffix=".ts", delete=False, encoding="utf-8", dir=str(REPO_ROOT)) as tf:
        tf.write(TS_HARNESS)
        harness_path = Path(tf.name)

    results = {}
    agg = {k: {"py": set(), "ts": set()} for k in ("c1", "p1", "c4")}
    try:
        for sym in symbols:
            base = sym[:-4]
            prefix = f"{base}_USDT_USDT"
            df_1h = pd.read_feather(DATA_FUT / f"{prefix}-1h-futures.feather")
            df_4h = pd.read_feather(DATA_FUT / f"{prefix}-4h-futures.feather")
            df_fund = pd.read_feather(DATA_FUT / f"{prefix}-1h-funding_rate.feather")
            tbr_1h = load_aux_tbr(DATA_AUX, sym, "1h", df_1h["date"])
            tbr_4h = load_aux_tbr(DATA_AUX, sym, "4h", df_4h["date"])

            py_res = compute_m2_signals_for_symbol(df_1h, df_4h, df_fund, tbr_1h, tbr_4h, compute_c4=True)

            proc = subprocess.run(
                ["node", "--experimental-strip-types", str(harness_path), str(EXISTING_CACHE), sym, str(start_sec)],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                check=True,
            )
            ts_data = json.loads(proc.stdout.strip().splitlines()[-1])
            c4_start = int(ts_data["c4Start"])

            d4 = py_res.df_4h
            t4 = (d4["date"].astype("int64") // 10**9).to_numpy()
            py_c1 = {(int(t4[i]), int(d4["c1_dir"].iloc[i])) for i in range(len(d4)) if t4[i] >= start_sec and d4["c1_dir"].iloc[i] != 0}
            py_p1 = {(int(t4[i]), int(d4["p1_dir"].iloc[i])) for i in range(len(d4)) if t4[i] >= start_sec and d4["p1_dir"].iloc[i] != 0}

            d1 = py_res.df_1h
            t1 = (d1["date"].astype("int64") // 10**9).to_numpy()
            py_c4 = {(int(t1[i]), int(d1["c4_dir"].iloc[i])) for i in range(len(d1)) if t1[i] >= c4_start and d1["c4_dir"].iloc[i] != 0}

            ts_c1 = {(int(x[0]), int(x[1])) for x in ts_data["c1"]}
            ts_p1 = {(int(x[0]), int(x[1])) for x in ts_data["p1"]}
            ts_c4 = {(int(x[0]), int(x[1])) for x in ts_data["c4"]}

            results[sym] = {
                "c1": jaccard_stats(py_c1, ts_c1),
                "p1": jaccard_stats(py_p1, ts_p1),
                "c4": jaccard_stats(py_c4, ts_c4),
            }
            for k, ps, ts in [("c1", py_c1, ts_c1), ("p1", py_p1, ts_p1), ("c4", py_c4, ts_c4)]:
                agg[k]["py"].update((sym, a, b) for a, b in ps)
                agg[k]["ts"].update((sym, a, b) for a, b in ts)
            print(f"[{sym:12s}] C1={results[sym]['c1']['jaccard_pct']}% ({results[sym]['c1']['both']}/{results[sym]['c1']['ts']}) | "
                  f"P1={results[sym]['p1']['jaccard_pct']}% ({results[sym]['p1']['both']}/{results[sym]['p1']['ts']}) | "
                  f"C4={results[sym]['c4']['jaccard_pct']}% ({results[sym]['c4']['both']}/{results[sym]['c4']['ts']})")
    finally:
        harness_path.unlink(missing_ok=True)

    summary = {k: jaccard_stats(agg[k]["py"], agg[k]["ts"]) for k in ("c1", "p1", "c4")}
    print("\n=== TOTAL PARITY SUMMARY (Python Freqtrade vs TypeScript Live Engine) ===")
    for k in ("c1", "p1", "c4"):
        s = summary[k]
        print(f"  {k.upper()}: Jaccard={s['jaccard_pct']}% | Precision={s['precision_pct']}% | Recall={s['recall_pct']}% "
              f"(py={s['py']}, ts={s['ts']}, both={s['both']}, only_py={s['only_py']}, only_ts={s['only_ts']})")

    out = LAB_ROOT / "user_data" / "parity_report.json"
    out.write_text(json.dumps({"per_symbol": results, "total": summary}, indent=2), encoding="utf-8")
    print(f"Saved -> {out}")


if __name__ == "__main__":
    main()
