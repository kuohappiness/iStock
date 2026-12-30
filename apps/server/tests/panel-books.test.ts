// 控制面板的帳務備份與兩邊合併（tools/panel-host/books.mjs、flows.mjs；docs/tasks/linux-host.md 3.4、3.5）：
// 兩邊的 istock-admin 都是真的程序，主機的保管處與檔在硬碟上。帳全部是假的券商給的。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { recoveryCode } from '../src/admin/backup-key.ts';
import { tempDir } from './harness.ts';
import { group, linux, running } from './manager-harness.ts';
import { collected, confirmed, daysIn, KEY, KEY_TEXT, noKey, pc } from './support/books-kit.ts';
import type { Books } from './support/books-kit.ts';
import { at, collectKit } from './support/collect-kit.ts';
import { DAY, hostOn, load, office } from './support/panel-office.ts';
import type { Office } from './support/panel-office.ts';

const { createBookFiles } = await load('panel-host/books.mjs');
const D28 = '2026-12-28';
const D29 = '2026-12-29';
const D30 = '2026-12-30';

/** 主機上現在有哪幾天：照面板那樣拿一份出來看。 */
async function onHost(t: TestContext, o: Office): Promise<string[]> {
  const got = await o.wiring.panel['accounting-backup']!.run({ key: KEY_TEXT }, undefined as never, () => true) as { fd: number };
  const file = join(tempDir(t), 'host');
  try { fs.writeFileSync(file, fs.readFileSync(got.fd)); } finally { fs.closeSync(got.fd); }
  return daysIn(file);
}
const onPc = (s: Books) => s.query("SELECT DISTINCT trading_day FROM fetch WHERE query = 'balance' AND status = 'ok' ORDER BY 1");
/** 放進主機（主機停著）。 */
async function putOnHost(t: TestContext, o: Office, from: Books) {
  const file = join(tempDir(t), 'put');
  await pc(from).backup(file, KEY);
  await o.wiring.panel['accounting-put']!.run({}, fs.createReadStream(file), () => true);
  return o.wiring.panel['accounting-merge']!.run({ key: KEY_TEXT, same: ['sinopac-S1'] }, undefined as never, () => true);
}
/** 電腦用過一陣子、收集過這幾天，主機是空的：第一次搬之前的樣子。 */
async function first(t: TestContext, ...days: string[]) {
  const books = await collected(await collectKit(t), ...days);
  const o = await office(t, { books });
  await group(o.laptop, '電腦');
  o.pc.state = 'running';
  await o.helper.tick();
  return { o, books };
}
const names = (o: Office) => o.sealed().map((name) => name.replace(/-\d{13}/, ''));
const asked = (o: Office) => o.net.asked.filter((name) => name.startsWith('accounting'));

test('沒有收集帳務的人：什麼都不提、不多叫主機做事，步驟也一樣', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機');
  await hostOn(o);
  assert.equal(o.state().books, null);
  assert.ok((await o.run('take-over')).ok);
  await o.helper.tick();
  const { result } = await o.run('hand-back');
  assert.deepEqual([Object.keys(result), o.state().books, asked(o), o.sealed()], [['generation'], null, [], []]);
  assert.ok(!o.events.some(({ state }) => state?.step === 'books'));
  o.clock.now += 2 * DAY;
  await o.helper.tick();
  assert.deepEqual([asked(o), o.vault.names()], [[], []], '備份那天也不碰，也不產生鑰匙');
});

test('第一次把帳務搬進主機：換回主機時一起搬，一模一樣；接著每天備份，電腦核對過、主機記下來才算', linux, async (t) => {
  const { o, books } = await first(t, D28, D29);
  assert.deepEqual([o.state().books.pc, o.state().books.host, o.state().books.code], [true, false, false]);
  const code = await o.keepCode();
  assert.equal(code, recoveryCode(KEY));
  const done = await o.run('hand-back');
  assert.ok(done.ok, done.error);
  assert.ok(done.result.books.done);
  assert.deepEqual([await onHost(t, o), onPc(books)], [[D28, D29], [D28, D29]], '電腦上的還在');
  const { books: after } = o.state();
  assert.deepEqual([after.host, after.todo, after.confirm, after.late], [true, null, { host: true, pc: false }, false]);
  // 合併是在電腦還開著的時候做的：不會多斷線。
  assert.ok(o.net.asked.indexOf('accounting-merge') < o.net.asked.indexOf('import'));
  // 做完馬上看一次兩邊，順便做第一份備份。
  assert.deepEqual(names(o).filter((name) => name.startsWith('host')).length, 1);
  assert.ok(asked(o).includes('accounting-backup-done'));
  assert.ok((await o.wiring.panel.status!.run({}, undefined as never, () => true) as any).accounting.backedUp > 0);

  // 鑰匙與復原碼：命令列、設定檔、送出去的事件、管家的記錄都沒有。
  const setting = fs.readFileSync(o.file, 'utf8');
  for (const [text, what] of [[JSON.stringify(o.commands), '命令列'], [setting, '設定檔'], [JSON.stringify(o.events), '事件'], [o.log.join('\n'), '管家的記錄'], [o.sealed().join(), '檔名']] as const) {
    noKey(text, what);
    assert.ok(!text.includes(code), `${what}裡沒有復原碼`);
  }
  assert.ok(o.commands.every((args) => !args.includes('--same') && args.includes('--data-dir')));
});

test('沒收好復原碼：不備份、帳務不跟著換，看盤照換；收好之後再按一次就合進去，主機自己開回來', linux, async (t) => {
  const { o } = await first(t, D28);
  const done = await o.run('hand-back');
  assert.ok(done.ok, done.error);
  assert.equal(done.result.books.done, false);
  assert.deepEqual([o.power.want, o.pc.state, o.state().books.todo.to, o.state().books.todo.code, o.sealed()], ['on', 'off', 'host', 'no-code', []]);
  assert.equal(o.state().books.todo.error, '還沒收好復原碼');
  assert.equal((await o.run('back-up-books')).code, 'no-code');
  assert.deepEqual(o.vault.names(), [], '沒有偷偷做一把鑰匙');
  await o.keepCode();
  o.pc.jobs.length = 0;
  const again = await o.run('books-merge', { to: 'host' });
  assert.deepEqual([again.ok, again.result?.done], [true, true], again.error);
  assert.deepEqual([o.power.want, o.pc.state, o.state().books.todo, await onHost(t, o)], ['on', 'off', null, [D28]], '電腦開一下拿完就關，主機開回來');
  assert.equal(o.state().interrupted, null);
});

test('接手再換回：兩邊各有對方沒有的日子，合併後都在；沒確認帳戶之前不收集', linux, async (t) => {
  const { o, books } = await first(t, D28);
  await o.keepCode();
  assert.ok((await o.run('hand-back')).ok);
  assert.equal((await o.run('books-confirmed', { side: 'host' })).ok, true);
  assert.equal(o.state().books.confirm.host, false);
  // 主機自己又收了一天：從另一台做一份一樣來源的放進去。
  const more = await collectKit(t);
  const file = join(tempDir(t), 'more');
  await pc(books).backup(file, KEY);
  await pc(more).import(file, KEY, async () => true);
  await confirmed(more);
  await collected(more, D29);
  await o.power.standby();
  await putOnHost(t, o, more);
  await hostOn(o);
  assert.deepEqual([await onHost(t, o), onPc(books)], [[D28, D29], [D28]]);

  const taken = await o.run('take-over');
  assert.ok(taken.ok, taken.error);
  assert.ok(taken.result.books.done);
  assert.deepEqual(onPc(books), [D28, D29]);
  assert.deepEqual(o.state().books.confirm, { host: false, pc: true });
  books.clock.now = at(`${D30}T20:00`);
  books.children.length = 0;
  await books.tick();
  assert.deepEqual([books.children.length, onPc(books)], [0, [D28, D29]], '沒確認就不登入');
  await confirmed(books);
  await books.tick();
  o.clock.now += 3_700_000;
  await o.helper.tick();
  assert.equal(o.state().books.confirm.pc, false, '確認過了就自己收掉');
  assert.deepEqual(onPc(books), [D28, D29, D30]);
  // 接手期間電腦自己也備份。
  o.clock.now += DAY;
  await o.helper.tick();
  const mine = o.sealed().filter((name) => name.startsWith('pc-')).at(-1)!;
  assert.deepEqual(daysIn(o.sealedFile(mine)), [D28, D29, D30]);

  const back = await o.run('hand-back');
  assert.ok(back.ok && back.result.books.done, back.error);
  assert.deepEqual(await onHost(t, o), [D28, D29, D30]);
  const rows = () => books.query('SELECT COUNT(*) FROM fetch');
  const before = rows();
  assert.ok((await o.run('take-over')).ok);
  assert.deepEqual([rows(), o.state().books.confirm.pc], [before, false], '沒有重複，也不用再確認');
});

test('連不到主機、用備份接手：帳務從最近一份備份合進來', linux, async (t) => {
  const { o, books } = await first(t, D28);
  await o.keepCode();
  assert.ok((await o.run('hand-back')).ok);
  // 電腦上的刪掉了，只剩備份。
  await books.call('accounting-delete', { sure: true });
  books.install();
  o.net.mode = 'down';
  await o.helper.tick();
  const taken = await o.run('take-over', { sure: true });
  assert.ok(taken.ok && taken.result.books.done, taken.error);
  assert.deepEqual(onPc(books), [D28]);
});

test('備份：哪一步沒做成都不刪舊的；做好的留 3 份；太大、壞掉、鑰匙不對的不算', linux, async (t) => {
  const { o } = await first(t, D28);
  await o.keepCode();
  assert.ok((await o.run('hand-back')).ok);
  const mine = () => o.sealed().filter((name) => name.startsWith('host-'));
  const next = async () => { o.clock.now += DAY + 1000; await o.helper.tick(); };
  await next(); await next();
  assert.equal(mine().length, 3);
  const three = mine();
  // 主機做不出來。
  o.net.before = (name) => { if (name === 'accounting-backup') o.net.mode = 'down'; };
  await next();
  assert.deepEqual(mine(), three);
  o.net.before = undefined; o.net.mode = 'up';
  // 電腦打不開。
  o.pc.command = (name) => (name === 'accounting-check' ? { code: 1, stdout: '{"ok":false,"code":"damaged","error":"這個檔壞了"}' } : undefined);
  assert.equal((await o.run('back-up-books')).code, 'damaged');
  assert.deepEqual(o.sealed().filter((name) => !name.startsWith('pc-')), three, '沒通過的不留');
  o.pc.command = undefined;
  // 主機沒記下來：這一份核對過，留著，但舊的一份都不刪。
  o.net.fake = (name, res) => { if (name !== 'accounting-backup-done') return false; res.writeHead(409, { 'Content-Type': 'application/json' }); res.end('{"ok":false,"code":"failed","error":"記不下來"}'); return true; };
  assert.equal((await o.run('back-up-books')).code, 'failed');
  assert.deepEqual([mine().length, three.every((name) => mine().includes(name))], [4, true]);
  o.net.fake = undefined;
  assert.ok((await o.run('back-up-books')).ok);
  assert.deepEqual([mine().length, mine().includes(three[0]!)], [3, false], '做成了才刪最舊的');
  // 送來的比上限大：一個位元組都不收。
  o.net.fake = (name, res) => { if (name !== 'accounting-backup') return false; res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(200 * 1024 * 1024 + 1) }); res.write('x'); return true; };
  const kept = o.sealed();
  assert.equal((await o.run('back-up-books')).code, 'bad-answer');
  assert.deepEqual(o.sealed(), kept);
  o.net.fake = undefined;
  // 鑰匙換過了：要重新收一次復原碼，不拿新的那把備份。
  await o.vault.set('accounting.backup-key', Buffer.alloc(32, 9).toString('base64'));
  assert.equal((await o.run('back-up-books')).code, 'no-code');
  assert.equal(o.state().books.code, false);
  o.clock.now += 4 * DAY;
  await o.helper.tick();
  assert.equal(o.state().books.late, true, '太久沒備份要提醒');
  assert.equal((await o.run('books-kept', { id: '0'.repeat(16) })).code, 'changed', '收好的要是剛才看的那一把');
});

test('主機的帳務變少：舊的全部收起來不刪，合併回去就補齊；刪掉帳務之後備份還在，問過才刪', linux, async (t) => {
  const { o, books } = await first(t, D28, D29);
  await o.keepCode();
  assert.ok((await o.run('hand-back')).ok);
  // 主機改用過比較舊的檔：少了一天。
  const old = await collected(await collectKit(t), D28);
  await o.power.standby();
  fs.rmSync(join(o.data, 'accounting'), { recursive: true });
  await putOnHost(t, o, old);
  await hostOn(o);
  assert.equal((await o.run('back-up-books')).result.fewer, true);
  assert.deepEqual([o.state().books.held, names(o).filter((name) => /^held-host/.test(name)).length], [{ host: 1, pc: 0 }, 1]);
  for (let i = 0; i < 4; i++) { o.clock.now += DAY + 1000; await o.helper.tick(); }
  assert.deepEqual([o.state().books.held.host, o.sealed().filter((name) => name.startsWith('host-')).length], [1, 3], '收起來的不跟著輪替');
  const merged = await o.run('books-merge', { to: 'host', from: 'held', same: ['sinopac-S1'] });
  assert.ok(merged.ok && merged.result.done, merged.error ?? JSON.stringify(o.state().books.todo));
  assert.deepEqual([await onHost(t, o), o.state().books.held.host, o.power.want], [[D28, D29], 0, 'on']);

  // 主機上的帳務刪掉了。
  assert.equal((await o.run('books-drop')).code, 'not-now', '主機上還有的時候不能刪備份');
  fs.rmSync(join(o.data, 'accounting'), { recursive: true });
  await o.helper.tick();
  const { orphan, copies, late } = o.state().books;
  assert.deepEqual([orphan, copies, late], [true, o.sealed().length, false]);
  const back = await o.run('books-merge', { to: 'host', from: 'backup' });
  assert.ok(back.ok && back.result.done, back.error);
  assert.equal((await onHost(t, o))[0], D28);
  fs.rmSync(join(o.data, 'accounting'), { recursive: true });
  await o.helper.tick();
  assert.deepEqual([await o.run('books-drop'), o.sealed()], [{ ok: true, result: { left: 0 } }, []]);
  assert.deepEqual(onPc(books), [D28, D29], '電腦上伺服器自己的不動');
});

test('核對沒過、要問是不是同一個帳戶、改用過前一晚的：看盤照換，說得出來，兩邊的檔都留著', linux, async (t) => {
  const { o, books } = await first(t, D29);
  await o.keepCode();
  // 主機上有另一台各自收集的：看不出是不是同一個帳戶。
  await o.power.standby();
  await putOnHost(t, o, await collected(await collectKit(t), D28));
  const done = await o.run('hand-back');
  assert.ok(done.ok, done.error);
  assert.equal(done.result.books.done, false);
  const { todo } = o.state().books;
  assert.deepEqual([todo.to, todo.code, todo.ask.map((one: { account: string }) => one.account), Object.keys(todo.ask[0])], ['host', 'ask', ['sinopac-S1'], ['account', 'same', 'differ']]);
  assert.deepEqual([await onHost(t, o), onPc(books), o.power.want], [[D28], [D29], 'on']);
  assert.deepEqual((await o.open()).store.data.books.todo, todo, '面板重開還記得');

  /** 主機照做，但說的結果換掉。 */
  const say = (change: object) => { o.net.fake = (name, res) => { if (name !== 'accounting-merge') return false; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, result: { fetches: 5, rows: 9, confirm: [], checked: { missing: 0, same: false, summary: {} }, ...change } })); return true; }; };
  for (const change of [{ checked: { missing: 2, same: false } }, { checked: undefined }]) {
    say(change);
    const got = await o.run('books-merge', { to: 'host', same: ['sinopac-S1'] });
    assert.deepEqual([got.ok, got.result.done, o.state().books.todo.code, o.power.want], [true, false, 'missing', 'on'], '沒全部找到就不算搬成，主機照樣開回來');
  }
  assert.ok(o.sealed().some((name) => name.startsWith('pc-')) && onPc(books).length === 1);
  say({ restored: 'damaged' });
  assert.equal((await o.run('books-merge', { to: 'host', same: ['sinopac-S1'] })).result.restored, 'damaged');
  o.net.fake = undefined;
  o.pc.state = 'running';
  await o.helper.tick();
  o.pc.state = 'off';
  const last = await o.run('books-merge', { to: 'host', same: ['sinopac-S1'] });
  assert.deepEqual([last.ok, last.result.done, await onHost(t, o)], [true, true, [D28, D29]]);
  for (const args of [{ to: 'x' }, { to: 'host', same: 'a' }]) assert.equal((await o.run('books-merge', args)).code, 'bad-args');
  assert.equal((await o.run('books-merge', { to: 'pc' })).code, 'pc-off');
  assert.equal((await o.run('books-merge', { to: 'host', from: 'held' })).code, 'no-data');
});

test('電腦問要不要合併：回 ask 時什麼都沒動，說是同一個再合進來；為了拿帳務開的電腦停不下來就不開主機', linux, async (t) => {
  const { o, books } = await first(t, D29);
  await o.keepCode();
  await o.power.standby();
  await putOnHost(t, o, await collected(await collectKit(t), D28));
  assert.ok((await o.run('stop-pc')).ok);
  await hostOn(o);
  const taken = await o.run('take-over');
  assert.ok(taken.ok, taken.error);
  assert.deepEqual([o.state().books.todo.to, o.state().books.todo.code, onPc(books)], ['pc', 'ask', [D29]]);
  const merged = await o.run('books-merge', { to: 'pc', same: ['sinopac-S1'] });
  assert.deepEqual([merged.ok, merged.result?.done, onPc(books), o.pc.state, o.power.want], [true, true, [D28, D29], 'running', 'standby'], merged.error);

  assert.ok((await o.run('hand-back')).ok);
  assert.ok(await running(o));
  o.store.save({ books: { ...o.store.data.books, fresh: true } });
  const { local } = o;
  const { stop } = local;
  local.stop = async () => false;
  const stuck = await o.run('books-merge', { to: 'host' });
  assert.deepEqual([stuck.ok, stuck.bothOff, o.power.want], [false, true, 'standby'], '兩份不能同時登入券商');
  local.stop = stop;
});

test('主機還在試跑：帳務不備份、不搬', linux, async (t) => {
  const books = await collected(await collectKit(t), D28);
  const o = await office(t, { source: 'sim', books });
  o.pc.state = 'running';
  await o.helper.tick();
  await o.keepCode();
  o.clock.now += 5 * DAY;
  await o.helper.tick();
  const { pc: here, late, orphan } = o.state().books;
  assert.deepEqual([here, late, orphan, asked(o), o.sealed()], [true, false, false, [], []]);
  assert.equal((await o.run('back-up-books')).code, 'trial');
  assert.equal((await o.run('books-merge', { to: 'host' })).code, 'trial');
  // 主機上不管有沒有帳務、這台電腦留著以前的備份，都不催。
  fs.mkdirSync(o.sealedFile(''), { recursive: true });
  fs.writeFileSync(o.sealedFile('host-n5-1700000000000.sealed'), 'x');
  await o.helper.tick();
  assert.deepEqual([o.state().books.at.host, o.state().books.orphan, o.state().books.late], [1_700_000_000_000, false, false]);
  await putOnHost(t, o, books);
  await o.helper.tick();
  assert.deepEqual([o.state().books.host, o.state().books.late], [true, false]);
});

test('備份的檔：時鐘跑掉存的不當最新；上次做到一半的（含 .part）清掉；同一毫秒不蓋掉', (t) => {
  const dir = tempDir(t);
  for (const name of ['part-1.sealed', 'part-1.sealed.part', 'mine.txt', 'host-n5-2000000000000.sealed']) fs.writeFileSync(join(dir, name), 'x');
  const files = createBookFiles(dir, () => 1_700_000_000_000);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['host-n5-2000000000000.sealed', 'mine.txt']);
  const add = (n: number, prune = true) => { const part = files.part(); fs.writeFileSync(part, 'x'); return files.keep(part, 'host', n, prune); };
  const one = add(6);
  assert.notEqual(add(6).file, one.file);
  assert.deepEqual(files.list('host').map((file: { at: number }) => file.at), [1_700_000_000_000, 2_000_000_000_000, 1_700_000_000_001]);
  assert.equal(add(4).fewer, true);
  assert.deepEqual([files.list('host').length, files.list('host', true).length], [1, 3]);
  files.release('host');
  assert.equal(files.list('host', true).length, 0);
  assert.equal(files.clear(), 0);
  assert.deepEqual(fs.readdirSync(dir), ['mine.txt'], '不是我們放的不動');
});

test('第一次整份搬，主機說不完全一樣就不算；主機沒記下來的備份照樣拿來接手；帳務那一步出了意外也不擋切換', linux, async (t) => {
  const { o, books } = await first(t, D28);
  await o.keepCode();
  const say = (name: string, status: number, body: object) => { o.net.fake = (asked, res) => { if (asked !== name) return false; res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); return true; }; };
  say('accounting-merge', 200, { ok: true, result: { fetches: 5, rows: 9, confirm: [], checked: { missing: 0, same: false, summary: {} } } });
  const back = await o.run('hand-back');
  assert.deepEqual([back.ok, back.result.books.done, o.state().books.todo.code], [true, false, 'missing']);
  o.net.fake = undefined;
  assert.ok((await o.run('books-merge', { to: 'host' })).result.done);

  await books.call('accounting-delete', { sure: true });
  books.install();
  say('accounting-backup-done', 409, { ok: false, code: 'failed', error: '記不下來' });
  const taken = await o.run('take-over');
  assert.deepEqual([taken.ok, taken.result.books.done, onPc(books)], [true, true, [D28]]);
  o.net.fake = undefined;

  const { local } = o;
  const { sealBooks } = local;
  local.sealBooks = async () => { throw new Error('意外'); };
  const again = await o.run('hand-back');
  assert.deepEqual([again.ok, again.result.books.done, o.power.want, o.state().books.todo.to], [true, false, 'on', 'host'], again.error);
  local.sealBooks = sealBooks;
});

test('連不到主機、還不知道它有沒有帳務：不說主機上沒有了；換一台主機：要重新合一次，上一台的待辦與確認不算', linux, async (t) => {
  const { o } = await first(t, D28);
  await o.keepCode();
  assert.ok((await o.run('hand-back')).ok);
  o.net.mode = 'down';
  await o.helper.tick();
  assert.deepEqual([o.state().host, o.state().books.host, o.state().books.orphan, o.state().books.late], [null, null, false, false]);
  o.net.mode = 'up';
  const old = { ...o.store.data.host, address: 'https://other-host.example.ts.net:8443' }; // leak-ok: 自編的測試主機名稱
  o.store.save({ host: old, books: { ...o.store.data.books, todo: { to: 'host', code: 'missing', error: 'x' } } });
  assert.deepEqual([o.store.data.books.fresh, o.store.data.books.confirm.host], [false, true]);
  await o.pair();
  const { fresh, todo, confirm, code } = o.store.data.books;
  assert.deepEqual([fresh, todo, confirm.host, typeof code], [true, undefined, false, 'string']);
});
