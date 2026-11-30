// 1-2 時間（docs/tasks/skeleton.md 第 1 段）。結果不受執行環境的時區影響：CI 在 TZ=UTC、Asia/Taipei、America/New_York 各跑一次。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, daysBetween, localParts, localTextToMicros, localToMicros, microsToLocalText, parseInstrumentId, weekday } from '@istock/model';

test('台北時間 2026-12-01 09:00:00 是 1796086800000000（草案 1.5）', () => {
  assert.equal(localTextToMicros('2026-12-01T09:00:00'), 1796086800000000);
  assert.equal(localTextToMicros('2026-12-01 09:00:00'), 1796086800000000);
  assert.equal(localTextToMicros('2026-12-01T09:00'), 1796086800000000);
  assert.equal(localToMicros('SIM', '2026-12-01', 9), 1796086800000000);
});

test('小數的位數不固定，最多到微秒', () => {
  assert.equal(localTextToMicros('2026-12-01T09:00:00.5'), 1796086800500000);
  assert.equal(localTextToMicros('2026-12-01T09:00:00.512345'), 1796086800512345);
  assert.equal(localTextToMicros('2026-12-01T09:00:00.5123459'), 1796086800512345);
});

test('格式不對、日期不存在都丟出錯誤', () => {
  for (const bad of ['2026-12-01', '2026-12-01T9:00:00', '2026-02-30T09:00:00', '2026-12-01T24:00:00', '2026-12-01T09:00:00+08:00', '']) {
    assert.throws(() => localTextToMicros(bad), Error, bad);
  }
});

test('時間點換回當地的日期與時間', () => {
  assert.deepEqual(localParts(1796086800000000, 'SIM'), { day: '2026-12-01', microsOfDay: 9 * 3600 * 1e6 });
  // 台北 08:00 前是 UTC 的前一天，日期照台北算。
  assert.equal(localParts(localTextToMicros('2026-12-01T07:59:59'), 'TWSE').day, '2026-12-01');
  assert.equal(localParts(localTextToMicros('2026-12-01T00:00:00'), 'TWSE').day, '2026-12-01');
  assert.equal(localParts(localTextToMicros('2026-11-30T23:59:59.999999'), 'TWSE').day, '2026-11-30');
  assert.equal(microsToLocalText(1796086800512345), '2026-12-01T09:00:00.512345');
});

test('日期的加減與星期', () => {
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2024-03-01', -1), '2024-02-29');
  assert.equal(daysBetween('2024-01-01', '2026-12-01'), 1065);
  assert.equal(weekday('2024-01-01'), 1);
  assert.equal(weekday('2026-12-01'), 2);
});

test('商品代碼', () => {
  assert.deepEqual(parseInstrumentId('SIM:A001'), { venue: 'SIM', symbol: 'A001' });
  // 自編的代號：0 開頭的照原樣當文字，不變成數字。
  assert.deepEqual(parseInstrumentId('TWSE:00000X'), { venue: 'TWSE', symbol: '00000X' });
  for (const bad of ['A001', 'SIM:', ':A001', 'XX:A001']) assert.throws(() => parseInstrumentId(bad), Error, bad);
});
