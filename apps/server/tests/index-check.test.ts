// 大盤指數第 3 段 index-check（apps/server/src/sources/index-check.ts）：伺服器留下的指數推播和歷史 K、快照、核心合成的 K 比對。
// 預期值都是手算的（自編的 8 筆推播，台北時間 2026-12-01 09:00:00 是 1796086800000000）；代號用 SIM:，不用真的商品代碼。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Bar, InstrumentId, Snapshot } from '@istock/model';
import { checkIndexes, createIndexCapture } from '../src/sources/index-check.ts';

const NINE = 1796086800000000;
const S = 1_000_000;
const ID: InstrumentId = 'SIM:IX0001';
const OTHER: InstrumentId = 'SIM:IX0043';
const at = (sec: number) => NINE + sec * S;
const hms = (sec: number) => {
  const t = 9 * 3600 + sec;
  return `${String(Math.floor(t / 3600)).padStart(2, '0')}:${String(Math.floor(t / 60) % 60).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}.000000`;
};
const quote = (sec: number, close: string, vol: number, volSum: number, amt: string, amtSum: string, date = '2026/12/01') =>
  JSON.stringify({ code: 'IX0001', exchange: 'TSE', Date: date, Time: hms(sec), Close: close, Volume: vol, VolSum: volSum, Amount: amt, AmountSum: amtSum, Raise: 3 });

/** e0 是訂上時補送的舊的（08:59:00，收到時已經 09:00:00.2）；e6 別天、e7 時間看不懂。 */
function captured() {
  const c = createIndexCapture(['IX0001', 'IX0043']);
  c.add({ event: 'quote_idx', data: quote(-60, '100.00', 0, 4_000_000, '0', '200000') }, at(0) + 200_000);
  const rows: [number, string, number, number, string, string][] = [
    [0, '101.00', 10, 4_000_010, '1', '200001'],
    [30, '103.00', 20, 4_000_030, '2', '200003'],
    [55, '102.00', 30, 4_000_060, '3', '200006'],
    [70, '102.50', 40, 4_000_100, '4', '200010'],
    [100, '101.50', 50, 4_000_150, '5', '200015'],
  ];
  for (const r of rows) c.add({ event: 'quote_idx', data: quote(...r) }, at(r[0]) + 200_000);
  c.add({ event: 'quote_idx', data: quote(105, '101.00', 1, 1, '1', '1', '2026/11/30') }, at(105) + 200_000);
  c.add({ event: 'quote_idx', data: JSON.stringify({ code: 'IX0001', Date: '2026/12/01', Time: 'x', Close: '1' }) }, at(106));
  // 不留的：別的事件、別的代號、看不懂的
  c.add({ event: 'tick_stk', data: JSON.stringify({ code: 'IX0001' }) }, at(107));
  c.add({ event: 'quote_idx', data: JSON.stringify({ code: 'IX9999', Close: '1' }) }, at(107));
  c.add({ event: 'quote_idx', data: '{' }, at(107));
  return c;
}

const bar = (startSec: number, o: number, h: number, l: number, c: number, volume: number, turnover?: number): Bar => ({
  type: 'bar', v: 0, source: 'test', ts: at(startSec + 60), instrument: ID, interval: '1m', start: at(startSec), tradingDay: '2026-12-01',
  open: o, high: h, low: l, close: c, volume, final: true, ...(turnover === undefined ? {} : { turnover }),
});
/** 來源的歷史 K（標在結束：09:01 那一根是 09:00 開始）：09:00、09:01 兩根照上面的推播手算，13:30 一根沒有推播。 */
const HISTORY = [bar(0, 10100, 10300, 10100, 10200, 60, 6), bar(60, 10250, 10250, 10150, 10150, 90, 9), bar(4.5 * 3600, 10150, 10150, 10150, 10150, 0)];
const SNAP: Snapshot = { type: 'snapshot', v: 0, source: 'test', ts: at(100), instrument: ID, tradingDay: '2026-12-01', referencePrice: 10000, volume: 4_000_150, turnover: 200_015_000_000 };

const deps = (over: Partial<Parameters<typeof checkIndexes>[1]> = {}): Parameters<typeof checkIndexes>[1] => ({
  now: at(3600),
  indexes: [{ code: 'IX0001', instrument: ID }, { code: 'IX0043', instrument: OTHER }],
  subscribed: new Set(['IX0001']),
  history: async (id) => (id === ID ? HISTORY : undefined),
  snapshots: async () => [SNAP],
  liveBars: (id) => (id === ID ? [{ ...bar(0, 10100, 10300, 10100, 10000, 0) }] : []),
  ...over,
});

test('index-check：筆數、時段、時間的寫法、延遲與間隔、補送的舊的、別天的、看不懂的', async () => {
  const got = await checkIndexes(captured().read(), deps());
  assert.equal(got.since, '09:00:00');
  assert.equal(got.events, 8);
  assert.equal(got.dropped, 0);
  assert.equal(got.bad, 1);
  assert.deepEqual(Object.keys(got.fields).sort(), ['AmountSum', 'Amount', 'Close', 'Date', 'Raise', 'Time', 'VolSum', 'Volume', 'code', 'exchange'].sort());
  const e = got.indexes.IX0001!;
  assert.equal(e.subscribed, true);
  assert.equal(e.events, 8);
  assert.deepEqual(e.byPhase, { before0830: 0, trial: 1, session: 5, after1330: 0 });
  assert.equal(e.first, '08:59:00');
  assert.equal(e.last, '09:01:40');
  assert.deepEqual(e.timeShapes, { '99:99:99.999999': 7, x: 1 });
  assert.deepEqual(e.dateShapes, { '9999/99/99': 8 });
  assert.deepEqual(e.delayMs, { median: 200, p95: 60200 });
  assert.deepEqual(e.gapSec, { median: 30, max: 60 });
  assert.equal(e.oldOnArrival, 1);
  assert.equal(e.otherDay, 1);
  assert.equal(e.badTime, 1);
  assert.deepEqual(e.types.VolSum, { number: 7 });
  assert.deepEqual(e.types.AmountSum, { string: 7 });
  const o = got.indexes.IX0043!;
  assert.equal(o.subscribed, false);
  assert.equal(o.events, 0);
  assert.deepEqual(o.history, { ok: false });
  assert.deepEqual(o.snapshot, { ok: false });
});

test('index-check：哪個是累計、是 0 的比例、單位的猜法、和快照與歷史 K 的合計比', async () => {
  const e = (await checkIndexes(captured().read(), deps())).indexes.IX0001!;
  assert.deepEqual(e.cumulative, {
    volSumNonDecreasing: 1, volumeIsVolSumStep: 1, amountSumNonDecreasing: 1, amountIsAmountSumStep: 1,
    zero: { Volume: 0.167, VolSum: 0, Amount: 0.167, AmountSum: 0 },
  });
  assert.deepEqual(e.scale, { volSumLog10: 7, volumeUnits: ['張'], amountSumLog10: 5, amountUnits: ['百萬元'] });
  assert.deepEqual(e.snapshot, { ok: true, volumeZero: false, hasTurnover: true, volSumVsSnapshotLog10: 0, volSumWithin1pct: true, amountSumVsSnapshotLog10: -6, amountSumWithin1pct: false });
  assert.equal(e.history.volSumVsSumLog10, 4.4);
  assert.equal(e.history.amountSumVsSumLog10, 4.1);
  assert.equal(e.history.volSumWithin1pct, false);
});

test('index-check：每一分鐘的開高低收與量、金額，照「標在結束」對得上、「標在開始」對不上；核心合成的 K 和歷史 K', async () => {
  const h = (await checkIndexes(captured().read(), deps())).indexes.IX0001!.history;
  assert.equal(h.ok, true);
  assert.equal(h.bars, 3);
  assert.equal(h.first, '09:01:00');
  assert.equal(h.last, '13:31:00');
  assert.equal(h.after1330, 1);
  assert.equal(h.volumeZero, 0.333);
  assert.equal(h.turnoverMissing, 0.333);
  assert.deepEqual(h.stream!.labelEnd, { compared: 2, open: 2, high: 2, low: 2, close: 2, volume: 2, volumeRatioLog10: 0, amount: 2, amountRatioLog10: 0 });
  assert.deepEqual(h.stream!.labelStart, { compared: 1, open: 0, high: 0, low: 0, close: 0, volume: 0, volumeRatioLog10: 0.2, amount: 0, amountRatioLog10: 0.2 });
  assert.deepEqual(h.live, { bars: 1, compared: 1, open: 1, high: 1, low: 1, close: 0, volumeZero: 1, turnoverZero: 1 });
});

test('index-check：查不到歷史 K、快照時照樣回推播的部分；換日後留的是今天的；超過上限的不留、只數', async () => {
  const e = (await checkIndexes(captured().read(), deps({ history: async () => { throw new Error('x'); }, snapshots: async () => undefined }))).indexes.IX0001!;
  assert.equal(e.events, 8);
  assert.deepEqual(e.history, { ok: false });
  assert.deepEqual(e.snapshot, { ok: false });
  // 隔天才核對：昨天留的不算
  const next = await checkIndexes(captured().read(), deps({ now: at(86_400) }));
  assert.equal(next.events, 0);
  assert.equal(next.since, null);
  assert.equal(next.indexes.IX0001!.events, 0);
  // 隔天收到新的：昨天的丟掉
  const c = captured();
  c.add({ event: 'quote_idx', data: quote(86_400, '1.00', 1, 1, '1', '1', '2026/12/02') }, at(86_400));
  assert.equal(c.read().events.length, 1);
  assert.equal(c.read().day, '2026-12-02');
  const small = createIndexCapture(['IX0001'], 2);
  for (let i = 0; i < 4; i++) small.add({ event: 'quote_idx', data: quote(i, '1.00', 1, 1, '1', '1') }, at(i));
  assert.equal(small.read().events.length, 2);
  assert.equal(small.read().dropped, 2);
});

test('index-check：回的東西裡沒有點數、量與金額（只有個數、比例、時間與單位）', async () => {
  const text = JSON.stringify(await checkIndexes(captured().read(), deps()));
  for (const secret of ['101.00', '103.00', '4000150', '200015', '10200', '10150']) assert.ok(!text.includes(secret), secret);
});
