# Phase 0 生命周期复跑报告（2026-11-30）

## 结论

**0 / 240 组通过门禁。** 修复“当根 K 线自证”、加入冻结计划、锚点去重、止损冷却、TP1 出场与净 RR 过滤后，策略仍未跑出可上线的正期望。建议继续 PAPER，不恢复真实资金 PLAN_FIRST。

关键数字（合约 8 bps + 真实资金费，market 入场）：

| 标的/周期 | 变体 | IS 净期望 | OOS 笔数 | OOS 净期望 | OOS 夏普 | PF |
| --- | --- | --- | --- | --- | --- | --- |
| BTC 1h | base-tp2 | -0.156% | 90 | +0.026% | 0.59 | 1.10 |
| BTC 1h | lifecycle-tp2 | -0.142% | 81 | +0.042% | 0.89 | 1.16 |
| BTC 1h | lifecycle-tp1（实盘口径） | -0.142% | 86 | -0.036% | -1.20 | 0.82 |
| BTC 1h | lifecycle-tp1-netrr | -0.153% | 7 | +0.388% | 1.63 | 2.27 |
| ETH 1h | lifecycle-tp1（实盘口径） | -0.156% | 78 | -0.205% | -5.85 | 0.38 |
| SOL 1h | lifecycle-tp1（实盘口径） | -0.126% | 70 | -0.122% | -2.90 | 0.61 |

所有变体的最高 OOS 净期望：

- `base-tp2`：+0.088%（BTC 1h 5 bps spot market，OOS 90 笔）
- `lifecycle-tp2`：+0.104%（BTC 1h 5 bps spot market，OOS 81 笔）
- `lifecycle-tp1`：+0.042%（ETH 4h 5 bps spot market，样本不足）
- `lifecycle-tp1-netrr`：+0.460%（BTC 1h 15 bps spot market，OOS 仅 6 笔）

## 解读

1. **执行语义修复没有创造 alpha。** 锚点去重与冷却把交易笔数压低了约 10%–20%，但 IS/OOS 净期望没有转正；原先 0/60 的结论在修复后仍是 0/240。
2. **TP1 比 TP2 更差。** 实盘 `TP1_FULL` 的单笔盈亏比更低，16 bps 往返摩擦占比更高；BTC 1h 合约从 TP2 的 +0.042% 变成 TP1 的 -0.036%。
3. **净 RR 过滤能提高单笔期望，但样本量崩塌。** 1.2 的净 RR 门槛把 OOS 笔数压到个位数，无法满足 200/80 笔门禁；不能作为恢复 LIVE 的依据。
4. **Phase 0 基线本身没有锚点去重。** `observation.id` 含 `lastClosedTime`，`seen` 是按 bar 去重；`geometrySeen` 只标记重复几何、不过滤。因此本报告的 `lifecycle` 变体是**新增规则**，不是“恢复原有去重”。

## 方法

- 数据集：BTC/ETH/SOL × 1h/4h，2024-11-29 至 2026-11-29，共 6 组。
- 场景：现货单边 5/10/15/20 bps + 合约单边 8 bps + 真实 8h 资金费率均值。
- 入场：`market`（次根开盘）与 `limit_mid`（区间中轴限价，TTL 2 根）。
- 变体：
  - `base-tp2`：现有基线，TP2 出场，无锚点去重/冷却。
  - `lifecycle-tp2`：冻结计划 + 锚点去重 + 止损后 4 根冷却，TP2。
  - `lifecycle-tp1`：同上，TP1 出场（对应实盘 `TP1_FULL`）。
  - `lifecycle-tp1-netrr`：再叠加净 RR ≥ 1.2。
- 门禁：OOS 笔数 ≥ 200（4h ≥ 80）、OOS 净期望 > 0、OOS 夏普 ≥ 1.2、最大回撤 ≤ 15%。
- 统计为单笔 1 单位名义、不复利；同 bar 双触按先止损结算；跳空止盈不给价格改善。

## 产物

- 明细报告：[phase0-lifecycle.md](../work/trade-engine/reports/phase0-lifecycle.md)
- 原始数据：[phase0-lifecycle.json](../work/trade-engine/reports/phase0-lifecycle.json)
- 复跑脚本：[phase0-lifecycle.ts](../work/chan-market/scripts/phase0-lifecycle.ts)

## 建议

- 保持 `planLifecycle` 默认关闭或仅 PAPER；在出现新的正 OOS 净期望之前，不恢复真实资金。
- 下一步应回到策略过滤条件本身（入场质量、波动率/趋势过滤、止损距离、TP1/TP2 选择），而不是继续给负期望信号叠工程补丁。
- 若要把实盘切到 TP2 或 `SPLIT_50_50`，必须先单独验证对应出场口径；本轮 TP1 口径明确更差。