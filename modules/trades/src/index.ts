// 逐筆面板（docs/tasks/skeleton.md 5b）：最近的成交，新的在上；收到 reset（補不回來）的地方標出缺口。
// 每次有變動整段重畫（💡 最多 100 列，一個畫面最多一次）。
import { formatClock, formatPrice } from '@istock/sdk';
import type { InstrumentId, Panel, PanelContext, PanelFactory } from '@istock/sdk';

export const SHOWN = 100;

const createTrades: PanelFactory<HTMLElement> = (context: PanelContext<HTMLElement>): Panel => {
  const root = context.element;
  root.classList.add('tr');
  const table = document.createElement('table');
  table.className = 'tr-table';
  table.innerHTML = '<thead><tr><th>時間</th><th class="num">成交</th><th class="num">單量（股）</th></tr></thead>';
  const body = document.createElement('tbody');
  table.append(body);
  const empty = document.createElement('p');
  empty.className = 'tr-empty';
  empty.textContent = '還沒有成交（要有即時訂閱才有逐筆）。';
  root.append(table, empty);

  let current: InstrumentId | undefined;
  let unwatch = () => {};
  let frame = 0;

  const render = () => {
    frame = 0;
    if (!current) return;
    const id = current;
    const { trades, gaps } = context.data.tape(id);
    const d = context.data.quote(id)?.priceDecimals ?? 2;
    const gapSet = new Set(gaps);
    const rows: HTMLTableRowElement[] = [];
    const from = Math.max(0, trades.length - SHOWN);
    for (let i = trades.length - 1; i >= from; i--) {
      const t = trades[i]!;
      const tr = document.createElement('tr');
      tr.dataset.seq = String(t.seq ?? '');
      tr.dataset.ts = String(t.ts);
      tr.dataset.price = String(t.price);
      tr.dataset.size = String(t.size);
      if (t.side !== 'unknown') tr.className = t.side === 'buy' ? 'up' : 'down';
      const time = document.createElement('td');
      time.textContent = formatClock(t.ts, id, true);
      const price = document.createElement('td');
      price.className = 'num';
      price.textContent = formatPrice(t.price, d) + (t.trial ? '（試撮）' : '');
      const size = document.createElement('td');
      size.className = 'num';
      size.textContent = t.size.toLocaleString('en-US');
      tr.append(time, price, size);
      rows.push(tr);
      if (gapSet.has(i)) {
        const gap = document.createElement('tr');
        gap.className = 'tr-gap';
        gap.dataset.gap = '1';
        const td = document.createElement('td');
        td.colSpan = 3;
        td.textContent = '— 這裡有缺口：中間的成交補不回來 —';
        gap.append(td);
        rows.push(gap);
      }
    }
    body.replaceChildren(...rows);
    empty.hidden = trades.length > 0;
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(render); };

  return {
    setInstrument(id) {
      if (id === current) return;
      current = id;
      unwatch();
      unwatch = context.data.watch([id], () => render());
      schedule();
    },
    dispose() { unwatch(); cancelAnimationFrame(frame); root.replaceChildren(); },
  };
};

export const panels = { trades: createTrades };
