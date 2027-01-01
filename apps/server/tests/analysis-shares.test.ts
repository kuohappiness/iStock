// 每股股利、換發率與含息的大盤接進交易分析（docs/tasks/trade-analysis.md 3.4、第 3 段）：領多少算得出來；不知道的、還沒查到的仍然標待確認，
// 不當成 0；股利更新了就重算。代號與數字都是編的，表怎麼抓、怎麼合在 share-tables.test.ts。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { TradingFacts } from '@istock/accounting';
import { addDays } from '@istock/model';
import { analyze } from '@istock/trade-analysis';
import { SAMPLE_ACCOUNT } from '../../../packages/accounting/src/sample.ts';
import { startCalculator } from '../src/analysis/calculator.ts';
import { buildInput } from '../src/analysis/input.ts';
import { readMarketFacts } from '../src/analysis/market-facts.ts';
import { sharesKey, sharesThrough } from '../src/sources/share-events.ts';
import type { TableStatus } from '../src/sources/share-tables.ts';
import { allShares, books, LAST, market, putShares, sample, service, settings, watch } from './support/analysis-kit.ts';
import type { Row, Shares } from './support/analysis-kit.ts';

const ID = 'TWSE:000021';
const DAYS = sample.days.slice(-9);
const EX = DAYS[4]!;
const EARLY = '0001-01-01';
/** 最近 9 個交易日抱著 1000 股，每股 25 元買的。 */
const held = async (): Promise<TradingFacts> => ({
  ...(await books()), feePlans: [], realized: [], marks: [{ instrument: ID, mark: 'long' }],
  openLots: [{ account: SAMPLE_ACCOUNT, instrument: ID, kind: 'cash', direction: 'long', tradeId: null, openDay: DAYS[0]!, openPrice: 25, quantity: 1000, asOf: LAST, fee: 0 }],
  positionDays: DAYS.map((day) => ({ account: SAMPLE_ACCOUNT, instrument: ID, kind: 'cash', direction: 'long', day, quantity: 1000, averagePrice: 25, unrealized: 0, lots: true })),
});
type Actions = Parameters<typeof market>[2];
const place = (t: TestContext, shares: Shares, actions: Actions = [[ID, EX, 2350, 'dividend']]) => {
  const dir = market(t, DAYS.flatMap((day): Row[] => [[ID, day, 2500], ['TWSE:0000IX', day, 1]]), actions);
  putShares(dir, shares);
  return dir;
};
/** 算出來的，和計算套件拿到的輸入。 */
async function compute(t: TestContext, shares: Shares, actions?: Actions, through = LAST) {
  const facts = await held();
  const db = new DatabaseSync(join(place(t, shares, actions), 'market.sqlite'), { readOnly: true });
  try {
    const input = buildInput(facts, readMarketFacts(db, [ID, 'UNKNOWN:000023'], DAYS[0]!, ['TWSE:0000IX'], { through, missing: { unread: {}, unknown: {} }, booked: new Map() }), [LAST, through])!;
    const report = analyze(input).report();
    return { input, report, reasons: report.totals.coarse.items.map((i) => i.reason) };
  } finally { db.close(); }
}
const paid = (cash: string | null): NonNullable<Shares['rows']> => [['twse.dividend', ID, EX, { cash }]];
const without = (id: string, more: Partial<TableStatus>) => { const status = allShares(LAST); status[id] = { ...status[id]!, ...more }; return status; };

test('抱過除息日的：每股多少看股利的表，領多少算得出來，參考價照公司行動；其他的日子沒有就是沒有', async (t) => {
  const { input, report, reasons } = await compute(t, { rows: paid('1.5') });
  assert.deepEqual(input.events, [{ instrument: ID, day: EX, cash: 1.5, reference: 23.5 }]);
  assert.deepEqual([reasons, report.totals.dividends, report.dividends.length], [[], 1500, 1]);
  const got = await service(t, place(t, { rows: paid('1.5') }), await held()).status();
  assert.deepEqual([got.state, got.coarse, got.sources.dividends], ['ok', [], LAST]);
});

test('不知道多少的不當成 0：明細還沒問到、表上沒有那一筆、減資沒有換發率', async (t) => {
  assert.deepEqual((await compute(t, { rows: paid(null) })).reasons, ['dividendUnknown']);
  assert.deepEqual((await compute(t, {})).reasons, ['dividendUnknown']);
  const reduced = await compute(t, {}, [[ID, EX, 3000, 'capitalReduction']]);
  assert.deepEqual([reduced.reasons, reduced.input.events], [['ratioUnknown'], [{ instrument: ID, day: EX, reference: 30, ratio: null, refund: null }]]);
});

test('還沒查到的合在一起：往回補還沒補到、讀不懂的那一段，抱過的標待確認；官網沒有的早年也算；不相干的不標', async (t) => {
  const rows = paid('1.5');
  assert.deepEqual((await compute(t, { rows, status: without('twse.reduction', { from: DAYS[3]! }) })).reasons, ['eventUnknown']);
  const gap = { from: DAYS[2]!, to: DAYS[3]!, at: 1 };
  assert.deepEqual((await compute(t, { rows, status: without('twse.dividend', { gaps: [gap] }) })).reasons, ['eventUnknown']);
  assert.deepEqual((await compute(t, { rows, status: without('twse.dividend', { gaps: [{ ...gap, from: addDays(DAYS[0]!, -90), to: addDays(DAYS[0]!, -1) }] }) })).reasons, []);
  const never = allShares(LAST);
  delete never['twse.reduction'];
  const missing = await compute(t, { rows, status: never });
  assert.deepEqual([missing.reasons, missing.input.unknown!.filter((u) => u.from === EARLY && u.to === '9999-12-31').length], [['eventUnknown'], 1], '有一張表從來沒抓成過');
  const { unknown } = (await compute(t, { rows })).input;
  assert.ok(unknown!.some((u) => u.from === EARLY && u.to === '2003-05-04') && !unknown!.some((u) => u.from === EARLY && u.to === '2007-12-16'), '沒在上櫃掛牌過的不看上櫃的');
});

test('股利的表比公司行動晚幾天：那幾天沒有事件的照算，有的才標待確認；預告的數字不當成真的', async (t) => {
  const status = Object.fromEntries(Object.entries(allShares(LAST)).map(([id, s]) => [id, { ...s, through: DAYS[3]! }]));
  assert.deepEqual((await compute(t, { status }, [])).reasons, []);
  const forecast: NonNullable<Shares['rows']> = [['twse.forecast', ID, EX, { cash: '9' }]];
  assert.deepEqual((await compute(t, { status })).reasons, ['dividendUnknown']);
  const early = await compute(t, { status, rows: forecast });
  assert.deepEqual([early.reasons, early.input.events], [['dividendUnknown'], [{ instrument: ID, day: EX, reference: 23.5, cash: null, stock: null }]]);
  // 停住的那張表那晚整份是空的、少太多：公司行動可能也一樣，不能當成沒有。
  for (const result of ['shrunk', 'empty'] as const) assert.deepEqual((await compute(t, { status: { ...status, 'twse.dividend': { ...status['twse.dividend']!, result } } }, [])).reasons, ['eventUnknown'], result);
  assert.deepEqual((await compute(t, { status: { ...status, 'twse.dividend': { ...status['twse.dividend']!, result: 'blocked' } } }, [])).reasons, []);
  // 之後連不上，不代表那一次沒事。
  const lost = { ...status, 'twse.dividend': { ...status['twse.dividend']!, result: 'network' as const, shrunkSince: EX } };
  assert.deepEqual((await compute(t, { status: lost }, [])).reasons, ['eventUnknown']);
  assert.notEqual(sharesKey(JSON.stringify(lost)), sharesKey(JSON.stringify(status)));
  // 沒在那個市場掛牌過的，那邊少收不影響。
  assert.deepEqual((await compute(t, { status: { ...status, 'tpex.dividend': { ...status['tpex.dividend']!, result: 'shrunk' } } }, [])).reasons, []);
  // 公司行動也還沒看到那幾天：還沒查到，不是沒有。算到的那天以後的，股數對得上就不標。
  const { unknown } = (await compute(t, { status }, [], DAYS[3])).input;
  assert.ok(unknown!.some((u) => u.from <= EX && u.to >= LAST));
  const behind = await compute(t, { status, rows: forecast }, [], DAYS[3]);
  assert.deepEqual([behind.input.through, behind.reasons, behind.input.events], [DAYS[3], [], [{ instrument: ID, day: EX, cash: 9 }]], '算到的那天以後的，下次除息還寫得出多少');
});

test('還沒除息的預告只拿來寫下次除息，不算進損益', async (t) => {
  const next = addDays(LAST, 30);
  const { input, report, reasons } = await compute(t, { rows: [['twse.forecast', ID, next, { cash: '2' }]] }, []);
  assert.deepEqual([reasons, report.totals.dividends, input.events], [[], 0, [{ instrument: ID, day: next, cash: 2 }]]);
  assert.deepEqual(report.longTerm.map((r) => r.next), [{ day: next, cash: 2, payDay: null }]);
});

test('公司行動沒存成的（價格看不懂、清單裡沒有那個市場）：股利的表抓到了就不用一直標，沒抓到的那幾天才標', async (t) => {
  const other = 'TPEX:000021';
  const facts = await held();
  const reasons = async (status: Record<string, TableStatus>, missing: Partial<Record<'unread' | 'unknown', unknown>>, rows = paid('1.5')) => {
    const stored = { ...settings(), 'exchange.eventsUnread': JSON.stringify(missing.unread ?? {}), 'exchange.eventsUnknown': JSON.stringify(missing.unknown ?? {}) };
    return (await service(t, place(t, { rows, status }, []), facts, stored).status()).coarse!.map((c) => c.reason);
  };
  const behind = without('twse.dividend', { through: DAYS[3]! });
  assert.deepEqual([await reasons(allShares(LAST), { unread: { [ID]: [EX] } }), await reasons(behind, { unread: { [ID]: [EX] } }, [])], [[], ['eventUnknown']]);
  assert.deepEqual([await reasons(allShares(LAST), { unknown: { [ID]: DAYS[2]! } }), await reasons(behind, { unknown: { [ID]: DAYS[2]! } }, [])], [[], ['eventUnknown']]);
  // 另一個市場只看它自己的表。
  assert.deepEqual(await reasons(behind, { unread: { [other]: [EX] } }, []), []);
  assert.deepEqual(await reasons(without('tpex.dividend', { through: DAYS[3]! }), { unread: { [other]: [EX] } }, []), ['eventUnknown']);
});

test('帳務記著以前在上櫃買賣過的，上櫃的表最早那天以前也算還沒查到', async (t) => {
  const db = new DatabaseSync(join(place(t, {}), 'market.sqlite'), { readOnly: true });
  const early = (booked: string[]) => readMarketFacts(db, [ID], DAYS[0]!, [], { through: LAST, missing: { unread: {}, unknown: {} }, booked: new Map(booked.map((id) => [id, EX])) }).unknown.filter((u) => u.instrument === ID && u.to === '2012-12-31').length;
  const got = [early([]), early(['TPEX:000021'])];
  db.close();
  assert.deepEqual(got, [0, 1]);
});

test('預告過、結果沒有的標待確認；那天休市的是順延，不算', async (t) => {
  const closed = addDays(DAYS.find((day, i) => DAYS[i + 1] !== undefined && DAYS[i + 1] !== addDays(day, 1))!, 1);
  const on = (day: string) => compute(t, { rows: [['twse.forecast', ID, day, { cash: '2' }]] }, []);
  assert.deepEqual([(await on(EX)).reasons, (await on(closed)).reasons, (await on(closed)).input.events], [['dividendUnknown'], [], []]);
  // 大盤的日 K 漏了那天、個股有：是開市，不當成順延。
  const facts = await held();
  const dir = market(t, DAYS.flatMap((day): Row[] => [[ID, day, 2500], ...(day === EX ? [] : [['TWSE:0000IX', day, 1] as Row])]), []);
  putShares(dir, { rows: [['twse.forecast', ID, EX, { cash: '2' }]] });
  assert.deepEqual((await service(t, dir, facts).status()).coarse!.map((c) => c.reason), ['dividendUnknown']);
  // 大盤的日 K 以前的日子，不知道哪天休市。
  const before = addDays(DAYS[0]!, -90);
  assert.deepEqual((await on(before)).input.events, [{ instrument: ID, day: before, cash: null }]);
});

test('含息的大盤：中間缺的沿用前一天；算到的那天還沒有指數，和大盤比的寫沒有，不當成漲跌 0%', async (t) => {
  const index = DAYS.map((day, i): [string, string] => [day, `${20000 + i * 100}`]);
  const market = async (rows: [string, string][]) => { const { returns } = (await compute(t, { index: rows }, [])).report; return [returns.market, returns.excess]; };
  const all = await market([[addDays(DAYS[0]!, -1), '20000'], ...index]);
  assert.ok(all.every((x) => x!.value !== null), JSON.stringify(all));
  assert.deepEqual(await market([[addDays(DAYS[0]!, -1), '20000'], ...index.filter((_, i) => i !== 4)]), all);
  assert.deepEqual((await market([[addDays(DAYS[0]!, -1), '20000'], ...index.slice(0, -1)])).map((x) => (x as { why?: string }).why), ['noIndex', 'noIndex']);
  assert.deepEqual((await market([])).map((x) => x!.value), [null, null]);
  // 線畫到有的那天；已經過完、指數都有的那個月照樣比。
  const { curve, months } = (await compute(t, { index: [[addDays(DAYS[0]!, -1), '20000'], ...index.slice(0, -1)] }, [])).report;
  assert.deepEqual(curve.market.map((v) => v === null), DAYS.map((_, i) => i === 8));
  assert.deepEqual(months.map((x) => (x.market as { why?: string }).why), ['noIndex']);
});

test('要不要重算：更新到新的一天、補完一張表、明細問過了、多了讀不懂的都要；正在往回補的那一張先不算', () => {
  const text = (id: string, more: Partial<TableStatus>) => JSON.stringify(without(id, more));
  const base = JSON.stringify(allShares(LAST));
  assert.deepEqual([sharesThrough(base), sharesThrough(text('tpex.etfSplit', { through: EX })), sharesThrough(undefined), sharesThrough(JSON.stringify({ 'twse.dividend': allShares(LAST)['twse.dividend'] }))], [LAST, EX, undefined, undefined]);
  const later = addDays(LAST, 1);
  const filling = text('twse.dividend', { from: '2020-01-01' });
  for (const other of [undefined, JSON.stringify(allShares(later)), filling, text('twse.dividend', { gaps: [{ from: EX, to: EX, at: 1 }] }), text('twse.totalReturn', { through: later }), text('twse.totalReturn', { from: '2020-01-01' }), text('tpex.dividend', { through: later }), text('twse.forecast', { through: later }), text('tpex.dividend', { result: 'shrunk' }), JSON.stringify({ ...allShares(LAST), 'twse.dividend.detail': { lastTryAt: 1, lastOkAt: 5, result: 'ok' } })]) assert.notEqual(sharesKey(other), sharesKey(base));
  assert.equal(sharesKey(text('twse.dividend', { from: '2015-01-01' })), sharesKey(filling));
  assert.equal(sharesKey(text('twse.dividend', { lastTryAt: 9, lastOkAt: 9 })), sharesKey(base), '重抓一次、什麼都沒變');
  const gap = (at: number) => sharesKey(text('twse.dividend', { gaps: [{ from: EX, to: EX, at }] }));
  assert.equal(gap(1), gap(2));
});

test('一張表卡住、別張往前：也要重算', async (t) => {
  const status = Object.fromEntries(Object.entries(allShares(LAST)).map(([id, s]) => [id, { ...s, through: DAYS[3]! }]));
  const dir = place(t, { status });
  const s = service(t, dir, await held(), settings(), { pollMs: 20 });
  watch(s.analysis);
  assert.deepEqual((await s.status()).coarse!.map((c) => c.reason), ['dividendUnknown']);
  const first = s.analysis.state()!.revision;
  putShares(dir, { rows: paid('1.5'), status: { ...status, 'twse.dividend': allShares(LAST)['twse.dividend']! } });
  for (let i = 0; i < 500 && s.analysis.state()!.revision === first; i++) await new Promise((r) => setTimeout(r, 20));
  assert.notEqual(s.analysis.state()!.revision, first);
  assert.equal(s.analysis.state()!.dividendsThrough, DAYS[3]);
});

test('放掉之後再算，大盤的指數補上了也當成新的一份', async (t) => {
  const facts = new TextEncoder().encode(JSON.stringify(await held())).buffer as ArrayBuffer;
  const hash = async (index: [string, string][]) => {
    const calculator = startCalculator({ facts, market: join(place(t, { index }), 'market.sqlite'), indexes: ['TWSE:0000IX'], sources: { prices: LAST, actions: LAST, dividends: LAST }, missing: { unread: {}, unknown: {} }, busyTimeoutMs: 1000 }, { compute: 60_000, query: 1_000 }, () => {});
    const reply = await calculator.ready;
    await calculator.stop();
    assert.ok(reply.ok && reply.market);
    return reply.market;
  };
  const [none, again, some] = await Promise.all([hash([]), hash([]), hash([[EX, '20000.5']])]);
  assert.ok(none === again && none !== some);
});

test('股利的表更新了就重算，送出去的「股利更新到哪一天」跟著換', async (t) => {
  const status = Object.fromEntries(Object.entries(allShares(LAST)).map(([id, s]) => [id, { ...s, through: DAYS[3]! }]));
  const dir = place(t, { status });
  const s = service(t, dir, await held(), settings(), { pollMs: 20 });
  watch(s.analysis);
  assert.deepEqual((await s.status()).coarse!.map((c) => c.reason), ['dividendUnknown']);
  const first = s.analysis.state()!;
  assert.equal(first.dividendsThrough, DAYS[3]);
  putShares(dir, { rows: paid('1.5') });
  for (let i = 0; i < 500 && s.analysis.state()!.dividendsThrough !== LAST; i++) await new Promise((r) => setTimeout(r, 20));
  const now = s.analysis.state()!;
  assert.ok(now.dividendsThrough === LAST && now.revision !== first.revision);
  assert.deepEqual((await s.status()).coarse, []);
});

test('除權與減資的明細問完：自己重算，原本待確認的變少；問到一半就停的，還沒問完以前不重算', async (t) => {
  const gifts = { ...(await held()) };
  // 除權日 1000 股配 100 股，兩天後進帳。
  const facts: TradingFacts = { ...gifts, openLots: [...gifts.openLots, { ...gifts.openLots[0]!, openDay: DAYS[6]!, openPrice: 0, quantity: 100 }], positionDays: gifts.positionDays.map((p) => (p.day >= DAYS[6]! ? { ...p, quantity: 1100 } : p)) };
  const shrunk: TradingFacts = { ...gifts, openLots: gifts.openLots.map((o) => ({ ...o, openPrice: 50, quantity: 500 })), positionDays: gifts.positionDays.map((p) => (p.day >= EX ? { ...p, quantity: 500 } : p)) };
  const cases: [string, TradingFacts, Actions, Record<string, unknown>, Record<string, string>, string][] = [
    ['twse.dividend', facts, [[ID, EX, 2273, 'dividend']], { stock: null, detail: 'x' }, { stock: '0.1' }, 'dividendUnknown'],
    ['twse.reduction', shrunk, [[ID, EX, 5000, 'capitalReduction']], { ratio: null, prev: '25', ref: '50', detail: 'x' }, { ratio: '0.5' }, 'ratioUnknown'],
  ];
  for (const [table, of, actions, row, detail, reason] of cases) {
    const rows = [[table, ID, EX, row]] as unknown as NonNullable<Shares['rows']>;
    const dir = place(t, { rows }, actions);
    const s = service(t, dir, of, settings(), { pollMs: 20 });
    watch(s.analysis);
    const before = await s.status();
    assert.deepEqual([before.coarse!.map((c) => c.reason), before.checks!.crossed.cash.open], [[reason], { stock: 0, rights: 0, resized: 0, pending: 1, missing: 0 }], table);
    const first = s.analysis.state()!.revision;
    const answered = [[`${table}.detail`, ID, EX, detail]] as unknown as NonNullable<Shares['rows']>;
    putShares(dir, { rows: answered, status: { ...allShares(LAST), [`${table}.detail`]: { lastTryAt: 1, result: 'blocked' } } });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(s.analysis.state()!.revision, first);
    putShares(dir, { status: { ...allShares(LAST), [`${table}.detail`]: { lastTryAt: 2, result: 'ok', lastOkAt: 2 } } });
    for (let i = 0; i < 500 && (s.analysis.state()!.revision === first || s.analysis.state()!.computing); i++) await new Promise((r) => setTimeout(r, 20));
    assert.notEqual(s.analysis.state()!.revision, first, '自己重算');
    const after = await s.status();
    const gift = table === 'twse.dividend' ? 1 : 0;
    assert.deepEqual([after.coarse, after.checks!.crossed.cash.open], [[], { stock: gift, rights: 0, resized: 1 - gift, pending: 0, missing: 0 }], table);
  }
});
