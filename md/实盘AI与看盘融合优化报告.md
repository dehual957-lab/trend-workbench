# 实盘 AI 与看盘能力融合优化报告

> 日期：2026-11-30 · 部署：VPS `165.154.241.112` · 代码基线：`675e455`
> 范围：`work/trade-engine` 决策链路 + `work/chan-market` 分析能力 + VPS 运行态

## 一、结论

本轮完成了三段审计（融合链路、VPS 运行态、决策样本），并落地了 6 项改造：

1. AI 快照从「单个候选计划 + 少量结构字段」扩展为「多空双侧计划 + 工作台判断 + ADX/波动分位 + 4h 语境 + MACD + 三因子汇合 + 缠论买卖点 + 主动买卖流」。
2. 候选计划按 4h 方向对齐排序，并剔除陈旧触发计划（>24 根）与过期未触发计划。
3. AI 可以在工作台给出的多空两侧计划中选择执行方向，而不必被迫审查一个与结构冲突的单边计划。
4. 提示词升级到 `tw-ai-prompt-v1.2.0`：修正 confirmLag 的过度劝退、改用账户真实权益、要求引用汇合与动能证据。
5. 新增期货 1m 主动买卖流采集（失败自动降级 null），补齐此前恒为 null 的 FLOW 行。
6. BTCUSDT 已启用；每日账本备份任务已安装到 VPS。

## 二、审计发现

### 2.1 融合链路

- 候选计划只取一条（triggered 优先），不校验与 4h 方向、MACD/量能汇合、计划年龄的关系；当工作台给出与结构相反的计划时，AI 只能否决。
- 提示词把 `confirmLagBars >= 10` 描述为「结构严重滞后」，而缠论确认天然滞后 10–40 根，导致模型系统性偏 HOLD。
- 提示词写死「equityUsd=200 是实验资金」，与账户实际权益（约 60.2 USDT）不符。
- 看盘工具已算好的能力未被使用：`analysis.macd`、`confluence`（MACD/量能/高周期三因子）、`signals`/`tradeSetups`、`regime.adx/volatilityPercentile`、4h 的笔/中枢/regime；`spot-flow`/`breakout-vwap` 从未被引擎调用，FLOW 行永远为 null。

### 2.2 VPS 运行态

- 无阻断：`trade-engine` 与 `workbench` 均 active、NRestarts=0，LIVE 模式、feed HEALTHY、对账每 60s clean，控制面鉴权正常。
- 4 条历史决策全部 HOLD（置信度 0.30–0.45），原因高度一致：计划做多但 4h 反向、笔向下、confirmLag 16–24、价格在中枢内、RR 贴门槛——与融合缺口吻合。
- 单次 AI 耗时 7–12 秒，贴近 15 秒超时；completion tokens 超过配置文件里的 800（Anthropic 协议路径实际上限 2400）。
- 缺少每日账本备份任务。

## 三、改动明细

| 模块 | 改动 |
| --- | --- |
| `src/scanner/feature-builder.ts` | 快照新增 `toolDecision/marketState/higherContext/macd/confluence/signals/plans`；候选计划双侧各取最佳、按 4h 方向对齐、剔除陈旧计划；返回 `plans` 数组 |
| `src/scanner/taker-flow.ts` | 新增：拉取目标 1h 内最后 60 根 1m K 线，计算主动买入占比；网络/字段异常返回 null |
| `src/index.ts` | 并行采集主动买卖流；按 AI 动作在双侧计划中选择对应计划；记录选择日志与方向冲突日志 |
| `src/ai/prompt.ts` | v1.2.0：解释新字段与 confirmLag 语义、真实权益、双计划选择、汇合/动能证据纪律；序列化新增 TOOL/REGIME/HIGHER/CONFLUENCE/MACD/SIGNALS/PLAN_L/PLAN_S |
| `config/ai-live.json` | 启用 BTCUSDT；`promptVersion` 改为 `tw-ai-prompt-v1.2.0` |
| `tests/*` | 新增 taker-flow 测试；同步快照夹具、配置断言与混沌 mock 的计划回显格式 |

风控硬约束未改动：200U 基线、1× 逐仓、最大持仓 1、日亏 5%、总回撤 20%、置信度 0.62、以损定仓与 minNotional 强拦截全部保持原样。

## 四、验证

### 4.1 本地

| 检查 | 结果 |
| --- | --- |
| `npm run typecheck --prefix work/trade-engine` | 通过 |
| `npm run test:unit --prefix work/trade-engine` | 158/158 |
| `npm test --prefix work/trade-engine`（含混沌） | C1–C4 + C2-full 全部通过，重复下单=0 |
| `npm run typecheck --prefix work/chan-market` | 通过 |
| `npm test --prefix work/chan-market` | 534/534 |
| `npm run build --prefix work/chan-market` | 通过 |

### 4.2 VPS

| 检查 | 结果 |
| --- | --- |
| `git pull` → `675e455` | 完成 |
| `npm ci` + `typecheck` + `test:unit` | 158/158 |
| 引擎重启 | active；prompt=`tw-ai-prompt-v1.2.0`；BTC/ETH/SOL 三个标的均加载 1× 逐仓 |
| 预检 | PASS=18 WARN=1 FAIL=0（WARN 为 BTC 在 60U 下受最小名义约束） |
| 账本备份 | `/etc/cron.daily/trade-engine-backup` 已安装 |

### 4.3 首轮运行发现与修正（重要）

部署后首轮实测（19:00–22:00 UTC，共 12 条决策）全部落入 `AI_FALLBACK_HOLD`，未产生真实 AI 判断：

- 21:00/22:00：`TRUNCATED`（finish_reason=length），新提示词让推理输出超过 2400 token 上限；
- 23:00：`TIMEOUT`，15 秒超时不足以完成约 2750 token 的输出；
- 12 条均为安全降级 HOLD，未触发任何下单，未造成风险事件。

用真实历史快照做探针（`maxTokens=4096`、`timeout=60s`）：调用成功，延迟 **20.5 秒**、输出 **2750 token**、`finish_reason=end_turn`，决策 HOLD/0.32。

修正：`config/ai-live.json` 调整为 `maxTokens=4096`、`timeoutMs=45000`，并同步配置测试断言。该参数只影响预算与等待上限，不改变任何风控门禁。

第二次实测（00:00 UTC，决策 17–19）：

- SOLUSDT 成功返回真实决策（HOLD/0.40，无 fallback）；
- BTCUSDT 在 4096 token 仍被截断（`TRUNCATED`）；
- ETHUSDT 输出完整但 reasoning 超过 400 字，被严格 schema 判为 `SCHEMA_MISMATCH` 降级。

再次修正：

- `maxTokens=8192`、`timeoutMs=90000`，给推理输出留足余量；
- `parseAiDecision` 对 reasoning 超过 400 字的完整 JSON 做截断后继续校验（reasoning 只是解释字段，不应因此丢掉一次真实决策），其余字段仍严格校验。

第三次实测（01:00 UTC，决策 20–22）：

| 标的 | 动作 | 置信度 | 耗时 | 输出 token | 裁决 |
| --- | --- | --- | --- | --- | --- |
| BTCUSDT | HOLD | 0.25 | 20.4s | 2476 | VETOED_BY_AI |
| ETHUSDT | HOLD | 0.42 | 20.5s | 2478 | VETOED_BY_AI |
| SOLUSDT | HOLD | 0.38 | 26.9s | 3320 | VETOED_BY_AI |

三标的全部真实返回，无 fallback。ETH 的否决理由明确引用了实时盈亏比（价格已跌破 SHORT 入场区，实时 RR≈1.2）、MACD hist3 扩张、结构偏多 79%、ADX 20.7 与中枢位置，证明新证据已进入决策而非空转。

当前仍无成交（`trade_intents=0`）：三条决策的置信度均低于 0.62 门槛，且证据确实混合。这是判据生效的结果，不是故障；未通过降低门槛或放宽风控来制造交易。

## 五、BTCUSDT 的现实约束

- BTCUSDT 合约规则：`step=0.001`、`minQty=0.001`、`minNotional=50`；当前价格约 6 万 USDT，最小可下数量 0.001 BTC 的名义价值约 60.6 USDT。
- 当前权益 60.20 USDT × 85% 名义上限 = 51.17 USDT，装不下最小数量，算仓向下取整后为 0，会被 `BELOW_MIN_NOTIONAL/QTY_ROUNDED_TO_ZERO` 强制拒单。
- 因此 BTC 现在能正常跑完「扫描 → 计划 → AI 决策 → 风控裁决 → 拒单留痕」全链路，但无法实际开仓；把权益补到约 **72 USDT** 以上（0.001 BTC 名义 ≤ 85% 权益）后即可实际成交。不建议通过提高 `maxNotionalPct` 或加杠杆绕过该约束。

## 六、后续建议

1. 观察 00:00 UTC 起的新一轮三标的决策，确认不再出现 `AI_FALLBACK`，且快照新字段、双侧计划与主动买卖流已进入 AI 输入。
2. 若仍长期 HOLD，按决策详情中的 `CONFLUENCE/MACD/HIGHER` 证据复盘是「市场确实无机会」还是「提示词仍偏保守」，再决定是否调整提示词（不放宽风控门禁）。
3. 权益提升到 ~72 USDT 以上后再评估 BTC 的实际成交表现。
## 七、计划直驱模式与自动交易面板（追加）

参照原作者未发布的「自动交易」形态，新增两项能力：

### 7.1 `decisionPolicy = PLAN_FIRST`

- 工作台候选计划（已按 4h 方向对齐、剔除陈旧计划）触发后，直接进入风控门禁：位置偏离、实时 RR、仓位上限、日亏/回撤、最小名义等**全部保留**。
- AI 改为**并行异步顾问**：不再阻塞下单、不再一票否决；结果回来后回填 `ai_decisions` 与 `decision_audit`，用于复盘与后续调参。
- `AI_VETO` 仍是默认安全模式；配置文件显式选择 `PLAN_FIRST` 才启用计划直驱。
- 决策审计新增异步回填路径，AI 超时/截断不会影响交易执行。

### 7.2 看板「自动交易」入口

- 左侧栏底部新增「自动交易」按钮，弹窗展示：账户权益/可用/未实现盈亏、持仓数、启用标的与周期、决策策略、最近检查时间、行情与对账状态、暂停新开仓、打开实盘观测。
- 暂停开仓需二次确认；恢复仍只走 SSH `scripts/control.ts resume`，前端不提供恢复入口。
- 已用本地构建在浏览器中验证离线态渲染与交互；VPS 部署后连接真实引擎显示在线数据。

### 7.3 验证

| 检查 | 结果 |
| --- | --- |
| `npm run typecheck --prefix work/trade-engine` | 通过 |
| `npm run test:unit --prefix work/trade-engine` | 161/161（新增 PLAN_FIRST 门禁用例） |
| 混沌 C1–C4 + C2-full | 全过，重复下单=0 |
| `npm run typecheck --prefix work/chan-market` | 通过 |
| `npm test --prefix work/chan-market` | 534/534 |
| `npm run build --prefix work/chan-market` | 通过 |
| 浏览器 | 自动交易面板离线态、暂停按钮禁用、观测跳转正常 |

---

## 八、后续更正（2026-11-30 深夜）

对照项目说明与前端实际渲染后确认：主图「入场区间/止损/第一止盈/第二止盈」与「后续点位预判」来自 **forecast**，`analysis.tradePlans` 只是折叠的「历史计划记录」。因此执行源最终由 tradePlans 改为 **forecast**：

- 方向取 `forecast.direction`（neutral 不交易）；
- 价位取对应 side 的 `zoneLow/zoneHigh`、`invalidationPrice`、`targets`；
- 按 `triggerRule` 校验目标 K 线收盘确认；
- AI 只能评审 `PLAN_PREF`，不得改选方向；
- 提示词升级 `tw-ai-prompt-v1.2.1`。

详见 [自动交易完整流程与运行手册](自动交易完整流程与运行手册.md) 第 3.3 与第 10 节。测试夹具已改为「末价锚定的趋势+波动」序列，确保 forecast 在最新 K 线上有确认计划。
