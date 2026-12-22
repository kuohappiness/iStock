// 今日走勢拖離 K 線時落在哪裡（docs/tasks/desktop-layout.md 第 6 段）：預期值都是寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dropDirection, dropRect } from '../src/layout/drop.ts';

const R = { left: 100, top: 50, right: 500, bottom: 480 };

test('靠哪一邊（兩成以內）就並排在哪一邊，中間與分頁列是疊成分頁', () => {
  assert.equal(dropDirection(R, 110, 280, 30), 'left');
  assert.equal(dropDirection(R, 490, 280, 30), 'right');
  assert.equal(dropDirection(R, 300, 90, 30), 'above');
  assert.equal(dropDirection(R, 300, 470, 30), 'below');
  assert.equal(dropDirection(R, 300, 280, 30), 'within');
  assert.equal(dropDirection(R, 105, 60, 30), 'within', '分頁列上一律疊成分頁');
  assert.equal(dropDirection(R, 178, 280, 30), 'left');
  assert.equal(dropDirection(R, 182, 280, 30), 'within');
});

test('落點亮的範圍：並排是那一半，疊成分頁是整塊', () => {
  assert.deepEqual(dropRect(R, 'left'), { ...R, right: 300 });
  assert.deepEqual(dropRect(R, 'right'), { ...R, left: 300 });
  assert.deepEqual(dropRect(R, 'above'), { ...R, bottom: 265 });
  assert.deepEqual(dropRect(R, 'below'), { ...R, top: 265 });
  assert.deepEqual(dropRect(R, 'within'), R);
});
