// 分價面板（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁的下層「分價」）：今天每個成交價各成交了幾張。
// - 一價一列，由高到低：價格（照和昨收比的漲跌上色）、一條長短代表張數的橫條、張數；最上面「價格｜張數」那一行固定不捲走。
// - 現在的成交價那一列用重點色底標出來；打開、換股票時捲到那一列附近。
// - 💡 資料先用今天的 1 分 K 估（profile.ts）：最上面那一行寫「估」，滑鼠停上去或讀螢幕看得到說明。
// 資料：開這一檔時拿今天的 1 分 K（DeviceData.intraday），之後接 1 分 K 的推播；最多 0.5 秒重畫一次。
// 疊在分頁裡沒選到時（電腦版預設和自選股疊在一起）先不拿，第一次看得到才拿：不讓藏著的分頁多發請求。
import { change, formatLots, formatPrice, volumeUnit } from '@istock/sdk';
import type { Bar, InstrumentId, Panel, PanelContext, PanelFactory } from '@istock/sdk';
import { addMinute, mergeMinutes, nearestRow, profile } from './profile.ts';

/** 💡 最多多久重畫一次（毫秒）。 */
const REDRAW_MS = 500;

const createPriceVolume: PanelFactory<HTMLElement> = (context: PanelContext<HTMLElement>): Panel => {
  const root = context.element;
  root.classList.add('pv-panel');
  const el = (tag: string, cls: string, parent: HTMLElement) => { const e = document.createElement(tag); e.className = cls; parent.append(e); return e; };
  const head = el('div', 'pvp-head', root);
  el('span', 'pvp-h-price', head).textContent = '價格';
  const note = el('span', 'pvp-h-note', head);
  note.textContent = '估';
  note.title = '用每分鐘的收盤價估的：那一分鐘的量都算在收盤價上';
  note.setAttribute('aria-label', note.title);
  const volumeHead = el('span', 'pvp-h-vol', head);
  volumeHead.textContent = '張數';
  // 沒有成交時的那一句放在清單上面（清單撐滿剩下的高度，放下面會貼在最底）
  const empty = el('div', 'pvp-empty', root);
  const list = el('div', 'pvp-rows', root);
  list.setAttribute('role', 'list');
  empty.textContent = '還沒有今天的成交';
  empty.hidden = true;

  let current: InstrumentId | undefined;
  let minutes = new Map<number, Bar>();
  let day: string | undefined;
  let token = 0;
  let loaded = false;
  /** 換了股票、剛打開：畫好之後捲到現價那一列。 */
  let scrollToCurrent = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastDraw = 0;
  let unwatch = () => {};
  let offBar = () => {};

  const draw = () => {
    timer = undefined;
    lastDraw = performance.now();
    const id = current;
    if (!id) return;
    const q = context.data.quote(id);
    const info = context.data.info(id);
    const d = info?.priceDecimals ?? 2;
    const unit = volumeUnit(info);
    volumeHead.textContent = `${unit.name}數`;
    const rows = profile(minutes.values());
    const at = nearestRow(rows, q?.last);
    const max = Math.max(1, ...rows.map((r) => r.volume));
    empty.hidden = rows.length > 0 || !loaded;
    while (list.childElementCount < rows.length) {
      const row = el('div', 'pvp-row', list);
      row.setAttribute('role', 'listitem');
      el('span', 'pvp-price num', row);
      el('span', 'pvp-bar', row);
      el('span', 'pvp-vol num', row);
    }
    while (list.childElementCount > rows.length) list.lastElementChild!.remove();
    rows.forEach((r, i) => {
      const row = list.children[i] as HTMLElement;
      const [price, bar, vol] = row.children as unknown as [HTMLElement, HTMLElement, HTMLElement];
      const text = formatPrice(r.price, d);
      if (price.textContent !== text) price.textContent = text;
      const dir = change(r.price, q?.referencePrice)?.direction ?? 'flat';
      if (price.dataset.dir !== dir) price.dataset.dir = dir;
      bar.style.width = `${Math.max(2, (r.volume / max) * 100)}%`;
      // 不到一張（零股）的價位寫 <1，不寫 0
      const lots = r.volume > 0 && r.volume < unit.size ? '<1' : formatLots(r.volume, info);
      if (vol.textContent !== lots) vol.textContent = lots;
      row.classList.toggle('cur', i === at);
      row.setAttribute('aria-current', String(i === at));
    });
    root.classList.toggle('stale', q !== undefined && !q.live);
    if (scrollToCurrent && at >= 0 && list.clientHeight > 0) {
      scrollToCurrent = false;
      const row = list.children[at] as HTMLElement;
      list.scrollTop = Math.max(0, row.offsetTop - list.offsetTop - list.clientHeight / 2 + row.offsetHeight / 2);
    }
  };
  const schedule = () => {
    if (timer !== undefined) return;
    timer = setTimeout(() => requestAnimationFrame(draw), Math.max(0, REDRAW_MS - (performance.now() - lastDraw)));
  };

  const onBar = (b: Bar) => {
    if (b.interval !== '1m') return;
    if (day !== undefined && b.tradingDay !== day) minutes = new Map();
    day = b.tradingDay;
    addMinute(minutes, b);
    schedule();
  };
  /** 藏著時要拿的那一檔：看得到再拿。 */
  let pending: InstrumentId | undefined;
  const load = (id: InstrumentId) => {
    loaded = false;
    if (context.tab && !context.tab.visible()) { pending = id; token++; return; }
    pending = undefined;
    const mine = ++token;
    void context.data.intraday(id).then((bars) => {
      if (mine !== token) return;
      // 拿的時候推播已經先到、比拿到的還晚的那幾分鐘留著；其他以拿到的為準（profile.ts mergeMinutes）
      const merged = mergeMinutes(minutes.values(), bars);
      minutes = merged.minutes;
      day = merged.day ?? day;
      loaded = true;
      schedule();
    }, () => { if (mine === token) { loaded = true; schedule(); } });
  };
  // 藏著（別的分頁）時不量高度：再顯示時捲到現價那一列
  const shown = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { if (list.clientHeight > 0 && scrollToCurrent) schedule(); }) : undefined;
  shown?.observe(list);
  const offStale = context.data.onStale((_scope, touches, clear) => {
    if (!current || !touches(current)) return;
    if (clear) { minutes = new Map(); day = undefined; schedule(); }
    load(current);
  });
  const offTab = context.tab?.onVisibility((shown) => { if (shown && pending) load(pending); }) ?? (() => {});

  return {
    setInstrument(id) {
      if (id === current) return;
      current = id;
      minutes = new Map();
      day = undefined;
      scrollToCurrent = true;
      list.replaceChildren();
      unwatch();
      offBar();
      unwatch = context.data.watch([id], schedule);
      offBar = context.data.onBar(id, onBar);
      load(id);
      schedule();
    },
    dispose() {
      token++;
      unwatch();
      offBar();
      offStale();
      offTab();
      shown?.disconnect();
      clearTimeout(timer);
      root.replaceChildren();
    },
  };
};

export const panels = { 'price-volume': createPriceVolume };
