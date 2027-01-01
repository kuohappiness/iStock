// 抱過除息的融資平倉，券商的損益有沒有含股利（src/included.ts）：用賣出的稅費認；認不出來、證據互相矛盾的不猜。
// 每股 100 元買、98 元賣 1000 股：證交稅 294 元，公定的手續費 139 元、六折 83 元；融資利息一批 100 元。
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { AnalysisInput, OpenLot, Realized, ShareEvent, TaxClass } from '../src/index.ts';
import { A, B, closes, day, held, input, run, sale } from './support/kit.ts';
import { weekdays } from '../src/sample.ts';

const LIST = 433;
const CHEAP = 377;
const taxClass = new Map<string, TaxClass>([[A, 'stock'], [B, 'stock']]);
const buy = (i: number, quantity = 1000, part: object = {}) => ({ openDay: day(i), openPrice: 100, quantity, interest: 100, ...part });
const ex = (cash: number | null, part: Partial<ShareEvent> = {}): ShareEvent => ({ instrument: A, day: day(3), cash, ...part });
/** 含了 included 元股利的一筆融資；券商沒說有沒有含。 */
function margin(included: number, cost = LIST, part: Partial<Realized> = {}, buys = [buy(1)]): Realized {
  const r = sale(day(5), part.price ?? 98, buys, { kind: 'margin', cost, ...part });
  return { ...r, pnl: r.pnl + included, lots: r.lots!.map((l) => ({ ...l, dividendInPnl: null })) };
}
const of = (realized: Realized[], events: ShareEvent[], more: Partial<AnalysisInput> = {}) => {
  const { r, a } = run({ ...input({ bars: { [A]: closes([100, 100, 100, 98]), [B]: closes([100, 100, 100, 98]) }, taxClass, realized, events }), ...more });
  const { without, with: has, followed, unknown, noInterest, netPrice, looksNet, looksGross } = a.checks.included;
  return { r, a, seen: [without, has, followed, unknown], ask: [noInterest, netPrice], looks: [looksNet, looksGross], why: r.totals.coarse.items.map((x) => x.reason) };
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
  test('除權而看不出股數有沒有換過、換股數、現金增資、金額拿不到的不猜，原因照舊', () => {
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

// 每股 100 元買 1000 股，除權又除息（配一成、現金 5 元）後 86 元賣：證交稅 258 元，公定的手續費 122 元；那天的最高最低是收盤上下 1 元。
describe('抱過除權又除息的融資平倉', () => {
  const DUE = 380;
  const BOTH = ex(5, { stock: 0.1 });
  const around = (list: number[]) => closes(list).map((b) => ({ ...b, high: b.close + 1, low: b.close - 1 }));
  const bars = new Map([[A, around([100, 100, 100, 86])], [B, around([100, 100, 100, 95])]]);
  /** 進了帳戶的配股：0 元的一批，還抱著。 */
  const gift = (quantity: number, part: Partial<OpenLot> = {}) => held(day(8), 0, quantity, part);
  const ours = (included: number, buys = [buy(1)], part: Partial<Realized> = {}) => margin(included, DUE, { price: 86, ...part }, buys);
  const moved = (buys = [buy(1, 1100, { openPrice: 100 / 1.1 })], part: Partial<Realized> = {}) => ours(0, buys, part);
  const see = (realized: Realized[], events = [BOTH], more: Partial<AnalysisInput> = {}) => {
    const got = of(realized, events, { bars, ...more });
    const { moved: blocked, looksMoved, looksKept } = got.a.checks.included;
    return { ...got, shares: [blocked, looksMoved, looksKept] };
  };

  test('配股在另外一批、股數也對得上：沒含的另外加股利，含了的不再加，總損益一樣', () => {
    for (const kind of ['cash', 'margin'] as const) for (const included of [0, 5000]) {
      const got = see([ours(included)], [BOTH], { openLots: [gift(100, { kind })] });
      assert.deepEqual([got.seen, got.shares, got.looks, got.why], [included ? [0, 1, 0, 0] : [1, 0, 0, 0], [0, 0, 1], [0, 1], []]);
      // 賣掉的賠 14000、利息 100、稅費 380；配股 100 股現在值 8600；股利 5000。
      assert.deepEqual([got.r.totals.realized, got.r.totals.unrealized, got.r.totals.dividends, got.r.totals.pnl], [-14_480, 8600, 5000, -880], kind);
    }
  });
  test('認得出來、配股卻對不上的，還是只有總數', () => {
    const got = see([ours(0)], [BOTH], { openLots: [gift(500)] });
    assert.deepEqual([got.seen, got.why.every((x) => x === 'stockDividend'), got.why.length > 0], [[1, 0, 0, 0], true, true]);
  });
  test('配股和原本的同一筆賣掉：配股沒寫利息、買進的費用也照認', () => {
    for (const free of [{}, { fee: null, tax: null }]) for (const included of [0, 5000]) {
      const r = margin(included, 283 + 134, { price: 86, closeDay: day(9) }, [buy(1), buy(8, 100, { openPrice: 0, interest: 0, ...free })]);
      const got = see([r]);
      assert.deepEqual([got.seen, got.why, got.r.totals.pnl], [included ? [0, 1, 0, 0] : [1, 0, 0, 0], [], -14_000 + 8600 + 5000 - 100 - 417]);
    }
    assert.deepEqual(see([margin(0, 417, { price: 86, closeDay: day(9) }, [buy(1, 1000, { interest: 0 }), buy(8, 100, { openPrice: 0, interest: 0 })])]).seen, [0, 0, 0, 1], '原本的那一批沒寫利息還是不認');
  });
  test('配股的那一批沒有買進價、也不是整張：不拿來當證據', () => {
    const r = margin(0, 417, { price: 86, closeDay: day(9) }, [buy(8, 100, { openPrice: 0, interest: 0 })]);
    const got = see([r], [BOTH, ex(2, { stock: 0.1, day: day(9) })]);
    assert.deepEqual([got.shares, got.looks], [[0, 0, 0], [0, 0]]);
  });
  test('配股除權以後、進帳以前又除息：不知道算不算它的，不認', () => {
    const r = margin(0, 417, { price: 86, closeDay: day(9) }, [buy(1), buy(8, 100, { openPrice: 0, interest: 0 })]);
    const at = (i: number) => see([r], [BOTH, ex(0.3, { day: day(i) })]).seen;
    assert.deepEqual([at(8), at(5), at(9)], [[0, 0, 0, 1], [0, 0, 0, 1], [1, 0, 0, 0]]);
    assert.deepEqual(see([r], [BOTH, ex(0, { stock: 0.5, day: day(5) })]).seen, [1, 0, 0, 0], '不是除息的不影響');
  });
  test('原本那一批換過的不認：買進價照配股率換回去才在裡面，或不是整張', () => {
    assert.deepEqual([see([moved()]).seen, see([moved()]).shares], [[0, 0, 0, 1], [1, 1, 0]]);
    assert.deepEqual(see([moved([buy(1, 1000, { openPrice: 100 / 1.1 })])]).shares, [1, 1, 0], '剛好是整張，看買進價');
    assert.deepEqual(see([moved([buy(1, 1000, { openPrice: 95 / 1.1 })])]).shares, [1, 1, 0], '又扣過股利的');
    assert.deepEqual([see([ours(0, [buy(1, 1100)])]).seen, see([ours(0, [buy(1, 1100)])]).shares], [[0, 0, 0, 1], [1, 0, 0]], '不是整張、買進價卻沒換過：互相矛盾，兩邊都不算');
    assert.deepEqual(see([ours(0, [buy(1, 1100)])]).looks, [0, 0]);
    const two = see([ours(0, [buy(1), buy(1, 1000, { openPrice: 100 / 1.1 })])]);
    assert.deepEqual([two.seen, two.shares], [[0, 0, 0, 1], [1, 1, 1]], '一筆兩種都有');
    assert.deepEqual(see([ours(0, [buy(1, 1000, { openPrice: 80 })])]).shares, [1, 0, 0], '換回去也不對的，兩邊都不算');
  });
  test('兩邊的證據都數：換過的不比沒換過的少，抱過除權的都不認；只抱過除息的不受影響', () => {
    const count = (kept: number, gone: number, account = 'sample-1') => [...Array.from({ length: kept }, () => ours(0)), ...Array.from({ length: gone }, () => moved(undefined, { account }))];
    const other = margin(0, LIST - 13, { instrument: B, price: 95 });
    const events = [BOTH, ex(5, { instrument: B })];
    const at = (kept: number, gone: number, account?: string) => see([...count(kept, gone, account), other], events).seen;
    assert.deepEqual([at(2, 1), at(1, 1), at(1, 2), at(1, 1, 'sample-2')], [[3, 0, 0, 1], [1, 0, 0, 2], [1, 0, 0, 3], [2, 0, 0, 1]]);
  });
  // 配 0.5% 的：原本的和換回去的都在那天的最高最低裡，買進價看不出來。
  const faint = (included = 0) => margin(included, LIST - 13, { instrument: B, price: 95 });
  const mixed = [BOTH, ex(5, { instrument: B, stock: 0.005 })];
  const kept = (n: number, included = 0) => Array.from({ length: n }, () => ours(included));
  const five = { openLots: [gift(5, { instrument: B })] };
  test('買進價看不出股數有沒有換過的：看得到那一次的配股是另外一批才認，不照其他筆的', () => {
    assert.deepEqual([see([faint()], mixed).seen, see([faint()], mixed).shares], [[0, 0, 0, 1], [1, 0, 0]], '沒有證據不認');
    assert.deepEqual([see([faint(), ...kept(3)], mixed).seen, see([faint(), ...kept(3)], mixed).shares], [[3, 0, 0, 1], [1, 0, 3]], '別筆沒換過，可能只是配股進帳以前就賣掉了');
    for (const included of [0, 5000]) assert.deepEqual([see([faint(included)], mixed, five).seen, see([faint(included)], mixed, five).shares, see([faint(included)], mixed, five).why], [included ? [0, 1, 0, 0] : [1, 0, 0, 0], [0, 0, 1], []]);
    const soldGift = margin(0, 0, { instrument: B, price: 95, closeDay: day(9) }, [buy(8, 5, { openPrice: 0, interest: 0 })]);
    assert.deepEqual(see([faint(), soldGift], mixed).seen, [1, 0, 0, 0], '配股賣掉了也看得到');
    for (const other of [{ account: 'sample-2' }, { instrument: A }, { openPrice: 99 }]) assert.deepEqual(see([faint()], mixed, { openLots: [gift(5, { instrument: B, ...other })] }).seen, [0, 0, 0, 1], JSON.stringify(other));
    const twice = [...mixed, ex(0, { instrument: B, stock: 0.004, day: day(4) })];
    assert.deepEqual([see([faint()], twice, { openLots: [gift(5, { instrument: B })] }).seen, see([faint()], twice, { openLots: [gift(5, { instrument: B, openDay: day(3) }), gift(4, { instrument: B })] }).seen], [[0, 0, 0, 1], [1, 0, 0, 0]], '每一次的都要看得到');
    assert.deepEqual(see([faint()], [...mixed, ex(0.1, { instrument: B, day: day(4) })], five).seen, [1, 0, 0, 0], '只有除息的那次沒有配股，不用看');
    assert.deepEqual(see([faint(), moved()], mixed, five).shares, [2, 1, 1], '換過的不比較少，看得到配股的也不認');
    assert.deepEqual(see([faint(), ours(0), moved()], mixed, five).shares, [1, 1, 2]);
  });
  test('配股進帳以後才攤低成本的：前面幾筆沒換過，也不替後面看不出來的作證', () => {
    // 配 2%、現金 3 元，成本攤成 100 ÷ 1.02；真的配股是另外一批，也寫攤過的成本。
    const late = margin(0, 285 + 135, { instrument: B, price: 95 }, [buy(1, 1000, { openPrice: 100 / 1.02 })]);
    const events = [BOTH, ex(3, { instrument: B, stock: 0.02 })];
    const got = see([late, ...kept(3)], events, { bars: new Map([...bars, [B, closes([100, 100, 100, 95]).map((b) => ({ ...b, high: b.close + 2, low: b.close - 2 }))]]), openLots: [gift(20, { instrument: B, openPrice: 100 / 1.02 })] });
    assert.deepEqual([got.seen, got.shares], [[3, 0, 0, 1], [1, 0, 3]]);
  });
  test('抱過兩次除權、只換過第一次的：每一次都比，不會當成沒有換過', () => {
    const wide = new Map([[A, closes([100, 100, 100, 72]).map((b) => ({ ...b, high: b.close + 4, low: b.close - 2 }))]]);
    const twice = [ex(6, { stock: 0.02 }), ex(0, { stock: 0.3, day: day(4) })];
    const at = (openPrice: number) => see([margin(0, 216 + 102, { price: 72 }, [buy(1, 1000, { openPrice })])], twice, { bars: wide }).shares;
    assert.deepEqual([at(103 / 1.02), at(104.5)], [[1, 0, 0], [0, 0, 1]]);
    assert.deepEqual([at(97 / 1.02), at((99 - 6) / 1.02), at(99 / 1.326), at((99 - 6) / 1.326)], [[1, 1, 0], [1, 1, 0], [1, 1, 0], [1, 1, 0]], '換到哪一次的都看得出來');
  });
  const C = 'TWSE:000003';
  const withC = (price: number) => ({ bars: new Map([...bars, [C, around([100, 100, 100, price])]]), taxClass: new Map<string, TaxClass>([...taxClass, [C, 'stock']]) });
  test('自己看不出股數的，不拿來當別筆的證據；看得準、卻說不通的才算', () => {
    // 每股 0.05 元的兩種都說得通，要看其他筆；它也抱過除權，所以看得到抱過除權的證據。
    const tiny = margin(0, CHEAP, { instrument: C });
    const events = [...mixed, ex(0.05, { instrument: C, stock: 0.05 })];
    const at = (list: Realized[], more = {}) => see([tiny, ...list], events, { ...withC(98), ...more }).seen;
    assert.deepEqual([at([...kept(2), faint()]), at([...kept(2), faint()], five), at(kept(3)), at([...kept(3), faint(5000)], five)], [[2, 0, 0, 2], [3, 0, 1, 0], [3, 0, 1, 0], [3, 1, 0, 1]]);
    const four = (one: Realized) => [1, 2, 3, 4].map(() => one);
    assert.deepEqual([at([...kept(3), ...four(margin(0, 2000, { instrument: B, price: 95 }))]), at([...kept(3), ...four(margin(0, 2000, { price: 86 }))])], [[3, 0, 1, 4], [3, 0, 0, 5]]);
  });
  test('抱過除權的不替只抱過除息的作證：不會多認，也不會少認', () => {
    const tiny = (included: number, price = 100) => margin(included, CHEAP, { instrument: C }, [buy(1, 1000, { openPrice: price })]);
    const events = [BOTH, ex(0.05, { instrument: C }), ex(2, { instrument: B })];
    assert.deepEqual(see([tiny(0), ...kept(3)], events, withC(98)).seen, [3, 0, 0, 1], '只有抱過除權的看得出來');
    // 買進價都扣過股利，可是那天的高低差比較大，看不出來：抱過除權的都不認，也不能替別筆作證。
    const wide = new Map([...withC(98).bars].map(([x, list]) => [x, list.map((b) => ({ ...b, high: b.close + 8, low: b.close - 8 }))]));
    const nets = Array.from({ length: 3 }, () => ours(0, [buy(1, 1000, { openPrice: 99.5 })]));
    const got = see([tiny(0, 99.95), ...nets], [ex(0.5, { stock: 0.1 }), ex(0.05, { instrument: C })], { ...withC(98), bars: wide });
    assert.deepEqual([got.seen, got.looks], [[0, 0, 0, 4], [0, 0]]);
    const own = [1, 2, 3].map(() => margin(2000, LIST - 13, { instrument: B, price: 95 }));
    const odd = [1, 2, 3, 4].map(() => margin(0, 2000, { price: 86 }));
    assert.deepEqual([see([tiny(50), ...own], events, withC(98)).seen, see([tiny(50), ...own, ...odd], events, withC(98)).seen, see([tiny(50), ...own, ...kept(1)], events, withC(98)).seen], [[0, 3, 1, 0], [0, 3, 1, 4], [1, 3, 1, 0]], '抱過除權的說不通、或相反，都不影響');
  });
  test('抱過除權的買進價像扣過股利，只抱過除息的也不認', () => {
    const net = ours(0, [buy(1, 1000, { openPrice: 95 })]);
    const cash = margin(0, LIST - 13, { instrument: B, price: 95 }, [buy(1, 1000)]);
    const events = [ex(5, { stock: 0.3 }), ex(0.5, { instrument: B })];
    assert.deepEqual([see([cash], events).seen, see([cash, net], events).seen, see([cash, net], events).ask], [[1, 0, 0, 0], [0, 0, 0, 2], [0, 2]]);
    const own = margin(0, LIST - 13, { instrument: B, price: 95 }, [buy(1, 1000, { openPrice: 95 })]);
    const both = see([own, cash, cash, ...kept(3)], [BOTH, ex(5, { instrument: B })]);
    assert.deepEqual([both.seen, both.ask, both.looks], [[5, 0, 0, 1], [0, 1], [1, 5]], '沒扣過的比較多，只有那一筆不認');
    const less = see([own, own, cash, ...kept(3)], [BOTH, ex(5, { instrument: B })]);
    assert.deepEqual([less.seen, less.ask], [[3, 0, 0, 3], [0, 3]], '抱過除權的沒扣過再多，也不替只抱過除息的作證');
    assert.deepEqual(see([own, margin(0, 2000, { instrument: B, price: 95 })], [ex(5, { instrument: B })]).ask, [0, 2], '說不通的那一筆也算在買進價的');
  });
  test('配股湊整張一起賣的：原本那一批不是整張也認', () => {
    const r = margin(0, 380, { price: 86, closeDay: day(9) }, [buy(1, 900), buy(8, 100, { openPrice: 0, interest: 0 })]);
    const got = see([r], [BOTH], { openLots: [held(day(1), 100, 100, { kind: 'margin' })] });
    assert.deepEqual([got.seen, got.shares], [[1, 0, 0, 0], [0, 0, 1]]);
  });
  test('只有除權的也當證據；抱過兩次除權的乘起來；先配股才除息的照原本的股數', () => {
    const only = ex(0, { stock: 0.1 });
    const cash = ex(5, { instrument: B, stock: 0.005 });
    const plain = margin(0, LIST - 13, { instrument: C, price: 95 });
    const got = see([faint(), ...kept(3), plain], [only, cash, ex(5, { instrument: C })], { ...withC(95), openLots: [gift(5, { instrument: B, openDay: day(3) })] });
    assert.deepEqual([got.seen, got.shares], [[2, 0, 0, 0], [0, 0, 4]], '沒有現金的不問股利，只拿來看股數');
    const little = [ex(0.5, { stock: 0.1 })];
    assert.deepEqual([see([ours(0)], little).seen, see([ours(0)], little).ask], [[0, 0, 0, 1], [0, 1]], '買進價有沒有扣過股利一筆證據都沒有，不認');
    assert.deepEqual([see([margin(0, 2000, { price: 86 })], little).seen, see([margin(0, 2000, { price: 86 })], little).ask], [[0, 0, 0, 1], [0, 0]], '本來就說不通的，不寫成買進價的問題');
    const twice = [ex(0, { stock: 0.5 }), ex(5, { stock: 0.5, day: day(4) })];
    assert.deepEqual(see([moved([buy(1, 1000, { openPrice: 100 / 2.25 })])], twice).shares, [1, 1, 0]);
    const later = see([ours(0)], [only, ex(5, { day: day(4) })], { openLots: [gift(100)] });
    assert.deepEqual([later.seen, later.r.costs.fee], [[1, 0, 0, 0], 122]);
  });
  test('買進價扣過股利的照樣看得出來：整個帳戶不認；同一次又有現金增資、換股數、數字還沒補齊的不認', () => {
    const net = ours(0, [buy(1, 1000, { openPrice: 95 })]);
    const got = see([net], [ex(5, { stock: 0.3 })]);
    assert.deepEqual([got.seen, got.ask, got.looks, got.shares], [[0, 0, 0, 1], [0, 1], [1, 0], [0, 0, 0]]);
    for (const part of [{ rightsIssue: true }, { ratio: 0.9 }, { refund: 1 }, { stock: null }]) {
      const x = see([ours(0)], [ex(5, { stock: 0.1, ...part })]);
      assert.deepEqual([x.seen, x.shares, x.looks], [[0, 0, 0, 1], [0, 0, 0], [0, 0]], JSON.stringify(part));
    }
  });
});
