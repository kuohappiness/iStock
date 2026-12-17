// 自選股第 4 段：備註（docs/tasks/watchlist-editing.md 第 4 段、WL-4-1～WL-4-3 的伺服器那一半）。
// 備註跟著股票走（不屬於哪一組）、存在 userdata 第 6 版的小表、兩台同步、一檔最多 100 個字、log 與做過的指令都沒有備註的字。
// 代號都是模擬行情的（SIM:A001⋯，虛構）；備註的字也是自編的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NOTE_LIMITS } from '@istock/model';
import { createLogger } from '../src/core/log.ts';
import { MIGRATIONS, openUserdata, USERDATA_FORMAT, userdataStore } from '../src/storage/userdata-db.ts';
import type { WatchlistCommand } from '../src/storage/userdata-db.ts';
import { closeBeforeRemoving, tempDir } from './harness.ts';
import { request, startServer, wsConnect } from './server-harness.ts';
import type { WsClient } from './server-harness.ts';

const now = () => 1_796_100_000_000_000;
const sym = (n: number) => `SIM:A${String(n).padStart(3, '0')}`;

async function open(dir: string) {
  const { db } = await openUserdata(join(dir, 'userdata.sqlite'), { now });
  closeBeforeRemoving(dir, async () => db.close());
  const store = userdataStore(db);
  let op = 0;
  const run = (command: WatchlistCommand, opId = `op-${++op}`) => store.apply({ opId, deviceId: 'dev-a', command }, now());
  return { db, store, run };
}

test('備註：寫、改、刪；不在任何一組的股票也可以有；從群組移除再加回來，備註還在', async (t) => {
  const { store, run } = await open(tempDir(t));
  assert.equal(run({ op: 'createGroup', groupId: 'g1', name: '觀察' }).result.ok, true);
  assert.equal(run({ op: 'add', groupId: 'g1', instrument: sym(1) }).result.ok, true);
  const set = run({ op: 'setNote', instrument: sym(1), note: '回到 600 再看' }).result;
  assert.deepEqual(set, { ok: true, changedGroups: [], deletedGroups: [], groupsRevision: 1, changedNotes: [sym(1)] });
  assert.deepEqual(store.changeFor(set as Extract<typeof set, { ok: true }>).notes, { [sym(1)]: '回到 600 再看' });
  const revision = store.getWatchlist().groups[0]!.revision;
  // 寫備註不改群組的版本（不擋另一台的排序、改名、刪除）
  assert.equal(store.getWatchlist().groups[0]!.revision, revision);
  assert.equal(run({ op: 'remove', groupId: 'g1', instrument: sym(1) }).result.ok, true);
  assert.deepEqual(store.getWatchlist().notes, { [sym(1)]: '回到 600 再看' }, '從群組移除：備註還在');
  assert.equal(run({ op: 'add', groupId: 'g1', instrument: sym(1) }).result.ok, true);
  assert.deepEqual(store.getWatchlist().notes, { [sym(1)]: '回到 600 再看' }, '加回來：同一句');
  assert.equal(run({ op: 'setNote', instrument: sym(9), note: '還沒加進群組' }).result.ok, true);
  assert.equal(run({ op: 'setNote', instrument: sym(1), note: '改過的' }).result.ok, true);
  assert.deepEqual(store.getWatchlist().notes, { [sym(1)]: '改過的', [sym(9)]: '還沒加進群組' });
  // 一樣的字：什麼都不改，不推備註
  const same = run({ op: 'setNote', instrument: sym(1), note: '改過的' }).result;
  assert.deepEqual(same, { ok: true, changedGroups: [], deletedGroups: [], groupsRevision: 1 });
  // 空字串是刪掉；刪掉沒有備註的也是成功、不改
  const cleared = run({ op: 'setNote', instrument: sym(1), note: '' }).result;
  assert.deepEqual(cleared, { ok: true, changedGroups: [], deletedGroups: [], groupsRevision: 1, changedNotes: [sym(1)] });
  assert.deepEqual(store.changeFor(cleared as Extract<typeof cleared, { ok: true }>).notes, { [sym(1)]: null });
  assert.deepEqual(run({ op: 'setNote', instrument: sym(2), note: '' }).result, { ok: true, changedGroups: [], deletedGroups: [], groupsRevision: 1 });
  assert.deepEqual(store.getWatchlist().notes, { [sym(9)]: '還沒加進群組' });
  // 刪群組也不刪備註
  assert.equal(run({ op: 'setNote', instrument: sym(1), note: '跟著股票走' }).result.ok, true);
  assert.equal(run({ op: 'deleteGroup', groupId: 'g1', revision: store.getWatchlist().groups[0]!.revision }).result.ok, true);
  assert.deepEqual(store.getWatchlist().notes, { [sym(1)]: '跟著股票走', [sym(9)]: '還沒加進群組' });
});

test('WL-4-2 101 個字被擋（noteTooLong）、100 個字可以；格式不對的備註被擋；被擋的什麼都不改', async (t) => {
  const { db, store, run } = await open(tempDir(t));
  const hundred = '備'.repeat(NOTE_LIMITS.length);
  assert.equal(NOTE_LIMITS.length, 100);
  assert.equal(run({ op: 'setNote', instrument: sym(1), note: hundred }).result.ok, true);
  // 表情符號一個字佔 2 個 UTF-16 單位：100 個還是 100 個字
  assert.equal(run({ op: 'setNote', instrument: sym(2), note: '🚀'.repeat(100) }).result.ok, true);
  const before = store.getWatchlist();
  const cases: [unknown, string][] = [
    ['備'.repeat(101), 'noteTooLong'],
    ['🚀'.repeat(101), 'noteTooLong'],
    ['a'.repeat(5000), 'noteTooLong'],
    ['換行\n第二行', 'badNote'],
    ['tab\t分開', 'badNote'],
    [' 頭有空白', 'badNote'],
    ['尾有空白 ', 'badNote'],
    ['\ud800 半個字', 'badNote'],
    ['段落 分隔', 'badNote'],
    [42, 'badNote'],
    [null, 'badNote'],
    [undefined, 'badNote'],
  ];
  for (const [note, code] of cases) {
    assert.deepEqual(run({ op: 'setNote', instrument: sym(3), note } as never).result, { ok: false, code }, JSON.stringify(note));
  }
  assert.deepEqual(run({ op: 'setNote', instrument: 'SIM:不是代號', note: '好' }).result, { ok: false, code: 'badInstrument' });
  assert.deepEqual(run({ op: 'setNote', instrument: 'XX:A001', note: '好' }).result, { ok: false, code: 'badInstrument' });
  assert.deepEqual(store.getWatchlist(), before, '被擋的都沒改');
  // 做過的指令只記結果（代碼），不記備註的字
  const ops = (db.prepare('SELECT result FROM watchlist_op').all() as { result: string }[]).map((r) => r.result).join('\n');
  assert.ok(!ops.includes('備備') && !ops.includes('🚀'), ops);
});

test('備註最多 2,000 檔：滿了不能新寫，改、刪已經有的照樣可以', async (t) => {
  const { db, store, run } = await open(tempDir(t));
  assert.equal(NOTE_LIMITS.notes, 2000);
  const insert = db.prepare('INSERT INTO watchlist_note (instrument, note, updated_at) VALUES (?, ?, 0)');
  for (let i = 1; i < NOTE_LIMITS.notes; i++) insert.run(`SIM:B${String(i).padStart(4, '0')}`, '滿');
  assert.equal(run({ op: 'setNote', instrument: sym(1), note: '第 2000 檔' }).result.ok, true);
  assert.deepEqual(run({ op: 'setNote', instrument: sym(2), note: '第 2001 檔' }).result, { ok: false, code: 'tooManyNotes' });
  assert.equal(run({ op: 'setNote', instrument: sym(1), note: '改寫已經有的' }).result.ok, true);
  assert.equal(run({ op: 'setNote', instrument: sym(1), note: '' }).result.ok, true);
  assert.equal(run({ op: 'setNote', instrument: sym(2), note: '刪了一檔之後就有位子' }).result.ok, true);
  assert.equal(Object.keys(store.getWatchlist().notes ?? {}).length, NOTE_LIMITS.notes);
});

test('備註的 op_id：重送照第一次的結果回，不會把另一台後來寫的蓋回去', async (t) => {
  const { store, run } = await open(tempDir(t));
  assert.equal(run({ op: 'setNote', instrument: sym(1), note: 'A 寫的' }, 'op-a').result.ok, true);
  assert.equal(run({ op: 'setNote', instrument: sym(1), note: 'B 寫的' }, 'op-b').result.ok, true);
  const again = store.apply({ opId: 'op-a', deviceId: 'dev-a', command: { op: 'setNote', instrument: sym(1), note: 'A 寫的' } }, now());
  assert.equal(again.repeated, true);
  assert.deepEqual(store.getWatchlist().notes, { [sym(1)]: 'B 寫的' });
});

test('WL-4-3 第 5 版的使用者資料升到第 6 版：升級前有備份，打開後沒有備註，自選股的內容、順序、版本與即時設定都不變', async (t) => {
  const dir = tempDir(t);
  const path = join(dir, 'userdata.sqlite');
  const v5 = await openUserdata(path, { now, migrations: MIGRATIONS.slice(0, 5) });
  v5.db.exec("INSERT INTO watchlist_group (id, name, position, revision, updated_at, live) VALUES ('g1', '電子', 0, 7, 0, 'always'), ('g2', '🚀 觀察', 1, 2, 0, 'snapshot')");
  v5.db.exec(`INSERT INTO watchlist_item (group_id, instrument, position) VALUES ('g1', '${sym(3)}', 0), ('g1', '${sym(1)}', 1), ('g2', '${sym(2)}', 0)`);
  v5.db.exec("UPDATE meta SET value = '5' WHERE key = 'groups_revision'");
  v5.db.close();
  const opened = await openUserdata(path, { now });
  closeBeforeRemoving(dir, async () => opened.db.close());
  assert.ok(USERDATA_FORMAT >= 6);
  assert.equal(opened.upgradedFrom, 5);
  assert.ok(opened.backupPath && existsSync(opened.backupPath));
  const store = userdataStore(opened.db);
  assert.deepEqual(store.getWatchlist(), {
    format: USERDATA_FORMAT, groupsRevision: 5,
    groups: [
      { id: 'g1', name: '電子', position: 0, revision: 7, live: 'always', items: [sym(3), sym(1)] },
      { id: 'g2', name: '🚀 觀察', position: 1, revision: 2, live: 'snapshot', items: [sym(2)] },
    ],
    notes: {},
  });
  // 升上來之後寫得進備註
  assert.equal(store.apply({ opId: 'op-1', deviceId: 'dev-a', command: { op: 'setNote', instrument: sym(1), note: '升級後寫的' } }, now()).result.ok, true);
  const backup = new DatabaseSync(opened.backupPath, { readOnly: true });
  assert.equal((backup.prepare("SELECT value FROM meta WHERE key = 'format'").get() as { value: string }).value, '5', '備份是第 5 版');
  assert.equal((backup.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'watchlist_note'").get() as { n: number }).n, 0, '備份裡沒有備註的表');
  backup.close();
});

test('log 的欄位叫 note、notes、memo 的值不寫', async (t) => {
  const dir = tempDir(t);
  const logger = createLogger({ dir, now });
  logger.info('test.note', { note: '自編備註甲', notes: ['自編備註乙'], memoText: '自編備註丙', count: 3 });
  await logger.close();
  const text = readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
  assert.ok(text.includes('"count":3'), text);
  for (const word of ['自編備註甲', '自編備註乙', '自編備註丙']) assert.ok(!text.includes(word), text);
});

// ---- 整台伺服器 ----

test('WL-4-1、WL-4-2 伺服器那一半：一台寫備註，另一台收到推播、重新拿的清單也有；被擋的寫出原因；log 沒有備註的字', { timeout: 60_000 }, async (t) => {
  const s = await startServer(t);
  const { cookie } = await s.pair();
  const connect = async () => {
    const client = await wsConnect(s.port, { headers: { Cookie: cookie } });
    await client.waitFor((m) => m.type === 'hello');
    return client;
  };
  let op = 0;
  const command = async (client: WsClient, c: Record<string, unknown>) => {
    const opId = `op-${++op}`;
    client.send({ type: 'watchlist.command', opId, command: c });
    const r = await client.waitFor((m) => m.type === 'watchlist.result' && m.opId === opId);
    return r.result as { ok: boolean; code?: string };
  };
  const desktop = await connect();
  const phone = await connect();
  // 自編、一看就知道是測試的字：之後在 log 裡找
  const NOTE = '測試用備註甲乙丙丁';
  assert.equal((await command(desktop, { op: 'createGroup', groupId: 'g1', name: '觀察' })).ok, true);
  assert.equal((await command(desktop, { op: 'add', groupId: 'g1', instrument: sym(1) })).ok, true);
  const pushed = phone.waitFor((m) => m.type === 'watchlist.change' && !!(m.change as { notes?: unknown }).notes);
  assert.equal((await command(desktop, { op: 'setNote', instrument: sym(1), note: NOTE })).ok, true);
  assert.deepEqual(((await pushed).change as { notes: unknown }).notes, { [sym(1)]: NOTE }, '另一台收到推播');
  const list = async () => JSON.parse((await request(s.port, { path: '/api/watchlist', headers: { Cookie: cookie, Host: s.host } })).body.toString('utf8')) as { notes?: Record<string, string> };
  assert.deepEqual((await list()).notes, { [sym(1)]: NOTE }, '重新拿的清單（重新連上、開 App）也有');
  // 移除再加回來
  assert.equal((await command(phone, { op: 'remove', groupId: 'g1', instrument: sym(1) })).ok, true);
  assert.equal((await command(phone, { op: 'add', groupId: 'g1', instrument: sym(1) })).ok, true);
  assert.deepEqual((await list()).notes, { [sym(1)]: NOTE });
  // 101 個字：被擋、原因是 noteTooLong
  assert.deepEqual(await command(phone, { op: 'setNote', instrument: sym(1), note: `${NOTE}${'長'.repeat(101 - NOTE.length)}` }), { ok: false, code: 'noteTooLong' });
  assert.deepEqual((await list()).notes, { [sym(1)]: NOTE });
  desktop.close();
  phone.close();
  await s.stop('test-end');
  const logs = readdirSync(join(s.dir, 'logs')).map((f) => readFileSync(join(s.dir, 'logs', f), 'utf8')).join('\n');
  assert.ok(logs.includes('"watchlist.rejected"'), '被擋的有記（只記代碼）');
  assert.ok(!logs.includes(NOTE) && !logs.includes('長長長'), 'log 裡沒有備註的字');
});
