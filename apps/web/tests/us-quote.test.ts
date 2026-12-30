// 有盤外時段的市場（美股第 3 段）的報價：漲跌和誰比、現在是哪一段、沒有漲跌停。預期值都是寫死的。
// 2026-12-15（二）：夜盤前一晚 21:00 開始、盤前 04:00、正規盤 09:30～16:00、盤後到 20:00（美東）。
import '../../server/src/markets.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localTextToMicros, quoteChange, stockPrices } from '@istock/sdk';
import type { InstrumentId, MarketDayInfo, Snapshot, Trade } from '@istock/sdk';
import { TradingDays } from '../src/data/days.ts';
import { applySnapshot, applyTrade, emptyQuote, toQuote } from '../src/data/state.ts';
import type { QuoteState } from '../src/data/state.ts';

const SPY = 'US:SPY' as InstrumentId;
const DAY = '2026-12-15';
const at = (text: string) => localTextToMicros(text, 'US');
const INFO = { symbol: 'SPY', name: 'Sample 500 ETF', priceDecimals: 4, kind: 'stock', tickRule: 'us-stock' };
const snapshot = (text: string, last: number | undefined, regularLast?: number, tradingDay = DAY): Snapshot =>
  ({ type: 'snapshot', v: 0, source: 'core', instrument: SPY, ts: at(text), tradingDay, referencePrice: 6_000_000, volume: 1, ...(last === undefined ? {} : { last }), ...(regularLast === undefined ? {} : { regularLast }) });
const trade = (text: string, price: number, marketSession?: string): Trade =>
  ({ type: 'trade', v: 0, source: 'sinopac', instrument: SPY, ts: at(text), price, size: 1, side: 'buy', ...(marketSession ? { marketSession } : {}) });
const view = (q: QuoteState, now = '') => toQuote(q, INFO, true, false, undefined, now);
/** 漲跌和誰比：盤後的（after 有名稱）還是參考價。 */
const after = (q: QuoteState) => view(q).outside!.after;

test('盤後第一筆起和當天正規盤的收盤比；換日之後同一個價格算出來的漲跌不變', () => {
  const q = emptyQuote(SPY);
  applySnapshot(q, snapshot('2026-12-15T15:59:59', 6_060_000, 6_060_000));
  assert.equal(quoteChange(view(q))!.pct.toFixed(2), '1.00');
  // 收盤那一筆在 16:00 過幾秒才到：還是正規盤的漲跌，不是 0
  applySnapshot(q, snapshot('2026-12-15T16:00:03', 6_066_000, 6_066_000));
  assert.deepEqual([after(q), quoteChange(view(q))!.diff], [undefined, 66_000]);
  applySnapshot(q, snapshot('2026-12-15T16:00:10', 6_069_033, 6_066_000));
  assert.deepEqual([after(q), quoteChange(view(q))!.diff, quoteChange(view(q))!.pct.toFixed(2)], ['盤後', 3_033, '0.05']);
  // 剛好回到收盤價：還是盤後的（漲跌 0），不跳回當天的漲跌
  applySnapshot(q, snapshot('2026-12-15T16:20:00', 6_066_000, 6_066_000));
  assert.deepEqual([after(q), quoteChange(view(q))!.diff], ['盤後', 0]);
  applySnapshot(q, snapshot('2026-12-15T19:00:00', 6_069_033, 6_066_000));
  const evening = quoteChange(view(q))!;
  // 換日：參考價變成剛才的收盤，前一天的記號不留
  applySnapshot(q, { ...snapshot('2026-12-15T21:00:01', 6_069_033, undefined, '2026-12-16'), referencePrice: 6_066_000 });
  assert.equal(after(q), undefined);
  assert.deepEqual(quoteChange(view(q)), evening);
});

test('正規盤中：盤前標的成交晚一點才到，和正規盤的第一筆價格不同，也不算盤後的', () => {
  const q = emptyQuote(SPY);
  applySnapshot(q, snapshot('2026-12-15T09:30:01', 6_010_000, 6_020_000));
  assert.deepEqual([after(q), quoteChange(view(q))!.diff], [undefined, 10_000]);
  applyTrade(q, trade('2026-12-15T09:30:02', 6_011_000, 'pre'), DAY);
  assert.deepEqual([after(q), view(q).outside!.regularLast], [undefined, 6_020_000]);
  // 逐筆：盤後的第一筆價格剛好等於收盤價，也是盤後的
  applyTrade(q, trade('2026-12-15T15:59:58', 6_030_000), DAY);
  applyTrade(q, trade('2026-12-15T16:00:02', 6_031_000, 'regular'), DAY);
  assert.deepEqual([after(q), view(q).outside!.regularLast], [undefined, 6_031_000]);
  applyTrade(q, trade('2026-12-15T16:00:09', 6_031_000, 'post'), DAY);
  assert.deepEqual([after(q), quoteChange(view(q))!.diff], ['盤後', 0]);
  // 夜盤的第一筆：新的一天，記號不留
  applyTrade(q, trade('2026-12-15T21:00:03', 6_040_000, 'overnight'), '2026-12-16');
  assert.deepEqual([after(q), view(q).outside!.regularLast], [undefined, undefined]);
});

test('開 App 先畫的那一份之後先到一筆盤後的成交：不當成正規盤的收盤，等快照補齊', () => {
  const q = { ...emptyQuote(SPY), referencePrice: 6_000_000, last: 6_010_000, close: 6_010_000, day: DAY, dataTs: at('2026-12-15T15:00:00'), cached: true };
  applyTrade(q, trade('2026-12-15T17:00:00', 6_050_000, 'post'), DAY);
  assert.deepEqual([view(q).outside!.regularLast, after(q), quoteChange(view(q))!.diff], [undefined, undefined, 50_000]);
  applySnapshot(q, snapshot('2026-12-15T17:00:00', 6_050_000, 6_030_000));
  assert.deepEqual([after(q), quoteChange(view(q))!.diff], ['盤後', 20_000]);
  // 上次存的是昨天盤後的，今天盤前的成交先到：昨天的記號不留
  const old = { ...q, cached: true };
  applyTrade(old, trade('2026-12-16T05:00:00', 6_040_000, 'pre'), '2026-12-16');
  assert.deepEqual([view(old).outside!.regularLast, after(old)], [undefined, undefined]);
});

test('沒有漲跌停：股票漲跌超過 10% 也不標；台股照舊。名稱：美股是英文名', () => {
  const q = emptyQuote(SPY);
  applySnapshot(q, snapshot('2026-12-15T10:00:00', 6_600_000, 6_600_000));
  const us = view(q);
  assert.deepEqual([us.limit, us.limitUp, us.limitDown, us.name], [undefined, undefined, undefined, 'Sample 500 ETF']);
  const tw = toQuote({ ...emptyQuote('SIM:A001'), referencePrice: 10_000, last: 11_000 }, { name: '模擬一號', priceDecimals: 2, kind: 'stock', tickRule: 'tw-stock' }, true, false);
  assert.deepEqual([tw.limit, tw.name, 'outside' in tw], ['up', '模擬一號', false]);
});

test('現在是哪一段：四段的名稱、正規盤是空的、都沒開與臨時休市是「休市」；伺服器還沒說今天是哪一天時不猜', () => {
  const days = new TradingDays();
  assert.equal(days.outsideNow(SPY, at('2026-12-15T10:00:00')), '');
  const tell = (tradingDay: string, from: string) => days.tell({ market: 'us', tradingDay, from: at(from), to: at(`${tradingDay}T20:05:00`), revision: 0 } as MarketDayInfo);
  tell(DAY, '2026-12-14T21:00:00');
  const now = (text: string) => days.outsideNow(SPY, at(text));
  assert.deepEqual(['2026-12-14T21:00:00', '2026-12-15T03:59:59', '2026-12-15T04:00:00', '2026-12-15T09:30:00', '2026-12-15T15:59:59', '2026-12-15T16:00:00', '2026-12-15T19:59:59', '2026-12-15T20:00:00', '2026-12-15T20:59:59'].map(now),
    ['夜盤', '夜盤', '盤前', '', '', '盤後', '盤後', '休市', '休市']);
  // 隔天臨時休市：日曆上夜盤開著，伺服器沒有換日
  assert.equal(now('2026-12-15T21:30:00'), '休市');
  assert.equal(days.outsideNow('SIM:A001', at('2026-12-15T10:00:00')), undefined);
  assert.equal(days.outsideNow('TAIFEX:TXFR1', at('2026-12-15T10:00:00')), undefined);
});

test('個股頁盤外那一行後面的「休市」：四段都沒開才寫，已經寫在前面的不重複', () => {
  const closed = (now: string, regularLast: number | undefined, after: string | undefined) => stockPrices({ last: 615, referencePrice: 600, outside: { now, regularLast, after } }).closed;
  assert.deepEqual([closed('休市', 610, '盤後'), closed('休市', 615, undefined), closed('休市', undefined, undefined), closed('盤後', 610, '盤後'), closed('', 610, undefined)], ['休市', '休市', '', '', '']);
  assert.equal(stockPrices({ last: 615, referencePrice: 600 }).closed, '');
});

test('個股頁的兩種價格', () => {
  const price = (q: Parameters<typeof stockPrices>[0], moved?: number) => {
    const { main, outside } = stockPrices(q, moved === undefined ? undefined : { diff: moved, pct: 1, direction: 'up' });
    return [main.price, main.change?.diff, outside && [outside.label, outside.price, outside.change?.diff]];
  };
  const base = { last: 610, referencePrice: 600 };
  assert.deepEqual(price(base), [610, 10, undefined], '沒有盤外的市場：照舊');
  assert.deepEqual(price({ ...base, outside: { now: '', regularLast: 610, after: undefined } }), [610, 10, undefined], '正規盤中');
  assert.deepEqual(price({ last: 615, referencePrice: 600, outside: { now: '盤後', regularLast: 610, after: '盤後' } }), [610, 10, ['盤後', 615, 5]]);
  assert.deepEqual(price({ ...base, outside: { now: '盤後', regularLast: 610, after: undefined } }), [610, 10, ['盤後', undefined, undefined]], '收盤了、還沒有盤後的成交');
  assert.deepEqual(price({ last: 615, referencePrice: 600, outside: { now: '休市', regularLast: 610, after: '盤後' } }), [610, 10, ['盤後', 615, 5]], '盤後收完：最後的價格還是盤後的');
  assert.deepEqual(price({ ...base, outside: { now: '休市', regularLast: 610, after: undefined } }), [610, 10, undefined]);
  assert.deepEqual(price({ last: 603, referencePrice: 600, outside: { now: '盤前', regularLast: undefined, after: undefined } }, 5.98), [600, 5.98, ['盤前', 603, 3]]);
  assert.deepEqual(price({ last: 603, referencePrice: 600, outside: { now: '盤前', regularLast: undefined, after: undefined } }), [600, undefined, ['盤前', 603, 3]], '不知道上一個正規盤的漲跌：不寫');
  assert.deepEqual(price({ last: 603, referencePrice: 600, outside: { now: '', regularLast: undefined, after: undefined } }), [600, undefined, ['盤外', 603, 3]], '正規盤剛開、第一筆還沒到');
  assert.deepEqual(price({ last: undefined, referencePrice: 600, outside: { now: '夜盤', regularLast: undefined, after: undefined } }), [600, undefined, ['夜盤', undefined, undefined]]);
  assert.deepEqual(price({ last: undefined, referencePrice: 600, outside: { now: '休市', regularLast: undefined, after: undefined } }), [600, undefined, undefined]);
});
