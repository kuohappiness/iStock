// 自選股收起來時在標題列換檔（docs/tasks/desktop-layout.md 第 7 段第 2 點，草稿 P08）：股名兩邊 ‹ ›、後面「第 2 檔 · 共 12」。
// 順序照自選股清單畫面上的（排序中就照排過的）、頭尾接起來（SDK 的 neighbours，和手機左右滑同一份規則）。
// 版面說要自己換檔（PanelContext.switcher）才出現；目前這一檔不在清單裡、清單不到兩檔時 ‹ › 與第幾檔藏起來（股名照樣能點開清單挑）。
import { neighbours } from '@istock/sdk';
import type { InstrumentId, PanelContext } from '@istock/sdk';

export interface Stepper {
  /** 照現在的清單重寫；on 是現在要不要出現。 */
  update(on: boolean): void;
  dispose(): void;
}

/** title 是標題列那一行，name 是股名（‹ 放在它前面）。 */
export function createStepper(context: PanelContext<HTMLElement>, title: HTMLElement, current: () => InstrumentId | undefined): Stepper {
  const near = () => neighbours(context.watchlist.shownOrder(), current());
  const button = (cls: string, text: string, label: string, pick: 'prev' | 'next') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `kl-step ${cls}`;
    b.textContent = text;
    b.setAttribute('aria-label', label);
    // 按下去那一刻再算一次：排序中的清單隨時在變
    b.addEventListener('click', (e) => { const n = near(); if (n) context.select(n[pick], { timeStamp: e.timeStamp, kind: 'pointer', repeat: false }); });
    return b;
  };
  const prev = button('kl-prev', '‹', '上一檔', 'prev');
  const next = button('kl-next', '›', '下一檔', 'next');
  const place = document.createElement('span');
  place.className = 'kl-place';
  title.append(prev, next, place);
  let on = false;
  const paint = () => {
    const n = on ? near() : undefined;
    title.classList.toggle('kl-stepping', !!n);
    prev.hidden = next.hidden = place.hidden = !n;
    const text = n ? `第 ${n.index} 檔 · 共 ${n.total}` : '';
    if (place.textContent !== text) place.textContent = text;
  };
  // 清單自己重排（照漲跌幅排序）不會通知：出現時每秒看一次
  let timer: ReturnType<typeof setInterval> | undefined;
  const offList = context.watchlist.onChange(paint);
  paint();
  return {
    update(show) {
      on = show;
      if (on && timer === undefined) timer = setInterval(paint, 1000);
      if (!on) { clearInterval(timer); timer = undefined; }
      paint();
    },
    dispose() { clearInterval(timer); offList(); },
  };
}
