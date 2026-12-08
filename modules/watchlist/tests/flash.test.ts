// 自選股閃色的長短（第一批第 5 段）：樣式變數 --flash-duration 換成毫秒。打包會把 0.4s 壓成 .4s（審查的小 3）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flashMs } from '../src/index.ts';

test('閃色的長短：秒、毫秒、省略前面的 0；0 與讀不懂的是不閃；最多 5 秒', () => {
  assert.equal(flashMs('0.4s'), 400);
  assert.equal(flashMs('.4s'), 400);
  assert.equal(flashMs(' 0.4s '), 400);
  assert.equal(flashMs('300ms'), 300);
  assert.equal(flashMs('1s'), 1000);
  assert.equal(flashMs('0s'), 0);
  assert.equal(flashMs(''), 0);
  assert.equal(flashMs('fast'), 0);
  assert.equal(flashMs('60s'), 5000);
});
