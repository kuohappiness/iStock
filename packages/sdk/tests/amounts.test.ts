// 帳務的數字寫成字、遮住（docs/tasks/accounting.md 第 3 段 3b 第 4、5 點）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { amountText, MASKED, ratioText } from '../src/amounts.ts';

test('股數、均價、市值、損益的寫法', () => {
  const t = amountText({ masked: () => false });
  assert.deepEqual([t.quantity(1000), t.price(552_300_000, 6), t.price(1_234_567_000, 6), t.money(2_079_000), t.gain(126_500), t.gain(-3900), t.gain(0), t.gain(-0.4), t.gain(0.4), t.money(-1200)],
    ['1,000', '552.30', '1,234.57', '2,079,000', '+126,500', '-3,900', '0', '0', '0', '-1,200']);
});

test('遮住：不管幾位數、正負都一樣長；切換時馬上照新的', () => {
  let on = true;
  const t = amountText({ masked: () => on });
  const all = () => [t.quantity(1), t.quantity(9_999_999), t.price(1, 6), t.money(12), t.gain(-5), t.gain(0), t.gain(99_999_999)];
  assert.deepEqual(new Set(all()), new Set([MASKED]));
  on = false;
  assert.ok(!all().includes(MASKED));
});

test('百分比不遮；四捨五入到 0 的不寫正負', () => {
  assert.deepEqual([ratioText(0.0642), ratioText(-0.048), ratioText(0), ratioText(-0.00001)], ['+6.42%', '-4.80%', '0.00%', '0.00%']);
});
