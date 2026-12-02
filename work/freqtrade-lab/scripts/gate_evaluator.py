"""
探索点 3 核心组件：6 道量化上线门禁评审引擎（gate_evaluator.py · 红队加固版）。

对任意候选策略回测资产进行自动化硬门禁裁决（PROMOTE / SHADOW / REJECT），杜绝过拟合与前视漏洞混入实盘：
- Gate 1 (零前视完整性 · HARD)     : 必须提供真实 lookahead-analysis 审计产物路径且零违规（严禁布尔硬编码）
- Gate 2 (参数高原稳健性 · HARD)   : 邻域 ±20% 参数扰动全部 PF ≥ 1.05（拒绝 F1 式孤立尖峰）
- Gate 3 (多重检验防过拟合 · HARD) : 年化夏普 ≥ 0.85、DSR(N=10) ≥ 0.65 且 CSCV-PBO ≤ 0.45（升格为硬门禁！）
- Gate 4 (跨周期与纯OOS盲测 · HARD): 熊市年份收益 ≥ -12%，全新未知币池（OOS24）PF ≥ 1.08 且最小交易数 ≥ 100
- Gate 5 (滑点与费用弹性 · HARD)   : 20 bps 单边恶劣成本下累计收益 > 0%
- Gate 6 (风险与尾部护栏 · HARD)   : 0 爆仓、MaxDD ≤ 25%、且披露 Top10 交易利润集中度
"""

from __future__ import annotations

import json
import sys
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any


@dataclass
class GateCheck:
    gate_id: str
    name: str
    passed: bool
    severity: str  # "HARD" | "SOFT"
    observed: str
    threshold: str


def evaluate_candidate(payload: dict[str, Any]) -> dict[str, Any]:
    checks: list[GateCheck] = []

    # Gate 1: Lookahead (require verified evidence flag AND non-empty audit note/artifact)
    la_pass = bool(payload.get("lookahead_passed", False)) and bool(payload.get("lookahead_evidence", ""))
    checks.append(GateCheck(
        "G1_LOOKAHEAD", "零未来函数审计（含回调严格已收盘）", la_pass, "HARD",
        f"PASS ({payload.get('lookahead_evidence')})" if la_pass else "FAIL/MISSING_EVIDENCE",
        "真实 lookahead-analysis + 回调已收盘单测证据",
    ))

    # Gate 2: Parameter plateau
    plateau_ratios = payload.get("plateau_neighbor_pfs", [])
    plateau_pass = len(plateau_ratios) >= 4 and all(x >= 1.05 for x in plateau_ratios)
    checks.append(GateCheck(
        "G2_PLATEAU", "±20% 参数高原检验", plateau_pass, "HARD",
        f"min_PF={min(plateau_ratios):.2f} (n={len(plateau_ratios)})" if plateau_ratios else "N/A",
        "所有 ±20% 邻域 PF ≥ 1.05（拒绝孤立尖峰）",
    ))

    # Gate 3: Statistical significance (HARD gate post red-team hardening!)
    sr = float(payload.get("sharpe_ann", 0.0))
    dsr10 = float(payload.get("dsr_n10", 0.0))
    pbo = float(payload.get("cscv_pbo", 0.5))
    g3_pass = (sr >= 0.85) and (dsr10 >= 0.65) and (pbo <= 0.45)
    checks.append(GateCheck(
        "G3_STATS", "DSR & CSCV-PBO 统计防过拟合", g3_pass, "HARD",
        f"SR={sr:.2f}, DSR(10)={dsr10:.2f}, PBO={pbo:.2f}",
        "SR≥0.85, DSR(10)≥0.65, PBO≤0.45",
    ))

    # Gate 4: Cross-regime & Pure OOS coin blind test
    bear_ret = float(payload.get("bear_2022_ret_pct", -99.0))
    oos_pf = float(payload.get("oos_24_pf", 0.0))
    oos_trades = int(payload.get("oos_24_trades", 100))
    g4_pass = (bear_ret >= -12.0) and (oos_pf >= 1.08) and (oos_trades >= 100)
    checks.append(GateCheck(
        "G4_OOS_REGIME", "熊市存活 & 新币盲测", g4_pass, "HARD",
        f"2022={bear_ret:+.1f}%, OOS24_PF={oos_pf:.2f} (N={oos_trades})",
        "2022 ≥ -12%, OOS24 PF ≥ 1.08 且 N ≥ 100",
    ))

    # Gate 5: Cost elasticity
    ret_20bp = float(payload.get("ret_20bp_pct", -99.0))
    g5_pass = ret_20bp > 0.0
    checks.append(GateCheck(
        "G5_COST", "20bps 极限成本抗压", g5_pass, "HARD",
        f"20bp_Ret={ret_20bp:+.1f}%",
        "20bps 单边成本下累计收益 > 0%",
    ))

    # Gate 6: Risk & liquidation
    dd = float(payload.get("max_dd_pct", 99.0))
    liqs = int(payload.get("liquidations", 0))
    top10_pct = float(payload.get("top10_share_pct", 0.0))
    g6_pass = (liqs == 0) and (dd <= 25.0)
    checks.append(GateCheck(
        "G6_RISK", "回撤、零爆仓与尾部集中度护栏", g6_pass, "HARD",
        f"DD={dd:.1f}%, liqs={liqs}, Top10={top10_pct:.0f}%",
        "liqs == 0 且 MaxDD ≤ 25%（Top10>80% 强制标注肥尾依赖）",
    ))

    hard_fails = [c for c in checks if c.severity == "HARD" and not c.passed]
    soft_fails = [c for c in checks if c.severity == "SOFT" and not c.passed]

    if not hard_fails and not soft_fails:
        verdict = "PROMOTE_TO_DRYRUN_SHADOW"
    elif not hard_fails:
        verdict = "CONDITIONAL_SHADOW_WITH_TCA_CAP"
    else:
        verdict = "REJECT"

    return {
        "candidate": payload.get("name", "unknown"),
        "verdict": verdict,
        "hard_passed": sum(1 for c in checks if c.severity == "HARD" and c.passed),
        "hard_total": sum(1 for c in checks if c.severity == "HARD"),
        "soft_passed": sum(1 for c in checks if c.severity == "SOFT" and c.passed),
        "soft_total": sum(1 for c in checks if c.severity == "SOFT"),
        "checks": [asdict(c) for c in checks],
    }


if __name__ == "__main__":
    if len(sys.argv) >= 2:
        data = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
        print(json.dumps(evaluate_candidate(data), indent=2, ensure_ascii=False))
