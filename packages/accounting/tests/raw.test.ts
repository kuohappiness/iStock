// 原始層：不重複存（AC-1-3）、真帳號進不去（AC-1-4）、只增不改、參數擋錯。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { openAccounting, parseExact, recordFetch, recordSymbol } from '../src/index.ts';
import type { FetchInput, Identity, Json } from '../src/index.ts';
import { all, at, closedLot, fetchInput, IDENTITIES, NOW, open, position, record, sale, tempDir } from './support/kit.ts';

const D = '2026-03-04';
const count = (db: Parameters<typeof all>[0], table: string) => all(db, `SELECT COUNT(*) AS n FROM ${table}`)[0]!.n;

describe('AC-1-3 同樣的內容不重複存', () => {
  const ask = (db: Parameters<typeof record>[0], rows: Json[], time: string, more: Partial<FetchInput> = {}) => record(db, { query: 'positions', tradingDay: D, fetchedAt: at(D, time), rows, ...more });
  test('查兩次一樣：fetch 多一列、寫和哪一次相同，raw_row 不增加；第三次指到最早那次', async () => {
    const db = await open();
    const rows = [position(), position({ id: 1, code: '9102' })];
    const first = ask(db, rows, '20:30');
    const second = ask(db, rows, '20:40');
    const third = ask(db, rows, '20:50');
    assert.deepEqual([first.stored, second.stored, third.stored], ['rows', 'same', 'same']);
    assert.equal(count(db, 'raw_row'), 2);
    assert.deepEqual(all(db, 'SELECT id, same_as, row_count FROM fetch ORDER BY fetched_at'), [{ id: first.id, same_as: null, row_count: 2 }, { id: second.id, same_as: first.id, row_count: 2 }, { id: third.id, same_as: first.id, row_count: 2 }]);
  });
  test('差一筆就整份再存；改回來也再存一份（只和上一次比）', async () => {
    const db = await open();
    ask(db, [position(), position({ id: 1, code: '9102' })], '20:30');
    assert.equal(ask(db, [position(), position({ id: 1, code: '9102', quantity: 2000 })], '20:40').stored, 'rows');
    assert.equal(ask(db, [position(), position({ id: 1, code: '9102' })], '20:50').stored, 'rows');
    assert.equal(count(db, 'raw_row'), 6);
  });
  test('上一次是照查的時間，不是照存的次序：比較晚存進來的舊查詢不拿來比', async () => {
    const db = await open();
    for (const [time, a] of [['20:50', 1], ['20:30', 2]] as const) record(db, { query: 'balance', fetchedAt: at(D, time), rows: [{ a }] });
    assert.equal(record(db, { query: 'balance', fetchedAt: at(D, '20:55'), rows: [{ a: 1 }] }).stored, 'same');
  });
  test('條件不一樣的不算同一次：期間、明細屬於哪一筆；失敗的那次不拿來比', async () => {
    const db = await open();
    const list = record(db, { query: 'realized', from: D, to: D, fetchedAt: at(D), rows: [sale(), sale({ id: 1 })] });
    assert.equal(record(db, { query: 'realized', from: '2026-03-03', to: D, fetchedAt: at(D, '20:31'), rows: [sale(), sale({ id: 1 })] }).stored, 'rows');
    for (const seq of [0, 1]) assert.equal(record(db, { query: 'realized_lots', parent: { fetch: list.id, seq }, fetchedAt: at(D, '20:32'), rows: [closedLot()] }).stored, 'rows');
    assert.equal(record(db, { query: 'realized', from: D, to: D, fetchedAt: at(D, '20:33'), error: 'HTTP_500' }).stored, 'failed');
    assert.equal(record(db, { query: 'realized', from: D, to: D, fetchedAt: at(D, '20:34'), rows: [sale(), sale({ id: 1 })] }).stored, 'same');
  });
  test('空的也記一列；不認得的欄位、欄位的順序與 null 照原樣存', async () => {
    const db = await open();
    assert.equal(ask(db, [], '20:30').stored, 'rows');
    const odd = { z_new: { b: [1, null, 'x'] }, a: 0.1, note: '' };
    ask(db, [odd], '20:40');
    assert.equal(all(db, 'SELECT json FROM raw_row')[0]!.json, '{"z_new":{"b":[1,null,"x"]},"a":0.1,"note":""}');
  });
});

describe('AC-1-4 真的帳號、身分證字號與姓名', () => {
  // 拼出來的，不是真的字號。
  const nationalId = ['Q', '2', '00000', '000'].join('');
  const identities: Identity[] = [{ real: '7654321', alias: 'acct-1' }, { real: 'ZZ00-7654321', alias: 'acct-1' }, { real: '虛構人', alias: 'owner-1' }, { real: nationalId, alias: 'owner-1' }];
  const store = async (row: Json) => {
    const path = join(tempDir(), 'a.sqlite');
    const { db } = await openAccounting(path, { now: NOW });
    const result = recordFetch(db, fetchInput({ query: 'balance', fetchedAt: at(D), rows: [row] }), identities);
    const rows = all(db, 'SELECT json FROM raw_row').map((r) => JSON.parse(String(r.json)));
    const fetches = all(db, 'SELECT status, error, row_count FROM fetch');
    db.close();
    return { result, rows, fetches, file: readFileSync(path).toString('utf8') };
  };
  test('單獨一欄、包在別的文字裡、在裡層：都換成代稱，檔裡搜尋不到；和帳號一樣的金額沒有被改掉', async () => {
    const { result, rows, file } = await store({ account: '7654321', owner: '虛構人', msg: `戶名虛構人（ZZ00-7654321）${nationalId.toLowerCase()}`, deep: [{ id: nationalId }], acc_balance: 7654321, price: 76543.21 });
    assert.equal(result.stored, 'rows');
    assert.deepEqual(rows, [{ account: 'acct-1', owner: 'owner-1', msg: '戶名owner-1（acct-1）owner-1', deep: [{ id: 'owner-1' }], acc_balance: 7654321, price: 76543.21 }]);
    for (const secret of ['"7654321"', 'ZZ00', '虛構人', nationalId]) assert.ok(!file.includes(secret), secret);
  });
  for (const [name, row] of [
    ['中間有空白', { msg: '765 4321' }], ['全形的數字', { msg: '７６５４３２１' }], ['中間有橫線', { msg: 'ZZ00-765-4321' }], ['中間有點', { msg: '765.4321' }], ['中間有底線', { msg: '765_4321' }], ['姓名中間有間隔號', { msg: '虛·構·人' }], ['姓名中間有空白', { msg: '虛 構 人' }],
    ['欄位的名稱裡有帳號', { 7654321: 1 }], ['沒列在名單裡的身分證字號，前面接著別的字', { msg: `ID ${['A', '1', '11111', '111'].join('')}` }], ['沒列在名單裡的身分證字號，中間有空白', { msg: ['A1', '1111', '1111'].join(' ') }],
    ['沒列在名單裡的身分證字號', { msg: `id=${['A', '1', '11111', '111'].join('')}` }],
  ] as [string, Json][]) {
    test(`換不乾淨的整次不存：${name}`, async () => {
      const { result, fetches, rows } = await store(row);
      assert.equal(result.stored, 'rejected');
      assert.deepEqual(fetches, [{ status: 'rejected', error: 'identity', row_count: 0 }]);
      assert.deepEqual(rows, []);
    });
  }
  test('一個帳號是另一個的開頭：長的整個換掉，不會留下尾巴', async () => {
    const db = await open();
    recordFetch(db, fetchInput({ query: 'balance', fetchedAt: at(D), rows: [{ a: 'x7654321-99' }] }), [{ real: '7654321', alias: 'short' }, { real: '7654321-99', alias: 'long' }]);
    assert.equal(all(db, 'SELECT json FROM raw_row')[0]!.json, '{"a":"xlong"}');
  });
  test('沒給名單、名單太短、代稱裡就有帳號、參數裡看得到帳號：都不存', async () => {
    const db = await open();
    const input = fetchInput({ query: 'balance', fetchedAt: at(D), rows: [{ a: 1 }] });
    for (const bad of [[], [{ real: '1234', alias: 'x' }], [{ real: '', alias: 'x' }], [{ real: '7654321', alias: 'a-7654321' }]]) assert.throws(() => recordFetch(db, input, bad), TypeError);
    assert.throws(() => recordFetch(db, { ...input, account: 'a7654321' }, identities), TypeError);
    assert.throws(() => recordFetch(db, { ...input, clientVersion: 'v7654321' }, identities), TypeError);
    assert.equal(count(db, 'fetch'), 0);
  });
});

test('原始層只增不改：更新與刪除都被擋', async () => {
  const db = await open();
  record(db, { query: 'balance', fetchedAt: at(D), rows: [{ a: 1 }] });
  record(db, { query: 'balance', fetchedAt: at(D, '20:40'), rows: [{ a: 1 }] }); // 和上一次相同，沒有自己的內容
  recordSymbol(db, FACT);
  for (const sql of ["INSERT INTO raw_row SELECT id, 0, '{}' FROM fetch WHERE same_as IS NOT NULL", "UPDATE fetch SET status = 'x'", 'DELETE FROM fetch', "UPDATE raw_row SET json = '{}'", 'DELETE FROM raw_row', "UPDATE symbol_fact SET venue = 'X'", 'DELETE FROM symbol_fact',
    // 換掉、多塞、塞負的、塞進沒有的查詢；SQLite 的 INSERT OR REPLACE 不會叫起刪除的觸發器。
    "INSERT OR REPLACE INTO raw_row SELECT fetch_id, seq, '{}' FROM raw_row", "INSERT INTO raw_row SELECT fetch_id, 1, '{}' FROM raw_row", "INSERT INTO raw_row SELECT fetch_id, -1, '{}' FROM raw_row", "INSERT INTO raw_row VALUES ('nope', 0, '{}')",
    'INSERT OR REPLACE INTO fetch SELECT * FROM fetch', 'INSERT OR REPLACE INTO symbol_fact SELECT * FROM symbol_fact']) assert.throws(() => db.exec(sql), /only grows/, sql);
});
const FACT = { source: 'sinopac', symbol: '9101', venue: 'TWSE', name: '虛構', currency: 'TWD', priceDecimals: 2, quantityDecimals: 0, multiplier: 1, observedDay: D, observedAt: at(D) };

test('商品的資料：和上一次一樣就不記，變了才記；寫錯的不收', async () => {
  const db = await open();
  assert.equal(recordSymbol(db, FACT), true);
  assert.equal(recordSymbol(db, { ...FACT, observedDay: '2026-03-05' }), false);
  for (const added of [true, false]) assert.equal(recordSymbol(db, { ...FACT, venue: 'TPEX', observedDay: '2026-03-06' }), added);
  for (const bad of [{ venue: 'tw' }, { symbol: '' }, { priceDecimals: 9 }, { priceDecimals: -1 }, { multiplier: 0 }, { currency: 'NT' }, { observedDay: '2026-02-30' }]) assert.throws(() => recordSymbol(db, { ...FACT, ...bad }), TypeError);
});

test('參數不對的不存：單位不是股、已實現沒有期間、日期不存在、上一層不對、代稱給了別的帳戶、讀不準的大整數', async () => {
  const db = await open();
  const list = record(db, { query: 'realized', from: D, to: D, fetchedAt: at(D), rows: [sale()] });
  assert.throws(() => recordFetch(db, fetchInput({ query: 'realized_lots', account: 'acct-2', parent: { fetch: list.id, seq: 0 }, fetchedAt: at(D), rows: [] }), IDENTITIES), TypeError);
  const before = count(db, 'fetch');
  const cases: Partial<FetchInput>[] = [
    { query: 'positions', tradingDay: D, unit: 'Common' }, { query: 'positions', tradingDay: D, unit: undefined }, { query: 'positions', tradingDay: undefined }, { query: 'positions', tradingDay: D, purpose: 'manual' },
    // 餘額、交割款、保證金隔天就換日：沒寫是哪一天的，之後補不回來。
    ...(['balance', 'settlements', 'margin'] as const).flatMap((query) => [{ query, tradingDay: undefined }, { query, tradingDay: D, purpose: 'manual' as const }]),
    { query: 'realized' }, { query: 'realized', from: D, to: '2026-03-03' }, { query: 'realized', from: D, to: '2026-02-30' },
    { query: 'realized_lots' }, { query: 'realized_lots', parent: { fetch: list.id, seq: 1 } }, { query: 'realized_lots', parent: { fetch: 'nope', seq: 0 } }, { query: 'position_lots', parent: { fetch: list.id, seq: 0 } },
    { query: 'balance', accountType: 'futures' }, { query: 'balance', account: '12345678' }, { query: 'balance', error: '帶著原文 的錯誤' }, { query: 'balance', error: 'X', rows: [] }, { query: 'balance', rows: undefined },
    { query: 'balance', rows: [{ a: 2 ** 60 }] }, { query: 'balance', rows: [{ a: Infinity }] }, { query: 'balance', fetchedAt: 0 },
  ];
  for (const c of cases) assert.throws(() => recordFetch(db, { ...fetchInput({ query: 'balance', fetchedAt: at(D) }), ...c }, IDENTITIES), TypeError, JSON.stringify(c));
  assert.equal(count(db, 'fetch'), before);
});

test('parseExact：數字照券商寫的字存，超過 2^53 的整數與 .0 都不變；帳號照樣換掉、數字照樣不換', async () => {
  // 讀不懂時，JSON.parse 的錯誤會帶出前後的原文：帳號和姓名就跟著進 log。
  for (const broken of ['[{"account":"7654321","fee":NaN}]', '{"account_id":"7654321","name":"虛構人","v":NaN}']) {
    assert.throws(() => parseExact(broken), (e: unknown) => e instanceof TypeError && e.cause === undefined && !/21|虛構|NaN/.test(`${e.message}${e.stack}`));
  }
  const db = await open();
  const text = '{"price":50.0,"big":12345678901234567890,"avg":0.1000,"exp":1e3,"plain":7,"who":"FAKE-ACCT-0001","list":[1.50,null]}';
  record(db, { query: 'balance', fetchedAt: at(D), rows: [parseExact(text)] });
  assert.equal(all(db, 'SELECT json FROM raw_row')[0]!.json, text.replace('FAKE-ACCT-0001', 'acct-1'));
  assert.equal(record(db, { query: 'balance', fetchedAt: at(D, '20:40'), rows: [parseExact(text)] }).stored, 'same');
});
