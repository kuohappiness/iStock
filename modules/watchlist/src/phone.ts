// 手機自選股的表頭與每一列（docs/plans/ui-design.md〈手機版（談定的樣子）〉自選股頁，草稿 P04）：
// - 四欄：股名／代號（最左邊今天的 K 棒）、成交價、幅度、走勢簡圖（最右邊）；欄位區往左滑才出現漲跌、成交量，股名那一欄固定不動。
// - 點欄位名稱排序（sort.ts）：正在排序的那一欄欄名換成重點色、旁邊一個實心小三角形。
// - 跳價：成交價底下閃一條紅或綠的細線、走勢簡圖的圓點外加光環，過一下就消失（index.ts 管時間）。
// - 漲停、跌停：成交價那一格整格填滿漲停（紅）、跌停（綠）的底色，字反白；幅度只寫數字，不寫「漲停」。
// - 最後一筆是試撮（開盤、收盤前的集合競價，或盤中暫緩撮合）：代號旁邊一個「試撮」小標籤，價格還不是真的成交。
// - 整頁同一種字型：數字用一般字型（系統字）的等寬數字，不用等寬字型（0 不帶點、比較好讀）；成交價、幅度不加粗（使用者 2026-12-14）。
// - 這一檔有等待中的到價提醒：代號旁邊一個重點色的小鈴鐺。
// - 這一檔有備註（docs/tasks/watchlist-editing.md 第 4 段）：股名旁邊一個小記號（note.ts），全文在個股頁的標題下面。
// 這個檔在 Node 也要載得了：最上層不碰 DOM。
import { formatChange, formatPct, formatPrice, formatQuoteVolume, quoteChange } from '@istock/sdk';
import type { Bar, InstrumentId, Quote } from '@istock/sdk';
import { snapText } from './live.ts';
import { isReference, lastText } from './price-cell.ts';
import { noteMark } from './note.ts';
import { createRowMini } from './mini.ts';
import type { RowMini } from './mini.ts';
import type { SortKey, SortState } from './sort.ts';

/**
 * 固定的幾欄的寬度（像素，草稿 P04 的 390 寬）：股名（含 K 棒）、成交、幅度、最右邊留的空；走勢簡圖拿剩下的。
 * 成交放得下 5 位數加兩位小數（加權指數 23456.78，大盤指數第 2 段），多的 10 px 從股名那一欄拿（四個字的股名照樣放得下）。
 */
export const NAME_W = 120;
export const LAST_W = 96;
export const PCT_W = 84;
const GAP_W = 6;
const END_W = 12;
/** 💡 走勢簡圖最窄（畫面很窄時）。 */
const SPARK_MIN = 56;

/** 畫面寬度 → 走勢簡圖的寬度。 */
export const sparkWidth = (viewWidth: number): number => Math.max(SPARK_MIN, Math.floor(viewWidth - NAME_W - GAP_W - LAST_W - PCT_W - END_W));

export interface PhoneRow {
  id: InstrumentId;
  tr: HTMLTableRowElement;
  name: HTMLElement;
  /** 代號的字（商品清單晚到時 updatePhoneRow 改成清單的 symbol，例如 IX0001 → TAIEX；第 3 輪 M1）。 */
  code: Text;
  bell: HTMLElement;
  /** 備註的小記號（note.ts 的 setNoteMark 更新）。 */
  note: HTMLElement;
  /** 「試撮」小標籤。 */
  trial: HTMLElement;
  lastCell: HTMLTableCellElement;
  /** 成交價的字（跳價的細線畫在它底下）。 */
  last: HTMLElement;
  pct: HTMLTableCellElement;
  diff: HTMLTableCellElement;
  volume: HTMLTableCellElement;
  mini: RowMini;
}

const COLUMNS: { key: SortKey | null; label: string; cls: string; sortLabel?: string }[] = [
  { key: 'symbol', label: '股名', cls: 'wl-c-name', sortLabel: '代號' },
  { key: 'last', label: '成交', cls: 'wl-c-last num' },
  { key: 'pct', label: '幅度', cls: 'wl-c-pct num' },
  // 走勢簡圖放在最右邊（使用者 2026-12-14）
  { key: null, label: '走勢', cls: 'wl-c-spark' },
  { key: 'diff', label: '漲跌', cls: 'wl-c-diff num wl-c-more' },
  { key: 'volume', label: '量', cls: 'wl-c-vol num wl-c-more', sortLabel: '成交量' },
];

const NS = 'http://www.w3.org/2000/svg';
const triangle = () => {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'wl-sort-mark');
  svg.setAttribute('viewBox', '0 0 10 10');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(NS, 'path');
  svg.append(path);
  return svg;
};

export interface PhoneHead {
  readonly row: HTMLTableRowElement;
  setSort(state: SortState): void;
}

/** 表頭：可以排序的欄是按鈕。第一格與最後一格是編輯時的勾選與把手。 */
export function phoneHead(onSort: (key: SortKey) => void): PhoneHead {
  const tr = document.createElement('tr');
  const buttons = new Map<SortKey, HTMLButtonElement>();
  for (const c of COLUMNS) {
    const th = document.createElement('th');
    th.className = c.cls;
    if (c.key) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'wl-sort';
      b.dataset.sort = c.key;
      b.append(c.label, triangle());
      const key = c.key;
      b.addEventListener('click', () => onSort(key));
      buttons.set(key, b);
      th.append(b);
    } else th.textContent = c.label;
    tr.append(th);
  }
  // 編輯時：最左邊的勾選圈、最右邊的拖曳把手（沒有 ×；docs/tasks/watchlist-editing.md 第 1 段第 1 點）
  tr.insertAdjacentHTML('afterbegin', '<th class="wl-edit-cell wl-check-cell"><span class="wl-sr">選取</span></th>');
  tr.insertAdjacentHTML('beforeend', '<th class="wl-edit-cell"><span class="wl-sr">排序</span></th>');
  const setSort = (state: SortState) => {
    for (const c of COLUMNS) {
      if (!c.key) continue;
      const b = buttons.get(c.key)!;
      const on = state?.key === c.key;
      b.classList.toggle('on', on);
      b.dataset.dir = on ? state.dir : '';
      // 三角形：降冪朝下、升冪朝上
      b.querySelector('path')!.setAttribute('d', on && state.dir === 'asc' ? 'M5 1.4L9.2 8.6H0.8z' : 'M5 8.6L0.8 1.4H9.2z');
      const what = c.sortLabel ?? c.label;
      b.setAttribute('aria-label', on ? `${what}，${state.dir === 'desc' ? '由大到小' : '由小到大'}；再點一下${state.dir === 'desc' ? '由小到大' : '回到原本的順序'}` : `照${what}排序`);
    }
  };
  setSort(undefined);
  return { row: tr, setSort };
}

/** 一列（不含編輯時的勾選與把手，index.ts 接在前後）。 */
export function phoneRow(id: InstrumentId, symbol: string, intraday: (id: InstrumentId) => Promise<Bar[]>): PhoneRow {
  const tr = document.createElement('tr');
  tr.dataset.instrument = id;
  const nameCell = document.createElement('td');
  nameCell.className = 'wl-c-name';
  const mini = createRowMini(id, intraday);
  const names = document.createElement('div');
  names.className = 'wl-names';
  const name = document.createElement('div');
  name.className = 'wl-name';
  const code = document.createElement('div');
  code.className = 'wl-code';
  const codeText = document.createTextNode(symbol);
  code.append(codeText);
  const bell = document.createElement('span');
  bell.className = 'wl-bell';
  bell.hidden = true;
  bell.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z"/><path d="M10 21a2 2 0 0 0 4 0" class="wl-bell-clapper"/></svg>';
  bell.setAttribute('role', 'img');
  bell.setAttribute('aria-label', '有等待中的到價提醒');
  const trial = document.createElement('span');
  trial.className = 'wl-trial';
  trial.hidden = true;
  trial.textContent = '試撮';
  code.append(trial, bell);
  // 股名與備註的小記號一行：股名太長時股名自己省略，記號一定看得到
  const nameLine = document.createElement('div');
  nameLine.className = 'wl-name-line';
  const note = noteMark();
  nameLine.append(name, note);
  names.append(nameLine, code);
  nameCell.append(mini.candle, names);
  const sparkCell = document.createElement('td');
  sparkCell.className = 'wl-c-spark';
  sparkCell.append(mini.spark);
  const cell = (cls: string) => { const td = document.createElement('td'); td.className = cls; return td; };
  const lastCell = cell('wl-c-last num');
  const last = document.createElement('span');
  last.className = 'wl-price';
  lastCell.append(last);
  const pct = cell('wl-c-pct num');
  const diff = cell('wl-c-diff num wl-c-more');
  const volume = cell('wl-c-vol num wl-c-more');
  tr.append(nameCell, lastCell, pct, sparkCell, diff, volume);
  return { id, tr, name, code: codeText, bell, note, trial, lastCell, last, pct, diff, volume, mini };
}

const setText = (el: HTMLElement, text: string) => { if (el.textContent !== text) el.textContent = text; };

/**
 * 把報價寫進一列（字、漲跌色、漲跌停時成交價那一格的底色、試撮）；圖交給 mini（最多一秒畫一次）。
 * symbol 是股名下面寫的那一個；side：它是英文短名、不是代號（主要名稱是代號的美股），太長時省略。name 是粗的那個股名。
 */
export function updatePhoneRow(row: PhoneRow, q: Quote | undefined, hasAlert: boolean, symbol: string, side = false, name = q?.name ?? ''): void {
  const decimals = q?.priceDecimals ?? 2;
  const c = quoteChange(q);
  // 指數與期貨：股名下方寫漲跌點數（▲▼ 加點數，照漲跌上色），不寫代號（使用者 2026-12-17）；還沒有成交照樣寫代號
  const points = (q?.index || q?.future) && c ? `${c.direction === 'up' ? '▲' : c.direction === 'down' ? '▼' : ''}${formatPrice(Math.abs(c.diff), decimals)}` : undefined;
  const codeText = points ?? symbol;
  if (row.code.data !== codeText) row.code.data = codeText;
  const codeBox = row.code.parentElement;
  if (codeBox) {
    codeBox.classList.toggle('wl-side', side);
    codeBox.classList.toggle('wl-points', points !== undefined);
    codeBox.classList.toggle('up', points !== undefined && c?.direction === 'up');
    codeBox.classList.toggle('down', points !== undefined && c?.direction === 'down');
  }
  setText(row.name, name);
  setText(row.last, lastText(q));
  row.last.dataset.value = q?.last === undefined ? '' : String(q.last);
  row.lastCell.classList.toggle('ref', isReference(q));
  setText(row.pct, c ? formatPct(c.pct) : '—');
  setText(row.diff, c ? formatChange(c.diff, decimals) : '—');
  // 指數寫成交金額（億，大盤指數第 3 段）
  setText(row.volume, formatQuoteVolume(q));
  const dir = c?.direction ?? 'flat';
  for (const el of [row.lastCell, row.pct, row.diff]) { el.classList.toggle('up', dir === 'up'); el.classList.toggle('down', dir === 'down'); el.classList.toggle('flat', dir === 'flat'); }
  row.tr.classList.toggle('stale', q !== undefined && !q.live);
  if (row.tr.dataset.limit !== (q?.limit ?? '')) row.tr.dataset.limit = q?.limit ?? '';
  row.tr.dataset.from = q?.fromSnapshot === false ? 'live' : 'snapshot';
  // 成交價底下一個小字：有盤外時段的市場寫「夜盤」「盤前」「盤後」「休市」；伺服器沒拿到即時名額的寫「快照 10:30」（自選股第 2 段）
  const snap = [q?.outside?.now, snapText(q)].filter(Boolean).join(' ');
  if (row.lastCell.dataset.snap !== snap) row.lastCell.dataset.snap = snap;
  const realtime = q?.realtime === undefined ? '' : String(q.realtime);
  if (row.tr.dataset.realtime !== realtime) row.tr.dataset.realtime = realtime;
  row.bell.hidden = !hasAlert;
  row.trial.hidden = q?.trial !== true;
  row.mini.update(q);
}

