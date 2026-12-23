// 頂端指數的純計算（src/core.ts）：要寫的字、今天的小走勢的點。預期值是手算的字面值。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Bar, InstrumentId, Quote } from '@istock/sdk';
import { DayPoints, referenceY, sparkPath, topText } from '../src/core.ts';
import { dayAxis, MARKET_INDICES, resolveIndex } from '@istock/sdk';

const ID = 'SIM:IX0001' as InstrumentId;
const quote = (last: number | undefined, referencePrice: number | undefined): Quote => ({
  instrument: ID, name: '加權指數', priceDecimals: 2, referencePrice, last, open: undefined, high: undefined, low: undefined, volume: undefined,
  ts: undefined, fromSnapshot: false, streamed: true, live: true, trial: false,
});
// 2026-12-15 台北 09:00 = 01:00 UTC
const at = (hh: number, mm: number) => (Date.UTC(2026, 11, 15, hh - 8, mm) * 1000);

test('topText：5 位數加兩位小數；漲跌點數只寫數字、方向另外給；幅度帶正負號', () => {
  assert.deepEqual(topText('加權', quote(2345678, 2333333)), { last: '23456.78', diff: '123.45', pct: '+0.53%', dir: 'up', label: '加權 23456.78，上漲 123.45 點，+0.53%' });
  const down = topText('加權', quote(2320000, 2333333));
  assert.equal(down.diff, '133.33');
  assert.equal(down.pct, '-0.57%');
  assert.equal(down.dir, 'down');
  assert.equal(topText('加權', quote(2333333, 2333333)).dir, 'flat');
});

test('topText：還沒有成交、沒有參考價寫「—」，不寫漲跌', () => {
  assert.deepEqual(topText('加權', quote(undefined, 2333333)), { last: '—', diff: '', pct: '', dir: '', label: '加權 —' });
  assert.deepEqual(topText('加權', undefined), { last: '—', diff: '', pct: '', dir: '', label: '加權 —' });
  assert.equal(topText('加權', quote(2345678, undefined)).diff, '');
});

test('minuteOf：台北 09:00 是 0、13:29 是 269，開盤前是負的', () => {
  assert.equal(dayAxis(ID).minuteOf(at(9, 0)), 0);
  assert.equal(dayAxis(ID).minuteOf(at(13, 29)), 269);
  assert.equal(dayAxis(ID).minuteOf(at(8, 59)), -1);
});

const bar = (interval: string, start: number, close: number) => ({ type: 'bar', instrument: ID, interval, start, tradingDay: new Date((start + 8 * 3600_000_000) / 1000).toISOString().slice(0, 10), close } as unknown as Bar);
// 2026-12-14（前一天）台北的時間
const yday = (hh: number, mm: number) => at(hh, mm) - 86_400_000_000;
const live = (ts: number, last: number, extra: Partial<Quote> = {}): Quote => ({ ...quote(last, 2300000), ts, ...extra });

test('DayPoints.bars：只留 1 分 K、一般交易時段裡的', () => {
  const p = new DayPoints();
  p.bars([bar('1m', at(8, 59), 1), bar('1m', at(9, 0), 2), bar('5m', at(9, 5), 3), bar('1m', at(13, 30), 4), bar('1m', at(10, 0), 5)], ID);
  assert.deepEqual([...p.points], [[0, 2], [60, 5]]);
});

test('DayPoints.quote：開 App 先畫的那一份（cached，昨天 11:00 存的）不接進走勢（獨立查核 S1）', () => {
  const p = new DayPoints();
  assert.equal(p.quote(live(yday(11, 0), 2250000, { cached: true }), ID), 'none');
  p.bars([bar('1m', at(9, 0), 2310000), bar('1m', at(9, 1), 2311000)], ID);
  assert.deepEqual([...p.points], [[0, 2310000], [1, 2311000]]);
  assert.equal(p.quote(live(at(9, 2), 2312000), ID), 'point');
  assert.deepEqual([...p.points.keys()], [0, 1, 2]);
});

test('DayPoints.quote：換了一天清掉昨天的點、回 day（要重拿 1 分 K）；昨天的 1 分 K 不收', () => {
  const p = new DayPoints();
  assert.equal(p.quote(live(yday(13, 0), 2250000), ID), 'point');
  assert.equal(p.quote(live(at(9, 0), 2310000), ID), 'day');
  assert.deepEqual([...p.points], [[0, 2310000]]);
  p.bars([bar('1m', yday(10, 0), 1)], ID);
  assert.deepEqual([...p.points], [[0, 2310000]]);
  // 同一分鐘同一個值：沒變
  assert.equal(p.quote(live(at(9, 0), 2310000), ID), 'none');
});

test('DayPoints.bars：最新一筆報價那一分鐘不蓋（報價比拿 K 那一刻新）；clear 之後照收', () => {
  const p = new DayPoints();
  p.quote(live(at(9, 5), 2320000), ID);
  p.bars([bar('1m', at(9, 4), 2318000), bar('1m', at(9, 5), 2319000)], ID);
  assert.deepEqual([...p.points].sort((a, b) => a[0] - b[0]), [[4, 2318000], [5, 2320000]]);
  p.clear();
  p.bars([bar('1m', at(9, 5), 2319000)], ID);
  assert.deepEqual([...p.points], [[5, 2319000]]);
});

test('sparkPath：橫軸一整天（第 0 分在 0、第 269 分在寬度），上下用參考價與走勢的高低畫滿、留 pad', () => {
  const pts = new Map([[0, 100], [269, 200]]);
  assert.equal(sparkPath(pts, 270, 150, 64, 18), 'M0 16.5 L64 1.5');
  assert.equal(referenceY(pts, 150, 18), 9);
  // 參考價在走勢外面也放得下
  assert.equal(sparkPath(new Map([[0, 100], [269, 100]]), 270, 200, 64, 18), 'M0 16.5 L64 16.5');
  assert.equal(referenceY(new Map([[0, 100]]), 200, 18), 1.5);
  assert.equal(sparkPath(new Map(), 270, 100, 64, 18), '');
  assert.equal(referenceY(new Map(), 100, 18), undefined);
  // 只有一點：畫一小段，看得到現在在哪；高低一樣放中間
  assert.equal(sparkPath(new Map([[0, 100]]), 270, undefined, 64, 18), 'M0 9 L2 9');
});

test('橫軸照那個市場的一整天；換日看報價的交易日，不看日期（夜盤過了午夜接著長）', () => {
  assert.equal(sparkPath(new Map([[0, 100], [1139, 200]]), 1140, 150, 64, 18), 'M0 16.5 L64 1.5');
  const TX = 'TAIFEX:TXFR1' as InstrumentId;
  const p = new DayPoints();
  assert.equal(p.quote(live(yday(23, 59), 100, { tradingDay: '2026-12-15' }), TX), 'point');
  assert.equal(p.quote(live(at(0, 1), 101, { tradingDay: '2026-12-15' }), TX), 'point');
  assert.deepEqual([...p.points], [[539, 100], [541, 101]]);
  assert.equal(p.quote(live(at(15, 0), 102, { tradingDay: '2026-12-16' }), TX), 'day');
});

test('MARKET_INDICES／resolveIndex：照順序找商品清單裡種類是 index 的；沒有是 undefined', () => {
  const taiex = MARKET_INDICES[0]!;
  assert.equal(taiex.name, '加權');
  const [real, sim] = taiex.ids;
  assert.equal(taiex.ids.length, 2);
  assert.ok(sim!.startsWith('SIM:'), '模擬行情的排在最後');
  assert.equal(resolveIndex(taiex, (id) => (id === real || id === sim ? { kind: 'index' } : undefined)), real);
  assert.equal(resolveIndex(taiex, (id) => (id === sim ? { kind: 'index' } : undefined)), sim);
  assert.equal(resolveIndex(taiex, () => ({ kind: 'stock' })), undefined);
  assert.equal(resolveIndex(taiex, () => undefined), undefined);
});
