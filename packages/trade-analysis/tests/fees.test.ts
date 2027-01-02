// 手續費折扣與證交稅（AC-T-7b）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { taxClassOf, taxRate } from '../src/index.ts';
import type { FeePlan, TaxClass } from '../src/index.ts';
import { A, closes, day, DAYS, input, near, run, sale } from './support/kit.ts';

const plan = (part: Partial<FeePlan> = {}): FeePlan => ({ account: 'sample-1', from: '2025-01-01', discount: 0.6, minFee: 1, basis: 'auto', ...part });
const taxClass = new Map<string, TaxClass>([[A, 'stock']]);
/** 100 元買、110 元賣 1000 股；費用是券商給的。公定的是買 142、賣 156，六折是 85、94；稅 330。 */
const deal = (fee: number, sellFee: number, feePlans: FeePlan[], openAt = 1) =>
  run(input({ taxClass, feePlans, bars: { [A]: closes([100, 100, 104]) }, realized: [sale(day(openAt + 2), 110, [{ openDay: day(openAt), openPrice: 100, quantity: 1000, fee }], { cost: sellFee + 330 })] }));

test('還沒打折的：買賣兩邊都加回，算在成交當天；券商原本的損益另外留著', () => {
  const { a, r } = deal(142, 156, [plan()]);
  assert.equal(a.checks.plans[0]!.resolved, 'list');
  assert.deepEqual([r.totals.rebates, r.totals.brokerRealized, r.totals.pnl], [57 + 62, 10_000 - 628, 10_000 - 628 + 119]);
  assert.deepEqual([r.curve.pnl[0], r.costs.fee, r.costs.tax], [-85, 85 + 94, 330], '買進那天只扣打折後的');
});
test('已經打過折的不再扣一次；判斷不出來的不套；沒填的和券商一樣', () => {
  for (const [fee, sellFee, plans, resolved] of [[85, 94, [plan()], 'net'], [110, 121, [plan()], 'unknown'], [142, 156, [], undefined], [142, 156, [plan({ basis: 'net' })], 'net'], [142, 156, [plan({ account: 'sample-2' })], 'unknown']] as const) {
    const { a, r } = deal(fee, sellFee, [...plans]);
    assert.equal(a.checks.plans[0]?.resolved, resolved);
    assert.deepEqual([r.totals.rebates, r.totals.pnl], [0, r.totals.brokerRealized]);
    near(r.costs.total, fee + sellFee + 330);
  }
});
test('中途改折扣：照成交那天的；以前的不變', () => {
  const plans = [plan({ basis: 'list' }), plan({ from: day(3), discount: 0.3, basis: 'list' })];
  assert.equal(deal(142, 156, plans).r.totals.rebates, 57 + (156 - 47), '買在改之前、賣在改之後');
  assert.equal(deal(142, 156, plans, 3).r.totals.rebates, 142 - 42 + (156 - 47));
  assert.equal(deal(142, 156, [plan({ from: day(2), basis: 'list' })]).r.totals.rebates, 62, '還沒開始的那天沒有');
});
test('最低手續費：打折後不會低於它；同一天同價分成幾批的只算一次', () => {
  const small = (minFee: number) => run(input({
    taxClass, feePlans: [plan({ basis: 'list', minFee })], bars: { [A]: closes([100]) },
    realized: [sale(day(3), 100, [{ openDay: day(1), openPrice: 100, quantity: 60, fee: 12 }], { cost: 20 + 18 }), sale(day(4), 100, [{ openDay: day(1), openPrice: 100, quantity: 40, fee: 8 }], { cost: 20 + 12 })],
  })).r.totals.rebates;
  near(small(1), 20 - 8 + (20 - 5) + (20 - 3), '100 股 × 100 元的六折是 8 元');
  near(small(20), 0);
  assert.throws(() => deal(142, 156, [plan({ discount: 0 })]), RangeError);
  assert.throws(() => deal(142, 156, [plan({ discount: 1.2 })]), RangeError);
});
test('自動判斷只看夠大的：小額的最低 20 元不算', () => {
  const small = [2, 3, 4].map((i) => sale(day(i + 5), 100, [{ openDay: day(i), openPrice: 100, quantity: 50, fee: 20 }], { cost: 20 + 15 }));
  const { a } = run(input({ taxClass, feePlans: [plan()], bars: { [A]: closes([100]) }, realized: [...small, sale(day(9), 100, [{ openDay: day(1), openPrice: 100, quantity: 1000, fee: 85 }], { cost: 85 + 300 })] }));
  assert.equal(a.checks.plans[0]!.resolved, 'net');
});
test('稅率：每一種商品，和生效日、到期日的前後', () => {
  const rates = (kind: TaxClass, dayTrade: boolean, days: readonly string[]) => days.map((d) => taxRate(kind, d, dayTrade));
  assert.deepEqual(rates('stock', false, ['2010-01-04', '2030-01-02']), [0.003, 0.003]);
  assert.deepEqual(rates('stock', true, ['2017-04-27', '2017-04-28', '2027-12-31', '2028-01-03']), [0.003, 0.0015, 0.0015, 0.003]);
  assert.deepEqual([...rates('etf', false, ['2026-01-05']), ...rates('etf', true, ['2026-01-05'])], [0.001, 0.001]);
  assert.deepEqual(rates('bondEtf', false, ['2016-12-30', '2017-01-03', '2036-12-31', '2037-01-02']), [0.001, 0, 0, 0.001]);
  assert.deepEqual(rates('activeBondEtf', false, ['2026-12-31', '2027-01-04', '2036-12-31', '2037-01-02']), [0.001, 0, 0, 0.001]);
});
test('拆帳用賣出那天的稅率；自己算的手續費差 5 元或 5% 以內才拆', () => {
  const days = ['2027-12-29', '2027-12-30', '2027-12-31', '2028-01-03', '2028-01-04'];
  const tax = (closeDay: string, cost: number) => { const { r } = run(input({ days, taxClass, bars: { [A]: closes([100], days) }, realized: [sale(closeDay, 100, [{ openDay: closeDay, openPrice: 100, quantity: 1000 }], { cost })] })); return [r.costs.tax, r.costs.fee]; };
  assert.deepEqual([tax(days[2]!, 292), tax(days[3]!, 442), tax(days[3]!, 292)], [[150, 142], [300, 142], [0, 0]]);
  const fee = (value: number) => run(input({ taxClass, feePlans: [plan({ basis: 'list', discount: 1 })], bars: { [A]: closes([100]) }, realized: [sale(day(3), 100, [{ openDay: day(1), openPrice: 100, quantity: 1000 }], { cost: 300 + value })] })).a.checks.unsplit;
  assert.deepEqual([134, 136, 149, 151].map(fee), [1, 0, 0, 1]);
});
test('零股的最低手續費比 20 元低的也拆得開；改折扣後還沒有大筆買進的沿用前一份的判斷', () => {
  const odd = run(input({ taxClass, feePlans: [plan({ basis: 'list' })], bars: { [A]: closes([100]) }, realized: [sale(day(3), 100, [{ openDay: day(1), openPrice: 100, quantity: 100, fee: 14 }], { cost: 14 + 30 })] }));
  assert.deepEqual([odd.a.checks.unsplit, odd.r.totals.rebates], [0, 12]);
  const { a, r } = deal(142, 156, [plan(), plan({ from: day(2), discount: 0.3 })]);
  assert.deepEqual([a.checks.plans.map((p) => p.resolved), r.totals.rebates], [['list', 'list'], 57 + (156 - 47)]);
  assert.deepEqual(deal(142, 156, [plan(), plan({ account: 'sample-2', from: day(2) })]).a.checks.plans.map((p) => p.resolved), ['list', 'unknown'], '別的帳戶的不算');
});
test('自動判斷用比例比：兩折時實收 1.6 折不算打過折', () => {
  assert.equal(deal(22, 25, [plan({ discount: 0.2 })]).a.checks.plans[0]!.resolved, 'unknown');
  assert.equal(deal(28, 31, [plan({ discount: 0.2 })]).a.checks.plans[0]!.resolved, 'net');
});
test('賣出的合計拆成稅與手續費：股票、ETF、債券 ETF、現股當沖、融資當沖', () => {
  const split = (kind: TaxClass | null, cost: number, same = false, part = {}) => {
    const { a, r } = run(input({ taxClass: new Map(kind ? [[A, kind]] : []), bars: { [A]: closes([100]) }, realized: [sale(day(same ? 1 : 3), 100, [{ openDay: day(1), openPrice: 100, quantity: 1000, fee: 142 }], { cost, ...part })] }));
    assert.equal(r.totals.pnl, r.totals.brokerRealized);
    near(r.costs.total, 142 + cost, '合計不變');
    return [r.costs.tax, r.costs.fee - 142, r.costs.unsplit, a.checks.unsplit];
  };
  assert.deepEqual(split('stock', 442), [300, 142, 0, 0]);
  assert.deepEqual(split('etf', 242), [100, 142, 0, 0]);
  assert.deepEqual(split('bondEtf', 142), [0, 142, 0, 0]);
  assert.deepEqual(split('stock', 292, true), [150, 142, 0, 0]);
  assert.deepEqual(split('stock', 442, true, { kind: 'margin' }), [300, 142, 0, 0], '融資當沖沒有減半');
  assert.deepEqual(split(null, 442), [0, 0, 442, 1], '不知道是哪一種');
  assert.deepEqual(split('stock', 900), [0, 0, 900, 1], '拆出來的手續費太多');
  assert.deepEqual(split('stock', 200), [0, 0, 200, 1], '比稅還少');
});
test('融資買、融券賣的同日當沖：證交稅不減半，手續費照費率、折讓照加回，多出來的是融券手續費；湊不出來的不猜', () => {
  // 100 元買賣各 1000 股：稅 300；手續費公定 142、六折 85；融券手續費 80～100。
  const got = (extra: number, feePlans: FeePlan[] = [], { buy = 142, kind = 'margin' as 'margin' | 'cash', open = 3, lots = 1, cls = 'stock' as TaxClass } = {}) => {
    const { a, r } = run(input({ taxClass: new Map([[A, cls]]), feePlans, bars: { [A]: closes([100]) }, realized: [sale(day(3), 100, Array.from({ length: lots }, () => ({ openDay: day(open), openPrice: 100, quantity: 1000 / lots, fee: buy / lots })), { kind, cost: 300 + extra })] }));
    near(r.costs.total, buy + 300 + extra - r.totals.rebates, '合計不變');
    near(r.totals.pnl, r.totals.brokerRealized + r.totals.rebates, '總損益只多折讓');
    return [r.costs.tax, r.costs.fee + r.totals.rebates - buy, r.costs.borrowFee, r.costs.unsplit, r.totals.rebates, a.checks.unsplit];
  };
  const list = [plan({ basis: 'list' })];
  assert.deepEqual(got(142 + 80), [300, 142, 80, 0, 0, 0]);
  assert.deepEqual(got(142 + 100, list), [300, 142, 100, 0, 57 + 57, 0], '融券手續費沒有折讓');
  assert.deepEqual(got(142 + 90, list, { lots: 4 }), [300, 142, 90, 0, 57 + 57, 0]);
  assert.deepEqual(got(85 + 80, [plan({ basis: 'net' })], { buy: 85 }), [300, 85, 80, 0, 0, 0], '已經打過折的');
  assert.deepEqual([72, 73, 107, 108].map((n) => got(142 + n)[5]), [1, 0, 0, 1], '差 5 元或 5% 以內');
  assert.deepEqual(got(40 + 80, [], { buy: 40 }), [300, 120, 0, 0, 0, 0], '沒填折扣、合起來不超過公定的，分不出來');
  assert.deepEqual(got(142 + 50, list), [0, 0, 0, 492, 57, 1]);
  assert.equal(got(142 + 80, list, { open: 1 })[5], 1, '不是當天買的');
  assert.equal(got(142 + 80 - 150, list, { kind: 'cash' })[5], 1, '現股');
  const mixed = (other: object) => run(input({ taxClass, bars: { [A]: closes([100]) }, realized: [sale(day(3), 100, [{ openDay: day(3), openPrice: 100, quantity: 500 }, { openDay: day(3), openPrice: 100, quantity: 500, ...other }], { kind: 'margin', cost: 522 })] })).a.checks.unsplit;
  assert.deepEqual([mixed({}), mixed({ openDay: day(1) }), mixed({ openPrice: 0, fee: null }), mixed({ borrowFee: 40 })], [0, 1, 1, 1], '有一批是以前買的、是配股、或已經寫了融券手續費');
  assert.equal(got(142 + 80, [], { cls: 'etf' })[5], 1, '稅率低的，多出來的更多');
});
test('拆不出來的各是哪一種：那天用的折扣、剩的大約是公定手續費的百分之幾、哪幾年、小額與當沖', () => {
  const days = ['2025-12-29', '2025-12-30', '2025-12-31', '2026-01-02', '2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08'];
  const closing = (at: number, left: number, part = {}, quantity = 1000, openAt = 0) => sale(days[at]!, 100, [{ openDay: days[openAt]!, openPrice: 100, quantity, fee: quantity / 1000 * 142 }], { cost: quantity * 0.3 + left, ...part });
  const by = (realized: ReturnType<typeof sale>[], feePlans = [plan({ basis: 'list', from: days[4]! })], cls = taxClass, more = {}) => run(input({ days, taxClass: cls, feePlans, bars: { [A]: closes([100], days) }, realized, ...more })).a.checks.unsplitBy;
  const none = { from: '2026', to: '2026', unknown: 0, small: 0, cashDayTrade: 0, marginDayTrade: 0 };
  assert.deepEqual(by([closing(2, 142), closing(6, 142)]), []);
  // 生效日以前的不要求照折扣；以後的五折、二八折才拆不出來。去掉的尾數不會讓五折變成不到五折。
  assert.deepEqual(by([closing(3, 500), closing(3, 71), closing(5, 71), closing(6, 39), closing(7, 71), closing(2, -20)]), [
    { ...none, basis: 'list', count: 3, percents: [[25, 1], [50, 2]] }, { ...none, basis: 'none', from: '2025', count: 2, percents: [[-5, 1], [300, 1]] },
  ]);
  const whole = (left: number, feePlans: FeePlan[]) => by([closing(6, left)], feePlans).map((g) => [g.basis, g.percents]);
  assert.deepEqual([whole(85, [plan({ basis: 'net', discount: 0.28 })]), whole(142, [plan({ basis: 'net' })]), whole(-0.3, [plan({ basis: 'list' })])], [[['net', [[60, 1]]]], [['net', [[100, 1]]]], [['list', [[0, 1]]]]]);
  // 照費率 14 元的是小額，21 元的不是；一筆裡有一批當天買的就算當沖。
  assert.deepEqual(by([closing(6, 90, {}, 100), closing(6, 90, {}, 150), closing(6, 290, { kind: 'margin' }, 1000, 6), sale(days[6]!, 100, [{ openDay: days[0]!, openPrice: 100, quantity: 500 }, { openDay: days[6]!, openPrice: 100, quantity: 500 }], { cost: 225 + 285 })]), [{ ...none, basis: 'list', count: 4, percents: [[200, 1], [205, 1], [300, 1]], small: 1, cashDayTrade: 1, marginDayTrade: 1 }]);
  assert.deepEqual(by([closing(6, 142), closing(6, 14, {}, 100)], [], new Map()), [{ ...none, basis: 'none', count: 2, percents: [], unknown: 1, small: 1 }], '不知道是哪一種商品');
  assert.deepEqual(by([{ ...closing(6, 142), closeCost: null }], []), [{ ...none, basis: 'none', count: 1, percents: [], unknown: 1 }], '帳務倒推不出來');
  assert.deepEqual(by([closing(6, 142), closing(7, 500)], [], taxClass, { through: days[6] }), [], '算到的那天以後才賣的不算');
});
test('配股進帳戶那天就賣掉的不是當沖，稅不減半', () => {
  const { a, r } = run(input({
    taxClass, bars: { [A]: closes([100]) }, events: [{ instrument: A, day: day(2), stock: 0.1 }],
    realized: [sale(day(4), 100, [{ openDay: day(4), openPrice: 0, quantity: 100, fee: null }], { cost: 20 + 30 })], openLots: [{ account: 'sample-1', instrument: A, kind: 'cash', direction: 'long', openDay: day(1), openPrice: 100, quantity: 1000, asOf: DAYS.at(-1)!, fee: 0 }],
  }));
  assert.deepEqual([a.checks.unsplit, r.costs.tax, r.costs.fee, r.episodes.list.length], [0, 30, 20, 0]);
});

test('代號是哪一種：稅率沒有核對過的、分不出來的不猜', () => {
  const want: Record<string, TaxClass | undefined> = {
    1101: 'stock', '2881A': 'stock', '0050': 'etf', '006208': 'etf', '00631L': 'etf', '00632R': 'etf', '00980A': 'etf', '00679B': 'bondEtf', '00687C': undefined, '00981D': 'activeBondEtf', '00680L': 'etf',
    // 存託憑證、可轉債、權證、ETN、指數。
    9105: undefined, 911616: undefined, 11011: undefined, '030001': undefined, '70001P': undefined, '020011': undefined, TAIEX: undefined, '': undefined,
  };
  for (const [symbol, cls] of Object.entries(want)) assert.equal(taxClassOf(symbol), cls, symbol);
});
