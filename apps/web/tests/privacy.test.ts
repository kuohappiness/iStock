// 遮住金額的開關（src/privacy.ts；docs/tasks/accounting.md 第 3 段 3b 第 4 點、AC-3-10）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPrivacy } from '../src/privacy.ts';

function kit(stored: Record<string, string> = {}) {
  const store = new Map(Object.entries(stored));
  let hidden = false;
  let visibility = () => {};
  let storage: (key: string | null) => void = () => {};
  const privacy = createPrivacy({
    storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); } },
    hidden: () => hidden, onVisibility: (fn) => { visibility = fn; }, onStorage: (fn) => { storage = fn; },
  });
  let told = 0;
  privacy.onChange(() => { told++; });
  return {
    privacy, store, storage: (key: string | null) => { storage(key); }, told: () => told, go: (h: boolean) => { hidden = h; visibility(); }, setHidden: (h: boolean) => { hidden = h; },
    other: (key: string, value: string) => { store.set(key, value); storage(key); },
  };
}
const MASKED = 'istock.privacy.masked';
const AUTO = 'istock.privacy.auto';

/** 自動遮上開著的裝置。 */
const auto = (stored: Record<string, string> = {}) => kit({ [AUTO]: '1', ...stored });

test('預設不遮、自動遮上關著；按眼睛遮上的會記住；自動遮上開著時打開 App 先遮，不管上次的', () => {
  assert.deepEqual([kit().privacy.masked(), kit().privacy.auto()], [false, false]);
  assert.equal(kit({ [MASKED]: '1' }).privacy.masked(), true);
  assert.equal(auto().privacy.masked(), true);
  assert.equal(auto({ [MASKED]: '0' }).privacy.masked(), true);
  assert.equal(kit({ [AUTO]: '0', [MASKED]: '0' }).privacy.masked(), false);
  assert.equal(kit({ [AUTO]: '0', [MASKED]: '1' }).privacy.masked(), true);
  const s = kit();
  s.privacy.toggle();
  s.go(true); s.go(false);
  assert.equal(s.privacy.masked(), true, '進出背景不會自己打開');
  assert.equal(kit(Object.fromEntries(s.store)).privacy.masked(), true, '重開還是遮著');
});

test('AC-3-10 進背景的那一刻就遮、馬上通知；回前景還是遮著', () => {
  const s = auto();
  s.privacy.toggle();
  assert.deepEqual([s.privacy.masked(), s.told()], [false, 1]);
  s.go(true);
  assert.deepEqual([s.privacy.masked(), s.told()], [true, 2]);
  s.go(false);
  assert.deepEqual([s.privacy.masked(), s.told()], [true, 2]);
  // 進背景那一刻沒來得及跑的：回前景時補遮
  s.privacy.toggle();
  s.go(false);
  assert.equal(s.privacy.masked(), true);
});

test('關掉自動遮上：進出背景都不動；存起來、下次照舊', () => {
  const s = auto();
  s.privacy.setAuto(false);
  s.privacy.toggle();
  s.go(true); s.go(false);
  assert.deepEqual([s.privacy.masked(), s.privacy.auto(), s.store.get(AUTO), s.store.get(MASKED)], [false, false, '0', '0']);
  s.privacy.toggle();
  assert.equal(s.store.get(MASKED), '1');
  s.privacy.toggle();
  s.privacy.setAuto(true);
  assert.equal(s.store.get(AUTO), '1');
  s.go(true);
  assert.equal(s.privacy.masked(), true);
});

test('遮著時關掉自動遮上，重開還是遮著（自動遮上的沒有存過）；打開著關掉的，重開照樣打開', () => {
  const s = auto();
  s.privacy.setAuto(false);
  assert.equal(kit(Object.fromEntries(s.store)).privacy.masked(), true);
  // 按過眼睛打開、進背景自動遮上、再關掉
  const t = auto();
  t.privacy.toggle();
  t.go(true); t.go(false);
  t.privacy.setAuto(false);
  assert.equal(kit(Object.fromEntries(t.store)).privacy.masked(), true);
  const open = auto();
  open.privacy.toggle();
  open.privacy.setAuto(false);
  assert.equal(kit(Object.fromEntries(open.store)).privacy.masked(), false);
});

test('關掉自動遮上的分頁凍結時，別的分頁遮上或打開了自動遮上：回來就遮', () => {
  for (const [key, value] of [[MASKED, '1'], [AUTO, '1']] as const) {
    const s = kit({ [AUTO]: '0', [MASKED]: '0' });
    s.store.set(key, value);
    assert.equal(s.privacy.masked(), false, '沒收到通知');
    s.go(false);
    assert.equal(s.privacy.masked(), true, key);
  }
});

test('別的視窗遮上，這裡也遮上；別的視窗打開，在背景的不跟著打開', () => {
  const s = auto();
  s.privacy.toggle();
  s.other(MASKED, '1');
  assert.equal(s.privacy.masked(), true);
  s.setHidden(true);
  s.other(MASKED, '0');
  assert.equal(s.privacy.masked(), true, '在背景');
  s.setHidden(false);
  s.other(MASKED, '0');
  assert.equal(s.privacy.masked(), false, '看得到的跟著打開');
  s.other(AUTO, '0');
  assert.equal(s.privacy.auto(), false);
  s.other('istock.other', 'x');
  assert.equal(s.privacy.masked(), false);
});

test('自動遮上關著：別的分頁打開，在背景的也跟著打開', () => {
  const s = kit({ [MASKED]: '1' });
  s.setHidden(true);
  s.other(MASKED, '0');
  assert.equal(s.privacy.masked(), false);
});

test('撤銷配對時設定一個一個被刪掉：遮著的分頁不會自己打開，看得到、在背景都一樣', () => {
  for (const hidden of [false, true]) for (const stored of [{ [MASKED]: '1' }, { [AUTO]: '1' }, { [AUTO]: '1', [MASKED]: '0' }]) {
    const s = kit(stored);
    s.setHidden(hidden);
    assert.equal(s.privacy.masked(), true);
    for (const key of [AUTO, MASKED]) { s.store.delete(key); s.storage(key); }
    assert.equal(s.privacy.masked(), true, `${hidden} ${JSON.stringify(stored)}`);
  }
});

test('自動遮上被別的分頁改了：通知設定頁；凍結時被清掉的，回來當成預設（關），遮著的不會自己打開', () => {
  const s = kit();
  s.other(AUTO, '1');
  assert.deepEqual([s.privacy.auto(), s.told()], [true, 1]);
  const t = kit();
  t.privacy.setAuto(true);
  t.privacy.toggle();
  t.store.clear();
  t.go(false);
  assert.deepEqual([t.privacy.auto(), t.privacy.masked()], [false, true]);
});

test('別的視窗把網站的資料清掉：自動遮上回到預設（關），遮著的不會自己打開', () => {
  const s = auto();
  s.store.clear();
  s.storage(null);
  assert.deepEqual([s.privacy.auto(), s.privacy.masked()], [false, true]);
});

test('一個聽的人丟錯，其他的照樣遮；取消登記就不再叫', () => {
  const s = kit();
  s.privacy.toggle();
  let told = 0;
  const { error } = console;
  console.error = () => {};
  try {
    s.privacy.onChange(() => { throw new Error('壞掉的'); });
    const off = s.privacy.onChange(() => { told++; });
    s.privacy.toggle();
    off();
    s.privacy.toggle();
  } finally { console.error = error; }
  assert.equal(told, 1);
});

test('存不了的瀏覽器照樣能用', () => {
  const p = createPrivacy({ storage: undefined, hidden: () => false, onVisibility: () => {}, onStorage: () => {} });
  p.toggle();
  assert.equal(p.masked(), true);
  // 打開的自動遮上照記憶體裡的，進出背景不會自己變回關著
  let visibility = () => {};
  const q = createPrivacy({ storage: undefined, hidden: () => false, onVisibility: (fn) => { visibility = fn; }, onStorage: () => {} });
  q.setAuto(true);
  visibility();
  assert.deepEqual([q.auto(), q.masked()], [true, true]);
});
