// 個股頁往右滑回自選股、在價格那一塊左右滑換檔的判斷（src/layout/swipe.ts；換檔是草稿 P10）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EDGE_PX, fromEdge, isBackSwipe, releaseGoesBack, releaseSwitches, swipeStart, switchStart } from '../src/layout/swipe.ts';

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

test('P10 回自選股只從左邊緣起手：28px 以內算，再進來一點就不算（價格那一塊中間往右滑是換上一檔）', () => {
  assert.equal(EDGE_PX, 28);
  assert.equal(fromEdge(0), true);
  assert.equal(fromEdge(28), true);
  assert.equal(fromEdge(29), false);
  assert.equal(fromEdge(60), false);
});

test('P10 換檔的起手：動不到 10px 分不出來；大致水平（往左往右都算）是換檔，斜 45 度以上是上下捲', () => {
  assert.equal(switchStart(6, 4), undefined);
  assert.equal(switchStart(-12, 3), 'switch');
  assert.equal(switchStart(12, 3), 'switch');
  assert.equal(switchStart(-12, 12), 'other');
  assert.equal(switchStart(2, -15), 'other');
});

test('P10 換檔的放開：往左是下一檔、往右是上一檔；快速一撥或拖過寬度 3 成才換，拖一點點彈回', () => {
  assert.equal(releaseSwitches(-100, 0, 200, 390), 'next', '往左快速一撥');
  assert.equal(releaseSwitches(100, 0, 200, 390), 'prev', '往右快速一撥');
  assert.equal(releaseSwitches(-117, 0, 2000, 390), 'next', '390 的 3 成是 117');
  assert.equal(releaseSwitches(-116, 0, 2000, 390), undefined);
  assert.equal(releaseSwitches(40, 0, 100, 390), undefined, '拖一點點');
  assert.equal(releaseSwitches(-100, 60, 200, 390), undefined, '斜著的一撥不算');
});
