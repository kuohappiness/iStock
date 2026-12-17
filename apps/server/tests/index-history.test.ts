// 指數的歷史 K（docs/tasks/market-index.md 第 3 段）：向來源查指數的 1 分 K、合成日 K，往後補到最近收完的那天、往前補到來源最早的那天，
// 一個晚上的流量上限、不在時段不跑、股票不查。用真的儲存與查詢的排程，假的來源（自編代號）。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { AdapterResult, Bar, HistoryBarRequest, Instrument, SourceUsage } from '@istock/sdk';
import { addDays, localToMicros } from '@istock/sdk';
import { createScheduler, memoryLedger } from '../src/core/scheduler.ts';
import { CHUNK_DAYS, NIGHT_BYTES, dailyFromMinutes, indexHistory } from '../src/sources/index-history.ts';
import { minuteDirty } from '../src/sources/minute-dirty.ts';
import { minuteKeepFrom } from '../src/sources/kbars-minute.ts';
import type { CommandHost } from '../src/server.ts';
import { openTestStorage, tempDir } from './harness.ts';

const X = 'TWSE:000081';
const Y = 'TPEX:000082';
const S = 'TWSE:000083';
const inst = (id: string, kind: 'index' | 'stock'): Instrument => ({
  type: 'instrument', v: 0, ts: 0, instrument: id, symbol: id.split(':')[1]!, venue: id.split(':')[0]!, name: id, kind, currency: 'TWD', priceDecimals: 2, lotSize: 1, tickRule: 'TW',
} as Instrument);
const venueOf = (id: string) => id.split(':')[0] as 'TWSE' | 'TPEX';
const weekdays = (from: string, to: string) => {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) { const w = new Date(`${d}T00:00:00Z`).getUTCDay(); if (w !== 0 && w !== 6) out.push(d); }
  return out;
};
/** 一天三根：09:00（開 100、高 105、低 99、收 101）、10:00（101、110、100、108）、13:29（108、109、96、97）；量 0，成交金額 5、6、7。 */
const dayBars = (id: string, day: string): Bar[] => ([[9, 0, 100, 105, 99, 101, 5], [10, 0, 101, 110, 100, 108, 6], [13, 29, 108, 109, 96, 97, 7]] as const)
  .map(([h, m, open, high, low, close, turnover]) => {
    const start = localToMicros(venueOf(id), day, h, m);
    return { type: 'bar', v: 0, instrument: id, source: 'sinopac', interval: '1m', start, ts: start + 60_000_000, tradingDay: day, open, high, low, close, volume: 0, turnover, final: true };
  });

const DAY = '2026-12-17';
const EARLIEST = '2025-10-01';

interface Status {
  running: boolean;
  last: { stopped: string; requested: number; empty: number; daily: number; minute: number } | null;
  progress: Record<string, { through?: string; cursor?: string; earliest?: string }>;
}

async function setup(t: TestContext, o: { at?: [number, number]; earliest?: string; list?: Instrument[]; empty?: (r: HistoryBarRequest) => boolean } = {}) {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir });
  const clock = { now: localToMicros('TWSE', DAY, ...(o.at ?? [15, 0])) };
  const usage = async (): Promise<AdapterResult<SourceUsage>> => ({ ok: true, value: { connections: 1, bytes: 0, limitBytes: 10_000_000_000, remainingBytes: 0 } });
  const scheduler = createScheduler({
    source: 'sinopac', systemNow: () => clock.now, tradingDay: DAY, usage, ledger: memoryLedger(), afterClose: () => true,
    halts: { load: async () => undefined, save: async () => {}, clear: async () => {} },
    limits: { windowCount: 100_000 },
  });
  await scheduler.start();
  const list = o.list ?? [inst(X, 'index'), inst(Y, 'index'), inst(S, 'stock')];
  const requests: HistoryBarRequest[] = [];
  const earliest = o.earliest ?? EARLIEST;
  const historyBars = async (r: HistoryBarRequest): Promise<AdapterResult<Bar[]>> => {
    requests.push(r);
    if (o.empty?.(r)) return { ok: true, value: [] };
    // 今天的 14:30 以前來源還沒有今天的（測試只在 15:00 以後或隔天早上跑）。
    return { ok: true, value: weekdays(r.start < earliest ? earliest : r.start, r.end).flatMap((d) => dayBars(r.instrument, d)) };
  };
  const stops: (() => Promise<void> | void)[] = [];
  const core = { scheduler, instrumentList: () => list, tradingDay: DAY };
  const host = {
    dataDir: dir, storage, log: { info() {}, warn() {} }, onStop: (fn: () => Promise<void>) => stops.push(fn), vault: () => ({ get: () => undefined }), core,
  } as unknown as CommandHost;
  let tick: (() => void) | undefined;
  const history = indexHistory(host, { historyBars, systemNow: () => clock.now, setTimer: (fn) => { tick = fn; return 1; }, clearTimer: () => {} });
  t.after(async () => { for (const s of stops) await s(); });
  const status = async () => await history.commands['index-history']!({}) as unknown as Status;
  const fireTick = async () => {
    tick!();
    for (let i = 0; i < 4000; i++) {
      await new Promise((r) => setTimeout(r, 5));
      if (!history.busy()) return status();
    }
    throw new Error('沒跑完');
  };
  const read = async (id: string, interval: '1m' | '1d') => (await storage.readBars({ instrument: id, interval, from: 0, to: Number.MAX_SAFE_INTEGER })).bars;
  /** 核心換日（行情時鐘過了 08:00）。 */
  const setDay = (day: string) => { core.tradingDay = day; };
  return { storage, requests, clock, status, fireTick, read, setDay };
}

test('dailyFromMinutes：一天的 1 分 K 合成日 K（開＝第一根、收＝最後一根、高低取極值、量與成交金額加總），沒收完的不算', () => {
  const bars = [...dayBars(X, '2026-12-15'), ...dayBars(X, '2026-12-16').reverse(), { ...dayBars(X, '2026-12-16')[0]!, start: 1, high: 999, final: false }];
  const out = dailyFromMinutes(bars);
  assert.equal(out.length, 2);
  for (const [n, day] of ['2026-12-15', '2026-12-16'].entries()) {
    const d = out[n]!;
    assert.deepEqual({ day: d.tradingDay, interval: d.interval, start: d.start, open: d.open, high: d.high, low: d.low, close: d.close, volume: d.volume, turnover: d.turnover, source: d.source, final: d.final },
      { day, interval: '1d', start: localToMicros('TWSE', day), open: 100, high: 110, low: 96, close: 97, volume: 0, turnover: 18, source: 'sinopac', final: true });
    assert.equal(d.ts, localToMicros('TWSE', day, 13, 30));
  }
  // 有一根沒有成交金額就不寫成交金額（不寫半天的合計）。
  const partial = dayBars(X, '2026-12-15');
  delete partial[1]!.turnover;
  assert.equal(dailyFromMinutes(partial)[0]!.turnover, undefined);
  assert.deepEqual(dailyFromMinutes([]), []);
});

test('第一個晚上：兩檔指數往後補到今天、往前補到來源最早的那天，每天合成日 K；1 分 K 只留最近一年；股票不查', async (t) => {
  const s = await setup(t);
  const st = await s.fireTick();
  assert.equal(st.last?.stopped, 'finished');
  assert.ok(s.requests.every((r) => r.instrument !== S), '股票不查');
  assert.ok(s.requests.every((r) => r.interval === '1m'));
  // 每個請求最多 30 天。
  for (const r of s.requests) assert.ok(addDays(r.start, CHUNK_DAYS - 1) >= r.end, `${r.start}～${r.end}`);
  const keepFrom = minuteKeepFrom(DAY);
  assert.ok(keepFrom > EARLIEST, '測試要涵蓋一年前只寫日 K 的那幾天');
  for (const id of [X, Y]) {
    const days = weekdays(EARLIEST, DAY);
    const daily = await s.read(id, '1d');
    assert.deepEqual(daily.map((b) => b.tradingDay), days);
    assert.deepEqual([daily[0]!.open, daily[0]!.high, daily[0]!.low, daily[0]!.close], [100, 110, 96, 97]);
    const minute = await s.read(id, '1m');
    assert.deepEqual([...new Set(minute.map((b) => b.tradingDay))], days.filter((d) => d >= keepFrom));
    assert.equal(minute.length, days.filter((d) => d >= keepFrom).length * 3);
    // 往前查到一整段空的、再查一次已知有資料的那天確認，就停在來源最早的那段之後。
    const p = st.progress[id]!;
    assert.equal(p.through, DAY);
    assert.ok(p.earliest! <= EARLIEST && addDays(p.earliest!, CHUNK_DAYS) > EARLIEST, `earliest ${p.earliest}`);
    assert.equal(s.requests.filter((r) => r.instrument === id && r.start === DAY && r.end === DAY).length, 1, '確認來源的那一次');
  }
  // 寫過的 1 分 K 月份記成要重出，一年前的月份沒有。
  const dirty = await minuteDirty(s.storage);
  assert.ok(dirty.includes(DAY.slice(0, 7)));
  assert.ok(dirty.every((m) => m >= keepFrom.slice(0, 7)));
});

test('第二個晚上只往後補新的那一天；這個晚上做完了就不再跑', async (t) => {
  const s = await setup(t);
  await s.fireTick();
  const first = s.requests.length;
  // 同一個晚上再看一次：做完了，不查。
  await s.fireTick();
  assert.equal(s.requests.length, first);
  // 隔天收盤後（核心換了日）：每檔只查新的那一天。
  const next = addDays(DAY, 1);
  s.setDay(next);
  s.clock.now = localToMicros('TWSE', next, 15, 0);
  s.requests.length = 0;
  const st = await s.fireTick();
  assert.equal(st.last?.stopped, 'finished');
  assert.deepEqual(s.requests.map((r) => [r.instrument, r.start, r.end]), [[Y, next, next], [X, next, next]]);
  assert.equal(st.progress[X]!.through, next);
  assert.equal((await s.read(X, '1d')).at(-1)!.tradingDay, next);
});

test('隔天早上（還沒換日）跑：最近收完的是昨天；14:30 以前、07:30 以後不跑', async (t) => {
  const early = await setup(t, { at: [14, 0] });
  await early.fireTick();
  assert.equal(early.requests.length, 0, '14:00 不跑');
  const s = await setup(t, { at: [13, 0] });
  // 隔天 06:00：核心的交易日還是 DAY（08:00 才換），DAY 已經收完。
  s.clock.now = localToMicros('TWSE', addDays(DAY, 1), 6, 0);
  const st = await s.fireTick();
  assert.equal(st.progress[X]!.through, DAY);
  s.clock.now = localToMicros('TWSE', addDays(DAY, 1), 7, 40);
  const n = s.requests.length;
  await s.fireTick();
  assert.equal(s.requests.length, n, '07:40 不跑');
});

test('今天 14:30 以前：最近收完的是昨天，不查今天', async (t) => {
  // 收盤後到 14:30 之間不在時段裡；凌晨跑（交易日還是 DAY、DAY 已經收完）才查到 DAY。這裡看 14:30 那一刻剛好算收完。
  const s = await setup(t, { at: [14, 30] });
  const st = await s.fireTick();
  assert.equal(st.progress[X]!.through, DAY);
});

test('一個晚上的流量上限：查到上限就停，下一個晚上接著往前', async (t) => {
  // 來源從 15 年前就有：一個晚上做不完。
  const s = await setup(t, { earliest: '2011-01-03', list: [inst(X, 'index')] });
  const st = await s.fireTick();
  assert.equal(st.last?.stopped, 'night');
  const cursor = st.progress[X]!.cursor!;
  assert.equal(st.progress[X]!.earliest, undefined);
  // 估計值：每段 30 天算 22 個交易日 × 67,500 位元組。
  assert.equal(s.requests.length, Math.floor(NIGHT_BYTES / (22 * 67_500)));
  // 同一個晚上不再跑。
  const n = s.requests.length;
  await s.fireTick();
  assert.equal(s.requests.length, n);
  // 下一個晚上接著往前（往後那一段沒有新的天）。
  s.clock.now = localToMicros('TWSE', addDays(DAY, 1), 15, 0);
  const next = await s.fireTick();
  assert.ok(next.progress[X]!.cursor! < cursor);
});

test('最近那一段來源回空（還沒更新）：不推進，下一個晚上再查同一段', async (t) => {
  const s = await setup(t, { list: [inst(X, 'index')], empty: (r) => r.end === DAY && r.start !== DAY });
  const st = await s.fireTick();
  // 往後那一段空的：through 沒有；往前的照樣補，但沒有已知有資料的那天可以確認來源，查到空的那段就停在 sourceEmpty、不記最早的那天。
  assert.equal(st.progress[X]!.through, undefined);
  assert.equal(st.progress[X]!.earliest, undefined);
  assert.equal(st.last?.stopped, 'sourceEmpty');
  // 下一個晚上來源更新了：往後那一段查得到，接著確認來源、記下最早的那天。
  const next = addDays(DAY, 1);
  s.setDay(next);
  s.clock.now = localToMicros('TWSE', next, 15, 0);
  const again = await s.fireTick();
  assert.equal(again.progress[X]!.through, next);
  assert.ok(again.progress[X]!.earliest);
});
