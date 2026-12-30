// 電腦版 K 線的標題列（docs/tasks/desktop-layout.md 第 4 段第 1、7 點，草稿 P07）：報價面板拿掉之後，這一檔的資訊都在這一行。
// - 左邊：別的模組交來的小元件（instrumentActions，例如自選股的 ☆）、股名、代號（灰）、成交價、三角形漲跌點數與漲跌幅；
//   整行同一種字型、同一個大小，各項之間拉寬，不寫昨收（docs/plans/ui-design.md〈電腦版樣式修正〉，草稿 P10）。
//   試撮、快照、不是即時的時候在最後寫一小段字（原本報價面板寫的）。
//   右邊的週期列與「⋯」由 index.ts 接在後面。
// - 下面一整行留給別的模組（instrumentNote，例如自選股的備註；instrumentHolding，這一檔持有多少）；沒有模組放東西時那一行不佔高度。
// - 備註的按鈕（instrumentNoteAction）固定接在漲跌幅後面（使用者 2026-12-30）。
// - 這裡只留位置、換股票時告訴小元件，不認得 ☆ 與備註的規則（模組原子化）。
// - 價格寫進畫面在 requestAnimationFrame 的回呼裡，換股後第一次寫好回報效能紀錄（和原本的報價面板一樣，價格延遲才量得到）。
// - 有兩張以上的 K 線時（第 5 段）：股名變成按鈕（旁邊 ▾），點了打開換股清單（pick.ts），挑了就固定看那一檔，股名後面標「固定」；
//   週期列左邊出現連結圖示（打開時幾張同步，sync.ts）。只有一張時兩個都不出現（固定著的那一張股名照樣能點，才改得回來）。
// 手機不用這個：手機個股頁的標題與價格是報價面板（modules/quote）。
import { createLastSession, formatClock, formatPct, formatPrice, sideName, stockPrices, titleName } from '@istock/sdk';
import type { Change, InstrumentId, PanelContext } from '@istock/sdk';

/** 標題列比這個窄（像素）就把試撮、快照那段字移到下一行：放得下股名、價格與「固定」，再加那段字就放不下。 */
const NARROW_PX = 640;

/** 第 5 段：標題列上兩張 K 線用的東西（index.ts 照張數、同步開關、固定與否叫 setTools）。 */
export interface HeadTools {
  /** 股名能不能點（打開換股清單）。 */
  pickable: boolean;
  /** 固定看一檔（不跟著自選股）。 */
  fixed: boolean;
  /** 連結圖示：undefined 是不出現；true／false 是同步開著、關著。 */
  link: boolean | undefined;
}

export interface KlineHead {
  /** 標題列（index.ts 把週期列接在裡面的最後）。 */
  readonly element: HTMLElement;
  /** 標題那一行（股名、價格；收起自選股時的 ‹ › 接在裡面，stepper.ts）。 */
  readonly title: HTMLElement;
  /** 標題下面那一行（備註）。 */
  readonly note: HTMLElement;
  /** 股名（有兩張時是換股的按鈕；換股清單接在它旁邊）。 */
  readonly name: HTMLButtonElement;
  /** 連結圖示（同步）。 */
  readonly link: HTMLButtonElement;
  setTools(tools: HeadTools): void;
  setInstrument(id: InstrumentId): void;
  dispose(): void;
}

export function createHead(context: PanelContext<HTMLElement>): KlineHead {
  const el = (tag: string, cls: string, parent?: HTMLElement) => { const e = document.createElement(tag); e.className = cls; parent?.append(e); return e; };
  const element = el('div', 'kl-head');
  const title = el('div', 'kl-title', element);
  const actions = el('span', 'kl-actions', title);
  const name = el('button', 'kl-name', title) as HTMLButtonElement;
  name.type = 'button';
  name.disabled = true;
  const code = el('span', 'kl-code num', title);
  const fixedMark = el('span', 'kl-fixed', title);
  fixedMark.textContent = '固定';
  fixedMark.hidden = true;
  const last = el('span', 'kl-last num', title);
  last.dataset.testid = 'kline-last';
  const diff = el('span', 'kl-diff num', title);
  const pct = el('span', 'kl-pct num', title);
  const noteAction = el('span', 'kl-note-action', title);
  // 盤外的價格（美股的夜盤、盤前、盤後），都沒開時最後寫休市；前面那一組是正規盤的；要寫的時候才放進來，沒有盤外的市場和以前一樣
  const outside = document.createElement('span');
  outside.className = 'kl-outside';
  const outsideLabel = el('span', 'kl-outside-label', outside);
  const outsideLast = el('span', 'kl-last num', outside);
  const outsideDiff = el('span', 'kl-diff num', outside);
  const outsidePct = el('span', 'kl-pct num', outside);
  const closed = el('span', 'kl-outside-label', outside);
  // 價格不是一般的成交時寫出來（和原本的報價面板一樣）：試撮、用快照（幾點幾分的）、資料不是即時的
  const flags = el('span', 'kl-flags', title);
  // K 線那一塊窄（例如 1536 寬左右並排兩張）：這段字移到下一行、週期列的左邊，不和股名搶位置
  const narrow = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
    const on = element.clientWidth > 0 && element.clientWidth < NARROW_PX;
    if (element.classList.contains('kl-narrow') === on) return;
    element.classList.toggle('kl-narrow', on);
    if (on) title.after(flags); else title.append(flags);
    if (outside.parentElement) flags.before(outside);
  }) : undefined;
  narrow?.observe(element);
  const note = el('div', 'kl-note');
  // 連結圖示（兩個環扣在一起）：週期列的左邊
  const link = el('button', 'kl-link', element) as HTMLButtonElement;
  link.type = 'button';
  link.hidden = true;
  link.setAttribute('aria-label', '同步這幾張 K 線');
  link.title = '同步：一起縮放、拖動日期，十字線停在同一天，週期一起換';
  link.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1.2 1.2"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1.2-1.2"/></svg>';
  const widgets = context.widgets('instrumentActions', actions);
  const noteActionWidgets = context.widgets('instrumentNoteAction', noteAction);
  // 備註那一行的左邊再留一塊給「這一檔持有多少」（instrumentHolding）
  const holdingWidgets = context.widgets('instrumentHolding', el('div', 'kl-holding', note));
  const noteWidgets = context.widgets('instrumentNote', note);

  let current: InstrumentId | undefined;
  let unwatch = () => {};
  let frame = 0;
  let pendingPerf = false;

  /** 字一樣就不寫（每筆成交都會叫 render，寫了就要重排版面）。 */
  const put = (e: HTMLElement, text: string) => { if (e.textContent !== text) e.textContent = text; };
  const lastSession = createLastSession(context.data, () => schedule());
  /** 價格、漲跌點數（三角形標方向：CSS 的 data-dir，後面只寫數字、不寫 +／−）、幅度，照漲跌上色。 */
  const paint = (price: HTMLElement, diffAt: HTMLElement, pctAt: HTMLElement, line: { price: number | undefined; change: Change | undefined }, d: number) => {
    const c = line.change;
    put(price, line.price === undefined ? '—' : formatPrice(line.price, d));
    put(diffAt, c ? formatPrice(Math.abs(c.diff), d) : '');
    diffAt.dataset.dir = c?.direction ?? '';
    put(pctAt, c ? formatPct(c.pct) : '');
    for (const e of [price, diffAt, pctAt]) { e.classList.toggle('up', c?.direction === 'up'); e.classList.toggle('down', c?.direction === 'down'); }
  };
  const render = () => {
    const startedAt = performance.now();
    frame = 0;
    const id = current;
    if (!id) return;
    const q = context.data.quote(id);
    const d = q?.priceDecimals ?? 2;
    put(name, titleName(id, q, context.data.info(id)));
    if (!name.disabled) { name.setAttribute('aria-label', `換股：${name.textContent ?? ''}`); name.title = name.textContent ?? ''; }
    put(code, sideName(id, context.data.info(id)));
    const prices = stockPrices(q, lastSession.of(q));
    last.dataset.value = prices.main.price === undefined ? '' : String(prices.main.price);
    paint(last, diff, pct, prices.main, d);
    put(closed, prices.closed);
    const extended = prices.outside !== undefined || prices.closed !== '';
    if (extended !== (outside.parentElement !== null)) { if (extended) flags.before(outside); else outside.remove(); }
    put(outsideLabel, prices.outside?.label ?? '');
    // 沒有的時候也重畫：換股之後不留著上一檔的漲跌
    paint(outsideLast, outsideDiff, outsidePct, prices.outside ?? { price: undefined, change: undefined }, d);
    if (!prices.outside) put(outsideLast, '');
    element.classList.toggle('stale', q !== undefined && !q.live);
    const notes: string[] = [];
    if (q?.trial) notes.push('試撮');
    if (q?.fromSnapshot && q.ts !== undefined) notes.push(`快照 ${formatClock(q.ts, id)}`);
    if (q && !q.live) notes.push('資料不是即時的');
    put(flags, notes.join('・'));
    if (flags.title !== flags.textContent) flags.title = flags.textContent ?? '';
    if (pendingPerf && q?.last !== undefined) {
      pendingPerf = false;
      context.perf.priceWritten(id, q.ts, startedAt);
    }
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(render); };

  return {
    element,
    title,
    note,
    name,
    link,
    setTools(tools) {
      name.disabled = !tools.pickable;
      name.classList.toggle('pickable', tools.pickable);
      if (tools.pickable) { name.setAttribute('aria-label', `換股：${name.textContent ?? ''}`); name.title = name.textContent ?? ''; } else { name.removeAttribute('aria-label'); name.removeAttribute('title'); }
      fixedMark.hidden = !tools.fixed;
      link.hidden = tools.link === undefined;
      link.setAttribute('aria-pressed', String(tools.link === true));
    },
    setInstrument(id) {
      if (id === current) return;
      current = id;
      widgets.setInstrument(id);
      noteActionWidgets.setInstrument(id);
      noteWidgets.setInstrument(id);
      holdingWidgets.setInstrument(id);
      unwatch();
      // 資料中心本來就在畫面更新時才通知（和報價面板一樣直接寫）
      unwatch = context.data.watch([id], () => render());
      pendingPerf = true;
      schedule();
    },
    dispose() {
      narrow?.disconnect();
      widgets.dispose();
      noteActionWidgets.dispose();
      noteWidgets.dispose();
      holdingWidgets.dispose();
      lastSession.dispose();
      unwatch();
      cancelAnimationFrame(frame);
    },
  };
}
