// 文字註記存之前的整理（畫線第 5 段，modules/drawing/src/core/text.ts；backlog 畫線第 1 段 S7）：
// Windows 貼上的 \r\n、Tab 換掉，其他控制字元拿掉，最多 200 字；整理過的一定過格式檢查。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkDrawing } from '@istock/sdk';
import { cleanText } from '../src/core/text.ts';

const line = (text: string) => ({
  type: 'annotation', v: 0, id: 'a'.repeat(32), instrument: 'SIM:9101', kind: 'text', basis: 'raw', points: [{ t: 1, p: 100 }],
  style: { color: 'c2', width: 1, dash: 'solid' }, intervals: 'all', locked: false, hidden: false, revision: 0, updatedAt: 0, text,
});

test('\\r\\n、\\r 換成 \\n，Tab 換成空白，其他控制字元拿掉，頭尾空白去掉；整理過的過格式檢查', () => {
  const out = cleanText('  第一行\r\n第二行\r第三行\t有 Tab\u0007\u2028  ');
  assert.equal(out, '第一行\n第二行\n第三行 有 Tab');
  assert.ok(checkDrawing(line(out)).ok);
  assert.equal(checkDrawing(line('a\r\nb')).ok, false, '沒整理的 \\r\\n 格式不收（所以要整理）');
});

test('超過 200 字截到 200 字（中文、表情符號都算一個字）；只有空白的變成空的', () => {
  const out = cleanText('字'.repeat(150) + '😀'.repeat(80));
  assert.equal([...out].length, 200);
  assert.ok(checkDrawing(line(out)).ok);
  assert.equal(cleanText(' \t\r\n '), '');
  // 落單的半個表情符號拿掉（不然格式檢查擋下）
  assert.equal(cleanText('a\uD83Db'), 'ab');
});
