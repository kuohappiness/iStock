// 美股第 2 段（docs/tasks/us-stocks.md、D-020）：永豐的轉接器接美股：查詢、訂閱、重送，與出錯時不拖累台股。換算的例子在 adapters/sinopac/tests/us.test.ts。
// 假的 shioaji 的美股照 fake.us 回；格式照官方文件。價格、量都是自編的。2026-12 是冬令：美東＝UTC−5、台北＝美東＋13 小時。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createShioajiClient, createSinopacAdapter, US_BATCH_MS } from '@istock/adapter-sinopac';
import type { SinopacAdapterOptions } from '@istock/adapter-sinopac';
import { marketDays } from '@istock/model';
import type { Book, MarketData, SourceStatus, Trade } from '@istock/sdk';
import { startFakeShioaji, UsStatus } from './support/fake-shioaji.ts';

const SPY = 'US:SPY';
const BRK = 'US:BRK.A';
const STOCK = ['TWSE', 'A001'].join(':');
/** 美東的時刻 → epoch 微秒。 */
const et = (text: string) => Date.parse(`${text}-05:00`) * 1000;
const EXCHANGES: Record<string, string> = { SPY: 'NYSE', 'BRK.A': 'NYSE', FAKE: 'NASDAQ' };

/** 自編的美股來源：每一檔昨收 600、現在 602。測試改 us 的欄位換掉回應。 */
function usSource(now: () => number) {
  const subscribed: string[] = [];
  const us = {
    codes: Object.keys(EXCHANGES), session: 'Regular', reference: 600 as number | null, reference_date: '2026-12-01' as string | null, suspended: false,
    status: {} as Record<string, number>, info: {} as Record<string, unknown>, snapshot: {} as object, kbars: {} as object,
    /** 每一種查詢收到的內文（或網址參數）。 */
    asked: { list: [] as Record<string, unknown>[], info: [] as [string, Record<string, unknown>][], snapshots: [] as Record<string, unknown>[], kbars: [] as Record<string, unknown>[], subscribe: [] as Record<string, unknown>[] },
    subscribed, subscribeStatus: undefined as number | undefined,
    /** 訂到一檔、還沒回之前；給了 Promise 就等它好了才回。 */
    onSubscribe: undefined as (() => Promise<void> | undefined) | undefined,
    /** 商品資料同時有幾個在查：最多的時候。設 hold 就先不回，等到 8 個都在等、再過 50 毫秒（超過 8 個的話多的也會到）才一起放行，電腦忙的時候也一樣。 */
    hold: undefined as (() => void)[] | undefined, largest: 0, running: 0,
  };
  const one = (code: string): unknown => {
    if (code in us.info) return us.info[code];
    if (!us.codes.includes(code)) return undefined;
    return { code, exchange: EXCHANGES[code] ?? 'NYSE', region: 'US', security_type: 'STK', name: `Fake ${code} Inc`, short_name: `FAKE ${code}`, instrument_type: code === 'SPY' ? 'ETF' : 'CS', reference: us.reference, reference_date: us.reference_date, trading_suspended: us.suspended };
  };
  const answer = (path: string, request: Record<string, unknown>): unknown => {
    const kind = path.split('/').at(-1)!;
    if (us.status[kind]) { (us.asked[kind as 'list'] ?? []).push(request as never); return new UsStatus(us.status[kind]); }
    const info = /contracts\/(.+)\/info$/.exec(path);
    if (info) {
      const code = decodeURIComponent(info[1]!);
      us.asked.info.push([code, request]);
      us.largest = Math.max(us.largest, ++us.running);
      const { hold } = us;
      if (hold?.length === 7) setTimeout(() => { us.hold = undefined; for (const go of hold) go(); }, 50);
      return new Promise<void>((go) => { if (hold) hold.push(go); else go(); }).then(() => { us.running--; return one(code); });
    }
    if (kind === 'contracts') {
      us.asked.list.push(request);
      const page = Number(request.page);
      const size = Number(request.page_size);
      return { contracts: us.codes.slice((page - 1) * size, page * size).map((code) => ({ code, exchange: EXCHANGES[code] ?? 'NYSE', region: 'US', security_type: 'STK' })), total: us.codes.length };
    }
    if (kind === 'snapshots') {
      us.asked.snapshots.push(request);
      return (request.contracts as { code: string }[]).map(({ code }) => ({
        region: 'US', security_type: 'STK', ts: now() * 1000, trade_date: '2026-12-02', session: us.session, code, open: 598, high: 603, low: 597, close: 602, change_price: 2, total_volume: 1000, total_amount: 601000,
        buy_price: 601.9, buy_volume: 200, sell_price: 602.1, sell_volume: 100, ext_close: null, ...us.snapshot,
      }));
    }
    if (kind === 'kbars') { us.asked.kbars.push(request); return us.kbars; }
    if (kind === 'subscribe' || kind === 'unsubscribe') {
      us.asked.subscribe.push(request);
      if (us.subscribeStatus && kind === 'subscribe') return new UsStatus(us.subscribeStatus);
      const key = `${String(request.code)}|${String(request.quote_type)}`;
      if (kind === 'subscribe') subscribed.push(key); else subscribed.splice(subscribed.indexOf(key), 1);
      const wait = kind === 'subscribe' && us.onSubscribe?.();
      return wait ? wait.then(() => ({ success: true })) : { success: true };
    }
    return undefined;
  };
  return { us, answer };
}

async function setup(t: { after(fn: () => Promise<void> | void): void }, now = et('2026-12-02T10:00:00'), options: Partial<SinopacAdapterOptions> = {}) {
  const fake = await startFakeShioaji({ start: now, day: '2026-12-02', instruments: 12 });
  const { us, answer } = usSource(() => fake.clock.now());
  fake.us = answer;
  const received: MarketData[] = [];
  const client = createShioajiClient({ port: fake.port, auth: () => fake.auth, timeoutMs: 5_000, batchMs: US_BATCH_MS });
  // 等待的時間縮短：重連、再試一次都很快。
  const timers = { setTimeout: (fn: () => void, ms: number) => setTimeout(fn, Math.min(ms, 20)), clearTimeout: (h: unknown) => clearTimeout(h as NodeJS.Timeout) };
  const adapter = createSinopacAdapter({ client, expectSimulation: true, emit: (d) => received.push(d), systemNow: () => fake.clock.now(), timers, silenceMs: 1e9, us: { days: marketDays('US') }, ...options });
  t.after(async () => { adapter.stop(); await fake.close(); assert.deepEqual(fake.violations, [], '沒有清單外的請求'); });
  const of = <T extends MarketData>(type: T['type']) => received.filter((d): d is T => d.type === type);
  return { fake, us, adapter, received, trades: () => of<Trade>('trade'), books: () => of<Book>('book'), statuses: () => of<SourceStatus>('sourceStatus'), warned: (code: string) => adapter.warnings.get(code) ?? 0 };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const until = async (check: () => boolean, what = '') => {
  const end = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`等太久：${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
const connected = (s: Setup, count = 1) => until(() => s.statuses().filter((x) => x.state === 'connected' && x.venue === 'TWSE').length >= count, `第 ${count} 次連上`);
const DONE = { ok: true, value: undefined };
const code = (got: { ok: boolean; error?: { code: string } }) => (got.ok ? 'ok' : got.error!.code);
const tick = (ts: number, more: object = {}) => ({ code: 'SPY', exchange_datetime: ts, price: '601.25', volume: 100, total_volume: 5000, total_amount: '3006250', tick_type: 1, odd_lot: false, updates_last: true, trade_cond: 0, ext_trade_cond: 0, session: 'Regular', ...more });
const quote = (ts: number, more: object = {}) => ({ code: 'SPY', exchange_datetime: ts, bid_price: ['601.24'], bid_volume: [300], ask_price: ['601.26'], ask_volume: [200], ...more });

test('沒有開美股市場：完全不碰美股，也不說美股的來源狀態；推播來了也不理', async (t) => {
  const s = await setup(t, undefined, { us: undefined });
  s.adapter.start();
  await connected(s);
  assert.equal(code(await s.adapter.subscribe(SPY, 'trade')), 'unknownInstrument');
  assert.equal(code(await s.adapter.catalog('US')), 'notSupported');
  assert.equal(code(await s.adapter.details([{ instrument: SPY }])), 'notSupported');
  assert.equal((await s.adapter.historyBars({ instrument: SPY, interval: '1m', start: '2026-12-01', end: '2026-12-02' })).ok, false);
  s.fake.send('tick_stk_us', tick(s.fake.clock.now()));
  s.fake.send('tick_stk', { code: 'A001' });
  await until(() => s.received.length > 0);
  assert.deepEqual([s.us.asked, s.trades().length], [{ list: [], info: [], snapshots: [], kbars: [], subscribe: [] }, 0]);
  assert.deepEqual([...new Set(s.statuses().map((x) => x.venue))], ['TWSE', 'TPEX']);
});

test('清單：一頁一頁讀完；不合代號規則的跳過；空的當成還沒下載好；別的市場不接', async (t) => {
  const s = await setup(t);
  s.us.codes = [...Array.from({ length: 1201 }, (_, i) => `Q${i}`), 'BRK.A', 'AAC+'];
  const got = await s.adapter.catalog('US');
  assert.ok(got.ok);
  assert.equal(got.value.length, 1202);
  assert.deepEqual(got.value.at(-1), { symbol: 'BRK.A', exchange: 'NYSE' });
  assert.deepEqual(s.us.asked.list.map((q) => [q.security_type, q.region, q.page, q.page_size]), [['STK', 'US', '1', '500'], ['STK', 'US', '2', '500'], ['STK', 'US', '3', '500']]);
  assert.equal(s.warned('us.catalog-skipped'), 1);
  s.us.codes = [];
  assert.equal(code(await s.adapter.catalog('US')), 'disconnected');
  assert.equal(code(await s.adapter.catalog('TWSE')), 'notSupported');
});

test('商品資料：帶清單給的交易所，沒有的不帶；參考價從收盤與來源的對出來，已經換好的放 days', async (t) => {
  const s = await setup(t);
  const got = await s.adapter.details([{ instrument: SPY, exchange: 'NYSE' }, { instrument: BRK }]);
  assert.ok(got.ok);
  assert.deepEqual(s.us.asked.info.map(([c, q]) => [c, q]).sort(), [['BRK.A', { security_type: 'STK', region: 'US' }], ['SPY', { security_type: 'STK', region: 'US', exchange: 'NYSE' }]]);
  assert.deepEqual(got.value.instruments.map((i) => [i.instrument, i.name, i.kind]).sort(), [[BRK, 'FAKE BRK.A', 'stock'], [SPY, 'FAKE SPY', 'etf']]);
  assert.deepEqual([got.value.days.map((d) => [d.instrument, d.tradingDay, d.referencePrice, d.suspended]).sort(), got.value.early], [[[BRK, '2026-12-02', 6_000_000, undefined], [SPY, '2026-12-02', 6_000_000, undefined]], []]);
  assert.equal(s.us.asked.snapshots.length, 1, '兩檔一次問');
  // 暫停交易；今天一股拆兩股：來源的參考價是一半，之後的快照也用它（close 減漲跌推出來的是拆之前的）
  Object.assign(s.us, { suspended: true, reference: 300 });
  const split = await s.adapter.details([{ instrument: SPY }]);
  assert.ok(split.ok);
  assert.deepEqual(split.value.days.map((d) => [d.referencePrice, d.suspended]), [[3_000_000, true]]);
  const snap = await s.adapter.snapshots([SPY]);
  assert.ok(snap.ok);
  assert.equal(snap.value[0]!.referencePrice, 3_000_000);
});

test('商品檔還沒換成今天的（夜盤 10:00 就開了，17:30 才換）：前收放在 early，不算換好了', async (t) => {
  const s = await setup(t, et('2026-12-01T21:30:00'));
  Object.assign(s.us, { session: 'Overnight', reference: 590, reference_date: '2026-11-30', snapshot: { trade_date: '2026-12-02', open: 0, high: 0, low: 0, close: 600, change_price: 0 } });
  const got = await s.adapter.details([{ instrument: SPY }]);
  assert.ok(got.ok);
  assert.deepEqual([got.value.days, got.value.early?.map((d) => [d.tradingDay, d.referencePrice])], [[], [['2026-12-02', 6_000_000]]]);
  // 快照查不到：照樣回商品資料，只是沒有參考價
  s.us.status = { snapshots: 503 };
  const none = await s.adapter.details([{ instrument: SPY }]);
  assert.ok(none.ok);
  assert.deepEqual([none.value.instruments.length, none.value.days, none.value.early, s.warned('us.no-reference')], [1, [], [], 1]);
});

test('商品資料：一檔查不到不讓整批失敗；暫時的錯再試一次；連不上時不一檔一檔試到完', async (t) => {
  const s = await setup(t);
  const some = await s.adapter.details([{ instrument: SPY }, { instrument: 'US:NOPE' }]);
  assert.ok(some.ok);
  assert.deepEqual([some.value.instruments.map((i) => i.instrument), s.warned('us.info-missing')], [[SPY], 1]);
  // 回來的是別檔的：不收
  s.us.info.FAKE = { code: 'SPY', exchange: 'NYSE' };
  assert.equal(code(await s.adapter.details([{ instrument: 'US:FAKE' }])), 'ok');
  assert.equal(s.warned('us.info-mismatch'), 1);
  // 只有一次的 503：再試就好了
  delete s.us.info.FAKE;
  s.fake.failNext('/api/v1/data/contracts/{code}/info', 503);
  const again = await s.adapter.details([{ instrument: 'US:FAKE' }]);
  assert.ok(again.ok && again.value.instruments.length === 1);
  // 一直連不上：100 檔不會每一檔都試
  s.us.status = { info: 503 };
  s.fake.requests.length = 0;
  assert.equal(code(await s.adapter.details(Array.from({ length: 100 }, (_, i) => ({ instrument: `US:Z${i}` })))), 'disconnected');
  assert.ok(s.fake.requests.length <= 40, `問了 ${s.fake.requests.length} 次`);
  // 超過來源的限制：說成還沒連上，核心晚一點再查，不停掉整個來源
  s.us.status = { info: 429 };
  assert.equal(code(await s.adapter.details([{ instrument: SPY }])), 'disconnected');
  // 一檔都不認得、清單也是空的：是還沒下載好
  Object.assign(s.us, { status: {}, codes: [] });
  assert.equal(code(await s.adapter.details([{ instrument: 'US:NOPE' }])), 'disconnected');
  s.us.codes = ['SPY'];
  const asked = s.fake.requests.length;
  assert.equal(code(await s.adapter.subscribe('US:N/A', 'trade')), 'unknownInstrument');
  assert.ok(s.fake.requests.slice(asked).every((r) => !(r.path.includes('/contracts/') && r.path.endsWith('/info'))), '不合規則的代號不送出去');
});

test('商品資料：一部分連不上時，查到的照樣回；同時最多查 8 檔；換了交易所之後照新的訂', async (t) => {
  const s = await setup(t);
  s.us.codes = Array.from({ length: 30 }, (_, i) => `Q${i}`);
  s.us.hold = [];
  // 兩邊同時在問：合起來也是 8 檔，同一檔只查一次
  const [all, half] = await Promise.all([30, 15].map((n) => s.adapter.details(s.us.codes.slice(-n).map((c) => ({ instrument: `US:${c}` })))));
  assert.ok(all!.ok && half!.ok);
  assert.deepEqual([all!.value.instruments.length, half!.value.instruments.length, s.us.largest], [30, 15, 8]);
  s.us.info.Q1 = new UsStatus(503);
  const some = await s.adapter.details([{ instrument: 'US:Q1' }, { instrument: 'US:Q2' }]);
  assert.ok(some.ok);
  assert.deepEqual(some.value.instruments.map((i) => i.instrument), ['US:Q2']);
  s.us.info.Q3 = { code: 'Q3', exchange: 'BATS' };
  await s.adapter.details([{ instrument: 'US:Q3' }]);
  const before = s.us.asked.info.length;
  await s.adapter.subscribe('US:Q3', 'trade');
  assert.deepEqual([s.us.asked.subscribe.at(-1)?.exchange, s.us.asked.info.length], ['BATS', before], '查過的不再查');
});

test('訂閱：交易所照原樣、成交用精簡版；重開之後沒有來問過商品資料也訂得到；推播換成標準資料；退訂', async (t) => {
  const s = await setup(t);
  s.adapter.start();
  await connected(s);
  assert.deepEqual([await s.adapter.subscribe(SPY, 'trade'), await s.adapter.subscribe(SPY, 'book'), await s.adapter.subscribe(BRK, 'trade')], [DONE, DONE, DONE]);
  assert.deepEqual(s.us.asked.subscribe, [
    { security_type: 'STK', exchange: 'NYSE', code: 'SPY', quote_type: 'Tick' }, { security_type: 'STK', exchange: 'NYSE', code: 'SPY', quote_type: 'BidAsk' }, { security_type: 'STK', exchange: 'NYSE', code: 'BRK.A', quote_type: 'Tick' },
  ]);
  assert.deepEqual(s.fake.requests.filter((r) => r.path.startsWith('/api/v1/data/contracts') && r.query?.region !== 'US'), [], '只要美股的不等台股的清單');
  assert.deepEqual([...s.adapter.liveUs], [SPY, BRK]);
  const now = s.fake.clock.now();
  s.fake.send('tick_stk_us', tick(now));
  s.fake.send('tick_stk_us', tick(now, { updates_last: false }));
  s.fake.send('tick_stk_us', tick(now, { code: 'QQQ' }));
  s.fake.send('tick_stk_us', null);
  s.fake.send('tick_stk_us', tick(now, { code: 'BRK.A', price: '700000' }));
  s.fake.send('bidask_stk_us', quote(now));
  await until(() => s.books().length === 1);
  assert.deepEqual(s.trades().map((d) => [d.instrument, d.price, d.marketSession]), [[SPY, 6_012_500, 'regular'], [BRK, 7_000_000_000, 'regular']]);
  assert.deepEqual([s.books()[0]!.bids, s.warned('us.not-price')], [[{ price: 6_012_400, size: 300 }], 1]);
  await s.adapter.unsubscribe(SPY, 'book');
  assert.deepEqual(s.us.subscribed, ['SPY|Tick', 'BRK.A|Tick']);
  assert.equal(code(await s.adapter.subscribe('US:NOPE', 'trade')), 'unknownInstrument');
  s.us.status = { info: 503 };
  assert.equal(code(await s.adapter.subscribe('US:FAKE', 'trade')), 'disconnected', '不能說成不認得：核心會整天不再訂');
});

test('買賣價同一次讀到好幾筆：每一檔只換算最後一筆；成交一筆都不少', async (t) => {
  const s = await setup(t);
  s.adapter.start();
  await connected(s);
  for (const id of [SPY, BRK]) assert.deepEqual([await s.adapter.subscribe(id, 'trade'), await s.adapter.subscribe(id, 'book')], [DONE, DONE]);
  const now = s.fake.clock.now();
  for (let i = 1; i <= 20; i++) {
    s.fake.send('bidask_stk_us', quote(now, { bid_volume: [i] }));
    s.fake.send('bidask_stk_us', quote(now, { code: 'BRK.A', bid_volume: [100 + i] }));
    s.fake.send('tick_stk_us', tick(now, { volume: i }));
  }
  const last = (id: string) => s.books().filter((b) => b.instrument === id).at(-1)?.bids[0]?.size;
  await until(() => last(SPY) === 20 && last(BRK) === 120 && s.trades().length === 20);
  assert.deepEqual(s.trades().map((d) => d.size), Array.from({ length: 20 }, (_, i) => i + 1));
  // 一次送出的 40 筆最多分兩三次讀到。
  assert.ok(s.books().length <= 8, `換算了 ${s.books().length} 筆`);
  s.fake.send('bidask_stk_us', quote(now, { bid_volume: [21] }));
  await until(() => last(SPY) === 21, '下一次讀到的照樣換算');
});

test('買賣價送出去時出錯：只丟那一筆，別檔與之後的照送，連線不斷；停掉之後不再送', async (t) => {
  const got: string[] = [];
  let bad = true;
  let stopped = false;
  const logged: string[] = [];
  const s = await setup(t, undefined, { log: { info() {}, warn: (event, fields) => { logged.push(`${event} ${JSON.stringify(fields)}`); } }, emit: (d) => { s.received.push(d); if (d.type === 'trade') { s.adapter.stop(); stopped = true; } if (d.type !== 'book') return; assert.ok(!stopped, '停掉之後又送'); if (bad && d.instrument === SPY) throw new Error('測試'); got.push(`${d.instrument}|${d.bids[0]!.size}`); } });
  s.adapter.start();
  await connected(s);
  for (const id of [SPY, BRK]) await s.adapter.subscribe(id, 'book');
  await s.adapter.subscribe(SPY, 'trade');
  const connects = s.statuses().length;
  const now = s.fake.clock.now();
  s.fake.send('bidask_stk_us', quote(now, { bid_volume: [1] }));
  s.fake.send('bidask_stk_us', quote(now, { code: 'BRK.A', bid_volume: [2] }));
  await until(() => got.length === 1 && s.warned('us.book-failed') === 1);
  s.fake.send('bidask_stk_us', quote(now, { bid_volume: [9] }));
  await until(() => s.warned('us.book-failed') === 2);
  assert.deepEqual(logged, ['sinopac.us-book {"state":"failed"}'], '只寫一次');
  bad = false;
  s.fake.send('bidask_stk_us', quote(now, { bid_volume: [3] }));
  await until(() => got.length === 2);
  assert.deepEqual(got, [`${BRK}|2`, `${SPY}|3`]);
  assert.equal(s.statuses().length, connects, '沒有重連');
  // 這三筆多半同一次讀到：成交先送出去，買賣價還在等換算時就停了。
  for (const n of [4, 5]) s.fake.send('bidask_stk_us', quote(now, { code: 'BRK.A', bid_volume: [n] }));
  s.fake.send('tick_stk_us', tick(now));
  await until(() => stopped);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(s.warned('us.book-failed') === 2, '停掉之後沒有再換算');
});

test('斷線再接回：台股先重送、美股排最後；美股訂不到不擋台股連上，之後自己再試，訂到了說美股從那時起斷過', async (t) => {
  const s = await setup(t);
  s.adapter.start();
  await connected(s);
  await s.adapter.subscribe(SPY, 'trade');
  await s.adapter.subscribe(STOCK, 'trade');
  s.us.subscribeStatus = 503;
  const since = s.fake.clock.now();
  const count = () => s.fake.requests.filter((r) => r.path.endsWith('/subscribe')).length;
  const before = count();
  const answer = s.fake.us!;
  const stockFirst: boolean[] = [];
  s.fake.us = (path, request) => { if (path.endsWith('/subscribe')) stockFirst.push(s.fake.subscribed.has('A001|tick')); return answer(path, request); };
  s.fake.restart();
  s.us.subscribed.length = 0;
  await connected(s, 2);
  assert.ok(s.fake.subscribed.has('A001|tick'));
  assert.ok(count() >= before + 2, '美股也試過了才說連上');
  assert.equal(stockFirst[0], true, '美股先訂的，重送時排最後');
  assert.deepEqual(s.us.subscribed, []);
  // 還訂不到時又斷線：台股從現在起斷，美股從上一次起
  s.fake.clock.set(since + 30_000_000);
  const again = s.statuses().length;
  s.fake.restart();
  await connected(s, 3);
  const cut = s.statuses().slice(again).filter((x) => x.state === 'reconnecting');
  assert.deepEqual(cut.slice(0, 3).map((x) => [x.venue, x.ts >= since + 30_000_000]), [['US', false], ['TWSE', true], ['TPEX', true]]);
  await until(() => s.us.asked.subscribe.length >= 5, '美股自己再試');
  s.fake.clock.set(since + 60_000_000);
  const from = s.statuses().length;
  s.us.subscribeStatus = undefined;
  await until(() => s.us.subscribed.length === 1, '訂到了');
  await until(() => s.statuses().slice(from).some((x) => x.state === 'connected'));
  const said = s.statuses().slice(from);
  assert.deepEqual([said[0]!.venue, said[0]!.state], ['US', 'reconnecting']);
  assert.ok(said[0]!.ts <= since + 1_000_000 && said.slice(1, 3).every((x) => x.venue !== 'US' && x.ts === since + 60_000_000), '只有美股從斷線那時起');
  // 來源說沒有這一檔：不再試
  s.us.subscribeStatus = 404;
  s.fake.restart();
  await connected(s, 5);
  const tried = s.us.asked.subscribe.length;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.us.asked.subscribe.length, tried);
});

test('期貨看換約時順便再試的只有期貨：訂不到的美股照自己的時間試，不會說成期貨斷過', async (t) => {
  let months = 0;
  // 美股自己再試的那個計時器（30 秒）不響；台指期一切正常時 5 分鐘看一次換約
  const timers = { setTimeout: (fn: () => void, ms: number) => { if (ms === 5 * 60_000) months++; return ms === 30_000 ? undefined : setTimeout(fn, Math.min(ms, 20)); }, clearTimeout: (h: unknown) => clearTimeout(h as NodeJS.Timeout) };
  const s = await setup(t, undefined, { timers, futures: { days: marketDays('TAIFEX') } });
  s.adapter.start();
  await connected(s);
  await s.adapter.subscribe(SPY, 'trade');
  s.us.subscribeStatus = 503;
  s.fake.restart();
  await connected(s, 2);
  const [tried, checked, from] = [s.us.asked.subscribe.length, months, s.statuses().length];
  s.us.subscribeStatus = undefined;
  await until(() => months >= checked + 3, '看了幾次換約');
  assert.deepEqual([s.us.asked.subscribe.length, s.statuses().length], [tried, from]);
});

test('好幾檔美股一起訂不到：全部試完才說一次斷過，台股不跟著說好幾次；試到一半又斷線，等重連時一起說', async (t) => {
  const s = await setup(t);
  s.adapter.start();
  await connected(s);
  const wanted = [[SPY, 'trade'], [SPY, 'book'], [BRK, 'trade'], ['US:FAKE', 'trade']] as const;
  for (const [id, kind] of wanted) await s.adapter.subscribe(id, kind);
  const said = (from: number) => s.statuses().slice(from).map((x) => `${x.venue} ${x.state}`);
  s.us.subscribeStatus = 503;
  // 每訂不到一檔過 10 秒：每一檔開始收不到的時間不一樣
  const since = s.fake.clock.now();
  const answer = s.fake.us!;
  s.fake.us = (path, request) => { if (s.us.subscribeStatus && path.endsWith('/subscribe')) s.fake.clock.set(s.fake.clock.now() + 10_000_000); return answer(path, request); };
  s.fake.restart();
  s.us.subscribed.length = 0;
  await connected(s, 2);
  s.fake.us = answer;
  let from = s.statuses().length;
  s.us.subscribeStatus = undefined;
  await until(() => said(from).includes('US connected'), '說連上了');
  assert.equal(s.us.subscribed.length, wanted.length, '說的時候全部都訂到了');
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(said(from), ['US reconnecting', 'TWSE reconnecting', 'TPEX reconnecting', 'TWSE connected', 'TPEX connected', 'US connected']);
  assert.ok(s.statuses()[from]!.ts < since + 15_000_000, '從最早的那一檔起');
  // 試到第一檔、最後一檔時斷線
  for (const at of [1, wanted.length]) {
    s.us.subscribeStatus = 503;
    from = s.statuses().length;
    s.fake.restart();
    await until(() => said(from).includes('US connected'), '台股連上');
    const broken = s.statuses().slice(from).find((x) => x.venue === 'US')!.ts;
    s.fake.clock.set(s.fake.clock.now() + 60_000_000);
    s.us.subscribed.length = 0;
    from = s.statuses().length;
    s.us.onSubscribe = () => { if (s.us.subscribed.length === at) { s.us.onSubscribe = undefined; s.fake.restart(); return until(() => said(from).length > 0, '知道斷線了'); } return undefined; };
    s.us.subscribeStatus = undefined;
    await until(() => said(from).includes('US connected'), '重連');
    const list = s.statuses().slice(from);
    assert.deepEqual([list[0]!.venue, list[0]!.state, list[0]!.ts <= broken + 1_000_000], ['US', 'reconnecting', true], '還是從第一次斷線那時起');
    assert.equal(s.us.subscribed.length, at + wanted.length, '說連上的時候已經全部重訂過，不是斷著的時候說的');
  }
  // 試到第二檔時斷線，馬上又連上、新的連線上又都訂不到：前面訂到的是舊的連線的，不能當成好了
  s.us.subscribeStatus = 503;
  from = s.statuses().length;
  s.fake.restart();
  await until(() => said(from).includes('US connected'), '台股連上');
  s.us.subscribed.length = 0;
  from = s.statuses().length;
  s.us.onSubscribe = () => {
    if (s.us.subscribed.length < 2) return undefined;
    Object.assign(s.us, { onSubscribe: undefined, subscribeStatus: 503 });
    s.us.subscribed.length = 0;
    s.fake.restart();
    return until(() => said(from).includes('US connected'), '又連上').then(() => { s.us.subscribeStatus = undefined; });
  };
  s.us.subscribeStatus = undefined;
  await until(() => new Set(s.us.subscribed).size === wanted.length, '四個在新的連線上都訂回來');
  // 只有買賣價訂不到的：訂到了不用說斷過
  for (const [id, kind] of wanted) if (kind === 'trade') await s.adapter.unsubscribe(id, kind);
  s.us.subscribeStatus = 503;
  from = s.statuses().length;
  s.fake.restart();
  await until(() => said(from).includes('US connected'), '台股連上');
  s.us.subscribed.length = 0;
  from = s.statuses().length;
  s.us.subscribeStatus = undefined;
  await until(() => s.us.subscribed.length === 1, '訂到了');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(said(from), []);
});

test('快照：美股自己一批；和台股混在一起問時，美股出錯不拖累台股', async (t) => {
  const s = await setup(t);
  const only = await s.adapter.snapshots([SPY]);
  assert.ok(only.ok);
  assert.deepEqual(only.value.map((x) => [x.instrument, x.tradingDay, x.last]), [[SPY, '2026-12-02', 6_020_000]]);
  assert.deepEqual(s.us.asked.snapshots.at(-1), { contracts: [{ security_type: 'STK', region: 'US', exchange: 'NYSE', code: 'SPY' }] });
  const both = await s.adapter.snapshots([STOCK, SPY]);
  assert.ok(both.ok);
  assert.deepEqual(both.value.map((x) => x.instrument).sort(), [STOCK, SPY].sort());
  s.us.status = { snapshots: 503 };
  const partial = await s.adapter.snapshots([STOCK, SPY]);
  assert.ok(partial.ok);
  assert.deepEqual(partial.value.map((x) => x.instrument), [STOCK]);
  assert.equal(code(await s.adapter.snapshots([SPY])), 'disconnected');
  const taiwan = s.us.asked.snapshots.length;
  assert.ok((await s.adapter.snapshots()).ok, '沒給代號是台股全市場');
  assert.equal(s.us.asked.snapshots.length, taiwan, '不碰美股');
  // 別的市場同一個代號的那一列不能當成美股的
  Object.assign(s.us, { status: {}, snapshot: { region: 'TW' } });
  assert.deepEqual(await s.adapter.snapshots([SPY]), { ok: true, value: [] });
});

test('快照一次最多 500 檔，多的分批', async (t) => {
  const s = await setup(t);
  s.us.codes = Array.from({ length: 501 }, (_, i) => `Q${i}`);
  const got = await s.adapter.snapshots(s.us.codes.map((c) => `US:${c}`));
  assert.ok(got.ok);
  assert.deepEqual([got.value.length, s.us.asked.snapshots.map((q) => (q.contracts as unknown[]).length)], [501, [500, 1]]);
});

test('歷史 1 分 K：四個時段都要、時間當 UTC、標在開始的時間、照我們的規則分交易日；不在任何一段的不放；多查後面一天、一次最多 30 天', async (t) => {
  const s = await setup(t, et('2026-12-02T10:00:00'));
  const at = ['2026-12-01 14:31:00', '2026-12-01 21:00:00', '2026-12-02 00:30:00', '2026-12-02 01:30:00', '2026-12-02 02:01:00', '2026-12-02T14:31:00'];
  const fill = (v: number) => at.map(() => v);
  s.us.kbars = { datetime: at, Open: fill(600), High: fill(601), Low: fill(599), Close: fill(600.5), Volume: fill(120), Amount: fill(72_000), Session: fill(0) };
  const got = await s.adapter.historyBars({ instrument: SPY, interval: '1m', start: '2026-12-01', end: '2026-12-01' });
  assert.ok(got.ok);
  assert.deepEqual(got.value.map((b) => [b.start, b.tradingDay]), [
    [et('2026-12-01T09:30:00'), '2026-12-01'], [et('2026-12-01T15:59:00'), '2026-12-01'], [et('2026-12-01T19:29:00'), '2026-12-01'],
    // 美東 20:29 沒有盤；21:00 起是隔天的夜盤
    [et('2026-12-01T21:00:00'), '2026-12-02'], [et('2026-12-02T09:30:00'), '2026-12-02'],
  ]);
  assert.deepEqual([got.value[0]!.open, got.value[0]!.close, got.value[0]!.volume], [6_000_000, 6_005_000, 120]);
  assert.deepEqual(s.us.asked.kbars, [{ contract: { security_type: 'STK', region: 'US', exchange: 'NYSE', code: 'SPY' }, start: '2026-12-01', end: '2026-12-02', sessions: ['PreMarket', 'Regular', 'AfterHours', 'Overnight'] }]);
  s.us.asked.kbars.length = 0;
  await s.adapter.historyBars({ instrument: SPY, interval: '1m', start: '2026-10-27', end: '2026-12-02' });
  assert.deepEqual(s.us.asked.kbars.map((q) => [q.start, q.end]), [['2026-10-27', '2026-11-25'], ['2026-11-26', '2026-12-02']], '還沒到的那一天不問');
  // 正規盤第一分鐘來源多給一根標盤前的：留正規盤的那一根，誰先誰後都一樣；時段看不懂的不動
  const twins = async (session: unknown[]) => {
    s.us.kbars = { datetime: ['2026-12-01 14:30:00', '2026-12-01 14:31:00', '2026-12-01 14:31:00'], Open: [1, 2, 3], High: [1, 2, 3], Low: [1, 2, 3], Close: [1, 2, 3], Volume: [1, 2, 3], Amount: [1, 2, 3], Session: session };
    const bars = await s.adapter.historyBars({ instrument: SPY, interval: '1m', start: '2026-12-01', end: '2026-12-01' });
    assert.ok(bars.ok);
    return bars.value.map((b) => [b.open / 10_000, b.close / 10_000, b.volume]);
  };
  assert.deepEqual(await twins([1, 2, 1]), [[1, 1, 1], [2, 2, 2]]);
  assert.deepEqual(await twins([1, 1, 2]), [[1, 1, 1], [3, 3, 3]]);
  assert.deepEqual(await twins(['PreMarket', 'PreMarket', 'Regular']), [[1, 1, 1], [3, 3, 3]]);
  assert.equal((await twins([1, 0, 0])).length, 3);
  // 剛好在交界的（09:30 結束，開始在盤前）：照開始的時間看是哪一段
  s.us.kbars = { datetime: ['2026-12-01 14:30:00', '2026-12-01 14:30:00'], Open: [1, 2], High: [1, 2], Low: [1, 2], Close: [1, 2], Volume: [1, 2], Amount: [1, 2], Session: [2, 1] };
  const edge = await s.adapter.historyBars({ instrument: SPY, interval: '1m', start: '2026-12-01', end: '2026-12-01' });
  assert.deepEqual(edge.ok && edge.value.map((b) => b.volume), [2]);
  // 休市日（2026-11-26 感恩節）來源照樣給的不放
  s.us.kbars = { datetime: ['2026-11-25 15:01:00', '2026-11-26 15:01:00'], Open: [1, 1], High: [1, 1], Low: [1, 1], Close: [1, 1], Volume: [1, 1], Amount: [1, 1], Session: [0, 0] };
  const holiday = await s.adapter.historyBars({ instrument: SPY, interval: '1m', start: '2026-11-25', end: '2026-11-26' });
  assert.ok(holiday.ok);
  assert.deepEqual(holiday.value.map((b) => b.tradingDay), ['2026-11-25']);
  s.us.kbars = {};
  assert.equal(code(await s.adapter.historyBars({ instrument: SPY, interval: '1m', start: '2026-12-01', end: '2026-12-01' })), 'disconnected');
  assert.equal(code(await s.adapter.historyBars({ instrument: SPY, interval: '1m', start: '2026-12-02', end: '2026-12-01' })), 'invalidRequest');
});
