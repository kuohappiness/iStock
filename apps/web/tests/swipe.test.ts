// 個股頁往右滑回自選股的判斷（src/layout/swipe.ts）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isBackSwipe, releaseGoesBack, swipeStart } from '../src/layout/swipe.ts';

test('手指剛開始動：動不到 10px 還分不出來；往右、大致水平才是往右滑，上下捲、往左都不是', () => {
  assert.equal(swipeStart(5, 5), undefined);
  assert.equal(swipeStart(12, 3), 'back');
  assert.equal(swipeStart(12, 11), 'back');
  assert.equal(swipeStart(12, 12), 'other', '斜 45 度以上算上下捲');
  assert.equal(swipeStart(3, 20), 'other');
  assert.equal(swipeStart(-15, 0), 'other');
});

test('快速一撥：往右、大致水平、夠遠、夠快才算', () => {
  assert.equal(isBackSwipe(120, 10, 300), true);
  assert.equal(isBackSwipe(70, 34, 800), true);
  assert.equal(isBackSwipe(69, 0, 200), false, '不夠遠');
  assert.equal(isBackSwipe(-120, 0, 200), false, '往左');
  assert.equal(isBackSwipe(120, 60, 200), false, '斜著（上下超過左右的一半）是在捲頁面');
  assert.equal(isBackSwipe(200, 0, 801), false, '慢慢拖的不算一撥');
});

test('放開時：快速一撥，或慢慢拖過畫面寬度的 4 成，都回去；拖一點點放開就留在原頁', () => {
  assert.equal(releaseGoesBack(100, 0, 200, 390), true);
  assert.equal(releaseGoesBack(160, 0, 2000, 390), true, '390 的 4 成是 156');
  assert.equal(releaseGoesBack(150, 0, 2000, 390), false);
  assert.equal(releaseGoesBack(40, 0, 100, 390), false);
});
