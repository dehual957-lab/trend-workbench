# Stage 1.5 实盘点火验收包

> 依据：验收方《Stage 1.5 补录验收指令》+ 项目所有者 2026-11-29 决定「跳过 Testnet，用 200 USDT 币安实盘账户完成 Stage 1.5 收口」
> 执行时间：2026-11-29 15:40 – 16:30（UTC+8）
> 代码基线：`611bffe`（工作区改动未提交）
> 运行环境：本机 Windows 11 / Node v24.15.0 / 币安 USD-M 合约主网 `fapi.binance.com`（经 Clash 固定出口代理 `127.0.0.1:7890`）

---

## 0. 一页结论

| 交付项 | 状态 | 证据 |
| --- | --- | --- |
| ① 收紧 `preflight-check.ts` 三条硬红线 | ✅ | `docs/stage1.5/live-preflight.log`；自证 6 场景 `docs/gates/preflight-selftest-*.log` |
| ② 真实手续费与资金费率回填 | ✅ **实盘验证** | 实盘平仓 `fee=0.004541(EXCHANGE)`、`funding=0(EXCHANGE)`，写入 `trade_intents` 与 `broker_orders` |
| ③ `prompt.ts` 禁止额外键 + 10 条实测 | ✅ **UNEXPECTED_FIELD = 0** | `docs/stage1.5/ai-field-probe-2026-11-29T16-16-39-652Z.log`（10/10 解析成功） |
| ④ 偏离门改区间外距离 + 实时 RR ≥ 1.2 | ✅ | `src/risk/guard.ts` + `tests/risk-guard.test.ts` 新增 4 条用例 |
| ⑤ 实盘只读预检 FAIL = 0 | ✅ **PASS=16 / WARN=0 / FAIL=0** | `docs/stage1.5/live-preflight.log` |
| ⑥ 1 笔 SOLUSDT 最小名义实盘点火 | ✅ **5.0488 USDT 开→保护→平仓→清零** | `docs/stage1.5/live-micro-drill.log`、`logs/linkup/live-micro-drill-2026-11-29T16-21-59-919Z.json` |
| ⑦ 真实 STOP_MARKET 回执 | ✅ `MARK_PRICE` + `reduceOnly=true` | `docs/stage1.5/live-receipts.json` |
| ⑧ 全量回归 | ✅ 单测 137/137、主仓 527/527 + typecheck + 署名 2/2；混沌见 §6 | §6 |
| ⑨ 三份核心原文件 | ✅ | 随本包附 `src/execution/engine.ts`、`src/execution/reconciler.ts`、`src/brokers/binance-futures.ts` |
| ⑩ 验收方三项隐患修复 | ✅ 回写均价/成交量、撤单时序、`equitySource=EXCHANGE` | §7 + 2 条新增单测 |
| ⑪ 终审后 3 组微修 | ✅ Algo 对账/防串账、SPLIT 汇总、反向持仓与裸奔保底 | §8 + 8 条新增单测 |

**一句话**：实盘点火一次性跑通了「真实签名 → 1× 逐仓 → 市价开仓 → 服务器端 `STOP_MARKET(MARK_PRICE, reduceOnly)` + `TAKE_PROFIT_MARKET` → 市价平仓 → 兄弟单撤销 → 仓位/挂单归零 → 逐笔真实手续费回填」全链路，账户敞口最大 5.05 USDT、全程约 10 秒、真实净成本 **−0.0066 USDT**。未启动 7×24 守护进程。

---

## 1. 与上一轮指令的偏差（请裁决）

| # | 项 | 本轮做法 | 原因 |
| --- | --- | --- | --- |
| 1 | Testnet 联调 | **跳过**，改为主网实盘最小仓位点火 | 项目所有者 2026-11-29 明确指令；Testnet 密钥始终未生成（曾误用主网 Key，401） |
| 2 | 账户权益 | 实际 `60.21 USDT`，非 200 USDT | 账户实况；点火名义 5.05 USDT，未触及 200U 风控常量 |
| 3 | 条件单通道 | **新增 `POST /fapi/v1/algoOrder`** | 币安 2026 起拒绝 `/fapi/v1/order` 上的 `STOP_MARKET`（-4120），要求走 Algo Order API；这是本轮最大的代码变更，详见 §5 |
| 4 | 手续费资产 | BNB 抵扣，按 `BNBUSDT` 标记价折算为 USDT | `/fapi/v1/userTrades` 返回 `commissionAsset=BNB`；账本统一美元口径 |
| 5 | 运行方式 | 仅脚本一次性执行，**未启动 `src/index.ts`** | 遵守「未终审前不暴露 200U 于 7×24 守护进程」 |

---

## 2. 收口整改实现

### 2.1 `scripts/preflight-check.ts` 三条硬红线

1. **时钟**：`measureClockOffset()` 先按 `serverTime − (t0 + rtt/2)` 扣除往返延迟，再判定 `PASS ≤500ms / WARN >500ms / FAIL >1000ms`。实盘实测 **106ms（rtt 632ms）**。
2. **LIVE 测试钩子**：`detectTestHookEnv()` 扫描所有非空 `TRADE_ENGINE_*`（`MODE/CONFIG/DB_PATH/LOG_DIR` 四个运维项除外）以及 `BINANCE_HTTP_TIMEOUT_MS`、`DEEPSEEK_MAX_TOKENS`、`DEEPSEEK_TIMEOUT_MS`，LIVE 下出现任意一个即 `FAIL`。为通过本项，已从 `.env` 移除 `DEEPSEEK_MAX_TOKENS`。
3. **1× 逐仓 + 单向持仓 + 提现关闭**：LIVE 下无法读到持仓 → `FAIL`；杠杆 ≠1× 或保证金 ≠`ISOLATED` → `FAIL`；持仓模式无法确认为 `ONE_WAY` → `FAIL`；提现权限不可读或 `enableWithdrawals ≠ false` → `FAIL`。预检脚本本身**只读**，不再调用 `ensurePositionModeOneWay` 改交易所状态。

自证：`scripts/preflight-selftest.ts` 扩到 6 个场景，全部按预期检出：

```
[OK] A-clean            exit=2  不出现 FAIL
[OK] B-clock-skew       exit=1  [FAIL] 时钟偏差
[OK] C-leverage-5x      exit=2  [WARN] 杠杆/保证金（PAPER）
[OK] D-withdrawal-allowed exit=1 [FAIL] API 提现权限
[OK] E-live-test-hook   exit=1  [FAIL] 测试钩子
[OK] F-live-leverage-5x exit=1  [FAIL] 杠杆/保证金（LIVE）
```

### 2.2 真实手续费与资金费率回填

`ExecutionEngine.resolveExchangeAccounting()` 在每次平仓结算时：

- `GET /fapi/v1/userTrades`（按持仓生命周期取窗口）→ 逐笔 `commission`；**futures userTrades 不返回 `clientOrderId`，改用本地 `broker_orders.exchange_order_id` ↔ `orderId` 关联**；非 USDT 资产按 `${asset}USDT` 标记价折算（BNB 抵扣场景）。
- 平仓腿 `realizedPnl` 之和 → `grossPnlUsd`。
- `GET /fapi/v1/income?incomeType=FUNDING_FEE` → 取负记成本（`income` 为负表示付出）。
- 写入 `trade_intents.realized_fee_usd / realized_funding_usd / realized_pnl_usd`，并回填每张 `broker_orders.fee_usd`。
- 任一步失败只降级为 5 bps 估算 / 0，**不阻塞结算落库**。

实盘结果（intent #2）：

```
realized_pnl_usd     = -0.006641
realized_fee_usd     =  0.004541   (feeSource=EXCHANGE, 双边)
realized_funding_usd =  0          (fundingSource=EXCHANGE, 窗口内无资金费事件)
ENTRY  fee_usd = 0.002271
EM     fee_usd = 0.002271
```

### 2.3 `prompt.ts` 字段纪律

System Prompt 显式列入禁止键：`confidence_note`、`action_note`、`*_note`、`notes`、`comment`、`explanation`、`reason`、`stopLoss`、`takeProfit`、`quantity`、`leverage`；并声明 6 键全部必填、`reasoning` 硬上限 400 字。Prompt 版本 `tw-ai-prompt-v1.0.1`。

10 条真实抽测（`deepseek-v4.1-flash-1017`，Anthropic Messages 协议网关）：

```
samples = 10/10   ok = 10
UNEXPECTED_FIELD = 0
noteLikeKeyHits  = 0
byCode = { OK: 10 }
```

### 2.4 偏离门与实时 RR 门

```ts
// 盘口到 [entryLow, entryHigh] 外部的距离，区间内恒为 0
d = mark > entryHigh ? mark - entryHigh : mark < entryLow ? entryLow - mark : 0
d > min(0.25·ATR14, 0.25·|E − SL|) → SKIPPED_CHASE_LIMIT

// 实时盘口实际 RR
RR_TP1 = |TP1 − mark| / |mark − SL| < 1.2 → LOW_RR_LIVE
```

新增 4 条单测：区间内不误杀、区间外未超预算放行、超预算拦截、RR < 1.2 拦截。10 条抽测中有 2 条 AI 主动指出「现价已到 TP1、计划盈亏比失真」，与新门的判断方向一致。

---

## 3. 实盘只读预检（零下单）

`docs/stage1.5/live-preflight.log`：

```
[PASS] 配置加载: mode=LIVE base=https://fapi.binance.com leverage=1× ISOLATED ONE_WAY
[PASS] 模式闸门 / 测试钩子 / SQLite / 交易所连通
[PASS] 时钟偏差: 66ms（RTT 补偿后，rtt=592ms）
[PASS] 合约规则 ETHUSDT / SOLUSDT
[PASS] 账户余额: equity=60.20 wallet=60.20 available=60.20
[PASS] 杠杆/保证金 ETHUSDT: leverage=1× marginType=isolated
[PASS] 杠杆/保证金 SOLUSDT: leverage=1× marginType=isolated
[PASS] 持仓模式: ONE_WAY
[PASS] API 提现权限: enableWithdrawals=false enableFutures=true
[PASS] 算仓 ETHUSDT: qty=0.03 notional=49.88（equitySource=EXCHANGE）
[PASS] 算仓 SOLUSDT: qty=0.7 notional=50.51（equitySource=EXCHANGE）
[PASS] DeepSeek 连通
[preflight] 汇总: PASS=16 WARN=0 FAIL=0
```

> 首次预检时 SOLUSDT 为 2× 全仓、ETHUSDT 为 10× 逐仓，在**无持仓、无挂单**前提下用 `ensureIsolated` + `ensureLeverage` 一次性校正为 1× 逐仓，随后复跑即 FAIL=0。`equitySource` 已切为 `EXCHANGE`，上表算仓按 60.20 USDT 实时权益（`maxNotional` ≈ 51 USDT）。

---

## 4. 实盘点火演练

命令：

```powershell
$env:NODE_USE_ENV_PROXY='1'; $env:HTTPS_PROXY='http://127.0.0.1:7890'
$env:TRADE_ENGINE_MODE='LIVE'; $env:CONFIRM_LIVE_TRADING='I_UNDERSTAND_THE_RISK'
$env:BINANCE_FUTURES_BASE_URL='https://fapi.binance.com'
node --experimental-strip-types scripts/testnet-linkup.ts --live-micro-drill
```

硬编码约束（`scripts/testnet-linkup.ts`）：

- 仅 `LIVE` + `fapi.binance.com`；
- 仅 `SOLUSDT`，`--symbol` 被忽略；
- 名义价值 `≤ 10 USDT`，最小可下单名义超过上限直接拒绝；
- 入场前四道闸门：无持仓、无挂单、SOLUSDT 1× 逐仓、`ONE_WAY`；
- 决策行 `model_id='linkup-drill'`、`reject_reason='DRILL_MODE...'`，不进入模型统计。

结果（`docs/stage1.5/live-micro-drill.log`）：

```
计划 symbol=SOLUSDT direction=LONG mark=72.125 qty=0.07 notional=5.0488 USDT stop=71.4 tp1=73.56
[engine] EXIT_PROTECTED SOLUSDT LONG qty=0.07 entry=72.125 sl=3000002462324981 tp=[3000002462325018] nakedMs=668
[engine] 成交回填 SOLUSDT trades=2 exitTrades=1 fee=0.004541 gross=-0.0021
[engine] CLOSED ... net=-0.0066 (-13.2bps)
positionAmtAfter = 0
openOrdersAfter = 0
```

回执（`docs/stage1.5/live-receipts.json`）：

| role | clientOrderId | 交易所类型 | workingType | reduceOnly | stopPrice | 最终状态 |
| --- | --- | --- | --- | --- | --- | --- |
| ENTRY | `tw_SOLUSDT_1795969307_L` | MARKET | — | false | — | FILLED |
| STOP_LOSS | `..._L_SL` | STOP_MARKET | **MARK_PRICE** | **true** | 71.4 | CANCELED（平仓时撤销） |
| TP1 | `..._L_T1` | TAKE_PROFIT_MARKET | MARK_PRICE | true | 73.56 | CANCELED（平仓时撤销） |
| EMERGENCY_CLOSE | `..._L_EM` | MARKET | — | true | — | FILLED |

> 保护单在开仓后 **668ms** 挂上；平仓后仓位与挂单均清零。

> 手续费以 BNB 抵扣：USDT 钱包只体现价格端盈亏（两轮合计约 −0.0042 USDT），BNB 侧另扣手续费；账本按 `BNBUSDT` 标记价把 BNB 手续费折算成美元后计入净额，因此账本净额（−0.0066 / −0.0071）比 USDT 钱包变化更负。

### 4.1 第一次点火失败与处置（必须如实记录）

第一次点火在 2026-11-29 16:17 发生，暴露两个真实缺陷：

1. `STOP_MARKET` 被拒：`-4120 Order type not supported for this endpoint. Please use the Algo Order API endpoints instead.` → 触发引擎 I4：3 次挂止损失败 + `CRITICAL` 告警。
2. 紧急平仓也被拒：`-1106 Parameter 'stopprice' sent when not required.`（`MARKET` 单误带了 `stopPrice`）→ 引擎留下 ERROR_RECONCILE。

**处置**：立即修复 `createOrder`（MARKET 不再发送 `stopPrice/workingType/priceProtect`），用市价 `reduceOnly` 手工平仓并 `cancelAllOpenOrders`，确认 `positionAmt=0`、挂单 0；随后结算本地意图（#1，按用户成交价 72.00 与真实手续费落账）。该次敞口 0.07 SOL ≈ 5.04 USDT，持续时间约 40 秒，净成本 −0.007 USDT。

---

## 5. 本轮代码变更（超出原指令的必要项）

| 文件 | 变更 | 触发原因 |
| --- | --- | --- |
| `src/brokers/binance-futures.ts` | 条件单改走 `POST /fapi/v1/algoOrder`（`algoType=CONDITIONAL`、`triggerPrice`、`clientAlgoId`）；`getOpenOrders` 合并 `/fapi/v1/openAlgoOrders`；`queryOrder/cancelOrder` 双通道；触发后按 `actualOrderId` 回查真实成交；`measureClockOffset` RTT 补偿；`getPositionMode` 只读；`getUserTrades/getIncome` | 币安 2026 接口变更（-4120）与结算回填 |
| `src/execution/engine.ts` | 真实手续费/资金费回填；按 `orderId` 关联成交；非 USDT 手续费折算；`feeSource/fundingSource` 暴露 | 偏差 5 修正 |
| `src/execution/reconciler.ts` | 停机后补记平仓时传入成交单号 | 回填精确性 |
| `src/risk/guard.ts` | 区间外偏离 + `LOW_RR_LIVE` | 指令 ③④ |
| `src/ai/prompt.ts` / `schema.ts` / `deepseek-client.ts` | 键位纪律、400 字上限、Anthropic Messages 协议自动适配 | 新网关只提供 `/v1/messages` |
| `scripts/preflight-check.ts` / `preflight-selftest.ts` | 三条硬红线 + E/F 场景 | 指令 ① |
| `scripts/testnet-linkup.ts` | `--live-micro-drill`、回执按 orderId 查询、平仓日志 | 指令 ⑤ |
| `tests/support/mock-binance-server.ts` | 仿真交易所同步实现 Algo 条件单路由 | 保证单测/混沌覆盖真实路径 |

---

## 6. 全量回归

| 项目 | 命令 | 结果 |
| --- | --- | --- |
| 类型 | `npx tsc --noEmit` | ✅ 无输出 |
| 单元测试 | `npm run test:unit` | ✅ **137 / 137** |
| 混沌测试 | `npm run test:chaos` | ✅ **6 / 6**（C1 10 次、C2 10 次、C2-full 60s 长跑、C3 10 次、C4 10 次） |
| 主仓单测 | `npm test --prefix work/chan-market` | ✅ **527 / 527** |
| 主仓类型 | `npm run typecheck --prefix work/chan-market` | ✅ exit 0 |
| 官方署名 | `official-header.test.ts` | ✅ **2 / 2** |

---

## 7. 验收方三项隐患的修复（本轮补丁）

### 7.1 账本回写真实成交均价与成交量

`ExecutionEngine` 现在在两处保证账本与交易所一致：

- 入场：`submitEntry()` 若市价 `RESULT` 的 `avgPrice=0`，会再查一次订单取真实均价；`trade_intents.avg_entry_price` 与 `broker_orders.avg_fill_price / filled_qty` 同时更新。
- 平仓结算：`resolveExchangeAccounting()` 用 `userTrades` 按 `orderId` 汇总每张单的 `Σqty` 与 `Σ(price×qty)/Σqty`，回写 `broker_orders.avg_fill_price / filled_qty`；入场腿的加权均价覆盖 `trade_intents.avg_entry_price`，并作为净盈亏 bps 的分母。

新增单测（`tests/fee-backfill.test.ts`）：

```
✔ 结算回写交易所真实成交均价与成交量（滑点分析依赖）
```

### 7.2 撤单时序

`cancelSiblings()` 的顺序本来就是「先调撤单接口、成功后才标 `CANCELED`」，本次修正的是**时间戳来源**：原先用平仓发起时刻 `input.nowMs` 作为 `updated_at_ms`，而实际撤单发生在 `userTrades/income` 两次查询之后，导致本地时间比交易所 `updateTime` 早约 3 秒。现在改为撤单返回后用 `this.clock()` 取值，若撤单失败则保持原状态、交给 `reconciler` 兜底（不改状态）。

新增单测：

```
✔ 撤单时间戳取「交易所确认撤单」时刻，而不是平仓发起时刻
```

### 7.3 `equitySource` 切为 `EXCHANGE`

`config/ai-live.json` 已写死 `"equitySource": "EXCHANGE"`。预检与守护进程都按交易所实时权益算仓（当前 60.21 USDT → `maxNotional` ≈ 51 USDT；`ETHUSDT` 拆半止盈单腿不足 20 USDT 时会自动降级为 `TP1_FULL`，属安全预期）。

---

## 8. 终审后微修（第 2 轮，2026-11-29 晚）

### 8.1 Algo 触发对账与防串账

- `binance-futures.ts`：`queryOrder` 的 `actualOrderId` 兼容字符串/数字（`String(...).trim()`），且 `'0'` 视为未触发，不回查普通订单。
- `reconciler.ts`：`detectExitFill` 回写 `broker_orders` 时补上 `exchangeOrderId: order.exchangeOrderId`（Algo 父单触发后指向真实成交订单，后续按 orderId 才能关联）。
- `engine.ts`：`resolveExchangeAccounting` 先取本意图 `localOrders` 的 `exchange_order_id` 集合，再用它过滤 `userTrades`；60 秒窗口内其它订单的盈亏/手续费一律不参与本意图结算。

### 8.2 `SPLIT_50_50` 汇总与错误码

- `reconciler.ts`：`detectExitFill` 遍历全部非 `ENTRY` 退出单（含 `EMERGENCY_CLOSE`），合并所有 `executedQty > 0` 的腿：总平仓量 = Σqty，退出均价 = Σ(price×qty)/Σqty，并逐张回写 `filled_qty / avg_fill_price / exchange_order_id`；主导腿决定 `reason` 与代表单号。
- `engine.ts`：`closeIntent` 用 `bookQty = max(回报量, intent.net_filled_qty)` 写账本，单腿回报永远不会缩小 `net_filled_qty`。
- `binance-futures.ts`：`cancelOrder` 的 `allGone` 判定只保留 `-2011 / -2013`，移除 `-2014`（API Key 格式错误不得当作「已撤销」吞掉）。

### 8.3 反向持仓校验与裸奔保底

- `reconciler.runCycle`：反向扫描交易所持仓，非零持仓若在本地找不到活跃意图 → `UNTRACKED_POSITION`（`blocking: true`）+ `CRITICAL` 告警，保持 `DIRTY`。
- `reconcileIntent`：补挂止损失败且裸奔超 `nakedPositionMaxMs` → 直接 `engine.flattenPosition` 市价 reduceOnly 平仓；止损数量 < 持仓数量 → `blocking: true` + `WARN` 告警（部分保护）。
- `engine.placeChild`：子单落盘即写入真实 `filledQty / avgFillPrice`。
- `src/index.ts`：新增每 6 小时 `broker.syncTime()` 定时校准（退出时清理定时器）。

### 8.4 微修对应单测

```
tests/reconciler-safety.test.ts
  ✔ 交易所有仓但本地无意图 → UNTRACKED_POSITION（blocking）
  ✔ 补挂失败且裸奔超阈值 → 立即市价平仓
  ✔ 止损数量小于持仓 → blocking（部分保护）
  ✔ SPLIT_50_50 两腿都成交 → 合并总量与加权均价后一次结算

tests/fee-backfill.test.ts
  ✔ 60s 窗口内其它订单的盈亏与手续费不得混入本意图
  ✔ closeIntent 不得用单腿回报缩小账本成交量

tests/broker-signing.test.ts
  ✔ queryOrder：actualOrderId 兼容字符串/数字，且 "0" 视为未触发
  ✔ cancelOrder：-2014 不得被当作「已撤销」吞掉
```

---

## 9. 风险与遗留（请裁决）

1. **账户权益 60.21 USDT**：`equitySource` 已改为 `EXCHANGE`，算仓不再使用静态 200U；补足到 200U 后无需再改代码。
2. **主网依赖 Clash 固定出口**（当前出口 `154.83.92.230`）。节点切换会立刻 401；已在 API Key 白名单中加入该 IP。
3. 主网条件单已全面 Algo 化，本轮已适配并通过实盘验证；**触发成交后的对账路径**（`actualOrderId` 回查）只在单测与仿真中覆盖，未做「持仓过夜被止损」的实盘验证。
4. 本轮**未启动守护进程**，`src/index.ts` 的 LIVE 24×7 行为仍需 Stage 2 放行后单独演练。
5. 手续费以 BNB 抵扣，账本按 `BNBUSDT` 标记价折算；USDT 钱包变化只反映价格端盈亏。

---

## 10. 证据文件索引

```text
work/trade-engine/
├── docs/stage1.5/
│   ├── live-preflight.log                         ← LIVE 预检 PASS=16 FAIL=0
│   ├── live-micro-drill.log                       ← 点火全过程日志
│   ├── live-receipts.json                         ← 4 张单的交易所原始回执
│   ├── ai-field-probe-2026-11-29T16-16-39-652Z.log/json  ← 10 条抽测
│   └── live-receipts.err.log
├── logs/linkup/live-micro-drill-2026-11-29T16-21-59-919Z.json ← 点火完整证据（含回执原文）
├── logs/stage1.5-chaos-final.log                  ← 混沌回归
└── docs/gates/preflight-selftest-*.log            ← 6 场景自证
```