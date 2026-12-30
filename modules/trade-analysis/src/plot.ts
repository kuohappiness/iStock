// 勝率、習慣、成本三頁的圖共用的底：兩個數值軸、格線、提示。時間當橫軸的線圖在 chart.ts。
import { ticks } from './core.ts';
import { COLOR, h, s, swatch } from './dom.ts';
import { COMPACT, onLeave } from './chart.ts';
import { textWidth } from './shape.ts';
import type { Tips } from './tip.ts';

/** 一次最多畫幾個圓、幾條線：再多也看不清楚，只會變慢；合計與平均照全部的算，畫面要寫出來。 */
export const DRAWN = 1500;
export const LINES = 500;

export interface Plot { svg: SVGSVGElement; x(v: number): number; y(v: number): number; left: number; right: number; top: number; bottom: number }
export interface PlotOptions {
  width: number;
  height: number;
  x: readonly [number, number];
  y: readonly [number, number];
  /** 縱軸的字；null 是不寫（遮住金額時）。 */
  axis: ((n: number) => string) | null;
  /** 右邊留給字的寬度。 */
  right?: number;
  left?: number;
  bottom?: number;
  top?: number;
  summary: string;
}
export function plot(o: PlotOptions): Plot {
  const [right, top, bottom] = [o.width - (o.right ?? 8), o.top ?? 10, o.height - (o.bottom ?? 26)];
  const levels = ticks(o.y[0], o.y[1], Math.max(3, Math.round((bottom - top) / 50)));
  // 軸的字多長就留多寬；寬的圖至少留 left
  const text = o.axis ? Math.ceil(Math.max(...levels.map((v) => textWidth(o.axis!(v))))) + 8 : 0;
  const left = o.width < COMPACT && o.axis ? text : Math.max(text, o.left ?? 56);
  const x = (v: number): number => left + (v - o.x[0]) / (o.x[1] - o.x[0] || 1) * (right - left);
  const y = (v: number): number => top + (o.y[1] - v) / (o.y[1] - o.y[0] || 1) * (bottom - top);
  const svg = s('svg', { class: 'ta-chart', width: o.width, height: o.height, role: 'img', 'aria-label': o.summary });
  for (const v of levels) {
    svg.append(s('line', { class: v === 0 ? 'ta-axis' : 'ta-grid', x1: left, x2: right, y1: y(v), y2: y(v) }));
    if (o.axis) svg.append(s('text', { x: left - 8, y: y(v) + 4, 'text-anchor': 'end' }, o.axis(v)));
  }
  return { svg, x, y, left, right, top, bottom };
}
/** 上下各留一點空，兩邊一樣大時也畫得出來。 */
export function padded(low: number, high: number, part = 0.05): [number, number] {
  const room = (high - low) * part || Math.abs(high) * part || 0.01;
  return [low - room, high + room];
}
export const note = (x: number, y: number, text: string, anchor: 'start' | 'middle' | 'end' = 'start', cls = ''): SVGTextElement => s('text', { x, y, 'text-anchor': anchor, class: cls }, text);
/** 好幾條線合成一個元素：一千條也只有一個，畫得快。y 超出範圍的夾在邊上。 */
export const thin = (lines: readonly (readonly number[])[], p: Plot, color: string, opacity: number): SVGPathElement => s('path', {
  class: 'ta-line', style: `stroke:${color};stroke-width:1.1;stroke-opacity:${opacity}`,
  d: lines.map((l) => `M${l.map((v, i) => `${p.x(i).toFixed(1)} ${Math.min(p.bottom, Math.max(p.top, p.y(v))).toFixed(1)}`).join('L')}`).join(''),
});
/** 粗的平均線，底下襯一層底色，壓在細線上面才看得清楚。 */
export const bold = (line: readonly number[], p: Plot, color: string, dashed = false): SVGPathElement[] => {
  const d = `M${line.map((v, i) => `${p.x(i).toFixed(1)} ${p.y(v).toFixed(1)}`).join('L')}`;
  return [s('path', { class: 'ta-line', style: `stroke:${COLOR.back};stroke-width:7`, d }), s('path', { class: 'ta-line', style: `stroke:${color};stroke-width:3${dashed ? ';stroke-dasharray:6 4' : ''}`, d })];
};
export const dot = (x: number, y: number, r: number, color: string): SVGCircleElement => s('circle', { class: 'ta-dot', cx: x.toFixed(1), cy: y.toFixed(1), r: r.toFixed(1), style: `fill:${color};stroke:${COLOR.back}` });
export const tone = (n: number): string => (n > 0 ? COLOR.up : n < 0 ? COLOR.down : COLOR.market);
export const row = (name: string, text: string, color?: string): HTMLElement => h('div', { class: 'ta-point-row' }, color !== undefined && swatch(color, 'dot'), name, h('b', {}, text));

/** 滑鼠或手指在圖上：pick 回傳要寫的幾行，沒有就收起來。 */
export function hover(svg: SVGSVGElement, tips: Tips, pick: (x: number, y: number) => readonly (Node | string)[] | null): void {
  const over = (e: PointerEvent) => {
    const box = svg.getBoundingClientRect();
    const rows = pick(e.clientX - box.left, e.clientY - box.top);
    tips.chart(rows ? { x: e.clientX, y: e.clientY, rows, from: svg } : null);
  };
  svg.addEventListener('pointerdown', over);
  svg.addEventListener('pointermove', over);
  onLeave(svg, () => tips.chart(null));
}
/** 離滑鼠最近的那一個，太遠的不算。 */
export function nearest<T extends { x: number; y: number }>(points: readonly T[], x: number, y: number, reach = 24): T | undefined {
  let best: T | undefined;
  let least = reach * reach;
  for (const p of points) { const d = (p.x - x) ** 2 + (p.y - y) ** 2; if (d < least) { least = d; best = p; } }
  return best;
}

export interface Column { /** 橫軸的字。 */ name: string; /** 由下往上疊。 */ parts: readonly { value: number; color: string }[]; /** 頂上的字。 */ text: string; rows: readonly (Node | string)[] }
/** 一根一根往上的長條：每月費用、週轉率。 */
export function columns(o: { width: number; height: number; list: readonly Column[]; axis: ((n: number) => string) | null; summary: string; tips: Tips }): SVGSVGElement {
  const max = o.list.reduce((n, c) => Math.max(n, c.parts.reduce((m, p) => m + p.value, 0)), 0) || 1;
  const p = plot({ width: o.width, height: o.height, x: [0, o.list.length], y: [0, max * 1.12], axis: o.axis, left: o.axis ? 64 : 8, summary: o.summary });
  const step = (p.right - p.left) / o.list.length;
  const wide = Math.min(40, Math.max(2, step * 0.6));
  // 字放得下才寫：根數多的時候只寫幾根，年初的優先
  const every = Math.max(1, Math.ceil(44 / step));
  o.list.forEach((c, i) => {
    const x = p.x(i) + (step - wide) / 2;
    let level = 0;
    for (const part of c.parts) {
      if (!(part.value > 0)) continue;
      const [low, high] = [p.y(level), p.y(level + part.value)];
      // 兩段中間留 2px
      p.svg.append(s('rect', { x: x.toFixed(1), y: high.toFixed(1), width: wide.toFixed(1), height: Math.max(1, low - high - (level > 0 ? 2 : 0)).toFixed(1), rx: Math.min(3, wide / 4), style: `fill:${part.color}` }));
      level += part.value;
    }
    if (step >= 44) p.svg.append(note(x + wide / 2, p.y(level) - 7, c.text, 'middle'));
    if (i % every === 0) p.svg.append(note(x + wide / 2, o.height - 6, c.name, 'middle'));
  });
  hover(p.svg, o.tips, (x) => { const c = o.list[Math.floor((x - p.left) / step)]; return c && x >= p.left ? c.rows : null; });
  return p.svg;
}
