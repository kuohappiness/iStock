// 1-6 模擬行情（docs/tasks/skeleton.md 第 1 段），用 manual 時鐘。
// 「一整天的輸出雜湊」寫死在這裡：Linux 與 Windows 的 CI 都跑這支，兩邊算出同一個值才會過。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { barsFromTrades, isOnTick, localTextToMicros, tickRule } from '@istock/sdk';
import type { Bar, Book, MarketData, SourceStatus, Trade } from '@istock/sdk';
import { adapter as factory, createClock, createSimAdapter, DEFAULT_CONFIG } from '../src/index.ts';
import type { ManualClock, SimAdapterConfig } from '../src/index.ts';
import { buildUniverse, chineseNumber, simSymbol } from '../src/universe.ts';

const DAY = '2026-12-01';
const at = (hms: string) => localTextToMicros(`${DAY}T${hms}`);
const IDS = Array.from({ length: 10 }, (_, i) => `SIM:${simSymbol(i * 97 + 1)}`);

/** 跑一整天：訂閱 ids 的成交與五檔，時鐘一分鐘一分鐘走到 15:00。 */
async function runDay(config: Partial<SimAdapterConfig> = {}, ids = IDS) {
  const clock = createClock({ kind: 'manual', day: DAY }) as ManualClock;
  const out: MarketData[] = [];
  const sim = createSimAdapter({ config: { ...DEFAULT_CONFIG, subscriptionLimit: 200, ...config }, clock, emit: (d) => out.push(d) });
  for (const id of ids) {
    assert.equal((await sim.subscribe(id, 'trade')).ok, true);
    assert.equal((await sim.subscribe(id, 'book')).ok, true);
  }
  sim.pump();
  while (clock.now() < at('15:00:00')) { clock.advance(60_000_000); sim.pump(); }
  return { sim, clock, out };
}

const digest = (events: readonly MarketData[]) => {
  const hash = createHash('sha256');
  for (const e of events) hash.update(`${JSON.stringify(e)}\n`);
  return hash.digest('hex');
};

const base = await runDay();
const trades = base.out.filter((e): e is Trade => e.type === 'trade');
const books = base.out.filter((e): e is Book => e.type === 'book');

test('同一個種子、設定與日期，一整天的輸出雜湊相同；換種子就不同；Linux 與 Windows 一樣', async () => {
  assert.ok(trades.length > 10_000, `成交 ${trades.length} 筆`);
  assert.equal(digest((await runDay()).out), digest(base.out));
  assert.notEqual(digest((await runDay({ seed: 2 })).out), digest(base.out));
  // 一次走完和一分鐘一分鐘走，推出去的一樣（不受 pump 的時機影響）。
  const clock = createClock({ kind: 'manual', day: DAY }) as ManualClock;
  const once: MarketData[] = [];
  const sim = createSimAdapter({ config: { ...DEFAULT_CONFIG, subscriptionLimit: 200 }, clock, emit: (d) => once.push(d) });
  for (const id of IDS) { await sim.subscribe(id, 'trade'); await sim.subscribe(id, 'book'); }
  sim.pump();
  clock.set(at('15:00:00'));
  sim.pump();
  assert.equal(digest(once), digest(base.out));
  // 改了產生器、這個值跟著變的話，確認是刻意的改動再更新。
  assert.equal(digest(base.out), 'c52e2644347cb64dbb8c788366a2092c526a240e73c8034a00ad1e40c9c146fa');
});

test('每個價格都在升降單位上、在漲跌停之間；代號都在 SIM 市場', () => {
  const plans = new Map(IDS.map((id) => [id, base.sim.market.plan(base.sim.market.find(id)!, DAY)]));
  for (const e of [...trades, ...books]) {
    assert.ok(e.instrument.startsWith('SIM:'));
    const inst = base.sim.market.find(e.instrument)!;
    const plan = plans.get(e.instrument)!;
    const prices = e.type === 'trade' ? [e.price] : [...e.bids, ...e.asks].flatMap((l) => (l.price === undefined ? [] : [l.price]));
    for (const price of prices) {
      assert.ok(isOnTick(inst.rule, price), `${e.instrument} ${price} 不在升降單位上`);
      assert.ok(price >= plan.limitDown && price <= plan.limitUp, `${e.instrument} ${price} 超出漲跌停`);
    }
  }
  for (const e of trades) assert.ok(Number.isSafeInteger(e.size) && e.size > 0);
});

test('試撮只出現在 08:30～09:00 與 13:25～收盤（延後收盤的到 13:33），而且都標 trial', () => {
  for (const e of [...trades, ...books]) {
    const plan = base.sim.market.plan(base.sim.market.find(e.instrument)!, DAY);
    const close = base.sim.market.closeAt(plan);
    const inTrialTime = (e.ts >= at('08:30:00') && e.ts < at('09:00:00')) || (e.ts >= at('13:25:00') && e.ts < close);
    assert.equal(e.trial === true, inTrialTime, `${e.instrument} ${e.type} ${e.ts}`);
  }
  assert.ok(trades.some((t) => t.trial) && books.some((b) => b.trial));
  // 💡 試撮的五檔偶爾有市價單那一檔（沒有價格）；不是試撮的五檔都有價格。
  assert.ok(books.some((b) => b.trial && [...b.bids, ...b.asks].some((l) => l.price === undefined)));
  assert.ok(books.every((b) => b.trial || [...b.bids, ...b.asks].every((l) => l.price !== undefined)));
});

test('盤中的階段照時間變；14:30 的盤後定價標成 fixed', () => {
  const statuses = base.out.filter((e): e is SourceStatus => e.type === 'sourceStatus');
  assert.deepEqual(statuses.map((s) => [s.ts, s.phase, s.state]), [
    [at('08:00:00'), 'preopen', 'connected'], [at('08:30:00'), 'openingAuction', 'connected'], [at('09:00:00'), 'continuous', 'connected'],
    [at('13:25:00'), 'closingAuction', 'connected'], [at('13:30:00'), 'closed', 'connected'],
  ]);
  const fixed = trades.filter((t) => t.session === 'fixed');
  assert.ok(fixed.length > 0);
  for (const t of fixed) assert.equal(t.ts, at('14:30:00'));
});

test('在設定的時間斷線再重連：sourceStatus 照時間送，斷線期間收不到資料', async () => {
  const { out } = await runDay({ disconnect: { at: '10:00:00', seconds: 30 } }, IDS.slice(0, 3));
  const statuses = out.filter((e): e is SourceStatus => e.type === 'sourceStatus').map((s) => [s.ts, s.state]);
  assert.deepEqual(statuses.filter(([, state]) => state !== 'connected'), [[at('10:00:00'), 'down'], [at('10:00:01'), 'reconnecting']]);
  assert.ok(statuses.some(([ts, state]) => ts === at('10:00:30') && state === 'connected'));
  const data = out.filter((e) => e.type !== 'sourceStatus');
  assert.ok(data.every((e) => e.ts < at('10:00:00') || e.ts >= at('10:00:30')));
  assert.ok(data.some((e) => e.ts >= at('10:00:30') && e.ts < at('10:01:00')));
});

test('漲停鎖住的那檔：鎖住之後每一筆都在漲停價，賣方五檔是空的', async () => {
  const id = IDS[3]!;
  const { sim, out } = await runDay({ force: { day: DAY, lockedLimitUp: [id] } }, [id]);
  const plan = sim.market.plan(sim.market.find(id)!, DAY);
  assert.equal(plan.locked, true);
  assert.equal(plan.close, plan.limitUp);
  const lockedAt = at('09:00:00') + plan.lockMinute * 60_000_000;
  const after = out.filter((e): e is Trade | Book => (e.type === 'trade' || e.type === 'book') && !e.trial && e.ts >= lockedAt && e.ts < at('14:00:00'));
  assert.ok(after.length > 0);
  for (const e of after) {
    if (e.type === 'trade') assert.equal(e.price, plan.limitUp);
    else {
      assert.deepEqual(e.asks, []);
      assert.equal(e.bids[0]!.price, plan.limitUp);
    }
  }
});

test('當天的 1 分 K 歷史和用那天的逐筆合成的一樣', async () => {
  for (const id of IDS) {
    const inst = base.sim.market.find(id)!;
    const history = await base.sim.historyBars({ instrument: id, interval: '1m', start: DAY, end: DAY });
    assert.ok(history.ok);
    const fromStream = barsFromTrades(trades.filter((t) => t.instrument === id), { instrument: id, priceDecimals: inst.rule.decimals, source: 'sim' });
    assert.deepEqual(history.value, fromStream);
    // 13:30 收盤的那一筆在 13:29 那一根；13:25～13:28 沒有成交、沒有 K 棒。
    assert.equal(history.value.at(-1)!.start, at('13:29:00'));
    assert.ok(history.value.every((b) => b.start < at('13:25:00') || b.start === at('13:29:00')));
  }
});

test('盤中查今天的 1 分 K 只到收完的那一分鐘；日 K 收盤後才有今天這根', async () => {
  const clock = createClock({ kind: 'manual', day: DAY }) as ManualClock;
  const sim = createSimAdapter({ config: { ...DEFAULT_CONFIG }, clock, emit: () => {} });
  clock.set(at('10:00:30'));
  const minute = await sim.historyBars({ instrument: 'SIM:A001', interval: '1m', start: DAY, end: DAY });
  assert.ok(minute.ok);
  assert.equal(minute.value.at(-1)!.start, at('09:59:00'));
  const daily = async (): Promise<Bar[]> => { const r = await sim.historyBars({ instrument: 'SIM:A001', interval: '1d', start: '2026-11-02', end: DAY }); assert.ok(r.ok); return r.value; };
  assert.equal((await daily()).at(-1)!.tradingDay, '2026-11-30');
  clock.set(at('13:40:00'));
  assert.equal((await daily()).at(-1)!.tradingDay, DAY);
  // 一個月 22 個交易日（模擬行情只看星期一到五）；日 K 的收盤是前一天的參考價。
  const days = await daily();
  assert.equal(days.length, 22);
  const plan = sim.market.plan(sim.market.find('SIM:A001')!, DAY);
  assert.equal(days.at(-2)!.close, plan.referencePrice);
  assert.equal(days.at(-1)!.close, plan.close);
});

test('歷史 K 照永豐的方式查：只收日期、一次最多 30 天；從 2024-01-01 起', async () => {
  const clock = createClock({ kind: 'manual', day: DAY }) as ManualClock;
  const sim = createSimAdapter({ config: { ...DEFAULT_CONFIG }, clock, emit: () => {} });
  const ask = (start: string, end: string, interval = '1d') => sim.historyBars({ instrument: 'SIM:A001', interval, start, end });
  assert.equal((await ask('2026-11-01', '2026-11-30')).ok, true);
  const long = await ask('2026-10-31', '2026-11-30');
  assert.equal(!long.ok && long.error.code, 'rangeTooLong');
  const first = await ask('2023-12-20', '2024-01-10');
  assert.ok(first.ok);
  assert.equal(first.value[0]!.tradingDay, '2024-01-01');
  assert.equal(!(await ask('2026-11-30', '2026-11-01')).ok && 'invalid', 'invalid');
  const unsupported = await ask(DAY, DAY, '5m');
  assert.equal(!unsupported.ok && unsupported.error.code, 'notSupported');
  // 同樣的請求、同樣的結果（由種子、代號與日期決定，和查詢的順序無關）。
  const again = createSimAdapter({ config: { ...DEFAULT_CONFIG }, clock, emit: () => {} });
  assert.deepEqual(await again.historyBars({ instrument: 'SIM:A001', interval: '1d', start: '2024-01-01', end: '2024-01-10' }), await sim.historyBars({ instrument: 'SIM:A001', interval: '1d', start: '2024-01-01', end: '2024-01-10' }));
});

test('訂閱超過額度回錯誤；快照與歷史可以設成「超過限制」或空的結果；用量和永豐一樣的欄位', async () => {
  const clock = createClock({ kind: 'manual', day: DAY }) as ManualClock;
  const sim = createSimAdapter({ config: { ...DEFAULT_CONFIG, subscriptionLimit: 3 }, clock, emit: () => {} });
  assert.equal((await sim.subscribe('SIM:A001', 'trade')).ok, true);
  assert.equal((await sim.subscribe('SIM:A001', 'book')).ok, true);
  assert.equal((await sim.subscribe('SIM:A001', 'book')).ok, true);
  assert.equal((await sim.subscribe('SIM:A002', 'trade')).ok, true);
  const over = await sim.subscribe('SIM:A003', 'trade');
  assert.equal(!over.ok && over.error.code, 'quotaExceeded');
  await sim.unsubscribe('SIM:A002', 'trade');
  assert.equal((await sim.subscribe('SIM:A003', 'trade')).ok, true);
  const unknown = await sim.subscribe('SIM:Z999', 'trade');
  assert.equal(!unknown.ok && unknown.error.code, 'unknownInstrument');
  for (const result of ['rateLimited', 'empty'] as const) {
    const s = createSimAdapter({ config: { ...DEFAULT_CONFIG, snapshotResult: result, historyResult: result }, clock, emit: () => {} });
    const snap = await s.snapshots();
    const hist = await s.historyBars({ instrument: 'SIM:A001', interval: '1m', start: DAY, end: DAY });
    if (result === 'empty') { assert.deepEqual(snap, { ok: true, value: [] }); assert.deepEqual(hist, { ok: true, value: [] }); }
    else { assert.equal(!snap.ok && snap.error.code, 'rateLimited'); assert.equal(!hist.ok && hist.error.code, 'rateLimited'); }
  }
  const usage = await sim.usage();
  assert.ok(usage.ok);
  assert.deepEqual(Object.keys(usage.value), ['connections', 'bytes', 'limitBytes', 'remainingBytes']);
});

test('快照：收盤後的快照和當天的逐筆對得上', async () => {
  const ids = IDS.slice(0, 3);
  const snap = await base.sim.snapshots(ids);
  assert.ok(snap.ok);
  for (const s of snap.value) {
    const list = trades.filter((t) => t.instrument === s.instrument && !t.trial && t.session !== 'fixed');
    assert.equal(s.last, list.at(-1)!.price);
    assert.equal(s.volume, list.reduce((n, t) => n + t.size, 0));
    assert.equal(s.high, Math.max(...list.map((t) => t.price)));
    assert.equal(s.open, list[0]!.price);
    const lastBook = books.filter((b) => b.instrument === s.instrument && !b.trial).at(-1)!;
    assert.equal(s.bidPrice, lastBook.bids[0]?.price);
    assert.equal(s.askPrice, lastBook.asks[0]?.price);
  }
});

test('壓力情境：一檔每秒約 10 筆成交、10 筆五檔', async () => {
  const clock = createClock({ kind: 'manual', day: DAY }) as ManualClock;
  const out: MarketData[] = [];
  const sim = createSimAdapter({ config: { ...DEFAULT_CONFIG, scenario: 'stress' }, clock, emit: (d) => out.push(d) });
  await sim.subscribe('SIM:A001', 'trade');
  await sim.subscribe('SIM:A001', 'book');
  clock.set(at('10:00:00'));
  sim.pump();
  out.length = 0;
  clock.set(at('10:01:00'));
  sim.pump();
  assert.equal(out.filter((e) => e.type === 'trade').length, 600);
  assert.equal(out.filter((e) => e.type === 'book').length, 600);
});

test('2,000 檔：代號從 SIM:A001 起、名稱像「模擬一號」、20 檔 ETF 用 tw-etf', () => {
  const list = buildUniverse(1, 2000);
  assert.equal(list.length, 2000);
  assert.deepEqual([list[0]!.id, list[998]!.id, list[999]!.id, list[1999]!.id], ['SIM:A001', 'SIM:A999', 'SIM:B001', 'SIM:C002']);
  assert.deepEqual([list[0]!.name, list[11]!.name, list[104]!.name, list[1999]!.name], ['模擬一號', '模擬十二號', '模擬一百零五號', '模擬二千號']);
  const etfs = list.filter((i) => i.kind === 'etf');
  assert.equal(etfs.length, 20);
  assert.ok(etfs.every((i) => i.tickRuleName === 'tw-etf'));
  const stock = tickRule('tw-stock');
  assert.ok(list.filter((i) => i.kind === 'stock').every((i) => isOnTick(stock, i.basePrice)));
  assert.equal(chineseNumber(1010), '一千零一十');
  assert.equal(new Set(list.map((i) => i.id)).size, 2000);
});

test('時鐘：session 從 08:30 照真實速度走、fast 快轉、live 跟系統時間', () => {
  let ms = Date.UTC(2026, 11, 1, 2, 0, 0); // 台北 10:00
  const systemNow = () => ms;
  const session = createClock({ kind: 'session', day: DAY, systemNow });
  const fast = createClock({ kind: 'fast', day: DAY, speed: 60, systemNow });
  const live = createClock({ kind: 'live', systemNow });
  assert.equal(session.now(), at('08:30:00'));
  assert.equal(live.now(), at('10:00:00'));
  ms += 1000;
  assert.equal(session.now(), at('08:30:01'));
  assert.equal(fast.now(), at('08:31:00'));
  // 週末從下一個交易日開始。
  assert.equal(createClock({ kind: 'session', day: '2026-12-05', systemNow }).now(), localTextToMicros('2026-12-07T08:30:00'));
});

test('說明書的 adapter 用使用者的設定（種子、訂閱上限）建出轉接器', async () => {
  const sim = factory.create({ settings: { seed: 3, subscriptionLimit: 1 }, emit: () => {} });
  assert.equal(sim.source, 'sim');
  assert.equal(sim.clock?.kind, 'session');
  assert.equal((await sim.subscribe('SIM:A001', 'trade')).ok, true);
  assert.equal((await sim.subscribe('SIM:A002', 'trade')).ok, false);
  assert.throws(() => factory.create({ settings: { seed: 'x' }, emit: () => {} }));
});

test('休市日：那天沒有任何資料、階段一整天是收盤；之後的交易日照樣接得上（第幾個交易日扣掉休市日）', async () => {
  const holiday = '2026-12-02';
  const clock = createClock({ kind: 'manual', day: holiday }) as ManualClock;
  const out: MarketData[] = [];
  const sim = createSimAdapter({ config: { ...DEFAULT_CONFIG, holidays: [holiday] }, clock, emit: (d) => out.push(d) });
  assert.equal((await sim.subscribe('SIM:A001', 'trade')).ok, true);
  sim.pump();
  clock.set(localTextToMicros(`${holiday}T15:00:00`));
  sim.pump();
  assert.deepEqual(out.filter((e) => e.type !== 'sourceStatus'), []);
  assert.ok(out.every((e) => e.type !== 'sourceStatus' || e.phase === 'closed'));
  assert.equal(sim.market.calendar.isTradingDay(holiday), false);
  // 12/03 的參考價是 12/01 的收盤（12/02 休市），沒有休市日的日曆裡 12/03 的參考價是 12/02 的收盤。
  const inst = sim.market.find('SIM:A001')!;
  assert.equal(sim.market.plan(inst, '2026-12-03').referencePrice, sim.market.plan(inst, DAY).close);
  assert.equal(sim.market.calendar.fromOrdinal(sim.market.calendar.ordinal('2026-12-03')), '2026-12-03');
  assert.equal(sim.market.calendar.ordinal('2026-12-03'), base.sim.market.calendar.ordinal('2026-12-03') - 1);
  assert.equal(sim.market.calendar.onOrAfter(holiday), '2026-12-03');
});
