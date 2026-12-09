// 台股（上市、上櫃同一份）的休市日表（backlog 技術債「TWSE、TPEX 的休市日表還是空的」）。
// 預期值的來源：新聞轉載的證交所「市場開休市日期」115、116 年的表與兩次颱風臨時休市的公告；2027 全年 242 個交易日、
// 2026 排定的 243 個交易日是報導裡證交所公告的數字（2026 再扣掉 7/10、10/23 兩次颱風）。排定的兩張表使用者 2026-12-10 對證交所的頁面核對過。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, isTradingDayText, weekday } from '@istock/model';
import { createCalendar, holidayTableCheck, holidayTables } from '../src/core/calendar.ts';
import { at } from './harness.ts';

const CLOSED_2027 = [
  '2027-01-01', '2027-02-02', '2027-02-03', '2027-02-04', '2027-02-05', '2027-02-08', '2027-02-09', '2027-02-10',
  '2027-03-01', '2027-04-05', '2027-04-06', '2027-04-30', '2027-06-09', '2027-09-15', '2027-09-28', '2027-10-11',
  '2027-10-25', '2027-12-24', '2027-12-31',
];

test('2027 年：上市、上櫃的休市日都照證交所的表，全年 242 個交易日', () => {
  const calendar = createCalendar(holidayTables());
  for (const venue of ['TWSE', 'TPEX'] as const) {
    for (const day of CLOSED_2027) assert.equal(calendar.isTradingDay(venue, day), false, `${venue} ${day}`);
    let open = 0;
    for (let day = '2027-01-01'; day <= '2027-12-31'; day = addDays(day, 1)) if (calendar.isTradingDay(venue, day)) open++;
    assert.equal(open, 242, venue);
    assert.equal(calendar.isTradingDay(venue, '2027-01-04'), true, '國曆新年第一個交易日');
    assert.equal(calendar.isTradingDay(venue, '2027-02-01'), true, '封關日有交易');
    assert.equal(calendar.isTradingDay(venue, '2027-02-11'), true, '開紅盤');
  }
});

test('2026 年：還沒到的 12/25 行憲紀念日休市；7/10、10/23 颱風臨時休市也在表上，全年 241 個交易日', () => {
  const calendar = createCalendar(holidayTables());
  for (const venue of ['TWSE', 'TPEX'] as const) {
    let open = 0;
    for (let day = '2026-01-01'; day <= '2026-12-31'; day = addDays(day, 1)) if (calendar.isTradingDay(venue, day)) open++;
    assert.equal(open, 241, venue);
    assert.equal(calendar.isTradingDay(venue, '2026-10-23'), false);
    assert.equal(calendar.isTradingDay(venue, '2026-12-25'), false);
    assert.equal(calendar.isTradingDay(venue, '2026-12-24'), true);
    assert.equal(calendar.isTradingDay(venue, '2026-12-28'), true);
    assert.equal(calendar.isTradingDay(venue, '2026-07-10'), false);
    assert.equal(calendar.isTradingDay(venue, '2026-02-12'), false, '春節前只辦交割、沒有交易');
    assert.equal(calendar.isTradingDay(venue, '2026-02-11'), true, '封關日');
  }
  // 12/25 那天一整天都是休市；12/24 收盤後到 12/28 08:00 之前，目前的交易日都是 12/24。
  assert.equal(calendar.phaseAt('TWSE', at('10:00:00', '2026-12-25')), 'closed');
  assert.equal(calendar.tradingDayAt('TWSE', at('10:00:00', '2026-12-25')), '2026-12-24');
  assert.equal(calendar.tradingDayAt('TWSE', at('07:59:59', '2026-12-28')), '2026-12-24');
  assert.equal(calendar.tradingDayAt('TWSE', at('08:00:00', '2026-12-28')), '2026-12-28');
});

test('表上的休市日都是星期一到五、沒有重複、上市上櫃一樣；沒有的年份還是「不知道」', () => {
  const tables = holidayTables();
  assert.deepEqual(tables.TPEX, tables.TWSE);
  const days = tables.TWSE!.days;
  assert.equal(new Set(days).size, days.length);
  for (const day of days) assert.ok(isTradingDayText(day) && weekday(day) >= 1 && weekday(day) <= 5, day);
  for (const day of days) assert.ok(tables.TWSE!.years.includes(Number(day.slice(0, 4))), day);
  const calendar = createCalendar(tables);
  assert.equal(calendar.isTradingDay('TWSE', '2028-01-03'), undefined);
  assert.equal(calendar.isTradingDay('TWSE', '2025-12-01'), undefined);
});

test('doctor 的休市日表檢查：要有今年；12 月起也要有明年', () => {
  const calendar = createCalendar(holidayTables());
  assert.equal(holidayTableCheck(calendar, 'TWSE', '2026-12-09').ok, true);
  assert.equal(holidayTableCheck(calendar, 'TWSE', '2027-11-30').ok, true);
  const december = holidayTableCheck(calendar, 'TWSE', '2027-12-01');
  assert.equal(december.ok, false);
  assert.match(december.detail, /2028/);
  const nextYear = holidayTableCheck(calendar, 'TWSE', '2028-01-03');
  assert.equal(nextYear.ok, false);
  assert.match(nextYear.detail, /2028/);
  assert.equal(holidayTableCheck(calendar, 'SIM', '2027-12-01').ok, true, '模擬行情每年都有');
  // 使用者標記的休市日不算表上有那一年。
  calendar.markClosed('TWSE', '2028-01-03');
  assert.equal(holidayTableCheck(calendar, 'TWSE', '2027-12-01').ok, false);
});
