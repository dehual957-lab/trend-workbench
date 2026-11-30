/**
 * preflight-check.ts 的自证脚本：对着本地仿真交易所跑 4 个场景，
 * 证明它**真的能检测**契约要求的四类问题（而不是永远打印 PASS）。
 *
 *   node --experimental-strip-types --no-warnings scripts/preflight-selftest.ts
 *
 * 场景：
 *   A 干净环境            → 不应出现任何 [FAIL]
 *   B 时钟偏移 +8s        → 必须 FAIL「时钟偏差」
 *   C 杠杆 5× 且全仓      → 必须 WARN「杠杆/保证金」
 *   D API 允许提现        → 必须 FAIL「API 提现权限」
 *
 * 实现要点：必须用**异步 spawn**。用 spawnSync 会把本进程的事件循环堵死，
 * 而同进程里的仿真交易所就没法响应子进程的请求，结果每个场景都会超时误判。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { DEFAULT_SYMBOLS, MockBinanceServer, type MockSymbolConfig } from '../tests/support/mock-binance-server.ts';

const ENGINE_ROOT = path.resolve(import.meta.dirname, '..');
const OUT_DIR = path.join(ENGINE_ROOT, 'docs', 'gates');

// config/ai-live.json 已启用 BTCUSDT；仿真交易所必须同步返回它的合约规则，
// 否则 A-clean 场景会因为 exchangeInfo 缺标的而误报 FAIL。
const PREFLIGHT_SYMBOLS: MockSymbolConfig[] = [
  ...DEFAULT_SYMBOLS,
  {
    symbol: 'BTCUSDT',
    tickSize: 0.1,
    stepSize: 0.001,
    minQty: 0.001,
    minNotional: 100,
    pricePrecision: 1,
    quantityPrecision: 3,
    basePrice: 96000,
  },
];

interface Scenario {
  name: string;
  expectation: string;
  verify: (output: string) => boolean;
  setup: (mock: MockBinanceServer) => void;
  env?: Record<string, string>;
}

const scenarios: Scenario[] = [
  {
    name: 'A-clean',
    expectation: '不出现 [FAIL]',
    verify: (output) => !output.includes('[FAIL]'),
    setup: () => {},
  },
  {
    name: 'B-clock-skew',
    expectation: '出现 [FAIL] 时钟偏差',
    verify: (output) => output.includes('[FAIL] 时钟偏差'),
    setup: (mock) => mock.configure({ timeOffsetMs: 8000 }),
  },
  {
    name: 'C-leverage-5x',
    expectation: '出现 [WARN] 杠杆/保证金',
    verify: (output) => output.includes('[WARN] 杠杆/保证金'),
    setup: (mock) => {
      const internals = mock as unknown as {
        state: { leverage: Record<string, number>; marginType: Record<string, string> };
      };
      internals.state.leverage.ETHUSDT = 5;
      internals.state.leverage.SOLUSDT = 5;
      internals.state.marginType.ETHUSDT = 'CROSSED';
      internals.state.marginType.SOLUSDT = 'CROSSED';
    },
  },
  {
    name: 'D-withdrawal-allowed',
    expectation: '出现 [FAIL] API 提现权限',
    verify: (output) => output.includes('[FAIL] API 提现权限'),
    setup: (mock) => mock.configure({ apiRestrictions: { enableWithdrawals: true, enableFutures: true } }),
  },
  {
    name: 'E-live-test-hook',
    expectation: 'LIVE + TRADE_ENGINE_RECONCILE_MS → 出现 [FAIL] 测试钩子',
    verify: (output) => output.includes('[FAIL] 测试钩子'),
    setup: () => {},
    env: {
      TRADE_ENGINE_MODE: 'LIVE',
      CONFIRM_LIVE_TRADING: 'I_UNDERSTAND_THE_RISK',
      TRADE_ENGINE_RECONCILE_MS: '500',
      BINANCE_HTTP_TIMEOUT_MS: '',
    },
  },
  {
    name: 'F-live-leverage-5x',
    expectation: 'LIVE + 5× 全仓 → 出现 [FAIL] 杠杆/保证金',
    verify: (output) => output.includes('[FAIL] 杠杆/保证金'),
    setup: (mock) => {
      const internals = mock as unknown as {
        state: { leverage: Record<string, number>; marginType: Record<string, string> };
      };
      internals.state.leverage.ETHUSDT = 5;
      internals.state.leverage.SOLUSDT = 5;
      internals.state.marginType.ETHUSDT = 'CROSSED';
      internals.state.marginType.SOLUSDT = 'CROSSED';
    },
    env: {
      TRADE_ENGINE_MODE: 'LIVE',
      CONFIRM_LIVE_TRADING: 'I_UNDERSTAND_THE_RISK',
      BINANCE_HTTP_TIMEOUT_MS: '',
    },
  },
];

interface RunResult {
  status: number | null;
  output: string;
  timedOut: boolean;
}

function runPreflight(env: Record<string, string>, timeoutMs = 60_000): Promise<RunResult> {
  return new Promise<RunResult>((resolve) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'scripts/preflight-check.ts'], {
      cwd: ENGINE_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ status: null, output, timedOut: true });
    }, timeoutMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ status: code, output, timedOut: false });
    });
  });
}

const summary: Array<{ scenario: string; expectation: string; exitCode: number | null; passed: boolean }> = [];

for (const scenario of scenarios) {
  const mock = new MockBinanceServer({ secret: 'test-secret', symbols: PREFLIGHT_SYMBOLS });
  const port = await mock.start();
  scenario.setup(mock);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `tw-preflight-${scenario.name}-`));
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    NODE_USE_ENV_PROXY: '',
    TRADE_ENGINE_MODE: 'PAPER',
    CONFIRM_LIVE_TRADING: '',
    BINANCE_API_KEY: 'test-key',
    BINANCE_API_SECRET: 'test-secret',
    BINANCE_FUTURES_BASE_URL: `http://127.0.0.1:${port}`,
    BINANCE_HTTP_TIMEOUT_MS: '4000',
    DEEPSEEK_API_KEY: 'test-ai-key',
    DEEPSEEK_BASE_URL: `http://127.0.0.1:${port}/v1`,
    DEEPSEEK_MODEL: 'mock-deepseek',
    DEEPSEEK_TIMEOUT_MS: '4000',
    TRADE_ENGINE_DB_PATH: path.join(workDir, 'preflight.sqlite'),
    TRADE_ENGINE_LOG_DIR: path.join(workDir, 'logs'),
  };
  // 传空串表示「把这个钩子从环境里删掉」，避免它干扰其它场景的断言
  for (const [key, value] of Object.entries(scenario.env ?? {})) {
    if (value === '') delete env[key];
    else env[key] = value;
  }
  const result = await runPreflight(env);
  const passed = !result.timedOut && scenario.verify(result.output);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(OUT_DIR, `preflight-selftest-${scenario.name}.log`),
    `# scenario=${scenario.name}\n# expectation=${scenario.expectation}\n# exitCode=${result.status} timedOut=${result.timedOut}\n\n${result.output}`,
    'utf8',
  );
  summary.push({ scenario: scenario.name, expectation: scenario.expectation, exitCode: result.status, passed });
  console.log(`[${passed ? 'OK' : 'NG'}] ${scenario.name} exit=${result.status} 期望=${scenario.expectation}`);
  await mock.stop();
}

const allPassed = summary.every((item) => item.passed);
fs.writeFileSync(
  path.join(OUT_DIR, 'preflight-selftest-summary.json'),
  JSON.stringify({ generatedAt: new Date().toISOString(), allPassed, summary }, null, 2),
  'utf8',
);
console.log(allPassed ? '[preflight-selftest] 全部场景按预期检出 ✅' : '[preflight-selftest] 有场景未被检出 ❌');
process.exitCode = allPassed ? 0 : 1;
