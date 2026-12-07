// 手機的版面：單欄，左右滑動切換（docs/tasks/skeleton.md 5a 第 1 點）。兩頁：自選股、個股（報價、K 線、五檔、逐筆，都在連動群組 A）。
// 點了自選股的一列就滑到個股頁；個股頁左上角的「‹ 自選股」滑回來。用 CSS 的 scroll-snap，不用框架的手勢。
import { mountPanel } from './host.ts';
import type { HostDeps, MountedPanel } from './host.ts';

export interface PhoneLayout { dispose(): void }

export function createPhone(element: HTMLElement, deps: HostDeps): PhoneLayout {
  element.classList.add('phone');
  const list = document.createElement('section');
  list.className = 'phone-page';
  list.setAttribute('aria-label', '自選股');
  const stock = document.createElement('section');
  stock.className = 'phone-page phone-stock';
  stock.setAttribute('aria-label', '個股');
  const back = document.createElement('button');
  back.type = 'button';
  back.className = 'phone-back';
  back.textContent = '‹ 自選股';
  back.addEventListener('click', () => list.scrollIntoView({ behavior: 'smooth', inline: 'start' }));
  stock.append(back);
  element.append(list, stock);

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

  const off = deps.links.onSelect((group, _id, input) => {
    if (group === 'A' && input && input.kind !== 'key') stock.scrollIntoView({ behavior: 'instant', inline: 'start' });
  });
  return { dispose: () => { off(); for (const m of mounted) m.dispose(); element.replaceChildren(); } };
}
