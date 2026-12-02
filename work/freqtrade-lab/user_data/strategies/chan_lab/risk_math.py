"""
定量资金扩容、杠杆与爆仓风险、平方根市场冲击容量曲线及统计学防过拟合检验（DSR / CSCV-PBO / Stationary Block Bootstrap）。
"""

from __future__ import annotations

import itertools
import math
from typing import Any

import numpy as np
from scipy.stats import kurtosis, norm, skew


def annualized_sharpe(daily_returns: np.ndarray, periods_per_year: float = 365.0) -> float:
    r = np.asarray(daily_returns, dtype=np.float64)
    r = r[np.isfinite(r)]
    if len(r) < 10:
        return 0.0
    sd = float(np.std(r, ddof=1))
    if sd <= 1e-12:
        return 0.0
    return float(np.mean(r) / sd * math.sqrt(periods_per_year))


def deflated_sharpe_ratio(
    daily_returns: np.ndarray,
    n_trials: int = 50,
    periods_per_year: float = 365.0,
) -> dict[str, float]:
    """
    Bailey & Lopez de Prado (2014) Deflated Sharpe Ratio (DSR)。
    精确计入样本长度 T、偏度 γ3、超额峰度 γ4 以及多重试验次数 N。
    """
    r = np.asarray(daily_returns, dtype=np.float64)
    r = r[np.isfinite(r)]
    t = len(r)
    if t < 30:
        return {"sr_ann": 0.0, "sr_daily": 0.0, "sr_star_daily": 0.0, "dsr": 0.0, "skew": 0.0, "kurt": 3.0}

    sd = float(np.std(r, ddof=1))
    sr_daily = float(np.mean(r) / sd) if sd > 1e-12 else 0.0
    sr_ann = sr_daily * math.sqrt(periods_per_year)
    g3 = float(skew(r, bias=False))
    g4 = float(kurtosis(r, fisher=False, bias=False))  # non-excess kurtosis (normal = 3)

    # Expected maximum Sharpe across N independent standard-normal trials (Euler-Mascheroni approx)
    euler_gamma = 0.5772156649015329
    if n_trials <= 1:
        sr_star_daily = 0.0
    else:
        z1 = float(norm.ppf(1.0 - 1.0 / n_trials))
        z2 = float(norm.ppf(1.0 - 1.0 / (n_trials * math.e)))
        sr_star_daily = ((1.0 - euler_gamma) * z1 + euler_gamma * z2) / math.sqrt(t)

    denom_inner = 1.0 - g3 * sr_daily + ((g4 - 1.0) / 4.0) * (sr_daily ** 2)
    denom = math.sqrt(max(1e-9, denom_inner) / max(1, t - 1))
    z_stat = (sr_daily - sr_star_daily) / denom
    dsr = float(norm.cdf(z_stat))
    return {
        "sr_ann": round(sr_ann, 4),
        "sr_daily": round(sr_daily, 5),
        "sr_star_ann": round(sr_star_daily * math.sqrt(periods_per_year), 4),
        "dsr": round(dsr, 4),
        "skew": round(g3, 3),
        "kurt": round(g4, 3),
    }


def cscv_pbo(returns_matrix: np.ndarray, n_blocks: int = 12) -> dict[str, float]:
    """
    Combinatorially Symmetric Cross-Validation (CSCV) Probability of Backtest Overfitting (PBO).
    returns_matrix: shape (T, M), T time steps, M candidate strategy variants.
    """
    mat = np.asarray(returns_matrix, dtype=np.float64)
    t_len, m_models = mat.shape
    if m_models < 2 or t_len < n_blocks * 10:
        return {"pbo": 0.5, "median_logit": 0.0, "n_combos": 0}
    if n_blocks % 2 != 0:
        n_blocks -= 1

    block_size = t_len // n_blocks
    blocks = [mat[i * block_size : (i + 1) * block_size, :] for i in range(n_blocks)]
    half = n_blocks // 2
    all_idx = list(range(n_blocks))
    logits: list[float] = []

    for is_idx in itertools.combinations(all_idx, half):
        is_set = set(is_idx)
        oos_idx = [i for i in all_idx if i not in is_set]
        is_mat = np.vstack([blocks[i] for i in is_idx])
        oos_mat = np.vstack([blocks[i] for i in oos_idx])

        is_mu = np.mean(is_mat, axis=0)
        is_sd = np.std(is_mat, axis=0, ddof=1)
        is_sr = np.where(is_sd > 1e-12, is_mu / is_sd, -1e9)
        best_m = int(np.argmax(is_sr))

        oos_mu = np.mean(oos_mat, axis=0)
        oos_sd = np.std(oos_mat, axis=0, ddof=1)
        oos_sr = np.where(oos_sd > 1e-12, oos_mu / oos_sd, -1e9)

        # Relative rank of IS-winner in OOS: w in (0, 1)
        rank = float(np.sum(oos_sr < oos_sr[best_m]) + 0.5 * np.sum(oos_sr == oos_sr[best_m]))
        w = np.clip((rank + 0.5) / (m_models + 1.0), 1e-4, 1.0 - 1e-4)
        logits.append(math.log(w / (1.0 - w)))

    arr = np.asarray(logits, dtype=np.float64)
    return {
        "pbo": round(float(np.mean(arr < 0.0)), 4),
        "median_logit": round(float(np.median(arr)), 4),
        "n_combos": len(logits),
    }


def empirical_kelly_analysis(r_multiples: np.ndarray, max_risk_pct: float = 0.08) -> dict[str, Any]:
    """
    基于真实交易 R 倍数分布（含右偏肥尾特征），直接数值最大化对数期望增长率 E[ln(1 + f * R)]，
    避免高斯假设对肥尾策略的失真！
    """
    rs = np.asarray(r_multiples, dtype=np.float64)
    rs = rs[np.isfinite(rs)]
    if len(rs) < 20:
        return {"kelly_full_pct": 0.0, "kelly_half_pct": 0.0, "kelly_quarter_pct": 0.0, "curve": []}

    worst_r = float(np.min(rs))
    grid = np.linspace(0.001, max_risk_pct, 160)
    best_f = 0.0
    best_g = -1e9
    curve = []
    for f in grid:
        if 1.0 + f * worst_r <= 0.01:
            g = -1.0
        else:
            g = float(np.mean(np.log(1.0 + f * rs)))
        if g > best_g:
            best_g = g
            best_f = float(f)
        if int(round(f * 1000)) % 2 == 0:
            curve.append({"risk_pct": round(float(f * 100.0), 2), "log_growth_per_trade_bps": round(g * 10_000.0, 2)})

    return {
        "n_trades": int(len(rs)),
        "mean_r": round(float(np.mean(rs)), 4),
        "std_r": round(float(np.std(rs, ddof=1)), 4),
        "worst_r": round(worst_r, 3),
        "best_r": round(float(np.max(rs)), 3),
        "kelly_full_pct": round(best_f * 100.0, 2),
        "kelly_half_pct": round(best_f * 50.0, 2),
        "kelly_quarter_pct": round(best_f * 25.0, 2),
        "max_log_growth_bps": round(best_g * 10_000.0, 2),
        "curve": curve,
    }


def market_impact_bps_oneway(
    order_notional_usd: float,
    bar_quote_volume_usd: float,
    bar_vol_pct: float,
    impact_coeff_y: float = 0.35,
    base_fee_slip_bps: float = 12.0,
) -> float:
    """
    Almgren-Chriss / 平方根市场冲击模型（单边总成本 bps）：
      cost_oneway = base_fee_slip_bps + Y * sigma_bar_bps * sqrt(Q / V_bar)
    其中：
      - Q = 单笔名义下单额 (USD)
      - V_bar = 该币种该周期中位单根 K 线成交额 (USD)
      - sigma_bar_bps = 该周期典型波动率（bps，如 1h ~ 80-150 bps, 4h ~ 180-350 bps）
      - Y = 0.35（永续合约盘口经验冲击系数；市价止损单额外乘以 1.5x 危机放大因子）
    """
    if bar_quote_volume_usd <= 0 or order_notional_usd <= 0:
        return base_fee_slip_bps
    participation = order_notional_usd / bar_quote_volume_usd
    sigma_bps = bar_vol_pct * 100.0
    impact = impact_coeff_y * sigma_bps * math.sqrt(max(0.0, participation))
    # 极端参与率 > 5% 时叠加大单扫盘非线性惩罚
    if participation > 0.05:
        impact += 250.0 * (participation - 0.05)
    return base_fee_slip_bps + impact
