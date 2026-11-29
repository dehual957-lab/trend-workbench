/**
 * 守护进程子进程夹具（混沌测试专用）。
 *
 * 契约要求验证的是「真实进程被强杀」的行为，所以测试必须 spawn 真的 node 进程，
 * 而不是在测试进程内调用 startEngine()——后者 SIGKILL 不会留下半截数据库写入。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';

export interface DaemonHandle {
  child: ChildProcessWithoutNullStreams;
  logs: string[];
  waitForLog: (pattern: RegExp, timeoutMs?: number) => Promise<boolean>;
  waitForExit: (timeoutMs?: number) => Promise<number | null>;
  stop: (signal?: NodeJS.Signals) => Promise<void>;
}

export interface SpawnDaemonOptions {
  engineRoot: string;
  env: Record<string, string>;
  label?: string;
}

export function spawnDaemon(options: SpawnDaemonOptions): DaemonHandle {
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', path.join('src', 'index.ts')], {
    cwd: options.engineRoot,
    env: { ...process.env, ...options.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  }) as unknown as ChildProcessWithoutNullStreams;

  const logs: string[] = [];
  // 必须按行缓冲：stdout 的分块可能把一行切成两半，
  // 直接把每块当一行会让 /NAKED_POSITION_RECOVERED/ 这类断言偶发失败。
  const makeCollector = () => {
    let buffer = '';
    return (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const parts = buffer.split(/\r?\n/);
      buffer = parts.pop() ?? '';
      for (const line of parts) {
        if (line.trim().length > 0) logs.push(line);
      }
    };
  };
  child.stdout.on('data', makeCollector());
  child.stderr.on('data', makeCollector());

  const waitForLog = (pattern: RegExp, timeoutMs = 20_000): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      if (logs.some((line) => pattern.test(line))) return resolve(true);
      const startedAt = Date.now();
      const timer = setInterval(() => {
        if (logs.some((line) => pattern.test(line))) {
          clearInterval(timer);
          resolve(true);
        } else if (Date.now() - startedAt > timeoutMs) {
          clearInterval(timer);
          resolve(false);
        }
      }, 25);
      if (typeof timer === 'object' && timer && 'unref' in timer) (timer as unknown as { unref: () => void }).unref();
    });

  const waitForExit = (timeoutMs = 20_000): Promise<number | null> =>
    new Promise<number | null>((resolve) => {
      if (child.exitCode !== null) return resolve(child.exitCode);
      const timer = setTimeout(() => resolve(null), timeoutMs);
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

  const stop = async (signal: NodeJS.Signals = 'SIGTERM'): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill(signal);
    const code = await waitForExit(10_000);
    if (code === null) {
      child.kill('SIGKILL');
      await waitForExit(5000);
    }
  };

  return { child, logs, waitForLog, waitForExit, stop };
}

export function daemonEnv(input: {
  baseUrl: string;
  wsUrl: string;
  dbPath: string;
  logDir: string;
  configPath?: string;
  scanOnStartMs?: number;
  httpTimeoutMs?: number;
  wsStallMs?: number;
  aiBaseUrl?: string;
  extra?: Record<string, string>;
}): Record<string, string> {
  const env: Record<string, string> = {
    TRADE_ENGINE_MODE: 'PAPER',
    CONFIRM_LIVE_TRADING: '',
    BINANCE_API_KEY: 'test-key',
    BINANCE_API_SECRET: 'test-secret',
    BINANCE_FUTURES_BASE_URL: input.baseUrl,
    BINANCE_FUTURES_WS_URL: input.wsUrl,
    DEEPSEEK_API_KEY: 'test-ai-key',
    DEEPSEEK_BASE_URL: input.aiBaseUrl ?? `${input.baseUrl}/v1`,
    DEEPSEEK_MODEL: 'mock-deepseek',
    DEEPSEEK_JSON_MODE: 'on',
    TRADE_ENGINE_DB_PATH: input.dbPath,
    TRADE_ENGINE_LOG_DIR: input.logDir,
    NOTIFY_FEISHU_WEBHOOK: '',
    NOTIFY_TELEGRAM_BOT_TOKEN: '',
    NOTIFY_TELEGRAM_CHAT_ID: '',
    ...input.extra,
  };
  if (input.configPath) env.TRADE_ENGINE_CONFIG = input.configPath;
  if (input.scanOnStartMs !== undefined) env.TRADE_ENGINE_SCAN_ON_START_MS = String(input.scanOnStartMs);
  if (input.httpTimeoutMs !== undefined) env.BINANCE_HTTP_TIMEOUT_MS = String(input.httpTimeoutMs);
  if (input.wsStallMs !== undefined) env.TRADE_ENGINE_WS_STALL_MS = String(input.wsStallMs);
  return env;
}
