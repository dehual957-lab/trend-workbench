# Phase 0 交付证据包 · 索引与验收说明

> 阶段：**Phase 0（源码静态审计 + 净成本 OOS 回测 + 防重绘实验）**
> 基准提交：`d93677c`（V2.0.0）；执行时间：2026-11-29
> 结论：**No-Go（不满足实盘正期望门禁）** —— 按契约在此熔断，**未编写任何 Phase 1 代码**。

---

## 0. 一句话结论

四个核心策略文件在「只喂前缀 + 只用已确认结构」的用法下**没有严格意义的未来函数**，撮合模型偏保守；但**净成本 OOS 回测 60 组全部未通过门禁**：OOS 样本量最大仅 90 笔（门禁 200），且在现货单边 14 bps 的真实摩擦下所有 1h/4h 组合净期望为负，摩擦盈亏平衡点约在单边 9.4 bps（BTC 1h 市价入场），显著低于现货门禁要求。

---

## 1. 交付物清单（按契约 §四 Phase 0 第 1 行）

| # | 契约要求 | 本包文件 | 说明 |
| --- | --- | --- | --- |
| 1 | `phase0-source-audit.md`（含源码行号） | `docs/phase0-source-audit.md`（56.7 KB / 599 行） | 逐文件审计 5 个源文件，证据表逐行给出行号；含 Phase 1 复用接口清单与 16 条缺陷建议 |
| 2 | `phase0-cost-grid.json` & `.md` | `reports/phase0-cost-grid.json`（105 KB）<br>`reports/phase0-cost-grid.md`（11.7 KB） | 3 标的 × 2 周期 × 4 档摩擦 × 2 入场模式 = 48 组，另加 12 组合约场景（8 bps + 真实 funding），共 60 组 |
| 3 | `phase0-repainting.json` | `reports/phase0-repainting.json` | BTC/USDT 1h 连续 720 根，t=500..719 逐根截断回放；含方向漂移率、事后消失率、入场/止损点位偏移分布 |
| 4 | `git diff work/chan-market/` | `docs/phase0-git-diff.patch`（70 KB） | 含 1 个修改文件 + 4 个新增文件全量 diff |

附加证据（非契约强制，便于复核）：

| 文件 | 用途 |
| --- | --- |
| `docs/gates/gate1-unit-tests.log` | 527 项测试原始输出（**527 pass / 0 fail**） |
| `docs/gates/gate2-typecheck.log` | `tsc --noEmit` 原始输出（**通过**） |
| `docs/gates/gate3-official-header.log` | 官方署名门禁（**2 pass / 0 fail**） |
| `runs/*.json` | 60 组成交明细原始报告（含每次运行的 IS/OOS 统计与 gate 判定） |
| `data-manifest.json` | 行情快照清单（文件、K 线数、起止时间、SHA-256） |
| `funding/*.json` | Binance U 本位永续真实 8h 资金费率历史（每标的 2190 条） |

---

## 2. 三道既有质量门禁（零退化）

| 门禁 | 命令 | 结果 |
| --- | --- | --- |
| 单元测试 | `npm test --prefix work/chan-market` | ✅ **527 / 527 通过**，0 失败（2.4 s） |
| 类型检查 | `npm run typecheck --prefix work/chan-market` | ✅ 无错误 |
| 官方署名 | `node --experimental-strip-types --test work/chan-market/tests/official-header.test.ts` | ✅ 2 / 2 通过 |

> 本次只新增文件（`lib/forecast-phase0.ts`、`scripts/audit-repainting.ts`、`scripts/phase0-fetch.ts`、`scripts/phase0-matrix.ts`）与**向后兼容地**扩展 `scripts/validate-forecast.ts`；`tests/validate-forecast-cli.test.ts` 未改一行仍通过。

---

## 3. 任务 0.1 · 源码静态审计摘要

| 组 | 文件 | 未来函数 | 乐观撮合 | 风险 |
| --- | --- | --- | --- | --- |
| A | `lib/chan.ts` | 部分：无越界读取 t+1；但尾部结构（尾根包含合并 → 末分型 → 末笔 → developing 线段 → active 中枢）会事后重绘 | 不适用 | 中 |
| B | `lib/higher-from-primary.ts` | 无：`closed===true` + 父周期时长已过 + `candleAvailableAt<=asOf` 三道闸门，未闭合高周期全部丢弃 | 无 | 低 |
| C | `lib/trade-plans.ts` & `lib/confluence.ts` | 无：全部只吃传入前缀 | 计划层无成交价，直接算 PnL 会乐观 | 低（复用面 high） |
| D | `lib/forecast-validation.ts` | 无 | 无：同 Bar 双触止损优先、不可判定即不结案、下一根开盘 + 不利滑点 + 双边费用、跳空止盈不给改善 | 低 |

**high 级缺陷（3 条，未擅自改核心引擎，需评审放行后再改）**

| ID | 位置 | 问题 | 为什么本阶段不改 |
| --- | --- | --- | --- |
| F-A1 | `chan.ts:278,284`、`market-types.ts:12` | `Center` 缺 `confirmedAt`，最后一个 active 中枢会随新线段延伸/翻转，下游无法证明「t 时刻可知」 | 属公共类型契约变更，影响前端与既有 527 测试；当前回测用「每根 bar 用自己的前缀重算」规避，未产生实际未来函数 |
| F-A2 | `chan.ts:78-84,94-99` | 尾根包含合并可能撤销已确认的末分型，进而改写末笔端点 | 同上；实测已确认且非尾部结构 0 改写（见 §4 M4） |
| F-C1 | `trade-plans.ts:47,55,82` | `TradePlan` 无成交价/费用字段，`rr1/rr2` 与 status 不可直接当收益 | Phase 1 才复用；本阶段 PnL 全部走 `forecast-validation.ts` 撮合语义 |

> 契约 §Phase 0 第 1 项要求「若发现未来函数或乐观撮合 Bug，必须在本阶段直接提 PR 修复」。本次**未发现严格意义的未来函数或乐观撮合**；上表 3 条是结构性缺口/误用风险，修复需改动公共类型与核心引擎，已列入「Phase 1 前置修复项」等待裁决。

---

## 4. 任务 0.2 / 0.3 · 回测与防重绘关键数字

### 4.1 防重绘（`phase0-repainting.json`，BTC/USDT 1h，720 根，t=500..719，220 个快照）

| 指标 | 结果 | 含义 |
| --- | --- | --- |
| 笔/中枢事后消失率 | **0.00%**（信号 220/220 存活；中枢 220/220 匹配，0 漂移） | 已确认结构不会被抹掉 |
| 已确认笔端点改写率 | **0.00%**（10,860 次比对，0 次改写） | 确认后不再重绘 |
| 笔确认延迟 | 均值 **13.4 根**，中位 13，P90 18.4，100% > 0 | 结构要等约 13 根才可用 → 这是「实时计划合法但滞后」的根源 |
| 计划锚点变更率 | **67.5%**（相邻两根之间锚点变化） | 计划频繁换锚，不是回填历史，但会不断改写"当前计划" |
| 方向漂移率（滞后 13 根对比） | **0%**（97 组） | 该窗口内方向未翻转 |
| 入场触发位偏移（滞后 13 根） | 均值 **1.74%**、中位 1.23%、P90 4.35% | 决策当时依据的入场位在结构定型后仍会移动约 1–4% |
| 止损位偏移（滞后 13 根） | 均值 **1.81%**、中位 1.35%、P90 4.09% | 同上 |

### 4.2 净成本 OOS 回测（60 组，全部未通过）

口径：2 年数据（2024-11-29 → 2026-11-29，1h 17,519 根 / 4h 4,379 根），70% IS / 30% OOS 按时间切分，800 根滚动分析窗口（与工作台默认取数深度一致），同 Bar 双触悲观按止损，`market` 含入场偏离度熔断门，`limit_mid` 为中轴限价 + 2 根 TTL + 严格击穿。

| 组合（OOS，节选） | OOS 笔数 | OOS 净期望/笔 | OOS 夏普 | 最大回撤 | 判定 |
| --- | --- | --- | --- | --- | --- |
| BTC 1h market @ 5 bps | 90 | **+0.088%** | 2.03 | 5.74% | 样本不足（<200） |
| BTC 1h market @ 10 bps | 90 | −0.011% | −0.26 | 10.79% | 不通过 |
| BTC 1h market @ **15 bps（≈现货门禁 14 bps）** | 90 | **−0.111%** | −2.56 | 16.84% | 不通过 |
| BTC 1h limit_mid @ 15 bps | 77 | −0.163% | −3.72 | 17.60% | 不通过 |
| BTC 1h contract @ 8 bps + 0.433 funding | 90 | +0.026% | 0.59 | 8.89% | 夏普与样本不足 |
| ETH 1h market @ 15 bps | 86 | −0.225% | −4.13 | 21.62% | 不通过 |
| SOL 1h market @ 15 bps | 75 | −0.267% | −4.99 | 25.43% | 不通过 |
| BTC 4h market @ 15 bps | 22 | −0.633% | −6.85 | 14.61% | 样本不足且为负 |
| ETH / SOL 4h（全部档位） | 11–25 | 全为负 | — | — | 不通过 |

- **摩擦盈亏平衡点**：BTC 1h 市价入场约 **9.4 bps/边**（5 bps 时 +0.088%，10 bps 时 −0.011%，线性外推）；ETH 在 5 bps 已转负；SOL 全档为负。现货门禁要求 14 bps/边，**缺口约 4.6 bps**。
- **样本量**：门禁要求 1h ≥ 200 笔、4h ≥ 80 笔；实测 OOS 最大 90 笔（4h 最大 25 笔）。即忽略成本也没有统计意义上的正期望证据。
- **入场模式对比**：`limit_mid` 在每一档摩擦下都比 `market` 更差（少赚多拦：TTL 未成交 1–16 笔/数据集），限价回踩没有带来正向选择。

---

## 5. Go / No-Go 判定

契约的四项门禁（OOS 笔数、OOS 净期望 > 0、OOS 年化夏普 ≥ 1.2、最大回撤 ≤ 15%）：

| 门禁项 | 结果 |
| --- | --- |
| OOS 笔数 ≥ 200（4h ≥ 80） | ❌ 最大 90 / 25 |
| OOS 净期望 > 0（现货 14 bps 口径） | ❌ BTC −0.09%（插值）、ETH −0.225%、SOL −0.267% |
| OOS 年化夏普 ≥ 1.2 | ❌ 仅 5 bps 的 BTC 1h 达到 2.03，但该档不计成本门禁也不满足样本量 |
| 最大回撤 ≤ 15% | ❌ 14 bps 口径下 BTC 16.8%、ETH 21.6%、SOL 25.4% |

**判定：No-Go。** 按契约「若所有品种均未跨过正期望门禁，立即熔断止损，禁止进入 Phase 1 自动交易开发，仅在用户确认后转入策略调优或纯告警模式」，本阶段在此停止。

**未做（明确遵守指令）**：未创建 `work/trade-engine/src/`、未装 ccxt/zod/dotenv、未写调度器/风控/下单/对账代码、未申请或使用任何 API Key、未修改 `.gitignore`。

---

## 6. 复现命令

```powershell
cd F:\codex_project\deepdeek工作区\trend-workbench\work\chan-market

# 1) 行情与资金费率（2 年，Binance 现货 K 线 + U 本位永续 funding）
node --experimental-strip-types scripts/phase0-fetch.ts --symbols BTCUSDT,ETHUSDT,SOLUSDT --intervals 1h,4h --years 2 --out ../../outputs/phase0-cache

# 2) 成本网格（60 组，写 work/trade-engine/reports/）
node --experimental-strip-types scripts/phase0-matrix.ts --analysis-window 800

# 3) 防重绘实验
node --experimental-strip-types scripts/audit-repainting.ts ../../outputs/phase0-repainting-input.json ../trade-engine/reports/phase0-repainting.json --from 500 --to 719

# 4) 单次带全部新参数的 CLI（契约 §0.2 的 7 个开关）
node --experimental-strip-types scripts/validate-forecast.ts INPUT.json REPORT.json `
  --fee-bps 14 --slippage-bps 0 --funding-bps-8h 0.4327 --entry-mode limit_mid `
  --pessimistic-intrabar --oos-ratio 0.3 --analysis-window 800 --output-json OUT.json

# 5) 三道门禁
npm test --prefix .. --prefix . ; npm run typecheck ; node --experimental-strip-types --test tests/official-header.test.ts
```

---

## 7. 已知局限（请在验收时一并考量）

1. **分析窗口 800 根**：`analyze()` 对输入长度呈二次复杂度（400 根 ≈ 3 ms，17,000 根 ≈ 10.6 s），因此逐 Bar 回放采用 800 根滚动窗口。这与工作台默认取数深度一致（`/api/candles?limit=800`），但**不是**全历史前缀；若改全历史，报告需重跑（预计 1h 数据集 3 小时/个）。
2. **资金费率取区间均值**：真实 funding 逐笔历史已抓取（每标的 2190 条），但回测按区间均值乘以持仓时长扣减，未做逐笔符号归属。
3. **摩擦合并计费**：以 `--fee-bps` 承载「手续费 + 滑点」的总和，`--slippage-bps` 记 0，避免两者在出场名义金额上重复计入。
4. **统计口径**：单笔 1 单位名义、不复利；夏普为逐笔收益年化（`mean/std × sqrt(年笔数)`）；回撤为累计收益峰谷差，不等于账户权益回撤。
5. **未建模**：部分成交、订单拒绝、盘口深度、资金费率逐笔、黑天鹅跳空穿价、交易所故障。这些属 Phase 2 混沌测试范围。

---

## 8. 需要裁决的三件事

1. **是否接受 No-Go 判定**：是否按契约转入「策略调优或纯告警模式」，还是要求调整回测口径（如放开样本量门禁、改全历史前缀、增加标的/周期）后重跑。
2. **Phase 1 前置修复是否放行**：`Center.confirmedAt`（F-A1）、尾根合并撤销分型（F-A2）、`TradePlan` 缺成交价（F-C1）三项改动都会触及核心引擎与前端契约，需明确授权后才动。
3. **策略方向是否调整**：本回测显示该结构信号在此 2 年样本上，市价入场的摩擦容忍度仅约 9.4 bps/边；若继续推进实盘，需要先解决「信号净边际 < 交易成本」这一根本问题，而不是工程实现问题。

---

*本包由 DeepSeek 执行方生成，对应仓库 `d93677c`；所有数字均可在 `reports/`、`runs/`、`docs/gates/` 中逐项复算。*
