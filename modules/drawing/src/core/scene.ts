// 線擺到圖上與畫（設計 5.2、5.3）：
// - 資料一變才重算（place）：每條線用 @istock/sdk 的 placeDrawing 擺到這張圖（第幾根＋比例、基準換算），再拆成幾段一次函數
//   「價格 = a + b × 第幾根」（看的那種圖的實際價格），記好橫跨的範圍。換股、換週期、補了資料、線改了、除權息清單到了才重算。
// - 畫面一變只做乘加（draw）：第幾根 → 橫座標、價格 → 縱座標都是一次函數；整段在畫面外的跳過；同顏色、粗細、線型的合成一筆路徑一次畫
//   （只有一個實際的點寬的；比較粗的合成一筆反而慢，一條一筆，見 Batches.flush）。
//   兩張 K 線同步、別檔有空格時橫軸不是一次函數：在空格的地方多放兩個點（那段時間這一檔沒有交易，線價不變，畫成一小段水平線），
//   線價才和底層算的一樣（backlog「同步空格的畫法」）。
// - 銳利：用螢幕實際的點畫；水平的線對齊到實際的點（crispLine）；寬度照實際的點（bitmapWidth）。光暈是一條比較寬的半透明線墊在下面（不用陰影模糊）。
// - 一條線的資料壞了（錨點的時間超出範圍、除權息的日子寫壞，底層丟 RangeError）：只跳過那一條、記一次錯誤的種類，其他線照畫（backlog「一條壞線」）。
import { bitmapWidth, checkDrawing, crispLine, MIN_DRAW_PX, placeDrawing } from '@istock/sdk';
import type { Drawing, DrawingContext, DrawingDash, PriceBasis, SlotView, SurfaceFrame, SurfaceView, ViewPrices } from '@istock/sdk';

/** 一段：x 在 [from, to] 時價格 = a + b × x（x 是第幾根，價格是看的那種圖的實際價格）。vertical 是兩個錨點在同一刻的直線（a、b 是兩端的價格）。 */
export interface Seg {
  a: number; b: number; from: number; to: number; ext: boolean; vertical?: boolean;
  /** 第幾條邊（通道、矩形的上下兩條是 0、1，填色用）；矩形的左右兩邊、通道的中線是 -1。 */
  edge: number;
  /** 通道的中線（虛線、淡一半，P11-O）。 */
  mid?: boolean;
}

export interface Item {
  drawing: Drawing;
  /** 每個錨點：第幾根（固定價格的水平線是 NaN）與看的那種圖的實際價格。 */
  anchors: { x: number; price: number }[];
  segs: Seg[];
  /** 錨點橫跨的範圍（第幾根）：太短不畫用。 */
  lo: number;
  hi: number;
}

export interface Placement {
  slots: SlotView;
  ctx: DrawingContext;
  viewBasis: PriceBasis;
  prices: ViewPrices;
  /** 10^priceDecimals：底層的價格是整數單位，圖面的是實際價格。 */
  scale: number;
}

/** 底層的錯誤：只記種類，每種一次（不帶線的內容）。 */
const reported = new Set<string>();
export function reportOnce(where: string, error: unknown): void {
  const kind = error instanceof Error ? error.name : typeof error;
  const key = `${where}|${kind}`;
  if (reported.has(key)) return;
  reported.add(key);
  console.error('畫線出錯', where, kind);
}

/** 擺一條線（格式不對、擺不上去回 undefined）。 */
export function place(drawing: Drawing, at: Placement): Item | undefined {
  if (!checkDrawing(drawing).ok) return undefined;
  let placed;
  try {
    placed = placeDrawing(drawing, at.slots, at.ctx, at.viewBasis, drawing.points.some((p) => p.snap) ? at.prices : undefined);
  } catch (error) {
    reportOnce('place', error);
    return undefined;
  }
  if (!placed) return undefined;
  const S = at.scale;
  const anchors = placed.anchors.map((a) => {
    let price = a.v;
    if (Number.isFinite(a.x)) {
      let piece = placed.pieces[0]!;
      for (const p of placed.pieces) { if (p.from <= a.x) piece = p; else break; }
      price = piece.scale * a.v + piece.offset;
    }
    return { x: a.x, price: price / S };
  });
  // 通道的寬（第三點）不算在「畫的那一段」裡：底線兩點之間實線、往外延伸的淡一半
  const xs = (drawing.kind === 'channel' ? anchors.slice(0, 2) : anchors).map((a) => a.x).filter(Number.isFinite);
  const lo = xs.length ? Math.min(...xs) : -Infinity;
  const hi = xs.length ? Math.max(...xs) : Infinity;
  const faintOutside = drawing.kind === 'trend' || drawing.kind === 'channel';
  const segs: Seg[] = [];
  const edges: (typeof placed.edges[number] & { mid?: boolean })[] = [...placed.edges];
  // 通道的中線：兩條平行線的正中間
  const [e0, e1] = placed.edges;
  if (drawing.kind === 'channel' && e0 && e1) edges.push({ ...e0, v0: (e0.v0 + e1.v0) / 2, v1: (e0.v1 + e1.v1) / 2, mid: true });
  edges.forEach((edge, index) => {
    const tag = edge.mid ? { edge: -1, mid: true } : { edge: index };
    if (edge.x0 === edge.x1) {
      // 兩個錨點在同一刻：一條直的線（兩端照各自的錨點）
      const [a, b] = anchors;
      if (a && b && index === 0) segs.push({ a: a.price, b: b.price, from: edge.x0, to: edge.x0, ext: false, vertical: true, edge: -1 });
      return;
    }
    const slope = (edge.v1 - edge.v0) / (edge.x1 - edge.x0);
    // 照基準換算的式子切開（除權息那一刻線跟著 K 棒跳）
    const cuts = placed.pieces.filter((p) => p.from > edge.from && p.from < edge.to).map((p) => p.from);
    const bounds = [edge.from, ...cuts, edge.to];
    for (let k = 0; k + 1 < bounds.length; k++) {
      const s = bounds[k]!;
      const e = bounds[k + 1]!;
      let piece = placed.pieces[0]!;
      for (const p of placed.pieces) { if (p.from <= (Number.isFinite(s) ? s : -Infinity)) piece = p; else break; }
      const a = (piece.scale * (edge.v0 - slope * edge.x0) + piece.offset) / S;
      const b = (piece.scale * slope) / S;
      if (!faintOutside) { segs.push({ a, b, from: s, to: e, ext: false, ...tag }); continue; }
      // 錨點之間實線、延伸出去的淡一半（P11-O）
      if (s < lo) segs.push({ a, b, from: s, to: Math.min(e, lo), ext: true, ...tag });
      if (e > lo && s < hi) segs.push({ a, b, from: Math.max(s, lo), to: Math.min(e, hi), ext: false, ...tag });
      if (e > hi) segs.push({ a, b, from: Math.max(s, hi), to: e, ext: true, ...tag });
    }
  });
  // 矩形的左右兩邊（往右延伸的只有左邊）
  if (drawing.kind === 'rect' && anchors.length === 2) {
    const [a, b] = anchors as [{ x: number; price: number }, { x: number; price: number }];
    const ext = drawing.style.extend === 'right' || drawing.style.extend === 'both';
    const left = Math.min(a.x, b.x);
    const right = Math.max(a.x, b.x);
    if (Number.isFinite(left)) segs.push({ a: a.price, b: b.price, from: left, to: left, ext: false, vertical: true, edge: -1 });
    if (!ext && Number.isFinite(right) && right !== left) segs.push({ a: a.price, b: b.price, from: right, to: right, ext: false, vertical: true, edge: -1 });
  }
  return { drawing, anchors, segs, lo, hi };
}

/** 畫面的一次函數與空格（viewChanged 算一次）。 */
export interface Projection {
  view: SurfaceView;
  /** 價格 → 縱座標：y = ya + yb × 價格。 */
  ya: number;
  yb: number;
  /** 看得到的範圍（第幾根，左右各多一根）。 */
  from: number;
  to: number;
  /** 同步的空格：第 i 根的右緣（s = i + 0.5）在 left，下一根的左緣在 right（CSS 像素）。照 s 排。 */
  kinks: { s: number; left: number; right: number }[];
}

export function projection(view: SurfaceView): Projection | undefined {
  const p0 = view.priceAt(0);
  const p1 = view.priceAt(view.height);
  if (p0 === undefined || p1 === undefined || p0 === p1) return undefined;
  const y0 = view.yOf(p0);
  const y1 = view.yOf(p1);
  if (y0 === undefined || y1 === undefined) return undefined;
  const yb = (y1 - y0) / (p1 - p0);
  const ya = y0 - yb * p0;
  const from = view.slotAt(0) - 1;
  const to = view.slotAt(view.width) + 1;
  const kinks: Projection['kinks'] = [];
  const bs = view.barSpacing;
  // 整個看得到的範圍是一次函數就沒有空格（平常的情況，不用一根一根看）
  const i0 = Math.floor(from);
  const i1 = Math.ceil(to);
  if (Math.abs(view.xOf(i1) - view.xOf(i0) - bs * (i1 - i0)) > 1e-6 && i1 - i0 < 100_000) {
    for (let i = i0; i < i1; i++) {
      const left = view.xOf(i) + bs / 2;
      const right = view.xOf(i + 1) - bs / 2;
      if (right - left > 1e-6) kinks.push({ s: i + 0.5, left, right });
    }
  }
  return { view, ya, yb, from, to, kinks };
}

/** 一段在畫面上的折線（CSS 像素）：[x0, y0, x1, y1, …]；整段看不到回 undefined。 */
export function projectSeg(seg: Seg, pr: Projection, extra = 0, cull = true): number[] | undefined {
  const { view, ya, yb } = pr;
  if (seg.vertical) {
    if (seg.from < pr.from || seg.from > pr.to) return undefined;
    const x = view.xOf(seg.from);
    return [x, ya + yb * seg.a, x, ya + yb * seg.b];
  }
  const from = Math.max(seg.from, pr.from - extra);
  const to = Math.min(seg.to, pr.to + extra);
  if (!(from <= to)) return undefined;
  const ya0 = ya + yb * (seg.a + seg.b * from);
  const ya1 = ya + yb * (seg.a + seg.b * to);
  const h = view.height;
  if (cull && ((ya0 < -4 && ya1 < -4) || (ya0 > h + 4 && ya1 > h + 4))) return undefined;
  const out = [view.xOf(from), ya0];
  for (const k of pr.kinks) {
    if (k.s <= from || k.s >= to) continue;
    const y = ya + yb * (seg.a + seg.b * k.s);
    out.push(k.left, y, k.right, y);
  }
  out.push(view.xOf(to), ya1);
  return out;
}

/** 這條線在這個週期、這麼大的畫面要不要畫（藏起來的不畫；all 的整條短於 MIN_DRAW_PX 不畫）。 */
export function visibleOn(item: Item, interval: string, pr: Projection): boolean {
  const d = item.drawing;
  if (d.hidden) return false;
  if (d.intervals !== 'all') return d.intervals.includes(interval);
  if (item.anchors.length < 2) return true;
  const [a, b] = item.anchors;
  const dx = (b!.x - a!.x) * pr.view.barSpacing;
  const dy = (b!.price - a!.price) * pr.yb;
  return Math.hypot(dx, dy) >= MIN_DRAW_PX;
}

export type Palette = (color: Drawing['style']['color']) => string;

const dashOf = (dash: DrawingDash, r: number): number[] => (dash === 'dash' ? [6 * r, 4 * r] : dash === 'dot' ? [1.5 * r, 3 * r] : []);

/** 一格裡同樣子的線合成一筆：key → 折線（實際的點）。重用陣列，不每格配置。 */
export class Batches {
  readonly #paths = new Map<string, { color: string; width: number; dash: DrawingDash; alpha: number; lines: number[][]; used: number }>();

  begin(): void { for (const b of this.#paths.values()) b.used = 0; }

  add(color: string, width: number, dash: DrawingDash, alpha: number, line: number[]): void {
    const key = `${color}|${width}|${dash}|${alpha}`;
    let b = this.#paths.get(key);
    if (!b) { b = { color, width, dash, alpha, lines: [], used: 0 }; this.#paths.set(key, b); }
    if (b.used < b.lines.length) b.lines[b.used] = line; else b.lines.push(line);
    b.used++;
  }

  /** 畫出來（一個實際的點寬的，每種樣子一筆 stroke；比較粗的一條一筆）。line 是 CSS 像素，這裡乘像素比；水平、垂直的線對齊實際的點。回傳 stroke 幾次。 */
  flush(frame: SurfaceFrame<CanvasRenderingContext2D>): number {
    const ctx = frame.context;
    const rx = frame.pixelRatio.x;
    const ry = frame.pixelRatio.y;
    let strokes = 0;
    for (const b of this.#paths.values()) {
      if (!b.used) continue;
      const w = bitmapWidth(b.width, rx);
      ctx.strokeStyle = b.color;
      ctx.lineWidth = w;
      // 比實際的一個點還細（像素比 1 的螢幕選 0.5）：畫不出更細的，改成淡一點
      ctx.globalAlpha = b.alpha * Math.max(0.6, Math.min(1, b.width * rx));
      ctx.setLineDash(dashOf(b.dash, rx));
      // 一個實際的點寬：合成一筆最快（細線的快速路徑）。比較粗的：合成一筆時瀏覽器要算整筆路徑互相重疊的地方，
      // 200 條約慢 2～3 倍（雲端量的，apps/web/e2e/drawing-perf.ts 那一節），改成一條一條畫
      const one = w <= 1;
      if (one) ctx.beginPath();
      for (let i = 0; i < b.used; i++) {
        const line = b.lines[i]!;
        if (!one) ctx.beginPath();
        for (let k = 0; k + 1 < line.length; k += 2) {
          let x = line[k]! * rx;
          let y = line[k + 1]! * ry;
          // 整條水平或垂直（兩端同一個縱座標、橫座標）：對齊到實際的點，畫出來是一條實線
          if (line.length === 4 && line[1] === line[3]) y = crispLine(line[1]!, ry, w);
          if (line.length === 4 && line[0] === line[2]) x = crispLine(line[0]!, rx, w);
          if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        if (!one) { ctx.stroke(); strokes++; }
      }
      if (one) { ctx.stroke(); strokes++; }
    }
    ctx.globalAlpha = 1;
    ctx.setLineDash([]);
    return strokes;
  }
}

/** 一條線在畫面上的每一段（CSS 像素）：畫、點選、拖都用同一份。 */
export interface Part { line: number[]; ext: boolean; edge: number; mid: boolean }
export function project(item: Item, pr: Projection): Part[] {
  const out: Part[] = [];
  for (const seg of item.segs) {
    const line = projectSeg(seg, pr);
    if (line) out.push({ line, ext: seg.ext, edge: seg.edge, mid: seg.mid === true });
  }
  return out;
}

/** 填色用的兩條邊：一條邊捲到畫面外也要（不然填色整塊不見；獨立查核建議 1）。 */
export function fillParts(item: Item, pr: Projection): Part[] {
  const out: Part[] = [];
  for (const seg of item.segs) {
    if (seg.edge !== 0 && seg.edge !== 1) continue;
    const line = projectSeg(seg, pr, 0, false);
    if (line) out.push({ line, ext: seg.ext, edge: seg.edge, mid: false });
  }
  return out;
}

/** 通道、矩形兩條邊之間的填色區（CSS 像素的多邊形：第 0 條邊由左到右、第 1 條邊由右到左）；看不到或不是這兩種回 undefined。 */
export function fillPolygon(parts: readonly Part[]): number[] | undefined {
  const top: number[] = [];
  const bottom: number[] = [];
  for (const p of parts) {
    if (p.edge === 0) top.push(...p.line);
    else if (p.edge === 1) bottom.push(...p.line);
  }
  if (top.length < 4 || bottom.length < 4) return undefined;
  const out = [...top];
  for (let k = bottom.length - 2; k >= 0; k -= 2) out.push(bottom[k]!, bottom[k + 1]!);
  return out;
}

/** 點 (x, y) 到折線的距離（CSS 像素）。 */
export function distanceTo(line: readonly number[], x: number, y: number): number {
  let best = Infinity;
  for (let k = 0; k + 3 < line.length; k += 2) {
    const x0 = line[k]!, y0 = line[k + 1]!, x1 = line[k + 2]!, y1 = line[k + 3]!;
    const dx = x1 - x0, dy = y1 - y0;
    const len = dx * dx + dy * dy;
    const t = len > 0 ? Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / len)) : 0;
    best = Math.min(best, Math.hypot(x - (x0 + t * dx), y - (y0 + t * dy)));
  }
  return best;
}
