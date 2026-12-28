// 今日走勢接上之前在哪裡、放回去時每一塊多大（layout/home.ts）：版面的 JSON 與預期值都是寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placeOf, readHome, restoreInner, sizesBack, sizesGone } from '../src/layout/home.ts';

const leaf = (id: string, size: number) => ({ type: 'leaf', size, data: { id, views: [id] } });
const branch = (size: number, ...data: object[]) => ({ type: 'branch', size, data });
/** 最外層左右排：左欄（上自選股、下分頁）、右邊 K 線。 */
const dock = (root: object, orientation = 'HORIZONTAL') => ({ grid: { root, orientation } });

test('自己一塊時貼著誰：先看左邊（上面），沒有再看右邊（下面）；隔壁又分成好幾塊時記整個版面的那一邊', () => {
  const beside = dock(branch(800, branch(256, leaf('list', 300), leaf('own', 200), leaf('tabs', 300)), leaf('kline', 1280)));
  assert.deepEqual(placeOf(beside, 'own').beside, { group: 'list', direction: 'below', size: 200 });
  assert.deepEqual(placeOf(beside, 'list').beside, { group: 'own', direction: 'above', size: 300 });
  assert.deepEqual(placeOf(beside, 'none'), {});
  const column = dock(branch(800, branch(256, leaf('list', 400), leaf('tabs', 400)), leaf('own', 300), leaf('kline', 980)));
  assert.deepEqual(placeOf(column, 'own').beside, { group: 'kline', direction: 'left', size: 300 });
  const last = dock(branch(1536, leaf('kline', 500), branch(300, leaf('list', 700), leaf('tabs', 836))), 'VERTICAL');
  assert.deepEqual(placeOf(last, 'kline'), { edge: { direction: 'above', size: 500 } });
  assert.deepEqual(placeOf(undefined, 'own'), {});
});

test('拿走：位置給貼著的那一塊，別的不變（最後一塊吃剩下的，不列）；只有兩塊時不用設', () => {
  const before = dock(branch(800, branch(256, leaf('list', 200), leaf('tabs', 350), leaf('own', 250)), leaf('kline', 1280)));
  assert.deepEqual(sizesGone(before, 'own'), [{ group: 'list', size: 200, vertical: true }]);
  const middle = dock(branch(800, branch(256, leaf('list', 200), leaf('own', 250), leaf('tabs', 350)), leaf('kline', 1280)));
  assert.deepEqual(sizesGone(middle, 'own'), [{ group: 'list', size: 450, vertical: true }]);
  const two = dock(branch(800, branch(256, leaf('list', 400), leaf('own', 400)), leaf('kline', 1280)));
  assert.deepEqual(sizesGone(two, 'own'), []);
});

test('放回去：原本多大就多大，從貼著的那一塊扣，別的不變', () => {
  const before = dock(branch(800, branch(256, leaf('list', 200), leaf('tabs', 600)), leaf('kline', 1280)));
  const end = dock(branch(800, branch(256, leaf('list', 200), leaf('tabs', 300), leaf('own', 300)), leaf('kline', 1280)));
  assert.deepEqual(sizesBack(before, end, 'own', { direction: 'below', size: 250 }, 'tabs'), [{ group: 'list', size: 200, vertical: true }, { group: 'tabs', size: 350, vertical: true }]);
  const middle = dock(branch(800, branch(256, leaf('list', 200), leaf('own', 300), leaf('tabs', 300)), leaf('kline', 1280)));
  assert.deepEqual(sizesBack(before, middle, 'own', { direction: 'above', size: 250 }, 'tabs'), [{ group: 'list', size: 200, vertical: true }, { group: 'own', size: 250, vertical: true }]);
});

test('放回去：只有兩塊、拿走時那一層併掉了，兩塊分這一層的大小；隔壁是一欄時設它底下的一塊', () => {
  const before = dock(branch(800, leaf('list', 256), leaf('kline', 1280)));
  const below = dock(branch(800, branch(256, leaf('list', 400), leaf('own', 400)), leaf('kline', 1280)));
  assert.deepEqual(sizesBack(before, below, 'own', { direction: 'below', size: 300 }, 'list'), [{ group: 'list', size: 500, vertical: true }]);
  const above = dock(branch(800, branch(256, leaf('own', 400), leaf('list', 400)), leaf('kline', 1280)));
  assert.deepEqual(sizesBack(before, above, 'own', { direction: 'above', size: 300 }, 'list'), [{ group: 'own', size: 300, vertical: true }]);
  const was = dock(branch(800, branch(256, leaf('list', 400), leaf('tabs', 400)), leaf('kline', 1280)));
  const now = dock(branch(800, branch(256, leaf('list', 400), leaf('tabs', 400)), leaf('own', 640), leaf('kline', 640)));
  assert.deepEqual(sizesBack(was, now, 'own', { direction: 'left', size: 300 }, 'kline'), [{ group: 'list', size: 256, vertical: false }, { group: 'own', size: 300, vertical: false }]);
});

test('存檔裡讀出來的位置：看不懂的當成沒記，看得懂的部分留著', () => {
  assert.deepEqual(readHome({ id: 'a', group: '3', index: 0, shown: 'b' }), { id: 'a', group: '3', index: 0, shown: 'b' });
  assert.deepEqual(readHome({ id: 'a', beside: { group: '3', direction: 'below', size: 264 } }), { id: 'a', beside: { group: '3', direction: 'below', size: 264 } });
  for (const raw of [undefined, null, 'a', 5, {}, { id: 5 }, { id: '' }]) assert.equal(readHome(raw), undefined);
  assert.deepEqual(readHome({ id: 'a', edge: { direction: 'left', size: 264 } }), { id: 'a', edge: { direction: 'left', size: 264 } });
  assert.deepEqual(readHome({ id: 'a', edge: { direction: 'within', size: 264 } }), { id: 'a' });
  assert.deepEqual(readHome({ id: 'a', group: '3', index: -1 }), { id: 'a', group: '3', index: 0 });
  assert.deepEqual(readHome({ id: 'a', group: '3', index: '1' }), { id: 'a', group: '3', index: 0 });
  for (const beside of [5, null, { group: 3, direction: 'below', size: 5 }, { group: '3', direction: 'within', size: 5 }, { group: '3', direction: 'below', size: 0 }]) assert.deepEqual(readHome({ id: 'a', beside }), { id: 'a' });
});

test('隔壁又分成好幾塊：在整個版面的頭尾記那一邊，在中間或裡面那一層不記；拿走時別塊的大小照樣不變', () => {
  const side = branch(256, leaf('list', 400), leaf('tabs', 400));
  const charts = branch(1000, leaf('k1', 400), leaf('k2', 400));
  const first = dock(branch(800, leaf('own', 280), side, charts));
  assert.deepEqual(placeOf(first, 'own'), { edge: { direction: 'left', size: 280 } });
  assert.deepEqual(sizesGone(first, 'own'), [{ group: 'list', size: 536, vertical: false }]);
  const last = dock(branch(800, side, charts, leaf('own', 280)));
  assert.deepEqual(placeOf(last, 'own'), { edge: { direction: 'right', size: 280 } });
  assert.deepEqual(sizesGone(last, 'own'), [{ group: 'list', size: 256, vertical: false }]);
  const bottom = dock(branch(1536, branch(500, leaf('list', 700), leaf('kline', 836)), leaf('own', 300)), 'VERTICAL');
  assert.deepEqual(placeOf(bottom, 'own'), { edge: { direction: 'below', size: 300 } });
  const middle = dock(branch(800, side, leaf('own', 280), charts));
  assert.deepEqual(placeOf(middle, 'own'), {});
  assert.deepEqual(sizesGone(middle, 'own'), [{ group: 'list', size: 536, vertical: false }]);
  const inner = dock(branch(800, branch(256, leaf('own', 300), branch(500, leaf('list', 128), leaf('tabs', 128))), leaf('kline', 1280)));
  assert.deepEqual(placeOf(inner, 'own'), {});
});

test('放回整個版面的頭尾：佔原本那麼大，從隔壁那一欄扣；拿走後只剩一欄時兩欄分全部；那一層對不上就不設', () => {
  const side = (size: number) => branch(size, leaf('list', 400), leaf('tabs', 400));
  const charts = (size: number) => branch(size, leaf('k1', 400), leaf('k2', 400));
  const before = dock(branch(800, side(256), charts(1280)));
  const right = dock(branch(800, side(512), charts(512), leaf('own', 512)));
  assert.deepEqual(sizesBack(before, right, 'own', { direction: 'right', size: 280 }), [{ group: 'list', size: 256, vertical: false }, { group: 'k1', size: 1000, vertical: false }]);
  const left = dock(branch(800, leaf('own', 512), side(512), charts(512)));
  assert.deepEqual(sizesBack(dock(branch(800, side(536), charts(1000))), left, 'own', { direction: 'left', size: 280 }), [{ group: 'own', size: 280, vertical: false }, { group: 'list', size: 256, vertical: false }]);
  const one = dock(branch(1536, leaf('list', 400), leaf('kline', 400)), 'VERTICAL');
  assert.deepEqual(sizesBack(one, dock(branch(800, leaf('own', 768), branch(768, leaf('list', 400), leaf('kline', 400)))), 'own', { direction: 'left', size: 300 }), [{ group: 'own', size: 300, vertical: false }]);
  assert.deepEqual(sizesBack(one, right, 'own', { direction: 'right', size: 280 }), []);
});

const four = (size: number) => branch(size, branch(400, leaf('k1', size / 2), leaf('k2', size / 2)), branch(400, leaf('k3', size / 2), leaf('k4', size / 2)));

test('隔壁是 2×2（底下沒有直接一塊，設不了它的大小）：最後一塊也設，不會停在一樣大', () => {
  const side = (size: number) => branch(size, leaf('list', 400), leaf('tabs', 400));
  const before = dock(branch(800, side(256), four(1280)));
  const right = dock(branch(800, side(512), four(512), leaf('own', 512)));
  assert.deepEqual(sizesBack(before, right, 'own', { direction: 'right', size: 280 }), [{ group: 'list', size: 256, vertical: false }, { group: 'own', size: 280, vertical: false }]);
  assert.deepEqual(sizesGone(dock(branch(800, four(1000), side(256), leaf('own', 280))), 'own'), [{ group: 'list', size: 536, vertical: false }]);
});

test('裡面的每一層照之前的比例設回去：外層先、裡面後；差不到 1 點、多了一塊的那一層不動', () => {
  const row = (size: number, a: number, b: number) => branch(size, leaf('k1', 400), branch(400, leaf('k2', a), leaf('k3', b)));
  const before = dock(branch(800, leaf('list', 256), row(1280, 768, 512)));
  const run = (after: object) => { const calls: object[] = []; restoreInner(before, () => after, (x) => calls.push(x)); return calls; };
  // 放回一塊 280 之後：最外層多一塊、不管；上下那一層沒變；左右那一層被壓過，照 768：512 的比例分 1000
  assert.deepEqual(run(dock(branch(800, leaf('list', 256), row(1000, 412, 588), leaf('own', 280)))), [[{ group: 'k2', size: 600, vertical: false }]]);
  assert.deepEqual(run(dock(branch(800, leaf('list', 256), row(1000, 600.4, 399.6), leaf('own', 280)))), []);
  assert.deepEqual(run({}), []);
});
