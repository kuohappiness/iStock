// 畫線第 2 段 DR-2-4（與 DR-2-3 的裝置那一半）：兩台裝置上的線（modules/drawing 的 DrawingStore）接上真的伺服器。
// 離線時畫三條、刪一條，連上後伺服器和另一台都對；一台改，另一台 1 秒內看到。代號、文字都是自編的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Drawing } from '@istock/model/drawing';
import type { DrawingChange, DrawingResult, DrawingsResponse } from '@istock/model';
import { DrawingStore } from '../../../modules/drawing/src/store/store.ts';
import type { DrawingCommandMessage, DrawingPersistence, SavedDrawings } from '../../../modules/drawing/src/store/store.ts';
import { request, startServer, waitUntil, wsConnect } from './server-harness.ts';
import type { TestServer, WsClient } from './server-harness.ts';

const T0 = Date.UTC(2026, 2, 2, 2) * 1000;
const line = (id: string, extra: Record<string, unknown> = {}): Drawing => ({
  type: 'annotation', v: 0, id, instrument: 'SIM:9101', kind: 'trend', basis: 'raw',
  points: [{ t: T0, p: 10000 }, { t: T0 + 3600e6, p: 10500 }], style: { color: 'c1', width: 1, dash: 'solid' },
  intervals: 'all', locked: false, hidden: false, revision: 0, updatedAt: T0, ...extra,
} as Drawing);

/** 一台裝置：store 接上 WebSocket（訊息每 2 毫秒轉一次）與 HTTP；可以斷線、重新連上。 */
async function device(s: TestServer, cookie: string, persistence?: DrawingPersistence) {
  let ws: WsClient | undefined;
  let cursor = 0;
  let pump: ReturnType<typeof setInterval> | undefined;
  const store = await DrawingStore.open({
    persistence,
    transport: {
      send: (message: DrawingCommandMessage) => { if (!ws) return false; ws.send(message); return true; },
      fetchAll: async () => {
        if (!ws) throw new Error('沒連上');
        return JSON.parse((await request(s.port, { path: '/api/drawings', headers: { Cookie: cookie, Host: s.host } })).body.toString('utf8')) as DrawingsResponse;
      },
      fetchDeleted: async () => JSON.parse((await request(s.port, { path: '/api/drawings/deleted', headers: { Cookie: cookie, Host: s.host } })).body.toString('utf8')),
    },
  });
  const d = {
    store,
    async connect() {
      ws = await wsConnect(s.port, { headers: { Cookie: cookie } });
      await ws.waitFor((m) => m.type === 'hello');
      cursor = 0;
      const client = ws;
      pump = setInterval(() => {
        for (; cursor < client.messages.length; cursor++) {
          const m = client.messages[cursor]!;
          if (m.type === 'drawing.change') store.applyChange(m.change as DrawingChange);
          if (m.type === 'drawing.result') store.result(m.opId as string | null, m.result as DrawingResult);
        }
      }, 2);
      await store.connected();
    },
    disconnect() {
      clearInterval(pump);
      ws?.close();
      ws = undefined;
    },
  };
  return d;
}

const memory = (): DrawingPersistence => {
  let saved: SavedDrawings | undefined;
  return { load: async () => structuredClone(saved), save: async (state) => { saved = structuredClone(state); } };
};
const ids = (list: readonly Drawing[]) => list.map((x) => x.id).sort();

test('DR-2-4 離線時畫三條、刪一條（一條是之前同步過的、一條是離線剛畫的），關掉 App 再開、連上後伺服器和另一台都對', { timeout: 60_000 }, async (t) => {
  const s = await startServer(t);
  const a = await s.pair();
  const b = await s.pair();
  const persistence = memory();
  const desktop = await device(s, a.cookie, persistence);
  const ipad = await device(s, b.cookie);
  t.after(() => { desktop.disconnect(); ipad.disconnect(); });
  await desktop.connect();
  await ipad.connect();
  desktop.store.create(line('synced-01'));
  await waitUntil(() => ipad.store.list('SIM:9101').length === 1 && desktop.store.pendingCount === 0, '先同步一條');

  // 桌機斷線：畫三條、刪掉之前同步過的那一條、再刪掉剛畫的第三條
  desktop.disconnect();
  for (const id of ['offline-1', 'offline-2', 'offline-3']) desktop.store.create(line(id, { text: `自編 ${id}` }));
  desktop.store.remove('synced-01');
  desktop.store.remove('offline-3');
  assert.deepEqual(ids(desktop.store.list('SIM:9101')), ['offline-1', 'offline-2']);
  assert.deepEqual(ids(ipad.store.list('SIM:9101')), ['synced-01'], '另一台還不知道');
  await new Promise((resolve) => setTimeout(resolve, 20));

  // 關掉 App 再開（排隊的從裝置上讀回來），連上
  const reopened = await device(s, a.cookie, persistence);
  t.after(() => reopened.disconnect());
  assert.equal(reopened.store.pendingCount, 5);
  await reopened.connect();
  await waitUntil(() => reopened.store.pendingCount === 0, '排隊的都送完');
  await waitUntil(() => ids(ipad.store.list('SIM:9101')).join() === 'offline-1,offline-2', '另一台收到');
  const server = JSON.parse((await request(s.port, { path: '/api/drawings', headers: { Cookie: b.cookie, Host: s.host } })).body.toString('utf8')) as DrawingsResponse;
  assert.deepEqual(ids(server.drawings), ['offline-1', 'offline-2']);
  assert.deepEqual(ids(reopened.store.list('SIM:9101')), ['offline-1', 'offline-2']);
  assert.deepEqual(ipad.store.list('SIM:9101').map((x) => x.text).sort(), ['自編 offline-1', '自編 offline-2']);
  // 刪掉的兩條在最近刪除裡
  assert.deepEqual((await ipad.store.recentlyDeleted()).map((x) => x.drawing.id).sort(), ['offline-3', 'synced-01']);

  // 重新連上（不是重開）：重送的不做兩次，整份對得上
  reopened.disconnect();
  await reopened.connect();
  const again = JSON.parse((await request(s.port, { path: '/api/drawings', headers: { Cookie: b.cookie, Host: s.host } })).body.toString('utf8')) as DrawingsResponse;
  assert.equal(again.revision, server.revision);
});

test('DR-2-3 裝置那一半：一台改線，另一台的 store 1 秒內看到；兩台同時改同一條，最後一樣', { timeout: 60_000 }, async (t) => {
  const s = await startServer(t);
  const desktop = await device(s, (await s.pair()).cookie);
  const ipad = await device(s, (await s.pair()).cookie);
  t.after(() => { desktop.disconnect(); ipad.disconnect(); });
  await desktop.connect();
  await ipad.connect();
  const seen = new Promise<number>((resolve) => { const off = ipad.store.onChange(() => { off(); resolve(performance.now()); }); });
  const started = performance.now();
  desktop.store.create(line('line-0001', { kind: 'hline', points: [{ t: T0, p: 12345 }] }));
  const ms = (await seen) - started;
  assert.ok(ms < 1000, `另一台 ${ms.toFixed(0)} 毫秒才看到`);
  await waitUntil(() => desktop.store.pendingCount === 0, '結果回來');
  desktop.store.update(line('line-0001', { kind: 'hline', points: [{ t: T0, p: 12345 }], style: { color: 'c2', width: 1, dash: 'solid' } }));
  ipad.store.update(line('line-0001', { kind: 'hline', points: [{ t: T0, p: 12345 }], style: { color: 'c5', width: 2, dash: 'dot' } }));
  await waitUntil(() => desktop.store.pendingCount === 0 && ipad.store.pendingCount === 0, '兩台的結果都回來');
  await waitUntil(() => desktop.store.revision === 3 && ipad.store.revision === 3, '兩台都收到最後一次');
  assert.deepEqual(desktop.store.get('line-0001'), ipad.store.get('line-0001'));
  assert.equal(desktop.store.get('line-0001')!.revision, 3);
});
