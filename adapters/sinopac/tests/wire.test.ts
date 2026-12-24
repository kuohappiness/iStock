// 6-1 寫死的換算例子：文字價格 "48.35" → 4835、整股的張 → 股、時間文字 → epoch 微秒、歷史 K 標在結束的時間 → 開始。
// 預期值都是手算的字面值（台北時間 2026-12-01 09:00:00 是 1796086800000000，草案 1.5）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAllowed, toBars, toBook, toIndexTrade, toInstrument, toSnapshot, toTrade, wirePrice, wireTime } from '../src/wire.ts';
import type { Warning, WireBidAsk, WireQuoteIdx, WireSnapshot, WireTick } from '../src/wire.ts';

const NINE = 1796086800000000;

test('6-1 時間文字換成 epoch 微秒：小數的位數不固定、日期與時間之間是空白或 T', () => {
  assert.equal(wireTime('2026-12-01 09:00:00'), NINE);
  assert.equal(wireTime('2026-12-01T09:00:00'), NINE);
  assert.equal(wireTime('2026-12-01 09:00:00.5'), NINE + 500_000);
  assert.equal(wireTime('2026-12-01 09:00:00.123456'), NINE + 123_456);
  assert.equal(wireTime('2026-12-01 09:00:00.1234567'), NINE + 123_456, '超過微秒的捨去');
  assert.equal(wireTime('2026-12-01 9:00'), undefined);
  assert.equal(wireTime('not a time'), undefined);
});

test('6-1 價格：文字 "48.35" 與數字 48.35 都是 4835；不在升降單位上的記警告（代號是自編的，升降單位另外給）；0 是沒有價格', () => {
  const w: Warning[] = [];
  assert.equal(wirePrice('48.35', 'tw-stock', w), 4835);
  assert.equal(wirePrice(48.35, 'tw-stock', w), 4835);
  assert.deepEqual(w, []);
  assert.equal(wirePrice('48.33', 'tw-stock', w), 4833);
  assert.equal(w.length, 1, '48.33 不在 tw-stock 的升降單位上');
  assert.equal(wirePrice(0, 'tw-stock', []), undefined);
  assert.equal(wirePrice('0', 'tw-stock', []), undefined);
});

test('商品資料：00 開頭的是 ETF，其他是股票；升降單位與交易單位照市場規則，來源寫了交易單位就照來源的', () => {
  const info = (code: string, unit?: number) => ({ code, name: '虛構', reference: 48.35, update_date: '2026/12/01', ...(unit === undefined ? {} : { unit }) }) as Parameters<typeof toInstrument>[0];
  const read = (code: string, exchange: 'TSE' | 'OTC', unit?: number) => { const { instrument: i } = toInstrument(info(code, unit), exchange, NINE); return [i.venue, i.kind, i.tickRule, i.lotSize]; };
  assert.deepEqual(read('000012', 'TSE'), ['TWSE', 'etf', 'tw-etf', 1000]);
  assert.deepEqual(read('SIM1', 'OTC', 0), ['TPEX', 'stock', 'tw-stock', 1000]);
  assert.deepEqual(read('SIM1', 'TSE', 100), ['TWSE', 'stock', 'tw-stock', 100]);
});

test('6-1 SSE 的成交：價格是文字、張換成股、日期與時間兩欄合起來；試撮與盤中零股照標', () => {
  const tick: WireTick = { code: '000012', date: '2026-12-01', time: '09:00:01.250000', close: '48.35', volume: 3, total_volume: 120, total_amount: '5802000', tick_type: 1, simtrade: false, intraday_odd: false };
  const w: Warning[] = [];
  assert.deepEqual(toTrade(tick, 'TSE', 1000, 'tw-stock', w), {
    type: 'trade', v: 0, source: 'sinopac', ts: NINE + 1_250_000, instrument: 'TWSE:000012', price: 4835, size: 3000, side: 'buy', cumVolume: 120_000, cumTurnover: 5_802_000,
  });
  const odd = toTrade({ ...tick, volume: 37, total_volume: 500, intraday_odd: true, tick_type: 2 }, 'OTC', 1000, 'tw-stock', w)!;
  assert.deepEqual({ size: odd.size, cum: odd.cumVolume, session: odd.session, side: odd.side, instrument: odd.instrument }, { size: 37, cum: 500, session: 'oddlot', side: 'sell', instrument: 'TPEX:000012' });
  assert.equal(toTrade({ ...tick, simtrade: true }, 'TSE', 1000, 'tw-stock', w)!.trial, true);
  assert.deepEqual(w, []);
});

test('6-1 SSE 的五檔：文字價格、張換成股；量是 0 的那一檔不放；價格是 0、量不是 0 的（試撮的市價單）沒有價格', () => {
  const b: WireBidAsk = { code: '000012', date: '2026-12-01', time: '09:00:01', bid_price: ['48.30', '48.25', '0'], bid_volume: [5, 2, 0], ask_price: ['0', '48.40'], ask_volume: [4, 7], simtrade: true, intraday_odd: false };
  assert.deepEqual(toBook(b, 'TSE', 1000, 'tw-stock', []), {
    type: 'book', v: 0, source: 'sinopac', ts: NINE + 1_000_000, instrument: 'TWSE:000012',
    bids: [{ price: 4830, size: 5000 }, { price: 4825, size: 2000 }], asks: [{ size: 4000 }, { price: 4840, size: 7000 }], trial: true,
  });
});

test('6-1 快照：數字的價格、總量是張；沒有成交的（close 是 0）沒有成交價', () => {
  const s: WireSnapshot = {
    datetime: '2026-12-01 13:30:00.000000', code: '000012', exchange: 'TSE', open: 48, high: 48.5, low: 47.9, close: 48.35, tick_type: 'Buy', change_price: 0.35,
    change_rate: 0.73, change_type: 'Up', average_price: 48.2, volume: 3, total_volume: 1200, amount: 145050, total_amount: 57_840_000, yesterday_volume: 900,
    buy_price: 48.3, buy_volume: 15, sell_price: 48.35, sell_volume: 8, volume_ratio: 1.33,
  };
  assert.deepEqual(toSnapshot(s, '2026-12-01', 4800, 1000, 'tw-stock', []), {
    type: 'snapshot', v: 0, source: 'sinopac', ts: NINE + 4.5 * 3600 * 1_000_000, instrument: 'TWSE:000012', tradingDay: '2026-12-01', referencePrice: 4800,
    volume: 1_200_000, last: 4835, open: 4800, high: 4850, low: 4790, bidPrice: 4830, askPrice: 4835, bidSize: 15_000, askSize: 8_000, turnover: 57_840_000,
  });
  const quiet = toSnapshot({ ...s, close: 0, open: 0, high: 0, low: 0, total_volume: 0, total_amount: 0 }, '2026-12-01', 4800, 1000, 'tw-stock', [])!;
  assert.equal(quiet.last, undefined);
  assert.equal(quiet.volume, 0);
});

test('時間：不帶時區的當成台北時間；帶 +08:00 或 Z 的照它的時區', () => {
  assert.equal(wireTime('2026-12-01 09:00:00'), NINE);
  assert.equal(wireTime('2026-12-01T09:00:00+08:00'), NINE);
  assert.equal(wireTime('2026-12-01T01:00:00Z'), NINE);
  assert.equal(wireTime('不是時間'), undefined);
});

test('6-1 歷史 1 分 K：標在結束的時間（09:01）換成開始（09:00）；張換成股；各欄長度不一樣時整批不用', () => {
  const k = { datetime: ['2026-12-01 09:01:00', '2026-12-01 09:02:00'], Open: [48, 48.35], High: [48.5, 48.4], Low: [47.9, 48.3], Close: [48.35, 48.3], Volume: [12, 3], Amount: [580_000, 145_000] };
  const bars = toBars('TWSE:000012', 'tw-stock', k, 1000, () => '2026-12-01', []);
  assert.deepEqual(bars.map((b) => [b.start, b.open, b.high, b.low, b.close, b.volume, b.turnover, b.final]), [
    [NINE, 4800, 4850, 4790, 4835, 12_000, 580_000, true],
    [NINE + 60_000_000, 4835, 4840, 4830, 4830, 3_000, 145_000, true],
  ]);
  const w: Warning[] = [];
  assert.deepEqual(toBars('TWSE:000012', 'tw-stock', { ...k, Close: [48.35] }, 1000, () => '2026-12-01', w), []);
  assert.equal(w[0]?.code, 'kbars.shape');
});

test('6-2 允許清單：行情、商品資料與用量；下單、上傳應用程式、AI 代理的路徑都不在裡面', () => {
  assert.equal(isAllowed('POST', '/api/v1/data/snapshots'), true);
  assert.equal(isAllowed('GET', '/api/v1/data/snapshots'), false, '方法也要對');
  assert.equal(isAllowed('GET', '/api/v1/data/contracts/000012/info'), true, '一檔的商品資料');
  assert.equal(isAllowed('GET', '/api/v1/data/contracts/00../info'), false, '代號只能是英數字');
  assert.equal(isAllowed('GET', '/api/v1/data/contracts/000012/info/x'), false);
  for (const path of ['/api/v1/order/place_order', '/api/v1/apps/dash', '/api/v1/agent/harness', '/api/v1/auth/login', '/api/v1/portfolio/account_balance']) {
    assert.equal(isAllowed('POST', path) || isAllowed('GET', path), false, path);
  }
  // 8-1：只能列出上傳的網頁程式，不能上傳（POST）。
  assert.equal(isAllowed('GET', '/api/v1/apps'), true);
  assert.equal(isAllowed('POST', '/api/v1/apps'), false);
  assert.equal(isAllowed('GET', '/api/v1/datastore/status'), true);
  assert.equal(isAllowed('POST', '/api/v1/datastore/status'), false);
});

// ── 指數的推播（大盤指數第 3 段）：量與成交金額的單位還沒核對時不帶；核對後填倍數，量與金額各自換成股、元 ──
const IDX = { code: 'IX0001', Date: '2026/12/01', Time: '09:00:05.000000', Close: '12345.67', Volume: 12, VolSum: 3456, Amount: '7.89', AmountSum: '1234.5' };

test('指數推播（預設的倍數，2026-12-17 核對：量是張、和 lotSize 1 一樣不換，成交金額是元）：帶這一筆的量、累計量與累計成交金額', () => {
  const warnings: Warning[] = [];
  const t = toIndexTrade(IDX, 'SIM:IX0001', warnings)!;
  assert.deepEqual(warnings, []);
  assert.equal(t.ts, NINE + 5_000_000);
  assert.equal(t.price, 1234567);
  assert.deepEqual([t.size, t.cumVolume, t.cumTurnover], [12, 3456, 1235]);
  // 沒填倍數就不帶（只帶價格）。
  const bare = toIndexTrade(IDX, 'SIM:IX0001', [], {})!;
  assert.deepEqual([bare.size, bare.cumVolume, bare.cumTurnover], [0, undefined, undefined]);
});

test('指數推播：給了倍數就換：量（張 → 股是 1000）、成交金額（百萬元 → 元是 1e6）；文字與數字都收', () => {
  const t = toIndexTrade(IDX, 'SIM:IX0001', [], { volume: 1000, amount: 1_000_000 })!;
  assert.equal(t.size, 12_000);
  assert.equal(t.cumVolume, 3_456_000);
  assert.equal(t.cumTurnover, 1_234_500_000);
  const n = toIndexTrade({ ...IDX, Amount: 7.89, AmountSum: 1234.5, Volume: '12', VolSum: '3456' }, 'SIM:IX0001', [], { volume: 1, amount: 1 })!;
  assert.equal(n.size, 12);
  assert.equal(n.cumVolume, 3456);
  assert.equal(n.cumTurnover, 1235, '元四捨五入');
});

test('指數推播：只核對了成交金額時量照樣不帶；欄位沒有、看不懂、負的不帶並記警告，價格照送', () => {
  const only = toIndexTrade(IDX, 'SIM:IX0001', [], { amount: 1 })!;
  assert.equal(only.size, 0);
  assert.equal(only.cumVolume, undefined);
  assert.equal(only.cumTurnover, 1235);
  for (const bad of [{ AmountSum: undefined, VolSum: undefined, Volume: undefined }, { AmountSum: 'x', VolSum: 'y', Volume: null }, { AmountSum: '-1', VolSum: -3, Volume: -1 }]) {
    const warnings: Warning[] = [];
    const t = toIndexTrade({ ...IDX, ...bad } as unknown as WireQuoteIdx, 'SIM:IX0001', warnings, { volume: 1000, amount: 1 })!;
    assert.equal(t.price, 1234567, JSON.stringify(bad));
    assert.equal(t.size, 0);
    assert.equal(t.cumVolume, undefined);
    assert.equal(t.cumTurnover, undefined);
    assert.deepEqual(warnings.map((w) => w.code), ['index.volume-invalid', 'index.amount-invalid'], JSON.stringify(bad));
  }
});
