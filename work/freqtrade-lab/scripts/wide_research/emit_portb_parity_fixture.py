#!/usr/bin/env python
"""
生成 Python→TypeScript 的 PORT_B_2000 权威黄金夹具（多分段版）。

背景
----
旧夹具 `work/trade-engine/tests/fixtures/wide-portb-parity.json` 只有 6 个截面、
0 个退市样本，且没有入库的生成脚本——无法复现、无法证明它出自 Python 参照实现。
本脚本以 `exp_portfolio_blind_audit.py::build_leg_targets_matrix()` 为唯一权威实现，
生成覆盖「正常 / >24 槽溢出 / 退市 is_last / topN 流动性边界」四类场景的分段夹具。

为什么要分段切片
----------------
TS 侧 `computeWidePortfolioStep` 的腿 A/腿 B 都有「持仓退出/缓冲区」状态，
必须从同一初始状态（空仓）逐根重放才能严格对齐。因此每个场景各切一片独立窗口：
Python 与 TS 都从切片起点以空仓起算，切片内步进，天然对齐。

切片保真
--------
- vol_7d/vol_14d 由 close 现算（rolling 42/84），保留 260 根预热即可得到与全量一致的值；
- vol_rank / qv_30d / age_bars / is_last 直接取面板预计算列并原样切片（TS 显式接收）；
- 仅保留场景窗口内出现过非零目标的币种，保证切片与全量在该窗口内的决策一致。

运行
----
    python -I work/freqtrade-lab/scripts/wide_research/emit_portb_parity_fixture.py

输出覆盖 `work/trade-engine/tests/fixtures/wide-portb-parity.json`。
验证：`node --experimental-strip-types --test tests/wide-parity.test.ts`（误差 < 1e-6）。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

SCRIPT_DIR = Path(__file__).resolve().parent
WORK_ROOT = SCRIPT_DIR.parents[2]  # work/
sys.path.insert(0, str(SCRIPT_DIR))

from exp_leg2_xs_rotation_v2 import load_clean_xs_data  # noqa: E402
from exp_portfolio_blind_audit import build_leg_targets_matrix  # noqa: E402

FIXTURE_PATH = WORK_ROOT / "trade-engine" / "tests" / "fixtures" / "wide-portb-parity.json"

# 与 TS `DEFAULT_WIDE_PORTFOLIO_PARAMS` 严格一致
LEG_A = dict(max_positions=15, max_gross=0.9, max_net=0.45)
LEG_B = dict(k_per_side=5, max_gross=0.8, max_net=0.0)
LEG_A_WEIGHT = 0.65
LEG_B_WEIGHT = 0.35
TOP_N = 120
MIN_DAILY_VOL = 10e6

WARMUP_BARS = 300
FORWARD_BARS = 40
MAX_SYMBOLS = 80
MIN_STEPS = 8


def _num_array(row: np.ndarray) -> list[float | None]:
    return [None if not np.isfinite(v) else float(v) for v in row]


def _slice_xs(xs: dict[str, Any], sym_idx: list[int], t0: int, t1: int) -> dict[str, Any]:
    keys = ["open", "high", "low", "close", "funding", "qv_30d", "vol_rank", "is_last", "age_bars"]
    out: dict[str, Any] = {
        "grid": xs["grid"][t0:t1],
        "symbols": [xs["symbols"][j] for j in sym_idx],
    }
    for key in keys:
        out[key] = xs[key][t0:t1, :][:, sym_idx]
    _recompute_derived(out)
    return out


def _recompute_derived(out: dict[str, Any]) -> None:
    """
    在切片内重算 vol_7d / vol_14d / vol_30d / mom_30d / fund_7d。

    为什么不能直接切全历史的预计算列：
    TS 侧 `computeWidePortfolioStep` 是从切片里的 close 现算这些因子的。
    如果 Python 用全历史预计算值，切片前 180 根会出现「Python 有因子、TS 还没有」的错位，
    legB 在切片起点就能选出 10 个标的而 TS 一个都没有。必须在同一切片上按同一公式现算。

    公式与 `exp_leg2_xs_rotation_v2.load_clean_xs_data()` 保持一致（见该文件 76-103 行）。
    """
    grid = out["grid"]
    symbols = out["symbols"]
    close_df = pd.DataFrame(out["close"], columns=symbols, index=grid)
    fund_df = pd.DataFrame(out["funding"], columns=symbols, index=grid)

    ret = close_df.pct_change(1, fill_method=None)
    vol_7d = ret.rolling(42, min_periods=24).std()
    vol_14d = ret.rolling(84, min_periods=42).std()
    vol_30d = ret.rolling(180, min_periods=60).std()
    log_c = np.log(close_df.replace(0, np.nan))
    mom_30d = (log_c - log_c.shift(180)) / (vol_30d * np.sqrt(180.0) + 1e-9)
    fund_7d = fund_df.rolling(42, min_periods=12).sum()

    out["vol_7d"] = vol_7d.to_numpy(np.float64)
    out["vol_14d"] = vol_14d.to_numpy(np.float64)
    out["vol_30d"] = vol_30d.to_numpy(np.float64)
    out["mom_30d"] = mom_30d.to_numpy(np.float64)
    out["fund_7d"] = fund_7d.to_numpy(np.float64)


def _build_matrices(xs_slice: dict[str, Any], leg_b_k: int = 5) -> tuple[np.ndarray, np.ndarray]:
    leg_a = build_leg_targets_matrix(
        xs_slice,
        leg_type="TSMOM_ENSEMBLE_12H",
        top_n=TOP_N,
        min_daily_vol=MIN_DAILY_VOL,
        **LEG_A,
    )
    leg_b_params = dict(LEG_B)
    leg_b_params["k_per_side"] = leg_b_k
    leg_b = build_leg_targets_matrix(
        xs_slice,
        leg_type="XS_MOM30_48H",
        top_n=TOP_N,
        min_daily_vol=MIN_DAILY_VOL,
        **leg_b_params,
    )
    return leg_a, leg_b


def _weights_dict(symbols: list[str], row: np.ndarray, decimals: int = 12) -> dict[str, float]:
    out: dict[str, float] = {}
    for j, symbol in enumerate(symbols):
        value = float(row[j])
        if not np.isfinite(value) or abs(value) <= 1e-15:
            continue
        out[symbol] = round(value, decimals)
    return out


def _pick_symbols(xs: dict[str, Any], t0: int, t1: int, combined: np.ndarray, is_last: np.ndarray) -> list[int]:
    """窗口内出现过非零目标、或发生退市、或接近 topN 边界的币种。"""
    window = combined[t0:t1, :]
    touched = np.any(np.abs(window) > 1e-15, axis=0)
    magnitude = np.abs(window).sum(axis=0)
    last_transition = np.any(is_last[t0:t1, :], axis=0)
    rank_window = xs["vol_rank"][t0:t1, :]
    near_boundary = np.any((rank_window >= TOP_N - 5) & (rank_window <= TOP_N + 5), axis=0) & touched

    candidates = np.flatnonzero(touched | last_transition)
    if candidates.size > MAX_SYMBOLS:
        order = candidates[np.argsort(-magnitude[candidates])]
        keep = set(order[: MAX_SYMBOLS - 6].tolist())
        # 强制保留退市样本与 topN 边界样本，否则四类场景会退化成「只有正常样本」
        keep.update(np.flatnonzero(last_transition).tolist()[:3])
        keep.update(np.flatnonzero(near_boundary).tolist()[:3])
        candidates = np.array(sorted(keep), dtype=int)
    return candidates.tolist()


def _find_scenarios(xs: dict[str, Any], leg_a: np.ndarray, leg_b: np.ndarray, combined: np.ndarray) -> list[dict[str, Any]]:
    grid = xs["grid"]
    is_last = xs["is_last"]
    nonzero_count = np.count_nonzero(np.abs(combined) > 1e-15, axis=1)

    # 溢出样本很稀有，必须在全历史范围内找；其余场景同样不设人为起点
    start_floor = int(grid.searchsorted(pd.Timestamp("2023-06-01 00:00:00+00:00")))
    end_ceiling = len(grid) - FORWARD_BARS - 5

    def first_bar(predicate) -> int | None:
        for t in range(max(start_floor, WARMUP_BARS), end_ceiling):
            if predicate(t):
                return t
        return None

    scenarios: list[dict[str, Any]] = []

    normal_t = first_bar(lambda t: nonzero_count[t] >= 8 and not is_last[t].any())
    if normal_t is not None:
        scenarios.append({"name": "normal", "bar": normal_t})

    overflow_t = first_bar(lambda t: nonzero_count[t] > 24)
    if overflow_t is not None:
        scenarios.append({"name": "overflow_gt_24_slots", "bar": overflow_t})

    def has_delisting(t: int) -> bool:
        if not is_last[t].any():
            return False
        return bool(np.any(np.abs(combined[t][is_last[t]]) > 1e-15) or np.count_nonzero(np.abs(combined[t]) > 1e-15) > 0)

    delist_t = first_bar(has_delisting)
    if delist_t is not None:
        scenarios.append({"name": "delisting_is_last", "bar": delist_t})

    def near_topn(t: int) -> bool:
        rank_row = xs["vol_rank"][t]
        mask = (rank_row >= TOP_N - 3) & (rank_row <= TOP_N + 3) & (np.abs(combined[t]) > 1e-15)
        return bool(mask.any())

    boundary_t = first_bar(near_topn)
    if boundary_t is not None:
        scenarios.append({"name": "topn_liquidity_boundary", "bar": boundary_t})

    return scenarios


def _emit_segment(
    xs: dict[str, Any],
    name: str,
    center: int,
    combined_full: np.ndarray,
    leg_b_k: int = 5,
) -> dict[str, Any] | None:
    grid = xs["grid"]
    t0 = max(0, center - WARMUP_BARS)
    t1 = min(len(grid), center + FORWARD_BARS)
    sym_idx = _pick_symbols(xs, t0, t1, combined_full, xs["is_last"])
    if len(sym_idx) < 6:
        return None

    slice_xs = _slice_xs(xs, sym_idx, t0, t1)
    leg_a, leg_b = _build_matrices(slice_xs, leg_b_k=leg_b_k)
    combined = LEG_A_WEIGHT * leg_a + LEG_B_WEIGHT * leg_b
    symbols = slice_xs["symbols"]

    # 权威实现的 start_idx = searchsorted(2023-01-01)。切片起点晚于该日期时为 0，
    # 即「空仓起算」；若切片起点更早，则必须从 start_idx 开始重放，避免状态错位。
    start_idx = int(slice_xs["grid"].searchsorted(pd.Timestamp("2023-01-01 00:00:00+00:00")))

    # 只输出场景中心附近的一段连续 rebalance 步，并用「上一根 rebalance 的目标权重」播种，
    # 既保证状态严格连续，又把步数压到 ~10/段（全量重放会让单测跑 30s）。
    rel_center = center - t0
    emit_lo = max(start_idx, rel_center - 18)
    emit_hi = rel_center + 30
    first_emit = None
    for i in range(start_idx, len(slice_xs["grid"])):
        if (i - start_idx) % 3 == 0 and emit_lo <= i <= emit_hi:
            first_emit = i
            break
    if first_emit is None:
        return None
    seed_idx = first_emit - 3
    initial_leg_a = _weights_dict(symbols, leg_a[seed_idx]) if seed_idx >= start_idx else {}
    initial_leg_b = _weights_dict(symbols, leg_b[seed_idx]) if seed_idx >= start_idx else {}

    steps: list[dict[str, Any]] = []
    for i in range(first_emit, min(len(slice_xs["grid"]), emit_hi + 1)):
        if (i - start_idx) % 3 != 0:
            continue
        steps.append(
            {
                "barIndex": i,
                "timestamp": slice_xs["grid"][i].isoformat(),
                "rebalanceLegB": (i - start_idx) % 12 == 0,
                "legAWeights": _weights_dict(symbols, leg_a[i]),
                "legBWeights": _weights_dict(symbols, leg_b[i]),
                "combinedWeights": _weights_dict(symbols, combined[i]),
            }
        )
    if len(steps) < MIN_STEPS:
        return None

    arrays: dict[str, Any] = {}
    for target, source in [
        ("close", "close"),
        ("high", "high"),
        ("low", "low"),
        ("qv30d", "qv_30d"),
        ("ageBars", "age_bars"),
        ("volRank", "vol_rank"),
    ]:
        arrays[target] = {symbol: _num_array(slice_xs[source][:, j]) for j, symbol in enumerate(symbols)}
    arrays["isLast"] = {
        symbol: [bool(v) for v in slice_xs["is_last"][:, j]] for j, symbol in enumerate(symbols)
    }

    return {
        "name": name,
        "legBKPerSide": leg_b_k,
        "warmupBars": center - t0,
        "symbols": symbols,
        "timestamps": [ts.isoformat() for ts in slice_xs["grid"]],
        "initialLegAWeights": initial_leg_a,
        "initialLegBWeights": initial_leg_b,
        **arrays,
        "steps": steps,
    }


def _attach_age_bars(xs: dict[str, Any]) -> None:
    from exp_leg2_xs_rotation_v2 import PANEL_DIR

    age_df = pd.read_parquet(PANEL_DIR / "age_bars.parquet")
    age_df = age_df.reindex(index=xs["grid"], columns=xs["symbols"])
    xs["age_bars"] = age_df.to_numpy(np.float64)


def main() -> None:
    xs = load_clean_xs_data()
    _attach_age_bars(xs)
    leg_a, leg_b = _build_matrices(xs)
    combined = LEG_A_WEIGHT * leg_a + LEG_B_WEIGHT * leg_b
    scenarios = _find_scenarios(xs, leg_a, leg_b, combined)

    # 全历史下 15+5+5=25 的上限从未被触发（最大恰好 24）。为覆盖「>24 溢出」这一 regime，
    # 额外生成一个 legB k_per_side=6（上限 15+12=27）的参数变体段，并在夹具里显式标注参数，
    # 由 TS 侧按段参数重放。这不是默认生产参数，只用于覆盖组合截断的边界行为。
    if not any(sc["name"].startswith("overflow") for sc in scenarios):
        leg_b6 = build_leg_targets_matrix(
            xs,
            leg_type="XS_MOM30_48H",
            top_n=TOP_N,
            min_daily_vol=MIN_DAILY_VOL,
            k_per_side=6,
            max_gross=LEG_B["max_gross"],
            max_net=LEG_B["max_net"],
        )
        combined6 = LEG_A_WEIGHT * leg_a + LEG_B_WEIGHT * leg_b6
        nz6 = np.count_nonzero(np.abs(combined6) > 1e-15, axis=1)
        for t in range(WARMUP_BARS, len(xs["grid"]) - FORWARD_BARS - 5):
            if nz6[t] > 24:
                scenarios.append({"name": "overflow_gt_24_slots", "bar": int(t), "leg_b_k": 6})
                break

    nz = np.count_nonzero(np.abs(combined) > 1e-15, axis=1)
    print(f"[emit] 全历史最大非零权重数={int(nz.max())} 中位={int(np.median(nz))}")
    print(f"[emit] 场景: {[(s['name'], int(s['bar'])) for s in scenarios]}")

    segments: list[dict[str, Any]] = []
    for scenario in scenarios:
        segment = _emit_segment(
            xs,
            scenario["name"],
            int(scenario["bar"]),
            combined,
            leg_b_k=int(scenario.get("leg_b_k", 5)),
        )
        if segment is None:
            print(f"[emit] 跳过 {scenario['name']}（窗口内有效标的面不足或步数不足）")
            continue
        steps = segment["steps"]
        overflow = max(len(step["combinedWeights"]) for step in steps)
        latest_is_last = any(v for symbol in segment["symbols"] for v in segment["isLast"][symbol])
        print(
            f"[emit] 段 {segment['name']}: symbols={len(segment['symbols'])} steps={len(steps)} "
            f"maxNonzero={overflow} hasIsLast={latest_is_last}"
        )
        segments.append(segment)

    if not segments:
        raise SystemExit("未生成任何分段，检查面板日期范围")

    fixture = {
        "description": (
            "Python-to-TypeScript exact parity golden fixture for PORT_B_2000 "
            "(TSMOM_ENSEMBLE 65% + XS_MOM30 35%). Generated by "
            "work/freqtrade-lab/scripts/wide_research/emit_portb_parity_fixture.py"
        ),
        "generator": "emit_portb_parity_fixture.py",
        "params": {
            "legA": LEG_A,
            "legB": LEG_B,
            "legAWeight": LEG_A_WEIGHT,
            "legBWeight": LEG_B_WEIGHT,
            "topN": TOP_N,
            "minDailyVol": MIN_DAILY_VOL,
        },
        "segments": segments,
    }
    FIXTURE_PATH.write_text(json.dumps(fixture, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    size_mb = FIXTURE_PATH.stat().st_size / 1e6
    print(f"[emit] 写入 {FIXTURE_PATH} ({size_mb:.2f} MB, {len(segments)} 段)")


if __name__ == "__main__":
    main()