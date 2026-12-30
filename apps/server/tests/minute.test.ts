// 全市場 1 分 K（docs/tasks/minute-kbars.md 3.2～3.6）：收盤後存當天全市場的、往前回補、量流量、找來源最早的日子，
// 回空與失敗時怎麼停。用真的儲存與查詢的排程，假的來源（自編代號）。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { AdapterResult, Bar, HistoryBarRequest, Instrument, Snapshot, SourceUsage } from '@istock/sdk';
import { addDays, localToMicros } from '@istock/sdk';
import { createScheduler, memoryLedger } from '../src/core/scheduler.ts';
import type { SchedulerLimits } from '../src/core/scheduler.ts';
import { dayComplete, minuteCollector, previousWindow, windowOf } from '../src/sources/minute.ts';
import { minuteDirty } from '../src/sources/minute-dirty.ts';
import { minuteKeepFrom } from '../src/sources/kbars-minute.ts';
import type { CommandHost } from '../src/server.ts';
import { openTestStorage, tempDir } from './harness.ts';

const A = 'TWSE:000071';
const B = 'TWSE:000072';
const C = 'TPEX:000073';
const inst = (id: string): Instrument => ({
  type: 'instrument', v: 0, ts: 0, instrument: id, symbol: id.split(':')[1]!, venue: id.split(':')[0]!, name: id, kind: 'stock', currency: 'TWD', priceDecimals: 2, lotSize: 1000, tickRule: 'TW',
} as Instrument);
const venueOf = (id: string) => id.split(':')[0] as 'TWSE' | 'TPEX';
const ids = (n: number, prefix: string) => Array.from({ length: n }, (_, k) => `TWSE:${prefix}${String(k).padStart(2, '0')}`);

/** 一天三根：09:00、10:00、13:29（收盤那一根）。 */
const dayBars = (id: string, day: string, source = 'sinopac'): Bar[] => [[9, 0], [10, 0], [13, 29]].map(([h, m], n) => {
  const start = localToMicros(venueOf(id), day, h, m);
  return { type: 'bar', v: 0, instrument: id, source, interval: '1m', start, ts: start + 60_000_000, tradingDay: day, open: 1000 + n, high: 1010 + n, low: 990, close: 1000 + n, volume: 1000, final: true };
});
const daily = (id: string, day: string, volume = 1000): Bar => ({
  type: 'bar', v: 0, instrument: id, source: 'exchange', interval: '1d', ts: localToMicros(venueOf(id), day, 13, 30), start: localToMicros(venueOf(id), day), tradingDay: day,
  open: 1000, high: 1012, low: 990, close: 1002, volume, final: true,
});
const weekdays = (from: string, to: string) => {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) { const w = new Date(`${d}T00:00:00Z`).getUTCDay(); if (w !== 0 && w !== 6) out.push(d); }
  return out;
};

interface Setup {
  day: string;
  list?: string[];
  /** 今天的成交量（沒寫的是 1000 加上它在清單裡的位置：清單裡越後面成交量越大）。 */
  volumes?: Record<string, number>;
  /** 官方日 K 從哪天起（每個工作天都有成交，到 day 的前一天）；不給就不放。 */
  dailyFrom?: string;
  /** 來源有沒有這一檔這一天的 1 分 K（預設都有）。 */
  has?: (id: string, day: string) => boolean;
  /** 這個請求失敗（斷線）。 */
  fail?: (r: HistoryBarRequest) => boolean;
  usageFails?: boolean;
  limitBytes?: number;
  /** 每檔每天真正的流量。 */
  bytesPerDay?: number;
  limits?: Partial<SchedulerLimits>;
  /** 時間（當地的時、分），預設 15:00。 */
  at?: [number, number];
  autoStart?: boolean;
  /** 這幾檔是指數（index-history.ts 另外收，這裡不查）。 */
  indexes?: string[];
  /** 指數的歷史 K 正在收。 */
  indexBusy?: { v: boolean };
  /** 指數的歷史 K 今晚該先輪到它。 */
  indexFirst?: { v: boolean };
}

interface Status {
  running: boolean;
  auto: boolean;
  last: { stopped: string; controls: number; today: { requested: number; skipped: number; written: number; empty: number }; backfill: { requested: number; empty: number; windows: number; failed: number } };
  cost: { bytesPerStockDay: number | null; stockDays: number };
  backfill: { cursor?: string; earliest?: string; windowsDone: number; recentThrough?: string; retry: number; keepFrom: string };
  scheduler: { ledgerBytes: number; usedBytes: number; budgetBytes: number };
}

async function setup(t: TestContext, o: Setup) {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir });
  const clock = { now: localToMicros('TWSE', o.day, ...(o.at ?? [15, 0])) };
  let used = 0;
  const usage = async (): Promise<AdapterResult<SourceUsage>> => (o.usageFails
    ? { ok: false, error: { code: 'disconnected', message: 'x' } }
    : { ok: true, value: { connections: 1, bytes: used, limitBytes: o.limitBytes ?? 500_000_000, remainingBytes: 0 } });
  const scheduler = createScheduler({
    source: 'sinopac', systemNow: () => clock.now, tradingDay: o.day, usage, ledger: memoryLedger(), afterClose: () => true,
    halts: { load: async () => undefined, save: async () => {}, clear: async () => {} },
    limits: { windowCount: 10_000, ...o.limits },
  });
  await scheduler.start();
  const names = o.list ?? [A, B, C];
  const list = names.map((id) => (o.indexes?.includes(id) ? { ...inst(id), kind: 'index' } as Instrument : inst(id)));
  const volumes = o.volumes ?? Object.fromEntries(names.map((id, n) => [id, 1000 + n]));
  const snapshots = new Map(list.map((i) => [i.instrument, { tradingDay: o.day, volume: volumes[i.instrument] ?? 0 } as Snapshot]));
  if (o.dailyFrom) await storage.importDailyBars(names.flatMap((id) => weekdays(o.dailyFrom!, addDays(o.day, -1)).map((d) => daily(id, d))));
  const requests: HistoryBarRequest[] = [];
  const historyBars = async (r: HistoryBarRequest): Promise<AdapterResult<Bar[]>> => {
    requests.push(r);
    if (o.fail?.(r)) return { ok: false, error: { code: 'disconnected', message: 'x' } };
    const days = weekdays(r.start, r.end).filter((d) => o.has?.(r.instrument, d) ?? true);
    used += days.length * (o.bytesPerDay ?? 10_000);
    return { ok: true, value: days.flatMap((d) => dayBars(r.instrument, d)) };
  };
  const stops: (() => Promise<void> | void)[] = [];
  const host = {
    dataDir: dir, storage, log: { info() {}, warn() {} }, onStop: (fn: () => Promise<void>) => stops.push(fn), vault: () => ({ get: () => undefined }),
    core: { scheduler, instrumentList: () => list, snapshots: { get: (id: string) => snapshots.get(id) }, tradingDay: o.day },
  } as unknown as CommandHost;
  let tick: (() => Promise<void>) | undefined;
  const open = () => minuteCollector(host, {
    historyBars, usage, systemNow: () => clock.now, autoStart: o.autoStart ?? false, ...(o.indexBusy ? { indexBusy: () => o.indexBusy!.v } : {}), ...(o.indexFirst ? { indexFirst: () => o.indexFirst!.v } : {}),
    setTimer: (fn) => { tick = fn; return 1; }, clearTimer: () => {},
  });
  let collector = open();
  /** 伺服器重開：記憶體裡的都沒了，資料庫還在。 */
  const restart = () => { collector = open(); };
  t.after(async () => { for (const s of stops) await s(); });
  const status = async () => await collector.commands['minute-status']!({}) as unknown as Status;
  const settle = async () => {
    for (let i = 0; i < 4000; i++) {
      const s = await status();
      if (!s.running) return s;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('沒跑完');
  };
  const runOnce = async (args: Record<string, unknown> = {}) => {
    assert.deepEqual(await collector.commands['minute-run']!(args), { result: 'started' });
    return settle();
  };
  /** 自動的那一次檢查（每 10 分鐘那一下）：等檢查看完（要先讀磁碟上的設定）再看有沒有在跑，不靠猜要等幾毫秒。 */
  const fireTick = async () => { await tick!(); return settle(); };
  return { storage, requests, runOnce, collector, restart, clock, scheduler, status, fireTick, used: () => used };
}

test('windowOf：半個月一段，往前一段一段接得起來', () => {
  assert.deepEqual(windowOf('2026-02-10'), { start: '2026-02-01', end: '2026-02-15' });
  assert.deepEqual(windowOf('2026-02-20'), { start: '2026-02-16', end: '2026-02-28' });
  assert.deepEqual(windowOf('2024-02-29'), { start: '2024-02-16', end: '2024-02-29' });
  assert.deepEqual(windowOf('2026-12-31'), { start: '2026-12-16', end: '2026-12-31' });
  assert.deepEqual(previousWindow('2026-03-01'), { start: '2026-02-16', end: '2026-02-28' });
  assert.deepEqual(previousWindow('2026-03-16'), { start: '2026-03-01', end: '2026-03-15' });
});

test('dayComplete：有來源的、沒有伺服器自己合成的就算有了（不看最後一根的時間：冷門的最後一筆成交可能很早）', () => {
  assert.equal(dayComplete({ core: 0, history: 3 }), true);
  assert.equal(dayComplete({ core: 0, history: 1 }), true);
  assert.equal(dayComplete({ core: 1, history: 3 }), false);
  assert.equal(dayComplete({ core: 2, history: 0 }), false);
  assert.equal(dayComplete(undefined), false);
});

test('3.4 收盤後存當天全市場：有成交的每一檔查一次，沒成交的不查；已經有整天的不重查；寫過的月份記成要重出；伺服器自己合成的整天換掉', async (t) => {
  const s = await setup(t, { day: '2026-12-08', volumes: { [A]: 5000, [B]: 3000, [C]: 0 }, has: (_id, d) => d >= '2026-12-08' });
  // B 已經有整天的歷史 K；A 只有伺服器自己合成的那幾根，還多一根來源沒有的 11:11（量 0）。
  await s.storage.importMinuteBars(dayBars(B, '2026-12-08'));
  const extra = { ...dayBars(A, '2026-12-08', 'core')[0]!, start: localToMicros('TWSE', '2026-12-08', 11, 11), volume: 0 };
  s.storage.enqueueBars([...dayBars(A, '2026-12-08', 'core'), extra].map((bar) => ({ table: 'bar', bar })));
  await s.storage.flush();
  const st = await s.runOnce();
  const today = s.requests.filter((r) => r.start === '2026-12-08' && r.end === '2026-12-08');
  assert.deepEqual(today.map((r) => r.instrument), [A], 'B 已經有了、C 沒成交');
  assert.deepEqual([st.last.today.requested, st.last.today.skipped], [1, 1]);
  const got = await s.storage.readBars({ instrument: A, interval: '1m', from: localToMicros('TWSE', '2026-12-08'), to: localToMicros('TWSE', '2026-12-09') });
  assert.deepEqual(got.bars.map((b) => b.source), ['sinopac', 'sinopac', 'sinopac'], '伺服器自己合成的被換掉，來源沒有的那一分鐘也刪掉');
  assert.deepEqual(await minuteDirty(s.storage), ['2026-12']);
});

test('指數不查（index-history.ts 另外收）：當天的成交量最大、有官方日 K 也一樣', async (t) => {
  const s = await setup(t, { day: '2026-12-08', volumes: { [A]: 9000, [B]: 3000, [C]: 1000 }, indexes: [A], dailyFrom: '2026-11-20' });
  const st = await s.runOnce();
  assert.ok(s.requests.length > 0);
  assert.ok(s.requests.every((r) => r.instrument !== A), s.requests.filter((r) => r.instrument === A).map((r) => `${r.start}～${r.end}`).join(','));
  assert.equal(st.last.today.requested, 2);
});

test('台指期不查、也不拿來對照：全市場 1 分 K 照台股的收盤收，期貨的一天在 15:00 就換了（台指期第 3 段）', async (t) => {
  const s = await setup(t, { day: '2026-12-08', list: [A, B, 'TAIFEX:TXFR1'], volumes: { [A]: 3000, [B]: 1000, 'TAIFEX:TXFR1': 90_000 }, dailyFrom: '2026-11-20', has: (id) => id === 'TAIFEX:TXFR1' });
  const st = await s.runOnce();
  assert.ok(s.requests.length > 0);
  assert.ok(s.requests.every((r) => r.instrument !== 'TAIFEX:TXFR1'), s.requests.map((r) => `${r.instrument} ${r.start}`).join(','));
  assert.equal(st.last.today.requested, 2);
});

test('指數的歷史 K 正在收時不開始（手動回 indexBusy、自動的等下一次）', async (t) => {
  const indexBusy = { v: true };
  const s = await setup(t, { day: '2026-12-08', autoStart: true, indexBusy });
  assert.deepEqual(await s.collector.commands['minute-run']!({}), { result: 'indexBusy' });
  await s.collector.commands['minute-auto']!({ on: true });
  await s.fireTick();
  assert.equal(s.requests.length, 0);
  indexBusy.v = false;
  await s.fireTick();
  assert.ok(s.requests.length > 0);
});

test('指數今晚該先輪到它：自動的那一次讓，手動的 minute-run 照跑', async (t) => {
  const indexFirst = { v: true };
  const s = await setup(t, { day: '2026-12-08', autoStart: true, indexFirst });
  await s.collector.commands['minute-auto']!({ on: true });
  await s.fireTick();
  assert.equal(s.requests.length, 0);
  assert.deepEqual(await s.collector.commands['minute-run']!({ max: 1 }), { result: 'started' });
});

test('3.4 來源的結果少了合成的有成交的那一分鐘：合成的留著、那一天不算有了，下一輪再查', async (t) => {
  const s = await setup(t, { day: '2026-12-08', list: [A], has: (_id, d) => d >= '2026-12-08' });
  const traded = { ...dayBars(A, '2026-12-08', 'core')[0]!, start: localToMicros('TWSE', '2026-12-08', 11, 11) };
  s.storage.enqueueBars([...dayBars(A, '2026-12-08', 'core'), traded].map((bar) => ({ table: 'bar', bar })));
  await s.storage.flush();
  await s.runOnce();
  const got = await s.storage.readBars({ instrument: A, interval: '1m', from: localToMicros('TWSE', '2026-12-08'), to: localToMicros('TWSE', '2026-12-09') });
  assert.ok(got.bars.some((b) => b.source === 'core' && b.start === traded.start), '合成的 11:11 留著');
  await s.runOnce();
  assert.equal(s.requests.filter((r) => r.start === '2026-12-08' && r.end === '2026-12-08').length, 2, '下一輪再查');
});

test('3.4 當天的那一輪：一檔冷門的查到空的不停，照樣做；回補的進度存在 market.sqlite', async (t) => {
  const list = ids(4, '00003');
  const s = await setup(t, { day: '2026-12-08', list, volumes: { [list[0]!]: 10, [list[1]!]: 400, [list[2]!]: 300, [list[3]!]: 200 }, has: (id) => id !== list[0] });
  const st = await s.runOnce();
  assert.equal(st.last.today.requested, 4, '冷門的排最後，查到空的也沒有停');
  assert.equal(st.last.today.empty, 1);
  assert.equal(s.scheduler.status().halted, undefined, '沒有停掉當天的查詢');
  assert.ok(await s.storage.getMarketMeta('minute.backfill'), '進度跟著行情放（刪掉 market.sqlite 就從頭）');
  assert.equal(await s.storage.getSetting('minute.backfill'), undefined);
});

test('3.5 往前回補：官方日 K 有成交、又缺的才查，一次一檔半個月；進度存起來，再跑一次已經有的不重查', async (t) => {
  const s = await setup(t, { day: '2026-12-08', volumes: { [A]: 5000, [B]: 3000, [C]: 100 } });
  // 官方日 K：A、C 在 11/16～12/05 每個工作天都有成交；B 只有 12/01。
  const days = weekdays('2026-11-16', '2026-12-05');
  await s.storage.importDailyBars([...days.flatMap((d) => [daily(A, d), daily(C, d)]), daily(B, '2026-12-01')]);
  const st = await s.runOnce();
  const ranges = s.requests.filter((r) => r.start !== r.end || r.start !== '2026-12-08').map((r) => `${r.instrument}|${r.start}|${r.end}`);
  assert.ok(ranges.includes(`${A}|2026-12-01|2026-12-04`), ranges.join(' '));
  assert.ok(ranges.includes(`${B}|2026-12-01|2026-12-01`), '只查有成交的那幾天');
  assert.ok(ranges.includes(`${A}|2026-11-16|2026-11-30`));
  assert.ok(ranges.includes(`${C}|2026-11-16|2026-11-30`));
  assert.equal(st.last.stopped, 'noDaily', '11/01 那一段沒有官方日 K：停在那裡，下一輪再看');
  assert.equal(st.backfill.cursor, '2026-11-01');
  assert.equal(st.backfill.recentThrough, '2026-12-07');
  const n = s.requests.length;
  await s.runOnce();
  const again = s.requests.slice(n).filter((r) => !(r.start === '2026-12-08' && r.end === '2026-12-08'));
  assert.deepEqual(again, [], '再跑一次：已經有的不重查');
});

test('3.5 伺服器關了一個多月：最近那幾段一直看到上次看完的那一段，中間的洞都補', async (t) => {
  const s = await setup(t, { day: '2027-01-20', list: [A], dailyFrom: '2026-10-01' });
  // 上次 12/08 看完最近那幾段、游標已經到 9/16；之後一個多月沒開。
  await s.storage.setMarketMeta('minute.backfill', JSON.stringify({ cursor: '2026-09-16', windowsDone: 4, recentThrough: '2026-12-07' }));
  await s.storage.importMinuteBars(weekdays('2026-10-01', '2026-12-07').flatMap((d) => dayBars(A, d)));
  await s.runOnce();
  const asked = s.requests.filter((r) => r.start !== r.end || r.start !== '2027-01-20').map((r) => r.start);
  assert.deepEqual(asked.sort(), ['2026-12-08', '2026-12-16', '2027-01-01', '2027-01-18'], '12/08 以後那幾段都看了');
});

test('3.6 來源最早的日子：一段裡照成交量排前面的 20 檔都查到空的、成交量最大的那一檔最近一天有資料，就記下、不再往前；minute-reset 清掉', async (t) => {
  const s = await setup(t, { day: '2026-12-08', list: ids(25, '00001'), dailyFrom: '2026-10-01', has: (_id, d) => d >= '2026-11-16' });
  const st = await s.runOnce();
  assert.equal(st.backfill.earliest, '2026-11-16');
  assert.equal(st.last.stopped, 'finished');
  const n = s.requests.length;
  await s.runOnce();
  assert.equal(s.requests.slice(n).filter((r) => r.start < '2026-11-16').length, 0, '不再往前');
  assert.deepEqual(await s.collector.commands['minute-reset']!({}), { result: 'ok' });
  assert.equal((await s.status()).backfill.earliest, undefined);
});

test('3.6 一段裡已經有幾檔有資料，排在後面的 20 檔冷門的連續空的：不算到了最早的日子，確認來源好好的就接著往前', async (t) => {
  const list = ids(45, '00004');
  // 清單裡前 20 檔成交量最小（排在後面），來源沒有它們的。
  const cold = new Set(list.slice(0, 20));
  const s = await setup(t, { day: '2026-12-08', list, dailyFrom: '2026-10-01', has: (id) => !cold.has(id) });
  const st = await s.runOnce();
  assert.equal(st.backfill.earliest, undefined, st.last.stopped);
  assert.equal(st.last.stopped, 'noDaily', '一直做到官方日 K 的起點');
  assert.equal(st.backfill.cursor, '2026-09-16');
  assert.ok(st.last.controls >= 1, '連續空的有查對照');
});

test('3.6 來源一律回空（超過流量、被停）：連續 5 檔空的就查一次對照，對照也空就停掉當天的查詢；不記成最早的日子', async (t) => {
  const s = await setup(t, { day: '2026-12-08', list: ids(30, '00005'), dailyFrom: '2026-10-01', has: () => false });
  const st = await s.runOnce();
  assert.equal(st.last.stopped, 'sourceEmpty');
  assert.equal(s.scheduler.status().halted?.reason, 'empty', '對照查到空的：照排程的規則停掉當天的查詢');
  assert.equal(st.backfill.earliest, undefined);
  assert.equal(s.requests.length, 6, '5 檔空的加 1 次對照');
});

test('3.6 回補的最後幾檔是空的：推進之前先確認來源好好的；手動給的請求數用完就停', async (t) => {
  let broken = false;
  const s = await setup(t, { day: '2026-12-08', list: ids(3, '00006'), dailyFrom: '2026-11-16', has: () => !broken });
  const st0 = await s.runOnce({ max: 3 });
  assert.equal(st0.last.stopped, 'max');
  assert.equal(s.requests.length, 3);
  // 回補的時候來源開始一律回空。
  broken = true;
  const st = await s.runOnce();
  assert.equal(st.last.stopped, 'sourceEmpty');
  assert.equal(st.backfill.cursor, '2026-11-01', '游標沒有往前');
  assert.equal(st.backfill.recentThrough, undefined, '最近那幾段沒算看完');
});

test('查失敗的段記下來之後再看；連續 5 個失敗就停這一輪（不把預算記光），下一個 10 分鐘再試', async (t) => {
  const list = ids(3, '00007');
  let failing: (r: HistoryBarRequest) => boolean = (r) => r.instrument === list[0] && r.start === '2026-11-16';
  const s = await setup(t, { day: '2026-12-08', list, dailyFrom: '2026-11-02', fail: (r) => failing(r), autoStart: true });
  await s.collector.commands['minute-auto']!({ on: true });
  const st = await s.fireTick();
  assert.equal(st.last.stopped, 'noDaily');
  assert.equal(st.backfill.retry, 1, '11/16 那一段有一檔失敗');
  failing = () => false;
  const again = await s.runOnce();
  assert.equal(again.backfill.retry, 0, '再看一次補到了就拿掉');
  assert.ok(s.requests.filter((r) => r.instrument === list[0] && r.start === '2026-11-16').length >= 2);

  const down = await setup(t, { day: '2026-12-08', list: ids(30, '00008'), fail: () => true, autoStart: true });
  await down.collector.commands['minute-auto']!({ on: true });
  const st2 = await down.fireTick();
  assert.equal(st2.last.stopped, 'sourceFailed');
  assert.equal(down.requests.length, 5);
  down.clock.now += 10 * 60_000_000;
  await down.fireTick();
  assert.equal(down.requests.length, 10, '下一個 10 分鐘再試');
});

test('一檔對舊的區間一直回錯：不停在那裡，有失敗的段再看 3 個晚上就放掉（不卡住回補）', async (t) => {
  const list = ids(3, '00009');
  const s = await setup(t, { day: '2026-12-08', list, dailyFrom: '2026-10-01', fail: (r) => r.instrument === list[0] && r.start !== r.end });
  const st = await s.runOnce();
  assert.equal(st.last.stopped, 'noDaily', '每一段只失敗一個，不算連續失敗');
  assert.equal(st.backfill.cursor, '2026-09-16');
  assert.equal(st.backfill.retry, 5, '最近兩段與往前的三段都記著');
  for (let n = 0; n < 3; n++) await s.runOnce();
  assert.equal((await s.status()).backfill.retry, 5, '同一個晚上跑好幾輪只算一次');
  // 之後的三個晚上各跑一輪。
  for (const d of ['2026-12-09', '2026-12-10', '2026-12-11']) {
    s.clock.now = localToMicros('TWSE', d, 15, 0);
    await s.runOnce();
  }
  assert.equal((await s.status()).backfill.retry, 2, '往前的三段再看了 3 個晚上放掉；最近兩段每一輪本來就會看');
});

test('3.2 讀不到來源的用量就停（不只靠自己記的帳）', async (t) => {
  const s = await setup(t, { day: '2026-12-08', usageFails: true, dailyFrom: '2026-11-02' });
  const st = await s.runOnce();
  assert.equal(st.last.stopped, 'noUsage');
  assert.equal(s.requests.length, 0);
});

test('什麼時候跑：14:30 到隔天 07:30，手動的也一樣；自動要 minute-auto on，同一個晚上做完就不再開', async (t) => {
  const s = await setup(t, { day: '2026-12-08', at: [13, 0], dailyFrom: '2026-11-16', autoStart: true });
  assert.equal((await s.collector.commands['minute-run']!({}) as { result: string }).result, 'notNow', '盤中不跑（14:00 以前的歷史 K 一天只能查 54 次）');
  s.clock.now = localToMicros('TWSE', '2026-12-08', 15, 0);
  await s.fireTick();
  assert.equal(s.requests.length, 0, '還沒打開自動');
  await s.collector.commands['minute-auto']!({ on: true });
  assert.equal((await s.status()).auto, true);
  const st = await s.fireTick();
  assert.equal(st.last.stopped, 'noDaily');
  const n = s.requests.length;
  assert.ok(n > 0);
  s.clock.now += 10 * 60_000_000;
  await s.fireTick();
  assert.equal(s.requests.length, n, '同一個晚上停在做完之後不再開');
  s.clock.now = localToMicros('TWSE', '2026-12-09', 7, 40);
  assert.equal((await s.collector.commands['minute-run']!({}) as { result: string }).result, 'notNow');
});

test('伺服器晚上重開：今晚做完的、預算用完的不再來一輪；停在缺官方日 K 的重開就再試，隔天晚上照常', async (t) => {
  const again = async (o: Partial<Setup>, stopped: string) => {
    const s = await setup(t, { day: '2026-12-08', dailyFrom: '2025-12-01', autoStart: true, ...o });
    await s.storage.setSetting('minute.auto', 'on');
    assert.equal((await s.fireTick()).last.stopped, stopped);
    s.restart();
    const second = (await s.fireTick()).last;
    s.clock.now = localToMicros('TWSE', '2026-12-09', 15, 0);
    s.restart();
    return [second !== null, (await s.fireTick()).last !== null];
  };
  assert.deepEqual(await again({ list: [A] }, 'finished'), [false, true]);
  assert.deepEqual(await again({ limitBytes: 1_000_000 }, 'budget'), [false, true]);
  assert.deepEqual(await again({ dailyFrom: '2026-11-16' }, 'noDaily'), [true, true]);
});

test('3.2 量流量、照預算停：讀用量算出每檔每天的流量；收集只用到預算的九成', async (t) => {
  // 上限 10,000,000：收盤後的預算五成 5,000,000（3.2），收集用到九成 4,500,000。每檔每天真正 2,000；量到之前照 67,500 估。
  const s = await setup(t, { day: '2026-12-08', list: ids(60, '00002'), dailyFrom: '2026-10-01', limitBytes: 10_000_000, bytesPerDay: 2_000 });
  const st = await s.runOnce();
  assert.equal(st.last.stopped, 'budget');
  assert.equal(st.cost.bytesPerStockDay, 2_000, '量到的每檔每天');
  assert.equal(st.scheduler.budgetBytes, 5_000_000, '收盤後的預算是五成');
  assert.ok(st.scheduler.ledgerBytes <= 4_500_000, `帳上 ${st.scheduler.ledgerBytes}`);
  assert.ok(s.used() <= 4_500_000, `用了 ${s.used()}`);
  assert.ok(st.scheduler.ledgerBytes >= 4_400_000, `量到之後照真的流量估，用到接近九成才停：帳上 ${st.scheduler.ledgerBytes}`);
});

test('3.9 只留最近一年：留到 365 天前那一天所在月份的 1 日', () => {
  assert.equal(minuteKeepFrom('2026-12-11'), '2025-12-01');
  assert.equal(minuteKeepFrom('2026-12-01'), '2025-12-01');
  assert.equal(minuteKeepFrom('2027-03-01'), '2026-03-01');
  assert.equal(minuteKeepFrom('2028-02-29'), '2027-03-01');
});

test('3.9 只留最近一年：往前回補只補到留的範圍，更早的 1 分 K（每一種來源）刪掉，留的範圍裡的不動', async (t) => {
  const s = await setup(t, { day: '2026-12-08', dailyFrom: '2025-10-01' });
  await s.storage.importMinuteBars([...dayBars(A, '2025-11-10'), ...dayBars(B, '2025-11-28', 'core')]);
  await s.storage.importMinuteBars(dayBars(A, '2025-12-02'));
  const st = await s.runOnce();
  assert.equal(st.last.stopped, 'finished');
  assert.equal(st.backfill.keepFrom, '2025-12-01');
  assert.ok(s.requests.length > 0);
  assert.deepEqual(s.requests.filter((r) => r.start < '2025-12-01'), [], '不查留的範圍以前的');
  assert.ok(s.requests.some((r) => r.start === '2025-12-01'), '最早的那一段照樣補');
  const cov = async (id: string, from: string, to: string) => (await s.storage.minuteCoverage(id, localToMicros('TWSE', from), localToMicros('TWSE', to))).minute;
  assert.deepEqual(await cov(A, '2025-11-01', '2025-12-01'), [], '更早的刪掉了');
  assert.deepEqual(await cov(B, '2025-11-01', '2025-12-01'), [], '伺服器自己合成的也刪');
  assert.equal((await cov(A, '2025-12-02', '2025-12-03')).length, 1, '留的範圍裡的還在');
  assert.ok((await s.storage.readBars({ instrument: A, interval: '1d', from: 0, to: localToMicros('TWSE', '2025-11-01') })).bars.length > 0, '日 K 不動');
  assert.equal(await s.storage.getMarketMeta('minute.prunedBefore'), '2025-12-01');
  // 同一個月裡再跑不再刪（換月才刪）；回補做完了就不再往前。
  const again = await s.runOnce();
  assert.equal(again.last.stopped, 'finished');
  assert.equal(again.last.backfill.requested, 0);
});
