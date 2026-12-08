// 全市場 1 分 K（docs/tasks/minute-kbars.md 3.2～3.6）：收盤後存當天全市場的、往前回補、量流量、找來源最早的日子。
// 用真的儲存與查詢的排程，假的來源（自編代號）。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { AdapterResult, Bar, HistoryBarRequest, Instrument, Snapshot, SourceUsage } from '@istock/sdk';
import { addDays, localToMicros } from '@istock/sdk';
import { createScheduler, memoryLedger } from '../src/core/scheduler.ts';
import type { SchedulerLimits } from '../src/core/scheduler.ts';
import { dayComplete, minuteCollector, previousWindow, windowOf } from '../src/sources/minute.ts';
import { minuteDirty } from '../src/sources/minute-dirty.ts';
import type { CommandHost } from '../src/server.ts';
import { openTestStorage, tempDir } from './harness.ts';

const A = 'TWSE:000071';
const B = 'TWSE:000072';
const C = 'TPEX:000073';
const inst = (id: string): Instrument => ({
  type: 'instrument', v: 0, ts: 0, instrument: id, symbol: id.split(':')[1]!, venue: id.split(':')[0]!, name: id, kind: 'stock', currency: 'TWD', priceDecimals: 2, lotSize: 1000, tickRule: 'TW',
} as Instrument);
const venueOf = (id: string) => id.split(':')[0] as 'TWSE' | 'TPEX';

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
  /** 來源有資料的最早一天。 */
  earliest?: string;
  limitBytes?: number;
  /** 每檔每天真正的流量。 */
  bytesPerDay?: number;
  limits?: Partial<SchedulerLimits>;
  volumes?: Record<string, number>;
}

async function setup(t: TestContext, o: Setup) {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir });
  const clock = { now: localToMicros('TWSE', o.day, 15, 0) };
  let used = 0;
  const usage = async (): Promise<AdapterResult<SourceUsage>> => ({ ok: true, value: { connections: 1, bytes: used, limitBytes: o.limitBytes ?? 500_000_000, remainingBytes: 0 } });
  const scheduler = createScheduler({
    source: 'sinopac', systemNow: () => clock.now, tradingDay: o.day, usage, ledger: memoryLedger(), afterClose: () => true,
    halts: { load: async () => undefined, save: async () => {}, clear: async () => {} },
    limits: { windowCount: 10_000, ...o.limits },
  });
  await scheduler.start();
  const list = [A, B, C].map(inst);
  const volumes = o.volumes ?? { [A]: 5000, [B]: 3000, [C]: 0 };
  const snapshots = new Map(list.map((i) => [i.instrument, { tradingDay: o.day, volume: volumes[i.instrument] ?? 0 } as Snapshot]));
  const requests: HistoryBarRequest[] = [];
  const historyBars = async (r: HistoryBarRequest): Promise<AdapterResult<Bar[]>> => {
    requests.push(r);
    const days = weekdays(r.start, r.end).filter((d) => !o.earliest || d >= o.earliest);
    used += days.length * (o.bytesPerDay ?? 10_000);
    return { ok: true, value: days.flatMap((d) => dayBars(r.instrument, d)) };
  };
  const stops: (() => Promise<void> | void)[] = [];
  const host = {
    dataDir: dir, storage, log: { info() {}, warn() {} }, onStop: (fn: () => Promise<void>) => stops.push(fn), vault: () => ({ get: () => undefined }),
    core: { scheduler, instrumentList: () => list, snapshots: { get: (id: string) => snapshots.get(id) }, tradingDay: o.day },
  } as unknown as CommandHost;
  const collector = minuteCollector(host, { historyBars, usage, systemNow: () => clock.now, autoStart: false });
  t.after(async () => { for (const s of stops) await s(); });
  const runOnce = async () => {
    assert.deepEqual(await collector.commands['minute-run']!({}), { result: 'started' });
    for (let i = 0; i < 2000; i++) {
      const s = await collector.commands['minute-status']!({}) as { running: boolean };
      if (!s.running) return s as unknown as Status;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('沒跑完');
  };
  return { storage, requests, runOnce, collector, clock, scheduler, used: () => used };
}

interface Status {
  last: { stopped: string; today: { requested: number; skipped: number; written: number }; backfill: { requested: number; empty: number; windows: number } };
  cost: { bytesPerStockDay: number | null; stockDays: number };
  backfill: { cursor?: string; earliest?: string; windowsDone: number };
}

test('windowOf：半個月一段，往前一段一段接得起來', () => {
  assert.deepEqual(windowOf('2026-02-10'), { start: '2026-02-01', end: '2026-02-15' });
  assert.deepEqual(windowOf('2026-02-20'), { start: '2026-02-16', end: '2026-02-28' });
  assert.deepEqual(windowOf('2024-02-29'), { start: '2024-02-16', end: '2024-02-29' });
  assert.deepEqual(windowOf('2026-12-31'), { start: '2026-12-16', end: '2026-12-31' });
  assert.deepEqual(previousWindow('2026-03-01'), { start: '2026-02-16', end: '2026-02-28' });
  assert.deepEqual(previousWindow('2026-03-16'), { start: '2026-03-01', end: '2026-03-15' });
});

test('dayComplete：要有來源的、沒有伺服器自己合成的、到 13:25 以後', () => {
  const day = '2026-12-01';
  const late = localToMicros('TWSE', day, 13, 29);
  assert.equal(dayComplete({ core: 0, history: 3, lastHistory: late }, 'TWSE', day), true);
  assert.equal(dayComplete({ core: 1, history: 3, lastHistory: late }, 'TWSE', day), false);
  assert.equal(dayComplete({ core: 0, history: 3, lastHistory: localToMicros('TWSE', day, 11, 0) }, 'TWSE', day), false);
  assert.equal(dayComplete(undefined, 'TWSE', day), false);
});

test('3.4 收盤後存當天全市場：有成交的每一檔查一次，沒成交的不查；已經有整天的不重查；寫過的月份記成要重出；蓋掉伺服器自己合成的', async (t) => {
  const s = await setup(t, { day: '2026-12-08', earliest: '2026-12-08' });
  // B 已經有整天的歷史 K；A 只有伺服器自己合成的那幾根。
  await s.storage.importMinuteBars(dayBars(B, '2026-12-08'));
  await s.storage.importMinuteBars([]);
  const core = dayBars(A, '2026-12-08', 'core');
  s.storage.enqueueBars(core.map((bar) => ({ table: 'bar', bar })));
  await s.storage.flush();
  const st = await s.runOnce();
  const today = s.requests.filter((r) => r.start === '2026-12-08' && r.end === '2026-12-08');
  assert.deepEqual(today.map((r) => r.instrument), [A], 'B 已經有了、C 沒成交');
  assert.deepEqual([st.last.today.requested, st.last.today.skipped], [1, 1]);
  const got = await s.storage.readBars({ instrument: A, interval: '1m', from: localToMicros('TWSE', '2026-12-08'), to: localToMicros('TWSE', '2026-12-09') });
  assert.deepEqual(got.bars.map((b) => b.source), ['sinopac', 'sinopac', 'sinopac'], '伺服器自己合成的被蓋掉');
  assert.deepEqual(await minuteDirty(s.storage), ['2026-12']);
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
  const n = s.requests.length;
  await s.runOnce();
  const again = s.requests.slice(n).filter((r) => !(r.start === '2026-12-08' && r.end === '2026-12-08'));
  assert.deepEqual(again, [], '再跑一次：已經有的不重查');
});

test('3.6 來源最早的日子：連續 20 檔查到空的、最近一天成交量最大的那一檔有資料，就記下最早的日子、不再往前', async (t) => {
  const ids = Array.from({ length: 25 }, (_, n) => `TWSE:00001${String(n).padStart(2, '0')}`);
  const s = await setupMany(t, ids);
  const st = await s.runOnce();
  assert.equal(st.backfill.earliest, '2026-11-16');
  assert.equal(st.last.stopped, 'finished');
  const n = s.requests.length;
  await s.runOnce();
  assert.equal(s.requests.slice(n).filter((r) => r.start < '2026-11-16').length, 0, '不再往前');
});

/** 25 檔、官方日 K 從 2026-11-01 起都有成交；來源只有 11/16 以後的。 */
async function setupMany(t: TestContext, ids: string[]) {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir });
  const day = '2026-12-08';
  const clock = { now: localToMicros('TWSE', day, 15, 0) };
  const usage = async (): Promise<AdapterResult<SourceUsage>> => ({ ok: true, value: { connections: 1, bytes: 0, limitBytes: 500_000_000, remainingBytes: 0 } });
  const scheduler = createScheduler({
    source: 'sinopac', systemNow: () => clock.now, tradingDay: day, usage, ledger: memoryLedger(), afterClose: () => true,
    halts: { load: async () => undefined, save: async () => {}, clear: async () => {} }, limits: { windowCount: 10_000 },
  });
  await scheduler.start();
  const list = ids.map(inst);
  await storage.importDailyBars(ids.flatMap((id) => weekdays('2026-10-01', '2026-12-05').map((d) => daily(id, d))));
  const requests: HistoryBarRequest[] = [];
  const historyBars = async (r: HistoryBarRequest): Promise<AdapterResult<Bar[]>> => {
    requests.push(r);
    return { ok: true, value: weekdays(r.start, r.end).filter((d) => d >= '2026-11-16').flatMap((d) => dayBars(r.instrument, d)) };
  };
  const stops: (() => Promise<void> | void)[] = [];
  const host = {
    dataDir: dir, storage, log: { info() {}, warn() {} }, onStop: (fn: () => Promise<void>) => stops.push(fn), vault: () => ({ get: () => undefined }),
    core: { scheduler, instrumentList: () => list, snapshots: { get: (id: string) => ({ tradingDay: day, volume: 1000 + ids.indexOf(id) }) }, tradingDay: day },
  } as unknown as CommandHost;
  const collector = minuteCollector(host, { historyBars, usage, systemNow: () => clock.now, autoStart: false });
  t.after(async () => { for (const st of stops) await st(); });
  const runOnce = async () => {
    await collector.commands['minute-run']!({});
    for (let i = 0; i < 4000; i++) {
      const st = await collector.commands['minute-status']!({}) as { running: boolean };
      if (!st.running) return st as unknown as Status;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('沒跑完');
  };
  return { requests, runOnce };
}

test('3.2 量流量、照預算停：讀用量算出每檔每天的流量；收集只用到預算的九成', async (t) => {
  // 上限 10,000,000：預算兩成 2,000,000，收集用到九成 1,800,000。每檔每天真正 2,000；量到之前照 67,500 估。
  const ids = Array.from({ length: 60 }, (_, n) => `TWSE:00002${String(n).padStart(2, '0')}`);
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir });
  const day = '2026-12-08';
  const clock = { now: localToMicros('TWSE', day, 15, 0) };
  let used = 0;
  const usage = async (): Promise<AdapterResult<SourceUsage>> => ({ ok: true, value: { connections: 1, bytes: used, limitBytes: 10_000_000, remainingBytes: 10_000_000 - used } });
  const scheduler = createScheduler({
    source: 'sinopac', systemNow: () => clock.now, tradingDay: day, usage, ledger: memoryLedger(), afterClose: () => true,
    halts: { load: async () => undefined, save: async () => {}, clear: async () => {} }, limits: { windowCount: 10_000 },
  });
  await scheduler.start();
  const historyBars = async (r: HistoryBarRequest): Promise<AdapterResult<Bar[]>> => {
    used += weekdays(r.start, r.end).length * 2_000;
    return { ok: true, value: weekdays(r.start, r.end).flatMap((d) => dayBars(r.instrument, d)) };
  };
  const list = ids.map(inst);
  const stops: (() => Promise<void> | void)[] = [];
  const host = {
    dataDir: dir, storage, log: { info() {}, warn() {} }, onStop: (fn: () => Promise<void>) => stops.push(fn), vault: () => ({ get: () => undefined }),
    core: { scheduler, instrumentList: () => list, snapshots: { get: () => ({ tradingDay: day, volume: 1000 }) }, tradingDay: day },
  } as unknown as CommandHost;
  // 官方日 K：每檔 10/01 起每個工作天都有。
  await storage.importDailyBars(ids.flatMap((id) => weekdays('2026-10-01', '2026-12-05').map((d) => daily(id, d))));
  const collector = minuteCollector(host, { historyBars, usage, systemNow: () => clock.now, autoStart: false });
  t.after(async () => { for (const st of stops) await st(); });
  await collector.commands['minute-run']!({});
  let st: Status & { running: boolean; scheduler: { ledgerBytes: number; usedBytes: number } };
  for (let i = 0; ; i++) {
    st = await collector.commands['minute-status']!({}) as typeof st;
    if (!st.running) break;
    if (i > 4000) throw new Error('沒跑完');
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(st.last.stopped, 'budget');
  assert.equal(st.cost.bytesPerStockDay, 2_000, '量到的每檔每天');
  assert.ok(st.scheduler.ledgerBytes <= 1_800_000, `帳上 ${st.scheduler.ledgerBytes}`);
  assert.ok(used <= 1_800_000, `用了 ${used}`);
  assert.ok(st.scheduler.ledgerBytes >= 1_700_000, `量到之後照真的流量估，用到接近九成才停：帳上 ${st.scheduler.ledgerBytes}`);
});
