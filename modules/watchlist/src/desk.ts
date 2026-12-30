// 電腦、iPad 自選股的表頭與每一列（docs/tasks/desktop-layout.md 第 3 段、docs/plans/ui-design.md〈電腦版（談定的樣子）〉自選股，草稿 P07）：
// - 欄位照 P07：最左今天的 K 棒、股名（不放代號）、成交、幅度；股名和成交之間不留大空白。
// - 走勢簡圖、漲跌、成交量是這個模組的設定（desk-prefs.ts），電腦版預設不顯示；顯示哪幾欄寫在面板的 class，這裡每一列都建好。
// - 點欄位名稱排序（sort.ts，和手機同一套）；正在排序的那一欄欄名換成重點色、旁邊一個小三角形。
// - 跳價：成交價底下一條紅或綠的細線（和手機一樣，不閃整格）；有等待中的到價提醒，股名旁邊一個小鈴鐺；有備註，一個小記號。
// - 橫式（每檔一欄、左右捲動）用的是同一份表格，由樣式把每一列轉成一欄（style.css 的 .wl-h），不另外建一份。
// 欄的順序固定（名稱、走勢、成交、漲跌、幅度、量），編輯時的把手與 × 由 index.ts 接在後面。
// 這個檔在 Node 也要載得了：最上層不碰 DOM。
import { formatChange, formatPct, formatPrice, formatQuoteVolume, quoteChange } from '@istock/sdk';
import type { Bar, InstrumentId, Quote } from '@istock/sdk';
import { snapText } from './live.ts';
import { isReference, lastText } from './price-cell.ts';
import { noteMark } from './note.ts';
import { createRowMini } from './mini.ts';
import type { MiniSize, RowMini } from './mini.ts';
import type { SortKey, SortState } from './sort.ts';

/** 電腦一列 28 px（草稿 P07）：K 棒那一格 9 寬，上下各留 4 px；和手機一樣每一列同一把 ±10% 的尺，昨收是橫過那一格的虛線（草稿 P10）。 */
export const DESK_MINI: MiniSize = { h: 27, pad: 4, candleW: 9, wickX: 4.5, bodyX: 2, bodyW: 5, tick: [0, 9], fixed: 10 };
/** 走勢簡圖那一格的寬度（打開時）。 */
export const DESK_SPARK_W = 64;

export interface DeskRow {
  id: InstrumentId;
  tr: HTMLTableRowElement;
  name: HTMLElement;
  bell: HTMLElement;
  note: HTMLElement;
  /** 「試撮」小標籤（最後一筆是試撮時才出現）。 */
  trial: HTMLElement;
  /** 美股的列名稱下面那一行小字：代號，與「夜盤」「盤前」「盤後」「休市」；其他市場的列沒有。 */
  sub?: { code: HTMLElement; hours: HTMLElement };
  lastCell: HTMLTableCellElement;
  /** 成交價的字（跳價的細線畫在它底下）。 */
  last: HTMLElement;
  diff: HTMLTableCellElement;
  pct: HTMLTableCellElement;
  volume: HTMLTableCellElement;
  mini: RowMini;
}

const COLUMNS: { key: SortKey | null; label: string; cls: string; sortLabel?: string }[] = [
  { key: 'name', label: '股名', cls: 'wl-c-name', sortLabel: '股名' },
  { key: null, label: '走勢', cls: 'wl-c-spark' },
  { key: 'last', label: '成交', cls: 'wl-c-last num' },
  { key: 'diff', label: '漲跌', cls: 'wl-c-diff num' },
  { key: 'pct', label: '幅度', cls: 'wl-c-pct num' },
  { key: 'volume', label: '量', cls: 'wl-c-vol num', sortLabel: '成交量' },
];

const NS = 'http://www.w3.org/2000/svg';
const triangle = () => {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'wl-sort-mark');
  svg.setAttribute('viewBox', '0 0 10 10');
  svg.setAttribute('aria-hidden', 'true');
  svg.append(document.createElementNS(NS, 'path'));
  return svg;
};

export interface DeskHead {
  readonly row: HTMLTableRowElement;
  setSort(state: SortState): void;
}

/** 表頭：labels 是換掉的欄名（比較寬的一塊「量」寫成「總量」）。可以排序的欄是按鈕；最後兩格是編輯時的把手與 ×。 */
export function deskHead(onSort: (key: SortKey) => void, labels: Partial<Record<SortKey, string>> = {}): DeskHead {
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
      b.append(labels[c.key] ?? c.label, triangle());
      const key = c.key;
      b.addEventListener('click', () => onSort(key));
      buttons.set(key, b);
      th.append(b);
    } else th.textContent = c.label;
    tr.append(th);
  }
  tr.insertAdjacentHTML('beforeend', '<th class="wl-edit-cell"><span class="wl-sr">排序</span></th><th class="wl-edit-cell wl-move-cell"><span class="wl-sr">往前、往後移</span></th><th class="wl-edit-cell"><span class="wl-sr">移除</span></th>');
  const setSort = (state: SortState) => {
    for (const c of COLUMNS) {
      if (!c.key) continue;
      const b = buttons.get(c.key)!;
      const on = state?.key === c.key;
      b.classList.toggle('on', on);
      b.dataset.dir = on ? state.dir : '';
      b.querySelector('path')!.setAttribute('d', on && state.dir === 'asc' ? 'M5 1.4L9.2 8.6H0.8z' : 'M5 8.6L0.8 1.4H9.2z');
      const what = c.sortLabel ?? c.label;
      b.setAttribute('aria-label', on ? `${what}，${state.dir === 'desc' ? '由大到小' : '由小到大'}；再點一下${state.dir === 'desc' ? '由小到大' : '回到原本的順序'}` : `照${what}排序`);
    }
  };
  setSort(undefined);
  return { row: tr, setSort };
}

/** 一列（不含編輯時的把手與 ×，index.ts 接在後面）。 */
export function deskRow(id: InstrumentId, intraday: (id: InstrumentId) => Promise<Bar[]>): DeskRow {
  const tr = document.createElement('tr');
  tr.dataset.instrument = id;
  const cell = (cls: string) => { const td = document.createElement('td'); td.className = cls; tr.append(td); return td; };
  const mini = createRowMini(id, intraday, DESK_MINI);
  // 名稱那一格保留 wl-name（點這一格切換個股、右鍵設提醒）
  const nameCell = cell('wl-c-name wl-name');
  const name = document.createElement('span');
  name.className = 'wl-name-text';
  const bell = document.createElement('span');
  bell.className = 'wl-bell';
  bell.hidden = true;
  bell.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z"/><path d="M10 21a2 2 0 0 0 4 0" class="wl-bell-clapper"/></svg>';
  bell.setAttribute('role', 'img');
  bell.setAttribute('aria-label', '有等待中的到價提醒');
  const note = noteMark();
  // 最後一筆是試撮時股名後面一個「試撮」小標籤（和手機一樣）
  const trial = document.createElement('span');
  trial.className = 'wl-trial';
  trial.hidden = true;
  trial.textContent = '試撮';
  const line = document.createElement('span');
  line.className = 'wl-name-line';
  line.append(name, trial, note, bell);
  nameCell.append(mini.candle, line);
  cell('wl-c-spark').append(mini.spark);
  const lastCell = cell('wl-c-last num wl-last');
  const last = document.createElement('span');
  last.className = 'wl-price';
  lastCell.append(last);
  const diff = cell('wl-c-diff num');
  const pct = cell('wl-c-pct num');
  const volume = cell('wl-c-vol num');
  return { id, tr, name, bell, note, trial, lastCell, last, diff, pct, volume, mini };
}

const setText = (el: HTMLElement, text: string) => { if (el.textContent !== text) el.textContent = text; };
const setData = (el: HTMLElement, key: string, value: string) => { if (el.dataset[key] !== value) el.dataset[key] = value; };

/** 把報價寫進一列（roomy：比較寬的一塊，漲跌用三角形標方向、後面只寫數字，草稿 P08；字、漲跌色、漲跌停的底色、快照的小字）；named：要多一行寫代號的（美股），名稱與代號；圖交給 mini（最多一秒畫一次）。 */
export function updateDeskRow(row: DeskRow, q: Quote | undefined, hasAlert: boolean, symbol: string, roomy = false, named?: { name: string; code: string }): void {
  const decimals = q?.priceDecimals ?? 2;
  const c = quoteChange(q);
  // 名稱：商品清單比自選股晚到時，列先建好、名稱之後才有
  // 報價還沒到（沒有名稱）時先寫代號：電腦版不放代號欄，不寫就認不出是哪一檔（第 3 段第 1 輪查核 S8）
  setText(row.name, named?.name || q?.name || symbol);
  // 美股才加這一行：台股、台指期的列和以前一樣
  if (named) {
    if (!row.sub) {
      const span = (cls: string) => { const e = document.createElement('span'); e.className = cls; return e; };
      row.sub = { code: span('wl-side'), hours: span('wl-hours') };
      const box = span('wl-sub');
      box.append(row.sub.code, row.sub.hours);
      row.bell.after(box);
      row.tr.classList.add('wl-two');
    }
    setText(row.sub.code, named.code);
    setText(row.sub.hours, q?.outside?.now ?? '');
    // 名稱太長會省略，滑鼠停著看得到整個
    if (row.name.title !== named.name) row.name.title = named.name;
  }
  setText(row.last, lastText(q));
  row.lastCell.classList.toggle('ref', isReference(q));
  // 數值也寫在格子上：測試與其他讀格子的程式照舊讀 td 的 data-value
  const value = q?.last === undefined ? '' : String(q.last);
  setData(row.last, 'value', value);
  setData(row.lastCell, 'value', value);
  setText(row.diff, !c ? '—' : roomy ? formatPrice(Math.abs(c.diff), decimals) : formatChange(c.diff, decimals));
  if (roomy) setData(row.diff, 'dir', c?.direction ?? '');
  setText(row.pct, c ? formatPct(c.pct) : '—');
  // 指數寫成交金額（億，大盤指數第 3 段）；格子上的數值照寫的那一種
  setText(row.volume, formatQuoteVolume(q));
  const amount = q?.index ? q.turnover : q?.volume;
  setData(row.volume, 'value', amount === undefined ? '' : String(amount));
  const dir = c?.direction ?? 'flat';
  for (const el of [row.lastCell, row.diff, row.pct]) { el.classList.toggle('up', dir === 'up'); el.classList.toggle('down', dir === 'down'); el.classList.toggle('flat', dir === 'flat'); }
  row.tr.classList.toggle('stale', q !== undefined && !q.live);
  setData(row.tr, 'limit', q?.limit ?? '');
  setData(row.tr, 'from', q?.fromSnapshot === false ? 'live' : 'snapshot');
  // 伺服器沒拿到即時名額的：成交價前面一個小字「快照 10:30」（自選股第 2 段）
  setData(row.lastCell, 'snap', snapText(q));
  setData(row.tr, 'realtime', q?.realtime === undefined ? '' : String(q.realtime));
  if (row.bell.hidden === hasAlert) row.bell.hidden = !hasAlert;
  if (row.trial.hidden === (q?.trial === true)) row.trial.hidden = q?.trial !== true;
  row.mini.update(q);
}
