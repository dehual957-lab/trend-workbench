# 趋势判断工作台

本机运行的加密/股票看盘工具：前端页面 + 只读行情服务跑在 `127.0.0.1`，K 线、缠论中枢、方向判断、多空之战都在浏览器里渲染；另有独立的微资金实盘引擎子项目。

## 目录

| 路径 | 内容 |
| --- | --- |
| `work/chan-market/` | 主工作台：React 19 + Tailwind 4 前端、缠论分析、行情适配、测试。品牌署名规则见 `work/chan-market/AGENTS.md` |
| `work/local-workbench/` | 双平台打包与校验脚本（Windows/macOS ZIP，内置 Node 运行时） |
| `work/trade-engine/` | 微资金 AI 实盘 MVP：DeepSeek 决策 → 风控 → Binance 合约。独立于主工作台部署 |
| `work/freqtrade-lab/` | Freqtrade 策略回测与 Dry-Run 实验室：支持 Binance USD-M 48 币与 Hyperliquid 永续历史回测、实时模拟盘、6 门禁晋级验证及资金容量分析 |
| `scripts/` | 生成 `gemini_review/` 审查包；`install-git-hooks.mjs` 装单仓库钩子，`install-global-git-hooks.mjs` 装全局钩子 |
| `md/` | 全部项目文档：架构指南、实施验收契约、部署说明；本项目产生的 Markdown 一律放这里 |
| `dist/`、`outputs/`、`.build/` | 构建产物与缓存，不手工修改，不入库 |

## 常用命令

主工作台（在仓库根目录）：

```sh
npm ci --prefix work/chan-market
npm test --prefix work/chan-market        # node:test + --experimental-strip-types
npm run typecheck --prefix work/chan-market
npm run build --prefix work/chan-market   # 打包由 work/local-workbench/build.mjs 执行
```

打包 Windows ZIP 的完整步骤见 `work/local-workbench/BUILD.md`（需要 Python 3.11+）。

实盘引擎：

```sh
npm test --prefix work/trade-engine          # 全量测试
npm run test:unit --prefix work/trade-engine # 单元测试
npm run typecheck --prefix work/trade-engine
npm run preflight --prefix work/trade-engine # 启动前自检
```

## 约定

- Node.js `>= 24.14.1`，TypeScript 直接用 `node --experimental-strip-types` 运行，不引入 ts-node/tsx。
- 界面文案以中文为主，保留英文切换；改动 UI 时两边都要同步。
- 顶栏「趋势判断工作台 / Trend Workbench」名称与开发者链接由 `lib/workbench-brand.ts` 维护，发布前跑官方署名检查，未经项目所有者要求不得改动。
- 本项目产生的所有 Markdown 文档（方案、契约、说明、报告等）统一写到仓库根目录 `md/` 下，用中文文件名，不要散落在子项目或临时目录；代码自带的 `CLAUDE.md`、`AGENTS.md`、`README`、`BUILD.md` 等既有文件保持原位。
- 提交前至少跑对应子项目的 `typecheck` 和 `test`。
- 已安装全局 git 钩子（`node scripts/install-global-git-hooks.mjs`）：所有仓库提交后自动在仓库根目录 `gemini_review/` 生成带目录索引的纯文本审查包，默认排除依赖、构建产物、日志、证据包、锁文件、二进制、密钥（含 `.env`）和测试文件。仓库原有钩子会先被转发执行；产物只写入 `.git/info/exclude`，不改各仓库 `.gitignore`。临时关闭用 `GEMINI_REVIEW_DISABLE=1` 或仓库根目录放 `.gemini-review-off`；卸载用 `node scripts/install-global-git-hooks.mjs --uninstall`。
- 主工作台只读行情，不下单；涉及交易的代码只在 `work/trade-engine/`。

## 安全红线

- `work/trade-engine/.env` 存有交易所与模型密钥，已被 `.claude/settings.json` 禁止读取；不要 `cat`、不要复制到别处、不要提交。
- 实盘模式由 `config/ai-live.json` 的 `mode` 与 `CONFIRM_LIVE_TRADING=I_UNDERSTAND_THE_RISK` 双重确认，默认 `PAPER`；不要为了让流程跑通而放宽这项检查。
- 风控常量（200U 本金、1× 杠杆、最大持仓数）硬编码在配置层，AI 决策无权覆盖。