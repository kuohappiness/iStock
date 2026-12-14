// 今日走勢圖（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁）：一張圖包含開、高、低、昨收、均價與量。
// 手機（草稿 P09）：畫滿上層「走勢」那一格；左邊一排價格軸固定在漲停到跌停，只寫漲停（漲停紅底白字）、昨收、跌停（跌停綠底白字）
// 三個價位，每個價位一條淡淡的橫格線，每個整點一條淡淡的直格線；現價是線最右端的兩層圓圈（實心小圓點外面一圈半透明的光環）；
// 最高、最低標在線上，昨收寫在價格軸、不另外寫在右端，均價只畫線、不寫數字，開盤不另外標。以下是電腦版（和原本的手機）的樣子：
// - 分時走勢線：高於昨收的部分紅、低於的綠，線和昨收之間填很淡的同色漸層；現價是線最右端的圓點。
// - 圖上不寫「開、高、低、昨收、均價」這些字，只把數字放在對的位置：開盤那一點是空心小圓點；最高、最低標在那一點旁邊；
//   昨收是一條點線、數字寫在右端；均價是一條淡白的細線、數字寫在線的右端。總量固定寫在右上角。
// - 下面一排是每分鐘成交量的細柱（漲紅跌綠、淡），最底下是時間軸（9～13 點）。
// - 電腦版標籤列的「⋯」（docs/tasks/desktop-layout.md 第 4 段）：勾選要不要畫均價線，每台裝置各記（istock.intraday）。
//   手機沒有「⋯」，一律畫（電腦版關掉的不帶到手機的版面，免得手機上關了卻沒地方打開）。
// 資料：開這一檔時拿今天的 1 分 K（DeviceData.intraday），之後接 1 分 K 的推播與報價。整張圖最多 0.25 秒重畫一次（只有一張）。
import { formatLots, formatPrice } from '@istock/sdk';
import type { Bar, InstrumentId, Panel, PanelContext, PanelFactory } from '@istock/sdk';
import { DESK_DIMS, geometry, mergePrice, minuteOf, phoneDims, SESSION_MINUTES, SVG_H, TOTAL_Y } from './draw.ts';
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
  const phone = context.layout === 'phone';
  root.classList.add('ic');
  root.classList.toggle('ic-phone', phone);
  const n = ++uid;
  const svg = svgEl('svg', 'ic-svg');
  set(svg, { height: SVG_H, 'aria-hidden': 'true' });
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
  hours.forEach((h, i) => { h.label.textContent = phone && i === 0 ? '09' : String(9 + i); });
  const volG = svgEl('g', 'ic-vols', svg);
  const refLine = svgEl('line', 'ic-ref', svg);
  const areaUp = svgEl('polygon', 'ic-area', svg);
  const areaDown = svgEl('polygon', 'ic-area', svg);
  set(areaUp, { fill: `url(#ic-${n}-gup)`, 'clip-path': `url(#ic-${n}-cup)` });
  set(areaDown, { fill: `url(#ic-${n}-gdown)`, 'clip-path': `url(#ic-${n}-cdown)` });
  const avgLine = svgEl('polyline', 'ic-avg', svg);
  const lineUp = svgEl('polyline', 'ic-line up', svg);
  const lineDown = svgEl('polyline', 'ic-line down', svg);
  set(lineUp, { 'clip-path': `url(#ic-${n}-cup)` });
  set(lineDown, { 'clip-path': `url(#ic-${n}-cdown)` });
  const openDot = svgEl('circle', 'ic-open', svg);
  const halo = svgEl('circle', 'ic-halo', svg);
  const dot = svgEl('circle', 'ic-dot', svg);
  // 手機左邊的價格軸：漲停、昨收、跌停各一條橫格線與一格數字
  const levels = (['up', 'ref', 'down'] as const).map((kind) => {
    const line = svgEl('line', `ic-level ic-level-${kind}`, grid);
    const box = svgEl('rect', `ic-axis-box ic-axis-box-${kind}`, svg);
    const text = svgEl('text', `ic-axis-price ic-axis-price-${kind}`, svg);
    return { kind, line, box, text };
  });
  if (!phone) for (const l of levels) { l.line.remove(); l.box.remove(); l.text.remove(); }
  const openLabel = svgEl('text', 'ic-label', svg);
  const highLabel = svgEl('text', 'ic-label', svg);
  const lowLabel = svgEl('text', 'ic-label', svg);
  const refLabel = svgEl('text', 'ic-label ic-muted', svg);
  const avgLabel = svgEl('text', 'ic-label ic-avg-label', svg);
  // 總量：固定在右上角
  const total = svgEl('text', 'ic-label ic-muted ic-total', svg);

  /** 均價線畫不畫（電腦版標籤列的「⋯」；手機一律畫）。 */
  const showAvg = () => context.layout === 'phone' || readPrefs().avg !== false;
  let avgOn = true;
  const applyPrefs = () => {
    const on = showAvg();
    avgOn = on;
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

  const draw = () => {
    frame = 0;
    lastDraw = performance.now();
    const id = current;
    if (!id) return;
    const q = context.data.quote(id);
    width = root.clientWidth || width;
    // 手機畫滿那一格的高度（藏著時是 0：先不畫，顯示出來時 ResizeObserver 再叫）
    if (phone) height = root.clientHeight || height;
    const H = phone ? Math.max(1, height) : SVG_H;
    const dims: Dims = phone ? phoneDims(H) : DESK_DIMS;
    const RIGHT = dims.right;
    total.textContent = q?.volume === undefined ? '' : `總量 ${formatLots(q.volume)} 張`;
    set(total, { x: Math.max(1, width) - RIGHT, y: TOTAL_Y + (phone ? 3 : 0), 'text-anchor': 'end' });
    root.classList.toggle('stale', q !== undefined && !q.live);
    const ref = q?.referencePrice;
    // 手機的上下範圍：漲停到跌停（不是股票的沒有漲跌停價，用昨收 ±10%）
    const range = phone && ref !== undefined ? { hi: q?.limitUp ?? Math.round(ref * 1.1), lo: q?.limitDown ?? Math.round(ref * 0.9) } : undefined;
    const g = width > 0 ? geometry(minutes, ref, width, { dims, ...(range ? { range } : {}) }) : undefined;
    empty.hidden = g !== undefined || !loaded;
    svg.classList.toggle('blank', !g);
    set(svg, { width: Math.max(1, width), height: H, viewBox: `0 0 ${Math.max(1, width)} ${H}` });
    for (const h of hours) {
      const xv = dims.left + (h.m / SESSION_MINUTES) * (width - dims.left - RIGHT);
      set(h.line, { x1: xv, x2: xv, y1: dims.priceTop, y2: dims.volTop + dims.volH });
      set(h.label, { x: xv, y: dims.axisY, 'text-anchor': h.m === 0 ? 'start' : 'middle' });
    }
    const d = q?.priceDecimals ?? 2;
    // 手機的價格軸：沒有成交時也畫（看得出離漲停、跌停多遠）
    if (phone && range && ref !== undefined) {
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
    for (const l of levels) for (const e of [l.line, l.box, l.text]) e.classList.toggle('off', !range);
    if (!g) return;
    // 上下分色：昨收以上用漲的顏色、以下用跌的
    set(clipUp, { x: 0, y: 0, width, height: Math.max(0, g.refY) });
    set(clipDown, { x: 0, y: g.refY, width, height: Math.max(0, H - g.refY) });
    set(lineUp, { points: g.line });
    set(lineDown, { points: g.line });
    set(areaUp, { points: g.area });
    set(areaDown, { points: g.area });
    set(avgLine, { points: g.avgLine });
    set(refLine, { x1: dims.left, x2: width - RIGHT, y1: g.refY, y2: g.refY });
    // 手機的昨收是價格軸那一條橫格線
    refLine.classList.toggle('off', ref === undefined || phone);
    // 量柱：數量變了才重建
    while (volG.childElementCount < g.bars.length) svgEl('rect', '', volG);
    while (volG.childElementCount > g.bars.length) volG.lastElementChild!.remove();
    g.bars.forEach((b, i) => {
      const r = volG.children[i]!;
      set(r, { x: b.x - b.w / 2, y: dims.volTop + dims.volH - b.h, width: b.w, height: b.h, class: `ic-vol ${b.dir}` });
    });
    // 開盤：空心小圓點，數字寫在旁邊
    const ox = g.x(g.open.m), oy = g.y(g.open.price);
    set(openDot, { cx: ox, cy: oy, r: 2 });
    const placeX = (xv: number) => (xv > width * 0.6 ? { x: xv - 4, a: 'end' as const } : { x: xv + 4, a: 'start' as const });
    const lo = g.low, hi = g.high;
    // 最高寫在那一點的上面、最低寫在下面；開盤和最高或最低是同一點時不重複寫
    const hp = placeX(g.x(hi.m));
    label(highLabel, formatPrice(hi.price, d), hp.x, Math.max(dims.priceTop + 1, g.y(hi.price) - 5), hp.a, dirOf(hi.price, ref));
    const lp = placeX(g.x(lo.m));
    label(lowLabel, formatPrice(lo.price, d), lp.x, Math.min(dims.priceTop + dims.priceH + 12, g.y(lo.price) + 13), lp.a, dirOf(lo.price, ref));
    const openSame = (hi.m === g.open.m && hi.price === g.open.price) || (lo.m === g.open.m && lo.price === g.open.price);
    // 手機開盤不另外標
    openLabel.classList.toggle('off', openSame || phone);
    openDot.classList.toggle('off', phone);
    label(openLabel, formatPrice(g.open.price, d), ox, oy - 7, 'start', dirOf(g.open.price, ref));
    // 現價：線最右端的圓點
    const lx = g.x(g.last.m), ly = g.y(g.last.price);
    set(dot, { cx: lx, cy: ly, r: phone ? 3 : 2.4 });
    // 手機：現價外面一圈半透明的光環（兩層圓圈，P03-F）
    set(halo, { cx: lx, cy: ly, r: 7 });
    halo.classList.toggle('off', !phone);
    for (const e of [dot, halo]) {
      e.classList.toggle('up', dirOf(g.last.price, ref) === 'up');
      e.classList.toggle('down', dirOf(g.last.price, ref) === 'down');
    }
    // 昨收的數字寫在點線右端（線的下面）；均價寫在均價線的右端，放不下就靠右寫在線的上面（手機都不寫：昨收在價格軸、均價只畫線）
    let refY = Math.min(dims.priceTop + dims.priceH + 12, g.refY + 12);
    refLabel.classList.toggle('off', ref === undefined || phone);
    avgLabel.classList.toggle('off', g.avg === undefined || phone);
    if (g.avg !== undefined && avgOn && !phone) {
      const ay = g.y(g.avg);
      const room = width - lx > 56;
      const avgY = room ? ay + 4 : ay - 5;
      label(avgLabel, formatPrice(Math.round(g.avg), d), room ? lx + 6 : width - RIGHT, avgY, room ? 'start' : 'end', 'flat');
      // 兩個數字上下太近（都在右邊）：昨收那個挪到點線上面或下面離遠一點
      if (Math.abs(avgY - refY) < 12) refY = avgY <= refY ? avgY + 12 : avgY - 12;
    }
    if (ref !== undefined && !phone) label(refLabel, formatPrice(ref, d), width - RIGHT, refY, 'end', 'flat');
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
  const offStale = context.data.onStale(() => { if (current) load(current); });
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { if (root.clientWidth !== width || (phone && root.clientHeight !== height)) schedule(); }) : undefined;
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
      cancelLoad();
      resize?.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      root.replaceChildren();
    },
  };
};

export const panels = { intraday: createIntraday };
