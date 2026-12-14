// 第二張 K 線換股的清單（docs/tasks/desktop-layout.md 第 5 段第 2 點，src/pick.ts）：列哪幾檔、怎麼篩選。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterItems, pickItems } from '../src/pick.ts';

const group = (id: string, items: string[], auto?: string) => ({ id, name: id, revision: 0, live: 'auto' as const, items, ...(auto ? { auto } : {}) });
const names: Record<string, string> = { 'SIM:A001': '模擬一號', 'SIM:A002': '模擬二號', 'SIM:B010': 'ＡＢ電子' };
const context = {
  watchlist: { groups: () => [group('g1', ['SIM:A002', 'SIM:A001']), group('g2', ['SIM:A001', 'SIM:B010'])], autoGroups: () => [group('auto', ['SIM:A003', 'SIM:A002'], 'm')] },
  data: { quote: (id: string) => (names[id] ? { name: names[id] } : undefined) },
} as unknown as Parameters<typeof pickItems>[0];

test('自選股的群組合成一串：一般群組在前、自動群組在後，同一檔只列一次；沒有報價的股名空著', () => {
  assert.deepEqual(pickItems(context).map((x) => [x.code, x.name]), [['A002', '模擬二號'], ['A001', '模擬一號'], ['B010', 'ＡＢ電子'], ['A003', '']]);
});

test('篩選：代號開頭、股名包含；全形半形、大小寫不分；沒打字全列', () => {
  const items = pickItems(context);
  assert.equal(filterItems(items, '').length, 4);
  assert.deepEqual(filterItems(items, 'a00').map((x) => x.code), ['A002', 'A001', 'A003']);
  assert.deepEqual(filterItems(items, '二').map((x) => x.code), ['A002']);
  assert.deepEqual(filterItems(items, 'ab').map((x) => x.code), ['B010'], '全形的股名用半形也找得到');
  assert.deepEqual(filterItems(items, '010').map((x) => x.code), [], '代號只比開頭');
});
