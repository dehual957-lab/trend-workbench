# 趋势判断工作台 V2 · Phase 0 源码审计报告
## 未来函数（look-ahead）与乐观撮合（optimistic fill）静态审计

---

## 一、审计元信息

| 项 | 值 |
|---|----|
| 审计时间 | 2026-11-29 15:10 (+08:00) |
| 审计类型 | **只读静态审计**：逐行读源码 + 回读跨文件依赖核对语义；未修改任何源码，未做 git 写操作 |
| 仓库根目录 | `F:\codex_project\deepdeek工作区\trend-workbench` |
| Git 提交号 | `d93677c`（完整 `d93677c48f1bf65dd5a8783bd8bb1f69c98102c8`，2026-11-24 08:21:16 +0800，提交信息"在首页和下载表格提供双平台安装包直链"） |
| 本报告路径 | `F:\codex_project\deepdeek工作区\trend-workbench\work\trade-engine\docs\phase0-source-audit.md` |

### 审计范围（4 组 / 5 个文件）

| 组 | 文件（相对 `work\chan-market\lib\`） | 行数 |
|---|-----------------------------------|-----|
| A | `chan.ts` | 492 |
| B | `higher-from-primary.ts` | 160 |
| C | `trade-plans.ts` | 172 |
| C | `confluence.ts` | 161 |
| D | `forecast-validation.ts` | 247 |

为核对结论，额外**只读**回读了以下非审计目标文件（仅用于确认被调用语义，未做任何修改）：
`timeframe-context.ts`（`candleAvailableAt`/`eligibleHigherCandles`/`higherInterval`）、`commodity-analysis.ts`（`positiveRunStart`）、`forecast-journal.ts`（`forecastBarStart`）、`forecast-validation-minutes.ts`（`createMinuteExitResolver`）、`equity-four-hour.ts`（`aggregateEquityFourHour`）、`market-types.ts`、`confluence-types.ts`、`live-candle.ts`、`market-data.ts`。

### 审计口径说明

- **未来函数**：在截断索引 `t`（只喂 `candles[0..t]`）时，代码读取了 `t+1` 及之后的信息（含"用后续K线确认前缀""反向回溯修正已输出结构""把未收盘K线当收盘"）。
- **事后重绘（repaint）**：`t` 时刻已输出的历史结构在 `t+1` 时被改写。它本身不等于未来函数，但会让"用全量历史重算再回填到早期 Bar"的用法变成隐式未来函数。
- 所有"判定"列标注 `已确认` 的条目均经逐行回读核对；无法从代码断言的地方明确写 `未确认`。

---

## 二、结论速览

| 组 | 文件 | 未来函数 | 乐观撮合 | 风险等级 |
|---|------|---------|---------|---------|
| A | `chan.ts` | **部分**（无越界读取 t+1；但存在尾部事后重绘 + `confirmed` 字段无法表达"可知时点"） | 不适用 | **中** |
| B | `higher-from-primary.ts` | **无**（三道独立闭合闸门，未闭合高周期柱全部丢弃） | **无** | **低** |
| C | `trade-plans.ts` / `confluence.ts` | **无** | 撮合层不适用；但 `TradePlan` 无成交价字段，**直接用于 PnL 会乐观** | **低**（复用面 `high`） |
| D | `forecast-validation.ts` | **无** | **无**（同 Bar 双触默认按止损处理 + 不可判定即不结案；出场不给跳空改善） | **低** |

**一句话结论**：四个文件在"只喂前缀、按 `confirmedAt` 准入"的正确用法下**均无严格意义的未来函数**；`higher-from-primary.ts` 与 `forecast-validation.ts` 的保守程度高于常见实现；真正的风险集中在 `chan.ts` 的**尾部重绘**与 `Center` 缺"确认时点"字段，以及 `trade-plans.ts` **没有成交价**这两处。

---

## 三、逐文件审计

### A. `work\chan-market\lib\chan.ts`

**结论先行：未来函数 = 部分。风险等级 = 中。**
`chan.ts` 的所有结构函数都是"对传入数组的纯函数"，循环上界一律是 `merged.length` / `lines.length` / `bars.length`，**不存在任何 `index+1` 越界取值**；因此只要调用方只喂 `candles[0..t]`，函数在物理上读不到 `t+1`。真正的风险是两点：(1) 结构在**尾部**会事后重绘；(2) 在 `confirmed` / `confirmedAt` 之外，`Center` 没有"可知时点"字段，下游无法做可见性判断。

#### A.1 是否存在读取 t+1 及之后数据的代码路径

| 行号 | 代码/函数 | 判定 | 说明 |
|------|----------|------|------|
| 53-58 | `validClosed` 循环 `index < candles.length` | 无越界（已确认） | 结构、评分、计划、合流的唯一输入入口，只做前向遍历与校验 |
| 55 | `if (b.closed === false) continue;` | 未收盘 K 线被剔除（已确认，但有缺口） | 只有**显式 `false`** 才剔除；`closed === undefined` 会被当作已收盘（见缺陷 F-A3） |
| 63-65 | `mergeInclusions` / `mergeIndexed` 单向前向合并 | 无越界（已确认） | 包含处理只在尾部追加/改写尾根 |
| 94 | `for (let i=1;i<merged.length-1;i++)` | 依赖"下一根合并 K 线"确认（已确认，合法） | 分型 i 需要 merged[i+1] 才能判定；这是**被 `confirmedAt` 记录的合法延迟**，不是越界 |
| 96-98 | 顶/底分型判定 + `confirmedAt:c.endIndex` | 确认时点可追溯（已确认） | 分型的可知时点 = 确认它的那根合并 K 线的末根原始 K 线索引 |
| 105 | `canFormPen` 的 `b.mergedIndex-a.mergedIndex<3\|\|b.index-a.index<4` | 纯距离约束（已确认） | 不含任何后续数据依赖 |
| 114-115 | `if(f.type===last.type){ if(...) pivots[pivots.length-1]=f; }` | **反向回溯修正已输出结构**（已确认） | 同类型更极端（含相等 `>=`/`<=`）分型会**替换最后一个 pivot**，从而改写"最后一笔"的端点（实测只影响末笔，见 A.2） |
| 119-122 | `const confirmed=i<pivots.length-1;` | 末笔显式未确认（已确认） | 只有"后面还存在下一个 pivot"时才标 `confirmed:true` |
| 122 | `confirmedAt=confirmed?pivots[i+1].confirmedAt:b.confirmedAt` | 确认时点可追溯（已确认） | `confirmedAt` 取确认它的那个分型的 confirmedAt |
| 160 | `const lines=confirmedRuns(strokes)[0]??[]` | 只用连续确认笔链（已确认） | 线段锚定在"第一段连续且通过校验的已确认笔"，不会跨缺口拼接 |
| 201-217 | 特征序列 + `reverseFeatureConfirm` 求候选端点 | 需后续笔确认（已确认，合法） | 端点由"反向三笔破坏"确认，确认时点通过 L256 的 `confirmedAt` 上限传入 |
| 229 | `candidates.sort((a,b)=>a.known-b.known\|\|a.end-b.end);` | 按"何时可知"排序（已确认） | 选点是**可知时点优先**而非价格最优，属正确做法 |
| 246-247 | `confirmedAt=Math.max(...lines.slice(start,next.known+1).map(x=>x.confirmedAt))` | 启动期确认时点保守（已确认） | 用候选链上最大 confirmedAt |
| 256 | `confirmedAt=Math.max(out.at(-1)?.confirmedAt??0,...)` | 线段确认时点保守（已确认） | 取前一段与本段组成的最大确认时点 |
| 257 | `out.push({from,to,direction:dir,confirmed:true,confirmedAt,...})` | 已确认线段（已确认） | 只有通过全部候选校验才 `confirmed:true` |
| 306 | `const current=bars[bars.length-1],last=macd[macd.length-1];` | 末根（已收盘）参与（已确认） | 末根已被 `validClosed` 过滤；见 A.3 |
| 328-340 | `historicalCalibration`：`core(bars.slice(0,i+1))` + `ret=bars[i+horizon].close/bars[i].close-1` | 标签在特征之后读取，且 `i+horizon<bars.length`（已确认） | 特征严格只用自己的前缀；收益标签是"回看半段内已实现收益"，不越过 t |
| 458-461 | `analyze` → `positiveRunStart(...)` + `validClosed(candles,start)` → `core(bars,mode)` | 单入口截断（已确认） | 之后所有分支（divergence / calibration / tradePlans / confluence / scenarios / tradeSetups）都基于同一 `bars` |
| 464 | `historicalCalibration(...candles...)` | 只用前缀（已确认） | 内部再次 `validClosed`，未收盘 K 线同样被过滤 |
| 488 | 警告文案"未收盘K线…已排除出结构、评分与历史统计" | 与实现一致（已确认） | 文案与 L55 的逻辑对齐（前提是 `closed` 显式为 false） |

**结论**：`chan.ts` **没有读取 t+1 的代码路径**。未来信息只可能从两条外部通道进入：
1. 调用方把未收盘 bar 混进 `candles`（`closed === undefined` 时会被当作收盘，见 F-A3）；
2. 调用方用**更长前缀**算出结构后再回填到早期 Bar（这会因尾部重绘而变成隐式未来函数，见 A.2）。

#### A.2 已锁定结构 vs 事后重绘结构

| 结构 | 关键行号 | t 时刻是否锁定 | 说明 |
|------|---------|--------------|------|
| 合并 K 线（非尾根） | 68-90 | **锁定** | 只有 `out[out.length-1]` 会被改写，历史合并 K 线不再变动 |
| 合并 K 线（尾根） | 78-84 | **重绘** | `out[out.length-1]={high:takeHigh?fresh.high:prev.high,...}` 会改写尾根的 high/low/highPoint/lowPoint/endIndex |
| 分型（非尾部） | 92-101 | **锁定** | merged[i+1] 一旦不再是尾根，该分型的 high/low 关系即固定 |
| 分型（末分型） | 78-84 + 94-99 | **可被撤销（重绘）** | 尾根被新 K 线包含时会改写 merged[i+1] 的 high/low，进而使 merged[i] 的顶/底分型**消失**——即使它此前已被赋予 `confirmedAt <= t`（见 F-A2） |
| 笔（非末笔） | 109-125 | **锁定** | pivot 替换只发生在 `pivots[pivots.length-1]`（L114-115），故只有"最后一笔"端点会变 |
| 笔（末笔） | 114-115 / 121-122 | **重绘** | `confirmed:false`；同型更极端分型会替换其端点（含 `price` 相等时后移） |
| 线段（历史 confirmed） | 157-265 | **锁定** | 已 `confirmed:true` 且不在尾部的线段，其 from/to/priceRange/confirmedAt 均由当时前缀唯一确定 |
| 线段（developing） | 165-172 | **必然重绘** | `confirmed:false`，`to` 取"剩余同向笔的极值"，随新笔延伸 |
| 中枢（历史 broken） | 267-288 | **锁定** | 一旦越过 `i=j`，其 start/end/low/high/status 不再改变 |
| 中枢（最后一个 active） | 278 / 284 | **重绘** | 未破坏时走 `else break` 保留 `status:'active'`；后续新线段到达后会被改写为 `status:'broken'` 且 `endIndex` 延伸（见 F-A1） |
| 类三买/类三卖信号 | 281-282 | **锁定（候选）** | 由破坏中枢的反向已确认线段产生，恒 `confirmed:false` |
| 背驰信号 | 356-371 | **随尾部变化** | 依赖 `structure.segments.filter(x=>x.confirmed)` 的末段，末段重绘时信号重算 |

**"已完成 / 待确认"字段定义与含义**

| 字段 | 定义/生成行号 | 含义 |
|------|-------------|------|
| `StructureLine.confirmed` | 类型 `market-types.ts:10`；生成 `chan.ts:122`、`chan.ts:171`、`chan.ts:257` | 该笔/线段是否已被后续结构确认。`false` = 末笔或 developing 线段，会随新数据变化 |
| `StructureLine.confirmedAt` | `chan.ts:122`、`chan.ts:171`、`chan.ts:256` | **可知时点**（原始 K 线索引）。回测的可见性判据必须用它（`confirmedAt <= t`），不能用 `index <= t` |
| `Fractal.confirmedAt` | `chan.ts:98` | 确认该分型那根合并 K 线的末根原始索引 |
| `Signal.confirmed` | `chan.ts:281-282`、`chan.ts:368` | 类三买/卖、背驰一律 `false` = 候选，不是已成立信号 |
| `Center.status` | `chan.ts:278` | `'active'` = 尚未被后续线段破坏（仍可延伸）；`'broken'` = 已破坏（已锁定） |
| `Center` 无 `confirmedAt` | 类型 `market-types.ts:12` | **结构性缺口**：中枢无法表达"何时可知"，下游只能拿 `endIndex` 猜，见 F-A1 |
| `TradeSetup.status` | `market-types.ts:18`、`chan.ts:391/395/417` | 恒 `'conditional'` = 条件观察，不是成交或信号 |

#### A.3 末根 K 线参与结构计算的位置

| 行号 | 位置 | 判定 |
|------|------|------|
| 50-58 | `validClosed` 剔除 `closed === false` | 唯一的未收盘过滤点；`undefined` 视为已收盘 |
| 306-313 | `current=bars.at(-1)` → `price` / `momentum` / `momentumBucket` | 末根已收盘 K 线的 close 参与评分 |
| 321-322 | `long = bars.length<35?50:Math.round(clamp(50+Σfactors,10,90))` | 结构倾向百分比（**注意：不是 C 组文件产出**） |
| 377 | `tradeSetups` 里 `const current=bars[bars.length-1]` | 末根收盘价用于触发/失效文案 |
| 411-414 | `since=bars.filter(b=>b.index>=pivot.index)` → `extreme` | 末根参与"新低/新高"判定 |
| 425 | `scenarios` 里 `price=bars[bars.length-1].close` | 末根收盘价作为路径起点 |
| 429 | `bars.slice(-20)` 作为无中枢时的参考区间 | 末根参与 |
| 298-302 | `atr(bars)` 取 `bars.slice(-15)` | 末根参与 ATR，进而影响 `scenarios` 的 `range` |
| 333-339 | `bars[i+horizon]` ≤ 末根 | 历史频率标签不越过末根 |

#### A.4 A 组小结

- 无 t+1 越界读取：**已确认无**。
- 尾部重绘：**存在**，集中在"尾根合并K线 → 末分型 → 末笔 → developing 线段 → 最后一个 active 中枢"这条链上。
- 正确用法：**每根 Bar 用自己前缀重算**（`analyze(prefix)`），并用 `confirmedAt <= t` 过滤。禁止"用全量历史算一次结构再回填历史"。

---

### B. `work\chan-market\lib\higher-from-primary.ts`

**结论先行：未来函数 = 无。风险等级 = 低。**
聚合路径有**三道互相独立的闭合闸门**（子 K 线显式 `closed===true` / 父周期时长已走完 / 父周期可用时间 ≤ `asOf`），任一不满足即整桶 `skipped++`，不会把"尚未收盘的高周期 K 线的高/低/收"泄露给主周期时点。

#### B.1 关键判断逐行

| 行号 | 代码/函数 | 判定 | 说明 |
|------|----------|------|------|
| 147 | `const asOf=Date.parse(primary.asOf)/1000` | **使用了传入 asOf**（已确认） | 聚合总闸门的基准时刻来自 `MarketData.asOf`，不是 `Date.now()` |
| 148 | `if(!target\|\|target==='1M'\|\|!Number.isFinite(asOf)\|\|!compatibleMarketFeeds(primary,primary))return null` | asOf 非法即放弃（已确认） | 缺 `asOf` 时宁可返回 null 也不聚合 |
| 149 | `positiveRunStart(primary.candles,market,bar=>bar.closed===true&&candleAvailableAt(bar,'commodity',primary.interval)<=asOf)` | 起点也按"已收盘 + 可用"（已确认） | 商品负价截断同样只接受已收盘且已可用的 bar |
| 151 | `if(!primary.candles.length\|\|primary.candles.some((c,i)=>!valid(c)\|\|i>0&&c.time<=primary.candles[i-1].time))return null` | 拒绝乱序/非法（已确认） | 不会把乱序数据"排序成"看似有效的历史 |
| 66 | `const complete=rows[0].time===start` | 丢弃跨桶启动的部分组（已确认） | 首根子 K 线必须正好落在桶起点 |
| 67 | `&&rows.every((row,i)=>row.closed===true&&(i===0\|\|consecutiveCommodityBars(...)))` | 子 K 线必须显式已收盘且连续（已确认） | 缺 K 线即不完整 |
| 68 | `&&commodityBarEnd(rows.at(-1)!.time,primary.interval)===commodityBarEnd(start,target)` | 半日市/短时段不会被误判完整（已确认） | 用交易时段结束时间对齐，而不是简单时长相加 |
| 69 | `&&candleAvailableAt({time:start},'commodity',target)<=asOf` | **父周期可用时间闸门**（已确认） | 含 `COMMODITY_DELAY_SECONDS`（`timeframe-context.ts:39`） |
| 70 | `if(complete)candles.push(merge(rows,start));else skipped++;` | 不完整整桶丢弃（已确认） | 商品路径无"部分填充"分支 |
| 85 | `if(rows.length!==parent/child\|\|rows.some(...c.closed!==true)\|\|start+parent>asOf) { skipped++;continue; }` | **加密：未走完的父周期直接跳过**（已确认） | `start+parent>asOf` 即"父周期尚未结束"，绝不出现在输出里 |
| 86 | `candles.push(merge(rows,start));` | 只有过闸才合并（已确认） | — |
| 101 | `aggregateEquityFourHour(primary.candles,{...,now:asOf})` | 股票 4H 用 asOf 作 `now`（已确认） | 闭合判定在 `equity-four-hour.ts:70`/`:76`：`complete && now>=end+delay && values.every(c=>c.closed===true)` |
| 102 | `candles:result.candles.filter(c=>c.closed===true)` | 二次过滤（已确认） | 即便上游误标，这里也会再滤一遍 |
| 112 | `if(equitySessionOn(market,clock.date).status!=='open'\|\|c.time%60!==0) { skipped++;continue; }` | 非交易时段样本剔除（已确认） | 不会用工作日外数据凑桶 |
| 121 | `if(weekly&&primary.interval==='4h'&&clock.minute!==570)group.slots.push(-1);` | 故意制造槽位不匹配（已确认） | A 股 4H 只在 09:30 标签下算完整，其余样本必被 L137 拒绝 |
| 137 | `if(rows.length!==expected.length\|\|...\|\|rows.some(c=>c.closed!==true)\|\|candleAvailableAt(candle,market,target,source)>asOf) { skipped++;continue; }` | **股票日/周线：槽位 + 已收盘 + 可用时间三重校验**（已确认） | `expected` 由交易日历与时段表给出，缺一节就不成桶 |
| 154 | `if(!result||result.candles.length<35)return null;` | 样本不足不给高周期（已确认） | 宁可无置信度也不给少样本方向 |
| 157 | `delayNotice:` 拼接文案 | **delayNotice 仅作文案**（已确认） | 不参与闸门判定；延迟由 `candleAvailableAt` 数值化建模 |

#### B.2 时间对齐与"最后一根是否丢弃"

| 市场 | 桶对齐方式 | 行号 | 未闭合父柱处理 |
|------|-----------|------|---------------|
| crypto | `Math.floor(c.time/parent)*parent`（周线用 `monday()`） | 80、47-49 | `start+parent>asOf` → 丢弃（L85） |
| commodity | `session + Math.floor((bar.time-session)/span)*span`（周线用 `commodityPeriodStart`） | 59-60 | 时段结束时间 + 延迟 > asOf → 丢弃（L68-69） |
| equity 4H | `scheduledBuckets(market,date,step)` + `equitySessionOn` | 100-103 | `now<end+delay` 或槽位不全 → 丢弃（`equity-four-hour.ts:70`、`:76`） |
| equity 日/周 | 交易日历 `equitySessionOn` + `equityFourHourWindows`/固定槽位表 | 104-137 | 槽位/收盘/可用时间任一不符 → 丢弃（L137） |

**最后一根是否丢弃**：是。三种市场都**丢弃当前尚未闭合的父周期桶**，输出数组只含"完整已收盘周期"。线上返回对象在 L155-159 里还额外用 `warnings` 明示"仅含完整已收盘周期"（L157）与"已跳过 N 个不完整周期"（L158）。

#### B.3 是否存在"把未闭合高周期当成已闭合"的分支

- **无已确认分支**。所有 `merge()` 调用（L70、L86、L106 注释区外的 L136）都在各自闭合闸门之后或由闸门兜底。
- 唯一结构性隐患：`equities` 日/周线路径在 L136 **先** `merge()`（其 `closed:true` 是硬编码，L45）**再**在 L137 校验，当前靠 L137 的 `candleAvailableAt(candle,...)>asOf` 兜住。行为正确，但依赖顺序，属 F-B1。
- `delayNotice` 未被解析，仅作文案。这**不是**缺陷：延迟已由 `candleAvailableAt` 在数值上建模（commodity 加 `COMMODITY_DELAY_SECONDS`；cn 120s / us 900s 见 `timeframe-context.ts:45`），文案与数值不会互相矛盾。
- 派生的 `MarketData` 保留 `primary.asOf`（L155-156 的展开），下游 `evaluateHigherConfluence` 还会再按 `candleAvailableAt`/`min(asOf,capturedAt)` 过滤一次（`confluence.ts:116`），形成双保险。

#### B.4 B 组小结

**严格只包含已闭合的高周期 K 线：是。**未发现任何把未收盘高周期柱当作已收盘的分支；`asOf` 被真实使用，`delayNotice` 仅作文案但延迟已数值化。风险等级 **低**。

---

### C. `work\chan-market\lib\trade-plans.ts` 与 `work\chan-market\lib\confluence.ts`

**结论先行：未来函数 = 无。风险等级 = 低（但复用接口存在 high 级缺口：`TradePlan` 无成交价）。**

#### C.1 决定"方向 / 入场区间 / 止损 / 目标 / 结构倾向百分比"的确切接口

**(1) 计划生成（入口）— `trade-plans.ts:123`**

```ts
export function buildTradePlans(
  bars: Bar[],
  current: PlanStructure,
  snapshot: (prefix: Bar[]) => PlanStructure,
  session?: TradePlanSession
): { tradePlans: TradePlan[]; decision: TradeDecision; planSession?: TradePlanSession }
```

- `Bar = Candle & { index: number }`（`trade-plans.ts:3`）
- `PlanStructure`（`trade-plans.ts:4`）：`{ fractals: Fractal[]; strokes: StructureLine[]; centers: Center[]; bias: { long: number; short: number; label: string } }`

**(2) 计划定价（内部，未导出）— `trade-plans.ts:16`**

```ts
function freshPlan(bars: Bar[], structure: PlanStructure, side: 'long' | 'short'): TradePlan
```

产出映射（逐字段来源行号）：

| 字段 | 行号 | 公式/来源 |
|------|------|----------|
| `vol`（执行缓冲） | 20 | `Math.max(price*.002, Math.min(measuredAtr, price*.1))` |
| `boundary` | 33 | `chosen?.price ?? fallback`（近端结构价位，缺失时用近 8 根极值+波动） |
| `triggerPrice` | 34 | `boundary + (buy?1:-1)*vol*.1` |
| `entryLow` | 35 | `buy ? triggerPrice : triggerPrice - vol*.25` |
| `entryHigh` | 35 | `buy ? triggerPrice + vol*.25 : triggerPrice` |
| `candidateStop` | 38 | `oppositeBoundary + (buy?-1:1)*vol*.15` |
| `stopLoss` | 39 | 多：`max(entryLow-2vol, min(entryLow-.8vol, candidateStop))`；空：`min(entryLow*1.3, min(entryHigh+2vol, max(entryHigh+.8vol, candidateStop)))` |
| `risk` | 40 | `buy ? entryHigh-stopLoss : stopLoss-entryLow` |
| `target1` | 41 | 多 `entryHigh+risk*1.5`；空 `entryLow-risk*1.5` |
| `target2` | 41 | 多 `entryHigh+risk*2.5`；空 `entryLow-risk*2.5` |
| `rr1` / `rr2` | 47 | `(buy?target1-entryHigh:entryLow-target1)/risk` 及其 2.5R 版本 |
| `anchor` | 42 | `{index,time,price}` 结构锚点 |
| `atr` | 47 | `measuredAtr = atr14(bars)`（L9-15） |

**(3) 计划状态机（撮合状态，非成交）— `trade-plans.ts:56`**

```ts
export function evaluateTradePlan(input: TradePlan, candles: Bar[]): TradePlan
```

**(4) 方向/展示决策 — `trade-plans.ts:92`**

```ts
export function coordinateTradePlans(
  plans: TradePlan[], bias: PlanStructure['bias'], asOf: number
): { tradePlans: TradePlan[]; decision: TradeDecision }
```
方向阈值：`trade-plans.ts:95` `bias.long>=60?'long':bias.short>=60?'short':'neutral'`。

**(5) `TradePlan` 返回结构（逐字段）— `market-types.ts:20-29`**

```ts
export interface TradePlan {
  id: string; side: 'long'|'short'; label: string; strategy: string;
  priority: 'primary'|'alternative'|'balanced';
  status: TradePlanStatus; statusLabel: string;          // 'untriggered'|'triggered'|'invalidated'|'target_reached'
  entryLow: number; entryHigh: number; triggerPrice: number; stopLoss: number;
  target1: number; target2: number; rr1: number; rr2: number;
  anchor: Point;
  generatedAt: number; generatedIndex: number;
  triggeredAt?: number; statusAt?: number;
  evaluatedThrough?: number; evaluatedBars?: number;
  atr: number; basis: string; trigger: string; invalidation: string; statusReason: string;
  previousOutcome?: { status:'invalidated'|'target_reached'; statusAt:number; reason:string };
}
```
> **注意**：`TradePlan` **没有 `entryPrice` / `exitPrice` / `fees` 任何字段**。它只记录"价格事件"，不记录成交价。

**(6) `TradeDecision` — `market-types.ts:31-37`**

```ts
export interface TradeDecision {
  direction: 'long'|'short'|'neutral';
  biasDirection: 'long'|'short'|'neutral';
  state: 'unavailable'|'waiting'|'tracking'|'conflict';
  title: string; summary: string; asOf: number;
}
```

**(7) 合流接口 — `confluence.ts`**

| 函数 | 行号 | 签名 |
|------|------|------|
| `evaluateMacdConfluence` | 13 | `(points: MacdPoint[], price: number): MacdConfluence`；`MacdPoint={time,dif,dea,hist}`（L7，**未导出**） |
| `evaluateRelativeVolume` | 30 | `(candles: Candle[], context?: ConfluenceContext): VolumeConfluence` |
| `higherDataStale` | 91 | `(lastAvailable:number, asOf:number, market:Market, interval:Interval): boolean` |
| `evaluateHigherConfluence` | 101 | `(context: ConfluenceContext, asOf: number, deriveDirection: (candles:Candle[])=>ConfluenceDirection): HigherConfluence` |
| `assessConfluenceSide` | 129 | `(side:'long'\|'short', macd:MacdConfluence, volume:VolumeConfluence, higher:HigherConfluence): ConfluenceSide` |
| `buildConfluence` | 152 | `(candles:Candle[], macdPoints:MacdPoint[], context:ConfluenceContext, deriveHigherDirection:(candles:Candle[])=>ConfluenceDirection): Confluence` |

`Confluence` / `ConfluenceSide` / `MacdConfluence` / `VolumeConfluence` / `HigherConfluence` / `ConfluenceEvidence` / `AnalysisInput` 的逐字段定义在 `confluence-types.ts:14-73`。

**(8) 结构倾向百分比 — 重要澄清：不在 C 组文件里**

`bias.long` / `bias.short` 由 `chan.ts` 的模块私有函数 `core()` 产出：

| 行号 | 代码 |
|------|------|
| 315-320 | 四个因子：中枢位置 `position*18`、线段方向 `±12`、最近笔 `±7`、MACD 动量 `round(clamp(momentum*15000,-10,10))` |
| 321 | `const long=bars.length<35?50:Math.round(clamp(50+factors.reduce((s,f)=>s+f.value,0),10,90));` |
| 322 | `bias:{long,short:100-long,label:...}`；<35 根时 `long=50` 占位 |

`core`（`chan.ts:303`）**未导出**，Phase 1 只能通过 `analyze()` 的 `Analysis.bias`（`market-types.ts:38`）取值。

#### C.2 是否依赖传入的分析结果 / 是否内部重读全量 candles 绕过截断

| 检查项 | 行号 | 判定 | 说明 |
|--------|------|------|------|
| `buildTradePlans` 的 `bars` 参数 | 123 | 依赖传入（已确认） | `analyze` 传的是 `validClosed` 过滤后的前缀（`chan.ts:470`），函数内部**从不**读全局数据 |
| `snapshot` 回调 | 136-140、157 | 只用子前缀（已确认） | 调用点为 `snapshot(prefix)`，`prefix=bars.slice(0,position+1)`（L154）；`chan.ts:470` 提供的实现是 `prefix=>core(prefix,mode)` |
| 计划评估窗口 | 157 | 只用 `bars.slice(position)`（已确认） | 评估向前，不越过传入数组末尾 |
| `evaluateTradePlan` 的 `through` | 59、63-64 | 用时间戳而非索引对齐（已确认） | `b.time<=through` 跳过建仓前 bar，防止滚动窗口丢旧 bar 后错位 |
| `buildConfluence` | 152-160 | 只用传入 `candles` + `context.higher`（已确认） | 唯一跨序列入口是 `context.higher.data` |
| 高周期准入 | 116 | 按可用性过滤（已确认） | `eligibleHigherCandles(data, Math.min(asOf, capturedAt))`，`asOf` 来自当前 bar 的 `candleAvailableAt`（L154） |
| 已导入高周期 | 104 | 直接降级为 `imported`（已确认） | `imported` 状态**不参与**方向判定 |
| MACD 输入 | 155、13-24 | 用调用方传入的 `macdPoints`（已确认） | 不重算、不重读 |

**结论：不存在内部再次读取全量 candles 从而绕过截断的路径。** 所有派生计算都收敛在传入前缀或其子前缀上。

#### C.3 可能引入未来信息的分支（含"用后续 bar 判定前一根"类）

| 行号 | 代码/分支 | 判定 | 说明 |
|------|----------|------|------|
| 22-23 | `if(f.confirmedAt<=last.index&&f.index>=last.index-24)` / `s.confirmed&&s.confirmedAt<=last.index` | **无未来（已确认）** | 显式用 `confirmedAt` 做可见性准入，是本仓库最正确的写法之一 |
| 25 | `if(center&&center.endIndex>=last.index-24)` | **无未来，但口径弱**（已确认） | 中枢没有 `confirmedAt`，只能用 `endIndex` 近似；见 F-A1 |
| 31-32 | `recent=bars.slice(-8)` 求 extreme | 无未来（已确认） | 只用已收盘前缀 |
| 59-64 | `through=max(generatedAt, evaluatedThrough)` + `b.time<=through` 跳过 | 无未来（已确认） | 建仓 bar 自身的 OHLC 不参与触发/失效 |
| 67-68 | `stopped=b.low<=stopLoss` / `t1=b.high>=target1` / `t2=b.high>=target2` | 无未来，且**同 bar 保守**（已确认） | 同 bar 全部用本 bar 的 O/H/L/C |
| 70 | 已触发后同 bar 触止损 → `invalidated` | 保守（已确认） | 文案"同根K线同时覆盖止损与目标，无法确定先后；按失效处理，不记作盈利" |
| 77 | `crossed=previous&&(previous.close<triggerPrice&&b.close>=triggerPrice)` | **无未来（已确认）** | `previous` 是循环内的前一根，不是未来 bar |
| 79 | 未入场时同 bar"触发+止损"→ `invalidated` | 保守（已确认） | "顺序不明；跳过该计划" |
| 81 | 未入场时 `t1\|\|t2` → `invalidated` | 保守（已确认） | "目标价格已经覆盖，原计划已错过" |
| 83 | `after>=12` → `invalidated` | 无未来（已确认） | 计数只累加已评估 bar |
| 129 | `const initialPosition=2;` | 无未来（已确认） | 从第 3 根 bar 开始滚动生成计划，是因果重放设计 |
| 135 | `resume` 需 `bars[sessionPosition].close===session.close` | 无未来（已确认） | 只有"同一收盘价"才桥接持久化状态 |
| 151、161 | `position=timePositions.get(evaluated.statusAt!)` | 无未来（已确认） | 新计划位置取**过去**的终结时刻 |
| 165 | `if(at<=position)break;` | 无未来（已确认） | 保证每次重建都前进，不会死循环重放 |
| confluence 104 | `if(supplied?.status==='imported')return {...base,status:'imported'}` | 无未来（已确认） | 导入数据不参与方向 |
| confluence 116 | `Math.min(asOf, capturedAt)` | 无未来（已确认） | 取"当前 bar 可用时刻"与"快照抓取时刻"的较小值 |
| confluence 153 | `candles.filter(c=>c.closed!==false)` | 无未来但**宽度宽松**（已确认） | `closed===undefined` 被当收盘，见 F-C5 |
| confluence 35 | `bars.slice(0,-1).filter(c=>c.time<last.time)` | 无未来（已确认） | 量比基准显式排除当前 bar |

#### C.4 C 组小结

- 方向 / 入场区间 / 止损 / 目标全部在 `freshPlan`（`trade-plans.ts:16-53`）内由"已收盘前缀 + 已确认结构"确定性推导，**无未来函数**。
- `coordinateTradePlans` 只是展示与跟踪口径，不产生交易指令（类型注释 `market-types.ts:32` 已声明）。
- 复用风险不在"未来信息"，而在"**没有成交价与费用**"：`TradePlan` 的 `status` 是价格事件（`trade-plans.ts:55` 注释、`:82` 文案），不能当 PnL 用。

---

### D. `work\chan-market\lib\forecast-validation.ts`

**结论先行：未来函数 = 无。乐观撮合 = 无（明显偏保守）。风险等级 = 低。**

#### D.1 同一根 K 线同时触及止盈与止损：默认判定顺序

**默认顺序 = 止损优先（保守）+ 顺序不可判定则不结案。** 代码分两段：

**(1) 入场前"确认 bar"段（纯 OHLC）**

| 行号 | 逻辑 | 结果 |
|------|------|------|
| 107 | `stopped=buy?b.low<=invalidationPrice:...` | 触及失效 |
| 108 | `target1=buy?b.high>=targets[0].price:...` | 触及 T1 |
| 113 | `if(condition&&(stopped\|\|target1))` | **`ambiguous-confirmation`**：「The confirmation bar also touched an invalidation/target; no entry order sequence is assumed.」→ 不入场 |
| 114 | `if(stopped)` | `invalidated-before-entry` |
| 115 | `if(condition&&!inside\|\|target1)` | `missed-condition` |
| 116 | `if(condition&&inside)` | 才进入触发 |

**(2) 持仓出场段（OHLC 优先，无法判定才用分钟线）**

| 行号 | 逻辑 | 判定依据 |
|------|------|---------|
| 135 | `gapStop=buy?b.open<=invalidationPrice:...` | 开盘已在止损外 → 直接 `gap-stop`，按 `open` 成交 |
| 136 | `stopped=buy?b.low<=invalidationPrice:...` | 盘中触及止损 |
| 137 | `targeted=buy?b.high>=targets[1].price:...` | 盘中触及 T2 |
| 144 | `opensAtTarget=buy?b.open>=targets[1].price:...` | 开盘已在目标外 → 视为目标先成交 |
| 145-146 | `exitReason=gapStop?'gap-stop':opensAtTarget\|\|!stopped?'target2':'stop'`；`rawExit=gapStop?b.open:exitReason==='stop'?invalidationPrice:targets[1].price` | **纯 OHLC 决议** |
| 149 | `if(stopped&&targeted&&!gapStop&&!opensAtTarget)` | 仅此一种"真·双触且开盘无解"情形才进入分钟线 |
| 150-152 | `resolveMinute(...)`；`if(evidence.resolution!=='minute')` → **`ambiguous-exit`** | 分钟线裁决；无法裁决则「no return is credited」 |

**因此不存在"默认止盈优先"的路径**：只要 OHLC 无法定序，收益直接不计。

**纯 OHLC 判定位置**：`107-115`（确认段）、`135-146`（出场段）。
**分钟线判定位置**：`149-153`（调用点）+ `forecast-validation-minutes.ts:12-65`（`createMinuteExitResolver`）。分钟线内部裁决在 `forecast-validation-minutes.ts:57-60`：
- `57`：同一分钟内同时双触且开盘不在任一侧 → `same-minute`（不可判定）
- `58`：分钟开盘越止损 → `gap-stop`，价格 = 分钟 open
- `59-60`：否则 `targetFirst=opensTargeted||targeted` → `target2`（价格仍取目标价，不给改善）/ 否则 `stop`

**无法判定时的状态与统计处理**

| 状态 | 行号 | 是否计入收益统计 |
|------|------|----------------|
| `ambiguous-confirmation` | 113 | **否**（无 `entryPrice`，`summary` 只统计 `closed`） |
| `ambiguous-exit` | 151 | **否**，但单独计数 `ambiguousExits`（L182）并在 `outcomesByStatus`（L180）中列出 |
| `data-gap` | 104、126、134 | 否 |
| `no-next-bar` | 125 | 否 |
| `unavailable-entry` | 128 | 否 |
| `skipped-entry` | 130 | 否 |
| `restricted-exit`（A 股 T+1 无法确立） | 142 | 否，理由「No realized return credited」 |
| `ineligible-short`（A 股做空） | 123 | 否 |
| `expired` | 117 | 否 |
| `invalidated-before-entry` / `missed-condition` | 114 / 115 | 否 |
| `untriggered` / `open` | 100 / 131 | 否（`open` 明示「excluded from completed outcome statistics」） |
| `overlap-rejected` | 170 | 否 |
| **`closed`** | 155 | **是**：`summarizeForecastValidation` L176 仅取 `status==='closed'` |

#### D.2 限价成交是否要求"严格击穿"

**不需要；该模型根本没有"限价挂单成交"路径。**

| 环节 | 行号 | 判定 |
|------|------|------|
| 入场 | 129 | `entry=next.open*(1+sign*slip)` —— 下一根**开盘价**成交，不是限价单 |
| 入场带校验 | 130 | `if(entry<zoneLow\|\|entry>zoneHigh)` → `skipped-entry`（不追价，允许**等于**边界） |
| 触发确认 | 109 | `previousClose<trigger && b.close>=trigger` —— 收盘**等于**触发价即算触发（允许等于） |
| touch-then 规则 | 110-111 | `touched = b.low<=zoneHigh`（多）—— **等于**即算触及 |
| 止损触达 | 107/136 | `b.low<=stop` —— **等于**即算触及（非严格击穿） |
| 止盈触达 | 108/137 | `b.high>=target` —— **等于**即算触及 |

**结论：全部触达判定都是非严格不等式（`<=` / `>=`），允许相等；不存在 `low < price` 严格击穿要求。**

#### D.3 入场/止损/止盈价格与乐观假设

| 环节 | 行号 | 价格 | 是否乐观 |
|------|------|------|---------|
| 入场 | 129 | `next.open*(1+sign*slip)`，买入加价、卖出减价 | **不利**滑点，正确符号 |
| 入场可用性 | 128 | `if(entryAt<conditionAt)return unavailable-entry` | 拒绝"确认前就开盘"的成交，**保守** |
| 入场带外 | 130 | `entry` 必须在 `[zoneLow,zoneHigh]` | 拒绝追价，**保守** |
| 止损（跳空） | 145-146 | `rawExit=b.open` | **比止损价更差**（跳空惩罚），保守 |
| 止损（正常） | 145-146 | `rawExit=invalidationPrice` | 按止损价，未计盘中滑点，可接受 |
| 止盈（跳空） | 144-146 | 仍按 `targets[1].price` | **不给跳空改善**（明示于 L243） |
| 止盈（分钟线裁决） | `forecast-validation-minutes.ts:60` | `targetFirst?target:stop` | 价格仍取目标价，不给改善 |
| 出场滑点 | 154 | `exit=rawExit*(1-sign*slip)` | **不利**滑点 |

**唯一的乐观假设**：`entryAt >= conditionAt` 是**取等号**成立（L128），即"确认 bar 收盘可得"与"下一根开盘"在同一时刻。这是零延迟假设，已在 `L241` 明示（"Equality assumes zero processing/network latency; real execution can be worse."）。

**其他"看似乐观但实际保守"的点**：
- 只做 `targets[1]`（T2）离场，T1 不兑现（`L232` `exit:'frozen stop or target2; no partial target1 exit'`）。
- A 股做空直接 `ineligible-short`（L123）；A 股 T+1 无法确立 → `restricted-exit` 不给收益（L139-142）。

#### D.4 滑点与手续费的施加位置与公式；funding 是否建模

| 项 | 行号 | 公式 |
|---|------|------|
| 默认成本 | 36 | `{feeBps:5, slippageBps:3}` |
| 成本合法性 | 40 | `feeBps`/`slippageBps` 必须 `>=0 && <1000`，否则 throw |
| 单位换算 | 129 | `slip=costs.slippageBps/10000, fee=costs.feeBps/10000` |
| 入场价（含滑点） | 129 | `entry=next.open*(1+sign*slip)` |
| 出场价（含滑点） | 154 | `exit=rawExit*(1-sign*slip)` |
| 净盈亏 | 154 | `net=sign*(exit-entry)-(entry+exit)*fee` |
| 收益率 | 155 | `netReturnPct=net/entry*100` |
| R 倍数 | 155 | `netR=net/Math.abs(entry-p.invalidationPrice)` |

> 手续费按"名义金额"双边征收：`(entry+exit)*fee`，1 单位仓位。滑点是**价格上的不利跳**，不是金额扣减。

**funding（资金费率）：未建模。** 依据：
- `L239` 明示「Borrow availability/cost, **funding**, taxes, lot sizes, liquidity, price limits, partial fills and order rejection are not simulated.」
- 全文无 `funding` / `fundingRate` 字段或计算（已全文核对）。

同时未建模：借券成本、税、最小变动价位、流动性/冲击成本、部分成交、订单拒绝、盘口价差。

#### D.5 D 组小结

- 撮合模型**整体偏保守**：止损优先、双触不明则不结案、出场不给跳空改善、入场拒绝追价与"确认前开盘"。
- 无未来函数：`validateForecast` 按 `prefix=candles.slice(0,index+1)` + `asOf=candleAvailableAt(candles[index])` 逐 bar 重算（L201-208），评估封顶在 fold 边界 `end`（L219），fold 严格按时间递增（L226-229），无洗牌、无调参（L237）。
- 主要缺陷在**统计口径**而非撮合：`ambiguous-*` 被排除出收益统计会带选择偏差；`open` 未结案会吞掉整个 fold 的后续机会。

---

## 四、对 Phase 1 复用的接口清单

### 4.1 C 组：计划与合流（建议零重写复用）

| 能力 | 符号 | 文件:行号 | 签名要点 | 复用注意 |
|------|------|----------|---------|---------|
| 计划生成 | `buildTradePlans` | `trade-plans.ts:123` | `(bars, current:PlanStructure, snapshot:(prefix)=>PlanStructure, session?) => {tradePlans, decision, planSession?}` | 必须由调用方提供 `snapshot`；`chan.ts:470` 传的是 `prefix=>core(prefix,mode)` |
| 计划定价 | `freshPlan` | `trade-plans.ts:16` | `(bars, structure, side) => TradePlan` | **未导出** → 要么在 Phase 1 导出，要么逐行复刻 L17-52 |
| 计划状态机 | `evaluateTradePlan` | `trade-plans.ts:56` | `(plan:TradePlan, candles:Bar[]) => TradePlan` | 只产出 `status`，不产出成交价 |
| 方向决策 | `coordinateTradePlans` | `trade-plans.ts:92` | `(plans, bias, asOf) => {tradePlans, decision}` | 60/40 阈值在 L95 |
| 合流总装 | `buildConfluence` | `confluence.ts:152` | `(candles, macdPoints, context, deriveHigherDirection) => Confluence` | 需外部提供 MACD 序列与高周期方向回调 |
| MACD 合流 | `evaluateMacdConfluence` | `confluence.ts:13` | `(points, price) => MacdConfluence` | `MacdPoint` 类型未导出（L7） |
| 量比 | `evaluateRelativeVolume` | `confluence.ts:30` | `(candles, context?) => VolumeConfluence` | 非加密日内用"同交易所时刻"，样本 <5 即 insufficient（L46） |
| 高周期合流 | `evaluateHigherConfluence` | `confluence.ts:101` | `(context, asOf, deriveDirection) => HigherConfluence` | `asOf` 必须是当前 bar 的 `candleAvailableAt` |
| 高周期陈旧度 | `higherDataStale` | `confluence.ts:91` | `(lastAvailable, asOf, market, interval) => boolean` | 2 倍周期容差（commodity 用交易分钟） |
| 单侧评分 | `assessConfluenceSide` | `confluence.ts:129` | `(side, macd, volume, higher) => ConfluenceSide` | 合取逻辑（L146-148） |

**关键规则表（Phase 1 需与 Phase 0 保持一致）**

| 规则 | 值 | 出处 |
|------|----|------|
| 结构倾向百分比 | `long = clamp(50+Σfactor, 10, 90)`；`short = 100-long`；<35 根 = 50 | `chan.ts:321-322` |
| 中枢位置因子 | `price>center.high ? +18 : price<center.low ? -18 : 0` | `chan.ts:311、316` |
| 线段方向因子 | `±12` | `chan.ts:317` |
| 最近笔因子 | `±7` | `chan.ts:318` |
| MACD 动量因子 | `round(clamp(hist/price*15000, -10, 10))` | `chan.ts:312、319` |
| 计划方向阈值 | `bias.long>=60 → long`；`bias.short>=60 → short`；否则 neutral | `trade-plans.ts:95` |
| 入场带宽度 | `triggerPrice ± 0.25*vol` | `trade-plans.ts:35` |
| 触发偏移 | `boundary ± 0.10*vol` | `trade-plans.ts:34` |
| 执行缓冲 `vol` | `max(price*0.002, min(ATR14, price*0.1))` | `trade-plans.ts:20` |
| 目标 | `T1 = 1.5R`、`T2 = 2.5R`（多端用 `entryHigh` 基准） | `trade-plans.ts:41` |
| 计划到期 | 生成后 12 根已收盘 K 线未触发 → `invalidated` | `trade-plans.ts:83` |
| 结构可见性 | 一律用 `confirmedAt <= t`，不能用 `index <= t` | `trade-plans.ts:22-23` |

### 4.2 D 组：撮合语义（Phase 1 必须原样保留）

| 语义 | Phase 0 实现 | 出处 | 复用要求 |
|------|-------------|------|---------|
| 入场时点 | 确认 bar 之后**下一根** bar 的开盘 | `forecast-validation.ts:124-127` | 不得改为确认 bar 收盘价成交 |
| 入场可用性 | `entryAt < conditionAt` → 拒绝 | `:128` | 必须保留（防"确认前成交"） |
| 入场价 | `next.open*(1+sign*slippage)` | `:129` | 滑点方向必须**不利** |
| 入场带 | `entry ∈ [zoneLow, zoneHigh]` 否则跳过 | `:130` | 不允许追价、不允许延后补成交 |
| 同 Bar 确认冲突 | `condition && (stopped \|\| target1)` → `ambiguous-confirmation`，不入场 | `:113` | 不得假设订单顺序 |
| 同 Bar 出场冲突 | 仅 `stopped&&targeted&&!gapStop&&!opensAtTarget` 时用分钟线；否则 `ambiguous-exit` 不计收益 | `:144-153` | 不得默认止盈优先 |
| 止损优先 | 有止损且目标同时触达 → 按止损 | `:145-146` | 保守原则，不得反转 |
| 跳空止损 | 开盘越止损 → `gap-stop`，按 `open` 成交 | `:135、145-146` | 必须惩罚跳空 |
| 跳空止盈 | 开盘越目标仍按**目标价**成交 | `:144-146` | 不得给跳空改善 |
| 出场价 | `rawExit*(1-sign*slippage)` | `:154` | 滑点方向必须**不利** |
| 费用公式 | `net = sign*(exit-entry) - (entry+exit)*fee` | `:154` | 双边计费 |
| 收益率 | `netReturnPct = net/entry*100`；`netR = net/Math.abs(entry-invalidationPrice)` | `:155` | R 分母用冻结止损 |
| 默认成本 | fee 5 bps / slippage 3 bps，上限 <1000 bps | `:36、:40` | — |
| funding | **不建模** | `:239` | Phase 1 若要加必须在报告中单列 |
| 止盈层级 | 只做 T2；不做 T1 部分止盈 | `:232` | — |
| A 股做空 | `ineligible-short` | `:123` | — |
| A 股 T+1 | 无法确立 → `restricted-exit`，不给收益 | `:139-142` | — |
| 单仓位 | 按 `entryAt` 升序，早者占用；`open` 未结案占用到 fold 结束 | `:162-174` | — |
| fold 结构 | 严格时间递增，warmup ≥60 bar，无洗牌无调参 | `:192-229` | — |
| 统计口径 | 仅 `closed` 计入收益；`ambiguousExits` 单列 | `:176、:182` | 不得把 ambiguous 计入分母或分子 |

### 4.3 类型字段（逐字段，Phase 1 直接引用）

| 类型 | 文件:行号 | 关键字段 |
|------|----------|---------|
| `StructureLine` | `market-types.ts:10` | `from/to:Point; direction:'up'\|'down'; confirmed:boolean; confirmedAt:number; priceRange?` |
| `Fractal` | `market-types.ts:11` | `Point & {type:'top'\|'bottom'; confirmedAt:number}` |
| `Center` | `market-types.ts:12` | `startIndex; endIndex; low; high; level:string; status:'active'\|'broken'`（**无 confirmedAt**） |
| `TradeSetup` | `market-types.ts:18` | `status:'conditional'` only；`anchor:Point; offset:number` |
| `TradePlan` | `market-types.ts:20-29` | 见 C.1(5)（**无成交价**） |
| `TradePlanSession` | `market-types.ts:30` | `{version:1; asOf:number; close:number; plans:TradePlan[]}` |
| `TradeDecision` | `market-types.ts:31-37` | 见 C.1(6) |
| `Analysis` | `market-types.ts:38` | 含 `fractals` / `strokes` / `segments` / `centers` / `signals` / `macd` / `scenarios` / `tradeSetups` / `tradePlans` / `planSession` / `decision` / `confluence` / `bias` / `calibration` / `warnings` / `ruleVersion` |
| `ForecastValidationOutcome` | `forecast-validation.ts:27-35` | `status`（14 种）、`entryPrice?`、`exitPrice?`、`exitReason?`、`intrabarResolution?`、`netReturnPct?`、`netR?` |
| `ForecastValidationCosts` | `forecast-validation.ts:13` | `{feeBps:number; slippageBps:number}` |
| `Confluence` | `confluence-types.ts:64-73` | `advisory:true; asOf; macd; volume; higher; long; short` |
| `HigherConfluence` | `confluence-types.ts:42-48` | `{interval; status; direction; bars; asOf}`（`asOf` 是高周期最后一根的可用时刻） |

---

## 五、发现的缺陷与建议

> 只写建议，未改任何代码。

| ID | 严重度 | 文件:行号 | 问题 | 建议修复方向 |
|----|--------|----------|------|-------------|
| F-A1 | **high** | `chan.ts:278`、`chan.ts:284`、`market-types.ts:12` | `Center` 没有 `confirmedAt`，而最后一个 `active` 中枢会随新线段**延伸 `endIndex` 并翻转为 `broken`**。下游（`trade-plans.ts:25`）只能用 `endIndex>=last.index-24` 近似可见性，无法判定"该中枢在 t 时刻是否可知"。若 Phase 1 缓存结构再回填，会形成隐式未来函数。 | 给 `Center` 增加 `confirmedAt:number`（取破坏它的那根已确认线段的 `confirmedAt`；`active` 则取当前前缀末根索引），并在下游一律用 `confirmedAt<=t` 准入；`active` 中枢标注"未定型"供 UI 提示。 |
| F-A2 | **high** | `chan.ts:78-84`、`chan.ts:94-99` | 尾根合并 K 线被新 K 线包含时会改写 `high/low`（L82-84），可能使 `merged[i]` 的顶/底分型**消失**——即使该分型此前已被赋予 `confirmedAt <= t`。分型丢失会经 `pivots` 影响末笔端点。 | 在 `MergedBar` 上记录 `sealedIndex`（其后不再可能被包含合并的位置），只有 `sealed` 的合并 K 线才允许产分型；或对已输出分型做"撤销"审计并输出 `revokedAt`，让 Phase 1 能识别重绘。 |
| F-A3 | medium | `chan.ts:55`、`confluence.ts:153` | `b.closed === false` 才剔除，`closed === undefined` 被当作**已收盘**，未收盘 K 线会进入结构/评分/合流。生产 7 处构造点均显式设置 `closed`（`market-data.ts:500、566、587、629、660、683、702`），但契约层面是"默认可信"。 | 改为白名单语义：仅 `b.closed === true` 放行（或引入 `market` 侧的 `requireClosed` 开关），并对 `undefined` 计入 `invalid` 计数上报。 |
| F-A4 | medium | `chan.ts:171` | `developing()` 产出的**未确认**线段也填了 `confirmedAt:lines[lines.length-1].confirmedAt`，字段语义被稀释；若下游只判 `confirmedAt<=t` 而漏判 `confirmed`，会把"还在演化的线段"当成历史事实。 | `confirmed:false` 时把 `confirmedAt` 设为 `Infinity`（或增设 `provisional:true`），让"未确认"在字段层面不可被误读。 |
| F-A5 | low | `chan.ts:308-309` | `const segment=segments.filter(x=>x.confirmed).slice(-1)[0]` 与 `const center=centers[centers.length-1]` 口径不一致：线段取已确认末段，中枢直接取末个（可能是 `active`）。 | 中枢也按 `status==='broken'` 或 `confirmedAt` 过滤，或在 `bias` 里区分"已定型中枢"与"演化中中枢"。 |
| F-B1 | low | `higher-from-primary.ts:136-137` | `merge(rows,group.time)` 在闭合闸门**之前**调用，且 `merge` 硬编码 `closed:true`（L45），当前仅靠 L137 的 `candleAvailableAt(candle,...)>asOf` 兜住。属"顺序正确但结构脆弱"。 | 把 L136 移到闸门之后，或让 `merge()` 接受 `closed` 参数并由调用方显式传入判定结果。 |
| F-B2 | low | `higher-from-primary.ts:80-81` | `groups.set(start,[...(groups.get(start)??[]),c])` 每根 bar 复制整组，O(n²) 内存/时间；长历史（1m→4h）会明显变慢。 | 改为 `const g=groups.get(start); g?g.push(c):groups.set(start,[c]);`。 |
| F-B3 | low | `higher-from-primary.ts:157` | `delayNotice` 仅被拼接成文案，未参与任何闸门；若上游把该文案当成"延迟已生效"的依据，会误判。 | 在 `delayNotice` 文案中明确"延迟由 candleAvailableAt 数值化建模"，或在返回对象上增加机器可读的 `delaySeconds` 字段。 |
| F-C1 | **high** | `trade-plans.ts:47`、`trade-plans.ts:55`、`trade-plans.ts:82`、`market-types.ts:20-29` | `TradePlan` 与 `evaluateTradePlan` **不产生任何成交价**（无 `entryPrice`/`exitPrice`/费用字段），`status` 只是价格事件。Phase 1 若直接把 `TradePlan.rr1/rr2` 或 `status` 当收益来源，会得到"零滑点零费用、按结构价成交"的乐观结果。 | 复用 `trade-plans` 只用于**方向与价位生成**；PnL 必须走 `forecast-validation.ts` 的撮合语义（开盘成交 + 不利滑点 + 双边费用）。若要复用计划级 PnL，需新增 `entryPrice/exitPrice/fees` 字段并显式标注"模型事件价"。 |
| F-C2 | medium | `trade-plans.ts:16` | `freshPlan` **未导出**，Phase 1 要做到"零重写复用"必须复刻 L17-52 的定价与结构准入规则（含 ATR、vol 上下限、stop 的 max/min 嵌套），极易产生行为漂移。 | 导出 `freshPlan`（或抽出 `planLevels()` 纯函数），并为它补一个"给定固定结构 + 固定 bar 序列 ⇒ 固定输出"的快照测试。 |
| F-C3 | medium | `trade-plans.ts:39` | 空头止损上限用 `entryLow*1.3`（价格比例），多头用 `entryLow-vol*2`（波动比例），两种口径不对称；低价标的（如 0.01 元）空头会被允许 30% 的风险距离，导致 `rr1/rr2` 与多头不可比。 | 统一为波动口径（如 `entryLow+vol*2`），或对比例上限加 `min(vol*2, ...)` 约束；并在 `basis` 文案里披露口径差异。 |
| F-C4 | medium | `trade-plans.ts:68`、`trade-plans.ts:72` | `target1` 命中只改 `statusReason` 文本（L72），不进状态、不给收益；`target_reached` 仅在 T2 出现（L71）。`rr1` 字段实际无法被统计验证。 | 增加 `target1At` 字段或 `t1_reached` 子状态，使 `rr1` 可被独立统计；或在文档中明确 `rr1` 仅为投影、不参与统计。 |
| F-C5 | low | `confluence.ts:153` | `candles.filter(c => c.closed !== false)` 与 F-A3 同源：`undefined` 视为收盘。 | 与 F-A3 一并改为 `=== true` 白名单。 |
| F-C6 | low | `confluence.ts:30`、`confluence.ts:46` | 非加密日内量比只用"同交易所时刻"的样本，要求 `history.length >= 5`，多数标的会长期 `insufficient`，使合流三因子退化为二因子。 | 在 `reason` 里区分"样本不足"与"零成交量"，并对 `slot` 模式提供"最近 N 个同类时段"的可配置上限；阈值改为可配置。 |
| F-D1 | medium | `forecast-validation.ts:54` | `if(b.low<=0)closed.length=0;` 遇到负价 bar 会**静默清空全部已积累的历史**（不抛错、不计数），可能出现"样本量看起来正常但内容已被截断"的结果，与本文件 L42 注释宣称的"reject malformed rather than repair"不一致。 | 改为显式记录 `negativePriceBars` 计数并在返回 `data` 里披露，或抛错要求剔除该标的历史；至少不要把清空动作藏在循环里。 |
| F-D2 | medium | `forecast-validation.ts:113`、`:151`、`:176` | `ambiguous-confirmation` / `ambiguous-exit` 被**排除**出收益统计（只统计 `closed`）。这两类恰恰对应"高波动、双触"的 bar，排除后均值收益有系统性选择偏差，且样本量会被高估的 `published` 掩盖。 | 在 `summarizeForecastValidation` 中同时输出"含 ambiguous 的悲观/乐观边界"（把 ambiguous 分别记为止损/止盈），让偏差可量化；并在报告里并列 `completed` 与 `ambiguousExits` 分母。 |
| F-D3 | medium | `forecast-validation.ts:171` | `busyUntil = o.exitAt ?? Infinity`：一个 `open`（未结案）仓位会把**整个 fold 剩余全部候选**判为 `overlap-rejected`，tail 越长样本损失越大。`L161` 注释承认这一点，但对样本量的影响未量化。 | 增加 `overlapRejectedByOpen` 计数并在 `coverage` 中披露；或提供"按 fold 末强制平仓（mark-to-last-close）"的替代口径作为敏感性分析。 |
| F-D4 | low | `forecast-validation.ts:128`、`:241` | `entryAt >= conditionAt` 取等号，等价于零处理延迟假设（已在 L241 披露）。真实环境可能同时刻拿不到开盘价。 | 增加 `executionDelaySeconds` 参数（默认 0），使等号情形可被显式收紧；报告中并列显示 0s 与 +Xs 两档。 |
| F-D5 | low | `forecast-validation.ts:228`、`:235` | 各 fold 内已执行单仓位约束，但跨 fold 汇总（`baseline.push(...)`）后不再约束，聚合均值里可能出现"相邻 fold 同时持仓"。`L238` 已说明"每个窗口从空仓开始"，但聚合口径未对应披露。 | 在聚合摘要里增加 `foldBoundaryOverlaps` 计数，或对聚合结果改用"逐 fold 均值再平均"的口径。 |
| F-D6 | low | `forecast-validation.ts:239` | funding 未建模（明示），对永续合约类标的的历史收益会系统性偏乐观（多头在正资金费期被高估）。 | 至少增加 `fundingBpsPerBar` 占位参数并在结果中输出"未含资金费"的显式标记；Phase 1 若涉及永续合约必须补齐。 |

---

## 六、审计结论

1. **无严格意义的未来函数**：四个文件全部是"传入前缀的纯函数"，循环上界与取值域都不越过 `candles.length-1`；`confirmedAt` 字段在 `chan.ts` 内被正确生成，`higher-from-primary.ts` 与 `forecast-validation.ts` 用 `candleAvailableAt` 做了显式可用性闸门。
2. **`chan.ts` 存在尾部事后重绘（非未来函数，但会诱发隐式未来函数）**：尾根合并 K 线 → 末分型 → 末笔 → `developing` 线段 → 最后一个 `active` 中枢这条链会随新数据变化；已确认且不在尾部的笔/线段/中枢是稳定的。
3. **`Center` 缺 `confirmedAt` 是本轮最需要修的结构性缺口（high）**：没有它，任何基于中枢的下游都无法证明"t 时刻可知"，这是 Phase 1 复用时最容易踩的坑。
4. **不是乐观撮合**：`forecast-validation.ts` 采用"下一根开盘成交 + 不利滑点 + 双边费用 + 同 Bar 双触止损优先 + 无法判定即不结案 + 出场不给跳空改善"，显著偏保守；`trade-plans.ts` 不撮合、只记价格事件，其 `rr1/rr2` 不可直接当收益。
5. **可安全用于逐 Bar 回测，但有三个前置条件**：(a) 每个 Bar 用**自己的前缀**重算结构，禁止用全量历史结构回填；(b) 结构准入一律用 `confirmedAt <= t`（并对 `Center` 先补字段）；(c) PnL 只走 `forecast-validation.ts` 的撮合语义，且报告必须并列 `completed` 与 `ambiguous-*` 的分母，otherwise 均值收益含选择偏差。

---

### 附一：审计快照一致性

- 本报告全部行号对应提交 `d93677c` 的**工作树原样内容**。
- 审计期间（15:06–15:12 +08:00）已核对：5 个被审计文件 `mtime` 均为 2026-11-29 13:34:05，且 `git status --porcelain -- work/chan-market/lib/{chan,higher-from-primary,trade-plans,confluence,forecast-validation}.ts` **无输出**，即审计对象与 HEAD 一致，行号可复现。
- 同期工作树中另有其他协作者在改动的文件（**不在本审计范围、本报告未覆盖**）：`work/chan-market/scripts/validate-forecast.ts`（M）、`work/chan-market/lib/forecast-phase0.ts`（新增）、`work/chan-market/scripts/audit-repainting.ts`（新增）、`work/chan-market/scripts/phase0-fetch.ts`（新增）。若这些文件后续成为 Phase 1 的入口，需单独审计。
- 本审计**未做任何源码修改**，唯一写入文件为本报告。

### 附二：本次审计中标记为「未确认」的条目

| 条目 | 原因 |
|------|------|
| 所有实时/历史适配器是否都显式设置 `closed` | 已核对 `lib/market-data.ts` 的 7 处构造（L500/566/587/629/660/683/702）与 `live-candle.ts:56`（`closed:false`），均显式；但 app/server 层是否另有 candlestick 构造点未逐处穷举，故 F-A3 的实际暴露面**未完全确认**。 |
| `equity-four-hour.ts` 的 `scheduledBuckets` 是否覆盖全部市场时段/半日市 | 仅核对了闭合判定（L70/L76）与 `now` 语义，未逐行核对槽位表；不影响 B 组"只输出已闭合父柱"的结论。 |
| `chan.ts` 中 `buildSegments` 复杂包含/缺口组合是否会在极端数据下产生 `confirmed` 线段端点漂移 | 从代码路径推断只有尾部会变（pivot 替换仅作用于 `pivots.at(-1)`），但未用大规模随机数据做经验验证，属**代码推断结论**。 |
