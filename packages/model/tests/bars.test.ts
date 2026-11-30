// K 棒的切法（docs/plans/core-formats.md 2.5、7.1）：伺服器的 K 棒合成器與模擬行情的歷史 K 共用。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { barsFromTrades, localTextToMicros, mergeBars, minuteBarStart, parseInterval } from '@istock/model';
import type { Bar, Trade } from '@istock/model';

const at = (hms: string) => localTextToMicros(`2026-12-01T${hms}`);
const trade = (hms: string, price: number, size: number, extra: Partial<Trade> = {}): Trade => ({
  type: 'trade', v: 0, source: 'sim', instrument: 'SIM:A001', ts: at(hms), price, size, side: 'unknown', ...extra,
});

test('逐筆成交屬於哪一根 1 分 K', () => {
  assert.equal(minuteBarStart(trade('09:00:00', 1, 1), 'SIM'), at('09:00:00'));
  assert.equal(minuteBarStart(trade('09:00:59.999999', 1, 1), 'SIM'), at('09:00:00'));
  assert.equal(minuteBarStart(trade('13:24:30', 1, 1), 'SIM'), at('13:24:00'));
  // 13:30 收盤、延後到 13:33 收盤的那一筆都併進 13:29 那一根。
  assert.equal(minuteBarStart(trade('13:30:00', 1, 1), 'SIM'), at('13:29:00'));
  assert.equal(minuteBarStart(trade('13:33:00', 1, 1), 'SIM'), at('13:29:00'));
  // 試撮、開盤前、盤後定價不算。
  assert.equal(minuteBarStart(trade('08:59:59', 1, 1), 'SIM'), undefined);
  assert.equal(minuteBarStart(trade('09:00:10', 1, 1, { trial: true }), 'SIM'), undefined);
  assert.equal(minuteBarStart(trade('14:30:00', 1, 1, { session: 'fixed' }), 'SIM'), undefined);
  assert.equal(minuteBarStart(trade('14:00:00', 1, 1), 'SIM'), undefined);
});

test('逐筆組 1 分 K：開高低收、量、成交值；試撮與盤後定價不算；沒成交的分鐘沒有 K 棒', () => {
  const trades = [
    trade('08:59:50', 4790, 1000, { trial: true }),
    trade('09:00:00', 4800, 5000),
    trade('09:00:20', 4815, 1000),
    trade('09:00:40', 4795, 2000),
    trade('09:00:59', 4810, 1000),
    trade('09:02:01', 4805, 3000),
    trade('13:30:00', 4820, 7000),
    trade('14:30:00', 4820, 2000, { session: 'fixed' }),
  ];
  const bars = barsFromTrades(trades, { instrument: 'SIM:A001', priceDecimals: 2, source: 'sim' });
  const common = { type: 'bar', v: 0, instrument: 'SIM:A001', source: 'sim', interval: '1m', tradingDay: '2026-12-01', final: true } as const;
  assert.deepEqual(bars, [
    { ...common, start: at('09:00:00'), ts: at('09:00:59'), open: 4800, high: 4815, low: 4795, close: 4810, volume: 9000, turnover: 432150 },
    { ...common, start: at('09:02:00'), ts: at('09:02:01'), open: 4805, high: 4805, low: 4805, close: 4805, volume: 3000, turnover: 144150 },
    { ...common, start: at('13:29:00'), ts: at('13:30:00'), open: 4820, high: 4820, low: 4820, close: 4820, volume: 7000, turnover: 337400 },
  ]);
  assert.throws(() => barsFromTrades([trades[2]!, trades[1]!], { instrument: 'SIM:A001', priceDecimals: 2 }), /排好/);
});

test('零股是另一條序列；成交值的小數最後才四捨五入', () => {
  const trades = [trade('09:10:00', 4835, 3, { session: 'oddlot' }), trade('09:10:05', 4835, 1000), trade('09:10:30', 4835, 7, { session: 'oddlot' })];
  const odd = barsFromTrades(trades, { instrument: 'SIM:A001', priceDecimals: 2, session: 'oddlot' });
  assert.equal(odd.length, 1);
  assert.equal(odd[0]!.volume, 10);
  assert.equal(odd[0]!.turnover, 484); // 48.35 × 10 = 483.5
  assert.equal(odd[0]!.session, 'oddlot');
  assert.equal(barsFromTrades(trades, { instrument: 'SIM:A001', priceDecimals: 2 })[0]!.volume, 1000);
});

const minute = (hm: string, o: number, h: number, l: number, c: number, v: number): Bar => ({
  type: 'bar', v: 0, instrument: 'SIM:A001', source: 'core', interval: '1m', start: at(`${hm}:00`), ts: at(`${hm}:59`),
  tradingDay: '2026-12-01', open: o, high: h, low: l, close: c, volume: v, turnover: v * 10, final: true,
});

test('1 分 K 合併成 5 分 K：從 09:00 起算，13:29 那一根（含收盤）在 13:25 那一根', () => {
  const bars = [
    minute('09:00', 100, 105, 99, 104, 10), minute('09:04', 104, 110, 103, 108, 20), minute('09:05', 108, 108, 101, 102, 5),
    minute('13:24', 120, 121, 119, 120, 1), minute('13:29', 125, 125, 125, 125, 50),
  ];
  const five = mergeBars(bars, '5m');
  assert.deepEqual(five.map((b) => [b.start, b.open, b.high, b.low, b.close, b.volume, b.turnover]), [
    [at('09:00:00'), 100, 110, 99, 108, 30, 300],
    [at('09:05:00'), 108, 108, 101, 102, 5, 50],
    [at('13:20:00'), 120, 121, 119, 120, 1, 10],
    [at('13:25:00'), 125, 125, 125, 125, 50, 500],
  ]);
  assert.equal(five[0]!.interval, '5m');
  assert.equal(five[0]!.ts, at('09:04:59'));
});

test('60 分 K：09:00、10:00……最後一根 13:00；日 K 的 start 是當天 00:00；90 分 K 從開盤起算', () => {
  const bars = [minute('09:59', 1, 1, 1, 1, 1), minute('10:00', 2, 2, 2, 2, 1), minute('13:00', 3, 3, 3, 3, 1), minute('13:29', 4, 4, 4, 4, 1)];
  assert.deepEqual(mergeBars(bars, '60m').map((b) => b.start), [at('09:00:00'), at('10:00:00'), at('13:00:00')]);
  assert.deepEqual(mergeBars(bars, '90m').map((b) => b.start), [at('09:00:00'), at('12:00:00')]);
  const day = mergeBars(bars, '1d');
  assert.equal(day.length, 1);
  assert.equal(day[0]!.start, at('00:00:00'));
  assert.deepEqual([day[0]!.open, day[0]!.close, day[0]!.volume], [1, 4, 4]);
});

test('有一根沒有成交值時，合併的也不放；有一根還沒收完時 final 是 false', () => {
  const a = minute('09:00', 1, 1, 1, 1, 1);
  const b = { ...minute('09:01', 1, 1, 1, 1, 1), final: false };
  delete (b as Partial<Bar>).turnover;
  const merged = mergeBars([a, b], '5m');
  assert.equal('turnover' in merged[0]!, false);
  assert.equal(merged[0]!.final, false);
});

test('週期的寫法', () => {
  assert.deepEqual(parseInterval('90m'), { count: 90, unit: 'm' });
  assert.deepEqual(parseInterval('1mo'), { count: 1, unit: 'mo' });
  for (const bad of ['0m', '5', 'm', '5h', '05m']) assert.throws(() => parseInterval(bad), Error, bad);
});
