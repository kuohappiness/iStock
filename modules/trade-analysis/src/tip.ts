// 名稱的說明卡：滑鼠停著、鍵盤移到、手指點一下 [data-term] 就出現；Esc、移開、捲動、點別的地方收起來。整頁共用一張，不擋滑鼠。
// 圖上的提示（tooltip）也在這裡：跟著游標，內容由圖給。
import { h } from './dom.ts';
import { TERMS } from './terms.ts';
import type { TermName } from './terms.ts';

export interface Tips {
  /** 圖上的提示：放在畫面座標 (x, y) 旁邊；null 是收起來。 */
  chart(at: { x: number; y: number; rows: readonly (Node | string)[] } | null): void;
  /** 內容要重算（遮住金額、換了報表）：先全部收起來。 */
  hide(): void;
  dispose(): void;
}

const EDGE = 8;

export function createTips(root: HTMLElement, yours: (name: TermName) => string | undefined): Tips {
  const card = h('div', { class: 'ta-tip', role: 'tooltip', id: 'ta-tip', hidden: true });
  const point = h('div', { class: 'ta-point', 'aria-hidden': 'true', hidden: true });
  root.append(card, point);
  let current: HTMLElement | undefined;
  let touched = false;

  const show = (target: HTMLElement) => {
    if (target === current) return;
    hide();
    const name = target.dataset.term as TermName;
    const t = TERMS[name];
    const mine = yours(name);
    card.replaceChildren(
      h('strong', {}, name), h('p', {}, t.plain),
      ...(t.how ? [h('p', { class: 'ta-tip-more' }, h('i', {}, '算法'), t.how)] : []),
      ...(mine ? [h('p', { class: 'ta-tip-more' }, h('i', {}, '你的'), mine)] : []));
    card.hidden = false;
    current = target;
    target.setAttribute('aria-describedby', card.id);
    const at = target.getBoundingClientRect();
    const [w, height] = [card.offsetWidth, card.offsetHeight];
    card.style.left = `${Math.max(EDGE, Math.min(at.left - 14, innerWidth - w - EDGE))}px`;
    const below = at.bottom + EDGE;
    card.style.top = `${below + height + EDGE > innerHeight && at.top > height + EDGE ? at.top - height - EDGE : below}px`;
  };
  const hide = () => {
    current?.removeAttribute('aria-describedby');
    current = undefined;
    card.hidden = true;
    card.replaceChildren();
  };
  const chart: Tips['chart'] = (at) => {
    point.hidden = at === null;
    // 收起來時內容一起清掉：裡面有價格與均價，遮住金額、帳務清掉之後不能還留著
    if (!at) { point.replaceChildren(); return; }
    point.replaceChildren(...at.rows.map((r) => (typeof r === 'string' ? h('div', {}, r) : r)));
    const [w, height] = [point.offsetWidth, point.offsetHeight];
    point.style.left = `${at.x + 14 + w + EDGE > innerWidth ? Math.max(EDGE, at.x - 14 - w) : at.x + 14}px`;
    point.style.top = `${Math.max(EDGE, Math.min(at.y - height / 2, innerHeight - height - EDGE))}px`;
  };

  const target = (e: Event): HTMLElement | null => (e.target instanceof Element ? e.target.closest<HTMLElement>('[data-term]') : null);
  const stop = new AbortController();
  const on = (type: string, listener: (e: Event) => void, options: AddEventListenerOptions = {}) => root.addEventListener(type, listener, { ...options, signal: stop.signal });
  // 滑鼠：名稱停一下就出現；分頁這類按了會做事的多等一會兒，按過之後滑鼠沒動就不再出現（不擋剛換好的圖；整頁重畫時，沒動的滑鼠也會收到「移進來」）
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let pressed: { x: number; y: number } | undefined;
  const cancel = () => { clearTimeout(waiting); waiting = undefined; };
  on('pointerdown', (e) => {
    touched = (e as PointerEvent).pointerType !== 'mouse';
    const t = target(e);
    cancel();
    const button = t instanceof HTMLButtonElement;
    pressed = !touched && button ? { x: (e as PointerEvent).clientX, y: (e as PointerEvent).clientY } : undefined;
    // 手指再點一次同一個是收起來；滑鼠按名稱留著
    if (!t || (touched ? t === current : button)) hide(); else show(t);
  });
  on('pointerover', (e) => {
    if ((e as PointerEvent).pointerType !== 'mouse') return;
    const t = target(e);
    if (t && t === current) return;
    cancel();
    const { clientX: x, clientY: y } = e as PointerEvent;
    if (pressed && Math.hypot(x - pressed.x, y - pressed.y) < 4) return;
    pressed = undefined;
    hide();
    if (t) { waiting = setTimeout(() => { if (t.isConnected) show(t); }, t instanceof HTMLButtonElement ? 600 : 120); }
  });
  on('pointerleave', (e) => { if ((e as PointerEvent).pointerType !== 'mouse') return; cancel(); pressed = undefined; hide(); });
  on('focusin', (e) => { const t = target(e); if (t?.matches(':focus-visible') && !touched) show(t); });
  on('focusout', () => { if (!touched) hide(); });
  on('keydown', (e) => { touched = false; if ((e as KeyboardEvent).key === 'Escape' && !card.hidden) { hide(); e.stopPropagation(); } });
  on('scroll', () => { hide(); chart(null); }, { capture: true, passive: true });

  return { chart, hide() { cancel(); hide(); chart(null); }, dispose() { cancel(); stop.abort(); card.remove(); point.remove(); } };
}
