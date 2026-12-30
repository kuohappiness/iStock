// 這一頁現在是哪一種排法（第 6 段，草稿 P16）：wide 是電腦與 iPad 橫放，一次一張圖、上面切換；tall 是 iPad 直放，phone 是手機，圖往下排、不用切換。
import { h, table } from './dom.ts';
import type { Cell } from './dom.ts';

export type Shape = 'wide' | 'tall' | 'phone';
export function shapeOf(layout: 'phone' | 'desktop', width: number, height: number): Shape {
  if (layout === 'phone' || width <= 700) return 'phone';
  return width < 900 || (width <= 1100 && height > width) ? 'tall' : 'wide';
}
/** 圖可以畫多寬：扣掉左右的留白，和 style.css 的 .ta-body 一樣。 */
export const roomOf = (shape: Shape, width: number): number => (shape === 'phone' ? Math.max(280, Math.floor(width - 32)) : shape === 'tall' ? Math.floor(width - 56) : Math.max(844, Math.floor(width - 56)));

/** 設定頁的整體字級，1 是原本的大小；每次重畫以前設一次。 */
let scale = 1;
export const textScale = (): number => scale;
export const setTextScale = (n: number): void => { scale = n > 0 ? n : 1; };
/** 圖上的字大約多寬（px）：兩邊要留多少，看字有多長。 */
export const textWidth = (text: string): number => scale * [...text].reduce((n, c) => n + (c > '~' ? 13.5 : c === '%' ? 12 : c === ',' || c === '.' || c === ' ' ? 4.5 : 8.2), 0);
/** 圖的右邊留多寬：至少 least，字比較長就留到裝得下（gap 是字前後的空）。 */
export const roomFor = (least: number, texts: readonly string[], gap: number): number => Math.max(least, ...texts.map((t) => Math.ceil(textWidth(t)) + gap));

/**
 * 表：手機放不下很多欄。四欄以內照排；列很少的直橫對調（一列變一欄）；其他的一列變一塊，第一欄與最後一欄在上面，中間的寫在下面。
 * cards 是一定要一列一塊的（裡面有按鈕，或欄數特別多）。
 */
export function sheet(shape: Shape, heads: readonly Cell[], rows: readonly (readonly Cell[])[], cls = '', cards = false): HTMLElement {
  if (shape !== 'phone' || (heads.length <= 4 && !cards)) return table(heads, rows, cls);
  if (rows.length <= 3 && !cards) return table([heads[0]!, ...rows.map((r) => r[0]!)], heads.slice(1).map((x, i) => [x, ...rows.map((r) => r[i + 1]!)]), `ta-turned ${cls}`);
  const copy = (c: Cell): Cell => (typeof c === 'string' ? c : c.cloneNode(true));
  return h('div', { class: `ta-cards ${cls}`, role: 'list' }, ...rows.map((r) => h('div', { class: 'ta-card', role: 'listitem' },
    h('div', { class: 'ta-card-top' }, r[0], h('span', {}, r.at(-1))),
    h('div', { class: 'ta-card-more' }, ...r.slice(1, -1).map((x, i) => h('span', {}, h('small', {}, copy(heads[i + 1]!)), ' ', x))))));
}
