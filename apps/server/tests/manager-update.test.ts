// 管家的更新、備份與還原、開機等待與對時鐘（docs/tasks/linux-host.md 3.3）。整套換版與退回由 tools/linux-host-check.mjs 在真的 Docker 上走過。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openAccounting, sealedFormat as realSealedFormat } from '@istock/accounting';
import { backupUserData, restoreUserData, sameFormats, sealedFormat } from '../src/platform/linux/manager/backup.ts';
import { askWeb, clockProblem, TIME_URLS, waitForClock } from '../src/platform/linux/manager/clock.ts';
import { marketOpen } from '../src/platform/linux/manager/hours.ts';
import type { Launch } from '../src/platform/linux/manager/launch.ts';
import { bootId, readGaveUp, readLaunch, writeGaveUp, writeLaunch } from '../src/platform/linux/manager/launch.ts';
import type { ServerState } from '../src/platform/linux/manager/supervisor.ts';
import { createSwitch } from '../src/platform/linux/manager/switch.ts';
import { beforeTrial, notCounted, PROVE, watchTrial } from '../src/platform/linux/manager/trial.ts';
import { downloadVersion, latestVersion, proveServer, pruneVersions } from '../src/platform/linux/manager/update.ts';
import { createUpdater, finishRollback } from '../src/platform/linux/manager/updater.ts';
import { openTestStorage, tempDir } from './harness.ts';
import { at, plainKit } from './support/collect-kit.ts';
import { until } from './server-harness.ts';

const linux = { skip: process.platform === 'linux' ? false : '只在 Linux 跑', timeout: 60_000 };
const [OLD, NEW] = ['a'.repeat(40), 'b'.repeat(40)];
const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

test('要用哪一版的檔：寫什麼讀回什麼；版本不對當成沒有，看不懂的欄位不收', linux, (t) => {
  const file = join(tempDir(t), 'launch.json');
  assert.equal(readLaunch(file), undefined);
  const full = { current: NEW, previous: OLD, trial: 1, unproven: true as const, backup: NEW, boot: 'x', rolledBack: { from: NEW, backup: NEW }, failed: NEW, failedWhy: '開不起來' };
  writeLaunch(file, full);
  assert.deepEqual(readLaunch(file), full);
  for (const bad of ['{', '[]', '{}', `{"current":"../${OLD}"}`]) { fs.writeFileSync(file, bad); assert.equal(readLaunch(file), undefined, bad); }
  fs.writeFileSync(file, JSON.stringify({ current: OLD, previous: '../x', trial: '1', unproven: 1, backup: '..', boot: 3, rolledBack: { from: '/' }, failed: 1, failedWhy: 1 }));
  assert.deepEqual(readLaunch(file), { current: OLD });
  // 開不好的原因：只認問的那一版的。
  const app = join(file, '..');
  assert.equal(readGaveUp(app, NEW), undefined);
  writeGaveUp(app, NEW, '伺服器太久沒有回答');
  assert.deepEqual([readGaveUp(app, NEW), readGaveUp(app, OLD)], ['伺服器太久沒有回答', undefined]);
  assert.match(bootId() ?? '', /^[0-9a-f-]{36}$/);
});

/** 一個有格式版本的小資料庫；note 是裡面的內容。 */
function database(path: string, version: number, note: string): void {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE IF NOT EXISTS notes(text TEXT)");
  db.prepare("INSERT OR REPLACE INTO meta VALUES ('formatVersion', ?)").run(String(version));
  db.prepare('DELETE FROM notes').run();
  db.prepare('INSERT INTO notes VALUES (?)').run(note);
  db.close();
}
const note = (path: string) => { const db = new DatabaseSync(path, { readOnly: true }); try { return db.prepare('SELECT text FROM notes').get()?.text; } finally { db.close(); } };

test('備份與還原：新版升級過格式的才換回備份、換下來的留著；沒升級過的照舊；行情檔收起來不還原', linux, (t) => {
  const dir = tempDir(t);
  const [user, market] = ['userdata', 'market'].map((name) => join(dir, `${name}.sqlite`)) as [string, string];
  for (const path of [user, market]) database(path, 1, '換版前');
  backupUserData(dir, NEW);
  assert.deepEqual(fs.readdirSync(join(dir, 'update-backups', NEW)).sort(), ['formats.json', 'userdata.sqlite']);
  assert.equal(fs.statSync(join(dir, 'update-backups')).mode & 0o777, 0o700);

  database(user, 1, '新版寫的');
  assert.deepEqual(restoreUserData(dir, NEW), []);
  assert.equal(note(user), '新版寫的', '格式沒變：新版期間改的留著');

  database(user, 2, '升級過');
  database(market, 2, '升級過');
  // 沒停乾淨時留下的紀錄檔要一起收走：不然會套到還原的檔上。
  fs.writeFileSync(`${user}-wal`, '');
  assert.deepEqual(restoreUserData(dir, NEW).sort(), ['market.sqlite', 'userdata.sqlite']);
  assert.deepEqual([note(user), note(`${user}.replaced`)], ['換版前', '升級過']);
  assert.deepEqual([fs.existsSync(market), note(`${market}.replaced`), fs.existsSync(`${user}-wal`)], [false, '升級過', false]);
  // 做到一半斷電：再做一次也對，不會把換下來的蓋掉。
  assert.deepEqual(restoreUserData(dir, NEW), ['market.sqlite'], '行情檔不在，沒有東西要收');
  assert.equal(note(`${user}.replaced`), '升級過');
  // 收起來收到一半斷電：主檔收走了，還沒併進去的紀錄留在原地。
  database(user, 1, '另一次');
  const open = new DatabaseSync(user);
  open.exec("PRAGMA wal_autocheckpoint = 0; UPDATE meta SET value = '2'; UPDATE notes SET text = '升級過'");
  for (const part of ['', '-wal']) fs.copyFileSync(`${user}${part}`, `${user}.copy${part}`);
  open.close();
  fs.renameSync(`${user}.copy`, `${user}.replaced`);
  fs.renameSync(`${user}.copy-wal`, `${user}-wal`);
  fs.rmSync(user);
  assert.ok(restoreUserData(dir, NEW).includes('userdata.sqlite'));
  assert.deepEqual([note(user), note(`${user}.replaced`)], ['換版前', '升級過'], '沒有套到還原的檔上，換下來的也完整');
});

test('帳務的資料庫與設定也備份、還原，都放在帳務自己的資料夾裡；換版之後才有的不動', linux, (t) => {
  const dir = tempDir(t);
  database(join(dir, 'userdata.sqlite'), 1, '換版前');
  const folder = join(dir, 'accounting');
  const [accounting, settings] = [join(folder, 'accounting.sqlite'), join(folder, 'state.json')];
  backupUserData(dir, OLD);
  fs.mkdirSync(folder, { mode: 0o700 });
  database(accounting, 1, '換版前');
  fs.writeFileSync(settings, '{"v":1,"on":true}');
  assert.deepEqual(restoreUserData(dir, OLD), [], '那次備份時還沒有帳務');

  backupUserData(dir, NEW);
  assert.deepEqual(fs.readdirSync(join(dir, 'update-backups', NEW)).sort(), ['formats.json', 'userdata.sqlite']);
  assert.deepEqual(fs.readdirSync(join(folder, 'update-backups', NEW)).sort(), ['accounting.sqlite', 'formats.json', 'state.json']);
  assert.equal(fs.statSync(join(folder, 'update-backups')).mode & 0o777, 0o700);
  fs.writeFileSync(settings, '{"v":1,"on":false}');
  assert.deepEqual(restoreUserData(dir, NEW), [], '格式沒變就留著現在的');
  database(accounting, 2, '升級過');
  fs.writeFileSync(settings, '{"v":2,"on":true}');
  assert.deepEqual(restoreUserData(dir, NEW).sort(), ['accounting.sqlite', 'state.json']);
  assert.deepEqual([note(accounting), note(`${accounting}.replaced`), fs.readFileSync(settings, 'utf8')], ['換版前', '升級過', '{"v":1,"on":true}']);

  // 設定看不懂：不擋更新，還原時也不動它。
  fs.writeFileSync(settings, '壞的');
  backupUserData(dir, OLD);
  assert.deepEqual(restoreUserData(dir, OLD), []);
  assert.throws(() => restoreUserData(dir, 'c'.repeat(40)), /ENOENT/, '使用者的資料找不到備份要說出來，不能當成還原好了');
  // 使用者刪掉帳務之後，備份跟著不見，換回來時也不會冒出來。
  fs.rmSync(folder, { recursive: true });
  assert.deepEqual(restoreUserData(dir, NEW), []);
  assert.equal(fs.existsSync(folder), false);
});

test('帳務檔壞到認不出來：照抄一份、不擋更新，退回時不還原它；讀不了的時候說得出是帳務檔', linux, (t) => {
  const dir = tempDir(t);
  database(join(dir, 'userdata.sqlite'), 1, '換版前');
  const folder = join(dir, 'accounting');
  fs.mkdirSync(folder, { mode: 0o700 });
  const file = join(folder, 'accounting.sqlite');
  // 開頭壞了、空的、短到連檔頭都不夠、是資料庫卻沒有格式。
  const bare = join(dir, 'bare.sqlite');
  const db = new DatabaseSync(bare);
  db.exec('CREATE TABLE notes(text TEXT)');
  db.close();
  for (const [i, broken] of [Buffer.alloc(500, 'x'), Buffer.alloc(0), Buffer.from('SQLite'), fs.readFileSync(bare)].entries()) {
    const name = `${i}`.repeat(40);
    fs.writeFileSync(file, broken);
    backupUserData(dir, name);
    assert.ok(fs.readFileSync(join(folder, 'update-backups', name, 'accounting.sqlite')).equals(broken), '照抄');
    assert.equal(sameFormats(dir, name), true);
    fs.writeFileSync(file, '新版開好的');
    assert.deepEqual(restoreUserData(dir, name), [], '不拿壞的蓋掉現在的');
    assert.equal(fs.readFileSync(file, 'utf8'), '新版開好的');
  }
  database(join(dir, 'userdata.sqlite'), 2, '升級過');
  assert.deepEqual(restoreUserData(dir, '3'.repeat(40)), ['userdata.sqlite'], '使用者的資料照樣還原');
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.throws(() => { backupUserData(dir, NEW); }, /^Error: 帳務檔備份不了（\w+）$/);
});

test('加密的帳務檔：沒有鑰匙也備份得了、換得回來；換下來的每一份都留著，不蓋掉更早的', linux, (t) => {
  const dir = tempDir(t);
  database(join(dir, 'userdata.sqlite'), 1, '換版前');
  const folder = join(dir, 'accounting');
  const file = join(folder, 'accounting.sqlite');
  fs.mkdirSync(folder, { mode: 0o700 });
  // 管家只看檔頭：開頭、加密格式的版本、裡面資料庫的格式版本，後面都是解不開的。
  const sealed = (format: number, rest: string) => { const head = Buffer.alloc(44); head.write('iStock-acct-seal'); head.writeUInt32BE(1, 16); head.writeUInt32BE(format, 20); return Buffer.concat([head, Buffer.from(rest)]); };
  const [before, newer, again] = [sealed(1, '換版前'), sealed(2, '升級過'), sealed(2, '又升級過')];
  const same = (path: string, content: Buffer) => { assert.ok(fs.readFileSync(path).equals(content), path.slice(dir.length)); };
  fs.writeFileSync(file, before);
  fs.writeFileSync(`${file}.last-good`, '前一晚的');
  backupUserData(dir, NEW);
  same(join(folder, 'update-backups', NEW, 'accounting.sqlite'), before);
  assert.ok(sameFormats(dir, NEW));

  fs.writeFileSync(file, sealed(1, '新版寫的'));
  assert.deepEqual(restoreUserData(dir, NEW), [], '格式沒變：留著現在的');
  fs.writeFileSync(file, newer);
  assert.ok(!sameFormats(dir, NEW));
  assert.deepEqual(restoreUserData(dir, NEW), ['accounting.sqlite']);
  same(file, before);
  same(`${file}.replaced`, newer);
  fs.writeFileSync(file, again);
  restoreUserData(dir, NEW);
  same(file, before);
  same(`${file}.replaced`, newer);
  same(`${file}.replaced.2`, again);
  assert.deepEqual(fs.readdirSync(folder).sort(), ['accounting.sqlite', 'accounting.sqlite.last-good', 'accounting.sqlite.replaced', 'accounting.sqlite.replaced.2', 'update-backups']);

  // 沒加密的也一樣；收到一半斷電，剩下的紀錄跟著最後換下來的那一份，不另外起一個名稱。
  fs.rmSync(file);
  database(file, 9, '沒加密的');
  fs.renameSync(file, `${file}.replaced.3`);
  fs.writeFileSync(`${file}-wal`, '紀錄');
  restoreUserData(dir, NEW);
  same(file, before);
  assert.deepEqual([fs.readFileSync(`${file}.replaced.3-wal`, 'utf8'), fs.existsSync(`${file}-wal`), fs.existsSync(`${file}.replaced.4`)], ['紀錄', false, false]);
});

test('管家讀的檔頭和帳務套件寫的一樣', linux, async (t) => {
  const dir = tempDir(t);
  const [sealed, plain, short] = [join(dir, 'sealed'), join(dir, 'plain'), join(dir, 'short')];
  (await openAccounting(sealed, { now: Date.now, key: Buffer.alloc(32, 7) })).db.close();
  database(plain, 1, 'x');
  fs.writeFileSync(short, 'iStock-acct-seal');
  assert.ok(sealedFormat(sealed)! > 0);
  for (const path of [sealed, plain, short]) assert.equal(sealedFormat(path), realSealedFormat(path), path.slice(dir.length));
});

test('管家只用 Node 內建的模組：套件是它裝的，引用了就開不起來', linux, () => {
  const seen = new Set<string>();
  const outside: string[] = [];
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, name] of fs.readFileSync(file, 'utf8').matchAll(/^(?:import|export) (?!type )(?:[^'";]*? from )?'([^']+)'/gm)) {
      if (name!.startsWith('.')) visit(join(dirname(file), name!)); else if (!name!.startsWith('node:')) outside.push(`${file.split('/src/').at(-1)}：${name}`);
    }
  };
  visit(fileURLToPath(new URL('../src/platform/linux/manager/main.ts', import.meta.url)));
  assert.ok([...seen].some((f) => f.endsWith('manager/backup.ts')));
  assert.deepEqual(outside, []);
});

test('換版期間收集到的帳務：格式沒變時退回照樣在；格式變了才換回備份，新版那一份留著，舊版當天再收一次', linux, async (t) => {
  const s = await plainKit(t);
  database(join(s.dataDir, 'userdata.sqlite'), 1, '換版前');
  const days = () => s.query("SELECT DISTINCT trading_day FROM fetch WHERE account = 'sinopac-S1' AND query = 'balance' AND status = 'ok' ORDER BY 1");
  await s.on();
  s.clock.now = at('2026-12-24T20:30');
  await s.tick();
  assert.deepEqual(days(), ['2026-12-24']);
  await s.restart();
  backupUserData(s.dataDir, NEW);
  // 新版在 12-28 收了一天，然後被判定開不好。
  s.clock.now = at('2026-12-28T20:30');
  await s.tick();
  assert.deepEqual(days(), ['2026-12-24', '2026-12-28']);
  await s.restart();
  assert.deepEqual(restoreUserData(s.dataDir, NEW), []);
  assert.deepEqual(days(), ['2026-12-24', '2026-12-28'], '格式沒變：備份不蓋掉後來收集到的');

  const db = new DatabaseSync(s.dbFile);
  const { value } = db.prepare("SELECT value FROM meta WHERE key = 'formatVersion'").get() as { value: string };
  db.prepare("UPDATE meta SET value = '99' WHERE key = 'formatVersion'").run();
  db.close();
  assert.deepEqual(restoreUserData(s.dataDir, NEW), ['accounting.sqlite']);
  assert.deepEqual(days(), ['2026-12-24']);
  assert.equal(s.query("SELECT value FROM meta WHERE key = 'formatVersion'")[0], value);
  const aside = new DatabaseSync(`${s.dbFile}.replaced`, { readOnly: true });
  assert.equal(aside.prepare("SELECT count(*) AS n FROM fetch WHERE trading_day = '2026-12-28'").get()!.n as number > 0, true, '新版收到的那一天留在換下來的那一份');
  aside.close();
  await s.restart();
  s.clock.now = at('2026-12-28T20:40');
  await s.tick();
  assert.deepEqual(days(), ['2026-12-24', '2026-12-28'], '舊版看資料庫裡沒有，當天再收一次');
  // 使用者刪掉帳務：備份與換下來的那一份都在同一個資料夾，跟著不見。
  await s.call('accounting-delete', { sure: true });
  assert.equal(fs.existsSync(join(s.dataDir, 'accounting')), false);
});

test('收起來收到一半斷電：主檔最先收，剩下的下一次收完；更早以前換下來的紀錄不留', linux, (t) => {
  const dir = tempDir(t);
  const user = join(dir, 'userdata.sqlite');
  database(user, 1, '換版前');
  backupUserData(dir, NEW);
  database(user, 2, '升級過');
  fs.writeFileSync(`${user}-wal`, '');
  const real = fs.renameSync;
  const moved: string[] = [];
  const mocked = t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (moved.length) throw new Error('斷電');
    moved.push(from);
    real(from, to);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => { restoreUserData(dir, NEW); }, /斷電/); } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(moved, [user]);
  assert.deepEqual(restoreUserData(dir, NEW), ['userdata.sqlite']);
  assert.deepEqual([note(user), note(`${user}.replaced`)], ['換版前', '升級過']);

  // 第二次退回：這次換下來的沒有紀錄檔，上一次的不能留著配錯。
  const db = new DatabaseSync(user);
  db.exec("PRAGMA journal_mode = DELETE; UPDATE meta SET value = '2'");
  db.close();
  fs.writeFileSync(`${user}.replaced-wal`, '上一次的');
  restoreUserData(dir, NEW);
  assert.ok(!fs.existsSync(`${user}.replaced-wal`));
});

test('備份：檔壞了就丟錯、不留半份；只留最近三次', linux, (t) => {
  const dir = tempDir(t);
  const root = join(dir, 'update-backups');
  fs.writeFileSync(join(dir, 'userdata.sqlite'), '不是資料庫');
  assert.throws(() => { backupUserData(dir, OLD); });
  assert.ok(!fs.existsSync(join(root, OLD)));
  fs.rmSync(join(dir, 'userdata.sqlite'));
  const bare = new DatabaseSync(join(dir, 'userdata.sqlite'));
  bare.exec('CREATE TABLE notes(text TEXT)');
  bare.close();
  assert.throws(() => { backupUserData(dir, OLD); }, /讀不出格式/, '不知道格式就看不出要不要還原');
  // 上一次做到一半留下的（這裡就有）不影響下一次。
  assert.deepEqual(fs.readdirSync(root), ['.new']);
  fs.rmSync(join(dir, 'userdata.sqlite'));
  database(join(dir, 'userdata.sqlite'), 1, '一');
  const names = ['1', '2', '3', '4'].map((n) => n.repeat(40));
  for (const [i, name] of names.entries()) {
    backupUserData(dir, name);
    fs.utimesSync(join(root, name), i + 1, i + 1);
  }
  assert.deepEqual(fs.readdirSync(root).sort(), names.slice(1));
  database(join(dir, 'userdata.sqlite'), 1, '二');
  backupUserData(dir, names[1]!);
  assert.deepEqual([fs.readdirSync(root).sort(), note(join(root, names[1]!, 'userdata.sqlite'))], [names.slice(1), '二'], '同一版再備份一次是換新的');
});

test('真的伺服器的資料庫讀得出格式：不然退回時看不出升級過', linux, async (t) => {
  const dir = tempDir(t);
  await (await openTestStorage({ dir })).close();
  backupUserData(dir, NEW);
  const formats = JSON.parse(fs.readFileSync(join(dir, 'update-backups', NEW, 'formats.json'), 'utf8')) as Record<string, string>;
  assert.deepEqual(Object.keys(formats).sort(), ['market.sqlite', 'userdata.sqlite']);
  for (const format of Object.values(formats)) assert.match(format, /"value":"\d+"/);
  const db = new DatabaseSync(join(dir, 'userdata.sqlite'));
  db.exec("UPDATE meta SET value = value + 1 WHERE key = 'format'");
  db.close();
  assert.deepEqual(restoreUserData(dir, NEW), ['userdata.sqlite']);
  await (await openTestStorage({ dir })).close();
});

test('時鐘：差 5 秒以內才準；第一個問不到就問下一個；都問不到不算準', linux, async (t) => {
  const dataDir = tempDir(t);
  const { signal } = new AbortController();
  const at = Date.parse('2026-03-02T01:00:00Z');
  // 標頭只到秒：真的時間在那一秒的中間上下。
  const ask = async () => at;
  const problem = (off: number) => clockProblem({ dataDir, ask, now: () => at + 500 + off }, signal);
  for (const off of [0, 4900, -4900]) assert.equal(await problem(off), undefined, String(off));
  assert.match(await problem(5100) ?? '', /快了約 5 秒/);
  assert.match(await problem(-60_000) ?? '', /慢了約 60 秒/);

  const asked: string[] = [];
  assert.equal(await clockProblem({ dataDir, now: () => at, ask: async (url) => { asked.push(url); return asked.length < 3 ? undefined : at; } }, signal), undefined);
  assert.deepEqual(asked, TIME_URLS);
  assert.ok(TIME_URLS.every((url) => url.startsWith('https://')));
  assert.equal(TIME_URLS.at(-1), 'https://api.github.com/', '有次數上限的放最後');
  const none = { dataDir, ask: async () => undefined };
  assert.match(await clockProblem(none, signal) ?? '', /連不到網路/);
  fs.writeFileSync(join(dataDir, 'market.sqlite'), '');
  assert.match(await clockProblem({ ...none, now: () => Date.now() - 60_000 }, signal) ?? '', /比上次存資料的時間還早/);
});

test('問網站現在幾點：看回應的 Date；沒有、看不懂、連不到都是不知道', linux, async (t) => {
  let date: string | undefined = 'Mon, 02 Mar 2026 01:00:00 GMT';
  const server = createServer((_request, response) => { response.sendDate = false; if (date) response.setHeader('Date', date); response.end(); });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const { signal } = new AbortController();
  assert.equal(await askWeb(url, signal), Date.parse('2026-03-02T01:00:00Z'));
  for (date of [undefined, 'not a time']) assert.equal(await askWeb(url, signal), undefined);
  server.closeAllConnections();
  await new Promise((resolve) => { server.close(resolve); });
  assert.equal(await askWeb(url, signal), undefined);
  t.diagnostic(TIME_URLS.join());
});

test('等時鐘：準了自己接著做，同一個原因只說一次；叫停馬上回來', linux, async (t) => {
  const dataDir = tempDir(t);
  const said: string[] = [];
  let asked = 0;
  await waitForClock({ dataDir, retryMs: 5, log: (text) => { said.push(text); }, ask: async () => (++asked <= 12 ? Date.now() + 60_000 * asked : Date.now()) }, new AbortController().signal);
  assert.equal(asked, 13);
  assert.equal(said.length, 2);
  assert.match(said[0]!, /慢了.*先不開伺服器/);
  const stop = new AbortController();
  const waiting = waitForClock({ dataDir, retryMs: 60_000, log() {}, ask: async () => undefined }, stop.signal);
  setTimeout(() => { stop.abort(); }, 20);
  const started = Date.now();
  await waiting;
  assert.ok(Date.now() - started < 5000);
  // 剛好在問的時候叫停：不寫記錄、不再等。
  said.length = 0;
  const late = new AbortController();
  await waitForClock({ dataDir, retryMs: 60_000, log: (text) => { said.push(text); }, ask: async () => { late.abort(); return undefined; } }, late.signal);
  assert.deepEqual(said, []);
});

test('盤中：台股、美股的正規盤與期貨夜盤算；休市日、收盤後不算', () => {
  const open = (time: string) => marketOpen(Date.parse(time));
  assert.deepEqual(['2026-12-29T10:00+08:00', '2026-12-29T22:45+08:00', '2026-12-29T16:00+08:00'].map(open), [true, true, true]);
  assert.deepEqual(['2026-12-29T08:30+08:00', '2026-12-29T14:30+08:00', '2026-12-27T10:00+08:00', '2027-01-01T10:00+08:00'].map(open), [false, false, false, false]);
});

/** 假的下載來源。 */
async function source(t: TestContext, answers: Record<string, Buffer | string>) {
  const server = createServer((request, response) => {
    const body = answers[request.url!];
    if (body === undefined) response.statusCode = 404;
    response.end(body);
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { api: base, tar: `${base}/tar`, ref: 'main' };
}

const write = (path: string) => { fs.mkdirSync(join(path, '..'), { recursive: true }); fs.writeFileSync(path, ''); };

function archive(t: TestContext, file: string): Buffer {
  const dir = tempDir(t);
  fs.mkdirSync(join(dir, 'repo', file, '..'), { recursive: true });
  fs.writeFileSync(join(dir, 'repo', file), '內容'.repeat(5000));
  execFileSync('tar', ['-czf', join(dir, 'a.tgz'), '-C', dir, 'repo']);
  return fs.readFileSync(join(dir, 'a.tgz'));
}
const MANAGER = 'apps/server/src/platform/linux/manager/main.ts';

test('查最新的版本：不是版本代號的不收；指定了某一版就用它', linux, async (t) => {
  const { signal } = new AbortController();
  assert.equal(await latestVersion(await source(t, { '/commits/main': `${NEW}\n` }), signal), NEW);
  await assert.rejects(latestVersion(await source(t, { '/commits/main': `${NEW}/../x` }), signal), /查不到/);
  await assert.rejects(latestVersion(await source(t, {}), signal), /HTTP 404/);
  assert.equal(await latestVersion({ ...await source(t, {}), ref: OLD }, signal), OLD);
});

test('下載新版：下載到一半、少了管家的都不留；好的整份換上去；只留要留的', linux, async (t) => {
  const { signal } = new AbortController();
  const folder = tempDir(t);
  fs.mkdirSync(join(folder, OLD));
  const good = archive(t, MANAGER);
  const bad: [Record<string, Buffer>, RegExp][] = [
    [{}, /HTTP 404/],
    [{ [`/tar/${NEW}`]: good.subarray(0, good.length - 20) }, /解不開/],
    [{ [`/tar/${NEW}`]: archive(t, 'README.md') }, /不能在這裡跑/],
  ];
  for (const [answers, why] of bad) {
    await assert.rejects(downloadVersion(await source(t, answers), NEW, folder, signal), why);
    assert.deepEqual(fs.readdirSync(folder), [OLD]);
  }
  fs.mkdirSync(join(folder, NEW));
  fs.writeFileSync(join(folder, NEW, '上次留下的'), '');
  write(join(folder, '.new', '做到一半的'));
  assert.equal(await downloadVersion(await source(t, { [`/tar/${NEW}`]: good }), NEW, folder, signal), join(folder, NEW));
  assert.deepEqual([fs.readdirSync(folder), fs.readdirSync(join(folder, NEW))], [[OLD, NEW], ['apps']]);
  fs.mkdirSync(join(folder, '.new'));
  pruneVersions(folder, [NEW, undefined]);
  assert.deepEqual(fs.readdirSync(folder), [NEW]);
});

test('新版開得好不好：好了還要穩一段時間、最後再問一次；當掉、太久沒好、卡住是不行；被停掉沒有結論', async () => {
  const run = async (steps: [number, Partial<{ state: ServerState; crashes: number }>][], abortAt?: number, answers: boolean[] = []) => {
    const server = { state: 'starting' as ServerState, crashes: 2 };
    const stop = new AbortController();
    for (const [ms, change] of steps) setTimeout(() => { Object.assign(server, change); }, ms);
    if (abortAt) setTimeout(() => { stop.abort(); }, abortAt);
    const started = performance.now();
    const good = await proveServer({ server, healthy: async () => answers.shift() ?? true, startMs: 300, steadyMs: 200, pollMs: 5, signal: stop.signal });
    return { good, ms: performance.now() - started };
  };
  const [fine, late, crashed, crashedLater, stopped, ended, busy, hung] = await Promise.all([
    run([[150, { state: 'running' }]]), run([]), run([[50, { state: 'waiting', crashes: 3 }]]),
    run([[10, { state: 'running' }], [100, { state: 'waiting', crashes: 3 }]]), run([[50, { state: 'stopping' }]]), run([], 50),
    run([[10, { state: 'running' }]], undefined, [false, false, true]), run([[10, { state: 'running' }]], undefined, [false, false, false, true]),
  ]);
  assert.equal(fine.good, true);
  assert.ok(fine.ms >= 340, `${fine.ms}`);
  assert.equal(late.good, false);
  assert.ok(late.ms >= 290 && late.ms < 1500, `${late.ms}`);
  assert.ok(crashed.ms < 250 && crashedLater.ms < 250, `當掉馬上知道：${crashed.ms}、${crashedLater.ms}`);
  assert.deepEqual([crashed.good, crashedLater.good, stopped.good, ended.good], [false, false, undefined, undefined]);
  assert.deepEqual([busy.good, hung.good], [true, false], '連續三次都不回答才算卡住');
});

test('換版後的結論：開好了定下來；不好就記第一次、結束；關著時先算數、之後開才看；停容器不算', linux, async () => {
  const boot = bootId();
  const swapped = { current: NEW, previous: OLD, backup: NEW, trial: 1, unproven: true as const };
  const { trial: _, ...unproven } = swapped;
  const run = async (launch: Launch, steps: [number, Partial<{ state: ServerState; crashes: number }>][], first: ServerState = 'starting') => {
    const server = { state: first, crashes: 0 };
    const saved: Launch[] = [launch];
    const gaveUp: string[] = [];
    const stop = new AbortController();
    for (const [ms, change] of steps) setTimeout(() => { Object.assign(server, change); }, ms);
    const timer = setTimeout(() => { stop.abort(); }, 1500);
    await watchTrial({ get: () => saved.at(-1), save: (next) => { saved.push(next); }, server, healthy: async () => true, giveUp: async (why) => { gaveUp.push(why); }, log() {}, startMs: 300, steadyMs: 50, pollMs: 5, signal: stop.signal });
    clearTimeout(timer);
    return { saved: saved.slice(1), gaveUp };
  };
  const settled = { current: NEW, previous: OLD };
  const [good, crashed, later, laterBad, off, plain] = await Promise.all([
    run(swapped, [[20, { state: 'running' }]]), run(swapped, [[20, { state: 'waiting', crashes: 1 }]]),
    run(swapped, [[30, { state: 'starting' }], [60, { state: 'running' }]], 'off'), run(swapped, [[30, { state: 'waiting', crashes: 1 }], [20, { state: 'starting' }]], 'off'),
    run(swapped, [], 'off'), run(settled, [[20, { state: 'waiting', crashes: 1 }]]),
  ]);
  assert.deepEqual(good, { saved: [settled], gaveUp: [] });
  assert.deepEqual(crashed, { saved: [], gaveUp: ['伺服器開了又自己結束'] });
  assert.deepEqual(later, { saved: [unproven, settled], gaveUp: [] });
  assert.deepEqual(laterBad, { saved: [unproven], gaveUp: ['伺服器開了又自己結束'] });
  assert.deepEqual(off, { saved: [unproven], gaveUp: [] });
  assert.deepEqual(plain, { saved: [], gaveUp: [] }, '早就開好的版本當掉，不歸這裡管');
  assert.deepEqual([notCounted(swapped), notCounted(settled)], [{ ...swapped, trial: 0 }, settled]);
  // 正在停的那一段時間：等，不空轉（空轉會卡住整個管家，連停好了都不知道）。
  let looked = 0;
  const stop = new AbortController();
  setTimeout(() => { stop.abort(); }, 100);
  await watchTrial({
    get: () => swapped, save() {}, healthy: async () => true, giveUp: async () => undefined, log() {}, startMs: 300, steadyMs: 50, pollMs: 5, signal: stop.signal,
    server: { crashes: 0, get state(): ServerState { if (++looked > 1000) throw new Error('空轉'); return 'stopping'; } },
  });
  // 後來才開伺服器：開之前先算第一次。已經在算的、早就開好的不動。
  assert.deepEqual([beforeTrial(unproven, boot), beforeTrial(unproven, undefined)], [{ ...unproven, trial: 1, boot }, swapped]);
  assert.deepEqual([beforeTrial(swapped, boot), beforeTrial(settled, boot)], [undefined, undefined]);
  assert.ok(PROVE.startMs + PROVE.steadyMs + 60_000 < 600_000, '要比 pid1.sh 當它停住的時間短');
  assert.ok(PROVE.startMs >= 180_000 && PROVE.steadyMs >= 60_000, '低功耗的主機第一次開一版約要 1 分鐘：太短會退掉好的新版');
});

function switching(t: TestContext, change: Partial<Parameters<typeof createSwitch>[0]> = {}) {
  const exits: number[] = [];
  const wantFile = join(tempDir(t), 'desired.json');
  const power = createSwitch({
    file: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: tempDir(t), healthy: () => Promise.resolve(true), strays: () => [], log() {},
    stopMs: 3000, strayMs: 20, backoffMs: [20], steadyMs: 60_000, pollMs: 5, watchMs: 60_000, silentMax: 5, wantFile, ready: () => true, exit: (code) => { exits.push(code); }, ...change,
  });
  t.after(async () => { await power.server.stop(); });
  return { power, exits, wantFile };
}

test('開機先等一段時間、再等時鐘準；等的時候按停止、待命就不開，按開始不等時間但還是等時鐘', linux, async (t) => {
  let right: () => void = () => undefined;
  let asked = 0;
  const clockReady = (signal: AbortSignal) => new Promise<void>((resolve) => { asked++; right = resolve; signal.addEventListener('abort', () => { resolve(); }); });
  const { power } = switching(t, { clockReady });
  await power.resume({ waitMs: 100 });
  assert.deepEqual([power.hold, power.server.state, asked], ['boot', 'off', 0]);
  assert.ok(await until(() => power.hold === 'clock'));
  assert.equal(power.server.state, 'off');
  right();
  assert.ok(await until(() => power.server.state === 'running'));
  assert.equal(power.hold, undefined);

  await power.stop();
  for (const cancel of ['stop', 'standby', 'end'] as const) {
    for (const waitMs of [30, 0]) {
      const other = switching(t, { clockReady });
      await other.power.resume({ waitMs });
      await other.power[cancel]();
      await pause(60);
      right();
      await pause(20);
      assert.deepEqual([other.power.server.state, other.power.hold], ['off', undefined], `${cancel} ${waitMs}`);
    }
  }
  const hurry = switching(t, { clockReady });
  await hurry.power.resume({ waitMs: 60_000 });
  await hurry.power.start();
  assert.equal(hurry.power.hold, 'clock');
  right();
  assert.ok(await until(() => hurry.power.server.state === 'running'));
  // 開機等到一半按開始、又按停止：前面那一次等的也不能再把它開起來。
  const asking = switching(t, { clockReady });
  await asking.power.resume();
  const first = right;
  await asking.power.start();
  await asking.power.stop();
  first();
  right();
  await pause(20);
  assert.equal(asking.power.server.state, 'off', '等時鐘時按開始再按停止');
  const twice = switching(t);
  await twice.power.resume({ waitMs: 60 });
  await twice.power.start();
  await twice.power.stop();
  await pause(120);
  assert.equal(twice.power.server.state, 'off');
  const before = asked;
  const swapped = switching(t, { clockReady });
  await swapped.power.resume({ trusted: true });
  assert.notEqual(swapped.power.server.state, 'off');
  assert.equal(asked, before, '換版重開的不再等');
});

test('待命：停好、記得住，重開之後也不開；再按開始就開', linux, async (t) => {
  const { power, wantFile } = switching(t);
  await power.resume();
  await power.standby();
  assert.deepEqual([power.server.state, fs.readFileSync(wantFile, 'utf8')], ['off', '{"want":"standby"}']);
  const again = switching(t, { wantFile });
  await again.power.resume();
  assert.deepEqual([again.power.want, again.power.server.state], ['standby', 'off']);
  await again.power.start();
  assert.deepEqual([again.power.want, again.power.server.state === 'off'], ['on', false]);
});

test('換版：停乾淨才備份，做完結束；備份失敗就照原本的開回來、不結束；關著的維持關著', linux, async (t) => {
  const { power, exits } = switching(t, { clockReady: () => new Promise(() => undefined) });
  await power.resume({ trusted: true });
  assert.ok(await until(() => power.server.state === 'running'));
  await assert.rejects(power.swap(() => { throw new Error('空間不夠'); }), /空間不夠/);
  assert.deepEqual([power.server.state === 'off', power.hold, exits], [false, undefined, []], '剛才還在跑：不用再對時鐘');
  const seen: unknown[] = [];
  await power.swap((wasOn) => { seen.push(wasOn, power.server.state); });
  assert.deepEqual([seen, exits, power.want], [[true, 'off'], [0], 'on']);
  const off = switching(t);
  await off.power.stop();
  await assert.rejects(off.power.swap(() => { throw new Error('空間不夠'); }));
  assert.equal(off.power.server.state, 'off');
  await off.power.swap((wasOn) => { seen.push(wasOn); });
  assert.deepEqual([seen.at(-1), off.exits], [false, [0]]);
  await off.power.start();
  assert.equal(off.power.server.state, 'off', '要結束了就不再開');

  const held = switching(t, { clockReady: () => new Promise(() => undefined) });
  await held.power.resume();
  await assert.rejects(held.power.swap(() => { throw new Error('空間不夠'); }));
  assert.deepEqual([held.power.hold, held.power.server.state], ['clock', 'off'], '本來就在等時鐘的，接著等');

  const ending = switching(t);
  await ending.power.resume();
  void ending.power.end();
  await ending.power.swap(() => { seen.push('不該做'); });
  assert.ok(!seen.includes('不該做'), '容器要停了就不換');

  const failed = switching(t);
  await failed.power.resume();
  await failed.power.giveUp();
  assert.deepEqual([failed.power.server.state, failed.exits, failed.power.want], ['off', [1], 'on']);
  await failed.power.start();
  assert.equal(failed.power.server.state, 'off');
});

test('真的要開伺服器之前才叫 beforeStart：等的時候不叫、關著不叫；記不進去就不開、結束', linux, async (t) => {
  const seen: string[] = [];
  let right: () => void = () => undefined;
  const { power } = switching(t, { clockReady: () => new Promise<void>((resolve) => { right = resolve; }), beforeStart: () => { seen.push(power.server.state); } });
  await power.resume();
  await pause(20);
  assert.equal(seen.length, 0);
  right();
  assert.ok(await until(() => power.server.state === 'running'));
  assert.deepEqual(seen, ['off']);
  const trusted = switching(t, { clockReady: async () => undefined, beforeStart: () => { seen.push('trusted'); } });
  await trusted.power.resume({ trusted: true });
  assert.ok(seen.includes('trusted'), '不用等的那條路也要叫');
  const full = switching(t, { clockReady: async () => undefined, beforeStart: () => { throw new Error('空間滿了'); } });
  await full.power.resume();
  assert.ok(await until(() => full.exits.length > 0));
  assert.deepEqual([full.exits, full.power.server.state], [[1], 'off']);
});

/** 更新的流程：真的下載、備份，安裝與開關用假的。 */
async function updating(t: TestContext, change: Partial<Parameters<typeof createUpdater>[0]> = {}) {
  const [app, data] = [tempDir(t), tempDir(t)];
  fs.mkdirSync(join(app, 'versions', OLD), { recursive: true });
  fs.mkdirSync(join(app, 'versions', 'c'.repeat(40)));
  fs.mkdirSync(join(app, 'cache/manager'), { recursive: true });
  database(join(data, 'userdata.sqlite'), 1, '換版前');
  let launch: Launch | undefined = { current: OLD };
  const swaps: string[] = [];
  const updater = createUpdater({
    version: OLD, app, data, source: await source(t, { '/commits/main': NEW, [`/tar/${NEW}`]: archive(t, MANAGER) }), launch: { get: () => launch, save: (next) => { launch = next; } },
    ready: () => true, install: async (dir, commit) => { swaps.push(`install ${commit === NEW && dir === join(app, 'versions', NEW)}`); }, marketOpen: async () => false,
    swap: async (work) => { swaps.push('swap'); work(true); }, log() {}, signal: new AbortController().signal, answerMs: 5, ...change,
  });
  return { updater, app, data, swaps, launch: () => launch, set: (next: Launch) => { launch = next; }, versions: () => fs.readdirSync(join(app, 'versions')) };
}

test('更新：裝好先回答，再停伺服器、備份、記下要用新的那一版與這一次開機；清掉更舊的', linux, async (t) => {
  const u = await updating(t);
  assert.deepEqual(await u.updater.update(false), { to: NEW });
  assert.deepEqual(u.swaps, ['install true'], '還沒換');
  assert.equal((u.updater.last as { to: string }).to, NEW);
  await assert.rejects(u.updater.update(false), /已經在更新了/);
  assert.ok(await until(() => u.swaps.length === 2));
  assert.deepEqual(u.launch(), { current: NEW, previous: OLD, backup: NEW, boot: bootId(), trial: 0, unproven: true });
  assert.deepEqual([u.versions(), fs.existsSync(join(u.app, 'cache'))], [[OLD, NEW], false]);
  assert.equal(note(join(u.data, 'update-backups', NEW, 'userdata.sqlite')), '換版前');
  const off = await updating(t, { swap: async (work) => { work(false); } });
  await off.updater.update(false);
  assert.ok(await until(() => off.launch()?.current === NEW));
  assert.equal(off.launch()!.boot, undefined, '伺服器本來就關著：之後開的時候照樣對時鐘');
});

test('更新不收、不換的時候：還沒裝好、上一次的還沒確定、裝不起來、裝好時已經開盤、備份失敗；都照舊跑，能再試', linux, async (t) => {
  await assert.rejects((await updating(t, { ready: () => false })).updater.update(true), /還在安裝/);
  const unproven = await updating(t);
  unproven.set({ current: OLD, previous: NEW, unproven: true, trial: 1, backup: OLD });
  await assert.rejects(unproven.updater.update(true), /還在確定/);
  assert.equal(unproven.versions().length, 2, '上一版還在');

  const broken = await updating(t, { install: async () => { throw new Error('壞了'); } });
  for (let i = 0; i < 2; i++) await assert.rejects(broken.updater.update(true), /沒有成功.*壞了/);
  assert.match((broken.updater.last as { error: string }).error, /沒有成功.*壞了/, '面板看得到為什麼');
  assert.deepEqual([broken.versions(), broken.updater.doing, broken.launch()], [[OLD], undefined, { current: OLD }]);

  const open = await updating(t, { marketOpen: async () => true });
  await assert.rejects(open.updater.update(false), /已經開盤/);
  assert.deepEqual(open.versions(), [OLD]);
  assert.deepEqual(await open.updater.update(true), { to: NEW });

  const full = await updating(t);
  fs.writeFileSync(join(full.data, 'userdata.sqlite'), '壞的檔');
  await full.updater.update(true);
  assert.ok(await until(() => full.swaps.includes('swap')));
  assert.ok(await until(() => full.updater.doing === undefined));
  assert.deepEqual(full.launch(), { current: OLD });
  assert.match((full.updater.last as { error: string }).error, /沒有換過去.*使用者的資料備份不了/);

  const same = await updating(t, { version: NEW });
  assert.equal(same.updater.last, undefined);
  assert.deepEqual([await same.updater.update(true), (same.updater.last as unknown as { to: null }).to, same.updater.doing, same.swaps], [{ to: null }, null, undefined, []]);
});

test('還沒確定開得好的一版、伺服器一直關著：收更新；換回來要換回更早那個好的，用它那時候的備份', linux, async (t) => {
  const better = 'c'.repeat(40);
  const u = await updating(t, { swap: async (work) => { work(false); } });
  const unproven: Launch = { current: OLD, previous: better, backup: OLD, unproven: true };
  u.set(unproven);
  await u.updater.update(true);
  assert.ok(await until(() => u.launch()?.current === NEW));
  assert.deepEqual(u.launch(), { current: NEW, previous: better, backup: OLD, trial: 0, unproven: true });
  assert.deepEqual([u.versions(), fs.existsSync(join(u.data, 'update-backups'))], [[OLD, NEW, better], false]);
  // 那之後管家在伺服器關著時改過資料（撤銷裝置）：格式沒變就重新備份，換回來時撤銷的不會又有效。
  const changed = await updating(t, { swap: async (work) => { work(false); } });
  changed.set(unproven);
  const [file, backup] = [join(changed.data, 'userdata.sqlite'), (name: string) => join(changed.data, 'update-backups', name, 'userdata.sqlite')];
  backupUserData(changed.data, OLD);
  database(file, 1, '撤銷之後');
  await changed.updater.update(true);
  assert.ok(await until(() => changed.launch()?.current === NEW));
  assert.deepEqual([changed.launch()!.previous, changed.launch()!.backup, note(backup(NEW))], [better, NEW, '撤銷之後']);
  // 中間那一版只把行情檔升級過：換回來時照樣看得出來、收起來，不然那個好的版本開不了。
  const market = await updating(t, { swap: async (work) => { work(false); } });
  market.set(unproven);
  const prices = join(market.data, 'market.sqlite');
  database(prices, 1, '行情');
  backupUserData(market.data, OLD);
  database(prices, 2, '行情');
  await market.updater.update(true);
  assert.ok(await until(() => market.launch()?.current === NEW));
  assert.deepEqual([restoreUserData(market.data, market.launch()!.backup!), fs.existsSync(prices)], [['market.sqlite'], false]);
  // 格式已經不一樣（只有帳務的也算）：那個好的版本看不懂現在的，照用舊的備份。
  const books = await updating(t, { swap: async (work) => { work(false); } });
  books.set(unproven);
  const book = join(books.data, 'accounting/accounting.sqlite');
  fs.mkdirSync(join(book, '..'));
  database(book, 1, '帳務');
  backupUserData(books.data, OLD);
  database(book, 2, '帳務');
  await books.updater.update(true);
  assert.ok(await until(() => books.launch()?.current === NEW));
  assert.equal(books.launch()!.backup, OLD);
  const upgraded = await updating(t, { swap: async (work) => { work(false); } });
  upgraded.set(unproven);
  backupUserData(upgraded.data, OLD);
  database(join(upgraded.data, 'userdata.sqlite'), 2, '升級過');
  await upgraded.updater.update(true);
  assert.ok(await until(() => upgraded.launch()?.current === NEW));
  assert.equal(upgraded.launch()!.backup, OLD);
  const broken = await updating(t, { install: async () => { throw new Error('壞了'); } });
  broken.set(unproven);
  await assert.rejects(broken.updater.update(true));
  assert.deepEqual(broken.versions(), [OLD, better], '裝不起來也不能丟掉好的那一版');
});

test('換回上一版：還原好了才往下走、丟掉壞的那一版；還原不了就說原因、隔一陣子再試，叫停就停', linux, async (t) => {
  const setup = (retryMs = 20) => {
    const [app, data] = [tempDir(t), tempDir(t)];
    for (const version of [OLD, NEW]) fs.mkdirSync(join(app, 'versions', version), { recursive: true });
    database(join(data, 'userdata.sqlite'), 1, '換版前');
    backupUserData(data, NEW);
    database(join(data, 'userdata.sqlite'), 2, '升級過');
    let launch: Launch | undefined = { current: OLD, rolledBack: { from: NEW, backup: NEW } };
    const problems: (string | undefined)[] = [];
    const stop = new AbortController();
    const run = () => finishRollback({ version: OLD, app, data, launch: { get: () => launch, save: (next) => { launch = next; } }, log() {}, signal: stop.signal, retryMs, onProblem: (text) => { problems.push(text); } });
    return { app, data, problems, stop, run, launch: () => launch, formats: join(data, 'update-backups', NEW, 'formats.json') };
  };
  const good = setup();
  writeGaveUp(good.app, NEW, '伺服器太久沒有回答');
  await good.run();
  assert.deepEqual([note(join(good.data, 'userdata.sqlite')), good.launch(), fs.readdirSync(join(good.app, 'versions')), good.problems], ['換版前', { current: OLD, failed: NEW, failedWhy: '伺服器太久沒有回答' }, [OLD], [undefined]]);
  await good.run();
  assert.equal(good.problems.length, 1, '沒有要還原的就不做');

  const bad = setup();
  fs.renameSync(bad.formats, `${bad.formats}.x`);
  const running = bad.run();
  assert.ok(await until(() => bad.problems.length >= 2));
  assert.match(bad.problems[0]!, /還原不了.*ENOENT/);
  assert.deepEqual(fs.readdirSync(join(bad.app, 'versions')), [OLD], '先讓出空間，不等還原好');
  assert.deepEqual([bad.launch()?.rolledBack?.from, note(join(bad.data, 'userdata.sqlite'))], [NEW, '升級過']);
  fs.renameSync(`${bad.formats}.x`, bad.formats);
  await running;
  assert.match(bad.launch()!.failedWhy!, /管家自己壞掉/, '沒有留下原因的');
  assert.deepEqual([bad.problems.at(-1), note(join(bad.data, 'userdata.sqlite'))], [undefined, '換版前']);

  const wrong = setup();
  const db = new DatabaseSync(join(wrong.data, 'update-backups', NEW, 'userdata.sqlite'));
  db.exec("UPDATE meta SET value = '3'");
  db.close();
  const checking = wrong.run();
  assert.ok(await until(() => wrong.problems.length > 0));
  assert.match(wrong.problems[0]!, /格式還是不對/);
  wrong.stop.abort();
  await checking;

  const stopped = setup(600_000);
  fs.rmSync(stopped.formats);
  const waiting = stopped.run();
  assert.ok(await until(() => stopped.problems.length > 0));
  stopped.stop.abort();
  await waiting;
  assert.ok(stopped.launch()?.rolledBack);
});
