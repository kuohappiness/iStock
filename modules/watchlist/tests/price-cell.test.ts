// 成交那一格寫什麼（price-cell.ts）：成交價、試撮價、還沒成交時的參考價。代號是模擬行情的（虛構）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Quote } from '@istock/sdk';
import { isReference, lastText } from '../src/price-cell.ts';

const quote = (extra: Partial<Quote>): Quote => ({
  instrument: 'SIM:A001', name: '測試', priceDecimals: 2, referencePrice: 10000, last: undefined, open: undefined, high: undefined, low: undefined, volume: 0,
  ts: undefined, fromSnapshot: true, streamed: false, live: true, trial: false, ...extra,
});

test('還沒成交寫參考價（算參考價）；有成交寫成交價；試撮寫試撮價（不算參考價）；都沒有是「—」', () => {
  assert.deepEqual([lastText(quote({})), isReference(quote({}))], ['100.00', true]);
  assert.deepEqual([lastText(quote({ last: 10150 })), isReference(quote({ last: 10150 }))], ['101.50', false]);
  assert.deepEqual([lastText(quote({ last: 10200, trial: true })), isReference(quote({ last: 10200, trial: true }))], ['102.00', false]);
  assert.deepEqual([lastText(quote({ referencePrice: undefined })), isReference(quote({ referencePrice: undefined }))], ['—', false]);
  assert.deepEqual([lastText(undefined), isReference(undefined)], ['—', false]);
});
