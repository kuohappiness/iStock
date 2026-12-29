// 手機的到價提示（docs/plans/ui-design.md〈手機版（談定的樣子）〉自選股頁的「提示訊息」）：App 開著時有新的觸發，
// 從底部快捷列上方浮出一個細框的提示：股票、條件、觸發時間與現價，右邊「查看」換到那一檔的個股頁；左右滑掉就關閉。
// 💡 30 秒沒動也自己收起來（數字照樣留在快捷列的提醒那一格）。開 App 之前就有的觸發不跳（看快捷列的數字）。
// 電腦版、iPad 是另一個（alert-desk.ts）：上方中間、有提示音。
import type { AlertAccess, AlertEvent, InstrumentId, InstrumentInfo } from '@istock/sdk';
import { attachSwipe, BELL, cardText, createCardText } from './alert-card.ts';
import { watchTriggers } from './alert-pick.ts';

/** 💡 提示自己收起來的時間。 */
export const TOAST_MS = 30_000;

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
  box.innerHTML = BELL;
  const text = createCardText();
  const view = document.createElement('button');
  view.type = 'button';
  view.className = 'at-view';
  view.textContent = '查看';
  box.append(text.element, view);

  let shown: AlertEvent | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hide = () => { box.hidden = true; shown = undefined; clearTimeout(timer); };
  const show = (e: AlertEvent) => {
    const what = cardText(e, deps.info(e.instrument!));
    text.set(what);
    const hint = document.createElement('span');
    hint.className = 'at-hint';
    hint.textContent = '← 滑掉關閉';
    text.sub.append(hint);
    view.setAttribute('aria-label', `查看 ${what.name}`);
    shown = e;
    box.style.transform = '';
    box.style.opacity = '';
    box.hidden = false;
    clearTimeout(timer);
    timer = setTimeout(hide, TOAST_MS);
  };
  // 一次只放得下一則：換成最新的那一則
  const off = watchTriggers(deps.alerts, (events) => show(events.at(-1)!));

  view.addEventListener('click', () => { const id = shown?.instrument; hide(); if (id) deps.open(id); });
  attachSwipe(box, hide);

  return { element: box, dispose: () => { off(); clearTimeout(timer); box.remove(); } };
}
