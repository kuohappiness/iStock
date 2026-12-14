// 電腦版頂端的搜尋框：設定裡可以藏起來，預設藏（使用者 2026-12-14）；只有觸控的裝置（按不了 Ctrl+K）預設顯示。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { searchShownFrom } from '../src/top-prefs.ts';

test('沒存過：有滑鼠的預設不顯示，只有觸控的預設顯示', () => {
  assert.equal(searchShownFrom(null, false), false);
  assert.equal(searchShownFrom(null, true), true);
});

test('存過就照存的：1 顯示、0 不顯示，和裝置無關；看不懂的值照預設', () => {
  assert.equal(searchShownFrom('1', false), true);
  assert.equal(searchShownFrom('0', true), false);
  assert.equal(searchShownFrom('yes', false), false);
  assert.equal(searchShownFrom('yes', true), true);
});
