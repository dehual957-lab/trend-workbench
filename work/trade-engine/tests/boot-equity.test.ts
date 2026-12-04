import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveBootStartEquity } from '../src/risk/boot-equity.ts';

const base = {
  accountEquityUsd: 2000,
  equityCapUsd: null,
  walletBalanceUsd: 2000,
  totalEquityUsd: 2000,
  unrealizedPnlUsd: 0,
};

test('A1 CONFIG：钱包 5000 不得把峰值播种成 5000（否则首日误触 22% 熔断）', () => {
  const result = resolveBootStartEquity({
    ...base,
    equitySource: 'CONFIG',
    walletBalanceUsd: 5000,
    totalEquityUsd: 5000,
  });
  assert.equal(result.startEquityUsd, 2000);
  assert.equal(result.source, 'CONFIG');
});

test('A1 CONFIG：$1,000 爬坡配置不随 $5,000 钱包放大', () => {
  const result = resolveBootStartEquity({
    ...base,
    equitySource: 'CONFIG',
    accountEquityUsd: 1000,
    walletBalanceUsd: 5000,
    totalEquityUsd: 5000,
  });
  assert.equal(result.startEquityUsd, 1000);
});

test('A1 CONFIG：累计已实现盈亏计入预算序列', () => {
  const result = resolveBootStartEquity({
    ...base,
    equitySource: 'CONFIG',
    configRealizedDeltaUsd: 123.45,
  });
  assert.equal(result.startEquityUsd, 2123.45);
});

test('A1 EXCHANGE：仍按交易所钱包播种，并尊重 equityCapUsd 现金垫', () => {
  const exchange = resolveBootStartEquity({
    ...base,
    equitySource: 'EXCHANGE',
    walletBalanceUsd: 5000,
    totalEquityUsd: 5000,
  });
  assert.equal(exchange.startEquityUsd, 5000);
  assert.equal(exchange.source, 'EXCHANGE');

  const capped = resolveBootStartEquity({
    ...base,
    equitySource: 'EXCHANGE',
    walletBalanceUsd: 1718,
    totalEquityUsd: 1718,
    equityCapUsd: 600,
  });
  assert.equal(capped.startEquityUsd, 600);
  assert.equal(capped.capped, true);
});