// 第二張 K 線換股（docs/tasks/desktop-layout.md 第 5 段第 2 點）：點標題列的股名打開這個清單，挑一檔就固定看那一檔、
// 不跟著自選股換（PanelContext.fixed；固定的那一檔存在版面裡，每台裝置各記）。
// - 清單是自選股的群組（一般群組在前、自動群組在後，同一檔只列一次），上面一格打字篩選代號或股名。
// - 固定著時最上面一列「跟著自選股」改回跟著連動群組。
// - 最上面是大盤指數（加權、櫃買；大盤指數第 2 段，D-011），商品清單裡有才列；下面才是自選股。全市場的搜尋還沒有（只列自選股裡的）。
// - iPad 收起自選股時（第 7 段，PanelContext.switcher）只有一張 K 線也能點股名：這時挑的是換檔（不固定），清單照自選股畫面上的順序在前、
//   目前這一檔標出來。
// - 鍵盤：打開時焦點在篩選格；↓ 移到清單、↑↓ 在清單裡移動、Enter 挑選、Esc 收起來（焦點回到股名）。觸控時焦點放在清單裡，不跳出螢幕鍵盤蓋住清單。
import { MARKET_INDICES, resolveIndex, shownName, shownSymbol } from '@istock/sdk';
import type { InstrumentId, PanelContext } from '@istock/sdk';

export interface StockPicker {
  readonly element: HTMLElement;
  open(): void;
  close(): void;
  isOpen(): boolean;
  dispose(): void;
}

/** 清單裡的一檔。 */
export interface PickItem { id: InstrumentId; code: string; name: string }

/** 大盤指數（商品清單裡有的）在前，再來是自選股的群組合成一串（一般群組在前、自動群組在後，同一檔只列一次）。 */
export function pickItems(context: Pick<PanelContext<HTMLElement>, 'watchlist' | 'data'>): PickItem[] {
  const seen = new Set<InstrumentId>();
  const out: PickItem[] = [];
  for (const index of MARKET_INDICES) {
    const id = resolveIndex(index, (x) => context.data.info(x));
    if (!id || seen.has(id)) continue;
    seen.add(id);
    // 畫面上的代號照商品清單的 symbol（加權、櫃買顯示 TAIEX、TPEX，內部代號不變；使用者 2026-12-16）
    out.push({ id, code: shownSymbol(id, context.data.info(id)), name: index.name });
  }
  for (const g of [...context.watchlist.groups(), ...context.watchlist.autoGroups()]) {
    for (const id of g.items) {
      if (seen.has(id)) continue;
      seen.add(id);
      const info = context.data.info(id);
      out.push({ id, code: shownSymbol(id, info), name: info ? shownName(info) : context.data.quote(id)?.name ?? '' });
    }
  }
  return out;
}

/** 換檔用的順序：自選股畫面上的那一串在前（排序中就是排過的），其餘照原本的順序在後。 */
export function inShownOrder(items: readonly PickItem[], shown: readonly InstrumentId[]): PickItem[] {
  const byId = new Map(items.map((x) => [x.id, x]));
  const front = shown.flatMap((id) => { const x = byId.get(id); byId.delete(id); return x ? [x] : []; });
  return [...front, ...byId.values()];
}

/** 篩選：代號開頭相同或股名包含打的字（大小寫、全形半形不分）；沒打字全列。 */
export function filterItems(items: readonly PickItem[], text: string): PickItem[] {
  const q = text.normalize('NFKC').trim().toUpperCase();
  if (!q) return [...items];
  return items.filter((x) => x.code.toUpperCase().startsWith(q) || x.name.normalize('NFKC').toUpperCase().includes(q));
}

/** switching：正在換檔（不是固定看一檔）時回目前這一檔，不然 undefined。 */
export function createStockPicker(context: PanelContext<HTMLElement>, anchor: HTMLElement, switching: () => InstrumentId | undefined, choose: (id: InstrumentId | undefined, e: Event) => void): StockPicker {
  const element = document.createElement('div');
  element.className = 'kl-pick';
  element.hidden = true;
  element.setAttribute('role', 'dialog');
  element.setAttribute('aria-label', '這張 K 線看哪一檔');
  element.id = `kl-pick-${context.key}`;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'kl-pick-input';
  input.placeholder = '代號或股名';
  input.setAttribute('aria-label', '篩選代號或股名');
  const list = document.createElement('div');
  list.className = 'kl-pick-list';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', '自選股');
  const empty = document.createElement('div');
  empty.className = 'kl-pick-empty';
  element.append(input, list, empty);

  const row = (text: string, code: string, id: InstrumentId | undefined, current: boolean) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'kl-pick-row';
    b.setAttribute('role', 'option');
    b.setAttribute('aria-selected', String(current));
    if (id) b.dataset.instrument = id; else b.dataset.follow = '';
    const name = document.createElement('span');
    name.className = 'kl-pick-name';
    name.textContent = text;
    b.append(name);
    if (code) {
      const c = document.createElement('span');
      c.className = 'kl-pick-code num';
      c.textContent = code;
      b.append(c);
    }
    b.addEventListener('click', (e) => { close(); choose(id, e); anchor.focus({ preventScroll: true }); });
    return b;
  };
  const render = () => {
    const fixed = context.fixed?.current();
    const now = switching();
    const all = pickItems(context);
    const items = filterItems(now === undefined ? all : inShownOrder(all, context.watchlist.shownOrder()), input.value);
    const rows: HTMLElement[] = [];
    if (fixed !== undefined) rows.push(row('跟著自選股', '', undefined, false));
    for (const x of items) rows.push(row(x.name || x.code, x.code, x.id, x.id === (now ?? fixed)));
    list.replaceChildren(...rows);
    empty.textContent = items.length ? '' : input.value.trim() ? '自選股裡沒有符合的' : '自選股是空的';
  };
  input.addEventListener('input', render);
  const rows = () => [...list.querySelectorAll<HTMLElement>('.kl-pick-row')];
  element.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); anchor.focus({ preventScroll: true }); return; }
    const all = rows();
    const at = all.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = e.key === 'ArrowDown' ? Math.min(all.length - 1, at + 1) : at - 1;
      if (next < 0) input.focus(); else all[next]?.focus();
      return;
    }
    if (e.key === 'Enter' && document.activeElement === input) {
      e.preventDefault();
      // Enter 挑第一檔股票（不是「跟著自選股」那一列）
      all.find((b) => b.dataset.instrument)?.click();
    }
  });
  const onOutside = (e: PointerEvent) => {
    const t = e.target as Node;
    if (!element.hidden && !element.contains(t) && !anchor.contains(t)) close();
  };
  document.addEventListener('pointerdown', onOutside);
  const open = () => {
    input.value = '';
    render();
    element.hidden = false;
    anchor.setAttribute('aria-expanded', 'true');
    const at = list.querySelector<HTMLElement>('[aria-selected="true"]') ?? rows()[0];
    at?.scrollIntoView({ block: 'nearest' });
    if (window.matchMedia('(pointer: coarse)').matches && at) at.focus({ preventScroll: true }); else input.focus({ preventScroll: true });
  };
  function close() {
    element.hidden = true;
    anchor.setAttribute('aria-expanded', 'false');
  }
  anchor.setAttribute('aria-controls', element.id);
  anchor.setAttribute('aria-expanded', 'false');
  return {
    element,
    open,
    close,
    isOpen: () => !element.hidden,
    dispose: () => { document.removeEventListener('pointerdown', onOutside); element.remove(); },
  };
}
