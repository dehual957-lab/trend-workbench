# Phase 1 · 缠论策略多维离线归因实验

生成时间：2026-11-30T13:37:03.637Z　|　运行耗时：0.5 秒

## 口径

- 观测：`validationClosedBars`；根数滚动窗口 `800`；`penMode=new`；`skipCalibration=true`；`skipTradePlans=true`；冻结 forecast 后才允许进入仿真。
- 切分：与 Phase 0 相同，`warmupFraction=0.4`、`oosRatio=0.3`；IS 与 OOS 各自在块结束处截断，不使用后块数据。
- 成本：Gross 为 0 成本；Net 为单边 8 bps（5 bps fee + 3 bps slippage，往返 16 bps），并扣除 manifest 的真实 `fundingBps8h × 持仓小时 / 8`。
- 执行：`confirmed_market` 为最多 12 根收盘确认、次根开盘入场；`unconfirmed_limit_live` 仅对 `pullback`/`rebound` 在 1–12 根内以冻结 trigger 挂 GTC。
- 悲观规则：同一根同时触及止损/目标时先止损；跳空止损用开盘价；跳空止盈不获得优于目标的成交价。
- 生命周期：先按过滤条件选候选，再仿真；最后按时间执行同锚点去重、单仓互斥、止损后 4 根冷却。被过滤候选不占仓。
- 统计单位：单笔一单位名义本金，不滚复利；Sharpe 按样本跨度内交易频率年化；最大回撤为净收益百分点的累计峰谷差。

## 数据与缓存

| 标的 | 周期 | 收盘K线 | 观测 | 缓存命中 | 资金费均值/8h |
| --- | --- | ---: | ---: | --- | ---: |
| BTCUSDT | 1h | 17519 | 6844 | 是 | 0.4327 bps |
| BTCUSDT | 4h | 4379 | 1590 | 是 | 0.4327 bps |
| ETHUSDT | 1h | 17519 | 6486 | 是 | 0.3738 bps |
| ETHUSDT | 4h | 4379 | 1598 | 是 | 0.3738 bps |
| SOLUSDT | 1h | 17519 | 6488 | 是 | 0.0510 bps |
| SOLUSDT | 4h | 4379 | 1571 | 是 | 0.0510 bps |

## 表 1 · 入场语义对比

| 组 | 入场模型 | 出场 | 样本 | 笔数 | 胜率 | 毛均值 | 净均值 | 均值净R | PF | 夏普 | 最大回撤 |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| BTCUSDT 1h | confirmed_market | TP1_STRUCT | IS | 123 | 47.2% | -0.003% | -0.165% | -0.43 | 0.49 | -3.68 | 22.045% |
| BTCUSDT 1h | confirmed_market | TP1_STRUCT | OOS | 43 | 62.8% | 0.189% | 0.026% | 0.01 | 1.12 | 0.52 | 2.814% |
| BTCUSDT 1h | confirmed_market | TP2_STRUCT | IS | 120 | 39.2% | 0.050% | -0.113% | -0.29 | 0.70 | -1.84 | 16.140% |
| BTCUSDT 1h | confirmed_market | TP2_STRUCT | OOS | 41 | 53.7% | 0.310% | 0.147% | 0.23 | 1.55 | 1.96 | 3.148% |
| BTCUSDT 1h | unconfirmed_limit_live | TP1_STRUCT | IS | 686 | 27.4% | -0.085% | -0.247% | -0.84 | 0.32 | -13.84 | 169.120% |
| BTCUSDT 1h | unconfirmed_limit_live | TP1_STRUCT | OOS | 305 | 27.9% | -0.059% | -0.220% | -0.92 | 0.29 | -15.95 | 67.806% |
| BTCUSDT 1h | unconfirmed_limit_live | TP2_STRUCT | IS | 611 | 21.1% | -0.087% | -0.249% | -0.83 | 0.40 | -10.59 | 153.478% |
| BTCUSDT 1h | unconfirmed_limit_live | TP2_STRUCT | OOS | 268 | 22.4% | -0.038% | -0.200% | -0.84 | 0.43 | -9.70 | 54.729% |
| BTCUSDT 4h | confirmed_market | TP1_STRUCT | IS | 42 | 40.5% | -0.067% | -0.235% | -0.38 | 0.59 | -1.64 | 10.973% |
| BTCUSDT 4h | confirmed_market | TP1_STRUCT | OOS | 20 | 35.0% | -0.223% | -0.392% | -0.57 | 0.31 | -3.96 | 8.240% |
| BTCUSDT 4h | confirmed_market | TP2_STRUCT | IS | 39 | 28.2% | -0.103% | -0.274% | -0.39 | 0.62 | -1.43 | 10.695% |
| BTCUSDT 4h | confirmed_market | TP2_STRUCT | OOS | 18 | 16.7% | -0.430% | -0.603% | -0.89 | 0.18 | -6.11 | 11.665% |
| BTCUSDT 4h | unconfirmed_limit_live | TP1_STRUCT | IS | 156 | 26.9% | -0.188% | -0.353% | -0.61 | 0.43 | -5.11 | 55.002% |
| BTCUSDT 4h | unconfirmed_limit_live | TP1_STRUCT | OOS | 75 | 22.7% | -0.258% | -0.422% | -0.78 | 0.28 | -8.72 | 31.670% |
| BTCUSDT 4h | unconfirmed_limit_live | TP2_STRUCT | IS | 145 | 21.4% | -0.186% | -0.354% | -0.54 | 0.49 | -4.24 | 51.263% |
| BTCUSDT 4h | unconfirmed_limit_live | TP2_STRUCT | OOS | 65 | 15.4% | -0.146% | -0.313% | -0.74 | 0.51 | -3.44 | 26.169% |
| ETHUSDT 1h | confirmed_market | TP1_STRUCT | IS | 159 | 48.4% | 0.012% | -0.149% | -0.34 | 0.61 | -2.80 | 24.335% |
| ETHUSDT 1h | confirmed_market | TP1_STRUCT | OOS | 44 | 40.9% | -0.083% | -0.244% | -0.54 | 0.37 | -4.97 | 12.455% |
| ETHUSDT 1h | confirmed_market | TP2_STRUCT | IS | 148 | 33.8% | 0.004% | -0.158% | -0.35 | 0.69 | -2.04 | 27.503% |
| ETHUSDT 1h | confirmed_market | TP2_STRUCT | OOS | 43 | 30.2% | 0.013% | -0.148% | -0.32 | 0.69 | -1.75 | 8.036% |
| ETHUSDT 1h | unconfirmed_limit_live | TP1_STRUCT | IS | 695 | 28.2% | -0.150% | -0.311% | -0.73 | 0.33 | -14.19 | 216.127% |
| ETHUSDT 1h | unconfirmed_limit_live | TP1_STRUCT | OOS | 289 | 26.0% | -0.140% | -0.301% | -0.87 | 0.24 | -17.79 | 88.002% |
| ETHUSDT 1h | unconfirmed_limit_live | TP2_STRUCT | IS | 620 | 20.0% | -0.168% | -0.329% | -0.73 | 0.38 | -11.64 | 203.799% |
| ETHUSDT 1h | unconfirmed_limit_live | TP2_STRUCT | OOS | 265 | 18.5% | -0.128% | -0.290% | -0.87 | 0.35 | -11.77 | 78.483% |
| ETHUSDT 4h | confirmed_market | TP1_STRUCT | IS | 36 | 38.9% | -0.240% | -0.405% | -0.33 | 0.54 | -1.86 | 19.930% |
| ETHUSDT 4h | confirmed_market | TP1_STRUCT | OOS | 20 | 50.0% | 0.003% | -0.161% | -0.28 | 0.67 | -1.32 | 5.315% |
| ETHUSDT 4h | confirmed_market | TP2_STRUCT | IS | 36 | 30.6% | -0.175% | -0.340% | -0.30 | 0.66 | -1.25 | 22.605% |
| ETHUSDT 4h | confirmed_market | TP2_STRUCT | OOS | 20 | 40.0% | 0.068% | -0.097% | -0.24 | 0.84 | -0.61 | 4.145% |
| ETHUSDT 4h | unconfirmed_limit_live | TP1_STRUCT | IS | 170 | 32.9% | -0.230% | -0.393% | -0.39 | 0.52 | -4.33 | 71.999% |
| ETHUSDT 4h | unconfirmed_limit_live | TP1_STRUCT | OOS | 73 | 27.4% | -0.303% | -0.465% | -0.60 | 0.34 | -7.42 | 34.617% |
| ETHUSDT 4h | unconfirmed_limit_live | TP2_STRUCT | IS | 158 | 23.4% | -0.290% | -0.455% | -0.41 | 0.52 | -4.01 | 81.199% |
| ETHUSDT 4h | unconfirmed_limit_live | TP2_STRUCT | OOS | 72 | 22.2% | -0.250% | -0.414% | -0.53 | 0.46 | -5.25 | 29.793% |
| SOLUSDT 1h | confirmed_market | TP1_STRUCT | IS | 143 | 46.2% | 0.015% | -0.145% | -0.26 | 0.69 | -1.80 | 25.254% |
| SOLUSDT 1h | confirmed_market | TP1_STRUCT | OOS | 58 | 50.0% | 0.010% | -0.150% | -0.33 | 0.58 | -3.09 | 11.292% |
| SOLUSDT 1h | confirmed_market | TP2_STRUCT | IS | 140 | 32.1% | -0.006% | -0.167% | -0.31 | 0.71 | -1.83 | 38.831% |
| SOLUSDT 1h | confirmed_market | TP2_STRUCT | OOS | 57 | 33.3% | -0.092% | -0.252% | -0.44 | 0.49 | -4.26 | 17.577% |
| SOLUSDT 1h | unconfirmed_limit_live | TP1_STRUCT | IS | 648 | 25.8% | -0.181% | -0.341% | -0.70 | 0.37 | -11.78 | 221.142% |
| SOLUSDT 1h | unconfirmed_limit_live | TP1_STRUCT | OOS | 273 | 31.9% | -0.095% | -0.256% | -0.63 | 0.39 | -10.23 | 70.474% |
| SOLUSDT 1h | unconfirmed_limit_live | TP2_STRUCT | IS | 588 | 18.4% | -0.184% | -0.344% | -0.69 | 0.43 | -8.99 | 202.029% |
| SOLUSDT 1h | unconfirmed_limit_live | TP2_STRUCT | OOS | 249 | 22.9% | -0.064% | -0.225% | -0.60 | 0.53 | -5.74 | 57.419% |
| SOLUSDT 4h | confirmed_market | TP1_STRUCT | IS | 44 | 47.7% | -0.070% | -0.230% | -0.19 | 0.69 | -1.23 | 18.056% |
| SOLUSDT 4h | confirmed_market | TP1_STRUCT | OOS | 10 | 30.0% | -0.568% | -0.728% | -0.56 | 0.27 | -3.27 | 7.282% |
| SOLUSDT 4h | confirmed_market | TP2_STRUCT | IS | 44 | 34.1% | -0.010% | -0.171% | -0.23 | 0.81 | -0.70 | 14.495% |
| SOLUSDT 4h | confirmed_market | TP2_STRUCT | OOS | 10 | 30.0% | -0.162% | -0.323% | -0.20 | 0.68 | -0.92 | 5.729% |
| SOLUSDT 4h | unconfirmed_limit_live | TP1_STRUCT | IS | 157 | 22.9% | -0.486% | -0.647% | -0.61 | 0.36 | -6.42 | 101.888% |
| SOLUSDT 4h | unconfirmed_limit_live | TP1_STRUCT | OOS | 67 | 19.4% | -0.514% | -0.674% | -0.77 | 0.23 | -9.90 | 45.171% |
| SOLUSDT 4h | unconfirmed_limit_live | TP2_STRUCT | IS | 147 | 15.6% | -0.473% | -0.633% | -0.60 | 0.43 | -4.59 | 98.128% |
| SOLUSDT 4h | unconfirmed_limit_live | TP2_STRUCT | OOS | 62 | 12.9% | -0.540% | -0.700% | -0.78 | 0.27 | -8.17 | 45.270% |
| Pooled 1h | confirmed_market | TP1_STRUCT | IS | 425 | 47.3% | 0.009% | -0.152% | -0.34 | 0.61 | -4.23 | 70.297% |
| Pooled 1h | confirmed_market | TP1_STRUCT | OOS | 145 | 51.0% | 0.035% | -0.126% | -0.29 | 0.61 | -4.35 | 22.663% |
| Pooled 1h | confirmed_market | TP2_STRUCT | IS | 408 | 34.8% | 0.014% | -0.148% | -0.32 | 0.70 | -3.24 | 72.351% |
| Pooled 1h | confirmed_market | TP2_STRUCT | OOS | 141 | 38.3% | 0.057% | -0.105% | -0.21 | 0.75 | -2.50 | 25.699% |
| Pooled 1h | unconfirmed_limit_live | TP1_STRUCT | IS | 2029 | 27.2% | -0.138% | -0.299% | -0.76 | 0.34 | -22.36 | 606.136% |
| Pooled 1h | unconfirmed_limit_live | TP1_STRUCT | OOS | 867 | 28.5% | -0.098% | -0.258% | -0.81 | 0.31 | -23.83 | 224.479% |
| Pooled 1h | unconfirmed_limit_live | TP2_STRUCT | IS | 1819 | 19.8% | -0.146% | -0.307% | -0.75 | 0.40 | -17.48 | 557.806% |
| Pooled 1h | unconfirmed_limit_live | TP2_STRUCT | OOS | 782 | 21.2% | -0.077% | -0.238% | -0.77 | 0.44 | -14.38 | 187.316% |
| Pooled 4h | confirmed_market | TP1_STRUCT | IS | 122 | 42.6% | -0.119% | -0.284% | -0.30 | 0.61 | -2.71 | 42.521% |
| Pooled 4h | confirmed_market | TP1_STRUCT | OOS | 50 | 40.0% | -0.202% | -0.367% | -0.45 | 0.41 | -4.75 | 18.747% |
| Pooled 4h | confirmed_market | TP2_STRUCT | IS | 119 | 31.1% | -0.090% | -0.256% | -0.30 | 0.70 | -1.87 | 36.102% |
| Pooled 4h | confirmed_market | TP2_STRUCT | OOS | 48 | 29.2% | -0.167% | -0.334% | -0.47 | 0.54 | -3.19 | 18.291% |
| Pooled 4h | unconfirmed_limit_live | TP1_STRUCT | IS | 483 | 27.7% | -0.300% | -0.462% | -0.53 | 0.43 | -9.06 | 223.762% |
| Pooled 4h | unconfirmed_limit_live | TP1_STRUCT | OOS | 215 | 23.3% | -0.353% | -0.515% | -0.72 | 0.28 | -14.89 | 110.821% |
| Pooled 4h | unconfirmed_limit_live | TP2_STRUCT | IS | 450 | 20.2% | -0.316% | -0.481% | -0.52 | 0.48 | -7.29 | 217.081% |
| Pooled 4h | unconfirmed_limit_live | TP2_STRUCT | OOS | 199 | 17.1% | -0.307% | -0.470% | -0.68 | 0.40 | -9.54 | 95.413% |

## 表 2 · 原始信号多维归因

仅统计 `confirmed_market` + `F0_ALL`，Pooled 1h/4h；每行先按 IS/OOS 分列。

### TP1_STRUCT · Pooled 1h

| 维度 | 分桶 | 样本 | 笔数 | 胜率 | 毛均值 | 净均值 | PF |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| anchorSource | confirmed-center | IS | 12 | 33.3% | -0.123% | -0.284% | 0.46 |
| anchorSource | confirmed-center | OOS | 3 | 33.3% | -0.391% | -0.554% | 0.17 |
| anchorSource | confirmed-stroke | IS | 97 | 45.4% | -0.035% | -0.196% | 0.54 |
| anchorSource | confirmed-stroke | OOS | 32 | 46.9% | 0.112% | -0.050% | 0.84 |
| anchorSource | confirmed-fractal | IS | 316 | 48.4% | 0.027% | -0.134% | 0.64 |
| anchorSource | confirmed-fractal | OOS | 110 | 52.7% | 0.024% | -0.137% | 0.57 |
| kind | pullback | IS | 228 | 42.1% | -0.068% | -0.229% | 0.44 |
| kind | pullback | OOS | 81 | 40.7% | -0.055% | -0.215% | 0.43 |
| kind | rebound | IS | 191 | 54.5% | 0.124% | -0.037% | 0.89 |
| kind | rebound | OOS | 63 | 65.1% | 0.162% | 0.001% | 1.00 |
| kind | breakout | IS | 3 | 0.0% | -0.387% | -0.547% | 0.00 |
| kind | breakout | OOS | 0 | - | - | - | - |
| kind | breakdown | IS | 3 | 33.3% | -1.065% | -1.227% | 0.02 |
| kind | breakdown | OOS | 1 | 0.0% | -0.786% | -0.947% | 0.00 |
| regimeState | trend | IS | 208 | 45.7% | 0.019% | -0.142% | 0.66 |
| regimeState | trend | OOS | 75 | 44.0% | -0.031% | -0.192% | 0.52 |
| regimeState | range | IS | 117 | 53.8% | 0.016% | -0.144% | 0.54 |
| regimeState | range | OOS | 44 | 59.1% | 0.084% | -0.076% | 0.66 |
| regimeState | transition | IS | 93 | 43.0% | -0.030% | -0.190% | 0.49 |
| regimeState | transition | OOS | 25 | 56.0% | 0.086% | -0.076% | 0.73 |
| regimeState | volatile | IS | 7 | 42.9% | 0.094% | -0.070% | 0.94 |
| regimeState | volatile | OOS | 1 | 100.0% | 1.463% | 1.301% | - |
| regimeState | insufficient | IS | 0 | - | - | - | - |
| regimeState | insufficient | OOS | 0 | - | - | - | - |
| timeframeStatus | aligned | IS | 129 | 49.6% | -0.002% | -0.163% | 0.55 |
| timeframeStatus | aligned | OOS | 61 | 50.8% | 0.038% | -0.123% | 0.64 |
| timeframeStatus | mixed | IS | 173 | 42.8% | -0.054% | -0.215% | 0.49 |
| timeframeStatus | mixed | OOS | 54 | 57.4% | 0.110% | -0.051% | 0.81 |
| timeframeStatus | countertrend | IS | 123 | 51.2% | 0.108% | -0.053% | 0.86 |
| timeframeStatus | countertrend | OOS | 30 | 40.0% | -0.108% | -0.269% | 0.30 |
| timeframeStatus | unavailable | IS | 0 | - | - | - | - |
| timeframeStatus | unavailable | OOS | 0 | - | - | - | - |
| confluenceStatus | aligned | IS | 6 | 50.0% | -0.105% | -0.265% | 0.34 |
| confluenceStatus | aligned | OOS | 7 | 42.9% | 0.205% | 0.043% | 1.11 |
| confluenceStatus | mixed | IS | 419 | 47.3% | 0.010% | -0.151% | 0.61 |
| confluenceStatus | mixed | OOS | 138 | 51.4% | 0.026% | -0.135% | 0.58 |
| confluenceStatus | opposed | IS | 0 | - | - | - | - |
| confluenceStatus | opposed | OOS | 0 | - | - | - | - |
| confluenceStatus | insufficient | IS | 0 | - | - | - | - |
| confluenceStatus | insufficient | OOS | 0 | - | - | - | - |
| confluenceStatus | none | IS | 0 | - | - | - | - |
| confluenceStatus | none | OOS | 0 | - | - | - | - |
| segmentAligned | true | IS | 381 | 47.0% | -0.001% | -0.162% | 0.59 |
| segmentAligned | true | OOS | 135 | 49.6% | 0.010% | -0.151% | 0.55 |
| segmentAligned | false | IS | 44 | 50.0% | 0.089% | -0.072% | 0.81 |
| segmentAligned | false | OOS | 10 | 70.0% | 0.369% | 0.209% | 2.23 |
| segmentAligned | null | IS | 0 | - | - | - | - |
| segmentAligned | null | OOS | 0 | - | - | - | - |
| priceVsCenter | ABOVE | IS | 134 | 42.5% | -0.072% | -0.233% | 0.42 |
| priceVsCenter | ABOVE | OOS | 31 | 35.5% | -0.045% | -0.206% | 0.48 |
| priceVsCenter | INSIDE | IS | 74 | 47.3% | -0.001% | -0.162% | 0.54 |
| priceVsCenter | INSIDE | OOS | 23 | 56.5% | -0.018% | -0.180% | 0.33 |
| priceVsCenter | BELOW | IS | 91 | 44.0% | 0.056% | -0.104% | 0.77 |
| priceVsCenter | BELOW | OOS | 37 | 73.0% | 0.296% | 0.134% | 1.70 |
| priceVsCenter | NONE | IS | 126 | 54.8% | 0.066% | -0.095% | 0.74 |
| priceVsCenter | NONE | OOS | 54 | 42.6% | -0.076% | -0.236% | 0.40 |
| grossRrTp1 | <1.0 | IS | 185 | 65.4% | 0.089% | -0.072% | 0.72 |
| grossRrTp1 | <1.0 | OOS | 63 | 58.7% | 0.075% | -0.086% | 0.67 |
| grossRrTp1 | 1.0-1.3 | IS | 100 | 38.0% | -0.091% | -0.252% | 0.41 |
| grossRrTp1 | 1.0-1.3 | OOS | 33 | 63.6% | 0.164% | 0.003% | 1.02 |
| grossRrTp1 | 1.3-1.6 | IS | 45 | 42.2% | -0.021% | -0.182% | 0.59 |
| grossRrTp1 | 1.3-1.6 | OOS | 13 | 61.5% | 0.170% | 0.010% | 1.03 |
| grossRrTp1 | >=1.6 | IS | 95 | 24.2% | -0.028% | -0.189% | 0.68 |
| grossRrTp1 | >=1.6 | OOS | 36 | 22.2% | -0.203% | -0.365% | 0.34 |

### TP1_STRUCT · Pooled 4h

| 维度 | 分桶 | 样本 | 笔数 | 胜率 | 毛均值 | 净均值 | PF |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| anchorSource | confirmed-center | IS | 1 | 100.0% | 0.801% | 0.642% | - |
| anchorSource | confirmed-center | OOS | 0 | - | - | - | - |
| anchorSource | confirmed-stroke | IS | 31 | 32.3% | -0.263% | -0.426% | 0.51 |
| anchorSource | confirmed-stroke | OOS | 11 | 36.4% | -0.204% | -0.369% | 0.39 |
| anchorSource | confirmed-fractal | IS | 90 | 45.6% | -0.080% | -0.245% | 0.64 |
| anchorSource | confirmed-fractal | OOS | 39 | 41.0% | -0.201% | -0.366% | 0.42 |
| kind | pullback | IS | 56 | 44.6% | -0.049% | -0.214% | 0.70 |
| kind | pullback | OOS | 24 | 50.0% | -0.066% | -0.230% | 0.59 |
| kind | rebound | IS | 65 | 41.5% | -0.151% | -0.315% | 0.55 |
| kind | rebound | OOS | 26 | 30.8% | -0.326% | -0.493% | 0.28 |
| kind | breakout | IS | 1 | 0.0% | -1.966% | -2.123% | 0.00 |
| kind | breakout | OOS | 0 | - | - | - | - |
| kind | breakdown | IS | 0 | - | - | - | - |
| kind | breakdown | OOS | 0 | - | - | - | - |
| regimeState | trend | IS | 66 | 43.9% | -0.068% | -0.231% | 0.66 |
| regimeState | trend | OOS | 27 | 37.0% | -0.207% | -0.373% | 0.42 |
| regimeState | range | IS | 32 | 34.4% | -0.290% | -0.456% | 0.40 |
| regimeState | range | OOS | 10 | 70.0% | 0.195% | 0.032% | 1.09 |
| regimeState | transition | IS | 18 | 55.6% | 0.138% | -0.026% | 0.95 |
| regimeState | transition | OOS | 11 | 27.3% | -0.284% | -0.449% | 0.28 |
| regimeState | volatile | IS | 6 | 33.3% | -0.546% | -0.713% | 0.49 |
| regimeState | volatile | OOS | 2 | 0.0% | -1.660% | -1.826% | 0.00 |
| regimeState | insufficient | IS | 0 | - | - | - | - |
| regimeState | insufficient | OOS | 0 | - | - | - | - |
| timeframeStatus | aligned | IS | 53 | 45.3% | 0.052% | -0.112% | 0.82 |
| timeframeStatus | aligned | OOS | 26 | 42.3% | -0.123% | -0.288% | 0.48 |
| timeframeStatus | mixed | IS | 24 | 45.8% | -0.228% | -0.391% | 0.54 |
| timeframeStatus | mixed | OOS | 12 | 25.0% | -0.510% | -0.675% | 0.19 |
| timeframeStatus | countertrend | IS | 45 | 37.8% | -0.263% | -0.428% | 0.45 |
| timeframeStatus | countertrend | OOS | 12 | 50.0% | -0.064% | -0.229% | 0.60 |
| timeframeStatus | unavailable | IS | 0 | - | - | - | - |
| timeframeStatus | unavailable | OOS | 0 | - | - | - | - |
| confluenceStatus | aligned | IS | 3 | 66.7% | 0.534% | 0.374% | 2.03 |
| confluenceStatus | aligned | OOS | 1 | 0.0% | -0.473% | -0.636% | 0.00 |
| confluenceStatus | mixed | IS | 119 | 42.0% | -0.136% | -0.300% | 0.59 |
| confluenceStatus | mixed | OOS | 49 | 40.8% | -0.196% | -0.361% | 0.42 |
| confluenceStatus | opposed | IS | 0 | - | - | - | - |
| confluenceStatus | opposed | OOS | 0 | - | - | - | - |
| confluenceStatus | insufficient | IS | 0 | - | - | - | - |
| confluenceStatus | insufficient | OOS | 0 | - | - | - | - |
| confluenceStatus | none | IS | 0 | - | - | - | - |
| confluenceStatus | none | OOS | 0 | - | - | - | - |
| segmentAligned | true | IS | 110 | 43.6% | -0.082% | -0.246% | 0.65 |
| segmentAligned | true | OOS | 46 | 39.1% | -0.225% | -0.391% | 0.38 |
| segmentAligned | false | IS | 12 | 33.3% | -0.459% | -0.627% | 0.32 |
| segmentAligned | false | OOS | 4 | 50.0% | 0.069% | -0.094% | 0.84 |
| segmentAligned | null | IS | 0 | - | - | - | - |
| segmentAligned | null | OOS | 0 | - | - | - | - |
| priceVsCenter | ABOVE | IS | 19 | 42.1% | -0.128% | -0.294% | 0.54 |
| priceVsCenter | ABOVE | OOS | 14 | 57.1% | -0.027% | -0.195% | 0.64 |
| priceVsCenter | INSIDE | IS | 20 | 45.0% | -0.075% | -0.238% | 0.59 |
| priceVsCenter | INSIDE | OOS | 5 | 20.0% | -0.586% | -0.747% | 0.09 |
| priceVsCenter | BELOW | IS | 31 | 41.9% | -0.092% | -0.257% | 0.66 |
| priceVsCenter | BELOW | OOS | 14 | 35.7% | -0.308% | -0.473% | 0.36 |
| priceVsCenter | NONE | IS | 52 | 42.3% | -0.149% | -0.313% | 0.60 |
| priceVsCenter | NONE | OOS | 17 | 35.3% | -0.144% | -0.309% | 0.42 |
| grossRrTp1 | <1.0 | IS | 63 | 52.4% | -0.027% | -0.191% | 0.65 |
| grossRrTp1 | <1.0 | OOS | 27 | 55.6% | 0.080% | -0.083% | 0.81 |
| grossRrTp1 | 1.0-1.3 | IS | 17 | 35.3% | -0.187% | -0.350% | 0.58 |
| grossRrTp1 | 1.0-1.3 | OOS | 10 | 40.0% | -0.111% | -0.275% | 0.49 |
| grossRrTp1 | 1.3-1.6 | IS | 20 | 40.0% | -0.005% | -0.172% | 0.77 |
| grossRrTp1 | 1.3-1.6 | OOS | 3 | 0.0% | -1.070% | -1.240% | 0.00 |
| grossRrTp1 | >=1.6 | IS | 22 | 22.7% | -0.433% | -0.598% | 0.46 |
| grossRrTp1 | >=1.6 | OOS | 10 | 10.0% | -0.793% | -0.964% | 0.09 |

### TP2_STRUCT · Pooled 1h

| 维度 | 分桶 | 样本 | 笔数 | 胜率 | 毛均值 | 净均值 | PF |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| anchorSource | confirmed-center | IS | 12 | 25.0% | -0.269% | -0.433% | 0.33 |
| anchorSource | confirmed-center | OOS | 3 | 0.0% | -0.667% | -0.832% | 0.00 |
| anchorSource | confirmed-stroke | IS | 95 | 31.6% | -0.081% | -0.242% | 0.56 |
| anchorSource | confirmed-stroke | OOS | 31 | 38.7% | 0.191% | 0.029% | 1.07 |
| anchorSource | confirmed-fractal | IS | 301 | 36.2% | 0.055% | -0.106% | 0.77 |
| anchorSource | confirmed-fractal | OOS | 107 | 39.3% | 0.038% | -0.123% | 0.70 |
| kind | pullback | IS | 221 | 29.4% | -0.107% | -0.268% | 0.48 |
| kind | pullback | OOS | 79 | 29.1% | -0.072% | -0.234% | 0.51 |
| kind | rebound | IS | 181 | 42.0% | 0.186% | 0.024% | 1.05 |
| kind | rebound | OOS | 61 | 50.8% | 0.238% | 0.076% | 1.23 |
| kind | breakout | IS | 3 | 0.0% | -0.387% | -0.547% | 0.00 |
| kind | breakout | OOS | 0 | - | - | - | - |
| kind | breakdown | IS | 3 | 33.3% | -1.025% | -1.187% | 0.05 |
| kind | breakdown | OOS | 1 | 0.0% | -0.786% | -0.947% | 0.00 |
| regimeState | trend | IS | 202 | 33.2% | 0.022% | -0.139% | 0.73 |
| regimeState | trend | OOS | 73 | 31.5% | -0.019% | -0.180% | 0.63 |
| regimeState | range | IS | 111 | 40.5% | 0.007% | -0.154% | 0.62 |
| regimeState | range | OOS | 42 | 42.9% | 0.068% | -0.093% | 0.72 |
| regimeState | transition | IS | 90 | 31.1% | -0.021% | -0.182% | 0.61 |
| regimeState | transition | OOS | 25 | 52.0% | 0.332% | 0.170% | 1.56 |
| regimeState | volatile | IS | 5 | 40.0% | 0.445% | 0.279% | 1.22 |
| regimeState | volatile | OOS | 1 | 0.0% | -1.810% | -1.967% | 0.00 |
| regimeState | insufficient | IS | 0 | - | - | - | - |
| regimeState | insufficient | OOS | 0 | - | - | - | - |
| timeframeStatus | aligned | IS | 122 | 37.7% | 0.046% | -0.115% | 0.74 |
| timeframeStatus | aligned | OOS | 60 | 40.0% | 0.055% | -0.107% | 0.75 |
| timeframeStatus | mixed | IS | 171 | 30.4% | -0.081% | -0.243% | 0.54 |
| timeframeStatus | mixed | OOS | 51 | 41.2% | 0.131% | -0.030% | 0.92 |
| timeframeStatus | countertrend | IS | 115 | 38.3% | 0.121% | -0.040% | 0.92 |
| timeframeStatus | countertrend | OOS | 30 | 30.0% | -0.066% | -0.227% | 0.49 |
| timeframeStatus | unavailable | IS | 0 | - | - | - | - |
| timeframeStatus | unavailable | OOS | 0 | - | - | - | - |
| confluenceStatus | aligned | IS | 7 | 42.9% | -0.016% | -0.178% | 0.61 |
| confluenceStatus | aligned | OOS | 8 | 37.5% | 0.143% | -0.019% | 0.96 |
| confluenceStatus | mixed | IS | 401 | 34.7% | 0.014% | -0.147% | 0.70 |
| confluenceStatus | mixed | OOS | 133 | 38.3% | 0.052% | -0.110% | 0.74 |
| confluenceStatus | opposed | IS | 0 | - | - | - | - |
| confluenceStatus | opposed | OOS | 0 | - | - | - | - |
| confluenceStatus | insufficient | IS | 0 | - | - | - | - |
| confluenceStatus | insufficient | OOS | 0 | - | - | - | - |
| confluenceStatus | none | IS | 0 | - | - | - | - |
| confluenceStatus | none | OOS | 0 | - | - | - | - |
| segmentAligned | true | IS | 366 | 34.7% | -0.002% | -0.164% | 0.67 |
| segmentAligned | true | OOS | 131 | 38.2% | 0.036% | -0.125% | 0.70 |
| segmentAligned | false | IS | 42 | 35.7% | 0.153% | -0.008% | 0.98 |
| segmentAligned | false | OOS | 10 | 40.0% | 0.328% | 0.167% | 1.45 |
| segmentAligned | null | IS | 0 | - | - | - | - |
| segmentAligned | null | OOS | 0 | - | - | - | - |
| priceVsCenter | ABOVE | IS | 127 | 27.6% | -0.146% | -0.306% | 0.40 |
| priceVsCenter | ABOVE | OOS | 29 | 17.2% | -0.214% | -0.375% | 0.35 |
| priceVsCenter | INSIDE | IS | 73 | 37.0% | 0.033% | -0.128% | 0.70 |
| priceVsCenter | INSIDE | OOS | 23 | 47.8% | 0.046% | -0.116% | 0.62 |
| priceVsCenter | BELOW | IS | 88 | 30.7% | 0.039% | -0.123% | 0.78 |
| priceVsCenter | BELOW | OOS | 36 | 58.3% | 0.427% | 0.265% | 1.92 |
| priceVsCenter | NONE | IS | 120 | 44.2% | 0.153% | -0.009% | 0.98 |
| priceVsCenter | NONE | OOS | 53 | 32.1% | -0.041% | -0.202% | 0.57 |
| grossRrTp1 | <1.0 | IS | 178 | 47.8% | 0.102% | -0.060% | 0.85 |
| grossRrTp1 | <1.0 | OOS | 60 | 45.0% | 0.110% | -0.052% | 0.86 |
| grossRrTp1 | 1.0-1.3 | IS | 94 | 29.8% | -0.033% | -0.194% | 0.60 |
| grossRrTp1 | 1.0-1.3 | OOS | 32 | 46.9% | 0.233% | 0.073% | 1.25 |
| grossRrTp1 | 1.3-1.6 | IS | 45 | 28.9% | -0.029% | -0.191% | 0.63 |
| grossRrTp1 | 1.3-1.6 | OOS | 14 | 57.1% | 0.376% | 0.216% | 1.63 |
| grossRrTp1 | >=1.6 | IS | 91 | 17.6% | -0.088% | -0.249% | 0.62 |
| grossRrTp1 | >=1.6 | OOS | 35 | 11.4% | -0.323% | -0.485% | 0.24 |

### TP2_STRUCT · Pooled 4h

| 维度 | 分桶 | 样本 | 笔数 | 胜率 | 毛均值 | 净均值 | PF |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| anchorSource | confirmed-center | IS | 1 | 0.0% | -1.153% | -1.316% | 0.00 |
| anchorSource | confirmed-center | OOS | 0 | - | - | - | - |
| anchorSource | confirmed-stroke | IS | 31 | 25.8% | -0.248% | -0.411% | 0.56 |
| anchorSource | confirmed-stroke | OOS | 10 | 20.0% | -0.376% | -0.545% | 0.29 |
| anchorSource | confirmed-fractal | IS | 87 | 33.3% | -0.022% | -0.189% | 0.77 |
| anchorSource | confirmed-fractal | OOS | 38 | 31.6% | -0.112% | -0.279% | 0.61 |
| kind | pullback | IS | 55 | 27.3% | -0.120% | -0.287% | 0.68 |
| kind | pullback | OOS | 23 | 43.5% | 0.125% | -0.040% | 0.94 |
| kind | rebound | IS | 63 | 34.9% | -0.035% | -0.199% | 0.75 |
| kind | rebound | OOS | 25 | 16.0% | -0.436% | -0.604% | 0.26 |
| kind | breakout | IS | 1 | 0.0% | -1.966% | -2.123% | 0.00 |
| kind | breakout | OOS | 0 | - | - | - | - |
| kind | breakdown | IS | 0 | - | - | - | - |
| kind | breakdown | OOS | 0 | - | - | - | - |
| regimeState | trend | IS | 65 | 32.3% | 0.025% | -0.139% | 0.83 |
| regimeState | trend | OOS | 26 | 23.1% | -0.261% | -0.430% | 0.45 |
| regimeState | range | IS | 31 | 25.8% | -0.321% | -0.488% | 0.44 |
| regimeState | range | OOS | 10 | 60.0% | 0.346% | 0.182% | 1.43 |
| regimeState | transition | IS | 17 | 41.2% | 0.178% | 0.013% | 1.02 |
| regimeState | transition | OOS | 10 | 20.0% | -0.136% | -0.302% | 0.56 |
| regimeState | volatile | IS | 6 | 16.7% | -0.910% | -1.083% | 0.37 |
| regimeState | volatile | OOS | 2 | 0.0% | -1.660% | -1.826% | 0.00 |
| regimeState | insufficient | IS | 0 | - | - | - | - |
| regimeState | insufficient | OOS | 0 | - | - | - | - |
| timeframeStatus | aligned | IS | 53 | 30.2% | 0.004% | -0.161% | 0.80 |
| timeframeStatus | aligned | OOS | 24 | 29.2% | -0.164% | -0.332% | 0.51 |
| timeframeStatus | mixed | IS | 23 | 39.1% | -0.065% | -0.229% | 0.76 |
| timeframeStatus | mixed | OOS | 12 | 25.0% | -0.297% | -0.463% | 0.45 |
| timeframeStatus | countertrend | IS | 43 | 27.9% | -0.220% | -0.388% | 0.58 |
| timeframeStatus | countertrend | OOS | 12 | 33.3% | -0.042% | -0.208% | 0.71 |
| timeframeStatus | unavailable | IS | 0 | - | - | - | - |
| timeframeStatus | unavailable | OOS | 0 | - | - | - | - |
| confluenceStatus | aligned | IS | 3 | 33.3% | -0.276% | -0.440% | 0.55 |
| confluenceStatus | aligned | OOS | 1 | 0.0% | -0.473% | -0.636% | 0.00 |
| confluenceStatus | mixed | IS | 116 | 31.0% | -0.086% | -0.251% | 0.71 |
| confluenceStatus | mixed | OOS | 47 | 29.8% | -0.160% | -0.328% | 0.55 |
| confluenceStatus | opposed | IS | 0 | - | - | - | - |
| confluenceStatus | opposed | OOS | 0 | - | - | - | - |
| confluenceStatus | insufficient | IS | 0 | - | - | - | - |
| confluenceStatus | insufficient | OOS | 0 | - | - | - | - |
| confluenceStatus | none | IS | 0 | - | - | - | - |
| confluenceStatus | none | OOS | 0 | - | - | - | - |
| segmentAligned | true | IS | 107 | 30.8% | -0.074% | -0.239% | 0.72 |
| segmentAligned | true | OOS | 44 | 29.5% | -0.195% | -0.362% | 0.50 |
| segmentAligned | false | IS | 12 | 33.3% | -0.240% | -0.408% | 0.56 |
| segmentAligned | false | OOS | 4 | 25.0% | 0.141% | -0.026% | 0.97 |
| segmentAligned | null | IS | 0 | - | - | - | - |
| segmentAligned | null | OOS | 0 | - | - | - | - |
| priceVsCenter | ABOVE | IS | 18 | 22.2% | -0.264% | -0.433% | 0.49 |
| priceVsCenter | ABOVE | OOS | 14 | 50.0% | 0.185% | 0.017% | 1.03 |
| priceVsCenter | INSIDE | IS | 20 | 25.0% | -0.219% | -0.382% | 0.51 |
| priceVsCenter | INSIDE | OOS | 4 | 0.0% | -0.858% | -1.020% | 0.00 |
| priceVsCenter | BELOW | IS | 31 | 32.3% | 0.005% | -0.161% | 0.82 |
| priceVsCenter | BELOW | OOS | 13 | 15.4% | -0.482% | -0.651% | 0.31 |
| priceVsCenter | NONE | IS | 50 | 36.0% | -0.036% | -0.201% | 0.77 |
| priceVsCenter | NONE | OOS | 17 | 29.4% | -0.053% | -0.219% | 0.63 |
| grossRrTp1 | <1.0 | IS | 63 | 34.9% | -0.073% | -0.238% | 0.68 |
| grossRrTp1 | <1.0 | OOS | 27 | 40.7% | 0.138% | -0.026% | 0.95 |
| grossRrTp1 | 1.0-1.3 | IS | 16 | 37.5% | 0.221% | 0.058% | 1.07 |
| grossRrTp1 | 1.0-1.3 | OOS | 8 | 37.5% | 0.124% | -0.044% | 0.93 |
| grossRrTp1 | 1.3-1.6 | IS | 19 | 31.6% | 0.112% | -0.058% | 0.93 |
| grossRrTp1 | 1.3-1.6 | OOS | 3 | 0.0% | -1.070% | -1.240% | 0.00 |
| grossRrTp1 | >=1.6 | IS | 21 | 14.3% | -0.563% | -0.729% | 0.40 |
| grossRrTp1 | >=1.6 | OOS | 10 | 0.0% | -0.953% | -1.126% | 0.00 |

## 表 3 · 几何与过滤改造网格

研究通过门禁：IS/OOS 均 ≥30 笔、IS/OOS 净期望均 >0、两段 PF >1、OOS 均值净R >0、OOS 夏普 ≥1、OOS 最大回撤 ≤15%。

### OOS Pooled Top 5（OOS 笔数 ≥30）

| 排名 | 周期 | 过滤 | stopMult | 出场 | IS 笔数 | IS 净均值 | OOS 笔数 | OOS 净均值 | OOS 净R | OOS PF | OOS 夏普 | OOS 回撤 |
| ---: | --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 1h | F2_STRONG_ANCHOR | 1.50 | TP2_STRUCT | 109 | -0.200% | 40 | 0.274% | 0.08 | 1.51 | 1.43 | 5.679% |
| 2 | 1h | F2_STRONG_ANCHOR | 2.00 | FIXED_3R | 88 | -0.353% | 32 | 0.223% | -0.24 | 1.15 | 0.46 | 15.559% |
| 3 | 1h | F2_STRONG_ANCHOR | 1.50 | SPLIT_BE | 100 | -0.234% | 34 | 0.216% | -0.05 | 1.27 | 0.81 | 12.056% |
| 4 | 1h | F1_TREND_NO_COUNTER | 1.50 | SPLIT_BE | 168 | -0.266% | 67 | 0.185% | 0.06 | 1.23 | 1.13 | 14.215% |
| 5 | 4h | F0_ALL | 2.00 | TP1_STRUCT | 152 | -0.310% | 68 | 0.183% | 0.07 | 1.31 | 1.30 | 13.688% |

研究门禁通过组合数：**0**。

### 完整 Pooled 网格

| 周期 | 过滤 | stopMult | 出场 | IS 笔数 | IS 净均值 | IS PF | OOS 笔数 | OOS 净均值 | OOS 净R | OOS PF | OOS 夏普 | OOS 回撤 |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1h | F0_ALL | 0.00 | TP1_STRUCT | 425 | -0.152% | 0.61 | 145 | -0.126% | -0.29 | 0.61 | -4.35 | 22.663% |
| 1h | F0_ALL | 0.00 | TP2_STRUCT | 408 | -0.148% | 0.70 | 141 | -0.105% | -0.21 | 0.75 | -2.50 | 25.699% |
| 1h | F0_ALL | 0.00 | FIXED_2R | 406 | -0.135% | 0.72 | 140 | -0.080% | -0.24 | 0.81 | -1.90 | 17.382% |
| 1h | F0_ALL | 0.00 | FIXED_3R | 397 | -0.119% | 0.78 | 134 | -0.125% | -0.27 | 0.74 | -2.48 | 27.067% |
| 1h | F0_ALL | 0.00 | SPLIT_BE | 400 | -0.144% | 0.67 | 137 | -0.117% | -0.30 | 0.68 | -3.21 | 23.184% |
| 1h | F0_ALL | 1.00 | TP1_STRUCT | 517 | -0.167% | 0.65 | 177 | -0.087% | -0.16 | 0.76 | -2.47 | 25.003% |
| 1h | F0_ALL | 1.00 | TP2_STRUCT | 477 | -0.143% | 0.77 | 166 | -0.022% | -0.13 | 0.96 | -0.36 | 24.000% |
| 1h | F0_ALL | 1.00 | FIXED_2R | 449 | -0.132% | 0.83 | 151 | -0.091% | -0.20 | 0.87 | -1.27 | 33.513% |
| 1h | F0_ALL | 1.00 | FIXED_3R | 420 | -0.112% | 0.88 | 145 | -0.071% | -0.25 | 0.91 | -0.75 | 36.689% |
| 1h | F0_ALL | 1.00 | SPLIT_BE | 433 | -0.126% | 0.83 | 148 | -0.027% | -0.15 | 0.96 | -0.37 | 29.889% |
| 1h | F0_ALL | 1.50 | TP1_STRUCT | 543 | -0.171% | 0.68 | 192 | -0.010% | -0.05 | 0.97 | -0.25 | 18.850% |
| 1h | F0_ALL | 1.50 | TP2_STRUCT | 476 | -0.165% | 0.78 | 171 | 0.039% | -0.05 | 1.07 | 0.59 | 20.720% |
| 1h | F0_ALL | 1.50 | FIXED_2R | 406 | -0.126% | 0.89 | 138 | -0.038% | -0.15 | 0.96 | -0.34 | 37.854% |
| 1h | F0_ALL | 1.50 | FIXED_3R | 348 | -0.236% | 0.83 | 119 | -0.014% | -0.14 | 0.99 | -0.09 | 34.566% |
| 1h | F0_ALL | 1.50 | SPLIT_BE | 390 | -0.120% | 0.88 | 135 | 0.010% | -0.09 | 1.01 | 0.09 | 27.554% |
| 1h | F0_ALL | 2.00 | TP1_STRUCT | 550 | -0.175% | 0.69 | 196 | -0.076% | -0.07 | 0.82 | -1.62 | 36.089% |
| 1h | F0_ALL | 2.00 | TP2_STRUCT | 468 | -0.158% | 0.81 | 172 | -0.043% | -0.06 | 0.93 | -0.58 | 36.185% |
| 1h | F0_ALL | 2.00 | FIXED_2R | 336 | -0.179% | 0.88 | 121 | -0.105% | -0.14 | 0.92 | -0.63 | 53.347% |
| 1h | F0_ALL | 2.00 | FIXED_3R | 272 | -0.335% | 0.82 | 104 | -0.160% | -0.15 | 0.90 | -0.72 | 48.975% |
| 1h | F0_ALL | 2.00 | SPLIT_BE | 310 | -0.212% | 0.85 | 122 | -0.165% | -0.15 | 0.86 | -1.08 | 52.575% |
| 1h | F1_TREND_NO_COUNTER | 0.00 | TP1_STRUCT | 157 | -0.131% | 0.66 | 62 | -0.172% | -0.28 | 0.57 | -3.32 | 12.885% |
| 1h | F1_TREND_NO_COUNTER | 0.00 | TP2_STRUCT | 151 | -0.117% | 0.76 | 60 | -0.180% | -0.25 | 0.64 | -2.56 | 15.934% |
| 1h | F1_TREND_NO_COUNTER | 0.00 | FIXED_2R | 148 | -0.081% | 0.83 | 61 | -0.043% | -0.09 | 0.90 | -0.62 | 8.278% |
| 1h | F1_TREND_NO_COUNTER | 0.00 | FIXED_3R | 146 | -0.163% | 0.72 | 60 | -0.048% | -0.12 | 0.91 | -0.54 | 13.012% |
| 1h | F1_TREND_NO_COUNTER | 0.00 | SPLIT_BE | 146 | -0.154% | 0.64 | 60 | -0.105% | -0.23 | 0.74 | -1.63 | 11.340% |
| 1h | F1_TREND_NO_COUNTER | 1.00 | TP1_STRUCT | 195 | -0.132% | 0.72 | 74 | -0.124% | -0.21 | 0.74 | -1.83 | 15.347% |
| 1h | F1_TREND_NO_COUNTER | 1.00 | TP2_STRUCT | 183 | -0.150% | 0.77 | 72 | -0.145% | -0.18 | 0.78 | -1.61 | 21.490% |
| 1h | F1_TREND_NO_COUNTER | 1.00 | FIXED_2R | 174 | -0.152% | 0.82 | 70 | 0.045% | -0.07 | 1.06 | 0.38 | 20.184% |
| 1h | F1_TREND_NO_COUNTER | 1.00 | FIXED_3R | 167 | 0.019% | 1.02 | 66 | 0.033% | -0.16 | 1.04 | 0.21 | 18.961% |
| 1h | F1_TREND_NO_COUNTER | 1.00 | SPLIT_BE | 170 | -0.126% | 0.83 | 66 | 0.050% | -0.08 | 1.08 | 0.41 | 18.689% |
| 1h | F1_TREND_NO_COUNTER | 1.50 | TP1_STRUCT | 212 | -0.161% | 0.71 | 80 | -0.042% | -0.06 | 0.91 | -0.55 | 13.690% |
| 1h | F1_TREND_NO_COUNTER | 1.50 | TP2_STRUCT | 191 | -0.173% | 0.78 | 77 | -0.063% | -0.06 | 0.91 | -0.60 | 19.721% |
| 1h | F1_TREND_NO_COUNTER | 1.50 | FIXED_2R | 175 | -0.070% | 0.94 | 67 | 0.081% | -0.06 | 1.08 | 0.46 | 22.566% |
| 1h | F1_TREND_NO_COUNTER | 1.50 | FIXED_3R | 165 | -0.248% | 0.82 | 63 | 0.072% | -0.06 | 1.06 | 0.32 | 24.556% |
| 1h | F1_TREND_NO_COUNTER | 1.50 | SPLIT_BE | 168 | -0.266% | 0.76 | 67 | 0.185% | 0.06 | 1.23 | 1.13 | 14.215% |
| 1h | F1_TREND_NO_COUNTER | 2.00 | TP1_STRUCT | 214 | -0.168% | 0.71 | 80 | -0.109% | -0.07 | 0.80 | -1.22 | 21.796% |
| 1h | F1_TREND_NO_COUNTER | 2.00 | TP2_STRUCT | 190 | -0.178% | 0.80 | 76 | -0.148% | -0.07 | 0.82 | -1.21 | 31.229% |
| 1h | F1_TREND_NO_COUNTER | 2.00 | FIXED_2R | 164 | -0.430% | 0.74 | 63 | -0.026% | -0.10 | 0.98 | -0.11 | 37.392% |
| 1h | F1_TREND_NO_COUNTER | 2.00 | FIXED_3R | 148 | -0.317% | 0.82 | 57 | -0.012% | -0.12 | 0.99 | -0.04 | 34.673% |
| 1h | F1_TREND_NO_COUNTER | 2.00 | SPLIT_BE | 154 | -0.230% | 0.84 | 61 | -0.038% | -0.11 | 0.97 | -0.17 | 32.923% |
| 1h | F2_STRONG_ANCHOR | 0.00 | TP1_STRUCT | 85 | -0.262% | 0.41 | 33 | -0.113% | -0.30 | 0.68 | -1.58 | 4.430% |
| 1h | F2_STRONG_ANCHOR | 0.00 | TP2_STRUCT | 85 | -0.335% | 0.40 | 33 | -0.104% | -0.15 | 0.78 | -1.01 | 6.488% |
| 1h | F2_STRONG_ANCHOR | 0.00 | FIXED_2R | 85 | -0.215% | 0.59 | 33 | 0.125% | 0.02 | 1.34 | 1.17 | 2.597% |
| 1h | F2_STRONG_ANCHOR | 0.00 | FIXED_3R | 84 | -0.324% | 0.47 | 32 | -0.174% | -0.34 | 0.68 | -1.57 | 6.452% |
| 1h | F2_STRONG_ANCHOR | 0.00 | SPLIT_BE | 84 | -0.282% | 0.42 | 33 | -0.062% | -0.27 | 0.82 | -0.81 | 3.382% |
| 1h | F2_STRONG_ANCHOR | 1.00 | TP1_STRUCT | 107 | -0.184% | 0.63 | 36 | -0.252% | -0.34 | 0.50 | -2.89 | 9.069% |
| 1h | F2_STRONG_ANCHOR | 1.00 | TP2_STRUCT | 104 | -0.225% | 0.67 | 36 | 0.161% | -0.09 | 1.29 | 0.81 | 4.899% |
| 1h | F2_STRONG_ANCHOR | 1.00 | FIXED_2R | 101 | -0.275% | 0.67 | 34 | 0.017% | -0.22 | 1.02 | 0.09 | 5.989% |
| 1h | F2_STRONG_ANCHOR | 1.00 | FIXED_3R | 99 | -0.163% | 0.82 | 34 | 0.088% | -0.25 | 1.11 | 0.36 | 8.553% |
| 1h | F2_STRONG_ANCHOR | 1.00 | SPLIT_BE | 100 | -0.215% | 0.70 | 34 | 0.042% | -0.22 | 1.06 | 0.22 | 6.626% |
| 1h | F2_STRONG_ANCHOR | 1.50 | TP1_STRUCT | 113 | -0.220% | 0.61 | 40 | -0.171% | -0.14 | 0.63 | -1.78 | 9.218% |
| 1h | F2_STRONG_ANCHOR | 1.50 | TP2_STRUCT | 109 | -0.200% | 0.75 | 40 | 0.274% | 0.08 | 1.51 | 1.43 | 5.679% |
| 1h | F2_STRONG_ANCHOR | 1.50 | FIXED_2R | 104 | -0.085% | 0.92 | 36 | 0.151% | -0.14 | 1.16 | 0.59 | 12.056% |
| 1h | F2_STRONG_ANCHOR | 1.50 | FIXED_3R | 96 | -0.294% | 0.77 | 32 | 0.137% | -0.27 | 1.12 | 0.37 | 12.056% |
| 1h | F2_STRONG_ANCHOR | 1.50 | SPLIT_BE | 100 | -0.234% | 0.77 | 34 | 0.216% | -0.05 | 1.27 | 0.81 | 12.056% |
| 1h | F2_STRONG_ANCHOR | 2.00 | TP1_STRUCT | 114 | -0.154% | 0.72 | 41 | -0.274% | -0.17 | 0.52 | -2.41 | 13.795% |
| 1h | F2_STRONG_ANCHOR | 2.00 | TP2_STRUCT | 109 | -0.194% | 0.77 | 41 | 0.176% | 0.01 | 1.27 | 0.86 | 7.709% |
| 1h | F2_STRONG_ANCHOR | 2.00 | FIXED_2R | 95 | -0.238% | 0.84 | 33 | -0.007% | -0.29 | 0.99 | -0.02 | 15.559% |
| 1h | F2_STRONG_ANCHOR | 2.00 | FIXED_3R | 88 | -0.353% | 0.80 | 32 | 0.223% | -0.24 | 1.15 | 0.46 | 15.559% |
| 1h | F2_STRONG_ANCHOR | 2.00 | SPLIT_BE | 94 | -0.116% | 0.91 | 34 | 0.009% | -0.28 | 1.01 | 0.02 | 15.559% |
| 1h | F3_ALIGNED_SEG | 0.00 | TP1_STRUCT | 95 | -0.193% | 0.53 | 41 | -0.267% | -0.45 | 0.42 | -4.22 | 13.315% |
| 1h | F3_ALIGNED_SEG | 0.00 | TP2_STRUCT | 91 | -0.158% | 0.68 | 41 | -0.216% | -0.32 | 0.57 | -2.79 | 14.774% |
| 1h | F3_ALIGNED_SEG | 0.00 | FIXED_2R | 91 | -0.120% | 0.75 | 40 | -0.067% | -0.10 | 0.86 | -0.78 | 8.223% |
| 1h | F3_ALIGNED_SEG | 0.00 | FIXED_3R | 89 | -0.097% | 0.82 | 38 | -0.096% | -0.14 | 0.82 | -0.89 | 10.594% |
| 1h | F3_ALIGNED_SEG | 0.00 | SPLIT_BE | 89 | -0.125% | 0.72 | 40 | -0.139% | -0.22 | 0.68 | -1.78 | 9.942% |
| 1h | F3_ALIGNED_SEG | 1.00 | TP1_STRUCT | 120 | -0.163% | 0.66 | 46 | -0.220% | -0.26 | 0.59 | -2.49 | 12.541% |
| 1h | F3_ALIGNED_SEG | 1.00 | TP2_STRUCT | 116 | -0.135% | 0.78 | 46 | -0.353% | -0.31 | 0.52 | -3.39 | 23.495% |
| 1h | F3_ALIGNED_SEG | 1.00 | FIXED_2R | 108 | -0.094% | 0.88 | 41 | -0.193% | -0.22 | 0.77 | -1.24 | 21.009% |
| 1h | F3_ALIGNED_SEG | 1.00 | FIXED_3R | 103 | -0.157% | 0.83 | 38 | -0.063% | -0.12 | 0.93 | -0.30 | 17.588% |
| 1h | F3_ALIGNED_SEG | 1.00 | SPLIT_BE | 103 | -0.129% | 0.83 | 38 | -0.252% | -0.27 | 0.70 | -1.55 | 18.633% |
| 1h | F3_ALIGNED_SEG | 1.50 | TP1_STRUCT | 133 | -0.202% | 0.65 | 48 | -0.181% | -0.14 | 0.70 | -1.64 | 13.398% |
| 1h | F3_ALIGNED_SEG | 1.50 | TP2_STRUCT | 126 | -0.154% | 0.80 | 46 | -0.330% | -0.19 | 0.61 | -2.40 | 25.283% |
| 1h | F3_ALIGNED_SEG | 1.50 | FIXED_2R | 106 | -0.183% | 0.85 | 37 | -0.116% | -0.07 | 0.90 | -0.48 | 20.266% |
| 1h | F3_ALIGNED_SEG | 1.50 | FIXED_3R | 98 | -0.497% | 0.66 | 37 | -0.184% | -0.15 | 0.86 | -0.61 | 25.080% |
| 1h | F3_ALIGNED_SEG | 1.50 | SPLIT_BE | 102 | -0.217% | 0.79 | 37 | -0.044% | -0.05 | 0.96 | -0.18 | 16.675% |
| 1h | F3_ALIGNED_SEG | 2.00 | TP1_STRUCT | 135 | -0.161% | 0.72 | 48 | -0.237% | -0.13 | 0.65 | -1.87 | 19.749% |
| 1h | F3_ALIGNED_SEG | 2.00 | TP2_STRUCT | 126 | -0.074% | 0.91 | 46 | -0.458% | -0.19 | 0.55 | -2.85 | 32.575% |
| 1h | F3_ALIGNED_SEG | 2.00 | FIXED_2R | 98 | -0.448% | 0.73 | 37 | -0.405% | -0.20 | 0.75 | -1.31 | 27.852% |
| 1h | F3_ALIGNED_SEG | 2.00 | FIXED_3R | 88 | -0.489% | 0.74 | 35 | -0.676% | -0.41 | 0.63 | -1.81 | 39.136% |
| 1h | F3_ALIGNED_SEG | 2.00 | SPLIT_BE | 90 | -0.322% | 0.78 | 36 | -0.408% | -0.21 | 0.71 | -1.38 | 31.011% |
| 4h | F0_ALL | 0.00 | TP1_STRUCT | 122 | -0.284% | 0.61 | 50 | -0.367% | -0.45 | 0.41 | -4.75 | 18.747% |
| 4h | F0_ALL | 0.00 | TP2_STRUCT | 119 | -0.256% | 0.70 | 48 | -0.334% | -0.47 | 0.54 | -3.19 | 18.291% |
| 4h | F0_ALL | 0.00 | FIXED_2R | 117 | -0.233% | 0.74 | 49 | -0.238% | -0.37 | 0.68 | -2.02 | 14.806% |
| 4h | F0_ALL | 0.00 | FIXED_3R | 112 | -0.214% | 0.78 | 48 | -0.296% | -0.39 | 0.64 | -2.18 | 16.159% |
| 4h | F0_ALL | 0.00 | SPLIT_BE | 113 | -0.239% | 0.71 | 48 | -0.255% | -0.36 | 0.63 | -2.36 | 14.905% |
| 4h | F0_ALL | 1.00 | TP1_STRUCT | 148 | -0.328% | 0.65 | 63 | -0.086% | -0.10 | 0.87 | -0.74 | 16.256% |
| 4h | F0_ALL | 1.00 | TP2_STRUCT | 145 | -0.248% | 0.79 | 58 | -0.115% | -0.15 | 0.88 | -0.66 | 19.453% |
| 4h | F0_ALL | 1.00 | FIXED_2R | 133 | -0.177% | 0.88 | 53 | -0.434% | -0.33 | 0.67 | -2.14 | 29.147% |
| 4h | F0_ALL | 1.00 | FIXED_3R | 120 | 0.090% | 1.06 | 50 | -0.907% | -0.57 | 0.43 | -4.17 | 50.687% |
| 4h | F0_ALL | 1.00 | SPLIT_BE | 122 | -0.297% | 0.79 | 53 | -0.307% | -0.23 | 0.72 | -1.74 | 25.722% |
| 4h | F0_ALL | 1.50 | TP1_STRUCT | 153 | -0.383% | 0.65 | 67 | -0.035% | -0.01 | 0.95 | -0.26 | 19.610% |
| 4h | F0_ALL | 1.50 | TP2_STRUCT | 148 | -0.261% | 0.81 | 59 | -0.157% | -0.10 | 0.87 | -0.77 | 28.490% |
| 4h | F0_ALL | 1.50 | FIXED_2R | 120 | -0.029% | 0.99 | 46 | -1.108% | -0.43 | 0.49 | -3.70 | 54.818% |
| 4h | F0_ALL | 1.50 | FIXED_3R | 91 | 0.002% | 1.00 | 44 | -1.180% | -0.45 | 0.49 | -3.29 | 62.757% |
| 4h | F0_ALL | 1.50 | SPLIT_BE | 108 | -0.301% | 0.85 | 47 | -1.000% | -0.41 | 0.49 | -3.52 | 51.949% |
| 4h | F0_ALL | 2.00 | TP1_STRUCT | 152 | -0.310% | 0.73 | 68 | 0.183% | 0.07 | 1.31 | 1.30 | 13.688% |
| 4h | F0_ALL | 2.00 | TP2_STRUCT | 141 | -0.184% | 0.88 | 59 | 0.006% | -0.00 | 1.01 | 0.03 | 18.567% |
| 4h | F0_ALL | 2.00 | FIXED_2R | 93 | 0.182% | 1.07 | 41 | -1.399% | -0.34 | 0.50 | -3.39 | 62.629% |
| 4h | F0_ALL | 2.00 | FIXED_3R | 59 | 0.804% | 1.25 | 39 | -1.250% | -0.25 | 0.57 | -2.47 | 69.812% |
| 4h | F0_ALL | 2.00 | SPLIT_BE | 81 | 0.035% | 1.01 | 40 | -1.644% | -0.44 | 0.40 | -4.25 | 72.479% |
| 4h | F1_TREND_NO_COUNTER | 0.00 | TP1_STRUCT | 48 | -0.248% | 0.63 | 20 | -0.438% | -0.60 | 0.36 | -3.61 | 9.170% |
| 4h | F1_TREND_NO_COUNTER | 0.00 | TP2_STRUCT | 47 | -0.101% | 0.87 | 19 | -0.410% | -0.62 | 0.47 | -2.47 | 10.266% |
| 4h | F1_TREND_NO_COUNTER | 0.00 | FIXED_2R | 47 | -0.182% | 0.79 | 20 | -0.304% | -0.48 | 0.59 | -1.74 | 9.372% |
| 4h | F1_TREND_NO_COUNTER | 0.00 | FIXED_3R | 45 | -0.185% | 0.81 | 20 | -0.068% | -0.23 | 0.91 | -0.29 | 8.856% |
| 4h | F1_TREND_NO_COUNTER | 0.00 | SPLIT_BE | 45 | -0.196% | 0.76 | 20 | -0.245% | -0.42 | 0.67 | -1.29 | 9.243% |
| 4h | F1_TREND_NO_COUNTER | 1.00 | TP1_STRUCT | 59 | -0.360% | 0.61 | 26 | -0.072% | -0.09 | 0.89 | -0.45 | 5.755% |
| 4h | F1_TREND_NO_COUNTER | 1.00 | TP2_STRUCT | 58 | -0.262% | 0.77 | 24 | -0.321% | -0.28 | 0.69 | -1.37 | 13.139% |
| 4h | F1_TREND_NO_COUNTER | 1.00 | FIXED_2R | 54 | -0.221% | 0.85 | 24 | -0.688% | -0.51 | 0.49 | -2.49 | 24.374% |
| 4h | F1_TREND_NO_COUNTER | 1.00 | FIXED_3R | 51 | -0.188% | 0.89 | 24 | -1.304% | -0.80 | 0.19 | -6.33 | 31.299% |
| 4h | F1_TREND_NO_COUNTER | 1.00 | SPLIT_BE | 52 | -0.658% | 0.56 | 25 | -0.487% | -0.31 | 0.52 | -2.39 | 15.075% |
| 4h | F1_TREND_NO_COUNTER | 1.50 | TP1_STRUCT | 60 | -0.144% | 0.83 | 28 | -0.057% | -0.03 | 0.92 | -0.31 | 8.306% |
| 4h | F1_TREND_NO_COUNTER | 1.50 | TP2_STRUCT | 58 | 0.075% | 1.07 | 26 | -0.593% | -0.32 | 0.57 | -2.21 | 20.961% |
| 4h | F1_TREND_NO_COUNTER | 1.50 | FIXED_2R | 49 | 0.204% | 1.10 | 26 | -1.900% | -0.74 | 0.16 | -7.72 | 49.391% |
| 4h | F1_TREND_NO_COUNTER | 1.50 | FIXED_3R | 41 | 0.022% | 1.01 | 26 | -2.120% | -0.94 | 0.11 | -8.74 | 55.116% |
| 4h | F1_TREND_NO_COUNTER | 1.50 | SPLIT_BE | 43 | -0.197% | 0.90 | 26 | -1.865% | -0.76 | 0.15 | -7.76 | 48.479% |
| 4h | F1_TREND_NO_COUNTER | 2.00 | TP1_STRUCT | 59 | -0.159% | 0.83 | 28 | 0.321% | 0.09 | 1.73 | 1.85 | 8.064% |
| 4h | F1_TREND_NO_COUNTER | 2.00 | TP2_STRUCT | 57 | 0.018% | 1.01 | 24 | -0.288% | -0.12 | 0.78 | -0.90 | 14.963% |
| 4h | F1_TREND_NO_COUNTER | 2.00 | FIXED_2R | 44 | 0.564% | 1.23 | 22 | -1.977% | -0.53 | 0.27 | -5.02 | 43.500% |
| 4h | F1_TREND_NO_COUNTER | 2.00 | FIXED_3R | 39 | 0.786% | 1.28 | 21 | -2.457% | -0.70 | 0.16 | -7.07 | 51.605% |
| 4h | F1_TREND_NO_COUNTER | 2.00 | SPLIT_BE | 41 | -0.256% | 0.89 | 21 | -2.287% | -0.67 | 0.15 | -7.34 | 48.021% |
| 4h | F2_STRONG_ANCHOR | 0.00 | TP1_STRUCT | 27 | -0.057% | 0.91 | 10 | -0.442% | -0.58 | 0.34 | -2.59 | 4.419% |
| 4h | F2_STRONG_ANCHOR | 0.00 | TP2_STRUCT | 27 | -0.089% | 0.88 | 10 | -0.707% | -1.01 | 0.16 | -4.55 | 7.074% |
| 4h | F2_STRONG_ANCHOR | 0.00 | FIXED_2R | 27 | -0.051% | 0.93 | 10 | -0.507% | -0.66 | 0.35 | -2.53 | 5.444% |
| 4h | F2_STRONG_ANCHOR | 0.00 | FIXED_3R | 27 | 0.147% | 1.18 | 10 | -0.357% | -0.46 | 0.54 | -1.36 | 4.928% |
| 4h | F2_STRONG_ANCHOR | 0.00 | SPLIT_BE | 27 | 0.005% | 1.01 | 10 | -0.470% | -0.61 | 0.39 | -2.17 | 5.315% |
| 4h | F2_STRONG_ANCHOR | 1.00 | TP1_STRUCT | 31 | -0.194% | 0.77 | 14 | -0.002% | -0.09 | 1.00 | -0.01 | 4.424% |
| 4h | F2_STRONG_ANCHOR | 1.00 | TP2_STRUCT | 31 | -0.139% | 0.87 | 14 | -0.625% | -0.55 | 0.48 | -1.99 | 9.339% |
| 4h | F2_STRONG_ANCHOR | 1.00 | FIXED_2R | 31 | -0.068% | 0.95 | 14 | -0.697% | -0.71 | 0.51 | -1.66 | 13.205% |
| 4h | F2_STRONG_ANCHOR | 1.00 | FIXED_3R | 30 | 0.047% | 1.03 | 14 | -1.819% | -1.14 | 0.00 | -13.24 | 25.469% |
| 4h | F2_STRONG_ANCHOR | 1.00 | SPLIT_BE | 30 | -0.294% | 0.78 | 14 | -0.848% | -0.64 | 0.30 | -3.33 | 11.876% |
| 4h | F2_STRONG_ANCHOR | 1.50 | TP1_STRUCT | 31 | -0.084% | 0.90 | 14 | -0.229% | -0.18 | 0.70 | -0.86 | 7.613% |
| 4h | F2_STRONG_ANCHOR | 1.50 | TP2_STRUCT | 31 | 0.348% | 1.39 | 14 | -1.120% | -0.60 | 0.34 | -2.98 | 15.687% |
| 4h | F2_STRONG_ANCHOR | 1.50 | FIXED_2R | 28 | 1.866% | 2.52 | 14 | -2.601% | -1.09 | 0.00 | -12.75 | 36.420% |
| 4h | F2_STRONG_ANCHOR | 1.50 | FIXED_3R | 26 | 1.722% | 2.02 | 14 | -2.601% | -1.09 | 0.00 | -12.75 | 36.420% |
| 4h | F2_STRONG_ANCHOR | 1.50 | SPLIT_BE | 26 | 1.347% | 2.10 | 14 | -2.284% | -0.97 | 0.05 | -8.28 | 31.972% |
| 4h | F2_STRONG_ANCHOR | 2.00 | TP1_STRUCT | 31 | -0.014% | 0.98 | 15 | 0.143% | -0.01 | 1.26 | 0.57 | 3.858% |
| 4h | F2_STRONG_ANCHOR | 2.00 | TP2_STRUCT | 31 | 0.077% | 1.07 | 15 | -0.569% | -0.21 | 0.63 | -1.28 | 9.675% |
| 4h | F2_STRONG_ANCHOR | 2.00 | FIXED_2R | 26 | 1.877% | 2.04 | 14 | -1.871% | -0.43 | 0.29 | -3.66 | 32.981% |
| 4h | F2_STRONG_ANCHOR | 2.00 | FIXED_3R | 24 | 1.060% | 1.41 | 14 | -1.484% | -0.23 | 0.44 | -2.32 | 32.981% |
| 4h | F2_STRONG_ANCHOR | 2.00 | SPLIT_BE | 24 | 1.383% | 1.88 | 14 | -2.080% | -0.49 | 0.21 | -4.70 | 32.981% |
| 4h | F3_ALIGNED_SEG | 0.00 | TP1_STRUCT | 44 | -0.033% | 0.94 | 19 | -0.392% | -0.59 | 0.37 | -3.31 | 8.956% |
| 4h | F3_ALIGNED_SEG | 0.00 | TP2_STRUCT | 44 | -0.060% | 0.92 | 17 | -0.495% | -0.79 | 0.35 | -3.30 | 10.607% |
| 4h | F3_ALIGNED_SEG | 0.00 | FIXED_2R | 44 | 0.091% | 1.12 | 18 | -0.333% | -0.58 | 0.54 | -1.87 | 9.254% |
| 4h | F3_ALIGNED_SEG | 0.00 | FIXED_3R | 42 | 0.092% | 1.11 | 18 | -0.122% | -0.36 | 0.83 | -0.50 | 8.151% |
| 4h | F3_ALIGNED_SEG | 0.00 | SPLIT_BE | 42 | 0.007% | 1.01 | 18 | -0.220% | -0.43 | 0.67 | -1.14 | 7.881% |
| 4h | F3_ALIGNED_SEG | 1.00 | TP1_STRUCT | 55 | -0.124% | 0.84 | 24 | -0.278% | -0.23 | 0.62 | -1.70 | 9.930% |
| 4h | F3_ALIGNED_SEG | 1.00 | TP2_STRUCT | 55 | -0.139% | 0.87 | 21 | -0.634% | -0.53 | 0.44 | -2.87 | 17.138% |
| 4h | F3_ALIGNED_SEG | 1.00 | FIXED_2R | 51 | 0.167% | 1.13 | 21 | -0.753% | -0.57 | 0.43 | -2.67 | 22.651% |
| 4h | F3_ALIGNED_SEG | 1.00 | FIXED_3R | 47 | 0.405% | 1.29 | 21 | -1.284% | -0.76 | 0.17 | -6.54 | 26.970% |
| 4h | F3_ALIGNED_SEG | 1.00 | SPLIT_BE | 48 | -0.198% | 0.84 | 22 | -0.676% | -0.45 | 0.39 | -3.42 | 18.042% |
| 4h | F3_ALIGNED_SEG | 1.50 | TP1_STRUCT | 56 | -0.042% | 0.95 | 25 | -0.498% | -0.21 | 0.50 | -2.30 | 18.563% |
| 4h | F3_ALIGNED_SEG | 1.50 | TP2_STRUCT | 55 | 0.241% | 1.23 | 22 | -1.240% | -0.62 | 0.27 | -4.71 | 31.108% |
| 4h | F3_ALIGNED_SEG | 1.50 | FIXED_2R | 44 | 1.307% | 1.84 | 21 | -1.779% | -0.67 | 0.17 | -6.54 | 37.354% |
| 4h | F3_ALIGNED_SEG | 1.50 | FIXED_3R | 36 | 0.316% | 1.14 | 20 | -2.416% | -1.10 | 0.00 | -17.49 | 48.312% |
| 4h | F3_ALIGNED_SEG | 1.50 | SPLIT_BE | 40 | 0.167% | 1.10 | 20 | -2.054% | -0.84 | 0.06 | -9.70 | 41.084% |
| 4h | F3_ALIGNED_SEG | 2.00 | TP1_STRUCT | 53 | 0.165% | 1.23 | 25 | -0.341% | -0.09 | 0.64 | -1.36 | 15.717% |
| 4h | F3_ALIGNED_SEG | 2.00 | TP2_STRUCT | 51 | 0.642% | 1.72 | 21 | -1.115% | -0.38 | 0.38 | -3.23 | 27.766% |
| 4h | F3_ALIGNED_SEG | 2.00 | FIXED_2R | 37 | 1.570% | 1.78 | 17 | -2.019% | -0.55 | 0.23 | -5.02 | 34.316% |
| 4h | F3_ALIGNED_SEG | 2.00 | FIXED_3R | 30 | 1.072% | 1.39 | 16 | -2.076% | -0.59 | 0.23 | -4.71 | 33.221% |
| 4h | F3_ALIGNED_SEG | 2.00 | SPLIT_BE | 34 | 0.813% | 1.45 | 17 | -2.426% | -0.77 | 0.08 | -8.69 | 41.236% |

> 限制：这是已保存历史样本上的离线归因，不是前瞻样本；空仓边界、流动性和实际成交排队未模拟，任何筛选后规则仍需新的冻结样本验证。
