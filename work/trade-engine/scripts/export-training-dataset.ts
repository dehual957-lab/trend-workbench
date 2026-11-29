/**
 * 导出训练数据集（契约 §六 Stage 3 的前置工具）：JSONL，一行一个决策样本。
 *
 * 每条样本把 ai_decisions 与它的 trade_intents / broker_orders 串起来，
 * 并把「反事实标签」与「实盘标签」统一到同一套字段，方便直接喂给 LightGBM / RAG。
 */
import fs from 'node:fs';
import path from 'node:path';

import { loadConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import type { DecisionRow } from '../src/db/ledger.ts';

interface IntentRowLite {
  id: number;
  decision_id: number;
  mode: string;
  client_order_id: string;
  symbol: string;
  side: string;
  net_filled_qty: number;
  avg_entry_price: number | null;
  planned_stop: number;
  state: string;
  realized_pnl_usd: number | null;
  realized_fee_usd: number | null;
  realized_funding_usd: number | null;
}

function parseArgs(argv: string[]): { out: string | null; includeUnsettled: boolean } {
  let out: string | null = null;
  let includeUnsettled = true;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === '--out') out = argv[++index] ?? null;
    else if (token === '--settled-only') includeUnsettled = false;
  }
  return { out, includeUnsettled };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const db = openDatabase({ filePath: config.dbPath });
  migrate(db);

  const decisions = db.all<DecisionRow>('SELECT * FROM ai_decisions ORDER BY id ASC');
  const intents = db.all<IntentRowLite>('SELECT * FROM trade_intents ORDER BY id ASC');
  const intentsByDecision = new Map<number, IntentRowLite[]>();
  for (const intent of intents) {
    const list = intentsByDecision.get(intent.decision_id) ?? [];
    list.push(intent);
    intentsByDecision.set(intent.decision_id, list);
  }

  const outPath = path.resolve(
    config.engineRoot,
    args.out ?? path.join('data', `training-dataset-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`),
  );
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const stream = fs.createWriteStream(outPath, { flags: 'w' });

  let written = 0;
  let settled = 0;
  for (const decision of decisions) {
    if (!args.includeUnsettled && decision.settled_at_ms === null) continue;
    if (decision.settled_at_ms !== null) settled += 1;
    const related = intentsByDecision.get(decision.id) ?? [];
    let snapshot: unknown = null;
    try {
      snapshot = JSON.parse(decision.input_snapshot_json);
    } catch {
      snapshot = null;
    }
    const record = {
      schema: 'tw-training-v1',
      decision_id: decision.id,
      symbol: decision.symbol,
      timeframe: decision.timeframe,
      closed_bar_time_ms: decision.closed_bar_time_ms,
      model_id: decision.model_id,
      prompt_version: decision.prompt_version,
      latency_ms: decision.latency_ms,
      tokens: { prompt: decision.prompt_tokens, completion: decision.completion_tokens },
      plan: {
        direction: decision.plan_direction,
        entry_mid: decision.plan_entry_mid,
        stop_loss: decision.plan_stop_loss,
        tp1: decision.plan_tp1,
        tp2: decision.plan_tp2,
      },
      ai: {
        action: decision.ai_action,
        confidence: decision.ai_confidence,
        size_multiplier: decision.ai_size_multiplier,
        tp_mode: decision.ai_tp_mode,
        risk_flags: decision.ai_risk_flags_json ? JSON.parse(decision.ai_risk_flags_json) : [],
        reasoning: decision.ai_reasoning,
        raw_response: decision.raw_response_text,
      },
      gate: { status: decision.final_gate_status, reject_reason: decision.reject_reason },
      label: {
        source: decision.label_source,
        net_pnl_bps: decision.net_pnl_bps,
        mfe_bps: decision.max_favorable_excursion_bps,
        mae_bps: decision.max_adverse_excursion_bps,
        settled_at_ms: decision.settled_at_ms,
      },
      intents: related.map((intent) => ({
        id: intent.id,
        mode: intent.mode,
        client_order_id: intent.client_order_id,
        state: intent.state,
        filled_qty: intent.net_filled_qty,
        avg_entry_price: intent.avg_entry_price,
        planned_stop: intent.planned_stop,
        realized_pnl_usd: intent.realized_pnl_usd,
        realized_fee_usd: intent.realized_fee_usd,
        realized_funding_usd: intent.realized_funding_usd,
      })),
      snapshot,
    };
    stream.write(`${JSON.stringify(record)}\n`);
    written += 1;
  }
  stream.end();
  console.log(
    `[export] 写出 ${written} 条样本（其中已结算 ${settled} 条）→ ${outPath}\n[export] 决策总数 ${decisions.length}，意图总数 ${intents.length}`,
  );
  db.close();
}

main();
