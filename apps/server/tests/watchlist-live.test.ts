// 自選股第 2 段：即時名額（docs/tasks/watchlist-editing.md 3.3、WL-2-1～WL-2-5 的伺服器那一半）。
// 名額的分法用模擬行情跑整台伺服器（WebSocket 送指令與「正在看哪幾組」），看伺服器向來源訂了哪幾檔；排法與分層另外用純函式與
// 假的轉接器測。代號都是模擬行情的（SIM:A001⋯，虛構）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WATCHLIST_STREAM_LIMIT } from '@istock/model';
import type { Watchlist } from '@istock/model';
import { liveOrder } from '../src/core/watchlist.ts';
import { createSubscriptionManager } from '../src/core/subscriptions.ts';
import { MIGRATIONS, openUserdata, USERDATA_FORMAT, userdataStore } from '../src/storage/userdata-db.ts';
import { closeBeforeRemoving, tempDir } from './harness.ts';
import { startServer, waitUntil, wsConnect } from './server-harness.ts';
import type { TestServer, WsClient } from './server-harness.ts';

const now = () => 1_796_100_000_000_000;
const sym = (n: number) => `SIM:A${String(n).padStart(3, '0')}`;
const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => sym(from + i));

const group = (id: string, live: 'auto' | 'always' | 'snapshot', items: string[]) => ({ id, name: id, position: 0, revision: 0, live, items });

test('3.3 排法：正在看的群組、一直即時的、自動的；只要快照的有人在看也不排；同一檔算最前面那一層', () => {
  const watchlist: Watchlist = {
    format: USERDATA_FORMAT, groupsRevision: 0,
    groups: [
      group('g1', 'auto', [sym(1), sym(2)]),
      group('g2', 'always', [sym(3), sym(1)]),
      group('g3', 'snapshot', [sym(4), sym(5)]),
      group('g4', 'auto', [sym(6), sym(5)]),
    ],
  };
  assert.deepEqual(liveOrder(watchlist, new Set()), {
    instruments: [sym(3), sym(1), sym(2), sym(6), sym(5)],
    tiers: [1, 1, 2, 2, 2],
  });
  assert.deepEqual(liveOrder(watchlist, new Set(['g4'])), {
    instruments: [sym(6), sym(5), sym(3), sym(1), sym(2)],
    tiers: [0, 0, 1, 1, 2],
  });
  // 只要快照的那一組在看也不排；裡面的 A005 因為也在 g4（自動）才排到
  assert.deepEqual(liveOrder(watchlist, new Set(['g3'])).instruments, [sym(3), sym(1), sym(2), sym(6), sym(5)]);
  assert.deepEqual(liveOrder(watchlist, new Set(['g3'])).tiers, [1, 1, 2, 2, 2]);
});

test('3.3 分層：自選股這一類裡層比「最近用過」先看，同一層裡才照最近用過', async () => {
  const active = new Set<string>();
  const m = createSubscriptionManager({
    adapter: {
      async subscribe(instrument, kind) { active.add(`${instrument}|${kind}`); return { ok: true, value: undefined }; },
      async unsubscribe(instrument, kind) { active.delete(`${instrument}|${kind}`); },
    },
    limit: 4, systemNow: (() => { let t = 1_000_000_000; return () => (t += 1_000_000); })(), retentionMicros: 0,
    events: { onStarted() {}, onStopped() {} },
  });
  // 先要自選股，再看 A010：A010 是最近用過的，但它在第 2 層（自動）；第 0 層的 A001～A004 先拿，名額剛好用完
  const order = [...range(1, 4), sym(10), ...range(11, 3)];
  m.setWatchlistOrder(order, [0, 0, 0, 0, 2, 2, 2, 2]);
  m.setDemand('watchlist', 'watchlist', order);
  m.setDemand('d', 'viewing', [sym(10)]);
  m.setDemand('d', 'viewing', []);
  await m.settled();
  assert.deepEqual(range(1, 4).map((id) => m.mode(id)), ['realtime', 'realtime', 'realtime', 'realtime']);
  assert.equal(m.mode(sym(10)), 'snapshot');
  // 第 0 層只剩 A001、A002：第 2 層裡最近看過的 A010 排在群組順序前面的 A011、A012 之前
  const order2 = [...range(1, 2), ...range(11, 3), sym(10)];
  m.setWatchlistOrder(order2, [0, 0, 2, 2, 2, 2]);
  m.setDemand('watchlist', 'watchlist', order2);
  await m.settled();
  assert.deepEqual([sym(1), sym(2), sym(10), sym(11)].map((id) => m.mode(id)), ['realtime', 'realtime', 'realtime', 'realtime']);
  assert.deepEqual([sym(12), sym(13)].map((id) => m.mode(id)), ['snapshot', 'snapshot']);
  assert.equal(m.watchlistQuota(), 4);
  await m.stop();
});

// ---- 整台伺服器 ----

async function open(t: Parameters<typeof startServer>[0], quota: number): Promise<{ s: TestServer; ws: () => Promise<WsClient>; command: (ws: WsClient, command: Record<string, unknown>) => Promise<unknown> }> {
  const s = await startServer(t, { server: { quota }, sim: { subscriptionLimit: quota } });
  const { cookie } = await s.pair();
  let op = 0;
  const ws = async () => {
    const client = await wsConnect(s.port, { headers: { Cookie: cookie } });
    await client.waitFor((m) => m.type === 'hello');
    return client;
  };
  const command = async (client: WsClient, c: Record<string, unknown>) => {
    const opId = `op-${++op}`;
    client.send({ type: 'watchlist.command', opId, command: c });
    const r = await client.waitFor((m) => m.type === 'watchlist.result' && m.opId === opId);
    assert.equal((r.result as { ok: boolean }).ok, true, JSON.stringify(r));
    return r.result;
  };
  return { s, ws, command };
}

/** 三組各 10 檔：g1 是 A001～A010、g2 是 A011～A020、g3 是 A021～A030。 */
async function threeGroups(ws: WsClient, command: (ws: WsClient, c: Record<string, unknown>) => Promise<unknown>) {
  for (const [g, from] of [['g1', 1], ['g2', 11], ['g3', 21]] as const) {
    await command(ws, { op: 'createGroup', groupId: g, name: g });
    for (const id of range(from, 10)) await command(ws, { op: 'add', groupId: g, instrument: id });
  }
}

const realtime = (s: TestServer, ids: string[]) => ids.filter((id) => s.core.mode(id) === 'realtime').length;
const trades = (s: TestServer) => new Set(s.core.subscriptions.units().filter((u) => u.kind === 'trade' && !u.retained).map((u) => u.instrument));

test('WL-2-1 名額 20、三組各 10 檔：看第三組時第三組全部即時；回到第一組後第一組全部即時；只要快照的組不佔名額', async (t) => {
  const { s, ws: connect, command } = await open(t, 20);
  const ws = await connect();
  await threeGroups(ws, command);
  await s.settle();
  // 沒人在看：照群組的順序，前兩組拿到
  assert.equal(realtime(s, range(1, 20)), 20);
  assert.equal(realtime(s, range(21, 10)), 0);

  ws.send({ type: 'watchlist.viewing', groups: ['g3'] });
  await waitUntil(async () => { await s.settle(); return realtime(s, range(21, 10)) === 10; }, '第三組全部即時');
  assert.equal(realtime(s, range(1, 10)), 10, '剩下的 10 個照群組的順序給第一組');
  assert.equal(realtime(s, range(11, 10)), 0);
  assert.ok(trades(s).size <= 20, `向來源訂的不超過名額：${trades(s).size}`);
  // 群組設定的狀態：每一組有幾檔不是即時（下一次 tick 推）
  await s.advance(1000);
  await ws.waitFor((m) => m.type === 'watchlist.live' && JSON.stringify(m.notRealtime) === JSON.stringify({ g1: 0, g2: 10, g3: 0 }));

  ws.send({ type: 'watchlist.viewing', groups: ['g1'] });
  await waitUntil(async () => { await s.settle(); return realtime(s, range(1, 20)) === 20; }, '回到第一組：第一、二組即時');
  assert.equal(realtime(s, range(21, 10)), 0);

  // 第一組設成只要快照：不佔名額，就算正在看它
  await command(ws, { op: 'setLive', groupId: 'g1', live: 'snapshot' });
  await waitUntil(async () => { await s.settle(); return realtime(s, range(11, 20)) === 20; }, '第二、三組即時');
  assert.equal(realtime(s, range(1, 10)), 0);
  assert.ok(range(1, 10).every((id) => s.core.mode(id) === undefined), '只要快照的不向來源要');
  await s.advance(1000);
  await ws.waitFor((m) => m.type === 'watchlist.live' && JSON.stringify(m.notRealtime) === JSON.stringify({ g2: 0, g3: 0 }), 5000);
  // 新連上的裝置馬上拿到現在的狀態
  const late = await connect();
  assert.deepEqual((await late.waitFor((m) => m.type === 'watchlist.live')).notRealtime, { g2: 0, g3: 0 });
  late.close();
  ws.close();
});

test('WL-2-2 兩台裝置各看不同的組：兩組都排在「正在看」；一台斷線就不算', async (t) => {
  const { s, ws: connect, command } = await open(t, 20);
  const a = await connect();
  const b = await connect();
  await threeGroups(a, command);
  // 第三組設成一直即時：排在正在看的後面
  await command(a, { op: 'setLive', groupId: 'g3', live: 'always' });
  a.send({ type: 'watchlist.viewing', groups: ['g1'] });
  b.send({ type: 'watchlist.viewing', groups: ['g2'] });
  await waitUntil(async () => { await s.settle(); return realtime(s, range(1, 20)) === 20; }, '第一、二組即時');
  assert.equal(realtime(s, range(21, 10)), 0, '一直即時的排在兩組正在看的後面');
  b.close();
  await waitUntil(async () => { await s.settle(); return realtime(s, range(21, 10)) === 10; }, 'b 斷線之後第三組（一直即時）拿到');
  assert.equal(realtime(s, range(1, 10)), 10);
  a.close();
});

test('協定：用 watchlist 的用途訂的時候先送那幾檔現在的 mode；連上時送名額與每組的狀態；名額變了推過來', async (t) => {
  const { s, ws: connect, command } = await open(t, 20);
  const ws = await connect();
  assert.deepEqual(await ws.waitFor((m) => m.type === 'watchlist.quota'), { type: 'watchlist.quota', quota: 20 });
  assert.deepEqual(await ws.waitFor((m) => m.type === 'watchlist.live'), { type: 'watchlist.live', notRealtime: {} });
  await threeGroups(ws, command);
  await s.settle();
  ws.send({ type: 'subscribe', purpose: 'watchlist', instruments: [sym(1), sym(25), sym(35)] });
  // A035 沒人要過，只有訂的時候送的那一則；它照順序排在 A001、A025 後面
  await ws.waitFor((m) => m.type === 'mode' && m.instrument === sym(35));
  const last = (id: string) => ws.messages.filter((m) => m.type === 'mode' && m.instrument === id).at(-1)?.mode;
  assert.deepEqual([last(sym(1)), last(sym(25)), last(sym(35))], ['realtime', 'snapshot', 'none']);
  // 看一檔個股（成交加五檔佔 2 個）：自選股的名額少 2
  ws.send({ type: 'subscribe', purpose: 'viewing', instruments: [sym(35)] });
  await ws.waitFor((m) => m.type === 'watchlist.quota' && m.quota === 18);
  ws.close();
});

test('協定：watchlist.viewing 的格式不對回 badMessage；watchlist 的用途一條連線最多 1000 檔（一則最多 200 檔）', async (t) => {
  const { ws: connect } = await open(t, 20);
  const ws = await connect();
  ws.send({ type: 'watchlist.viewing', groups: 'g1' });
  assert.equal((await ws.waitFor((m) => m.type === 'error')).code, 'badMessage');
  ws.messages.length = 0;
  ws.send({ type: 'watchlist.viewing', groups: Array.from({ length: 51 }, (_, i) => `g${i}`) });
  assert.equal((await ws.waitFor((m) => m.type === 'error')).code, 'badMessage', '超過 50 組');
  ws.close();

  // 1000 檔要有 1000 檔的商品：模擬行情開 1001 檔
  const s2 = await startServer(t, { sim: { instruments: 1001 } });
  const { cookie } = await s2.pair();
  const big = await wsConnect(s2.port, { headers: { Cookie: cookie } });
  await big.waitFor((m) => m.type === 'hello');
  const all = Array.from({ length: 1001 }, (_, i) => `SIM:${i < 999 ? `A${String(i + 1).padStart(3, '0')}` : `B${String(i - 998).padStart(3, '0')}`}`);
  for (let i = 0; i < WATCHLIST_STREAM_LIMIT; i += 200) big.send({ type: 'subscribe', purpose: 'watchlist', instruments: all.slice(i, i + 200) });
  await big.waitFor((m) => m.type === 'mode' && m.instrument === all[999]);
  assert.equal(big.messages.filter((m) => m.type === 'error').length, 0, '1000 檔收下');
  big.send({ type: 'subscribe', purpose: 'watchlist', instruments: [all[1000]] });
  assert.equal((await big.waitFor((m) => m.type === 'error')).code, 'tooMany');
  big.send({ type: 'subscribe', purpose: 'watchlist', instruments: all.slice(0, 201) });
  assert.equal((await big.waitFor((m) => m.type === 'error' && m !== big.messages.find((x) => x.type === 'error'))).code, 'badMessage', '一則超過 200 檔');
  big.close();
});

test('setLive：存在使用者資料、推給每一台；不加群組的 revision；同一個 op_id 不重做；不認得的群組與值被拒絕', async (t) => {
  const dir = tempDir(t);
  const { db } = await openUserdata(join(dir, 'userdata.sqlite'), { now });
  closeBeforeRemoving(dir, async () => db.close());
  const store = userdataStore(db);
  const apply = (opId: string, command: Record<string, unknown>) => store.apply({ opId, deviceId: 'dev-1', command: command as never }, now()).result;
  assert.equal(apply('c1', { op: 'createGroup', groupId: 'g1', name: '觀察' }).ok, true);
  assert.equal(apply('a1', { op: 'add', groupId: 'g1', instrument: sym(1) }).ok, true);
  const before = store.getWatchlist().groups[0]!;
  assert.equal(before.live, 'auto', '新的群組是自動');
  const set = apply('l1', { op: 'setLive', groupId: 'g1', live: 'always' });
  assert.deepEqual(set, { ok: true, changedGroups: ['g1'], deletedGroups: [], groupsRevision: 1 });
  const after = store.getWatchlist().groups[0]!;
  assert.deepEqual(after, { ...before, live: 'always' }, 'revision 不變、股票不變');
  assert.deepEqual(store.changeFor(set as never).groups, [after], '推給裝置的是整個群組（帶 live）');
  assert.deepEqual(apply('l2', { op: 'setLive', groupId: 'g1', live: 'always' }), { ok: true, changedGroups: [], deletedGroups: [], groupsRevision: 1 }, '一樣的值：什麼都不改、不推');
  assert.deepEqual(apply('l1', { op: 'setLive', groupId: 'g1', live: 'snapshot' }), set, '同一個 op_id 回原本的結果');
  assert.equal(store.getWatchlist().groups[0]!.live, 'always');
  assert.deepEqual(apply('l3', { op: 'setLive', groupId: 'nope', live: 'snapshot' }), { ok: false, code: 'unknownGroup' });
  assert.deepEqual(apply('l4', { op: 'setLive', groupId: 'g1', live: 'sometimes' }), { ok: false, code: 'badCommand' });
  assert.deepEqual(apply('l5', { op: 'setLive', groupId: 'g1' }), { ok: false, code: 'badCommand' });
  // 另一台拿著設定之前的 revision 改名：照樣做得成（即時設定不擋別的指令）
  assert.equal(apply('r1', { op: 'renameGroup', groupId: 'g1', revision: before.revision, name: '觀察二' }).ok, true);
});

test('WL-2-5 第 4 版的使用者資料升到第 5 版：升級前有備份，每一組都是自動，自選股的內容、順序與版本都不變', async (t) => {
  const dir = tempDir(t);
  const path = join(dir, 'userdata.sqlite');
  const v4 = await openUserdata(path, { now, migrations: MIGRATIONS.slice(0, 4) });
  v4.db.exec("INSERT INTO watchlist_group (id, name, position, revision, updated_at) VALUES ('g1', '電子', 0, 7, 0), ('g2', '🚀 觀察', 1, 2, 0)");
  v4.db.exec(`INSERT INTO watchlist_item (group_id, instrument, position) VALUES ('g1', '${sym(3)}', 0), ('g1', '${sym(1)}', 1), ('g2', '${sym(2)}', 0)`);
  v4.db.exec("UPDATE meta SET value = '5' WHERE key = 'groups_revision'");
  v4.db.close();
  const opened = await openUserdata(path, { now });
  closeBeforeRemoving(dir, async () => opened.db.close());
  assert.equal(USERDATA_FORMAT, 5);
  assert.equal(opened.upgradedFrom, 4);
  assert.ok(opened.backupPath && existsSync(opened.backupPath));
  assert.deepEqual(userdataStore(opened.db).getWatchlist(), {
    format: 5, groupsRevision: 5,
    groups: [
      { id: 'g1', name: '電子', position: 0, revision: 7, live: 'auto', items: [sym(3), sym(1)] },
      { id: 'g2', name: '🚀 觀察', position: 1, revision: 2, live: 'auto', items: [sym(2)] },
    ],
  });
  const backup = new DatabaseSync(opened.backupPath, { readOnly: true });
  assert.equal((backup.prepare("SELECT value FROM meta WHERE key = 'format'").get() as { value: string }).value, '4', '備份是第 4 版');
  backup.close();
});
