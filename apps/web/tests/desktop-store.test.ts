// 電腦版版面的存檔格式（docs/tasks/desktop-layout.md 第 1 段第 6 點、DL-1-4）：骨架版的舊存檔換新、新格式讀得回來、比這一版新的不覆蓋。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultSideWidth, LAYOUT_VERSION, readLayout, writeLayout } from '../src/layout/desktop-store.ts';

/** 骨架版存的樣子：dockview 的 toJSON() 直接存，沒有版本欄（自編的最小內容）。 */
const SKELETON = JSON.stringify({ grid: { root: { type: 'branch', data: [] }, width: 1400, height: 800, orientation: 'HORIZONTAL' }, panels: { 'quote-1': { id: 'quote-1', contentComponent: 'quote', params: { link: 'B' }, title: '報價 · B' } } });

test('沒有存檔：none', () => {
  assert.deepEqual(readLayout(null), { kind: 'none' });
});

test('骨架版的存檔（沒有版本欄）、讀不懂的、版本比這一版舊的、版本不是整數的：都當舊的，換成新的預設', () => {
  for (const raw of [SKELETON, '', '{', 'null', '[]', '42', '"x"', '{"v":1,"dock":{}}', '{"v":"2","dock":{}}', '{"v":2.5,"dock":{}}', '{"v":0}']) {
    assert.deepEqual(readLayout(raw), { kind: 'old' }, raw);
  }
});

test('這一版的格式：dock 原樣交回；dock 不是物件的當舊的', () => {
  const dock = { grid: { width: 1536 }, panels: { a: { id: 'a' } } };
  assert.equal(LAYOUT_VERSION, 3);
  assert.deepEqual(readLayout(writeLayout(dock)), { kind: 'current', dock });
  assert.deepEqual(readLayout('{"v":3,"dock":{"grid":{}}}'), { kind: 'current', dock: { grid: {} } });
  for (const raw of ['{"v":3}', '{"v":3,"dock":null}', '{"v":3,"dock":[]}', '{"v":3,"dock":"x"}']) assert.deepEqual(readLayout(raw), { kind: 'old' }, raw);
});

test('比這一版新的格式：newer（不覆蓋）', () => {
  assert.deepEqual(readLayout('{"v":4,"dock":{}}'), { kind: 'newer' });
  assert.deepEqual(readLayout('{"v":99}'), { kind: 'newer' });
});

test('寫出去的格式：{ v: 3, dock }', () => {
  assert.equal(writeLayout({ a: 1 }), '{"v":3,"dock":{"a":1}}');
});

test('第 2 版（還沒有分價）：照讀、標 from: 2（desktop.ts 補分價）；另一套的樣子丟掉（換過去時用新的預設）', () => {
  assert.deepEqual(readLayout('{"v":2,"dock":{"grid":{}}}'), { kind: 'current', dock: { grid: {} }, from: 2 });
  assert.deepEqual(readLayout('{"v":2,"dock":{},"shape":"wide","other":{"tall":{"g":1}}}'), { kind: 'current', dock: {}, shape: 'wide', from: 2 });
  assert.deepEqual(readLayout('{"v":2,"dock":null}'), { kind: 'old' });
});

test('預設左欄寬度：1536 寬是 256（草稿 P07）；窄的照比例縮、最窄 200；更寬的不超過 256', () => {
  assert.equal(defaultSideWidth(1536), 256);
  assert.equal(defaultSideWidth(1366), 228);
  assert.equal(defaultSideWidth(1180), 200);
  assert.equal(defaultSideWidth(820), 200);
  assert.equal(defaultSideWidth(1920), 256);
});

test('兩套排法（第 3 段第 3 點）：shape 是 wide 才寫、other 只留另一套；讀回來一樣', () => {
  const dock = { grid: { a: 1 } };
  const tall = { grid: { t: 1 } };
  assert.equal(writeLayout(dock, 'wide', { tall }), '{"v":3,"dock":{"grid":{"a":1}},"shape":"wide","other":{"tall":{"grid":{"t":1}}}}');
  assert.deepEqual(readLayout(writeLayout(dock, 'wide', { tall })), { kind: 'current', dock, shape: 'wide', other: { tall } });
  assert.equal(writeLayout(dock, 'tall', { wide: tall }), '{"v":3,"dock":{"grid":{"a":1}},"other":{"wide":{"grid":{"t":1}}}}');
  assert.equal(writeLayout(dock, 'tall', { tall }), '{"v":3,"dock":{"grid":{"a":1}}}', '現在用的那一套不寫進 other');
  assert.equal(writeLayout(dock), '{"v":3,"dock":{"grid":{"a":1}}}');
});

test('兩套排法讀不懂的：shape 不是 wide 的當 tall；other 不是物件、或那一套不是物件的丟掉；other 裡和現在同一套的丟掉', () => {
  assert.deepEqual(readLayout('{"v":3,"dock":{},"shape":"round"}'), { kind: 'current', dock: {} });
  assert.deepEqual(readLayout('{"v":3,"dock":{},"other":[]}'), { kind: 'current', dock: {} });
  assert.deepEqual(readLayout('{"v":3,"dock":{},"other":{"wide":"x","tall":{}}}'), { kind: 'current', dock: {} });
  assert.deepEqual(readLayout('{"v":3,"dock":{},"shape":"wide","other":{"wide":{},"tall":{"g":1}}}'), { kind: 'current', dock: {}, shape: 'wide', other: { tall: { g: 1 } } });
});
