// 大盤指數第 1 段（docs/tasks/market-index.md、D-011）：永豐的轉接器照種類（security_type IND）查指數的商品資料、訂成交、
// 查快照與歷史 K；標準代號（加權是 IX0001）和永豐的代號不一樣；指數沒有五檔；指數出錯不拖累股票。
// 假的 shioaji 的指數照 fake.indexes 回（快照照 fake.indexes.snapshots 回）。代號與推播的格式 💡 待第 0 段。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createShioajiClient, createSinopacAdapter, INDEXES } from '@istock/adapter-sinopac';
import { isOnTick, tickRule } from '@istock/sdk';
import type { Book, MarketData, Trade } from '@istock/sdk';
import { at, DAY } from './harness.ts';
import { startFakeShioaji } from './support/fake-shioaji.ts';
import type { FakeShioaji } from './support/fake-shioaji.ts';

// 標準代號從對照表拿（測試資料夾不寫交易所的真代號，D-002 第 7 點 C 批）
const TAIEX = INDEXES[0]!.instrument;
const TPEX_INDEX = INDEXES[1]!.instrument;
/** 假的 shioaji 的股票：模擬行情的代號掛在上市（第 1 檔是上市）。 */
const STOCK = ['TWSE', 'A001'].join(':');

/** 模擬指數這一天的昨收（點數）。 */
async function simReference(fake: FakeShioaji): Promise<number> {
  const list = await fake.sim.instruments();
  assert.ok(list.ok);
  return list.value.days.find((d) => d.instrument === 'SIM:IX0001')!.referencePrice;
}

const infoOf = (code: string, exchange: string, reference: number | null) => ({
  code, exchange, dataset: 'TW/IND', name: '發行量加權股價指數', reference, update_date: DAY.replaceAll('-', '/'),
});

async function setup(t: { after(fn: () => Promise<void> | void): void }, code = 'IX0001') {
  const fake = await startFakeShioaji({ start: at('10:00:00'), day: DAY, instruments: 12 });
  const reference = await simReference(fake);
  fake.indexes = { contracts: [], info: { [code]: infoOf(code, 'TSE', reference / 100) } };
  const received: MarketData[] = [];
  const client = createShioajiClient({ port: fake.port, auth: () => fake.auth, timeoutMs: 5_000 });
  const adapter = createSinopacAdapter({ client, expectSimulation: true, emit: (d) => received.push(d), systemNow: () => fake.clock.now() });
  t.after(async () => { adapter.stop(); await fake.close(); assert.deepEqual(fake.violations, [], '沒有清單外的請求'); });
  return { fake, adapter, received, reference };
}

const until = async (check: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('等太久');
    await new Promise((r) => setTimeout(r, 10));
  }
};

test('商品清單：加權用 IND 查到、換成加權的標準代號（種類 index、名稱加權指數、lotSize 1、tw-index），當日資料只有昨收；櫃買查不到就跳過、記警告，股票照常', async (t) => {
  const { fake, adapter, reference } = await setup(t);
  const list = await adapter.instruments();
  assert.ok(list.ok);
  const info = list.value.instruments.find((i) => i.instrument === TAIEX)!;
  assert.deepEqual(
    { kind: info.kind, name: info.name, symbol: info.symbol, venue: info.venue, lotSize: info.lotSize, tickRule: info.tickRule, priceDecimals: info.priceDecimals },
    { kind: 'index', name: '加權指數', symbol: 'IX0001', venue: 'TWSE', lotSize: 1, tickRule: 'tw-index', priceDecimals: 2 },
  );
  const day = list.value.days.find((d) => d.instrument === TAIEX)!;
  assert.equal(day.referencePrice, reference);
  assert.deepEqual([day.limitUp, day.limitDown, day.dayTrade], [undefined, undefined, undefined], '指數沒有漲跌停與當沖');
  assert.ok(!list.value.instruments.some((i) => i.instrument === TPEX_INDEX), '櫃買查不到就沒有');
  assert.equal(adapter.warnings.get('index.missing'), 1);
  assert.equal(list.value.instruments.filter((i) => i.kind !== 'index').length, 12, '股票照常');
  // 指數用 IND、市場照對照表；櫃買把三個可能的代號都試過
  const indexInfo = fake.requests.filter((r) => r.path.endsWith('/info') && r.query?.['security_type'] === 'IND');
  assert.deepEqual(indexInfo.map((r) => [r.path.split('/')[5], r.query?.['exchange']]), [['IX0001', 'TSE'], ['IX0043', 'OTC'], ['101', 'OTC'], ['OTC101', 'OTC']]);
});

test('代號照順序試：IX0001 查不到、001 查得到，就用 001 訂閱與查歷史 K（標準代號不變）', async (t) => {
  const { fake, adapter } = await setup(t, '001');
  const list = await adapter.instruments();
  assert.ok(list.ok && list.value.instruments.some((i) => i.instrument === TAIEX));
  assert.ok((await adapter.subscribe(TAIEX, 'trade')).ok);
  assert.ok(fake.indexSubscribed.has('001|tick'));
  fake.indexes = { ...fake.indexes!, kbars: () => ({ datetime: [`${DAY} 09:01:00`, `${DAY} 09:02:00`], Open: [23000, 23001.5], High: [23010.25, 23002], Low: [22990, 22999.99], Close: [23001.5, 23000], Volume: [0, 0], Amount: [1.5e9, 1.2e9] }) };
  const bars = await adapter.historyBars({ instrument: TAIEX, interval: '1m', start: DAY, end: DAY });
  assert.ok(bars.ok, JSON.stringify(bars));
  assert.deepEqual(fake.indexKbarRequests.map((r) => [r.code, r.exchange]), [['001', 'TSE']]);
  assert.deepEqual(bars.value.map((b) => [b.instrument, b.open, b.high, b.low, b.close, b.volume, b.turnover]), [
    [TAIEX, 2300000, 2301025, 2299000, 2300150, 0, 1_500_000_000],
    [TAIEX, 2300150, 2300200, 2299999, 2300000, 0, 1_200_000_000],
  ]);
});

test('商品資料回的代號和問的不一樣、沒有昨收：那個代號不用、沒有昨收的指數不能訂', async (t) => {
  const { fake, adapter } = await setup(t);
  fake.indexes = { contracts: [], info: { IX0001: { ...infoOf('IX0002', 'TSE', 1), code: 'IX0002' }, '001': infoOf('001', 'TSE', null) } };
  const list = await adapter.instruments();
  assert.ok(list.ok);
  assert.equal(adapter.warnings.get('index.info-mismatch'), 1);
  assert.ok(list.value.instruments.some((i) => i.instrument === TAIEX), '用 001 那一份（名稱照對照表）');
  assert.ok(!list.value.days.some((d) => d.instrument === TAIEX), '沒有昨收就沒有當日資料');
  const sub = await adapter.subscribe(TAIEX, 'trade');
  assert.ok(!sub.ok && sub.error.code === 'unknownInstrument');
});

test('股票的清單是空的（shioaji 還在下載）：不查指數，回「還沒連上」，不回只有指數的清單', async (t) => {
  const { fake, adapter } = await setup(t);
  fake.emptyNext('/api/v1/data/contracts');
  const list = await adapter.instruments();
  assert.ok(!list.ok && list.error.code === 'disconnected');
  assert.ok(!fake.requests.some((r) => r.query?.['security_type'] === 'IND'), '沒有查指數');
});

test('指數的商品資料出錯（不是查不到）：跳過指數、記警告，股票的清單照回', async (t) => {
  const { fake, adapter } = await setup(t);
  fake.indexes = { ...fake.indexes!, infoStatus: 503 };
  const list = await adapter.instruments();
  assert.ok(list.ok, '指數出錯不讓整份失敗');
  assert.equal(list.value.instruments.filter((i) => i.kind !== 'index').length, 12);
  assert.ok(!list.value.instruments.some((i) => i.kind === 'index'));
  assert.equal(adapter.warnings.get('index.info-failed'), 2, '加權、櫃買各一次，出錯就不再試別的代號');
  fake.indexes = { ...fake.indexes!, infoStatus: 429 };
  assert.ok((await adapter.instruments()).ok, '頻率限制也一樣');
});

test('訂閱：指數只有成交（liveKinds），五檔不送出去、回 notSupported；推播的成交換成加權的標準代號、lotSize 1；五檔推播不收；退訂之後 liveIndexes 歸零', async (t) => {
  const { fake, adapter, received } = await setup(t);
  assert.deepEqual(adapter.liveKinds!(TAIEX), ['trade']);
  assert.deepEqual(adapter.liveKinds!(TPEX_INDEX), ['trade']);
  assert.equal(adapter.liveKinds!(STOCK), undefined);
  adapter.start();
  assert.ok((await adapter.instruments()).ok);
  const book = await adapter.subscribe(TAIEX, 'book');
  assert.ok(!book.ok && book.error.code === 'notSupported');
  assert.ok((await adapter.subscribe(TAIEX, 'trade')).ok);
  assert.deepEqual([...fake.indexSubscribed], ['IX0001|tick'], '只訂成交');
  assert.equal(adapter.liveIndexes, 1);
  await until(() => received.some((d) => d.type === 'sourceStatus' && d.state === 'connected'));
  fake.send('tick_stk', { code: 'IX0001', exchange: 'TSE', date: DAY, time: '10:00:05', close: '23456.78', volume: 3, total_volume: 120, total_amount: '123456789000', tick_type: 0, simtrade: false, intraday_odd: false });
  fake.send('bidask_stk', { code: 'IX0001', exchange: 'TSE', date: DAY, time: '10:00:05', bid_price: ['1'], bid_volume: [1], ask_price: ['2'], ask_volume: [1], simtrade: false, intraday_odd: false });
  await until(() => received.some((d) => d.type === 'trade'));
  await new Promise((r) => setTimeout(r, 50));
  const trade = received.find((d): d is Trade => d.type === 'trade')!;
  assert.deepEqual(
    { instrument: trade.instrument, price: trade.price, size: trade.size, cumVolume: trade.cumVolume, cumTurnover: trade.cumTurnover },
    { instrument: TAIEX, price: 2345678, size: 3, cumVolume: 120, cumTurnover: 123_456_789_000 },
  );
  assert.ok(isOnTick(tickRule('tw-index'), trade.price));
  assert.equal(received.filter((d): d is Book => d.type === 'book').length, 0, '指數的五檔不收');
  await adapter.unsubscribe(TAIEX, 'book');
  await adapter.unsubscribe(TAIEX, 'trade');
  assert.equal(fake.indexSubscribed.size, 0);
  const quotes = (path: string) => fake.requests.filter((r) => r.path === path).length;
  assert.deepEqual([quotes('/api/v1/stream/subscribe'), quotes('/api/v1/stream/unsubscribe')], [1, 1], '五檔的訂閱與退訂都沒有送出去');
  assert.equal(adapter.liveIndexes, 0);
});

test('快照：指數另外一批（IND）、換成加權的標準代號；指數那一批出錯只記警告、股票照回；只問指數又出錯就回錯誤', async (t) => {
  const { fake, adapter, reference } = await setup(t);
  assert.ok((await adapter.instruments()).ok);
  fake.advance(at('11:00:00'));
  fake.indexes!.snapshots = [{
    region: 'TW', datetime: `${DAY} 11:00:00`, code: 'IX0001', exchange: 'TSE', open: 20950.5, high: 21050, low: 20900.01, close: 21012.34,
    tick_type: 'None', change_price: 0, change_rate: 0, change_type: 'Unchanged', average_price: 0, volume: 0, total_volume: 0, amount: 0,
    total_amount: 123456789, yesterday_volume: 0, buy_price: 0, buy_volume: 0, sell_price: 0, sell_volume: 0, volume_ratio: 0,
  } as { code: string }];
  const before = fake.requests.length;
  const both = await adapter.snapshots([TAIEX, STOCK]);
  assert.ok(both.ok);
  assert.equal(fake.requests.slice(before).filter((r) => r.path === '/api/v1/data/snapshots').length, 2, '股票與指數分兩批');
  const index = both.value.find((s) => s.instrument === TAIEX)!;
  assert.deepEqual([index.last, index.open, index.high, index.low, index.turnover, index.referencePrice], [2_101_234, 2_095_050, 2_105_000, 2_090_001, 123456789, reference]);
  assert.ok(both.value.some((s) => s.instrument === STOCK));

  fake.indexes!.snapshotsStatus = 500;
  const partial = await adapter.snapshots([TAIEX, STOCK]);
  assert.ok(partial.ok);
  assert.deepEqual(partial.value.map((s) => s.instrument), [STOCK]);
  assert.equal(adapter.warnings.get('snapshot.index-failed'), 1);
  const only = await adapter.snapshots([TAIEX]);
  assert.ok(!only.ok);
});
