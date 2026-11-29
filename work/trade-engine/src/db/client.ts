/**
 * node:sqlite 连接层（契约 §五）。
 *
 * 强制注入：WAL + synchronous=FULL + busy_timeout=5000 + foreign_keys=ON。
 * synchronous=FULL 牺牲写吞吐换实盘账本崩溃安全——本引擎每小时最多几笔写入，
 * 完全承受得起，而断电丢一条 trade_intents 记录等于账本失效。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type SqlValue = string | number | bigint | null | Uint8Array;
export type SqlParams = SqlValue[];

export interface RunResult {
  changes: number;
  lastInsertRowid: number;
}

export interface Db {
  readonly raw: DatabaseSync;
  readonly filePath: string;
  exec(sql: string): void;
  run(sql: string, params?: SqlParams): RunResult;
  get<T = Record<string, SqlValue>>(sql: string, params?: SqlParams): T | undefined;
  all<T = Record<string, SqlValue>>(sql: string, params?: SqlParams): T[];
  transaction<T>(fn: () => T): T;
  close(): void;
}

export interface OpenDatabaseOptions {
  /** 测试用：:memory: 或临时文件 */
  filePath: string;
  /** 关闭 WAL（内存库不支持 WAL） */
  wal?: boolean;
  busyTimeoutMs?: number;
}

const PRAGMAS = (wal: boolean) => [
  wal ? 'PRAGMA journal_mode = WAL;' : 'PRAGMA journal_mode = MEMORY;',
  'PRAGMA synchronous = FULL;',
  'PRAGMA busy_timeout = 5000;',
  'PRAGMA foreign_keys = ON;',
];

export function openDatabase(options: OpenDatabaseOptions): Db {
  const filePath = options.filePath;
  const isMemory = filePath === ':memory:';
  if (!isMemory) {
    fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  }
  const raw = new DatabaseSync(filePath);
  const wal = options.wal ?? !isMemory;
  for (const pragma of PRAGMAS(wal)) raw.exec(pragma);

  const busyTimeout = options.busyTimeoutMs ?? 5000;
  raw.exec(`PRAGMA busy_timeout = ${Math.trunc(busyTimeout)};`);

  const db: Db = {
    raw,
    filePath,
    exec(sql) {
      raw.exec(sql);
    },
    run(sql, params = []) {
      const statement = raw.prepare(sql);
      const result = statement.run(...params);
      return {
        changes: Number(result.changes ?? 0),
        lastInsertRowid: Number(result.lastInsertRowid ?? 0),
      };
    },
    get<T>(sql: string, params: SqlParams = []) {
      const statement = raw.prepare(sql);
      return statement.get(...params) as T | undefined;
    },
    all<T>(sql: string, params: SqlParams = []) {
      const statement = raw.prepare(sql);
      return statement.all(...params) as T[];
    },
    /**
     * BEGIN IMMEDIATE：Write-Ahead Intent 必须先拿到写锁再落库，
     * 避免两个扫描周期并发插入同一决策的两条意图。
     */
    transaction<T>(fn: () => T): T {
      raw.exec('BEGIN IMMEDIATE;');
      try {
        const value = fn();
        raw.exec('COMMIT;');
        return value;
      } catch (error) {
        try {
          raw.exec('ROLLBACK;');
        } catch {
          /* 回滚失败不掩盖原始错误 */
        }
        throw error;
      }
    },
    close() {
      try {
        raw.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        /* 内存库或已关闭时忽略 */
      }
      raw.close();
    },
  };
  return db;
}

export function pragmaValue(db: Db, name: string): SqlValue | null {
  const row = db.get<Record<string, SqlValue>>(`PRAGMA ${name};`);
  if (!row) return null;
  const values = Object.values(row);
  return values.length > 0 ? values[0] : null;
}
