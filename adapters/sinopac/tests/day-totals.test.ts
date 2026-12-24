// 期貨一個交易日的累計量（src/day-totals.ts）：來源在日盤從 0 重算，加回夜盤的。數字是自編的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMarketDays, localToMicros, marketDays } from '@istock/sdk';
import type { Bar } from '@istock/sdk';
import { createDayTotals } from '../src/day-totals.ts';

const days = marketDays('TAIFEX');
const at = (day: string, hour: number, minute = 0) => localToMicros('TAIFEX', day, hour, minute);
const all = (steps: [number, number][]) => {
  const totals = createDayTotals(days);
  return steps.map(([ts, volume]) => totals.add(ts, { volume, turnover: undefined }).volume);
};

test('日盤從 0 重算：加上夜盤最後的（夜盤裡晚到、比較小的不算最後的）；日盤的量比夜盤多也一樣', () => {
  assert.deepEqual(all([[at('2026-12-16', 4), 700], [at('2026-12-16', 3), 600], [at('2026-12-16', 8, 45), 20], [at('2026-12-16', 9), 30]]), [700, 600, 720, 730]);
  assert.deepEqual(all([[at('2026-12-16', 4), 700], [at('2026-12-16', 11), 900], [at('2026-12-16', 11, 1), 901]]), [700, 1600, 1601]);
});

test('日盤開了才晚到的夜盤成交：照夜盤的，之後的合計跟著對；前一天晚到的不影響', () => {
  assert.deepEqual(all([[at('2026-12-16', 4), 700], [at('2026-12-16', 8, 45), 20], [at('2026-12-16', 4, 59), 710], [at('2026-12-16', 8, 46), 25]]), [700, 720, 710, 735]);
  assert.deepEqual(all([[at('2026-12-16', 13), 900], [at('2026-12-16', 15), 5], [at('2026-12-16', 13, 44), 950], [at('2026-12-16', 15, 1), 8]]), [900, 5, 950, 8]);
  assert.deepEqual(all([[at('2026-12-16', 4), 700], [at('2026-12-16', 8, 45), 20], [at('2026-12-15', 13, 44), 950], [at('2026-12-16', 8, 46), 25]]), [700, 720, 950, 725]);
});

test('換日之後從頭算，不加昨天的；不在盤中的時間照原樣', () => {
  assert.deepEqual(all([[at('2026-12-16', 4), 700], [at('2026-12-16', 8, 45), 20], [at('2026-12-16', 14, 20), 3], [at('2026-12-16', 15), 5], [at('2026-12-17', 8, 45), 2]]), [700, 720, 3, 5, 7]);
});

test('成交金額一起加；來源沒給的那一段當成 0', () => {
  const totals = createDayTotals(days);
  totals.add(at('2026-12-16', 4), { volume: 700, turnover: 7000 });
  const add = (minute: number, volume: number, turnover: number | undefined) => { const got = totals.add(at('2026-12-16', 8, minute), { volume, turnover }); return [got.volume, got.turnover, got.combined]; };
  assert.deepEqual(add(45, 20, undefined), [720, 7000, true]);
  assert.deepEqual(add(46, 30, 300), [730, 7300, true]);
});

test('開高低：用夜盤的開盤、兩段的極值；推播沒帶開盤的不蓋掉有帶的', () => {
  const totals = createDayTotals(days);
  const add = (day: string, hour: number, minute: number, volume: number, open: number | undefined, high: number, low: number) => {
    const got = totals.add(at(day, hour, minute), { volume, turnover: undefined, open, high, low });
    return [got.open, got.high, got.low, got.combined];
  };
  assert.deepEqual(add('2026-12-15', 21, 0, 500, 100, 130, 90), [100, 130, 90, false]);
  assert.deepEqual(add('2026-12-16', 4, 0, 700, undefined, 110, 95), [undefined, 110, 95, false]);
  assert.deepEqual(add('2026-12-16', 8, 45, 20, 105, 106, 104), [100, 130, 90, true]);
  assert.deepEqual(add('2026-12-16', 9, 0, 40, 105, 140, 80), [100, 140, 80, true]);
  assert.deepEqual(add('2026-12-16', 15, 0, 5, 120, 121, 119), [120, 121, 119, false], '隔天從頭');
});

const bar = (day: string, hour: number, minute: number, volume: number, open: number, high: number, low: number): Bar => ({
  type: 'bar', v: 0, source: 'test', ts: at(day, hour, minute), instrument: 'TAIFEX:TXFR1', interval: '1m', start: at(day, hour, minute), tradingDay: '2026-12-16', open, high, low, close: open, volume, turnover: volume * 10, final: true,
});
const NIGHT = [bar('2026-12-16', 4, 59, 300, 106, 107, 95), bar('2026-12-15', 15, 0, 400, 100, 130, 99), bar('2026-12-16', 8, 45, 50, 200, 201, 50)];

test('用歷史 K 補前面收完的那一段：夜盤收了才要、一天一次；只加收完的那一段', () => {
  const totals = createDayTotals(days);
  assert.equal(totals.needs(at('2026-12-15', 15)), undefined);
  assert.equal(totals.needs(at('2026-12-16', 4, 59)), undefined, '夜盤還在，來源自己會給');
  const now = at('2026-12-16', 11);
  const need = { day: '2026-12-16', start: '2026-12-15', end: '2026-12-16' };
  assert.equal(totals.needs(at('2026-12-16', 5, 9)), undefined, '剛收完，來源的歷史 K 可能還沒更新完');
  assert.deepEqual(totals.needs(at('2026-12-16', 5, 10)), need);
  assert.deepEqual(totals.needs(now), need);
  totals.fill('2026-12-16', now, []);
  assert.deepEqual(totals.needs(now), need, '沒有夜盤的 K 棒：下次再補');
  totals.fill('2026-12-16', now, NIGHT);
  assert.equal(totals.needs(now), undefined);
  assert.deepEqual(totals.add(now, { volume: 900, turnover: 9000, open: 105, high: 110, low: 98 }), { volume: 1600, turnover: 16000, open: 100, high: 130, low: 95, combined: true });
  assert.equal(totals.needs(at('2026-12-16', 14)), undefined, '最後一段來源自己會給，不查');
  const closed = createDayTotals(days);
  closed.fill('2026-12-16', at('2026-12-16', 14), NIGHT.slice(0, 2));
  assert.equal(closed.needs(at('2026-12-16', 14)), undefined, '收盤後補的也只要夜盤');
  assert.equal(totals.needs(at('2026-12-16', 15)), undefined, '換日了，新的夜盤剛開');
  assert.equal(totals.needs(at('2026-12-17', 8))?.day, '2026-12-17');
  // 星期一的夜盤開在星期五、收在星期六：只查到星期六，不問未來的日期
  assert.deepEqual(createDayTotals(days).needs(at('2026-12-19', 10)), { day: '2026-12-21', start: '2026-12-18', end: '2026-12-19' });
});

test('用歷史 K 補：日盤已經收到幾筆才補好也對；手上的夜盤比較多就留手上的；換日之後才回來的不用', () => {
  const now = at('2026-12-16', 9);
  const late = createDayTotals(days);
  assert.equal(late.add(now, { volume: 20, turnover: undefined }).volume, 20);
  late.fill('2026-12-16', now, NIGHT);
  assert.equal(late.add(now, { volume: 21, turnover: undefined }).volume, 721);
  const kept = createDayTotals(days);
  kept.add(at('2026-12-16', 4, 59), { volume: 705, turnover: undefined });
  kept.fill('2026-12-16', now, NIGHT);
  assert.equal(kept.add(now, { volume: 20, turnover: undefined }).volume, 725);
  const rolled = createDayTotals(days);
  rolled.add(at('2026-12-16', 15), { volume: 5, turnover: undefined });
  rolled.fill('2026-12-16', at('2026-12-16', 15), NIGHT);
  assert.equal(rolled.add(at('2026-12-16', 15, 1), { volume: 6, turnover: undefined }).volume, 6);
});

test('標了臨時休市又取消：手上記到後面那一天的清掉，今天的重新補', () => {
  let closed = false;
  const calendar = createMarketDays('TAIFEX', (day) => marketDays('TAIFEX').isOpen(day) && !(closed && day === '2026-12-16'));
  const totals = createDayTotals(calendar);
  const now = at('2026-12-16', 11);
  closed = true;
  calendar.refresh();
  assert.equal(totals.needs(now)?.day, '2026-12-17', '夜盤改算下一個交易日');
  totals.fill('2026-12-17', now, NIGHT);
  closed = false;
  calendar.refresh();
  totals.fill('2026-12-16', now, NIGHT);
  assert.equal(totals.needs(now)?.day, '2026-12-16', '晚回來的沒加進去，不能算補好了');
  totals.fill('2026-12-16', now, NIGHT);
  assert.equal(totals.add(now, { volume: 20, turnover: undefined }).volume, 720);
});
