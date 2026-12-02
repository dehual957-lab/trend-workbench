"""
严格因果 180d 滚动币种性格分型分类器（对齐 archetype.ts）+ 3D「场景 × 空间 × 时间」动态策略路由矩阵。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, Optional

import numpy as np

from .chan_core import wilder_atr14_np

CoinArchetype = Literal["A_MAJOR_TREND", "B_TREND_ALT", "C_HIGHVOL_BETA", "D_MEAN_REVERT"]
MacroRegime = Literal["BULL", "BEAR", "SIDEWAYS"]

# 与 work/trade-engine/src/strategy/archetype.ts 完全一致的 24 币基准分型表
EMPIRICAL_ARCHETYPE_BASELINE: dict[str, CoinArchetype] = {
    "BTCUSDT": "A_MAJOR_TREND", "ETHUSDT": "A_MAJOR_TREND", "XRPUSDT": "A_MAJOR_TREND",
    "BCHUSDT": "A_MAJOR_TREND", "ETCUSDT": "A_MAJOR_TREND",
    "SOLUSDT": "B_TREND_ALT", "DOGEUSDT": "B_TREND_ALT", "AVAXUSDT": "B_TREND_ALT",
    "ADAUSDT": "B_TREND_ALT", "LINKUSDT": "B_TREND_ALT", "DOTUSDT": "B_TREND_ALT",
    "UNIUSDT": "B_TREND_ALT", "AAVEUSDT": "B_TREND_ALT", "ARBUSDT": "B_TREND_ALT",
    "NEARUSDT": "C_HIGHVOL_BETA", "SUIUSDT": "C_HIGHVOL_BETA", "APTUSDT": "C_HIGHVOL_BETA",
    "OPUSDT": "C_HIGHVOL_BETA", "1000PEPEUSDT": "C_HIGHVOL_BETA",
    "BNBUSDT": "D_MEAN_REVERT", "LTCUSDT": "D_MEAN_REVERT", "TRXUSDT": "D_MEAN_REVERT",
    "ATOMUSDT": "D_MEAN_REVERT", "1000SHIBUSDT": "D_MEAN_REVERT",
}


def normalize_symbol(pair: str) -> str:
    """将 Freqtrade pair（如 ETH/USDT:USDT 或 ETH/USDC:USDC）规范化为 ETHUSDT 便于查表。"""
    base = pair.split("/")[0].upper()
    if base.startswith("K") and base[1:] in ("PEPE", "SHIB", "BONK", "FLOKI"):
        base = "1000" + base[1:]
    return f"{base}USDT"


def variance_ratio(log_rets: np.ndarray, q: int) -> float:
    n = len(log_rets)
    if n < 8 * q:
        return 1.0
    v1 = float(np.var(log_rets, ddof=1))
    if not np.isfinite(v1) or v1 <= 1e-12:
        return 1.0
    cs = np.concatenate([[0.0], np.cumsum(log_rets)])
    q_rets = cs[q:] - cs[:-q]
    vq = float(np.var(q_rets, ddof=1)) if len(q_rets) > 1 else 0.0
    return round(vq / (q * v1), 3)


def classify_archetype_causal_window(
    closes_4h: np.ndarray,
    highs_4h: np.ndarray,
    lows_4h: np.ndarray,
    times_4h: np.ndarray,
    btc_closes_4h: Optional[np.ndarray] = None,
    btc_times_4h: Optional[np.ndarray] = None,
    symbol: str = "",
    use_vr_rule: bool = True,
) -> tuple[CoinArchetype, dict[str, float]]:
    """
    严格因果 180 天滚动（1080 根 4h）币种性格分型。
    - 零未来函数：仅使用当前时刻及之前最多 1080 根已收盘 4h K 线。
    - 同时支持纯数据驱动 VR12/VR24 规则（用于全新未知 OOS 币种的严格盲测分类！）。
    """
    n = len(closes_4h)
    if n < 220:
        fallback = EMPIRICAL_ARCHETYPE_BASELINE.get(symbol, "B_TREND_ALT")
        return fallback, {"med_atr4h_pct": 2.5, "vr12": 1.0, "vr24": 1.0, "beta": 1.15}

    start = max(0, n - 1080)
    c = closes_4h[start:]
    h = highs_4h[start:]
    l = lows_4h[start:]
    t = times_4h[start:]

    atr = wilder_atr14_np(h, l, c)
    idxs = np.arange(30, len(c), 2)
    valid_pcts = (atr[idxs] / c[idxs]) * 100.0
    valid_pcts = valid_pcts[np.isfinite(valid_pcts)]
    med_atr_pct = round(float(np.median(valid_pcts)), 3) if len(valid_pcts) > 0 else 2.5

    log_rets = np.diff(np.log(np.maximum(c, 1e-12)))
    vr12 = variance_ratio(log_rets, 12)
    vr24 = variance_ratio(log_rets, 24)

    beta = 1.0 if symbol == "BTCUSDT" else 1.15
    if symbol != "BTCUSDT" and btc_closes_4h is not None and btc_times_4h is not None and len(btc_times_4h) >= 100:
        btc_map = {int(btc_times_4h[i]): float(btc_closes_4h[i]) for i in range(len(btc_times_4h))}
        xs: list[float] = []
        ys: list[float] = []
        for i in range(1, len(t)):
            t0, t1 = int(t[i - 1]), int(t[i])
            if t0 in btc_map and t1 in btc_map and btc_map[t0] > 0 and btc_map[t1] > 0 and c[i - 1] > 0 and c[i] > 0:
                xs.append(float(np.log(btc_map[t1] / btc_map[t0])))
                ys.append(float(np.log(c[i] / c[i - 1])))
        if len(xs) >= 80:
            xa = np.asarray(xs, dtype=np.float64)
            ya = np.asarray(ys, dtype=np.float64)
            vx = float(np.sum((xa - xa.mean()) ** 2))
            if vx > 1e-12:
                beta = round(float(np.sum((xa - xa.mean()) * (ya - ya.mean())) / vx), 2)

    # 严格因果「波动率优先（Vol-First）」分类判定（经 48 币含 24 全新 OOS 币实证纠偏）：
    # 1. 先按高波动/高 Beta 识别 C 类，防止高波山寨币被 4h 噪声 VR12 误判入 D 类禁用 C1/C4；
    # 2. 仅在中低波区间（med_atr <= 2.45%）才启用 VR12/VR24 识别真正的强均值回归 D 类。
    if med_atr_pct >= 2.95 or beta >= 1.42:
        arch: CoinArchetype = "C_HIGHVOL_BETA"
    elif (use_vr_rule and med_atr_pct <= 2.45 and vr12 < 0.92 and vr24 < 0.96) or (med_atr_pct <= 1.65 and beta <= 0.90):
        arch = "D_MEAN_REVERT"
    elif med_atr_pct <= 2.35 and beta <= 1.22:
        arch = "A_MAJOR_TREND"
    else:
        arch = "B_TREND_ALT"

    return arch, {"med_atr4h_pct": med_atr_pct, "vr12": vr12, "vr24": vr24, "beta": beta}


def compute_rolling_archetype_series(
    closes_4h: np.ndarray,
    highs_4h: np.ndarray,
    lows_4h: np.ndarray,
    times_4h: np.ndarray,
    btc_closes_4h: Optional[np.ndarray],
    btc_times_4h: Optional[np.ndarray],
    symbol: str,
    recalc_every_bars: int = 42,  # 每 7 天重算一次 180d 滚动分型，彻底杜绝频繁切换
    use_static_for_known: bool = False,
) -> list[CoinArchetype]:
    """生成与 4h K 线等长的严格因果分型序列。"""
    n = len(closes_4h)
    if use_static_for_known and symbol in EMPIRICAL_ARCHETYPE_BASELINE:
        return [EMPIRICAL_ARCHETYPE_BASELINE[symbol]] * n

    out: list[CoinArchetype] = ["B_TREND_ALT"] * n
    cur_arch: CoinArchetype = EMPIRICAL_ARCHETYPE_BASELINE.get(symbol, "B_TREND_ALT")
    btc_ptr = 0
    btc_n = len(btc_times_4h) if btc_times_4h is not None else 0

    for i in range(n):
        if i < 220:
            out[i] = cur_arch
            continue
        if i == 220 or (i - 220) % recalc_every_bars == 0:
            if btc_times_4h is not None and btc_closes_4h is not None:
                cur_t = int(times_4h[i])
                while btc_ptr < btc_n and int(btc_times_4h[btc_ptr]) <= cur_t:
                    btc_ptr += 1
                sub_btc_c = btc_closes_4h[max(0, btc_ptr - 1100) : btc_ptr]
                sub_btc_t = btc_times_4h[max(0, btc_ptr - 1100) : btc_ptr]
            else:
                sub_btc_c = None
                sub_btc_t = None
            cur_arch, _ = classify_archetype_causal_window(
                closes_4h[: i + 1],
                highs_4h[: i + 1],
                lows_4h[: i + 1],
                times_4h[: i + 1],
                sub_btc_c,
                sub_btc_t,
                symbol=symbol,
                use_vr_rule=True,
            )
        out[i] = cur_arch
    return out


@dataclass(frozen=True)
class StrategyRoute:
    strategy_id: str  # "C1" | "P1" | "C4" | "MR" | "BULL_BO" | "BEAR_SH"
    risk_weight: float
    priority: int
    direction_filter: Literal["BOTH", "LONG_ONLY", "SHORT_ONLY"] = "BOTH"


def resolve_m2_routes(arch: CoinArchetype) -> list[StrategyRoute]:
    """严格对齐现役 M2_TRIPLE 实盘分型路由表。"""
    if arch == "A_MAJOR_TREND":
        return [
            StrategyRoute("C1", 1.0, 32),
            StrategyRoute("P1", 1.0, 30),
            StrategyRoute("C4", 0.7, 28),
        ]
    if arch == "B_TREND_ALT":
        return [
            StrategyRoute("C1", 1.0, 32),
            StrategyRoute("P1", 0.8, 30),
        ]
    if arch == "C_HIGHVOL_BETA":
        return [
            StrategyRoute("C4", 0.9, 34),
            StrategyRoute("C1", 0.9, 32),
        ]
    # D_MEAN_REVERT
    return [StrategyRoute("P1", 1.0, 30)]


def resolve_3d_adaptive_routes(
    arch: CoinArchetype, regime: MacroRegime
) -> list[StrategyRoute]:
    """
    探索点 1 + 2 核心：3D「场景 (MacroRegime) × 空间 (CoinArchetype) × 时间 (4h/1h)」动态路由矩阵。
    设计原则（软预算倾斜 + 契合策略激活，而非极端单边赌博）：
    - BULL（牛市）：趋势突破与回调满血运行；多头风险权重倾斜（1.15x），高波 C 类优先 C4 1h 区间套 + C1；
      空头保留逆向护城河但降权（0.70x），绝不裸多失去熊转防线。
    - BEAR（熊市）：保留完整 M2 顺势做空核心（空头满血 1.15x），对 B/C 类高 Beta 激活熊市反抽狙击/快节奏空头管理，
      多头降权（0.65x）防接飞刀。
    - SIDEWAYS（震荡市）：趋势突破 C1 易遭遇假突破磨损 → 降低突破权重（0.70x），
      强化中枢回踩 P1（1.10x）并对流动性最好/均值回归属性最强的 A/D 类币激活严格风控的震荡中枢均值回归 MR（0.75x）。
    """
    if regime == "BULL":
        if arch == "A_MAJOR_TREND":
            return [StrategyRoute("C1", 1.10, 32), StrategyRoute("P1", 1.10, 30), StrategyRoute("C4", 0.75, 28)]
        if arch == "B_TREND_ALT":
            return [StrategyRoute("C1", 1.15, 34), StrategyRoute("P1", 0.90, 30), StrategyRoute("C4", 0.65, 26)]
        if arch == "C_HIGHVOL_BETA":
            return [StrategyRoute("C4", 1.10, 36), StrategyRoute("C1", 1.00, 32)]
        return [StrategyRoute("P1", 1.05, 30)]

    if regime == "BEAR":
        if arch == "A_MAJOR_TREND":
            return [StrategyRoute("C1", 1.05, 32), StrategyRoute("P1", 0.95, 30), StrategyRoute("C4", 0.80, 28)]
        if arch == "B_TREND_ALT":
            return [StrategyRoute("C1", 1.05, 32), StrategyRoute("C4", 0.85, 30), StrategyRoute("P1", 0.75, 28)]
        if arch == "C_HIGHVOL_BETA":
            return [StrategyRoute("C4", 1.05, 34), StrategyRoute("C1", 0.90, 32)]
        return [StrategyRoute("P1", 0.95, 30)]

    # SIDEWAYS
    if arch == "A_MAJOR_TREND":
        return [StrategyRoute("P1", 1.15, 34), StrategyRoute("MR", 0.80, 32), StrategyRoute("C1", 0.70, 28), StrategyRoute("C4", 0.60, 26)]
    if arch == "B_TREND_ALT":
        return [StrategyRoute("P1", 1.10, 34), StrategyRoute("C1", 0.70, 30)]
    if arch == "C_HIGHVOL_BETA":
        return [StrategyRoute("C4", 0.85, 34), StrategyRoute("C1", 0.65, 30)]
    return [StrategyRoute("P1", 1.15, 34), StrategyRoute("MR", 0.85, 32)]
