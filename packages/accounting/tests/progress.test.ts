// 存到哪裡、還缺什麼（src/progress.ts）：收集的程式只看這裡決定要補什麼。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { comparePrices, needsLots, readProgress, rebuild, setCheckState } from '../src/index.ts';
import type { Json } from '../src/index.ts';
import { averageOf, all, at, closedLot, open, openLot, position, positionsRound, realizedRound, record, sale } from './support/kit.ts';

const progress = (db: Parameters<typeof rebuild>[0]) => { rebuild(db); return readProgress(db)[0]!; };

test('已實現查到哪一天：那天下午 5 點以前查的不算；中間有洞就停在洞的前面；往回補的不算「開始收集的那天」；最早的平倉是哪一天', async () => {
  const db = await open();
  realizedRound(db, ['2026-03-02', '2026-03-04'], [], [], at('2026-03-04', '16:59'));
  assert.deepEqual(progress(db).realized, { from: '2026-03-02', start: '2026-03-02', next: '2026-03-04' });
  assert.equal(progress(db).firstClose, undefined);
  realizedRound(db, ['2026-03-06', '2026-03-09'], [], [], at('2026-03-09'));
  assert.equal(progress(db).realized!.next, '2026-03-04');
  realizedRound(db, ['2026-03-04', '2026-03-05'], [], [], at('2026-03-09'));
  assert.equal(progress(db).realized!.next, '2026-03-10');
  record(db, { query: 'realized', from: '2026-02-01', to: '2026-03-01', purpose: 'backfill', fetchedAt: at('2026-03-09', '20:40'), rows: [sale({ date: '2026-02-20' }), sale({ id: 1, date: '2026-02-25' })] });
  assert.deepEqual(progress(db).realized, { from: '2026-02-01', start: '2026-03-02', next: '2026-03-10' });
  assert.equal(progress(db).firstClose, '2026-02-20');
  record(db, { query: 'realized', account: 'acct-2', from: '2026-01-05', to: '2026-01-09', fetchedAt: at('2026-03-09', '20:50'), rows: [sale({ date: '2026-01-06' })] });
  assert.equal(progress(db).firstClose, '2026-02-20', '別的帳戶的不算');
});

test('庫存：明細每一筆都查到才算有那一天；0 股的不用明細；和別的種類各算各的；查失敗的不算', async () => {
  const db = await open();
  positionsRound(db, '2026-03-04', [position(), position({ id: 1, code: '9102' })], [[openLot()], undefined]);
  record(db, { query: 'balance', tradingDay: '2026-03-04', fetchedAt: at('2026-03-04'), rows: [{ acc_balance: 1 }] });
  record(db, { query: 'balance', tradingDay: '2026-03-05', fetchedAt: at('2026-03-05'), error: 'http-500' });
  let p = progress(db);
  assert.deepEqual([p.days, p.unsettled], [{ balance: ['2026-03-04'] }, [{ day: '2026-03-04', state: 'lots_missing' }]]);
  positionsRound(db, '2026-03-04', [position(), position({ id: 1, code: '9102', quantity: 0 })], [[openLot()], undefined], { time: '20:40' });
  p = progress(db);
  assert.deepEqual([p.days.positions, p.unsettled], [['2026-03-04'], []]);
});

test('對不上的：使用者處理過的不再數', async () => {
  const db = await open();
  positionsRound(db, '2026-03-04', [position()], [[openLot({ quantity: 400 })]]);
  const before = progress(db).checks;
  assert.deepEqual(before.filter((c) => c.what === 'position_lots'), [{ what: 'position_lots', reason: 'quantity', count: 1 }]);
  for (const { item_id } of all(db, 'SELECT item_id FROM check_item')) setCheckState(db, item_id as string, { handled: true, at: at('2026-03-05') });
  assert.deepEqual(progress(db).checks, []);
});

test('要查哪幾筆明細：齊的不查；一模一樣的缺一筆就整組查；看不懂的、沒見過的帳戶全部查', async () => {
  const db = await open();
  const rows: Json[] = [sale(), sale({ id: 1, code: '9102' }), sale({ id: 2, code: '9102' }), sale({ id: 3, code: '9103' })];
  assert.deepEqual(needsLots(db, 'sinopac', 'acct-1', rows as never), [0, 1, 2, 3]);
  realizedRound(db, ['2026-03-04', '2026-03-04'], rows, [[closedLot()], [closedLot({ code: '9102' })], undefined, [closedLot({ code: '9103', quantity: 400 })]]);
  rebuild(db);
  assert.deepEqual(needsLots(db, 'sinopac', 'acct-1', rows as never).slice(0, 2), [1, 2]);
  assert.deepEqual(needsLots(db, 'sinopac', 'acct-1', [{ ...(rows[0] as object), quantity: '一千' }] as never), [0]);
});

test('價格寫法：同一天、同一檔兩邊都有的才比；一樣、差一點點、差很多分開數', async () => {
  for (const [price, want] of [[50, { same: 1, near: 0, other: 0 }], [50.004, { same: 0, near: 1, other: 0 }], [51, { same: 0, near: 0, other: 1 }]] as const) {
    const db = await open();
    positionsRound(db, '2026-03-04', [position()], [[openLot()]]);
    realizedRound(db, ['2026-03-02', '2026-03-04'], [sale()], [[closedLot({ price })]]);
    rebuild(db);
    assert.deepEqual(comparePrices(db), want, String(price));
  }
});

test('價格寫法：一批一批比，不拿最接近的一對代表全部；兩邊都在升降單位上的是差一檔的兩筆成交', async () => {
  const compare = async (code: string, held: number[], closed: number[]) => {
    const db = await open();
    const lots = held.map((price) => openLot({ code, price }));
    positionsRound(db, '2026-03-04', [position({ code, quantity: held.length * 1000, price: averageOf(lots) })], [lots]);
    realizedRound(db, ['2026-03-02', '2026-03-04'], [sale({ code, quantity: closed.length * 1000 })], [closed.map((price) => closedLot({ code, price }))]);
    rebuild(db);
    return Object.values(comparePrices(db));
  };
  assert.deepEqual(await compare('9101', [50, 51.0234], [50, 51.02]), [1, 1, 0]);
  assert.deepEqual(await compare('9101', [50.1234], [48, 50.12, 52]), [0, 1, 0]);
  assert.deepEqual(await compare('9101', [50.1234], [50.12, 50.1234]), [1, 0, 0]);
  assert.deepEqual(await compare('00999', [120], [120.05]), [0, 0, 1]);
  assert.deepEqual(await compare('00999', [120.02], [120.05]), [0, 1, 0]);
  // 那個平倉的價格已經有一樣的庫存，就不是在說別批。
  assert.deepEqual(await compare('9101', [100.12, 100.15], [100.15]), [1, 0, 1]);
  // 升降單位是 1 分的，看不出是差一檔還是均價寫法不同：照樣停下來看。
  assert.deepEqual(await compare('00999', [30.12], [30.13]), [0, 1, 0]);
  // 萬分之五的邊界；不同買進日、不同種類的分開算。
  assert.deepEqual(await compare('9101', [100.01], [100.0601]), [0, 0, 1]);
  assert.deepEqual(await compare('9101', [100.01], [100.0599]), [0, 1, 0]);
  const db = await open();
  positionsRound(db, '2026-03-04', [position({ quantity: 2000 }), position({ id: 1, cond: 'MarginTrading' })], [[openLot(), openLot({ date: '2026-03-03' })], [openLot({ cond: 'MarginTrading' })]]);
  realizedRound(db, ['2026-03-02', '2026-03-04'], [sale({ quantity: 2000 }), sale({ id: 1, cond: 'MarginTrading' })], [[closedLot(), closedLot({ date: '2026-03-03', price: 51 })], [closedLot({ cond: 'MarginTrading', price: 50.004 })]]);
  rebuild(db);
  assert.deepEqual(comparePrices(db), { same: 1, near: 1, other: 1 });
});
