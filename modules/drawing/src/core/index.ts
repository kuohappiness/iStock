// 畫線核心（畫線第 4 段，docs/tasks/drawing.md；設計 docs/plans/drawing.md 第 5 節、6.1、6.4）：每張 K 線圖一個，第一次要畫線時才載入（DR-4-7）。
// - 畫：圖面的 draw 畫這一檔看得到的每一條線（scene.ts：資料變了才擺、畫面變了只乘加、同樣子的一次畫）；
//   drawTop（十字線那一張，游標一動就重畫）只畫滑鼠指著、選取中的那一條（光暈、端點）、畫到一半的那一條與游標旁的價格。
// - 工具：點兩下（起點、終點）或按住拖過去畫；水平線點一下。吸附開高低收與其他線的端點（💡 8 點以內），Alt 暫停、Shift 水平或 45 度。
// - 選取：移上去變亮、點了選取；拖整條、拖端點（沒離開原本那根 K 棒就保留原本的時間，DR-4-6）；鎖定的不能拖、不能刪。
//   拖的時候只改「拖到一半的那一條」（shared.ts，同一檔的兩張圖同一格跟著動），放開才存、才送伺服器。
// - 鍵盤：Delete 刪除、Esc（先丟畫到一半的、再取消工具、再取消選取）、Ctrl＋Z／Ctrl＋Y（每檔 100 步）、Ctrl＋C／Ctrl＋V。
// - 線的文字、畫了線的代號不寫 console；底層丟錯只記種類（scene.ts 的 reportOnce）。
// - 觸控（第 6 段，設計 6.2、6.3）：手指與筆只在選了工具、或按在選取中的線上時才拿走（其他照圖表：拖是拖圖、長按十字線，點一下線才選取）；
//   起步門檻和圖面的點一下一樣（手指與筆 10 點、滑鼠 4 點），點一下選取時手晃一點不會變成拖線；選取中的線端點的可點範圍 44 點。
//   畫到一半放上第二根手指（捏合）：丟掉畫到一半的、工具還在。沒接鍵盤時「取消」「完成」兩顆（touch.ts）。
//   手機（layout phone）只畫線與點一下選取：選了出現「隱藏／刪除」，可以復原，其他線退成 60%；不能畫、不能拖。
import {
  basisConverter, checkDrawing, formatPct, formatPrice, isFixedPrice, localParts, MIN_DRAW_PX, parseInstrumentId, pointAt, slotView, splitSlot,
  SURFACE_TAP, tradingMinuteAxis, venueSchedule,
} from '@istock/sdk';
import type {
  ChartSurface, CorporateAction, DeviceData, Drawing, DrawingContext, DrawingPoint, InstrumentId, PriceBasis, SlotView, SurfaceChange, SurfaceData,
  SurfaceFrame, SurfaceKey, SurfaceLabel, SurfaceLayer, SurfacePointer, SurfaceView, TradingMinuteAxis, ViewPrices,
} from '@istock/sdk';
import { newDrawingId } from '../store/store.ts';
import type { DrawingStore } from '../store/store.ts';
import { toolOf } from '../tools/index.ts';
import { tuning } from '../tuning.ts';
import { Batches, distanceTo, place, project, projection, reportOnce, visibleOn } from './scene.ts';
import type { Item, Placement, Projection } from './scene.ts';
import { clipboardDrawing, copyDrawing, draftOf, draftsFor, onDraft, pushStep, setDraft, takeRedo, takeUndo } from './shared.ts';
import type { Step } from './shared.ts';
import { createTouchUi } from './touch.ts';

/** 💡 吸附：游標離開高低收、其他線的端點這麼多點以內。 */
export const SNAP_PX = 8;
/** 💡 指到線：離線這麼多點以內（端點 6 點）。手指與筆：線 16 點；選取中的線的端點 22 點（可點範圍 44 點，設計 6.2）。 */
const HIT_PX = 5;
const HANDLE_PX = 6;
const TOUCH_HIT_PX = 16;
const TOUCH_HANDLE_PX = 22;
/**
 * 按著移動超過這麼多點才算「按住拖過去」（不然是點一下，等第二下）；拖線也一樣。和圖面判斷點一下用同一組（SURFACE_TAP）：
 * 滑鼠 4 點，手指與筆 10 點（手指點一下選取中的線，晃幾點不會送一筆修改；backlog 第 4 段留給第 6 段）。
 */
export const dragSlop = (kind: SurfacePointer['kind']): number => (kind === 'mouse' ? SURFACE_TAP.slop.mouse : SURFACE_TAP.slop.touch);
/** 💡 手機選取時，其他線退成這麼淡（設計 6.3、P11-O）。 */
export const PHONE_DIM = 0.6;

export type ToolKind = 'trend' | 'hline' | 'ray';

export interface CoreState {
  tool: ToolKind | undefined;
  sticky: boolean;
  /** 這一檔藏起來的線有幾條。 */
  hidden: number;
  selected: string | undefined;
}

export interface CoreEnv {
  surface: ChartSurface<HTMLElement, CanvasRenderingContext2D>;
  data: DeviceData;
  store: DrawingStore;
  layout: 'phone' | 'desktop';
  /** 工具、選取、藏起來的條數變了（工具列跟著換）。 */
  onState?(state: CoreState): void;
}

export interface Core extends SurfaceLayer<CanvasRenderingContext2D> {
  /** via：從工具列點的是滑鼠、手指還是筆（手指與筆畫時出現「取消」「完成」）。 */
  setTool(kind: ToolKind | undefined, sticky?: boolean, via?: SurfacePointer['kind']): void;
  state(): CoreState;
  /** 這一檔藏起來的線全部顯示（一步，可以上一步）。 */
  showHidden(): void;
  /** 給測試看：這一檔擺好的每一條線的端點在畫面上的位置（CSS 像素）。不帶線的文字。 */
  inspect(): Inspection;
  dispose(): void;
}

export interface Inspection {
  instrument: InstrumentId | undefined;
  tool: ToolKind | undefined;
  selected: string | undefined;
  creating: boolean;
  /** 上一下是滑鼠、手指還是筆。 */
  input: SurfacePointer['kind'];
  items: { id: string; kind: string; anchors: ({ x: number; y: number } | undefined)[]; visible: boolean }[];
  /** 選取中的那一條在時間軸上的標籤（日期、時間；不是線的文字）。 */
  timeLabels: string[];
}

const axes = new Map<string, TradingMinuteAxis>();
const axisFor = (venue: string): TradingMinuteAxis => {
  let axis = axes.get(venue);
  if (!axis) { axis = tradingMinuteAxis(venueSchedule(venue as never)); axes.set(venue, axis); }
  return axis;
};

interface ModelPoint extends DrawingPoint {
  /** 吸到什麼（游標旁的提示）。 */
  label?: string;
  /** 在畫面上的位置（CSS 像素，按下的那一刻）。 */
  sx?: number;
  sy?: number;
  /** 在圖上的位置（第幾根、看的那種圖的實際價格）：畫到一半縮放、捲動、價格軸變了，第一點照這個換回畫面（查核第 2 輪建議 2）。 */
  vx?: number;
  vp?: number;
}

interface Creating {
  kind: ToolKind;
  points: ModelPoint[];
  /** 正在動的那一點（終點，或水平線那一點）。 */
  cursor: ModelPoint | undefined;
  /** 按著（第一下還沒放開，或第二下）。 */
  pressed: boolean;
  start: { x: number; y: number };
  moved: boolean;
  /** 點一下放開之後的第二下。 */
  second: boolean;
}

interface Drag {
  id: string;
  /** line 是整條，數字是第幾個端點。 */
  part: 'line' | number;
  original: Drawing;
  start: { x: number; y: number; slot: number; price: number };
  anchors: { x: number; price: number }[];
  current: Drawing;
  /** 移動超過 dragSlop（滑鼠 4 點、手指與筆 10 點）才開始拖（點一下選取時手抖一點不改線）。 */
  moved: boolean;
  /** 按在端點旁邊時，按下的位置離端點多遠（拖的時候扣掉，端點不會一按就跳到游標上）。 */
  offset: { x: number; y: number };
}

const SNAP_TEXT: Record<string, string> = { open: '吸附開盤價', high: '吸附最高價', low: '吸附最低價', close: '吸附收盤價' };

export function createCore(env: CoreEnv): Core {
  const { surface, data: device, store } = env;
  let data: SurfaceData | undefined;
  let instrument: InstrumentId | undefined;
  let venue = '';
  let place0: Placement | undefined;
  let actions: { instrument: InstrumentId; list: readonly CorporateAction[] } | undefined;
  let actionsWanted: InstrumentId | undefined;
  let offAction: (() => void) | undefined;
  let offDraft: (() => void) | undefined;
  /** 這一檔擺好的線（id → 擺好的；擺不上去的沒有）。 */
  let items = new Map<string, Item>();
  let order: Item[] = [];
  let pr: Projection | undefined;
  let tool: ToolKind | undefined;
  let sticky = false;
  let creating: Creating | undefined;
  let drag: Drag | undefined;
  let selected: string | undefined;
  let hover: { id: string; part: 'line' | number } | undefined;
  let pointer: { x: number; y: number; shift: boolean; alt: boolean } | undefined;
  let mods = { shift: false, alt: false };
  let labels: { key: string; price: readonly SurfaceLabel[]; time: readonly SurfaceLabel[] } = { key: '', price: [], time: [] };
  let palette: Record<string, string> = {};
  let paletteAt = -1;
  const batches = new Batches();
  let disposed = false;
  /** 上一下是滑鼠、手指還是筆（工具列或圖上按的）：決定拖的起步門檻、要不要出「取消」「完成」。 */
  let input: SurfacePointer['kind'] = 'mouse';

  const disabled = () => venue === 'TAIFEX' || venue === '';
  /** 能畫、能拖、能改（電腦與 iPad）。 */
  const interactive = () => env.layout === 'desktop' && !disabled();
  /** 能點一下選取（手機也可以，選了只能隱藏、刪除）。 */
  const selectable = () => !disabled();
  const phone = () => env.layout === 'phone';

  // ── 擺線 ──────────────────────────────────────────────────────────
  const viewBasis = (): PriceBasis => (data?.adjusted ? 'adjusted' : 'raw');
  const needsActions = (d: Drawing) => !isFixedPrice(d) && (d.basis !== 'raw' || viewBasis() !== 'raw');
  const actionsReady = () => actions !== undefined && actions.instrument === instrument;
  /** 看的是還原圖、除權息清單還沒到：不能換算，這時不能畫、不能拖（存的原始價格會錯；查核第 1 輪必修 5）。 */
  const blocked = () => viewBasis() !== 'raw' && !actionsReady();
  /** 除權息清單拿不到：這一檔隔一段時間自己再拿（不等跳動、也不每次跳動都拿；換別檔馬上拿；查核第 2 輪必修 1）。 */
  let actionsFailed: { instrument: InstrumentId; at: number } | undefined;
  let actionsTimer: ReturnType<typeof setTimeout> | undefined;

  const buildPlacement = (): Placement | undefined => {
    if (!data || !data.bars.length || disabled()) return undefined;
    try {
      const axis = axisFor(venue);
      const slots: SlotView = slotView(axis, data.interval, data.bars.map((b) => b.start));
      const ctx: DrawingContext = { axis, basis: basisConverter(axis, { actions: actionsReady() ? actions!.list : [] }) };
      const bars = data.bars;
      let cached: ViewPrices | undefined;
      const prices = {} as ViewPrices;
      // 開高低收只在有吸附的線要擺的時候才拿（一般的線用不到）
      for (const key of ['open', 'high', 'low', 'close'] as const) {
        Object.defineProperty(prices, key, { enumerable: true, get: () => (cached ??= {
          open: bars.map((b) => b.open), high: bars.map((b) => b.high), low: bars.map((b) => b.low), close: bars.map((b) => b.close),
        })[key] });
      }
      return { slots, ctx, viewBasis: viewBasis(), prices, scale: 10 ** data.priceDecimals };
    } catch (error) {
      reportOnce('slots', error);
      return undefined;
    }
  };

  const effective = (d: Drawing): Drawing => draftOf(d.id) ?? (drag?.id === d.id ? drag.current : d);

  const placeOne = (d: Drawing): Item | undefined => {
    if (!place0 || d.instrument !== instrument) return undefined;
    if (needsActions(d) && !actionsReady()) return undefined;
    return place(effective(d), place0);
  };

  /** 整檔重擺（資料變了、線變了、除權息清單到了）。 */
  const replaceAll = () => {
    items = new Map();
    if (instrument && place0) {
      const seen = new Set<string>();
      for (const d of store.list(instrument)) {
        seen.add(d.id);
        const item = placeOne(d);
        if (item) items.set(d.id, item);
      }
      // 別張圖正在拖、store 裡還沒有的（不會有；保險）
      for (const d of draftsFor(instrument)) if (!seen.has(d.id)) { const item = placeOne(d); if (item) items.set(d.id, item); }
    }
    order = [...items.values()];
    if (selected && !items.has(selected) && !store.get(selected)) selected = undefined;
    if (hover && !items.has(hover.id)) hover = undefined;
    labels = { key: '', price: [], time: [] };
    notify();
  };

  const replaceOne = (id: string) => {
    const d = store.get(id) ?? draftOf(id);
    const item = d ? placeOne(d) : undefined;
    if (item) items.set(id, item); else items.delete(id);
    order = [...items.values()];
    labels = { key: '', price: [], time: [] };
  };

  let lastState = '';
  const notify = () => {
    const state = core.state();
    const key = `${state.tool}|${state.sticky}|${state.hidden}|${state.selected}|${creating !== undefined}|${input}|${interactive()}`;
    if (key === lastState) return;
    lastState = key;
    try { env.onState?.(state); } catch (error) { reportOnce('onState', error); }
    renderBar();
    renderTouch();
  };

  const loadActions = () => {
    if (!instrument || actionsWanted === instrument) return;
    if (actionsFailed?.instrument === instrument && performance.now() - actionsFailed.at < tuning.actionsRetryMs) return;
    const id = instrument;
    actionsWanted = id;
    offAction?.();
    offAction = device.onAction(id, () => { actionsWanted = undefined; loadActions(); });
    device.actions(id).then((list) => {
      if (disposed || instrument !== id) return;
      if (actionsFailed?.instrument === id) actionsFailed = undefined;
      actions = { instrument: id, list };
      place0 = buildPlacement();
      replaceAll();
      surface.requestDraw();
    }, () => {
      // 隔 tuning.actionsRetryMs（30 秒）自己再拿一次（收盤後、離線時沒有跳動也會拿）
      if (disposed || actionsWanted !== id) return;
      actionsWanted = undefined;
      actionsFailed = { instrument: id, at: performance.now() };
      clearTimeout(actionsTimer);
      actionsTimer = setTimeout(() => {
        actionsTimer = undefined;
        if (disposed || instrument !== id) return;
        actionsFailed = undefined;
        loadActions();
      }, tuning.actionsRetryMs);
    });
  };

  const offStore = store.onChange((changed) => {
    if (!instrument || !changed.has(instrument)) return;
    replaceAll();
    // 選取中的那一條被刪掉、藏起來（上一步、別台）：取消選取，Delete 才不會刪到看不到的線
    const sel = selected ? store.get(selected) : undefined;
    if (selected && (!sel || sel.hidden)) select(undefined);
    renderBar(); // 鎖定、改固定價格之後按鈕跟著換（另一台改的也是）
    renderTouch(); // 手機：別台鎖定、解鎖之後「刪除」能不能按跟著換
    surface.requestDraw();
  });

  // ── 畫面上的座標 ────────────────────────────────────────────────────
  const scaleOf = () => (data ? 10 ** data.priceDecimals : 1);

  /** 游標（CSS 像素）→ 要存的錨點；吸附開高低收與其他線的端點（Alt 不吸），Shift 照前一點畫水平或 45 度。 */
  const pointFrom = (x: number, y: number, flags: { shift: boolean; alt: boolean }, from?: { x: number; y: number }, exclude?: string): (ModelPoint & { sx: number; sy: number }) | undefined => {
    const view = surface.view();
    if (!view || !place0 || !data || blocked()) return undefined;
    let sx = x;
    let sy = y;
    if (flags.shift && from) {
      const dx = x - from.x;
      const dy = y - from.y;
      if (Math.abs(dy) < Math.abs(dx) * Math.tan(Math.PI / 8)) sy = from.y;
      else sy = from.y + Math.sign(dy) * Math.abs(dx);
    } else if (!flags.alt) {
      const snapped = magnet(view, x, y, exclude);
      if (snapped) return snapped;
    }
    try {
      const slot = view.slotAt(sx);
      const price = view.priceAt(sy);
      if (price === undefined || !Number.isFinite(slot)) return undefined;
      const units = Math.max(price * scaleOf(), 1);
      const pt = pointAt(place0.slots, slot, units, place0.viewBasis, place0.ctx);
      return pt ? { t: pt.t, p: pt.p, sx, sy, vx: slot, vp: price } : undefined;
    } catch (error) {
      reportOnce('pointAt', error);
      return undefined;
    }
  };

  const magnet = (view: SurfaceView, x: number, y: number, exclude?: string): (ModelPoint & { sx: number; sy: number }) | undefined => {
    if (!place0 || !data) return undefined;
    const S = scaleOf();
    let best: (ModelPoint & { sx: number; sy: number }) | undefined;
    let bestD = SNAP_PX + 1e-9;
    // 其他線的端點：存一模一樣的錨點（兩條線真的接在一起）
    for (const item of order) {
      if (item.drawing.id === exclude || item.drawing.hidden) continue;
      item.anchors.forEach((a, j) => {
        if (!Number.isFinite(a.x)) return;
        const ax = view.xOf(a.x);
        const ay = view.yOf(a.price);
        if (ay === undefined) return;
        const d = Math.hypot(ax - x, ay - y);
        if (d < bestD) {
          const p = item.drawing.points[j]!;
          if (p.t === undefined) return;
          bestD = d;
          best = { t: p.t, p: p.p, ...(p.snap ? { snap: { ...p.snap } } : {}), sx: ax, sy: ay, vx: a.x, vp: a.price, label: '吸附端點' };
        }
      });
    }
    // K 棒的開高低收
    const i = splitSlot(view.slotAt(x)).index;
    const bar = data.bars[i];
    if (bar && Math.abs(view.xOf(i) - x) <= Math.max(SNAP_PX, view.barSpacing / 2)) {
      for (const at of ['high', 'low', 'open', 'close'] as const) {
        const real = bar[at] / S;
        const by = view.yOf(real);
        if (by === undefined) continue;
        const d = Math.abs(by - y);
        if (d < bestD) {
          try {
            const pt = pointAt(place0.slots, i, bar[at], place0.viewBasis, place0.ctx);
            if (!pt) continue;
            bestD = d;
            best = { t: pt.t, p: pt.p, snap: { at, span: data.interval }, sx: view.xOf(i), sy: by, vx: i, vp: real, label: SNAP_TEXT[at]! };
          } catch (error) { reportOnce('snap', error); }
        }
      }
    }
    return best;
  };

  /** 一條線在畫面上的每一段（CSS 像素）。 */
  const screenOf = (item: Item) => (pr ? project(item, pr) : []);

  /** 游標指到哪一條、哪裡（端點優先：選取中的那條的端點、再來是線）。 */
  const hitTest = (x: number, y: number, touch = false): { id: string; part: 'line' | number } | undefined => {
    const view = surface.view();
    if (!view || !pr || !data) return undefined;
    const sel = selected ? items.get(selected) : undefined;
    if (sel && visibleOn(sel, data.interval, pr)) {
      for (let j = 0; j < sel.anchors.length; j++) {
        const a = sel.anchors[j]!;
        if (!Number.isFinite(a.x)) continue;
        const ay = view.yOf(a.price);
        if (ay !== undefined && Math.hypot(view.xOf(a.x) - x, ay - y) <= (touch ? TOUCH_HANDLE_PX : HANDLE_PX)) return { id: sel.drawing.id, part: j };
      }
    }
    let best: { id: string; part: 'line' } | undefined;
    let bestD = touch ? TOUCH_HIT_PX : HIT_PX;
    for (let k = order.length - 1; k >= 0; k--) {
      const item = order[k]!;
      if (!visibleOn(item, data.interval, pr)) continue;
      for (const s of screenOf(item)) {
        const d = distanceTo(s.line, x, y);
        if (d < bestD) { bestD = d; best = { id: item.drawing.id, part: 'line' }; }
      }
    }
    return best;
  };

  // ── 做一步（存、送伺服器、記上一步）────────────────────────────────
  /** 回傳有沒有記下一步（一筆都沒做成就不記，手機的「復原」也不出現）。 */
  const commit = (changes: Step['changes']): boolean => {
    if (!instrument) return false;
    const done: Step['changes'] = [];
    for (const c of changes) {
      if (c.after && !checkDrawing(c.after).ok) continue;
      if (!c.before && c.after) { store.create(c.after); done.push(c); }
      else if (c.before && c.after) { if (store.update(c.after) !== undefined) done.push(c); }
      else if (c.before && !c.after) { if (store.remove(c.id) !== undefined) done.push(c); }
    }
    pushStep(instrument, { changes: done });
    return done.length > 0;
  };

  /** 上一步、下一步：每條線換成 target（undefined 是刪掉；刪掉的用救回）。 */
  const applyTargets = (changes: { id: string; target: Drawing | undefined }[]) => {
    for (const { id, target } of changes) {
      const current = store.get(id);
      if (!target) { if (current) store.remove(id); continue; }
      if (current) store.update({ ...target, revision: current.revision });
      else store.restore({ drawing: target });
    }
  };

  const select = (id: string | undefined) => {
    if (selected === id) return;
    selected = id;
    labels = { key: '', price: [], time: [] };
    notify();
    surface.requestDraw();
  };

  const newDrawing = (kind: ToolKind, points: DrawingPoint[], id = newDrawingId()): Drawing | undefined => {
    const def = toolOf(kind);
    if (!def || !instrument) return undefined;
    const d = {
      type: 'annotation', v: 0, id, instrument, kind, basis: viewBasis(),
      points: points.map((p) => ({ ...(p.t === undefined ? {} : { t: p.t }), p: p.p, ...(p.snap ? { snap: { ...p.snap } } : {}) })),
      style: { ...def.style }, intervals: 'all', locked: false, hidden: false, revision: 0, updatedAt: 0,
    } as Drawing;
    return checkDrawing(d).ok ? d : undefined;
  };

  const finishCreating = () => {
    const c = creating;
    creating = undefined;
    if (!c) return;
    const d = newDrawing(c.kind, c.points);
    if (d) {
      commit([{ id: d.id, before: undefined, after: d }]);
      selected = d.id;
    }
    if (!sticky) tool = undefined;
    lastState = ''; // 畫到一半 → 畫好：「取消」的說明跟著換
    notify();
    surface.requestDraw();
  };

  // ── 拖 ──────────────────────────────────────────────────────────────
  const dragTo = (x: number, y: number, flags: { shift: boolean; alt: boolean }) => {
    const g = drag;
    const view = surface.view();
    if (!g || !view || !place0 || !instrument || blocked()) return;
    if (!g.moved) {
      if (Math.hypot(x - g.start.x, y - g.start.y) <= dragSlop(input)) return;
      g.moved = true;
    }
    x -= g.offset.x;
    y -= g.offset.y;
    const S = scaleOf();
    const d0 = g.original;
    let next: Drawing;
    if (g.part === 'line') {
      const slot = view.slotAt(x);
      const price = view.priceAt(y);
      if (price === undefined) return;
      // 整條一起移整數根（每個錨點在自己那一根裡的位置不變；沒移到別根就保留時間，查核第 1 輪建議）
      const dSlot = Math.round(slot - g.start.slot);
      const dPrice = price - g.start.price;
      const points = d0.points.map((p, j) => movePoint(p, g.anchors[j]!, dSlot, dPrice, S));
      if (points.some((p) => !p)) return;
      next = { ...d0, points: points as DrawingPoint[] };
    } else {
      const j = g.part;
      const other = g.anchors[j === 0 ? 1 : 0];
      const from = other && Number.isFinite(other.x) ? { x: view.xOf(other.x), y: view.yOf(other.price) ?? 0 } : undefined;
      const pt = pointFrom(x, y, flags, from, d0.id);
      if (!pt) return;
      const original = d0.points[j]!;
      const a = g.anchors[j]!;
      // 沒離開原本那根 K 棒：保留原本的時間（DR-4-6）。吸附在別的週期的錨點（日 K 吸高點、在 5 分 K 擺在最高那一根）
      // 不保留：拿掉吸附之後會擺回 t 那一根，橫著跳（查核第 2 輪必修 2）
      let t = pt.t ?? original.t;
      if (!pt.snap && sameBar(original, a) && splitSlot(view.slotAt(pt.sx)).index === splitSlot(a.x).index) t = original.t;
      const point: DrawingPoint = isFixedPrice(d0) || t === undefined ? { p: pt.p } : { t, p: pt.p, ...(pt.snap ? { snap: pt.snap } : {}) };
      const points = d0.points.map((p, k) => (k === j ? point : p));
      next = { ...d0, points };
      // 拖到和另一端疊在一起：照實際會擺的位置量，短於 MIN_DRAW_PX 不收（查核第 1 輪必修 7、第 2 輪必修 3）
      if (tooShort(next)) return;
    }
    if (!checkDrawing(next).ok) return;
    g.current = next;
    setDraft(instrument, g.id, next);
  };

  /** 錨點照 t 擺（不看吸附）會不會在它現在擺的那一根（a.x）：吸附在別的週期的，在細週期上擺在最高、最低那一根，不一定是 t 那一根。 */
  const sameBar = (p: DrawingPoint, a: { x: number }): boolean => {
    if (!place0 || p.t === undefined || !Number.isFinite(a.x)) return false;
    return splitSlot(place0.slots.slotOf(p.t)).index === splitSlot(a.x).index;
  };

  /** 畫到一半的這幾點能不能存成一條線（放開時與「完成」共用；和前一點同一個位置、或畫面上太短的不算；同一點的檢查是保險，太短已經擋得掉）。 */
  const drawable = (kind: ToolKind, pts: DrawingPoint[]): Drawing | undefined => {
    const def = toolOf(kind)!;
    if (pts.length !== def.points) return undefined;
    const last = pts.at(-1)!;
    if (pts.slice(0, -1).some((p) => p.t === last.t && p.p === last.p)) return undefined;
    const d = newDrawing(kind, pts);
    return d && !(def.points >= 2 && tooShort(d)) ? d : undefined;
  };
  /** 線在畫面上兩端短於 MIN_DRAW_PX（照實際會擺的位置）：存了會一直看不到。 */
  const tooShort = (d: Drawing): boolean => {
    const view = surface.view();
    const item = view && place0 && d.points.length >= 2 ? place(d, place0) : undefined;
    const [a, b] = item?.anchors ?? [];
    if (!view || !a || !b || !Number.isFinite(a.x) || !Number.isFinite(b.x)) return false;
    const ya = view.yOf(a.price);
    const yb = view.yOf(b.price);
    if (ya === undefined || yb === undefined) return false;
    return Math.hypot(view.xOf(a.x) - view.xOf(b.x), ya - yb) < MIN_DRAW_PX;
  };

  /** 整條拖：每個錨點移 dSlot 根、dPrice（看的那種圖的實際價格）；沒離開原本那根就保留時間。 */
  const movePoint = (p: DrawingPoint, a: { x: number; price: number }, dSlot: number, dPrice: number, S: number): DrawingPoint | undefined => {
    if (!place0) return undefined;
    const fixed = p.t === undefined;
    if (fixed) return { p: Math.max((a.price + dPrice) * S, 1) };
    const x = a.x + dSlot;
    const keepTime = dSlot === 0 && sameBar(p, a);
    try {
      const moved = pointAt(place0.slots, x, Math.max((a.price + dPrice) * S, 1), place0.viewBasis, place0.ctx);
      if (!moved) return undefined;
      if (dSlot === 0 && dPrice === 0) return p;
      if (keepTime) {
        // 時間不變：價格照原本那一刻換回原始價格
        const again = pointAt(place0.slots, a.x, Math.max((a.price + dPrice) * S, 1), place0.viewBasis, place0.ctx);
        return again ? { t: p.t!, p: again.p } : undefined;
      }
      return { t: moved.t, p: moved.p };
    } catch (error) {
      reportOnce('move', error);
      return undefined;
    }
  };

  const endDrag = (keep: boolean) => {
    const g = drag;
    drag = undefined;
    if (!g || !instrument) return;
    if (keep && g.moved && JSON.stringify(g.current) !== JSON.stringify(g.original)) commit([{ id: g.id, before: g.original, after: g.current }]);
    setDraft(instrument, g.id, undefined);
    replaceOne(g.id);
    surface.requestDraw();
  };

  // ── 選取的小工具列（第 5 段照 P11-O 換成浮動的）──────────────────────
  const bar = document.createElement('div');
  bar.className = 'dr-bar';
  bar.hidden = true;
  surface.overlay.append(bar);
  const button = (text: string, title: string, act: () => void, disabled = false) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.title = title;
    b.disabled = disabled;
    b.addEventListener('pointerdown', (e) => e.stopPropagation());
    b.addEventListener('click', (e) => { e.stopPropagation(); act(); });
    return b;
  };
  const edit = (change: (d: Drawing) => Drawing): boolean => {
    const d = selected ? store.get(selected) : undefined;
    if (!d) return false;
    const next = change(structuredClone(d) as Drawing);
    return commit([{ id: d.id, before: d, after: next }]);
  };
  // 觸控的按鈕（touch.ts）：iPad 的「取消」「完成」、手機的「隱藏／刪除」與「復原」
  const touchUi = createTouchUi(surface.overlay, {
    done: () => { finishTouch(); },
    cancel: () => { escape(); },
    hide: () => {
      const d = selected ? store.get(selected) : undefined;
      if (!d || !edit((x) => ({ ...x, hidden: true }))) return false;
      select(undefined);
      return true;
    },
    remove: () => removeSelected(),
    undo: () => { undoRedo(false); },
  });
  const renderTouch = () => {
    const d = phone() && selected ? store.get(selected) : undefined;
    touchUi.render({
      drawing: interactive() && tool !== undefined && input !== 'mouse',
      creating: creating !== undefined,
      phoneSelected: d && selectable() ? { locked: d.locked } : undefined,
    });
  };
  /** 「完成」：放掉工具（連續畫也結束）。畫到一半的只有點下去的點才算（點數夠了就存，和放開時一樣的檢查）；
   *  不拿游標當最後一點：手指放開的晃動、Pencil 懸空移去按「完成」的路上，都不是使用者要的終點（查核第 6 段第 2 輪必修 1）。 */
  const finishTouch = () => {
    const c = creating;
    creating = undefined;
    if (c) {
      const def = toolOf(c.kind)!;
      const d = c.points.length >= def.points ? drawable(c.kind, c.points.slice(0, def.points)) : undefined;
      if (d) {
        commit([{ id: d.id, before: undefined, after: d }]);
        selected = d.id;
      }
    }
    core.setTool(undefined);
  };
  /** Esc 與「取消」：先丟畫到一半的、再放掉工具、再取消選取。用掉了回 true。 */
  const escape = (): boolean => {
    if (drag) { endDrag(false); return true; }
    if (creating) { creating = undefined; notify(); surface.requestDraw(); return true; }
    if (tool) { core.setTool(undefined); return true; }
    if (selected) { select(undefined); return true; }
    return false;
  };
  const renderBar = () => {
    const d = selected ? store.get(selected) : undefined;
    if (!d || !interactive()) { bar.hidden = true; bar.replaceChildren(); return; }
    bar.hidden = false;
    const buttons = [
      button(d.locked ? '解鎖' : '鎖定', d.locked ? '解除鎖定' : '鎖定：不能拖、不能刪', () => edit((x) => ({ ...x, locked: !x.locked }))),
      button('隱藏', '隱藏這條線', () => { edit((x) => ({ ...x, hidden: true })); select(undefined); }),
    ];
    if (d.kind === 'hline') {
      buttons.push(button(isFixedPrice(d) ? '跟著 K 棒' : '固定價格', isFixedPrice(d) ? '改成跟著 K 棒（除權息時跟著移動）' : '改成固定價格（除權息時不動）', () => toggleFixed()));
    }
    buttons.push(button('刪除', '刪除（Delete）', () => removeSelected(), d.locked));
    bar.replaceChildren(...buttons);
  };

  /** 固定價格 ↔ 跟著 K 棒：線留在這張圖上現在的位置（還原圖上除息前的線不跳；查核第 1 輪必修 4）。 */
  const toggleFixed = () => {
    const item = selected ? items.get(selected) : undefined;
    if (!item || !place0 || !data?.bars.length || blocked()) return;
    const units = Math.max(item.anchors[0]!.price * scaleOf(), 1);
    let point: DrawingPoint | undefined;
    if (item.drawing.points[0]!.t === undefined) {
      // 改成跟著 K 棒：時間放在最後一根（之後的除權息跟著移動），價格換回那一刻的原始價格
      try {
        const at = pointAt(place0.slots, data.bars.length - 1, units, place0.viewBasis, place0.ctx);
        point = at ? { t: at.t, p: at.p } : undefined;
      } catch (error) { reportOnce('fixed', error); }
    } else {
      point = { p: Math.round(units) };
    }
    if (point) edit((d) => ({ ...d, points: [point] }));
  };

  const removeSelected = (): boolean => {
    const d = selected ? store.get(selected) : undefined;
    if (!d || d.locked || !commit([{ id: d.id, before: d, after: undefined }])) return false;
    select(undefined);
    return true;
  };

  const paste = (): boolean => {
    const clip = clipboardDrawing();
    if (!clip || !instrument || disabled()) return false;
    const d = { ...clip, id: newDrawingId(), instrument, revision: 0, updatedAt: 0, locked: false, hidden: false } as Drawing;
    if (!checkDrawing(d).ok) return false;
    commit([{ id: d.id, before: undefined, after: d }]);
    select(d.id);
    return true;
  };

  const undoRedo = (redo: boolean): boolean => {
    if (!instrument) return false;
    const step = redo ? takeRedo(instrument) : takeUndo(instrument);
    if (!step) return false;
    const changes = step.changes.map((c) => ({ id: c.id, target: redo ? c.after : c.before }));
    applyTargets(redo ? changes : [...changes].reverse());
    if (selected && !store.get(selected)) select(undefined);
    return true;
  };

  // ── 畫 ──────────────────────────────────────────────────────────────
  const readPalette = () => {
    // 顏色跟著主題（樣式變數）：每 💡 1 秒最多讀一次（換主題時下一次畫就換）
    const now = performance.now();
    if (paletteAt >= 0 && now - paletteAt < 1000) return;
    paletteAt = now;
    const css = getComputedStyle(surface.overlay);
    const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
    const accent = v('--accent', 'currentColor');
    palette = {
      c1: v('--draw-c1', accent), c2: v('--draw-c2', v('--chart-ma', accent)), c3: v('--draw-c3', v('--warn', accent)), c4: v('--draw-c4', v('--text', accent)),
      up: v('--chart-up', accent), down: v('--chart-down', accent), accent, bg: v('--chart-bg', v('--bg', 'transparent')), text: v('--text', accent),
    };
  };
  const colorOf = (c: string) => palette[c] ?? palette[`c${((Number(c.slice(1)) - 1) % 4) + 1}`] ?? palette.accent ?? 'currentColor';

  const draw = (frame: SurfaceFrame<CanvasRenderingContext2D>) => {
    if (!pr || !data) return;
    readPalette();
    batches.begin();
    // 手機選取一條：其他線退成 60%（設計 6.3）
    const dim = phone() && selected && items.has(selected) ? PHONE_DIM : 1;
    for (const item of order) {
      if (!visibleOn(item, data.interval, pr)) continue;
      const s = item.drawing.style;
      const color = colorOf(s.color);
      const a = item.drawing.id === selected ? 1 : dim;
      for (const part of screenOf(item)) batches.add(color, s.width, s.dash, (part.ext ? 0.5 : 1) * a, part.line);
    }
    batches.flush(frame);
  };

  const drawTop = (frame: SurfaceFrame<CanvasRenderingContext2D>) => {
    // 手機只畫選取中的那一條（點一下選取）；移上去、畫到一半只有電腦與 iPad
    if (!pr || !data || !selectable()) return;
    const ctx = frame.context;
    const r = frame.pixelRatio.x;
    const ry = frame.pixelRatio.y;
    const highlight = (item: Item, strong: boolean) => {
      const s = item.drawing.style;
      const color = colorOf(s.color);
      const parts = screenOf(item);
      if (!parts.length) return;
      const glow = new Batches();
      glow.begin();
      for (const p of parts) glow.add(color, s.width + 4, 'solid', 0.25, p.line);
      glow.flush(frame);
      if (strong) {
        const view = pr!.view;
        ctx.fillStyle = palette.bg ?? 'transparent';
        ctx.strokeStyle = color;
        ctx.lineWidth = Math.max(1, Math.floor(r));
        for (const a of item.anchors) {
          if (!Number.isFinite(a.x)) continue;
          const y = view.yOf(a.price);
          if (y === undefined) continue;
          const half = 3.5;
          const x0 = Math.round((view.xOf(a.x) - half) * r) + 0.5;
          const y0 = Math.round((y - half) * ry) + 0.5;
          ctx.fillRect(x0, y0, Math.round(half * 2 * r), Math.round(half * 2 * ry));
          ctx.strokeRect(x0, y0, Math.round(half * 2 * r), Math.round(half * 2 * ry));
        }
      }
    };
    const sel = selected ? items.get(selected) : undefined;
    const hov = hover && hover.id !== selected ? items.get(hover.id) : undefined;
    if (hov && visibleOn(hov, data.interval, pr)) highlight(hov, false);
    if (sel && visibleOn(sel, data.interval, pr)) highlight(sel, true);
    // 畫到一半的那一條與游標旁的價格、漲跌幅
    if (creating && place0) {
      const pts = [...creating.points, ...(creating.cursor ? [creating.cursor] : [])];
      const def = toolOf(creating.kind)!;
      if (pts.length >= def.points) {
        const d = newDrawing(creating.kind, pts.slice(0, def.points), 'preview-line');
        const item = d ? place(d, place0) : undefined;
        if (item) {
          const b = new Batches();
          b.begin();
          for (const p of screenOf(item)) b.add(colorOf(def.style.color), def.style.width, def.style.dash, p.ext ? 0.5 : 1, p.line);
          b.flush(frame);
          highlight(item, true);
        }
      }
      const c = creating.cursor;
      if (c && pointer) {
        const view = pr.view;
        const first = creating.points[0];
        const priceNow = view.priceAt((c as { sy?: number }).sy ?? pointer.y);
        const parts: string[] = [];
        if (priceNow !== undefined) parts.push(formatPrice(Math.round(priceNow * scaleOf()), data.priceDecimals));
        if (first && priceNow !== undefined && def.points === 2) {
          const firstPrice = item0Price(first);
          if (firstPrice) parts.push(formatPct(((priceNow - firstPrice) / firstPrice) * 100));
        }
        if (c.label) parts.push(c.label);
        drawTag(frame, parts.join('  '), (c as { sx?: number }).sx ?? pointer.x, (c as { sy?: number }).sy ?? pointer.y, c.label !== undefined);
      }
    } else if (tool && pointer && interactive()) {
      // 選了工具、還沒按：吸附的提示
      const pt = pointFrom(pointer.x, pointer.y, mods);
      if (pt?.label) drawTag(frame, pt.label, pt.sx, pt.sy, true);
    }
  };

  /** 畫到一半的第一點：看的那種圖的實際價格。 */
  const item0Price = (p: DrawingPoint): number | undefined => {
    if (!place0) return undefined;
    if (p.t === undefined) return p.p / scaleOf();
    const v = place0.ctx.basis.affine(place0.viewBasis, p.t);
    return v ? (v.scale * p.p + v.offset) / scaleOf() : undefined;
  };

  const drawTag = (frame: SurfaceFrame<CanvasRenderingContext2D>, text: string, x: number, y: number, dot: boolean) => {
    const ctx = frame.context;
    const r = frame.pixelRatio.x;
    const ry = frame.pixelRatio.y;
    if (dot) {
      ctx.fillStyle = palette.accent ?? 'currentColor';
      ctx.beginPath();
      ctx.arc(x * r, y * ry, 3 * r, 0, Math.PI * 2);
      ctx.fill();
    }
    if (!text) return;
    ctx.font = `${Math.round(11 * r)}px ${getComputedStyle(surface.overlay).getPropertyValue('--font-num').trim() || 'monospace'}`;
    const w = ctx.measureText(text).width;
    const pad = 4 * r;
    let tx = x * r + 10 * r;
    if (tx + w + pad * 2 > frame.width) tx = x * r - 10 * r - w - pad * 2;
    const ty = Math.max(0, y * ry - 22 * ry);
    ctx.globalAlpha = 0.85;
    ctx.fillStyle = palette.bg ?? 'transparent';
    ctx.fillRect(tx, ty, w + pad * 2, 16 * ry);
    ctx.globalAlpha = 1;
    ctx.fillStyle = palette.text ?? 'currentColor';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, tx + pad, ty + 8 * ry);
  };

  // ── 軸標籤：選取中的那一條的價格與時間 ──────────────────────────────
  const axisLabels = () => {
    const sel = selected ? items.get(selected) : undefined;
    const key = sel ? `${sel.drawing.id}|${sel.anchors.map((a) => `${a.x},${a.price}`).join(';')}|${paletteAt}` : '';
    if (key === labels.key) return labels;
    if (!sel || !data) { labels = { key, price: [], time: [] }; return labels; }
    const color = palette.bg ?? 'transparent';
    const background = colorOf(sel.drawing.style.color);
    const price = sel.anchors.map((a) => ({ at: a.price, text: formatPrice(Math.round(a.price * scaleOf()), data!.priceDecimals), color, background }));
    const time = sel.anchors.flatMap((a, j) => (Number.isFinite(a.x) ? [{ at: a.x, text: timeText(a.x, sel.drawing.points[j]), color, background }] : []));
    labels = { key, price, time };
    return labels;
  };
  /** 時間軸標籤：錨點自己的時間；吸附的錨點寫它落在的那一根的開始（5 分 K 09:00 那根寫 09:00；查核第 1 輪必修 6）。 */
  const timeText = (x: number, point: DrawingPoint | undefined): string => {
    if (!place0 || !data) return '';
    try {
      const bar = data.bars[splitSlot(x).index];
      const t = point?.t !== undefined && !point.snap ? point.t : bar?.start ?? place0.slots.timeOf(Math.round(x));
      const { day, microsOfDay } = localParts(t, parseInstrumentId(data.instrument).venue);
      if (!/m$/.test(data.interval) || data.interval === '1mo') return day;
      const m = Math.floor(microsOfDay / 60e6);
      return `${day.slice(5)} ${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    } catch { return ''; }
  };

  // ── 圖層 ────────────────────────────────────────────────────────────
  const core: Core = {
    dataChanged(next: SurfaceData, change: SurfaceChange) {
      const prevInstrument = instrument;
      // 拖到一半換股、資料整段換掉（記的第幾根不對了）：先放掉，用原本的代號收掉拖到一半的那一條（另一張圖才回原位）
      if (drag && (next.instrument !== prevInstrument || change.kind === 'all')) endDrag(false);
      data = next;
      if (next.instrument !== prevInstrument) {
        instrument = next.instrument;
        try { venue = parseInstrumentId(next.instrument).venue; } catch { venue = ''; }
        creating = undefined;
        selected = undefined;
        hover = undefined;
        touchUi.clearUndo(); // 復原是這一檔的上一步
        offDraft?.();
        offDraft = disabled() ? undefined : onDraft(next.instrument, (id) => { replaceOne(id); surface.requestDraw(); });
      }
      if (!disabled()) loadActions();
      const sameCount = change.kind === 'tail' && place0 && place0.slots.count === next.bars.length;
      if (sameCount) {
        // 跳動（最後一根變了）：只重擺有吸附的線（吸的那一根可能是還沒收完的那一根）
        place0 = buildPlacement();
        let any = false;
        for (const [id, item] of items) {
          if (!item.drawing.points.some((p) => p.snap)) continue;
          const again = placeOne(store.get(id) ?? item.drawing);
          if (again) items.set(id, again); else items.delete(id);
          any = true;
        }
        if (any) { order = [...items.values()]; labels = { key: '', price: [], time: [] }; }
        return;
      }
      place0 = buildPlacement();
      replaceAll();
    },
    viewChanged(view: SurfaceView) {
      pr = projection(view);
    },
    draw,
    drawTop,
    priceLabels: () => axisLabels().price,
    timeLabels: () => axisLabels().time,
    hover(p: SurfacePointer) {
      pointer = { x: p.x, y: p.y, shift: p.shift, alt: p.alt };
      mods = { shift: p.shift, alt: p.alt };
      if (!interactive()) return undefined;
      if (creating) {
        updateCursor(p.x, p.y, mods);
        return 'crosshair';
      }
      if (tool) return 'crosshair';
      const hit = hitTest(p.x, p.y);
      const changed = hit?.id !== hover?.id || hit?.part !== hover?.part;
      hover = hit;
      if (changed) surface.requestDraw();
      if (!hit) return undefined;
      const d = items.get(hit.id)?.drawing;
      if (typeof hit.part === 'number') return d?.locked ? 'not-allowed' : 'move';
      return d?.locked ? 'pointer' : 'grab';
    },
    leave() {
      pointer = undefined;
      if (hover) { hover = undefined; surface.requestDraw(); }
    },
    pointerDown(p: SurfacePointer): boolean {
      if (!interactive()) return false;
      pointer = { x: p.x, y: p.y, shift: p.shift, alt: p.alt };
      mods = { shift: p.shift, alt: p.alt };
      if (input !== p.kind) { input = p.kind; notify(); }
      if (creating) {
        // 第二下
        creating.pressed = true;
        creating.second = true;
        creating.start = { x: p.x, y: p.y };
        updateCursor(p.x, p.y, mods);
        return true;
      }
      if (tool) {
        const pt = pointFrom(p.x, p.y, mods);
        if (!pt) return true;
        creating = { kind: tool, points: [pt], cursor: pt, pressed: true, start: { x: p.x, y: p.y }, moved: false, second: false };
        select(undefined);
        notify();
        surface.requestDraw();
        return true;
      }
      const touch = p.kind !== 'mouse';
      const hit = hitTest(p.x, p.y, touch);
      if (!hit) return false;
      // 手指與筆：只有按在選取中的那一條上才拿走（其他照圖表：拖是拖圖，點一下才選取，設計 6.2）
      if (touch && hit.id !== selected) return false;
      const d = store.get(hit.id);
      const item = items.get(hit.id);
      if (!d || !item) return false;
      if (d.locked) return false; // 鎖定的不能拖：點一下（tap）才選取，拖照樣拖圖
      select(hit.id);
      const view = surface.view();
      const price = view?.priceAt(p.y);
      if (!view || price === undefined) return true;
      const handle = typeof hit.part === 'number' ? item.anchors[hit.part] : undefined;
      const hy = handle ? view.yOf(handle.price) : undefined;
      drag = {
        id: hit.id, part: hit.part, original: d, current: d,
        start: { x: p.x, y: p.y, slot: view.slotAt(p.x), price },
        anchors: item.anchors.map((a) => ({ ...a })),
        moved: false,
        offset: handle && Number.isFinite(handle.x) && hy !== undefined ? { x: p.x - view.xOf(handle.x), y: p.y - hy } : { x: 0, y: 0 },
      };
      return true;
    },
    pointerMove(p: SurfacePointer) {
      pointer = { x: p.x, y: p.y, shift: p.shift, alt: p.alt };
      mods = { shift: p.shift, alt: p.alt };
      if (drag) { dragTo(p.x, p.y, mods); surface.requestDraw(); return; }
      if (creating) {
        if (Math.hypot(p.x - creating.start.x, p.y - creating.start.y) > dragSlop(p.kind)) creating.moved = true;
        updateCursor(p.x, p.y, mods);
      }
    },
    pointerUp(p: SurfacePointer) {
      // 手指與筆放開：不留游標，免得吸附的提示一直掛在上一下的位置（查核第 6 段建議 3；會懸空的筆，懸空移動時 hover 再設回來）
      pointer = p.kind === 'mouse' ? { x: p.x, y: p.y, shift: p.shift, alt: p.alt } : undefined;
      if (drag) { dragTo(p.x, p.y, { shift: p.shift, alt: p.alt }); endDrag(true); return; }
      const c = creating;
      if (!c) return;
      c.pressed = false;
      updateCursor(p.x, p.y, { shift: p.shift, alt: p.alt });
      const def = toolOf(c.kind)!;
      if (def.points === 1) {
        if (c.cursor) c.points = [c.cursor];
        finishCreating();
        return;
      }
      if (!c.second && !c.moved) {
        // 點一下：等第二下。手指與筆點的那一下會晃（門檻 10 點內），放開的位置不算第二點：游標放回起點，
        // 之後筆懸空移過去、或第二下按下去才算（否則只點一下就按「完成」會存出一條很短的線；查核第 6 段必修 2）
        if (p.kind !== 'mouse') c.cursor = c.points[0];
        surface.requestDraw();
        return;
      }
      // 按住拖過去，或第二下放開：終點就是這裡（和起點同一個位置的不算）
      const first = c.points[0]!;
      const end = c.cursor;
      // 和起點同一點、或在畫面上短於 MIN_DRAW_PX（存了會一直看不到；查核第 1 輪必修 7；照實際會擺的位置量）：不算，等下一下
      if (!end || !drawable(c.kind, [first, end])) { c.moved = false; c.second = false; surface.requestDraw(); return; }
      c.points = [first, end];
      finishCreating();
    },
    pointerCancel() {
      if (drag) endDrag(false);
      // 手指與筆：放上第二根手指（捏合）、瀏覽器收走，丟掉畫到一半的那一條，工具還在（設計 6.2）。
      // 滑鼠（視窗失去焦點、放開沒送到）：只丟按住拖到一半的，點了第一下在等第二下的留著
      if (creating && (input !== 'mouse' || (creating.pressed && creating.points.length === 1 && creating.moved))) {
        creating = undefined;
        notify();
      }
      surface.requestDraw();
    },
    tap(p: SurfacePointer): boolean {
      if (!selectable() || tool || creating) return false;
      if (input !== p.kind) { input = p.kind; notify(); }
      const hit = hitTest(p.x, p.y, p.kind !== 'mouse');
      select(hit?.id);
      return hit !== undefined;
    },
    keyDown(k: SurfaceKey): boolean {
      if (k.key === 'Shift' || k.key === 'Alt') {
        mods = { ...mods, [k.key === 'Shift' ? 'shift' : 'alt']: true };
        if (creating && pointer) updateCursor(pointer.x, pointer.y, mods);
        return false;
      }
      if (!interactive()) return false;
      const ctrl = k.ctrl || k.meta;
      if (k.key === 'Escape') return escape();
      if ((k.key === 'Delete' || k.key === 'Backspace') && !ctrl) return selected ? (removeSelected(), true) : false;
      if (!ctrl || k.alt) return false;
      const key = k.key.toLowerCase();
      if (key === 'z' && !k.shift) return undoRedo(false) || true;
      if (key === 'y' || (key === 'z' && k.shift)) return undoRedo(true) || true;
      if (key === 'c') {
        const d = selected ? store.get(selected) : undefined;
        if (!d) return false;
        copyDrawing(d);
        return true;
      }
      if (key === 'v') return paste();
      return false;
    },
    keyUp(k: SurfaceKey) {
      if (k.key !== 'Shift' && k.key !== 'Alt') return;
      mods = { ...mods, [k.key === 'Shift' ? 'shift' : 'alt']: false };
      if (creating && pointer) updateCursor(pointer.x, pointer.y, mods);
    },
    setTool(kind, stick = false, via) {
      if (!interactive()) kind = undefined;
      if (via) input = via;
      tool = kind;
      sticky = kind !== undefined && stick;
      creating = undefined;
      if (kind) select(undefined);
      notify();
      surface.requestDraw();
    },
    state: () => ({
      tool, sticky, selected,
      hidden: instrument ? store.list(instrument).filter((d) => d.hidden).length : 0,
    }),
    showHidden() {
      if (!instrument) return;
      const changes = store.list(instrument).filter((d) => d.hidden).map((d) => ({ id: d.id, before: d, after: { ...structuredClone(d), hidden: false } as Drawing }));
      commit(changes);
    },
    inspect() {
      const view = surface.view();
      return {
        instrument, tool, selected, creating: creating !== undefined, input, timeLabels: axisLabels().time.map((l) => l.text),
        items: order.map((item) => ({
          id: item.drawing.id,
          kind: item.drawing.kind,
          visible: !!(pr && data && visibleOn(item, data.interval, pr)),
          anchors: item.anchors.map((a) => {
            const y = view?.yOf(a.price);
            return view && Number.isFinite(a.x) && y !== undefined ? { x: view.xOf(a.x), y } : undefined;
          }),
        })),
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (drag) endDrag(false);
      offStore();
      offAction?.();
      offDraft?.();
      clearTimeout(actionsTimer);
      bar.remove();
      touchUi.dispose();
    },
  };

  const updateCursor = (x: number, y: number, flags: { shift: boolean; alt: boolean }) => {
    const c = creating;
    const view = surface.view();
    if (!c || !view) return;
    const first = c.points[0];
    const from = first && c.points.length === 1 && toolOf(c.kind)!.points === 2 ? screenPoint(first, view) : undefined;
    const pt = pointFrom(x, y, flags, from);
    if (pt) c.cursor = pt;
    surface.requestDraw();
  };

  const screenPoint = (p: ModelPoint, view: SurfaceView) => {
    if (p.vx !== undefined && p.vp !== undefined) {
      const y = view.yOf(p.vp);
      return y === undefined ? undefined : { x: view.xOf(p.vx), y };
    }
    if (!place0 || p.t === undefined) return undefined;
    const price = item0Price(p);
    const y = price === undefined ? undefined : view.yOf(price);
    return y === undefined ? undefined : { x: view.xOf(place0.slots.slotOf(p.t)), y };
  };

  // 打開時圖上已經有資料：圖面在登記時會叫 dataChanged（all）
  return core;
}
