// 對不上的是哪一種情況（src/clues.ts）：狀態印給人看、拿去查原因用的；只有形狀與個數。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readProgress, rebuild } from '../src/index.ts';
import type { Json } from '../src/index.ts';
import { sinopac } from '../src/sinopac.ts';
import { at, closedLot, open, openLot, position, positionsRound, realizedRound, sale } from './support/kit.ts';

const DAY = '2026-03-04';
/** 只有一筆平倉時的形狀。沒改的那一筆：成交 51,500、買進 50,000、明細的手續費 71。 */
const cluesOf = async (row: Record<string, Json>, lots: Record<string, Json>[] = [{}], more: Json[] = []) => {
  const db = await open();
  realizedRound(db, [DAY, DAY], [sale(row), ...more], [lots.map((lot) => closedLot(lot))]);
  return rebuild(db)['acct-1']!;
};
const names = async (...args: Parameters<typeof cluesOf>) => (await cluesOf(...args)).clues.filter((c) => c.what !== 'venue').map((c) => `${c.what} ${c.reason} ${c.clue} ${c.count}`);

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
  assert.deepEqual(await trouble({ price: -1.5, cost: -1500, cond: 'MarginTrading' }), expected('kind_margin', 'price_negative', 'cost_not_positive', 'all_lots'));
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
  assert.deepEqual(rebuild(held)['acct-1']!.clues.map((c) => c.clue), ['symbol_stock', 'never_closed']);
  assert.deepEqual(['2330', '0050', '006208', '00679B', '030001', '08123P', '71234U', '77801', '12345', '910001', '2881A'].map((s) => sinopac.symbolShape(s).slice(7)), // leak-ok: 公開的代號
    ['stock', 'etf', 'etf', 'etf', 'warrant', 'warrant', 'warrant', 'bond', 'bond', 'other', 'other']);
});
