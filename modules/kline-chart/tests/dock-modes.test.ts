// 今日走勢接在哪些週期（dock-modes.ts，使用者 2026-12-28）：預設只有日與還原日。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readDockModes } from '../src/dock-modes.ts';
import { modeFromKey } from '../src/index.ts';

const read = (raw: unknown) => readDockModes(raw, (k) => modeFromKey(k) !== undefined);

test('沒存過、存壞了用預設（日、還原日）；全部不勾照存的；看不懂的週期拿掉，自訂的分鐘留著', () => {
  assert.deepEqual(read(undefined), ['1d', '1d+adj']);
  assert.deepEqual(read('1d'), ['1d', '1d+adj']);
  assert.deepEqual(read([]), []);
  assert.deepEqual(read(['5m', '7m', '1y', 3, '1w+adj']), ['5m', '7m', '1w+adj']);
});
