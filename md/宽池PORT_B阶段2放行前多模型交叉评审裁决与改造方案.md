# 宽池 PORT_B 阶段 2 放行前多模型交叉评审裁决与改造方案

> **日期**：2026-12-04
> **评审对象**：主线已落地的宽池后端（`work/trade-engine/src/{strategy,execution,scanner,db,acceptance}/wide-*`、`net-rebalancer.ts`、`reconciler.ts`、`guard.ts`）
> **契约依据**：[旗舰双腿PORT_B实盘替换与执行层L1架构改造送审方案.md](./旗舰双腿PORT_B实盘替换与执行层L1架构改造送审方案.md)
> **前置进度**：阶段 0 离线验收通过；阶段 1 测试网 algoOrder 双协议实网 PASS、72h PAPER 长跑在 VPS 运行中；阶段 2 未启动
> **裁决**：⛔ **不放行阶段 2 真金实盘。** 三个独立模型一致给出「不放行」，且第四方逐行复核确认 11 条 P0。

---

## 一、评审方法与独立基线

### 1.1 四模型交叉

| 角色 | 模型 / provider | 维度 | 结论 |
| --- | --- | --- | --- |
| 红队 1 | Gemini 4 Carbon / Antigravity_dehua | 策略数学与风控 | 8 条，不放行 |
| 红队 2 | DeepSeek V4.1 Flash / Codex（reasoningEffort=max） | 执行协议与对账 | 18 条，不放行 |
| 红队 3 | Gemini 4 Hydrogen / Antigravity_dehua | 数据账本与验收口径 | 18 条，不放行 |
| 裁决方 | Claude Opus 5.5（本线程） | 逐行复核、剔误报、合成 | 见下 |

> 红队 3 首次派发（Gemini 4 Neon / Antigravity_xueyou）因个人配额耗尽失败，换 Hydrogen 重派，审计范围未改。该失败任务已 `task_cancel` 清理。

每个红队均被要求：**不采信契约与验收报告，一切以代码为准**；区分【实锤】与【推测】；只读、禁改代码、禁下单、禁读 `.env`。

三份完整报告见 [宽池PORT_B阶段2前多模型交叉评审资料包](./宽池PORT_B阶段2前多模型交叉评审资料包/)。

### 1.2 裁决方独立基线（不采信报告数字）

```
npm run typecheck --prefix work/trade-engine   → PASS
npm test --prefix work/trade-engine            → 357/357 PASS（全 glob，419s）
```

> 阶段 0 报告的 347、红队的 351 都是 `test:unit` 子集，非全量。**357 条全绿与下文 11 条 P0 并存**，正是本方案的核心论点。

---

## 二、裁决方逐行确认的实锤（11 P0 + 5 P1）

以下每条都由裁决方回读代码确认，非转述红队。

### P0-A｜未知下单结果按陈旧快照兜底 → 非 reduceOnly 腿双倍开仓

**证据链**
- [net-rebalancer.ts:628-635](../work/trade-engine/src/execution/net-rebalancer.ts)：`safeQueryOrder` 对**任何异常**一律 `return null`
- 同文件 GTX 收尾：`const finalSnap = (await this.safeQueryOrder(...)) ?? activeOrder;`
- 随后 `const fallbackQty = remainingQtyOf();` 按 `finalSnap.executedQty` 算残量

**触发场景**：撤单请求发出的瞬间订单成交，且紧接着的查单因超时/429 失败 → `finalSnap` 回退到**撤单前的陈旧快照** → 已成交量被低估 → 残量虚高 → 市价兜底再下一单。

**后果**：`OPEN`/`ADD` 腿**不带 reduceOnly**，交易所不会拦，直接**双倍仓位**。这会在实际效果上击穿 `1×` 硬锁与 `maxNotionalPct`。`CLOSE`/`TRIM` 腿有 reduceOnly 兜底，不受此害。

**最小修复**：未知结果时**禁止兜底**。`safeQueryOrder` 返回 null 即视为 unknown-outcome，标记该腿 `UNKNOWN` 并跳过市价兜底，交由对账在下一轮以交易所实查收敛。宁可欠配一轮，不可双倍。

---

### P0-B｜生产模板 `equitySource` 与峰值权益不同源 → 阶段 2 第一天误触终极熔断

**证据链**

| 位置 | 事实 |
| --- | --- |
| `config/ai-live-wide-portb-2000.json:8`、`ai-live-wide-tsmom-20s-24h.json:8` | 均为 `"equitySource": "CONFIG"`，`accountEquityUsd: 2000`，**无 `equityCapUsd`** |
| [index.ts:663](../work/trade-engine/src/index.ts) | 启动用**交易所真实钱包余额**播种当日行 → `peak_equity_usd = wallet` |
| [wide-runner.ts:192-195](../work/trade-engine/src/execution/wide-runner.ts) | CONFIG 模式 `equityUsd = accountEquityUsd + 已实现 + 浮盈`，**基数是配置值** |
| [guard.ts:933-934](../work/trade-engine/src/risk/guard.ts) | `mtmDdPct = (peak − equity)/peak`，`≥ 22%` → `emergencyKill` |

**触发阈值**：`wallet / accountEquityUsd ≥ 1/(1−0.22) = 1.2821`。

**最要命的是它恰好命中契约写明的阶段 2 爬坡计划**（第三节「第 1~14 天先跑 `$1,000`」）：钱包 $2,000、配置 `accountEquityUsd: 1000` → `mtmDd = 50%` → **启动后第一根 bar 直接 22% 全平**。

阶段 1 在 VPS 上已踩过此坑（阶段 1 报告 E.3），但**只改了 VPS 临时配置，仓库两份正式模板一行未动**——修复知识没有回流。

**最小修复（无需改代码）**：`equityCapUsd` 字段已存在且 `index.ts:664` 会 `min(wallet, cap)`。
- 爬坡期：`accountEquityUsd: 2000` + `equityCapUsd: 1000`
- 满配期：两份模板统一改 `"equitySource": "EXCHANGE"`
- 补一条 preflight 断言：宽池模式下 `equitySource=CONFIG` 且未设 `equityCapUsd` 时，若 `wallet > accountEquityUsd × 1.28` 直接 FAIL

---

### P0-C｜`execution_orders` 断电幂等续跑：契约承诺，实际未实现

**契约 2.1 第 4 条**原文：「`execution_orders`：关联 `batch_id` 与交易所 `clientOrderId / algoId`，**支持断电幂等续跑**」。

**实测**：全仓库 `execution_orders` 的读取点只有三处——
- [wide-ledger.ts:570](../work/trade-engine/src/db/wide-ledger.ts) `getExecutionOrder()` → **零调用点，死代码**
- [wide-ledger.ts:573](../work/trade-engine/src/db/wide-ledger.ts) `listExecutionOrders()` → **零调用点，死代码**
- [reconciler.ts:481](../work/trade-engine/src/execution/reconciler.ts)：唯一真实消费者，用途是**把在途单从孤儿清理中豁免**

**后果**：下单/成交后、写库前强杀进程 → 没有任何恢复路径读取该表；而 reconciler 反而**豁免**这些非终结单不被清理 → 卡在 `SUBMITTING` 的订单既不被续跑、也不被撤销，永久悬空。

**最小修复**：启动时扫描 `status IN ('SUBMITTING','NEW','PARTIALLY_FILLED')` 的 `execution_orders`，逐条向交易所实查 `queryOrder` 收敛真实状态后再决定续跑或撤销；reconciler 的豁免必须加**时限**（超过 N 分钟仍非终结即降级为需实查处理，不再无条件豁免）。

---

### P0-D｜批次无条件写 DONE + 验收器不校验成交 → 「零成交」与「健康运行」判定上不可区分

**证据链**

| 位置 | 事实 |
| --- | --- |
| [net-rebalancer.ts:1240](../work/trade-engine/src/execution/net-rebalancer.ts) | 下单失败被吞成 `status:'FAILED'`，**不抛错、不写 event** |
| 同文件 `runPhase` 收尾 | 只在**被抢占**时 `return false`，订单全失败照样 true |
| [net-rebalancer.ts:1612](../work/trade-engine/src/execution/net-rebalancer.ts) | 三阶段跑完 → **无条件 `persistBatch('DONE')`** |
| [wide-stage1-metrics.ts:284](../work/trade-engine/src/acceptance/wide-stage1-metrics.ts) | 批次项只判 `doneBatches === 0` |
| [wide-stage1-metrics.ts:325](../work/trade-engine/src/acceptance/wide-stage1-metrics.ts) | `executedOrders` 累加了但**只塞进输出 JSON，从不参与判定** |
| [wide-stage1-metrics.ts:239](../work/trade-engine/src/acceptance/wide-stage1-metrics.ts) | 滑点样本 < 30 只是 **warning** |

**后果**：15 条腿全部失败的批次 → `DONE` + `executed_orders=0` + 无持仓 → 裸仓 0、止损失败 0、缺保护 0、`done≥1` → **`verdict.pass = true`**。

> 精确更正红队 3 的措辞：滑点样本不足必然产生 warning，故 **CLI 退出码是 2 而非 0**。但 JSON 里写着 `pass: true`，任何读该字段的人或自动化都会放行。

**根因（裁决方补充）**：[wide-stage1-metrics.test.ts:18-32](../work/trade-engine/tests/wide-stage1-metrics.test.ts) 的 `insertBatch()` 只收一个 `executedOrders` 参数，**把它同时绑给 `planned_orders` 和 `executed_orders` 两列**。夹具在 API 层面就无法表达「计划 15 单、成交 0 单」，完成率恒为 100%，所以门禁缺失永远不会被这套测试暴露。

**最小修复**：`planned_orders` **早已落库**（[migrations.ts:517](../work/trade-engine/src/db/migrations.ts)、[wide-ledger.ts:512](../work/trade-engine/src/db/wide-ledger.ts)），指标器连 SELECT 都没取。补：
1. SELECT 增取 `planned_orders`；`Σexecuted / Σplanned < 0.8` 判 FAIL
2. `Σexecuted === 0` 判 FAIL（不论 done 批次多少）
3. 滑点样本不足由 warning **升为 FAIL**（样本不足即未取得放行证据）
4. 夹具 `insertBatch()` 拆出独立 `plannedOrders` 参数，补零成交与低完成率两条用例

---

### P0-E｜TS 缺全局权重降序裁剪，槽位溢出按字母序截断（**双模型独立交叉确认**）

**Python 参照** [exp_portfolio_blind_audit.py:260-261](../work/freqtrade-lab/scripts/wide_research/exp_portfolio_blind_audit.py)：
```python
if len(nz) > max_open_positions:
    keep = nz[np.argsort(-np.abs(scaled_w[nz]))[:max_open_positions]]   # 保留 |权重| 最大的
```

**TS 侧**：`combineWeights`（[wide-portfolio-b.ts:648](../work/trade-engine/src/strategy/wide-portfolio-b.ts)）**只做加权求和，无任何全局槽位裁剪**。只有分腿配额：`legAMaxPositions=15`（:530）+ `legBKPerSide=5` 多空各 5（:603、:619）。

**15 + 5 + 5 = 25 > maxConcurrentPositions = 24** —— 溢出在配置构造上就可达。溢出后由 [net-rebalancer.ts:1546](../work/trade-engine/src/execution/net-rebalancer.ts) 的 `currentOpenCount >= maxSlots → SKIPPED` 兜，迭代顺序是 [wide-portfolio-b.ts:776](../work/trade-engine/src/strategy/wide-portfolio-b.ts:776) 的 `localeCompare` **字母序**。

→ **Python 砍掉权重最小的，TS 砍掉字母序最后的。**

红队 1（P1 第 7 条）与红队 3（P0 D-05）**各自独立撞到同一处**，裁决方回读代码确认。三方一致。

> **打折说明**：机制确凿，但**触发频率未实测**——两腿标的重叠会降低实际溢出概率。本方案不声称它造成了某个具体的回测收益偏差数字。

**最小修复**：在 `combineWeights` 之后、volScale 与 gross 裁剪之后，补一段与 Python 同序的全局裁剪：按 `|weight|` 降序保留前 `maxConcurrentPositions`，其余归零。并把该场景加入 Parity 夹具。

---

### P0-F｜波动率状态续算两处污染 + 前 60 根 Vol-Target 失效

**证据**
- [wide-runner.ts:361-366](../work/trade-engine/src/execution/wide-runner.ts)：`prevRow` 只比 `bar_close_ms <` 大小，**不校验间隔 == 4h**；`barRet` 直接由权益差算出，**不剥离出入金**
- [wide-portfolio-b.ts:747-748](../work/trade-engine/src/strategy/wide-portfolio-b.ts)：`< 60 根 → return 1`；`.slice(-120)` **硬编码**（配置 `volLookbackBars` 只用于取库，函数内再切一次）

**触发场景**
1. 停机 12h 后重启 → 3 根累计收益记成 1 根 4h 收益 → 年化波动虚高 → volScale 被压到 `minVolScale=0.25` 并持续污染整个 120 根窗口
2. 阶段 2 按计划第 15 天从 $1,000 扩容到 $2,000（入金）→ 单根 `barRet ≈ +100%` → 同上
3. 新库前 **60 根 = 10 天** volScale 恒为 1.0，**Vol-Target 完全失效**，恰好覆盖阶段 2 的 $1,000 半仓期

**最小修复**：写入前校验 `barCloseMs − prevRow.bar_close_ms === 4h`，不连续则记 `bar_ret = NULL` 并从窗口剔除；检测权益跳变中非 MTM 部分（出入金 / `equityCapUsd` 变更）并剥离；把 `volLookbackBars` 作为参数传入而非硬编码；冷启动不足 60 根时**显式告警并在看板标注「Vol-Target 未生效」**，而不是静默返回 1。

---

### P0-G｜人工急停 CLI 在宽池模式下对全部仓位失效（红队 1 评为 P2，裁决方上调为 P0）

**证据链**
- [kill-switch.ts:66](../work/trade-engine/scripts/kill-switch.ts)：`const open = ledger.openIntents(db)` —— 读的是**旧 `trade_intents` 表**
- [kill-switch.ts:138-142](../work/trade-engine/scripts/kill-switch.ts)：逐个交易所仓位 `matchActiveIntent(open, position)`，`if (!intent) { console.log('…未托管，跳过，请人工处理'); continue; }`
- 全脚本 grep：**无 `wideLedger`、无 `portfolio_positions`、无 `WideEmergencyFlattener`**

**触发场景**：宽池仓位存在于 `portfolio_positions`，**不在 `trade_intents`** → 每个仓位 `intent = null` → 全部 `continue`。

**后果**：`npm run kill -- --flatten` 在宽池下**只撤挂单，24 个仓位一个都不平**，且逐条打印「未托管，跳过」后正常退出。运维人员在最紧急的时刻以为已经全平，实际仓位全部留在交易所，且保护单可能已被前一段撤单循环撤掉。

> **重要区分**：自动 22% 熔断走的是 `WideEmergencyFlattener`（`wide-emergency.ts`），是另一条路径且有测试覆盖，**不受此害**。失效的恰恰是**人工急停 CLI**——操作员的最后手段。

**最小修复**：`kill-switch.ts` 增加宽池分支，`strategy === 'wide_portfolio_b'` 时改走 `WideEmergencyFlattener` + `emergency_flatten_jobs` 持久化重试；未识别到任何本地账本仓位时应**报错退出而非静默跳过**。

---

### P1-G｜止损失败留痕两条路径不一致，且「已平仓即赦免」被测试固化

- [net-rebalancer.ts:483-504](../work/trade-engine/src/execution/net-rebalancer.ts)：写 `WIDE_STOP_SYNC_FAILED` + rethrow ✅
- [net-rebalancer.ts:1226-1234](../work/trade-engine/src/execution/net-rebalancer.ts)（市价兜底路径）：**只 `logger()` 一句，不写 event** ❌

目前靠 `stop_state` 默认 `'NONE'`（[migrations.ts:477](../work/trade-engine/src/db/migrations.ts)）被 `missingActiveStop` 兜住，**但只对验收时仍 OPEN 的仓位有效**。

而 [wide-stage1-metrics.test.ts:139-141](../work/trade-engine/tests/wide-stage1-metrics.test.ts) 明确断言：写入一条 `WIDE_STOP_SYNC_FAILED` 后 `unhandled = 0`、`verdict.pass = true`，测试名就叫「止损失败后仓位已关闭不计未处理」。

→ **盲区不是遗漏，是被测试固化的设计。**「0 未处理止损失败」这个数字在结构上无法证伪。

**最小修复**：两条路径统一写 event；验收改为「窗口内**发生过**的止损失败一律计入，平仓只改变 `resolved` 标记、不改变 `total`」；`total > 0` 至少 WARN，未在规定时限内解除才 FAIL。

---

### P1-H｜Parity 夹具：契约写 30 截面，实际 6 截面，且溯源链断裂

夹具自述与实测：
```
description: "... PORT_B_2000 (45 symbols x 421 4h bars)"
symbols = 45   timestamps = 421   steps = 6
isLast=true 个数 = 0        ← 零退市样本
```

测试名自己也写「**六步** Python 黄金夹具」。契约的「30 截面黄金夹具」**无依据**。

**裁决方更正自己的初始假设**：Python 参照实现 `exp_portfolio_blind_audit.py` **确实存在**，所以「纯自证循环」的说法不成立。但全仓库 grep `wide-portb-parity` **只有测试文件引用它，没有任何生成脚本入库** → 夹具是一次性产物，**无法重跑复现**，改策略后无法重新校验。准确表述是：**参照实现存在，但无法证明夹具出自它，也无法排除出自 TS**。

6 个调仓截面 + 0 退市样本，**结构性地照不出 P0-E**（几乎不可能撞上 >24 槽溢出）。

**最小修复**：把生成脚本入库（`work/freqtrade-lab/scripts/wide_research/` 下，读同一份行情快照输出夹具 JSON），截面数提到 ≥30 且必须包含：槽位溢出、退市 `isLast=true`、并列排名、零方差、空池/单币、`minVolScale` 触底、漂移死区边界。

---

### P1-I｜滑点告警解封靠批次计数而非时间，无过期窗口

[wide-runner.ts:380-382](../work/trade-engine/src/execution/wide-runner.ts)：先取最近 5 批，再 `.filter(phase==='DONE' && executed_orders > 0)`。

> **给红队 1 打折**：它称「硬锁 36h/72h 直至 LIMIT 5 溢出」。方向对，措辞过重——零成交批次**会**占坑并把高滑点批次挤出去，**最终会解封**，不是死锁。但非调仓 bar 不建批次行（裁决方 soak 基线：18 根 bar 只有 6 个批次），冲刷 5 坑需 **5 个调仓周期 ≈ 60h**（12h 节奏），而非 36h。

真实性质是「**解封依赖批次计数、无时间过期**」，仍是应修的 P1。

**最小修复**：滑点告警改为带时间戳的滑动窗口（如 24h 内的批次），并加显式过期时间。

---

## 三、根因：三个系统性病灶

单条 bug 可以逐个修，但 357 条测试全绿却漏掉 11 条 P0，说明问题在方法上。

### 病灶 1：验收体系是「没有坏消息就算通过」

`wide-stage1-metrics` 四项指标全部是**缺失检测**：没有裸仓记录、没有失败事件、没有超线滑点、没有缺保护持仓。它从不检查**正面证据**：到底成交了没有？计划单完成了多少？完整率真的达标了吗？

配合 P1-G 的「平仓即赦免」和 P0-D 的「无条件 DONE」，形成一个**结构性不可证伪的绿灯**。

> **改造原则：每一项放行指标都必须能回答「凭什么说它成功」，而不只是「凭什么说它没失败」。**

### 病灶 2：测试夹具把关键维度抹平了

- `insertBatch()` 强制 `planned = executed` → 完成率维度不存在
- Parity 只有 6 截面、0 退市 → 溢出与退市维度不存在
- `chaos-sim-broker` 不模拟真实 reduceOnly、无撤单超时/成交后查单失败模型（红队 2 P2，**待验证**）→ P0-A 的竞态维度不存在

**测试覆盖率不是风险覆盖率。** 三个夹具各自恰好抹掉了后来出事的那一维。

### 病灶 3：修复知识不回流仓库

阶段 1 在 VPS 上踩了权益基线错配，改了临时配置就继续跑，**两份正式模板至今是错的**（P0-B）。同类风险：`equitySource`、限流预算、`excludeMinNotionalAboveUsd` 都存在「线上改了、仓库没改」的分叉。

---

## 四、分批改造方案

### 批次 A：阻断项（必须全部完成才能进阶段 2）

| 编号 | 修复 | 改动面 | 验收方式 |
| --- | --- | --- | --- |
| A1 | P0-B 权益源统一 | **仅配置** + 1 条 preflight 断言 | preflight 在 wallet/config ≥ 1.28 时 FAIL；爬坡用 `equityCapUsd` |
| A2 | P0-A 未知结果禁兜底 | `net-rebalancer` 单点 | 新增混沌用例：撤单瞬间成交 + 查单失败 → 断言无第二发市价单 |
| A3 | P0-D 双向门禁 | `wide-stage1-metrics` + 夹具 | 零成交批次判 FAIL；完成率 <0.8 判 FAIL；样本不足判 FAIL |
| A4 | P0-E 全局权重降序裁剪 | `wide-portfolio-b` 单函数 | Parity 新增溢出截面，TS↔Python <1e-6 |
| A5 | P0-F vol_state 连续性 | `wide-runner` + `computeCausalVolScale` | 跨 bar 停机与入金两个用例，断言窗口不被污染 |
| A6 | P0-C 断电续跑 | 新增启动恢复 + reconciler 豁免加时限 | 强杀进程用例：`SUBMITTING` 单重启后实查收敛，不重复下单 |
| A7 | P0-G 人工急停适配宽池 | `kill-switch.ts` 增宽池分支 | 宽池持仓下 `--flatten` 实测归零；无本地账本时报错退出 |
| A8 | V-1 持仓币 1× 闭环 | `wide-runner` 放行条件 + Reconciler 实查 | 外部改 2× 后断言禁止 ADD/FLIP，只许 TRIM/CLOSE |
| A9 | V-2 对账数量与止损覆盖 | `reconciler` 宽池分支 | ADD 后新止损失败 → 断言对账报 DIRTY 并补挂 |
| A10 | V-4 熔断全账户补扫 | `wide-emergency` 重试循环 | 快照后落地的新币成交 → 断言被补扫并全平 |
| A11 | V-5 Cutover 不短路 + DIRTY 拒启 | `reconciler` + `index.ts` | 有本地仓位时仍校验交易所残留；`blocking=true` 拒绝启动 |

**A1 是纯配置，应当立刻做**——它不需要等其余修复，且不做的话阶段 2 第一天必然误熔断。

**A7 是操作员最后手段的失效**，虽改动量小，但在真金进场前必须实测一次真实全平。

**A8 触碰 `1×` 安全红线**，按 CLAUDE.md 属不可妥协项。

### 批次 B：放行前应收口（P1）

- B1 = P1-G 止损失败留痕统一 + 取消「平仓即赦免」
- B2 = P1-H Parity 生成脚本入库 + 截面扩到 ≥30 含退市与溢出
- B3 = P1-I 滑点告警改时间窗
- B4 = V-7 429 捕获 `Retry-After`；418 封禁期区分「风控减仓写」与「普通开仓写」，后者禁发
- B5 = V-3 预筛池恢复 ≥220、补空 ticker 拦截、预筛口径改 30d 均量
- B6 = V-6 `assertBaseline` 宽池容差收紧至 ≤2%，`position_events` 按 `mode` + `portfolio_id` 过滤
- B7 = V-8 混沌仿真器补真实 reduceOnly 约束、撤单瞬间成交、查单返回 null 三个模型（**A2 的验收依赖它**）
- B8 = V-9 前半：控制面绩效与今日已实现 PnL 接入 `position_events`

> 原 B5「在途持仓 1×/ISOLATED」已验证并升级为 **A8**。

### 批次 C：上线后并行（P2）

看板 DTO 字段漂移、`CreateOrderRequest` 改互斥联合类型、`portfolio_vol_state` 联合主键、`position_events` 防重键、前端脆弱 key（V-9 后半，非实际碰撞）。

> 原列为「最高优先待验」的 `kill-switch.ts --flatten` 已验证成立并升级为 **A7（P0-G）**。

---

## 五、重新回答原问题：还要不要做「TS 底座 + Python 大脑」

主线选择了纯 TS 双写 + Parity 夹具锁死，而非 Python 子进程大脑。本次评审给出了这个选择的**真实代价的实证**：

- P0-E：TS 与 Python 在「选谁进组合」上**已经真的分歧了**
- P1-H：夹具只有 6 截面、无生成脚本，**锁不住**

**但不建议现在改成运行时 Python 大脑。** 3000+ 行执行/风控/账本已落地并通过实网验机，推倒重来会把已经验证过的资产全部作废，风险远大于收益。

**建议改为「Python 当权威参照，不当运行时大脑」**——这是原方案 80% 的收益、20% 的成本：

1. Python 生成脚本入库，成为夹具的**唯一来源**（B2）
2. 每次改 `wide-portfolio-b.ts` 必须重跑生成脚本 + Parity，纳入提交前检查
3. 截面覆盖必须包含溢出、退市、边界（B2）
4. 运行时保持纯 TS 确定性，不引入子进程、不引入 Python 运行时依赖

这样「回测即实盘零翻译」从**一句口号**变成**一条可执行的 CI 约束**。

---

## 六、阶段 2 放行门禁（替换原契约第三节）

原门禁（0 裸仓 / 0 未处理止损失败 / 滑点中位 ≤12bps / done ≥1）**全部是缺失检测，予以保留但不再充分**。新增正面证据门禁：

| 新增门禁 | 通过线 |
| --- | --- |
| 计划完成率 | `Σexecuted / Σplanned ≥ 0.8` 且 `Σexecuted > 0` |
| 滑点样本 | `samples ≥ 30`，**不足即 FAIL**（不再是 warning） |
| 样本代表性 | 必须在**正式 12h/48h 节奏**下取得，或显式标注压力节奏样本不可外推 |
| 完整率 | `minFreshness ≥ 0.95` 纳入 FAIL 判定（当前只报告） |
| 对账健康 | `reconcileDirty = 0` 且 `reconcileTotal > 0`（当前均不判定） |
| Parity | ≥30 截面含溢出与退市，且由入库脚本生成 |
| 生产模板一致性 | preflight 校验仓库模板与线上配置无分叉 |

> **关于滑点样本代表性**：阶段 1 用 4h/12h 压力节奏在 72h 内凑样本，而生产是 12h/48h。压力节奏的换手密度、盘口冲击与错峰效果都不同，**其中位数不能直接外推到正式节奏**。放行前需在正式节奏下补取样本，或明确接受这一不确定性并降低首批资金。

---

## 七、明确不做的事

- 不推倒已落地的执行/风控/账本重来
- 不引入运行时 Python 子进程
- 不放宽 `1×` / `ISOLATED` / `ONE_WAY` / 22% 熔断任何一条硬锁来「让流程跑通」
- 不因为「357 条测试全绿」而降低任何一条放行线
- 不在 `md/宽池PORT_B阶段2前多模型交叉评审资料包/` 之外散落评审文档

---

## 八、原待验证 9 条的逐行复核结果（已全部完成）

裁决方已对全部 9 条回读代码。**8 条成立（其中 4 条需升级），1 条部分推翻。**

| # | 条目 | 裁决 |
| --- | --- | --- |
| 1 | 在途持仓 1×/ISOLATED 核验失败仍放行 | ✅ **成立，P1 → P0**（触碰安全红线） |
| 2 | 对账不比 qty 与止损覆盖 | ✅ **成立，P0** |
| 3 | 候选池 120 vs 契约 220、空 ticker 无防护 | ✅ 成立，P1 |
| 4 | 熔断快照漏在途成交、读仓失败只回退本地 | ✅ **成立，P1 → P0** |
| 5 | Cutover 已有宽池仓位直接放行、DIRTY 不拒启 | ✅ **成立，P0** |
| 6 | assertBaseline 20% 容差、无 mode 隔离 | ✅ 成立，P1 |
| 7 | 429 不用 Retry-After、418 封禁期仍写 | ✅ **成立且比红队描述更重** |
| 8 | chaos-sim 不强制 reduceOnly、无撤单竞态 | ✅ 成立（测试缺口） |
| 9 | 绩效页恒显 0、React key 碰撞 | ⚠️ **前半成立，后半推翻** |

### V-1｜在途持仓绕过 1× 校验（升 P0）

[wide-runner.ts:537](../work/trade-engine/src/execution/wide-runner.ts) 的放行条件是「校验失败 **且** 非持仓」才剔除，等价于：**杠杆/逐仓校验失败的币，只要已持仓就照样拿到完整目标权重** → 继续 `ADD` 加仓或 `FLIP` 反手开新腿。

且 [:202-205](../work/trade-engine/src/execution/wide-runner.ts) 的 `configuredSymbols` 缓存命中即直接放行，**永不再复检**。外部把杠杆改成 2× 或保证金改成 CROSS 后，引擎永远发现不了。

代码注释写的是「失败标的剔除新开，防错杠杆裸单」——**意图正确，持仓豁免条款把意图抵消了**。

**为何升 P0**：`1×` 是 CLAUDE.md 明列的安全红线，且契约 F-04 的全部理由就是「2× 下 25% 灾难止损距强平不足 2.0×」。在 2× 下继续加仓直接推翻该前提。

**修复**：持仓币校验失败时只允许 `TRIM`/`CLOSE`，禁止 `ADD`/`FLIP`；`configuredSymbols` 加 TTL 或每轮复检；Reconciler 增加 `leverage===1 && marginType==='ISOLATED'` 实查。

### V-2｜有止损即跳过一切数量核对（P0）

[reconciler.ts:655-657](../work/trade-engine/src/execution/reconciler.ts) 是 `if (activeOrder || supersededOrder) { continue; }`。`exchangeQty` 直到 [:667](../work/trade-engine/src/execution/reconciler.ts) 才计算，而那已在**裸仓分支内部**。

全文件 `positionAmt` 出现点核对确认：宽池分支中**没有任何一处**比较 `pos.qty` 与 `exPos.positionAmt`，也没有校验止损单 `origQty` 是否覆盖交易所仓位量。

**触发**：`ADD` 成功但新止损失败 → 旧止损仍存活（覆盖旧的小数量）→ `activeOrder` 命中 → `continue` → **半裸仓永久无保护，对账报 CLEAN**。

**附带确认**：`nakedSinceMs = pos.updated_at_ms`（[:669](../work/trade-engine/src/execution/reconciler.ts)）注释称「保守计长」，实际**任何后续更新（资金费回填、ADD）都会刷新它 → nakedMs 变小 → 系统性低估裸仓时长**。注释与行为相反。

### V-3｜预筛池恒为 120，且空 ticker 退化为字母序（P1）

- `poolSize` 全仓库 grep：**除定义外零调用点** → 恒等于 `config.topN = 120`，契约的 220 币预筛路径**从未执行**
- [wide-universe.ts:141](../work/trade-engine/src/scanner/wide-universe.ts)：缺 ticker 时 `qv = 0`，排序在 qv 相等时回退 `localeCompare`
- **全文件无空 ticker 列表防护**

**触发**：`/ticker/24hr` 返回空 → 所有 qv=0 → 排序退化为**字母序取前 120**，而新鲜度按 K 线算仍可能 100% → 照常下单。

**口径偏离**：预筛用 **24h 成交额**，Python 与策略核用 **30d 均量** → 单日拉盘币与上市不足 360 根的新币抢占名额，随后在核内被剔除，实际合格池缩水。

### V-4｜熔断后出现的仓位无人接管（升 P0）

[wide-emergency.ts:103-112](../work/trade-engine/src/execution/wide-emergency.ts)：目标 = 交易所 `getPositions()` ∪ 本地 OPEN/CLOSING，**读仓失败仅 catch + log，回退本地清单，不重试**。

[:133-170](../work/trade-engine/src/execution/wide-emergency.ts)：重试循环只遍历 `listPendingFlattenJobs()`，逐币 `getPositions(job.symbol)` 校验归零——**全程没有一次全账户补扫**。

**触发**：`risk_generation` 只能作废尚未提交的批次；**已到达交易所的 POST 仍会成交**。若该成交在快照之后落地、且属于不在 targets 中的新币 → 永不进入全平队列 → 熔断后留下无保护裸仓。

### V-5｜Cutover 门禁在有本地仓位时完全短路（P0）

[reconciler.ts:66-71](../work/trade-engine/src/execution/reconciler.ts)：只要本地有 OPEN/CLOSING 宽池仓位，**不看交易所快照一眼直接 return ok=true / CLEAN**。

阶段 1 报告声称「已有宽池活跃仓位时改为逐仓 1× 与本地账本一致性检查」——**该检查在代码中不存在**。这是报告与实现的直接偏差。

**DIRTY 不拒启**：[index.ts:762-764](../work/trade-engine/src/index.ts) 拿到 `startupReport` 后**只 log、recordReconcile，然后照常 `state.start()`**。全仓库 `blocking` 仅在 :763 与 :3443 两处日志中出现，**无任何消费点**。对比同函数内 Cutover 失败会 `throw` —— DIRTY 不会。

### V-6｜20% 容差 + 无 mode/portfolio 隔离（P1）

- [guard.ts:699](../work/trade-engine/src/risk/guard.ts) 与 [:723](../work/trade-engine/src/risk/guard.ts)：默认 `tolerancePct = 0.2` → **20%**，$2,000 下约 $400 缺口仍判 OK
- [guard.ts:656-661](../work/trade-engine/src/risk/guard.ts)：对 `position_events` 的求和 **完全没有 WHERE**，既不按 `mode` 也不按 `portfolio_id` 过滤

**触发**：同库先 PAPER 后 LIVE → PAPER 盈亏计入 LIVE 的 `expectedUsd` → `BASELINE_MISMATCH` 误停机。

### V-7｜写请求绕过 418 封禁**与权重硬限**（比红队描述更重）

[binance-futures.ts:105-113](../work/trade-engine/src/brokers/binance-futures.ts) 的 `checkBeforeSend` 三个门禁**全部带 `!isWrite` 前置条件**：封禁检查、权重硬限、权重软限。→ 下单请求在 IP 被封期间继续发出，且**完全绕过本地权重硬限**。

418 本身**有**读 `retry-after`（[:486](../work/trade-engine/src/brokers/binance-futures.ts)）并 `markBanned`，所以红队「418 无退避」的说法不准确——**准确问题是封禁只约束读、不约束写**。

429 确实**未捕获 `Retry-After`**（[:525](../work/trade-engine/src/brokers/binance-futures.ts) 构造 BrokerError 时不带该字段），仅按可重试退避。此半条成立。

> 放行写请求以保障风控平仓单是合理设计，但**在 418 封禁期继续写会延长封禁**，应区分「风控减仓写」与「普通开仓写」。

### V-8｜混沌仿真器结构性照不出 P0-A（解释了 357 全绿）

[chaos-sim-broker.ts:310](../work/trade-engine/tests/support/chaos-sim-broker.ts)：`applyPositionFill` 按全额成交，`reduceOnly` **仅写进快照字段，从不参与撮合约束** → 仿真器允许 reduceOnly 超量平仓/反向开仓。

[:336-343](../work/trade-engine/tests/support/chaos-sim-broker.ts)：`cancelOrder` 直接删单并置 `CANCELED`，`executedQty` 保持 0；`queryOrder` 读到的就是这条 CANCELED 记录。**没有「撤单瞬间成交」模型，也没有「查单失败返回 null」模型**。

→ **P0-A 的触发路径在仿真器里不可达。** 这就是 357 条测试全绿却漏掉双倍开仓的直接原因。

### V-9｜绩效页恒显 0 成立；React key 碰撞推翻

**成立**：[queries.ts:251/253/348](../work/trade-engine/src/api/queries.ts) 全部只读 `trade_intents` / `broker_orders`，**无一处读 `position_events`** → 宽池绩效与今日已实现 PnL 恒为 0。

**推翻**：[live-observation-panel.tsx:385](../work/chan-market/components/live-observation-panel.tsx) 的 key 由 symbol 与 intentId 拼成，宽池下 intentId 为 null，但 `ONE_WAY` 模式下**每币仅一行**，key 仍然唯一，**不构成实际碰撞**。属于脆弱 key 设计（P2），不是渲染 bug。红队 3 此条措辞过重。

---

## 九、一句话结论

**后端的工程完成度是真的，验收体系的证明力是假的。** 357 条测试全绿、测试网双协议 PASS、7 仓 0 裸仓——这些都成立，但它们证明的是「没观察到失败」，不是「按预期成功了」。补齐正面证据门禁 + 11 条 P0 修复之前，$2,000 真金不应进场。

**立刻可做的第一件事是 A1（纯配置改 `equitySource`/`equityCapUsd`）**，否则阶段 2 爬坡第一天就会误触 22% 全平。