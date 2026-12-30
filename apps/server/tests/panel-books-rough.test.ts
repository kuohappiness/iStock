// 帳務備份與合併不順的時候（tools/panel-host/books.mjs、flows.mjs、helper.mjs）：卡住、斷線、丟例外、合到一半。
// 看盤的接手與換回不能被帳務擋住，兩台不能同時開著，沒合成的說得出來、再按得了，舊的備份不能不見。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './harness.ts';
import { group, linux, running } from './manager-harness.ts';
import { collected } from './support/books-kit.ts';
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
  const add = (n: number) => { now += 1000; const part = files.part(); fs.writeFileSync(part, String(n)); return files.keep(part, 'host', n, true); };
  for (const n of [50, 51, 52]) add(n);
  const blocked = join(dir, 'held-host-n51-1700000002000.sealed');
  fs.mkdirSync(join(blocked, 'x'), { recursive: true });
  assert.throws(() => add(6));
  fs.rmSync(blocked, { recursive: true });
  assert.equal(add(7).fewer, true);
  for (const n of [8, 9, 10]) assert.equal(add(n).fewer, false);
  const read = (list: { file: string }[]) => list.map(({ file }) => fs.readFileSync(file, 'utf8'));
  assert.deepEqual([read(files.list('host', true)), read(files.list('host'))], [['52', '51', '50'], ['10', '9', '8']]);
  // 又變少一次：兩批各放最後那一份，先舊的。
  add(5);
  assert.deepEqual(read(files.heldTops('host').map((file: string) => ({ file }))), ['52', '10']);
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
  assert.equal(o.state().doing, 'back-up-books');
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
  assert.deepEqual(o.net.asked, ['in-use'], '別的都不看');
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
