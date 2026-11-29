# 微资金 AI 实盘 MVP · Stage 1 交付证据包

> 依据：《微资金 AI 实盘 MVP 落地实施与验收契约（DeepSeek API × 200 USDT × Binance 合约）》
> 执行方：DeepSeek（本机 Node v24.15.0）· 交付时间：2026-11-29 · 代码基线：`d93677c`
> 本包**只做 Stage 1**：编码 + 单元测试 + 4 类混沌测试 + 联调。**未启动 LIVE**（`mode=PAPER` 且 LIVE 双闸门未开）。

---

## 0. 一页结论

| 交付项 | 状态 | 证据 |
| --- | --- | --- |
| 全部代码置于独立 `work/trade-engine/`，零改动 `work/chan-market/lib/*`、`work/local-workbench/*` | ✅ | `git status` / `git diff --stat`（§2） |
| 三道既有质量门禁复跑全绿 | ✅ | 527/527 单测 · `tsc --noEmit` 干净 · 官方署名 2/2（§3） |
| 单元测试 | ✅ **114 / 114** | 11 个测试文件（§4） |
| 4 类混沌测试各 10 次 | ✅ **40 + 1 次 60s 长跑 = 全通过** | `docs/stage1/logs/chaos-all.log`（§5） |
| 强制指标：重复下单 = 0 | ✅ 实测 0 | 混沌汇总 |
| 强制指标：裸奔仓位 > 5s = 0 | ✅ 实测最坏 1 ms | 混沌汇总 |
| 强制指标：重启 10s 内对账一致率 | ✅ **10/10 = 100%**（实测 219–797 ms） | 混沌汇总 |
| 真实 DeepSeek API 联调 | ✅ **46 条真实决策**（含 1 次 15s 硬超时兜底、3 条 AI 批准被执行层拦下） | `sqlite-export.json`（§6） |
| Binance Futures Testnet 实单 + STOP_MARKET 回执 | ⛔ **BLOCKED：缺 Testnet API Key** | `docs/gates/preflight-real-testnet.log`（§7） |
| `scripts/preflight-check.ts` 实跑 + 自证 | ✅ 4 个注入场景全部按预期检出 | `docs/gates/preflight-selftest-*.log`（§8） |

**一句话**：除「Testnet 实单」这一项因为 `.env` 里的 `BINANCE_API_KEY/BINANCE_API_SECRET` 仍为空而无法执行外，
Stage 1 的全部编码、测试、混沌与真实 AI 联调均已完成并通过。补齐两行密钥即可在 3 条命令内产出实单证据（§7.3）。

---

## 1. 交付物清单（契约 §二 映射）

| 契约要求 | 实际文件 | 说明 |
| --- | --- | --- |
| `package.json`（仅 ccxt/zod/dotenv） | `package.json` | 依赖严格三项 + 两个 devDeps（typescript/@types/node），未污染 `work/chan-market` |
| `tsconfig.json` | `tsconfig.json` | 开启 `erasableSyntaxOnly`，从编译器层面禁止 enum / 构造函数参数属性 |
| `.env.example` | `.env.example` | 模板；真实 `.env` 已被 `.gitignore` 忽略 |
| `config/ai-live.json` | `config/ai-live.json` | 200U 全部风控常量 + 标的池 + AI 超时 + Prompt 版本号 |
| `scripts/kill-switch.ts` | ✅ | `--flatten` 市价全平、`--dry-run`、人工复核解锁 |
| `scripts/preflight-check.ts` | ✅ | 配置/时钟/余额/杠杆/逐仓/单向持仓/提现权限/算仓可行性/DeepSeek 连通 |
| `scripts/export-training-dataset.ts` | ✅ | JSONL 训练集（决策 + 意图 + 订单 + 快照 + 标签） |
| `src/index.ts` | ✅ | 守护进程；SIGINT/SIGTERM 优雅退出；启动先对账再开放开仓 |
| `src/config.ts` | ✅ | Zod 强类型校验；LIVE 双闸门；PAPER↔生产域名互斥 |
| `src/db/client.ts` | ✅ | `node:sqlite` + WAL + `synchronous=FULL` + `busy_timeout=5000` + `foreign_keys=ON` |
| `src/db/migrations.ts` | ✅ | 契约 5 张表原样落地 + 索引 + `PRAGMA user_version` |
| `src/scanner/scheduler.ts` | ✅ | T+5000ms 收线对齐；断点续跑最多补 3 根；单飞不并发 |
| `src/scanner/stale-guard.ts` | ✅ | 延迟 > 3s / 缺 K / REST 连错 2 次 / WS 断流 → `HALT_NEW_ENTRIES`；连续 2 健康周期解除 |
| `src/scanner/feature-builder.ts` | ✅ | 直接调用 `work/chan-market/lib/*`；800 根滚动窗口；只吃已收盘 K 线 |
| `src/ai/deepseek-client.ts` | ✅ | 原生 fetch + `AbortSignal.timeout(15000)` + JSON 模式 + 失败一律兜底 HOLD（禁止重试） |
| `src/ai/prompt.ts` | ✅ | 版本化 System Prompt + 紧凑特征序列化（实测 ≈ 1.7k prompt tokens） |
| `src/ai/schema.ts` | ✅ | 契约 §3.3 的 6 字段闭合 schema（strict），幻觉字段直接拒绝 |
| `src/risk/guard.ts` | ✅ | 独立硬风控（AI 无权覆盖）+ 风险水位账本 |
| `src/risk/position-sizer.ts` | ✅ | 200U 以损定仓 + minNotional 强拦截 + stepSize 向下取整 |
| `src/execution/engine.ts` | ✅ | Write-Ahead 意图 + 超时先查单 + 服务器端保护单 + 兄弟单撤销 |
| `src/execution/reconciler.ts` | ✅ | 启动自愈 + 60s 周期巡检 + 防裸奔/防重复/孤儿清理 |
| `src/brokers/types.ts` | ✅ | `BrokerAdapter` 统一接口 |
| `src/brokers/binance-futures.ts` | ✅ | 自签名（HMAC-SHA256）+ 错误分型（是否「结果未知」）+ Demo/Testnet/LIVE |
| `src/training/counterfactual.ts` | ✅ | 满 24h 的 HOLD 决策补算 net_pnl_bps / MFE / MAE（同根双触先止损 + 16 bps） |
| `src/notify/webhook.ts` | ✅ | 飞书 / Telegram，失败只记日志、绝不阻塞交易 |
| 四个必备测试文件 | ✅ | 见 §4（另加 8 个补充测试文件） |

### 1.1 契约未列、但为通过验收而新增的文件（请裁决）

| 新增文件 | 为什么必须有 |
| --- | --- |
| `src/scanner/market-feed.ts` | 契约的混沌用例要求「WS 断流 60s」，必须有 WS 看门狗；K 线数据仍由 REST 在收线 + 5s 拉取（保证与工作台同源可复现），WS 只承担活性证明 |
| `src/db/ledger.ts` | 5 张表的唯一写入入口：`final_gate_status` / `label_source` / `state` / `role` 在 SQL 里只有部分带 CHECK，靠 TS 联合类型 + 运行时白名单兜底；并实现 `decision_hash` 幂等 |
| `scripts/export-sqlite-evidence.ts` | 把 5 张表导成一份 JSON 给验收方直接看（不用开 SQLite 客户端） |
| `scripts/preflight-selftest.ts` | 「preflight 真的能检测」的自证脚本（否则无法证明它不是永远打印 PASS） |
| `tests/support/mock-binance-server.ts` | 真实 HTTP + 真实 HMAC 的本地 USD-M Futures 仿真（含 429/502/timeout/partial-fill 注入） |
| `tests/support/mini-ws-server.ts` | 极简 WS 服务端，用于制造「帧突然停止但连接还在」 |
| `tests/support/daemon-harness.ts` | 真子进程夹具（SIGKILL 必须打真进程，否则测不出半截写入） |
| `tests/support/engine-fixture.ts` | 引擎/对账测试夹具 |

---

## 2. 隔离性与零改动证明

```text
$ git -C trend-workbench status --short
 M .gitignore                                   ← 契约 §二.1 要求追加 3 条忽略规则
 M work/chan-market/scripts/validate-forecast.ts ← Phase 0 遗留（阶段一之前就有）
?? work/trade-engine/                           ← 本阶段全部新增
```

- `work/chan-market/lib/*`、`work/local-workbench/server.mjs` 及前端：**零改动**（`git diff --stat -- work/chan-market/lib work/local-workbench` 为空）。
- `.gitignore` 追加（幂等）：
  ```text
  # micro-capital AI live MVP (Stage 1 trade engine)
  work/trade-engine/.env
  work/trade-engine/data/
  work/trade-engine/logs/
  ```
- 原始命令输出见 `docs/stage1/logs/git-status.log`、`docs/stage1/logs/git-diff-stat.log`。

---

## 3. 三道既有质量门禁（复跑原始日志）

| 门禁 | 命令 | 结果 | 日志 |
| --- | --- | --- | --- |
| 单测 | `npm test --prefix work/chan-market` | **527 / 527 passed** | `docs/stage1/logs/gate1-chan-market-test.log` |
| 类型 | `npm run typecheck --prefix work/chan-market` | **exit 0，无输出** | `docs/stage1/logs/gate2-chan-market-typecheck.log` |
| 官方署名 | `node --experimental-strip-types --test work/chan-market/tests/official-header.test.ts` | **2 / 2 passed** | `docs/stage1/logs/gate3-official-header.log` |

引擎自身另有两道（不属于契约的三道，但同样全绿）：
`npx tsc --noEmit`（`docs/stage1/logs/trade-engine-typecheck.log`）、单元 114/114（`docs/stage1/logs/unit-all.log`）。

---

## 4. 单元测试（11 个文件 / 114 个用例，全绿）

| 测试文件 | 用例 | 覆盖的契约条款 |
| --- | --- | --- |
| `tests/feature-builder.test.ts` | 9 | §三 3.2：快照每个字段都能用 `lib/*` 原函数在同一条 K 线上复算（100% 一致）；无未来函数（截断输入快照不变）；未闭合 K 线剔除；`triggered` 计划优先；token ≤ 2500 |
| `tests/ai-decision-guard.test.ts` | 14 | §三 3.1/3.3：超时 / 500 / 非法 JSON / 幻觉字段 / 类型错 / 截断 一律 HOLD；不重试；reasoner 关 temperature+response_format；会话头；prompt 版本 |
| `tests/position-sizer-200u.test.ts` | 10 | §四 4.1：200U 风险 3.00/1.50、以损定仓逐项复算、85% 名义上限、minNotional 拒单不凑单、stepSize 向下取整、止损价规整方向、拆半过 minNotional |
| `tests/risk-guard.test.ts` | 16 | §四 4.1/4.2：方向冲突、置信度门槛、feed/reconcile 双锁、当日 5% 熔断、20% 永久停机（跨日不解锁）、3 连亏冷静期、并发上限、偏离门、算仓拒单 |
| `tests/engine-state-machine.test.ts` | 9 | §四 4.2：clientOrderId 格式与长度、WAL 先落库、重复执行不重下单、超时后查单采纳、502 未知结果、部分成交按实际量挂保护单、止损 3 次失败紧急平仓、平仓撤兄弟单、结算幂等 |
| `tests/reconciler.test.ts` | 8 | §四 4.2-6：空账户 CLEAN、采纳已成交意图、补挂止损并记录裸奔时长、击穿即平仓、孤儿撤单、停机期间止损成交补记、无解持仓消失保持 DIRTY |
| `tests/broker-signing.test.ts` | 11 | §一/§四：HMAC 签名向量、过滤器解析、下单/查单/撤单、签名错、429/502/超时归类（能否重试）、reduceOnly 超量被拒、K 线闭合标记、提现权限探测 |
| `tests/stale-guard.test.ts` | 7 | §四 4.2-1：缺 K、收线延迟、盘中重复观测不误判、2 周期恢复、WS 断流、断点续跑 |
| `tests/counterfactual.test.ts` | 8 | §五：同根双触先止损、TP1/TP2、24h 超时、MFE/MAE、16 bps 摩擦、未闭合 5m 不参与、入参取值 |
| `tests/db-migrations.test.ts` | 9 | §五：5 表、4 个 PRAGMA、单行心跳、幂等迁移、UNIQUE/CHECK/FK、事务回滚 |
| `tests/config.test.ts` | 13 | §一/§四 4.1：默认 PAPER、LIVE 未确认即拒、域名互斥、杠杆必须 1×、常量越界、env 覆盖、标的格式 |

---

## 5. 4 类混沌测试（各 10 次）

运行方式：`npm run test:chaos`（等价 `node --experimental-strip-types --test tests/chaos-fault-injection.test.ts`）
原始日志：`docs/stage1/logs/chaos-all.log`
被测对象：**真实子进程守护进程 + 真实 HTTP + 真实 HMAC 签名**（`tests/support/mock-binance-server.ts`）。

| 类别 | 次数 | 结果 | 关键断言（每个 iteration 都验） |
| --- | --- | --- | --- |
| C1 发包后 50ms 强杀重启 | 10 | ✅ 10/10 | 交易所侧入场单恰好 1 笔；`clientOrderId` 重复 0；重启自动采纳既有成交并补挂止损；`nakedMs` 0–1 ms；对账耗时 219–797 ms |
| C2 WS 断流 → `HALT_NEW_ENTRIES` | 10（另含 1 次真实 60s 长跑） | ✅ 10/10 + 60s 长跑 | 断流被检出；断流窗口内 `ai_decisions = 0` 且下单 0；恢复推送后「连续 2 个健康周期」才解除 |
| C3 429 / 502 / ETIMEDOUT 注入 | 10 | ✅ 10/10 | 同一 `clientOrderId` 只出现一次；`http502-after`（已成交但响应丢失）走「查单采纳」→ `EXIT_PROTECTED`；其余干净失败为 `CANCELED` |
| C4 部分成交 + 止损保护防反手 | 10 | ✅ 10/10 | 计划 0.043 / 实际成交 0.015 → 止损数量 **0.015**（不是计划量）；触发止损后持仓归零、反手 0、`reduceOnly` 被拒 0 |

### 5.1 强制指标（日志原文）

```text
========== CHAOS SUMMARY ==========
duplicateOrders=0
nakedViolations(>5000ms)=0
reconcileWithin10s=10/10 (100.0%)
reversals=0
===================================
```

`C2-full`（真实 60s 阈值不打折）：
```text
[C2-full] OK 默认 60s 阈值生效，检测耗时 60s
```

---

## 6. 真实 DeepSeek API 联调实录

- 通道：按你的指示使用 **OpenCode Go 网关**的 DeepSeek（`https://opencode.ai/zen/go/v1`，`deepseek-v4.1-flash`，OpenAI 兼容，需 `x-opencode-session` 头）。
  密钥通过本机既有凭据写入 `work/trade-engine/.env`（`.env` 已被 gitignore，未入库、未出现在任何日志里）。
- 调用参数：`temperature=0.1`、`response_format={"type":"json_object"}`、`AbortSignal.timeout(15000)`、不重试。
- 数据来源：**Binance Futures Testnet 真实行情**（ETHUSDT / SOLUSDT 1h，800 根窗口）。

### 6.1 46 条真实决策（`docs/stage1/sqlite-export.json`）

| `final_gate_status` | 条数 | 说明 |
| --- | --- | --- |
| `VETOED_BY_AI` | 24 | 模型主动否决（confidence 0.15–0.45），理由集中在 `EXTENDED_ENTRY` / `HIGH_CONFIRM_LAG` / `LOW_RR` |
| `AI_FALLBACK_HOLD` | 19 | 调用失败或输出非法 → 强制 HOLD（分类见下） |
| `REJECTED_BY_RISK` | 3 | **模型批准（LONG/0.63）但被执行层拦下**：`SKIPPED_CHASE_LIMIT` |
| `EXECUTED` | **0** | 见 §6.3 |

模型延迟：min 5783 ms / avg 9157 ms / **max 15008 ms（触发 15 s 硬超时兜底）**。

`AI_FALLBACK_HOLD` 分类（19 条）：

| 原因 | 条数 | 性质 |
| --- | --- | --- |
| `UNEXPECTED_FIELD`（模型多输出 `sizeMultiplierNote` / `riskFlags_note` / `reasoning_note` 等字段） | 8 | 契约 §3.3 要求「幻觉字段 → HOLD」，属预期行为 |
| `TRUNCATED`（`finish_reason=length`，800 tokens 被 reasoning 烧光） | 5 | 已修复：推理模型预算抬到 1600（§9 偏差 2），修复后 0 次截断 |
| `NETWORK`（`fetch failed` / `terminated`） | 3 | 上游网关抖动 → 兜底 HOLD |
| `TIMEOUT`（15008 ms） | 1 | 15 s 硬超时生效的直接证据 |
| `SCHEMA_MISMATCH` | 2 | `confidence` 越界等 |

### 6.2 一条完整的「AI 批准但硬风控拦下」记录（原文）

```json
{ "id": 19, "symbol": "ETHUSDT", "bar": "2026-11-29 02:00:00",
  "plan_direction": "LONG", "ai_action": "LONG", "ai_confidence": 0.63,
  "final_gate_status": "REJECTED_BY_RISK",
  "reject_reason": "SKIPPED_CHASE_LIMIT: 盘口偏离 8.357125 > 预算 1.803571（min(0.25·ATR14, 0.25·|E−SL|)）" }
```
说明三层咬合是真的：**AI 愿意执行 → 偏离门按契约拦下 → 记 HOLD 留痕（反事实结算的分母）**。

### 6.3 为什么 `EXECUTED = 0`（重要，请裁决）

46 条样本里，工作台在收线那一刻的候选计划几乎都不是「价格已在入场区内」的可执行状态：

- 24 条：模型自己就给 `HOLD`（`EXTENDED_ENTRY`：盘口已偏离计划入场区 2.5%–7%）；
- 3 条：模型给了 0.63 的 LONG，但偏离门算出 6.8–12.3（预算仅 1.8）→ 拦下；
- 其余为兜底 HOLD。

这**不是代码缺陷**，是 Phase 0 结论的延续：该结构信号在「收线 + 5s 市价入场」这个口径下，绝大多数 K 线不满足入场几何条件。
本阶段已把「无计划 → 不调 API」「偏离过大 → SKIPPED_CHASE_LIMIT」两条前置闸门跑通并留痕。
若验收要求必须产出成交样本，见 §7.3 的 drill 通道（显式标注 `DRILL_MODE`，不计入模型统计）。

---

## 7. Binance Futures Testnet 联调（BLOCKED）

### 7.1 已完成（无需密钥的公共端点，真实网络）

`docs/gates/preflight-real-testnet.log`：

```text
[PASS] 配置加载: mode=PAPER base=https://testnet.binancefuture.com leverage=1× ISOLATED ONE_WAY
[PASS] 交易所连通: https://testnet.binancefuture.com
[PASS] 时钟偏差: 1443ms（阈值 5000ms）         ← 实测 Testnet 服务器时间比本机快 1.44s
[PASS] 合约规则 ETHUSDT: tick=0.01 step=0.001 minQty=0.001 minNotional=20 status=TRADING
[PASS] 合约规则 SOLUSDT: tick=0.01 step=0.01 minQty=0.01 minNotional=5 status=TRADING
[PASS] 200U 算仓 ETHUSDT: qty=0.102 notional=168.48 risk=1.95 受限于 NOTIONAL
[PASS] 200U 算仓 SOLUSDT: qty=2.37  notional=169.57 risk=1.97 受限于 NOTIONAL
```
（Testnet 实时价 ETHUSDT≈1651.81、SOLUSDT≈71.55；`exchangeInfo` 真实过滤器已动态拉取，无硬编码。）

### 7.2 阻塞点

```text
[FAIL] 账户余额: 鉴权失败 401: API-key format invalid.
[FAIL] 杠杆/保证金: 鉴权失败 401: API-key format invalid.
[FAIL] 持仓模式: 鉴权失败 401: API-key format invalid.
[WARN] API 提现权限: 当前环境不可用 /sapi/v1/account/apiRestrictions
```

原因：`work/trade-engine/.env` 中 `BINANCE_API_KEY` / `BINANCE_API_SECRET` **仍为空**（Stage 1 开始时向你请求过，
你选择「我去生成后填进 .env」，目前尚未填）。因此「真实下单 + 拉回 STOP_MARKET 回执」这一项**无法执行**，
我也没有用任何方式伪造这份证据。

### 7.3 补齐密钥后的 3 条命令（预期产出实单证据）

```powershell
cd F:\codex_project\deepdeek工作区\trend-workbench\work\trade-engine

# 1) 预检（应得到 PASS=13 WARN=1 FAIL=0）
node --experimental-strip-types scripts/preflight-check.ts

# 2) 链路演练：最小名义价值下单 + 服务器端保护单（决策行显式标注 LINKUP_DRILL / DRILL_MODE）
node --experimental-strip-types scripts/testnet-linkup.ts --drill

# 3) 打印 Testnet 真实回执（STOP_MARKET + MARK_PRICE + reduceOnly）
node --experimental-strip-types scripts/testnet-linkup.ts --receipts --intent-id 1
```

- 回执 JSON 自动落到 `logs/linkup/drill-<时间戳>.json`；
- `--drill` 的行在 `ai_decisions` 里 `model_id='linkup-drill'`、`reject_reason='DRILL_MODE…'`，**不会被误计入模型统计**；
- 若要把「真实模型决策 → 真实下单」跑通，用 `--decide --mode live` 得到 `EXECUTED` 决策后
  `--execute --decision-id <id>`（该命令会先校验 `final_gate_status='EXECUTED'`，否则拒单）。

---

## 8. `scripts/preflight-check.ts` 实跑与自证

### 8.1 自证：4 个注入场景，证明「真能检测」而不是永远 PASS

`docs/gates/preflight-selftest-summary.json`：

| 场景 | 注入 | 期望 | 结果 |
| --- | --- | --- | --- |
| A-clean | 干净环境 | 无 `[FAIL]` | ✅ exit=2（仅 1 条 WARN：提现权限在无 `/sapi` 时不可用） |
| B-clock-skew | 服务器时间 +8s | `[FAIL] 时钟偏差` | ✅ 检出 |
| C-leverage-5x | 杠杆 5× + 全仓 | `[WARN] 杠杆/保证金` | ✅ 检出 |
| D-withdrawal-allowed | `/sapi` 返回允许提现 | `[FAIL] API 提现权限` | ✅ 检出 |

4 个场景的完整输出：`docs/gates/preflight-selftest-*.log`。

### 8.2 真实 Testnet 实跑

见 §7.1 / §7.2（`docs/gates/preflight-real-testnet.log`）：缺密钥的 3 项被准确判成 `[FAIL]`，没有静默通过。

---

## 9. 与契约的偏差、新增与未完成项（请你裁决）

| # | 项 | 现状 | 理由 / 影响 |
| --- | --- | --- | --- |
| 1 | DeepSeek 通道 | 用 **OpenCode Go 网关**的 `deepseek-v4.1-flash`，而非 `api.deepseek.com` 的 `deepseek-chat` | 按你 2026-11-29 的指示「使用 opencode go 中的 deepseek」。客户端是标准 OpenAI 兼容实现，换回官方端点只需改 `.env` 两行 |
| 2 | `max_tokens` | 普通 chat 保持契约的 **800**；推理模型抬到 **1600** | 800 被 reasoning 烧光，实测 5/46 次 `finish_reason=length`；抬到 1600 后 0 次截断。新增 `DEEPSEEK_MAX_TOKENS` 可配 |
| 3 | 候选计划优先级 | `triggered` 优先于 `untriggered` | MVP 是「收线后市价入场」：只有价格已进入计划入场区的计划才可执行；未触发计划作为次选，让偏离门给出明确 `SKIPPED_CHASE_LIMIT` 记录 |
| 4 | `final_gate_status` 无 CHECK | 契约 DDL 只有行尾注释，未加 CHECK；我保持 DDL 原样，用 `src/db/ledger.ts` 的联合类型 + 运行时白名单兜底 | 不改契约 DDL，同时保证脏状态不入库（有单测钉住这个事实） |
| 5 | 盈亏记账 | `realized_pnl_usd` = 毛利 − **Taker 5 bps/边估算**；`realized_funding_usd = 0` | 未做 `/fapi/v1/userTrades` 逐笔手续费回填；MVP 阶段够用，Stage 3 归因前建议补 |
| 6 | 反事实结算 | 已实现 + 单测覆盖，但**未实测** | 需要「24 小时前产生的真实决策」；本阶段样本最老不足 24h。命令：`node --experimental-strip-types -e "…CounterfactualSettler…runOnce()"`（或等守护进程每小时自动跑） |
| 7 | Testnet 实单 | **未完成**（缺密钥） | 见 §7.2；补齐密钥后 3 条命令即可 |
| 8 | 运行期测试钩子 | `TRADE_ENGINE_SCAN_ON_START_MS` / `TRADE_ENGINE_RECONCILE_MS` / `TRADE_ENGINE_WS_STALL_MS` / `BINANCE_HTTP_TIMEOUT_MS` / `DEEPSEEK_MAX_TOKENS` | 仅混沌测试与运维使用；生产不设置时行为完全是「收线 + 5s / 60s 巡检 / 15s 超时」 |

---

## 10. 复现步骤（从零到全绿）

```powershell
cd F:\codex_project\deepdeek工作区\trend-workbench\work\trade-engine
npm install                     # ccxt + zod + dotenv（隔离安装）

npx tsc --noEmit                # 引擎类型检查
npm run test:unit               # 114 个单元测试
npm run test:chaos              # 4 类混沌测试（各 10 次，约 6 分钟）

# 三道既有门禁（在仓库根目录）
npm test --prefix work/chan-market
npm run typecheck --prefix work/chan-market
node --experimental-strip-types --test work/chan-market/tests/official-header.test.ts
```

---

## 11. 证据包内容与校验

```text
stage1-evidence-2026-11-29.zip   （99 个文件，约 0.61 MB）
├── STAGE1-DELIVERABLES.md                 ← 本文件
├── CHECKSUMS.txt                          ← 包内每个文件的 SHA-256
├── package.json / tsconfig.json / .env.example
├── config/ai-live.json                    ← 200U 风控常量
├── src/**.ts (17)                         ← 引擎源码
├── scripts/**.ts (8)                      ← kill-switch / preflight / preflight-selftest /
│                                            export-training-dataset / export-sqlite-evidence /
│                                            testnet-linkup / bench-analysis / calibrate-mock-fixture
├── tests/**.ts (15)                       ← 单元 + 混沌 + 测试夹具
├── docs/stage1/
│   ├── sqlite-export.json                 ← 5 张表整表导出（含 46 条真实决策原文）
│   ├── training-dataset.jsonl             ← 训练集（46 条样本，含完整快照）
│   ├── summary.json                       ← 决策分布 / 延迟 / 兜底分类
│   ├── stage1-git-diff.patch              ← 本阶段 diff（49 文件 / +13039 行，不含证据与 Phase 0 产物）
│   └── logs/                              ← 三道既有门禁 + 单元 + 混沌 + 类型检查 + git 证明原始日志
└── docs/gates/                            ← preflight 自证 4 场景 / 真实 Testnet 实跑 / linkup 联调日志
```

包内不含：`.env`（密钥）、`data/`、`logs/`（运行时）、`node_modules/`、Phase 0 产物（在 Phase 0 独立证据包里）。
ZIP 的 SHA-256 见交付消息（同时写入 `work/trade-engine/stage1-evidence-2026-11-29.zip.sha256`）。

