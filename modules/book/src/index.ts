// 五檔面板（docs/tasks/skeleton.md 5b；草案 2.4）：買方價格最高的在上、賣方價格最低的在上，左右並排；試撮時標出來。
// 試撮的市價單那一檔沒有價格：寫「市價」。
import { formatPrice } from '@istock/sdk';
import type { BookLevel, InstrumentId, Panel, PanelContext, PanelFactory } from '@istock/sdk';

export const LEVELS = 5;

const createBook: PanelFactory<HTMLElement> = (context: PanelContext<HTMLElement>): Panel => {
  const root = context.element;
  root.classList.add('bk');
  const status = document.createElement('div');
  status.className = 'bk-status';
  const table = document.createElement('table');
  table.className = 'bk-table';
  table.innerHTML = '<thead><tr><th class="num">買量</th><th class="num">買價</th><th class="num">賣價</th><th class="num">賣量</th></tr></thead>';
  const body = document.createElement('tbody');
  table.append(body);
  const cells: HTMLTableCellElement[][] = [];
  for (let i = 0; i < LEVELS; i++) {
    const tr = document.createElement('tr');
    const row: HTMLTableCellElement[] = [];
    for (let j = 0; j < 4; j++) { const td = document.createElement('td'); td.className = `num ${j < 2 ? 'bid' : 'ask'}`; tr.append(td); row.push(td); }
    body.append(tr);
    cells.push(row);
  }
  root.append(status, table);

  let current: InstrumentId | undefined;
  let unwatch = () => {};
  let frame = 0;

  const render = () => {
    frame = 0;
    if (!current) return;
    const book = context.data.book(current);
    const q = context.data.quote(current);
    const d = q?.priceDecimals ?? 2;
    const price = (l: BookLevel | undefined) => (l === undefined ? '' : l.price === undefined ? '市價' : formatPrice(l.price, d));
    const size = (l: BookLevel | undefined) => (l === undefined ? '' : l.size.toLocaleString('en-US'));
    for (let i = 0; i < LEVELS; i++) {
      const bid = book?.bids[i];
      const ask = book?.asks[i];
      const row = cells[i]!;
      row[0]!.textContent = size(bid);
      row[1]!.textContent = price(bid);
      row[2]!.textContent = price(ask);
      row[3]!.textContent = size(ask);
    }
    root.classList.toggle('stale', q !== undefined && !q.live);
    status.textContent = !book ? '還沒有五檔（沒有即時訂閱時只有快照）' : book.trial ? '試撮' : '';
    root.classList.toggle('trial', book?.trial === true);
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

export const panels = { book: createBook };
