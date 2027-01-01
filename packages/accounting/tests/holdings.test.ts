// 現在有哪些庫存（src/holdings.ts）：畫面看的就是這一份，用錯一次的清單或把空的當真，看起來會像真的一樣。
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { readHoldings, rebuild, recordSymbol } from '../src/index.ts';
import type { Json } from '../src/index.ts';
import { all, at, dumpDerived, dumpRaw, open, openLot, position, positionsRound, record } from './support/kit.ts';

const read = (db: DatabaseSync) => { rebuild(db); return readHoldings(db).accounts[0]!; };
const manual = (db: DatabaseSync, day: string, time: string, rows: Json[]) => positionsRound(db, day, rows, [], { time, purpose: 'manual' });
const daily = (db: DatabaseSync, day: string, rows: Json[]) => positionsRound(db, day, rows, rows.map((r) => [openLot({ code: (r as { code: string }).code, quantity: (r as { quantity: number }).quantity })]));
const short = (db: DatabaseSync) => { const h = read(db); return [h.at, h.holdings.map((x) => `${x.symbol} ${x.quantity}`), h.emptyAt]; };

test('每天收集的與按「更新」的，看哪個新；按「更新」的不會變成那一天的庫存；只讀，一列都不改', async () => {
  const db = await open();
  daily(db, '2026-03-04', [position()]);
  assert.deepEqual(short(db), [at('2026-03-04'), ['9101 1000'], undefined]);
  manual(db, '2026-03-05', '10:00', [position({ quantity: 400 }), position({ id: 1, code: '9102' })]);
  assert.deepEqual(short(db), [at('2026-03-05', '10:00'), ['9101 400', '9102 1000'], undefined]);
  assert.deepEqual(read(db).days, [{ day: '2026-03-04', items: [{ symbol: '9101', kind: 'cash', direction: 'long', quantity: 1000, venue: undefined }] }]);
  daily(db, '2026-03-05', [position({ quantity: 600 })]);
  rebuild(db);
  const before = [dumpRaw(db), dumpDerived(db)];
  assert.deepEqual(short(db), [at('2026-03-05'), ['9101 600'], undefined]);
  assert.deepEqual(readHoldings(db).accounts[0]!.days.map((d) => [d.day, d.items[0]!.quantity]), [['2026-03-05', 600], ['2026-03-04', 1000]]);
  assert.deepEqual([dumpRaw(db), dumpDerived(db)], before);
});

test('查到空的不當真：連按幾次都是空的、第一次就是空的，都留著上一份；每天的收集採用了才換', async () => {
  const db = await open();
  manual(db, '2026-03-04', '10:00', []);
  assert.deepEqual(short(db), [undefined, [], at('2026-03-04', '10:00')]);
  daily(db, '2026-03-04', [position()]);
  manual(db, '2026-03-05', '10:00', []);
  manual(db, '2026-03-05', '10:30', []);
  assert.deepEqual(short(db), [at('2026-03-04'), ['9101 1000'], at('2026-03-05', '10:30')]);
  // 每天收集的也查到空的，看不到對應的平倉：整理層不採用。
  daily(db, '2026-03-05', []);
  assert.deepEqual(short(db), [at('2026-03-04'), ['9101 1000'], at('2026-03-05')]);
  // 之後又查到有的，就不再說空的。
  manual(db, '2026-03-06', '10:00', [position({ quantity: 300 })]);
  assert.deepEqual(short(db), [at('2026-03-06', '10:00'), ['9101 300'], undefined]);
});

test('真的賣光、收集也採用了：沒有庫存；之後再按「更新」還是空的，只換時間', async () => {
  const db = await open();
  daily(db, '2026-03-04', [position()]);
  record(db, { query: 'realized', from: '2026-03-05', to: '2026-03-05', fetchedAt: at('2026-03-05', '20:20'), rows: [{ id: 0, code: '9101', quantity: 1000, pnl: 1000, date: '2026-03-05', dseq: 'D2', price: 51.5, pr_ratio: 0.02, pnl_pct: 2, cond: 'Cash', seqno: '1' }] });
  positionsRound(db, '2026-03-05', [], [], { time: '20:30' });
  positionsRound(db, '2026-03-05', [], [], { time: '20:45' });
  assert.deepEqual(short(db), [at('2026-03-05', '20:45'), [], undefined]);
  manual(db, '2026-03-06', '10:00', []);
  assert.deepEqual(short(db), [at('2026-03-06', '10:00'), [], undefined]);
});

test('查失敗的、看不懂的不蓋掉上一份；0 股的不列', async () => {
  const db = await open();
  daily(db, '2026-03-04', [position()]);
  record(db, { query: 'positions', purpose: 'manual', fetchedAt: at('2026-03-05', '10:00'), error: 'http-500' });
  manual(db, '2026-03-05', '10:10', [position({ cond: 'Mystery' })]);
  const h = read(db);
  assert.deepEqual([h.at, h.holdings.length, h.unreadableAt, h.emptyAt], [at('2026-03-04'), 1, at('2026-03-05', '10:10'), undefined], '查失敗的不算空的');
  manual(db, '2026-03-05', '10:20', [position({ quantity: 0 }), position({ id: 1, code: '9102' })]);
  assert.deepEqual(short(db), [at('2026-03-05', '10:20'), ['9102 1000'], undefined]);
});

test('同一檔分成好幾筆的合成一列，均價與現價照股數平均；融資、融券各自一列；現價是 0 的算沒有；市場查不到的不猜', async () => {
  const db = await open();
  recordSymbol(db, { source: 'sinopac', symbol: '9101', venue: 'TPEX', name: '舊的', currency: 'TWD', priceDecimals: 2, quantityDecimals: 0, multiplier: 1, observedDay: '2026-03-01', observedAt: at('2026-03-01') });
  recordSymbol(db, { source: 'sinopac', symbol: '9101', venue: 'TWSE', name: '虛構一', currency: 'TWD', priceDecimals: 2, quantityDecimals: 0, multiplier: 1, observedDay: '2026-03-02', observedAt: at('2026-03-02') });
  manual(db, '2026-03-05', '10:00', [
    position({ quantity: 1000, price: 50, pnl: 1000 }), position({ id: 1, quantity: 500, price: 53.5, pnl: -1250 }), position({ id: 2, cond: 'MarginTrading', price: 49.1234 }),
    position({ id: 3, code: '9102', cond: 'ShortSelling', direction: 'Sell', last_price: 0, pnl: -200 }),
  ]);
  const { holdings } = read(db);
  assert.deepEqual(holdings.map((h) => [h.symbol, h.kind, h.direction, h.quantity, h.avgPrice, h.lastPrice, h.unrealized, h.venue]), [
    ['9101', 'cash', 'long', 1500, 51_166_667, 51_000_000, -250, 'TWSE'],
    ['9101', 'margin', 'long', 1000, 49_123_400, 51_000_000, 1000, 'TWSE'],
    ['9102', 'short', 'short', 1000, 50_000_000, undefined, -200, undefined],
  ]);
});

test('AC-3-12 存到的那幾天，每一檔帶著是哪個市場：之後賣光了，畫面還認得是哪一檔', async () => {
  const db = await open();
  recordSymbol(db, { source: 'sinopac', symbol: '9101', venue: 'TPEX', name: '虛構一', currency: 'TWD', priceDecimals: 2, quantityDecimals: 0, multiplier: 1, observedDay: '2026-03-01', observedAt: at('2026-03-01') });
  daily(db, '2026-03-04', [position(), position({ id: 1, code: '9102' })]);
  manual(db, '2026-03-05', '10:00', [position({ code: '9103' })]);
  const h = read(db);
  assert.deepEqual(h.holdings.map((x) => x.symbol), ['9103']);
  assert.deepEqual(h.days[0]!.items.map((i) => [i.symbol, i.venue]), [['9101', 'TPEX'], ['9102', undefined]]);
});

test('期貨與複委託的帳戶只說有哪幾種，不列庫存', async () => {
  const db = await open();
  daily(db, '2026-03-04', [position()]);
  for (const account of ['acct-2', 'acct-3']) record(db, { query: 'positions', account, accountType: 'futures', unit: undefined, tradingDay: '2026-03-04', fetchedAt: at('2026-03-04'), rows: [{ code: 'FAKE' }] });
  rebuild(db);
  const h = readHoldings(db);
  assert.deepEqual(h.accounts.map((a) => a.account), ['acct-1']);
});

test('每天收集的：明細沒查齊的清單照樣用；還沒收盤就查的不用；和上一次一模一樣的只存一份，照樣讀得到', async () => {
  const db = await open();
  positionsRound(db, '2026-03-04', [position()]);
  assert.deepEqual(short(db), [at('2026-03-04'), ['9101 1000'], undefined], '明細沒查齊');
  assert.equal(all(db, "SELECT state FROM covered_day WHERE what = 'positions'")[0]!.state, 'lots_missing');
  positionsRound(db, '2026-03-05', [position({ quantity: 400 })], [[openLot({ quantity: 400 })]], { time: '10:00' });
  assert.deepEqual(short(db), [at('2026-03-04'), ['9101 1000'], undefined], '還沒收盤就查的');
  assert.equal(all(db, "SELECT state FROM covered_day WHERE what = 'positions' ORDER BY day DESC")[0]!.state, 'suspicious');
  for (const time of ['11:00', '11:10']) manual(db, '2026-03-05', time, [position({ quantity: 300 })]);
  assert.equal(all(db, "SELECT COUNT(*) AS n FROM fetch WHERE purpose = 'manual' AND same_as IS NOT NULL")[0]!.n, 1);
  assert.deepEqual(short(db), [at('2026-03-05', '11:10'), ['9101 300'], undefined]);
});

test('下市了還留在庫存裡的：名稱照寫，市場寫不知道', async () => {
  const db = await open();
  const fact = { source: 'sinopac', symbol: '9101', currency: 'TWD', priceDecimals: 2, quantityDecimals: 0, multiplier: 1, observedAt: at('2026-03-05') };
  recordSymbol(db, { ...fact, venue: 'TPEX', name: '虛構一', observedDay: '2026-03-01' });
  recordSymbol(db, { ...fact, observedDay: '2026-03-02' });
  daily(db, '2026-03-04', [position()]);
  const h = read(db);
  assert.deepEqual([h.holdings.map((x) => [x.venue, x.name]), h.days[0]!.items.map((i) => i.venue)], [[[undefined, '虛構一']], [undefined]]);
});
