// 報價面板（docs/tasks/skeleton.md 5a 第 3 點）：名稱、成交價、漲跌、漲跌幅、開高低、量、資料時間；用快照時標出是幾點幾分的。
// 「設提醒」打開主程式的設提醒視窗（第一批 4d 第 1 點）。
// 標題列留一塊位置（instrumentActions）給別的模組的小元件（自選股的 ☆，自選股第 3 段）：這裡只留位置、換股票時告訴它，不認得它的規則。
// 標題下面也留一整行（instrumentNote，自選股第 4 段的備註）；沒有模組放東西時那一行是空的、不佔高度。
// 價格寫進畫面在 requestAnimationFrame 的回呼裡，寫完回報效能紀錄（價格延遲用回呼開始時的 performance.now()）。
import { createLastSession, formatChange, formatClock, formatLots, formatPct, formatPrice, formatYi, sideName, stockPrices, titleName, volumeUnit } from '@istock/sdk';
import type { Change, InstrumentId, Panel, PanelContext, PanelFactory } from '@istock/sdk';

const createQuote: PanelFactory<HTMLElement> = (context: PanelContext<HTMLElement>): Panel => {
  const root = context.element;
  // 手機（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁，草稿 P09）：標題列（左邊留給外殼的「‹」）是股名、代號，
  // 右邊是別的模組放的小元件（備註開關、☆）與鈴鐺；下面左邊是細字體、漲跌色的成交價（小數小一號），外面一個漲跌色的細框，
  // 框的正下方一行是漲跌點數（用三角形標方向、不寫 +／−）與漲跌幅；右邊是備註（instrumentNote 放在價格框右邊，和價格框一樣高）。
  // 開高低、參考價、量、時間看今日走勢圖與頂端一行，手機不另外列。
  const phone = context.layout === 'phone';
  root.classList.add('qt');
  root.classList.toggle('qt-phone', phone);
  const el = (tag: string, cls: string, parent: HTMLElement = root) => { const e = document.createElement(tag); e.className = cls; parent.append(e); return e; };
  const title = el('div', 'qt-title');
  const name = el('span', 'qt-name', title);
  const symbol = el('span', 'qt-symbol', title);
  const actions = el('span', 'qt-actions', title);
  const noteAction = context.widgets('instrumentNoteAction', actions);
  const widgets = context.widgets('instrumentActions', actions);
  const alert = el('button', phone ? 'qt-alert qt-bell' : 'qt-alert', actions) as HTMLButtonElement;
  alert.type = 'button';
  if (phone) {
    alert.setAttribute('aria-label', '設到價提醒');
    alert.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 16.5V11a6 6 0 0 1 9-5.2"/><path d="M17 11v5.5l1.5 2h-15"/><path d="M9 21a2 2 0 0 0 4 0"/><path class="qt-bell-plus" d="M19 2.5v6M16 5.5h6"/></svg>';
  } else alert.textContent = '設提醒';
  alert.addEventListener('click', () => { if (current) context.alerts.openEditor(current); });
  const noteRow = phone ? document.createElement('div') : el('div', 'qt-note');
  if (phone) noteRow.className = 'qt-note';
  const noteWidgets = context.widgets('instrumentNote', noteRow);
  const priceRow = el('div', 'qt-price-row');
  const priceBox = phone ? el('div', 'qt-left', priceRow) : priceRow;
  const last = el('span', 'qt-last num', priceBox);
  last.setAttribute('data-testid', 'quote-last');
  const changeBox = phone ? el('div', 'qt-change', priceBox) : priceRow;
  if (phone) priceRow.append(noteRow);
  // 手機：漲跌那一行的右邊再留一行（instrumentHolding，這一檔持有多少），在備註下面；電腦的在 K 線的標題列
  const holdingWidgets = phone ? context.widgets('instrumentHolding', el('div', 'qt-holding', noteRow)) : undefined;
  const diff = el('span', 'qt-diff num', changeBox);
  const pct = el('span', 'qt-pct num', changeBox);
  // 盤外的那一行（美股的夜盤、盤前、盤後）：哪一段、盤外的價格、漲跌與幅度，都沒開時最後寫休市；上面是正規盤的。要寫的時候才放進來，沒有盤外的市場和以前一樣
  const outside = document.createElement('div');
  outside.className = 'qt-outside';
  const outsideLabel = el('span', 'qt-outside-label', outside);
  const outsideLast = el('span', 'qt-outside-last num', outside);
  const outsideDiff = el('span', 'qt-diff num', outside);
  const outsidePct = el('span', 'qt-pct num', outside);
  const closed = el('span', 'qt-outside-label', outside);
  const grid = el('dl', 'qt-grid');
  grid.hidden = phone;
  const field = (label: string) => { el('dt', '', grid).textContent = label; return el('dd', 'num', grid); };
  const open = field('開');
  const high = field('高');
  const low = field('低');
  const ref = field('參考');
  const volumeLabel = el('dt', '', grid);
  volumeLabel.textContent = '量（張）';
  const volume = el('dd', 'num', grid);
  const time = field('時間');
  const flags = el('div', 'qt-flags');

  let current: InstrumentId | undefined;
  let unwatch = () => {};
  let frame = 0;
  let pendingPerf = false;
  const lastSession = createLastSession(context.data, () => schedule());
  /** 一組價格、漲跌、幅度照漲跌上色；手機的漲跌點數用三角形標方向，後面只寫數字。 */
  const paint = (price: HTMLElement, diffAt: HTMLElement, pctAt: HTMLElement, c: Change | undefined, d: number) => {
    if (phone) {
      diffAt.textContent = c ? formatPrice(Math.abs(c.diff), d) : '';
      diffAt.dataset.dir = c?.direction ?? '';
    } else diffAt.textContent = c ? formatChange(c.diff, d) : '';
    pctAt.textContent = c ? formatPct(c.pct) : '';
    for (const e of [price, diffAt, pctAt]) { e.classList.toggle('up', c?.direction === 'up'); e.classList.toggle('down', c?.direction === 'down'); }
  };

  const render = () => {
    const startedAt = performance.now();
    frame = 0;
    const id = current;
    if (!id) return;
    const q = context.data.quote(id);
    const info = context.data.info(id);
    const d = info?.priceDecimals ?? 2;
    const fmt = (v: number | undefined) => (v === undefined ? '—' : formatPrice(v, d));
    name.textContent = titleName(id, q, info);
    symbol.textContent = sideName(id, info);
    const prices = stockPrices(q, lastSession.of(q));
    const lastText = fmt(prices.main.price);
    const dot = lastText.indexOf('.');
    // 手機：小數那一段小一號（整數與小數分兩段寫，整段的字還是成交價）
    if (phone && dot > 0) {
      // 只改字、不換節點（手指按在價格上左右滑換檔時，按下的節點被換掉會讓滑動收不到放開）
      if (last.textContent !== lastText) {
        const [int, dec] = last.childNodes;
        if (int instanceof Text && dec instanceof HTMLElement && dec.className === 'qt-dec' && last.childNodes.length === 2) {
          int.data = lastText.slice(0, dot);
          dec.textContent = lastText.slice(dot);
        } else {
          const span = document.createElement('span');
          span.className = 'qt-dec';
          span.textContent = lastText.slice(dot);
          last.replaceChildren(lastText.slice(0, dot), span);
        }
      }
    } else last.textContent = lastText;
    last.dataset.value = prices.main.price === undefined ? '' : String(prices.main.price);
    // 漲停、跌停：價格框整塊填色、白字（和自選股成交價那一格一樣，草稿 P10）
    if (last.dataset.limit !== (q?.limit ?? '')) last.dataset.limit = q?.limit ?? '';
    paint(last, diff, pct, prices.main.change, d);
    closed.textContent = prices.closed;
    const extended = prices.outside !== undefined || prices.closed !== '';
    if (extended !== (outside.parentElement !== null)) { if (extended) priceRow.after(outside); else outside.remove(); }
    outsideLabel.textContent = prices.outside?.label ?? '';
    outsideLast.textContent = prices.outside ? fmt(prices.outside.price) : '';
    paint(outsideLast, outsideDiff, outsidePct, prices.outside?.change, d);
    open.textContent = fmt(q?.open);
    high.textContent = fmt(q?.high);
    low.textContent = fmt(q?.low);
    ref.textContent = fmt(q?.referencePrice);
    // 指數寫成交金額（億，大盤指數第 3 段）
    const label = q?.index ? '金額（億）' : `量（${volumeUnit(info).name}）`;
    if (volumeLabel.textContent !== label) volumeLabel.textContent = label;
    volume.textContent = q?.index ? formatYi(q.turnover, false) : formatLots(q?.volume, info);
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
      noteAction.setInstrument(id);
      widgets.setInstrument(id);
      noteWidgets.setInstrument(id);
      holdingWidgets?.setInstrument(id);
      unwatch();
      unwatch = context.data.watch([id], () => render());
      pendingPerf = true;
      schedule();
    },
    dispose() {
      noteAction.dispose();
      widgets.dispose();
      noteWidgets.dispose();
      holdingWidgets?.dispose();
      lastSession.dispose();
      unwatch();
      cancelAnimationFrame(frame);
      root.replaceChildren();
    },
  };
};

export const panels = { quote: createQuote };
