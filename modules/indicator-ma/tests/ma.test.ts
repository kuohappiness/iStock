// 5-5 均線：一串寫死的 K 棒算出寫死的均線，前面算不出來的是 NaN（裝置那一半在網頁的測試裡比逐位元相同）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeMa, indicators } from '../src/index.ts';

const series = (close: number[]) => {
  const f = (values: number[]) => Float64Array.from(values);
  return { start: f(close.map((_, i) => i)), open: f(close), high: f(close), low: f(close), close: f(close), volume: f(close.map(() => 1)) };
};

test('5-5 均線：3 根的平均，前 2 根是 NaN', () => {
  const { ma } = computeMa(series([10, 11, 12, 13, 20, 1.5]), { period: 3 });
  assert.equal(ma!.length, 6);
  assert.ok(Number.isNaN(ma![0]!) && Number.isNaN(ma![1]!));
  assert.deepEqual([...ma!.subarray(2)], [11, 12, 15, 11.5]);
});

test('5-5 均線：不給根數用預設的 20；根數比資料多時全部是 NaN；不合理的根數用預設值', () => {
  const close = Array.from({ length: 21 }, (_, i) => i + 1);
  const { ma } = computeMa(series(close), {});
  assert.ok([...ma!.subarray(0, 19)].every(Number.isNaN));
  assert.deepEqual([...ma!.subarray(19)], [10.5, 11.5]);
  assert.ok([...computeMa(series([1, 2]), { period: 5 }).ma!].every(Number.isNaN));
  assert.deepEqual([...computeMa(series(close), { period: 0 }).ma!.subarray(19)], [10.5, 11.5]);
});

test('進入點用說明書的 id 匯出', () => {
  assert.equal(indicators.ma, computeMa);
});
