// 裝置上的線（docs/tasks/drawing.md 第 2 段第 6 點）：樂觀的改動、離線排隊、推播與整份的新舊、存在裝置上、讀不懂的線不刪。
// 伺服器換成一個照規則回應的假伺服器（真的伺服器一起跑的在 apps/server/tests/drawings-sync.test.ts）。代號、文字都是自編的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Drawing, DrawingChange, DrawingResult, DrawingsResponse } from '@istock/sdk';
import { DrawingStore } from '../src/store/store.ts';
import type { DrawingCommandMessage, DrawingPersistence, DrawingReject, SavedDrawings } from '../src/store/store.ts';

const T0 = Date.UTC(2026, 2, 2, 2) * 1000;
const line = (id: string, extra: Record<string, unknown> = {}): Drawing => ({
  type: 'annotation', v: 0, id, instrument: 'SIM:9101', kind: 'trend', basis: 'raw',
  points: [{ t: T0, p: 10000 }, { t: T0 + 3600e6, p: 10500 }], style: { color: 'c1', width: 1, dash: 'solid' },
  intervals: 'all', locked: false, hidden: false, revision: 0, updatedAt: T0, ...extra,
} as Drawing);

/** 記憶體的存檔（每次存都複製一份，像 IndexedDB 一樣）。 */
function memory(): DrawingPersistence & { saved: SavedDrawings | undefined; saves: number } {
  const m = {
    saved: undefined as SavedDrawings | undefined,
    saves: 0,
    load: async () => structuredClone(m.saved),
    save: async (state: SavedDrawings) => { m.saves++; m.saved = structuredClone(state); },
  };
  return m;
}

/** 假的傳輸：記下送出的，連線可以關掉；整份由測試給。 */
function transport() {
  const t = {
    online: true,
    sent: [] as DrawingCommandMessage[],
    snapshot: { epoch: 'e1', revision: 0, drawings: [] } as DrawingsResponse,
    deleted: [] as { drawing: Drawing; deletedAt: number }[],
    send(message: DrawingCommandMessage) { if (!t.online) return false; t.sent.push(structuredClone(message)); return true; },
    fetchAll: async () => { if (!t.online) throw new Error('連不上'); return structuredClone(t.snapshot); },
    fetchDeleted: async () => ({ drawings: structuredClone(t.deleted) }),
  };
  return t;
}

let ids = 0;
const open = async (tr = transport(), persistence: DrawingPersistence | undefined = memory()) => {
  const store = await DrawingStore.open({ transport: tr, persistence, now: () => T0 + 1, newId: () => `op${String(++ids).padStart(6, '0')}` });
  const changed: string[][] = [];
  store.onChange((set) => changed.push([...set]));
  const rejects: DrawingReject[] = [];
  store.onReject((r) => rejects.push(r));
  return { store, tr, changed, rejects };
};
const ids_ = (list: readonly Drawing[]) => list.map((d) => d.id).sort();
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('畫一條：馬上看得到、先存進裝置再送；結果回來照伺服器的版本；推播同一份不重複', async () => {
  const persistence = memory();
  const { store, tr, changed } = await open(transport(), persistence);
  const opId = store.create(line('line-0001', { text: '自編' }));
  assert.deepEqual(ids_(store.list('SIM:9101')), ['line-0001']);
  assert.deepEqual(changed, [['SIM:9101']]);
  assert.equal(tr.sent.length, 1);
  assert.equal(tr.sent[0]!.command.op, 'create');
  await settle();
  assert.equal(persistence.saved!.pending.length, 1, '排隊的存在裝置上');
  const stored = { ...line('line-0001', { text: '自編' }), revision: 1, updatedAt: T0 + 9 };
  store.applyChange({ revision: 1, drawings: [stored], deleted: [] });
  store.result(opId, { ok: true, id: 'line-0001', revision: 1, lineRevision: 1, deleted: false, drawing: stored });
  assert.equal(store.pendingCount, 0);
  assert.deepEqual(store.list('SIM:9101'), [stored]);
  assert.equal(store.revision, 1);
  await settle();
  assert.equal(persistence.saved!.pending.length, 0);
  assert.deepEqual(persistence.saved!.lines, [{ drawing: stored, seq: 1 }]);
});

test('被拒絕：換回伺服器上的、告訴畫面原因（不帶內容）；伺服器出錯（internal）的留著，下次連上再送', async () => {
  const { store, tr, rejects } = await open();
  const op1 = store.create(line('line-long', { text: '字'.repeat(201) }));
  store.result(op1, { ok: false, code: 'badDrawing', check: 'textTooLong' });
  assert.deepEqual(store.list('SIM:9101'), []);
  assert.deepEqual(rejects, [{ op: 'create', id: 'line-long', instrument: 'SIM:9101', code: 'badDrawing', check: 'textTooLong' }]);
  const op2 = store.create(line('line-0002'));
  store.result(op2, { ok: false, code: 'internal' });
  assert.equal(store.pendingCount, 1);
  assert.deepEqual(ids_(store.list('SIM:9101')), ['line-0002']);
  tr.sent.length = 0;
  await store.connected();
  assert.deepEqual(tr.sent.map((m) => m.opId), [op2], '連上時重送，編號不變');
});

test('DR-2-4 裝置那一半：離線時畫三條、刪一條，存在裝置上；關掉 App 再開也還在；連上照順序送出', async () => {
  const tr = transport();
  const persistence = memory();
  const first = await open(tr, persistence);
  tr.snapshot = { epoch: 'e1', revision: 1, drawings: [{ ...line('old-00001'), revision: 1 }] };
  await first.store.connected();
  tr.online = false;
  for (const id of ['off-00001', 'off-00002', 'off-00003']) first.store.create(line(id));
  first.store.remove('old-00001');
  assert.deepEqual(ids_(first.store.list('SIM:9101')), ['off-00001', 'off-00002', 'off-00003']);
  assert.equal(tr.sent.length, 0);
  await settle();
  // 關掉 App、再打開（還沒連上）
  const second = await open(tr, persistence);
  assert.deepEqual(ids_(second.store.list('SIM:9101')), ['off-00001', 'off-00002', 'off-00003']);
  assert.equal(second.store.pendingCount, 4);
  tr.online = true;
  await second.store.connected();
  assert.deepEqual(tr.sent.map((m) => [m.command.op, 'drawing' in m.command ? m.command.drawing.id : m.command.id]), [
    ['create', 'off-00001'], ['create', 'off-00002'], ['create', 'off-00003'], ['delete', 'old-00001'],
  ]);
  assert.deepEqual(ids_(second.store.list('SIM:9101')), ['off-00001', 'off-00002', 'off-00003'], '整份還是舊的，排隊的照樣看得到');
});

test('DR-2-2 裝置那一半：推播照每條線的版本，舊的不套；別條的照收；刪除之後舊的推播、整份不能把它加回來', async () => {
  const { store } = await open();
  store.applyChange({ revision: 2, drawings: [{ ...line('a-0000001'), revision: 2, locked: true }], deleted: [] });
  store.applyChange({ revision: 1, drawings: [{ ...line('a-0000001'), revision: 1 }, { ...line('b-0000001'), revision: 1 }], deleted: [] });
  const byId = new Map(store.list('SIM:9101').map((d) => [d.id, d]));
  assert.equal(byId.get('a-0000001')!.locked, true, '舊的不蓋新的');
  assert.ok(byId.has('b-0000001'));
  store.applyChange({ revision: 3, drawings: [], deleted: [{ id: 'a-0000001', instrument: 'SIM:9101', revision: 3 }] });
  store.applyChange({ revision: 2, drawings: [{ ...line('a-0000001'), revision: 2 }], deleted: [] });
  store.load({ epoch: 'e1', revision: 2, drawings: [{ ...line('a-0000001'), revision: 2 }, { ...line('b-0000001'), revision: 1 }] });
  assert.deepEqual(ids_(store.list('SIM:9101')), ['b-0000001']);
  // 救回（版本比刪除新）照收
  store.applyChange({ revision: 4, drawings: [{ ...line('a-0000001'), revision: 4 }], deleted: [] });
  assert.deepEqual(ids_(store.list('SIM:9101')), ['a-0000001', 'b-0000001']);
});

test('整份：拿的途中推來的比整份新就留著；整份裡沒有、又不比整份新的是在別台刪掉了', async () => {
  const { store } = await open();
  store.load({ epoch: 'e1', revision: 5, drawings: [{ ...line('keep-0001'), revision: 1 }, { ...line('gone-0001'), revision: 1 }] });
  // 拿整份的途中：另一台畫了一條（推播 revision 7）
  store.applyChange({ revision: 7, drawings: [{ ...line('new-00001'), revision: 1 }], deleted: [] });
  // 晚到的整份是 revision 6：gone-0001 在別台刪掉了，new-00001 是之後畫的
  store.load({ epoch: 'e1', revision: 6, drawings: [{ ...line('keep-0001'), revision: 1 }] }, 5);
  assert.deepEqual(ids_(store.list('SIM:9101')), ['keep-0001', 'new-00001']);
});

test('伺服器換了一份（epoch 換了）或版本倒退：丟掉手上的、照伺服器的，再拿一次', async () => {
  const tr = transport();
  const { store } = await open(tr);
  tr.snapshot = { epoch: 'e1', revision: 9, drawings: [{ ...line('old-00001'), revision: 3 }] };
  await store.connected();
  tr.snapshot = { epoch: 'e2', revision: 2, drawings: [{ ...line('new-00001'), revision: 1 }] };
  await store.connected();
  assert.deepEqual(ids_(store.list('SIM:9101')), ['new-00001']);
  assert.equal(store.revision, 2);
  // 同一份倒退（從之後的備份還原）
  assert.equal(store.load({ epoch: 'e2', revision: 1, drawings: [] }, 2), true);
  assert.deepEqual(store.list('SIM:9101'), []);
});

test('backlog：讀不懂的線（之後的版本、不認得的 kind）照樣存著、不刪、不送刪除；只有沒辦法追蹤的（沒有編號、版本）才不收', async () => {
  const tr = transport();
  const persistence = memory();
  const { store } = await open(tr, persistence);
  const future = { ...line('future-01'), v: 3, kind: 'fibonacci', points: 'whatever', revision: 2 } as unknown as Drawing;
  tr.snapshot = { epoch: 'e1', revision: 4, drawings: [future, { id: 'no-revision', instrument: 'SIM:9101' } as unknown as Drawing, null as unknown as Drawing] };
  await store.connected();
  assert.deepEqual(store.list('SIM:9101'), [future]);
  store.applyChange({ revision: 5, drawings: [{ ...future, revision: 3, extra: 1 } as Drawing], deleted: [] });
  store.create(line('mine-0001'));
  assert.equal(tr.sent.filter((m) => m.command.op === 'delete').length, 0, '不會因為讀不懂就送刪除');
  await settle();
  const reopened = await open(tr, persistence);
  assert.deepEqual(reopened.store.list('SIM:9101').map((d) => [d.id, d.revision]), [['future-01', 3], ['mine-0001', 0]]);
});

test('改、刪、救回：改要看得到那一條、不能換商品；救回先顯示；重送的結果不帶內容時線不會閃掉', async () => {
  const tr = transport();
  tr.deleted = [{ drawing: { ...line('del-00001'), revision: 4 }, deletedAt: T0 }];
  const { store } = await open(tr);
  store.load({ epoch: 'e1', revision: 1, drawings: [{ ...line('line-0001'), revision: 1 }] });
  assert.equal(store.update(line('nope-0001')), undefined);
  assert.equal(store.update(line('line-0001', { instrument: 'SIM:9102' })), undefined);
  const op = store.update(line('line-0001', { locked: true }))!;
  assert.equal(tr.sent.at(-1)!.command.op, 'update');
  assert.equal(store.get('line-0001')!.locked, true);
  // 重送的結果（伺服器做過、沒帶內容）：照自己送的那一份與結果的版本
  store.result(op, { ok: true, id: 'line-0001', revision: 2, lineRevision: 2, deleted: false } as DrawingResult);
  assert.equal(store.get('line-0001')!.locked, true);
  assert.equal(store.get('line-0001')!.revision, 2);
  const recent = await store.recentlyDeleted();
  const rop = store.restore(recent[0]!)!;
  assert.deepEqual(ids_(store.list('SIM:9101')), ['del-00001', 'line-0001']);
  store.result(rop, { ok: true, id: 'del-00001', revision: 3, lineRevision: 5, deleted: false, drawing: { ...line('del-00001'), revision: 5 } });
  assert.equal(store.get('del-00001')!.revision, 5);
  const dop = store.remove('del-00001')!;
  assert.deepEqual(ids_(store.list('SIM:9101')), ['line-0001']);
  store.result(dop, { ok: true, id: 'del-00001', revision: 4, lineRevision: 6, deleted: true });
  // 晚到的整份（刪除之前拿的）不會把它加回來
  store.load({ epoch: 'e1', revision: 3, drawings: [{ ...line('line-0001'), revision: 2 }, { ...line('del-00001'), revision: 5 }] });
  assert.deepEqual(ids_(store.list('SIM:9101')), ['line-0001']);
  assert.equal(store.remove('nope-0001'), undefined);
});

test('每檔分開：改一檔只通知那一檔；存檔同一時間只寫一次（寫的期間又變了就再寫最新的）', async () => {
  let release: () => void = () => {};
  const writes: SavedDrawings[] = [];
  const slow: DrawingPersistence = {
    load: async () => undefined,
    save: (state) => new Promise((resolve) => { writes.push(structuredClone(state)); release = () => resolve(); }),
  };
  const { store, changed } = await open(transport(), slow);
  store.create(line('a-0000001'));
  store.create(line('b-0000001', { instrument: 'SIM:9102' }));
  store.create(line('c-0000001'));
  assert.deepEqual(changed, [['SIM:9101'], ['SIM:9102'], ['SIM:9101']]);
  assert.equal(writes.length, 1, '第一次還沒寫完');
  release();
  await settle();
  assert.equal(writes.length, 2, '再寫一次就好');
  assert.equal(writes[1]!.pending.length, 3);
  release();
  await settle();
  assert.deepEqual(ids_(store.list('SIM:9102')), ['b-0000001']);
});

test('裝置上存的壞了：當沒有，等伺服器的整份', async () => {
  for (const saved of [null, 'x', { format: 2 }, { format: 1, revision: -1 }, { format: 1, revision: 1, lines: [{ drawing: { id: 1 } }], gone: [[1]], pending: [{}] }]) {
    const { store } = await open(transport(), { load: async () => saved, save: async () => {} });
    assert.deepEqual(store.list('SIM:9101'), []);
    assert.equal(store.pendingCount, 0);
  }
  const { store } = await open(transport(), { load: async () => { throw new Error('讀不到'); }, save: async () => { throw new Error('存不了'); } });
  store.create(line('line-0001'));
  await settle();
  assert.deepEqual(ids_(store.list('SIM:9101')), ['line-0001'], '存不了也照常用');
});

test('推來的變動格式不對的略過', async () => {
  const { store } = await open();
  store.applyChange(null as unknown as DrawingChange);
  store.applyChange({ revision: -1, drawings: [{ ...line('x-0000001'), revision: 1 }], deleted: [] });
  store.applyChange({ revision: 1, drawings: 'x', deleted: [{ id: 1 }] } as unknown as DrawingChange);
  store.result('unknown-op', { ok: true, id: 'x', revision: 1, lineRevision: 1, deleted: false });
  assert.deepEqual(store.list('SIM:9101'), []);
});
