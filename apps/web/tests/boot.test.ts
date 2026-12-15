// 開 App 先畫的那一份（apps/web/src/data/boot.ts，docs/tasks/fast-open.md）：讀回來看不懂的當成沒有、存哪幾檔、存哪幾欄。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BOOT_LIMIT, BOOT_VERSION, bootIds, bootQuote, parseBoot } from '../src/data/boot.ts';
import { emptyQuote } from '../src/data/state.ts';

const good = () => ({
  v: BOOT_VERSION, savedAt: 1,
  watchlist: { format: 0, groupsRevision: 3, groups: [{ id: 'g1', name: '自選', position: 0, revision: 1, live: 'auto', items: ['SIM:A001'] }] },
  infos: [{ instrument: 'SIM:A001', symbol: 'A001', name: '模擬一號', kind: 'stock', priceDecimals: 2, tickRule: 'tw-stock' }],
  quotes: [{ instrument: 'SIM:A001', referencePrice: 10000, last: 10100, close: 10100, day: '2026-12-01', open: 10000, high: 10200, low: 9900, volume: 5, dataTs: 123 }],
});

test('讀回來的看得懂才用：版本不同、少欄位、欄位型別不對的都當成沒有', () => {
  assert.deepEqual(parseBoot(good()), good());
  assert.equal(parseBoot(undefined), undefined);
  assert.equal(parseBoot('x'), undefined);
  assert.equal(parseBoot({ ...good(), v: BOOT_VERSION + 1 }), undefined);
  assert.equal(parseBoot({ ...good(), watchlist: { groups: [{ id: 'g1' }] } }), undefined);
  assert.equal(parseBoot({ ...good(), infos: [{ instrument: 'SIM:A001' }] }), undefined);
  assert.equal(parseBoot({ ...good(), quotes: [{ instrument: 'SIM:A001', last: '10100' }] }), undefined);
  assert.equal(parseBoot({ ...good(), quotes: [{ instrument: 'SIM:A001', last: Number.NaN }] }), undefined);
  assert.equal(parseBoot({ ...good(), quotes: [{ instrument: 'SIM:A001', day: 20261201 }] }), undefined);
});

test('存哪幾檔：照順序（正在看的、畫面上那一組、其他自選股、最近看過的）不重複，最多 BOOT_LIMIT 檔', () => {
  assert.deepEqual(bootIds(['SIM:B'], ['SIM:A', 'SIM:B'], new Set(['SIM:C', 'SIM:A']), ['SIM:D']), ['SIM:B', 'SIM:A', 'SIM:C', 'SIM:D']);
  const many = Array.from({ length: BOOT_LIMIT + 10 }, (_, i) => `SIM:X${i}`);
  const ids = bootIds(['SIM:first'], many);
  assert.equal(ids.length, BOOT_LIMIT);
  assert.equal(ids[0], 'SIM:first');
});

test('存的報價只有畫一列要的那幾欄：不存五檔、試撮、是不是即時推來的', () => {
  const q = { ...emptyQuote('SIM:A001'), last: 10100, dataTs: 5, trial: true, streamed: true, book: { type: 'book' } as never };
  assert.deepEqual(Object.keys(bootQuote(q)).sort(), ['close', 'dataTs', 'day', 'high', 'instrument', 'last', 'low', 'open', 'referencePrice', 'volume']);
});
