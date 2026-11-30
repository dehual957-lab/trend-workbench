import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ConfigError,
  LIVE_CONFIRMATION,
  PRODUCTION_HOST,
  TESTNET_HOST,
  enabledSymbols,
  loadConfig,
} from '../src/config.ts';

const BASE_CONFIG = path.resolve(import.meta.dirname, '..', 'config', 'ai-live.json');

function readBase(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(BASE_CONFIG, 'utf8')) as Record<string, unknown>;
}

function tempConfig(patch: (draft: Record<string, unknown>) => void): string {
  const draft = readBase();
  patch(draft);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-cfg-'));
  const file = path.join(dir, 'ai-live.json');
  fs.writeFileSync(file, JSON.stringify(draft, null, 2), 'utf8');
  return file;
}

function load(patch: (draft: Record<string, unknown>) => void, env: Record<string, string | undefined> = {}) {
  return loadConfig({
    configPath: tempConfig(patch),
    envPath: null,
    engineRoot: path.resolve(import.meta.dirname, '..'),
    env,
  });
}

function expectCode(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ConfigError, `期望 ConfigError，实际 ${String(error)}`);
    assert.equal(error.code, code, `期望 ${code}，实际 ${error.code}: ${error.message}`);
    return;
  }
  assert.fail(`期望抛出 ${code}，但没有抛错`);
}

test('默认配置可加载：PAPER + 200U + BTC/ETH/SOL 全部启用', () => {
  const config = load(() => {});
  assert.equal(config.mode, 'PAPER');
  assert.equal(config.live.decisionPolicy, 'PLAN_FIRST');
  assert.equal(config.live.accountEquityUsd, 200);
  assert.equal(config.live.riskPerTradePct, 0.015);
  assert.equal(config.live.maxNotionalPct, 0.85);
  assert.equal(config.live.estimatedRoundTripCostPct, 0.0016);
  assert.equal(config.live.maxDailyLossPct, 0.05);
  assert.equal(config.live.maxTotalDrawdownPct, 0.2);
  assert.equal(config.live.maxConsecutiveLosses, 3);
  assert.equal(config.live.leverage, 1);
  assert.equal(config.live.marginType, 'ISOLATED');
  assert.equal(config.live.positionMode, 'ONE_WAY');
  assert.equal(config.live.reconcileIntervalMs, 60000);
  assert.equal(config.live.entryDelayMs, 5000);
  assert.equal(config.live.entryMode, 'market');
  assert.equal(config.live.staleGuard.closeDelayToleranceMs, 10000);
  assert.equal(config.live.ai.timeoutMs, 90000);
  assert.equal(config.live.ai.promptVersion, 'tw-ai-prompt-v1.2.1');
  assert.equal(config.binance.baseUrl, `https://${TESTNET_HOST}`);
  assert.deepEqual(enabledSymbols(config.live).map((s) => s.symbol), ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
  assert.match(config.ai.promptVersion, /^tw-ai-prompt-v\d/);
});

test('planLifecycle 默认关闭，TTL/冷却/顾问模式有默认值', () => {
  const config = load((draft) => {
    delete draft.planLifecycle;
    delete draft.planTtlBars;
    delete draft.stopCooldownBars;
    delete draft.aiTriggerMode;
  });
  assert.equal(config.live.planLifecycle, false);
  assert.equal(config.live.planTtlBars, 12);
  assert.equal(config.live.stopCooldownBars, 4);
  assert.equal(config.live.aiTriggerMode, 'trigger');
});

test('LIVE 未确认 → LIVE_NOT_CONFIRMED（Stage 1 硬禁止）', () => {
  expectCode(() => load((draft) => { draft.mode = 'LIVE'; }), 'LIVE_NOT_CONFIRMED');
  expectCode(
    () => load((draft) => { draft.mode = 'LIVE'; }, { CONFIRM_LIVE_TRADING: 'yes' }),
    'LIVE_NOT_CONFIRMED',
  );
});

test('LIVE + 正确确认短语 + 生产域名 → 放行', () => {
  const config = load(
    (draft) => { draft.mode = 'LIVE'; },
    { CONFIRM_LIVE_TRADING: LIVE_CONFIRMATION, BINANCE_FUTURES_BASE_URL: `https://${PRODUCTION_HOST}` },
  );
  assert.equal(config.mode, 'LIVE');
  assert.equal(config.binance.baseUrl, `https://${PRODUCTION_HOST}`);
});

test('PAPER 指向生产域名 → MODE_BASEURL_CONFLICT', () => {
  expectCode(
    () => load(() => {}, { BINANCE_FUTURES_BASE_URL: `https://${PRODUCTION_HOST}` }),
    'MODE_BASEURL_CONFLICT',
  );
});

test('PAPER 允许本地仿真服务（混沌测试用）', () => {
  const config = load(() => {}, { BINANCE_FUTURES_BASE_URL: 'http://127.0.0.1:18080' });
  assert.equal(config.binance.baseUrl, 'http://127.0.0.1:18080');
});

test('杠杆不为 1 → LEVERAGE_NOT_ONE', () => {
  expectCode(() => load((draft) => { draft.leverage = 3; }), 'LEVERAGE_NOT_ONE');
});

test('风控常量越界 → INVALID_CONFIG_SHAPE', () => {
  expectCode(() => load((draft) => { draft.riskPerTradePct = 0; }), 'INVALID_CONFIG_SHAPE');
  expectCode(() => load((draft) => { draft.maxNotionalPct = 1.5; }), 'INVALID_CONFIG_SHAPE');
  expectCode(() => load((draft) => { draft.marginType = 'CROSSED'; }), 'INVALID_CONFIG_SHAPE');
  expectCode(() => load((draft) => { draft.entryDelayMs = -1; }), 'INVALID_CONFIG_SHAPE');
});

test('配置文件缺失 / 非法 JSON 各有明确错误码', () => {
  expectCode(
    () => loadConfig({ configPath: path.join(os.tmpdir(), 'nope-does-not-exist.json'), envPath: null }),
    'MISSING_CONFIG_FILE',
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-bad-'));
  const file = path.join(dir, 'ai-live.json');
  fs.writeFileSync(file, '{not json', 'utf8');
  expectCode(() => loadConfig({ configPath: file, envPath: null }), 'INVALID_CONFIG_JSON');
});

test('env 覆盖 AI 模型/端点/超时，并把 session header 默认打开', () => {
  const config = load(() => {}, {
    DEEPSEEK_BASE_URL: 'https://opencode.ai/zen/go/v1',
    DEEPSEEK_MODEL: 'deepseek-v4.1-flash',
    DEEPSEEK_TIMEOUT_MS: '9000',
    DEEPSEEK_JSON_MODE: 'off',
    DEEPSEEK_EXTRA_HEADERS: '{"x-trace":"abc","n":1}',
  });
  assert.equal(config.ai.baseUrl, 'https://opencode.ai/zen/go/v1');
  assert.equal(config.ai.model, 'deepseek-v4.1-flash');
  assert.equal(config.ai.timeoutMs, 9000);
  assert.equal(config.ai.jsonMode, 'off');
  assert.equal(config.ai.sessionHeader, 'x-opencode-session');
  assert.deepEqual(config.ai.extraHeaders, { 'x-trace': 'abc' }, '非字符串值被丢弃');
});

test('DEEPSEEK_SESSION_HEADER="" 可关闭会话头', () => {
  const config = load(() => {}, { DEEPSEEK_SESSION_HEADER: '' });
  assert.equal(config.ai.sessionHeader, null);
});

test('mock 交易所地址下 ws 默认仍指向测试网，可被 env 覆盖', () => {
  const config = load(() => {}, {
    BINANCE_FUTURES_BASE_URL: 'http://127.0.0.1:18080',
    BINANCE_FUTURES_WS_URL: 'ws://127.0.0.1:18081/ws',
  });
  assert.equal(config.binance.wsUrl, 'ws://127.0.0.1:18081/ws');
});

test('标的池符号格式受约束（防止把「ETH/USDT」这类写法带进下单参数）', () => {
  expectCode(
    () => load((draft) => { draft.symbols = [{ symbol: 'ETH/USDT', enabled: true }]; }),
    'INVALID_CONFIG_SHAPE',
  );
});

test('db/log 路径相对 engineRoot 解析', () => {
  const config = load(() => {}, {
    TRADE_ENGINE_DB_PATH: 'data/custom.sqlite',
    TRADE_ENGINE_LOG_DIR: 'logs/custom',
  });
  assert.ok(config.dbPath.endsWith(path.join('data', 'custom.sqlite')));
  assert.ok(config.logDir.endsWith(path.join('logs', 'custom')));
  assert.ok(path.isAbsolute(config.dbPath));
});

test('WS 活性信号：默认 stream，env 可切 wsapi 并覆盖 API 地址', () => {
  const def = load(() => {});
  assert.equal(def.binance.wsMode, 'stream');
  assert.equal(def.binance.wsApiUrl, 'wss://ws-fapi.binance.com/ws-fapi/v1');

  const custom = load(() => {}, {
    BINANCE_WS_MODE: 'wsapi',
    BINANCE_FUTURES_WS_API_URL: 'wss://example.test/ws',
  });
  assert.equal(custom.binance.wsMode, 'wsapi');
  assert.equal(custom.binance.wsApiUrl, 'wss://example.test/ws');
});

test('向后兼容默认 strategy/aiPolicy/donchianTrend 并可加载 ai-paper-trend-4h.json', () => {
  const legacy = load(() => {});
  assert.equal(legacy.live.strategy, 'chan_forecast');
  assert.equal(legacy.live.aiPolicy, 'LEGACY');
  assert.equal(legacy.live.donchianTrend.donchianN, 55);
  assert.equal(legacy.live.donchianTrend.slAtr, 2.0);
  assert.equal(legacy.live.donchianTrend.trailAtr, 3.0);
  assert.equal(legacy.live.donchianTrend.htfFilter, 'HTF_EMA');
  assert.equal(legacy.live.donchianTrend.cooldownBars, 2);
  assert.equal(legacy.live.donchianTrend.trailingStopEnabled, true);

  const paper4hPath = path.resolve(import.meta.dirname, '..', 'config', 'ai-paper-trend-4h.json');
  const paper4h = loadConfig({
    configPath: paper4hPath,
    envPath: null,
    engineRoot: path.resolve(import.meta.dirname, '..'),
    env: {},
  });
  assert.equal(paper4h.mode, 'PAPER');
  assert.equal(paper4h.live.strategy, 'donchian_trend_4h');
  assert.equal(paper4h.live.aiPolicy, 'OFF');
  assert.equal(paper4h.live.entryMode, 'market');
  assert.equal(paper4h.live.leverage, 1);
  assert.equal(paper4h.live.accountEquityUsd, 200);
  assert.equal(paper4h.live.maxConcurrentPositions, 1);
  assert.equal(paper4h.live.riskPerTradePct, 0.015);
  assert.equal(paper4h.live.maxNotionalPct, 0.85);
  assert.equal(paper4h.live.scheduler.barIntervalMs, 14_400_000);
  assert.deepEqual(
    enabledSymbols(paper4h.live).map((s) => ({ symbol: s.symbol, tf: s.timeframe, htf: s.higherTimeframe })),
    [
      { symbol: 'BTCUSDT', tf: '4h', htf: '1d' },
      { symbol: 'ETHUSDT', tf: '4h', htf: '1d' },
      { symbol: 'SOLUSDT', tf: '4h', htf: '1d' },
    ],
  );
});

test('221U 4h 趋势实盘配置 ai-live-trend-4h.json 受确认门控保护，确认后加载完整参数', () => {
  const live4hPath = path.resolve(import.meta.dirname, '..', 'config', 'ai-live-trend-4h.json');
  expectCode(
    () =>
      loadConfig({
        configPath: live4hPath,
        envPath: null,
        engineRoot: path.resolve(import.meta.dirname, '..'),
        env: {},
      }),
    'LIVE_NOT_CONFIRMED',
  );

  const live4h = loadConfig({
    configPath: live4hPath,
    envPath: null,
    engineRoot: path.resolve(import.meta.dirname, '..'),
    env: {
      CONFIRM_LIVE_TRADING: LIVE_CONFIRMATION,
      BINANCE_FUTURES_BASE_URL: `https://${PRODUCTION_HOST}`,
    },
  });
  assert.equal(live4h.mode, 'LIVE');
  assert.equal(live4h.binance.baseUrl, `https://${PRODUCTION_HOST}`);
  assert.equal(live4h.live.strategy, 'donchian_trend_4h');
  assert.equal(live4h.live.aiPolicy, 'OFF');
  assert.equal(live4h.live.decisionPolicy, 'PLAN_FIRST');
  assert.equal(live4h.live.accountEquityUsd, 221);
  assert.equal(live4h.live.equitySource, 'EXCHANGE');
  assert.equal(live4h.live.leverage, 1);
  assert.equal(live4h.live.marginType, 'ISOLATED');
  assert.equal(live4h.live.positionMode, 'ONE_WAY');
  assert.equal(live4h.live.maxConcurrentPositions, 1);
  assert.equal(live4h.live.riskPerTradePct, 0.015);
  assert.equal(live4h.live.maxNotionalPct, 0.85);
  assert.equal(live4h.live.estimatedRoundTripCostPct, 0.0016);
  assert.equal(live4h.live.maxDailyLossPct, 0.05);
  assert.equal(live4h.live.maxTotalDrawdownPct, 0.2);
  assert.equal(live4h.live.maxConsecutiveLosses, 3);
  assert.equal(live4h.live.cooldownHours, 4);
  assert.equal(live4h.live.analysisWindowBars, 400);
  assert.equal(live4h.live.scheduler.barIntervalMs, 14_400_000);
  assert.equal(live4h.live.scheduler.entryOffsetMs, 5000);
  assert.equal(live4h.live.scheduler.catchUpMaxBars, 3);
  assert.deepEqual(live4h.live.donchianTrend, {
    donchianN: 55,
    slAtr: 2.0,
    trailAtr: 3.0,
    htfFilter: 'HTF_EMA',
    cooldownBars: 2,
    trailingStopEnabled: true,
  });
  assert.deepEqual(
    enabledSymbols(live4h.live).map((s) => ({ symbol: s.symbol, tf: s.timeframe, htf: s.higherTimeframe })),
    [
      { symbol: 'BTCUSDT', tf: '4h', htf: '1d' },
      { symbol: 'ETHUSDT', tf: '4h', htf: '1d' },
      { symbol: 'SOLUSDT', tf: '4h', htf: '1d' },
    ],
  );
});
