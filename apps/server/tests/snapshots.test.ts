// 全市場快照（docs/tasks/skeleton.md 3a 第 4 點）：即時的成交與五檔怎麼更新快照、刷新回來的舊資料不蓋掉即時的、推給裝置每秒最多 4 次。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Book, InstrumentDay, Snapshot, Trade } from '@istock/sdk';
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
