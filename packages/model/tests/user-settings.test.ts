// 跟著人走的設定（docs/tasks/ma-lines.md 3.8）：鍵的寫法、值的大小與數量上限。預期值是寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkUserSetting, USER_SETTING_LIMITS } from '../src/user-settings.ts';

test('鍵要寫成「模組 id/名稱」', () => {
  for (const key of ['istock.kline-chart/lines.1d', 'istock.kline-chart/lines.5m', 'x/a', 'my.mod/A_b-1.2']) assert.equal(checkUserSetting(key, 1), undefined, key);
  for (const key of ['', 'lines', '/lines', 'istock.kline-chart/', 'Istock/x', 'istock/x/y', 'istock/x y', `istock/${'a'.repeat(65)}`, 'istock/中文']) {
    assert.equal(checkUserSetting(key, 1), 'badKey', key);
  }
});

test('值：可以寫成 JSON、不超過上限；null 是刪掉', () => {
  assert.equal(checkUserSetting('a/b', [{ indicator: 'ma', params: { period: 20 } }]), undefined);
  assert.equal(checkUserSetting('a/b', null), undefined);
  assert.equal(checkUserSetting('a/b', undefined), 'badValue');
  assert.equal(checkUserSetting('a/b', Number.NaN), 'badValue');
  assert.equal(checkUserSetting('a/b', () => 1), 'badValue');
  assert.equal(USER_SETTING_LIMITS.valueBytes, 16384);
  assert.equal(checkUserSetting('a/b', 'x'.repeat(16382)), undefined, '加上引號剛好 16384 位元組');
  assert.equal(checkUserSetting('a/b', 'x'.repeat(16383)), 'tooLarge');
  assert.equal(checkUserSetting('a/b', '中'.repeat(5461)), 'tooLarge', '照 UTF-8 的位元組算（5461 × 3 + 2 = 16385）');
  assert.equal(USER_SETTING_LIMITS.keys, 200);
});

test('鍵最長 128 字、值最多 32 層（太深的傳不過執行緒之間）', () => {
  const longModule = `${'a'.repeat(126)}/b`;
  assert.equal(longModule.length, 128);
  assert.equal(checkUserSetting(longModule, 1), undefined);
  assert.equal(checkUserSetting(`a${longModule}`, 1), 'badKey');
  const nest = (n: number) => { let v: unknown = 1; for (let i = 0; i < n; i++) v = [v]; return v; };
  assert.equal(checkUserSetting('a/b', nest(32)), undefined, '32 層');
  assert.equal(checkUserSetting('a/b', nest(33)), 'tooLarge', '33 層');
  assert.equal(checkUserSetting('a/b', nest(3000)), 'tooLarge', '幾千層（不到 16 KB）');
  assert.equal(checkUserSetting('a/b', { a: { b: { c: 1 } } }), undefined);
});
