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
  history: async (id) => (id === ID ? HISTORY : 'budget'),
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
  assert.deepEqual({ ...e.timeShapes }, { '99:99:99.999999': 7, a: 1 });
  assert.deepEqual({ ...e.dateShapes }, { '9999/99/99': 8 });
  assert.deepEqual(e.delayMs, { median: 200, p95: 60200 });
  assert.deepEqual(e.gapSec, { median: 30, max: 60 });
  assert.equal(e.oldOnArrival, 1);
  assert.equal(e.otherDay, 1);
  assert.equal(e.badTime, 1);
  assert.deepEqual({ ...e.types.VolSum }, { number: 7 });
  assert.deepEqual({ ...e.types.AmountSum }, { string: 7 });
  assert.equal(e.types.Raise, undefined, '沒用到的欄位不留');
  const o = got.indexes.IX0043!;
  assert.equal(o.subscribed, false);
  assert.equal(o.events, 0);
  assert.deepEqual(o.history, { ok: false, reason: 'budget' }, '查不到歷史 K 的原因');
  assert.deepEqual(o.snapshot, { ok: false });
});

test('index-check：哪個是累計、是 0 的比例、位數與單位的猜法、和快照（同一個時間的那一筆）與歷史 K 的合計比', async () => {
  const e = (await checkIndexes(captured().read(), deps())).indexes.IX0001!;
  assert.deepEqual(e.cumulative, {
    volSumNonDecreasing: 1, volSumIncreasing: 1, volumeIsVolSumStep: 1, volumeStepPairs: 5,
    amountSumNonDecreasing: 1, amountSumIncreasing: 1, amountIsAmountSumStep: 1, amountStepPairs: 5,
    zero: { Volume: 0.167, VolSum: 0, Amount: 0.167, AmountSum: 0 },
  });
  assert.deepEqual(e.scale, { at: '09:01:40', volSumDigits: 7, volumeUnits: ['張'], amountSumDigits: 6, amountUnits: ['百萬元'] });
  assert.deepEqual(e.snapshot, {
    ok: true, at: '09:01:40', volumeZero: false, hasTurnover: true,
    volSum: { ratioLog10: 0, same: true, sameScaled: true, using: 'atTime' }, amountSum: { ratioLog10: -6, same: false, sameScaled: true, using: 'atTime' },
  });
  assert.deepEqual(e.history.volSum, { ratioLog10: 4.4, same: false, sameScaled: false, using: 'end' });
  assert.deepEqual(e.history.amountSum, { ratioLog10: 4.1, same: false, sameScaled: false, using: 'end' });
});

test('index-check：這一筆和累計的差兩邊都是 0 的不算（開盤前、收盤後一直推 0）；同一個時間的照收到的先後', async () => {
  const c = createIndexCapture(['IX0001']);
  // 08:30 起每 5 秒一筆、量一直是 0：不能因為 0 = 0 − 0 算成對得上
  for (let i = 0; i < 6; i++) c.add({ event: 'quote_idx', data: quote(-1800 + i * 5, '100.00', 0, 0, '0', '0') }, at(-1800 + i * 5));
  c.add({ event: 'quote_idx', data: quote(0, '100.00', 7, 10, '0', '5') }, at(0));
  c.add({ event: 'quote_idx', data: quote(5, '100.00', 7, 30, '0', '9') }, at(5));
  c.add({ event: 'quote_idx', data: quote(5, '100.00', 7, 30, '0', '9') }, at(5) + 1);
  const e = (await checkIndexes(c.read(), deps())).indexes.IX0001!;
  assert.equal(e.byPhase.trial, 6);
  assert.equal(e.cumulative.volumeStepPairs, 3, '兩邊都是 0 的 5 對不算；後面 3 對算');
  assert.equal(e.cumulative.volumeIsVolSumStep, 0);
  assert.equal(e.cumulative.volSumIncreasing, 0.25, '8 對裡真的增加的 2 對');
  assert.equal(e.cumulative.amountStepPairs, 2, 'Amount 一直是 0：差也是 0 的那一對不算');
  assert.equal(e.cumulative.amountIsAmountSumStep, 0);
});

test('index-check：每一分鐘四種算法，「標在結束、含頭不含尾」對得上，其他三種對不上；核心合成的 K（收完的）和歷史 K', async () => {
  const h = (await checkIndexes(captured().read(), deps())).indexes.IX0001!.history;
  assert.equal(h.ok, true);
  assert.equal(h.bars, 3);
  assert.equal(h.first, '09:01:00');
  assert.equal(h.last, '13:31:00');
  assert.equal(h.after1330, 1);
  assert.equal(h.volumeZero, 0.333);
  assert.equal(h.turnoverMissing, 0.333);
  const same = (n: number, r: number | null) => ({ compared: n, same: n, bothZero: 0, ratioLog10: r });
  assert.deepEqual(h.stream!.endLeft, { compared: 2, open: 2, high: 2, low: 2, close: 2, volume: same(2, 0), amount: same(2, 0) });
  assert.deepEqual(h.stream!.endRight, {
    compared: 2, open: 1, high: 2, low: 1, close: 2,
    volume: { compared: 2, same: 1, bothZero: 0, ratioLog10: -0.1 }, amount: { compared: 2, same: 1, bothZero: 0, ratioLog10: -0.1 },
  });
  const off = { compared: 1, open: 0, high: 0, low: 0, close: 0, volume: { compared: 1, same: 0, bothZero: 0, ratioLog10: 0.2 }, amount: { compared: 1, same: 0, bothZero: 0, ratioLog10: 0.2 } };
  assert.deepEqual(h.stream!.startLeft, off);
  assert.deepEqual(h.stream!.startRight, off);
  assert.deepEqual(h.live, { bars: 1, compared: 1, open: 1, high: 1, low: 1, close: 0, volumeZero: 1, turnoverZero: 1, volumeSame: 0, turnoverSame: 0 });
});

test('index-check：來源的歷史 K 標在開始、不含頭含尾時，只有那一種對得上；單位不同（歷史 K 是 1000 倍）時除掉次方照樣對得上', async () => {
  // 歷史 K 照「(開始, 結束]、時間標在開始」合，再換成轉接器的算法（start 是標的時間減一分鐘）：標 09:00 的那一根是 (09:00, 09:01] 的 e2、e3
  const shifted = [bar(-60, 10300, 10300, 10200, 10200, 50_000, 5_000), bar(0, 10250, 10250, 10150, 10150, 90_000, 9_000)];
  const s = (await checkIndexes(captured().read(), deps({ history: async () => shifted }))).indexes.IX0001!.history.stream!;
  assert.deepEqual(s.startRight, {
    compared: 2, open: 2, high: 2, low: 2, close: 2,
    volume: { compared: 2, same: 2, bothZero: 0, ratioLog10: -3 }, amount: { compared: 2, same: 2, bothZero: 0, ratioLog10: -3 },
  });
  assert.deepEqual([s.endLeft.open, s.endRight.open, s.startLeft.open], [0, 0, 1], '其他三種的開盤價對不上（收盤價剛好一樣時也分得出來）');
});

test('index-check：快照的時間比推播都早時退回最後一筆（標 last）；歷史 K 標在開始時合計對到多一分鐘的那一筆（標 start）', async () => {
  const early = { ...SNAP, ts: at(-3600) };
  const e = (await checkIndexes(captured().read(), deps({ snapshots: async () => [early] }))).indexes.IX0001!;
  assert.deepEqual(e.snapshot.volSum, { ratioLog10: 0, same: true, sameScaled: true, using: 'last' });
  // 從 0 起算的累計：最後一根 09:00 開始，標在結束對 09:01 以前（累計 30），標在開始對 09:02 以前（150）；歷史 K 合計 150 只有後者對得上
  const c = createIndexCapture(['IX0001']);
  for (const [sec, sum] of [[0, 10], [30, 30], [70, 70], [100, 150]] as const) c.add({ event: 'quote_idx', data: quote(sec, '101.00', 0, sum, '0', String(sum)) }, at(sec));
  const one = [bar(0, 10100, 10100, 10100, 10100, 150, 150)];
  const h = (await checkIndexes(c.read(), deps({ history: async () => one }))).indexes.IX0001!.history;
  assert.equal(h.volSum!.using, 'start');
  assert.equal(h.volSum!.same, true);
  assert.equal(h.amountSum!.using, 'start');
});

test('index-check：外來的字不回（欄位名稱有連續 3 個數字、像原型的名稱、時間寫法有別的字、看不懂的原因）；同一個時間照收到的先後；核心沒收完的 K 不比', async () => {
  const c = createIndexCapture(['IX0001']);
  const odd = { code: 'IX0001', Date: '2026/12/01', Time: '09:00:05 虛構', Close: '1.00', A1234: 1, constructor: 'x', toString: 1 };
  c.add({ event: 'quote_idx', data: JSON.stringify(odd) }, at(5));
  c.add({ event: 'quote_idx', data: quote(10, '101.00', 1, 1, '1', '1') }, at(10));
  c.add({ event: 'quote_idx', data: quote(10, '102.00', 1, 1, '1', '1') }, at(10) + 5);
  const one = [bar(0, 10100, 10200, 10100, 10200, 0)];
  const live = [{ ...bar(0, 10100, 10200, 10100, 10200, 0), final: false }];
  const got = await checkIndexes(c.read(), deps({ history: async () => one, liveBars: () => live, snapshots: async () => undefined }));
  assert.deepEqual(Object.keys(got.fields).sort(), ['Amount', 'AmountSum', 'Close', 'Date', 'Raise', 'Time', 'VolSum', 'Volume', 'code', 'constructor', 'exchange', 'toString', '（名稱看不懂）'].sort());
  assert.equal(Object.getPrototypeOf(got.fields), null, '沒有原型的表');
  const e = got.indexes.IX0001!;
  assert.equal(e.timeShapes['（其他）'], 1);
  assert.equal(e.badTime, 1);
  assert.equal(e.history.stream!.endLeft.close, 1, '同一個時間：後收到的是收盤價');
  assert.equal(e.history.live!.bars, 0, '沒收完的不比');
  const weird = await checkIndexes(c.read(), deps({ history: async () => '虛構 原因' }));
  assert.deepEqual(weird.indexes.IX0001!.history, { ok: false, reason: 'other' });
});

test('index-check：中間斷過的那一分鐘不拿很久以前的累計相減', async () => {
  const c = createIndexCapture(['IX0001']);
  c.add({ event: 'quote_idx', data: quote(-600, '100.00', 0, 0, '0', '0') }, at(-600));
  c.add({ event: 'quote_idx', data: quote(10, '101.00', 5, 60, '6', '6') }, at(10));
  const one = [bar(0, 10100, 10100, 10100, 10100, 60, 6)];
  const m = (await checkIndexes(c.read(), deps({ history: async () => one }))).indexes.IX0001!.history.stream!.endLeft;
  assert.equal(m.compared, 1);
  assert.equal(m.close, 1);
  assert.equal(m.volume.compared, 0, '前一筆在 10 分鐘前：不算');
});

test('index-check：查不到歷史 K、快照時照樣回推播的部分；換日後留的是今天的；超過上限的不留、只數', async () => {
  const e = (await checkIndexes(captured().read(), deps({ history: async () => { throw new Error('x'); }, snapshots: async () => undefined }))).indexes.IX0001!;
  assert.equal(e.events, 8);
  assert.deepEqual(e.history, { ok: false, reason: 'exception' });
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

test('index-check：回的東西裡沒有點數、量與金額：字只有時間、寫法、單位、代號與原因；數字都不是推播、歷史 K、快照裡的值', async () => {
  const got = await checkIndexes(captured().read(), deps());
  const raw = new Set<number>();
  for (const b of HISTORY) for (const x of [b.open, b.high, b.low, b.close, b.volume, b.turnover ?? 0]) raw.add(x);
  for (const x of [SNAP.volume, SNAP.turnover!]) raw.add(x);
  for (const e of captured().read().events) for (const [k, v] of Object.entries(e.v)) { const n = Number(v); if (Number.isFinite(n)) { raw.add(n); if (k === 'Close') raw.add(Math.round(n * 100)); } }
  const big = [...raw].filter((n) => Math.abs(n) >= 100);
  const strings = /^(\d{2}:\d{2}:\d{2}|[9a:./ -]*|（\S{1,6}）|股|張|百萬股|元|千元|百萬元|億元|SIM:IX\d{4}|[a-z]{1,12}|atTime)$/;
  const walk = (x: unknown, path: string) => {
    if (typeof x === 'number') assert.ok(!big.includes(x), `${path} = ${x} 是行情的值`);
    else if (typeof x === 'string') assert.match(x, strings, path);
    else if (Array.isArray(x)) x.forEach((v, i) => walk(v, `${path}[${i}]`));
    else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) walk(v, `${path}.${k}`);
  };
  walk(got, '');
  const text = JSON.stringify(got);
  for (const secret of ['101.00', '103.00', '4000150', '200015']) assert.ok(!text.includes(secret), secret);
});
