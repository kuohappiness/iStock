// 自動群組（docs/tasks/watchlist-editing.md 第 5 段）：別的模組提供的唯讀群組（WatchlistAccess.autoGroups()），自選股模組只顯示，
// 不認得是哪個模組、內容從哪裡來（WL-5-3）。這裡是「複製成一般群組」的規則與群組上方那一行；手機與電腦共用。
// - 唯讀：沒有勾選、把手、×、新增個股那一排，不能拖曳排序（index.ts 照 isAuto 拿掉）。
// - 複製：用按下去那一刻的內容新增一個一般群組、一次加進去（批次指令）；複製出來的就是一般群組，來源再變也不跟著變（WL-5-1）。
// 這個檔在 Node 也要載得了：最上層不碰 DOM。
import type { WatchlistAccess, WatchlistGroupView } from '@istock/sdk';
import { itemReason, NO_REPLY } from './edit-core.ts';
import { reasonText } from './groups.ts';

/** 群組名稱最多幾個字（伺服器的 LIMITS.nameLength）。 */
const NAME_MAX = 50;
const COPY_SUFFIX = '（複製）';

export const isAuto = (group: WatchlistGroupView | undefined): boolean => group?.auto !== undefined;

/** 有「自動更新，不能編輯」與「複製成一般群組」那一行的：不給看內容的（private）沒有東西可以複製，有自己面板的由那個面板寫。 */
export const canCopy = (group: WatchlistGroupView | undefined): boolean => isAuto(group) && !group!.private && group!.panel === undefined;

/** 畫面上列出的群組：一般群組在前、自動群組在後。 */
export const shownGroups = (access: WatchlistAccess): WatchlistGroupView[] => [...access.groups(), ...access.autoGroups()];

/** 複製出來的群組名稱：原本的名稱加「（複製）」，太長的把原本的名稱截短。 */
export function copyName(name: string): string {
  const room = NAME_MAX - [...COPY_SUFFIX].length;
  return [...name].slice(0, room).join('') + COPY_SUFFIX;
}

export interface CopyResult { ok: boolean; groupId?: string | undefined; added: number; total: number; reason?: string | undefined }

/**
 * 複製成一般群組：先新增群組，再把當下那一份照順序一次加進去（批次指令，伺服器每一檔照樣檢查、整批加或整批不加）。
 * 新增失敗時什麼都沒建；加入被擋時留下空的新群組（結果帶 groupId，畫面還在來源上就切過去、寫出原因）。
 * 沒等到回應的（伺服器沒有回應）不知道做了沒，寫「不確定」，不寫成沒有複製。
 */
export async function copyAutoGroup(access: WatchlistAccess, group: WatchlistGroupView): Promise<CopyResult> {
  if (group.private) return { ok: false, added: 0, total: 0, reason: 'autoGroup' };
  const items = [...group.items];
  const created = await access.createGroup(copyName(group.name));
  if (!created.ok || !created.groupId) return { ok: false, added: 0, total: items.length, reason: created.reason };
  if (!items.length) return { ok: true, groupId: created.groupId, added: 0, total: 0 };
  const r = await access.addItems(created.groupId, items);
  if (!r.ok) return { ok: false, groupId: created.groupId, added: 0, total: items.length, reason: r.reason };
  return { ok: true, groupId: created.groupId, added: r.items?.length ?? items.length, total: items.length };
}

/** 複製的結果寫成一句話。 */
export function copyText(r: CopyResult, name: string): string {
  if (r.ok) return `已複製成「${name}」，${r.added} 檔`;
  // 沒等到回應：可能已經建好、加好了，不寫成「沒有複製」（獨立查核第 1 輪 9）
  if (r.reason === NO_REPLY) return r.groupId ? `建好了「${name}」，不確定股票加進去了沒（伺服器沒有回應），請看一下那個群組` : `不確定有沒有複製（伺服器沒有回應），請看一下群組清單`;
  if (!r.groupId) return `沒有複製：${reasonText(r.reason)}`;
  return `建好了「${name}」，但股票沒加進去：${itemReason(r.reason)}`;
}

/** 清單那一塊讓給群組自己的面板：同一組再畫一次不重建；換到別的群組、關掉時收掉。放不進去的（那個模組載不到）照平常的清單。 */
export function createOwnPanel(mount: (groupId: string, element: HTMLElement) => { dispose(): void } | undefined): { element: HTMLElement; show(group: WatchlistGroupView | undefined): boolean; dispose(): void } {
  const element = document.createElement('div');
  element.className = 'wl-own';
  let shown: { id: string; panel: { dispose(): void } } | undefined;
  const drop = () => { shown?.panel.dispose(); shown = undefined; element.replaceChildren(); };
  return {
    element,
    show(group) {
      const id = group?.panel === undefined ? undefined : group.id;
      if (id === shown?.id) return shown !== undefined;
      drop();
      const panel = id === undefined ? undefined : mount(id, element);
      if (id !== undefined && panel) shown = { id, panel };
      return shown !== undefined;
    },
    dispose: drop,
  };
}

export interface AutoBar {
  readonly element: HTMLElement;
  /** 目前的群組是自動群組時顯示（給它），不是的時候藏起來（給 undefined）。 */
  render(group: WatchlistGroupView | undefined): void;
  dispose(): void;
}

/** 自動群組上方那一行：「自動更新，不能編輯」與「複製成一般群組」。 */
export function createAutoBar(access: WatchlistAccess, hooks: { copied(groupId: string): void; say(text: string): void }): AutoBar {
  const element = document.createElement('div');
  element.className = 'wl-auto-bar';
  element.hidden = true;
  const text = document.createElement('span');
  text.className = 'wl-auto-text';
  text.textContent = '自動更新，不能編輯';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'wl-auto-copy';
  button.textContent = '複製成一般群組';
  element.append(text, button);
  let group: WatchlistGroupView | undefined;
  let busy = false;
  let disposed = false;
  button.addEventListener('click', () => {
    const from = group;
    if (!from || busy) return;
    busy = true;
    button.disabled = true;
    const name = copyName(from.name);
    void copyAutoGroup(access, from).then((r) => {
      busy = false;
      if (disposed) return;
      button.disabled = false;
      // 等回應的時候換到別的群組了（或新的群組已經不在）：不把人拉過去，只寫結果（獨立查核第 1 輪 9）
      if (r.groupId && group?.id === from.id && access.groups().some((g) => g.id === r.groupId)) hooks.copied(r.groupId);
      hooks.say(copyText(r, name));
    });
  });
  return {
    element,
    render(next) {
      group = next;
      element.hidden = !next;
      if (next) button.setAttribute('aria-label', `把「${next.name}」複製成一般群組`);
    },
    dispose() { disposed = true; element.remove(); },
  };
}
