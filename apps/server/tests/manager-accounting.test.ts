// 主機的管家處理帳務檔（src/platform/linux/manager/host-accounting.ts；docs/tasks/linux-host.md 3.4、3.5）：
// 子程序是真的 istock-admin、保管處與檔都在硬碟上。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { isSealed } from '@istock/accounting';
import { SEALED_MAX } from '../src/accounting/files.ts';
import { checkBackup } from '../src/admin/accounting-files.ts';
import { createHostAccounting, PASSING_FOLDER } from '../src/platform/linux/manager/host-accounting.ts';
import { tempDir } from './harness.ts';
import { linux, running, wired } from './manager-harness.ts';
import { until } from './server-harness.ts';
import { collected, daysIn, KEY, KEY_TEXT, noKey, pc } from './support/books-kit.ts';
import { collectKit } from './support/collect-kit.ts';

const OTHER_KEY = Buffer.alloc(32, 1).toString('base64');

async function host(t: TestContext) {
  const w = await wired(t);
  w.at.usable = true;
  const passing = join(w.data, PASSING_FOLDER);
  const left = () => (fs.existsSync(passing) ? fs.readdirSync(passing) : []);
  /** 照面板那樣拿一份備份，存成檔。 */
  const backup = async (key = KEY_TEXT) => {
    const got = await w.run('accounting-backup', { key });
    if (!got.ok) return got;
    const { fd, size } = got.ok as { fd: number; size: number };
    const file = join(tempDir(t), 'got');
    const bytes = Buffer.alloc(size);
    try { fs.readSync(fd, bytes, 0, size, 0); } finally { fs.closeSync(fd); }
    fs.writeFileSync(file, bytes);
    return { file };
  };
  const put = (file: string) => w.run('accounting-put', {}, fs.createReadStream(file) as unknown as Readable);
  const merge = (same: string[] = [], key = KEY_TEXT, allowed = () => true) => w.run('accounting-merge', { key, same }, undefined, allowed);
  const state = async () => (await w.run('status')).ok.accounting;
  return { ...w, passing, left, backup, put, merge, state };
}
/** 電腦收集過這幾天，做成一份加密的檔。 */
async function sealed(t: TestContext, ...days: string[]) {
  const s = await collected(await collectKit(t), ...days);
  const file = join(tempDir(t), 'sealed');
  await pc(s).backup(file, KEY);
  return { s, file };
}

test('沒有帳務的主機：狀態是空的，不備份；第一次整份搬進來一筆不少、有加密，再備份給電腦', linux, async (t) => {
  const h = await host(t);
  assert.equal(await h.state(), null);
  assert.equal((await h.backup() as { code: string }).code, 'no-data');
  fs.mkdirSync(join(h.data, 'accounting'), { mode: 0o700 });
  fs.writeFileSync(join(h.data, 'accounting', 'other.json'), '{}', { mode: 0o600 });
  assert.equal(await h.state(), null, '只有別的檔也不算有帳務');
  const { file } = await sealed(t, '2026-12-28', '2026-12-29');
  assert.deepEqual(await h.put(file), { ok: undefined });
  assert.deepEqual(h.left(), ['in']);
  assert.equal(fs.statSync(join(h.passing, 'in')).mode & 0o777, 0o600);
  const got = await h.merge();
  assert.deepEqual([got.ok?.checked.missing, got.ok?.checked.same, got.error], [0, true, undefined]);
  assert.deepEqual(h.left(), [], '用完就刪');
  assert.ok(isSealed(join(h.data, 'accounting', 'accounting.sqlite')));
  assert.deepEqual(await h.state(), { backedUp: null }, '還沒備份到電腦');

  const back = await h.backup() as { file: string };
  assert.deepEqual([checkBackup(back.file, KEY).digest, daysIn(back.file)], [checkBackup(file, KEY).digest, ['2026-12-28', '2026-12-29']]);
  assert.deepEqual(h.left(), []);
  assert.equal((await h.state()).backedUp, null, '電腦核對過才算');
  assert.ok('ok' in await h.run('accounting-backup-done'));
  assert.ok(Math.abs((await h.state()).backedUp - Date.now()) < 60_000);
  noKey(h.log.join('\n'), '記錄');
});

test('不知道是不是同一個帳戶：什麼都不動、檔留著，說是同一個再合併；鑰匙不對、沒送檔、伺服器開著、還沒裝好都不做', linux, async (t) => {
  const h = await host(t);
  const own = join(h.data, 'accounting', 'accounting.sqlite');
  await h.put((await sealed(t, '2026-12-28')).file);
  assert.ok((await h.merge()).ok);
  const before = fs.readFileSync(own);
  const { file } = await sealed(t, '2026-12-29');
  await h.put(file);
  const asked = await h.merge();
  assert.deepEqual(asked.ok.ask.map((one: { account: string }) => one.account), ['sinopac-S1']);
  assert.ok(fs.readFileSync(own).equals(before));
  assert.deepEqual(h.left(), ['in']);
  const done = await h.merge(['sinopac-S1']);
  assert.deepEqual([done.ok.checked.missing, h.left()], [0, []]);
  assert.deepEqual(daysIn((await h.backup() as { file: string }).file), ['2026-12-28', '2026-12-29'], '兩邊的都在');

  assert.equal((await h.merge()).code, 'interrupted', '檔用掉了');
  await h.put(file);
  assert.equal((await h.merge([], OTHER_KEY)).code, 'wrongKey');
  await h.put(file);
  assert.equal((await h.merge([], KEY_TEXT, () => false)).code, 'revoked');
  assert.deepEqual(h.left(), []);
  h.at.usable = false;
  for (const got of [await h.backup(), await h.put(file), await h.run('accounting-backup-done')]) assert.equal((got as { code: string }).code, 'not-now');
  h.at.usable = true;
  await h.put(file);
  await h.power.start();
  assert.ok(await running(h));
  assert.equal((await h.merge()).code, 'server-on');
  assert.ok('file' in await h.backup(), '伺服器開著也備份得了');
  noKey(h.log.join('\n'), '記錄');
});

test('收檔：太大的邊收邊擋、斷掉的不留；沒人來要的過一陣子刪掉；上次斷電留下的開起來就清掉', linux, async (t) => {
  const h = await host(t);
  const piece = Buffer.alloc(1 << 20);
  let sent = 0;
  const endless = Readable.from((function* () { for (;;) { sent += piece.length; yield piece; } })());
  assert.equal((await h.run('accounting-put', {}, endless)).code, 'tooBig');
  assert.ok(sent <= SEALED_MAX + 64 * piece.length, '超過就停，不收完');
  assert.deepEqual(h.left(), []);
  const cut = Readable.from((async function* () { yield piece; throw new Error('斷了'); })());
  assert.ok((await h.run('accounting-put', {}, cut)).error);
  assert.deepEqual(h.left(), []);

  fs.mkdirSync(h.passing, { recursive: true });
  fs.writeFileSync(join(h.passing, 'out'), 'x');
  const make = (more: object) => createHostAccounting({ dataDir: h.data, keyDir: h.layout.keys, cli: join(h.app, 'none.ts'), power: h.power, usable: () => true, ...more });
  const soon = make({ keepMs: 30 });
  assert.deepEqual(h.left(), []);
  await soon.take(Readable.from(['x']));
  assert.ok(await until(() => h.left().length === 0));
  await assert.rejects(soon.done(), { code: 'interrupted' }, '子程序開不好');
  const slow = join(h.app, 'slow.ts');
  fs.writeFileSync(slow, 'setInterval(() => {}, 1000);');
  await assert.rejects(createHostAccounting({ dataDir: h.data, keyDir: h.layout.keys, cli: slow, power: h.power, usable: () => true, limitMs: 200 }).send(KEY_TEXT), { code: 'interrupted' });
});

test('面板不等了就停：子程序真的結束、伺服器馬上開得起來、下一件照樣做；兩件一起來也是一件一件做', linux, async (t) => {
  const h = await host(t);
  const [seen, wait] = [join(h.app, 'seen'), join(h.app, 'wait')];
  const cli = join(h.app, 'hang.ts');
  fs.writeFileSync(cli, `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const say = (text) => appendFileSync(${JSON.stringify(seen)}, text + ' ');
say(process.pid);
if (process.argv[2] === 'accounting-backup') writeFileSync(process.argv[3], 'x');
if (existsSync(${JSON.stringify(wait)})) setInterval(() => {}, 1000);
else setTimeout(() => { say('end'); console.log(JSON.stringify({ ok: true, result: { fetches: 1 } })); }, 100);`);
  const books = createHostAccounting({ dataDir: h.data, keyDir: h.layout.keys, cli, power: h.power, usable: () => true });
  const said = () => (fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8').trim().split(' ') : []);
  const alive = (pid: string) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
  for (const work of [async (gone: AbortSignal) => { await books.take(Readable.from(['x'])); return books.merge(KEY_TEXT, [], () => true, gone); }, (gone: AbortSignal) => books.send(KEY_TEXT, gone)]) {
    fs.writeFileSync(wait, '');
    fs.rmSync(seen, { force: true });
    const gone = new AbortController();
    const asked = work(gone.signal);
    asked.catch(() => undefined);
    assert.ok(await until(() => /^\d+ $/.test(fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8') : '')));
    gone.abort();
    await assert.rejects(asked, { code: 'interrupted' });
    assert.ok(!alive(said()[0]!), '等它真的結束才算完');
    assert.deepEqual(h.left(), []);
    await assert.rejects(work(gone.signal), { code: 'interrupted' }, '早就不等的不做');
    assert.equal(said().length, 1);
    fs.rmSync(wait);
  }
  fs.rmSync(seen);
  const [file] = await Promise.all([books.send(KEY_TEXT), books.done()]);
  fs.closeSync(file.fd);
  assert.deepEqual(said().map((word) => word === 'end'), [false, true, false, true]);
});

test('鑰匙只從標準輸入給：命令列、環境變數、錯誤訊息都沒有', linux, async (t) => {
  const h = await host(t);
  const seen = join(h.app, 'seen.json');
  const cli = join(h.app, 'spy.ts');
  fs.writeFileSync(cli, `import { readFileSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ argv: process.argv, env: process.env, input: readFileSync(0, 'utf8') }));
console.log(JSON.stringify({ ok: false, code: 'database', error: '不行' }));
process.exitCode = 1;`);
  const books = createHostAccounting({ dataDir: h.data, keyDir: h.layout.keys, cli, power: h.power, usable: () => true });
  for (const work of [() => books.send(KEY_TEXT), async () => { await books.take(Readable.from(['x'])); await books.merge(KEY_TEXT, ['sinopac-S1'], () => true); }]) {
    await assert.rejects(work(), { code: 'database', message: '不行' });
    const { argv, env, input } = JSON.parse(fs.readFileSync(seen, 'utf8'));
    noKey(JSON.stringify([argv, env]), '命令列與環境變數');
    assert.equal(input, `${KEY_TEXT}\n`);
  }
});
