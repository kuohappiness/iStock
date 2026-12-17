// 開 App 先畫的那一份（apps/web/src/data/boot.ts，docs/tasks/fast-open.md）：讀回來看不懂的當成沒有、存哪幾檔、存哪幾欄。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BOOT_LIMIT, BOOT_VERSION, bootIds, bootQuote, parseBoot } from '../src/data/boot.ts';
import { emptyQuote } from '../src/data/state.ts';
import { expired, laterValidatedAt } from '../src/data/validity.ts';

const NOW = Date.UTC(2026, 11, 15);
const DAY = 24 * 3600_000;
const good = () => ({
  v: BOOT_VERSION, savedAt: NOW, validatedAt: NOW - DAY,
  watchlist: { format: 0, groupsRevision: 3, groups: [{ id: 'g1', name: '自選', position: 0, revision: 1, live: 'auto', items: ['SIM:A001'] }] },
  infos: [{ instrument: 'SIM:A001', symbol: 'A001', name: '模擬一號', kind: 'stock', priceDecimals: 2, tickRule: 'tw-stock' }],
  quotes: [{ instrument: 'SIM:A001', referencePrice: 10000, last: 10100, close: 10100, day: '2026-12-01', open: 10000, high: 10200, low: 9900, volume: 5, dataTs: 123 }],
});

const withGroup = (patch: Record<string, unknown>) => { const b = good(); return { ...b, watchlist: { ...b.watchlist, groups: [{ ...b.watchlist.groups[0]!, ...patch }] } }; };

test('讀回來的看得懂才用：版本不同、少欄位、欄位型別或範圍不對的都當成沒有（獨立查核 7）', () => {
  assert.deepEqual(parseBoot(good(), NOW), good());
  assert.equal(parseBoot(undefined, NOW), undefined);
  assert.equal(parseBoot('x', NOW), undefined);
  assert.equal(parseBoot({ ...good(), v: BOOT_VERSION + 1 }, NOW), undefined);
  assert.equal(parseBoot({ ...good(), savedAt: Number.NaN }, NOW), undefined);
  assert.equal(parseBoot({ ...good(), watchlist: { groups: [{ id: 'g1' }] } }, NOW), undefined);
  assert.equal(parseBoot({ ...good(), watchlist: { ...good().watchlist, groupsRevision: undefined } }, NOW), undefined);
  assert.equal(parseBoot(withGroup({ items: [null] }), NOW), undefined, '群組裡不是商品代碼');
  assert.equal(parseBoot(withGroup({ items: ['A001'] }), NOW), undefined, '沒有市場的代碼');
  assert.equal(parseBoot(withGroup({ revision: undefined }), NOW), undefined);
  assert.equal(parseBoot(withGroup({ live: 'sometimes' }), NOW), undefined);
  assert.equal(parseBoot({ ...good(), watchlist: { ...good().watchlist, notes: { 'SIM:A001': 3 } } }, NOW), undefined);
  assert.ok(parseBoot({ ...good(), watchlist: { ...good().watchlist, notes: { 'SIM:A001': '備註' } } }, NOW), '備註照格式的可以');
  assert.equal(parseBoot({ ...good(), infos: [{ instrument: 'SIM:A001' }] }, NOW), undefined);
  assert.equal(parseBoot({ ...good(), infos: [{ ...good().infos[0]!, priceDecimals: -1 }] }, NOW), undefined);
  assert.equal(parseBoot({ ...good(), quotes: [{ instrument: 'SIM:A001', last: '10100' }] }, NOW), undefined);
  assert.equal(parseBoot({ ...good(), quotes: [{ instrument: 'SIM:A001', last: Number.NaN }] }, NOW), undefined);
  assert.equal(parseBoot({ ...good(), quotes: [{ instrument: 'SIM:A001', day: 20261201 }] }, NOW), undefined);
  // 稀疏陣列的空格 .every 會跳過：照索引一格一格看（第 2 輪 7）
  assert.equal(parseBoot({ ...good(), watchlist: { ...good().watchlist, groups: new Array(1) } }, NOW), undefined, '群組陣列有空格');
  assert.equal(parseBoot(withGroup({ items: new Array(1) }), NOW), undefined, '商品陣列有空格');
  assert.equal(parseBoot({ ...good(), infos: new Array(1) }, NOW), undefined, '股名陣列有空格');
  assert.equal(parseBoot({ ...good(), quotes: new Array(1) }, NOW), undefined, '報價陣列有空格');
});

test('沒有驗證時間、超過 14 天沒通過驗證、驗證時間在未來的都不用（獨立查核 2）', () => {
  assert.equal(parseBoot({ ...good(), validatedAt: undefined }, NOW), undefined);
  assert.ok(parseBoot({ ...good(), validatedAt: NOW - 14 * DAY }, NOW), '剛好 14 天還可以');
  assert.equal(parseBoot({ ...good(), validatedAt: NOW - 14 * DAY - 1 }, NOW), undefined);
  assert.equal(parseBoot({ ...good(), validatedAt: NOW + 2 * DAY }, NOW), undefined);
  assert.equal(parseBoot({ ...good(), validatedAt: NOW + 1 }, NOW), undefined, '晚 1 毫秒也不用（第 2 輪）');
  assert.ok(parseBoot({ ...good(), validatedAt: NOW }, NOW), '剛好現在可以');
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
  // 試撮中存的是最後一筆真的成交（沒有就不存成交價），不是試撮價
  assert.equal(bootQuote({ ...q, close: 9900 }).last, 9900);
  assert.equal(bootQuote({ ...q, close: undefined }).last, undefined);
});

test('驗證時間只往後移（第 2、3 輪）：舊分頁拿較早的時間不蓋回去；存著的在未來或壞掉就換掉；未來的時間算過期', () => {
  assert.equal(laterValidatedAt(undefined, NOW - DAY, NOW), true, '沒存過');
  assert.equal(laterValidatedAt('x', NOW - DAY, NOW), true, '壞掉的');
  assert.equal(laterValidatedAt(NOW - DAY, NOW - 2 * DAY, NOW), false, '舊分頁拿較早的時間');
  assert.equal(laterValidatedAt(NOW - 2 * DAY, NOW - DAY, NOW), true);
  assert.equal(laterValidatedAt(NOW - DAY, NOW - DAY, NOW), false, '一樣的時間不用再寫');
  assert.equal(laterValidatedAt(NOW - DAY, NOW - DAY, NOW, true), true, '開 App 的那一份：一樣新也寫');
  assert.equal(laterValidatedAt(NOW + DAY, NOW - DAY, NOW), true, '存著的在未來：不能當基準，換掉');
  assert.equal(laterValidatedAt(NOW - DAY, NOW + 1, NOW), false, '要寫的在未來（舊分頁在時鐘調回去之前記下的）：不寫（第 4 輪）');
  assert.equal(laterValidatedAt(undefined, NOW + 1, NOW), false);
  assert.equal(expired(NOW + 1, NOW), true, '未來的驗證時間算過期（日 K 快取也清）');
  assert.equal(expired(NOW, NOW), false);
});

test('成交金額（大盤指數第 3 段）：有就存、沒有不存；讀回來是數字才用，舊的存檔沒有這一欄照用', () => {
  const q = { ...emptyQuote('SIM:A001'), last: 10100, dataTs: 5 };
  assert.equal(bootQuote({ ...q, turnover: 123_000 }).turnover, 123_000);
  assert.equal('turnover' in bootQuote(q), false);
  const withTurnover = (turnover: unknown) => ({ ...good(), quotes: [{ ...good().quotes[0]!, turnover }] });
  assert.ok(parseBoot(withTurnover(123_000), NOW));
  assert.equal(parseBoot(withTurnover('123000'), NOW), undefined);
  assert.equal(parseBoot(withTurnover(null), NOW), undefined);
  assert.ok(parseBoot(good(), NOW), '舊的存檔（沒有成交金額）');
});
