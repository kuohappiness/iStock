// 台指期第 1 段（1b）：兩個市場同時跑。台股的規則用模擬行情的 SIM（08:00 換日、09:00～13:30），夜盤市場是假的 NITE
// （packages/model/tests/fake-markets.ts：15:00 換日就開盤，前一晚 15:00～05:00、日盤 08:45～13:45）。資料由測試一筆一筆送。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { localTextToMicros, microsToLocalText, parseInstrumentId } from '@istock/model';
import type { AlertCommand } from '@istock/model';
import type { AdapterResult, Bar, HistoryBarRequest, Instrument, InstrumentDay, MarketData, Micros, Snapshot, Trade } from '@istock/sdk';
import { createCalendar, holidayTables } from '../src/core/calendar.ts';
import { createCore } from '../src/core/core.ts';
import type { CoreOptions } from '../src/core/core.ts';
import { createKeepAwake } from '../src/core/keep-awake.ts';
import type { Logger } from '../src/core/log.ts';
import type { Storage, StorageOptions } from '../src/storage/storage.ts';
import { closeBeforeRemoving, manualTimers, openTestStorage, tempDir } from './harness.ts';
import { connectTestAdmin, startServer } from './server-harness.ts';
import '../../../packages/model/tests/fake-markets.ts';

const TW = 'SIM:X1';
const NIGHT = 'NITE:X1';
const time = (text: string): Micros => localTextToMicros(text, 'SIM');
const hm = (ts: Micros) => microsToLocalText(ts, 'SIM').slice(5, 16);
const trade = (instrument: string, text: string, price: number, size = 1): Trade => ({ type: 'trade', v: 0, instrument, source: 'fake', ts: time(text), price, size, side: 'unknown' });
const turn = () => new Promise((r) => setImmediate(r));

interface Options {
  dir?: string;
  otherVenues?: CoreOptions['otherVenues'];
  storage?: Partial<StorageOptions>;
  core?: Partial<CoreOptions>;
  viewing?: string[];
  /** 夜盤市場的開機會卡住：不等它。 */
  stuck?: boolean;
  /** 換日前先改掉的來源行為。 */
  setup?(source: Source): void;
  wrapStorage?(storage: Storage): Storage;
}

/** 假的來源的行為，測試中途可以改。 */
interface Source {
  /** 清單裡有哪幾檔。 */
  listed: string[];
  /** 這一檔的參考價是哪一天的（預設是它的市場現在的交易日）；undefined 是那一檔沒有參考價。 */
  dated(instrument: string): string | undefined;
  listFails: boolean;
  /** 快照：回傳 undefined 的那幾檔不回。 */
  snapshot(instrument: string): Partial<Snapshot> | undefined;
  /** 歷史 K：預設回一根不在交易時段裡的（不是空的，也補不到缺口）。 */
  history(request: HistoryBarRequest): Bar[];
  /** 歷史 K 要等它才回（沒給就馬上回）。 */
  historyGate?(): Promise<void> | undefined;
  /** 訂不到的那幾檔。 */
  refused: string[];
  relogin: undefined | (() => boolean);
  /** 這幾檔的快照一直不回。 */
  stuck: string[];
}

async function startTwo(t: TestContext, start: string, options: Options = {}) {
  const dir = options.dir ?? tempDir(t);
  let now = time(start);
  let emit!: (data: MarketData) => void;
  const logs: string[] = [];
  const note = (event: string, fields?: unknown) => { logs.push(`${event} ${JSON.stringify(fields ?? {})}`); };
  const log: Logger = { info: note, warn: note, error: note, flush: async () => {}, close: async () => {} };
  const calendar = createCalendar(holidayTables());
  const timers = manualTimers(() => now);
  const dayOf = (id: string) => calendar.tradingDayAt(parseInstrumentId(id).venue, now);
  const source: Source = {
    listed: [TW, NIGHT], dated: dayOf, listFails: false,
    snapshot: () => ({}), refused: [], relogin: undefined, stuck: [],
    history: ({ instrument }) => [{ type: 'bar', v: 0, instrument, source: 'fake', ts: now, interval: '1m', start: time(`${dayOf(instrument)}T06:00:00`), tradingDay: dayOf(instrument), open: 10_000, high: 10_000, low: 10_000, close: 10_000, volume: 1, final: true }],
  };
  options.setup?.(source);
  /** 問過來源什麼：清單、快照（哪幾檔、什麼時候）、歷史 K。 */
  const asked = { lists: [] as string[], snapshots: [] as string[], history: [] as HistoryBarRequest[] };
  let gate: Promise<void> | undefined;
  const storage = await openTestStorage({ dir, flushEveryMs: 5, systemNow: () => now, ...options.storage });
  const core = createCore({
    createAdapter(push) {
      emit = push;
      return {
        source: 'fake', simulated: true, start() { emit({ type: 'sourceStatus', v: 0, source: 'fake', ts: now, venue: 'SIM', state: 'connected' }); }, stop() {},
        subscribe: async (instrument) => (source.refused.includes(instrument) ? { ok: false, error: { code: 'notSupported', message: 'test' } } : { ok: true, value: undefined }),
        unsubscribe: async () => {},
        relogin: () => source.relogin?.() ?? false,
        async instruments(): Promise<AdapterResult<{ instruments: Instrument[]; days: InstrumentDay[] }>> {
          asked.lists.push(hm(now));
          await gate;
          if (source.listFails) return { ok: false, error: { code: 'disconnected', message: 'test' } };
          const instruments = source.listed.map((instrument): Instrument => {
            const { venue, symbol } = parseInstrumentId(instrument);
            const future = venue === 'NITE';
            return { type: 'instrument', v: 0, source: 'fake', ts: now, instrument, symbol, venue, name: `虛構${symbol}`, kind: future ? 'future' : 'stock', currency: 'TWD', priceDecimals: future ? 0 : 2, lotSize: future ? 1 : 1000, tickRule: future ? 'nite-point' : 'tw-stock' };
          });
          const days = source.listed.flatMap((instrument): InstrumentDay[] => {
            const tradingDay = source.dated(instrument);
            return tradingDay === undefined ? [] : [{ type: 'instrumentDay', v: 0, source: 'fake', ts: now - 3600_000_000, instrument, tradingDay, referencePrice: 10_000, limitUp: 11_000, limitDown: 9_000 }];
          });
          return { ok: true, value: { instruments, days } };
        },
        async snapshots(ids = []) {
          asked.snapshots.push(`${hm(now)} ${ids.join(',')}`);
          if (ids.some((id) => source.stuck.includes(id))) await new Promise(() => {});
          return { ok: true, value: ids.flatMap((instrument): Snapshot[] => {
            const extra = source.snapshot(instrument);
            return extra ? [{ type: 'snapshot', v: 0, instrument, source: 'fake', ts: now - 1, tradingDay: dayOf(instrument), referencePrice: 10_000, volume: 0, ...extra }] : [];
          }) };
        },
        async historyBars(request) { asked.history.push(request); await source.historyGate?.(); return { ok: true, value: source.history(request) }; },
        usage: async () => ({ ok: true, value: { connections: 1, bytes: 0, limitBytes: 500_000_000, remainingBytes: 500_000_000 } }),
      };
    },
    clock: { kind: 'manual', now: () => now }, venue: 'SIM', otherVenues: options.otherVenues ?? ['NITE'], calendar, storage: options.wrapStorage?.(storage) ?? storage, quota: 10, systemNow: () => now, timers, log,
    sleepGapMicros: 60_000_000, alertBackfillTimeoutMs: 24 * 3600_000, schedulerLimits: { queryTimeoutMs: 24 * 3600_000 },
    ...options.core,
  });
  closeBeforeRemoving(dir, () => core.stop());
  const told: [string, unknown][] = []; // 告訴裝置的控制訊息
  const { broadcast } = core.bus;
  core.bus.broadcast = (key, message) => { told.push([key, message]); broadcast.call(core.bus, key, message); };
  await core.start();
  if (!options.stuck) await core.rolled(); // 開機不等夜盤市場：測試裡等它也好
  core.setDemand('d1', 'viewing', options.viewing ?? [TW, NIGHT]);
  const settle = async () => {
    for (let i = 0; i < 5; i++) { await core.subscriptions.settled(); await core.snapshots.idle(); await turn(); }
    await storage.flush();
  };
  await settle();
  return {
    core, storage, dir, source, asked, logs, told, settle, calendar,
    set(text: string) { now = time(text); },
    now: () => now,
    async tick(text?: string) { if (text) now = time(text); timers.fire(); await core.tick(); await settle(); },
    /** 5 秒 5 秒走到，不等查詢（有一檔的快照一直不回時用）。 */
    async beat(text: string) { const to = time(text); while (now < to) { now = Math.min(to, now + 5_000_000); timers.fire(); await core.tick(); await new Promise((r) => setTimeout(r, 10)); } },
    /** 半分鐘半分鐘走到（不當成睡著）。 */
    async walk(text: string) { const to = time(text); while (now < to) { now = Math.min(to, now + 30_000_000); timers.fire(); await core.tick(); await core.snapshots.idle(); await turn(); } await settle(); },
    send(...list: MarketData[]) { for (const data of list) emit(data); },
    state(state: 'connected' | 'reconnecting') { emit({ type: 'sourceStatus', v: 0, source: 'fake', ts: now, venue: 'SIM', state }); },
    holdList() { let open!: () => void; gate = new Promise((r) => { open = r; }); return () => { gate = undefined; open(); }; },
    freeList() { gate = undefined; },
    fire() { timers.fire(); },
    bars: (id: string) => core.bars.bars(id).map((b) => [hm(b.start), b.close, b.tradingDay]),
    days: () => [TW, NIGHT].map((id) => core.snapshots.get(id)?.tradingDay),
    alert: (command: AlertCommand) => core.alerts.apply({ opId: `op${++ops}`, deviceId: 'dev1', command }),
    /** 等到條件成立（背景執行緒存帳、查詢要一點時間）。 */
    async until(done: () => boolean) { for (let i = 0; i < 1000 && !done(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(done()); },
  };
}
let ops = 0;

test('各自換日：台股 08:00、夜盤市場 15:00，一個換日不動另一個的 K 棒、快照與資料流；送給裝置的交易日一直是台股的', async (t) => {
  const h = await startTwo(t, '2026-12-01T13:20:00');
  assert.equal(h.core.tradingDay, '2026-12-01');
  assert.deepEqual(h.days(), ['2026-12-01', '2026-12-01']);
  h.send(trade(TW, '2026-12-01T13:20:00', 10_100), trade(NIGHT, '2026-12-01T13:20:00', 10_200));
  h.source.snapshot = (id) => (id === TW ? { volume: 1, last: 10_100, open: 10_100, high: 10_100, low: 10_100 } : {});
  await h.walk('2026-12-01T14:59:59');
  const streams = [`trade|${TW}|regular`, `trade|${NIGHT}|regular`, `bar|${TW}|regular|1m`, `snapshot|${NIGHT}|regular`];
  const generations = () => streams.map((s) => h.core.bus.stream(s)?.generation);
  const before = generations();
  h.told.length = 0;

  await h.walk('2026-12-01T15:00:00');
  assert.deepEqual([h.core.tradingDay, h.days()], ['2026-12-01', ['2026-12-01', '2026-12-02']]);
  assert.deepEqual(h.bars(TW), [['12-01T13:20', 10_100, '2026-12-01']], '台股今天的 K 棒還在');
  assert.deepEqual(h.bars(NIGHT), []);
  assert.deepEqual([h.core.snapshots.get(TW)!.last, h.core.snapshots.get(NIGHT)!.last], [10_100, undefined]);
  assert.deepEqual(generations().map((g, i) => g === before[i]), [true, false, true, false], '只換自己的資料流');
  assert.deepEqual(h.told.filter(([key]) => key === 'tradingDay'), [['tradingDay', { tradingDay: '2026-12-01' }]]);
  assert.equal(h.core.scheduler.status().tradingDay, '2026-12-01', '來源的帳跟著台股');

  h.send(trade(NIGHT, '2026-12-01T15:00:01', 10_300));
  await h.walk('2026-12-02T04:59:30');
  h.send(trade(NIGHT, '2026-12-02T04:59:30', 10_400));
  await h.walk('2026-12-02T07:59:59');
  const night = generations();
  await h.walk('2026-12-02T08:00:01');
  assert.deepEqual([h.core.tradingDay, h.days()], ['2026-12-02', ['2026-12-02', '2026-12-02']]);
  assert.deepEqual(h.bars(TW), []);
  assert.deepEqual(h.bars(NIGHT), [['12-01T15:00', 10_300, '2026-12-02'], ['12-02T04:59', 10_400, '2026-12-02']], '夜盤的 K 棒跨過台股換日');
  assert.equal(h.core.snapshots.get(NIGHT)!.last, 10_400);
  assert.deepEqual(generations().map((g, i) => g === night[i]), [false, true, false, true]);
  assert.deepEqual(h.told.filter(([key]) => key === 'tradingDay').at(-1), ['tradingDay', { tradingDay: '2026-12-02' }]);
  h.send(trade(TW, '2026-12-02T09:00:01', 10_500), trade(NIGHT, '2026-12-02T08:45:01', 10_600));
  assert.deepEqual([h.bars(TW), h.bars(NIGHT).length], [[['12-02T09:00', 10_500, '2026-12-02']], 3]);
});

test('一個市場換日卡在商品清單，另一個照常收、照常走', async (t) => {
  // 夜盤市場 15:00 卡住：台股的五檔照收。
  const h = await startTwo(t, '2026-12-01T13:20:00');
  h.send(trade(TW, '2026-12-01T13:20:00', 10_100));
  await h.walk('2026-12-01T14:59:59');
  const open = h.holdList();
  h.set('2026-12-01T15:00:00');
  const stuck = h.core.tick();
  for (let i = 0; i < 20; i++) await turn();
  h.send(trade(NIGHT, '2026-12-01T15:00:00', 10_300));
  await h.until(() => h.asked.lists.at(-1) === '12-01T15:00');
  h.asked.snapshots.length = 0;
  const again = h.core.tick();
  for (let i = 0; i < 20; i++) await turn();
  assert.deepEqual(h.asked.snapshots, [], '換到一半不查：手上還是前一天的');
  h.send({ type: 'book', v: 0, instrument: TW, source: 'fake', ts: time('2026-12-01T15:00:00'), bids: [{ price: 10_050, size: 1 }], asks: [] });
  assert.equal(h.core.snapshots.get(TW)!.bidPrice, 10_050, '台股的快照不等夜盤市場');
  assert.equal(h.core.snapshots.get(NIGHT)!.tradingDay, '2026-12-01', '換到一半');
  assert.equal(h.core.bars.bars(NIGHT).length, 1, '夜盤的 K 棒照收');
  open();
  await Promise.all([stuck, again]);
  await h.settle();
  assert.equal(h.core.snapshots.get(NIGHT)!.last, 10_300);

  // 台股 08:00 卡住（卡到 08:46）：夜盤市場的日盤照常收 K 棒、收完、更新快照。
  await h.walk('2026-12-02T07:59:59');
  const release = h.holdList();
  h.set('2026-12-02T08:00:00');
  const ticks = [h.core.tick()];
  await h.until(() => h.asked.lists.at(-1) === '12-02T08:00');
  for (const at of ['08:30:00', '08:45:00', '08:45:30', '08:46:05']) {
    h.set(`2026-12-02T${at}`);
    if (at === '08:45:30') h.send(trade(NIGHT, '2026-12-02T08:45:30', 10_700));
    ticks.push(h.core.tick());
    for (let i = 0; i < 20; i++) await turn();
    await h.core.snapshots.idle(); // 08:30 那個時段的快照先查完，不然會蓋掉後面的成交
  }
  assert.equal(h.core.snapshots.get(NIGHT)!.last, 10_700);
  assert.equal(h.core.bars.bars(NIGHT).at(-1)!.final, true, '夜盤市場的 K 棒照樣收完');
  release();
  await Promise.all(ticks);
  await h.settle();
  assert.deepEqual(h.days(), ['2026-12-02', '2026-12-02']);
});

test('全市場快照：各照各的時段查；台股 08:00 換日不會讓夜盤市場同一個時段再查，重開也記得', async (t) => {
  const h = await startTwo(t, '2026-12-02T04:30:00', { viewing: [] });
  h.asked.snapshots.length = 0;
  await h.walk('2026-12-02T09:06:00');
  assert.deepEqual(h.asked.snapshots, [`12-02T04:35 ${NIGHT}`, `12-02T08:30 ${NIGHT}`, `12-02T08:45 ${TW}`, `12-02T08:50 ${NIGHT}`, `12-02T09:05 ${TW}`]);
  await h.core.stop();
  const night = await startTwo(t, '2026-12-01T22:50:00', { viewing: [] });
  await night.walk('2026-12-02T08:31:00');
  await night.core.stop();
  const again = await startTwo(t, '2026-12-02T08:40:00', { viewing: [], dir: night.dir });
  assert.deepEqual(again.asked.snapshots, [`12-02T08:40 ${TW}`], '夜盤市場 08:30 那個時段查過了；台股今天還沒查過');
  await again.walk('2026-12-02T08:51:00');
  assert.ok(again.asked.snapshots.includes(`12-02T08:50 ${NIGHT}`));
});

test('台股停著的那幾天的帳：重開跨過台股換日，夜盤市場的那一格還在', async (t) => {
  const h = await startTwo(t, '2026-12-01T22:50:00', { viewing: [] });
  await h.walk('2026-12-02T04:36:00');
  await h.core.stop();
  const again = await startTwo(t, '2026-12-02T08:10:00', { viewing: [], dir: h.dir });
  assert.deepEqual(again.asked.snapshots, [`12-02T08:10 ${TW}`], '夜盤 04:35 那個時段查過了，不再查');
  assert.equal(again.core.scheduler.market('nite').lastSnapshotSlot, time('2026-12-02T04:35:00'));
});

test('收盤那一份：各記各的有沒有拿到，拿到的寫自己的日 K', async (t) => {
  const h = await startTwo(t, '2026-12-01T13:40:00', { viewing: [], setup(s) { s.snapshot = (id) => (id === TW ? { volume: 5, open: 10_000, high: 10_100, low: 9_900, last: 10_050 } : { volume: 7, open: 10_200, high: 10_300, low: 10_100, last: 10_250 }); } });
  await h.walk('2026-12-01T13:46:00');
  const { scheduler } = h.core;
  assert.deepEqual([scheduler.closingFetched, scheduler.market('nite').closingFetched], [true, false]);
  await h.walk('2026-12-01T14:01:00');
  assert.equal(scheduler.market('nite').closingFetched, true);
  const daily = async (id: string) => (await h.storage.readBars({ instrument: id, interval: '1d', from: time('2026-12-01T00:00:00'), to: time('2026-12-02T00:00:00') })).bars.map((b) => [b.tradingDay, b.close]);
  assert.deepEqual([await daily(TW), await daily(NIGHT)], [[['2026-12-01', 10_050]], [['2026-12-01', 10_250]]]);
  await h.walk('2026-12-01T15:01:00');
  assert.deepEqual([scheduler.closingFetched, scheduler.market('nite').closingFetched], [true, false], '夜盤市場換日：只有自己的歸零');
});

test('啟動時清單只查一次；重開用各自存的那一份，不再查；換日各查各的，存的時候不刪別的市場的', async (t) => {
  const h = await startTwo(t, '2026-12-01T14:50:00');
  assert.deepEqual(h.asked.lists, ['12-01T14:50']);
  await h.walk('2026-12-01T15:00:30');
  assert.deepEqual(h.asked.lists, ['12-01T14:50', '12-01T15:00']);
  h.send(trade(NIGHT, '2026-12-01T15:00:30', 10_300));
  await h.walk('2026-12-01T15:10:00');
  await h.core.stop();
  const again = await startTwo(t, '2026-12-01T15:20:00', { dir: h.dir });
  assert.deepEqual(again.asked.lists, [], '兩個市場都用存起來的');
  assert.deepEqual(again.days(), ['2026-12-01', '2026-12-02']);
  assert.deepEqual(again.core.instrumentList().map((i) => i.instrument), [TW, NIGHT]);
  assert.equal(again.core.snapshots.get(NIGHT)!.last, undefined, '存起來的快照是 15:05 刷新的那一份（來源回的沒有成交價）');
  await again.walk('2026-12-02T08:00:30');
  await again.core.stop();
  const third = await startTwo(t, '2026-12-02T08:01:30', { dir: h.dir });
  assert.deepEqual(third.asked.lists, [], '台股換日存新的，夜盤市場的還在');
  assert.deepEqual(third.days(), ['2026-12-02', '2026-12-02']);
});

test('存起來的快照：各存各的，重開各拿各的', async (t) => {
  const price = { [TW]: 10_010, [NIGHT]: 10_020 } as Record<string, number>;
  const setup = (s: Source) => { s.snapshot = (id) => ({ volume: 1, last: price[id]!, high: price[id]!, low: price[id]!, open: price[id]! }); };
  const h = await startTwo(t, '2026-12-01T10:00:00', { viewing: [], setup });
  await h.core.stop();
  const again = await startTwo(t, '2026-12-01T10:01:00', { viewing: [], dir: h.dir, setup });
  assert.deepEqual(again.asked.snapshots, [], '同一個時段不再查');
  assert.deepEqual([TW, NIGHT].map((id) => again.core.snapshots.get(id)!.last), [10_010, 10_020]);
});

test('清單查不到：兩個市場一起重查，一次只送一個請求；查到了各拿各的', async (t) => {
  // 16:00：台股還在 12 月 1 日，夜盤市場已經是 2 日。
  const h = await startTwo(t, '2026-12-01T16:00:00', { setup(s) { s.listFails = true; } });
  assert.deepEqual([h.asked.lists.length, h.core.status().instruments, h.core.status().markets!.nite!.instruments], [1, 0, 0]);
  assert.equal(h.core.status().markets!.nite!.instrumentsFailure!.code, 'disconnected');
  await h.tick('2026-12-01T16:00:10');
  await h.until(() => h.asked.lists.length >= 2);
  h.source.listFails = false;
  await h.walk('2026-12-01T16:03:00');
  await h.until(() => h.core.instrumentList().length === 2);
  assert.equal(h.asked.lists.length, 3);
  assert.deepEqual(h.days(), ['2026-12-01', '2026-12-02']);
});

test('清單裡沒有那個市場的商品：台股照常，不會每 30 秒重查整份清單', async (t) => {
  const h = await startTwo(t, '2026-12-01T10:00:00', { viewing: [TW], setup(s) { s.listed = [TW]; } });
  await h.walk('2026-12-01T10:29:00');
  assert.equal(h.asked.lists.length, 1);
  assert.deepEqual([h.core.status().instruments, h.core.status().markets!.nite!.instruments], [1, 0]);
  h.source.listed = [TW, NIGHT];
  await h.walk('2026-12-01T10:31:00');
  await h.until(() => h.core.instrumentList().length === 2);
  assert.equal(h.asked.lists.length, 2);
});

test('參考價各看各的：夜盤市場的還沒換好，不影響台股的（反過來也是）', async (t) => {
  for (const late of [NIGHT, TW]) {
    const other = late === TW ? NIGHT : TW;
    const h = await startTwo(t, '2026-12-01T10:00:00', { setup(s) { const { dated } = s; s.dated = (id) => (id === late ? '2026-11-30' : dated(id)); } });
    const missing = (id: string) => (id === TW ? h.core.status() : h.core.status().markets!.nite!).referencesMissing !== undefined;
    assert.deepEqual([missing(late), missing(other)], [true, false], late);
    h.source.dated = (id) => h.calendar.tradingDayAt(parseInstrumentId(id).venue, time('2026-12-01T10:00:00'));
    await h.walk('2026-12-01T10:10:30');
    await h.until(() => !missing(late));
    assert.equal(h.core.snapshots.get(late)!.referencePrice, 10_000);
    await h.core.stop();
  }
});

test('重新登入：別的市場在盤中就不叫（會斷掉它的行情）', async (t) => {
  let calls = 0;
  const h = await startTwo(t, '2026-12-02T07:59:00');
  const { dated } = h.source;
  h.source.dated = (id) => (id === TW ? '2026-12-01' : dated(id));
  h.source.relogin = () => { calls++; return false; }; // 來源說沒有重新登入：下次重查再試
  const retried = () => h.logs.filter((l) => l.startsWith('core.references-missing')).length;
  await h.tick('2026-12-02T08:00:00');
  assert.deepEqual([calls, retried()], [1, 1]);
  await h.tick('2026-12-02T08:10:30');
  await h.until(() => retried() === 2);
  assert.equal(calls, 2);
  await h.tick('2026-12-02T08:46:00');
  await h.until(() => retried() === 3);
  assert.equal(calls, 2, '08:45 夜盤市場的日盤開了');
});

test('夜盤市場的快照整份回空：不會停掉整個來源；台股的回空照樣停', async (t) => {
  const h = await startTwo(t, '2026-12-01T10:00:00', { viewing: [], setup(s) { s.snapshot = (id) => (id === NIGHT ? undefined : {}); } });
  await h.walk('2026-12-01T10:21:00');
  assert.equal(h.core.scheduler.halted, false);
  h.source.snapshot = () => undefined;
  await h.walk('2026-12-01T10:36:00');
  assert.equal(h.core.scheduler.halted, true);
});

test('盤中補 K：每檔每天的次數（這裡設成 1 次）照自己的交易日算，台股換日不讓夜盤市場多補一次；歷史 K 回空也不停掉來源', async (t) => {
  const core = { schedulerLimits: { queryTimeoutMs: 24 * 3600_000, intradayBackfillPerInstrument: 1 } };
  const setup = (s: Source) => { s.history = () => []; s.snapshot = () => ({ volume: 3, last: 10_000, open: 10_000, high: 10_000, low: 10_000 }); };
  let h = await startTwo(t, '2026-12-01T22:00:00', { viewing: [NIGHT], setup, core });
  h.send(trade(NIGHT, '2026-12-01T22:00:10', 10_100));
  await h.walk('2026-12-01T22:02:00');
  await h.until(() => h.asked.history.length === 1);
  assert.deepEqual(h.asked.history.map((r) => [r.instrument, r.start, r.end]), [[NIGHT, '2026-12-01', '2026-12-02']]);
  await h.walk('2026-12-02T09:10:00');
  assert.equal(h.core.scheduler.halted, false);
  assert.equal(h.asked.history.filter((r) => r.instrument === NIGHT).length, 1, '台股 08:00 換日之後，夜盤市場同一天還是只有一次');
  // 重開也記得。
  await h.core.stop();
  h = await startTwo(t, '2026-12-02T09:12:00', { viewing: [NIGHT], dir: h.dir, setup, core });
  assert.ok(h.core.bars.pending(NIGHT), '缺口還在');
  await h.walk('2026-12-02T09:15:00');
  assert.equal(h.core.scheduler.status().historyToday, 0);
  // 夜盤市場自己換日之後又有一次。
  await h.walk('2026-12-02T15:10:00');
  const before = h.asked.history.filter((r) => r.instrument === NIGHT).length;
  h.state('reconnecting');
  await h.walk('2026-12-02T15:12:00');
  h.state('connected');
  h.send(trade(NIGHT, '2026-12-02T15:12:10', 10_200));
  await h.walk('2026-12-02T15:14:00');
  await h.until(() => h.asked.history.filter((r) => r.instrument === NIGHT).length === before + 1);
  assert.deepEqual(h.asked.history.at(-1), { instrument: NIGHT, interval: '1m', start: '2026-12-02', end: '2026-12-03' });
});

/** 那一檔的市場那一天、到現在為止每一分鐘都有的歷史 K（收盤價是 9,000 加幾點幾分，看得出是補的）。 */
const everyMinute = (instrument: string, from: string, to: Micros, tradingDay: string): Bar[] => {
  const bars: Bar[] = [];
  for (let start = time(from); start + 60_000_000 <= to; start += 60_000_000) {
    const price = 9_000 + Number(hm(start).slice(6).replace(':', ''));
    bars.push({ type: 'bar', v: 0, instrument, source: 'fake', ts: to, interval: '1m', start, tradingDay, open: price, high: price, low: price, close: price, volume: 1, final: true });
  }
  return bars;
};

test('GB-16 斷線 20 分鐘再接回：兩個市場正在看的都自己補齊（先補一次、那一分鐘結束再補完），次數各記各的', async (t) => {
  let now = 0;
  const h = await startTwo(t, '2026-12-01T10:00:00', { setup(s) { s.history = ({ instrument }) => everyMinute(instrument, '2026-12-01T09:00:00', now, '2026-12-01'); } });
  /** 走到那一刻，路上每 10 秒兩檔各成交一筆；送出去的查詢等它回來。 */
  const trading = async (from: string, to: string, send = true) => {
    for (now = time(from); now <= time(to); now += 10_000_000) {
      const at = `2026-12-01T${hm(now).slice(6)}:${String(Math.round(now / 1_000_000) % 60).padStart(2, '0')}`;
      h.set(at);
      if (send) h.send(trade(TW, at, 10_100), trade(NIGHT, at, 10_200));
      await h.tick();
      await h.until(() => h.asked.history.length === h.core.scheduler.status().historyToday);
      await h.settle();
    }
  };
  const asked = () => [TW, NIGHT].map((id) => h.asked.history.filter((r) => r.instrument === id).length);
  const books = async () => { const ledger = (await h.storage.loadLedger('fake'))!; return [ledger.backfills, ledger.markets!['nite']!.backfills]; };
  await trading('2026-12-01T10:00:10', '2026-12-01T10:05:00');
  const before = asked();
  h.state('reconnecting');
  await trading('2026-12-01T10:05:10', '2026-12-01T10:25:00', false);
  assert.deepEqual(asked(), before, '斷著的時候不查');
  h.state('connected');
  await trading('2026-12-01T10:25:10', '2026-12-01T10:25:50');
  assert.deepEqual(asked(), before.map((n) => n + 1), '接回的那一分鐘就先補一次');
  for (const id of [TW, NIGHT]) assert.deepEqual(h.core.bars.bars(id).filter((b) => hm(b.start) >= '12-01T10:06' && hm(b.start) < '12-01T10:25').map((b) => b.close), Array.from({ length: 19 }, (_, i) => 10_006 + i), id);
  await trading('2026-12-01T10:26:00', '2026-12-01T10:27:30');
  assert.deepEqual(asked(), before.map((n) => n + 2), '那一分鐘結束再補完，之後不再查');
  for (const id of [TW, NIGHT]) assert.equal(h.core.bars.pending(id), undefined, id);
  assert.deepEqual(await h.storage.openGaps(), []);
  assert.deepEqual(await books(), [{ [TW]: before[0]! + 2 }, { [NIGHT]: before[1]! + 2 }]);
  await h.core.stop();
});

test('夜盤那一檔今天只剩最後一次：看它自己那一格，不先補，留給補完', async (t) => {
  let now = 0;
  const h = await startTwo(t, '2026-12-01T10:00:00', { viewing: [NIGHT],
    setup(s) { s.history = ({ instrument }) => everyMinute(instrument, '2026-12-01T08:45:00', now, '2026-12-01'); },
    core: { schedulerLimits: { queryTimeoutMs: 24 * 3600_000, intradayBackfillPerInstrument: 2 } } });
  const step = async (text: string, price?: number) => {
    now = time(text);
    h.set(text);
    if (price) h.send(trade(NIGHT, text, price));
    await h.tick();
    await h.until(() => h.asked.history.length === h.core.scheduler.status().historyToday);
    await h.settle();
  };
  await step('2026-12-01T10:00:10', 10_200);
  await step('2026-12-01T10:01:05');
  assert.deepEqual([h.asked.history.length, h.core.bars.pending(NIGHT)], [1, undefined], '打開時補一次');
  h.state('reconnecting');
  await step('2026-12-01T10:01:50');
  await step('2026-12-01T10:02:40');
  await step('2026-12-01T10:03:10');
  h.state('connected');
  await step('2026-12-01T10:03:20', 10_300);
  await step('2026-12-01T10:03:50');
  assert.equal(h.asked.history.length, 1);
  await step('2026-12-01T10:04:05');
  assert.deepEqual([h.asked.history.length, h.core.bars.pending(NIGHT)], [2, undefined]);
  await h.core.stop();
});

test('來源一直補不齊、等著再試的時候又斷線接回：兩個市場都馬上再查，不用等', async (t) => {
  const h = await startTwo(t, '2026-12-01T10:00:00');
  const asked = () => [TW, NIGHT].map((id) => h.asked.history.filter((r) => r.instrument === id).length);
  const both = (text: string) => h.send(trade(TW, text, 10_100), trade(NIGHT, text, 10_200));
  /** 每半分鐘走一步，送出去的查詢等它回來。 */
  const walk = async (to: string) => {
    for (let at = h.now() + 30_000_000; at <= time(to); at += 30_000_000) {
      h.set(microsToLocalText(at, 'SIM').slice(0, 19));
      await h.tick();
      await h.until(() => h.asked.history.length === h.core.scheduler.status().historyToday);
      await h.settle();
    }
  };
  both('2026-12-01T10:00:10');
  await walk('2026-12-01T10:12:00');
  const before = asked();
  // 補不齊：1、2、4 分鐘再試（10:01、10:02、10:04、10:08 各一次），下一次要到 10:16。
  assert.ok(before.every((n) => n >= 4), `${before}`);
  await walk('2026-12-01T10:12:30');
  assert.deepEqual(asked(), before, '還在等');
  h.state('reconnecting');
  await walk('2026-12-01T10:13:00');
  h.state('connected');
  both('2026-12-01T10:13:05');
  await walk('2026-12-01T10:13:30');
  assert.deepEqual(asked(), before.map((n) => n + 1));
  await h.core.stop();
});

test('斷線重連：兩個市場都記缺口、都換世代', async (t) => {
  const h = await startTwo(t, '2026-12-01T10:00:00');
  h.send(trade(TW, '2026-12-01T10:00:00', 10_100), trade(NIGHT, '2026-12-01T10:00:00', 10_200));
  await h.walk('2026-12-01T10:05:00');
  const generation = (id: string) => h.core.bus.stream(`trade|${id}|regular`)!.generation;
  const before = [generation(TW), generation(NIGHT)];
  h.state('reconnecting');
  await h.walk('2026-12-01T10:07:00');
  h.state('connected');
  h.send(trade(TW, '2026-12-01T10:07:10', 10_100), trade(NIGHT, '2026-12-01T10:07:10', 10_200));
  for (const [i, id] of [TW, NIGHT].entries()) {
    assert.notEqual(generation(id), before[i], id);
    assert.equal(hm(h.core.bars.pending(id)!.to), '12-01T10:07', id);
  }
});

test('電腦睡著：兩個市場都記缺口', async (t) => {
  const h = await startTwo(t, '2026-12-01T10:00:00');
  h.send(trade(TW, '2026-12-01T10:00:00', 10_100), trade(NIGHT, '2026-12-01T10:00:00', 10_200));
  await h.walk('2026-12-01T10:01:00');
  await h.tick('2026-12-01T10:10:00');
  h.send(trade(TW, '2026-12-01T10:10:10', 10_100), trade(NIGHT, '2026-12-01T10:10:10', 10_200));
  for (const id of [TW, NIGHT]) assert.equal(hm(h.core.bars.pending(id)!.to), '12-01T10:10', id);
});

test('重開：各自的水位接各自的那一天', async (t) => {
  const h = await startTwo(t, '2026-12-01T13:20:00');
  h.send(trade(TW, '2026-12-01T13:20:00', 10_100));
  await h.walk('2026-12-01T15:01:00');
  h.send(trade(NIGHT, '2026-12-01T15:01:00', 10_300));
  await h.walk('2026-12-01T15:03:00');
  await h.core.stop();
  const again = await startTwo(t, '2026-12-01T15:30:00', { dir: h.dir });
  again.send(trade(NIGHT, '2026-12-01T15:30:10', 10_400));
  const gap = again.core.bars.pending(NIGHT)!;
  assert.deepEqual([hm(gap.from), hm(gap.to), gap.tradingDay], ['12-01T15:02', '12-01T15:30', '2026-12-02']);
  assert.equal(again.core.bars.pending(TW)?.tradingDay ?? '2026-12-01', '2026-12-01');
});

test('寫入的佇列滿了丟掉的 K 棒：回到自己那個市場等補', async (t) => {
  const h = await startTwo(t, '2026-12-01T10:00:00', { storage: { maxQueue: 0 }, viewing: [NIGHT] });
  h.send(trade(NIGHT, '2026-12-01T10:00:00', 10_200));
  await h.walk('2026-12-01T10:02:00');
  h.send(trade(NIGHT, '2026-12-01T10:02:00', 10_200));
  assert.equal(hm(h.core.bars.pending(NIGHT)!.to), '12-01T10:00', '只有訂到以前的');
  await h.walk('2026-12-01T10:04:00');
  await h.until(() => hm(h.core.bars.pending(NIGHT)!.to) === '12-01T10:02');
});

test('市場狀態各看各的：夜盤市場在跳不代表台股有資料；告訴裝置的是台股的', async (t) => {
  const h = await startTwo(t, '2026-12-02T08:30:00', { setup(s) { s.snapshot = () => ({}); } });
  await h.walk('2026-12-02T09:09:00');
  h.send(trade(NIGHT, '2026-12-02T09:09:00', 10_200));
  await h.walk('2026-12-02T09:11:00');
  assert.deepEqual([h.core.status().market, h.core.status().markets!.nite!.market], ['unknown', 'normal']);
  assert.deepEqual(h.told.filter(([key]) => key === 'market.state').map(([, m]) => m), [{ state: 'unknown' }]);
});

test('行情停了的偵測只看台股：夜盤市場還在推，台股停了照樣看得出來；查的只有台股的', async (t) => {
  let volume = 5;
  const h = await startTwo(t, '2026-12-01T10:00:00', { setup(s) { s.snapshot = () => ({ volume, last: 10_000, high: 10_000, low: 10_000, open: 10_000 }); } });
  h.send(trade(TW, '2026-12-01T10:00:00', 10_000));
  h.asked.snapshots.length = 0;
  for (let i = 1; i <= 20 && h.core.status().source === 'connected'; i++) {
    const at = `2026-12-01T10:${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`;
    volume += 5;
    h.send(trade(NIGHT, at, 10_200));
    await h.tick(at);
  }
  assert.equal(h.core.status().source, 'reconnecting');
  assert.ok(h.asked.snapshots.filter((s) => !s.startsWith('12-01T10:05')).every((s) => s.endsWith(` ${TW}`)), h.asked.snapshots.join('；'));
});

test('到價提醒：交易日照那一檔的市場；一個市場換日，另一個的提醒不重新定邊', async (t) => {
  const h = await startTwo(t, '2026-12-01T13:28:00');
  const get = (id: string) => { const found = h.core.alerts.list().find((a) => a.id === id); assert.ok(found, id); return found; };
  for (const [alertId, instrument] of [['tw', TW], ['night', NIGHT]] as const) await h.alert({ op: 'create', alertId, instrument, condition: 'price.gte', value: 10_400, daily: true });
  // 今天兩檔都碰過 10,400 了。
  h.send(trade(TW, '2026-12-01T13:29:00', 10_500), trade(NIGHT, '2026-12-01T13:29:00', 10_500));
  await h.settle();
  await h.alert({ op: 'create', alertId: 'up', instrument: NIGHT, condition: 'change.gte', value: 300, daily: false, ifMet: true });
  assert.deepEqual([get('tw').side, get('night').side, get('up').side], ['met', 'met', 'met']);

  await h.walk('2026-12-01T15:00:00');
  assert.deepEqual([get('tw').side, get('night').side], ['met', 'pending'], '夜盤市場換日：只有它的照參考價重新定邊');
  assert.deepEqual([get('up').level, get('up').side], [10_300, 'pending']);
  h.send(trade(NIGHT, '2026-12-01T15:00:10', 10_350));
  await h.until(() => get('up').side === 'met');
  h.send(trade(NIGHT, '2026-12-01T15:00:11', 10_450));
  await h.settle();
  const events = async () => (await h.core.alerts.events()).filter((e) => e.kind === 'trigger').map((e) => [e.alertId, e.tradingDay]).sort();
  assert.deepEqual(await events(), [['night', '2026-12-01'], ['night', '2026-12-02'], ['tw', '2026-12-01'], ['up', '2026-12-02']]);

  await h.walk('2026-12-02T08:00:00');
  assert.deepEqual([get('tw').side, get('night').side], ['pending', 'met'], '台股換日：夜盤市場的還是到了，不會再響');
  h.send(trade(NIGHT, '2026-12-02T08:45:10', 10_460));
  await h.settle();
  assert.equal((await events()).length, 4);
});

test('到價提醒重開：夜盤市場的照它的那一天換算；停著的那段補查，觸發記在它的那一天', async (t) => {
  const h = await startTwo(t, '2026-12-01T14:50:00');
  await h.alert({ op: 'create', alertId: 'up', instrument: NIGHT, condition: 'change.gte', value: 300, daily: false });
  await h.alert({ op: 'create', alertId: 'price', instrument: NIGHT, condition: 'price.gte', value: 10_200, daily: false });
  await h.core.stop();
  const again = await startTwo(t, '2026-12-01T16:00:00', { dir: h.dir, setup(s) { s.snapshot = () => ({ volume: 9, open: 10_000, high: 10_250, low: 10_000, last: 10_100 }); } });
  assert.equal(again.core.alerts.list().find((a) => a.id === 'up')!.levelDay, '2026-12-02');
  await again.walk('2026-12-01T16:01:00');
  await again.until(() => again.core.alerts.list().find((a) => a.id === 'price')!.side === 'met');
  assert.deepEqual((await again.core.alerts.events()).map((e) => [e.alertId, e.via, e.tradingDay]), [['price', 'backfill', '2026-12-02']]);
});

test('到價提醒改用快照：照那一檔的市場在不在盤中計時', async (t) => {
  const h = await startTwo(t, '2026-12-01T21:00:00', { viewing: [], setup(s) { s.refused = [NIGHT]; } });
  await h.alert({ op: 'create', alertId: 'n', instrument: NIGHT, condition: 'price.gte', value: 10_400, daily: false });
  await h.walk('2026-12-01T21:03:00');
  assert.deepEqual(h.core.alerts.snapshotMode(), [NIGHT], '夜盤開著、台股收了，照樣算');
  h.source.snapshot = () => ({ volume: 9, open: 10_000, high: 10_410, low: 10_000, last: 10_300 });
  await h.walk('2026-12-01T21:06:00');
  await h.until(() => h.core.alerts.list().find((a) => a.id === 'n')!.side === 'met');
  assert.deepEqual((await h.core.alerts.events()).map((e) => [e.via, e.tradingDay]), [['snapshot', '2026-12-02']]);
});

test('只查幾檔的快照：分給各自的市場；沒有要查的不送', async (t) => {
  const h = await startTwo(t, '2026-12-01T10:00:00');
  h.asked.snapshots.length = 0;
  const answer = (await h.core.snapshots.query([NIGHT, TW]))!;
  assert.deepEqual([[...answer.answered].sort(), [...answer.fresh.keys()].sort()], [[NIGHT, TW], [NIGHT, TW]]);
  assert.deepEqual(h.asked.snapshots.sort(), [`12-01T10:00 ${NIGHT}`, `12-01T10:00 ${TW}`]);
  assert.equal(await h.core.snapshots.query([]), undefined);
  h.source.snapshot = (id) => (id === TW ? {} : undefined);
  assert.deepEqual([...(await h.core.snapshots.query([NIGHT, TW]))!.answered], [TW]);
  h.source.snapshot = (id) => { if (id === NIGHT) throw new Error('test'); return {}; };
  assert.deepEqual([...(await h.core.snapshots.query([NIGHT, TW]))!.answered], [TW], '夜盤市場的查不到：台股的照樣算查到');
  await h.core.stop();
  assert.equal(await h.core.snapshots.query([NIGHT, TW]), undefined);
});

test('合起來的 K 棒與快照：每個市場的都在；版本每次刷新都往上', async (t) => {
  const h = await startTwo(t, '2026-12-01T10:00:00');
  h.send(trade(TW, '2026-12-01T10:00:00', 10_100), trade(NIGHT, '2026-12-01T10:00:00', 10_200));
  assert.deepEqual([h.core.bars.instruments(), h.core.snapshots.all().map((s) => s.instrument)], [[TW, NIGHT], [TW, NIGHT]]);
  assert.deepEqual([h.core.bars.liveBars(TW).length, h.core.bars.liveBars(NIGHT).length, h.core.bars.closed(TW)], [1, 1, false]);
  h.told.length = 0;
  const { version, refreshCount } = h.core.snapshots;
  await h.walk('2026-12-01T10:36:00');
  const told = h.told.filter(([key]) => key === 'snapshot.version').map(([, m]) => m as { version: number; refreshedAt: number });
  assert.deepEqual(told.map((m) => m.version), told.map((_, i) => version + 1 + i));
  assert.equal(h.core.snapshots.version, version + told.length);
  assert.equal(h.core.snapshots.refreshCount, refreshCount + told.length);
  assert.equal(hm(told.at(-1)!.refreshedAt), '12-01T10:35', '時間是台股那一份的');
  assert.equal(h.core.snapshots.refreshedAt, told.at(-1)!.refreshedAt);
});

test('夜盤市場開機時出錯：台股照樣開起來', async (t) => {
  const h = await startTwo(t, '2026-12-01T10:00:00', {
    wrapStorage: (storage) => Object.assign(Object.create(storage) as Storage, {
      loadInstruments(...args: Parameters<Storage['loadInstruments']>) { if (args[1] !== undefined) throw new Error('test'); return storage.loadInstruments(...args); },
    }),
  });
  assert.equal(h.logs.filter((l) => l.startsWith('core.market-start-failed')).length, 1);
  h.send(trade(TW, '2026-12-01T10:00:00', 10_100));
  assert.equal(h.core.snapshots.get(TW)!.last, 10_100);
});

test('同一份市場規則不能跑兩次', async (t) => {
  await assert.rejects(startTwo(t, '2026-12-01T10:00:00', { otherVenues: ['SIM'] }), /只能跑一次：sim/);
  await assert.rejects(startTwo(t, '2026-12-01T10:00:00', { otherVenues: ['NITE', 'NITE'] }), /只能跑一次：nite/);
});

test('清醒的時間：任何一個市場該醒著就醒著', () => {
  let now = time('2026-12-01T14:00:00');
  const calendar = createCalendar(holidayTables());
  const log: Logger = { info() {}, warn() {}, error() {}, flush: async () => {}, close: async () => {} };
  const keep = createKeepAwake({ venues: ['SIM', 'NITE'], calendar, now: () => now, hold: () => ({ release() {}, onExit() {} }), timers: { setTimeout: () => 1, clearTimeout() {} }, log });
  const held = (text: string) => { now = time(text); keep.check(); return keep.held; };
  assert.deepEqual(['2026-12-01T14:10:00', '2026-12-01T14:31:00', '2026-12-02T03:00:00', '2026-12-02T06:00:00', '2026-12-02T08:20:00', '2026-12-02T10:00:00'].map(held), [false, true, true, false, true, true]);
  keep.stop();
});

test('伺服器：狀態、體檢與臨時休市的標記認得另外那個市場', async (t) => {
  const s = await startServer(t, { start: time('2026-12-01T10:00:00'), server: { otherVenues: ['NITE'] } });
  const admin = await connectTestAdmin(s);
  t.after(() => admin.close());
  const status = await admin.call('status') as { tradingDay: string; otherMarkets: Record<string, { tradingDay: string; instruments: string }> };
  assert.deepEqual([status.tradingDay, status.otherMarkets.nite!.tradingDay, status.otherMarkets.nite!.instruments], ['2026-12-01', '2026-12-01', '還沒有']);
  const checks = await admin.call('doctor') as { name: string }[];
  assert.equal(checks.filter((c) => c.name.includes('休市日的表')).length, 2);
  await admin.call('mark-closed', { day: '2026-12-02', venue: 'NITE' });
  assert.deepEqual((await s.storage.closedDays()).map((d) => [d.venue, d.tradingDay]), [['NITE', '2026-12-02']]);
  await assert.rejects(admin.call('mark-closed', { day: '2026-12-02', venue: 'LATE' }), /市場只能是/);
});

// ---- 以下是獨立審查第 1 輪找到的（docs/tasks/results/taifex-futures.md 第 1 段 1b） ----

/** 包一層儲存：某一種讀寫可以先卡住。hold(true) 之後的都等 release()。 */
function gated<K extends 'loadSnapshots' | 'saveSnapshots' | 'loadInstruments'>(storage: Storage, method: K, only: (args: Parameters<Storage[K]>) => boolean) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const state = { held: 0, release };
  const wrapped = Object.assign(Object.create(storage) as Storage, {
    async [method](...args: Parameters<Storage[K]>) {
      if (only(args)) { state.held++; await gate; }
      return (storage[method] as (...a: Parameters<Storage[K]>) => unknown).apply(storage, args);
    },
  });
  return { wrapped, state };
}

test('夜盤市場開機時卡住（讀快取一直沒回）：台股照樣開機、收行情；好了之後夜盤市場補上，告訴連著的裝置', async (t) => {
  let gate!: { held: number; release: () => void };
  const h = await startTwo(t, '2026-12-01T14:50:00', { stuck: true, wrapStorage(storage) {
    const { wrapped, state } = gated(storage, 'loadSnapshots', (args) => args[1] !== undefined);
    gate = state;
    return wrapped;
  } });
  assert.equal(gate.held, 1);
  assert.equal(h.core.status().source, 'connected', '轉接器啟動了');
  h.send(trade(TW, '2026-12-01T14:50:00', 10_100), trade(NIGHT, '2026-12-01T14:50:00', 10_200));
  assert.equal(h.core.snapshots.get(TW)!.last, 10_100);
  assert.deepEqual(h.asked.snapshots, [`12-01T14:50 ${TW}`]);
  h.told.length = 0;
  gate.release();
  await h.core.rolled();
  await h.settle();
  assert.deepEqual(h.told.find(([key]) => key === 'tradingDay'), ['tradingDay', { tradingDay: '2026-12-01' }], '裝置重新拿清單');
  assert.deepEqual(h.asked.snapshots, [`12-01T14:50 ${TW}`, `12-01T14:50 ${NIGHT}`]);
  assert.equal(h.core.instrument(NIGHT)?.instrument, NIGHT);
});

test('夜盤市場換日時整份清單回空：來源不停，台股的快照照查；台股自己換日回空照舊停掉', async (t) => {
  const h = await startTwo(t, '2026-12-01T14:50:00');
  h.source.listed = [];
  await h.walk('2026-12-01T15:00:10');
  await h.until(() => h.logs.some((l) => l.startsWith('core.instruments-none-listed')));
  assert.equal(h.core.scheduler.halted, false);
  assert.ok(await h.core.snapshots.query([TW]));
  await h.walk('2026-12-02T08:00:10');
  await h.until(() => h.core.scheduler.halted);
  assert.equal(h.core.scheduler.status().halted!.reason, 'empty');
});

test('清單裡昨天有夜盤市場的商品、今天沒有：半小時才再查一次，也不叫重新登入', async (t) => {
  let relogins = 0;
  const h = await startTwo(t, '2026-12-01T14:50:00', { setup(s) { s.relogin = () => { relogins++; return true; }; } });
  h.asked.lists.length = 0;
  h.source.listed = [TW];
  await h.tick('2026-12-01T15:00:00');
  for (const [early, due, count] of [['15:29:00', '15:31:00', 2], ['16:00:00', '16:02:00', 3]] as const) {
    await h.tick(`2026-12-01T${early}`);
    await new Promise((resolve) => setTimeout(resolve, 100)); // 真的提早查的話，這時已經問出去了
    assert.equal(h.asked.lists.length, count - 1);
    await h.tick(`2026-12-01T${due}`);
    await h.until(() => h.logs.filter((l) => l.startsWith('core.references-missing')).length === count);
    assert.equal(h.asked.lists.length, count);
  }
  assert.equal(relogins, 0);
  h.source.listed = [TW, NIGHT];
  await h.tick('2026-12-01T16:33:00');
  await h.until(() => h.core.snapshots.get(NIGHT)?.referencePrice === 10_000);
});

test('到價提醒補查：夜盤市場的一直不回，台股查到的照樣響', async (t) => {
  const h = await startTwo(t, '2026-12-01T10:00:00', { core: { alertBackfillTimeoutMs: 10_000 } });
  await h.alert({ op: 'create', alertId: 'tw', instrument: TW, condition: 'price.gte', value: 10_200, daily: false });
  await h.alert({ op: 'create', alertId: 'night', instrument: NIGHT, condition: 'price.gte', value: 10_200, daily: false });
  h.source.snapshot = () => ({ volume: 9, open: 10_000, high: 10_250, low: 10_000, last: 10_100 });
  h.source.stuck = [NIGHT];
  h.state('reconnecting');
  await h.beat('2026-12-01T10:01:00');
  h.state('connected');
  // 台股查到之前時間不往前走：這裡 5 秒只等 10 毫秒，電腦忙的時候台股還沒回，10 秒的逾時就先到了。
  await h.beat('2026-12-01T10:01:05');
  await h.until(() => h.core.snapshots.get(TW)?.volume === 9);
  await h.beat('2026-12-01T10:01:30');
  const side = (id: string) => h.core.alerts.list().find((a) => a.id === id)!.side;
  await h.until(() => side('tw') === 'met');
  assert.equal(side('night'), 'pending');
  assert.ok(h.logs.some((l) => l.startsWith('alert.backfill ') && l.includes('"missed":true')), '夜盤那一檔照樣說沒補查到');
});

test('收盤那一份的快取寫到一半，夜盤市場換日了：不算新的一天拿到過', async (t) => {
  let gate!: { held: number; release: () => void };
  const h = await startTwo(t, '2026-12-01T13:59:00', { viewing: [], wrapStorage(storage) {
    const { wrapped, state } = gated(storage, 'saveSnapshots', (args) => args[2] !== undefined && args[1].some((s) => s.volume === 9));
    gate = state;
    return wrapped;
  } });
  h.source.snapshot = (id) => (id === NIGHT ? { volume: 9, open: 10_000, high: 10_250, low: 10_000, last: 10_100 } : {});
  for (const at of ['13:59:30', '14:00:00', '14:00:30']) { h.set(`2026-12-01T${at}`); void h.core.tick(); await turn(); }
  await h.until(() => gate.held === 1);
  h.set('2026-12-01T15:00:00');
  void h.core.tick();
  await h.core.rolled();
  gate.release();
  await h.settle();
  await h.storage.flush();
  assert.equal(h.core.scheduler.market('nite').closingFetched, false);
});

test('盤中回補排隊排到換日：不送、不算進新的一天的次數', async (t) => {
  const h = await startTwo(t, '2026-12-01T13:43:00');
  const night = () => h.asked.history.filter((r) => r.instrument === NIGHT).map((r) => r.start);
  h.send(trade(NIGHT, '2026-12-01T13:43:10', 10_200));
  await h.tick('2026-12-01T13:43:30');
  // 短時間窗被別的查詢用滿：13:44 要補的那一檔排著，還沒送電腦就睡了。
  h.set('2026-12-01T13:44:00');
  await Promise.all(Array.from({ length: 10 }, (_, i) => h.core.scheduler.request({ kind: 'snapshot', key: `fill${i}`, estimateBytes: 1, expectData: false, isEmpty: () => false, run: async () => ({ ok: true, value: [] }) })));
  h.set('2026-12-01T13:44:05');
  await h.core.tick();
  await h.until(() => h.core.scheduler.status().queued > 0);
  assert.deepEqual(night(), []);
  // 醒來時第一筆夜盤成交先到，換了日才輪到排著的。
  h.set('2026-12-01T15:00:05');
  h.send(trade(NIGHT, '2026-12-01T15:00:05', 10_300));
  await h.core.rolled();
  await h.tick('2026-12-01T15:00:30');
  assert.equal(h.core.scheduler.status().queued, 0);
  // 新的一天要補的照樣補得到。
  h.state('reconnecting');
  await h.walk('2026-12-01T15:02:00');
  h.state('connected');
  h.send(trade(NIGHT, '2026-12-01T15:02:10', 10_200));
  // 先補的那一次等它回來再往下走：機器忙的時候，手動時鐘走完了它還沒回來，補完的那一次就來不及送。
  await h.walk('2026-12-01T15:02:30');
  await h.until(() => night().length === 1);
  await h.settle();
  await h.walk('2026-12-01T15:04:00');
  await h.until(() => night().length > 1);
  assert.deepEqual(night(), ['2026-12-01', '2026-12-01'], '接回先補一次、那一分鐘結束再補完');
});

test('舊版存的清單和快照不分市場：台股只拿自己的', async (t) => {
  const first = await startTwo(t, '2026-12-01T10:00:00');
  const mixed = { instruments: [TW, NIGHT].map((id) => first.core.instrument(id)!), days: [TW, NIGHT].map((instrument): InstrumentDay => ({ type: 'instrumentDay', v: 0, source: 'fake', ts: time('2026-12-01T09:00:00'), instrument, tradingDay: '2026-12-01', referencePrice: 10_000 })) };
  await first.storage.saveInstruments('2026-12-01', mixed);
  await first.storage.saveSnapshots('2026-12-01', first.core.snapshots.all());
  await first.core.stop();
  const h = await startTwo(t, '2026-12-01T10:10:00', { dir: first.dir });
  assert.deepEqual(h.core.instrumentList().map((i) => i.instrument), [TW, NIGHT]);
  assert.deepEqual(h.core.snapshots.all().map((s) => s.instrument), [TW, NIGHT]);
  h.asked.snapshots.length = 0;
  await h.walk('2026-12-01T10:36:00');
  assert.ok(h.asked.snapshots.includes(`12-01T10:35 ${TW}`), '台股的快照只問台股的');
});

test('睡過頭醒來兩個市場一起換日：清單只查一次', async (t) => {
  const h = await startTwo(t, '2026-12-01T14:50:00');
  h.asked.lists.length = 0;
  await h.tick('2026-12-02T15:00:00');
  await h.core.rolled();
  assert.deepEqual(h.days(), ['2026-12-02', '2026-12-03']);
  assert.deepEqual(h.asked.lists, ['12-02T15:00']);
});

test('改用快照的標記與次數照那一檔的市場換日：台股換日不重來，夜盤市場換日才清', async (t) => {
  const h = await startTwo(t, '2026-12-02T04:50:00', { viewing: [], setup(s) { s.refused = [NIGHT]; } });
  await h.alert({ op: 'create', alertId: 'n', instrument: NIGHT, condition: 'price.gte', value: 10_900, daily: false });
  const told: string[][] = [];
  h.core.alerts.onMode((list) => told.push(list));
  const marked = () => h.logs.filter((l) => l.startsWith('alert.snapshot-mode')).length;
  await h.walk('2026-12-02T04:53:00');
  assert.deepEqual([h.core.alerts.snapshotMode(), marked()], [[NIGHT], 1]);
  await h.walk('2026-12-02T08:50:00');
  assert.deepEqual([h.core.alerts.snapshotMode(), marked()], [[NIGHT], 1], '同一個夜盤交易日，只說一次');
  await h.walk('2026-12-02T14:59:30');
  await h.tick('2026-12-02T15:00:01');
  await h.tick('2026-12-02T15:00:03');
  assert.deepEqual(h.core.alerts.snapshotMode(), [], '夜盤市場換日：前一天的標記拿掉');
  assert.deepEqual(told, [[NIGHT], []], '裝置也知道');
  await h.walk('2026-12-02T15:03:00');
  assert.deepEqual([h.core.alerts.snapshotMode(), marked()], [[NIGHT], 2]);
});

test('重查清單的那一次還沒回來就換日：換日自己再查一次（那一份是前一天的）', async (t) => {
  const h = await startTwo(t, '2026-12-01T14:58:00', { setup(s) { s.listFails = true; } });
  const release = h.holdList();
  h.asked.lists.length = 0;
  h.set('2026-12-01T14:59:30');
  void h.core.tick();
  await h.until(() => h.asked.lists.length === 1);
  h.set('2026-12-01T15:00:00');
  void h.core.tick();
  await h.until(() => h.asked.lists.length === 2);
  h.source.listFails = false;
  release();
  await h.core.rolled();
  assert.equal(h.core.snapshots.get(NIGHT)?.tradingDay, '2026-12-02');
});

test('夜盤市場的開機還卡著：台股重查清單、換日都真的再查，不拿開機的那一份', async (t) => {
  let gate!: { held: number; release: () => void };
  const h = await startTwo(t, '2026-12-02T07:50:00', { stuck: true, setup(s) { s.listFails = true; }, wrapStorage(storage) {
    const { wrapped, state } = gated(storage, 'loadSnapshots', (args) => args[1] !== undefined);
    gate = state;
    return wrapped;
  } });
  const fire = (text: string) => { h.set(text); void h.core.tick(); };
  h.source.listFails = false;
  fire('2026-12-02T07:51:00');
  await h.until(() => h.core.instrument(TW) !== undefined);
  fire('2026-12-02T08:00:00');
  await h.until(() => h.core.snapshots.get(TW)?.tradingDay === '2026-12-02');
  assert.deepEqual(h.asked.lists, ['12-02T07:50', '12-02T07:51', '12-02T08:00']);
  gate.release();
});

test('關機等清單的重查做完：關了儲存之後不再往下做', async (t) => {
  const h = await startTwo(t, '2026-12-01T10:00:00', { setup(s) { s.listFails = true; } });
  const release = h.holdList();
  const lists = h.asked.lists.length;
  await h.walk('2026-12-01T10:02:00');
  await h.until(() => h.asked.lists.length > lists);
  let done = false;
  const stopping = h.core.stop().then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(done, false);
  release();
  await stopping;
  assert.ok(h.logs.at(-1)!.startsWith('core.stopped'));
});

// ---- 以下是獨立審查第 2 輪找到的 ----

test('醒來兩個市場一起換日、清單回空：台股也在等的那一次，回空就停掉來源（夜盤市場先送的也算）', async (t) => {
  let gate!: { held: number; release: () => void };
  const h = await startTwo(t, '2026-12-01T14:50:00', { wrapStorage(storage) {
    // 台股讀快取慢一點：夜盤市場的那一次先送出去。
    const { wrapped, state } = gated(storage, 'loadInstruments', (args) => args[0] === '2026-12-02' && args[1] === undefined);
    gate = state;
    return wrapped;
  } });
  h.asked.lists.length = 0;
  h.source.listed = [];
  const release = h.holdList();
  h.set('2026-12-02T15:00:00');
  const ticking = h.core.tick();
  await h.until(() => h.asked.lists.length === 1);
  gate.release();
  await new Promise((r) => setTimeout(r, 50));
  release();
  await ticking;
  assert.deepEqual([h.asked.lists.length, h.core.scheduler.status().halted?.reason], [1, 'empty']);
});

test('醒來兩個市場一起換日：夜盤市場先查完了，台股用同一份；那一份是空的，台股自己再查一次', async (t) => {
  for (const empty of [false, true]) {
    let gate!: { held: number; release: () => void };
    const h = await startTwo(t, '2026-12-01T14:50:00', { wrapStorage(storage) {
      const { wrapped, state } = gated(storage, 'loadInstruments', (args) => args[0] === '2026-12-02' && args[1] === undefined);
      gate = state;
      return wrapped;
    } });
    h.asked.lists.length = 0;
    if (empty) h.source.listed = [];
    h.set('2026-12-02T15:00:00');
    const ticking = h.core.tick();
    await h.until(() => (empty ? h.logs.some((l) => l.startsWith('core.instruments-none-listed')) : h.core.snapshots.get(NIGHT)?.tradingDay === '2026-12-03'));
    gate.release();
    await ticking;
    assert.deepEqual([h.asked.lists.length, h.core.scheduler.halted], empty ? [2, true] : [1, false]);
  }
});

test('夜盤市場的開機還卡著：台股重查參考價真的再問來源', async (t) => {
  let gate!: { held: number; release: () => void };
  const h = await startTwo(t, '2026-12-02T08:01:00', { stuck: true, setup(s) { s.dated = () => '2026-12-01'; }, wrapStorage(storage) {
    const { wrapped, state } = gated(storage, 'loadSnapshots', (args) => args[1] !== undefined);
    gate = state;
    return wrapped;
  } });
  h.source.dated = (id) => h.calendar.tradingDayAt(parseInstrumentId(id).venue, time('2026-12-02T08:11:30'));
  h.set('2026-12-02T08:11:30');
  void h.core.tick();
  await h.until(() => h.logs.some((l) => l.startsWith('core.references-loaded')));
  assert.equal(h.asked.lists.length, 2);
  gate.release();
});

test('補 K 存帳存到一半換日：不送；送出去之後才換日、回空：不停掉新的一天', async (t) => {
  for (const when of ['saving', 'sent'] as const) {
    let hold: Promise<void> | undefined;
    let held = 0;
    let release!: () => void;
    const block = () => { hold = new Promise((r) => { release = r; }); };
    const h = await startTwo(t, '2026-12-01T10:00:00', { viewing: [TW],
      setup(s) { s.snapshot = () => ({ volume: 3, last: 10_000, open: 10_000, high: 10_000, low: 10_000 }); s.history = () => []; },
      wrapStorage: (storage) => Object.assign(Object.create(storage) as Storage, {
        async saveLedger(...args: Parameters<Storage['saveLedger']>) { if (hold && when === 'saving') { held++; await hold; } return storage.saveLedger(...args); },
      }) });
    h.source.historyGate = () => { if (when !== 'sent' || !hold) return undefined; held++; return hold; };
    h.send(trade(TW, '2026-12-01T10:00:10', 10_000));
    await h.tick('2026-12-01T10:00:30');
    block();
    h.set('2026-12-01T10:01:05');
    void h.core.tick();
    await h.until(() => held > 0);
    // 電腦睡到隔天：換日的時候那一筆還在路上。
    h.set('2026-12-02T08:00:05');
    void h.core.tick();
    await h.until(() => h.core.tradingDay === '2026-12-02');
    hold = undefined;
    release();
    await h.core.rolled();
    await h.settle();
    assert.deepEqual([h.asked.history.length, h.core.scheduler.halted], [when === 'saving' ? 0 : 1, false], when);
  }
});

test('醒來時排程的計時器比換日先跑：前一天排著的補 K 不送', async (t) => {
  const h = await startTwo(t, '2026-12-01T13:43:00', { viewing: [NIGHT] });
  h.send(trade(NIGHT, '2026-12-01T13:43:10', 10_200));
  await h.tick('2026-12-01T13:43:30');
  h.set('2026-12-01T13:44:00');
  await Promise.all(Array.from({ length: 10 }, (_, i) => h.core.scheduler.request({ kind: 'snapshot', key: `fill${i}`, estimateBytes: 1, expectData: false, isEmpty: () => false, run: async () => ({ ok: true, value: [] }) })));
  h.set('2026-12-01T13:44:05');
  await h.core.tick();
  await h.until(() => h.core.scheduler.status().queued > 0);
  h.set('2026-12-01T15:00:05');
  h.fire();
  assert.equal(h.core.scheduler.status().queued, 0);
  await h.settle();
  assert.deepEqual(h.asked.history, []);
  assert.ok(!h.logs.some((l) => l.startsWith('core.backfill-skipped')));
});

test('前一天的重查換日之後才失敗：不蓋掉新的一天查到的', async (t) => {
  const h = await startTwo(t, '2026-12-01T14:58:00', { setup(s) { s.listFails = true; } });
  const release = h.holdList(); // 這一次會失敗
  h.asked.lists.length = 0;
  h.set('2026-12-01T14:59:30');
  void h.core.tick();
  await h.until(() => h.asked.lists.length === 1);
  h.freeList(); // 之後的不擋
  h.source.listFails = false;
  h.set('2026-12-01T15:00:00');
  void h.core.tick();
  await h.until(() => h.core.snapshots.get(NIGHT)?.tradingDay === '2026-12-02');
  h.source.listFails = true;
  release();
  await h.settle();
  await h.core.rolled();
  assert.equal(h.core.status().markets!.nite!.instrumentsFailure, undefined);
});

test('夜盤市場的開機還卡著就換了日：舊的那一次回來不再刷新快照', async (t) => {
  let gate!: { held: number; release: () => void };
  const h = await startTwo(t, '2026-12-01T14:50:00', { stuck: true, wrapStorage(storage) {
    const { wrapped, state } = gated(storage, 'loadSnapshots', (args) => args[1] !== undefined && args[0] === '2026-12-01');
    gate = state;
    return wrapped;
  } });
  await h.until(() => gate.held === 1);
  const release = h.holdList();
  h.set('2026-12-01T15:00:01');
  h.send(trade(NIGHT, '2026-12-01T15:00:01', 10_300));
  await h.until(() => h.asked.lists.at(-1) === '12-01T15:00');
  h.asked.snapshots.length = 0;
  gate.release();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(h.asked.snapshots, []);
  release();
  await h.core.rolled();
  assert.equal(h.core.snapshots.get(NIGHT)!.last, 10_300);
});

test('夜盤市場的開機卡著：台股每一次的 tick 不等它；關機等不到它，之後回來的不碰儲存、不廣播', async (t) => {
  const after: string[] = [];
  let closed = false;
  const h = await startTwo(t, '2026-12-01T14:50:00', { stuck: true, setup(s) { s.listed = [TW, NIGHT]; }, wrapStorage(storage) {
    const watched = new Proxy(storage, { get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => { if (closed) after.push(String(key)); return (value as (...a: unknown[]) => unknown).apply(target, args); };
    } });
    // 台股用存好的清單開機，夜盤市場的要問來源、一直沒回。
    return Object.assign(Object.create(watched) as Storage, {
      loadInstruments: async (day: string, market?: string) => (market === undefined ? { instruments: [], days: [] } : await stuck.then(() => watched.loadInstruments(day, market))),
      async close() { await watched.close(); closed = true; },
    });
  } });
  const ticked = await Promise.race([h.core.tick().then(() => true), new Promise((r) => setTimeout(() => r(false), 1000))]);
  assert.equal(ticked, true);
  await h.core.stop();
  h.told.length = 0;
  after.length = 0;
  free();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual([h.told, after.filter((name) => name !== 'loadInstruments')], [[], []]);
});
let free!: () => void;
const stuck = new Promise<void>((r) => { free = r; });

test('改用快照、恢復即時的通知：同一個夜盤交易日同一個標籤，台股換日也不變', async (t) => {
  const h = await startTwo(t, '2026-12-02T04:50:00', { viewing: [], setup(s) { s.refused = [NIGHT]; } });
  const tags: string[] = [];
  await h.core.alerts.start(async (payload) => { if ('tag' in payload && payload.tag?.startsWith('alert-mode')) tags.push(payload.tag); return { sent: 1, failed: 0 } as never; });
  await h.alert({ op: 'create', alertId: 'n', instrument: NIGHT, condition: 'price.gte', value: 10_900, daily: false });
  await h.walk('2026-12-02T04:53:00');
  await h.walk('2026-12-02T09:00:00');
  h.source.refused = [];
  h.core.setDemand('d1', 'viewing', [NIGHT]);
  await h.walk('2026-12-02T09:20:00');
  assert.equal(h.core.mode(NIGHT), 'realtime');
  assert.deepEqual(tags, ['alert-mode:2026-12-02', 'alert-mode:2026-12-02']);
});

test('台股換日卡住：訂不到的重試、「改用快照」的計時照樣走，夜盤市場不受影響', async (t) => {
  const h = await startTwo(t, '2026-12-02T07:58:00', { viewing: [], setup(s) { s.refused = [NIGHT]; } });
  await h.alert({ op: 'create', alertId: 'n', instrument: NIGHT, condition: 'price.gte', value: 10_900, daily: false });
  await h.walk('2026-12-02T07:59:30');
  const release = h.holdList();
  const ticks: Promise<void>[] = [];
  const go = async (text: string) => { h.set(text); h.fire(); ticks.push(h.core.tick()); await new Promise((r) => setTimeout(r, 10)); };
  await go('2026-12-02T08:00:00');
  await h.until(() => h.asked.lists.at(-1) === '12-02T08:00');
  for (let m = 10; m < 45; m += 5) await go(`2026-12-02T08:${m}:00`);
  for (const at of ['45:05', '45:30', '46:00', '46:10', '46:30', '47:00']) await go(`2026-12-02T08:${at}`);
  assert.deepEqual(h.core.alerts.snapshotMode(), [NIGHT]);
  h.source.refused = [];
  for (let m = 48; m < 60; m++) await go(`2026-12-02T08:${m}:00`);
  assert.deepEqual([h.core.mode(NIGHT), h.core.alerts.snapshotMode()], ['realtime', []]);
  release();
  await Promise.all(ticks);
  assert.deepEqual(h.days(), ['2026-12-02', '2026-12-02']);
});
