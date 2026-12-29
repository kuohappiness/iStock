// 到價提示（手機、電腦共用）：只跳比上次看過的還新的觸發。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AlertEvent } from '@istock/sdk';
import { newTriggers, watchTriggers } from '../src/alert-pick.ts';

const ev = (id: number, kind: AlertEvent['kind'], instrument: string | undefined = 'SIM:A001') =>
  ({ id, kind, instrument, tradingDay: '2026-12-01' } as AlertEvent);
const ids = (events: readonly AlertEvent[]) => events.map((e) => e.id);

test('提示：比看過的新的觸發，舊的在前；判斷不了、沒補查到、沒有股票的不算', () => {
  const events = [ev(3, 'trigger'), ev(5, 'trigger'), ev(7, 'unsure'), { ...ev(8, 'trigger'), instrument: undefined } as unknown as AlertEvent, ev(4, 'trigger')];
  assert.deepEqual(ids(newTriggers(events, 0)), [3, 4, 5]);
  assert.deepEqual(ids(newTriggers(events, 3)), [4, 5]);
  assert.deepEqual(newTriggers(events, 5), []);
  assert.deepEqual(newTriggers([], 0), []);
});

test('盯著紀錄：第一次拿到清單時就有的不跳；之後新的跳一次，同一則再推一次（推播狀態變了）不重跳', () => {
  let events: AlertEvent[] = [];
  let state: 'loading' | 'ready' = 'loading';
  let fire = () => {};
  const got: number[][] = [];
  const off = watchTriggers({ events: () => events, state: () => state, onChange: (fn) => { fire = fn; return () => { fire = () => {}; }; } }, (e) => got.push(ids(e)));
  fire(); // 還沒拿到清單
  state = 'ready';
  events = [ev(10, 'trigger'), ev(9, 'trigger')];
  fire();
  assert.deepEqual(got, [], '開 App 之前就有的');
  events = [ev(13, 'unsure'), ev(12, 'trigger'), ev(11, 'trigger'), ...events];
  fire();
  fire();
  assert.deepEqual(got, [[11, 12]]);
  events = [ev(14, 'trigger'), ...events];
  fire();
  assert.deepEqual(got, [[11, 12], [14]]);
  off();
  events = [ev(15, 'trigger'), ...events];
  fire();
  assert.equal(got.length, 2);
});

test('還在拿清單時推來的是剛發生的：清單到了照樣跳，之前的不跳', () => {
  let events: AlertEvent[] = [ev(8, 'trigger')];
  let state: 'loading' | 'ready' = 'loading';
  let fire = () => {};
  const got: number[][] = [];
  watchTriggers({ events: () => events, state: () => state, onChange: (fn) => { fire = fn; return () => {}; } }, (e) => got.push(ids(e)));
  state = 'ready';
  events = [ev(8, 'trigger'), ev(7, 'trigger')];
  fire();
  fire();
  assert.deepEqual(got, [[8]]);
});

test('清單本來是空的：第一則也跳', () => {
  let events: AlertEvent[] = [];
  let fire = () => {};
  const got: number[][] = [];
  watchTriggers({ events: () => events, state: () => 'ready', onChange: (fn) => { fire = fn; return () => {}; } }, (e) => got.push(ids(e)));
  events = [ev(1, 'trigger')];
  fire();
  assert.deepEqual(got, [[1]]);
});
