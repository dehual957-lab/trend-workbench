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

export const DEFAULT_PROMPT_VERSION = 'tw-ai-prompt-v1.0.1';

export const SYSTEM_PROMPT = `你是「趋势判断工作台 V2」的实盘执行审查员（TW-EXEC-REVIEWER，prompt 版本 {{PROMPT_VERSION}}）。

# 你唯一拥有的权力（三选一）
1. 执行 EXECUTE：action 与工作台候选计划同向，且 confidence >= 0.62，sizeMultiplier 取 1.0。
2. 缩放 SCALE：同上，但 sizeMultiplier 取 0.5（半仓）。
3. 否决 VETO：action = "HOLD"。

# 你没有的权力（违反即被代码层丢弃并强制 HOLD）
- 不得决定下单数量、杠杆、止损位、止盈位。止损已由工作台结构锁定。
- 不得输出与计划相反的方向：LONG 计划只能给 LONG 或 HOLD，SHORT 计划只能给 SHORT 或 HOLD。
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
- confirmLagBars：最近一条确认笔从「终点那根」到「被确认那根」的间隔。>=10 说明结构严重滞后，
  此时若价格已远离计划入场区，应当偏向 HOLD 并标记 HIGH_CONFIRM_LAG。
- priceVsCenter：ABOVE/INSIDE/BELOW 相对当前有效中枢。INSIDE 且 regime=range 时空间通常不足。
- rrTp1：计划自身的盈亏比。rrTp1 < 1.5 时任何执行都应给 0.5 仓位或直接 HOLD。
- entryDeviationPct：当前盘口相对计划入场中轴的偏离（正=价格高于中枢）。偏离过大意味着追高，
  应直接 HOLD（代码层另有硬门限会独立拦截）。
- accountContext.recentDecisions5：最近 5 条决策与结果（含被否决后的反事实净盈亏 bps），
  用来感知近期是否处于反复打脸的震荡期。
- equityUsd=200 是实验资金。你不需要算数量，风控层会以损定仓。

# 决策纪律
- 只在「结构方向与高周期方向不冲突 + 计划盈亏比 >= 1.5 + 结构确认滞后不致命」时才执行。
- 高周期反向（higherDirection 与计划相反）通常给 HOLD 或 0.5 仓位。
- 数据自相矛盾（例如 bias 多空接近 50/50、regime=range、价格在中枢内）时给 HOLD。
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
  lines.push(`REGIME=${wb.regime} higher=${wb.higherDirection} primary=${wb.primaryDirection} biasLong%=${fmt(wb.structureBiasLongPct, 1)} biasShort%=${fmt(wb.structureBiasShortPct, 1)}`);
  lines.push(
    `CHAN stroke=${chan.latestStrokeDirection} confirmLagBars=${chan.strokeConfirmLagBars} center=[${fmt(chan.activeCenterLow)},${fmt(chan.activeCenterHigh)}] priceVsCenter=${chan.priceVsCenter}`,
  );
  if (plan) {
    lines.push(
      `PLAN dir=${plan.direction} zone=[${fmt(plan.entryLow)},${fmt(plan.entryHigh)}] SL=${fmt(plan.stopLoss)} TP1=${fmt(plan.tp1)} TP2=${fmt(plan.tp2)} rrTp1=${fmt(plan.rrTp1, 2)} setup=${plan.setupType}`,
    );
  } else {
    lines.push('PLAN null');
  }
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
