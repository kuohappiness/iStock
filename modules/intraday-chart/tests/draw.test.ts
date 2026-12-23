// 今日走勢圖的幾何：預期值都是寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayAxis } from '@istock/sdk';
import { geometry, LEFT, mergePrice, minutesPerColumn, PRICE_H, PRICE_TOP, RIGHT } from '../src/draw.ts';
import type { Minute } from '../src/draw.ts';

const k = (m: number, close: number, volume = 1000, extra: Partial<Minute> = {}): Minute => ({ m, open: close, high: close, low: close, close, volume, ...extra });

test('分鐘 → x：09:00 在左邊、13:30 在右邊（扣掉左右留的空）', () => {
  const g = geometry([k(0, 100)], 100, 270 + LEFT + RIGHT, { total: 270 })!;
  assert.equal(g.x(0), LEFT);
  assert.equal(g.x(270), LEFT + 270);
  assert.equal(g.x(60), LEFT + 60);
  assert.equal(g.x(-5), LEFT, '開盤前的算在開盤');
});

test('上下的比例放得下最高、最低、昨收與均價；開、高、低標在第一次到的那一分鐘', () => {
  const minutes = [k(0, 100, 1000, { open: 99, low: 98 }), k(1, 110, 1000, { high: 112 }), k(2, 104, 2000), k(3, 112, 0)];
  const g = geometry(minutes, 95, 300, { total: 270 })!;
  assert.equal(g.y(112), PRICE_TOP);
  assert.equal(g.y(95), PRICE_TOP + PRICE_H, '昨收比最低還低：在最下面');
  assert.deepEqual(g.open, { m: 0, price: 99 });
  assert.deepEqual(g.high, { m: 1, price: 112 }, '同樣是 112，算第一次到的那一分鐘');
  assert.deepEqual(g.low, { m: 0, price: 98 });
  assert.deepEqual(g.last, { m: 3, price: 112 });
  // 均價：(100×1000 + 110×1000 + 104×2000) ÷ 4000 = 104.5
  assert.equal(g.avg, 104.5);
});

test('量柱：最大的一根畫滿量的高度；和前一分鐘比漲跌（第一根和開盤比）；沒有量的不畫', () => {
  const minutes = [k(0, 100, 500, { open: 99 }), k(1, 99, 1000), k(2, 99, 0)];
  const g = geometry(minutes, 100, 300, { total: 270 })!;
  assert.deepEqual(g.bars.map((b) => b.dir), ['up', 'down', 'flat']);
  assert.deepEqual(g.bars.map((b) => b.h), [13, 26, 0]);
});

test('沒有成交時沒有圖；價格都一樣時上下各留 1%', () => {
  assert.equal(geometry([], 100, 300, { total: 270 }), undefined);
  const g = geometry([k(0, 10000)], 10000, 300, { total: 270 })!;
  assert.equal(g.y(10100), PRICE_TOP);
  assert.equal(g.y(9900), PRICE_TOP + PRICE_H);
});

test('報價比 1 分 K 早到：同一分鐘改收盤價與高低，新的一分鐘接在後面，比最後一分鐘舊的不動', () => {
  const minutes = [k(0, 100), k(1, 101)];
  mergePrice(minutes, 1, 103);
  assert.deepEqual(minutes[1], { m: 1, open: 101, high: 103, low: 101, close: 103, volume: 1000 });
  mergePrice(minutes, 2, 99);
  assert.deepEqual(minutes[2], { m: 2, open: 99, high: 99, low: 99, close: 99, volume: 0 });
  mergePrice(minutes, 0, 50);
  assert.equal(minutes[0]!.close, 100);
});

test('開盤後第幾分鐘：台北 09:00 是 0、13:30 是 270', () => {
  const at = (h: number, m: number) => Date.UTC(2026, 11, 1, h - 8, m) * 1000;
  assert.equal(dayAxis('SIM:A001').minuteOf(at(9, 0)), 0);
  assert.equal(dayAxis('SIM:A001').minuteOf(at(13, 30)), 270);
});

test('手機：價格軸固定在漲停到跌停（使用者 2026-12-14），漲停在價格區最上面、跌停在最下面、昨收在中間；左邊留價格軸的寬', async () => {
  const { fillDims } = await import('../src/draw.ts');
  const dims = fillDims(260);
  const minutes = [k(0, 10000), k(30, 10100)];
  const g = geometry(minutes, 10000, 390, { total: 270, range: { hi: 11000, lo: 9000 }, dims })!;
  assert.equal(g.y(11000), dims.priceTop);
  assert.equal(g.y(9000), dims.priceTop + dims.priceH);
  assert.equal(g.y(10000), dims.priceTop + dims.priceH / 2);
  assert.equal(g.x(0), dims.left, '09:00 從價格軸右邊開始');
  assert.equal(g.x(270), 390 - dims.right);
  assert.ok(dims.priceTop >= 26, '漲停那一格離上面的分頁列留一點距離（使用者 2026-12-15）');
  assert.ok(dims.volTop + dims.volH < dims.axisY && dims.axisY <= 260, '量柱、時間軸都在圖裡');
});

test('手機：上層很矮（150、170 px）時，時間軸也不會壓到量柱，價格區在量柱上面（審查 4）', async () => {
  const { fillDims } = await import('../src/draw.ts');
  for (const h of [150, 170, 228, 400]) {
    const d = fillDims(h);
    assert.ok(d.priceTop + d.priceH < d.volTop, `${h}：價格區在量柱上面`);
    assert.ok(d.volTop + d.volH + 10 <= d.axisY, `${h}：時間軸的字在量柱下面`);
    assert.ok(d.axisY <= h, `${h}：時間軸在圖裡`);
  }
});

test('手機：沒有漲跌幅限制、超出 ±10% 的走勢照樣放得下（範圍往外撐）', () => {
  const g = geometry([k(0, 10000), k(1, 12500, 1000, { high: 12600 })], 10000, 390, { total: 270, range: { hi: 11000, lo: 9000 } })!;
  assert.equal(g.y(12600), PRICE_TOP);
  assert.equal(g.y(9000), PRICE_TOP + PRICE_H);
});

test('axisWidth：放得下最長的價格，至少原本的寬（大盤指數第 2 段）', async () => {
  const { axisWidth, AXIS_W } = await import('../src/draw.ts');
  assert.equal(axisWidth(['13.55', '11.15']), AXIS_W);
  assert.equal(axisWidth(['25690.40', '21019.42']), 78);
});

test('indexRange：指數以昨收為中心上下一樣，放得下今天的高低，至少 ±0.5%，外加一成', async () => {
  const { indexRange } = await import('../src/draw.ts');
  assert.deepEqual(indexRange(2000000, []), { hi: 2011000, lo: 1989000 });
  assert.deepEqual(indexRange(2000000, [2030000, 1990000]), { hi: 2033000, lo: 1967000 });
});

test('接在 K 線旁邊（電腦版第 6 段）：分鐘與價格照共用的座標換算，自己的範圍不看；沒給座標時照舊', () => {
  const minutes = [k(0, 100), k(10, 110)];
  const g = geometry(minutes, 90, 300, { total: 270, range: { hi: 200, lo: 50 }, coords: { x: (m) => 10 + m * 2, y: (p) => 500 - p } })!;
  assert.equal(g.line, '10,400 30,390');
  assert.equal(g.refY, 410);
  assert.equal(g.area, '10,400 30,390 30,410 10,410');
  assert.deepEqual(g.bars.map((b) => b.x), [10, 30]);
});

test('量柱：一個像素擠進 2.5 分鐘以上才幾分鐘併一根（量加起來、方向和前一根的收盤比）；台股最窄也不併', () => {
  assert.deepEqual([minutesPerColumn(270, 115), minutesPerColumn(1140, 460), minutesPerColumn(1140, 300)], [1, 1, 4]);
  const minutes = [k(0, 100, 5), k(1, 101, 5), k(3, 99, 10), k(4, 102, 40), k(840, 98, 1)];
  const g = geometry(minutes, 100, 300 + LEFT + RIGHT, { total: 1140 })!;
  assert.deepEqual(g.bars.map((b) => [b.x, b.h, b.dir]), [[12, 13, 'down'], [13.1, 26, 'up'], [233.1, 1, 'down']]);
  assert.equal(g.line.split(' ').length, 5, '走勢線照樣一分鐘一點');
  // 接在 K 線旁邊：看那一塊畫得多寬，不是整張圖多寬
  assert.equal(geometry(minutes, 100, 1200, { total: 1140, coords: { x: (m) => m / 4, y: (p) => p } })!.bars.length, 3);
});
