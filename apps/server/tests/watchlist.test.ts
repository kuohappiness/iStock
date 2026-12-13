// 3-13 自選股與裝置的表格（docs/tasks/skeleton.md 3b）。範例清單在 tests/fixtures/userdata/（由 src/storage/userdata-fixtures.ts 產生），
// 往返與冪等的測試對清單裡的每一份都跑：之後新增的範例自動受保護。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { FormatTooNewError } from '../src/storage/format.ts';
import { LIMITS, OP_RETENTION_MICROS, openUserdata, USERDATA_FORMAT, userdataStore } from '../src/storage/userdata-db.ts';
import type { CommandEnvelope, UserdataStore, Watchlist, WatchlistChange, WatchlistCommand, WatchlistGroup } from '../src/storage/userdata-db.ts';
import type { UserdataFixture } from '../src/storage/userdata-fixtures.ts';
import { createWatchlistService } from '../src/core/watchlist.ts';
import { openTestStorage, tempDir } from './harness.ts';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'userdata');
const fixtures = readdirSync(FIXTURES).filter((f) => f.endsWith('.json')).sort();
const load = (name: string) => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as UserdataFixture;
const now = () => 1_796_100_000_000_000;

async function open(dir: string) {
  const { db } = await openUserdata(join(dir, 'userdata.sqlite'), { now });
  return { db, store: userdataStore(db) };
}

function fill(store: UserdataStore, data: UserdataFixture, twice = false) {
  for (const envelope of data.commands) {
    const first = store.apply(envelope, now());
    assert.equal(first.result.ok, true, `${envelope.opId} ${JSON.stringify(first.result)}`);
    if (twice) {
      const again = store.apply(envelope, now());
      assert.equal(again.repeated, true);
      assert.deepEqual(again.result, first.result);
    }
  }
  for (const d of data.devices) {
    store.addDevice({ id: d.id, label: d.label, keyHash: Buffer.from(d.keyHash, 'hex'), createdAt: d.createdAt, lastSeenAt: d.lastSeenAt, revokedAt: d.revokedAt });
  }
  for (const h of data.halts) store.saveHalt(h);
}

const snapshot = (store: UserdataStore, data: UserdataFixture) => ({
  watchlist: store.getWatchlist(),
  devices: store.listDevices().map((d) => ({ ...d, keyHash: Buffer.from(d.keyHash).toString('hex') })),
  halts: data.halts.map((h) => store.loadHalt(h.source)),
});

test('範例清單至少有四份', () => {
  assert.ok(fixtures.length >= 4, fixtures.join(', '));
});

for (const name of fixtures) {
  test(`3-13 往返：${name} 寫進去、重開、讀出來一樣`, async (t) => {
    const dir = tempDir(t);
    const data = load(name);
    let { db, store } = await open(dir);
    fill(store, data);
    const before = snapshot(store, data);
    // 預期值是產生器自己那一份清單算出來的（不經過資料庫）：寫錯、讀錯，兩邊錯得一樣也會被抓到。
    assert.deepEqual(before.watchlist, { format: USERDATA_FORMAT, ...data.expected });
    db.close();
    ({ db, store } = await open(dir));
    assert.deepEqual(snapshot(store, data), before);
    // 裝置的每個欄位（含撤銷的時間）、停掉查詢的狀態，照範例寫進去的樣子讀回來。
    assert.deepEqual(before.devices, data.devices);
    assert.deepEqual(before.halts, data.halts);
    db.close();
  });

  test(`3-13 冪等：${name} 每個指令做兩次和做一次一樣`, async (t) => {
    const data = load(name);
    const once = await open(tempDir(t));
    fill(once.store, data);
    const twice = await open(tempDir(t));
    fill(twice.store, data, true);
    assert.deepEqual(snapshot(twice.store, data), snapshot(once.store, data));
    assert.deepEqual(twice.store.getWatchlist(), { format: USERDATA_FORMAT, ...data.expected });
    once.db.close();
    twice.db.close();
  });
}

/** 一份新的 userdata 和一個做指令的小幫手。 */
async function fresh(t: { after(fn: () => Promise<void>): void }) {
  const { db, store } = await open(tempDir(t));
  let n = 0;
  const run = (command: WatchlistCommand, opId = `op-${++n}`, deviceId = 'dev-a') => store.apply({ opId, deviceId, command }, now());
  return { db, store, run };
}

test('3-13 A 加入、確認沒送到、B 移除、A 重送同一個 op_id：最後沒有那一檔', async (t) => {
  const { db, store, run } = await fresh(t);
  run({ op: 'createGroup', groupId: 'g1', name: '自選' });
  const add: CommandEnvelope = { opId: 'op-add-1', deviceId: 'dev-a', command: { op: 'add', groupId: 'g1', instrument: 'SIM:A001' } };
  assert.equal(store.apply(add, now()).result.ok, true);
  run({ op: 'remove', groupId: 'g1', instrument: 'SIM:A001' }, 'op-remove-1', 'dev-b');
  const resent = store.apply(add, now());
  assert.equal(resent.repeated, true);
  assert.deepEqual(store.getWatchlist().groups[0]!.items, []);
  db.close();
});

test('3-13 A 加入、B 移除、A 重送：經過背景執行緒（每個指令前會刪舊的紀錄）也一樣；第 7 天整還認得、過了才當成新的', async (t) => {
  const storage = await openTestStorage({ dir: tempDir(t) });
  const t0 = now();
  const apply = (opId: string, deviceId: string, command: WatchlistCommand, at = t0) => storage.applyWatchlist({ opId, deviceId, command }, at);
  await apply('op-create', 'dev-a', { op: 'createGroup', groupId: 'g1', name: '自選' });
  const add = await apply('op-add-1', 'dev-a', { op: 'add', groupId: 'g1', instrument: 'SIM:A001' });
  assert.equal(add.applied.result.ok, true);
  await apply('op-remove-1', 'dev-b', { op: 'remove', groupId: 'g1', instrument: 'SIM:A001' }, t0 + 1);
  const resent = await apply('op-add-1', 'dev-a', { op: 'add', groupId: 'g1', instrument: 'SIM:A001' }, t0 + 2);
  assert.equal(resent.applied.repeated, true);
  assert.equal(resent.change, undefined, '重送的不推給裝置');
  assert.deepEqual((await storage.getWatchlist()).groups[0]!.items, []);
  // 剛好 7 天：紀錄還在，重送照原本的結果回。
  const atLimit = await apply('op-add-1', 'dev-a', { op: 'add', groupId: 'g1', instrument: 'SIM:A001' }, t0 + OP_RETENTION_MICROS);
  assert.equal(atLimit.applied.repeated, true);
  assert.deepEqual((await storage.getWatchlist()).groups[0]!.items, []);
  // 過了 7 天：紀錄刪了，同一個 op_id 當成新的指令。
  const later = await apply('op-add-1', 'dev-a', { op: 'add', groupId: 'g1', instrument: 'SIM:A001' }, t0 + OP_RETENTION_MICROS + 1);
  assert.equal(later.applied.repeated, false);
  assert.deepEqual((await storage.getWatchlist()).groups[0]!.items, ['SIM:A001']);
});

test('3-13 移除之後再加入：新的排在最後（位置重新編過）', async (t) => {
  const { db, store, run } = await fresh(t);
  run({ op: 'createGroup', groupId: 'g1', name: '自選' });
  // 代號故意由大到小加入：位置沒重編時，同一個位置的兩檔會照代號排，順序就錯了。
  for (const instrument of ['SIM:Z003', 'SIM:Z002', 'SIM:Z001']) run({ op: 'add', groupId: 'g1', instrument });
  run({ op: 'remove', groupId: 'g1', instrument: 'SIM:Z003' });
  run({ op: 'add', groupId: 'g1', instrument: 'SIM:A001' });
  assert.deepEqual(store.getWatchlist().groups[0]!.items, ['SIM:Z002', 'SIM:Z001', 'SIM:A001']);
  assert.equal(store.getWatchlist().groups[0]!.revision, 5);
  db.close();
});

test('3-13 刪群組：其他群組的位置重新編過，裡面的項目也真的刪了（同一個 id 再建一個是空的）', async (t) => {
  const { db, store, run } = await fresh(t);
  for (const id of ['g1', 'g2', 'g3']) run({ op: 'createGroup', groupId: id, name: `群組 ${id}` });
  run({ op: 'add', groupId: 'g1', instrument: 'SIM:A001' });
  run({ op: 'add', groupId: 'g1', instrument: 'SIM:A002' });
  run({ op: 'deleteGroup', groupId: 'g1', revision: 2 });
  assert.deepEqual(store.getWatchlist().groups.map((g) => [g.id, g.position]), [['g2', 0], ['g3', 1]]);
  run({ op: 'createGroup', groupId: 'g4', name: '群組 g4' });
  run({ op: 'createGroup', groupId: 'g1', name: '群組 g1' });
  const list = store.getWatchlist();
  assert.deepEqual(list.groups.map((g) => [g.id, g.position, g.items]), [['g2', 0, []], ['g3', 1, []], ['g4', 2, []], ['g1', 3, []]]);
  assert.equal(list.groupsRevision, 6);
  db.close();
});

test('B1-3-5 刪群組帶的 revision 舊了（另一台剛加了一檔）就擋下來，群組與裡面的股票都還在；沒帶 revision 的當成格式不對', async (t) => {
  const { db, store, run } = await fresh(t);
  run({ op: 'createGroup', groupId: 'g1', name: '自選' });
  run({ op: 'add', groupId: 'g1', instrument: 'SIM:A001' });
  const seen = store.getWatchlist().groups[0]!.revision;
  run({ op: 'add', groupId: 'g1', instrument: 'SIM:A002' });
  const before = store.getWatchlist();
  assert.deepEqual(run({ op: 'deleteGroup', groupId: 'g1', revision: seen }).result, { ok: false, code: 'staleRevision' });
  assert.deepEqual(run({ op: 'deleteGroup', groupId: 'g1' } as unknown as WatchlistCommand).result, { ok: false, code: 'badCommand' });
  assert.deepEqual(run({ op: 'deleteGroup', groupId: 'g1', revision: -1 }).result, { ok: false, code: 'badCommand' });
  assert.deepEqual(store.getWatchlist(), before);
  assert.equal(run({ op: 'deleteGroup', groupId: 'g1', revision: seen + 1 }).result.ok, true);
  assert.deepEqual(store.getWatchlist().groups, []);
  db.close();
});

test('3-13 群組的排序照指令的順序；項目的排序要同一組代號，個數一樣但內容不同也拒絕', async (t) => {
  const { db, store, run } = await fresh(t);
  for (const id of ['g1', 'g2', 'g3']) run({ op: 'createGroup', groupId: id, name: `群組 ${id}` });
  assert.equal(run({ op: 'reorderGroups', revision: 3, groupIds: ['g3', 'g1', 'g2'] }).result.ok, true);
  assert.deepEqual(store.getWatchlist().groups.map((g) => [g.id, g.position]), [['g3', 0], ['g1', 1], ['g2', 2]]);
  run({ op: 'add', groupId: 'g1', instrument: 'SIM:A001' });
  run({ op: 'add', groupId: 'g1', instrument: 'SIM:A002' });
  const before = store.getWatchlist();
  assert.deepEqual(run({ op: 'reorder', groupId: 'g1', revision: 2, instruments: ['SIM:A002', 'SIM:A003'] }).result, { ok: false, code: 'notSameItems' });
  assert.deepEqual(run({ op: 'reorderGroups', revision: 4, groupIds: ['g1', 'g2', 'g9'] }).result, { ok: false, code: 'notSameItems' });
  assert.deepEqual(store.getWatchlist(), before);
  db.close();
});

test('3-13 撤銷裝置：記下撤銷的時間，重開之後還是撤銷的；再撤銷一次不改原本的時間', async (t) => {
  const dir = tempDir(t);
  let storage = await openTestStorage({ dir });
  const device = { id: 'dev-x', label: '裝置 X', keyHash: new Uint8Array(32).fill(7), createdAt: now() };
  await storage.addDevice(device);
  assert.equal(await storage.revokeDevice('dev-x', now() + 10), true);
  assert.equal(await storage.revokeDevice('dev-x', now() + 20), false);
  assert.equal(await storage.revokeDevice('dev-nope', now() + 20), false);
  await storage.close();
  storage = await openTestStorage({ dir });
  const [listed] = await storage.listDevices();
  assert.equal(listed!.id, 'dev-x');
  assert.equal(listed!.revokedAt, now() + 10);
});

test('3-13 舊的 revision 的排序與改名被拒絕', async (t) => {
  const { db, store, run } = await fresh(t);
  run({ op: 'createGroup', groupId: 'g1', name: '自選' });
  run({ op: 'add', groupId: 'g1', instrument: 'SIM:A001' });
  run({ op: 'add', groupId: 'g1', instrument: 'SIM:A002' });
  const revision = store.getWatchlist().groups[0]!.revision;
  run({ op: 'add', groupId: 'g1', instrument: 'SIM:A003' });
  const before = store.getWatchlist();
  assert.deepEqual(run({ op: 'reorder', groupId: 'g1', revision, instruments: ['SIM:A002', 'SIM:A001'] }).result, { ok: false, code: 'staleRevision' });
  assert.deepEqual(run({ op: 'renameGroup', groupId: 'g1', revision, name: '新名字' }).result, { ok: false, code: 'staleRevision' });
  assert.deepEqual(run({ op: 'reorderGroups', revision: before.groupsRevision - 1, groupIds: ['g1'] }).result, { ok: false, code: 'staleRevision' });
  assert.deepEqual(store.getWatchlist(), before);
  const current = before.groups[0]!.revision;
  assert.equal(run({ op: 'reorder', groupId: 'g1', revision: current, instruments: ['SIM:A003', 'SIM:A001', 'SIM:A002'] }).result.ok, true);
  assert.deepEqual(store.getWatchlist().groups[0]!.items, ['SIM:A003', 'SIM:A001', 'SIM:A002']);
  db.close();
});

test('3-13 加到不存在的群組、商品代碼的格式不對、超過上限：各被拒絕而且什麼都沒改', async (t) => {
  const { db, store, run } = await fresh(t);
  run({ op: 'createGroup', groupId: 'g1', name: '自選' });
  for (let i = 1; i < LIMITS.groups; i++) run({ op: 'createGroup', groupId: `g${i + 1}`, name: `群組 ${i + 1}` });
  for (let i = 0; i < LIMITS.itemsPerGroup; i++) run({ op: 'add', groupId: 'g1', instrument: `SIM:Q${String(i).padStart(4, '0')}` });
  const before = store.getWatchlist();
  const cases: [WatchlistCommand, string][] = [
    [{ op: 'add', groupId: 'nope', instrument: 'SIM:A001' }, 'unknownGroup'],
    [{ op: 'add', groupId: 'g2', instrument: 'A001' }, 'badInstrument'],
    [{ op: 'add', groupId: 'g2', instrument: 'XX:A001' }, 'badInstrument'],
    [{ op: 'add', groupId: 'g2', instrument: 'SIM:' }, 'badInstrument'],
    [{ op: 'add', groupId: 'g2', instrument: 'SIM:A 1' }, 'badInstrument'],
    [{ op: 'add', groupId: 'g2', instrument: `SIM:${'A'.repeat(21)}` }, 'badInstrument'],
    [{ op: 'add', groupId: 'g1', instrument: 'SIM:A001' }, 'tooManyItems'],
    [{ op: 'createGroup', groupId: 'g51', name: '再一個' }, 'tooManyGroups'],
    [{ op: 'renameGroup', groupId: 'g2', revision: 0, name: '長'.repeat(LIMITS.nameLength + 1) }, 'badName'],
    [{ op: 'renameGroup', groupId: 'g2', revision: 0, name: ' 前後有空白 ' }, 'badName'],
    [{ op: 'createGroup', groupId: 'g1', name: '重複' }, 'groupExists'],
    [{ op: 'reorder', groupId: 'g2', revision: 0, instruments: ['SIM:A001'] }, 'notSameItems'],
    [{ op: 'nope' } as unknown as WatchlistCommand, 'badCommand'],
  ];
  for (const [command, code] of cases) assert.deepEqual(run(command).result, { ok: false, code }, JSON.stringify(command));
  assert.deepEqual(store.getWatchlist(), before);
  assert.deepEqual(store.apply({ opId: 'has space', deviceId: 'dev-a', command: cases[0]![0] }, now()).result, { ok: false, code: 'badOpId' });
  assert.deepEqual(store.getWatchlist(), before);
  db.close();
});

test('3-13 兩台裝置同時改，最後兩台和伺服器的清單一樣', async (t) => {
  const storage = await openTestStorage({ dir: tempDir(t) });
  const service = createWatchlistService({ storage, systemNow: now, onInstruments() {} });
  // 裝置那一邊：先拿整份，之後照推來的變動改自己的那一份。
  const device = async () => {
    const copy = { list: await service.get() };
    service.onChange((change: WatchlistChange) => {
      const groups = new Map<string, WatchlistGroup>(copy.list.groups.map((g) => [g.id, g]));
      for (const id of change.deleted) groups.delete(id);
      for (const g of change.groups) groups.set(g.id, g);
      // 備註（第 4 段）：推來的那幾檔換掉，null 是刪掉
      const notes = { ...copy.list.notes };
      for (const [id, note] of Object.entries(change.notes ?? {})) { if (note === null) delete notes[id]; else notes[id] = note; }
      copy.list = { format: copy.list.format, groupsRevision: change.groupsRevision, groups: change.order.map((id, position) => ({ ...groups.get(id)!, position })), notes };
    });
    return copy;
  };
  const a = await device();
  const b = await device();
  let n = 0;
  const send = (deviceId: string, command: WatchlistCommand) => service.apply({ opId: `op-${deviceId}-${++n}`, deviceId, command });
  await Promise.all([send('dev-a', { op: 'createGroup', groupId: 'ga', name: 'A 的' }), send('dev-b', { op: 'createGroup', groupId: 'gb', name: 'B 的' })]);
  await Promise.all([
    ...Array.from({ length: 30 }, (_, i) => send(i % 2 ? 'dev-a' : 'dev-b', { op: 'add', groupId: i % 3 ? 'ga' : 'gb', instrument: `SIM:A${String(i + 1).padStart(3, '0')}` })),
    send('dev-a', { op: 'remove', groupId: 'ga', instrument: 'SIM:A002' }),
    send('dev-b', { op: 'renameGroup', groupId: 'gb', revision: 0, name: 'B 改名' }),
    // 同一檔兩台同時寫備註（後到的為準）、另一檔寫了又刪
    send('dev-a', { op: 'setNote', instrument: 'SIM:A001', note: 'A 寫的' }),
    send('dev-b', { op: 'setNote', instrument: 'SIM:A001', note: 'B 寫的' }),
    send('dev-a', { op: 'setNote', instrument: 'SIM:A003', note: '寫了又刪' }),
    send('dev-b', { op: 'setNote', instrument: 'SIM:A003', note: '' }),
    send('dev-b', { op: 'setNote', instrument: 'SIM:A004', note: '留著' }),
  ]);
  const server = await service.get();
  assert.deepEqual(a.list, server);
  assert.deepEqual(b.list, server);
  assert.equal(server.notes?.['SIM:A004'], '留著');
  assert.ok(!('SIM:A003' in (server.notes ?? {})));
});

test('3-13 滿額的清單（50 個群組 × 500 檔）用 GET /api/watchlist 拿得到', async (t) => {
  const dir = tempDir(t);
  const { db, store } = await open(dir);
  for (let g = 0; g < LIMITS.groups; g++) {
    store.apply({ opId: `c${g}`, deviceId: 'dev', command: { op: 'createGroup', groupId: `g${g}`, name: `群組 ${g}` } }, now());
    for (let i = 0; i < LIMITS.itemsPerGroup; i++) store.apply({ opId: `a${g}x${i}`, deviceId: 'dev', command: { op: 'add', groupId: `g${g}`, instrument: `SIM:Q${String(i).padStart(4, '0')}` } }, now());
  }
  db.close();
  const storage = await openTestStorage({ dir });
  const list: Watchlist = await storage.getWatchlist();
  assert.equal(list.groups.length, 50);
  assert.ok(list.groups.every((g) => g.items.length === 500));
});

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

test('3-13 檔的格式版本比程式新時拒絕啟動，檔的雜湊沒變', async (t) => {
  const dir = tempDir(t);
  const path = join(dir, 'userdata.sqlite');
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('format', '99');");
  db.close();
  const hash = sha256(path);
  await assert.rejects(openUserdata(path, { now }), FormatTooNewError);
  await assert.rejects(openTestStorage({ dir }), (error: Error & { code?: string }) => error.code === 'FORMAT_TOO_NEW');
  assert.equal(sha256(path), hash);
  assert.equal(existsSync(join(dir, 'backups')), false);
});

test('3-13 測試用的假升級（第 0 版升第 1 版）：升級前有備份；升級失敗時原本的檔不變', async (t) => {
  const dir = tempDir(t);
  const path = join(dir, 'userdata.sqlite');
  const legacy = new DatabaseSync(path);
  legacy.exec("CREATE TABLE old_watch (instrument TEXT NOT NULL); INSERT INTO old_watch VALUES ('SIM:A001'), ('SIM:A002');");
  legacy.close();
  const hash = sha256(path);
  const rows = (file: string) => {
    const db = new DatabaseSync(file, { readOnly: true });
    const out = db.prepare('SELECT instrument FROM old_watch ORDER BY instrument').all().map((r) => (r as { instrument: string }).instrument);
    db.close();
    return out;
  };

  // 失敗：做到一半丟出錯誤。
  const failing = (db: DatabaseSync) => {
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.exec("DELETE FROM old_watch WHERE instrument = 'SIM:A001'");
    throw new Error('假的升級失敗');
  };
  await assert.rejects(openUserdata(path, { now, migrations: [failing] }), /假的升級失敗/);
  assert.equal(sha256(path), hash, '原本的檔不變');
  const backups = readdirSync(join(dir, 'backups'));
  assert.equal(backups.length, 1);
  assert.deepEqual(rows(join(dir, 'backups', backups[0]!)), ['SIM:A001', 'SIM:A002']);

  // 成功：升級前備份，升級後格式版本是 1。
  const upgrade = (db: DatabaseSync) => {
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.exec('ALTER TABLE old_watch ADD COLUMN note TEXT');
  };
  const opened = await openUserdata(path, { now: () => now() + 1_000_000, migrations: [upgrade] });
  assert.equal(opened.upgradedFrom, 0);
  assert.ok(opened.backupPath && existsSync(opened.backupPath));
  assert.deepEqual(rows(opened.backupPath), ['SIM:A001', 'SIM:A002']);
  assert.equal((opened.db.prepare("SELECT value FROM meta WHERE key = 'format'").get() as { value: string }).value, '1');
  opened.db.close();
});
