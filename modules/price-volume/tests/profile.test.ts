// 分價的計算：預期值都是寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Bar } from '@istock/sdk';
import { addMinute, nearestRow, profile } from '../src/profile.ts';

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
