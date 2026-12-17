// 圖面的橫軸（畫線第 3 段，src/slot-map.ts）：圖層的「第幾根」與圖表的邏輯座標。兩張同步時有空格（別檔有、這一檔沒有的時間）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slotMap } from '../src/slot-map.ts';

test('沒有空格：第幾根就是第幾格（含小數、已載入的以前與以後）', () => {
  for (const m of [slotMap(undefined), slotMap([]), slotMap([0, 1, 2, 3])]) {
    for (const s of [-3.25, -0.5, 0, 0.49, 1.5, 2.75, 9]) {
      assert.equal(m.toLogical(s), s);
      assert.equal(m.toSlot(s), s);
    }
  }
});

test('有空格：自己的第 i 根在圖上第 logicals[i] 格，一根裡面照比例，空格縮成下一根的左緣', () => {
  // 自己 4 根，圖上 7 格：第 1 根前面空 1 格、第 3 根前面空 2 格
  const m = slotMap([0, 2, 3, 6]);
  assert.deepEqual([0, 1, 2, 3].map((i) => m.toLogical(i)), [0, 2, 3, 6]);
  assert.equal(m.toLogical(1.25), 2.25);
  assert.equal(m.toLogical(0.75), 1.75); // 第 1 根的左邊四分之一
  // slotView 把兩根之間沒有 K 棒的時間放在 i + 0.5：對到下一根的左緣
  assert.equal(m.toLogical(2.5), 5.5);
  // 以前、以後照一格一根
  assert.equal(m.toLogical(-2), -2);
  assert.equal(m.toLogical(5), 8);
  // 反過來
  assert.equal(m.toSlot(2.25), 1.25);
  assert.equal(m.toSlot(6), 3);
  assert.equal(m.toSlot(8), 5);
  assert.equal(m.toSlot(-2), -2);
  // 空格裡（第 4、5 格是別檔的時間）：落在左邊那一根的右緣
  assert.equal(m.toSlot(4), 2.5);
  assert.equal(m.toSlot(5.4), 2.5);
  assert.equal(m.toSlot(1), 0.5);
});

test('有空格：toSlot(toLogical(s)) 回到 s（落在一根裡面或空格的那一點）', () => {
  const m = slotMap([1, 2, 5, 9, 10]);
  for (let s = -3; s <= 7; s += 0.125) assert.equal(m.toSlot(m.toLogical(s)), s, `slot ${s}`);
});
