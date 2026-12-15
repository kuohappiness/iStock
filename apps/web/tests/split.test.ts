// 手機個股頁上下兩層拖拉改高度的計算（src/layout/split.ts 的 dragSplit；草稿 P10，使用者 2026-12-15）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SPLIT, dragSplit, fitSplit, MIN_LOWER, MIN_UPPER } from '../src/layout/split.ts';

test('P10 拖分隔：上層的高度加上手指移動的距離，換成佔兩層的比例', () => {
  assert.equal(dragSplit(300, 60, 600), 0.6);
  assert.equal(dragSplit(300, -60, 600), 0.4);
  assert.equal(dragSplit(300, 0, 600), 0.5);
});

test('P10 拖分隔：兩層各留最小高度（上 150、下 120），拖過頭停在最小高度', () => {
  assert.deepEqual([MIN_UPPER, MIN_LOWER], [150, 120]);
  assert.equal(dragSplit(300, -1000, 600), 150 / 600);
  assert.equal(dragSplit(300, 1000, 600), 480 / 600);
});

test('P10 拖分隔：兩層加起來放不下兩個最小高度時照預設（上層稍高 1.25 比 1）', () => {
  assert.equal(DEFAULT_SPLIT, 1.25 / 2.25);
  assert.equal(dragSplit(100, 20, 269), DEFAULT_SPLIT);
  assert.equal(dragSplit(150, 0, 270), 150 / 270);
});

test('P10 照存的比例排：總高度變矮時守住兩個最小高度，放不下兩個最小高度時照存的', () => {
  assert.equal(fitSplit(0.5, 600), 0.5);
  assert.equal(fitSplit(0.25, 400), 150 / 400, '上層不小於 150');
  assert.equal(fitSplit(0.8, 400), 1 - 120 / 400, '下層不小於 120');
  assert.equal(fitSplit(0.8, 200), 0.8, '放不下就照存的（不溢出，只是兩層一起縮）');
});
