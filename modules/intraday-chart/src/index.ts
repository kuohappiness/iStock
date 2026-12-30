// 今日走勢圖（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁；電腦版照同一個樣子，〈電腦版樣式修正〉）：
// - 畫滿那一格；左邊一排價格軸固定在漲停到跌停，只寫漲停（漲停紅底白字）、昨收、跌停（跌停綠底白字）三個價位，
//   每個價位一條淡淡的橫格線，每個整點一條淡淡的直格線；最底下是時間軸（9～13 點）。
// - 分時走勢線：高於昨收的部分紅、低於的綠，線和昨收之間填很淡的同色漸層；現價是線最右端的兩層圓圈（實心小圓點外面
//   一圈半透明的光環，P03-F）。最高、最低標在那一點旁邊；昨收寫在價格軸、開盤不另外標、均價只畫線不寫數字；總量固定寫在右上角。
// - 下面一排是每分鐘成交量的細柱。
// - 橫軸照那個市場的時段（SDK 的 dayAxis）。期貨夜盤 15:00 開始、接日盤到 13:45，中間一條虛線，兩邊寫「夜盤」「日盤」，總量改寫在左上角；
//   期貨沒有漲停、跌停可以寫，上下範圍和指數一樣照今天的高低（台指期第 4 段）。
// - 有盤外時段的市場（美股第 3 段）：一天四段（夜盤、盤前、正規盤、盤後），每段的名稱寫在那一段的正上方，正規盤整段鋪淡淡的底色；
//   沒有漲跌停，上下範圍也照今天的高低。總量寫在量柱那一排，避開量大的正規盤。
// - 電腦版標籤列的「⋯」（docs/tasks/desktop-layout.md 第 4 段）：勾選要不要畫均價線，每台裝置各記（istock.intraday）。
//   手機沒有「⋯」，一律畫（電腦版關掉的不帶到手機的版面，免得手機上關了卻沒地方打開）。
// - 接在 K 線今天的 K 棒右邊時（電腦版第 6 段，PanelContext.scale，草稿 P06-C）：分鐘與價格照 K 線交出來的座標畫，和 K 線共用
//   右邊那條價格軸，所以不畫自己的價格軸；昨收是一條虛線加小字，量柱畫在 K 線的成交量那一段，時間寫在同一條時間軸上。
//   今天的高低告訴 K 線，價格範圍才放得下；K 線縮放時在同一格跟著重畫。單獨放著時（沒有 scale）和以前一樣。
// 資料：開這一檔時拿今天的 1 分 K（DeviceData.intraday），之後接 1 分 K 的推播與報價。整張圖最多 0.25 秒重畫一次（只有一張）。
import { dayAxis, formatLots, formatPointed, formatPrice, formatYi, hasOutside, hourLabels, sessionBreaks, twoDigits, volumeUnit } from '@istock/sdk';
import type { Bar, DayAxis, InstrumentId, Panel, PanelContext, PanelFactory, TodayView } from '@istock/sdk';
import { axisWidth, fillDims, indexRange, geometry, mergePrice, TOTAL_Y } from './draw.ts';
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
/** 接在 K 線旁邊時，左邊「昨收」那幾個字大約蓋住一整天的幾分之幾（台股是開盤後 60 分鐘）。 */
const REF_LABEL_SHARE = 60 / 270;
/** 接在 K 線旁邊時，兩個整點的字（09:00、10:00）至少隔多寬才不會碰在一起（像素；第一個靠左、後面的置中）。 */
const HOUR_LABEL = 58;
/** 自己一格時整點只寫兩個數字（09），至少隔這麼寬。 */
const HOUR_LABEL_SHORT = 26;
/** 整點的直格線至少隔這麼寬；再擠就只畫有寫字的那幾條（期貨在手機上）。 */
const HOUR_LINE = 20;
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
const toMinute = (b: Bar, axis: DayAxis): Minute => ({ m: axis.minuteOf(b.start), open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume });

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

  /** 有盤外時段的市場：正規盤的底色（畫在最底下）。 */
  const regularBand = svgEl('rect', 'ic-regular off', svg);
  const grid = svgEl('g', 'ic-grid', svg);
  const hourTexts = svgEl('g', 'ic-hours', svg);
  /** 每個整點一條直格線與一個字；換到時段不同的市場才重建。 */
  let hours: { line: SVGLineElement; label: SVGTextElement }[] = [];
  /** 有盤外時段的市場：每一段的名稱。 */
  let names: SVGTextElement[] = [];
  /** 夜盤與日盤中間的分界與兩邊的名字（一天只有一段的市場沒有；有盤外時段的名字在 names）。 */
  let breaks: { line: SVGLineElement; before: SVGTextElement; after: SVGTextElement }[] = [];
  let built: DayAxis | undefined;
  const buildAxis = (axis: DayAxis) => {
    if (axis === built) return;
    built = axis;
    for (const h of hours) { h.line.remove(); h.label.remove(); }
    for (const b of breaks) for (const e of [b.line, b.before, b.after]) e.remove();
    for (const t of names) t.remove();
    hours = axis.hours.map((h) => {
      const line = svgEl('line', '');
      grid.prepend(line);
      const label = svgEl('text', 'ic-axis', hourTexts);
      label.textContent = `${twoDigits(h.hour)}${scale ? ':00' : ''}`;
      return { line, label };
    });
    const name = (n: number) => { const t = svgEl('text', 'ic-session', hourTexts); t.textContent = axis.sessions[n]!.title ?? ''; return t; };
    const outside = hasOutside(axis);
    names = outside ? axis.sessions.map((_, i) => name(i)) : [];
    regularBand.classList.toggle('off', !outside);
    breaks = sessionBreaks(axis).map((_, i) => {
      if (outside) { const none = svgEl('text', ''); return { line: svgEl('line', 'ic-break', grid), before: none, after: none }; }
      return { line: svgEl('line', 'ic-break', grid), before: name(i), after: name(i + 1) };
    });
  };
  /** 總量那幾個字和前一段的名字擠不擠得進 room 這麼寬。要問瀏覽器字多寬，只在字數或寬度變了才問（數字一樣寬）。 */
  let squeeze = { key: '', off: false };
  const crowded = (name: SVGTextElement, room: number): boolean => {
    const key = `${total.textContent.length}|${room}`;
    if (key !== squeeze.key) {
      name.classList.remove('off'); // 藏著的量不到
      const wide = total.getComputedTextLength();
      // 量到 0：還沒有走勢，或這一頁藏在別的分頁後面。這次不記，切回來時（ResizeObserver）再量
      if (!wide) { squeeze = { key: '', off: false }; return false; }
      squeeze = { key, off: wide + name.getComputedTextLength() + 6 > room };
    }
    return squeeze.off;
  };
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
  /** 今天的盤中軸：時段照市場模組（這一天和平常不一樣的照那一天）。 */
  const axisOf = (id: InstrumentId) => dayAxis(id, day);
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
    const isFuture = info?.kind === 'future';
    root.classList.toggle('ic-index', isIndex);
    root.classList.toggle('ic-future', isFuture);
    const axis = axisOf(id);
    const outside = hasOutside(axis);
    root.classList.toggle('ic-outside', outside);
    buildAxis(axis);
    total.textContent = isIndex ? (q?.turnover === undefined ? '' : `成交金額 ${formatYi(q.turnover)}`)
      : q?.volume === undefined ? '' : `總量 ${formatLots(q.volume, info)} ${volumeUnit(info).name}`;
    root.classList.toggle('stale', q !== undefined && !q.live);
    const ref = q?.referencePrice;
    // 上下範圍：漲停到跌停（指數、期貨與有盤外時段的市場照今天的高低；其他不是股票的沒有漲跌停價，用昨收 ±10%）
    const range = ref === undefined ? undefined
      : isIndex || isFuture || outside ? indexRange(ref, [...minutes.flatMap((m) => [m.high, m.low]), ...(q?.last === undefined ? [] : [q.last])])
      : { hi: q?.limitUp ?? Math.round(ref * 1.1), lo: q?.limitDown ?? Math.round(ref * 0.9) };
    const d = context.data.info(id)?.priceDecimals ?? 2;
    const dims = shared ? dockDims(shared) : fillDims(H, range ? axisWidth([formatPrice(range.hi, d), formatPrice(range.lo, d)]) : undefined);
    const RIGHT = dims.right;
    if (outside) {
      // 量柱高的是正規盤：開盤以前總量寫在右邊（還沒有柱子），之後寫在左邊（夜盤、盤前的柱子很矮）；寫不下（右邊會壓到柱子）就不寫「總量」兩個字
      const main = axis.sessions.find((s) => !s.extended)!;
      const early = (minutes.at(-1)?.m ?? 0) < main.offset;
      const xOf = (m: number) => (shared ? shared.xOf(m) : dims.left + (m / axis.total) * (width - dims.left - RIGHT));
      const left = shared ? 8 : dims.left + 4;
      const room = early ? width - (shared ? 8 : RIGHT) - xOf((minutes.at(-1)?.m ?? 0) + 1) - 4 : xOf(main.offset) - left;
      if (total.textContent.length * 8 > room) total.textContent = total.textContent.replace('總量 ', '');
      set(total, { x: early ? width - (shared ? 8 : RIGHT) : left, y: shared ? shared.volume.top + 16 : dims.volTop + 9, 'text-anchor': early ? 'end' : 'start' });
    }
    else if (shared) set(total, { x: width - 8, y: shared.volume.top + 16, 'text-anchor': 'end' });
    // 有夜盤的：右上角是「日盤」那幾個字，總量寫在左上角
    else if (breaks.length) set(total, { x: dims.left, y: TOTAL_Y + 3, 'text-anchor': 'start' });
    else set(total, { x: Math.max(1, width) - RIGHT, y: TOTAL_Y + 3, 'text-anchor': 'end' });
    // 共用的座標：價格是實際價格；K 線那邊一根都沒有（剛上市、拿不到歷史）時換算不了，用自己的範圍排進同一段高度
    const unit = 10 ** d;
    const sharedY = shared?.yOf((ref ?? 0) / unit) === undefined ? undefined : (p: number) => shared!.yOf(p / unit)!;
    const ownY = (p: number) => (range ? dims.priceTop + ((range.hi - p) / ((range.hi - range.lo) || 1)) * dims.priceH : dims.priceTop + dims.priceH / 2);
    const coords = shared && { x: (m: number) => shared.xOf(m), y: sharedY ?? ownY };
    const g = width > 0 ? geometry(minutes, ref, width, { total: axis.total, dims, ...(range ? { range } : {}), ...(coords ? { coords } : {}) }) : undefined;
    empty.hidden = g !== undefined || !loaded;
    svg.classList.toggle('blank', !g);
    set(svg, { width: Math.max(1, width), height: H, viewBox: `0 0 ${Math.max(1, width)} ${H}` });
    // 接在 K 線旁邊時寬度拖得動：整點的字寫不下就隔一個（再不行隔三個）寫，最左的 09:00 一定寫。
    // 期貨一天 19 個小時，自己一格時也要隔著寫，夜盤、日盤各自從第一個整點數起
    const xAt = (m: number) => (shared ? shared.xOf(m) : dims.left + (m / axis.total) * (width - dims.left - RIGHT));
    const labels = hourLabels(axis, xAt, shared ? HOUR_LABEL : HOUR_LABEL_SHORT, breaks.length ? undefined : shared ? [1, 2, 4] : [1]);
    const dense = xAt(60) - xAt(0) < HOUR_LINE;
    // 最左邊的整點往右寫（其他的寫在正中間）：美股一天 23 小時，下一個太近就不寫
    const nearFirst = (h: { m: number }) => outside && h.m > 0 && xAt(h.m) - xAt(0) < HOUR_LABEL_SHORT * 1.5 && axis.hours[0]!.m === 0;
    axis.hours.forEach((h, i) => {
      const { line, label: text } = hours[i]!;
      const xv = xAt(h.m);
      text.classList.toggle('off', !labels.has(h) || nearFirst(h));
      line.classList.toggle('off', dense && !labels.has(h));
      set(line, { x1: xv, x2: xv, y1: dims.priceTop, y2: dims.volTop + dims.volH });
      set(text, { x: xv, y: dims.axisY, 'text-anchor': h.m === 0 ? 'start' : 'middle' });
    });
    names.forEach((t, i) => {
      const { offset, length, extended, title } = axis.sessions[i]!;
      const from = xAt(offset), to = xAt(offset + length);
      set(t, { x: (from + to) / 2, y: TOTAL_Y + 3, 'text-anchor': 'middle' });
      // 一個字約 12 px：那一段太窄就不寫
      t.classList.toggle('off', to - from < (title?.length ?? 0) * 12);
      t.classList.toggle('ic-session-main', !extended);
      if (!extended) set(regularBand, { x: from, y: 0, width: Math.max(0, to - from), height: dims.volTop + dims.volH });
    });
    sessionBreaks(axis).forEach((m, i) => {
      const b = breaks[i]!;
      const xv = xAt(m);
      set(b.line, { x1: xv, x2: xv, y1: shared ? 0 : TOTAL_Y - 8, y2: dims.volTop + dims.volH });
      set(b.before, { x: xv - 5, y: TOTAL_Y + 3, 'text-anchor': 'end' });
      set(b.after, { x: xv + 5, y: TOTAL_Y + 3, 'text-anchor': 'start' });
      // 自己一格又很窄（左欄拖到最窄、iPad）：總量在左上角，會碰到就不寫前一段的名字，分界線與後一段的名字照樣在
      if (!outside) b.before.classList.toggle('off', !shared && i === 0 && crowded(b.before, xv - 5 - dims.left));
    });
    if (shared) paintDock(shared, axis, ref, coords!.y, d, isFuture ? '參考價' : '昨收');
    // 價格軸：沒有成交時也畫（看得出離漲停、跌停多遠）
    else if (range && ref !== undefined) {
      const span = (range.hi - range.lo) || 1;
      const yOf = g ? g.y : (p: number) => dims.priceTop + ((range.hi - p) / span) * dims.priceH;
      const prices = { up: range.hi, ref, down: range.lo };
      for (const l of levels) {
        const yv = yOf(prices[l.kind]);
        set(l.line, { x1: dims.left, x2: width - RIGHT, y1: yv, y2: yv });
        // 上下兩格不是真的價位時照畫面上的位數（美股存 4 位、寫 2 位）
        l.text.textContent = outside && l.kind !== 'ref' ? formatPointed(id, prices[l.kind] / 10 ** d, d) : formatPrice(prices[l.kind], d);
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
  const paintDock = (view: TodayView, axis: DayAxis, ref: number | undefined, y: (price: number) => number, d: number, refName: string) => {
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
    refLabel!.textContent = `${refName} ${formatPrice(ref!, d)}`;
    // 小字寫在左邊、虛線的另一側：早上（字蓋得到的那一段）走在昨收下面就寫在上面，不壓到線；太靠下面時也寫在上面
    const early = minutes.filter((k) => k.m < axis.total * REF_LABEL_SHARE);
    const under = early.reduce((sum, k) => sum + k.close - ref!, 0) < 0;
    set(refLabel!, { x: 8, y: under || yv + 15 > view.price.height ? yv - 5 : yv + 15 });
  };
  const schedule = () => {
    if (frame || timer) return;
    const wait = REDRAW_MS - (performance.now() - lastDraw);
    if (wait > 0) timer = setTimeout(() => { timer = undefined; frame = requestAnimationFrame(draw); }, wait);
    else frame = requestAnimationFrame(draw);
  };

  /** 最後一分鐘跟上剛推來的現價。 */
  const mergeQuote = () => {
    const id = current;
    const q = id ? context.data.quote(id) : undefined;
    if (!id || q?.last === undefined || q.ts === undefined || !q.streamed) return;
    const axis = axisOf(id);
    const m = axis.minuteOf(q.ts);
    if (m >= 0 && m <= axis.total) mergePrice(minutes, m, q.last);
  };

  const load = (id: InstrumentId) => {
    const mine = ++token;
    loaded = false;
    void context.data.intraday(id).then((bars) => {
      if (mine !== token) return;
      const axis = dayAxis(id, bars.at(-1)?.tradingDay ?? day);
      const fetched = bars.filter((b) => b.interval === '1m').map((b) => toMinute(b, axis)).filter((k) => k.m >= 0 && k.m <= axis.total);
      // 拿的時候推播已經先到的那幾分鐘留著（比較新）
      const later = minutes.filter((k) => k.m > (fetched.at(-1)?.m ?? -1));
      minutes = [...fetched, ...later];
      day = bars.at(-1)?.tradingDay ?? day;
      loaded = true;
      // 拿到的只有收完的那幾分鐘：現價早就推來過（例如剛接到 K 線旁邊）的話，不等下一筆成交
      mergeQuote();
      // 換股、接上 K 線或放回來時先畫了一次空的：今天的走勢到了馬上畫，不等 0.25 秒（那是給盤中一直跳的報價用的）
      clearTimeout(timer);
      timer = undefined;
      if (!frame) frame = requestAnimationFrame(draw);
    }, () => { if (mine === token) { loaded = true; schedule(); } });
  };

  const onBar = (b: Bar) => {
    const id = current;
    if (!id || b.interval !== '1m') return;
    if (day !== undefined && b.tradingDay !== day) { minutes = []; }
    day = b.tradingDay;
    const axis = axisOf(id);
    const k = toMinute(b, axis);
    if (k.m < 0 || k.m > axis.total) return;
    const i = minutes.findIndex((x) => x.m >= k.m);
    if (i < 0) minutes.push(k);
    else if (minutes[i]!.m === k.m) minutes[i] = k;
    else minutes.splice(i, 0, k);
    schedule();
  };
  const onQuote = () => { mergeQuote(); schedule(); };

  prefListeners.add(applyPrefs);
  applyPrefs();
  // K 線縮放、換股：在 K 線畫那一格的同時重畫（不等 0.25 秒），兩邊同一格動
  const offScale = scale?.onChange(() => paint());
  const offStale = context.data.onStale((_scope, touches, clear) => {
    if (!current || !touches(current)) return;
    if (clear) { minutes = []; day = undefined; schedule(); }
    load(current);
  });
  // 從別的分頁切回來也會叫：大小沒變，但藏著時量不到字多寬的要重畫一次（收盤後沒有報價會叫它畫）
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
    if (!scale && (root.clientWidth !== width || root.clientHeight !== height || (breaks.length > 0 && !names.length && !squeeze.key))) schedule();
  }) : undefined;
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
