// K 線圖要的序列（docs/tasks/skeleton.md 5b）：預設範圍、晚到的成交改同一根（5-6）、形成中的日 K 帶動這一週與這個月（5-20）。
// 預期值都是寫死的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localToMicros } from '@istock/sdk';
import type { Bar } from '@istock/sdk';
import { buildSeries, formingDaily, lastTradingDays, latestPeriodBar, upsertBar, withForming, yearsBefore } from '../src/data/series.ts';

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

test('形成中的日 K：由報價組；沒有成交就沒有；伺服器已經有今天的就用伺服器的', () => {
  const quote = { open: 100, high: 110, low: 95, close: 105, volume: 30, day: '2026-12-01', dataTs: localToMicros('SIM', '2026-12-01', 10) };
  const forming = formingDaily(ID, '2026-12-01', quote)!;
  assert.deepEqual([forming.interval, forming.start, forming.open, forming.high, forming.low, forming.close, forming.volume, forming.final],
    ['1d', localToMicros('SIM', '2026-12-01'), 100, 110, 95, 105, 30, false]);
  assert.equal(formingDaily(ID, '2026-12-01', { ...quote, volume: 0 }), undefined);
  assert.equal(formingDaily(ID, '2026-12-01', { ...quote, close: undefined }), undefined);
  // 報價還是昨天的（換日之後、新的一天的快照或成交到之前）：不組今天的（第二輪審查 R2-M2）
  assert.equal(formingDaily(ID, '2026-12-02', quote), undefined);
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
