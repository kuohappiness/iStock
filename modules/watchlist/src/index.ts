// 自選股面板（docs/tasks/skeleton.md 5a 第 3 點）：群組切換；每一列是代號、名稱、成交價、漲跌、漲跌幅、量；變動時輕微閃色；
// 上下鍵或點一下，切換同一個連動群組的個股。滑鼠停在某一列、或用方向鍵移到某一列 💡 100 毫秒後預先載入（下一列）。
// 畫面由這裡直接改（每個畫面最多一次，資料中心通知有變的那幾檔），不經過框架的狀態（D-004 第 3 點）。
// 這個檔在 Node 也要載得了（說明書的檢查）：最上層不碰 DOM，DOM 都在 createWatchlist 裡。
import { change, formatChange, formatLots, formatPct, formatPrice } from '@istock/sdk';
import type { InstrumentId, Panel, PanelContext, PanelFactory } from '@istock/sdk';

/** 💡 停住多久才預先載入。 */
export const PRELOAD_DELAY_MS = 100;

interface Row {
  id: InstrumentId;
  tr: HTMLTableRowElement;
  name: HTMLTableCellElement;
  last: HTMLTableCellElement;
  diff: HTMLTableCellElement;
  pct: HTMLTableCellElement;
  volume: HTMLTableCellElement;
  lastValue: number | undefined;
  /** 閃色輪到哪一組（見 update）。 */
  flip: boolean;
}

const FLASH = ['flash-up-0', 'flash-up-1', 'flash-down-0', 'flash-down-1'];
/** 字或屬性沒變就不寫：寫一樣的字也算改了畫面，瀏覽器要重新算樣式與排版。 */
const setText = (el: HTMLElement, text: string) => { if (el.textContent !== text) el.textContent = text; };
const setData = (el: HTMLElement, key: string, value: string) => { if (el.dataset[key] !== value) el.dataset[key] = value; };

const createWatchlist: PanelFactory<HTMLElement> = (context: PanelContext<HTMLElement>): Panel => {
  const root = context.element;
  root.classList.add('wl');
  const head = document.createElement('div');
  head.className = 'wl-head';
  const tabs = document.createElement('div');
  tabs.className = 'wl-tabs';
  tabs.setAttribute('role', 'tablist');
  const form = document.createElement('form');
  form.className = 'wl-add';
  const input = document.createElement('input');
  input.placeholder = '代號';
  input.setAttribute('aria-label', '加入自選股的代號');
  input.autocomplete = 'off';
  const addButton = document.createElement('button');
  addButton.type = 'submit';
  addButton.textContent = '加入';
  const note = document.createElement('span');
  note.className = 'wl-note';
  note.setAttribute('role', 'status');
  form.append(input, addButton, note);
  head.append(tabs, form);
  const scroller = document.createElement('div');
  scroller.className = 'wl-scroll';
  scroller.tabIndex = 0;
  scroller.dataset.keys = '1';
  scroller.setAttribute('aria-label', '自選股（上下鍵切換）');
  const table = document.createElement('table');
  table.className = 'wl-table';
  table.innerHTML = '<thead><tr><th>代號</th><th>名稱</th><th class="num">成交</th><th class="num">漲跌</th><th class="num">幅度</th><th class="num">量</th></tr></thead>';
  const body = document.createElement('tbody');
  table.append(body);
  const empty = document.createElement('p');
  empty.className = 'wl-empty';
  empty.textContent = '還沒有自選股：在上面輸入代號加入。';
  scroller.append(table, empty);
  root.append(head, scroller);

  let groupId: string | undefined;
  let rows: Row[] = [];
  let selected: InstrumentId | undefined;
  let unwatch = () => {};
  let preloadTimer: ReturnType<typeof setTimeout> | undefined;
  let lastDirection = 1;

  const renderTabs = () => {
    const groups = context.watchlist.groups();
    if (!groups.some((g) => g.id === groupId)) groupId = context.watchlist.current() ?? groups[0]?.id;
    tabs.replaceChildren(...groups.map((g) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(g.id === groupId));
      b.textContent = g.name;
      b.addEventListener('click', () => { groupId = g.id; context.watchlist.setCurrent(g.id); renderTabs(); renderRows(); });
      return b;
    }));
  };

  const update = (row: Row, flash: boolean) => {
    const q = context.data.quote(row.id);
    const decimals = q?.priceDecimals ?? 2;
    const c = change(q?.last, q?.referencePrice);
    // 名稱：商品清單比自選股晚到時（開 App 時連不上、之後才連上），列先建好、名稱之後才有（第三輪審查 R3-M1）
    setText(row.name, q?.name ?? '');
    setText(row.last, q?.last === undefined ? '—' : formatPrice(q.last, decimals));
    setData(row.last, 'value', q?.last === undefined ? '' : String(q.last));
    setText(row.diff, c ? formatChange(c.diff, decimals) : '—');
    setText(row.pct, c ? formatPct(c.pct) : '—');
    setText(row.volume, formatLots(q?.volume));
    setData(row.volume, 'value', q?.volume === undefined ? '' : String(q.volume));
    const dir = c?.direction ?? 'flat';
    for (const cell of [row.last, row.diff, row.pct]) { cell.classList.toggle('up', dir === 'up'); cell.classList.toggle('down', dir === 'down'); cell.classList.toggle('flat', dir === 'flat'); }
    row.tr.classList.toggle('stale', q !== undefined && !q.live);
    setData(row.tr, 'from', q?.fromSnapshot === false ? 'live' : 'snapshot');
    if (flash && q?.last !== undefined && row.lastValue !== undefined && q.last !== row.lastValue) {
      // 重新開始動畫：兩組一樣的動畫輪流用（換了動畫名稱就重新開始）。不用「拿掉再讀 offsetWidth」：每一列都逼瀏覽器馬上排版，
      // 壓力情境、CPU 降速 4 倍時佔了五分之一的時間（第 5 段的量測）。
      row.flip = !row.flip;
      const cls = `${q.last > row.lastValue ? 'flash-up' : 'flash-down'}-${row.flip ? 1 : 0}`;
      row.tr.classList.remove(...FLASH);
      row.tr.classList.add(cls);
    }
    row.lastValue = q?.last;
  };

  const renderRows = () => {
    unwatch();
    const group = context.watchlist.groups().find((g) => g.id === groupId);
    const ids = group ? [...group.items] : [];
    rows = ids.map((id) => {
      const tr = document.createElement('tr');
      tr.dataset.instrument = id;
      const cell = (cls = '') => { const td = document.createElement('td'); td.className = cls; tr.append(td); return td; };
      const q = context.data.quote(id);
      cell('wl-symbol').textContent = id.split(':')[1] ?? id;
      const name = cell('wl-name');
      name.textContent = q?.name ?? '';
      const row: Row = { id, tr, name, last: cell('num'), diff: cell('num'), pct: cell('num'), volume: cell('num'), lastValue: undefined, flip: false };
      tr.addEventListener('pointerup', (e) => { if (e.button === 0) choose(id, { timeStamp: e.timeStamp, kind: 'pointer', repeat: false }); });
      tr.addEventListener('pointerenter', () => schedulePreload(id));
      tr.addEventListener('pointerleave', () => clearTimeout(preloadTimer));
      update(row, false);
      return row;
    });
    body.replaceChildren(...rows.map((r) => r.tr));
    empty.hidden = rows.length > 0;
    highlight();
    const byId = new Map(rows.map((r) => [r.id, r]));
    unwatch = context.data.watch(ids, (changed) => { for (const id of changed) { const r = byId.get(id); if (r) update(r, true); } });
  };

  const highlight = () => {
    for (const r of rows) {
      const on = r.id === selected;
      r.tr.classList.toggle('selected', on);
      if (on) r.tr.setAttribute('aria-selected', 'true'); else r.tr.removeAttribute('aria-selected');
    }
    // 只捲自選股自己的捲軸（上下）：用 scrollIntoView 的話，外面能左右捲的版面（手機的單欄）也會被捲回自選股這一頁。
    const tr = rows.find((r) => r.id === selected)?.tr;
    if (tr) {
      const top = tr.offsetTop - (table.tHead?.offsetHeight ?? 0);
      const bottom = tr.offsetTop + tr.offsetHeight;
      if (top < scroller.scrollTop) scroller.scrollTop = top;
      else if (bottom > scroller.scrollTop + scroller.clientHeight) scroller.scrollTop = bottom - scroller.clientHeight;
    }
  };

  const schedulePreload = (id: InstrumentId) => {
    clearTimeout(preloadTimer);
    preloadTimer = setTimeout(() => context.preload(id), PRELOAD_DELAY_MS);
  };

  const choose = (id: InstrumentId, input: { timeStamp: number; kind: 'key' | 'pointer'; repeat: boolean }) => {
    context.select(id, input);
    // 方向鍵：停在這一列 100 毫秒後，先抓同一個方向的下一列。
    if (input.kind === 'key') {
      const i = rows.findIndex((r) => r.id === id);
      const next = rows[(i + lastDirection + rows.length) % rows.length];
      if (next) schedulePreload(next.id);
    }
  };

  scroller.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    if (!rows.length) return;
    lastDirection = e.key === 'ArrowDown' ? 1 : -1;
    const i = rows.findIndex((r) => r.id === selected);
    const next = rows[i < 0 ? 0 : (i + lastDirection + rows.length) % rows.length]!;
    choose(next.id, { timeStamp: e.timeStamp, kind: 'key', repeat: e.repeat });
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    // 一次可以貼好幾檔（空白、逗號或頓號分開），照順序一檔一檔加；沒加進去的留在輸入框裡。
    const codes = input.value.split(/[\s,，、]+/).filter(Boolean);
    if (!codes.length) return;
    addButton.disabled = true;
    note.textContent = '';
    void (async () => {
      const failed: string[] = [];
      let reason: string | undefined;
      for (const code of codes) {
        const r = await context.watchlist.add(groupId, code);
        if (r.ok) continue;
        failed.push(code);
        reason ??= r.reason === 'tooManyItems' ? '這個群組滿了' : r.reason === 'badInstrument' ? '找不到這個代號' : r.reason === 'duplicate' ? '已經在這個群組裡' : (r.reason ?? '沒有加進去');
      }
      addButton.disabled = false;
      input.value = failed.join(' ');
      if (reason) note.textContent = failed.length > 1 ? `${reason}（${failed.length} 檔沒加進去）` : reason;
    })();
  });

  const offWatchlist = context.watchlist.onChange(() => { renderTabs(); renderRows(); });
  renderTabs();
  renderRows();

  return {
    setInstrument(id) {
      selected = id;
      highlight();
    },
    dispose() {
      unwatch();
      offWatchlist();
      clearTimeout(preloadTimer);
      root.replaceChildren();
    },
  };
};

export const panels = { watchlist: createWatchlist };
