# 实盘 AI 控制台前端实施计划（评审修订版）

> 评估对象：`work/chan-market` 前端 + `work/trade-engine` 实盘引擎的控制台化设计
> 代码基线：`3d16147`（2026-11-30）
> 本版按实盘风控评审收紧：M1 不上 SSE、不改 `terminal-chart.tsx`、M2 不做前端解锁、控制面只做轻量端点、BFF 离线只读降级、全链路 `trace_id`、托管仓/孤儿仓分级。
> 结论：**方向可行，但不能按原设计直接“堆 UI”落地。** 建议按「只读观测 → 保命操作 → 复盘与图表」三段推进，总工期从 28–38 个工作日压缩到约 13–18 个工作日。
> 实施状态：2026-11-30 已完成 M1-Lite / M2-Lite / M3-Focus，落地明细与验证见 [实盘AI控制台M阶段实施报告.md](./实盘AI控制台M阶段实施报告.md)。

---

## 零、本轮评审的落地结论

| 评审项 | 本计划落法 |
| --- | --- |
| 孤儿仓不能只改文案 | M1 起把交易所持仓分为「托管仓 / 未托管仓」；顶栏红色一级告警；Kill Switch 弹窗逐条列出不会被自动平仓的仓位 |
| 同进程 HTTP 有阻塞与同死风险 | 控制面只保留轻量状态/控制端点；重查询、导出、反事实重算、Preflight/Probe 走独立子进程或离线任务；BFF 在引擎离线时降级只读 SQLite |
| 前端解锁是高危倒退 | M2 只保留 Pause、Reconcile、Kill Switch；前端**不做**解锁；解锁只留 CLI/SSH，且未来若做必须满足三条硬约束 |
| POST/SSE 安全与连接泄漏 | M1 改用 2–3 秒轮询；POST 必须同时满足 Host/Origin 白名单、`X-Control-Token` 会话 nonce、JSON Content-Type、`X-Idempotency-Key`；未来 SSE 必须关闭超时、关闭缓冲、监听 `req.on('close')` 主动 abort |
| Migration v2 心跳写放大 | 运行态单行 UPSERT；心跳以内存为准、30 秒落库一次；用 `last_event_loop_tick_at` / `last_loop_tick_at` / `last_market_data_at` 判假死（HTTP 200 不算健康）；大字段列表查询不读、设保留周期 |

### 0.1 二次评审核实结果

| # | 评审意见 | 核实结论 |
| --- | --- | --- |
| 1 | `POST /control/kill` / `reconcile` 与 5 秒超时、同步阻塞冲突 | **属实。** 2.2 写的是“单请求 5 秒超时”，M2 却要求等待 `scanOnce`（含 15 秒 DeepSeek 超时）再对账；两者矛盾。改为 202 异步受理 + 轮询 |
| 2 | Kill 漏 `global_killed=1` 与撤入场挂单 | **属实。** `scripts/kill-switch.ts` 会写 `global_killed=1`，计划 9.1 没有；`engine.flattenPosition()` 与 `cancelSiblings()` 都跳过 `ENTRY`，不会撤未成交入场单 |
| 3 | `/snapshot` 缺 `globalKilled`；Pause 复用 `FEED_STALE` | **属实。** 6.4 的 DTO 没有 `globalKilled`；`GATE_REASON_CODES` 里也没有 `MANUAL_PAUSED`，暂停只能伪装成行情熔断 |
| 4 | 前端用本机 `now` 对比 VPS 心跳会误报 | **属实。** VPS 与本机 NTP 偏差 3–5 秒就会永久红灯。应改用服务端同源时间差，本机时间只用于判断 BFF/网络断连 |
| 5 | `control_audit` 并发幂等会穿透 | **属实。** 草案只有 `ok INTEGER NOT NULL` 与 `completed_at_ms`，没有 `status`；若执行完才插表，两个同 key 请求会同时执行 |
| 6 | `engine_events.trace_id NOT NULL` 与系统事件冲突 | **属实。** 启动、定时对账、人工 Kill 不归属某根 K 线；`decision_audit` 也缺 `trace_id` 索引 |
| 7 | SQLite 不支持 `ADD COLUMN IF NOT EXISTS` | **属实。** SQLite 的 `ALTER TABLE ADD COLUMN` 没有 `IF NOT EXISTS`；必须先用 `PRAGMA table_info(...)` 判断列是否存在 |
| 8 | `unmanagedPositions` 丢字段 | **属实。** 精简版没有 `unrealizedPnl` / `liquidationPrice` / `leverage`，而孤儿仓恰恰最需要这些字段 |
| 9 | `ProtectionView.qtyMismatch` 的基准错误 | **属实。** `net_filled_qty` 是累计入场成交量；`closeIntent()` 只在全平时写 `Math.max(qty, net_filled_qty)`，TP1 部分止盈后不会减少。应改用交易所当前 `Math.abs(positionAmt)` |
| 10 | `control-nonce` 的 CORS / no-store / `Sec-Fetch-Site` | **部分属实，属加固项。** 当前 `server.mjs` 没有任何 `Access-Control-Allow-Origin`，`json()` 已带 `Cache-Control: no-store`；但 nonce 端点和 `Sec-Fetch-Site` 校验还需显式实现 |

> 说明：`Sec-Fetch-Site` 是浏览器发来的**请求头**，服务端应校验而不是在响应里设置；`Cache-Control: no-store` 才是响应头。当前 `server.mjs` 的 `json()` 已带 `Cache-Control: no-store`，且没有输出 `Access-Control-Allow-Origin`。

---

## 一、可行性判定

### 1.1 可以直接复用的部分

| 设计模块 | 现有数据源 | 判定 |
| --- | --- | --- |
| AI 决策流、置信度、耗时、Token | `ai_decisions`（`latency_ms` / `prompt_tokens` / `completion_tokens` / `ai_action` / `ai_confidence` / `ai_reasoning` / `raw_response_text`） | 可直接做，只需查询 API |
| 输入特征快照 | `ai_decisions.input_snapshot_json` | 可直接做，但列表查询不得读取大字段 |
| 风控裁决结果 | `ai_decisions.final_gate_status` / `reject_reason`，`guard.evaluateGate()` 的 codes | 可直接做；细则需补审计 |
| 风控水位 | `risk_daily_state` + `RiskLedger.snapshot()` | 可直接做 |
| 持仓、挂单、账户 | `BinanceFuturesBroker.getAccount/getPositions/getOpenOrders` | 需引擎侧缓存并落最后快照 |
| 账本流水、手续费、资金费 | `trade_intents` / `broker_orders` | 可直接做 |
| 反事实复盘 | `counterfactual.ts` 回填的 `label_source=COUNTERFACTUAL` 行 | 可直接做 |
| 点火预检 | `preflight-check.ts --json` | 需先重构为可调用函数；M1/M2 只做只读结果展示 |
| 紧急熔断 | `scripts/kill-switch.ts` | 已有脚本；M2 增加 API 入口，但保留脚本为最后手段 |
| K 线图叠加 | `terminal-chart.tsx` 是自绘 SVG，已有价格线与标签布局 | 可扩展，但移出 M1，放到 M3-Focus |

### 1.2 设计稿没有覆盖、但必须补的缺口

1. **trade-engine 当前没有任何 HTTP/SSE 服务。** 设计稿提出了控制面桥接，但把它当作配套工作；实际上这层要从零写起——守护进程目前所有状态只写 SQLite 和日志。`/api/live/*` 不是“接一下”，而是本项目最大的新增工作量。
2. **`work/local-workbench/server.mjs` 是纯只读的。** 它明确拒绝 `GET/HEAD` 以外的方法，且只绑定回环、校验 Host/Origin。要做 BFF 代理，必须为控制端点单独开 POST 白名单，并补 CSRF 防护。
3. **没有运行态心跳和状态机。** `engine_health` 只有 `feed_status`、`reconcile_status`、`last_scan_ms`、`last_reconcile_ms`，没有进程心跳、当前阶段、当前标的、扫描耗时。设计中的 `Idle / Scanning / Deciding / Executing / Cooldown / Halted` 目前不存在。
4. **算仓拆解没有落库。** `position-sizer` 的结果只在下单成功时以最终 `qty` 写入 `trade_intents`；被风控拒绝时只留一句 `reject_reason`，无法还原“净值 → 风险比例 → 止损距离 → 取整 → 最终数量”的完整过程。
5. **对账报告只在内存里。** `Reconciler.lastReport` 不落库，进程重启就丢，无法做历史对账审计。
6. **Kill Switch 只有“锁死”，没有“解锁”入口。** `risk/guard.ts` 有 `unlock()`，但没有任何脚本或按钮调用它；`kill-switch.ts` 只负责写 `global_killed=1`。
7. **交易所持仓缺关键字段。** `PositionSnapshot` 没有 `liquidationPrice`，设计里的“强平价距离”当前拿不到，需要扩展 broker 类型与解析。
8. **AI 失败原因没有结构化落库。** `AiCallOutcome.failureCode`（超时 / Schema 失败 / 幻觉字段）没有写入 `ai_decisions`，只能看到 `final_gate_status=AI_FALLBACK_HOLD`。要按失败类型筛选，需要补列或补审计表。
9. **预检和探针都是 CLI。** `preflight-check.ts` 与 `ai-field-probe.ts` 顶部直接执行 `main()`，不能被 API 进程安全复用，需要先抽成导出函数。
10. **配置没有热加载。** `loadConfig()` 只在启动时调用一次，所有配置改动都必须重启引擎，不存在“下个周期生效”。
11. **没有全链路主键。** `decision_hash` 是 `symbol|timeframe|closedBarTimeMs|promptVersion` 的哈希，能标识一次 AI 决策，但不能串起决策之前的调度事件；下单意图靠 `decision_id` 关联，`broker_orders` 靠 `intent_id` 关联，跨表追溯缺少统一 `trace_id`。
12. **保护单完整性没有结构化输出。** `broker_orders` 有 `role` / `status` / `qty`，但快照层没有把“该持仓的 SL/TP 是否真的挂在交易所、数量是否与成交一致”汇总成一个布尔值和明细。
13. **引擎死亡后的最后状态不可见。** 交易所持仓/挂单/权益只存在于内存和交易所，进程一死就只剩 SQLite 账本；需要把最后一次交易所快照落库，供 BFF 离线展示。
14. **VPS 远程模式没有区分故障层。** 未来通过 SSH 隧道连接时，“隧道断了”和“VPS 上引擎停了”在浏览器看起来都是连接失败，需要两层状态。

### 1.3 需要修正的设计语义

| 设计稿表述 | 实际情况 | 建议 |
| --- | --- | --- |
| Shadow / Testnet / Live 三种模式 | 只有 `PAPER` / `LIVE`；`PAPER` 默认指向 Binance Testnet，但也可以指向本地仿真 | UI 显示 `PAPER` / `LIVE` + 实际 `baseUrl` 主机名，不要造 `SHADOW` |
| 引擎状态机 `Idle / Scanning / ...` | 现有的是意图状态 `PENDING_SUBMIT / ENTRY_FILLED / EXIT_PROTECTED / CLOSED / CANCELED / ERROR_RECONCILE`，扫描链路不持久化 | 新增 `engine_events` 表记录扫描阶段；UI 不要假装已有状态机 |
| AI 动作含“平仓” | AI 只能输出 `LONG / SHORT / HOLD`，**没有平仓权**；平仓由止损、止盈、紧急平仓单完成 | 决策筛选只做多 / 做空 / 观望；平仓归执行层 |
| “一键全平” | `kill-switch --flatten` 只平“本地有对应意图”的持仓；无本地意图的持仓会打印后跳过 | UI 必须区分“托管仓”与“未托管仓”，不能宣称全部平掉 |
| “解锁实盘自动交易”开关 | LIVE 由 `TRADE_ENGINE_MODE=LIVE` + `CONFIRM_LIVE_TRADING` 双闸门决定，前端无权切换 | 前端不提供 LIVE 开关；M2 也不提供解锁按钮 |
| 配置“下个周期生效” | 配置启动时一次性加载，无热更新 | 所有配置保存后标注“需重启引擎”；M3 只做只读展示 |
| 展示“思维链” | DeepSeek 返回的是 `reasoning` 字段与原始文本，不是隐藏思维链 | 文案写“推理理由 / 模型原始输出”，不要写 CoT |
| 各币种调度倒计时 | `BarScheduler` 是全局收线调度，所有标的同一时刻扫描 | 显示一个全局倒计时 + 各标的启用状态 |
| Kill Switch 走后端脚本 | 脚本故意独立于守护进程，用于进程卡死时仍可执行 | API 熔断是便利入口；脚本保留为最后手段，两者都要有审计 |
| 前端提供“解锁”按钮 | 目前没有 Web 解锁入口，是一层天然安全阀 | M2 不做前端解锁；解锁只走 CLI/SSH |

---

## 二、高危项修订

### 2.1 托管仓与孤儿仓（Orphan Position）

**定义：**

- **托管仓（Managed）**：交易所存在非零持仓，且本地存在同标的、同方向、状态为 `PENDING_SUBMIT` / `ENTRY_FILLED` / `EXIT_PROTECTED` 的意图。
- **未托管仓 / 孤儿仓（Unmanaged）**：交易所存在非零持仓，但本地没有对应活跃意图。典型来源：
  - 下单成功后进程崩溃，`trade_intents` 没来得及写成交回填；
  - SQLite 写失败或被回滚；
  - 人工在币安 App 手工开仓；
  - 本地意图已 `CLOSED` / `CANCELED`，但交易所仍有残留仓位。
- **数量不一致（QtyMismatch）**：意图存在，但保护单数量与交易所当前 `positionAmt` 不一致；仍算托管，但降级告警。TP1 部分止盈导致剩余仓位变小不算异常，单独标 `protectionStale`。
- **保护缺失（Naked）**：托管仓存在，但 SL 单缺失、TP 单缺失或数量不匹配。

**展示规则：**

- 顶栏维护一个 `orphanCount`。`orphanCount > 0` 时整条顶栏切换为红色一级告警，文案明确写“检测到 N 个未托管仓，引擎不会自动平仓”。
- 实盘观测页把持仓拆成两张表：`托管仓` 与 `未托管仓`，不混排。
- Kill Switch 弹窗在确认前展示本次将平仓的托管仓清单，以及“以下 N 个未托管仓不会被自动平仓，请前往交易所处理”的清单。
- 对账报告的 `UNTRACKED_POSITION` 已有此语义，M1 需要把它从内存报告提升为快照字段，并持久化。

**判定数据源：**

- 交易所持仓：`broker.getPositions()`。
- 本地意图：`ledger.openIntents(db)` + `findIntentByClientOrderId`。
- 方向映射：`side=BUY` → `LONG`，`side=SELL` → `SHORT`。
- 保护单：`ledger.ordersForIntent()` + 对账缓存的交易所挂单。

### 2.2 控制面轻量化与故障隔离

**评审风险：** Node 单线程，重查询/SSE 广播/导出会拖慢交易主循环；引擎崩溃时内置 HTTP 一起死，看板打不开。

**本计划落法：**

1. 控制面与守护进程同进程，但只做轻量端点：
   - `/health`：读内存运行态，不查库。
   - `/snapshot`：读内存快照 + 一次轻量 SQLite 查询（最近决策、风控水位、对账摘要），禁止全表扫描。
   - `/decisions/:id`：按主键查单条，允许读大字段。
   - `/ledger/summary`：聚合查询，带时间范围，禁止无界查询。
2. 重活全部移出主循环：
   - 反事实重算、JSONL 导出、Preflight、Dry Probe：由 API 触发独立子进程（`child_process.spawn`），结果写临时文件或返回 job id；主进程只做超时与状态跟踪。
   - 不在 API 请求里同步跑币安全量对账；对账仍由 `reconciler` 定时器负责。
3. API 自身加保护：
   - 只监听 `127.0.0.1`。
   - 最大并发连接数限制（建议 16）；**读请求** 5 秒超时；控制端点 ack 超时 10 秒；响应体上限。
   - `POST /control/reconcile` 与 `POST /control/kill` 不做同步等待：先写 `control_audit` 占位与必要的持久标志，立即返回 `202 Accepted` + `controlAuditId`，执行与 HTTP 生命周期彻底解耦；前端通过轮询 `/snapshot` 或 `/control/:id` 查看进度与最终结果。即使 `scanOnce` 正卡在 15 秒 DeepSeek 请求上，也不会出现“前端 5 秒超时、后端还在跑”的假失败。
   - 所有路由 `try/catch`，未捕获异常只记录日志，不允许拖垮进程。
   - 绑定端口失败只记日志，不阻止引擎继续交易；UI 显示“控制面不可用”。
4. BFF 离线降级：
   - 本地源码模式：`server.mjs` 检测到引擎不可达时，以 `readOnly: true` 打开 `work/trade-engine/data/trade-engine.sqlite`，提供只读 `/api/engine/snapshot`，`source: "db-snapshot"`、`stale: true`。
   - `readOnly` 连接不执行迁移、不写 WAL checkpoint、不打开写事务。
   - 打包桌面版默认找不到 trade-engine 数据目录时，只显示“引擎离线”，不假装有快照；可通过 `TRADE_ENGINE_DB_PATH` 显式配置。
   - VPS 模式无法本地读远端 SQLite，只展示 BFF 缓存的最后一次快照，并明确标注“最后已知状态”。

### 2.3 解锁：M2 不做前端入口

**评审风险：** 极端行情下误点解锁，会让失控引擎重新自动开仓。

**本计划落法：**

- M2 只保留三个保命按钮：**Pause、Reconcile、Kill Switch**。
- 不提供前端 Resume，也不提供前端 Unlock；恢复与解锁只走 CLI/SSH：
  - `scripts/control.ts pause|resume|unlock|status`
  - `scripts/kill-switch.ts` 保留原样。
- 前端只展示当前锁定状态与“请通过 SSH 执行解锁”的提示。
- 未来若确实要加前端解锁，后端必须同时满足：
  1. 解锁前强制跑一次新鲜对账：`clean=true`、`blocking=0`、无未托管仓、所有托管仓 SL/TP 完整。
  2. 解锁后的目标状态只能是 `PAUSED`（仅监控与对账，禁止开新仓），不允许一步切回 `RUNNING`。
  3. 必须填写解锁原因，写入 `control_audit`；操作人与时间不可为空。
- 即使满足三条，也建议保留“解锁后需再次人工 Resume”的第二道确认。

### 2.4 BFF 的 POST 安全与 SSE 连接泄漏

**本地 CSRF 风险：** 只监听 `127.0.0.1` 不能防浏览器跨站请求；恶意页面可以向本机端口发简单 POST。

**POST 防护（M2 必须全部满足）：**

1. `Host` 必须精确等于 `127.0.0.1:<port>` 或 `localhost:<port>`。
2. `Origin` 必须精确等于当前工作台 origin；无 Origin 的请求拒绝。
3. 必须带 `X-Control-Token`，值为 BFF 启动时生成的会话 nonce；前端通过同源 `GET /api/engine/control-nonce` 获取，BFF 校验后转发。nonce 每次 BFF 启动重新生成，不写入日志。
4. 必须带 `Content-Type: application/json`，触发浏览器预检；BFF 不响应跨域 OPTIONS，跨站请求无法完成。
5. 必须带 `X-Idempotency-Key`，24 小时内同 key 只执行一次。
6. 请求体上限 64 KiB；未知字段 400；超限 413。
7. 只放行精确路径：`/api/engine/control/pause`、`/api/engine/control/reconcile`、`/api/engine/control/kill`。禁止前缀匹配。
8. `/api/engine/*` 永不输出 `Access-Control-Allow-Origin`，不实现 CORS。
9. `GET /api/engine/control-nonce` 响应强制 `Cache-Control: no-store`；若请求带 `Sec-Fetch-Site`，必须为 `same-origin`，否则 403。nonce 只通过同源 GET 下发，不写入日志、不放在 URL。

**SSE：**

- M1 不上 SSE，改用 2–3 秒轮询 `/snapshot`；页面隐藏时暂停轮询；用 `updatedAt` 做条件请求，减少负载。
- 未来若上 SSE，必须：
  - 上游与下游都关闭超时和缓冲（`res.flushHeaders()`、`X-Accel-Buffering: no`）；
  - 监听 `req.on('close')` 主动 `abort()` 上游请求；
  - 心跳 15 秒；
  - 单 IP 最大连接数限制；
  - 慢客户端写失败立即断开。
- 在分钟/小时级扫描的引擎上，轮询的实时性足够；SSE 的复杂度与连接泄漏风险不值得在 M1 承担。

### 2.5 Migration v2 的写入策略

**评审风险：** 心跳/阶段高频落库会放大 SQLite I/O 与 WAL；HTTP 200 不能证明主循环活着；大字段拖慢热表查询。

**本计划落法：**

1. 运行态单行 UPSERT：`runtime_status(id=1)`，不做只增不减的心跳流水。
2. 心跳以内存为准，分三种信号：
   - `lastEventLoopTickAt`：由独立的 1 秒定时器更新，用于发现同步阻塞；
   - `lastLoopTickAt`：由调度器 tick、扫描、对账完成时更新，用于发现 `await` 死锁；
   - `lastMarketDataAt`：由 WS 帧/REST 成功更新，用于发现行情停滞；
   - SQLite 每 30 秒或阶段变化时 UPSERT 一次，不做每秒写入。
3. 假死判定：
   - 前端不只看 HTTP 200；
   - **不要用本机 `Date.now()` 去减 VPS 的时间戳**；所有年龄由服务端计算，或前端用 `snapshot.generatedAt - lastEventLoopTickAt`（两者同源 VPS 时钟）；
   - `snapshot.ages.eventLoopMs > 3000` → `BLOCKED_EVENT_LOOP`（同步阻塞）；
   - `snapshot.ages.tradingLoopMs > max(3 × reconcileIntervalMs, 180s)` → `STALE_TRADING_LOOP`（`await` 死锁）；
   - `snapshot.ages.marketDataMs > 2 × 收线周期` → `STALE_MARKET`；
   - 本机 `Date.now() - lastFetchOkAt` 只用于判断 BFF/网络断连，不用于判断引擎心跳；
   - 任一成立，顶栏显示“引擎假死/行情停滞”，而不是绿灯。
4. 大字段隔离：
   - 列表接口显式选择轻量列，绝不 `SELECT *` 读 `input_snapshot_json` / `raw_response_text`。
   - 详情接口按 `decision_id` 单条读取大字段。
   - M1 先做保留周期：建议保留 90 天或最近 5000 条决策，未结算的永不删除；删除前先导出。
   - 若后续查询压力仍大，v2.1 再物理拆到 `ai_payloads` 表，并用视图兼容旧查询；M1 不为此阻塞。
5. `engine_events` / `reconcile_reports` 设保留周期（建议 30 天或 5 万条）；`control_audit` 保留 1 年。
6. 迁移前备份 SQLite 文件；迁移可重复执行；失败不启动。

### 2.6 Pause / Kill 的门禁码

- `GateInput` 增加 `manualPause: boolean`，不要把暂停塞进 `health.feedStatus`。
- `manual_pause=1` → 返回 `MANUAL_PAUSED`，不再复用 `FEED_STALE`。
- `global_killed=1` → 返回 `KILL_SWITCH_ACTIVE`，不再复用 `GLOBAL_DRAWDOWN_LIMIT`；真实回撤仍用 `GLOBAL_DRAWDOWN_LIMIT`。
- `GATE_REASON_CODES` 增加 `MANUAL_PAUSED` 与 `KILL_SWITCH_ACTIVE`；`evaluateGate` 在 AI 层之后、行情健康之前先判这两个标志。
- 这样 `decision_audit.gate_json` 与 M3 反事实统计能区分“行情断了”“我自己点了暂停”“熔断锁定”“真实回撤”四种情况。

---

## 三、目标架构

```text
┌─────────────────────────────────────────────────────────────┐
│ Browser (React, 同源)                                        │
│  - 安全顶栏 / 实盘观测页 / 决策详情 / 账本与反事实             │
│  - 2–3 秒轮询 /snapshot（M1，不上 SSE）                       │
└──────────────────────────┬──────────────────────────────────┘
                           │ GET /api/engine/*
                           │ POST /api/engine/control/{pause|reconcile|kill}
                           ▼
┌─────────────────────────────────────────────────────────────┐
│ local-workbench/server.mjs（BFF）                             │
│  - 仍只监听 127.0.0.1，校验 Host/Origin                       │
│  - POST 仅白名单 + X-Control-Token nonce + Idempotency-Key    │
│  - 代理引擎 Bearer，浏览器不接触 token                         │
│  - 引擎离线：本地模式只读 SQLite 降级；远端模式展示最后快照      │
└──────────────────────────┬──────────────────────────────────┘
                           │ http://127.0.0.1:43128 + Bearer
                           ▼
┌─────────────────────────────────────────────────────────────┐
│ trade-engine 控制面（与守护进程同进程，轻量）                  │
│  - GET /health /snapshot /decisions/:id /ledger/summary      │
│  - POST /control/pause /reconcile /kill                      │
│  - 只读内存快照，重活 spawn 子进程                             │
│  - 所有写操作审计 + 幂等                                       │
└──────────┬──────────────────────────────┬───────────────────┘
           │                              │
           ▼                              ▼
┌──────────────────────────┐   ┌──────────────────────────────┐
│ 引擎内部                  │   │ SQLite（WAL）                 │
│ scheduler / guard /      │   │ ai_decisions / trade_intents  │
│ engine / reconciler /    │   │ broker_orders / risk_daily    │
│ broker / deepseek        │   │ + v2 审计表 + 最后快照          │
└──────────────────────────┘   └──────────────────────────────┘

重活（M3 或按需）：
API ──spawn──> 子进程：反事实重算 / JSONL 导出 / Preflight / Dry Probe
```

### 3.1 架构原则

1. **控制面与执行面同进程，但只做轻量端点。** API 需要直接调用 `engine.flattenPosition()`、`reconciler.runCycle()`；重查询和长任务不占主循环。
2. **BFF 不碰交易逻辑，只做鉴权、代理和离线性处理。** 本地离线降级允许只读 SQLite，但不允许写。
3. **读接口不打交易所。** 引擎每轮对账后刷新内存快照，并每 60 秒写一次最后快照到 SQLite。
4. **写接口默认最小权限。** 只开放 Pause、Reconcile、Kill；Resume/Unlock 只走 CLI/SSH。
5. **远端只走隧道。** VPS 模式通过 SSH 本地转发 `43128`，不把控制端口暴露公网。

---

## 四、全链路主键与保护单完整性

### 4.1 `trace_id`

**目标：** 把「调度触发 → 特征快照 → DeepSeek 请求/失败码 → 风控裁决 → 算仓拆解 → 下单意图 → 成交与手续费回填」串在同一个 ID 下。

**设计：**

- `trace_id = sha256(symbol + '|' + timeframe + '|' + closed_bar_time_ms)`，确定性、可由任意一层重算。
- `trace_id` 不等同于 `decision_hash`：
  - `decision_hash` 包含 `promptVersion`，用于 AI 决策幂等；
  - `trace_id` 不包含版本，用于串起同一根 K 线的全部事件。
- 链路：
  ```text
  engine_events(trace_id)
    -> ai_decisions(trace_id, decision_id)
    -> decision_audit(decision_id, trace_id)
    -> trade_intents(decision_id)
    -> broker_orders(intent_id)
    -> trade_intents 结算字段（fee/funding/net_pnl）
  ```
- `engine_events` 在决策插入前就用 `trace_id`；`ai_decisions` 增加 `trace_id` 列和索引；`decision_audit` 同时存 `decision_id` 与 `trace_id`。
- 启动、对账、Pause、Kill 等系统事件不归属某根 K 线，使用 `sys:<kind>:<timestamp>` 或 `ctrl:<auditId>` 作为 `trace_id`，也允许为 `NULL`。
- 旧数据 `trace_id` 为空时，API 允许按 `decision_id` 降级展示，并在 UI 标注“旧记录，无完整链路”。
- API 的所有 DTO 带 `traceId`；决策详情抽屉用 `traceId` 聚合事件、门禁、算仓、意图、订单。
- 反事实与训练导出按 `trace_id` 回溯，避免只靠 `decision_id` 时丢失决策前的调度上下文。

### 4.2 保护单完整性

每个托管仓在快照中输出：

```ts
interface ProtectionView {
  complete: boolean;              // SL 与所需 TP 都存在且数量匹配
  stopLoss: {
    role: 'STOP_LOSS';
    orderId: string | null;
    clientOrderId: string;
    status: string;               // NEW / PARTIALLY_FILLED / FILLED / CANCELED / MISSING
    qty: number;
    stopPrice: number;
    workingType: string | null;
  } | null;
  takeProfits: Array<{
    role: 'TP1' | 'TP2';
    orderId: string | null;
    clientOrderId: string;
    status: string;
    qty: number;
    stopPrice: number;
  }>;
  nakedSinceMs: number | null;    // 首次发现保护缺失的时间
  positionQty: number;            // 交易所当前持仓量 Math.abs(positionAmt)
  qtyMismatch: boolean;           // 保护单数量与当前持仓量不一致
  protectionStale: boolean;       // 保护单数量 > 当前持仓（常见于 TP1 部分止盈后）
  exchangeConfirmed: boolean;     // 是否拿到交易所挂单确认；false 时 complete 必须为 false
}
```

**数据源：**

- `ledger.ordersForIntent(db, intentId)`：本地订单映射与状态。
- `reconciler` 最近一次交易所挂单快照：确认订单是否真的在交易所。
- 交易所当前 `Math.abs(positionAmt)`：**保护单数量的唯一基准**。
- `trade_intents.net_filled_qty`：只作入场累计成交量审计，**不能**作为剩余仓位基准。

**为什么不能用 `net_filled_qty`：**

`closeIntent()` 里写入的是 `netFilledQty: bookQty = Math.max(qty, intent.net_filled_qty)`，只在全平（`state=CLOSED`）时更新，且不会因 TP1 部分止盈而减少。TP1 成交后交易所仓位只剩一半，但 `net_filled_qty` 仍是原始入场量；用它做基准会让 `qtyMismatch` 永久误报。

**UI 规则：**

- `complete=false` 或 `exchangeConfirmed=false` → 红色标签“保护不完整”，顶栏计数。
- `nakedSinceMs` 超过 `nakedPositionMaxMs` → 红色一级告警。
- 不允许把“本地记录有 SL”当成“交易所已挂 SL”。
- `protectionStale=true` 时提示“保护单数量大于当前持仓，建议撤旧挂新”，不要只靠 `qtyMismatch` 报红。

### 4.3 托管 / 未托管 / 数量不一致

快照输出：

```ts
interface PositionView {
  symbol: string;
  direction: 'LONG' | 'SHORT';
  positionAmt: number;
  entryPrice: number;
  markPrice: number;
  liquidationPrice: number | null;
  unrealizedPnl: number;
  leverage: number;
  marginType: string | null;
  managed: boolean;
  intentId: number | null;
  decisionId: number | null;
  traceId: string | null;
  protection: ProtectionView | null;
  qtyMismatch: boolean;
}
```

- `managed=false` 的持仓单独列表，不参与“当前持仓数 / 上限”的常规展示，但参与红色告警。
- Kill Switch 只平 `managed=true` 的持仓；`managed=false` 逐条列出。
- 对账报告保留 `UNTRACKED_POSITION` 记录，并在快照中冗余一份，避免引擎离线时丢失。

---

## 五、瘦身后的分阶段计划

### M1-Lite：只读观测（4–6 个工作日）

**范围：**

1. Migration v2：`runtime_status`、`engine_events`、`decision_audit`、`reconcile_reports`、`last_exchange_snapshot`；`ai_decisions.trace_id`；`engine_health.manual_pause`（为 M2 预留）。
2. 只读接口：
   - `GET /api/v1/snapshot`：运行态、健康、账户、托管/未托管持仓、保护单完整性、风控水位、最近决策摘要、最近对账摘要。
   - `GET /api/v1/decisions/:id`：单条完整决策详情。
   - `GET /api/v1/ledger/summary`：已实现盈亏、手续费、资金费、胜率、盈亏比汇总。
   - 辅助：`GET /api/v1/health`、`GET /api/v1/decisions?limit=`（轻量列表）。
3. 引擎插桩：`scanSymbol` 写 `engine_events`；门禁后写 `decision_audit`（`sizing_json` / `gate_json` / `ai_failure_code`）；执行后补 `execution_json`；每轮对账后写 `reconcile_reports` 与 `last_exchange_snapshot`。
4. BFF：
   - GET 代理；引擎离线时本地只读 SQLite 降级；VPS 模式展示最后快照。
   - 不开放 POST。
5. 前端：
   - 安全顶栏：模式 + baseUrl 主机名、四灯、权益、持仓数、孤儿仓红色告警、保护不完整告警。
   - 独立实盘观测页（从顶栏打开的全屏抽屉/视图，不重写看盘三栏）：托管仓、未托管仓、保护单、风控水位、最近对账、最近决策。
   - 决策详情抽屉：输入快照、推理理由、原始输出、门禁结果、算仓拆解、关联意图/订单、`trace_id`。
6. **不做**：SSE、`terminal-chart.tsx` 改动、控制写操作、刷新/导出、Dry Probe、Preflight 执行。

**验收：**

- 引擎离线时，本地模式能只读 SQLite 显示最后账本；页面明确标注 `stale`。
- 交易所有仓、本地无意图时，顶栏红色告警并单独列出。
- 托管仓缺 SL/TP 时，保护完整性为红色，且不显示“已保护”。
- 决策详情能用 `trace_id` 串起事件、门禁、算仓、意图、订单。
- 不新增任何写操作。

### M2-Lite：保命操作（4–5 个工作日）

**范围：**

1. 只开放三个控制端点：
   - `POST /control/pause`：暂停开新仓，不动已有持仓与保护单；可同步返回。
   - `POST /control/reconcile`：异步受理，返回 `202 Accepted` + `controlAuditId`；后台单飞排队执行，前端轮询进度。
   - `POST /control/kill`：`{ flatten: boolean, confirm: "FLATTEN" }`；异步受理，返回 `202 Accepted` + `controlAuditId`；后台先暂停、等当前扫描结束、撤入场挂单、对账、再平托管仓。
2. BFF POST 安全：Host/Origin、`X-Control-Token` nonce、JSON Content-Type、`X-Idempotency-Key`、64 KiB 上限、精确路径白名单。
3. 控制面互斥：
   - 扫描、对账、熔断共用一把异步互斥锁。
   - `pause` 只置标志；`kill` 落库 `manual_pause=1`、`killRequested=1`、`global_killed=1`、`daily_tripped=1`，等待当前 `scanOnce` 完成，撤销未成交 `ENTRY` 挂单，再对账并平仓。
   - `engine.execute` 前再做一次 `manual_pause` / `killRequested` 检查，防止“门禁通过后、下单前被暂停”仍开仓。
4. 审计：`control_audit` 先 `INSERT IN_PROGRESS` 占位，靠 `UNIQUE(idempotency_key)` 挡并发；执行完更新 `status=SUCCEEDED|FAILED`、`ok`、`completed_at_ms`。
5. CLI：新增 `scripts/control.ts pause|resume|unlock|status`；M2 前端不暴露 Resume/Unlock，但运维可通过 SSH 执行。
6. 前端：控制台只显示三个按钮；Kill 弹窗必须列出“本次会平的托管仓”和“不会平的未托管仓”；Pause 需二次确认；异步动作显示进度而非 5 秒超时。
7. 引擎离线时：三个按钮全部禁用；Kill 提示改用 SSH 执行 `scripts/kill-switch.ts --flatten`，不允许前端假装已熔断。
8. **不做**：前端 Resume、前端 Unlock、Webhook 测试、Probe、Preflight 执行、配置编辑。

**验收：**

- Pause 后新一轮扫描被 `MANUAL_PAUSED` 拦截；已有持仓保护单不受影响。
- Kill 落库 `global_killed=1`，进程重启后仍保持锁定；未成交 `ENTRY` 挂单在平仓前被撤销。
- Kill 在“正在提交开仓单”的瞬间触发，不会产生第二笔开仓；已成交的仓位会被平掉或明确报告失败。
- Kill 弹窗在存在未托管仓时逐条列出，且不宣称“全部平仓”。
- 重复 `Idempotency-Key` 不产生第二次动作。
- 跨站简单 POST 被拒绝；缺少 `X-Control-Token` 或 Origin 不符被拒绝。

### M3-Focus：复盘与图表（5–7 个工作日）

**范围：**

1. 账本绩效：净收益曲线、胜率、盈亏比、手续费占比、资金费占比、逐笔 fee/funding 回填来源。
2. 反事实复盘：按 `VETOED_BY_AI` / `REJECTED_BY_RISK` / `AI_FALLBACK_HOLD` 分组统计 24h 后的 TP1/TP2/STOP/TIMEOUT 与 MFE/MAE。
3. 图表决策锚点：在 `terminal-chart.tsx` 增加可关闭的 `liveOverlay`，只画决策锚点（不下单就不画持仓线也可）；必须参与价格轴计算，只在匹配标的与 1h 周期显示。
4. 只读配置展示：当前生效配置（脱敏）+ 最近一次 Preflight 结果（离线生成的文件或 CLI 输出）。
5. **不做**：前端配置编辑器、前端 Dry Probe、前端 Preflight 执行、前端解锁、SSE。

**验收：**

- 账本曲线与 `trade_intents` 汇总一致。
- 反事实统计能区分“AI 太保守”和“风控救了你”。
- 图表锚点只对匹配标的与周期显示，切到 4h/美股自动隐藏。
- 配置页只读，明确提示“修改请改文件并重启”。

### 工期汇总

| 阶段 | 范围 | 估计 |
| --- | --- | --- |
| M1-Lite | migration v2 + 3 个核心只读接口 + 轮询 + 安全顶栏 + 实盘观测页 + 决策详情 | 4–6 个工作日 |
| M2-Lite | Pause / Reconcile / Kill + POST 防护 + 互斥 + 审计 | 4–5 个工作日 |
| M3-Focus | 账本绩效 + 反事实 + 图表决策锚点 + 只读配置/预检 | 5–7 个工作日 |
| 合计 | | 约 13–18 个工作日 |

原 28–38 天的完整版（SSE、Agent Hub、配置编辑器、Probe/Preflight 执行、前端解锁）保留为后续可选，不作为当前 MVP 目标。

---

## 六、API 契约（M1/M2 范围）

### 6.1 通用约束

- 仅监听 `127.0.0.1`，端口默认 `43128`，可用 `TRADE_ENGINE_API_PORT` 覆盖。
- token：优先 `TRADE_ENGINE_API_TOKEN`；否则生成随机 32 字节写入 `data/api-token`，权限 0600。
- 所有请求校验 `Authorization: Bearer <token>`；BFF 注入，浏览器不接触。
- 所有 POST 必须带 `X-Idempotency-Key`；同 key 24 小时内只执行一次。
- 请求体上限 64 KiB；未知字段 400；错误响应不回显密钥、路径、堆栈。

### 6.2 读接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/health` | 进程、模式、版本、内存心跳、阶段 |
| GET | `/api/v1/snapshot` | 首屏聚合快照，含托管/未托管仓、保护完整性、孤儿告警 |
| GET | `/api/v1/decisions?limit=` | 轻量决策列表，不读大字段 |
| GET | `/api/v1/decisions/:id` | 单条完整详情，按主键读大字段 |
| GET | `/api/v1/ledger/summary` | 时间范围内的绩效汇总 |
| GET | `/api/v1/reconcile/reports?limit=` | 对账历史（M1 可先并入 snapshot，M3 再独立） |
| GET | `/api/v1/control/:id` | 控制动作进度与结果（M2，配合 202 异步受理） |

### 6.3 写接口（仅 M2）

| 方法 | 路径 | 请求体 |
| --- | --- | --- |
| POST | `/api/v1/control/pause` | `{ reason?: string }` |
| POST | `/api/v1/control/reconcile` | `{}` |
| POST | `/api/v1/control/kill` | `{ flatten: boolean, confirm: "FLATTEN" }` |

`/control/reconcile` 与 `/control/kill` 均返回 `202 Accepted` + `{ controlAuditId }`，不等待执行完成；前端轮询 `/api/v1/control/:id` 或 `/snapshot` 查看进度。`/control/pause` 只写标志，可同步返回 `200`。

**明确不在 M2 暴露：**

- `POST /control/resume`
- `POST /control/unlock`
- `POST /control/probe`
- `POST /control/preflight`
- `POST /config/diff`
- `POST /config/apply`

### 6.4 `/snapshot` 关键字段

```ts
interface EngineSnapshot {
  source: 'live' | 'db-snapshot' | 'last-known';
  stale: boolean;
  staleReason: 'BLOCKED_EVENT_LOOP' | 'STALE_TRADING_LOOP' | 'STALE_MARKET' | null;
  generatedAt: number;
  engine: {
    mode: 'PAPER' | 'LIVE';
    baseUrlHost: string;
    phase: string;
    lastEventLoopTickAt: number | null;
    lastLoopTickAt: number | null;
    lastMarketDataAt: number | null;
    ages: {
      eventLoopMs: number | null;
      tradingLoopMs: number | null;
      marketDataMs: number | null;
    };
    feedStatus: 'HEALTHY' | 'HALT_NEW_ENTRIES';
    reconcileStatus: 'CLEAN' | 'DIRTY';
    manualPaused: boolean;
    globalKilled: boolean;
    killReason: string | null;
    killedAtMs: number | null;
  };
  account: {
    equityUsd: number;
    availableUsd: number;
    unrealizedPnlUsd: number;
    realizedPnlTodayUsd: number;
  } | null;
  positions: PositionView[];      // 含托管与未托管；前端按 managed 分表，不再单独输出精简 unmanagedPositions
  orphanCount: number;
  risk: {
    dailyLossUsd: number;
    dailyLimitUsd: number;
    drawdownUsd: number;
    drawdownLimitUsd: number;
    consecutiveLosses: number;
    cooldownUntilMs: number;
    openPositions: number;
    maxConcurrentPositions: number;
  } | null;
  lastReconcile: ReconcileReportView | null;
  recentDecisions: DecisionSummary[];
}
```

---

## 七、数据模型变更（migration v2）

```sql
-- 1. 运行态单行（UPSERT，不做心跳流水）
CREATE TABLE IF NOT EXISTS runtime_status (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  pid INTEGER NOT NULL,
  mode TEXT NOT NULL,
  base_url TEXT NOT NULL,
  started_at_ms INTEGER NOT NULL,
  last_persisted_at_ms INTEGER NOT NULL,
  last_event_loop_tick_at_ms INTEGER,
  last_loop_tick_at_ms INTEGER,
  last_market_data_at_ms INTEGER,
  phase TEXT NOT NULL,             -- IDLE / SCANNING / DECIDING / EXECUTING / RECONCILING / HALTED
  phase_since_ms INTEGER NOT NULL,
  current_symbol TEXT,
  last_scan_started_ms INTEGER,
  last_scan_finished_ms INTEGER,
  last_scan_outcome TEXT,
  last_error TEXT,
  updated_at_ms INTEGER NOT NULL
);

-- 2. 扫描/控制事件（追加写，设保留周期）
CREATE TABLE IF NOT EXISTS engine_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at_ms INTEGER NOT NULL,
  trace_id TEXT,                   -- K 线事件用 trace_id；系统事件用 sys:<kind>:<ts> 或 ctrl:<auditId>
  kind TEXT NOT NULL,
  symbol TEXT,
  decision_id INTEGER,
  intent_id INTEGER,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_engine_events_trace ON engine_events (trace_id, at_ms);
CREATE INDEX IF NOT EXISTS idx_engine_events_kind ON engine_events (kind, at_ms);

-- 3. 决策审计：算仓拆解、门禁明细、执行结果、AI 失败码
CREATE TABLE IF NOT EXISTS decision_audit (
  decision_id INTEGER PRIMARY KEY REFERENCES ai_decisions(id),
  trace_id TEXT NOT NULL,
  sizing_json TEXT,
  gate_json TEXT,
  execution_json TEXT,
  ai_failure_code TEXT,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decision_audit_trace ON decision_audit (trace_id);

-- 4. 对账历史
CREATE TABLE IF NOT EXISTS reconcile_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger TEXT NOT NULL,
  started_at_ms INTEGER NOT NULL,
  finished_at_ms INTEGER NOT NULL,
  clean INTEGER NOT NULL,
  blocking INTEGER NOT NULL,
  issues_json TEXT NOT NULL,
  summary_json TEXT,
  created_at_ms INTEGER NOT NULL
);

-- 5. 控制动作审计
CREATE TABLE IF NOT EXISTS control_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL UNIQUE,
  action TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('IN_PROGRESS','SUCCEEDED','FAILED')),
  payload_json TEXT,
  result_json TEXT,
  ok INTEGER,                      -- 可空：IN_PROGRESS 时未知
  requested_at_ms INTEGER NOT NULL,
  started_at_ms INTEGER,
  completed_at_ms INTEGER
);

-- 6. 最后一次交易所快照（供引擎离线时展示；只存账户/持仓/挂单聚合，不存全量订单历史）
CREATE TABLE IF NOT EXISTS last_exchange_snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  snapshot_json TEXT NOT NULL,
  captured_at_ms INTEGER NOT NULL
);
```

同时：

- `ai_decisions` 增加 `trace_id TEXT`，并建索引 `(trace_id)`；`insertDecision` 写入。
- `engine_health` 增加 `manual_pause INTEGER NOT NULL DEFAULT 0`、`pause_reason TEXT`、`paused_at_ms INTEGER`。
- `PositionSnapshot` 增加 `liquidationPrice: number | null`，扩展 Binance `/fapi/v2/positionRisk` 解析。
- 迁移前备份 SQLite 文件；迁移可重复执行；失败不启动。

### 7.3 加列迁移的写法

SQLite **不支持** `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`。对 `ai_decisions.trace_id`、`engine_health.manual_pause` 等已存在表加列时，必须先查 `PRAGMA table_info(<table>)`，确认列不存在再执行 `ALTER TABLE ... ADD COLUMN`：

```ts
function hasColumn(db: Db, table: string, column: string): boolean {
  return db.all<{ name: string }>(`PRAGMA table_info(${table})`).some((row) => row.name === column);
}
if (!hasColumn(db, 'ai_decisions', 'trace_id')) {
  db.exec('ALTER TABLE ai_decisions ADD COLUMN trace_id TEXT;');
}
if (!hasColumn(db, 'engine_health', 'manual_pause')) {
  db.exec('ALTER TABLE engine_health ADD COLUMN manual_pause INTEGER NOT NULL DEFAULT 0;');
}
```

迁移测试必须覆盖：空库建表、v1 旧库加列、重复执行不报错、旧数据保留。

### 7.1 心跳与假死判定

- 内存：`lastEventLoopTickAt` 由 1 秒定时器更新；`lastLoopTickAt` 由调度器 tick、扫描、对账完成时更新；`lastMarketDataAt` 由 WS 帧/REST 成功更新。
- SQLite：每 30 秒或阶段变化时 UPSERT `runtime_status`，不做每秒写入。
- API `/health` 返回内存值与服务端计算的 `ages`。
- 前端判定（不使用本机 `Date.now()` 减引擎时间戳）：
  - `snapshot.ages.eventLoopMs > 3000` → `BLOCKED_EVENT_LOOP`；
  - `snapshot.ages.tradingLoopMs > max(3 × reconcileIntervalMs, 180s)` → `STALE_TRADING_LOOP`；
  - `snapshot.ages.marketDataMs > 2 × barIntervalMs` → `STALE_MARKET`；
  - 本机 `Date.now() - lastFetchOkAt` 只用于判断 BFF/网络断连；
  - 任一成立，顶栏显示“引擎假死/行情停滞”，即使 HTTP 返回 200。

### 7.2 大字段与保留周期

- 列表查询显式选择轻量列，不读 `input_snapshot_json` / `raw_response_text`。
- 详情按主键单条读取。
- 建议保留 90 天或最近 5000 条决策；未结算的永不删除；删除前先导出。
- `engine_events` / `reconcile_reports` 保留 30 天或 5 万条；`control_audit` 保留 1 年。
- 若后续查询压力仍大，v2.1 再把大字段迁到 `ai_payloads` 并用视图兼容；M1 不为此阻塞。

---

## 八、BFF 与 VPS 远程模式

### 8.1 本地模式

- `server.mjs` 代理 `GET /api/engine/*` 到 `127.0.0.1:43128`。
- 引擎离线时：
  - 若 `TRADE_ENGINE_DB_PATH` 或默认源码路径存在，以 `readOnly: true` 打开 SQLite，返回 `source: "db-snapshot"`、`stale: true`。
  - 只读连接不迁移、不写、不 checkpoint。
  - WAL 模式下若引擎异常退出且数据库需要恢复，`readOnly` 连接可能失败；此时不尝试写入，直接显示“账本待恢复，请先启动引擎”。
  - 若数据库不存在（例如打包桌面版未带引擎），返回 `source: "none"`，UI 显示“引擎离线”。
- 引擎离线时，控制端点统一返回 503，不排队、不重试。

### 8.2 VPS 模式

- 强制 SSH 隧道：
  ```bash
  ssh -L 43128:127.0.0.1:43128 -N user@vps
  ```
- BFF 只连 `127.0.0.1:43128`，不配置公网地址。
- 三层状态区分：
  1. **隧道/端口未连通**：BFF 本地 TCP 连接失败 → `reachable=false`，文案“SSH 隧道未建立或端口未转发”。
  2. **引擎未响应**：端口可达，但 HTTP 健康检查超时/无响应 → `engineResponding=false`，文案“隧道已通，但 VPS 上的引擎未响应”。
  3. **引擎假死**：HTTP 200，但 `lastLoopTickAt` / `lastMarketDataAt` 过期 → 文案“引擎进程在，但主循环/行情停滞”。
- 远端模式没有本地 SQLite 可读，离线时只展示 BFF 缓存的最后一次快照，并标注“最后已知状态”。

---

## 九、并发、竞态与混沌测试

### 9.1 互斥设计

- 新增 `operationLock`：`scanOnce`、`reconcile`、`kill` 串行；`pause` 只置标志，不排队。
- `kill` 顺序固定：
  1. 落库 `manual_pause=1`、`killRequested=1`、`global_killed=1`、`daily_tripped=1`（与 `scripts/kill-switch.ts` 语义一致，进程重启后仍锁定），并插入 `control_audit(IN_PROGRESS)`；这些是 202 前必须完成的持久写入；
  2. 等待当前 `scanOnce` 返回；
  3. 撤销所有未成交的 `ENTRY` 挂单（`NEW` / `PARTIALLY_FILLED`），等撤单确认；
  4. 跑一次对账；
  5. 逐笔平 `managed=true` 的持仓；
  6. 输出 `skippedUnmanaged` 清单；
  7. 更新 `control_audit.status=SUCCEEDED|FAILED` 并写结果。
- `POST /control/kill` 与 `/control/reconcile` 在步骤 1 之后立即返回 `202`，后续步骤由后台任务继续，HTTP 断开不影响执行。
- 进程启动时把超过 10 分钟仍为 `IN_PROGRESS` 的 `control_audit` 标记为 `FAILED`（`reason=PROCESS_RESTART`），避免永久挂起。
- `engine.execute` 在提交入场单前再检查一次 `manual_pause` / `killRequested`；若已置位，直接返回 `PAUSED_BEFORE_SUBMIT`，不落单。
- `reconcile` 与 `kill` 共用 broker 写操作锁；读操作可并发。

### 9.2 必测竞态

1. 引擎正在提交开仓单时点 Pause：当前订单可以完成并挂保护单，但下一轮不再开仓；不得出现无保护仓位。
2. 引擎正在提交开仓单时点 Kill：等待当前执行结束，平掉已成交仓位；不得出现第二笔开仓。
3. 入场成交后、SL 挂单前点 Kill：先补保护再平仓，或直接紧急平仓；`nakedMs` 不超过 `nakedPositionMaxMs`。
4. 对账进行中点 Kill：kill 排队，不并发撤单/平仓。
5. 重复 `Idempotency-Key`：只执行一次；并发同 key 时只有一个 `IN_PROGRESS`，另一个返回同一个 `controlAuditId`，不穿透执行。
6. SQLite 被锁/写入失败：API 仍返回内存快照；控制动作失败并写审计。
7. 引擎进程被 SIGKILL：BFF 只读 SQLite 能显示最后账本与最后快照，且标注 stale。
8. 未托管仓存在时 Kill：托管仓被平，未托管仓逐条列出，响应中明确 `skippedUnmanaged`。
9. Kill 时存在未成交 `ENTRY` 挂单：先撤单再平仓，不出现“平仓后挂单又成交”。
10. Kill 落库 `global_killed=1` 后进程重启：引擎仍保持锁定，不会自动开新仓。
11. `POST /control/kill` 返回 202 后断开客户端：后台平仓继续执行，`control_audit` 最终到达 `SUCCEEDED` 或 `FAILED`。
12. TP1 部分止盈后：保护单检查以交易所 `positionAmt` 为基准，不因 `net_filled_qty` 未减少而永久误报。

建议复用 `tests/support/mock-binance-server.ts`、`tests/support/engine-fixture.ts`、`tests/support/daemon-harness.ts`，在 mock broker 里注入延迟与半成交。

---

## 十、安全清单

- [ ] 控制面只监听 `127.0.0.1`，拒绝非回环绑定。
- [ ] Bearer token 文件 0600；不写日志；不返回给浏览器。
- [ ] POST：Host/Origin 精确匹配 + `X-Control-Token` 会话 nonce + JSON Content-Type + `X-Idempotency-Key`。
- [ ] `/api/engine/*` 永不输出 `Access-Control-Allow-Origin`；不响应跨域 OPTIONS 预检。
- [ ] `control-nonce` 强制 `Cache-Control: no-store`；请求带 `Sec-Fetch-Site` 时必须为 `same-origin`。
- [ ] 控制写请求（Reconcile/Kill）异步受理，返回 202 + `controlAuditId`，不占 5 秒 HTTP 超时。
- [ ] 只放行精确控制路径，禁止前缀匹配。
- [ ] 请求体 64 KiB 上限；未知字段 400。
- [ ] 控制动作限频：Pause/Reconcile/Kill 建议 1 秒 1 次；重复幂等键直接返回。
- [ ] SSE 若启用：关闭超时/缓冲、监听 close、abort 上游、连接数上限。
- [ ] 读接口不返回原始账户对象、请求头、`.env`、API Key。
- [ ] 错误响应脱敏，不回显堆栈与路径。
- [ ] 审计表不可被前端删除；控制动作全部留痕。
- [ ] 解锁只走 CLI/SSH；前端不提供入口。
- [ ] 本地离线 SQLite 只读，不迁移、不写、不 checkpoint。
- [ ] VPS 只走 SSH 隧道；不暴露 `43128` 到公网。

---

## 十一、测试与门禁

### 11.1 后端

- 迁移：v1 → v2 幂等、旧数据不丢、核心 5 表不变。
- API：鉴权失败 401、错误 token 401、幂等键重放、请求体超限 413、未知字段 400、CORS/Origin 拒绝。
- 快照：托管/未托管分类、保护完整性、`trace_id` 链路、`liquidationPrice`、`globalKilled` / `killReason`。
- 暂停：暂停后门禁返回 `MANUAL_PAUSED`，已有持仓不受影响。
- 熔断：PAPER 演练；未托管仓列出；`global_killed=1` 落库；门禁返回 `KILL_SWITCH_ACTIVE`；未成交 `ENTRY` 挂单被撤销；审计落库。
- 异步控制：`kill` / `reconcile` 返回 202 后客户端断开，后台任务继续；`control_audit` 最终状态正确。
- 审计并发：两个并发同 `Idempotency-Key` 请求，只产生一次执行，另一个拿到同一个 `controlAuditId`。
- 假死：HTTP 200 但 `snapshot.ages.*` 超阈值时，快照分别标记 `BLOCKED_EVENT_LOOP` / `STALE_TRADING_LOOP` / `STALE_MARKET`。
- 部分止盈：模拟 TP1 成交后，保护单检查以交易所 `positionAmt` 为基准，不因 `net_filled_qty` 未减少而误报。
- 离线：引擎停止后，BFF 只读 SQLite 返回 `db-snapshot`；无数据库时返回 `none`。

### 11.2 前端

- `live-engine-client`：轮询、取消、错误映射、`stale` 判定。
- `use-live-engine`：在线 / 离线 / 假死 / 行情停滞四态。
- 安全顶栏：孤儿仓红色告警、保护不完整告警、PAPER/LIVE 徽章。
- 实盘观测页：托管/未托管分表、空态、stale 提示。
- 决策详情：`trace_id` 聚合、大字段按需加载。
- M3 图表锚点：只对匹配标的与 1h 显示；价格轴扩展正确。

### 11.3 回归门禁

```sh
npm test --prefix work/chan-market
npm run typecheck --prefix work/chan-market
npm test --prefix work/trade-engine
npm run typecheck --prefix work/trade-engine
npm run build --prefix work/chan-market
```

外加 `tests/official-header.test.ts` 与桌面打包校验。

---

## 十二、风险与取舍

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 未托管仓被忽略 | 实盘裸奔、爆仓 | 托管/未托管分级、顶栏红色告警、Kill 弹窗逐条列出 |
| 控制面拖慢主循环 | WS 心跳超时、stale-guard 误触发 | 轻量端点、重活子进程、连接数/超时限制 |
| 控制请求 5 秒超时误判 | 前端以为熔断失败，后端仍在执行 | Kill/Reconcile 改 202 异步受理 + `controlAuditId` 轮询 |
| Kill 后进程重启恢复 | 状态与脚本不一致，重新开仓 | Kill 落库 `global_killed=1` / `daily_tripped=1`，与 `kill-switch.ts` 一致 |
| 平仓后入场挂单又成交 | 平仓后重新建立仓位 | Kill 流程先撤销未成交 `ENTRY` 挂单，再对账平仓 |
| 并发同幂等键穿透 | 控制动作执行两次 | `control_audit` 先插 `IN_PROGRESS` 占位，靠 UNIQUE 挡并发 |
| VPS 时钟偏差误报 | 本机与 VPS 差 3–5 秒就永久红灯 | 服务端计算 `ages`，本机时间只判断网络/BFF 断连 |
| TP1 部分止盈后保护误报 | 剩余仓位被误判为保护不完整 | 以交易所 `Math.abs(positionAmt)` 为基准，另设 `protectionStale` |
| 引擎崩溃后看板全黑 | 无法判断遗留仓位 | 最后快照落库、BFF 只读 SQLite 降级 |
| 前端误触熔断/暂停 | 真实资金损失 | 二次确认、确认词、红色视觉、M2 不提供解锁 |
| 跨站 POST 打本机控制口 | 误暂停/误熔断 | Host/Origin + 会话 nonce + JSON + 幂等键 + 无 CORS |
| SSE 连接泄漏 | 连接打满、引擎阻塞 | M1 不上 SSE；未来严格关闭超时/缓冲并 abort |
| 心跳写放大 | WAL 膨胀、下单变慢 | 内存心跳、30 秒 UPSERT、单行运行态 |
| HTTP 200 掩盖假死 | 误以为引擎健康 | 服务端 `ages` 判定，不用本机时间减引擎时间戳 |
| 大字段拖慢查询 | 决策列表变慢 | 列表不读大字段、保留周期、必要时 v2.1 分表 |
| 配置被前端误改 | 风控被削弱 | M3 只做只读展示；修改走文件 + git diff + 重启 |
| 解锁误触 | 失控引擎重新开仓 | 前端不提供解锁；未来只允许回到 PAUSED |
| VPS 故障层混淆 | 误判为引擎死了 | 区分隧道未连通 / 引擎未响应 / 引擎假死 |

---

## 十三、明确不做（当前 MVP）

- M1 不做 SSE；用 2–3 秒轮询。
- M1 不改 `terminal-chart.tsx`；图表决策锚点放到 M3-Focus。
- M2 不做前端 Resume。
- M2 不做前端 Unlock；解锁只走 CLI/SSH。
- 控制写请求不做同步等待；Reconcile/Kill 统一 202 + `controlAuditId`，前端轮询。
- 不用 `trade_intents.net_filled_qty` 作为剩余仓位或保护单数量基准；以交易所 `Math.abs(positionAmt)` 为准。
- M3 不做前端配置编辑器；配置只读展示。
- 不做前端 Dry Probe、Preflight 执行（可后续用子进程任务）。
- 不在浏览器直接调用 Binance 下单接口。
- 不把控制面暴露到公网；VPS 只走 SSH 隧道。
- 不提供前端 `PAPER → LIVE` 开关；LIVE 仍由 `.env` 双闸门决定。
- 不在 UI 编辑 `.env` 或显示任何密钥。
- 不做多账户、多引擎、多用户权限。
- 不承诺“下个周期生效”的热配置；配置保存后统一要求重启。
- 不把 AI 描述成有平仓权；平仓仍由保护单与执行层完成。
- 不把模型原始输出称为“思维链”。

---

## 十四、建议的下一步

1. 先确认 M1-Lite 范围：只读观测，不做任何控制动作，不改图表。
2. 第一个 PR：migration v2 + `trace_id` + `runtime_status` 单行 UPSERT + `/api/v1/snapshot` + BFF 只读降级。
3. 第二个 PR：安全顶栏 + 实盘观测页 + 决策详情。
4. M1 验收通过后，再单独评审 M2-Lite：202 异步受理、`global_killed` 落库、撤入场挂单、`MANUAL_PAUSED` 门禁码、`control_audit` 先插占位。
5. M3-Focus 的图表锚点单独开 PR，避免与 M1/M2 的回归混在一起。