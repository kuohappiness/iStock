// 電腦版 K 線左上角的資訊列（src/info.ts，docs/tasks/desktop-layout.md 第 4 段第 3 點）。預期值都是寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localToMicros } from '@istock/sdk';
import type { Bar } from '@istock/sdk';
import { barDate, chartDate, infoText, tickLabel, volumeValue } from '../src/info.ts';

const ID = 'TWSE:0000A1';
const bar = (day: string, hour: number, minute: number, o: number, h: number, l: number, c: number, volume: number): Bar =>
  ({ start: localToMicros('TWSE', day, hour, minute), open: o, high: h, low: l, close: c, volume } as Bar);

test('日期：日、週 K 寫年月日與星期，月 K 只寫年月，分 K 寫月日、星期與台北的時分', () => {
  const start = localToMicros('TWSE', '2026-12-10', 10, 32);
  assert.equal(barDate(start, ID, '1d'), '2026/12/10 四');
  assert.equal(barDate(start, ID, '1w'), '2026/12/10 四');
  assert.equal(barDate(start, ID, '1mo'), '2026/12');
  assert.equal(barDate(start, ID, '5m'), '12/10 四 10:32');
  // 台北的半夜 0 點（UTC 前一天 16 點）還是當天
  assert.equal(barDate(localToMicros('TWSE', '2026-12-13', 0, 0), ID, '1d'), '2026/12/13 日');
});

test('開高低收照小數位數寫；漲跌和前一根收盤比，三角形的方向另外給、數字不帶正負號；量寫成張', () => {
  const prev = bar('2026-12-09', 0, 0, 8600, 8800, 8550, 8750, 1_000_000);
  const x = infoText(bar('2026-12-10', 0, 0, 8690, 8700, 8610, 8640, 9_262_400), prev, 2, '1d', ID);
  assert.equal(x.date, '2026/12/10 四');
  assert.deepEqual(x.prices, [{ label: '開', value: '86.90' }, { label: '高', value: '87.00' }, { label: '低', value: '86.10' }, { label: '收', value: '86.40' }]);
  assert.deepEqual(x.change, { dir: 'down', diff: '1.10', pct: '-1.26%' });
  assert.equal(x.volume, '9,262');
  assert.deepEqual(infoText(bar('2026-12-10', 0, 0, 1, 1, 1, 8800, 0), prev, 2, '1d', ID).change, { dir: 'up', diff: '0.50', pct: '+0.57%' });
  assert.deepEqual(infoText(bar('2026-12-10', 0, 0, 1, 1, 1, 8750, 0), prev, 2, '1d', ID).change, { dir: 'flat', diff: '0.00', pct: '0.00%' });
});

test('第一根沒有前一根：不寫漲跌', () => {
  assert.equal(infoText(bar('2026-12-10', 0, 0, 100, 100, 100, 100, 0), undefined, 0, '1d', ID).change, undefined);
});

test('時間軸的刻度：年寫 2026、月寫 3月、日寫 16，時分交給圖表（null）', () => {
  const sec = Date.UTC(2026, 2, 16, 10, 30) / 1000;
  assert.equal(tickLabel(sec, 0), '2026');
  assert.equal(tickLabel(sec, 1), '3月');
  assert.equal(tickLabel(sec, 2), '16');
  assert.equal(tickLabel(sec, 3), null);
  assert.equal(chartDate(sec, '1d'), '2026/03/16 一');
});

test('還原 K 的價格是乘上因子的小數：先四捨五入到最小單位再寫，漲跌用四捨五入後的收盤相減', () => {
  const prev = bar('2026-12-09', 0, 0, 1, 1, 1, 53493.9393939, 0);
  const x = infoText(bar('2026-12-10', 0, 0, 48057.9545454545, 50126.515151515, 47000.49, 53590.151515151, 0), prev, 2, '1d', ID);
  assert.deepEqual(x.prices, [{ label: '開', value: '480.58' }, { label: '高', value: '501.27' }, { label: '低', value: '470.00' }, { label: '收', value: '535.90' }]);
  assert.deepEqual(x.change, { dir: 'up', diff: '0.96', pct: '+0.18%' });
  // 兩個收盤四捨五入後一樣（100.00），沒四捨五入的差是 0.8：寫平盤
  assert.deepEqual(infoText(bar('2026-12-10', 0, 0, 1, 1, 1, 10000.4, 0), bar('2026-12-09', 0, 0, 1, 1, 1, 9999.6, 0), 2, '1d', ID).change, { dir: 'flat', diff: '0.00', pct: '0.00%' });
});

test('大盤指數（大盤指數第 3 段）：量那一格寫成交金額（億，不帶單位），沒有成交金額寫 —', () => {
  const b = { ...bar('2026-12-10', 0, 0, 100, 100, 100, 100, 7_000), turnover: 345_678_000_000 };
  assert.equal(infoText(b, undefined, 2, '1d', ID, true).volume, '3,457');
  assert.equal(infoText(bar('2026-12-10', 0, 0, 100, 100, 100, 100, 7_000), undefined, 2, '1d', ID, true).volume, '—');
  assert.equal(infoText(b, undefined, 2, '1d', ID).volume, '7', '股票照張');
  assert.equal(infoText(b, undefined, 0, '1d', ID, false, 'future').volume, '7,000', '期貨是口');
});

test('成交量那一格的高度：指數畫成交金額（億），沒有成交金額畫 0；股票畫量', () => {
  const b = { ...bar('2026-12-10', 0, 0, 100, 100, 100, 100, 7_000), turnover: 345_600_000_000 };
  assert.equal(volumeValue(b, true), 3456);
  assert.equal(volumeValue(bar('2026-12-10', 0, 0, 100, 100, 100, 100, 7_000), true), 0);
  assert.equal(volumeValue(b, false), 7_000);
});

test('美股：分 K 寫台北時間，日 K 寫交易日；量寫股', () => {
  const at = (hour: number, minute: number) => localToMicros('US', '2026-12-15', hour, minute);
  assert.equal(barDate(at(15, 0), 'US:SPY', '5m'), '12/16 三 04:00');
  assert.equal(barDate(at(0, 0), 'US:SPY', '1d'), '2026/12/15 二');
  const b = { ...bar('2026-12-15', 0, 0, 6_000_000, 6_001_230, 5_990_000, 6_000_100, 1_234), start: at(9, 30) };
  const x = infoText(b, undefined, 4, '5m', 'US:SPY', false, 'etf');
  assert.deepEqual([x.date, x.volume, x.prices.map((p) => p.value)], ['12/15 二 22:30', '1,234', ['600.00', '600.123', '599.00', '600.01']]);
});
