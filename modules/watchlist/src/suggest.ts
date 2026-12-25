// 新增個股那一排的候選清單：只打一檔時，照打的字列出可能的股票（代號開頭、名稱；比對在主程式 DeviceData.search，
// 和外殼的代號搜尋同一套），上下鍵換、Enter 或點一下就加；打了兩檔以上（有空白、逗號）不列，改看貼上的預覽。
// 手機與電腦共用。在裝置上比對；清單留在伺服器的市場（美股）打字停一下另外問，結果接在後面、標出市場，已經列出來的不動。
import { appendFound, createLateAsk, exactMayCome, exactText, marketTag, missedText, shownName, shownSymbol } from '@istock/sdk';
import type { InstrumentBasics, InstrumentId, ServerList } from '@istock/sdk';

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
  /** 清單留在伺服器的市場；沒有就不問。 */
  serverList?: ServerList | undefined;
  /** 打的代號是哪一檔（完全一樣才算）。 */
  resolve(code: string): InstrumentId | undefined;
  /** 寫在那一排下面的一句話（沒問到伺服器、代號一樣的在下面）。 */
  say(text: string): void;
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
  /** 打完字之後自己換過反白：伺服器晚回時不動它。 */
  let moved = false;
  let failed = false;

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
  /** from：前面的已經列出來了，只接上後面的（選著的、捲到哪裡都不動）。 */
  const render = (from = 0) => {
    const rows = items.slice(from).map((info, n) => {
      const i = from + n;
      const li = document.createElement('li');
      li.id = `${list.id}-${i}`;
      li.setAttribute('role', 'option');
      li.dataset.id = info.instrument;
      const code = document.createElement('span');
      code.className = 'wl-suggest-code';
      code.textContent = shownSymbol(info.instrument, info);
      const name = document.createElement('span');
      name.className = 'wl-suggest-name';
      name.textContent = shownName(info);
      li.append(code, name);
      const market = marketTag(info.instrument);
      if (market) {
        const tag = document.createElement('span');
        tag.className = 'wl-suggest-tag';
        tag.textContent = market;
        li.append(tag);
      }
      if (hooks.has(info.instrument)) {
        li.setAttribute('aria-disabled', 'true');
        const tag = document.createElement('span');
        tag.className = 'wl-suggest-tag';
        tag.textContent = '已在群組';
        li.append(tag);
      }
      return li;
    });
    if (from) list.append(...rows); else list.replaceChildren(...rows);
    list.hidden = !items.length;
    if (!from) list.scrollTop = 0;
    input.setAttribute('aria-expanded', String(!list.hidden));
    mark();
  };
  const late = createLateAsk();
  const clear = () => {
    late.cancel();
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
    if (i >= 0 && i !== active) { active = i; moved = true; mark(); }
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
      moved = failed = false;
      render();
      const { serverList } = hooks;
      if (!q || !serverList?.markets().length) { late.cancel(); return; }
      late.ask(() => serverList.search(q), (more) => {
        if (!more) { failed = true; hooks.say(missedText(serverList)); return; }
        const from = items.length;
        items = appendFound(items, more);
        if (items.length > from) render(from);
        // 打的代號就是它：反白移過去（列不動），不會加到名稱裡剛好有這幾個字的別檔
        const exact = hooks.resolve(q);
        const at = moved ? -1 : items.findIndex((i) => i.instrument === exact);
        if (at <= 0) return;
        active = at;
        mark();
        hooks.say(exactText(items[at]!));
      });
    },
    clear,
    shown: () => !list.hidden,
    key(e) {
      if (list.hidden || composing(e)) return false;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        active = (active + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        moved = true;
        mark(true);
        return true;
      }
      if (e.key === 'Enter') {
        const info = items[active];
        if (!info) return false;
        const typed = input.value;
        if (!late.pending || moved || !exactMayCome(typed, hooks.resolve(typed), items)) { hooks.pick(info.instrument); return true; }
        // 代號一樣的可能在伺服器：等它回來再加，不加錯檔
        if (!e.repeat) void late.settle().then(() => {
          if (failed || input.value !== typed) return;
          const now = items[active];
          // 等的時候點了別處（換群組）：清單收起來了，不加
          if (now) hooks.pick(now.instrument); else if (typed) hooks.say('還沒有加，再按一次 Enter');
        });
        return true;
      }
      return false;
    },
  };
}
