# 宽池旗舰策略实盘替换与执行层 L1 架构改造施工契约（V2 · 三方红队终审定案版）

> **文档状态**：🟢 **V2 三方红队终审定案版（已逐条吸收量化风控红队 × 执行工程红队 × Gemini 4 Carbon 首席策略红队全部 P0/P1 裁决；待用户一键拍板最终形态后启动编码）**  
> **修订日期**：2026-12-03  
> **前置实证依据**：[全市场359币动态大池与宽分散策略实证及红队终审报告.md](./全市场359币动态大池与宽分散策略实证及红队终审报告.md) · [final_clean_100pct_funding_results.json](../work/freqtrade-lab/user_data/experiments/wide_research/final_clean_100pct_funding_results.json)  
> **目标资金与模式**：淘汰旧 16 币静态实盘，投入 **`$2,000+`（硬锁 `1×` 零杠杆、`ISOLATED`、`ONE_WAY`）** 直接切换宽池策略实盘。

---

## 0. 三方独立红队联审核心纠偏清单（全部实锤、100% 采纳）

| 编号 | 级别 | 提出红队 | 原 V1 方案缺陷（实证铁证） | V2 终版硬性修补 |
| :--- | :---: | :--- | :--- | :--- |
| **F-01** | **🔴 P0** | 红队 1 + Carbon | **12% 黄灯砍半 + 15% 红灯禁开新仓导致致命“空仓死锁”**：实测接入回测后 `$2,000 PORT_B` 4 年收益从 `+98.8%` 崩盘至 **`+5.18%`**（触 15% 退成 100% 现金后永无法涨回 -11% 解封线，装死 4,523 根 4h K 线） | **彻底删除 12%/15% 主动砍仓与禁开新仓！** 保留原单窗 `rv_20d` Vol-Target + 单币 `25%` 交易所灾难止损 + **组合级 `22%` 终极全平硬熔断** + 滑点异常停机（均滑点 `>22 bps`） |
| **F-02** | **🔴 P0** | 红队 1 + Carbon | **双窗 `max(rv_20d, rv_60d)` 属纯负优化**：60d 慢窗产生 2 个月高波幽灵记忆，收益 `-4.9~-6.0pp`、回撤仅降 `0.3pp` | **删除双窗**，保持经过 4 年实证的单一 **`rv_20d`** Vol-Targeting |
| **F-03** | **🔴 P0** | 红队 1 + Carbon | **`$2,000` 规格错配（`44→28` 事后硬截断变形）**：按满血 `LegA=24, K=10` 再硬截 28 槽，`$2,000` 单槽仅 `$33.5`，BTC 被跳过 432 次、盲测从 `+42.1%` 腰斩至 `+25.1%` | **彻底禁止事后硬截断！** `$2,000` 实盘明确锁死两种原生高保真形态供二选一：① **原生紧凑双腿 `PORT_B_2000`**（`LegA=14~16 + LegB K=5~6`，总上限 `24` 槽，`+98.3% / DD 14.2%`）；② **Carbon 极简 20 槽单腿 `TSMOM_ENSEMBLE`**（24h 调仓，20bps 下 `+86.7%` 反超双腿、仅跳过 19 次） |
| **F-04** | **🔴 P0** | 红队 1 | **`2×` 下 `25%` 灾难止损距强平不足 `2.0×`**：2× 强平距 ~50%，扣费后安全垫不足 | 宽池模式**强制硬锁 `leverage === 1`（1× 零强平风险）**，不开放 2× |
| **F-05** | **🔴 P0** | 红队 2 (工程) | **旧 `trade_intents` 1:1 模型与目标权重加减仓根本冲突**，且 `assertBaseline()`（`guard.ts:638`）会在任意 TRIM 后漂移误报停机 | SQLite `v10 → v11` **新建独立聚合仓位账本**（`portfolio_positions`, `position_events`, `rebalance_batches`, `execution_orders`, `emergency_flatten_jobs`, `portfolio_vol_state`），全部加入 `CORE_TABLES`；旧 `trade_intents` 只读保留；`assertBaseline` 兼容汇总 `legacy + position_events` |
| **F-06** | **🔴 P0** | 红队 2 (工程) | **止损双挂期间 `Reconciler` 误杀 + `closePosition` 协议冲突**（`types.ts:132`, `reconciler.ts:255/283`） | ① 实盘编码前先跑币安测试网 `/fapi/v1/algoOrder` 实测确认 `closePosition=true` 参数矩阵（`types.ts` 显式区分 `closePosition?: true` 与 `quantity+reduceOnly` 互斥联合类型）；② 若用显式 `quantity` 双挂替换，在 DB 与 `Reconciler` 引入 **`SUPERSEDED_PENDING_CANCEL`** 单活状态机，新止损未确认 `NEW` 前旧止损绝不撤且对账绝不误杀 |
| **F-07** | **🔴 P0** | 红队 2 (工程) | **熔断抢占、全平重试与 Cutover 缺 `fail-closed`**：`killEngine()` 单轮平仓不重试（`engine.ts:993`）；`DIRTY` 不阻断启动（`index.ts:695`） | ① 引入 `risk_generation` 同步抢占号，22% 熔断立即作废所有在途普通调仓批次；② 持久化 **`emergency_flatten_jobs`** 逐币重试至交易所 `positionRisk=0` 后才撤保护单（杜绝先撤止损裸仓窗）；③ Cutover 启动若交易所残留任何旧仓/普通挂单/Algo 挂单直接 **`fail-closed` 拒绝启动** |
| **F-08** | **🟠 P1** | Carbon | **`UTC 00:00 / 12:00` 整点市价裸奔撞上全市场费率结算与振幅峰值**（12:00 亦聚集 13.2 万次 4h/1h 结算、振幅 413 bps），真实摩擦必达 18~25 bps | **信号与执行解耦**：仍按整点闭合 K 线算权重（防相位退化），**执行延迟至整点后 `+4 分钟`（+0~30s 抖动）避峰**，并采用 **15 秒盘口 `Post-Only (GTX)` 追单（每 3 秒跟买一/卖一）→ 超时市价兜底**，把实盘摩擦压回 `9~12 bps` |
| **F-09** | **🟠 P1** | 红队 2 (工程) | **`/ticker/24hr` 权重误估（1 vs 实际 40）+ `StaleGuard` 仅探针 `symbols[0]` + 前端看板类型缺失** | ① `binance-futures.ts` 补齐端点权重表与原子配额预留，禁止逐单调 `refreshExchange`；② 220 币增量拉取达标完整率 `≥95%` 且所有在途币 100% 齐全才调仓，否则整批跳过；③ 同步升级 `api/types.ts`、`api/state.ts`、`order_logs` 与前端 `work/chan-market/lib/live-strategy-format.ts` |

---

## 一、诚实的风险与预期基准（动代码前共识）

1. **Alpha 源头与死穴**：近 3 年约 85%+ 利润来自空头对冲（吃的是加密山寨结构性稀释抛压，4 年 `β_BTC = -0.094`、`β_Alt = -0.100`、剥离后纯年化 `α = +22.3%`）。最难熬的行情是 **持续 3~6 个月无方向宽幅锯齿 + 暴力 V 反逼空**（如 `2024-08 ~ 2024-11` 水下近 6 个月）。
2. **理性预期打折**：因历史探索存在多重检验（`DSR = 27%~54%`）及 4h 调仓相位差异，**实盘合理预期年化按 `12%~15%`（夏普 `0.8~0.95`）锚定**，最大回撤预期 `14%~18%`，终极熔断 `22%`。
3. **两套高保真 `$2,000` 1× 实盘候选（底层 95% 共享同一套代码，仅配置切换）**：
   - **路线 A（原生紧凑双腿 `PORT_B_2000`）**：`LegA = TSMOM_ENSEMBLE (65%, maxPos=15, 12h)` + `LegB = XS_MOM30 (35%, K=5, B=15, 48h)`，总槽位上限 `24`，`maxGross = 0.95`，`driftBand = 0.28`，剔除 `minNotional > $20` 或接受 BTC ~10% 跳过。特点：15 bps 下 4 年 **`+98.3%`**、盲测 **`+42.1%`**、最大回撤仅 **`14.2%`**，靠空头中性锚压回撤最强。
   - **路线 B（Carbon 极简 20 槽单腿 `TSMOM_2000`）**：`LegA = TSMOM_ENSEMBLE (100%, maxPos=20, 24h 调仓)`，剔除 `BTC $50` 门槛，`maxGross = 0.90`，`maxNet = 0.45`，`driftBand = 0.28`。特点：**代码与运维复杂度减半**，20 bps 高摩擦下 4 年 **`+86.7%`（反超紧凑双腿 `+78.0%`）**、4 年仅跳过 `19` 次、灾难止损触发少一半；未来资金达 `$5,000+` 时配置层一键打开 `LegB` 即可无缝升级满血双腿。

---

## 二、终版施工级工程架构（`work/trade-engine/` + `work/chan-market/`）

### 2.1 SQLite `v10 → v11` 独立宽池账本（`src/db/migrations.ts`）
旧 `trade_intents` 只读保留，新增 6 张核心表并全部加入 `CORE_TABLES`：
1. `portfolio_positions`：主键 `(portfolio_id, symbol, direction)`，维护 `qty`, `avg_entry_price`, `active_stop_algo_id`, `superseded_stop_algo_id`, `stop_price`, `status ('OPEN'|'CLOSING'|'CLOSED')`, `realized_pnl_usd`, `realized_fee_usd`, `realized_funding_usd`；
2. `position_events`：记录每次 `OPEN / ADD / TRIM / CLOSE / CAT_STOP / EMERGENCY_FLATTEN` 的精确成交量、成交价、单笔已实现 PnL/手续费，供 `assertBaseline()` 与 `order_logs` 精确核账；
3. `rebalance_batches`：记录每次调仓的 `batch_id`, `risk_generation`, `bar_close_ms`, `phase ('PLAN'|'CLOSING'|'TRIMMING'|'OPENING'|'DONE'|'ABORTED')`, `universe_count`, `freshness_ratio`；
4. `execution_orders`：关联 `batch_id` 与交易所 `clientOrderId / algoId`，支持断电幂等续跑；
5. `emergency_flatten_jobs`：持久化 22% 熔断或人工急停后的逐币重试队列，直至交易所实查 `positionRisk = 0` 且 `openAlgoOrders = 0`；
6. `portfolio_vol_state`：持久化最近 120 根 4h 真实 MTM 收益率序列，重启后无缝续算 `rv_20d`。

### 2.2 核心模块清单
1. **`src/config.ts`**：新增 `strategy: 'wide_portfolio_b'` 与 `widePortfolio` Schema；宽池模式硬锁 `leverage === 1`、`maxNotionalPct <= 0.95`、`maxConcurrentPositions ∈ [1, 36]`、`catastrophicStopPct = 0.25`、`emergencyKillDdPct = 0.22`；旧策略分支 `maxConcurrentPositions <= 6` 零破坏。
2. **`src/scanner/wide-universe.ts`**：
   - `BinanceRequestScheduler` 升级为端点权重登记表（`/ticker/24hr = 40` 等全部精确登记）+ 原子配额预留；
   - 冷启动分批拉取 220 币 380 根 4h K 线并本地缓存；每 4h 收线后增量拉 `limit=3`（~260 权重）；
   - 完整率门禁：候选池新鲜度 `< 95%` 或任一在途持仓币拉取失败 → 跳过本轮调仓（绝不用残池下单）；
   - 退市预警：`deliveryDate - now < 7d` 或 `status !== 'TRADING'` 立即将目标权重强制归 0。
3. **`src/strategy/wide-portfolio-b.ts`**：
   - 纯函数确定性实现 `TSTAT + EMA_CROSS + DONCH_POS`（7d/14d/30d）+ `XS_MOM30`（当 `legBWeight > 0`）+ 单窗 `rv_20d` Vol-Target + `28%` 漂移死区 + `|Δ| >= max(28%*target, minNotional, $10)`；
   - 配套 Python↔TS 30 截面黄金夹具 Parity 单测（误差 `< 1e-6`）。
4. **`src/execution/net-rebalancer.ts` & `src/brokers/binance-futures.ts`**：
   - **微结构降摩擦执行器**：信号在整点闭合 K 线算完，调仓延迟至 **`+4 分钟`（+0~30s 抖动）** 执行；每单先发 **`Post-Only (GTX)` 盘口限价追单 15 秒（每 3 秒跟价），超时转市价兜底**；盘口点差 `> 30 bps` 跳过新开仓；
   - **三阶段顺序**：阶段 1 平仓/反向平旧 → 阶段 2 减仓 `TRIM` → 阶段 3 开新/加仓 `ADD`；每步提交前校验 `risk_generation` 是否已作废；
   - **灾难止损单活状态机**：测试网先实测验证 `/fapi/v1/algoOrder` 的 `closePosition=true` 互斥协议（`types.ts` 拆清联合类型）；需替换止损时采用 `SUPERSEDED_PENDING_CANCEL` 状态（新单确认 `NEW` 后再撤旧单，`Reconciler` 豁免 supersede 组防误杀）。
5. **`src/risk/guard.ts` & `src/execution/reconciler.ts`**：
   - 宽池模式关闭传统单笔连亏冷却，保留当日 MTM `-5%` 禁开新仓 + 连续批次均滑点 `> 22 bps` 告警停开新仓 + **`22%` MTM 终极硬熔断**（同步写 `global_killed + risk_generation` → 投递 `emergency_flatten_jobs` → 先市价平仓确认归零 → 再撤 Algo 保护单）；
   - `getOpenOrders` 与 `getOpenAlgoOrders` 改为并行双发，任一路失败即 `DIRTY`；
   - **Cutover `fail-closed` 启动门禁**：切换到 `wide_portfolio_b` 首次启动时，若交易所仍存在未归零仓位或任何挂单/Algo 挂单，直接拒绝启动，彻底杜绝旧 16 币残留失管。
6. **看板同步**：同步更新 `work/trade-engine/src/api/{types,state}.ts`（输出聚合持仓与批次状态）与 `work/chan-market/lib/live-strategy-format.ts`（中英文策略名与看板展示）。

---

## 三、分步安全点火路径（严格无裸奔）

1. **阶段 0（编码与离线全量验收）**：`typecheck` + 全部原单测 + 新增 6 组宽池专测 + Python↔TS Parity `< 1e-6` + 24 仓混沌故障测试（含 Algo 撤改超时、429/418、熔断抢占与重试归零、v10 真实生产库副本升 v11）全部 PASS；
2. **阶段 1（0~72h 币安测试网 + 实盘行情 `PAPER` 验机）**：验证 `/fapi/v1/algoOrder` 真实参数、0 裸仓 >5s、0 未处理 `-4120/-2019`、+4min 错峰 + GTX 追单实测滑点中位数 `≤ 12 bps`；
3. **阶段 2（淘汰旧 16 币 & 两步实盘爬坡）**：
   - 彻底结清旧 16 币仓位与挂单（交易所全归零），热备 SQLite v10，切入新引擎；
   - **第 1~14 天（半程安全点火）**：先跑 `$1,000` / 12 槽起步（或 50% 槽位），硬止损红线：实盘回撤 `≥ 6%` 或连续 3 日跟踪误差 `> 2×` 影子或 `minNotional` 跳过 `> 8%` 即自动停机复盘；
   - **第 15 天起（满配 `$2,000+`）**：验真无异常后一键放开满额槽位（20 槽单腿或 24 槽紧凑双腿）。

---

## 四、附：双腿 `PORT_B` ↔ Carbon 20 槽单腿 `TSMOM_ENSEMBLE` 一键切换永久备忘录

> **用户特别备忘**：本系统底层代码对两种形态 100% 通用，仓库 `work/trade-engine/config/` 永久预置两套开箱即用配置模板，未来如需在“低回撤双腿”与“极简高抗摩擦单腿”之间切换，**无需改一行代码**，仅需切换配置文件（或修改下表 5 个字段）：

| 配置项 | 主配置：原生紧凑双腿 `ai-live-wide-portb-2000.json`（当前默认） | 备用配置：Carbon 极简 20 槽单腿 `ai-live-wide-tsmom-20s-24h.json` |
| :--- | :---: | :---: |
| **`widePortfolio.legAWeight / legBWeight`** | `0.65 / 0.35`（开启第二腿 `XS_MOM30`） | **`1.00 / 0.00`**（关闭 `XS_MOM30`，纯三公式集成 `TSMOM`） |
| **`widePortfolio.legAMaxPositions`** | `15`（配合 `legBKPerSide: 5`，总上限 `24` 槽） | **`20`**（总上限 `20` 槽） |
| **`widePortfolio.rebalanceHoursA`** | `12`（每 12h 调仓） | **`24`**（每 24h 调仓，单量更克制） |
| **`widePortfolio.excludeMinNotionalAboveUsd`** | `100`（若想彻底零跳过可改 `20` 剔除 BTC `$50`） | **`20`**（剔除 BTC `$50` 门槛，4 年仅跳过 19 次） |
| **适用场景** | 实盘滑点可控（`≤15 bps`）、追求更低最大回撤（`14.2%`）与双腿互补 | 若实盘高摩擦接近 `20 bps` 或追求极简低运维（20 bps 下 `+86.7%` 反超双腿）；未来资金增至 `$5,000+` 可再一键切回满血双腿（`legA=24, K=10, maxConcurrentPositions=36`） |

