// 盤中軸（src/day-axis.ts，台指期第 4 段）：時間點 → 第幾分鐘、哪幾個整點寫字。預期值是手算的字面值。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localToMicros } from '@istock/model';
import { dayAxis, hourLabels, sessionBreaks } from '../src/index.ts';
import type { InstrumentId } from '../src/index.ts';
import '../../model/tests/fake-markets.ts';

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
