// 交易分析在伺服器這一端（docs/tasks/trade-analysis.md 第 3 段第 2 個 PR）：真的帳務資料庫與 market.sqlite 進來，analysis-status 出去。全部是編的。
// 每一個數字怎麼算在 packages/trade-analysis 的測試；這裡看有沒有接對、少了資料時說得出是哪一種、不把代號與金額送出去。
import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { TradingFacts } from '@istock/accounting';
import { addDays } from '@istock/model';
import { analyze } from '@istock/trade-analysis';
import { SAMPLE_ACCOUNT } from '../../../packages/accounting/src/sample.ts';
import { saveAccount } from '../src/accounting/accounts.ts';
import { startCalculator } from '../src/analysis/calculator.ts';
import { buildInput, calendarOf, lastSeen, sameInstrument, traded } from '../src/analysis/input.ts';
import { readMarketFacts } from '../src/analysis/market-facts.ts';
import { createAnalysis } from '../src/analysis/service.ts';
import { analysisLines, booksThrough, summarizeAnalysis } from '../src/analysis/status.ts';
import { dailyThrough } from '../src/sources/exchange.ts';
import { tempDir } from './harness.ts';
import * as kit from './support/analysis-kit.ts';
import type { Row } from './support/analysis-kit.ts';
import { collected } from './support/books-kit.ts';
import { collectKit } from './support/collect-kit.ts';

const { sample, LAST } = kit;
const { books, market, pricesOf, settings, booksOf, service, putShares, allShares } = kit;
/** 股利的表只抓到帳務以前：這裡看公司行動自己怎麼標（兩邊都有的在 analysis-shares.test.ts）。 */
const OLD = '2024-01-01';
const SEEN = { through: '9999-12-30', missing: { unread: {}, unknown: {} }, booked: new Map<string, string>() };

test('兩年的虛構帳務從頭跑到尾：每一段都算得出來，已實現和券商記的一樣，股數和每天的庫存一樣；印出來的沒有代號與金額', async (t) => {
  const facts = await books();
  const dir = market(t, pricesOf(facts));
  const s = service(t, dir, facts);
  const got = await s.status();
  assert.deepEqual([got.state, got.through, got.since, got.coarse], ['ok', LAST, traded(facts)!.from, []]);
  assert.deepEqual([got.counts!.realized, got.counts!.openLots, got.counts!.instruments], [facts.realized.length, facts.openLots.length, 8]);
  // 編的價格會跳；虛構的券商連融資的當沖都減半課稅，那幾筆照真的稅率拆不出來。
  const odd = facts.realized.filter((r) => r.kind === 'margin' && r.lots!.some((l) => l.openDay === r.closeDay)).length;
  // 同一天買賣好幾次的，編的日 K 只有最後一次的價格：差一點是正常的。
  const none = { stock: 0, rights: 0, resized: 0, pending: 0, missing: 0 };
  assert.deepEqual({ ...got.checks, jumps: 0, unsplitBy: got.checks!.unsplitBy.map((g) => [g.basis, g.count, g.marginDayTrade]) }, { prices: { open: { lots: facts.openLots.length, near: 0, far: 0, unseen: 0 }, closed: { lots: facts.realized.reduce((n, r) => n + r.lots!.length, 0), near: 13, far: 0, unseen: 0 } }, quantity: 0, jumps: 0, unsplit: odd, unsplitBy: [['none', odd, odd]], included: { without: 0, with: 0, followed: 0, unknown: 0, noInterest: 0, netPrice: 0, looksNet: 0, looksGross: 0, moved: 0, looksMoved: 0, looksKept: 0 }, crossed: { cash: { closed: none, open: none }, margin: { closed: none, open: none } }, unmatchedReceived: 0, totals: true, plans: { list: 0, net: 0, unknown: 0 }, suggestLong: 0 });
  assert.ok(got.cost!.seconds > 0 && got.cost!.seconds < 60);
  const text = analysisLines(got).join('\n');
  assert.match(text, /^算到 2025-12-31，從 2024-01-\d\d 起\n日 K 更新到 2025-12-31｜公司行動更新到 2025-12-31｜股利更新到 2025-12-31\n帳務的庫存查到 2025-12-31｜已實現查到 2025-12-31\n/);
  assert.match(text, /每一段都算得出每天的部位\n每天加起來和總數一樣/);
  assert.match(text, /\n手續費折扣：沒有填\n/);
  const plan = (from: string, basis: 'auto' | 'list' | 'net', account = 'sample-1') => ({ account, from, discount: 0.6, minFee: 1, basis });
  const filled = await service(t, dir, { ...facts, feePlans: [plan('2024-01-01', 'net'), plan('2024-06-01', 'list'), plan('2025-01-01', 'list'), plan('2025-06-01', 'list'), plan('2024-01-01', 'auto', 'other'), plan('2024-02-01', 'auto', 'other')] }).status();
  assert.deepEqual(filled.checks!.plans, { list: 3, net: 1, unknown: 2 });
  for (const said of [text, JSON.stringify(got), s.logs.join()]) assert.doesNotMatch(said, /120\d|TWSE|TPEX|sample-1/);

  // 同一份輸入直接算：總數是券商記的。
  const db = new DatabaseSync(join(dir, 'market.sqlite'), { readOnly: true });
  const { instruments, from } = traded(facts)!;
  const input = buildInput(facts, readMarketFacts(db, instruments, from, [], SEEN), [LAST, LAST])!;
  db.close();
  const analysis = analyze(input);
  assert.equal(Math.round(analysis.report().totals.brokerRealized), sample.answers.sales.reduce((n, x) => n + x.pnl, 0));

  // 每天加起來和總數不一樣、還不知道賺賠的，照計算套件說的數。
  const r = analysis.report();
  const item = { instrument: 'TWSE:000021', reason: 'dividendUnknown', pnl: 1 } as (typeof r.totals.coarse.items)[number];
  const report = () => ({ ...r, totals: { ...r.totals, check: { difference: 9, ok: false }, coarse: { ...r.totals.coarse, items: [item, { ...item, pnl: null }, { ...item, instrument: 'TWSE:000022' }] } } });
  const { coarse, checks } = summarizeAnalysis(facts, input.days, { ...analysis, report });
  assert.deepEqual([coarse!.map((c) => [c.items, c.unknown, c.instruments]), checks!.totals], [[[3, 1, 2]], false]);
});

test('抱著的期間有公司行動、每股多少還不知道：那幾段只有總數，寫是哪一種；其他的照算', async (t) => {
  const facts = await books();
  const lot = facts.realized.flatMap((r) => (r.kind === 'cash' ? (r.lots ?? []).map((l) => ({ ...l, id: r.instrument, close: r.closeDay })) : [])).find((l) => addDays(l.openDay, 10) < l.close)!;
  const day = sample.days.find((d) => d > lot.openDay)!;
  for (const [kind, reason] of [['dividend', 'dividendUnknown'], ['split', 'ratioUnknown'], [null, 'ratioUnknown']] as const) {
    const got = await service(t, market(t, pricesOf(facts), [[lot.id, day, 3000, kind]]), facts).status();
    const found = got.coarse!.find((c) => c.reason === reason)!;
    assert.ok(found, `${kind}`);
    assert.equal(found.instruments, 1);
    assert.ok(found.from! >= '2024' && found.to! <= '2025' && got.checks!.totals);
    assert.ok(got.counts!.closed > 0);
    assert.match(analysisLines(got).join('\n'), kind === 'dividend' ? /抱著的期間有除權息，每股多少還不知道：\d+ 項（1 檔/ : /換幾股還不知道：\d+ 項（1 檔/);
  }
});

test('表上有、沒存成的公司行動：抱過那天的標待確認，不說每一段都算得出來', async (t) => {
  const facts = await books();
  const dir = market(t, pricesOf(facts));
  putShares(dir, { status: allShares(OLD) });
  const [id, day] = [facts.openLots[0]!.instrument, LAST];
  for (const missing of [{ 'exchange.eventsUnread': JSON.stringify({ [id]: [day] }) }, { 'exchange.eventsUnknown': JSON.stringify({ [id]: day }) }]) {
    const got = await service(t, dir, facts, { ...settings(), ...missing }).status();
    assert.deepEqual(got.coarse!.map((c) => [c.reason, c.instruments]), [['eventUnknown', 1]]);
    assert.doesNotMatch(analysisLines(got).join('\n'), /每一段都算得出/);
  }
});

test('換過市場的當成同一檔：抱著的那一段還沒結束；股數對得上；標記與實收跟著走', async (t) => {
  const base = await books();
  const [a, b, days] = ['TPEX:000021', 'TWSE:000021', sample.days.slice(-6)] as const;
  const of = { account: SAMPLE_ACCOUNT, kind: 'cash', direction: 'long' } as const;
  const lot = { tradeId: null, openDay: days[0]!, openPrice: 10, quantity: 1000, fee: 0 };
  const facts: TradingFacts = {
    ...base, feePlans: [], marks: [{ instrument: a, mark: 'long' }, { instrument: 'TPEX:000031', mark: 'trade' }], received: [{ account: SAMPLE_ACCOUNT, instrument: a, day: days[1]!, amount: 5 }],
    realized: [{ ...of, instrument: a, id: 'r', closeDay: days[2]!, price: 11, quantity: 1000, pnl: 1000, closeCost: 0, lots: [{ ...lot, tax: 0, interest: 0, borrowFee: 0, dividendInPnl: 0 }] }],
    openLots: [{ ...of, instrument: b, asOf: LAST, ...lot }],
    positionDays: days.map((day, i) => ({ account: SAMPLE_ACCOUNT, instrument: i < 4 ? a : b, kind: 'cash', direction: 'long', day, quantity: i < 2 ? 2000 : 1000, averagePrice: 10, unrealized: 0, lots: true })),
  };
  assert.deepEqual([...lastSeen({ ...facts, openLots: [] })], [[a, days[3]], [b, LAST]]);
  const same = sameInstrument(facts, lastSeen(facts));
  assert.deepEqual([...new Set([...same.realized, ...same.openLots, ...same.positionDays, ...same.received].map((r) => r.instrument))], [b]);
  assert.deepEqual(same.marks, [{ instrument: b, mark: 'long' }, { instrument: 'TPEX:000031', mark: 'trade' }]);
  const both: TradingFacts['marks'] = [{ instrument: a, mark: 'long' }, { instrument: b, mark: 'trade' }];
  for (const marks of [both, [...both].reverse()]) assert.deepEqual(sameInstrument({ ...facts, marks }, lastSeen(facts)).marks, [{ instrument: b, mark: 'trade' }], '兩邊都標過：留現在的');
  const rows = days.map((day, i): Row => [i < 4 ? a : b, day, 1000]);
  const got = await service(t, market(t, rows), { ...facts, marks: [], received: [] }).status();
  assert.deepEqual([got.counts!.closed, got.counts!.open, got.counts!.instruments, got.checks!.quantity, got.coarse], [0, 1, 1, 0, []]);
  // 日 K 全寫在新的市場底下（以前匯入的）：舊的市場沒存成的公司行動照樣看得到。
  const old = market(t, days.map((day): Row => [b, day, 1000]));
  putShares(old, { status: allShares(OLD) });
  const moved = await service(t, old, { ...facts, marks: [], received: [] }, { ...settings(), 'exchange.eventsUnknown': JSON.stringify({ [a]: days[1] }) }).status();
  assert.deepEqual(moved.coarse!.map((c) => [c.reason, c.instruments]), [['eventUnknown', 1]]);
});

test('下市以後才賣完、還抱著的：下市以前買的算同一檔，標記與實收跟著走；之後才買的、不知道哪天買的分開', async () => {
  const base = await books();
  const [day1, day2, day3, day4] = sample.days as [string, string, string, string];
  const [a, u] = ['TWSE:000031', 'UNKNOWN:000031'];
  const of = { account: SAMPLE_ACCOUNT, kind: 'cash', direction: 'long' } as const;
  const lot = (openDay: string) => ({ tradeId: null, openDay, openPrice: 10, quantity: 1000, fee: 0 });
  const sold = (instrument: string, id: string, closeDay: string, openDay: string | null) => ({ ...of, instrument, id, closeDay, price: 11, quantity: 1000, pnl: 1000, closeCost: 0, lots: openDay === null ? null : [{ ...lot(openDay), tax: 0, interest: 0, borrowFee: 0, dividendInPnl: 0 }] });
  const ids = (last: string | null, more: Partial<TradingFacts> = {}) => {
    const facts: TradingFacts = { ...base, feePlans: [], marks: [{ instrument: u, mark: 'long' }], received: [{ account: SAMPLE_ACCOUNT, instrument: u, day: day1, amount: 5 }], realized: [sold(a, 'r', day2, day1), sold(u, 's', day4, last)], openLots: [], positionDays: [], ...more };
    const same = sameInstrument(facts, lastSeen(facts));
    return [same.realized.map((r) => r.instrument), same.marks.map((m) => `${m.instrument}${m.mark === 'long' ? '' : ` ${m.mark}`}`), same.received.map((r) => r.instrument)];
  };
  for (const openDay of [day1, day2]) assert.deepEqual(ids(openDay), [[a, a], [a], [a]], openDay);
  for (const openDay of [day3, null]) assert.deepEqual(ids(openDay), [[a, u], [u, a], [a]], `${openDay}：分開的，一個代號一個標記；收錢那天還認得出市場`);
  const split = (more: Partial<TradingFacts>) => ids(day3, more);
  const mark = (instrument: string, mark: 'long' | 'trade') => ({ instrument, mark });
  assert.deepEqual([split({ marks: [mark(a, 'long')] })[1], split({ marks: [mark(a, 'long'), mark(u, 'trade')] })[1], split({ marks: [mark('US:000031', 'long')] })[1], split({ marks: [mark('TWSE:000041', 'long')] })[1]], [[a, u], [a, `${u} trade`], ['US:000031'], ['TWSE:000041']]);
  assert.deepEqual([day2, day3].map((day) => split({ received: [{ account: SAMPLE_ACCOUNT, instrument: u, day, amount: 5 }] })[2]), [[a], [u]]);
  const bare = { account: SAMPLE_ACCOUNT, instrument: u, kind: 'cash', direction: 'long', day: day4, quantity: 1000, averagePrice: 10, unrealized: 0 } as const;
  assert.deepEqual(ids(day1, { positionDays: [{ ...bare, lots: false }] })[0], [a, u]);
  assert.deepEqual(ids(day1, { positionDays: [{ ...bare, lots: true }], openLots: [{ ...of, instrument: u, asOf: day4, ...lot(day1) }] })[0], [a, a]);
  assert.deepEqual(ids(day1, { openLots: [{ ...of, instrument: u, asOf: day4, ...lot(day3) }] })[0], [a, u]);
});

test('每一格都接到計算套件：標記、實收、折扣、庫存、參考價、還沒查到的；好幾個帳戶都查到的那天才算', async () => {
  const facts = await books();
  const day = facts.openLots[0]!.openDay;
  const id = facts.openLots[0]!.instrument;
  const more: TradingFacts = {
    ...facts, accounts: [...facts.accounts, { account: 'other', source: 'x', at: null }], covered: [...facts.covered, ...(['positions', 'realized'] as const).map((what) => ({ account: 'other', what, day: sample.days.at(-3)!, state: 'ok' }))],
    marks: [{ instrument: id, mark: 'long' }], received: [{ account: SAMPLE_ACCOUNT, instrument: id, day, amount: 3 }], feePlans: [{ account: SAMPLE_ACCOUNT, from: day, discount: 0.5, minFee: 1, basis: 'auto' }],
  };
  const events = [{ instrument: id, day, reference: 9, cash: null }];
  const unknown = [{ instrument: id, from: day, to: day }];
  const bars = new Map([[id, [{ day, close: 9 }]]]);
  const input = buildInput(more, { days: sample.days, bars, events, unknown, index: [] }, [LAST])!;
  assert.equal(input.through, sample.days.at(-3));
  assert.deepEqual([input.marks, input.received, input.feePlans, input.positionDays, input.events, input.unknown, input.bars, input.realized, input.openLots, input.taxClass!.get(id)], [new Map([[id, 'long']]), more.received, more.feePlans, facts.positionDays, events, unknown, bars, facts.realized, facts.openLots, 'stock']);
  assert.deepEqual([booksThrough(more), booksThrough({ ...more, accounts: [...more.accounts, { account: 'new', source: 'x', at: null }] })], [{ positions: sample.days.at(-3), realized: sample.days.at(-3) }, { positions: null, realized: null }]);
});

test('庫存是分割以後的、公司行動還沒更新到那天：和那天存下的庫存對不上，標待確認', async (t) => {
  const [id, early] = ['TWSE:000021', sample.days.at(-3)!];
  const base = await books();
  const of = { account: SAMPLE_ACCOUNT, instrument: id, kind: 'cash' } as const;
  const facts = (quantity: number, openPrice: number): TradingFacts => ({
    ...base, realized: [], feePlans: [], openLots: [{ ...of, direction: 'long', tradeId: null, openDay: sample.days.at(-9)!, openPrice, quantity: 4000, asOf: LAST, fee: 0 }],
    positionDays: sample.days.slice(-9).map((day) => ({ ...of, direction: 'long', day, quantity: day <= early ? quantity : 4000, averagePrice: openPrice, unrealized: 0, lots: true })),
  });
  const dir = market(t, sample.days.slice(-9).map((day): Row => [id, day, day <= early ? 10_000 : 2500]));
  const reasons = async (quantity: number, openPrice: number) => { const got = await service(t, dir, facts(quantity, openPrice), settings(early)).status(); return [got.through, got.coarse!.map((c) => c.reason)]; };
  assert.deepEqual([await reasons(1000, 25), await reasons(4000, 100), await reasons(4000, 25)], [[early, ['eventUnknown']], [early, []], [early, ['priceFar']]]);
});

test('日子對不上、明細不齊的寫是哪一年的', async (t) => {
  const facts = await books();
  const thin = await service(t, market(t, pricesOf(facts)), { ...facts, realized: facts.realized.map((x) => (x.closeDay < '2025' ? { ...x, lots: null } : x)) }).status();
  assert.deepEqual(thin.coarse!.filter((c) => c.reason === 'lotsMissing').map((c) => [c.from, c.to]), [['2024', '2024']]);
  const r = facts.realized.find((x) => x.closeDay < '2025')!;
  const got = await service(t, market(t, pricesOf(facts)), { ...facts, realized: facts.realized.map((x) => (x === r ? { ...x, closeDay: '2024-06-01' } : x)) }).status();
  assert.deepEqual(got.coarse!.filter((c) => c.reason === 'badDay').map((c) => [c.from, c.to]), [['2024', '2024']]);
});

test('行情還沒有的那幾檔寫沒有收盤價；行情只到前幾天的，算到那天；一天都不齊的不算', async (t) => {
  const facts = await books();
  const rows = pricesOf(facts);
  const gone = rows[0]![0];
  const lacking = await service(t, market(t, rows.filter(([id]) => id !== gone)), facts).status();
  assert.deepEqual(lacking.coarse!.map((c) => [c.reason, c.instruments]), [['noPrice', 1]]);
  const early = sample.days.at(-4)!;
  const behind = await service(t, market(t, rows.filter(([, day]) => day <= early)), facts, settings(early)).status();
  assert.deepEqual([behind.through, behind.coarse], [early, []]);
  // 公司行動比日 K 晚更新的，算到公司行動那天。
  assert.equal((await service(t, market(t, rows), facts, { ...settings(), 'exchange.status': settings(early)['exchange.status']! }).status()).through, early);
  // 日 K 還沒抓過、公司行動還沒抓過、行情資料庫不在。
  const dir = market(t, rows);
  const { 'exchange.daily': daily, 'exchange.status': events } = settings();
  for (const [where, stored] of [[dir, { 'exchange.daily': daily! }], [dir, { 'exchange.status': events! }], [tempDir(t), settings()], [dir, settings('2023-12-29')]] as const) {
    const s = await service(t, where, facts, stored as Record<string, string>).status();
    assert.equal(s.state, 'notYet');
    assert.match(analysisLines(s).join('\n'), /^還沒算：還沒有一天是帳務和行情都齊的/);
  }
  assert.equal((await service(t, dir, undefined).status()).state, 'noAccounts');
  assert.equal((await service(t, dir, { ...facts, realized: [], openLots: [] }).status()).state, 'empty');
});

test('同一時間問兩次只算一次；算太久就放棄；關掉伺服器時不等它算完；出錯只說種類', async (t) => {
  const facts = await books();
  const dir = market(t, pricesOf(facts));
  const s = service(t, dir, facts);
  const [a, b] = await Promise.all([s.status(), s.status()]);
  assert.equal(a, b);
  assert.equal(s.logs.length, 1);
  const slow = service(t, dir, facts, settings(), { timeoutMs: 1 });
  await assert.rejects(slow.status(), /沒有算成（timeout）/);
  const closing = service(t, dir, facts);
  const pending = assert.rejects(closing.status(), /正在停/);
  // 等到真的在算了才關。
  while (!closing.analysis.state()?.computing) await setImmediate();
  for (let i = 0; i < 20; i++) await setImmediate();
  await closing.close();
  await pending;
  let read = (): void => {};
  const books2 = booksOf(facts, { read: () => new Promise((resolve) => { read = resolve; }) });
  const late = createAnalysis({ source: books2, storage: { getSetting: async () => undefined, getMarketMeta: async () => undefined }, dataDir: dir, indexes: () => [], log: { info() {}, warn() {}, error() {}, flush: async () => {}, close: async () => {} } });
  const waiting = assert.rejects(Promise.resolve(late.commands['analysis-status']!({})), /正在停/);
  for (let i = 0; i < 5; i++) await setImmediate();
  const stopped = late.close();
  books2.give(facts);
  read();
  await Promise.all([waiting, stopped]);
  const broken = service(t, dir, { ...facts, realized: [{ ...facts.realized[0]!, lots: 5 as never }] });
  await assert.rejects(broken.status(), (e: Error) => e.message === '沒有算成（TypeError）');
  assert.doesNotMatch(broken.logs.join(), /120\d/);
});

test('另一個市場「從那天起都不知道」的，只到還在那邊的最後一天：這個市場第一筆日 K 的前一天，沒有的話是那邊最後一筆', (t) => {
  const dir = market(t, [['TPEX:000031', '2026-01-05', 10], ['TWSE:000031', '2026-01-08', 10], ['TPEX:000032', '2026-01-06', 10]]);
  putShares(dir, { status: allShares(OLD) });
  const db = new DatabaseSync(join(dir, 'market.sqlite'), { readOnly: true });
  const got = readMarketFacts(db, ['TWSE:000031', 'TWSE:000032'], '2026-01-05', [], { ...SEEN, missing: { unread: {}, unknown: { 'TPEX:000031': '2025-12-01', 'TPEX:000032': '2025-12-01' } } });
  db.close();
  assert.deepEqual(got.unknown.filter((u) => u.from === '2025-12-01').map((u) => [u.instrument.slice(-2), u.to]), [['31', '2026-01-07'], ['32', '2026-01-06']]);
});

test('日 K 排緊了放，一根 26 個位元組；任何一檔、任何一天的最高、最低、收盤變了，行情的雜湊都會換', async (t) => {
  const facts = await books();
  const rows = pricesOf(facts);
  const { instruments, from } = traded(facts)!;
  const db = new DatabaseSync(join(market(t, rows), 'market.sqlite'), { readOnly: true });
  const { bars } = readMarketFacts(db, instruments, from, [], SEEN);
  db.close();
  for (const list of bars.values()) assert.equal(list.day.byteLength + list.values.byteLength, 26 * [...list].length);
  const at = rows.findIndex((r) => r[0] === instruments[1] && r[1] > from);
  const [id, day, close] = rows[at]!;
  const hash = (row: Row) => hashOf(market(t, rows.with(at, row)));
  const hashOf = async (dir: string, of = facts, indexes: string[] = []) => {
    const calculator = startCalculator({ facts: new TextEncoder().encode(JSON.stringify(of)).buffer as ArrayBuffer, market: join(dir, 'market.sqlite'), indexes, sources: { prices: LAST, actions: LAST, dividends: LAST }, missing: { unread: {}, unknown: {} }, busyTimeoutMs: 1000 }, { compute: 60_000, query: 1_000 }, () => {});
    const reply = await calculator.ready;
    await calculator.stop();
    assert.ok(reply.ok && reply.market);
    return reply.market;
  };
  const got = await Promise.all([hash([id, day, close]), hash([id, day, close]), hash([id, day, close, { high: close + 1 }]), hash([id, day, close, { low: close - 1 }]), hash([id, day, close + 1]), hash([id, day, close, { volume: 0 }])]);
  assert.equal(got[0], got[1]);
  assert.equal(new Set(got).size, 5);
  // 數字一樣、只是換了一天，或換成另一檔的，也是不一樣的行情。
  const next = rows.findIndex((r, i) => i > at && r[0] === id && r[2] === rows[i - 1]![2]);
  const moved = [next - 1, next].map((i) => rows.with(i, [...rows[i]!.slice(0, 3), { volume: 0 }] as unknown as Row));
  const both = await Promise.all(moved.map((list) => hashOf(market(t, list))));
  assert.notEqual(both[0], both[1]);
  // 只有一檔、大盤每天都有：交易日曆一樣，只差在是哪一天。
  const single = { ...facts, realized: facts.realized.filter((r) => r.instrument === id), openLots: facts.openLots.filter((o) => o.instrument === id) };
  const dirs = moved.map((list) => market(t, [...list.filter((r) => r[0] === id), ...sample.days.map((d): Row => ['TWSE:0000IX', d, 100])]));
  const alone = await Promise.all(dirs.map((dir) => hashOf(dir, single, ['TWSE:0000IX'])));
  assert.notEqual(alone[0], alone[1]);
  // 日 K 一樣，只是多知道一天是開市。
  assert.notEqual(await hashOf(dirs[0]!, single), alone[0]);
  // 價格沒變，公司行動補上了一筆，也要換。
  assert.notEqual(await hashOf(market(t, rows, [[id, day, close, 'dividend']])), got[0]);
  const other = (name: string) => (name === instruments[0] ? instruments[1]! : name === instruments[1] ? instruments[0]! : name);
  assert.notEqual(await hashOf(market(t, rows.map((r) => [other(r[0]), ...r.slice(1)] as unknown as Row))), got[0]);
});

test('行情怎麼讀：沒成交的那天不算收盤價；換過市場的接上以前的；價格換成元', (t) => {
  const dir = market(t, [
    ['TPEX:000021', '2025-11-05', 800], ['TPEX:000021', '2025-11-07', 900], ['TPEX:000021', '2026-01-05', 1000], ['TPEX:000021', '2026-01-06', 1100], ['TWSE:000021', '2026-01-07', 1200, { high: 1300, low: 1150 }], ['TPEX:000021', '2026-01-07', 9800], ['TPEX:000021', '2026-01-08', 9900],
    ['TWSE:000021', '2026-01-08', 1250, { volume: 0 }], ['TWSE:0000IX', '2026-01-09', 2_000_000, { volume: 0 }], ['TWSE:000022', '2025-10-01', 500],
  ], [['TPEX:000021', '2026-01-06', 1090, 'dividend'], ['TPEX:000021', '2026-01-08', 1, null], ['TWSE:000021', '2026-01-08', 1240, 'capitalReduction'], ['TWSE:000021', '2025-02-10', 900, 'dividend'], ['TWSE:000021', '2024-01-10', 900, 'dividend']]);
  putShares(dir, { status: allShares(OLD) });
  const db = new DatabaseSync(join(dir, 'market.sqlite'), { readOnly: true });
  const got = readMarketFacts(db, ['TWSE:000021', 'TWSE:000022', 'UNKNOWN:000023'], '2026-01-05', ['TWSE:0000IX'], { through: '2026-01-09', missing: { unread: { 'TWSE:000021': ['2026-01-09'], 'TPEX:000021': ['2026-01-05', '2026-01-08'], 'TWSE:000031': ['2026-01-05'] }, unknown: { 'TPEX:000021': '2025-12-01', 'TWSE:000022': '2025-12-01', 'TPEX:000022': '2025-12-02' } }, booked: new Map([['TPEX:000022', '2025-12-03']]) });
  // Windows 上開著的檔刪不掉：讀完就關，不能等 t.after（資料夾先刪）。
  db.close();
  assert.deepEqual([...got.bars].map(([id, list]) => [id, [...list]]), [['TWSE:000021', [{ day: '2025-11-07', high: 9, low: 9, close: 9 }, { day: '2026-01-05', high: 10, low: 10, close: 10 }, { day: '2026-01-06', high: 11, low: 11, close: 11 }, { day: '2026-01-07', high: 13, low: 11.5, close: 12 }]]]);
  assert.deepEqual(got.days, ['2025-11-07', '2026-01-05', '2026-01-06', '2026-01-07', '2026-01-09']);
  // 股利的表沒有這幾筆：每股多少還是不知道，參考價照公司行動。
  assert.deepEqual(got.events, [
    { instrument: 'TWSE:000021', day: '2025-02-10', reference: 9, cash: null, stock: null },
    { instrument: 'TWSE:000021', day: '2026-01-06', reference: 10.9, cash: null, stock: null },
    { instrument: 'TWSE:000021', day: '2026-01-08', reference: 12.4, cash: null, stock: null, ratio: null, refund: null },
  ]);
  // 還沒查到的：另一個市場的只到還在那邊的最後一天（日 K、公司行動、帳務寫的，取最晚的）；公司行動更新到的那天以後都是。
  const none = { from: '2026-01-10', to: '9999-12-31' };
  // 股利的表官網最早那天以前的另外看（analysis-shares.test.ts）。
  assert.deepEqual(got.unknown.filter((u) => u.from !== '0001-01-01').map(({ instrument, from, to }) => [instrument.slice(-2), from, to]), [
    ['21', '2026-01-05', '2026-01-05'], ['21', '2026-01-08', '2026-01-08'], ['21', '2025-12-01', '2026-01-08'], ['21', '2026-01-09', '2026-01-09'], ['21', none.from, none.to], ['22', '2025-12-02', '2025-12-03'], ['22', '2025-12-01', '9999-12-31'], ['22', none.from, none.to],
  ]);
});

/** 這幾檔（全部就不給）還抱著的那幾批都沒有明細：帳務把那幾天寫成 lots_missing，買進的批一批都不給。 */
const stripped = (facts: TradingFacts, only?: string): TradingFacts => {
  const gone = (id: string): boolean => only === undefined || id === only;
  const late = sample.days.slice(-3);
  return {
    ...facts, openLots: facts.openLots.filter((o) => !gone(o.instrument)), positionDays: facts.positionDays.map((p) => (gone(p.instrument) && late.includes(p.day) ? { ...p, lots: false } : p)),
    covered: facts.covered.map((c) => (c.what === 'positions' && late.includes(c.day) ? { ...c, state: 'lots_missing' } : c)),
  };
};

test('還抱著的有一檔沒有明細：那幾天照樣算查過，那一檔只有總數，其他的一樣；明細補上就換回來', async (t) => {
  const facts = await books();
  const dir = market(t, pricesOf(facts));
  const one = facts.openLots[0]!.instrument;
  const full = await service(t, dir, facts).status();
  const got = await service(t, dir, stripped(facts, one)).status();
  const rows = facts.positionDays.filter((p) => p.instrument === one && p.day === LAST);
  assert.deepEqual([got.state, got.through, got.sources.positions], ['ok', LAST, LAST]);
  assert.deepEqual(got.coarse, [{ reason: 'holdingLots', items: rows.length, unknown: 0, instruments: 1, from: '2025', to: '2025' }]);
  assert.deepEqual([got.checks!.quantity, got.checks!.totals, got.counts!.instruments, got.counts!.realized], [0, true, full.counts!.instruments, full.counts!.realized]);
  assert.match(analysisLines(got).join('\n'), /還抱著的，買進的明細還對不上（賺賠用券商的未實現；這一檔不算勝負）：\d+ 項（1 檔，2025 年）/);

  const input = (of: TradingFacts) => {
    const db = new DatabaseSync(join(dir, 'market.sqlite'), { readOnly: true });
    const { instruments, from } = traded(of)!;
    try { return buildInput(of, readMarketFacts(db, instruments, from, [], SEEN), [LAST, LAST])!; } finally { db.close(); }
  };
  const [a, b] = [analyze(input(facts)), analyze(input(stripped(facts, one)))].map((x) => x.report());
  const others = (r: typeof a) => r!.contributions.filter((c) => c.instrument !== one).map((c) => [c.instrument, Math.round(c.pnl)]).sort();
  assert.deepEqual(others(b), others(a), '別檔的一元都沒變');
  assert.equal(b!.totals.coarse.pnl, rows.reduce((n, p) => n + p.unrealized!, 0));
  assert.equal(b!.totals.brokerRealized, a!.totals.brokerRealized, '那一檔以前賣掉的照算');
  const again = await service(t, dir, { ...facts, covered: stripped(facts).covered }).status();
  assert.deepEqual([again.coarse, again.counts], [full.coarse, full.counts], '明細都有了，只是前幾天寫著不齊');
});

test('還抱著的全部沒有明細：平倉的照算；連平倉都沒有的也算得出總數，不說成什麼都沒有', async (t) => {
  const facts = await books();
  const dir = market(t, pricesOf(facts));
  const held = new Set(facts.positionDays.filter((p) => p.day === LAST).map((p) => p.instrument)).size;
  const got = await service(t, dir, stripped(facts)).status();
  assert.deepEqual([got.state, got.coarse!.map((c) => [c.reason, c.instruments]), got.counts!.openLots, got.counts!.open], ['ok', [['holdingLots', held]], 0, 0]);
  assert.ok(got.counts!.closed > 0);
  const only = await service(t, dir, { ...stripped(facts), realized: [], received: [], feePlans: [] }).status();
  assert.deepEqual([only.state, only.since !== undefined && only.since === only.through, only.coarse!.map((c) => [c.reason, c.instruments]), only.counts!.instruments], ['ok', true, [['holdingLots', held]], held]);
});

test('行情比庫存晚一天：沒有明細的用算到的那天的數字；那天還沒有的、已經賣掉的不算', async () => {
  const base = await books();
  const [early, id, gone] = [sample.days.at(-2)!, 'TWSE:000021', 'TWSE:000022'];
  const row = { account: SAMPLE_ACCOUNT, kind: 'margin', direction: 'long', averagePrice: 10, lots: false } as const;
  const facts: TradingFacts = { ...stripped({ ...base, realized: [], openLots: [] }), positionDays: [
    { ...row, instrument: id, day: early, quantity: 1000, unrealized: 1 }, { ...row, instrument: id, day: LAST, quantity: 2000, unrealized: 2 },
    { ...row, instrument: gone, day: early, quantity: 1000, unrealized: 3 }, { ...row, instrument: 'TWSE:000023', day: LAST, quantity: 1000, unrealized: 4 },
    ...[early, LAST].map((day) => ({ ...row, kind: 'cash' as const, instrument: id, day, quantity: 9000, unrealized: 9, lots: true })),
  ] };
  const given = (through: string) => buildInput(facts, { days: sample.days, bars: new Map(), events: [], unknown: [], index: [] }, [through])!.holdings!.map((h) => [h.instrument, h.quantity, h.unrealized]);
  assert.deepEqual([given(early), given(LAST)], [[[id, 1000, 1]], [[id, 2000, 2], ['TWSE:000023', 1000, 4]]]);
  assert.deepEqual(traded(facts), { instruments: [id, 'TWSE:000023'], from: LAST });

  // 兩個帳戶查到的日子不同；已實現連假日都查過；同一檔同時有融資和融券。
  const holiday = addDays(LAST, 3);
  const two: TradingFacts = {
    ...facts, accounts: [...facts.accounts, { account: 'other', source: 'x', at: null }],
    covered: [...facts.covered, { account: SAMPLE_ACCOUNT, what: 'realized', day: holiday, state: 'ok' }, { account: 'other', what: 'realized', day: early, state: 'ok' }, { account: 'other', what: 'positions', day: early, state: 'lots_missing' }, { account: 'other', what: 'positions', day: LAST, state: 'suspicious' }],
    positionDays: [...facts.positionDays, { ...row, account: 'other', instrument: 'TWSE:000024', day: early, quantity: 1, unrealized: 5 }, { ...row, account: 'other', instrument: id, day: early, quantity: 2, unrealized: 6, lots: true }, { ...row, direction: 'short', instrument: id, day: early, quantity: 3, unrealized: 7, lots: true }],
  };
  const both = buildInput(two, { days: sample.days, bars: new Map(), events: [], unknown: [], index: [] }, [LAST])!;
  assert.deepEqual([both.through, both.holdings!.map((h) => [h.account, h.instrument, h.unrealized])], [early, [[SAMPLE_ACCOUNT, id, 1], ['other', 'TWSE:000024', 5]]]);
  assert.deepEqual(booksThrough(two), { positions: early, realized: early }, '可疑的不算查到');
});

test('兩年的虛構帳務、每檔每季除息一次：融資平倉的損益有沒有含股利，兩種寫法都認得出來，總損益一樣', async () => {
  // 虛構的代號照編碼分不出稅率，換成像一般股票的。
  const facts = JSON.parse(JSON.stringify(await books()).replace(/(TWSE|TPEX):91/g, '$1:12')) as TradingFacts;
  const cash = 1.5;
  const ids = [...new Set(facts.realized.map((r) => r.instrument))];
  const exDays = sample.days.filter((_, i) => i % 60 === 30);
  const events = ids.flatMap((instrument) => exDays.map((day) => ({ instrument, day, cash })));
  const bars = new Map(Map.groupBy(pricesOf(facts), (r) => r[0]).entries().map(([id, rows]) => [id, rows.map(([, day, close]) => ({ day, close: close / 100 }))]));
  const paid = (r: TradingFacts['realized'][number]) => r.lots!.reduce((n, l) => n + exDays.filter((d) => d > l.openDay && d <= r.closeDay).length * cash * l.quantity, 0);
  const held = facts.realized.filter((r) => r.kind === 'margin' && paid(r) > 0);
  assert.ok(held.length >= 10, `${held.length}`);
  const read = (realized: TradingFacts['realized']) => { const a = analyze(buildInput({ ...facts, realized }, { days: sample.days, bars, events, unknown: [], index: [] }, [LAST])!); return [a.checks.included, a.report().totals] as const; };
  const [without, one] = read(facts.realized);
  const [included, two] = read(facts.realized.map((r) => (held.includes(r) ? { ...r, pnl: r.pnl + paid(r) } : r)));
  assert.deepEqual([without.without + without.followed, without.with, without.unknown], [held.length, 0, 0]);
  assert.deepEqual([included.with + included.followed, included.without, included.unknown], [held.length, 0, 0]);
  assert.ok(Math.abs(one.pnl - two.pnl) < held.length, `${one.pnl} ${two.pnl}`);
});

test('交易日曆：行情以前與以後的用帳務的日子補，中間沒有行情的不補', () => {
  const lot = { tradeId: null, openPrice: 1, quantity: 1, fee: 1, tax: 0, interest: 0, borrowFee: 0, dividendInPnl: 0 };
  const of = { account: 'a', instrument: 'TWSE:000021', kind: 'cash', direction: 'long' } as const;
  const facts: TradingFacts = {
    accounts: [], names: [], positionDays: [], marks: [], received: [], feePlans: [],
    realized: [{ ...of, id: 'r', closeDay: '2026-01-10', price: 1, quantity: 1, pnl: 0, closeCost: 0, lots: [{ ...lot, openDay: '2025-12-30' }] }],
    openLots: [{ ...of, tradeId: null, openDay: '2026-01-13', openPrice: 1, quantity: 1, asOf: '2026-01-14', fee: 1 }],
    covered: [{ account: 'a', what: 'positions', day: '2026-01-14', state: 'ok' }, { account: 'a', what: 'positions', day: '2026-01-15', state: 'suspicious' }, { account: 'a', what: 'positions', day: '2026-01-16', state: 'lots_missing' }, { account: 'a', what: 'realized', day: '2026-01-17', state: 'ok' }],
  };
  assert.deepEqual(calendarOf(facts, ['2026-01-05', '2026-01-12']), ['2025-12-30', '2026-01-05', '2026-01-12', '2026-01-13', '2026-01-14', '2026-01-16']);
  assert.deepEqual(traded(facts), { instruments: ['TWSE:000021'], from: '2025-12-30' });
  assert.equal(traded({ ...facts, openLots: [{ ...facts.openLots[0]!, openDay: '2025-12-29' }] })!.from, '2025-12-29');
});

test('官方的日 K 抓到哪一天：兩個市場取早的；中間有洞的算到洞以前', async () => {
  const through = (done: unknown) => dailyThrough({ getSetting: async () => (done === undefined ? undefined : JSON.stringify({ done })) });
  const week = ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09'];
  const all: string[] = [];
  for (let day = '2025-11-01'; day <= '2026-01-12'; day = addDays(day, 1)) all.push(day);
  assert.equal(await through({ TWSE: all, TPEX: all }), '2026-01-12');
  assert.equal(await through({ TWSE: all, TPEX: all.filter((d) => d !== '2026-01-12') }), '2026-01-11');
  assert.equal(await through({ TWSE: all.filter((d) => d !== '2026-01-07'), TPEX: all }), '2026-01-06');
  assert.equal(await through({ TWSE: week }), undefined);
  assert.equal(await through(undefined), undefined);
});

test('帳務只給確認過的證券帳戶：還沒確認、打不開的說原因；讀完就關、之後照樣收集得到', async (t) => {
  const s = await collectKit(t);
  assert.equal(await s.facts(), undefined);
  await collected(s, '2026-12-28');
  const facts = (await s.facts())!;
  assert.deepEqual(facts.accounts.map((a) => a.account), ['sinopac-S1']);
  assert.ok(facts.covered.length > 0);
  assert.equal((await s.status()).running, undefined);
  // 伺服器剛重開、還沒讀過帳務資料庫就問。
  await s.restart();
  const exporting = s.call('accounting-export', { dir: tempDir(t), csv: false });
  await assert.rejects(s.facts(), /正在查帳務/, '不說成還沒有帳務');
  await exporting;
  await s.idle();
  assert.ok(await s.facts());
  // 另一個帳戶有帳務，但使用者說這台沒有它。
  s.fake.accounts.push({ ...s.fake.accounts[0]!, account_id: '7654399' });
  await collected(s, '2026-12-29');
  const names = async () => (await s.facts())!.accounts.map((a) => a.account);
  assert.deepEqual(await names(), ['sinopac-S1', 'sinopac-S2']);
  await saveAccount(s.vault, 'sinopac-S2', undefined);
  assert.deepEqual(await names(), ['sinopac-S1']);
  // 換了一台、還沒確認是哪個帳戶。
  await s.vault.set('sinopac-accounting.database', 'someone-else');
  await assert.rejects(s.facts(), /accounting-confirm/);
  // 帳務檔壞了：說打不開，不說沒有。
  for (const name of readdirSync(dirname(s.dbFile)).filter((n) => n.includes('.sqlite'))) writeFileSync(join(dirname(s.dbFile), name), 'broken');
  await s.restart();
  await assert.rejects(s.facts(), /打不開/);
});
