// 補下市股票的日 K（docs/tasks/twse-tpex-adapter.md 3.12）：抓過的那幾天再看一次，只寫下市的；新的資料庫一次就收齊；白天與收帳務的時候不跑，關機後接得下去。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { Instrument, InstrumentId } from '@istock/sdk';
import { addDays, localToMicros, weekday } from '@istock/sdk';
import { instrumentsOn, quiet } from '../src/sources/delisted-bars.ts';
import { exchangeCommands } from '../src/sources/exchange.ts';
import type { CommandHost } from '../src/server.ts';
import { openTestStorage, tempDir } from './harness.ts';

const inst = (symbol: string) => ({ type: 'instrument', v: 0, ts: 0, instrument: `TWSE:${symbol}` as InstrumentId, symbol, venue: 'TWSE', name: symbol, kind: 'stock', currency: 'TWD', priceDecimals: 2, lotSize: 1000, tickRule: 'TW' }) as Instrument;
const clockAt = (day: string, hour: number, minute = 0) => localToMicros('TWSE', day, hour, minute);
type Site = { running: boolean; left: number; days: number; bars: number; stopped: string | null };
type Status = { running: boolean; delistedBars: { TWSE: Site; TPEX: Site } | null };
const left = (s: Status) => [s.delistedBars!.TWSE.left, s.delistedBars!.TPEX.left];
const fields = ['證券代號', '成交股數', '成交金額', '開盤價', '最高價', '最低價', '收盤價'];
/** 000066 在 12-04 下市，12-04 起代號給了別家；000077 是上櫃的，很早就下櫃。12-07 休市。 */
const GONE = { twse: [['000066', '虛構六', '115/12/04']], tpex: [['000077', '虛構七', '115-12-02']] };
const DAYS = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'];
/** 抓過的：上面那四天，和之後每個平日（沒有資料）。2027-01-03～01-05 滿 30 天的剛好是上面那四天。 */
const DONE = [...DAYS, ...Array.from({ length: 30 }, (_, i) => addDays('2026-12-07', i)).filter((d) => ![0, 6].includes(weekday(d)) && d <= '2027-01-04')];
/** 等一件事，等不到就失敗。 */
const until = async (ok: () => boolean) => { for (let i = 0; !ok(); i++) { assert.ok(i < 2000, '等不到'); await new Promise((r) => setTimeout(r, 2)); } };

async function setup(t: TestContext, clock: { now: number }, options: { done?: string[]; delisted?: boolean; /** false：清單還沒列出 000066。 */ gone?: { now: boolean } } = {}) {
  const storage = await openTestStorage({ dir: tempDir(t) });
  const site = { down: '', gate: undefined as Promise<void> | undefined, urls: [] as string[] };
  const fetch = async (url: string) => {
    site.urls.push(url);
    const json = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body) });
    const quotes = /(MI_INDEX|dailyQuotes)/.exec(url)?.[1];
    if (quotes && site.down === quotes) return { status: 500, text: async () => '' };
    if (quotes) await site.gate;
    const day = /date=(\d{4})(?:%2F)?(\d{2})(?:%2F)?(\d{2})/.exec(url)?.slice(1).join('-') ?? '';
    const data = (codes: string[]) => codes.map((code) => [code, '1000', '96000', '96.00', '97.00', '95.00', '96.50']);
    if (url.includes('suspendListing')) return options.delisted === false ? { status: 500, text: async () => '' } : json((options.gone?.now === false ? [['000099', '虛構九', '100/01/01']] : GONE.twse).map(([Code, Company, DelistingDate]) => ({ Code, Company, DelistingDate })));
    if (url.includes('deListed')) return json({ stat: 'ok', tables: [{ fields: ['股票代號', '公司名稱', '終止上櫃日期'], data: GONE.tpex, totalCount: 1 }] });
    if (quotes && DAYS.includes(day)) return json({ stat: 'OK', tables: [{ fields, data: data(quotes === 'MI_INDEX' ? ['000055', '000066', '000088'] : ['000077']) }] });
    return json(url.includes('twse') ? { stat: '很抱歉，沒有符合條件的資料!' } : { tables: [{ data: [] }] });
  };
  const done = options.done;
  if (done) await storage.setSetting('exchange.daily', JSON.stringify({ done: { TWSE: done, TPEX: done }, reachedStart: { TWSE: done[0], TPEX: done[0] } }));
  const logs: string[] = [];
  const open = () => {
    const hooks: (() => Promise<void> | void)[] = [];
    let tick = () => {};
    const log = { info: (e: string, d?: object) => logs.push(e + JSON.stringify(d)), warn: (e: string, d?: object) => logs.push(e + JSON.stringify(d)) };
    const host = { dataDir: '', storage, core: { instrumentList: () => [inst('000055')] }, log, onStop: (fn: () => void) => { hooks.push(fn); } } as unknown as CommandHost;
    const commands = exchangeCommands(host, { client: { now: () => 0, sleep: async () => {}, fetch }, systemNow: () => clock.now, setTimer: (fn) => { tick = fn; return 1; }, clearTimer: () => {} });
    const status = async () => await commands['exchange-status']!({}) as Status;
    return {
      commands, status, stop: async () => { for (const h of hooks) await h(); },
      /** 叫一次定時檢查，等它開始的都做完。 */
      tick: async () => { tick(); for (let i = 0; i < 400; i++) { await new Promise((r) => setTimeout(r, 3)); const s = await status(); if (i > 3 && !s.running && !s.delistedBars?.TWSE.running && !s.delistedBars?.TPEX.running) return s; } throw new Error('還沒做完'); },
      start: () => tick(),
    };
  };
  const bars = async () => { const out: string[] = []; for (const id of ['TWSE:000055', 'TWSE:000066', 'TWSE:000077', 'TWSE:000088', 'TPEX:000066', 'TPEX:000077']) out.push(...(await storage.readBars({ instrument: id as InstrumentId, interval: '1d', from: 0, to: Number.MAX_SAFE_INTEGER })).bars.map((b) => `${id} ${b.tradingDay.slice(5)} ${b.close}`)); return out; };
  const quotes = () => site.urls.filter((u) => /MI_INDEX|dailyQuotes/.test(u)).length;
  return { storage, site, open, bars, quotes, logs };
}
const PAST = ['TWSE:000066 12-01 9650', 'TWSE:000066 12-02 9650', 'TWSE:000066 12-03 9650', 'TPEX:000077 12-01 9650'];

test('什麼時候可以補：平日 08:00～18:00、20:00～21:30 不行，週末整天可以', () => {
  const on = (day: string, times: [number, number][]) => times.map(([h, m]) => quiet(clockAt(day, h, m)));
  assert.deepEqual(on('2026-12-04', [[0, 0], [7, 59], [8, 0], [12, 0], [17, 59], [18, 0], [19, 59], [20, 0], [21, 29], [21, 30]]), [true, true, false, false, false, true, true, false, false, true]);
  assert.deepEqual([...on('2026-12-05', [[10, 0], [20, 30]]), ...on('2026-12-06', [[10, 0]]), ...on('2026-12-07', [[10, 0]])], [true, true, true, false]);
});

test('認代號：現在買賣得到的先認；下市那天起不認，市場不對也不認', () => {
  const list = new Map([['000055', [{ venue: 'TWSE' as const, name: '甲', until: '2010-01-04' }]], ['000066', [{ venue: 'TWSE' as const, name: '乙', until: '2026-12-04' }]]]);
  const all = instrumentsOn([inst('000055')], list);
  assert.deepEqual([all('TWSE', '000055', '2009-01-05')?.name, all('TWSE', '000066', '2026-12-03')?.instrument, all('TWSE', '000066', '2026-12-04'), all('TPEX', '000066', '2026-12-03')], ['000055', 'TWSE:000066', undefined, undefined]);
  const gone = instrumentsOn([inst('000055')], list, 'gone');
  assert.deepEqual([gone('TWSE', '000055', '2009-01-05'), gone('TWSE', '000066', '2026-12-03')?.priceDecimals, instrumentsOn([], undefined)('TWSE', '000066', '2026-12-03')], [undefined, 2, undefined]);
});

test('抓過日 K、剛更新到會認下市股票的：不等 18:00 就先拿清單（避開盤中），再把抓過的看一次；只寫下市的，請求不帶代號，做完不再問', async (t) => {
  const clock = { now: clockAt('2027-01-04', 10) };
  const s = await setup(t, clock, { done: DONE });
  await s.storage.setSetting('exchange.status', JSON.stringify({ lastResult: 'ok', lastRunAt: clockAt('2027-01-03', 19), lastSuccessAt: clockAt('2027-01-03', 19), eventsThrough: '2027-01-03' }));
  const app = s.open();
  await app.tick();
  assert.equal(s.site.urls.length, 0);
  clock.now = clockAt('2027-01-04', 7);
  assert.deepEqual([left(await app.tick()), s.quotes()], [[4, 4], 0], '先把當天的做完');
  assert.deepEqual([left(await app.tick()), await s.bars(), s.quotes()], [[0, 0], PAST, 8]);
  assert.doesNotMatch(s.site.urls.join(' '), /0000\d\d/);
  assert.doesNotMatch(s.logs.join(' '), /0000\d\d/);
  assert.match(s.site.urls.filter((u) => u.includes('MI_INDEX'))[0]!, /20261204/, '從最近的往回');
  const done = await app.tick();
  assert.deepEqual([s.quotes(), done.delistedBars!.TWSE], [8, { running: false, left: 0, days: 4, bars: 3, stopped: null }]);
  assert.deepEqual(Object.keys(await app.commands['exchange-status']!({ brief: true }) as object), ['running', 'last'], '別的工作只問忙不忙');
});

test('新的資料庫：補日 K 的時候連下市的一起收，不用再看第二次；還沒拿到清單的時候抓的，之後補看', async (t) => {
  const clock = { now: clockAt('2027-01-04', 19) };
  const s = await setup(t, clock);
  const done = await s.open().tick();
  assert.ok((await s.bars()).includes('TWSE:000055 12-04 9650'));
  assert.deepEqual([(await s.bars()).filter((b) => !b.startsWith('TWSE:000055')), left(done)], [PAST, [0, 0]]);
  const options = { delisted: false };
  const late = await setup(t, clock, options);
  const app = late.open();
  assert.equal((await app.tick()).delistedBars, null);
  await app.tick();
  assert.equal((await late.bars()).length, 4);
  options.delisted = true;
  clock.now = clockAt('2027-01-05', 19);
  assert.ok(left(await app.tick())[0]! > 60);
  assert.equal(left(await app.tick())[0], 0);
  assert.deepEqual((await late.bars()).filter((b) => !b.startsWith('TWSE:000055')), PAST);
});

test('剛下市、官方的清單還沒列出來就抓過的那幾天：滿 30 天再看一次，不會漏', async (t) => {
  const clock = { now: clockAt('2026-12-04', 19) };
  const gone = { now: false };
  const s = await setup(t, clock, { done: ['2026-11-30'], gone });
  const app = s.open();
  await app.tick();
  assert.deepEqual((await s.bars()).filter((b) => b.startsWith('TWSE:000066')), []);
  gone.now = true;
  clock.now = clockAt('2026-12-07', 19);
  await app.tick();
  assert.equal(left(await app.tick())[0], 0);
  clock.now = clockAt('2027-01-03', 19);
  await app.tick();
  assert.deepEqual([left(await app.tick())[0], (await s.bars()).filter((b) => b.startsWith('TWSE:000066'))], [0, PAST.slice(0, 3)]);
});

test('很久沒開、開機那次下市清單剛好沒拿到：沿用上一份，那幾天不算看過，拿到了再補', async (t) => {
  const clock = { now: clockAt('2026-11-30', 19) };
  const options = { done: ['2026-11-30'], gone: { now: false }, delisted: true };
  const s = await setup(t, clock, options);
  const app = s.open();
  await app.tick();
  options.delisted = false;
  clock.now = clockAt('2027-01-20', 19);
  await app.tick();
  const asked = s.quotes();
  assert.ok(left(await app.tick())[0]! > 4);
  assert.equal(s.quotes(), asked, '清單是舊的，先不補');
  Object.assign(options, { delisted: true, gone: { now: true } });
  clock.now = clockAt('2027-01-21', 19);
  await app.tick();
  assert.deepEqual([left(await app.tick())[0], (await s.bars()).filter((b) => b.startsWith('TWSE:000066'))], [0, PAST.slice(0, 3)]);
});

test('不能補的時間不開始，補到一半到了也停；關機記得看到哪天，重開接著看', async (t) => {
  const clock = { now: clockAt('2027-01-04', 19) };
  const s = await setup(t, clock, { done: DONE });
  const app = s.open();
  await app.tick();
  const base = s.quotes();
  clock.now = clockAt('2027-01-04', 20, 30);
  assert.deepEqual([left(await app.tick()), s.quotes(), s.logs.filter((l) => l.startsWith('exchange.delisted-bars'))], [[4, 4], base, []]);
  clock.now = clockAt('2027-01-04', 22);
  let release = () => {};
  s.site.gate = new Promise((r) => { release = r; });
  app.start();
  await until(() => s.quotes() >= base + 2);
  app.start();
  await new Promise((r) => setTimeout(r, 30));
  clock.now = clockAt('2027-01-05', 9);
  release();
  assert.deepEqual([left(await app.tick()), s.quotes()], [[3, 3], base + 2], '手上那一天做完就停');
  clock.now = clockAt('2027-01-05', 3);
  s.site.gate = new Promise((r) => { release = r; });
  app.start();
  await until(() => s.quotes() >= base + 4);
  const closing = app.stop();
  release();
  await closing;
  assert.equal(s.quotes(), base + 4);
  assert.deepEqual(left(await s.open().status()), [2, 2]);
});

test('一個網站回錯誤、寫不進去：另一個照補，那一個隔一小時再試；每天的資料要跑時讓開', async (t) => {
  const clock = { now: clockAt('2027-01-04', 19) };
  const s = await setup(t, clock, { done: DONE });
  const app = s.open();
  await app.tick();
  s.site.down = 'MI_INDEX';
  clock.now = clockAt('2027-01-05', 1);
  const blocked = await app.tick();
  assert.deepEqual([left(blocked), blocked.delistedBars!.TWSE.stopped, blocked.delistedBars!.TPEX.stopped], [[4, 0], 'network', null]);
  s.site.down = '';
  const asked = s.quotes();
  clock.now = clockAt('2027-01-05', 1, 59);
  await app.tick();
  assert.equal(s.quotes(), asked);
  const fresh = s.open();
  let release = () => {};
  s.site.gate = new Promise((r) => { release = r; });
  clock.now = clockAt('2027-01-05', 2);
  fresh.start();
  await until(() => s.quotes() > asked);
  assert.deepEqual(await fresh.commands['exchange-sync']!({}), { result: 'started' });
  release();
  assert.equal(left(await fresh.tick())[0], 3);
  const write = s.storage.importDailyBars;
  s.storage.importDailyBars = async () => { throw new Error('寫不進去'); };
  const broken = s.open();
  const before = s.quotes();
  assert.equal(left(await broken.tick())[0], 3);
  s.storage.importDailyBars = write;
  await broken.tick();
  assert.equal(s.quotes(), before + 1);
  clock.now += 3_600_000_000;
  assert.equal(left(await broken.tick())[0], 0);
});

test('每天的資料沒抓成、在等重試：不先去問同一個網站，不然被擋的話要等更久', async (t) => {
  const clock = { now: clockAt('2027-01-03', 19) };
  const s = await setup(t, clock, { done: DONE.slice(0, -1) });
  const app = s.open();
  await app.tick();
  s.site.down = 'MI_INDEX';
  clock.now = clockAt('2027-01-04', 21, 40);
  await app.tick();
  const asked = s.quotes();
  clock.now = clockAt('2027-01-04', 21, 50);
  await app.tick();
  assert.equal(s.quotes(), asked);
});
