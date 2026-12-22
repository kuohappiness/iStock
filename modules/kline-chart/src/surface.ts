// 圖面（畫線第 3 段，docs/tasks/drawing.md；SDK 的 ChartSurface）：把 K 線那一格交給別的模組畫。K 線圖不認得任何一層的內容。
// - 畫：一個 Lightweight Charts 的 series primitive，掛在一條自己的、沒有資料的序列上（第一層登記時才建、最後一層拿掉時拿掉：
//   沒有層時圖和以前一模一樣）。這條序列排在 K 棒、均線後面，所以畫在它們上面（圖表照序列的先後畫；之後才加的指標第二條輸出會在上面）。
//   圖表每畫一格，這裡照 z 由下往上叫每一層的 draw，和 K 棒同一張畫布、同一格；給 bitmap 座標與像素比（設計 5.1、5.3）。
//   drawTop 畫在十字線那一張畫布：游標移動時只重畫那一張，給滑鼠指著、選取中的那一條（設計 5.2 第 5 點）。
// - 軸標籤：每層的 priceLabels、timeLabels 變成圖表的軸標籤，位置在畫的那一格才算，縮放時不慢一格。
// - 兩種事件：資料變了（K 線圖叫 setData）、畫面變了（每格畫之前比一次座標，變了才叫 viewChanged）。
// - 滑鼠與手指：在 K 線那一格按下去時由上往下問 pointerDown，要走的那一層拿到這一下（到放開為止），這一下的滑鼠、觸控事件不交給圖表：
//   圖不拖、不出十字線。沒人要的照原本給圖表；沒怎麼動就放開的是點一下（tap）。游標停著時問 hover 換游標的樣子。
// - 一層丟錯：記一筆（只寫第幾層、哪個方法、錯誤的種類，不寫內容：線的文字不能進紀錄，D-002），這一層這次當成沒畫、沒要，
//   K 棒與其他層照畫。
import { LineSeries } from 'lightweight-charts';
import { SURFACE_TAP } from '@istock/sdk';
import type { IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, ISeriesPrimitiveAxisView, PrimitiveHoveredItem, Time } from 'lightweight-charts';
import type { ChartSurface, SurfaceChange, SurfaceData, SurfaceFrame, SurfaceKey, SurfaceLabel, SurfaceLayer, SurfacePointer, SurfaceView, TodayView } from '@istock/sdk';
import { slotMap } from './slot-map.ts';
import type { SlotMap } from './slot-map.ts';

type Layer = SurfaceLayer<CanvasRenderingContext2D>;

/** 點一下：手指與觸控筆移動不到 10 點、0.24 秒內放開（設計 6.2）；滑鼠移動不到 4 點（SDK 的 SURFACE_TAP，畫線也用同一組）。 */
export const TAP_SLOP = SURFACE_TAP.slop;
export const TAP_MS = SURFACE_TAP.ms;
/** 放開之後還要攔多久圖表的滑鼠、觸控事件（瀏覽器在 pointerup 之後才送相容的 mouseup、touchend）。 */
const SWALLOW_TAIL_MS = 300;

export interface SurfaceHooks {
  /** 一層拿走了這一下：收掉十字線與手機長按那一塊。 */
  claimed(): void;
  /** 自己第 i 根在圖上第幾格（兩張同步時有空格）；沒有空格是 undefined。有層的時候才問。 */
  logicals(): readonly number[] | undefined;
  /** 今天那一塊的座標（today.ts）；沒接著是 undefined。 */
  today(): TodayView | undefined;
}

export interface KlineSurface {
  readonly surface: ChartSurface<HTMLElement, CanvasRenderingContext2D>;
  /** 圖上的資料變了（K 線圖在交給圖表之後叫）；undefined 是圖上沒有這一檔的資料了。 */
  setData(data: SurfaceData | undefined, change: SurfaceChange): void;
  /** 同步的空格可能換了：下一次算畫面時重問 hooks.logicals()。 */
  logicalsChanged(): void;
  /** 今天那一塊的座標變了、接上或拖離：告訴每一層。 */
  todayChanged(today: TodayView | undefined): void;
  /** 鍵盤：有一層用掉了回 true。 */
  keyDown(e: KeyboardEvent): boolean;
  keyUp(e: KeyboardEvent): void;
  /** 有沒有層（K 線圖沒有層時什麼都不多做）。 */
  active(): boolean;
  dispose(): void;
}

interface Entry { layer: Layer; z: number; order: number }

export function createSurface(chart: IChartApi, candles: ISeriesApi<'Candlestick'>, root: HTMLElement, holder: HTMLElement, layout: 'phone' | 'desktop', hooks: SurfaceHooks): KlineSurface {
  let entries: Entry[] = [];
  let order = 0;
  let data: SurfaceData | undefined;
  let map: SlotMap = slotMap(undefined);
  let mapVersion = 0;
  let mapStale = true;
  /** 上次 setData 時有幾根（跳動時只有最後一根變，不用重算 map）。 */
  let barCount = 0;
  let requestUpdate: (() => void) | undefined;
  let attached = false;
  let disposed = false;
  /** 每一層每個方法只記第一次丟錯（畫的那一格會一直丟）。 */
  const reported = new WeakMap<Layer, Set<string>>();
  const safe = <T>(layer: Layer, method: string, fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch (error) {
      let seen = reported.get(layer);
      if (!seen) { seen = new Set(); reported.set(layer, seen); }
      if (!seen.has(method)) {
        seen.add(method);
        const index = entries.findIndex((e) => e.layer === layer);
        console.error('圖層出錯', index, method, error instanceof Error ? error.name : typeof error);
      }
      return fallback;
    }
  };
  /** 由上往下（z 大的、後登記的先）。 */
  const topDown = () => [...entries].reverse();

  // 疊在 K 線那一格上的一塊（工具列、浮動的小工具）：大小、位置跟著那一格
  const overlay = document.createElement('div');
  overlay.className = 'kl-surface';
  overlay.hidden = true;
  holder.append(overlay);

  /** K 線那一格在 holder 裡的位置與大小（CSS 像素）。 */
  const paneBox = () => {
    const row = chart.panes()[0]?.getHTMLElement();
    const size = chart.paneSize(0);
    if (!row) return undefined;
    const r = row.getBoundingClientRect();
    const left = r.left + chart.priceScale('left').width();
    return { left, top: r.top, width: size.width, height: size.height };
  };
  let overlayKey = '';
  const placeOverlay = () => {
    const box = paneBox();
    if (!box) return;
    const h = holder.getBoundingClientRect();
    const key = `${box.left - h.left},${box.top - h.top},${box.width},${box.height}`;
    if (key === overlayKey) return;
    overlayKey = key;
    Object.assign(overlay.style, { left: `${box.left - h.left}px`, top: `${box.top - h.top}px`, width: `${box.width}px`, height: `${box.height}px` });
  };

  // ── 畫面 ────────────────────────────────────────────────────────────
  let view: SurfaceView | undefined;
  let viewKey = '';
  /** 照圖表現在的樣子算一次畫面；和上次不一樣才換新的、叫每層的 viewChanged。 */
  const refreshView = (): SurfaceView | undefined => {
    const ts = chart.timeScale();
    const x0 = ts.logicalToCoordinate(0 as never);
    const x1 = ts.logicalToCoordinate(1 as never);
    const size = chart.paneSize(0);
    const y0 = candles.priceToCoordinate(0);
    const y1 = candles.priceToCoordinate(1);
    const range = ts.getVisibleLogicalRange();
    if (x0 === null || x1 === null || !data || data.bars.length === 0) {
      if (view !== undefined || viewKey !== '') { view = undefined; viewKey = ''; }
      return undefined;
    }
    if (mapStale) { mapStale = false; map = slotMap(hooks.logicals()); mapVersion++; }
    const key = `${x0},${x1},${size.width},${size.height},${y0},${y1},${range?.from},${range?.to},${mapVersion}`;
    if (key === viewKey && view) return view;
    viewKey = key;
    const a = x1 - x0;
    const m = map;
    const visible = range ? { from: m.toSlot(range.from), to: m.toSlot(range.to) } : undefined;
    const next: SurfaceView = {
      width: size.width,
      height: size.height,
      barSpacing: a,
      xOf: (slot) => x0 + a * m.toLogical(slot),
      slotAt: (x) => m.toSlot((x - x0) / a),
      yOf: (price) => candles.priceToCoordinate(price) ?? undefined,
      priceAt: (y) => candles.coordinateToPrice(y) ?? undefined,
      visible,
    };
    view = next;
    for (const e of [...entries]) if (e.layer.viewChanged) safe(e.layer, 'viewChanged', () => e.layer.viewChanged!(next), undefined);
    if (attached) placeOverlay();
    return next;
  };

  /** K 線那一格有幾條序列（給測試看：沒有層時和改之前一樣多，拿掉最後一層時那一條也拿掉）。 */
  const countSeries = () => { holder.dataset.series = String(chart.panes()[0]?.getSeries().length ?? 0); };
  countSeries();

  // ── 圖表的外掛圖層 ──────────────────────────────────────────────────
  interface BitmapScope { context: CanvasRenderingContext2D; bitmapSize: { width: number; height: number }; horizontalPixelRatio: number; verticalPixelRatio: number }
  const rendererFor = (method: 'draw' | 'drawTop'): IPrimitivePaneRenderer => ({
    draw(target) {
      if (!entries.some((e) => e.layer[method])) return;
      const v = refreshView();
      if (!v) return;
      (target as unknown as { useBitmapCoordinateSpace(f: (scope: BitmapScope) => void): void }).useBitmapCoordinateSpace((scope) => {
        const frame: SurfaceFrame<CanvasRenderingContext2D> = {
          context: scope.context,
          pixelRatio: { x: scope.horizontalPixelRatio, y: scope.verticalPixelRatio },
          width: scope.bitmapSize.width,
          height: scope.bitmapSize.height,
          view: v,
        };
        for (const e of [...entries]) {
          const fn = e.layer[method];
          if (!fn) continue;
          scope.context.save();
          safe(e.layer, method, () => fn.call(e.layer, frame), undefined);
          scope.context.restore();
        }
      });
    },
  });
  const main = rendererFor('draw');
  const top = rendererFor('drawTop');
  const paneViews: readonly IPrimitivePaneView[] = [{ zOrder: () => 'normal', renderer: () => main }, { zOrder: () => 'top', renderer: () => top }];

  /** 軸標籤：每層回同一個陣列時沿用上次做好的（圖表照陣列是不是同一個決定要不要重算）。 */
  const axisViews = (which: 'priceLabels' | 'timeLabels') => {
    let sources: (readonly SurfaceLabel[] | undefined)[] = [];
    let built: readonly ISeriesPrimitiveAxisView[] = [];
    const position = which === 'priceLabels'
      ? (label: SurfaceLabel) => view?.yOf(label.at)
      : (label: SurfaceLabel) => view?.xOf(label.at);
    return () => {
      const next = entries.map((e) => {
        const list = e.layer[which] ? safe(e.layer, which, () => e.layer[which]!(), undefined) : undefined;
        // 回的不是陣列（圖層寫錯）：當成沒有，不讓圖表畫到一半丟錯
        return Array.isArray(list) ? list : undefined;
      });
      if (next.length === sources.length && next.every((s, i) => s === sources[i])) return built;
      sources = next;
      built = next.flatMap((list) => (list ?? []).map((label): ISeriesPrimitiveAxisView => {
        const at = () => { refreshView(); const p = position(label); return p !== undefined && Number.isFinite(p) ? p : undefined; };
        return {
          coordinate: () => at() ?? -1e6,
          text: () => label.text,
          textColor: () => label.color,
          backColor: () => label.background,
          visible: () => at() !== undefined,
          tickVisible: () => true,
        };
      }));
      return built;
    };
  };
  const priceAxis = axisViews('priceLabels');
  const timeAxis = axisViews('timeLabels');

  /** 游標停在哪一層的東西上（pointermove 時算好，圖表的 hitTest 讀）。 */
  let hoverCursor: string | undefined;
  /** 游標在 K 線那一格上（離開時告訴每一層 leave）。 */
  let hovering = false;
  const leaveAll = () => {
    if (!hovering) return;
    hovering = false;
    hoverCursor = undefined;
    for (const entry of topDown()) {
      const layer = entry.layer;
      if (layer.leave) safe(layer, 'leave', () => layer.leave!(), undefined);
    }
  };
  const primitive: ISeriesPrimitive<Time> = {
    attached(param) { requestUpdate = param.requestUpdate; },
    detached() { requestUpdate = undefined; },
    updateAllViews() { refreshView(); },
    paneViews: () => paneViews,
    priceAxisViews: () => priceAxis(),
    timeAxisViews: () => timeAxis(),
    hitTest: (): PrimitiveHoveredItem | null => (hoverCursor ? { cursorStyle: hoverCursor, externalId: 'istock-surface', zOrder: 'top' } : null),
  };
  /** 掛外掛圖層的那一條（沒有資料、不影響價格區間，價格軸和 K 棒同一個）。 */
  let host: ISeriesApi<'Line'> | undefined;
  const attach = () => {
    if (attached || disposed) return;
    attached = true;
    host = chart.addSeries(LineSeries, { priceScaleId: 'right', lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false, autoscaleInfoProvider: () => null }, 0);
    host.attachPrimitive(primitive);
    countSeries();
    overlay.hidden = false;
    overlayKey = '';
    placeOverlay();
    listen(true);
  };
  const detach = () => {
    if (!attached) return;
    attached = false;
    if (host) { host.detachPrimitive(primitive); chart.removeSeries(host); host = undefined; }
    countSeries();
    overlay.hidden = true;
    hoverCursor = undefined;
    hovering = false;
    listen(false);
  };

  // ── 滑鼠與手指 ──────────────────────────────────────────────────────
  /** 拿走的這一下：哪一層、哪一個指標。 */
  let claim: { layer: Layer; pointerId: number; kind: SurfacePointer['kind'] } | undefined;
  /** 攔下圖表的滑鼠、觸控事件到什麼時候（performance.now()；Infinity 是拿走中）。 */
  let swallowUntil = 0;
  /** 圖上按著的指標（放開在 window 上收，拖出圖外放開也算）。 */
  const pressed = new Set<number>();
  const onAnyRelease = (e: PointerEvent) => { pressed.delete(e.pointerId); };
  /** 可能是點一下的那一下（沒人拿走）。 */
  let tapCandidate: { pointerId: number; x: number; y: number; t: number; kind: SurfacePointer['kind'] } | undefined;
  const pointerOf = (e: PointerEvent): SurfacePointer | undefined => {
    const box = paneBox();
    if (!box) return undefined;
    // 這一格收到的最後一個位置（設計 5.4）
    const last = e.getCoalescedEvents?.().at(-1) ?? e;
    return {
      x: last.clientX - box.left, y: last.clientY - box.top,
      kind: e.pointerType === 'touch' ? 'touch' : e.pointerType === 'pen' ? 'pen' : 'mouse',
      button: e.button < 0 ? 0 : e.button,
      shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey, meta: e.metaKey, timeStamp: e.timeStamp,
    };
  };
  /** 按在 K 線那一格裡（圖表自己的元素上，不是價格軸、成交量那一格、疊在上面的工具列）。 */
  const inPane = (e: PointerEvent, p: SurfacePointer) => {
    const target = e.target as Node | null;
    if (!target || !chart.chartElement().contains(target)) return false;
    const size = chart.paneSize(0);
    return p.x >= 0 && p.y >= 0 && p.x < size.width && p.y < size.height;
  };
  const release = () => {
    // 手指放開後瀏覽器還會補送觸控、相容的滑鼠事件，多攔一小段；滑鼠放開就結束了
    swallowUntil = claim && claim.kind !== 'mouse' ? performance.now() + SWALLOW_TAIL_MS : 0;
    claim = undefined;
    window.removeEventListener('pointermove', onClaimedMove, true);
    window.removeEventListener('pointerup', onClaimedUp, true);
    window.removeEventListener('pointercancel', onClaimedCancel, true);
    window.removeEventListener('blur', cancelClaim);
  };
  const cancelClaim = () => {
    const c = claim;
    if (!c) return;
    release();
    if (c.layer.pointerCancel) safe(c.layer, 'pointerCancel', () => c.layer.pointerCancel!(), undefined);
  };
  const onClaimedMove = (e: PointerEvent) => {
    const c = claim;
    if (!c || e.pointerId !== c.pointerId) return;
    // 滑鼠已經沒按著（放開沒送到：右鍵選單、拖出視窗）：取消，不把下一次按下當成同一次拖
    if (e.pointerType === 'mouse' && e.buttons === 0) { cancelClaim(); return; }
    const p = pointerOf(e);
    if (p && c.layer.pointerMove) safe(c.layer, 'pointerMove', () => c.layer.pointerMove!(p), undefined);
  };
  const onClaimedUp = (e: PointerEvent) => {
    const c = claim;
    if (!c || e.pointerId !== c.pointerId) return;
    const p = pointerOf(e);
    release();
    if (p && c.layer.pointerUp) safe(c.layer, 'pointerUp', () => c.layer.pointerUp!(p), undefined);
  };
  const onClaimedCancel = (e: PointerEvent) => { if (claim && e.pointerId === claim.pointerId) cancelClaim(); };

  const onPointerDown = (e: PointerEvent) => {
    // 拿走中又放上一根手指（捏合）：取消畫到一半的，之後的事件照樣給圖表（工具還在，設計 6.2）
    if (claim) {
      if (e.pointerId !== claim.pointerId) { cancelClaim(); swallowUntil = 0; }
      return;
    }
    if (tapCandidate && tapCandidate.pointerId !== e.pointerId) tapCandidate = undefined;
    // 新的一下開始：上一下留下的「多攔一小段」不能吃掉這一下
    swallowUntil = 0;
    // 已經有別的指標按著（兩指縮放、拖圖時又放一根手指、手指按著時用筆或滑鼠）：這一下不問圖層、不算點一下，照樣給圖表
    pressed.delete(e.pointerId);
    const others = pressed.size > 0 || !e.isPrimary;
    pressed.add(e.pointerId);
    if (others) { tapCandidate = undefined; return; }
    // 滑鼠只問左鍵（右鍵、中鍵照原本的）
    if (e.button !== 0) { tapCandidate = undefined; return; }
    const p = pointerOf(e);
    if (!p || !inPane(e, p)) return;
    for (const entry of topDown()) {
      const layer = entry.layer;
      if (!layer.pointerDown || !safe(layer, 'pointerDown', () => layer.pointerDown!(p), false)) continue;
      claim = { layer, pointerId: e.pointerId, kind: p.kind };
      swallowUntil = Number.POSITIVE_INFINITY;
      tapCandidate = undefined;
      // 滑鼠：取消 pointerdown 的預設動作，瀏覽器就不送相容的 mousedown、mousemove、mouseup 給圖表；焦點自己放回圖上（快捷鍵）
      e.preventDefault();
      holder.focus({ preventScroll: true });
      window.addEventListener('pointermove', onClaimedMove, true);
      window.addEventListener('pointerup', onClaimedUp, true);
      window.addEventListener('pointercancel', onClaimedCancel, true);
      window.addEventListener('blur', cancelClaim);
      leaveAll();
      hooks.claimed();
      return;
    }
    tapCandidate = { pointerId: e.pointerId, x: p.x, y: p.y, t: e.timeStamp, kind: p.kind };
  };
  const onPointerMove = (e: PointerEvent) => {
    if (claim) return;
    const tc = tapCandidate;
    if (tc && tc.pointerId === e.pointerId) {
      const p = pointerOf(e);
      const slop = tc.kind === 'mouse' ? TAP_SLOP.mouse : TAP_SLOP.touch;
      if (!p || Math.hypot(p.x - tc.x, p.y - tc.y) > slop) tapCandidate = undefined;
    }
    // 游標停著（沒按）：問每一層指到什麼，圖表的 hitTest 照這個換游標
    if (e.buttons !== 0 || e.pointerType === 'touch') return;
    const p = pointerOf(e);
    let cursor: string | undefined;
    if (!p || !inPane(e, p)) { leaveAll(); return; }
    hovering = true;
    for (const entry of topDown()) {
      const layer = entry.layer;
      if (!layer.hover) continue;
      cursor = safe(layer, 'hover', () => layer.hover!(p), undefined);
      if (cursor) break;
    }
    hoverCursor = cursor;
  };
  const onPointerUp = (e: PointerEvent) => {
    const tc = tapCandidate;
    if (!tc || tc.pointerId !== e.pointerId || claim) return;
    tapCandidate = undefined;
    // 滑鼠放開的不是左鍵（左右鍵一起按）：不算點一下
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const p = pointerOf(e);
    if (!p) return;
    // 手指與觸控筆：範圍大一點、要很快放開（長按是十字線）
    const slop = tc.kind === 'mouse' ? TAP_SLOP.mouse : TAP_SLOP.touch;
    if (Math.hypot(p.x - tc.x, p.y - tc.y) > slop) return;
    if (tc.kind !== 'mouse' && e.timeStamp - tc.t > TAP_MS) return;
    for (const entry of topDown()) {
      const layer = entry.layer;
      if (layer.tap && safe(layer, 'tap', () => layer.tap!(p), false)) return;
    }
  };
  /** 離開整個面板（捕獲階段也會看到裡面每個元素的 pointerleave，只認面板自己的）。 */
  const onRootLeave = (e: PointerEvent) => { if (e.target === root) leaveAll(); };
  const onPointerCancel = (e: PointerEvent) => { if (tapCandidate?.pointerId === e.pointerId) tapCandidate = undefined; };
  /** 拿走的這一下的滑鼠、觸控事件不交給圖表（在 root 的捕獲階段攔下，圖表的元素在 holder 裡面）。 */
  const swallow = (e: Event) => {
    if (performance.now() >= swallowUntil) return;
    if (!chart.chartElement().contains(e.target as Node | null)) return;
    e.stopPropagation();
    // 圖表平常自己擋觸控的捲動；攔下之後要由這裡擋，否則瀏覽器開始捲頁面、送 pointercancel
    if (claim && e.type === 'touchmove' && e.cancelable) e.preventDefault();
    // 拿走的那一下放開：擋掉 touchend 的預設動作，瀏覽器才不補送相容的滑鼠事件給圖表（沒有 sourceCapabilities 的 Safari 會當成真的滑鼠）
    if (e.type === 'touchend' && e.cancelable) e.preventDefault();
    // 放開之後的最後一個觸控事件到了，就不用再攔
    if (!claim && (e.type === 'touchend' || e.type === 'touchcancel') && (e as TouchEvent).touches.length === 0) swallowUntil = 0;
  };
  const SWALLOWED = ['mousedown', 'mousemove', 'mouseup', 'touchstart', 'touchmove', 'touchend', 'touchcancel'] as const;
  const listen = (on: boolean) => {
    const method = on ? 'addEventListener' : 'removeEventListener';
    root[method]('pointerdown', onPointerDown as EventListener, true);
    root[method]('pointermove', onPointerMove as EventListener, true);
    root[method]('pointerup', onPointerUp as EventListener, true);
    root[method]('pointercancel', onPointerCancel as EventListener, true);
    root[method]('pointerleave', onRootLeave as EventListener, true);
    window[method]('pointerup', onAnyRelease as EventListener, true);
    window[method]('pointercancel', onAnyRelease as EventListener, true);
    if (!on) pressed.clear();
    for (const type of SWALLOWED) root[method](type, swallow, { capture: true, passive: false });
  };

  const surface: ChartSurface<HTMLElement, CanvasRenderingContext2D> = {
    overlay,
    layout,
    addLayer(layer, z = 0) {
      if (disposed) return () => {};
      const entry: Entry = { layer, z, order: order++ };
      entries = [...entries, entry].sort((a, b) => a.z - b.z || a.order - b.order);
      attach();
      const d = data;
      if (d && layer.dataChanged) safe(layer, 'dataChanged', () => layer.dataChanged!(d, { kind: 'all' }), undefined);
      // 已經有畫面的話先給一次，下一格就畫得出來
      if (view && layer.viewChanged) { const v = view; safe(layer, 'viewChanged', () => layer.viewChanged!(v), undefined); }
      const today = hooks.today();
      if (today && layer.todayChanged) safe(layer, 'todayChanged', () => layer.todayChanged!(today), undefined);
      requestUpdate?.();
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        if (claim?.layer === layer) cancelClaim();
        entries = entries.filter((x) => x !== entry);
        if (entries.length === 0) detach();
        else requestUpdate?.();
      };
    },
    data: () => data,
    view: () => (attached ? refreshView() : undefined),
    today: () => hooks.today(),
    requestDraw: () => { requestUpdate?.(); },
  };

  return {
    surface,
    setData(next, change) {
      // 整段換了、或多了一根：自己第幾根在圖上第幾格要重算（只有最後一根跳動時不用）
      if (change.kind === 'all' || (next?.bars.length ?? 0) !== barCount) mapStale = true;
      barCount = next?.bars.length ?? 0;
      data = next;
      if (!next) { view = undefined; viewKey = ''; }
      if (!attached) return;
      if (next) for (const e of [...entries]) if (e.layer.dataChanged) safe(e.layer, 'dataChanged', () => e.layer.dataChanged!(next, change), undefined);
      // 跳動（tail）時圖表因為 K 棒變了本來就會重畫這一格，圖層跟著畫；其他的要請它整張重排
      if (change.kind !== 'tail') requestUpdate?.();
    },
    logicalsChanged() {
      mapStale = true;
      requestUpdate?.();
    },
    todayChanged(today) {
      for (const e of [...entries]) if (e.layer.todayChanged) safe(e.layer, 'todayChanged', () => e.layer.todayChanged!(today), undefined);
    },
    keyDown(e) {
      if (!attached) return false;
      const k: SurfaceKey = { key: e.key, code: e.code, shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey, meta: e.metaKey, repeat: e.repeat };
      for (const entry of topDown()) {
        const layer = entry.layer;
        if (layer.keyDown && safe(layer, 'keyDown', () => layer.keyDown!(k), false)) return true;
      }
      return false;
    },
    keyUp(e) {
      if (!attached) return;
      const k: SurfaceKey = { key: e.key, code: e.code, shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey, meta: e.metaKey, repeat: e.repeat };
      for (const entry of topDown()) {
        const layer = entry.layer;
        if (layer.keyUp) safe(layer, 'keyUp', () => layer.keyUp!(k), undefined);
      }
    },
    active: () => attached,
    dispose() {
      if (disposed) return;
      cancelClaim();
      disposed = true;
      detach();
      entries = [];
      overlay.remove();
    },
  };
}
