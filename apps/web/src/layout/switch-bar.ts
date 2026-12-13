// 手機個股頁的換檔列（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁）：固定在底部快捷列正上方的細細一列。
// 左半是上一檔（‹ 股名 幅度），右半是下一檔（股名 幅度 ›），中間寫目前是自選股的第幾檔（例如「第 10 檔 · 共 13」；不寫 10/13，免得被看成日期）。
// 順序照自選股頁畫面上的（排序中就是排過的），頭尾接起來（第一檔的上一檔是最後一檔）。換檔不靠左右滑，免得和捲動、拖 K 線衝突。
// 目前這一檔不在自選股裡、或自選股不到兩檔時整列藏起來。
import { change, formatPct } from '@istock/sdk';
import type { InstrumentId } from '@istock/sdk';
import type { HostDeps } from './host.ts';
import { neighbours } from './neighbours.ts';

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
  const pos = document.createElement('span');
  pos.className = 'ps-pos';
  bar.append(prev.b, pos, next.b);

  let target: { prev?: InstrumentId; next?: InstrumentId } = {};
  let watched = '';
  let unwatch = () => {};
  const fill = (s: ReturnType<typeof side>, id: InstrumentId, label: string) => {
    const q = center.quote(id);
    const name = q?.name && q.name !== id ? q.name : (id.split(':')[1] ?? id);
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
    pos.textContent = `第 ${nb.index} 檔 · 共 ${nb.total}`;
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
