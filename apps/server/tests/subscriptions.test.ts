// 3-7 訂閱與額度（docs/tasks/skeleton.md 3a 第 2 點）。訂閱的管理用假的轉接器（記下每一次訂閱與退訂）；「切換時送出的是訂閱」用模擬行情跑核心。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AdapterResult, LiveKind } from '@istock/sdk';
import type { Logger } from '../src/core/log.ts';
import { createSubscriptionManager } from '../src/core/subscriptions.ts';
import { at, manualTimers, startHarness, tempDir } from './harness.ts';

function fakeAdapter(options: { quota?: number; failing?: () => boolean } = {}) {
  const active = new Set<string>();
  const calls: string[] = [];
  return {
    active, calls,
    async subscribe(instrument: string, kind: LiveKind): Promise<AdapterResult<void>> {
      calls.push(`+${instrument}|${kind}`);
      if (options.failing?.()) return { ok: false, error: { code: 'disconnected', message: 'down' } };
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

test('大盤指數第 1 段：轉接器說這一檔只有成交（liveKinds，指數沒有五檔），正在看也只訂成交、只佔 1 個額度；不認得的（回 undefined）照常訂兩種', async () => {
  const adapter = { ...fakeAdapter(), liveKinds: (instrument: string): readonly LiveKind[] | undefined => (instrument === 'SIM:IX0001' ? ['trade'] : undefined) };
  const { m } = manager(3, adapter);
  m.setDemand('d1', 'viewing', ['SIM:IX0001', 'SIM:A001']);
  await m.settled();
  assert.deepEqual(adapter.calls.sort(), ['+SIM:A001|book', '+SIM:A001|trade', '+SIM:IX0001|trade']);
  assert.equal(m.mode('SIM:IX0001'), 'realtime');
  assert.deepEqual(m.units().map((u) => `${u.instrument}|${u.kind}`).sort(), ['SIM:A001|book', 'SIM:A001|trade', 'SIM:IX0001|trade'], '3 個額度剛好夠');
});

test('有人要的那幾檔：全部裝置、全部用途；給了用途只算那個用途（美股第 4 段先補正在看的）', () => {
  const { m } = manager(10);
  m.setDemand('d1', 'watchlist', ['SIM:W00', 'SIM:W01']);
  m.setDemand('d1', 'viewing', ['SIM:W01']);
  m.setDemand('d2', 'viewing', ['SIM:W02', 'SIM:W01']);
  assert.deepEqual([m.demandedList().sort(), m.demandedList('viewing').sort(), m.demandedList('alert')], [['SIM:W00', 'SIM:W01', 'SIM:W02'], ['SIM:W01', 'SIM:W02'], []]);
});

test('要的比額度多，沒分到的那一檔之前被要求晚一點再試：時間到了只重分一次，不是之後每一次 tick 都重分；有名額了照樣訂', async () => {
  let asked = 0;
  let busy = true;
  const fake = fakeAdapter();
  const adapter = {
    ...fake,
    liveKinds: (): readonly LiveKind[] => { asked++; return ['trade']; },
    subscribe: async (instrument: string, kind: LiveKind): Promise<AdapterResult<void>> => (busy && instrument === W[1] ? { ok: false, error: { code: 'rateLimited', message: 'later', retryAfterMs: 1000 } } : fake.subscribe(instrument, kind)),
  };
  const { m, advance } = manager(2, adapter);
  m.setWatchlistOrder(W.slice(0, 2));
  m.setDemand('d1', 'watchlist', W.slice(0, 2));
  await m.settled();
  // 等的時候名額被正在看的那一檔拿走
  m.setDemand('d1', 'viewing', ['SIM:V']);
  await m.settled();
  busy = false;
  advance(2_000_000);
  m.tick();
  asked = 0;
  for (let i = 0; i < 5; i++) m.tick();
  assert.equal(asked, 0);
  m.setLimit(3);
  await m.settled();
  assert.equal(m.mode(W[1]!), 'realtime');
});

test('失敗過幾次之後名額被別檔拿走：空出來時馬上再試，又失敗就照原來的間隔等，不從 1 秒重新算', async () => {
  let down = true;
  const adapter = { ...fakeAdapter({ failing: () => down }), liveKinds: (): readonly LiveKind[] => ['trade'] };
  const { m, advance } = manager(1, adapter);
  const asked = () => adapter.calls.filter((c) => c.startsWith(`+${W[0]}|`)).length;
  const step = async (micros: number) => { advance(micros); m.tick(); await m.settled(); };
  m.setDemand('d1', 'watchlist', [W[0]!]);
  await m.settled();
  for (const micros of [1_000_000, 2_000_000]) await step(micros);
  assert.equal(asked(), 3, '馬上、1 秒、2 秒');
  down = false;
  m.setDemand('d1', 'viewing', ['SIM:V']);
  await m.settled();
  await step(4_000_000);
  assert.equal(asked(), 3, '名額在正在看的那一檔手上');
  down = true;
  m.setDemand('d1', 'viewing', []);
  await m.settled();
  assert.equal(asked(), 4, '空出來馬上再試');
  await step(4_000_000);
  assert.equal(asked(), 4, '第 4 次失敗要等 8 秒');
  await step(4_000_000);
  assert.equal(asked(), 5);
});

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

test('3-7 額度 20、正在看 1 檔、自選股 25 檔：正在看的 2 個，自選股照順序前 18 檔拿到成交（最近看過的不插隊），其餘 7 檔是快照', async () => {
  const { m, adapter, advance } = manager(20);
  // W20～W24 之前看過：自選股這一類照自選股的順序、不看最近用過（docs/tasks/watchlist-editing.md 3.3 取代骨架 3-7 原本的「最近用過的先拿」）。
  for (const id of W.slice(20)) { m.setDemand('d1', 'viewing', [id]); advance(1_000_000); }
  m.setDemand('d1', 'viewing', ['SIM:V']);
  m.setWatchlistOrder(W);
  m.setDemand('watchlist', 'watchlist', W);
  await m.settled();
  const active = [...adapter.active].sort();
  assert.deepEqual(active.filter((u) => u.startsWith('SIM:V|')), ['SIM:V|book', 'SIM:V|trade']);
  const watchTrades = active.filter((u) => u.startsWith('SIM:W')).map((u) => u.split('|')[0]);
  assert.ok(active.filter((u) => u.startsWith('SIM:W')).every((u) => u.endsWith('|trade')), '自選股只訂成交');
  assert.deepEqual(watchTrades, W.slice(0, 18).sort());
  assert.deepEqual(W.filter((id) => m.mode(id) === 'snapshot'), W.slice(18));
  assert.ok(W.slice(0, 18).every((id) => m.mode(id) === 'realtime'));
  assert.equal(m.mode('SIM:V'), 'realtime');
});

test('美股第 2 段：台股和美股合起來最多 200 個；自選股照順序拿，美股不另外留，也不會擠掉排在前面的台股；正在看的美股先於自選股', async () => {
  const { m, adapter } = manager(200);
  const tw = Array.from({ length: 150 }, (_, i) => `SIM:T${i}`);
  const us = Array.from({ length: 100 }, (_, i) => `US:Q${i}`);
  const list = [...tw, ...us];
  m.setWatchlistOrder(list);
  m.setDemand('watchlist', 'watchlist', list);
  await m.settled();
  assert.deepEqual([...adapter.active].sort(), list.slice(0, 200).map((id) => `${id}|trade`).sort());
  m.setDemand('d1', 'viewing', ['US:Q99']);
  await m.settled();
  assert.equal(adapter.active.size, 200);
  assert.ok(adapter.active.has('US:Q99|trade') && adapter.active.has('US:Q99|book'));
  assert.deepEqual(list.filter((id) => m.mode(id) === 'snapshot'), [...us.slice(48, 99)], '讓出來的是排在最後的那兩檔');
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

test('3-7 訂閱一直失敗（斷線）：不會馬上一直重送；1 秒、2 秒、4 秒……再試，等的時候是快照模式；恢復之後訂到', async () => {
  let down = true;
  const { m, adapter, advance } = manager(20, fakeAdapter({ failing: () => down }));
  m.setDemand('d1', 'watchlist', ['SIM:A001']);
  await m.settled();
  assert.deepEqual(adapter.calls, ['+SIM:A001|trade'], '失敗一次就停下來等');
  assert.equal(m.mode('SIM:A001'), 'snapshot');
  const attempts: number[] = [];
  // 每 100 毫秒看一次，共 8 秒：再試的時間是 1、3、7 秒（等 1、2、4 秒）。
  for (let ms = 100; ms <= 8_000; ms += 100) {
    advance(100_000);
    m.tick();
    await m.settled();
    if (adapter.calls.length > attempts.length + 1) attempts.push(ms);
  }
  assert.deepEqual(attempts, [1_000, 3_000, 7_000]);
  down = false;
  advance(8_000_000);
  m.tick();
  await m.settled();
  assert.equal(m.mode('SIM:A001'), 'realtime');
  assert.equal(adapter.calls.length, 5);
});

test('3-7 換一檔時先退訂、退訂有回應了才送新的訂閱（來源先收到訂閱會回額度用完）', async () => {
  const order: string[] = [];
  let releaseUnsubscribe!: () => void;
  const adapter = {
    async subscribe(instrument: string, kind: LiveKind): Promise<AdapterResult<void>> { order.push(`+${instrument}|${kind}`); return { ok: true, value: undefined }; },
    unsubscribe(instrument: string, kind: LiveKind) {
      order.push(`-${instrument}|${kind}`);
      return new Promise<void>((resolve) => { releaseUnsubscribe = () => { order.push(`-${instrument}|${kind} 有回應`); resolve(); }; });
    },
  };
  const m = createSubscriptionManager({ adapter, limit: 1, systemNow: () => 0, retentionMicros: 0, events: { onStarted() {}, onStopped() {} } });
  m.setDemand('d1', 'watchlist', ['SIM:A001']);
  await m.settled();
  m.setDemand('d1', 'watchlist', ['SIM:B001']);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['+SIM:A001|trade', '-SIM:A001|trade'], '退訂還沒有回應：新的訂閱還沒送');
  releaseUnsubscribe();
  await m.settled();
  assert.deepEqual(order, ['+SIM:A001|trade', '-SIM:A001|trade', '-SIM:A001|trade 有回應', '+SIM:B001|trade']);
});

test('3-7 訂閱的回應比換檔慢：換走又換回來時，晚到的那一次不會把又要的那一檔退掉', async () => {
  // 來源收到就處理（訂到、退掉），只是第一次訂 A 的回應晚到。
  const active = new Set<string>();
  const calls: string[] = [];
  let releaseFirst!: () => void;
  let first = true;
  const adapter = {
    subscribe(instrument: string, kind: LiveKind): Promise<AdapterResult<void>> {
      calls.push(`+${instrument}`);
      active.add(`${instrument}|${kind}`);
      if (instrument === 'SIM:A001' && first) {
        first = false;
        return new Promise((resolve) => { releaseFirst = () => resolve({ ok: true, value: undefined }); });
      }
      return Promise.resolve({ ok: true, value: undefined });
    },
    async unsubscribe(instrument: string, kind: LiveKind) {
      calls.push(`-${instrument}`);
      active.delete(`${instrument}|${kind}`);
    },
  };
  const m = createSubscriptionManager({ adapter, limit: 1, systemNow: () => 0, retentionMicros: 0, events: { onStarted() {}, onStopped() {} } });
  m.setDemand('d1', 'watchlist', ['SIM:A001']);
  m.setDemand('d1', 'watchlist', ['SIM:B001']);
  await new Promise((resolve) => setImmediate(resolve));
  m.setDemand('d1', 'watchlist', ['SIM:A001']);
  await new Promise((resolve) => setImmediate(resolve));
  releaseFirst();
  await m.settled();
  assert.equal(m.mode('SIM:A001'), 'realtime');
  assert.deepEqual([...active], ['SIM:A001|trade'], `來源那邊也訂著（送出的順序 ${calls.join(' ')}）`);
});

/** 來源的呼叫可以卡住不回：hang 裡的那幾個（"+代號" 或 "-代號"）一直不回，其餘馬上回。 */
function stuckAdapter(hang: Set<string>) {
  const calls: string[] = [];
  const active = new Set<string>();
  const never = new Promise<never>(() => {});
  return {
    calls, active, hang,
    subscribe(instrument: string, kind: LiveKind): Promise<AdapterResult<void>> {
      calls.push(`+${instrument}`);
      if (hang.has(`+${instrument}`)) return never;
      active.add(`${instrument}|${kind}`);
      return Promise.resolve({ ok: true, value: undefined });
    },
    unsubscribe(instrument: string, kind: LiveKind): Promise<void> {
      calls.push(`-${instrument}`);
      if (hang.has(`-${instrument}`)) return never;
      active.delete(`${instrument}|${kind}`);
      return Promise.resolve();
    },
  };
}

function timedManager(adapter: ReturnType<typeof stuckAdapter>) {
  let now = 1_000_000_000;
  const timers = manualTimers(() => now);
  const m = createSubscriptionManager({ adapter, limit: 1, systemNow: () => now, timers, retentionMicros: 0, events: { onStarted() {}, onStopped() {} } });
  const step = async (micros: number) => {
    now += micros;
    timers.fire();
    m.tick();
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  return { m, step };
}

test('3-7 退訂一直沒有回應：等 10 秒就照樣送新的訂閱，之後的訂閱不會一直卡住', async () => {
  const adapter = stuckAdapter(new Set(['-SIM:A001']));
  const { m, step } = timedManager(adapter);
  m.setDemand('d1', 'watchlist', ['SIM:A001']);
  await step(0);
  m.setDemand('d1', 'watchlist', ['SIM:B001']);
  await step(9_000_000);
  assert.deepEqual(adapter.calls, ['+SIM:A001', '-SIM:A001'], '10 秒內照樣等退訂的回應');
  await step(1_000_000);
  assert.deepEqual(adapter.calls, ['+SIM:A001', '-SIM:A001', '+SIM:B001']);
  assert.equal(m.mode('SIM:B001'), 'realtime');
  // 之後換檔不用再等那一個。
  m.setDemand('d1', 'watchlist', ['SIM:C001']);
  await step(0);
  assert.equal(m.mode('SIM:C001'), 'realtime');
  assert.equal(await Promise.race([m.stop().then(() => 'done'), step(10_000_000).then(() => 'stuck')]), 'done', '關機也不會一直等');
});

test('3-7 訂閱一直沒有回應：10 秒後當成失敗，那一檔是快照模式、不佔額度，之後再試', async () => {
  const adapter = stuckAdapter(new Set(['+SIM:A001']));
  const { m, step } = timedManager(adapter);
  m.setDemand('d1', 'watchlist', ['SIM:A001']);
  await step(9_000_000);
  assert.deepEqual(m.units().map((u) => u.state), ['pending']);
  await step(1_000_000);
  assert.deepEqual(m.units(), [], '不再等它、不佔額度');
  assert.equal(m.mode('SIM:A001'), 'snapshot');
  // 來源恢復：再試的時候訂到。
  adapter.hang.clear();
  await step(1_000_000);
  assert.equal(m.mode('SIM:A001'), 'realtime');
  // 逾時的時候先退一次（來源那邊可能已經訂上了），再試的時候才再訂。
  assert.deepEqual(adapter.calls, ['+SIM:A001', '-SIM:A001', '+SIM:A001']);
});

/**
 * 來源照收到的順序處理每一個請求（訂閱馬上生效或失敗），只是回應可以晚到：
 * plan 是接下來每一次訂閱的劇本：ok 是來源有沒有訂上，respond 是回應馬上回、等放行（held）、還是一直不回。
 */
function orderedSource() {
  const active = new Set<string>();
  const calls: string[] = [];
  const held: (() => void)[] = [];
  const plan: { ok: boolean; respond: 'now' | 'held' | 'never' }[] = [];
  return {
    active, calls, held, plan,
    subscribe(instrument: string, kind: LiveKind): Promise<AdapterResult<void>> {
      calls.push(`+${instrument}`);
      const p = plan.shift() ?? { ok: true, respond: 'now' };
      if (p.ok) active.add(`${instrument}|${kind}`);
      const result: AdapterResult<void> = p.ok ? { ok: true, value: undefined } : { ok: false, error: { code: 'disconnected', message: 'down' } };
      if (p.respond === 'now') return Promise.resolve(result);
      if (p.respond === 'never') return new Promise(() => {});
      return new Promise((resolve) => held.push(() => resolve(result)));
    },
    unsubscribe(instrument: string, kind: LiveKind): Promise<void> {
      calls.push(`-${instrument}`);
      active.delete(`${instrument}|${kind}`);
      return Promise.resolve();
    },
  };
}

test('3-7 訂閱逾時之後：回應晚到（訂到了／失敗）或一直不回 × 晚到時沒人要、重試在等、重試成功、重試失敗，來源訂著的和管理員的都一致', async () => {
  const firsts = ['ok-late', 'fail-late', 'never'] as const;
  const whens = ['unwanted', 'retry-held-ok', 'retry-held-fail', 'retry-ok', 'retry-failed'] as const;
  for (const first of firsts) {
    for (const when of whens) {
      const source = orderedSource();
      const { m, step } = timedManager(source as unknown as ReturnType<typeof stuckAdapter>);
      const story = () => `${first} × ${when}：送出的順序 ${source.calls.join(' ')}`;
      /** 沒有東西在等回應的時候：來源訂著的，就是管理員的訂到了的那幾個。 */
      const consistent = (label: string) => {
        const managed = m.units().filter((u) => u.state === 'active').map((u) => `${u.instrument}|${u.kind}`).sort();
        assert.deepEqual([...source.active].sort(), managed, `${label}（${story()}）`);
      };
      source.plan.push(first === 'fail-late' ? { ok: false, respond: 'held' } : { ok: true, respond: first === 'never' ? 'never' : 'held' });
      m.setDemand('d1', 'watchlist', ['SIM:A001']);
      await step(10_000_000);
      assert.equal(m.mode('SIM:A001'), 'snapshot', story());
      // 第一次的回應晚到之前發生的事。
      if (when === 'unwanted') m.setDemand('d1', 'watchlist', []);
      else {
        source.plan.push({ ok: !when.endsWith('fail') && !when.endsWith('failed'), respond: when.startsWith('retry-held') ? 'held' : 'now' });
      }
      await step(1_000_000);
      // 第一次的回應這時才到，之後重試的回應也到了。
      for (const release of source.held.splice(0)) { release(); await step(0); }
      await step(0);
      consistent('晚到的都回來之後');
      // 之後再試都會成功。
      for (let i = 0; i < 4; i++) await step(5_000_000);
      consistent('再試之後');
      if (when !== 'unwanted') assert.equal(m.mode('SIM:A001'), 'realtime', story());
      m.setDemand('d1', 'watchlist', []);
      await step(1_000_000);
      await step(0);
      assert.deepEqual([...source.active], [], `沒人要之後來源那邊也退掉了（${story()}）`);
      assert.deepEqual(m.units(), []);
    }
  }
});

test('3-7 訂閱還在等回應時換走又換回來，新的那一次在逾時之前就訂到了：第一次逾時的時候不再退訂（不會把新的那一個退掉）', async () => {
  const source = orderedSource();
  const { m, step } = timedManager(source as unknown as ReturnType<typeof stuckAdapter>);
  source.plan.push({ ok: true, respond: 'never' });
  m.setDemand('d1', 'watchlist', ['SIM:A001']);
  await step(1_000_000);
  m.setDemand('d1', 'watchlist', []);
  await step(1_000_000);
  m.setDemand('d1', 'watchlist', ['SIM:A001']);
  await step(0);
  assert.equal(m.mode('SIM:A001'), 'realtime');
  // 第一次的訂閱到這時逾時。
  await step(9_000_000);
  assert.deepEqual(source.calls, ['+SIM:A001', '-SIM:A001', '+SIM:A001']);
  assert.deepEqual([...source.active], ['SIM:A001|trade'], '來源那邊還訂著');
  assert.equal(m.mode('SIM:A001'), 'realtime');
});

test('3-7 來源回報額度用完而調低的額度，10 分鐘後回到原本的', async () => {
  let sourceQuota = 2;
  const adapter = fakeAdapter();
  const real = adapter.subscribe.bind(adapter);
  adapter.subscribe = async (instrument, kind) => (adapter.active.size >= sourceQuota
    ? (adapter.calls.push(`+${instrument}|${kind}`), { ok: false, error: { code: 'quotaExceeded', message: 'quota' } })
    : real(instrument, kind));
  const { m, advance } = manager(4, adapter);
  m.setDemand('d1', 'watchlist', ['SIM:A001', 'SIM:A002', 'SIM:A003', 'SIM:A004']);
  await m.settled();
  assert.equal(m.limit, 2, '照來源回報的調低');
  assert.equal(adapter.active.size, 2);
  // 來源那邊的限制放寬了（例如前一次是誤判）。
  sourceQuota = 4;
  advance(599_000_000);
  m.tick();
  await m.settled();
  assert.equal(m.limit, 2, '10 分鐘還沒到');
  advance(2_000_000);
  m.tick();
  await m.settled();
  assert.equal(m.limit, 4);
  assert.equal(adapter.active.size, 4);
});

test('3-7 用途的優先順序：正在看的先於自選股（就算自選股那一檔比較近用過），最近看過的先於預先載入', async () => {
  const { m, adapter, advance } = manager(2);
  // 先看 SIM:X，之後另一台裝置看過自選股裡的 SIM:W00（比較近），又換走。
  m.setDemand('d1', 'viewing', ['SIM:X']);
  advance(1_000_000);
  m.setDemand('d2', 'viewing', ['SIM:W00']);
  advance(1_000_000);
  m.setDemand('d2', 'viewing', []);
  m.setWatchlistOrder(['SIM:W00']);
  m.setDemand('watchlist', 'watchlist', ['SIM:W00']);
  await m.settled();
  assert.deepEqual([...adapter.active].sort(), ['SIM:X|book', 'SIM:X|trade'], '額度 2 給正在看的那一檔');

  const next = manager(2);
  // 預先載入的那一檔比較近看過，但最近看過的排在前面。
  next.m.setDemand('d1', 'viewing', ['SIM:R']);
  next.advance(1_000_000);
  next.m.setDemand('d1', 'viewing', ['SIM:P']);
  next.advance(1_000_000);
  next.m.setDemand('d1', 'viewing', []);
  next.m.setDemand('d1', 'recent', ['SIM:R']);
  next.m.setDemand('d1', 'preload', ['SIM:P']);
  next.advance(400_000_000);
  next.m.tick();
  await next.m.settled();
  assert.deepEqual([...next.adapter.active].sort(), ['SIM:R|book', 'SIM:R|trade']);
});

test('帳務 AC-3-4 訂不到、退不掉時的 log 只寫市場，不寫是哪一檔（庫存那幾檔也是這樣訂的）', async () => {
  const lines: string[] = [];
  const note = (event: string, ...rest: unknown[]) => { lines.push(JSON.stringify([event, ...rest])); };
  const log: Logger = { info: note, warn: note, error: note, async flush() {}, async close() {} };
  let now = 1_000_000_000;
  let mode: 'refuse' | 'throw' | 'ok' = 'refuse';
  const m = createSubscriptionManager({
    limit: 20, systemNow: () => now, retentionMicros: 1_000_000, log, events: { onStarted() {}, onStopped() {} },
    adapter: {
      async subscribe(instrument) {
        if (mode === 'throw') throw new TypeError(`no ${instrument}`);
        return mode === 'ok' ? { ok: true, value: undefined } : { ok: false, error: { code: 'disconnected', message: `down ${instrument}` } };
      },
      async unsubscribe(instrument) { throw new Error(`cannot drop ${instrument}`); },
    },
  });
  for (const next of ['refuse', 'throw', 'ok'] as const) {
    mode = next;
    now += 120_000_000;
    m.setDemand('d1', 'watchlist', ['SIM:9188']);
    m.tick();
    await m.settled();
  }
  m.setDemand('d1', 'watchlist', []);
  now += 120_000_000;
  m.tick();
  await m.settled();
  for (const event of ['subscriptions.subscribe-failed', 'subscriptions.subscribe-threw', 'subscriptions.unsubscribe-failed']) assert.ok(lines.some((l) => l.includes(event) && l.includes('SIM')), event);
  assert.ok(!lines.join('\n').includes('9188'), lines.join('\n'));
});

test('3-7 來源說「沒有這一檔」的當天不再訂，換日之後再試一次（backlog N7）', async () => {
  const adapter = fakeAdapter();
  const missing = new Set(['SIM:GONE']);
  const subscribe = adapter.subscribe;
  adapter.subscribe = async (instrument: string, kind: LiveKind) => {
    if (missing.has(instrument)) { adapter.calls.push(`+${instrument}|${kind}`); return { ok: false, error: { code: 'unknownInstrument', message: 'no' } }; }
    return subscribe(instrument, kind);
  };
  const { m } = manager(20, adapter);
  m.setDemand('d1', 'watchlist', ['SIM:GONE']);
  await m.settled();
  const first = adapter.calls.length;
  assert.ok(first >= 1);
  m.setDemand('d1', 'watchlist', ['SIM:GONE', 'SIM:A001']);
  await m.settled();
  assert.equal(adapter.calls.filter((c) => c.startsWith('+SIM:GONE')).length, first, '當天不再訂');
  missing.clear();
  m.newDay();
  await m.settled();
  assert.ok(adapter.active.has('SIM:GONE|trade'), '換日之後訂到了');
});

test('B1-4-5 提醒的訂閱：只設了提醒、不在自選股、沒人看的那一檔只訂成交，5 分鐘、30 分鐘後都還訂著', async () => {
  const { m, adapter, advance } = manager(20);
  m.setDemand('alerts', 'alert', ['SIM:AL']);
  await m.settled();
  assert.deepEqual(adapter.calls, ['+SIM:AL|trade']);
  for (const minutes of [5, 25]) {
    advance(minutes * 60_000_000);
    m.tick();
    await m.settled();
    assert.deepEqual([...adapter.active], ['SIM:AL|trade'], `${minutes} 分鐘後`);
  }
  assert.equal(m.mode('SIM:AL'), 'realtime');
});

test('B1-4-5 額度小：正在看的不會被提醒擠掉，提醒不會被自選股擠掉', async () => {
  const { m, adapter } = manager(3);
  m.setWatchlistOrder(['SIM:W00']);
  m.setDemand('watchlist', 'watchlist', ['SIM:W00']);
  m.setDemand('alerts', 'alert', ['SIM:AL']);
  m.setDemand('d1', 'viewing', ['SIM:X']);
  await m.settled();
  assert.deepEqual([...adapter.active].sort(), ['SIM:AL|trade', 'SIM:X|book', 'SIM:X|trade']);
  assert.equal(m.mode('SIM:W00'), 'snapshot');
  // 額度再小一個：退的是提醒（比正在看的低），不是正在看的。
  m.setLimit(2);
  await m.settled();
  assert.deepEqual([...adapter.active].sort(), ['SIM:X|book', 'SIM:X|trade']);
  assert.equal(m.mode('SIM:AL'), 'snapshot');
  assert.equal(m.baseLimit, 2);
});
