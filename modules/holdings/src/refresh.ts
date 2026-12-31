// 「更新」按鈕（docs/tasks/accounting.md 3a 第 4 點、3c）：庫存面板與個股頁那一行共用，按了請伺服器現在去查一次。寫什麼由 core.ts 決定。
import type { AccountAccess } from '@istock/sdk';
import type { Action } from './core.ts';
import { el, put } from './dom.ts';

const REDO = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12a7 7 0 1 1-2.2-5.1M19.2 3.8v4.2h-4.2"/></svg>';

export function refreshButton(parent: HTMLElement, account: Pick<AccountAccess, 'refresh' | 'cancelRefresh'>): { element: HTMLButtonElement; set(action: Action): void } {
  const element = el('button', 'hd-refresh', parent) as HTMLButtonElement;
  element.type = 'button';
  element.innerHTML = REDO;
  const text = el('span', '', element);
  let does: Action['does'] = null;
  element.addEventListener('click', () => { if (does === 'refresh') account.refresh(); else if (does === 'cancel') account.cancelRefresh(); });
  return {
    element,
    set(action) {
      does = action.does;
      put(text, action.icon ? '' : action.label);
      const name = action.icon ? action.label : '';
      if (element.title !== name) { element.title = name; if (name) element.setAttribute('aria-label', name); else element.removeAttribute('aria-label'); }
      // 只在真的不能按時停用；用 aria-disabled 會讓人以為按了沒反應
      if (element.disabled !== (does === null)) element.disabled = does === null;
      element.classList.toggle('hd-plain', !action.label.includes('更新'));
    },
  };
}
