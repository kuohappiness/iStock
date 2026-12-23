// 期貨近月的換月調平（docs/tasks/taifex-futures.md 第 5 段）。預期值都是寫死的，價格是自編的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { currentRolls, kindRules, levelBars, localToMicros, marketDays, mergeDailyBars, plannedSettlement, rollTable, settlementDay, venueSchedule } from '@istock/model';
import type { Bar, ContinuousRoll } from '@istock/model';
import { basisConverter, continuousSource, drawingPricesAt, placeDrawing, slotView, tradingMinuteAxis, viewValue } from '@istock/model/drawing';
import type { Drawing, DrawingContext } from '@istock/model/drawing';

const ID = 'TAIFEX:TXFR1';
const daily = (day: string, open: number, high: number, low: number, close: number): Bar => ({
  type: 'bar', v: 0, source: 'core', instrument: ID, interval: '1d', start: localToMicros('TAIFEX', day), tradingDay: day,
  ts: localToMicros('TAIFEX', day, 13, 45), open, high, low, close, volume: 10, final: true,
});
const ohlc = (bars: readonly Bar[]) => bars.map((b) => [b.tradingDay, b.open, b.high, b.low, b.close]);

test('結算日：第三個星期三；遇到休市順延到下一個有開的日子；找不到就沒有', () => {
  const rule = kindRules('TAIFEX', 'future')!.settlement!;
  assert.deepEqual(rule, { week: 3, weekday: 3, close: '13:30' });
  const open = () => true;
  // 1 號剛好是星期三（2026-07）、星期四（2026-10）、星期二（2026-12）
  assert.equal(settlementDay(rule, '2026-07', open), '2026-07-15');
  assert.equal(settlementDay(rule, '2026-10', open), '2026-10-21');
  assert.equal(settlementDay(rule, '2026-12', open), '2026-12-16');
  assert.equal(settlementDay(rule, '2026-12', (d) => d !== '2026-12-16' && d !== '2026-12-17'), '2026-12-18');
  assert.equal(plannedSettlement(rule, '2026-12'), '2026-12-16', '不看休市');
  assert.equal(settlementDay(rule, '2026-12', () => false), undefined);
  // 2026 年 2 月 18 日是春節：順延到開市的第一天
  const days = marketDays('TAIFEX');
  const february = settlementDay(rule, '2026-02', (d) => days.isOpen(d))!;
  assert.ok(february > '2026-02-18' && days.isOpen(february));
  assert.equal(kindRules('TWSE', 'stock')?.settlement, undefined, '台股沒有');
});

const ROLLS: ContinuousRoll[] = [
  { tradingDay: '2026-10-22', spread: 40 },
  { tradingDay: '2026-11-19', spread: -15 },
  { tradingDay: '2026-12-17', spread: 70 },
];

test('調平：最新的月份不動；以前的加上在它之後的每次換月；原本那一份不改', () => {
  const bars = [
    daily('2026-10-21', 22_900, 22_950, 22_850, 22_900),
    daily('2026-10-22', 22_940, 23_000, 22_930, 22_990),
    daily('2026-11-18', 23_100, 23_120, 23_000, 23_015),
    daily('2026-11-19', 23_000, 23_050, 22_990, 23_010),
    daily('2026-12-16', 23_200, 23_260, 23_190, 23_230),
    daily('2026-12-17', 23_300, 23_310, 23_280, 23_300),
  ];
  const before = structuredClone(bars);
  const out = levelBars(bars, ROLLS);
  assert.deepEqual(ohlc(out), [
    ['2026-10-21', 22_995, 23_045, 22_945, 22_995], // 40 − 15 + 70 = +95
    ['2026-10-22', 22_995, 23_055, 22_985, 23_045], // −15 + 70 = +55
    ['2026-11-18', 23_155, 23_175, 23_055, 23_070],
    ['2026-11-19', 23_070, 23_120, 23_060, 23_080], // +70
    ['2026-12-16', 23_270, 23_330, 23_260, 23_300],
    ['2026-12-17', 23_300, 23_310, 23_280, 23_300],
  ]);
  assert.deepEqual(bars, before);
  assert.equal(out[0]!.volume, 10, '量不調');
  // 順序不影響
  assert.deepEqual(levelBars(bars, [...ROLLS].reverse()), out);
  assert.deepEqual(levelBars(bars, []), bars);
});

test('缺一筆：那一次不調，其他的照調', () => {
  const rolls = [ROLLS[0]!, { tradingDay: '2026-11-19', spread: null }, ROLLS[2]!];
  const table = rollTable(rolls);
  assert.deepEqual(['2026-10-21', '2026-10-22', '2026-11-18', '2026-11-19', '2026-12-16', '2026-12-17'].map((d) => table.offsetFor(d)), [110, 70, 70, 70, 70, 0]);
});

test('還沒到的換月不算：換月那天（結算日 15:00 起的新交易日）才開始調', () => {
  assert.deepEqual(currentRolls(ROLLS, '2026-12-16').map((r) => r.tradingDay), ['2026-10-22', '2026-11-19']);
  assert.deepEqual(currentRolls(ROLLS, '2026-12-17'), ROLLS);
});

test('週 K 先調再合：換月在星期四的那一週，前三天和後兩天調的不一樣，合起來沒有跳空', () => {
  const bars = [
    daily('2026-12-14', 23_000, 23_050, 22_990, 23_040),
    daily('2026-12-16', 23_040, 23_245, 23_030, 23_230),
    daily('2026-12-17', 23_300, 23_310, 23_280, 23_290),
    daily('2026-12-18', 23_290, 23_295, 23_270, 23_280),
  ];
  const [week, ...rest] = mergeDailyBars(levelBars(bars, ROLLS), '1w');
  assert.equal(rest.length, 0);
  // 高是 23,245 + 70 = 23,315（不調會是 23,310）
  assert.deepEqual([week!.open, week!.high, week!.low, week!.close], [23_070, 23_315, 23_060, 23_280]);
});

test('畫線跟著調：錨點存真價，連續月圖上換月前的那一點加價差；換回真實價格的圖還是貼在同兩根上，換月那天跟著跳', () => {
  const axis = tradingMinuteAxis(venueSchedule('TAIFEX'));
  const at = (day: string, h: number, m = 0) => localToMicros('TAIFEX', day, h, m);
  const ctx: DrawingContext = { axis, basis: basisConverter(axis, { continuous: continuousSource(axis, ROLLS) }) };
  // 換月是結算日 15:00 那一刻：14:59 以前、日盤的還是舊的月份，15:00 起的夜盤（隔天的交易日）是新的
  const offset = (t: number) => ctx.basis.affine('futures-continuous', t)!.offset;
  assert.equal(offset(at('2026-12-16', 13, 44)), 70);
  assert.equal(offset(at('2026-12-16', 15)), 0);
  assert.equal(offset(at('2026-12-17', 2)), 0, '過了午夜');
  assert.equal(offset(at('2026-11-19', 2)), 70);
  assert.equal(offset(at('2026-11-18', 13)), 55);
  assert.deepEqual(continuousSource(axis, ROLLS).changesBetween(at('2026-11-18', 10), at('2026-12-16', 15)), [at('2026-11-18', 15), at('2026-12-16', 15)]);

  const days = ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18'];
  const view = slotView(axis, '1d', days.map((d) => at(d, 0)));
  const line: Drawing = {
    type: 'annotation', v: 0, id: 'test-line-0001', instrument: ID, kind: 'trend', basis: 'futures-continuous',
    points: [{ t: at('2026-12-15', 10), p: 23_100 }, { t: at('2026-12-18', 10), p: 23_290 }],
    style: { color: 'c1', width: 1, dash: 'solid' }, intervals: 'all', locked: false, hidden: false, revision: 0, updatedAt: 0,
  };
  const level = placeDrawing(line, view, ctx, 'futures-continuous')!;
  assert.deepEqual(level.anchors.map((a) => Math.round(a.x)), [0, 3]);
  assert.ok(Math.abs(viewValue(level, level.anchors[0]!.x, level.anchors[0]!.v) - 23_170) < 1e-6, '換月前的那一點 +70');
  assert.ok(Math.abs(viewValue(level, level.anchors[1]!.x, level.anchors[1]!.v) - 23_290) < 1e-6, '換月後的不動');
  const raw = placeDrawing(line, view, ctx, 'raw')!;
  assert.deepEqual(raw.anchors.map((a) => a.x), level.anchors.map((a) => a.x));
  assert.ok(Math.abs(viewValue(raw, raw.anchors[0]!.x, raw.anchors[0]!.v) - 23_100) < 1e-6);
  assert.ok(Math.abs(viewValue(raw, raw.anchors[1]!.x, raw.anchors[1]!.v) - 23_290) < 1e-6);
  // 同一刻，連續月的價格減真價就是那一刻的價差：換月前 70、換月起 0
  const gap = (t: number) => drawingPricesAt(line, t, ctx, 'futures-continuous')[0]! - drawingPricesAt(line, t, ctx, 'raw')[0]!;
  assert.ok(Math.abs(gap(at('2026-12-16', 13, 44)) - 70) < 1e-6);
  assert.ok(Math.abs(gap(at('2026-12-16', 15))) < 1e-6);
});
