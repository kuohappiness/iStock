// 虛構帳務算出來的整理層，和寫死的答案一樣（AC-1-1、AC-1-12），以及整份重算、合併、匯出（AC-1-2、1-6、1-9 的一部分）。
// 〈寫好的一週〉的答案是照手續費與稅的規定另外手算的，不是從產生器或整理層抄來的。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';
import { rebuild } from '../src/index.ts';
import { loadSample, makeSample, playSample, SAMPLE_ACCOUNT } from '../src/sample.ts';
import type { SampleTrade } from '../src/sample.ts';
import { all, dumpDerived, dumpRaw, open } from './support/kit.ts';
import type { Row } from './support/kit.ts';

const [MON, TUE, WED, THU, FRI] = ['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06'] as const;
const WEEK: SampleTrade[] = [
  { day: MON, act: 'open', symbol: '9101', quantity: 1000, price: 5000 }, // 分批買
  { day: MON, act: 'open', symbol: '9103', cond: 'MarginTrading', quantity: 1000, price: 10000 },
  { day: MON, act: 'open', symbol: '9104', cond: 'ShortSelling', quantity: 1000, price: 8000 },
  { day: MON, act: 'open', symbol: '9106', quantity: 1000, price: 4000 },
  { day: MON, act: 'open', symbol: '9107', quantity: 1000, price: 2000 }, // 同一天、同價的兩筆
  { day: MON, act: 'open', symbol: '9107', quantity: 1000, price: 2000 },
  { day: MON, act: 'open', symbol: '9108', quantity: 1000, price: 4000 },
  { day: TUE, act: 'open', symbol: '9101', quantity: 1000, price: 5200 },
  { day: TUE, act: 'open', symbol: '9102', quantity: 2000, price: 3000 }, // 當沖
  { day: TUE, act: 'close', symbol: '9102', quantity: 2000, price: 3050 },
  { day: WED, act: 'open', symbol: '9101', cond: 'MarginTrading', quantity: 1000, price: 5100 }, // 同一檔同時有現股和融資
  { day: WED, act: 'open', symbol: '9105', quantity: 40, price: 20050 }, // 零股
  { day: WED, act: 'close', symbol: '9107', quantity: 1000, price: 2100 },
  { day: WED, act: 'close', symbol: '9107', quantity: 1000, price: 2100 },
  { day: WED, act: 'close', symbol: '9108', quantity: 1000, price: 4100 }, // 隔天更正成 41.5
  { day: THU, act: 'close', symbol: '9101', quantity: 1500, price: 5500 }, // 一次賣掉兩批，第二批只賣一半
  { day: THU, act: 'close', symbol: '9104', cond: 'ShortSelling', quantity: 1000, price: 7500, interest: 3, borrowFee: 64 },
  { day: THU, act: 'gift', symbol: '9106', quantity: 50, price: 0 }, // 配股
  { day: FRI, act: 'close', symbol: '9103', cond: 'MarginTrading', quantity: 1000, price: 9800, interest: 35 },
];
const week = () => playSample({ trades: WEEK, until: FRI, collectFrom: MON, corrections: [{ symbol: '9108', closeDay: WED, price: 4150, from: THU }] });

describe('AC-1-1 寫好的一週', async () => {
  const db = await open();
  loadSample(db, week());
  rebuild(db);
  const table = (sql: string) => all(db, sql).map((r) => Object.values(r).join(' '));

  test('每一筆平倉：損益是券商的，平倉的稅費是倒推的（AC-1-12）', () => {
    assert.deepEqual(table('SELECT close_day, venue, symbol, kind, direction, quantity, price, pnl, close_cost, day_trade_quantity, lots_complete FROM v_realized ORDER BY close_day, venue, symbol, kind'), [
      '2026-03-03 TPEX 9102 cash long 2000 30.5 738 177 2000 1',
      '2026-03-04 TPEX 9108 cash long 1000 41.5 1260 183 0 1',
      '2026-03-04 TWSE 9107 cash long 1000 21 880 92 0 1',
      '2026-03-04 TWSE 9107 cash long 1000 21 880 92 0 1',
      '2026-03-05 TPEX 9104 short short 1000 75 4473 106 0 1',
      '2026-03-05 TWSE 9101 cash long 1500 55 6028 364 0 1',
      '2026-03-06 TWSE 9103 margin long 1000 98 -2610 433 0 1',
    ]);
  });

  test('每一筆平倉配到的批', () => {
    assert.deepEqual(table('SELECT close_day, symbol, kind, lot_no, open_day, quantity, open_price, close_price, fee, tax, interest, borrow_fee, day_trade FROM v_closed_lot ORDER BY close_day, symbol, lot_no'), [
      '2026-03-03 9102 cash 1 2026-03-03 2000 30 30.5 85 0 0 0 1',
      '2026-03-04 9107 cash 1 2026-03-02 1000 20 21 28 0 0 0 0',
      '2026-03-04 9107 cash 1 2026-03-02 1000 20 21 28 0 0 0 0',
      '2026-03-04 9108 cash 1 2026-03-02 1000 40 41.5 57 0 0 0 0',
      '2026-03-05 9101 cash 1 2026-03-02 1000 50 55 71 0 0 0 0',
      '2026-03-05 9101 cash 2 2026-03-03 500 52 55 37 0 0 0 0',
      '2026-03-05 9104 short 1 2026-03-02 1000 80 75 114 240 3 64 0',
      '2026-03-06 9103 margin 1 2026-03-02 1000 100 98 142 0 35 0 0',
    ]);
  });

  test('還沒平倉的批：賣掉一半的寫剩下的；配股是 0 元的一批', () => {
    assert.deepEqual(table('SELECT as_of_day, open_day, symbol, kind, direction, quantity, price, fee FROM v_open_lot ORDER BY symbol, kind, open_day'), [
      '2026-03-06 2026-03-03 9101 cash long 500 52 37',
      '2026-03-06 2026-03-04 9101 margin long 1000 51 72',
      '2026-03-06 2026-03-04 9105 cash long 40 200.5 20',
      '2026-03-06 2026-03-02 9106 cash long 1000 40 57',
      '2026-03-06 2026-03-05 9106 cash long 50 0 0',
    ]);
  });

  test('交易流水：每一次買、每一次賣；融券的建立是賣出；配股不是買賣', () => {
    assert.deepEqual(table("SELECT trading_day, symbol, kind, role, side, quantity, price, COALESCE(fee, '-'), COALESCE(tax, '-'), day_trade_quantity, complete FROM v_trade ORDER BY trading_day, symbol, kind, role"), [
      '2026-03-02 9101 cash open buy 1000 50 71 0 0 1',
      '2026-03-02 9103 margin open buy 1000 100 142 0 0 1',
      '2026-03-02 9104 short open sell 1000 80 114 240 0 1',
      '2026-03-02 9106 cash open buy 1000 40 57 - 0 1',
      '2026-03-02 9107 cash open buy 2000 20 56 0 0 1',
      '2026-03-02 9108 cash open buy 1000 40 57 0 0 1',
      '2026-03-03 9101 cash open buy 1000 52 74 - 0 1',
      '2026-03-03 9102 cash close sell 2000 30.5 - - 2000 1',
      '2026-03-03 9102 cash open buy 2000 30 85 0 2000 1',
      '2026-03-04 9101 margin open buy 1000 51 72 - 0 1',
      '2026-03-04 9105 cash open buy 40 200.5 20 - 0 1',
      '2026-03-04 9107 cash close sell 1000 21 - - 0 1',
      '2026-03-04 9107 cash close sell 1000 21 - - 0 1',
      '2026-03-04 9108 cash close sell 1000 41.5 - - 0 1',
      '2026-03-05 9101 cash close sell 1500 55 - - 0 1',
      '2026-03-05 9104 short close buy 1000 75 - - 0 1',
      '2026-03-06 9103 margin close sell 1000 98 - - 0 1',
    ]);
  });

  test('每日庫存：均價照價格的位數四捨五入，融券是另一個方向', () => {
    assert.deepEqual(table('SELECT trading_day, symbol, kind, direction, quantity, avg_price, last_price, unrealized FROM v_position_day WHERE trading_day IN (?, ?) ORDER BY trading_day, symbol, kind'.replace('?', `'${TUE}'`).replace('?', `'${FRI}'`)), [
      '2026-03-03 9101 cash long 2000 51 51 0',
      '2026-03-03 9103 margin long 1000 100 101 1000',
      '2026-03-03 9104 short short 1000 80 81 -1000',
      '2026-03-03 9106 cash long 1000 40 41 1000',
      '2026-03-03 9107 cash long 2000 20 21 2000',
      '2026-03-03 9108 cash long 1000 40 41 1000',
      '2026-03-06 9101 cash long 500 52 53 500',
      '2026-03-06 9101 margin long 1000 51 52 1000',
      '2026-03-06 9105 cash long 40 200.5 201.5 40',
      '2026-03-06 9106 cash long 1050 38.1 41 3050',
    ]);
  });

  test('只有配股要使用者確認；五天的庫存與已實現都查過', () => {
    assert.deepEqual(table('SELECT what, day, symbol, expected, actual, unit, reason, handled FROM v_check_item'), ['quantity 2026-03-05 9106 1000 1050 share stock_dividend 0']);
    assert.deepEqual(table('SELECT what, COUNT(*), MIN(day), MAX(day), MIN(state) FROM v_covered_day GROUP BY what'), ['positions 5 2026-03-02 2026-03-06 ok', 'realized 5 2026-03-02 2026-03-06 ok']);
  });
});

describe('虛構的兩年', async () => {
  const sample = makeSample(1);
  const db = await open();
  loadSample(db, sample);
  rebuild(db);
  const { answers } = sample;
  const kindOf = { Cash: 'cash', MarginTrading: 'margin', ShortSelling: 'short' } as const;
  const lines = (list: Iterable<unknown[]>) => [...list].map((r) => r.join(' ')).sort();
  const view = (sql: string) => lines(all(db, sql).map((r) => Object.values(r)));

  test('用到的情況都有', () => {
    assert.equal(sample.days.length, 522);
    const count = (sql: string) => Object.values(all(db, sql)[0]!)[0];
    assert.ok(Number(count("SELECT COUNT(*) FROM v_realized WHERE kind = 'short'")) > 10);
    assert.ok(Number(count("SELECT COUNT(*) FROM v_realized WHERE kind = 'margin'")) > 10);
    assert.ok(Number(count('SELECT COUNT(*) FROM v_realized WHERE day_trade_quantity > 0')) > 5);
    assert.ok(Number(count('SELECT COUNT(*) FROM (SELECT realized_id FROM closed_lot GROUP BY realized_id HAVING COUNT(*) > 1)')) > 5);
  });
  test('平倉、損益與倒推的稅費和券商記的帳一樣', () => {
    assert.deepEqual(view('SELECT close_day, symbol, kind, quantity, price, pnl, close_cost FROM v_realized'), lines(answers.sales.map((s) => [s.closeDay, s.symbol, kindOf[s.cond], s.quantity, s.price, s.pnl, s.closeCost])));
    assert.deepEqual(view('SELECT close_day, symbol, kind, open_day, quantity, open_price, fee FROM v_closed_lot'), lines(answers.sales.flatMap((s) => s.lots.map((l) => [s.closeDay, s.symbol, kindOf[s.cond], l.openDay, l.quantity, l.price, l.fee]))));
  });
  test('交易流水：每一次建立的股數、價格、手續費和券商記的帳一樣，沒有少也沒有多', () => {
    assert.deepEqual(view("SELECT trading_day, symbol, kind, quantity, price, fee, complete FROM v_trade WHERE role = 'open'"), lines(answers.openings.map((o) => [o.day, o.symbol, kindOf[o.cond], o.quantity, o.price, o.fee, 1])));
    assert.deepEqual(view("SELECT trading_day, symbol, kind, quantity, price, complete FROM v_trade WHERE role = 'close'"), lines(answers.sales.map((s) => [s.closeDay, s.symbol, kindOf[s.cond], s.quantity, s.price, 1])));
  });
  test('每一天的庫存和券商記的一樣；沒查到的兩天沒有資料，不用前一天的填', () => {
    const missed = new Set(['2024-08-15', '2025-07-03']);
    const expected = [...answers.positions].filter(([day]) => day >= '2024-04-01' && !missed.has(day)).flatMap(([day, held]) => [...held].map(([key, quantity]) => [day, key.replace(/\|.*/, ''), kindOf[key.replace(/.*\|/, '') as keyof typeof kindOf], quantity]));
    assert.deepEqual(view('SELECT trading_day, symbol, kind, quantity FROM v_position_day'), lines(expected));
    assert.deepEqual(all(db, "SELECT DISTINCT trading_day FROM v_position_day WHERE late = 1").map((r) => r.trading_day), ['2024-06-12', '2025-02-20']);
    assert.deepEqual(view('SELECT open_day, symbol, kind, quantity, price, fee FROM v_open_lot'), lines(answers.openLots.map((l) => [l.openDay, l.symbol, kindOf[l.cond], l.quantity, l.price, l.fee])));
  });
  test('沒有要確認的事；每一筆交易的來源加起來等於它的股數', () => {
    assert.deepEqual(all(db, 'SELECT * FROM v_check_item'), []);
    assert.deepEqual(all(db, 'SELECT t.trade_id FROM trade t JOIN trade_part p USING (trade_id) GROUP BY t.trade_id HAVING SUM(p.quantity) <> t.quantity'), []);
    assert.deepEqual(all(db, `SELECT p.trade_id FROM trade_part p LEFT JOIN closed_lot c ON p.what = 'closed_lot' AND c.realized_id = p.ref_id AND c.lot_no = p.lot_no LEFT JOIN open_lot o ON p.what = 'open_lot' AND o.lot_id = p.ref_id
      LEFT JOIN realized r ON p.what = 'realized' AND r.realized_id = p.ref_id WHERE COALESCE(c.quantity, o.quantity, r.quantity, -1) <> p.quantity`), []);
  });

  test('AC-1-2 整理層整個刪掉重算，一個位元都不差；原始層沒有變；只用原始層另外算也一樣', async () => {
    const [derived, raw] = [dumpDerived(db), dumpRaw(db)];
    rebuild(db);
    assert.equal(dumpDerived(db), derived);
    assert.equal(dumpRaw(db), raw);
    const other = await open();
    loadSample(other, sample);
    rebuild(other);
    assert.equal(dumpDerived(other), derived);
  });
  test('每一年的已實現加起來是寫死的數字（產生器或算法變了就會看到）', () => {
    const rows = all(db, "SELECT substr(close_day, 1, 4) AS year, COUNT(*) AS n, SUM(pnl) AS pnl, SUM(close_cost) AS cost FROM v_realized GROUP BY 1 ORDER BY 1");
    assert.deepEqual(rows, PINNED);
  });
});
const PINNED: Row[] = [{ year: '2024', n: 109, pnl: -23_871, cost: 65_375 }, { year: '2025', n: 107, pnl: 180_599, cost: 73_729 }];

test('往回補沒做完、偶爾漏掉幾次：股數和券商記的不一樣的買進，一定標不齊', async () => {
  const random = (n: number) => (key: string) => Number.parseInt(createHash('sha256').update(`${n}${key}`).digest('hex').slice(0, 4), 16) / 65536;
  let wrong = 0;
  for (const [seed, skip] of [[1, (key: string) => key.startsWith('backfill')], [3, (key: string) => key.startsWith('backfill')], [2, (key: string) => random(2)(key) < (key.includes('lots') ? 0.05 : 0.2)]] as const) {
    const sample = makeSample(seed);
    const right = new Map(sample.answers.openings.map((o) => [`${o.day}|${o.symbol}|${o.cond}|${o.price}`, o.quantity]));
    const db = await open();
    const skipped = new Set<string>();
    loadSample(db, { ...sample, steps: sample.steps.filter((s) => 'symbol' in s || !(skipped.has(s.parentKey ?? '') || skip(s.key)) || !skipped.add(s.key)) });
    rebuild(db);
    const names: Record<string, string> = { cash: 'Cash', margin: 'MarginTrading', short: 'ShortSelling' };
    for (const t of all(db, "SELECT trading_day, symbol, kind, price, quantity, complete FROM v_trade WHERE role = 'open'")) {
      if (t.quantity === right.get(`${t.trading_day}|${t.symbol}|${names[String(t.kind)]}|${t.price}`)) continue;
      wrong++;
      assert.equal(t.complete, 0, JSON.stringify(t));
    }
  }
  assert.ok(wrong > 5, `真的有算不出來的才算試過（${wrong}）`);
});

test('同一個種子每次都一樣，換種子就不一樣', () => {
  assert.equal(JSON.stringify(makeSample(3).steps), JSON.stringify(makeSample(3).steps));
  assert.notEqual(JSON.stringify(makeSample(3).steps), JSON.stringify(makeSample(4).steps));
  assert.equal(SAMPLE_ACCOUNT, 'sample-1');
});
