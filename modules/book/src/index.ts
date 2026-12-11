// 五檔面板（docs/tasks/skeleton.md 5b；草案 2.4）：買方價格最高的在上、賣方價格最低的在上，左右並排；試撮時標出來。
// 試撮的市價單那一檔沒有價格：寫「市價」。
import { formatLots, formatPrice } from '@istock/sdk';
import type { BookLevel, InstrumentId, Panel, PanelContext, PanelFactory } from '@istock/sdk';

export const LEVELS = 5;

/** 手機五檔每一檔的量線長度：照十檔裡最大的那一檔，最長 max 像素；0 張的不畫。 */
export function sizeLengths(bids: readonly (number | undefined)[], asks: readonly (number | undefined)[], max: number): { bids: number[]; asks: number[] } {
  const top = Math.max(1, ...bids.map((v) => v ?? 0), ...asks.map((v) => v ?? 0));
  const len = (v: number | undefined) => Math.round(((v ?? 0) / top) * max * 10) / 10;
  return { bids: bids.map(len), asks: asks.map(len) };
}

const createBook: PanelFactory<HTMLElement> = (context: PanelContext<HTMLElement>): Panel => {
  if (context.layout === 'phone') return createPhoneBook(context);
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

/**
 * 手機的五檔（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁，照 P03-F）：
 * - 最上面一行：委買總量、一條紅綠比例的細條、委賣總量（五檔加總，單位張）。
 * - 下面五列，每列由左到右是買量、買價、賣價、賣量；中間一條細的分隔線，買量從中線往左、賣量往右畫成細線加小圓點，長短代表張數。
 * - 第一列（最佳一檔）的價格稍大、加粗，量用亮字；其他四列的量用灰字。價格照和參考價比的漲跌上色。不放內外盤。
 */
function createPhoneBook(context: PanelContext<HTMLElement>): Panel {
  const root = context.element;
  root.classList.add('bk', 'bk-phone');
  const el = (tag: string, cls: string, parent: HTMLElement) => { const e = document.createElement(tag); e.className = cls; parent.append(e); return e; };
  const totals = el('div', 'bk-totals', root);
  el('span', 'bk-total-label', totals).textContent = '委買';
  const bidTotal = el('span', 'bk-total num', totals);
  const ratio = el('div', 'bk-ratio', totals);
  const bidRatio = el('div', 'bk-ratio-bid', ratio);
  const askRatio = el('div', 'bk-ratio-ask', ratio);
  const askTotal = el('span', 'bk-total num', totals);
  el('span', 'bk-total-label', totals).textContent = '委賣';
  const status = el('div', 'bk-status', root);
  const rows = el('div', 'bk-rows', root);
  const levels = Array.from({ length: LEVELS }, (_, i) => {
    const row = el('div', i === 0 ? 'bk-row best' : 'bk-row', rows);
    return {
      bidSize: el('span', 'bk-bsize num', row), bidPrice: el('span', 'bk-bprice num', row),
      askPrice: el('span', 'bk-aprice num', row), askSize: el('span', 'bk-asize num', row),
      bidLine: el('span', 'bk-bline', row), askLine: el('span', 'bk-aline', row),
    };
  });

  let current: InstrumentId | undefined;
  let unwatch = () => {};
  let frame = 0;
  const lots = (l: BookLevel | undefined) => (l === undefined ? undefined : Math.floor(l.size / 1000));
  const render = () => {
    frame = 0;
    if (!current) return;
    const book = context.data.book(current);
    const q = context.data.quote(current);
    const d = q?.priceDecimals ?? 2;
    const ref = q?.referencePrice;
    const priceText = (l: BookLevel | undefined) => (l === undefined ? '' : l.price === undefined ? '市價' : formatPrice(l.price, d));
    const tone = (e: HTMLElement, l: BookLevel | undefined) => {
      const p = l?.price;
      e.classList.toggle('up', p !== undefined && ref !== undefined && p > ref);
      e.classList.toggle('down', p !== undefined && ref !== undefined && p < ref);
    };
    const bids = Array.from({ length: LEVELS }, (_, i) => book?.bids[i]);
    const asks = Array.from({ length: LEVELS }, (_, i) => book?.asks[i]);
    // 量線最長：半邊的寬扣掉兩邊留的空
    const half = (root.clientWidth || 390) / 2;
    const len = sizeLengths(bids.map(lots), asks.map(lots), Math.max(20, half - 23));
    levels.forEach((lv, i) => {
      const b = bids[i], a = asks[i];
      lv.bidSize.textContent = b ? formatLots(b.size) : '';
      lv.askSize.textContent = a ? formatLots(a.size) : '';
      lv.bidPrice.textContent = priceText(b);
      lv.askPrice.textContent = priceText(a);
      tone(lv.bidPrice, b);
      tone(lv.askPrice, a);
      lv.bidLine.style.width = `${len.bids[i]}px`;
      lv.askLine.style.width = `${len.asks[i]}px`;
      lv.bidLine.hidden = !len.bids[i];
      lv.askLine.hidden = !len.asks[i];
    });
    const sum = (ls: (BookLevel | undefined)[]) => ls.reduce((t, l) => t + (lots(l) ?? 0), 0);
    const bt = sum(bids), at = sum(asks);
    bidTotal.textContent = book ? bt.toLocaleString('en-US') : '';
    askTotal.textContent = book ? at.toLocaleString('en-US') : '';
    bidRatio.style.flexGrow = String(bt || (book ? 0 : 1));
    askRatio.style.flexGrow = String(at || (book ? 0 : 1));
    root.classList.toggle('stale', q !== undefined && !q.live);
    status.textContent = !book ? '還沒有五檔（沒有即時訂閱時只有快照）' : book.trial ? '試撮' : '';
    status.hidden = status.textContent === '';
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
}

export const panels = { book: createBook };
