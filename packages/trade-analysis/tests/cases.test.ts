// 一段與加減碼（AC-T-6）、股數會變的事與股利（AC-T-7）、空的與不齊的資料（AC-T-8），一種一個小例子。
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { throughDay } from '../src/index.ts';
import type { AnalysisInput, Reason, Realized } from '../src/index.ts';
import { A, B, closes, day, DAYS, held, input, list, near, run, sale, why } from './support/kit.ts';

const flat = (value = 100) => ({ [A]: closes([value]), [B]: closes([value]) });
const buy = (i: number, openPrice: number, quantity: number) => ({ openDay: day(i), openPrice, quantity });
/** 每一段寫成 [第一天, 最後一天, 損益]。 */
const spans = (of: AnalysisInput) => run(of).r.episodes.list.map((e) => [DAYS.indexOf(e.open), DAYS.indexOf(e.close), e.pnl]);
const tripsOf = (of: AnalysisInput) => run(of).r.episodes.list.flatMap((e) => e.trips.map((t) => [t.kind, t.from, t.to, Math.round(t.quantity), Math.round(t.pnl)]));

describe('AC-T-6 一段與加減碼', () => {
  test('賣光再買是兩段', () => {
    const of = input({ bars: flat(), realized: [sale(day(3), 110, [buy(1, 100, 1000)]), sale(day(6), 90, [buy(4, 100, 1000)])] });
    assert.deepEqual(spans(of), [[1, 3, 10_000], [4, 6, -10_000]]);
    assert.deepEqual(tripsOf(of), []);
  });
  test('留一點再買是同一段，買回算 1 次加減碼', () => {
    const of = input({ bars: flat(), realized: [sale(day(3), 110, [buy(1, 100, 800)]), sale(day(6), 120, [buy(1, 100, 200), buy(5, 104, 800)])] });
    assert.deepEqual(spans(of), [[1, 6, 24_800]]);
    assert.deepEqual(tripsOf(of), [['boughtBack', 3, 5, 800, 4800]], '110 賣、104 買回');
  });
  test('後來加碼的先賣掉算 1 次；分批賣光的不算', () => {
    assert.deepEqual(tripsOf(input({ bars: flat(), realized: [sale(day(3), 110, [buy(1, 100, 500)]), sale(day(6), 120, [buy(1, 100, 500), buy(2, 105, 500)])] })), [['added', 2, 3, 500, 2500]], '配最近買的，不是券商配的那一批');
    const parts = input({ bars: flat(), realized: [sale(day(3), 110, [buy(1, 100, 500)]), sale(day(6), 120, [buy(1, 100, 500)])] });
    assert.deepEqual(spans(parts), [[1, 6, 15_000]]);
    assert.deepEqual(tripsOf(parts), []);
  });
  test('當天賣光又買回是同一段', () => {
    const of = input({ bars: flat(), realized: [sale(day(3), 110, [buy(1, 100, 1000)]), sale(day(6), 120, [buy(3, 108, 1000)])] });
    assert.deepEqual(spans(of), [[1, 6, 22_000]]);
    assert.deepEqual(tripsOf(of), [['boughtBack', 3, 3, 1000, 2000]]);
  });
  test('當沖自成一段，不混進抱著的那一段；先賣後買的也合在同一天', () => {
    const { r } = run(input({ bars: flat(), realized: [sale(day(2), 103, [buy(2, 100, 1000)]), sale(day(2), 104, [{ ...buy(2, 105, 1000) }], { direction: 'short', kind: 'cash' }), sale(day(5), 110, [buy(1, 100, 1000)])] }));
    assert.deepEqual(r.episodes.list.map((e) => [e.dayTrade, DAYS.indexOf(e.open), DAYS.indexOf(e.close), e.pnl, e.invested]).sort(), [[false, 1, 5, 10_000, 100_000], [true, 2, 2, 4000, 205_000]]);
  });
  test('現股和融資是同一段；兩個帳戶各一段；融券另外一段', () => {
    assert.deepEqual(spans(input({ bars: flat(), realized: [sale(day(3), 110, [buy(1, 100, 1000)]), sale(day(5), 110, [buy(2, 100, 1000)], { kind: 'margin' })] })), [[1, 5, 20_000]]);
    assert.equal(spans(input({ bars: flat(), realized: [sale(day(3), 110, [buy(1, 100, 1000)]), sale(day(5), 110, [buy(2, 100, 1000)], { account: 'sample-2' })] })).length, 2);
    assert.deepEqual(spans(input({ bars: flat(), realized: [sale(day(3), 110, [buy(1, 100, 1000)]), sale(day(5), 90, [buy(1, 100, 1000)], { kind: 'short', direction: 'short' })] })), [[1, 3, 10_000], [1, 5, 10_000]]);
  });
  test('只剩零頭就結束，零頭另外列、一樣算進總損益；1% 以上的還沒結束', () => {
    const of = (left: number) => input({ bars: { [A]: closes([100, 100, 100, 110, 120]) }, realized: [sale(day(3), 110, [buy(1, 100, 1000 - left)])], openLots: [held(day(1), 100, left)] });
    const { r } = run(of(5));
    assert.deepEqual([r.episodes.list[0]!.pnl, r.episodes.dust, r.episodes.open, r.totals.pnl], [9950, { count: 1, pnl: 100 }, 0, 10_050]);
    assert.deepEqual(run(of(5), { to: day(2) }).r.episodes.dust, { count: 0, pnl: 0 }, '還沒賣到剩零頭以前不算');
    const gifted = run(input({ bars: { [A]: closes([100]) }, events: [{ instrument: A, day: day(3), stock: 0.005 }], realized: [sale(day(3), 100, [buy(1, 100, 1000)])] })).r;
    assert.deepEqual([gifted.episodes.list.length, gifted.episodes.dust.count], [1, 1], '除權那天賣光，剩下的配股是零頭');
    assert.deepEqual([run(of(20)).r.episodes.list.length, run(of(20)).r.episodes.open], [0, 1]);
  });
  test('最後剩零頭的那一段，中間賣到只剩那幾股時還沒賣光，加減碼照算', () => {
    const of = input({ bars: flat(), realized: [sale(day(3), 110, [buy(1, 100, 400)]), sale(day(6), 120, [buy(5, 104, 1000)])], openLots: [held(day(1), 100, 5)] });
    assert.deepEqual([spans(of), tripsOf(of)], [[[1, 6, 20_000]], [['boughtBack', 3, 5, 400, 2400]]]);
  });
  test('賣光那天又買回一點點，不是零頭', () => {
    const { r } = run(input({ bars: flat(), realized: [sale(day(3), 110, [buy(1, 100, 1000)])], openLots: [held(day(3), 110, 5)] }));
    assert.deepEqual([r.episodes.list.length, r.episodes.dust.count, r.episodes.open], [0, 0, 1]);
  });
  test('同一檔有一筆明細不齊：之前的那幾段可能少了股數，不算勝負', () => {
    const { r } = run(input({ bars: flat(), realized: [sale(day(3), 110, [buy(1, 100, 1000)]), { ...sale(day(5), 105, [buy(4, 100, 1000)]), lots: null }, sale(day(9), 110, [buy(7, 100, 1000)])] }));
    assert.deepEqual([r.episodes.list.map((e) => e.open), r.episodes.incomplete, r.totals.pnl], [[day(7)], 1, 25_000]);
  });
  test('跨過期間的那一段算在結束的期間，用整段的損益', () => {
    const of = input({ bars: { [A]: closes([100, 100, 106, 106, 110]) }, realized: [sale(day(4), 110, [buy(1, 100, 1000)])] });
    assert.equal(run(of, { to: day(3) }).r.episodes.stats.count, 0);
    const { r } = run(of, { from: day(3) });
    assert.deepEqual([r.episodes.list[0]!.pnl, r.totals.pnl], [10_000, 4000]);
  });
  test('向下攤平：比手上的平均低才算；融券相反', () => {
    const of = (price: number, part: Partial<Realized> = {}) => run(input({ bars: flat(), realized: [sale(day(6), 100, [buy(1, 100, 1000), buy(3, price, 1000)], part)] })).r.episodes.list[0]!.averagedDown;
    assert.deepEqual([of(99), of(100), of(101)], [true, false, false]);
    assert.deepEqual([of(99, { kind: 'short', direction: 'short' }), of(101, { kind: 'short', direction: 'short' })], [false, true]);
    // 除權那天加碼：手上的平均先攤成 50 元，60 元買的不是攤平。
    const split = run(input({ bars: { [A]: closes([100, 100, 100, 60]) }, events: [{ instrument: A, day: day(3), stock: 1 }], realized: [sale(day(6), 60, [buy(1, 100, 1000), { ...buy(5, 0, 1000), fee: null }, buy(3, 60, 1000)])] })).r;
    assert.deepEqual(split.episodes.list.map((e) => e.averagedDown), [false]);
    // 減資每股退 2 元、換 0.8 股：手上的平均變成 (50 − 2) ÷ 0.8 = 60 元，61 元買的不是攤平。
    const bars = { [A]: [50, 50, 50, 60].flatMap((close, i) => [{ day: day(i), close, high: close * 1.001, low: close * 0.999 }]) };
    const cut = (price: number) => run(input({ bars, events: [{ instrument: A, day: day(3), ratio: 0.8, refund: 2 }], realized: [sale(day(6), 60, [buy(1, 60, 800), buy(4, price, 1000)])] })).r.episodes.list[0]!.averagedDown;
    assert.deepEqual([cut(61), cut(59)], [false, true]);
  });
});

describe('AC-T-7 股數會變的事與股利', () => {
  const value = (of: AnalysisInput, expected: readonly number[], pnl: readonly number[], what: string) => { const { r } = run(of); list(r.curve.value.slice(0, expected.length), expected, `${what}：市值`); list(r.curve.pnl.slice(0, pnl.length), pnl, `${what}：損益`); return r; };

  test('除權：新股進帳前後的市值都有它', () => {
    const base = { bars: { [A]: closes([100, 100, 100, 85]) }, events: [{ instrument: A, day: day(3), stock: 0.2 }] };
    const expected = [100_000, 100_000, 102_000, 102_000, 102_000];
    value(input({ ...base, openLots: [held(day(1), 100, 1000), held(day(5), 0, 200, { fee: null })] }), expected, [0, 0, 2000, 0, 0], '進帳了');
    const waiting = input({ ...base, openLots: [held(day(1), 100, 1000)] });
    value(waiting, expected, [0, 0, 2000, 0, 0], '還沒進帳');
    assert.equal(run(input({ ...base, through: day(4), openLots: [held(day(1), 100, 1000)], positionDays: [{ account: 'sample-1', instrument: A, kind: 'cash', day: day(4), quantity: 1000 }] })).a.checks.quantity.length, 0, '應收的不算進庫存的核對');
  });
  test('分割：以前的市值、股利用當時的股數', () => {
    const r = value(input({ bars: { [A]: closes([100, 100, 100, 99, 25]) }, events: [{ instrument: A, day: day(3), cash: 1 }, { instrument: A, day: day(4), ratio: 4 }], openLots: [held(day(1), 25, 4000)] }), [100_000, 100_000, 99_000, 100_000], [0, 0, 0, 1000], '分割成四股');
    assert.equal(r.totals.dividends, 1000);
  });
  test('減資：退還股款的不當成賠錢，彌補虧損的也不當成賺', () => {
    const bars = { [A]: [50, 50, 50, 60].flatMap((close, i) => [{ day: day(i), close, high: close * 1.001, low: close * 0.999 }]) };
    const events = [{ instrument: A, day: day(3), ratio: 0.8, refund: 2 }];
    // 券商的成本是 (50 − 2) ÷ 0.8 = 60。
    const r = value(input({ bars, events, openLots: [held(day(1), 60, 800)] }), [50_000, 50_000, 48_000], [0, 0, 0], '每股退 2 元、換 0.8 股');
    assert.equal(r.totals.refunds, 2000);
    // 賣掉的那一批：券商算 800 × (63 − 60) = 2400，全部是價差。
    const sold = run(input({ bars, events, realized: [sale(day(5), 63, [buy(1, 60, 800)])] })).r;
    assert.deepEqual([sold.totals.pnl, sold.totals.brokerRealized, sold.totals.realized, sold.totals.refunds, sold.episodes.list[0]!.pnl], [2400, 2400, 400, 2000, 2400]);
    value(input({ bars: { [A]: closes([20, 20, 20, 40]) }, events: [{ instrument: A, day: day(3), ratio: 0.5 }], openLots: [held(day(1), 40, 500)] }), [20_000, 20_000, 20_000], [0, 0, 0], '只換股、沒退錢');
  });
  test('同一天除權又除息；抱過除息日才賣的股利只算一次', () => {
    const events = [{ instrument: A, day: day(3), cash: 2, stock: 0.1 }];
    value(input({ bars: { [A]: closes([100, 100, 100, 90]) }, events, openLots: [held(day(1), 100, 1000)] }), [100_000, 100_000, 99_000], [0, 0, 1000], '除權息');
    const { r } = run(input({ bars: { [A]: closes([100, 100, 100, 98]) }, events: [{ instrument: A, day: day(3), cash: 2 }], realized: [sale(day(3), 98, [{ ...buy(1, 100, 1000), dividendInPnl: 2000 }])] }));
    assert.deepEqual([r.totals.brokerRealized, r.totals.realized, r.totals.dividends, r.totals.pnl], [0, -2000, 2000, 0], '除息當天賣也領得到');
    assert.equal(run(input({ bars: { [A]: closes([100, 100, 100, 98]) }, events: [{ instrument: A, day: day(3), cash: 2 }], openLots: [held(day(3), 98, 1000)] })).r.totals.dividends, 0, '除息當天買的沒有');
    assert.deepEqual(run(input({ bars: flat(), events: [{ instrument: A, day: day(3), cash: null, rightsIssue: true }], openLots: [held(day(3), 98, 1000)] })).r.totals.coarse.items, [], '那天才買的不受影響');
  });
  test('融券跨過除息：不會變成賺，用券商的總數', () => {
    const { r } = run(input({ bars: { [A]: closes([100, 100, 100, 98]) }, events: [{ instrument: A, day: day(3), cash: 2 }], realized: [sale(day(5), 98, [buy(1, 100, 1000)], { kind: 'short', direction: 'short', pnl: -50, closeCost: null })] }));
    assert.deepEqual(r.totals.coarse.items.map((i) => [i.reason, i.pnl]), [['shortDividend', -50]]);
    assert.deepEqual([r.totals.pnl, r.curve.days.length], [-50, 0]);
  });
  test('融券遇到配股、配股太久沒進帳，都標待確認；休市的事件順延到下一個交易日', () => {
    const reason = (part: object, of: Partial<AnalysisInput>) => run(input({ ...of, bars: flat(), events: [{ instrument: A, day: day(3), ...part }] } as Parameters<typeof input>[0])).r.totals.coarse.items.map((i) => i.reason);
    const short = { openLots: [held(day(1), 100, 1000, { kind: 'short' as const, direction: 'short' as const, tax: 0 })] };
    assert.deepEqual(reason({ stock: 0.1 }, short), ['shortDividend']);
    assert.deepEqual(reason({ stock: 0.1 }, { openLots: [held(day(1), 100, 1000)], options: { creditDays: 10 } }), ['stockDividend']);
    assert.deepEqual([1, 2].map((off) => reason({ stock: 0.2 }, { openLots: [held(day(1), 100, 1000), held(day(5), 0, 200 + off, { fee: null })] }).length), [0, 1], '差不到 2 股的照用');
    assert.deepEqual(reason({ stock: 0.0005 }, { openLots: [held(day(1), 100, 1000)], options: { creditDays: 10 } }), [], '不到 1 股的本來就沒有');
    const { r } = run(input({ bars: flat(), events: [{ instrument: A, day: '2026-01-10', cash: 1 }], openLots: [held(day(4), 100, 1000)] }));
    assert.deepEqual([r.dividends[0]!.day, r.curve.pnl[1]], ['2026-01-10', 1000]);
    assert.deepEqual(run(input({ bars: flat(), openLots: [held(day(1), 100, 1000, { kind: 'short', direction: 'short' })] })).r.totals.coarse.items[0]!.reason, 'feeMissing', '融券的稅沒給、又不知道是哪一種商品');
  });
  test('股利改了金額以前的跟著變；實收不變、換了日子對不到的列出來；只改發放日一元不差', () => {
    const of = (cash: number, payDay: string, part: Pick<AnalysisInput, 'received'> = {}, at = 3) => run(input({ bars: { [A]: closes([100]) }, openLots: [held(day(1), 100, 1000)], events: [{ instrument: A, day: day(at), cash, payDay }], ...part }));
    assert.deepEqual([of(2, day(9)).r.totals.pnl, of(3, day(9)).r.totals.pnl], [2000, 3000]);
    assert.deepEqual([of(3, day(9)).r.curve.pnl[2], of(1.2345, day(9)).r.totals.dividends], [3000, 1234], '算在除息日；不到 1 元的去掉');
    const received = [{ account: 'sample-1', instrument: A, day: day(3), amount: 1960 }];
    for (const cash of [2, 3]) { const { a, r } = of(cash, day(9), { received }); assert.deepEqual([r.totals.pnl, r.dividends[0]!.received, a.checks.unmatchedReceived], [1960, true, []]); }
    assert.deepEqual(of(2, day(9), { received }, 4).a.checks.unmatchedReceived, received);
    const [early, late] = [of(2, day(9)).r, of(2, day(12)).r];
    assert.notDeepEqual(early.dividends, late.dividends);
    assert.deepEqual({ ...early, dividends: [] }, { ...late, dividends: [] });
  });
});

describe('AC-T-8 空的與不齊的資料', () => {
  test('全部是空的', () => {
    for (const days of [DAYS, []]) {
      const { a, r } = run(input({ days }));
      assert.equal(r.totals.pnl, 0);
      assert.deepEqual([r.returns.total, r.drawdown.max, r.episodes.stats.winRate, r.costs.ofGross].map(why), ['none', 'none', 'few', 'none'], '沒有答案，不是 0');
      assert.deepEqual([r.curve.days, r.longTerm, a.units], [[], [], []]);
    }
    assert.deepEqual(run(input({ bars: flat(), openLots: [held(day(1), 100, 1000)] }), { from: '2030-01-01' }).r.curve.days, []);
  });
  test('全賺、全賠、沒賣過、沒有大盤', () => {
    const ten = (pnl: number) => run(input({ realized: Array.from({ length: 10 }, (_, i) => sale(day(i), 100 + pnl, [buy(i, 100, 100)])) })).r.episodes.stats;
    assert.deepEqual([ten(1).winRate.value, why(ten(1).payoff), why(ten(1).profitFactor), why(ten(1).largestLoss)], [1, 'noLoss', 'noLoss', 'noLoss']);
    assert.deepEqual([ten(-1).winRate.value, why(ten(-1).averageWin), ten(-1).payoff.value], [0, 'noWin', 0]);
    const { a, r } = run(input({ bars: flat(), openLots: [held(day(1), 100, 1000)], index: [] }));
    assert.deepEqual([r.episodes.stats.count, r.episodes.open, why(r.returns.market), why(r.returns.excess), r.returns.total.value], [0, 1, 'noIndex', 'noIndex', 0]);
    assert.deepEqual(a.checks.suggestLong, [], '還沒抱滿一年');
  });
  test('停牌沿用前一天；停牌中公司行動用參考價；下市之後一直用最後的價格', () => {
    const { r } = run(input({ bars: { [A]: closes([100, 100, 104, null, null, 60]) }, events: [{ instrument: A, day: day(4), ratio: 2, reference: 52 }], openLots: [held(day(1), 50, 2000)] }));
    list(r.curve.value.slice(0, 5), [100_000, 104_000, 104_000, 104_000, 120_000], '市值');
    const before = [{ day: '2026-01-02', close: 95 }, { day: day(2), close: 100 }];
    list(run(input({ bars: { [A]: before }, openLots: [held(day(1), 95, 1000)] })).r.curve.pnl.slice(0, 2), [0, 5000], '日曆以前的最後一個收盤');
    list(run(input({ bars: { [A]: closes([100, 100, 90], DAYS, false) }, openLots: [held(day(1), 100, 1000)] })).r.curve.pnl.slice(0, 4), [0, -10_000, 0, 0], '損益');
  });
  test('庫存比已實現舊一天：算到兩邊都有的那天，之後賣掉的當成還抱著，不算兩次', () => {
    const covered = [0, 1, 2, 3, 4].flatMap((i) => [{ account: 'sample-1', what: 'realized' as const, day: day(i), state: 'ok' }, { account: 'sample-1', what: 'positions' as const, day: day(i), state: i < 4 ? 'ok' : 'partial' }]);
    const sources = { days: DAYS, accounts: ['sample-1'], covered };
    const through = throughDay({ ...sources, sources: [day(9)] })!;
    assert.equal(through, day(3));
    assert.equal(throughDay({ ...sources, sources: [day(9), day(2)] }), day(2), '收盤、股利、指數也要到');
    assert.equal(throughDay({ ...sources, accounts: ['sample-1', 'sample-2'], sources: [] }), null);
    const { r } = run(input({ through, bars: { [A]: closes([100, 100, 105]) }, realized: [sale(day(4), 105, [buy(1, 100, 1000)])] }));
    assert.deepEqual([r.to, r.totals.pnl, r.totals.realized, r.episodes.open], [day(3), 5000, 0, 1]);
  });
  test('庫存查到了、有幾檔沒有明細的那天也算查過；可疑的、已實現只查過盤中的不算', () => {
    const through = (positions: string, realized: string) => throughDay({ days: DAYS, accounts: ['sample-1'], covered: [{ account: 'sample-1', what: 'positions', day: day(3), state: positions }, { account: 'sample-1', what: 'realized', day: day(3), state: realized }], sources: [day(9)] });
    assert.deepEqual([through('lots_missing', 'ok'), through('suspicious', 'ok'), through('ok', 'partial'), through('ok', 'lots_missing')], [day(3), null, null, null]);
  });

  const holding = { account: 'sample-1', instrument: A, kind: 'margin', direction: 'long', quantity: 2000, averagePrice: 101, unrealized: 7000 } as const;
  const stock = (of: Partial<Parameters<typeof input>[0]>) => input({ bars: { [A]: closes([100, 100, 104]), [B]: closes([50]) }, holdings: [holding], ...of });
  const coarseOf = (r: ReturnType<typeof run>['r']) => r.totals.coarse.items.map((x) => [x.instrument, x.reason, x.lots, x.pnl, x.openCost]);
  test('還抱著的沒有明細：總損益用券商的未實現，不進曲線；同一檔現股有明細的照算', () => {
    const { r, a } = run(stock({ openLots: [held(day(1), 100, 1000)], positionDays: [{ account: 'sample-1', instrument: A, kind: 'margin', day: day(3), quantity: 2000 }, { account: 'sample-1', instrument: A, kind: 'cash', day: day(3), quantity: 999 }] }));
    assert.deepEqual(coarseOf(r), [[A, 'holdingLots', 1, 7000, 202_000]]);
    assert.deepEqual([r.totals.pnl, r.totals.unrealized, r.curve.value.at(-1), r.contributions.map((c) => c.pnl), r.totals.check.ok], [11_000, 4000, 104_000, [11_000], true]);
    assert.deepEqual(a.checks.quantity.map((q) => [q.kind, q.actual]), [['cash', 1000]], '沒有明細的不再說一次股數不一樣');
    assert.deepEqual(coarseOf(run(stock({ holdings: [{ ...holding, averagePrice: null, unrealized: null }] })).r), [[A, 'holdingLots', 1, null, null]], '券商也沒給的寫不知道');
  });
  test('還抱著的沒有明細：只看一段期間時不知道是多少；只看長期持有時照標記分', () => {
    for (const period of [{ from: day(2) }, { to: day(5) }, { from: '2025-01-01' }]) assert.deepEqual(coarseOf(run(stock({}), period).r).map((x) => x[3]), [null]);
    assert.deepEqual([coarseOf(run(stock({}), { to: day(5) }).r)[0]![4], coarseOf(run(stock({}), { from: day(2) }).r)[0]![4]], [null, 202_000]);
    assert.deepEqual([run(stock({}), { selection: 'long' }).r.totals.coarse.items.length, run(stock({}), { selection: 'trade' }).r.totals.coarse.items.length, run(stock({}), { from: '2030-01-01' }).r.totals.coarse.items.length], [0, 1, 0]);
  });
  test('還抱著的沒有明細：賣掉的照算損益、不算勝負；當沖、另一個方向、別檔、別的帳戶不受影響', () => {
    const sold = [sale(day(3), 110, [buy(1, 100, 1000)]), sale(day(5), 102, [buy(5, 100, 1000)]), sale(day(4), 90, [buy(2, 100, 1000)], { kind: 'short', direction: 'short' }), { ...sale(day(3), 51, [buy(1, 50, 1000)]), instrument: B }, sale(day(3), 110, [buy(1, 100, 1000)], { account: 'sample-2' })];
    const { r } = run(stock({ realized: sold }));
    assert.deepEqual([r.totals.brokerRealized, r.totals.realized, r.episodes.incomplete], [33_000, 33_000, 1]);
    assert.deepEqual(r.episodes.list.map((e) => [e.account, e.instrument, e.direction, e.dayTrade]).sort(), [['sample-1', A, 'long', true], ['sample-1', A, 'short', false], ['sample-1', B, 'long', false], ['sample-2', A, 'long', false]].sort());
  });
  test('還抱著的沒有明細：同一檔同一種有幾批有明細的不重複算；算到的那天之後才賣的分不開，寫不知道', () => {
    const part = { ...held(day(1), 100, 500), kind: 'margin' as const };
    const { r } = run(stock({ openLots: [part, held(day(1), 100, 1000)] }));
    assert.deepEqual([r.totals.pnl, r.curve.value.at(-1)], [11_000, 104_000], '融資那幾批已經在券商的未實現裡');
    const later = (of: object) => coarseOf(run(stock({ through: day(4), realized: [sale(day(6), 104, [buy(1, 100, 1000)], { kind: 'margin', ...of })] })).r).filter((x) => x[1] === 'holdingLots').map((x) => x.slice(3));
    assert.deepEqual([later({}), later({ kind: 'cash' }), later({ lots: null, kind: 'cash' }), later({ account: 'sample-2' }), later({ lots: null, closeDay: day(3) }), later({ lots: null, account: 'sample-2' }), later({ lots: null, instrument: B }), later({ lots: null, direction: 'short' })], [[[null, null]], [[7000, 202_000]], [[null, null]], ...Array(5).fill([[7000, 202_000]])]);
  });
  test('還抱著的沒有明細：可能也領了股利，填的實收不全部分給有明細的', () => {
    const paid = (of: object) => { const { r, a } = run(stock({ openLots: [held(day(1), 100, 1000)], events: [{ instrument: A, day: day(3), cash: 1 }], received: [{ account: 'sample-1', instrument: A, day: day(3), amount: 2990 }], ...of })); return [r.totals.dividends, a.checks.unmatchedReceived.length]; };
    assert.deepEqual([paid({}), paid({ holdings: [] }), paid({ holdings: [{ ...holding, direction: 'short', kind: 'short' }] }), paid({ holdings: [{ ...holding, account: 'sample-2' }] }), paid({ holdings: [{ ...holding, instrument: B }] })], [[1000, 1], ...Array(4).fill([2990, 0])]);
  });
  test('還抱著的沒有明細：配股可能在裡面，不再補一批、除權的跌價也不當成賠；賣掉的總數照算，還抱著的寫不知道', () => {
    const gift = [{ instrument: A, day: day(3), stock: 0.1 }];
    const of = (part: object) => { const { r } = run(input({ bars: { [A]: closes([100, 100, 100, 100 / 1.1]) }, events: gift, ...part })); return [Math.round(r.totals.pnl) + 0, r.returns.total.value === null ? null : Math.round(r.returns.total.value * 1e6) + 0, r.totals.coarse.items.map((x) => `${x.reason} ${x.pnl}`)]; };
    const rest = { ...holding, kind: 'cash', quantity: 1200, averagePrice: 83, unrealized: 9091 };
    const sold = [sale(day(5), 100 / 1.1, [buy(1, 100, 1000)])];
    const loss = `stockDividend ${sold[0]!.pnl}`;
    assert.deepEqual(of({ realized: sold, openLots: [held(day(1), 100, 1000), held(day(5), 0, 200)] }), [0, 0, []], '明細都有的');
    assert.deepEqual(of({ realized: sold, holdings: [rest] }), [0, null, [loss, 'holdingLots 9091']]);
    assert.deepEqual(of({ openLots: [held(day(1), 100, 1000, { kind: 'margin' })], holdings: [{ ...rest, quantity: 100 }] }), [9091, null, ['stockDividend null', 'holdingLots 9091']], '融資有明細、現股只有配來的');
    assert.deepEqual(of({ openLots: [held(day(1), 100, 1000), held(day(5), 0, 300)], holdings: [{ ...rest, kind: 'margin' }] }), [9091, null, ['stockDividend null', 'holdingLots 9091']], '多的是沒有明細的那幾批配的');
    assert.deepEqual(of({ openLots: [held(day(1), 100, 1000), held(day(5), 0, 50)], holdings: [{ ...rest, kind: 'margin' }] })[2], ['stockDividend null', 'holdingLots 9091'], '比該有的少');
    assert.deepEqual(of({ openLots: [held(day(1), 100, 1000), held(day(5), 0, 100)], holdings: [{ ...rest, kind: 'margin' }] }), [9091, 0, ['holdingLots 9091']], '剛好對得上的照算');
    for (const other of [{ account: 'sample-2' }, { instrument: B }, { kind: 'short', direction: 'short' }]) assert.equal(of({ openLots: [held(day(1), 100, 1000)], holdings: [{ ...rest, ...other }] })[1], 0, '別的不影響應收');
  });

  const bars = { [A]: closes([100]) };
  const lot = buy(1, 100, 1000);
  const cash = (part: object) => ({ bars, events: [{ instrument: A, day: day(3), ...part }] });
  const cases: [Reason, Parameters<typeof input>[0]][] = [
    ['lotsMissing', { bars, realized: [{ ...sale(day(5), 105, [lot]), lots: null }] }],
    ['closeCost', { bars, realized: [{ ...sale(day(5), 105, [lot]), closeCost: null }] }],
    ['noPrice', { realized: [sale(day(5), 105, [lot])] }],
    ['noMarket', { realized: [{ ...sale(day(5), 105, [lot]), instrument: 'UNKNOWN:9109' }] }],
    ['badDay', { bars, realized: [sale(day(5), 105, [{ ...lot, openDay: '2026-01-10' }])] }],
    ['feeMissing', { bars, realized: [sale(day(5), 105, [{ ...lot, fee: null }])] }],
    ['dividendUnknown', { ...cash({ cash: null }), realized: [sale(day(5), 105, [lot])] }],
    ['dividendUnknown', { bars, realized: [sale(day(5), 105, [{ ...lot, dividendInPnl: 500 }])] }],
    ['dividendInPnl', { ...cash({ cash: 1 }), realized: [sale(day(5), 105, [{ ...lot, dividendInPnl: null }])] }],
    ['rightsIssue', { ...cash({ rightsIssue: true }), realized: [sale(day(5), 105, [lot])] }],
    ['ratioUnknown', { ...cash({ ratio: null }), realized: [sale(day(5), 105, [lot])] }],
    ['priceBasis', { ...cash({ ratio: 4 }), realized: [sale(day(5), 105, [{ ...lot, openPrice: 60 }])] }],
    ['priceBasis', { bars: { [A]: closes([100, 100, 100, 25]) }, events: [{ instrument: A, day: day(3), ratio: 4 }], realized: [sale(day(5), 27, [{ ...lot, quantity: 4000 }])] }],
    ['priceFar', { bars, realized: [sale(day(5), 105, [{ ...lot, openPrice: 100_000 }])] }],
    ['priceFar', { bars, realized: [{ ...sale(day(5), 105, [{ ...lot, openPrice: 0.1, fee: null }]), closeCost: null }] }],
    ['priceFar', { bars, realized: [sale(day(5), 105_000, [lot])] }],
    ['priceFar', { ...cash({ ratio: 4 }), realized: [sale(day(5), 105, [{ ...lot, openPrice: 100_000 }])] }],
    ['stockDividend', { ...cash({ stock: 0.2 }), realized: [sale(day(5), 105, [lot, { ...buy(4, 0, 150), fee: null }])] }],
    ['stockDividend', { ...cash({ stock: null }), realized: [sale(day(5), 105, [lot])] }],
    ['stockDividend', { bars, realized: [sale(day(5), 105, [{ ...lot, openPrice: 0, fee: null }])] }],
  ];
  for (const [i, [reason, part]] of cases.entries()) {
    test(`算不準的移到只有總數的那一塊：${reason}（${i + 1}）`, () => {
      const { a, r } = run(input({ ...part, openLots: [held(day(1), 100, 1000, { instrument: B })], bars: { ...part.bars, [B]: closes([100, 100, 103]) } }));
      const pnl = part.realized![0]!.pnl;
      assert.deepEqual(r.totals.coarse.items.map((x) => [x.reason, x.pnl]), [[reason, pnl]]);
      assert.deepEqual([r.totals.pnl, r.totals.coarse.pnl, r.curve.pnl.reduce((a, b) => a + b, 0)], [pnl + 3000, pnl, 3000], '總損益有、曲線沒有');
      assert.deepEqual([r.episodes.stats.count, r.episodes.incomplete], [0, reason === 'lotsMissing' ? 0 : 1]);
      // 時間軸上看得到，寫原因；還沒賣的那天看，賺賠還不知道。明細不齊的連哪天買的都不知道，不在這裡。
      const of = (to?: string) => a.spans(to === undefined ? {} : { to }).filter((x) => x.instrument === part.realized![0]!.instrument).map((x) => [x.open, x.reason, x.close, x.pnl, x.rate]);
      assert.deepEqual(of().map((x) => x.slice(1)), reason === 'lotsMissing' ? [] : [[reason, day(5), pnl, null]]);
      if (reason === 'badDay') assert.equal(of()[0]![0], null, '買的那天不是交易日');
      if (reason !== 'lotsMissing') assert.deepEqual(of(day(4)).map((x) => x.slice(2)), [[null, null, null]]);
      if (a.units[0]?.reason) assert.equal(a.episode(a.units[0].id), null);
    });
  }
  test('價格和那天的行情差兩倍以上：不照算，總損益不會被帶歪；差一點的照算，沒有那天日 K 的另外數', () => {
    const none = { lots: 0, near: 0, far: 0, unseen: 0 };
    const marks = new Map([[A, 'long'], [B, 'long']] as const);
    const good = held(day(1), 100, 1000, { instrument: B });
    const up = { [A]: closes([100]), [B]: closes([100, 100, 103]) };
    // 買進價大了 1,000 倍。
    const { a, r } = run(input({ marks, bars: up, openLots: [held(day(1), 100_000, 1000), good] }));
    assert.deepEqual([r.totals.pnl, r.totals.unrealized, r.totals.coarse], [3000, 3000, { items: [{ account: 'sample-1', instrument: A, direction: 'long', reason: 'priceFar', lots: 1, pnl: null, openCost: null }], pnl: 0, unknown: 1 }]);
    assert.deepEqual([r.longTerm.map((x) => x.instrument), r.contributions.map((x) => x.instrument), r.concentration.holdings.map((x) => x.instrument), a.priceChart(A)], [[B], [B], [B], null]);
    assert.deepEqual(a.checks.prices, { open: { lots: 2, near: 0, far: 1, unseen: 0 }, closed: none });

    // 只有收盤價時最寬是 123；差一點的照算。有最高最低時照它放寬 1%。
    const one = (openPrice: number, bar: object = {}, part = {}) => { const got = run(input({ bars: { [A]: closes([100]).map((b) => ({ ...b, ...bar })) }, openLots: [held(day(1), openPrice, 1000)], ...part })); return [got.a.checks.prices.open, got.r.totals.coarse.items.length]; };
    const [inside, nearly, far, unseen] = [{ ...none, lots: 1 }, { ...none, lots: 1, near: 1 }, { ...none, lots: 1, far: 1 }, { ...none, lots: 1, unseen: 1 }];
    assert.deepEqual([one(123), one(124), one(245), one(246), one(82), one(41), one(40)], [[inside, 0], [nearly, 0], [nearly, 0], [far, 1], [inside, 0], [nearly, 0], [far, 1]]);
    assert.deepEqual([one(123, { high: 0, low: 0 }), one(124, { high: 0, low: 0 }), one(82, { high: 0, low: 0 }), one(81, { high: 0, low: 0 })], [[inside, 0], [nearly, 0], [inside, 0], [nearly, 0]], '最高最低是 0 的當成沒有');
    assert.deepEqual([one(111, { high: 110, low: 90 }), one(112, { high: 110, low: 90 }), one(222, { high: 110, low: 90 }), one(223, { high: 110, low: 90 }), one(89, { high: 110, low: 90 })], [[inside, 0], [nearly, 0], [nearly, 0], [far, 1], [nearly, 0]]);
    assert.deepEqual(one(100_000, {}, { bars: { [A]: closes([100, null, 100]) } }), [unseen, 0], '沒有那天的日 K 比不了，照算');
    assert.deepEqual(one(100, {}, { events: [{ instrument: A, day: day(3), ratio: null }] }), [unseen, 1], '換幾股不知道，換不回買進當時的');
  });
  test('券商的已實現：明細不齊的也算，照賣出那天分到期間裡；分成交易與長期持有也一樣', () => {
    const of = { ...input({ bars: flat(), realized: [
      sale(day(3), 110, [buy(1, 100, 1000)]), { ...sale(day(4), 110, [buy(1, 100, 1000)], { instrument: B }), lots: null, pnl: 700 },
      { ...sale(day(7), 110, [buy(1, 100, 1000)]), lots: null, pnl: -50 }, sale(day(8), 90, [buy(6, 100, 1000)], { instrument: B }),
    ] }), marks: new Map([[B, 'long' as const]]) };
    const got = (selection: 'all' | 'trade' | 'long') => [[1, 5], [6, 9], [1, 9]].map(([from, to]) => run(of, { from: day(from!), to: day(to!), selection }).r.totals.brokerRealized);
    assert.deepEqual([got('all'), got('trade'), got('long')], [[10_700, -10_050, 650], [10_000, -50, 9950], [700, -10_000, -9300]]);
  });
  test('同一筆平倉有一批的價格不對：整筆照股數分券商的損益，加起來一樣；之後才平倉的算在還沒賣的', () => {
    const bars = { [A]: closes([100]) };
    const plan = { account: 'sample-1', from: '2020-01-01', discount: 0.5, minFee: 1, basis: 'auto' as const };
    // 其中一批是當天買的，分在另一段：兩段加起來是券商的 6,000，不是兩個差很多的大數字。
    const mixed = { ...sale(day(5), 102, [{ ...buy(1, 100, 2000), fee: 285 }, { ...buy(5, 100_000, 1000), fee: 142 }]), pnl: 6000, closeCost: null };
    const wrong = [5, 6, 7].map((i) => held(day(i), 100_000, 1000, { instrument: B, fee: 142 }));
    const { a, r } = run(input({ bars: { ...bars, [B]: closes([100]) }, feePlans: [plan], realized: [mixed, sale(day(9), 105, [{ ...buy(7, 150, 1000), fee: 213 }], { cost: 0 })], openLots: wrong }));
    assert.deepEqual(r.totals.coarse.items.map((x) => [x.reason, x.pnl]), [['priceFar', 4000], ['priceFar', 2000], ['priceFar', null]]);
    assert.deepEqual([r.totals.brokerRealized, a.checks.prices.closed, a.checks.unsplit], [6000 - 45_213, { lots: 3, near: 1, far: 1, unseen: 0 }, 1], '沒賣錯價格的另外那一筆照算');
    assert.equal(a.checks.plans[0]!.resolved, 'list', '價格不對的不拿來認手續費打過折了沒');
    // 平倉價不對的，每一批都算；算到的那天以後才平倉的，平倉價還用不到。
    const late = (price: number, openPrice: number) => run(input({ bars, through: day(4), realized: [sale(day(5), price, [buy(1, openPrice, 1000)])] }));
    assert.deepEqual([late(100_000, 100), late(100, 100_000)].map((x) => [x.a.checks.prices.open, x.a.checks.prices.closed.lots, x.r.totals.coarse.unknown]), [[{ lots: 1, near: 0, far: 0, unseen: 0 }, 0, 0], [{ lots: 1, near: 0, far: 1, unseen: 0 }, 0, 1]]);
    assert.deepEqual(run(input({ bars, realized: [sale(day(5), 100_000, [buy(1, 100, 1000), buy(2, 100, 1000)])] })).a.checks.prices.closed, { lots: 2, near: 0, far: 2, unseen: 0 });
    assert.deepEqual(run(input({ bars, through: day(4), realized: [sale(day(5), 100, [buy(1, 100, 1000), buy(2, 100_000, 1000)])] })).r.totals.coarse.items.map((x) => x.openCost), [null]);
    assert.equal(run(input({ bars, realized: [sale(day(5), 100_000, [buy(1, 100, 0)])] })).r.totals.pnl, 0, '0 股的不會變成 NaN');
    const thin = (list: (number | null)[], price: number, openPrice: number) => { const got = run(input({ bars: { [A]: closes(list) }, realized: [sale(day(5), price, [buy(1, openPrice, 1000)])] })); return [got.a.checks.prices.closed, got.r.totals.coarse.items.length]; };
    const unseen = { lots: 1, near: 0, far: 0, unseen: 1 };
    assert.deepEqual([thin([100, null, 100], 100, 100), thin([100, 100, 100, 100, 100, null, 100], 300, 100)], [[unseen, 0], [unseen, 0]], '買進或平倉那天沒有日 K，比不了');
    assert.deepEqual([thin([100, null, 100], 300, 100), thin([100, 100, 100, 100, 100, null, 100], 100, 300)], [[{ ...unseen, far: 1, unseen: 0 }, 1], [{ ...unseen, far: 1, unseen: 0 }, 1]], '另一邊差很多的還是不照算');
    const gifted = run(input({ bars, events: [{ instrument: A, day: day(3), stock: 0.2 }], realized: [sale(day(9), 100, [buy(1, 100, 1000), { ...buy(5, 0, 200), fee: null }])] }));
    assert.deepEqual([gifted.a.checks.prices.closed, gifted.r.totals.coarse.items], [{ lots: 2, near: 0, far: 0, unseen: 0 }, []], '配股沒有買進價，不用比');
  });
  test('價格不對的那一筆裡有配股：配股已經進帳戶了，不會多出一批還抱著的，之後再買的照算', () => {
    const events = [{ instrument: A, day: day(3), stock: 0.2 }];
    for (const wrong of [{ openPrice: 100_000 }, { openPrice: 100, fee: null }]) {
      const sold = { ...sale(day(5), 100, [{ ...buy(1, 100, 1000), ...wrong }, { ...buy(4, 0, 200), fee: null }]), pnl: 20_000, closeCost: null };
      const { r } = run(input({ bars: { [A]: closes([100, 100, 100, 100, 100, 100, 100, 110]) }, events, realized: [sold], openLots: [held(day(6), 100, 1000)] }));
      assert.deepEqual([r.totals.pnl, r.totals.unrealized, r.totals.coarse.items.map((x) => [x.lots, x.pnl])], [30_000, 10_000, [[2, 20_000]]]);
    }
  });
  test('中間有還沒查到的日子時，價格差很多寫還沒查齊；漏了分割的看得到那天跳很多；成本不管原因寫哪一種都是不知道', () => {
    const split = { bars: { [A]: closes([100, 100, 100, 25]) }, openLots: [held(day(1), 25, 4000)] };
    const got = (part: object) => { const { a, r } = run(input({ ...split, ...part })); return [r.totals.coarse.items.map((x) => [x.reason, x.openCost]), a.checks.jumps.map((j) => j.day), a.checks.prices.open.far]; };
    assert.deepEqual(got({ unknown: [{ instrument: A, from: day(3), to: day(3) }] }), [[['eventUnknown', null]], [day(3)], 1]);
    assert.deepEqual(got({}), [[['priceFar', null]], [day(3)], 1]);
    assert.deepEqual(got({ openLots: [held(day(1), 100, 1000, { fee: null })], unknown: [{ instrument: A, from: day(3), to: day(3) }] })[0], [['feeMissing', 100_000]], '別的原因不蓋掉');
    assert.deepEqual(got({ openLots: [held(day(1), 100, 1000), held(day(2), 100_000, 1000)] }), [[['priceFar', null]], [day(3)], 1], '同一段有一批的價格不對');
    const old = run(input({ ...split, openLots: [held(day(1), 25, 4000, { asOf: day(2) })] }));
    assert.deepEqual(old.r.totals.coarse.items.map((x) => [x.reason, x.openCost]), [['badDay', null]]);
    assert.deepEqual(old.a.checks.jumps, [], '日子壞掉的不知道抱到哪天');
  });
  test('融券的先賣價、買回價一樣比', () => {
    const short = { direction: 'short', kind: 'short' } as const;
    const bars = { [A]: closes([100]) };
    const { a, r } = run(input({ bars, realized: [sale(day(5), 0.09, [buy(1, 100, 1000)], short)], openLots: [held(day(7), 100_000, 1000, { ...short, tax: 0 })] }));
    assert.deepEqual([a.checks.prices.closed.far, a.checks.prices.open.far, r.totals.coarse.items.map((x) => x.reason)], [1, 1, ['priceFar', 'priceFar']]);
  });
  test('價格不對的那一批，不影響同一檔其他批認出是分割前還是分割後的價格', () => {
    const events = [{ instrument: A, day: day(3), ratio: 4 }, { instrument: A, day: day(8), ratio: 2 }];
    const { r } = run(input({ bars: { [A]: closes([100, 100, 100, 25, 25, 25, 25, 25, 12.5]) }, events, realized: [sale(day(5), 26, [buy(1, 25, 4000)])], openLots: [held(day(6), 12_500, 2000)] }));
    assert.deepEqual([r.totals.coarse.items.map((x) => x.reason), r.totals.pnl, r.episodes.list.length], [['priceFar'], 4000, 1]);
  });
  test('先賣後買的現股當沖：券商寫成先買後賣，換回來才不會把價差當成費用', () => {
    // 100 元賣、90 元買回：手續費 142、128，稅 150。
    const back = { ...sale(day(2), 90, [{ ...buy(2, 100, 1000), fee: 142, tax: 150 }]), pnl: 10_000 - 142 - 150 - 128, closeCost: null };
    const { a, r } = run(input({ taxClass: new Map([[A, 'stock']]), bars: flat(), realized: [back] }));
    assert.deepEqual([r.totals.pnl, r.costs.fee, r.costs.tax, r.costs.unsplit, r.costs.priceGain, r.episodes.list[0]!.direction, a.checks.unsplit], [9580, 270, 150, 0, 10_000, 'short', 0]);
    assert.equal(run(input({ bars: flat(), realized: [{ ...back, pnl: 20_000 }] })).r.totals.coarse.items[0]!.reason, 'closeCost', '兩個方向都不合理的不猜');
    assert.equal(run(input({ bars: flat(), realized: [{ ...back, lots: [{ ...back.lots![0]!, tax: null }] }] })).r.totals.coarse.items[0]!.reason, 'closeCost', '稅沒寫的不猜');
    // 100 買、100.1 賣，買方的稅沒寫：反過來也算得出合理的數字，但不是先賣後買的證據。
    const plain = { ...sale(day(2), 100.1, [{ ...buy(2, 100, 1000), fee: 142 }], { cost: 292 }), closeCost: null };
    for (const lots of [plain.lots!, plain.lots!.map((l) => ({ ...l, tax: null }))]) assert.deepEqual(run(input({ bars: flat(), realized: [{ ...plain, lots }] })).r.totals.coarse.items.map((i) => [i.reason, i.direction]), [['closeCost', 'long']]);
    assert.equal(run(input({ bars: flat(), realized: [{ ...back, pnl: back.pnl - 450 }] })).r.totals.coarse.items[0]!.reason, 'closeCost', '反過來的費用也太多');
  });
  test('股數或倒推的費用和券商的不合：移到只有總數的那一塊，損益不會不見', () => {
    const ok = sale(day(5), 105, [lot], { cost: 442 });
    for (const [bad, reason] of [[{ ...ok, lots: [] }, 'lotsMissing'], [{ ...ok, quantity: 2000 }, 'lotsMissing'], [{ ...ok, pnl: ok.pnl - 5 }, 'closeCost'], [{ ...sale(day(2), 105, [buy(5, 100, 1000)]) }, 'badDay']] as const) {
      const { r } = run(input({ bars, through: day(4 + (reason === 'badDay' ? 0 : 5)), realized: [bad] }));
      assert.deepEqual([r.totals.coarse.items.map((x) => x.reason), r.totals.pnl], [[reason], bad.pnl]);
    }
    assert.equal(run(input({ bars, openLots: [held(day(1), 100, 1000, { asOf: day(9) })] })).r.totals.coarse.items[0]!.reason, 'badDay', '庫存比算到的那天舊');
  });
  test('只有總數的那一塊也照期間切：之後才平倉的還不知道多少，之前的不算', () => {
    const of = (from: number, to: number) => run(input({ bars, realized: [{ ...sale(day(5), 105, [lot]), lots: null }, sale(day(6), 105, [{ ...lot, fee: null }])] }), { from: day(from), to: day(to) }).r.totals.coarse;
    assert.deepEqual([of(1, 4), of(5, 5), of(6, 6), of(7, 9)].map((x) => [x.pnl, x.unknown, x.items.length]), [[0, 2, 2], [5000, 1, 2], [5000, 0, 1], [0, 0, 0]]);
  });
  test('期間在算到的那天之後、前後顛倒，都當成空的', () => {
    const of = input({ bars, through: day(10), openLots: [held(day(1), 100, 1000)], realized: [{ ...sale(day(5), 105, [lot]), lots: null }] });
    for (const period of [{ from: day(12) }, { from: day(11) }, { from: day(4), to: day(2) }]) {
      const { r } = run(of, period);
      assert.deepEqual([r.from, r.to, r.totals.pnl, r.totals.coarse.items, r.curve.days], [null, null, 0, [], []]);
    }
  });
  test('長期持有的只當沖過、又沒有收盤價', () => {
    const { r } = run(input({ marks: new Map([[A, 'long']]), realized: [sale(day(2), 103, [buy(2, 100, 1000)])] }));
    assert.deepEqual([r.longTerm[0]!.value, r.longTerm[0]!.pnl], [0, 3000]);
  });
  test('公司行動那天沒成交、又沒給參考價：自己算，不會多出好幾倍', () => {
    const { r } = run(input({ bars: { [A]: closes([100, 100, 100, null, null, 26]) }, events: [{ instrument: A, day: day(3), ratio: 4 }], openLots: [held(day(1), 25, 4000)] }));
    list(r.curve.value.slice(0, 5), [100_000, 100_000, 100_000, 100_000, 104_000], '市值');
    const both = run(input({ bars: { [A]: closes([100, 100, 100, null, null, 90]) }, events: [{ instrument: A, day: day(3), cash: 2, stock: 0.1 }], openLots: [held(day(1), 100, 1000)] })).r;
    list(both.curve.pnl.slice(0, 5), [0, 0, 0, 0, 1000], '除權息那天不賺不賠');
  });
  test('不合理的公司行動當成拿不到；一模一樣的兩筆當成一筆；日曆以前的不擠到第一天', () => {
    const reason = (part: object) => run(input({ bars, events: [{ instrument: A, day: day(3), ...part }], openLots: [held(day(1), 100, 1000)] })).r.totals.coarse.items[0]?.reason;
    assert.deepEqual([{ ratio: 0 }, { ratio: 0, refund: 1 }, { cash: Number.NaN }, { cash: -1 }, { stock: -0.1 }, { refund: Number.POSITIVE_INFINITY }].map(reason), ['ratioUnknown', 'ratioUnknown', 'dividendUnknown', 'dividendUnknown', 'stockDividend', 'ratioUnknown']);
    const twice = { instrument: A, day: day(3), cash: 1 };
    assert.equal(run(input({ bars, events: [twice, { ...twice }], openLots: [held(day(1), 100, 1000)] })).r.totals.dividends, 1000);
    const old = ['2025-06-02', '2025-09-01'].map((d) => ({ instrument: A, day: d, cash: 1, reference: 7 }));
    const { r } = run(input({ bars: { [A]: closes([null, 100]) }, marks: new Map([[A, 'long']]), events: [...old, twice], openLots: [held(day(1), 100, 1000)] }));
    near(r.longTerm[0]!.yieldOnCost.value, 0.03, '最近一年三次');
  });
  test('同一檔有一筆明細不齊時，實收不能全部分給剩下的', () => {
    const received = [{ account: 'sample-1', instrument: A, day: day(3), amount: 4000 }];
    const gone = { ...sale(day(5), 98, [{ ...lot, dividendInPnl: 2000 }]), lots: null };
    const { a, r } = run(input({ bars: { [A]: closes([100, 100, 100, 98]) }, events: [{ instrument: A, day: day(3), cash: 2 }], realized: [gone], openLots: [held(day(1), 100, 1000)], received }));
    assert.deepEqual([r.totals.pnl, r.totals.dividends, a.checks.unmatchedReceived], [0, 2000, received]);
    const strange = sale(day(5), 98, [{ ...lot, openDay: '2026-01-10', dividendInPnl: 2000 }]);
    assert.equal(run(input({ bars: { [A]: closes([100, 100, 100, 98]) }, events: [{ instrument: A, day: day(3), cash: 2 }], realized: [strange], openLots: [held(day(1), 100, 1000)], received })).r.totals.pnl, 0, '日子不對的那一批也一樣');
  });
  test('有一批日子不對的那一檔，不算勝負；勝率固定只算標成交易的', () => {
    const { r } = run(input({ bars, realized: [sale(day(3), 110, [buy(1, 100, 1000)]), sale(day(4), 20, [{ ...lot, openDay: '2026-01-10' }])] }));
    assert.deepEqual([r.episodes.stats.count, r.episodes.incomplete], [0, 2]);
    const both = input({ bars: flat(), marks: new Map([[B, 'long']]), realized: [sale(day(3), 110, [buy(1, 100, 1000)]), sale(day(3), 90, [buy(1, 100, 1000)], { instrument: B })] });
    for (const selection of ['all', 'long', 'trade'] as const) assert.deepEqual(run(both, { selection }).r.episodes.list.map((e) => e.instrument), [A]);
  });
  test('還沒查到有沒有公司行動的那幾天，抱著的才標；當天買的、當天以前賣的、當沖不標', () => {
    const reason = (from: number, to: number, instrument = A) => run(input({ bars: flat(), realized: [sale(day(5), 100, [buy(3, 100, 1000)]), sale(day(4), 100, [buy(4, 100, 1000)])], unknown: [{ instrument, from: day(from), to: day(to) }] })).r.totals.coarse.items.map((x) => [x.reason, x.lots]);
    const marked = [['eventUnknown', 1]];
    assert.deepEqual([[4, 4], [5, 5], [0, 4], [5, 9], [0, 9]].map(([a, b]) => reason(a!, b!)), [marked, marked, marked, marked, marked]);
    assert.deepEqual([reason(0, 3), reason(6, 9), reason(0, 9, B)], [[], [], []]);
    // 落在休市日的順延到下一個交易日（day(4) 是週五）。
    const weekend = (from: string) => run(input({ bars: flat(), realized: [sale(day(5), 100, [buy(4, 100, 1000)])], unknown: [{ instrument: A, from, to: from }] })).r.totals.coarse.items.length;
    assert.deepEqual([weekend('2026-01-10'), weekend(day(4))], [1, 0]);
  });
  test('庫存比算到的那天新、中間還沒查到：股數和那天存下的庫存對得上才算，對不上的標待確認', () => {
    const of = (quantity: number | null, price = 25, unknown = true) => run(input({
      through: day(3), bars: flat(), openLots: [held(day(1), price, 4000)], unknown: unknown ? [{ instrument: A, from: day(4), to: '9999-12-31' }] : [],
      positionDays: quantity === null ? [] : [{ account: 'sample-1', instrument: A, kind: 'cash', day: day(3), quantity }],
    })).r.totals.coarse.items.map((x) => x.reason);
    assert.deepEqual([of(1000), of(null), of(4000, 100), of(1000, 100, false), of(4000)], [['eventUnknown'], ['eventUnknown'], [], [], ['priceFar']], '一股分四股還沒查到，不能拿新的股數乘舊的價格');
    // 只標對不上、又還沒查到的那一檔；以前賣光的那一段照算。
    const { r } = run(input({
      through: day(3), bars: flat(), openLots: [held(day(3), 25, 4000), held(day(1), 100, 500, { instrument: B })], realized: [sale(day(2), 100, [buy(1, 100, 1000)])], unknown: [{ instrument: A, from: day(4), to: '9999-12-31' }],
      positionDays: [{ account: 'sample-1', instrument: A, kind: 'cash', day: day(3), quantity: 1000 }, { account: 'sample-1', instrument: B, kind: 'cash', day: day(3), quantity: 1 }],
    }));
    assert.deepEqual([r.totals.coarse.items.map((x) => [x.instrument, x.lots]), r.episodes.list.length], [[[A, 1]], 1]);
  });
  test('還沒平倉又算不準的寫不知道多少，不是 0', () => {
    const { r } = run(input({ openLots: [held(day(1), 100, 1000, { fee: 142 })] }));
    assert.deepEqual(r.totals.coarse, { items: [{ account: 'sample-1', instrument: A, direction: 'long', reason: 'noPrice', lots: 1, pnl: null, openCost: 100_142 }], pnl: 0, unknown: 1 });
  });
  test('核對：股數對不上、沒有公司行動卻跳很多、建議標長期持有', () => {
    const positionDays = [2, 3, 4].map((i) => ({ account: 'sample-1', instrument: A, kind: 'cash' as const, day: day(i), quantity: i === 2 ? 1000 : 1500 }));
    const { a } = run(input({ bars: { [A]: closes([100, 100, 100, 100, 120]) }, openLots: [held(day(1), 100, 1000)], positionDays }));
    assert.deepEqual(a.checks.quantity, [{ account: 'sample-1', instrument: A, kind: 'cash', day: day(3), expected: 1500, actual: 1000, days: 2 }]);
    assert.deepEqual(a.checks.jumps.map((j) => [j.day, Math.round(j.change * 100)]), [[day(4), 20]]);
    const days = ['2025-01-02', '2025-01-03', '2026-01-02', '2026-01-05'];
    const year = (openDay: string) => run(input({ days, bars: { [A]: closes([100], days) }, openLots: [held(openDay, 100, 1000, { asOf: days[3]! })] })).a.checks.suggestLong;
    assert.deepEqual([year(days[1]!), year(days[2]!)], [[A], []]);
  });
  test('畫價格的圖：分割前的換成現在的股數與價格', () => {
    const { a } = run(input({ bars: { [A]: closes([100, 100, 100, 100, 25]) }, events: [{ instrument: A, day: day(4), ratio: 4 }], openLots: [held(day(1), 25, 4000)] }));
    const chart = a.priceChart(A)!;
    list(chart.price.slice(0, 4), [25, 25, 25, 25], '價格');
    near(chart.averageCost[0]!, 25);
    assert.deepEqual(chart.trades, [{ day: day(1), side: 'buy', quantity: 4000, price: 25 }]);
    assert.equal(a.priceChart(B), null);
  });
});
