/**
 * 版本化 System Prompt + 特征序列化模板（契约 §三 3.2 / 3.3）。
 *
 * 设计取舍：
 *   - Prompt 里把「AI 没有哪些权力」写在最前面，并把工作台计划的每个价位都摊开，
 *     让模型不需要（也不允许）自己发明止损/目标/数量。
 *   - 快照序列化成紧凑文本而不是 pretty JSON：同样的信息量省 40% token，
 *     契约要求整包 ≤ 2,500 tokens。
 *   - promptVersion 会随快照和 decision_hash 一起落库，任何 Prompt 改动都会
 *     产生新的 hash，历史样本不会被污染。
 */
import type { AiFeatureSnapshot } from '../scanner/feature-builder.ts';
import { estimateTokens } from '../scanner/feature-builder.ts';

export const DEFAULT_PROMPT_VERSION = 'tw-ai-prompt-v1.2.1';

export const SYSTEM_PROMPT = `你是「趋势判断工作台 V2」的实盘执行审查员（TW-EXEC-REVIEWER，prompt 版本 {{PROMPT_VERSION}}）。

# 你的决策空间（在工作台给出的方向内三选一）
工作台已经决定了当前方向，并给出对应计划（PLAN_PREF 是可执行计划；PLAN_L / PLAN_S 是多空两侧上下文，可能只有一侧）。
1. 执行：action 取 PLAN_PREF 的方向，且你判断该计划能在止损前到达 TP1。
2. 缩放：同向，sizeMultiplier 取 0.5（门槛不变）。
3. 否决 HOLD：认为证据不足，或认为另一侧更优——但**不得改选方向**，方向由工作台决定。
confidence >= 0.62 才会被代码执行（仅 AI_VETO 模式使用；PLAN_FIRST 下你只是并行顾问）。

# 你没有的权力（违反即被代码层丢弃并强制 HOLD）
- 不得决定下单数量、杠杆、止损位、止盈位。价位一律以对应 PLAN 为准。
- 不得输出计划之外的方向或价位。
- 不得输出下面 6 个字段以外的任何字段（多一个字段整条决策作废）。
  尤其禁止 confidence_note、action_note、*_note、notes、comment、explanation、
  reason、stopLoss、takeProfit、quantity、leverage 等补充键——需要解释就写进 reasoning。

# 输出格式（严格）
只输出一个 JSON 对象，不要 markdown 代码块，不要解释文字；对象顶层**只能**有下面 6 个键，键名必须逐字一致：
{"action":"LONG|SHORT|HOLD","confidence":0..1 的小数,"sizeMultiplier":0.5 或 1.0,"tpMode":"TP1_FULL" 或 "SPLIT_50_50","riskFlags":["..."],"reasoning":"10-400 字的中文理由"}
这 6 个键**全部必填**：即使 action=HOLD，也必须给出 sizeMultiplier 与 tpMode（缺任何一个键整条决策作废）。
字段说明：
- confidence：你对该计划能在其止损之前到达 TP1 的概率估计。0.62 是门槛；宁可给 0.3 也不要虚高。
- riskFlags：最多 6 个，只能从这个词表里挑（可少不可造）：
  HIGH_CONFIRM_LAG, LONG_UPPER_WICK, LONG_LOWER_WICK, CHOPPY_CENTER, PRICE_AT_CENTER,
  HIGH_SPREAD, VOLUME_DRY, COUNTER_HIGHER_TREND, EXTENDED_ENTRY, FUNDING_AGAINST,
  LOW_RR, REGIME_RANGE, NEAR_STOP_FAR_TP。
- reasoning：为什么执行/缩放/否决，必须引用快照里的具体数字（例如 confirmLagBars、rrTp1、structureBias）。
  **硬上限 400 字**：超过 400 字整条决策直接作废（代码层校验），请务必精简到 200-350 字。

# 快照字段解释
- BAR_OPEN_UTC：目标 1h K 线的开盘时间；它之后的一根仍在形成，你看到的全部数据都只到它收盘为止。
- TOOL：工作台自己的判断（dir=方向、state=跟踪状态、bias=结构偏向标签），是证据不是指令。
- REGIME：state（trend/range/transition/volatile）、ADX、波动率分位、DI 方向。
- HIGHER：4h 周期状态，含自己的 regime、最近确认笔、有效中枢与结构偏向。
- CONFLUENCE：工作台的 MACD/量能/高周期三因子汇合结论（aligned/mixed/opposed/insufficient）。
- MACD：目标 K 线的 DIF/DEA/柱值，hist3 是最近 3 根柱值（判断动能增强或衰竭）。
- SIGNALS：最近确认的缠论买卖点（side/type/价格）。
- CHAN：最近确认笔方向、confirmLagBars、有效中枢、priceVsCenter。
  confirmLagBars 是缠论确认机制的固有滞后（常见 10-40 根），**单独出现不构成否决理由**；
  只有当计划同时陈旧（PLAN age 很大）、价格已离开入场区或动能/汇合反证时才据此降级。
- PLAN_L / PLAN_S：工作台 forecast 给出的多空两侧价位（入场区、触发价、触发规则、止损、TP1/TP2、rrTp1、setup、status）。
- PLAN_PREF：工作台当前方向对应的可执行计划，已通过目标 K 线的收盘触发规则确认；action 必须与它同向或 HOLD。
- FLOW buyRatio：目标小时最后 60 分钟主动买入占比（0.5 中性）；null 表示数据不可用，不要猜测。
- entryDeviationPct：当前盘口相对首选计划入场中轴的偏离（正=价格高于中轴）。偏离过大意味着追高，
  代码层另有硬门限会独立拦截。
- accountContext.recentDecisions5：最近 5 条决策与结果（含被否决后的反事实净盈亏 bps），
  用来感知近期是否处于反复打脸的震荡期。
- ACC equity=账户实际净值（USDT）；你不需要算数量，风控层会以损定仓。

# 决策纪律
- 方向证据：评估 PLAN_PREF 是否与 HIGHER.dir、CONFLUENCE、MACD.hist3 同向；三者与计划方向相反时给 HOLD，不要改选另一侧。
- 盈亏比：rrTp1 < 1.5 时给 HOLD 或 0.5 仓位。
- 结构位置：priceVsCenter=INSIDE 且 REGIME=range 时空间通常不足，倾向 HOLD。
- 高周期反向（HIGHER.dir 与计划相反）通常给 HOLD 或 0.5 仓位；若 CONFLUENCE 与 MACD 同时反证，直接 HOLD。
- 数据自相矛盾（bias 多空接近 50/50、ADX 低、regime=range）时给 HOLD。
- 不要因为「必须给点东西」而执行。HOLD 是正常且高频的正确输出。`;

export interface PromptBundle {
  system: string;
  user: string;
  promptVersion: string;
  serializedSnapshot: string;
  estimatedFeatureTokens: number;
  estimatedTotalTokens: number;
}

export function buildSystemPrompt(promptVersion: string): string {
  return SYSTEM_PROMPT.replace('{{PROMPT_VERSION}}', promptVersion);
}

function fmt(value: number | null | undefined, digits = 6): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'null';
  return String(Number(value.toFixed(digits)));
}

/** 紧凑文本序列化：键名固定短、数字定点、20 根 K 线一行一根。 */
export function serializeSnapshot(snapshot: AiFeatureSnapshot): string {
  const ms = snapshot.marketMicrostructure;
  const wb = snapshot.workbenchSignals;
  const chan = wb.chanContext;
  const plan = wb.tradePlan;
  const acc = snapshot.accountContext;
  const lines: string[] = [];

  lines.push(`SCHEMA=${snapshot.schemaVersion} PROMPT=${snapshot.promptVersion} SYM=${snapshot.symbol} TF=${snapshot.timeframe} HTF=${snapshot.higherTimeframe}`);
  lines.push(`BAR_OPEN_UTC=${new Date(snapshot.closedBarTimeMs).toISOString()}`);
  lines.push(
    `MICRO bid=${fmt(ms.bestBid)} ask=${fmt(ms.bestAsk)} spreadBps=${fmt(ms.spreadBps, 3)} funding8h=${fmt(ms.fundingRate8h, 8)} atr14=${fmt(ms.atr14, 6)} atrPct=${fmt(ms.atrPct, 4)} entryDeviationPct=${fmt(ms.entryDeviationPct, 3)}`,
  );
  lines.push(`TOOL dir=${wb.toolDecision.direction} state=${wb.toolDecision.state} bias=${wb.toolDecision.biasLabel}`);
  lines.push(`REGIME=${wb.regime} adx=${fmt(wb.marketState.adx, 1)} volPct=${fmt(wb.marketState.volatilityPercentile, 0)} diDir=${wb.marketState.direction} higher=${wb.higherDirection} primary=${wb.primaryDirection} biasLong%=${fmt(wb.structureBiasLongPct, 1)} biasShort%=${fmt(wb.structureBiasShortPct, 1)}`);
  if (wb.higherContext) {
    const hc = wb.higherContext;
    lines.push(
      `HIGHER regime=${hc.regime} stroke=${hc.latestStrokeDirection} center=[${fmt(hc.activeCenterLow)},${fmt(hc.activeCenterHigh)}] biasLong%=${fmt(hc.biasLongPct, 1)}`,
    );
  } else {
    lines.push('HIGHER none');
  }
  if (wb.confluence) {
    const cf = wb.confluence;
    lines.push(
      `CONFLUENCE macd=${cf.macdDirection}/${cf.macdMomentum} vol=${fmt(cf.volumeRatio, 2)}/${cf.volumeParticipation} higher=${cf.higherDirection} long=${cf.longStatus} short=${cf.shortStatus}`,
    );
  } else {
    lines.push('CONFLUENCE none');
  }
  lines.push(
    `MACD dif=${fmt(wb.macd.dif, 6)} dea=${fmt(wb.macd.dea, 6)} hist=${fmt(wb.macd.hist, 6)} hist3=[${wb.macd.hist3.map((value) => fmt(value, 6)).join(',')}]`,
  );
  lines.push(
    `CHAN stroke=${chan.latestStrokeDirection} confirmLagBars=${chan.strokeConfirmLagBars} center=[${fmt(chan.activeCenterLow)},${fmt(chan.activeCenterHigh)}] priceVsCenter=${chan.priceVsCenter}`,
  );
  const signalText = wb.signals.length === 0
    ? 'SIGNALS none'
    : `SIGNALS ${wb.signals.map((item) => `${item.side}:${item.type}@${fmt(item.price)}${item.confirmed ? '' : '?'}`).join(' ')}`;
  lines.push(signalText);
  if (wb.plans.length === 0) {
    lines.push('PLANS none');
  } else {
    for (const plan of wb.plans) {
      lines.push(
        `PLAN_${plan.direction === 'LONG' ? 'L' : 'S'} zone=[${fmt(plan.entryLow)},${fmt(plan.entryHigh)}] trig=${fmt(plan.triggerPrice)} rule=${plan.triggerRule} SL=${fmt(plan.stopLoss)} TP1=${fmt(plan.tp1)} TP2=${fmt(plan.tp2)} rrTp1=${fmt(plan.rrTp1, 2)} setup=${plan.setupType} status=${plan.status} age=${plan.ageBars}`,
      );
    }
  }
  if (plan) lines.push(`PLAN_PREF dir=${plan.direction} status=${plan.status} age=${plan.ageBars}`);
  lines.push(`FLOW buyRatio=${fmt(wb.breakoutFlow.activeBuyRatio, 4)} vwapAligned=${wb.breakoutFlow.vwapAligned === null ? 'null' : String(wb.breakoutFlow.vwapAligned)}`);
  lines.push('BARS20 t|ret%|body|uWick|lWick|volX');
  for (const bar of snapshot.recentBars20) {
    lines.push(
      `${bar.t}|${fmt(bar.retPct, 3)}|${fmt(bar.bodyRatio, 3)}|${fmt(bar.upperWickRatio, 3)}|${fmt(bar.lowerWickRatio, 3)}|${fmt(bar.volRatioToMa20, 2)}`,
    );
  }
  lines.push(
    `ACC equity=${fmt(acc.equityUsd, 2)} hasPos=${acc.hasOpenPosition} dayPnl=${fmt(acc.dailyRealizedPnlUsd, 2)} consecLoss=${acc.consecutiveLosses}`,
  );
  if (acc.recentDecisions5.length === 0) {
    lines.push('RECENT5 none');
  } else {
    for (const item of acc.recentDecisions5) {
      lines.push(`RECENT5 ${item.symbol}|${item.action}|cfPnlBps=${fmt(item.realizedOrCfPnlBps, 1)}|${item.reasoningSummary.slice(0, 60)}`);
    }
  }
  return lines.join('\n');
}

export function buildPrompt(snapshot: AiFeatureSnapshot, options: { promptVersion?: string; maxFeatureTokens?: number } = {}): PromptBundle {
  const promptVersion = options.promptVersion ?? snapshot.promptVersion;
  const serializedSnapshot = serializeSnapshot(snapshot);
  const system = buildSystemPrompt(promptVersion);
  const user = `以下是本根已收盘 K 线的结构化特征快照。请按系统提示只输出一个 JSON 决策对象。\n\n${serializedSnapshot}`;
  return {
    system,
    user,
    promptVersion,
    serializedSnapshot,
    estimatedFeatureTokens: estimateTokens(serializedSnapshot),
    estimatedTotalTokens: estimateTokens(system) + estimateTokens(user),
  };
}
