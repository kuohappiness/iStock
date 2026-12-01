// 週 K、月 K 與還原權息（docs/tasks/skeleton.md 5b 的 5-19、5-20）。預期值都是手算寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adjustDailyBars, cumulativeFactors, localToMicros, mergeDailyBars, periodKey } from '@istock/model';
import type { Bar } from '@istock/model';

const day = (tradingDay: string, open: number, high: number, low: number, close: number, volume: number, extra: Partial<Bar> = {}): Bar => ({
  type: 'bar', v: 0, source: 'core', instrument: 'SIM:A001', interval: '1d', ts: localToMicros('SIM', tradingDay, 14), start: localToMicros('SIM', tradingDay),
  tradingDay, open, high, low, close, volume, turnover: volume * 10, final: true, ...extra,
});
const near = (actual: number, expected: number, what: string) => assert.ok(Math.abs(actual - expected) < 1e-9, `${what}：${actual} 不是 ${expected}`);
const ohlc = (bar: Bar, expected: [number, number, number, number], what: string) => {
  near(bar.open, expected[0], `${what} 開`);
  near(bar.high, expected[1], `${what} 高`);
  near(bar.low, expected[2], `${what} 低`);
  near(bar.close, expected[3], `${what} 收`);
};

test('5-19 還原：兩個事件以前的乘兩個因子、中間的乘一個、第二個事件當天與以後不變；量與成交值不變', () => {
  const bars = [
    day('2026-07-13', 9900, 10100, 9800, 10000, 1000),
    day('2026-07-14', 9750, 9800, 9600, 9700, 2000),
    day('2026-07-15', 9700, 9700, 4900, 5000, 3000),
    day('2026-07-16', 4545, 4600, 4500, 4550, 4000),
    day('2026-07-17', 4550, 4600, 4540, 4590, 5000),
  ];
  // 前一天收盤 100.00、參考價 97.50 的除息；前一天收盤 50.00、參考價 45.45 的配股配息（價格是 ×100 的整數）。
  const actions = [
    { tradingDay: '2026-07-16', prevClose: 5000, referencePrice: 4545 },
    { tradingDay: '2026-07-14', prevClose: 10000, referencePrice: 9750 },
  ];
  const out = adjustDailyBars(bars, actions);
  ohlc(out[0]!, [8774.1225, 8951.3775, 8685.495, 8862.75], '07-13（乘 0.975 × 0.909）');
  ohlc(out[1]!, [8862.75, 8908.2, 8726.4, 8817.3], '07-14（只乘 0.909）');
  ohlc(out[2]!, [8817.3, 8817.3, 4454.1, 4545], '07-15（只乘 0.909）');
  assert.deepEqual([out[3]!.open, out[3]!.high, out[3]!.low, out[3]!.close], [4545, 4600, 4500, 4550]);
  assert.deepEqual([out[4]!.open, out[4]!.high, out[4]!.low, out[4]!.close], [4550, 4600, 4540, 4590]);
  assert.deepEqual(out.map((b) => b.volume), [1000, 2000, 3000, 4000, 5000]);
  assert.deepEqual(out.map((b) => b.turnover), [10000, 20000, 30000, 40000, 50000]);
  assert.ok(out.every((b) => b.adjusted === true));
  // 原始的日 K 不變。
  assert.equal(bars[0]!.close, 10000);
  assert.equal(bars[0]!.adjusted, undefined);
});

test('5-19 減資（參考價比前一天收盤高）：以前的價格往上調', () => {
  const bars = [day('2026-07-13', 1900, 2100, 1800, 2000, 10), day('2026-07-14', 2500, 2600, 2450, 2550, 10)];
  const out = adjustDailyBars(bars, [{ tradingDay: '2026-07-14', prevClose: 2000, referencePrice: 2500 }]);
  ohlc(out[0]!, [2375, 2625, 2250, 2500], '減資前一天（乘 1.25）');
  assert.equal(out[1]!.close, 2550);
});

test('5-19 累積因子：不合理的事件（不是正數）不用；同一天兩筆只用第一筆；事件的順序不拘', () => {
  const bars = [day('2026-07-13', 1, 1, 1, 1, 1), day('2026-07-14', 1, 1, 1, 1, 1), day('2026-07-15', 1, 1, 1, 1, 1)];
  assert.deepEqual([...cumulativeFactors(bars, [{ tradingDay: '2026-07-14', prevClose: 0, referencePrice: 5 }])], [1, 1, 1]);
  assert.deepEqual([...cumulativeFactors(bars, [
    { tradingDay: '2026-07-15', prevClose: 4, referencePrice: 2 },
    { tradingDay: '2026-07-15', prevClose: 4, referencePrice: 1 },
  ])], [0.5, 0.5, 1]);
  // 事件在第一根之前、在最後一根之後：之前的不影響，之後的全部乘。
  assert.deepEqual([...cumulativeFactors(bars, [{ tradingDay: '2026-07-01', prevClose: 4, referencePrice: 2 }, { tradingDay: '2026-07-20', prevClose: 4, referencePrice: 3 }])], [0.75, 0.75, 0.75]);
});

const weeks = () => [
  // 06-22（週一）休市：這一週的 start 是週二。
  day('2026-06-23', 100, 110, 95, 105, 1000), day('2026-06-24', 105, 120, 100, 118, 2000), day('2026-06-25', 118, 119, 90, 92, 1500), day('2026-06-26', 92, 96, 91, 95, 500),
  // 跨月的一週：06-29～07-03。
  day('2026-06-29', 95, 99, 94, 98, 100), day('2026-06-30', 98, 101, 97, 100, 200), day('2026-07-01', 100, 130, 100, 125, 300), day('2026-07-02', 125, 126, 80, 85, 400), day('2026-07-03', 85, 90, 84, 88, 500),
  // 除息在週三（07-08，前一天收盤 100、參考價 95）。
  day('2026-07-06', 88, 92, 87, 90, 10), day('2026-07-07', 90, 100, 90, 100, 20), day('2026-07-08', 95, 97, 94, 96, 30), day('2026-07-09', 96, 99, 95, 98, 40),
];

test('5-20 週 K：週一休市的那一週 start 是週二；跨月的那一週只有一根', () => {
  const w = mergeDailyBars(weeks(), '1w');
  assert.equal(w.length, 3);
  assert.deepEqual(w.map((b) => [b.tradingDay, b.start, b.interval, b.open, b.high, b.low, b.close, b.volume]), [
    ['2026-06-23', localToMicros('SIM', '2026-06-23'), '1w', 100, 120, 90, 95, 5000],
    ['2026-06-29', localToMicros('SIM', '2026-06-29'), '1w', 95, 130, 80, 88, 1500],
    ['2026-07-06', localToMicros('SIM', '2026-07-06'), '1w', 88, 100, 87, 98, 100],
  ]);
  assert.deepEqual(w.map((b) => b.turnover), [50000, 15000, 1000]);
});

test('5-20 月 K：一月是那個月，start 是那個月第一個交易日', () => {
  const m = mergeDailyBars(weeks(), '1mo');
  assert.deepEqual(m.map((b) => [b.tradingDay, b.interval, b.open, b.high, b.low, b.close, b.volume]), [
    ['2026-06-23', '1mo', 100, 120, 90, 100, 5300],
    ['2026-07-01', '1mo', 100, 130, 80, 98, 1300],
  ]);
});

test('5-20 還原週 K 由還原日 K 合，和「原始週 K 乘因子」不一樣', () => {
  const action = [{ tradingDay: '2026-07-08', prevClose: 100, referencePrice: 95 }];
  const adjustedWeeks = mergeDailyBars(adjustDailyBars(weeks(), action), '1w');
  ohlc(adjustedWeeks[2]!, [83.6, 99, 82.65, 98], '還原的除息那一週');
  assert.equal(adjustedWeeks[2]!.adjusted, true);
  // 原始的週 K 整根在事件之前（tradingDay 07-06），乘因子的話高與收都不對。
  const naive = adjustDailyBars(mergeDailyBars(weeks(), '1w').map((b) => ({ ...b, interval: '1d' })), action);
  ohlc(naive[2]!, [83.6, 95, 82.65, 93.1], '原始週 K 乘因子');
  assert.notEqual(naive[2]!.high, adjustedWeeks[2]!.high);
  assert.notEqual(naive[2]!.close, adjustedWeeks[2]!.close);
});

test('5-20 形成中的日 K 改了，這一週、這個月的那一根跟著改', () => {
  const list = weeks();
  list[list.length - 1] = { ...list.at(-1)!, high: 110, close: 110, final: false };
  const w = mergeDailyBars(list, '1w').at(-1)!;
  const m = mergeDailyBars(list, '1mo').at(-1)!;
  assert.deepEqual([w.high, w.close, w.final], [110, 110, false]);
  assert.deepEqual([m.high, m.close, m.final], [130, 110, false]);
});

test('週與月的鍵：週日算前一週，週一是自己', () => {
  assert.equal(periodKey('2026-07-05', 'w'), '2026-06-29');
  assert.equal(periodKey('2026-07-06', 'w'), '2026-07-06');
  assert.equal(periodKey('2026-07-12', 'w'), '2026-07-06');
  assert.equal(periodKey('2026-07-12', 'mo'), '2026-07');
});

test('合併的輸入要照時間排好、不重複，而且是日 K', () => {
  assert.throws(() => mergeDailyBars([day('2026-07-07', 1, 1, 1, 1, 1), day('2026-07-06', 1, 1, 1, 1, 1)], '1w'));
  assert.throws(() => mergeDailyBars([day('2026-07-07', 1, 1, 1, 1, 1), day('2026-07-07', 1, 1, 1, 1, 1)], '1w'));
  assert.throws(() => mergeDailyBars([{ ...day('2026-07-07', 1, 1, 1, 1, 1), interval: '1m' }], '1w'));
});
