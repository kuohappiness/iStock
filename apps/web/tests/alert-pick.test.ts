// 手機的到價提示（docs/plans/ui-design.md〈手機版（談定的樣子）〉自選股頁的提示訊息）：只跳比上次看過的還新的觸發。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AlertEvent } from '@istock/sdk';
import { newTrigger } from '../src/alert-pick.ts';

const ev = (id: number, kind: AlertEvent['kind'], instrument: string | undefined = 'SIM:A001') =>
  ({ id, kind, instrument, tradingDay: '2026-12-01' } as AlertEvent);

test('提示：比看過的新的觸發裡挑最新的一則；判斷不了、沒補查到、沒有股票的不算', () => {
  const events = [ev(3, 'trigger'), ev(5, 'trigger'), ev(7, 'unsure'), ev(8, 'noBackfill', undefined), ev(4, 'trigger')];
  assert.equal(newTrigger(events, 0)?.id, 5);
  assert.equal(newTrigger(events, 5), undefined);
  assert.equal(newTrigger(events, 3)?.id, 5);
  assert.equal(newTrigger([], 0), undefined);
});
