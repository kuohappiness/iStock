// 畫面上寫的代號與量那一格（src/display.ts）：預期值是手寫的字面值。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatQuoteVolume, formatYi, shownSymbol } from '../src/index.ts';
import type { InstrumentId } from '../src/index.ts';

test('shownSymbol：有商品資料照 symbol（指數 TAIEX），沒有或空的退回代碼冒號後面那段', () => {
  const id = 'SIM:IX0001' as InstrumentId;
  assert.equal(shownSymbol(id, { symbol: 'TAIEX' }), 'TAIEX');
  assert.equal(shownSymbol(id, undefined), 'IX0001');
  assert.equal(shownSymbol(id, { symbol: '' }), 'IX0001');
  // 看不懂的代碼不丟例外，照原樣寫
  assert.equal(shownSymbol('garbage' as InstrumentId, undefined), 'garbage');
  assert.equal(shownSymbol('SIM:' as InstrumentId, undefined), 'SIM:');
});

test('成交金額寫成億（大盤指數的量欄）：100 億以上整數、以下一位小數、千分位；沒有是 —', () => {
  assert.equal(formatYi(345_678_000_000), '3,457億');
  assert.equal(formatYi(1_234_000_000), '12.3億');
  assert.equal(formatYi(0), '0.0億');
  assert.equal(formatYi(65_432_000_000), '654億', '櫃買常見的 100～1,000 億');
  assert.equal(formatYi(9_996_000_000), '100億', '進位到 100 億寫整數');
  assert.equal(formatYi(9_994_000_000), '99.9億');
  assert.equal(formatYi(345_678_000_000, false), '3,457');
  assert.equal(formatYi(undefined), '—');
});

test('量那一格：指數寫成交金額（億），股票寫張', () => {
  assert.equal(formatQuoteVolume({ volume: 1_234_000, turnover: 999_000_000_000 }), '1,234');
  assert.equal(formatQuoteVolume({ volume: 1_234_000, turnover: 123_400_000_000, index: true }), '1,234億');
  assert.equal(formatQuoteVolume({ volume: 1_234_000, index: true }), '—');
  assert.equal(formatQuoteVolume(undefined), '—');
});
