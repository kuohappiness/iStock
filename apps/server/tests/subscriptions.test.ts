// 3-7 訂閱與額度（docs/tasks/skeleton.md 3a 第 2 點）。訂閱的管理用假的轉接器（記下每一次訂閱與退訂）；「切換時送出的是訂閱」用模擬行情跑核心。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AdapterResult, LiveKind } from '@istock/sdk';
import { createSubscriptionManager } from '../src/core/subscriptions.ts';
import { at, startHarness, tempDir } from './harness.ts';

function fakeAdapter(options: { quota?: number } = {}) {
  const active = new Set<string>();
  const calls: string[] = [];
  return {
    active, calls,
    async subscribe(instrument: string, kind: LiveKind): Promise<AdapterResult<void>> {
      calls.push(`+${instrument}|${kind}`);
      if (options.quota !== undefined && active.size >= options.quota) return { ok: false, error: { code: 'quotaExceeded', message: 'quota' } };
      active.add(`${instrument}|${kind}`);
      return { ok: true, value: undefined };
    },
    async unsubscribe(instrument: string, kind: LiveKind) {
      calls.push(`-${instrument}|${kind}`);
      active.delete(`${instrument}|${kind}`);
    },
  };
}

function manager(limit: number, adapter = fakeAdapter()) {
  let now = 1_000_000_000;
  const started: string[] = [];
  const m = createSubscriptionManager({
    adapter, limit, systemNow: () => now, retentionMicros: 300_000_000,
    events: { onStarted: (i, k) => started.push(`${i}|${k}`), onStopped() {} },
  });
  return { m, adapter, started, advance: (micros: number) => { now += micros; } };
}

const W = Array.from({ length: 25 }, (_, i) => `SIM:W${String(i).padStart(2, '0')}`);

test('3-7 三台裝置要同一檔，向來源只訂一次；都不要了，保留的時間到才退訂', async () => {
  const { m, adapter, advance } = manager(20);
  for (const device of ['d1', 'd2', 'd3']) m.setDemand(device, 'viewing', ['SIM:A001']);
  await m.settled();
  assert.deepEqual(adapter.calls, ['+SIM:A001|trade', '+SIM:A001|book']);
  for (const device of ['d1', 'd2', 'd3']) m.removeDevice(device);
  await m.settled();
  assert.equal(adapter.active.size, 2, '保留中');
  advance(299_000_000);
  m.tick();
  await m.settled();
  assert.equal(adapter.active.size, 2);
  advance(2_000_000);
  m.tick();
  await m.settled();
  assert.equal(adapter.active.size, 0);
  assert.deepEqual(adapter.calls.slice(2).sort(), ['-SIM:A001|book', '-SIM:A001|trade']);
});

test('3-7 額度 20、正在看 1 檔、自選股 25 檔：正在看的 2 個，自選股最近用過的 18 檔拿到成交，其餘 7 檔是快照', async () => {
  const { m, adapter, advance } = manager(20);
  // W20～W24 之前看過（越後面越近）：同一類裡最近用過的先拿，其餘照自選股的順序。
  for (const id of W.slice(20)) { m.setDemand('d1', 'viewing', [id]); advance(1_000_000); }
  m.setDemand('d1', 'viewing', ['SIM:V']);
  m.setWatchlistOrder(W);
  m.setDemand('watchlist', 'watchlist', W);
  await m.settled();
  const active = [...adapter.active].sort();
  assert.deepEqual(active.filter((u) => u.startsWith('SIM:V|')), ['SIM:V|book', 'SIM:V|trade']);
  const watchTrades = active.filter((u) => u.startsWith('SIM:W')).map((u) => u.split('|')[0]);
  assert.ok(active.filter((u) => u.startsWith('SIM:W')).every((u) => u.endsWith('|trade')), '自選股只訂成交');
  assert.deepEqual(watchTrades, [...W.slice(0, 13), ...W.slice(20)].sort());
  assert.deepEqual(W.filter((id) => m.mode(id) === 'snapshot'), W.slice(13, 20));
  assert.ok(W.filter((id) => !W.slice(13, 20).includes(id)).every((id) => m.mode(id) === 'realtime'));
  assert.equal(m.mode('SIM:V'), 'realtime');
});

test('3-7 正在看的那檔不會被退：額度變小、或來源回報額度用完時，退的是比它低的', async () => {
  const { m, adapter } = manager(20, fakeAdapter({ quota: 10 }));
  m.setWatchlistOrder(W);
  m.setDemand('watchlist', 'watchlist', W);
  await m.settled();
  assert.equal(adapter.active.size, 10, '來源回報額度用完：以當時訂到的個數為準');
  assert.equal(m.limit, 10);
  m.setDemand('d1', 'viewing', ['SIM:V']);
  await m.settled();
  assert.ok(adapter.active.has('SIM:V|trade') && adapter.active.has('SIM:V|book'));
  assert.equal(adapter.active.size, 10);
  m.setLimit(2);
  await m.settled();
  assert.deepEqual([...adapter.active].sort(), ['SIM:V|book', 'SIM:V|trade']);
  assert.ok(W.every((id) => m.mode(id) === 'snapshot'));
});

test('3-7 切到一檔沒有訂閱的：向來源送出的是訂閱，不是快照的查詢', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('10:00:00') });
  await h.settle();
  const id = h.sim.market.instruments[12]!.id;
  const before = h.adapterCalls.length;
  h.core.setDemand('d1', 'viewing', [id]);
  await h.settle();
  await h.advance(at('10:00:05'));
  const calls = h.adapterCalls.slice(before);
  assert.deepEqual(calls.filter((c) => c.kind === 'subscribe').map((c) => c.instrument), [id, id]);
  assert.equal(calls.filter((c) => c.kind === 'snapshots').length, 0);
  // 第一筆即時資料到之前，畫面先用全市場快照裡的那一檔。
  assert.ok(h.core.snapshots.get(id));
  await h.stop();
});
