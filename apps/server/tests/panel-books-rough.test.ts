// 帳務備份與合併不順的時候（tools/panel-host/books.mjs、flows.mjs、helper.mjs）：卡住、斷線、丟例外、合到一半。
// 看盤的接手與換回不能被帳務擋住，兩台不能同時開著，沒合成的說得出來、再按得了，舊的備份不能不見。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './harness.ts';
import { group, linux, running } from './manager-harness.ts';
import { openAccounting, openReadOnly, writeMark } from '@istock/accounting';
import { change, collected, KEY, makeNewer } from './support/books-kit.ts';
import { D28, D29, first, onHost, onPc, putOnHost } from './support/books-office.ts';
import { collectKit } from './support/collect-kit.ts';
import { DAY, hostOn, load, office } from './support/panel-office.ts';
import type { Office } from './support/panel-office.ts';
import { until } from './server-harness.ts';

const { createBookFiles } = await load('panel-host/books.mjs');
const { createUi } = await load('panel-host/ui.mjs');
const D30 = '2026-12-30';
const HOUR = 3_600_000;

/** 主機收到了、一直不回答（連線開著）。 */
const hang = (o: Office, ...names: string[]) => { o.net.fake = (name) => names.includes(name); };
const reply = (o: Office, name: string, status: number, body: object) => { o.net.fake = (asked, res) => { if (asked !== name) return false; res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); return true; }; };
/** 這一份備份裡標了哪幾檔。 */
const marked = (file: string) => { const db = openReadOnly(file, undefined, KEY); try { return db.prepare('SELECT instrument, mark FROM v_holding_mark').all().map((row) => Object.values(row).join(' ')); } finally { db.close(); } };
/** 帳務已經搬進主機、備份過一份、主機開著、電腦關著。 */
async function moved(t: TestContext, days: string[], more: { booksMs?: number } = {}) {
  const got = await first(t, days, more);
  await got.o.keepCode();
  const done = await got.o.run('hand-back');
  assert.ok(done.ok && done.result.books.done, done.error);
  await got.o.helper.tick();
  return got;
}
/** 主機的帳務刪掉重來，只有這幾天。 */
async function startOver(t: TestContext, o: Office, ...days: string[]) {
  await o.power.standby();
  fs.rmSync(join(o.data, 'accounting'), { recursive: true });
  await putOnHost(t, o, await collected(await collectKit(t), ...days));
  await hostOn(o);
}
/** 真的畫面接在這個測試台上：按下去做的就是使用者按的。 */
const screen = (o: Office) => {
  const ui = createUi({ state: o.helper.state, run: o.helper.run, now: () => o.clock.now, ack: { get: () => undefined, set: () => {} }, soon: () => new Promise(() => {}) });
  const find = (blocks: any[], text: string) => { const block = blocks.map((one) => one.button ?? one).find((one) => one.text === text); assert.ok(block?.act, `${text}：${JSON.stringify(blocks)}`); return block; };
  let page: any;
  const press = async (from: any[], text: string) => { const { act, args } = find(from, text); page = (await ui.press(act, args)).page; return page; };
  return { host: () => ui.view().tabs.host.blocks as any[], card: (text: string) => press(ui.view().tabs.host.blocks, text), next: (text: string) => press(page.blocks, text) };
};

test('變少了 → 合併回去 → 要問是不是同一個帳戶：照畫面的鈕按到底，合進去的是收起來的那一份', linux, async (t) => {
  const { o } = await moved(t, [D28]);
  await startOver(t, o, D29);
  // 新的這一份查過的次數一樣多：再拿掉一次才算變少。
  const [kept] = o.sealed().filter((name) => name.startsWith('host-'));
  fs.renameSync(o.sealedFile(kept!), o.sealedFile(kept!.replace(/-n\d+-/, '-n999-')));
  o.clock.now += DAY + 1000;
  await o.helper.tick();
  const ui = screen(o);
  await ui.card('處理');
  await ui.next('合併回去');
  await ui.next('開始合併');
  assert.deepEqual([o.state().books.todo.code, o.state().books.todo.from, o.state().books.held.host], ['ask', 'held', 1], '還沒合成就不放回去輪替');
  await ui.card('看一下');
  await ui.next('是同一個，合併');
  assert.deepEqual([await onHost(t, o), o.state().books.todo, o.state().books.held.host, o.power.want], [[D28, D29], null, 0, 'on']);
  assert.match(JSON.stringify(ui.host()), /帳務合進主機了/);
});

test('放以前的備份沒做成：再試一次放的還是它；做成了，電腦自己還沒合的那一份照樣記得', linux, async (t) => {
  const { o, books } = await moved(t, [D28]);
  await startOver(t, o, D29);
  // 電腦自己又收了一天，沒有合進主機。
  books.clock.now = Date.parse(`${D30}T12:00:00Z`);
  o.store.note({ books: { ...o.store.data.books, fresh: true } });
  reply(o, 'accounting-put', 409, { ok: false, code: 'failed', error: '記不下來' });
  await o.run('books-merge', { to: 'host', from: 'backup' });
  assert.deepEqual([o.state().books.todo.from, o.state().books.todo.error, o.power.want], ['backup', '記不下來', 'on']);
  o.net.fake = undefined;
  const ui = screen(o);
  await ui.card('再試一次');
  await ui.next('開始合併');
  await ui.card('看一下');
  await ui.next('是同一個，合併');
  assert.deepEqual([await onHost(t, o), o.state().books.todo.code, o.state().books.todo.from], [[D28, D29], 'left', undefined]);
  // 另一件沒合成的，也不因為放好以前的備份就不提。
  o.store.note({ books: { ...o.store.data.books, todo: { to: 'host', code: 'missing', error: 'x' } } });
  assert.ok((await o.run('books-merge', { to: 'host', from: 'backup' })).result.done);
  assert.equal(o.state().books.todo.code, 'missing');
  assert.ok((await o.run('books-merge', { to: 'host', same: ['sinopac-S1'] })).result.done);
  assert.equal(o.state().books.todo, null);
});

test('舊的收到一半失敗：新的不放進來，下次照樣看得出變少、接著收，一份都不刪', (t) => {
  const dir = tempDir(t);
  let now = 1_700_000_000_000;
  const files = createBookFiles(dir, () => now);
  const add = (n: number) => { now += 1000; const part = files.part(); fs.writeFileSync(part, String(n)); return files.keep(part, 'host', { fetches: n }, true); };
  for (const n of [50, 51, 52]) add(n);
  const blocked = join(dir, 'held-1700000004000-host-n51-1700000002000.sealed');
  fs.mkdirSync(join(blocked, 'x'), { recursive: true });
  assert.throws(() => add(6));
  fs.rmSync(blocked, { recursive: true });
  assert.equal(add(7).fewer, true);
  for (const n of [8, 9, 10]) assert.equal(add(n).fewer, false);
  const read = (list: { file: string }[]) => list.map(({ file }) => fs.readFileSync(file, 'utf8'));
  assert.deepEqual([read(files.list('host', true)), read(files.list('host'))], [['52', '51', '50'], ['10', '9', '8']]);
  // 又變少一次，收起來之前已經長得比上一批多：每一批照樣各放最後那一份，先舊的（收到一半那次分成兩批，多放一份）。
  for (const n of [60, 61]) add(n);
  add(5);
  const tops = read(files.heldTops('host').map((file: string) => ({ file })));
  assert.deepEqual([tops.includes('52'), tops.at(-1), tops.length], [true, '61', 3]);
  assert.deepEqual(files.heldTops('pc'), []);
});

test('備份卡住時按換過來：備份馬上停，照樣換；備份中畫面說得出來、不能再按一次，做到一半的不留', linux, async (t) => {
  const { o } = await moved(t, [D28]);
  const before = o.sealed();
  hang(o, 'accounting-backup');
  o.clock.now += 5 * DAY;
  o.net.asked.length = 0;
  const daily = o.helper.tick();
  assert.ok(await until(() => o.net.asked.includes('accounting-backup')));
  assert.deepEqual([o.state().doing, o.state().books.late], ['back-up-books', false]);
  assert.equal((await o.run('back-up-books')).code, 'busy');
  const manual = o.run('take-over');
  assert.ok(await until(() => o.net.asked.includes('standby')), '不等備份');
  o.net.fake = undefined;
  await daily;
  const taken = await manual;
  assert.ok(taken.ok && taken.result.books.done, taken.error);
  assert.ok(before.every((name) => o.sealed().includes(name)) && !o.sealed().some((name) => name.startsWith('part-')));
  // 自己按的那一次也一樣讓開；沒做成的一小時內不再試。
  await o.run('hand-back');
  await o.helper.tick();
  hang(o, 'accounting-backup');
  const mine = o.run('back-up-books');
  assert.ok(await until(() => o.state().doing === 'back-up-books'));
  await o.run('stop-host');
  assert.equal((await mine).code, 'stopped');
  o.net.fake = undefined;
});

test('備份沒做成：一小時內不再試，之後再試', linux, async (t) => {
  const { o } = await moved(t, [D28]);
  reply(o, 'accounting-backup', 409, { ok: false, code: 'database', error: '不行' });
  o.clock.now += DAY + 1000;
  o.net.asked.length = 0;
  const times = () => o.net.asked.filter((name) => name === 'accounting-backup').length;
  await o.helper.tick();
  await o.helper.tick();
  assert.equal(times(), 1);
  o.clock.now += HOUR + 1000;
  await o.helper.tick();
  assert.equal(times(), 2);
});

test('換回時帳務卡住：到時間就停下來、接著換，主機開起來，留一張卡；換好了馬上回答，不等備份', linux, async (t) => {
  const { o, books } = await first(t, [D28], { booksMs: 2500 });
  await o.keepCode();
  hang(o, 'accounting-put', 'accounting-backup');
  const done = await o.run('hand-back');
  assert.deepEqual([done.ok, done.result?.books.done, o.pc.state, o.power.want], [true, false, 'off', 'on'], done.error);
  assert.match(o.state().books.todo.error, /太久/);
  // 主機自己在合併的也停得下來：它不會擋著換資料。
  o.net.fake = undefined;
  assert.ok((await o.run('books-merge', { to: 'host' })).result.done);
  hang(o, 'accounting-backup');
  o.clock.now += DAY;
  assert.ok((await o.run('look')).ok, '備份還卡著也馬上回答');
  assert.ok(await until(() => o.state().doing === 'back-up-books'));
  o.net.fake = undefined;
  await o.run('stop-host');
  assert.deepEqual(onPc(books), [D28]);
});

test('為了拿帳務開了電腦、那一步丟例外或開不起來：電腦關回去、主機開回來，記成待辦', linux, async (t) => {
  const { o } = await first(t, [D28]);
  assert.ok((await o.run('hand-back')).ok);
  await o.keepCode();
  const { local } = o;
  const { checkBooks, sealBooks } = local;
  const both = () => [o.pc.state, o.power.want];
  let during;
  local.sealBooks = async () => { during = [...both(), o.store.data.moving]; throw new Error('意外'); };
  const got = await o.run('books-merge', { to: 'host' });
  assert.deepEqual([got.ok, got.result?.done, during, both(), o.state().books.todo.to, o.store.data.moving], [true, false, ['running', 'standby', 'books-host'], ['off', 'on'], 'host', undefined], got.error);
  local.sealBooks = sealBooks;
  local.checkBooks = async () => { throw new Error('意外'); };
  assert.equal((await o.run('books-merge', { to: 'host' })).result.done, false);
  assert.deepEqual(both(), ['off', 'on']);
  local.checkBooks = checkBooks;
  o.pc.deaf = true;
  o.commands.length = 0;
  assert.equal((await o.run('books-merge', { to: 'host' })).result.done, false);
  assert.deepEqual([both(), o.state().books.todo.code, o.commands], [['off', 'on'], 'not-started', []], '沒開好就不問它');
  o.pc.deaf = false;
  // 主機停不下來：開回去；另一台在用：不碰。
  reply(o, 'standby', 409, { ok: false, code: 'failed', error: '停不下來' });
  o.net.asked.length = 0;
  const stuck = await o.run('books-merge', { to: 'host' });
  assert.deepEqual([stuck.ok, stuck.bothOff, o.net.asked.includes('start')], [false, undefined, true]);
  o.net.fake = undefined;
  await o.power.standby();
  await o.wiring.panel['in-use']!.run({ using: true, generation: 0 }, undefined as never, () => true);
  assert.equal((await o.run('books-merge', { to: 'host' })).code, 'in-use');
});

test('主機合併好了、回答沒送到：再按一次加 0 筆也算好，而且照樣提醒要確認帳戶', linux, async (t) => {
  const { o } = await first(t, [D28]);
  await o.keepCode();
  o.net.mode = 'accounting-merge';
  const done = await o.run('hand-back');
  assert.deepEqual([done.ok, done.result.books.done, o.state().books.confirm.host], [true, false, false]);
  const again = await o.run('books-merge', { to: 'host' });
  assert.deepEqual([again.result.done, again.result.fetches, o.state().books.confirm.host], [true, 0, true]);
});

test('主機先改用過前一晚的才問：那句話留到合成時還在', linux, async (t) => {
  const { o } = await first(t, [D28]);
  await o.keepCode();
  reply(o, 'accounting-merge', 200, { ok: true, result: { ask: [{ account: 'sinopac-S1', type: 'S', same: 1, differ: 1 }], restored: 'damaged' } });
  await o.run('hand-back');
  assert.equal(o.state().books.todo.restored, 'damaged');
  assert.match(JSON.stringify(screen(o).host()), /主機的帳務檔壞了，先改用前一晚的/);
  o.net.fake = undefined;
  const done = await o.run('books-merge', { to: 'host', same: ['sinopac-S1'] });
  assert.deepEqual([done.result.done, done.result.restored], [true, 'damaged']);
});

test('用這台電腦時帳務做很久：照樣每 30 秒跟主機說在用；連不到主機也照樣備份電腦的', linux, async (t) => {
  const { o, books } = await moved(t, [D28]);
  assert.ok((await o.run('take-over')).ok);
  await o.helper.tick();
  o.net.mode = 'down';
  o.clock.now += DAY + 1000;
  const before = o.sealed().filter((name) => name.startsWith('pc-')).length;
  await o.helper.tick();
  assert.equal(o.sealed().filter((name) => name.startsWith('pc-')).length, before + 1);
  o.net.mode = 'up';

  let free: undefined | (() => void);
  const { local } = o;
  const { sealBooks } = local;
  local.sealBooks = async (...args: unknown[]) => { await new Promise<void>((resolve) => { free = resolve; }); return (sealBooks as any)(...args); };
  const backup = o.run('back-up-books');
  assert.ok(await until(() => free !== undefined));
  o.net.asked.length = 0;
  o.clock.now += 31_000;
  void o.helper.tick();
  assert.ok(await until(() => o.net.asked.includes('in-use')));
  free!();
  assert.ok((await backup).ok);
  local.sealBooks = sealBooks;
  // 換回：之前沒合進電腦的不用再提。
  o.store.note({ books: { ...o.store.data.books, todo: { to: 'pc', code: 'missing', error: 'x' } } });
  assert.ok((await o.run('hand-back')).ok);
  assert.deepEqual([o.state().books.todo, onPc(books)], [null, [D28]]);
});

test('第一次整份搬進電腦也要一模一樣；電腦核對沒過的，不叫主機記成備份過', linux, async (t) => {
  const { o, books } = await moved(t, [D28]);
  await books.call('accounting-delete', { sure: true });
  books.install();
  o.pc.command = (name) => (name === 'accounting-import' ? { code: 0, stdout: '{"ok":true,"result":{"fetches":5,"rows":9,"confirm":[],"checked":{"missing":0,"same":false,"summary":{}}}}' } : undefined);
  const taken = await o.run('take-over');
  assert.deepEqual([taken.ok, taken.result.books.done, o.state().books.todo.to, o.state().books.todo.code], [true, false, 'pc', 'missing']);
  o.pc.command = undefined;
  assert.ok((await o.run('books-merge', { to: 'pc' })).result.done);
  assert.ok((await o.run('hand-back')).ok);
  await o.helper.tick();
  o.pc.command = (name) => (name === 'accounting-check' ? { code: 1, stdout: '{"ok":false,"code":"damaged","error":"壞了"}' } : undefined);
  o.net.asked.length = 0;
  assert.equal((await o.run('back-up-books')).code, 'damaged');
  assert.ok(!o.net.asked.includes('accounting-backup-done'));
});

test('沒有收集帳務的人：換回時問不到電腦的狀態，也不留待辦', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機');
  await hostOn(o);
  assert.ok((await o.run('take-over')).ok);
  o.local.books = async () => undefined;
  const back = await o.run('hand-back');
  assert.deepEqual([back.ok, Object.keys(back.result), o.store.data.books.todo, o.state().books], [true, ['generation'], undefined, null]);
  assert.ok(await running(o));
});

/** 等到使用者自己停下來或太久了才回答的那一步；沒把 signal 交過去就會丟例外。 */
const untilStopped = (...args: any[]) => new Promise((resolve) => { const signal = args.at(-1) as AbortSignal; if (signal.aborted) resolve(signal.reason); signal.addEventListener('abort', () => { resolve(signal.reason); }); });

test('換的途中做帳務：30 秒一次的「在用」照樣說；最後那句「停好了」等前一句說完才說', linux, async (t) => {
  const { o } = await first(t, [D28]);
  await o.keepCode();
  const { local } = o;
  const { sealBooks, mergeBooks } = local;
  let [now, most, ms] = [0, 0, 100];
  o.net.before = async (name) => {
    // 快合好的時候又說了一次，而且很慢。
    if (name === 'accounting-merge') { ms = 4000; o.clock.now += 31_000; void o.helper.tick(); }
    if (name === 'in-use') { most = Math.max(most, ++now); await new Promise((resolve) => { setTimeout(resolve, ms); }); ms = 100; now--; }
  };
  /** 做到這一步時過了半分鐘；回說了幾次。 */
  const said = async (run: () => Promise<any>) => {
    let count = 0;
    const slow = (work: any) => async (...args: any[]) => { const before = o.net.asked.filter((one) => one === 'in-use').length; o.clock.now += 31_000; await o.helper.tick(); await until(() => o.net.asked.filter((one) => one === 'in-use').length > before, 1000); count = o.net.asked.filter((one) => one === 'in-use').length - before; return work(...args); };
    local.sealBooks = slow(sealBooks);
    local.mergeBooks = slow(mergeBooks);
    const done = await run();
    [local.sealBooks, local.mergeBooks] = [sealBooks, mergeBooks];
    assert.ok(done.ok, done.error);
    return count;
  };
  assert.equal(await said(() => o.run('hand-back')), 1);
  assert.deepEqual([most, o.power.want], [1, 'on']);
  o.net.before = undefined;
  assert.equal(await said(() => o.run('take-over')), 1);
  assert.equal(await said(() => o.run('books-merge', { to: 'pc' })), 1);
  assert.ok((await o.run('hand-back')).ok);
  // 主機等一下要開回去：不能說在用。
  o.store.note({ books: { ...o.store.data.books, fresh: true } });
  assert.equal(await said(() => o.run('books-merge', { to: 'host' })), 0);
  assert.equal(o.power.want, 'on');
  // 主機早就關著：說在用；做完說停好了，馬上開得了主機；也不把它改成待命。
  await o.run('stop-host');
  o.store.note({ books: { ...o.store.data.books, fresh: true } });
  o.net.asked.length = 0;
  assert.equal(await said(() => o.run('books-merge', { to: 'host' })), 1);
  assert.deepEqual([o.power.want, o.net.asked.includes('standby')], ['off', false]);
  const started = await o.run('start-host');
  assert.ok(started.ok, started.error);
});

test('每一步都停得下來：核對、做一份、合併、告訴主機記下來，太久了都接著換', linux, async (t) => {
  const { o, books } = await first(t, [D28], { booksMs: 1500 });
  await o.keepCode();
  const { local } = o;
  const original = { ...local };
  const late = (to: string) => { const { todo } = o.state().books; assert.deepEqual([todo?.to, todo?.code], [to, 'stopped'], todo?.error); assert.match(todo.error, /太久/); };
  const swap = async (name: string) => { const done = await o.run(name); assert.ok(done.ok, done.error); return done.result.books?.done; };
  for (const step of ['sealBooks', 'checkBooks'] as const) {
    local[step] = untilStopped as any;
    assert.equal(await swap('hand-back'), false);
    late('host');
    local[step] = original[step] as any;
    o.local.books = async () => undefined;
    await swap('take-over');
    o.local.books = original.books;
  }
  // 前面幾步做得很快，時間都花在合併那一步。
  local.sealBooks = (async (file: string) => { fs.writeFileSync(file, 'x'); return { ok: true, result: {} }; }) as any;
  local.checkBooks = async () => ({ ok: true, result: { fetches: 1 } });
  local.books = async () => ({ has: true, confirm: false });
  o.net.fake = (name, res) => { if (name === 'accounting-put') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true,"result":null}'); } return name === 'accounting-put' || name === 'accounting-merge'; };
  assert.equal(await swap('hand-back'), false);
  late('host');
  assert.ok(o.net.asked.includes('accounting-merge'));
  o.net.fake = undefined;
  [local.sealBooks, local.checkBooks, local.books] = [original.sealBooks, original.checkBooks, original.books];
  o.store.note({ books: { ...o.store.data.books, todo: undefined } });
  // 慢的機器上，前面有做的那幾步也可能到時間就停：主機的帳務另外放好。
  await o.power.standby();
  await putOnHost(t, o, books);
  await hostOn(o);
  // 主機沒回記下來了沒：檔拿到、核對過了，照樣放。
  hang(o, 'accounting-backup-done');
  const taken = await o.run('take-over');
  assert.ok(taken.ok);
  assert.equal(o.state().books.todo?.to ?? 'pc', 'pc');
  o.net.fake = undefined;
  local.mergeBooks = untilStopped as any;
  await swap('hand-back');
  assert.equal(await swap('take-over'), false);
  late('pc');
  local.mergeBooks = original.mergeBooks;
  assert.deepEqual(onPc(books), [D28]);
});

test('自己按的那一次可以做久一點', linux, async (t) => {
  const { o } = await first(t, [D28], { booksMs: 4000 });
  await o.keepCode();
  hang(o, 'accounting-put');
  assert.equal((await o.run('hand-back')).result.books.done, false);
  o.net.fake = undefined;
  o.net.before = async (name) => { if (name === 'accounting-merge') await new Promise((resolve) => { setTimeout(resolve, 4500); }); };
  assert.ok((await o.run('books-merge', { to: 'host' })).result.done);
});

test('沒合成的卡片都收得掉：答不是、刪掉或恢復輪替那些備份、另一邊沒有帳務了', linux, async (t) => {
  const { o, books } = await moved(t, [D28]);
  const todo = (more: object) => { o.store.note({ books: { ...o.store.data.books, todo: { to: 'host', code: 'ask', error: 'x', ...more } } }); };
  // 收起來的那幾份：恢復輪替就不用再提；別的待辦不動。
  todo({ from: 'held' });
  await o.run('books-release', { side: 'pc' });
  assert.equal(o.state().books.todo.from, 'held');
  await o.run('books-release', { side: 'host' });
  assert.equal(o.state().books.todo, null);
  todo({});
  await o.run('books-release', { side: 'host' });
  assert.equal(o.state().books.todo.to, 'host');
  // 找不到那一份了。
  todo({ from: 'held' });
  assert.deepEqual([(await o.run('books-merge', { to: 'host', from: 'held' })).code, o.state().books.todo], ['no-data', null]);
  // 不要合併了：不知道有沒有做到一半的，接著提要確認帳戶。
  todo({});
  await o.run('books-skip', { to: 'pc' });
  assert.equal(o.state().books.todo.to, 'host');
  o.store.note({ books: { ...o.store.data.books, confirm: { host: false, pc: false } } });
  await o.run('books-skip', { to: 'host' });
  assert.deepEqual([o.state().books.todo, o.state().books.confirm.host], [null, false]);
  todo({ code: 'interrupted' });
  await o.run('books-skip', { to: 'host' });
  assert.deepEqual([o.state().books.todo, o.state().books.confirm.host], [null, true]);
  // 電腦關著、都放進主機了。
  todo({});
  assert.deepEqual([o.store.data.books.fresh, (await o.run('books-merge', { to: 'host' })).result, o.state().books.todo], [false, null, null]);
  // 電腦的帳務刪掉了。
  await books.call('accounting-delete', { sure: true });
  books.install();
  o.store.note({ books: { ...o.store.data.books, fresh: true } });
  todo({});
  assert.deepEqual([(await o.run('books-merge', { to: 'host' })).result, o.state().books.todo, o.power.want], [null, null, 'on']);
  // 主機的刪掉了、以前的備份也刪掉。
  assert.ok((await o.run('take-over')).ok);
  await o.power.standby();
  fs.rmSync(join(o.data, 'accounting'), { recursive: true });
  todo({ to: 'pc' });
  assert.deepEqual([(await o.run('books-merge', { to: 'pc' })).result, o.state().books?.todo ?? null], [null, null]);
  assert.ok((await o.run('hand-back')).ok);
  await o.power.standby();
  fs.rmSync(join(o.data, 'accounting'), { recursive: true, force: true });
  await hostOn(o);
  todo({ from: 'backup' });
  assert.deepEqual([(await o.run('books-drop')).result, o.store.data.books.todo], [{ left: 0 }, undefined]);
});

test('放收起來的好幾批：第一批沒合成就停，不恢復輪替；主機本來沒有的，只有第一份要一模一樣', linux, async (t) => {
  const { o } = await moved(t, [D28]);
  const [one] = o.sealed().filter((name) => name.startsWith('host-'));
  for (const batch of [1, 2]) fs.copyFileSync(o.sealedFile(one!), o.sealedFile(`held-170000000${batch}000-host-n${batch}-170000000${batch}000.sealed`));
  let [asked, answers] = [0, [] as object[]];
  o.net.fake = (name, res) => { if (name !== 'accounting-merge') return false; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, result: answers[asked++] })); return true; };
  const good = (same: boolean) => ({ fetches: 1, rows: 1, confirm: [], checked: { missing: 0, same, summary: {} } });
  answers = [{ ask: [{ account: 'sinopac-S1', type: 'S', same: 1, differ: 1 }] }, good(true)];
  // 另一邊以前改用過前一晚的，和這一邊無關。
  o.store.note({ books: { ...o.store.data.books, todo: { to: 'pc', code: 'x', error: 'x', restored: 'missing' } } });
  assert.equal((await o.run('books-merge', { to: 'host', from: 'held' })).result.done, false);
  assert.deepEqual([asked, o.state().books.held.host, o.state().books.todo.code, o.state().books.todo.restored], [1, 2, 'ask', undefined]);
  await o.power.standby();
  fs.renameSync(join(o.data, 'accounting'), join(o.data, 'gone'));
  [asked, answers] = [0, [good(true), good(false)]];
  assert.equal((await o.run('books-merge', { to: 'host', from: 'held' })).result.done, true);
  assert.deepEqual([asked, o.state().books?.held.host ?? 0], [2, 0]);
  // 丟例外的也記得放的是哪一份。
  o.local.backupKey = async () => { throw new Error('意外'); };
  await o.run('books-merge', { to: 'host', from: 'backup' });
  assert.deepEqual([o.store.data.books.todo.code, o.store.data.books.todo.from], ['failed', 'backup']);
});

test('合好之後主機開不起來：丟例外也說兩邊都關著；是這台電腦停不下來的話照實說', linux, async (t) => {
  const { o } = await moved(t, [D28]);
  const { local } = o;
  const { sealBooks, state } = local;
  const fresh = () => { o.store.note({ books: { ...o.store.data.books, fresh: true } }); };
  fresh();
  o.net.before = (name) => { if (name === 'accounting-merge') local.state = async () => { throw new Error('意外'); }; };
  const threw = await o.run('books-merge', { to: 'host' });
  assert.deepEqual([threw.ok, threw.bothOff], [false, true]);
  o.net.before = undefined;
  local.state = state;
  assert.ok((await o.run('start-host')).ok);
  fresh();
  local.sealBooks = async (...args: unknown[]) => { o.pc.fails = true; return (sealBooks as any)(...args); };
  const stuck = await o.run('books-merge', { to: 'host' });
  assert.deepEqual([stuck.code, stuck.bothOff, o.pc.state, o.power.want], ['pc-on', undefined, 'running', 'standby']);
  assert.match(stuck.error, /這台電腦的伺服器停不下來/);
  o.pc.fails = false;
});

test('備份在做的時候：主機照樣看、K 棒照樣同步；電腦正在查帳務就等一下再試', linux, async (t) => {
  const { o } = await moved(t, [D28]);
  hang(o, 'accounting-backup');
  const mine = o.run('back-up-books');
  assert.ok(await until(() => o.net.asked.includes('accounting-backup') && o.state().doing === 'back-up-books'));
  await o.power.stop();
  await o.run('look');
  assert.equal(o.state().host.server, 'off');
  assert.notEqual((await o.run('kbars', { dir: join(o.home, 'none') })).code, 'busy');
  assert.equal(o.state().doing, 'back-up-books');
  o.net.fake = undefined;
  assert.ok((await o.run('start-host')).ok);
  await mine;
  assert.ok((await o.run('take-over')).ok);
  let times = 0;
  const busy = '正在查帳務：等它跑完再試（accounting-status 看得到）';
  assert.ok(fs.readFileSync(new URL('../src/accounting/collector.ts', import.meta.url), 'utf8').includes(busy), '和伺服器說的是同一句');
  o.pc.command = (name) => (name === 'accounting-backup' && ++times < 3 ? { code: 1, stdout: JSON.stringify({ ok: false, code: 'server', error: busy }) } : undefined);
  assert.ok((await o.run('back-up-books')).ok);
  assert.equal(times, 3);
});

test('問這台電腦的帳務問很久：沒有收集帳務的人換過來、換回都不等它；問到一半合好的，不被舊的回答蓋掉', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機');
  await hostOn(o);
  const { local } = o;
  const { books } = local;
  local.books = () => new Promise(() => {});
  assert.ok((await o.run('take-over')).ok);
  assert.ok((await o.run('hand-back')).ok);
  assert.ok(await running(o));
  local.books = books;

  const { o: other } = await first(t, [D28]);
  await other.keepCode();
  // 有帳務的就等到問出來。
  const real = other.local.books;
  other.local.books = async () => { await new Promise((resolve) => { setTimeout(resolve, 2000); }); return real(); };
  const back = await other.run('hand-back');
  assert.ok(back.ok && back.result.books.done, back.error);
  // 30 秒一次的那一問還沒回答，換過來就合好了、要確認帳戶。
  let answer: undefined | ((seen: object) => void);
  assert.ok((await other.run('take-over')).ok);
  await other.helper.tick();
  other.local.books = () => new Promise((resolve) => { answer = resolve as typeof answer; });
  other.clock.now += 2 * HOUR;
  void other.helper.tick();
  assert.ok(await until(() => answer !== undefined));
  const old = answer!;
  other.local.books = async () => ({ has: true, confirm: false });
  other.local.mergeBooks = async () => ({ ok: true, result: { fetches: 1, rows: 1, confirm: ['sinopac-S1'], checked: { missing: 0, same: true, summary: {} } } });
  assert.ok((await other.run('books-merge', { to: 'pc' })).result.done);
  old({ has: true, confirm: false });
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(other.state().books.confirm.pc, true);
  other.store.note({ books: { ...other.store.data.books, confirm: { host: false, pc: false } } });
  other.local.books = async () => ({ has: true, confirm: true });
  other.clock.now += 2 * HOUR;
  await other.helper.tick();
  assert.equal(other.state().books.confirm.pc, true);
});

test('使用者寫的變少也算變少：查詢一樣多，舊的照樣收起來；檔名只有寫過東西才多一段，放回去、收起來都帶著', (t) => {
  const dir = tempDir(t);
  let now = 1_700_000_000_000;
  const files = createBookFiles(dir, () => now);
  const add = (fetches: number, marks?: number) => { now += 1000; const part = files.part(); fs.writeFileSync(part, 'x'); return files.keep(part, 'host', { fetches, marks }, true); };
  const names = () => fs.readdirSync(dir).sort().map((name) => name.replace(/-1700000\d+/g, ''));
  assert.deepEqual([add(50).fewer, add(50, 0).fewer, names()], [false, false, ['host-n50.sealed', 'host-n50.sealed']], '沒寫過東西的和以前一模一樣');
  assert.equal(add(51, 3).fewer, false, '以前沒有這一段的當成 0');
  assert.equal(add(51, 2).fewer, true);
  assert.deepEqual(names(), ['held-host-n50.sealed', 'held-host-n50.sealed', 'held-host-n51-m3.sealed', 'host-n51-m2.sealed']);
  assert.deepEqual(files.heldTops('host').map((file: string) => /-m3-/.test(file)), [true]);
  files.release('host');
  assert.deepEqual(names(), ['host-n50.sealed', 'host-n50.sealed', 'host-n51-m2.sealed', 'host-n51-m3.sealed']);
  // 沒有這一段的舊面板：認不得，不刪也不當掉（刪掉全部備份時也留著，所以說明寫了要先更新回來）。
  const old = /^(?:held-(\d{13})-)?(host|pc)-n(\d{1,9})-(\d{13})\.sealed$/;
  assert.deepEqual(fs.readdirSync(dir).filter((name) => old.test(name)).length, 2);
  assert.deepEqual([files.clear(), fs.readdirSync(dir)], [0, []]);
});

test('只多了一個標記：搬進主機、每天的備份都帶著；主機上那一份不見了標記，舊的備份收起來，合併回去就回來', linux, async (t) => {
  const { o, books } = await moved(t, [D28]);
  await books.idle();
  await change(books, (db) => writeMark(db, 'TWSE:000011', 'long', { at: 1_800_000_000_000_000 }));
  o.store.note({ books: { ...o.store.data.books, fresh: true } });
  assert.ok((await o.run('books-merge', { to: 'host' })).result.done);
  o.clock.now += DAY + 1000;
  await o.helper.tick();
  const [name] = o.sealed().filter((one) => one.startsWith('host-') && one.includes('-m1-'));
  assert.ok(name, o.sealed().join());
  // 主機改用過舊的檔：查詢一樣多，標記沒了。
  await startOver(t, o, D28);
  fs.renameSync(o.sealedFile(name), o.sealedFile(name.replace(/-n\d+-/, '-n1-')));
  o.clock.now += DAY + 1000;
  await o.helper.tick();
  assert.ok(o.sealed().some((one) => one.startsWith('held-') && one.includes('-m1-')), o.sealed().join());
  await o.run('books-merge', { to: 'host', from: 'held' });
  assert.ok((await o.run('books-merge', { to: 'host', from: 'held', same: ['sinopac-S1'] })).result.done, o.state().books.todo?.error);
  await o.helper.tick();
  // 換一個時間：和變少的那一份同一毫秒的話，分不出哪一份比較新。
  o.clock.now += 1000;
  assert.ok((await o.run('back-up-books')).ok);
  const last = o.sealed().filter((one) => one.startsWith('host-')).sort((a, b) => Number(b.match(/(\d+)\.sealed$/)![1]) - Number(a.match(/(\d+)\.sealed$/)![1]))[0]!;
  assert.deepEqual([o.state().books.held.host, marked(o.sealedFile(last))], [0, ['TWSE:000011 long']]);
});

test('少一筆又多一筆、總數一樣：和上一份逐筆比，看得出變少；上一份打不開就只比筆數', linux, async (t) => {
  const { o } = await moved(t, [D28]);
  const [name] = o.sealed().filter((one) => one.startsWith('host-'));
  const base = join(tempDir(t), 'base');
  fs.copyFileSync(o.sealedFile(name!), base);
  /** 主機這次給的那一份：和一開始一樣，多標了這幾檔。 */
  const give = async (...symbols: string[]) => {
    const file = join(tempDir(t), 'give');
    fs.copyFileSync(base, file);
    const { db, save } = await openAccounting(file, { now: Date.now, key: KEY });
    for (const [i, symbol] of symbols.entries()) writeMark(db, `TWSE:${symbol}`, 'long', { at: 1_800_000_000_000_000 + i, newId: () => symbol });
    save();
    db.close();
    o.net.fake = (asked, res) => { if (asked !== 'accounting-backup') return false; res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(file).size }); res.end(fs.readFileSync(file)); return true; };
    o.clock.now += 1000;
    const got = await o.run('back-up-books');
    assert.ok(got.ok, got.error);
    return got.result.fewer;
  };
  assert.equal(await give('000011', '000012'), false);
  assert.equal(await give('000011', '000013'), true, '000012 不見了');
  assert.ok(o.sealed().some((one) => one.startsWith('held-') && marked(o.sealedFile(one)).includes('TWSE:000012 long')));
  assert.equal(await give('000011', '000013', '000014'), false);
  const last = o.sealed().find((one) => one.startsWith('host-') && one.includes('-m3-'))!;
  fs.writeFileSync(o.sealedFile(last), 'x');
  assert.equal(await give('000011', '000013', '000014'), false);
});

test('主機的帳務比這台電腦新：每天的備份不算成功、舊的一份都不刪，畫面說先更新這台電腦', linux, async (t) => {
  const { o } = await moved(t, [D28]);
  const before = o.sealed();
  const newer = join(tempDir(t), 'newer');
  fs.copyFileSync(o.sealedFile(before.find((name) => name.startsWith('host-'))!), newer);
  await makeNewer(newer);
  o.net.fake = (asked, res) => { if (asked !== 'accounting-backup') return false; res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(newer).size }); res.end(fs.readFileSync(newer)); return true; };
  const got = await o.run('back-up-books');
  assert.deepEqual([got.ok, got.code, got.error], [false, 'tooNew', '這份帳務是比較新的版本做的，沒有動。先更新這台電腦']);
  assert.deepEqual(o.sealed(), before);
});

test('收起來的備份比主機新：合併回去時說先更新主機，卡片和檔都留著，主機一筆都沒動', linux, async (t) => {
  const { o } = await moved(t, [D28]);
  await startOver(t, o, D29);
  const [kept] = o.sealed().filter((name) => name.startsWith('host-'));
  await makeNewer(o.sealedFile(kept!));
  for (const extra of o.sealed().filter((name) => !name.endsWith('.sealed'))) fs.rmSync(o.sealedFile(extra), { recursive: true });
  fs.renameSync(o.sealedFile(kept!), o.sealedFile(kept!.replace(/-n\d+-/, '-n999-')));
  o.clock.now += DAY + 1000;
  await o.helper.tick();
  assert.equal(o.state().books.held.host, 1);
  const ui = screen(o);
  await ui.card('處理');
  await ui.next('合併回去');
  await ui.next('開始合併');
  assert.deepEqual([o.state().books.todo.code, o.state().books.todo.error, o.state().books.held.host], ['tooNew', '這份帳務是比較新的版本做的，沒有動。先更新主機', 1]);
  assert.match(JSON.stringify(ui.host()), /先更新主機/);
  assert.deepEqual([await onHost(t, o), o.power.want], [[D29], 'on']);
});
