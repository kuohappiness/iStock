// 手機的版面（docs/plans/ui-design.md〈手機版（談定的樣子）〉）：一次只顯示一頁，換頁用底部快捷列（在 App.svelte），不再左右滑動，
// 免得和捲動、拖 K 線、自選股往左滑看更多欄位衝突。三頁：自選股、個股（報價、K 線、五檔、逐筆，都在連動群組 A）、到價提醒。
// 點自選股的一列換到個股頁，個股頁左上角的「‹」回自選股。沒顯示的頁面照樣掛著（藏起來，display: none）：
// 換回來不用重新載入 K 線，資料中心照樣更新它們，只是藏起來的不排版、不畫。
// 換頁經過 BoardNav：版面還沒建好、看盤區藏著（在設定頁）時記著，顯示了再換（審查 M4、S14）。
import { mountPanel } from './host.ts';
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

/** onPage：換了頁（底部快捷列標出目前在哪一頁）。 */
export function createPhone(element: HTMLElement, deps: HostDeps, nav: BoardNav, onPage: (page: PhonePage) => void = () => {}): PhoneLayout {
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
  back.textContent = '‹';
  back.setAttribute('aria-label', '回自選股');
  back.addEventListener('click', () => show('list'));
  stockNav.append(back);
  stock.append(stockNav);
  element.append(list, stock, alerts);
  const pages: Record<PhonePage, HTMLElement> = { list, stock, alerts };

  let current: PhonePage = 'list';
  const show = (page: PhonePage) => {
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
    mounted.push(mountPanel(div, type, 'A', `phone-${type}`, deps));
  };
  slot(list, 'watchlist', 'phone-watchlist');
  slot(stock, 'quote', 'phone-quote');
  slot(stock, 'kline', 'phone-kline');
  slot(stock, 'book', 'phone-book');
  slot(stock, 'trades', 'phone-trades');
  slot(alerts, 'alerts', 'phone-alerts-panel');

  const off = deps.links.onSelect((group, _id, input) => {
    if (group === 'A' && input && input.kind !== 'key') nav.request('stock');
  });
  return {
    showList: () => show('list'),
    showStock: () => show('stock'),
    showAlerts: () => show('alerts'),
    page: () => current,
    dispose: () => { off(); for (const m of mounted) m.dispose(); element.replaceChildren(); },
  };
}
