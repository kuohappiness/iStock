// 第二張 K 線換股的清單（docs/tasks/desktop-layout.md 第 5 段第 2 點，src/pick.ts）：列哪幾檔、怎麼篩選。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MARKET_INDICES } from '@istock/sdk';
import { filterItems, inShownOrder, pickItems } from '../src/pick.ts';

const group = (id: string, items: string[], auto?: string) => ({ id, name: id, revision: 0, live: 'auto' as const, items, ...(auto ? { auto } : {}) });
const names: Record<string, string> = { 'SIM:A001': '模擬一號', 'SIM:A002': '模擬二號', 'SIM:B010': 'ＡＢ電子' };
const context = {
  watchlist: { groups: () => [group('g1', ['SIM:A002', 'SIM:A001']), group('g2', ['SIM:A001', 'SIM:B010'])], autoGroups: () => [group('auto', ['SIM:A003', 'SIM:A002'], 'm')] },
  data: { quote: (id: string) => (names[id] ? { name: names[id] } : undefined), info: () => undefined },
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

test('大盤指數列在最上面（加權、櫃買）；商品清單裡有、種類是 index 才列，自選股裡也有的只列一次', () => {
  // 代號照 SDK 的 MARKET_INDICES（不在測試裡寫交易所的代號）：[0] 是真的、[1] 是模擬的
  const [taiex, taiexSim] = MARKET_INDICES[0]!.ids;
  const tpex = MARKET_INDICES[1]!.ids[0]!;
  const kinds: Record<string, string> = { [taiex!]: 'index', [tpex]: 'index', [taiexSim!]: 'index' };
  const withIndex = {
    watchlist: { groups: () => [group('g1', ['SIM:A001', taiex!])], autoGroups: () => [] },
    data: { quote: (id: string) => (names[id] ? { name: names[id] } : undefined), info: (id: string) => (kinds[id] ? { kind: kinds[id] } : undefined) },
  } as unknown as Parameters<typeof pickItems>[0];
  assert.deepEqual(pickItems(withIndex).map((x) => [x.id, x.name]), [[taiex, '加權'], [tpex, '櫃買'], ['SIM:A001', '模擬一號']], '真的加權在就不列模擬的');
  assert.deepEqual(filterItems(pickItems(withIndex), '加權').map((x) => x.id), [taiex]);
  // 畫面上的代號照商品清單的 symbol（內部代號不變）
  const withSymbol = { ...withIndex, data: { ...withIndex.data, info: (id: string) => (kinds[id] ? { kind: kinds[id], symbol: id === taiex ? 'TAIEX' : undefined } : undefined) } } as unknown as Parameters<typeof pickItems>[0];
  assert.equal(pickItems(withSymbol)[0]!.code, 'TAIEX');
  assert.deepEqual(filterItems(pickItems(withSymbol), 'taiex').map((x) => x.id), [taiex]);
  const simOnly = { ...withIndex, data: { ...withIndex.data, info: (id: string) => (id === taiexSim ? { kind: 'index' } : id === tpex ? { kind: 'stock' } : undefined) } } as unknown as Parameters<typeof pickItems>[0];
  assert.deepEqual(pickItems(simOnly).slice(0, 2).map((x) => x.id), [taiexSim, 'SIM:A001'], '模擬行情用模擬的加權；種類不是 index 的不列');
});

test('換檔的清單（iPad 收起自選股）：自選股畫面上的順序在前，其餘照原本的在後；不在清單裡的、重複的不列', () => {
  const items = pickItems(context);
  const ids = items.map((x) => x.id);
  const shown = [ids[2]!, ids[0]!, 'SIM:NOPE' as (typeof ids)[number], ids[2]!];
  assert.deepEqual(inShownOrder(items, shown).map((x) => x.id), [ids[2], ids[0], ids[1], ids[3]]);
  assert.deepEqual(inShownOrder(items, []).map((x) => x.id), ids);
});
