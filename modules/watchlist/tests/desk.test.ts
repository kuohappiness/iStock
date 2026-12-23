// 電腦版自選股的純計算（docs/tasks/desktop-layout.md 第 3 段）：這台裝置的設定（排列、欄位）的讀寫，與電腦一列 28 px 的 K 棒比例。
// 預期值都是寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sortIds, sortValue } from '../src/sort.ts';
import { DEFAULT_PREFS, loadPrefs, onPrefs, PREFS_STORE, readPrefs, savePrefs, shownPrefs, writePrefs } from '../src/desk-prefs.ts';
import type { PrefsStore } from '../src/desk-prefs.ts';
import { DESK_MINI } from '../src/desk.ts';
import { yOf } from '../src/mini.ts';

const memory = (init: Record<string, string> = {}): PrefsStore & { data: Record<string, string> } => {
  const data = { ...init };
  return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => { data[k] = v; } };
};

test('預設：直式，走勢簡圖、漲跌、量都不顯示（電腦版預設，〈整體原則〉「重複的不放」）；K 線上的備註顯示（草稿 P10）', () => {
  assert.deepEqual(DEFAULT_PREFS, { arrange: 'v', spark: false, diff: false, volume: false, note: true });
  assert.deepEqual(readPrefs(null), { prefs: { arrange: 'v', spark: false, diff: false, volume: false, note: true }, newer: false });
});

test('讀：每一項各自檢查，讀不懂的那一項用預設、其他照用；整份讀不懂的全用預設', () => {
  assert.deepEqual(readPrefs('{"v":1,"arrange":"h","spark":true,"diff":"yes","volume":true,"note":false}').prefs, { arrange: 'h', spark: true, diff: false, volume: true, note: false });
  assert.deepEqual(readPrefs('{"v":1,"arrange":"x"}').prefs, { arrange: 'v', spark: false, diff: false, volume: false, note: true });
  for (const raw of ['', '{', 'null', '[]', '42', '"h"']) assert.deepEqual(readPrefs(raw), { prefs: { arrange: 'v', spark: false, diff: false, volume: false, note: true }, newer: false }, raw);
});

test('寫出去的格式帶版本號；讀回來一樣', () => {
  const p = { arrange: 'h', spark: true, diff: false, volume: true, note: false } as const;
  assert.equal(writePrefs(p), '{"v":1,"arrange":"h","spark":true,"diff":false,"volume":true,"note":false}');
  assert.deepEqual(readPrefs(writePrefs(p)), { prefs: p, newer: false });
});

test('改一項：存起來、同一頁的面板都收到；比這一版新的格式不覆蓋', () => {
  const store = memory();
  const got: string[] = [];
  const off = onPrefs((p) => got.push(p.arrange));
  try {
    assert.deepEqual(savePrefs(store, { arrange: 'h' }), { arrange: 'h', spark: false, diff: false, volume: false, note: true });
    assert.equal(store.data[PREFS_STORE], '{"v":1,"arrange":"h","spark":false,"diff":false,"volume":false,"note":true}');
    savePrefs(store, { spark: true });
    assert.deepEqual(loadPrefs(store), { arrange: 'h', spark: true, diff: false, volume: false, note: true });
    assert.deepEqual(got, ['h', 'h']);
    const newer = '{"v":2,"arrange":"h","spark":true,"extra":1}';
    const kept = memory({ [PREFS_STORE]: newer });
    assert.deepEqual(savePrefs(kept, { arrange: 'v' }).arrange, 'v');
    assert.equal(kept.data[PREFS_STORE], newer, '新版的存檔留著');
    // 存不進去時，同一頁之後讀的（換排法重建的面板）照這一頁改過的，欄位開關一項一項累加（第 3 段第 1 輪查核 S2）
    assert.equal(loadPrefs(kept).arrange, 'v', '重建的面板不會讀回存檔的橫式');
    savePrefs(kept, { spark: false });
    savePrefs(kept, { volume: true });
    assert.deepEqual(loadPrefs(kept), { arrange: 'v', spark: false, diff: false, volume: true, note: true });
  } finally { off(); }
});

test('存得進去：之後照存檔讀（別的視窗改的讀得到）；先存不進去、後來存進去，同一頁的那一份清掉（第 3 段第 2 輪查核 S6）', () => {
  const store = memory();
  savePrefs(store, { arrange: 'h' });
  store.data[PREFS_STORE] = '{"v":1,"arrange":"v","spark":true,"diff":false,"volume":false}';
  assert.deepEqual(loadPrefs(store), { arrange: 'v', spark: true, diff: false, volume: false, note: true }, '別的視窗改了：讀到存檔的');
  let fail = true;
  const flaky: PrefsStore & { data: Record<string, string> } = {
    data: {},
    getItem(k) { return this.data[k] ?? null; },
    setItem(k, v) { if (fail) throw new Error('x'); this.data[k] = v; },
  };
  savePrefs(flaky, { arrange: 'h' });
  assert.equal(loadPrefs(flaky).arrange, 'h', '存不進去：照這一頁的');
  fail = false;
  savePrefs(flaky, { volume: true });
  assert.equal(flaky.data[PREFS_STORE], '{"v":1,"arrange":"h","spark":false,"diff":false,"volume":true,"note":true}');
  flaky.data[PREFS_STORE] = '{"v":1,"arrange":"v","spark":false,"diff":false,"volume":false}';
  assert.equal(loadPrefs(flaky).arrange, 'v', '存進去之後同一頁的那一份清掉：讀到存檔的');
});

test('沒有 localStorage（或讀寫丟錯）：用預設、照樣通知', () => {
  const broken: PrefsStore = { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); } };
  assert.deepEqual(loadPrefs(broken), DEFAULT_PREFS);
  assert.deepEqual(loadPrefs(undefined), DEFAULT_PREFS);
  assert.equal(savePrefs(broken, { volume: true }).volume, true);
  assert.deepEqual(savePrefs(broken, { diff: true }), { ...DEFAULT_PREFS, volume: true, diff: true }, '寫不進去：照這一頁改過的累加');
  assert.equal(loadPrefs(broken).volume, true);
});

test('電腦版照股名排（不放代號）；沒有名稱的用代號', () => {
  const q = { 'SIM:9102': { name: 'B 精密' }, 'SIM:9101': { name: 'A 光電' }, 'SIM:9103': undefined } as Record<string, { name: string } | undefined>;
  const ids = ['SIM:9101', 'SIM:9102', 'SIM:9103'];
  const quote = (id: string) => q[id] as never;
  assert.equal(sortValue('SIM:9103', undefined, 'name'), '9103');
  assert.equal(sortValue('SIM:9102', quote('SIM:9102'), 'name'), 'B 精密');
  assert.deepEqual(sortIds(ids, { key: 'name', dir: 'asc' }, quote), ['SIM:9103', 'SIM:9101', 'SIM:9102'], '數字在字母前：9103、A 光電、B 精密');
  assert.deepEqual(sortIds(ids, { key: 'name', dir: 'desc' }, quote), ['SIM:9102', 'SIM:9101', 'SIM:9103']);
});

test('電腦一列的 K 棒：上下各留 4 px，最高在 4、最低在 23（列高 27，加分隔線 28）', () => {
  const s = { lo: 100, hi: 110 };
  assert.equal(yOf(s, 110, DESK_MINI.h, DESK_MINI.pad), 4);
  assert.equal(yOf(s, 100, DESK_MINI.h, DESK_MINI.pad), 23);
  assert.equal(yOf(s, 105, DESK_MINI.h, DESK_MINI.pad), 13.5);
  assert.equal(yOf({ lo: 5, hi: 5 }, 5, DESK_MINI.h, DESK_MINI.pad), 13.5);
});

test('排序照畫面上寫的代號：指數用商品清單的 symbol（TAIEX），沒給照商品代碼', () => {
  const ids = ['SIM:IX0001', 'SIM:A001'];
  const quote = () => undefined;
  const symbol = (id: string) => (id === 'SIM:IX0001' ? 'TAIEX' : 'A001');
  assert.deepEqual(sortIds(ids as never, { key: 'symbol', dir: 'asc' }, quote, symbol as never), ['SIM:A001', 'SIM:IX0001'], 'A001 在 TAIEX 前');
  assert.deepEqual(sortIds(ids as never, { key: 'symbol', dir: 'asc' }, quote), ['SIM:A001', 'SIM:IX0001'], '沒給照代碼：A001 在 IX0001 前');
  assert.equal(sortValue('SIM:IX0001' as never, undefined, 'name', 'TAIEX'), 'TAIEX', '還沒有名稱時寫畫面上的代號');
});

test('比較寬的一塊（iPad 直放）另外記漲跌、成交量：沒選過就顯示；關掉其中一個不影響平常寬度的開關，反過來也一樣', () => {
  const plain = readPrefs(null).prefs;
  assert.deepEqual([shownPrefs(plain, true).diff, shownPrefs(plain, true).volume], [true, true]);
  assert.deepEqual([shownPrefs(plain, false).diff, shownPrefs(plain, false).volume], [false, false]);
  const store = memory();
  savePrefs(store, { roomyVolume: false });
  assert.equal(store.data[PREFS_STORE], '{"v":1,"arrange":"v","spark":false,"diff":false,"volume":false,"note":true,"roomyVolume":false}');
  savePrefs(store, { volume: true });
  const p = loadPrefs(store);
  assert.deepEqual([shownPrefs(p, true).diff, shownPrefs(p, true).volume], [true, false]);
  assert.deepEqual([shownPrefs(p, false).diff, shownPrefs(p, false).volume], [false, true]);
});
