// userdata.sqlite 第 2 版（骨架第 4 段）：設定、使用者標記的休市日、推播訂閱，加上 backlog 技術債的三個邊角
// （落單的代理字元、空字串的格式值、唯讀的連線留下的空檔），以及送給裝置的 K 線歷史在背景執行緒直接編成二進位。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { decodeBars } from '@istock/model';
import type { Bar } from '@istock/model';
import { FormatTooNewError } from '../src/storage/format.ts';
import { MIGRATIONS, openUserdata, USERDATA_FORMAT, userdataStore } from '../src/storage/userdata-db.ts';
import { at, closeBeforeRemoving, DAY, openTestStorage, tempDir } from './harness.ts';

const now = () => 1_796_100_000_000_000;
const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const device = (id: string) => ({ id, label: 'iOS Safari', keyHash: createHash('sha256').update(id).digest(), createdAt: now() });
const sub = (deviceId: string, n: number) => ({ deviceId, endpoint: `https://web.push.apple.com/sub-${n}`, p256dh: `p${n}`, auth: `a${n}`, createdAt: now() + n });

test('第 2 版起：格式版本至少是 2（第 3 版的測試在 alerts.test.ts）', () => {
  assert.ok(USERDATA_FORMAT >= 2);
});

test('第 1 版的檔升到第 2 版：升級前有備份，自選股與裝置都還在，新的表格可以用', async (t) => {
  const dir = tempDir(t);
  const path = join(dir, 'userdata.sqlite');
  // 只用第 1 版的升級做出一個第 1 版的檔。
  const v1 = await openUserdata(path, { now, migrations: MIGRATIONS.slice(0, 1) });
  v1.db.exec("INSERT INTO watchlist_group (id, name, position, revision, updated_at) VALUES ('g1', '電子股', 0, 0, 0)");
  v1.db.prepare('INSERT INTO device (id, label, key_hash, created_at) VALUES (?, ?, ?, ?)').run('d1', 'iOS Safari', Buffer.alloc(32, 1), now());
  v1.db.close();

  const opened = await openUserdata(path, { now });
  closeBeforeRemoving(dir, async () => opened.db.close());
  assert.equal(opened.upgradedFrom, 1);
  assert.ok(opened.backupPath && existsSync(opened.backupPath));
  const store = userdataStore(opened.db);
  assert.deepEqual(store.getWatchlist().groups.map((g) => g.name), ['電子股']);
  assert.deepEqual(store.listDevices().map((d) => d.id), ['d1']);
  store.setSetting('private_host', 'host.example.test', now());
  assert.equal(store.getSetting('private_host'), 'host.example.test');
});

test('設定：存、改、刪；休市日：重複標記不改原本的時間', async (t) => {
  const dir = tempDir(t);
  const { db } = await openUserdata(join(dir, 'userdata.sqlite'), { now });
  closeBeforeRemoving(dir, async () => db.close());
  const store = userdataStore(db);
  assert.equal(store.getSetting('private_host'), undefined);
  store.setSetting('private_host', 'a.example.test', now());
  store.setSetting('private_host', 'b.example.test', now());
  assert.equal(store.getSetting('private_host'), 'b.example.test');
  store.setSetting('private_host', undefined, now());
  assert.equal(store.getSetting('private_host'), undefined);

  store.markClosed([{ venue: 'TWSE', tradingDay: '2026-12-02', markedAt: 5 }]);
  store.markClosed([{ venue: 'TWSE', tradingDay: '2026-12-02', markedAt: 9 }]);
  store.markClosed([{ venue: 'SIM', tradingDay: '2026-12-01', markedAt: 7 }]);
  assert.deepEqual(store.closedDays(), [
    { venue: 'SIM', tradingDay: '2026-12-01', markedAt: 7 },
    { venue: 'TWSE', tradingDay: '2026-12-02', markedAt: 5 },
  ]);
  // 取消只刪那個市場的那一天：同一天別的市場、同一個市場別的日子都留著（R2-N2）。
  store.markClosed([{ venue: 'SIM', tradingDay: '2026-12-02', markedAt: 8 }]);
  store.markClosed([{ venue: 'TWSE', tradingDay: '2026-12-03', markedAt: 8 }]);
  assert.equal(store.unmarkClosed(['TWSE'], '2026-12-02'), true);
  assert.equal(store.unmarkClosed(['TWSE'], '2026-12-02'), false);
  // 幾個市場一起：有一個存不進去就都不改
  const before = store.closedDays();
  assert.throws(() => store.markClosed([{ venue: 'TWSE', tradingDay: '2026-12-04', markedAt: 8 }, { venue: Symbol('test') as never, tradingDay: '2026-12-04', markedAt: 8 }]));
  assert.throws(() => store.unmarkClosed(['TWSE', Symbol('test') as never], '2026-12-03'));
  assert.deepEqual(store.closedDays(), before);
  assert.deepEqual(store.closedDays(), [
    { venue: 'SIM', tradingDay: '2026-12-01', markedAt: 7 },
    { venue: 'SIM', tradingDay: '2026-12-02', markedAt: 8 },
    { venue: 'TWSE', tradingDay: '2026-12-03', markedAt: 8 },
  ]);
});

test('推播訂閱：撤銷裝置時同一個交易刪掉；全部撤銷每一台都刪；撤銷了的裝置不能再存', async (t) => {
  const dir = tempDir(t);
  const { db } = await openUserdata(join(dir, 'userdata.sqlite'), { now });
  closeBeforeRemoving(dir, async () => db.close());
  const store = userdataStore(db);
  for (const id of ['d1', 'd2', 'd3']) store.addDevice(device(id));
  assert.equal(store.savePushSubscription(sub('d1', 1)), true);
  assert.equal(store.savePushSubscription(sub('d2', 2)), true);
  assert.equal(store.savePushSubscription(sub('d3', 3)), true);
  assert.equal(store.savePushSubscription(sub('nobody', 4)), false);

  assert.equal(store.revokeDevice('d1', now()), true);
  assert.deepEqual(store.pushSubscriptions().map((s) => s.deviceId), ['d2', 'd3']);
  assert.equal(store.savePushSubscription(sub('d1', 5)), false, '撤銷了的裝置');
  assert.deepEqual(store.pushSubscriptions('d1'), []);

  assert.deepEqual(store.revokeAllDevices(now() + 1).sort(), ['d2', 'd3']);
  assert.deepEqual(store.pushSubscriptions(), []);
  assert.ok(store.listDevices().every((d) => d.revokedAt !== undefined));
  assert.equal(store.listDevices().find((d) => d.id === 'd1')!.revokedAt, now(), '先撤銷的那台不改原本的時間');
});

test('推播訂閱：同一個端點再存一次就換成新的那台與鑰匙；刪掉一個', async (t) => {
  const dir = tempDir(t);
  const { db } = await openUserdata(join(dir, 'userdata.sqlite'), { now });
  closeBeforeRemoving(dir, async () => db.close());
  const store = userdataStore(db);
  store.addDevice(device('d1'));
  store.addDevice(device('d2'));
  store.savePushSubscription(sub('d1', 1));
  store.savePushSubscription({ ...sub('d2', 1), p256dh: 'new' });
  assert.deepEqual(store.pushSubscriptions().map((s) => [s.deviceId, s.p256dh]), [['d2', 'new']]);
  assert.equal(store.deletePushSubscription(sub('d2', 1).endpoint), true);
  assert.equal(store.deletePushSubscription(sub('d2', 1).endpoint), false);
});

test('技術債：群組名稱有落單的代理字元就拒絕，什麼都沒改', async (t) => {
  const dir = tempDir(t);
  const { db } = await openUserdata(join(dir, 'userdata.sqlite'), { now });
  closeBeforeRemoving(dir, async () => db.close());
  const store = userdataStore(db);
  const lone = `觀察${String.fromCharCode(0xd83d)}`;
  const result = store.apply({ opId: 'op1', deviceId: 'd1', command: { op: 'createGroup', groupId: 'g1', name: lone } }, now());
  assert.deepEqual(result.result, { ok: false, code: 'badName' });
  assert.deepEqual(store.getWatchlist().groups, []);
  // 完整的表情符號（一對代理字元）照常可以。
  const ok = store.apply({ opId: 'op2', deviceId: 'd1', command: { op: 'createGroup', groupId: 'g1', name: '🚀 觀察' } }, now());
  assert.equal(ok.result.ok, true);
});

test('技術債：格式值是空字串、空白或小數時看不懂，拒絕啟動，原本的檔不變', async (t) => {
  for (const value of ['', ' ', '1.5', '-1', 'abc']) {
    const dir = tempDir(t);
    const path = join(dir, 'userdata.sqlite');
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare("INSERT INTO meta (key, value) VALUES ('format', ?)").run(value);
    db.close();
    const hash = sha256(path);
    await assert.rejects(openUserdata(path, { now }), /格式版本看不懂/, JSON.stringify(value));
    assert.equal(sha256(path), hash);
    assert.equal(existsSync(join(dir, 'backups')), false, '沒有當成第 0 版去升級');
  }
});

test('技術債：格式比程式新而拒絕啟動時，旁邊沒有留下空的 -wal、-shm', async (t) => {
  const dir = tempDir(t);
  const path = join(dir, 'userdata.sqlite');
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('format', '99');");
  db.close();
  assert.deepEqual(readdirSync(dir).sort(), ['userdata.sqlite']);
  await assert.rejects(openUserdata(path, { now }), FormatTooNewError);
  assert.deepEqual(readdirSync(dir).sort(), ['userdata.sqlite']);
});

test('儲存：新加的設定、休市日、推播訂閱經過背景執行緒，重開之後還在', async (t) => {
  const dir = tempDir(t);
  let storage = await openTestStorage({ dir });
  await storage.addDevice(device('d1'));
  await storage.setSetting('private_host', 'a.example.test');
  await storage.markClosed([{ venue: 'SIM', tradingDay: DAY, markedAt: now() }]);
  assert.equal(await storage.savePushSubscription(sub('d1', 1)), true);
  await storage.touchDevice('d1', now() + 10);
  await storage.close();
  storage = await openTestStorage({ dir });
  assert.equal(await storage.getSetting('private_host'), 'a.example.test');
  assert.deepEqual(await storage.closedDays(), [{ venue: 'SIM', tradingDay: DAY, markedAt: now() }]);
  assert.deepEqual((await storage.pushSubscriptions('d1')).map((s) => s.endpoint), [sub('d1', 1).endpoint]);
  assert.equal((await storage.listDevices())[0]!.lastSeenAt, now() + 10);
  assert.deepEqual(await storage.revokeAllDevices(now() + 20), ['d1']);
  assert.deepEqual(await storage.pushSubscriptions(), []);
});

const ID = 'SIM:A001';
const minuteBar = (i: number): Bar => ({
  type: 'bar', v: 0, instrument: ID, source: 'core', ts: at('09:00:00') + i * 60_000_000 + 59_000_000, interval: '1m',
  start: at('09:00:00') + i * 60_000_000, tradingDay: DAY, open: 100 + i, high: 110 + i, low: 90 + i, close: 105 + i, volume: 1000 + i, turnover: 100_000 + i, final: true,
});
const query = { instrument: ID, interval: '1m' as const, from: 0, to: Number.MAX_SAFE_INTEGER };

test('技術債 S9：送給裝置的 K 線歷史在背景執行緒編成二進位，解回來和一般讀取一樣；超過上限照樣標 truncated', async (t) => {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir, readChunkRows: 100, readMaxRows: 250 });
  storage.enqueueBars(Array.from({ length: 300 }, (_, i) => ({ table: 'bar' as const, bar: minuteBar(i) })));
  await storage.flush();
  const plain = await storage.readBars(query);
  const encoded = await storage.readBarsEncoded(query);
  assert.equal(encoded.truncated, true);
  assert.equal(encoded.rows, 250);
  assert.ok(encoded.bytes);
  const strip = (bars: readonly Bar[]) => bars.map(({ recvTs: _r, seq: _s, ...rest }) => rest);
  assert.deepEqual(strip(decodeBars(encoded.bytes)), strip(plain.bars));
  assert.equal(decodeBars(encoded.bytes)[249]!.open, 349);
});

test('技術債 S9：一開始就取消的讀取沒有結果，連線放掉', async (t) => {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir });
  storage.enqueueBars([{ table: 'bar', bar: minuteBar(0) }]);
  await storage.flush();
  const controller = new AbortController();
  controller.abort();
  const result = await storage.readBarsEncoded(query, { signal: controller.signal });
  assert.equal(result.cancelled, true);
  assert.equal(result.bytes, undefined);
  assert.equal(storage.readerConnections, 0);
});
