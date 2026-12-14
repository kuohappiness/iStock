// 分頁標籤列右邊的「⋯」（docs/tasks/desktop-layout.md 第 4 段，草稿 P07 左下那組分頁）：選中的那一頁有顯示選項
// （PanelTab.setMenu）才出現；點了在按鈕下面列出那幾個勾選項目，勾了就叫那一項的 onChange。版面只畫，值由面板自己記。
// 選單掛在 <body>（標籤列的高度是固定的、會切掉超出的部分）；點外面、按 Esc 收起來。
import type { PanelMenuItem } from '@istock/sdk';

export interface TabMenu {
  readonly element: HTMLElement;
  /** 選中的那一頁換了、選項變了：重畫按鈕（沒有選項就藏起來）與開著的選單。 */
  refresh(): void;
  dispose(): void;
}

let uid = 0;

export function createTabMenu(items: () => readonly PanelMenuItem[]): TabMenu {
  const element = document.createElement('div');
  element.className = 'dock-actions';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'dock-menu-toggle';
  button.textContent = '⋯';
  button.setAttribute('aria-label', '這一頁的顯示選項');
  button.setAttribute('aria-expanded', 'false');
  button.hidden = true;
  const pop = document.createElement('div');
  pop.className = 'dock-menu';
  pop.id = `dock-menu-${++uid}`;
  pop.setAttribute('role', 'group');
  pop.setAttribute('aria-label', '顯示選項');
  pop.hidden = true;
  button.setAttribute('aria-controls', pop.id);
  element.append(button);
  document.body.append(pop);

  const close = () => {
    pop.hidden = true;
    button.setAttribute('aria-expanded', 'false');
  };
  const paint = (list: readonly PanelMenuItem[]) => {
    // 勾選框正有焦點時（用鍵盤勾）重畫後放回同一項
    const focused = (document.activeElement as HTMLElement | null)?.closest?.<HTMLElement>('.dock-menu-item')?.dataset.item;
    pop.replaceChildren(...list.map((item) => {
      const label = document.createElement('label');
      label.className = 'dock-menu-item';
      label.dataset.item = item.id;
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = item.checked;
      box.addEventListener('change', () => item.onChange(box.checked));
      label.append(box, ` ${item.label}`);
      return label;
    }));
    if (focused) pop.querySelector<HTMLElement>(`.dock-menu-item[data-item="${CSS.escape(focused)}"] input`)?.focus({ preventScroll: true });
  };
  const place = () => {
    const r = button.getBoundingClientRect();
    pop.style.top = `${Math.round(r.bottom + 2)}px`;
    pop.style.right = `${Math.round(Math.max(0, document.documentElement.clientWidth - r.right))}px`;
  };
  const refresh = () => {
    const list = items();
    button.hidden = list.length === 0;
    if (!list.length) { close(); return; }
    if (!pop.hidden) paint(list);
  };
  button.addEventListener('click', (e) => {
    if (!pop.hidden) { close(); return; }
    const list = items();
    if (!list.length) return;
    paint(list);
    place();
    pop.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    // 用鍵盤打開的（Enter、空白鍵，detail 是 0）：焦點放到第一個勾選框（選單掛在 <body> 最後面，用 Tab 要走完整頁才到）
    if (e.detail === 0) pop.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true });
  });
  const onOutside = (e: PointerEvent) => {
    const t = e.target as Node;
    if (!pop.hidden && !pop.contains(t) && !button.contains(t)) close();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || pop.hidden) return;
    const inside = pop.contains(document.activeElement);
    close();
    if (inside) button.focus({ preventScroll: true });
  };
  document.addEventListener('pointerdown', onOutside);
  document.addEventListener('keydown', onKey);
  // 視窗變了大小，按鈕的位置跟著變：收起來（不追著重排）
  window.addEventListener('resize', close);
  return {
    element,
    refresh,
    dispose: () => {
      document.removeEventListener('pointerdown', onOutside);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', close);
      pop.remove();
      element.remove();
    },
  };
}
