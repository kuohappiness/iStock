// 最近看過（自選股第 5 段 WL-5-2 的核心那一半）：新的在前、重看的移上來、最多 20 檔、讀回來的不信任；
// 提供者照設定與「看過」換內容（另一台存的也換）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DeviceData, InstrumentId, SettingsAccess } from '@istock/sdk';
import { groups } from '../src/index.ts';
import { pushRecent, readRecent, RECENT_MAX } from '../src/recent-core.ts';

const id = (n: number) => `SIM:${9100 + n}` as InstrumentId;

test('pushRecent：新的在前、重看的移到最前面、最多 20 檔', () => {
  let list: InstrumentId[] = [];
  for (const n of [1, 2, 3]) list = pushRecent(list, id(n));
  assert.deepEqual(list, [id(3), id(2), id(1)]);
  assert.deepEqual(pushRecent(list, id(1)), [id(1), id(3), id(2)]);
  for (let n = 0; n < 30; n++) list = pushRecent(list, id(n));
  assert.equal(list.length, RECENT_MAX);
  assert.equal(list[0], id(29));
  assert.equal(list.at(-1), id(10));
});

test('readRecent：不是陣列、格式不對、重複的略過', () => {
  assert.deepEqual(readRecent(undefined), []);
  assert.deepEqual(readRecent('SIM:9101'), []);
  assert.deepEqual(readRecent([id(1), 5, 'nope', 'XX:1', 'SIM:9 1', 'SIM:-x', id(1), id(2)]), [id(1), id(2)]);
  assert.equal(readRecent(Array.from({ length: 50 }, (_, i) => id(i))).length, RECENT_MAX);
});

function fakeSettings() {
  const values = new Map<string, unknown>();
  const listeners = new Map<string, Set<() => void>>();
  const settings: SettingsAccess & { remote(name: string, value: unknown): void } = {
    get: (name) => structuredClone(values.get(name)),
    set: (name, value) => { values.set(name, value); },
    onChange: (name, fn) => { const set = listeners.get(name) ?? new Set(); set.add(fn); listeners.set(name, set); return () => set.delete(fn); },
    remote: (name, value) => { values.set(name, value); for (const fn of listeners.get(name) ?? []) fn(); },
  };
  return { settings, values };
}

test('提供者：開始時照設定、看過一檔放到最前面並存起來、另一台存的也換、關掉後不再收', () => {
  const { settings, values } = fakeSettings();
  values.set('list', [id(1)]);
  const viewed = new Set<(x: InstrumentId) => void>();
  const data = { onViewed: (fn: (x: InstrumentId) => void) => { viewed.add(fn); return () => viewed.delete(fn); } } as unknown as DeviceData;
  const shown: InstrumentId[][] = [];
  const provider = groups.recent({ data, settings, setItems: (items) => shown.push([...items]) });
  assert.deepEqual(shown.at(-1), [id(1)]);
  for (const n of [2, 3]) for (const fn of viewed) fn(id(n));
  assert.deepEqual(shown.at(-1), [id(3), id(2), id(1)]);
  assert.deepEqual(values.get('list'), [id(3), id(2), id(1)]);
  settings.remote('list', [id(7), id(3)]);
  assert.deepEqual(shown.at(-1), [id(7), id(3)]);
  // 已經在最前面的再看一次：不再存
  const count = shown.length;
  for (const fn of viewed) fn(id(7));
  assert.equal(shown.length, count);
  provider.dispose();
  assert.equal(viewed.size, 0);
});

test('伺服器上的清單拿到之前看過的先不存，拿到之後併進去再存：不會拿空的蓋掉伺服器上的（獨立查核第 3 輪 2）', async () => {
  const { settings, values } = fakeSettings();
  let markLoaded!: () => void;
  const loaded = new Promise<void>((r) => { markLoaded = r; });
  const sets: unknown[] = [];
  const access = { ...settings, set: (name: string, value: unknown) => { sets.push(value); settings.set(name, value); }, loaded: () => loaded };
  const viewed = new Set<(x: InstrumentId) => void>();
  const data = { onViewed: (fn: (x: InstrumentId) => void) => { viewed.add(fn); return () => viewed.delete(fn); } } as unknown as DeviceData;
  const shown: InstrumentId[][] = [];
  groups.recent({ data, settings: access, setItems: (items) => shown.push([...items]) });
  for (const n of [5, 6]) for (const fn of viewed) fn(id(n));
  assert.deepEqual(shown.at(-1), [id(6), id(5)], '先顯示看過的');
  assert.deepEqual(sets, [], '還沒拿到伺服器上的：不存');
  // 伺服器上原本有 3 檔：拿到之後併進去（看過的在前）再存一次
  settings.remote('list', [id(1), id(2), id(5)]);
  assert.deepEqual(shown.at(-1), [id(6), id(5), id(1), id(2)]);
  markLoaded();
  await loaded;
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sets, [[id(6), id(5), id(1), id(2)]]);
  assert.deepEqual(values.get('list'), [id(6), id(5), id(1), id(2)]);
  // 拿到之後再看一檔：照常存
  for (const fn of viewed) fn(id(9));
  assert.deepEqual(sets.at(-1), [id(9), id(6), id(5), id(1), id(2)]);
});
