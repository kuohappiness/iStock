// 自選股編輯的畫面零件（docs/tasks/watchlist-editing.md 第 1 段）：手機與電腦共用，規則在 edit-core.ts。
// - 復原的提示（「已移除 2 檔・復原」，10 秒）。
// - 選群組的清單（移到…、複製到…）：列出別的群組，最下面可以當場新增一個。
// - 手機：上面的「取消・已選 N 檔・全選」、底部的動作列「移除｜移到…｜複製到…」。
// 這個檔在 Node 也要載得了：最上層不碰 DOM。
import type { WatchlistAccess } from '@istock/sdk';
import type { TransferMode, UndoOffer } from './edit-core.ts';
import { reasonText } from './groups.ts';

const button = (text: string, cls: string) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.textContent = text;
  return b;
};

export interface UndoToast {
  readonly element: HTMLElement;
  show(offer: UndoOffer | undefined): void;
}

/** 復原的提示：按「復原」叫 offer.undo()。 */
export function createUndoToast(): UndoToast {
  const element = document.createElement('div');
  element.className = 'wl-toast';
  element.setAttribute('role', 'status');
  element.hidden = true;
  const text = document.createElement('span');
  text.className = 'wl-toast-text';
  const undo = button('復原', 'wl-toast-undo');
  element.append(text, undo);
  let current: UndoOffer | undefined;
  undo.addEventListener('click', () => {
    const offer = current;
    if (!offer) return;
    undo.disabled = true;
    void offer.undo().finally(() => { undo.disabled = false; });
  });
  return {
    element,
    show(offer) {
      current = offer;
      element.hidden = !offer;
      text.textContent = offer?.text ?? '';
      undo.disabled = false;
    },
  };
}

export interface GroupPicker {
  /** 選一個群組（除了 exclude）；關掉是 undefined。heading 換掉上面那一行（☆ 的「改群組」用）。 */
  pick(mode: TransferMode, exclude: string | undefined, count: number, heading?: string): Promise<string | undefined>;
  dispose(): void;
}

/** 選群組的清單：手機從底部浮出，電腦在畫面中間。 */
export function createGroupPicker(access: WatchlistAccess, phone: boolean): GroupPicker {
  const dialog = document.createElement('dialog');
  dialog.className = phone ? 'wl-picker wl-picker-phone' : 'wl-picker wl-picker-desktop';
  const title = document.createElement('p');
  title.className = 'wl-picker-title';
  const list = document.createElement('div');
  list.className = 'wl-sheet-list';
  list.setAttribute('role', 'listbox');
  const form = document.createElement('form');
  form.className = 'wl-picker-new';
  const input = document.createElement('input');
  input.placeholder = '＋ 新群組的名稱';
  input.setAttribute('aria-label', '新群組的名稱');
  input.maxLength = 50;
  input.autocomplete = 'off';
  const create = document.createElement('button');
  create.type = 'submit';
  create.textContent = '新增並放進去';
  const note = document.createElement('span');
  note.className = 'wl-note';
  note.setAttribute('role', 'status');
  form.append(input, create, note);
  const cancel = button('取消', 'wl-picker-cancel');
  dialog.append(title, list, form, cancel);
  document.body.append(dialog);
  let done: ((id: string | undefined) => void) | undefined;
  // 第幾次打開：新增群組的回覆晚到時，只結束送出時的那一次（取消後又打開的下一次不算；獨立查核第 1 輪 R5）
  let session = 0;
  const finish = (id: string | undefined) => {
    const d = done;
    done = undefined;
    session++;
    if (dialog.open) dialog.close();
    d?.(id);
  };
  dialog.addEventListener('click', (e) => { if (e.target === dialog) finish(undefined); });
  dialog.addEventListener('close', () => finish(undefined));
  cancel.addEventListener('click', () => finish(undefined));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name) { note.textContent = '名稱不能是空的'; return; }
    create.disabled = true;
    const mine = session;
    void access.createGroup(name).then((r) => {
      if (mine !== session) return;
      create.disabled = false;
      if (r.ok && r.groupId) { input.value = ''; finish(r.groupId); } else note.textContent = reasonText(r.reason);
    });
  });
  return {
    pick(mode, exclude, count, heading) {
      finish(undefined);
      title.textContent = heading ?? `${mode === 'move' ? '移' : '複製'} ${count} 檔到…`;
      note.textContent = '';
      // 上一次新增群組的回覆還沒到也能再新增（晚到的那一個不算這一次的；第 2 輪 5）
      create.disabled = false;
      // 自動群組（第 5 段）不列在這裡：groups() 只有一般群組（自動群組在 autoGroups()）
      const groups = access.groups().filter((g) => g.id !== exclude);
      list.replaceChildren(...groups.map((g) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.setAttribute('role', 'option');
        b.dataset.group = g.id;
        const name = document.createElement('span');
        name.className = 'wl-sheet-name';
        name.textContent = g.name;
        const n = document.createElement('span');
        n.className = 'wl-sheet-count num';
        n.textContent = String(g.items.length);
        b.append(name, n);
        b.addEventListener('click', () => finish(g.id));
        return b;
      }));
      if (!groups.length) {
        const empty = document.createElement('p');
        empty.className = 'wl-picker-empty';
        empty.textContent = '還沒有別的群組：在下面新增一個。';
        list.append(empty);
      }
      dialog.showModal();
      (list.querySelector('button') as HTMLElement | null ?? input).focus();
      return new Promise((resolve) => { done = resolve; });
    },
    dispose() { finish(undefined); dialog.remove(); },
  };
}

export interface PhoneEditBars {
  /** 上面的「取消・已選 N 檔・全選」。 */
  readonly top: HTMLElement;
  /** 底部的動作列。 */
  readonly bottom: HTMLElement;
  /** 選了幾檔變了、正在送（按鈕不能按）。 */
  render(selected: number, total: number, busy: boolean): void;
}

export interface PhoneEditActions {
  clear(): void;
  all(): void;
  remove(): void;
  transfer(mode: TransferMode): void;
}

/** 手機編輯時的兩列（✅ 使用者 2026-12-12 選的做法 ①：示意圖 手機多選-三種做法.png）。 */
export function createPhoneEditBars(actions: PhoneEditActions): PhoneEditBars {
  const top = document.createElement('div');
  top.className = 'wl-select-bar';
  const clear = button('取消', 'wl-select-clear');
  const count = document.createElement('span');
  count.className = 'wl-select-count';
  count.setAttribute('role', 'status');
  const all = button('全選', 'wl-select-all');
  top.append(clear, count, all);
  const bottom = document.createElement('div');
  bottom.className = 'wl-actions';
  bottom.hidden = true;
  const remove = button('移除', 'wl-act-remove');
  const move = button('移到…', 'wl-act-move');
  const copy = button('複製到…', 'wl-act-copy');
  bottom.append(remove, move, copy);
  clear.addEventListener('click', actions.clear);
  all.addEventListener('click', actions.all);
  remove.addEventListener('click', actions.remove);
  move.addEventListener('click', () => actions.transfer('move'));
  copy.addEventListener('click', () => actions.transfer('copy'));
  return {
    top,
    bottom,
    render(selected, total, busy) {
      count.textContent = selected ? `已選 ${selected} 檔` : '點左邊的圈選取';
      clear.disabled = !selected;
      all.disabled = !total || selected === total;
      bottom.hidden = !selected;
      for (const b of [remove, move, copy]) b.disabled = busy;
    },
  };
}
