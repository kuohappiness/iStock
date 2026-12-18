// 線以外的畫法（畫線第 5 段，草稿 P11-O 的 notes〈每個效果的 Canvas 2D 畫法〉）：通道與矩形的填色、錨點的小方點、文字註記、買賣點、量尺的尺寸標註。
// 和 scene.ts 一樣：座標進來是 CSS 像素，這裡乘像素比畫在螢幕實際的點上；同顏色的一次畫（填色、方點）；文字的寬度量一次記住，不每格量。
// 這裡畫的東西回傳在畫面上的框（CSS 像素），核心拿來點選（文字、買賣點的框、量尺的標籤）。線的文字不寫 console。
import { formatPct, formatPrice } from '@istock/sdk';
import type { SurfaceFrame } from '@istock/sdk';

type Ctx = CanvasRenderingContext2D;
export interface Box { x: number; y: number; w: number; h: number }

export const overlaps = (a: Box, b: Box): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
export const inside = (b: Box, x: number, y: number, slop = 0): boolean => x >= b.x - slop && x <= b.x + b.w + slop && y >= b.y - slop && y <= b.y + b.h + slop;

/** 同顏色的多邊形合成一筆填色（α 0.06，P11-O；不用漸層）。 */
export class Fills {
  readonly #by = new Map<string, number[][]>();
  /** 上一次 flush 畫了幾塊（給測試看）。 */
  drawn = 0;
  begin(): void { for (const list of this.#by.values()) list.length = 0; }
  add(color: string, polygon: number[]): void {
    let list = this.#by.get(color);
    if (!list) { list = []; this.#by.set(color, list); }
    list.push(polygon);
  }
  flush(frame: SurfaceFrame<Ctx>, alpha = 0.06): void {
    const ctx = frame.context;
    const rx = frame.pixelRatio.x;
    const ry = frame.pixelRatio.y;
    ctx.globalAlpha = alpha;
    this.drawn = 0;
    for (const [color, list] of this.#by) {
      this.drawn += list.length;
      if (!list.length) continue;
      ctx.fillStyle = color;
      // 一塊一筆：同色兩塊方向相反時合成一筆，重疊處會變成洞（獨立查核建議 2）
      for (const poly of list) {
        ctx.beginPath();
        for (let k = 0; k + 1 < poly.length; k += 2) {
          if (k === 0) ctx.moveTo(poly[k]! * rx, poly[k + 1]! * ry); else ctx.lineTo(poly[k]! * rx, poly[k + 1]! * ry);
        }
        ctx.closePath();
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  }
}

/** 錨點的小方點（3 點寬，P11-O 平常的樣子）：同顏色一筆。 */
export class Dots {
  readonly #by = new Map<string, number[]>();
  begin(): void { for (const list of this.#by.values()) list.length = 0; }
  add(color: string, x: number, y: number): void {
    let list = this.#by.get(color);
    if (!list) { list = []; this.#by.set(color, list); }
    list.push(x, y);
  }
  flush(frame: SurfaceFrame<Ctx>): void {
    const ctx = frame.context;
    const rx = frame.pixelRatio.x;
    const ry = frame.pixelRatio.y;
    const w = Math.max(2, Math.round(3 * rx));
    const h = Math.max(2, Math.round(3 * ry));
    for (const [color, list] of this.#by) {
      if (!list.length) continue;
      // 同顏色的方點合成一筆路徑、填一次（比一個一個 fillRect 快）
      ctx.fillStyle = color;
      ctx.beginPath();
      for (let k = 0; k + 1 < list.length; k += 2) ctx.rect(Math.round(list[k]! * rx - w / 2), Math.round(list[k + 1]! * ry - h / 2), w, h);
      ctx.fill();
    }
  }
}

/** 量過的字寬（key 是字型＋字）：建立或改字時量一次（P11-O notes）；太多就整個清掉重量。 */
const widths = new Map<string, number>();
export function textWidth(ctx: Ctx, font: string, text: string): number {
  const key = `${font}\u0000${text}`;
  let w = widths.get(key);
  if (w === undefined) {
    if (widths.size > 2000) widths.clear();
    ctx.font = font;
    w = ctx.measureText(text).width;
    widths.set(key, w);
  }
  return w;
}

export interface Ink {
  bg: string;
  text: string;
  muted: string;
  up: string;
  down: string;
  accent: string;
  /** 介面的字型（文字註記、買賣點）與數字的字型（量尺）。 */
  fontUi: string;
  fontNum: string;
}

const LINE_H = 16;
const FONT_PX = 12;

/** 圖上的字描一圈底色（線穿過也看得清楚，P11-O 亮點 4）。 */
function knockText(ctx: Ctx, text: string, x: number, y: number, color: string, bg: string, r: number) {
  ctx.lineWidth = 3 * r;
  ctx.lineJoin = 'round';
  ctx.strokeStyle = bg;
  ctx.strokeText(text, x, y);
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
}

/** 換行後的每一行（文字最多 200 字，💡 一行最多 40 字自動折）。 */
const linesCache = new Map<string, string[]>();
export function textLines(text: string): string[] {
  let lines = linesCache.get(text);
  if (!lines) {
    if (linesCache.size > 1000) linesCache.clear();
    lines = [];
    for (const raw of text.split('\n')) {
      const chars = [...raw];
      if (!chars.length) { lines.push(''); continue; }
      for (let k = 0; k < chars.length; k += 40) lines.push(chars.slice(k, k + 40).join(''));
    }
    linesCache.set(text, lines);
  }
  return lines;
}

/** 文字註記：左邊 2 點色條、字描底色；錨點在第一行的左邊中間。回傳框（CSS 像素）。 */
export function drawText(frame: SurfaceFrame<Ctx>, ink: Ink, text: string, color: string, x: number, y: number, strong: boolean): Box {
  const ctx = frame.context;
  const r = frame.pixelRatio.x;
  const ry = frame.pixelRatio.y;
  const font = `${strong ? 600 : 400} ${Math.round(FONT_PX * r)}px ${ink.fontUi}`;
  const lines = textLines(text);
  let w = 0;
  for (const line of lines) w = Math.max(w, textWidth(ctx, font, line) / r);
  const h = lines.length * LINE_H;
  const top = y - LINE_H / 2;
  ctx.fillStyle = color;
  ctx.fillRect(Math.round(x * r), Math.round((top + 1) * ry), Math.max(1, Math.round(2 * r)), Math.round((h - 2) * ry));
  ctx.font = font;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  lines.forEach((line, k) => knockText(ctx, line, (x + 7) * r, (top + LINE_H * k + LINE_H / 2) * ry, color, ink.bg, r));
  return { x, y: top, w: w + 7, h };
}

/** 買賣點：三角形指著那個價位（買在下面往上指、賣在上面往下指），再一個「買 1」小框。框撞到別的買賣點就往外疊（標籤讓位）。 */
export function drawMark(frame: SurfaceFrame<Ctx>, ink: Ink, sell: boolean, label: string, x: number, y: number, taken: Box[], strong: boolean, dim: number): Box {
  const ctx = frame.context;
  const r = frame.pixelRatio.x;
  const ry = frame.pixelRatio.y;
  const color = sell ? ink.down : ink.up;
  const dir = sell ? -1 : 1;
  ctx.globalAlpha = dim;
  // 三角形（尖端在價位，底色描邊）
  const tip = y + dir * 2;
  const base = tip + dir * 8;
  ctx.beginPath();
  ctx.moveTo(x * r, tip * ry);
  ctx.lineTo((x - 5) * r, base * ry);
  ctx.lineTo((x + 5) * r, base * ry);
  ctx.closePath();
  ctx.lineWidth = 2 * r;
  ctx.strokeStyle = ink.bg;
  ctx.stroke();
  ctx.fillStyle = color;
  ctx.fill();
  const font = `${strong ? 600 : 400} ${Math.round(FONT_PX * r)}px ${ink.fontUi}`;
  const w = textWidth(ctx, font, label) / r + 10;
  const h = 18;
  let by = sell ? base - 4 - h : base + 4;
  let box: Box = { x: x - w / 2, y: by, w, h };
  for (let k = 0; k < 4 && taken.some((t) => overlaps(t, box)); k++) {
    by += dir * (h + 2);
    box = { x: x - w / 2, y: by, w, h };
  }
  // 引線（框被推開時才看得到）
  ctx.lineWidth = Math.max(1, Math.floor(r));
  ctx.strokeStyle = color;
  ctx.beginPath();
  ctx.moveTo(Math.round(x * r) + 0.5, base * ry);
  ctx.lineTo(Math.round(x * r) + 0.5, (sell ? box.y + h : box.y) * ry);
  ctx.stroke();
  roundBox(ctx, box, r, ry, ink.bg, color, strong);
  ctx.font = font;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.fillStyle = color;
  ctx.fillText(label, x * r, (box.y + h / 2) * ry);
  ctx.textAlign = 'left';
  ctx.globalAlpha = 1;
  return box;
}

function roundBox(ctx: Ctx, b: Box, r: number, ry: number, fill: string, stroke: string, strong: boolean) {
  const lw = Math.max(1, Math.floor(r));
  const x = Math.round(b.x * r) + lw / 2;
  const y = Math.round(b.y * ry) + lw / 2;
  const w = Math.round(b.w * r);
  const h = Math.round(b.h * ry);
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, 3 * r);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = strong ? lw * 1.5 : lw;
  ctx.strokeStyle = stroke;
  ctx.stroke();
}

export interface Measured { change: number; percent: number; bars: number; days: number }

/**
 * 量尺（尺寸標註，P11-O 亮點 2）：起點 a、終點 b（CSS 像素）。從起點拉出價格（直的）、時間（橫的）兩條尺寸線，45° 斜短劃收尾，
 * 兩點之間一條虛的對角線、範圍淡淡填色；數字寫在尺寸線上的小框裡。回傳兩個小框與三條線（點選用）。
 */
export function drawMeasure(
  frame: SurfaceFrame<Ctx>, ink: Ink, a: { x: number; y: number }, b: { x: number; y: number }, m: Measured, decimals: number, scale: number, strong: boolean,
): { boxes: Box[]; lines: number[][] } {
  const ctx = frame.context;
  const r = frame.pixelRatio.x;
  const ry = frame.pixelRatio.y;
  const lw = Math.max(1, Math.floor(r));
  const crisp = (v: number, k: number) => Math.round(v * k) + (lw % 2) / 2;
  const accent = ink.accent;
  // 範圍
  ctx.globalAlpha = 0.06;
  ctx.fillStyle = accent;
  ctx.fillRect(Math.round(Math.min(a.x, b.x) * r), Math.round(Math.min(a.y, b.y) * ry), Math.round(Math.abs(b.x - a.x) * r), Math.round(Math.abs(b.y - a.y) * ry));
  ctx.globalAlpha = 1;
  ctx.strokeStyle = accent;
  ctx.lineWidth = lw;
  ctx.beginPath();
  // 價格的尺寸線（起點那一根，直的）與時間的尺寸線（起點的價位，橫的）
  ctx.moveTo(crisp(a.x, r), a.y * ry);
  ctx.lineTo(crisp(a.x, r), b.y * ry);
  ctx.moveTo(a.x * r, crisp(a.y, ry));
  ctx.lineTo(b.x * r, crisp(a.y, ry));
  // 45° 斜短劃收尾
  const t = 5;
  ctx.moveTo((a.x - t) * r, (b.y + t) * ry);
  ctx.lineTo((a.x + t) * r, (b.y - t) * ry);
  ctx.moveTo((b.x - t) * r, (a.y + t) * ry);
  ctx.lineTo((b.x + t) * r, (a.y - t) * ry);
  ctx.stroke();
  // 對角線（虛的）
  ctx.setLineDash([4 * r, 3 * r]);
  ctx.globalAlpha = 0.8;
  ctx.beginPath();
  ctx.moveTo(a.x * r, a.y * ry);
  ctx.lineTo(b.x * r, b.y * ry);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
  // 兩端
  ctx.fillStyle = accent;
  for (const p of [a, b]) { ctx.beginPath(); ctx.arc(p.x * r, p.y * ry, 2.5 * r, 0, Math.PI * 2); ctx.fill(); }
  // 數字
  const font = `${strong ? 600 : 400} ${Math.round(FONT_PX * r)}px ${ink.fontNum}`;
  const sign = m.change > 0 ? '+' : '';
  const priceText = `${sign}${formatPrice(Math.round(m.change * scale), decimals)} · ${formatPct(m.percent)}`;
  const timeText = `${m.bars} 根 · ${m.days} 天`;
  const label = (text: string, cx: number, cy: number, color: string): Box => {
    const w = textWidth(ctx, font, text) / r + 12;
    const box = { x: cx - w / 2, y: cy - 9, w, h: 18 };
    roundBox(ctx, box, r, ry, ink.bg, accent, strong);
    ctx.font = font;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillStyle = color;
    ctx.fillText(text, cx * r, cy * ry);
    ctx.textAlign = 'left';
    return box;
  };
  const priceColor = m.change > 0 ? ink.up : m.change < 0 ? ink.down : ink.text;
  const boxes = [
    label(priceText, a.x, a.y + (b.y - a.y) * 0.63, priceColor),
    label(timeText, (a.x + b.x) / 2, a.y, ink.text),
  ];
  return { boxes, lines: [[a.x, a.y, a.x, b.y], [a.x, a.y, b.x, a.y], [a.x, a.y, b.x, b.y]] };
}
