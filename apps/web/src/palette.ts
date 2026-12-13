// 代號搜尋的指令列（docs/tasks/first-release-batch1.md 3a）：電腦按 ⌘K 或 Ctrl+K、iPhone 與 iPad 點上方的「搜尋」打開。
// - 打字就即時列出結果（比對與排序在 search.ts），上下鍵或點選；還沒打字時列出最近選過的。
// - 選了（Enter、點那一列）：切到那一檔，同一個連動群組的面板一起切；連動群組是最後點過、或焦點在裡面的面板的那一組（沒有就是 A）。
// - 加進自選股（Shift+Enter、點那一列右邊的 ＋）：加進下面選的群組，預設是目前看的那個；指令列不關，可以接著加。
// - 貼進一串代號（兩個以上，空白、逗號、換行分開；自選股第 3 段收掉的技術債）：列出「認得 N 檔・不認得…・已經在群組裡 N 檔」，
//   Enter（或 Shift+Enter）一次加進下面選的群組；解析和自選股面板的代號框是同一份（@istock/sdk 的 parseCodes）。
// 用 <dialog> 的 showModal()：焦點留在裡面、Esc 關閉、蓋在所有面板上面都由瀏覽器做。
import { parseCodes, pasteSummary, splitCodes } from '@istock/sdk';
import type { InstrumentId, InstrumentInfo, PasteResult, SwitchInput, WatchlistAccess } from '@istock/sdk';
import { buildIndex, RecentPicks, search } from './search.ts';
import type { SearchIndex } from './search.ts';

export interface PaletteDeps {
  instruments(): readonly InstrumentInfo[];
  info(id: InstrumentId): InstrumentInfo | undefined;
  watchlist: WatchlistAccess;
  /** 連動群組（顯示用）。 */
  activeLink(): string;
  /** 切到那一檔（主程式交給目前的連動群組）。 */
  select(id: InstrumentId, input: SwitchInput): void;
}

export interface Palette {
  readonly element: HTMLDialogElement;
  open(): void;
  close(): void;
  isOpen(): boolean;
  dispose(): void;
}

const KIND_LABEL: Record<string, string> = { etf: 'ETF', warrant: '權證', index: '指數', future: '期貨', option: '選擇權', other: '其他' };

/** 加進自選股沒成功的原因，寫給人看的。 */
export function addFailureText(reason: string | undefined, groupName: string): string {
  switch (reason) {
    case 'duplicate': return `已經在「${groupName}」裡`;
    case 'tooManyItems': return `「${groupName}」滿了（每個群組最多 500 檔）`;
    case 'tooManyGroups': return '群組太多了（最多 50 個）';
    case 'unknownGroup': return `「${groupName}」已經被刪掉了`;
    case 'badInstrument': return '找不到這個代號';
    default: return reason ?? '沒有加進去';
  }
}

/** 是不是打開指令列的快捷鍵（⌘K、Ctrl+K；開著注音、倉頡時 key 可能不是 k，看 code）。 */
export const isPaletteShortcut = (e: KeyboardEvent): boolean =>
  (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && (e.key.toLowerCase() === 'k' || e.code === 'KeyK');

/** 上方「搜尋」按鈕旁寫的快捷鍵：Mac 與 iPad（接鍵盤時）是 ⌘K，其他是 Ctrl K。 */
export const shortcutLabel = (): string => (/Mac|iP(hone|ad|od)/.test(navigator.platform) || /iP(hone|ad)/.test(navigator.userAgent) ? '⌘K' : 'Ctrl K');

export function createPalette(deps: PaletteDeps): Palette {
  const dialog = document.createElement('dialog');
  dialog.className = 'palette';
  dialog.setAttribute('aria-label', '代號搜尋');
  const input = document.createElement('input');
  // 不用 type=search：Chrome 在有字的搜尋框按 Esc 只清掉字、不關指令列。
  input.type = 'text';
  input.className = 'pl-input';
  input.placeholder = '代號或名稱';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.setAttribute('autocapitalize', 'off');
  input.setAttribute('enterkeyhint', 'go');
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-label', '代號或名稱');
  input.setAttribute('aria-controls', 'pl-list');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'true');
  const caption = document.createElement('p');
  caption.className = 'pl-caption';
  const list = document.createElement('ul');
  list.id = 'pl-list';
  list.className = 'pl-list';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', '搜尋結果');
  const foot = document.createElement('div');
  foot.className = 'pl-foot';
  const groupLabel = document.createElement('label');
  groupLabel.className = 'pl-group';
  groupLabel.textContent = '加進';
  const groupSelect = document.createElement('select');
  groupSelect.setAttribute('aria-label', '加進哪個群組');
  groupLabel.append(groupSelect);
  const keys = document.createElement('span');
  keys.className = 'pl-keys';
  foot.append(groupLabel, keys);
  const note = document.createElement('p');
  note.className = 'pl-note';
  note.setAttribute('role', 'status');
  dialog.append(input, caption, list, foot, note);
  document.body.append(dialog);

  const recent = new RecentPicks((() => { try { return localStorage; } catch { return undefined; } })());
  let indexOf: readonly InstrumentInfo[] | undefined;
  let index: SearchIndex = buildIndex([]);
  let results: InstrumentInfo[] = [];
  let active = 0;
  /** 貼進一串代號時的解析結果（不是一串時是 undefined）。 */
  let batch: PasteResult | undefined;

  const currentIndex = (): SearchIndex => {
    const list = deps.instruments();
    if (list !== indexOf) { index = buildIndex(list); indexOf = list; }
    return index;
  };

  const renderGroups = () => {
    const groups = deps.watchlist.groups();
    const keep = groupSelect.value;
    const options = groups.length
      ? groups.map((g) => new Option(`${g.name}（${g.items.length}）`, g.id))
      : [new Option('自選股（新建）', '')];
    groupSelect.replaceChildren(...options);
    // 目前看的是自動群組（第 5 段）時不在選單裡：落到第一個一般群組
    const preferred = groups.some((g) => g.id === keep) && dialog.open ? keep : deps.watchlist.current() ?? '';
    groupSelect.value = preferred;
    if (groupSelect.selectedIndex < 0) groupSelect.selectedIndex = 0;
  };

  const highlight = () => {
    list.querySelectorAll<HTMLElement>('[role=option]').forEach((li, i) => li.setAttribute('aria-selected', String(i === active)));
    const li = list.children[active] as HTMLElement | undefined;
    if (li) { input.setAttribute('aria-activedescendant', li.id); li.scrollIntoView({ block: 'nearest' }); } else input.removeAttribute('aria-activedescendant');
  };

  const render = () => {
    const query = input.value;
    const typed = query.trim() !== '';
    // 一串代號：兩個以上不同的、認得的代號才算（商品名稱裡有空白的，例如「Sample Fund」，照原本的搜尋；獨立查核第 2 輪）
    const codes = splitCodes(query);
    if (codes.length >= 2 && new Set(codes.map((c) => deps.watchlist.resolve(c)).filter((id) => id !== undefined)).size >= 2) {
      const group = deps.watchlist.groups().find((g) => g.id === groupSelect.value);
      // 等著移除、還藏著的那幾檔不算「已經在」：再加一次就是取消移除（和自選股面板一樣）
      batch = parseCodes(query, (c) => deps.watchlist.resolve(c), new Set(group?.items ?? []));
      results = batch.fresh.flatMap((id) => { const i = deps.info(id); return i ? [i] : []; });
      active = 0;
      caption.textContent = `${pasteSummary(batch)}${batch.fresh.length ? '・按 Enter 一次加進下面的群組' : ''}`;
      caption.hidden = false;
      list.replaceChildren(...results.map((info, i) => {
        const li = document.createElement('li');
        li.id = `pl-opt-${i}`;
        li.setAttribute('role', 'option');
        li.dataset.instrument = info.instrument;
        const symbol = document.createElement('span');
        symbol.className = 'pl-symbol';
        symbol.textContent = info.symbol;
        const name = document.createElement('span');
        name.className = 'pl-name';
        name.textContent = info.name;
        li.append(symbol, name);
        return li;
      }));
      highlight();
      return;
    }
    batch = undefined;
    results = typed
      ? search(currentIndex(), query)
      : recent.list().flatMap((id) => { const i = deps.info(id); return i ? [i] : []; });
    active = 0;
    caption.textContent = typed
      ? (results.length ? '' : `找不到「${query.trim()}」`)
      : (results.length ? '最近選過' : '打代號或名稱搜尋');
    caption.hidden = caption.textContent === '';
    list.replaceChildren(...results.map((info, i) => {
      const li = document.createElement('li');
      li.id = `pl-opt-${i}`;
      li.setAttribute('role', 'option');
      li.dataset.instrument = info.instrument;
      const symbol = document.createElement('span');
      symbol.className = 'pl-symbol';
      symbol.textContent = info.symbol;
      const name = document.createElement('span');
      name.className = 'pl-name';
      name.textContent = info.name;
      const kind = document.createElement('span');
      kind.className = 'pl-kind';
      kind.textContent = KIND_LABEL[info.kind] ?? '';
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'pl-add';
      add.tabIndex = -1;
      add.textContent = '＋';
      add.setAttribute('aria-label', `把 ${info.symbol} 加進自選股`);
      li.append(symbol, name, kind, add);
      return li;
    }));
    highlight();
  };

  const choose = (info: InstrumentInfo, how: SwitchInput) => {
    recent.add(info.instrument);
    close();
    deps.select(info.instrument, how);
  };

  let adding = 0;
  const addToWatchlist = (info: InstrumentInfo) => {
    const groupId = groupSelect.value || undefined;
    const groupName = groupSelect.selectedOptions[0]?.text.replace(/（\d+）$/, '').replace(/（新建）$/, '') ?? '自選股';
    recent.add(info.instrument);
    note.textContent = '';
    note.dataset.tone = '';
    const mine = ++adding;
    void deps.watchlist.add(groupId, info.instrument).then((r) => {
      if (mine !== adding) return; // 之後又加了別的：只寫最後一次的結果
      note.dataset.tone = r.ok ? 'ok' : 'warn';
      note.textContent = r.ok ? `已把 ${info.symbol} ${info.name} 加進「${groupName}」` : `${info.symbol} ${addFailureText(r.reason, groupName)}`;
    });
  };

  /** 正在送一批（一次只送一批，Enter 再按不會再送一次；獨立查核第 2 輪）。 */
  let batchRunning = false;
  /** 第幾次打開：關掉再打開之後，上一批晚到的結果不清掉這一次打的字。 */
  let openCount = 0;

  /**
   * 一串代號一次加進選的群組：一檔一檔送（和自選股面板一樣），被擋就停、寫出原因與已經加了幾檔。
   * 群組在開始時就固定（沒有群組時先建一個，用建出來的那一組），中途那一組被刪掉（或正等著刪除）就停。
   */
  const addBatch = async (ids: readonly InstrumentId[]) => {
    if (batchRunning) return;
    batchRunning = true;
    const opened = openCount;
    const typed = input.value;
    const mine = ++adding;
    /** 還是送出時的那一次打開、打的字沒改：結果才寫到畫面上、才動輸入框（獨立查核第 3 輪）。 */
    const same = () => dialog.open && opened === openCount && input.value === typed;
    note.dataset.tone = '';
    let added = 0;
    let already = 0;
    const say = (tone: string, text: string) => {
      if (mine !== adding || opened !== openCount) return;
      note.dataset.tone = tone;
      note.textContent = text;
    };
    try {
      let groupId = groupSelect.value || undefined;
      let groupName = groupSelect.selectedOptions[0]?.text.replace(/（\d+）$/, '').replace(/（新建）$/, '') ?? '自選股';
      if (groupId === undefined) {
        const created = await deps.watchlist.createGroup('自選股');
        if (!created.ok || !created.groupId) { say('warn', addFailureText(created.reason, '自選股')); return; }
        groupId = created.groupId;
        groupName = '自選股';
      }
      for (const id of ids) {
        if (!deps.watchlist.groups().some((g) => g.id === groupId)) { say('warn', `加了 ${added} 檔，「${groupName}」已經被刪掉了，後面的沒有加`); return; }
        if (ids.length >= 20) say('', `加到第 ${added + already + 1} / ${ids.length} 檔…`);
        const r = await deps.watchlist.add(groupId, id);
        if (r.ok) { added++; continue; }
        // 另一台剛加了同一檔：不算這一批加的，接著加下一檔
        if (r.reason === 'duplicate') { already++; continue; }
        say('warn', `加了 ${added} 檔，${deps.info(id)?.symbol ?? id} ${addFailureText(r.reason, groupName)}，後面的沒有加`);
        return;
      }
      say('ok', `已把 ${added} 檔加進「${groupName}」${already ? `（${already} 檔已經在了）` : ''}`);
      // 打的字留著、整段選起來（接著打就換掉）：馬上再按 Enter 不會變成切到最近選過的那一檔
      if (mine === adding && same()) input.select();
    } finally {
      batchRunning = false;
      if (same()) render();
    }
  };

  const move = (step: number) => {
    if (!results.length) return;
    active = (active + step + results.length) % results.length;
    highlight();
  };

  input.addEventListener('input', render);
  input.addEventListener('keydown', (e) => {
    // 注音、倉頡選字時的 Enter 與方向鍵是給輸入法的
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); move(e.key === 'ArrowDown' ? 1 : -1); return; }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (batch) { if (batch.fresh.length && !e.repeat) void addBatch(batch.fresh); return; }
    const info = results[active];
    if (!info) return;
    if (e.shiftKey) addToWatchlist(info);
    else choose(info, { timeStamp: e.timeStamp, kind: 'key', repeat: e.repeat });
  });
  list.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const li = target.closest<HTMLElement>('[role=option]');
    if (!li || batch) return;
    const info = results[Array.prototype.indexOf.call(list.children, li)];
    if (!info) return;
    if (target.closest('.pl-add')) { addToWatchlist(info); input.focus({ preventScroll: true }); return; }
    choose(info, { timeStamp: e.timeStamp, kind: 'pointer', repeat: false });
  });
  // 點指令列外面（灰色的底）關掉
  dialog.addEventListener('click', (e) => { if (e.target === dialog) close(); });
  const offGroups = deps.watchlist.onChange(() => { if (dialog.open) { renderGroups(); if (batch) render(); } });
  // 換了群組：一串代號的「已經在群組裡」照新的群組重算
  groupSelect.addEventListener('change', () => { if (batch) render(); });

  function open(): void {
    if (dialog.open) { input.select(); return; }
    openCount++;
    input.value = '';
    note.textContent = '';
    keys.textContent = `Enter 切到連動群組 ${deps.activeLink()}・Shift+Enter 加進自選股・貼一串代號一次加・Esc 關閉`;
    renderGroups();
    render();
    dialog.showModal();
    input.focus();
  }

  function close(): void {
    if (dialog.open) dialog.close();
  }

  const onKey = (e: KeyboardEvent) => {
    if (!isPaletteShortcut(e)) return;
    e.preventDefault();
    if (dialog.open) close(); else open();
  };
  window.addEventListener('keydown', onKey);

  return {
    element: dialog,
    open,
    close,
    isOpen: () => dialog.open,
    dispose: () => { window.removeEventListener('keydown', onKey); offGroups(); dialog.remove(); },
  };
}

/** 記下最後點過、或焦點在裡面的面板的連動群組（指令列選了之後切那一組）。手機只有 A。 */
export function trackActiveLink(board: HTMLElement, fallback = 'A'): { get(): string; dispose(): void } {
  let link = fallback;
  const seen = (e: Event) => {
    const panel = (e.target as Element | null)?.closest?.('[data-link]');
    const value = panel?.getAttribute('data-link');
    if (value) link = value;
  };
  board.addEventListener('pointerdown', seen, true);
  board.addEventListener('focusin', seen, true);
  return {
    get: () => link,
    dispose: () => { board.removeEventListener('pointerdown', seen, true); board.removeEventListener('focusin', seen, true); },
  };
}
