// 換月落在圖上的哪一根、指到時寫什麼（src/rolls.ts，docs/tasks/taifex-futures.md 第 5 段）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localToMicros } from '@istock/sdk';
import type { Bar, ContinuousRoll } from '@istock/sdk';
import { rollMarks, rollText } from '../src/rolls.ts';

const bar = (tradingDay: string, start = localToMicros('TAIFEX', tradingDay)): Bar => ({ start, tradingDay, open: 1, high: 1, low: 1, close: 1, volume: 1 } as Bar);
const at = (day: string, h: number, m = 0) => localToMicros('TAIFEX', day, h, m);
const ROLLS: ContinuousRoll[] = [{ tradingDay: '2026-12-17', spread: 70 }, { tradingDay: '2026-11-19', spread: null }];

test('日 K：新的月份第一天那一根；那天沒有 K 棒就是之後的第一根；圖上第一根以前的、圖上還沒有的不標', () => {
  const days = ['2026-11-18', '2026-11-19', '2026-12-16', '2026-12-17', '2026-12-18'].map((d) => bar(d));
  assert.deepEqual(rollMarks(days, ROLLS, '1d'), [{ start: days[1]!.start, spread: null }, { start: days[3]!.start, spread: 70 }]);
  assert.deepEqual(rollMarks(days.filter((b) => b.tradingDay !== '2026-12-17'), ROLLS, '1d').map((m) => m.start), [days[1]!.start, days[4]!.start]);
  assert.deepEqual(rollMarks(days.slice(2), ROLLS, '1d').map((m) => m.start), [days[3]!.start], '換月在圖的範圍以前');
  assert.deepEqual(rollMarks(days.slice(3), ROLLS, '1d').map((m) => m.start), [days[3]!.start], '第一根剛好是換月那天');
  assert.deepEqual(rollMarks(days.slice(0, 3), ROLLS, '1d').map((m) => m.start), [days[1]!.start], '圖上還沒有那一天');
  assert.deepEqual(rollMarks([], ROLLS, '1d'), []);
});

test('分 K：結算日 15:00 的夜盤第一根（交易日是隔天）', () => {
  const bars = [bar('2026-12-16', at('2026-12-16', 13, 25)), bar('2026-12-17', at('2026-12-16', 15)), bar('2026-12-17', at('2026-12-16', 15, 5)), bar('2026-12-17', at('2026-12-17', 8, 45))];
  assert.deepEqual(rollMarks(bars, ROLLS, '5m'), [{ start: at('2026-12-16', 15), spread: 70 }]);
});

test('週 K、月 K：換月那天所在的那一根，不是下一根', () => {
  const weeks = ['2026-11-16', '2026-11-23', '2026-12-14', '2026-12-21'].map((d) => bar(d));
  assert.deepEqual(rollMarks(weeks, ROLLS, '1w').map((m) => m.start), [weeks[0]!.start, weeks[2]!.start]);
  const months = ['2026-11-02', '2026-12-01'].map((d) => bar(d));
  assert.deepEqual(rollMarks(months, ROLLS, '1mo').map((m) => m.start), months.map((b) => b.start));
});

test('寫的字：正負號與小數位數；沒有價差的寫沒調', () => {
  assert.equal(rollText({ spread: 70 }, 0), '+70 點');
  assert.equal(rollText({ spread: -15 }, 0), '−15 點');
  assert.equal(rollText({ spread: 0 }, 0), '0 點');
  assert.equal(rollText({ spread: null }, 0), '缺價差，沒調');
});
