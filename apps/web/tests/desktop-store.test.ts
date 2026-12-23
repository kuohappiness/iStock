// 電腦版版面的存檔格式（docs/tasks/desktop-layout.md 第 1 段第 6 點、DL-1-4）：骨架版的舊存檔換新、新格式讀得回來、比這一版新的不覆蓋。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultSideWidth, LAYOUT_VERSION, readLayout, withActiveViews, writeLayout } from '../src/layout/desktop-store.ts';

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
  assert.deepEqual(readLayout(writeLayout({ dock })), { kind: 'current', dock });
  assert.deepEqual(readLayout('{"v":3,"dock":{"grid":{}}}'), { kind: 'current', dock: { grid: {} } });
  for (const raw of ['{"v":3}', '{"v":3,"dock":null}', '{"v":3,"dock":[]}', '{"v":3,"dock":"x"}']) assert.deepEqual(readLayout(raw), { kind: 'old' }, raw);
});

test('比這一版新的格式：newer（不覆蓋）', () => {
  assert.deepEqual(readLayout('{"v":4,"dock":{}}'), { kind: 'newer' });
  assert.deepEqual(readLayout('{"v":99}'), { kind: 'newer' });
});

test('寫出去的格式：{ v: 3, dock }', () => {
  assert.equal(writeLayout({ dock: { a: 1 } }), '{"v":3,"dock":{"a":1}}');
});

test('第 2 版（還沒有分價）：照讀、標 from: 2（desktop.ts 補分價）；另一套的樣子丟掉（換過去時用新的預設）', () => {
  assert.deepEqual(readLayout('{"v":2,"dock":{"grid":{}}}'), { kind: 'current', dock: { grid: {} }, from: 2 });
  assert.deepEqual(readLayout('{"v":2,"dock":{},"shape":"wide","other":{"tall":{"g":1}}}'), { kind: 'current', dock: {}, shape: 'wide', from: 2 });
  assert.deepEqual(readLayout('{"v":2,"dock":null}'), { kind: 'old' });
});

test('第 2 版的橫放那一份還沒打開過就跟著直放存成第 3 版：from 留著，讀回來還知道要補分價；不是舊版號的不算', () => {
  const main = { dock: { m: 1 }, from: 2 };
  const portrait = { dock: { p: 1 } };
  assert.equal(writeLayout(main, portrait), '{"v":3,"dock":{"m":1},"from":2,"portrait":{"dock":{"p":1}}}');
  assert.deepEqual(readLayout(writeLayout(main, portrait)), { kind: 'current', ...main, portrait });
  for (const bad of ['3', '1', '"2"', 'null', '2.5']) assert.deepEqual(readLayout(`{"v":3,"dock":{},"from":${bad}}`), { kind: 'current', dock: {} }, bad);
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
  assert.equal(writeLayout({ dock, shape: 'wide', other: { tall } }), '{"v":3,"dock":{"grid":{"a":1}},"shape":"wide","other":{"tall":{"grid":{"t":1}}}}');
  assert.deepEqual(readLayout(writeLayout({ dock, shape: 'wide', other: { tall } })), { kind: 'current', dock, shape: 'wide', other: { tall } });
  assert.equal(writeLayout({ dock, shape: 'tall', other: { wide: tall } }), '{"v":3,"dock":{"grid":{"a":1}},"other":{"wide":{"grid":{"t":1}}}}');
  assert.equal(writeLayout({ dock, shape: 'tall', other: { tall } }), '{"v":3,"dock":{"grid":{"a":1}}}', '現在用的那一套不寫進 other');
  assert.equal(writeLayout({ dock }), '{"v":3,"dock":{"grid":{"a":1}}}');
});

test('兩套排法讀不懂的：shape 不是 wide 的當 tall；other 不是物件、或那一套不是物件的丟掉；other 裡和現在同一套的丟掉', () => {
  assert.deepEqual(readLayout('{"v":3,"dock":{},"shape":"round"}'), { kind: 'current', dock: {} });
  assert.deepEqual(readLayout('{"v":3,"dock":{},"other":[]}'), { kind: 'current', dock: {} });
  assert.deepEqual(readLayout('{"v":3,"dock":{},"other":{"wide":"x","tall":{}}}'), { kind: 'current', dock: {} });
  assert.deepEqual(readLayout('{"v":3,"dock":{},"shape":"wide","other":{"wide":{},"tall":{"g":1}}}'), { kind: 'current', dock: {}, shape: 'wide', other: { tall: { g: 1 } } });
});

test('暫時換頁不進存檔（大盤指數第 3 段）：照組改回原本看的那一頁；不在那一組、沒列到的組不動；原本的物件不改', () => {
  const leaf = (id: string, views: string[], activeView: string) => ({ type: 'leaf', data: { id, views, activeView }, size: 100 });
  const dock = {
    grid: {
      root: { type: 'branch', size: 800, data: [leaf('1', ['wl'], 'wl'), { type: 'branch', size: 500, data: [leaf('2', ['kl'], 'kl'), leaf('3', ['intraday', 'book', 'pv'], 'intraday')] }] },
      orientation: 'HORIZONTAL', width: 1536, height: 800,
    },
    panels: {},
  };
  const before = JSON.stringify(dock);
  type Node = { data: Node[] & { activeView?: string } };
  const out = withActiveViews(dock, new Map([['3', 'book'], ['1', 'gone'], ['9', 'x']])) as unknown as { grid: { root: Node } };
  assert.equal(JSON.stringify(dock), before, '原本的不改');
  const root = out.grid.root.data;
  assert.equal(root[0]!.data.activeView, 'wl', '那一頁不在這一組：不動');
  const inner = root[1]!.data;
  assert.equal(inner[0]!.data.activeView, 'kl');
  assert.equal(inner[1]!.data.activeView, 'book', '改回原本看的五檔');
  assert.deepEqual(withActiveViews(dock, new Map()), dock, '沒有暫時換的：原樣');
  assert.deepEqual(withActiveViews({ grid: null }, new Map([['3', 'book']])), { grid: null }, '讀不懂的原樣');
});

test('iPad 直放另外一份（第 7 段）：兩份各記各的寬度、高度；收起左欄、換過預設寬度都是多加的欄位，版本不變', () => {
  const main = { dock: { grid: { width: 236 } }, folded: true };
  const portrait = { dock: { grid: { height: 470 } } };
  const raw = writeLayout(main, portrait, true);
  assert.equal(raw, '{"v":3,"dock":{"grid":{"width":236}},"folded":true,"touch":true,"portrait":{"dock":{"grid":{"height":470}}}}');
  assert.deepEqual(readLayout(raw), { kind: 'current', dock: main.dock, folded: true, touch: true, portrait });
  assert.equal(writeLayout({ dock: {}, folded: false }), '{"v":3,"dock":{}}', '沒收起來就不寫：電腦版的存檔和之前一樣');
});

test('第 6 段的版本讀得懂新的存檔：外層的 v、dock、shape、other 位置都沒變', () => {
  const saved = JSON.parse(writeLayout({ dock: { grid: { a: 1 } }, shape: 'wide', other: { tall: { t: 1 } }, folded: true }, { dock: { p: 1 } }, true)) as Record<string, unknown>;
  assert.equal(saved.v, 3);
  assert.deepEqual(saved.dock, { grid: { a: 1 } });
  assert.equal(saved.shape, 'wide');
  assert.deepEqual(saved.other, { tall: { t: 1 } });
});

test('只存過直放：橫放用預設（kind portrait）；直放那一份讀不懂就丟掉，橫放照讀；第 2 版沒有直放', () => {
  const portrait = { dock: { p: 1 }, shape: 'wide' as const, other: { tall: { t: 1 } }, folded: true };
  assert.deepEqual(readLayout(writeLayout(undefined, portrait)), { kind: 'portrait', portrait });
  for (const bad of ['1', 'null', '[]', '{}', '{"dock":[]}']) {
    assert.deepEqual(readLayout(`{"v":3,"dock":{"a":1},"portrait":${bad}}`), { kind: 'current', dock: { a: 1 } }, bad);
    assert.deepEqual(readLayout(`{"v":3,"portrait":${bad}}`), { kind: 'old' }, bad);
  }
  assert.deepEqual(readLayout('{"v":3,"dock":{},"folded":"yes","touch":1}'), { kind: 'current', dock: {} });
  assert.deepEqual(readLayout('{"v":2,"dock":{},"portrait":{"dock":{}},"touch":true}'), { kind: 'current', dock: {}, from: 2 });
  assert.deepEqual(readLayout('{"v":4,"dock":{},"portrait":{"dock":{}}}'), { kind: 'newer' });
});
