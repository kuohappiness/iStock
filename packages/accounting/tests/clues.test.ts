// 對不上的是哪一種情況（src/clues.ts）：狀態印給人看、拿去查原因用的；只有形狀與個數。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readProgress, rebuild } from '../src/index.ts';
import type { Json } from '../src/index.ts';
import { toDecimal } from '../src/decimal.ts';
import { sinopac } from '../src/sinopac.ts';
import { at, averageOf, closedLot, open, openLot, position, positionsRound, realizedRound, sale } from './support/kit.ts';

const DAY = '2026-03-04';
/** 只有一筆平倉時的形狀。沒改的那一筆：成交 51,500、買進 50,000、明細的手續費 71。 */
const cluesOf = async (row: Record<string, Json>, lots: Record<string, Json>[] = [{}], more: Json[] = []) => {
  const db = await open();
  realizedRound(db, [DAY, DAY], [sale(row), ...more], [lots.map((lot) => closedLot(lot))]);
  return rebuild(db)['acct-1']!;
};
const names = async (...args: Parameters<typeof cluesOf>) => (await cluesOf(...args)).clues.filter((c) => c.what !== 'venue' && c.what !== 'margin_dividend').map((c) => `${c.what} ${c.reason} ${c.clue} ${c.count}`);

test('平倉稅費不合理：是哪一種、差多少、換哪一種算法就合理', async () => {
  // 平常的稅費是 10.3～252 元。
  assert.deepEqual(await names({ pnl: 1230 }), [], '合理的不列');
  assert.deepEqual(await names({ pnl: 1432 }), ['kind_cash', 'size_tiny', 'fits_without_fees'].map((c) => `close_cost negative ${c} 1`), '倒推是 -3，不扣 71 是 68');
  // 現股的損益含除權息：倒推時已經加回來，合理的不列；其實沒有含的，減掉就合理。
  assert.deepEqual(await names({ pnl: 3230 }, [{ ex_dividend_amt: 2000 }]), []);
  assert.deepEqual(await names({ pnl: -770 }, [{ ex_dividend_amt: -2000 }]), []);
  assert.deepEqual(await names({ pnl: 1230 }, [{ ex_dividend_amt: 2000 }]), ['kind_cash', 'dividend', 'size_some', 'fits_dividend_removed'].map((c) => `close_cost too_big ${c} 1`));
  assert.deepEqual(await names({ pnl: 1230 }, [{ ex_dividend_amt: -2000 }]), ['kind_cash', 'dividend_negative', 'size_some', 'fits_dividend_removed'].map((c) => `close_cost negative ${c} 1`));
  assert.equal((await names({ pnl: 5230 }, [{ ex_dividend_amt: 2000 }])).at(-1), 'close_cost negative fits_none 1', '已經加過的不再加一次');
  // 明細的成本比價格乘股數少 20,000（例如減資退了錢）。
  assert.deepEqual(await names({ pnl: 21_230 }, [{ cost: 30_000 }]), ['kind_cash', 'size_big', 'fits_lot_cost'].map((c) => `close_cost negative ${c} 1`));
  assert.deepEqual(await names({ pnl: 21_400 }, [{ cost: 29_929 }]), ['kind_cash', 'size_big', 'fits_lot_cost', 'fits_lot_cost_without_fees'].map((c) => `close_cost negative ${c} 1`));
  assert.deepEqual(await names({ pnl: 9000 }), ['kind_cash', 'size_big', 'fits_none'].map((c) => `close_cost negative ${c} 1`));
  // 融券的利息是收入（明細當費用扣）；先賣後買的當沖。
  assert.deepEqual((await names({ pnl: 5015, price: 45, cond: 'ShortSelling' }, [{ cond: 'ShortSelling', interest: 150 }])).filter((c) => c.includes('fits')), ['close_cost negative fits_interest_income 1']);
  assert.deepEqual((await names({ pnl: -1700 }, [{ date: DAY }])).filter((c) => c.includes('fits')), ['close_cost direction_unknown fits_reversed 1']);
  // 融資的當天買賣不是現股當沖：稅沒有減半，也沒有先賣後買。
  const margin = (over: Record<string, Json> = {}) => [{ cond: 'MarginTrading', date: DAY, ...over }];
  assert.deepEqual((await names({ pnl: 1229, cond: 'MarginTrading' }, margin({ ex_dividend_amt: 2000 }))).at(-1), 'close_cost ex_dividend fits_as_is 1');
  // 融資的除權息不知道怎麼算，沒有加：加上才合理的看得出來。
  assert.deepEqual((await names({ pnl: 3230, cond: 'MarginTrading' }, margin({ ex_dividend_amt: 2000 }))).at(-1), 'close_cost negative fits_dividend_added 1');
  assert.deepEqual((await names({ pnl: -1700, cond: 'MarginTrading' }, margin())).at(-1), 'close_cost too_big fits_none 1');
  // 融資的利息、融券、一部分當沖、0 元的批。
  assert.deepEqual(await names({ pnl: 1230, cond: 'MarginTrading' }, [{ cond: 'MarginTrading', interest: 300 }]), ['kind_margin', 'interest', 'size_fee', 'fits_without_interest'].map((c) => `close_cost negative ${c} 1`));
  assert.deepEqual(await names({ pnl: 8000, price: 45, cond: 'ShortSelling' }, [{ cond: 'ShortSelling', cost: 53_100 }]), ['kind_short', 'size_big', 'fits_lot_cost'].map((c) => `close_cost negative ${c} 1`));
  assert.deepEqual((await names({ pnl: 9000 }, [{ quantity: 500 }, { quantity: 500, date: DAY, price: 0 }])).slice(0, 3), ['kind_cash', 'part_day_trade', 'free_lot'].map((c) => `close_cost too_big ${c} 1`));
  assert.deepEqual((await names({ pnl: 9000 }, [{ date: DAY }]))[1], 'close_cost negative day_trade 1');
  assert.deepEqual(await names({}, [{ fee: null }]), ['close_cost fee_missing kind_cash 1']);
});

test('明細是別種東西：差在代號還是種類、股數一不一樣、是不是剛好是清單的另一筆；只查過一次的那個月再查一次', async () => {
  const margin = await cluesOf({}, [{ cond: 'MarginTrading' }]);
  assert.deepEqual(margin.clues.filter((c) => c.what === 'realized_lots').map((c) => c.clue), ['as_cash_margin', 'all_lots', 'quantity_same', 'asked_once']);
  assert.deepEqual(margin.again, ['2026-03']);
  const other = await cluesOf({}, [{ code: '9102', quantity: 400 }], [sale({ id: 1, code: '9102', quantity: 400 })]);
  assert.deepEqual(other.clues.filter((c) => c.reason === 'other_item').map((c) => c.clue), ['other_symbol', 'all_lots', 'quantity_differs', 'fits_other_row', 'asked_once']);
  // 清單有那一檔、股數不同的，不算剛好是另一筆；0 股的批不看。
  const apart = await cluesOf({}, [{ code: '9102', quantity: 400 }, { quantity: 0 }], [sale({ id: 1, code: '9102', quantity: 500 })]);
  assert.deepEqual(apart.clues.filter((c) => c.reason === 'other_item').map((c) => c.clue), ['other_symbol', 'all_lots', 'quantity_differs', 'asked_once']);
  const some = await cluesOf({}, [{ quantity: 400 }, { quantity: 600, cond: 'MarginTrading' }]);
  assert.deepEqual(some.clues.filter((c) => c.reason === 'other_item').map((c) => c.clue), ['as_cash_margin', 'some_lots', 'quantity_same', 'asked_once']);

  // 再查一次還是一樣：是券商就這樣給，不再查。查到對的：那一筆就好了。
  const db = await open();
  const wrong = [closedLot({ cond: 'MarginTrading' })];
  realizedRound(db, [DAY, DAY], [sale()], [wrong]);
  assert.deepEqual(readProgress(db, rebuild(db))[0]!.missingLots, ['2026-03']);
  realizedRound(db, [DAY, DAY], [sale()], [wrong], at(DAY, '21:00'));
  let p = readProgress(db, rebuild(db))[0]!;
  assert.deepEqual([p.missingLots, p.clues.filter((c) => c.clue.startsWith('asked')).map((c) => c.clue)], [[], ['asked_again']]);
  // 每次給的都不一樣：還不能說券商就這樣給，最多查 5 次。
  const odd = await open();
  for (let n = 1; n <= 5; n++) {
    realizedRound(odd, [DAY, DAY], [sale()], [[closedLot({ code: `910${n + 1}` })]], at(DAY, `21:0${n}`));
    assert.equal(readProgress(odd, rebuild(odd))[0]!.missingLots.length, n < 5 ? 1 : 0, String(n));
  }
  realizedRound(db, [DAY, DAY], [sale()], [[closedLot()]], at(DAY, '21:30'));
  p = readProgress(db, rebuild(db))[0]!;
  assert.deepEqual([p.missingLots, p.checks.filter((c) => c.what === 'realized_lots'), p.clues.filter((c) => c.what === 'realized_lots')], [[], [], []]);
});

test('明細看不懂價格：是沒寫還是負的、有沒有寫成本；再查也一樣，不排進要再查的', async () => {
  const trouble = async (...lots: Record<string, Json>[]) => {
    const r = await cluesOf({}, lots);
    assert.deepEqual(r.again, []);
    return r.clues.filter((c) => c.what === 'realized_lots').map((c) => `${c.reason} ${c.clue} ${c.count}`);
  };
  const expected = (...clues: string[]) => clues.map((c) => `unreadable_price ${c} 1`);
  assert.deepEqual(await trouble({ price: null }), expected('kind_cash', 'price_empty', 'cost_given', 'all_lots'));
  const negative = ['kind_cash', 'price_negative', 'cost_not_positive', 'all_lots'];
  assert.deepEqual(await trouble({ price: -1.5, cost: -1500, cond: 'MarginTrading' }), expected('kind_margin', 'price_negative', 'cost_not_positive', 'all_lots', 'fits_none'));
  // 51.5 賣出 1000 股；買進的手續費 71，賣出的稅費 229。哪一種讀法說得通就寫哪一種。
  const fits = async (pnl: number, over: Record<string, Json>, sold: Record<string, Json> = {}) => {
    const r = await cluesOf({ pnl, ...sold }, [{ price: -1.5, cost: -1500, ...over }]);
    return r.clues.filter((c) => c.what === 'realized_lots').map((c) => c.clue).filter((c) => !negative.includes(c));
  };
  assert.deepEqual(await fits(53_000 - 300, { cost: 0 }), ['price_fits_negative']);
  assert.deepEqual(await fits(50_000 - 300, { cost: 0 }), ['price_fits_positive']);
  assert.deepEqual(await fits(51_500 - 300, { cost: 0 }), ['price_fits_zero']);
  assert.deepEqual(await fits(51_500 + 9000 - 229, { cost: -9000 }), ['price_fits_cost']);
  assert.deepEqual(await fits(51_500 + 4000 - 300, { cost: 0, ex_dividend_amt: 4000 }), ['dividend', 'price_fits_zero_dividend']);
  assert.deepEqual(await fits(1, { cost: 0, ex_dividend_amt: -5 }), ['dividend_negative', 'fits_none']);
  assert.deepEqual(await fits(53_000 - 300, { cost: null }), ['cost_empty', 'price_fits_negative'], '沒寫成本的不比成本');
  assert.deepEqual(await fits(51_500 - 200, { cost: 0, fee: 0 }), ['price_fits_zero'], '成本寫 0 的也不比');
  const two = await cluesOf({ pnl: 51_500 + 9000 - 229 }, [{ quantity: 400, price: -1.5, cost: -9000 }, { quantity: 600, price: -1.5, cost: null }]);
  assert.ok(!two.clues.some((c) => c.clue === 'price_fits_cost'), '有一批沒寫');
  assert.deepEqual(await fits(50_000 - 600, { cost: 0, interest: 300 }), ['price_fits_positive'], '利息也是費用');
  assert.deepEqual(await fits(51_500 - 1500 - 71 - 1000, { cost: 0 }), ['fits_none'], '倒推太大');
  assert.deepEqual(await fits(50_000 - 71 - 5, { cost: 0 }), ['fits_none'], '倒推太小');
  // 融券反過來：53 賣出、51.5 買回。
  assert.deepEqual((await fits(1500 - 71 - 73, { price: -53, cost: -53_000, cond: 'ShortSelling' }, { cond: 'ShortSelling' })), ['kind_short', 'price_fits_positive']);
  assert.deepEqual(await fits(1, { fee: '-' }), [], '別的欄位也讀不懂：不猜');
  assert.deepEqual(await trouble({ quantity: 400 }, { quantity: 600, price: null, cost: null }), expected('kind_cash', 'price_empty', 'cost_empty', 'some_lots'));
  assert.deepEqual(await trouble({ price: 0 }), [], '0 元的批是配股，看得懂');
});

test('找不到市場的：代號像哪一種、最近賣掉離現在多久；形狀裡沒有代號、日期、金額', async () => {
  const db = await open();
  positionsRound(db, DAY, [position({ code: '9109' })], [[openLot({ code: '9109' })]]);
  realizedRound(db, ['2026-03-02', DAY], [sale({ code: '9109' }), sale({ id: 1, code: '00999' }), sale({ id: 2, code: '9108', pnl: 98_765 })], []);
  const { clues } = rebuild(db)['acct-1']!;
  assert.deepEqual(clues.filter((c) => c.what === 'venue').map((c) => `${c.clue} ${c.count}`).sort(), ['closed_this_year 3', 'symbol_etf 1', 'symbol_stock 2']);
  assert.doesNotMatch(JSON.stringify(clues), /9109|00999|9108|98765|2026-03/);
  const old = await open();
  realizedRound(old, ['2020-12-30', '2020-12-30'], [sale({ date: '2020-12-30' })], [], at('2026-03-04'));
  realizedRound(old, ['2021-01-04', '2021-01-04'], [sale({ date: '2021-01-04', code: '9102' })], [], at('2026-03-04', '20:40'));
  assert.deepEqual(rebuild(old)['acct-1']!.clues.map((c) => c.clue).sort(), ['closed_5_years', 'closed_older', 'symbol_stock']);
  const held = await open();
  positionsRound(held, DAY, [position({ code: '9109' })], [[openLot({ code: '9109' })]]);
  assert.deepEqual(rebuild(held)['acct-1']!.clues.filter((c) => c.what === 'venue').map((c) => c.clue), ['symbol_stock', 'never_closed']);
  assert.deepEqual(['2330', '0050', '006208', '00679B', '030001', '08123P', '71234U', '77801', '12345', '910001', '2881A'].map((s) => sinopac.symbolShape(s).slice(7)), // leak-ok: 公開的代號
    ['stock', 'etf', 'etf', 'etf', 'warrant', 'warrant', 'warrant', 'bond', 'bond', 'other', 'other']);
});

/** 前一次（3/2）庫存的批、後一次（3/3）的批、平倉與明細（沒寫日期的是 3/3）→ 每一件不見的批（reason 預設 lot_changed）的線索。 */
const movedOf = async (before: Json[], after: Json[], sold: [Record<string, Json>, Record<string, Json>[] | undefined][] = [], reason = 'lot_changed', covered = '2026-03-03') => {
  const db = await open();
  const held = (day: string, lots: Json[]) => {
    // 旁邊一直放著另一檔：整份變空的庫存要查兩次才採用。
    const groups = Map.groupBy([openLot({ code: '9109', price: 50.1 }), ...lots] as { code: string; cond: string; direction: string; quantity: number }[], (lot) => `${lot.code}|${lot.cond}`);
    positionsRound(db, day, [...groups.values()].map((list, id) => position({ id, code: list[0]!.code, cond: list[0]!.cond, direction: list[0]!.direction, quantity: list.reduce((n, lot) => n + lot.quantity, 0), price: averageOf(list) })), [...groups.values()]);
  };
  held('2026-03-02', before);
  held('2026-03-03', after);
  realizedRound(db, ['2026-03-02', covered], sold.map(([row], id) => sale({ date: '2026-03-03', id, ...row })), sold.map(([, lots]) => lots?.map((lot) => closedLot({ fee: 0, ...lot }))));
  const result = rebuild(db)['acct-1']!;
  assert.doesNotMatch(JSON.stringify(result.clues), /\d{3}/);
  assert.equal(readProgress(db)[0]!.checks.some((c) => c.what === 'open_lots' && c.reason === reason), true);
  return result.clues.filter((c) => c.what === 'open_lots').map((c) => (c.count === 1 ? c.clue : `${c.clue} ${c.count}`));
};

test('買進的批不見了，例一：庫存和平倉明細的價格寫法不同', async () => {
  // 庫存寫 50.1234，賣掉 400 股的明細寫 50.12；剩下的 600 股還是 50.1234。
  assert.deepEqual(await movedOf([openLot({ price: 50.1234 })], [openLot({ price: 50.1234, quantity: 600 })], [[{ quantity: 400, pnl: 400 }, [{ price: 50.12, quantity: 400 }]]]),
    ['moved_price_near', 'old_off_tick', 'new_off_tick', 'moved_closed', 'quantity_same', 'sale_known']);
});

test('買進的批不見了，例二：券商把同一天的好幾批改成一個均價', async () => {
  // 50 元 1,000 股與 51 元 1,000 股，隔天變成 50.5123 元 2,000 股：兩批都列，股數整組比。
  assert.deepEqual(await movedOf([openLot(), openLot({ price: 51 })], [openLot({ price: 50.5123, quantity: 2000 })]),
    ['moved_price_far 2', 'old_on_tick 2', 'new_off_tick 2', 'moved_held 2', 'quantity_same 2', 'sale_none 2']);
});

test('買進的批不見了：種類變了、買進日變了、之後買的、找不到、股數不一樣、同一段時間有平倉', async () => {
  assert.deepEqual(await movedOf([openLot()], [openLot({ quantity: 700, price: 48 })]), ['moved_price_far', 'old_on_tick', 'new_on_tick', 'moved_held', 'quantity_differs', 'sale_none']);
  assert.equal((await movedOf([openLot()], [openLot({ date: '2026-02-26' })]))[0], 'moved_day');
  assert.deepEqual(await movedOf([openLot()], [openLot({ date: '2026-03-03' })]), ['moved_later', 'old_on_tick', 'new_on_tick', 'same_kind', 'moved_held', 'quantity_same', 'sale_none']);
  assert.deepEqual(await movedOf([openLot()], [openLot({ date: '2026-03-03', quantity: 900 })]), ['moved_none', 'old_on_tick', 'sale_none'], '後來買的股數不同，不當成是它');
  assert.deepEqual(await movedOf([openLot()], []), ['moved_none', 'old_on_tick', 'sale_none']);
  // 平倉配到別種類的同一天那批：清單也是那一種。
  assert.deepEqual(await movedOf([openLot()], [], [[{ cond: 'MarginTrading', pnl: 1000 }, [{ cond: 'MarginTrading' }]]]), ['moved_kind', 'old_on_tick', 'new_on_tick', 'moved_closed', 'quantity_same', 'sale_known']);
  // 平掉一部分、還有庫存。
  assert.equal((await movedOf([openLot({ price: 50.1234 })], [openLot({ price: 50.12, quantity: 600 })], [[{ quantity: 400, pnl: 400 }, [{ price: 50.12, quantity: 400 }]]]))[3], 'moved_both');
  // ETF 差一檔也在萬分之五裡：兩邊都在升降單位上。
  assert.deepEqual((await movedOf([openLot({ code: '00999', price: 120 })], [openLot({ code: '00999', price: 120.05 })])).slice(0, 3), ['moved_price_near', 'old_on_tick', 'new_on_tick']);
  // 好幾批的挑價格最近的；不是不見的那一檔不看。
  assert.equal((await movedOf([openLot({ price: 50.1234 })], [openLot({ price: 60, quantity: 1 }), openLot({ price: 50.12 }), openLot({ price: 40, quantity: 1 })]))[0], 'moved_price_near');
  // 兩件互不相干：一件換價格、一件換種類，股數各比各的。
  assert.deepEqual((await movedOf([openLot(), openLot({ date: '2026-02-26', quantity: 300 })], [openLot({ price: 48 }), openLot({ date: '2026-02-26', quantity: 300, cond: 'MarginTrading' })])).filter((c) => /^(moved_[pk]|quantity)/.test(c)).sort(),
    ['moved_kind', 'moved_price_far', 'quantity_same 2']);
  const sums = async (...args: Parameters<typeof movedOf>) => (await movedOf(...args)).filter((c) => /^(moved_[pkd]|quantity)/.test(c)).sort();
  assert.deepEqual(await sums([openLot(), openLot({ cond: 'MarginTrading', quantity: 500 })], [openLot({ price: 48 })]), ['moved_price_far', 'quantity_same'], '換價格的只和同一種的比');
  assert.deepEqual(await sums([openLot(), openLot({ cond: 'MarginTrading', quantity: 500 })], [openLot({ cond: 'ShortSelling', direction: 'Sell', quantity: 1500 })]), ['moved_kind 2', 'quantity_same 2']);
  assert.deepEqual(await sums([openLot({ date: '2026-02-26', quantity: 300 }), openLot({ date: '2026-02-27', quantity: 700 })], [openLot({ date: '2026-02-25' })]), ['moved_day 2', 'quantity_same 2'], '兩天的合成一批');
  // 庫存少掉的是 51 元那批，平倉的明細寫的是 50 元那批。
  assert.deepEqual(await movedOf([openLot(), openLot({ price: 51 })], [openLot()], [[{}, [{}]]]), ['moved_matched', 'old_on_tick', 'new_on_tick', 'same_kind', 'quantity_same', 'sale_known']);
  assert.deepEqual(await sums([openLot(), openLot({ price: 51 })], [openLot({ quantity: 900 })], [[{ quantity: 600, pnl: 600 }, [{ quantity: 600 }]]]), ['quantity_differs']);
  assert.deepEqual(await sums([openLot(), openLot({ price: 51, date: '2026-02-26', quantity: 400 }), openLot({ price: 52, date: '2026-02-27', quantity: 600 })], [openLot()], [[{}, [{}]]]), ['quantity_same 2'], '少掉的兩批加起來');
  // 別檔新冒出來的、別檔的平倉、更早的平倉，都不算。
  const none = ['moved_none', 'old_on_tick', 'sale_none'];
  assert.deepEqual(await movedOf([openLot()], [openLot({ code: '9102' })]), none);
  assert.deepEqual(await movedOf([openLot()], [], [[{ code: '9102' }, [{ code: '9102' }]]]), none);
  assert.deepEqual(await movedOf([openLot({ date: '2026-02-26' })], [], [[{ date: '2026-03-02' }, [{ date: '2026-02-26', price: 48 }]]]), none);
  // 同一檔別種類的平倉，明細還沒查到：可能就是它。
  assert.deepEqual(await movedOf([openLot()], [], [[{ cond: 'MarginTrading' }, undefined]]), ['moved_none', 'old_on_tick', 'sale_unclear']);
  // 那幾天的已實現沒查到的，原因已經知道了，不猜。
  assert.deepEqual(await movedOf([openLot()], [], [], 'realized_missing', '2026-03-02'), []);
  // 不知道升降單位的不寫。
  assert.deepEqual(await movedOf([openLot({ code: '030999' })], []), ['moved_none', 'sale_none']);
});

test('買進的批不見了：同一天買的另一批在別的日子不見，股數不加在一起', async () => {
  const db = await open();
  const days: [string, Json[]][] = [['2026-03-02', [openLot(), openLot({ price: 51 })]], ['2026-03-03', [openLot({ price: 48 }), openLot({ price: 51 })]], ['2026-03-04', [openLot({ price: 48 }), openLot({ price: 49 })]]];
  for (const [day, lots] of days) positionsRound(db, day, [position({ quantity: 2000, price: averageOf(lots) })], [lots]);
  realizedRound(db, ['2026-03-02', '2026-03-04'], []);
  assert.deepEqual(rebuild(db)['acct-1']!.clues.filter((c) => c.clue.startsWith('quantity')), [{ what: 'open_lots', reason: 'lot_changed', clue: 'quantity_same', count: 2 }]);
});

test('買進的批不見了：會指錯方向的幾種（獨立查核找到的）', async () => {
  // 平倉配到今天才買的那一批，庫存少掉的是舊的。
  const today = { date: '2026-03-03', price: 52 };
  assert.deepEqual(await movedOf([openLot()], [openLot(today)], [[{ pnl: 300 }, [today]]]), ['moved_matched', 'old_on_tick', 'new_on_tick', 'same_kind', 'quantity_same', 'sale_known']);
  assert.deepEqual((await movedOf([openLot()], [openLot(today)], [[{ quantity: 300, pnl: 300 }, [{ ...today, quantity: 300 }]]]))[0], 'moved_none', '股數對不起來的，是平常的當沖');
  assert.equal((await movedOf([openLot()], [], [[{ pnl: 300 }, [today]]]))[0], 'moved_later', '今天的那批沒有留著：不是配錯');
  const old = { date: '2026-02-26', price: 48 };
  assert.equal((await movedOf([openLot()], [openLot({ ...old, quantity: 500 })], [[{ pnl: 3000 }, [old]]]))[0], 'moved_day', '更早買的不是今天才多出來的');
  // 之後買了兩批一樣多的，只拿一批比。
  assert.deepEqual((await movedOf([openLot()], [openLot(today), openLot({ ...today, price: 53 })])).at(-2), 'quantity_same');
  // 這段時間賣掉一部分，剩的又不見。
  assert.deepEqual(await movedOf([openLot()], [], [[{ quantity: 400, pnl: 400 }, [{ quantity: 400 }]]]), ['moved_none', 'old_on_tick', 'sale_known']);
  // 只少一部分的，拿少掉的股數去比。
  assert.equal((await movedOf([openLot()], [openLot({ quantity: 600 }), openLot({ date: '2026-03-03', quantity: 400 })]))[0], 'moved_later');
  // 前一次庫存那天就有平倉配到它：同一批算了兩次。
  assert.deepEqual(await movedOf([openLot()], [], [[{ date: '2026-03-02' }, [{}]]]), ['moved_none', 'old_on_tick', 'sale_that_day']);
  assert.equal((await movedOf([openLot({ quantity: 600 })], [], [[{ date: '2026-03-02', quantity: 400, pnl: 400 }, [{ quantity: 400 }]]])).at(-1), 'sale_none', '那天賣一部分、庫存已經更新的，沒有重複算');
  // 一批新冒出來的只當一次答案。
  assert.deepEqual((await movedOf([openLot(), openLot({ date: '2026-02-26', quantity: 500 })], [openLot({ price: 48 })])).filter((c) => c.startsWith('moved')), ['moved_none', 'moved_price_far', 'moved_held']);
  assert.deepEqual((await movedOf([openLot(), openLot({ date: '2026-02-26' })], [openLot({ date: '2026-03-03' })])).filter((c) => c.startsWith('moved')), ['moved_later', 'moved_held', 'moved_none']);
  // 今天買的分好幾個價位成交，平倉配到這幾批：加起來比。
  const parts = (...sizes: number[]) => sizes.map((quantity, i) => ({ date: '2026-03-03', price: 52 + i, quantity }));
  const matched = async (before: Json[], after: Record<string, Json>[], sold: Record<string, Json>[]) => (await movedOf(before, after.map((lot) => openLot(lot)), [[{ pnl: 300, quantity: sold.reduce((n, lot) => n + ((lot.quantity as number | undefined) ?? 1000), 0) }, sold]])).filter((c) => /^(moved|quantity)/.test(c));
  for (const sizes of [[500, 500], [600, 400]]) assert.deepEqual(await matched([openLot()], parts(...sizes), parts(...sizes)), ['moved_matched', 'quantity_same'], String(sizes));
  assert.deepEqual(await matched([openLot({ quantity: 500 }), openLot({ price: 51, quantity: 500 })], parts(1000), parts(1000)), ['moved_matched 2', 'quantity_same 2']);
  assert.deepEqual(await matched([openLot()], parts(700), [{ ...parts(700)[0], quantity: 300 }]), ['moved_none'], '留著的加平掉的剛好湊成的不算');
  // 庫存裡原本就有的一批只多平掉 500 股：只配股數一樣的那件。
  assert.deepEqual(await matched([openLot(), openLot({ price: 51, quantity: 500 }), openLot({ price: 52 })], [{ price: 52 }], [{ price: 52, quantity: 500 }]), ['moved_none', 'moved_matched', 'quantity_same']);
  // 只有買進日不同的，比平常的當沖更像。
  assert.equal((await movedOf([openLot()], [openLot({ date: '2026-02-26' }), openLot(today)], [[{ pnl: 300 }, [today]]]))[0], 'moved_day');
  assert.equal((await movedOf([openLot({ cond: 'MarginTrading' })], [openLot({ date: '2026-02-26' }), openLot({ date: '2026-02-26', cond: 'MarginTrading' })])).includes('same_kind'), true);
  // 股數剛好一樣的先配：另一件不拿同一批當答案；一樣多的兩件各配一批。
  assert.deepEqual((await movedOf([openLot(), openLot({ price: 51, quantity: 500 })], [openLot({ date: '2026-02-26', price: 48, quantity: 500 })])).filter((c) => /^(moved_[dn]|quantity)/.test(c)), ['moved_none', 'moved_day', 'quantity_same']);
  assert.equal((await movedOf([openLot(), openLot({ price: 51 })], [openLot(today), openLot({ ...today, price: 53 })]))[0], 'moved_later 2');
  // 融資變現股、買進日變成今天。
  assert.deepEqual(await movedOf([openLot({ cond: 'MarginTrading' })], [openLot({ date: '2026-03-03' })]), ['moved_later', 'old_on_tick', 'new_on_tick', 'other_kind', 'moved_held', 'quantity_same', 'sale_none']);
  // 好幾筆平倉只有一筆缺明細。
  assert.equal((await movedOf([openLot(), openLot({ price: 51 })], [openLot({ price: 51 })], [[{ cond: 'MarginTrading' }, undefined], [{ cond: 'ShortSelling', price: 49 }, [{ cond: 'ShortSelling', date: '2026-02-26' }]]])).at(-1), 'sale_unclear');
  // 前後兩次庫存，別種類的明細有一次沒查到：分不出是不是新冒出來的。
  const margin = openLot({ cond: 'MarginTrading' });
  const elsewhere = await open();
  for (const [day, price] of [['2026-03-02', 50], ['2026-03-03', 48]] as const) positionsRound(elsewhere, day, [position({ price }), position({ id: 1, code: '9109' })], [[openLot({ price })], undefined]);
  realizedRound(elsewhere, ['2026-03-02', '2026-03-03'], []);
  assert.equal(rebuild(elsewhere)['acct-1']!.clues.some((c) => c.clue === 'moved_price_far'), true, '別檔的沒查到不影響');
  for (const gap of [0, 1]) {
    const db = await open();
    const other = [position({ code: '9109', price: 50.1 }), [openLot({ code: '9109', price: 50.1 })]] as const;
    positionsRound(db, '2026-03-02', [other[0], position({ id: 1 }), position({ id: 2, cond: 'MarginTrading' })], [[...other[1]], [openLot()], gap ? [margin] : undefined]);
    positionsRound(db, '2026-03-03', [other[0], position({ id: 1, cond: 'MarginTrading' })], [[...other[1]], gap ? undefined : [margin]]);
    realizedRound(db, ['2026-03-02', '2026-03-03'], []);
    assert.deepEqual(rebuild(db)['acct-1']!.clues.filter((c) => c.reason === 'lot_changed').map((c) => c.clue), ['moved_unsure', 'old_on_tick', 'sale_none']);
  }
});

test('買進的批不見了：後一次庫存之後才平倉的，不是答案', async () => {
  const db = await open();
  positionsRound(db, '2026-03-02', [position()], [[openLot()]]);
  positionsRound(db, '2026-03-03', [position({ price: 48 })], [[openLot({ price: 48 })]]);
  realizedRound(db, ['2026-03-02', '2026-03-04'], [sale({ date: '2026-03-04', pnl: 3000 })], [[closedLot({ price: 48 })]]);
  assert.deepEqual(rebuild(db)['acct-1']!.clues.filter((c) => c.reason === 'lot_changed').map((c) => c.clue), ['moved_price_far', 'old_on_tick', 'new_on_tick', 'moved_held', 'quantity_same', 'sale_none']);
});

test('升降單位：股票六段、ETF 兩段，落在上面的才算；別種商品不知道', () => {
  const on = (symbol: string, ...prices: string[]) => prices.map((p) => sinopac.onTick(symbol, toDecimal(p)!));
  assert.deepEqual(on('9101', '9.99', '10', '10.01', '49.95', '50.05', '50.1', '99.95', '100.1', '100.5', '500.5', '501', '999', '1001', '1005', '50.123'),
    [undefined, true, false, true, false, true, false, false, true, false, true, true, false, true, false]);
  // 升降單位是 1 分的那一段，寫到分的均價也會在上面：看不出來。
  assert.deepEqual(on('00999', '49.99', '50.01', '50.05', '120.05', '49.991'), [undefined, false, true, true, false]);
  assert.deepEqual([...on('030999', '1'), ...on('9101', '0', '-1')], [undefined, undefined, undefined]);
});
