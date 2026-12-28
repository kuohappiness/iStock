// 今日走勢接上之前在哪裡、放回去時每一塊多大（layout/home.ts）：版面的 JSON 與預期值都是寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { besideOf, readHome, sizesBack, sizesGone } from '../src/layout/home.ts';

const leaf = (id: string, size: number) => ({ type: 'leaf', size, data: { id, views: [id] } });
const branch = (size: number, ...data: object[]) => ({ type: 'branch', size, data });
/** 最外層左右排：左欄（上自選股、下分頁）、右邊 K 線。 */
const dock = (root: object, orientation = 'HORIZONTAL') => ({ grid: { root, orientation } });

test('自己一塊時貼著誰：先看左邊（上面），沒有再看右邊（下面）；隔壁又分成好幾塊時不算', () => {
  const beside = dock(branch(800, branch(256, leaf('list', 300), leaf('own', 200), leaf('tabs', 300)), leaf('kline', 1280)));
  assert.deepEqual(besideOf(beside, 'own'), { group: 'list', direction: 'below', size: 200 });
  assert.deepEqual(besideOf(beside, 'list'), { group: 'own', direction: 'above', size: 300 });
  assert.equal(besideOf(beside, 'none'), undefined);
  const column = dock(branch(800, branch(256, leaf('list', 400), leaf('tabs', 400)), leaf('own', 300), leaf('kline', 980)));
  assert.deepEqual(besideOf(column, 'own'), { group: 'kline', direction: 'left', size: 300 });
  const last = dock(branch(1536, leaf('kline', 500), branch(300, leaf('list', 700), leaf('tabs', 836))), 'VERTICAL');
  assert.deepEqual(besideOf(last, 'kline'), undefined);
  assert.deepEqual(besideOf(undefined, 'own'), undefined);
});

const at = (group: string, direction: 'left' | 'right' | 'above' | 'below', size: number) => ({ group, direction, size });

test('拿走：位置給貼著的那一塊，別的不變（最後一塊吃剩下的，不列）；只有兩塊時不用設', () => {
  const before = dock(branch(800, branch(256, leaf('list', 200), leaf('tabs', 350), leaf('own', 250)), leaf('kline', 1280)));
  assert.deepEqual(sizesGone(before, 'own', at('tabs', 'below', 250)), [{ group: 'list', size: 200, vertical: true }]);
  const middle = dock(branch(800, branch(256, leaf('list', 200), leaf('own', 250), leaf('tabs', 350)), leaf('kline', 1280)));
  assert.deepEqual(sizesGone(middle, 'own', at('list', 'below', 250)), [{ group: 'list', size: 450, vertical: true }]);
  const two = dock(branch(800, branch(256, leaf('list', 400), leaf('own', 400)), leaf('kline', 1280)));
  assert.deepEqual(sizesGone(two, 'own', at('list', 'below', 400)), []);
});

test('放回去：原本多大就多大，從貼著的那一塊扣，別的不變', () => {
  const before = dock(branch(800, branch(256, leaf('list', 200), leaf('tabs', 600)), leaf('kline', 1280)));
  const end = dock(branch(800, branch(256, leaf('list', 200), leaf('tabs', 300), leaf('own', 300)), leaf('kline', 1280)));
  assert.deepEqual(sizesBack(before, end, 'own', at('tabs', 'below', 250)), [{ group: 'list', size: 200, vertical: true }, { group: 'tabs', size: 350, vertical: true }]);
  const middle = dock(branch(800, branch(256, leaf('list', 200), leaf('own', 300), leaf('tabs', 300)), leaf('kline', 1280)));
  assert.deepEqual(sizesBack(before, middle, 'own', at('tabs', 'above', 250)), [{ group: 'list', size: 200, vertical: true }, { group: 'own', size: 250, vertical: true }]);
});

test('放回去：只有兩塊、拿走時那一層併掉了，兩塊分這一層的大小；隔壁是一欄時設它底下的一塊', () => {
  const before = dock(branch(800, leaf('list', 256), leaf('kline', 1280)));
  const below = dock(branch(800, branch(256, leaf('list', 400), leaf('own', 400)), leaf('kline', 1280)));
  assert.deepEqual(sizesBack(before, below, 'own', at('list', 'below', 300)), [{ group: 'list', size: 500, vertical: true }]);
  const above = dock(branch(800, branch(256, leaf('own', 400), leaf('list', 400)), leaf('kline', 1280)));
  assert.deepEqual(sizesBack(before, above, 'own', at('list', 'above', 300)), [{ group: 'own', size: 300, vertical: true }]);
  const was = dock(branch(800, branch(256, leaf('list', 400), leaf('tabs', 400)), leaf('kline', 1280)));
  const now = dock(branch(800, branch(256, leaf('list', 400), leaf('tabs', 400)), leaf('own', 640), leaf('kline', 640)));
  assert.deepEqual(sizesBack(was, now, 'own', at('kline', 'left', 300)), [{ group: 'list', size: 256, vertical: false }, { group: 'own', size: 300, vertical: false }]);
});

test('存檔裡讀出來的位置：看不懂的當成沒記，看得懂的部分留著', () => {
  assert.deepEqual(readHome({ id: 'a', group: '3', index: 0, shown: 'b' }), { id: 'a', group: '3', index: 0, shown: 'b' });
  assert.deepEqual(readHome({ id: 'a', beside: { group: '3', direction: 'below', size: 264 } }), { id: 'a', beside: { group: '3', direction: 'below', size: 264 } });
  for (const raw of [undefined, null, 'a', 5, {}, { id: 5 }, { id: '' }]) assert.equal(readHome(raw), undefined);
  assert.deepEqual(readHome({ id: 'a', group: '3', index: -1 }), { id: 'a', group: '3', index: 0 });
  assert.deepEqual(readHome({ id: 'a', group: '3', index: '1' }), { id: 'a', group: '3', index: 0 });
  for (const beside of [5, null, { group: 3, direction: 'below', size: 5 }, { group: '3', direction: 'within', size: 5 }, { group: '3', direction: 'below', size: 0 }]) assert.deepEqual(readHome({ id: 'a', beside }), { id: 'a' });
});
