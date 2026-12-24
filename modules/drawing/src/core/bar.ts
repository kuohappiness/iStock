// 選取的浮動小工具列（畫線第 5 段，草稿 P11-O）：選了一條線時浮在線的下方空白處（下面放不下改放上面，再放不下貼在圖的上緣中間），
// 只在選取、拖完、畫面變了時改位置（transform），不每格量大小。內容照線的種類：
// 名稱｜顏色｜粗細與線型｜延伸｜固定價格（水平線）｜買或賣（買賣點）｜改文字（文字）｜顯示週期｜鎖定｜隱藏｜刪除；臨時的量尺只有「釘住」與「關掉」。
// 這是畫線模組唯一的 HTML 浮層；按這裡不讓圖表收到（不拖圖、不出十字線、鍵盤不給圖）。
import { isFixedPrice, STROKES, strokeOf, withStroke } from '@istock/sdk';
import type { Drawing, DrawingColor, DrawingDash } from '@istock/sdk';
import { toolOf } from '../tools/index.ts';

const SVG = 'http://www.w3.org/2000/svg';

/** 小工具列上能選的顏色（主題的畫線 8 色，加上漲、跌色）。 */
export const BAR_COLORS: readonly DrawingColor[] = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'up', 'down'];
const COLOR_NAMES: Record<string, string> = { c1: '青', c2: '白', c3: '粉', c4: '灰', c5: '紫', c6: '沙', c7: '藍', c8: '藕', up: '漲色', down: '跌色', accent: '重點色' };
const DASH_NAMES: Record<DrawingDash, string> = { solid: '實線', dash: '虛線', dot: '點線' };
/** 顯示週期能勾的（K 線圖的固定週期 MINUTE_CHOICES 與日週月；那邊加了這裡也要加）。 */
export const BAR_INTERVALS: readonly { id: string; label: string }[] = [
  { id: '1m', label: '1分' }, { id: '2m', label: '2分' }, { id: '3m', label: '3分' }, { id: '5m', label: '5分' }, { id: '10m', label: '10分' },
  { id: '15m', label: '15分' }, { id: '30m', label: '30分' },
  { id: '60m', label: '60分' }, { id: '1d', label: '日' }, { id: '1w', label: '週' }, { id: '1mo', label: '月' },
];

const ICONS = {
  extend: 'M2 14 L14 2 M10 2 H14 V6 M2 10 V14 H6',
  fixed: 'M2 8 H14 M8 3 V8 M6 3 H10',
  intervals: 'M2 4 H14 M2 8 H14 M2 12 H9',
  lock: 'M4 7 H12 V14 H4 Z M5.5 7 V5 A2.5 2.5 0 0 1 10.5 5 V7',
  unlock: 'M4 7 H12 V14 H4 Z M5.5 7 V5 A2.5 2.5 0 0 1 10.5 4',
  hide: 'M1 8 Q8 2 15 8 Q8 14 1 8 Z M3 13 L13 3',
  trash: 'M3 4 H13 M6 4 V2 H10 V4 M4 4 L5 14 H11 L12 4',
  pin: 'M8 9 V15 M4 9 H12 M5 9 L6 2 H10 L11 9',
  close: 'M3 3 L13 13 M13 3 L3 13',
  edit: 'M3 13 L4 10 L11 3 L13 5 L6 12 Z',
  price: 'M1 8 L5 4 H15 V12 H5 Z',
  side: 'M5 13 V3 M2 6 L5 3 L8 6 M11 3 V13 M8 10 L11 13 L14 10',
} as const;

export interface BarActions {
  /** 換掉選取的那一條（一步，可以上一步）。 */
  edit(change: (d: Drawing) => Drawing): void;
  toggleFixed(): void;
  remove(): void;
  hide(): void;
  editText(): void;
  /** 右側的價格標不標（只有這台裝置）。 */
  togglePrice(): void;
  /** 之後新畫的同一種線都用選取這一條的樣子。 */
  saveDefault(): void;
  /** 臨時的量尺：釘住（存成線）、關掉。 */
  pin(): void;
  dismissRuler(): void;
  /** 顏色（主題色號 → 實際的顏色，畫色點用）。 */
  colorOf(color: string): string;
}

export interface BarTarget {
  /** 選取的那一條；臨時的量尺是 undefined。 */
  drawing: Drawing | undefined;
  ruler: boolean;
  /** 這一條的右側價格開著。 */
  price: boolean;
  /** 線在畫面上的外框（CSS 像素，K 線那一格的左上角是 0）。 */
  box: { x0: number; y0: number; x1: number; y1: number } | undefined;
  /** K 線那一格的大小。 */
  width: number;
  height: number;
}

export interface Bar {
  render(target: BarTarget | undefined): void;
  /** 畫面變了：只改位置。 */
  place(target: BarTarget | undefined): void;
  readonly element: HTMLElement;
  dispose(): void;
}

const icon = (d: string, extra?: (svg: SVGSVGElement) => void) => {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  extra?.(svg);
  return svg;
};

/** 按這裡不讓圖表收到（不拖圖、不出十字線）；按鈕不拿走焦點，滑鼠按完 Esc、Delete、Ctrl＋Z 照常給圖（獨立查核必修 3）；用鍵盤按的焦點留在小工具列。 */
export const keepChartFocus = (el: HTMLElement, chart: Element | null) => {
  for (const type of ['pointerdown', 'touchstart', 'dblclick', 'wheel'] as const) el.addEventListener(type, (e) => e.stopPropagation(), { passive: true });
  el.addEventListener('mousedown', (e) => { e.stopPropagation(); e.preventDefault(); });
  el.addEventListener('click', (e) => { if (e.detail > 0) (chart as HTMLElement | null)?.focus?.({ preventScroll: true }); }, true);
};

export function createBar(host: Element, actions: BarActions): Bar {
  const el = document.createElement('div');
  el.className = 'dr-bar';
  el.hidden = true;
  keepChartFocus(el, host.parentElement);
  host.append(el);
  let popover: HTMLElement | undefined;
  let popKind = '';
  let size = { w: 0, h: 0 };
  let current: BarTarget | undefined;
  /** 小工具列現在的位置；lineAbove：線在小工具列上面（小工具列放在線的下方或貼上緣）。 */
  let pos = { y: 0, lineAbove: true };

  const button = (title: string, d: string, act: () => void, opts: { on?: boolean; disabled?: boolean; label?: string | undefined; cls?: string; act?: string } = {}) => {
    const b = document.createElement('button');
    b.type = 'button';
    if (opts.act) b.dataset.act = opts.act;
    b.className = `dr-b${opts.on ? ' on' : ''}${opts.cls ? ` ${opts.cls}` : ''}`;
    b.title = title;
    b.setAttribute('aria-label', title);
    if (opts.on !== undefined) b.setAttribute('aria-pressed', String(opts.on));
    b.disabled = opts.disabled === true;
    b.append(icon(d));
    if (opts.label) { const s = document.createElement('span'); s.textContent = opts.label; b.append(s); }
    b.addEventListener('click', (e) => { e.stopPropagation(); act(); });
    return b;
  };
  const sep = () => { const s = document.createElement('span'); s.className = 'dr-sep'; return s; };

  const openPop = (kind: string, fill: (pop: HTMLElement) => void) => {
    if (popover && popKind === kind) { closePop(); return; }
    closePop();
    popover = document.createElement('div');
    popover.className = 'dr-pop';
    popKind = kind;
    fill(popover);
    el.append(popover);
    // 選單開在小工具列離線遠的那一邊（不蓋住正在改的線）；那邊放不下改另一邊（獨立查核必修 4：往上開被圖面切掉）
    const ph = popover.offsetHeight + 6;
    const above = pos.y;
    const below = (current?.height ?? 0) - pos.y - size.h;
    const down = pos.lineAbove ? (below >= ph || below >= above) : !(above >= ph || above >= below);
    popover.classList.toggle('dr-pop-down', down);
  };
  const closePop = () => { popover?.remove(); popover = undefined; popKind = ''; };

  const swatch = (color: string, title: string, on: boolean, act: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `dr-swatch${on ? ' on' : ''}`;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.style.setProperty('--sw', actions.colorOf(color));
    b.addEventListener('click', (e) => { e.stopPropagation(); act(); });
    return b;
  };

  const render = (target: BarTarget | undefined) => {
    current = target;
    closePop();
    el.replaceChildren();
    if (!target || (!target.drawing && !target.ruler)) { el.hidden = true; return; }
    el.hidden = false;
    const d = target.drawing;
    const title = document.createElement('span');
    title.className = 'dr-title';
    const def = d ? toolOf(d.kind) : toolOf('measure');
    const color = d ? (d.kind === 'mark' ? (d.side === 'sell' ? 'down' : 'up') : d.style.color) : 'accent';
    const glyph = icon('M1 12 L13 4', (svg) => { svg.style.color = actions.colorOf(color); });
    glyph.classList.add('dr-glyph');
    title.append(glyph, document.createTextNode(d?.kind === 'mark' ? (d.side === 'sell' ? '賣點' : '買點') : (def?.title ?? '')));
    el.append(title);
    if (!d) {
      // 臨時的量尺：釘住才存
      el.append(sep(), button('釘住：存起來、每台都看得到', ICONS.pin, actions.pin, { label: '釘住', act: 'pin' }), button('關掉量尺（Esc）', ICONS.close, actions.dismissRuler, { act: 'close' }));
      size = { w: el.offsetWidth, h: el.offsetHeight };
      place(target);
      return;
    }
    const locked = d.locked;
    el.append(sep());
    if (d.kind !== 'mark' && d.kind !== 'measure') {
      const b = button('顏色', 'M0 0', () => openPop('color', (pop) => {
        for (const c of BAR_COLORS) pop.append(swatch(c, COLOR_NAMES[c] ?? c, d.style.color === c, () => { actions.edit((x) => ({ ...x, style: { ...x.style, color: c } })); }));
      }), { disabled: locked, cls: 'dr-color', act: 'color' });
      b.replaceChildren();
      const dot = document.createElement('span');
      dot.className = 'dr-dot';
      dot.style.background = actions.colorOf(d.style.color);
      b.append(dot);
      el.append(b);
    }
    if (d.kind !== 'mark' && d.kind !== 'text' && d.kind !== 'measure') {
      const b = button(`粗細與線型：${strokeOf(d.style)} 點、${DASH_NAMES[d.style.dash]}`, d.style.dash === 'solid' ? 'M1 8 H15' : d.style.dash === 'dash' ? 'M1 8 H5 M8 8 H12' : 'M1 8 H2 M5 8 H6 M9 8 H10 M13 8 H14', () => openPop('line', (pop) => {
        for (const w of STROKES) {
          const o = button(`${w} 點`, 'M1 8 H15', () => actions.edit((x) => ({ ...x, style: withStroke(x.style, w) })), { on: strokeOf(d.style) === w, cls: 'dr-opt' });
          (o.querySelector('path') as SVGPathElement).style.strokeWidth = String(w);
          pop.append(o);
        }
        pop.append(sep());
        for (const dash of ['solid', 'dash', 'dot'] as const) {
          pop.append(button(DASH_NAMES[dash], dash === 'solid' ? 'M1 8 H15' : dash === 'dash' ? 'M1 8 H5 M8 8 H12' : 'M1 8 H2 M5 8 H6 M9 8 H10 M13 8 H14',
            () => actions.edit((x) => ({ ...x, style: { ...x.style, dash } })), { on: d.style.dash === dash, cls: 'dr-opt' }));
        }
        pop.append(sep(), button(`之後新畫的${def?.title}都用這個樣子`, ICONS.pin, () => { closePop(); actions.saveDefault(); }, { label: '設成預設', act: 'default' }));
      }), { disabled: locked, cls: 'dr-line', act: 'line' });
      (b.querySelector('path') as SVGPathElement).style.strokeWidth = String(Math.min(strokeOf(d.style), 3));
      el.append(b);
    }
    if (def?.extendable) {
      const ext = d.style.extend ?? 'none';
      const on = ext !== 'none';
      const next = d.kind === 'rect' ? 'right' : 'both';
      el.append(button(on ? '不延伸' : (d.kind === 'rect' ? '往右延伸到最新' : '往兩邊延伸'), ICONS.extend, () => actions.edit((x) => ({ ...x, style: { ...x.style, extend: on ? 'none' : next } })), { on, disabled: locked, act: 'extend' }));
    }
    if (d.kind === 'hline') {
      const fixed = isFixedPrice(d);
      el.append(button(fixed ? '固定價格（除權息時不動）：按一下改成跟著 K 棒' : '跟著 K 棒（除權息時跟著移動）：按一下改成固定價格', ICONS.fixed, actions.toggleFixed, { on: fixed, disabled: locked, label: fixed ? '固定' : undefined, act: 'fixed' }));
    }
    if (d.kind === 'mark') {
      el.append(button(d.side === 'sell' ? '改成買點' : '改成賣點', ICONS.side, () => actions.edit((x) => ({ ...x, side: x.side === 'sell' ? 'buy' : 'sell', style: { ...x.style, color: x.side === 'sell' ? 'up' : 'down' } })), { disabled: locked, label: d.side === 'sell' ? '賣' : '買', act: 'side' }));
    }
    if (d.kind === 'text') el.append(button('改文字（點兩下文字也可以）', ICONS.edit, actions.editText, { disabled: locked, act: 'text' }));
    const all = d.intervals === 'all';
    el.append(button(all ? '顯示週期：每個週期（太短自動藏）' : `顯示週期：${(d.intervals as string[]).length} 種`, ICONS.intervals, () => openPop('intervals', (pop) => {
      const row = (label: string, on: boolean, act: () => void) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `dr-check${on ? ' on' : ''}`;
        b.setAttribute('aria-pressed', String(on));
        b.textContent = label;
        b.addEventListener('click', (e) => { e.stopPropagation(); act(); });
        return b;
      };
      pop.classList.add('dr-pop-list');
      pop.append(row('每個週期', all, () => actions.edit((x) => ({ ...x, intervals: 'all' }))));
      for (const it of BAR_INTERVALS) {
        const on = !all && (d.intervals as string[]).includes(it.id);
        pop.append(row(it.label, on, () => actions.edit((x) => {
          const list = x.intervals === 'all' ? [] : [...x.intervals];
          const next = on ? list.filter((v) => v !== it.id) : [...list, it.id];
          return { ...x, intervals: next.length ? next : 'all' };
        })));
      }
    }), { on: !all, disabled: locked, act: 'intervals' }));
    el.append(sep());
    el.append(button(locked ? '解除鎖定' : '鎖定：不能拖、不能刪', locked ? ICONS.lock : ICONS.unlock, () => actions.edit((x) => ({ ...x, locked: !x.locked })), { on: locked, act: 'lock' }));
    el.append(button(`${target.price ? '收起' : '顯示'}右側的價格（只有這台裝置）`, ICONS.price, actions.togglePrice, { on: target.price, act: 'price' }));
    el.append(button('隱藏這一條', ICONS.hide, actions.hide, { act: 'hide' }));
    const del = button('刪除（Delete）', ICONS.trash, actions.remove, { disabled: locked, cls: 'dr-del', act: 'delete' });
    const kbd = document.createElement('kbd');
    kbd.textContent = 'Del';
    del.append(kbd);
    el.append(del);
    size = { w: el.offsetWidth, h: el.offsetHeight };
    place(target);
  };

  const place = (target: BarTarget | undefined) => {
    if (!target || el.hidden) return;
    current = target;
    const { w, h } = size;
    const pad = 14;
    let x: number;
    let y: number;
    const b = target.box;
    let lineAbove = true;
    if (b) {
      x = Math.min(Math.max((b.x0 + b.x1) / 2 - w / 2, 4), Math.max(4, target.width - w - 4));
      if (b.y1 + pad + h <= target.height - 4) y = b.y1 + pad;
      else if (b.y0 - pad - h >= 4) { y = b.y0 - pad - h; lineAbove = false; }
      else { x = Math.max(4, (target.width - w) / 2); y = 4; }
    } else { x = Math.max(4, (target.width - w) / 2); y = 4; }
    pos = { y, lineAbove };
    el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  };

  return {
    element: el,
    render,
    place: (t) => { if (t && current && !el.hidden) place(t); },
    dispose() { el.remove(); },
  };
}
