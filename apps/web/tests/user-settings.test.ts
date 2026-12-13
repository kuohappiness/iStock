// 裝置上的跟著人走的設定（docs/tasks/ma-lines.md 3.8）：先用裝置上存的一份、拿到伺服器的整份再換；自己改的先生效、送出去；
// 推來的照版本判斷新舊；拿整份的途中推來的不會被舊的整份蓋掉；斷線時改的連上再送。預期值是寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UserSettingsStore } from '../src/data/user-settings.ts';
import type { DeviceMessage } from '@istock/sdk';

function setup(cached?: unknown, keepLocal?: (key: string) => boolean) {
  const sent: Extract<DeviceMessage, { type: 'setting.put' }>[] = [];
  let open = true;
  const memory = new Map<string, string>();
  if (cached !== undefined) memory.set('istock.usersettings', JSON.stringify(cached));
  const store = new UserSettingsStore({
    send: (m) => { if (!open) return false; sent.push(m); return true; },
    storage: { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => { memory.set(k, v); }, removeItem: (k) => { memory.delete(k); } },
    keepLocal,
  });
  return { store, sent, memory, setOpen: (v: boolean) => { open = v; } };
}

test('先用裝置上存的；拿到整份就換成整份並存起來；改了的鍵通知', () => {
  const { store, memory } = setup({ epoch: 'e1', revision: 1, items: [{ key: 'a/x', value: 1, revision: 1 }] });
  assert.equal(store.get('a/x'), 1);
  const heard: string[] = [];
  store.onChange('a/x', () => heard.push('x'));
  store.onChange('a/y', () => heard.push('y'));
  store.load({ epoch: 'e1', revision: 3, items: [{ key: 'a/y', value: [5], revision: 3 }] });
  assert.equal(store.get('a/x'), undefined, '伺服器上沒有了');
  assert.deepEqual(store.get('a/y'), [5]);
  assert.deepEqual(heard, ['x', 'y']);
  assert.deepEqual(JSON.parse(memory.get('istock.usersettings')!), { epoch: 'e1', revision: 3, items: [{ key: 'a/y', value: [5], revision: 3 }] });
});

test('自己改的馬上生效、送出去；成功就記下版本；被拒絕就換回原本的', () => {
  const { store, sent } = setup();
  store.load({ epoch: 'e1', revision: 2, items: [{ key: 'a/x', value: 1, revision: 2 }] });
  let heard = 0;
  store.onChange('a/x', () => heard++);
  store.set('a/x', 2);
  assert.equal(store.get('a/x'), 2);
  assert.equal(heard, 1);
  assert.equal(sent.length, 1);
  assert.deepEqual({ ...sent[0], opId: '' }, { type: 'setting.put', opId: '', key: 'a/x', value: 2 });
  store.result(sent[0]!.opId, { ok: true, revision: 3 });
  store.applyChange({ key: 'a/x', value: 2, revision: 3 });
  assert.equal(heard, 1, '自己改的推回來不再通知');
  store.set('a/x', 'x'.repeat(10));
  store.result(sent[1]!.opId, { ok: false, code: 'tooLarge' });
  assert.equal(store.get('a/x'), 2, '被拒絕：換回伺服器上的');
  assert.equal(heard, 3);
  store.set('a/x', undefined);
  assert.equal(store.get('a/x'), undefined);
  assert.equal(sent[2]!.value, null, '刪掉送 null');
});

test('推來的照版本：舊的不套；自己改的還沒回來時，別台更早的改動不蓋掉自己的；之後更新的照套', () => {
  const { store, sent } = setup();
  store.load({ epoch: 'e1', revision: 5, items: [{ key: 'a/x', value: 'server', revision: 5 }] });
  store.applyChange({ key: 'a/x', value: 'old', revision: 4 });
  assert.equal(store.get('a/x'), 'server');
  store.set('a/x', 'mine');
  store.applyChange({ key: 'a/x', value: 'other-earlier', revision: 6 });
  assert.equal(store.get('a/x'), 'mine', '自己的還沒回來：先顯示自己的');
  store.result(sent[0]!.opId, { ok: true, revision: 7 });
  assert.equal(store.get('a/x'), 'mine');
  store.applyChange({ key: 'a/x', value: 'other-later', revision: 8 });
  assert.equal(store.get('a/x'), 'other-later');
});

test('拿整份的途中推來的刪除與新增，不會被比較舊的整份蓋回去', () => {
  const { store } = setup();
  store.applyChange({ key: 'a/x', value: null, revision: 9 });
  store.applyChange({ key: 'a/y', value: 'new', revision: 10 });
  store.load({ epoch: 'e1', revision: 8, items: [{ key: 'a/x', value: 'stale', revision: 8 }] });
  assert.equal(store.get('a/x'), undefined, '刪掉的不復活');
  assert.equal(store.get('a/y'), 'new', '比整份新的留著');
});

test('沒連上時改的先生效，連上（resend）時再送；裝置上存的壞了當沒有', () => {
  const { store, sent, setOpen } = setup('壞掉');
  assert.equal(store.get('a/x'), undefined);
  setOpen(false);
  store.set('a/x', 1);
  assert.equal(store.get('a/x'), 1);
  assert.equal(sent.length, 0);
  setOpen(true);
  store.resend();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.key, 'a/x');
  store.load({ epoch: 'e1', revision: 0, items: [] });
  assert.equal(store.get('a/x'), 1, '還沒回來的留著');
});

test('伺服器換了一份（從備份還原、重新升級，版本從 0 數）：丟掉裝置上存的，自己之後改的照常生效', () => {
  const { store, sent } = setup({ epoch: 'e1', revision: 57, items: [{ key: 'a/x', value: 'cached', revision: 57 }] });
  assert.equal(store.get('a/x'), 'cached');
  store.load({ epoch: 'e2', revision: 0, items: [] });
  assert.equal(store.get('a/x'), undefined, '舊的那份不算數');
  store.set('a/x', 'new');
  store.result(sent[0]!.opId, { ok: true, revision: 1 });
  assert.equal(store.get('a/x'), 'new', '版本 1 不會因為舊的 57 被當成舊的');
  store.applyChange({ key: 'a/y', value: 'other', revision: 2 });
  assert.equal(store.get('a/y'), 'other', '別台推來的照套');
});

test('送出去了卻沒有結果（連線其實已經斷了）：重新連上時再送一次；伺服器出錯回 internal 就換回原本的', () => {
  const { store, sent } = setup();
  store.load({ epoch: 'e1', revision: 1, items: [{ key: 'a/x', value: 1, revision: 1 }] });
  store.set('a/x', 2);
  assert.equal(sent.length, 1);
  store.resend();
  assert.equal(sent.length, 2, '再送一次');
  assert.deepEqual(sent[1], sent[0], '一樣的 opId 與值');
  store.result(sent[1]!.opId, { ok: false, code: 'internal' });
  assert.equal(store.get('a/x'), 1);
});

test('同一個身分、版本倒退（從之後的備份還原）：開始拿之前看過的版本比整份新，丟掉手上的、照整份，回 true 要再拿一次', () => {
  const { store, sent } = setup({ epoch: 'e1', revision: 80, items: [{ key: 'a/x', value: 'cached', revision: 80 }] });
  const knownBefore = store.revision;
  assert.equal(store.load({ epoch: 'e1', revision: 57, items: [{ key: 'a/y', value: 'server', revision: 50 }] }, knownBefore), true);
  assert.equal(store.get('a/x'), undefined, '裝置上的那份不算數');
  assert.equal(store.get('a/y'), 'server');
  store.set('a/x', 'new');
  store.result(sent[0]!.opId, { ok: true, revision: 58 });
  assert.equal(store.get('a/x'), 'new', '58 不會因為舊的 80 被當成舊的');
  // 拿的途中推來的比整份新：不是倒退，照常
  const before = store.revision;
  store.applyChange({ key: 'a/z', value: 'pushed', revision: 60 });
  assert.equal(store.load({ epoch: 'e1', revision: 59, items: [] }, before), false);
  assert.equal(store.get('a/z'), 'pushed');
});

test('改的值存一份複本：模組之後改它傳進來的物件，不影響要送與存的值', () => {
  const { store, sent } = setup();
  store.load({ epoch: 'e1', revision: 0, items: [] });
  const lines = [{ period: 5 }];
  store.set('a/x', lines);
  lines[0]!.period = 99;
  assert.deepEqual(store.get('a/x'), [{ period: 5 }]);
  assert.deepEqual(sent[0]!.value, [{ period: 5 }]);
});

test('不存在裝置上的鍵（自動群組的模組，自選股第 5 段獨立查核第 2 輪 2）：只放記憶體；之前存過的開 App 時清掉；其他鍵照存；拿到整份之後 loaded', async () => {
  const listName = 'istock.recent/list'; // 最近看過的模組存的那一個設定
  const keep = (name: string) => !name.startsWith('istock.recent/');
  const { store, memory } = setup({ epoch: 'e1', revision: 2, items: [{ key: 'a/x', value: 1, revision: 1 }, { key: listName, value: ['SIM:9101'], revision: 2 }] }, keep);
  assert.equal(store.get(listName), undefined, '裝置上存過的不用');
  assert.equal(store.get('a/x'), 1);
  const saved = () => JSON.parse(memory.get('istock.usersettings')!) as { items: { key: string }[] };
  assert.deepEqual(saved().items.map((x) => x.key), ['a/x'], '開 App 時就清掉了');
  let loaded = false;
  void store.loaded.then(() => { loaded = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(loaded, false, '還沒拿到伺服器的整份');
  store.load({ epoch: 'e1', revision: 4, items: [{ key: 'a/x', value: 1, revision: 1 }, { key: listName, value: ['SIM:9102'], revision: 4 }] });
  assert.deepEqual(store.get(listName), ['SIM:9102'], '從伺服器拿到的照用');
  await new Promise((r) => setImmediate(r));
  assert.equal(loaded, true, '拿到整份之後 loaded');
  store.applyChange({ key: listName, value: ['SIM:9103'], revision: 5 });
  assert.deepEqual(store.get(listName), ['SIM:9103']);
  assert.deepEqual(saved().items.map((x) => x.key), ['a/x'], '只放記憶體');
  assert.ok(!memory.get('istock.usersettings')!.includes('SIM:'));
});
