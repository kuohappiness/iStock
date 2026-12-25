// 手機 K 線長按那一塊與時間軸標籤（src/press.ts，草稿 P09）。預期值都是寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../../../apps/server/src/markets.ts';
import { chartTime, localTextToMicros, localToMicros } from '@istock/sdk';
import type { Bar } from '@istock/sdk';
import { axisTime, blend, futureReference, outsideBar, pressInfo, pressTime, referenceClose } from '../src/press.ts';

const ID = 'TWSE:0000A1';
const bar = (day: string, hour: number, minute: number, o: number, h: number, l: number, c: number, volume = 1000): Bar =>
  ({ start: localToMicros('TWSE', day, hour, minute), tradingDay: day, open: o, high: h, low: l, close: c, volume } as Bar);
const seconds = (day: string, hour: number, minute: number) => chartTime(localToMicros('TWSE', day, hour, minute), ID);

test('時間軸標籤：分 K 寫月日加時刻，日、週 K 寫年月日，月 K 寫年月；那一塊的「時」分 K 只寫時刻', () => {
  const t = seconds('2026-12-14', 9, 40);
  assert.equal(axisTime(t, '5m'), '12/14 09:40');
  assert.equal(axisTime(t, '1d'), '2026/12/14');
  assert.equal(axisTime(t, '1w'), '2026/12/14');
  assert.equal(axisTime(t, '1mo'), '2026/12');
  assert.equal(pressTime(t, '5m'), '09:40');
  assert.equal(pressTime(t, '1d'), '12/14');
  assert.equal(pressTime(t, '1mo'), '2026/12');
});

test('昨收：分 K 是前一個交易日最後一根的收盤（同一天每一根都一樣），日 K 是前一根；前面沒有就沒有', () => {
  const minutes = [
    bar('2026-12-11', 13, 25, 100_00, 101_00, 99_00, 100_50),
    bar('2026-12-11', 13, 30, 100_50, 101_00, 100_00, 100_00),
    bar('2026-12-14', 9, 0, 101_00, 102_00, 100_50, 101_50),
    bar('2026-12-14', 9, 5, 101_50, 101_50, 99_00, 99_50),
  ];
  assert.equal(referenceClose(minutes, 0, '5m'), undefined);
  assert.equal(referenceClose(minutes, 1, '5m'), undefined);
  assert.equal(referenceClose(minutes, 2, '5m'), 100_00);
  assert.equal(referenceClose(minutes, 3, '5m'), 100_00);
  assert.equal(referenceClose(minutes, 3, '1d'), 101_50);
  assert.equal(referenceClose(minutes, 0, '1d'), undefined);
  // 日 K 的第一根：用範圍以前的那一根墊底
  assert.equal(referenceClose(minutes, 0, '1d', bar('2026-12-10', 0, 0, 98_00, 99_00, 97_00, 98_50)), 98_50);
});

test('昨收：期貨比交易日、不比日期——午夜前後的夜盤和隔天的日盤是同一天', () => {
  const f = (day: string, hour: number, tradingDay: string, close: number) => ({ start: localToMicros('TAIFEX', day, hour), tradingDay, close } as Bar);
  const bars = [f('2026-12-14', 13, '2026-12-14', 100), f('2026-12-14', 15, '2026-12-15', 101), f('2026-12-15', 0, '2026-12-15', 102), f('2026-12-15', 9, '2026-12-15', 103)];
  assert.deepEqual([1, 2, 3].map((i) => referenceClose(bars, i, '60m')), [100, 100, 100]);
});

test('昨收：美股是前一個交易日正規盤最後一根的收盤，不是盤後的', () => {
  const b = (text: string, tradingDay: string, close: number) => ({ instrument: 'US:SPY', start: localTextToMicros(text, 'US'), tradingDay, close } as Bar);
  const bars = [b('2026-12-14T15:55:00', '2026-12-14', 600), b('2026-12-14T16:00:00', '2026-12-14', 601), b('2026-12-14T19:55:00', '2026-12-14', 603), b('2026-12-14T21:00:00', '2026-12-15', 604), b('2026-12-15T09:30:00', '2026-12-15', 605)];
  assert.deepEqual([3, 4].map((i) => referenceClose(bars, i, '5m', undefined, outsideBar)), [600, 600]);
  assert.deepEqual(bars.map(outsideBar), [false, true, true, true, false]);
});

test('那一塊：時、開高低收（和昨收比上色）、量；沒有昨收不上色', () => {
  const b = bar('2026-12-14', 9, 40, 100_00, 102_00, 99_00, 101_00, 12_345_000);
  assert.deepEqual(pressInfo(b, 100_00, 2, '5m', ID), {
    time: '09:40',
    prices: [
      { label: '開', value: '100.00', dir: 'flat' },
      { label: '高', value: '102.00', dir: 'up' },
      { label: '低', value: '99.00', dir: 'down' },
      { label: '收', value: '101.00', dir: 'up' },
    ],
    volume: '12,345',
    volumeLabel: '量',
  });
  assert.deepEqual(pressInfo(b, undefined, 2, '1d', ID).prices.map((p) => p.dir), ['flat', 'flat', 'flat', 'flat']);
});

test('看起來半透明：重點色照比例疊在圖的底色上，算成不透明的色碼；看不懂的原樣', () => {
  assert.equal(blend('#4c9aff', '#000000', 0.5), '#264d80');
  assert.equal(blend('#fff', '#000', 1), '#ffffff');
  assert.equal(blend('rgb(76, 154, 255)', '#ffffff', 0), '#ffffff');
  assert.equal(blend('var(--x)', '#000', 0.5), 'var(--x)');
  assert.equal(blend('#4c9aff', 'transparent', 0.5), '#4c9aff');
});

test('大盤指數（大盤指數第 3 段）：長按那一塊的量寫「金額」與億', () => {
  const b = { ...bar('2026-12-10', 0, 0, 100, 100, 100, 100, 7_000), turnover: 1_234_000_000 };
  const x = pressInfo(b, undefined, 2, '1d', ID, true);
  assert.deepEqual([x.volumeLabel, x.volume], ['金額', '12.3億']);
  assert.equal(pressInfo(b, undefined, 0, '1d', ID, false, 'future').volume, b.volume.toLocaleString('en-US'), '期貨是口');
  const s = pressInfo(b, undefined, 2, '1d', ID);
  assert.deepEqual([s.volumeLabel, s.volume], ['量', '7']);
});

test('期貨今天那一根和參考價比：日 K 與分 K；別天、週 K、月 K、上次存著先畫的報價、股票都照舊', () => {
  const q = { tradingDay: '2026-12-15', referencePrice: 22_861 };
  const today = { tradingDay: '2026-12-15' };
  assert.deepEqual([futureReference('future', '1d', today, q), futureReference('future', '5m', today, q)], [22_861, 22_861]);
  assert.deepEqual([
    futureReference('future', '1d', { tradingDay: '2026-12-14' }, q), futureReference('future', '1w', today, q), futureReference('future', '1mo', today, q),
    futureReference('future', '1d', today, { ...q, cached: true }), futureReference('future', '1d', today, undefined), futureReference('stock', '1d', today, q), futureReference(undefined, '1d', today, q),
  ], [undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
});

test('美股：長按那一塊寫台北時間與股', () => {
  const start = localToMicros('US', '2026-12-15', 9, 30);
  const b = { start, open: 6_000_000, high: 6_000_000, low: 6_000_000, close: 6_000_000, volume: 1_234 } as Parameters<typeof pressInfo>[0];
  const x = pressInfo(b, undefined, 4, '5m', 'US:SPY', false, 'etf');
  assert.deepEqual([x.time, x.volume], ['22:30', '1,234']);
});
