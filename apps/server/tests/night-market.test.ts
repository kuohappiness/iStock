// 台指期第 1 段（1a）：核心照市場規則算，換成有夜盤的市場也對。市場是假的（packages/model/tests/fake-markets.ts 的 NITE）：
// 前一個交易日 15:00 開的夜盤到隔天 05:00，日盤 08:45～13:45，15:00 換日就開盤。資料由測試一筆一筆送。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { localTextToMicros, microsToLocalText } from '@istock/model';
import type { Bar, HistoryBarRequest, Instrument, InstrumentDay, MarketData, Micros, Snapshot, Trade } from '@istock/sdk';
import { createBarSynthesizer } from '../src/core/bars.ts';
import type { BarSynthesizer, GapRange } from '../src/core/bars.ts';
import { createCalendar, holidayTables, openedAt, stageOf } from '../src/core/calendar.ts';
import { createCore } from '../src/core/core.ts';
import { createKeepAwake } from '../src/core/keep-awake.ts';
import type { Logger } from '../src/core/log.ts';
import { backupSlots, refreshSlots } from '../src/core/snapshots.ts';
import { closeBeforeRemoving, manualTimers, openTestStorage, tempDir } from './harness.ts';
import '../../../packages/model/tests/fake-markets.ts';

const ID = 'NITE:X1';
const nite = (text: string): Micros => localTextToMicros(text, 'NITE');
const hm = (ts: Micros) => microsToLocalText(ts, 'NITE').slice(5, 16);
const trade = (text: string, price: number, size = 1): Trade => ({ type: 'trade', v: 0, instrument: ID, source: 'fake', ts: nite(text), price, size, side: 'unknown' });

interface NightOptions { reference?: (day: string) => number; noReferences?: boolean; dir?: string; venue?: string; connectLater?: boolean; unwatched?: boolean }

/** 接一個假的來源把核心跑起來：時鐘自己撥，成交自己送，商品清單可以卡住（看換日途中收到的成交）。 */
async function startNight(t: TestContext, start: string, options: NightOptions = {}) {
  const venue = options.venue ?? 'NITE';
  const id = `${venue}:X1`;
  const dir = options.dir ?? tempDir(t);
  let now = nite(start);
  let emit!: (data: MarketData) => void;
  let gate: Promise<void> | undefined;
  let subscribeGate: Promise<void> | undefined;
  const history: HistoryBarRequest[] = [];
  let historyBars: Bar[] = [];
  const logs: string[] = [];
  const asked: string[] = [];
  const note = (event: string, fields?: unknown) => { logs.push(`${event} ${(fields as { tradingDay?: string } | undefined)?.tradingDay ?? ''}`.trim()); };
  const log: Logger = { info: note, warn: note, error: note, flush: async () => {}, close: async () => {} };
  const clock = { kind: 'manual' as const, now: () => now };
  const calendar = createCalendar(holidayTables());
  const timers = manualTimers(() => now);
  const storage = await openTestStorage({ dir, flushEveryMs: 5, systemNow: () => now });
  const core = createCore({
    createAdapter(push) {
      emit = push;
      return {
        source: 'fake', simulated: true, start() { if (!options.connectLater) emit({ type: 'sourceStatus', v: 0, source: 'fake', ts: now, venue, state: 'connected' }); }, stop() {},
        subscribe: async () => { await subscribeGate; return { ok: true, value: undefined }; },
        unsubscribe: async () => {},
        async instruments() {
          await gate;
          const tradingDay = calendar.tradingDayAt(venue, now);
          const instrument: Instrument = { type: 'instrument', v: 0, source: 'fake', ts: now, instrument: id, symbol: 'X1', venue, name: '虛構期貨', kind: 'future', currency: 'TWD', priceDecimals: 0, lotSize: 1, tickRule: 'nite-point' };
          const day: InstrumentDay = { type: 'instrumentDay', v: 0, source: 'fake', ts: now, instrument: id, tradingDay, referencePrice: options.reference?.(tradingDay) ?? 100, limitUp: 110, limitDown: 90 };
          return { ok: true, value: { instruments: [instrument], days: options.noReferences ? [] : [day] } };
        },
        // 很舊的一份、還沒成交：不影響送進來的成交，也不會被當成「該有資料卻是空的」。
        snapshots: async () => { asked.push(hm(now)); return { ok: true, value: [{ type: 'snapshot', v: 0, instrument: id, source: 'fake', ts: 1, tradingDay: calendar.tradingDayAt(venue, now), referencePrice: 100, volume: 0 } satisfies Snapshot] }; },
        async historyBars(request) { history.push(request); return { ok: true, value: historyBars }; },
        usage: async () => ({ ok: true, value: { connections: 1, bytes: 0, limitBytes: 500_000_000, remainingBytes: 500_000_000 } }),
      };
    },
    clock, venue, calendar, storage, quota: 10, systemNow: () => now, timers, log,
    sleepGapMicros: 60_000_000, alertBackfillTimeoutMs: 24 * 3600_000, schedulerLimits: { queryTimeoutMs: 24 * 3600_000 },
  });
  closeBeforeRemoving(dir, () => core.stop());
  const days: string[] = []; // 告訴裝置換到哪一天了
  const { broadcast } = core.bus;
  core.bus.broadcast = (key, message) => { if (key === 'tradingDay') days.push((message as { tradingDay: string }).tradingDay); broadcast.call(core.bus, key, message); };
  await core.start();
  if (!options.unwatched) core.setDemand('d1', 'viewing', [id]);
  const settle = async () => {
    for (let i = 0; i < 5; i++) { await core.subscriptions.settled(); await core.snapshots.idle(); await new Promise((r) => setImmediate(r)); }
    await storage.flush();
  };
  await settle();
  return {
    core, storage, dir, history, logs, asked, days, settle,
    /** 只撥時鐘，不跑 tick。 */
    set(text: string) { now = nite(text); },
    async tick(text?: string) { if (text) now = nite(text); timers.fire(); await core.tick(); await settle(); },
    /** 一分鐘一分鐘走到（不當成睡著）。 */
    async walk(text: string) { const to = nite(text); while (now < to) { now = Math.min(to, now + 30_000_000); timers.fire(); await core.tick(); await core.snapshots.idle(); await new Promise((r) => setImmediate(r)); } await settle(); },
    send(...list: MarketData[]) { for (const data of list) emit(data); },
    source(state: 'connected' | 'reconnecting') { emit({ type: 'sourceStatus', v: 0, source: 'fake', ts: now, venue, state }); },
    holdInstruments() { let open!: () => void; gate = new Promise((r) => { open = r; }); return () => { gate = undefined; open(); }; },
    holdSubscribe() { let open!: () => void; subscribeGate = new Promise((r) => { open = r; }); return () => { subscribeGate = undefined; open(); }; },
    answerHistory(bars: Bar[]) { historyBars = bars; },
    bars: () => core.bars.bars(id).map((b) => [hm(b.start), b.close, b.volume, b.tradingDay, b.incomplete === true]),
  };
}

test('台股與夜盤市場：全市場快照的時段從開盤、收盤推算；台股和以前寫死的一樣', () => {
  const list = (slots: Micros[]) => slots.map((s) => hm(s));
  for (const venue of ['TWSE', 'SIM']) {
    assert.deepEqual(list(refreshSlots(venue, '2026-12-01')), ['08:45', '09:05', '09:35', '10:05', '10:35', '11:05', '11:35', '12:05', '12:35', '13:05', '13:45'].map((h) => `12-01T${h}`));
    assert.deepEqual(list(backupSlots(venue, '2026-12-01')), ['14:15', '14:45', '15:45', '16:45', '17:45', '18:45', '19:45', '20:45', '21:45', '22:45', '23:45'].map((h) => `12-01T${h}`));
  }
  const night = list(refreshSlots('NITE', '2026-12-02'));
  assert.deepEqual(night.slice(0, 2), ['12-01T15:05', '12-01T15:35'], '15:00 才換日：開盤前沒有');
  assert.ok(night.includes('12-02T00:05'));
  assert.deepEqual(night.filter((s) => s > '12-02T04:20').slice(0, 5), ['12-02T04:35', '12-02T08:30', '12-02T08:50', '12-02T09:20', '12-02T09:50']);
  assert.deepEqual(night.slice(-2), ['12-02T13:20', '12-02T14:00']);
  assert.deepEqual(list(backupSlots('NITE', '2026-12-02')), ['12-02T14:30'], '15:00 換日之後不查前一天的');
});

test('15:00 換日就開盤：第一筆一到就換日，換日途中收到的照順序處理；第一根 K 棒是完整的，成交金額乘上契約乘數', async (t) => {
  const h = await startNight(t, '2026-12-01T14:58:00');
  assert.equal(h.core.tradingDay, '2026-12-01');
  await h.walk('2026-12-01T14:59:59');
  const open = h.holdInstruments();
  h.set('2026-12-01T15:00:00.050');
  h.source('connected'); // 本來就連著、又說一次：不算剛連上
  h.send(trade('2026-12-01T15:00:00.010', 100, 2)); // 還沒跑 tick
  assert.equal(h.core.tradingDay, '2026-12-02', '第一筆一到就換日');
  assert.deepEqual(h.bars(), [['12-01T15:00', 100, 2, '2026-12-02', false]]);
  const ticking = h.core.tick();
  await new Promise((r) => setImmediate(r));
  h.send(trade('2026-12-01T15:00:00.040', 103, 3));
  assert.notEqual(h.core.snapshots.get(ID)?.last, 103, '換日換到一半（在等商品清單）：快照還是前一天的，不能算進去');
  open();
  await ticking;
  h.send(trade('2026-12-01T15:00:20', 102, 1));
  assert.deepEqual(h.bars(), [['12-01T15:00', 102, 6, '2026-12-02', false]]);
  const [bar] = h.core.bars.bars(ID);
  assert.deepEqual([bar!.open, bar!.high, bar!.turnover], [100, 103, (100 * 2 + 103 * 3 + 102) * 200]);
  const snapshot = h.core.snapshots.get(ID)!;
  assert.deepEqual([snapshot.tradingDay, snapshot.open, snapshot.high, snapshot.last], ['2026-12-02', 100, 103, 102]);
  assert.equal(h.core.bars.pending(ID), undefined, '沒有要補的');
});

test('換日之後才到的前一天的成交丟掉，不會變成今天的第一筆', async (t) => {
  const h = await startNight(t, '2026-12-01T14:58:00');
  await h.walk('2026-12-01T15:00:01');
  h.send(trade('2026-12-01T13:59:00', 50, 9));
  assert.equal(h.core.snapshots.get(ID)!.last, undefined);
  assert.deepEqual(h.bars(), []);
});

test('換日那一刻來源斷著、或電腦睡過頭：第一根照樣標成不完整，等歷史 K', async (t) => {
  for (const how of ['down', 'slept'] as const) {
    const h = await startNight(t, '2026-12-01T14:58:00');
    await h.walk('2026-12-01T14:59:59');
    if (how === 'down') {
      h.source('reconnecting');
      await h.tick('2026-12-01T15:00:00.050');
      h.set('2026-12-01T15:02:10');
      h.source('connected');
    } else await h.tick('2026-12-01T15:02:10');
    h.send(trade('2026-12-01T15:02:20', 100));
    assert.deepEqual(h.bars(), [['12-01T15:02', 100, 1, '2026-12-02', true]], how);
    assert.deepEqual([hm(h.core.bars.pending(ID)!.from), hm(h.core.bars.pending(ID)!.to)], ['12-01T15:00', '12-01T15:02'], how);
    await h.core.stop();
  }
});

test('換日途中收到成交、接著斷線：斷線前的成交照樣進 K 棒，斷掉的那段等歷史 K', async (t) => {
  const h = await startNight(t, '2026-12-01T14:58:00');
  await h.walk('2026-12-01T14:59:59');
  const open = h.holdInstruments();
  h.set('2026-12-01T15:00:00.050');
  const ticking = h.core.tick();
  await new Promise((r) => setImmediate(r));
  h.send(trade('2026-12-01T15:00:00.010', 100, 2), trade('2026-12-01T15:00:00.040', 103, 3));
  h.source('reconnecting');
  open();
  await ticking;
  assert.equal(h.core.status().source, 'reconnecting', '換好之後狀態也處理了');
  assert.deepEqual(h.bars(), [['12-01T15:00', 103, 5, '2026-12-02', true]]);
  h.set('2026-12-01T15:02:10');
  h.source('connected');
  h.send(trade('2026-12-01T15:02:20', 104));
  assert.deepEqual([hm(h.core.bars.pending(ID)!.from), hm(h.core.bars.pending(ID)!.to)], ['12-01T15:00', '12-01T15:02']);
});

test('開盤那一刻沒在收（斷線剛接回、剛訂到），換日檢查時已經在收了：第一根照樣標成不完整', async (t) => {
  for (const how of ['source', 'subscribe'] as const) {
    const h = await startNight(t, '2026-12-01T14:50:00');
    if (how === 'subscribe') h.core.setDemand('d1', 'viewing', []);
    await h.walk('2026-12-01T14:59:59');
    if (how === 'source') h.source('reconnecting');
    h.set('2026-12-01T15:00:00.015');
    if (how === 'source') h.source('connected');
    else { h.core.setDemand('d1', 'viewing', [ID]); await h.core.subscriptions.settled(); }
    await h.tick('2026-12-01T15:00:00.050');
    h.send(trade('2026-12-01T15:00:20', 100));
    assert.deepEqual(h.bars(), [['12-01T15:00', 100, 1, '2026-12-02', true]], how);
    assert.equal(hm(h.core.bars.pending(ID)!.from), '12-01T15:00', how);
    await h.core.stop();
  }
});

test('換日途中退訂、訂閱：退訂前收到的照樣進 K 棒；訂到之前推來的不進', async (t) => {
  const left = await startNight(t, '2026-12-01T14:58:00');
  await left.walk('2026-12-01T14:59:59');
  const open = left.holdInstruments();
  left.set('2026-12-01T15:00:00.050');
  left.send(trade('2026-12-01T15:00:00.010', 100, 2));
  (left.core.bars as BarSynthesizer).liveStopped(ID, nite('2026-12-01T15:00:00.060')); // 名額讓給別檔、退訂的那一刻核心做的事
  open();
  await left.tick('2026-12-01T15:00:01');
  assert.deepEqual(left.bars(), [['12-01T15:00', 100, 2, '2026-12-02', true]]);
  assert.equal(left.core.snapshots.get(ID)!.last, 100, '快照換好之後補上');
  await left.core.stop();

  const late = await startNight(t, '2026-12-01T14:50:00', { unwatched: true });
  await late.walk('2026-12-01T14:59:59');
  const loaded = late.holdInstruments();
  const answered = late.holdSubscribe();
  late.set('2026-12-01T15:00:10');
  const ticking = late.core.tick();
  late.core.setDemand('d1', 'viewing', [ID]);
  await new Promise((r) => setImmediate(r));
  late.send(trade('2026-12-01T15:00:20', 90, 7)); // 「訂到了」還沒回來
  late.set('2026-12-01T15:01:05');
  answered();
  await late.core.subscriptions.settled();
  loaded();
  await ticking;
  late.send(trade('2026-12-01T15:01:10', 101));
  assert.deepEqual(late.bars(), [['12-01T15:01', 101, 1, '2026-12-02', true]]);
  assert.deepEqual([hm(late.core.bars.pending(ID)!.from), hm(late.core.bars.pending(ID)!.to)], ['12-01T15:00', '12-01T15:01']);
});

test('開盤之後來源才第一次連上：第一根標成不完整；剛好在開盤那一刻換日也一樣', async (t) => {
  for (const at of ['2026-12-01T15:00:00', '2026-12-01T15:00:00.050']) {
    const h = await startNight(t, '2026-12-01T14:58:00', { connectLater: true });
    await h.walk('2026-12-01T14:59:59');
    await h.tick(at);
    h.set('2026-12-01T15:00:30');
    h.source('connected');
    h.send(trade('2026-12-01T15:00:40', 100));
    assert.deepEqual(h.bars(), [['12-01T15:00', 100, 1, '2026-12-02', true]], at);
    await h.core.stop();
  }
  // 來源在開盤之後、第一次檢查之前才連上，換日是第一筆帶起來的。
  const h = await startNight(t, '2026-12-01T14:58:00', { connectLater: true });
  await h.walk('2026-12-01T14:59:59');
  h.set('2026-12-01T15:00:00.020');
  h.source('connected');
  h.send(trade('2026-12-01T15:00:00.030', 100));
  assert.deepEqual(h.bars(), [['12-01T15:00', 100, 1, '2026-12-02', true]]);
});

test('換日前後電腦睡著：睡著那段記成缺口，不管醒來先到的是檢查還是成交、成交跨幾分鐘、清單查到了沒', async (t) => {
  for (const first of ['tick', 'trade'] as const) {
    for (const loading of [false, true]) {
      const what = `${first} ${loading}`;
      const h = await startNight(t, '2026-12-01T14:58:00');
      await h.walk('2026-12-01T14:59:59');
      const open = loading ? h.holdInstruments() : () => {};
      h.set('2026-12-01T15:00:00.020');
      h.send(trade('2026-12-01T15:00:00.010', 100, 2));
      h.set('2026-12-01T15:30:00');
      const ticking = first === 'tick' ? h.core.tick() : undefined;
      h.send(trade('2026-12-01T15:30:20', 105), trade('2026-12-01T15:31:10', 106));
      open();
      await ticking;
      await h.tick('2026-12-01T15:30:50');
      assert.deepEqual(h.bars(), [['12-01T15:00', 100, 2, '2026-12-02', true], ['12-01T15:30', 105, 1, '2026-12-02', true], ['12-01T15:31', 106, 1, '2026-12-02', false]], what);
      assert.deepEqual([hm(h.core.bars.pending(ID)!.from), hm(h.core.bars.pending(ID)!.to)], ['12-01T15:00', '12-01T15:30'], what);
      assert.equal(h.core.snapshots.get(ID)!.last, 106, what);
      assert.equal(h.logs.filter((l) => l.startsWith('core.clock-gap')).length, 1, `${what}：同一次睡著只記一次`);
      await h.core.stop();
    }
  }
});

test('清單還沒查到就睡過下一次換日：新的一天的第一筆不會丟，前一天的不算進來', async (t) => {
  for (const first of ['tick', 'trade'] as const) {
    const h = await startNight(t, '2026-12-01T14:58:00', { reference: (day) => (day === '2026-12-03' ? 97 : 100) });
    await h.walk('2026-12-01T14:59:59');
    const open = h.holdInstruments();
    h.set('2026-12-01T15:00:00.020');
    h.send(trade('2026-12-01T15:00:00.010', 100, 2));
    h.set('2026-12-02T15:00:10');
    const ticking = first === 'tick' ? h.core.tick() : undefined;
    h.send(trade('2026-12-02T15:00:10', 98, 4));
    assert.equal(h.core.tradingDay, '2026-12-03', first);
    open();
    await ticking;
    await h.tick('2026-12-02T15:00:20');
    assert.deepEqual(h.bars(), [['12-02T15:00', 98, 4, '2026-12-03', true]], first);
    const snapshot = h.core.snapshots.get(ID)!;
    assert.deepEqual([snapshot.tradingDay, snapshot.referencePrice, snapshot.last, snapshot.volume], ['2026-12-03', 97, 98, 4], first);
    assert.deepEqual(h.days, ['2026-12-03'], `${first}：不先告訴裝置換到已經過去的那一天`);
    await h.core.stop();
  }
});

test('換日快做完時睡過下一次換日：後一次不等前一次，前一次查完就停下來', async (t) => {
  const h = await startNight(t, '2026-12-01T14:58:00');
  await h.walk('2026-12-01T14:59:59');
  const { loadSnapshots } = h.storage;
  let open!: () => void;
  const held = new Promise<void>((r) => { open = r; });
  let waiting = false;
  let old: Promise<Snapshot[]> | undefined;
  h.storage.loadSnapshots = (day) => {
    if (day !== '2026-12-02') return loadSnapshots.call(h.storage, day);
    waiting = true;
    return (old = held.then(() => loadSnapshots.call(h.storage, day)));
  };
  h.set('2026-12-01T15:00:00.020');
  h.send(trade('2026-12-01T15:00:00.010', 100, 2));
  for (let i = 0; i < 1000 && !waiting; i++) await new Promise((r) => setTimeout(r, 5));
  h.set('2026-12-02T15:00:10');
  h.send(trade('2026-12-02T15:00:10', 98, 4));
  await h.tick('2026-12-02T15:00:20');
  assert.deepEqual(h.days, ['2026-12-03'], '前一次還卡著');
  open();
  await old;
  await h.settle();
  assert.deepEqual(h.days, ['2026-12-03'], '不再告訴裝置換到已經過去的那一天');
  const snapshot = h.core.snapshots.get(ID)!;
  assert.deepEqual([snapshot.tradingDay, snapshot.last, snapshot.volume], ['2026-12-03', 98, 4]);
});

test('休市日來源照樣推來的五檔與成交：不換日，也不算進前一個交易日', async (t) => {
  const h = await startNight(t, '2026-12-23T14:00:00');
  assert.equal(h.core.tradingDay, '2026-12-23');
  await h.tick('2026-12-24T09:00:05');
  h.send({ type: 'book', v: 0, instrument: ID, source: 'fake', ts: nite('2026-12-24T09:00:05'), bids: [{ price: 99, size: 1 }], asks: [{ price: 101, size: 1 }] }, trade('2026-12-24T09:00:06', 100));
  await h.tick('2026-12-24T09:00:10');
  assert.equal(h.core.tradingDay, '2026-12-23');
  assert.deepEqual([h.bars(), h.core.snapshots.get(ID)!.last], [[], undefined]);
});

test('清單查了好幾分鐘：一直在收，不會被當成睡著過', async (t) => {
  const h = await startNight(t, '2026-12-01T14:58:00');
  await h.walk('2026-12-01T14:59:59');
  const open = h.holdInstruments();
  const ticks: Promise<void>[] = [];
  for (const at of ['15:00:00.050', '15:00:40', '15:01:20', '15:02:00']) {
    h.set(`2026-12-01T${at}`);
    ticks.push(h.core.tick());
    h.send(trade(`2026-12-01T${at}`, 100));
  }
  open();
  await Promise.all(ticks);
  assert.deepEqual(h.bars().map((b) => [b[0], b[2], b[4]]), [['12-01T15:00', 2, false], ['12-01T15:01', 1, false], ['12-01T15:02', 1, false]]);
  assert.equal(h.core.bars.pending(ID), undefined);
});

test('時間比現在晚很多的成交（來源的時間壞了）不用、不會提早換日，那一檔的第一根等歷史 K；電腦的時鐘慢一點點的照用', async (t) => {
  const h = await startNight(t, '2026-12-01T14:58:00');
  await h.walk('2026-12-01T14:59:00');
  h.send(trade('2026-12-01T23:00:00', 999), trade('2026-12-01T23:00:01', 999));
  assert.equal(h.core.tradingDay, '2026-12-01');
  assert.equal(h.logs.filter((l) => l.startsWith('core.data-ahead')).length, 1, '一檔一天只記一次');
  h.source('reconnecting');
  assert.equal(h.core.status().source, 'reconnecting', '斷線馬上處理');
  h.source('connected');
  await h.walk('2026-12-01T15:00:00.050');
  assert.equal(h.core.snapshots.get(ID)!.last, undefined);
  h.send(trade('2026-12-01T15:00:20', 100));
  assert.deepEqual(h.bars(), [['12-01T15:00', 100, 1, '2026-12-02', true]]);
  // 隔天就好了。
  await h.walk('2026-12-02T15:00:00.050');
  h.send(trade('2026-12-02T15:00:20', 100));
  assert.equal(h.bars()[0]![4], false);
  await h.core.stop();

  const slow = await startNight(t, '2026-12-01T14:58:00');
  await slow.walk('2026-12-01T14:59:40');
  slow.send(trade('2026-12-01T15:00:00.010', 100));
  assert.deepEqual([slow.core.tradingDay, slow.bars()], ['2026-12-02', [['12-01T15:00', 100, 1, '2026-12-02', false]]]);
  await slow.tick('2026-12-01T14:59:41');
  assert.equal(slow.core.tradingDay, '2026-12-02', '時鐘還沒到 15:00，也不會換回去');
});

test('清單查很久：快照先記的有上限，K 棒一筆都不少', async (t) => {
  const h = await startNight(t, '2026-12-01T14:58:00');
  await h.walk('2026-12-01T14:59:59');
  const open = h.holdInstruments();
  h.set('2026-12-01T15:00:00.020');
  for (let i = 0; i < 200_005; i++) h.send(trade('2026-12-01T15:00:00.010', 100));
  assert.equal(h.logs.filter((l) => l === 'core.held-full 2026-12-02').length, 1);
  open();
  await h.tick('2026-12-01T15:00:00.050');
  assert.deepEqual(h.bars(), [['12-01T15:00', 100, 200_005, '2026-12-02', false]]);
  assert.equal(h.core.snapshots.get(ID)!.volume, 200_000);
});

test('當天開、過了午夜才收的市場：凌晨重開，缺的那段照樣補，查到隔天的日期', async (t) => {
  const h = await startNight(t, '2026-12-02T00:30:00', { venue: 'LATE' });
  assert.equal(h.core.tradingDay, '2026-12-01');
  h.send({ ...trade('2026-12-02T00:30:10', 100), instrument: 'LATE:X1' });
  assert.deepEqual(h.bars(), [['12-02T00:30', 100, 1, '2026-12-01', true]]);
  assert.deepEqual([hm(h.core.bars.pending('LATE:X1')!.from), hm(h.core.bars.pending('LATE:X1')!.to)], ['12-01T09:00', '12-02T00:30']);
  await h.walk('2026-12-02T00:31:30');
  for (let i = 0; i < 1000 && !h.history.length; i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(h.history.map((r) => [r.start, r.end]), [['2026-12-01', '2026-12-02']]);
});

test('跨午夜：同一個交易日的 K 棒接著合；凌晨重開從停的那一分鐘接，歷史 K 從前一晚的日期查起', async (t) => {
  const h = await startNight(t, '2026-12-01T14:58:00');
  await h.walk('2026-12-01T15:00:00');
  h.send(trade('2026-12-01T15:00:05', 100));
  await h.walk('2026-12-01T23:59:20');
  h.send(trade('2026-12-01T23:59:20', 105));
  await h.walk('2026-12-02T00:00:30');
  h.send(trade('2026-12-02T00:00:30', 106));
  await h.walk('2026-12-02T00:02:00');
  const kept = [['12-01T15:00', 100, 1, '2026-12-02', false], ['12-01T23:59', 105, 1, '2026-12-02', false], ['12-02T00:00', 106, 1, '2026-12-02', false]];
  assert.deepEqual(h.bars(), kept);
  assert.equal(h.core.tradingDay, '2026-12-02', '午夜不換日');
  await h.core.stop();

  const again = await startNight(t, '2026-12-02T03:00:00', { dir: h.dir });
  assert.equal(again.core.tradingDay, '2026-12-02');
  assert.equal(again.core.status().market, 'normal');
  again.send(trade('2026-12-02T03:00:10', 107));
  const gap = again.core.bars.pending(ID)!;
  assert.deepEqual([hm(gap.from), hm(gap.to)], ['12-02T00:01', '12-02T03:00'], '從資料庫裡最後一根的下一分鐘');
  await again.walk('2026-12-02T03:01:10');
  // 重開之後先補一次、那一分鐘結束再補完（docs/tasks/gap-backfill.md 3.1）：查兩次，日期都一樣
  for (let i = 0; i < 1000 && again.history.length < 2; i++) { await again.tick(); await new Promise((r) => setTimeout(r, 5)); }
  assert.deepEqual(again.history.map((r) => `${r.start}～${r.end}`), ['2026-12-01～2026-12-02', '2026-12-01～2026-12-02']);
});

test('前一晚就停了、凌晨才重開：水位是前一個日曆日的，照樣接得上', async (t) => {
  const h = await startNight(t, '2026-12-01T14:58:00');
  await h.walk('2026-12-01T15:00:00');
  h.send(trade('2026-12-01T15:00:05', 100));
  await h.walk('2026-12-01T23:50:10');
  h.send(trade('2026-12-01T23:50:10', 105));
  await h.walk('2026-12-01T23:52:00');
  await h.core.stop();
  const again = await startNight(t, '2026-12-02T03:00:00', { dir: h.dir });
  again.send(trade('2026-12-02T03:00:10', 107));
  assert.equal(hm(again.core.bars.pending(ID)!.from), '12-01T23:51');
});

test('全市場快照：換日之後照夜盤的時段查，不會等到半夜', async (t) => {
  const h = await startNight(t, '2026-12-01T14:50:00');
  h.core.setDemand('d1', 'viewing', []); // 沒有訂著的（保留的 5 分鐘也過了），就不會另外查「行情是不是停了」
  await h.walk('2026-12-01T14:59:30');
  h.asked.length = 0;
  await h.walk('2026-12-01T16:10:00');
  assert.deepEqual([...new Set(h.asked)], ['12-01T15:05', '12-01T15:35', '12-01T16:05']);
  // 剛換日、第一個時段還沒到就重開：開機先查一次，後面的時段照查。
  const again = await startNight(t, '2026-12-01T15:02:00');
  again.core.setDemand('d1', 'viewing', []);
  await again.walk('2026-12-01T15:36:00');
  assert.equal(again.asked[0], '12-01T15:02');
  assert.ok(again.asked.includes('12-01T15:35'));
});

test('整天拿不到參考價：重查到最後一段收盤才放棄，不是夜盤收了就放棄', async (t) => {
  const h = await startNight(t, '2026-12-01T14:58:00', { noReferences: true });
  await h.walk('2026-12-02T06:00:00');
  const gaveUp = () => h.logs.filter((l) => l === 'core.references-gave-up 2026-12-02').length;
  assert.equal(gaveUp(), 0);
  await h.walk('2026-12-02T14:00:00');
  assert.equal(gaveUp(), 1);
});

test('缺的那幾分鐘：沒在看的等最後一段的 14:00 才補、不算一天的次數；14:00 之前補的（正在看的）算', async (t) => {
  for (const viewing of [false, true]) {
    const h = await startNight(t, '2026-12-01T09:00:00');
    h.core.setDemand('d1', 'viewing', []);
    h.core.setDemand('d1', 'watchlist', [ID]);
    h.send(trade('2026-12-01T09:00:10', 100));
    await h.walk('2026-12-01T13:50:00');
    assert.equal(h.history.length, 0, '日盤 13:45 收了，延後的成交還可能到');
    if (viewing) h.core.setDemand('d1', 'viewing', [ID]);
    await h.walk(viewing ? '2026-12-01T13:52:00' : '2026-12-01T14:01:30');
    for (let i = 0; i < 1000 && !h.history.length; i++) await new Promise((r) => setTimeout(r, 5)); // 查詢要先過記帳（背景執行緒），等它送出去
    const { scheduler } = h.core.status();
    assert.deepEqual([h.history.length, scheduler!.historyToday, scheduler!.historyAfterClose], viewing ? [1, 1, 0] : [1, 0, 1]);
  }
});

test('夜盤最後幾分鐘斷線、收了之後才接上：不等早上有新的資料，正在看的那一檔接上就先補', async (t) => {
  const h = await startNight(t, '2026-12-01T14:58:00');
  await h.walk('2026-12-01T15:00:00');
  h.send(trade('2026-12-01T15:00:05', 100));
  await h.walk('2026-12-02T04:50:00');
  const before = h.history.length;
  h.source('reconnecting');
  await h.walk('2026-12-02T05:30:00');
  assert.equal(h.history.length, before);
  h.source('connected');
  for (let i = 0; i < 1000 && h.history.length === before; i++) { await h.tick(); await new Promise((r) => setTimeout(r, 5)); }
  assert.equal(h.history.length, before + 1);
});

test('今天的盤與最近一次開盤（到價提醒用）：夜盤收了、日盤還沒開是「還沒開盤」；台股和以前一樣', () => {
  const calendar = createCalendar(holidayTables());
  const night = calendar.days('NITE');
  const cases = [
    ['2026-12-01T14:59:59', 'pre', '12-01T15:00'], ['2026-12-01T15:00:00', 'open', '12-01T15:00'], ['2026-12-02T04:59:59', 'open', '12-01T15:00'],
    ['2026-12-02T05:00:00', 'pre', '12-01T15:00'], ['2026-12-02T08:45:00', 'open', '12-02T08:45'], ['2026-12-02T13:45:00', 'post', '12-02T08:45'],
    ['2026-12-03T00:00:00', undefined, '12-02T08:45'],
  ] as const;
  for (const [text, stage, open] of cases) {
    assert.equal(stageOf(night, '2026-12-02', nite(text)), stage, text);
    assert.equal(hm(openedAt(night, '2026-12-02', nite(text))), open, text);
  }
  // 美股只看正規盤：夜盤、盤前是還沒開盤，盤後是收盤後
  const us = calendar.days('US');
  for (const [text, stage] of [['2026-12-01T21:00:00', 'pre'], ['2026-12-02T09:29:59', 'pre'], ['2026-12-02T09:30:00', 'open'], ['2026-12-02T16:00:00', 'post']] as const) {
    assert.equal(stageOf(us, '2026-12-02', localTextToMicros(text, 'US')), stage, text);
    assert.equal(openedAt(us, '2026-12-02', localTextToMicros(text, 'US')), localTextToMicros('2026-12-02T09:30:00', 'US'), text);
  }
  const tw = calendar.days('TWSE');
  for (const [text, stage] of [['2026-12-02T08:59:59', 'pre'], ['2026-12-02T09:00:00', 'open'], ['2026-12-02T13:29:59', 'open'], ['2026-12-02T13:30:00', 'post'], ['2026-12-02T23:59:59', 'post'], ['2026-12-03T00:00:00', undefined]] as const) {
    assert.equal(stageOf(tw, '2026-12-02', nite(text)), stage, text);
  }
  assert.equal(stageOf(tw, '2026-12-25', nite('2026-12-25T10:00:00')), undefined, '休市日');
  assert.equal(stageOf(calendar.days('LATE'), '2026-12-01', nite('2026-12-02T01:30:00')), 'post', '過了午夜才收的，隔天凌晨是收盤後');
});

test('使用者標了臨時休市：前一晚的夜盤改算再下一個交易日，取消就改回來', () => {
  const calendar = createCalendar(holidayTables());
  const evening = nite('2026-12-01T16:00:00');
  const read = () => {
    const days = calendar.days('NITE');
    return [days.at(evening)?.tradingDay, days.sessions('2026-12-03')[0]!.opensOn, calendar.tradingDayAt('NITE', evening)];
  };
  const before = ['2026-12-02', '2026-12-02', '2026-12-02'];
  assert.deepEqual(read(), before);
  calendar.markClosed('NITE', '2026-12-02');
  assert.deepEqual(read(), ['2026-12-03', '2026-12-01', '2026-12-03']);
  calendar.unmarkClosed('NITE', '2026-12-02');
  assert.deepEqual(read(), before);
});

test('休市的判斷：星期六凌晨夜盤還開著不算休市，收了才是；開盤 10 分鐘沒有資料才是「市場狀態不明」', async (t) => {
  const h = await startNight(t, '2026-12-04T14:58:00');
  await h.walk('2026-12-04T15:09:30');
  assert.equal(h.core.tradingDay, '2026-12-07');
  assert.equal(h.core.status().market, 'normal');
  await h.walk('2026-12-04T15:10:00');
  assert.equal(h.core.status().market, 'unknown');
  h.send(trade('2026-12-04T15:10:05', 100));
  await h.tick('2026-12-04T15:10:10');
  assert.equal(h.core.status().market, 'normal');
  await h.tick('2026-12-05T04:59:59');
  assert.equal(h.core.status().market, 'normal');
  await h.tick('2026-12-05T05:00:00');
  assert.equal(h.core.status().market, 'closed');
  await h.tick('2026-12-07T08:00:00');
  assert.equal(h.core.status().market, 'normal');
});

test('期貨的參考價是結算價，和前一天收盤不同不記成除權息', async (t) => {
  const h = await startNight(t, '2026-12-01T09:00:00', { reference: (day) => (day === '2026-12-01' ? 100 : 97) });
  h.send(trade('2026-12-01T09:00:05', 99, 5));
  assert.equal(h.core.snapshots.get(ID)?.last, 99);
  await h.tick('2026-12-01T15:00:00');
  assert.equal(h.core.snapshots.get(ID)?.referencePrice, 97);
  assert.deepEqual(h.logs.filter((l) => l.startsWith('core.corporate-actions')), []);
});

test('K 棒：只在兩段中間斷線的不算缺資料；夜盤收了的那一根照夜盤的收盤收完', () => {
  const gaps: GapRange[] = [];
  const bars = createBarSynthesizer({ priceDecimals: () => 0, events: { onBar() {}, onLiveBar() {}, onGap: (g) => { gaps.push(g); }, onGapResolved() {} } });
  bars.reset('2026-12-02');
  bars.liveStarted(ID, nite('2026-12-01T15:00:00'));
  bars.trade(trade('2026-12-02T04:59:30', 100));
  bars.tick(nite('2026-12-02T05:00:03'));
  assert.equal(bars.bars(ID)[0]!.final, true, '夜盤最後一根 05:00 就收完，不等到日盤');
  assert.equal(bars.closed(ID), false, '日盤還沒收，今天還沒結束');
  bars.liveStopped(ID, nite('2026-12-02T06:00:00'));
  bars.liveStarted(ID, nite('2026-12-02T07:00:00'));
  bars.trade(trade('2026-12-02T08:45:10', 101));
  assert.equal(gaps.length, 0);
  assert.equal(bars.bars(ID).at(-1)!.incomplete, undefined);
  // 停的那一陣子碰到盤中的照樣要補。
  bars.liveStopped(ID, nite('2026-12-02T09:00:00'));
  bars.liveStarted(ID, nite('2026-12-02T09:05:00'));
  bars.trade(trade('2026-12-02T09:05:10', 102));
  assert.deepEqual(gaps.map((g) => [hm(g.from), hm(g.to)]), [['12-02T08:45', '12-02T09:05']], '08:45 那一根停的時候還沒收完');
  bars.tick(nite('2026-12-02T14:00:03'));
  assert.equal(bars.closed(ID), true);
});

test('K 棒：不是今天這個交易日的成交不算（前一天晚到的、已經屬於下一天的）；台股也一樣', () => {
  for (const [id, before, now, after] of [[ID, '2026-12-01T13:00:00', '2026-12-01T23:00:00', '2026-12-02T15:00:10'], ['TWSE:0000', '2026-12-01T13:00:00', '2026-12-02T10:00:00', '2026-12-03T09:00:00']] as const) {
    const bars = createBarSynthesizer({ priceDecimals: () => 0, events: { onBar() {}, onLiveBar() {}, onGap() {}, onGapResolved() {} } });
    bars.reset('2026-12-02');
    bars.liveStarted(id, nite(now));
    for (const text of [before, now, after]) bars.trade({ ...trade(text, 1), instrument: id });
    assert.deepEqual(bars.bars(id).map((b) => b.start), [nite(now)], id);
  }
});

test('K 棒：上午收盤後還會有延後的成交，那幾分鐘斷線照樣算缺資料', () => {
  const late = (text: string) => localTextToMicros(text, 'LATE');
  const id = 'LATE:X1';
  for (const [from, to, missing] of [['12:05', '12:30', true], ['12:10', '12:30', false], ['12:30', '13:05', true]] as const) {
    const bars = createBarSynthesizer({ priceDecimals: () => 0, events: { onBar() {}, onLiveBar() {}, onGap() {}, onGapResolved() {} } });
    bars.reset('2026-12-01');
    bars.liveStarted(id, late('2026-12-01T09:00:00'));
    bars.liveStopped(id, late(`2026-12-01T${from}:00`));
    bars.liveStarted(id, late(`2026-12-01T${to}:00`));
    bars.trade({ ...trade('2026-12-01T13:06:00', 1), instrument: id });
    assert.equal(bars.pending(id) !== undefined, missing, `${from}～${to}`);
  }
});

test('保持清醒：夜盤從 14:30 到 05:15，日盤 08:15 到 14:00；星期六白天放掉', () => {
  const calendar = createCalendar(holidayTables());
  let now = 0;
  const quiet: Logger = { info() {}, warn() {}, error() {}, flush: async () => {}, close: async () => {} };
  const keep = createKeepAwake({ venues: ['NITE'], calendar, now: () => now, hold: () => ({ release() {}, onExit() {} }), timers: { setTimeout: () => 1, clearTimeout() {} }, log: quiet });
  const cases = [
    ['2026-12-01T14:29:59', false], ['2026-12-01T14:30:00', true], ['2026-12-02T00:00:00', true], ['2026-12-02T05:14:59', true], ['2026-12-02T05:15:00', false],
    ['2026-12-02T08:14:59', false], ['2026-12-02T08:15:00', true], ['2026-12-02T13:59:59', true], ['2026-12-02T14:00:00', false],
    ['2026-12-04T22:00:00', true], ['2026-12-05T05:00:00', true], ['2026-12-05T10:00:00', false], ['2026-12-05T22:00:00', false], ['2026-12-23T22:00:00', false],
  ] as const;
  for (const [text, held] of cases) { now = nite(text); keep.check(); assert.equal(keep.held, held, text); }
});
