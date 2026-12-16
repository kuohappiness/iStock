// 畫面上寫的代號（src/display.ts 的 shownSymbol）：預期值是手寫的字面值。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shownSymbol } from '../src/index.ts';
import type { InstrumentId } from '../src/index.ts';

test('shownSymbol：有商品資料照 symbol（指數 TAIEX），沒有或空的退回代碼冒號後面那段', () => {
  const id = 'SIM:IX0001' as InstrumentId;
  assert.equal(shownSymbol(id, { symbol: 'TAIEX' }), 'TAIEX');
  assert.equal(shownSymbol(id, undefined), 'IX0001');
  assert.equal(shownSymbol(id, { symbol: '' }), 'IX0001');
});
