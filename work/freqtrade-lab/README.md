# Freqtrade 策略深度回测与 Dry-Run 实验室（Binance USD-M + Hyperliquid）

本目录是 `trend-workbench` 的独立 **Freqtrade 2026.3** 量化研究、历史回测与实时模拟盘（Dry-Run）实验室。与实盘引擎 `work/trade-engine/` 完全隔离，绝不触碰任何实盘密钥或真实资金下单通道。

## 一、核心能力

1. **100% 实盘信号对齐（Parity）**：`user_data/strategies/chan_lab/` 精确复现 `work/trade-engine/src/strategy/` 的缠论 K 线包含、新笔、笔中枢、线段中枢、MACD 笔背驰、严格因果 `R1~R5` 五态分类、180 天滚动币种性格分型（A/B/C/D）及 `M2_TRIPLE (C1 + P1 + C4)` 全链路（实测 Python vs TypeScript 逐根信号 Jaccard **100.00% / 590-of-590**，且通过 Freqtrade 原生 `lookahead-analysis` **零未来函数认证**）。
2. **双交易所支持（Binance USD-M 永续 + Hyperliquid 永续）**：
   - **Binance USD-M Futures**：支持 48 币 5 年完整历史 K 线、8h 真实资金费率与精确 `takerBuyRatio` 回测及实时 Dry-Run；
   - **Hyperliquid Perpetuals**：支持基于公共 `/info` API 的原生近期 K 线与 1h 资金费率回测，以及开箱即用的实时行情 **Dry-Run 模拟盘**（默认 `dry_run: true`，严禁真实下单）。
3. **可控可快速回测迭代流水线**：
   - `scripts/build_feature_cache.py`：48 币 × 5 年零前视因果信号缓存（单次多币种回测提速 ~25×）；
   - `scripts/lab_runner.py`：声明式实验矩阵批量回测引擎（自动计算 DSR、CSCV-PBO、Empirical Kelly、年度与子策略归因）；
   - `scripts/gate_evaluator.py`：6 道自动化上线硬门禁评审引擎（拒绝尖峰过拟合）。

## 二、快速上手命令

### 1. 一键环境检测与目录初始化
```powershell
powershell -ExecutionPolicy Bypass -File work\freqtrade-lab\scripts\setup-freqtrade.ps1
```

### 2. 数据同步与零前视缓存构建
```powershell
# 同步 48 币 5 年 Binance USD-M 永续数据（1h/4h/1d + 8h funding + taker_buy）
& "F:\codex_project\Freqtrade\freqtrade\.venv\Scripts\python.exe" work\freqtrade-lab\scripts\download_universe.py

# 同步 11 币 Hyperliquid 原生永续 K 线与 1h 资金费率
& "F:\codex_project\Freqtrade\freqtrade\.venv\Scripts\python.exe" work\freqtrade-lab\scripts\download_hyperliquid_snapshot.py

# 构建 48 币 × 5 年严格因果信号缓存（用于 25x 加速批量矩阵研究）
& "F:\codex_project\Freqtrade\freqtrade\.venv\Scripts\python.exe" work\freqtrade-lab\scripts\build_feature_cache.py
```

### 3. 运行历史回测与零未来函数审计
```powershell
# 现役 M2_TRIPLE 3 年回测（12 bps 成本，600U 1x 逐仓）
powershell -ExecutionPolicy Bypass -File work\freqtrade-lab\scripts\run-backtest.ps1 -Strategy ChanM2TripleStrategy -Timerange 20231204-20261130 -Fee 0.0012

# Freqtrade 原生零未来函数审计（关闭缓存全量实时重算）
powershell -ExecutionPolicy Bypass -File work\freqtrade-lab\scripts\run-backtest.ps1 -Strategy ChanM2TripleStrategy -Timerange 20250901-20260301 -Lookahead

# 运行声明式实验矩阵
& "F:\codex_project\Freqtrade\freqtrade\.venv\Scripts\python.exe" work\freqtrade-lab\scripts\lab_runner.py work\freqtrade-lab\user_data\experiments\experiment_matrix.json
```

### 4. 启动实时行情 Dry-Run（不下单，模拟撮合）
```powershell
# Hyperliquid 实时永续 Dry-Run（USDC 逐仓，不下单）
powershell -ExecutionPolicy Bypass -File work\freqtrade-lab\scripts\run-dryrun-hyperliquid.ps1 -Strategy ChanM2TripleStrategy

# Binance USD-M Futures 实时永续 Dry-Run（USDT 逐仓，不下单）
powershell -ExecutionPolicy Bypass -File work\freqtrade-lab\scripts\run-dryrun-binance.ps1 -Strategy ChanM2TripleStrategy
```

### 5. 运行核心因果与风控单元测试 + Parity 对账
```powershell
& "F:\codex_project\Freqtrade\freqtrade\.venv\Scripts\python.exe" -m unittest work\freqtrade-lab\tests\test_chan_lab.py -v
& "F:\codex_project\Freqtrade\freqtrade\.venv\Scripts\python.exe" work\freqtrade-lab\scripts\parity_check.py
```

## 三、目录结构

| 路径 | 职责 |
| :--- | :--- |
| `user_data/strategies/chan_lab/` | 缠论核心 `chan_core.py`、因果五态 `chan_regime.py`、180d 性格分型与 3D 路由 `archetype_router.py`、宏观牛熊震荡识别 `macro_regime.py`、风险与统计数学 `risk_math.py` |
| `user_data/strategies/ChanM2TripleStrategy.py` | 现役实盘 `M2_TRIPLE (C1+P1+C4)` 100% 对齐版 Freqtrade 策略 |
| `user_data/strategies/Regime{BullBreakout,BearShort,SidewaysMR}Strategy.py` | 牛市 / 熊市 / 震荡市三大宏观环境专精策略 |
| `user_data/strategies/Adaptive3DRouterStrategy.py` | 3D「场景 × 空间 × 时间」自适应多策略路由引擎 |
| `user_data/config_{binance,hyperliquid}_{backtest,dryrun}.json` | Binance 与 Hyperliquid 回测与 Dry-Run 标准配置文件 |
| `scripts/run_{regime,universe_3d,validation_system,capital_leverage}_study*.py` | 四大探索课题全自动 Freqtrade 实证主程序 |

## 四、复用资产

后续策略研究、实盘验收和红队审计优先参考：

- [量化研究与实盘工程资产包](../../md/量化研究与实盘工程资产包_20261206/00_总索引.md)
