// 收集時伺服器停頓多久、停在哪一步（src/accounting/pauses.ts）。時鐘是假的：機器慢也不會多數。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { watchPauses } from '../src/accounting/pauses.ts';

test('停頓算在當時的那一步：同步做完馬上換步驟的，也算在前一步；停下來以前的也算；200 毫秒以內不數', () => {
  let now = 1000;
  const pauses = watchPauses(() => now);
  now += 300;
  pauses.step('verify');
  now += 1500;
  pauses.step('spawn');
  now += 200;
  pauses.step('close');
  now += 201;
  pauses.stop();
  assert.deepEqual(pauses.seen, { max: 1500, at: 'verify', long: { prepare: 1, verify: 1, close: 1 } });
});
