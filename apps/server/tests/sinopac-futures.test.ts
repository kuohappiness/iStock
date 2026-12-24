// 台指期第 3 段（docs/tasks/taifex-futures.md、D-010）：永豐的轉接器接台指期近月（TAIFEX:TXFR1）。
// 假的 shioaji 的期貨照 fake.futures 回；格式照第 0 段的結果與官方文件。價格、量都是自編的整數。
// 2026-12-16（三）是結算日，15:00 換到 12-17（四）的夜盤。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createShioajiClient, createSinopacAdapter } from '@istock/adapter-sinopac';
import type { SinopacAdapterOptions } from '@istock/adapter-sinopac';
import { localToMicros, marketDays } from '@istock/model';
import type { Book, InstrumentDay, MarketData, SourceStatus, Trade } from '@istock/sdk';
import { createCalendar, holidayTables } from '../src/core/calendar.ts';
import { createCore } from '../src/core/core.ts';
import type { Core } from '../src/core/core.ts';
import { closeBeforeRemoving, manualTimers, openTestStorage, tempDir } from './harness.ts';
import { startFakeShioaji } from './support/fake-shioaji.ts';

const TX = 'TAIFEX:TXFR1';
const STOCK = ['TWSE', 'A001'].join(':');
const on = (day: string, time: string) => { const [h, m, s] = time.split(':').map(Number); return localToMicros('TAIFEX', day, h!, m!) + (s ?? 0) * 1_000_000; };
const info = (month: string, reference: number, updated: string) => ({
  TXFR1: { code: 'TXFR1', exchange: 'TAIFEX', dataset: 'TW/FUT', name: '來源的名稱', reference, limit_up: reference + 200, limit_down: reference - 200, update_date: updated, target_code: month },
});
const row = (datetime: string, close: number, change: number, more: object = {}) => ({
  region: 'TW', datetime, code: 'TXFR1', exchange: 'TAIFEX', open: close, high: close, low: close, close, tick_type: 'None', change_price: change, change_rate: 0, change_type: 'Up',
  average_price: 0, volume: 1, total_volume: 10, amount: close, total_amount: close * 10, yesterday_volume: 0, buy_price: close - 1, buy_volume: 2, sell_price: close + 1, sell_volume: 3, volume_ratio: 0, ...more,
});
const tick = (day: string, time: string, close: number, change: number, more: object = {}) => ({
  code: 'TXFL6', date: day, time, open: String(close), high: String(close), low: String(close), close: String(close), volume: 1, total_volume: 5, amount: String(close), total_amount: String(close * 5),
  tick_type: 1, price_chg: String(change), chg_type: change > 0 ? 2 : change < 0 ? 4 : 3, simtrade: false, ...more,
});

async function setup(t: { after(fn: () => Promise<void> | void): void }, now: number, options: Partial<SinopacAdapterOptions> = {}) {
  const fake = await startFakeShioaji({ start: now, day: '2026-12-16', instruments: 12 });
  const received: MarketData[] = [];
  const client = createShioajiClient({ port: fake.port, auth: () => fake.auth, timeoutMs: 5_000 });
  // 等待的時間縮短：重連、看換約了沒都很快。
  const timers = { setTimeout: (fn: () => void, ms: number) => setTimeout(fn, Math.min(ms, 20)), clearTimeout: (h: unknown) => clearTimeout(h as NodeJS.Timeout) };
  const adapter = createSinopacAdapter({
    client, expectSimulation: true, emit: (d) => received.push(d), systemNow: () => fake.clock.now(), timers, silenceMs: 1e9, futures: { days: marketDays('TAIFEX') }, ...options,
  });
  t.after(async () => { adapter.stop(); await fake.close(); assert.deepEqual(fake.violations, [], '沒有清單外的請求'); });
  const of = <T extends MarketData>(type: T['type']) => received.filter((d): d is T => d.type === type);
  return { fake, adapter, received, trades: () => of<Trade>('trade'), books: () => of<Book>('book'), refs: () => of<InstrumentDay>('instrumentDay'), statuses: () => of<SourceStatus>('sourceStatus') };
}
const until = async (check: () => boolean, what = '') => {
  const end = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`等太久：${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
/** 連上、訂好成交與五檔。 */
async function live(s: Awaited<ReturnType<typeof setup>>) {
  s.adapter.start();
  await until(() => s.statuses().some((x) => x.state === 'connected'), '連上');
  assert.deepEqual(await s.adapter.subscribe(TX, 'trade'), { ok: true, value: undefined });
  assert.deepEqual(await s.adapter.subscribe(TX, 'book'), { ok: true, value: undefined });
}

test('沒有開期貨市場：完全不碰期貨，也不說期貨的來源狀態', async (t) => {
  const s = await setup(t, on('2026-12-16', '10:00'), { futures: undefined });
  s.fake.futures = { contracts: [], info: info('TXFL6', 30000, '2026/12/16'), snapshots: [row('2026-12-16T10:00:00', 30050, 50)] };
  s.adapter.start();
  await until(() => s.statuses().some((x) => x.state === 'connected'));
  const list = await s.adapter.instruments();
  assert.ok(list.ok && !list.value.instruments.some((i) => i.instrument === TX));
  assert.equal((await s.adapter.subscribe(TX, 'trade')).ok, false);
  assert.ok(!s.fake.requests.some((r) => r.query?.security_type === 'FUT'));
  assert.deepEqual([...new Set(s.statuses().map((x) => x.venue))], ['TWSE', 'TPEX']);
  s.fake.send('tick_fop', tick('2026-12-16', '10:00:00', 30060, 60));
  s.fake.send('tick_stk', { code: 'A001' });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.trades().length, 0);
});

test('商品清單：台指期用固定的名稱與市場規則的升降單位；參考價照快照那一天，漲跌停照商品資料', async (t) => {
  const s = await setup(t, on('2026-12-16', '10:00'));
  s.fake.futures = { contracts: [], info: info('TXFL6', 30000, '2026/12/16'), snapshots: [row('2026-12-16T09:59:58', 30050, 50)] };
  const list = await s.adapter.instruments();
  assert.ok(list.ok);
  const { ts: _ts, ...one } = list.value.instruments.find((i) => i.instrument === TX)!;
  assert.deepEqual(one, { type: 'instrument', v: 0, source: 'sinopac', instrument: TX, symbol: 'TXFR1', venue: 'TAIFEX', name: '台指期', kind: 'future', currency: 'TWD', priceDecimals: 0, lotSize: 1, tickRule: 'taifex-tx' });
  const day = list.value.days.find((d) => d.instrument === TX)!;
  assert.deepEqual([day.tradingDay, day.referencePrice, day.limitUp, day.limitDown], ['2026-12-16', 30000, 30200, 29800]);
  assert.equal(list.value.instruments.filter((i) => i.venue !== 'TAIFEX').length > 10, true, '股票照常');
  // 商品資料的參考價和快照反推的不一樣：漲跌停是照別的參考價算的，不帶
  s.fake.futures = { ...s.fake.futures, info: info('TXFL6', 30040, '2026/12/16') };
  const other = await s.adapter.instruments();
  assert.ok(other.ok);
  const { referencePrice, limitUp, limitDown } = other.value.days.find((d) => d.instrument === TX)!;
  assert.deepEqual([referencePrice, limitUp, limitDown], [30000, undefined, undefined]);
});

test('15:00 換日時的參考價：商品資料還沒換就不當成今天的；換了（和前一天不一樣、今天更新的）才算；更新日期是更早的不算', async (t) => {
  const s = await setup(t, on('2026-12-16', '15:00:01'));
  const ask = async (reference: number, updated: string) => {
    s.fake.futures = { contracts: [], info: info('TXFL6', reference, updated), snapshots: [row('2026-12-16T13:44:59', 30050, 50)] };
    const list = await s.adapter.instruments();
    assert.ok(list.ok);
    const day = list.value.days.find((d) => d.instrument === TX);
    return day && [day.tradingDay, day.referencePrice];
  };
  assert.deepEqual(await ask(30000, '2026/12/16'), ['2026-12-16', 30000]);
  assert.deepEqual(await ask(29000, '2026/12/15'), ['2026-12-16', 30000]);
  assert.deepEqual(await ask(30060, '2026/12/16'), ['2026-12-17', 30060]);
});

test('清單：同一天裡再查時股票不重讀、期貨重讀；隔天整份重讀', async (t) => {
  const s = await setup(t, on('2026-12-16', '10:00'));
  s.fake.futures = { contracts: [], info: info('TXFL6', 30000, '2026/12/16'), snapshots: [row('2026-12-16T09:59:58', 30050, 50)] };
  const count = (type: string) => s.fake.requests.filter((r) => r.path.endsWith('/info') && r.query?.security_type === type).length;
  const first = await s.adapter.instruments();
  const stocks = count('STK');
  assert.ok(stocks > 0);
  s.fake.clock.set(on('2026-12-16', '15:00:00'));
  const second = await s.adapter.instruments();
  assert.deepEqual([count('STK'), count('FUT')], [stocks, 2]);
  assert.ok(first.ok && second.ok);
  assert.equal(second.value.instruments.length, first.value.instruments.length);
  s.fake.clock.set(on('2026-12-17', '08:00:00'));
  await s.adapter.instruments();
  assert.equal(count('STK'), stocks * 2);
});

test('期貨讀不到：剛讀的股票照回、沒有期貨；股票早就有了的那一次說失敗，核心很快會再查', async (t) => {
  const s = await setup(t, on('2026-12-16', '10:00'));
  s.fake.futures = { contracts: [], infoStatus: 503 };
  const first = await s.adapter.instruments();
  assert.ok(first.ok && first.value.instruments.length > 10 && !first.value.instruments.some((i) => i.instrument === TX));
  const second = await s.adapter.instruments();
  assert.ok(!second.ok && second.error.code === 'disconnected');
  // 對應的月份還沒有（shioaji 還在下載）：也算讀不到，不拿沒有月份的去訂（會訂到卻沒有推播）
  s.fake.futures = { contracts: [], info: { TXFR1: { ...info('TXFL6', 30000, '2026/12/16').TXFR1, target_code: null } } };
  const refused = async () => { const got = await s.adapter.subscribe(TX, 'trade'); return got.ok ? 'ok' : got.error.code; };
  assert.equal((await s.adapter.instruments()).ok, false);
  assert.equal(await refused(), 'disconnected', '不能說成不認得：核心會整天不再訂');
  // 不像月份代號、回的是別檔的，也一樣
  s.fake.futures = { contracts: [], info: { TXFR1: { ...info('TXFL6', 30000, '2026/12/16').TXFR1, target_code: 'MXFL6' } } };
  assert.equal(await refused(), 'disconnected');
  s.fake.futures = { contracts: [], info: { TXFR1: { ...info('TXFL6', 30000, '2026/12/16').TXFR1, code: 'MXFR1' } } };
  assert.equal(await refused(), 'disconnected');
  assert.equal(s.fake.futuresSubscribed.size, 0);
});

test('訂閱帶對應的月份；成交與五檔換成 TXFR1；試撮標成試撮；成交金額乘契約乘數；舊月份與不認得的代號不送', async (t) => {
  const s = await setup(t, on('2026-12-15', '21:00:00'));
  s.fake.futures = { contracts: [], info: info('TXFL6', 30000, '2026/12/15'), snapshots: [row('2026-12-15T20:59:58', 30050, 50)] };
  await live(s);
  assert.deepEqual([...s.fake.futuresSubscribed].sort(), ['TXFR1|bidask@TXFL6', 'TXFR1|tick@TXFL6']);
  assert.ok(!s.fake.requests.some((r) => r.path.endsWith('/info') && r.query?.security_type === 'STK'), '只要期貨的不等股票的清單');
  assert.deepEqual([...s.adapter.liveFutures], ['TXFR1']);
  s.fake.send('tick_fop', tick('2026-12-15', '21:00:00.120000', 30060, 60));
  s.fake.send('tick_fop', { ...tick('2026-12-15', '21:00:00.200000', 30061, 61), code: 'TXFR1', tick_type: 2 });
  s.fake.send('tick_fop', { ...tick('2026-12-15', '21:00:00.300000', 1, 1), code: 'TXFA7' });
  s.fake.send('tick_fop', tick('2026-12-15', '21:00:00.400000', 30070, 70, { simtrade: true }));
  s.fake.send('bidask_fop', { code: 'TXFL6', date: '2026-12-15', time: '21:00:00.500000', bid_price: ['30059', '30058'], bid_volume: [4, 5], ask_price: ['30061', '0'], ask_volume: [6, 0], simtrade: false });
  await until(() => s.books().length === 1 && s.trades().length === 3);
  assert.deepEqual(s.trades().map((x) => [x.instrument, x.price, x.size, x.side, x.cumVolume, x.cumTurnover, x.trial ?? false]), [
    [TX, 30060, 1, 'buy', 5, 30060 * 5 * 200, false], [TX, 30061, 1, 'sell', 5, 30061 * 5 * 200, false], [TX, 30070, 1, 'buy', 5, 30070 * 5 * 200, true],
  ]);
  assert.equal(s.trades()[0]!.ts, on('2026-12-15', '21:00:00') + 120_000);
  const book = s.books()[0]!;
  assert.deepEqual([book.instrument, book.bids, book.asks], [TX, [{ price: 30059, size: 4 }, { price: 30058, size: 5 }], [{ price: 30061, size: 6 }]]);
  assert.equal(s.refs().length, 0, '參考價和已知的一樣就不送');
  // 退訂退的是訂著的那個月份
  await s.adapter.unsubscribe(TX, 'trade');
  assert.deepEqual([...s.fake.futuresSubscribed], ['TXFR1|bidask@TXFL6']);
});

test('15:00 沒有參考價：第一筆成交先送漲跌反推的參考價、再送成交；之後一樣的不重送；試撮與漲跌離譜的不用', async (t) => {
  const s = await setup(t, on('2026-12-15', '15:00:05'));
  s.fake.futures = { contracts: [], info: info('TXFL6', 30000, '2026/12/15'), snapshots: [row('2026-12-15T13:44:59', 30050, 50)] };
  await live(s);
  // 訂上時補送的上一筆是前一個交易日的：不拿它的參考價
  s.fake.send('tick_fop', tick('2026-12-15', '13:44:59', 30050, 30));
  await until(() => s.trades().length === 1);
  s.received.length = 0;
  s.fake.send('tick_fop', tick('2026-12-15', '15:00:00', 30080, 40, { simtrade: true }));
  s.fake.send('tick_fop', tick('2026-12-15', '15:00:01', 30080, 9000));
  // 跌的漲跌不管有沒有負號都算跌
  s.fake.send('tick_fop', tick('2026-12-15', '15:00:02', 30080, -20));
  s.fake.send('tick_fop', { ...tick('2026-12-15', '15:00:03', 30090, 10), chg_type: 4 });
  await until(() => s.trades().length === 4);
  const order = s.received.filter((d) => d.type === 'trade' || d.type === 'instrumentDay').map((d) => (d.type === 'trade' ? 'trade' : [d.tradingDay, d.referencePrice]));
  assert.deepEqual(order, ['trade', 'trade', ['2026-12-16', 30100], 'trade', 'trade']);
});

test('從商品資料猜的參考價不對：第一筆成交改正', async (t) => {
  const s = await setup(t, on('2026-12-15', '15:00:05'));
  s.fake.futures = { contracts: [], info: info('TXFL6', 30060, '2026/12/15'), snapshots: [row('2026-12-15T13:44:59', 30050, 50)] };
  await live(s);
  s.fake.send('tick_fop', tick('2026-12-15', '15:00:01', 30080, 20));
  s.fake.send('tick_fop', tick('2026-12-15', '15:00:02', 30080, 30));
  await until(() => s.trades().length === 2);
  assert.deepEqual(s.refs().map((d) => [d.tradingDay, d.referencePrice]), [['2026-12-16', 30050]]);
});

test('時間寫錯的成交不送：比現在晚很多、不在任何一段裡；晚幾分鐘的（電腦的時鐘慢）照收', async (t) => {
  const s = await setup(t, on('2026-12-15', '15:00:30'));
  s.fake.futures = { contracts: [], info: info('TXFL6', 30000, '2026/12/15'), snapshots: [row('2026-12-15T13:44:59', 30050, 50)] };
  await live(s);
  s.fake.send('tick_fop', tick('2026-12-15', '23:00:00', 30080, 80));
  s.fake.send('tick_fop', tick('2026-12-15', '14:20:00', 30081, 81));
  s.fake.send('bidask_fop', { code: 'TXFL6', date: '2026-12-15', time: '23:00:00', bid_price: ['30059'], bid_volume: [4], ask_price: ['30061'], ask_volume: [6], simtrade: false });
  s.fake.send('tick_fop', tick('2026-12-15', '15:05:00', 30082, 82));
  await until(() => s.trades().length >= 1);
  assert.deepEqual([s.trades().map((x) => x.price), s.books().length], [[30082], 0]);
  assert.deepEqual([s.adapter.warnings.get('futures.time-ahead'), s.adapter.warnings.get('futures.off-session')], [2, 1]);
});

test('換約：結算日盤中看到新月份先不換；收盤後換：退舊訂新、之後只收新月份的；股票的訂閱也重訂回來', async (t) => {
  const s = await setup(t, on('2026-12-16', '13:29:00'));
  s.fake.futures = { contracts: [], info: info('TXFL6', 30000, '2026/12/16'), snapshots: [row('2026-12-16T13:28:58', 30050, 50)] };
  await live(s);
  s.fake.send('tick_fop', tick('2026-12-16', '13:28:59', 30051, 51));
  await until(() => s.trades().length === 1);
  const before = s.statuses().length;
  s.fake.futures = { contracts: [], info: info('TXFA7', 30100, '2026/12/16'), snapshots: [row('2026-12-16T13:28:58', 30150, 50)] };
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual([...s.fake.futuresSubscribed].sort(), ['TXFR1|bidask@TXFL6', 'TXFR1|tick@TXFL6'], '盤中不換');
  const list = await s.adapter.instruments();
  assert.equal(list.ok && list.value.days.find((d) => d.instrument === TX)!.referencePrice, 30000, '參考價也還是舊月份的');
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual([...s.fake.futuresSubscribed].sort(), ['TXFR1|bidask@TXFL6', 'TXFR1|tick@TXFL6'], '核心來查清單也不換');
  assert.equal(s.statuses().length, before, '盤中不斷線');
  s.fake.clock.set(on('2026-12-16', '14:55:00'));
  await until(() => s.fake.futuresSubscribed.has('TXFR1|tick@TXFA7') && s.fake.futuresSubscribed.has('TXFR1|bidask@TXFA7'), '換到新月份');
  assert.deepEqual([...s.fake.futuresSubscribed].sort(), ['TXFR1|bidask@TXFA7', 'TXFR1|tick@TXFA7'], '舊月份退掉');
  await until(() => s.statuses().at(-1)!.state === 'connected');
  assert.ok(s.statuses().slice(before).every((x) => x.ts >= on('2026-12-16', '14:55:00')), '開盤前換的不用往回說斷線');
  s.fake.clock.set(on('2026-12-16', '15:00:02'));
  s.fake.send('tick_fop', { ...tick('2026-12-16', '15:00:00', 30051, 51) });
  s.fake.send('tick_fop', { ...tick('2026-12-16', '15:00:01', 30160, 60), code: 'TXFA7' });
  await until(() => s.trades().length === 2);
  assert.equal(s.trades()[1]!.price, 30160, '舊月份的不收');
  assert.deepEqual(s.refs().map((d) => [d.tradingDay, d.referencePrice]), [['2026-12-17', 30100]]);
});

test('換約：開盤之後才看到的，那之前沒收到：狀態從 15:00 起說重連中', async (t) => {
  const s = await setup(t, on('2026-12-16', '14:58:00'));
  s.fake.futures = { contracts: [], info: info('TXFL6', 30000, '2026/12/16'), snapshots: [row('2026-12-16T13:28:58', 30050, 50)] };
  await live(s);
  const before = s.statuses().length;
  s.fake.clock.set(on('2026-12-16', '15:02:00'));
  s.fake.futures = { ...s.fake.futures, info: info('TXFA7', 30100, '2026/12/16') };
  await until(() => s.fake.futuresSubscribed.has('TXFR1|tick@TXFA7') && s.statuses().at(-1)!.state === 'connected' && s.statuses().length > before);
  const down = s.statuses().slice(before)[0]!;
  assert.deepEqual([down.venue, down.state, down.ts], ['TAIFEX', 'reconnecting', on('2026-12-16', '15:00:00')]);
  assert.ok(s.statuses().slice(before).every((x) => x === down || x.ts === on('2026-12-16', '15:02:00')), '只有期貨往回說');
  assert.equal(s.statuses().at(-1)!.ts, on('2026-12-16', '15:02:00'));
});

test('換約：沒訂著就不一直看；訂到一半換約的請核心再訂一次', async (t) => {
  let during: (() => Promise<void>) | undefined;
  const fake = await startFakeShioaji({ start: on('2026-12-16', '14:58:00'), day: '2026-12-16', instruments: 12 });
  t.after(() => fake.close());
  fake.futures = { contracts: [], info: info('TXFL6', 30000, '2026/12/16'), snapshots: [row('2026-12-16T13:28:58', 30050, 50)] };
  const real = createShioajiClient({ port: fake.port, auth: () => fake.auth, timeoutMs: 5_000 });
  const client: typeof real = { ...real, post: async (path, body) => { const got = await real.post(path, body); if (path.endsWith('/subscribe')) await during?.(); return got as never; } };
  const s = await setup(t, on('2026-12-16', '14:58:00'), { client, systemNow: () => fake.clock.now() });
  s.adapter.start();
  await until(() => s.statuses().some((x) => x.state === 'connected'));
  assert.ok((await s.adapter.snapshots([TX])).ok);
  const asked = () => fake.requests.filter((r) => r.path.endsWith('/info') && r.query?.security_type === 'FUT').length;
  const before = asked();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(asked(), before);
  during = async () => { during = undefined; fake.futures = { ...fake.futures!, info: info('TXFA7', 30100, '2026/12/16') }; await s.adapter.instruments(); };
  const first = await s.adapter.subscribe(TX, 'trade');
  assert.ok(!first.ok && first.error.code === 'disconnected');
  assert.ok((await s.adapter.subscribe(TX, 'trade')).ok);
  assert.ok(fake.futuresSubscribed.has('TXFR1|tick@TXFA7'));
});

test('快照：夜盤的算下一個交易日，參考價由漲跌反推；沒有漲跌的標成更早的一天；期貨出錯不拖累股票', async (t) => {
  const s = await setup(t, on('2026-12-15', '21:00:00'));
  s.fake.futures = { contracts: [], info: info('TXFL6', 30000, '2026/12/15'), snapshots: [row('2026-12-15T20:59:58', 30050, 50, { open: 30010, high: 30090, low: 29990 })] };
  assert.ok((await s.adapter.instruments()).ok);
  const got = await s.adapter.snapshots([TX]);
  assert.ok(got.ok);
  const { type: _type, v: _v, source: _source, ...snap } = got.value[0]!;
  assert.deepEqual(snap, {
    ts: on('2026-12-15', '20:59:58'), instrument: TX, tradingDay: '2026-12-16', referencePrice: 30000, last: 30050, open: 30010, high: 30090, low: 29990,
    bidPrice: 30049, bidSize: 2, askPrice: 30051, askSize: 3, volume: 10, turnover: 30050 * 10 * 200,
  });
  s.fake.futures = { ...s.fake.futures, snapshots: [row('2026-12-16T15:00:00', 0, 0)] };
  const unknown = await s.adapter.snapshots([TX]);
  assert.ok(unknown.ok);
  assert.equal(unknown.value[0]!.tradingDay, '2026-12-16', '不知道參考價：不說是 12-17 的');
  s.fake.futures = { ...s.fake.futures, snapshotsStatus: 500 };
  const both = await s.adapter.snapshots([STOCK, TX]);
  assert.ok(both.ok && both.value.length === 1 && both.value[0]!.instrument === STOCK);
  assert.equal((await s.adapter.snapshots([TX])).ok, false);
});

test('累計量：日盤從 0 重算的把夜盤的加回去，開高低也是整個交易日的', async (t) => {
  const s = await setup(t, on('2026-12-16', '04:59:59'));
  s.fake.futures = { contracts: [], info: info('TXFL6', 30000, '2026/12/15'), snapshots: [row('2026-12-16T04:59:58', 30050, 50, { open: 29900, high: 30500, low: 29800, total_volume: 700, total_amount: 7000 })] };
  await live(s);
  assert.ok((await s.adapter.snapshots([TX])).ok);
  s.fake.clock.set(on('2026-12-16', '08:46:00'));
  s.fake.send('tick_fop', tick('2026-12-16', '08:45:00', 30060, 60, { total_volume: 20, total_amount: '200' }));
  s.fake.send('tick_fop', tick('2026-12-16', '08:45:01', 30061, 61, { total_volume: 900, total_amount: '9000' }));
  await until(() => s.trades().length === 2);
  assert.deepEqual(s.trades().map((x) => [x.cumVolume, x.cumTurnover]), [[720, 7200 * 200], [1600, 16000 * 200]]);
  s.fake.futures = { ...s.fake.futures, snapshots: [row('2026-12-16T08:45:59', 30062, 62, { total_volume: 950, total_amount: 9500 })] };
  const snap = await s.adapter.snapshots([TX]);
  assert.ok(snap.ok);
  const got = snap.value[0]!;
  assert.deepEqual([got.volume, got.turnover, got.open, got.high, got.low], [1650, 16500 * 200, 29900, 30500, 29800]);
});

const NIGHT = { datetime: ['2026-12-15 15:01:00', '2026-12-16 05:00:00', '2026-12-16 08:46:00'], Open: [29900, 30000, 30080], High: [30500, 30010, 30090], Low: [29890, 29800, 30070], Close: [30000, 30005, 30085], Volume: [400, 300, 50], Amount: [4000, 3000, 500] };
/** 日盤 11:00 才啟動：來源的快照只有日盤的 900 口。timers 裡等歷史 K 的那 3 秒照真的等，其他的縮短。 */
async function daytime(t: Parameters<typeof setup>[0], more: object = {}) {
  const s = await setup(t, on('2026-12-16', '11:00:00'), { timers: { setTimeout: (fn, ms) => setTimeout(fn, ms === 3_000 ? ms : Math.min(ms, 20)), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) } });
  s.fake.futures = { contracts: [], info: info('TXFL6', 30000, '2026/12/15'), snapshots: [row('2026-12-16T10:59:58', 30100, 100, { open: 30080, high: 30120, low: 30070, total_volume: 900, total_amount: 9000 })], ...more };
  return { ...s, volume: async () => { const list = await s.adapter.snapshots([TX]); return list.ok ? list.value[0]!.volume : undefined; } };
}

test('日盤才啟動：用歷史 1 分 K 補夜盤的量與開高低，第一筆推播與快照就是整天的；一天補一次；換了月份重新補', async (t) => {
  const s = await daytime(t, { kbars: NIGHT });
  await live(s);
  s.fake.send('tick_fop', tick('2026-12-16', '10:59:59', 30101, 101, { total_volume: 901, total_amount: '9010' }));
  await until(() => s.trades().length === 1);
  assert.deepEqual([s.trades()[0]!.cumVolume, s.trades()[0]!.cumTurnover], [1601, 16010 * 200]);
  const snap = await s.adapter.snapshots([TX]);
  assert.ok(snap.ok);
  const got = snap.value[0]!;
  assert.deepEqual([got.volume, got.turnover, got.open, got.high, got.low], [1600, 16000 * 200, 29900, 30500, 29800]);
  assert.ok((await s.adapter.instruments()).ok);
  assert.deepEqual((s.fake.futuresKbarRequests as { start: string; end: string }[]).map((r) => [r.start, r.end]), [['2026-12-15', '2026-12-16']], '一天補一次');

  // 收盤後就換到新的月份：夜盤的重新查，不拿舊月份的來加
  s.fake.clock.set(on('2026-12-16', '14:30:00'));
  s.fake.futures = { ...s.fake.futures!, info: info('TXFA7', 30000, '2026/12/15'), kbars: { ...NIGHT, Volume: [10, 20, 5] } };
  assert.ok((await s.adapter.instruments()).ok);
  assert.equal(await s.volume(), 930);
});

test('補夜盤的查不到、回的樣子不對：清單照樣有；定時看換約時再試，間隔加倍到一小時，換日重新算；超過限制就隔天再試', async (t) => {
  const s = await daytime(t, { kbars: null });
  await live(s);
  assert.equal(await s.volume(), 900);
  // 時鐘撥到這個時候，看換約看了幾次之後，總共查過幾次
  const askedBy = async (x: typeof s, day: string, time: string) => {
    x.fake.clock.set(on(day, time));
    const checks = () => x.fake.requests.filter((r) => r.path.endsWith('/TXFR1/info')).length;
    const from = checks();
    await until(() => checks() > from + 4, `${day} ${time} 看換約`);
    return x.fake.futuresKbarRequests.length;
  };
  for (const [time, count] of [['11:04', 1], ['11:05:01', 2], ['11:14', 2], ['11:15:02', 3], ['11:35:03', 4], ['12:15:04', 5], ['13:15:03', 5], ['13:15:05', 6], ['14:15:06', 7]] as const) assert.equal(await askedBy(s, '2026-12-16', time), count, time);
  for (const [time, count] of [['05:11', 8], ['05:16:01', 9]] as const) assert.equal(await askedBy(s, '2026-12-17', time), count, `隔天 ${time}`);
  assert.ok((s.adapter.warnings.get('futures.totals-missing') ?? 0) >= 8);

  const limited = await daytime(t, { kbarsStatus: 429 });
  await live(limited);
  assert.equal(await askedBy(limited, '2026-12-16', '14:50'), 1);
  assert.equal(await askedBy(limited, '2026-12-17', '05:11'), 2);

  const later = await daytime(t);
  await live(later);
  assert.equal(await later.volume(), 900);
  later.fake.futures = { ...later.fake.futures!, kbars: NIGHT };
  later.fake.clock.set(on('2026-12-16', '11:05:01'));
  let now: number | undefined;
  await until(() => { void later.volume().then((v) => { now = v; }); return now === 1600; }, '再試就補到');
});

test('補夜盤的歷史 K 很久沒回：股票的清單最多等 3 秒；晚到的照樣補上', async (t) => {
  let release!: () => void;
  const s = await daytime(t, { kbars: NIGHT, kbarsHold: new Promise<void>((resolve) => { release = resolve; }) });
  const started = performance.now();
  const list = await s.adapter.instruments();
  assert.ok(list.ok && list.value.instruments.length > 10 && list.value.instruments.some((i) => i.instrument === TX));
  assert.ok(performance.now() - started >= 2_900, '先等一下，平常第一筆就是整天的');
  assert.equal(await s.volume(), 900);
  release();
  let now: number | undefined;
  await until(() => { void s.volume().then((v) => { now = v; }); return now === 1600; }, '晚到的補上');
  assert.equal(s.fake.futuresKbarRequests.length, 1);
});

test('歷史 1 分 K：從前一晚夜盤那天查起，只回要的那個交易日的；夜盤算下一個交易日；成交金額是元', async (t) => {
  const s = await setup(t, on('2026-12-14', '16:00:00'));
  const datetime = ['2026-12-11 13:45:00', '2026-12-11 15:01:00', '2026-12-12 05:00:00', '2026-12-14 08:46:00', '2026-12-14 13:45:00', '2026-12-14 15:01:00'];
  const column = (n: number) => datetime.map(() => n);
  s.fake.futures = { contracts: [], info: info('TXFL6', 30000, '2026/12/14'), kbars: { datetime, Open: column(30000), High: column(30002), Low: column(29999), Close: column(30001), Volume: column(3), Amount: column(90000) } };
  // 12-14 是星期一：夜盤開在星期五
  const got = await s.adapter.historyBars({ instrument: TX, interval: '1m', start: '2026-12-14', end: '2026-12-14' });
  assert.ok(got.ok, JSON.stringify(got));
  assert.deepEqual(got.value.map((b) => [b.start, b.tradingDay, b.volume, b.turnover]), [
    [on('2026-12-11', '15:00'), '2026-12-14', 3, 90000 * 200], [on('2026-12-12', '04:59'), '2026-12-14', 3, 90000 * 200],
    [on('2026-12-14', '08:45'), '2026-12-14', 3, 90000 * 200], [on('2026-12-14', '13:44'), '2026-12-14', 3, 90000 * 200],
  ]);
  const asked = s.fake.futuresKbarRequests as { contract: { target_code: string }; start: string; end: string }[];
  assert.deepEqual(asked.map((r) => [r.contract.target_code, r.start, r.end]), [['TXFL6', '2026-12-11', '2026-12-14']]);
  // 往前多查一天超過一次的上限：分兩次
  const long = await s.adapter.historyBars({ instrument: TX, interval: '1m', start: '2026-11-16', end: '2026-12-14' });
  assert.ok(long.ok);
  assert.deepEqual(asked.slice(1).map((r) => [r.start, r.end]), [['2026-11-13', '2026-12-12'], ['2026-12-13', '2026-12-14']]);
});

test('次月連續 TXFR2：只查得到歷史 1 分 K（帶它現在的月份），不在清單、不能訂閱、沒有快照；對應的月份看不懂就說失敗、不查', async (t) => {
  const s = await setup(t, on('2026-12-16', '16:00:00'));
  const next = 'TAIFEX:TXFR2';
  const datetime = ['2026-12-16 13:30:00'];
  const all = { ...info('TXFA7', 30000, '2026/12/16'), TXFR2: { ...info('TXFB7', 30070, '2026/12/16').TXFR1, code: 'TXFR2' } };
  s.fake.futures = { contracts: [], info: all, snapshots: [row('2026-12-16T15:59:58', 30050, 50)], kbars: { datetime, Open: [30070], High: [30072], Low: [30069], Close: [30071], Volume: [3], Amount: [90213] } };
  await live(s);
  const got = await s.adapter.historyBars({ instrument: next, interval: '1m', start: '2026-12-16', end: '2026-12-16' });
  assert.ok(got.ok, JSON.stringify(got));
  assert.deepEqual(got.value.map((b) => [b.instrument, b.start, b.tradingDay, b.close]), [[next, on('2026-12-16', '13:29'), '2026-12-16', 30071]]);
  const asked = s.fake.futuresKbarRequests as { contract: { code: string; target_code: string }; start: string; end: string }[];
  assert.deepEqual(asked.map((r) => [r.contract.code, r.contract.target_code, r.start, r.end]), [['TXFR2', 'TXFB7', '2026-12-15', '2026-12-16']]);
  const list = await s.adapter.instruments();
  assert.ok(list.ok);
  assert.deepEqual(list.value.instruments.filter((i) => i.venue === 'TAIFEX').map((i) => i.instrument), [TX]);
  assert.equal((await s.adapter.subscribe(next, 'trade')).ok, false);
  assert.ok(![...s.fake.futuresSubscribed].some((x) => x.includes('TXFR2')));
  s.fake.futures = { ...s.fake.futures, info: { ...all, TXFR2: { ...all.TXFR2, target_code: 'MXFB7' } } };
  assert.equal((await s.adapter.historyBars({ instrument: next, interval: '1m', start: '2026-12-16', end: '2026-12-16' })).ok, false);
  assert.equal(asked.length, 1);
});

/** 接上核心：台股與期貨一起跑，時鐘自己撥。 */
async function withCore(t: { after(fn: () => Promise<void> | void): void }, start: string, futures: NonNullable<Awaited<ReturnType<typeof startFakeShioaji>>['futures']>) {
  const day = '2026-12-16';
  const fake = await startFakeShioaji({ start: on(day, start), day, instruments: 12 });
  t.after(() => fake.close());
  fake.futures = futures;
  const now = () => fake.clock.now();
  const calendar = createCalendar(holidayTables());
  const dir = tempDir(t as never);
  const storage = await openTestStorage({ dir, flushEveryMs: 5, systemNow: now });
  const quick = { setTimeout: (fn: () => void, ms: number) => setTimeout(fn, Math.min(ms, 20)), clearTimeout: (h: unknown) => clearTimeout(h as NodeJS.Timeout) };
  const timers = manualTimers(now);
  const core: Core = createCore({
    createAdapter: (emit) => createSinopacAdapter({
      client: createShioajiClient({ port: fake.port, auth: () => fake.auth, timeoutMs: 5_000 }), expectSimulation: true, emit, systemNow: now, timers: quick, silenceMs: 1e9, futures: { days: calendar.days('TAIFEX') },
    }),
    clock: { kind: 'manual', now }, venue: 'TWSE', otherVenues: ['TAIFEX'], calendar, storage, quota: 10, systemNow: now, timers, sleepGapMicros: 24 * 3600_000_000,
  });
  closeBeforeRemoving(dir, () => core.stop());
  await core.start();
  await core.rolled();
  // 很忙的電腦：連上與清單晚一點才好，先等到，不然下面撥時鐘時還沒東西可刷新
  await until(() => core.status().source === 'connected' && core.instrument(TX) !== undefined && core.instrument(STOCK) !== undefined, '連上、有清單');
  // 計時器不響：核心拿它當來源沒回應的期限，很忙的電腦上還在路上的訂閱、快照會被當成逾時
  const go = async (time: string) => { fake.clock.set(on(day, time)); await core.tick(); await core.rolled(); await core.snapshots.idle(); };
  return { fake, core, go };
}

test('接上核心走一次結算日的 15:00：台股與期貨都有清單；換日、換約、開盤的參考價、K 棒與換約前漏掉的那段', async (t) => {
  const { fake, core, go } = await withCore(t, '14:40:00', {
    contracts: [], info: info('TXFL6', 30000, '2026/12/16'), snapshots: [row('2026-12-16T13:29:59', 30050, 50, { total_volume: 900 })],
    kbars: { datetime: ['2026-12-16 08:46:00'], Open: [30000], High: [30000], Low: [30000], Close: [30000], Volume: [1], Amount: [30000] },
  });
  core.setDemand('d1', 'viewing', [TX, STOCK]);
  await until(() => fake.futuresSubscribed.size === 2 && core.status().source === 'connected', '訂到');
  assert.deepEqual([core.instrument(TX)?.name, core.instrument(STOCK)?.venue, core.status().markets?.taifex?.instruments], ['台指期', 'TWSE', 1]);
  await until(() => core.snapshots.get(TX)?.last !== undefined, '期貨的快照');
  assert.deepEqual([core.snapshots.get(TX)!.tradingDay, core.snapshots.get(TX)!.last, core.snapshots.get(TX)!.volume], ['2026-12-16', 30050, 900]);

  // 15:00 換日了，永豐到 15:02 才換月份；換到之後第一筆成交帶來今天的參考價
  await go('15:00:00');
  assert.deepEqual([core.status().markets?.taifex?.tradingDay, core.tradingDay], ['2026-12-17', '2026-12-16']);
  assert.equal(core.snapshots.get(TX), undefined);
  fake.clock.set(on('2026-12-16', '15:02:10'));
  fake.futures = { ...fake.futures!, info: info('TXFA7', 30100, '2026/12/16') };
  await until(() => fake.futuresSubscribed.has('TXFR1|tick@TXFA7') && core.status().source === 'connected', '換約');
  fake.send('tick_fop', { ...tick('2026-12-16', '15:02:10', 30160, 60, { total_volume: 40 }), code: 'TXFA7' });
  await until(() => core.snapshots.get(TX)?.last === 30160);
  const snap = core.snapshots.get(TX)!;
  assert.deepEqual([snap.tradingDay, snap.referencePrice, snap.volume], ['2026-12-17', 30100, 40]);
  await go('15:03:05');
  const bar = core.bars.bars(TX).at(-1)!;
  assert.deepEqual([bar.start, bar.close, bar.tradingDay], [on('2026-12-16', '15:02'), 30160, '2026-12-17']);
  const gap = core.bars.pending(TX)!;
  assert.deepEqual([gap.from, gap.to >= on('2026-12-16', '15:02')], [on('2026-12-16', '15:00'), true], '15:00 起漏掉的等歷史 K 補');
  assert.equal(core.snapshots.get(STOCK)!.tradingDay, '2026-12-16', '台股不動');
  assert.deepEqual(fake.violations, []);
});

test('接上核心：日盤重新算累計，刷新快照（只訂成交的、沒有人訂的）之後開高低還是整個交易日的', async (t) => {
  for (const watched of [true, false]) {
    const { fake, core, go } = await withCore(t, '04:30:00', { contracts: [], info: info('TXFL6', 30000, '2026/12/15'), snapshots: [row('2026-12-16T04:29:58', 30050, 50, { open: 29900, high: 30500, low: 29800, total_volume: 70000 })] });
    const shown = () => { const x = core.snapshots.get(TX)!; return [x.open, x.high, x.low, x.last, x.volume]; };
    if (watched) { core.setDemand('d1', 'watchlist', [TX]); await until(() => fake.futuresSubscribed.size === 1, '訂到'); }
    await go('04:36:00');
    await until(() => core.snapshots.get(TX)?.last === 30050, '夜盤的快照');
    fake.clock.set(on('2026-12-16', '08:49:59'));
    if (watched) {
      fake.send('tick_fop', tick('2026-12-16', '08:49:58', 30100, 100, { open: '30080', high: '30120', low: '30070', total_volume: 500 }));
      await until(() => core.snapshots.get(TX)?.last === 30100, '日盤的成交');
    }
    fake.futures = { ...fake.futures!, snapshots: [row('2026-12-16T08:49:58', 30100, 100, { open: 30080, high: 30120, low: 30070, total_volume: 500 })] };
    await go('08:50:01');
    await until(() => core.snapshots.get(TX)?.last === 30100, '刷新');
    assert.deepEqual(shown(), [29900, 30500, 29800, 30100, 70500], watched ? '只訂成交' : '沒有人訂');
  }
});

test('換約重訂被來源拒絕（或一直出錯）：不會就此不訂；先不擋股票，之後訂到了說期貨斷過', async (t) => {
  let refuse = 0;
  let status = 404;
  const fake = await startFakeShioaji({ start: on('2026-12-16', '14:50:00'), day: '2026-12-16', instruments: 12 });
  t.after(() => fake.close());
  const real = createShioajiClient({ port: fake.port, auth: () => fake.auth, timeoutMs: 5_000 });
  const client: typeof real = { ...real, post: async (path, body) => (path.endsWith('/subscribe') && (body as { target_code?: string }).target_code === 'TXFA7' && (body as { quote_type: string }).quote_type === 'Tick' && refuse-- > 0
    ? { ok: false, error: { kind: 'http', status, code: status === 404 ? 'NOT_FOUND' : 'INTERNAL', message: 'test' } } as never : real.post(path, body)) };
  // drop：還被拒絕著時本機的串流斷了一次
  for (const [times, held, drop, code] of [[3, false, false, 404], [40, true, false, 404], [40, true, true, 404], [40, true, true, 500]] as const) {
    status = code;
    /** 看換約的那一條停著（隔 30 秒或 5 分鐘看一次的計時器不再響）：只剩重連會再訂。 */
    let watching = true;
    const timers = { setTimeout: (fn: () => void, ms: number) => setTimeout(() => { if (![30_000, 5 * 60_000].includes(ms) || watching) fn(); }, Math.min(ms, 20)), clearTimeout: (h: unknown) => clearTimeout(h as NodeJS.Timeout) };
    const s = await setup(t, on('2026-12-16', '14:50:00'), { client, systemNow: () => fake.clock.now(), timers });
    fake.futures = { contracts: [], info: info('TXFL6', 30000, '2026/12/16'), snapshots: [row('2026-12-16T13:28:58', 30050, 50)] };
    fake.futuresSubscribed.clear();
    fake.clock.set(on('2026-12-16', '14:50:00'));
    await live(s);
    assert.ok((await s.adapter.subscribe(STOCK, 'trade')).ok);
    const before = s.statuses().length;
    refuse = times;
    fake.clock.set(on('2026-12-16', '14:55:00'));
    fake.futures = { ...fake.futures, info: info('TXFA7', 30100, '2026/12/16') };
    await until(() => s.statuses().slice(before).some((x) => x.state === 'connected'), '股票先連上');
    assert.equal(fake.futuresSubscribed.has('TXFR1|tick@TXFA7'), !held);
    fake.clock.set(on('2026-12-16', '15:01:00'));
    if (drop) {
      watching = false;
      await new Promise((r) => setTimeout(r, 60));
      // 第一次重連還是被拒絕：還是從最早那時起
      for (const again of [8, 0]) {
        refuse = again;
        const from = s.statuses().length;
        fake.dropStreams();
        await until(() => s.statuses().length > from && s.statuses().at(-1)!.state === 'connected', '斷線、再連上');
        const down = s.statuses().slice(from);
        assert.deepEqual([down[0]!.venue, down[0]!.ts, down[1]!.venue, down[1]!.ts], ['TAIFEX', on('2026-12-16', '14:55:00'), 'TWSE', on('2026-12-16', '15:01:00')], '斷線前就收不到的一起說');
      }
    }
    await until(() => fake.futuresSubscribed.has('TXFR1|tick@TXFA7'), '之後訂到');
    if (held) {
      await until(() => s.statuses().filter((x) => x.venue === 'TAIFEX' && x.state === 'connected').length > 2, '再說連上');
      const down = s.statuses().findLast((x) => x.venue === 'TAIFEX' && x.state === 'reconnecting')!;
      assert.equal(down.ts, on('2026-12-16', '14:55:00'), '從被拒絕那時起');
      // 訂到之後再斷線：從現在起
      const from = s.statuses().length;
      fake.dropStreams();
      fake.futuresSubscribed.clear();
      // 又被拒絕幾次：重新算次數，照樣先再試幾次才說連上
      refuse = 3;
      await until(() => s.statuses().length > from && s.statuses().at(-1)!.state === 'connected', '再斷線、再連上');
      assert.ok(fake.futuresSubscribed.has('TXFR1|tick@TXFA7'));
      assert.ok(s.statuses().slice(from).every((x) => x.ts === on('2026-12-16', '15:01:00')));
    }
    s.adapter.stop();
  }
});

test('重連時只剩期貨訂不到才不擋股票；股票也還沒訂好時，不會因為期貨先說連上了', async (t) => {
  let down = { futures: false, stocks: false };
  const tried = { futures: 0, stocks: 0 };
  const fake = await startFakeShioaji({ start: on('2026-12-16', '10:00:00'), day: '2026-12-16', instruments: 12 });
  t.after(() => fake.close());
  const real = createShioajiClient({ port: fake.port, auth: () => fake.auth, timeoutMs: 5_000 });
  const client: typeof real = { ...real, post: async (path, body) => {
    if (!path.endsWith('/subscribe')) return real.post(path, body);
    const type = (body as { security_type?: string }).security_type === 'FUT' ? 'futures' : 'stocks';
    tried[type]++;
    return down[type] ? { ok: false, error: { kind: 'http', status: 503, code: 'BUSY', message: 'test' } } as never : real.post(path, body);
  } };
  /** 重連、重訂等多久（毫秒）；看換約的那一條（隔 30 秒以上）一直很快。 */
  let wait = 5;
  const timers = { setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms >= 30_000 ? 20 : Math.min(ms, wait)), clearTimeout: (h: unknown) => clearTimeout(h as NodeJS.Timeout) };
  const s = await setup(t, on('2026-12-16', '10:00:00'), { client, systemNow: () => fake.clock.now(), timers });
  fake.futures = { contracts: [], info: info('TXFL6', 30000, '2026/12/16'), snapshots: [row('2026-12-16T09:59:58', 30050, 50)] };
  await live(s);
  assert.ok((await s.adapter.subscribe(STOCK, 'trade')).ok);
  /** 斷線，等到又連上：期貨試了幾次。 */
  const drop = async () => {
    const from = s.statuses().length;
    const before = tried.futures;
    fake.dropStreams();
    await until(() => s.statuses().length > from && s.statuses().at(-1)!.state === 'connected', '連上');
    return tried.futures - before;
  };
  down = { futures: true, stocks: false };
  assert.ok(await drop() >= 8, '先當成還沒好，試幾輪');
  assert.ok(await drop() < 8, '本來就訂不到的，不再擋股票');
  // 兩邊都訂不到：一直是重連中，不管幾輪
  down = { futures: true, stocks: true };
  const from = s.statuses().length;
  let before = tried.stocks;
  fake.dropStreams();
  await until(() => tried.stocks > before + 8, '試了幾輪');
  wait = 200;
  before = tried.stocks;
  fake.dropStreams();
  await until(() => tried.stocks > before, '重連後第一輪');
  // 期貨好了、股票還沒：看換約的那一條比下一輪先到
  down = { futures: false, stocks: true };
  await new Promise((r) => setTimeout(r, 100));
  wait = 5;
  await until(() => tried.stocks > before + 6, '再試幾輪');
  assert.ok(s.statuses().slice(from).every((x) => x.state === 'reconnecting'));
  down = { futures: false, stocks: false };
  await until(() => s.statuses().at(-1)!.state === 'connected', '都好了');
});

test('推播的高低：有帶的照用，沒帶的照成交價記', async (t) => {
  const s = await setup(t, on('2026-12-16', '04:59:00'));
  s.fake.futures = { contracts: [], info: info('TXFL6', 30000, '2026/12/15'), snapshots: [] };
  await live(s);
  s.fake.send('tick_fop', tick('2026-12-16', '04:58:58', 30000, 0, { open: undefined, high: '30300', low: '29900', total_volume: 600 }));
  for (const close of [30200, 29700, 30050]) s.fake.send('tick_fop', tick('2026-12-16', '04:58:59', close, close - 30000, { open: undefined, high: undefined, low: undefined, total_volume: 700 }));
  await until(() => s.trades().length === 4);
  s.fake.clock.set(on('2026-12-16', '08:46:00'));
  s.fake.futures = { ...s.fake.futures, snapshots: [row('2026-12-16T08:45:59', 30062, 62, { total_volume: 50 })] };
  const snap = await s.adapter.snapshots([TX]);
  assert.ok(snap.ok);
  assert.deepEqual([snap.value[0]!.open, snap.value[0]!.high, snap.value[0]!.low], [undefined, 30300, 29700]);
});

test('股票清單先回空的（還沒下載好）：不當成今天的那一份，下一次照樣讀', async (t) => {
  let empty = true;
  const fake = await startFakeShioaji({ start: on('2026-12-16', '10:00:00'), day: '2026-12-16', instruments: 12 });
  t.after(() => fake.close());
  const real = createShioajiClient({ port: fake.port, auth: () => fake.auth, timeoutMs: 5_000 });
  const client: typeof real = { ...real, get: async (path, query) => {
    const answer = await real.get<{ contracts?: unknown[] }>(path, query);
    return (empty && answer.ok && answer.value?.contracts ? { ok: true, value: { ...answer.value, contracts: [], total: 0 } } : answer) as never;
  } };
  const s = await setup(t, on('2026-12-16', '10:00:00'), { client, systemNow: () => fake.clock.now() });
  fake.futures = { contracts: [], info: info('TXFL6', 30000, '2026/12/16'), snapshots: [row('2026-12-16T09:59:58', 30050, 50)] };
  assert.equal((await s.adapter.instruments()).ok, false);
  empty = false;
  const list = await s.adapter.instruments();
  assert.ok(list.ok && list.value.instruments.length > 10);
});

test('白天重開過、沒查過整份清單：15:00 查清單不再把股票一檔一檔重讀', async (t) => {
  const s = await setup(t, on('2026-12-16', '10:00:00'));
  s.fake.futures = { contracts: [], info: info('TXFL6', 30000, '2026/12/16'), snapshots: [row('2026-12-16T09:59:58', 30050, 50)] };
  assert.ok((await s.adapter.snapshots([STOCK])).ok);
  const stocks = () => s.fake.requests.filter((r) => r.path.endsWith('/info') && r.query?.security_type === 'STK').length;
  const before = stocks();
  s.fake.clock.set(on('2026-12-16', '15:00:00'));
  const list = await s.adapter.instruments();
  assert.ok(list.ok && list.value.instruments.length > 10);
  assert.equal(stocks(), before);
});
