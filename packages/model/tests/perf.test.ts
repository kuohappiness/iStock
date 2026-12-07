// 效能紀錄的摘要（docs/tasks/skeleton.md 5c 第 1 點、5-13 的計算那一半）：最近排名法、分組、被蓋掉的比例、掉格。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { droppedFrames, nearestRank, parsePerfReport, summarizePerf } from '@istock/model';
import type { PerfSwitch } from '@istock/model';

const sw = (priceMs: number | null, chart2Ms: number | null, extra: Partial<PerfSwitch> = {}, cond: Partial<PerfSwitch['condition']> = {}): PerfSwitch => ({
  condition: { source: 'memory', interval: '1d', adjusted: false, fromBackground: false, cellular: false, auto: false, rttMs: 12, ...cond },
  input: 'key', repeat: false, priceMs, dataAgeMs: 100, chart1Ms: chart2Ms === null ? null : chart2Ms - 16, chart2Ms, interrupted: false, ...extra,
});

test('最近排名法：第 ⌈q × n⌉ 個', () => {
  const values = Array.from({ length: 20 }, (_, i) => i + 1);
  assert.equal(nearestRank(values, 0.95), 19);
  assert.equal(nearestRank(values, 0.5), 10);
  assert.equal(nearestRank([7], 0.95), 7);
  assert.ok(Number.isNaN(nearestRank([], 0.5)));
});

test('摘要：照情況分組；p95 只算畫完的，被蓋掉的另外算比例；趕上下一個畫面的比例', () => {
  const switches = [
    ...Array.from({ length: 20 }, (_, i) => sw(i + 1, 100 + i)),
    sw(null, null, { interrupted: true }),
    sw(5, 40, {}, { source: 'network', adjusted: true, rttMs: null }),
  ];
  const groups = summarizePerf({ frameMs: 10, switches });
  assert.deepEqual(groups.map((g) => g.key), ['memory｜1d｜前景｜一般網路｜手動', 'network｜1d+還原｜前景｜一般網路｜手動']);
  const g = groups[0]!;
  assert.equal(g.total, 21);
  assert.equal(g.interruptedRatio, 1 / 21);
  assert.deepEqual(g.price, { count: 20, median: 10, p95: 19, max: 20 });
  assert.deepEqual(g.chart, { count: 20, median: 109, p95: 118, max: 119 });
  // 價格延遲 ≤ 15 毫秒（正常間隔 10 的 1.5 倍）的有 15 筆。
  assert.equal(g.nextFrameRatio, 15 / 20);
  assert.deepEqual(groups[1]!.price, { count: 1, median: 5, p95: 5, max: 5 });
});

test('上傳的紀錄：只收數字、真假與固定的字；多的欄位、股票代號這類文字一律不收', () => {
  const good = { format: 0, type: 'istock.perf', frameMs: 16.7, switches: [sw(3, 50)], frames: { spanMs: 60000, dropped: 3, longestMs: 80, longTasks: 1 } };
  assert.deepEqual(parsePerfReport(good), good);
  assert.equal(parsePerfReport({ ...good, switches: [{ ...sw(3, 50), instrument: 'SIM:A001' }] }), undefined);
  assert.equal(parsePerfReport({ ...good, switches: [sw(3, 50, {}, { interval: 'SIM:A001' })] }), undefined);
  // 週期：1～240 分與日、週、月（第一批第 1 段）；其他的不收
  for (const interval of ['2m', '7m', '240m', '1w', '1mo']) assert.ok(parsePerfReport({ ...good, switches: [sw(3, 50, {}, { interval })] }), interval);
  for (const interval of ['0m', '02m', '241m', '2.5m', '1y']) assert.equal(parsePerfReport({ ...good, switches: [sw(3, 50, {}, { interval })] }), undefined, interval);
  assert.equal(parsePerfReport({ ...good, note: 'x' }), undefined);
  assert.equal(parsePerfReport({ ...good, frameMs: 0 }), undefined);
  assert.equal(parsePerfReport({ ...good, switches: [{ ...sw(3, 50), priceMs: '3' }] }), undefined);
  assert.equal(parsePerfReport('x'), undefined);
});

test('掉格：超過正常間隔 1.5 倍的才算，格數四捨五入再減 1', () => {
  assert.deepEqual(droppedFrames([16, 17, 25, 50, 16], 16), { dropped: 1 + 2, slots: 124 / 16, longestMs: 50 });
});
