// 交易分析在伺服器這一端（docs/tasks/trade-analysis.md 第 3 段第 2 個 PR）：真的帳務資料庫與 market.sqlite 進來，analysis-status 出去。全部是編的。
// 每一個數字怎麼算在 packages/trade-analysis 的測試；這裡看有沒有接對、少了資料時說得出是哪一種、不把代號與金額送出去。
import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { openAccounting, readTradingFacts, rebuild } from '@istock/accounting';
import type { TradingFacts } from '@istock/accounting';
import { addDays, localToMicros } from '@istock/model';
import type { Bar } from '@istock/model';
import { analyze } from '@istock/trade-analysis';
import { loadSample, makeSample, SAMPLE_ACCOUNT } from '../../../packages/accounting/src/sample.ts';
import { saveAccount } from '../src/accounting/accounts.ts';
import { buildInput, calendarOf, lastSeen, sameInstrument, traded } from '../src/analysis/input.ts';
import { readMarketFacts } from '../src/analysis/market-facts.ts';
import { createAnalysis } from '../src/analysis/service.ts';
import { analysisLines, booksThrough, summarizeAnalysis } from '../src/analysis/status.ts';
import type { AnalysisStatus } from '../src/analysis/status.ts';
import { dailyThrough } from '../src/sources/exchange.ts';
import { initMarket, marketWriter } from '../src/storage/market-db.ts';
import { tempDir } from './harness.ts';
import { collected } from './support/books-kit.ts';
import { collectKit } from './support/collect-kit.ts';

const sample = makeSample(1);
const LAST = sample.days.at(-1)!;
const SEEN = { through: '9999-12-30', missing: { unread: {}, unknown: {} }, booked: new Map<string, string>() };
let made: Promise<TradingFacts> | undefined;
/** 兩年的虛構帳務：真的存進資料庫再讀出來。虛構的代號是 91xx，照編碼會當成存託憑證、不拆稅；換成像一般股票的。 */
const books = () => (made ??= (async () => {
  const { db } = await openAccounting(':memory:', { now: () => 1 });
  loadSample(db, sample);
  rebuild(db);
  const facts = readTradingFacts(db, [SAMPLE_ACCOUNT]);
  db.close();
  return JSON.parse(JSON.stringify(facts).replace(/(TWSE|TPEX):91/g, '$1:12')) as TradingFacts;
})());

type Row = [id: string, day: string, close: number, more?: { volume?: number; high?: number; low?: number }];
const barOf = ([instrument, day, close, more]: Row): Bar => {
  const start = localToMicros(instrument.slice(0, instrument.indexOf(':')), day);
  return { type: 'bar', v: 0, instrument, source: 'exchange', interval: '1d', start, ts: start, tradingDay: day, open: close, high: more?.high ?? close, low: more?.low ?? close, close, volume: more?.volume ?? 1000, final: true } as Bar;
};
/** 收盤價是分。actions：哪一檔、哪一天、參考價、哪一種。 */
function market(t: TestContext, rows: readonly Row[], actions: readonly [string, string, number, string | null][] = []): string {
  const dir = tempDir(t);
  const db = new DatabaseSync(join(dir, 'market.sqlite'));
  initMarket(db);
  marketWriter(db).writeBars(rows.map((r) => ({ table: 'bar', bar: barOf(r) })));
  for (const [id, day, reference, kind] of actions) db.prepare('INSERT INTO corporate_action (instrument, trading_day, prev_close, reference_price, kind, source, ts) VALUES (?, ?, ?, ?, ?, ?, 0)').run(id, day, reference, reference, kind, 'exchange');
  db.close();
  return dir;
}
/** 每一檔每天都有收盤價：那天有成交的照成交價，沒有的沿用。 */
function pricesOf(facts: TradingFacts): Row[] {
  const seen = new Map<string, number>();
  for (const r of facts.realized) { seen.set(`${r.instrument}|${r.closeDay}`, r.price); for (const l of r.lots ?? []) seen.set(`${r.instrument}|${l.openDay}`, l.openPrice); }
  for (const o of facts.openLots) seen.set(`${o.instrument}|${o.openDay}`, o.openPrice);
  return traded(facts)!.instruments.flatMap((id) => { let price = 30; return sample.days.map((day): Row => { price = seen.get(`${id}|${day}`) ?? price; return [id, day, Math.round(price * 100)]; }); });
}
const settings = (through = LAST) => {
  const done: string[] = [];
  for (let day = addDays(through, -60); day <= through; day = addDays(day, 1)) done.push(day);
  return { 'exchange.daily': JSON.stringify({ done: { TWSE: done, TPEX: done } }), 'exchange.status': JSON.stringify({ eventsThrough: through, eventsAt: localToMicros('TWSE', through, 19) }) } as Record<string, string>;
};
function service(t: TestContext, dataDir: string, facts: TradingFacts | undefined, stored = settings(), more: { timeoutMs?: number } = {}) {
  const logs: string[] = [];
  const write = (event: string, fields?: unknown) => { logs.push(JSON.stringify([event, fields])); };
  const analysis = createAnalysis({
    source: { facts: async () => facts && new TextEncoder().encode(JSON.stringify(facts)).buffer as ArrayBuffer }, storage: { getSetting: async (key) => stored[key] }, dataDir, indexes: () => ['TWSE:0000IX'],
    log: { info: write, warn: write, error: write, flush: async () => {}, close: async () => {} }, ...more,
  });
  t.after(() => analysis.close());
  return { logs, status: () => analysis.commands['analysis-status']!({}) as Promise<AnalysisStatus>, close: () => analysis.close() };
}

test('兩年的虛構帳務從頭跑到尾：每一段都算得出來，已實現和券商記的一樣，股數和每天的庫存一樣；印出來的沒有代號與金額', async (t) => {
  const facts = await books();
  const dir = market(t, pricesOf(facts));
  const s = service(t, dir, facts);
  const got = await s.status();
  assert.deepEqual([got.state, got.through, got.since, got.coarse], ['ok', LAST, traded(facts)!.from, []]);
  assert.deepEqual([got.counts!.realized, got.counts!.openLots, got.counts!.instruments], [facts.realized.length, facts.openLots.length, 8]);
  // 編的價格會跳；虛構的券商連融資的當沖都減半課稅，那幾筆照真的稅率拆不出來。
  const odd = facts.realized.filter((r) => r.kind === 'margin' && r.lots!.some((l) => l.openDay === r.closeDay)).length;
  assert.deepEqual({ ...got.checks, jumps: 0 }, { quantity: 0, jumps: 0, unsplit: odd, unmatchedReceived: 0, totals: true, plansUnknown: 0, suggestLong: 0 });
  assert.ok(got.cost!.seconds > 0 && got.cost!.seconds < 60);
  const text = analysisLines(got).join('\n');
  assert.match(text, /^算到 2025-12-31，從 2024-01-\d\d 起\n日 K 更新到 2025-12-31｜公司行動更新到 2025-12-31\n帳務的庫存查到 2025-12-31｜已實現查到 2025-12-31\n/);
  assert.match(text, /每一段都算得出每天的部位\n每天加起來和總數一樣/);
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
    positionDays: days.map((day, i) => ({ account: SAMPLE_ACCOUNT, instrument: i < 4 ? a : b, kind: 'cash', day, quantity: i < 2 ? 2000 : 1000 })),
  };
  assert.deepEqual([...lastSeen({ ...facts, openLots: [] })], [[a, days[3]], [b, LAST]]);
  const same = sameInstrument(facts, lastSeen(facts));
  assert.deepEqual([...new Set([...same.realized, ...same.openLots, ...same.positionDays, ...same.received].map((r) => r.instrument))], [b]);
  assert.deepEqual(same.marks, [{ instrument: b, mark: 'long' }, { instrument: 'TPEX:000031', mark: 'trade' }]);
  assert.deepEqual(sameInstrument({ ...facts, marks: [{ instrument: a, mark: 'long' }, { instrument: b, mark: 'trade' }] }, lastSeen(facts)).marks, [{ instrument: b, mark: 'trade' }], '兩邊都標過：留現在的');
  const rows = days.map((day, i): Row => [i < 4 ? a : b, day, 1000]);
  const got = await service(t, market(t, rows), { ...facts, marks: [], received: [] }).status();
  assert.deepEqual([got.counts!.closed, got.counts!.open, got.counts!.instruments, got.checks!.quantity, got.coarse], [0, 1, 1, 0, []]);
  // 日 K 全寫在新的市場底下（以前匯入的）：舊的市場沒存成的公司行動照樣看得到。
  const moved = await service(t, market(t, days.map((day): Row => [b, day, 1000])), { ...facts, marks: [], received: [] }, { ...settings(), 'exchange.eventsUnknown': JSON.stringify({ [a]: days[1] }) }).status();
  assert.deepEqual(moved.coarse!.map((c) => [c.reason, c.instruments]), [['eventUnknown', 1]]);
});

test('每一格都接到計算套件：標記、實收、折扣、庫存、參考價、還沒查到的；好幾個帳戶都查到的那天才算', async () => {
  const facts = await books();
  const day = facts.openLots[0]!.openDay;
  const id = facts.openLots[0]!.instrument;
  const more: TradingFacts = {
    ...facts, accounts: [...facts.accounts, { account: 'other', source: 'x' }], covered: [...facts.covered, ...(['positions', 'realized'] as const).map((what) => ({ account: 'other', what, day: sample.days.at(-3)!, state: 'ok' }))],
    marks: [{ instrument: id, mark: 'long' }], received: [{ account: SAMPLE_ACCOUNT, instrument: id, day, amount: 3 }], feePlans: [{ account: SAMPLE_ACCOUNT, from: day, discount: 0.5, minFee: 1, basis: 'auto' }],
  };
  const events = [{ instrument: id, day, reference: 9, cash: null }];
  const unknown = [{ instrument: id, from: day, to: day }];
  const bars = new Map([[id, [{ day, close: 9 }]]]);
  const input = buildInput(more, { days: sample.days, bars, events, unknown }, [LAST])!;
  assert.equal(input.through, sample.days.at(-3));
  assert.deepEqual([input.marks, input.received, input.feePlans, input.positionDays, input.events, input.unknown, input.bars, input.realized, input.openLots, input.taxClass!.get(id)], [new Map([[id, 'long']]), more.received, more.feePlans, facts.positionDays, events, unknown, bars, facts.realized, facts.openLots, 'stock']);
  assert.deepEqual([booksThrough(more), booksThrough({ ...more, accounts: [...more.accounts, { account: 'new', source: 'x' }] })], [{ positions: sample.days.at(-3), realized: sample.days.at(-3) }, { positions: null, realized: null }]);
});

test('庫存是分割以後的、公司行動還沒更新到那天：和那天存下的庫存對不上，標待確認', async (t) => {
  const [id, early] = ['TWSE:000021', sample.days.at(-3)!];
  const base = await books();
  const of = { account: SAMPLE_ACCOUNT, instrument: id, kind: 'cash' } as const;
  const facts = (quantity: number): TradingFacts => ({
    ...base, realized: [], feePlans: [], openLots: [{ ...of, direction: 'long', tradeId: null, openDay: sample.days.at(-9)!, openPrice: 25, quantity: 4000, asOf: LAST, fee: 0 }],
    positionDays: sample.days.slice(-9).map((day) => ({ ...of, day, quantity: day <= early ? quantity : 4000 })),
  });
  const dir = market(t, sample.days.slice(-9).map((day): Row => [id, day, day <= early ? 10_000 : 2500]));
  const reasons = async (quantity: number) => { const got = await service(t, dir, facts(quantity), settings(early)).status(); return [got.through, got.coarse!.map((c) => c.reason)]; };
  assert.deepEqual([await reasons(1000), await reasons(4000)], [[early, ['eventUnknown']], [early, []]]);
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
  const pending = assert.rejects(closing.status(), /沒有算成（exited）/);
  // 等到真的在算了才關。
  for (let i = 0; i < 5; i++) await setImmediate();
  await closing.close();
  await pending;
  let give = (_: ArrayBuffer | undefined): void => {};
  const late = createAnalysis({ source: { facts: () => new Promise((resolve) => { give = resolve; }) }, storage: { getSetting: async () => undefined }, dataDir: dir, indexes: () => [], log: { info() {}, warn() {}, error() {}, flush: async () => {}, close: async () => {} } });
  const waiting = assert.rejects(Promise.resolve(late.commands['analysis-status']!({})), /正在停/);
  for (let i = 0; i < 5; i++) await setImmediate();
  const stopped = late.close();
  give(new TextEncoder().encode(JSON.stringify(facts)).buffer as ArrayBuffer);
  await Promise.all([waiting, stopped]);
  const broken = service(t, dir, { ...facts, realized: [{ ...facts.realized[0]!, lots: 5 as never }] });
  await assert.rejects(broken.status(), (e: Error) => e.message === '沒有算成（TypeError）');
  assert.doesNotMatch(broken.logs.join(), /120\d/);
});

test('行情怎麼讀：沒成交的那天不算收盤價；換過市場的接上以前的；價格換成元', (t) => {
  const dir = market(t, [
    ['TPEX:000021', '2025-11-05', 800], ['TPEX:000021', '2025-11-07', 900], ['TPEX:000021', '2026-01-05', 1000], ['TPEX:000021', '2026-01-06', 1100], ['TWSE:000021', '2026-01-07', 1200, { high: 1300, low: 1150 }], ['TPEX:000021', '2026-01-08', 9900],
    ['TWSE:000021', '2026-01-08', 1250, { volume: 0 }], ['TWSE:0000IX', '2026-01-09', 2_000_000, { volume: 0 }], ['TWSE:000022', '2025-10-01', 500],
  ], [['TPEX:000021', '2026-01-06', 1090, 'dividend'], ['TPEX:000021', '2026-01-08', 1, null], ['TWSE:000021', '2026-01-08', 1240, 'capitalReduction'], ['TWSE:000021', '2025-02-10', 900, 'dividend'], ['TWSE:000021', '2024-01-10', 900, 'dividend']]);
  const db = new DatabaseSync(join(dir, 'market.sqlite'), { readOnly: true });
  const got = readMarketFacts(db, ['TWSE:000021', 'TWSE:000022', 'UNKNOWN:000023'], '2026-01-05', ['TWSE:0000IX'], { through: '2026-01-09', missing: { unread: { 'TWSE:000021': ['2026-01-09'], 'TPEX:000021': ['2026-01-05', '2026-01-08'], 'TWSE:000031': ['2026-01-05'] }, unknown: { 'TPEX:000021': '2025-12-01', 'TWSE:000022': '2025-12-01', 'TPEX:000022': '2025-12-02' } }, booked: new Map([['TPEX:000022', '2025-12-03']]) });
  // Windows 上開著的檔刪不掉：讀完就關，不能等 t.after（資料夾先刪）。
  db.close();
  assert.deepEqual([...got.bars], [['TWSE:000021', [{ day: '2025-11-07', high: 9, low: 9, close: 9 }, { day: '2026-01-05', high: 10, low: 10, close: 10 }, { day: '2026-01-06', high: 11, low: 11, close: 11 }, { day: '2026-01-07', high: 13, low: 11.5, close: 12 }]]]);
  assert.deepEqual(got.days, ['2025-11-07', '2026-01-05', '2026-01-06', '2026-01-07', '2026-01-09']);
  assert.deepEqual(got.events, [
    { instrument: 'TWSE:000021', day: '2026-01-06', reference: 10.9, cash: null, stock: null },
    { instrument: 'TWSE:000021', day: '2026-01-08', reference: 0.01, cash: null, stock: null, ratio: null, refund: null },
    { instrument: 'TWSE:000021', day: '2025-02-10', reference: 9, cash: null, stock: null },
    { instrument: 'TWSE:000021', day: '2026-01-08', reference: 12.4, ratio: null, refund: null },
  ]);
  // 還沒查到的：另一個市場的只到還在那邊的最後一天（日 K、公司行動、帳務寫的，取最晚的）；公司行動更新到的那天以後都是。
  const none = { from: '2026-01-10', to: '9999-12-31' };
  assert.deepEqual(got.unknown.map(({ instrument, from, to }) => [instrument.slice(-2), from, to]), [
    ['21', '2026-01-05', '2026-01-05'], ['21', '2026-01-08', '2026-01-08'], ['21', '2025-12-01', '2026-01-08'], ['21', '2026-01-09', '2026-01-09'], ['21', none.from, none.to], ['22', '2025-12-02', '2025-12-03'], ['22', '2025-12-01', '9999-12-31'], ['22', none.from, none.to],
  ]);
});

test('交易日曆：行情以前與以後的用帳務的日子補，中間沒有行情的不補', () => {
  const lot = { tradeId: null, openPrice: 1, quantity: 1, fee: 1, tax: 0, interest: 0, borrowFee: 0, dividendInPnl: 0 };
  const of = { account: 'a', instrument: 'TWSE:000021', kind: 'cash', direction: 'long' } as const;
  const facts: TradingFacts = {
    accounts: [], positionDays: [], marks: [], received: [], feePlans: [],
    realized: [{ ...of, id: 'r', closeDay: '2026-01-10', price: 1, quantity: 1, pnl: 0, closeCost: 0, lots: [{ ...lot, openDay: '2025-12-30' }] }],
    openLots: [{ ...of, tradeId: null, openDay: '2026-01-13', openPrice: 1, quantity: 1, asOf: '2026-01-14', fee: 1 }],
    covered: [{ account: 'a', what: 'positions', day: '2026-01-14', state: 'ok' }, { account: 'a', what: 'positions', day: '2026-01-15', state: 'suspicious' }, { account: 'a', what: 'realized', day: '2026-01-17', state: 'ok' }],
  };
  assert.deepEqual(calendarOf(facts, ['2026-01-05', '2026-01-12']), ['2025-12-30', '2026-01-05', '2026-01-12', '2026-01-13', '2026-01-14']);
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
  const facts = JSON.parse(new TextDecoder().decode((await s.facts())!)) as TradingFacts;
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
  const names = async () => (JSON.parse(new TextDecoder().decode((await s.facts())!)) as TradingFacts).accounts.map((a) => a.account);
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
