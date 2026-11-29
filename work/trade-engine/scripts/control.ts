/**
 * 运维 CLI：Pause / Resume / Unlock / Status。
 *
 * 前端 M2 只开放 Pause / Reconcile / Kill；恢复与解锁只走 SSH/CLI。
 * 解锁的目标状态是 PAUSED（manual_pause=1），不会一步回到 RUNNING。
 */
import { loadConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/client.ts';
import { migrate } from '../src/db/migrations.ts';
import * as ledger from '../src/db/ledger.ts';
import {
  createControlAudit,
  getRuntimeStatus,
  systemTraceId,
  updateControlAudit,
  insertEngineEvent,
} from '../src/db/audit.ts';
import { RiskLedger } from '../src/risk/guard.ts';

type Action = 'pause' | 'resume' | 'unlock' | 'status';

function parseArgs(argv: string[]): { action: Action; reason: string; confirm: string; reasonProvided: boolean } {
  const action = (argv[0] ?? 'status') as Action;
  if (!['pause', 'resume', 'unlock', 'status'].includes(action)) {
    throw new Error(`未知动作: ${action}（pause|resume|unlock|status）`);
  }
  let reason = 'MANUAL';
  let confirm = '';
  let reasonProvided = false;
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === '--reason') {
      reason = argv[++index] ?? reason;
      reasonProvided = true;
    } else if (token === '--confirm') confirm = argv[++index] ?? '';
  }
  return { action, reason, confirm, reasonProvided };
}

async function main(): Promise<void> {
  const { action, reason, confirm, reasonProvided } = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const db = openDatabase({ filePath: config.dbPath });
  migrate(db);
  const nowMs = Date.now();

  if (action === 'status') {
    const health = ledger.getHealth(db);
    const runtime = getRuntimeStatus(db);
    const risk = db.get('SELECT * FROM risk_daily_state ORDER BY trade_date_utc DESC LIMIT 1');
    console.log(
      JSON.stringify(
        {
          mode: config.mode,
          health,
          runtime,
          risk,
          openIntents: ledger.openIntents(db).length,
        },
        null,
        2,
      ),
    );
    db.close();
    return;
  }

  if (action === 'unlock' && confirm !== 'UNLOCK') {
    throw new Error('unlock 需要 --confirm UNLOCK');
  }
  if (action === 'unlock' && !reasonProvided) {
    throw new Error('unlock 需要 --reason 说明原因');
  }

  const audit = createControlAudit(db, {
    idempotencyKey: `cli-${action}-${nowMs}`,
    action,
    payloadJson: JSON.stringify({ reason, confirm: confirm ? '[redacted]' : null }),
    nowMs,
  });
  const auditId = audit.row.id;

  try {
    if (action === 'pause') {
      ledger.updateHealth(
        db,
        { manualPause: true, pauseReason: reason, pausedAtMs: nowMs, lastError: `MANUAL_PAUSE: ${reason}` },
        nowMs,
      );
      insertEngineEvent(db, {
        atMs: nowMs,
        traceId: systemTraceId('PAUSED', nowMs),
        kind: 'PAUSED',
        detail: { reason, source: 'cli' },
      });
    } else if (action === 'resume') {
      const health = ledger.getHealth(db);
      const killed = db.get<{ v: number }>('SELECT COALESCE(MAX(global_killed),0) AS v FROM risk_daily_state');
      if (Number(killed?.v ?? 0) === 1) throw new Error('Kill Switch 仍锁定，请先 unlock');
      if (health.reconcileStatus !== 'CLEAN') throw new Error('reconcile_status=DIRTY，请先跑对账');
      ledger.updateHealth(
        db,
        { manualPause: false, pauseReason: null, pausedAtMs: null, lastError: null },
        nowMs,
      );
      insertEngineEvent(db, {
        atMs: nowMs,
        traceId: systemTraceId('RESUMED', nowMs),
        kind: 'RESUMED',
        detail: { source: 'cli' },
      });
    } else if (action === 'unlock') {
      const health = ledger.getHealth(db);
      if (health.reconcileStatus !== 'CLEAN') {
        throw new Error('解锁前必须 reconcile_status=CLEAN；请先跑一轮对账');
      }
      const riskLedger = new RiskLedger(db, {
        initialEquityUsd: config.live.accountEquityUsd,
        maxDailyLossPct: config.live.maxDailyLossPct,
        maxTotalDrawdownPct: config.live.maxTotalDrawdownPct,
        maxConsecutiveLosses: config.live.maxConsecutiveLosses,
        cooldownHours: config.live.cooldownHours,
      });
      riskLedger.unlock(nowMs);
      // 解锁后只回到 PAUSED；恢复开仓必须再执行 resume。
      ledger.updateHealth(
        db,
        {
          manualPause: true,
          pauseReason: `UNLOCKED_TO_PAUSED: ${reason}`,
          pausedAtMs: nowMs,
          lastError: null,
        },
        nowMs,
      );
      insertEngineEvent(db, {
        atMs: nowMs,
        traceId: systemTraceId('UNLOCKED', nowMs),
        kind: 'UNLOCKED',
        detail: { reason, source: 'cli', target: 'PAUSED' },
      });
    }

    updateControlAudit(db, auditId, {
      status: 'SUCCEEDED',
      ok: true,
      resultJson: JSON.stringify({ action, reason }),
    });
    console.log(JSON.stringify({ ok: true, action, auditId, reason }, null, 2));
  } catch (error) {
    updateControlAudit(db, auditId, {
      status: 'FAILED',
      ok: false,
      resultJson: JSON.stringify({ action, error: (error as Error).message }),
    });
    console.error(`[control] ${(error as Error).message}`);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}

await main();