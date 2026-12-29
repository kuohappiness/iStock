// 使用者資料包（storage/user-package.ts，docs/tasks/linux-host.md 3.5）：兩個真的資料庫檔之間搬。資料都是自編的。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { Drawing } from '@istock/model/drawing';
import { drawingStore } from '../src/storage/drawings-db.ts';
import { generationOf, TOOK_OVER_SETTING } from '../src/storage/generation.ts';
import { lockDir } from '../src/storage/lock.ts';
import { exportPackage, importPackage, keepOwnUserData, ownUserData, PACKAGE_MAX, PERSONAL, readPackage } from '../src/storage/user-package.ts';
import type { ImportOptions } from '../src/storage/user-package.ts';
import { MIGRATIONS, openUserdata, USERDATA_FORMAT, userdataStore } from '../src/storage/userdata-db.ts';
import type { AlertRecord, UserdataStore } from '../src/storage/userdata-db.ts';
import { tempDir } from './harness.ts';

const T = 1_796_000_000_000;
const micros = T * 1000;
/** 跟著機器走的表格。新加的表格要在這裡或 user-package.ts 的 PERSONAL 選一邊。 */
const MACHINE = ['device', 'push_subscription', 'query_ledger', 'setting', 'source_halt', 'watchlist_op'];
const file = (dir: string) => join(dir, 'userdata.sqlite');

async function editing<T>(dir: string, work: (store: UserdataStore, db: DatabaseSync) => T): Promise<T> {
  const { db } = await openUserdata(file(dir), { now: () => micros });
  try { return work(userdataStore(db), db); } finally { db.close(); }
}
/** 每張表格的每一列。 */
function dump(path: string, tables: readonly string[]): Record<string, unknown[]> {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all().map((row) => ({ ...row }))])); } finally { db.close(); }
}
const meta = (dir: string) => Object.fromEntries((dump(file(dir), ['meta']).meta as { key: string; value: string }[]).map((row) => [row.key, row.value]));

const line = (id: string, text: string) => ({ v: 1, id, type: 'h-line', instrument: 'SIM:A001', points: [{ price: 100 }], text } as unknown as Drawing);

/** 每一張表格都有東西的一台；name 不一樣，內容就不一樣。 */
async function machine(t: TestContext, name: string): Promise<string> {
  const dir = tempDir(t);
  await editing(dir, (store, db) => {
    let op = 0;
    const act = (command: Parameters<UserdataStore['apply']>[0]['command']) => assert.equal(store.apply({ opId: `${name}-${++op}`, deviceId: `dev-${name}`, command }, micros).result.ok, true);
    for (const group of ['shared', `only-${name}`]) {
      act({ op: 'createGroup', groupId: group, name: `${name} 的組` });
      for (const instrument of ['SIM:A001', 'SIM:A002', `SIM:${name === 'old' ? 'B' : 'Z'}009`]) act({ op: 'add', groupId: group, instrument });
    }
    act({ op: 'setNote', instrument: 'SIM:A001', note: `${name} 的備註` });
    const alert: AlertRecord = { id: `alert-${name}`, instrument: 'SIM:A001', condition: 'price.gte', value: 100, enabled: true, daily: false, side: 'pending', baseDay: '2026-12-01', baseHigh: 9, revision: 4, createdAt: micros, updatedAt: micros };
    store.commitAlert({ opId: `${name}-alert`, deviceId: `dev-${name}`, result: { ok: true } as never, upsert: alert }, micros);
    store.recordAlertEvent({ alertId: alert.id, instrument: 'SIM:A001', condition: 'price.gte', value: 100, tradingDay: '2026-12-01', kind: 'trigger', recvTs: micros, late: 'no', via: 'trade', push: 'sent', createdAt: micros }, undefined, micros);
    assert.equal(store.putUserSetting('ma/lines', { who: name }, micros).result.ok, true);
    db.prepare('INSERT INTO drawing (id, instrument, body, revision, seq, updated_at, deleted_at) VALUES (?, ?, ?, 1, 1, ?, NULL), (?, ?, ?, 2, 2, ?, ?)')
      .run(`line-${name}-1`, 'SIM:A001', JSON.stringify(line(`line-${name}-1`, name)), micros, `line-${name}-2`, 'SIM:A001', JSON.stringify(line(`line-${name}-2`, name)), micros, micros);
    db.exec("UPDATE meta SET value = '2' WHERE key = 'drawings_revision'"); // leak-ok: 自編的測試值
    store.markClosed([{ venue: 'SIM', tradingDay: name === 'old' ? '2026-12-02' : '2026-12-03', markedAt: micros }]);
    // 跟著機器走的
    store.addDevice({ id: `dev-${name}`, label: `label-of-${name}`, keyHash: new Uint8Array(32).fill(name.length), createdAt: micros });
    store.addDevice({ id: `gone-${name}`, label: 'x', keyHash: new Uint8Array(32).fill(name.length + 100), createdAt: micros, revokedAt: micros });
    assert.ok(store.savePushSubscription({ deviceId: `dev-${name}`, endpoint: `https://push.example/${name}`, p256dh: 'p', auth: 'a', createdAt: micros }));
    store.setSetting('private_host', `${name}.example.ts.net`, micros); // leak-ok: 自編的測試主機名稱
    store.saveHalt({ source: name, tradingDay: '2026-12-01', reason: 'empty', haltedAt: micros });
    store.saveLedger({ source: name, tradingDay: '2026-12-01', bytes: 7, history: 3, sent: 3, backfills: {}, recent: [] }, micros);
  });
  return dir;
}

const pack = (t: TestContext, dir: string) => { const path = join(tempDir(t), 'package.sqlite'); exportPackage(dir, path, T); return path; };
const take = (dataDir: string, from: string, change: Partial<ImportOptions> = {}) => importPackage({ dataDir, file: from, newest: 0, discard: false, now: T, ...change });
const refused = (code: string) => (error: unknown) => (error as { code?: string }).code === code;
/** 兩邊的版本號各走各的：比內容時不比。 */
const content = (dump: Record<string, unknown[]>) => JSON.parse(JSON.stringify(dump, (key, value: unknown) => (key === 'revision' ? undefined : value))) as unknown;

test('每一張表格都選了邊；資料包裡只有跟著人走的，刪掉的內容也不留在檔裡', async (t) => {
  const from = await machine(t, 'old');
  const all = await editing(from, (_, db) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'meta'").all() as { name: string }[]).map((row) => row.name));
  assert.deepEqual(all.sort(), [...PERSONAL, ...MACHINE].sort());
  for (const [table, rows] of Object.entries(dump(file(from), all))) assert.ok(rows.length, `${table} 有東西，下面的比對才有意義`);
  const target = join(tempDir(t), 'package.sqlite');
  const info = exportPackage(from, target, T);
  assert.deepEqual(info, { generation: 0, format: USERDATA_FORMAT, exportedAt: T, changedAt: T, groups: 2, instruments: 3, notes: 1, alerts: 1, drawings: 1, settings: 1, closedDays: 1 });
  assert.deepEqual(readPackage(target), info);
  assert.deepEqual(ownUserData(from), { ...info, exportedAt: null });
  assert.deepEqual(dump(target, PERSONAL), dump(file(from), PERSONAL));
  assert.deepEqual(dump(target, MACHINE), Object.fromEntries(MACHINE.map((table) => [table, []])));
  const raw = fs.readFileSync(target).toString('latin1');
  for (const secret of ['label-of-old', 'push.example', 'old.example', 'dev-old', '\x03'.repeat(32)]) assert.ok(!raw.includes(secret), secret); // leak-ok: 自編的
  assert.ok(fs.readFileSync(file(from)).toString('latin1').includes('label-of-old'), '原本的有，不然上面沒有意義');
  assert.deepEqual(fs.readdirSync(join(target, '..')), ['package.sqlite']);
  if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.throws(() => exportPackage(from, target, T), refused('exists'));
  assert.ok(readPackage(target), '已經有的檔不動');
});

test('放進來：跟著人走的一筆不少、整份換掉；裝置、網址、進度、查詢的帳一個字都沒變；先備份原本的', async (t) => {
  const [from, to] = [await machine(t, 'old'), await machine(t, 'new')];
  // 這一台改得比較多次；各自的版本號不能混在一起。
  await editing(to, (_, db) => { db.exec("UPDATE watchlist_group SET revision = 50; UPDATE alert SET revision = 60; UPDATE meta SET value = '70' WHERE key IN ('groups_revision', 'drawings_revision', 'user_settings_revision')"); });
  fs.mkdirSync(join(to, 'user-data-incoming')); // 上次做到一半斷電留下的
  const before = { machine: dump(file(to), MACHINE), personal: dump(file(to), PERSONAL), meta: meta(to) };
  const sent = pack(t, from);
  assert.equal(await take(to, sent), 1);
  assert.deepEqual(content(dump(file(to), PERSONAL)), content(dump(file(from), PERSONAL)));
  const now = dump(file(to), MACHINE);
  assert.deepEqual(now.setting!.filter((row) => (row as { key: string }).key !== TOOK_OVER_SETTING), before.machine.setting);
  assert.deepEqual({ ...now, setting: 0 }, { ...before.machine, setting: 0 });
  assert.equal(await editing(to, (store) => store.getSetting(TOOK_OVER_SETTING)), '1', '記下今天剛換過來');
  assert.deepEqual([generationOf(to), generationOf(from)], [1, 0]);
  assert.deepEqual(fs.readdirSync(to).filter((name) => !name.startsWith('userdata.sqlite')), ['backups'], '沒有留下中間的檔與鎖');
  const saved = join(to, 'backups/userdata-before-generation1.sqlite');
  assert.deepEqual([dump(saved, PERSONAL), dump(saved, MACHINE)], [before.personal, before.machine]);

  // 裝置手上的是換掉之前的：版本都要比它看過的大，設定與畫線換身分。
  const after = meta(to);
  assert.notEqual(after.user_settings_epoch, before.meta.user_settings_epoch);
  assert.notEqual(after.drawings_epoch, before.meta.drawings_epoch);
  assert.notEqual(after.drawings_epoch, meta(from).drawings_epoch);
  assert.equal(after.package, undefined);
  assert.deepEqual([after.drawings_revision, after.user_settings_revision], [meta(from).drawings_revision, meta(from).user_settings_revision]);
  assert.ok(Number(after.groups_revision) > Number(before.meta.groups_revision));
  const top = (rows: unknown[]) => Math.max(...rows.map((row) => (row as { revision: number }).revision));
  const low = (rows: unknown[]) => Math.min(...rows.map((row) => (row as { revision: number }).revision));
  const mine = dump(file(to), PERSONAL);
  for (const table of ['watchlist_group', 'alert']) assert.ok(low(mine[table]!) > top(before.personal[table]!), table);
  // 換過來之後照樣能改。
  await editing(to, (store, db) => {
    const list = store.getWatchlist();
    assert.equal(store.apply({ opId: 'after', deviceId: 'dev-new', command: { op: 'reorderGroups', revision: list.groupsRevision, groupIds: list.groups.map((g) => g.id).reverse() } }, micros).result.ok, true);
    const created = drawingStore(db).apply({ opId: 'after', deviceId: 'dev-new', command: { op: 'delete', id: 'line-old-1' } }, micros);
    assert.deepEqual([created.result.ok, drawingStore(db).list().revision], [true, 3]);
    assert.equal(store.recordAlertEvent({ tradingDay: '2026-12-01', kind: 'noBackfill', recvTs: micros, late: 'no', via: 'trade', push: 'none', createdAt: micros }, undefined, micros), 2);
  });
});

test('哪一份是新的：每換一次加一；比這一台、比聽說過的舊都不收，除非說放棄；沒收的時候什麼都沒變', async (t) => {
  const [host, laptop] = [await machine(t, 'old'), await machine(t, 'new')];
  const first = pack(t, host);
  assert.equal(await take(laptop, first), 1, '接手');
  await editing(laptop, (store) => store.apply({ opId: 'more', deviceId: 'dev-new', command: { op: 'createGroup', groupId: 'added', name: '接手之後加的' } }, micros));
  const kept = () => [dump(file(laptop), [...PERSONAL, ...MACHINE, 'meta']), fs.readdirSync(laptop).sort(), fs.readdirSync(join(laptop, 'backups'))];
  const before = kept();
  await assert.rejects(take(laptop, first), refused('old-generation'), '同一份再放一次，會蓋掉接手之後的');
  assert.deepEqual(kept(), before);

  const back = pack(t, laptop);
  assert.equal(readPackage(back).generation, 1);
  assert.equal(await take(host, back), 2, '換回來');
  assert.ok((await editing(host, (store) => store.getWatchlist())).groups.some((g) => g.name === '接手之後加的'));
  await assert.rejects(take(laptop, back, { newest: 2 }), refused('old-generation'), '這一台收得下，但別台有更新的');
  assert.deepEqual(kept(), before);
  assert.equal(await take(laptop, back, { newest: 2, discard: true }), 3, '比兩邊都大');
  assert.equal(await take(laptop, first, { discard: true }), 4);
  assert.equal(await keepOwnUserData(host, 4, T), 5);
  assert.equal(await keepOwnUserData(host, 0, T), 6);
  assert.equal(await editing(host, (store) => store.getSetting(TOOK_OVER_SETTING)), '1');
  await assert.rejects(keepOwnUserData(tempDir(t), 1, T), refused('no-data'));
});

test('只留最近三份備份，別的備份不動；新的一台沒有資料也收得進來', async (t) => {
  const sent = pack(t, await machine(t, 'old'));
  const fresh = tempDir(t);
  for (let n = 1; n <= 5; n++) {
    assert.equal(await take(fresh, sent, { discard: true }), n);
    if (n === 1) fs.writeFileSync(join(fresh, 'backups/userdata-format1-x.sqlite'), '');
    const at = new Date(T + n * 1000);
    fs.utimesSync(join(fresh, `backups/userdata-before-generation${n}.sqlite`), at, at);
  }
  assert.deepEqual(fs.readdirSync(join(fresh, 'backups')).sort(), ['userdata-before-generation3.sqlite', 'userdata-before-generation4.sqlite', 'userdata-before-generation5.sqlite', 'userdata-format1-x.sqlite']);
  assert.equal(ownUserData(tempDir(t)), undefined);
  const empty = tempDir(t);
  fs.writeFileSync(file(empty), '');
  assert.equal(generationOf(empty), 0, '剛建好、還沒有表格');
  assert.throws(() => exportPackage(tempDir(t), join(tempDir(t), 'x.sqlite'), T), refused('no-data'));
});

test('每一種格式的資料包都收得進來；比程式新的、不是資料包的、壞掉的都不收，原本的不動', async (t) => {
  const to = await machine(t, 'new');
  for (let format = 1; format <= USERDATA_FORMAT; format++) {
    const older = tempDir(t);
    const { db } = await openUserdata(file(older), { now: () => micros, migrations: MIGRATIONS.slice(0, format) });
    db.prepare('INSERT INTO watchlist_group (id, name, position, revision, updated_at) VALUES (?, ?, 0, 0, ?)').run('g', `第 ${format} 版`, micros);
    db.close();
    const path = pack(t, older);
    assert.equal(readPackage(path).format, format);
    await take(to, path, { discard: true });
    assert.deepEqual((await editing(to, (store) => store.getWatchlist())).groups.map((g) => [g.name, g.live]), [[`第 ${format} 版`, 'auto']]);
    assert.equal(readPackage(path).format, format, '使用者的檔不動');
  }
  const before = dump(file(to), [...PERSONAL, ...MACHINE, 'meta']);
  const changed = (sql: string) => { const path = pack(t, to); const db = new DatabaseSync(path); db.exec(sql); db.close(); return path; };
  const text = join(tempDir(t), 'x');
  fs.writeFileSync(text, 'not a database');
  const cut = pack(t, to);
  fs.truncateSync(cut, Math.floor(fs.statSync(cut).size / 2));
  const spoiled = pack(t, to);
  const bytes = fs.readFileSync(spoiled);
  bytes.fill(0xff, bytes.length - 4096 * 3);
  fs.writeFileSync(spoiled, bytes);
  const huge = pack(t, to);
  fs.truncateSync(huge, PACKAGE_MAX + 1);
  for (const [path, code] of [
    [changed(`UPDATE meta SET value = '${USERDATA_FORMAT + 1}' WHERE key = 'format'`), 'too-new'],
    [changed("DELETE FROM meta WHERE key = 'package'"), 'not-package'], [changed("UPDATE meta SET value = 'x' WHERE key = 'package'"), 'not-package'],
    [changed("INSERT INTO meta (key, value) VALUES ('generation', '-1') ON CONFLICT (key) DO UPDATE SET value = excluded.value"), 'not-package'],
    [changed("DELETE FROM meta WHERE key = 'format'"), 'not-package'],
    [changed('CREATE TRIGGER sneaky AFTER INSERT ON meta BEGIN DELETE FROM meta; END'), 'not-package'], [changed('CREATE VIEW sneaky AS SELECT 1'), 'not-package'],
    [text, 'not-package'], [cut, 'not-package'], [spoiled, 'not-package'], [huge, 'not-package'], [join(text, 'none'), 'not-package'], [file(to), 'not-package'],
  ] as const) await assert.rejects(take(to, path, { discard: true }), refused(code), path);
  assert.deepEqual(dump(file(to), [...PERSONAL, ...MACHINE, 'meta']), before);
  // 這一台自己比程式新：不碰。
  await editing(to, (_, db) => { db.exec(`UPDATE meta SET value = '${USERDATA_FORMAT + 1}' WHERE key = 'format'`); });
  await assert.rejects(take(to, pack(t, await machine(t, 'old')), { discard: true }), refused('too-new'));
  const never = join(tempDir(t), 'never.sqlite');
  assert.throws(() => exportPackage(to, never, T), refused('too-new'));
  assert.ok(!fs.existsSync(never), '沒做成的不留下');
});

test('伺服器開著：可以匯出，不能放進來也不能改世代；做到一半失敗時整個退回', async (t) => {
  const [from, to] = [await machine(t, 'old'), await machine(t, 'new')];
  const sent = pack(t, from);
  const lock = lockDir(to);
  await assert.rejects(take(to, sent), refused('running'));
  await assert.rejects(keepOwnUserData(to, 1, T), refused('running'));
  lock.release();
  // 正在寫、還沒收進主檔的也匯出得到。
  const { db } = await openUserdata(file(from), { now: () => micros });
  db.exec("UPDATE watchlist_note SET note = '剛改的'");
  assert.equal((dump(pack(t, from), ['watchlist_note']).watchlist_note![0] as { note: string }).note, '剛改的');
  db.close();

  const before = dump(file(to), [...PERSONAL, ...MACHINE, 'meta']);
  await editing(to, (_, own) => { own.exec("CREATE TRIGGER stop BEFORE INSERT ON market_closed BEGIN SELECT RAISE(ABORT, 'stop'); END"); });
  await assert.rejects(take(to, sent));
  assert.deepEqual(dump(file(to), [...PERSONAL, ...MACHINE, 'meta']), before);
  await editing(to, (_, own) => { own.exec('DROP TRIGGER stop'); });
  assert.equal(await take(to, sent), 1, '再做一次就好');
  assert.ok(!fs.readdirSync(to).some((name) => name === 'server.lock' || name === 'user-data-incoming'));
});

test('istock-admin user-data：伺服器停著也能用，--json 給面板；資料夾不對、參數不對都不做', async (t) => {
  const [from, to] = [await machine(t, 'old'), await machine(t, 'new')];
  const out = tempDir(t);
  const cli = (dir: string, ...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL('../src/admin-cli.ts', import.meta.url)), '--data-dir', dir, ...args], { encoding: 'utf8' });
    return { status, stdout, stderr, json: () => JSON.parse(stdout) as { ok: boolean; code?: string; result?: Record<string, unknown> | null } };
  };
  const target = join(out, 'package.sqlite');
  assert.deepEqual([cli(from, 'user-data-export', target, '--json').json().result!.groups, cli(from, 'user-data-export', target, '--json').json().code], [2, 'exists']);
  assert.match(cli(from, 'user-data', target).stdout, /第 0 代.*做的資料包.*\n自選股 2 組 3 檔、備註 1 檔、提醒 1 條、畫線 1 條/);
  assert.deepEqual(cli(to, 'user-data-import', target, '--json').json(), { ok: true, result: { generation: 1 } });
  const again = cli(to, 'user-data-import', target, '--json');
  assert.deepEqual([again.status, again.json().code], [1, 'old-generation']);
  assert.match(cli(to, 'user-data-import', target).stderr, /比較舊/);
  assert.equal(cli(to, 'user-data-import', target, '--newest', '7', '--json').json().code, 'old-generation');
  assert.equal(cli(to, 'user-data-import', target, '--newest', '7', '--discard', '--json').json().result!.generation, 8);
  assert.equal(cli(to, 'user-data-keep', '--newest', '9', '--json').json().result!.generation, 10);
  assert.equal(cli(to, 'user-data', '--json').json().result!.generation, 10);
  assert.deepEqual([cli(tempDir(t), 'user-data', '--json').json().result, cli(join(out, 'none'), 'user-data-import', target, '--json').json().code, fs.existsSync(join(out, 'none'))], [null, 'no-data', false]);
  for (const args of [['user-data-x'], ['user-data-export'], ['user-data-import'], ['user-data-keep'], ['user-data', target, target], ['user-data', '--discard'], ['user-data-keep', '--newest', 'x'], ['user-data', '--newest', '1'], ['user-data-export', target, '--newest', '1'], ['status', '--discard'], ['status', '--newest', '1']]) assert.equal(cli(to, ...args).status, 2, args.join(' '));
  // 不放進 git 的工作樹、會同步到雲端硬碟的資料夾。
  fs.mkdirSync(join(out, 'repo/.git'), { recursive: true });
  fs.mkdirSync(join(out, 'OneDrive'));
  for (const folder of ['repo', 'OneDrive', 'missing']) {
    const no = cli(from, 'user-data-export', join(out, folder, 'x.sqlite'), '--json');
    assert.deepEqual([no.status, no.json().ok, fs.existsSync(join(out, folder, 'x.sqlite'))], [1, false, false], folder);
    assert.ok(!no.stdout.includes(out), '不印路徑');
  }
});
