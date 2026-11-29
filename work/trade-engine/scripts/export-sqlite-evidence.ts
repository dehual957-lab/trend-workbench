/**
 * 把 5 张核心表整表导出成一份 JSON（给验收方直接看，不用开 SQLite 客户端）。
 *
 *   node --experimental-strip-types scripts/export-sqlite-evidence.ts [--out <path>]
 *
 * 与 export-training-dataset.ts 的区别：
 *   - 训练数据集面向模型训练（一行一个样本，含完整快照）；
 *   - 本脚本面向人工验收（按表分组、保留所有列，含 engine_health / risk_daily_state）。
 */
import fs from 'node:fs';
import path from 'node:path';

import { loadConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';
import { CORE_TABLES, migrate } from '../src/db/migrations.ts';

const argv = process.argv.slice(2);
let outPath: string | null = null;
for (let index = 0; index < argv.length; index += 1) {
  if (argv[index] === '--out') outPath = argv[++index] ?? null;
}

const config = loadConfig();
const db = openDatabase({ filePath: config.dbPath });
migrate(db);

const payload: Record<string, unknown> = {
  exportedAt: new Date().toISOString(),
  source: config.dbPath,
  mode: config.mode,
  baseUrl: config.binance.baseUrl,
  ai: { model: config.ai.model, baseUrl: config.ai.baseUrl, promptVersion: config.ai.promptVersion, maxTokens: config.ai.maxTokens },
  tables: {},
};
const tables = payload.tables as Record<string, unknown[]>;
for (const table of CORE_TABLES) {
  tables[table] = db.all(`SELECT * FROM ${table} ORDER BY rowid ASC`);
}
// 顺带把配置常量一起落进去，方便验收方核对 200U 算式
payload.configSnapshot = {
  accountEquityUsd: config.live.accountEquityUsd,
  equitySource: config.live.equitySource,
  riskPerTradePct: config.live.riskPerTradePct,
  maxNotionalPct: config.live.maxNotionalPct,
  estimatedRoundTripCostPct: config.live.estimatedRoundTripCostPct,
  maxDailyLossPct: config.live.maxDailyLossPct,
  maxTotalDrawdownPct: config.live.maxTotalDrawdownPct,
  maxConsecutiveLosses: config.live.maxConsecutiveLosses,
  minConfidence: config.live.minConfidence,
  leverage: config.live.leverage,
  marginType: config.live.marginType,
  positionMode: config.live.positionMode,
};

const target = path.resolve(
  config.engineRoot,
  outPath ?? path.join('docs', 'stage1', `sqlite-export-${new Date().toISOString().slice(0, 10)}.json`),
);
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, JSON.stringify(payload, null, 2), 'utf8');
const counts = Object.fromEntries(CORE_TABLES.map((table) => [table, tables[table]!.length]));
console.log(`[export] ${target}`);
console.log(`[export] 行数 ${JSON.stringify(counts)}`);
db.close();
