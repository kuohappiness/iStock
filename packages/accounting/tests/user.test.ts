// 使用者自己寫的（docs/tasks/trade-analysis.md 3.7、AC-T-10）：只增不改、看最新的；兩份合併兩個方向都一樣，拿掉的不回來；少一筆看得出來。
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { checkEdit, countWritten, exportDatabase, exportSealed, importDatabase, lacking, openAccounting, openReadOnly, rebuild, recordSymbol, setCheckState, summarize, USER_TABLES, writeEdit, writeFeePlans, writeMark, writeReceived } from '../src/index.ts';
import type { FeePlanRow, UserEdit } from '../src/index.ts';
import { all, at, NOW, open, openLot, position, positionsRound, record, tempDir } from './support/kit.ts';

const KEY = Buffer.alloc(32, 7);
const T = at('2026-03-02');
const DIVIDEND = { account: 'acct-1', instrument: 'TWSE:000011', exDay: '2026-01-15' };
const plan = (from: string, discount: number, minFee = 20): FeePlanRow => ({ from, discount, minFee, basis: 'auto' });
const marks = (db: DatabaseSync) => all(db, 'SELECT instrument, mark FROM v_holding_mark ORDER BY instrument').map((r) => Object.values(r).join(' '));
const received = (db: DatabaseSync) => all(db, 'SELECT instrument, ex_day, amount FROM v_dividend_received ORDER BY 1, 2').map((r) => Object.values(r).join(' '));
const plans = (db: DatabaseSync) => all(db, 'SELECT account, from_day, discount, min_fee, basis FROM v_fee_plan ORDER BY 1, 2').map((r) => Object.values(r).join(' '));
const current = (db: DatabaseSync) => [marks(db), received(db), plans(db), all(db, 'SELECT * FROM check_state ORDER BY item_id')];
/** 匯出 from 再匯進 to。 */
async function send(from: DatabaseSync, to: DatabaseSync) {
  const path = join(tempDir(), 'sent.sqlite');
  exportDatabase(from, path);
  return importDatabase(to, path, { now: NOW });
}
/** 有同一次查詢的兩份：認得出是同一個帳戶。 */
async function pair(fill?: (db: DatabaseSync) => void): Promise<[DatabaseSync, DatabaseSync]> {
  const [a, b] = [await open(), await open()];
  record(a, { query: 'balance', fetchedAt: T, rows: [{ a: 1 }] });
  fill?.(a);
  rebuild(a);
  await send(a, b);
  return [a, b];
}

test('改一次、拿掉一次都是多一列；看最新的那一列；和現在一樣的不寫', async () => {
  const db = await open();
  assert.ok(writeMark(db, 'TWSE:000011', 'long', { at: T }));
  assert.ok(!writeMark(db, 'TWSE:000011', 'long', { at: T + 5 }));
  assert.ok(!writeMark(db, 'TWSE:000012', null, { at: T }), '本來就沒有的不用拿掉');
  writeMark(db, 'TWSE:000011', 'trade', { at: T + 10 });
  writeMark(db, 'TPEX:000013', 'long', { at: T });
  assert.deepEqual(marks(db), ['TPEX:000013 long', 'TWSE:000011 trade']);
  // 時鐘往回跑：看過舊的之後才改的，一定算比較新。
  writeMark(db, 'TWSE:000011', null, { at: T - 1000 });
  assert.deepEqual([marks(db), countWritten(db)], [['TPEX:000013 long'], 4]);
  writeReceived(db, DIVIDEND, 1234.5, { at: T });
  writeReceived(db, { ...DIVIDEND, exDay: '2025-01-15' }, 0, { at: T });
  assert.deepEqual(received(db), ['TWSE:000011 2025-01-15 0', 'TWSE:000011 2026-01-15 1234.5'], '實收 0 元和沒填不一樣');
  writeReceived(db, DIVIDEND, null, { at: T });
  assert.deepEqual(received(db), ['TWSE:000011 2025-01-15 0']);
  // 折扣整份換掉：沒列出來的拿掉，沒變的不寫。
  assert.ok(writeFeePlans(db, 'acct-1', [plan('2025-01-01', 0.6), plan('2026-01-01', 0.28)], { at: T }));
  writeFeePlans(db, 'acct-2', [plan('2025-01-01', 1)], { at: T });
  const before = countWritten(db);
  assert.ok(writeFeePlans(db, 'acct-1', [plan('2026-01-01', 0.28), plan('2026-02-01', 0.28, 1)], { at: T + 1 }));
  assert.equal(countWritten(db), before + 2);
  assert.deepEqual(plans(db), ['acct-1 2026-01-01 0.28 20 auto', 'acct-1 2026-02-01 0.28 1 auto', 'acct-2 2025-01-01 1 20 auto']);
  assert.ok(!writeFeePlans(db, 'acct-1', [plan('2026-02-01', 0.28, 1), plan('2026-01-01', 0.28)], { at: T + 2 }));
  // 重算不碰。
  const all3 = current(db);
  rebuild(db);
  assert.deepEqual(current(db), all3);
});

test('看不懂的內容不寫，錯誤不帶內容', async () => {
  const db = await open();
  const bad: (() => unknown)[] = [
    () => writeMark(db, '', 'long', { at: T }), () => writeMark(db, '虛構', 'long', { at: T }), () => writeMark(db, 'TWSE:000011', 'x' as 'long', { at: T }), () => writeMark(db, 'TWSE:000011', 'long', { at: 0 }),
    ...[-1, NaN, Infinity, 1e13].map((n) => () => writeReceived(db, DIVIDEND, n, { at: T })), () => writeReceived(db, { ...DIVIDEND, exDay: '2026-02-30' }, 1, { at: T }),
    ...[0, -0.1, 1.01, NaN].map((n) => () => writeFeePlans(db, 'acct-1', [plan('2026-01-01', n)], { at: T })), () => writeFeePlans(db, 'acct-1', [plan('2026-01-01', 0.5), plan('2026-01-01', 0.6)], { at: T }), () => writeFeePlans(db, 'acct-1', [plan('2026-01-01', 0.5, -1)], { at: T }), () => writeFeePlans(db, 'acct-1', [{ ...plan('2026-01-01', 0.5), basis: 'x' as 'net' }], { at: T }),
  ];
  for (const write of bad) assert.throws(write, (e: unknown) => e instanceof TypeError && e.message === '使用者寫的內容不對');
  assert.equal(countWritten(db), 0);
});

test('三張表改、刪、換掉都被擋', async () => {
  const db = await open();
  writeMark(db, 'TWSE:000011', 'long', { at: T });
  writeReceived(db, DIVIDEND, 1, { at: T });
  writeFeePlans(db, 'acct-1', [plan('2026-01-01', 0.6)], { at: T });
  for (const table of USER_TABLES) for (const sql of [`UPDATE ${table} SET written_at = 1`, `DELETE FROM ${table}`, `INSERT OR REPLACE INTO ${table} SELECT * FROM ${table}`]) assert.throws(() => db.exec(sql), /only grows/, sql);
});

test('兩邊都改過：兩個方向合併的結果一樣，比較晚的算數；拿掉的不會跑回來；再匯入一次什麼都沒加', async () => {
  const [a, b] = await pair((db) => {
    for (const symbol of ['000011', '000012', '000013']) writeMark(db, `TWSE:${symbol}`, 'long', { at: T });
    writeReceived(db, DIVIDEND, 100, { at: T });
    writeFeePlans(db, 'acct-1', [plan('2025-01-01', 0.6), plan('2026-01-01', 0.5)], { at: T });
    setCheckState(db, 'item', { handled: false, at: T });
  });
  const old = join(tempDir(), 'old.sqlite');
  exportDatabase(a, old);
  // 同一檔兩邊改成不同的；一邊拿掉、一邊改；一邊拿掉、另一邊沒動。
  writeMark(a, 'TWSE:000011', 'trade', { at: T + 10 });
  writeMark(b, 'TWSE:000011', null, { at: T + 20 });
  writeMark(a, 'TWSE:000012', null, { at: T + 10 });
  writeMark(b, 'TWSE:000012', 'trade', { at: T + 5 });
  writeMark(a, 'TWSE:000013', null, { at: T + 10 });
  writeReceived(b, DIVIDEND, 90.5, { at: T + 10 });
  writeFeePlans(a, 'acct-1', [plan('2026-01-01', 0.4)], { at: T + 10 });
  writeFeePlans(b, 'acct-1', [plan('2025-01-01', 0.6), plan('2026-01-01', 0.3)], { at: T + 20 });
  // 時間一樣：照固定的順序挑，不看誰先誰後。
  setCheckState(a, 'item', { handled: true, note: '甲', at: T + 1 });
  setCheckState(b, 'item', { handled: true, note: '乙', at: T + 1 });
  const got = await send(a, b);
  assert.deepEqual([got.fetches, got.rows, got.symbols], [0, 0, 0]);
  assert.ok(got.marks >= 5);
  await send(b, a);
  assert.deepEqual(current(a), current(b));
  assert.deepEqual(current(a).slice(0, 3), [[], ['TWSE:000011 2026-01-15 90.5'], ['acct-1 2026-01-01 0.3 20 auto']]);
  assert.equal(summarize(a).digest, summarize(b).digest);
  for (const [from, to] of [[a, b], [b, a]] as const) assert.deepEqual(await send(from, to), { fetches: 0, rows: 0, symbols: 0, marks: 0 });
  // 拿掉以前匯出的那一份再匯進來，也不會回來。
  assert.equal((await importDatabase(a, old, { now: NOW })).marks, 0);
  assert.deepEqual(marks(a), []);
  // 拿掉之後又標：照新的。
  writeMark(b, 'TWSE:000013', 'long', { at: T + 30 });
  await send(b, a);
  assert.deepEqual(marks(a), ['TWSE:000013 long']);
});

test('兩邊在同一微秒寫：看編號，兩台算出來一樣', async () => {
  const [a, b] = await pair();
  writeMark(a, 'TWSE:000011', 'long', { at: T, newId: () => 'b' });
  writeMark(b, 'TWSE:000011', 'trade', { at: T, newId: () => 'a' });
  await send(a, b);
  await send(b, a);
  assert.deepEqual([marks(a), marks(b)], [['TWSE:000011 long'], ['TWSE:000011 long']]);
});

test('只多了使用者寫的一筆、只多了代號資料：寫以前會先叫（才會備份、才會存），加密的檔關掉再打開還在', async () => {
  const writes: Record<string, (db: DatabaseSync) => unknown> = {
    holding_mark: (db) => writeMark(db, 'TWSE:000011', 'long', { at: T }), dividend_received: (db) => writeReceived(db, DIVIDEND, 1, { at: T }), fee_plan: (db) => writeFeePlans(db, 'acct-1', [plan('2026-01-01', 0.6)], { at: T }),
    check_state: (db) => setCheckState(db, 'x', { handled: true, at: T }), symbol_fact: (db) => recordSymbol(db, { source: 'sinopac', symbol: '9101', venue: 'TWSE', name: '虛構', currency: 'TWD', priceDecimals: 2, quantityDecimals: 0, multiplier: 1, observedDay: '2026-03-02', observedAt: T }),
  };
  for (const [table, write] of Object.entries(writes)) {
    const [source] = await pair();
    const path = join(tempDir(), 'accounting.sqlite');
    const target = await openAccounting(path, { now: NOW, key: KEY });
    const sent = join(tempDir(), 'sent');
    exportSealed(source, sent, KEY);
    await importDatabase(target.db, sent, { now: NOW, key: KEY });
    target.save();
    write(source);
    exportSealed(source, `${sent}.2`, KEY);
    let called = 0;
    const got = await importDatabase(target.db, `${sent}.2`, { now: NOW, key: KEY, beforeWrite: () => { called++; } });
    assert.deepEqual([called, got.fetches, got.symbols, got.marks], [1, 0, Number(table === 'symbol_fact'), Number(table !== 'symbol_fact')], table);
    await importDatabase(target.db, `${sent}.2`, { now: NOW, key: KEY, beforeWrite: () => { called++; } });
    assert.equal(called, 1, '沒有東西要加就不叫');
    target.save();
    target.db.close();
    const after = openReadOnly(path, undefined, KEY);
    assert.equal(all(after, `SELECT COUNT(*) AS n FROM ${table}`)[0]!.n, 1, table);
    assert.equal(summarize(after).digest, summarize(source).digest);
    after.close();
    assert.deepEqual(readdirSync(dirname(path)).sort(), ['accounting.sqlite', 'accounting.sqlite.last-good']);
  }
});

test('少了任何一列都算得出來，核對的雜湊也不同；比這裡舊的處理狀態不算少', async () => {
  const [a, b] = await pair();
  assert.deepEqual(lacking(b, a), { fetches: [], symbols: 0, marks: 0 });
  const same = summarize(a).digest;
  writeMark(a, 'TWSE:000011', 'long', { at: T });
  writeMark(a, 'TWSE:000011', null, { at: T + 1 });
  assert.deepEqual(marks(a), marks(b), '現在算數的一樣，還是少了兩列');
  assert.equal(lacking(b, a).marks, 2);
  assert.notEqual(summarize(a).digest, same);
  setCheckState(a, 'x', { handled: true, at: T });
  setCheckState(b, 'x', { handled: false, at: T + 1 });
  assert.deepEqual([lacking(b, a).marks, lacking(a, b).marks], [2, 1]);
  record(a, { query: 'balance', fetchedAt: T + 5, rows: [{ a: 2 }] });
  assert.equal(lacking(b, a).fetches.length, 1);
});

test('畫面送來的一次修改：寫法不對的是 undefined，多的欄位丟掉', () => {
  const received = { op: 'received', ...DIVIDEND, amount: 0 };
  const plans = { op: 'feePlans', account: 'acct-1', plans: [plan('2026-01-01', 0.6), plan('2026-02-01', 1, 0)] };
  for (const good of [{ op: 'mark', instrument: 'TWSE:000011', mark: 'long' }, { op: 'mark', instrument: 'UNKNOWN:000011', mark: null }, received, { ...received, amount: null }, plans, { ...plans, plans: [] }]) assert.deepEqual(checkEdit({ ...good, more: 1 }), good);
  assert.deepEqual(checkEdit({ ...plans, plans: [{ ...plan('2026-01-01', 0.6), more: 1 }] }), { ...plans, plans: [plan('2026-01-01', 0.6)] });
  const bad: unknown[] = [
    undefined, null, 'mark', 5, [], {}, { op: 'other' },
    ...[{ mark: 'hold' }, { mark: undefined }, { instrument: '' }, { instrument: '有 空格' }, { instrument: 5 }, { instrument: 'x'.repeat(65) }].map((over) => ({ op: 'mark', instrument: 'TWSE:000011', mark: 'long', ...over })),
    ...[{ amount: -1 }, { amount: '5' }, { amount: NaN }, { amount: Infinity }, { amount: undefined }, { exDay: '2026-02-30' }, { exDay: 5 }, { account: null }, { instrument: undefined }].map((over) => ({ ...received, ...over })),
    ...[{ account: '' }, { plans: undefined }, { plans: {} }, { plans: [null] }, { plans: [plan('2026-01-01', 0.6), plan('2026-01-01', 0.5)] }, { plans: Array.from({ length: 101 }, (_, i) => plan(new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10), 0.6)) }].map((over) => ({ ...plans, ...over })),
    ...[{ discount: 0 }, { discount: 1.1 }, { discount: '0.6' }, { minFee: -1 }, { minFee: null }, { from: '2026-13-01' }, { from: undefined }, { basis: 'half' }].map((over) => ({ ...plans, plans: [{ ...plan('2026-01-01', 0.6), ...over }] })),
  ];
  for (const one of bad) assert.equal(checkEdit(one), undefined, JSON.stringify(one));
});

test('寫一次修改：沒看過的標的、這台沒有的帳戶不寫；同一檔以前寫在別的市場底下的一起拿掉，拿掉的不用看過', async () => {
  const db = await open();
  // 沒有商品資料，找不到市場：UNKNOWN。
  positionsRound(db, '2026-03-04', [position({ code: '000011' })], [[openLot({ code: '000011' })]]);
  rebuild(db);
  const mine = 'UNKNOWN:000011';
  let clock = T;
  const write = (edit: UserEdit) => writeEdit(db, edit, ['acct-1'], { at: ++clock });
  const key = { account: 'acct-1', instrument: mine, exDay: '2026-01-15' };
  assert.equal(write({ op: 'mark', instrument: 'TWSE:000012', mark: 'long' }), 'unknownInstrument');
  assert.equal(write({ op: 'received', ...key, instrument: 'TWSE:000012', amount: 5 }), 'unknownInstrument');
  assert.equal(write({ op: 'received', ...key, account: 'acct-2', amount: 5 }), 'unknownAccount');
  assert.equal(write({ op: 'feePlans', account: 'acct-2', plans: [plan('2026-01-01', 0.6)] }), 'unknownAccount');
  assert.equal(countWritten(db), 0, '不對的一筆都沒寫');

  for (const venue of ['TWSE', 'TPEX', 'US']) {
    writeMark(db, `${venue}:000011`, 'trade', { at: ++clock });
    writeReceived(db, { ...key, instrument: `${venue}:000011` }, 7, { at: ++clock });
  }
  writeReceived(db, { ...key, instrument: 'TWSE:000011', exDay: '2026-02-15' }, 8, { at: ++clock });
  assert.equal(write({ op: 'mark', instrument: mine, mark: 'long' }), 'ok');
  assert.equal(write({ op: 'received', ...key, amount: 5 }), 'ok');
  assert.deepEqual(marks(db), [`${mine} long`, 'US:000011 trade'].sort(), '美股的同一個代號是另一檔');
  assert.deepEqual(received(db), ['TWSE:000011 2026-02-15 8', `${mine} 2026-01-15 5`, 'US:000011 2026-01-15 7'].sort(), '別次的股利不動');
  // 拿掉的：現在帳務裡是 UNKNOWN，寫的時候是 TWSE，照樣拿得掉。
  assert.equal(write({ op: 'mark', instrument: 'TWSE:000011', mark: null }), 'ok');
  assert.equal(write({ op: 'received', ...key, instrument: 'TWSE:000011', amount: null }), 'ok');
  assert.deepEqual([marks(db), received(db)], [['US:000011 trade'], ['TWSE:000011 2026-02-15 8', 'US:000011 2026-01-15 7']]);
  assert.equal(write({ op: 'feePlans', account: 'acct-1', plans: [plan('2026-01-01', 0.6)] }), 'ok');
  assert.deepEqual(plans(db), ['acct-1 2026-01-01 0.6 20 auto']);
});
