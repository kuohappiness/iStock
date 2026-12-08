// 報價面板（docs/tasks/skeleton.md 5a 第 3 點）：名稱、成交價、漲跌、漲跌幅、開高低、量、資料時間；用快照時標出是幾點幾分的。
// 「設提醒」打開主程式的設提醒視窗（第一批 4d 第 1 點）。
// 價格寫進畫面在 requestAnimationFrame 的回呼裡，寫完回報效能紀錄（價格延遲用回呼開始時的 performance.now()）。
import { change, formatChange, formatClock, formatLots, formatPct, formatPrice } from '@istock/sdk';
import type { InstrumentId, Panel, PanelContext, PanelFactory } from '@istock/sdk';

const createQuote: PanelFactory<HTMLElement> = (context: PanelContext<HTMLElement>): Panel => {
  const root = context.element;
  root.classList.add('qt');
  const el = (tag: string, cls: string, parent: HTMLElement = root) => { const e = document.createElement(tag); e.className = cls; parent.append(e); return e; };
  const title = el('div', 'qt-title');
  const name = el('span', 'qt-name', title);
  const symbol = el('span', 'qt-symbol', title);
  const alert = el('button', 'qt-alert', title) as HTMLButtonElement;
  alert.type = 'button';
  alert.textContent = '設提醒';
  alert.addEventListener('click', () => { if (current) context.alerts.openEditor(current); });
  const priceRow = el('div', 'qt-price-row');
  const last = el('span', 'qt-last num', priceRow);
  last.setAttribute('data-testid', 'quote-last');
  const diff = el('span', 'qt-diff num', priceRow);
  const pct = el('span', 'qt-pct num', priceRow);
  const grid = el('dl', 'qt-grid');
  const field = (label: string) => { el('dt', '', grid).textContent = label; return el('dd', 'num', grid); };
  const open = field('開');
  const high = field('高');
  const low = field('低');
  const ref = field('參考');
  const volume = field('量（張）');
  const time = field('時間');
  const flags = el('div', 'qt-flags');

  let current: InstrumentId | undefined;
  let unwatch = () => {};
  let frame = 0;
  let pendingPerf = false;

  const render = () => {
    const startedAt = performance.now();
    frame = 0;
    const id = current;
    if (!id) return;
    const q = context.data.quote(id);
    const d = q?.priceDecimals ?? 2;
    const fmt = (v: number | undefined) => (v === undefined ? '—' : formatPrice(v, d));
    name.textContent = q?.name ?? '';
    symbol.textContent = id.split(':')[1] ?? id;
    last.textContent = fmt(q?.last);
    last.dataset.value = q?.last === undefined ? '' : String(q.last);
    const c = change(q?.last, q?.referencePrice);
    diff.textContent = c ? formatChange(c.diff, d) : '';
    pct.textContent = c ? formatPct(c.pct) : '';
    for (const e of [last, diff, pct]) { e.classList.toggle('up', c?.direction === 'up'); e.classList.toggle('down', c?.direction === 'down'); }
    open.textContent = fmt(q?.open);
    high.textContent = fmt(q?.high);
    low.textContent = fmt(q?.low);
    ref.textContent = fmt(q?.referencePrice);
    volume.textContent = formatLots(q?.volume);
    time.textContent = q?.ts === undefined ? '—' : formatClock(q.ts, id, true);
    root.classList.toggle('stale', q !== undefined && !q.live);
    const notes: string[] = [];
    if (q?.fromSnapshot && q.ts !== undefined) notes.push(`快照 ${formatClock(q.ts, id)}`);
    if (q?.trial) notes.push('試撮');
    if (q && !q.live) notes.push('資料不是即時的');
    flags.textContent = notes.join('・');
    if (pendingPerf && q?.last !== undefined) {
      pendingPerf = false;
      context.perf.priceWritten(id, q.ts, startedAt);
    }
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(render); };

  return {
    setInstrument(id) {
      if (id === current) return;
      current = id;
      unwatch();
      unwatch = context.data.watch([id], () => render());
      pendingPerf = true;
      schedule();
    },
    dispose() {
      unwatch();
      cancelAnimationFrame(frame);
      root.replaceChildren();
    },
  };
};

export const panels = { quote: createQuote };
