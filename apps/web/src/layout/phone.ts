// 手機的版面：單欄，左右滑動切換（docs/tasks/skeleton.md 5a 第 1 點）。三頁：自選股、個股（報價、K 線、五檔、逐筆，都在連動群組 A）、
// 到價提醒（第一批 4d；上方的提醒標記點了滑到這一頁）。
// 點了自選股的一列就滑到個股頁；個股頁左上角的「‹ 自選股」滑回來、右上角的「提醒 ›」滑到提醒那一頁。用 CSS 的 scroll-snap，不用框架的手勢。
// 換頁經過 BoardNav：版面還沒建好、看盤區藏著（在設定頁）時記著，顯示了再滑（審查 M4、S14）。
import { mountPanel } from './host.ts';
import type { HostDeps, MountedPanel } from './host.ts';
import type { BoardNav } from './nav.ts';

export interface PhoneLayout {
  /** 滑到個股那一頁。 */
  showStock(): void;
  /** 滑到提醒那一頁。 */
  showAlerts(): void;
  dispose(): void;
}

export function createPhone(element: HTMLElement, deps: HostDeps, nav: BoardNav): PhoneLayout {
  element.classList.add('phone');
  const list = document.createElement('section');
  list.className = 'phone-page';
  list.setAttribute('aria-label', '自選股');
  const stock = document.createElement('section');
  stock.className = 'phone-page phone-stock';
  stock.setAttribute('aria-label', '個股');
  const stockNav = document.createElement('div');
  stockNav.className = 'phone-nav';
  const back = document.createElement('button');
  back.type = 'button';
  back.className = 'phone-back';
  back.textContent = '‹ 自選股';
  back.addEventListener('click', () => list.scrollIntoView({ behavior: 'smooth', inline: 'start' }));
  const toAlerts = document.createElement('button');
  toAlerts.type = 'button';
  toAlerts.className = 'phone-to-alerts';
  toAlerts.textContent = '提醒 ›';
  toAlerts.addEventListener('click', () => alerts.scrollIntoView({ behavior: 'smooth', inline: 'start' }));
  stockNav.append(back, toAlerts);
  stock.append(stockNav);
  const alerts = document.createElement('section');
  alerts.className = 'phone-page phone-alerts';
  alerts.setAttribute('aria-label', '到價提醒');
  const back2 = document.createElement('button');
  back2.type = 'button';
  back2.className = 'phone-back';
  back2.textContent = '‹ 個股';
  back2.addEventListener('click', () => stock.scrollIntoView({ behavior: 'smooth', inline: 'start' }));
  alerts.append(back2);
  element.append(list, stock, alerts);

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
    showStock: () => stock.scrollIntoView({ behavior: 'instant', inline: 'start' }),
    showAlerts: () => alerts.scrollIntoView({ behavior: 'instant', inline: 'start' }),
    dispose: () => { off(); for (const m of mounted) m.dispose(); element.replaceChildren(); },
  };
}
