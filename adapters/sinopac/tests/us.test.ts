// 美股的換算（docs/tasks/us-stocks.md 第 2 段）：時間當 UTC、哪些成交算價格、快照怎麼拆成最新價與正規盤的收盤、參考價。
// 價格與量都是自編的。2026-12 是冬令：美東＝UTC−5。2026-12-02 是星期三；12-24（四）提早收盤，12-25 休市。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMarketDays, marketDays } from '@istock/sdk';
import type { TradingDay } from '@istock/sdk';
import { countsAsPrice, readUsRow, toUsBook, toUsInstrument, toUsSnapshot, toUsTrade, usReference, usTime } from '../src/us.ts';
import type { WireUsSnapshot, WireUsTick } from '../src/us.ts';
import { isAllowed, US_CODE } from '../src/wire.ts';
import type { Warning } from '../src/wire.ts';

const days = () => marketDays('US');
const ID = 'US:SPY';
/** 美東的時刻 → epoch 微秒（自己用 -05:00 算，不經過要測的程式）。 */
const et = (text: string) => Date.parse(`${text}-05:00`) * 1000;
const codes = (w: Warning[]) => w.map((x) => x.code);

test('時間：epoch 微秒的數字、帶時區的 ISO、沒寫時區的當成 UTC；其他的看不懂', () => {
  const ts = Date.UTC(2026, 11, 2, 14, 30, 1) * 1000 + 250_123;
  assert.equal(usTime(ts), ts);
  assert.equal(usTime('2026-12-02T14:30:01.250123Z'), ts);
  assert.equal(usTime('2026-12-02T14:30:01.250123+00:00'), ts);
  assert.equal(usTime('2026-12-02T09:30:01.250123-05:00'), ts);
  assert.equal(usTime('2026-12-02 14:30:01.250123'), ts, '沒寫時區的是 UTC，不是台北');
  for (const bad of [ts / 1000, ts * 1000, '601.25', '', null, undefined, '2026-12-02T14:30:01+0500', '2026-13-02T14:30:01Z']) assert.equal(usTime(bad), undefined, String(bad));
});

test('代號：照原樣，中間可以有點或減號；路徑走不到別的地方；太長、帶加號的不收', () => {
  for (const code of ['SPY', 'BRK.A', 'ABR-D', 'A']) assert.equal(US_CODE.test(code) && isAllowed('GET', `/api/v1/data/contracts/${code}/info`), true, code);
  for (const code of ['', '..', 'A..B', '.A', 'A.', '-A', 'A/B', 'A%2FB', 'AAC+', 'A B', 'A.-B', 'A'.repeat(21)]) assert.equal(US_CODE.test(code), false, code);
  for (const path of ['..', '../orders', 'A..B', '%2e%2e']) assert.equal(isAllowed('GET', `/api/v1/data/contracts/${path}/info`), false, path);
});

const tick = (at: string, session: string, more: Partial<WireUsTick> = {}): WireUsTick => ({
  code: 'SPY', exchange_datetime: et(at), price: '601.25', volume: 100, total_volume: 5_000, total_amount: '3006250.4', tick_type: 1, odd_lot: false, updates_last: session === 'Regular', trade_cond: session === 'Regular' ? 0 : 20, ext_trade_cond: session === 'Regular' ? 0 : 2000, session, ...more,
});
const LATER = et('2026-12-31T00:00:00');
const trade = (t: WireUsTick, now = LATER, d = days()) => { const w: Warning[] = []; const got = toUsTrade(t, ID, d, now, w); return got ?? codes(w); };

test('成交：價格 4 位小數、量是股、累計量與金額；標上時段，收盤之後幾秒才到的那一筆照樣是正規盤的', () => {
  assert.deepEqual(trade(tick('2026-12-02T16:00:03', 'Regular')), {
    type: 'trade', v: 0, source: 'sinopac', ts: et('2026-12-02T16:00:03'), instrument: ID, price: 6_012_500, size: 100, side: 'buy', marketSession: 'regular', cumVolume: 5_000, cumTurnover: 3_006_250,
  });
  const got = (t: WireUsTick) => { const x = trade(t); assert.ok(!Array.isArray(x)); return [x.marketSession, x.price, x.side, x.cumVolume, x.cumTurnover]; };
  assert.deepEqual(got(tick('2026-12-02T05:00:00', 'PreMarket', { price: '601.123456', tick_type: 2, total_volume: null, total_amount: null })), ['pre', 6_011_235, 'sell', undefined, undefined], '6 位小數四捨五入，不警告');
  assert.deepEqual(got(tick('2026-12-02T17:00:00', 'AfterHours', { tick_type: 0 }))[0], 'post');
  assert.deepEqual(got(tick('2026-12-01T21:00:00', 'Overnight'))[0], 'overnight');
  assert.deepEqual(got(tick('2026-12-02T05:00:00', 'Unknown'))[0], undefined, '來源不知道的照時間');
  const regular = tick('2026-12-02T10:00:00', 'Unknown', { updates_last: false });
  assert.deepEqual(trade(regular), ['us.not-price'], '時段不知道、時間在正規盤：照正規盤的規則');
  for (const at of ['16:10:00', '16:20:00', '19:00:00']) assert.deepEqual(trade(tick(`2026-12-02T${at}`, 'Regular', { updates_last: false })), ['us.not-price'], `${at} 才補報的正規盤成交，不當成盤後的價`);
});

test('成交的時間：比現在晚超過 10 分鐘的、看不懂的、不在任何一段裡的、隔天休市那一晚的不送；沒有價格的不送', () => {
  const at = '2026-12-02T10:00:00';
  assert.ok(!Array.isArray(trade(tick(at, 'Regular'), et('2026-12-02T09:50:00'))));
  assert.deepEqual(trade(tick(at, 'Regular'), et('2026-12-02T09:49:59')), ['us.time-ahead']);
  assert.deepEqual(trade(tick(at, 'Regular', { exchange_datetime: 'x' })), ['us.time-invalid']);
  assert.deepEqual(trade(tick('2026-12-02T20:30:00', 'Overnight')), ['us.off-session'], '20:05～21:00 沒有盤');
  assert.deepEqual(trade(tick('2026-12-24T21:30:00', 'Overnight')), ['us.off-session'], '12-25 休市，前一晚沒有夜盤');
  assert.deepEqual(trade(tick('2026-12-25T10:00:00', 'Regular')), ['us.off-session'], '休市日白天來源照樣推來的');
  const closed = createMarketDays('US', (d: TradingDay) => d !== '2026-12-03' && days().isOpen(d));
  assert.deepEqual(trade(tick('2026-12-02T21:30:00', 'Overnight'), LATER, closed), ['us.off-session'], '使用者標的臨時休市也是');
  assert.ok(!Array.isArray(trade(tick('2026-12-02T21:30:00', 'Overnight'))));
  assert.deepEqual(trade(tick(at, 'Regular', { price: '0' })), ['us.no-price']);
  assert.deepEqual(trade(tick(at, 'Regular', { price: null })), ['us.no-price']);
});

test('算不算價格：正規盤只看 updates_last；盤外每一筆都標不更新，改看零股與成交條件（官方文件〈Condition codes〉）', () => {
  const says = (extended: boolean, more: Partial<WireUsTick>) => countsAsPrice(tick('2026-12-02T10:00:00', extended ? 'PreMarket' : 'Regular', more), extended);
  assert.equal(says(false, {}), true);
  assert.equal(says(false, { updates_last: false }), false);
  assert.equal(says(false, { odd_lot: true }), false);
  assert.equal(says(false, { updates_last: true, trade_cond: 12 }), true, '16:01:30 以前的晚報來源說會更新');
  // 盤外
  for (const cond of [0, 1, 2, 4, 5, 6, 11, 15, 19, 20, 21, 24, 25, 49, 53, 54]) assert.equal(says(true, { trade_cond: cond }), true, `條件 ${cond}`);
  for (const cond of [3, 7, 8, 9, 10, 12, 13, 14, 16, 17, 18, 22, 23, 26, 27, 28, 52, 55, 56, 57, 99]) assert.equal(says(true, { trade_cond: cond }), false, `條件 ${cond}`);
  assert.equal(says(true, { odd_lot: true }), false);
  // 文件的例子：62027 是盤外的零股、2016 是收盤後補報的；第 4 層與第 2 層
  for (const layers of [62027, 2027, 2016, 2009, 2008, 2013, 2017, 2022, 2023, 522000, 552000]) assert.equal(says(true, { ext_trade_cond: layers }), false, `四層 ${layers}`);
  for (const layers of [0, 2000, 62000, 2021, 12000, 52000000]) assert.equal(says(true, { ext_trade_cond: layers }), true, `四層 ${layers}`);
  assert.equal(says(true, { trade_cond: null, ext_trade_cond: null }), true);
});

test('買賣價：最佳一檔；價格是 0 或沒有的那一邊是空的；時間不對的不送', () => {
  const quote = { code: 'SPY', exchange_datetime: et('2026-12-02T10:00:00'), bid_price: ['601.24'], bid_volume: [300], ask_price: ['0'], ask_volume: [0] };
  assert.deepEqual(toUsBook(quote, ID, LATER, []), { type: 'book', v: 0, source: 'sinopac', ts: et('2026-12-02T10:00:00'), instrument: ID, bids: [{ price: 6_012_400, size: 300 }], asks: [] });
  assert.deepEqual(toUsBook({ ...quote, bid_price: [], bid_volume: [], ask_price: ['601.26'], ask_volume: [200] }, ID, LATER, [])?.asks, [{ price: 6_012_600, size: 200 }]);
  assert.deepEqual(toUsBook({ ...quote, bid_volume: [0] }, ID, LATER, [])?.bids, [], '有價格、量是 0：沒有掛單');
  const w: Warning[] = [];
  assert.equal(toUsBook(quote, ID, et('2026-12-02T09:00:00'), w), undefined);
  assert.equal(toUsBook({ ...quote, exchange_datetime: 1 }, ID, LATER, w), undefined);
  assert.deepEqual(codes(w), ['us.time-ahead', 'us.time-invalid']);
});

const snap = (at: string, session: string, more: Partial<WireUsSnapshot> = {}): WireUsSnapshot => ({
  region: 'US', security_type: 'STK', ts: et(at) * 1000, trade_date: at.slice(0, 10), session, code: 'SPY', open: 598, high: 603, low: 597, close: 602, change_price: 2, total_volume: 1_000, total_amount: 601_000.6,
  buy_price: 601.9, buy_volume: 200, sell_price: 602.1, sell_volume: 100, ext_close: null, ...more,
});
/** 盤前與夜盤：開高低是 0，close 是前一天的收盤。 */
const early = { open: 0, high: 0, low: 0, close: 600, change_price: 0, ext_close: 604 };
const convert = (s: WireUsSnapshot, reference?: { tradingDay: string; price: number }, d = days()) => {
  const w: Warning[] = [];
  const got = toUsSnapshot(s, ID, d, reference, w);
  return got ? [got.tradingDay, got.referencePrice, got.last, got.regularLast, got.open, got.high, got.low].map((v) => (typeof v === 'number' ? v / 10_000 : v)) : codes(w);
};

test('快照：正規盤的收盤只進 regularLast；盤後的最新價是盤外的；盤前與夜盤沒有開高低與正規盤的價', () => {
  assert.deepEqual(toUsSnapshot(snap('2026-12-02T10:00:00', 'Regular'), ID, days(), undefined, []), {
    type: 'snapshot', v: 0, source: 'sinopac', ts: et('2026-12-02T10:00:00'), instrument: ID, tradingDay: '2026-12-02', referencePrice: 6_000_000, volume: 1_000, last: 6_020_000, open: 5_980_000, high: 6_030_000, low: 5_970_000,
    regularLast: 6_020_000, bidPrice: 6_019_000, askPrice: 6_021_000, bidSize: 200, askSize: 100, turnover: 601_001,
  });
  assert.deepEqual(convert(snap('2026-12-02T17:00:00', 'AfterHours', { ext_close: 605 })), ['2026-12-02', 600, 605, 602, 598, 603, 597]);
  assert.deepEqual(convert(snap('2026-12-02T17:00:00', 'AfterHours')), ['2026-12-02', 600, 602, 602, 598, 603, 597], '盤後還沒有成交');
  assert.deepEqual(convert(snap('2026-12-02T05:00:00', 'PreMarket', early)), ['2026-12-02', 600, 604, undefined, undefined, undefined, undefined]);
  assert.deepEqual(convert(snap('2026-12-02T10:00:00', 'Regular', { ext_close: 604 })).slice(2, 4), [602, 602], '正規盤裡帶著盤前最後的價：不用');
  // 帶著前一天的開高低（待核對會不會）：盤前與夜盤照樣拿掉
  assert.deepEqual(convert(snap('2026-12-02T05:00:00', 'PreMarket', { ext_close: 604 })), ['2026-12-02', 602, 604, undefined, undefined, undefined, undefined]);
  assert.deepEqual(convert(snap('2026-12-01T22:00:00', 'Overnight', { ...early, ext_close: null })), ['2026-12-02', 600, undefined, undefined, undefined, undefined, undefined], '夜盤算隔天的；還沒成交沒有最新價');
  assert.deepEqual(convert(snap('2026-12-02T09:30:00', 'Regular', early)), ['2026-12-02', 600, 604, undefined, undefined, undefined, undefined], '開盤了還沒成交');
  assert.deepEqual(convert(snap('2026-12-02T17:00:00', 'AfterHours', { ...early, ext_close: 604 })), ['2026-12-02', 600, 604, undefined, undefined, undefined, undefined], '正規盤整天沒成交：不把前一天的收盤當今天的');
  // 沒有買賣價的（來源回 null）不放
  const quiet = toUsSnapshot(snap('2026-12-02T10:00:00', 'Regular', { buy_price: null, buy_volume: null, sell_price: 0, sell_volume: 0, total_amount: 0 }), ID, days(), undefined, [])!;
  assert.deepEqual(['bidPrice', 'bidSize', 'askPrice', 'askSize', 'turnover'].filter((k) => k in quiet), []);
});

test('快照的參考價：知道那一天的就用（分割那天和 close 減漲跌不一樣），別天的不用；兩邊都沒有就不放', () => {
  const row = snap('2026-12-02T10:00:00', 'Regular');
  assert.equal(convert(row, { tradingDay: '2026-12-02', price: 1_500_000 })[1], 150);
  assert.equal(convert(row, { tradingDay: '2026-12-01', price: 1_500_000 })[1], 600);
  assert.deepEqual(convert({ ...row, change_price: NaN }), ['us.snapshot-no-reference']);
  assert.equal(convert({ ...row, close: 602.1, change_price: 0.3 })[1], 601.8, '小數相減的誤差不算');
});

test('休市前一晚的快照不送：不能當成前一個交易日的；兩段中間照來源寫的交易日', () => {
  assert.deepEqual(convert(snap('2026-12-24T21:30:00', 'Overnight', { trade_date: '2026-12-25', ...early })), ['us.snapshot-off-session']);
  assert.deepEqual(convert(snap('2026-12-24T21:30:00', 'Overnight', { trade_date: '2026-12-24', ...early })), ['us.snapshot-off-session'], '來源寫成前一個交易日也不行');
  const closed = createMarketDays('US', (d: TradingDay) => d !== '2026-12-03' && days().isOpen(d));
  const night = snap('2026-12-02T22:00:00', 'Overnight', { trade_date: '2026-12-03', ...early });
  assert.equal(convert(night)[0], '2026-12-03');
  assert.deepEqual(convert(night, undefined, closed), ['us.snapshot-off-session'], '使用者標的臨時休市');
  assert.deepEqual(convert(snap('2026-12-24T21:30:00', 'Unknown', { trade_date: '2026-12-25', ...early })), ['us.snapshot-off-session']);
  assert.deepEqual(convert(snap('2026-12-02T20:30:00', 'AfterHours', { ext_close: 605 })), ['2026-12-02', 600, 605, 602, 598, 603, 597], '20:05～21:00');
  assert.deepEqual(convert(snap('2026-12-02T10:00:00', 'Regular', { ts: 1 })), ['us.time-invalid']);
});

test('來源 20:00 已經換日、或那一天還沒有成交的快照：開高低是 0、時間停在前一天，照寫的交易日算，剛收的盤不能當成今天的前收', () => {
  const read = (s: WireUsSnapshot) => readUsRow(s, days(), []);
  const info = { code: 'SPY', exchange: 'NYSE', reference: 600, reference_date: '2026-12-01' };
  const says = (s: WireUsSnapshot, today: TradingDay, more = {}) => { const x = usReference({ ...info, ...more }, read(s), days(), today); return x && [x.price / 10_000, x.final]; };
  for (const at of ['2026-12-02T19:59:50', '2026-12-02T20:30:00']) {
    const rolled = snap(at, 'AfterHours', { ...early, trade_date: '2026-12-03', close: 602 });
    assert.deepEqual([read(rolled)?.tradingDay, read(rolled)?.previousClose], ['2026-12-03', 6_020_000]);
    assert.deepEqual(says(rolled, '2026-12-02'), [600, true], '今天的參考價還是昨天的收盤');
    assert.deepEqual(toUsSnapshot(rolled, ID, days(), undefined, []), { type: 'snapshot', v: 0, source: 'sinopac', ts: et(at), instrument: ID, tradingDay: '2026-12-03', referencePrice: 6_020_000, volume: 0 }, '前一天的量、盤外價、買賣價不帶');
    // 21:00 換日之後，同一份就是新的一天的前收
    assert.deepEqual(says(rolled, '2026-12-03'), [602, false]);
  }
  // 開高低還在的是剛收的那一天的，交易日寫得早也一樣
  assert.deepEqual(convert(snap('2026-12-02T19:59:50', 'AfterHours', { trade_date: '2026-12-03', ext_close: 605 })), ['2026-12-02', 600, 605, 602, 598, 603, 597]);
  assert.deepEqual(convert(snap('2026-12-02T10:00:00', 'Regular', { ...early, trade_date: '2026-12-02' }))[0], '2026-12-02', '同一天、還沒開的照舊');
  // 寫的那一天休市：不屬於我們的任何一天
  assert.deepEqual(convert(snap('2026-12-24T16:30:00', 'AfterHours', { ...early, trade_date: '2026-12-25' })), ['us.snapshot-off-session']);
});

test('參考價：配息日還是前一個交易日的收盤，分割用來源的；商品檔還沒換時先給前收，不算來源給的', () => {
  const today = '2026-12-02';
  const row = (s: WireUsSnapshot) => readUsRow(s, days(), [])!;
  const closed = row(snap('2026-12-01T17:00:00', 'AfterHours', { close: 600 }));
  const info = (reference: number | null, reference_date: string | null) => ({ code: 'SPY', exchange: 'NYSE', reference, reference_date });
  const says = (i: ReturnType<typeof info>, r: typeof closed | null = closed) => { const x = usReference(i, r ?? undefined, days(), today); return x && [x.price / 10_000, x.final]; };
  assert.deepEqual(says(info(598.2, '2026-12-01')), [600, true], '差 0.3%：配息，用收盤');
  assert.deepEqual(says(info(300, '2026-12-01')), [300, true], '一股拆兩股');
  assert.deepEqual(says(info(6000, '2026-12-01')), [6000, true], '十股併一股');
  assert.deepEqual(says(info(null, '2026-12-01')), [600, true], '來源沒有調整後的價格');
  assert.deepEqual(says(info(590, '2026-11-30')), [600, false], '商品檔還是前一天的');
  assert.deepEqual(says(info(590, null)), [600, false]);
  assert.deepEqual(says(info(590, '2026-12-01'), null), [590, true], '沒有快照：只剩來源的');
  assert.equal(says(info(590, '2026-11-30'), null), undefined);
  // 快照已經是今天的：盤前的 close 是前收；開盤後用漲跌推
  assert.deepEqual(says(info(1, null), row(snap('2026-12-02T05:00:00', 'PreMarket', early))), [600, false]);
  assert.deepEqual(says(info(1, null), row(snap('2026-12-02T10:00:00', 'Regular'))), [600, false]);
  // 快照已經是下一個交易日的（剛好跨過換日）：不拿來推今天的
  assert.equal(says(info(1, null), row(snap('2026-12-02T21:30:00', 'Overnight', early))), undefined);
  // 連假：11-25（三）的收盤是 11-27（五）的參考價
  assert.equal(usReference(info(600, '2026-11-25'), undefined, days(), '2026-11-27')?.final, true);
});

test('商品資料：名稱用短名，沒有、或短名就是代號時用全名，都沒有才是代號；ETF 分開；一股一個單位', () => {
  const read = (more: object) => { const i = toUsInstrument({ code: 'SPY', exchange: 'NYSE', ...more }, ID, 1, []); return [i.name, i.kind, i.lotSize, i.priceDecimals, i.tickRule, i.currency, i.symbol, i.venue]; };
  assert.deepEqual(read({ short_name: 'FAKE ETF', name: 'Fake Fund Trust', instrument_type: 'ETF' }), ['FAKE ETF', 'etf', 1, 4, 'us-stock', 'USD', 'SPY', 'US']);
  assert.deepEqual(read({ short_name: null, name: 'Fake Fund Trust', instrument_type: 'CS' }).slice(0, 2), ['Fake Fund Trust', 'stock']);
  assert.equal(read({ short_name: 'SPY', name: 'Fake Fund Trust' })[0], 'Fake Fund Trust');
  assert.deepEqual(read({}).slice(0, 2), ['SPY', 'stock']);
});
