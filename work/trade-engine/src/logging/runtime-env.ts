/**
 * 代码版本、配置指纹与运行环境快照采集器。
 *
 * 性能红线：
 *   - Git Commit / Branch / Config Hash 仅在首次调用时解析一次并按配置路径缓存，交易热路径 0 子进程、0 磁盘读取；
 *   - 绝不读取 .env，configSha256 仅基于脱敏后的 live 配置 JSON 计算。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { RuntimeConfig } from '../config.ts';
import { SCHEMA_VERSION } from '../db/migrations.ts';
import { sanitizeForLog, type BuildVersionSnapshot, type RuntimeEnvSnapshot } from './order-log-types.ts';

const buildVersionCache = new Map<string, BuildVersionSnapshot>();

function findGitDir(startDir: string): string | null {
  let current = path.resolve(startDir);
  for (let i = 0; i < 8; i += 1) {
    const candidate = path.join(current, '.git');
    if (fs.existsSync(candidate)) {
      const stat = fs.statSync(candidate);
      if (stat.isDirectory()) return candidate;
      if (stat.isFile()) {
        const text = fs.readFileSync(candidate, 'utf8').trim();
        const match = /^gitdir:\s*(.+)$/i.exec(text);
        if (match?.[1]) {
          return path.resolve(current, match[1].trim());
        }
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function readGitHeadInfo(startDir: string): { commitSha: string | null; branch: string | null } {
  try {
    const gitDir = findGitDir(startDir);
    if (!gitDir) return { commitSha: null, branch: null };
    const headPath = path.join(gitDir, 'HEAD');
    if (!fs.existsSync(headPath)) return { commitSha: null, branch: null };
    const head = fs.readFileSync(headPath, 'utf8').trim();
    if (!head.startsWith('ref:')) {
      return { commitSha: head.slice(0, 12) || null, branch: 'HEAD' };
    }
    const refRel = head.slice(4).trim();
    const branch = refRel.replace(/^refs\/heads\//, '');
    const refFile = path.join(gitDir, ...refRel.split('/'));
    if (fs.existsSync(refFile)) {
      const sha = fs.readFileSync(refFile, 'utf8').trim();
      return { commitSha: sha.slice(0, 12) || null, branch };
    }
    // worktree 模式下 packed-refs 往往在 commondir
    const commonDirFile = path.join(gitDir, 'commondir');
    const baseDir = fs.existsSync(commonDirFile)
      ? path.resolve(gitDir, fs.readFileSync(commonDirFile, 'utf8').trim())
      : gitDir;
    const packedRefFile = path.join(baseDir, ...refRel.split('/'));
    if (fs.existsSync(packedRefFile)) {
      const sha = fs.readFileSync(packedRefFile, 'utf8').trim();
      return { commitSha: sha.slice(0, 12) || null, branch };
    }
    const packedRefs = path.join(baseDir, 'packed-refs');
    if (fs.existsSync(packedRefs)) {
      const lines = fs.readFileSync(packedRefs, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue;
        const [sha, name] = line.trim().split(/\s+/);
        if (name === refRel && sha) {
          return { commitSha: sha.slice(0, 12), branch };
        }
      }
    }
    return { commitSha: null, branch };
  } catch {
    return { commitSha: null, branch: null };
  }
}

export function computeConfigSha256(liveConfig: unknown): string {
  const safe = sanitizeForLog(liveConfig);
  return crypto.createHash('sha256').update(JSON.stringify(safe)).digest('hex').slice(0, 16);
}

export function resolveBuildVersion(config: RuntimeConfig): BuildVersionSnapshot {
  const configHash = computeConfigSha256(config.live);
  const cacheKey = `${config.engineRoot}|${config.configPath}|${configHash}`;
  const cached = buildVersionCache.get(cacheKey);
  if (cached) return cached;

  const git = readGitHeadInfo(config.engineRoot || process.cwd());
  const snapshot: BuildVersionSnapshot = {
    gitCommitSha: git.commitSha,
    gitBranch: git.branch,
    gitDirty: null,
    nodeVersion: process.version,
    dbSchemaVersion: SCHEMA_VERSION,
    configVersion: config.live.configVersion,
    configFileName: path.basename(config.configPath),
    configSha256: configHash,
  };
  buildVersionCache.set(cacheKey, snapshot);
  return snapshot;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

export interface CaptureRuntimeEnvInput {
  config: RuntimeConfig;
  startedAtMs?: number;
  nowMs?: number;
  exchangeClockOffsetMs?: number | null;
  barCloseMs: number;
  scanStartedAtMs?: number | null;
  signalReadyAtMs?: number | null;
  gateDoneAtMs?: number | null;
  orderSubmitAtMs?: number | null;
  entryFilledAtMs?: number | null;
  protectedAtMs?: number | null;
  nakedMs?: number | null;
  feedStatus: string;
  reconcileStatus: string;
  wsLastFrameAgeMs?: number | null;
  lastReconcileAgeMs?: number | null;
  used4hCache?: boolean | null;
  cached4hBucketMs?: number | null;
  expected4hBucketMs?: number | null;
  kline1hCount: number;
  kline1hLastClosedMs: number | null;
  kline4hCount: number;
  kline4hLastClosedMs: number | null;
  premiumFetchOk: boolean;
  bookFetchOk: boolean;
  readRetriesInScan?: number;
}

export function captureRuntimeEnv(input: CaptureRuntimeEnvInput): RuntimeEnvSnapshot {
  const nowMs = input.nowMs ?? Date.now();
  const startedAtMs = input.startedAtMs ?? Math.round(nowMs - process.uptime() * 1000);
  const mem = process.memoryUsage();
  const barCloseToSubmitMs =
    input.orderSubmitAtMs !== undefined && input.orderSubmitAtMs !== null
      ? Math.max(0, input.orderSubmitAtMs - input.barCloseMs)
      : null;
  const submitToFillMs =
    input.orderSubmitAtMs !== undefined &&
    input.orderSubmitAtMs !== null &&
    input.entryFilledAtMs !== undefined &&
    input.entryFilledAtMs !== null
      ? Math.max(0, input.entryFilledAtMs - input.orderSubmitAtMs)
      : null;

  return {
    mode: input.config.mode,
    baseUrlHost: hostOf(input.config.binance.baseUrl),
    entryMode: input.config.live.entryMode,
    workingType: input.config.live.protection.workingType,
    process: {
      pid: process.pid,
      startedAtMs,
      uptimeSec: Math.max(0, Math.round((nowMs - startedAtMs) / 1000)),
      nodeVersion: process.version,
      platform: `${process.platform}-${process.arch}`,
      rssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
      heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
    },
    clockAndLatency: {
      exchangeClockOffsetMs: input.exchangeClockOffsetMs ?? null,
      barCloseMs: input.barCloseMs,
      scanStartedAtMs: input.scanStartedAtMs ?? null,
      signalReadyAtMs: input.signalReadyAtMs ?? null,
      gateDoneAtMs: input.gateDoneAtMs ?? null,
      orderSubmitAtMs: input.orderSubmitAtMs ?? null,
      entryFilledAtMs: input.entryFilledAtMs ?? null,
      protectedAtMs: input.protectedAtMs ?? null,
      barCloseToSubmitMs,
      submitToFillMs,
      nakedMs: input.nakedMs ?? null,
    },
    dataPipeline: {
      feedStatus: input.feedStatus,
      reconcileStatus: input.reconcileStatus,
      wsMode: input.config.binance.wsMode,
      wsLastFrameAgeMs: input.wsLastFrameAgeMs ?? null,
      lastReconcileAgeMs: input.lastReconcileAgeMs ?? null,
      used4hCache: input.used4hCache ?? null,
      cached4hBucketMs: input.cached4hBucketMs ?? null,
      expected4hBucketMs: input.expected4hBucketMs ?? null,
      kline1hCount: input.kline1hCount,
      kline1hLastClosedMs: input.kline1hLastClosedMs,
      kline4hCount: input.kline4hCount,
      kline4hLastClosedMs: input.kline4hLastClosedMs,
      premiumFetchOk: input.premiumFetchOk,
      bookFetchOk: input.bookFetchOk,
      readRetriesInScan: input.readRetriesInScan ?? 0,
    },
  };
}
