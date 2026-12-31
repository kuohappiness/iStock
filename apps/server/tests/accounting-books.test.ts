// 收集那邊替交易分析做的（docs/tasks/trade-analysis.md 第 3 段第 3 個 PR）：檔開著時順便讀好、存使用者寫的。真的資料庫、假的券商。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { writeMark, writeReceived } from '@istock/accounting';
import type { TradingFacts, UserEdit } from '@istock/accounting';
import { saveAccount } from '../src/accounting/accounts.ts';
import { FILE_KEY } from '../src/accounting/file-key.ts';
import { tempDir } from './harness.ts';
import { change, collected, confirmed } from './support/books-kit.ts';
import type { Books } from './support/books-kit.ts';
import { at, collectKit } from './support/collect-kit.ts';

const factsOf = (s: Books) => { const view = s.books().view(); return view?.books && JSON.parse(new TextDecoder().decode(view.books.bytes)) as TradingFacts; };
const mark = (instrument: string, value: 'long' | 'trade' | null = 'long'): UserEdit => ({ op: 'mark', instrument, mark: value });
const marks = (s: Books) => s.query('SELECT instrument, mark FROM v_holding_mark ORDER BY instrument');

test('收集完、伺服器剛開、按「更新」之後，帳務已經讀好在記憶體裡；還沒確認、刪掉了就沒有', async (t) => {
  const s = await collectKit(t);
  let told = 0;
  assert.deepEqual(s.books().view(), { books: undefined });
  s.books().onChange(() => { told++; });
  await collected(s, '2026-12-28');
  const first = s.books().view()!.books!;
  assert.ok(told > 0);
  assert.deepEqual(first.accounts.map((a) => [a.account, a.source, a.at !== null]), [['sinopac-S1', 'sinopac', true]]);
  assert.deepEqual(factsOf(s)!.accounts, [{ ...first.accounts[0], at: null }], '時間不在算的那一份裡');
  assert.ok(factsOf(s)!.openLots.length > 0);
  await s.restart();
  assert.equal(s.books().view()!.books, undefined, '還沒打開過');
  await s.tick();
  assert.deepEqual(factsOf(s)!.openLots, JSON.parse(new TextDecoder().decode(first.bytes)).openLots);
  const before = s.books().view()!.books!;
  s.holdings().refresh();
  await s.idle();
  const after = s.books().view()!.books!;
  assert.notEqual(after, before, '按「更新」也重讀');
  assert.ok(Buffer.from(after.bytes).equals(Buffer.from(before.bytes)), '內容沒變的位元組也一樣：不用重算');

  // 換了一台、還沒確認是哪個帳戶：不給；確認之後自己補讀。
  await s.vault.set('sinopac-accounting.database', 'someone-else');
  assert.equal(s.books().view(), undefined);
  await assert.rejects(s.books().write(mark('TWSE:000011')), /不知道帳務是哪個帳戶/);
  await saveAccount(s.vault, 'sinopac-S1', undefined);
  // 每天的收集關著：不是靠它順便讀的。
  await s.call('accounting-auto', { on: false });
  await confirmed(s);
  assert.deepEqual(s.books().view(), { books: undefined }, '照舊的對照讀的不拿出來');
  await s.tick();
  assert.deepEqual(s.books().view()!.books!.accounts.map((a) => a.account), ['sinopac-S1']);

  await s.call('accounting-delete', { sure: true });
  assert.equal(s.books().view()?.books, undefined);
  await assert.rejects(s.books().write(mark('TWSE:000011')), /沒有帳務|不知道/);
  assert.equal(existsSync(s.dbFile), false, '存設定不會又生出一份空的');
});

test('存設定：寫進去、存到硬碟、view 換成新的才回來；沒看過的標的與帳戶不寫；同一檔寫在別的市場底下的一起拿掉', async (t) => {
  const s = await collected(await collectKit(t), '2026-12-28');
  const [id, second] = [...new Set(factsOf(s)!.openLots.map((o) => o.instrument))] as [string, string];
  const code = id.slice(id.indexOf(':'));
  const other = `${id.startsWith('TWSE') ? 'TPEX' : 'TWSE'}${code}`;
  await change(s, (db) => { for (const old of [other, `UNKNOWN${code}`]) writeMark(db, old, 'trade', { at: 1 }); writeReceived(db, { account: 'sinopac-S1', instrument: other, exDay: '2026-07-01' }, 5, { at: 1 }); });
  await s.restart();
  await s.tick();
  assert.equal(marks(s).length, 2);
  const { write } = s.books();
  assert.equal(await write(mark(id)), 'ok');
  assert.deepEqual(factsOf(s)!.marks, [{ instrument: id, mark: 'long' }]);
  assert.deepEqual(marks(s), [`${id} long`], '已經存到硬碟');
  assert.equal(await write(mark('TWSE:000099')), 'unknownInstrument');
  for (const account of ['sinopac-S9', 'sinopac-F1']) assert.equal(await write({ op: 'feePlans', account, plans: [] }), 'unknownAccount', '只有證券帳戶有手續費折扣');
  assert.equal(await write({ op: 'received', account: 'sinopac-S9', instrument: id, exDay: '2026-07-01', amount: 1 }), 'unknownAccount');
  assert.equal(await write({ op: 'received', account: 'sinopac-S1', instrument: second, exDay: '2026-07-01', amount: 100 }), 'ok');
  assert.equal(await write({ op: 'received', account: 'sinopac-S1', instrument: id, exDay: '2026-07-01', amount: null }), 'ok');
  assert.deepEqual(factsOf(s)!.received, [{ account: 'sinopac-S1', instrument: second, day: '2026-07-01', amount: 100 }], '拿掉的，以前寫在別的市場底下的也不見');
  const plan = { from: '2026-01-01', discount: 0.6, minFee: 1, basis: 'auto' } as const;
  assert.equal(await write({ op: 'feePlans', account: 'sinopac-S1', plans: [plan] }), 'ok');
  assert.deepEqual(s.books().view()!.books!.feePlans, [{ account: 'sinopac-S1', ...plan }]);
  assert.equal(await write(mark(id, null)), 'ok');
  assert.deepEqual(marks(s), []);
  // 關掉再開還在；檔裡只有拿掉的與最後的。
  await s.restart();
  await s.tick();
  assert.deepEqual([factsOf(s)!.marks, factsOf(s)!.received.length, factsOf(s)!.feePlans.length], [[], 1, 1]);
  assert.doesNotMatch(s.logs.join(), new RegExp(code.slice(1)));
});

test('收集正開著檔時存設定：寫進那一份，不等收集完、也不另外開檔；匯出的等它做完', async (t) => {
  const s = await collected(await collectKit(t), '2026-12-28');
  const id = factsOf(s)!.openLots[0]!.instrument;
  let letGo = (): void => {};
  const stuck = new Promise<void>((resolve) => { letGo = resolve; });
  let reached = (): void => {};
  const asked = new Promise<void>((resolve) => { reached = resolve; });
  // 查完一種、要查下一種以前停住。
  s.options.sleep = async () => { if (!s.asked().length) return; reached(); await stuck; };
  await s.restart();
  s.fake.requests.length = 0;
  s.clock.now = at('2026-12-29T20:00');
  const collecting = s.tick();
  await asked;
  assert.equal(await s.books().write(mark(id)), 'ok');
  assert.equal((await s.status()).running !== undefined, true, '收集還沒做完');
  assert.deepEqual(factsOf(s)!.marks, [{ instrument: id, mark: 'long' }]);
  letGo();
  await collecting;
  assert.deepEqual([marks(s), factsOf(s)!.marks.length], [[`${id} long`], 1]);
  assert.ok(factsOf(s)!.covered.some((c) => c.day === '2026-12-29'), '收集的也在');

  // 收集被停在中間：那時不知道有哪些帳戶，留著上一份，不能當成沒有帳務；下次看時間時補讀。
  s.clock.now = at('2026-12-30T20:00');
  s.fake.requests.length = 0;
  let stop = (): void => {};
  const middle = new Promise<void>((resolve) => { stop = resolve; });
  s.options.sleep = async (_ms, signal) => { if (!s.asked().length || signal.aborted) return; stop(); await new Promise((resolve) => { signal.addEventListener('abort', resolve, { once: true }); }); };
  await s.restart();
  await s.books().read();
  const cut = s.tick();
  await middle;
  const last = s.books().view()!.books!;
  let gone = false;
  s.books().onChange(() => { gone ||= !s.books().view()?.books; });
  await s.call('accounting-auto', { on: false });
  await cut;
  assert.deepEqual([gone, s.books().view()!.books], [false, last]);
  await s.tick();
  assert.notEqual(s.books().view()!.books, last, '補讀了');

  const slow = s.call('accounting-export', { dir: tempDir(t), csv: false }).catch(() => 'refused');
  const [, wrote] = await Promise.all([slow, s.books().write(mark(id, null))]);
  assert.equal(wrote, 'ok');
  assert.deepEqual(marks(s), []);
});

test('「更新」收尾、檔正要關掉時存設定：回 ok 的時候，手上的已經是新的', async (t) => {
  const s = await collected(await collectKit(t), '2026-12-28');
  const id = factsOf(s)!.openLots[0]!.instrument;
  const before = s.books().view()!.books;
  let wrote: Promise<string> | undefined;
  let problem = false;
  s.books().onChange(() => { problem ||= s.books().view()?.problem !== undefined; });
  // 「更新」剛讀完、還沒關檔的那一刻。
  s.books().onChange(() => { if (!wrote && s.books().view()?.books !== before) wrote = s.books().write(mark(id)); });
  s.holdings().refresh();
  await s.idle();
  assert.equal(await wrote, 'ok');
  assert.equal(problem, false, '剛好在關檔，不是打不開');
  assert.deepEqual([factsOf(s)!.marks, marks(s)], [[{ instrument: id, mark: 'long' }], [`${id} long`]]);
});

test('檔打得開、給交易分析的那一份讀不出來：說打不開，不當成沒有帳務；過幾分鐘才再試', async (t) => {
  const s = await collected(await collectKit(t), '2026-12-28');
  await change(s, (db) => { db.exec('ALTER TABLE fee_plan RENAME COLUMN basis TO broken'); });
  await s.restart();
  const failed = () => s.logs.filter((l) => l.includes('books-failed')).length;
  for (let i = 0; i < 3; i++) await s.tick();
  assert.deepEqual([s.books().view(), failed()], [{ books: undefined, problem: 'database' }, 1]);
  s.clock.now += 6 * 60_000;
  await s.tick();
  assert.equal(failed(), 2);

  // 「更新」開著檔的時候不另外開一份：兩份都存會互相蓋掉。
  s.fake.hang.add('/api/v1/portfolio/position_unit');
  s.fake.requests.length = 0;
  s.holdings().refresh();
  while (!s.asked().length) await new Promise((r) => setTimeout(r, 5));
  // 這時存設定：寫進去了就回，不為了等讀得出來一直重寫。
  assert.equal(await s.books().write(mark('TWSE:000011')), 'unknownInstrument');
  const id = String(s.query('SELECT instrument FROM v_open_lot')[0]);
  assert.equal(await s.books().write(mark(id)), 'ok');
  assert.equal(failed(), 3);
  s.clock.now += 6 * 60_000;
  await s.tick();
  assert.equal(failed(), 3);
  await s.idle();
  await assert.rejects(s.books().read(), /讀不出來/);

  // 讀得出來了：不再說打不開。
  await change(s, (db) => { db.exec('ALTER TABLE fee_plan RENAME COLUMN broken TO basis'); });
  s.clock.now += 6 * 60_000;
  await s.tick();
  assert.deepEqual([s.books().view()!.problem, factsOf(s)!.openLots.length > 0], [undefined, true]);
});

test('檔有一次打不開（按「更新」、收集的時候都算）：過幾分鐘自己再試，好了就不再說打不開', async (t) => {
  const s = await collected(await collectKit(t), '2026-12-28');
  await s.call('accounting-auto', { on: false });
  const key = s.vault.get(FILE_KEY)!;
  const broken = async () => { await s.vault.set(FILE_KEY, Buffer.alloc(32, 1).toString('base64')); s.clock.now += 10 * 60_000; };
  const problem = () => s.books().view()!.problem;
  await broken();
  s.holdings().refresh();
  await s.idle();
  assert.equal(problem(), 'database');
  await s.vault.set(FILE_KEY, key);
  await s.tick();
  assert.equal(problem(), 'database', '不是每次看時間都重開');
  s.clock.now += 6 * 60_000;
  await s.tick();
  assert.deepEqual([problem(), s.holdings().view()!.problem, !!factsOf(s)], [undefined, undefined, true]);

  await s.call('accounting-auto', { on: true });
  await broken();
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  assert.equal(problem(), 'database');
  await s.vault.set(FILE_KEY, key);
  await s.call('accounting-auto', { on: false });
  // analysis-status 自己會再試，不用等。
  await s.books().read();
  assert.equal(problem(), undefined);
});

test('還沒有帳務檔時鑰匙有一次存不進去：檔還是沒有，就不再說打不開；開機時打不開、別的指令開成功了：馬上補讀，不當成沒有帳務', async (t) => {
  const empty = await collectKit(t);
  await empty.on();
  await empty.call('accounting-auto', { on: false });
  const set = empty.vault.set;
  empty.vault.set = async (name, value) => { if (name === FILE_KEY) throw new Error('保管處沒開'); return set.call(empty.vault, name, value); };
  empty.holdings().refresh();
  await empty.idle();
  assert.equal(empty.books().view()!.problem, 'database');
  empty.vault.set = set;
  empty.clock.now += 6 * 60_000;
  await empty.tick();
  assert.deepEqual(empty.books().view(), { books: undefined });

  const s = await collected(await collectKit(t), '2026-12-28');
  await s.call('accounting-auto', { on: false });
  const key = s.vault.get(FILE_KEY)!;
  await s.vault.set(FILE_KEY, Buffer.alloc(32, 1).toString('base64'));
  await s.restart();
  await s.tick();
  assert.equal(s.books().view()!.problem, 'database');
  await s.vault.set(FILE_KEY, key);
  await s.call('accounting-export', { dir: tempDir(t), csv: false });
  await s.tick();
  assert.deepEqual([s.books().view()!.problem, !!factsOf(s)], [undefined, true]);
});
