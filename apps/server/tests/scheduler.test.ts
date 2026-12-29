// 3-8 查詢的排程（docs/tasks/skeleton.md 3a 第 5 點與〈永豐的使用限制〉）。模擬行情的限制設小：排程器守住的話，模擬行情一次都不會回「超過限制」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClock, createSimAdapter, DEFAULT_CONFIG } from '@istock/adapter-sim';
import type { ManualClock, SimAdapterConfig } from '@istock/adapter-sim';
import type { AdapterResult, Bar, Snapshot, SourceUsage } from '@istock/sdk';
import { createScheduler, memoryLedger } from '../src/core/scheduler.ts';
import type { HaltStore, LedgerStore, SchedulerLimits } from '../src/core/scheduler.ts';
import { TOOK_OVER_SETTING } from '../src/storage/generation.ts';
import type { Storage } from '../src/storage/storage.ts';
import type { Logger } from '../src/core/log.ts';
import { at, DAY, manualTimers, openTestStorage, startHarness, tempDir } from './harness.ts';

interface Extra {
  ledger?: LedgerStore;
  /** 換掉讀用量的方法（預設問模擬行情）。 */
  usage?: (adapterUsage: () => Promise<AdapterResult<SourceUsage>>) => Promise<AdapterResult<SourceUsage>>;
  start?: string;
  afterClose?: () => boolean;
  capped?: ReadonlySet<string>;
  log?: Logger;
  tookOver?: { load(): Promise<boolean>; clear(): Promise<void> };
}

function setup(sim: Partial<SimAdapterConfig>, limits: Partial<SchedulerLimits>, halts: HaltStore = memoryHalts(), extra: Extra = {}) {
  const clock = createClock({ kind: 'manual', day: DAY }) as ManualClock;
  clock.set(at(extra.start ?? '10:00:00'));
  const adapter = createSimAdapter({ config: { ...DEFAULT_CONFIG, instruments: 30, ...sim }, clock, emit() {}, systemNow: () => clock.now() / 1000 });
  const timers = manualTimers(() => clock.now());
  const usage = () => (extra.usage ? extra.usage(() => adapter.usage()) : adapter.usage());
  const scheduler = createScheduler({
    source: 'sim', limits, systemNow: () => clock.now(), timers, tradingDay: DAY, usage, halts,
    ...(extra.ledger ? { ledger: extra.ledger } : {}),
    ...(extra.afterClose ? { afterClose: extra.afterClose } : {}),
    ...(extra.capped ? { capped: extra.capped } : {}),
    ...(extra.log ? { log: extra.log } : {}),
    ...(extra.tookOver ? { tookOver: extra.tookOver } : {}),
  });
  const results: string[] = [];
  /** 每一次真的送給模擬行情的時間（系統時鐘）。 */
  const sentAt: number[] = [];
  const history = (instrument: string, extra: { intradayBackfill?: string; market?: string; key?: string } = {}) => scheduler.request<Bar[]>({
    kind: 'history.bar', key: extra.key ?? `history.bar|${instrument}|${DAY}`, estimateBytes: 1000, expectData: true,
    ...(extra.intradayBackfill ? { intradayBackfill: extra.intradayBackfill, market: extra.market } : {}),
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

test('minute 3.1 收盤後送出的 K 線歷史不算一天的次數：14:00 以前照舊，之後照樣送（每日流量照算），兩個次數分開記', async () => {
  const closed = { v: false };
  const s = setup({}, { windowCount: 50, historyPerDay: 2 }, memoryHalts(), { afterClose: () => closed.v });
  await s.scheduler.start();
  const ids = s.adapter.market.instruments.slice(0, 6).map((i) => i.id);
  const ask = async (id: string) => { const o = s.history(id); await s.run(5); return o; };
  const before = [await ask(ids[0]!), await ask(ids[1]!), await ask(ids[2]!)];
  assert.deepEqual(before.map((o) => (o.ok ? 'ok' : o.code)), ['ok', 'ok', 'historyPerDay']);
  closed.v = true;
  const after = [await ask(ids[3]!), await ask(ids[4]!), await ask(ids[5]!)];
  assert.deepEqual(after.map((o) => (o.ok ? 'ok' : o.code)), ['ok', 'ok', 'ok'], '收盤後不受一天 2 次限制');
  const status = s.scheduler.status();
  assert.deepEqual([status.historyToday, status.historyAfterClose, status.ledgerBytes], [2, 3, 5_000]);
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
  assert.ok(usage.ok && usage.value.bytes <= 2_000, `用了 ${usage.ok && usage.value.bytes} 位元組`);
  assert.ok(refused > 0);
  assert.ok(!s.results.includes('empty'));
});

test('minute 3.2 收盤後每日流量可以用到五成（和收盤以前用的合計）；收盤以前照舊兩成', async () => {
  // 每日上限 10,000 位元組：收盤以前 2,000，收盤後合計 5,000。
  const closed = { v: false };
  const s = setup({ limits: { limitBytes: 10_000 } }, { windowCount: 50 }, memoryHalts(), { afterClose: () => closed.v });
  await s.scheduler.start();
  const ids = s.adapter.market.instruments.map((i) => i.id);
  const ask = async (i: number) => { const o = s.snapshot(ids.slice(i, i + 1)); await s.run(1); return o; };
  let i = 0;
  while ((await ask(i++)).ok) { /* 用到兩成 */ }
  assert.equal(s.scheduler.status().budgetBytes, 2_000);
  const before = s.scheduler.status().ledgerBytes;
  assert.ok(before <= 2_000);
  closed.v = true;
  assert.equal(s.scheduler.status().budgetBytes, 5_000);
  let refused = 0;
  for (let n = 0; n < 20; n++) { const o = await ask(i++); if (!o.ok) { assert.equal(o.code, 'dailyBytes'); refused++; } }
  const used = s.scheduler.status().ledgerBytes;
  assert.ok(used > 2_000 && used <= 5_000, `收盤後合計用了 ${used}`);
  assert.ok(refused > 0, '到了五成就不送');
  const usage = await s.adapter.usage();
  assert.ok(usage.ok && usage.value.bytes <= 5_000);
});

test('3-8 回「超過限制」或空的結果：當天就不再查詢、狀態寫出來；重開之後還是停著；隔一個交易日才恢復', async (t) => {
  const dir = tempDir(t);
  for (const result of ['rateLimited', 'empty'] as const) {
    let storage: Storage = await openTestStorage({ dir });
    const halts = (st: Storage): HaltStore => ({ load: () => st.loadHalt('sim'), save: (h) => st.saveHalt(h), clear: () => st.clearHalt('sim') });
    const s = setup({ historyResult: result }, {}, halts(storage));
    await s.scheduler.start();
    const id = s.adapter.market.instruments[0]!.id;
    const first = s.history(id);
    await s.run(2);
    const got = await first;
    assert.deepEqual(got.ok ? got : { ok: got.ok, reason: got.reason, code: got.code }, { ok: false, reason: 'halted', code: result === 'empty' ? 'empty' : 'rateLimited' });
    if (!got.ok && result !== 'empty') assert.equal(got.message, '模擬的「超過限制」', '轉接器的錯誤說明帶出來');
    assert.equal(s.scheduler.status().halted?.reason, result);
    const calls = s.results.length;
    const again = s.history(s.adapter.market.instruments[1]!.id);
    await s.run(2);
    assert.deepEqual(await again, { ok: false, reason: 'halted' });
    assert.equal(s.results.length, calls, '停掉之後不再送');
    s.scheduler.stop();
    await storage.close();

    // 重開伺服器：停掉的狀態從 userdata.sqlite 讀回來。
    storage = await openTestStorage({ dir });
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

test('3-8 盤中同一檔的回補超過一天的次數就擋下（這裡設成 1 次）', async () => {
  const s = setup({}, { intradayBackfillPerInstrument: 1 });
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

test('盤中先補（可有可無的那一次）：一天的次數用掉一半、或這一檔只剩最後一次就不送，留給要補完的', async () => {
  const s = setup({}, { historyPerDay: 6, intradayBackfillPerInstrument: 2 });
  await s.scheduler.start();
  const [a, b, c] = s.adapter.market.instruments.map((i) => i.id) as [string, string, string];
  const spare = [];
  for (const id of [a, b, c]) {
    spare.push([a, b, c].map((x) => s.scheduler.spareBackfill(x)));
    const sent = s.history(id, { intradayBackfill: id });
    await s.run(2);
    assert.equal((await sent).ok, true);
  }
  assert.deepEqual(spare, [[true, true, true], [false, true, true], [false, false, true]], '補過一次的那一檔只剩一次');
  assert.equal(s.scheduler.spareBackfill(s.adapter.market.instruments[3]!.id), false, '一天 6 次用掉 3 次：都不送');
  s.scheduler.stop();
});

test('盤中先補的次數夠不夠：別的市場看自己那一格補過幾次；收盤後送的不算一天的次數，用掉一半也不擋', async () => {
  let afterClose = false;
  const s = setup({}, { historyPerDay: 4, intradayBackfillPerInstrument: 3 }, memoryHalts(), { afterClose: () => afterClose });
  await s.scheduler.start();
  const [a, b] = s.adapter.market.instruments.map((i) => i.id) as [string, string];
  await s.scheduler.market('night').newTradingDay('2026-12-02');
  for (let i = 0; i < 2; i++) {
    const sent = s.history(a, { key: `night${i}`, intradayBackfill: a, market: 'night' });
    await s.run(2);
    assert.equal((await sent).ok, true);
  }
  assert.deepEqual([a, b].map((x) => s.scheduler.spareBackfill(x, 'night')), [false, false], '一天 4 次用掉 2 次：都不送');
  afterClose = true;
  assert.deepEqual([s.scheduler.spareBackfill(a, 'night'), s.scheduler.spareBackfill(b, 'night'), s.scheduler.spareBackfill(a)], [false, true, true], '夜盤那一檔補過兩次，只剩一次');
  s.scheduler.stop();
});

test('有自己上限的市場：一天的 K 線歷史用到一半、流量用到四分之一就只擋它自己的，台股與沒有上限的市場照樣送；重開接著算，台股換日歸零', async (t) => {
  const dir = tempDir(t);
  const ledgerOf = (st: Storage): LedgerStore => ({ load: () => st.loadLedger('sim'), save: (l) => st.saveLedger(l) });
  let storage = await openTestStorage({ dir });
  const open = () => setup({}, { historyPerDay: 6, dailyBytesFraction: 1, afterCloseBytesFraction: 1, fallbackLimitBytes: 40_000 }, memoryHalts(), {
    ledger: ledgerOf(storage), capped: new Set(['us']), afterClose: () => afterClose, usage: async () => ({ ok: false, error: { code: 'disconnected', message: 'test' } }),
  });
  let afterClose = false;
  let s = open();
  await s.scheduler.start();
  let n = 0;
  /** 一次歷史 K（market 不給就是台股的），估計 1,000 位元組。 */
  const ask = async (market?: string, estimateBytes = 1_000) => {
    const request = { kind: 'history.bar' as const, key: `n${n++}`, estimateBytes, expectData: false, isEmpty: () => false, run: async () => ({ ok: true as const, value: [] }) };
    const sent = market ? s.scheduler.market(market).request(request) : s.scheduler.request(request);
    await s.run(120);
    const got = await sent;
    return got.ok ? 'ok' : got.code;
  };
  assert.deepEqual([await ask('us'), await ask('us'), s.scheduler.spareBackfill('X', 'us'), await ask('us'), await ask('us')], ['ok', 'ok', false, 'ok', 'marketHistory'], '一天 6 次，它最多 3 次');
  s.scheduler.stop();
  await storage.close();
  storage = await openTestStorage({ dir });
  s = open();
  await s.scheduler.start();
  assert.deepEqual([await ask('us'), await ask('taifex'), await ask(), await ask(), await ask()], ['marketHistory', 'ok', 'ok', 'ok', 'historyPerDay'], '重開接著算；總數照舊最多 6 次');
  assert.deepEqual(s.scheduler.status().shares, { us: { bytes: 3_000, history: 3 } });
  // 收盤後不算次數，只看流量：40,000 的四分之一
  afterClose = true;
  assert.deepEqual([await ask('us', 7_000), await ask('us', 1), await ask('taifex', 20_000), await ask()], ['ok', 'marketBytes', 'ok', 'ok']);
  assert.equal(s.scheduler.status().shares?.us?.history, 3);
  afterClose = false;
  await s.scheduler.market('us').newTradingDay('2026-12-02');
  assert.equal(s.scheduler.status().shares?.us?.history, 3, '它自己換日不歸零：來源的額度跟著台股的交易日');
  await s.scheduler.newTradingDay('2026-12-02');
  assert.deepEqual([s.scheduler.status().shares, await ask('us')], [undefined, 'ok']);
  s.scheduler.stop();
  await storage.close();
});

test('3-8 查詢的帳存在 userdata.sqlite：重開之後一天的次數與流量接著算，不會多查', async (t) => {
  const dir = tempDir(t);
  const ledgerOf = (st: Storage): LedgerStore => ({ load: () => st.loadLedger('sim'), save: (l) => st.saveLedger(l) });
  let storage = await openTestStorage({ dir });
  const first = setup({}, { historyPerDay: 3, intradayBackfillPerInstrument: 1 }, memoryHalts(), { ledger: ledgerOf(storage) });
  await first.scheduler.start();
  const ids = first.adapter.market.instruments.map((i) => i.id);
  // 第一檔是盤中補 K 棒（這裡設成每檔每天 1 次）。
  const sent = [first.history(ids[0]!, { intradayBackfill: ids[0]! }), first.history(ids[1]!)];
  await first.run(5);
  assert.deepEqual((await Promise.all(sent)).map((o) => o.ok), [true, true]);
  assert.deepEqual(
    { history: first.scheduler.status().historyToday, sent: first.scheduler.status().sentToday, bytes: first.scheduler.status().ledgerBytes },
    { history: 2, sent: 2, bytes: 2000 },
  );
  first.scheduler.stop();
  await storage.close();

  // 重開：模擬行情的計數從 0 開始（就像來源那邊還沒更新），排程器照自己存的帳算。
  storage = await openTestStorage({ dir });
  const again = setup({}, { historyPerDay: 3, intradayBackfillPerInstrument: 1 }, memoryHalts(), { ledger: ledgerOf(storage) });
  await again.scheduler.start();
  assert.deepEqual(
    { history: again.scheduler.status().historyToday, sent: again.scheduler.status().sentToday, bytes: again.scheduler.status().ledgerBytes },
    { history: 2, sent: 2, bytes: 2000 },
  );
  // 重開之前盤中補過的那一檔：今天不再補。
  const backfillAgain = again.history(ids[0]!, { intradayBackfill: ids[0]!, key: 'again' });
  await again.run(2);
  assert.deepEqual(await backfillAgain, { ok: false, reason: 'backfillUsed' }, '重開之前盤中補過的照樣算');
  const more = [again.history(ids[2]!), again.history(ids[3]!), again.history(ids[4]!)];
  await again.run(5);
  const outcomes = await Promise.all(more);
  assert.deepEqual(outcomes.map((o) => (o.ok ? 'ok' : o.code)), ['ok', 'historyPerDay', 'historyPerDay'], '重開前的 2 次照樣算：一天 3 次');
  assert.equal(again.results.length, 1);
  again.scheduler.stop();
  // 隔一個交易日：帳歸零（存起來的也一樣）。
  await again.scheduler.newTradingDay('2026-12-02');
  const saved = await storage.loadLedger('sim');
  assert.deepEqual({ day: saved?.tradingDay, history: saved?.history, bytes: saved?.bytes }, { day: '2026-12-02', history: 0, bytes: 0 });
  await storage.close();
});

test('同一個交易日改了日期（臨時休市）：帳照算、停掉的照樣停著，只有收盤那一份要重新拿', async () => {
  const halts = memoryHalts();
  const { scheduler, history, run, adapter } = setup({ historyResult: 'empty' }, {}, halts);
  await scheduler.start();
  const [first] = [history(adapter.market.instruments[0]!.id)];
  await run(3);
  await first;
  await scheduler.markClosingFetched(DAY);
  assert.deepEqual([scheduler.closingFetched, scheduler.status().historyToday, scheduler.status().halted?.tradingDay], [true, 1, DAY]);
  await scheduler.reassignDay('2026-12-02');
  assert.deepEqual([scheduler.closingFetched, scheduler.status().historyToday, scheduler.status().halted?.tradingDay], [false, 1, '2026-12-02']);
  assert.equal((halts.saved as { tradingDay: string }).tradingDay, '2026-12-02');
  await scheduler.markClosingFetched(DAY);
  assert.equal(scheduler.closingFetched, false, '前一個日期的不記');
  await scheduler.markClosingFetched('2026-12-02');
  assert.equal(scheduler.closingFetched, true);
  scheduler.stop();
});

test('3-8 來源的用量讀不到：上限照官方最低一級算兩成，隔 60 秒再讀；讀到了改用來源的', async () => {
  let reads = 0;
  let failing = true;
  const s = setup({ limits: { limitBytes: 50_000 } }, { windowCount: 50, fallbackLimitBytes: 10_000 }, memoryHalts(), {
    usage: async (real) => { reads++; return failing ? { ok: false, error: { code: 'disconnected', message: 'test' } } : real(); },
  });
  await s.scheduler.start();
  assert.equal(reads, 1);
  assert.deepEqual({ limit: s.scheduler.status().limitBytes, budget: s.scheduler.status().budgetBytes }, { limit: undefined, budget: 2_000 }, '來源的上限不知道；預算照 10,000 的兩成');
  // 每次 300 位元組（一檔）：預算 2,000 最多 6 次。
  const ids = s.adapter.market.instruments.map((i) => i.id);
  const outcomes = [];
  for (let i = 0; i < 10; i++) { const o = s.snapshot([ids[i]!]); await s.run(1); outcomes.push(await o); }
  assert.deepEqual(outcomes.map((o) => (o.ok ? 'ok' : o.code)), [...Array(6).fill('ok'), ...Array(4).fill('dailyBytes')]);
  assert.equal(s.results.length, 6);
  // 每次送完都讀一次（失敗），讀不到的時候 60 秒內不再因為要送而多讀。
  const afterSends = reads;
  failing = false;
  await s.run(10, 1000);
  s.snapshot([ids[20]!]);
  await s.run(1);
  assert.equal(reads, afterSends, '60 秒還沒到不讀');
  await s.run(60, 1000);
  const later = s.snapshot([ids[21]!]);
  await s.run(2);
  assert.ok(reads > afterSends, '隔 60 秒再讀一次');
  assert.equal(s.scheduler.status().limitBytes, 50_000, '讀到了改用來源回報的上限');
  assert.equal((await later).ok, true, '預算變成 10,000');
});

test('3-8 來源回報的已用沒更新：照自己記的帳停在兩成', async () => {
  // 來源一直回「用了 0」，上限 10,000：自己記的帳每次加 300，到 2,000 就停。
  const s = setup({}, { windowCount: 50 }, memoryHalts(), {
    usage: async () => ({ ok: true, value: { connections: 1, bytes: 0, limitBytes: 10_000, remainingBytes: 10_000 } }),
  });
  await s.scheduler.start();
  const ids = s.adapter.market.instruments.map((i) => i.id);
  const outcomes = [];
  for (let i = 0; i < 10; i++) { const o = s.snapshot([ids[i]!]); await s.run(1); outcomes.push(await o); }
  assert.deepEqual(outcomes.map((o) => (o.ok ? 'ok' : o.code)), [...Array(6).fill('ok'), ...Array(4).fill('dailyBytes')]);
  assert.equal(s.scheduler.status().ledgerBytes, 1_800);
});

test('3-8 查詢 30 秒沒回就逾時：等的人拿到 timeout、同樣的請求可以再送；晚到的「超過限制」照樣停掉', async () => {
  const s = setup({}, { queryTimeoutMs: 30_000 });
  await s.scheduler.start();
  let release!: (r: AdapterResult<Snapshot[]>) => void;
  let runs = 0;
  const stuck = () => s.scheduler.request<Snapshot[]>({
    kind: 'snapshot', key: 'snapshot|stuck', estimateBytes: 300, expectData: true, isEmpty: (v) => v.length === 0,
    run: () => { runs++; return new Promise((resolve) => { release = resolve; }); },
  });
  const first = stuck();
  await s.run(1, 100);
  const releaseFirst = release;
  await s.run(298, 100);
  assert.equal(await Promise.race([first.then(() => 'done'), new Promise((r) => setImmediate(() => r('waiting')))]), 'waiting', '29.9 秒還在等');
  await s.run(2, 100);
  assert.deepEqual(await first, { ok: false, reason: 'failed', code: 'timeout' });
  const second = stuck();
  await s.run(1);
  assert.equal(runs, 2, '同樣的請求再送一次');
  // 第一次的結果晚到，是「超過限制」：當天停掉。
  releaseFirst({ ok: false, error: { code: 'rateLimited', message: 'test' } });
  await s.run(2);
  assert.equal(s.scheduler.halted, true);
  release({ ok: true, value: [] });
  await s.run(2);
  void second;
});

test('3-8 讀來源的用量卡住不回：啟動等到逾時就往下走（照保守的預算）；查詢的結果不用等讀用量', async () => {
  let hang = true;
  let reads = 0;
  const s = setup({}, { queryTimeoutMs: 30_000, usageRetryMs: 60_000, fallbackLimitBytes: 10_000 }, memoryHalts(), {
    usage: (real) => { reads++; return hang ? new Promise(() => {}) : real(); },
  });
  let started = false;
  void s.scheduler.start().then(() => { started = true; });
  await s.run(299, 100);
  assert.equal(started, false, '29.9 秒還在等');
  await s.run(2, 100);
  assert.equal(started, true, '30 秒逾時就往下走');
  assert.equal(s.scheduler.status().budgetBytes, 2_000, '照官方最低一級的兩成');
  // 查詢送出去、來源馬上回：送完之後讀用量又卡住，結果照樣馬上拿到。
  const ids = s.adapter.market.instruments.map((i) => i.id);
  await s.run(600, 100);
  const outcome = s.snapshot([ids[0]!]);
  await s.run(2, 100);
  assert.equal(await Promise.race([outcome.then((o) => (o.ok ? 'ok' : o.code)), new Promise((r) => setImmediate(() => r('waiting')))]), 'ok');
  assert.ok(reads >= 2, '送完照樣讀一次用量');
  // 讀用量恢復：之後照樣讀得到。
  hang = false;
  await s.run(700, 100);
  const later = s.snapshot([ids[1]!]);
  await s.run(2, 100);
  assert.equal((await later).ok, true);
  assert.notEqual(s.scheduler.status().limitBytes, undefined, '讀到了來源的上限');
});

test('3-8 讀用量逾時之後才回的結果不用；照保守的預算會被拒絕、等讀用量的查詢，等的時候停掉就回失敗、不送出去', async () => {
  const reads: ((r: AdapterResult<SourceUsage>) => void)[] = [];
  const big: AdapterResult<SourceUsage> = { ok: true, value: { connections: 1, bytes: 0, limitBytes: 1_000_000_000, remainingBytes: 1_000_000_000 } };
  const s = setup({}, { queryTimeoutMs: 30_000, usageRetryMs: 60_000, fallbackLimitBytes: 10_000 }, memoryHalts(), {
    usage: () => new Promise((resolve) => reads.push(resolve)),
  });
  const started = s.scheduler.start();
  await s.run(301, 100);
  await started;
  // 30 秒逾時之後才回：不用，照樣是保守的預算。
  reads.shift()!(big);
  await s.run(1);
  assert.deepEqual({ limit: s.scheduler.status().limitBytes, budget: s.scheduler.status().budgetBytes }, { limit: undefined, budget: 2_000 });
  // 60 秒後可以再讀。3,000 位元組照保守的預算（2,000）會被拒絕：等讀完用量再判斷。
  await s.run(600, 100);
  let ran = 0;
  const outcome = s.scheduler.request<Snapshot[]>({
    kind: 'snapshot', key: 'snapshot|big', estimateBytes: 3_000, expectData: true, isEmpty: (v) => v.length === 0,
    run: async () => { ran++; return { ok: true, value: [] }; },
  });
  await s.run(1);
  assert.equal(reads.length, 1, '正在讀用量');
  s.scheduler.stop();
  reads.shift()!(big);
  await s.run(2);
  const result = await Promise.race([outcome, new Promise<'stuck'>((resolve) => { const timer = setTimeout(() => resolve('stuck'), 2_000); timer.unref(); })]);
  assert.deepEqual(result, { ok: false, reason: 'failed', code: 'stopped' });
  assert.equal(ran, 0, '停掉之後沒有送出去');
});

test('3-8 換日時前一天的讀用量（查完在背景讀的）還沒回來：等它回來之後另外讀一次，新的一天用新讀到的', async () => {
  const reads: ((r: AdapterResult<SourceUsage>) => void)[] = [];
  const used = (bytes: number): AdapterResult<SourceUsage> => ({ ok: true, value: { connections: 1, bytes, limitBytes: 100_000_000, remainingBytes: 100_000_000 - bytes } });
  const s = setup({}, { queryTimeoutMs: 30_000 }, memoryHalts(), { usage: () => new Promise((resolve) => reads.push(resolve)) });
  const started = s.scheduler.start();
  await s.run(1);
  reads.shift()!(used(0));
  await started;
  const ids = s.adapter.market.instruments.map((i) => i.id);
  const last = s.snapshot([ids[0]!]);
  await s.run(1);
  assert.equal((await last).ok, true);
  assert.equal(reads.length, 1, '查完在背景讀用量，還沒回來');
  const rolled = s.scheduler.newTradingDay('2026-12-02');
  await s.run(1);
  // 回來的是前一天的用量（快用完了）：不當成新的一天的。
  reads.shift()!(used(99_900_000));
  await s.run(1);
  assert.equal(reads.length, 1, '換日另外讀一次');
  reads.shift()!(used(0));
  await rolled;
  assert.equal(s.scheduler.status().usedBytes, 0);
});

test('3-8 換日那一刻讀到的用量還是前一天的（來源晚一點才重算）：因為流量被拒絕時，隔 60 秒再讀一次，讀到新的就放行', async () => {
  const used = (bytes: number): AdapterResult<SourceUsage> => ({ ok: true, value: { connections: 1, bytes, limitBytes: 100_000, remainingBytes: 100_000 - bytes } });
  let stale = false;
  let reads = 0;
  const s = setup({}, { windowCount: 50, usageRetryMs: 60_000 }, memoryHalts(), { usage: async () => { reads++; return used(stale ? 90_000 : 0); } });
  await s.scheduler.start();
  stale = true;
  await s.scheduler.newTradingDay('2026-12-02');
  assert.equal(s.scheduler.status().usedBytes, 90_000, '換日讀到的是前一天的');
  const ids = s.adapter.market.instruments.map((i) => i.id);
  const first = s.snapshot([ids[0]!]);
  await s.run(1);
  assert.deepEqual(await first, { ok: false, reason: 'budget', code: 'dailyBytes' });
  const afterRollover = reads;
  await s.run(30, 1000);
  const second = s.snapshot([ids[1]!]);
  await s.run(1);
  assert.equal((await second).ok, false, '60 秒內不再讀');
  assert.equal(reads, afterRollover);
  stale = false;
  await s.run(31, 1000);
  const third = s.snapshot([ids[2]!]);
  await s.run(2);
  assert.ok(reads > afterRollover, '被拒絕又隔了 60 秒：再讀一次');
  assert.equal((await third).ok, true, '讀到新的一天的用量就放行');
  assert.equal(s.scheduler.status().usedBytes, 0);
});

/** 只記 info 的事件與欄位。 */
function infoLog(): Logger & { infos: { event: string; fields: Record<string, unknown> | undefined }[] } {
  const infos: { event: string; fields: Record<string, unknown> | undefined }[] = [];
  return {
    infos,
    info: (event, fields) => { infos.push({ event, fields: fields as Record<string, unknown> | undefined }); },
    warn: () => {}, error: () => {}, flush: async () => {}, close: async () => {},
  } as Logger & { infos: typeof infos };
}

test('3-8 再讀用量還是舊的：照舊拒絕、記一筆 usage-recheck（已用的前後、allowed: false）；一直被拒絕時一分鐘最多讀一次', async () => {
  const used = (bytes: number): AdapterResult<SourceUsage> => ({ ok: true, value: { connections: 1, bytes, limitBytes: 100_000, remainingBytes: 100_000 - bytes } });
  let reads = 0;
  const log = infoLog();
  const s = setup({}, { windowCount: 50, usageRetryMs: 60_000 }, memoryHalts(), { log, usage: async () => { reads++; return used(90_000); } });
  await s.scheduler.start();
  await s.scheduler.newTradingDay('2026-12-02');
  const ids = s.adapter.market.instruments.map((i) => i.id);
  const before = reads;
  // 5 分鐘、每 10 秒一個不同的查詢：全部被拒絕
  const outcomes: Promise<{ ok: boolean }>[] = [];
  for (let i = 0; i < 30; i++) {
    outcomes.push(s.snapshot([ids[i % ids.length]!, `x${i}`]));
    await s.run(100, 100);
  }
  for (const o of outcomes) assert.equal((await o).ok, false);
  assert.equal(reads - before, 4, '5 分鐘裡一分鐘最多讀一次（換日剛讀過，60 秒後才再讀）');
  const rechecks = log.infos.filter((l) => l.event === 'scheduler.usage-recheck');
  assert.equal(rechecks.length, reads - before);
  assert.deepEqual(rechecks[0]!.fields, { source: 'sim', kind: 'snapshot', usedBefore: 90_000, usedAfter: 90_000, allowed: false });
  assert.equal(s.results.length, 0, '一次都沒有送出去');
});

test('3-8 自己記的帳已經超過預算：來源回報多少都一樣，被拒絕時不再讀用量', async () => {
  const used = (bytes: number): AdapterResult<SourceUsage> => ({ ok: true, value: { connections: 1, bytes, limitBytes: 100_000, remainingBytes: 100_000 - bytes } });
  let reads = 0;
  const s = setup({}, { windowCount: 50, usageRetryMs: 60_000 }, memoryHalts(), { usage: async () => { reads++; return used(0); } });
  await s.scheduler.start();
  const ids = s.adapter.market.instruments.map((i) => i.id);
  // 預算 100,000 的兩成 = 20,000；20 檔的快照估 6,000，送三次自己的帳記到 18,000（來源回報的一直是 0）
  for (let i = 0; i < 3; i++) { const r = s.snapshot(ids.slice(i, i + 20)); await s.run(3); assert.equal((await r).ok, true); }
  await s.run(700, 100);
  const before = reads;
  const rejected = s.snapshot(ids.slice(0, 20));
  await s.run(3);
  assert.deepEqual(await rejected, { ok: false, reason: 'budget', code: 'dailyBytes' });
  assert.equal(reads, before, '自己的帳就超過了，讀了也一樣');
});

test('3-8 別的查詢正在再讀用量時進來、也會因為流量被拒絕的：等那一次讀完再判斷', async () => {
  const used = (bytes: number): AdapterResult<SourceUsage> => ({ ok: true, value: { connections: 1, bytes, limitBytes: 100_000, remainingBytes: 100_000 - bytes } });
  let stale = false;
  const pending: ((r: AdapterResult<SourceUsage>) => void)[] = [];
  const s = setup({}, { windowCount: 50, usageRetryMs: 60_000 }, memoryHalts(), {
    usage: () => (stale ? new Promise((resolve) => { pending.push(resolve); }) : Promise.resolve(used(0))),
  });
  await s.scheduler.start();
  stale = true;
  const rolled = s.scheduler.newTradingDay('2026-12-02');
  await s.run(1);
  pending.shift()!(used(90_000));
  await rolled;
  await s.run(61, 1000);
  const ids = s.adapter.market.instruments.map((i) => i.id);
  const first = s.snapshot([ids[0]!]);
  const second = s.snapshot([ids[1]!]);
  await s.run(1);
  assert.equal(pending.length, 1, '只讀一次');
  pending.shift()!(used(0));
  await s.run(3);
  assert.equal((await first).ok, true);
  assert.equal((await second).ok, true, '同時進來的也照新讀到的放行');
});


test('3-8 伺服器一直重開也不會一直刷新全市場快照：每個時段最多一次（重開之前的也算），重開時用存起來的那一份', async (t) => {
  const dir = tempDir(t);
  const refreshes = (h: { adapterCalls: { kind: string }[] }) => h.adapterCalls.filter((c) => c.kind === 'snapshots').length;
  const h = await startHarness({ dir, start: at('09:04:00') });
  await h.settle();
  assert.equal(refreshes(h), 1, '啟動時刷新一次（算在 08:45 那個時段）');
  await h.advance(at('09:06:00'), 10_000_000);
  await h.settle();
  assert.equal(refreshes(h), 2, '09:05 照排好的刷新（離上一次只有 1 分鐘也一樣）');
  const before = h.core.snapshots.all().length;
  await h.stop();
  for (const start of ['09:10:00', '09:15:00', '09:20:00']) {
    const again = await startHarness({ dir, start: at(start) });
    await again.settle();
    assert.equal(refreshes(again), 0, `${start} 重開：09:05 那個時段刷新過了，不刷新`);
    assert.equal(again.core.snapshots.all().length, before, '用存起來的那一份');
    if (start !== '09:20:00') await again.stop();
    else {
      await again.advance(at('09:35:00'), 10_000_000);
      await again.settle();
      assert.equal(refreshes(again), 1, '09:35 照排好的刷新');
      await again.stop();
    }
  }
});

test('3-8 等別的查詢再讀用量的時候停掉：兩個都回失敗、不送出去', async () => {
  const used = (bytes: number): AdapterResult<SourceUsage> => ({ ok: true, value: { connections: 1, bytes, limitBytes: 100_000, remainingBytes: 100_000 - bytes } });
  let stale = false;
  const pending: ((r: AdapterResult<SourceUsage>) => void)[] = [];
  const s = setup({}, { windowCount: 50, usageRetryMs: 60_000 }, memoryHalts(), {
    usage: () => (stale ? new Promise((resolve) => { pending.push(resolve); }) : Promise.resolve(used(0))),
  });
  await s.scheduler.start();
  stale = true;
  const rolled = s.scheduler.newTradingDay('2026-12-02');
  await s.run(1);
  pending.shift()!(used(90_000));
  await rolled;
  await s.run(61, 1000);
  const ids = s.adapter.market.instruments.map((i) => i.id);
  const first = s.snapshot([ids[0]!]);
  const second = s.snapshot([ids[1]!]);
  await s.run(1);
  assert.equal(pending.length, 1);
  s.scheduler.stop();
  pending.shift()!(used(0));
  assert.deepEqual(await first, { ok: false, reason: 'failed', code: 'stopped' });
  assert.deepEqual(await second, { ok: false, reason: 'failed', code: 'stopped' });
  assert.equal(s.results.length, 0);
});

// 每日上限 100,000：盤中兩成 20,000、連同前一天沒歸零的最多八成 80,000。
const reportOf = (bytes: number): AdapterResult<SourceUsage> => ({ ok: true, value: { connections: 1, bytes, limitBytes: 100_000, remainingBytes: 100_000 - bytes } });

test('來源早上沒有歸零：換日 60 秒後讀到的還是前一天的，就只算今天多出來的兩成；連同前一天的最多八成；後來歸零了照全部的算', async () => {
  const source = { bytes: 0 };
  const s = setup({}, { windowCount: 50 }, memoryHalts(), { usage: async () => reportOf(source.bytes) });
  await s.scheduler.start();
  source.bytes = 30_000;
  const ids = s.adapter.market.instruments.map((i) => i.id);
  let n = 0;
  const ask = async (count: number) => { const o = s.snapshot([...ids.slice(0, count - 1), `x${n++}`]); await s.run(3); return o; };
  await s.history(ids[0]!);
  await s.run(3);
  assert.equal(s.scheduler.status().usedBytes, 30_000, '前一天最後讀到的');
  await s.scheduler.newTradingDay('2026-12-02');
  assert.deepEqual(await ask(1), { ok: false, reason: 'budget', code: 'dailyBytes' }, '剛換日：可能只是還沒換，先不放行');
  await s.run(61, 1000);
  assert.notEqual((await ask(1) as { code?: string }).code, 'dailyBytes', '隔 60 秒再讀還是沒歸零：放行');
  assert.equal(s.scheduler.status().carriedBytes, 30_000);
  // 今天多出來的到兩成就停。
  source.bytes = 49_900;
  await ask(1);
  assert.deepEqual(await ask(1), { ok: false, reason: 'budget', code: 'dailyBytes' });
  assert.equal(s.scheduler.bytesLeft(50), true);
  assert.equal(s.scheduler.bytesLeft(50, 0.9), false, '只用到幾成的照幾成算');
  // 歸零：前一天的不再扣。
  source.bytes = 1_000;
  await s.run(61, 1000);
  assert.notEqual((await ask(1) as { code?: string }).code, 'dailyBytes');
  assert.equal(s.scheduler.status().carriedBytes, undefined);
  assert.equal(s.scheduler.bytesLeft(18_000), true);
  assert.equal(s.scheduler.bytesLeft(19_500), false);
});

test('來源早上沒有歸零、前一天用得很多：今天的兩成還沒用完，總量到八成一樣停', async () => {
  const source = { bytes: 70_000 };
  const s = setup({}, { windowCount: 50 }, memoryHalts(), { usage: async () => reportOf(source.bytes) });
  await s.scheduler.start();
  await s.scheduler.newTradingDay('2026-12-02');
  await s.run(61, 1000);
  const ids = s.adapter.market.instruments.map((i) => i.id);
  const first = s.snapshot([ids[0]!]);
  await s.run(3);
  assert.equal((await first).ok, true);
  assert.equal(s.scheduler.bytesLeft(9_000), true);
  assert.equal(s.scheduler.bytesLeft(10_001), false);
});

test('來源早上沒有歸零：不急的（1 分 K 的收集）合計到六成就停，留兩成給隔天盤中', async () => {
  const s = setup({}, { windowCount: 50 }, memoryHalts(), { usage: async () => reportOf(55_000) });
  await s.scheduler.start();
  await s.scheduler.newTradingDay('2026-12-02');
  await s.run(61, 1000);
  const first = s.snapshot([s.adapter.market.instruments[0]!.id]);
  await s.run(3);
  assert.equal((await first).ok, true);
  assert.equal(s.scheduler.status().carriedBytes, 55_000);
  assert.deepEqual([s.scheduler.bytesLeft(4_000, 0.9), s.scheduler.bytesLeft(5_001, 0.9), s.scheduler.bytesLeft(5_001)], [true, false, true]);
});

test('來源早上沒有歸零：換日後整天讀不到用量，再隔一天照更早那一天讀到的算', async (t) => {
  let fails = false;
  const storage = await openTestStorage({ dir: tempDir(t), flushEveryMs: 5 });
  const ledger: LedgerStore = { load: () => storage.loadLedger('sim'), save: (l) => storage.saveLedger(l) };
  const usage = async () => (fails ? { ok: false as const, error: { code: 'disconnected' as const, message: 'test' } } : reportOf(40_000));
  const s = setup({}, { windowCount: 50 }, memoryHalts(), { ledger, usage });
  await s.scheduler.start();
  fails = true;
  await s.scheduler.newTradingDay('2026-12-02');
  await s.scheduler.markSnapshotSlot(1);
  // 重開在再隔一天。
  const clock = createClock({ kind: 'manual', day: '2026-12-03' }) as ManualClock;
  clock.set(at('10:00:00', '2026-12-03'));
  const again = createScheduler({ source: 'sim', systemNow: () => clock.now(), timers: manualTimers(() => clock.now()), tradingDay: '2026-12-03', usage, halts: memoryHalts(), ledger });
  await again.start();
  await again.markSnapshotSlot(1);
  assert.equal((await storage.loadLedger('sim'))!.previousUsed, 40_000);
  // 一直開著的也一樣。
  await s.scheduler.newTradingDay('2026-12-03');
  await s.scheduler.markSnapshotSlot(2);
  assert.equal((await storage.loadLedger('sim'))!.previousUsed, 40_000);
});

test('來源早上沒有歸零：前一天最後讀到的存在帳裡，換日前後重開都接著算；重開後又讀到變少就不扣', async (t) => {
  const storage = await openTestStorage({ dir: tempDir(t), flushEveryMs: 5 });
  const ledger: LedgerStore = { load: () => storage.loadLedger('sim'), save: (l) => storage.saveLedger(l) };
  const day1 = setup({}, { windowCount: 50 }, memoryHalts(), { ledger, usage: async () => reportOf(40_000) });
  await day1.scheduler.start();
  await day1.scheduler.markSnapshotSlot(1);
  // 隔天才重開：存著的是前一天的帳。
  const boot = (bytes: number) => {
    const clock = createClock({ kind: 'manual', day: '2026-12-02' }) as ManualClock;
    clock.set(at('10:00:00', '2026-12-02'));
    const timers = manualTimers(() => clock.now());
    const scheduler = createScheduler({ source: 'sim', systemNow: () => clock.now(), timers, tradingDay: '2026-12-02', usage: async () => reportOf(bytes), halts: memoryHalts(), ledger });
    const ask = async (key: string) => {
      const o = scheduler.request<number[]>({ kind: 'snapshot', key, estimateBytes: 100, expectData: false, isEmpty: () => false, run: async () => ({ ok: true, value: [1] }) });
      for (let i = 0; i < 20; i++) { clock.advance(100_000); timers.fire(); await new Promise((r) => setImmediate(r)); }
      return o;
    };
    return { clock, scheduler, ask };
  };
  const a = boot(40_000);
  await a.scheduler.start();
  assert.equal((await a.ask('a1')).ok, false);
  a.clock.advance(61_000_000);
  assert.equal((await a.ask('a2')).ok, true);
  assert.equal(a.scheduler.status().carriedBytes, 40_000);
  await a.scheduler.markSnapshotSlot(2);
  // 同一天又重開：已經知道沒歸零，不用再等。
  const b = boot(40_500);
  await b.scheduler.start();
  assert.equal(b.scheduler.status().carriedBytes, 40_000);
  assert.equal((await b.ask('b1')).ok, true);
  // 又重開時來源已經歸零。
  const c = boot(300);
  await c.scheduler.start();
  assert.equal(c.scheduler.status().carriedBytes, undefined);
  assert.equal((await c.ask('c1')).ok, true);
});

test('來源早上沒有歸零：換日前送出去、換日後才回來的用量是前一天最後的，照它扣', async () => {
  const pending: ((r: AdapterResult<SourceUsage>) => void)[] = [];
  let hold = false;
  const s = setup({}, { windowCount: 50 }, memoryHalts(), { usage: () => (hold ? new Promise((resolve) => { pending.push(resolve); }) : Promise.resolve(reportOf(10_000))) });
  await s.scheduler.start();
  hold = true;
  const ids = s.adapter.market.instruments.map((i) => i.id);
  const last = s.snapshot([ids[0]!]);
  await s.run(3);
  assert.equal((await last).ok, true);
  assert.equal(pending.length, 1, '前一天最後一次查完在讀用量');
  const rolled = s.scheduler.newTradingDay('2026-12-02');
  await s.run(1);
  pending.shift()!(reportOf(35_000));
  await s.run(1);
  hold = false;
  pending.shift()!(reportOf(35_000));
  await rolled;
  hold = true;
  await s.run(61, 1000);
  const ask = s.snapshot([ids[1]!]);
  await s.run(1);
  pending.shift()!(reportOf(35_000));
  await s.run(3);
  assert.equal((await ask).ok, true);
  assert.equal(s.scheduler.status().carriedBytes, 35_000);
});

test('剛從另一台換過來的那天：不查 K 線歷史，商品清單與快照照查；重開照樣，換日就恢復', async (t) => {
  const storage = await openTestStorage({ dir: tempDir(t), flushEveryMs: 5 });
  await storage.setSetting(TOOK_OVER_SETTING, '1');
  const saved: boolean[] = [];
  const ledger: LedgerStore = { load: () => storage.loadLedger('sim'), save: async (l) => { await storage.saveLedger(l); saved.push((await storage.getSetting(TOOK_OVER_SETTING)) !== undefined); } };
  const tookOver = { load: async () => (await storage.getSetting(TOOK_OVER_SETTING)) !== undefined, clear: () => storage.setSetting(TOOK_OVER_SETTING, undefined) };
  for (const open of [1, 2]) {
    const s = setup({}, {}, memoryHalts(), { ledger, tookOver, afterClose: () => after });
    let after = false;
    await s.scheduler.start();
    const id = s.adapter.market.instruments[open]!.id;
    assert.deepEqual([await s.history(id), s.scheduler.spareBackfill(id), s.scheduler.status().tookOver], [{ ok: false, reason: 'budget', code: 'tookOver' }, false, true], `第 ${open} 次開`);
    after = true;
    await s.scheduler.reassignDay(DAY);
    assert.deepEqual([(await s.history(id)).ok, s.scheduler.spareBackfill(id)], [false, false], '收盤後、改了日期也一樣');
    assert.equal((await s.snapshot([id])).ok, true);
    assert.equal((await s.scheduler.request({ kind: 'instrument.list', key: 'i', estimateBytes: 1, expectData: false, isEmpty: () => false, run: async () => ({ ok: true, value: [] }) })).ok, true);
    if (open === 1) assert.equal(saved[0], true, '帳先存好才拿掉記號');
    assert.equal(await storage.getSetting(TOOK_OVER_SETTING), undefined);
    if (open === 1) continue;
    await s.scheduler.newTradingDay('2026-12-02');
    assert.deepEqual([(await s.history(id)).ok, s.scheduler.status().tookOver], [true, undefined]);
  }
});

test('換過來的記號真的接到伺服器上：開著的那天一次歷史都不查', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('10:00:00'), beforeStart: (storage: Storage) => storage.setSetting(TOOK_OVER_SETTING, String(at('08:30:00'))) });
  await h.settle();
  assert.equal(h.core.scheduler.status().tookOver, true);
  assert.deepEqual(await h.core.scheduler.request({ kind: 'history.bar', key: 'x', estimateBytes: 1, expectData: false, isEmpty: () => false, run: async () => ({ ok: true, value: [] }) }), { ok: false, reason: 'budget', code: 'tookOver' });
  assert.equal(await h.storage.getSetting(TOOK_OVER_SETTING), undefined);
  // 前一個交易日換過來、今天才開：今天的額度和那天沒有關係。
  const late = await startHarness({ dir: tempDir(t), start: at('10:00:00'), beforeStart: (storage: Storage) => storage.setSetting(TOOK_OVER_SETTING, String(at('20:00:00', '2026-11-30'))) });
  await late.settle();
  assert.deepEqual([late.core.scheduler.status().tookOver, await late.storage.getSetting(TOOK_OVER_SETTING)], [undefined, undefined]);
});
