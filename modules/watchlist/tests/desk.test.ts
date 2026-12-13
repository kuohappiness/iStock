// 電腦版自選股的純計算（docs/tasks/desktop-layout.md 第 3 段）：這台裝置的設定（排列、欄位）的讀寫，與電腦一列 28 px 的 K 棒比例。
// 預期值都是寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PREFS, loadPrefs, onPrefs, PREFS_STORE, readPrefs, savePrefs, writePrefs } from '../src/desk-prefs.ts';
import type { PrefsStore } from '../src/desk-prefs.ts';
import { DESK_MINI } from '../src/desk.ts';
import { yOf } from '../src/mini.ts';

const memory = (init: Record<string, string> = {}): PrefsStore & { data: Record<string, string> } => {
  const data = { ...init };
  return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => { data[k] = v; } };
};

test('預設：直式，走勢簡圖、漲跌、量都不顯示（電腦版預設，〈整體原則〉「重複的不放」）', () => {
  assert.deepEqual(DEFAULT_PREFS, { arrange: 'v', spark: false, diff: false, volume: false });
  assert.deepEqual(readPrefs(null), { prefs: { arrange: 'v', spark: false, diff: false, volume: false }, newer: false });
});

test('讀：每一項各自檢查，讀不懂的那一項用預設、其他照用；整份讀不懂的全用預設', () => {
  assert.deepEqual(readPrefs('{"v":1,"arrange":"h","spark":true,"diff":"yes","volume":true}').prefs, { arrange: 'h', spark: true, diff: false, volume: true });
  assert.deepEqual(readPrefs('{"v":1,"arrange":"x"}').prefs, { arrange: 'v', spark: false, diff: false, volume: false });
  for (const raw of ['', '{', 'null', '[]', '42', '"h"']) assert.deepEqual(readPrefs(raw), { prefs: { arrange: 'v', spark: false, diff: false, volume: false }, newer: false }, raw);
});

test('寫出去的格式帶版本號；讀回來一樣', () => {
  const p = { arrange: 'h', spark: true, diff: false, volume: true } as const;
  assert.equal(writePrefs(p), '{"v":1,"arrange":"h","spark":true,"diff":false,"volume":true}');
  assert.deepEqual(readPrefs(writePrefs(p)), { prefs: p, newer: false });
});

test('改一項：存起來、同一頁的面板都收到；比這一版新的格式不覆蓋', () => {
  const store = memory();
  const got: string[] = [];
  const off = onPrefs((p) => got.push(p.arrange));
  try {
    assert.deepEqual(savePrefs(store, { arrange: 'h' }), { arrange: 'h', spark: false, diff: false, volume: false });
    assert.equal(store.data[PREFS_STORE], '{"v":1,"arrange":"h","spark":false,"diff":false,"volume":false}');
    savePrefs(store, { spark: true });
    assert.deepEqual(loadPrefs(store), { arrange: 'h', spark: true, diff: false, volume: false });
    assert.deepEqual(got, ['h', 'h']);
    const newer = '{"v":2,"arrange":"h","spark":true,"extra":1}';
    const kept = memory({ [PREFS_STORE]: newer });
    assert.deepEqual(savePrefs(kept, { arrange: 'v' }).arrange, 'v');
    assert.equal(kept.data[PREFS_STORE], newer, '新版的存檔留著');
  } finally { off(); }
});

test('沒有 localStorage（或讀寫丟錯）：用預設、照樣通知', () => {
  const broken: PrefsStore = { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); } };
  assert.deepEqual(loadPrefs(broken), DEFAULT_PREFS);
  assert.deepEqual(loadPrefs(undefined), DEFAULT_PREFS);
  assert.equal(savePrefs(broken, { volume: true }).volume, true);
});

test('電腦一列的 K 棒：上下各留 4 px，最高在 4、最低在 23（列高 27，加分隔線 28）', () => {
  const s = { lo: 100, hi: 110 };
  assert.equal(yOf(s, 110, DESK_MINI.h, DESK_MINI.pad), 4);
  assert.equal(yOf(s, 100, DESK_MINI.h, DESK_MINI.pad), 23);
  assert.equal(yOf(s, 105, DESK_MINI.h, DESK_MINI.pad), 13.5);
  assert.equal(yOf({ lo: 5, hi: 5 }, 5, DESK_MINI.h, DESK_MINI.pad), 13.5);
});
