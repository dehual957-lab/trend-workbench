import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ConfigError,
  LiveConfigFileSchema,
  WidePortfolioConfigSchema,
  loadConfig,
} from '../src/config.ts';

const ENGINE_ROOT = path.resolve(import.meta.dirname, '..');
const PORTB_CONFIG = path.join(ENGINE_ROOT, 'config', 'ai-live-wide-portb-2000.json');
const TSMOM_CONFIG = path.join(ENGINE_ROOT, 'config', 'ai-live-wide-tsmom-20s-24h.json');

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function loadWide(file: string) {
  return loadConfig({
    configPath: file,
    envPath: null,
    engineRoot: ENGINE_ROOT,
    env: {},
  });
}

test('WidePortfolioConfigSchema 默认值与权重和硬约束', () => {
  const parsed = WidePortfolioConfigSchema.parse({});
  assert.equal(parsed.topN, 120);
  assert.equal(parsed.minDailyQuoteVolUsd, 10_000_000);
  assert.equal(parsed.minAgeBars, 360);
  assert.equal(parsed.legAWeight, 0.65);
  assert.equal(parsed.legBWeight, 0.35);
  assert.equal(parsed.legAMaxPositions, 15);
  assert.equal(parsed.legBKPerSide, 5);
  assert.equal(parsed.rebalanceHoursA, 12);
  assert.equal(parsed.rebalanceHoursB, 48);
  assert.equal(parsed.stopProtocol, 'EXPLICIT_QTY');
  assert.equal(WidePortfolioConfigSchema.safeParse({ legAWeight: 0.7, legBWeight: 0.4 }).success, false);
});

test('PORT_B_2000 模板默认 PAPER 且参数完整', () => {
  const config = loadWide(PORTB_CONFIG);
  const wide = config.live.widePortfolio;
  assert.ok(wide);
  assert.equal(config.mode, 'PAPER');
  assert.equal(config.live.strategy, 'wide_portfolio_b');
  assert.equal(config.live.accountEquityUsd, 2000);
  assert.equal(config.live.maxConcurrentPositions, 24);
  assert.equal(config.live.leverage, 1);
  assert.equal(config.live.maxNotionalPct, 0.95);
  assert.equal(config.live.symbols.length, 0);
  assert.equal(wide.legAWeight, 0.65);
  assert.equal(wide.legBWeight, 0.35);
  assert.equal(wide.legAMaxPositions, 15);
  assert.equal(wide.legBKPerSide, 5);
  assert.equal(wide.legBBufferRank, 15);
  assert.equal(wide.rebalanceHoursA, 12);
  assert.equal(wide.rebalanceHoursB, 48);
  assert.equal(wide.executionDelayMinutes, 4);
  assert.equal(wide.postOnlyChaseSeconds, 15);
  assert.equal(wide.driftBandPct, 0.28);
  assert.equal(wide.catastrophicStopPct, 0.25);
  assert.equal(wide.emergencyKillDdPct, 0.22);
});

test('TSMOM_ENSEMBLE 20 槽 24h 单腿模板默认 PAPER', () => {
  const config = loadWide(TSMOM_CONFIG);
  const wide = config.live.widePortfolio;
  assert.ok(wide);
  assert.equal(config.mode, 'PAPER');
  assert.equal(config.live.strategy, 'wide_portfolio_b');
  assert.equal(config.live.maxConcurrentPositions, 20);
  assert.equal(config.live.leverage, 1);
  assert.equal(config.live.maxNotionalPct, 0.9);
  assert.equal(wide.legAWeight, 1);
  assert.equal(wide.legBWeight, 0);
  assert.equal(wide.legAMaxPositions, 20);
  assert.equal(wide.legBKPerSide, 0);
  assert.equal(wide.rebalanceHoursA, 24);
  assert.equal(wide.excludeMinNotionalAboveUsd, 20);
});

test('宽池模式硬锁 leverage=1 / maxNotional<=0.95 / 单槽权益>=45U', () => {
  const base = readJson(PORTB_CONFIG);

  const leverage2 = clone(base);
  leverage2.leverage = 2;
  assert.equal(LiveConfigFileSchema.safeParse(leverage2).success, false);

  const tooGross = clone(base);
  tooGross.maxNotionalPct = 0.96;
  assert.equal(LiveConfigFileSchema.safeParse(tooGross).success, false);

  const tooThin = clone(base);
  tooThin.accountEquityUsd = 1000;
  tooThin.maxConcurrentPositions = 24;
  assert.equal(LiveConfigFileSchema.safeParse(tooThin).success, false);
});

test('旧策略仍严格限制 <=6 槽、symbols 至少 1 个、1x 总名义<=0.90', () => {
  const legacy = readJson(path.join(ENGINE_ROOT, 'config', 'ai-live.json'));
  assert.equal(LiveConfigFileSchema.safeParse(legacy).success, true);

  const tooMany = clone(legacy);
  tooMany.maxConcurrentPositions = 7;
  assert.equal(LiveConfigFileSchema.safeParse(tooMany).success, false);

  const noSymbols = clone(legacy);
  noSymbols.symbols = [];
  assert.equal(LiveConfigFileSchema.safeParse(noSymbols).success, false);

  const tooGross = clone(legacy);
  tooGross.maxNotionalPct = 0.91;
  assert.equal(LiveConfigFileSchema.safeParse(tooGross).success, false);
});

test('宽池缺少 widePortfolio 时明确拒绝', () => {
  const base = readJson(PORTB_CONFIG);
  delete base.widePortfolio;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-wide-config-'));
  const file = path.join(dir, 'missing-wide.json');
  fs.writeFileSync(file, JSON.stringify(base), 'utf8');
  assert.throws(
    () =>
      loadConfig({
        configPath: file,
        envPath: null,
        engineRoot: ENGINE_ROOT,
        env: {},
      }),
    (error: unknown) => error instanceof ConfigError && error.code === 'INVALID_CONFIG_SHAPE',
  );
  assert.equal(LiveConfigFileSchema.safeParse(base).success, false);
});
