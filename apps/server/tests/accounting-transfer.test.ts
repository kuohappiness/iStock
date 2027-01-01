// 帳務的匯出、匯入（src/accounting/transfer.ts；docs/tasks/accounting.md 3.5、AC-2-6、AC-2-8）：資料夾准不准放、副本完整、匯入以後要先確認、認不出是不是同一個帳戶要先問。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { importedLines } from '../src/accounting/collect-report.ts';
import type { ExportStatus, ImportStatus } from '../src/accounting/transfer.ts';
import type { DelistedList } from '../src/sources/delisted.ts';
import { cloudSynced } from '../src/storage/user-dir.ts';
import { at, collectKit, plainKit } from './support/collect-kit.ts';
import { FAKE_PERSON } from './support/fake-accounting.ts';

type Kit = Awaited<ReturnType<typeof collectKit>>;
const only = (type: string) => (a: Record<string, unknown>) => a.account_type === type;
const OTHER = { account_type: 'S', broker_id: '9X9Z', account_id: '7659999', signed: true, ...FAKE_PERSON };
const ANCHOR = 'sinopac-accounting.database';

/** 只有證券帳戶、收集過一天的一台。 */
async function machine(t: Parameters<typeof collectKit>[0], day = '2026-12-28', kit: typeof plainKit = collectKit) {
  const s = await kit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  s.clock.now = at(`${day}T20:00`);
  await s.on();
  await s.tick();
  return s;
}
function folder(t: Parameters<typeof collectKit>[0]): string {
  const dir = mkdtempSync(join(tmpdir(), 'istock-export-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return dir;
}
const exportTo = (s: Kit, dir: string, csv = false) => s.call<ExportStatus>('accounting-export', { dir, csv });
const importFrom = (s: Kit, path: string, sure?: string[]) => s.call<ImportStatus>('accounting-import', { path, ...(sure ? { sure } : {}) });
const exported = async (s: Kit, dir: string) => join(dir, (await exportTo(s, dir)).folder, 'accounting.sqlite');
const fetches = (s: Kit) => Number(s.query('SELECT COUNT(*) FROM fetch')[0]);

test('AC-2-6 匯出：完整的副本與 CSV 放在新建的一層；git 的工作樹、經過連結指到工作樹、雲端硬碟、伺服器自己的資料夾都拒絕', async (t) => {
  const s = await machine(t);
  const dir = folder(t);
  const got = await exportTo(s, dir, true);
  assert.deepEqual([got.folder, got.files], ['istock-accounting-20261228-200000', readdirSync(join(dir, got.folder)).length]);
  assert.ok(readdirSync(join(dir, got.folder)).includes('v_realized.csv'));
  const copy = new DatabaseSync(join(dir, got.folder, 'accounting.sqlite'), { readOnly: true });
  try {
    for (const table of ['fetch', 'raw_row', 'realized', 'v_position_day']) assert.equal(copy.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n, Number(s.query(`SELECT COUNT(*) FROM ${table}`)[0]), table);
  } finally { copy.close(); }
  // 同一秒再匯出一次：不碰已經有的。
  await assert.rejects(exportTo(s, dir), /建不了/);
  assert.equal(readdirSync(join(dir, got.folder)).length, got.files);
  s.clock.now += 1000;
  assert.equal((await exportTo(s, dir)).files, 1);

  const repo = join(dir, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(join(repo, '.local'));
  symlinkSync(repo, join(dir, 'link'), 'junction');
  mkdirSync(join(dir, 'OneDrive - 虛構公司', '文件'), { recursive: true });
  for (const [to, why] of [[repo, /git 的工作樹/], [join(repo, '.local'), /git 的工作樹/], [join(dir, 'link'), /git 的工作樹/], [join(dir, 'OneDrive - 虛構公司', '文件'), /雲端硬碟/], [s.dataDir, /伺服器自己的/], [join(s.dataDir, 'accounting'), /伺服器自己的/], ['data', /完整的路徑/], [join(dir, 'none'), /不存在/], [undefined, /完整路徑/]] as const) {
    await assert.rejects(s.call('accounting-export', { dir: to }), why, String(to));
  }
  assert.deepEqual([readdirSync(repo).sort(), readdirSync(join(repo, '.local')), readdirSync(join(dir, 'OneDrive - 虛構公司', '文件'))], [['.git', '.local'], [], []]);
  assert.ok(!s.logs.join('\n').includes(dir.split(/[\\/]/).at(-1)!), 'log 不印路徑');
  await assert.rejects(exportTo(await collectKit(t), dir), /還沒有帳務資料/);
});

test('認得出的雲端硬碟：看每一層的名稱，不看名稱的一部分', () => {
  const path = (...names: string[]) => names.join(process.platform === 'win32' ? '\\' : '/');
  for (const name of ['OneDrive', 'OneDrive - Company', 'Dropbox', 'Dropbox (Personal)', 'Google Drive', 'GoogleDrive', '我的雲端硬碟', 'iCloudDrive', 'CloudStorage', 'SynologyDrive', 'Google 雲端硬碟', '共用雲端硬碟', 'Shared drives', '虛構公司 Dropbox', 'Nextcloud', 'MEGA', 'pCloud Drive']) assert.equal(cloudSynced(path('x', name, 'y')), true, name);
  for (const name of ['drive', 'MyBoxes', 'onedrive-backup', 'dropbox.old', 'data']) assert.equal(cloudSynced(path('x', name, 'y')), false, name);
});

test('匯出到一半失敗：剛建的那一層拿掉；正在收集時不匯出、不匯入', async (t) => {
  const s = await machine(t, undefined, plainKit);
  const dir = folder(t);
  await s.restart();
  const db = new DatabaseSync(s.dbFile);
  db.exec('DROP VIEW v_check_item');
  db.close();
  await assert.rejects(exportTo(s, dir, true), /匯出沒有成功（ERR_SQLITE_ERROR）/);
  assert.deepEqual(readdirSync(dir), []);
  s.gate.holder = 'probe';
  const any = join(dir, 'any.sqlite');
  writeFileSync(any, '');
  for (const call of [exportTo(s, dir), importFrom(s, any)]) await assert.rejects(call, /正在查帳務/);
  delete s.gate.holder;
});

test('AC-2-8 匯入到全新的一台：先確認代稱才收集，之後接著存；再匯入同一份不用重新確認', async (t) => {
  const old = await machine(t);
  const file = await exported(old, folder(t));
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  // 還沒打開收集、這個平台不能收集，也能先匯入。
  Object.assign(s.options, { supported: false });
  await s.restart();
  const got = await importFrom(s, file);
  assert.deepEqual(got, { fetches: fetches(old), rows: Number(old.query('SELECT COUNT(*) FROM raw_row')[0]), symbols: Number(old.query('SELECT COUNT(*) FROM symbol_fact')[0]), marks: 0, confirm: ['sinopac-S1'] });
  assert.deepEqual(readdirSync(join(s.dataDir, 'accounting')).filter((n) => !n.startsWith('accounting.sqlite')), [], '空的資料庫不用備份，沒有留下暫存');
  await s.restart({ supported: true });
  await s.on();
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  assert.equal(s.children.length, 0, '沒確認就不登入');
  const { accept } = await s.confirming();
  // 對照寫到一半時不能開始匯入或刪除：不然後寫的會蓋掉「要重新確認」。
  const set = s.vault.set;
  let slow: (() => void) | undefined;
  s.vault.set = async (...args) => { await new Promise<void>((resolve) => { slow = resolve; }); s.vault.set = set; await set(...args); };
  const accepting = accept({ 'sinopac-S1': 1 });
  while (!slow) await new Promise((resolve) => { setTimeout(resolve, 5); });
  await assert.rejects(importFrom(s, file), /等它跑完再試/);
  await assert.rejects(s.call('accounting-delete', { sure: true }), /正在存帳戶的對照/);
  slow();
  await accepting;
  await s.idle();
  assert.deepEqual(s.query("SELECT DISTINCT trading_day FROM fetch WHERE query = 'positions' ORDER BY 1"), ['2026-12-28', '2026-12-29']);
  const anchor = s.vault.get(ANCHOR);
  assert.deepEqual(await importFrom(s, file), { fetches: 0, rows: 0, symbols: 0, marks: 0, confirm: [] });
  assert.equal(s.vault.get(ANCHOR), anchor);
});

test('AC-2-8 自己也收集過的一台匯入別台的：不知道是不是同一個帳戶就先問，什麼都不動；說是才匯入，匯入前留一份，而且要重新確認', async (t) => {
  const old = await machine(t, '2026-12-24');
  const file = await exported(old, folder(t));
  const s = await machine(t);
  const [anchor, before] = [s.vault.get(ANCHOR), fetches(s)];
  const ask = await importFrom(s, file);
  assert.deepEqual('ask' in ask && ask.ask.map(({ account, type, same }) => [account, type, same > 0]), [['sinopac-S1', 'S', true]]);
  assert.deepEqual([fetches(s), s.vault.get(ANCHOR), (await s.status()).confirm], [before, anchor, []]);
  const done = await importFrom(s, file, ['sinopac-S1']);
  assert.ok(!('ask' in done) && done.fetches > 0);
  assert.deepEqual((await s.status()).confirm, ['sinopac-S1']);
  const backups = () => readdirSync(join(s.dataDir, 'accounting', 'backups'));
  assert.equal(backups().length, 1);
  const inside = (name: string) => { const db = s.openDb(join(s.dataDir, 'accounting', 'backups', name)); try { return db.prepare('SELECT COUNT(*) AS n FROM fetch').get()!.n; } finally { db.close(); } };
  assert.equal(inside(backups()[0]!), before);
  // 再匯入同一份：沒有東西要加，匯入前的那一份不能被換掉。
  await importFrom(s, file);
  assert.deepEqual(backups().map(inside), [before]);
  assert.match(importedLines({ fetches: 0, rows: 0, symbols: 0, marks: 0, confirm: ['sinopac-S1'] }).join('\n'), /沒有加東西\n在確認以前不會收集/);
  await s.restart();
  assert.deepEqual((await s.status()).confirm, ['sinopac-S1'], '重開之後照樣要確認');
  // 匯進來的比較晚、最早的那一次沒有變：一樣要確認。
  const newer = await exported(await machine(t, '2026-12-29'), folder(t));
  const first = await machine(t);
  await importFrom(first, newer, ['sinopac-S1']);
  assert.deepEqual((await first.status()).confirm, ['sinopac-S1']);
  const merged = fetches(first);
  await importFrom(first, file, ['sinopac-S1']);
  const left = readdirSync(join(first.dataDir, 'accounting', 'backups'));
  const db = first.openDb(join(first.dataDir, 'accounting', 'backups', left[0]!));
  const n = db.prepare('SELECT COUNT(*) AS n FROM fetch').get()!.n;
  db.close();
  assert.deepEqual([left.length, n], [1, merged], '真的加了東西才換成最近一份');
  // 有新的要加、寫到一半才發現對不起來：整份退回去，先前那一份匯入前的還在、剛留的不留。
  const bad = await exported(first, folder(t));
  const broken = new DatabaseSync(bad);
  broken.exec("DROP TRIGGER fetch_no_update; UPDATE fetch SET client_version = '9'");
  broken.close();
  const [had, count] = [backups(), fetches(s)];
  await assert.rejects(importFrom(s, bad), /沒有匯入/);
  assert.deepEqual([backups(), fetches(s)], [had, count]);
  // 寫到一半寫不進去（像磁碟滿了）：一樣退回去，對照照舊、不用重新確認。
  const full = await machine(t, undefined, plainKit);
  await full.restart();
  const own = new DatabaseSync(join(full.dataDir, 'accounting', 'accounting.sqlite'));
  own.exec("CREATE TRIGGER full BEFORE INSERT ON raw_row BEGIN SELECT RAISE(ABORT, 'full'); END");
  own.close();
  await assert.rejects(importFrom(full, file, ['sinopac-S1']), /整份退回去了/);
  assert.deepEqual([readdirSync(join(full.dataDir, 'accounting', 'backups')), (await full.status()).confirm], [[], []]);
  // 刪除：匯入前留的那一份也刪掉。
  await s.call('accounting-delete', { sure: true });
  assert.equal(existsSync(join(s.dataDir, 'accounting')), false);
});

test('匯入之後，對不上的是哪一種情況等下次重算才寫，不拿匯入以前的', async (t) => {
  const old = await machine(t);
  const dir = folder(t);
  const early = await exported(old, dir);
  old.clock.now = at('2026-12-29T20:00');
  await old.tick();
  old.clock.now += 1000;
  const later = await exported(old, dir);
  const s = await collectKit(t);
  await importFrom(s, early);
  const clues = async () => (await s.status()).accounts[0]!.clues.length;
  await importFrom(s, early); // 重新打開、重算過
  assert.ok(await clues() > 0);
  await importFrom(s, later);
  assert.equal(await clues(), 0);
});

test('匯入別人的帳：已實現沒有一筆一樣，說是同一個也不匯入；壞的、不是帳務的、找不到的檔都不動', async (t) => {
  const old = await collectKit(t);
  old.fake.accounts = [OTHER];
  old.fake.closed = old.fake.closed.map(([row, lots]) => [{ ...row, pnl: Number(row.pnl) + 7 }, lots]);
  await old.on();
  await old.tick();
  const dir = folder(t);
  const file = await exported(old, dir);
  const s = await machine(t);
  const [anchor, before] = [s.vault.get(ANCHOR), fetches(s)];
  const junk = join(dir, 'junk.sqlite');
  writeFileSync(junk, 'not a database at all'.repeat(100));
  const damaged = join(dir, 'damaged.sqlite');
  writeFileSync(damaged, readFileSync(file));
  const db = new DatabaseSync(damaged);
  db.exec("DROP TRIGGER fetch_no_update; UPDATE fetch SET row_count = 99 WHERE query = 'realized'");
  db.close();
  for (const [path, why] of [[file, /不同的帳戶/], [junk, /讀不懂/], [damaged, /不完整/], [join(dir, 'none'), /找不到/], [dir, /找不到/], ['x.sqlite', /完整路徑/], [s.dbFile, /伺服器自己的/]] as const) {
    await assert.rejects(importFrom(s, path, ['sinopac-S1']), why, path);
  }
  assert.deepEqual([fetches(s), s.vault.get(ANCHOR), (await s.status()).confirm], [before, anchor, []]);
  assert.equal(existsSync(join(s.dataDir, 'accounting', 'backups')), false);
});

test('匯入到一半出錯、不知道有沒有存進去：留著要重新確認，不會沒確認就收集', async (t) => {
  const old = await machine(t, '2026-12-29');
  const file = await exported(old, folder(t));
  const { Worker } = await import('node:worker_threads');
  const post = Worker.prototype.postMessage;
  t.after(() => { Worker.prototype.postMessage = post; });
  type W = InstanceType<typeof Worker>;
  // 執行緒直接死掉；執行緒丟出沒接的錯（例如記憶體不足）；已經存進去了，回來的卻是錯誤。
  const ways: [string, (worker: W, message: unknown) => void][] = [
    ['exited', (worker) => { void worker.terminate(); }],
    ['ERR_WORKER_OUT_OF_MEMORY', (worker) => { worker.emit('error', Object.assign(new Error('x'), { code: 'ERR_WORKER_OUT_OF_MEMORY' })); void worker.terminate(); }],
    ['EBUSY', (worker, message) => { const emit = worker.emit.bind(worker); worker.emit = ((event: string, reply: { id: number; ok: boolean }) => (event === 'message' && reply.id === (message as { id: number }).id ? emit('message', { id: reply.id, ok: false, code: 'EBUSY' }) : emit(event as 'message', reply))) as typeof worker.emit; post.call(worker, message); }],
  ];
  for (const [code, way] of ways) {
    const s = await machine(t);
    Worker.prototype.postMessage = function (this: W, message: { name?: string }) { if (message.name === 'import') way(this, message); else post.call(this, message); };
    try { await assert.rejects(importFrom(s, file, ['sinopac-S1']), new RegExp(`${code}.*不知道有沒有存進去`)); } finally { Worker.prototype.postMessage = post; }
    await s.restart();
    assert.deepEqual((await s.status()).confirm, ['sinopac-S1'], code);
  }
});

test('上次匯入到一半留下的暫存，下次打開資料庫就清掉；正在匯入時不接受確認', async (t) => {
  const s = await machine(t);
  const dir = join(s.dataDir, 'accounting');
  mkdirSync(join(dir, 'accounting-import-abc'));
  mkdirSync(join(dir, 'backups'));
  for (const name of ['accounting-import-abc/copy.sqlite', 'backups/.before-import-1.sqlite.9.tmp', 'backups/before-import-1.sqlite', 'backups/accounting-format1-x.sqlite']) writeFileSync(join(dir, name), 'x');
  await s.restart();
  await s.status();
  assert.deepEqual([existsSync(join(dir, 'accounting-import-abc')), readdirSync(join(dir, 'backups')).sort()], [false, ['accounting-format1-x.sqlite', 'before-import-1.sqlite']]);
  const running = exportTo(s, folder(t));
  await assert.rejects(s.call('accounting-confirm', { action: 'accept', choose: {} }), /等它跑完再確認/);
  await running;
});

test('匯入別台的、裡面有找不到市場的：匯入完就照下市清單補上，不用等下一次收集', async (t) => {
  const from = await collectKit(t, { instruments: () => [] });
  from.fake.accounts = from.fake.accounts.filter(only('S'));
  await from.on();
  await from.tick();
  const list: DelistedList = new Map([['8802', [{ venue: 'TPEX', name: '虛構二', until: '2027-06-01' }]]]);
  const to = await collectKit(t, { delisted: () => list, instruments: () => [{ symbol: '8801', venue: 'TWSE', name: '虛構一', currency: 'TWD', priceDecimals: 2 }] });
  await importFrom(to, await exported(from, folder(t)));
  assert.deepEqual(to.query("SELECT symbol || ' ' || venue FROM instrument WHERE symbol IN ('8801', '8802') ORDER BY symbol"), ['8801 TWSE', '8802 TPEX']);
});
