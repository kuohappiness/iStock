// 還沒平倉的批：券商寫的是整批的付出成本，換成單價；成本加起來要對得上均價（src/held.ts）。例子的欄位照永豐官方說明的庫存與已實現明細。
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { rebuild, writeMark } from '../src/index.ts';
import type { Json } from '../src/index.ts';
import { all, at, averageOf, closedLot, open, openLot, position, positionsRound, realizedRound, sale } from './support/kit.ts';

const [MON, TUE, WED] = ['2026-03-02', '2026-03-03', '2026-03-04'];
type Over = Record<string, Json>;
/** 直接寫付出成本（paid）的一批。 */
const heldLot = ({ paid = 50_000, ...over }: Over = {}): Json => ({ ...(openLot(over) as Over), price: paid });
const table = (db: DatabaseSync, sql: string) => { rebuild(db); return all(db, sql).map((r) => Object.values(r).map((v) => v ?? '-').join(' ')); };
const LOTS = 'SELECT open_day, quantity, price, fee FROM v_open_lot ORDER BY price, quantity';
const TRADES = "SELECT trade_id FROM v_trade WHERE role = 'open' ORDER BY price";
const CHECKS = 'SELECT what, day, expected, actual, unit, reason FROM v_check_item ORDER BY what, day';
const clues = (db: DatabaseSync) => rebuild(db)['acct-1']!.clues.filter((c) => c.what === 'position_lots').map((c) => `${c.reason} ${c.clue} ${c.count}`);
/** 星期一查到的一份庫存：每一檔幾批，均價寫多少。 */
async function held(...items: [over: Over, lots: Json[]][]) {
  const db = await open();
  positionsRound(db, MON, items.map(([over, lots], id) => position({ id, quantity: (lots as Over[]).reduce((n, lot) => n + Number(lot.quantity), 0), ...over })), items.map(([, lots]) => lots));
  return db;
}

test('官方說明的例子：庫存明細 30000 是整批的付出成本，已實現明細 30 是單價（付出成本 30119 含手續費）', async () => {
  const db = await open();
  const lot = { date: MON, code: '9101', quantity: 1000, price: 30_000, last_price: 31_000, dseq: 'Y1QDH', direction: 'Buy', pnl: 1000, currency: 'TWD', fee: 100, cond: 'Cash', ex_dividends: 0, interest: 0, margintrading_amt: 0, collateral: 0 };
  positionsRound(db, MON, [position({ price: 30, last_price: 31 })], [[lot]]);
  assert.deepEqual(table(db, LOTS), [`${MON} 1000 30 100`]);
  positionsRound(db, TUE, [position({ quantity: 600, price: 30, last_price: 31 })], [[{ ...lot, quantity: 600, price: 18_000, fee: 60 }]]);
  realizedRound(db, [MON, TUE], [sale({ date: TUE, quantity: 400, price: 31, pnl: 292 })], [[closedLot({ quantity: 400, price: 30, fee: 48, cost: 12_048 })]]);
  assert.deepEqual(table(db, "SELECT quantity, price, complete FROM v_trade WHERE role = 'open'"), ['1000 30 1'], '賣掉的和剩下的是同一次買進');
  assert.deepEqual(table(db, CHECKS), []);
});

test('零股的付出成本四捨五入到元：賣掉前後算出來是同一個單價、同一個編號', async () => {
  const db = await held([{ price: 50.35 }, [heldLot({ quantity: 37, paid: 1863, fee: 20 })]]);
  assert.deepEqual(table(db, LOTS), [`${MON} 37 50.35 20`]);
  const before = table(db, TRADES);
  // 剩 9 股：453.15 元寫成 453，自己除是 50.33。
  positionsRound(db, TUE, [position({ quantity: 9, price: 50.35 })], [[heldLot({ quantity: 9, paid: 453, fee: 5 })]]);
  realizedRound(db, [MON, TUE], [sale({ date: TUE, quantity: 28, pnl: 5 })], [[closedLot({ quantity: 28, price: 50.35, fee: 15 })]]);
  assert.deepEqual(table(db, LOTS), [`${MON} 9 50.35 5`]);
  assert.deepEqual([table(db, TRADES), table(db, CHECKS)], [before, []]);
  // 只有一批的，均價就是單價：10 股寫成 504 元，自己除是 50.4。好幾批混在一起的均價不能拿來對。
  assert.deepEqual(table(await held([{ price: 50.35 }, [heldLot({ quantity: 10, paid: 504, fee: 20 })]]), LOTS), [`${MON} 10 50.35 20`]);
  assert.deepEqual(table(await held([{ price: 50.35 }, [heldLot({ quantity: 10, paid: 504, fee: 20 }), heldLot({ paid: 50_350, date: '2026-02-26' })]]), LOTS), ['2026-02-26 1000 50.35 71', `${MON} 10 50.4 20`]);
  // 均價只寫到分、好幾批混在一起的，用平倉明細的單價：10 股 504 元可能是 50.35～50.44。
  const mixed = await held([{ price: 50 }, [heldLot({ paid: 50_000, date: '2026-02-26' }), heldLot({ quantity: 10, paid: 504, fee: 20 })]]);
  assert.deepEqual(table(mixed, 'SELECT price FROM v_open_lot WHERE quantity = 10'), ['50.4']);
  realizedRound(mixed, [MON, TUE], [sale({ date: TUE, quantity: 10, pnl: -15 })], [[closedLot({ quantity: 10, price: 50.35, fee: 20 })]]);
  assert.deepEqual(table(mixed, 'SELECT price FROM v_open_lot WHERE quantity = 10'), ['50.35']);
});

test('同一天買的兩批只剩零股：照自己的均價，不配到另一批；平倉明細的單價比均價準', async () => {
  const lots = [heldLot({ paid: 50_400 }), heldLot({ paid: 50_350 })];
  const db = await held([{ price: averageOf(lots) }, lots]);
  positionsRound(db, TUE, [position({ quantity: 5, price: 50.35 })], [[heldLot({ quantity: 5, paid: 252, fee: 1 })]]);
  realizedRound(db, [MON, TUE], [sale({ date: TUE, quantity: 1995 })], [[closedLot({ price: 50.4 }), closedLot({ quantity: 995, price: 50.35 })]]);
  assert.deepEqual(table(db, "SELECT quantity, price, complete FROM v_trade WHERE role = 'open' ORDER BY price"), ['1000 50.35 1', '1000 50.4 1']);
  assert.deepEqual(table(db, CHECKS), []);
  // 另一批賣光了、自己那批沒賣過：乘回去雖然剛好，離均價超過 1 分的不是它。兩個都在 1 分內的，挑近的。
  for (const [closed, want] of [[[50.4], 50.35], [[50.35, 50.345], 50.35], [[50.345, 50.35], 50.35]] as const) {
    const left = await held([{ price: 50.35 }, [heldLot({ quantity: 5, paid: 252, fee: 1 })]]);
    realizedRound(left, [MON, TUE], [sale({ date: TUE, quantity: closed.length * 1000 })], [closed.map((price) => closedLot({ price }))]);
    assert.deepEqual(table(left, 'SELECT price FROM v_open_lot'), [String(want)], String(closed));
  }
  // 100 股 50.125：均價寫 50.13，乘回去也說得通。
  const fine = await held([{ price: 50.13 }, [heldLot({ quantity: 100, paid: 5013, fee: 7 })]]);
  positionsRound(fine, TUE, [position({ quantity: 60, price: 50.13 })], [[heldLot({ quantity: 60, paid: 3008, fee: 4 })]]);
  realizedRound(fine, [MON, TUE], [sale({ date: TUE, quantity: 40, pnl: 20 })], [[closedLot({ quantity: 40, price: 50.125, fee: 3 })]]);
  assert.deepEqual([table(fine, "SELECT quantity, price FROM v_trade WHERE role = 'open'"), table(fine, CHECKS)], [['100 50.125'], []]);
  // 均價除不盡、寫得比分還細的不拿來用。
  assert.deepEqual(table(await held([{ price: 50.351351 }, [heldLot({ quantity: 37, paid: 1863, fee: 20 })]]), LOTS), [`${MON} 37 50.35 20`]);
});

test('分好幾個價位成交的：成本除不盡，賣掉一部分還是同一次買進', async () => {
  const db = await held([{ price: 50.12 }, [heldLot({ quantity: 3000, paid: 150_370 })]]);
  assert.deepEqual(table(db, LOTS), [`${MON} 3000 50.1233 71`], '位數最少、乘回去差不到 1 元的');
  positionsRound(db, TUE, [position({ quantity: 1000, price: 50.12 })], [[heldLot({ paid: 50_123 })]]);
  realizedRound(db, [MON, TUE], [sale({ date: TUE, quantity: 2000, pnl: 2000 })], [[closedLot({ quantity: 2000, price: 50.1234 })]]);
  assert.deepEqual(table(db, "SELECT quantity, price, complete FROM v_trade WHERE role = 'open'"), ['3000 50.1234 1']);
  assert.deepEqual(table(db, CHECKS), []);
  // 平倉的明細還沒查到、或寫法不同，照股數比較多的那一天算的。
  const alone = await held([{ price: 50.12 }, [heldLot({ quantity: 3000, paid: 150_370 })]]);
  positionsRound(alone, TUE, [position({ quantity: 1000, price: 50.12 })], [[heldLot({ paid: 50_123 })]]);
  assert.deepEqual(table(alone, LOTS), [`${MON} 1000 50.1233 71`]);
  // 對得上的不只一個，用最接近的。
  for (const prices of [[50.44, 50.41], [50.41, 50.44]]) {
    const near = await held([{ price: 50 }, [heldLot({ date: '2026-02-26' }), heldLot({ quantity: 10, paid: 504 })]]);
    realizedRound(near, [MON, TUE], [sale({ date: TUE, quantity: 2000 })], [prices.map((price) => closedLot({ price }))]);
    assert.deepEqual(table(near, 'SELECT price FROM v_open_lot WHERE quantity = 10'), ['50.41']);
  }
  // 差 1 元以上的是另一批：1,000 股 50.12 元是 50,120。
  const other = await held([{ price: 50.12 }, [heldLot({ paid: 50_121 })]]);
  realizedRound(other, [MON, TUE], [sale({ date: TUE })], [[closedLot({ price: 50.12 })]]);
  assert.deepEqual(table(other, LOTS), [`${MON} 1000 50.121 71`]);
});

test('付出成本含不含手續費：看均價和升降單位，三種寫法算出來都是成交價', async () => {
  const buy = (price: number, paid: number, average: number, code: string): [Over, Json[]] => [{ code, price: average }, [heldLot({ code, paid, fee: 71, last_price: price })]];
  const prices = async (...items: [Over, Json[]][]) => table(await held(...items), 'SELECT price FROM v_open_lot ORDER BY price');
  assert.deepEqual(await prices(buy(50, 50_000, 50, '9101'), buy(48, 48_000, 48, '9102')), ['48', '50'], '都不含');
  assert.deepEqual(await prices(buy(50, 50_071, 50, '9101'), buy(48, 48_071, 48, '9102')), ['48', '50'], '成本含、均價不含');
  assert.deepEqual(await prices(buy(50, 50_000, 50.07, '9101'), buy(48, 48_000, 48.07, '9102')), ['48', '50'], '均價含、成本不含');
  assert.deepEqual(await prices(buy(50, 50_071, 50.07, '9101'), buy(48, 48_071, 48.07, '9102')), ['48', '50'], '都含：扣掉才落在升降單位上');
  // 分好幾個價位成交的，扣不扣都不在升降單位上：照官方的例子，不含。一批剛好落上去的不算數。
  assert.deepEqual(await prices(buy(50, 50_123, 50.12, '9101'), buy(48, 48_139, 48.13, '9102'), buy(47, 47_171, 47.17, '9103')), ['47.171', '48.139', '50.123']);
  // 成本含、均價不含，分好幾個價位成交的一樣扣掉。
  assert.deepEqual(await prices(buy(50, 50_194, 50.12, '9101'), buy(48, 48_071, 48, '9102')), ['48', '50.123']);
  // 只有一檔這樣說的，不拿它改讀法：列出來。
  const alone = await held(buy(50, 50_071, 50, '9101'));
  assert.deepEqual([table(alone, 'SELECT price FROM v_open_lot'), clues(alone).at(-1)], [[], 'paid_differs paid_fits_fee 1']);
  // 各種部位分開看：融資的寫法和現股不同。
  assert.deepEqual(await prices(buy(50, 50_000, 50, '9101'), ...['9102', '9103'].map((code): [Over, Json[]] => [{ code, cond: 'MarginTrading', price: 48 }, [heldLot({ code, cond: 'MarginTrading', paid: 48_071 })]])), ['48', '48', '50']);
  // 沒有升降單位可以看的（權證），看平倉明細寫的單價。
  const warrant = await held([{ code: '030999', price: 1.25 }, [heldLot({ code: '030999', paid: 1250, fee: 20 })]]);
  realizedRound(warrant, [MON, TUE], [sale({ code: '030999', date: TUE, price: 1.3 })], [[closedLot({ code: '030999', price: 1.23, fee: 20 })]]);
  assert.deepEqual(table(warrant, 'SELECT price FROM v_open_lot'), ['1.23']);
  // 看不出升降單位的（50 元以下的 ETF）不算票數，之後多買幾檔也不會翻來翻去。
  const etf = [buy(22, 22_031, 22.03, '00901'), buy(23, 23_033, 23.03, '00902')].map(([over, lots], i): [Over, Json[]] => [over, (lots as Over[]).map((lot) => ({ ...lot, fee: [31, 33][i]! }))]);
  assert.deepEqual(await prices(buy(50, 50_071, 50.07, '9101'), ...etf), ['22', '23', '50']);
  // 剛好一半：不當成含。
  assert.deepEqual(await prices(buy(50, 50_071, 50.07, '9101'), buy(48, 48_139, 48.14, '9102')), ['48.139', '50.071']);
  // 只買零股的，平倉明細的單價看得出來。
  const odd = await held([{ price: 20.2 }, [heldLot({ quantity: 100, paid: 2020, fee: 20 })]]);
  assert.deepEqual(table(odd, 'SELECT price FROM v_open_lot'), ['20.2']);
  realizedRound(odd, [MON, TUE], [sale({ date: TUE, quantity: 100, price: 21, pnl: 50 })], [[closedLot({ quantity: 60, price: 20, fee: 10 }), closedLot({ quantity: 40, price: 20, fee: 10 })]]);
  assert.deepEqual(table(odd, 'SELECT price FROM v_open_lot'), ['20']);
  // 只差 1 元手續費的零股：均價含手續費時不拿均價當單價。
  assert.deepEqual(await prices(buy(50, 50_000, 50.07, '9101'), buy(48, 48_000, 48.07, '9103'), [{ code: '9102', price: 50.45 }, [heldLot({ code: '9102', quantity: 10, paid: 504, fee: 1 })]]), ['48', '50', '50.4']);
  assert.deepEqual(await prices(buy(50, 50_071, 50.07, '9101'), [{ code: '9102', price: 50.45 }, [heldLot({ code: '9102', quantity: 10, paid: 505, fee: 1 })]]), ['50', '50.4']);
  assert.deepEqual(await prices(buy(50, 50_071, 50, '9101'), buy(48, 48_071, 48, '9103'), [{ code: '9102', price: 50.35 }, [heldLot({ code: '9102', quantity: 10, paid: 505, fee: 1 })]]), ['48', '50', '50.35'], '均價不含的就可以');
  // 不用扣的，沒寫手續費沒關係。
  assert.deepEqual(await prices([{}, [heldLot({ fee: null })]]), ['50']);
  // 要扣手續費、卻有一批沒寫：不猜。
  const unsure = await held(buy(50, 50_071, 50.07, '9101'), [{ code: '9102', price: 60.09 }, [heldLot({ code: '9102', paid: 60_086, fee: null })]]);
  assert.deepEqual([table(unsure, 'SELECT price FROM v_open_lot'), clues(unsure).at(-1)], [['50'], 'paid_differs paid_fee_missing 1']);
  // 一樣多的照官方的例子：不含。
  const tie = await held(buy(50, 50_071, 50, '9101'), buy(49, 49_071, 49, '9102'), buy(48, 48_000, 48, '9103'), buy(47, 47_000, 47, '9104'));
  assert.deepEqual([table(tie, 'SELECT price FROM v_open_lot ORDER BY price'), table(tie, CHECKS).sort()], [['47', '48'], [`position_lots ${MON} 49000 49071 amount paid_differs`, `position_lots ${MON} 50000 50071 amount paid_differs`]]);
  // 三批以上，一種讀法說得通的最多就用它：剩下那一批列出來，不換一種讀法去湊。
  const db = await held(buy(50, 50_071, 50, '9101'), buy(48, 48_071, 48, '9102'), buy(47, 47_000, 47, '9103'));
  assert.deepEqual(table(db, 'SELECT price FROM v_open_lot ORDER BY price'), ['48', '50']);
  assert.deepEqual(table(db, CHECKS), [`position_lots ${MON} 47071 47000 amount paid_differs`]);
  assert.deepEqual(clues(db), ['paid_differs kind_cash 1', 'paid_differs paid_less 1', 'paid_differs paid_fits_fee 1']);
});

test('含不含手續費的判斷不被少數幾筆帶偏，也不隨抱幾天改變', async () => {
  const ALL = 'SELECT price FROM v_open_lot ORDER BY price';
  const stock = (code: string, price: number, more = 0): [Over, Json[]] => [{ code, price: Number((price + more / 1000).toFixed(2)) }, [heldLot({ code, paid: price * 1000 + more })]];
  const etf = (paid: number, price: number): [Over, Json[]] => [{ code: '00901', price }, [heldLot({ code: '00901', paid, fee: 20 })]];
  // 都不含：同一天買 22.00 與 22.02，賣掉前一張；剩的那張扣掉 20 元剛好是 22。別檔看得出來不含。
  const plain = await held(etf(22_020, 22.02), stock('9102', 50), stock('9103', 120));
  realizedRound(plain, [MON, TUE], [sale({ code: '00901', date: TUE, price: 22 })], [[closedLot({ code: '00901', price: 22, fee: 20 })]]);
  assert.deepEqual(table(plain, ALL), ['22.02', '50', '120']);
  // 都含：反過來也一樣。
  const gross = await held(etf(22_020, 22.02), stock('9102', 50, 71), stock('9103', 120, 71));
  realizedRound(gross, [MON, TUE], [sale({ code: '00901', date: TUE, price: 22.02 })], [[closedLot({ code: '00901', price: 22.02, fee: 20 })]]);
  assert.deepEqual(table(gross, ALL), ['22', '50', '120']);
  // 只有平倉單價可以看，那天卻有兩種單價：不知道是哪一批的，照官方的例子。
  const unclear = await held(etf(22_020, 22.02));
  realizedRound(unclear, [MON, TUE], [sale({ code: '00901', date: TUE, quantity: 2000, price: 22 })], [[closedLot({ code: '00901', price: 22, fee: 20 }), closedLot({ code: '00901', price: 21.5, fee: 20 })]]);
  assert.deepEqual(table(unclear, ALL), ['22.02']);
  // 抱著同一張好幾天只算一次：兩張都含、兩張分好幾個價位成交，哪一天看都一樣。
  const days = async (...list: [day: string, ...items: [Over, Json[]][]][]) => {
    const kept = await open();
    for (const [day, ...items] of list) positionsRound(kept, day, items.map(([over, lots], id) => position({ id, quantity: (lots as Over[]).reduce((n, lot) => n + Number(lot.quantity), 0), ...over })), items.map(([, lots]) => lots));
    return kept;
  };
  const [same, multi] = [stock('9101', 50, 71), [stock('9102', 48.139), stock('9103', 47.123)]];
  const more = (quantity: number, paid: number): [Over, Json[]] => [{ code: '9101', price: 50.08 }, [...same[1], heldLot({ date: TUE, quantity, paid, fee: 1 })]];
  assert.deepEqual(table(await days([MON, same], [TUE, more(10, 505)], [WED, more(11, 555), ...multi]), ALL), ['47.123', '48.139', '50.071', '50.5']);
  // 兩檔含、一檔不含，不含的抱得比較久：還是照兩檔的。
  const [a, b, c] = [[50_071, 50], [48_071, 48], [47_000, 47]].map(([paid, price], i): [Over, Json[]] => [{ code: `910${i}`, price: price! }, [heldLot({ code: `910${i}`, paid: paid! })]]);
  assert.deepEqual(table(await days([MON, c!], [TUE, c!], [WED, a!, b!, c!]), ALL), ['48', '50']);
  // 手續費少到三種讀法都說得通的，不算是支持：只有一檔說要加減的，不改讀法。
  const cheap = ([['00901', 22], ['00902', 23], ['00903', 24]] as const).map(([code, price]): [Over, Json[]] => [{ code, price }, [heldLot({ code, paid: price * 1000, fee: 5 })]]);
  assert.deepEqual(table(await held(...cheap, [{ price: 21.9 }, [heldLot({ quantity: 200, paid: 4400, fee: 20 })]]), ALL), ['22', '23', '24']);
  // 扣完變成 0 或負的：不寫出來。
  const tiny = await held(stock('9101', 50, 71), stock('9102', 48, 71), [{ code: '9103', price: 15 }, [heldLot({ code: '9103', quantity: 1, paid: 15, fee: 20 })]]);
  assert.deepEqual([table(tiny, ALL), clues(tiny).at(-1)], [['48', '50'], 'paid_differs paid_fee_missing 1']);
});

test('均價是成本除以股數的：零股每賣一次還是同一個編號', async () => {
  const db = await held([{ price: 65.4 }, [heldLot({ quantity: 40, paid: 2616, fee: 4 })]]);
  const before = table(db, TRADES);
  const days = [[TUE, 8, 523, 65.38, 32], [WED, 1, 65, 65, 7]] as const;
  for (const [day, quantity, paid, price, closed] of days) {
    positionsRound(db, day, [position({ quantity, price })], [[heldLot({ quantity, paid, fee: 1 })]]);
    realizedRound(db, [day === TUE ? MON : day, day], [sale({ date: day, quantity: closed, price: 66, pnl: day === TUE ? 10 : 1 })], [[closedLot({ quantity: closed, price: 65.4, fee: 1 })]]);
  }
  assert.deepEqual([table(db, TRADES), table(db, CHECKS), table(db, LOTS)], [before, [], [`${MON} 1 65.4 1`]]);
});

test('融券先賣後買：收進來的錢扣掉手續費是變少；看不出成交價的不採用', async () => {
  const short = async (...items: [paid: number, average: number][]) => {
    const db = await held(...items.map(([paid, price], i): [Over, Json[]] => { const over = { code: `910${i}`, cond: 'ShortSelling', direction: 'Sell' }; return [{ ...over, price }, [heldLot({ ...over, paid })]]; }));
    return [...table(db, 'SELECT price FROM v_open_lot ORDER BY price'), ...new Set(table(db, 'SELECT reason FROM v_check_item'))];
  };
  assert.deepEqual(await short([50_000, 50], [48_000, 48]), ['48', '50'], '都不含');
  assert.deepEqual(await short([50_000, 49.93], [48_000, 47.93]), ['48', '50'], '均價是淨額');
  assert.deepEqual(await short([49_929, 50], [47_929, 48]), ['48', '50'], '成本是淨額');
  assert.deepEqual(await short([49_929, 49.93], [47_929, 47.93]), ['48', '50'], '都是淨額');
  assert.deepEqual(await short([49_739, 49.74], [47_747, 47.75]), ['paid_differs'], '還扣了稅與借券費');
  const db = await held([{ cond: 'ShortSelling', direction: 'Sell', price: 49.74 }, [heldLot({ cond: 'ShortSelling', direction: 'Sell', paid: 49_739 })]]);
  assert.equal(clues(db).at(-1), 'paid_differs paid_off_tick 1');
  // 平倉明細寫過同一個單價的，就是分好幾個價位成交。
  const known = { cond: 'ShortSelling', direction: 'Sell' };
  const multi = await held([{ ...known, price: 50.12 }, [heldLot({ ...known, paid: 50_123 })]]);
  realizedRound(multi, [MON, TUE], [sale({ cond: 'ShortSelling', date: TUE, price: 48, pnl: 1800 })], [[closedLot({ cond: 'ShortSelling', price: 50.123 })]]);
  assert.deepEqual(table(multi, 'SELECT price FROM v_open_lot'), ['50.123']);
});

test('除息後均價變低、付出成本沒變：明細的除息金額剛好對得上就採用', async () => {
  const held2 = (price: number, ...lots: Json[]): [Over, Json[]] => [{ price }, lots];
  const old = heldLot({ ex_dividends: 2000, date: '2026-02-26' });
  assert.deepEqual(table(await held(held2(48, old)), LOTS), ['2026-02-26 1000 50 71']);
  assert.deepEqual(table(await held(held2(47.5, old, heldLot({ paid: 47_000 }))), LOTS), [`${MON} 1000 47 71`, '2026-02-26 1000 50 71'], '之後再買的沒有');
  assert.deepEqual(table(await held(held2(48, old), [{ code: '9102' }, [heldLot({ code: '9102', ex_dividends: 1500 })]]), 'SELECT symbol FROM v_open_lot'), ['9102'], '一樣多的當成沒有扣');
  // 均價沒有扣的比較多：差的那一檔列出來。
  const db = await held(held2(48, old), ...['9102', '9103'].map((code): [Over, Json[]] => [{ code }, [heldLot({ code, ex_dividends: 1500 })]]));
  assert.deepEqual([table(db, 'SELECT symbol FROM v_open_lot ORDER BY symbol'), clues(db).at(-1)], [['9102', '9103'], 'paid_differs paid_fits_dividend 1']);
});

test('成本加起來和均價對不上：價格當成不知道、只列第一天；各種類分開看', async () => {
  // 融資寫的是四成、又沒寫融資金額：不猜。
  const lots = (): [Over, Json[]][] => [[{}, [heldLot()]], [{ code: '9102', cond: 'MarginTrading' }, [heldLot({ code: '9102', cond: 'MarginTrading', paid: 20_000 })]]];
  const db = await held(...lots());
  assert.deepEqual(table(db, 'SELECT kind, price FROM v_open_lot'), ['cash 50']);
  assert.deepEqual(clues(db), ['kind_margin', 'paid_less', 'paid_fits_none', 'paid_loan_empty', 'paid_tenths_4'].map((clue) => `paid_differs ${clue} 1`));
  const list = lots();
  positionsRound(db, TUE, list.map(([over], id) => position({ id, ...over })), list.map(([, l]) => l));
  assert.deepEqual(table(db, CHECKS), [`position_lots ${MON} 50000 20000 amount paid_differs`]);
  assert.deepEqual(table(db, "SELECT day, state FROM v_covered_day WHERE what = 'positions' ORDER BY day"), [`${MON} lots_missing`, `${TUE} lots_missing`]);
  // 哪天改寫成一股的價格，看得出來。
  assert.deepEqual(clues(await held([{}, [heldLot({ paid: 50 })]])), ['paid_differs kind_cash 1', 'paid_differs paid_less 1', 'paid_differs paid_fits_unit_price 1']);
  assert.deepEqual(clues(await held([{}, [heldLot({ paid: 50_500 })]])).slice(1), ['paid_differs paid_more 1', 'paid_differs paid_fits_none 1']);
});

/** 融資的一檔：均價、每一批的付出成本與融資金額。 */
const margin = (code: string, price: number, ...lots: [paid: number, loan: Json, over?: Over][]): [Over, Json[]] =>
  [{ code, price, cond: 'MarginTrading' }, lots.map(([paid, loan, over]) => heldLot({ code, cond: 'MarginTrading', paid, margintrading_amt: loan, ...over }))];
const rules = (db: DatabaseSync, kind = 'margin') => rebuild(db)['acct-1']!.clues.filter((c) => c.what === 'paid_rule' && c.reason === kind).map((c) => `${c.clue} ${c.count}`);
const PRICES = 'SELECT price FROM v_open_lot ORDER BY price';

test('融資的付出成本只寫自備款：加上融資金額等於均價乘股數，才加', async () => {
  const db = await held(margin('9101', 50, [20_000, 30_000]));
  assert.deepEqual([table(db, LOTS), table(db, CHECKS)], [[`${MON} 1000 50 71`], []]);
  assert.deepEqual(rules(db), ['rule_loan 1', 'rule_fee_in_none 1', 'rule_by_tick 1', 'rule_seen 1', 'rule_matched 1']);
  // 賣掉一部分：剩下的和平倉的是同一次買進。
  positionsRound(db, TUE, [position({ quantity: 400, cond: 'MarginTrading' })], [[heldLot({ quantity: 400, cond: 'MarginTrading', paid: 8000, margintrading_amt: 12_000, fee: 28 })]]);
  realizedRound(db, [MON, TUE], [sale({ date: TUE, quantity: 600, cond: 'MarginTrading', price: 51, pnl: 400 })], [[closedLot({ quantity: 600, cond: 'MarginTrading', fee: 43 })]]);
  assert.deepEqual(table(db, "SELECT quantity, price, complete FROM v_trade WHERE role = 'open'"), ['1000 50 1']);
  assert.equal(rules(db)[2], 'rule_by_tick 1', '升降單位和平倉的單價都看得出來時，寫先看的那個');
  // 同一批只有融資金額變了，是兩份不同的明細。
  const less = await held(margin('9101', 50, [20_000, 30_000]));
  positionsRound(less, TUE, [position({ cond: 'MarginTrading' })], [[heldLot({ cond: 'MarginTrading', paid: 20_000, margintrading_amt: 29_000 })]]);
  assert.deepEqual(rules(less).slice(-2), ['rule_seen 2', 'rule_matched 1']);
  // 一檔兩批、成數不同；照寫的就是全部的，不加；現股不受影響。
  assert.deepEqual(table(await held([{ code: '9109', price: 40 }, [heldLot({ code: '9109', paid: 40_000 })]], margin('9101', 49, [20_000, 30_000], [24_000, 24_000, { date: '2026-02-26' }])), PRICES), ['40', '48', '50']);
  const whole = await held(margin('9101', 50, [50_000, 30_000]), margin('9102', 48, [48_000, 28_000]));
  assert.deepEqual([table(whole, PRICES), rules(whole)[0]], [['48', '50'], 'rule_fee_in_none 1']);
  // 差一點點就不是：不加，列出來。
  assert.deepEqual(table(await held(margin('9101', 50, [20_000, 30_100])), PRICES), []);
});

test('自備款一樣看含不含手續費；整種只用一種讀法', async () => {
  const both = await held(margin('9101', 50.07, [20_071, 30_000]), margin('9102', 48.07, [20_071, 28_000]));
  assert.deepEqual([table(both, PRICES), rules(both)], [['48', '50'], ['rule_loan 1', 'rule_fee_in_both 1', 'rule_by_tick 1', 'rule_seen 2', 'rule_matched 2']]);
  const paid = await held(margin('9101', 50, [20_071, 30_000]), margin('9102', 48, [20_071, 28_000]));
  assert.deepEqual([table(paid, PRICES), rules(paid)], [['48', '50'], ['rule_loan 1', 'rule_fee_in_paid 1', 'rule_by_average 1', 'rule_seen 2', 'rule_matched 2']]);
  const average = await held(margin('9101', 50.07, [20_000, 30_000]), margin('9102', 48.07, [20_000, 28_000]));
  assert.deepEqual([table(average, PRICES), rules(average)[1]], [['48', '50'], 'rule_fee_in_average 1']);
  // 融資只有一檔、剛好差融資金額與手續費：照它讀。還有別檔不是這樣的，就不拿它改。
  const alone = await held(margin('9101', 50, [20_071, 30_000]));
  assert.deepEqual([table(alone, PRICES), rules(alone).slice(0, 2)], [['50'], ['rule_loan 1', 'rule_fee_in_paid 1']]);
  // 之後有一天均價變了、對不上：只列那一天，前面的還在。
  positionsRound(alone, TUE, [position({ cond: 'MarginTrading', price: 48 })], [[heldLot({ cond: 'MarginTrading', paid: 20_071, margintrading_amt: 30_000 })]]);
  assert.deepEqual([table(alone, "SELECT price FROM v_trade WHERE role = 'open'"), table(alone, CHECKS)], [['50'], [`position_lots ${TUE} 48071 50071 amount paid_differs`]]);
  // 同一檔有一天不算手續費就對得上：不改成要算的。
  const mixed = await held(margin('9101', 50, [20_000, 30_000]));
  for (const [day, loan] of [[TUE, 30_000], [WED, 30_001]] as const) positionsRound(mixed, day, [position({ cond: 'MarginTrading' })], [[heldLot({ cond: 'MarginTrading', paid: 20_071, margintrading_amt: loan })]]);
  assert.deepEqual([rules(mixed)[1], rules(mixed).slice(-2)], ['rule_fee_in_none 1', ['rule_seen 3', 'rule_matched 1']]);
  const beside = await held(margin('9101', 50, [20_071, 30_000]), margin('9102', 48, [48_000, 28_000]));
  assert.deepEqual([table(beside, PRICES), clues(beside).slice(-2)], [['48'], ['paid_differs paid_fits_loan 1', 'paid_differs paid_fits_fee 1']]);
  assert.deepEqual(table(await held(margin('9101', 50, [20_071, 30_000]), margin('9102', 48, [20_000, 20_000])), PRICES), [], '另一檔怎麼讀都對不上');
  const plain = await held(margin('9101', 50, [20_071, 30_000]), margin('9102', 48, [20_000, 28_000]), margin('9103', 40, [16_000, 24_000]));
  assert.deepEqual([table(plain, PRICES), table(plain, CHECKS)], [['40', '48'], [`position_lots ${MON} 50000 50071 amount paid_differs`]]);
  // 一樣多的照寫的；比較多的那一種贏，剩下的寫得出差在哪裡。
  const tie = await held(margin('9101', 50, [20_000, 30_000]), margin('9102', 48, [48_000, 28_000]));
  assert.deepEqual([table(tie, PRICES), clues(tie).at(-1)], [['48'], 'paid_differs paid_fits_loan 1']);
  const most = await held(margin('9101', 50, [20_000, 30_000]), margin('9102', 48, [20_000, 28_000]), margin('9103', 40, [40_000, 24_000]));
  // 一檔分好幾天看，也只算一檔：不拿它改掉另外兩檔的讀法。
  const list = [margin('9102', 48, [48_000, 28_000]), margin('9103', 40, [40_000, 24_000])];
  for (const extra of [71, 0]) {
    const days = await open();
    for (const [day, lots] of [[MON, 3], [TUE, 2], [WED, 1]] as const) {
      const items = [margin('9101', 50, [lots * (20_000 + extra), lots * 30_000, { quantity: lots * 1000, fee: lots * 71 }]), ...list];
      positionsRound(days, day, items.map(([over], id) => position({ id, ...over, quantity: id ? 1000 : lots * 1000 })), items.map(([, held]) => held));
    }
    assert.deepEqual([table(days, PRICES), rules(days)[0], rules(days).slice(-2)], [['40', '48'], 'rule_fee_in_none 1', ['rule_seen 5', 'rule_matched 2']], String(extra));
  }
  assert.deepEqual([table(most, PRICES), clues(most).at(-1), rules(most).slice(-2)], [['48', '50'], 'paid_differs paid_fits_written 1', ['rule_seen 3', 'rule_matched 2']]);
});

test('融資怎麼讀都對不上：寫出差多少成、加上融資金額差不差一點點', async () => {
  const of = async (...args: Parameters<typeof margin>) => clues(await held(margin(...args))).map((c) => c.split(' ')[1]).slice(2);
  assert.deepEqual(await of('9101', 50, [20_000, 30_400]), ['paid_fits_none', 'paid_loan_near', 'paid_tenths_4']);
  assert.deepEqual(await of('9101', 50, [20_000, 31_000]), ['paid_fits_none', 'paid_tenths_4']);
  assert.deepEqual(await of('9101', 50, [20_000, null]), ['paid_fits_none', 'paid_loan_empty', 'paid_tenths_4']);
  const [over, lots] = margin('9101', 50, [25_000, 0]);
  assert.deepEqual(clues(await held([{ ...over, margin_purchase_amount: 25_000 }, lots])).slice(-3), ['paid_loan_empty', 'paid_list_loan_near', 'paid_tenths_5'].map((c) => `paid_differs ${c} 1`));
  assert.deepEqual(clues(await held([{ ...over, margin_purchase_amount: 5000 }, lots])).slice(-2), ['paid_differs paid_loan_empty 1', 'paid_differs paid_tenths_5 1']);
  // 整種都加的時候，幾成照加完的算。
  const rest = await held(margin('9101', 50, [20_000, 30_000]), margin('9102', 48, [14_000, 20_000]));
  assert.deepEqual(clues(rest).slice(-2), ['paid_differs paid_fits_none 1', 'paid_differs paid_tenths_7 1']);
  // 融資金額讀不懂、是負的，當成沒寫；只有融資的才看。
  for (const loan of ['--', -30_000]) assert.deepEqual(await of('9101', 50, [20_000, loan]), ['paid_fits_none', 'paid_loan_empty', 'paid_tenths_4'], String(loan));
  const cash = heldLot({ paid: 20_000, margintrading_amt: 30_000 });
  assert.deepEqual(table(await held([{}, [cash]]), PRICES), []);
  assert.deepEqual(table(await held([{ margin_purchase_amount: '--' }, [heldLot({ margintrading_amt: '--' })]]), PRICES), ['50']);
});

test('現股與融券的讀法也寫得出來，是看什麼知道的', async () => {
  assert.deepEqual(rules(await held([{}, [heldLot({ quantity: 10, paid: 500, fee: 1 })]]), 'cash'), ['rule_fee_in_none 1', 'rule_by_example 1', 'rule_seen 1', 'rule_matched 1']);
  const sold = await held([{ price: 20.2 }, [heldLot({ quantity: 100, paid: 2020, fee: 20 })]]);
  realizedRound(sold, [MON, TUE], [sale({ date: TUE, quantity: 100, price: 21, pnl: 50 })], [[closedLot({ quantity: 100, price: 20, fee: 10 })]]);
  assert.deepEqual(rules(sold, 'cash').slice(0, 2), ['rule_fee_in_both 1', 'rule_by_sale 1']);
  const dividend = await held([{ price: 48 }, [heldLot({ ex_dividends: 2000, date: '2026-02-26' })]]);
  assert.deepEqual(rules(dividend, 'cash').slice(0, 2), ['rule_fee_in_none 1', 'rule_dividend 1']);
  const short = { cond: 'ShortSelling', direction: 'Sell' };
  assert.equal(rules(await held([{ ...short, price: 49.74 }, [heldLot({ ...short, paid: 49_739 })]]), 'short')[1], 'rule_unsure 1');
});

test('核對的容許差：均價寫到分，四捨五入或捨去都可以；每一批再讓 1 元', async () => {
  const fits = async (average: number, ...paid: number[]) => !clues(await held([{ price: average }, paid.map((p) => heldLot({ paid: p, fee: 0 }))])).length;
  // 1,000 股、均價 50.12：50,115～50,130，再各 1 元。
  assert.deepEqual([await fits(50.12, 50_114), await fits(50.12, 50_113), await fits(50.12, 50_131), await fits(50.12, 50_132)], [true, false, true, false]);
  assert.deepEqual([await fits(50.12, 50_113, 50_115), await fits(50.12, 50_113, 50_114)], [true, false], '兩批讓 2 元');
  // 均價寫得更細，就看得更細。
  assert.deepEqual([await fits(50.1234, 50_122), await fits(50.1234, 50_121)], [false, false]);
  assert.deepEqual([await fits(50.1234, 50_123), await fits(50.1234, 50_124)], [true, true]);
});

test('一批的成本可以比一股的價格大得多：一批 50 萬股', async () => {
  assert.deepEqual(table(await held([{}, [heldLot({ quantity: 1, paid: 10_000_001 })]]), 'SELECT reason FROM v_check_item'), ['unreadable_range'], '一股的價格一樣有上限');
  assert.deepEqual(table(await held([{}, [heldLot({ quantity: 500_000, paid: 25_000_000, fee: 35_625 })]]), LOTS), [`${MON} 500000 50 35625`]);
});

test('0 元的批是配股：攤進均價、沒攤進的都對得上', async () => {
  const lots = [heldLot(), heldLot({ quantity: 100, paid: 0, fee: 0, date: '2026-02-26' })];
  for (const price of [50, 45.45]) {
    const db = await held([{ price }, lots]);
    assert.deepEqual(table(db, 'SELECT quantity, price FROM v_open_lot ORDER BY price'), ['100 0', '1000 50'], String(price));
    assert.deepEqual(table(db, CHECKS), []);
  }
  // 成本含手續費的，0 元的批沒有可以扣的。
  const free = await held([{ code: '9102' }, [heldLot({ code: '9102', paid: 50_071 })]], [{ price: 41.66 }, [heldLot({ paid: 50_071 }), heldLot({ quantity: 100, paid: 0, fee: 50, date: '2026-02-26' }), heldLot({ quantity: 100, paid: 0, fee: null, date: '2026-02-27' })]]);
  assert.deepEqual(table(free, "SELECT quantity, price FROM v_open_lot WHERE symbol = '9101' ORDER BY price"), ['100 0', '100 0', '1000 50']);
  // 均價不是 0，整份的成本卻都是 0：不是配股，是沒寫。
  const empty = await held([{}, [heldLot({ paid: 0 })]]);
  assert.deepEqual([table(empty, LOTS), table(empty, CHECKS)], [[], [`position_lots ${MON} 50000 0 amount paid_differs`]]);
  assert.deepEqual(table(await held([{ price: 0 }, [heldLot({ paid: 0, fee: 0 })]]), CHECKS), [], '均價也是 0');
});

test('同一天、同一種、不同價的兩批：各是各的單價；單價換了編號，使用者標的不受影響', async () => {
  const lots = [heldLot(), heldLot({ paid: 51_050 }), heldLot({ quantity: 10, paid: 504, fee: 20 })];
  const db = await held([{ price: averageOf(lots) }, lots]);
  assert.deepEqual(table(db, 'SELECT quantity, price FROM v_open_lot ORDER BY price'), ['1000 50', '10 50.4', '1000 51.05']);
  const [instrument] = all(db, 'SELECT instrument FROM v_open_lot').map((r) => String(r.instrument));
  writeMark(db, instrument!, 'long', { at: at(MON, '22:00') });
  const before = table(db, TRADES);
  realizedRound(db, [MON, WED], [sale({ quantity: 10, pnl: -15 })], [[closedLot({ quantity: 10, price: 50.35, fee: 20 })]]);
  const after = table(db, TRADES);
  assert.deepEqual([after.filter((id) => before.includes(id)).length, after.length], [2, 3], '零股的單價靠平倉明細才對得準，編號會換一次');
  assert.deepEqual(table(db, 'SELECT instrument, mark FROM v_holding_mark'), [`${instrument} long`]);
});
