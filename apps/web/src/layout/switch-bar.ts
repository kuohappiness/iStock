// 手機個股頁的換檔列（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁，草稿 P09）：固定在底部快捷列正上方。
// 左半是上一檔（‹ 股名 幅度），右半是下一檔（股名 幅度 ›）；‹ › 做成有細框的按鈕樣子，不寫第幾檔（使用者 2026-12-14）。
// 順序照自選股頁畫面上的（排序中就是排過的），頭尾接起來（第一檔的上一檔是最後一檔）。草稿 P10 起預設不顯示（設定頁可打開），改成在個股頁最上面那一塊左右滑換檔（switchTarget）。
// 目前這一檔不在自選股裡、或自選股不到兩檔時整列藏起來。
import { change, formatPct, shownSymbol } from '@istock/sdk';
import type { InstrumentId } from '@istock/sdk';
import type { HostDeps } from './host.ts';
import { neighbours } from './neighbours.ts';
import type { SwitchTarget } from './swipe-back.ts';

/**
 * 在個股頁最上面那一塊左右滑換檔用的（草稿 P10）：上一檔、下一檔和換檔列同一個順序；
 * 滑的時候露出來的那一塊寫下一檔的股名與幅度。自選股的規則留在這裡，手機版面只接上（WL-3-3）。
 */
export function switchTarget(deps: HostDeps): SwitchTarget {
  const { center, links } = deps;
  return {
    neighbours: () => neighbours(center.watchlist.shownOrder(), links.current('A')),
    fillPeek: (peek, id) => {
      const q = center.quote(id as InstrumentId);
      const name = q?.name && q.name !== id ? q.name : shownSymbol(id as InstrumentId, center.info(id as InstrumentId));
      const c = change(q?.last, q?.referencePrice);
      const n = document.createElement('span');
      n.className = 'ps-peek-name';
      n.textContent = name;
      const p = document.createElement('span');
      p.className = `ps-peek-pct num${c?.direction === 'up' ? ' up' : c?.direction === 'down' ? ' down' : ''}`;
      p.textContent = c ? formatPct(c.pct).replace('-', '−') : '';
      peek.replaceChildren(n, p);
    },
    go: (id, timeStamp) => links.select('A', id as InstrumentId, { timeStamp, kind: 'pointer', repeat: false }),
  };
}

export function createSwitchBar(deps: HostDeps): { element: HTMLElement; dispose(): void } {
  const { center, links } = deps;
  const bar = document.createElement('div');
  bar.className = 'phone-switch';
  bar.hidden = true;
  const side = (cls: string) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    const name = document.createElement('span');
    name.className = 'ps-name';
    const pct = document.createElement('span');
    pct.className = 'ps-pct num';
    const arrow = document.createElement('span');
    arrow.className = 'ps-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    return { b, name, pct, arrow };
  };
  const prev = side('ps-prev');
  prev.arrow.textContent = '‹';
  prev.b.append(prev.arrow, prev.name, prev.pct);
  const next = side('ps-next');
  next.arrow.textContent = '›';
  next.b.append(next.name, next.pct, next.arrow);
  bar.append(prev.b, next.b);

  let target: { prev?: InstrumentId; next?: InstrumentId } = {};
  let watched = '';
  let unwatch = () => {};
  const fill = (s: ReturnType<typeof side>, id: InstrumentId, label: string) => {
    const q = center.quote(id);
    const name = q?.name && q.name !== id ? q.name : shownSymbol(id as InstrumentId, center.info(id as InstrumentId));
    if (s.name.textContent !== name) s.name.textContent = name;
    const c = change(q?.last, q?.referencePrice);
    const text = c ? formatPct(c.pct).replace('-', '−') : '';
    if (s.pct.textContent !== text) s.pct.textContent = text;
    s.pct.classList.toggle('up', c?.direction === 'up');
    s.pct.classList.toggle('down', c?.direction === 'down');
    s.b.setAttribute('aria-label', `${label} ${name}`);
  };
  const render = () => {
    const nb = neighbours(center.watchlist.shownOrder(), links.current('A'));
    bar.hidden = !nb;
    if (!nb) { target = {}; return; }
    target = { prev: nb.prev, next: nb.next };
    fill(prev, nb.prev, '上一檔');
    fill(next, nb.next, '下一檔');
    // 鄰居換了才重新登記（幅度跟著報價變）
    const key = `${nb.prev}|${nb.next}`;
    if (key !== watched) { watched = key; unwatch(); unwatch = center.watch([nb.prev, nb.next], render); }
  };
  const go = (id: InstrumentId | undefined, e: MouseEvent) => { if (id) links.select('A', id, { timeStamp: e.timeStamp, kind: 'pointer', repeat: false }); };
  prev.b.addEventListener('click', (e) => go(target.prev, e));
  next.b.addEventListener('click', (e) => go(target.next, e));
  // onSelect 在換過去之前叫：等這一輪跑完再看現在是哪一檔
  const offSelect = links.onSelect((group) => { if (group === 'A') queueMicrotask(render); });
  const offList = center.watchlist.onChange(render);
  // 自選股面板排序後報的順序不叫 onChange：每 2 秒對一次（便宜：兩檔）
  const timer = setInterval(() => { if (document.hidden || bar.closest('[hidden]:not(.phone-switch)')) return; render(); }, 2000);
  render();
  return { element: bar, dispose: () => { unwatch(); offSelect(); offList(); clearInterval(timer); bar.remove(); } };
}
