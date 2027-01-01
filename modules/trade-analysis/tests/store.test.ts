// 查過的放在記憶體（src/store.ts）：同樣的問法只問一次、換了新的一份才重問、沒查成的能再試。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AnalysisAccess, AnalysisReply, AnalysisState } from '@istock/sdk';
import { createStore } from '../src/store.ts';

const settle = () => new Promise<void>((done) => { setImmediate(done); });
function kit() {
  let state = { revision: 'r1' } as AnalysisState;
  const listeners = new Set<() => void>();
  const waiting: { kind: string; ask: unknown; answer: (r: AnalysisReply) => void }[] = [];
  let changes = 0;
  const access = {
    state: () => state,
    onChange: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    query: (kind: string, ask: unknown) => new Promise<AnalysisReply>((answer) => { waiting.push({ kind, ask, answer }); }),
  } as unknown as AnalysisAccess;
  const store = createStore(access, () => { changes++; });
  return {
    store, listeners, waiting, changes: () => changes,
    revise(revision: string | null, outdated = false) { state = { revision, ...(outdated ? { outdated } : {}) } as AnalysisState; for (const fn of listeners) fn(); },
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

test('一直換期間：記憶體裡只留最近的二十幾份；一次畫就用到很多份的不丟，不然會一直重問', async () => {
  const k = kit();
  const get = (i: number) => k.store.get('report', { selection: 'all', from: `2026-01-${i}` as never });
  for (let i = 0; i < 40; i++) { k.store.begin(); get(i); await k.answer(i); }
  k.store.begin();
  get(39);
  assert.equal(k.waiting.length, 0, '最近的還在');
  k.store.begin();
  get(0);
  assert.equal(k.waiting.length, 1, '最早的丟掉了');
  await k.answer(0);
  k.store.begin();
  for (let i = 100; i < 140; i++) get(i);
  for (let i = 100; i < 140; i++) await k.answer(i);
  k.store.begin();
  for (let i = 100; i < 140; i++) assert.equal(get(i).fresh, true);
  assert.equal(k.waiting.length, 0);
});

test('排隊的時候換到別處、換了新的一份：還沒送出去的不送；回來要用時再問', async () => {
  const k = kit();
  k.store.begin();
  for (const limit of [0.03, 0.04, 0.05]) k.store.get('stopLoss', { limit });
  k.store.begin();
  k.store.get('episode', { id: 7 });
  await k.answer('3%');
  assert.deepEqual(k.waiting.map((w) => w.kind), ['episode'], '沒有先問完 4%、5%');
  k.store.get('paths', { ids: [7] });
  k.revise('r2');
  await k.answer('舊的一段');
  assert.deepEqual(k.waiting, [], '舊的 id 不拿去問新的一份');
  k.store.begin();
  k.store.get('stopLoss', { limit: 0.04 });
  assert.deepEqual(k.waiting.map((w) => w.ask), [{ limit: 0.04 }]);
});

test('伺服器有新的還沒算：叫一次就好；等的時候算完、又有更新的，再畫一次讓它再叫；狀態沒動過的不一直叫', async () => {
  const k = kit();
  k.revise(null, true);
  k.store.wake();
  k.store.wake();
  assert.deepEqual(k.waiting.map((w) => [w.kind, w.ask]), [['report', { selection: 'all' }]]);
  let told = k.changes();
  for (const code of ['notReady', 'disconnected', 'timeout', 'busy']) { await k.refuse(code); k.store.wake(); }
  assert.equal(k.changes(), told, '沒送出去、沒有開始算：等伺服器送新的狀態來');
  // 算完了還是有新的（算到一半又變了）：那時候畫的還在等，沒有叫到
  for (const [revision, answer] of [[null, () => k.refuse('notReady')], ['r1', () => k.answer('舊')]] as const) {
    k.revise(revision, true);
    told = k.changes();
    k.store.wake();
    await answer();
    assert.equal(k.changes(), ++told, '再畫一次');
    k.store.wake();
    assert.equal(k.waiting.length, 1, '叫得到了');
  }
  k.revise('r2');
  told = k.changes();
  await k.refuse('stale');
  assert.equal(k.changes(), told, '算好了，沒有更新的');
  k.store.wake();
  k.revise(null, true);
  told = k.changes();
  k.store.dispose();
  await k.refuse('notReady');
  assert.equal(k.changes(), told, '離開這一頁了');
});
