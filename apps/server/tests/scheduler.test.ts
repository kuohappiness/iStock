// 3-8 查詢的排程（docs/tasks/skeleton.md 3a 第 5 點與〈永豐的使用限制〉）。模擬行情的限制設小：排程器守住的話，模擬行情一次都不會回「超過限制」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClock, createSimAdapter, DEFAULT_CONFIG } from '@istock/adapter-sim';
import type { ManualClock, SimAdapterConfig } from '@istock/adapter-sim';
import type { Bar, Snapshot } from '@istock/sdk';
import { createScheduler } from '../src/core/scheduler.ts';
import type { HaltStore, SchedulerLimits } from '../src/core/scheduler.ts';
import { openStorage } from '../src/storage/storage.ts';
import type { Storage } from '../src/storage/storage.ts';
import { at, DAY, manualTimers, tempDir } from './harness.ts';

function setup(sim: Partial<SimAdapterConfig>, limits: Partial<SchedulerLimits>, halts: HaltStore = memoryHalts()) {
  const clock = createClock({ kind: 'manual', day: DAY }) as ManualClock;
  clock.set(at('10:00:00'));
  const adapter = createSimAdapter({ config: { ...DEFAULT_CONFIG, instruments: 30, ...sim }, clock, emit() {}, systemNow: () => clock.now() / 1000 });
  const timers = manualTimers(() => clock.now());
  const scheduler = createScheduler({ source: 'sim', limits, systemNow: () => clock.now(), timers, tradingDay: DAY, usage: () => adapter.usage(), halts });
  const results: string[] = [];
  /** 每一次真的送給模擬行情的時間（系統時鐘）。 */
  const sentAt: number[] = [];
  const history = (instrument: string, extra: { intradayBackfill?: string; key?: string } = {}) => scheduler.request<Bar[]>({
    kind: 'history.bar', key: extra.key ?? `history.bar|${instrument}|${DAY}`, estimateBytes: 1000, expectData: true,
    ...(extra.intradayBackfill ? { intradayBackfill: extra.intradayBackfill } : {}),
    isEmpty: (v) => v.length === 0,
    run: async () => { sentAt.push(clock.now()); const r = await adapter.historyBars({ instrument, interval: '1m', start: DAY, end: DAY }); results.push(r.ok ? (r.value.length ? 'ok' : 'empty') : r.error.code); return r; },
  });
  const snapshot = (ids: string[]) => scheduler.request<Snapshot[]>({
    kind: 'snapshot', key: `snapshot|${ids.join(',')}`, estimateBytes: ids.length * 300, expectData: true, isEmpty: (v) => v.length === 0,
    run: async () => { sentAt.push(clock.now()); const r = await adapter.snapshots(ids); results.push(r.ok ? (r.value.length ? 'ok' : 'empty') : r.error.code); return r; },
  });
  /** 時鐘走 step 毫秒、觸發到了的計時器，重複 n 次。 */
  const run = async (n: number, stepMs = 100) => {
    for (let i = 0; i < n; i++) { clock.advance(stepMs * 1000); timers.fire(); await new Promise((r) => setImmediate(r)); }
  };
  return { clock, adapter, scheduler, results, sentAt, history, snapshot, run };
}

function memoryHalts(): HaltStore & { saved: unknown } {
  const store = {
    saved: undefined as unknown,
    load: async () => store.saved as never,
    save: async (s: unknown) => { store.saved = s; },
    clear: async () => { store.saved = undefined; },
  };
  return store;
}

test('3-8 一連串查詢不會超過短時間窗、盤中的次數與每日的流量；同樣的請求合併成一個', async () => {
  // 模擬行情：每 10 秒超過 4 次、K 線歷史一天超過 6 次就回「超過限制」。排程器用 3 次／10 秒、一天 5 次。
  const s = setup({ limits: { windowCount: 4, windowSeconds: 10, historyPerDay: 6 } }, { windowCount: 3, windowSeconds: 10, historyPerDay: 5 });
  await s.scheduler.start();
  const ids = s.adapter.market.instruments.slice(0, 8).map((i) => i.id);
  const outcomes = ids.map((id) => s.history(id));
  assert.equal(s.history(ids[0]!), outcomes[0], '同樣的請求（還在等）合併成同一個');
  await s.run(400);
  const done = await Promise.all(outcomes);
  assert.equal(done.filter((o) => o.ok).length, 5, '一天 5 次');
  assert.deepEqual(done.filter((o) => !o.ok).map((o) => !o.ok && o.code), ['historyPerDay', 'historyPerDay', 'historyPerDay']);
  assert.ok(!s.results.includes('rateLimited'), '模擬行情一次都沒有回超過限制');
  // 任何 10 秒裡最多 3 次。
  for (const t0 of s.sentAt) assert.ok(s.sentAt.filter((t) => t >= t0 && t < t0 + 10_000_000).length <= 3, String(s.sentAt));
  assert.ok(s.sentAt.at(-1)! - s.sentAt[0]! >= 10_000_000, '第 4 次等到短時間窗滑過去才送');
  assert.equal(s.results.length, 5);
});

test('3-8 每日的流量只用來源回報的上限的兩成：超過預算的不送', async () => {
  // 每日上限 10,000 位元組：排程器只用兩成（2,000）。
  const s = setup({ limits: { limitBytes: 10_000 } }, { windowCount: 50 });
  await s.scheduler.start();
  const ids = s.adapter.market.instruments.map((i) => i.id);
  let refused = 0;
  for (let i = 0; i < 20; i++) {
    const outcome = s.snapshot(ids.slice(i, i + 1));
    await s.run(1);
    const o = await outcome;
    if (!o.ok) { assert.equal(o.code, 'dailyBytes'); refused++; }
  }
  const usage = await s.adapter.usage();
  assert.ok(usage.ok && usage.value.bytes <= 2_000 + 500, `用了 ${usage.ok && usage.value.bytes} 位元組`);
  assert.ok(refused > 0);
  assert.ok(!s.results.includes('empty'));
});

test('3-8 回「超過限制」或空的結果：當天就不再查詢、狀態寫出來；重開之後還是停著；隔一個交易日才恢復', async (t) => {
  const dir = tempDir(t);
  for (const result of ['rateLimited', 'empty'] as const) {
    let storage: Storage = await openStorage({ dir });
    const halts = (st: Storage): HaltStore => ({ load: () => st.loadHalt('sim'), save: (h) => st.saveHalt(h), clear: () => st.clearHalt('sim') });
    const s = setup({ historyResult: result }, {}, halts(storage));
    await s.scheduler.start();
    const id = s.adapter.market.instruments[0]!.id;
    const first = s.history(id);
    await s.run(2);
    assert.deepEqual(await first, { ok: false, reason: 'halted', code: result === 'empty' ? 'empty' : 'rateLimited' });
    assert.equal(s.scheduler.status().halted?.reason, result);
    const calls = s.results.length;
    const again = s.history(s.adapter.market.instruments[1]!.id);
    await s.run(2);
    assert.deepEqual(await again, { ok: false, reason: 'halted' });
    assert.equal(s.results.length, calls, '停掉之後不再送');
    s.scheduler.stop();
    await storage.close();

    // 重開伺服器：停掉的狀態從 userdata.sqlite 讀回來。
    storage = await openStorage({ dir });
    const restarted = setup({}, {}, halts(storage));
    await restarted.scheduler.start();
    assert.equal(restarted.scheduler.halted, true);
    const blocked = restarted.history(id);
    await restarted.run(2);
    assert.deepEqual(await blocked, { ok: false, reason: 'halted' });
    assert.equal(restarted.results.length, 0);
    // 隔一個交易日才恢復。
    await restarted.scheduler.newTradingDay('2026-12-02');
    assert.equal(restarted.scheduler.halted, false);
    assert.equal(await storage.loadHalt('sim'), undefined);
    restarted.scheduler.stop();
    await storage.close();
  }
});

test('3-8 盤中同一檔第二次回補被擋下', async () => {
  const s = setup({}, {});
  await s.scheduler.start();
  const id = s.adapter.market.instruments[2]!.id;
  const first = s.history(id, { intradayBackfill: id, key: 'a' });
  await s.run(2);
  assert.equal((await first).ok, true);
  const second = s.history(id, { intradayBackfill: id, key: 'b' });
  await s.run(2);
  assert.deepEqual(await second, { ok: false, reason: 'backfillUsed' });
  assert.equal(s.results.length, 1);
});
