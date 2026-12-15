// 頂端指數的純計算（src/core.ts）：要寫的字、今天的小走勢的點。預期值是手算的字面值。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Bar, InstrumentId, Quote } from '@istock/sdk';
import { minuteOf, pointsOf, referenceY, sparkPath, topText } from '../src/core.ts';
import { MARKET_INDICES, resolveIndex } from '@istock/sdk';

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
  assert.equal(minuteOf(at(9, 0), ID), 0);
  assert.equal(minuteOf(at(13, 29), ID), 269);
  assert.equal(minuteOf(at(8, 59), ID), -1);
});

test('pointsOf：只留 1 分 K、一般交易時段裡的', () => {
  const bar = (interval: string, start: number, close: number) => ({ type: 'bar', instrument: ID, interval, start, close } as unknown as Bar);
  const m = pointsOf([bar('1m', at(8, 59), 1), bar('1m', at(9, 0), 2), bar('5m', at(9, 5), 3), bar('1m', at(13, 30), 4), bar('1m', at(10, 0), 5)], ID);
  assert.deepEqual([...m], [[0, 2], [60, 5]]);
});

test('sparkPath：橫軸一整天（第 0 分在 0、第 269 分在寬度），上下用參考價與走勢的高低畫滿、留 pad', () => {
  const pts = new Map([[0, 100], [269, 200]]);
  assert.equal(sparkPath(pts, 150, 64, 18), 'M0 16.5 L64 1.5');
  assert.equal(referenceY(pts, 150, 18), 9);
  // 參考價在走勢外面也放得下
  assert.equal(sparkPath(new Map([[0, 100], [269, 100]]), 200, 64, 18), 'M0 16.5 L64 16.5');
  assert.equal(referenceY(new Map([[0, 100]]), 200, 18), 1.5);
  assert.equal(sparkPath(new Map(), 100, 64, 18), '');
  assert.equal(referenceY(new Map(), 100, 18), undefined);
  // 只有一點：畫一小段，看得到現在在哪；高低一樣放中間
  assert.equal(sparkPath(new Map([[0, 100]]), undefined, 64, 18), 'M0 9 L2 9');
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
