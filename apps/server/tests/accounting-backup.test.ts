// 兩台之間傳加密的帳務（src/admin/accounting-files.ts、src/accounting/transfer.ts；docs/tasks/accounting.md〈加密段〉的〈在兩台之間傳〉）：
// 主機這一邊用真的 istock-admin 程序、真的加密保管處跑；電腦這一邊經過管理通道的指令。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isSealed, openReadOnly } from '@istock/accounting';
import type { Bytes } from '@istock/accounting';
import { importedLines, statusLines, summaryLines } from '../src/accounting/collect-report.ts';
import { FILE_KEY } from '../src/accounting/file-key.ts';
import { SEALED_MAX } from '../src/accounting/files.ts';
import { accountingFiles, checkBackup, newest, pcFiles } from '../src/admin/accounting-files.ts';
import type { FileDeps, FileFlags } from '../src/admin/accounting-files.ts';
import { createAdminChannel } from '../src/admin/channel.ts';
import { keyOfCode, openUserVault, recoveryCode } from '../src/admin/backup-key.ts';
import { createContainerDeployment, currentPlatform } from '../src/platform/index.ts';
import { lockDir } from '../src/storage/lock.ts';
import { createMemoryVault } from '../src/vault/vault.ts';
import type { Vault } from '../src/vault/vault.ts';
import { at, collectKit, plainKit } from './support/collect-kit.ts';

type T = Parameters<typeof collectKit>[0];
type Kit = Awaited<ReturnType<typeof collectKit>>;
const CLI = fileURLToPath(new URL('../src/admin-cli.ts', import.meta.url));
const onLinux = { skip: currentPlatform().name === 'linux' ? false : '主機的部署只在 Linux' };
const onWindows = { skip: currentPlatform().name === 'windows' ? false : 'DPAPI 只在 Windows' };
/** 電腦的備份鑰匙。 */
const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 37 + 11) % 256));
const DAYS = "SELECT DISTINCT trading_day FROM fetch WHERE query = 'balance' AND status = 'ok' ORDER BY 1";
const ANCHOR = 'sinopac-accounting.database';

function folder(t: T): string {
  const dir = mkdtempSync(join(tmpdir(), 'istock-backup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return dir;
}
/** 只有證券帳戶，收集這幾天。 */
async function collected(s: Kit, ...days: string[]): Promise<Kit> {
  s.fake.accounts = s.fake.accounts.filter((a) => a.account_type === 'S');
  await s.on();
  for (const day of days) { s.clock.now = at(`${day}T20:00`); await s.tick(); }
  return s;
}
/** 一台主機：Linux 的部署、加密的保管處在硬碟上，別的程序也讀得到。 */
async function host(t: T, ...days: string[]) {
  const keys = join(folder(t), 'keys');
  mkdirSync(keys, { mode: 0o700 });
  const s = await collectKit(t);
  const { platform } = createContainerDeployment({ dataDir: s.dataDir, keyDir: keys, socketDir: s.dataDir, serveStatusDir: s.dataDir });
  // 下面會等別的程序跑完，這時假的券商也停著：時限放長，不然忙的時候會當成查詢逾時。
  await s.restart({ platform, session: { ...s.options.session, requestTimeoutMs: 60_000 } });
  if (days.length) await collected(s, ...days);
  const open = async (): Promise<Vault> => { const v = platform.createVault(platform.vaultFile(s.dataDir), { info() {}, warn() {} }); await v.load(); return v; };
  const vault = await open();
  for (const name of s.vault.names()) await vault.set(name, s.vault.get(name)!);
  /** istock-admin，像管家那樣開：鑰匙從標準輸入。 */
  const cli = (args: string[], input: string = KEY.toString('base64')) => {
    const r = spawnSync(process.execPath, [CLI, ...args, '--json', '--key-stdin', '--data-dir', s.dataDir, '--vault-key-dir', keys], { input: `${input}\n`, encoding: 'utf8', timeout: 60_000 });
    for (const form of [KEY.toString('base64'), KEY.toString('hex'), s.dataDir]) assert.ok(!(r.stdout + r.stderr).includes(form), '不印鑰匙與路徑');
    return { status: r.status, err: r.stderr, ...(r.stdout ? JSON.parse(r.stdout) : {}) as { ok: boolean; code?: string; result: Record<string, any> } };
  };
  return { s, cli, openVault: open };
}
/** 電腦：經過管理通道的指令。 */
const pc = (s: Kit) => pcFiles({ call: (name, args) => s.call(name, args) });
const yes = async () => true;
const query = (file: string, key: Bytes | undefined, sql: string) => { const db = openReadOnly(file, undefined, key); try { return db.prepare(sql).all().map((r) => Object.values(r).join(' ')); } finally { db.close(); } };

test('AC-E-8、AC-E-8b 主機的備份：伺服器開著、停著、正在收集時都做得出來；只有備份檔與鑰匙就打得開、匯出得了', onLinux, async (t) => {
  const { s, cli } = await host(t, '2026-12-28');
  const to = folder(t);
  assert.match(statusLines(await s.status()).join('\n'), /還沒備份到電腦/);
  const lock = lockDir(s.dataDir);
  let got = cli(['accounting-backup', join(to, 'on')]);
  lock.release();
  assert.deepEqual([got.ok, got.result.bytes], [true, readFileSync(join(to, 'on')).length], got.err);
  assert.match(statusLines(await s.status()).join('\n'), /還沒備份到電腦/, '電腦核對過才算');
  assert.ok(cli(['accounting-backup-done']).ok);
  assert.match(statusLines(await s.status()).join('\n'), /上次備份到另一台：2\d{3}-/);
  assert.ok(cli(['accounting-backup', join(to, 'off')]).ok);
  let during: ReturnType<typeof cli> | undefined;
  s.fake.override = () => { during ??= cli(['accounting-backup', join(to, 'during')]); return undefined; };
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  assert.equal(during?.ok, true);
  assert.deepEqual([query(join(to, 'during'), KEY, DAYS), s.query(DAYS)], [['2026-12-28'], ['2026-12-28', '2026-12-29']], '正在收集時拿到的是最後存好的那一份');
  got = cli(['accounting-backup', join(to, 'on')]);
  assert.deepEqual([got.ok, got.code], [false, 'exists']);

  // 主機沒了，只剩檔與鑰匙。
  utimesSync(join(to, 'during'), 1, 1);
  utimesSync(join(to, 'off'), 2, 2);
  writeFileSync(join(to, 'other.txt'), 'x');
  copyFileSync(join(to, 'on'), join(to, 'half.part'));
  assert.equal(newest(to), join(to, 'on'));
  const alone = (args: string[], input = KEY.toString('base64')) => {
    const r = spawnSync(process.execPath, [CLI, ...args, '--json', '--key-stdin', '--data-dir', folder(t)], { input, encoding: 'utf8' });
    return JSON.parse(r.stdout) as { ok: boolean; code: string; result: any };
  };
  const checked = alone(['accounting-check', to]);
  assert.deepEqual(checked.result, JSON.parse(JSON.stringify(checkBackup(join(to, 'on'), KEY))));
  assert.match(summaryLines(checked.result).join('\n'), /^查詢 \d+ 次、原始紀錄 \d+ 筆.*\n {2}sinopac-S1 餘額：1 天（2026-12-28 到 2026-12-28）/);
  const out = folder(t);
  const done = alone(['accounting-export', out, '--from', to, '--csv']);
  assert.ok(done.ok && done.result.files > 1);
  const copy = new DatabaseSync(join(out, done.result.folder, 'accounting.sqlite'), { readOnly: true });
  try { assert.deepEqual(copy.prepare(DAYS).all().map((r) => r.trading_day), ['2026-12-28']); } finally { copy.close(); }
  assert.ok(readdirSync(join(out, done.result.folder)).includes('v_realized.csv'));

  assert.equal(alone(['accounting-check', join(to, 'on')], Buffer.alloc(32, 1).toString('base64')).code, 'wrongKey');
  assert.equal(alone(['accounting-check', join(to, 'on')], 'abc').code, 'key');
  assert.equal(alone(['accounting-check', folder(t)]).code, 'no-data');
  const bad = readFileSync(join(to, 'on'));
  bad[100]! ^= 1;
  writeFileSync(join(to, 'bad'), bad);
  assert.equal(alone(['accounting-export', out, '--from', join(to, 'bad')]).code, 'damaged');
  assert.deepEqual(readdirSync(out), [done.result.folder], '沒做成的不留東西');
  assert.equal(cli(['accounting-export', out, '--from', to]).code, 'host');
  const inServer = await run('accounting-export', [s.dataDir], { from: to, 'key-stdin': true }, { dataDir: s.dataDir, hidden: async () => KEY.toString('base64') });
  assert.deepEqual([inServer.code, /伺服器自己的資料夾/.test(inServer.text)], [1, true]);
  copyFileSync(join(to, 'on'), join(to, 'big'));
  truncateSync(join(to, 'big'), SEALED_MAX + 1);
  assert.equal(alone(['accounting-check', join(to, 'big')]).code, 'tooBig');
  assert.equal(cli(['accounting-import', join(to, 'big')]).code, 'tooBig');
  await assert.rejects(pcFiles({ call: async () => assert.fail('不用傳') }).import(join(to, 'big'), KEY, yes), (e: { code?: string }) => e.code === 'tooBig');
  mkdirSync(join(out, 'OneDrive'));
  mkdirSync(join(out, 'repo', '.git'), { recursive: true });
  for (const name of ['OneDrive', 'repo', 'none']) {
    assert.equal(alone(['accounting-export', join(out, name), '--from', to]).code, 'bad-folder', name);
  }
  assert.deepEqual([readdirSync(join(out, 'OneDrive')), readdirSync(join(out, 'repo'))], [[], ['.git']]);
});

test('AC-E-7 第一次搬進主機：電腦做一份、主機放進來；兩份完全一樣，主機的硬碟上沒有明文，確認過帳戶才收集', onLinux, async (t) => {
  const old = await collected(await plainKit(t), '2026-12-28', '2026-12-29');
  const file = join(folder(t), 'move');
  await pc(old).backup(file, KEY);
  const before = checkBackup(file, KEY);

  const { s, cli, openVault } = await host(t);
  const lock = lockDir(s.dataDir);
  let got = cli(['accounting-import', file]);
  assert.deepEqual([got.status, got.code], [1, 'running'], '伺服器開著不准');
  lock.release();
  assert.equal(cli(['accounting-import', file], Buffer.alloc(32, 1).toString('base64')).code, 'wrongKey');
  assert.equal(existsSync(join(s.dataDir, 'server.lock')), false, '鎖有放掉');
  got = cli(['accounting-import', file]);
  assert.ok(got.ok, JSON.stringify(got));
  assert.deepEqual([got.result.checked.missing, got.result.checked.same, got.result.checked.summary], [0, true, JSON.parse(JSON.stringify(before))]);
  assert.ok(isSealed(s.dbFile));
  // 剛搬完主機的檔就壞了：前一晚的那一份也是搬進來的，不是空的。
  assert.equal(query(`${s.dbFile}.last-good`, Buffer.from((await openVault()).get(FILE_KEY)!, 'base64'), 'SELECT id FROM fetch').length, before.fetches);
  for (const word of ['SQLite format', 'CREATE TABLE', '8801']) assert.ok(!s.files(join(s.dataDir, 'accounting')).includes(word), word);
  got = cli(['accounting-import', file]);
  assert.deepEqual([got.result.fetches, got.result.checked.same], [0, true]);

  const vault = await openVault();
  assert.notEqual(vault.get(FILE_KEY), KEY.toString('base64'));
  await s.restart({ vault: () => vault });
  s.fake.accounts = s.fake.accounts.filter((a) => a.account_type === 'S');
  await s.on();
  s.clock.now = at('2026-12-30T20:00');
  await s.tick();
  assert.match(statusLines(await s.status()).join('\n'), /sinopac-S1 還沒確認是哪個帳戶/);
  assert.equal(s.asked().length, 0);
});

test('AC-E-7 兩邊各有幾天：接手的那幾天帶回主機、合併；不知道是不是同一個帳戶就先問，什麼都不動', onLinux, async (t) => {
  const { s, cli } = await host(t, '2026-12-28');
  const files = folder(t);
  assert.ok(cli(['accounting-backup', join(files, 'before')]).ok);
  // 電腦接手：全新的，新建的帳務檔也加密。
  const backup = await collectKit(t);
  const got = await pc(backup).import(join(files, 'before'), KEY, yes);
  assert.ok(!('ask' in got) && got.checked!.same && got.confirm.length === 1);
  assert.ok(isSealed(backup.dbFile));
  assert.equal(existsSync(join(backup.dataDir, 'accounting-transfer')), false);
  await backup.vault.set('sinopac-accounting.account-s1', s.vault.get('sinopac-accounting.account-s1')!);
  await backup.rememberDatabase();
  await backup.restart();
  await collected(backup, '2026-12-29');
  await pc(backup).backup(join(files, 'after'), KEY);
  await collected(s, '2026-12-30');
  let back = cli(['accounting-import', join(files, 'after')]);
  assert.ok(back.ok, JSON.stringify(back));
  assert.deepEqual([back.result.checked.missing, back.result.checked.same, s.query(DAYS)], [0, false, ['2026-12-28', '2026-12-29', '2026-12-30']]);

  // 自己開始收集的另一台：同一個代稱不知道是不是同一個帳戶。
  const other = await collected(await collectKit(t), '2026-12-29');
  await pc(other).backup(join(files, 'other'), KEY);
  const bytes = readFileSync(s.dbFile);
  const apart = await host(t, '2026-12-28');
  const mine = readFileSync(apart.s.dbFile);
  back = apart.cli(['accounting-import', join(files, 'other')]);
  assert.deepEqual([back.status, back.ok, back.result.ask.map((a: { account: string }) => a.account)], [0, true, ['sinopac-S1']]);
  assert.ok(readFileSync(apart.s.dbFile).equals(mine));
  assert.ok(apart.cli(['accounting-import', join(files, 'other'), '--same', 'sinopac-S1']).result.fetches > 0);
  assert.deepEqual(apart.s.query(DAYS), ['2026-12-28', '2026-12-29']);
  assert.ok(readFileSync(s.dbFile).equals(bytes));
});

test('主機上還沒有帳務、或帳務檔沒有加密：不備份，也不產生鑰匙', onLinux, async (t) => {
  const { s, cli, openVault } = await host(t);
  const to = join(folder(t), 'x');
  assert.equal(cli(['accounting-backup', to]).code, 'no-data');
  mkdirSync(join(s.dataDir, 'accounting'));
  new DatabaseSync(s.dbFile).close();
  writeFileSync(s.dbFile, 'SQLite format 3\0');
  assert.equal(cli(['accounting-backup', to]).code, 'database');
  assert.deepEqual([(await openVault()).get(FILE_KEY), existsSync(to)], [undefined, false]);
});

test('主機自己的檔或鑰匙不行：說是主機的，不說成電腦的鑰匙不對；不留半份、不算備份過', onLinux, async (t) => {
  const { s, cli, openVault } = await host(t, '2026-12-28');
  const dir = folder(t);
  // 上一次做到一半被關掉的。
  writeFileSync(join(dir, 'x.part'), 'iStock-acct-seal');
  const vault = await openVault();
  const own = vault.get(FILE_KEY)!;
  const why = async (key: string) => { await vault.set(FILE_KEY, key); const got = cli(['accounting-backup', join(dir, 'x')]); return [got.code, (got as { error?: string }).error]; };
  const texts = [await why(Buffer.alloc(32, 7).toString('base64')), await why('-'), await why('abc')];
  for (const [i, text] of [/保管處裡的不是這個帳務檔的鑰匙/, /保管處裡卻沒有它的鑰匙/, /鑰匙看不懂/].entries()) { assert.equal(texts[i]![0], 'database'); assert.match(texts[i]![1]!, text); }
  const good = readFileSync(s.dbFile);
  writeFileSync(s.dbFile, Buffer.concat([good, Buffer.from('x')]));
  const broken = await why(own);
  assert.equal(broken[0], 'database');
  assert.match(broken[1]!, /主機上的帳務檔壞了/);
  assert.deepEqual(readdirSync(dir), []);
  // 檔不見了、有前一晚的：不說成還沒有帳務；匯入時改用前一晚的，要說出來。
  rmSync(s.dbFile);
  const gone = await why(own);
  assert.equal(gone[0], 'database');
  writeFileSync(s.dbFile, good);
  assert.ok(cli(['accounting-backup', join(dir, 'x')]).ok);
  writeFileSync(s.dbFile, Buffer.concat([good, Buffer.from('x')]));
  const merged = cli(['accounting-import', join(dir, 'x'), '--same', 'sinopac-S1']);
  assert.deepEqual([merged.ok, merged.result.restored], [true, 'damaged']);
  assert.match(importedLines(merged.result as Parameters<typeof importedLines>[0]).join('\n'), /帳務檔壞了（壞的那一份還留著），先改用前一晚的才匯入/);
  assert.equal(cli(['accounting-import', join(dir, 'x')]).result.restored, undefined);
  mkdirSync(join(s.dataDir, 'accounting', 'backed-up'));
  assert.equal(cli(['accounting-backup-done']).ok, false, '沒記下來不說好了');
  assert.deepEqual(readdirSync(dir), ['x']);
  const empty = await host(t);
  assert.equal(empty.cli(['accounting-backup-done']).code, 'no-data');
});

test('經過管理通道傳：要照順序、斷了從頭來、太大的不收、錯的鑰匙不動資料；傳完、刪掉帳務、重開之後都不留', async (t) => {
  const s = await collected(await plainKit(t), '2026-12-28');
  const passing = join(s.dataDir, 'accounting-transfer');
  assert.doesNotMatch(statusLines(await s.status()).join('\n'), /備份/, '只有主機要提醒');
  const key = KEY.toString('base64');
  const file = join(folder(t), 'b');
  await pc(s).backup(file, KEY);
  assert.equal(existsSync(passing), false);
  assert.match(statusLines(await s.status()).join('\n'), /上次備份到另一台：2026-12-28 20:00/);

  // 收到壞的：不算備份好了，也不留。
  const cut = pcFiles({ call: async (name, args) => { const r = await s.call<{ data?: string }>(name, args); return name === 'accounting-out-part' && args!.at === 0 ? { data: Buffer.from(r.data!, 'base64').fill(0, 200, 300).toString('base64') } : r; } });
  const broken = join(folder(t), 'c');
  await assert.rejects(cut.backup(broken, KEY), (e: { code?: string }) => e.code === 'damaged');
  assert.deepEqual(readdirSync(join(broken, '..')), []);
  // 視窗被關掉的那一次留下的半份：不擋下一次，也不會被當成最新的備份。
  writeFileSync(`${broken}.part`, readFileSync(file).subarray(0, 100));
  await assert.rejects(async () => newest(join(broken, '..')), (e: { code?: string }) => e.code === 'no-data');
  await pc(s).backup(broken, KEY);
  assert.deepEqual(readdirSync(join(broken, '..')), ['c']);

  await s.call('accounting-out', { key });
  assert.ok(isSealed(join(passing, 'out')));
  for (const at of [-1, 1e9, '0', undefined]) assert.throws(() => s.commands()['accounting-out-part']!({ at }), /從頭再來/);
  await s.restart();
  assert.equal(existsSync(passing), false, '重開就清掉');
  assert.throws(() => s.commands()['accounting-out-part']!({ at: 0 }), /從頭再來/);

  const data = readFileSync(file);
  const before = s.query('SELECT id FROM fetch');
  const part = (at: number, bytes: Bytes) => s.commands()['accounting-in-part']!({ at, data: Buffer.from(bytes).toString('base64') });
  assert.throws(() => part(5, data.subarray(5, 9)), /從頭再來/);
  await assert.rejects(s.call('accounting-import', { uploaded: true, key }), /從頭再來/);
  part(0, data.subarray(0, 1000));
  assert.throws(() => part(999, data.subarray(999, 2000)), /從頭再來/);
  await assert.rejects(s.call('accounting-import', { uploaded: true, key }), /壞了或沒有傳完，沒有匯入/);
  part(0, data);
  await assert.rejects(s.call('accounting-import', { uploaded: true, key: Buffer.alloc(32).toString('base64') }), /不是用這把備份鑰匙/);
  await assert.rejects(s.call('accounting-import', { uploaded: true }), /鑰匙不對/);
  for (const wrong of [`${key} `, Buffer.alloc(31).toString('base64')]) await assert.rejects(s.call('accounting-out', { key: wrong }), /鑰匙不對/);
  part(0, data);
  truncateSync(join(passing, 'in'), SEALED_MAX);
  assert.throws(() => part(SEALED_MAX, data.subarray(0, 1)), /超過 200 MB/);
  assert.equal(existsSync(passing), false);
  assert.deepEqual(s.query('SELECT id FROM fetch'), before);
  assert.ok(s.vault.get(ANCHOR) !== '-', '沒動到的不用重新確認');
  part(0, data);
  await s.call('accounting-delete', { sure: true });
  assert.equal(existsSync(passing), false);
  assert.ok(!s.logs.join('\n').includes(key));
  await assert.rejects(s.call('accounting-out', { key }), /還沒有帳務資料/);
});

test('電腦收別台的：不是同一個帳戶就不動；傳檔的一段一段不記進 log，頭尾記得到', async (t) => {
  const s = await collected(await collectKit(t), '2026-12-28');
  const other = await collected(await collectKit(t), '2026-12-29');
  const file = join(folder(t), 'b');
  await pc(other).backup(file, KEY);
  const before = readFileSync(s.dbFile);
  const got = await pc(s).import(file, KEY, async () => false);
  assert.ok('ask' in got && readFileSync(s.dbFile).equals(before));
  assert.ok(!('ask' in await pc(s).import(file, KEY, yes)));
  assert.deepEqual(s.query(DAYS), ['2026-12-28', '2026-12-29']);
  // 這台自己的帳務檔打不開：說的是這台的，不是送來的檔。
  const own = s.vault.get(FILE_KEY)!;
  await s.vault.set(FILE_KEY, Buffer.alloc(32, 7).toString('base64'));
  await assert.rejects(pc(s).import(file, KEY, yes), /匯入沒有做：保管處裡的不是這個帳務檔的鑰匙/);
  await s.vault.set(FILE_KEY, own);

  const events: string[] = [];
  const log = { info: (event: string, fields?: { cmd?: string }) => { events.push(`${event} ${fields?.cmd}`); }, warn() {}, error() {}, flush: async () => {}, close: async () => {} };
  const channel = createAdminChannel({ dataDir: s.dataDir, platform: currentPlatform(), commands: s.commands(), log });
  await channel.listen();
  t.after(() => channel.close());
  const cli = (args: string[]) => new Promise<{ ok: boolean; error?: string; code?: string }>((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args, '--json', '--key-stdin', '--data-dir', s.dataDir], { stdio: ['pipe', 'pipe', 'inherit'] });
    let text = '';
    child.stdout.on('data', (d: Buffer) => { text += d.toString(); });
    child.on('close', () => resolve(JSON.parse(text)));
    child.stdin.end(`${KEY.toString('base64')}\n`);
  });
  const to = folder(t);
  assert.ok((await cli(['accounting-backup', to])).ok);
  assert.match(readdirSync(to)[0]!, /^istock-accounting-\d{8}-\d{6}\.sealed$/);
  assert.deepEqual(events, ['admin.command accounting-out', 'admin.command accounting-out-done']);
  assert.ok((await cli(['accounting-import', join(to, readdirSync(to)[0]!)])).ok);
  await s.call('accounting-delete', { sure: true });
  assert.deepEqual(await cli(['accounting-backup', join(to, 'x')]), { ok: false, code: 'server', error: '還沒有帳務資料可以備份' }, '伺服器說的原因照轉');
  await channel.close();
  assert.equal((await cli(['accounting-backup', join(to, 'x')])).code, 'not-running');
});

/** 在這個程序裡跑一個指令；鑰匙放假的保管處。 */
async function run(command: string, rest: string[], flags: FileFlags, over: Partial<FileDeps> = {}) {
  const said: string[] = [];
  const [log, error] = [console.log, console.error];
  console.log = console.error = (text: string) => { said.push(text); };
  try {
    const refuse = async () => { throw new Error('不該用到'); };
    const code = await accountingFiles(command, rest, flags, { dataDir: tmpdir(), host: undefined, platform: currentPlatform(), userVault: refuse, hidden: refuse, question: refuse, connect: refuse, sameQuestion: yes, ...over });
    return { code, text: said.join('\n') };
  } finally { [console.log, console.error] = [log, error]; }
}

test('電腦收別台的、控制面板叫的：只說了一部分是同一個帳戶，還是要問，什麼都不動', async (t) => {
  const file = join(folder(t), 'b');
  writeFileSync(file, 'iStock-acct-seal...');
  const ask = [{ account: 'sinopac-S1', type: 'S', same: 1, differ: 1 }, { account: 'sinopac-F1', type: 'F', same: 0, differ: 1 }];
  const sent: unknown[] = [];
  const connect = (async () => ({ call: async (_name: string, args: { sure?: string[] }) => { sent.push(args.sure); return args.sure?.length ? { fetches: 1, rows: 1, confirm: [] } : { ask }; }, close: () => undefined })) as unknown as FileDeps['connect'];
  const vault = createMemoryVault();
  const userVault = async () => vault;
  await run('accounting-backup-key', [], {}, { userVault });
  const answer = async (same: string) => JSON.parse((await run('accounting-import', [file], { json: true, same }, { userVault, connect })).text);
  assert.deepEqual(await answer('sinopac-S1'), { ok: true, result: { ask } });
  const before = sent.length;
  assert.equal((await answer('sinopac-S1,sinopac-F1')).result.fetches, 1);
  assert.deepEqual([sent.slice(0, before).some((one) => (one as string[] | undefined)?.length), sent.at(-1)], [false, ['sinopac-S1', 'sinopac-F1']]);
});

test('備份的鑰匙：產生一次、復原碼放得回去；抄錯看得出來；換掉另一把要先問；沒有鑰匙不備份', async () => {
  const vault = createMemoryVault();
  const userVault = async () => vault;
  const none = await run('accounting-backup', [join(tmpdir(), 'istock-none')], {}, { userVault });
  assert.deepEqual([none.code, vault.names()], [1, []]);
  assert.match(none.text, /以前做過備份.*--restore/);
  const made = await run('accounting-backup-key', [], {}, { userVault });
  const code = /^ {2}([0-9A-Z-]{63})$/m.exec(made.text)![1]!;
  assert.match(made.text, /不要貼給任何人/);
  const again = await run('accounting-backup-key', [], { json: true }, { userVault });
  assert.deepEqual(JSON.parse(again.text), { ok: true, result: { code, fresh: false } });
  const [name] = vault.names();
  const saved = vault.get(name!)!;
  assert.equal(Buffer.from(keyOfCode(code)!).toString('base64'), saved);

  const fresh = createMemoryVault();
  const restore = (text: string, question?: FileDeps['question']) => run('accounting-backup-key', [], { restore: true }, { userVault: async () => fresh, hidden: async () => text, ...(question ? { question } : {}) });
  assert.equal((await restore(code.replace(/.$/, (c) => (c === '0' ? '1' : '0')))).code, 1);
  assert.equal((await restore(code.slice(0, -1))).code, 1);
  assert.deepEqual(fresh.names(), []);
  assert.equal((await restore(` ${code.toLowerCase().replaceAll('-', ' ').replaceAll('0', 'o').replaceAll('1', 'l')} `)).code, 0);
  assert.equal(fresh.get(name!), saved);
  assert.equal((await restore(code)).code, 0, '同一把不用問');
  const other = recoveryCode(KEY);
  assert.equal((await restore(other, async () => 'yes')).code, 1);
  assert.equal(fresh.get(name!), saved);
  assert.equal((await restore(other, async () => 'replace')).code, 0);
  assert.equal(fresh.get(name!), KEY.toString('base64'));
  assert.equal(keyOfCode('U'.repeat(56)), undefined);
  await fresh.set(name!, 'abc');
  assert.match((await run('accounting-check', [tmpdir()], {}, { userVault: async () => fresh })).text, /用復原碼放回去/);
  assert.equal((await restore(code)).code, 0, '看不懂的直接換掉');
  assert.equal(fresh.get(name!), saved);
});

test('存備份鑰匙的檔解不開（重裝後複製回來的）：平常說用復原碼，放回去時舊檔改名留著；復原碼抄錯就不動', async (t) => {
  const file = join(folder(t), 'backup.json');
  const good = createMemoryVault();
  const create = (): Vault => {
    const own = createMemoryVault();
    return {
      ...own,
      async load() { if (!existsSync(file)) return; if (readFileSync(file, 'utf8') !== 'new') throw new Error('解不開'); for (const name of good.names()) await own.set(name, good.get(name)!); },
      async set(name, value) { await own.set(name, value); await good.set(name, value); writeFileSync(file, 'new'); },
    };
  };
  const userVault = (restoring = false) => openUserVault(file, create, restoring);
  for (const [old, names] of [['old', ['backup.json', 'backup.json.unreadable']], ['old2', ['backup.json', 'backup.json.unreadable', 'backup.json.unreadable.2']]] as const) {
    writeFileSync(file, old);
    for (const command of ['accounting-backup-key', 'accounting-check']) assert.match((await run(command, command === 'accounting-check' ? [tmpdir()] : [], {}, { userVault })).text, /--restore/);
    assert.equal((await run('accounting-backup-key', [], { restore: true }, { userVault, hidden: async () => 'x' })).code, 1);
    const failing = (restoring = false) => openUserVault(file, () => ({ ...create(), async set() { writeFileSync(file, ''); throw new Error('存不進去'); } }), restoring);
    assert.equal((await run('accounting-backup-key', [], { restore: true }, { userVault: failing, hidden: async () => recoveryCode(KEY) })).code, 1);
    assert.equal(readFileSync(file, 'utf8'), old, '沒存成就換回來');
    assert.equal((await run('accounting-backup-key', [], { restore: true }, { userVault, hidden: async () => recoveryCode(KEY) })).code, 0);
    assert.deepEqual(readdirSync(join(file, '..')).sort(), names);
    assert.equal(good.get(good.names()[0]!), KEY.toString('base64'));
    assert.equal(readFileSync(join(file, '..', names.at(-1)!), 'utf8'), old);
  }
});

test('指令歸不歸這裡管：沒加密的檔照舊經過伺服器匯入；用法不對是 2；主機上一定要從標準輸入給鑰匙', async (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, 'plain'), 'SQLite format 3\0');
  assert.equal((await run('accounting-import', [join(dir, 'plain')], {})).code, undefined);
  assert.equal((await run('accounting-export', [dir], { csv: true })).code, undefined);
  assert.equal((await run('accounting-status', [], {})).code, undefined);
  for (const [command, rest] of [['accounting-backup', []], ['accounting-check', ['a', 'b']], ['accounting-backup-key', ['x']]] as const) assert.equal((await run(command, [...rest], {})).code, 2, command);
  assert.equal((await run('accounting-backup', ['x'], {}, { host: currentPlatform() })).code, 2);
  assert.equal((await run('accounting-backup-done', [], {})).code, 2, '電腦上不用');
  assert.match((await run('accounting-backup-key', [], {}, { host: currentPlatform() })).text, /不放主機/);
  for (const args of [['status', '--key-stdin'], ['accounting-status', '--same', 'x'], ['accounting-status', '--from', 'x'], ['accounting-check', 'x', '--restore']]) {
    assert.equal(spawnSync(process.execPath, [CLI, ...args, '--data-dir', dir]).status, 2, args.join(' '));
  }
});

test('AC-E-9b 真的 Windows 帳號保管處：產生鑰匙、經過管理通道備份、核對；檔裡看不到鑰匙', onWindows, async (t) => {
  const s = await collected(await plainKit(t), '2026-12-28');
  const channel = createAdminChannel({ dataDir: s.dataDir, platform: currentPlatform(), commands: s.commands() });
  await channel.listen();
  t.after(() => channel.close());
  const [home, to] = [folder(t), folder(t)];
  const cli = (args: string[], input = '') => new Promise<{ code: number | null; text: string }>((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args, '--data-dir', s.dataDir], { env: { ...process.env, APPDATA: home }, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end(input);
    let text = '';
    for (const out of [child.stdout, child.stderr]) out.on('data', (d: Buffer) => { text += d.toString(); });
    child.on('close', (code) => resolve({ code, text }));
  });
  assert.match((await cli(['accounting-backup', to])).text, /先跑 accounting-backup-key/);
  const made = await cli(['accounting-backup-key']);
  const code = /^ {2}([0-9A-Z-]{63})\r?$/m.exec(made.text)?.[1];
  assert.ok(code, made.text);
  const stored = readFileSync(join(home, 'iStock', 'accounting-backup.json'), 'utf8');
  assert.ok(!stored.includes(Buffer.from(keyOfCode(code)!).toString('base64')));
  assert.match((await cli(['accounting-backup', to])).text, /^備份好了/);
  const [name] = readdirSync(to);
  assert.match(name!, /^istock-accounting-\d{8}-\d{6}\.sealed$/);
  assert.match((await cli(['accounting-check', to])).text, /^打得開，內容完整/);
  // 重裝系統後把舊的複製回來：DPAPI 解不開。
  writeFileSync(join(home, 'iStock', 'accounting-backup.json'), stored.replace(/[A-Za-z0-9+/=]{40,}/, (text) => Buffer.from(text, 'base64').fill(0, 40, 60).toString('base64')));
  assert.match((await cli(['accounting-check', to])).text, /用復原碼放回去/);
  assert.match((await cli(['accounting-backup-key', '--restore'], `${code}\n`)).text, /放回去了/);
  assert.match((await cli(['accounting-check', to])).text, /^打得開，內容完整/);
});
