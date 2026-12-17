// 新增個股那一排的候選清單：只打一檔時，照打的字列出可能的股票（代號開頭、名稱；比對在主程式 DeviceData.search，
// 和外殼的代號搜尋同一套），上下鍵換、Enter 或點一下就加；打了兩檔以上（有空白、逗號）不列，改看貼上的預覽。
// 手機與電腦共用。只在裝置上比對，不問伺服器。
import { shownSymbol } from '@istock/sdk';
import type { InstrumentBasics, InstrumentId } from '@istock/sdk';

/** 💡 最多列幾筆（清單自己捲，一次看得到約 6 筆）。 */
export const SUGGEST_LIMIT = 20;

/** 打的字裡有分隔（空白、逗號、頓號、分號）：當成一串代號，不列候選。 */
const SEPARATED = /[\s,，、;；]/u;

/** 要不要列候選、拿什麼去比：只有一檔時回那一檔的字，其他回 undefined。純計算，測試直接跑。 */
export function suggestQuery(text: string): string | undefined {
  const q = text.trim();
  return q && !SEPARATED.test(q) ? q : undefined;
}

/** 組字中（注音、倉頡）：Safari 確認選字的那一下 Enter 在 compositionend 之後才送，isComposing 是 false、keyCode 是 229。 */
export const composing = (e: KeyboardEvent): boolean => e.isComposing || e.keyCode === 229;

export interface SuggestHooks {
  search(query: string, limit: number): InstrumentBasics[];
  /** 這一檔已經在目前的群組裡（列出來但標「已在群組」）。 */
  has(id: InstrumentId): boolean;
  pick(id: InstrumentId): void;
}

export interface Suggest {
  readonly element: HTMLElement;
  /** 照輸入框的字重列。 */
  update(): void;
  clear(): void;
  /** 輸入框的按鍵：上下鍵換、Enter 選；處理了回 true。 */
  key(e: KeyboardEvent): boolean;
  shown(): boolean;
}

let seq = 0;

export function createSuggest(input: HTMLInputElement, hooks: SuggestHooks): Suggest {
  const list = document.createElement('ul');
  list.className = 'wl-suggest';
  list.id = `wl-suggest-${++seq}`;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', '可能的股票');
  list.hidden = true;
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', list.id);
  input.setAttribute('aria-expanded', 'false');
  let items: InstrumentBasics[] = [];
  let active = 0;

  /** 標出選著的那一筆；scroll 是上下鍵換的時候：只捲清單自己（不動外層，打字時畫面不跳）。 */
  const mark = (scroll = false) => {
    [...list.children].forEach((li, i) => li.setAttribute('aria-selected', String(i === active)));
    const li = list.children[active] as HTMLElement | undefined;
    if (!li) { input.removeAttribute('aria-activedescendant'); return; }
    input.setAttribute('aria-activedescendant', li.id);
    if (!scroll) return;
    if (li.offsetTop < list.scrollTop) list.scrollTop = li.offsetTop;
    else if (li.offsetTop + li.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = li.offsetTop + li.offsetHeight - list.clientHeight;
  };
  const render = () => {
    list.replaceChildren(...items.map((info, i) => {
      const li = document.createElement('li');
      li.id = `${list.id}-${i}`;
      li.setAttribute('role', 'option');
      li.dataset.id = info.instrument;
      const code = document.createElement('span');
      code.className = 'wl-suggest-code';
      code.textContent = shownSymbol(info.instrument, info);
      const name = document.createElement('span');
      name.className = 'wl-suggest-name';
      name.textContent = info.name;
      li.append(code, name);
      if (hooks.has(info.instrument)) {
        li.setAttribute('aria-disabled', 'true');
        const tag = document.createElement('span');
        tag.className = 'wl-suggest-tag';
        tag.textContent = '已在群組';
        li.append(tag);
      }
      return li;
    }));
    list.hidden = !items.length;
    list.scrollTop = 0;
    input.setAttribute('aria-expanded', String(!list.hidden));
    mark();
  };
  const clear = () => {
    if (!items.length && list.hidden) return;
    items = [];
    active = 0;
    render();
  };
  // 按住清單不讓輸入框失去焦點（點選後還能接著打下一檔）
  list.addEventListener('mousedown', (e) => e.preventDefault());
  // 滑鼠指著的那一筆就是選著的（Enter 加的和看到有底色的是同一筆）
  list.addEventListener('mousemove', (e) => {
    const li = (e.target as Element).closest<HTMLElement>('li[data-id]');
    const i = li ? [...list.children].indexOf(li) : -1;
    if (i >= 0 && i !== active) { active = i; mark(); }
  });
  list.addEventListener('click', (e) => {
    const li = (e.target as Element).closest<HTMLElement>('li[data-id]');
    if (li) hooks.pick(li.dataset.id as InstrumentId);
  });
  // 焦點離開輸入框（點到別的地方）就收起來
  input.addEventListener('blur', clear);

  return {
    element: list,
    update() {
      const q = suggestQuery(input.value);
      items = q ? hooks.search(q, SUGGEST_LIMIT) : [];
      active = 0;
      render();
    },
    clear,
    shown: () => !list.hidden,
    key(e) {
      if (list.hidden || composing(e)) return false;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        active = (active + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        mark(true);
        return true;
      }
      if (e.key === 'Enter') {
        const info = items[active];
        if (!info) return false;
        hooks.pick(info.instrument);
        return true;
      }
      return false;
    },
  };
}
