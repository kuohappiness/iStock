// 自選股第 5 段：一次加、移除、搬好幾檔的批次指令（backlog 第 1、3 段排過來的技術債）。
// 伺服器每一檔照樣檢查、一個交易做完、推一次變動；搬移時兩組都要在、放得下才做，不會兩邊都不見。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { LIMITS, openUserdata, userdataStore } from '../src/storage/userdata-db.ts';
import type { WatchlistChange, WatchlistCommand } from '../src/storage/userdata-db.ts';
import { createWatchlistService } from '../src/core/watchlist.ts';
import { openTestStorage, tempDir } from './harness.ts';

const now = () => 1_796_100_000_000_000;
const code = (i: number) => `SIM:Q${String(i).padStart(4, '0')}`;

async function fresh(t: { after(fn: () => Promise<void>): void }) {
  const { db } = await openUserdata(join(tempDir(t), 'userdata.sqlite'), { now });
  const store = userdataStore(db);
  let n = 0;
  const run = (command: WatchlistCommand, opId = `op-${++n}`) => store.apply({ opId, deviceId: 'dev-a', command }, now()).result;
  const items = (id: string) => store.getWatchlist().groups.find((g) => g.id === id)?.items;
  const revision = (id: string) => store.getWatchlist().groups.find((g) => g.id === id)?.revision;
  run({ op: 'createGroup', groupId: 'g1', name: '一' });
  run({ op: 'createGroup', groupId: 'g2', name: '二' });
  return { db, store, run, items, revision };
}

test('addItems：已經在的與重複寫的跳過，照順序接在後面；結果只列真的加進去的；群組版本只加 1', async (t) => {
  const { db, run, items, revision } = await fresh(t);
  run({ op: 'add', groupId: 'g1', instrument: 'SIM:A002' });
  const before = revision('g1')!;
  const r = run({ op: 'addItems', groupId: 'g1', instruments: ['SIM:A001', 'SIM:A002', 'SIM:A003', 'SIM:A001'] });
  assert.deepEqual(r, { ok: true, changedGroups: ['g1'], deletedGroups: [], groupsRevision: 2, items: ['SIM:A001', 'SIM:A003'] });
  assert.deepEqual(items('g1'), ['SIM:A002', 'SIM:A001', 'SIM:A003']);
  assert.equal(revision('g1'), before + 1);
  // 全部都已經在：什麼都不改、不加版本
  assert.deepEqual(run({ op: 'addItems', groupId: 'g1', instruments: ['SIM:A003'] }), { ok: true, changedGroups: [], deletedGroups: [], groupsRevision: 2, items: [] });
  assert.equal(revision('g1'), before + 1);
  db.close();
});

test('addItems：加完超過一組的上限就整批不加（剛好滿可以）', async (t) => {
  const { db, run, items } = await fresh(t);
  run({ op: 'addItems', groupId: 'g1', instruments: Array.from({ length: LIMITS.itemsPerGroup - 2 }, (_, i) => code(i)) });
  const before = items('g1');
  // 3 檔裡 1 檔已經在：只多 2 檔，剛好滿
  const extra = [code(0), code(9001), code(9002)];
  assert.deepEqual(run({ op: 'addItems', groupId: 'g2', instruments: extra }).ok, true);
  assert.equal(run({ op: 'addItems', groupId: 'g1', instruments: [...extra, code(9003)] }).ok, false);
  assert.deepEqual(run({ op: 'addItems', groupId: 'g1', instruments: [...extra, code(9003)] }), { ok: false, code: 'tooManyItems' });
  assert.deepEqual(items('g1'), before);
  assert.equal(run({ op: 'addItems', groupId: 'g1', instruments: extra }).ok, true);
  assert.equal(items('g1')!.length, LIMITS.itemsPerGroup);
  db.close();
});

test('removeItems：不在的跳過、位置重新編過；結果只列真的拿掉的', async (t) => {
  const { db, run, items, store } = await fresh(t);
  run({ op: 'addItems', groupId: 'g1', instruments: ['SIM:A001', 'SIM:A002', 'SIM:A003', 'SIM:A004'] });
  const r = run({ op: 'removeItems', groupId: 'g1', instruments: ['SIM:A003', 'SIM:A009', 'SIM:A001'] });
  assert.deepEqual(r, { ok: true, changedGroups: ['g1'], deletedGroups: [], groupsRevision: 2, items: ['SIM:A003', 'SIM:A001'] });
  assert.deepEqual(items('g1'), ['SIM:A002', 'SIM:A004']);
  // 位置是 0、1（之後加的排在最後）
  run({ op: 'add', groupId: 'g1', instrument: 'SIM:A005' });
  assert.deepEqual(items('g1'), ['SIM:A002', 'SIM:A004', 'SIM:A005']);
  assert.deepEqual(store.getWatchlist().groups.find((g) => g.id === 'g1')?.position, 0);
  db.close();
});

test('moveItems：加進目標、從原群組拿掉，一步做完；目標已經有的不重複；原群組已經沒有的照樣加進目標', async (t) => {
  const { db, run, items } = await fresh(t);
  run({ op: 'addItems', groupId: 'g1', instruments: ['SIM:A001', 'SIM:A002', 'SIM:A003'] });
  run({ op: 'add', groupId: 'g2', instrument: 'SIM:A002' });
  const r = run({ op: 'moveItems', from: 'g1', to: 'g2', instruments: ['SIM:A001', 'SIM:A002', 'SIM:A007'] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.ok && r.changedGroups, ['g1', 'g2']);
  assert.deepEqual(r.ok && r.items, ['SIM:A001', 'SIM:A002', 'SIM:A007']);
  assert.deepEqual(items('g1'), ['SIM:A003']);
  assert.deepEqual(items('g2'), ['SIM:A002', 'SIM:A001', 'SIM:A007']);
  db.close();
});

test('moveItems：目標或原群組被刪掉、目標放不下、搬到自己：整批不做，兩組都不變', async (t) => {
  const { db, run, items, store } = await fresh(t);
  run({ op: 'createGroup', groupId: 'g3', name: '三' });
  run({ op: 'addItems', groupId: 'g1', instruments: ['SIM:A001', 'SIM:A002'] });
  run({ op: 'addItems', groupId: 'g3', instruments: Array.from({ length: LIMITS.itemsPerGroup - 1 }, (_, i) => code(i)) });
  const before = store.getWatchlist();
  assert.deepEqual(run({ op: 'moveItems', from: 'g1', to: 'gone', instruments: ['SIM:A001'] }), { ok: false, code: 'unknownGroup' });
  assert.deepEqual(run({ op: 'moveItems', from: 'gone', to: 'g2', instruments: ['SIM:A001'] }), { ok: false, code: 'unknownGroup' });
  assert.deepEqual(run({ op: 'moveItems', from: 'g1', to: 'g3', instruments: ['SIM:A001', 'SIM:A002'] }), { ok: false, code: 'tooManyItems' });
  assert.deepEqual(run({ op: 'moveItems', from: 'g1', to: 'g1', instruments: ['SIM:A001'] }), { ok: false, code: 'badCommand' });
  assert.deepEqual(store.getWatchlist(), before);
  // 放得下的一檔可以
  assert.equal(run({ op: 'moveItems', from: 'g1', to: 'g3', instruments: ['SIM:A001'] }).ok, true);
  assert.deepEqual(items('g1'), ['SIM:A002']);
  db.close();
});

test('批次指令的格式：空的、超過 500 檔、有一檔代號不對、缺欄位都整批拒絕；同一個 op_id 重送回原本的結果', async (t) => {
  const { db, run, store } = await fresh(t);
  const before = store.getWatchlist();
  const cases: [WatchlistCommand, string][] = [
    [{ op: 'addItems', groupId: 'g1', instruments: [] }, 'badCommand'],
    [{ op: 'addItems', groupId: 'g1', instruments: Array.from({ length: LIMITS.itemsPerGroup + 1 }, (_, i) => code(i)) }, 'badCommand'],
    [{ op: 'addItems', groupId: 'g1', instruments: ['SIM:A001', 'XX:A002'] }, 'badInstrument'],
    [{ op: 'removeItems', groupId: 'g1', instruments: 'SIM:A001' } as unknown as WatchlistCommand, 'badCommand'],
    [{ op: 'moveItems', from: 'g1', instruments: ['SIM:A001'] } as unknown as WatchlistCommand, 'badCommand'],
    [{ op: 'addItems', groupId: 'has space', instruments: ['SIM:A001'] }, 'badCommand'],
    [{ op: 'addItems', groupId: 'nope', instruments: ['SIM:A001'] }, 'unknownGroup'],
  ];
  for (const [command, c] of cases) assert.deepEqual(run(command), { ok: false, code: c }, JSON.stringify(command).slice(0, 80));
  assert.deepEqual(store.getWatchlist(), before);
  const first = run({ op: 'addItems', groupId: 'g1', instruments: ['SIM:A001'] }, 'op-same');
  run({ op: 'removeItems', groupId: 'g1', instruments: ['SIM:A001'] });
  assert.deepEqual(run({ op: 'addItems', groupId: 'g1', instruments: ['SIM:A001'] }, 'op-same'), first);
  assert.deepEqual(store.getWatchlist().groups.find((g) => g.id === 'g1')?.items, []);
  db.close();
});

test('500 檔一次加進去：2 秒內、推一次變動（裡面是整組 500 檔）', async (t) => {
  const storage = await openTestStorage({ dir: tempDir(t) });
  const service = createWatchlistService({ storage, systemNow: now, onInstruments() {} });
  const changes: WatchlistChange[] = [];
  service.onChange((c) => changes.push(c));
  await service.apply({ opId: 'c1', deviceId: 'dev', command: { op: 'createGroup', groupId: 'g1', name: '一' } });
  changes.length = 0;
  const list = Array.from({ length: LIMITS.itemsPerGroup }, (_, i) => code(i));
  const started = performance.now();
  const r = await service.apply({ opId: 'b1', deviceId: 'dev', command: { op: 'addItems', groupId: 'g1', instruments: list } });
  const ms = performance.now() - started;
  assert.equal(r.ok, true);
  assert.equal(r.ok && r.items?.length, LIMITS.itemsPerGroup);
  assert.ok(ms < 2000, `${ms.toFixed(0)} ms`);
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0]!.groups[0]!.items, list);
  // 搬走 500 檔也是一次變動、兩組都在裡面
  await service.apply({ opId: 'c2', deviceId: 'dev', command: { op: 'createGroup', groupId: 'g2', name: '二' } });
  changes.length = 0;
  await service.apply({ opId: 'm1', deviceId: 'dev', command: { op: 'moveItems', from: 'g1', to: 'g2', instruments: list } });
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0]!.groups.map((g) => [g.id, g.items.length]), [['g1', 0], ['g2', LIMITS.itemsPerGroup]]);
});
