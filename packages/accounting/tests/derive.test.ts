// 整理層的規則：採不採用（AC-1-5）、明細沒補齊（AC-1-10）、書號換了（AC-1-11）、倒推（AC-1-12）、轉市場（AC-1-2）、看不懂的與對不上的。
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { readProgress, rebuild, recordPast, recordSymbol, setCheckState } from '../src/index.ts';
import type { Json } from '../src/index.ts';
import { averageOf, all, at, closedLot, dumpDerived, open, openLot, position, positionsRound, realizedRound, record, sale } from './support/kit.ts';

type Db = Awaited<ReturnType<typeof open>>;
const [MON, TUE, WED, THU, FRI] = ['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06'] as const;
const table = (db: Db, sql: string) => { rebuild(db); return all(db, sql).map((r) => Object.values(r).join(' ')); };
const REALIZED = 'SELECT close_day, symbol, quantity, pnl, lots_complete FROM v_realized ORDER BY close_day, pnl';
const CHECKS = "SELECT what, day, COALESCE(symbol, '-'), COALESCE(expected, '-'), COALESCE(actual, '-'), reason FROM v_check_item ORDER BY what, day, symbol, reason";
const HELD = 'SELECT trading_day, symbol, quantity FROM v_position_day ORDER BY trading_day, symbol';
const TRADES = 'SELECT trading_day, side, quantity, complete FROM v_trade ORDER BY trading_day, side';
const minutes = (n: number) => n * 60_000_000;

/** 一筆平倉倒推出來的稅費（沒有就是 x），和列出來的事。 */
const costOf = async (pnl: number, lot: Record<string, Json> = {}, over: Record<string, Json> = {}) => {
  const db = await open();
  realizedRound(db, [WED, WED], [sale({ pnl, ...over })], [[closedLot({ ...lot, cond: over.cond ?? 'Cash' })]]);
  return [...table(db, "SELECT COALESCE(close_cost, 'x') FROM v_realized"), ...table(db, "SELECT what, COALESCE(actual, '-'), reason FROM v_check_item")];
};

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
    assert.deepEqual(table(db, 'SELECT day, state FROM v_covered_day'), [`${WED} ok`, `${THU} suspicious`], '星期四查過、只是沒有採用：和沒查不一樣');
    realizedRound(db, [THU, FRI], [sale({ id: 0, date: THU, pnl: 3000, price: 53.5 })], [[closedLot()]], at(FRI, '20:30'));
    assert.deepEqual(table(db, REALIZED), [...both, `${THU} 9101 1000 3000 1`]);
    assert.deepEqual(table(db, "SELECT state FROM v_covered_day WHERE day >= '2026-03-05'"), ['ok', 'ok']);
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
    positionsRound(db, WED, [position({ code: '9109' })], [[openLot({ code: '9109' })]]); // 9101 已經沒有了
    const id = realizedRound(db, [MON, WED], list);
    const TRADES = "SELECT trading_day, side, quantity, complete FROM v_trade WHERE symbol = '9101' ORDER BY trading_day, side";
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
  test('多得不合理的（先賣後買的現股當沖這類）：留空', async () => {
    // 上限是 51,500 的 1% 加 100 元 = 615
    assert.deepEqual(await costOf(1429 - 615), ['615']);
    assert.deepEqual(await costOf(1429 - 616), ['x', 'close_cost 616 too_big']);
  });
  test('現股的損益含除權息：加回來再倒推，不合理的照樣留空；融資、融券不知道怎麼算，不猜', async () => {
    assert.deepEqual(await costOf(1201 + 2000, { ex_dividend_amt: 2000 }), ['228']);
    assert.deepEqual(await costOf(1201, { ex_dividend_amt: 5 }), ['233']);
    assert.deepEqual(await costOf(1201, { ex_dividend_amt: 2000 }), ['x', 'close_cost 2228 too_big'], '損益其實沒有含的，看得出來');
    assert.deepEqual(await costOf(1201 + 2000, { ex_dividend_amt: 1700 }), ['x', 'close_cost -72 negative']);
    assert.deepEqual(await costOf(1201, { ex_dividend_amt: 5, cond: 'MarginTrading' }, { cond: 'MarginTrading' }), ['x', 'close_cost 228 ex_dividend']);
    assert.deepEqual(await costOf(-1701, { ex_dividend_amt: 5, cond: 'ShortSelling' }, { cond: 'ShortSelling' }), ['x', 'close_cost 130 ex_dividend']);
    // 兩批都有的，兩批都加；損益照券商給的寫，不減掉除權息。
    const db = await open();
    realizedRound(db, [WED, WED], [sale({ pnl: 4201 })], [[closedLot({ quantity: 500, ex_dividend_amt: 1000 }), closedLot({ quantity: 500, fee: 0, ex_dividend_amt: 2000, date: TUE })]]);
    rebuild(db);
    assert.deepEqual(table(db, 'SELECT close_cost, pnl FROM v_realized'), ['228 4201']);
  });
  test('沒有除權息的：旁邊有沒有含除權息的平倉，稅費都一元不差', async () => {
    const plain: [Record<string, Json>, Record<string, Json>, string][] = [
      [{ pnl: 1201 }, {}, '228'], [{ pnl: 1300, cond: 'MarginTrading' }, { cond: 'MarginTrading', interest: 20 }, '109'],
      [{ pnl: -1701, cond: 'ShortSelling' }, { cond: 'ShortSelling', shortselling_fee: 40 }, '90'], [{ pnl: 1350, date: WED }, { date: WED }, '79'],
    ];
    for (const extra of [[], [sale({ id: 4, code: '9102', pnl: 3201 })]]) {
      const db = await open();
      realizedRound(db, [WED, WED], [...plain.map(([row], id) => sale({ id, ...row })), ...extra], [...plain.map(([, lot]) => [closedLot(lot)]), ...extra.map(() => [closedLot({ code: '9102', ex_dividend_amt: 2000 })])]);
      rebuild(db);
      for (const [row, , cost] of plain) assert.deepEqual(table(db, `SELECT close_cost FROM v_realized WHERE symbol = '9101' AND pnl = ${Number(row.pnl)}`), [cost], JSON.stringify(row));
    }
  });
});

describe('AC-2-3 清單寫融券、明細寫融資', () => {
  // 51.5 買回、53 賣出：毛利 1500；明細的手續費 71、借券費 40；平倉的手續費 79。
  const short = (over: Record<string, Json> = {}) => sale({ cond: 'ShortSelling', pnl: 1310, ...over });
  const lot = (over: Record<string, Json> = {}) => closedLot({ cond: 'MarginTrading', price: 53, shortselling_fee: 40, ...over });
  const reads = async (row: Json, lots: Json[], { times = 2, more = [] as Json[], last = lots } = {}) => {
    const db = await open();
    for (let n = 1; n <= times; n++) realizedRound(db, [WED, WED], [row, ...more], [n === times ? last : lots], at(WED, `21:0${n}`));
    const clues = rebuild(db)['acct-1']!.clues.filter((c) => c.what === 'realized_lots').map((c) => c.clue);
    return { db, clues, closed: table(db, "SELECT kind, direction, COALESCE(close_cost, 'x'), lots_complete FROM v_realized WHERE price = 51.5 AND quantity = 1000 ORDER BY kind DESC LIMIT 1"), missing: readProgress(db, rebuild(db))[0]!.missingLots };
  };
  test('連兩次都一樣、當成融券倒推也合理：照清單的種類採用，之後不再查', async () => {
    const got = await reads(short(), [lot({ quantity: 400, fee: 30 }), lot({ quantity: 600, fee: 41, shortselling_fee: 0 })]);
    assert.deepEqual([got.closed, got.clues, got.missing], [['short short 79 1'], [], []]);
    assert.ok(!rebuild(got.db)['acct-1']!.clues.some((c) => c.what === 'kind_from_detail'));
    assert.deepEqual(table(got.db, 'SELECT kind, direction, quantity FROM v_closed_lot ORDER BY lot_no'), ['short short 400', 'short short 600']);
    assert.deepEqual(table(got.db, "SELECT side, role, kind, quantity FROM v_trade WHERE role = 'open'"), ['sell open short 1000']);
    assert.deepEqual(table(got.db, CHECKS), []);
    // 清單另外有一筆股數不同的融資：不會是它的明細，照樣採用。
    const beside = await reads(short(), [lot()], { more: [sale({ id: 1, cond: 'MarginTrading', quantity: 500 })] });
    assert.deepEqual(beside.closed, ['short short 79 1']);
  });
  test('只查過一次的先不採用：可能是掛錯', async () => {
    const got = await reads(short(), [lot()], { times: 1 });
    assert.deepEqual([got.closed, got.missing], [['short short x 0'], ['2026-03']]);
    assert.deepEqual(got.clues, ['as_short_margin', 'all_lots', 'quantity_same', 'fits_as_listed', 'asked_once']);
  });
  test('兩次不一樣、代號或股數不同、價格湊不出平常的稅費、剛好是清單的另一筆融資、買進日比較晚、少了費用、有除權息：都不採用', async () => {
    const bad: [string, Parameters<typeof reads>, string?][] = [
      ['兩次不一樣', [short(), [lot()], { last: [lot({ fee: 72 })] }], 'fits_as_listed'],
      ['代號不同', [short(), [lot({ code: '9102' })]]],
      ['股數不同', [short(), [lot({ quantity: 900 })]]],
      ['股數不同，金額剛好湊得出來', [short(), [lot({ quantity: 900, price: 58.889 })]]],
      ['其中一批是現股', [short(), [lot({ quantity: 400 }), lot({ quantity: 600, cond: 'Cash' })]]],
      ['價格低一點，倒推是負的', [short(), [lot({ price: 52.9 })]], 'listed_negative'],
      ['價格高一點，超過平常的稅費', [short(), [lot({ price: 53.1 })]], 'listed_too_big'],
      ['剛好是清單的另一筆', [short(), [lot()], { more: [sale({ id: 1, cond: 'MarginTrading' })] }]],
      ['照融資先買後賣也說得通，分不出方向', [short({ pnl: -198 }), [lot({ price: 51.4, shortselling_fee: 0 })]], 'fits_both_ways'],
      ['買進日比較晚', [short(), [lot({ date: THU })]]],
      ['沒寫借券費', [short(), [lot({ shortselling_fee: null })]], 'listed_fee_missing'],
      ['有除權息', [short(), [lot({ ex_dividend_amt: 5 })]], 'listed_ex_dividend'],
    ];
    for (const [name, args, clue] of bad) {
      const got = await reads(...args);
      assert.deepEqual(got.closed, ['short short x 0'], name);
      assert.deepEqual(got.clues.filter((c) => /^(fits_as|fits_both|listed_)/.test(c)), clue ? [clue] : [], name);
      assert.ok(got.clues.some((c) => c.startsWith('asked_')), name);
    }
  });
  test('照明細的種類才說得通：每一批都寫著還了融資金額、沒還保證金，連兩次都一樣，才整筆改成融資', async () => {
    // 50 買進、51.5 賣出：毛利 1500，買進的手續費 71，賣出的稅費 228。當成融券是賠 1500，倒推是負的；賠錢的反過來太大。
    const repaid = { shortselling_fee: 0, rep_margintrading_amt: 30_000, rep_margin: 0, rep_collateral: 0, date: WED };
    for (const [price, pnl, listed] of [[50, 1201, 'listed_negative'], [53, -1799, 'listed_too_big']] as const) {
      const [row, lots] = [short({ pnl }), [lot({ price, ...repaid })]];
      const got = await reads(row, lots);
      assert.deepEqual([got.closed, got.clues, got.missing], [['margin long 228 1'], [], []], listed);
      assert.deepEqual(table(got.db, 'SELECT side, role, kind, direction, quantity FROM v_trade ORDER BY role'), ['sell close margin long 1000', 'buy open margin long 1000']);
      assert.deepEqual(table(got.db, CHECKS), []);
      assert.deepEqual(rebuild(got.db)['acct-1']!.clues.filter((c) => c.what === 'kind_from_detail'), [{ what: 'kind_from_detail', reason: 'short', clue: 'from_short_margin', count: 1 }]);
      const once = await reads(row, lots, { times: 1 });
      assert.deepEqual([once.closed, once.clues], [['short short x 0'], ['as_short_margin', 'all_lots', 'quantity_same', 'day_trade', 'repays_loan', listed, 'fits_as_detail', 'asked_once']]);
    }
    const bad: [string, number, Json[], string[]][] = [
      ['前一天買的、沒寫還融資金額', 1201, [lot({ price: 50, ...repaid, rep_margintrading_amt: 0, date: TUE })], ['listed_negative', 'fits_as_detail']],
      ['有一批沒寫', 1201, [lot({ price: 50, ...repaid, quantity: 400, fee: 30 }), lot({ price: 50, ...repaid, quantity: 600, fee: 41, rep_margintrading_amt: null })], ['day_trade', 'repays_loan', 'listed_negative', 'fits_as_detail']],
      ['也還了保證金', 1201, [lot({ price: 50, ...repaid, rep_margin: 45_000 })], ['day_trade', 'repays_loan', 'repays_margin', 'listed_negative', 'fits_as_detail']],
      ['也還了擔保品', 1201, [lot({ price: 50, ...repaid, rep_collateral: 45_000 })], ['day_trade', 'repays_loan', 'repays_margin', 'listed_negative', 'fits_as_detail']],
      ['保證金讀不懂', 1201, [lot({ price: 50, ...repaid, rep_margin: '--' })], ['day_trade', 'repays_loan', 'repays_unclear', 'listed_negative', 'fits_as_detail']],
      ['沒寫擔保品', 1201, [lot({ price: 50, ...repaid, rep_collateral: null })], ['day_trade', 'repays_loan', 'repays_unclear', 'listed_negative', 'fits_as_detail']],
      ['照清單說得通、照明細只是太少：還是分不出來', -298, [lot({ price: 51.5, ...repaid, rep_margintrading_amt: 0, fee: 144, tax: 154 })], ['day_trade', 'open_tax', 'fits_both_ways']],
      ['照清單說得通、明細卻寫著還了融資金額：兩邊矛盾', 1350, [lot({ price: 53, ...repaid })], ['day_trade', 'repays_loan', 'fits_as_listed']],
      ['真的是融券，賣出的稅沒寫', -298, [lot({ price: 51.5, shortselling_fee: 0, rep_margin: 46_000 })], ['repays_margin', 'listed_too_big', 'fits_as_detail']],
      ['沒寫借券費：照清單是算不出來，不是不合理', -198, [lot({ price: 51.4, ...repaid, shortselling_fee: null })], ['day_trade', 'repays_loan', 'listed_fee_missing', 'fits_as_detail']],
      ['比平常的稅費少', 1424, [lot({ price: 50, ...repaid })], ['day_trade', 'repays_loan', 'listed_negative', 'detail_too_small', 'fits_without_fees']],
      ['比平常的稅費多一點', 1429 - 260, [lot({ price: 50, ...repaid })], ['day_trade', 'repays_loan', 'listed_negative', 'detail_too_big', 'fits_lot_cost_without_fees']],
      ['利息不該扣', 1201, [lot({ price: 50, ...repaid, interest: 400, quantity: 400 }), lot({ price: 50, ...repaid, quantity: 600, fee: 0, tax: 3, date: TUE })], ['part_day_trade', 'repays_loan', 'open_tax', 'listed_negative', 'detail_negative', 'fits_without_interest']],
    ];
    for (const [name, pnl, lots, clues] of bad) {
      const got = await reads(short({ pnl }), lots);
      assert.deepEqual([got.closed, got.clues.slice(3, -1).filter((c) => !/lot_cost|without_fees/.test(c))], [['short short x 0'], clues.filter((c) => !/lot_cost|without_fees/.test(c))], name);
    }
    assert.deepEqual((await reads(short({ pnl: 1201 }), [lot({ price: 50, ...repaid })], { more: [sale({ id: 1, cond: 'MarginTrading', price: 52 })] })).closed, ['short short x 0'], '剛好是清單的另一筆');
  });
  // 融資 50 買、融券 51.5 賣，同一天：買的手續費 71；賣的手續費 73、證交稅 154、融券手續費 41，一共 268，比平常的賣出多。
  const same = { shortselling_fee: 0, date: WED };
  const offset = (code: string, price: number, pnl: number, over: Record<string, Json> = {}, date: string = WED): [Json, Json[]] => [short({ code, pnl, date }), [lot({ code, price, ...same, date, ...over })]];
  /** 好幾筆一起查兩次：每一筆的種類與稅費，和照明細算的各幾件。 */
  const together = async (...all: [Json, Json[]][]) => {
    const db = await open();
    for (const n of [1, 2]) realizedRound(db, [MON, WED], all.map(([row], id) => ({ ...(row as object), id })), all.map(([, lots]) => lots), at(WED, `21:0${n}`));
    const clues = rebuild(db)['acct-1']!.clues;
    return { closed: table(db, "SELECT substr(instrument, -4), kind, COALESCE(close_cost, 'x') FROM v_realized ORDER BY instrument, close_day, pnl"), kinds: clues.filter((c) => c.what === 'kind_from_detail').map((c) => `${c.clue} ${c.count}`).sort(), clues: clues.filter((c) => c.what === 'realized_lots').map((c) => c.clue), checks: table(db, CHECKS) };
  };
  const [won, lost, flat] = [offset('9101', 50, 1161), offset('9102', 53, -1839), offset('9103', 51.5, -339)];
  test('融資買、融券賣的當沖：稅費多一項融券手續費，只有先買後賣說得通就改成融資', async () => {
    for (const one of [won, lost, offset('9101', 50, 1161, { rep_margintrading_amt: 0, rep_margin: 0, rep_collateral: 0 })]) {
      const got = await together(one);
      assert.deepEqual([got.closed.map((r) => r.slice(5)), got.kinds, got.clues, got.checks], [['margin 268'], ['offset_short_margin 1'], [], []]);
    }
    const once = await reads(won[0], won[1], { times: 1 });
    assert.deepEqual([once.closed, once.clues], [['short short x 0'], ['as_short_margin', 'all_lots', 'quantity_same', 'day_trade', 'offset', 'repays_blank', 'fits_as_detail', 'asked_once']]);
    // 前一天買的不是當沖，不放寬。
    assert.deepEqual((await reads(won[0], [lot({ price: 50, ...same, date: TUE })])).clues.slice(3, 5), ['listed_negative', 'detail_too_big']);
  });
  test('融資買、融券賣的當沖：明細寫的是賣出價時，不改成融資；費用都寫了才照融券採用', async () => {
    // 53 賣、51.5 買回：賣的手續費 71、稅 159、融券手續費 42，買回的手續費 73。
    const blank = await together(offset('9101', 53, 1155));
    assert.deepEqual([blank.closed, blank.clues.slice(3, -1)], [['9101 short x'], ['day_trade', 'offset', 'repays_blank', 'fits_as_listed']]);
    for (const fees of [{ tax: 159, shortselling_fee: 42 }, { fee: 272 }]) {
      const given = await together(offset('9101', 53, 1155, fees));
      assert.deepEqual([given.closed, given.kinds, given.checks], [['9101 short 73'], [], []], JSON.stringify(fees));
    }
    // 價差小的真的融券，費用沒寫、寫牌價卻照折扣算損益、差 1 元的：別的當沖再多，繳了賣出稅的也不跟著算；其他的單獨看都分不出來。
    const small: [string, number, number, Record<string, Json>, string][] = [
      ['照原本的採用', 51.4, -441, { fee: 73, tax: 154, shortselling_fee: 41 }, 'short 73'], ['寫牌價、照折扣算損益', 51.4, -337, { fee: 73, tax: 154, shortselling_fee: 41 }, 'short x'], ['兩邊的費用都寫了、差 1 元', 51.4, -440, { fee: 146, tax: 154, shortselling_fee: 41 }, 'short x'],
    ];
    for (const [name, price, pnl, fees, want] of small) assert.equal((await together(won, lost, offset('9103', price, pnl, fees))).closed.at(-1), `9103 ${want}`, name);
    // 兩邊的手續費都寫牌價、連稅併在一格，損益照 2.8 折算：倒推是負的，還是融券。
    const big = { price: 640, quantity: 10_000 };
    assert.deepEqual((await together([short({ code: '9101', ...big, pnl: -51_632 }), [lot({ code: '9101', ...same, ...big, price: 637.77, fee: 18_208 + 19_133 + 5102 })]])).closed, ['9101 short x']);
    for (const one of [offset('9103', 51.6, -242, { fee: 0 }), offset('9103', 51.4, -337, { fee: 268 }), offset('9103', 51.4, -440, { fee: 341 })]) assert.deepEqual((await together(one)).closed, ['9103 short x']);
  });
  test('融資買、融券賣的當沖：兩個方向都說得通的，要有兩檔或兩天確定是先買後賣、沒有相反的，才跟著算', async () => {
    const own = async (...others: [Json, Json[]][]) => { const got = await together(flat, ...others); return [got.closed.find((r) => r.startsWith('9103'))!.slice(5), got.kinds.join()]; };
    assert.deepEqual((await together(flat)).clues.slice(3, -1), ['day_trade', 'offset', 'repays_blank', 'fits_both_ways']);
    assert.deepEqual(await own(won, lost), ['margin 268', 'follows_short_margin 1,offset_short_margin 2']);
    assert.deepEqual(await own(won, offset('9101', 50, 1161, {}, TUE)), ['margin 268', 'follows_short_margin 1,offset_short_margin 2']);
    assert.deepEqual(await own(won), ['short x', 'offset_short_margin 1']);
    assert.deepEqual(await own(won, offset('9101', 49.9, 1261)), ['short x', 'offset_short_margin 2'], '同一檔同一天的只算一次');
    assert.deepEqual(await own(won, lost, offset('9104', 53, 1155)), ['short x', 'offset_short_margin 2'], '有一筆相反');
    // 平常的範圍裡只有照融券說得通、放寬後兩邊都可以的，也要跟著別的看。
    const near = offset('9103', 51.4, -239);
    assert.deepEqual((await together(near)).closed, ['9103 short x']);
    assert.deepEqual((await together(near, won, lost)).closed.at(-1), '9103 margin 268');
    // 只算現在採用的清單：損益更正過、新的還沒查明細的不算；最後一次讀不懂的不算。相反的只查過一次也擋。
    const again = async (row: Json, lots: Json[]) => {
      const db = await open();
      const all = [flat, won, lost];
      for (const n of [1, 2]) realizedRound(db, [MON, WED], all.map(([r], id) => ({ ...(r as object), id })), all.map(([, l]) => l), at(WED, `21:0${n}`));
      realizedRound(db, [MON, WED], [flat[0], won[0], row].map((r, id) => ({ ...(r as object), id })), [flat[1], won[1], lots], at(WED, '21:05'));
      rebuild(db);
      return table(db, "SELECT kind FROM v_realized WHERE instrument LIKE '%9103'");
    };
    assert.deepEqual(await again(lost[0], lost[1]), ['margin']);
    assert.deepEqual(await again({ ...(lost[0] as object), pnl: -1840 }, lost[1]), ['short'], '更正過的只查過一次');
    assert.deepEqual(await again(lost[0], [{ ...(lost[1][0] as object), quantity: '--' }]), ['short'], '讀不懂');
    const once = await open();
    const all = [flat, won, lost];
    for (const n of [1, 2]) realizedRound(once, [MON, WED], [...all.map(([r]) => r), ...(n === 2 ? [offset('9104', 53, 1155)[0]] : [])].map((r, id) => ({ ...(r as object), id })), [...all.map(([, l]) => l), ...(n === 2 ? [offset('9104', 53, 1155)[1]] : [])], at(WED, `21:0${n}`));
    rebuild(once);
    assert.deepEqual(table(once, "SELECT kind FROM v_realized WHERE instrument LIKE '%9103'"), ['short']);
  });
  test('融資買、融券賣的當沖：同一天另一筆融資股數一樣的、還了融資或保證金的、庫存寫著融券的、少了費用的、稅費怎麼算都不對的，都不改', async () => {
    const beside = async (date: string) => (await together(won, [sale({ cond: 'MarginTrading', date, pnl: 1201 }), [closedLot({ cond: 'MarginTrading' })]])).closed;
    assert.deepEqual(await beside(WED), ['9101 short x', '9101 margin 228']);
    assert.deepEqual(await beside(TUE), ['9101 margin 228', '9101 margin 268'], '更早平倉的不會是它');
    const later = await together([short({ pnl: 1161, date: TUE }), [lot({ price: 50, ...same, date: TUE })]], [sale({ cond: 'MarginTrading', date: WED, pnl: 1201 }), [closedLot({ cond: 'MarginTrading', date: TUE })]]);
    assert.deepEqual(later.closed, ['9101 short x', '9101 margin 228'], '當天買、之後才賣的可能是它');
    for (const over of [{ rep_margintrading_amt: 30_000 }, { rep_margin: 46_000 }, { rep_collateral: 46_000 }, { fee: null }, { shortselling_fee: null }, { ex_dividend_amt: 5 }, { tax: 150 }, { rep_margintrading_amt: '--' }, { rep_margin: -46_000 }] as Record<string, Json>[]) assert.deepEqual((await together(offset('9101', 50, 1161, over))).closed, ['9101 short x'], JSON.stringify(over));
    const held = await open();
    positionsRound(held, TUE, [position({ cond: 'ShortSelling', direction: 'Sell' })]);
    for (const n of [1, 2]) realizedRound(held, [WED, WED], [won[0]], [won[1]], at(WED, `21:0${n}`));
    assert.deepEqual(rebuild(held)['acct-1']!.clues.filter((c) => c.what === 'realized_lots').slice(-3, -1).map((c) => c.clue), ['fits_as_detail', 'held_as_listed']);
    assert.deepEqual(table(held, 'SELECT kind, lots_complete FROM v_realized'), ['short 0']);
    const flatHeld = await open();
    positionsRound(flatHeld, TUE, [position({ code: '9103', cond: 'ShortSelling', direction: 'Sell' })]);
    for (const n of [1, 2]) realizedRound(flatHeld, [WED, WED], [won, lost, flat].map(([r], id) => ({ ...(r as object), id })), [won[1], lost[1], flat[1]], at(WED, `21:0${n}`));
    rebuild(flatHeld);
    assert.deepEqual(table(flatHeld, 'SELECT kind, lots_complete FROM v_realized ORDER BY instrument'), ['margin 1', 'margin 1', 'short 0']);
    // 庫存寫著融券、明細也是賣出價的照樣採用。
    const heldShort = await open();
    positionsRound(heldShort, TUE, [position({ cond: 'ShortSelling', direction: 'Sell' })]);
    const sold = offset('9101', 53, 1155, { fee: 272 });
    for (const n of [1, 2]) realizedRound(heldShort, [WED, WED], [sold[0]], [sold[1]], at(WED, `21:0${n}`));
    rebuild(heldShort);
    assert.deepEqual(table(heldShort, 'SELECT kind, lots_complete FROM v_realized'), ['short 1']);
    // 多 150 元：倒推是 418，成交金額 51500 的千分之 8。
    assert.deepEqual((await together(offset('9101', 50, 1011))).clues.slice(3, -1), ['day_trade', 'offset', 'repays_blank', 'detail_too_big', 'cost_thousandths_8']);
    assert.deepEqual((await together(offset('9101', 50, 1429 - 9900))).clues.at(-2), 'cost_thousandths_10');
    const why = async (...args: Parameters<typeof offset>) => (await together(offset(...args))).clues.slice(5, -1);
    assert.deepEqual(await why('9101', 50, 1424), ['repays_blank', 'detail_too_small', 'cost_thousandths_0']);
    assert.deepEqual(await why('9101', 50, 1500), ['repays_blank', 'detail_negative']);
    assert.deepEqual(await why('9101', 51.5, -391), ['repays_blank', 'fits_both_ways'], '當成買進價太多、但費用沒寫也可能這樣：不算相反的');
    assert.deepEqual(await why('9101', 51.316, -155), ['repays_blank', 'fits_both_ways'], '當成賣出價是負的，但沒打折也可能這樣');
    assert.deepEqual(await why('9101', 51.5, -339, { rep_margintrading_amt: 0 }), ['repays_blank', 'fits_both_ways']);
    assert.deepEqual(await why('9101', 50, 1161, { ex_dividend_amt: 5 }), ['repays_blank', 'detail_ex_dividend']);
    assert.deepEqual(await why('9101', 50, 1161, { shortselling_fee: null }), ['repays_blank', 'listed_fee_missing']);
    // 三個界線的兩側：當成買進價的上限；當成賣出價要多大、多小才算不可能。
    const edges = [[50, 1126, '303'], [50, 1125, 'x'], [51.566, -405, 'x'], [51.566, -406, '269'], [51.269, -108, 'x'], [51.268, -107, '268']] as const;
    for (const [price, pnl, cost] of edges) assert.deepEqual((await together(offset('9101', price, pnl))).closed, [`9101 ${cost === 'x' ? 'short' : 'margin'} ${cost}`], `${price} ${pnl}`);
    // 成交價是 0 的照樣列出來，不會算到當掉。
    const db = await open();
    for (const n of [1, 2]) realizedRound(db, [WED, WED], [short({ price: 0, pnl: -50_300 })], [won[1]], at(WED, `21:0${n}`));
    assert.ok(rebuild(db)['acct-1']!.clues.some((c) => c.clue === 'as_short_margin'));
    // 一部分是前一天買的：不是這種。
    const part = [lot({ price: 50, ...same, quantity: 400, fee: 30 }), lot({ price: 50, ...same, quantity: 600, fee: 41, date: TUE })];
    assert.deepEqual((await together([won[0], part])).clues.slice(3, -1), ['part_day_trade', 'listed_negative', 'detail_too_big']);
  });
  test('平倉的融資：明細的除權息寫 0、沒寫、有金額的各幾批', async () => {
    const row = (code: string, over: Record<string, Json>): [Json, Json[]] => [sale({ code, cond: 'MarginTrading', pnl: 1201 }), [closedLot({ code, cond: 'MarginTrading', ...over })]];
    const db = await open();
    const all = [row('9101', {}), row('9102', { ex_dividend_amt: null }), row('9103', { ex_dividend_amt: 5 }), [sale({ code: '9104' }), [closedLot({ code: '9104' })]] as [Json, Json[]]];
    realizedRound(db, [WED, WED], all.map(([r], id) => ({ ...(r as object), id })), all.map(([, lots]) => lots));
    assert.deepEqual(rebuild(db)['acct-1']!.clues.filter((c) => c.what === 'margin_dividend').map((c) => `${c.clue} ${c.count}`).sort(), ['dividend_blank 1', 'dividend_given 1', 'dividend_zero 1']);
  });
  test('平倉前的庫存寫的是融券：不改成融資；庫存是融資、兩種都有、更早才有、讀不懂的不擋', async () => {
    const [row, lots] = [short({ pnl: 1201 }), [lot({ price: 50, shortselling_fee: 0, rep_margintrading_amt: 30_000, rep_margin: 0, rep_collateral: 0 })]];
    const after = async (...days: [string, Json[]][]) => {
      const db = await open();
      for (const [day, rows] of days) positionsRound(db, day, rows);
      for (const n of [1, 2]) realizedRound(db, [WED, WED], [row], [lots], at(WED, `21:0${n}`));
      return [table(db, 'SELECT kind, lots_complete FROM v_realized')[0], rebuild(db)['acct-1']!.clues.some((c) => c.clue === 'held_as_listed')];
    };
    const [sold, lent] = [position({ id: 0, cond: 'ShortSelling', direction: 'Sell' }), position({ id: 1, cond: 'MarginTrading' })];
    assert.deepEqual(await after([TUE, [sold]]), ['short 0', true]);
    assert.deepEqual(await after([TUE, [lent]]), ['margin 1', false]);
    assert.deepEqual(await after([TUE, [sold, lent]]), ['margin 1', false]);
    assert.deepEqual(await after([TUE, [position({ code: '9102', cond: 'ShortSelling', direction: 'Sell' })]]), ['margin 1', false], '別檔的不算');
    assert.deepEqual(await after([MON, [sold]], [TUE, [lent]]), ['margin 1', false], '看最近一次');
    assert.deepEqual(await after([WED, [sold]]), ['margin 1', false], '當天的不算');
    assert.deepEqual(await after([TUE, [{ ...(sold as object), cond: '?' }]]), ['margin 1', false]);
  });
  test('兩次一樣的是別的內容：只看過一次的融資明細不採用', async () => {
    const db = await open();
    const short900 = [lot({ quantity: 900 })];
    realizedRound(db, [TUE, WED], [short()], [short900], at(WED, '21:00'));
    realizedRound(db, [WED, WED], [short()], [[lot()]], at(WED, '21:01'));
    for (const time of ['21:02', '21:03']) realizedRound(db, [TUE, WED], [short()], [[lot({ cond: 'ShortSelling', quantity: 900 })]], at(WED, time));
    assert.deepEqual(table(db, 'SELECT lots_complete FROM v_realized'), ['0']);
  });
  test('別的種類對不上的不套用：清單寫現股、明細寫融資，清單寫融資、明細寫融券', async () => {
    for (const [listed, detail] of [['Cash', 'MarginTrading'], ['MarginTrading', 'ShortSelling'], ['MarginTrading', 'Cash'], ['ShortSelling', 'Cash']] as const) {
      const db = await open();
      const [row, one] = [sale({ cond: listed, pnl: listed === 'ShortSelling' ? 1310 : 1201 }), closedLot({ cond: detail, ...(listed === 'ShortSelling' ? { price: 53, shortselling_fee: 40 } : {}) })];
      for (const n of [1, 2]) realizedRound(db, [WED, WED], [row], [[one]], at(WED, `21:0${n}`));
      rebuild(db);
      assert.deepEqual(table(db, 'SELECT lots_complete FROM v_realized'), ['0'], `${listed} ${detail}`);
    }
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
  test('已經下市的：照官方清單補上以前的市場，上櫃轉上市的前後分開；下市那天起、只在名單上的、本來就認得的都不動', async () => {
    const db = await open();
    recordSymbol(db, { ...fact('TWSE', WED), symbol: '9103' });
    realizedRound(db, [MON, WED], [sale({ date: MON }), sale({ id: 1, date: TUE }), sale({ id: 2, date: WED }), sale({ id: 3, code: '9102', date: MON }), sale({ id: 4, code: '9103', date: MON })], []);
    const day = (n: string) => `2026-02-${n}`;
    const past = [fact('TPEX', day('27')), fact('TWSE', TUE), { ...fact(undefined, WED), name: undefined }, { ...fact('TPEX', MON), symbol: '9103' }, { ...fact('TPEX', MON), symbol: '9104' }];
    assert.equal(recordPast(db, past, []), false, '還沒整理過，不知道缺哪幾檔');
    rebuild(db);
    assert.throws(() => recordPast(db, [past[0]!, { ...past[1]!, observedDay: 'x' }], []), TypeError);
    assert.deepEqual(table(db, 'SELECT DISTINCT symbol FROM symbol_fact'), ['9103'], '一個代號只記到一半的話，之後就不會再補：整批一起成功或一起取消');
    assert.equal(recordPast(db, past, []), true);
    assert.deepEqual(table(db, 'SELECT DISTINCT symbol FROM symbol_fact ORDER BY 1'), ['9101', '9103'], '帳務裡沒有的不記');
    const venues = () => table(db, 'SELECT symbol, close_day, venue, name FROM v_realized ORDER BY symbol, close_day');
    const expected = [`9101 ${MON} TPEX 虛構`, `9101 ${TUE} TWSE 虛構`, `9101 ${WED} UNKNOWN `, `9102 ${MON} UNKNOWN `, `9103 ${MON} TWSE 虛構`];
    assert.deepEqual(venues(), expected);
    rebuild(db);
    assert.equal(recordPast(db, past, []), false, '補過的不再補，不會每天多幾筆');
    assert.deepEqual(venues(), expected);
    // 上櫃轉上市的，那天的商品清單剛好少了它：先當成從轉的那天起不在了，之後看得到它就改回來，中間的也是。
    const later = (symbol: string) => ({ ...fact('TWSE', '2026-03-05'), symbol });
    assert.equal(recordPast(db, past, [later('9101'), later('9102'), later('9103'), later('9104')]), true);
    assert.deepEqual(table(db, 'SELECT symbol, COUNT(*) FROM symbol_fact GROUP BY symbol'), ['9101 4', '9102 1', '9103 1']);
    assert.deepEqual(venues(), [expected[0], expected[1], `9101 ${WED} TWSE 虛構`, `9102 ${MON} TWSE 虛構`, expected[4]]);
    rebuild(db);
    assert.equal(recordPast(db, past, [later('9101'), later('9102')]), false);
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
      assert.deepEqual(table(db, 'SELECT state FROM v_covered_day'), ['suspicious']);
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
    assert.deepEqual(await day2(1000, [openLot()], [sold(300, { pnl: 350 })], [[lotOf(300, { date: WED, fee: 21 })]]), []);
  });
  test('對不上的列出差多少與猜的原因', async () => {
    assert.deepEqual(await day2(1100, [openLot(), openLot({ quantity: 100, price: 0, date: TUE })]), [`quantity ${WED} 9101 1000 1100 stock_dividend`]);
    assert.deepEqual(await day2(1100, [openLot({ quantity: 1100 })]), [`quantity ${WED} 9101 1000 1100 more`]);
    assert.deepEqual(await day2(500, [openLot({ quantity: 500 })]), [`open_lots ${MON} 9101 1000 500 lot_changed`, `quantity ${WED} 9101 1000 500 less`]);
    assert.deepEqual(await day2(500, [openLot({ quantity: 500 })], [], [], false), [`open_lots ${MON} 9101 1000 500 realized_missing`, `quantity ${WED} 9101 1000 500 realized_missing`]);
  });
  test('批不見了又沒有平倉：買進的紀錄留著、標不齊，不會跟著消失', async () => {
    const db = await open();
    positionsRound(db, MON, [position(), position({ id: 1, code: '9102' })], [[openLot()], [openLot({ code: '9102' })]]);
    positionsRound(db, WED, [position({ code: '9102' })], [[openLot({ code: '9102' })]]);
    realizedRound(db, [MON, WED], []);
    assert.deepEqual(table(db, 'SELECT symbol, quantity, fee, complete FROM v_trade ORDER BY symbol'), ['9101 1000 71 0', '9102 1000 71 1']);
    assert.deepEqual(table(db, CHECKS), [`open_lots ${MON} 9101 1000 0 lot_changed`, `quantity ${WED} 9101 1000 0 less`]);
  });
  test('處理過的標記：重算不會不見；差的數字又變了就是另一件事', async () => {
    const db = await open();
    positionsRound(db, MON, [position()], [[openLot()]]);
    positionsRound(db, TUE, [position({ quantity: 500 })], [[openLot({ quantity: 500 })]]);
    realizedRound(db, [MON, TUE], []);
    rebuild(db);
    setCheckState(db, String(all(db, "SELECT item_id FROM check_item WHERE what = 'quantity'")[0]!.item_id), { handled: true, note: '匯撥', at: 1 });
    assert.deepEqual(table(db, "SELECT handled, note FROM v_check_item WHERE what = 'quantity'"), ['1 匯撥']);
    realizedRound(db, [MON, TUE], [sold(100, { date: TUE })], [[lotOf(100)]], at(WED));
    assert.deepEqual(table(db, "SELECT expected, actual, handled FROM v_check_item WHERE what = 'quantity'"), ['900 500 0']);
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
    positionsRound(db, WED, []);
    assert.deepEqual(table(db, lotsState), [`${MON} suspicious`, `${TUE} ok`, `${WED} ok`], '第一次就空的要再查一次');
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
    assert.deepEqual(table(after, CHECKS), [`open_lots ${MON} 9101 1000 500 lot_changed`, `quantity ${WED} 9101 1000 500 less`]);
    const unknown = await start(1000, [openLot()]);
    realizedRound(unknown, [TUE, WED], [sale({ quantity: 300 })]);
    assert.deepEqual(table(unknown, CHECKS), [`realized_lots ${WED} 9101 300 - missing`]);
    const gift = await start(1150, [openLot({ quantity: 1050 }), openLot({ quantity: 100, price: 0, date: TUE })]);
    realizedRound(gift, [TUE, WED], []);
    assert.deepEqual(table(gift, CHECKS), [`quantity ${WED} 9101 1000 1150 more`]);
  });
  test('流水：沒補到明細的平倉比買進早，不影響那筆買進；好幾張委託的不寫書號', async () => {
    const db = await open();
    positionsRound(db, FRI, [position({ code: '9109' })], [[openLot({ code: '9109', date: FRI })]]);
    realizedRound(db, [MON, FRI], [sale({ date: FRI, quantity: 2000, pnl: 2800 }), sale({ id: 1, date: TUE })], [[closedLot({ date: WED }), closedLot({ date: WED, dseq: 'D9' })], undefined]);
    assert.deepEqual(table(db, "SELECT trading_day, quantity, complete, COALESCE(order_no, '-') FROM v_trade WHERE role = 'open' AND symbol = '9101'"), [`${WED} 2000 1 -`]);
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

describe('獨立查核第 1 輪找到的', () => {
  const OPENED = "SELECT quantity, price, complete FROM v_trade WHERE role = 'open' ORDER BY price";
  const COVERED = "SELECT day, state FROM v_covered_day WHERE what = 'realized' ORDER BY day";
  const other = [position({ id: 1, code: '9109' }), [openLot({ code: '9109', price: 10 })]] as const;

  test('批的價格變了：兩筆都標不齊、列一件，不會默默多算一次買進', async () => {
    const db = await open();
    positionsRound(db, MON, [position()], [[openLot()]]);
    positionsRound(db, TUE, [position({ price: 48 })], [[openLot({ price: 48 })]]);
    realizedRound(db, [MON, TUE], []);
    assert.deepEqual(table(db, OPENED), ['1000 48 0', '1000 50 0']);
    assert.deepEqual(table(db, CHECKS), [`open_lots ${MON} 9101 1000 0 lot_changed`]);
    assert.deepEqual(table(db, "SELECT c.ref_id = t.trade_id FROM v_check_item c, v_trade t WHERE t.price = 50"), ['1']);
  });
  test('庫存和平倉的明細價格寫法不同：看得出來', async () => {
    const db = await open();
    positionsRound(db, MON, [position({ price: 50.12 })], [[openLot({ price: 50.1234 })]]);
    realizedRound(db, [MON, TUE], [sale({ date: TUE, quantity: 400, pnl: 400 })], [[closedLot({ price: 50.12, quantity: 400, fee: 28 })]]);
    positionsRound(db, TUE, [position({ quantity: 600, price: 50.12 })], [[openLot({ price: 50.1234, quantity: 600 })]]);
    assert.deepEqual(table(db, OPENED), ['400 50.12 0', '1000 50.1234 0']);
    assert.deepEqual(table(db, "SELECT reason FROM v_check_item WHERE what = 'open_lots'"), ['lot_changed']);
  });
  test('平倉的明細還沒補到，批看起來不見了：那一筆已經列了，不多列一件；最後一次庫存的明細沒查到也不算不見', async () => {
    const db = await open();
    positionsRound(db, MON, [position()], [[openLot()]]);
    realizedRound(db, [MON, TUE], [sale({ date: TUE, quantity: 400 })]);
    positionsRound(db, TUE, [position({ quantity: 600 })], [[openLot({ quantity: 600 })]]);
    assert.deepEqual(table(db, 'SELECT what FROM v_check_item'), ['realized_lots']);
    const gap = await open();
    positionsRound(gap, MON, [position()], [[openLot()]]);
    positionsRound(gap, TUE, [position()]);
    realizedRound(gap, [MON, TUE], []);
    assert.deepEqual(table(gap, 'SELECT what FROM v_check_item'), ['position_lots']);
    assert.deepEqual(table(gap, OPENED), ['1000 50 1']);
  });

  test('從買進那天起有一天的已實現沒查到：可能賣過，買進標不齊；補到就齊', async () => {
    const db = await open();
    positionsRound(db, THU, [position({ quantity: 2000 })], [[openLot({ quantity: 2000 })]]);
    assert.deepEqual(table(db, OPENED), ['2000 50 0'], '完全沒查');
    realizedRound(db, [TUE, THU], [], [], at(THU, '20:31'));
    assert.deepEqual(table(db, OPENED), ['2000 50 0'], '少買進那天');
    realizedRound(db, [MON, MON], [sale({ date: MON })], [[closedLot()]], at(THU, '20:40'));
    assert.deepEqual(table(db, OPENED), ['3000 50 1']);
  });
  test('買進之前的庫存、只有盤中查過的已實現，都不能拿來證明股數齊了', async () => {
    const db = await open();
    positionsRound(db, MON, [other[0]], [[...other[1]]]);
    realizedRound(db, [MON, TUE], []);
    positionsRound(db, THU, [position()], [[openLot({ date: TUE })]]);
    const bought = OPENED.replace('ORDER', "AND symbol = '9101' ORDER");
    assert.deepEqual(table(db, bought), ['1000 50 0'], '星期三、四沒查');
    record(db, { query: 'realized', from: WED, to: THU, fetchedAt: at(THU, '14:00'), rows: [] });
    assert.deepEqual(table(db, bought), ['1000 50 0'], '星期四只有盤中查過');
    realizedRound(db, [THU, THU], []);
    assert.deepEqual(table(db, bought), ['1000 50 1']);
  });
  test('賣掉的批，之後還沒看到庫存：不知道是不是全賣了，標不齊', async () => {
    const db = await open();
    realizedRound(db, [MON, WED], [sale()], [[closedLot()]]);
    assert.deepEqual(table(db, OPENED), ['1000 50 0']);
    positionsRound(db, WED, [other[0]], [[...other[1]]]);
    assert.deepEqual(table(db, `${OPENED.replace('ORDER', "AND symbol = '9101' ORDER")}`), ['1000 50 1']);
  });
  test('當沖的明細沒補到：同一天的買進也標不齊', async () => {
    const db = await open();
    positionsRound(db, WED, [position()], [[openLot({ date: WED })]]);
    realizedRound(db, [WED, WED], [sale({ quantity: 300 })]);
    assert.deepEqual(table(db, OPENED), ['1000 50 0']);
  });

  test('盤中查的已實現先用，但那天寫 partial；收盤後看不懂，照樣列出來', async () => {
    const db = await open();
    record(db, { query: 'realized', from: TUE, to: TUE, purpose: 'manual', fetchedAt: at(TUE, '10:00'), rows: [] });
    assert.deepEqual(table(db, COVERED), [`${TUE} partial`]);
    realizedRound(db, [TUE, TUE], [sale({ date: TUE }), sale({ id: 1, date: TUE, cond: '?' })], [], at(TUE, '20:31'));
    assert.deepEqual(table(db, CHECKS), [`realized ${TUE} - - - unreadable_cond`]);
    assert.deepEqual(table(db, COVERED), [`${TUE} partial`]);
    realizedRound(db, [TUE, TUE], [sale({ date: TUE })], [[closedLot()]], at(TUE, '20:45'));
    assert.deepEqual(table(db, COVERED), [`${TUE} ok`]);
    assert.deepEqual(table(db, CHECKS), []);
  });
  test('剛好五點查的算數，差一秒不算；還沒到的日子不寫、也不能有平倉', async () => {
    const db = await open();
    record(db, { query: 'realized', from: MON, to: FRI, fetchedAt: at(TUE, '17:00') - 1, rows: [] });
    assert.deepEqual(table(db, COVERED), [`${MON} ok`, `${TUE} partial`]);
    record(db, { query: 'realized', from: MON, to: FRI, fetchedAt: at(TUE, '17:00'), rows: [] });
    assert.deepEqual(table(db, COVERED), [`${MON} ok`, `${TUE} ok`]);
    record(db, { query: 'realized', from: WED, to: FRI, fetchedAt: at(TUE, '17:10'), rows: [sale()] });
    assert.deepEqual(table(db, CHECKS), [`realized ${WED} - - - unreadable_period`]);
    const early = await open();
    record(early, { query: 'realized', from: TUE, to: FRI, fetchedAt: at(WED, '07:00'), rows: [] }); // 台北已經是星期三
    assert.deepEqual(table(early, COVERED), [`${TUE} ok`, `${WED} partial`]);
    record(early, { query: 'realized', from: FRI, to: FRI, fetchedAt: at(WED, '07:10'), rows: [] });
    assert.deepEqual(table(early, CHECKS), [`realized ${FRI} - - - unreadable_period`], '整段都還沒到');
  });
  test('庫存：還沒收盤就查的不算那一天的', async () => {
    const db = await open();
    positionsRound(db, MON, [position()], [[openLot()]], { time: '16:59' });
    assert.deepEqual(table(db, HELD), []);
    assert.deepEqual(table(db, CHECKS), [`positions ${MON} - - - too_early`]);
    positionsRound(db, MON, [position()], [[openLot()]], { time: '17:00' });
    assert.deepEqual(table(db, HELD), [`${MON} 9101 1000`]);
  });

  test('第一次就查到空的庫存：先不採用；同一天之後查到有東西的換掉它，看得到平倉的才不換', async () => {
    const db = await open();
    positionsRound(db, MON, [], [], { time: '20:30' });
    assert.deepEqual(table(db, CHECKS), [`positions ${MON} - - - empty`]);
    positionsRound(db, MON, [], [], { time: '20:40' });
    assert.deepEqual(table(db, "SELECT day, state FROM v_covered_day"), [`${MON} ok`]);
    positionsRound(db, MON, [position()], [undefined], { time: '20:50' });
    assert.deepEqual(table(db, HELD), [`${MON} 9101 1000`]);
    const sold = await open();
    positionsRound(sold, MON, [position()], [[openLot()]]);
    realizedRound(sold, [MON, TUE], [sale({ date: TUE })], [[closedLot()]], at(TUE, '20:00'));
    for (const time of ['20:30', '20:40']) positionsRound(sold, TUE, [], [], { time });
    positionsRound(sold, TUE, [position()], [[openLot()]], { at: at(WED, '08:00'), purpose: 'late' });
    assert.deepEqual(table(sold, HELD), [`${MON} 9101 1000`]);
  });
  test('庫存變空：每一檔都要看得到平倉；中間又加買再一起賣光的也算', async () => {
    for (const [quantity, codes, held] of [[1000, ['9101'], 'suspicious'], [1000, ['9101', '9109'], 'ok'], [1500, ['9101', '9109'], 'ok']] as const) {
      const db = await open();
      positionsRound(db, MON, [position(), other[0]], [[openLot()], [...other[1]]]);
      realizedRound(db, [MON, TUE], codes.map((code, id) => sale({ id, code, quantity, date: TUE })), [], at(TUE, '20:00'));
      for (const time of ['20:30', '20:40']) positionsRound(db, TUE, [], [], { time });
      assert.deepEqual(table(db, `SELECT state FROM v_covered_day WHERE what = 'positions' AND day = '${TUE}'`), [held], `${quantity} ${codes.join()}`);
    }
  });

  test('現股先賣後買的當沖：照先買後賣算不合理、反過來合理的，留空並列出來', async () => {
    // 50 賣、50.2 買回 1000 股：損益 −200 − 71 − 71 − 75 = −417
    const dayTrade = async (price: number, pnl: number) => {
      const db = await open();
      realizedRound(db, [WED, WED], [sale({ price, pnl })], [[closedLot({ date: WED })]]);
      return [...table(db, "SELECT COALESCE(close_cost, 'x') FROM v_realized"), ...table(db, 'SELECT what, actual, reason FROM v_check_item')];
    };
    assert.deepEqual(await dayTrade(50.2, -417), ['x', 'close_cost 546 direction_unknown']);
    assert.deepEqual(await dayTrade(49, 1000 - 71 - 69 - 75), ['x', 'close_cost -1856 direction_unknown']);
    // 先買後賣：賺的、小賠的都照舊
    assert.deepEqual(await dayTrade(50.2, 200 - 71 - 71 - 75), ['146']);
    assert.deepEqual(await dayTrade(49.8, -200 - 71 - 70 - 74), ['144']);
    assert.deepEqual(await dayTrade(50.05, 50 - 71 - 71 - 75), ['146'], '兩種方向都說得通的，當成先買後賣');
    assert.deepEqual(await costOf(1429 - 400, { date: WED }, { cond: 'MarginTrading' }), ['400'], '融資當天平倉的方向是確定的，用一般的上限');
    assert.deepEqual(await dayTrade(50, -5000), ['x', 'close_cost 4929 too_big']);
  });

  test('成交價不四捨五入：位數比商品的多就用多的；均價照同一檔的位數', async () => {
    const db = await open();
    recordSymbol(db, { source: 'sinopac', symbol: '9101', venue: 'TWSE', name: '虛構', currency: 'TWD', priceDecimals: 0, quantityDecimals: 0, multiplier: 1, observedDay: MON, observedAt: 1 });
    positionsRound(db, MON, [position({ price: 50.123456 }), position({ id: 1, quantity: 2000, price: 50 })], [[openLot({ price: 50.1235 })], [openLot({ quantity: 2000, price: 50 })]]);
    realizedRound(db, [WED, WED], [sale({ price: 51.4567 }), sale({ id: 1, price: 51.4551 })]);
    assert.deepEqual(table(db, 'SELECT price FROM v_realized ORDER BY price'), ['51.4551', '51.4567']);
    assert.deepEqual(table(db, 'SELECT avg_price FROM v_position_day'), ['50.0412']);
    assert.deepEqual(table(db, 'SELECT price FROM v_open_lot ORDER BY price'), ['50', '50.1235']);
    assert.deepEqual(all(db, 'SELECT price_decimals FROM instrument'), [{ price_decimals: 4 }]);
    realizedRound(db, [THU, THU], [sale({ date: THU, price: 51.123456789 })]);
    assert.deepEqual(table(db, `SELECT price FROM v_realized WHERE close_day = '${THU}'`), ['51.12345679']);
  });

  test('一檔少一筆、別檔剛好多一筆：總數一樣也算變少', async () => {
    const db = await open();
    realizedRound(db, [WED, WED], [sale(), sale({ id: 1, pnl: 1100 })]);
    realizedRound(db, [WED, WED], [sale(), sale({ id: 1, code: '9105' })], [], at(THU));
    assert.deepEqual(table(db, "SELECT expected, actual, reason FROM v_check_item WHERE what = 'realized'"), ['2 1 fewer']);
  });
  test('庫存的批，建立日比那天晚：不對；有寫但看不懂的費用、損益：不當成沒給', async () => {
    const db = await open();
    positionsRound(db, MON, [position()], [[openLot({ date: FRI })]]);
    assert.deepEqual(table(db, CHECKS), [`position_lots ${MON} 9101 1000 - open_day`]);
    const fee = await open();
    realizedRound(fee, [WED, WED], [sale()], [[closedLot({ fee: '7x' })]]);
    assert.deepEqual(table(fee, CHECKS), [`realized_lots ${WED} 9101 1000 - unreadable_fee`]);
    const pnl = await open();
    positionsRound(pnl, MON, [position({ pnl: '1,000' })], [[openLot()]]);
    assert.deepEqual(table(pnl, CHECKS), [`positions ${MON} - - - unreadable_pnl`]);
  });
  test('買進的編號：還沒賣的批、賣掉的批都指到同一筆買賣；配股沒有', async () => {
    const db = await open();
    positionsRound(db, TUE, [position({ quantity: 700 })], [[openLot({ quantity: 600 }), openLot({ quantity: 100, price: 0, date: TUE })]]);
    realizedRound(db, [MON, TUE], [sale({ date: TUE, quantity: 400, pnl: 400 })], [[closedLot({ quantity: 400, fee: 28 })]]);
    const [bought] = table(db, "SELECT trade_id FROM v_trade WHERE role = 'open'");
    assert.deepEqual(table(db, "SELECT COALESCE(trade_id, '-') FROM v_open_lot ORDER BY price DESC"), [bought, '-']);
    assert.deepEqual(table(db, 'SELECT trade_id FROM v_closed_lot'), [bought]);
  });
  test('照查的時間算，不照存的次序（合併進來的可能比較早）；分成好幾筆的均價除不盡也對', async () => {
    const db = await open();
    realizedRound(db, [WED, WED], [sale({ pnl: 1100 })], [], at(FRI));
    realizedRound(db, [WED, WED], [sale()], [], at(THU));
    assert.deepEqual(table(db, 'SELECT pnl FROM v_realized'), ['1100']);
    positionsRound(db, MON, [position({ price: 50 }), position({ id: 1, quantity: 2000, price: 50.1 })]);
    assert.deepEqual(table(db, 'SELECT avg_price FROM v_position_day'), ['50.07']);
  });
});

describe('獨立查核第 2 輪找到的', () => {
  const OPENED = "SELECT trading_day, kind, quantity, complete FROM v_trade WHERE role = 'open' ORDER BY trading_day, kind";
  test('批換了種類、換了建立日：冒出來的那一筆也標不齊；別檔、那段期間以外的不受影響', async () => {
    const other = position({ id: 1, code: '9109' });
    const swapped = async (lot: Record<string, Json>, extra: Json[] = []) => {
      const db = await open();
      positionsRound(db, MON, [position({ cond: 'MarginTrading' }), other], [[openLot({ cond: 'MarginTrading' })], [openLot({ code: '9109' })]]);
      const quantity = Number(lot.quantity ?? 1000);
      positionsRound(db, WED, [position({ quantity: quantity + extra.length * 1000, price: averageOf([openLot(lot), ...extra]), ...(lot.cond ? { cond: lot.cond } : {}) }), other], [[openLot(lot), ...extra], [openLot({ code: '9109' })]]);
      realizedRound(db, [MON, WED], []);
      return table(db, OPENED.replace('ORDER', "AND symbol = '9101' ORDER")).concat(table(db, OPENED.replace('ORDER', "AND symbol = '9109' ORDER")));
    };
    assert.deepEqual(await swapped({ cond: 'Cash' }), [`${MON} cash 1000 0`, `${MON} margin 1000 0`, `${MON} cash 1000 1`], '融資變現股');
    assert.deepEqual(await swapped({ cond: 'MarginTrading', date: WED, price: 62.5, quantity: 800 }), [`${MON} margin 1000 0`, `${WED} margin 800 0`, `${MON} cash 1000 1`], '減資換新股');
    const db = await open();
    positionsRound(db, TUE, [position()], [[openLot({ date: TUE })]]);
    positionsRound(db, WED, [position()], [[openLot({ date: MON })]]);
    positionsRound(db, THU, [position({ quantity: 2000 })], [[openLot({ date: MON }), openLot({ date: THU })]]);
    realizedRound(db, [MON, THU], []);
    assert.deepEqual(table(db, OPENED), [`${MON} cash 1000 0`, `${TUE} cash 1000 0`, `${THU} cash 1000 1`]);
    const kept = await open();
    positionsRound(kept, TUE, [position({ quantity: 2000 })], [[openLot(), openLot({ date: TUE })]]);
    for (const day of [WED, THU]) positionsRound(kept, day, [position()], [[openLot()]]);
    realizedRound(kept, [MON, THU], []);
    assert.deepEqual(table(kept, OPENED), [`${MON} cash 1000 1`, `${TUE} cash 1000 0`], '一直都在的那一批不受影響');
  });
  test('盤中查到的平倉：流水標不齊，收盤後查過才齊', async () => {
    const db = await open();
    const list = record(db, { query: 'realized', from: WED, to: WED, purpose: 'manual', fetchedAt: at(WED, '10:00'), rows: [sale({ quantity: 400, pnl: 400 })] });
    record(db, { query: 'realized_lots', fetchedAt: at(WED, '10:01'), parent: { fetch: list.id, seq: 0 }, rows: [closedLot({ quantity: 400, fee: 28 })] });
    const closed = "SELECT quantity, complete FROM v_trade WHERE role = 'close'";
    assert.deepEqual(table(db, closed), ['400 0']);
    realizedRound(db, [WED, WED], [sale({ quantity: 400, pnl: 400 })]);
    assert.deepEqual(table(db, closed), ['400 1']);
  });
  test('兩次庫存的股數互相矛盾：不能說齊了', async () => {
    const db = await open();
    positionsRound(db, MON, [position()], [[openLot()]]);
    positionsRound(db, TUE, [position({ quantity: 1100 })], [[openLot({ quantity: 1100 })]]);
    realizedRound(db, [MON, TUE], []);
    assert.deepEqual(table(db, OPENED), [`${MON} cash 1100 0`]);
    assert.deepEqual(table(db, CHECKS), [`quantity ${TUE} 9101 1000 1100 more`]);
  });
  test('賣掉的那晚已實現沒查到：原因寫沒查到，不說批換了；那段期間以外的日子沒查不算', async () => {
    const db = await open();
    positionsRound(db, TUE, [position(), position({ id: 1, code: '9109' })], [[openLot()], [openLot({ code: '9109' })]]);
    positionsRound(db, WED, [position({ code: '9109' })], [[openLot({ code: '9109' })]]);
    const reasons = "SELECT reason FROM v_check_item WHERE what = 'open_lots'";
    assert.deepEqual(table(db, reasons), ['realized_missing']);
    realizedRound(db, [WED, WED], []);
    assert.deepEqual(table(db, reasons), ['lot_changed']);
  });
  test('同一檔分成兩筆、只有一筆的明細查到：照算不會壞掉，標不齊，也不說批不見了', async () => {
    const db = await open();
    positionsRound(db, MON, [position({ code: '9109' })], [[openLot({ code: '9109' })]]);
    positionsRound(db, TUE, [position(), position({ id: 1, quantity: 500 })], [[openLot()], undefined]);
    realizedRound(db, [MON, TUE], []);
    const own = "SELECT quantity, complete FROM v_trade WHERE symbol = '9101'";
    assert.deepEqual(table(db, own), ['1000 0']);
    assert.deepEqual(table(db, "SELECT what, day FROM v_check_item WHERE symbol = '9101'"), [`position_lots ${TUE}`]);
  });
});
