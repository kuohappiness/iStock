// 手機的版面（docs/plans/ui-design.md〈手機版（談定的樣子）〉）：一次只顯示一頁，換頁用底部快捷列（在 App.svelte），不再左右滑動，
// 免得和捲動、拖 K 線、自選股往左滑看更多欄位衝突。三頁：自選股、個股（報價、今日走勢、K 線、五檔、逐筆，都在連動群組 A；最下面是換檔列）、到價提醒。
// 點自選股的一列換到個股頁，個股頁左上角的「‹」回自選股。沒顯示的頁面照樣掛著（藏起來，display: none）：
// 換回來不用重新載入 K 線，資料中心照樣更新它們，只是藏起來的不排版、不畫。
// 「搜尋／編輯」：自選股頁上面出現一列（搜尋加入、完成），自選股面板進入編輯（刪減、排序、管理群組）。
// 換頁經過 BoardNav：版面還沒建好、看盤區藏著（在設定頁）時記著，顯示了再換（審查 M4、S14）。
import { mountPanel } from './host.ts';
import { createSwitchBar } from './switch-bar.ts';
import { isBackSwipe } from './swipe.ts';
import { onPhonePrefs, phoneTrades } from '../phone-prefs.ts';
import type { HostDeps, MountedPanel } from './host.ts';
import type { BoardNav, BoardView } from './nav.ts';

export type PhonePage = BoardView;

export interface PhoneLayout {
  showList(): void;
  showStock(): void;
  showAlerts(): void;
  page(): PhonePage;
  /** 底部快捷列的「自選股 ▾」：在自選股頁時打開群組清單（回 true），不在時換到自選股頁（回 false）。 */
  groups(): boolean;
  /** 底部快捷列的「搜尋／編輯」：換到自選股頁、進入編輯。 */
  edit(): void;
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
  // 個股頁往右滑回自選股（使用者 2026-12-12）：一根手指、大致水平、夠遠夠快（swipe.ts）。
  // 從自己要用手指拖的地方（標了 data-own-gesture，例如解開鎖定的 K 線圖）開始的不算。
  let swipeStart: { x: number; y: number; t: number } | undefined;
  stock.addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    const own = e.target instanceof Element && e.target.closest('[data-own-gesture]');
    swipeStart = e.touches.length === 1 && t && !own ? { x: t.clientX, y: t.clientY, t: e.timeStamp } : undefined;
  }, { passive: true });
  stock.addEventListener('touchmove', (e) => { if (e.touches.length > 1) swipeStart = undefined; }, { passive: true });
  stock.addEventListener('touchend', (e) => {
    const t = e.changedTouches[0];
    const start = swipeStart;
    swipeStart = undefined;
    if (start && t && isBackSwipe(t.clientX - start.x, t.clientY - start.y, e.timeStamp - start.t)) show('list');
  }, { passive: true });
  stock.addEventListener('touchcancel', () => { swipeStart = undefined; }, { passive: true });
  // 編輯時自選股上面的一列：搜尋加入（外殼的指令列，打名稱也找得到）、完成
  const editBar = document.createElement('div');
  editBar.className = 'phone-edit';
  editBar.hidden = true;
  const searchButton = document.createElement('button');
  searchButton.type = 'button';
  searchButton.className = 'phone-edit-search';
  searchButton.innerHTML = '<svg viewBox="0 0 26 26" aria-hidden="true"><circle cx="11" cy="13" r="6"/><path d="M15.4 17.4l5 5"/></svg><span>搜尋代號或名稱，加入自選股</span>';
  searchButton.addEventListener('click', () => hooks.search?.());
  const doneButton = document.createElement('button');
  doneButton.type = 'button';
  doneButton.className = 'phone-edit-done';
  doneButton.textContent = '完成';
  doneButton.addEventListener('click', () => setEditing(false));
  editBar.append(searchButton, doneButton);
  list.append(editBar);
  element.append(list, stock, alerts);
  const pages: Record<PhonePage, HTMLElement> = { list, stock, alerts };

  let current: PhonePage = 'list';
  /** 離開自選股頁時結束編輯（下面掛好自選股面板之後才有）。 */
  let leaveEdit: (() => void) | undefined;
  const show = (page: PhonePage) => {
    if (page !== 'list') leaveEdit?.();
    for (const [name, el] of Object.entries(pages)) el.hidden = name !== page;
    if (page !== current) {
      current = page;
      // 新的一頁從最上面開始看
      pages[page].scrollTop = 0;
      onPage(page);
    }
  };
  show('list');

  const mounted: MountedPanel[] = [];
  const slot = (parent: HTMLElement, type: string, className: string) => {
    const div = document.createElement('div');
    div.className = `phone-slot ${className}`;
    parent.append(div);
    const m = mountPanel(div, type, 'A', `phone-${type}`, deps, 'phone');
    mounted.push(m);
    return m;
  };
  const watchlist = slot(list, 'watchlist', 'phone-watchlist');
  let editing = false;
  const setEditing = (on: boolean) => {
    if (!watchlist.command(on ? 'edit' : 'done')) return;
    editing = on;
    editBar.hidden = !on;
  };
  leaveEdit = () => { if (editing) setEditing(false); };
  // 個股頁整頁往下捲：報價（標題列、大字價格）、今日走勢、K 線、五檔、逐筆；換檔列黏在最下面（底部快捷列正上方）
  slot(stock, 'quote', 'phone-quote');
  slot(stock, 'intraday', 'phone-intraday');
  slot(stock, 'kline', 'phone-kline');
  slot(stock, 'book', 'phone-book');
  slot(stock, 'stock-alerts', 'phone-stock-alerts');
  // 逐筆：只在設定頁打開時才掛（預設關；關著時個股頁完全不顯示）
  let trades: MountedPanel | undefined;
  const tradesSlot = document.createElement('div');
  tradesSlot.className = 'phone-trades-slot';
  stock.append(tradesSlot);
  const syncTrades = () => {
    if (phoneTrades() === !!trades) return;
    if (trades) { trades.dispose(); mounted.splice(mounted.indexOf(trades), 1); trades = undefined; tradesSlot.replaceChildren(); return; }
    trades = slot(tradesSlot, 'trades', 'phone-trades');
  };
  syncTrades();
  const offPrefs = onPhonePrefs(syncTrades);
  const switchBar = createSwitchBar(deps);
  stock.append(switchBar.element);
  slot(alerts, 'alerts', 'phone-alerts-panel');

  const off = deps.links.onSelect((group, _id, input) => {
    if (group === 'A' && input && input.kind !== 'key') nav.request('stock');
  });
  return {
    showList: () => show('list'),
    showStock: () => show('stock'),
    showAlerts: () => show('alerts'),
    page: () => current,
    groups: () => {
      if (current !== 'list') { nav.request('list'); return false; }
      if (editing) setEditing(false);
      return watchlist.command('groups');
    },
    edit: () => {
      nav.request('list');
      setEditing(true);
    },
    dispose: () => { off(); offPrefs(); switchBar.dispose(); for (const m of mounted) m.dispose(); element.replaceChildren(); },
  };
}
