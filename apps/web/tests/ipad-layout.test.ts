// iPad 的排法（docs/tasks/desktop-layout.md 第 7 段）：看寬高與是不是手指選排法、版面裡哪一塊可以收、預設大小與上下限。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formFor } from '../src/layout/form.ts';
import { clampSide, findSide, touchBottomHeight, touchSideWidth, touchTabsWidth } from '../src/layout/side.ts';

const leaf = (id: string, size: number, ...views: string[]) => ({ type: 'leaf', size, data: { id, views } });
const branch = (size: number, ...data: object[]) => ({ type: 'branch', size, data });
const panels = { k: { contentComponent: 'kline' }, k2: { contentComponent: 'kline' }, w: { contentComponent: 'watchlist' }, i: { contentComponent: 'intraday' }, b: { contentComponent: 'book' } };
const dock = (orientation: string, root: object) => ({ grid: { root, orientation }, panels });

test('排法：滑鼠一律是電腦版（視窗是直的也一樣）；手指看橫的還是直的；一樣長算橫的', () => {
  assert.equal(formFor(false, { width: 820, height: 1180 }), 'desk');
  assert.equal(formFor(true, { width: 1180, height: 820 }), 'landscape');
  assert.equal(formFor(true, { width: 820, height: 1180 }), 'portrait');
  assert.equal(formFor(true, { width: 1000, height: 1000 }), 'landscape');
});

test('螢幕鍵盤跳出來（高度變小、寬度不變）不換排法；轉向（寬度變了）才換；接上、拿掉滑鼠照換', () => {
  const portrait = { form: 'portrait', width: 820 } as const;
  assert.equal(formFor(true, { width: 820, height: 700 }, portrait), 'portrait');
  assert.equal(formFor(true, { width: 1180, height: 820 }, portrait), 'landscape');
  assert.equal(formFor(false, { width: 820, height: 1180 }, portrait), 'desk');
  assert.equal(formFor(true, { width: 820, height: 1180 }, { form: 'desk', width: 820 }), 'portrait');
});

test('可以收的那一塊：橫放是左欄（兩組都算）、直放是 K 線下方那一列', () => {
  const landscape = dock('HORIZONTAL', branch(776, branch(236, leaf('1', 400, 'w'), leaf('2', 376, 'i', 'b')), leaf('3', 944, 'k')));
  assert.deepEqual(findSide(landscape, 'kline'), { axis: 'x', at: 'start', size: 236, leaf: '1', groups: ['1', '2'] });
  const portrait = dock('VERTICAL', branch(820, leaf('3', 666, 'k'), branch(470, leaf('1', 430, 'w'), leaf('2', 390, 'i', 'b'))));
  assert.deepEqual(findSide(portrait, 'kline'), { axis: 'y', at: 'end', size: 470, leaf: '1', groups: ['1', '2'] });
});

test('自己排過的：左欄拖到右邊就收右邊；上下兩張 K 線也認得；K 線夾在中間先收左邊', () => {
  const right = dock('HORIZONTAL', branch(776, branch(900, leaf('3', 400, 'k'), leaf('4', 376, 'k2')), leaf('1', 280, 'w')));
  assert.deepEqual(findSide(right, 'kline'), { axis: 'x', at: 'end', size: 280, leaf: '1', groups: ['1'] });
  const middle = dock('HORIZONTAL', branch(776, leaf('1', 236, 'w'), leaf('3', 700, 'k'), leaf('2', 244, 'i')));
  assert.equal(findSide(middle, 'kline')?.leaf, '1');
});

test('外面多包一層只有一塊的也找得到（dockview 換過方向時會這樣）', () => {
  const wrapped = dock('VERTICAL', branch(1180, branch(776, leaf('1', 236, 'w'), leaf('3', 944, 'k'))));
  assert.deepEqual(findSide(wrapped, 'kline'), { axis: 'x', at: 'start', size: 236, leaf: '1', groups: ['1'] });
});

test('沒有可以收的：沒有 K 線、只有一塊、每一邊都有 K 線、讀不懂的', () => {
  assert.equal(findSide(dock('HORIZONTAL', branch(776, leaf('1', 236, 'w'), leaf('2', 944, 'i'))), 'kline'), undefined);
  assert.equal(findSide(dock('HORIZONTAL', leaf('1', 236, 'k')), 'kline'), undefined);
  assert.equal(findSide(dock('HORIZONTAL', branch(776, leaf('1', 236, 'k', 'w'), leaf('2', 944, 'k2'))), 'kline'), undefined);
  for (const bad of [undefined, null, {}, { grid: {} }, { grid: { root: { type: 'branch', data: [{}, {}] } } }]) assert.equal(findSide(bad, 'kline'), undefined);
});

test('預設大小照草稿 P08：1180 寬左欄 236；820×1180（看盤區 1137 高）下方 470、分頁 390', () => {
  assert.equal(touchSideWidth(1180), 236);
  assert.equal(touchSideWidth(1024), 220);
  assert.equal(touchSideWidth(1366), 256);
  assert.equal(touchBottomHeight(1137), 470);
  assert.equal(touchTabsWidth(820), 390);
});

test('拖把手的上下限：左欄 200 到四成寬，下方 160 到六成高', () => {
  assert.equal(clampSide('x', 50, 1180), 200);
  assert.equal(clampSide('x', 300.4, 1180), 300);
  assert.equal(clampSide('x', 900, 1180), 472);
  assert.equal(clampSide('y', 10, 1137), 160);
  assert.equal(clampSide('y', 1000, 1137), 682);
});
