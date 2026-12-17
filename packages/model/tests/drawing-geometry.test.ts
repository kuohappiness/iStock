// 畫線第 1 段：價格基準的換算、每種線的幾何、吸附（DR-1-1～DR-1-5、DR-1-7）。
// 預期值都是手算寫死的：台股（與 SIM）一天 270 分鐘；價格是 ×100 的整數；還原因子 = 參考價 ÷ 前一天收盤。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adjustDailyBars, cumulativeFactors, factorTable, localToMicros, venueSchedule } from '@istock/model';
import type { Bar, CorporateAction } from '@istock/model';
import {
  basisConverter, checkDrawing, drawingPricesAt, edgesOf, edgeValueAt, measureOf, MIN_POINT_PRICE, placeDrawing, pointAt, shouldDraw, slotView, tradingMinuteAxis, viewValue,
} from '@istock/model/drawing';
import type { Drawing, DrawingContext, PlacedDrawing, SlotView } from '@istock/model/drawing';

const at = (day: string, h: number, m = 0, s = 0) => localToMicros('SIM', day, h, m, s);
const MIN = 60_000_000;
const near = (actual: number | undefined, expected: number, what: string, eps = 1e-6) =>
  assert.ok(actual !== undefined && Math.abs(actual - expected) <= eps, `${what}：${actual} 不是 ${expected}`);

const drawing = (over: Partial<Drawing>): Drawing => ({
  type: 'annotation', v: 0, id: 'test-line-0001', instrument: 'SIM:9101', kind: 'trend', basis: 'raw',
  points: [], style: { color: 'c1', width: 1, dash: 'solid' }, intervals: 'all', locked: false, hidden: false, revision: 0, updatedAt: 0, ...over,
});
const context = (schedule = venueSchedule('SIM'), actions: CorporateAction[] = []): DrawingContext => {
  const axis = tradingMinuteAxis(schedule);
  return { axis, basis: basisConverter(axis, { actions }) };
};
const minuteStarts = (days: string[], step: number) => days.flatMap((d) => Array.from({ length: Math.ceil(270 / step) }, (_, k) => at(d, 9) + k * step * MIN));
const dayStarts = (days: string[]) => days.map((d) => at(d, 0));
/** 圖上 t 那一刻的線價（第一條邊）：照擺好的錨點連直線、再套基準的式子。 */
const valueOnView = (placed: PlacedDrawing, view: SlotView, t: number) => {
  const x = view.slotOf(t);
  const v = edgeValueAt(placed.edges[0]!, x);
  return v === undefined ? undefined : viewValue(placed, x, v);
};

const MON = '2026-03-02';
const TUE = '2026-03-03';
const WED = '2026-03-04';

test('DR-1-1 同一條趨勢線在 1 分、5 分、日 K 上，兩個錨點之間任何一刻的線價都一樣', () => {
  const ctx = context();
  // 星期一 10:00 的 100.00 到星期三 12:00 的 106.00：之間 2 天 × 270 + 120 = 660 交易分鐘
  const line = drawing({ points: [{ t: at(MON, 10), p: 10000 }, { t: at(WED, 12), p: 10600 }] });
  const days = [MON, TUE, WED];
  const views = [slotView(ctx.axis, '1m', minuteStarts(days, 1)), slotView(ctx.axis, '5m', minuteStarts(days, 5)), slotView(ctx.axis, '1d', dayStarts(days))];
  const moments: [number, number][] = [
    [at(MON, 10), 10000],
    [at(MON, 13, 29), 10000 + (600 * 209) / 660],
    [at(TUE, 9, 30), 10000 + (600 * 240) / 660], // 星期一 210 + 星期二 30
    [at(TUE, 11, 47, 30), 10000 + (600 * 377.5) / 660],
    [at(WED, 9), 10000 + (600 * 480) / 660],
    [at(WED, 12), 10600],
  ];
  for (const [t, expected] of moments) {
    near(drawingPricesAt(line, t, ctx)[0], expected, `交易分鐘 ${t}`, 0.01);
    for (const view of views) {
      const placed = placeDrawing(line, view, ctx, 'raw')!;
      near(valueOnView(placed, view, t), expected, `${view.interval} ${t}`, 0.01); // 0.01 是一個升降單位（1）的百分之一
    }
  }
});

test('DR-1-2 跨週末、跨連假延伸的線，線價和沒有假日時相同交易分鐘數的線一樣', () => {
  // 台股的表：2026-02-12～02-20 春節休市（02-14、15 是週末）。沒有假日的對照組用 SIM（星期一到五都開）
  const tw = context(venueSchedule('TWSE'));
  const plain = context(venueSchedule('SIM'));
  const points = [{ t: at('2026-02-09', 10), p: 10000 }, { t: at('2026-02-11', 10), p: 10540 }]; // 540 分鐘漲 5.40 → 每分鐘 1
  const line = drawing({ points, style: { color: 'c1', width: 1, dash: 'solid', extend: 'right' } });
  // 02-11 10:00 之後 270 交易分鐘：台股是連假後的 02-23 10:00；SIM 是隔天 02-12 10:00
  near(drawingPricesAt(line, at('2026-02-23', 10), tw)[0], 10810, '連假後');
  near(drawingPricesAt(line, at('2026-02-12', 10), plain)[0], 10810, '沒有假日');
  // 跨週末：02-06（五）到 02-09（一）
  const back = drawing({ points: [{ t: at('2026-02-05', 13), p: 10000 }, { t: at('2026-02-06', 13), p: 10270 }], style: { color: 'c1', width: 1, dash: 'solid', extend: 'right' } });
  near(drawingPricesAt(back, at('2026-02-09', 13), tw)[0], 10540, '週末');
  // 日 K 上往未來延伸：連假後那一根的位置也照交易日排（一根 = 270 分鐘），螢幕上的直線和交易分鐘算的一樣
  const view = slotView(tw.axis, '1d', dayStarts(['2026-02-09', '2026-02-10', '2026-02-11']));
  const placed = placeDrawing(line, view, tw, 'raw')!;
  near(valueOnView(placed, view, at('2026-02-23', 10)), 10810, '日 K 圖上連假後');
  near(view.slotOf(at('2026-02-23', 10)), 3 - 0.5 + 60 / 270, '連假後是下一根');
});

// ---- 價格基準 ----

const dailyBar = (day: string, o: number, h: number, l: number, c: number): Bar => ({
  type: 'bar', v: 0, source: 'core', instrument: 'SIM:9101', interval: '1d', ts: at(day, 14), start: at(day, 0), tradingDay: day,
  open: o, high: h, low: l, close: c, volume: 1000, final: true,
});
const DAYS = ['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06', '2026-03-09', '2026-03-10'];
const BARS = [
  dailyBar(DAYS[0]!, 10000, 10200, 9900, 10100),
  dailyBar(DAYS[1]!, 10100, 10500, 10050, 10400),
  dailyBar(DAYS[2]!, 9800, 9900, 9700, 9850), // 03-04 除息：前一天收 104.00、參考價 98.80（因子 0.95）
  dailyBar(DAYS[3]!, 9850, 10000, 9800, 9950),
  dailyBar(DAYS[4]!, 9950, 10100, 9600, 9700),
  dailyBar(DAYS[5]!, 9700, 9800, 9650, 9750),
  dailyBar(DAYS[6]!, 9750, 9900, 9700, 9880),
];
const EVENT1 = { type: 'corporateAction', v: 0, instrument: 'SIM:9101', source: 'sim', ts: 0, tradingDay: '2026-03-04', prevClose: 10400, referencePrice: 9880 } as CorporateAction;
const EVENT2 = { ...EVENT1, tradingDay: '2026-03-09', prevClose: 9700, referencePrice: 9312 } as CorporateAction; // 因子 0.96

test('還原的因子：畫線用的和還原日 K 用的逐位元相同', () => {
  const actions = [EVENT2, EVENT1];
  const table = factorTable(actions);
  const factors = cumulativeFactors(BARS, actions);
  BARS.forEach((bar, i) => assert.equal(table.factorFor(bar.tradingDay), factors[i]));
  near(table.factorFor('2026-03-03'), 0.912, '兩個事件之前');
  near(table.factorFor('2026-03-05'), 0.96, '兩個事件之間');
  assert.equal(table.factorFor('2026-03-09'), 1, '最後一個事件當天');
  assert.equal(factorTable([]).factorFor('2026-03-03'), 1);
});

test('DR-1-3 還原圖畫的線，換到原始圖兩端還貼著同兩根 K 棒的同一個價位；多一次除權息，線跟著 K 棒移動', () => {
  const ctx1 = context(venueSchedule('SIM'), [EVENT1]);
  const adjusted1 = adjustDailyBars(BARS, [EVENT1]);
  const rawView = slotView(ctx1.axis, '1d', BARS.map((b) => b.start));
  // 在還原日 K 上，從 03-03 的最高價（日 K 中心）畫到 03-06 的最低價：存的是原始價格
  const t0 = at(DAYS[1]!, 11, 15);
  const t1 = at(DAYS[4]!, 11, 15);
  const p0 = pointAt(rawView, rawView.slotOf(t0), adjusted1[1]!.high, 'adjusted', ctx1)!;
  const p1 = pointAt(rawView, rawView.slotOf(t1), adjusted1[4]!.low, 'adjusted', ctx1)!;
  near(p0.p, 10500, '03-03 的最高價存成原始價格 105.00');
  near(p1.p, 9600, '03-06 在除息之後，原始和還原一樣');
  assert.equal(p0.t, t0);
  const line = drawing({ basis: 'adjusted', points: [p0, p1] });
  // 原始圖：兩端在同兩根（第 1、4 根的中心）、同一個價位（那兩根原始的最高、最低）
  const onRaw = placeDrawing(line, rawView, ctx1, 'raw')!;
  near(onRaw.anchors[0]!.x, 1, '起點在第 1 根');
  near(onRaw.anchors[1]!.x, 4, '終點在第 4 根');
  near(viewValue(onRaw, 1, onRaw.anchors[0]!.v), 10500, '起點貼著原始的最高價');
  near(viewValue(onRaw, 4, onRaw.anchors[1]!.v), 9600, '終點貼著原始的最低價');
  // 線上每一點都貼著和還原圖上同一批 K 棒：除息前的那一段在原始圖上高 1/0.95 倍，除息那天跟著 K 棒跳下來
  const onAdj = placeDrawing(line, rawView, ctx1, 'adjusted')!;
  const mid = at(DAYS[1]!, 13); // 除息前一天
  near(valueOnView(onRaw, rawView, mid)! * 0.95, valueOnView(onAdj, rawView, mid)!, '除息前：原始 × 因子 = 還原');
  near(valueOnView(onRaw, rawView, at(DAYS[3]!, 10))!, valueOnView(onAdj, rawView, at(DAYS[3]!, 10))!, '除息後兩種圖一樣');
  assert.equal(onRaw.pieces.length, 2, '原始圖上分兩段（除息那天開盤換式子）');
  near(onRaw.pieces[1]!.from, 2 - 0.5, '第二段從除息那一根的開頭');
  // 多一次除權息（03-09，因子 0.96）：還原圖上以前的 K 棒都往下移，線的錨點跟著移，還是貼著那兩根的最高、最低
  const ctx2 = context(venueSchedule('SIM'), [EVENT1, EVENT2]);
  const adjusted2 = adjustDailyBars(BARS, [EVENT1, EVENT2]);
  const onAdj2 = placeDrawing(line, rawView, ctx2, 'adjusted')!;
  near(viewValue(onAdj2, 1, onAdj2.anchors[0]!.v), adjusted2[1]!.high, '起點貼著新的還原最高價', 1e-9);
  near(viewValue(onAdj2, 4, onAdj2.anchors[1]!.v), adjusted2[4]!.low, '終點貼著新的還原最低價', 1e-9);
  near(adjusted2[1]!.high, 10500 * 0.95 * 0.96, '（新的還原最高價是 105.00 × 0.95 × 0.96）');
  // 原始圖上不變
  const onRaw2 = placeDrawing(line, rawView, ctx2, 'raw')!;
  near(viewValue(onRaw2, 1, onRaw2.anchors[0]!.v), 10500, '原始圖上的起點不變');
});

test('設計 4.2 的例子：還原日 K 上貼著 9 月高點 600 元的水平線，12 月除息 3% 後跟著變成 582 元', () => {
  const sep = '2026-09-23';
  const dec = { ...EVENT1, tradingDay: '2026-12-10', prevClose: 10000, referencePrice: 9700 } as CorporateAction;
  const line = drawing({ kind: 'hline', basis: 'adjusted', points: [{ t: at(sep, 11, 15), p: 60000 }] });
  const before = context(venueSchedule('SIM'), []);
  const after = context(venueSchedule('SIM'), [dec]);
  near(drawingPricesAt(line, at('2026-12-01', 10), before, 'adjusted')[0], 60000, '除息前');
  near(drawingPricesAt(line, at('2026-12-01', 10), after, 'adjusted')[0], 58200, '除息後，還原圖上');
  near(drawingPricesAt(line, at('2026-12-11', 10), after, 'raw')[0], 58200, '除息後的今天，原始價格（和還原一樣）');
  near(drawingPricesAt(line, at('2026-12-01', 10), after, 'raw')[0], 60000, '除息前那幾天在原始圖上還是 600');
});

test('DR-1-4 固定價格的水平線：除權息前後在原始圖上的價格不變，每一種圖都在同一個價位', () => {
  const line = drawing({ kind: 'hline', basis: 'adjusted', points: [{ p: 55000 }] });
  const t = at('2026-03-03', 10);
  for (const actions of [[], [EVENT1], [EVENT1, EVENT2]]) {
    const ctx = context(venueSchedule('SIM'), actions);
    assert.deepEqual(drawingPricesAt(line, t, ctx, 'raw'), [55000]);
    assert.deepEqual(drawingPricesAt(line, t, ctx, 'adjusted'), [55000]);
    const view = slotView(ctx.axis, '1d', BARS.map((b) => b.start));
    for (const basis of ['raw', 'adjusted'] as const) {
      const placed = placeDrawing(line, view, ctx, basis)!;
      for (const x of [0, 3, 6, 20]) assert.equal(viewValue(placed, x, placed.anchors[0]!.v), 55000, `${basis} x ${x}`);
    }
  }
});

test('期貨連續月：格式收、換算的介面留著；還沒有連續月的資料時換不了（不畫、不算）', () => {
  const ctx = context();
  const line = drawing({ basis: 'futures-continuous', points: [{ t: at(MON, 10), p: 2000000 }, { t: at(WED, 10), p: 2010000 }] });
  assert.deepEqual(drawingPricesAt(line, at(TUE, 10), ctx), []);
  assert.equal(placeDrawing(line, slotView(ctx.axis, '1d', dayStarts([MON, TUE, WED])), ctx, 'raw'), undefined);
  // 有連續月的價差時（台指期那一段提供）：較早的月份加上換月的價差。這裡用一個假的：星期三開盤換月，之前 +50.00
  const axis = tradingMinuteAxis(venueSchedule('SIM'));
  const roll = at(WED, 9);
  const withRoll: DrawingContext = {
    axis,
    basis: basisConverter(axis, { continuous: { offsetAt: (t) => (t < roll ? 5000 : 0), changesBetween: (a, b) => (roll > a && roll <= b ? [roll] : []) } }),
  };
  // 連續月圖上從 星期一 10:00 的 20,050（原始 20,000 + 50）畫到 星期三 10:00 的 20,100（換月之後，原始就是 20,100）
  near(drawingPricesAt(line, at(TUE, 10), withRoll, 'futures-continuous')[0], 2000000 + 5000 + (5000 * 270) / 540, '連續月圖上的中點');
  near(drawingPricesAt(line, at(TUE, 10), withRoll, 'raw')[0], 2000000 + (5000 * 270) / 540, '換回原始（換月前減掉價差）');
  // 擺到原始圖上：換月前那一段減掉價差、換月那一刻起不減
  const view = slotView(axis, '1d', dayStarts([MON, TUE, WED]));
  const placed = placeDrawing(line, view, withRoll, 'raw')!;
  near(viewValue(placed, 0, placed.anchors[0]!.v), 2000000, '星期一的錨點在原始圖上');
  near(viewValue(placed, 2, placed.anchors[1]!.v), 2010000, '星期三的錨點在原始圖上');
});

// ---- 吸附 ----

test('DR-1-5 吸附日 K 最高價的錨點，換到 5 分 K 落在當天最高那一根；那天沒有分 K 時落在那天第一根', () => {
  const ctx = context();
  const starts = minuteStarts([MON, TUE], 5); // 108 根，星期二的第一根是第 54 根
  const high = new Float64Array(starts.length).fill(10000);
  high[54 + 17] = 10500; // 星期二 10:25 那一根是當天最高
  high[54 + 40] = 10500; // 12:20 那一根一樣高：落在第一根
  high[20] = 10900; // 星期一比較高，不算
  const view = slotView(ctx.axis, '5m', starts);
  const point = { t: at(TUE, 11, 15), p: 10500, snap: { at: 'high', span: '1d' } } as const;
  const line = drawing({ kind: 'hline', points: [point] });
  const placed = placeDrawing(line, view, ctx, 'raw', { high })!;
  assert.equal(placed.anchors[0]!.x, 54 + 17, '當天最高的第一根');
  // 最低價：星期二最低的那一根
  const low = new Float64Array(starts.length).fill(9900);
  low[54 + 3] = 9800;
  const lowLine = drawing({ kind: 'hline', points: [{ ...point, p: 9800, snap: { at: 'low', span: '1d' } }] });
  assert.equal(placeDrawing(lowLine, view, ctx, 'raw', { low })!.anchors[0]!.x, 54 + 3);
  // 開、收：當天第一根、最後一根
  const openLine = drawing({ kind: 'hline', points: [{ ...point, snap: { at: 'open', span: '1d' } }] });
  const closeLine = drawing({ kind: 'hline', points: [{ ...point, snap: { at: 'close', span: '1d' } }] });
  assert.equal(placeDrawing(openLine, view, ctx, 'raw', { open: high })!.anchors[0]!.x, 54);
  assert.equal(placeDrawing(closeLine, view, ctx, 'raw', { close: high })!.anchors[0]!.x, 107);
  // 那天的 5 分 K 還沒載入（圖上只有星期三）：落在星期二第一根（往前第 54 根）的中心
  const later = slotView(ctx.axis, '5m', minuteStarts([WED], 5));
  assert.equal(placeDrawing(line, later, ctx, 'raw', { high: new Float64Array(54).fill(1) })!.anchors[0]!.x, -54);
  // 價格有 NaN（那一根沒有資料）的跳過；吸附的週期寫壞了（沒檢查過的線）就照 t 擺
  const withNaN = Float64Array.from(high);
  withNaN[54] = Number.NaN;
  withNaN[54 + 17] = Number.NaN;
  assert.equal(placeDrawing(line, view, ctx, 'raw', { high: withNaN })!.anchors[0]!.x, 54 + 40, 'NaN 的那一根不算');
  const bogus = drawing({ kind: 'hline', points: [{ ...point, snap: { at: 'high', span: 'bogus' } }] });
  near(placeDrawing(bogus, view, ctx, 'raw', { high })!.anchors[0]!.x, view.slotOf(point.t), '週期寫壞了照 t');
  // 那天在已載入的範圍之後（今天的還沒來，圖上只有星期一）：也先落在那天第一根（第 54 根）
  const before = slotView(ctx.axis, '5m', minuteStarts([MON], 5));
  assert.equal(placeDrawing(line, before, ctx, 'raw', { high: new Float64Array(54).fill(1) })!.anchors[0]!.x, 54);
  // 那天只載入了後半（圖的第一根是星期二 11:00）：還不知道當天最高在哪，也先落在那天第一根（往前第 24 根）
  const partStarts = minuteStarts([TUE, WED], 5).slice(24);
  const partHigh = new Float64Array(partStarts.length).fill(10000);
  partHigh[3] = 10200; // 載入的那幾根裡最高的，不是當天最高
  const part = slotView(ctx.axis, '5m', partStarts);
  assert.equal(placeDrawing(line, part, ctx, 'raw', { high: partHigh })!.anchors[0]!.x, -24);
  // 那天在已載入的範圍中間、卻一根都沒有（那天沒有資料）：照 t 擺在缺口上，和沒吸附的一樣
  const holeStarts = minuteStarts([MON, WED], 5);
  const hole = slotView(ctx.axis, '5m', holeStarts);
  const holeX = placeDrawing(line, hole, ctx, 'raw', { high: new Float64Array(holeStarts.length).fill(1) })!.anchors[0]!.x;
  assert.equal(holeX, hole.slotOf(point.t));
  assert.equal(holeX, 54 - 0.5);
  // 日 K（和吸附的週期一樣）與週 K（比較粗）照 t 擺：日 K 那一根的中心
  const daily = slotView(ctx.axis, '1d', dayStarts([MON, TUE, WED]));
  assert.equal(placeDrawing(line, daily, ctx, 'raw', { high: new Float64Array(3).fill(1) })!.anchors[0]!.x, 1);
  // 日 K 上照 t 的比例擺（t 不在中心時也不會被拉到中心）
  const offCenter = drawing({ kind: 'hline', points: [{ ...point, t: at(TUE, 10) }] });
  near(placeDrawing(offCenter, daily, ctx, 'raw', { high: new Float64Array(3).fill(1) })!.anchors[0]!.x, 1 - 0.5 + 60 / 270, '日 K 上照 t');
  // 沒給價格（畫線模組還沒拿到開高低收）也照 t 擺
  near(placeDrawing(line, view, ctx, 'raw')!.anchors[0]!.x, view.slotOf(at(TUE, 11, 15)), '沒給價格');
  // 價格不變：存的原始價格
  assert.equal(placed.anchors[0]!.v, 10500);
});

test('吸附週 K 的最高價：換到日 K 落在那一週最高的那一天；那一週中間除息時照畫的那種圖比', () => {
  const ctx = context(venueSchedule('SIM'), [EVENT1]);
  const view = slotView(ctx.axis, '1d', BARS.map((b) => b.start));
  // 原始圖上 03-03 最高（105.00），還原圖上 03-03 是 99.75、03-06 是 101.00：在還原的週 K 吸的，換到原始日 K 要落在 03-06
  const highRaw = Float64Array.from(BARS.map((b) => b.high));
  const line = drawing({ kind: 'hline', basis: 'adjusted', points: [{ t: at(DAYS[2]!, 12), p: 10100, snap: { at: 'high', span: '1w' } }] });
  assert.equal(placeDrawing(line, view, ctx, 'raw', { high: highRaw })!.anchors[0]!.x, 4);
  // 在原始的週 K 吸的（存的價格就是那一週的最高 105.00）：03-03
  const rawLine = drawing({ ...line, basis: 'raw', points: [{ ...line.points[0]!, p: 10500 }] });
  assert.equal(placeDrawing(rawLine, view, ctx, 'raw', { high: highRaw })!.anchors[0]!.x, 1, '在原始的週 K 吸的：03-03');
});

test('backlog 第 1 段 S4：吸在還沒收完的那一根（盤中吸今天的最高，之後又創新高），錨點留在高點等於存的價格的那一根', () => {
  const ctx = context(venueSchedule('SIM'), []);
  const starts = minuteStarts([TUE], 5);
  const view = slotView(ctx.axis, '5m', starts);
  // 10:00 那一根的高點 105.00 時在日 K 吸了當天最高；之後 11:00 那一根創新高 106.00
  const high = new Float64Array(starts.length).fill(10000);
  high[12] = 10500;
  high[24] = 10600;
  const line = drawing({ kind: 'hline', points: [{ t: at(TUE, 11, 15), p: 10500, snap: { at: 'high', span: '1d' } }] });
  assert.equal(placeDrawing(line, view, ctx, 'raw', { high })!.anchors[0]!.x, 12, '留在 105.00 那一根，不搬到新高');
  // 存的價格對不到任何一根（資料的切法不同、或被修正過）：照當天最高的那一根
  const off = drawing({ kind: 'hline', points: [{ t: at(TUE, 11, 15), p: 10550, snap: { at: 'high', span: '1d' } }] });
  assert.equal(placeDrawing(off, view, ctx, 'raw', { high })!.anchors[0]!.x, 24);
  // 最低一樣
  const low = new Float64Array(starts.length).fill(10000);
  low[3] = 9800;
  low[30] = 9700;
  const lowLine = drawing({ kind: 'hline', points: [{ t: at(TUE, 11, 15), p: 9800, snap: { at: 'low', span: '1d' } }] });
  assert.equal(placeDrawing(lowLine, view, ctx, 'raw', { low })!.anchors[0]!.x, 3);
});

test('backlog 第 1 段 S7：價格軸拉到 0 以下時，圖上的點換成錨點的價格夾在最小的單位（格式要大於 0）', () => {
  const ctx = context(venueSchedule('SIM'), []);
  const view = slotView(ctx.axis, '1d', dayStarts(['2026-03-02', '2026-03-03']));
  assert.equal(pointAt(view, 0, -250, 'raw', ctx)!.p, MIN_POINT_PRICE);
  assert.equal(pointAt(view, 0, 0, 'raw', ctx)!.p, MIN_POINT_PRICE);
  assert.equal(pointAt(view, 0, 12345, 'raw', ctx)!.p, 12345);
  const d = drawing({ kind: 'hline', points: [{ ...pointAt(view, 0, -250, 'raw', ctx)! }] });
  assert.equal(checkDrawing(d).ok, true);
});

test('吸附週 K、那一週除息兩次：每一根用它那一段的式子比；原始畫、看還原圖也一樣', () => {
  // 03-03 與 03-05 各除息一次，因子都是 0.95。原始的最高價 100、98、97、94、93
  const e1 = { ...EVENT1, tradingDay: '2026-03-03', prevClose: 10000, referencePrice: 9500 } as CorporateAction;
  const e2 = { ...EVENT1, tradingDay: '2026-03-05', prevClose: 10000, referencePrice: 9500 } as CorporateAction;
  const ctx = context(venueSchedule('SIM'), [e1, e2]);
  const days = ['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06'];
  const view = slotView(ctx.axis, '1d', dayStarts(days));
  const highRaw = Float64Array.from([10000, 9800, 9700, 9400, 9300]);
  // 還原：星期一 × 0.9025 = 90.25、星期二 × 0.95 = 93.10、星期三 92.15、星期四 94.00、星期五 93.00
  const highAdj = Float64Array.from([9025, 9310, 9215, 9400, 9300]);
  const point = { t: at('2026-03-04', 12), p: 9400, snap: { at: 'high', span: '1w' } } as const;
  // 還原的週 K 吸的、看原始日 K：還原圖上最高的是星期四
  const adjLine = drawing({ kind: 'hline', basis: 'adjusted', points: [point] });
  assert.equal(placeDrawing(adjLine, view, ctx, 'raw', { high: highRaw })!.anchors[0]!.x, 3);
  // 原始的週 K 吸的、看還原日 K：原始圖上最高的是星期一
  const rawLine = drawing({ kind: 'hline', basis: 'raw', points: [{ ...point, p: 10000 }] });
  assert.equal(placeDrawing(rawLine, view, ctx, 'adjusted', { high: highAdj })!.anchors[0]!.x, 0);
  // 同一種圖：直接比
  assert.equal(placeDrawing(adjLine, view, ctx, 'adjusted', { high: highAdj })!.anchors[0]!.x, 3);
  assert.equal(placeDrawing(rawLine, view, ctx, 'raw', { high: highRaw })!.anchors[0]!.x, 0);
});

test('吸附只看整根在那一期裡的 K 棒：60 分 K 吸的、看 7 分 K，跨過那一期結尾的那一根不算', () => {
  const ctx = context();
  // 7 分 K 一天 39 根：09:56～10:03（第 8 根）跨過 10:00，10:59～11:06（第 17 根）跨過 11:00
  const starts = Array.from({ length: 39 }, (_, k) => at(MON, 9) + k * 7 * MIN);
  const high = new Float64Array(39).fill(100);
  high[17] = 300; // 跨出那一期的那一根最高：不算
  high[8] = 300; // 跨進那一期的那一根也不算
  high[12] = 200; // 10:24～10:31
  const view = slotView(ctx.axis, '7m', starts);
  const line = drawing({ kind: 'hline', points: [{ t: at(MON, 10, 30), p: 200, snap: { at: 'high', span: '60m' } }] });
  assert.equal(placeDrawing(line, view, ctx, 'raw', { high })!.anchors[0]!.x, 12);
});

// ---- 每種線 ----

test('DR-1-7 伺服器那一側不靠畫面就能算：給一條線與一個時刻，回傳線價（每種線）', () => {
  const ctx = context(venueSchedule('TWSE'));
  const ext = (extend: 'none' | 'left' | 'right' | 'both') => ({ color: 'c1', width: 1, dash: 'solid', extend }) as const;
  const a = { t: at(MON, 10), p: 10000 };
  const b = { t: at(TUE, 10), p: 10270 }; // 270 分鐘漲 2.70：每分鐘 1
  const c = { t: at(MON, 13), p: 10500 };
  const t = (day: string, h: number, m = 0) => at(day, h, m);
  const prices = (d: Drawing, when: number) => drawingPricesAt(d, when, ctx);
  // 趨勢線：沒延伸時兩端以外沒有線價
  assert.deepEqual(prices(drawing({ points: [a, b] }), t(MON, 12)), [10120]);
  assert.deepEqual(prices(drawing({ points: [a, b] }), t(WED, 10)), []);
  assert.deepEqual(prices(drawing({ points: [a, b], style: ext('right') }), t(WED, 10)), [10540]);
  // 往前延伸：02-27 是補假（台股的表），往前 270 分鐘是 02-26 10:00
  assert.deepEqual(prices(drawing({ points: [a, b], style: ext('left') }), t('2026-02-26', 10)), [9730]);
  assert.deepEqual(prices(drawing({ points: [a, b], style: ext('left') }), t('2026-02-27', 10)), [9940]);
  assert.deepEqual(prices(drawing({ points: [a, b], style: ext('left') }), t(WED, 10)), []);
  // 射線：從第一點往第二點那邊延伸；第二點在前面時往前延伸
  assert.deepEqual(prices(drawing({ kind: 'ray', points: [a, b] }), t(WED, 10)), [10540]);
  assert.deepEqual(prices(drawing({ kind: 'ray', points: [a, b] }), t('2026-02-26', 10)), []);
  assert.deepEqual(prices(drawing({ kind: 'ray', points: [b, a] }), t('2026-02-26', 10)), [9730]);
  // 水平線：哪一刻都一樣
  assert.deepEqual(prices(drawing({ kind: 'hline', points: [a] }), t('2027-06-01', 10)), [10000]);
  // 通道：底線與通過第三點的平行線（星期一 13:00 底線是 101.80，第三點在它上方 3.20）
  assert.deepEqual(prices(drawing({ kind: 'channel', points: [a, b, c] }), t(MON, 12)), [10120, 10440]);
  // 矩形：時間範圍內回上下兩條邊；延伸到右邊時之後也有
  assert.deepEqual(prices(drawing({ kind: 'rect', points: [a, { ...b, p: 9500 }] }), t(MON, 12)), [10000, 9500]);
  assert.deepEqual(prices(drawing({ kind: 'rect', points: [a, { ...b, p: 9500 }] }), t(WED, 12)), []);
  assert.deepEqual(prices(drawing({ kind: 'rect', points: [a, { ...b, p: 9500 }], style: ext('right') }), t(WED, 12)), [10000, 9500]);
  // 垂直的趨勢線（兩點同一刻）、文字、量尺、買賣點：沒有線價
  assert.deepEqual(prices(drawing({ points: [a, { ...a, p: 11000 }] }), a.t), []);
  assert.deepEqual(prices(drawing({ kind: 'text', points: [a], text: '自編' }), a.t), []);
  assert.deepEqual(prices(drawing({ kind: 'measure', points: [a, b] }), t(MON, 12)), []);
  assert.deepEqual(prices(drawing({ kind: 'mark', points: [a], side: 'buy' }), a.t), []);
});

test('擺到圖上：延伸的邊、通道的平行線、矩形；60 分 K 上錨點照比例、之間連直線', () => {
  const ctx = context();
  const a = { t: at(MON, 10), p: 10000 };
  const b = { t: at(TUE, 10), p: 10270 };
  const sixty = slotView(ctx.axis, '60m', [MON, TUE].flatMap((d) => [9, 10, 11, 12, 13].map((h) => at(d, h))));
  const placed = placeDrawing(drawing({ kind: 'channel', points: [a, b, { t: at(MON, 13, 15), p: 10500 }], style: { color: 'c1', width: 1, dash: 'solid', extend: 'right' } }), sixty, ctx, 'raw')!;
  near(placed.anchors[0]!.x, 0.5, '星期一 10:00 是第 1 根的開頭');
  near(placed.anchors[1]!.x, 5.5, '星期二 10:00');
  near(placed.anchors[2]!.x, 4, '13:15 是半小時那一根的中間');
  assert.equal(placed.edges.length, 2);
  assert.equal(placed.edges[0]!.to, Infinity);
  // 平行線通過第三點：圖上 x = 4 那一點的價格是 105.00
  near(edgeValueAt(placed.edges[1]!, 4), 10500, '平行線通過第三點');
  near(edgeValueAt(placed.edges[0]!, 4), 10000 + (270 * 3.5) / 5, '底線在 x = 4（直線：每根 54）');
  const edges = edgesOf({ kind: 'rect', style: { color: 'c1', width: 1, dash: 'solid' } }, [{ x: 5, v: 1 }, { x: 2, v: 3 }]);
  assert.deepEqual(edges.map((e) => [e.from, e.to, e.v0]), [[2, 5, 1], [2, 5, 3]]);
});

test('量尺：漲跌、漲跌幅、幾根、經過幾天（日曆天）', () => {
  const ctx = context();
  const view = slotView(ctx.axis, '1d', dayStarts(['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06', '2026-03-09']));
  const line = drawing({ kind: 'measure', points: [{ t: at('2026-03-02', 11, 15), p: 10000 }, { t: at('2026-03-09', 11, 15), p: 12000 }] });
  const placed = placeDrawing(line, view, ctx, 'raw')!;
  assert.deepEqual(measureOf(line, placed, ctx), { change: 2000, percent: 20, bars: 5, days: 7 });
});

test('要不要畫：藏起來的不畫；自己勾的週期照勾的；all 的太短（8 點以下）不畫，一個錨點的不看長度', () => {
  const trend = drawing({ points: [] });
  assert.equal(shouldDraw(trend, '1d', 8), true);
  assert.equal(shouldDraw(trend, '1d', 7.9), false);
  assert.equal(shouldDraw({ ...trend, hidden: true }, '1d', 100), false);
  assert.equal(shouldDraw({ ...trend, intervals: ['1d'] }, '1d', 1), true);
  assert.equal(shouldDraw({ ...trend, intervals: ['1d'] }, '5m', 100), false);
  assert.equal(shouldDraw({ ...trend, kind: 'hline' }, '1mo', 0), true);
  assert.equal(shouldDraw({ ...trend, kind: 'mark' }, '1mo', 0), true);
});

test('圖上的一點 → 錨點（時間與原始價格）→ 擺回同一點', () => {
  const ctx = context(venueSchedule('SIM'), [EVENT1]);
  const view = slotView(ctx.axis, '1d', BARS.map((b) => b.start));
  for (const [x, price] of [[0.3, 9900], [2, 10000], [3.75, 12345.5], [8.2, 9000]] as const) {
    const p = pointAt(view, x, price, 'adjusted', ctx)!;
    const placed = placeDrawing(drawing({ kind: 'hline', basis: 'adjusted', points: [p] }), view, ctx, 'adjusted')!;
    near(placed.anchors[0]!.x, x, `x ${x}`, 1e-6);
    near(viewValue(placed, x, placed.anchors[0]!.v), price, `價格 ${price}`, 1e-6);
  }
});

// ---- 第 1 輪獨立查核補的 ----

test('看別種圖時，最後一根之後的除權息也套上：週、月、日、1 分 K 延伸到除權息之後，和伺服器算的一樣（錨點在已載入的範圍外）', () => {
  // 03-19（四）除息，因子 0.9。還原圖上 2 月畫的水平趨勢線（原始 100.00 → 還原 90.00），往右延伸
  const ev = { ...EVENT1, tradingDay: '2026-03-19', prevClose: 10000, referencePrice: 9000 } as CorporateAction;
  const ctx = context(venueSchedule('SIM'), [ev]);
  const line = drawing({ basis: 'adjusted', points: [{ t: at('2026-02-02', 10), p: 10000 }, { t: at('2026-02-03', 10), p: 10000 }], style: { color: 'c1', width: 1, dash: 'solid', extend: 'right' } });
  const weekdays = (from: string, to: string) => {
    const out: string[] = [];
    for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
      if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
    }
    return out;
  };
  const views = [
    // 週 K 最後一根是 03-16 那一週（中心 03-18 11:15，除息在它之後）
    slotView(ctx.axis, '1w', ['2026-02-02', '2026-02-09', '2026-02-16', '2026-02-23', '2026-03-02', '2026-03-09', '2026-03-16'].map((d) => at(d, 0))),
    // 月 K 最後一根是三月（中心在月中，除息在它之後）
    slotView(ctx.axis, '1mo', ['2026-01-01', '2026-02-02', '2026-03-02'].map((d) => at(d, 0))),
    // 日 K 除息那一根還沒來
    slotView(ctx.axis, '1d', dayStarts(weekdays('2026-03-02', '2026-03-18'))),
    // 1 分 K 最後一根是前一天 13:29
    slotView(ctx.axis, '1m', minuteStarts(['2026-03-18'], 1)),
  ];
  for (const t of [at('2026-03-19', 10), at('2026-03-20', 12), at('2026-03-25', 10)]) {
    near(drawingPricesAt(line, t, ctx, 'raw')[0], 9000, `伺服器 ${t}`);
    for (const view of views) near(valueOnView(placeDrawing(line, view, ctx, 'raw')!, view, t), 9000, `${view.interval} ${t}`);
  }
  // 除息前還是 100.00
  for (const view of views.slice(2)) near(valueOnView(placeDrawing(line, view, ctx, 'raw')!, view, at('2026-03-18', 10)), 10000, `${view.interval} 除息前`);
  // 除息在最後一根之後好幾根（日 K 只到 03-12、週 K 只到 03-02 那一週）
  for (const view of [slotView(ctx.axis, '1d', dayStarts(weekdays('2026-03-02', '2026-03-12'))), slotView(ctx.axis, '1w', ['2026-02-23', '2026-03-02'].map((d) => at(d, 0)))]) {
    near(valueOnView(placeDrawing(line, view, ctx, 'raw')!, view, at('2026-03-20', 12)), 9000, `${view.interval} 除息在好幾根之後`);
  }
  // 反過來：原始圖畫的線、看還原圖，延伸過除息（還原圖上除息前是 90.00、之後 100.00）
  const rawLine = { ...line, basis: 'raw' as const };
  for (const view of views) {
    const placed = placeDrawing(rawLine, view, ctx, 'adjusted')!;
    near(valueOnView(placed, view, at('2026-03-20', 12)), 10000, `${view.interval} 原始畫、看還原，除息後`);
    near(drawingPricesAt(rawLine, at('2026-03-20', 12), ctx, 'adjusted')[0], 10000, '伺服器，除息後');
  }
  near(valueOnView(placeDrawing(rawLine, views[2]!, ctx, 'adjusted')!, views[2]!, at('2026-03-10', 12)), 9000, '日 K 原始畫、看還原，除息前');
  // 錨點都在除息之後、往左延伸過除息：左邊那段用那一刻的式子
  const after = drawing({ basis: 'adjusted', points: [{ t: at('2026-03-23', 10), p: 10000 }, { t: at('2026-03-24', 10), p: 10000 }], style: { color: 'c1', width: 1, dash: 'solid', extend: 'both' } });
  const wide = slotView(ctx.axis, '1d', dayStarts(weekdays('2026-03-02', '2026-03-27')));
  near(valueOnView(placeDrawing(after, wide, ctx, 'raw')!, wide, at('2026-03-10', 12)), 10000 / 0.9, '往左延伸到除息前');
  near(drawingPricesAt(after, at('2026-03-10', 12), ctx, 'raw')[0], 10000 / 0.9, '伺服器，往左延伸到除息前');
  // 錨點和圖上第一根之間也有除息（02-20，因子 0.95）：錨點那裡用錨點那一刻的式子（量尺讀的就是這個值）
  const ev0 = { ...ev, tradingDay: '2026-02-20', prevClose: 10000, referencePrice: 9500 } as CorporateAction;
  const ctx2 = context(venueSchedule('SIM'), [ev0, ev]);
  for (const view of [slotView(ctx2.axis, '1d', dayStarts(weekdays('2026-03-02', '2026-03-18'))), slotView(ctx2.axis, '1m', minuteStarts(['2026-03-18'], 1))]) {
    const placed = placeDrawing(line, view, ctx2, 'raw')!;
    near(viewValue(placed, placed.anchors[0]!.x, placed.anchors[0]!.v), 10000, `${view.interval} 錨點在原始圖上是存的原始價格`);
    near(valueOnView(placed, view, at('2026-03-18', 10)), 9500, `${view.interval} 02-20 除息之後`);
  }
});

test('延伸的兩邊與矩形：趨勢線 both 往左也延伸；矩形只看往右（both 和 right 一樣）', () => {
  const a = { x: 2, v: 100 };
  const b = { x: 4, v: 120 };
  const style = (extend: 'none' | 'right' | 'both') => ({ color: 'c1', width: 1, dash: 'solid', extend }) as const;
  const [both] = edgesOf(drawing({ style: style('both') }), [a, b]);
  assert.equal(edgeValueAt(both!, 0), 80);
  assert.equal(edgeValueAt(both!, 10), 180);
  const [right] = edgesOf(drawing({ style: style('right') }), [a, b]);
  assert.equal(edgeValueAt(right!, 0), undefined);
  assert.equal(edgeValueAt(right!, 10), 180);
  const rect = edgesOf(drawing({ kind: 'rect', style: style('both') }), [a, b]);
  assert.deepEqual(rect.map((e) => [e.from, e.to]), [[2, Infinity], [2, Infinity]]);
  const plain = edgesOf(drawing({ kind: 'rect', style: style('none') }), [b, a]);
  assert.deepEqual(plain.map((e) => [e.from, e.to]), [[2, 4], [2, 4]]);
});

test('還原的式子在哪一刻換：除權息那天開盤；那天不是交易日就到下一個交易日開盤；範圍是 (t0, t1]', () => {
  const sat = { ...EVENT1, tradingDay: '2026-03-07' } as CorporateAction; // 星期六（資料對不上的情況）
  const ctx = context(venueSchedule('SIM'), [EVENT1, sat]);
  const wed = at('2026-03-04', 9);
  const mon = at('2026-03-09', 9);
  assert.deepEqual(ctx.basis.changesBetween('adjusted', 0, Infinity), [wed, mon]);
  assert.deepEqual(ctx.basis.changesBetween('adjusted', wed, mon), [mon], '開頭那一刻不算、結尾那一刻算');
  assert.deepEqual(ctx.basis.changesBetween('adjusted', wed - 1, mon - 1), [wed]);
  assert.deepEqual(ctx.basis.changesBetween('raw', 0, Infinity), []);
  // 圖上：剛好在換的那一格用新的式子
  const view = slotView(ctx.axis, '1d', BARS.map((b) => b.start));
  const placed = placeDrawing(drawing({ kind: 'hline', basis: 'adjusted', points: [{ t: at(DAYS[0]!, 10), p: 10000 }] }), view, ctx, 'raw')!;
  const cut = placed.pieces[1]!.from;
  assert.equal(cut, 2 - 0.5);
  assert.notEqual(viewValue(placed, cut, 1), viewValue(placed, cut - 1e-9, 1));
  assert.equal(viewValue(placed, cut, 1), viewValue(placed, cut + 0.25, 1));
});
