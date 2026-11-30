/**
 * Phase 0 生命周期变体复跑：把实盘 PLAN_FIRST 的冻结计划、锚点去重、止损冷却、
 * TP1 出场与净 RR 过滤，放回两年全成本网格里验证。
 *
 *   node --experimental-strip-types scripts/phase0-lifecycle.ts \
 *     [--cache ../../outputs/phase0-cache] [--reports ../trade-engine/reports] \
 *     [--symbols BTCUSDT,ETHUSDT,SOLUSDT] [--intervals 1h,4h] \
 *     [--frictions 5,10,15,20] [--window 800] [--limit-bars 0]
 *
 * 注意：buildObservations 是二次复杂度，全量两年 1h 回放耗时较长；
 * 先用 --limit-bars 2000 做冒烟，再跑全量。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { runPhase0Variants, type Phase0Options, type Phase0Result } from '../lib/forecast-phase0.ts';
import type { MarketData } from '../lib/market-types';

interface Args {
  cache: string;
  reports: string;
  symbols: string[];
  intervals: string[];
  frictions: number[];
  window: number;
  limitBars: number;
}

function parseArgs(argv: string[]): Args {
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg.startsWith('--')) flags.set(arg.slice(2), argv[++index] ?? '');
  }
  const list = (value: string | undefined, fallback: string[]) =>
    value ? value.split(',').map((item) => item.trim()).filter(Boolean) : fallback;
  return {
    cache: flags.get('cache') ?? '../../outputs/phase0-cache',
    reports: flags.get('reports') ?? '../trade-engine/reports',
    symbols: list(flags.get('symbols'), ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']),
    intervals: list(flags.get('intervals'), ['1h', '4h']),
    frictions: list(flags.get('frictions'), ['5', '10', '15', '20']).map(Number),
    window: Number(flags.get('window') ?? '800'),
    limitBars: Number(flags.get('limit-bars') ?? '0'),
  };
}

type VariantName = 'base-tp2' | 'lifecycle-tp2' | 'lifecycle-tp1' | 'lifecycle-tp1-netrr';

interface Row {
  symbol: string;
  interval: string;
  scenario: 'spot' | 'contract';
  variant: VariantName;
  frictionBps: number;
  fundingBps8h: number;
  entryMode: 'market' | 'limit_mid';
  isCompleted: number;
  isMean: number | null;
  oosCompleted: number;
  oosMean: number | null;
  oosSharpe: number | null;
  oosDrawdown: number | null;
  profitFactor: number | null;
  passes: boolean;
}

function variantOptions(
  base: Phase0Options,
  variant: VariantName,
  friction: number,
  entryMode: 'market' | 'limit_mid',
  fundingBps8h = 0,
): Phase0Options {
  const common = { ...base, feeBps: friction, entryMode, fundingBps8h };
  if (variant === 'base-tp2') return { ...common, exitTarget: 'tp2' };
  if (variant === 'lifecycle-tp2') {
    return { ...common, exitTarget: 'tp2', anchorDedup: true, stopCooldownBars: 4, requireStructuralAnchor: true };
  }
  if (variant === 'lifecycle-tp1') {
    return { ...common, exitTarget: 'tp1', anchorDedup: true, stopCooldownBars: 4, requireStructuralAnchor: true };
  }
  return {
    ...common,
    exitTarget: 'tp1',
    anchorDedup: true,
    stopCooldownBars: 4,
    minNetRr: 1.2,
    requireStructuralAnchor: true,
  };
}

const VARIANTS: VariantName[] = ['base-tp2', 'lifecycle-tp2', 'lifecycle-tp1', 'lifecycle-tp1-netrr'];

function pct(value: number | null): string {
  return value === null || !Number.isFinite(value) ? '—' : `${value.toFixed(3)}%`;
}

function num(value: number | null, digits = 2): string {
  return value === null || !Number.isFinite(value) ? '—' : value.toFixed(digits);
}

export async function runPhase0Lifecycle(argv: string[]) {
  const args = parseArgs(argv);
  const cacheDir = resolve(args.cache);
  const reportsDir = resolve(args.reports);
  await mkdir(reportsDir, { recursive: true });
  const rows: Row[] = [];
  const startedAt = new Date().toISOString();
  const manifest = JSON.parse(await readFile(join(cacheDir, 'manifest.json'), 'utf8'));
  const fundingBySymbol = new Map<string, { meanBps: number }>(
    (manifest.funding ?? []).map((item: { symbol: string; meanBps: number }) => [item.symbol, { meanBps: item.meanBps }]),
  );

  for (const symbol of args.symbols) {
    for (const interval of args.intervals) {
      const file = join(cacheDir, `${symbol}-${interval}.json`);
      const raw = JSON.parse(await readFile(file, 'utf8'));
      const primary: MarketData = raw.primary;
      if (args.limitBars > 0 && primary.candles.length > args.limitBars) {
        primary.candles = primary.candles.slice(-args.limitBars);
      }
      const base: Phase0Options = {
        feeBps: 0,
        slippageBps: 0,
        fundingBps8h: 0,
        entryMode: 'market',
        pessimisticIntrabar: true,
        oosRatio: 0.3,
        chaseLimit: true,
        limitTtlBars: 2,
        warmupFraction: 0.4,
        minimumCompleted: 30,
        analysisWindow: args.window,
      };
      const variants: Phase0Options[] = [];
      const scenarios: Array<{ scenario: 'spot' | 'contract'; fee: number; funding: number }> = args.frictions.map((fee) => ({
        scenario: 'spot',
        fee,
        funding: 0,
      }));
      const funding = fundingBySymbol.get(symbol);
      if (funding) scenarios.push({ scenario: 'contract', fee: 8, funding: funding.meanBps });
      for (const scenario of scenarios) {
        for (const entryMode of ['market', 'limit_mid'] as const) {
          for (const variant of VARIANTS) {
            variants.push(variantOptions(base, variant, scenario.fee, entryMode, scenario.funding));
          }
        }
      }
      const results = runPhase0Variants(primary, base, variants);
      let cursor = 0;
      for (const scenario of scenarios) {
        for (const entryMode of ['market', 'limit_mid'] as const) {
          for (const variant of VARIANTS) {
            const result: Phase0Result = results[cursor++];
            rows.push({
              symbol,
              interval,
              scenario: scenario.scenario,
              variant,
              frictionBps: scenario.fee,
              fundingBps8h: scenario.funding,
              entryMode,
              isCompleted: result.inSample.stats.completed,
              isMean: result.inSample.stats.meanNetReturnPct,
              oosCompleted: result.outOfSample.stats.completed,
              oosMean: result.outOfSample.stats.meanNetReturnPct,
              oosSharpe: result.outOfSample.stats.sharpeAnnualized,
              oosDrawdown: result.outOfSample.stats.maxDrawdownPct,
              profitFactor: result.outOfSample.stats.profitFactor,
              passes: result.gate.passes,
            });
          }
        }
      }
      console.log(`[phase0-lifecycle] ${symbol} ${interval} bars=${primary.candles.length} variants=${variants.length}`);
    }
  }

  const passes = rows.filter((row) => row.passes);
  const byVariant = VARIANTS.map((variant) => {
    const subset = rows.filter((row) => row.variant === variant);
    const best = subset.reduce<Row | null>(
      (current, row) => (current === null || (row.oosMean ?? -Infinity) > (current.oosMean ?? -Infinity) ? row : current),
      null,
    );
    return { variant, runs: subset.length, passes: subset.filter((row) => row.passes).length, best };
  });

  const lines: string[] = [];
  lines.push('# Phase 0 · 生命周期变体复跑');
  lines.push('');
  lines.push(`生成时间：${startedAt}　|　分析窗口：${args.window} 根　|　OOS：30%`);
  lines.push('');
  lines.push('## 口径');
  lines.push('');
  lines.push('- `base-tp2`：现有基线，出场 TP2，无锚点去重/冷却。');
  lines.push('- `lifecycle-tp2`：冻结计划 + 锚点去重 + 止损后 4 根冷却，出场 TP2。');
  lines.push('- `lifecycle-tp1`：同上，出场 TP1（对应实盘 `TP1_FULL`）。');
  lines.push('- `lifecycle-tp1-netrr`：再叠加净 RR ≥ 1.2 过滤。');
  lines.push('- 摩擦为单边 bps；入场模型 market / limit_mid 分列；不做合约资金费（本轮只验证生命周期与出场口径）。');
  lines.push('');
  lines.push('## 结果');
  lines.push('');
  lines.push('| 标的 | 周期 | 场景 | 变体 | 摩擦 | 入场 | IS 笔数 | IS 净期望 | OOS 笔数 | OOS 净期望 | OOS 夏普 | OOS 回撤 | PF | 门禁 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const row of rows) {
    lines.push(
      `| ${row.symbol} | ${row.interval} | ${row.scenario} | ${row.variant} | ` +
        `${row.frictionBps} bps${row.scenario === 'contract' ? ` + ${num(row.fundingBps8h, 3)} funding` : ''} | ${row.entryMode} | ` +
        `${row.isCompleted} | ${pct(row.isMean)} | ${row.oosCompleted} | ${pct(row.oosMean)} | ` +
        `${num(row.oosSharpe)} | ${pct(row.oosDrawdown)} | ${num(row.profitFactor)} | ${row.passes ? '✅ 通过' : '未过'} |`,
    );
  }
  lines.push('');
  lines.push('## Go / No-Go');
  lines.push('');
  lines.push(`- 通过门禁的组合数：**${passes.length}**`);
  for (const item of byVariant) {
    const best = item.best;
    lines.push(
      `- ${item.variant}：${item.runs} 组，通过 ${item.passes} 组；` +
        (best
          ? `最高 OOS 净期望 ${pct(best.oosMean)}（${best.symbol} ${best.interval} ${best.frictionBps}bps ${best.entryMode}）`
          : '无结果'),
    );
  }
  lines.push('');
  lines.push('> 门禁：OOS 笔数 ≥ 200（4h ≥ 80）、OOS 净期望 > 0、OOS 夏普 ≥ 1.2、最大回撤 ≤ 15%。');
  lines.push('');

  const mdPath = join(reportsDir, 'phase0-lifecycle.md');
  const jsonPath = join(reportsDir, 'phase0-lifecycle.json');
  await writeFile(mdPath, lines.join('\n'), 'utf8');
  await writeFile(jsonPath, JSON.stringify({ generatedAt: startedAt, rows, byVariant }, null, 2), 'utf8');
  console.log(`[phase0-lifecycle] 报告: ${mdPath}`);
  console.log(`[phase0-lifecycle] 通过门禁: ${passes.length}/${rows.length}`);
}

const isDirect = process.argv[1] !== undefined && /phase0-lifecycle\.ts$/.test(process.argv[1]);
if (isDirect) await runPhase0Lifecycle(process.argv.slice(2));