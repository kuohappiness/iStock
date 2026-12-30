// 美股多年的日 K、配息與分割接進伺服器（docs/tasks/us-stocks.md 第 4 段）：什麼時候查、先後、額度的帳、金鑰與各種失敗、
// 寫進資料庫的先後、告訴裝置的原因、核對的指令。用真的儲存，假的網站（回應與價格都是自編的）。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { FetchLike } from '@istock/adapter-tiingo';
import type { Bar, Instrument, InstrumentId, TradingDay } from '@istock/sdk';
import { addDays, adjustDailyBars, localTextToMicros, localToMicros } from '@istock/sdk';
import type { AdminCommand } from '../src/admin/channel.ts';
import { createCalendar, holidayTables } from '../src/core/calendar.ts';
import type { CommandHost, DailyHistoryOf } from '../src/server.ts';
import { TIINGO_KEY, TIINGO_LIMITS, TIINGO_META, tiingoHistory } from '../src/sources/tiingo.ts';
import type { TiingoEntry, TiingoStatus } from '../src/sources/tiingo.ts';
import type { TiingoCheck } from '../src/sources/tiingo-check.ts';
import { tiingoCheckLines, tiingoStatusLines } from '../src/sources/tiingo-report.ts';
import { openTestStorage, tempDir } from './harness.ts';

const KEY = 'fake-key-for-test'; // leak-ok: 測試用的假字串
const A = 'US:AAA', B = 'US:BBB', C = 'US:CCC', TW = 'TWSE:000083';
const days = createCalendar(holidayTables()).days('US');
const tpe = (text: string) => localTextToMicros(text, 'TWSE');
const openDays = (from: TradingDay, to: TradingDay) => { const out: string[] = []; for (let d = from; d <= to; d = addDays(d, 1)) if (days.isOpen(d)) out.push(d); return out; };
type Row = Record<string, unknown>;
const row = (day: string, close = 100, extra: Row = {}): Row => ({ date: `${day}T00:00:00.000Z`, open: close, high: close + 1, low: close - 1, close, volume: 1000, adjClose: close, divCash: 0, splitFactor: 1, ...extra });
const bar = (id: string, day: string, close: number, source = 'sinopac'): Bar => ({ type: 'bar', v: 0, instrument: id, source, interval: '1d', start: localToMicros('US', day), ts: localToMicros('US', day, 16), tradingDay: day, open: close, high: close, low: close, close, volume: 5, final: true });

interface Ask { symbol: string; from: string; auth: string | undefined }
type Answer = Row[] | number | 'network' | 'html' | undefined;

/** at 是台北時間；沒給 answer 時，網站有 2026-11-02 到 last 的每個交易日。 */
async function setup(t: TestContext, o: { at?: string; list?: string[]; key?: string | undefined; last?: string; gapMs?: number; answer?: (ask: Ask) => Answer } = {}) {
  const storage = await openTestStorage({ dir: tempDir(t) });
  const clock = { now: tpe(o.at ?? '2026-12-17T12:00:00') };
  const asks: Ask[] = [];
  const site = { answer: o.answer, last: o.last ?? '2026-12-31', hold: undefined as Promise<void> | undefined };
  const fetch: FetchLike = async (url, init) => {
    const m = /\/daily\/([^/]+)\/prices\?startDate=([\d-]+)&/.exec(url)!;
    const ask = { symbol: m[1]!, from: m[2]!, auth: init.headers.Authorization };
    asks.push(ask);
    if (site.hold) await Promise.race([site.hold, new Promise((_, reject) => { init.signal.addEventListener('abort', () => reject(init.signal.reason as Error)); })]);
    const got = site.answer?.(ask);
    if (got === 'network') throw new TypeError(`fetch failed ${init.headers.Authorization}`);
    if (got === 'html') return new Response('<html>');
    if (typeof got === 'number') return new Response(`{"detail":"${KEY}"}`, { status: got });
    // 網站上到「現在」為止收完的
    const last = site.last < days.current(clock.now) ? site.last : days.current(clock.now);
    return new Response(JSON.stringify(got ?? openDays(ask.from > '2026-11-02' ? ask.from : '2026-11-02', last).map((d) => row(d))));
  };
  const logs: string[] = [];
  const log = (event: string, fields?: unknown) => { logs.push(`${event} ${JSON.stringify(fields ?? {})}`); };
  const secrets: Record<string, string | undefined> = { [TIINGO_KEY]: 'key' in o ? o.key : KEY };
  const viewing: string[] = [], demanded: string[] = [];
  const list = (o.list ?? [A]).map((id) => ({ instrument: id }) as Instrument);
  const sent: string[] = [];
  let stops: (() => Promise<void> | void)[] = [];
  let note: DailyHistoryOf | undefined;
  let tick: (() => Promise<void>) | undefined;
  const host = {
    storage, log: { info: log, warn: log }, vault: () => ({ get: (name: string) => secrets[name] }), onStop: (fn: () => Promise<void> | void) => { stops.push(fn); }, dailyHistory: (ask: DailyHistoryOf) => { note = ask; },
    core: { instrumentList: () => list, historyChanged: (market: string) => sent.push(market), subscriptions: { demandedList: (purpose?: string) => (purpose === 'viewing' ? viewing : [...viewing, ...demanded]) } },
  } as unknown as CommandHost;
  const open = (): Record<string, AdminCommand> => tiingoHistory(host, { days, fetch, systemNow: () => clock.now, gapMs: o.gapMs ?? 0, setTimer: (fn) => { tick = fn; return 1; }, clearTimer: () => {} });
  let commands = open();
  const stop = async () => { const all = stops; stops = []; for (const fn of all) await fn(); };
  t.after(stop);
  const restart = async () => { await stop(); commands = open(); };
  const bars = async (id = A, interval: '1d' | '1m' = '1d') => (await storage.readBars({ instrument: id, interval, from: 0, to: Number.MAX_SAFE_INTEGER })).bars;
  const status = async () => await commands['tiingo-status']!({}) as TiingoStatus;
  const check = async (args: Record<string, unknown> = {}) => await commands['tiingo-check']!(args) as TiingoCheck;
  const entries = async () => JSON.parse(await storage.getMarketMeta(TIINGO_META) ?? '{}') as Record<string, TiingoEntry>;
  /** 跑一輪，回這一輪問了什麼。 */
  const round = async (at?: string): Promise<string[]> => {
    if (at) clock.now = tpe(at);
    const before = asks.length;
    await tick!();
    return asks.slice(before).map((a) => `${a.symbol} ${a.from}`);
  };
  return { storage, clock, asks, site, logs, secrets, viewing, demanded, list, sent, restart, stop, bars, status, check, entries, round, tick: () => tick!(), history: (id: InstrumentId) => note!(id), note: async (id: InstrumentId) => (await note!(id))?.note };
}
const FULL = '1900-01-01';

test('沒查過的馬上查全部歷史；之後每天台北 09:30 以後查一次、往前多要 10 天；還沒更正完的那天不存', async (t) => {
  const s = await setup(t, { at: '2026-12-17T03:00:00', list: [TW, A] });
  // 台北 12-17 03:00 是美東 12-16 盤中：網站已經有 12-16 的，不存
  assert.deepEqual(await s.round(), [`AAA ${FULL}`]);
  assert.equal(s.asks[0]!.auth, `Token ${KEY}`);
  assert.deepEqual((await s.bars()).map((b) => b.tradingDay), openDays('2026-11-02', '2026-12-15'));
  assert.ok((await s.bars()).every((b) => b.source === 'tiingo'));
  assert.deepEqual(s.sent, ['us'], '開著的裝置重拿');
  const { adjusted, used } = await s.status();
  assert.ok(used.bytes > 1000);
  assert.deepEqual(await s.round('2026-12-17T09:29:00'), [], '還沒到 09:30');
  assert.deepEqual(await s.round('2026-12-17T09:30:00'), ['AAA 2026-12-05']);
  assert.equal((await s.bars()).at(-1)!.tradingDay, '2026-12-16');
  assert.deepEqual((await s.status()).adjusted, adjusted, '還原的核對留著全部歷史那一次的');
  assert.ok((await s.status()).used.bytes > used.bytes);
  assert.deepEqual(await s.round('2026-12-17T09:31:00'), [], '一天一次');
  await s.restart();
  assert.deepEqual(await s.round('2026-12-18T09:00:00'), [], '重開不從頭');
  // 週末沒有新的；12-25 休市
  assert.deepEqual(await s.round('2026-12-19T10:00:00'), ['AAA 2026-12-06']);
  assert.deepEqual(await s.round('2026-12-20T10:00:00'), []);
  assert.deepEqual(await s.round('2026-12-21T10:00:00'), []);
  assert.deepEqual(await s.round('2026-12-22T10:00:00'), ['AAA 2026-12-08']);
});

test('Tiingo 的蓋掉永豐合的，只記收盤差超過 0.1% 的幾天；之後永豐再補一次也蓋不掉；更正的一起換', async (t) => {
  const s = await setup(t);
  await s.storage.importDailyBars([bar(A, '2026-12-14', 1_000_900), bar(A, '2026-12-15', 1_001_100), bar(A, '2026-12-16', 998_900), bar(A, '2026-10-30', 5)]);
  await s.round();
  const all = await s.bars();
  assert.deepEqual(all.filter((b) => b.source !== 'tiingo').map((b) => b.tradingDay), ['2026-10-30'], 'Tiingo 沒有的那天留著永豐的');
  assert.deepEqual((await s.status()).closes, { days: 3, off: 2 });
  await s.storage.importDailyBars([bar(A, '2026-12-16', 7)]);
  assert.equal((await s.bars()).at(-1)!.close, 1_000_000);
  // 隔天來源更正了 12-16 的收盤：換掉，已經是 Tiingo 的不再比
  s.site.answer = () => [row('2026-12-15'), row('2026-12-16', 101), row('2026-12-17')];
  await s.round('2026-12-18T10:00:00');
  assert.deepEqual((await s.bars()).slice(-2).map((b) => b.close), [1_010_000, 1_000_000]);
  assert.deepEqual((await s.status()).closes, { days: 3, off: 2 });
});

test('配息與分割存成價格調整，還原後沒有跳空；還沒到的那天的事件不存；每天的增量也接得上', async (t) => {
  const rows = [row('2026-12-11', 600), row('2026-12-14', 598.5, { divCash: 1.5 }), row('2026-12-15', 149.625, { splitFactor: 4 }), row('2026-12-16', 149.625), row('2026-12-17', 148.625, { divCash: 1 })];
  const adjusted = (upTo: number) => rows.slice(0, upTo).map((r) => ({ ...r, adjClose: rows[upTo - 1]!.close }));
  const s = await setup(t, { answer: () => adjusted(5) });
  await s.round();
  const actions = await s.storage.loadCorporateActions(A);
  assert.deepEqual(actions.map((a) => [a.tradingDay, a.kind, a.source, a.prevClose, a.referencePrice]), [['2026-12-14', 'dividend', 'tiingo', 6_000_000, 5_985_000], ['2026-12-15', 'split', 'tiingo', 5_985_000, 1_496_250]]);
  for (const b of adjustDailyBars(await s.bars(), actions)) assert.ok(Math.abs(b.close / 1_496_250 - 1) < 1e-9, b.tradingDay);
  assert.deepEqual((await s.status()).adjusted, { days: 5, off: 0 }, '核對用整份的：最後那天的配息也算進 Tiingo 的還原價');
  await s.round('2026-12-18T10:00:00');
  assert.equal((await s.storage.loadCorporateActions(A)).length, 3);
});

test('最近那天的前一個交易日來源沒有：告訴裝置，不拿兩個來源的收盤算漲跌；補上了就照常', async (t) => {
  const s = await setup(t, { answer: () => [row('2026-12-14'), row('2026-12-16')] });
  await s.storage.importDailyBars([bar(A, '2026-12-15', 1_000_500)]);
  await s.round();
  assert.deepEqual(await s.history(A), { through: '2026-12-16', gap: true });
  s.site.answer = () => [row('2026-12-15'), row('2026-12-16'), row('2026-12-17')];
  await s.round('2026-12-18T10:00:00');
  assert.deepEqual(await s.history(A), { through: '2026-12-17' });
});

test('先後：正在看的、還沒有歷史的、其他；中途加進來的馬上補，正在看的補好馬上叫裝置重拿', async (t) => {
  const s = await setup(t, { list: [A, B] });
  await s.round();
  s.list.push({ instrument: C } as Instrument);
  assert.deepEqual(await s.round('2026-12-17T12:00:15'), [`CCC ${FULL}`]);
  const D = 'US:DDD';
  s.list.push({ instrument: D } as Instrument);
  s.demanded.push(A);
  s.viewing.push(B);
  s.sent.length = 0;
  assert.deepEqual(await s.round('2026-12-18T10:00:00'), ['BBB 2026-12-06', `DDD ${FULL}`, 'AAA 2026-12-06', 'CCC 2026-12-06']);
  assert.deepEqual(s.sent, ['us', 'us'], '看著的那檔一次、整輪一次');
});

test('沒有金鑰：不查、告訴裝置原因；存好之後不用重開就開始', async (t) => {
  const s = await setup(t, { key: undefined });
  assert.deepEqual(await s.round(), []);
  assert.equal((await s.status()).key, 'noKey');
  assert.equal(await s.note(A), 'noKey');
  assert.equal(await s.history(TW), undefined, '台股沒有這回事');
  s.secrets[TIINGO_KEY] = ` ${KEY}\n`;
  assert.equal(await s.note(A), undefined);
  assert.equal((await s.round()).length, 1);
  assert.equal(s.asks[0]!.auth, `Token ${KEY}`);
  s.secrets[TIINGO_KEY] = undefined;
  assert.deepEqual(await s.history(A), { through: '2026-12-16' }, '有多年的就不寫原因，寫補到哪一天');
});

test('金鑰不對：停下來，隔一天才再試；換了新的馬上試', async (t) => {
  const s = await setup(t, { list: [A, B], answer: ({ auth }) => (auth === 'Token good' ? undefined : 401) });
  assert.equal((await s.round()).length, 1, '不再拿別檔試');
  assert.deepEqual([(await s.status()).key, await s.note(A), await s.note(B)], ['badKey', 'badKey', 'badKey']);
  assert.equal((await s.round('2026-12-18T11:59:00')).length, 0);
  assert.equal((await s.round('2026-12-18T12:00:01')).length, 1);
  s.secrets[TIINGO_KEY] = 'good';
  assert.equal((await s.round()).length, 2);
  assert.deepEqual([(await s.status()).key, await s.note(A)], ['ok', undefined]);
});

test('沒有多年日 K 的原因變了：叫裝置重拿；沒變不叫', async (t) => {
  const s = await setup(t, { key: undefined, answer: ({ auth }) => (auth === 'Token good' ? 404 : 401) });
  await s.round();
  await s.round('2026-12-17T12:00:15');
  assert.deepEqual(s.sent, [], '一直都沒有金鑰');
  s.secrets[TIINGO_KEY] = 'bad';
  await s.round('2026-12-17T12:00:30');
  await s.round('2026-12-17T12:00:45');
  assert.deepEqual([await s.note(A), s.sent.length], ['badKey', 1]);
  s.secrets[TIINGO_KEY] = 'good';
  await s.round('2026-12-17T12:01:00');
  await s.round('2026-12-17T12:01:15');
  assert.deepEqual([await s.note(A), s.sent.length], ['notFound', 2]);
});

test('沒有新的東西、只是多看一檔：不叫裝置重拿；更正了日 K 或配息才叫', async (t) => {
  const rows = [row('2026-12-14', 100), row('2026-12-15', 99, { divCash: 1 })];
  const s = await setup(t, { answer: ({ symbol }) => (symbol === 'AAA' ? rows : 404) });
  await s.round();
  assert.equal(s.sent.length, 1);
  await s.round('2026-12-17T13:00:01');
  await s.round('2026-12-17T14:00:02');
  assert.deepEqual([s.asks.length, s.sent.length], [3, 1], '還沒有 12-16 的，重試兩次');
  rows[1] = row('2026-12-15', 99, { divCash: 1.5 });
  await s.round('2026-12-18T10:00:00');
  assert.equal(s.sent.length, 2, '配息更正');
  rows[1] = row('2026-12-15', 99, { divCash: 1.5, volume: 7 });
  await s.round('2026-12-18T11:00:01');
  assert.equal(s.sent.length, 3, '量更正');
  s.list.push({ instrument: B } as Instrument);
  await s.round('2026-12-18T11:00:15');
  s.secrets[TIINGO_KEY] = undefined;
  s.list.push({ instrument: C } as Instrument);
  await s.round('2026-12-18T11:00:30');
  assert.equal(s.sent.length, 4, 'BBB 的原因變了');
  s.list.push({ instrument: 'US:DDD' } as Instrument);
  await s.round('2026-12-18T11:00:45');
  s.list.length = 2;
  await s.round('2026-12-18T11:01:00');
  assert.equal(s.sent.length, 4);
});

test('價格和永豐合的一樣，換成 Tiingo 的也要叫裝置重拿（補到哪一天變了）；來源回空的不叫', async (t) => {
  let rows = [row('2026-12-15')];
  const s = await setup(t, { answer: () => rows });
  await s.storage.importDailyBars([{ ...bar(A, '2026-12-15', 1_000_000), high: 1_010_000, low: 990_000, volume: 1000 }]);
  await s.round();
  assert.equal(s.sent.length, 1);
  rows = [];
  assert.equal((await s.round('2026-12-17T13:00:01')).length, 1);
  assert.equal(s.sent.length, 1);
});

test('來源說額度用完：全部停一小時，再一次加倍；過了接著做', async (t) => {
  const s = await setup(t, { answer: () => 429 });
  assert.equal((await s.round()).length, 1);
  assert.equal(await s.note(A), 'quota');
  assert.equal((await s.round('2026-12-17T12:59:59')).length, 0);
  assert.equal((await s.round('2026-12-17T13:00:01')).length, 1);
  assert.equal((await s.round('2026-12-17T14:59:59')).length, 0, '第二次停兩小時');
  s.site.answer = undefined;
  assert.equal((await s.round('2026-12-17T15:00:02')).length, 1);
  assert.equal(await s.note(A), undefined);
  s.site.answer = () => 429;
  assert.equal((await s.round('2026-12-18T10:00:00')).length, 1);
  assert.equal((await s.round('2026-12-18T11:00:01')).length, 1, '中間成功過：從一小時算起');
});

test('沒有這個代號（404 或空的）：寫原因、隔一天再查，不擋別檔', async (t) => {
  const s = await setup(t, { list: [A, B, C], answer: ({ symbol }) => (symbol === 'AAA' ? 404 : symbol === 'BBB' ? [] : undefined) });
  assert.equal((await s.round()).length, 3);
  assert.deepEqual([await s.note(A), await s.note(B), await s.note(C)], ['notFound', 'notFound', undefined]);
  assert.deepEqual((await s.status()).notFound, [A, B]);
  assert.equal((await s.round('2026-12-18T10:00:00')).join(), 'CCC 2026-12-06');
  assert.equal((await s.round('2026-12-18T12:00:01')).length, 2);
});

test('連不上：一小時後再試；連著三檔連不上就全部停一小時；資料庫裡的不動', async (t) => {
  const s = await setup(t, { list: [A, B, C, 'US:DDD'], answer: () => 'network' });
  assert.equal((await s.round()).length, 3);
  assert.deepEqual([await s.note(A), await s.note('US:DDD')], ['failed', 'failed']);
  s.site.answer = ({ symbol }) => (symbol === 'AAA' ? 200 : undefined);
  assert.equal((await s.round('2026-12-17T12:59:59')).length, 0);
  assert.equal((await s.round('2026-12-17T13:00:01')).length, 4);
  assert.deepEqual([(await s.entries())[A]!.failed, (await s.entries())[B]!.failed], ['format', undefined]);
  assert.equal((await s.bars()).length, 0);
  assert.equal((await s.bars(B)).length, openDays('2026-11-02', '2026-12-16').length);
});

test('看不懂的：收下來的照樣算流量，隔一天才再試', async (t) => {
  const s = await setup(t, { answer: () => 'html' });
  await s.round();
  assert.deepEqual([await s.note(A), (await s.status()).used.bytes], ['failed', '<html>'.length]);
  assert.equal((await s.round('2026-12-18T11:59:59')).length, 0);
  assert.equal((await s.round('2026-12-18T12:00:01')).length, 1);
});

test('連不上的沒有連著：不停下全部', async (t) => {
  const s = await setup(t, { list: ['US:X1', 'US:X2', 'US:Y1', 'US:Z1', 'US:Z2', 'US:Z3'], answer: ({ symbol }) => (symbol === 'Y1' || symbol === 'Z3' ? undefined : 'network') });
  assert.equal((await s.round()).length, 6);
});

test('來源還沒有最近那天的：一小時後再試，最多三次，之後等下一個交易日', async (t) => {
  const s = await setup(t, { last: '2026-12-15' });
  assert.equal((await s.round()).length, 1);
  assert.equal((await s.round('2026-12-17T12:59:00')).length, 0);
  assert.equal((await s.round('2026-12-17T13:00:00')).length, 1);
  assert.equal((await s.round('2026-12-17T14:00:00')).length, 1);
  assert.equal((await s.round('2026-12-17T20:00:00')).length, 0);
  for (const [time, n] of [['10:00', 1], ['11:00', 1], ['12:00', 1], ['13:00', 0]] as const) assert.equal((await s.round(`2026-12-18T${time}:00`)).length, n, '隔天重新算三次');
  s.site.last = '2026-12-31';
  assert.deepEqual(await s.round('2026-12-19T10:00:00'), ['AAA 2026-12-05'], '從有的那天往前 10 天，中間不會缺');
  assert.deepEqual((await s.bars()).map((b) => b.tradingDay), openDays('2026-11-02', '2026-12-18'));
});

test('額度：每小時的快用完就等，正在看的先；24 小時、31 天的檔數與流量也不超過；重開還記得', async (t) => {
  const many = Array.from({ length: 60 }, (_, i) => `US:Q${String(i).padStart(2, '0')}`);
  const s = await setup(t, { list: many, answer: () => [row('2026-12-15'), row('2026-12-16')] });
  s.viewing.push(many[59]!);
  const first = await s.round();
  assert.equal(first.length, TIINGO_LIMITS.hour);
  assert.equal(first[0], `Q59 ${FULL}`);
  assert.equal(await s.note(many[50]!), 'quota');
  await s.restart();
  assert.equal((await s.round('2026-12-17T12:59:59')).length, 0);
  assert.equal((await s.round('2026-12-17T13:00:01')).length, 15);
  assert.deepEqual((await s.status()).used, { hour: 15, day: 60, symbols: 60, bytes: (await s.status()).used.bytes, total: 60 });

  const ledger = async (over: Record<string, unknown>) => { await s.storage.setSetting('tiingo.ledger', JSON.stringify({ hits: [], symbols: {}, bytes: {}, total: 9, ...over })); await s.restart(); };
  const at = tpe('2026-12-18T10:00:00');
  const hours = (n: number) => at - n * 3_600_000_000;
  await ledger({ hits: Array.from({ length: TIINGO_LIMITS.day - 2 }, () => hours(23)) });
  assert.equal((await s.round('2026-12-18T10:00:00')).length, 2, '一天的');
  const known = Object.fromEntries(Array.from({ length: TIINGO_LIMITS.symbols - 3 }, (_, i) => [`US:K${i}`, hours(24 * 30)]));
  await ledger({ symbols: { ...known, [many[5]!]: hours(48), 'US:OLD': hours(24 * 32) } });
  assert.equal((await s.round('2026-12-18T10:00:30')).length, 3, '一個月的檔數：查過的照查，新的只剩兩檔');
  await ledger({ bytes: { '2026-12-01': TIINGO_LIMITS.bytes } });
  assert.equal((await s.round('2026-12-18T10:01:00')).length, 0, '一個月的流量');
  await ledger({ bytes: { '2026-11-01': TIINGO_LIMITS.bytes } });
  assert.equal((await s.round('2026-12-18T10:02:00')).length, 45);
});

test('電腦的時鐘跳到未來又調回來：記下的時間不會讓它永遠不查', async (t) => {
  const s = await setup(t, { at: '2031-06-02T12:00:00', last: '2026-12-16', list: Array.from({ length: 50 }, (_, i) => `US:Q${10 + i}`) });
  assert.equal((await s.round()).length, 45);
  assert.equal((await s.round('2026-12-17T12:00:00')).length, 0, '當成剛剛用的');
  assert.equal((await s.round('2026-12-17T13:00:01')).length, 45);
  assert.equal((await s.round('2026-12-17T14:00:02')).length, 5);
  const future = tpe('2031-06-02T12:00:00');
  await s.storage.setSetting('tiingo.ledger', JSON.stringify({ hits: [], symbols: Object.fromEntries(Array.from({ length: TIINGO_LIMITS.symbols }, (_, i) => [`US:K${i}`, future])), bytes: {}, total: 0 }));
  await s.storage.setMarketMeta(TIINGO_META, JSON.stringify({ [s.list[0]!.instrument]: { through: '2026-12-16', checked: '2031-05-30' } }));
  await s.restart();
  s.viewing.push(s.list[0]!.instrument);
  assert.equal((await s.round('2026-12-17T15:00:00')).length, 0, '檔數滿了');
  assert.equal((await s.round('2027-01-18T15:00:00')).length, 45, '31 天後過期');
  assert.notEqual(s.asks.at(-45)!.from, FULL, '查到未來的那檔照樣再查');
});

test('時鐘在未來時連不上、金鑰不對：調回來之後不會一直停著；往回一點點不會提早再問；流量也會過期', async (t) => {
  const s = await setup(t, { at: '2031-06-02T12:00:00', list: [A, B, C], answer: () => 'network' });
  await s.round();
  s.site.answer = () => 401;
  assert.equal((await s.round('2026-12-17T12:00:00')).length, 1);
  assert.deepEqual([(await s.status()).key, (await s.status()).pausedUntil], ['badKey', null]);
  assert.equal((await s.round('2031-06-03T12:00:00')).length, 1);
  s.site.answer = () => 404;
  assert.equal((await s.round('2026-12-17T12:00:15')).length, 3);
  assert.equal(await s.note(A), 'notFound');
  assert.equal((await s.round('2026-12-17T11:59:30')).length, 0);
  await s.storage.setSetting('tiingo.ledger', JSON.stringify({ hits: [], symbols: {}, bytes: { '2031-06-02': TIINGO_LIMITS.bytes, '2026-12-17': 5 }, total: 0 }));
  await s.restart();
  assert.equal((await s.status()).used.bytes, TIINGO_LIMITS.bytes + 5);
  await s.round('2026-12-18T13:00:00');
  assert.equal((await s.round('2027-01-20T12:00:00')).length, 3, '31 天後過期');
});

test('關機：正在問的馬上放掉，不當成失敗', async (t) => {
  const s = await setup(t);
  s.site.hold = new Promise(() => {});
  const running = s.tick();
  while (!s.asks.length) await new Promise((r) => setTimeout(r, 1));
  assert.equal((JSON.parse((await s.storage.getSetting('tiingo.ledger'))!) as { hits: number[] }).hits.length, 1, '送出之前就記在帳上');
  await s.stop();
  await running;
  assert.deepEqual([await s.entries(), s.logs.some((l) => l.startsWith('tiingo.failed'))], [{}, false]);
});

test('關機在兩檔之間等的時候：下一檔不送、不記帳', async (t) => {
  const s = await setup(t, { list: [A, B], gapMs: 60_000 });
  const running = s.tick();
  while (!(A in await s.entries())) await new Promise((r) => setTimeout(r, 1));
  await s.stop();
  await running;
  assert.deepEqual([s.asks.length, (JSON.parse((await s.storage.getSetting('tiingo.ledger'))!) as { total: number }).total], [1, 1]);
});

test('log、存下來的進度與帳、指令的結果裡都沒有金鑰、價格', async (t) => {
  const s = await setup(t, { list: [A, B, C], answer: ({ symbol }) => (symbol === 'AAA' ? 'network' : symbol === 'BBB' ? 404 : [row('2026-12-16', 98765.4321)]) });
  await s.round();
  s.site.answer = () => 401;
  await s.round('2026-12-18T14:00:00');
  const status = await s.status();
  const text = [...s.logs, await s.storage.getMarketMeta(TIINGO_META), await s.storage.getSetting('tiingo.ledger'), JSON.stringify(status), ...tiingoStatusLines(status), JSON.stringify(await s.check({ instrument: 'CCC' })), ...tiingoCheckLines(await s.check({ instrument: 'CCC' }))].join('\n');
  assert.ok(s.logs.length >= 4);
  assert.doesNotMatch(text, new RegExp(KEY));
  assert.doesNotMatch(text, /98765|987654321/);
  assert.ok(!s.logs.join().includes('AAA'), 'log 沒有代號');
});

test('核對一檔：1970 年以前的也算', async (t) => {
  const s = await setup(t, { answer: () => [row('1962-01-02'), row('2026-12-16')] });
  await s.round();
  const { daily } = await s.check({ instrument: 'AAA' });
  assert.deepEqual([daily.from, daily.bars], ['1962-01-02', 2]);
});

test('核對一檔：缺的交易日、正規盤的 1 分 K 重合的收盤、四個時段的來源；補過之後短碼會變', async (t) => {
  const s = await setup(t, { answer: () => openDays('2026-11-02', '2026-12-16').filter((d) => d !== '2026-12-10').map((d) => row(d, 100, d === '2026-12-14' ? { divCash: 0.5 } : {})) });
  assert.equal(tiingoCheckLines(await s.check({ instrument: 'AAA' })).length, 1, '還沒有');
  await s.round();
  await s.storage.importDailyBars([bar(A, '2026-12-10', 3)]);
  const minute = (day: string, h: number, close: number, source: string, volume = 5): Bar => {
    const start = localToMicros('US', h > 20 ? addDays(day, -1) : day, h, 0);
    return { type: 'bar', v: 0, instrument: A, source, interval: '1m', start, ts: start + 60_000_000, tradingDay: day, open: close, high: close, low: close, close, volume, final: true };
  };
  await s.storage.importMinuteBars([
    minute('2026-12-16', 22, 1, 'core'), minute('2026-12-16', 15, 1_000_000, 'sinopac'), minute('2026-12-16', 17, 5, 'sinopac'),
    minute('2026-12-15', 10, 7, 'sinopac'), minute('2026-12-15', 15, 1_000_900, 'sinopac'), minute('2026-10-15', 15, 1_002_000, 'sinopac'), minute('2026-11-16', 15, 1_002_000, 'sinopac'),
  ]);
  const got = await s.check({ instrument: 'AAA' });
  assert.deepEqual(got.daily, { from: '2026-11-02', to: '2026-12-16', bars: openDays('2026-11-02', '2026-12-16').length - 1, missing: ['2026-12-10'] });
  assert.deepEqual([got.actions, got.minute], [{ dividend: 1, split: 0 }, { days: 3, same: 1, off: 1 }]);
  assert.equal(got.adjusted!.off > 0, true, '自編的還原價沒有扣配息');
  assert.deepEqual(got.sessions[0]!.day, '2026-12-16');
  assert.deepEqual(got.sessions[0]!.sessions.map((x) => [x.id, x.sources]), [['overnight', { core: 1 }], ['pre', {}], ['regular', { sinopac: 1 }], ['post', { sinopac: 1 }]]);
  await s.storage.importMinuteBars([minute('2026-12-16', 22, 1, 'sinopac', 6)], { replaceCore: true });
  const after = (await s.check({ instrument: 'AAA' })).sessions[0]!.sessions;
  assert.notEqual(after[0]!.digest, got.sessions[0]!.sessions[0]!.digest);
  assert.equal(after[2]!.digest, got.sessions[0]!.sessions[2]!.digest);
  await assert.rejects(s.check({ instrument: '../x' }), /代號看不懂/);
  assert.equal((await s.check()).instrument, 'US:SPY');
});
