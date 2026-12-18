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

test('改、刪、救回：改要看得到那一條、不能換商品；救回先顯示；重送的結果照伺服器現在的樣子', async () => {
  const tr = transport();
  tr.deleted = [{ drawing: { ...line('del-00001'), revision: 4 }, deletedAt: T0 }];
  const { store } = await open(tr);
  store.load({ epoch: 'e1', revision: 1, drawings: [{ ...line('line-0001'), revision: 1 }] });
  assert.equal(store.update(line('nope-0001')), undefined);
  assert.equal(store.update(line('line-0001', { instrument: 'SIM:9102' })), undefined);
  const op = store.update(line('line-0001', { locked: true }))!;
  assert.equal(tr.sent.at(-1)!.command.op, 'update');
  assert.equal(store.get('line-0001')!.locked, true);
  // 重送的結果：伺服器回那條線現在的樣子（另一台又改過）
  store.result(op, { ok: true, id: 'line-0001', revision: 3, lineRevision: 3, deleted: false, drawing: { ...line('line-0001', { hidden: true }), revision: 3 } });
  assert.deepEqual([store.get('line-0001')!.locked, store.get('line-0001')!.hidden, store.get('line-0001')!.revision], [false, true, 3]);
  const recent = await store.recentlyDeleted();
  const rop = store.restore(recent[0]!)!;
  assert.deepEqual(ids_(store.list('SIM:9101')), ['del-00001', 'line-0001']);
  store.result(rop, { ok: true, id: 'del-00001', revision: 4, lineRevision: 5, deleted: false, drawing: { ...line('del-00001'), revision: 5 } });
  assert.equal(store.get('del-00001')!.revision, 5);
  const dop = store.remove('del-00001')!;
  assert.deepEqual(ids_(store.list('SIM:9101')), ['line-0001']);
  store.result(dop, { ok: true, id: 'del-00001', revision: 5, lineRevision: 6, deleted: true });
  // 晚到的整份（刪除之前拿的）不會把它加回來
  store.load({ epoch: 'e1', revision: 4, drawings: [{ ...line('line-0001'), revision: 3 }, { ...line('del-00001'), revision: 5 }] });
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

test('R1-1 結果沒收到、重連前別台刪了：重送的結果（伺服器回「刪掉了」）和整份不管誰先到，線都不會回來', async () => {
  for (const order of ['result-first', 'snapshot-first'] as const) {
    const tr = transport();
    const { store } = await open(tr);
    store.load({ epoch: 'e1', revision: 1, drawings: [] });
    const op = store.create(line('line-0001'));
    // 伺服器做好了（revision 2）、結果沒收到就斷線；之後別台刪掉（revision 3）
    const result: DrawingResult = { ok: true, id: 'line-0001', revision: 3, lineRevision: 2, deleted: true };
    const snapshot: DrawingsResponse = { epoch: 'e1', revision: 3, drawings: [] };
    if (order === 'result-first') { store.result(op, result); store.load(snapshot, 1); }
    else { store.load(snapshot, 1); store.result(op, result); }
    assert.deepEqual(store.list('SIM:9101'), [], order);
    assert.equal(store.pendingCount, 0);
    // 清掉了（不帶內容也不是刪掉）：什麼都不套
    const op2 = store.create(line('line-0002'));
    store.result(op2, { ok: true, id: 'line-0002', revision: 1, lineRevision: 1, deleted: false });
    assert.deepEqual(store.list('SIM:9101'), [], `${order}：清掉的不用自己送的頂著`);
  }
});

test('R1-3 沒連上時排了隊：連上之後、connected() 之前畫的也只排隊，送出去的順序和畫的順序一樣', async () => {
  const tr = transport();
  tr.online = false;
  const { store } = await open(tr);
  store.create(line('first-001'));
  tr.online = true;
  store.create(line('second-01'));
  assert.equal(tr.sent.length, 0, '第二條沒插隊');
  await store.connected();
  store.create(line('third-001'));
  assert.deepEqual(tr.sent.map((m) => 'drawing' in m.command ? m.command.drawing.id : m.command.id), ['first-001', 'second-01', 'third-001']);
});

test('刪掉的記號存在裝置上：關掉再開，舊的整份照樣不能把刪掉的線加回來；比後來拿的那一份舊的整份不套', async () => {
  const tr = transport();
  const persistence = memory();
  const first = await open(tr, persistence);
  first.store.load({ epoch: 'e1', revision: 2, drawings: [{ ...line('line-0001'), revision: 1 }] });
  first.store.applyChange({ revision: 3, drawings: [], deleted: [{ id: 'line-0001', instrument: 'SIM:9101', revision: 2 }] });
  await settle();
  const second = await open(tr, persistence);
  second.store.load({ epoch: 'e1', revision: 2, drawings: [{ ...line('line-0001'), revision: 1 }] });
  assert.deepEqual(second.store.list('SIM:9101'), []);
  // 兩次 connected() 交錯：先發的那一次比較慢回來，回來時已經套了後發的那一份，就不套
  let release: (r: DrawingsResponse) => void = () => {};
  const slow = new Promise<DrawingsResponse>((resolve) => { release = resolve; });
  const fetches = [() => slow, async () => ({ epoch: 'e1', revision: 5, drawings: [{ ...line('new-00001'), revision: 1 }] })];
  tr.fetchAll = () => fetches.shift()!();
  const a = second.store.connected();
  await second.store.connected();
  // 先發的那一份帶著之後在別台刪掉的線回來：套了就會把它加回來（獨立查核第 2 輪 R2-2、R2-3）
  release({ epoch: 'e1', revision: 4, drawings: [{ ...line('gone-0001'), revision: 1 }] });
  await a;
  assert.deepEqual(ids_(second.store.list('SIM:9101')), ['new-00001']);
});

test('R2-2 兩次 connected() 交錯：照整份的版本比新舊，不照誰先叫；比較舊的那一份後回來不套', async () => {
  const tr = transport();
  const { store } = await open(tr);
  const waits: ((r: DrawingsResponse) => void)[] = [];
  tr.fetchAll = () => new Promise<DrawingsResponse>((resolve) => waits.push(resolve));
  store.load({ epoch: 'e1', revision: 5, drawings: [{ ...line('line-0001'), revision: 1 }] });
  const a = store.connected();
  const b = store.connected();
  // 先叫的那一次被伺服器比較晚處理（別台已經刪了那條，版本 7）、先回來；後叫的那一次拿到比較舊的（版本 6）、後回來
  waits[0]!({ epoch: 'e1', revision: 7, drawings: [] });
  await a;
  waits[1]!({ epoch: 'e1', revision: 6, drawings: [{ ...line('line-0001'), revision: 1 }] });
  await b;
  assert.deepEqual(store.list('SIM:9101'), []);
});

test('R2-1 連線斷了（disconnected）：還沒有結果的可能沒到，之後新下的只排隊，connected() 照順序送', async () => {
  const tr = transport();
  const { store } = await open(tr);
  store.create(line('first-001'));            // 送出去了，結果沒回來（連線其實斷了）
  store.disconnected();
  store.create(line('second-01'));            // 新連線已經能送、connected() 還沒叫
  const order = () => tr.sent.map((m) => 'drawing' in m.command ? m.command.drawing.id : m.command.id);
  assert.deepEqual(order(), ['first-001'], '第二條沒插隊');
  await store.connected();
  assert.deepEqual(order(), ['first-001', 'first-001', 'second-01']);
  // 沒有排隊的時候斷線，之後照常直接送
  const other = await open(transport());
  other.store.disconnected();
  other.store.create(line('third-001'));
  assert.equal(other.tr.sent.length, 1);
});

test('R2-3 從裝置讀回排隊的指令：連線已經能送、connected() 還沒叫時新下的也只排隊', async () => {
  const tr = transport();
  const persistence = memory();
  tr.online = false;
  const first = await open(tr, persistence);
  first.store.create(line('first-001'));
  await settle();
  tr.online = true;
  const second = await open(tr, persistence);
  second.store.create(line('second-01'));
  assert.equal(tr.sent.length, 0, '讀回的還沒送，新的不插隊');
  await second.store.connected();
  assert.deepEqual(tr.sent.map((m) => 'drawing' in m.command ? m.command.drawing.id : m.command.id), ['first-001', 'second-01']);
});

// ── 畫線第 4 段：接上主程式時處理的 backlog ─────────────────────────────

const idsOf = (sent: readonly DrawingCommandMessage[]) => sent.map((m) => ('drawing' in m.command ? `${m.command.op}:${m.command.drawing.id}` : `${m.command.op}:${m.command.id}`));
const ok = (id: string, revision: number, drawing?: Drawing): DrawingResult => ({ ok: true, id, revision, lineRevision: revision, deleted: false, ...(drawing ? { drawing } : {}) });

test('backlog internal 之後的順序：update 甲 internal、update 乙成功，最後留下乙，甲不再送', async () => {
  const tr = transport();
  const store = await DrawingStore.open({ transport: tr, now: () => T0, newId: () => `op${String(++ids).padStart(6, '0')}`, retryMs: 5 });
  store.load({ epoch: 'e1', revision: 1, drawings: [{ ...line('line-0001'), revision: 1 }] });
  const a = store.update(line('line-0001', { style: { color: 'c2', width: 1, dash: 'solid' } }))!;
  const b = store.update(line('line-0001', { style: { color: 'c3', width: 1, dash: 'solid' } }))!;
  store.result(a, { ok: false, code: 'internal' });
  store.result(b, ok('line-0001', 2, { ...line('line-0001', { style: { color: 'c3', width: 1, dash: 'solid' } }), revision: 2 }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(store.pendingCount, 0, '甲過時了，不重送');
  assert.deepEqual(idsOf(tr.sent), ['update:line-0001', 'update:line-0001']);
  assert.equal(store.get('line-0001')!.style.color, 'c3');
});

test('backlog internal 之後的順序：建立甲 internal、之後的修改被拒絕（找不到）也留著；新下的只排隊；送出去的都有結果才整批照順序重送', async () => {
  const tr = transport();
  const rejects: DrawingReject[] = [];
  const store = await DrawingStore.open({ transport: tr, now: () => T0, newId: () => `op${String(++ids).padStart(6, '0')}`, retryMs: 5 });
  store.onReject((r) => rejects.push(r));
  const c = store.create(line('line-0002'))!;
  const u = store.update(line('line-0002', { locked: true }))!;
  const other = store.create(line('line-0003'))!;
  store.result(c, { ok: false, code: 'internal' });
  store.create(line('line-0004')); // internal 之後新下的：只排隊
  assert.equal(tr.sent.length, 3, '第四條沒送');
  store.result(u, { ok: false, code: 'unknownDrawing' });
  assert.deepEqual(rejects, [], '前面同一條在等重送：不當成被拒絕');
  assert.equal(store.get('line-0002')!.locked, true, '畫面照自己的');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(tr.sent.length, 3, '第三條還沒有結果：先不重送（不然會和路上的交錯）');
  store.result(other, ok('line-0003', 1, { ...line('line-0003'), revision: 1 }));
  assert.deepEqual(idsOf(tr.sent.slice(3)), ['create:line-0002', 'update:line-0002', 'create:line-0004'], '照原本的順序');
});

test('backlog 給畫面的線是唯讀的：改 list()、get() 拿到的不會改到存檔；推播、整份、存檔讀回來的也一樣', async () => {
  const persistence = memory();
  const { store } = await open(transport(), persistence);
  store.create(line('line-0005'));
  store.load({ epoch: 'e1', revision: 1, drawings: [{ ...line('line-0006'), revision: 1 }] });
  store.applyChange({ revision: 2, drawings: [{ ...line('line-0007'), revision: 1 }], deleted: [] });
  for (const d of store.list('SIM:9101')) {
    assert.throws(() => { (d as { locked: boolean }).locked = true; }, TypeError);
    assert.throws(() => { (d.points[0] as { p: number }).p = 1; }, TypeError);
    assert.throws(() => { (d.style as { color: string }).color = 'c9'; }, TypeError);
  }
  await settle();
  const again = await open(transport(), persistence);
  assert.ok(Object.isFrozen(again.store.get('line-0005')!.points), '讀回來的也凍結');
});

test('backlog 救回一條其實還看得到的線：什麼都不送，畫面不換成刪除時的舊內容', async () => {
  const { store, tr } = await open();
  store.load({ epoch: 'e1', revision: 3, drawings: [{ ...line('line-0008', { locked: true }), revision: 3 }] });
  tr.sent.length = 0;
  assert.equal(store.restore({ drawing: { ...line('line-0008'), revision: 2 } }), undefined);
  assert.equal(tr.sent.length, 0);
  assert.equal(store.get('line-0008')!.locked, true);
});

test('backlog 沒變不寫：推來的是自己早就有的那一份（自己的回音）不寫進裝置；有變才寫', async () => {
  const persistence = memory();
  const { store } = await open(transport(), persistence);
  store.load({ epoch: 'e1', revision: 1, drawings: [{ ...line('line-0009'), revision: 1 }] });
  await settle();
  const before = persistence.saves;
  store.applyChange({ revision: 1, drawings: [{ ...line('line-0009'), revision: 1 }], deleted: [] });
  store.load({ epoch: 'e1', revision: 1, drawings: [{ ...line('line-0009'), revision: 1 }] });
  await settle();
  assert.equal(persistence.saves, before, '沒變');
  store.applyChange({ revision: 2, drawings: [{ ...line('line-0009', { hidden: true }), revision: 2 }], deleted: [] });
  await settle();
  assert.equal(persistence.saves, before + 1);
});

test('backlog 兩個分頁：晚拿到存檔的那一頁接過另一頁存的（排隊的指令接在後面、線照版本），再存', async () => {
  const persistence = memory();
  const tabA = await open(transport(), persistence);
  tabA.tr.online = false;
  tabA.store.load({ epoch: 'e1', revision: 4, drawings: [{ ...line('line-0010'), revision: 4 }] });
  tabA.store.create(line('from-tab-a'));
  await settle();
  const saved = structuredClone(persistence.saved);
  // B 頁開的時候拿不到存檔（A 頁拿著）：先只放記憶體，自己也離線畫了一條
  const trB = transport();
  trB.online = false;
  const tabB = await DrawingStore.open({ transport: trB, now: () => T0, newId: () => `op${String(++ids).padStart(6, '0')}` });
  tabB.create(line('from-tab-b'));
  // A 頁關了，B 頁拿到存檔：接過來
  tabB.adopt(saved);
  tabB.adopt(saved); // 同一份接兩次不重複
  assert.equal(tabB.pendingCount, 2);
  assert.deepEqual(ids_(tabB.list('SIM:9101')), ['from-tab-a', 'from-tab-b', 'line-0010']);
  trB.online = true;
  await tabB.connected();
  assert.deepEqual(idsOf(trB.sent), ['create:from-tab-b', 'create:from-tab-a']);
  // 看不懂的存檔：什麼都不接
  tabB.adopt({ format: 9 });
  assert.equal(tabB.pendingCount, 2);
});

test('第 5 段：batch 裡改很多條只通知一次（鎖定全部、刪除全部不逐條重擺），指令照樣逐條送', async () => {
  const { store, tr, changed } = await open();
  store.batch(() => { for (let i = 0; i < 5; i++) store.create(line(`line-b00${i}`)); });
  assert.deepEqual(changed, [['SIM:9101']]);
  assert.equal(tr.sent.length, 5);
  assert.equal(store.list('SIM:9101').length, 5);
  store.batch(() => { for (const d of store.list('SIM:9101')) store.remove(d.id); });
  assert.deepEqual(changed, [['SIM:9101'], ['SIM:9101']]);
  assert.equal(store.list('SIM:9101').length, 0);
});
