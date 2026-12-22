// 畫線第 2 段：伺服器存線與同步（docs/tasks/drawing.md 第 2 段，DR-2-1、DR-2-2、DR-2-3、DR-2-5～DR-2-8；DR-2-4 在 drawings-sync.test.ts）。
// 代號都是自編的 SIM:91xx，線的文字也是自編的；時間用固定的假時鐘。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Drawing } from '@istock/model/drawing';
import type { DrawingChange, DrawingCommand, DrawingResult, DrawingsResponse } from '@istock/model';
import { DRAWING_EXAMPLES } from '../../../packages/model/tests/drawing-examples.ts';
import { DRAWING_KEEP_DELETED_MICROS, DRAWING_STORE_LIMITS, drawingStore } from '../src/storage/drawings-db.ts';
import { MIGRATIONS, openUserdata, USERDATA_FORMAT, userdataStore } from '../src/storage/userdata-db.ts';
import { createDrawingService } from '../src/core/drawings.ts';
import { closeBeforeRemoving, tempDir } from './harness.ts';
import { request, startServer, waitUntil, wsConnect } from './server-harness.ts';
import type { WsClient } from './server-harness.ts';

const NOW = 1_796_100_000_000_000;
const DAY = 24 * 3600 * 1_000_000;
const T0 = Date.UTC(2026, 2, 2, 2) * 1000;

/** 一條自編的趨勢線。 */
const line = (id: string, extra: Partial<Drawing> & Record<string, unknown> = {}): Drawing => ({
  type: 'annotation', v: 0, id, instrument: 'SIM:9101', kind: 'trend', basis: 'raw',
  points: [{ t: T0, p: 10000 }, { t: T0 + DAY, p: 10500 }], style: { color: 'c1', width: 1, dash: 'solid' },
  intervals: 'all', locked: false, hidden: false, revision: 0, updatedAt: T0, ...extra,
} as Drawing);

async function open(dir: string) {
  const { db } = await openUserdata(join(dir, 'userdata.sqlite'), { now: () => NOW });
  closeBeforeRemoving(dir, async () => db.close());
  const store = drawingStore(db);
  let op = 0;
  const run = (command: DrawingCommand, options: { opId?: string; now?: number } = {}) =>
    store.apply({ opId: options.opId ?? `op-${++op}`, deviceId: 'dev-a', command }, options.now ?? NOW);
  const rows = () => (db.prepare('SELECT id, revision, seq, deleted_at FROM drawing ORDER BY id').all() as Record<string, unknown>[]).map((r) => ({ ...r }));
  return { db, store, run, rows };
}

const ok = (result: DrawingResult) => {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result as Extract<DrawingResult, { ok: true }>;
};

test('每一種線的範例都存得進去、拿得回來：內容一樣，只有版本與時間由伺服器重填；不認得的欄位照存', async (t) => {
  const { store, run } = await open(tempDir(t));
  for (const example of DRAWING_EXAMPLES) {
    const r = ok(run({ op: 'create', drawing: { ...example, future: { x: 1 } } as Drawing }).result);
    assert.equal(r.lineRevision, 1);
    assert.deepEqual(r.drawing, { ...example, future: { x: 1 }, revision: 1, updatedAt: NOW });
  }
  const listed = store.list();
  assert.match(listed.epoch, /^[0-9a-f]{16}$/);
  assert.equal(listed.revision, DRAWING_EXAMPLES.length);
  const byId = new Map(listed.drawings.map((d) => [d.id, d]));
  for (const example of DRAWING_EXAMPLES) assert.deepEqual(byId.get(example.id), { ...example, future: { x: 1 }, revision: 1, updatedAt: NOW });
});

test('DR-2-1 同一個指令送兩次：伺服器只有一筆、版本只加一次；做過的指令不記線的內容', async (t) => {
  const { db, run, rows, store } = await open(tempDir(t));
  const first = run({ op: 'create', drawing: line('line-0001') }, { opId: 'same-op' });
  assert.equal(first.repeated, false);
  const again = run({ op: 'create', drawing: line('line-0001') }, { opId: 'same-op' });
  assert.equal(again.repeated, true);
  assert.equal(again.change, undefined, '重送的不推');
  assert.deepEqual(again.result, first.result, '重送照那條線現在的樣子回（沒變過就和第一次一樣）');
  assert.deepEqual(rows(), [{ id: 'line-0001', revision: 1, seq: 1, deleted_at: null }]);
  // 改一次、重送那個改的指令：版本只加一次
  const update = { op: 'update', drawing: line('line-0001', { text: '自編改過' }) } as const;
  assert.equal(ok(run(update, { opId: 'upd-1' }).result).lineRevision, 2);
  assert.equal(run(update, { opId: 'upd-1' }).repeated, true);
  assert.deepEqual(rows(), [{ id: 'line-0001', revision: 2, seq: 2, deleted_at: null }]);
  assert.equal(store.list().revision, 2);
  // 做過的指令只記編號：找不到線的字
  const ops = (db.prepare("SELECT result FROM watchlist_op WHERE op_id LIKE 'drawing:%'").all() as { result: string }[]).map((r) => r.result).join('\n');
  assert.ok(!ops.includes('自編改過') && !ops.includes('SIM:9101'), ops);
});

test('R1-1 重送的指令回那條線現在的樣子：之後被刪掉的回刪掉、被改過的回改過的、清掉的不帶內容', async (t) => {
  const { run, store } = await open(tempDir(t));
  const created = ok(run({ op: 'create', drawing: line('line-0001') }, { opId: 'op-create' }).result);
  ok(run({ op: 'update', drawing: line('line-0001', { locked: true }) }).result);
  const changed = ok(run({ op: 'create', drawing: line('line-0001') }, { opId: 'op-create' }).result);
  assert.deepEqual([changed.lineRevision, changed.revision, changed.drawing!.locked, changed.deleted], [2, 2, true, false]);
  ok(run({ op: 'delete', id: 'line-0001' }).result);
  assert.deepEqual(run({ op: 'create', drawing: line('line-0001') }, { opId: 'op-create' }).result, { ok: true, id: 'line-0001', revision: 3, lineRevision: 3, deleted: true });
  store.purge(NOW + 31 * DAY);
  assert.deepEqual(run({ op: 'create', drawing: line('line-0001') }, { opId: 'op-create' }).result, { ok: true, id: 'line-0001', revision: 1, lineRevision: 1, deleted: false });
  assert.equal(created.revision, 1);
  // 被拒絕的照原本的拒絕回
  assert.deepEqual(run({ op: 'restore', id: 'line-0001' }, { opId: 'op-r' }).result, { ok: false, code: 'unknownDrawing' });
  assert.deepEqual(run({ op: 'restore', id: 'line-0001' }, { opId: 'op-r' }).result, { ok: false, code: 'unknownDrawing' });
});

test('DR-2-2 同一條兩台先後改：後到的留下；改不同條的兩條都在；刪掉的不能再改、救回之後可以', async (t) => {
  const { store, run } = await open(tempDir(t));
  ok(run({ op: 'create', drawing: line('line-000a') }).result);
  ok(run({ op: 'create', drawing: line('line-000b') }).result);
  // 兩台都照版本 1 改同一條：不比版本，後到的算數
  ok(run({ op: 'update', drawing: line('line-000a', { style: { color: 'c2', width: 1, dash: 'solid' }, revision: 1 }) }).result);
  ok(run({ op: 'update', drawing: line('line-000a', { style: { color: 'c3', width: 2, dash: 'dash' }, revision: 1 }) }).result);
  // 改不同條
  ok(run({ op: 'update', drawing: line('line-000b', { locked: true }) }).result);
  const byId = new Map(store.list().drawings.map((d) => [d.id, d]));
  assert.deepEqual(byId.get('line-000a')!.style, { color: 'c3', width: 2, dash: 'dash' });
  assert.equal(byId.get('line-000a')!.revision, 3);
  assert.equal(byId.get('line-000b')!.locked, true);
  // 換商品不行（每檔的上限照商品算）
  assert.deepEqual(run({ op: 'update', drawing: line('line-000b', { instrument: 'SIM:9102' }) }).result, { ok: false, code: 'badCommand' });
  ok(run({ op: 'delete', id: 'line-000a' }).result);
  assert.deepEqual(run({ op: 'update', drawing: line('line-000a') }).result, { ok: false, code: 'drawingDeleted' });
  assert.deepEqual(run({ op: 'delete', id: 'line-000a' }).result, { ok: false, code: 'drawingDeleted' });
  assert.deepEqual(run({ op: 'create', drawing: line('line-000a') }).result, { ok: false, code: 'drawingExists' }, '同一個編號不能再建（在刪除區也一樣）');
  assert.deepEqual(run({ op: 'restore', id: 'line-000b' }).result, { ok: false, code: 'notDeleted' });
  assert.deepEqual(run({ op: 'update', drawing: line('line-000z') }).result, { ok: false, code: 'unknownDrawing' });
  assert.deepEqual(run({ op: 'delete', id: 'bad id' }).result, { ok: false, code: 'badCommand' });
  assert.deepEqual(run({ op: 'nope' } as unknown as DrawingCommand).result, { ok: false, code: 'badCommand' });
  assert.deepEqual(store.apply({ opId: 'bad op id!', deviceId: 'dev-a', command: { op: 'delete', id: 'line-000b' } }, NOW).result, { ok: false, code: 'badOpId' });
  const restored = ok(run({ op: 'restore', id: 'line-000a' }).result);
  assert.equal(restored.lineRevision, 5, '刪除、救回都加版本');
  assert.equal(restored.drawing!.style.color, 'c3', '救回的是刪掉前的樣子');
  assert.equal(ok(run({ op: 'update', drawing: line('line-000a') }).result).lineRevision, 6);
});

test('DR-2-5 刪除保留 30 天：29 天救得回；超過 30 天查不到、救不回，31 天後整理時清掉（假時鐘）', async (t) => {
  const { store, run, rows } = await open(tempDir(t));
  ok(run({ op: 'create', drawing: line('keep-0001') }).result);
  ok(run({ op: 'create', drawing: line('gone-0001') }).result);
  ok(run({ op: 'delete', id: 'keep-0001' }).result);
  ok(run({ op: 'delete', id: 'gone-0001' }).result);
  assert.deepEqual(store.list().drawings, [], '刪掉的不在全部的線裡');
  const day29 = NOW + 29 * DAY;
  assert.deepEqual(store.deleted(day29).drawings.map((x) => [x.drawing.id, x.deletedAt]), [['gone-0001', NOW], ['keep-0001', NOW]]);
  assert.equal(store.purge(day29), 0, '29 天：整理不清');
  assert.equal(ok(run({ op: 'restore', id: 'keep-0001' }, { now: day29 }).result).deleted, false, '29 天救得回');
  assert.deepEqual(store.list().drawings.map((d) => d.id), ['keep-0001']);
  const day30 = NOW + 30 * DAY + 1;
  assert.deepEqual(store.deleted(day30).drawings, [], '超過 30 天：最近刪除查不到');
  assert.deepEqual(run({ op: 'restore', id: 'gone-0001' }, { now: day30 }).result, { ok: false, code: 'unknownDrawing' }, '還沒整理也救不回');
  assert.equal(store.purge(NOW + 31 * DAY), 1, '31 天：整理時清掉');
  assert.deepEqual(rows().map((r) => r.id), ['keep-0001']);
  assert.deepEqual(run({ op: 'restore', id: 'gone-0001' }, { now: NOW + 31 * DAY }).result, { ok: false, code: 'unknownDrawing' });
  assert.equal(DRAWING_KEEP_DELETED_MICROS, 30 * DAY);
});

test('DR-2-5 服務那一層：刪除的時間、最近刪除、每日整理都照系統時鐘（假時鐘）', async (t) => {
  const dir = tempDir(t);
  const { db } = await openUserdata(join(dir, 'userdata.sqlite'), { now: () => NOW });
  closeBeforeRemoving(dir, async () => db.close());
  const store = drawingStore(db);
  let clock = NOW;
  const service = createDrawingService({
    systemNow: () => clock,
    storage: {
      drawings: async () => store.list(),
      deletedDrawings: async (now) => store.deleted(now),
      applyDrawing: async (envelope, now) => store.apply(envelope, now),
      purgeDrawings: async (now) => store.purge(now),
    },
  });
  ok(await service.apply({ opId: 'o1', deviceId: 'd', command: { op: 'create', drawing: line('line-0001') } }));
  ok(await service.apply({ opId: 'o2', deviceId: 'd', command: { op: 'delete', id: 'line-0001' } }));
  clock += 29 * DAY;
  assert.equal((await service.deleted()).drawings.length, 1);
  assert.equal(await service.purge(), 0);
  clock += 2 * DAY;
  assert.equal((await service.deleted()).drawings.length, 0);
  assert.equal(await service.purge(), 1);
});

test('DR-2-6 第 501 條、201 字的文字被拒絕，資料庫沒有變；刪掉一條之後又能畫', async (t) => {
  const { db, store, run } = await open(tempDir(t));
  const snapshot = () => ({ list: store.list(), rows: db.prepare('SELECT * FROM drawing ORDER BY id').all(), meta: db.prepare('SELECT * FROM meta ORDER BY key').all() });
  for (let i = 0; i < DRAWING_STORE_LIMITS.perInstrument; i++) ok(run({ op: 'create', drawing: line(`full-${String(i).padStart(4, '0')}`) }).result);
  const before = snapshot();
  assert.deepEqual(run({ op: 'create', drawing: line('full-over') }).result, { ok: false, code: 'tooManyDrawings' });
  assert.deepEqual(run({ op: 'create', drawing: line('text-0201', { instrument: 'SIM:9102', text: '字'.repeat(201) }) }).result, { ok: false, code: 'badDrawing', check: 'textTooLong' });
  assert.deepEqual(run({ op: 'update', drawing: line('full-0000', { text: '字'.repeat(201) }) }).result, { ok: false, code: 'badDrawing', check: 'textTooLong' });
  assert.deepEqual(run({ op: 'create', drawing: { ...line('bad-color'), style: { color: '#ff0000', width: 1, dash: 'solid' } } as unknown as Drawing }).result, { ok: false, code: 'badDrawing', check: 'badColor' });
  assert.deepEqual(snapshot(), before, '被拒絕的什麼都沒改（版本也沒加）');
  // 200 字可以、別檔不受影響
  ok(run({ op: 'create', drawing: line('text-0200', { instrument: 'SIM:9102', text: '字'.repeat(200) }) }).result);
  // 刪一條就又能畫；救回時也照上限
  ok(run({ op: 'delete', id: 'full-0000' }).result);
  ok(run({ op: 'create', drawing: line('full-new1') }).result);
  assert.deepEqual(run({ op: 'restore', id: 'full-0000' }).result, { ok: false, code: 'tooManyDrawings' });
});

test('全部加起來的上限與刪除區的上限：滿了拒絕；刪除區超過時先清掉最早刪的', async (t) => {
  const { db, run, rows } = await open(tempDir(t));
  // 直接塞到全部的上限少一條（每檔 500 條以內）
  const insert = db.prepare("INSERT INTO drawing (id, instrument, body, revision, seq, updated_at, deleted_at) VALUES (?, ?, '{}', 1, 0, 0, ?)");
  for (let i = 0; i < DRAWING_STORE_LIMITS.total - 1; i++) insert.run(`fill-${i}`, `SIM:${9100 + Math.floor(i / 400)}`, null);
  ok(run({ op: 'create', drawing: line('last-0001', { instrument: 'SIM:9199' }) }).result);
  assert.deepEqual(run({ op: 'create', drawing: line('over-0001', { instrument: 'SIM:9198' }) }).result, { ok: false, code: 'tooManyTotal' });
  db.exec('DELETE FROM drawing');
  for (let i = 0; i < DRAWING_STORE_LIMITS.deleted; i++) insert.run(`del-${String(i).padStart(5, '0')}`, 'SIM:9101', 1000 + i);
  ok(run({ op: 'create', drawing: line('newest-01') }).result);
  ok(run({ op: 'delete', id: 'newest-01' }).result);
  const left = rows();
  assert.equal(left.length, DRAWING_STORE_LIMITS.deleted);
  assert.equal(left.some((r) => r.id === 'del-00000'), false, '最早刪的那條清掉了');
  assert.equal(left.some((r) => r.id === 'newest-01'), true);
});

test('backlog：讀不懂的線（之後的版本寫的 v、不認得的 kind）原樣留著、照樣給裝置，改別條、整理都不動它', async (t) => {
  const { db, store, run } = await open(tempDir(t));
  const future = { ...line('future-01'), v: 1, kind: 'fibonacci', points: [{ t: T0, p: 1 }], extra: [1, 2, 3], revision: 4 };
  db.prepare('INSERT INTO drawing (id, instrument, body, revision, seq, updated_at, deleted_at) VALUES (?, ?, ?, 4, 0, 0, NULL)').run('future-01', 'SIM:9101', JSON.stringify(future));
  ok(run({ op: 'create', drawing: line('line-0001') }).result);
  ok(run({ op: 'delete', id: 'line-0001' }).result);
  store.purge(NOW + 40 * DAY);
  assert.deepEqual(store.list().drawings, [future]);
  // 這一版的伺服器不收它的格式（拒收），也不因此刪掉它
  assert.deepEqual(run({ op: 'update', drawing: future as unknown as Drawing }).result, { ok: false, code: 'badDrawing', check: 'badVersion' });
  assert.deepEqual(store.list().drawings, [future]);
  // 使用者在新版的裝置上刪掉它：照樣刪得掉、救得回（內容原樣）
  ok(run({ op: 'delete', id: 'future-01' }).result);
  assert.deepEqual(ok(run({ op: 'restore', id: 'future-01' }).result).drawing, { ...future, revision: 6, updatedAt: NOW });
});

test('DR-2-7 第 6 版的 userdata 升到第 7 版：升級前有備份，自選股、設定、提醒都在；線從空的開始', async (t) => {
  const dir = tempDir(t);
  const path = join(dir, 'userdata.sqlite');
  const v6 = await openUserdata(path, { now: () => NOW, migrations: MIGRATIONS.slice(0, 6) });
  const old = userdataStore(v6.db);
  old.apply({ opId: 'w1', deviceId: 'd', command: { op: 'createGroup', groupId: 'g1', name: '自編群組' } }, NOW);
  old.apply({ opId: 'w2', deviceId: 'd', command: { op: 'add', groupId: 'g1', instrument: 'SIM:9101' } }, NOW);
  old.apply({ opId: 'w3', deviceId: 'd', command: { op: 'setNote', instrument: 'SIM:9101', note: '自編備註' } }, NOW);
  old.putUserSetting('istock.kline-chart/lines.1d', [{ indicator: 'ma', params: { period: 5 } }], NOW);
  v6.db.exec(`INSERT INTO alert (id, instrument, condition, value, enabled, daily, side, revision, created_at, updated_at)
    VALUES ('a1', 'SIM:9101', 'priceAbove', 12000, 1, 0, 'pending', 1, ${NOW}, ${NOW})`);
  const before = { watchlist: old.getWatchlist(), settings: old.userSettings(), alerts: old.loadAlerts() };
  v6.db.close();
  const opened = await openUserdata(path, { now: () => NOW });
  closeBeforeRemoving(dir, async () => opened.db.close());
  assert.equal(USERDATA_FORMAT, 7);
  assert.equal(opened.upgradedFrom, 6);
  assert.ok(opened.backupPath && existsSync(opened.backupPath));
  const store = userdataStore(opened.db);
  assert.deepEqual(store.getWatchlist(), { ...before.watchlist, format: 7 });
  assert.deepEqual(store.userSettings(), before.settings);
  assert.deepEqual(store.loadAlerts(), before.alerts);
  const drawings = drawingStore(opened.db);
  assert.deepEqual({ ...drawings.list(), epoch: '' }, { epoch: '', revision: 0, drawings: [] });
  ok(drawings.apply({ opId: 'd1', deviceId: 'd', command: { op: 'create', drawing: line('line-0001') } }, NOW).result);
  const backup = new DatabaseSync(opened.backupPath, { readOnly: true });
  assert.equal((backup.prepare("SELECT value FROM meta WHERE key = 'format'").get() as { value: string }).value, '6', '備份是第 6 版');
  assert.equal((backup.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'drawing'").get() as { n: number }).n, 0);
  backup.close();
});

test('DR-2-7 升版中途失敗：整個退回，原本第 6 版的資料都在、沒有線的表', async (t) => {
  const dir = tempDir(t);
  const path = join(dir, 'userdata.sqlite');
  const v6 = await openUserdata(path, { now: () => NOW, migrations: MIGRATIONS.slice(0, 6) });
  userdataStore(v6.db).apply({ opId: 'w1', deviceId: 'd', command: { op: 'createGroup', groupId: 'g1', name: '自編群組' } }, NOW);
  v6.db.close();
  // 第 7 版的升級做完表格之後失敗（例如寫到一半斷電、磁碟滿）
  const failing = [...MIGRATIONS.slice(0, 6), (db: DatabaseSync) => { MIGRATIONS[6]!(db); throw new Error('假的升級失敗'); }];
  await assert.rejects(openUserdata(path, { now: () => NOW, migrations: failing }), /假的升級失敗/);
  const check = new DatabaseSync(path, { readOnly: true });
  assert.equal((check.prepare("SELECT value FROM meta WHERE key = 'format'").get() as { value: string }).value, '6');
  assert.equal((check.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'drawing'").get() as { n: number }).n, 0);
  assert.equal((check.prepare("SELECT count(*) AS n FROM meta WHERE key LIKE 'drawings_%'").get() as { n: number }).n, 0);
  assert.deepEqual(check.prepare('SELECT id, name FROM watchlist_group').all().map((r) => ({ ...r })), [{ id: 'g1', name: '自編群組' }]);
  check.close();
  // 之後用正常的程式再開：升得上去
  const opened = await openUserdata(path, { now: () => NOW });
  assert.equal(opened.upgradedFrom, 6);
  opened.db.close();
});

// ---- 整台伺服器 ----

/** 自編、一看就知道是測試的字與代號：之後在 log 裡找。 */
const SECRET_TEXT = '自編線上文字甲乙丙';
// 後面帶一個 R：log 裡有亂數的裝置代號（十六進位）與埠號，四個數字會剛好撞到（Windows 的 CI 紅過一次），R 不會出現在那裡面。
const SECRET_CODE = 'SIM:9187R';

test('DR-2-1、DR-2-2、DR-2-3、DR-2-8 經 WebSocket：重送只做一次；另一台 1 秒內收到；同時改同一條兩台最後一樣；log 沒有線的字與代號', { timeout: 60_000 }, async (t) => {
  const s = await startServer(t);
  const a = await s.pair();
  const b = await s.pair();
  const connect = async (cookie: string) => {
    const client = await wsConnect(s.port, { headers: { Cookie: cookie } });
    await client.waitFor((m) => m.type === 'hello');
    return client;
  };
  const desktop = await connect(a.cookie);
  const ipad = await connect(b.cookie);
  const command = async (client: WsClient, opId: string, c: DrawingCommand) => {
    client.send({ type: 'drawing.command', opId, command: c });
    return (await client.waitFor((m) => m.type === 'drawing.result' && m.opId === opId)).result as DrawingResult;
  };
  const changes = (client: WsClient) => client.messages.filter((m) => m.type === 'drawing.change').map((m) => m.change as DrawingChange);
  const list = async (cookie: string) => JSON.parse((await request(s.port, { path: '/api/drawings', headers: { Cookie: cookie, Host: s.host } })).body.toString('utf8')) as DrawingsResponse;
  const drawn = line('ws-line-01', { instrument: SECRET_CODE, text: SECRET_TEXT, kind: 'hline', points: [{ t: T0, p: 10000 }] });

  // DR-2-3：一台畫，另一台 1 秒內收到推播
  const started = performance.now();
  const pushed = ipad.waitFor((m) => m.type === 'drawing.change', 1000);
  const created = ok(await command(desktop, 'op-create', { op: 'create', drawing: drawn }));
  const change = (await pushed).change as DrawingChange;
  const ms = performance.now() - started;
  assert.ok(ms < 1000, `另一台 ${ms.toFixed(0)} 毫秒才收到`);
  assert.deepEqual(change, { revision: 1, drawings: [created.drawing], deleted: [] });
  await desktop.waitFor((m) => m.type === 'drawing.change', 1000); // 改的那一台也收到

  // DR-2-1：同一個指令重送：結果一樣、不再推、版本不再加
  desktop.send({ type: 'drawing.command', opId: 'op-create', command: { op: 'create', drawing: drawn } });
  await waitUntil(() => desktop.messages.filter((m) => m.type === 'drawing.result' && m.opId === 'op-create').length === 2, '重送的結果');
  const again = desktop.messages.filter((m) => m.type === 'drawing.result' && m.opId === 'op-create')[1]!.result;
  assert.deepEqual(again, created);
  assert.equal((await list(b.cookie)).revision, 1);

  // DR-2-2：兩台同時改同一條（同一刻送出）：後到伺服器的留下，兩台最後看到的一樣
  desktop.send({ type: 'drawing.command', opId: 'op-d', command: { op: 'update', drawing: { ...drawn, style: { color: 'c2', width: 1, dash: 'solid' } } } });
  ipad.send({ type: 'drawing.command', opId: 'op-i', command: { op: 'update', drawing: { ...drawn, style: { color: 'c4', width: 3, dash: 'dot' } } } });
  const rd = ok((await desktop.waitFor((m) => m.type === 'drawing.result' && m.opId === 'op-d')).result as DrawingResult);
  const ri = ok((await ipad.waitFor((m) => m.type === 'drawing.result' && m.opId === 'op-i')).result as DrawingResult);
  const last = rd.revision > ri.revision ? rd : ri;
  for (const client of [desktop, ipad]) await client.waitFor((m) => m.type === 'drawing.change' && (m.change as DrawingChange).revision === 3, 1000);
  /** 照推來的變動一條一條套（每條比版本）：兩台最後的樣子。 */
  const view = (client: WsClient) => {
    const map = new Map<string, Drawing>();
    for (const c of changes(client)) for (const d of c.drawings) if ((map.get(d.id)?.revision ?? 0) < d.revision) map.set(d.id, d);
    return map.get(drawn.id);
  };
  assert.deepEqual(view(desktop), last.drawing);
  assert.deepEqual(view(ipad), last.drawing);
  assert.deepEqual((await list(a.cookie)).drawings, [last.drawing]);

  // 被拒絕的：回原因、不推；儲存出錯回 internal
  assert.deepEqual(await command(ipad, 'op-long', { op: 'update', drawing: { ...drawn, text: `${SECRET_TEXT}${'長'.repeat(200)}` } }), { ok: false, code: 'badDrawing', check: 'textTooLong' });
  const drawings = s.core.drawings;
  const apply = drawings.apply;
  drawings.apply = () => Promise.reject(new Error('寫不進去'));
  assert.deepEqual(await command(ipad, 'op-fail', { op: 'delete', id: drawn.id }), { ok: false, code: 'internal' });
  drawings.apply = apply;

  // 刪掉、最近刪除查得到、救回
  ok(await command(ipad, 'op-del', { op: 'delete', id: drawn.id }));
  const deletedChange = await desktop.waitFor((m) => m.type === 'drawing.change' && (m.change as DrawingChange).deleted.length > 0, 1000);
  assert.deepEqual((deletedChange.change as DrawingChange).deleted, [{ id: drawn.id, instrument: SECRET_CODE, revision: 4 }]);
  const recent = JSON.parse((await request(s.port, { path: '/api/drawings/deleted', headers: { Cookie: a.cookie, Host: s.host } })).body.toString('utf8')) as { drawings: { drawing: Drawing }[] };
  assert.deepEqual(recent.drawings.map((x) => x.drawing.id), [drawn.id]);
  assert.equal(ok(await command(desktop, 'op-restore', { op: 'restore', id: drawn.id })).deleted, false);
  assert.equal((await request(s.port, { path: '/api/drawings', headers: { Host: s.host } })).status, 401, '沒配對的拿不到');
  assert.equal((await request(s.port, { path: '/api/drawings/deleted', headers: { Host: s.host } })).status, 401);

  desktop.close();
  ipad.close();
  await s.stop('test-end');
  // DR-2-8：log 裡找不到線的文字與畫了線的代號
  const logs = readdirSync(join(s.dir, 'logs')).map((f) => readFileSync(join(s.dir, 'logs', f), 'utf8')).join('\n');
  assert.ok(logs.includes('"drawings.rejected"') && logs.includes('"session.drawing-failed"'), '被拒絕、出錯的有記（只記代碼）');
  assert.ok(!logs.includes(SECRET_TEXT) && !logs.includes('長長長'), 'log 裡沒有線的文字');
  assert.ok(!logs.includes('9187R'), 'log 裡沒有畫了線的代號');
});
