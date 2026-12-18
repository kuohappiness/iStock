// 裝置上的線接上主程式（畫線第 4 段，modules/drawing/src/sync.ts）：照第 2 段的約定接通道的事件、整份拿不到時再拿、兩個分頁只讓一頁寫存檔。
// 通道、資料庫、Web Locks 都換成假的。代號、文字都是自編的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Drawing, DrawingChannel, DrawingChannelEvents, DrawingCommandMessage, DrawingsResponse } from '@istock/sdk';
import { sharedStore } from '../src/sync.ts';
import { syncPerf } from '../src/perf.ts';
import type { DrawingDatabase } from '../src/store/idb.ts';
import type { SavedDrawings } from '../src/store/store.ts';

const T0 = Date.UTC(2026, 2, 2, 2) * 1000;
const line = (id: string): Drawing => ({
  type: 'annotation', v: 0, id, instrument: 'SIM:9101', kind: 'hline', basis: 'raw', points: [{ t: T0, p: 10000 }],
  style: { color: 'c1', width: 1, dash: 'solid' }, intervals: 'all', locked: false, hidden: false, revision: 0, updatedAt: T0,
} as Drawing);

function channel(storageName: string | undefined = undefined) {
  const listeners = new Set<DrawingChannelEvents>();
  const c = {
    storageName,
    open: false,
    sent: [] as DrawingCommandMessage[],
    fetches: 0,
    fail: 0,
    snapshot: { epoch: 'e1', revision: 0, drawings: [] } as DrawingsResponse,
    send(m: DrawingCommandMessage) { if (!c.open) return false; c.sent.push(structuredClone(m)); return true; },
    async fetchAll() { c.fetches++; if (c.fail > 0) { c.fail--; throw new Error('連不上'); } return structuredClone(c.snapshot); },
    fetchDeleted: async () => ({ drawings: [] }),
    listen(events: DrawingChannelEvents) { listeners.add(events); return () => { listeners.delete(events); }; },
    connect() { c.open = true; for (const l of [...listeners]) l.open(); },
    drop() { c.open = false; for (const l of [...listeners]) l.close(); },
    listeners,
  };
  return c;
}
const asChannel = (c: ReturnType<typeof channel>) => c as unknown as DrawingChannel;
const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const order = (sent: readonly DrawingCommandMessage[]) => sent.map((m) => ('drawing' in m.command ? m.command.drawing.id : m.command.id));

function database() {
  const db = { saved: undefined as SavedDrawings | undefined, saves: 0, closed: false };
  const api: DrawingDatabase = {
    load: async () => structuredClone(db.saved),
    save: async (s) => { db.saves++; db.saved = structuredClone(s); },
    close: () => { db.closed = true; },
  };
  return { db, api };
}

/** 假的 Web Locks：同一個名稱同一時間只給一個；放掉時給下一個等的。 */
function locks() {
  const held = new Map<string, { release: () => void }>();
  const waiting = new Map<string, (() => void)[]>();
  const grant = (name: string, cb: (lock: unknown) => unknown) => {
    let release!: () => void;
    const done = new Promise<void>((resolve) => { release = resolve; });
    held.set(name, { release });
    void Promise.resolve(cb({ name })).then(() => undefined);
    void done.then(() => {
      held.delete(name);
      const next = waiting.get(name)?.shift();
      next?.();
    });
  };
  const manager = {
    request(name: string, a: unknown, b?: unknown) {
      const options = (typeof a === 'function' ? {} : a) as { ifAvailable?: boolean };
      const cb = (typeof a === 'function' ? a : b) as (lock: unknown) => unknown;
      if (!held.has(name)) { grant(name, cb); return Promise.resolve(); }
      if (options.ifAvailable) { void Promise.resolve(cb(null)); return Promise.resolve(); }
      const list = waiting.get(name) ?? [];
      list.push(() => grant(name, cb));
      waiting.set(name, list);
      return Promise.resolve();
    },
    /** 另一個分頁關掉：放掉它拿著的鎖。 */
    closeTab: (name: string) => held.get(name)?.release(),
  };
  return manager;
}

test('連著時一開就 connected()：先送沒結果的、再拿整份；斷線叫 disconnected()，之後新下的排在沒結果的後面', async () => {
  const c = channel();
  c.open = true;
  c.snapshot = { epoch: 'e1', revision: 1, drawings: [{ ...line('server-01'), revision: 1 }] };
  const { store, close } = await sharedStore(asChannel(c), { locks: undefined });
  await settle();
  assert.deepEqual(store.list('SIM:9101').map((d) => d.id), ['server-01']);
  store.create(line('first-001'));            // 送出去了，結果沒回來
  c.drop();
  store.create(line('second-01'));            // 斷線時新下的
  c.connect();                                // 主程式在連線能送的同一個同步區段裡叫 open
  assert.deepEqual(order(c.sent), ['first-001', 'first-001', 'second-01'], 'open 同步重送，順序照畫的');
  // 推來的結果與變動交給 store
  for (const l of c.listeners) l.change({ revision: 2, drawings: [{ ...line('other-001'), revision: 1 }], deleted: [] });
  assert.ok(store.get('other-001'));
  // 斷線之後、新的連線已經能送但 open 還沒叫到之前新下的：也只排隊（disconnected() 的作用），open 時排在沒結果的後面
  c.sent.length = 0;
  store.create(line('third-001'));            // 送出去了，結果沒回來
  c.drop();
  c.open = true;
  store.create(line('fourth-01'));
  assert.deepEqual(order(c.sent), ['third-001'], 'open 之前不插隊');
  c.connect();
  assert.deepEqual(order(c.sent), ['third-001', 'first-001', 'second-01', 'third-001', 'fourth-01'], '沒結果的照畫的順序全部重送，新下的在最後');
  close();
});

test('整份拿不到時：還連著就隔一段時間再拿（加倍）；斷線就停，下次連上重來', async () => {
  const c = channel();
  c.fail = 2;
  c.snapshot = { epoch: 'e1', revision: 3, drawings: [{ ...line('server-02'), revision: 3 }] };
  const { store, close } = await sharedStore(asChannel(c), { locks: undefined, refreshMs: 10 });
  c.connect();
  await settle(5);
  assert.equal(c.fetches, 1);
  assert.equal(store.list('SIM:9101').length, 0);
  await settle(60);
  assert.equal(c.fetches, 3, '10 毫秒、20 毫秒後各再拿一次');
  assert.deepEqual(store.list('SIM:9101').map((d) => d.id), ['server-02']);
  // 斷線：不再拿
  c.fail = 5;
  c.drop();
  c.open = true; // 只是讓 fetch 失敗；沒有 open 事件，不該自己開始拿
  await settle(50);
  assert.equal(c.fetches, 3);
  c.open = false;
  close();
});

test('存在裝置上：名稱照主程式給的；沒有名稱（還沒配對）只放記憶體', async () => {
  const names: string[] = [];
  const { api, db } = database();
  const c = channel('istock-cache-drawings-dev-test-01');
  const { store, close } = await sharedStore(asChannel(c), { locks: undefined, openDatabase: async (name) => { names.push(name); return api; } });
  store.create(line('saved-001'));
  await settle();
  assert.deepEqual(names, ['istock-cache-drawings-dev-test-01']);
  assert.equal(db.saved?.pending.length, 1);
  close();
  assert.equal(db.closed, true);
  const none = channel(undefined);
  let opened = 0;
  const other = await sharedStore(asChannel(none), { locks: undefined, openDatabase: async () => { opened++; return api; } });
  other.store.create(line('memory-01'));
  assert.equal(opened, 0);
  other.close();
});

test('backlog 兩個分頁：拿不到存檔的鎖的那一頁先只放記憶體；另一頁關了才接過來、存、再送', async () => {
  const lock = locks();
  const shared = database();
  const name = 'istock-cache-drawings-dev-test-02';
  const tabA = channel(name);
  const a = await sharedStore(asChannel(tabA), { locks: lock as unknown as LockManager, openDatabase: async () => shared.api });
  a.store.create(line('from-tab-a'));          // A 頁離線畫了一條
  await settle();
  const tabB = channel(name);
  const b = await sharedStore(asChannel(tabB), { locks: lock as unknown as LockManager, openDatabase: async () => shared.api });
  b.store.create(line('from-tab-b'));          // B 頁也離線畫一條：先只放記憶體
  await settle();
  assert.deepEqual(shared.db.saved?.pending.map((p) => p.opId.length > 0 && ('drawing' in p.command ? p.command.drawing.id : '')), ['from-tab-a'], 'B 頁沒蓋掉 A 頁存的');
  tabB.open = true;
  lock.closeTab(`${name}/store`);              // A 頁關了
  await settle(10);
  assert.deepEqual(shared.db.saved?.pending.map((p) => ('drawing' in p.command ? p.command.drawing.id : '')).sort(), ['from-tab-a', 'from-tab-b'], 'B 頁接過來、一起存');
  assert.deepEqual(order(tabB.sent).sort(), ['from-tab-a', 'from-tab-b'], '連著就送');
  a.close();
  b.close();
});

test('整份一直拿不到：每次隔的時間加倍，到上限就不再加', async () => {
  const doubling = channel();
  doubling.fail = 100;
  const a = await sharedStore(asChannel(doubling), { locks: undefined, refreshMs: 100 });
  doubling.connect();
  await settle(800);
  a.close();
  // 0、100、300、700 毫秒（隔 100、200、400，下一次 1,500）；不加倍的話是 8 次。前後都留 100 毫秒，慢的機器也不會錯
  assert.equal(doubling.fetches, 4, `加倍：${doubling.fetches}`);
  const capped = channel();
  capped.fail = 100;
  const b = await sharedStore(asChannel(capped), { locks: undefined, refreshMs: 100, refreshMaxMs: 200 });
  capped.connect();
  await settle(800);
  b.close();
  // 0、100、300、500、700 毫秒（隔 100、200、200、200，下一次 900）
  assert.equal(capped.fetches, 5, `上限：${capped.fetches}`);
});

test('量同步（第 7 段）：別台改的線推來時記「伺服器的時鐘 − 存好的時間」，自己剛改的那條推回來不算；自己送的指令記到回覆的來回', async () => {
  syncPerf.received.length = 0;
  syncPerf.acked.length = 0;
  const c = channel();
  c.open = true;
  let serverNow = T0 + 1_000_000;
  const { store, close } = await sharedStore(asChannel(c), { locks: undefined, serverNow: () => serverNow });
  await settle();
  // 別台改的：伺服器 T0 存好，這台在伺服器時鐘 T0 + 0.25 秒收到
  serverNow = T0 + 250_000;
  for (const l of c.listeners) l.change({ revision: 1, drawings: [{ ...line('other-001'), revision: 1, updatedAt: T0 }], deleted: [] });
  assert.deepEqual(syncPerf.received, [250]);
  // 自己畫的：送出去、回覆、推回來
  store.create(line('mine-0001'));
  const sent = c.sent.at(-1)!;
  await settle(20);
  for (const l of c.listeners) l.result(sent.opId, { ok: true, id: 'mine-0001', revision: 2, lineRevision: 1, deleted: false, drawing: { ...line('mine-0001'), revision: 1 } });
  for (const l of c.listeners) l.change({ revision: 2, drawings: [{ ...line('mine-0001'), revision: 1, updatedAt: T0 }], deleted: [] });
  assert.deepEqual(syncPerf.received, [250], '自己剛改的不算別台的');
  assert.equal(syncPerf.acked.length, 1);
  assert.ok(syncPerf.acked[0]! >= 15, `來回 ${syncPerf.acked[0]} 毫秒`);
  // 同一個回覆再來一次（重連重送）：不重複記
  for (const l of c.listeners) l.result(sent.opId, { ok: true, id: 'mine-0001', revision: 2, lineRevision: 1, deleted: false });
  assert.equal(syncPerf.acked.length, 1);
  // 被拒絕的（不會推回來）：之後別台改同一條，照樣算別台的
  store.create(line('rejected1'));
  for (const l of c.listeners) l.result(c.sent.at(-1)!.opId, { ok: false, code: 'tooManyDrawings' });
  for (const l of c.listeners) l.change({ revision: 3, drawings: [{ ...line('rejected1'), revision: 1, updatedAt: T0 }], deleted: [] });
  assert.deepEqual(syncPerf.received, [250, 250], '被拒絕的那條，別台改的照算');
  // 自己刪的（推回來的是刪除，沒有線）：之後別台救回，照樣算別台的
  store.remove('mine-0001');
  for (const l of c.listeners) l.change({ revision: 4, drawings: [], deleted: [{ id: 'mine-0001', instrument: 'SIM:9101', revision: 2 }] });
  for (const l of c.listeners) l.change({ revision: 5, drawings: [{ ...line('mine-0001'), revision: 3, updatedAt: T0 }], deleted: [] });
  assert.deepEqual(syncPerf.received, [250, 250, 250], '自己刪的那條，別台救回照算');
  close();
});
