// 面板放不放得進這一檔（src/layout/applies.ts，D-011）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appliesTo } from '../src/layout/applies.ts';

test('hideFor 寫了的種類放不進；沒寫、種類還不知道的放得進', () => {
  assert.equal(appliesTo(['index'], 'index'), false);
  assert.equal(appliesTo(['index'], 'stock'), true);
  assert.equal(appliesTo(['index'], undefined), true, '商品清單還沒拿到');
  assert.equal(appliesTo(undefined, 'index'), true, '說明書沒寫 hideFor');
});
