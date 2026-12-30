// 查過的放在記憶體（src/store.ts）：同樣的問法只問一次、換了新的一份才重問、沒查成的能再試。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AnalysisAccess, AnalysisReply, AnalysisState } from '@istock/sdk';
import { createStore } from '../src/store.ts';

const settle = () => new Promise<void>((done) => { setImmediate(done); });
function kit() {
  let revision: string | null = 'r1';
  const listeners = new Set<() => void>();
  const waiting: { kind: string; ask: unknown; answer: (r: AnalysisReply) => void }[] = [];
  let changes = 0;
  const access = {
    state: () => ({ revision }) as AnalysisState,
    onChange: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    query: (kind: string, ask: unknown) => new Promise<AnalysisReply>((answer) => { waiting.push({ kind, ask, answer }); }),
  } as unknown as AnalysisAccess;
  const store = createStore(access, () => { changes++; });
  return {
    store, listeners, waiting, changes: () => changes,
    revise(next: string | null) { revision = next; for (const fn of listeners) fn(); },
    async answer(value: unknown) { waiting.shift()!.answer({ ok: true, value } as AnalysisReply); await settle(); },
    async refuse(code: string) { waiting.shift()!.answer({ ok: false, code } as AnalysisReply); await settle(); },
    report: () => store.get('report', { selection: 'all' }) as { value?: unknown; fresh: boolean; error?: string },
  };
}

test('同樣的問法只問一次，回來之後直接拿；一次只問一個，照順序', async () => {
  const k = kit();
  assert.deepEqual(k.report(), { fresh: false });
  k.report();
  k.store.get('report', { selection: 'long' });
  assert.equal(k.waiting.length, 1);
  await k.answer('一');
  assert.deepEqual(k.report(), { fresh: true, value: '一' });
  assert.deepEqual(k.waiting.map((w) => w.ask), [{ selection: 'long' }]);
  assert.equal(k.changes(), 1);
});

test('換了新的一份：報表先留著舊的再換；段的明細馬上丟掉（id 換了）', async () => {
  const k = kit();
  k.report();
  await k.answer('舊');
  k.store.get('episode', { id: 5 });
  await k.answer('第五段');
  k.revise('r2');
  assert.deepEqual(k.report(), { fresh: false, value: '舊' });
  await k.answer('新');
  assert.deepEqual(k.report(), { fresh: true, value: '新' });
  assert.equal(k.store.get('episode', { id: 5 }).value, undefined);
});

test('等的時候換了新的一份：那一次不算沒查成，再問一次', async () => {
  const k = kit();
  k.report();
  k.revise('r2');
  await k.refuse('stale');
  assert.deepEqual(k.report(), { fresh: false });
  assert.equal(k.waiting.length, 1);
  await k.answer('新');
  assert.deepEqual(k.report(), { fresh: true, value: '新' });
});

test('換了新的一份之後，舊的那一份才回來：不當成現在的，再問一次', async () => {
  const k = kit();
  k.report();
  k.revise('r2');
  await k.answer('舊');
  assert.deepEqual(k.report(), { fresh: false, value: '舊' });
  await k.answer('新');
  assert.deepEqual(k.report(), { fresh: true, value: '新' });
});

test('沒查成：不會自己一直重問；按「再試一次」或下一次通知才問', async () => {
  const k = kit();
  k.report();
  await k.refuse('disconnected');
  assert.deepEqual(k.report(), { fresh: false, error: 'disconnected' });
  assert.equal(k.waiting.length, 0);
  k.store.retry();
  k.report();
  await k.refuse('timeout');
  k.revise('r1');
  k.report();
  await k.answer('好了');
  assert.deepEqual(k.report(), { fresh: true, value: '好了' });
});

test('拿舊的在畫、新的沒查成：說得出來；這一次沒用到的不算，查成就沒事', async () => {
  const k = kit();
  k.report();
  await k.answer('舊');
  k.revise('r2');
  k.store.begin();
  k.report();
  assert.equal(k.store.old(), false, '還在等');
  await k.refuse('failed');
  k.store.begin();
  assert.equal(k.store.old(), false, '這一次沒用到');
  k.report();
  assert.equal(k.store.old(), true);
  k.store.retry();
  k.report();
  await k.answer('新');
  k.store.begin();
  k.report();
  assert.equal(k.store.old(), false);
});

test('伺服器說沒有了：全部清掉。關掉這一頁：不再聽、晚到的不叫重畫', async () => {
  const k = kit();
  k.report();
  await k.answer('一');
  k.revise(null);
  assert.equal(k.report().value, undefined);
  const before = k.changes();
  k.store.dispose();
  assert.equal(k.listeners.size, 0);
  await k.answer('晚到');
  assert.equal(k.changes(), before);
});

test('一直換期間：記憶體裡只留最近的二十幾份', async () => {
  const k = kit();
  for (let i = 0; i < 40; i++) { k.store.get('report', { selection: 'all', from: `2026-01-${i}` as never }); await k.answer(i); }
  k.store.get('report', { selection: 'all', from: '2026-01-39' as never });
  assert.equal(k.waiting.length, 0, '最近的還在');
  k.store.get('report', { selection: 'all', from: '2026-01-0' as never });
  assert.equal(k.waiting.length, 1, '最早的丟掉了');
});
