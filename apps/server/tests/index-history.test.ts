// 指數的歷史 K（docs/tasks/market-index.md 第 3 段）：向來源查指數的 1 分 K、合成日 K，往後補到最近收完的那天、往前補到來源最早的那天，
// 一個晚上的流量上限、不在時段不跑、股票不查。用真的儲存與查詢的排程，假的來源（自編代號）。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { AdapterResult, Bar, HistoryBarRequest, Instrument, SourceUsage } from '@istock/sdk';
import type { SchedulerLimits } from '../src/core/scheduler.ts';
import { addDays, localToMicros } from '@istock/sdk';
import { createScheduler, memoryLedger } from '../src/core/scheduler.ts';
import { CHUNK_DAYS, NIGHT_BYTES, dailyFromMinutes, indexHistory } from '../src/sources/index-history.ts';
import { minuteDirty } from '../src/sources/minute-dirty.ts';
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
/** minuteKeepFrom(DAY)：一年前那個月的 1 日（手算）。 */
const KEEP_FROM = '2025-12-01';

interface Status {
  running: boolean;
  auto: boolean;
  last: { stopped: string; requested: number; empty: number; failed: number; daily: number; minute: number } | null;
  progress: Record<string, { through?: string; cursor?: string; earliest?: string }>;
}

interface Setup {
  at?: [number, number];
  earliest?: string;
  list?: Instrument[];
  /** 這個請求回「成功但空的」。 */
  empty?: (r: HistoryBarRequest) => boolean;
  /** 這個請求失敗（斷線）。 */
  fail?: (r: HistoryBarRequest) => boolean;
  /** 另外多回的 K（別檔的、沒收完的）。 */
  extra?: (r: HistoryBarRequest) => Bar[];
  limits?: Partial<SchedulerLimits>;
}

async function setup(t: TestContext, o: Setup = {}) {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir });
  const clock = { now: localToMicros('TWSE', DAY, ...(o.at ?? [15, 0])) };
  const usage = async (): Promise<AdapterResult<SourceUsage>> => ({ ok: true, value: { connections: 1, bytes: 0, limitBytes: 10_000_000_000, remainingBytes: 0 } });
  const scheduler = createScheduler({
    source: 'sinopac', systemNow: () => clock.now, tradingDay: DAY, usage, ledger: memoryLedger(), afterClose: () => true,
    halts: { load: async () => undefined, save: async () => {}, clear: async () => {} },
    limits: { windowCount: 100_000, ...o.limits },
  });
  await scheduler.start();
  const list = o.list ?? [inst(X, 'index'), inst(Y, 'index'), inst(S, 'stock')];
  const requests: HistoryBarRequest[] = [];
  const source: { earliest: string; empty?: Setup['empty']; fail?: Setup['fail']; hold?: Promise<void> } = { earliest: o.earliest ?? EARLIEST, empty: o.empty, fail: o.fail };
  const historyBars = async (r: HistoryBarRequest): Promise<AdapterResult<Bar[]>> => {
    requests.push(r);
    await source.hold;
    if (source.fail?.(r)) return { ok: false, error: { code: 'disconnected', message: 'x' } };
    if (source.empty?.(r)) return { ok: true, value: [] };
    const from = r.start < source.earliest ? source.earliest : r.start;
    return { ok: true, value: [...weekdays(from, r.end).flatMap((d) => dayBars(r.instrument, d)), ...(o.extra?.(r) ?? [])] };
  };
  const stops: (() => Promise<void> | void)[] = [];
  const core = { scheduler, instrumentList: () => list, tradingDay: DAY as string | undefined };
  const host = {
    dataDir: dir, storage, log: { info() {}, warn() {} }, onStop: (fn: () => Promise<void>) => stops.push(fn), vault: () => ({ get: () => undefined }), core,
  } as unknown as CommandHost;
  let tick: (() => Promise<void>) | undefined;
  const busy = { v: false };
  const history = indexHistory(host, { historyBars, systemNow: () => clock.now, otherBusy: () => busy.v, setTimer: (fn) => { tick = fn; return 1; }, clearTimer: () => {} });
  t.after(async () => { for (const s of stops) await s(); });
  const status = async () => await history.commands['index-history']!({}) as unknown as Status;
  /** 自動的那一次檢查（每 10 分鐘那一下），等那一輪跑完。 */
  const fireTick = async () => {
    // 等檢查看完（要先讀磁碟上的設定）：之後 busy() 才分得出「正在跑」和「決定不跑」，不靠猜要等幾毫秒。
    await tick!();
    for (let i = 0; i < 4000; i++) {
      if (!history.busy()) return status();
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('沒跑完');
  };
  const read = async (id: string, interval: '1m' | '1d') => (await storage.readBars({ instrument: id, interval, from: 0, to: Number.MAX_SAFE_INTEGER })).bars;
  /** 到另一天的某個時間；核心換日（行情時鐘過了 08:00）照給的交易日。 */
  const at = (day: string, h: number, m: number, tradingDay = day) => { clock.now = localToMicros('TWSE', day, h, m); core.tradingDay = tradingDay; };
  return { storage, scheduler, requests, clock, status, fireTick, read, at, busy, source, core, history };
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
  // 有一根沒有成交金額（轉接器遇到 0 不寫）：當 0 加總（5 + 7）；全部沒有就不寫。
  const partial = dayBars(X, '2026-12-15');
  delete partial[1]!.turnover;
  assert.equal(dailyFromMinutes(partial)[0]!.turnover, 12);
  for (const b of partial) delete b.turnover;
  assert.equal(dailyFromMinutes(partial)[0]!.turnover, undefined);
  assert.deepEqual(dailyFromMinutes([]), []);
});

test('第一個晚上：兩檔指數往後補到今天、往前補到來源最早的那天，每天合成日 K；1 分 K 只留最近一年、不記要重出；股票不查', async (t) => {
  const s = await setup(t);
  const st = await s.fireTick();
  assert.equal(st.last?.stopped, 'finished');
  assert.ok(s.requests.every((r) => r.instrument !== S), '股票不查');
  assert.ok(s.requests.every((r) => r.interval === '1m'));
  for (const r of s.requests) assert.ok(addDays(r.start, CHUNK_DAYS - 1) >= r.end, `每個請求最多 30 天：${r.start}～${r.end}`);
  // 先每一檔往後（最近 30 天），再輪流往前。
  assert.deepEqual(s.requests.slice(0, 2).map((r) => [r.instrument, r.start, r.end]), [[Y, '2026-11-18', DAY], [X, '2026-11-18', DAY]]);
  assert.deepEqual(s.requests.slice(2, 4).map((r) => [r.instrument, r.start, r.end]), [[Y, '2026-10-19', '2026-11-17'], [X, '2026-10-19', '2026-11-17']]);
  for (const id of [X, Y]) {
    const days = weekdays(EARLIEST, DAY);
    const daily = await s.read(id, '1d');
    assert.deepEqual(daily.map((b) => b.tradingDay), days);
    assert.deepEqual([daily[0]!.open, daily[0]!.high, daily[0]!.low, daily[0]!.close], [100, 110, 96, 97]);
    const minute = await s.read(id, '1m');
    assert.deepEqual([...new Set(minute.map((b) => b.tradingDay))], days.filter((d) => d >= KEEP_FROM));
    assert.equal(minute.length, days.filter((d) => d >= KEEP_FROM).length * 3);
    // 往前查到一整段空的、再查一次已知有資料的那天確認，就停在來源最早的那段之後。
    const p = st.progress[id]!;
    assert.equal(p.through, DAY);
    assert.ok(p.earliest! <= EARLIEST && addDays(p.earliest!, CHUNK_DAYS) > EARLIEST, `earliest ${p.earliest}`);
    assert.equal(s.requests.filter((r) => r.instrument === id && r.start === DAY && r.end === DAY).length, 1, '確認來源的那一次');
  }
  assert.deepEqual(await minuteDirty(s.storage), [], '指數的 1 分 K 不進 K 棒資料模組的匯出');
});

test('第二個晚上只往後補新的那一天；同一個晚上做完了就不再跑', async (t) => {
  const s = await setup(t);
  await s.fireTick();
  const first = s.requests.length;
  await s.fireTick();
  assert.equal(s.requests.length, first);
  const next = addDays(DAY, 1);
  s.at(next, 15, 0);
  s.requests.length = 0;
  const st = await s.fireTick();
  assert.equal(st.last?.stopped, 'finished');
  assert.deepEqual(s.requests.map((r) => [r.instrument, r.start, r.end]), [[Y, next, next], [X, next, next]]);
  assert.equal(st.progress[X]!.through, next);
  assert.equal((await s.read(X, '1d')).at(-1)!.tradingDay, next);
});

test('時段：14:00 不跑；14:30 整算今天收完；隔天 06:00（還沒換日）最近收完的是昨天；07:30 整與以後不跑', async (t) => {
  const early = await setup(t, { at: [14, 0] });
  await early.fireTick();
  assert.equal(early.requests.length, 0);
  const edge = await setup(t, { at: [14, 30], list: [inst(X, 'index')] });
  assert.equal((await edge.fireTick()).progress[X]!.through, DAY);
  const s = await setup(t, { at: [13, 0], list: [inst(X, 'index')] });
  s.at(addDays(DAY, 1), 6, 0, DAY);
  assert.equal((await s.fireTick()).progress[X]!.through, DAY);
  const late = await setup(t, { at: [13, 0], list: [inst(X, 'index')] });
  late.at(addDays(DAY, 1), 7, 30, DAY);
  await late.fireTick();
  assert.equal(late.requests.length, 0, '07:30 不跑');
});

test('一個晚上的流量上限：兩檔都先補到最近的，查到上限就停，下一個晚上接著往前', async (t) => {
  // 來源從 15 年前就有：一個晚上做不完。
  const s = await setup(t, { earliest: '2011-01-03' });
  const st = await s.fireTick();
  assert.equal(st.last?.stopped, 'night');
  // 估計值：每段 30 天算 22 個交易日 × 67,500 位元組。
  assert.equal(s.requests.length, Math.floor(NIGHT_BYTES / (22 * 67_500)));
  for (const id of [X, Y]) {
    assert.equal(st.progress[id]!.through, DAY, '第一個晚上每一檔都有最近的');
    assert.equal(st.progress[id]!.earliest, undefined);
  }
  // 輪流往前：兩檔做的段數最多差一段。
  const count = (id: string) => s.requests.filter((r) => r.instrument === id).length;
  assert.ok(Math.abs(count(X) - count(Y)) <= 1, `${count(X)} / ${count(Y)}`);
  const cursor = st.progress[X]!.cursor!;
  const n = s.requests.length;
  await s.fireTick();
  assert.equal(s.requests.length, n, '同一個晚上不再跑');
  s.at(addDays(DAY, 1), 15, 0);
  assert.ok((await s.fireTick()).progress[X]!.cursor! < cursor);
});

test('第一個晚上往後那一段回空：不往前；之後從第一次定的起點查（中間的天不漏）', async (t) => {
  const s = await setup(t, { list: [inst(X, 'index')], empty: () => true });
  const st = await s.fireTick();
  assert.deepEqual(s.requests.map((r) => [r.start, r.end]), [['2026-11-18', DAY]]);
  assert.equal(st.progress[X]!.through, undefined);
  assert.equal(st.last?.stopped, 'finished');
  // 下一個週一晚上來源好了：從 11-18 查起，不是新的最近 30 天（11-23 起）。
  s.source.empty = undefined;
  s.requests.length = 0;
  s.at('2026-12-21', 15, 0);
  const again = await s.fireTick();
  assert.deepEqual([s.requests[0]!.start, s.requests[0]!.end], ['2026-11-18', '2026-12-17']);
  assert.equal(again.progress[X]!.through, '2026-12-21');
  assert.deepEqual((await s.read(X, '1d')).filter((b) => b.tradingDay >= '2026-11-18' && b.tradingDay <= '2026-11-20').map((b) => b.tradingDay), ['2026-11-18', '2026-11-19', '2026-11-20']);
  assert.ok(again.progress[X]!.earliest);
});

test('伺服器關了 70 天、往後第一段回空：停在那一段不跳過去；之後補上了接著往後', async (t) => {
  const s = await setup(t, { list: [inst(X, 'index')] });
  await s.fireTick();
  const later = addDays(DAY, 70);
  s.at(later, 15, 0);
  s.source.empty = (r) => r.start === addDays(DAY, 1);
  s.requests.length = 0;
  const st = await s.fireTick();
  assert.deepEqual(s.requests.map((r) => r.start), [addDays(DAY, 1)], '回空就停，不查後面的段');
  assert.equal(st.progress[X]!.through, DAY);
  s.source.empty = undefined;
  s.at(addDays(later, 1), 15, 0);
  const next = await s.fireTick();
  assert.equal(next.progress[X]!.through, addDays(later, 1));
  const days = (await s.read(X, '1d')).map((b) => b.tradingDay).filter((d) => d > DAY);
  assert.deepEqual(days, weekdays(addDays(DAY, 1), addDays(later, 1)));
});

test('對照也是空的（來源出問題）：停在 sourceEmpty，不記最早的那天', async (t) => {
  const s = await setup(t, { list: [inst(X, 'index')], earliest: '2026-09-01' });
  s.source.empty = (r) => r.end < '2026-09-01' || (r.start === DAY && r.end === DAY);
  const st = await s.fireTick();
  assert.equal(st.last?.stopped, 'sourceEmpty');
  assert.equal(st.progress[X]!.earliest, undefined);
  assert.equal(s.scheduler.halted, true, '主要市場該有資料卻空：當天的查詢都停');
});

test('最早的那天判斷錯了：index-history-reset 之後從頭再查，這次往前查到更早', async (t) => {
  const s = await setup(t, { list: [inst(X, 'index')], earliest: '2026-06-01' });
  // 來源對 7 月那一段暫時回空：誤判成最早。
  s.source.empty = (r) => r.start <= '2026-07-31' && r.end >= '2026-07-01' && r.start !== r.end;
  const wrong = await s.fireTick();
  assert.ok(wrong.progress[X]!.earliest! > '2026-07-01');
  s.source.empty = undefined;
  assert.deepEqual(await s.history.commands['index-history-reset']!({}), { result: 'ok' });
  assert.deepEqual((await s.status()).progress, {});
  const st = await s.fireTick();
  assert.ok(st.progress[X]!.earliest! <= '2026-06-01', String(st.progress[X]!.earliest));
  assert.equal((await s.read(X, '1d'))[0]!.tradingDay, '2026-06-01');
});

test('index-history-auto off 不跑、on 再跑；K 棒匯出或全市場 1 分 K 正在跑時不開始', async (t) => {
  const s = await setup(t, { list: [inst(X, 'index')] });
  assert.deepEqual(await s.history.commands['index-history-auto']!({ on: false }), { result: 'off' });
  assert.equal((await s.status()).auto, false);
  await s.fireTick();
  assert.equal(s.requests.length, 0);
  await s.history.commands['index-history-auto']!({ on: true });
  s.busy.v = true;
  await s.fireTick();
  assert.equal(s.requests.length, 0, '別的正在跑');
  s.busy.v = false;
  await s.fireTick();
  assert.ok(s.requests.length > 0);
  await assert.rejects(async () => { await s.history.commands['index-history-auto']!({}); });
});

test('來源斷線：停下，同一個晚上 10 分鐘後再試；排程的預算用完：等下一個晚上', async (t) => {
  const s = await setup(t, { list: [inst(X, 'index')] });
  s.source.fail = () => true;
  const st = await s.fireTick();
  assert.deepEqual([st.last?.stopped, st.last?.failed], ['sourceFailed', 1]);
  s.source.fail = undefined;
  const again = await s.fireTick();
  assert.equal(again.last?.stopped, 'finished');

  // 預算（上限的 0.001％ = 10 萬位元組）連第一個請求（148.5 萬）都不夠。
  const b = await setup(t, { list: [inst(X, 'index')], limits: { dailyBytesFraction: 0.00001, afterCloseBytesFraction: 0.00001 } });
  const bst = await b.fireTick();
  assert.equal(bst.last?.stopped, 'dailyBytes');
  assert.equal(b.requests.length, 0);
  const firstStart = (bst.last as unknown as { startedAt: number }).startedAt;
  b.clock.now += 10 * 60_000_000;
  await b.fireTick();
  assert.equal(((await b.status()).last as unknown as { startedAt: number }).startedAt, firstStart, '同一個晚上不再開一輪');
});

test('只收這一檔、收完的 1 分 K；寫進去的日 K 蓋掉核心寫的、不蓋交易所的；還沒有交易日或指數時 10 分鐘後再看', async (t) => {
  const other = (r: HistoryBarRequest) => [{ ...dayBars(r.instrument, r.end)[0]!, instrument: S }, { ...dayBars(r.instrument, r.end)[0]!, start: localToMicros('TWSE', r.end, 11, 0), high: 999, final: false }];
  const s = await setup(t, { list: [inst(X, 'index')], extra: (r) => (r.start <= DAY && r.end >= DAY ? other(r) : []) });
  const core: Bar = { ...dailyFromMinutes(dayBars(X, DAY))[0]!, source: 'core', close: 1 };
  const exchange: Bar = { ...dailyFromMinutes(dayBars(X, '2026-12-16'))[0]!, source: 'exchange', close: 2 };
  await s.storage.importDailyBars([core, exchange]);
  s.core.tradingDay = undefined;
  assert.equal((await s.fireTick()).last?.stopped, 'noDay');
  s.core.tradingDay = DAY;
  await s.fireTick();
  assert.deepEqual(await s.read(S, '1m'), []);
  assert.ok((await s.read(X, '1m')).every((b) => b.high !== 999));
  const daily = await s.read(X, '1d');
  assert.deepEqual([daily.find((b) => b.tradingDay === DAY)!.close, daily.find((b) => b.tradingDay === DAY)!.source], [97, 'sinopac']);
  assert.deepEqual([daily.find((b) => b.tradingDay === '2026-12-16')!.close, daily.find((b) => b.tradingDay === '2026-12-16')!.source], [2, 'exchange']);

  const none = await setup(t, { list: [inst(S, 'stock')] });
  assert.equal((await none.fireTick()).last?.stopped, 'noIndexes');
  assert.equal((await none.fireTick()).last?.stopped, 'noIndexes', '10 分鐘後再看');
});

test('一檔一直查失敗：這一輪跳過它，另一檔照樣往前補完；失敗的請求不算進今晚的上限；記成 10 分鐘後再試', async (t) => {
  const s = await setup(t, { fail: (r) => r.instrument === Y && r.end < '2026-11-18' });
  const st = await s.fireTick();
  assert.equal(st.last?.stopped, 'sourceFailed');
  assert.ok(st.progress[X]!.earliest, '加權照樣補到最早');
  assert.equal(st.progress[Y]!.earliest, undefined);
  assert.equal(st.last?.failed, 1, '失敗的那一檔這一輪只試一次');
  const ok = s.requests.length - 1;
  const night = (await s.history.commands['index-history']!({})) as unknown as { night: { bytes: number } };
  // 成功的請求：往後各 1 段（30 天）、往前的每段 30 天，對照 1 天。手算：每段 22 × 67,500，對照 67,500。
  const controls = s.requests.filter((r) => r.start === r.end).length;
  assert.equal(night.night.bytes, (ok - controls) * 22 * 67_500 + controls * 67_500);
});

test('wantsTurn：今晚還沒做就要先輪到它；做完、或停在 10 分鐘後再試一次之後就讓；關掉、不在時段都不要', async (t) => {
  const s = await setup(t, { list: [inst(X, 'index')] });
  const h = s.history as unknown as { wantsTurn(): boolean };
  assert.equal(h.wantsTurn(), true);
  await s.fireTick();
  assert.equal(h.wantsTurn(), false, '做完了');
  s.at(addDays(DAY, 1), 15, 0);
  assert.equal(h.wantsTurn(), true, '下一個晚上');
  s.source.fail = () => true;
  assert.equal((await s.fireTick()).last?.stopped, 'sourceFailed');
  assert.equal(h.wantsTurn(), false, '讓過一次');
  s.at(addDays(DAY, 1), 13, 0);
  assert.equal(h.wantsTurn(), false, '不在時段');
  s.at(addDays(DAY, 2), 15, 0);
  assert.equal(h.wantsTurn(), true);
  await s.history.commands['index-history-auto']!({ on: false });
  assert.equal(h.wantsTurn(), false, '關掉了（還沒到下一次檢查就算）');
  await s.history.commands['index-history-auto']!({ on: true });
  s.core.tradingDay = undefined;
  assert.equal((await s.fireTick()).last?.stopped, 'noDay');
  assert.equal(h.wantsTurn(), true, '還沒有交易日不算讓過');
});

test('正在跑一輪時 index-history-reset 拒絕', async (t) => {
  const s = await setup(t, { list: [inst(X, 'index')] });
  let release!: () => void;
  s.source.hold = new Promise<void>((r) => { release = r; });
  const tick = s.fireTick();
  for (let i = 0; i < 200 && !s.history.busy(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(s.history.busy(), true);
  await assert.rejects(async () => { await s.history.commands['index-history-reset']!({}); });
  release();
  await tick;
  assert.deepEqual(await s.history.commands['index-history-reset']!({}), { result: 'ok' });
});
