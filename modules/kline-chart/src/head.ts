// 電腦版 K 線的標題列（docs/tasks/desktop-layout.md 第 4 段第 1、7 點，草稿 P07）：報價面板拿掉之後，這一檔的資訊都在這一行。
// - 左邊：股名、代號（灰）、別的模組交來的小元件（instrumentActions，例如自選股的 ☆）、大字成交價、三角形漲跌點數與漲跌幅、昨收；
//   試撮、快照、不是即時的時候在最後寫一小段字（原本報價面板寫的）。
//   右邊的週期列與「⋯」由 index.ts 接在後面。
// - 下面一整行留給別的模組（instrumentNote，例如自選股的備註）；沒有模組放東西時那一行不佔高度。
// - 這裡只留位置、換股票時告訴小元件，不認得 ☆ 與備註的規則（模組原子化）。
// - 價格寫進畫面在 requestAnimationFrame 的回呼裡，換股後第一次寫好回報效能紀錄（和原本的報價面板一樣，價格延遲才量得到）。
// - 有兩張以上的 K 線時（第 5 段）：股名變成按鈕（旁邊 ▾），點了打開換股清單（pick.ts），挑了就固定看那一檔，股名後面標「固定」；
//   週期列左邊出現連結圖示（打開時幾張同步，sync.ts）。只有一張時兩個都不出現（固定著的那一張股名照樣能點，才改得回來）。
// 手機不用這個：手機個股頁的標題與價格是報價面板（modules/quote）。
import { change, formatClock, formatPrice } from '@istock/sdk';
import type { InstrumentId, PanelContext } from '@istock/sdk';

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
  const refBox = el('span', 'kl-ref', title);
  el('span', 'kl-ref-label', refBox).textContent = '昨收';
  const ref = el('span', 'kl-ref-value num', refBox);
  // 價格不是一般的成交時寫出來（和原本的報價面板一樣）：試撮、用快照（幾點幾分的）、資料不是即時的
  const flags = el('span', 'kl-flags', title);
  const note = el('div', 'kl-note');
  // 連結圖示（兩個環扣在一起）：週期列的左邊
  const link = el('button', 'kl-link', element) as HTMLButtonElement;
  link.type = 'button';
  link.hidden = true;
  link.setAttribute('aria-label', '同步這幾張 K 線');
  link.title = '同步：一起縮放、拖動日期，十字線停在同一天，週期一起換';
  link.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1.2 1.2"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1.2-1.2"/></svg>';
  const widgets = context.widgets('instrumentActions', actions);
  const noteWidgets = context.widgets('instrumentNote', note);

  let current: InstrumentId | undefined;
  let unwatch = () => {};
  let frame = 0;
  let pendingPerf = false;

  /** 字一樣就不寫（每筆成交都會叫 render，寫了就要重排版面）。 */
  const put = (e: HTMLElement, text: string) => { if (e.textContent !== text) e.textContent = text; };
  const render = () => {
    const startedAt = performance.now();
    frame = 0;
    const id = current;
    if (!id) return;
    const q = context.data.quote(id);
    const d = q?.priceDecimals ?? 2;
    put(name, q?.name ?? '');
    if (!name.disabled) { name.setAttribute('aria-label', `換股：${name.textContent ?? ''}`); name.title = name.textContent ?? ''; }
    put(code, id.split(':')[1] ?? id);
    put(last, q?.last === undefined ? '—' : formatPrice(q.last, d));
    last.dataset.value = q?.last === undefined ? '' : String(q.last);
    const c = change(q?.last, q?.referencePrice);
    // 漲跌點數：三角形標方向（CSS 的 data-dir），後面只寫數字（不寫 +／−）
    put(diff, c ? formatPrice(Math.abs(c.diff), d) : '');
    diff.dataset.dir = c?.direction ?? '';
    put(pct, c ? `${c.pct > 0 ? '+' : ''}${c.pct.toFixed(2)}%` : '');
    for (const e of [last, diff, pct]) { e.classList.toggle('up', c?.direction === 'up'); e.classList.toggle('down', c?.direction === 'down'); }
    put(ref, q?.referencePrice === undefined ? '—' : formatPrice(q.referencePrice, d));
    element.classList.toggle('stale', q !== undefined && !q.live);
    const notes: string[] = [];
    if (q?.trial) notes.push('試撮');
    if (q?.fromSnapshot && q.ts !== undefined) notes.push(`快照 ${formatClock(q.ts, id)}`);
    if (q && !q.live) notes.push('資料不是即時的');
    put(flags, notes.join('・'));
    if (pendingPerf && q?.last !== undefined) {
      pendingPerf = false;
      context.perf.priceWritten(id, q.ts, startedAt);
    }
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(render); };

  return {
    element,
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
      noteWidgets.setInstrument(id);
      unwatch();
      // 資料中心本來就在畫面更新時才通知（和報價面板一樣直接寫）
      unwatch = context.data.watch([id], () => render());
      pendingPerf = true;
      schedule();
    },
    dispose() {
      widgets.dispose();
      noteWidgets.dispose();
      unwatch();
      cancelAnimationFrame(frame);
    },
  };
}
