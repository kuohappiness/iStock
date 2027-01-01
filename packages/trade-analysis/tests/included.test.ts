// 抱過除息的融資平倉，券商的損益有沒有含股利（src/included.ts）：用賣出的稅費認；認不出來、證據互相矛盾的不猜。
// 每股 100 元買、98 元賣 1000 股：證交稅 294 元，公定的手續費 139 元、六折 83 元；融資利息一批 100 元。
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { AnalysisInput, Realized, ShareEvent, TaxClass } from '../src/index.ts';
import { A, B, closes, day, held, input, run, sale } from './support/kit.ts';
import { weekdays } from '../src/sample.ts';

const LIST = 433;
const CHEAP = 377;
const taxClass = new Map<string, TaxClass>([[A, 'stock'], [B, 'stock']]);
const buy = (i: number, quantity = 1000, part: object = {}) => ({ openDay: day(i), openPrice: 100, quantity, interest: 100, ...part });
const ex = (cash: number | null, part: Partial<ShareEvent> = {}): ShareEvent => ({ instrument: A, day: day(3), cash, ...part });
/** 含了 included 元股利的一筆融資；券商沒說有沒有含。 */
function margin(included: number, cost = LIST, part: Partial<Realized> = {}, buys = [buy(1)]): Realized {
  const r = sale(day(5), 98, buys, { kind: 'margin', cost, ...part });
  return { ...r, pnl: r.pnl + included, lots: r.lots!.map((l) => ({ ...l, dividendInPnl: null })) };
}
const of = (realized: Realized[], events: ShareEvent[], more: Partial<AnalysisInput> = {}) => {
  const { r, a } = run({ ...input({ bars: { [A]: closes([100, 100, 100, 98]), [B]: closes([100, 100, 100, 98]) }, taxClass, realized, events }), ...more });
  const { without, with: has, followed, unknown, noInterest, netPrice, looksNet, looksGross } = a.checks.included;
  return { r, seen: [without, has, followed, unknown], ask: [noInterest, netPrice], looks: [looksNet, looksGross], why: r.totals.coarse.items.map((x) => x.reason) };
};
const NONE = [0, 0, 0, 0];

describe('抱過除息的融資平倉', () => {
  test('沒含的另外加股利，含了的不再加：兩種寫法總損益一樣，都算勝負與稅費', () => {
    const [without, included] = [of([margin(0)], [ex(2)]), of([margin(2000)], [ex(2)])];
    assert.deepEqual([without.seen, without.why, included.seen, included.why], [[1, 0, 0, 0], [], [0, 1, 0, 0], []]);
    for (const { r } of [without, included]) assert.deepEqual([r.totals.pnl, r.totals.realized, r.totals.dividends, r.costs.tax, r.costs.fee, r.costs.unsplit, r.episodes.list.length], [-533, -2533, 2000, 294, 139, 0, 1]);
    assert.deepEqual([without.r.totals.brokerRealized, included.r.totals.brokerRealized], [-2533, -533], '券商的數字照原樣');
  });
  test('打過折的手續費一樣認得出來；帳務倒推不出稅費的，認得出來就照算', () => {
    assert.deepEqual([of([margin(0, CHEAP)], [ex(2)]).seen, of([margin(2000, CHEAP)], [ex(2)]).seen], [[1, 0, 0, 0], [0, 1, 0, 0]]);
    for (const x of [0, 2000]) assert.equal(of([margin(x, LIST, {}, [buy(1, 1000, { fee: 142, interest: 900 })])], [ex(2)]).r.costs.interest, 900, '利息不會被當成股利');
    const odd = of([{ ...margin(2000), closeCost: null }], [ex(2)]);
    assert.deepEqual([odd.seen, odd.why, odd.r.totals.pnl], [[0, 1, 0, 0], [], -533]);
  });
  test('賣一部分、有一批是除息以後才買的：只算抱過的那幾股', () => {
    const buys = [buy(1, 600), buy(4, 400, { openPrice: 98 })];
    for (const included of [0, 1200]) {
      const { r, seen } = of([margin(included, LIST, {}, buys)], [ex(2)], { openLots: [held(day(1), 100, 500, { kind: 'margin' })] });
      assert.deepEqual([seen, r.totals.dividends, r.totals.realized, r.totals.pnl], [included ? [0, 1, 0, 0] : [1, 0, 0, 0], 2200, -1833, -633]);
    }
  });
  test('除息當天賣掉的也領得到；股利去掉不到 1 元的', () => {
    const { r, seen } = of([margin(2000, LIST, { closeDay: day(3) })], [ex(2.0005)]);
    assert.deepEqual([seen, r.totals.dividends, r.costs.fee], [[0, 1, 0, 0], 2000, 139]);
  });
  test('抱過兩次除息的加起來看', () => {
    const { r, seen } = of([margin(3000)], [ex(2), ex(1, { day: day(4) })]);
    assert.deepEqual([seen, r.totals.dividends, r.totals.pnl], [[0, 1, 0, 0], 3000, 467]);
  });

  // 每股 0.05 元：六折的手續費加上 50 元也還在公定以內，兩種都說得通。
  const small = (account = 'sample-1') => margin(0, CHEAP, { instrument: B, account });
  const events = [ex(2), ex(0.05, { instrument: B })];
  const sure = (n: number, included: number, account = 'sample-1') => Array.from({ length: n }, () => margin(included, LIST, { account }));
  test('兩種都說得通的：同一個帳戶有三筆看得出來、沒有一筆相反，才照一樣的', () => {
    assert.deepEqual([of([small()], events).seen, of([small()], events).why], [[0, 0, 0, 1], ['dividendInPnl']]);
    assert.deepEqual([of([small(), ...sure(2, 0)], events).seen, of([small(), ...sure(3, 0)], events).seen, of([small(), ...sure(3, 2000)], events).seen], [[2, 0, 0, 1], [3, 0, 1, 0], [0, 3, 1, 0]]);
    const [without, included] = [0, 2000].map((x) => of([small(), ...sure(3, x)], events).r.totals);
    assert.deepEqual([without!.dividends, included!.dividends, without!.pnl - included!.pnl], [6050, 6050, 50], '沒含的多加 50 元，含了的不再加');
  });
  test('證據互相矛盾的不猜：看得出來的照各自的，分不出來的寫不知道；別的帳戶的不算數', () => {
    for (const mixed of [[...sure(3, 0), ...sure(1, 2000)], [...sure(3, 2000), ...sure(1, 0)]]) {
      const got = of([small(), ...mixed], events);
      assert.deepEqual([got.seen.slice(2), got.why], [[0, 1], ['dividendInPnl']]);
    }
    assert.deepEqual(of([small(), ...sure(3, 0, 'sample-2')], events).seen, [3, 0, 0, 1]);
  });

  test('兩種都說不通、稅率不知道、買進的費用不知道、價格差很多、中間還沒查到的：不知道', () => {
    assert.deepEqual([of([margin(0, 1200)], [ex(2)]).seen, of([margin(0, 1200)], [ex(2)]).why], [[0, 0, 0, 1], ['dividendInPnl']]);
    assert.deepEqual(of([margin(0)], [ex(2)], { taxClass: new Map() }).seen, [0, 0, 0, 1]);
    for (const bad of [{ fee: null }, { tax: null }]) assert.deepEqual(of([margin(0, LIST, {}, [buy(1, 1000, bad)])], [ex(2)]).seen, [0, 0, 0, 1]);
    assert.deepEqual(of([margin(0, LIST, {}, [buy(1, 1000, { openPrice: 300 })])], [ex(2)]).seen, [0, 0, 0, 1]);
    const high = margin(0, 1327);
    assert.deepEqual(of([{ ...high, price: 300, pnl: high.pnl + 202_000 }], [ex(2)]).seen, [0, 0, 0, 1]);
    assert.deepEqual(of([margin(0, LIST, {}, [buy(1, 1000, { openDay: '2026-01-10' })])], [ex(2)]).seen, [0, 0, 0, 1]);
    assert.deepEqual(of([margin(0)], [ex(2), ex(null, { day: day(4) })]).seen, [0, 0, 0, 1], '有一次的金額拿不到');
    assert.deepEqual(of([margin(0, 1200, { instrument: B }), ...sure(3, 0)], events).seen, [3, 0, 0, 1], '兩種都說不通的，其他筆看得出來也不照');
    assert.deepEqual(of([margin(0)], [ex(2)], { unknown: [{ instrument: A, from: day(2), to: day(2) }] }).seen, [0, 0, 0, 1]);
  });
  test('明細沒寫利息的不認：少掉的利息會被當成稅費；當天買當天賣的本來就沒有', () => {
    // 損益含了 2000 元股利、真的利息 2000 元沒寫：照倒推剛好像沒含。
    for (const closeCost of [null, LIST]) {
      const got = of([{ ...margin(0, LIST, {}, [buy(1, 1000, { interest: 0 })]), closeCost }], [ex(2)]);
      assert.deepEqual([got.seen, got.ask, got.why], [[0, 0, 0, 1], [1, 0], ['dividendInPnl']]);
    }
    assert.deepEqual(of([margin(0, LIST, {}, [buy(1, 600), buy(1, 400, { interest: 0 })])], [ex(2)]).ask, [1, 0], '只有一批沒寫的也不認');
    assert.deepEqual(of([margin(0, LIST, {}, [buy(1, 600), buy(5, 400, { openPrice: 98, interest: 0 })])], [ex(2)]).seen, [1, 0, 0, 0]);
  });
  test('買進價已經扣掉股利的不認：兩邊的證據都數，湊巧一筆的只有那一筆，不比沒扣過的少就整個帳戶', () => {
    const bars = new Map([A, B].map((x) => [x, closes([100, 100, 100, 98]).map((b) => ({ ...b, high: b.close + 1, low: b.close - 1 }))]));
    // 真的買 100 元，明細寫 95 元：倒推剛好像沒含。
    const nets = (n: number, account = 'sample-1') => Array.from({ length: n }, () => margin(0, LIST, { account }, [buy(1, 1000, { openPrice: 95 })]));
    const try_ = (realized: Realized[], events = [ex(5)]) => { const { seen, ask, looks } = of(realized, events, { bars }); return [seen, ask, looks]; };
    assert.deepEqual(try_([...nets(1), ...sure(2, 0)]), [[2, 0, 0, 1], [0, 1], [1, 2]], '湊巧一筆');
    assert.deepEqual(try_([...nets(1), ...sure(3, 5000)]), [[0, 3, 0, 1], [0, 1], [1, 3]], '湊巧一筆，其他的含了');
    assert.deepEqual(try_([...nets(2), ...sure(2, 0)]), [[0, 0, 0, 4], [0, 4], [2, 2]], '兩邊一樣多');
    assert.deepEqual(try_([...nets(3), ...sure(1, 0)]), [[0, 0, 0, 4], [0, 4], [3, 1]], '比較多');
    assert.deepEqual(try_(nets(3)), [[0, 0, 0, 3], [0, 3], [3, 0]], '全部都是');
    assert.deepEqual(try_([...nets(2), ...sure(1, 0, 'sample-2')]), [[1, 0, 0, 2], [0, 2], [2, 1]], '別的帳戶照認');
    // 股利比當天的高低差小，本來的與加回的都在裡面：兩邊都不算，照認；扣過的那一種夠多就一起不認。
    const low = margin(0, LIST, { instrument: B });
    const both = [ex(5), ex(0.5, { instrument: B })];
    assert.deepEqual([try_([low], both), try_([low, ...nets(1)], both)], [[[1, 0, 0, 0], [0, 0], [0, 0]], [[0, 0, 0, 2], [0, 2], [1, 0]]]);
    assert.deepEqual(try_([margin(0, LIST, {}, [buy(1, 500), buy(1, 500, { openPrice: 95 })])]), [[0, 0, 0, 1], [0, 1], [1, 1]], '同一筆兩種都有');
    const gift = [ex(5, { stock: 0.02 }), ex(5, { instrument: B })];
    assert.deepEqual(try_([...nets(1), margin(0), ...sure(3, 0).map((r) => ({ ...r, instrument: B }))], gift), [[3, 0, 0, 2], [0, 0], [0, 3]], '同時除權的，買進價不能拿來比');
    const odd = of([margin(0, LIST, {}, [buy(1, 1000, { openPrice: 90 })]), margin(0)], [ex(5)], { bars });
    assert.deepEqual([odd.seen, odd.ask, odd.looks], [[1, 0, 0, 1], [0, 0], [0, 1]], '加回股利也不對的，只有那一筆不認');
    const later = of([margin(0, LIST, {}, [buy(1, 500), buy(4, 500, { openPrice: 95 })])], [ex(5)], { bars });
    assert.deepEqual([later.seen, later.ask], [[0, 0, 0, 1], [0, 0]], '沒抱過除息的那一批不算數');
  });
  test('填的折扣不對時不會認反；說不通的比看得出來的多時，不照其他筆的', () => {
    const feePlans = (basis: 'net' | 'list') => ({ feePlans: [{ account: 'sample-1', from: day(0), discount: 0.6, minFee: 1, basis }] });
    // 沒含、付六折卻填公定：當成含了的話，83 + 55 元剛好像公定的。反過來，含了、付公定卻填六折：當成沒含，139 - 55 元剛好像六折的。
    assert.deepEqual(of([margin(0, CHEAP)], [ex(0.055)], feePlans('list')).seen, [0, 0, 0, 1]);
    assert.deepEqual(of([margin(55)], [ex(0.055)], feePlans('net')).seen, [0, 0, 0, 1]);
    assert.deepEqual([of([margin(0)], [ex(2)], feePlans('list')).seen, of([margin(2000, CHEAP)], [ex(2)], feePlans('net')).seen], [[1, 0, 0, 0], [0, 1, 0, 0]]);
    assert.deepEqual(of([margin(0, CHEAP)], [ex(2)], feePlans('list')).seen, [1, 0, 0, 0], '折扣填了什麼都不影響');
    const neither = (n: number) => Array.from({ length: n }, () => margin(0, 1200));
    assert.deepEqual([of([small(), ...sure(3, 0), ...neither(3)], events).seen, of([small(), ...sure(3, 0), ...neither(4)], events).seen], [[3, 0, 1, 3], [3, 0, 0, 5]]);
    const silent = Array.from({ length: 4 }, () => margin(0, LIST, {}, [buy(1, 1000, { interest: 0 })]));
    assert.deepEqual(of([small(), ...sure(3, 0), ...silent], events).seen, [3, 0, 1, 4], '沒得認的不算說不通');
  });
  test('證交稅照賣出那天的：主動式債券 ETF 從 2027 年起才免稅', () => {
    const days = weekdays('2026-12-28', 10);
    const r = margin(0, 139, { closeDay: days[5]! }, [buy(0, 1000, { openDay: days[0]! })]);
    const got = of([r], [ex(0.1, { day: days[3]! })], { days, through: days.at(-1)!, bars: new Map([[A, closes([100, 100, 100, 100, 100, 98], days)]]), index: [], taxClass: new Map<string, TaxClass>([[A, 'activeBondEtf']]) });
    assert.deepEqual([got.seen, got.r.costs.tax], [[1, 0, 0, 0], 0]);
  });
  test('配股進帳前除息的，配股那一批仍是待確認', () => {
    const gift = margin(30 - 700, 47, { closeDay: day(9), price: 91 }, [buy(7, 100, { openPrice: 0, interest: 0 })]);
    const got = of([gift], [ex(0, { stock: 0.1 }), ex(0.3, { day: day(5) })], { bars: new Map([[A, closes([100, 100, 100, 91])]]), openLots: [held(day(1), 100, 1000, { kind: 'margin' })] });
    assert.deepEqual([got.seen, got.why], [[0, 0, 0, 0], ['dividendInPnl', 'dividendInPnl']]);
  });
  test('買進以前沒查到的日子不影響；買進那天沒有日 K 的不認', () => {
    assert.deepEqual(of([margin(0, LIST, {}, [buy(2)])], [ex(2)], { unknown: [{ instrument: A, from: day(0), to: day(1) }] }).seen, [1, 0, 0, 0]);
    assert.deepEqual(of([margin(0)], [ex(2)], { bars: new Map([[A, closes([100, null, 100, 98])]]) }).seen, [0, 0, 0, 1]);
  });
  test('除權、換股數、現金增資、金額拿不到的不猜，原因照舊', () => {
    const cases: [Partial<ShareEvent>, string][] = [[{ stock: 0.1 }, 'dividendInPnl'], [{ ratio: 2 }, 'priceBasis'], [{ refund: 1, ratio: 0.9 }, 'priceBasis'], [{ refund: 1 }, 'priceBasis'], [{ rightsIssue: true }, 'rightsIssue'], [{ cash: null }, 'dividendUnknown']];
    for (const [part, reason] of cases) {
      const got = of([margin(0)], [ex(2, part)]);
      assert.deepEqual([got.seen, got.why.includes(reason as never) || got.why], [[0, 0, 0, 1], true], JSON.stringify(part));
    }
  });
  test('沒抱過除息的、不到 1 元的、之後才賣的、現股、融券：一個數字都不變', () => {
    const cash = sale(day(5), 98, [buy(1, 1000, { interest: 0, dividendInPnl: 2000 })], { cost: LIST });
    const nullCash = { ...cash, lots: cash.lots!.map((l) => ({ ...l, interest: 100, dividendInPnl: null })) };
    const short = { ...sale(day(5), 98, [buy(1)], { kind: 'short', direction: 'short', cost: 139 }) };
    const known = sale(day(5), 98, [buy(1)], { kind: 'margin', cost: LIST });
    assert.deepEqual([of([known], [ex(2)]).seen, of([margin(0, CHEAP)], [ex(0.02)]).seen], [NONE, [0, 0, 0, 1]], '券商說了的不問；20 元還是要問');
    const nullShort = { ...short, lots: short.lots!.map((l) => ({ ...l, dividendInPnl: null })) };
    for (const realized of [[cash], [nullCash], [nullShort], [margin(0, LIST, { closeDay: day(3) }, [buy(3)])]]) assert.deepEqual(of(realized, [ex(2)]).seen, NONE);
    assert.deepEqual([of([cash], [ex(2)]).r.totals.pnl, of([nullShort], [ex(2)]).why], [-433, ['shortDividend']]);
    assert.deepEqual(of([margin(0)], [ex(2, { day: day(6) })]).seen, [0, 0, 0, 0], '賣掉以後才除息');
    assert.deepEqual(of([margin(0)], [ex(2)], { through: day(4) }).seen, [0, 0, 0, 0], '算到的那天還抱著');
    const tiny = of([margin(0, 20, { price: 98, quantity: 1 }, [buy(1, 1)])], [ex(0.5)]);
    assert.deepEqual([tiny.seen, tiny.why, tiny.r.totals.dividends], [[0, 0, 0, 0], [], 0]);
    assert.deepEqual(of([margin(0, 20, {}, [buy(1, 1)])], [ex(0.5), ex(null, { day: day(4) })]).seen, [0, 0, 0, 1], '另一次的金額拿不到，不算不到 1 元');
    assert.deepEqual(of([margin(0)], [ex(0, { stock: 0.1 })]).seen, [0, 0, 0, 0], '只有除權的不問股利');
  });
});
