// 美股的歷史 1 分 K 與日 K（docs/tasks/us-stocks.md 第 4 段 4a）：有在看的那幾檔、美股自己的「最近收完的那天」、日 K 只合正規盤、
// 夜盤少掉的量補正、Tiingo 的日 K 不被蓋掉、流量只用剩下的、排在台股後面。用真的儲存與查詢的排程，假的來源（價格、量都是自編的）。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { AdapterResult, Bar, HistoryBarRequest, Instrument, SourceUsage } from '@istock/sdk';
import { addDays, localTextToMicros, localToMicros } from '@istock/sdk';
import { createCalendar, holidayTables } from '../src/core/calendar.ts';
import { createScheduler, memoryLedger } from '../src/core/scheduler.ts';
import type { SchedulerLimits } from '../src/core/scheduler.ts';
import type { CommandHost } from '../src/server.ts';
import { historyJobs } from '../src/sources/history-jobs.ts';
import { lastFinished, US_CHUNK_DAYS, US_DAY_BYTES, usHistory } from '../src/sources/us-history.ts';
import { openTestStorage, tempDir } from './harness.ts';

const A = 'US:AAA';
const B = 'US:BBB';
const C = 'US:CCC';
const STOCK = 'TWSE:000083';
const calendar = createCalendar(holidayTables());
const days = calendar.days('US');
const inst = (id: string, kind = 'stock'): Instrument => ({
  type: 'instrument', v: 0, ts: 0, instrument: id, symbol: id.split(':')[1]!, venue: id.split(':')[0]!, name: id, kind, currency: 'USD', priceDecimals: 4, lotSize: 1, tickRule: 'us-stock',
} as Instrument);
const tpe = (text: string) => localTextToMicros(text, 'TWSE');
const ny = (text: string) => localTextToMicros(text, 'US');

/** [美東的日曆日差、時、分、開、高、低、收、量]：夜盤與盤後的高低都比正規盤寬。 */
type Row = readonly [number, number, number, number, number, number, number, number];
const ROWS: readonly Row[] = [
  [-1, 21, 5, 100, 130, 60, 100, 500], [0, 5, 0, 100, 125, 70, 101, 40],
  [0, 9, 30, 102, 104, 101, 103, 1000], [0, 11, 0, 103, 110, 90, 105, 2000], [0, 12, 59, 105, 107, 104, 106, 3000],
  [0, 16, 30, 106, 140, 50, 108, 70],
];
const barsOf = (id: string, day: string, rows: readonly Row[] = ROWS, source = 'sinopac'): Bar[] => rows.map(([shift, h, m, open, high, low, close, volume]) => {
  const start = localToMicros('US', addDays(day, shift), h, m);
  return { type: 'bar', v: 0, instrument: id, source, interval: '1m', start, ts: start + 60_000_000, tradingDay: day, open, high, low, close, volume, final: true };
});
/** 正規盤三根合成的日 K（手算）。 */
const DAILY = { open: 102, high: 110, low: 90, close: 106, volume: 6000 };
const pick = (b: Bar | undefined) => b && { open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume };
const openDays = (from: string, to: string) => { const out: string[] = []; for (let d = from; d <= to; d = addDays(d, 1)) if (days.isOpen(d)) out.push(d); return out; };

interface Status { last: { stopped: string; requested: number; empty: number; failed: number; daily: number; minute: number } | null; progress: Record<string, { through?: string; cursor?: string; earliest?: string; empties?: number }>; night: { bytes: number } }
interface Setup {
  at?: string;
  list?: string[];
  wanted?: string[];
  earliest?: string;
  answer?: (r: HistoryBarRequest) => Bar[] | 'fail' | undefined;
  limits?: Partial<SchedulerLimits>;
  limitBytes?: number;
}

async function base(t: TestContext, o: Setup) {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir });
  const clock = { now: tpe(o.at ?? '2026-12-17T14:40:00') };
  const tradingDay = (o.at ?? '2026-12-17').slice(0, 10);
  const usage = async (): Promise<AdapterResult<SourceUsage>> => ({ ok: true, value: { connections: 1, bytes: 0, limitBytes: o.limitBytes ?? 100_000_000_000, remainingBytes: 0 } });
  const scheduler = createScheduler({
    source: 'sinopac', systemNow: () => clock.now, tradingDay, usage, ledger: memoryLedger(), afterClose: () => true, capped: new Set(['us']),
    halts: { load: async () => undefined, save: async () => {}, clear: async () => {} }, limits: { windowCount: 100_000, ...o.limits },
  });
  await scheduler.start();
  const requests: HistoryBarRequest[] = [];
  const source: { answer: Setup['answer']; hold?: number | undefined; release?: () => void } = { answer: o.answer };
  const historyBars = async (r: HistoryBarRequest): Promise<AdapterResult<Bar[]>> => {
    requests.push(r);
    const own = source.answer?.(r);
    if (requests.length === source.hold) await new Promise<void>((resolve) => { source.release = resolve; });
    if (own === 'fail') return { ok: false, error: { code: 'disconnected', message: 'x' } };
    // 多給 end 的隔天，和真的轉接器一樣
    return { ok: true, value: own ?? openDays(r.start < (o.earliest ?? '2026-11-02') ? o.earliest ?? '2026-11-02' : r.start, addDays(r.end, 1)).flatMap((d) => barsOf(r.instrument, d)) };
  };
  const stops: (() => Promise<void> | void)[] = [];
  const sent: string[] = [];
  const logs: string[] = [];
  const list = (o.list ?? [A, B]).map((id) => inst(id));
  const core = {
    scheduler, instrumentList: () => list, tradingDay: tradingDay as string | undefined, historyChanged: (market: string) => sent.push(market),
    subscriptions: { demandedList: () => o.wanted ?? [] }, snapshots: { get: () => undefined },
  };
  const host = { dataDir: dir, storage, log: { info: (event: string) => logs.push(event), warn() {} }, onStop: (fn: () => Promise<void> | void) => stops.push(fn), vault: () => ({ get: () => undefined }), core } as unknown as CommandHost;
  /** 伺服器關機。 */
  const stop = async () => { for (const fn of stops.splice(0)) await fn(); };
  t.after(stop);
  const read = async (id: string, interval: '1m' | '1d') => (await storage.readBars({ instrument: id, interval, from: 0, to: Number.MAX_SAFE_INTEGER })).bars;
  const at = (text: string) => { clock.now = tpe(text); core.tradingDay = text.slice(0, 10); };
  /** 到下一個晚上：台股換日，流量的帳也歸零。 */
  const nextNight = async () => { clock.now += 86_400_000_000; core.tradingDay = addDays(core.tradingDay!, 1); await scheduler.newTradingDay(core.tradingDay); };
  return { stop, storage, scheduler, requests, source, clock, core, host, historyBars, usage, sent, logs, list, read, at, nextNight };
}

async function setup(t: TestContext, o: Setup = {}) {
  const s = await base(t, o);
  let tick: (() => Promise<void>) | undefined;
  const open = () => usHistory(s.host, { historyBars: s.historyBars, systemNow: () => s.clock.now, setTimer: (fn) => { tick = fn; return 1; }, clearTimer: () => {}, days });
  let history = open();
  /** 伺服器重開：記憶體裡的都沒了，資料庫與流量的帳還在。 */
  const restart = () => { history = open(); };
  const status = async () => await history.commands['us-history']!({}) as unknown as Status;
  const start = () => tick!();
  const fireTick = async (): Promise<Status> => {
    await tick!();
    for (let i = 0; i < 6000 && history.busy(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(history.busy(), false, '沒跑完');
    return status();
  };
  const reset = () => history.commands['us-history-reset']!({});
  return { ...s, fireTick, restart, status, start, reset };
}

test('最近收完的那天照美股：台北 14:30 是美股的昨天；週末、休市、提早收盤、盤後還沒收完', () => {
  const cases: [string, string][] = [
    ['2026-12-17T14:30:00', '2026-12-16'], // 週四
    ['2026-12-19T14:30:00', '2026-12-18'], ['2026-12-20T14:30:00', '2026-12-18'], ['2026-12-21T14:30:00', '2026-12-18'], // 週六、日、一
    ['2026-12-26T14:30:00', '2026-12-24'], // 12-25 休市
    ['2026-07-15T14:30:00', '2026-07-14'], // 夏令時間
  ];
  for (const [now, day] of cases) assert.equal(lastFinished(days, tpe(now)), day, now);
  assert.equal(lastFinished(days, ny('2026-12-16T20:04:59')), '2026-12-15', '盤後收完前');
  assert.equal(lastFinished(days, ny('2026-12-16T20:05:00')), '2026-12-16');
  assert.equal(lastFinished(days, ny('2026-12-24T17:05:00')), '2026-12-24', '提早收盤');
});

test('第一個晚上：有人要的先補、只補美股；往後到美股的昨天、往前到來源最早；日 K 只合正規盤，1 分 K 四個時段都存', async (t) => {
  const s = await setup(t, { list: [STOCK, A, B, C], wanted: [C, STOCK] });
  const st = await s.fireTick();
  assert.equal(st.last?.stopped, 'finished');
  assert.deepEqual(s.requests.slice(0, 3).map((r) => [r.instrument, r.start, r.end]), [C, A, B].map((id) => [id, '2026-12-16', '2026-12-16']), '每一檔最近收完的那天先做');
  for (const r of s.requests) assert.ok(addDays(r.start, US_CHUNK_DAYS - 1) >= r.end, '轉接器多查一天也還是一個請求');
  for (const id of [A, B, C]) {
    const daily = await s.read(id, '1d');
    assert.deepEqual(daily.map((b) => b.tradingDay), openDays('2026-11-02', '2026-12-16'), '今天（12-17）還沒收完的不寫');
    for (const b of daily) assert.deepEqual({ ...pick(b), source: b.source, start: b.start }, { ...DAILY, source: 'sinopac', start: localToMicros('US', b.tradingDay) });
    assert.equal((await s.read(id, '1m')).length, daily.length * ROWS.length);
    assert.deepEqual(st.progress[id], { through: '2026-12-16', cursor: '2026-10-19', earliest: '2026-10-19', tried: '2026-12-17' });
  }
  assert.equal((await s.read(STOCK, '1m')).length, 0);
  assert.deepEqual(s.sent, ['us'], '開著的裝置重拿');
  // 同一個晚上不再跑；隔天只查新的那一天
  s.requests.length = 0;
  s.at('2026-12-18T14:40:00');
  await s.fireTick();
  assert.deepEqual(s.requests.map((r) => [r.instrument, r.start, r.end]), [C, A, B].map((id) => [id, '2026-12-17', '2026-12-17']));
  // 週末沒有新的交易日：不查
  s.requests.length = 0;
  s.at('2026-12-19T14:40:00');
  await s.fireTick();
  s.requests.length = 0;
  s.at('2026-12-20T14:40:00');
  s.sent.length = 0;
  assert.equal((await s.fireTick()).last?.stopped, 'finished');
  assert.deepEqual([s.requests, s.sent], [[], []], '沒有新的也不叫裝置重拿');
});

test('提早收盤的那天：13:00 以後是盤後，不算進日 K', async (t) => {
  const rows: Row[] = [...ROWS, [0, 13, 0, 106, 200, 10, 150, 9999]];
  const s = await setup(t, { at: '2026-12-26T14:40:00', list: [A], earliest: '2026-12-24', answer: (r) => (r.end >= '2026-12-24' && r.start <= '2026-12-24' ? barsOf(A, '2026-12-24', rows) : []) });
  await s.fireTick();
  assert.deepEqual((await s.read(A, '1d')).map(pick), [DAILY]);
});

test('即時合成的 1 分 K 換成來源的：夜盤少掉的零股量、只有零股的那一分鐘都補正；盤中少收的日 K 也換掉', async (t) => {
  const s = await setup(t, { list: [A], earliest: '2026-12-16' });
  // 伺服器自己合成的：夜盤的量只有四分之一，盤前那一分鐘（只有零股）沒有，正規盤少了第一根，多一根沒有量的
  const live = barsOf(A, '2026-12-16', [[-1, 21, 5, 100, 130, 60, 100, 125], ...ROWS.slice(3), [0, 17, 0, 1, 1, 1, 1, 0]], 'core');
  s.storage.enqueueBars(live.map((bar) => ({ table: 'bar', bar })));
  await s.storage.flush();
  await s.storage.importDailyBars([{ ...live[1]!, interval: '1d', start: localToMicros('US', '2026-12-16'), volume: 5000 }]);
  await s.fireTick();
  assert.deepEqual((await s.read(A, '1m')).map((b) => [b.start, b.volume, b.source]), barsOf(A, '2026-12-16').map((b) => [b.start, b.volume, 'sinopac']));
  assert.deepEqual((await s.read(A, '1d')).map((b) => ({ ...pick(b), source: b.source })), [{ ...DAILY, source: 'sinopac' }]);
});

test('來源少了、伺服器自己收到的那幾分鐘：1 分 K 留著，日 K 也算進去', async (t) => {
  const s = await setup(t, { list: [A], answer: (r) => (r.start <= '2026-12-16' && r.end >= '2026-12-16' ? barsOf(A, '2026-12-16', ROWS.filter((r2) => r2[1] !== 12 && r2[1] !== 21)) : []) });
  s.storage.enqueueBars(barsOf(A, '2026-12-16', ROWS, 'core').map((bar) => ({ table: 'bar', bar })));
  await s.storage.flush();
  await s.fireTick();
  assert.equal((await s.read(A, '1m')).length, ROWS.length);
  assert.deepEqual((await s.read(A, '1d')).map((b) => ({ ...pick(b), source: b.source })), [{ ...DAILY, source: 'sinopac' }]);
});

test('只有盤外成交的那天沒有日 K；Tiingo 的日 K 寫好之後再回補一次還是 Tiingo 的，沒有的那天用永豐的', async (t) => {
  const s = await setup(t, { list: [A], earliest: '2026-12-14', answer: (r) => ['2026-12-14', '2026-12-15', '2026-12-16'].filter((d) => d >= r.start && d <= r.end)
    .flatMap((d) => barsOf(A, d, d === '2026-12-14' ? ROWS.filter((x) => x[1] < 9 || x[1] >= 16) : ROWS)) });
  const tiingo: Bar = { ...barsOf(A, '2026-12-15')[2]!, source: 'tiingo', interval: '1d', start: localToMicros('US', '2026-12-15'), close: 105, volume: 7777 };
  await s.storage.importDailyBars([tiingo]);
  for (let i = 0; i < 2; i++) {
    await s.fireTick();
    assert.deepEqual((await s.read(A, '1d')).map((b) => [b.tradingDay, b.source, b.close, b.volume]), [['2026-12-15', 'tiingo', 105, 7777], ['2026-12-16', 'sinopac', 106, 6000]]);
    await s.reset();
  }
  // 伺服器自己合的也蓋不掉；Tiingo 自己更正得了
  assert.equal((await s.storage.importDailyBars([{ ...tiingo, source: 'core', close: 1 }])).written, 0);
  assert.equal((await s.storage.importDailyBars([{ ...tiingo, close: 104 }])).written, 1);
});

test('流量：記在美股的帳上，只用到美股上限的一半，留一半給盤中補缺口；補舊的停在九成，最近的一天有一小份可以用到九成半', async (t) => {
  // 上限 1,000 MB：收盤後五成是 500 MB，美股四分之一 125 MB，補歷史一半 62.5 MB；一段 29 天算 30 天 × 5/7 ＝ 22 天
  const chunk = US_DAY_BYTES * 22;
  const s = await setup(t, { limitBytes: 1_000_000_000, earliest: '2020-01-01', list: [A], answer: (r) => barsOf(r.instrument, openDays(r.start, r.end)[0]!) });
  const st = await s.fireTick();
  assert.equal(st.last?.stopped, 'budget');
  const used = s.scheduler.status().shares!.us!.bytes;
  const recent = US_DAY_BYTES * 2; // 最近的一天，加上來源多給的隔天
  assert.equal(used, recent + Math.floor((62_500_000 - recent) / chunk) * chunk);
  assert.equal(st.night.bytes, used);
  const ask = async (estimateBytes: number, market?: string) => {
    const request = { kind: 'history.bar' as const, key: `x${estimateBytes}${market}`, estimateBytes, expectData: false, isEmpty: () => false, run: async () => ({ ok: true as const, value: [] }) };
    return (await (market ? s.scheduler.market(market).request(request) : s.scheduler.request(request))).ok;
  };
  assert.equal(await ask(60_000_000, 'us'), true, '盤中斷線要補的還有');
  // 台股先用掉九成（450 MB）：只補最近的一天，最多預算的 5%（25 MB），舊的不補
  const many = Array.from({ length: 40 }, (_, i) => `US:T${String(i).padStart(2, '0')}`);
  const t2 = await setup(t, { limitBytes: 1_000_000_000, list: many, wanted: many });
  await t2.scheduler.request({ kind: 'history.bar', key: 'tw', estimateBytes: 450_000_000, expectData: false, isEmpty: () => false, run: async () => ({ ok: true, value: [] }) });
  assert.equal((await t2.fireTick()).last?.stopped, 'budget');
  assert.ok(t2.requests.every((r) => r.start === '2026-12-16' && r.end === '2026-12-16'));
  assert.equal(t2.scheduler.status().shares!.us!.bytes, Math.floor(25_000_000 / recent) * recent);
});

test('停牌很久又恢復：先接最近的，中間空的往前看過就接回原來的進度，補過的不再查', async (t) => {
  let from = '2026-08-03';
  const s = await setup(t, { at: '2026-08-04T14:40:00', list: [A], answer: (r) => openDays(r.start, r.end).filter((d) => d === '2026-08-03' || (d >= from && d > '2026-08-04')).flatMap((d) => barsOf(A, d)) });
  const before = (await s.fireTick()).progress[A]!;
  assert.ok(before.earliest);
  assert.equal((await s.read(A, '1d')).at(-1)!.tradingDay, '2026-08-03');
  from = '2026-12-14';
  s.requests.length = 0;
  s.at('2026-12-17T14:40:00');
  const st = await s.fireTick();
  assert.deepEqual([s.requests[0]!.start, s.requests[0]!.end], ['2026-12-10', '2026-12-16'], '一次最多看 7 天');
  assert.ok(s.requests.every((r) => r.start > '2026-08-03'));
  assert.deepEqual(st.progress[A], { ...before, through: '2026-12-16', tried: '2026-12-17' });
  assert.equal(st.last?.stopped, 'finished');
  assert.deepEqual((await s.read(A, '1d')).map((b) => b.tradingDay), ['2026-08-03', '2026-12-14', '2026-12-15', '2026-12-16']);
});

test('很久沒查又回來：先接最近的，中間來源還有的那幾個月由往前的補回來', async (t) => {
  let from = '2026-03-02';
  const s = await setup(t, { at: '2026-03-05T14:40:00', list: [A], answer: (r) => openDays(r.start, r.end).filter((d) => d >= from).flatMap((d) => barsOf(A, d)) });
  assert.equal((await s.fireTick()).progress[A]!.earliest, '2026-02-03');
  from = '2026-06-22';
  s.at('2026-12-17T14:40:00');
  const st = await s.fireTick();
  assert.deepEqual([st.last?.stopped, st.progress[A]!.through], ['finished', '2026-12-16']);
  assert.deepEqual((await s.read(A, '1d')).map((b) => b.tradingDay), [...openDays('2026-03-02', '2026-03-04'), ...openDays('2026-06-22', '2026-12-16')]);
});

test('檔數多到一個晚上做不完：輪流，每一檔都補得到最近的', async (t) => {
  // 500 MB 的帳戶、台股先用 225 MB：美股一晚 12.5 MB，夠 18 檔最近的一天；一共 25 檔
  const ids = Array.from({ length: 25 }, (_, i) => `US:T${String(i).padStart(2, '0')}`);
  const s = await setup(t, { list: ids, wanted: ids, limitBytes: 500_000_000, answer: (r) => { const d = openDays(r.start, r.end).at(-1); return d ? barsOf(r.instrument, d) : []; } });
  const night = async (n: number) => {
    if (n) await s.nextNight();
    await s.scheduler.request({ kind: 'history.bar', key: `tw${n}`, estimateBytes: 225_000_000, expectData: false, isEmpty: () => false, run: async () => ({ ok: true, value: [] }) });
    return s.fireTick();
  };
  let st = await night(0);
  assert.deepEqual([st.last?.stopped, Object.values(st.progress).filter((p) => p.through).length], ['budget', 18]);
  for (let n = 1; n < 20; n++) st = await night(n);
  // 最近收完的是 2027-01-04；輪不到的那幾檔隔一兩個晚上就補
  assert.deepEqual(ids.map((id) => [id, st.progress[id]?.through]).filter(([, day]) => !(day && day >= '2026-12-31')), []);
});

test('往前補的輪流：每一檔都往前一段，才有人往前第二段', async (t) => {
  const ids = Array.from({ length: 8 }, (_, i) => `US:T${i}`);
  const s = await setup(t, { list: ids, wanted: ids, limitBytes: 500_000_000, answer: (r) => { const d = openDays(r.start, r.end).at(-1); return d ? barsOf(r.instrument, d) : []; } });
  let st = await s.fireTick();
  for (let night = 1; night < 5; night++) { await s.nextNight(); st = await s.fireTick(); }
  assert.deepEqual(ids.filter((id) => st.progress[id]!.cursor! > '2026-11-01'), []);
});

test('一直查不到的檔：排在前面也不擋住後面的，隔幾個晚上才再查；有了就接上', async (t) => {
  let listed = false;
  const s = await setup(t, { list: [A, B, C, 'US:DDD'], limitBytes: 500_000_000, answer: (r) => (r.instrument !== 'US:DDD' && !listed ? [] : openDays(r.start, r.end).filter((d) => d >= '2026-11-18').flatMap((d) => barsOf(r.instrument, d))) });
  let st = await s.fireTick();
  assert.deepEqual([st.last?.stopped, st.progress['US:DDD']!.through, st.progress[A]!.empties], ['finished', '2026-12-16', 1]);
  const asked: string[] = [];
  for (let night = 1; night <= 34; night++) {
    s.requests.length = 0;
    await s.nextNight();
    st = await s.fireTick();
    if (s.requests.some((r) => r.instrument === A)) asked.push(String(night));
  }
  assert.deepEqual(asked, ['1', '3', '6', '10', '15', '21', '28'], '隔 1、2、3、4、5、6、7 個晚上，之後都是 7');
  assert.equal(st.progress['US:DDD']!.through, '2027-01-19');
  listed = true;
  await s.nextNight();
  st = await s.fireTick();
  assert.deepEqual([st.progress[A]!.through! >= '2027-01-19', st.progress[A]!.empties], [true, undefined]);
});

test('停牌很久、來源已經不留它有資料的那天：算到了最早，別檔照樣往前；只有它一檔、或今晚才開始回空的不亂記', async (t) => {
  for (const [list, empties, stopped, earliest] of [[[A, B], 1, 'finished', '2026-05-20'], [[A, B], 0, 'sourceEmpty', undefined], [[A], 1, 'sourceEmpty', undefined]] as const) {
    const progress = JSON.stringify({ [A]: { through: '2026-06-10', cursor: '2026-05-20', tried: '2026-12-10', empties } });
    const s = await setup(t, { list: [...list], answer: (r) => (r.instrument === A ? [] : undefined) });
    await s.storage.setMarketMeta('us.history', progress);
    const st = await s.fireTick();
    assert.deepEqual([st.last?.stopped, st.progress[A]!.earliest], [stopped, earliest]);
    if (stopped === 'finished') assert.equal(st.progress[B]!.earliest, '2026-10-19');
  }
});

test('台股用到九成的晚上：一檔一直查不到，不擋住別檔', async (t) => {
  // 500 MB 的帳戶：台股先用 225 MB，補舊的停了，美股只剩最近的那一小份 12.5 MB
  const ids = [A, ...Array.from({ length: 5 }, (_, i) => `US:T${i}`)];
  const s = await setup(t, { list: ids, wanted: ids, limitBytes: 500_000_000, answer: (r) => { const d = openDays(r.start, r.end).at(-1); return r.instrument === A || !d ? [] : barsOf(r.instrument, d); } });
  const taiwan = { kind: 'history.bar' as const, estimateBytes: 225_000_000, expectData: false, isEmpty: () => false, run: async () => ({ ok: true as const, value: [] }) };
  let st: Status | undefined;
  for (let night = 0; night < 45; night++) {
    if (night) await s.nextNight();
    await s.scheduler.request({ ...taiwan, key: `tw${night}` });
    st = await s.fireTick();
  }
  assert.ok(ids.slice(1).every((id) => st!.progress[id]!.through! >= '2027-01-28'), JSON.stringify(st!.progress));
  assert.ok(st!.progress[A]!.empties! > 3, '查不到的那一檔也沒有被忘掉');
});

test('一直回空的那一檔排在別檔後面，而且只查最近 7 天一次', async (t) => {
  const s = await setup(t, { answer: (r) => (r.instrument === A ? [] : undefined) });
  await s.storage.setMarketMeta('us.history', JSON.stringify({ [A]: { through: '2026-08-03', cursor: '2026-08-01', earliest: '2026-08-01', tried: '2026-12-01', empties: 4 }, [B]: { through: '2026-12-15', cursor: '2026-10-20', earliest: '2026-10-20', tried: '2026-12-16' } }));
  await s.fireTick();
  assert.equal(s.requests[0]!.instrument, B);
  assert.deepEqual(s.requests.filter((r) => r.instrument === A).map((r) => [r.start, r.end]), [['2026-12-10', '2026-12-16']]);
});

test('今晚才開始回空的那一檔（別檔正常）：不記成最早，來源好了接著往前補', async (t) => {
  const s = await setup(t, { answer: (r) => (r.instrument === A ? [] : undefined) });
  await s.storage.setMarketMeta('us.history', JSON.stringify({ [A]: { through: '2026-12-15', cursor: '2026-12-10' }, [B]: { through: '2026-12-15', cursor: '2026-12-10' } }));
  const st = await s.fireTick();
  assert.deepEqual([st.last?.stopped, st.progress[A]!.earliest], ['sourceEmpty', undefined]);
  s.source.answer = undefined;
  await s.nextNight();
  await s.fireTick();
  assert.equal((await s.read(A, '1d'))[0]!.tradingDay, '2026-11-02');
});

test('週末沒有新的交易日：不算回空，星期二晚上照樣補星期一的', async (t) => {
  const s = await setup(t, { at: '2026-12-18T14:40:00', list: [A], earliest: '2026-12-01' });
  let st = await s.fireTick();
  for (let i = 0; i < 4; i++) { await s.nextNight(); st = await s.fireTick(); }
  assert.deepEqual([st.progress[A]!.through, st.progress[A]!.empties], ['2026-12-21', undefined]);
});

test('剛開機還沒有交易日、排程也還沒好：不當成錯誤，10 分鐘後再看', async (t) => {
  const s = await setup(t, { list: [A] });
  const { scheduler } = s.core;
  Object.assign(s.core, { tradingDay: undefined, scheduler: undefined });
  assert.equal((await s.fireTick()).last?.stopped, 'noDay');
  Object.assign(s.core, { tradingDay: '2026-12-17', scheduler });
  assert.equal((await s.fireTick()).last?.stopped, 'finished');
});

test('隔幾個晚上才查的那一檔剛好查失敗：10 分鐘後再試，不用再等好幾個晚上', async (t) => {
  const s = await setup(t, { list: [A, B], answer: (r) => (r.instrument === A ? 'fail' : undefined) });
  await s.storage.setMarketMeta('us.history', JSON.stringify({ [A]: { cursor: '2026-11-18', tried: '2026-12-14', empties: 3 } }));
  assert.equal((await s.fireTick()).last?.stopped, 'sourceFailed');
  s.source.answer = undefined;
  assert.equal((await s.fireTick()).progress[A]!.through, '2026-12-16');
});

test('隔了兩次很久沒查：接回最早那一段的進度，補過的不再查', async (t) => {
  const s = await setup(t, { list: [A] });
  await s.storage.setMarketMeta('us.history', JSON.stringify({ [A]: { through: '2026-11-20', cursor: '2026-11-18', gap: { through: '2026-08-03', cursor: '2026-08-01', earliest: '2026-08-01' } } }));
  const st = await s.fireTick();
  assert.deepEqual([st.last?.stopped, st.progress[A]], ['finished', { through: '2026-12-16', cursor: '2026-08-01', earliest: '2026-08-01', tried: '2026-12-17' }]);
  assert.ok(s.requests.every((r) => r.start > '2026-08-03'));
  assert.equal((await s.read(A, '1d'))[0]!.tradingDay, '2026-11-02');
});

test('伺服器晚上重開：今晚用掉的接著算，用到上限的不再來一輪；來源回空停下的，重開就再試', async (t) => {
  const first = US_DAY_BYTES * 2;
  const chunk = US_DAY_BYTES * 22;
  const s = await setup(t, { list: [A], earliest: '2020-01-01', answer: (r) => barsOf(r.instrument, openDays(r.start, r.end)[0]!) });
  // 查到一半被強制結束（第 5 個請求一直沒回）
  const { answer } = s.source;
  s.source.hold = 5;
  await s.start();
  for (let i = 0; i < 400 && s.requests.length < 5; i++) await new Promise((r) => setTimeout(r, 5));
  s.source.hold = undefined;
  const pending = s.source.release!;
  s.restart();
  assert.equal((await s.status()).night.bytes, first + chunk * 3);
  pending();
  s.source.answer = answer;
  const again = await setup(t, { list: [A], earliest: '2020-01-01', answer: (r) => barsOf(r.instrument, openDays(r.start, r.end)[0]!) });
  assert.equal((await again.fireTick()).last?.stopped, 'night');
  const { length } = again.requests;
  again.restart();
  const st = await again.fireTick();
  assert.deepEqual([again.requests.length, st.last], [length, null]);
  const empty = await setup(t, { list: [A], answer: () => [] });
  await empty.storage.setMarketMeta('us.history', JSON.stringify({ [A]: { through: '2026-12-16', cursor: '2026-12-10' } }));
  assert.equal((await empty.fireTick()).last?.stopped, 'sourceEmpty');
  empty.source.answer = undefined;
  empty.restart();
  assert.equal((await empty.fireTick()).last?.stopped, 'finished');
});

test('最近還查得到、往前時連已知有資料的那天也回空：來源怪怪的，停下來，不記成最早', async (t) => {
  const s = await setup(t, { list: [A, B] });
  await s.storage.setMarketMeta('us.history', JSON.stringify({ [A]: { through: '2026-12-15', cursor: '2026-12-10' }, [B]: { through: '2026-12-15', cursor: '2026-11-10' } }));
  let asked = 0;
  s.source.answer = (r) => (r.instrument === A && (r.end !== '2026-12-16' || asked++ > 0) ? [] : undefined);
  const st = await s.fireTick();
  assert.deepEqual([st.last?.stopped, st.progress[A]!.through, st.progress[A]!.earliest], ['sourceEmpty', '2026-12-16', undefined]);
});

test('美股回空不停掉台股當天的查詢', async (t) => {
  let empty = false;
  const s = await setup(t, { list: [A], answer: () => (empty ? [] : barsOf(A, '2026-12-16')) });
  await s.storage.setMarketMeta('us.history', JSON.stringify({ [A]: { through: '2026-12-16', cursor: '2026-12-16' } }));
  empty = true;
  assert.equal((await s.fireTick()).last?.stopped, 'sourceEmpty');
  assert.equal(s.scheduler.status().halted, undefined);
});

test('臨時標美股休市：最近收完的那天算前一個交易日', async (t) => {
  const own = createCalendar(holidayTables());
  own.markClosed('US', '2026-12-16');
  const s = await base(t, { list: [A] });
  let tick: (() => Promise<void>) | undefined;
  const jobs = historyJobs(s.host, {
    historyBars: s.historyBars, usage: s.usage, exportBusy: () => false, calendar: own, continuous: [], otherVenues: ['US'],
    systemNow: () => s.clock.now, setTimer: (fn) => { tick = fn; return 1; }, clearTimer: () => {},
  });
  await jobs.commands['index-history-auto']!({ on: false });
  await jobs.commands['futures-history-auto']!({ on: false });
  await jobs.commands['minute-auto']!({ on: false });
  await tick!();
  for (let i = 0; i < 6000 && jobs.busy(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(s.requests[0]!.end, '2026-12-15');
});

test('一檔查失敗：別檔照補，10 分鐘後再試它；一直失敗的用完今晚的那一份就停，不佔台股的', async (t) => {
  const s = await setup(t, { limitBytes: 1_000_000_000, earliest: '2026-12-01', answer: (r) => (r.instrument === A ? 'fail' : undefined) });
  assert.equal((await s.fireTick()).last?.stopped, 'sourceFailed');
  assert.ok((await s.read(B, '1d')).length > 0);
  let stopped: string | undefined;
  for (let i = 0; i < 120 && stopped !== 'budget'; i++) stopped = (await s.fireTick()).last?.stopped;
  assert.equal(stopped, 'budget');
  assert.ok(s.scheduler.status().ledgerBytes <= 62_500_000);
  s.source.answer = undefined;
  const { requests } = s;
  requests.length = 0;
  await s.fireTick();
  assert.deepEqual(requests, [], '等下一個晚上');
});

test('自選股裡沒有美股：什麼都不查，log 只記一次；加進來之後同一個晚上就補', async (t) => {
  const s = await setup(t, { list: [STOCK] });
  for (let i = 0; i < 3; i++) assert.equal((await s.fireTick()).last?.stopped, 'noUs');
  assert.deepEqual([s.requests.length, s.logs.filter((e) => e === 'us-history.round').length], [0, 1]);
  s.list.push(inst(A));
  assert.equal((await s.fireTick()).last?.stopped, 'finished');
});

test('1 分 K 只留最近一年，更早的只合日 K', async (t) => {
  const s = await setup(t, { list: [A], earliest: '2025-11-10' });
  assert.equal((await s.fireTick()).last?.stopped, 'night', '一個晚上有上限');
  s.clock.now += 86_400_000_000;
  assert.equal((await s.fireTick()).last?.stopped, 'finished');
  assert.equal((await s.read(A, '1m'))[0]!.tradingDay, '2025-12-01');
  const daily = await s.read(A, '1d');
  assert.deepEqual([daily[0]!.tradingDay, pick(daily[0])], ['2025-11-10', DAILY]);
});

const INDEX = 'TWSE:000081';
const FUTURE = 'TAIFEX:TXFR1';
type Job = 'minute' | 'index-history' | 'futures-history';

/** 四件一起（正式的接法），每一輪把每 10 分鐘那一下各跑一次；off 是用指令關掉的。 */
async function jobsOf(t: TestContext, off: readonly Job[] = [], us = true, o: Setup = {}) {
  const s = await base(t, { list: [], ...o });
  s.list.push(inst(INDEX, 'index'), inst(FUTURE, 'future'), inst(STOCK), inst(A));
  await s.storage.setSetting('minute.auto', 'on');
  // 指數、台指期前幾天都收過了，往前補到 12-10；台股今天收盤的那一份快照有成交
  await s.storage.setMarketMeta('index.history', JSON.stringify({ [INDEX]: { through: '2026-12-16', cursor: '2026-12-10' } }));
  await s.storage.setMarketMeta('futures.history', JSON.stringify({ [FUTURE]: { through: '2026-12-16', cursor: '2026-12-10' } }));
  Object.assign(s.core.snapshots, { get: (id: string) => (id === STOCK || id === state.gone || id === state.also ? { tradingDay: s.core.tradingDay, volume: id === STOCK ? 1000 : 10 } : undefined) });
  // 官方日 K：全市場 1 分 K 照它挑要補的天
  await s.storage.importDailyBars(openDays('2026-12-01', '2026-12-16').map((d) => ({ ...barsOf(STOCK, d)[2]!, interval: '1d', source: 'exchange', start: localToMicros('TWSE', d) })));
  let ticks: (() => Promise<void>)[] = [];
  const cleared: unknown[] = [];
  const state: { failing?: string | readonly string[] | undefined; gone?: string; also?: string; exporting: boolean; hold?: Promise<void> | undefined; holdTw?: Promise<void> | undefined } = { exporting: false };
  /** 全市場 1 分 K 讀不到來源的用量。 */
  const usageBroken = { on: false };
  const open = () => historyJobs(s.host, {
    historyBars: async (r) => {
      if (r.instrument.startsWith('US:')) { const got = await s.historyBars(r); await state.hold; return got; }
      s.requests.push(r);
      await state.holdTw;
      if ([state.failing ?? []].flat().includes(r.instrument)) return { ok: false, error: { code: 'disconnected', message: 'x' } };
      if (r.instrument === state.gone) return { ok: true, value: [] };
      const list = openDays(r.start < '2026-12-01' ? '2026-12-01' : r.start, r.end).map((d): Bar => ({ ...barsOf(r.instrument, d)[2]!, start: localToMicros('TWSE', d, 13, 29) }));
      return { ok: true, value: list };
    },
    usage: () => (usageBroken.on ? Promise.resolve({ ok: false as const, error: { code: 'disconnected' as const, message: 'x' } }) : s.usage()), exportBusy: () => state.exporting, calendar, continuous: [{ instrument: FUTURE, next: 'TAIFEX:TXFR2' }], otherVenues: us ? ['TAIFEX', 'US'] : ['TAIFEX'],
    systemNow: () => s.clock.now, setTimer: (fn) => { ticks.push(fn); return 1; }, clearTimer: (id) => { cleared.push(id); },
  });
  const jobs = open();
  for (const name of off) await jobs.commands[`${name}-auto`]!({ on: false });
  let live = jobs;
  /** 伺服器重開：記憶體裡的都沒了，資料庫與流量的帳還在。 */
  const restart = () => { ticks = []; live = open(); };
  const idle = async () => {
    for (let i = 0; i < 6000 && live.busy(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(live.busy(), false, '沒跑完');
  };
  /** 四件共用一個計時器。 */
  const tick = async () => { assert.equal(ticks.length, 1); await ticks[0]!(); };
  const rounds = async (n = 14) => { for (let i = 0; i < n; i++) { await tick(); await idle(); } };
  /** 查過的，照順序：今 ＝ 最近收完的那天，舊 ＝ 更早的（換月的價差、再查一次確認來源好好的不算）。 */
  const order = () => {
    const newest = (id: string) => (id === A ? addDays(s.core.tradingDay!, -1) : s.core.tradingDay!);
    const keys = s.requests.map((r) => `${r.instrument}|${r.start}|${r.end}`);
    const seen = s.requests.filter((r, i) => r.instrument !== 'TAIFEX:TXFR2' && keys.indexOf(keys[i]!) === i).map((r) => `${r.end === newest(r.instrument) ? '今' : '舊'} ${r.instrument.split(':')[1]}`);
    return seen.filter((x, i) => x !== seen[i - 1]);
  };
  return { ...s, jobs, state, tick, idle, rounds, order, restart, usageBroken, cleared };
}

const [I, F, S, U] = [INDEX, FUTURE, STOCK, A].map((id) => id.split(':')[1]!) as [string, string, string, string];

test('誰先誰後：台股、指數、台指期當天的，美股最近的一天，再來才是補舊的；關掉的不用等；沒有美股市場就沒有這一件', async (t) => {
  const cases: [Job[], string[]][] = [
    [[], [`今 ${I}`, `今 ${F}`, `今 ${S}`, `今 ${U}`, `舊 ${I}`, `舊 ${F}`, `舊 ${S}`, `舊 ${U}`]],
    [['futures-history'], [`今 ${I}`, `今 ${S}`, `今 ${U}`, `舊 ${I}`, `舊 ${S}`, `舊 ${U}`]],
    [['minute', 'futures-history'], [`今 ${I}`, `今 ${U}`, `舊 ${I}`, `舊 ${U}`]],
    [['minute', 'index-history'], [`今 ${F}`, `今 ${U}`, `舊 ${F}`, `舊 ${U}`]],
    [['index-history', 'futures-history'], [`今 ${S}`, `今 ${U}`, `舊 ${S}`, `舊 ${U}`]],
    [['minute', 'index-history', 'futures-history'], [`今 ${U}`, `舊 ${U}`]],
  ];
  for (const [off, expected] of cases) {
    const s = await jobsOf(t, off);
    await s.rounds();
    assert.deepEqual(s.order(), expected, `關掉 ${off.join('、')}`);
    assert.ok('us-history' in s.jobs.commands);
  }
  // 全市場當天的做完，下一個 10 分鐘就輪到美股；手動跑的不等別的
  const quick = await jobsOf(t, ['index-history', 'futures-history']);
  await quick.rounds(2);
  assert.deepEqual(quick.order(), [`今 ${S}`, `今 ${U}`]);
  const manual = await jobsOf(t, ['minute']);
  assert.equal((await manual.jobs.commands['minute-run']!({}) as { result: string }).result, 'started');
  await manual.idle();
  assert.deepEqual(manual.order(), [`今 ${S}`, `舊 ${S}`]);
  // 進度重設：當天的也重來
  const reset = await jobsOf(t, ['minute', 'futures-history']);
  await reset.rounds();
  reset.requests.length = 0;
  await reset.jobs.commands['index-history-reset']!({});
  await reset.rounds();
  assert.ok(reset.requests.some((r) => r.instrument === INDEX && r.end === '2026-12-17'));
  // 隔天晚上重新排一次：舊的都補完了，只剩當天的
  const again = await jobsOf(t);
  await again.rounds();
  again.requests.length = 0;
  again.at('2026-12-18T14:40:00');
  await again.rounds();
  assert.deepEqual(again.order(), [`今 ${I}`, `今 ${F}`, `今 ${S}`, `今 ${U}`]);
  const none = await jobsOf(t, [], false);
  await none.rounds();
  assert.deepEqual([none.order(), Object.keys(none.jobs.commands).some((c) => c.startsWith('us-'))], [[`今 ${I}`, `今 ${F}`, `今 ${S}`, `舊 ${I}`, `舊 ${F}`, `舊 ${S}`], false]);
});

test('台股當天的查失敗：補舊的等它再試，來源好了照樣先做當天的；一直不行（3 輪）就不再擋住美股最近的一天', async (t) => {
  const s = await jobsOf(t, ['index-history', 'futures-history']);
  s.usageBroken.on = true; // 讀不到來源的用量，每一輪都停在前面
  await s.rounds(2);
  assert.equal(s.requests.length, 0);
  s.usageBroken.on = false;
  await s.rounds();
  assert.deepEqual(s.order(), [`今 ${S}`, `今 ${U}`, `舊 ${S}`, `舊 ${U}`]);
  const never = await jobsOf(t, ['index-history', 'futures-history']);
  never.usageBroken.on = true;
  await never.rounds(2);
  await never.rounds(4);
  assert.deepEqual(never.order(), [`今 ${U}`]);
  // 試了幾輪，每個晚上重新算
  never.requests.length = 0;
  never.at('2026-12-18T14:40:00');
  await never.rounds(2);
  assert.equal(never.requests.length, 0);
});

test('有一件整晚一直查失敗：台股當天的、美股最近的一天、別的補舊的都照樣做完', async (t) => {
  const pre = async (...failing: string[]) => {
    const s = await jobsOf(t);
    s.state.failing = failing;
    await s.rounds(20);
    return s.order();
  };
  // 失敗的那一件也一直在試
  assert.deepEqual(await pre(INDEX), [`今 ${I}`, `今 ${F}`, `今 ${S}`, `今 ${U}`, `舊 ${F}`, `舊 ${S}`, `舊 ${U}`]);
  assert.deepEqual(await pre(FUTURE), [`今 ${I}`, `今 ${F}`, `今 ${S}`, `今 ${U}`, `舊 ${I}`, `舊 ${S}`, `舊 ${U}`]);
  assert.deepEqual(await pre(INDEX, FUTURE), [`今 ${I}`, `今 ${F}`, `今 ${S}`, `今 ${U}`, `舊 ${S}`, `舊 ${U}`]);
  // 台股當天的一直做不完：美股最近的一天照做，補舊的整晚不做（流量留給它），好了馬上接著做
  const tw = await jobsOf(t);
  tw.usageBroken.on = true;
  await tw.rounds(20);
  assert.deepEqual(tw.order(), [`今 ${I}`, `今 ${F}`, `今 ${U}`]);
  tw.usageBroken.on = false;
  await tw.rounds();
  assert.deepEqual(tw.order().slice(3), [`今 ${S}`, `舊 ${I}`, `舊 ${F}`, `舊 ${S}`, `舊 ${U}`]);
  // 美股一直查失敗，也不擋台股補舊的
  const us = await jobsOf(t);
  us.source.answer = () => 'fail';
  await us.rounds(20);
  assert.deepEqual(us.order().filter((x) => !x.endsWith(U)), [`今 ${I}`, `今 ${F}`, `今 ${S}`, `舊 ${I}`, `舊 ${F}`, `舊 ${S}`]);
});

test('清單裡一直沒有指數或台指期：看了幾次就不再等，台股當天的照收', async (t) => {
  const s = await jobsOf(t);
  s.list.splice(0, 2);
  await s.rounds();
  assert.deepEqual(s.order(), [`今 ${S}`, `今 ${U}`, `舊 ${S}`, `舊 ${U}`]);
  // 清單裡有了，當晚照樣收
  s.list.push(inst(INDEX, 'index'));
  await s.rounds(4);
  assert.ok(s.requests.some((r) => r.instrument === INDEX && r.end === '2026-12-17'));
  // 每個晚上重新算
  s.list.splice(s.list.findIndex((i) => i.instrument === INDEX), 1);
  s.requests.length = 0;
  s.at('2026-12-18T14:40:00');
  await s.rounds(2);
  assert.equal(s.requests.length, 0, '先等指數');
  await s.rounds(2);
  assert.ok(s.requests.some((r) => r.instrument === STOCK && r.end === '2026-12-18'));
});

test('台股當天的第一圈有一檔查失敗，或清單、快照還沒到：讓別的先做、再輪到時照樣收', async (t) => {
  const today = (s: { requests: HistoryBarRequest[] }, id: string) => s.requests.filter((r) => r.instrument === id && r.start === '2026-12-17').length;
  const failed = await jobsOf(t);
  const other = 'TWSE:000086';
  failed.state.also = other;
  failed.list.push(inst(other));
  failed.state.failing = other;
  await failed.rounds(4);
  failed.state.failing = undefined;
  assert.deepEqual([today(failed, STOCK), today(failed, other)], [1, 1]);
  await failed.rounds();
  assert.deepEqual([today(failed, STOCK), today(failed, other)], [1, 2]);
  // 清單查不到，好幾次檢查之後才有
  const late = await jobsOf(t);
  const kept = late.list.splice(0, late.list.length);
  late.list.push(...kept.filter((i) => i.instrument === FUTURE || i.instrument === A));
  await late.rounds(4);
  late.list.push(...kept.filter((i) => i.instrument === INDEX || i.instrument === STOCK));
  await late.rounds(20);
  assert.equal(today(late, STOCK), 1);
});

test('伺服器關機：計時器清掉（不然程序關不掉）', async (t) => {
  const s = await jobsOf(t);
  assert.deepEqual(s.cleared, []);
  await s.stop();
  assert.deepEqual(s.cleared, [1]);
});

test('來源沒有的那一檔，一個晚上只查一次：讓別的先做、再輪到補舊的時，不再問一次', async (t) => {
  const s = await jobsOf(t);
  s.state.gone = 'TWSE:000085';
  s.list.push(inst(s.state.gone));
  await s.rounds();
  const asked = (day: string) => s.requests.filter((r) => r.instrument === s.state.gone && r.start === day && r.end === day).length;
  assert.equal(asked('2026-12-17'), 1);
  // 手動跑的照樣問；隔天晚上重新算
  await s.jobs.commands['minute-run']!({});
  await s.idle();
  assert.equal(asked('2026-12-17'), 2);
  s.at('2026-12-18T14:40:00');
  await s.rounds();
  assert.equal(asked('2026-12-18'), 1);
});

test('指數那一次查失敗：別的先做，10 分鐘後補做指數當天的', async (t) => {
  const s = await jobsOf(t, ['futures-history']);
  s.state.failing = INDEX;
  await s.rounds(3);
  s.state.failing = undefined;
  s.requests.length = 0;
  await s.rounds();
  assert.ok(s.requests.some((r) => r.instrument === INDEX && r.end === '2026-12-17'));
  assert.equal((await s.jobs.commands['index-history']!({}) as unknown as Status).progress[INDEX]!.through, '2026-12-17');
});

test('美股最近的一天只先用一小份（預算的 5%），其餘的排在補舊的之後；用到九成五就不查', async (t) => {
  const many = Array.from({ length: 30 }, (_, i) => `US:T${String(i).padStart(2, '0')}`);
  const s = await jobsOf(t, ['futures-history'], true, { limitBytes: 500_000_000 });
  s.list.push(...many.map((id) => inst(id)));
  await s.rounds();
  const old = s.requests.findIndex((r) => r.end < '2026-12-16');
  const us = (list: readonly HistoryBarRequest[]) => new Set(list.filter((r) => r.instrument.startsWith('US:')).map((r) => r.instrument)).size;
  assert.deepEqual([us(s.requests.slice(0, old)), us(s.requests)], [18, 31], '12.5 MB，一檔 0.69 MB');
  // 只剩九成五以下的 1.5 MB：2 檔
  const full = await jobsOf(t, ['minute', 'index-history', 'futures-history'], true, { limitBytes: 500_000_000 });
  full.list.push(...many.map((id) => inst(id)));
  await full.scheduler.request({ kind: 'history.bar', key: 'tw', estimateBytes: 236_000_000, expectData: false, isEmpty: () => false, run: async () => ({ ok: true, value: [] }) });
  await full.rounds();
  assert.equal(full.requests.length, 2);
  // 今晚那一小份重開前用完了（還沒記到做完就關掉）：重開不再給一份
  const used = await jobsOf(t, ['minute', 'index-history', 'futures-history'], true, { limitBytes: 500_000_000 });
  await used.scheduler.request({ kind: 'history.bar', key: 'tw', estimateBytes: 230_000_000, expectData: false, isEmpty: () => false, run: async () => ({ ok: true, value: [] }) });
  await used.storage.setMarketMeta('us.history.night', JSON.stringify({ night: '2026-12-17', bytes: 12_000_000, recent: 12_000_000 }));
  used.restart();
  await used.rounds();
  assert.equal(used.requests.length, 0);
});

test('補舊的都停在九成：指數、台指期往前補到一半就停，當天的照樣做，留下的給斷線補 K 棒', async (t) => {
  // 上限 500 MB：預算 250 MB，九成 225 MB
  // 全市場的一開始就停在九成（預算用完）時，美股最近的一天也照樣做
  for (const off of [['minute'], []] as const) {
    const s = await jobsOf(t, off, true, { limitBytes: 500_000_000 });
    await s.scheduler.request({ kind: 'history.bar', key: 'tw', estimateBytes: 224_999_000, expectData: false, isEmpty: () => false, run: async () => ({ ok: true, value: [] }) });
    await s.rounds();
    assert.deepEqual(s.order(), [`今 ${I}`, `今 ${F}`, `今 ${U}`]);
    assert.equal(s.scheduler.bytesLeft(20_000_000), true);
  }
});

test('伺服器晚上重開：做完的不再來一輪、今晚用掉的接著算；還沒做的照樣做', async (t) => {
  const s = await jobsOf(t);
  await s.rounds();
  const before = (await s.jobs.commands['index-history']!({}) as unknown as Status).night.bytes;
  assert.ok(before > 0);
  s.requests.length = 0;
  s.restart();
  await s.rounds();
  assert.deepEqual(s.requests, []);
  // 只做完當天的就重開：接著補舊的，當天的不重查
  const half = await jobsOf(t, ['minute', 'index-history']);
  await half.rounds(2);
  assert.deepEqual(half.order(), [`今 ${F}`, `今 ${U}`]);
  const done = half.requests.length;
  half.restart();
  await half.rounds();
  assert.deepEqual(half.order(), [`今 ${F}`, `今 ${U}`, `舊 ${F}`, `舊 ${U}`]);
  assert.ok(done > 0 && half.requests.slice(done).every((r) => r.instrument !== FUTURE || r.start < '2026-12-17'), '當天的不重查');
  // 隔天晚上重新開始
  half.requests.length = 0;
  half.at('2026-12-18T14:40:00');
  half.restart();
  await half.rounds();
  assert.deepEqual(half.order(), [`今 ${F}`, `今 ${U}`]);
});

test('同時只有一件：K 棒資料模組匯出時美股不開始；美股正在查時別的不開始，做完才輪到', async (t) => {
  for (const job of ['minute', 'index-history', 'futures-history'] as const) {
    const s = await jobsOf(t, ['minute', 'index-history', 'futures-history']);
    s.state.exporting = true;
    await s.rounds(2);
    assert.equal(s.requests.length, 0, '匯出中');
    s.state.exporting = false;
    let release = () => {};
    s.state.hold = new Promise((resolve) => { release = resolve; });
    await s.tick();
    assert.equal(s.jobs.busy(), true, '匯出看這個');
    await s.jobs.commands[`${job}-auto`]!({ on: true });
    await s.tick();
    assert.ok(s.requests.every((r) => r.instrument === A), job);
    s.state.hold = undefined;
    release();
    await s.idle();
    s.requests.length = 0;
    await s.rounds(2);
    assert.ok(s.requests.length > 0 && s.requests.every((r) => r.instrument !== A), job);
  }
});

test('別的正在查時美股不開始：全市場 1 分 K 手動跑的、指數與台指期斷線之後重試的', async (t) => {
  for (const job of ['minute', 'index-history', 'futures-history'] as const) {
    const s = await jobsOf(t, (['minute', 'index-history', 'futures-history'] as const).filter((x) => x !== job || job === 'minute'));
    let release = () => {};
    s.state.holdTw = new Promise((resolve) => { release = resolve; });
    if (job === 'minute') assert.equal((await s.jobs.commands['minute-run']!({}) as { result: string }).result, 'started');
    else { await s.tick(); await s.tick(); }
    for (let i = 0; i < 200 && s.requests.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    if (job !== 'minute') await s.jobs.commands[`${job}-auto`]!({ on: false }); // 不再搶先，只剩「正在跑」擋得住
    await s.tick();
    await s.tick();
    assert.ok(s.requests.length > 0 && s.requests.every((r) => r.instrument !== A), job);
    assert.equal((await s.jobs.commands['us-history']!({}) as { running: boolean }).running, false, job); // 排程一次只送一個：看有沒有開始
    s.state.holdTw = undefined;
    release();
    await s.idle();
    await s.rounds(2);
    assert.ok(s.requests.some((r) => r.instrument === A), `${job}：做完就輪到`);
  }
});
