// 大盤指數第 1 段（docs/tasks/market-index.md、D-011）：永豐的轉接器照種類（security_type IND）查指數的商品資料、訂成交、
// 查快照與歷史 K；永豐的代號就是標準代號冒號後面那段（加權 IX0001）；指數沒有五檔；指數查不到、快照出錯不拖累股票，商品資料暫時出錯和股票一樣整份再查。
// 假的 shioaji 的指數照 fake.indexes 回（快照照 fake.indexes.snapshots 回）。代號、訂法與推播的格式照第 0 段盤中的結果（docs/tasks/results/market-index.md）。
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

test('商品清單：加權用 IND 查到（代號 IX0001、市場 TSE），種類 index、畫面上的代號 TAIEX、名稱加權指、lotSize 1、tw-index，當日資料只有昨收；櫃買查不到就跳過、記警告，股票照常', async (t) => {
  const { fake, adapter, reference } = await setup(t);
  const list = await adapter.instruments();
  assert.ok(list.ok);
  const info = list.value.instruments.find((i) => i.instrument === TAIEX)!;
  assert.deepEqual(
    { kind: info.kind, name: info.name, symbol: info.symbol, venue: info.venue, lotSize: info.lotSize, tickRule: info.tickRule, priceDecimals: info.priceDecimals },
    { kind: 'index', name: '加權指', symbol: 'TAIEX', venue: 'TWSE', lotSize: 1, tickRule: 'tw-index', priceDecimals: 2 },
  );
  const day = list.value.days.find((d) => d.instrument === TAIEX)!;
  assert.equal(day.referencePrice, reference);
  assert.deepEqual([day.limitUp, day.limitDown, day.dayTrade], [undefined, undefined, undefined], '指數沒有漲跌停與當沖');
  assert.ok(!list.value.instruments.some((i) => i.instrument === TPEX_INDEX), '櫃買查不到就沒有');
  assert.equal(adapter.warnings.get('index.missing'), 1);
  assert.equal(list.value.instruments.filter((i) => i.kind !== 'index').length, 12, '股票照常');
  const indexInfo = fake.requests.filter((r) => r.path.endsWith('/info') && r.query?.['security_type'] === 'IND');
  assert.deepEqual(indexInfo.map((r) => [r.path.split('/')[5], r.query?.['exchange'], r.query?.['region']]), [['IX0001', 'TSE', 'TW'], ['IX0043', 'OTC', 'TW']]);
});

test('歷史 1 分 K：用 IX0001、市場 TSE、帶 region 查，換成加權的標準代號；量照來源（指數是 0）、成交金額是元', async (t) => {
  const { fake, adapter } = await setup(t);
  assert.ok((await adapter.instruments()).ok);
  fake.indexes = { ...fake.indexes!, kbars: () => ({ datetime: [`${DAY} 09:01:00`, `${DAY} 09:02:00`], Open: [23000, 23001.5], High: [23010.25, 23002], Low: [22990, 22999.99], Close: [23001.5, 23000], Volume: [0, 0], Amount: [1.5e9, 1.2e9] }) };
  const bars = await adapter.historyBars({ instrument: TAIEX, interval: '1m', start: DAY, end: DAY });
  assert.ok(bars.ok, JSON.stringify(bars));
  assert.deepEqual(fake.indexKbarRequests.map((r) => [r.code, r.exchange]), [['IX0001', 'TSE']]);
  assert.deepEqual(bars.value.map((b) => [b.instrument, b.open, b.high, b.low, b.close, b.volume, b.turnover]), [
    [TAIEX, 2300000, 2301025, 2299000, 2300150, 0, 1_500_000_000],
    [TAIEX, 2300150, 2300200, 2299999, 2300000, 0, 1_200_000_000],
  ]);
});

test('商品資料回的代號和問的不一樣：那一檔不用、記警告；沒有昨收的指數有商品、沒有當日資料、不能訂', async (t) => {
  const { fake, adapter } = await setup(t);
  fake.indexes = { contracts: [], info: { IX0001: { ...infoOf('IX0002', 'TSE', 1), code: 'IX0002' }, IX0043: infoOf('IX0043', 'OTC', null) } };
  const list = await adapter.instruments();
  assert.ok(list.ok);
  assert.equal(adapter.warnings.get('index.info-mismatch'), 1);
  assert.ok(!list.value.instruments.some((i) => i.instrument === TAIEX), '代號對不上的不用');
  assert.ok(list.value.instruments.some((i) => i.instrument === TPEX_INDEX && i.symbol === 'TPEX' && i.name === '櫃買指'));
  assert.ok(!list.value.days.some((d) => d.instrument === TPEX_INDEX), '沒有昨收就沒有當日資料');
  const sub = await adapter.subscribe(TPEX_INDEX, 'trade');
  assert.ok(!sub.ok && sub.error.code === 'unknownInstrument');
});

test('股票的清單是空的（shioaji 還在下載）：不查指數，回「還沒連上」，不回只有指數的清單', async (t) => {
  const { fake, adapter } = await setup(t);
  fake.emptyNext('/api/v1/data/contracts');
  const list = await adapter.instruments();
  assert.ok(!list.ok && list.error.code === 'disconnected');
  assert.ok(!fake.requests.some((r) => r.query?.['security_type'] === 'IND'), '沒有查指數');
});

test('指數的商品資料暫時出錯（5xx、頻率限制）：和股票一樣整份算失敗，核心過一陣子再查（頻率限制回「還沒連上」），之前讀到的對照留著；重試也不會好的錯（422）只跳過指數；好了之後指數照有', async (t) => {
  const { fake, adapter } = await setup(t);
  assert.ok((await adapter.instruments()).ok);
  fake.indexes = { ...fake.indexes!, infoStatus: 503 };
  const failed = await adapter.instruments();
  assert.ok(!failed.ok, '只跳過的話那一天就沒有指數');
  assert.equal(adapter.warnings.get('index.info-failed'), 1, '第一檔出錯就停');
  // 整份失敗時對照不換（第 2 輪審查 N1）：指數照樣訂得到，不會被核心當成不認得、整天不再訂
  assert.ok((await adapter.subscribe(TAIEX, 'trade')).ok);
  await adapter.unsubscribe(TAIEX, 'trade');
  fake.indexes = { ...fake.indexes!, infoStatus: 429 };
  const limited = await adapter.instruments();
  assert.ok(!limited.ok && limited.error.code === 'disconnected', '頻率限制不回「超過限制」（那會停掉當天的查詢）');
  fake.indexes = { ...fake.indexes!, infoStatus: 422 };
  const skipped = await adapter.instruments();
  assert.ok(skipped.ok && !skipped.value.instruments.some((i) => i.kind === 'index'), '422 只跳過指數，不卡住股票（第 2 輪審查 N3）');
  assert.equal(skipped.value.instruments.length, 12);
  const { infoStatus: _drop, ...rest } = fake.indexes!;
  fake.indexes = rest;
  const list = await adapter.instruments();
  assert.ok(list.ok && list.value.instruments.some((i) => i.instrument === TAIEX));
});

test('換日後商品資料還是前一天的（shioaji 一直登入著）：今天的指數推播照送，日期照轉接器的時鐘比（第 2 輪審查 N2）', async (t) => {
  const { fake, adapter, received, reference } = await setup(t);
  fake.indexes = { contracts: [], info: { IX0001: { ...infoOf('IX0001', 'TSE', reference / 100), update_date: '2020/01/02' } } };
  adapter.start();
  assert.ok((await adapter.instruments()).ok);
  assert.ok((await adapter.subscribe(TAIEX, 'trade')).ok);
  await until(() => received.some((d) => d.type === 'sourceStatus' && d.state === 'connected'));
  fake.send('quote_idx', { code: 'IX0001', exchange: 'TSE', Date: DAY, Time: '10:00:05', Close: '23456.78' });
  await until(() => received.some((d) => d.type === 'trade'));
  assert.equal(adapter.warnings.get('index.other-day'), undefined);
});

test('訂閱：指數只有成交（liveKinds），訂的是 Quote（不是 Tick），五檔不送出去、回 notSupported；quote_idx 換成加權的成交（價格是 Close，量是 Volume、累計量 VolSum（張）、累計成交金額 AmountSum（元），2026-12-17 核對）；tick_stk、bidask_stk 代號是指數的不收、別天的不送；shioaji 重啟後照樣用 Quote 重送；退訂之後 liveIndexes 歸零', async (t) => {
  const { fake, adapter, received } = await setup(t);
  assert.deepEqual(adapter.liveKinds!(TAIEX), ['trade']);
  assert.deepEqual(adapter.liveKinds!(TPEX_INDEX), ['trade']);
  assert.equal(adapter.liveKinds!(STOCK), undefined);
  adapter.start();
  assert.ok((await adapter.instruments()).ok);
  const book = await adapter.subscribe(TAIEX, 'book');
  assert.ok(!book.ok && book.error.code === 'notSupported');
  assert.ok((await adapter.subscribe(TAIEX, 'trade')).ok);
  assert.deepEqual([...fake.indexSubscribed], ['IX0001|quote'], '只訂 Quote');
  assert.deepEqual([...adapter.liveIndexes], ['IX0001']);
  await until(() => received.some((d) => d.type === 'sourceStatus' && d.state === 'connected'));
  fake.send('tick_stk', { code: 'IX0001', exchange: 'TSE', date: DAY, time: '10:00:04', close: '1', volume: 3, total_volume: 120, total_amount: '1', tick_type: 0, simtrade: false, intraday_odd: false });
  fake.send('bidask_stk', { code: 'IX0001', exchange: 'TSE', date: DAY, time: '10:00:04', bid_price: ['1'], bid_volume: [1], ask_price: ['2'], ask_volume: [1], simtrade: false, intraday_odd: false });
  fake.send('quote_idx', { code: 'IX0001', exchange: 'TSE', Date: DAY.replaceAll('-', '/'), Time: '10:00:05.123', Close: '23456.78', Open: '23400', High: '23500', Low: '23390.5', Reference: '23350', Volume: 3, VolSum: 120, Amount: '1', AmountSum: '2' });
  fake.send('quote_idx', { code: 'IX0001', exchange: 'TSE', Date: DAY, Time: 'x', Close: '23456.79' });
  fake.send('quote_idx', { code: 'IX0001', exchange: 'TSE', Date: '2020/01/02', Time: '10:00:06', Close: '23456.80' });
  fake.send('quote_idx', { code: 'IX0001', exchange: 'TSE', Date: DAY, Time: '10:00:10', Close: '23457.01' });
  await until(() => received.filter((d) => d.type === 'trade').length >= 2);
  await new Promise((r) => setTimeout(r, 50));
  const trades = received.filter((d): d is Trade => d.type === 'trade');
  assert.deepEqual(
    trades.map((tr) => ({ instrument: tr.instrument, ts: tr.ts, price: tr.price, size: tr.size, cumVolume: tr.cumVolume, cumTurnover: tr.cumTurnover, trial: tr.trial })),
    [
      { instrument: TAIEX, ts: at('10:00:05.123'), price: 2345678, size: 3, cumVolume: 120, cumTurnover: 2, trial: undefined },
      { instrument: TAIEX, ts: at('10:00:10'), price: 2345701, size: 0, cumVolume: undefined, cumTurnover: undefined, trial: undefined },
    ],
    'tick_stk 不收；時間看不懂的那一筆不送',
  );
  assert.equal(adapter.warnings.get('time.invalid'), 1);
  assert.equal(adapter.warnings.get('index.other-day'), 1, '別天的不送');
  assert.ok(trades.every((tr) => isOnTick(tickRule('tw-index'), tr.price)));
  assert.equal(received.filter((d): d is Book => d.type === 'book').length, 0, '指數的五檔不收');
  // shioaji 重啟（忘掉訂閱）：轉接器重連後照樣用 Quote 重送指數的訂閱
  fake.restart();
  assert.equal(fake.indexSubscribed.size, 0);
  await until(() => fake.indexSubscribed.has('IX0001|quote'), 10_000);
  assert.deepEqual([...fake.indexSubscribed], ['IX0001|quote']);
  await adapter.unsubscribe(TAIEX, 'book');
  await adapter.unsubscribe(TAIEX, 'trade');
  assert.equal(fake.indexSubscribed.size, 0);
  const quotes = (path: string) => fake.requests.filter((r) => r.path === path).length;
  assert.deepEqual([quotes('/api/v1/stream/subscribe'), quotes('/api/v1/stream/unsubscribe')], [2, 1], '五檔的訂閱與退訂都沒有送出去（訂閱多的那一次是重連後重送）');
  assert.equal(adapter.liveIndexes.size, 0);
});

test('快照：指數另外一批（IND）、換成加權的標準代號；指數那一批出錯只記警告、股票照回；只問指數又出錯或一列都沒有就回錯誤', async (t) => {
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
  // 只問指數、來源回 0 列：也回錯誤，不回空的（空的會被當成流量用完；第 1 輪審查第 6 點）
  const { snapshotsStatus: _drop, ...rest } = fake.indexes!;
  fake.indexes = { ...rest, snapshots: [] };
  const none = await adapter.snapshots([TAIEX]);
  assert.ok(!none.ok && none.error.code === 'disconnected');
});
