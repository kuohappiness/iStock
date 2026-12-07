// 關機（docs/tasks/skeleton.md 3a 第 6 點「正常關機時先寫完」）：刷新全市場快照到一半、來源一直不回時，關機照樣做完、儲存照樣關。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MarketData } from '@istock/sdk';
import { createClock, createSimAdapter, DEFAULT_CONFIG } from '@istock/adapter-sim';
import type { ManualClock, SimAdapter } from '@istock/adapter-sim';
import { createCalendar, holidayTables } from '../src/core/calendar.ts';
import { createCore } from '../src/core/core.ts';
import { at, manualTimers, openTestStorage, startHarness, tempDir } from './harness.ts';
import { startServer } from './server-harness.ts';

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
  const slotBefore = h.core.scheduler.lastSnapshotSlot;
  // 09:05 是排好的刷新時間：1,600 檔分 4 批，第一批送出去之後收到結束的訊號。第一批的回應等關機開始了才回來
  // （不然機器忙的時候，第一批回來、第二批送出去了才輪到測試看）。
  const real = h.sim.snapshots.bind(h.sim);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  h.sim.snapshots = async (ids) => { await gate; return real(ids); };
  h.clock.set(at('09:05:00'));
  await h.core.tick();
  // 刷新先把時間記進查詢的帳（背景執行緒寫完）才送第一批。
  assert.ok(await until(() => h.adapterCalls.filter((c) => c.kind === 'snapshots').length - before >= 1), '第一批送出去了');
  assert.equal(h.adapterCalls.filter((c) => c.kind === 'snapshots').length - before, 1, '只送了第一批');
  const stopping = within(h.core.stop(), 10_000);
  release();
  assert.equal(await stopping, 'done');
  assert.equal(h.adapterCalls.filter((c) => c.kind === 'snapshots').length - before, 1, '停掉之後不再查下一批');
  assert.equal(h.core.scheduler.status().queued, 0);
  assert.equal(h.core.scheduler.lastSnapshotSlot, slotBefore, '沒查完：帳退回上一個時段，重開時 09:05 這個時段再查');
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

test('啟動到一半（還在等啟動時的快照刷新）就關機：stop() 之後 start() 不再把轉接器啟動', async (t) => {
  const dir = tempDir(t);
  const clock = createClock({ kind: 'manual', day: '2026-12-01' }) as ManualClock;
  clock.set(at('09:10:00'));
  const storage = await openTestStorage({ dir, systemNow: () => clock.now() });
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let snapshotCalls = 0;
  const core = createCore({
    createAdapter(emit: (data: MarketData) => void) {
      const sim = createSimAdapter({ config: { ...DEFAULT_CONFIG, instruments: 40 }, clock, emit, systemNow: () => clock.now() / 1000 });
      const wrapped = Object.create(sim) as SimAdapter;
      wrapped.start = () => { order.push('adapter.start'); sim.start(); };
      wrapped.stop = () => { order.push('adapter.stop'); sim.stop(); };
      // 啟動時的那一次刷新：來源要一點時間才回（等到測試放行）。
      wrapped.snapshots = async (ids) => { snapshotCalls++; await gate; return sim.snapshots(ids); };
      return wrapped;
    },
    clock, venue: 'SIM', calendar: createCalendar(holidayTables({ simHolidays: [] })), storage, quota: 50,
    systemNow: () => clock.now(), timers: manualTimers(() => clock.now()),
  });
  const started = core.start().then(() => 'done', (error: unknown) => `failed ${String(error)}`);
  assert.ok(await until(() => snapshotCalls > 0), '啟動時的刷新送出去了');
  const stopping = core.stop();
  release();
  assert.equal(await within(stopping, 10_000), 'done');
  assert.equal(await within(started, 10_000), 'done');
  assert.deepEqual(order, ['adapter.stop'], 'stop() 之後沒有再啟動轉接器');
});

test('8-1 補做：關機的順序是 onStop 的 hook → 核心停下 → onStopped 的 hook → 關 log；hook 丟錯也照樣做完', async (t) => {
  const dir = tempDir(t);
  const s = await startServer(t, {
    dir,
    server: {
      commands: (host) => {
        host.onStop(() => { host.log.info('test.before-core'); });
        host.onStopped(() => { host.log.info('test.after-core'); });
        host.onStopped(() => { throw new Error('boom'); });
        host.onStopped(() => { host.log.info('test.after-error'); });
        return {};
      },
    },
  });
  await s.stop('test');
  const events = readdirSync(join(dir, 'logs')).flatMap((f) => readFileSync(join(dir, 'logs', f), 'utf8').trim().split('\n')).filter(Boolean)
    .map((line) => (JSON.parse(line) as { event: string }).event)
    .filter((e) => ['test.before-core', 'core.stopped', 'test.after-core', 'server.stop-hook-failed', 'test.after-error', 'server.stopped'].includes(e));
  assert.deepEqual(events, ['test.before-core', 'core.stopped', 'test.after-core', 'server.stop-hook-failed', 'test.after-error', 'server.stopped']);
});
