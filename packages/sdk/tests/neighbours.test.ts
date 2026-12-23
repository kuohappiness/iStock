// 換上一檔、下一檔：頭尾接起來；不在清單裡或不到兩檔時沒有（手機的換檔列、iPad 收起自選股時 K 線的 ‹ ›）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { neighbours } from '../src/index.ts';

test('換檔：中間的上一檔、下一檔；第一檔的上一檔是最後一檔、最後一檔的下一檔是第一檔', () => {
  const order = ['S:A', 'S:B', 'S:C'];
  assert.deepEqual(neighbours(order, 'S:B'), { prev: 'S:A', next: 'S:C', index: 2, total: 3 });
  assert.deepEqual(neighbours(order, 'S:A'), { prev: 'S:C', next: 'S:B', index: 1, total: 3 });
  assert.deepEqual(neighbours(order, 'S:C'), { prev: 'S:B', next: 'S:A', index: 3, total: 3 });
  assert.deepEqual(neighbours(['S:A', 'S:B'], 'S:A'), { prev: 'S:B', next: 'S:B', index: 1, total: 2 });
});

test('換檔：不在清單裡、還沒選、只有一檔時沒有換檔列', () => {
  assert.equal(neighbours(['S:A', 'S:B'], 'S:Z'), undefined);
  assert.equal(neighbours(['S:A', 'S:B'], undefined), undefined);
  assert.equal(neighbours(['S:A'], 'S:A'), undefined);
  assert.equal(neighbours([], 'S:A'), undefined);
});
