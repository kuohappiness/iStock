// E-5、E-8、E-2、E-4（日 K）：照格式編的收盤行情（自編代號、編的價格）轉出的日 K 和答案一樣；欄位用名稱找；週末不抓、抓過的不再抓、
// 連續查無資料就到頭；一個網站被擋，另一個照抓。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Bar, Instrument } from '@istock/sdk';
import { localToMicros } from '@istock/sdk';
import { backfillDaily, createSiteClient, dailyBars, dailyRequest, EMPTY_STREAK_END, FormatError, parseDaily, refetchDays } from '../src/index.ts';
import type { DailyProgress, FetchLike } from '../src/index.ts';

const inst = (symbol: string, venue: 'TWSE' | 'TPEX'): Instrument => ({
  type: 'instrument', v: 0, ts: 0, instrument: `${venue}:${symbol}`, symbol, venue, name: symbol, kind: 'stock', currency: 'TWD', priceDecimals: 2, lotSize: 1000, tickRule: 'TW',
} as Instrument);
const among = (list: readonly Instrument[]) => (venue: string, code: string) => list.find((i) => i.instrument === `${venue}:${code}`);

const twseFields = ['證券代號', '證券名稱', '成交股數', '成交筆數', '成交金額', '開盤價', '最高價', '最低價', '收盤價', '漲跌(+/-)', '漲跌價差'];
const twseBody = (rows: unknown[][]) => ({ stat: 'OK', tables: [{ fields: ['指數', '收盤指數'], data: [['甲指數', '100']] }, { fields: twseFields, data: rows }] });
const tpexFields = ['代號', '名稱', '收盤', '漲跌', '開盤', '最高', '最低', '均價', '成交股數', '成交金額(元)', '成交筆數'];

test('請求：證交所一天全市場（ALLBUT0999），櫃買一天', () => {
  assert.deepEqual(dailyRequest('TWSE', '2026-12-04'), { url: 'https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=20261204&type=ALLBUT0999&response=json' });
  assert.deepEqual(dailyRequest('TPEX', '2026-12-04'), { url: 'https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes?date=2026%2F12%2F04&response=json' });
});

test('E-5 收盤行情：挑對有開高低收的那張表、欄位用名稱找；櫃買、舊的 fieldsN/dataN 寫法也讀得到；休市回空的', () => {
  const row = ['000011', '甲', '1,000', '3', '10,500', '10.40', '10.60', '10.30', '10.50', '<p style= color:red>+</p>', '0.10'];
  assert.deepEqual(parseDaily('TWSE', twseBody([row])), [{ code: '000011', open: '10.40', high: '10.60', low: '10.30', close: '10.50', volume: '1000', turnover: '10500' }]);
  assert.deepEqual(parseDaily('TWSE', { stat: 'OK', fields9: twseFields, data9: [row] }).length, 1);
  assert.deepEqual(parseDaily('TPEX', { tables: [{ fields: tpexFields, data: [['000012', '乙', '20.00', '+0.50', '19.50', '20.50', '19.00', '19.80', '2,000', '40,000', '9']] }] }),
    [{ code: '000012', open: '19.50', high: '20.50', low: '19.00', close: '20.00', volume: '2000', turnover: '40000' }]);
  assert.deepEqual(parseDaily('TWSE', { stat: '很抱歉，沒有符合條件的資料!' }), []);
  assert.deepEqual(parseDaily('TPEX', { tables: [{ fields: tpexFields, data: [] }] }), []);
  assert.deepEqual(parseDaily('TPEX', { tables: [] }), []);
});

test('E-2 收盤行情的格式變了：缺欄位名稱、不是物件、stat 是別的字都丟 FormatError', () => {
  assert.throws(() => parseDaily('TWSE', { stat: 'OK', tables: [{ fields: ['證券代號', '收盤價'], data: [['000011', '1']] }] }), FormatError);
  assert.throws(() => parseDaily('TWSE', 'html'), FormatError);
  assert.throws(() => parseDaily('TWSE', { stat: '系統忙碌中' }), FormatError);
  assert.deepEqual(parseDaily('TWSE', { stat: '查詢日期大於可查詢最大日期，請重新查詢!' }), [], '還沒公布當成查無資料');
});

test('E-5 日 K：價格換整數、清單外與看不懂的記筆數、沒成交的不算（--、上櫃的 ---、早年的 0.00、成交股數 0）；來源是 exchange', () => {
  const r = dailyBars('TWSE', '2026-12-04', [
    { code: '000011', open: '10.40', high: '10.60', low: '10.30', close: '10.50', volume: '1000', turnover: '10500' },
    { code: '000013', open: '--', high: '--', low: '--', close: '--', volume: '0', turnover: '0' },
    { code: '000013', open: '---', high: '---', low: '---', close: '---', volume: '500', turnover: '0' },
    { code: '000013', open: '0.00', high: '0.00', low: '0.00', close: '0.00', volume: '200', turnover: '0' },
    { code: '000013', open: '0.00', high: '0.00', low: '0.00', close: '10.50', volume: '0', turnover: '0' },
    { code: '000013', open: '10.405', high: '10.60', low: '10.30', close: '10.50', volume: '1000', turnover: '' },
    { code: '000013', open: '10.40', high: '10.20', low: '10.30', close: '10.50', volume: '1000', turnover: '' },
    { code: '000099', open: '1', high: '1', low: '1', close: '1', volume: '1', turnover: '1' },
  ], among([inst('000011', 'TWSE'), inst('000013', 'TWSE')]));
  const expected: Bar = {
    type: 'bar', v: 0, instrument: 'TWSE:000011', source: 'exchange', interval: '1d', ts: localToMicros('TWSE', '2026-12-04', 13, 30), start: localToMicros('TWSE', '2026-12-04'),
    tradingDay: '2026-12-04', open: 1040, high: 1060, low: 1030, close: 1050, volume: 1000, turnover: 10500, final: true,
  };
  assert.deepEqual(r, { bars: [expected], unknownCodes: 1, offTick: 2 });
});

function fakeSites(respond: (url: string) => unknown) {
  let clock = 0;
  const urls: string[] = [];
  const fetch: FetchLike = async (url) => { urls.push(url); const b = respond(url); return typeof b === 'number' ? { status: b, text: async () => '' } : { status: 200, text: async () => JSON.stringify(b) }; };
  return { urls, client: createSiteClient({ fetch, now: () => clock, sleep: async (ms) => { clock += ms; } }) };
}

const dayOf = (url: string) => {
  const m = /date=(\d{4})(?:%2F)?(\d{2})(?:%2F)?(\d{2})/.exec(url);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
};

test('E-8 補齊：從 latest 往回、週末不抓；抓過的（含休市）記下來，下次不再抓；寫進去的是交易所的日 K', async () => {
  const written: Bar[] = [];
  const sink = { importDailyBars: async (bars: readonly Bar[]) => { written.push(...bars); return { written: bars.length, replaced: 1 }; } };
  const sites = fakeSites((url) => (dayOf(url) === '2026-12-02' ? { stat: '很抱歉，沒有符合條件的資料!' }
    : twseBody([['000011', '甲', '1000', '3', '10500', '10.40', '10.60', '10.30', '10.50', '+', '0.10']])));
  const progress: DailyProgress = { done: {}, reachedStart: {} };
  const counts = await backfillDaily({ client: sites.client, sink, instrumentOn: among([inst('000011', 'TWSE')]), progress, latest: '2026-12-07', earliest: { TWSE: '2026-11-30' }, venues: ['TWSE'] });
  assert.deepEqual(sites.urls.map(dayOf), ['2026-12-07', '2026-12-04', '2026-12-03', '2026-12-02', '2026-12-01', '2026-11-30']);
  assert.deepEqual({ days: counts.days, emptyDays: counts.emptyDays, bars: counts.bars, replaced: counts.replaced }, { days: 6, emptyDays: 1, bars: 5, replaced: 5 });
  assert.deepEqual(written.map((b) => b.tradingDay), ['2026-12-07', '2026-12-04', '2026-12-03', '2026-12-01', '2026-11-30']);
  assert.equal(progress.done.TWSE?.length, 6);
  sites.urls.length = 0;
  await backfillDaily({ client: sites.client, sink, instrumentOn: among([inst('000011', 'TWSE')]), progress, latest: '2026-12-08', earliest: { TWSE: '2026-11-30' }, venues: ['TWSE'] });
  assert.deepEqual(sites.urls.map(dayOf), ['2026-12-08'], '抓過的不再抓');
});

test('補齊：連續 60 個平日查無資料就到頭，記下到頭的那天，下次不再往前', async () => {
  const sink = { importDailyBars: async (bars: readonly Bar[]) => ({ written: bars.length, replaced: 0 }) };
  const sites = fakeSites(() => ({ stat: '很抱歉，沒有符合條件的資料!' }));
  const progress: DailyProgress = { done: {}, reachedStart: {} };
  await backfillDaily({ client: sites.client, sink, instrumentOn: among([]), progress, latest: '2026-12-04', earliest: { TWSE: '2020-01-01' }, venues: ['TWSE'] });
  assert.equal(sites.urls.length, EMPTY_STREAK_END);
  assert.ok(progress.reachedStart.TWSE);
});

test('E-4 補齊：一個網站被擋就停下那個網站，另一個照抓完', async () => {
  const sink = { importDailyBars: async (bars: readonly Bar[]) => ({ written: bars.length, replaced: 0 }) };
  const sites = fakeSites((url) => (url.includes('twse') ? 403 : { tables: [{ fields: tpexFields, data: [] }] }));
  const progress: DailyProgress = { done: {}, reachedStart: {} };
  const counts = await backfillDaily({ client: sites.client, sink, instrumentOn: among([]), progress, latest: '2026-12-04', earliest: { TWSE: '2026-12-01', TPEX: '2026-12-01' } });
  assert.deepEqual(counts.stopped, { TWSE: 'blocked' });
  assert.equal(sites.urls.filter((u) => u.includes('twse')).length, 1);
  assert.equal(progress.done.TPEX?.length, 3, '最新那天查無資料不記，下次再問');
  assert.equal(progress.done.TWSE, undefined);
});

test('只補指定的那幾天：照給的順序，一天問一次，只寫認得的；叫停就停在那一天，網站回錯誤也停', async () => {
  const written: string[] = [];
  const sink = { importDailyBars: async (bars: readonly Bar[]) => { written.push(...bars.map((b) => `${b.instrument} ${b.tradingDay}`)); return { written: bars.length, replaced: 0 }; } };
  const row = (code: string) => [code, '甲', '1,000', '3', '10,500', '10.40', '10.60', '10.30', '10.50', '', '0.10'];
  const sites = fakeSites((url) => (url.includes('tpex') ? (dayOf(url) === '2026-12-03' ? 500 : { tables: [] }) : dayOf(url) === '2026-12-02' ? { stat: '很抱歉，沒有符合條件的資料!' } : twseBody([row('000011'), row('000012')])));
  const seen: string[] = [];
  const fill = (venue: 'TWSE' | 'TPEX', days: string[]) => refetchDays({
    client: sites.client, sink, instrumentOn: (v, code, day) => (code === '000011' && day < '2026-12-04' ? inst(code, v) : undefined), venue, days, onDay: (day) => { seen.push(`${venue} ${day}`); }, shouldStop: () => seen.length === 3,
  });
  const counts = await fill('TWSE', ['2026-12-04', '2026-12-03', '2026-12-02', '2026-12-01']);
  assert.deepEqual([written, seen], [['TWSE:000011 2026-12-03'], ['TWSE 2026-12-04', 'TWSE 2026-12-03', 'TWSE 2026-12-02']]);
  assert.deepEqual([counts.days, counts.emptyDays, counts.bars, counts.unknownCodes, counts.stopped], [3, 1, 1, 3, {}]);
  seen.length = 0;
  assert.deepEqual([(await fill('TPEX', ['2026-12-04', '2026-12-03', '2026-12-02'])).stopped, seen], [{ TPEX: 'network' }, ['TPEX 2026-12-04']]);
  assert.equal(sites.urls.length, 5);
});

test('補齊：中間有資料就重新數連續幾天；網站回錯誤就停下，不一天一天試下去', async () => {
  const row = ['000011', '甲', '1,000', '3', '10,500', '10.40', '10.60', '10.30', '10.50', '', '0.10'];
  const sink = { importDailyBars: async () => ({ written: 0, replaced: 0 }) };
  const sites = fakeSites((url) => (url.includes('tpex') ? 500 : dayOf(url) === '2026-10-01' ? twseBody([row]) : { stat: '很抱歉，沒有符合條件的資料!' }));
  const progress: DailyProgress = { done: {}, reachedStart: {} };
  const counts = await backfillDaily({ client: sites.client, sink, instrumentOn: () => undefined, progress, latest: '2026-12-04', earliest: { TWSE: '2026-08-03', TPEX: '2026-08-03' } });
  assert.deepEqual([progress.reachedStart, counts.days, counts.stopped], [{}, 90, { TPEX: 'network' }]);
  const asked = sites.urls.filter((u) => u.includes('tpex')).length;
  assert.ok(asked <= 3, `問了 ${asked} 次`);
});
