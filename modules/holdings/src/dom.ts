// 畫面上的小工具：只在變了才寫，價格一直跳時不動沒變的格子。
import type { Tag } from './core.ts';

export const el = (tag: string, cls: string, parent?: HTMLElement): HTMLElement => { const e = document.createElement(tag); e.className = cls; parent?.append(e); return e; };
export const put = (e: HTMLElement, text: string): void => { if (e.textContent !== text) e.textContent = text; };
/** 換漲跌色（up、down、flat 是外殼的樣式）。 */
export const tone = (e: HTMLElement, dir: 'up' | 'down' | 'flat' | ''): void => {
  if (e.dataset.tone === dir) return;
  e.dataset.tone = dir;
  for (const d of ['up', 'down', 'flat']) e.classList.toggle(d, d === dir);
};
/** 股名後面的標籤。 */
export const putTags = (e: HTMLElement, tags: readonly Tag[]): void => {
  if (e.textContent === tags.map((t) => t.text).join('')) return;
  e.replaceChildren(...tags.map((t) => { const x = el('span', 'hd-tag'); put(x, t.text); if (t.short) x.dataset.short = t.short; return x; }));
};
/** 一個寫損益金額的格子：遮住時不上色（圓點用灰的）。 */
export const putGain = (e: HTMLElement, text: string, dir: 'up' | 'down' | 'flat', masked: boolean): void => { put(e, text); tone(e, masked ? '' : dir); e.classList.toggle('hd-masked', masked); };
export const putAmount = (e: HTMLElement, text: string, masked: boolean): void => { put(e, text); e.classList.toggle('hd-masked', masked); };
