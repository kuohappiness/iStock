// 手機自選股頁的群組列（docs/plans/ui-design.md〈手機版（談定的樣子）〉自選股頁）：放開手指換不換組、小圓點畫哪幾個。
// 畫面上的拖動、換組在 apps/web/e2e/phone-watchlist.e2e.ts。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dotWindow, swipeOutcome } from '../src/group-row.ts';

test('放開時：拖過 3 成或夠快才換，往左是下一組、往右是上一組；沒有那一組就彈回', () => {
  // 寬 390：3 成是 117
  assert.equal(swipeOutcome(-117, 0, 390, true, true), 1);
  assert.equal(swipeOutcome(117, 0, 390, true, true), -1);
  assert.equal(swipeOutcome(-116, 0, 390, true, true), 0, '差一點：彈回');
  assert.equal(swipeOutcome(-40, -0.6, 390, true, true), 1, '拖得短但夠快');
  assert.equal(swipeOutcome(-40, 0.6, 390, true, true), 0, '最後往回甩：不算快');
  assert.equal(swipeOutcome(-200, 0, 390, true, false), 0, '最後一組往左：不繞回第一組');
  assert.equal(swipeOutcome(200, 0, 390, false, true), 0, '第一組往右：不繞到最後一組');
  assert.equal(swipeOutcome(0, 0, 390, true, true), 0);
});

test('小圓點：9 組以內全畫；多了只畫目前那一組附近的 9 個，頭尾不超出', () => {
  assert.deepEqual(dotWindow(4, 2), { from: 0, to: 4 });
  assert.deepEqual(dotWindow(9, 8), { from: 0, to: 9 });
  assert.deepEqual(dotWindow(20, 0), { from: 0, to: 9 });
  assert.deepEqual(dotWindow(20, 10), { from: 6, to: 15 });
  assert.deepEqual(dotWindow(20, 19), { from: 11, to: 20 });
});
