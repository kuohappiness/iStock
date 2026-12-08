// 指標的暖機根數（docs/tasks/ma-lines.md 3.5）：說明書的 warmup 是參數的算式，例如 period - 1、slow + signal、period * 5。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { warmupBars } from '../src/indicator.ts';

test('MA-4 暖機：照參數算出根數', () => {
  assert.equal(warmupBars('period - 1', { period: 20 }), 19);
  assert.equal(warmupBars('period * 5', { period: 169 }), 845);
  assert.equal(warmupBars('slow + signal', { fast: 12, slow: 26, signal: 9 }), 35);
  assert.equal(warmupBars('(fast + slow) * 2 - 1', { fast: 12, slow: 26 }), 75);
  assert.equal(warmupBars('7', {}), 7);
  assert.equal(warmupBars('period / 2', { period: 5 }), 3); // 不是整數就往上取整
});

test('MA-4 暖機：看不懂的算式、沒有的參數、負的，都當 0', () => {
  for (const expr of ['period -', 'period ** 2', 'nope + 1', 'period; 1', '', '(period', 'period)', 'Math.max(1)']) {
    assert.equal(warmupBars(expr, { period: 20 }), 0, expr);
  }
  assert.equal(warmupBars('period', { period: 'x' }), 0);
  assert.equal(warmupBars('1 - period', { period: 20 }), 0);
});
