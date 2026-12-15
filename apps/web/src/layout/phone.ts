// 手機的版面（docs/plans/ui-design.md〈手機版（談定的樣子）〉）：一次只顯示一頁，換頁用底部快捷列（在 App.svelte），不再左右滑動，
// 免得和捲動、拖 K 線、自選股往左滑看更多欄位衝突。三頁：自選股、個股（報價，上下兩層分頁：今日走勢、K 線｜提醒、五檔、分價、逐筆，
// 都在連動群組 A；最下面的換檔列預設不顯示、設定頁打開才有）、到價提醒。
// 點自選股的一列換到個股頁，個股頁左上角的「‹」或從左邊緣往右滑回自選股；價格那一塊左右滑換檔（swipe-back.ts）。沒顯示的頁面照樣掛著（藏起來，display: none）：
// 換回來不用重新載入 K 線，資料中心照樣更新它們，只是藏起來的不排版、不畫。
// 自選股頁最上面的群組列（換群組、放大鏡、編輯）在自選股模組裡；這裡只把外殼的代號搜尋交給它（PanelContext.search）。
// 換頁經過 BoardNav：版面還沒建好、看盤區藏著（在設定頁）時記著，顯示了再換（審查 M4、S14）。
import { mountPanel } from './host.ts';
import { createPhonePanes } from './phone-panes.ts';
import { createSwitchBar } from './switch-bar.ts';
import { attachSwipeBack } from './swipe-back.ts';
import { onPhonePrefs, phoneSwitchBar, phoneTrades } from '../phone-prefs.ts';
import { change, formatPct } from '@istock/sdk';
import { neighbours } from './neighbours.ts';
import type { HostDeps, MountedPanel } from './host.ts';
import type { BoardNav, BoardView } from './nav.ts';

export type PhonePage = BoardView;

export interface PhoneLayout {
  showList(): void;
  showStock(): void;
  showAlerts(): void;
  page(): PhonePage;
  dispose(): void;
}

export interface PhoneHooks {
  /** 換了頁（底部快捷列標出目前在哪一頁）。 */
  onPage?(page: PhonePage): void;
  /** 打開代號搜尋（外殼的指令列）。 */
  search?(): void;
}

export function createPhone(element: HTMLElement, deps: HostDeps, nav: BoardNav, hooks: PhoneHooks = {}): PhoneLayout {
  const onPage = hooks.onPage ?? (() => {});
  element.classList.add('phone');
  const section = (page: PhonePage, label: string) => {
    const s = document.createElement('section');
    s.className = `phone-page phone-${page === 'list' ? 'list' : page}`;
    s.dataset.page = page;
    s.setAttribute('aria-label', label);
    return s;
  };
  const list = section('list', '自選股');
  const stock = section('stock', '個股');
  const alerts = section('alerts', '到價提醒');
  const stockNav = document.createElement('div');
  stockNav.className = 'phone-nav';
  const back = document.createElement('button');
  back.type = 'button';
  back.className = 'phone-back';
  back.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M12.5 4l-6 6 6 6"/></svg>';
  back.setAttribute('aria-label', '回自選股');
  back.addEventListener('click', () => show('list'));
  stockNav.append(back);
  stock.append(stockNav);
  element.append(list, stock, alerts);
  const pages: Record<PhonePage, HTMLElement> = { list, stock, alerts };

  let current: PhonePage = 'list';
  /** 離開自選股頁時結束編輯（下面掛好自選股面板之後才有）。 */
  let leaveEdit: (() => void) | undefined;
  const show = (page: PhonePage) => {
    if (page !== 'list') leaveEdit?.();
    for (const [name, el] of Object.entries(pages)) el.hidden = name !== page;
    if (page === 'stock') queueMicrotask(() => hint?.sync());
    if (page !== current) {
      current = page;
      // 新的一頁從最上面開始看
      pages[page].scrollTop = 0;
      onPage(page);
    }
  };
  show('list');

  const mounted: MountedPanel[] = [];
  const slotDiv = (parent: HTMLElement, type: string, className: string) => {
    const div = document.createElement('div');
    div.className = `phone-slot ${className}`;
    parent.append(div);
    const m = mountPanel(div, type, 'A', `phone-${type}`, hooks.search ? { ...deps, search: hooks.search } : deps, 'phone');
    mounted.push(m);
    return { m, div };
  };
  const slot = (parent: HTMLElement, type: string, className: string) => slotDiv(parent, type, className).m;
  const watchlist = slot(list, 'watchlist', 'phone-watchlist');
  leaveEdit = () => { watchlist.command('done'); };
  // 個股頁（剛好一個螢幕高、不用捲）：報價（標題列、價格與備註），下面上下兩層分頁（phone-panes.ts）：
  // 上層「走勢｜技術」、下層「提醒｜五檔｜分價」（逐筆在設定頁打開時多一個「逐筆」）；最下面是換檔列（底部快捷列正上方）
  const quote = slotDiv(stock, 'quote', 'phone-quote').div;
  const box = (className: string) => { const div = document.createElement('div'); div.className = `pp-pane ${className}`; return div; };
  const tab = (label: string, type: string, className: string) => {
    const body = box(className);
    slot(body, type, className);
    return { label, body };
  };
  const upperTabs = [tab('走勢', 'intraday', 'phone-intraday'), tab('技術', 'kline', 'phone-kline')];
  const lowerTabs = [tab('提醒', 'stock-alerts', 'phone-stock-alerts'), tab('五檔', 'book', 'phone-book'), tab('分價', 'price-volume', 'phone-price-volume')];
  const panes = createPhonePanes(upperTabs, lowerTabs);
  stock.append(panes.upper, panes.lower);
  // 逐筆：只在設定頁打開時才掛（預設關；關著時個股頁完全不顯示、下層沒有這個分頁）
  let trades: { panel: MountedPanel; tab: { label: string; body: HTMLElement } } | undefined;
  const syncTrades = () => {
    if (phoneTrades() === !!trades) return;
    if (trades) {
      trades.panel.dispose();
      mounted.splice(mounted.indexOf(trades.panel), 1);
      trades = undefined;
      panes.setLower(lowerTabs);
      return;
    }
    const body = box('phone-trades-pane');
    trades = { panel: slot(body, 'trades', 'phone-trades'), tab: { label: '逐筆', body } };
    panes.setLower([...lowerTabs, trades.tab]);
  };
  syncTrades();
  const offPrefs = onPhonePrefs(syncTrades);
  // 換檔列：設定頁打開才有（預設關，使用者 2026-12-15）
  let switchBar: ReturnType<typeof createSwitchBar> | undefined;
  const syncSwitchBar = () => {
    if (phoneSwitchBar() === !!switchBar) return;
    if (switchBar) { switchBar.dispose(); switchBar = undefined; return; }
    switchBar = createSwitchBar(deps);
    stock.append(switchBar.element);
  };
  syncSwitchBar();
  const offSwitchPrefs = onPhonePrefs(syncSwitchBar);
  slot(alerts, 'alerts', 'phone-alerts-panel');

  // 從左邊緣往右滑回自選股；價格那一塊左右滑換檔（swipe-back.ts）。第一次打開個股頁時提示一次可以滑，換過一次就不再出現。
  const hint = createSwipeHint(stock, quote, deps);
  const offSwipe = attachSwipeBack(element, stock, () => show('list'), {
    header: quote,
    switching: {
      neighbours: () => neighbours(deps.center.watchlist.shownOrder(), deps.links.current('A')),
      fillPeek: (peek, id) => {
        const q = deps.center.quote(id);
        const name = q?.name && q.name !== id ? q.name : (id.split(':')[1] ?? id);
        const c = change(q?.last, q?.referencePrice);
        const n = document.createElement('span');
        n.className = 'ps-peek-name';
        n.textContent = name;
        const p = document.createElement('span');
        p.className = `ps-peek-pct num${c?.direction === 'up' ? ' up' : c?.direction === 'down' ? ' down' : ''}`;
        p.textContent = c ? formatPct(c.pct).replace('-', '−') : '';
        peek.replaceChildren(n, p);
      },
      go: (id, timeStamp) => deps.links.select('A', id, { timeStamp, kind: 'pointer', repeat: false }),
    },
    onSwitched: () => hint.done(),
  });

  const off = deps.links.onSelect((group, _id, input) => {
    if (group === 'A' && input && input.kind !== 'key') nav.request('stock');
    if (group === 'A') queueMicrotask(hint.sync);
  });
  return {
    showList: () => show('list'),
    showStock: () => show('stock'),
    showAlerts: () => show('alerts'),
    page: () => current,
    dispose: () => { off(); offPrefs(); offSwitchPrefs(); offSwipe(); hint.dispose(); switchBar?.dispose(); panes.dispose(); for (const m of mounted) m.dispose(); element.replaceChildren(); },
  };
}

const HINT_SEEN = 'istock.phone.swipe-hint';

/** 第一次的「左右滑可換檔」提示：個股頁的這一檔在自選股裡（滑得動）才出現，換過一次檔（或點它）就不再出現（這台裝置記住）。 */
function createSwipeHint(stock: HTMLElement, quote: HTMLElement, deps: HostDeps): { sync(): void; done(): void; dispose(): void } {
  let seen = false;
  try { seen = localStorage.getItem(HINT_SEEN) === '1'; } catch { /* 當成沒看過 */ }
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'ps-hint';
  el.hidden = true;
  el.innerHTML = '<span aria-hidden="true">‹</span> 左右滑可換檔 <span aria-hidden="true">›</span>';
  stock.append(el);
  const done = () => {
    if (seen) return;
    seen = true;
    el.hidden = true;
    try { localStorage.setItem(HINT_SEEN, '1'); } catch { /* 下次再提示 */ }
  };
  el.addEventListener('click', done);
  const sync = () => {
    if (seen || stock.hidden) { el.hidden = true; return; }
    el.hidden = !neighbours(deps.center.watchlist.shownOrder(), deps.links.current('A'));
    el.style.top = `${quote.offsetTop + quote.offsetHeight - 14}px`;
  };
  return { sync, done, dispose: () => el.remove() };
}
