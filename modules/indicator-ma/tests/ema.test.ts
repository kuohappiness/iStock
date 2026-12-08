// MA-1 指數均線：第 N 根是前 N 根的簡單平均，之後每根是 α × 收盤價 + (1 − α) × 前一根，α = 2 / (N + 1)；前 N − 1 根是 NaN
//（docs/tasks/ma-lines.md 3.4）。預期值是手算的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeEma, indicators } from '../src/index.ts';

const series = (close: number[]) => {
  const f = (values: number[]) => Float64Array.from(values);
  return { start: f(close.map((_, i) => i)), open: f(close), high: f(close), low: f(close), close: f(close), volume: f(close.map(() => 1)) };
};

test('MA-1 指數均線：3 根（α = 0.5），從第 3 根的簡單平均起算', () => {
  const { ema } = computeEma(series([1, 2, 3, 4, 5, 1]), { period: 3 });
  assert.equal(ema!.length, 6);
  assert.ok(Number.isNaN(ema![0]!) && Number.isNaN(ema![1]!));
  assert.deepEqual([...ema!.subarray(2)], [2, 3, 4, 2.5]);
});

test('MA-1 指數均線：4 根（α = 0.4）', () => {
  const { ema } = computeEma(series([10, 20, 30, 40, 50, 10]), { period: 4 });
  assert.ok([...ema!.subarray(0, 3)].every(Number.isNaN));
  assert.deepEqual([...ema!.subarray(3)], [25, 35, 25]);
});

test('MA-1 指數均線：1 根就是收盤價；根數比資料多時全部是 NaN；不合理的根數用預設的 20', () => {
  assert.deepEqual([...computeEma(series([3, 7, 5]), { period: 1 }).ema!], [3, 7, 5]);
  assert.ok([...computeEma(series([1, 2]), { period: 5 }).ema!].every(Number.isNaN));
  const close = Array.from({ length: 21 }, (_, i) => i + 1);
  const fallback = computeEma(series(close), { period: 401 }).ema!;
  assert.ok([...fallback.subarray(0, 19)].every(Number.isNaN));
  assert.equal(fallback[19], 10.5);
});

test('進入點用說明書的 id 匯出 ema', () => {
  assert.equal(indicators.ema, computeEma);
});
