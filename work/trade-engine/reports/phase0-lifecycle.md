# Phase 0 · 生命周期变体复跑

生成时间：2026-11-30T04:14:52.136Z　|　分析窗口：800 根　|　OOS：30%

## 口径

- `base-tp2`：现有基线，出场 TP2，无锚点去重/冷却。
- `lifecycle-tp2`：冻结计划 + 锚点去重 + 止损后 4 根冷却，出场 TP2。
- `lifecycle-tp1`：同上，出场 TP1（对应实盘 `TP1_FULL`）。
- `lifecycle-tp1-netrr`：再叠加净 RR ≥ 1.2 过滤。
- 摩擦为单边 bps；入场模型 market / limit_mid 分列；不做合约资金费（本轮只验证生命周期与出场口径）。

## 结果

| 标的 | 周期 | 场景 | 变体 | 摩擦 | 入场 | IS 笔数 | IS 净期望 | OOS 笔数 | OOS 净期望 | OOS 夏普 | OOS 回撤 | PF | 门禁 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| BTCUSDT | 1h | spot | base-tp2 | 5 bps | market | 200 | -0.093% | 90 | 0.088% | 2.03 | 5.745% | 1.38 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp2 | 5 bps | market | 175 | -0.080% | 81 | 0.104% | 2.25 | 4.479% | 1.46 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp1 | 5 bps | market | 189 | -0.080% | 86 | 0.026% | 0.84 | 2.784% | 1.15 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp1-netrr | 5 bps | market | 32 | -0.088% | 16 | 0.110% | 0.88 | 1.912% | 1.36 | 未过 |
| BTCUSDT | 1h | spot | base-tp2 | 5 bps | limit_mid | 187 | -0.124% | 77 | 0.037% | 0.83 | 4.891% | 1.15 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp2 | 5 bps | limit_mid | 157 | -0.112% | 69 | 0.038% | 0.81 | 4.191% | 1.16 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp1 | 5 bps | limit_mid | 170 | -0.082% | 74 | -0.001% | -0.04 | 5.463% | 0.99 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp1-netrr | 5 bps | limit_mid | 41 | -0.098% | 18 | 0.034% | 0.33 | 3.384% | 1.11 | 未过 |
| BTCUSDT | 1h | spot | base-tp2 | 10 bps | market | 200 | -0.193% | 90 | -0.011% | -0.26 | 10.785% | 0.96 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp2 | 10 bps | market | 175 | -0.180% | 81 | 0.004% | 0.10 | 9.079% | 1.02 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp1 | 10 bps | market | 189 | -0.180% | 86 | -0.074% | -2.45 | 9.483% | 0.66 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp1-netrr | 10 bps | market | 20 | -0.116% | 7 | 0.352% | 1.48 | 0.900% | 2.09 | 未过 |
| BTCUSDT | 1h | spot | base-tp2 | 10 bps | limit_mid | 187 | -0.224% | 77 | -0.063% | -1.44 | 11.102% | 0.79 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp2 | 10 bps | limit_mid | 157 | -0.212% | 69 | -0.062% | -1.33 | 9.712% | 0.80 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp1 | 10 bps | limit_mid | 170 | -0.182% | 74 | -0.101% | -3.23 | 11.462% | 0.57 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp1-netrr | 10 bps | limit_mid | 23 | -0.144% | 6 | 0.178% | 0.73 | 0.784% | 1.51 | 未过 |
| BTCUSDT | 1h | spot | base-tp2 | 15 bps | market | 200 | -0.293% | 90 | -0.111% | -2.56 | 16.844% | 0.67 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp2 | 15 bps | market | 175 | -0.280% | 81 | -0.095% | -2.05 | 14.173% | 0.71 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp1 | 15 bps | market | 189 | -0.280% | 86 | -0.174% | -5.74 | 16.183% | 0.38 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp1-netrr | 15 bps | market | 15 | -0.435% | 6 | 0.460% | 1.92 | 0.921% | 2.77 | 未过 |
| BTCUSDT | 1h | spot | base-tp2 | 15 bps | limit_mid | 187 | -0.324% | 77 | -0.163% | -3.72 | 17.600% | 0.55 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp2 | 15 bps | limit_mid | 157 | -0.312% | 69 | -0.162% | -3.47 | 15.710% | 0.55 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp1 | 15 bps | limit_mid | 170 | -0.282% | 74 | -0.201% | -6.41 | 17.461% | 0.32 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp1-netrr | 15 bps | limit_mid | 17 | -0.149% | 4 | -0.248% | -0.76 | 1.497% | 0.58 | 未过 |
| BTCUSDT | 1h | spot | base-tp2 | 20 bps | market | 200 | -0.393% | 90 | -0.211% | -4.86 | 23.942% | 0.48 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp2 | 20 bps | market | 175 | -0.380% | 81 | -0.195% | -4.20 | 20.672% | 0.50 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp1 | 20 bps | market | 189 | -0.380% | 86 | -0.274% | -9.03 | 23.893% | 0.23 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp1-netrr | 20 bps | market | 12 | -0.570% | 3 | -0.167% | -0.39 | 1.758% | 0.71 | 未过 |
| BTCUSDT | 1h | spot | base-tp2 | 20 bps | limit_mid | 187 | -0.424% | 77 | -0.263% | -5.99 | 24.097% | 0.38 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp2 | 20 bps | limit_mid | 157 | -0.412% | 69 | -0.262% | -5.61 | 21.708% | 0.39 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp1 | 20 bps | limit_mid | 170 | -0.382% | 74 | -0.301% | -9.60 | 23.591% | 0.19 | 未过 |
| BTCUSDT | 1h | spot | lifecycle-tp1-netrr | 20 bps | limit_mid | 12 | -0.512% | 3 | -0.136% | -0.32 | 1.697% | 0.76 | 未过 |
| BTCUSDT | 1h | contract | base-tp2 | 8 bps + 0.433 funding | market | 200 | -0.156% | 90 | 0.026% | 0.59 | 8.888% | 1.10 | 未过 |
| BTCUSDT | 1h | contract | lifecycle-tp2 | 8 bps + 0.433 funding | market | 175 | -0.142% | 81 | 0.042% | 0.89 | 7.337% | 1.16 | 未过 |
| BTCUSDT | 1h | contract | lifecycle-tp1 | 8 bps + 0.433 funding | market | 189 | -0.142% | 86 | -0.036% | -1.20 | 6.951% | 0.82 | 未过 |
| BTCUSDT | 1h | contract | lifecycle-tp1-netrr | 8 bps + 0.433 funding | market | 23 | -0.153% | 7 | 0.388% | 1.63 | 0.860% | 2.27 | 未过 |
| BTCUSDT | 1h | contract | base-tp2 | 8 bps + 0.433 funding | limit_mid | 187 | -0.186% | 77 | -0.025% | -0.57 | 8.622% | 0.91 | 未过 |
| BTCUSDT | 1h | contract | lifecycle-tp2 | 8 bps + 0.433 funding | limit_mid | 157 | -0.174% | 69 | -0.024% | -0.51 | 7.430% | 0.91 | 未过 |
| BTCUSDT | 1h | contract | lifecycle-tp1 | 8 bps + 0.433 funding | limit_mid | 170 | -0.143% | 74 | -0.063% | -2.00 | 9.158% | 0.71 | 未过 |
| BTCUSDT | 1h | contract | lifecycle-tp1-netrr | 8 bps + 0.433 funding | limit_mid | 26 | -0.147% | 8 | 0.015% | 0.07 | 1.664% | 1.04 | 未过 |
| BTCUSDT | 4h | spot | base-tp2 | 5 bps | market | 53 | -0.111% | 22 | -0.433% | -4.68 | 10.403% | 0.29 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp2 | 5 bps | market | 45 | -0.095% | 19 | -0.480% | -4.91 | 9.997% | 0.24 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp1 | 5 bps | market | 49 | -0.083% | 22 | -0.315% | -3.46 | 7.395% | 0.38 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp1-netrr | 5 bps | market | 13 | -0.031% | 7 | -0.739% | -3.87 | 5.172% | 0.16 | 未过 |
| BTCUSDT | 4h | spot | base-tp2 | 5 bps | limit_mid | 47 | -0.180% | 20 | -0.440% | -4.22 | 9.718% | 0.30 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp2 | 5 bps | limit_mid | 40 | -0.167% | 17 | -0.444% | -4.37 | 8.468% | 0.26 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp1 | 5 bps | limit_mid | 43 | -0.239% | 19 | -0.384% | -4.23 | 7.806% | 0.29 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp1-netrr | 5 bps | limit_mid | 12 | -0.465% | 7 | -0.680% | -3.74 | 4.757% | 0.17 | 未过 |
| BTCUSDT | 4h | spot | base-tp2 | 10 bps | market | 53 | -0.211% | 22 | -0.533% | -5.77 | 12.506% | 0.22 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp2 | 10 bps | market | 45 | -0.195% | 19 | -0.580% | -5.93 | 11.800% | 0.19 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp1 | 10 bps | market | 49 | -0.183% | 22 | -0.415% | -4.56 | 9.496% | 0.27 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp1-netrr | 10 bps | market | 7 | -0.203% | 5 | -0.815% | -2.99 | 4.075% | 0.18 | 未过 |
| BTCUSDT | 4h | spot | base-tp2 | 10 bps | limit_mid | 47 | -0.280% | 20 | -0.540% | -5.18 | 11.621% | 0.23 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp2 | 10 bps | limit_mid | 40 | -0.267% | 17 | -0.544% | -5.36 | 10.070% | 0.21 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp1 | 10 bps | limit_mid | 43 | -0.339% | 19 | -0.484% | -5.33 | 9.608% | 0.21 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp1-netrr | 10 bps | limit_mid | 8 | -1.057% | 5 | -0.743% | -2.86 | 3.714% | 0.19 | 未过 |
| BTCUSDT | 4h | spot | base-tp2 | 15 bps | market | 53 | -0.311% | 22 | -0.633% | -6.85 | 14.609% | 0.17 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp2 | 15 bps | market | 45 | -0.295% | 19 | -0.681% | -6.95 | 13.604% | 0.14 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp1 | 15 bps | market | 49 | -0.283% | 22 | -0.515% | -5.65 | 11.597% | 0.18 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp1-netrr | 15 bps | market | 3 | 0.352% | 2 | -1.593% | -7.15 | 3.187% | 0.00 | 未过 |
| BTCUSDT | 4h | spot | base-tp2 | 15 bps | limit_mid | 47 | -0.380% | 20 | -0.640% | -6.14 | 13.524% | 0.19 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp2 | 15 bps | limit_mid | 40 | -0.367% | 17 | -0.644% | -6.35 | 11.672% | 0.16 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp1 | 15 bps | limit_mid | 43 | -0.439% | 19 | -0.584% | -6.43 | 11.409% | 0.15 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp1-netrr | 15 bps | limit_mid | 5 | -1.139% | 2 | -1.449% | -6.96 | 2.897% | 0.00 | 未过 |
| BTCUSDT | 4h | spot | base-tp2 | 20 bps | market | 53 | -0.412% | 22 | -0.734% | -7.93 | 16.712% | 0.13 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp2 | 20 bps | market | 45 | -0.395% | 19 | -0.781% | -7.97 | 15.407% | 0.11 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp1 | 20 bps | market | 49 | -0.383% | 22 | -0.615% | -6.75 | 13.699% | 0.12 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp1-netrr | 20 bps | market | 3 | 0.252% | 2 | -1.694% | -7.59 | 3.387% | 0.00 | 未过 |
| BTCUSDT | 4h | spot | base-tp2 | 20 bps | limit_mid | 47 | -0.480% | 20 | -0.741% | -7.10 | 15.426% | 0.14 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp2 | 20 bps | limit_mid | 40 | -0.467% | 17 | -0.745% | -7.33 | 13.274% | 0.12 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp1 | 20 bps | limit_mid | 43 | -0.539% | 19 | -0.684% | -7.53 | 13.211% | 0.10 | 未过 |
| BTCUSDT | 4h | spot | lifecycle-tp1-netrr | 20 bps | limit_mid | 3 | -1.280% | 2 | -1.549% | -7.42 | 3.098% | 0.00 | 未过 |
| BTCUSDT | 4h | contract | base-tp2 | 8 bps + 0.433 funding | market | 53 | -0.182% | 22 | -0.504% | -5.42 | 11.894% | 0.24 | 未过 |
| BTCUSDT | 4h | contract | lifecycle-tp2 | 8 bps + 0.433 funding | market | 45 | -0.166% | 19 | -0.552% | -5.60 | 11.293% | 0.20 | 未过 |
| BTCUSDT | 4h | contract | lifecycle-tp1 | 8 bps + 0.433 funding | market | 49 | -0.151% | 22 | -0.383% | -4.19 | 8.824% | 0.30 | 未过 |
| BTCUSDT | 4h | contract | lifecycle-tp1-netrr | 8 bps + 0.433 funding | market | 8 | -0.267% | 5 | -0.791% | -2.90 | 3.955% | 0.19 | 未过 |
| BTCUSDT | 4h | contract | base-tp2 | 8 bps + 0.433 funding | limit_mid | 47 | -0.247% | 20 | -0.508% | -4.86 | 11.018% | 0.25 | 未过 |
| BTCUSDT | 4h | contract | lifecycle-tp2 | 8 bps + 0.433 funding | limit_mid | 40 | -0.234% | 17 | -0.513% | -5.02 | 9.574% | 0.22 | 未过 |
| BTCUSDT | 4h | contract | lifecycle-tp1 | 8 bps + 0.433 funding | limit_mid | 43 | -0.305% | 19 | -0.450% | -4.93 | 9.001% | 0.24 | 未过 |
| BTCUSDT | 4h | contract | lifecycle-tp1-netrr | 8 bps + 0.433 funding | limit_mid | 11 | -0.625% | 6 | -0.774% | -3.60 | 4.642% | 0.17 | 未过 |
| ETHUSDT | 1h | spot | base-tp2 | 5 bps | market | 221 | -0.094% | 86 | -0.025% | -0.46 | 8.649% | 0.93 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp2 | 5 bps | market | 190 | -0.090% | 73 | -0.083% | -1.49 | 8.890% | 0.78 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp1 | 5 bps | market | 207 | -0.094% | 78 | -0.143% | -4.10 | 14.097% | 0.52 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp1-netrr | 5 bps | market | 32 | -0.153% | 14 | -0.308% | -2.41 | 4.841% | 0.42 | 未过 |
| ETHUSDT | 1h | spot | base-tp2 | 5 bps | limit_mid | 214 | -0.195% | 84 | 0.004% | 0.07 | 6.278% | 1.01 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp2 | 5 bps | limit_mid | 172 | -0.180% | 66 | -0.042% | -0.66 | 6.496% | 0.89 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp1 | 5 bps | limit_mid | 187 | -0.147% | 69 | -0.147% | -4.01 | 12.718% | 0.52 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp1-netrr | 5 bps | limit_mid | 40 | -0.285% | 15 | -0.336% | -3.03 | 6.550% | 0.35 | 未过 |
| ETHUSDT | 1h | spot | base-tp2 | 10 bps | market | 221 | -0.194% | 86 | -0.125% | -2.30 | 15.124% | 0.70 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp2 | 10 bps | market | 190 | -0.190% | 73 | -0.183% | -3.27 | 14.904% | 0.58 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp1 | 10 bps | market | 207 | -0.194% | 78 | -0.243% | -6.96 | 21.191% | 0.31 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp1-netrr | 10 bps | market | 20 | -0.243% | 8 | -0.638% | -3.48 | 5.102% | 0.21 | 未过 |
| ETHUSDT | 1h | spot | base-tp2 | 10 bps | limit_mid | 214 | -0.295% | 84 | -0.096% | -1.67 | 11.490% | 0.77 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp2 | 10 bps | limit_mid | 172 | -0.280% | 66 | -0.142% | -2.24 | 11.107% | 0.67 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp1 | 10 bps | limit_mid | 187 | -0.247% | 69 | -0.247% | -6.73 | 19.113% | 0.33 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp1-netrr | 10 bps | limit_mid | 21 | -0.530% | 11 | -0.461% | -3.23 | 5.534% | 0.28 | 未过 |
| ETHUSDT | 1h | spot | base-tp2 | 15 bps | market | 221 | -0.294% | 86 | -0.225% | -4.13 | 21.625% | 0.53 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp2 | 15 bps | market | 190 | -0.290% | 73 | -0.283% | -5.06 | 21.803% | 0.44 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp1 | 15 bps | market | 207 | -0.294% | 78 | -0.343% | -9.82 | 28.285% | 0.18 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp1-netrr | 15 bps | market | 8 | -0.165% | 6 | -0.720% | -2.88 | 4.321% | 0.22 | 未过 |
| ETHUSDT | 1h | spot | base-tp2 | 15 bps | limit_mid | 214 | -0.395% | 84 | -0.196% | -3.40 | 18.744% | 0.59 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp2 | 15 bps | limit_mid | 172 | -0.380% | 66 | -0.242% | -3.81 | 17.306% | 0.52 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp1 | 15 bps | limit_mid | 187 | -0.347% | 69 | -0.347% | -9.45 | 25.509% | 0.20 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp1-netrr | 15 bps | limit_mid | 11 | -0.741% | 6 | -0.986% | -11.16 | 5.913% | 0.00 | 未过 |
| ETHUSDT | 1h | spot | base-tp2 | 20 bps | market | 221 | -0.394% | 86 | -0.325% | -5.97 | 28.904% | 0.41 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp2 | 20 bps | market | 190 | -0.389% | 73 | -0.383% | -6.85 | 28.703% | 0.33 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp1 | 20 bps | market | 207 | -0.394% | 78 | -0.443% | -12.68 | 35.378% | 0.10 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp1-netrr | 20 bps | market | 5 | -0.214% | 4 | -0.543% | -1.57 | 2.170% | 0.34 | 未过 |
| ETHUSDT | 1h | spot | base-tp2 | 20 bps | limit_mid | 214 | -0.495% | 84 | -0.296% | -5.13 | 26.443% | 0.46 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp2 | 20 bps | limit_mid | 172 | -0.480% | 66 | -0.342% | -5.39 | 23.506% | 0.40 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp1 | 20 bps | limit_mid | 187 | -0.447% | 69 | -0.447% | -12.17 | 31.905% | 0.12 | 未过 |
| ETHUSDT | 1h | spot | lifecycle-tp1-netrr | 20 bps | limit_mid | 6 | -1.150% | 4 | -1.175% | -9.21 | 4.702% | 0.00 | 未过 |
| ETHUSDT | 1h | contract | base-tp2 | 8 bps + 0.374 funding | market | 221 | -0.156% | 86 | -0.087% | -1.60 | 12.654% | 0.78 | 未过 |
| ETHUSDT | 1h | contract | lifecycle-tp2 | 8 bps + 0.374 funding | market | 190 | -0.152% | 73 | -0.145% | -2.60 | 12.293% | 0.65 | 未过 |
| ETHUSDT | 1h | contract | lifecycle-tp1 | 8 bps + 0.374 funding | market | 207 | -0.156% | 78 | -0.205% | -5.85 | 18.469% | 0.38 | 未过 |
| ETHUSDT | 1h | contract | lifecycle-tp1-netrr | 8 bps + 0.374 funding | market | 22 | -0.161% | 9 | -0.589% | -3.63 | 5.302% | 0.20 | 未过 |
| ETHUSDT | 1h | contract | base-tp2 | 8 bps + 0.374 funding | limit_mid | 214 | -0.257% | 84 | -0.058% | -1.00 | 8.979% | 0.85 | 未过 |
| ETHUSDT | 1h | contract | lifecycle-tp2 | 8 bps + 0.374 funding | limit_mid | 172 | -0.242% | 66 | -0.103% | -1.63 | 8.946% | 0.75 | 未过 |
| ETHUSDT | 1h | contract | lifecycle-tp1 | 8 bps + 0.374 funding | limit_mid | 187 | -0.208% | 69 | -0.208% | -5.66 | 16.620% | 0.39 | 未过 |
| ETHUSDT | 1h | contract | lifecycle-tp1-netrr | 8 bps + 0.374 funding | limit_mid | 24 | -0.389% | 11 | -0.424% | -2.97 | 5.323% | 0.31 | 未过 |
| ETHUSDT | 4h | spot | base-tp2 | 5 bps | market | 51 | 0.012% | 25 | -0.124% | -0.82 | 5.816% | 0.81 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp2 | 5 bps | market | 43 | -0.059% | 23 | -0.054% | -0.34 | 3.977% | 0.91 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp1 | 5 bps | market | 43 | -0.162% | 23 | 0.042% | 0.35 | 3.841% | 1.10 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp1-netrr | 5 bps | market | 14 | -0.081% | 5 | -0.450% | -1.38 | 3.028% | 0.42 | 未过 |
| ETHUSDT | 4h | spot | base-tp2 | 5 bps | limit_mid | 49 | -0.122% | 23 | -0.034% | -0.21 | 4.181% | 0.94 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp2 | 5 bps | limit_mid | 39 | -0.171% | 19 | 0.038% | 0.21 | 4.080% | 1.07 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp1 | 5 bps | limit_mid | 39 | -0.216% | 19 | 0.017% | 0.12 | 3.680% | 1.04 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp1-netrr | 5 bps | limit_mid | 15 | -0.207% | 7 | -0.155% | -0.49 | 2.937% | 0.77 | 未过 |
| ETHUSDT | 4h | spot | base-tp2 | 10 bps | market | 51 | -0.088% | 25 | -0.224% | -1.49 | 7.752% | 0.68 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp2 | 10 bps | market | 43 | -0.158% | 23 | -0.154% | -0.96 | 5.713% | 0.77 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp1 | 10 bps | market | 43 | -0.262% | 23 | -0.058% | -0.48 | 4.465% | 0.87 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp1-netrr | 10 bps | market | 11 | -0.347% | 3 | -1.205% | -10.86 | 3.616% | 0.00 | 未过 |
| ETHUSDT | 4h | spot | base-tp2 | 10 bps | limit_mid | 49 | -0.222% | 23 | -0.134% | -0.85 | 5.534% | 0.79 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp2 | 10 bps | limit_mid | 39 | -0.271% | 19 | -0.063% | -0.34 | 4.781% | 0.90 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp1 | 10 bps | limit_mid | 39 | -0.316% | 19 | -0.083% | -0.57 | 4.281% | 0.84 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp1-netrr | 10 bps | limit_mid | 13 | -0.366% | 4 | -0.401% | -0.92 | 2.469% | 0.52 | 未过 |
| ETHUSDT | 4h | spot | base-tp2 | 15 bps | market | 51 | -0.188% | 25 | -0.324% | -2.16 | 10.152% | 0.58 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp2 | 15 bps | market | 43 | -0.258% | 23 | -0.254% | -1.59 | 7.913% | 0.65 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp1 | 15 bps | market | 43 | -0.362% | 23 | -0.158% | -1.31 | 5.457% | 0.69 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp1-netrr | 15 bps | market | 7 | -0.938% | 0 | — | — | — | — | 未过 |
| ETHUSDT | 4h | spot | base-tp2 | 15 bps | limit_mid | 49 | -0.322% | 23 | -0.234% | -1.49 | 7.721% | 0.67 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp2 | 15 bps | limit_mid | 39 | -0.370% | 19 | -0.163% | -0.89 | 5.483% | 0.76 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp1 | 15 bps | limit_mid | 39 | -0.416% | 19 | -0.183% | -1.26 | 5.631% | 0.68 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp1-netrr | 15 bps | limit_mid | 8 | -1.141% | 3 | -0.280% | -0.48 | 1.502% | 0.66 | 未过 |
| ETHUSDT | 4h | spot | base-tp2 | 20 bps | market | 51 | -0.288% | 25 | -0.424% | -2.82 | 12.552% | 0.49 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp2 | 20 bps | market | 43 | -0.358% | 23 | -0.354% | -2.21 | 10.113% | 0.55 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp1 | 20 bps | market | 43 | -0.462% | 23 | -0.258% | -2.13 | 7.560% | 0.53 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp1-netrr | 20 bps | market | 6 | -1.460% | 0 | — | — | — | — | 未过 |
| ETHUSDT | 4h | spot | base-tp2 | 20 bps | limit_mid | 49 | -0.422% | 23 | -0.334% | -2.13 | 9.921% | 0.57 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp2 | 20 bps | limit_mid | 39 | -0.470% | 19 | -0.263% | -1.45 | 7.238% | 0.65 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp1 | 20 bps | limit_mid | 39 | -0.516% | 19 | -0.283% | -1.95 | 7.333% | 0.55 | 未过 |
| ETHUSDT | 4h | spot | lifecycle-tp1-netrr | 20 bps | limit_mid | 6 | -1.257% | 1 | -1.601% | — | 1.601% | 0.00 | 未过 |
| ETHUSDT | 4h | contract | base-tp2 | 8 bps + 0.374 funding | market | 51 | -0.055% | 25 | -0.189% | -1.26 | 6.930% | 0.72 | 未过 |
| ETHUSDT | 4h | contract | lifecycle-tp2 | 8 bps + 0.374 funding | market | 43 | -0.125% | 23 | -0.120% | -0.75 | 4.958% | 0.82 | 未过 |
| ETHUSDT | 4h | contract | lifecycle-tp1 | 8 bps + 0.374 funding | market | 43 | -0.227% | 23 | -0.022% | -0.18 | 4.207% | 0.95 | 未过 |
| ETHUSDT | 4h | contract | lifecycle-tp1-netrr | 8 bps + 0.374 funding | market | 11 | -0.312% | 4 | -0.485% | -1.15 | 2.586% | 0.45 | 未过 |
| ETHUSDT | 4h | contract | base-tp2 | 8 bps + 0.374 funding | limit_mid | 49 | -0.186% | 23 | -0.097% | -0.62 | 4.879% | 0.84 | 未过 |
| ETHUSDT | 4h | contract | lifecycle-tp2 | 8 bps + 0.374 funding | limit_mid | 39 | -0.235% | 19 | -0.026% | -0.14 | 4.506% | 0.96 | 未过 |
| ETHUSDT | 4h | contract | lifecycle-tp1 | 8 bps + 0.374 funding | limit_mid | 39 | -0.279% | 19 | -0.045% | -0.31 | 4.044% | 0.91 | 未过 |
| ETHUSDT | 4h | contract | lifecycle-tp1-netrr | 8 bps + 0.374 funding | limit_mid | 15 | -0.271% | 4 | -0.365% | -0.84 | 2.406% | 0.55 | 未过 |
| SOLUSDT | 1h | spot | base-tp2 | 5 bps | market | 189 | -0.149% | 75 | -0.067% | -1.25 | 12.625% | 0.82 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp2 | 5 bps | market | 168 | -0.085% | 66 | -0.145% | -2.64 | 14.438% | 0.65 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp1 | 5 bps | market | 177 | -0.066% | 70 | -0.062% | -1.47 | 8.988% | 0.79 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp1-netrr | 5 bps | market | 44 | -0.190% | 15 | -0.438% | -3.88 | 8.234% | 0.30 | 未过 |
| SOLUSDT | 1h | spot | base-tp2 | 5 bps | limit_mid | 189 | -0.171% | 79 | -0.068% | -1.24 | 17.164% | 0.83 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp2 | 5 bps | limit_mid | 159 | -0.080% | 65 | -0.064% | -1.06 | 13.855% | 0.84 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp1 | 5 bps | limit_mid | 170 | -0.043% | 67 | -0.007% | -0.16 | 8.238% | 0.97 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp1-netrr | 5 bps | limit_mid | 57 | -0.121% | 21 | -0.192% | -1.81 | 8.027% | 0.59 | 未过 |
| SOLUSDT | 1h | spot | base-tp2 | 10 bps | market | 189 | -0.249% | 75 | -0.167% | -3.12 | 19.025% | 0.62 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp2 | 10 bps | market | 168 | -0.184% | 66 | -0.245% | -4.46 | 20.138% | 0.49 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp1 | 10 bps | market | 177 | -0.166% | 70 | -0.162% | -3.84 | 13.912% | 0.52 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp1-netrr | 10 bps | market | 28 | -0.183% | 7 | -0.879% | -20.19 | 6.156% | 0.00 | 未过 |
| SOLUSDT | 1h | spot | base-tp2 | 10 bps | limit_mid | 189 | -0.271% | 79 | -0.168% | -3.07 | 23.762% | 0.63 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp2 | 10 bps | limit_mid | 159 | -0.180% | 65 | -0.164% | -2.73 | 19.154% | 0.64 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp1 | 10 bps | limit_mid | 170 | -0.143% | 67 | -0.107% | -2.31 | 12.190% | 0.67 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp1-netrr | 10 bps | limit_mid | 38 | -0.235% | 13 | -0.453% | -3.43 | 8.280% | 0.29 | 未过 |
| SOLUSDT | 1h | spot | base-tp2 | 15 bps | market | 189 | -0.349% | 75 | -0.267% | -4.99 | 25.426% | 0.46 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp2 | 15 bps | market | 168 | -0.284% | 66 | -0.345% | -6.28 | 25.839% | 0.36 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp1 | 15 bps | market | 177 | -0.265% | 70 | -0.262% | -6.21 | 20.112% | 0.33 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp1-netrr | 15 bps | market | 22 | -0.193% | 5 | -0.935% | -21.26 | 4.673% | 0.00 | 未过 |
| SOLUSDT | 1h | spot | base-tp2 | 15 bps | limit_mid | 189 | -0.371% | 79 | -0.268% | -4.91 | 30.360% | 0.48 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp2 | 15 bps | limit_mid | 159 | -0.280% | 65 | -0.264% | -4.40 | 24.452% | 0.49 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp1 | 15 bps | limit_mid | 170 | -0.243% | 67 | -0.207% | -4.46 | 17.168% | 0.45 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp1-netrr | 15 bps | limit_mid | 24 | -0.259% | 7 | -0.845% | -19.30 | 5.915% | 0.00 | 未过 |
| SOLUSDT | 1h | spot | base-tp2 | 20 bps | market | 189 | -0.449% | 75 | -0.367% | -6.85 | 32.018% | 0.34 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp2 | 20 bps | market | 168 | -0.384% | 66 | -0.445% | -8.10 | 31.731% | 0.27 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp1 | 20 bps | market | 177 | -0.365% | 70 | -0.362% | -8.59 | 26.473% | 0.20 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp1-netrr | 20 bps | market | 18 | -0.426% | 1 | -0.897% | — | 0.897% | 0.00 | 未过 |
| SOLUSDT | 1h | spot | base-tp2 | 20 bps | limit_mid | 189 | -0.471% | 79 | -0.367% | -6.74 | 37.111% | 0.37 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp2 | 20 bps | limit_mid | 159 | -0.380% | 65 | -0.364% | -6.06 | 29.903% | 0.38 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp1 | 20 bps | limit_mid | 170 | -0.343% | 67 | -0.307% | -6.61 | 22.556% | 0.30 | 未过 |
| SOLUSDT | 1h | spot | lifecycle-tp1-netrr | 20 bps | limit_mid | 19 | -0.391% | 1 | -0.887% | — | 0.887% | 0.00 | 未过 |
| SOLUSDT | 1h | contract | base-tp2 | 8 bps + 0.051 funding | market | 189 | -0.209% | 75 | -0.128% | -2.38 | 16.482% | 0.69 | 未过 |
| SOLUSDT | 1h | contract | lifecycle-tp2 | 8 bps + 0.051 funding | market | 168 | -0.145% | 66 | -0.205% | -3.74 | 17.872% | 0.55 | 未过 |
| SOLUSDT | 1h | contract | lifecycle-tp1 | 8 bps + 0.051 funding | market | 177 | -0.126% | 70 | -0.122% | -2.90 | 11.744% | 0.61 | 未过 |
| SOLUSDT | 1h | contract | lifecycle-tp1-netrr | 8 bps + 0.051 funding | market | 33 | -0.061% | 10 | -0.506% | -3.76 | 5.589% | 0.24 | 未过 |
| SOLUSDT | 1h | contract | base-tp2 | 8 bps + 0.051 funding | limit_mid | 189 | -0.231% | 79 | -0.128% | -2.34 | 21.133% | 0.70 | 未过 |
| SOLUSDT | 1h | contract | lifecycle-tp2 | 8 bps + 0.051 funding | limit_mid | 159 | -0.140% | 65 | -0.124% | -2.07 | 17.043% | 0.71 | 未过 |
| SOLUSDT | 1h | contract | lifecycle-tp1 | 8 bps + 0.051 funding | limit_mid | 170 | -0.103% | 67 | -0.067% | -1.45 | 10.595% | 0.78 | 未过 |
| SOLUSDT | 1h | contract | lifecycle-tp1-netrr | 8 bps + 0.051 funding | limit_mid | 45 | -0.234% | 18 | -0.328% | -2.86 | 8.529% | 0.42 | 未过 |
| SOLUSDT | 4h | spot | base-tp2 | 5 bps | market | 59 | -0.228% | 11 | -0.170% | -0.53 | 5.490% | 0.80 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp2 | 5 bps | market | 44 | -0.131% | 10 | -0.262% | -0.75 | 5.490% | 0.73 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp1 | 5 bps | market | 47 | -0.168% | 10 | -0.668% | -3.00 | 6.677% | 0.30 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp1-netrr | 5 bps | market | 13 | -0.524% | 2 | -1.737% | -134.94 | 3.474% | 0.00 | 未过 |
| SOLUSDT | 4h | spot | base-tp2 | 5 bps | limit_mid | 57 | -0.296% | 11 | -0.373% | -1.16 | 6.633% | 0.62 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp2 | 5 bps | limit_mid | 41 | -0.256% | 10 | -0.489% | -1.41 | 6.876% | 0.54 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp1 | 5 bps | limit_mid | 43 | -0.292% | 10 | -0.584% | -2.51 | 5.915% | 0.36 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp1-netrr | 5 bps | limit_mid | 13 | -0.699% | 2 | -1.294% | -5.77 | 2.588% | 0.00 | 未过 |
| SOLUSDT | 4h | spot | base-tp2 | 10 bps | market | 59 | -0.328% | 11 | -0.270% | -0.84 | 5.889% | 0.71 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp2 | 10 bps | market | 44 | -0.231% | 10 | -0.362% | -1.03 | 5.889% | 0.65 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp1 | 10 bps | market | 47 | -0.268% | 10 | -0.768% | -3.45 | 7.677% | 0.25 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp1-netrr | 10 bps | market | 8 | -0.703% | 1 | -1.859% | — | 1.859% | 0.00 | 未过 |
| SOLUSDT | 4h | spot | base-tp2 | 10 bps | limit_mid | 57 | -0.396% | 11 | -0.473% | -1.47 | 7.131% | 0.55 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp2 | 10 bps | limit_mid | 41 | -0.356% | 10 | -0.589% | -1.69 | 7.677% | 0.49 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp1 | 10 bps | limit_mid | 43 | -0.392% | 10 | -0.684% | -2.94 | 6.836% | 0.31 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp1-netrr | 10 bps | limit_mid | 11 | -0.761% | 1 | -1.769% | — | 1.769% | 0.00 | 未过 |
| SOLUSDT | 4h | spot | base-tp2 | 15 bps | market | 59 | -0.428% | 11 | -0.370% | -1.15 | 6.288% | 0.63 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp2 | 15 bps | market | 44 | -0.331% | 10 | -0.462% | -1.32 | 6.288% | 0.58 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp1 | 15 bps | market | 47 | -0.369% | 10 | -0.868% | -3.90 | 8.676% | 0.21 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp1-netrr | 15 bps | market | 7 | -0.593% | 1 | -1.960% | — | 1.960% | 0.00 | 未过 |
| SOLUSDT | 4h | spot | base-tp2 | 15 bps | limit_mid | 57 | -0.496% | 11 | -0.573% | -1.78 | 7.889% | 0.49 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp2 | 15 bps | limit_mid | 41 | -0.456% | 10 | -0.689% | -1.98 | 8.478% | 0.44 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp1 | 15 bps | limit_mid | 43 | -0.492% | 10 | -0.784% | -3.36 | 7.836% | 0.26 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp1-netrr | 15 bps | limit_mid | 8 | -0.902% | 1 | -1.870% | — | 1.870% | 0.00 | 未过 |
| SOLUSDT | 4h | spot | base-tp2 | 20 bps | market | 59 | -0.528% | 11 | -0.470% | -1.46 | 6.687% | 0.56 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp2 | 20 bps | market | 44 | -0.431% | 10 | -0.562% | -1.60 | 6.687% | 0.52 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp1 | 20 bps | market | 47 | -0.469% | 10 | -0.968% | -4.35 | 9.676% | 0.17 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp1-netrr | 20 bps | market | 6 | -1.031% | 1 | -2.061% | — | 2.061% | 0.00 | 未过 |
| SOLUSDT | 4h | spot | base-tp2 | 20 bps | limit_mid | 57 | -0.596% | 11 | -0.673% | -2.09 | 8.790% | 0.43 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp2 | 20 bps | limit_mid | 41 | -0.556% | 10 | -0.789% | -2.27 | 9.279% | 0.40 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp1 | 20 bps | limit_mid | 43 | -0.592% | 10 | -0.884% | -3.79 | 8.836% | 0.21 | 未过 |
| SOLUSDT | 4h | spot | lifecycle-tp1-netrr | 20 bps | limit_mid | 6 | -0.913% | 1 | -1.970% | — | 1.970% | 0.00 | 未过 |
| SOLUSDT | 4h | contract | base-tp2 | 8 bps + 0.051 funding | market | 59 | -0.289% | 11 | -0.231% | -0.72 | 5.731% | 0.75 | 未过 |
| SOLUSDT | 4h | contract | lifecycle-tp2 | 8 bps + 0.051 funding | market | 44 | -0.192% | 10 | -0.323% | -0.92 | 5.731% | 0.68 | 未过 |
| SOLUSDT | 4h | contract | lifecycle-tp1 | 8 bps + 0.051 funding | market | 47 | -0.229% | 10 | -0.728% | -3.27 | 7.282% | 0.27 | 未过 |
| SOLUSDT | 4h | contract | lifecycle-tp1-netrr | 8 bps + 0.051 funding | market | 11 | -0.830% | 2 | -1.799% | -141.36 | 3.597% | 0.00 | 未过 |
| SOLUSDT | 4h | contract | base-tp2 | 8 bps + 0.051 funding | limit_mid | 57 | -0.357% | 11 | -0.434% | -1.34 | 6.933% | 0.57 | 未过 |
| SOLUSDT | 4h | contract | lifecycle-tp2 | 8 bps + 0.051 funding | limit_mid | 41 | -0.316% | 10 | -0.550% | -1.58 | 7.360% | 0.51 | 未过 |
| SOLUSDT | 4h | contract | lifecycle-tp1 | 8 bps + 0.051 funding | limit_mid | 43 | -0.352% | 10 | -0.644% | -2.76 | 6.440% | 0.33 | 未过 |
| SOLUSDT | 4h | contract | lifecycle-tp1-netrr | 8 bps + 0.051 funding | limit_mid | 11 | -0.722% | 1 | -1.729% | — | 1.729% | 0.00 | 未过 |

## Go / No-Go

- 通过门禁的组合数：**0**
- base-tp2：60 组，通过 0 组；最高 OOS 净期望 0.088%（BTCUSDT 1h 5bps market）
- lifecycle-tp2：60 组，通过 0 组；最高 OOS 净期望 0.104%（BTCUSDT 1h 5bps market）
- lifecycle-tp1：60 组，通过 0 组；最高 OOS 净期望 0.042%（ETHUSDT 4h 5bps market）
- lifecycle-tp1-netrr：60 组，通过 0 组；最高 OOS 净期望 0.460%（BTCUSDT 1h 15bps market）

> 门禁：OOS 笔数 ≥ 200（4h ≥ 80）、OOS 净期望 > 0、OOS 夏普 ≥ 1.2、最大回撤 ≤ 15%。
