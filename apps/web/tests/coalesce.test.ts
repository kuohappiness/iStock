// 同時只跑一次的工作（apps/web/src/data/coalesce.ts，PR #234 第 3、4 輪）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Coalesced } from '../src/data/coalesce.ts';

/** 每次跑都停在那裡，等測試決定成功或失敗。 */
function controlled() {
  const runs: { ok: () => void; fail: (e: Error) => void }[] = [];
  const task = () => new Promise<void>((resolve, reject) => runs.push({ ok: resolve, fail: reject }));
  return { runs, task };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('跑的途中叫了好幾次：合成一次，排在後面跑；每次叫只等叫了之後開始的那一次', async () => {
  const { runs, task } = controlled();
  const c = new Coalesced(task);
  const done: string[] = [];
  void c.run().then(() => done.push('a'));
  await tick();
  void c.run().then(() => done.push('b'));
  void c.run().then(() => done.push('c'));
  await tick();
  assert.equal(runs.length, 1, '同時只跑一次');
  runs[0]!.ok();
  await tick();
  assert.deepEqual(done, ['a'], 'a 只等第一次');
  assert.equal(runs.length, 2, 'b、c 合成第二次');
  void c.run().then(() => done.push('d'));
  runs[1]!.ok();
  await tick();
  assert.deepEqual(done, ['a', 'b', 'c'], 'b、c 不等後面排進來的 d');
  runs[2]!.ok();
  await tick();
  assert.deepEqual(done, ['a', 'b', 'c', 'd']);
  assert.equal(runs.length, 3);
});

test('前一次失敗：等它的拿到錯，排在後面的照樣跑；停下來之後排著的不跑、直接當成做完', async () => {
  const { runs, task } = controlled();
  let stopped = false;
  const c = new Coalesced(task, () => stopped);
  const first = c.run();
  await tick();
  const second = c.run();
  runs[0]!.fail(new Error('逾時'));
  await assert.rejects(first, /逾時/);
  await tick();
  assert.equal(runs.length, 2, '失敗之後排著的照樣跑');
  runs[1]!.ok();
  await second;
  const third = c.run();
  await tick();
  const fourth = c.run();
  stopped = true;
  runs[2]!.ok();
  await third;
  await fourth;
  assert.equal(runs.length, 3, '停下來之後不再跑');
});
