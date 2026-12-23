// 代號搜尋（docs/tasks/first-release-batch1.md 3a、B1-3-1）：寫死的商品清單（自編的代號與名稱），比對的順序、全形與大小寫、20 筆上限、
// 最近選過的 10 檔。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { InstrumentInfo } from '@istock/sdk';
import { buildIndex, normalize, RecentPicks, search, SEARCH_LIMIT } from '../src/search.ts';

const info = (symbol: string, name: string, kind = 'stock'): InstrumentInfo =>
  ({ instrument: `T:${symbol}`, symbol, name, kind, priceDecimals: 2, tickRule: 'x' });

const LIST: InstrumentInfo[] = [
  info('1234', '大台北甲'),
  info('2301', '甲台乙'),
  info('23', '二三控股'),
  info('2399', '台灣丙'),
  info('230001', '台灣丙購01', 'warrant'),
  info('0023', '台指ETF', 'etf'),
  info('ABCD', '英文丁'),
  info('AB12', 'Ab 科技'),
  info('9999', '戊己台'),
  info('2300', '台灣丙ETF', 'etf'),
];
const symbolsOf = (query: string, list = LIST) => search(buildIndex(list), query).map((i) => i.symbol);

test('B1-3-1 代號完全相同的排第一，接著是代號開頭相同的；同一級股票在 ETF 前面、ETF 在其他前面', () => {
  assert.deepEqual(symbolsOf('23'), ['23', '2301', '2399', '2300', '230001']);
});

test('B1-3-1 名稱開頭是「台」的排在名稱包含「台」的前面', () => {
  // 名稱開頭：台灣丙（股票）、台指ETF（ETF）、台灣丙ETF（ETF）、台灣丙購01（權證）；包含：大台北甲、甲台乙、戊己台（照代號）
  assert.deepEqual(symbolsOf('台'), ['2399', '0023', '2300', '230001', '1234', '2301', '9999']);
});

test('B1-3-1 全形與半形、大小寫的結果一樣', () => {
  assert.deepEqual(symbolsOf('ａｂ'), ['AB12', 'ABCD']);
  assert.deepEqual(symbolsOf('ab'), symbolsOf('AB'));
  assert.deepEqual(symbolsOf('ＡＢ'), symbolsOf('AB'));
  assert.deepEqual(symbolsOf('２３'), symbolsOf('23'));
  assert.deepEqual(symbolsOf('ａｂ　科'), ['AB12'], '全形空白也一樣');
  assert.deepEqual(symbolsOf(' ab '), symbolsOf('AB'), '前後的空白不算');
});

test('台指期：打 TAIFEX、台指、TXFR1 都找得到；打 TWSE 不會列出上市的股票，打一兩個字不比市場', () => {
  const list: InstrumentInfo[] = [...LIST, { ...info('TXFR1', '台指期', 'future'), instrument: 'TAIFEX:TXFR1' }, { ...info('00001', '甲乙'), instrument: 'TWSE:00001' }];
  assert.deepEqual(symbolsOf('taifex', list), ['TXFR1']);
  assert.deepEqual(symbolsOf('ＴＡＩ', list), ['TXFR1']);
  assert.deepEqual(symbolsOf('txfr1', list), ['TXFR1']);
  assert.deepEqual(symbolsOf('台指', list), ['0023', 'TXFR1']);
  assert.deepEqual(symbolsOf('TWSE', list), []);
  assert.deepEqual(symbolsOf('TA', list), []);
});

test('名稱裡的英文也不分大小寫、不分全形半形', () => {
  assert.deepEqual(symbolsOf('ab 科'), ['AB12']);
  assert.deepEqual(symbolsOf('etf'), ['0023', '2300']);
});

test('同一個商品只出現一次（代號與名稱都比對得到時，取比較前面的那一級）', () => {
  const list = [info('8888', '8888 公司'), info('1888', '甲')];
  assert.deepEqual(symbolsOf('8888', list), ['8888']);
});

test('B1-3-1 最多 20 筆；同一級照代號短的在前、再照代號排', () => {
  const many = Array.from({ length: 30 }, (_, i) => info(`5${String(i).padStart(3, '0')}`, `測試${i}`));
  const out = symbolsOf('5', [...many, info('5', '五')]);
  assert.equal(SEARCH_LIMIT, 20);
  assert.equal(out.length, 20);
  assert.equal(out[0], '5');
  assert.deepEqual(out.slice(1, 4), ['5000', '5001', '5002']);
});

test('沒打字、只有空白：沒有結果', () => {
  assert.deepEqual(symbolsOf(''), []);
  assert.deepEqual(symbolsOf('　 '), []);
});

test('normalize：全形英數轉半形、轉大寫、去掉前後空白', () => {
  assert.equal(normalize('　ａｂｃ１２３　'), 'ABC123');
  assert.equal(normalize('台積電'), '台積電');
});

class MemoryStorage {
  readonly map = new Map<string, string>();
  getItem(key: string): string | null { return this.map.get(key) ?? null; }
  setItem(key: string, value: string): void { this.map.set(key, value); }
}

test('最近選過：新的在前、重複的移到最前面、最多 10 檔，存在裝置上', () => {
  const storage = new MemoryStorage();
  const recent = new RecentPicks(storage);
  for (let i = 1; i <= 12; i++) recent.add(`T:${i}`);
  recent.add('T:5');
  const list = recent.list();
  assert.equal(list.length, 10);
  assert.deepEqual(list.slice(0, 3), ['T:5', 'T:12', 'T:11']);
  assert.ok(!list.includes('T:1') && !list.includes('T:2'));
  assert.deepEqual(new RecentPicks(storage).list(), list, '重新打開還在');
});

test('最近選過：存的東西壞掉或讀不到時當成空的', () => {
  const storage = new MemoryStorage();
  storage.setItem('istock.search.recent', '{壞掉');
  assert.deepEqual(new RecentPicks(storage).list(), []);
  storage.setItem('istock.search.recent', JSON.stringify([1, 'T:1', null]));
  assert.deepEqual(new RecentPicks(storage).list(), ['T:1']);
  const broken = { getItem: () => { throw new Error('不准'); }, setItem: () => { throw new Error('不准'); } };
  const recent = new RecentPicks(broken);
  recent.add('T:1');
  assert.deepEqual(recent.list(), ['T:1'], '存不了也照樣記在這次打開的記憶體裡');
});

test('大盤指數第 1 段：打「加權」「櫃買」、畫面上的代號 TAIEX、TPEX 或標準代號冒號後面那段都找得到指數（名稱開頭的排在名稱包含的前面）', () => {
  const index = (code: string, symbol: string, name: string): InstrumentInfo => ({ instrument: `T:${code}`, symbol, name, kind: 'index', priceDecimals: 2, tickRule: 'x' });
  const list = [...LIST, index('IX0001', 'TAIEX', '加權指數'), index('IX0043', 'TPEX', '櫃買指數'), info('5555', '高股息加權', 'etf')];
  assert.deepEqual(symbolsOf('加權', list), ['TAIEX', '5555']);
  assert.deepEqual(symbolsOf('櫃買', list), ['TPEX']);
  assert.deepEqual(symbolsOf('taiex', list), ['TAIEX']);
  assert.deepEqual(symbolsOf('ＴＰＥＸ', list), ['TPEX'], '全形也算');
  assert.deepEqual(symbolsOf('ix0001', list), ['TAIEX']);
  assert.deepEqual(symbolsOf('IX00', list), ['TPEX', 'TAIEX'], '開頭相同（同一級照畫面上的代號，短的在前）');
});
