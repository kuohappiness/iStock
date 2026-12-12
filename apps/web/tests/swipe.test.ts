// 個股頁往右滑回自選股的判斷（src/layout/swipe.ts）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isBackSwipe } from '../src/layout/swipe.ts';

test('往右、大致水平、夠遠、夠快才算', () => {
  assert.equal(isBackSwipe(120, 10, 300), true);
  assert.equal(isBackSwipe(70, 34, 800), true);
  assert.equal(isBackSwipe(69, 0, 200), false, '不夠遠');
  assert.equal(isBackSwipe(-120, 0, 200), false, '往左');
  assert.equal(isBackSwipe(120, 60, 200), false, '斜著（上下超過左右的一半）是在捲頁面');
  assert.equal(isBackSwipe(120, -70, 200), false);
  assert.equal(isBackSwipe(200, 0, 801), false, '慢慢拖的不算');
});
