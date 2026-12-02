"""
严格因果宏观市场环境识别器（BULL 牛市 / BEAR 熊市 / SIDEWAYS 震荡市）+ 事后上帝视角对照（Oracle）。

核心设计防过拟合与零未来函数：
1. 严格因果识别器仅使用 t 时刻及之前的 BTC 日线（由完整 UTC 4h 收盘聚合）+ 可选市场宽度：
   - 趋势轴（Trend Score）：BTC 收盘相对 EMA50 / EMA150 位置、EMA50 斜率（20日变化率）、90 日动量；
   - 趋势强度轴（Trend Efficiency）：日线 ADX14、30日 Kaufman 效率比（ER = |ΔP| / Σ|Δp_i|）与 60日方差比 VR；
   - 滞回防抖状态机（Hysteresis Confirmation）：状态切换需连续 N=5 天确认，大幅降低震荡边界反复打脸（whipsaw）成本。
2. 事后 Oracle 识别器（仅用于研究上界对比，严禁用于实盘或策略信号！）：
   - 按前后 ±30 天中心化窗口的真实未来+过去走势划分真实牛/熊/震荡区段，用于量化“因果识别滞后税（Regime Lag Tax）”。
"""

from __future__ import annotations

from typing import Literal

import numpy as np
import pandas as pd

MacroRegime = Literal["BULL", "BEAR", "SIDEWAYS"]


def _ema_np(arr: np.ndarray, span: int) -> np.ndarray:
    n = len(arr)
    out = np.full(n, np.nan, dtype=np.float64)
    if n == 0:
        return out
    alpha = 2.0 / (span + 1.0)
    val = float(arr[0])
    out[0] = val
    for i in range(1, n):
        val += alpha * (float(arr[i]) - val)
        out[i] = val
    return out


def _adx14_daily(high: np.ndarray, low: np.ndarray, close: np.ndarray) -> np.ndarray:
    n = len(close)
    adx = np.full(n, np.nan, dtype=np.float64)
    if n < 30:
        return adx
    tr = np.zeros(n, dtype=np.float64)
    pdm = np.zeros(n, dtype=np.float64)
    mdm = np.zeros(n, dtype=np.float64)
    tr[1:] = np.maximum.reduce([high[1:] - low[1:], np.abs(high[1:] - close[:-1]), np.abs(low[1:] - close[:-1])])
    up = high[1:] - high[:-1]
    dn = low[:-1] - low[1:]
    pdm[1:] = np.where((up > dn) & (up > 0), up, 0.0)
    mdm[1:] = np.where((dn > up) & (dn > 0), dn, 0.0)
    p = 14
    s_tr = float(np.sum(tr[1 : p + 1]))
    s_p = float(np.sum(pdm[1 : p + 1]))
    s_m = float(np.sum(mdm[1 : p + 1]))
    dx = np.full(n, np.nan, dtype=np.float64)
    for i in range(p, n):
        if i > p:
            s_tr = s_tr - s_tr / p + tr[i]
            s_p = s_p - s_p / p + pdm[i]
            s_m = s_m - s_m / p + mdm[i]
        if s_tr > 1e-12:
            pdi = 100.0 * s_p / s_tr
            mdi = 100.0 * s_m / s_tr
            dx[i] = 100.0 * abs(pdi - mdi) / (pdi + mdi) if (pdi + mdi) > 1e-12 else 0.0
    if np.all(np.isfinite(dx[p : 2 * p])):
        cur = float(np.mean(dx[p : 2 * p]))
        adx[2 * p - 1] = cur
        for i in range(2 * p, n):
            if np.isfinite(dx[i]):
                cur = (cur * (p - 1) + dx[i]) / p
                adx[i] = cur
    return adx


def classify_macro_regime_causal(
    btc_daily: pd.DataFrame,
    confirm_days: int = 4,
) -> pd.DataFrame:
    """
    输入：按日升序的 BTC 日线 DataFrame（含 date, open, high, low, close）。
    输出：原表附加严格因果列（仅依赖当日收盘及之前数据）：
      - trend_score: [-3, +3] 趋势分
      - er_30: 30日 Kaufman 效率比（越高越单边，越低越震荡）
      - adx_14: 日线 ADX14
      - ann_vol_30: 30日年化波动率
      - raw_regime: 未防抖原始状态
      - regime_causal: 滞回防抖后的严格因果状态（BULL / BEAR / SIDEWAYS），
        并在合并到 1h/4h 时右移 1 日（或对齐到次日 00:00 UTC 生效，零当日偷看）。
    """
    df = btc_daily.sort_values("date").reset_index(drop=True).copy()
    close = df["close"].to_numpy(dtype=np.float64)
    high = df["high"].to_numpy(dtype=np.float64)
    low = df["low"].to_numpy(dtype=np.float64)
    n = len(df)

    ema20 = _ema_np(close, 20)
    ema50 = _ema_np(close, 50)
    ema150 = _ema_np(close, 150)
    adx14 = _adx14_daily(high, low, close)

    ret1 = np.zeros(n, dtype=np.float64)
    ret1[1:] = np.log(np.maximum(close[1:], 1e-12) / np.maximum(close[:-1], 1e-12))

    er30 = np.full(n, 0.25, dtype=np.float64)
    mom60 = np.zeros(n, dtype=np.float64)
    ann_vol30 = np.full(n, 0.50, dtype=np.float64)
    for i in range(30, n):
        net = abs(close[i] - close[i - 30])
        path = float(np.sum(np.abs(np.diff(close[i - 30 : i + 1]))))
        er30[i] = net / path if path > 1e-12 else 0.0
        ann_vol30[i] = float(np.std(ret1[i - 29 : i + 1], ddof=1) * np.sqrt(365.0))
    for i in range(60, n):
        mom60[i] = (close[i] / close[i - 60]) - 1.0

    # Composite trend score [-3 .. +3]
    trend_score = np.zeros(n, dtype=np.float64)
    for i in range(50, n):
        s = 0.0
        s += 1.0 if close[i] > ema50[i] else -1.0
        s += 1.0 if ema50[i] > ema150[i] else -1.0
        s += 1.0 if mom60[i] > 0.08 else (-1.0 if mom60[i] < -0.08 else 0.0)
        trend_score[i] = s

    raw_regimes: list[MacroRegime] = ["SIDEWAYS"] * n
    for i in range(50, n):
        a = adx14[i] if np.isfinite(adx14[i]) else 18.0
        ts = trend_score[i]
        er = er30[i]
        # 单边牛市条件：多头结构明确且非极低效率震荡
        if ts >= 2.0 and (a >= 20.0 or er >= 0.28 or mom60[i] >= 0.15):
            raw_regimes[i] = "BULL"
        # 单边熊市条件：空头结构明确且非极低效率震荡
        elif ts <= -2.0 and (a >= 20.0 or er >= 0.28 or mom60[i] <= -0.15):
            raw_regimes[i] = "BEAR"
        else:
            raw_regimes[i] = "SIDEWAYS"

    # Hysteresis filter: require confirm_days consecutive bars of a new state to switch
    causal_regimes: list[MacroRegime] = ["SIDEWAYS"] * n
    cur: MacroRegime = "SIDEWAYS"
    pending: MacroRegime = "SIDEWAYS"
    streak = 0
    for i in range(n):
        r = raw_regimes[i]
        if r == cur:
            pending = cur
            streak = 0
        else:
            if r == pending:
                streak += 1
            else:
                pending = r
                streak = 1
            if streak >= confirm_days:
                cur = pending
                streak = 0
        causal_regimes[i] = cur

    df["ema20"] = ema20
    df["ema50"] = ema50
    df["ema150"] = ema150
    df["adx14"] = adx14
    df["er30"] = er30
    df["mom60"] = mom60
    df["ann_vol30"] = ann_vol30
    df["trend_score"] = trend_score
    df["raw_regime"] = raw_regimes
    df["regime_causal"] = causal_regimes
    # 生效时间戳：当日 00:00 UTC 日线在次日 00:00 UTC 收盘生效（100% 零前视）
    df["available_at"] = df["date"] + pd.Timedelta(days=1)
    return df


def classify_macro_regime_oracle(btc_daily: pd.DataFrame, half_window: int = 30) -> list[MacroRegime]:
    """
    仅用于学术/研究上界对照（Oracle 事后上帝视角，严禁任何策略实盘使用！）：
    根据 [t-30d .. t+30d] 中心化 60 日真实涨幅与回撤划分真实牛市/熊市/震荡市，
    用以精确度量因果分类器的识别准确率与滞后税（Lag Tax）。
    """
    df = btc_daily.sort_values("date").reset_index(drop=True)
    close = df["close"].to_numpy(dtype=np.float64)
    n = len(close)
    out: list[MacroRegime] = ["SIDEWAYS"] * n
    for i in range(n):
        lo_i = max(0, i - half_window)
        hi_i = min(n - 1, i + half_window)
        if hi_i <= lo_i:
            continue
        ret = (close[hi_i] / close[lo_i]) - 1.0
        if ret >= 0.15:
            out[i] = "BULL"
        elif ret <= -0.15:
            out[i] = "BEAR"
        else:
            out[i] = "SIDEWAYS"
    return out
