// 分價的計算：預期值都是寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Bar } from '@istock/sdk';
import { addMinute, mergeMinutes, nearestRow, profile } from '../src/profile.ts';

const bar = (start: number, close: number, volume: number, interval = '1m'): Bar => ({ instrument: 'SIM:X', interval, start, open: close, high: close, low: close, close, volume, tradingDay: '2026-12-01' } as Bar);

test('每一分鐘的量算在那一分鐘的收盤價；同一價位加總，由高到低；量是 0 的不列', () => {
  const m = new Map<number, Bar>();
  addMinute(m, bar(1, 1000, 3000));
  addMinute(m, bar(2, 1005, 2000));
  addMinute(m, bar(3, 1000, 1000));
  addMinute(m, bar(4, 990, 0));
  assert.deepEqual(profile(m.values()), [{ price: 1005, volume: 2000 }, { price: 1000, volume: 4000 }]);
});

test('同一分鐘又推來一次：後來的蓋掉前面的，不重複加；不是 1 分 K 的不收', () => {
  const m = new Map<number, Bar>();
  addMinute(m, bar(1, 1000, 1000));
  addMinute(m, bar(1, 1010, 2500));
  addMinute(m, bar(2, 999, 9000, '5m'));
  assert.deepEqual(profile(m.values()), [{ price: 1010, volume: 2500 }]);
});

test('現在的成交價那一列：剛好有就是那一列，沒有就取最接近的；沒有價格或沒有列是 -1', () => {
  const rows = [{ price: 1010, volume: 1 }, { price: 1005, volume: 1 }, { price: 1000, volume: 1 }];
  assert.equal(nearestRow(rows, 1005), 1);
  assert.equal(nearestRow(rows, 1001), 2);
  assert.equal(nearestRow(rows, 2000), 0);
  assert.equal(nearestRow(rows, undefined), -1);
  assert.equal(nearestRow([], 1000), -1);
});

const on = (b: Bar, tradingDay: string): Bar => ({ ...b, tradingDay } as Bar);

test('拿到的和手上的合起來：重連後斷線那一分鐘以伺服器拿到的為準，只留比拿到的還晚的推播（審查 1）', () => {
  const held = [bar(1, 1000, 1000), bar(2, 1005, 500), bar(3, 1010, 700)];
  const fetched = [bar(1, 1000, 1000), bar(2, 1005, 2500)];
  const { minutes, day } = mergeMinutes(held, fetched);
  assert.equal(day, '2026-12-01');
  assert.deepEqual([...minutes.values()].map((b) => [b.start, b.volume]), [[1, 1000], [2, 2500], [3, 700]]);
});

test('換日時拿到的還是前一天、推播已經是新的一天：留推播的，拿到的不要（審查 2）', () => {
  const held = [on(bar(10, 1020, 300), '2026-12-02')];
  const fetched = [bar(1, 1000, 1000), bar(2, 1005, 2500)];
  const { minutes, day } = mergeMinutes(held, fetched);
  assert.equal(day, '2026-12-02');
  assert.deepEqual([...minutes.keys()], [10]);
  // 拿到的已經是新的一天：前一天手上的丟掉
  const next = mergeMinutes([bar(1, 1000, 1000)], [on(bar(10, 1020, 300), '2026-12-02')]);
  assert.equal(next.day, '2026-12-02');
  assert.deepEqual([...next.minutes.keys()], [10]);
  // 什麼都沒拿到：留手上的
  assert.deepEqual([...mergeMinutes([bar(1, 1000, 1000)], []).minutes.keys()], [1]);
});
