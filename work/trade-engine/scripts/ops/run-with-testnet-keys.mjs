#!/usr/bin/env node
/**
 * 阶段 1 测试网启动器：从 VPS 旧套利项目的加密 Key 库读取 binance-testnet 交易密钥，
 * 仅注入子进程环境变量，不落盘、不打印。仅在 VPS 上使用。
 *
 * 用法：node scripts/ops/run-with-testnet-keys.mjs <command> [args...]
 */
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const vaultJs = process.env.STAGE1_VAULT_JS ?? '/opt/arbitrage/src/vault.js';
const vaultData = process.env.STAGE1_VAULT_DATA ?? '/opt/arbitrage/data';

const { Vault } = await import(pathToFileURL(vaultJs).href);
const vault = new Vault(vaultData).init();
const role = process.env.STAGE1_KEY_ROLE ?? 'trade';
const entries = vault.list();
const entry =
  entries.find((k) => k.side === 'A' && k.exchange === 'binance-testnet' && k.role === role) ??
  entries.find((k) => k.exchange === 'binance-testnet' && k.role === role) ??
  entries.find((k) => k.exchange === 'binance-testnet' && k.role === 'trade');
if (!entry) {
  console.error('[stage1] 加密库中没有 binance-testnet trade 密钥');
  process.exit(2);
}
const cred = vault.reveal(entry.id);
if (!cred?.apiKey || !cred?.secret) {
  console.error('[stage1] 读取 binance-testnet 密钥失败');
  process.exit(2);
}

const command = process.argv.slice(2);
if (command.length === 0) {
  console.error('用法: node scripts/ops/run-with-testnet-keys.mjs <command> [args...]');
  process.exit(2);
}

const env = {
  ...process.env,
  BINANCE_API_KEY: cred.apiKey,
  BINANCE_API_SECRET: cred.secret,
  BINANCE_FUTURES_BASE_URL: process.env.BINANCE_FUTURES_BASE_URL ?? 'https://testnet.binancefuture.com',
  TRADE_ENGINE_MODE: 'PAPER',
};
delete env.CONFIRM_LIVE_TRADING;

const child = spawn(command[0], command.slice(1), { stdio: 'inherit', env, cwd: process.cwd() });
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});