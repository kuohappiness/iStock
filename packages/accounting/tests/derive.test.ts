// 整理層的規則：採不採用（AC-1-5）、明細沒補齊（AC-1-10）、書號換了（AC-1-11）、倒推（AC-1-12）、轉市場（AC-1-2）、看不懂的與對不上的。
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { rebuild, recordSymbol, setCheckState } from '../src/index.ts';
import type { Json } from '../src/index.ts';
import { all, at, closedLot, dumpDerived, open, openLot, position, positionsRound, realizedRound, record, sale } from './support/kit.ts';

type Db = Awaited<ReturnType<typeof open>>;
const [MON, TUE, WED, THU, FRI] = ['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06'] as const;
const table = (db: Db, sql: string) => { rebuild(db); return all(db, sql).map((r) => Object.values(r).join(' ')); };
const REALIZED = 'SELECT close_day, symbol, quantity, pnl, lots_complete FROM v_realized ORDER BY close_day, pnl';
const CHECKS = "SELECT what, day, COALESCE(symbol, '-'), COALESCE(expected, '-'), COALESCE(actual, '-'), reason FROM v_check_item ORDER BY what, day, symbol, reason";
const HELD = 'SELECT trading_day, symbol, quantity FROM v_position_day ORDER BY trading_day, symbol';
const TRADES = 'SELECT trading_day, side, quantity, complete FROM v_trade ORDER BY trading_day, side';
const minutes = (n: number) => n * 60_000_000;

describe('AC-1-5 已實現變少的先不採用', () => {
  const two = [sale(), sale({ id: 1, pnl: 2000, price: 52.5 })];
  const lots = [[closedLot()], [closedLot()]];
  const start = async () => { const db = await open(); realizedRound(db, [WED, WED], two, lots); return db; };
  const both = [`${WED} 9101 1000 1000 1`, `${WED} 9101 1000 2000 1`];
  for (const [name, rows, actual] of [['回空的', [], 0], ['少一筆', [two[0]!], 1]] as [string, Json[], number][]) {
    test(`${name}：前面的資料不變、列成可疑；隔 10 分鐘再查一樣才採用`, async () => {
      const db = await start();
      const t = at(THU, '20:30');
      realizedRound(db, [WED, WED], rows, [], t);
      assert.deepEqual(table(db, REALIZED), both);
      assert.deepEqual(table(db, CHECKS), [`realized ${WED} - 2 ${actual} fewer`]);
      realizedRound(db, [WED, WED], rows, [], t + minutes(9));
      assert.deepEqual(table(db, REALIZED), both, '還不到 10 分鐘');
      realizedRound(db, [WED, WED], rows, [], t + minutes(10));
      assert.deepEqual(table(db, REALIZED), both.slice(0, actual));
      assert.deepEqual(table(db, CHECKS), []);
    });
  }
  test('再查又變了就重新等；查到原本的筆數，可疑就消掉', async () => {
    const db = await start();
    const t = at(THU, '20:30');
    realizedRound(db, [WED, WED], [], [], t);
    realizedRound(db, [WED, WED], [two[0]!], [], t + minutes(10));
    realizedRound(db, [WED, WED], [], [], t + minutes(20));
    assert.deepEqual(table(db, REALIZED), both, '三次裡沒有連續兩次一樣');
    realizedRound(db, [WED, WED], two, [], t + minutes(30));
    assert.deepEqual(table(db, REALIZED), both);
    assert.deepEqual(table(db, CHECKS), []);
    realizedRound(db, [WED, WED], [], [], t + minutes(40));
    assert.deepEqual(table(db, REALIZED), both, '消掉之後的第一次要重新等');
  });
  test('只有一天變少，那一次查到的別天也不採用；之後正常的一次沒蓋到那一天，還是列著', async () => {
    const db = await start();
    realizedRound(db, [WED, THU], [sale({ id: 0, date: THU, pnl: 3000, price: 53.5 })], [[closedLot()]], at(THU, '20:30'));
    assert.deepEqual(table(db, REALIZED), both);
    assert.deepEqual(table(db, 'SELECT day, state FROM v_covered_day'), [`${WED} ok`]);
    realizedRound(db, [THU, FRI], [sale({ id: 0, date: THU, pnl: 3000, price: 53.5 })], [[closedLot()]], at(FRI, '20:30'));
    assert.deepEqual(table(db, REALIZED), [...both, `${THU} 9101 1000 3000 1`]);
    assert.deepEqual(table(db, CHECKS), [`realized ${WED} - 2 0 fewer`]);
  });
  test('變多、筆數一樣但內容更正的，直接採用', async () => {
    const db = await start();
    realizedRound(db, [WED, WED], [two[0]!, sale({ id: 1, pnl: 2100, price: 52.6 })], [undefined, [closedLot()]], at(THU));
    assert.deepEqual(table(db, REALIZED), [both[0], `${WED} 9101 1000 2100 1`]);
  });
  test('失敗的、換不乾淨帳號的不算查到', async () => {
    const db = await start();
    record(db, { query: 'realized', from: WED, to: WED, fetchedAt: at(THU), error: 'TIMEOUT' });
    assert.equal(record(db, { query: 'realized', from: WED, to: WED, fetchedAt: at(THU, '20:40'), rows: [{ x: 'fake-acct 0001' }] }).stored, 'rejected');
    assert.deepEqual(table(db, REALIZED), both);
    assert.deepEqual(table(db, CHECKS), []);
  });
});

describe('AC-1-5 庫存整個帳戶變空的先不採用', () => {
  const start = async () => { const db = await open(); positionsRound(db, MON, [position()], [[openLot()]]); return db; };
  test('連續兩天回空的、看不到平倉：一直是可疑，前面的不變', async () => {
    const db = await start();
    positionsRound(db, TUE, [], [], { time: '20:30' });
    positionsRound(db, TUE, [], [], { time: '20:45' });
    positionsRound(db, WED, []);
    assert.deepEqual(table(db, HELD), [`${MON} 9101 1000`]);
    assert.deepEqual(table(db, CHECKS), [`positions ${TUE} - 1 0 empty`, `positions ${WED} - 1 0 empty`]);
    assert.deepEqual(table(db, "SELECT day, state FROM v_covered_day WHERE what = 'positions' ORDER BY day"), [`${MON} ok`, `${TUE} suspicious`, `${WED} suspicious`]);
    assert.deepEqual(table(db, "SELECT as_of_day FROM v_open_lot"), [MON]);
  });
  test('看得到平倉，隔 10 分鐘再查還是空的才採用；只平掉一部分的不算', async () => {
    for (const [quantity, held] of [[1000, 'ok'], [900, 'suspicious']] as const) {
      const db = await start();
      realizedRound(db, [MON, TUE], [sale({ date: TUE, quantity })], [[closedLot({ quantity })]], at(TUE, '20:00'));
      positionsRound(db, TUE, [], [], { time: '20:30' });
      const state = () => table(db, `SELECT state FROM v_covered_day WHERE what = 'positions' AND day = '${TUE}'`);
      assert.deepEqual(state(), ['suspicious'], '第一次');
      positionsRound(db, TUE, [], [], { time: '20:39' });
      assert.deepEqual(state(), ['suspicious'], '還不到 10 分鐘');
      positionsRound(db, TUE, [], [], { time: '20:40' });
      assert.deepEqual(state(), [held]);
    }
  });
  test('賣光的還列著、寫 0 股：當成沒有；全部都是 0 股和空的一樣要確認', async () => {
    const db = await start();
    positionsRound(db, TUE, [position({ quantity: 0 }), position({ id: 1, code: '9102' })], [undefined, [openLot({ code: '9102', date: TUE })]]);
    assert.deepEqual(table(db, HELD), [`${MON} 9101 1000`, `${TUE} 9102 1000`]);
    positionsRound(db, WED, [position({ id: 1, code: '9102', quantity: 0 })]);
    assert.deepEqual(table(db, `SELECT state FROM v_covered_day WHERE what = 'positions' AND day = '${WED}'`), ['suspicious']);
  });
});

describe('一天的庫存以第一次完整的為準', () => {
  test('後來再查的不蓋掉；使用者按更新查到的不算；明細不齊的換成後來完整的', async () => {
    const db = await open();
    positionsRound(db, MON, [position({ quantity: 500 })], [[openLot({ quantity: 500 })]], { time: '10:00', purpose: 'manual' });
    positionsRound(db, MON, [position()], [undefined], { time: '20:30' });
    assert.deepEqual(table(db, `${HELD.replace('quantity', 'quantity, lots_complete')}`), [`${MON} 9101 1000 0`]);
    assert.deepEqual(table(db, CHECKS), [`position_lots ${MON} 9101 1000 - missing`]);
    positionsRound(db, MON, [position({ quantity: 2000 })], [[openLot({ quantity: 2000 })]], { time: '20:40' });
    positionsRound(db, MON, [position({ quantity: 3000 })], [[openLot({ quantity: 3000 })]], { time: '20:50' });
    positionsRound(db, MON, [position({ quantity: 4000 })], [[openLot({ quantity: 4000 })]], { at: at(TUE, '08:00'), purpose: 'late' });
    assert.deepEqual(table(db, 'SELECT trading_day, quantity, late, lots_complete FROM v_position_day'), [`${MON} 2000 0 1`]);
    assert.deepEqual(table(db, CHECKS), []);
  });
  test('和前一天一模一樣的那天：清單沒有重複存，明細照樣掛得上', async () => {
    const db = await open();
    for (const day of [MON, TUE]) positionsRound(db, day, [position()], [[openLot()]]);
    assert.deepEqual(table(db, 'SELECT trading_day, quantity, lots_complete FROM v_position_day'), [`${MON} 1000 1`, `${TUE} 1000 1`]);
    assert.deepEqual(table(db, 'SELECT as_of_day, open_day, quantity FROM v_open_lot'), [`${TUE} ${MON} 1000`]);
  });
  test('同一檔、同一種分成兩筆的合成一列，均價照股數加權', async () => {
    const db = await open();
    positionsRound(db, MON, [position({ price: 50 }), position({ id: 1, quantity: 500, price: 53, pnl: 7 })], [[openLot()], [openLot({ quantity: 500, price: 53 })]]);
    assert.deepEqual(table(db, 'SELECT quantity, avg_price, unrealized FROM v_position_day'), ['1500 51 1007']);
  });
});

describe('AC-1-10 明細還沒補齊', () => {
  const list = [sale({ date: WED })];
  test('那筆平倉標不齊、列進要確認的事；補齊後標記消失，股數不變，買進也出現', async () => {
    const db = await open();
    const id = realizedRound(db, [WED, WED], list);
    assert.deepEqual(table(db, TRADES), [`${WED} sell 1000 0`]);
    assert.deepEqual(table(db, "SELECT COALESCE(close_cost, 'x'), COALESCE(day_trade_quantity, 'x') FROM v_realized"), ['x x']);
    assert.deepEqual(table(db, CHECKS), [`realized_lots ${WED} 9101 1000 - missing`]);
    record(db, { query: 'realized_lots', fetchedAt: at(THU), parent: { fetch: id, seq: 0 }, rows: [closedLot({ quantity: 600 }), closedLot({ quantity: 400, date: TUE })] });
    assert.deepEqual(table(db, TRADES), [`${MON} buy 600 1`, `${TUE} buy 400 1`, `${WED} sell 1000 1`]);
    assert.deepEqual(table(db, CHECKS), []);
  });
  test('同一檔有一筆的明細沒補到，之前的買進可能少算：也標不齊', async () => {
    const db = await open();
    realizedRound(db, [WED, THU], [sale({ date: WED }), sale({ id: 1, date: THU })], [[closedLot()], undefined]);
    assert.deepEqual(table(db, TRADES), [`${MON} buy 1000 0`, `${WED} sell 1000 1`, `${THU} sell 1000 0`]);
  });
  for (const [name, rows, reason] of [
    ['股數加起來不對', [closedLot({ quantity: 999 })], 'quantity'], ['掛到別檔', [closedLot({ code: '9102' })], 'other_item'], ['掛到別種', [closedLot({ cond: 'MarginTrading' })], 'other_item'],
    ['建立日比平倉日晚', [closedLot({ date: FRI })], 'open_day'], ['日期看不懂', [closedLot({ date: 'x' })], 'unreadable_date'], ['空的', [], 'quantity'],
  ] as [string, Json[], string][]) {
    test(`明細不對的當成沒有：${name}；對的查到之後，不對的再來也不蓋掉`, async () => {
      const db = await open();
      const id = realizedRound(db, [WED, WED], list, [rows]);
      assert.deepEqual(table(db, REALIZED), [`${WED} 9101 1000 1000 0`]);
      assert.deepEqual(table(db, CHECKS), [`realized_lots ${WED} 9101 1000 - ${reason}`]);
      const detail = (time: string, r: Json[]) => record(db, { query: 'realized_lots', fetchedAt: at(THU, time), parent: { fetch: id, seq: 0 }, rows: r });
      detail('20:30', [closedLot()]);
      detail('20:40', rows);
      assert.deepEqual(table(db, REALIZED), [`${WED} 9101 1000 1000 1`]);
    });
  }
});

describe('AC-1-11 書號晚上會換', () => {
  test('重查只有 dseq、seqno 不一樣：不多不少，編號一樣，明細還掛著', async () => {
    const db = await open();
    const rows = (n: number) => [sale({ dseq: `A${n}`, seqno: `00000${n}` }), sale({ id: 1, pnl: 2000, price: 52.5, dseq: `B${n}`, seqno: `10000${n}` })];
    realizedRound(db, [WED, WED], rows(1), [[closedLot()], [closedLot({ date: TUE })]]);
    const sql = 'SELECT realized_id, quantity, pnl, lots_complete FROM v_realized ORDER BY pnl';
    const before = table(db, sql);
    const lots = table(db, 'SELECT realized_id, open_day FROM v_closed_lot ORDER BY 1');
    realizedRound(db, [WED, THU], [...rows(2)].reverse(), [], at(THU));
    assert.deepEqual(table(db, sql), before);
    assert.equal(before.length, 2);
    assert.deepEqual(table(db, 'SELECT realized_id, open_day FROM v_closed_lot ORDER BY 1'), lots);
    assert.deepEqual(table(db, CHECKS), []);
  });
  test('變少的重查兩次，中間書號剛好換了：算一樣，照樣採用', async () => {
    const db = await open();
    realizedRound(db, [WED, WED], [sale(), sale({ id: 1, pnl: 2000 })], [[closedLot()], [closedLot()]]);
    realizedRound(db, [WED, WED], [sale({ dseq: 'X1', seqno: '1' })], [], at(THU, '20:30'));
    realizedRound(db, [WED, WED], [sale({ dseq: 'X2', seqno: '2' })], [], at(THU, '20:40'));
    assert.deepEqual(table(db, REALIZED), [`${WED} 9101 1000 1000 1`]);
  });
  test('兩筆平倉內容完全一樣：兩筆都在，各自掛自己的明細；一筆配到兩批完全一樣的，兩批都在', async () => {
    const db = await open();
    const same = [sale(), sale({ id: 1, dseq: 'D3' })];
    realizedRound(db, [WED, WED], same, [[closedLot({ quantity: 500 }), closedLot({ quantity: 500 })], [closedLot({ date: TUE })]]);
    assert.deepEqual(table(db, REALIZED), [`${WED} 9101 1000 1000 1`, `${WED} 9101 1000 1000 1`]);
    assert.deepEqual(table(db, 'SELECT lot_no, open_day, quantity FROM v_closed_lot ORDER BY open_day, lot_no'), [`1 ${MON} 500`, `2 ${MON} 500`, `1 ${TUE} 1000`]);
  });
  test('內容一樣的兩筆，兩次清單的次序相反、第二次只查到一筆明細：不混用，不會把同一批算兩次', async () => {
    const db = await open();
    realizedRound(db, [WED, WED], [sale(), sale({ id: 1, dseq: 'D3' })], [[closedLot()], [closedLot({ date: TUE })]]);
    realizedRound(db, [WED, THU], [sale({ dseq: 'D3' }), sale({ id: 1 })], [[closedLot({ date: TUE })], undefined], at(THU));
    assert.deepEqual(table(db, 'SELECT open_day, quantity FROM v_closed_lot ORDER BY open_day'), [`${MON} 1000`, `${TUE} 1000`]);
  });
});

describe('AC-1-12 倒推平倉的稅費', () => {
  const costOf = async (pnl: number, lot: Record<string, Json> = {}, over: Record<string, Json> = {}) => {
    const db = await open();
    realizedRound(db, [WED, WED], [sale({ pnl, ...over })], [[closedLot({ ...lot, cond: over.cond ?? 'Cash' })]]);
    return [...table(db, "SELECT COALESCE(close_cost, 'x') FROM v_realized"), ...table(db, "SELECT what, COALESCE(actual, '-'), reason FROM v_check_item")];
  };
  // 51.5 × 1000 − 50 × 1000 = 1500；買進的手續費 71。
  test('倒推出負的留空、列進要確認的事；剛好 0 的寫 0', async () => {
    assert.deepEqual(await costOf(1430), ['x', 'close_cost -1 negative']);
    assert.deepEqual(await costOf(1429), ['0']);
    assert.deepEqual(await costOf(1201), ['228']);
  });
  test('該有的費用沒寫：不當成 0；現股沒寫利息不影響', async () => {
    assert.deepEqual(await costOf(1201, { fee: null }), ['x', 'close_cost - fee_missing']);
    assert.deepEqual(await costOf(1201, { tax: null }), ['x', 'close_cost - fee_missing']);
    assert.deepEqual(await costOf(1201, { interest: null, shortselling_fee: null }), ['228']);
    assert.deepEqual(await costOf(1201, { interest: null }, { cond: 'MarginTrading' }), ['x', 'close_cost - fee_missing']);
    assert.deepEqual(await costOf(-1701, { shortselling_fee: null }, { cond: 'ShortSelling' }), ['x', 'close_cost - fee_missing']);
    assert.deepEqual(await costOf(-1701, {}, { cond: 'ShortSelling' }), ['130']);
  });
  test('多得不合理的（先賣後買的現股當沖這類）、有除權息補償的：留空', async () => {
    // 上限是 51,500 的 1% 加 100 元 = 615
    assert.deepEqual(await costOf(1429 - 615), ['615']);
    assert.deepEqual(await costOf(1429 - 616), ['x', 'close_cost 616 too_big']);
    assert.deepEqual(await costOf(1201, { ex_dividend_amt: 5 }), ['x', 'close_cost 228 ex_dividend']);
  });
});

describe('AC-1-2 轉了市場', () => {
  const fact = (venue: string | undefined, observedDay: string) => ({ source: 'sinopac', symbol: '9101', venue, name: '虛構', currency: 'TWD', priceDecimals: 2, quantityDecimals: 0, multiplier: 1, observedDay, observedAt: at(observedDay, '08:00') });
  test('舊的日子算出來不變，之後的用新的市場；對帳看的是同一檔', async () => {
    const db = await open();
    recordSymbol(db, fact('TPEX', TUE));
    for (const day of [MON, TUE]) positionsRound(db, day, [position()], [[openLot()]]);
    realizedRound(db, [MON, TUE], []);
    const before = table(db, 'SELECT * FROM v_position_day');
    assert.equal(before.length, 2);
    recordSymbol(db, fact('TWSE', WED));
    assert.deepEqual(table(db, 'SELECT * FROM v_position_day'), before);
    positionsRound(db, WED, [position()], [[openLot()]]);
    realizedRound(db, [MON, WED], []);
    assert.deepEqual(table(db, 'SELECT trading_day, venue, symbol FROM v_position_day'), [`${MON} TPEX 9101`, `${TUE} TPEX 9101`, `${WED} TWSE 9101`]);
    assert.deepEqual(table(db, 'SELECT trading_day, venue, symbol, complete FROM v_trade'), [`${MON} TPEX 9101 1`]);
    assert.deepEqual(table(db, CHECKS), []);
  });
  test('查不到市場的照留、寫 UNKNOWN；之後查到了，前面的也換過來', async () => {
    const db = await open();
    recordSymbol(db, fact(undefined, MON));
    positionsRound(db, MON, [position()], [[openLot()]]);
    assert.deepEqual(table(db, 'SELECT instrument, venue FROM v_position_day'), ['UNKNOWN:9101 UNKNOWN']);
    recordSymbol(db, fact('TPEX', WED));
    assert.deepEqual(table(db, "SELECT instrument = venue || ':' || symbol, venue, name FROM v_position_day"), ['1 TPEX 虛構']);
  });
});

describe('看不懂的不採用、也不默默丟掉', () => {
  for (const [name, over, reason] of [
    ['認不得的種類', { cond: 'Brand' }, 'cond'], ['沒有代號', { code: null }, 'code'], ['日期不存在', { date: '2026-02-30' }, 'date'], ['不在查的期間裡', { date: MON }, 'period'], ['沒有損益', { pnl: null }, 'pnl'],
    ['股數有小數', { quantity: 1.5 }, 'quantity'], ['0 股', { quantity: 0 }, 'quantity'], ['負的價格', { price: -1 }, 'price'], ['大得離譜', { pnl: 1e15 }, 'range'],
  ] as [string, Record<string, Json>, string][]) {
    test(`已實現：${name}`, async () => {
      const db = await open();
      realizedRound(db, [WED, WED], [sale(), sale({ id: 1, ...over })]);
      assert.deepEqual(table(db, REALIZED), []);
      assert.deepEqual(table(db, CHECKS), [`realized ${WED} - - - unreadable_${reason}`]);
      realizedRound(db, [WED, WED], [sale()], [[closedLot()]], at(THU));
      assert.deepEqual(table(db, REALIZED), [`${WED} 9101 1000 1000 1`]);
      assert.deepEqual(table(db, CHECKS), []);
    });
  }
  test('庫存：整次不採用；同一天之後看得懂的才採用', async () => {
    const db = await open();
    positionsRound(db, MON, [position(), position({ id: 1, direction: '?' })]);
    assert.deepEqual(table(db, HELD), []);
    assert.deepEqual(table(db, CHECKS), [`positions ${MON} - - - unreadable_direction`]);
    positionsRound(db, MON, [position()], [[openLot()]], { time: '20:40' });
    assert.deepEqual(table(db, HELD), [`${MON} 9101 1000`]);
    assert.deepEqual(table(db, CHECKS), []);
  });
  test('興櫃、餘額交割算現股；日期寫成 20260304、數字寫成文字也讀得懂', async () => {
    const db = await open();
    realizedRound(db, [WED, WED], [sale({ cond: 'Emerging', date: '20260304', pnl: '1000.4', price: '51.50' })], [[closedLot({ cond: 'Netting', date: '2026-03-02 00:00:00' })]]);
    assert.deepEqual(table(db, 'SELECT close_day, kind, price, pnl, lots_complete FROM v_realized'), [`${WED} cash 51.5 1000 1`]);
  });
});

describe('對帳：前一次的庫存加建立、減平倉，要等於這一次的', () => {
  /** 1 股賺 1 元，倒推的稅費才合理。 */
  const sold = (quantity: number, over: Record<string, Json> = {}) => sale({ quantity, pnl: quantity, ...over });
  const lotOf = (quantity: number, over: Record<string, Json> = {}) => closedLot({ quantity, fee: 0, ...over });
  const day2 = async (quantity: number, lots: Json[], sales: Json[] = [], details: Json[][] = [], covered = true) => {
    const db = await open();
    positionsRound(db, MON, [position()], [[openLot()]]);
    positionsRound(db, WED, [position({ quantity })], [lots]);
    if (covered) realizedRound(db, [MON, WED], sales, details);
    return table(db, CHECKS);
  };
  test('對得上的不列：加買、賣一部分、當沖', async () => {
    assert.deepEqual(await day2(1500, [openLot(), openLot({ date: TUE, quantity: 500 })]), []);
    assert.deepEqual(await day2(400, [openLot({ quantity: 400 })], [sold(600)], [[lotOf(600)]]), []);
    assert.deepEqual(await day2(1000, [openLot()], [sold(300)], [[lotOf(300, { date: WED })]]), []);
  });
  test('對不上的列出差多少與猜的原因', async () => {
    assert.deepEqual(await day2(1100, [openLot(), openLot({ quantity: 100, price: 0, date: TUE })]), [`quantity ${WED} 9101 1000 1100 stock_dividend`]);
    assert.deepEqual(await day2(1100, [openLot({ quantity: 1100 })]), [`quantity ${WED} 9101 1000 1100 more`]);
    assert.deepEqual(await day2(500, [openLot({ quantity: 500 })]), [`quantity ${WED} 9101 1000 500 less`]);
    assert.deepEqual(await day2(500, [openLot({ quantity: 500 })], [], [], false), [`quantity ${WED} 9101 1000 500 realized_missing`]);
  });
  test('批不見了又沒有平倉：買進的紀錄留著、標不齊，不會跟著消失', async () => {
    const db = await open();
    positionsRound(db, MON, [position(), position({ id: 1, code: '9102' })], [[openLot()], [openLot({ code: '9102' })]]);
    positionsRound(db, WED, [position({ code: '9102' })], [[openLot({ code: '9102' })]]);
    realizedRound(db, [MON, WED], []);
    assert.deepEqual(table(db, 'SELECT symbol, quantity, fee, complete FROM v_trade ORDER BY symbol'), ['9101 1000 71 0', '9102 1000 71 1']);
    assert.deepEqual(table(db, CHECKS), [`quantity ${WED} 9101 1000 0 less`]);
  });
  test('處理過的標記：重算不會不見；差的數字又變了就是另一件事', async () => {
    const db = await open();
    positionsRound(db, MON, [position()], [[openLot()]]);
    positionsRound(db, TUE, [position({ quantity: 500 })], [[openLot({ quantity: 500 })]]);
    realizedRound(db, [MON, TUE], []);
    rebuild(db);
    setCheckState(db, String(all(db, 'SELECT item_id FROM check_item')[0]!.item_id), { handled: true, note: '匯撥', at: 1 });
    assert.deepEqual(table(db, 'SELECT handled, note FROM v_check_item'), ['1 匯撥']);
    realizedRound(db, [MON, TUE], [sold(100, { date: TUE })], [[lotOf(100)]], at(WED));
    assert.deepEqual(table(db, 'SELECT expected, actual, handled FROM v_check_item'), ['900 500 0']);
  });
});

test('一次買進分兩次賣、還剩一些：流水是一筆，手續費加起來是原本的；只賣光的也對', async () => {
  const db = await open();
  positionsRound(db, MON, [position({ quantity: 3000 })], [[openLot({ quantity: 3000, fee: 213 })]]);
  realizedRound(db, [MON, WED], [sale({ date: TUE }), sale({ id: 1, date: WED })], [[closedLot()], [closedLot()]]);
  positionsRound(db, WED, [position()], [[openLot()]]);
  assert.deepEqual(table(db, "SELECT quantity, fee, complete FROM v_trade WHERE role = 'open'"), ['3000 213 1']);
  assert.deepEqual(table(db, "SELECT what, quantity FROM trade_part WHERE what <> 'realized' ORDER BY part_no"), ['closed_lot 1000', 'closed_lot 1000', 'open_lot 1000']);
  // 庫存那天沒查到、已實現先到：不會把賣掉的算兩次
  realizedRound(db, [MON, THU], [sale({ date: TUE }), sale({ id: 1, date: WED }), sale({ id: 2, date: THU })], [undefined, undefined, [closedLot()]], at(THU));
  assert.deepEqual(table(db, "SELECT quantity, fee, complete FROM v_trade WHERE role = 'open'"), ['3000 213 1']);
});

test('期貨帳戶只存原始層；兩個帳戶不混在一起', async () => {
  const db = await open();
  record(db, { query: 'margin', account: 'fut-1', accountType: 'futures', unit: undefined, fetchedAt: at(MON), rows: [{ equity: 1 }] });
  record(db, { query: 'positions', account: 'acct-2', tradingDay: MON, fetchedAt: at(MON), rows: [position({ quantity: 7000 })] });
  positionsRound(db, MON, [position()], [[openLot()]]);
  assert.deepEqual(table(db, 'SELECT account, quantity FROM v_position_day ORDER BY account'), ['acct-1 1000', 'acct-2 7000']);
  assert.deepEqual(table(db, "SELECT account, type, COALESCE(currency, '-') FROM account ORDER BY account"), ['acct-1 securities TWD', 'acct-2 securities TWD', 'fut-1 futures -']);
  assert.ok(dumpDerived(db).length > 0);
});

describe('編號不變：筆記與標記會指到它們', () => {
  test('賣掉一部分、明細晚補、多查幾次、整個重算：買進、平倉、要確認的事的編號都一樣', async () => {
    const db = await open();
    const idOf = (sql: string) => table(db, sql);
    const buy = "SELECT trade_id FROM v_trade WHERE role = 'open'";
    positionsRound(db, MON, [position({ quantity: 3000 })], [[openLot({ quantity: 3000, fee: 213, dseq: 'A' })]]);
    const [bought] = idOf(buy);
    const list = realizedRound(db, [MON, TUE], [sale({ date: TUE })]);
    positionsRound(db, TUE, [position({ quantity: 2000 })], [[openLot({ quantity: 2000, fee: 142, dseq: 'B' })]]);
    assert.deepEqual(idOf(buy), [bought]);
    const sold = idOf('SELECT realized_id FROM v_realized');
    const closing = idOf("SELECT trade_id FROM v_trade WHERE role = 'close'");
    const waiting = idOf('SELECT item_id FROM v_check_item');
    assert.equal(waiting.length, 1);
    realizedRound(db, [MON, TUE], [sale({ date: TUE, dseq: 'Z', seqno: '9' })], [], at(WED, '08:00'));
    assert.deepEqual(idOf('SELECT item_id FROM v_check_item'), waiting);
    record(db, { query: 'realized_lots', fetchedAt: at(THU), parent: { fetch: list, seq: 0 }, rows: [closedLot()] });
    assert.deepEqual(idOf(buy), [bought]);
    assert.deepEqual(idOf('SELECT realized_id FROM v_realized'), sold);
    assert.deepEqual(idOf("SELECT trade_id FROM v_trade WHERE role = 'close'"), closing);
    assert.deepEqual(idOf(CHECKS), []);
  });
  test('可疑的查詢再查一次還是可疑：是同一件事，標記還在', async () => {
    const db = await open();
    positionsRound(db, MON, [position()], [[openLot()]]);
    realizedRound(db, [MON, MON], [sale({ date: MON })], [[closedLot()]]);
    const items = () => table(db, "SELECT item_id FROM v_check_item WHERE what IN ('positions', 'realized') ORDER BY what");
    positionsRound(db, TUE, [], [], { time: '20:30' });
    realizedRound(db, [MON, TUE], [], [], at(TUE, '20:31'));
    const before = items();
    assert.equal(before.length, 2);
    positionsRound(db, TUE, [], [], { time: '20:45' });
    realizedRound(db, [MON, MON], [], [], at(TUE, '20:32'));
    realizedRound(db, [MON, TUE], [], [], at(TUE, '20:35'));
    assert.deepEqual(items(), before);
  });
  test('編號的算法固定：改了這裡就是改格式（FORMAT.md〈怎麼認得是同一筆〉）', async () => {
    const db = await open();
    positionsRound(db, MON, [position()], [[openLot()]]);
    realizedRound(db, [MON, WED], [sale()], [[closedLot()]]);
    assert.deepEqual(table(db, 'SELECT trade_id FROM v_trade ORDER BY role'), ['71e13914d899cf7f6408a290', '528200accc42fa19848a9a10']);
  });
});

describe('改壞時沒有測試擋住、補上的', () => {
  const lotsState = "SELECT day, state FROM v_covered_day WHERE what = 'positions' ORDER BY day";
  test('同一檔分成兩筆、明細都沒有：列一件、那天寫 lots_missing；隔天一樣的不再列，股數變了才再列', async () => {
    const db = await open();
    const two = [position(), position({ id: 1 })];
    positionsRound(db, MON, two);
    positionsRound(db, TUE, two);
    assert.deepEqual(table(db, lotsState), [`${MON} lots_missing`, `${TUE} lots_missing`]);
    assert.deepEqual(table(db, CHECKS), [`position_lots ${MON} 9101 1000 - missing`]);
    positionsRound(db, WED, [position({ quantity: 900 })]);
    assert.deepEqual(table(db, CHECKS), [`position_lots ${MON} 9101 1000 - missing`, `position_lots ${WED} 9101 900 - missing`]);
  });
  test('明細裡 0 股的批略過；對的明細之後再來一次不對的，不蓋掉；有一筆沒給未實現，合計就留空', async () => {
    const db = await open();
    const id = positionsRound(db, MON, [position(), position({ id: 1, pnl: null })], [[openLot(), openLot({ quantity: 0, date: TUE })], [openLot()]]);
    record(db, { query: 'position_lots', fetchedAt: at(MON, '21:00'), parent: { fetch: id, seq: 0 }, rows: [openLot({ quantity: 1 })] });
    assert.deepEqual(table(db, "SELECT quantity, COALESCE(unrealized, 'x'), lots_complete FROM v_position_day"), ['2000 x 1']);
    assert.deepEqual(table(db, 'SELECT open_day, quantity FROM v_open_lot'), [`${MON} 1000`, `${MON} 1000`]);
  });
  test('價格的位數前後不一樣：用多的那個，價格的意思不變', async () => {
    const db = await open();
    const fact = { source: 'sinopac', symbol: '9101', venue: 'TWSE', name: '虛構', currency: 'TWD', quantityDecimals: 0, multiplier: 1 };
    recordSymbol(db, { ...fact, priceDecimals: 3, observedDay: MON, observedAt: 1 });
    recordSymbol(db, { ...fact, priceDecimals: 2, observedDay: TUE, observedAt: 2 });
    positionsRound(db, MON, [position({ price: 50.125 })], [[openLot({ price: 50.125 })]]);
    assert.deepEqual(table(db, 'SELECT avg_price FROM v_position_day'), ['50.125']);
  });
  test('已實現：日期超過查的期間也看不懂；已經有的那幾天再查看不懂，不列', async () => {
    const db = await open();
    realizedRound(db, [WED, WED], [sale({ date: THU })]);
    assert.deepEqual(table(db, CHECKS), [`realized ${WED} - - - unreadable_period`]);
    realizedRound(db, [WED, WED], [sale()], [[closedLot()]], at(THU, '20:30'));
    realizedRound(db, [WED, WED], [sale({ cond: '?' })], [], at(THU, '20:40'));
    assert.deepEqual(table(db, CHECKS), []);
    assert.deepEqual(table(db, REALIZED), [`${WED} 9101 1000 1000 1`]);
  });
  test('變少的要同樣的期間再查一次才算；內容又變時，上一次有問題的日子也帶著', async () => {
    const start = async () => { const db = await open(); realizedRound(db, [TUE, WED], [sale({ date: TUE }), sale({ id: 1, date: WED })], [[closedLot()], [closedLot()]]); return db; };
    const t = at(THU, '20:30');
    const other = await start();
    realizedRound(other, [TUE, WED], [sale({ date: WED })], [], t);
    realizedRound(other, [MON, WED], [sale({ date: WED })], [], t + minutes(10)); // 期間不一樣
    assert.equal(table(other, REALIZED).length, 2);
    const db = await start();
    realizedRound(db, [TUE, WED], [sale({ date: WED })], [], t); // 星期二不見了
    realizedRound(db, [TUE, WED], [sale({ date: TUE })], [], t + minutes(20)); // 換成星期三不見了
    realizedRound(db, [WED, WED], [sale({ date: WED })], [], t + minutes(30)); // 只確認了星期三
    assert.equal(table(db, REALIZED).length, 2);
    assert.deepEqual(table(db, "SELECT what, day, reason FROM v_check_item"), [`realized ${TUE} fewer`]);
    realizedRound(db, [TUE, WED], [sale({ date: TUE }), sale({ id: 1, date: WED })], [], t + minutes(40));
    assert.deepEqual(table(db, CHECKS), []);
  });
  test('內容一樣的兩筆，明細分兩次補（第二次的清單和第一次一模一樣）：湊得齊；之後更正的明細以後來的為準', async () => {
    const db = await open();
    const same = [sale(), sale({ id: 1, dseq: 'D3' })];
    const first = realizedRound(db, [WED, WED], same, [[closedLot()], undefined]);
    realizedRound(db, [WED, WED], same, [undefined, [closedLot({ date: TUE })]], at(THU));
    assert.deepEqual(table(db, 'SELECT open_day FROM v_closed_lot ORDER BY open_day'), [MON, TUE]);
    record(db, { query: 'realized_lots', fetchedAt: at(FRI), parent: { fetch: first, seq: 0 }, rows: [closedLot({ fee: 60 })] });
    assert.deepEqual(table(db, 'SELECT fee FROM v_closed_lot ORDER BY open_day'), ['60', '71']);
  });
  test('庫存變空：原本就是空的不用再確認；更早或更晚的平倉不能拿來解釋；中間又看到庫存就重新等', async () => {
    const db = await open();
    positionsRound(db, MON, []);
    positionsRound(db, TUE, []);
    assert.deepEqual(table(db, lotsState), [`${MON} ok`, `${TUE} ok`]);
    for (const closeDay of [MON, TUE, FRI]) {
      const other = await open();
      positionsRound(other, TUE, [position()], [[openLot()]]);
      realizedRound(other, [MON, FRI], [sale({ date: closeDay })], [[closedLot()]]);
      for (const time of ['20:30', '20:45']) positionsRound(other, WED, [], [], { time });
      assert.deepEqual(table(other, lotsState), [`${TUE} ok`, `${WED} suspicious`], closeDay);
    }
    const again = await open();
    positionsRound(again, MON, [position()], [[openLot()]]);
    realizedRound(again, [MON, THU], [sale({ date: WED })], [[closedLot()]]);
    positionsRound(again, TUE, []);
    positionsRound(again, TUE, [position()], [[openLot()]], { time: '20:45' });
    positionsRound(again, WED, []);
    assert.deepEqual(table(again, lotsState), [`${MON} ok`, `${TUE} ok`, `${WED} suspicious`]);
  });
  test('對帳：前一次庫存那天的已實現有沒有查到不影響；平倉的明細沒有就不對；配股以外還差的寫 more', async () => {
    const start = async (quantity: number, lots: Json[]) => {
      const db = await open();
      positionsRound(db, MON, [position()], [[openLot()]]);
      positionsRound(db, WED, [position({ quantity })], [lots]);
      return db;
    };
    const after = await start(500, [openLot({ quantity: 500 })]);
    realizedRound(after, [TUE, WED], []);
    assert.deepEqual(table(after, CHECKS), [`quantity ${WED} 9101 1000 500 less`]);
    const unknown = await start(1000, [openLot()]);
    realizedRound(unknown, [TUE, WED], [sale({ quantity: 300 })]);
    assert.deepEqual(table(unknown, CHECKS), [`realized_lots ${WED} 9101 300 - missing`]);
    const gift = await start(1150, [openLot({ quantity: 1050 }), openLot({ quantity: 100, price: 0, date: TUE })]);
    realizedRound(gift, [TUE, WED], []);
    assert.deepEqual(table(gift, CHECKS), [`quantity ${WED} 9101 1000 1150 more`]);
  });
  test('流水：最後一次庫存之後才買賣的也齊；沒補到明細的平倉比買進早，不影響那筆買進；好幾張委託的不寫書號', async () => {
    const db = await open();
    positionsRound(db, MON, []);
    realizedRound(db, [MON, FRI], [sale({ date: FRI, quantity: 2000, pnl: 2800 }), sale({ id: 1, date: TUE })], [[closedLot({ date: WED }), closedLot({ date: WED, dseq: 'D9' })], undefined]);
    assert.deepEqual(table(db, "SELECT trading_day, quantity, complete, COALESCE(order_no, '-') FROM v_trade WHERE role = 'open'"), [`${WED} 2000 1 -`]);
  });
  test('借券賣出是先賣後買；只有百分比時換成比例；負得離譜、價格大得離譜的看不懂；價格寫成 51.50 是同一筆', async () => {
    const db = await open();
    realizedRound(db, [WED, WED], [sale({ cond: 'SBLShort', pr_ratio: null, pnl_pct: 2.5 }), sale({ id: 1, cond: 'SBLShortPriceExempt', pr_ratio: 0.03 })]);
    assert.deepEqual(table(db, 'SELECT kind, direction, return_ratio FROM v_realized ORDER BY return_ratio'), ['sbl_short short 0.025', 'sbl_short short 0.03']);
    for (const over of [{ pnl: -1e15 }, { price: 1e8 }]) {
      const bad = await open();
      realizedRound(bad, [WED, WED], [sale(over)]);
      assert.deepEqual(table(bad, CHECKS), [`realized ${WED} - - - unreadable_range`]);
    }
    const same = await open();
    realizedRound(same, [WED, WED], [sale()], [[closedLot()]]);
    realizedRound(same, [WED, WED], [sale({ price: '51.50', id: 7 })], [], at(THU));
    assert.deepEqual(table(same, REALIZED), [`${WED} 9101 1000 1000 1`]);
  });
  test('變少的第二次，暫時的編號不一樣也算一樣', async () => {
    const db = await open();
    realizedRound(db, [WED, WED], [sale(), sale({ id: 1, pnl: 1100 })], [[closedLot()], [closedLot()]]);
    realizedRound(db, [WED, WED], [sale({ id: 3 })], [], at(THU, '20:30'));
    realizedRound(db, [WED, WED], [sale({ id: 4 })], [], at(THU, '20:40'));
    assert.deepEqual(table(db, REALIZED), [`${WED} 9101 1000 1000 1`]);
  });
});
