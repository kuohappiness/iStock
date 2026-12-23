// 手機自選股的純計算（docs/plans/ui-design.md〈手機版（談定的樣子）〉自選股頁）：排序、走勢簡圖的比例與點的位置、走勢那一格的寬度。
// 預期值都是寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayAxis } from '@istock/sdk';
import type { Quote } from '@istock/sdk';
import { nextSort, sortIds } from '../src/sort.ts';
import { PAD, ROW_H, scaleOf, sparkXY, yOf } from '../src/mini.ts';
import { sparkWidth } from '../src/phone.ts';

const quote = (last: number | undefined, ref: number | undefined, volume?: number): Quote => ({
  instrument: 'SIM:X', name: 'x', priceDecimals: 2, referencePrice: ref, last, volume, fromSnapshot: false, live: true,
} as Quote);

test('排序：同一欄連點是降冪 → 升冪 → 回到預設；點別的欄從降冪開始', () => {
  let s = nextSort(undefined, 'pct');
  assert.deepEqual(s, { key: 'pct', dir: 'desc' });
  s = nextSort(s, 'pct');
  assert.deepEqual(s, { key: 'pct', dir: 'asc' });
  assert.equal(nextSort(s, 'pct'), undefined);
  assert.deepEqual(nextSort({ key: 'pct', dir: 'asc' }, 'last'), { key: 'last', dir: 'desc' });
});

test('排序：幅度照漲跌的比例；沒有值的不管升降都排最後；一樣的照原本的順序', () => {
  const q: Record<string, Quote> = {
    'SIM:A': quote(10500, 10000), // +5%
    'SIM:B': quote(990, 1000), // -1%
    'SIM:C': quote(undefined, 1000), // 還沒成交
    'SIM:D': quote(2100, 2000), // +5%，和 A 一樣
    'SIM:E': quote(1000, 1000), // 0
  };
  const ids = ['SIM:A', 'SIM:B', 'SIM:C', 'SIM:D', 'SIM:E'];
  assert.deepEqual(sortIds(ids, { key: 'pct', dir: 'desc' }, (id) => q[id]), ['SIM:A', 'SIM:D', 'SIM:E', 'SIM:B', 'SIM:C']);
  assert.deepEqual(sortIds(ids, { key: 'pct', dir: 'asc' }, (id) => q[id]), ['SIM:B', 'SIM:E', 'SIM:A', 'SIM:D', 'SIM:C']);
  assert.deepEqual(sortIds(ids, { key: 'diff', dir: 'desc' }, (id) => q[id]), ['SIM:A', 'SIM:D', 'SIM:E', 'SIM:B', 'SIM:C']);
  assert.deepEqual(sortIds(ids, undefined, (id) => q[id]), ids);
  assert.deepEqual(sortIds(['SIM:20', 'SIM:3', 'SIM:100'], { key: 'symbol', dir: 'asc' }, () => undefined), ['SIM:100', 'SIM:20', 'SIM:3']);
});

test('走勢簡圖：上下的比例放得下所有的值；一樣高時畫在中間', () => {
  assert.deepEqual(scaleOf([100, undefined, 90, 120]), { lo: 90, hi: 120 });
  assert.equal(scaleOf([undefined]), undefined);
  const s = { lo: 90, hi: 120 };
  assert.equal(yOf(s, 120), PAD);
  assert.equal(yOf(s, 90), ROW_H - PAD);
  assert.equal(yOf(s, 105), 25.5);
  assert.equal(yOf({ lo: 100, hi: 100 }, 100), ROW_H / 2);
});

test('走勢簡圖：點照分鐘排好、畫滿整格（第一分鐘在最左、最後一分鐘在最右）', () => {
  const points = new Map([[30, 105], [0, 120], [10, 90]]);
  assert.deepEqual(sparkXY(points, { lo: 90, hi: 120 }, 60), [{ x: 0, y: 9 }, { x: 20, y: 42 }, { x: 60, y: 25.5 }]);
  assert.deepEqual(sparkXY(new Map([[5, 100]]), { lo: 100, hi: 100 }, 60), [{ x: 0, y: 25.5 }]);
});

test('開盤後第幾分鐘：09:00 是 0，13:30 是 270', () => {
  // SIM 的時區是台北（+08:00）：2026-12-01 09:00 = 01:00 UTC
  const at = (h: number, m: number) => Date.UTC(2026, 11, 1, h - 8, m) * 1000;
  assert.equal(dayAxis('SIM:A001').minuteOf(at(9, 0)), 0);
  assert.equal(dayAxis('SIM:A001').minuteOf(at(13, 30)), 270);
});

test('走勢那一格的寬度：畫面寬扣掉股名、成交、幅度；太窄時至少 56', () => {
  assert.equal(sparkWidth(390), 72);
  assert.equal(sparkWidth(430), 112);
  assert.equal(sparkWidth(300), 56);
});

test('手機每列的 K 棒用同一把尺：昨收在正中間，上下到 ±10%（使用者 2026-12-14）；漲 6% 比漲 2% 長三倍，超過 10% 的貼在邊上', async () => {
  const { candleScale, clampY } = await import('../src/mini.ts');
  const s = candleScale(10000, 10)!;
  assert.deepEqual(s, { lo: 9000, hi: 11000 });
  assert.equal(candleScale(undefined, 10), undefined);
  const mid = yOf(s, 10000);
  assert.equal(mid, ROW_H / 2);
  const up2 = mid - yOf(s, 10200);
  const up6 = mid - yOf(s, 10600);
  assert.ok(Math.abs(up6 - 3 * up2) < 0.2, `${up2} ${up6}`);
  assert.ok(yOf(s, 9800) > mid, '跌的在昨收線下面');
  assert.equal(clampY(yOf(s, 12000)), 0);
  assert.equal(clampY(yOf(s, 8000)), ROW_H);
});

test('照量排序：指數那一格寫成交金額，當成沒有值排在最後（升冪降冪都是）', () => {
  const q: Record<string, Quote> = {
    'SIM:A': quote(100, 100, 3_000), 'SIM:IX': { ...quote(100, 100, 9_000_000), turnover: 1e11, index: true }, 'SIM:B': quote(100, 100, 5_000),
  };
  const ids = ['SIM:IX', 'SIM:A', 'SIM:B'];
  assert.deepEqual(sortIds(ids, { key: 'volume', dir: 'desc' }, (id) => q[id]), ['SIM:B', 'SIM:A', 'SIM:IX']);
  assert.deepEqual(sortIds(ids, { key: 'volume', dir: 'asc' }, (id) => q[id]), ['SIM:A', 'SIM:B', 'SIM:IX']);
  // 期貨的量是口：照畫面上的數字比（4 口排在 3 張和 5 張中間）
  const withFuture: Record<string, Quote> = { ...q, 'SIM:F': { ...quote(100, 100, 4), future: true } };
  assert.deepEqual(sortIds([...ids, 'SIM:F'], { key: 'volume', dir: 'desc' }, (id) => withFuture[id]), ['SIM:B', 'SIM:F', 'SIM:A', 'SIM:IX']);
});
