// 每種線的幾何（docs/tasks/drawing.md 第 1 段第 4 點）：
// - drawingPricesAt：給一條線與一個時刻，回傳線在那一刻的價格（伺服器不開圖就能算，第 ③ 層碰線提醒、距線欄用這一個；DR-1-7）。
//   橫軸是交易分鐘：兩個錨點之間、往外延伸，都照交易分鐘算直線。
// - placeDrawing：同一條線擺到一張圖上：每個錨點換成橫座標（第幾根＋比例，slots.ts）與線的基準的價格，
//   邊用橫座標畫直線（螢幕上是直的），再一段一段套「線的基準 → 看的那種圖」的式子。
//   1 分、5 分、日 K 每一根的交易分鐘一樣多，這兩種算法在這幾種圖上是同一條線（DR-1-1）；
//   60 分 K 最後一根只有半小時、週 K 與月 K 有連假，錨點照那一根的比例擺、之間連直線（設計 4.3）。
// 看的那種圖和線的基準不同時（還原圖畫的、看原始圖），每一刻都用那一刻的式子換：線的每一點都貼著和畫的時候同一批 K 棒，
// 所以在除權息那一天跟著 K 棒一起跳空（不只兩端貼著；docs/tasks/results/drawing.md〈第 1 段〉）。
// 固定價格的水平線不換算：每一種圖都在同一個價位。
import { daysBetween } from '../time.ts';
import type { Micros } from '../types.ts';
import type { Affine, BasisConverter } from './basis.ts';
import { fromRaw, relativeAffine, toRaw } from './basis.ts';
import type { Drawing, DrawingKind, PriceBasis } from './format.ts';
import { DRAWING_POINTS, isFixedPrice, MIN_DRAW_PX } from './format.ts';
import type { SlotView } from './slots.ts';
import type { ViewPrices } from './snap.ts';
import { snapSlot } from './snap.ts';
import type { TradingMinuteAxis } from './trading-minutes.ts';

export interface DrawingContext {
  axis: TradingMinuteAxis;
  basis: BasisConverter;
}

/**
 * 一條邊：通過 (x0, v0)、(x1, v1) 的直線，只畫 x 在 [from, to] 的部分（延伸的那一邊是 ±Infinity）。
 * x 是交易分鐘（drawingPricesAt）或圖上的橫座標（placeDrawing）；v 是線的基準的價格。x0 等於 x1 是垂直的，沒有線價。
 * from、to 超出兩個錨點的部分就是延伸出去的那一段（P11-O：錨點之間實線、延伸的淡一半，畫的人自己分）。
 */
export interface Edge { x0: number; v0: number; x1: number; v1: number; from: number; to: number }

/** 只有一個錨點、沒有邊的種類（文字、買賣點），與量尺（兩點，但不是線）。 */
const NO_EDGES: ReadonlySet<DrawingKind> = new Set(['text', 'mark', 'measure']);

/** 邊上 x 那一點的價格；不在 [from, to] 或垂直的回 undefined。 */
export function edgeValueAt(edge: Edge, x: number): number | undefined {
  if (!(x >= edge.from && x <= edge.to) || edge.x0 === edge.x1) return undefined;
  return edge.v0 + ((edge.v1 - edge.v0) * (x - edge.x0)) / (edge.x1 - edge.x0);
}

/** 錨點（x、線的基準的價格）→ 這種線的邊。 */
export function edgesOf(drawing: Pick<Drawing, 'kind' | 'style'>, anchors: readonly { x: number; v: number }[]): Edge[] {
  const extend = drawing.style.extend ?? 'none';
  const [a, b, c] = anchors;
  switch (drawing.kind) {
    case 'hline':
      return a ? [{ x0: 0, v0: a.v, x1: 1, v1: a.v, from: -Infinity, to: Infinity }] : [];
    case 'trend': {
      if (!a || !b) return [];
      return [segment(a, b, extend)];
    }
    case 'ray': {
      if (!a || !b) return [];
      if (b.x === a.x) return [{ x0: a.x, v0: a.v, x1: b.x, v1: b.v, from: a.x, to: a.x }];
      return [b.x > a.x ? { x0: a.x, v0: a.v, x1: b.x, v1: b.v, from: a.x, to: Infinity } : { x0: a.x, v0: a.v, x1: b.x, v1: b.v, from: -Infinity, to: a.x }];
    }
    case 'channel': {
      if (!a || !b || !c) return [];
      const base = segment(a, b, extend);
      const at = edgeValueAt({ ...base, from: -Infinity, to: Infinity }, c.x);
      if (at === undefined) return [base];
      const d = c.v - at;
      return [base, { ...base, v0: base.v0 + d, v1: base.v1 + d }];
    }
    case 'rect': {
      if (!a || !b) return [];
      const from = Math.min(a.x, b.x);
      const to = extend === 'right' || extend === 'both' ? Infinity : Math.max(a.x, b.x);
      return [
        { x0: 0, v0: a.v, x1: 1, v1: a.v, from, to },
        { x0: 0, v0: b.v, x1: 1, v1: b.v, from, to },
      ];
    }
    default:
      return [];
  }
}

function segment(a: { x: number; v: number }, b: { x: number; v: number }, extend: string): Edge {
  const lo = Math.min(a.x, b.x);
  const hi = Math.max(a.x, b.x);
  return {
    x0: a.x, v0: a.v, x1: b.x, v1: b.v,
    from: extend === 'left' || extend === 'both' ? -Infinity : lo,
    to: extend === 'right' || extend === 'both' ? Infinity : hi,
  };
}

/**
 * 線在 t 那一刻的價格（basis 那種圖上的；預設原始價格，可以直接和成交價比）。通道、矩形有兩條邊就回兩個；
 * t 不在線畫到的範圍、垂直的線、文字與買賣點回空的；換不了基準時也回空的。
 */
export function drawingPricesAt(drawing: Drawing, t: Micros, ctx: DrawingContext, basis: PriceBasis = 'raw'): number[] {
  if (NO_EDGES.has(drawing.kind) || drawing.points.length !== DRAWING_POINTS[drawing.kind]) return [];
  if (isFixedPrice(drawing)) return [drawing.points[0]!.p];
  const anchors: { x: number; v: number }[] = [];
  for (const point of drawing.points) {
    if (point.t === undefined) return [];
    const v = fromRaw(ctx.basis, drawing.basis, point.p, point.t);
    if (v === undefined) return [];
    anchors.push({ x: ctx.axis.minutesAt(point.t), v });
  }
  const m = ctx.axis.minutesAt(t);
  const out: number[] = [];
  for (const edge of edgesOf(drawing, anchors)) {
    const v = edgeValueAt(edge, m);
    if (v === undefined) continue;
    const raw = toRaw(ctx.basis, drawing.basis, v, t);
    const value = raw === undefined ? undefined : fromRaw(ctx.basis, basis, raw, t);
    if (value !== undefined) out.push(value);
  }
  return out;
}

/** 線的基準換到看的那種圖：x ≥ from 的部分用這個式子（看的價格 = scale × 線的價格 + offset）。 */
export interface BasisPiece extends Affine { from: number }

export interface PlacedDrawing {
  /** 每個錨點：圖上的橫座標與線的基準的價格（固定價格的水平線 x 是 NaN）。 */
  anchors: { x: number; v: number }[];
  edges: Edge[];
  /** 照 from 排，第一段的 from 是 −Infinity。同一種基準、固定價格的水平線只有一段（1 倍）。 */
  pieces: BasisPiece[];
}

/**
 * 一條線擺到一張圖上（資料或線變了才算一次；每一格只把 x、價格乘加成螢幕座標）。換不了基準時回 undefined（不畫）。
 * @param prices 看的那張圖的開高低收（吸附用）；不給時吸附過的錨點也照 t 擺。
 */
export function placeDrawing(drawing: Drawing, view: SlotView, ctx: DrawingContext, viewBasis: PriceBasis, prices?: ViewPrices): PlacedDrawing | undefined {
  if (drawing.points.length !== DRAWING_POINTS[drawing.kind]) return undefined;
  const one = [{ from: -Infinity, scale: 1, offset: 0 }];
  if (isFixedPrice(drawing)) {
    const anchors = [{ x: Number.NaN, v: drawing.points[0]!.p }];
    return { anchors, edges: edgesOf(drawing, anchors), pieces: one };
  }
  const anchors: { x: number; v: number }[] = [];
  // 換算的式子從圖上第一根（或更早的錨點）開始切，往右切到最後一個已知的變動：最後一根之後（還沒收的那一根、今天還沒開盤、
  // 往未來延伸的那一段）的除權息、換月也要套上，延伸出去的線價才和伺服器算的一樣。更早的那一段左邊沒有 K 棒可以對，用開頭那一刻的式子。
  let tMin = view.timeOf(-0.5);
  for (const point of drawing.points) {
    if (point.t === undefined) return undefined;
    const v = fromRaw(ctx.basis, drawing.basis, point.p, point.t);
    if (v === undefined) return undefined;
    const snapped = prices ? snapSlot(point, view, ctx.axis, prices, compareInLineBasis(drawing.basis, viewBasis, view, ctx), v) : undefined;
    anchors.push({ x: snapped ?? view.slotOf(point.t), v });
    tMin = Math.min(tMin, point.t);
  }
  const pieces = basisPieces(drawing.basis, viewBasis, view, ctx, tMin, Infinity);
  if (!pieces) return undefined;
  return { anchors, edges: edgesOf(drawing, anchors), pieces };
}

/**
 * 看的那張圖第 i 根的價格換回線的基準再比大小（週 K 吸的、那一週中間除息時才有差）。
 * 那一期裡兩種基準的式子都沒變時不換：同一個式子（scale 大於 0）不改變大小順序。有變的，先算好每一段的式子，
 * 每一根只看它的中心落在哪一段（不必每一根都去查是哪個交易日）。
 */
function compareInLineBasis(lineBasis: PriceBasis, viewBasis: PriceBasis, view: SlotView, ctx: DrawingContext) {
  if (lineBasis === viewBasis) return undefined;
  return (period: { start: number; end: number }) => {
    const t0 = ctx.axis.timeAt(period.start);
    const t1 = ctx.axis.timeAt(period.end);
    const changes = [...new Set([...ctx.basis.changesBetween(lineBasis, t0, t1), ...ctx.basis.changesBetween(viewBasis, t0, t1)])].sort((a, b) => a - b);
    if (!changes.length) return undefined;
    const cuts = changes.map((c) => ctx.axis.minutesAt(c));
    const affines = [relativeAffine(ctx.basis, viewBasis, lineBasis, t0), ...changes.map((c) => relativeAffine(ctx.basis, viewBasis, lineBasis, c))];
    return (value: number, i: number) => {
      const s = view.span(i);
      const mid = (s.start + s.end) / 2;
      let k = 0;
      while (k < cuts.length && cuts[k]! <= mid) k++;
      const a = affines[k];
      return a ? a.scale * value + a.offset : value;
    };
  };
}

function basisPieces(lineBasis: PriceBasis, viewBasis: PriceBasis, view: SlotView, ctx: DrawingContext, t0: Micros, t1: Micros): BasisPiece[] | undefined {
  if (lineBasis === viewBasis) return [{ from: -Infinity, scale: 1, offset: 0 }];
  const first = relativeAffine(ctx.basis, lineBasis, viewBasis, t0);
  if (!first) return undefined;
  const out: BasisPiece[] = [{ from: -Infinity, ...first }];
  const changes = [...new Set([...ctx.basis.changesBetween(lineBasis, t0, t1), ...ctx.basis.changesBetween(viewBasis, t0, t1)])].sort((a, b) => a - b);
  for (const c of changes) {
    const a = relativeAffine(ctx.basis, lineBasis, viewBasis, c);
    if (!a) return undefined;
    out.push({ from: view.slotOf(c), ...a });
  }
  return out;
}

/** x 那一點用哪一段式子：線的基準的價格 v 換成看的那種圖的價格。 */
export function viewValue(placed: Pick<PlacedDrawing, 'pieces'>, x: number, v: number): number {
  let piece = placed.pieces[0]!;
  for (const p of placed.pieces) {
    if (p.from <= x) piece = p;
    else break;
  }
  return piece.scale * v + piece.offset;
}

/** 這張圖的這個週期要不要畫這條線：藏起來的不畫；自己勾了週期的照勾的；all 的整條短於 MIN_DRAW_PX 不畫（一個錨點的不看長度）。 */
export function shouldDraw(drawing: Pick<Drawing, 'hidden' | 'intervals' | 'kind'>, interval: string, extentPx: number): boolean {
  if (drawing.hidden) return false;
  if (drawing.intervals !== 'all') return drawing.intervals.includes(interval);
  if (DRAWING_POINTS[drawing.kind] === 1) return true;
  return extentPx >= MIN_DRAW_PX;
}

/** 量尺寫的數字（P11-O）：漲跌（看的那種圖的價格單位）、漲跌幅（%）、幾根、經過幾天（日曆天）。 */
export interface Measurement { change: number; percent: number; bars: number; days: number }

export function measureOf(drawing: Drawing, placed: PlacedDrawing, ctx: DrawingContext): Measurement | undefined {
  const [a, b] = placed.anchors;
  const [pa, pb] = drawing.points;
  if (!a || !b || pa?.t === undefined || pb?.t === undefined) return undefined;
  const va = viewValue(placed, a.x, a.v);
  const vb = viewValue(placed, b.x, b.v);
  const schedule = ctx.axis.schedule;
  return {
    change: vb - va,
    percent: ((vb - va) / va) * 100,
    bars: Math.round(b.x - a.x),
    days: daysBetween(schedule.localDay(pa.t), schedule.localDay(pb.t)),
  };
}

/** 最小的價格：一個最小的單位（× 10^priceDecimals 的 1）。價格軸拉到 0 以下時夾在這裡（格式要大於 0；畫線第 4 段）。 */
export const MIN_POINT_PRICE = 1;

/**
 * 圖上的一點（橫座標、看的那種圖的價格）→ 要存的錨點：時間與原始價格。換不了基準時回 undefined。
 * 價格夾在 MIN_POINT_PRICE 以上（價格軸拉到 0 以下、或換算出來不是正的，存了會被格式檢查擋下；backlog 畫線第 1 段 S7）。
 */
export function pointAt(view: SlotView, x: number, price: number, viewBasis: PriceBasis, ctx: DrawingContext): { t: Micros; p: number } | undefined {
  const t = view.timeOf(x);
  const p = toRaw(ctx.basis, viewBasis, price, t);
  if (p === undefined || Number.isNaN(p)) return undefined;
  return { t, p: p > MIN_POINT_PRICE ? p : MIN_POINT_PRICE };
}
