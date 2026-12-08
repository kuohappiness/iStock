// 跟著人走的設定（docs/tasks/ma-lines.md 3.8）：userdata 第 4 版、存與讀、上限，經 WebSocket 改一筆推給其他裝置、GET /api/settings 拿整份。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { USER_SETTING_LIMITS } from '@istock/model';
import { MIGRATIONS, openUserdata, USERDATA_FORMAT, userdataStore } from '../src/storage/userdata-db.ts';
import { closeBeforeRemoving, tempDir } from './harness.ts';
import { request, startServer, wsConnect } from './server-harness.ts';

const now = () => 1_796_100_000_000_000;
const LINES = [{ indicator: 'ema', params: { period: 144 } }, { indicator: 'ema', params: { period: 169 } }];
const fiveMin = 'istock.kline-chart/lines.5m';
const daily = 'istock.kline-chart/lines.1d';
/** 拿掉 epoch（每個檔隨機的）再比。 */
const body = ({ epoch, ...rest }: { epoch: string }) => { assert.match(epoch, /^[0-9a-f]{16}$/); return rest; };

test('第 3 版的檔升到第 4 版：升級前有備份，原本的資料都在，設定從空的、版本 0 開始', async (t) => {
  const dir = tempDir(t);
  const path = join(dir, 'userdata.sqlite');
  const v3 = await openUserdata(path, { now, migrations: MIGRATIONS.slice(0, 3) });
  v3.db.exec("INSERT INTO watchlist_group (id, name, position, revision, updated_at) VALUES ('g1', '自選', 0, 0, 0)");
  v3.db.close();
  const opened = await openUserdata(path, { now });
  closeBeforeRemoving(dir, async () => opened.db.close());
  assert.equal(USERDATA_FORMAT, 4);
  assert.equal(opened.upgradedFrom, 3);
  assert.ok(opened.backupPath && existsSync(opened.backupPath));
  const store = userdataStore(opened.db);
  const other = await openUserdata(join(dir, 'other.sqlite'), { now });
  assert.notEqual(userdataStore(other.db).userSettings().epoch, store.userSettings().epoch, '每個檔的 epoch 不一樣（還原再升級時會換）');
  other.db.close();
  assert.deepEqual(store.getWatchlist().groups.map((g) => g.name), ['自選']);
  assert.deepEqual(body(store.userSettings()), { revision: 0, items: [] });
  const backup = new DatabaseSync(opened.backupPath, { readOnly: true });
  assert.equal(backup.prepare("SELECT name FROM sqlite_master WHERE name = 'user_setting'").get(), undefined, '備份是第 3 版');
  backup.close();
});

test('存、改、刪：每改一次整份的版本加 1，每一筆記下最後改它時的版本；值照 JSON 存回來一樣', async (t) => {
  const dir = tempDir(t);
  const opened = await openUserdata(join(dir, 'userdata.sqlite'), { now });
  closeBeforeRemoving(dir, async () => opened.db.close());
  const store = userdataStore(opened.db);
  assert.deepEqual(store.putUserSetting(fiveMin, LINES, now()), {
    result: { ok: true, revision: 1 }, change: { key: fiveMin, value: LINES, revision: 1 },
  });
  assert.deepEqual(store.putUserSetting(daily, [], now()).result, { ok: true, revision: 2 });
  assert.deepEqual(store.putUserSetting(fiveMin, [LINES[0]], now()).result, { ok: true, revision: 3 });
  assert.deepEqual(body(store.userSettings()), {
    revision: 3,
    items: [{ key: daily, value: [], revision: 2 }, { key: fiveMin, value: [LINES[0]], revision: 3 }],
  });
  assert.deepEqual(store.putUserSetting(daily, null, now()), {
    result: { ok: true, revision: 4 }, change: { key: daily, value: null, revision: 4 },
  });
  assert.deepEqual(store.userSettings().items.map((x) => x.key), [fiveMin]);
});

test('不合規定的拒絕、什麼都不改：鍵寫錯、值太大、超過 200 個鍵（改已經有的、刪掉照樣可以）', async (t) => {
  const dir = tempDir(t);
  const opened = await openUserdata(join(dir, 'userdata.sqlite'), { now });
  closeBeforeRemoving(dir, async () => opened.db.close());
  const store = userdataStore(opened.db);
  assert.deepEqual(store.putUserSetting('lines', 1, now()), { result: { ok: false, code: 'badKey' } });
  assert.deepEqual(store.putUserSetting('a/b', 'x'.repeat(USER_SETTING_LIMITS.valueBytes), now()), { result: { ok: false, code: 'tooLarge' } });
  assert.deepEqual(body(store.userSettings()), { revision: 0, items: [] });
  for (let i = 0; i < USER_SETTING_LIMITS.keys; i++) assert.ok(store.putUserSetting(`a/k${i}`, i, now()).result.ok);
  assert.deepEqual(store.putUserSetting('a/over', 1, now()), { result: { ok: false, code: 'tooMany' } });
  assert.equal(store.userSettings().revision, USER_SETTING_LIMITS.keys);
  assert.ok(store.putUserSetting('a/k0', 'changed', now()).result.ok, '改已經有的可以');
  assert.ok(store.putUserSetting('a/k1', null, now()).result.ok, '刪掉可以');
  assert.ok(store.putUserSetting('a/over', 1, now()).result.ok, '刪了一個之後又能加');
});

test('經 WebSocket 存一筆：回結果、推給每一台連著的裝置（改的那一台也收到）；GET /api/settings 拿到整份；不合規定的回拒絕、不推', async (t) => {
  const s = await startServer(t);
  const a = await s.pair();
  const b = await s.pair();
  const wsA = await wsConnect(s.port, { headers: { Cookie: a.cookie } });
  const wsB = await wsConnect(s.port, { headers: { Cookie: b.cookie } });
  await wsA.waitFor((m) => m.type === 'hello');
  await wsB.waitFor((m) => m.type === 'hello');
  wsA.send({ type: 'setting.put', opId: 'op-1', key: fiveMin, value: LINES });
  assert.deepEqual(await wsA.waitFor((m) => m.type === 'setting.result'), { type: 'setting.result', opId: 'op-1', result: { ok: true, revision: 1 } });
  const change = { type: 'setting.change', change: { key: fiveMin, value: LINES, revision: 1 } };
  assert.deepEqual(await wsB.waitFor((m) => m.type === 'setting.change'), change);
  assert.deepEqual(await wsA.waitFor((m) => m.type === 'setting.change'), change);
  const res = await request(s.port, { path: '/api/settings', headers: { Cookie: b.cookie } });
  assert.equal(res.status, 200);
  assert.deepEqual(body(JSON.parse(res.body.toString())), { revision: 1, items: [{ key: fiveMin, value: LINES, revision: 1 }] });
  assert.equal((await request(s.port, { path: '/api/settings' })).status, 401, '沒配對的拿不到');
  wsA.send({ type: 'setting.put', opId: 'op-2', key: 'bad key', value: 1 });
  assert.deepEqual(await wsA.waitFor((m) => m.type === 'setting.result' && m.opId === 'op-2'), { type: 'setting.result', opId: 'op-2', result: { ok: false, code: 'badKey' } });
  let deep: unknown = 1;
  for (let i = 0; i < 3000; i++) deep = [deep];
  wsA.send({ type: 'setting.put', opId: 'op-deep', key: daily, value: deep });
  assert.deepEqual((await wsA.waitFor((m) => m.type === 'setting.result' && m.opId === 'op-deep')).result, { ok: false, code: 'tooLarge' }, '太深的值：回拒絕，不存');
  // 儲存出錯：照樣回結果（internal），不推
  const settings = s.core.userSettings!;
  const put = settings.put;
  settings.put = () => Promise.reject(new Error('寫不進去'));
  wsA.send({ type: 'setting.put', opId: 'op-fail', key: daily, value: [] });
  assert.deepEqual((await wsA.waitFor((m) => m.type === 'setting.result' && m.opId === 'op-fail')).result, { ok: false, code: 'internal' });
  settings.put = put;
  wsA.send({ type: 'setting.put', opId: 'op-3', key: fiveMin });
  assert.deepEqual((await wsA.waitFor((m) => m.type === 'setting.result' && m.opId === 'op-3')).result, { ok: true, revision: 2 }, '沒帶值是刪掉');
  assert.deepEqual((await wsB.waitFor((m) => m.type === 'setting.change' && (m.change as { revision: number }).revision === 2)).change, { key: fiveMin, value: null, revision: 2 });
  wsA.close();
  wsB.close();
});

test('第 4 版的檔沒有 epoch 那一列（只有開發中的版本建過）：給固定的 v4，其他照常', async (t) => {
  const dir = tempDir(t);
  const opened = await openUserdata(join(dir, 'userdata.sqlite'), { now });
  closeBeforeRemoving(dir, async () => opened.db.close());
  opened.db.exec("DELETE FROM meta WHERE key = 'user_settings_epoch'"); // leak-ok: meta 表的列名，不是金鑰
  const store = userdataStore(opened.db);
  assert.equal(store.putUserSetting(fiveMin, LINES, now()).result.ok, true);
  assert.deepEqual(store.userSettings(), { epoch: 'v4', revision: 1, items: [{ key: fiveMin, value: LINES, revision: 1 }] });
});
