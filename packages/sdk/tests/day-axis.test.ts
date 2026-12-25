// 盤中軸（src/day-axis.ts，台指期第 4 段）：時間點 → 第幾分鐘、哪幾個整點寫字。預期值是手算的字面值。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installMarkets, localToMicros } from '@istock/model';
import { dayAxis, hasOutside, hourLabels, sessionBreaks } from '../src/index.ts';
import type { InstrumentId } from '../src/index.ts';
import '../../model/tests/fake-markets.ts';

// 雪梨夏天是 +11:00，畫面寫紐芬蘭（-03:30）：差 14 個半小時
installMarkets([{ id: 'half', title: '假的半小時時差市場', venues: ['HALF'], timeZone: 'Australia/Sydney', displayTimeZone: 'America/St_Johns', currency: 'AUD', sessions: [{ id: 'day', open: '12:00', close: '15:00', lateUntil: '15:00' }], kinds: {} }]);

const TX = 'TAIFEX:TXFR1' as InstrumentId;
const STOCK = 'SIM:A001' as InstrumentId;
const at = (day: string, hour: number, minute: number, second = 0) => localToMicros('TAIFEX', day, hour, minute, second);

test('期貨：夜盤 15:00 是第 0 分鐘，過了午夜接著數；日盤 08:45 緊接在夜盤後面；收盤 13:45 是 1140', () => {
  const axis = dayAxis(TX);
  assert.equal(axis.total, 1140);
  assert.deepEqual(axis.sessions, [{ id: 'night', title: '夜盤', offset: 0, length: 840 }, { id: 'day', title: '日盤', offset: 840, length: 300 }]);
  assert.deepEqual(sessionBreaks(axis), [840]);
  const minutes = [at('2026-12-01', 15, 0), at('2026-12-01', 23, 59, 59), at('2026-12-02', 0, 0), at('2026-12-02', 4, 59), at('2026-12-02', 8, 45), at('2026-12-02', 13, 44)].map(axis.minuteOf);
  assert.deepEqual(minutes, [0, 539, 540, 839, 840, 1139]);
});

test('期貨：夜盤收盤後才到的算在 04:59 那一分鐘；日盤的照樣往後數；兩段中間、開盤前試撮不在圖上', () => {
  const { minuteOf } = dayAxis(TX);
  assert.deepEqual([minuteOf(at('2026-12-02', 5, 0)), minuteOf(at('2026-12-02', 5, 4, 59))], [839, 839]);
  assert.deepEqual([minuteOf(at('2026-12-02', 13, 45)), minuteOf(at('2026-12-02', 13, 49))], [1140, 1144]);
  for (const [h, m] of [[5, 5], [8, 40], [13, 50], [14, 59]] as const) assert.equal(minuteOf(at('2026-12-02', h, m)), -1, `${h}:${m}`);
});

test('只看時刻、不看日期：臨時休市前一晚的夜盤（規則表以為是休市那天的）位置一樣', () => {
  const { minuteOf } = dayAxis(TX);
  assert.deepEqual([minuteOf(at('2026-12-24', 15, 1)), minuteOf(at('2026-12-26', 4, 0))], [1, 780]);
});

test('一天只有一段的市場和以前一樣：09:00 是 0、13:30 是 270，開盤前是負的、收盤後往後數', () => {
  const axis = dayAxis(STOCK);
  const sim = (hour: number, minute: number) => localToMicros('SIM', '2026-12-01', hour, minute);
  assert.equal(axis.total, 270);
  assert.deepEqual([sim(9, 0), sim(8, 59), sim(13, 29), sim(13, 30), sim(14, 30)].map(axis.minuteOf), [0, -1, 269, 270, 330]);
  assert.deepEqual(sessionBreaks(axis), []);
  assert.deepEqual(axis.hours.map((h) => [h.m, h.hour]), [[0, 9], [60, 10], [120, 11], [180, 12], [240, 13]]);
});

test('整點的字：放得下就每小時寫，放不下隔幾個；夜盤、日盤各自從第一個整點數起', () => {
  const axis = dayAxis(TX);
  const shown = (width: number, gap: number) => { const s = hourLabels(axis, (m) => (m / 1140) * width, gap); return axis.hours.filter((h) => s.has(h)).map((h) => h.hour); };
  assert.deepEqual(shown(1140, 50), [15, 16, 17, 18, 19, 20, 21, 22, 23, 0, 1, 2, 3, 4, 9, 10, 11, 12, 13]);
  assert.deepEqual(shown(310, 26), [15, 17, 19, 21, 23, 1, 3, 9, 11, 13]);
  // 隔 6 小時：03:00 離 09:00 只有 135 分鐘（中間沒開的不算），太近不寫
  assert.deepEqual(shown(310, 58), [15, 19, 23, 9, 13]);
  assert.deepEqual(shown(200, 60), [15, 21, 9]);
  const stock = dayAxis(STOCK);
  const labels = (width: number) => { const s = hourLabels(stock, (m) => (m / 270) * width, 58, [1, 2, 4]); return stock.hours.filter((h) => s.has(h)).map((h) => h.hour); };
  assert.deepEqual([labels(270), labels(200), labels(100)], [[9, 10, 11, 12, 13], [9, 11, 13], [9, 13]]);
});

test('時段和平常不一樣的那一天照那一天：沒有夜盤的只有日盤；別天照平常', () => {
  const NITE = 'NITE:A1' as InstrumentId;
  const morning = localToMicros('NITE', '2026-12-28', 8, 45);
  const axis = dayAxis(NITE, '2026-12-28');
  assert.deepEqual([axis.total, axis.minuteOf(morning), sessionBreaks(axis)], [300, 0, []]);
  assert.deepEqual([dayAxis(NITE, '2026-12-29').total, dayAxis(NITE).total, dayAxis(NITE).minuteOf(morning)], [1140, 1140, 840]);
});

const SPY = 'US:SPY' as InstrumentId;
const east = (day: string, hour: number, minute: number) => localToMicros('US', day, hour, minute);

test('美股：一整天 22 小時四段接成一條；整點寫台北時間，冬天和夏天差一小時，位置不變', () => {
  const winter = dayAxis(SPY, '2027-03-12'), summer = dayAxis(SPY, '2027-03-15');
  assert.deepEqual(winter.sessions, [
    { id: 'overnight', title: '夜盤', extended: true, offset: 0, length: 420 }, { id: 'pre', title: '盤前', extended: true, offset: 420, length: 330 },
    { id: 'regular', title: '正規盤', offset: 750, length: 390 }, { id: 'post', title: '盤後', extended: true, offset: 1140, length: 240 },
  ]);
  assert.deepEqual([winter.total, summer.total, sessionBreaks(winter)], [1380, 1380, [420, 750, 1140]]);
  assert.deepEqual([hasOutside(winter), hasOutside(dayAxis('TAIFEX:TXFR1')), hasOutside(dayAxis('SIM:A001'))], [true, false, false], '有夜盤不等於有盤外');
  // 夜盤前一晚 21:00 是第 0 分鐘，09:30 是第 750 分鐘：兩邊都一樣
  for (const [axis, day, before] of [[winter, '2027-03-12', '2027-03-11'], [summer, '2027-03-15', '2027-03-14']] as const) {
    assert.deepEqual([east(before, 21, 0), east(day, 0, 0), east(day, 9, 30), east(day, 16, 0), east(day, 19, 59)].map(axis.minuteOf), [0, 180, 750, 1140, 1379], day);
  }
  const hours = (axis: ReturnType<typeof dayAxis>) => axis.hours.map((h) => [h.m, h.hour, h.session]);
  assert.deepEqual(hours(winter).slice(0, 8), [[0, 10, 0], [60, 11, 0], [120, 12, 0], [180, 13, 0], [240, 14, 0], [300, 15, 0], [360, 16, 0], [420, 17, 1]]);
  assert.deepEqual(hours(winter).slice(13), [[780, 23, 2], [840, 0, 2], [900, 1, 2], [960, 2, 2], [1020, 3, 2], [1080, 4, 2], [1140, 5, 3], [1200, 6, 3], [1260, 7, 3], [1320, 8, 3]]);
  assert.deepEqual(hours(summer), hours(winter).map(([m, hour, session]) => [m, (hour! + 23) % 24, session]));
  const [nov5, nov8] = [dayAxis(SPY, '2027-11-05'), dayAxis(SPY, '2027-11-08')];
  assert.deepEqual([nov5.hours[0]!.hour, nov8.hours[0]!.hour], [9, 10]);
});

test('美股：一樣的時差回同一個軸（圖不用重建）；提早收盤的那一天照那一天', () => {
  assert.equal(dayAxis(SPY, '2026-12-15'), dayAxis(SPY, '2026-12-16'));
  assert.notEqual(dayAxis(SPY, '2027-03-12'), dayAxis(SPY, '2027-03-15'));
  assert.ok([dayAxis(SPY, '2027-03-12'), dayAxis(SPY, '2027-03-15')].includes(dayAxis(SPY)), '沒給日子時照現在的時差，不是冬天就是夏天');
  const early = dayAxis(SPY, '2026-12-24');
  assert.deepEqual([early.total, early.minuteOf(east('2026-12-24', 13, 0)), early.minuteOf(east('2026-12-24', 16, 59))], [1200, 960, 1199]);
  assert.deepEqual(early.hours.filter((h) => h.session === 3).map((h) => h.hour), [2, 3, 4, 5]);
});

test('美股：沒給是哪一天的照現在的時差', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2027, 6, 1) });
  assert.equal(dayAxis(SPY), dayAxis(SPY, '2027-07-01'));
  t.mock.timers.setTime(Date.UTC(2027, 11, 1));
  assert.equal(dayAxis(SPY), dayAxis(SPY, '2027-12-01'));
});

test('整點不落在市場的整點上也對（時差差半小時的時區）；往西的時區不會變成負的', () => {
  const axis = dayAxis('HALF:X1' as InstrumentId, '2026-12-01');
  assert.deepEqual(axis.hours.map((h) => [h.m, h.hour]), [[30, 22], [90, 23], [150, 0]]);
});
