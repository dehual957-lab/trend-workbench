"""
严格对齐 work/chan-market/lib/{chan,center-layers,chan-divergence}.ts 与
work/trade-engine/src/strategy/donchian-trend.ts 的纯 Python 缠论与基础指标内核。

零前视保证：
- 所有缠论计算均在长度为 <=600 的前缀窗口上进行；
- 所有分型、笔、线段、笔中枢、线段中枢均携带严格因果 confirmedAt / formedAt；
- 1d EMA20/50 严格按完整 6 根 4h UTC 自然日聚合且首日以收盘价初始化；
- Donchian(N) 严格只看 [t-N .. t-1] 不含当前 bar。
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Literal, Optional, Sequence

import numpy as np

Direction2 = Literal["up", "down"]
Direction3 = Literal["long", "short", "neutral"]


@dataclass(slots=True)
class Bar:
    index: int
    time: int  # Unix seconds (bar open)
    open: float
    high: float
    low: float
    close: float
    volume: float
    taker_buy_ratio: float = 0.5


@dataclass(slots=True)
class PivotPoint:
    index: int
    time: int
    price: float
    type: Literal["top", "bottom"]
    merged_index: int = 0
    confirmed_at: int = 0


@dataclass(slots=True)
class MergedBar:
    high: float
    low: float
    high_point: PivotPoint
    low_point: PivotPoint
    start_index: int
    end_index: int
    direction: Direction2


@dataclass(slots=True)
class StructureLine:
    direction: Direction2
    from_pt: PivotPoint
    to_pt: PivotPoint
    confirmed: bool
    confirmed_at: int
    price_low: float
    price_high: float


@dataclass(slots=True)
class Center:
    low: float  # ZD
    high: float  # ZG
    start_index: int
    end_index: int
    formation_end_index: int
    formed_at: int
    status: Literal["active", "broken"]
    sequence: int


@dataclass(slots=True)
class MacdSeries:
    dif: list[float]
    dea: list[float]
    hist: list[float]


@dataclass(slots=True)
class StrokeDivergence:
    side: Literal["long", "short"]
    confirmed_at: int
    area_ratio: float
    peak_ratio: float


@dataclass(slots=True)
class ChanAnalysisResult:
    bars: list[Bar]
    merged: list[MergedBar]
    fractals: list[PivotPoint]
    strokes: list[StructureLine]
    stroke_centers: list[Center]
    segments: list[StructureLine]
    segment_centers: list[Center]
    macd: MacdSeries


def wilder_atr14_np(high: np.ndarray, low: np.ndarray, close: np.ndarray) -> np.ndarray:
    """精确对齐 donchian-trend.ts:wilderAtr14。index < 14 返回 NaN。"""
    n = len(close)
    out = np.full(n, np.nan, dtype=np.float64)
    if n <= 14:
        return out
    tr = np.zeros(n, dtype=np.float64)
    tr[1:] = np.maximum.reduce([
        high[1:] - low[1:],
        np.abs(high[1:] - close[:-1]),
        np.abs(low[1:] - close[:-1]),
    ])
    atr = float(np.sum(tr[1:15]) / 14.0)
    out[14] = atr
    for i in range(15, n):
        atr = atr * (13.0 / 14.0) + tr[i] / 14.0
        out[i] = atr
    return out


def causal_daily_ema_direction_from_4h(times_sec: np.ndarray, closes: np.ndarray) -> list[Direction3]:
    """
    精确对齐 donchian-trend.ts:causalDailyEmaDirection。
    将 4h K 线按 UTC 自然日分桶，仅接受恰好 6 根、从 00:00 UTC 起严格连续 4h 的完整日；
    该日收盘在次日 00:00 UTC 生效（当天 20:00 UTC 4h bar 收盘时刻恰为次日 00:00 UTC，故立即生效）。
    """
    n = len(times_sec)
    out: list[Direction3] = ["neutral"] * n
    if n == 0:
        return out

    # Group by UTC day bucket (ms)
    day_ms = 86_400_000
    buckets: dict[int, list[tuple[int, float]]] = {}
    for i in range(n):
        t_sec = int(times_sec[i])
        t_ms = t_sec * 1000
        b_ms = (t_ms // day_ms) * day_ms
        buckets.setdefault(b_ms, []).append((t_sec, float(closes[i])))

    completed: list[tuple[int, float]] = []  # (availableAtMs, close)
    for b_ms in sorted(buckets.keys()):
        rows = buckets[b_ms]
        if len(rows) != 6:
            continue
        if rows[0][0] * 1000 != b_ms:
            continue
        contiguous = True
        for k in range(1, 6):
            if rows[k][0] != rows[k - 1][0] + 14400:
                contiguous = False
                break
        if not contiguous:
            continue
        completed.append((b_ms + day_ms, rows[5][1]))

    ema20: Optional[float] = None
    ema50: Optional[float] = None
    daily_count = 0
    ptr = 0
    m = len(completed)
    k20 = 2.0 / 21.0
    k50 = 2.0 / 51.0

    for i in range(n):
        bar_close_ms = int(times_sec[i]) * 1000 + 14_400_000
        while ptr < m and completed[ptr][0] <= bar_close_ms:
            c = completed[ptr][1]
            if ema20 is None:
                ema20 = c
                ema50 = c
            else:
                ema20 += k20 * (c - ema20)
                ema50 += k50 * (c - ema50)  # type: ignore[operator]
            daily_count += 1
            ptr += 1
        if daily_count >= 50 and ema20 is not None and ema50 is not None:
            if ema20 > ema50:
                out[i] = "long"
            elif ema20 < ema50:
                out[i] = "short"
            else:
                out[i] = "neutral"
    return out


def compute_donchian_arrays(
    high: np.ndarray, low: np.ndarray, close: np.ndarray, lookback: int = 45
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """严格因果 Donchian(N) 与半通道，只看 [t-L .. t-1]。"""
    n = len(close)
    half_lb = max(1, lookback // 2)
    upper = np.full(n, np.nan, dtype=np.float64)
    lower = np.full(n, np.nan, dtype=np.float64)
    half_low = np.full(n, np.nan, dtype=np.float64)
    half_high = np.full(n, np.nan, dtype=np.float64)
    if n > lookback:
        # Rolling max/min strictly shifted by 1
        from numpy.lib.stride_tricks import sliding_window_view
        hw = sliding_window_view(high[:-1], lookback)
        lw = sliding_window_view(low[:-1], lookback)
        upper[lookback:] = hw.max(axis=1)
        lower[lookback:] = lw.min(axis=1)
    if n > half_lb:
        from numpy.lib.stride_tricks import sliding_window_view
        hlw = sliding_window_view(low[:-1], half_lb)
        hhw = sliding_window_view(high[:-1], half_lb)
        half_low[half_lb:] = hlw.min(axis=1)
        half_high[half_lb:] = hhw.max(axis=1)
    return upper, lower, half_low, half_high


def _contains(a_h: float, a_l: float, b_h: float, b_l: float) -> bool:
    return (a_h >= b_h and a_l <= b_l) or (b_h >= a_h and b_l <= a_l)


def _merge_indexed(bars: Sequence[Bar]) -> list[MergedBar]:
    out: list[MergedBar] = []
    if not bars:
        return out
    first_close = bars[0].close
    for b in bars:
        hp = PivotPoint(b.index, b.time, b.high, "top")
        lp = PivotPoint(b.index, b.time, b.low, "bottom")
        fresh = MergedBar(b.high, b.low, hp, lp, b.index, b.index, "up")
        if not out:
            out.append(fresh)
            continue
        prev = out[-1]
        if len(out) > 1:
            direction: Direction2 = "up" if prev.high > out[-2].high else "down"
        elif not _contains(prev.high, prev.low, fresh.high, fresh.low):
            direction = "up" if fresh.high > prev.high else "down"
        else:
            direction = "up" if b.close >= first_close else "down"

        if _contains(prev.high, prev.low, fresh.high, fresh.low):
            up = direction == "up"
            take_h = (fresh.high >= prev.high) if up else (fresh.high <= prev.high)
            take_l = (fresh.low >= prev.low) if up else (fresh.low <= prev.low)
            out[-1] = MergedBar(
                high=fresh.high if take_h else prev.high,
                low=fresh.low if take_l else prev.low,
                high_point=fresh.high_point if take_h else prev.high_point,
                low_point=fresh.low_point if take_l else prev.low_point,
                start_index=prev.start_index,
                end_index=b.index,
                direction=direction,
            )
        else:
            fresh.direction = "up" if fresh.high > prev.high else "down"
            out.append(fresh)
    return out


def _find_fractals(merged: Sequence[MergedBar]) -> list[PivotPoint]:
    res: list[PivotPoint] = []
    m = len(merged)
    for i in range(1, m - 1):
        a, b, c = merged[i - 1], merged[i], merged[i + 1]
        if b.high > a.high and b.high > c.high and b.low > a.low and b.low > c.low:
            hp = b.high_point
            res.append(PivotPoint(hp.index, hp.time, hp.price, "top", i, c.end_index))
        elif b.high < a.high and b.high < c.high and b.low < a.low and b.low < c.low:
            lp = b.low_point
            res.append(PivotPoint(lp.index, lp.time, lp.price, "bottom", i, c.end_index))
    return res


def _can_form_pen(a: PivotPoint, b: PivotPoint) -> bool:
    if a.type == b.type or b.index <= a.index:
        return False
    if (b.merged_index - a.merged_index) < 3 or (b.index - a.index) < 4:
        return False
    return (b.price > a.price) if a.type == "bottom" else (b.price < a.price)


def _build_pens(fractals: Sequence[PivotPoint]) -> list[StructureLine]:
    pivots: list[PivotPoint] = []
    for f in fractals:
        if not pivots:
            pivots.append(f)
            continue
        last = pivots[-1]
        if f.type == last.type:
            if (f.type == "top" and f.price >= last.price) or (f.type == "bottom" and f.price <= last.price):
                pivots[-1] = f
        elif _can_form_pen(last, f):
            pivots.append(f)

    strokes: list[StructureLine] = []
    k = len(pivots)
    for i in range(1, k):
        a, b = pivots[i - 1], pivots[i]
        confirmed = i < k - 1
        conf_at = pivots[i + 1].confirmed_at if confirmed else b.confirmed_at
        d: Direction2 = "up" if b.price > a.price else "down"
        lo = min(a.price, b.price)
        hi = max(a.price, b.price)
        strokes.append(StructureLine(d, a, b, confirmed, conf_at, lo, hi))
    return strokes


def _confirmed_runs(lines: Sequence[StructureLine]) -> list[list[StructureLine]]:
    valid: list[StructureLine] = []
    for ln in lines:
        if not ln.confirmed:
            continue
        if ln.from_pt.index >= ln.to_pt.index:
            continue
        if ln.confirmed_at < ln.to_pt.index:
            continue
        if ln.from_pt.price <= 0 or ln.to_pt.price <= 0 or ln.to_pt.time <= ln.from_pt.time:
            continue
        if ln.direction == "up" and ln.to_pt.price <= ln.from_pt.price:
            continue
        if ln.direction == "down" and ln.to_pt.price >= ln.from_pt.price:
            continue
        valid.append(ln)

    runs: list[list[StructureLine]] = []
    cur: list[StructureLine] = []
    for ln in valid:
        if not cur:
            cur = [ln]
            continue
        prev = cur[-1]
        connected = (
            prev.to_pt.index == ln.from_pt.index
            and prev.to_pt.time == ln.from_pt.time
            and prev.to_pt.price == ln.from_pt.price
            and prev.direction != ln.direction
        )
        if connected:
            cur.append(ln)
        else:
            runs.append(cur)
            cur = [ln]
    if cur:
        runs.append(cur)
    return runs


def _build_centers_from_lines(lines: Sequence[StructureLine]) -> list[Center]:
    runs = _confirmed_runs(lines)
    centers: list[Center] = []
    seq = 0
    for run in runs:
        i = 0
        n = len(run)
        while i + 2 < n:
            l0, l1, l2 = run[i], run[i + 1], run[i + 2]
            zd = max(l0.price_low, l1.price_low, l2.price_low)
            zg = min(l0.price_high, l1.price_high, l2.price_high)
            if zd >= zg:
                i += 1
                continue
            j = i + 3
            while j < n:
                nx = run[j]
                if max(zd, nx.price_low) <= min(zg, nx.price_high):
                    j += 1
                else:
                    break
            broken = j < n
            formed_at = max(l0.confirmed_at, l1.confirmed_at, l2.confirmed_at)
            seq += 1
            centers.append(Center(
                low=zd,
                high=zg,
                start_index=l0.from_pt.index,
                end_index=run[j - 1].to_pt.index,
                formation_end_index=l2.to_pt.index,
                formed_at=formed_at,
                status="broken" if broken else "active",
                sequence=seq,
            ))
            if not broken:
                break
            i = j
    return centers


@dataclass(slots=True)
class _Feat:
    high: float
    low: float
    high_point: PivotPoint
    low_point: PivotPoint
    end_idx: int


def _as_feature(ln: StructureLine, idx: int) -> _Feat:
    if ln.direction == "up":
        return _Feat(ln.to_pt.price, ln.from_pt.price, ln.to_pt, ln.from_pt, idx)
    return _Feat(ln.from_pt.price, ln.to_pt.price, ln.from_pt, ln.to_pt, idx)


def _push_feature(seq: list[_Feat], nxt: _Feat, seg_dir: Direction2) -> None:
    if not seq:
        seq.append(nxt)
        return
    prev = seq[-1]
    if _contains(prev.high, prev.low, nxt.high, nxt.low):
        up = (prev.high > seq[-2].high) if len(seq) > 1 else (seg_dir == "up")
        take_h = (nxt.high >= prev.high) if up else (nxt.high <= prev.high)
        take_l = (nxt.low >= prev.low) if up else (nxt.low <= prev.low)
        seq[-1] = _Feat(
            high=nxt.high if take_h else prev.high,
            low=nxt.low if take_l else prev.low,
            high_point=nxt.high_point if take_h else prev.high_point,
            low_point=nxt.low_point if take_l else prev.low_point,
            end_idx=nxt.end_idx,
        )
    else:
        seq.append(nxt)


def _is_feature_turn(a: _Feat, b: _Feat, c: _Feat, seg_dir: Direction2) -> bool:
    if seg_dir == "up":
        return b.high > a.high and b.high > c.high and b.low > a.low and b.low > c.low
    return b.low < a.low and b.low < c.low and b.high < a.high and b.high < c.high


def _reverse_feature_confirm(lines: Sequence[StructureLine], start: int, rev_dir: Direction2) -> Optional[int]:
    feats: list[_Feat] = []
    n = len(lines)
    for j in range(start + 1, n, 2):
        _push_feature(feats, _as_feature(lines[j], j), rev_dir)
        if len(feats) >= 3 and _is_feature_turn(feats[-3], feats[-2], feats[-1], rev_dir):
            return j
    return None


def _constituent_range(lines: Sequence[StructureLine], start: int, end_excl: int) -> tuple[float, float]:
    lo = min(lines[k].price_low for k in range(start, end_excl))
    hi = max(lines[k].price_high for k in range(start, end_excl))
    return lo, hi


def _find_next_segment_end(
    lines: Sequence[StructureLine], start: int, seg_dir: Direction2, is_first: bool
) -> Optional[tuple[int, int]]:
    """返回 (end_index_in_lines, known_index_in_lines)。"""
    n = len(lines)
    cands: list[tuple[int, int]] = []  # (known, end)

    # 1. Feature sequence fractal (Case 1 & Case 2)
    feats: list[_Feat] = []
    for j in range(start + 1, n, 2):
        _push_feature(feats, _as_feature(lines[j], j), seg_dir)
        if len(feats) >= 3:
            a, b, c = feats[-3], feats[-2], feats[-1]
            if _is_feature_turn(a, b, c, seg_dir):
                pivot = b.high_point if seg_dir == "up" else b.low_point
                end_idx = -1
                for k in range(start + 3, n, 2):
                    if lines[k].from_pt.index == pivot.index:
                        end_idx = k
                        break
                if end_idx >= start + 3:
                    if max(a.low, b.low) <= min(a.high, b.high):
                        cands.append((j, end_idx))
                    else:
                        rev_dir: Direction2 = "down" if seg_dir == "up" else "up"
                        known = _reverse_feature_confirm(lines, end_idx, rev_dir)
                        if known is not None:
                            violated = False
                            for k in range(end_idx, known + 1):
                                if seg_dir == "up" and lines[k].price_high > pivot.price:
                                    violated = True
                                    break
                                if seg_dir == "down" and lines[k].price_low < pivot.price:
                                    violated = True
                                    break
                            if not violated:
                                cands.append((known, end_idx))

    # 2. Lesson 71 strong 3-pen reverse break
    for end_idx in range(start + 3, n - 2, 2):
        first = lines[end_idx]
        if first.direction == seg_dir:
            continue
        p_price = first.from_pt.price
        # Extreme check over [start .. end_idx - 1]
        if seg_dir == "up":
            max_p = max(lines[k].price_high for k in range(start, end_idx))
            if p_price < max_p:
                continue
            broke_prev = first.to_pt.price < lines[end_idx - 2].price_low
            third = lines[end_idx + 2]
            new_ext = third.to_pt.price < first.to_pt.price
        else:
            min_p = min(lines[k].price_low for k in range(start, end_idx))
            if p_price > min_p:
                continue
            broke_prev = first.to_pt.price > lines[end_idx - 2].price_high
            third = lines[end_idx + 2]
            new_ext = third.to_pt.price > first.to_pt.price
        if not (broke_prev and new_ext):
            continue
        l0, l1, l2 = lines[end_idx], lines[end_idx + 1], lines[end_idx + 2]
        if max(l0.price_low, l1.price_low, l2.price_low) <= min(l0.price_high, l1.price_high, l2.price_high):
            cands.append((end_idx + 2, end_idx))

    if not cands:
        return None
    cands.sort(key=lambda x: (x[0], x[1]))

    from_p = lines[start].from_pt.price
    for known, end_idx in cands:
        to_p = lines[end_idx].from_pt.price
        if seg_dir == "up" and to_p <= from_p:
            continue
        if seg_dir == "down" and to_p >= from_p:
            continue
        lo, hi = _constituent_range(lines, start, end_idx)
        if seg_dir == "up":
            if hi > to_p:
                continue
            if is_first and lo < from_p:
                continue
        else:
            if lo < to_p:
                continue
            if is_first and hi > from_p:
                continue
        return end_idx, known
    return None


def _build_segments(strokes: Sequence[StructureLine]) -> list[StructureLine]:
    runs = _confirmed_runs(strokes)
    if not runs:
        return []
    lines = runs[0]
    n = len(lines)
    if n < 3:
        return []

    # Bootstrap: find earliest confirmedAt among valid starting indices with 3-pen overlap
    best_start: Optional[int] = None
    best_conf = 10**9
    for st in range(0, n - 2):
        l0, l1, l2 = lines[st], lines[st + 1], lines[st + 2]
        if max(l0.price_low, l1.price_low, l2.price_low) > min(l0.price_high, l1.price_high, l2.price_high):
            continue
        nxt = _find_next_segment_end(lines, st, l0.direction, is_first=True)
        if nxt is None:
            continue
        _, known = nxt
        conf = max(lines[k].confirmed_at for k in range(st, known + 1))
        if conf < best_conf:
            best_conf = conf
            best_start = st

    if best_start is None:
        return []

    out: list[StructureLine] = []
    start = best_start
    prev_conf = 0
    while start < n:
        seg_dir = lines[start].direction
        nxt = _find_next_segment_end(lines, start, seg_dir, is_first=(len(out) == 0))
        if nxt is None:
            # Developing tail segment
            if n - start >= 3:
                lo, hi = _constituent_range(lines, start, n)
                end_pt = lines[-1].to_pt
                if (seg_dir == "up" and end_pt.price > lines[start].from_pt.price) or (
                    seg_dir == "down" and end_pt.price < lines[start].from_pt.price
                ):
                    conf = max(prev_conf, max(lines[k].confirmed_at for k in range(start, n)))
                    out.append(StructureLine(seg_dir, lines[start].from_pt, end_pt, False, conf, lo, hi))
            break
        end_idx, known = nxt
        lo, hi = _constituent_range(lines, start, end_idx)
        conf = max(prev_conf, max(lines[k].confirmed_at for k in range(start, known + 1)))
        out.append(StructureLine(seg_dir, lines[start].from_pt, lines[end_idx].from_pt, True, conf, lo, hi))
        prev_conf = conf
        start = end_idx
    return out


def _calculate_macd(bars: Sequence[Bar]) -> MacdSeries:
    n = len(bars)
    dif: list[float] = [0.0] * n
    dea: list[float] = [0.0] * n
    hist: list[float] = [0.0] * n
    if n == 0:
        return MacdSeries(dif, dea, hist)
    fast = bars[0].close
    slow = bars[0].close
    d_val = 0.0
    k12 = 2.0 / 13.0
    k26 = 2.0 / 27.0
    k9 = 2.0 / 10.0
    for i, b in enumerate(bars):
        c = b.close
        fast += k12 * (c - fast)
        slow += k26 * (c - slow)
        df = fast - slow
        d_val += k9 * (df - d_val)
        dif[i] = df
        dea[i] = d_val
        hist[i] = 2.0 * (df - d_val)
    return MacdSeries(dif, dea, hist)


def analyze_chan_window(
    times_sec: np.ndarray,
    opens: np.ndarray,
    highs: np.ndarray,
    lows: np.ndarray,
    closes: np.ndarray,
    volumes: np.ndarray,
    tbrs: Optional[np.ndarray] = None,
) -> ChanAnalysisResult:
    """在长度为 <=600 的前缀窗口上执行严格因果缠论全流水线。"""
    n = len(closes)
    bars: list[Bar] = []
    prev_t = -1
    for i in range(n):
        o = float(opens[i])
        h = float(highs[i])
        l = float(lows[i])
        c = float(closes[i])
        v = float(volumes[i])
        t = int(times_sec[i])
        if not (math.isfinite(o) and math.isfinite(h) and math.isfinite(l) and math.isfinite(c) and math.isfinite(v)):
            continue
        if l <= 0 or h < max(o, c) or l > min(o, c) or v < 0 or t <= prev_t:
            continue
        prev_t = t
        tbr = float(tbrs[i]) if tbrs is not None else 0.5
        bars.append(Bar(i, t, o, h, l, c, v, tbr))

    merged = _merge_indexed(bars)
    fractals = _find_fractals(merged)
    strokes = _build_pens(fractals)
    stroke_centers = _build_centers_from_lines(strokes)
    segments = _build_segments(strokes)
    segment_centers = _build_centers_from_lines(segments)
    macd = _calculate_macd(bars)
    return ChanAnalysisResult(bars, merged, fractals, strokes, stroke_centers, segments, segment_centers, macd)


def detect_stroke_divergence(
    analysis: ChanAnalysisResult,
    local_index: int,
    area_ratio_max: float = 0.78,
    peak_ratio_max: float = 0.85,
    allow_double_extreme_tol: float = 0.002,
) -> Optional[StrokeDivergence]:
    """精确对齐 chan-divergence.ts:detectStrokeDivergence。"""
    visible = [
        s for s in analysis.strokes
        if s.confirmed and s.confirmed_at <= local_index and s.to_pt.index <= local_index
    ]
    if len(visible) < 3:
        return None
    cur = visible[-1]
    prev = visible[-3]
    if not prev.confirmed or cur.direction != prev.direction:
        return None
    is_down = cur.direction == "down"
    if is_down:
        if cur.to_pt.price > prev.to_pt.price * (1.0 + allow_double_extreme_tol):
            return None
    else:
        if cur.to_pt.price < prev.to_pt.price * (1.0 - allow_double_extreme_tol):
            return None

    # Build quick lookup from bar.index -> position in analysis.bars
    idx_map = {b.index: pos for pos, b in enumerate(analysis.bars)}
    hist = analysis.macd.hist

    def impulse(pen: StructureLine) -> tuple[float, float, float]:
        area = 0.0
        peak = 0.0
        cnt = 0
        end_i = min(pen.to_pt.index, local_index)
        for bi in range(pen.from_pt.index, end_i + 1):
            pos = idx_map.get(bi)
            if pos is None:
                continue
            c = analysis.bars[pos].close
            if c <= 0:
                continue
            h_val = hist[pos]
            dh = max(0.0, h_val) if pen.direction == "up" else max(0.0, -h_val)
            nbps = (dh / c) * 10_000.0
            area += nbps
            if nbps > peak:
                peak = nbps
            cnt += 1
        dens = area / cnt if cnt > 0 else 0.0
        return area, peak, dens

    b_area, b_peak, b_dens = impulse(prev)
    if b_area <= 0.5:
        return None
    a_area, a_peak, a_dens = impulse(cur)
    area_ratio = a_area / b_area
    peak_ratio = (a_peak / b_peak) if b_peak > 0 else 1.0
    if area_ratio <= area_ratio_max or (a_dens <= b_dens * 0.8 and peak_ratio <= peak_ratio_max):
        return StrokeDivergence(
            side="long" if is_down else "short",
            confirmed_at=cur.confirmed_at,
            area_ratio=area_ratio,
            peak_ratio=peak_ratio,
        )
    return None


def evaluate_dual_center_position(
    close: float,
    stroke_centers: Sequence[Center],
    segment_centers: Sequence[Center],
    local_index: int,
) -> dict[str, object]:
    """精确对齐 chan-divergence.ts:evaluateDualCenterPosition。"""
    sc_cands = [c for c in stroke_centers if c.formed_at <= local_index]
    sc_cands.sort(key=lambda c: (c.end_index, c.sequence))
    latest_sc = sc_cands[-1] if sc_cands else None

    sg_cands = [c for c in segment_centers if c.end_index <= local_index]
    sg_cands.sort(key=lambda c: c.end_index)
    latest_sg = sg_cands[-1] if sg_cands else None

    def classify(val: float, ctr: Optional[Center]) -> str:
        if ctr is None:
            return "NONE"
        if val > ctr.high:
            return "ABOVE"
        if val < ctr.low:
            return "BELOW"
        return "INSIDE"

    p_sc = classify(close, latest_sc)
    p_sg = classify(close, latest_sg)
    return {
        "latest_stroke_center": latest_sc,
        "latest_segment_center": latest_sg,
        "price_vs_stroke_center": p_sc,
        "price_vs_segment_center": p_sg,
        "outside_both_for_long": (p_sc in ("ABOVE", "NONE")) and (p_sg in ("ABOVE", "NONE")),
        "outside_both_for_short": (p_sc in ("BELOW", "NONE")) and (p_sg in ("BELOW", "NONE")),
    }
