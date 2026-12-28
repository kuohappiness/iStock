// 今日走勢接在哪些週期的 K 線右邊（使用者 2026-12-28）：勾的週期才接，沒勾的週期今日走勢回到原本的位置（搬是版面的事，
// apps/web/src/layout/snap.ts）。預設只有日與還原日：今日走勢是今天那一根 K 棒攤開，只有日 K 的最後一根剛好是今天。
// 每台裝置一份（和釘選一樣）；這裡是「⋯」裡打開的那一塊與讀寫，週期的清單由 index.ts 給。
export interface DockMode { key: string; label: string }

export const DEFAULT_DOCK_MODES: readonly string[] = ['1d', '1d+adj'];

/** 存的清單；沒存過、不是清單的用預設，看不懂的週期拿掉（全部不勾是空的清單，照存的）。 */
export const readDockModes = (raw: unknown, known: (key: string) => boolean): string[] =>
  (Array.isArray(raw) ? raw.filter((k): k is string => typeof k === 'string' && known(k)) : [...DEFAULT_DOCK_MODES]);

export interface DockBox {
  /** 「⋯」清單裡的那一項。 */
  readonly button: HTMLButtonElement;
  readonly element: HTMLElement;
  open(): void;
  close(): void;
  /** 設定變了（別的面板改的、拖上來時自動勾的）：開著的話重畫。 */
  refresh(): void;
}

export function createDockBox(id: string, deps: { modes(): readonly DockMode[]; checked(): readonly string[]; change(key: string, on: boolean): void }): DockBox {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = '今日走勢接在哪些週期';
  button.className = 'kl-dock-toggle';
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-controls', id);
  const element = document.createElement('div');
  element.id = id;
  element.className = 'kl-dock-modes';
  element.hidden = true;
  element.setAttribute('role', 'group');
  const title = document.createElement('div');
  title.className = 'kl-lines-title';
  title.id = `${id}-title`;
  title.textContent = '今日走勢接在 K 線右邊的週期';
  element.setAttribute('aria-labelledby', title.id);
  const list = document.createElement('div');
  list.className = 'kl-dock-list';
  const note = document.createElement('div');
  note.className = 'kl-dock-note';
  note.textContent = '沒勾的週期，今日走勢回到原本的位置。還沒接過的話，先按鎖頭，把今日走勢拖到 K 線右端。';
  element.append(title, list, note);
  let shown = '';
  const render = () => {
    const modes = deps.modes();
    const keys = modes.map((m) => m.key).join();
    // 週期一樣就只改勾選，焦點留在剛按的那一格
    if (keys !== shown) {
      shown = keys;
      list.replaceChildren(...modes.map((m) => {
        const label = document.createElement('label');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.dataset.dockMode = m.key;
        box.addEventListener('change', () => deps.change(m.key, box.checked));
        label.append(box, ` ${m.label}`);
        return label;
      }));
    }
    const on = deps.checked();
    for (const box of list.querySelectorAll('input')) box.checked = on.includes(box.dataset.dockMode!);
  };
  return {
    button,
    element,
    open() { render(); element.hidden = false; button.setAttribute('aria-expanded', 'true'); },
    close() { element.hidden = true; button.setAttribute('aria-expanded', 'false'); },
    refresh() { if (!element.hidden) render(); },
  };
}
