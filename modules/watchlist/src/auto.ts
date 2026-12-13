// 自動群組（docs/tasks/watchlist-editing.md 第 5 段）：別的模組提供的唯讀群組（WatchlistAccess.autoGroups()），自選股模組只顯示，
// 不認得是哪個模組、內容從哪裡來（WL-5-3）。這裡是「複製成一般群組」的規則與群組上方那一行；手機與電腦共用。
// - 唯讀：沒有勾選、把手、×、加入的輸入框，不能拖曳排序（index.ts 照 isAuto 拿掉）。
// - 複製：用按下去那一刻的內容新增一個一般群組、一檔一檔加進去；複製出來的就是一般群組，來源再變也不跟著變（WL-5-1）。
// 這個檔在 Node 也要載得了：最上層不碰 DOM。
import type { WatchlistAccess, WatchlistGroupView } from '@istock/sdk';
import { itemReason } from './edit-core.ts';
import { reasonText } from './groups.ts';

/** 群組名稱最多幾個字（伺服器的 LIMITS.nameLength）。 */
const NAME_MAX = 50;
const COPY_SUFFIX = '（複製）';

export const isAuto = (group: WatchlistGroupView | undefined): boolean => group?.auto !== undefined;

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
 * 新增失敗時什麼都沒建；加入被擋時留下空的新群組（結果帶 groupId，畫面切過去、寫出原因）。
 */
export async function copyAutoGroup(access: WatchlistAccess, group: WatchlistGroupView): Promise<CopyResult> {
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
  if (!r.groupId) return `沒有複製：${reasonText(r.reason)}`;
  return `建好了「${name}」，但股票沒加進去：${itemReason(r.reason)}`;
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
      if (r.groupId) hooks.copied(r.groupId);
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
