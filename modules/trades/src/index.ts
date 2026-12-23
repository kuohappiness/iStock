// 逐筆面板（docs/tasks/skeleton.md 5b）：最近的成交，新的在上；收到 reset（補不回來）的地方標出缺口。
// 有變動時一個畫面最多更新一次，只插入新的列、拿掉超出的（💡 最多 100 列）。
import { afterPaint, formatClock, formatPrice } from '@istock/sdk';
import type { InstrumentId, Panel, PanelContext, PanelFactory, Trade } from '@istock/sdk';

export const SHOWN = 100;

const createTrades: PanelFactory<HTMLElement> = (context: PanelContext<HTMLElement>): Panel => {
  const root = context.element;
  root.classList.add('tr');
  const table = document.createElement('table');
  table.className = 'tr-table';
  table.innerHTML = '<thead><tr><th>時間</th><th class="num">成交</th><th class="num">單量（股）</th></tr></thead>';
  const sizeHead = table.querySelector('th:last-child')!;
  const body = document.createElement('tbody');
  table.append(body);
  const empty = document.createElement('p');
  empty.className = 'tr-empty';
  empty.textContent = '還沒有成交（要有即時訂閱才有逐筆）。';
  root.append(table, empty);

  let current: InstrumentId | undefined;
  let unwatch = () => {};
  let frame = 0;

  // 每一筆成交的列做一次就留著（用成交本身當鑰匙），每次只插入新的、拿掉超出的：整段重做 100 列在慢的裝置上一個畫面就用掉一大半（第 5 段的量測）。
  let made = new WeakMap<Trade, HTMLTableRowElement>();
  let gapRows = new WeakMap<Trade, HTMLTableRowElement>();
  /** 做好的列照幾位小數寫的：商品清單比成交晚到、位數不一樣時整批重做。 */
  let madeDecimals = 2;
  const row = (t: Trade, id: InstrumentId, d: number) => {
    let tr = made.get(t);
    if (tr) return tr;
    tr = document.createElement('tr');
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
    made.set(t, tr);
    return tr;
  };
  const gapRow = (t: Trade) => {
    let gap = gapRows.get(t);
    if (gap) return gap;
    gap = document.createElement('tr');
    gap.className = 'tr-gap';
    gap.dataset.gap = '1';
    const td = document.createElement('td');
    td.colSpan = 3;
    td.textContent = '— 這裡有缺口：中間的成交補不回來 —';
    gap.append(td);
    gapRows.set(t, gap);
    return gap;
  };

  const render = () => {
    frame = 0;
    if (!current) return;
    const id = current;
    const { trades, gaps } = context.data.tape(id);
    const info = context.data.info(id);
    const d = info?.priceDecimals ?? 2;
    sizeHead.textContent = info?.kind === 'future' ? '單量（口）' : '單量（股）';
    if (d !== madeDecimals) { madeDecimals = d; made = new WeakMap(); }
    const gapSet = new Set(gaps);
    const rows: HTMLTableRowElement[] = [];
    const from = Math.max(0, trades.length - SHOWN);
    for (let i = trades.length - 1; i >= from; i--) {
      const t = trades[i]!;
      rows.push(row(t, id, d));
      if (gapSet.has(i)) rows.push(gapRow(t));
    }
    // 照順序對：不一樣的地方插入要的那一列（通常只有最上面幾列是新的），最後拿掉多的
    const children = body.children;
    rows.forEach((tr, k) => { if (children[k] !== tr) body.insertBefore(tr, children[k] ?? null); });
    while (children.length > rows.length) body.lastElementChild!.remove();
    empty.hidden = trades.length > 0;
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(render); };

  return {
    setInstrument(id) {
      if (id === current) return;
      current = id;
      made = new WeakMap();
      gapRows = new WeakMap();
      unwatch();
      // 逐筆是次要的面板：換了一檔，等價格那個畫面畫出來再畫（主要資訊先出）。
      unwatch = () => {};
      void afterPaint().then(() => {
        if (current !== id) return;
        unwatch = context.data.watch([id], () => render());
        schedule();
      });
    },
    dispose() { unwatch(); cancelAnimationFrame(frame); root.replaceChildren(); },
  };
};

export const panels = { trades: createTrades };
