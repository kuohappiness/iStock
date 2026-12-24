// 台指期的歷史 K 與換月價差（docs/tasks/taifex-futures.md 第 5 段）。用真的儲存、排程與期貨市場的規則，自編的來源：
// 每個月份一條線，近月、次月連續照結算日接起來；交易日照轉接器的做法用行事曆標（2025 年不在休市日表上，國定假日標成交易日）。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { AdapterResult, Bar, HistoryBarRequest, Instrument, SourceUsage } from '@istock/sdk';
import { addDays, localTextToMicros, localToMicros, weekday } from '@istock/sdk';
import { createCalendar, holidayTables } from '../src/core/calendar.ts';
import { continuousRolls, parseRolls, ROLLS_META } from '../src/core/rolls.ts';
import { createScheduler, memoryLedger } from '../src/core/scheduler.ts';
import { FAILURES, futuresHistory, placeNights, spreadOf, TRIES } from '../src/sources/futures-history.ts';
import type { CommandHost } from '../src/server.ts';
import { openTestStorage, tempDir } from './harness.ts';

const NEAR = 'TAIFEX:TXFR1';
const NEXT = 'TAIFEX:TXFR2';
const RULE = { week: 3, weekday: 3, close: '13:30' };
const at = (text: string) => localTextToMicros(text, 'TAIFEX');

/** 2025 年底真的休市的日子（表上沒有這一年）。 */
const CLOSED_2025 = ['2025-10-06', '2025-10-10', '2025-10-24', '2025-12-25'];
const calendar2026 = createCalendar(holidayTables());
const isReal = (day: string) => day.startsWith('2025') ? ![0, 6].includes(weekday(day)) && !CLOSED_2025.includes(day) : calendar2026.isTradingDay('TAIFEX', day) === true;
const realDays = (from: string, to: string) => { const out: string[] = []; for (let d = from; d <= to; d = addDays(d, 1)) if (isReal(d)) out.push(d); return out; };
const before = (day: string) => { let d = addDays(day, -1); while (!isReal(d)) d = addDays(d, -1); return d; };

/** 每個月的結算日（手算：2025、2026 年每個月的第三個星期三，遇到休市順延）與那一次換月的價差（自編）。 */
const SETTLED: [day: string, spread: number][] = [
  ['2025-10-15', 40], ['2025-11-19', -25], ['2025-12-17', 60], ['2026-01-21', 35], ['2026-02-23', 80], ['2026-03-18', -15], ['2026-04-15', 20],
  ['2026-05-20', 10], ['2026-06-17', -150], ['2026-07-15', -90], ['2026-08-19', -45], ['2026-09-16', 30], ['2026-10-21', 25], ['2026-11-18', 50], ['2026-12-16', 70], ['2027-01-20', 33],
];
/** 第 k 個月份比第 0 個月份貴多少。 */
const premium = (k: number) => SETTLED.slice(0, k).reduce((sum, [, spread]) => sum + spread, 0);
/** 這個交易日的近月是第幾個月份。 */
const monthOf = (day: string) => SETTLED.findIndex(([settled]) => settled >= day);

/** 真的交易日 day、第 k 個月份的 1 分 K：夜盤 15:00、23:59、04:59，日盤 08:45、13:25、13:29、13:44（到期的月份沒有最後一根）。 */
function contractBars(day: string, k: number, id: string, last: boolean): Bar[] {
  const eve = before(day);
  const level = 20_000 + realDays('2025-09-01', day).length * 7;
  const rows: [start: number, close: number][] = [
    [at(`${eve}T15:00:00`), level], [at(`${eve}T23:59:00`), level + 11], [at(`${addDays(eve, 1)}T04:59:00`), level - 9],
    [at(`${day}T08:45:00`), level + 3], [at(`${day}T13:25:00`), level + 5], [at(`${day}T13:29:00`), level + 6], ...(last ? [] : [[at(`${day}T13:44:00`), level + 8] as [number, number]]),
  ];
  return rows.map(([start, base], i) => {
    const close = base + premium(k);
    return { type: 'bar', v: 0, instrument: id, source: 'sinopac', interval: '1m', start, ts: start + 60_000_000, tradingDay: calendar2026.days('TAIFEX').tradingDayOf(start), open: close - 1, high: close + 2, low: close - 2, close, volume: 10 + i + k, turnover: 1, final: true };
  });
}
const nearBars = (day: string) => { const k = monthOf(day); return contractBars(day, k, NEAR, SETTLED[k]![0] === day); };
const nextBars = (day: string) => contractBars(day, monthOf(day) + 1, NEXT, false);

interface Status {
  last: { stopped: string; requested: number; empty: number; failed: number; daily: number; minute: number };
  progress: Record<string, { through?: string; cursor?: string; earliest?: string }>;
  rolls: Record<string, { bars: number; rolls: number; missing: string[]; smaller: number; larger: number; latest: { tradingDay: string; known: boolean; smaller?: boolean } | null }>;
}

async function setup(t: TestContext, o: { day?: string; time?: string; earliest?: string } = {}) {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir });
  const calendar = createCalendar(holidayTables());
  const clock = { now: at(`${o.day ?? '2026-12-17'}T${o.time ?? '14:40'}:00`) };
  const usage = async (): Promise<AdapterResult<SourceUsage>> => ({ ok: true, value: { connections: 1, bytes: 0, limitBytes: 10_000_000_000, remainingBytes: 0 } });
  const scheduler = createScheduler({
    source: 'sinopac', systemNow: () => clock.now, tradingDay: '2026-12-17', usage, ledger: memoryLedger(), afterClose: () => true,
    halts: { load: async () => undefined, save: async () => {}, clear: async () => {} }, limits: { windowCount: 100_000 },
  });
  await scheduler.start();
  const requests: HistoryBarRequest[] = [];
  const source: { change?: ((r: HistoryBarRequest, bars: Bar[]) => Bar[] | undefined) | undefined } = {};
  const historyBars = async (r: HistoryBarRequest): Promise<AdapterResult<Bar[]>> => {
    requests.push(r);
    const from = o.earliest ?? '2025-10-01';
    // 查的範圍照標的交易日（轉接器濾的）：多給前後幾天再濾
    const bars = realDays(from, addDays(r.end, 7)).filter((d) => d >= addDays(r.start, -7)).flatMap(r.instrument === NEAR ? nearBars : nextBars)
      .filter((b) => b.tradingDay >= r.start && b.tradingDay <= r.end);
    const changed = source.change ? source.change(r, bars) : bars;
    return changed ? { ok: true, value: changed } : { ok: false, error: { code: 'disconnected', message: 'x' } };
  };
  const stops: (() => Promise<void> | void)[] = [];
  const sent: string[] = [];
  const list = [{ instrument: NEAR, kind: 'future' } as Instrument];
  const core = { scheduler, instrumentList: () => list, tradingDay: (o.day ?? '2026-12-17') as string | undefined, historyChanged: (market: string) => sent.push(market) };
  const host = { dataDir: dir, storage, log: { info() {}, warn() {} }, onStop: (fn: () => Promise<void>) => stops.push(fn), vault: () => ({ get: () => undefined }), core } as unknown as CommandHost;
  let tick: (() => Promise<void>) | undefined;
  const history = futuresHistory(host, { historyBars, systemNow: () => clock.now, setTimer: (fn) => { tick = fn; return 1; }, clearTimer: () => {}, calendar, continuous: [{ instrument: NEAR, next: NEXT }] });
  t.after(async () => { for (const s of stops) await s(); });
  const fireTick = async (): Promise<Status> => {
    await tick!();
    for (let i = 0; i < 6000 && history.busy(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(history.busy(), false, '沒跑完');
    return await history.commands['futures-history']!({}) as unknown as Status;
  };
  /** 一個晚上流量有上限（約一年多）：兩個晚上才補得完。 */
  const twoNights = async (): Promise<Status> => {
    clock.now = at('2026-12-16T14:40:00');
    core.tradingDay = '2026-12-16';
    assert.equal((await fireTick()).last.stopped, 'night');
    clock.now = at('2026-12-17T14:40:00');
    core.tradingDay = '2026-12-17';
    return fireTick();
  };
  const read = async (interval: '1m' | '1d') => (await storage.readBars({ instrument: NEAR, interval, from: 0, to: Number.MAX_SAFE_INTEGER })).bars;
  const rolls = async (now = clock.now) => continuousRolls(parseRolls(await storage.getMarketMeta(ROLLS_META))[NEAR] ?? {}, RULE, calendar.days('TAIFEX'), (y) => calendar.coversYear('TAIFEX', y), now);
  return { storage, scheduler, requests, source, clock, core, fireTick, twoNights, read, rolls, sent, history, calendar };
}

test('補歷史：1 分 K 照交易日往前補到最早、合成日 K（兩段）；休市日表沒有的 2025 年，假日前一晚的夜盤算進下一個交易日', async (t) => {
  const s = await setup(t);
  const status = await s.twoNights();
  assert.equal(status.last.stopped, 'finished');
  const daily = await s.read('1d');
  assert.deepEqual(daily.map((b) => b.tradingDay), realDays('2025-10-01', '2026-12-17'), '每個真的交易日一根，假日沒有');
  for (const bar of daily) {
    const minutes = nearBars(bar.tradingDay);
    assert.deepEqual([bar.open, bar.close, bar.volume, bar.start], [minutes[0]!.open, minutes.at(-1)!.close, minutes.reduce((sum, b) => sum + b.volume, 0), localToMicros('TAIFEX', bar.tradingDay)], bar.tradingDay);
    assert.deepEqual([bar.high, bar.low], [Math.max(...minutes.map((b) => b.high)), Math.min(...minutes.map((b) => b.low))]);
    assert.equal(bar.source, 'sinopac');
  }
  // 1 分 K 只留最近一年（那個月 1 日起）；國慶假期前後手算：10/9（四）15:00 的夜盤是 10/13（一）的
  const minute = await s.read('1m');
  assert.equal(minute[0]!.tradingDay, '2025-12-01');
  assert.equal(minute.find((b) => b.start === at('2025-12-24T15:00:00'))!.tradingDay, '2025-12-26', '行憲紀念日前一晚的夜盤');
  assert.equal(minute.find((b) => b.start === at('2025-12-25T04:59:00'))!.tradingDay, '2025-12-26', '跨午夜的那一半也是');
  assert.equal(daily.find((b) => b.tradingDay === '2025-10-13')!.open, nearBars('2025-10-13')[0]!.open);
  assert.equal(nearBars('2025-10-13')[0]!.start, at('2025-10-09T15:00:00'));
  assert.equal(status.progress[NEAR]!.earliest, '2025-10-01');
  assert.deepEqual(s.sent, ['taifex', 'taifex'], '一輪做完告訴裝置重拿一次');
});

test('換月的價差：每次結算日用近月與次月同一分鐘的收盤相減（到期的月份最後一分鐘 13:29）；一次只多查那一天', async (t) => {
  const s = await setup(t);
  const status = await s.twoNights();
  const expected = [
    ['2025-10-16', 40], ['2025-11-20', -25], ['2025-12-18', 60], ['2026-01-22', 35], ['2026-02-24', 80], ['2026-03-19', -15], ['2026-04-16', 20],
    ['2026-05-21', 10], ['2026-06-18', -150], ['2026-07-16', -90], ['2026-08-20', -45], ['2026-09-17', 30], ['2026-10-22', 25], ['2026-11-19', 50], ['2026-12-17', 70],
  ].map(([tradingDay, spread]) => ({ tradingDay, spread }));
  assert.deepEqual(await s.rolls(), expected);
  const asked = s.requests.filter((r) => r.instrument === NEXT);
  assert.deepEqual(asked.map((r) => [r.start, r.end]).sort(), SETTLED.slice(0, 15).map(([d]) => [d, d]).sort());
  // 核對：調平之後每一次換月的跳空都變小（只有個數、日期與是不是）
  const check = status.rolls[NEAR]!;
  assert.deepEqual([check.rolls, check.missing, check.latest], [15, [], { tradingDay: '2026-12-17', known: true, smaller: true }]);
  assert.equal(check.smaller, 15);
  assert.ok(!/\b2\d{4}\b/.test(JSON.stringify(check)), '不印價格');
  // 第二天晚上只查新的一天，換月不重查
  s.requests.length = 0;
  s.clock.now = at('2026-12-18T14:40:00');
  s.core.tradingDay = '2026-12-18';
  await s.fireTick();
  assert.deepEqual(s.requests.map((r) => [r.instrument, r.start, r.end]), [[NEAR, '2026-12-18', '2026-12-18']]);
});

test('結算日當天收盤後就抓好價差：清單裡有隔天那一次，換日之前裝置不用', async (t) => {
  const s = await setup(t, { day: '2026-12-16' });
  await s.fireTick();
  assert.deepEqual((await s.rolls()).at(-1), { tradingDay: '2026-12-17', spread: 70 });
  // 一月的結算日還沒到，不列
  assert.equal((await s.rolls()).some((r) => r.tradingDay > '2026-12-17'), false);
});

test('次月查不到、或回的和近月一模一樣：那一次沒有價差、標成缺的，其他的照算；隔晚再試，試滿就不再查', async (t) => {
  const s = await setup(t, { earliest: '2026-08-03' });
  s.source.change = (r, bars) => {
    if (r.instrument !== NEXT) return bars;
    if (r.start === '2026-10-21') return []; // 查不到
    if (r.start === '2026-11-18') return nearBars(r.start).map((b) => ({ ...b, instrument: NEXT })); // 來源已經換過去了
    return bars;
  };
  const status = await s.fireTick();
  const of = async (day: string) => (await s.rolls()).find((r) => r.tradingDay === day)?.spread;
  assert.deepEqual([await of('2026-09-17'), await of('2026-10-22'), await of('2026-11-19'), await of('2026-12-17')], [30, null, null, 70]);
  assert.deepEqual(status.rolls[NEAR]!.missing, ['2026-10-22', '2026-11-19']);
  const asks = () => s.requests.filter((r) => r.instrument === NEXT && r.start === '2026-10-21').length;
  assert.equal(asks(), 1, '同一個晚上只試一次');
  for (const day of ['2026-12-18', '2026-12-21', '2026-12-22', '2026-12-23']) {
    s.clock.now = at(`${day}T14:40:00`);
    s.core.tradingDay = day;
    await s.fireTick();
  }
  assert.equal(asks(), TRIES);
  // 從頭來：來源好了就補得到
  s.source.change = undefined;
  await s.history.commands['futures-history-reset']!({});
  await s.fireTick();
  assert.deepEqual([await of('2026-10-22'), await of('2026-11-19')], [25, 50]);
});

test('次月查失敗（斷線）：近月照補，這一輪不再問次月，10 分鐘後再試', async (t) => {
  const s = await setup(t, { earliest: '2026-08-03' });
  s.source.change = (r, bars) => (r.instrument === NEXT ? undefined : bars);
  const status = await s.fireTick();
  assert.equal(status.last.stopped, 'sourceFailed');
  assert.equal(status.progress[NEAR]!.earliest, '2026-08-03');
  assert.equal(s.requests.filter((r) => r.instrument === NEXT).length, 1);
  s.source.change = undefined;
  s.clock.now += 600_000_000;
  assert.equal((await s.fireTick()).last.stopped, 'finished');
  assert.equal((await s.rolls()).at(-1)!.spread, 70);
});

test('核心自己合的日 K 拿歷史的對一次：少了夜盤的那一根換掉；來源少一分鐘、核心有的也算進去', async (t) => {
  const s = await setup(t, { earliest: '2026-12-01' });
  const day = '2026-12-10';
  const all = nearBars(day);
  const core = (b: Bar): Bar => ({ ...b, source: 'core' });
  // 核心那一天只有日盤合的日 K；另外有一分鐘是來源沒有的（最高價在那裡）
  const only: Bar = { ...core(all[4]!), start: at(`${day}T10:00:00`), open: 30_000, high: 30_100, low: 29_990, close: 30_050, volume: 5 };
  s.storage.enqueueBars([{ table: 'bar', bar: only }, { table: 'bar', bar: { ...core(all[3]!), interval: '1d', start: localToMicros('TAIFEX', day), high: 1, volume: 1 } }]);
  await s.storage.flush();
  await s.fireTick();
  const bar = (await s.read('1d')).find((b) => b.tradingDay === day)!;
  assert.deepEqual([bar.source, bar.open, bar.high, bar.volume], ['sinopac', all[0]!.open, 30_100, all.reduce((sum, b) => sum + b.volume, 0) + 5]);
});

test('次月只有某一次一直查不到：不擋住更早的；一個晚上最多失敗幾次，之後不再每 10 分鐘問', async (t) => {
  const s = await setup(t, { earliest: '2026-08-03' });
  s.source.change = (r, bars) => (r.instrument === NEXT && r.start === '2026-12-16' ? undefined : bars);
  assert.equal((await s.fireTick()).last.stopped, 'sourceFailed');
  for (let i = 0; i < 5; i++) { s.clock.now += 600_000_000; await s.fireTick(); }
  assert.deepEqual((await s.rolls()).slice(-4).map((r) => r.spread), [30, 25, 50, null]);
  assert.equal(s.requests.filter((r) => r.instrument === NEXT && r.start === '2026-12-16').length, FAILURES);
});

for (const [name, missing] of [['日盤最後一分鐘', (b: Bar) => b.start === at('2026-12-17T13:44:00')], ['整段夜盤', (b: Bar) => b.start < at('2026-12-17T08:45:00')], ['第一分鐘', (b: Bar) => b.start === at('2026-12-16T15:00:00')]] as [string, (b: Bar) => boolean][]) {
  test(`來源當天少了${name}、核心都有：日 K 還是完整的`, async (t) => {
    const s = await setup(t, { earliest: '2026-12-01' });
    const all = nearBars('2026-12-17');
    s.storage.enqueueBars(all.map((b) => ({ table: 'bar', bar: { ...b, source: 'core' } })));
    await s.storage.flush();
    s.source.change = (r, bars) => bars.filter((b) => !missing(b));
    await s.fireTick();
    const bar = (await s.read('1d')).at(-1)!;
    assert.deepEqual([bar.tradingDay, bar.open, bar.close, bar.volume], ['2026-12-17', all[0]!.open, all.at(-1)!.close, all.reduce((sum, b) => sum + b.volume, 0)]);
  });
}

test('來源當天只給夜盤、核心也沒有日盤：不寫只有夜盤的日 K，下一個晚上再查那一天', async (t) => {
  const s = await setup(t, { earliest: '2026-12-01' });
  s.source.change = (r, bars) => bars.filter((b) => b.start < at('2026-12-17T08:45:00'));
  const status = await s.fireTick();
  assert.equal((await s.read('1d')).at(-1)!.tradingDay, '2026-12-16');
  assert.equal(status.progress[NEAR]!.through, '2026-12-16');
  s.source.change = undefined;
  s.clock.now = at('2026-12-18T14:40:00');
  s.core.tradingDay = '2026-12-18';
  await s.fireTick();
  assert.deepEqual((await s.read('1d')).slice(-2).map((b) => [b.tradingDay, b.volume]), ['2026-12-17', '2026-12-18'].map((d) => [d, nearBars(d).reduce((sum, b) => sum + b.volume, 0)]));
});

test('結算日來源在 13:30 之後接著給新的月份：那幾根不存，日 K 收在到期的月份、價差照算', async (t) => {
  const s = await setup(t, { day: '2026-12-16', earliest: '2026-12-01' });
  const month = monthOf('2026-12-16');
  s.source.change = (r, bars) => (r.instrument === NEAR ? [...bars, ...contractBars('2026-12-16', month + 1, NEAR, false).slice(-1)] : bars);
  await s.fireTick();
  const old = nearBars('2026-12-16');
  assert.equal((await s.read('1m')).at(-1)!.start, at('2026-12-16T13:29:00'));
  assert.equal((await s.read('1d')).at(-1)!.close, old.at(-1)!.close);
  assert.equal((await s.rolls()).at(-1)!.spread, 70);
});

test('結算日來源整天都換成新的月份了：核心收到的不蓋掉，價差照核心的到期月份算', async (t) => {
  const s = await setup(t, { day: '2026-12-16', earliest: '2026-12-01' });
  const month = monthOf('2026-12-16');
  const minutes = (k: number, id: string): Bar[] => Array.from({ length: 12 }, (_, i) => ({ ...contractBars('2026-12-16', k, id, true).at(-1)!, start: at('2026-12-16T13:18:00') + i * 60_000_000, volume: 9 + i }));
  const old = [...nearBars('2026-12-16').slice(0, 4), ...minutes(month, NEAR)].map((b) => ({ ...b, source: 'core' }));
  s.storage.enqueueBars(old.map((bar) => ({ table: 'bar', bar })));
  await s.storage.flush();
  s.source.change = (r, bars) => [...bars.filter((b) => b.tradingDay !== '2026-12-16'), ...(r.end < '2026-12-16' ? [] : [...contractBars('2026-12-16', month + 1, r.instrument, true).slice(0, 4), ...minutes(month + 1, r.instrument)])];
  await s.fireTick();
  assert.deepEqual((await s.read('1m')).filter((b) => b.tradingDay === '2026-12-16').map((b) => [b.start, b.close, b.source]), old.map((b) => [b.start, b.close, 'core']));
  assert.equal((await s.read('1d')).at(-1)!.close, old.at(-1)!.close);
  assert.equal((await s.rolls()).at(-1)!.spread, 70);
});

test('核心和來源的收盤只是有高有低、或只比得到幾分鐘：不當成換過去了，照來源的', async (t) => {
  for (const [count, off] of [[12, (i: number) => (i % 2 ? 1 : -1)], [12, (i: number) => (i < 5 ? 1 : 0)], [6, () => 1]] as [number, (i: number) => number][]) {
    const s = await setup(t, { day: '2026-12-16', earliest: '2026-12-01' });
    const all = nearBars('2026-12-16');
    const minutes = Array.from({ length: count }, (_, i) => ({ ...all.at(-1)!, start: at('2026-12-16T13:30:00') - (count - i) * 60_000_000 }));
    s.storage.enqueueBars(minutes.map((b, i) => ({ table: 'bar', bar: { ...b, close: b.close + off(i), source: 'core' } })));
    await s.storage.flush();
    s.source.change = (r, bars) => (r.instrument === NEAR ? [...bars.filter((b) => b.start < minutes[0]!.start), ...minutes.filter((b) => r.end >= b.tradingDay)] : bars);
    await s.fireTick();
    assert.ok((await s.read('1m')).filter((b) => b.tradingDay === '2026-12-16').every((b) => b.source === 'sinopac'), `${count} 分鐘`);
    assert.equal((await s.read('1d')).at(-1)!.open, all[0]!.open);
  }
});

test('結算日收盤之後，資料庫裡已經有新的月份的 K 棒：不合進那天的日 K', async (t) => {
  const s = await setup(t, { day: '2026-12-16', earliest: '2026-12-01' });
  const late = contractBars('2026-12-16', monthOf('2026-12-16') + 1, NEAR, false).at(-1)!;
  s.storage.enqueueBars([{ table: 'bar', bar: { ...late, source: 'core' } }]);
  await s.storage.flush();
  await s.fireTick();
  assert.equal((await s.read('1d')).at(-1)!.close, nearBars('2026-12-16').at(-1)!.close);
});

for (const first of ['2026-12-16', '2026-12-15', '2026-12-14']) {
  test(`${first === '2026-12-14' ? '平常的日子' : '結算日'}來源當晚只到早上（${first === '2026-12-16' ? '第一次補' : '前一晚已經補好'}）：下一個晚上再查那一天，日 K 與價差都補齊`, async (t) => {
    const day = first === '2026-12-14' ? '2026-12-15' : '2026-12-16';
    const s = await setup(t, { day: first, earliest: '2026-12-01' });
    const night = async (d: string) => { s.clock.now = at(`${d}T14:40:00`); s.core.tradingDay = d; return s.fireTick(); };
    if (first !== day) await night(first);
    s.source.change = (r, bars) => bars.filter((b) => b.start < at(`${day}T09:00:00`));
    const status = await night(day);
    assert.equal(status.progress[NEAR]!.through, before(day), '還沒收完：那一天不算補過');
    if (day === '2026-12-16') assert.equal((await s.rolls()).at(-1)!.spread, null, '不拿早上的分鐘算');
    s.source.change = undefined;
    await night('2026-12-17');
    assert.equal((await s.rolls()).at(-1)!.spread, 70);
    assert.equal((await s.read('1d')).find((b) => b.tradingDay === day)!.close, nearBars(day).at(-1)!.close);
  });
}

test('清單裡一直沒有台指期：全市場 1 分 K 等過一次就輪得到；有的時候，做完才輪到', async (t) => {
  const s = await setup(t, { earliest: '2026-12-01' });
  assert.equal(s.history.wantsTurn(), true);
  const list = s.core.instrumentList();
  const [future] = list.splice(0);
  await s.fireTick();
  assert.equal(s.history.wantsTurn(), false);
  list.push(future!);
  assert.equal((await s.fireTick()).last.stopped, 'finished', '出現了照樣補');
});

test('已知有資料的那天也回空：停下來隔晚再試，不停掉台股當天的查詢', async (t) => {
  const s = await setup(t, { earliest: '2026-08-03' });
  s.source.change = (r, bars) => (r.end <= '2026-11-25' || (r.start === r.end && r.instrument === NEAR) ? [] : bars);
  assert.equal((await s.fireTick()).last.stopped, 'sourceEmpty');
  assert.equal(s.scheduler.halted, false);
});

test('核心收到的 1 分 K 和來源的不一樣：不是結算日就照來源的', async (t) => {
  const s = await setup(t, { earliest: '2026-12-01' });
  const b = nearBars('2026-12-10').at(-1)!;
  s.storage.enqueueBars([{ table: 'bar', bar: { ...b, source: 'core', close: 1, low: 1 } }]);
  await s.storage.flush();
  await s.fireTick();
  assert.deepEqual((await s.read('1m')).filter((x) => x.start === b.start).map((x) => [x.source, x.close]), [['sinopac', b.close]]);
});

test('伺服器關了兩個多月：往後一段一段補，從有資料的最後一天之後接（那一段最後的假日前可能有夜盤）', async (t) => {
  const s = await setup(t, { day: '2026-10-05', earliest: '2026-10-01' });
  await s.fireTick();
  s.requests.length = 0;
  s.clock.now = at('2026-12-17T14:40:00');
  s.core.tradingDay = '2026-12-17';
  await s.fireTick();
  // 10/6 起 27 天到 11/1（日）：最後有資料的是 10/30（五）
  assert.deepEqual(s.requests.filter((r) => r.instrument === NEAR).slice(0, 3).map((r) => [r.start, r.end]), [['2026-10-06', '2026-11-01'], ['2026-10-31', '2026-11-26'], ['2026-11-27', '2026-12-17']]);
  assert.deepEqual((await s.read('1d')).map((b) => b.tradingDay), realDays('2026-10-01', '2026-12-17'));
});

test('清單裡還沒有台指期（期貨沒打開、剛開機）：不查；關掉自動也不查', async (t) => {
  const s = await setup(t, { earliest: '2026-12-01' });
  const list = s.core.instrumentList();
  const [future] = list.splice(0);
  assert.equal((await s.fireTick()).last.stopped, 'noFutures');
  list.push(future!);
  await s.history.commands['futures-history-auto']!({ on: false });
  await s.fireTick();
  assert.equal(s.requests.length, 0);
  await s.history.commands['futures-history-auto']!({ on: true });
  assert.equal((await s.fireTick()).last.stopped, 'finished');
});

test('placeNights：表有的年份照行事曆；表沒有的年份，後面沒有日盤的夜盤先不要', () => {
  const market = calendar2026.days('TAIFEX');
  const covers = (y: number) => y >= 2026;
  const night = nearBars('2025-10-13').slice(0, 3); // 標在 10/10（假日）
  assert.ok(night.every((b) => b.tradingDay === '2025-10-10'));
  assert.deepEqual(placeNights(night, market, covers), []);
  assert.deepEqual([...new Set(placeNights([...nearBars('2025-10-13'), ...nearBars('2025-10-09')], market, covers).map((b) => b.tradingDay))].sort(), ['2025-10-09', '2025-10-13']);
  // 2026 年只有夜盤（日盤還沒收）：照行事曆，不移
  const half = nearBars('2026-12-10').slice(0, 3);
  assert.deepEqual(placeNights(half, market, covers), half);
});

test('spreadOf：最後一個兩邊都有的分鐘；差太多、沒有同一分鐘的不算', () => {
  const s = (start: number, close: number, volume = 1) => ({ start, open: close, high: close, low: close, close, volume });
  const b = (start: number, close: number, volume = 1) => ({ ...s(start, close, volume) }) as unknown as Bar;
  assert.equal(spreadOf([s(1, 100), s(2, 103), s(3, 107)], [b(1, 105), b(2, 109), b(4, 200)]), 6);
  assert.equal(spreadOf([s(1, 1000), s(2, 1000)], [b(1, 1000), b(2, 1000, 2)]), 0, '價格一樣、量不一樣：真的沒有價差');
  assert.equal(spreadOf([s(1, 1000), s(2, 1000)], [b(1, 1000), b(2, 1000)]), undefined, '每一根都一模一樣：同一個月份');
  assert.equal(spreadOf([s(1, 100)], [b(2, 100)]), undefined);
  assert.equal(spreadOf([s(1, 1000)], [b(1, 1101)]), undefined);
  assert.equal(spreadOf([s(1, 1000)], [b(1, 1100)]), 100);
});

test('continuousRolls：結算日遇到休市（含使用者標的）順延；標了之後舊的那一天的價差不用', () => {
  const calendar = createCalendar(holidayTables());
  const run = (stored: Parameters<typeof continuousRolls>[0], now: string) => continuousRolls(stored, RULE, calendar.days('TAIFEX'), (y) => calendar.coversYear('TAIFEX', y), at(now)).slice(-2);
  assert.deepEqual(run({ '2026-12-16': { spread: 5 } }, '2026-12-16T15:00:00'), [{ tradingDay: '2026-11-19', spread: null }, { tradingDay: '2026-12-17', spread: 5 }]);
  calendar.markClosed('TAIFEX', '2026-12-16');
  assert.deepEqual(run({ '2026-12-16': { spread: 5 } }, '2026-12-17T15:00:00'), [{ tradingDay: '2026-11-19', spread: null }, { tradingDay: '2026-12-18', spread: null }]);
  // 表沒有的年份：新的月份第一個交易日照存著的（行事曆不知道 2025-01-23 起放春節），沒存才照行事曆
  const old = continuousRolls({ '2025-01-22': { spread: 5, day: '2025-02-03' }, '2025-03-19': { spread: 6 } }, RULE, calendar.days('TAIFEX'), (y) => calendar.coversYear('TAIFEX', y), at('2026-12-17T15:00:00')).slice(0, 2);
  assert.deepEqual(old, [{ tradingDay: '2025-02-03', spread: 5 }, { tradingDay: '2025-03-20', spread: 6 }]);
  assert.deepEqual(parseRolls('壞掉'), {});
});
