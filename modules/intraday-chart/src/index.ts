// 今日走勢圖（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁；電腦版照同一個樣子，〈電腦版樣式修正〉）：
// - 畫滿那一格；左邊一排價格軸固定在漲停到跌停，只寫漲停（漲停紅底白字）、昨收、跌停（跌停綠底白字）三個價位，
//   每個價位一條淡淡的橫格線，每個整點一條淡淡的直格線；最底下是時間軸（9～13 點）。
// - 分時走勢線：高於昨收的部分紅、低於的綠，線和昨收之間填很淡的同色漸層；現價是線最右端的兩層圓圈（實心小圓點外面
//   一圈半透明的光環，P03-F）。最高、最低標在那一點旁邊；昨收寫在價格軸、開盤不另外標、均價只畫線不寫數字；總量固定寫在右上角。
// - 下面一排是每分鐘成交量的細柱。
// - 電腦版標籤列的「⋯」（docs/tasks/desktop-layout.md 第 4 段）：勾選要不要畫均價線，每台裝置各記（istock.intraday）。
//   手機沒有「⋯」，一律畫（電腦版關掉的不帶到手機的版面，免得手機上關了卻沒地方打開）。
// - 接在 K 線今天的 K 棒右邊時（電腦版第 6 段，PanelContext.scale，草稿 P06-C）：分鐘與價格照 K 線交出來的座標畫，和 K 線共用
//   右邊那條價格軸，所以不畫自己的價格軸；昨收是一條虛線加小字，量柱畫在 K 線的成交量那一段，時間寫在同一條時間軸上。
//   今天的高低告訴 K 線，價格範圍才放得下；K 線縮放時在同一格跟著重畫。單獨放著時（沒有 scale）和以前一樣。
// 資料：開這一檔時拿今天的 1 分 K（DeviceData.intraday），之後接 1 分 K 的推播與報價。整張圖最多 0.25 秒重畫一次（只有一張）。
import { formatLots, formatPrice, formatYi, volumeUnit } from '@istock/sdk';
import type { Bar, InstrumentId, Panel, PanelContext, PanelFactory, TodayView } from '@istock/sdk';
import { axisWidth, fillDims, indexRange, geometry, mergePrice, minuteOf, SESSION_MINUTES, TOTAL_Y } from './draw.ts';
import type { Dims, Minute } from './draw.ts';

const NS = 'http://www.w3.org/2000/svg';
/** 💡 整張圖最多多久重畫一次（毫秒）。 */
const REDRAW_MS = 250;
/** 💡 換股票時，今天的 1 分 K 等瀏覽器空下來再拿，最多等這麼久（毫秒）：電腦版今日走勢和 K 線一起換股票，讓 K 線先畫
 *  （docs/tasks/desktop-layout.md〈3.4〉切換到 K 線畫完不比改之前慢）。 */
const IDLE_MS = 300;
/** 瀏覽器空下來時跑（沒有 requestIdleCallback 的瀏覽器，例如舊的 Safari，等下一輪）；回傳取消的函式。 */
const whenIdle = (fn: () => void): (() => void) => {
  if (typeof requestIdleCallback === 'function') { const h = requestIdleCallback(fn, { timeout: IDLE_MS }); return () => cancelIdleCallback(h); }
  const t = setTimeout(fn, 0);
  return () => clearTimeout(t);
};
/** 接在 K 線旁邊時，左邊「昨收」那幾個字大約蓋住開盤後幾分鐘。 */
const REF_LABEL_MINUTES = 60;
/** 接在 K 線旁邊時，兩個整點的字（09:00、10:00）至少隔多寬才不會碰在一起（像素；第一個靠左、後面的置中）。 */
const HOUR_LABEL = 58;
let uid = 0;
/** 這台裝置的顯示選項（電腦版）。 */
const PREFS = 'istock.intraday';
interface Prefs { avg?: boolean }
const readPrefs = (): Prefs => {
  try { const v: unknown = JSON.parse(localStorage.getItem(PREFS) ?? 'null'); return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Prefs : {}; } catch { return {}; }
};
/** 同一台裝置開著的其他今日走勢一起換。 */
const prefListeners = new Set<() => void>();

const svgEl = <K extends keyof SVGElementTagNameMap>(tag: K, cls: string, parent?: Element): SVGElementTagNameMap[K] => {
  const e = document.createElementNS(NS, tag);
  if (cls) e.setAttribute('class', cls);
  parent?.append(e);
  return e;
};
const set = (e: Element, attrs: Record<string, string | number>) => { for (const [k, v] of Object.entries(attrs)) { const s = String(v); if (e.getAttribute(k) !== s) e.setAttribute(k, s); } };
const toMinute = (b: Bar, id: InstrumentId): Minute => ({ m: minuteOf(b.start, id), open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume });

const createIntraday: PanelFactory<HTMLElement> = (context: PanelContext<HTMLElement>): Panel => {
  const root = context.element;
  const scale = context.scale;
  root.classList.add('ic');
  root.classList.toggle('ic-docked', !!scale);
  const n = ++uid;
  const svg = svgEl('svg', 'ic-svg');
  set(svg, { 'aria-hidden': 'true' });
  const empty = document.createElement('div');
  empty.className = 'ic-empty';
  empty.textContent = '還沒有今天的成交';
  root.append(svg, empty);

  // 漸層與上下分色的剪裁
  const defs = svgEl('defs', '', svg);
  const grad = (dir: 'up' | 'down') => {
    const g = svgEl('linearGradient', '', defs);
    set(g, { id: `ic-${n}-g${dir}`, x1: 0, y1: 0, x2: 0, y2: 1 });
    const a = svgEl('stop', `ic-stop-${dir}`, g);
    const b = svgEl('stop', `ic-stop-${dir}`, g);
    // 漲的那一塊上濃下淡（越靠近昨收越淡），跌的相反
    set(a, { offset: 0, 'stop-opacity': dir === 'up' ? 0.16 : 0 });
    set(b, { offset: 1, 'stop-opacity': dir === 'up' ? 0 : 0.16 });
    return g;
  };
  grad('up');
  grad('down');
  const clip = (dir: 'up' | 'down') => { const c = svgEl('clipPath', '', defs); set(c, { id: `ic-${n}-c${dir}` }); return svgEl('rect', '', c); };
  const clipUp = clip('up');
  const clipDown = clip('down');

  const grid = svgEl('g', 'ic-grid', svg);
  const hours = [0, 60, 120, 180, 240].map((m) => ({ m, line: svgEl('line', '', grid), label: svgEl('text', 'ic-axis', svg) }));
  hours.forEach((h, i) => { h.label.textContent = `${i === 0 ? '09' : String(9 + i)}${scale ? ':00' : ''}`; });
  /** 接在 K 線旁邊時的橫格線：價格軸有刻度的價位。 */
  const tickLines: SVGLineElement[] = [];
  const volG = svgEl('g', 'ic-vols', svg);
  const areaUp = svgEl('polygon', 'ic-area', svg);
  const areaDown = svgEl('polygon', 'ic-area', svg);
  set(areaUp, { fill: `url(#ic-${n}-gup)`, 'clip-path': `url(#ic-${n}-cup)` });
  set(areaDown, { fill: `url(#ic-${n}-gdown)`, 'clip-path': `url(#ic-${n}-cdown)` });
  const avgLine = svgEl('polyline', 'ic-avg', svg);
  const lineUp = svgEl('polyline', 'ic-line up', svg);
  const lineDown = svgEl('polyline', 'ic-line down', svg);
  set(lineUp, { 'clip-path': `url(#ic-${n}-cup)` });
  set(lineDown, { 'clip-path': `url(#ic-${n}-cdown)` });
  const halo = svgEl('circle', 'ic-halo', svg);
  const dot = svgEl('circle', 'ic-dot', svg);
  // 左邊的價格軸：漲停、昨收、跌停各一條橫格線與一格數字
  const levels = (['up', 'ref', 'down'] as const).map((kind) => {
    const line = svgEl('line', `ic-level ic-level-${kind}`, grid);
    const box = svgEl('rect', `ic-axis-box ic-axis-box-${kind}`, svg);
    const text = svgEl('text', `ic-axis-price ic-axis-price-${kind}`, svg);
    return { kind, line, box, text };
  });
  const highLabel = svgEl('text', 'ic-label', svg);
  const lowLabel = svgEl('text', 'ic-label', svg);
  // 總量：固定在右上角
  const total = svgEl('text', 'ic-label ic-muted ic-total', svg);
  // 接在 K 線旁邊時：昨收那條虛線下面的小字
  const refLabel = scale ? svgEl('text', 'ic-label ic-muted ic-ref', svg) : undefined;

  /** 均價線畫不畫（電腦版標籤列的「⋯」；手機一律畫）。 */
  const showAvg = () => context.layout === 'phone' || readPrefs().avg !== false;
  const applyPrefs = () => {
    const on = showAvg();
    root.classList.toggle('ic-no-avg', !on);
    context.tab?.setMenu([{ id: 'avg', label: '均價線', checked: on, onChange: (checked) => {
      try { localStorage.setItem(PREFS, JSON.stringify({ ...readPrefs(), avg: checked })); } catch { /* 存不了也照常 */ }
      for (const fn of prefListeners) fn();
    } }]);
    schedule();
  };

  let current: InstrumentId | undefined;
  let minutes: Minute[] = [];
  let day: string | undefined;
  let loaded = false;
  let token = 0;
  let width = 0;
  let height = 0;
  let frame = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastDraw = 0;
  let unwatch = () => {};
  let offBar = () => {};
  let cancelLoad = () => {};

  const dirOf = (price: number, ref: number | undefined) => (ref === undefined || price === ref ? 'flat' : price > ref ? 'up' : 'down');
  const label = (t: SVGTextElement, text: string, xv: number, yv: number, anchor: 'start' | 'end', dir: string) => {
    t.textContent = text;
    set(t, { x: xv, y: yv, 'text-anchor': anchor });
    t.classList.toggle('up', dir === 'up');
    t.classList.toggle('down', dir === 'down');
  };

  /** 接在 K 線旁邊時的排法：各區照 K 線的那幾段，左右留的空在共用的座標裡。 */
  const dockDims = (v: TodayView): Dims => ({
    priceTop: v.price.top, priceH: v.price.height, volTop: v.volume.top + v.volume.height * 0.15, volH: v.volume.height * 0.85,
    axisY: v.axis.top + Math.round(v.axis.height / 2) + 4, left: 0, right: 0,
  });
  /** 今天的高低告訴 K 線：價格範圍要放得下（照 K 線那一檔的小數位數換成實際價格）。 */
  const fit = (id: InstrumentId) => {
    if (!scale) return;
    if (!minutes.length) { scale.fit(undefined); return; }
    let high = -Infinity, low = Infinity;
    for (const k of minutes) { high = Math.max(high, k.high); low = Math.min(low, k.low); }
    const unit = 10 ** (context.data.info(id)?.priceDecimals ?? 2);
    scale.fit({ instrument: id, high: high / unit, low: low / unit });
  };

  const draw = () => {
    frame = 0;
    lastDraw = performance.now();
    if (current) fit(current);
    paint();
  };
  const paint = () => {
    const id = current;
    if (!id) return;
    const q = context.data.quote(id);
    const view = scale?.view();
    // K 線還沒有這一檔的圖，或是已經換到下一檔、這裡還沒跟著換：先空著，座標到了、換過去時會再叫
    const shared = view?.instrument === id ? view : undefined;
    if (scale && !shared) { svg.classList.add('blank', 'ic-waiting'); empty.hidden = true; return; }
    svg.classList.remove('ic-waiting');
    width = shared?.width ?? (root.clientWidth || width);
    // 畫滿那一格的高度（藏著時是 0：先不畫，顯示出來時 ResizeObserver 再叫）
    height = shared ? shared.axis.top + shared.axis.height : root.clientHeight || height;
    const H = Math.max(1, height);
    // 指數（D-011）：沒有漲跌停，上下以昨收為中心照今天的高低定；總量那裡寫成交金額（億，大盤指數第 3 段）
    const info = context.data.info(id);
    const isIndex = info?.kind === 'index';
    root.classList.toggle('ic-index', isIndex);
    total.textContent = isIndex ? (q?.turnover === undefined ? '' : `成交金額 ${formatYi(q.turnover)}`)
      : q?.volume === undefined ? '' : `總量 ${formatLots(q.volume, info)} ${volumeUnit(info).name}`;
    root.classList.toggle('stale', q !== undefined && !q.live);
    const ref = q?.referencePrice;
    // 上下範圍：漲停到跌停（不是股票的沒有漲跌停價，用昨收 ±10%）
    const range = ref === undefined ? undefined
      : isIndex ? indexRange(ref, [...minutes.flatMap((m) => [m.high, m.low]), ...(q?.last === undefined ? [] : [q.last])])
      : { hi: q?.limitUp ?? Math.round(ref * 1.1), lo: q?.limitDown ?? Math.round(ref * 0.9) };
    const d = context.data.info(id)?.priceDecimals ?? 2;
    const dims = shared ? dockDims(shared) : fillDims(H, range ? axisWidth([formatPrice(range.hi, d), formatPrice(range.lo, d)]) : undefined);
    const RIGHT = dims.right;
    if (shared) set(total, { x: width - 8, y: shared.volume.top + 16, 'text-anchor': 'end' });
    else set(total, { x: Math.max(1, width) - RIGHT, y: TOTAL_Y + 3, 'text-anchor': 'end' });
    // 共用的座標：價格是實際價格；K 線那邊一根都沒有（剛上市、拿不到歷史）時換算不了，用自己的範圍排進同一段高度
    const unit = 10 ** d;
    const sharedY = shared?.yOf((ref ?? 0) / unit) === undefined ? undefined : (p: number) => shared!.yOf(p / unit)!;
    const ownY = (p: number) => (range ? dims.priceTop + ((range.hi - p) / ((range.hi - range.lo) || 1)) * dims.priceH : dims.priceTop + dims.priceH / 2);
    const coords = shared && { x: (m: number) => shared.xOf(m), y: sharedY ?? ownY };
    const g = width > 0 ? geometry(minutes, ref, width, { dims, ...(range ? { range } : {}), ...(coords ? { coords } : {}) }) : undefined;
    empty.hidden = g !== undefined || !loaded;
    svg.classList.toggle('blank', !g);
    set(svg, { width: Math.max(1, width), height: H, viewBox: `0 0 ${Math.max(1, width)} ${H}` });
    // 接在 K 線旁邊時寬度拖得動：整點的字寫不下就隔一個（再不行隔三個）寫，最左的 09:00 一定寫
    const each = shared ? [1, 2].find((n) => shared.xOf(60 * n) - shared.xOf(0) >= HOUR_LABEL) ?? 4 : 1;
    for (const h of hours) {
      h.label.classList.toggle('off', (h.m / 60) % each !== 0);
      const xv = shared ? shared.xOf(h.m) : dims.left + (h.m / SESSION_MINUTES) * (width - dims.left - RIGHT);
      set(h.line, { x1: xv, x2: xv, y1: dims.priceTop, y2: dims.volTop + dims.volH });
      set(h.label, { x: xv, y: dims.axisY, 'text-anchor': h.m === 0 ? 'start' : 'middle' });
    }
    if (shared) paintDock(shared, ref, coords!.y, d);
    // 價格軸：沒有成交時也畫（看得出離漲停、跌停多遠）
    else if (range && ref !== undefined) {
      const span = (range.hi - range.lo) || 1;
      const yOf = g ? g.y : (p: number) => dims.priceTop + ((range.hi - p) / span) * dims.priceH;
      const prices = { up: range.hi, ref, down: range.lo };
      for (const l of levels) {
        const yv = yOf(prices[l.kind]);
        set(l.line, { x1: dims.left, x2: width - RIGHT, y1: yv, y2: yv });
        l.text.textContent = formatPrice(prices[l.kind], d);
        set(l.text, { x: dims.left - 7, y: yv + 4.5, 'text-anchor': 'end' });
        set(l.box, { x: 2, y: yv - 9, width: dims.left - 6, height: 18, rx: 3 });
      }
    }
    if (!shared) for (const l of levels) for (const e of [l.line, l.box, l.text]) e.classList.toggle('off', !range);
    if (!g) return;
    // 上下分色：昨收以上用漲的顏色、以下用跌的（接在 K 線旁邊時不畫出 K 線那一段的高度，昨收可能在範圍外）
    const floor = shared ? dims.priceTop + dims.priceH : H;
    const split = shared ? Math.min(Math.max(g.refY, 0), floor) : g.refY;
    set(clipUp, { x: 0, y: 0, width, height: Math.max(0, split) });
    set(clipDown, { x: 0, y: split, width, height: Math.max(0, floor - split) });
    set(lineUp, { points: g.line });
    set(lineDown, { points: g.line });
    set(areaUp, { points: g.area });
    set(areaDown, { points: g.area });
    set(avgLine, { points: g.avgLine });
    // 量柱：數量變了才重建
    while (volG.childElementCount < g.bars.length) svgEl('rect', '', volG);
    while (volG.childElementCount > g.bars.length) volG.lastElementChild!.remove();
    g.bars.forEach((b, i) => {
      const r = volG.children[i]!;
      set(r, { x: b.x - b.w / 2, y: dims.volTop + dims.volH - b.h, width: b.w, height: b.h, class: `ic-vol ${b.dir}` });
    });
    const placeX = (xv: number) => (xv > width * 0.6 ? { x: xv - 4, a: 'end' as const } : { x: xv + 4, a: 'start' as const });
    const lo = g.low, hi = g.high;
    // 最高寫在那一點的上面、最低寫在下面
    const hp = placeX(g.x(hi.m));
    label(highLabel, formatPrice(hi.price, d), hp.x, Math.max(dims.priceTop + 1, g.y(hi.price) - 5), hp.a, dirOf(hi.price, ref));
    const lp = placeX(g.x(lo.m));
    label(lowLabel, formatPrice(lo.price, d), lp.x, Math.min(dims.priceTop + dims.priceH + 12, g.y(lo.price) + 13), lp.a, dirOf(lo.price, ref));
    // 現價：線最右端的兩層圓圈
    const lx = g.x(g.last.m), ly = g.y(g.last.price);
    set(dot, { cx: lx, cy: ly, r: 3 });
    set(halo, { cx: lx, cy: ly, r: 7 });
    for (const e of [dot, halo]) {
      e.classList.toggle('up', dirOf(g.last.price, ref) === 'up');
      e.classList.toggle('down', dirOf(g.last.price, ref) === 'down');
    }
  };
  /** 接在 K 線旁邊時畫的：價格軸刻度的橫格線（和 K 線的接成一條）、昨收虛線與小字；自己的價格軸不畫。 */
  const paintDock = (view: TodayView, ref: number | undefined, y: (price: number) => number, d: number) => {
    while (tickLines.length < view.ticks.length) { const e = svgEl('line', 'ic-tick'); grid.prepend(e); tickLines.push(e); }
    tickLines.forEach((e, i) => {
      const yv = i < view.ticks.length ? view.yOf(view.ticks[i]!) : undefined;
      const off = yv === undefined || yv < 0 || yv > view.price.height;
      e.classList.toggle('off', off);
      if (!off) set(e, { x1: 0, x2: view.width, y1: Math.round(yv) + 0.5, y2: Math.round(yv) + 0.5 });
    });
    const yv = ref === undefined ? undefined : y(ref);
    const off = yv === undefined || yv < 0 || yv > view.price.height;
    for (const l of levels) {
      l.box.classList.add('off');
      l.text.classList.add('off');
      l.line.classList.toggle('off', l.kind !== 'ref' || off);
      if (l.kind === 'ref' && !off) set(l.line, { x1: 0, x2: view.width, y1: yv, y2: yv });
    }
    refLabel!.classList.toggle('off', off);
    if (off) return;
    refLabel!.textContent = `昨收 ${formatPrice(ref!, d)}`;
    // 小字寫在左邊、虛線的另一側：早上（字蓋得到的那一段）走在昨收下面就寫在上面，不壓到線；太靠下面時也寫在上面
    const early = minutes.filter((k) => k.m < REF_LABEL_MINUTES);
    const under = early.reduce((sum, k) => sum + k.close - ref!, 0) < 0;
    set(refLabel!, { x: 8, y: under || yv + 15 > view.price.height ? yv - 5 : yv + 15 });
  };
  const schedule = () => {
    if (frame || timer) return;
    const wait = REDRAW_MS - (performance.now() - lastDraw);
    if (wait > 0) timer = setTimeout(() => { timer = undefined; frame = requestAnimationFrame(draw); }, wait);
    else frame = requestAnimationFrame(draw);
  };

  const load = (id: InstrumentId) => {
    const mine = ++token;
    loaded = false;
    void context.data.intraday(id).then((bars) => {
      if (mine !== token) return;
      const fetched = bars.filter((b) => b.interval === '1m').map((b) => toMinute(b, id)).filter((k) => k.m >= 0 && k.m <= SESSION_MINUTES);
      // 拿的時候推播已經先到的那幾分鐘留著（比較新）
      const later = minutes.filter((k) => k.m > (fetched.at(-1)?.m ?? -1));
      minutes = [...fetched, ...later];
      day = bars.at(-1)?.tradingDay ?? day;
      loaded = true;
      schedule();
    }, () => { if (mine === token) { loaded = true; schedule(); } });
  };

  const onBar = (b: Bar) => {
    const id = current;
    if (!id || b.interval !== '1m') return;
    if (day !== undefined && b.tradingDay !== day) { minutes = []; }
    day = b.tradingDay;
    const k = toMinute(b, id);
    if (k.m < 0 || k.m > SESSION_MINUTES) return;
    const i = minutes.findIndex((x) => x.m >= k.m);
    if (i < 0) minutes.push(k);
    else if (minutes[i]!.m === k.m) minutes[i] = k;
    else minutes.splice(i, 0, k);
    schedule();
  };
  const onQuote = () => {
    const id = current;
    const q = id ? context.data.quote(id) : undefined;
    if (id && q?.last !== undefined && q.ts !== undefined && q.streamed) {
      const m = minuteOf(q.ts, id);
      if (m >= 0 && m <= SESSION_MINUTES) mergePrice(minutes, m, q.last);
    }
    schedule();
  };

  prefListeners.add(applyPrefs);
  applyPrefs();
  // K 線縮放、換股：在 K 線畫那一格的同時重畫（不等 0.25 秒），兩邊同一格動
  const offScale = scale?.onChange(() => paint());
  const offStale = context.data.onStale((_scope, touches, clear) => {
    if (!current || !touches(current)) return;
    if (clear) { minutes = []; day = undefined; schedule(); }
    load(current);
  });
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { if (!scale && (root.clientWidth !== width || root.clientHeight !== height)) schedule(); }) : undefined;
  resize?.observe(root);

  return {
    setInstrument(id) {
      if (id === current) return;
      current = id;
      minutes = [];
      day = undefined;
      unwatch();
      offBar();
      unwatch = context.data.watch([id], onQuote);
      offBar = context.data.onBar(id, onBar);
      // 上一檔還在路上的回應當場作廢（load 等空檔才跑，不能等它再加 token）；資料到之前不寫「還沒有今天的成交」
      token++;
      loaded = false;
      cancelLoad();
      cancelLoad = whenIdle(() => load(id));
      schedule();
    },
    dispose() {
      prefListeners.delete(applyPrefs);
      unwatch();
      offBar();
      offStale();
      offScale?.();
      scale?.fit(undefined);
      cancelLoad();
      resize?.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      root.replaceChildren();
    },
  };
};

export const panels = { intraday: createIntraday };
