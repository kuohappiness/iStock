// 6a 永豐的轉接器對假的 `shioaji`（tests/support/fake-shioaji.ts，資料用模擬行情產生、換成它的格式）：
// 6-1 轉出來的每一筆都是有效的標準格式、和模擬行情原本的一樣；6-2 整套跑完假的 shioaji 沒收到清單外的請求；
// 6-3 假的 shioaji 回一次「超過限制」或空的結果，當天就停掉所有查詢；盤中的回補每檔每天最多一次。另外：模式不對不訂。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createShioajiClient, createSinopacAdapter, safeMessage, UNHEALTHY_MAX } from '@istock/adapter-sinopac';
import type { SinopacAdapter } from '@istock/adapter-sinopac';
import { isOnTick, tickRule } from '@istock/sdk';
import type { Bar, MarketData, Snapshot, Trade } from '@istock/sdk';
import { createScheduler } from '../src/core/scheduler.ts';
import type { HaltStore } from '../src/core/scheduler.ts';
import { at, DAY, manualTimers } from './harness.ts';
import { startFakeShioaji } from './support/fake-shioaji.ts';
import type { FakeShioaji } from './support/fake-shioaji.ts';

async function setup(t: { after(fn: () => Promise<void> | void): void }, options: { simulation?: boolean; expectSimulation?: boolean; start?: string; silenceMs?: number; healthMs?: number; subscribeLimit?: { perWindow: number; windowMs: number } } = {}) {
  const fake = await startFakeShioaji({ start: at(options.start ?? '10:00:00'), day: DAY, instruments: 12, simulation: options.simulation ?? true });
  const received: MarketData[] = [];
  const client = createShioajiClient({ port: fake.port, auth: () => fake.auth, timeoutMs: 5_000 });
  const adapter = createSinopacAdapter({ client, expectSimulation: options.expectSimulation ?? true, emit: (d) => received.push(d), systemNow: () => fake.clock.now(),
    ...(options.silenceMs ? { silenceMs: options.silenceMs } : {}), ...(options.healthMs ? { healthMs: options.healthMs } : {}), ...(options.subscribeLimit ? { subscribeLimit: options.subscribeLimit } : {}) });
  t.after(async () => { adapter.stop(); await fake.close(); assert.deepEqual(fake.violations, [], '6-2 沒有清單外的請求'); });
  return { fake, adapter, received };
}

/** 標準格式的共同檢查：價格是落在升降單位上的正整數、數量是整數、時間是安全的整數。 */
function checkData(item: Trade | Snapshot | Bar) {
  const rule = tickRule(item.instrument.split(':')[1]!.startsWith('00') ? 'tw-etf' : 'tw-stock');
  const prices = item.type === 'trade' ? [item.price] : item.type === 'bar' ? [item.open, item.high, item.low, item.close]
    : [item.last, item.open, item.high, item.low, item.bidPrice, item.askPrice].filter((p): p is number => p !== undefined);
  for (const p of prices) assert.ok(isOnTick(rule, p), `${item.type} 價格 ${p}`);
  assert.ok(Number.isSafeInteger(item.ts) && item.ts > 0);
  const volume = item.type === 'trade' ? item.size : item.volume;
  assert.ok(Number.isSafeInteger(volume) && volume >= 0);
  assert.match(item.instrument, /^(TWSE|TPEX):[A-Z0-9]+$/);
}

const sinopacId = (fake: FakeShioaji, simId: string) => {
  const index = fake.sim.market.instruments.findIndex((i) => i.id === simId) + 1;
  return `${index % 2 === 1 ? 'TWSE' : 'TPEX'}:${simId.slice(4)}`;
};

test('6-1 對假的 shioaji：商品資料、快照、歷史 1 分 K 換回來和模擬行情原本的一樣，每一筆都是有效的標準格式', async (t) => {
  const { fake, adapter } = await setup(t);
  const list = await adapter.instruments();
  assert.ok(list.ok);
  const all = await fake.sim.instruments();
  assert.ok(all.ok);
  // 模擬指數不在股票的清單裡（假的 shioaji 沒設 indexes 時指數查不到、跳過）。
  const stockIds = new Set(all.value.instruments.filter((i) => i.kind !== 'index').map((i) => i.instrument));
  const sim = { ok: true, value: { instruments: all.value.instruments.filter((i) => stockIds.has(i.instrument)), days: all.value.days.filter((d) => stockIds.has(d.instrument)) } } as const;
  assert.equal(list.value.instruments.length, sim.value.instruments.length);
  assert.deepEqual(list.value.days.map((d) => d.referencePrice), sim.value.days.map((d) => d.referencePrice));
  assert.ok(list.value.instruments.some((i) => i.venue === 'TPEX') && list.value.instruments.some((i) => i.venue === 'TWSE'), '上市、上櫃都有');

  fake.advance(at('11:00:00'));
  const ids = sim.value.instruments.map((i) => i.instrument);
  const snaps = await adapter.snapshots(ids.map((id) => sinopacId(fake, id)));
  const simSnaps = await fake.sim.snapshots(ids);
  assert.ok(snaps.ok && simSnaps.ok);
  assert.equal(snaps.value.length, simSnaps.value.length);
  for (const [i, s] of snaps.value.entries()) {
    checkData(s);
    const original: Snapshot = simSnaps.value[i]!;
    assert.deepEqual(
      { ts: s.ts, last: s.last, volume: s.volume, high: s.high, bid: s.bidPrice, day: s.tradingDay },
      { ts: original.ts, last: original.last, volume: original.volume, high: original.high, bid: original.bidPrice, day: original.tradingDay },
    );
  }

  const first = ids[0]!;
  const bars = await adapter.historyBars({ instrument: sinopacId(fake, first), interval: '1m', start: DAY, end: DAY });
  const simBars = await fake.sim.historyBars({ instrument: first, interval: '1m', start: DAY, end: DAY });
  assert.ok(bars.ok && simBars.ok);
  assert.ok(bars.value.length > 0);
  for (const b of bars.value) checkData(b);
  assert.deepEqual(bars.value.map((b) => [b.start, b.open, b.high, b.low, b.close, b.volume]), simBars.value.map((b) => [b.start, b.open, b.high, b.low, b.close, b.volume]));
  assert.deepEqual([...adapter.warnings].filter(([code]) => code !== 'index.missing'), [], '沒有換算的警告');
});

test('換日審查第 5 點：shioaji 的商品資料還是前一天的（參考價、日期都是前一天）：今天有成交的快照用成交價減漲跌反推今天的參考價，不帶前一天的', async (t) => {
  const { fake, adapter } = await setup(t);
  const real = fake.sim.instruments.bind(fake.sim);
  const prev = '2026-11-30';
  // 前一天的商品資料：日期是前一天、參考價和今天的不一樣（+1 元）。
  fake.sim.instruments = async () => {
    const r = await real();
    return r.ok ? { ok: true, value: { ...r.value, days: r.value.days.map((d) => ({ ...d, tradingDay: prev, referencePrice: d.referencePrice + 100 })) } } : r;
  };
  const list = await adapter.instruments();
  assert.ok(list.ok && list.value.days.every((d) => d.tradingDay === prev));
  fake.advance(at('11:00:00'));
  const today = await real();
  assert.ok(today.ok);
  // 模擬指數不在股票的清單裡（沒設 indexes，轉接器查不到它）。
  const ids = today.value.instruments.filter((i) => i.kind !== 'index').map((i) => i.instrument);
  const snaps = await adapter.snapshots(ids.map((id) => sinopacId(fake, id)));
  assert.ok(snaps.ok);
  const traded = snaps.value.filter((s) => s.last !== undefined && s.tradingDay === DAY);
  assert.ok(traded.length > 0);
  for (const s of traded) {
    const simId = ids[snaps.value.indexOf(s)]!;
    const expected: number = today.value.days.find((d) => d.instrument === simId)!.referencePrice;
    assert.equal(s.referencePrice, expected, s.instrument);
  }

  // 反推不出來的（今天還沒成交）標成早的那一天（商品資料的前一天），核心不收。
  const realSnapshots = fake.sim.snapshots.bind(fake.sim);
  fake.sim.snapshots = async (list) => {
    const r = await realSnapshots(list);
    return r.ok ? { ok: true, value: r.value.map((s) => { const { last: _l, open: _o, high: _h, low: _w, ...rest } = s; return { ...rest, volume: 0 }; }) } : r;
  };
  const before = adapter.warnings.get('snapshot.reference-stale') ?? 0;
  const quiet = await adapter.snapshots(ids.map((id) => sinopacId(fake, id)));
  assert.ok(quiet.ok && quiet.value.length === ids.length);
  assert.ok(quiet.value.every((s) => s.tradingDay === prev), '沒有成交的不標成今天');
  assert.equal(adapter.warnings.get('snapshot.reference-stale'), before + ids.length);

  // 商品資料是今天的、快照是更早的（開盤前、今天還沒成交）：標快照那一天，不標成今天。
  fake.sim.instruments = real;
  const fresh = await adapter.instruments();
  assert.ok(fresh.ok && fresh.value.days.every((d) => d.tradingDay === DAY));
  fake.sim.snapshots = async (list) => {
    const r = await realSnapshots(list);
    return r.ok ? { ok: true, value: r.value.map((s) => { const { last: _l, ...rest } = s; return { ...rest, ts: at('13:30:00', prev), tradingDay: prev }; }) } : r;
  };
  const old = await adapter.snapshots(ids.map((id) => sinopacId(fake, id)));
  assert.ok(old.ok && old.value.length === ids.length);
  assert.ok(old.value.every((s) => s.tradingDay === prev), '前一天的快照不標成今天');
});

test('6-1 SSE：訂到之後收到的成交與五檔換成標準格式，和模擬行情推的一樣；斷線之後重連、狀態告訴核心', async (t) => {
  const { fake, adapter, received } = await setup(t, { start: '09:30:00' });
  assert.ok((await adapter.instruments()).ok);
  const simId = fake.sim.market.instruments[2]!.id;
  const id = sinopacId(fake, simId);
  adapter.start();
  for (let i = 0; i < 100 && !received.some((d) => d.type === 'sourceStatus'); i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(await adapter.subscribe(id, 'trade'), { ok: true, value: undefined });
  assert.deepEqual(await adapter.subscribe(id, 'book'), { ok: true, value: undefined });
  fake.advance(at('09:40:00'));
  for (let i = 0; i < 200 && !received.some((d) => d.type === 'trade'); i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 100));
  const trades = received.filter((d): d is Trade => d.type === 'trade');
  assert.ok(trades.length > 0, '收到成交');
  for (const tr of trades) { checkData(tr); assert.equal(tr.instrument, id); }
  assert.ok(received.some((d) => d.type === 'book'), '收到五檔');

  fake.dropStreams();
  for (let i = 0; i < 300 && !received.some((d) => d.type === 'sourceStatus' && d.state === 'reconnecting'); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(received.some((d) => d.type === 'sourceStatus' && d.state === 'reconnecting'), '斷線時告訴核心');
  const before = received.filter((d) => d.type === 'sourceStatus' && d.state === 'connected').length;
  for (let i = 0; i < 300 && received.filter((d) => d.type === 'sourceStatus' && d.state === 'connected').length === before; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(received.filter((d) => d.type === 'sourceStatus' && d.state === 'connected').length > before, '1 秒後重連');
});

test('6a 模式不是預期的那一個（例如要正式卻是模擬）：不訂閱、狀態寫出來', async (t) => {
  const { fake, adapter } = await setup(t, { simulation: true, expectSimulation: false });
  assert.ok((await adapter.instruments()).ok);
  const id = sinopacId(fake, fake.sim.market.instruments[0]!.id);
  const result = await adapter.subscribe(id, 'trade');
  assert.equal(result.ok, false);
  assert.equal(adapter.mode, 'mismatch');
  assert.equal(fake.subscribed.size, 0);
  assert.equal(fake.requests.filter((r) => r.path === '/api/v1/stream/subscribe').length, 0, '沒有送出訂閱');
});

test('下單鎖沒開（沒有、停著、只鎖正式、密鑰走環境變數）：不訂閱、不開 SSE、狀態寫出來；鎖打開之後照常訂', async (t) => {
  const { fake, adapter } = await setup(t);
  assert.ok((await adapter.instruments()).ok);
  const id = sinopacId(fake, fake.sim.market.instruments[0]!.id);
  const unlocked = [
    null,
    { enabled: false, mode: 'all', bootstrap: 'one_shot_ipc' },
    { enabled: true, mode: 'production', bootstrap: 'one_shot_ipc' },
    { enabled: true, mode: 'all', bootstrap: 'environment' },
    { enabled: true, mode: 'all' },
    { mode: 'all', bootstrap: 'one_shot_ipc' },
    { mode: 'off' },
  ];
  for (const harness of unlocked) {
    fake.harness = harness;
    const result = await adapter.subscribe(id, 'trade');
    assert.equal(result.ok, false, JSON.stringify(harness));
    assert.equal(adapter.mode, 'unlocked', JSON.stringify(harness));
  }
  // 看得出是哪一欄不對；不認得的值不印原文。
  fake.harness = { enabled: true, mode: 'all', bootstrap: 'from-somewhere-unknown' };
  await adapter.subscribe(id, 'trade');
  assert.equal(adapter.harness, 'enabled=true mode=all bootstrap=other');
  // 啟動時也看：沒鎖就不開 SSE（第 2 輪 N3）。
  adapter.start();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(fake.requests.filter((r) => r.path === '/api/v1/stream/data').length, 0, '沒有打開 SSE');
  assert.equal(fake.requests.filter((r) => r.path === '/api/v1/stream/subscribe').length, 0, '沒有送出訂閱');
  fake.harness = { enabled: true, mode: 'all', bootstrap: 'one_shot_ipc' };
  assert.ok((await adapter.subscribe(id, 'trade')).ok);
  assert.equal(adapter.mode, 'ok');
  assert.equal(adapter.harness, 'enabled=true mode=all bootstrap=one_shot_ipc');
});

test('改善 3：連著的 shioaji 重啟後變成沒鎖：重連時看出來（unlocked）、告訴核心 down、不再送訂閱', async (t) => {
  const { fake, adapter, received } = await setup(t);
  assert.ok((await adapter.instruments()).ok);
  const id = sinopacId(fake, fake.sim.market.instruments[0]!.id);
  adapter.start();
  assert.ok((await adapter.subscribe(id, 'trade')).ok);
  for (let i = 0; i < 300 && !received.some((d) => d.type === 'sourceStatus' && d.state === 'connected'); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(adapter.mode, 'ok');
  const subscribes = () => fake.requests.filter((r) => r.path === '/api/v1/stream/subscribe').length;
  const before = subscribes();
  fake.harness = null;
  fake.restart();
  for (let i = 0; i < 500 && (adapter.mode as string) !== 'unlocked'; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(adapter.mode, 'unlocked');
  for (let i = 0; i < 100 && !received.some((d) => d.type === 'sourceStatus' && d.state === 'down'); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(received.some((d) => d.type === 'sourceStatus' && d.state === 'down'), '告訴核心 down');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(subscribes(), before, '沒有重送訂閱');
});

test('xhigh 補審：/api/v1/info 回的不是物件（null、字串、數字）：當成連不到，不丟例外', async () => {
  for (const value of [null, 'x', 3]) {
    const client = {
      get: async () => ({ ok: true as const, value }),
      post: async () => ({ ok: false as const, error: { kind: 'network' as const } }),
      stream: () => () => {},
    };
    const adapter = createSinopacAdapter({ client: client as never, expectSimulation: true, emit: () => {}, systemNow: () => 0 });
    const result = await adapter.subscribe('sinopac:TSE:2330' as never, 'trade');
    assert.equal(result.ok, false, JSON.stringify(value));
    assert.equal(adapter.mode, 'unreachable', JSON.stringify(value));
    assert.equal(adapter.harness, '');
    adapter.stop();
  }
});

test('再審 R2：先問到上一個程序的狀態，之後連不到：清掉，不再印上一個的', async () => {
  const replies: unknown[] = [{ simulation: false, agent_harness: { enabled: true, mode: 'all', bootstrap: 'one_shot_ipc' } }, null];
  const client = {
    get: async () => ({ ok: true as const, value: replies.shift() }),
    post: async () => ({ ok: false as const, error: { kind: 'network' as const } }),
    stream: () => () => {},
  };
  const adapter = createSinopacAdapter({ client: client as never, expectSimulation: true, emit: () => {}, systemNow: () => 0 });
  await adapter.subscribe('sinopac:TSE:2330' as never, 'trade');
  assert.equal(adapter.mode, 'mismatch');
  assert.equal(adapter.harness, 'enabled=true mode=all bootstrap=one_shot_ipc');
  await adapter.subscribe('sinopac:TSE:2330' as never, 'trade');
  assert.equal(adapter.mode, 'unreachable');
  assert.equal(adapter.harness, '');
  adapter.stop();
});

test('再審 R1：/api/v1/health 回 JSON 的 null：不丟例外，照樣繼續問', async () => {
  const asked: string[] = [];
  const client = {
    get: async (path: string) => { asked.push(path); return { ok: true as const, value: null }; },
    post: async () => ({ ok: false as const, error: { kind: 'network' as const } }),
    stream: () => () => {},
  };
  const adapter = createSinopacAdapter({ client: client as never, expectSimulation: true, emit: () => {}, systemNow: () => 0, healthMs: 20 });
  adapter.start();
  for (let i = 0; i < 100 && asked.filter((p) => p === '/api/v1/health').length < 3; i++) await new Promise((r) => setTimeout(r, 10));
  adapter.stop();
  assert.ok(asked.filter((p) => p === '/api/v1/health').length >= 3, '問到第三次：前兩次沒有丟例外而停下');
});

test('6-2 轉接器只呼叫允許清單裡的方法加路徑：整套操作跑完，假的 shioaji 沒收到清單外的；清單外的在送出之前就拒絕', async (t) => {
  const { fake, adapter } = await setup(t);
  assert.ok((await adapter.instruments()).ok);
  const id = sinopacId(fake, fake.sim.market.instruments[0]!.id);
  adapter.start();
  await adapter.subscribe(id, 'trade');
  await adapter.unsubscribe(id, 'trade');
  await adapter.snapshots([id]);
  await adapter.historyBars({ instrument: id, interval: '1m', start: DAY, end: DAY });
  await adapter.usage();
  const client = createShioajiClient({ port: fake.port, auth: () => fake.auth });
  const count = fake.requests.length;
  assert.deepEqual(await client.post('/api/v1/order/place_order', {}), { ok: false, error: { kind: 'refused' } });
  assert.deepEqual(await client.post('/api/v1/apps', {}), { ok: false, error: { kind: 'refused' } });
  assert.equal(fake.requests.length, count, '清單外的沒有送出');
  assert.deepEqual(fake.violations, []);
});

function memoryHalts(): HaltStore {
  let saved: unknown;
  return { load: async () => saved as never, save: async (s) => { saved = s; }, clear: async () => { saved = undefined; } };
}

async function scheduled(t: { after(fn: () => Promise<void> | void): void }) {
  const s = await setup(t);
  assert.ok((await s.adapter.instruments()).ok);
  const timers = manualTimers(() => s.fake.clock.now());
  const scheduler = createScheduler({ source: 'sinopac', systemNow: () => s.fake.clock.now(), timers, tradingDay: DAY, usage: () => s.adapter.usage(), halts: memoryHalts() });
  await scheduler.start();
  const ids = s.fake.sim.market.instruments.map((i) => sinopacId(s.fake, i.id));
  const snapshot = (adapter: SinopacAdapter, list: string[]) => scheduler.request<Snapshot[]>({
    kind: 'snapshot', key: `snapshot|${list.join(',')}`, estimateBytes: 300 * list.length, expectData: true, isEmpty: (v) => v.length === 0, run: () => adapter.snapshots(list),
  });
  const history = (adapter: SinopacAdapter, id: string, backfill = false) => scheduler.request<Bar[]>({
    kind: 'history.bar', key: `history.bar|${id}|${DAY}`, estimateBytes: 20_000, expectData: true, isEmpty: (v) => v.length === 0,
    ...(backfill ? { intradayBackfill: id } : {}), run: () => adapter.historyBars({ instrument: id, interval: '1m', start: DAY, end: DAY }),
  });
  return { ...s, scheduler, ids, snapshot, history };
}

test('6-3 假的 shioaji 回一次「超過限制」：當天停掉所有查詢（快照、歷史 K 都不再送）', async (t) => {
  const s = await scheduled(t);
  s.fake.failNext('/api/v1/data/snapshots', 429, 'RATE_LIMITED');
  const outcome = await s.snapshot(s.adapter, [s.ids[0]!]);
  assert.equal(outcome.ok, false);
  assert.equal(s.scheduler.halted, true);
  const sent = s.fake.requests.filter((r) => r.path.startsWith('/api/v1/data/')).length;
  assert.deepEqual(await s.history(s.adapter, s.ids[1]!), { ok: false, reason: 'halted' });
  assert.deepEqual(await s.snapshot(s.adapter, [s.ids[2]!]), { ok: false, reason: 'halted' });
  assert.equal(s.fake.requests.filter((r) => r.path.startsWith('/api/v1/data/')).length, sent, '停掉之後一個都沒送');
});

test('6-3 假的 shioaji 回一次空的結果（每日流量用完時的樣子）：當天停掉所有查詢', async (t) => {
  const s = await scheduled(t);
  s.fake.emptyNext('/api/v1/data/kbars');
  assert.equal((await s.history(s.adapter, s.ids[0]!)).ok, false);
  assert.equal(s.scheduler.halted, true);
  assert.deepEqual(await s.snapshot(s.adapter, [s.ids[1]!]), { ok: false, reason: 'halted' });
});

test('6-3 盤中的回補每檔每天最多十次，都在預算之內', async (t) => {
  const s = await scheduled(t);
  for (let i = 0; i < 10; i++) assert.equal((await s.history(s.adapter, s.ids[0]!, true)).ok, true, `第 ${i + 1} 次`);
  assert.deepEqual(await s.history(s.adapter, s.ids[0]!, true), { ok: false, reason: 'backfillUsed' });
  assert.equal(s.fake.requests.filter((r) => r.path === '/api/v1/data/kbars').length, 10);
  const status = s.scheduler.status();
  assert.ok(status.budgetBytes !== undefined && status.ledgerBytes <= status.budgetBytes, '在預算之內');
  assert.equal(status.historyToday, 10);
});

const until = async (check: () => boolean, rounds = 300) => { for (let i = 0; i < rounds && !check(); i++) await new Promise((r) => setTimeout(r, 10)); };

test('6a 核心同一天重開、沒呼叫 instruments()：訂閱、快照、歷史照樣用（清單是空的就先讀一次，同時好幾個只讀一次）', async (t) => {
  const { fake, adapter } = await setup(t);
  const ids = fake.sim.market.instruments.slice(0, 3).map((i) => sinopacId(fake, i.id));
  const [snaps, bars] = await Promise.all([
    adapter.snapshots(ids),
    adapter.historyBars({ instrument: ids[1]!, interval: '1m', start: DAY, end: DAY }),
  ]);
  assert.ok(snaps.ok && snaps.value.length === 3, '快照三檔');
  assert.ok(bars.ok && bars.value.length > 0, '歷史 K');
  assert.equal(fake.requests.filter((r) => r.path === '/api/v1/data/contracts').length, 1, '清單只讀一次');
  assert.deepEqual(await adapter.subscribe(ids[2]!, 'trade'), { ok: true, value: undefined });
});

test('6a 指定的商品一個都不認得：快照回錯誤，不回空的（空的會被當成流量用完）', async (t) => {
  const { adapter } = await setup(t);
  const result = await adapter.snapshots(['TWSE:00009999']);
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.error.code, 'unknownInstrument');
});

test('6a 清單讀不到：快照與訂閱回 disconnected，不回空的', async (t) => {
  const { fake, adapter } = await setup(t);
  fake.failNext('/api/v1/data/contracts', 500);
  const result = await adapter.snapshots();
  assert.equal(!result.ok && result.error.code, 'disconnected');
});

test('6a shioaji 重啟（SSE 斷、訂閱忘掉）：重新連上之後把訂著的重送，送完才告訴核心連上了，成交照樣收到', async (t) => {
  const { fake, adapter, received } = await setup(t, { start: '09:30:00' });
  const id = sinopacId(fake, fake.sim.market.instruments[2]!.id);
  adapter.start();
  await until(() => received.some((d) => d.type === 'sourceStatus' && d.state === 'connected'));
  assert.deepEqual(await adapter.subscribe(id, 'trade'), { ok: true, value: undefined });
  const other = sinopacId(fake, fake.sim.market.instruments[3]!.id);
  assert.ok((await adapter.subscribe(other, 'book')).ok);
  await adapter.unsubscribe(other, 'book');
  fake.restart();
  assert.equal(fake.subscribed.size, 0);
  const before = received.filter((d) => d.type === 'sourceStatus' && d.state === 'connected').length;
  await until(() => received.filter((d) => d.type === 'sourceStatus' && d.state === 'connected').length > before);
  assert.deepEqual([...fake.subscribed], [`${id.split(':')[1]}|tick`], '重送訂著的，取消過的不送');
  received.length = 0;
  fake.advance(at('09:40:00'));
  await until(() => received.some((d) => d.type === 'trade'));
  assert.ok(received.some((d) => d.type === 'trade'), '重啟之後照樣收到成交');
});

test('6a 模式不對：不開 SSE、不說連上了', async (t) => {
  const { fake, adapter, received } = await setup(t, { simulation: true, expectSimulation: false });
  adapter.start();
  await until(() => received.some((d) => d.type === 'sourceStatus'));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fake.requests.filter((r) => r.path === '/api/v1/stream/data').length, 0);
  assert.ok(received.every((d) => d.type !== 'sourceStatus' || d.state === 'down'));
});

test('6a 金鑰：不用認證的 /health、/info 不帶；canSend() 是 false 時帶金鑰的請求不送', async (t) => {
  const { fake, adapter } = await setup(t);
  assert.ok((await adapter.instruments()).ok);
  const client = createShioajiClient({ port: fake.port, auth: () => fake.auth });
  assert.ok((await client.get('/api/v1/health')).ok);
  await adapter.subscribe(sinopacId(fake, fake.sim.market.instruments[0]!.id), 'trade');
  for (const r of fake.requests) assert.equal(r.authorized, r.path !== '/api/v1/health' && r.path !== '/api/v1/info', r.path);
  const gated = createShioajiClient({ port: fake.port, auth: () => fake.auth, canSend: () => false });
  const count = fake.requests.length;
  assert.equal((await gated.get('/api/v1/auth/usage')).ok, false);
  const closed = await new Promise((resolve) => gated.stream('/api/v1/stream/data', () => {}, resolve));
  assert.deepEqual(closed, { kind: 'network' });
  assert.equal(fake.requests.length, count, '一個都沒送');
  assert.ok((await gated.get('/api/v1/info')).ok, '不用認證的照送');
});

test('6a 重送訂閱時有一個失敗：留在重連中、照間隔再送那一個，全部成功才說連上了；來源拒絕的不再送', async (t) => {
  const { fake, adapter, received } = await setup(t, { start: '09:30:00' });
  const ids = fake.sim.market.instruments.slice(0, 3).map((i) => sinopacId(fake, i.id));
  adapter.start();
  await until(() => received.some((d) => d.type === 'sourceStatus' && d.state === 'connected'));
  for (const id of ids) assert.ok((await adapter.subscribe(id, 'trade')).ok);
  fake.restart();
  fake.failNext('/api/v1/stream/subscribe', 503);
  received.length = 0;
  await until(() => fake.subscribed.size === 2);
  await new Promise((r) => setTimeout(r, 50));
  const states = () => received.filter((d) => d.type === 'sourceStatus' && d.venue === 'TWSE').map((d) => d.type === 'sourceStatus' && d.state);
  assert.ok(!states().includes('connected'), '有一個沒送成功：還不說連上了');
  await until(() => states().includes('connected'));
  assert.equal(fake.subscribed.size, 3, '1 秒後再送那一個');
  const subscribeCalls = fake.requests.filter((r) => r.path === '/api/v1/stream/subscribe').length;
  assert.equal(subscribeCalls, 3 + 3 + 1, '第一次 3、重送 3、再送失敗的 1');
  assert.equal(adapter.warnings.get('resubscribe.failed'), 1);

  fake.restart();
  fake.failNext('/api/v1/stream/subscribe', 400, 'SUBSCRIPTION_LIMIT');
  received.length = 0;
  await until(() => states().includes('connected'));
  assert.equal(fake.subscribed.size, 2, '超過上限的那一個不再送');
  assert.equal(adapter.warnings.get('resubscribe.rejected'), 1);
});

test('6a 清單回 404：訂閱回 disconnected，不是「不認得這一檔」', async (t) => {
  const { fake, adapter } = await setup(t);
  fake.failNext('/api/v1/data/contracts', 404, 'NOT_FOUND');
  const result = await adapter.subscribe(sinopacId(fake, fake.sim.market.instruments[0]!.id), 'trade');
  assert.equal(!result.ok && result.error.code, 'disconnected');
});

test('握手前的缺口①：看過心跳之後，串流沉默太久就自己斷掉重連；沒看過心跳不重連（收盤後沒成交不算斷線）', async (t) => {
  const { fake, adapter, received } = await setup(t, { start: '09:30:00', silenceMs: 300 });
  const streams = () => fake.requests.filter((r) => r.path === '/api/v1/stream/data').length;
  adapter.start();
  await until(() => received.some((d) => d.type === 'sourceStatus' && d.state === 'connected'));
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(streams(), 1, '還沒看過心跳：不因為沉默重連');
  fake.heartbeat();
  await until(() => streams() === 2);
  assert.equal(streams(), 2, '看過心跳之後沉默超過時間：重連');
  assert.equal(adapter.warnings.get('sse.silent'), 1);
  assert.ok(received.some((d) => d.type === 'sourceStatus' && d.state === 'reconnecting'));
  const before = streams();
  for (let i = 0; i < 6; i++) { await new Promise((r) => setTimeout(r, 100)); fake.heartbeat(); }
  assert.equal(streams(), before, '心跳一直來：不重連');
});

for (const reply of [200, 503, 'empty503'] as const) test(`8-5 發現：shioaji 和永豐斷線（health 的 session_recovering）時告訴核心重連中，恢復後重開串流、重送訂閱再說連上（恢復中時 health 回 ${reply}）`, async (t) => {
  const { fake, adapter, received } = await setup(t, { start: '09:30:00', healthMs: 100 });
  fake.recoveringReply = reply;
  const streams = () => fake.requests.filter((r) => r.path === '/api/v1/stream/data').length;
  const last = () => received.filter((d) => d.type === 'sourceStatus').at(-1) as { state: string } | undefined;
  adapter.start();
  await until(() => last()?.state === 'connected');
  const id = sinopacId(fake, fake.sim.market.instruments[0]!.id);
  assert.ok((await adapter.subscribe(id, 'trade')).ok);
  fake.recovering = true;
  await until(() => last()?.state === 'reconnecting');
  assert.equal(adapter.warnings.get('upstream.recovering'), 1);
  const before = streams();
  const subscribes = () => fake.requests.filter((r) => r.path === '/api/v1/stream/subscribe').length;
  const sent = subscribes();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(last()?.state, 'reconnecting', '恢復之前一直是重連中');
  fake.recovering = false;
  await until(() => last()?.state === 'connected');
  assert.equal(last()?.state, 'connected');
  assert.ok(streams() > before, '重開了串流');
  assert.ok(subscribes() > sent, '重送了訂閱');
});

test('health 回 503 卻說沒在恢復：連著的不說斷了；重連中的先不說恢復了，連續 12 次就不再等、重開串流', async (t) => {
  const { fake, adapter, received } = await setup(t, { start: '09:30:00', healthMs: 100 });
  const states = () => received.filter((d) => d.type === 'sourceStatus').map((d) => (d as { state: string }).state);
  const streams = () => fake.requests.filter((r) => r.path === '/api/v1/stream/data').length;
  const unhealthy = () => adapter.warnings.get('upstream.unhealthy') ?? 0;
  adapter.start();
  await until(() => states().at(-1) === 'connected');
  const opened = streams();
  fake.unhealthy = true;
  await until(() => unhealthy() >= UNHEALTHY_MAX + 2);
  assert.ok(unhealthy() >= UNHEALTHY_MAX + 2);
  assert.ok(!states().includes('reconnecting'), '連著的：說再多次也不當成斷線');
  fake.recovering = true;
  await until(() => states().at(-1) === 'reconnecting');
  const seen = unhealthy();
  fake.recovering = false;
  // 重連中：到第 12 次才重開串流
  await until(() => streams() > opened);
  assert.ok(streams() > opened, '沒有一直卡在重連中');
  assert.ok(unhealthy() - seen >= UNHEALTHY_MAX, `第 ${unhealthy() - seen} 次就放掉了`);
  await until(() => states().at(-1) === 'connected');
  assert.equal(states().at(-1), 'connected');
});

for (const [quietSeconds, from] of [[20, '最後一筆行情'], [200, '現在']] as const) test(`health 發現的斷線：最後一筆行情在 ${quietSeconds} 秒前時，從${from}算起（跨過整分時，前一分鐘的半根不當成完整的）`, async (t) => {
  const { fake, adapter, received } = await setup(t, { start: '09:30:00', healthMs: 50 });
  const statuses = () => received.filter((d) => d.type === 'sourceStatus');
  adapter.start();
  await until(() => statuses().at(-1)?.state === 'connected');
  assert.ok((await adapter.subscribe(sinopacId(fake, fake.sim.market.instruments[0]!.id), 'trade')).ok);
  fake.advance(at('09:30:50'));
  const live = () => received.filter((d) => d.type === 'trade' || d.type === 'book').map((d) => d.ts);
  await until(() => live().length > 0);
  await new Promise((r) => setTimeout(r, 100));
  const last = Math.max(...live());
  fake.clock.set(last + quietSeconds * 1_000_000);
  fake.recovering = true;
  await until(() => statuses().at(-1)?.state === 'reconnecting');
  assert.deepEqual(statuses().filter((d) => d.state === 'reconnecting').map((d) => d.ts), Array(2).fill(from === '現在' ? last + quietSeconds * 1_000_000 : last));
});

test('health 的其他錯誤（500、429）與看得懂的 503 說沒在恢復：不當成和永豐斷線', async () => {
  const replies = [
    [500, { session_recovering: true }], [429, { code: 429 }], [503, { status: 'unhealthy', session_recovering: false }], [200, { session_recovering: 'yes' }],
  ] as const;
  let asked = 0;
  const client = createShioajiClient({
    port: 1, auth: () => '', fetch: (async (url: string) => {
      if (!url.endsWith('/api/v1/health')) return new Response('{"session_recovering":false}', { status: 503 });
      const [status, body] = replies[asked++ % replies.length]!;
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch,
  });
  const adapter = createSinopacAdapter({ client, expectSimulation: true, emit: () => {}, systemNow: () => 0, healthMs: 10 });
  adapter.start();
  await until(() => asked > replies.length);
  adapter.stop();
  assert.equal(adapter.warnings.get('upstream.recovering'), undefined);
  assert.deepEqual(await client.get('/api/v1/info'), { ok: false, error: { kind: 'http', status: 503, code: undefined, message: undefined } }, '別的路徑的 503 不看內文');
});

test('行情停了卻沒斷線（docs/tasks/stale-feed.md 3.5）：核心叫 recover() 時重開 SSE、重送訂閱，送完再說連上了；停了之後不做事', async (t) => {
  const { fake, adapter, received } = await setup(t, { start: '09:30:00' });
  const streams = () => fake.requests.filter((r) => r.path === '/api/v1/stream/data').length;
  const states = () => received.filter((d) => d.type === 'sourceStatus').map((d) => (d as { state: string }).state);
  adapter.start();
  await until(() => states().at(-1) === 'connected');
  const id = sinopacId(fake, fake.sim.market.instruments[0]!.id);
  assert.ok((await adapter.subscribe(id, 'trade')).ok);
  const subscribes = () => fake.requests.filter((r) => r.path === '/api/v1/stream/subscribe').length;
  const before = { streams: streams(), subscribes: subscribes(), connected: states().filter((s) => s === 'connected').length };
  adapter.recover({ attempt: 1, evidence: 'missed' });
  await until(() => streams() > before.streams && states().filter((s) => s === 'connected').length > before.connected);
  assert.ok(states().includes('reconnecting'), '中間說重連中');
  assert.ok(subscribes() > before.subscribes, '重送了訂閱');
  assert.equal(adapter.warnings.get('recover.stream'), 1);
  adapter.stop();
  adapter.recover({ attempt: 2, evidence: 'missed' });
  assert.equal(adapter.warnings.get('recover.stream'), 1, '停了之後不做事');
});

test('握手前的缺口②：訂閱與重送訂閱照限速送（每個時間窗最多幾個），全部送完才說連上了', async (t) => {
  const { fake, adapter, received } = await setup(t, { start: '09:30:00', subscribeLimit: { perWindow: 2, windowMs: 400 } });
  const ids = fake.sim.market.instruments.slice(0, 3).map((i) => sinopacId(fake, i.id));
  adapter.start();
  await until(() => received.some((d) => d.type === 'sourceStatus' && d.state === 'connected'));
  const started = Date.now();
  for (const id of ids) assert.ok((await adapter.subscribe(id, 'trade')).ok);
  assert.ok(Date.now() - started >= 350, '第 3 個等到下一個時間窗');
  await new Promise((r) => setTimeout(r, 450));
  fake.restart();
  received.length = 0;
  await until(() => fake.subscribed.size === 2);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fake.subscribed.size, 2, '重送也限速：第 3 個還沒送');
  assert.ok(!received.some((d) => d.type === 'sourceStatus' && d.state === 'connected'));
  await until(() => received.some((d) => d.type === 'sourceStatus' && d.state === 'connected'));
  assert.equal(fake.subscribed.size, 3);
});

test('補審 N1：新的訂閱最多排一個時間窗，再後面的馬上回「太快了」（核心退避再試），不排到核心逾時；停了之後退訂不送', async (t) => {
  const { fake, adapter, received } = await setup(t, { start: '09:30:00', subscribeLimit: { perWindow: 2, windowMs: 400 } });
  const ids = fake.sim.market.instruments.slice(0, 5).map((i) => sinopacId(fake, i.id));
  adapter.start();
  await until(() => received.some((d) => d.type === 'sourceStatus' && d.state === 'connected'));
  const started = Date.now();
  const results = await Promise.all(ids.map(async (id) => ({ result: await adapter.subscribe(id, 'trade'), ms: Date.now() - started })));
  assert.deepEqual(results.map((r) => r.result.ok ? 'ok' : r.result.error.code), ['ok', 'ok', 'ok', 'ok', 'rateLimited']);
  assert.ok(results[4]!.ms < 200, '排不下的馬上回');
  assert.equal(fake.subscribed.size, 4);
  adapter.stop();
  const before = Date.now();
  for (const id of ids.slice(0, 4)) await adapter.unsubscribe(id, 'trade');
  assert.ok(Date.now() - before < 200, '停了之後退訂馬上回、不排隊');
  assert.equal(fake.subscribed.size, 4, '停了之後不送退訂');
});

test('商品清單是空的（shioaji 還在登入）：回「還沒連上」，不回空的清單（排程器才不會整天停掉查詢）', async (t) => {
  const { fake, adapter } = await setup(t);
  fake.emptyNext('/api/v1/data/contracts');
  const first = await adapter.instruments();
  assert.equal(first.ok, false);
  assert.equal(!first.ok && first.error.code, 'disconnected');
  const second = await adapter.instruments();
  assert.ok(second.ok && second.value.instruments.length > 0, '下一次就查到了');
});

test('真的格式（第 8 段握手）：清單只有代號、名稱與參考價一檔一檔查；興櫃跳過；一檔查不到跳過那一檔；碰到頻率限制回「還沒連上」', async (t) => {
  const { fake, adapter } = await setup(t);
  const list = await adapter.instruments();
  assert.ok(list.ok);
  assert.equal(list.value.instruments.length, 12, '興櫃的那一檔沒有放進來');
  assert.ok(list.value.instruments.every((i) => i.name && i.name !== i.symbol), '名稱從商品資料來');
  const infoCalls = fake.requests.filter((r) => r.path.endsWith('/info') && r.query?.['security_type'] === 'STK').length;
  assert.equal(infoCalls, 12);
  fake.failNext('/api/v1/data/contracts/{code}/info', 404, 'CONTRACT_NOT_FOUND');
  const missing = await adapter.instruments();
  assert.ok(missing.ok);
  assert.equal(missing.value.instruments.length, 11, '查不到的那一檔跳過');
  fake.failNext('/api/v1/data/contracts/{code}/info', 429);
  const limited = await adapter.instruments();
  assert.equal(!limited.ok && limited.error.code, 'disconnected', '不回「超過限制」（會停掉當天的查詢）');
  // 錯誤說明寫出是哪一步、HTTP 狀態碼與 1.8.0 的數字代碼（status 印得出原因，不帶回應的訊息）。
  fake.failNext('/api/v1/data/contracts', 500, 1234);
  const broken = await adapter.instruments();
  assert.deepEqual(!broken.ok && broken.error, { code: 'disconnected', message: 'contract list: HTTP 500 code 1234 (test)' }, '5xx 帶遮過的訊息');
  fake.failNext('/api/v1/data/contracts/{code}/info', 503);
  const infoBroken = await adapter.instruments();
  assert.equal(!infoBroken.ok && infoBroken.error.message, 'contract info: HTTP 503 code ERROR (test)');
  fake.failNext('/api/v1/data/contracts/{code}/info', 422);
  const bad = await adapter.instruments();
  assert.ok(!bad.ok && !bad.error.message.includes('test'), '4xx 的訊息不帶出來（可能把請求的內容帶回來）');
  assert.ok(fake.requests.some((r) => r.path === '/api/v1/data/contracts' && r.query?.['region'] === 'TW'), '清單帶 region=TW');
});

test('骨架回顧 W4：商品資料回來的代號和問的不一樣（或不是物件）：那一檔跳過、記警告，不把別檔的資料放到這個代號上', async (t) => {
  const { fake, adapter } = await setup(t);
  const first = await adapter.instruments();
  assert.ok(first.ok);
  const [victim, other] = first.value.instruments.map((i) => i.symbol);
  fake.patchInfo = (code, body) => (code === victim ? { ...body, code: other } : code === other ? null : body);
  const list = await adapter.instruments();
  assert.ok(list.ok);
  assert.equal(list.value.instruments.length, 10, '代號對不上的與回 null 的兩檔都跳過');
  assert.ok(!list.value.instruments.some((i) => i.symbol === victim || i.symbol === other));
  assert.equal(new Set(list.value.instruments.map((i) => i.instrument)).size, 10, '沒有重複的代號');
  assert.equal(adapter.warnings.get('contract.info-mismatch'), 2, '記了警告');
});

test('骨架回顧 W4：商品名稱與產業別有長度上限、拿掉控制字元；清完是空的名稱用代號', async (t) => {
  const { fake, adapter } = await setup(t);
  const first = await adapter.instruments();
  assert.ok(first.ok);
  const [long, blank, odd, astral] = first.value.instruments.map((i) => i.symbol);
  fake.patchInfo = (code, body) => code === long ? { ...body, name: '長'.repeat(5000), category: 'x'.repeat(100) }
    : code === blank ? { ...body, name: ' \u0000\u202e\u200b\u00ad\ud800 ' }
    : code === odd ? { ...body, name: '台\n積\u202e\u2067\u200f\u061c\u2028\u2029\ue000\u0378電', category: 42 }
    : code === astral ? { ...body, name: `${'甲'.repeat(39)}𠀀𠀁` } : body;
  const list = await adapter.instruments();
  assert.ok(list.ok);
  const by = (code: string | undefined) => list.value.instruments.find((i) => i.symbol === code)!;
  assert.equal(by(long).name, '長'.repeat(40));
  assert.equal(by(long).industry, 'x'.repeat(40));
  assert.equal(by(blank).name, blank, '清完是空的：用代號');
  assert.equal(by(odd).name, '台積電');
  assert.equal(by(odd).industry, undefined, '產業別不是文字：不放');
  assert.equal(by(astral).name, `${'甲'.repeat(39)}𠀀`, '照字數切（BMP 以外的字算一個），不切出半個字');
  assert.equal(adapter.warnings.get('contract.text-long'), 3, '名稱與產業別各一次、BMP 以外的那一檔一次');
});

test('5xx 的錯誤訊息遮掉像金鑰、識別資料、網址、email 的字', () => {
  assert.equal(safeMessage('contracts not loaded'), 'contracts not loaded');
  const fakeId = `Z${'0'.repeat(9)}`; // 執行時組出來的假號碼（不合檢查碼）
  assert.equal(safeMessage(`login ${fakeId} key AbCdEf0123456789xyz failed`), 'login … key … failed');
  assert.equal(safeMessage('account 9A95-1234567 at https://x.invalid/a?b=c by a.b@example.com'), 'account … at … by …');
  // 第 8 段握手：Solace 的錯誤原因寫在只有英文字母的長字裡，要留著。
  assert.equal(safeMessage(`sub_code: SubCode(LoginFailure), error_str: "Unable to wait for session to be established"`), 'sub_code: SubCode(LoginFailure), error_str: "Unable to wait for session to be established"');
  assert.equal(safeMessage('token abcdefghijklmnopqrstuvwxyz end'), 'token … end', '20 個字以上的英數字一律遮');
  assert.equal(safeMessage('sub_code: SubCode(SolClientSubCodeTimeoutWaitingForConnect)'), 'sub_code: SubCode(SolClientSubCodeTimeoutWaitingForConnect)', 'SubCode 的名稱留著');
  assert.equal(safeMessage('SubCode(Abc0123456789xyzAbc0123456789)'), 'SubCode(…)', 'SubCode 裡帶數字的照遮');
    assert.equal(safeMessage(42), undefined);
  assert.equal(safeMessage('x'.repeat(5) + ' ' + 'y '.repeat(300))?.length, 400);
});
