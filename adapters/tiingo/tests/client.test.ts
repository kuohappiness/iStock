// Tiingo 的請求與回應（docs/tasks/us-stocks.md 第 4 段）：金鑰只在標頭、錯誤的種類、不漏內容；日 K、配息、分割換成我們的格式。
// 回應都是自編的，欄位照官方文件與 Python 套件附的範例（client.ts、parse.ts 的開頭）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, adjustDailyBars, localToMicros } from '@istock/sdk';
import type { FailureKind, FetchLike } from '../src/index.ts';
import { createTiingoClient, MAX_BYTES, parsePrices, tickerOf, TiingoError, USER_AGENT } from '../src/index.ts';

const KEY = 'fake-key-for-test'; // leak-ok: 測試用的假字串
const never = new AbortController().signal;
type Row = Record<string, unknown>;
const row = (day: string, close: number, extra: Row = {}): Row => ({
  date: `${day}T00:00:00.000Z`, close, high: close + 1, low: close - 1, open: close, volume: 1000, adjClose: close, adjHigh: close, adjLow: close, adjOpen: close, adjVolume: 1000, divCash: 0, splitFactor: 1, ...extra,
});
const answering = (status: number, text: string) => {
  const calls: { url: string; init: Parameters<FetchLike>[1] }[] = [];
  const fetch: FetchLike = async (url, init) => { calls.push({ url, init }); return new Response(text, { status }); };
  return { calls, client: createTiingoClient({ fetch }) };
};
const failure = async (run: Promise<unknown>): Promise<TiingoError> => run.then(() => assert.fail('應該失敗'), (error: unknown) => { assert.ok(error instanceof TiingoError, String(error)); return error; });

test('請求：金鑰只在 Authorization 標頭，網址只有代號與日期；不跟著轉址走；User-Agent 是一般的名稱', async () => {
  const { calls, client } = answering(200, JSON.stringify([row('2026-01-05', 10)]));
  const got = await client.prices(KEY, 'BRK.B', '1900-01-01', never);
  assert.equal((got.body as unknown[]).length, 1);
  assert.ok(got.bytes > 100);
  assert.equal(calls[0]!.url, 'https://api.tiingo.com/tiingo/daily/BRK-B/prices?startDate=1900-01-01&format=json&resampleFreq=daily');
  assert.deepEqual(calls[0]!.init.headers, { Authorization: `Token ${KEY}`, Accept: 'application/json', 'User-Agent': USER_AGENT });
  assert.equal(calls[0]!.init.redirect, 'error');
});

test('代號：股別的點換成減號，特別股的減號換成 -P-', () => {
  assert.deepEqual(['SPY', 'BRK.A', 'ABR-D'].map(tickerOf), ['SPY', 'BRK-A', 'ABR-P-D']);
});

test('失敗的種類；訊息裡沒有金鑰、網址與回應的內容', async () => {
  const cases: [number, string, FailureKind][] = [
    [401, '{"detail":"Invalid token."}', 'badKey'], [403, '', 'badKey'], [404, '{"detail":"Not found."}', 'notFound'], [429, 'over your hourly', 'limited'],
    [500, 'oops', 'network'], [302, '', 'network'], [200, '<html>', 'format'], [200, `[${' '.repeat(MAX_BYTES)}]`, 'format'],
  ];
  for (const [status, text, kind] of cases) {
    const error = await failure(answering(status, text).client.prices(KEY, 'AAA', '2026-01-01', never));
    assert.equal(error.kind, kind, String(status));
    assert.doesNotMatch(`${error.message}${error.stack}${String(error.cause)}`, new RegExp(`${KEY}|api\\.tiingo|detail|hourly`));
  }
  const thrown = createTiingoClient({ fetch: async (_url, init) => { throw new TypeError(`bad header ${init.headers.Authorization}`); } });
  const error = await failure(thrown.prices(KEY, 'AAA', '2026-01-01', never));
  assert.equal(error.kind, 'network');
  assert.doesNotMatch(`${error.message}${error.stack}${String(error.cause)}`, new RegExp(KEY));
});

test('失敗之前收了多少，帶在錯誤上：看不懂、太大、讀到一半斷掉', async () => {
  assert.equal((await failure(answering(200, '<html>').client.prices(KEY, 'AAA', '2026-01-01', never))).bytes, 6);
  assert.ok((await failure(answering(200, ' '.repeat(MAX_BYTES + 1)).client.prices(KEY, 'AAA', '2026-01-01', never))).bytes > MAX_BYTES);
  let sent = false;
  const half = createTiingoClient({ fetch: async () => new Response(new ReadableStream({ pull(c) { if (sent) c.error(new Error('斷了')); else { sent = true; c.enqueue(new Uint8Array(700)); } } })) });
  const error = await failure(half.prices(KEY, 'AAA', '2026-01-01', never));
  assert.deepEqual([error.kind, error.bytes], ['network', 700]);
  assert.equal((await failure(answering(404, 'xx').client.prices(KEY, 'AAA', '2026-01-01', never))).bytes, 0);
});

test('放不進標頭的金鑰不送出去；逾時算連不上；關機時丟的是關機的原因', async () => {
  const { calls, client } = answering(200, '[]');
  assert.equal((await failure(client.prices('金鑰', 'AAA', '2026-01-01', never))).kind, 'badKey');
  assert.equal(calls.length, 0);
  const hanging: FetchLike = (_url, init) => new Promise((_resolve, reject) => { init.signal.addEventListener('abort', () => reject(init.signal.reason as Error)); });
  const slow = createTiingoClient({ fetch: hanging, timeoutMs: 20 });
  // 逾時的計時器不擋住程式結束，測試自己留著
  const keep = setInterval(() => {}, 1000);
  assert.equal((await failure(slow.prices(KEY, 'AAA', '2026-01-01', never))).kind, 'network');
  clearInterval(keep);
  const stop = new AbortController();
  const run = createTiingoClient({ fetch: hanging }).prices(KEY, 'AAA', '2026-01-01', stop.signal);
  stop.abort(new Error('關機'));
  await assert.rejects(run, /關機/);
});

test('日 K：照日期排、價格 4 位小數、時間是美東那天的零點；看不懂的列不存、記筆數', () => {
  const got = parsePrices('US:AAA', [
    row('2026-01-06', 12.34567), row('2026-01-05', 10.5, { volume: 12.0 }),
    row('2026-01-07', 11, { open: 0 }), row('2026-01-08', 11, { high: 10.5 }), row('2026-01-09', 11, { low: 11.5 }), row('2026-01-12', 11, { volume: null }), row('2026-01-13', 11, { open: 0.00001, low: 0.00001 }),
  ]);
  assert.equal(got.bad, 5);
  assert.deepEqual(got.bars.map((b) => [b.tradingDay, b.open, b.high, b.low, b.close, b.volume]), [['2026-01-05', 105_000, 115_000, 95_000, 105_000, 12], ['2026-01-06', 123_457, 133_457, 113_457, 123_457, 1000]]);
  for (const b of got.bars) {
    assert.equal(b.start, localToMicros('US', b.tradingDay));
    assert.deepEqual([b.source, b.interval, b.final, b.instrument], ['tiingo', '1d', true, 'US:AAA']);
  }
  assert.deepEqual(parsePrices('US:AAA', []).bars, []);
  for (const body of [{ detail: 'x' }, null, [null], [{ close: 1 }], [row('2026-1-5', 10)]]) assert.throws(() => parsePrices('US:AAA', body), (e: unknown) => e instanceof TiingoError && e.kind === 'format');
});

test('每個交易日的開始與收盤時間照美東的時差，換日光節約時間的前後都對；三十年的不用一列查一次', () => {
  const list: string[] = [];
  for (let d = '1962-01-02'; d < '2027-01-01'; d = addDays(d, 1)) if (![0, 6].includes(new Date(d).getUTCDay())) list.push(d);
  const { bars } = parsePrices('US:AAA', list.map((d) => row(d, 10)));
  assert.equal(bars.length, list.length);
  // 一年挑換時間的那幾個月，全部的日子都比
  for (const b of bars) if (['03', '04', '10', '11'].includes(b.tradingDay.slice(5, 7)) || b.tradingDay.endsWith('-15')) assert.deepEqual([b.start, b.ts], [localToMicros('US', b.tradingDay), localToMicros('US', b.tradingDay, 16)], b.tradingDay);
});

test('配息與分割：參考價＝（前收 − 配息）÷ 分割倍數；還原後那一天沒有跳空，和 Tiingo 的還原價一樣', () => {
  // 600 配 1.5；隔幾天 1 拆 4；再來 10 併 1 同一天又配 2；每次都漲跌剛好是 0（還原後應該是平的）
  const closes: [string, number, Row][] = [
    ['2026-01-05', 600, {}], ['2026-01-06', 598.5, { divCash: 1.5 }], ['2026-01-07', 598.5, {}],
    ['2026-01-08', 149.625, { splitFactor: 4 }], ['2026-01-09', 1476.25, { splitFactor: 0.1, divCash: 2 }],
  ];
  const got = parsePrices('US:AAA', closes.map(([day, close, extra]) => row(day, close, { ...extra, adjClose: 1476.25 })));
  assert.deepEqual(got.actions.map((a) => [a.tradingDay, a.prevClose, a.referencePrice, a.kind]), [
    ['2026-01-06', 6_000_000, 5_985_000, 'dividend'], ['2026-01-08', 5_985_000, 1_496_250, 'split'], ['2026-01-09', 1_496_250, 14_762_500, 'split'],
  ]);
  assert.equal(got.actions[0]!.referencePrice / got.actions[0]!.prevClose, 0.9975);
  for (const b of adjustDailyBars(got.bars, got.actions)) assert.ok(Math.abs(b.close / 14_762_500 - 1) < 1e-9, b.tradingDay);
  assert.deepEqual(got.adjusted, { days: 5, off: 0 });
  // Tiingo 的還原價和我們算的差 0.11% 的那天記一筆；差 0.09% 不記
  const off = parsePrices('US:AAA', [row('2026-01-05', 100, { adjClose: 100.11 }), row('2026-01-06', 100, { adjClose: 99.91 }), row('2026-01-07', 100, { adjClose: null })]);
  assert.deepEqual(off.adjusted, { days: 2, off: 1 });
});

test('配息比前收多的不用那筆事件；配息、分割看不懂的那天不存（不知道有沒有，漲跌會錯）；都記筆數；第一列沒有前收也不用', () => {
  const got = parsePrices('US:AAA', [row('2026-01-05', 10, { divCash: 1 }), row('2026-01-06', 10, { divCash: 10 }), row('2026-01-07', 10, { splitFactor: undefined }), row('2026-01-08', 10, { splitFactor: 0 })]);
  assert.deepEqual(got.actions, []);
  assert.equal(got.bad, 3);
  assert.deepEqual(got.bars.map((b) => b.tradingDay), ['2026-01-05', '2026-01-06']);
  // 每一列都少了欄位：格式變了，整份不收
  for (const name of ['splitFactor', 'divCash', 'close']) assert.throws(() => parsePrices('US:AAA', [row('2026-01-05', 10, { [name]: undefined }), row('2026-01-06', 10, { [name]: null })]), (e: unknown) => e instanceof TiingoError && e.kind === 'format', name);
});
