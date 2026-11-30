// 關機（docs/tasks/skeleton.md 3a 第 6 點「正常關機時先寫完」）：刷新全市場快照到一半、來源一直不回時，關機照樣做完、儲存照樣關。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, startHarness, tempDir } from './harness.ts';

const within = <T>(promise: Promise<T>, ms: number) => Promise.race([
  promise.then(() => 'done' as const),
  new Promise<'stuck'>((resolve) => { const t = setTimeout(() => resolve('stuck'), ms); t.unref(); }),
]);

/** 等到條件成立（最多 ms 毫秒）。 */
async function until(cond: () => boolean, ms = 5_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 2));
  return cond();
}

test('全市場快照刷新到一半時關機：stop() 做完，之後的批次不再查', async (t) => {
  // 08:40 啟動時刷新一次，08:45 照排好的再一次；09:05 是下一次。
  const h = await startHarness({ dir: tempDir(t), start: at('08:40:00'), sim: { instruments: 1600 } });
  await h.settle();
  await h.advance(at('09:04:58'), 2_000_000);
  await h.settle();
  const before = h.adapterCalls.filter((c) => c.kind === 'snapshots').length;
  // 09:05 是排好的刷新時間：1,600 檔分 4 批，第一批送出去之後收到結束的訊號。
  h.clock.set(at('09:05:00'));
  await h.core.tick();
  // 刷新先把時間記進查詢的帳（背景執行緒寫完）才送第一批。
  assert.ok(await until(() => h.adapterCalls.filter((c) => c.kind === 'snapshots').length - before >= 1), '第一批送出去了');
  assert.equal(h.adapterCalls.filter((c) => c.kind === 'snapshots').length - before, 1, '只送了第一批');
  assert.equal(await within(h.core.stop(), 10_000), 'done');
  assert.equal(h.adapterCalls.filter((c) => c.kind === 'snapshots').length - before, 1, '停掉之後不再查下一批');
  assert.equal(h.core.scheduler.status().queued, 0);
});

test('來源的查詢一直不回時關機：最多等一下就往下做，儲存照樣關', async (t) => {
  // 09:00 啟動時刷新一次（算在 08:45 那個時段），09:05 照排好的再刷新。
  const h = await startHarness({ dir: tempDir(t), start: at('09:00:00') });
  await h.settle();
  const before = h.adapterCalls.filter((c) => c.kind === 'snapshots').length;
  // 之後的快照查詢永遠不回。
  h.sim.snapshots = () => new Promise(() => {});
  h.clock.set(at('09:05:00'));
  await h.core.tick();
  assert.ok(await until(() => h.adapterCalls.filter((c) => c.kind === 'snapshots').length > before), '09:05 的查詢送出去了、一直在等');
  const started = Date.now();
  assert.equal(await within(h.core.stop(), 15_000), 'done');
  assert.ok(Date.now() - started < 12_000, `${Date.now() - started} 毫秒`);
});
