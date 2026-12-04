# 宽池 PORT_B 阶段 0 编码与离线验收报告

> **日期**：2026-12-03  
> **契约依据**：[旗舰双腿PORT_B实盘替换与执行层L1架构改造送审方案.md](./旗舰双腿PORT_B实盘替换与执行层L1架构改造送审方案.md)（V2 三方红队终审定案版）  
> **实证依据**：[全市场359币动态大池与宽分散策略实证及红队终审报告.md](./全市场359币动态大池与宽分散策略实证及红队终审报告.md)  
> **当前模式**：`PAPER`（未触碰 VPS 实盘；旧 16 币配置仍为默认，宽池通过配置切换）

---

## 一、本轮解决的问题

现网 16 币静态策略的三大痛点在实证报告中已量化：**标的仅 16 个、日均约 0.5 笔成交、Top-10 利润占比超过 100%**。本轮把通过 4 年全市场（含 134 个退市币、122 万条真实资金费率）验证的宽池目标权重策略落到 `work/trade-engine/`：

- 动态 Top 120（可配）活跃币池，4 年实际交易 310 个不同币种；
- `$2,000` 紧凑双腿配置日均约 6.73 单，单腿 20 槽配置约 3.44 单/天；
- 以「小仓位宽分散 + 25% 灾难止损 + 22% 组合级熔断」替代「少数大仓位 + 紧硬止损」。

---

## 二、交付清单

### 2.1 数据层（v10 → v11）

`src/db/migrations.ts` 新增 6 张宽池账本表并纳入 `CORE_TABLES`：

| 表 | 用途 |
| --- | --- |
| `portfolio_positions` | 聚合仓位（`portfolio_id + symbol + direction`），含 active/superseded 止损单状态 |
| `position_events` | 每次 OPEN/ADD/TRIM/CLOSE/CAT_STOP/EMERGENCY_FLATTEN/FUNDING 的成交量、价、盈亏、手续费、资金费 |
| `rebalance_batches` | 批次相位、完整率、计划/执行单数、均滑点、中止原因 |
| `execution_orders` | 批次与交易所 `clientOrderId` 映射，断电幂等续跑 |
| `emergency_flatten_jobs` | 22% 熔断/人工急停的逐币重试队列（`risk_generation` 唯一约束） |
| `portfolio_vol_state` | 最近 120 根 4h MTM 收益率，重启续算 `rv_20d` |

旧 `trade_intents` 只读保留；`risk_runtime_state.risk_generation` 用于同步抢占在途批次。

### 2.2 策略与执行层

| 模块 | 内容 |
| --- | --- |
| `src/config.ts` | 新增 `strategy: 'wide_portfolio_b'` 与 `widePortfolio` Schema；宽池硬锁 `leverage=1`、`maxNotionalPct≤0.95`、槽位 1~36、权益/槽位 ≥ $45；旧策略仍限 ≤6 槽、symbols ≥1 |
| `src/scanner/wide-universe.ts` | 全市场 `exchangeInfo + ticker/24hr` 选池；`topN`（默认 120）按 24h 成交额排序；冷启动 380 根、增量 `limit=3`；完整率 ≥95% 且在途币 100% 齐全才调仓；退市 <7 天强制归零 |
| `src/strategy/wide-portfolio-b.ts` | `TSTAT + EMA_CROSS + DONCH_POS` 三公式集成 + `XS_MOM30`；单窗 `rv_20d` Vol-Target；28% 漂移死区 |
| `src/execution/net-rebalancer.ts` | 严格三阶段 CLOSING→TRIMMING→OPENING；+4min 错峰 +0~30s 抖动；15s Post-Only(GTX) 追单→市价兜底；点差 >30bps 跳过新开；25% 灾难止损单活状态机（`SUPERSEDED_PENDING_CANCEL`） |
| `src/execution/wide-emergency.ts` | 22% 熔断先同步 `global_killed + risk_generation`，逐币市价 reduceOnly 平仓确认归零后才撤保护单，失败下轮重试 |
| `src/execution/wide-runner.ts` | 4h 主流程编排、三道红线、调仓周期判定、双腿权重快照持久化与重启续跑 |
| `src/execution/reconciler.ts` | 宽池对账豁免活跃仓位/在途单/止损组；Cutover `fail-closed` 拦截交易所残留仓位或挂单 |
| `src/risk/guard.ts` | `evaluateWidePortfolioRisk`：无 12%/15% 砍仓死锁；保留 5% 当日禁开、连续 2 批均滑点 >22bps 停开、22% 终极熔断；`assertBaseline` 汇总 `legacy + position_events` |
| `src/brokers/binance-futures.ts` | 全市场过滤器/24h 行情；`algoOrder` 联合类型（`closePosition` 与 `quantity+reduceOnly` 互斥）；端点权重表（`/ticker/24hr=40` 等）；原子配额预留；openOrders 与 algoOrders 并行双发 |
| `src/api/{types,state,control}.ts` | 输出 `widePortfolio` 聚合视图；宽池急停走持久化全平队列 |
| `work/chan-market/lib/*` | 策略名/止损驱动中英文展示；`EngineSnapshot.widePortfolio` 类型 |

### 2.3 配置模板

- `config/ai-live-wide-portb-2000.json`：原生紧凑双腿，`legA 0.65 / legB 0.35`、`15 + 5×2` 槽、12h/48h 调仓、`maxGross 0.95`；
- `config/ai-live-wide-tsmom-20s-24h.json`：Carbon 极简 20 槽单腿，24h 调仓、`maxGross 0.90`。

两份模板均为 `PAPER`，切换策略只需替换配置文件，无需改代码。

---

## 三、本轮收尾修复

1. **修复宽池混沌测试的迁移用例**：`MigrationReport` 实际字段为 `version/applied`（非 `from/to`）；`ai_decisions` 插入补齐 `decision_hash`、移除不存在的 `schema_version`，`ai_action` 改为合法枚举 `LONG`。
2. **`widePortfolio.topN` 接线**：此前扫描器默认取 220，配置里的 `topN=120` 从未生效；现改为 `poolSize ?? config.topN`，实盘池大小与实证口径一致。
3. **补记手续费**：宽池成交此前只写毛利，`position_events.fee_usd` 恒为 0，导致 CONFIG 权益源下权益被轻微高估；现按 `estimatedRoundTripCostPct / 2` 单边费率写入，净已实现盈亏 = 毛利 − 手续费 + 资金费。
4. **测试入口**：`test:unit` 纳入全部 9 组宽池专测（config/migrations/parity/broker-protocol/universe/net-rebalancer/reconciler-cutover/risk-emergency/chaos-e2e）。
5. **修复 22% 熔断的抢占窗口**：此前周期熔断检测与调仓共用同一把 `operationLock`，而调仓在锁内执行 +4min 错峰延迟，熔断在最坏情况下要等批次结束才能生效。现改为：
   - 周期巡检**在锁外**先检测 22% 并同步递增 `risk_generation`（只抢占、不平仓）；
   - 真正全平在锁内串行执行；
   - 调仓的错峰延迟改为 **1 秒分片睡眠**，每片检查 `risk_generation`，熔断可在延迟窗口内立即 `ABORT`，不再发出后续订单。
   新增单测覆盖「延迟窗口内被抢占 → 0 下单」。

---

## 四、离线验收结果（阶段 0）

| 项目 | 结果 |
| --- | --- |
| `work/trade-engine` `tsc --noEmit` | **PASS** |
| `work/trade-engine` `npm run test:unit` | **PASS 341/341**（阶段 0 时点；阶段 1 追加 6 项后为 **347/347**） |
| Python ↔ TS 策略 Parity | **PASS**，30 截面黄金夹具最大误差 `legA=4.953e-11 / legB=4.989e-11 / combined=4.838e-11`，远小于 `1e-6` |
| 宽池混沌演练（30+ 币 2 轮调仓、退市归零、重启续跑、SUPERSEDED 撤单超时、22% 抢占、429 重试、v10→v11 真实结构升级、Cutover fail-closed、legacy+wide 联合核账） | **PASS 4/4** |
| 原实盘故障混沌 `npm run test:chaos`（C1 强杀重启 / C2 WS 断流 + 60s 长跑 / C3 429·502·超时 / C4 部分成交，各 10 轮） | **PASS 6/6**：重复下单 `0`、裸奔 >5s `0`、反手 `0`、重启对账 `10/10 = 100%` |
| `work/chan-market` `tsc --noEmit` | **PASS** |
| `work/chan-market` `npm test` | **PASS 562/562** |

> 说明：`chaos-fault-injection.test.ts` 会真实 spawn 守护子进程并强杀，对机器负载和源码写入时机敏感。验收请用 `npm run test:chaos` **串行单独执行**；不要在混沌运行期间修改 `src/index.ts`（子进程可能读到半截文件而启动失败，本次已实际复现并排除）。其余单测用 `npm run test:unit` 执行。

---

## 五、尚未完成 / 阶段 1 待办

1. **币安测试网实测**：`/fapi/v1/algoOrder` 的 `closePosition=true` 与 `quantity+reduceOnly` 参数矩阵、0 裸仓 >5s、`-4120/-2019` 处理、+4min 错峰与 GTX 追单真实滑点中位数 ≤12bps。
2. **preflight 宽池适配**：`scripts/preflight-check.ts` 目前按 `symbols` 列表自检，宽池 `symbols=[]` 时会“空跑通过”；需要在阶段 1 增加全市场过滤器数量、权益/槽位比、algo 协议探针。
3. **精确手续费**：当前用配置费率预估；阶段 1 应通过 `/fapi/v1/userTrades` 回填真实 `commission`。
4. **看板聚合视图渲染**：后端已输出 `widePortfolio`（批次相位、完整率、均滑点、待平任务数），前端类型与策略名已就绪，详情卡片可按 [自动交易策略与结果看板重构设计方案.md](./自动交易策略与结果看板重构设计方案.md) 另行实施。
5. **实盘切换**：仍须人工先结清旧 16 币仓位/挂单，再切换配置；`mode` 与 `CONFIRM_LIVE_TRADING` 双重确认保持不变。