// 每一個數字用手算得出來的小例子（AC-T-5）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { underwater } from '../src/index.ts';
import { A, B, closes, day, DAYS, held, input, list, near, run, sale, why } from './support/kit.ts';

test('報酬率、波動率、夏普值、索提諾值、Beta、回撤', () => {
  // 每天 0%、+10%、−10%、0%、+20%；大盤 0%、+5%、−2%、0%、+5%。
  const days = DAYS.slice(0, 6);
  const { r } = run(input({
    days, openLots: [held(day(1), 100, 1000)], bars: { [A]: closes([100, 100, 110, 99, 99, 118.8]) }, options: { minDays: 5, rollingDays: 5 },
    index: [100, 100, 105, 102.9, 102.9, 108.045].map((value, i) => ({ day: day(i), value })),
  }));
  assert.deepEqual(r.curve.days, days.slice(1), '從第一天有部位的那天起');
  list(r.curve.own, [0, 0.1, -0.01, -0.01, 0.188], '累計');
  list(r.curve.value, [100_000, 110_000, 99_000, 99_000, 118_800], '市值');
  list(r.curve.pnl, [0, 10_000, -11_000, 0, 19_800], '每天的損益');
  near(r.returns.total.value, 0.188);
  near(r.returns.market.value, 0.08045);
  near(r.returns.excess.value, 0.10755);
  near(r.returns.year.value, 1.188 ** 49 - 1, '年化');
  near(r.returns.volatility.value, Math.sqrt(0.013 * 245), '標準差除以天數減 1');
  near(r.returns.sharpe.value, (0.04 * 245 - 0.015) / Math.sqrt(0.013 * 245));
  near(r.returns.sortino.value, (0.04 * 245 - 0.015) / Math.sqrt((0.01 / 5) * 245), '下跌的平方和除以全部的天數');
  near(r.returns.beta.value, 0.0138 / 0.00412);
  assert.deepEqual(r.returns.rolling.slice(0, 4), [null, null, null, null]);
  near(r.returns.rolling[4]!, Math.sqrt(0.013 * 245), '滾動波動率');
  near(r.drawdown.max.value, 0.1);
  assert.equal(r.drawdown.longest, 3);
  assert.deepEqual(r.drawdown.top.map((t) => [t.from, t.trough, t.recovered, t.days]), [[day(2), day(3), day(5), 3]]);
});

test('大盤的指數比算到的那天晚：線畫到有的那天，過完的月照比，整段要比的寫沒有；中間缺的沿用前一天', () => {
  const days = ['2026-01-29', '2026-01-30', '2026-02-02', '2026-02-03'];
  const got = (index: (number | null)[]) => run(input({
    days, openLots: [held(days[1]!, 100, 1000, { asOf: days[3]! })], bars: { [A]: closes([100, 100, 110, 121], days) }, options: { minDays: 1 },
    index: index.flatMap((value, i) => (value === null ? [] : [{ day: days[i]!, value }])),
  })).r;
  const late = got([100, 102, 105, null]);
  list(late.curve.market.slice(0, 2) as number[], [0.02, 0.05], '有的那幾天');
  assert.equal(late.curve.market[2], null);
  near(late.months[0]!.market.value, 0.02);
  assert.deepEqual([why(late.months[1]!.market), why(late.returns.market), why(late.returns.excess), why(late.returns.beta), why(late.returns.marketXirr)], Array(5).fill('noIndex'));
  near(late.returns.total.value, 0.21);
  list(got([100, 102, null, 110]).curve.market as number[], [0.02, 0.02, 0.1], '中間缺一天');
});

test('XIRR 與同期投入大盤：賣掉同樣比例，不是同樣金額', () => {
  const days = ['2025-01-02', '2025-01-03', '2026-01-03', '2027-01-03'];
  const index = [100, 100, 100, 110].map((value, i) => ({ day: days[i]!, value }));
  const one = run(input({ days, openLots: [held(days[1]!, 100, 1000, { asOf: days[3]! })], bars: { [A]: closes([100, 100, 110, 121], days) }, index, options: { minDays: 1 } })).r;
  near(one.returns.xirr.value, 0.1, '兩年變 1.21 倍');
  near(one.returns.marketXirr.value, Math.sqrt(1.1) - 1);
  // 漲一倍時賣一半（10 萬元），剩下的沒再漲。
  const half = run(input({
    days, realized: [sale(days[2]!, 200, [{ openDay: days[1]!, openPrice: 100, quantity: 500 }])], openLots: [held(days[1]!, 100, 500, { asOf: days[3]! })],
    bars: { [A]: closes([100, 100, 200, 200], days) }, index, options: { minDays: 1 },
  })).r;
  near(half.returns.xirr.value, (1 + Math.sqrt(5)) / 2 - 1, '−10 萬、+10 萬、+10 萬');
  near(half.returns.marketXirr.value, (50 + Math.sqrt(24_500)) / 200 - 1, '−10 萬、+5 萬、+5.5 萬');
  // 期初已經有的市值當成第一筆投入。
  near(run(input({ days, openLots: [held(days[1]!, 100, 1000, { asOf: days[3]! })], bars: { [A]: closes([100, 100, 110, 121], days) }, index, options: { minDays: 1 } }), { from: days[3]! }).r.returns.xirr.value, 0.1);
});

test('換成一年的數字：抱不到 60 天不寫 XIRR；一直沒買進過的不是 0，是沒有答案', () => {
  const of = (i: number) => run(input({ realized: [sale(day(i), 103, [{ openDay: day(1), openPrice: 100, quantity: 1000 }])], bars: { [A]: closes([100]) }, options: { minDays: 5 } })).r.returns;
  assert.deepEqual([why(of(5).xirr), why(of(5).marketXirr), why(of(4).xirr), why(of(4).year)], [null, null, 'few', null], '第 1～5 天是 5 天');
  const daily = run(input({ realized: Array.from({ length: 20 }, (_, i) => sale(day(i + 1), i < 8 ? 100.5 : 99.4, [{ openDay: day(i + 1), openPrice: 100, quantity: 1000 }])), bars: { [A]: closes([100]) }, options: { minDays: 5 } })).r.returns;
  assert.deepEqual([why(daily.xirr), why(daily.marketXirr), why(daily.total)], ['few', 'few', null], '只有當沖的沒有抱過夜');
  // 第 1～3 天只有融券，第 10 天才買；大盤第 5 天漲了一倍。
  const part = {
    realized: [sale(day(3), 90, [{ openDay: day(1), openPrice: 100, quantity: 1000 }], { kind: 'short', direction: 'short' })], bars: { [A]: closes([100, 100, 100, 90]), [B]: closes([...Array<number>(11).fill(100), 110]) },
    index: DAYS.map((d, i) => ({ day: d, value: i < 5 ? 100 : 200 })),
  };
  const short = run(input(part)).r;
  assert.deepEqual([short.returns.total, short.returns.excess, short.returns.market, short.drawdown.max, short.months[0]!.rate, short.returns.beta].map(why), Array(6).fill('none'));
  assert.deepEqual([short.totals.pnl, short.curve.days[0], short.curve.own[0], short.months[0]!.pnl], [10_000, day(1), null, 10_000]);
  const later = run(input({ ...part, openLots: [held(day(10), 100, 1000, { instrument: B })] })).r;
  near(later.returns.excess.value, 0.1, '大盤從第一次買進那天比');
  assert.deepEqual([later.curve.own.slice(8, 11), later.curve.own.length, later.returns.rolling.length], [[null, 0, later.curve.own[10]], 39, 39]);
});

test('費用算進買進那天的報酬率；同一天加買的算進分母', () => {
  const { r } = run(input({ openLots: [held(day(1), 100, 1000, { fee: 142 }), held(day(2), 105, 1000, { fee: 149 })], bars: { [A]: closes([100, 100, 110]) } }));
  near(r.curve.own[0]!, -142 / 100_000);
  near(r.curve.own[1]!, (1 - 142 / 100_000) * (1 + (10_000 + 5000 - 149) / 205_000) - 1);
  near(r.costs.fee, 291);
});

const played = (pnls: readonly number[]) => pnls.map((pnl, i) => sale(day(i), 100 + pnl / 100, [{ openDay: day(i), openPrice: 100, quantity: 100 }]));
test('勝率、盈虧比、獲利因子、期望值；不到 10 段不下結論', () => {
  const pnls = [300, 200, 400, 300, 100, 500, -100, -100, -200, -400];
  const { stats } = run(input({ realized: played(pnls) })).r.episodes;
  assert.deepEqual([stats.count, stats.wins, stats.losses], [10, 6, 4]);
  near(stats.winRate.value, 0.6);
  near(stats.averageWin.value, 300);
  near(stats.averageLoss.value, 200);
  near(stats.payoff.value, 1.5);
  near(stats.profitFactor.value, 1800 / 800);
  near(stats.expectancy.value, 100);
  near(stats.expectancyRate.value, 0.01);
  near(stats.largestLoss.value, 400);
  const few = run(input({ realized: played(pnls.slice(0, 9)) })).r.episodes.stats;
  assert.deepEqual([few.winRate, few.payoff, few.expectancy].map(why), ['few', 'few', 'few']);
  const flat = run(input({ realized: played([...pnls.slice(0, 9), 0]) })).r.episodes.stats;
  near(flat.winRate.value, 0.6, '剛好打平的不算賺');
  assert.equal(flat.losses, 3, '也不算賠');
});

test('MFE、MAE、獲利回吐、一段的報酬率', () => {
  const { a, r } = run(input({ realized: [sale(day(4), 110, [{ openDay: day(1), openPrice: 100, quantity: 1000, fee: 100 }], { cost: 400 })], bars: { [A]: closes([100, 100, 120, 90, 110]) } }));
  const [e] = r.episodes.list;
  assert.deepEqual([e!.pnl, e!.invested, e!.mfe, e!.mae, e!.giveback, e!.costs, e!.tradingDays], [9500, 100_100, 19_900, -10_100, 10_400, 500, 3]);
  near(e!.rate, 9500 / 100_100);
  near(run(input({ realized: [...Array.from({ length: 9 }, (_, i) => sale(day(3), 90, [{ openDay: day(1), openPrice: 100, quantity: 100 }], { account: `sample-${i + 2}` })), sale(day(4), 110, [{ openDay: day(1), openPrice: 100, quantity: 1000 }]), sale(day(3), 90, [{ openDay: day(2), openPrice: 150, quantity: 100 }], { account: 'sample-12' })], bars: { [A]: closes([100, 100, 120, 90, 110]) } })).r.episodes.giveback.value, 0.28, '九段 30%、一段 10%；從頭賠到尾的不算');
  list(a.path(e!.id)!, [-100, 19_900, -10_100, 9500].map((v) => v / 100_100), '從進場對齊');
});

test('停損試算：收盤賠超過 10% 那天用收盤價賣', () => {
  const of = input({
    realized: [sale(day(4), 130, [{ openDay: day(1), openPrice: 100, quantity: 1000 }], { cost: 1300 }), sale(day(4), 105, [{ openDay: day(1), openPrice: 100, quantity: 1000 }], { instrument: B })],
    bars: { [A]: closes([100, 100, 95, 89, 130]), [B]: closes([100, 100, 92, 95, 105]) },
  });
  const cut = run(of).a.stopLoss(0.1);
  assert.deepEqual([cut.count, cut.stopped, cut.better, cut.worse, cut.recovered], [2, 1, 0, 1, 1], '停在 −11%，後來賺了 30%');
  near(cut.before.pnl, 28_700 + 5000);
  near(cut.after.pnl, -11_000 - 890 + 5000, '賣出的費用照這一段的 1%');
  assert.equal(run(of).a.stopLoss(0.05).stopped, 2);
  assert.throws(() => run(of).a.stopLoss(0), RangeError);
  // 一路跌的早點賣少賠；沒有賣掉的不算哪一邊。最大單段虧損看報酬率，不是看金額。
  const down = input({
    realized: [sale(day(4), 70, [{ openDay: day(1), openPrice: 100, quantity: 100 }]), sale(day(4), 95, [{ openDay: day(1), openPrice: 100, quantity: 1000 }], { instrument: B })],
    bars: { [A]: closes([100, 100, 88, 80, 70]), [B]: closes([100, 100, 99, 98, 95]) },
  });
  const less = run(down).a.stopLoss(0.1);
  assert.deepEqual([less.stopped, less.better, less.worse, less.recovered], [1, 1, 0, 0]);
  near(less.before.stats.largestLossRate.value, 0.3);
  near(less.after.stats.largestLossRate.value, 0.12);
  near(less.before.stats.largestLoss.value, 5000, '金額最大的是另一段');
  // 隔天用同樣的價格賣：提早一天賣沒差，兩邊都不算
  const same = run(input({ realized: [sale(day(4), 80, [{ openDay: day(1), openPrice: 100, quantity: 1000 }])], bars: { [A]: closes([100, 100, 95, 80, 80]) } })).a.stopLoss(0.1);
  assert.deepEqual([same.stopped, same.better, same.worse], [1, 0, 0]);
});

test('賣出後走勢：含息、和大盤比；還沒滿的不算', () => {
  // 賣出後：除息 2 元跌到 98（不賺不賠），再漲 5%；大盤漲 1%。
  const part = {
    realized: [sale(day(2), 100, [{ openDay: day(1), openPrice: 100, quantity: 1000 }])], events: [{ instrument: A, day: day(4), cash: 2 }],
    bars: { [A]: closes([100, 100, 100, 100, 98, 98, 98, 102.9]) }, index: DAYS.map((d, i) => ({ day: d, value: i < 6 ? 100 : 101 })),
  };
  const { a, r } = run(input(part));
  const after = r.episodes.afterSales;
  assert.deepEqual(after.map((x) => [x.days, x.count]), [[5, 1], [10, 1], [20, 1], [60, 0]]);
  near(after[0]!.average.value, 0.05);
  near(after[0]!.excess.value, 0.04);
  assert.deepEqual(after.map((x) => x.higher.value), [1, 1, 1, null], '漲 5% 的是比較高');
  const path = a.afterPath(r.episodes.list[0]!.id)!;
  list(path.own.slice(0, 6), [0, 0, 0, 0, 0, 0.05], '賣光那天是第 0 天，除息不算跌');
  list(path.market.slice(0, 5), [0, 0, 0, 0, 0.01], '大盤');
  assert.deepEqual([path.own.length, path.market.length], [38, 38], '只到最後一天');
  assert.equal(run(input({ openLots: [held(day(1), 100, 1000)], bars: { [A]: closes([100]) } })).a.afterPath(0), null, '還沒賣光的沒有');
  assert.equal(run(input({ ...part, through: day(6) })).r.episodes.afterSales[0]!.count, 0);
  // 有一次拆不出現金：買進以前的不影響；賣光之後的，那天以後才沒有。表和圖看到的段數一樣
  const early = run(input({ ...part, events: [...part.events, { instrument: A, day: day(1), cash: null }] }));
  assert.deepEqual(early.r.episodes.afterSales.map((x) => x.count), [1, 1, 1, 0]);
  const late = run(input({ ...part, events: [...part.events, { instrument: A, day: day(10), cash: null }] }));
  assert.deepEqual(late.r.episodes.afterSales.map((x) => x.count), [1, 0, 0, 0]);
  assert.equal(late.a.afterPath(late.r.episodes.list[0]!.id)!.own.length, 8);
});

test('成本：佔毛利、每段平均、損益兩平、週轉率', () => {
  // 買 10 萬、賣 11 萬，買費 100、賣費 400；抱兩天，期間三天。
  const { r } = run(input({ days: DAYS.slice(0, 4), realized: [sale(day(3), 110, [{ openDay: day(1), openPrice: 100, quantity: 1000, fee: 100 }], { cost: 400 })], bars: { [A]: closes([100, 100, 105]) } }));
  assert.equal(r.costs.total, 500);
  near(r.costs.priceGain, 10_000);
  near(r.costs.ofGross.value, 0.05);
  near(r.costs.perEpisode.value, 500);
  near(r.costs.breakEven.value, 0.005);
  near(r.costs.turnover.value, 100_000 / (205_000 / 3));
  assert.equal(why(r.costs.turnoverYear), 'few');
  assert.equal(r.costs.traded, 210_000);
  assert.deepEqual(r.contributions, [{ instrument: A, pnl: 9500, sold: 110_000, costs: 500 }]);
  // 每個月：手續費、稅、拆不出來的分開；週轉率用那個月自己的買賣與平均市值。
  const two = run(input({ realized: [sale(day(21), 110, [{ openDay: day(1), openPrice: 100, quantity: 1000, fee: 100 }], { cost: 440 }), sale(day(3), 100, [{ openDay: day(2), openPrice: 100, quantity: 1000, fee: 20 }], { instrument: B, cost: 320 })], bars: { [A]: closes([100]), [B]: closes([100]) }, taxClass: new Map([[A, 'stock'], [B, 'stock']]) })).r;
  assert.deepEqual(two.months.map((m) => [m.month, m.costs, m.fee, m.tax]), [['2026-01', 440, 140, 300], ['2026-02', 440, 110, 330]]);
  near(two.months[0]!.turnover.value, 100_000 / ((19 * 100_000 + 100_000) / 19), '買 20 萬、賣 10 萬');
  near(two.months[1]!.turnover.value, 0, '二月沒有買');
});

test('長期持有：平均成本、含息總報酬、成本殖利率、損益兩平的價格', () => {
  const { r } = run(input({
    openLots: [held(day(1), 100, 1000, { fee: 100 }), held(day(3), 110, 1000, { fee: 100 })], bars: { [A]: closes([100, 100, 100, 110, 108]) }, marks: new Map([[A, 'long']]), taxClass: new Map([[A, 'etf']]),
    events: [{ instrument: A, day: day(2), cash: 1, payDay: day(9) }, { instrument: A, day: '2026-07-01', cash: 1.5, payDay: null }],
  }), {});
  const [row] = r.longTerm;
  assert.deepEqual([row!.quantity, row!.cost, row!.value, row!.dividends, row!.pnl], [2000, 210_200, 216_000, 1000, 6800]);
  near(row!.averageCost.value, 105.1);
  near(row!.rate.value, 6800 / 210_200);
  near(row!.yieldOnCost.value, 2000 / 210_200, '每股 1 元 × 現在 2000 股');
  near(row!.breakEvenPrice.value, 105.1 / (1 - 0.001425 - 0.001));
  assert.deepEqual(row!.next, { day: '2026-07-01', cash: 1.5, payDay: null });
  assert.deepEqual(r.dividends, [{ account: 'sample-1', instrument: A, day: day(2), payDay: day(9), amount: 1000, received: false }]);
  assert.equal(r.episodes.stats.count, 0);
  // 同一天除權又除息：現在的一股是以前的 1/1.1 股。
  const both = run(input({ openLots: [held(day(1), 100, 1000)], bars: { [A]: closes([100, 100, 90]) }, marks: new Map([[A, 'long']]), events: [{ instrument: A, day: day(2), cash: 2, stock: 0.1 }] })).r.longTerm[0]!;
  near(both.yieldOnCost.value, 0.02);
});

test('每月、各檔、集中度', () => {
  const { r } = run(input({ openLots: [held(day(1), 100, 1000), held(day(1), 50, 2000, { instrument: B })], bars: { [A]: closes([...Array<number>(20).fill(100), 120]), [B]: closes([...Array<number>(20).fill(50), 45]) } }));
  assert.deepEqual(r.months.map((m) => [m.month, m.pnl]), [['2026-01', 0], ['2026-02', 10_000]]);
  near(r.months[1]!.rate.value, 0.05);
  near(r.profitableMonths.value, 0.5);
  assert.deepEqual(r.contributions, [{ instrument: A, pnl: 20_000, sold: 0, costs: 0 }, { instrument: B, pnl: -10_000, sold: 0, costs: 0 }]);
  assert.deepEqual(r.concentration.holdings.map((h) => h.value), [120_000, 90_000]);
  near(r.concentration.daily.at(-1)!, 120 / 210);
  const four = run(input({ openLots: [40, 30, 20, 10].map((price, i) => held(day(1), price, 1000, { instrument: `TWSE:00000${i + 1}` })), bars: Object.fromEntries([40, 30, 20, 10].map((price, i) => [`TWSE:00000${i + 1}`, closes([price])])) })).r.concentration;
  assert.deepEqual([four.daily[0], four.daily3[0]], [0.4, 0.9], '最大一檔、前三大合計');
});

test('回撤從期間開始前算起；期間裡還抱著的那一段只看到期間的最後一天', () => {
  list(underwater([null, -0.1, -0.05, 0.2, 0.08]).slice(1), [-0.1, -0.05, 0, -0.1], '一開始就賠也算');
  assert.equal(underwater([null, 0])[0], null);
  // 第 1 天買 1,000 股 100 元，第 5 天在 110 元加買 1,000 股。
  const { a } = run(input({ bars: { [A]: closes([100, 100, 100, 100, 110]) }, openLots: [held(day(1), 100, 1000), held(day(5), 110, 1000)] }));
  const of = (to: number) => a.spans({ to: day(to) }).map((s) => [s.open, s.close, s.pnl, s.rate]);
  assert.deepEqual([of(0), of(1), of(4)], [[], [[day(1), null, 0, 0]], [[day(1), null, 10_000, 0.1]]], '之後才加買的不算進成本；最後一天買的也在');
});

test('一段的明細：配股是股數變動，不是 0 元買進', () => {
  const { a } = run(input({ bars: { [A]: closes([100, 100, 100, 50]) }, events: [{ instrument: A, day: day(3), stock: 1 }], realized: [sale(day(6), 50, [{ openDay: day(1), openPrice: 100, quantity: 1000 }, { openDay: day(3), openPrice: 0, quantity: 1000, fee: null }])] }));
  const { trades, changes } = a.episode(0)!;
  assert.deepEqual([trades.map((x) => [x.day, x.side, x.quantity, x.price]), changes], [[[day(1), 'buy', 1000, 100], [day(6), 'sell', 2000, 50]], [{ day: day(3), quantity: 1000, refund: 0 }]]);
});
