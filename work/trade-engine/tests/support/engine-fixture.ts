/**
 * 引擎/对账测试夹具：真实 BrokerAdapter（走 HTTP + HMAC）指向本地 mock 交易所，
 * 数据库用临时文件（:memory: 无法跨连接共享，而引擎会用到 WAL 语义）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BinanceFuturesBroker } from '../../src/brokers/binance-futures.ts';
import type { BrokerAdapter, CreateOrderRequest, ExchangeSymbolFilters, OrderSnapshot } from '../../src/brokers/types.ts';
import { openDatabase, type Db } from '../../src/db/client.ts';
import { migrate } from '../../src/db/migrations.ts';
import { insertDecision } from '../../src/db/ledger.ts';
import { MockBinanceServer } from './mock-binance-server.ts';

export interface EngineFixture {
  mock: MockBinanceServer;
  broker: BrokerAdapter;
  db: Db;
  filters: Map<string, ExchangeSymbolFilters>;
  workDir: string;
  decisionId: number;
  alerts: Array<{ level: string; title: string }>;
  logs: string[];
  close: () => Promise<void>;
}

export async function createEngineFixture(options: { symbol?: string } = {}): Promise<EngineFixture> {
  const symbol = options.symbol ?? 'ETHUSDT';
  const mock = new MockBinanceServer({ secret: 'test-secret' });
  const port = await mock.start();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-engine-'));
  const db = openDatabase({ filePath: path.join(workDir, 'ledger.sqlite') });
  migrate(db);
  const broker = new BinanceFuturesBroker({
    apiKey: 'test-key',
    apiSecret: 'test-secret',
    baseUrl: `http://127.0.0.1:${port}`,
    mode: 'PAPER',
    timeoutMs: 1500,
  });
  await broker.syncTime();
  const filters = await broker.getSymbolFilters([symbol]);
  const decisionId = insertDecision(db, {
    symbol,
    timeframe: '1h',
    closedBarTimeMs: 1_764_403_200_000,
    modelId: 'mock',
    promptVersion: 'tw-ai-prompt-v1.0.0',
    latencyMs: 5,
    planDirection: 'LONG',
    planEntryMid: 3475.25,
    planStopLoss: 3408.34,
    planTp1: 3585.47,
    inputSnapshotJson: '{}',
    aiAction: 'LONG',
    aiConfidence: 0.86,
    aiSizeMultiplier: 1,
    aiTpMode: 'TP1_FULL',
    aiRiskFlagsJson: '[]',
    aiReasoning: 'fixture',
    finalGateStatus: 'EXECUTED',
    createdAtMs: 1_764_403_200_000,
  }).id;
  const alerts: Array<{ level: string; title: string }> = [];
  const logs: string[] = [];
  return {
    mock,
    broker,
    db,
    filters,
    workDir,
    decisionId,
    alerts,
    logs,
    close: async () => {
      db.close();
      await mock.stop();
    },
  };
}

export interface BrokerHooks {
  createOrder?: (base: BrokerAdapter, request: CreateOrderRequest) => Promise<OrderSnapshot>;
  queryOrder?: (base: BrokerAdapter, symbol: string, clientOrderId: string) => Promise<OrderSnapshot | null>;
  cancelOrder?: (base: BrokerAdapter, symbol: string, clientOrderId: string) => Promise<void>;
  getSymbolFilters?: (base: BrokerAdapter, symbols: string[]) => Promise<Map<string, ExchangeSymbolFilters>>;
}

/** 委托壳：可按需拦截 createOrder / queryOrder / cancelOrder / getSymbolFilters，其余走真实实现。 */
export function hookBroker(base: BrokerAdapter, hooks: BrokerHooks): BrokerAdapter {
  return {
    name: `${base.name}-hooked`,
    mode: base.mode,
    ping: () => base.ping(),
    getServerTimeMs: () => base.getServerTimeMs(),
    syncTime: () => base.syncTime(),
    getSymbolFilters: (symbols) =>
      hooks.getSymbolFilters ? hooks.getSymbolFilters(base, symbols) : base.getSymbolFilters(symbols),
    getAccount: () => base.getAccount(),
    getPositions: (symbol) => base.getPositions(symbol),
    getOpenOrders: (symbol) => base.getOpenOrders(symbol),
    getKlines: (symbol, interval, limit, endTimeMs) => base.getKlines(symbol, interval, limit, endTimeMs),
    getBookTicker: (symbol) => base.getBookTicker(symbol),
    getPremiumIndex: (symbol) => base.getPremiumIndex(symbol),
    ensurePositionModeOneWay: () => base.ensurePositionModeOneWay(),
    ensureIsolated: (symbol) => base.ensureIsolated(symbol),
    ensureLeverage: (symbol, leverage) => base.ensureLeverage(symbol, leverage),
    createOrder: (request) => (hooks.createOrder ? hooks.createOrder(base, request) : base.createOrder(request)),
    queryOrder: (symbol, clientOrderId) =>
      hooks.queryOrder ? hooks.queryOrder(base, symbol, clientOrderId) : base.queryOrder(symbol, clientOrderId),
    cancelOrder: (symbol, clientOrderId) =>
      hooks.cancelOrder ? hooks.cancelOrder(base, symbol, clientOrderId) : base.cancelOrder(symbol, clientOrderId),
    cancelAllOpenOrders: (symbol) => base.cancelAllOpenOrders(symbol),
    getApiRestrictions: () => base.getApiRestrictions(),
  };
}

export const EXECUTE_REQUEST_BASE = {
  symbol: 'ETHUSDT',
  direction: 'LONG' as const,
  markPrice: 3472.21,
  qty: 0.043,
  stopPrice: 3408.34,
  tp1: 3585.47,
  tp2: null,
  tpMode: 'TP1_FULL' as const,
  riskUsd: 2.83,
  barSec: 1_764_403_200,
};
