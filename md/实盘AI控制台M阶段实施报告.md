# 实盘 AI 控制台 M 阶段实施报告

> 日期：2026-11-30
> 代码基线：`3d16147` + 本轮未提交改动
> 范围：按 [实盘AI控制台前端实施计划.md](./实盘AI控制台前端实施计划.md) 完成 M1-Lite、M2-Lite、M3-Focus。

---

## 一、完成情况

| 阶段 | 状态 | 交付 |
| --- | --- | --- |
| M1-Lite 只读观测 | 已完成 | migration v2、运行态/事件/算仓/对账/控制审计表、只读控制面、BFF 代理与离线 SQLite 降级、安全顶栏、实盘观测台、决策详情抽屉、图表决策锚点 |
| M2-Lite 保命操作 | 已完成 | Pause / Reconcile / Kill 异步受理（202）、`control_audit` 幂等占位、`global_killed`/`daily_tripped`、撤入场挂单、`MANUAL_PAUSED`/`KILL_SWITCH_ACTIVE` 门禁码、CLI pause/resume/unlock、POST nonce + 幂等防护、竞态测试 |
| M3-Focus 复盘与图表 | 已完成 | 账本绩效与手续费/资金费归因、反事实复盘、图表决策锚点、只读配置、最近一次 Preflight 展示、`preflight --record` |

---

## 二、关键文件

### trade-engine

| 文件 | 作用 |
| --- | --- |
| `src/db/migrations.ts` | schema v2：运行态、事件、决策审计、对账历史、控制审计、最后交易所快照、Preflight 报告；用 `PRAGMA table_info` 做可重复加列 |
| `src/db/audit.ts` | 运行态单行 UPSERT、事件、算仓/门禁/执行审计、控制审计占位与状态、最后交易所快照、Preflight 记录、保留周期 |
| `src/api/types.ts` | 控制面 DTO |
| `src/api/queries.ts` | 轻量决策列表、决策详情、账本绩效、反事实汇总、对账历史、Preflight、只读配置 |
| `src/api/state.ts` | 内存运行态、三种心跳年龄、交易所快照、托管/未托管分类、保护单完整性、风控水位 |
| `src/api/control.ts` | Pause/Resume/Reconcile/Kill、`AsyncMutex`、撤入场挂单、Kill 顺序 |
| `src/api/server.ts` | 127.0.0.1 控制面、Bearer、202 异步受理、幂等键、CSRF/Origin 由 BFF 负责 |
| `src/index.ts` | 扫描链路插桩、`trace_id`、`decision_audit`、运行态持久化、API 启动/关闭、启动前闸门 |
| `src/risk/guard.ts` | `MANUAL_PAUSED` / `KILL_SWITCH_ACTIVE`、人工暂停独立于行情健康 |
| `src/execution/engine.ts` | `guardBeforeSubmit`：提交前最后一道人工暂停/Kill 闸门 |
| `src/brokers/types.ts`、`binance-futures.ts` | `PositionSnapshot.liquidationPrice` |
| `src/training/counterfactual.ts` | 反事实结果写入 `decision_audit` |
| `scripts/control.ts` | CLI：pause / resume / unlock / status；unlock 回到 PAUSED |
| `scripts/kill-switch.ts` | `--flatten` 前先撤未成交入场单 |
| `scripts/preflight-check.ts` | `--record` 写入 `preflight_reports` |

### local-workbench

| 文件 | 作用 |
| --- | --- |
| `engine-proxy.mjs` | BFF 代理：token 注入、控制 nonce、POST 白名单、JSON/幂等头、离线 SQLite 只读快照 |
| `server.mjs` | 接入 `/api/engine/*`；保留原 `/api/engine/status` 只读视图 |
| `build.mjs` | 打包时复制 `engine-proxy.mjs` 并纳入 buildId |
| `engine-proxy.test.mjs` | 代理、nonce、POST 防护、离线快照测试 |

### chan-market

| 文件 | 作用 |
| --- | --- |
| `lib/live-engine-types.ts` | 控制面 DTO 前端镜像 |
| `lib/live-engine-client.ts` | 轮询、nonce、控制提交、403 自动刷新 nonce |
| `hooks/use-live-engine.ts` | 2.5 秒轮询、后台暂停、离线/过期状态、控制轮询 |
| `components/live-safety-bar.tsx` | 全局安全顶栏：模式、四灯、权益、孤儿仓、保护不完整、Pause/Kill |
| `components/live-observation-panel.tsx` | 实盘观测台：托管/未托管仓、保护单、风控、对账、决策、账本、反事实、配置/预检、保命操作 |
| `components/decision-detail-drawer.tsx` | 决策详情：输入快照、推理、原始输出、门禁/算仓/执行、意图/订单、事件时间线 |
| `components/terminal-chart.tsx` | `liveMarkers` 决策锚点；`layers.live` 可关闭 |
| `app/live-agent.css` | 顶栏/观测台/抽屉/表格/风险条样式；顶栏高度固定，避免遮挡 |
| `app/page.tsx` | 挂载安全顶栏、观测台、决策抽屉、图表锚点 |

---

## 三、控制面接口

```text
GET  /api/v1/health
GET  /api/v1/snapshot
GET  /api/v1/decisions?limit=&before=&symbol=&action=&status=
GET  /api/v1/decisions/:id
GET  /api/v1/ledger/summary?fromMs=&toMs=
GET  /api/v1/reconcile/reports?limit=
GET  /api/v1/config
GET  /api/v1/preflight/latest
GET  /api/v1/control/:id

POST /api/v1/control/pause
POST /api/v1/control/reconcile
POST /api/v1/control/kill
```

- 仅监听 `127.0.0.1:43128`（可被 `TRADE_ENGINE_API_PORT` 覆盖）。
- Bearer token 默认写在 `data/api-token`（0600）；BFF 注入，浏览器不接触。
- Reconcile/Kill 返回 `202 + controlAuditId`，前端轮询 `/control/:id` 或 `/snapshot`。
- 前端 POST 需 BFF 的 `X-Control-Token` 会话 nonce、JSON Content-Type、`X-Idempotency-Key`。
- 不输出 CORS 头，不响应跨域 OPTIONS。

---

## 四、运行方式

### 本机

```powershell
npm run preflight:record --prefix work/trade-engine
npm start --prefix work/trade-engine
```

另开终端：

```powershell
npm run build --prefix work/chan-market
node outputs/shared/server.mjs --port 43130 --keep-alive --engine-db work/trade-engine/data/trade-engine.sqlite
```

浏览器打开 `http://127.0.0.1:43130`。

### VPS

```bash
ssh -L 43128:127.0.0.1:43128 -N user@vps
```

本地 BFF 默认连接 `127.0.0.1:43128`；不把控制面暴露公网。

### 恢复与解锁

前端只提供 Pause / Reconcile / Kill，不提供 Resume/Unlock。SSH 执行：

```bash
node --experimental-strip-types scripts/control.ts pause --reason "MANUAL"
node --experimental-strip-types scripts/control.ts resume
node --experimental-strip-types scripts/control.ts unlock --confirm UNLOCK --reason "复核完成"
```

`unlock` 会先检查 `reconcile_status=CLEAN`，解锁后目标状态是 `PAUSED`，还需再执行 `resume` 才恢复开仓。

---

## 五、验证结果

| 检查 | 结果 |
| --- | --- |
| `npm run typecheck --prefix work/trade-engine` | 通过 |
| `npm run typecheck --prefix work/chan-market` | 通过 |
| `npm run test:unit --prefix work/trade-engine` | 155/155 通过（含 API、审计、竞态、迁移、风控用例） |
| `npm test --prefix work/trade-engine` | 161/161 通过（含 C1–C4 混沌：强杀重启、WS 断流、429/502/超时、部分成交） |
| `npm test --prefix work/chan-market` | 534/534 通过 |
| `node --test work/local-workbench/engine-proxy.test.mjs` | 2/2 通过 |
| `npm run build --prefix work/chan-market` | 通过，官方署名 2/2 |
| 浏览器 | 离线状态、顶栏、观测台、账本/反事实/配置页、Pause 确认均实测；用本地假引擎验证 PAPER、托管仓、保护完整、1/1 持仓与 202 控制 |

---

## 六、已知边界

- 前端没有 Resume/Unlock；这是刻意的安全边界。
- M1/M2 使用 2.5 秒轮询，不做 SSE；后续有实时性痛点再上。
- 前端不编辑 `config/ai-live.json`；配置只读展示，修改需改文件并重启。
- 前端不执行 Preflight；只能展示 `npm run preflight:record` 写入的最近一次结果。
- `terminal-chart` 决策锚点只在当前选中标的与 1h 周期显示。
- 实盘 LIVE 路径未在本轮执行；需要项目所有者按原流程跑 `preflight` 后启动。
- 原有 `scripts/kill-switch.ts` 的 lock-only 模式不访问交易所；需要同时撤入场单时请使用 `--flatten`，或使用 API Kill。

---

## 七、后续建议

1. 在 VPS 上跑一次 `npm run preflight:record --prefix work/trade-engine`，确认 FAIL=0。
2. 用 SSH 隧道打开观测台，先 PAPER 观察 1–2 天，再考虑 LIVE。
3. 若需要前端恢复/解锁，按计划中的三条硬约束单独评审，不要直接开放。
4. 若 2.5 秒轮询不够，再引入 SSE，并严格处理 `req.on('close')` 与上游 abort。