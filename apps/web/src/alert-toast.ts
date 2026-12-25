// 手機的到價提示（docs/plans/ui-design.md〈手機版（談定的樣子）〉自選股頁的「提示訊息」）：App 開著時有新的觸發，
// 從底部快捷列上方浮出一個細框的提示：股票、條件、觸發時間與現價，右邊「查看」換到那一檔的個股頁；左右滑掉就關閉。
// 💡 30 秒沒動也自己收起來（數字照樣留在快捷列的提醒那一格）。開 App 之前就有的觸發不跳（看快捷列的數字）。
import { describeCondition, formatClock, formatPrice, mainName } from '@istock/sdk';
import type { AlertAccess, AlertEvent, InstrumentId, InstrumentInfo } from '@istock/sdk';
import { newTrigger } from './alert-pick.ts';

/** 💡 提示自己收起來的時間、滑多遠算滑掉（像素）。 */
export const TOAST_MS = 30_000;
export const SWIPE_PX = 80;

export interface ToastDeps {
  alerts: Pick<AlertAccess, 'events' | 'state' | 'onChange'>;
  info(id: InstrumentId): InstrumentInfo | undefined;
  /** 「查看」：換到那一檔的個股頁。 */
  open(id: InstrumentId): void;
}

export function createAlertToast(deps: ToastDeps): { element: HTMLElement; dispose(): void } {
  const box = document.createElement('div');
  box.className = 'alert-toast';
  box.setAttribute('role', 'status');
  box.hidden = true;
  box.innerHTML = '<svg class="at-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z"/><path d="M10 21a2 2 0 0 0 4 0"/></svg>';
  const text = document.createElement('div');
  text.className = 'at-text';
  const title = document.createElement('div');
  title.className = 'at-title';
  const name = document.createElement('span');
  name.className = 'at-name';
  const cond = document.createElement('span');
  cond.className = 'at-cond';
  title.append(name, cond);
  const sub = document.createElement('div');
  sub.className = 'at-sub';
  text.append(title, sub);
  const view = document.createElement('button');
  view.type = 'button';
  view.className = 'at-view';
  view.textContent = '查看';
  box.append(text, view);

  let shown: AlertEvent | undefined;
  let last = 0;
  let ready = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hide = () => { box.hidden = true; shown = undefined; clearTimeout(timer); box.style.transform = ''; box.style.opacity = ''; };
  const show = (e: AlertEvent) => {
    const id = e.instrument!;
    const info = deps.info(id);
    const decimals = info?.priceDecimals ?? 2;
    name.textContent = info ? mainName(info) : id.split(':')[1] ?? id;
    cond.textContent = e.condition && e.value !== undefined ? describeCondition({ condition: e.condition, value: e.value }, decimals, e.level) : '到價';
    sub.replaceChildren();
    const when = formatClock(e.tradeTs ?? e.recvTs, id, true);
    sub.append(`${when} 觸發`);
    if (e.price !== undefined) {
      const price = document.createElement('span');
      // 漲到、漲幅到的用漲的顏色，跌到、跌幅到的用跌的顏色
      price.className = `at-price ${e.condition?.endsWith('lte') ? 'down' : 'up'}`;
      price.textContent = formatPrice(e.price, decimals);
      sub.append(' · 現價 ', price);
    }
    const hint = document.createElement('span');
    hint.className = 'at-hint';
    hint.textContent = '← 滑掉關閉';
    sub.append(hint);
    view.setAttribute('aria-label', `查看 ${name.textContent}`);
    shown = e;
    box.style.transform = '';
    box.style.opacity = '';
    box.hidden = false;
    clearTimeout(timer);
    timer = setTimeout(hide, TOAST_MS);
  };
  const check = () => {
    if (deps.alerts.state() !== 'ready') return;
    const events = deps.alerts.events();
    const max = events.reduce((m, e) => Math.max(m, e.id), 0);
    // 第一次拿到清單：之前的都不跳
    if (!ready) { ready = true; last = max; return; }
    const e = newTrigger(events, last);
    last = Math.max(last, max);
    if (e) show(e);
  };
  const off = deps.alerts.onChange(check);
  check();

  view.addEventListener('click', () => { const id = shown?.instrument; hide(); if (id) deps.open(id); });

  // 左右滑掉
  let drag: { id: number; x: number; dx: number } | undefined;
  box.addEventListener('pointerdown', (e) => { if ((e.target as Element).closest('.at-view')) return; drag = { id: e.pointerId, x: e.clientX, dx: 0 }; box.setPointerCapture(e.pointerId); });
  box.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag.dx = e.clientX - drag.x;
    box.style.transform = `translateX(${drag.dx}px)`;
    box.style.opacity = String(Math.max(0.2, 1 - Math.abs(drag.dx) / 240));
  });
  const end = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    const gone = Math.abs(drag.dx) >= SWIPE_PX;
    drag = undefined;
    if (gone) hide(); else { box.style.transform = ''; box.style.opacity = ''; }
  };
  box.addEventListener('pointerup', end);
  box.addEventListener('pointercancel', end);

  return { element: box, dispose: () => { off(); clearTimeout(timer); box.remove(); } };
}
