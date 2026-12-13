// 刪除群組的 10 秒復原（docs/tasks/first-release-batch1.md 3b 第 2 點、B1-3-5 的裝置那一半）：假的計時器，不等真的 10 秒。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WatchlistResult } from '@istock/sdk';
import { PendingDeletes, UNDO_MS } from '../src/data/pending-delete.ts';

function setup(reply: (groupId: string, revision: number) => Promise<WatchlistResult> = async () => ({ ok: true })) {
  let clock = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let next = 1;
  const sent: [string, number][] = [];
  let changes = 0;
  const pending = new PendingDeletes(
    (groupId, revision) => { sent.push([groupId, revision]); return reply(groupId, revision); },
    () => { changes++; },
    { set: (fn, ms) => { const id = next++; timers.set(id, { at: clock + ms, fn }); return id; }, clear: (h) => { timers.delete(h as number); } },
  );
  const advance = async (ms: number) => {
    clock += ms;
    for (const [id, t] of [...timers]) if (t.at <= clock) { timers.delete(id); t.fn(); }
    await new Promise((r) => setImmediate(r));
  };
  return { pending, sent, advance, changes: () => changes, timers };
}

test('B1-3-5 確認之後先藏起來，10 秒內不送；10 秒到了才送，帶確認時的 revision', async () => {
  const { pending, sent, advance, changes } = setup();
  const handle = pending.schedule('g1', 7);
  assert.equal(pending.hidden('g1'), true);
  assert.equal(changes(), 1);
  await advance(UNDO_MS - 1);
  assert.deepEqual(sent, []);
  await advance(1);
  assert.deepEqual(sent, [['g1', 7]]);
  assert.deepEqual(await handle.outcome, { ok: true, sent: true });
  assert.equal(pending.hidden('g1'), false);
  assert.equal(handle.undo(), false, '送出去之後復原不了');
});

test('B1-3-5 10 秒內按復原：不送、群組又出現；之後時間到了也不送', async () => {
  const { pending, sent, advance } = setup();
  const handle = pending.schedule('g1', 3);
  await advance(5_000);
  assert.equal(handle.undo(), true);
  assert.equal(pending.hidden('g1'), false);
  assert.deepEqual(await handle.outcome, { ok: false, reason: 'undone', sent: false });
  await advance(UNDO_MS);
  assert.deepEqual(sent, []);
  assert.equal(handle.undo(), false);
});

test('B1-3-5 切到背景（flushAll）時馬上送，之後時間到了不再送一次', async () => {
  const { pending, sent, advance } = setup();
  pending.schedule('g1', 1);
  pending.schedule('g2', 2);
  await advance(1_000);
  pending.flushAll();
  assert.deepEqual(sent, [['g1', 1], ['g2', 2]]);
  await advance(UNDO_MS);
  assert.equal(sent.length, 2);
});

test('送出去了、回應還沒到：還是藏著，也復原不了；伺服器拒絕（revision 舊了）就再出現，帶原因', async () => {
  let answer!: (r: WatchlistResult) => void;
  const { pending, advance } = setup(() => new Promise((r) => { answer = r; }));
  const handle = pending.schedule('g1', 4);
  handle.sendNow();
  await advance(0);
  assert.equal(pending.hidden('g1'), true);
  assert.equal(handle.undo(), false);
  answer({ ok: false, reason: 'staleRevision' });
  assert.deepEqual(await handle.outcome, { ok: false, reason: 'staleRevision', sent: true });
  assert.equal(pending.hidden('g1'), false);
});

test('送不出去（丟出錯誤）：群組再出現，不是當成刪掉了', async () => {
  const { pending } = setup(() => Promise.reject(new Error('斷線')));
  const handle = pending.schedule('g1', 4);
  handle.sendNow();
  const outcome = await handle.outcome;
  assert.equal(outcome.ok, false);
  assert.equal(pending.hidden('g1'), false);
});

test('同一個群組再確認一次：照原本的那一次，不重算 10 秒、不送兩次', async () => {
  const { pending, sent, advance } = setup();
  const first = pending.schedule('g1', 4);
  await advance(6_000);
  const second = pending.schedule('g1', 4);
  await advance(4_000);
  assert.deepEqual(sent, [['g1', 4]]);
  assert.deepEqual(await second.outcome, await first.outcome);
});

test('WL-1-2 移除股票用同一套：一批帶哪幾檔，entries 列出藏著的、送出去了沒；10 秒內復原不送，時間到才送', async () => {
  let clock = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let next = 1;
  const sent: [string, string[]][] = [];
  const pending = new PendingDeletes<{ groupId: string; instruments: Set<string> }>(
    async (key, batch) => { sent.push([key, [...batch.instruments]]); return { ok: true }; },
    () => {},
    { set: (fn, ms) => { const id = next++; timers.set(id, { at: clock + ms, fn }); return id; }, clear: (h) => { timers.delete(h as number); } },
  );
  const advance = async (ms: number) => {
    clock += ms;
    for (const [id, t] of [...timers]) if (t.at <= clock) { timers.delete(id); t.fn(); }
    await new Promise((r) => setImmediate(r));
  };
  const a = pending.schedule('g1#1', { groupId: 'g1', instruments: new Set(['TW:9101', 'TW:9102']) });
  assert.deepEqual([...pending.entries()].map((e) => [e.key, e.payload.groupId, [...e.payload.instruments], e.sent]), [['g1#1', 'g1', ['TW:9101', 'TW:9102'], false]]);
  await advance(UNDO_MS - 1);
  assert.equal(a.undo(), true);
  assert.deepEqual([...pending.entries()], []);
  await advance(UNDO_MS);
  assert.deepEqual(sent, [], '復原了：伺服器沒收到移除');
  pending.schedule('g1#2', { groupId: 'g1', instruments: new Set(['TW:9103']) });
  await advance(UNDO_MS);
  assert.deepEqual(sent, [['g1#2', ['TW:9103']]]);
});

test('交給 send 了、send 還排在別的後面（cancelQueued 答應）：按復原照樣復原、又出現；cancelQueued 不答應的復原不了（自選股第 5 段）', async () => {
  let started = false;
  let answer!: (r: WatchlistResult) => void;
  let changes = 0;
  const asked: number[] = [];
  const pending = new PendingDeletes<number>(
    () => new Promise((r) => { answer = r; }),
    () => { changes++; },
    undefined,
    (payload) => { asked.push(payload); return !started; },
  );
  const queued = pending.schedule('a', 1);
  queued.sendNow();
  assert.equal(pending.hidden('a'), true);
  assert.equal(queued.undo(), true, '還沒開始：復原得了');
  assert.deepEqual(asked, [1]);
  assert.equal(pending.hidden('a'), false);
  assert.deepEqual(await queued.outcome, { ok: false, reason: 'undone', sent: false });
  const before = changes;
  answer({ ok: false, reason: 'undone' });
  await new Promise((r) => setImmediate(r));
  assert.equal(pending.hidden('a'), false);
  assert.ok(changes >= before);
  // 已經開始送的：復原不了，照樣藏著等結果
  const running = pending.schedule('b', 2);
  running.sendNow();
  started = true;
  assert.equal(running.undo(), false);
  assert.equal(pending.hidden('b'), true);
  answer({ ok: true });
  assert.deepEqual(await running.outcome, { ok: true, sent: true });
});
