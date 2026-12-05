# 宽池 PORT_B 阶段 1 验机执行手册与验收报告

> **日期**：2026-12-04  
> **契约依据**：[旗舰双腿PORT_B实盘替换与执行层L1架构改造送审方案.md](./旗舰双腿PORT_B实盘替换与执行层L1架构改造送审方案.md) 第三节「阶段 1」  
> **前置报告**：[宽池PORT_B阶段0编码与离线验收报告.md](./宽池PORT_B阶段0编码与离线验收报告.md)  
> **结论**：阶段 1 的**工程件与验收工具已全部落地并通过离线测试**；实网参数矩阵与 72h 测试网/PAPER 长跑需在具备密钥与网络的 VPS 上执行（本工作区无 `.env`，且 `testnet.binancefuture.com` 连接超时）。

---

## 一、阶段 1 验收定义（契约原文）

1. 验证 `/fapi/v1/algoOrder` 真实参数（`closePosition=true` 与 `quantity+reduceOnly` 两套互斥协议）；
2. **0 裸仓 > 5s**；
3. **0 未处理 `-4120 / -2019`**；
4. **+4min 错峰 + GTX 追单实测滑点中位数 ≤ 12 bps**。

---

## 二、本轮交付的工程件

### 2.1 宽池感知的 `preflight`

`scripts/preflight-check.ts` 新增 `strategy=wide_portfolio_b` 分支：

- 宽池配置硬约束复核（`leverage=1`、`maxNotionalPct ≤ 0.95`、`equity/slot ≥ 45U`、`topN`、`stopProtocol`）；
- 全市场 `/fapi/v1/exchangeInfo` 合约池数量与可用 USDT 永续数量必须 `≥ topN`；
- `/fapi/v1/ticker/24hr` 可读且非空；
- `/fapi/v1/openAlgoOrders` 可读（禁止把 404 静默吞成空列表）；
- **Cutover fail-closed 门禁**：宽池冷启动时交易所若有任何残仓/挂单/Algo 单直接 FAIL；已有宽池活跃仓位时改为逐仓 1× 与本地账本一致性检查；
- 旧 16 币分支行为不变。

### 2.2 四项指标聚合器

新增 `src/acceptance/wide-stage1-metrics.ts`，只读账本输出：

| 指标 | 数据来源 | 判定 |
| --- | --- | --- |
| 裸仓 > 5s | `reconcile_reports.summary_json.nakedRecoveries[].nakedMs` | `nakedViolations = 0` |
| 未处理 -4120/-2019 | `engine_events(kind=WIDE_STOP_SYNC_FAILED)` × 当前持仓保护状态 | `unhandled = 0` |
| 滑点中位数 | `position_events.slippage_bps`（绝对值） | 样本 ≥30 且中位数 ≤12bps |
| 调仓样本 | `rebalance_batches` | 至少 1 个 `DONE` 批次 |
| 持仓保护 | `portfolio_positions` | `OPEN/CLOSING` 仓位必须 `stop_state=ACTIVE` |

输出同时包含 P90/最大滑点、按错误码分布、最小完整率、最近失败明细，并给出 `PASS/FAIL + failures/warnings`。

### 2.3 测试网 algo 参数矩阵探针

新增 `src/acceptance/wide-algo-probe.ts` 与 CLI：

```sh
npm run stage1:wide -- --algo-drill --symbol ETHUSDT --yes
```

流程：检查无残仓 → 逐仓 1× → 最小市价开仓 → 挂 `closePosition=true` 止损 → 查询 → 撤销 → 挂显式 `quantity+reduceOnly` 止损 → 查询 → 撤销 → 市价 reduceOnly 平仓 → 断言残仓为 0。任一步返回 `-4120 / -2019` 等错误码都会记录在结果 JSON 中；`finally` 强制清仓。

安全闸门：生产域名直接拒绝、非 `PAPER` 直接拒绝、必须显式 `--yes`。

### 2.4 验收所需的留痕补强

- `net-rebalancer` 在灾难止损挂单失败时写入 `engine_events(kind=WIDE_STOP_SYNC_FAILED)`，含 `symbol/direction/code/stopProtocol/message`；
- 宽池 Reconciler 发现裸仓时计算无保护时长（以仓位 `updated_at_ms` 为保守起点），写入 `nakedRecoveries`，超 `nakedPositionMaxMs` 额外 CRITICAL 告警；
- 因此四项指标都能从 SQLite 复核，不再依赖日志抓取。

### 2.5 命令入口

```sh
npm run stage1:wide -- --metrics --hours 72          # 本地账本四项指标
npm run stage1:wide -- --metrics --hours 72 --json   # 机器可读
npm run stage1:wide -- --universe --top 120          # 动态候选池规模（只读）
npm run stage1:wide -- --algo-drill --symbol ETHUSDT --yes  # 测试网参数矩阵探针
```

---

## 三、本机离线验收结果

| 项目 | 结果 |
| --- | --- |
| `work/trade-engine` `tsc --noEmit` | **PASS** |
| `work/trade-engine` `npm run test:unit` | **PASS 351/351** |
| 阶段 1 指标聚合器（健康/超线/旧库 fail-closed） | **PASS 3/3** |
| algo 参数矩阵探针（正常双协议 / `-4120` 失败分支 / 清仓） | **PASS 2/2** |
| 宽池 Reconciler 裸仓计时写入 `nakedRecoveries` | **PASS** |
| **离线等效 72h PAPER 长跑**（34 币 × 18 根 4h，逐根调仓 + 对账） | **PASS**：6/6 DONE 批次、30 笔执行、17 个持仓、滑点中位数 **1.00bps**、裸仓违规 **0**、未处理止损失败 **0**、缺保护持仓 **0** |
| CLI `--metrics` 空账本冒烟 | 正确输出 `no_done_rebalance_batches` 并退出 1 |
| `work/chan-market` 测试 | **PASS 562/562**（阶段 0 已验证，本轮未改前端） |

**本机无法执行的部分（环境阻塞，不是代码问题）**：

- 工作区无 `work/trade-engine/.env`（按安全红线不读取、不复制）；
- `curl https://testnet.binancefuture.com/fapi/v1/time` 10s 超时，当前主机无法直连测试网。

---

## 三点五、实网执行结果（2026-12-04，VPS → Binance 期货测试网）

> 部署位置：`/home/ubuntu/tw-stage1`（与 `/opt/trend-workbench` 的 LIVE 引擎完全隔离）；API 端口 `18661`；数据库 `data/stage1.sqlite`；全程 `PAPER`。

### A. 启动前自检

`preflight --skip-ai`：**PASS=13 / WARN=1 / FAIL=1**。唯一 FAIL 是测试网 `/sapi/v1/account/apiRestrictions` 返回 `null`（测试网不提供提现权限查询）；已在代码中把 PAPER 下的 null 降级为 WARN。核心项全部 PASS：

- 宽池配置：`1× / ISOLATED / ONE_WAY / slots=24 / equity-slot=83.33U / topN=120`
- 全市场 744 个合约，可用 USDT 永续 528 个
- `/fapi/v1/ticker/24hr` 633 条
- `/fapi/v1/openAlgoOrders` 可读（0 条）
- Cutover 门禁：交易所无残留仓位/挂单

### B. `/fapi/v1/algoOrder` 真实参数矩阵

`stage1:wide --algo-drill --symbol ETHUSDT --yes` → **PASS**：

| 步骤 | 结果 |
| --- | --- |
| 市价开仓 | PASS（qty=0.015） |
| `closePosition=true` 止损 | PASS（algoId=1000000313266984，status=NEW） |
| 查询 / 撤销 | PASS |
| `quantity+reduceOnly` 止损 | PASS（algoId=1000000313266990，status=NEW） |
| 查询 / 撤销 | PASS |
| 残仓归零 | PASS（0） |

结论：期货测试网同时接受两套互斥协议；当前配置 `stopProtocol=EXPLICIT_QTY` 可用。

### C. 真实行情冷启动调仓

启动扫描（`TRADE_ENGINE_SCAN_ON_START_MS=8000`）触发 4h 收线调仓：

```
[wide-runner] batch=wb_1796313600 phase=DONE volScale=1.000 planned=15 executed=7 skipMin=0 skipSpread=8 avgSlip=-1.1bps
[reconcile] periodic clean=true
```

指标器首轮结果：**7 个真实持仓、全部 `stop_state=ACTIVE`；裸仓违规 0；止损失败 0；滑点中位数 0.00bps（7 样本，最大 6.45bps）；批次 DONE、完整率 100%；结论 PASS**。

### D. 72h 长跑（已启动，自动验收）

- 服务：`tw-stage1-wide.service`（systemd，`User=ubuntu`，`Restart=on-failure`）
- **2026-12-04 10:51 JST 用新库重新起跑**（部署阶段 2 放行前批次 A + 真实手续费/资金费；账户已清空，冷启动建仓 16 个，60s 周期后仍为 16 个 OPEN、`EMERGENCY_FLATTEN=0`）
- 配置：`config/ai-live-wide-portb-2000-stage1-coldstart.json`（`configVersion=v1-wide-portb-2000-stage1`，权益 `5000U EXCHANGE`，**LegA=4h 压力节奏、LegB=12h**，用于在 72h 内积累足够执行样本；正式模板仍为 12h/48h）
- 数据库：`/home/ubuntu/tw-stage1/data/stage1.sqlite`
- 日志：`journalctl -u tw-stage1-wide`
- 自动验收：
  - `+6h`（2026-12-04 16:54 JST）：`data/stage1-snapshot-6h.json`
  - `+24h`（2026-12-05 10:54 JST / 北京时间 09:54，2026-12-04 用户拍板新增 24h 快速放行检查点）：`data/stage1-report-24h.json`（`--metrics --hours 24 --json`），配合本机 `12-05 10:00` 自动巡检；5 项硬指标全绿即可拍板进入阶段 2，任一项未达标自动续跑至 48h/72h
  - `+72h`（2026-12-07 10:54 JST，保留兜底）：`data/stage1-report-72h.json`（`--metrics --hours 72 --json`）
- 启动后重启验证：7 个持仓全部恢复、启动对账 `clean=true`、权益基线一致（initial=4999.98 / wallet=4999.48）。

### E. 实网踩到的三个问题与修复

1. **测试网密钥 ≠ 现货测试网密钥**：`testnet.binance.vision` 可用的密钥在 `testnet.binancefuture.com` 返回 `-2015`；必须使用 Futures Testnet 的密钥。
2. **测试网权重头异常**：`X-MBX-USED-WEIGHT-1M` 实测返回 3411，超过本地 2100 硬限流导致启动被拦截。已在 `index.ts` 仅对 `testnet.binancefuture.com` 放宽本地预算到 soft=5000/hard=6000，生产仍用 2100。
3. **权益基线错配**：测试网账户 5000U，而 `$2,000` 模板 `equitySource=CONFIG` 导致初始权益 2000、峰值 5000，启动即误触 22% 熔断。阶段 1 配置改为 `accountEquityUsd=5000 + equitySource=EXCHANGE`，生产模板不动。

### F. 账本精度补强（2026-12-04 重启后生效）

1. **真实手续费**：`net-rebalancer` 在每腿成交后调用 `/fapi/v1/userTrades`，按本腿提交的 `clientOrderId` 精确汇总 `commission`（USDT 计 1，BNB 等按 `XUSDT` 标记价折算）；查询失败才退回单边费率估算。`position_events.fee_usd` 不再恒为预估值。
2. **资金费回填**：新增 `WideFundingSynchronizer`，每根 4h K 线及启动时调用 `/fapi/v1/income(FUNDING_FEE)`，按 `tranId` 去重写入 `position_events`（`event_type=FUNDING`），带符号计入 `net = pnl - fee + funding`；已平仓仓位不再回填。
3. **测试**：新增资金费去重/符号/已平仓用例，手续费“实网 commission 覆盖估算 / 不可用回退估算”用例；`test:unit` 由 347 增至 **351/351 PASS**。

### G. 阶段 2 放行前批次 A 与 V-4 事故

- 批次 A（11 条 P0 + 3 条 P1 + P1-H 68 步 Parity）已合入；主线独立验证 `tsc` PASS、串行 `test:unit` **401/401**、`test:chaos` **6/6**。
- 首次部署后 **V-4 全账户补扫** 把 17 个正常 OPEN 仓位误判为「未接管」并全部市价平仓（仅测试网）。已修：补扫只在急停窗口/有待办任务时执行，并排除 `portfolio_positions` 中 `OPEN/CLOSING` 的 `symbol+direction`。
- 修复后在**新库**冷启动实测：16 个 OPEN、60s 周期后仍 16 个、`EMERGENCY_FLATTEN=0`、急停任务 0。
- 提交：`fix/wide-stage2-p0` `f4de892`（不包含 VPS 密钥与 268MB 原始行情面板）。

> 正在运行的 72h 压力验机与正式 12h/48h 配置共用同一套执行/风控/对账代码；4h 节奏只用于在 72h 内提高换手样本量。

---

## 四、VPS 上的阶段 1 执行步骤

> 以下命令在 `work/trade-engine/` 下执行，配置使用 `config/ai-live-wide-portb-2000.json`（或单腿配置）。全程 `PAPER`，禁止设置 `CONFIRM_LIVE_TRADING`。

### 4.1 启动前自检

```sh
TRADE_ENGINE_CONFIG=config/ai-live-wide-portb-2000.json npm run preflight -- --skip-ai
```

期望：宽池配置、合约池 ≥120、24h 行情、条件单端点、Cutover 门禁全部 `PASS`；若交易所仍有旧 16 币残仓/挂单，Cutover 必须 `FAIL`，先人工结清再启动。

### 4.2 参数矩阵探针（只做一次，测试网真实下单）

```sh
TRADE_ENGINE_CONFIG=config/ai-live-wide-portb-2000.json \
  npm run stage1:wide -- --algo-drill --symbol ETHUSDT --yes
```

期望：`closePosition=true` 与 `quantity+reduceOnly` 均 `PASS`，残仓归零；若某协议返回 `-4120`，保留完整 JSON 并按结果把 `widePortfolio.stopProtocol` 切到可用协议。

### 4.3 启动 72h PAPER 验机

```sh
TRADE_ENGINE_CONFIG=config/ai-live-wide-portb-2000.json \
TRADE_ENGINE_MODE=PAPER \
npm start
```

保持运行 ≥72h（4h 收线 × 18 根；LegA 每 12h、LegB 每 48h 调仓）。期间不要修改 `src/`，避免守护进程加载半截文件。

### 4.4 72h 后验收

```sh
TRADE_ENGINE_CONFIG=config/ai-live-wide-portb-2000.json \
  npm run stage1:wide -- --metrics --hours 72
```

判定：

| 指标 | 通过线 |
| --- | --- |
| 裸仓 >5s | `violations = 0` |
| 未处理止损失败 | `unhandled = 0`（按错误码核对 `-4120/-2019`） |
| 滑点 | `samples ≥ 30` 且 `median ≤ 12bps` |
| 调仓 | `done ≥ 1`，`minFreshness ≥ 95%` |
| 持仓保护 | `missingActiveStop = 0` |

退出码：`0` 全通过；`1` 有 FAIL；`2` 仅 WARN（例如滑点样本不足）。

---

## 五、当前状态与下一步

| 阶段 1 验收项 | 状态 |
| --- | --- |
| 工程件（preflight / 指标 / 探针 / 留痕） | ✅ 已完成并通过离线测试 |
| 72h 等效 PAPER 机械长跑（仿真盘口） | ✅ 18 根 4h 连续调仓 + 对账，四项指标 PASS |
| 测试网 `algoOrder` 真实参数矩阵 | ✅ **实网 PASS**（closePosition + quantity/reduceOnly 双协议，2026-12-04） |
| 实网冷启动首轮（真实行情 + 测试网成交） | ✅ 7 仓全部有保护、0 裸仓、0 止损失败、滑点中位 0bps、批次 DONE |
| 真实手续费（userTrades）与资金费回填（income FUNDING_FEE） | ✅ 已实现并通过 351/351 单测，长跑重启后生效 |
| 实网 72h PAPER 长跑 | 🟡 **运行中**：`tw-stage1-wide.service` 自 2026-12-04 10:51 JST 用新库重新起跑（批次 A 修复版）；+6h 快照 16:54 JST、+72h 自动验收 2026-12-07 10:54 JST |
| 实盘切换（阶段 2） | ⛔ 未启动，仍需人工结清旧仓 + 双重确认 |

> 阶段 1 的代码、参数矩阵、真实冷启动与验收工具已闭合；72h 长跑正在 VPS 测试网上持续执行，结果会在 `/home/ubuntu/tw-stage1/data/stage1-report-72h.json` 自动落盘。在该文件产出并通过判定前，不应进入阶段 2。