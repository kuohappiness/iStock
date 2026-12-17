// K 線圖要的序列（docs/tasks/skeleton.md 5b）：預設範圍、晚到的成交改同一根（5-6）、形成中的日 K 帶動這一週與這個月（5-20）。
// 預期值都是寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bucketStart, localToMicros, mergeBars } from '@istock/sdk';
import type { Bar } from '@istock/sdk';
import { buildSeries, buildSeriesWithWarmup, dailyFetchPlan, formingDaily, isMinute, lastTradingDays, latestPeriodBar, minuteBarAt, minuteDays, rangeByStart, upsertBar, withForming, yearsBefore } from '../src/data/series.ts';

const ID = 'SIM:A001';
const minute = (day: string, h: number, m: number, close: number, volume = 1): Bar => ({
  type: 'bar', v: 0, source: 'core', instrument: ID, interval: '1m', start: localToMicros('SIM', day, h, m), tradingDay: day,
  ts: localToMicros('SIM', day, h, m) + 59_000_000, open: close, high: close, low: close, close, volume, final: true,
});
const daily = (day: string, close: number, extra: Partial<Bar> = {}): Bar => ({
  type: 'bar', v: 0, source: 'core', instrument: ID, interval: '1d', start: localToMicros('SIM', day), tradingDay: day,
  ts: localToMicros('SIM', day, 14), open: close, high: close, low: close, close, volume: 10, final: true, ...extra,
});

test('yearsBefore：同月同日往前；2/29 往前到 2/28', () => {
  assert.equal(yearsBefore('2026-12-01', 2), '2024-12-01');
  assert.equal(yearsBefore('2028-02-29', 1), '2027-02-28');
  assert.equal(yearsBefore('2028-02-29', 4), '2024-02-29');
});

test('lastTradingDays：留下最後 n 個交易日；不夠就全部', () => {
  const bars = ['2026-11-26', '2026-11-27', '2026-11-30', '2026-12-01'].flatMap((d) => [minute(d, 9, 0, 1), minute(d, 9, 1, 2)]);
  assert.deepEqual(lastTradingDays(bars, 2).map((b) => b.tradingDay), ['2026-11-30', '2026-11-30', '2026-12-01', '2026-12-01']);
  assert.equal(lastTradingDays(bars, 10).length, 8);
  assert.equal(lastTradingDays([], 3).length, 0);
});

test('5-6 晚到的成交：改的是同一個 start 的那一根，不是最後一根；新的一根照時間插進去', () => {
  const bars = [minute('2026-12-01', 9, 0, 100), minute('2026-12-01', 9, 1, 101), minute('2026-12-01', 9, 2, 102)];
  upsertBar(bars, minute('2026-12-01', 9, 1, 150, 9));
  assert.deepEqual(bars.map((b) => [b.close, b.volume]), [[100, 1], [150, 9], [102, 1]]);
  upsertBar(bars, minute('2026-12-01', 9, 3, 103));
  upsertBar(bars, minute('2026-12-01', 8, 59, 99));
  assert.deepEqual(bars.map((b) => b.close), [99, 100, 150, 102, 103]);
});

test('換了交易日的日 K：平常從手上最後一根那天往後補；手上沒有或指數（歷史會往前長）整份重抓 10 年', () => {
  const base = [daily('2026-12-14', 90), daily('2026-12-15', 95), daily('2026-12-16', 96)];
  const plan = dailyFetchPlan(base, '2026-12-17', false);
  assert.equal(plan.fromDay, '2026-12-16');
  assert.deepEqual(plan.keep.map((b) => b.tradingDay), ['2026-12-14', '2026-12-15']);
  assert.deepEqual(dailyFetchPlan(base, '2026-12-17', true), { fromDay: '2016-12-17', keep: [] });
  assert.deepEqual(dailyFetchPlan(undefined, '2026-12-17', false), { fromDay: '2016-12-17', keep: [] });
  assert.deepEqual(dailyFetchPlan([], '2026-12-17', false), { fromDay: '2016-12-17', keep: [] });
});

test('形成中的日 K：由報價組；沒有成交就沒有；伺服器已經有今天的就用伺服器的', () => {
  const quote = { open: 100, high: 110, low: 95, close: 105, volume: 30, day: '2026-12-01', dataTs: localToMicros('SIM', '2026-12-01', 10) };
  const forming = formingDaily(ID, '2026-12-01', quote)!;
  assert.deepEqual([forming.interval, forming.start, forming.open, forming.high, forming.low, forming.close, forming.volume, forming.final],
    ['1d', localToMicros('SIM', '2026-12-01'), 100, 110, 95, 105, 30, false]);
  assert.equal(formingDaily(ID, '2026-12-01', { ...quote, volume: 0 }), undefined);
  // 指數的成交只有價格（量 0 或還沒有量）：有開高低收就有今天那一根；沒有成交價照樣沒有。
  assert.deepEqual([formingDaily(ID, '2026-12-01', { ...quote, volume: 0 }, true)?.close, formingDaily(ID, '2026-12-01', { ...quote, volume: 0 }, true)?.volume], [105, 0]);
  assert.equal(formingDaily(ID, '2026-12-01', { ...quote, volume: undefined }, true)?.volume, 0);
  assert.equal(formingDaily(ID, '2026-12-01', { ...quote, turnover: 123_000 })?.turnover, 123_000, '成交金額帶進今天那一根');
  assert.equal('turnover' in formingDaily(ID, '2026-12-01', quote)!, false, '沒有成交金額就不寫');
  assert.equal(formingDaily(ID, '2026-12-01', { ...quote, volume: 0, close: undefined }, true), undefined);
  assert.equal(formingDaily(ID, '2026-12-01', { ...quote, close: undefined }), undefined);
  // 報價還是昨天的（換日之後、新的一天的快照或成交到之前）：不組今天的（第二輪審查 R2-M2）
  assert.equal(formingDaily(ID, '2026-12-02', quote), undefined);
  // 開 App 先畫的那一份（上次存的，docs/tasks/fast-open.md）：不拿來組今天的
  assert.equal(formingDaily(ID, '2026-12-01', { ...quote, cached: true }), undefined);
  const history = [daily('2026-11-27', 90), daily('2026-11-30', 95)];
  assert.deepEqual(withForming(history, forming).map((b) => b.close), [90, 95, 105]);
  assert.deepEqual(withForming([...history, daily('2026-12-01', 104)], forming).map((b) => b.close), [90, 95, 104]);
  assert.equal(withForming(history, undefined).length, 2);
});

test('buildSeries：分 K 的預設範圍與合併；分 K 不理還原', () => {
  const days = ['2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-30', '2026-12-01'];
  const bars = days.flatMap((d) => Array.from({ length: 10 }, (_, i) => minute(d, 9, i, 100 + i)));
  const one = buildSeries({ instrument: ID, interval: '1m', adjusted: true, daily: [], actions: [], minute: bars, today: '2026-12-01' });
  assert.equal(one.length, 50, '1 分 K 近 5 個交易日');
  assert.equal(one[0]!.tradingDay, '2026-11-25');
  const five = buildSeries({ instrument: ID, interval: '5m', adjusted: false, daily: [], actions: [], minute: bars, today: '2026-12-01' });
  assert.equal(five.length, 12, '5 分 K 近 20 個交易日（只有 6 天，每天 2 根）');
  assert.deepEqual([five[0]!.open, five[0]!.close, five[0]!.volume, five[1]!.close], [100, 104, 5, 109]);
});

test('5-20 buildSeries：日 K 近 2 年；週 K 由（還原的）日 K 合；形成中的日 K 一改，這一週與這個月跟著改', () => {
  const history = [
    daily('2024-11-29', 50), daily('2024-12-02', 60),
    daily('2026-11-23', 100), daily('2026-11-24', 100), daily('2026-11-25', 100),
    daily('2026-11-30', 200),
  ];
  const actions = [{ type: 'corporateAction', v: 0, source: 'core', ts: 0, instrument: ID, tradingDay: '2026-11-25', prevClose: 100, referencePrice: 80 }] as const;
  const input = { instrument: ID, adjusted: false, actions: [...actions], minute: [], today: '2026-12-01' } as const;
  const d = buildSeries({ ...input, interval: '1d', daily: history });
  assert.deepEqual(d.map((b) => b.tradingDay), ['2024-12-02', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-30']);
  const adj = buildSeries({ ...input, interval: '1d', adjusted: true, daily: history });
  assert.deepEqual(adj.slice(1).map((b) => b.close), [80, 80, 100, 200], '除息日以前的乘 0.8');
  // 還原週 K：11/23 那一週的開盤是還原後的 80，不是原始週 K 乘因子
  const wk = buildSeries({ ...input, interval: '1w', adjusted: true, daily: history });
  const week = wk.find((b) => b.tradingDay === '2026-11-23')!;
  assert.deepEqual([week.open, week.close], [80, 100]);
  // 形成中的日 K
  const today = formingDaily(ID, '2026-12-01', { open: 210, high: 230, low: 205, close: 220, volume: 7, day: '2026-12-01', dataTs: localToMicros('SIM', '2026-12-01', 10) });
  const w1 = buildSeries({ ...input, interval: '1w', daily: withForming(history, today) }).at(-1)!;
  assert.deepEqual([w1.tradingDay, w1.open, w1.high, w1.close, w1.volume], ['2026-11-30', 200, 230, 220, 17]);
  const m1 = buildSeries({ ...input, interval: '1mo', daily: withForming(history, today) }).at(-1)!;
  assert.deepEqual([m1.tradingDay, m1.close, m1.volume], ['2026-12-01', 220, 7]);
  const later = formingDaily(ID, '2026-12-01', { open: 210, high: 240, low: 205, close: 238, volume: 9, day: '2026-12-01', dataTs: localToMicros('SIM', '2026-12-01', 11) });
  const w2 = buildSeries({ ...input, interval: '1w', daily: withForming(history, later) }).at(-1)!;
  assert.deepEqual([w2.high, w2.close, w2.volume], [240, 238, 19]);
});

test('最新的那一根（即時更新用）：除息在週三、今天週四形成中，還原週 K 與還原月 K 的最後一根和整段算的一樣、不是原始的（審查 R1-M3）', () => {
  // 週一 11/30、週二 12/1 沒事件；週三 12/2 除息（前一天收盤 100、參考價 95）；週四 12/3 形成中
  const history = [daily('2026-11-27', 98), daily('2026-11-30', 99, { open: 99, high: 103 }), daily('2026-12-01', 100, { open: 101, high: 102 }), daily('2026-12-02', 96, { open: 95, high: 97 })];
  const actions = [{ type: 'corporateAction' as const, v: 0 as const, source: 'core', ts: localToMicros('SIM', '2026-12-02'), instrument: ID, tradingDay: '2026-12-02', prevClose: 100, referencePrice: 95 }];
  const today = formingDaily(ID, '2026-12-03', { open: 96, high: 96, low: 94, close: 96, volume: 5, day: '2026-12-03', dataTs: localToMicros('SIM', '2026-12-03', 10) });
  const all = withForming(history, today);
  const base = { instrument: ID, actions, today: '2026-12-03', daily: all };
  for (const interval of ['1w', '1mo'] as const) {
    const full = buildSeries({ ...base, interval, adjusted: true, minute: [] }).at(-1)!;
    const latest = latestPeriodBar({ ...base, interval, adjusted: true })!;
    assert.deepEqual(latest, full, interval);
    // 寫死的預期值：週 K 的高是週一的 103 乘 0.95 = 97.85（原始 103）；12 月的月 K 從週二起，高是 12/1 的 102 乘 0.95 = 96.9 與 12/2 的 97 取大（原始 102）
    assert.equal(latest.high, interval === '1w' ? 97.85 : 97, interval);
    assert.notEqual(latestPeriodBar({ ...base, interval, adjusted: false })!.high, latest.high, `${interval} 原始的不一樣`);
  }
  // 日 K：最新一根的因子是 1，還原與原始一樣
  const ohlcv = (b: Bar | undefined) => b && [b.open, b.high, b.low, b.close, b.volume];
  assert.deepEqual(ohlcv(latestPeriodBar({ ...base, interval: '1d', adjusted: true })), [96, 96, 94, 96, 5]);
  assert.deepEqual(ohlcv(latestPeriodBar({ ...base, interval: '1d', adjusted: false })), [96, 96, 94, 96, 5]);
});

// ---- 第一版第一批第 1 段：分 K 快速切換（docs/tasks/first-release-batch1.md） ----

test('B1-1-1 分 K：寫死的 1 分 K 合出 2 分、3 分、15 分；09:00 開盤是第一根；最後一根含 13:29（13:30 收盤的成交在裡面）；跨日不併', () => {
  // 11/30 的 09:00～09:05、13:25～13:29；12/01 的 09:00
  const day1 = [
    ...[0, 1, 2, 3, 4, 5].map((m) => minute('2026-11-30', 9, m, 100 + m)),
    ...[25, 26, 27, 28, 29].map((m) => minute('2026-11-30', 13, m, 200 + m)),
  ];
  const bars = [...day1, minute('2026-12-01', 9, 0, 300)];
  const build = (interval: '2m' | '3m' | '15m') =>
    buildSeries({ instrument: ID, interval, adjusted: false, daily: [], actions: [], minute: bars, today: '2026-12-01' });
  const hm = (b: Bar) => { const d = new Date(b.start / 1000 + 8 * 3600_000); return `${b.tradingDay} ${d.getUTCHours()}:${String(d.getUTCMinutes()).padStart(2, '0')}`; };
  const two = build('2m');
  assert.deepEqual(two.map(hm), ['2026-11-30 9:00', '2026-11-30 9:02', '2026-11-30 9:04', '2026-11-30 13:24', '2026-11-30 13:26', '2026-11-30 13:28', '2026-12-01 9:00']);
  assert.deepEqual(two.map((b) => [b.open, b.close, b.volume]), [[100, 101, 2], [102, 103, 2], [104, 105, 2], [225, 225, 1], [226, 227, 2], [228, 229, 2], [300, 300, 1]]);
  const three = build('3m');
  assert.deepEqual(three.map(hm), ['2026-11-30 9:00', '2026-11-30 9:03', '2026-11-30 13:24', '2026-11-30 13:27', '2026-12-01 9:00']);
  assert.deepEqual(three.map((b) => b.close), [102, 105, 226, 229, 300]);
  const fifteen = build('15m');
  assert.deepEqual(fifteen.map(hm), ['2026-11-30 9:00', '2026-11-30 13:15', '2026-12-01 9:00']);
  assert.deepEqual(fifteen.map((b) => [b.open, b.high, b.low, b.close, b.volume]), [[100, 105, 100, 105, 6], [225, 229, 225, 229, 5], [300, 300, 300, 300, 1]]);
  for (const b of [...two, ...three, ...fifteen]) assert.equal(b.interval === '2m' || b.interval === '3m' || b.interval === '15m', true);
});

test('B1-1-2 自訂的 7 分 K 合得出來（從 09:00 起每 7 分一根）', () => {
  const bars = Array.from({ length: 15 }, (_, i) => minute('2026-12-01', 9, i, 100 + i));
  const seven = buildSeries({ instrument: ID, interval: '7m', adjusted: false, daily: [], actions: [], minute: bars, today: '2026-12-01' });
  assert.deepEqual(seven.map((b) => [b.open, b.close, b.volume]), [[100, 106, 7], [107, 113, 7], [114, 114, 1]]);
});

test('分 K 的天數分三級：不到 5 分 5 天、5 分到不到 60 分 20 天、60 分以上 60 天；寫法不對就丟錯', () => {
  assert.deepEqual(['1m', '2m', '3m', '4m'].map((i) => minuteDays(i as '1m')), [5, 5, 5, 5]);
  assert.deepEqual(['5m', '10m', '15m', '30m', '59m'].map((i) => minuteDays(i as '1m')), [20, 20, 20, 20, 20]);
  assert.deepEqual(['60m', '120m', '240m'].map((i) => minuteDays(i as '1m')), [60, 60, 60]);
  assert.throws(() => minuteDays('241m' as '1m'));
  assert.throws(() => minuteDays('0m' as '1m'));
});

test('isMinute：1～240 的整數分鐘才是分 K；1mo、1d、2.5m、07m 不是', () => {
  for (const i of ['1m', '7m', '240m']) assert.equal(isMinute(i as '1m'), true, i);
  for (const i of ['1mo', '1d', '1w', '2.5m', '07m', '0m', '241m', '-1m']) assert.equal(isMinute(i as '1m'), false, i);
});

test('B1-1-7 rangeByStart：60 個交易日的 1 分 K，找一桶讀陣列的次數不超過 2·log₂n＋4；結果和整檔掃一樣', () => {
  const days: string[] = [];
  for (let d = new Date(Date.UTC(2026, 8, 1)); days.length < 60; d.setUTCDate(d.getUTCDate() + 1)) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) days.push(d.toISOString().slice(0, 10));
  }
  const bars: Bar[] = days.flatMap((day) => Array.from({ length: 270 }, (_, i) => minute(day, 9 + Math.floor(i / 60), i % 60, 100)));
  let reads = 0;
  const counted = new Proxy(bars, { get(target, key, receiver) { if (typeof key === 'string' && /^\d+$/.test(key)) reads++; return Reflect.get(target, key, receiver); } });
  const from = localToMicros('SIM', days[37]!, 10, 15);
  const to = from + 15 * 60_000_000;
  const [i, j] = rangeByStart(counted, from, to);
  const n = bars.length;
  assert.ok(reads <= 2 * Math.log2(n) + 4, `讀了 ${reads} 次（n=${n}）`);
  const scan = bars.flatMap((b, k) => (b.start >= from && b.start < to ? [k] : []));
  assert.deepEqual([i, j], [scan[0], scan.at(-1)! + 1]);
  assert.deepEqual(rangeByStart(bars, to + 365 * 86_400_000_000, to + 366 * 86_400_000_000), [n, n], '找不到時是空的一段');
  assert.deepEqual(rangeByStart([], from, to), [0, 0]);
});

test('B1-1-7 minuteBarAt（資料中心的 barFor）：收到一根 1 分 K 找那一桶，讀陣列的次數不超過 2·log₂n＋4 加那一桶的根數；結果和舊的全掃一樣', () => {
  const days: string[] = [];
  for (let d = new Date(Date.UTC(2026, 8, 1)); days.length < 60; d.setUTCDate(d.getUTCDate() + 1)) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) days.push(d.toISOString().slice(0, 10));
  }
  const bars: Bar[] = days.flatMap((day) => Array.from({ length: 270 }, (_, i) => minute(day, 9 + Math.floor(i / 60), i % 60, 100 + (i % 7), 1 + (i % 3))));
  const n = bars.length;
  const at = localToMicros('SIM', days[37]!, 10, 22);
  for (const [interval, size] of [['15m', 15], ['60m', 60], ['7m', 7]] as const) {
    let reads = 0;
    const counted = new Proxy(bars, { get(target, key, receiver) { if (typeof key === 'string' && /^\d+$/.test(key)) reads++; return Reflect.get(target, key, receiver); } });
    const got = minuteBarAt(counted, interval, at, 'SIM')!;
    assert.ok(reads <= 2 * Math.log2(n) + 4 + size, `${interval} 讀了 ${reads} 次（n=${n}）`);
    // 舊的做法：整檔掃，每一根算一次桶子
    const count = Number.parseInt(interval, 10);
    const start = bucketStart(at, { count, unit: 'm' }, 'SIM');
    const old = mergeBars(bars.filter((b) => bucketStart(b.start, { count, unit: 'm' }, 'SIM') === start), interval)[0];
    assert.deepEqual(got, old, interval);
  }
  // 寫死的例子：10:15～10:29 那一根 15 分 K
  const bar = minuteBarAt(bars, '15m', at, 'SIM')!;
  assert.equal(bar.start, localToMicros('SIM', days[37]!, 10, 15));
  assert.deepEqual([bar.open, bar.high, bar.low, bar.close], [100 + (75 % 7), 106, 100, 100 + (89 % 7)]);
  assert.equal(minuteBarAt(bars, '1m', at, 'SIM'), bars.find((b) => b.start === at));
  assert.equal(minuteBarAt(bars, '1m', at + 1, 'SIM'), undefined, '1 分 K 要剛好對上');
});

test('MA-4 暖機：日 K 範圍以前的幾根另外給（最多到手上有的）；週 K 給範圍以前的整週；分 K 不給；0 根就沒有', () => {
  const history = [
    daily('2024-11-26', 40), daily('2024-11-27', 45), daily('2024-11-29', 50), daily('2024-12-02', 60),
    daily('2026-11-23', 100), daily('2026-11-30', 200),
  ];
  const input = { instrument: ID, adjusted: false, actions: [], minute: [], today: '2026-12-01', daily: history } as const;
  const d = buildSeriesWithWarmup({ ...input, interval: '1d' }, 2);
  assert.deepEqual(d.bars.map((b) => b.tradingDay), ['2024-12-02', '2026-11-23', '2026-11-30']);
  assert.deepEqual(d.warmup.map((b) => b.tradingDay), ['2024-11-27', '2024-11-29']);
  assert.deepEqual(buildSeriesWithWarmup({ ...input, interval: '1d' }, 10).warmup.map((b) => b.close), [40, 45, 50]);
  assert.deepEqual(buildSeriesWithWarmup({ ...input, interval: '1d' }, 0).warmup, []);
  assert.deepEqual(d.bars, buildSeries({ ...input, interval: '1d' }), '畫的那一段和沒有暖機時一樣');
  // 週 K 的範圍是 5 年：今天放到 2029-12-01，範圍從 2024-12-01 起
  const later = { ...input, today: '2029-12-01' } as const;
  const w = buildSeriesWithWarmup({ ...later, interval: '1w' }, 5);
  assert.deepEqual(w.bars, buildSeries({ ...later, interval: '1w' }));
  assert.deepEqual(w.bars.map((b) => b.close), [60, 100, 200]);
  assert.deepEqual(w.warmup.map((b) => [b.open, b.close]), [[40, 50]], '11/26～11/29 那一週合成一根');
  const m = buildSeriesWithWarmup({ instrument: ID, interval: '5m', adjusted: false, daily: [], actions: [], minute: [minute('2026-12-01', 9, 0, 10)], today: '2026-12-01' }, 50);
  assert.equal(m.bars.length, 1);
  assert.deepEqual(m.warmup, []);
});
