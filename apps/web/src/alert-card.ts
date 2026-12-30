// 到價提示的一則（手機 alert-toast.ts、電腦 alert-desk.ts 共用）：鈴鐺、股票與條件、觸發時間與現價，以及手指左右滑掉。
// 放在哪裡、多大、多久收起來，由各自的檔決定。
import { describeCondition, formatClock, formatPrice, marketTag, sideName } from '@istock/sdk';
import type { AlertEvent, InstrumentInfo } from '@istock/sdk';

/** 💡 滑多遠算滑掉（像素）。 */
export const SWIPE_PX = 80;

export const BELL = '<svg class="at-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z"/><path d="M10 21a2 2 0 0 0 4 0"/></svg>';

export interface CardText {
  name: string;
  /** 名稱旁邊的代號，只有美股寫：英文名省略之後，同一家公司的 ETF 分不出是哪一檔。 */
  code: string;
  /** 例如「漲到 1,000」。 */
  cond: string;
  /** 例如「10:21:08 觸發」。 */
  when: string;
  price?: { text: string; tone: 'up' | 'down' };
}

export function cardText(e: AlertEvent, info: InstrumentInfo | undefined): CardText {
  const id = e.instrument!;
  const decimals = info?.priceDecimals ?? 2;
  return {
    name: info ? info.name : id.split(':')[1] ?? id,
    code: info && marketTag(id) ? sideName(id, info) : '',
    cond: e.condition && e.value !== undefined ? describeCondition({ condition: e.condition, value: e.value }, decimals, e.level) : '到價',
    when: `${formatClock(e.tradeTs ?? e.recvTs, id, true)} 觸發`,
    // 漲到、漲幅到的用漲的顏色，跌到、跌幅到的用跌的顏色
    ...(e.price === undefined ? {} : { price: { text: formatPrice(e.price, decimals), tone: e.condition?.endsWith('lte') ? 'down' as const : 'up' as const } }),
  };
}

/** 兩行字的格子；set 換成另一則。 */
export function createCardText(): { element: HTMLElement; set(text: CardText): void; sub: HTMLElement } {
  const el = (tag: string, cls: string) => { const e = document.createElement(tag); e.className = cls; return e; };
  const element = el('div', 'at-text');
  const title = el('div', 'at-title');
  const name = el('span', 'at-name');
  const code = el('span', 'at-code');
  const cond = el('span', 'at-cond');
  const sub = el('div', 'at-sub');
  title.append(name, code, cond);
  element.append(title, sub);
  return {
    element, sub,
    set(text) {
      name.textContent = text.name;
      code.textContent = text.code;
      cond.textContent = text.cond;
      const when = el('span', 'at-when');
      when.textContent = text.when;
      sub.replaceChildren(when);
      if (!text.price) return;
      const now = el('span', 'at-now');
      const price = el('span', `at-price ${text.price.tone}`);
      price.textContent = text.price.text;
      now.append(' · 現價 ', price);
      sub.append(now);
    },
  };
}

/** 左右滑掉：跟著手指走，滑過 SWIPE_PX 就叫 gone，不夠就彈回去。按在按鈕上的不算；touchOnly 時滑鼠不算。 */
export function attachSwipe(box: HTMLElement, gone: () => void, touchOnly = false): void {
  let drag: { id: number; x: number; dx: number } | undefined;
  const reset = () => { box.style.transform = ''; box.style.opacity = ''; };
  box.addEventListener('pointerdown', (e) => {
    if ((e.target as Element).closest('button') || (touchOnly && e.pointerType === 'mouse')) return;
    drag = { id: e.pointerId, x: e.clientX, dx: 0 };
    box.setPointerCapture(e.pointerId);
  });
  box.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag.dx = e.clientX - drag.x;
    box.style.transform = `translateX(${drag.dx}px)`;
    box.style.opacity = String(Math.max(0.2, 1 - Math.abs(drag.dx) / 240));
  });
  const end = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    const away = Math.abs(drag.dx) >= SWIPE_PX;
    drag = undefined;
    reset();
    if (away) gone();
  };
  box.addEventListener('pointerup', end);
  box.addEventListener('pointercancel', end);
}
