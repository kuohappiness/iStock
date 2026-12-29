// 全市場快照（docs/tasks/skeleton.md 3a 第 4 點）：即時的成交與五檔怎麼更新快照、刷新回來的舊資料不蓋掉即時的、推給裝置每秒最多 4 次。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localTextToMicros } from '@istock/sdk';
import type { Bar, Book, InstrumentDay, Snapshot, Trade } from '@istock/sdk';
import { createSnapshotStore, SNAPSHOT_BATCH } from '../src/core/snapshots.ts';
import type { Scheduler } from '../src/core/scheduler.ts';
import { at, DAY, startHarness, tempDir } from './harness.ts';

const ID = 'SIM:T1';
const day: InstrumentDay = { type: 'instrumentDay', v: 0, instrument: ID, source: 'test', ts: 0, tradingDay: DAY, referencePrice: 10000 };
const trade = (ts: number, price: number, size: number, cumVolume: number): Trade => ({ type: 'trade', v: 0, instrument: ID, source: 'test', ts, price, size, side: 'unknown', cumVolume });
const book = (ts: number, bid: number, ask: number): Book => ({ type: 'book', v: 0, instrument: ID, source: 'test', ts, bids: [{ price: bid, size: 5000 }], asks: [{ price: ask, size: 3000 }] });

/** 快照的倉庫；刷新時來源回 refreshed（經過一個什麼都放行的排程器）。 */
function store(refreshed: Snapshot[] = []) {
  const scheduler = {
    lastSnapshotSlot: undefined,
    async markSnapshotSlot() {},
    closingFetched: false,
    async markClosingFetched() {},
    async request(request: { run(): Promise<{ ok: true; value: unknown } | { ok: false }> }) { return request.run(); },
  } as unknown as Scheduler;
  const s = createSnapshotStore({
    source: 'test', venue: 'SIM', scheduler, publish() {}, onVersion() {},
    adapter: { snapshots: async () => ({ ok: true, value: refreshed }) },
  });
  s.reset(DAY, [day]);
  s.setInstruments([ID]);
  return s;
}

test('3a-4 五檔比成交早到、時間比較晚：之後到的成交照樣算進快照（成交與五檔各比各的時間）', () => {
  const s = store();
  s.applyTrade(trade(at('10:00:00'), 10000, 1000, 1000));
  s.applyBook(book(at('10:00:00') + 30_000, 9990, 10010));
  s.applyTrade(trade(at('10:00:00') + 10_000, 10500, 2000, 3000));
  const snap = s.get(ID)!;
  assert.deepEqual(
    { last: snap.last, volume: snap.volume, high: snap.high, bid: snap.bidPrice, ask: snap.askPrice, ts: snap.ts },
    { last: 10500, volume: 3000, high: 10500, bid: 9990, ask: 10010, ts: at('10:00:00') + 30_000 },
  );
  // 比上一筆成交還早的成交不用（晚到的舊成交不會把價格改回去）。
  s.applyTrade(trade(at('10:00:00') + 5_000, 9000, 1, 1001));
  assert.equal(s.get(ID)!.last, 10500);
});

test('3a-4 試撮與零股、盤後的成交與五檔不算進快照的成交價、量與最佳買賣價', () => {
  const s = store();
  s.applyTrade(trade(at('10:00:00'), 10000, 1000, 1000));
  s.applyBook(book(at('10:00:00') + 1, 9990, 10010));
  s.applyTrade({ ...trade(at('10:00:01'), 10500, 2000, 3000), trial: true });
  s.applyTrade({ ...trade(at('10:00:02'), 10600, 7, 1007), session: 'oddlot' });
  s.applyBook({ ...book(at('10:00:03'), 10400, 10450), trial: true });
  s.applyBook({ ...book(at('10:00:04'), 10300, 10350), session: 'oddlot' });
  const snap = s.get(ID)!;
  assert.deepEqual(
    { last: snap.last, volume: snap.volume, high: snap.high, bid: snap.bidPrice, ask: snap.askPrice },
    { last: 10000, volume: 1000, high: 10000, bid: 9990, ask: 10010 },
  );
});

test('試撮價記在快照的 trialPrice（成交價、量不動）：開盤前只有參考價時也記，推給裝置；下一筆真的成交就拿掉', () => {
  const published: Snapshot[] = [];
  const scheduler = { lastSnapshotSlot: undefined, async markSnapshotSlot() {}, closingFetched: false, async markClosingFetched() {}, async request() { return { ok: false }; } } as unknown as Scheduler;
  const s = createSnapshotStore({ source: 'test', venue: 'SIM', scheduler, publish: (x) => published.push(x), onVersion() {}, adapter: { snapshots: async () => ({ ok: true, value: [] }) } });
  s.reset(DAY, [day]);
  s.applyTrade({ ...trade(at('08:45:00'), 10200, 0, 0), trial: true });
  s.applyTrade({ ...trade(at('08:45:05'), 10300, 0, 0), trial: true });
  // 晚到的舊試撮不用
  s.applyTrade({ ...trade(at('08:45:01'), 9900, 0, 0), trial: true });
  s.flush();
  assert.deepEqual({ trial: published.at(-1)?.trialPrice, last: published.at(-1)?.last, volume: published.at(-1)?.volume }, { trial: 10300, last: undefined, volume: 0 });
  s.applyTrade(trade(at('09:00:00'), 10250, 1000, 1000));
  s.flush();
  const open = published.at(-1)!;
  assert.deepEqual({ trial: open.trialPrice, last: open.last, volume: open.volume }, { trial: undefined, last: 10250, volume: 1000 });
  // 收盤前試撮：成交價照留，試撮價另外記；收盤那一筆拿掉
  s.applyTrade({ ...trade(at('13:25:05'), 10400, 0, 1000), trial: true });
  assert.deepEqual({ trial: s.get(ID)!.trialPrice, last: s.get(ID)!.last }, { trial: 10400, last: 10250 });
  // 比試撮舊、晚到的真的成交不拿掉試撮價
  s.applyTrade(trade(at('13:25:06') - 2_000_000, 10260, 1, 1001));
  assert.equal(s.get(ID)!.trialPrice, 10400);
  s.applyTrade(trade(at('13:30:00'), 10350, 500, 1501));
  assert.deepEqual({ trial: s.get(ID)!.trialPrice, last: s.get(ID)!.last }, { trial: undefined, last: 10350 });
});

test('試撮價與刷新：開盤前刷新回來的那一份沒有量，試撮價照留；開盤後有量、比試撮新的那一份拿掉；存起來的放回來不留試撮價', async () => {
  const pre: Snapshot = { type: 'snapshot', v: 0, instrument: ID, source: 'test', ts: at('08:45:00'), tradingDay: DAY, referencePrice: 10000, volume: 0 };
  const s = store([pre]);
  s.applyTrade({ ...trade(at('08:44:58'), 10200, 0, 0), trial: true });
  assert.equal(await s.refresh(at('08:45:01')), 1);
  assert.equal(s.get(ID)!.trialPrice, 10200);
  // 刷新之後的試撮照樣記
  s.applyTrade({ ...trade(at('08:45:03'), 10300, 0, 0), trial: true });
  assert.equal(s.get(ID)!.trialPrice, 10300);
  const after = store([{ ...pre, ts: at('09:05:00'), last: 10100, open: 10050, high: 10150, low: 10000, volume: 50000 }]);
  after.applyTrade({ ...trade(at('08:59:55'), 10200, 0, 0), trial: true });
  assert.equal(await after.refresh(at('09:05:01')), 1);
  assert.deepEqual({ trial: after.get(ID)!.trialPrice, last: after.get(ID)!.last }, { trial: undefined, last: 10100 });
  const restored = store();
  restored.restore([{ ...pre, source: 'core', ts: at('08:50:00'), trialPrice: 10300 }]);
  assert.equal(restored.get(ID)!.trialPrice, undefined);
});

test('試撮之後一直沒有真的成交：過了開盤後（09:05）、收盤後（13:45）的時段拿掉試撮價，快照的 ts 不往回退（獨立查核第 1 輪 1）', async () => {
  // 開盤：08:59:55 試撮、開盤沒成交；09:05 刷新回來量是 0
  const pre: Snapshot = { type: 'snapshot', v: 0, instrument: ID, source: 'test', ts: at('09:05:00'), tradingDay: DAY, referencePrice: 10000, volume: 0 };
  const open = store([pre]);
  open.applyTrade({ ...trade(at('08:59:55'), 10200, 0, 0), trial: true });
  open.tick(at('09:04:59'));
  assert.equal(open.get(ID)!.trialPrice, 10200, '09:05 之前留著');
  await open.refresh(at('09:05:01'));
  open.tick(at('09:05:01'));
  await open.idle();
  assert.deepEqual({ trial: open.get(ID)!.trialPrice, last: open.get(ID)!.last }, { trial: undefined, last: undefined });
  // 收盤：13:24:50 成交、13:29:55 試撮、13:30 沒有收盤那一筆；13:45 刷新回來的成交時間是 13:24:50
  const closing: Snapshot = { ...pre, ts: at('13:24:50'), last: 10100, open: 10000, high: 10150, low: 9950, volume: 5000 };
  const close = store([closing]);
  close.applyTrade(trade(at('13:24:50'), 10100, 1, 5000));
  close.applyTrade({ ...trade(at('13:29:55'), 10300, 0, 5000), trial: true });
  assert.equal(close.get(ID)!.ts, at('13:29:55'), '試撮把 ts 推到試撮的時間');
  await close.refresh(at('13:45:01'));
  assert.equal(close.get(ID)!.trialPrice, 10300, '刷新回來的成交比試撮舊：刷新不拿掉');
  assert.ok(close.get(ID)!.ts >= at('13:29:55'), 'ts 不往回退');
  close.tick(at('13:45:01'));
  await close.idle();
  const after = close.get(ID)!;
  assert.deepEqual({ trial: after.trialPrice, last: after.last }, { trial: undefined, last: 10100 });
  assert.ok(after.ts >= at('13:29:55'), '拿掉試撮價的那一份 ts 不往回退');
  // 收盤前的試撮不照「開盤後」那一條拿掉：13:45 之前都留著
  const auction = store([closing]);
  auction.applyTrade({ ...trade(at('13:26:00'), 10300, 0, 5000), trial: true });
  auction.tick(at('13:44:59'));
  assert.equal(auction.get(ID)!.trialPrice, 10300);
  await auction.idle();
});

test('試撮的邊界：比手上的真的成交舊的試撮不記；零股的試撮不記；收盤前試撮中補查回來有量但比試撮舊時留著', async () => {
  const s = store();
  s.applyTrade(trade(at('13:24:59'), 10100, 1, 5000));
  s.applyTrade({ ...trade(at('13:24:58'), 10300, 0, 5000), trial: true });
  assert.equal(s.get(ID)!.trialPrice, undefined, '比真的成交舊');
  s.applyTrade({ ...trade(at('13:25:05'), 10300, 0, 5000), trial: true, session: 'oddlot' });
  assert.equal(s.get(ID)!.trialPrice, undefined, '零股的試撮');
  s.applyTrade({ ...trade(at('13:25:05'), 10200, 0, 5000), trial: true });
  assert.deepEqual({ trial: s.get(ID)!.trialPrice, ts: s.get(ID)!.ts }, { trial: 10200, ts: at('13:25:05') });
  const older: Snapshot = { type: 'snapshot', v: 0, instrument: ID, source: 'test', ts: at('13:25:00'), tradingDay: DAY, referencePrice: 10000, last: 10100, volume: 5000 };
  const q = store([older]);
  q.applyTrade(trade(at('13:24:59'), 10100, 1, 5000));
  q.applyTrade({ ...trade(at('13:25:05'), 10200, 0, 5000), trial: true });
  await q.query([ID]);
  assert.equal(q.get(ID)!.trialPrice, 10200, '補查回來的比試撮舊');
  const newer = store([{ ...older, ts: at('13:30:00'), last: 10150, volume: 6000 }]);
  newer.applyTrade(trade(at('13:24:59'), 10100, 1, 5000));
  newer.applyTrade({ ...trade(at('13:25:05'), 10200, 0, 5000), trial: true });
  await newer.query([ID]);
  assert.deepEqual({ trial: newer.get(ID)!.trialPrice, last: newer.get(ID)!.last }, { trial: undefined, last: 10150 }, '補查回來的比試撮新、有量：拿掉');
});

test('3a-4 刷新回來的快照比即時的舊：成交價不會被蓋回舊的；開盤價用刷新回來的，高低與量合起來', async () => {
  const old: Snapshot = {
    type: 'snapshot', v: 0, instrument: ID, source: 'test', ts: at('10:00:00'), tradingDay: DAY, referencePrice: 10000,
    last: 9000, open: 9950, high: 10300, low: 8900, volume: 500,
  };
  const s = store([old]);
  s.applyTrade(trade(at('10:00:05'), 10100, 1000, 1000));
  assert.equal(await s.refresh(at('10:00:06')), 1);
  const merged = s.get(ID)!;
  assert.deepEqual(
    { last: merged.last, open: merged.open, high: merged.high, low: merged.low, volume: merged.volume, ts: merged.ts },
    { last: 10100, open: 9950, high: 10300, low: 8900, volume: 1000, ts: at('10:00:05') },
  );
  // 比即時的新的照樣用。
  const fresh = store([{ ...old, ts: at('10:00:10'), last: 10200, volume: 4000 }]);
  fresh.applyTrade(trade(at('10:00:05'), 10100, 1000, 1000));
  assert.equal(await fresh.refresh(at('10:00:11')), 1);
  assert.deepEqual({ last: fresh.get(ID)!.last, volume: fresh.get(ID)!.volume }, { last: 10200, volume: 4000 });
});

test('3a-4 刷新時成交與五檔各比各的時間：手上只有五檔比較新時，成交價與量用刷新回來的；之後晚到的舊成交不會把價格蓋回去', async () => {
  const refreshed: Snapshot[] = [{
    type: 'snapshot', v: 0, instrument: ID, source: 'test', ts: at('10:05:00'), tradingDay: DAY, referencePrice: 10000,
    last: 10000, open: 9950, high: 10050, low: 9900, volume: 5000,
  }];
  const s = store(refreshed);
  assert.equal(await s.refresh(at('10:05:00')), 1);
  // 冷門股：10:12 有一筆成交（沒有即時收到），10:20:05 收到五檔。
  s.applyBook(book(at('10:20:05'), 10150, 10200));
  refreshed[0] = { ...refreshed[0]!, ts: at('10:12:00'), last: 10200, high: 10200, volume: 9000, bidPrice: 10100, askPrice: 10150 };
  assert.equal(await s.refresh(at('10:35:00')), 1);
  const snap = s.get(ID)!;
  assert.deepEqual(
    { last: snap.last, high: snap.high, low: snap.low, open: snap.open, volume: snap.volume, bid: snap.bidPrice, ask: snap.askPrice, ts: snap.ts },
    { last: 10200, high: 10200, low: 9900, open: 9950, volume: 9000, bid: 10150, ask: 10200, ts: at('10:20:05') },
  );
  // 10:11 那一筆已經算在刷新回來的那一份裡：晚到也不用。
  s.applyTrade(trade(at('10:11:00'), 9000, 1, 8000));
  assert.deepEqual({ last: s.get(ID)!.last, volume: s.get(ID)!.volume }, { last: 10200, volume: 9000 });
  // 之後的即時成交照樣更新。
  s.applyTrade(trade(at('10:36:00'), 10250, 1000, 10000));
  assert.deepEqual({ last: s.get(ID)!.last, volume: s.get(ID)!.volume }, { last: 10250, volume: 10000 });
});

test('3a-4 只收成交的那一檔：刷新回來的比手上的成交舊、比手上的五檔新時，成交價用手上的、最佳買賣價用刷新回來的', async () => {
  const refreshed: Snapshot = {
    type: 'snapshot', v: 0, instrument: ID, source: 'test', ts: at('10:00:03'), tradingDay: DAY, referencePrice: 10000,
    last: 10000, open: 9950, high: 10100, low: 9900, volume: 900, bidPrice: 9990, bidSize: 7000, askPrice: 10010, askSize: 8000,
  };
  const s = store([refreshed]);
  s.applyBook(book(at('09:59:00'), 9900, 9950));
  s.applyTrade(trade(at('10:00:05'), 10050, 1000, 1000));
  assert.equal(await s.refresh(at('10:00:06')), 1);
  const got = s.get(ID)!;
  assert.deepEqual(
    { last: got.last, bidPrice: got.bidPrice, bidSize: got.bidSize, askPrice: got.askPrice, askSize: got.askSize },
    { last: 10050, bidPrice: 9990, bidSize: 7000, askPrice: 10010, askSize: 8000 },
  );
});

test('3a-4 手上的五檔比刷新回來的新、只有買的那一邊：賣的那一邊不留刷新回來的（不會新的買價配舊的賣價）', async () => {
  const refreshed: Snapshot = {
    type: 'snapshot', v: 0, instrument: ID, source: 'test', ts: at('10:00:03'), tradingDay: DAY, referencePrice: 10000,
    last: 10000, open: 9950, high: 10100, low: 9900, volume: 900, bidPrice: 9990, bidSize: 7000, askPrice: 10010, askSize: 8000,
  };
  const s = store([refreshed]);
  const onlyBids: Book = { type: 'book', v: 0, instrument: ID, source: 'test', ts: at('10:00:05'), bids: [{ price: 9980, size: 2000 }], asks: [] };
  s.applyBook(onlyBids);
  assert.equal(await s.refresh(at('10:00:06')), 1);
  const got = s.get(ID)!;
  assert.deepEqual(
    { bidPrice: got.bidPrice, bidSize: got.bidSize, askPrice: got.askPrice, askSize: got.askSize, last: got.last },
    { bidPrice: 9980, bidSize: 2000, askPrice: undefined, askSize: undefined, last: 10000 },
  );
});

test('3a-3 收盤後那一份整份查完才告訴核心（寫日 K）：盤中的時段、查到一半失敗的那一次都不算，備用時段查完了才算', async () => {
  const ids = Array.from({ length: SNAPSHOT_BATCH + 1 }, (_, i) => `SIM:C${String(i).padStart(4, '0')}`);
  const scheduler = {
    lastSnapshotSlot: undefined,
    async markSnapshotSlot() {},
    closingFetched: false,
    async markClosingFetched() {},
    async request(request: { run(): Promise<unknown> }) { return request.run(); },
  } as unknown as Scheduler;
  let failSecond = false;
  let calls = 0;
  const closings: string[] = [];
  const s = createSnapshotStore({
    source: 'test', venue: 'SIM', scheduler, publish() {}, onVersion() {}, onClosing: (d) => { closings.push(d); },
    adapter: {
      async snapshots(batch) {
        calls++;
        if (failSecond && calls % 2 === 0) return { ok: false, error: { code: 'disconnected', message: 'test' } };
        return { ok: true, value: (batch ?? []).map((instrument): Snapshot => ({
          type: 'snapshot', v: 0, instrument, source: 'test', ts: at('13:30:00'), tradingDay: DAY, referencePrice: 10000,
          last: 10100, open: 10000, high: 10200, low: 9900, volume: 1000,
        })) };
      },
    },
  });
  s.reset(DAY, []);
  s.setInstruments(ids);
  assert.equal(await s.refresh(at('13:06:00')), ids.length);
  assert.deepEqual(closings, [], '盤中的時段不算');
  failSecond = true;
  assert.equal(await s.refresh(at('13:46:00')), SNAPSHOT_BATCH, '第二批失敗');
  assert.deepEqual(closings, [], '查到一半失敗的不算');
  failSecond = false;
  assert.equal(await s.refresh(at('14:16:00')), ids.length);
  assert.deepEqual(closings, [DAY], '14:15 的備用時段整份查完');
});

test('3a-4 一檔的快照推給裝置每秒最多 4 次：2 秒裡來了 200 筆成交，快照最多推 9 次', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('08:55:00') });
  const id = h.sim.market.instruments[0]!.id;
  h.core.setDemand('d1', 'viewing', [id]);
  await h.settle();
  await h.advance(at('09:00:00'), 1_000_000);
  const device = h.core.bus.attach();
  device.subscribe(`snapshot|${id}|regular`);
  device.take();
  const price = h.core.snapshots.get(id)!.referencePrice;
  // 每 10 毫秒一筆（像轉接器推來的），共 2 秒；裝置每 10 毫秒就來拿（裝置的佇列裡同一檔的快照只留最新的一份）。
  let pushed = 0;
  for (let i = 0; i < 200; i++) {
    await h.advance(h.clock.now() + 10_000, 10_000);
    h.inject({ type: 'trade', v: 0, instrument: id, source: 'sim', ts: h.clock.now(), price: price + (i % 5), size: 1000, side: 'unknown' });
    pushed += device.take().filter((item) => item.type === 'data' && item.data.type === 'snapshot').length;
  }
  assert.ok(pushed >= 4 && pushed <= 9, `快照推了 ${pushed} 次`);
  await h.stop();
});

test('3-8 查詢停掉的那天重開：商品資料與參考價從 market.sqlite 讀回來（不再查），正在看的那一檔照樣有即時的快照', async (t) => {
  const dir = tempDir(t);
  const first = await startHarness({ dir, start: at('08:30:00') });
  const id = first.sim.market.instruments[3]!.id;
  await first.settle();
  const sentBefore = first.core.scheduler.status().sentToday;
  await first.stop();

  const again = await startHarness({
    dir, start: at('09:30:00'),
    beforeStart: (storage) => storage.saveHalt({ source: 'sim', tradingDay: DAY, reason: 'rateLimited', haltedAt: 1 }),
  });
  assert.equal(again.core.scheduler.halted, true);
  assert.ok(again.core.instrument(id), '商品資料讀回來了');
  assert.equal(again.core.scheduler.status().sentToday, sentBefore, '重開沒有再查商品資料');
  again.core.setDemand('d1', 'viewing', [id]);
  await again.settle();
  await again.advance(at('09:35:00'), 1_000_000);
  const snap = again.core.snapshots.get(id);
  assert.ok(snap && snap.volume > 0 && snap.last !== undefined, '即時的成交更新了快照');
  assert.equal(snap.referencePrice, first.sim.market.plan(first.sim.market.instruments[3]!, DAY).referencePrice);
  await again.stop();
});

test('第一批 4c 第 2 點 只查幾檔（補查）：經過查詢的排程，回來的併進快照（不送新版）；回空不停掉當天的查詢；查詢停掉了回 undefined', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('09:30:00') });
  await h.settle();
  const ids = ['SIM:A001', 'SIM:A002'];
  const before = h.adapterCalls.filter((c) => c.kind === 'snapshots').length;
  const version = h.core.snapshots.version;
  const result = await h.core.snapshots.query(ids);
  assert.deepEqual([...result!.fresh.keys()].sort(), ids);
  assert.deepEqual([...result!.answered].sort(), ids);
  assert.equal(h.adapterCalls.filter((c) => c.kind === 'snapshots').length - before, 1);
  assert.equal(h.core.snapshots.version, version, '不送新版（裝置不必重拿整份）');
  assert.equal(h.core.snapshots.get('SIM:A001')!.tradingDay, DAY);
  assert.equal(await h.core.snapshots.query([]), undefined);
  h.sim.setSnapshotResult('empty');
  const empty = await h.core.snapshots.query(ids);
  assert.deepEqual(empty && [...empty.answered], [], '回空：沒有一檔有回');
  assert.equal(h.core.scheduler.halted, false, '只查幾檔回空不停掉當天的查詢');
  h.sim.setSnapshotResult('rateLimited');
  assert.equal(await h.core.snapshots.query(ids), undefined, '超過限制：當天停掉');
  assert.equal(await h.core.snapshots.query(ids), undefined, '停掉之後不再查');
});

test('美股的正規盤最新價（regularLast）：來源的快照沒給時，資料時間在正規盤裡的才算；手上比較新的、晚到的收盤那一筆不被蓋掉', async () => {
  const US = 'US:SPY';
  const us = (text: string) => localTextToMicros(`2026-12-02T${text}`, 'US');
  const refreshed: Snapshot[] = [];
  const scheduler = { async markSnapshotSlot() {}, async markClosingFetched() {}, async request(r: { run(): Promise<unknown> }) { return r.run(); } } as unknown as Scheduler;
  const s = createSnapshotStore({ source: 'test', venue: 'US', scheduler, publish() {}, onVersion() {}, adapter: { snapshots: async () => ({ ok: true, value: refreshed }) } });
  const open = () => { s.reset('2026-12-02', [{ ...day, instrument: US, tradingDay: '2026-12-02', referencePrice: 600 }]); s.setInstruments([US]); };
  const from = (text: string, last: number, extra: Partial<Snapshot> = {}): Snapshot => ({ type: 'snapshot', v: 0, instrument: US, source: 'test', ts: us(text), tradingDay: '2026-12-02', referencePrice: 600, last, volume: 10, ...extra });
  const got = async (...list: Snapshot[]) => { refreshed.splice(0, refreshed.length, ...list); await s.query([US]); const x = s.get(US)!; return [x.last, x.regularLast]; };
  const deal = (text: string, price: number, cumVolume: number, marketSession: string): Trade => ({ ...trade(us(text), price, 1, cumVolume), instrument: US, marketSession });
  open();
  assert.deepEqual(await got(from('08:00:00', 605)), [605, undefined], '盤前的不算');
  assert.deepEqual(await got(from('10:00:00', 610)), [610, 610]);
  assert.deepEqual(await got(from('17:00:00', 620)), [620, 610], '盤後的留著手上的');
  assert.deepEqual(await got(from('17:01:00', 621, { regularLast: 611 })), [621, 611], '來源給的照用');
  s.applyTrade(deal('17:02:00', 622, 20, 'post'));
  s.applyTrade(deal('15:59:30', 700, 19, 'regular'));
  assert.deepEqual([s.get(US)!.last, s.get(US)!.regularLast, s.get(US)!.volume], [622, 611, 20], '比手上的正規盤價還舊的不用');
  // 收盤那一筆晚到：改正規盤的，不動最新價；之後比較舊的快照不蓋掉
  open();
  s.applyTrade(deal('15:59:59', 612, 10, 'regular'));
  s.applyTrade(deal('16:00:05', 630, 12, 'post'));
  s.applyTrade(deal('16:00:03', 613, 11, 'regular'));
  assert.deepEqual([s.get(US)!.last, s.get(US)!.regularLast, s.get(US)!.high, s.get(US)!.volume], [630, 613, 613, 12]);
  assert.deepEqual(await got(from('15:59:58', 611)), [630, 613]);
  // 重開放回來的：之後比較舊的不蓋掉
  const kept = { ...s.get(US)! };
  open();
  s.restore([kept]);
  s.applyTrade(deal('15:59:00', 500, 9, 'regular'));
  assert.deepEqual([s.get(US)!.last, s.get(US)!.regularLast, s.get(US)!.low], [630, 613, 612]);
  // 重開之後收盤那一筆才到（存的那一份時間已經是盤後的）
  s.applyTrade(deal('16:00:04', 614, 13, 'regular'));
  assert.deepEqual([s.get(US)!.last, s.get(US)!.regularLast, s.get(US)!.volume], [630, 614, 13]);
  // 正規盤中重開：之後的正規盤成交照樣算
  open();
  s.restore([from('10:00:00', 610, { regularLast: 610, open: 605, high: 612, low: 604 })]);
  s.applyTrade(deal('10:01:00', 620, 11, 'regular'));
  assert.deepEqual([s.get(US)!.last, s.get(US)!.regularLast, s.get(US)!.open, s.get(US)!.high, s.get(US)!.low], [620, 620, 605, 620, 604]);
});

const ohl = (s: Snapshot | undefined) => s && { open: s.open, high: s.high, low: s.low };
const minute = (hms: string, open: number, high: number, low: number, close: number, extra: Partial<Bar> = {}): Bar => ({
  type: 'bar', v: 0, instrument: ID, source: 'core', ts: at(hms) + 50_000_000, interval: '1m', start: at(hms), tradingDay: DAY, open, high, low, close, volume: 1000, final: true, ...extra,
});

test('盤中重開、全市場的快照整天都查不到：今天的開高低用存著的 1 分 K 補回來，不是從重開後的第一筆重新算', async (t) => {
  const dir = tempDir(t);
  const blocked = { onAdapter: (sim: { setSnapshotResult(result: 'disconnected'): void }) => sim.setSnapshotResult('disconnected') };
  const first = await startHarness({ dir, start: at('08:50:00'), ...blocked });
  const id = first.sim.market.instruments[3]!.id;
  first.core.setDemand('d1', 'viewing', [id]);
  await first.advance(at('10:00:00'), 5_000_000);
  await first.settle();
  const before = first.core.snapshots.get(id)!;
  assert.ok(before.high! > before.low!, '重開之前有高低');
  await first.stop();

  const again = await startHarness({ dir, start: at('10:01:00'), ...blocked });
  assert.deepEqual(ohl(again.core.snapshots.get(id)), ohl(before), '還沒有新的成交就補好了');
  assert.equal(again.core.snapshots.get(id)!.last, before.last);
  again.core.setDemand('d1', 'viewing', [id]);
  await again.advance(at('10:04:00'), 1_000_000);
  again.sim.setSnapshotResult('ok');
  const asked = await again.sim.snapshots([id]);
  assert.ok(asked.ok);
  const truth = asked.value[0]!;
  const now = again.core.snapshots.get(id)!;
  assert.equal(now.volume, truth.volume, '重開後收得到成交');
  assert.equal(now.open, truth.open, '開盤價是 09:00 那一筆的');
  assert.ok(now.high! >= before.high! && now.low! <= before.low!);
  await again.stop();
});

test('早一點的快照查到過、之後都查不到：盤中、收盤後重開，最新價、量與高低都跟到存著的最後一根 1 分 K', async (t) => {
  const dir = tempDir(t);
  const first = await startHarness({ dir, start: at('13:00:00') });
  const id = first.sim.market.instruments[3]!.id;
  first.core.setDemand('d1', 'viewing', [id]);
  await first.settle();
  const early = first.core.snapshots.get(id)!;
  assert.ok(early.last !== undefined && early.open !== undefined, '啟動那一次查到了');
  first.sim.setSnapshotResult('disconnected');
  await first.advance(at('13:15:00'), 5_000_000);
  await first.settle();
  await first.stop();
  const check = async (h: Awaited<ReturnType<typeof startHarness>>, until: string) => {
    const { bars } = await h.storage.readBars({ instrument: id, interval: '1m', from: at('13:00:00'), to: at('13:31:00') });
    const snap = h.core.snapshots.get(id)!;
    assert.ok(bars.at(-1)!.start >= at(until), '最後幾根存著');
    assert.equal(snap.last, bars.at(-1)!.close);
    assert.equal(snap.open, early.open, '來源給的開盤價不動');
    assert.ok(snap.volume >= early.volume && snap.ts >= at(until));
    assert.ok(snap.high! >= Math.max(...bars.map((b) => b.high)) && snap.low! <= Math.min(...bars.map((b) => b.low)));
  };
  const blocked = { onAdapter: (sim: { setSnapshotResult(result: 'disconnected'): void }) => sim.setSnapshotResult('disconnected') };
  const again = await startHarness({ dir, start: at('13:16:00'), ...blocked });
  await check(again, '13:13:00');
  again.core.setDemand('d1', 'viewing', [id]);
  await again.advance(at('13:31:00'), 5_000_000);
  await again.settle();
  await again.stop();
  const closed = await startHarness({ dir, start: at('14:05:00'), ...blocked });
  await check(closed, '13:23:00');
  await closed.stop();
});

test('盤中才開始收、全市場的快照查不到：歷史 K 補回缺的那一段之後，開高低也跟著補', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('10:00:00'), onAdapter: (sim) => sim.setSnapshotResult('disconnected') });
  const id = h.sim.market.instruments[3]!.id;
  h.core.setDemand('d1', 'viewing', [id]);
  await h.advance(at('10:01:00'), 1_000_000);
  assert.ok(await h.waitFor(() => h.adapterCalls.some((c) => c.kind === 'history' && c.instrument === id)), '補了一次');
  await h.settle();
  const history = await h.sim.historyBars({ instrument: id, interval: '1m', start: DAY, end: DAY });
  assert.ok(history.ok);
  const snap = h.core.snapshots.get(id)!;
  assert.equal(snap.open, history.value[0]!.open);
  const early = history.value.filter((b) => b.start < at('10:00:00'));
  assert.ok(snap.high! >= Math.max(...early.map((b) => b.high)) && snap.low! <= Math.min(...early.map((b) => b.low)));
  await h.stop();
});

test('用 1 分 K 補開高低：從中途的第一筆當成的開盤價換成比較早的；來源給的開盤價不動；別天的、別檔的、盤外的不算', () => {
  const s = store();
  s.applyTrade(trade(at('12:15:30'), 10200, 1000, 90_000));
  s.fillFromMinutes(ID, [
    minute('08:45:00', 1, 99999, 1, 1), minute('09:00:00', 9900, 10050, 9850, 10000), minute('09:01:00', 10000, 10400, 9990, 10300),
    minute('10:00:00', 1, 99999, 1, 1, { tradingDay: '2026-11-30' }), minute('10:01:00', 1, 99999, 1, 1, { instrument: 'SIM:T2' }),
  ]);
  const snap = s.get(ID)!;
  assert.deepEqual({ ...ohl(snap), last: snap.last, volume: snap.volume, ts: snap.ts }, { open: 9900, high: 10400, low: 9850, last: 10200, volume: 90_000, ts: at('12:15:30') });
  // 晚一點才補到的那一段不會把開盤價改晚。
  s.fillFromMinutes(ID, [minute('11:00:00', 10350, 10500, 10340, 10360)]);
  assert.deepEqual(ohl(s.get(ID)), { open: 9900, high: 10500, low: 9850 });

  const given = store();
  given.restore([{ type: 'snapshot', v: 0, instrument: ID, source: 'core', ts: at('10:00:00'), tradingDay: DAY, referencePrice: 10000, last: 10100, open: 9950, high: 10100, low: 9940, volume: 5000 }]);
  given.fillFromMinutes(ID, [minute('09:00:00', 9960, 10150, 9900, 10000)]);
  assert.deepEqual(ohl(given.get(ID)), { open: 9950, high: 10150, low: 9900 });
});

test('用 1 分 K 補成交價：還沒走完的那一根（時間寫在未來）補進來之後，接著的成交照收；比手上成交舊的那一根不換', () => {
  const s = store();
  s.fillFromMinutes(ID, [minute('09:59:00', 10000, 10010, 9990, 10000), minute('10:00:00', 10000, 10010, 10000, 10010, { ts: at('10:01:00') })]);
  assert.deepEqual([s.get(ID)!.last, s.get(ID)!.ts, s.get(ID)!.volume], [10010, at('10:00:00'), 2000]);
  s.applyTrade(trade(at('10:00:20'), 10200, 1000, 3000));
  assert.deepEqual([s.get(ID)!.last, s.get(ID)!.high], [10200, 10200]);
  s.fillFromMinutes(ID, [minute('10:00:00', 10000, 10200, 10000, 10100, { ts: at('10:01:00') })]);
  assert.equal(s.get(ID)!.last, 10200);
});

test('用 1 分 K 補成交價：價格剛好一樣，量與時間照樣跟上；量不變少、時間不往回退', () => {
  const saved = (ts: number, volume: number): Snapshot => ({ type: 'snapshot', v: 0, instrument: ID, source: 'core', ts, tradingDay: DAY, referencePrice: 10000, last: 10000, open: 10000, high: 10100, low: 9900, volume });
  const s = store();
  s.restore([saved(at('09:05:10'), 500)]);
  s.fillFromMinutes(ID, [minute('09:04:00', 10000, 10000, 10000, 10000), minute('13:29:00', 10000, 10000, 10000, 10000)]);
  assert.deepEqual([s.get(ID)!.last, s.get(ID)!.volume, s.get(ID)!.ts], [10000, 2000, at('13:29:00')]);

  const partial = store();
  partial.restore([saved(at('09:05:10'), 90_000)]);
  partial.applyBook(book(at('13:29:40'), 9990, 10010));
  assert.equal(partial.get(ID)!.ts, at('13:29:40'));
  partial.fillFromMinutes(ID, [minute('13:29:00', 10000, 10050, 10000, 10050)]);
  assert.deepEqual([partial.get(ID)!.last, partial.get(ID)!.volume, partial.get(ID)!.ts], [10050, 90_000, at('13:29:40')]);
});

test('用 1 分 K 補成交價：試撮之後真的成交過，試撮價拿掉；那一根比試撮早的，試撮價留著', () => {
  const s = store();
  s.applyTrade(trade(at('13:20:00'), 10000, 1000, 1000));
  s.applyTrade({ ...trade(at('13:28:05'), 10400, 1000, 1000), trial: true });
  assert.equal(s.get(ID)!.trialPrice, 10400);
  s.fillFromMinutes(ID, [minute('13:24:00', 10000, 10010, 10000, 10010)]);
  assert.deepEqual([s.get(ID)!.last, s.get(ID)!.trialPrice], [10010, 10400]);
  s.fillFromMinutes(ID, [minute('13:29:00', 10350, 10350, 10350, 10350)]);
  assert.deepEqual([s.get(ID)!.last, s.get(ID)!.trialPrice], [10350, undefined]);
});

test('用 1 分 K 補開高低：從第一筆成交當成的開盤價，刷新回來之後就是來源的，更早的 1 分 K 不再換掉它', async () => {
  const s = store([{ type: 'snapshot', v: 0, instrument: ID, source: 'test', ts: at('10:00:00'), tradingDay: DAY, referencePrice: 10000, last: 10100, open: 9950, high: 10100, low: 9940, volume: 5000 }]);
  s.applyTrade(trade(at('10:00:05'), 10100, 1000, 6000));
  assert.equal(await s.refresh(at('10:00:06')), 1);
  s.fillFromMinutes(ID, [minute('09:00:00', 9960, 10000, 9945, 10000)]);
  assert.equal(s.get(ID)!.open, 9950);
});

test('重開後才問到商品清單（只有參考價的那一份比存著的新）：存著的照樣放回來，時間不往回退、參考價用新問到的；已經有成交的不蓋', () => {
  const saved: Snapshot = { type: 'snapshot', v: 0, instrument: ID, source: 'core', ts: at('12:05:00'), tradingDay: DAY, referencePrice: 9000, last: 10100, open: 9950, high: 10300, low: 9900, volume: 5000 };
  const s = store();
  s.reset(DAY, [{ ...day, ts: at('12:15:00') }]);
  s.restore([saved]);
  const snap = s.get(ID)!;
  assert.deepEqual({ ...ohl(snap), ts: snap.ts, reference: snap.referencePrice }, { open: 9950, high: 10300, low: 9900, ts: at('12:15:00'), reference: 10000 });
  // 存著的那一刻之後的成交照樣算。
  s.applyTrade(trade(at('12:14:00'), 10400, 1000, 6000));
  assert.deepEqual({ high: s.get(ID)!.high, last: s.get(ID)!.last }, { high: 10400, last: 10400 });

  const live = store();
  live.applyTrade(trade(at('12:16:00'), 10200, 1000, 7000));
  live.restore([saved]);
  assert.equal(live.get(ID)!.last, 10200);
});

test('來源還沒連上、啟動那一次刷新沒查成：30 秒後再試、查成了就停；一直連不上最多再試 3 次，等下一個時段', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('10:10:00'), onAdapter: (sim) => sim.setSnapshotResult('disconnected') });
  const asks = () => h.adapterCalls.filter((c) => c.kind === 'snapshots').length;
  assert.equal(asks(), 1);
  await h.advance(at('10:10:29')); await h.settle();
  assert.equal(asks(), 1);
  h.sim.setSnapshotResult('ok');
  await h.advance(at('10:10:32')); await h.settle();
  assert.equal(asks(), 2);
  assert.ok(h.core.snapshots.all().some((s) => s.volume > 0), '查成了');
  await h.advance(at('10:20:00'), 5_000_000); await h.settle();
  assert.equal(asks(), 2);
  await h.stop();

  const down = await startHarness({ dir: tempDir(t), start: at('10:10:00'), onAdapter: (sim) => sim.setSnapshotResult('disconnected') });
  await down.advance(at('10:34:00'), 5_000_000); await down.settle();
  assert.equal(down.adapterCalls.filter((c) => c.kind === 'snapshots').length, 4);
  await down.stop();
});
