// 畫面上的小工具：建元素、SVG、名稱的說明、文字按鈕。股名是外面來的字，一律用文字節點放，不組 HTML。
import { toneOf } from './core.ts';
import type { Shown } from './core.ts';
import type { TermName } from './terms.ts';

type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | number | boolean | undefined>;
// style 走 CSSOM：網頁的安全政策（CSP）不收寫在屬性裡的樣式
const fill = <E extends HTMLElement | SVGElement>(e: E, attrs: Attrs, children: readonly Child[]): E => {
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== false) { if (k === 'style') e.style.cssText = String(v); else e.setAttribute(k, v === true ? '' : String(v)); }
  e.append(...children.filter((c): c is Node | string => c !== null && c !== undefined && c !== false));
  return e;
};
/** h('div', { class: 'x' }, '字', 子元素)。 */
export const h = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] => fill(document.createElement(tag), attrs, children);
export const s = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): SVGElementTagNameMap[K] => fill(document.createElementNS('http://www.w3.org/2000/svg', tag), attrs, children);

/** 有說明的名稱：滑鼠停著、鍵盤移到、點一下都會出現（tip.ts）。 */
export const term = (name: TermName, text: string = name): HTMLElement => h('dfn', { 'data-term': name, tabindex: 0, 'data-key': `term-${name}` }, text);
/** 按了會做事的文字：沒有底色與外框，選到的用重點色。key 讓重畫之後鍵盤還停在同一個。 */
export function link(key: string, text: string, click: () => void, attrs: Attrs = {}): HTMLButtonElement {
  const b = h('button', { type: 'button', class: 'ta-link', 'data-key': key, ...attrs }, text);
  b.addEventListener('click', click);
  return b;
}
/** 一排選一個的文字按鈕。 */
export const choices = <T extends string>(label: string, items: readonly { id: T; title: string; term?: TermName; disabled?: boolean }[], picked: T, pick: (id: T) => void): HTMLElement =>
  h('div', { class: 'ta-choices', role: 'group', 'aria-label': label }, ...items.map((x) => link(`${label}-${x.id}`, x.title, () => { if (x.id !== picked) pick(x.id); }, { 'aria-pressed': String(x.id === picked), 'data-term': x.term, disabled: x.disabled })));

/** 有正負的數字：賺是漲的顏色、賠是跌的；遮住時不上色。 */
export const gain = (n: number, text: string, masked = false): HTMLElement => h('span', { class: masked ? 'ta-masked' : shownTone(n, text) }, text);
/** 寫出來是 0 的（0.0%）不上色，和它的正負號一致。 */
export const shownTone = (n: number, text: string): string => (/^[+-]/.test(text) ? toneOf(n) : '');
export const amount = (text: string, masked: boolean): HTMLElement => h('span', { class: masked ? 'ta-masked' : undefined }, text);
/** 可能沒有答案的數字。 */
export const value = (x: Shown, cls = ''): HTMLElement => h('b', { class: x.missing ? 'ta-none' : cls }, x.text);

/** 顏色的樣本：一小段線或一個點，說明不寫「紅線」「藍線」。 */
export const swatch = (color: string, kind: 'line' | 'dash' | 'dot' = 'line'): HTMLElement => h('i', { class: `ta-swatch ta-swatch-${kind}`, style: `--c:${color}`, 'aria-hidden': 'true' });

export type Cell = Node | string;
/** 表：第一欄靠左，其他靠右。 */
export const table = (heads: readonly Cell[], rows: readonly (readonly Cell[])[], cls = ''): HTMLTableElement =>
  h('table', { class: `ta-table ${cls}` },
    h('thead', {}, h('tr', {}, ...heads.map((x) => h('th', { scope: 'col' }, x)))),
    h('tbody', {}, ...rows.map((r) => h('tr', {}, ...r.map((x) => h('td', {}, x))))));

/** 鍵盤移到那一個 data-key；沒有就回 false。at 是輸入框裡游標的位置，沒給是全選。 */
export function focusKey(box: ParentNode, key: string, at?: number | null): boolean {
  for (const e of box.querySelectorAll<HTMLElement>('[data-key]')) if (e.dataset.key === key) {
    e.focus({ preventScroll: true });
    if (e instanceof HTMLInputElement) { if (at === undefined || at === null) e.select(); else e.setSelectionRange(at, at); }
    return document.activeElement === e;
  }
  return false;
}
/** 重畫而鍵盤停的地方不跑掉：記住 data-key，畫完找回來；那一塊正在重拿、暫時不在時，等它回來再放（中間使用者移到別處就算了）。 */
export function keepFocus(box: HTMLElement): (draw: () => void) => void {
  let lost: { key: string; at: number | null } | undefined;
  return (draw) => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && box.contains(active)) lost = active.dataset.key === undefined ? undefined : { key: active.dataset.key, at: active instanceof HTMLInputElement ? active.selectionStart : null };
    else if (active !== null && active !== document.body) lost = undefined;
    draw();
    if (lost && focusKey(box, lost.key, lost.at)) lost = undefined;
  };
}

/** 圖用的顏色：全部是樣式變數，換主題時瀏覽器自己換。 */
export const COLOR = {
  own: 'var(--analysis-own)', market: 'var(--analysis-market)', dividend: 'var(--analysis-dividend)', up: 'var(--up)', down: 'var(--down)', text: 'var(--text)', back: 'var(--panel)',
} as const;
