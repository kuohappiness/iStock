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
  basisConverter, continuousSource, checkDrawing, checkStyle, daysBetween, displayParts, formatPct, formatPointed, isFixedPrice, localParts, MIN_DRAW_PX, parseInstrumentId, pointAt,
  slotView, splitSlot, strokeOf, SURFACE_TAP, tradingMinuteAxis, venueSchedule,
} from '@istock/sdk';
import type {
  ChartSurface, CorporateAction, DeviceData, Drawing, DrawingContext, DrawingKind, DrawingPoint, DrawingStyle, InstrumentId, Micros, PriceBasis, SettingsAccess, SlotView,
  SurfaceChange, SurfaceData, SurfaceFrame, SurfaceKey, SurfaceLabel, SurfaceLayer, SurfacePointer, SurfaceView, TradingMinuteAxis, Venue, ViewPrices,
} from '@istock/sdk';
import { newDrawingId } from '../store/store.ts';
import type { DrawingStore } from '../store/store.ts';
import { toolOf } from '../tools/index.ts';
import { tuning } from '../tuning.ts';
import { createBar } from './bar.ts';
import type { BarTarget } from './bar.ts';
import { createHint } from './hint.ts';
import { Batches, distanceTo, fillParts, fillPolygon, place, project, projection, reportOnce, visibleOn } from './scene.ts';
import type { Item, Placement, Projection } from './scene.ts';
import { Dots, drawMark, drawMeasure, drawText, Fills, inside } from './shapes.ts';
import type { Box, Ink } from './shapes.ts';
import { openTextEditor } from './text.ts';
import type { TextEditor } from './text.ts';
import { clipboardDrawing, copyDrawing, draftOf, draftsFor, onDraft, onPrices, priceShown, pushStep, setDraft, showPrices, takeRedo, takeUndo } from './shared.ts';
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

export type ToolKind = DrawingKind;

/** 跟著人走的設定（模組自己的）：吸附開關、每檔「隱藏全部」（存在伺服器上，和線一起跟著人走）。 */
export const SETTING_SNAP = 'snap';
export const SETTING_HIDE_ALL = 'hideAll';
/** 每種線自己設的預設樣子（「設成預設」）：style.<種類>，跟著人走。 */
const styleSetting = (kind: ToolKind) => `style.${kind}`;

export interface CoreState {
  tool: ToolKind | undefined;
  sticky: boolean;
  /** 這一檔藏起來的線有幾條。 */
  hidden: number;
  /** 這一檔有幾條線。 */
  count: number;
  selected: string | undefined;
  /** 這一檔「隱藏全部」開著。 */
  hideAll: boolean;
  /** 吸附開著（Alt 暫時不吸）。 */
  snap: boolean;
  /** 這一檔的線全部鎖住了。 */
  allLocked: boolean;
  /** 這一檔的線在這台裝置都不標右側的價格。 */
  pricesOff: boolean;
}

export interface CoreEnv {
  surface: ChartSurface<HTMLElement, CanvasRenderingContext2D>;
  data: DeviceData;
  store: DrawingStore;
  layout: 'phone' | 'desktop';
  /** 這個模組跟著人走的設定（吸附、隱藏全部）。 */
  settings?: SettingsAccess;
  /** 工具、選取、藏起來的條數變了（工具列跟著換）。 */
  onState?(state: CoreState): void;
  /** 能不能點選、改線（電腦與 iPad 的畫線工具收著時 false：線照樣畫，但點不到）。沒給就是可以。 */
  editable?(): boolean;
}

export interface Core extends SurfaceLayer<CanvasRenderingContext2D> {
  /** via：從工具列點的是滑鼠、手指還是筆（手指與筆畫時出現「取消」「完成」）。 */
  setTool(kind: ToolKind | undefined, sticky?: boolean, via?: SurfacePointer['kind']): void;
  /** 收起畫線工具之前：放掉工具、畫到一半的、量尺、選取，打字中的照打的存。 */
  idle(): void;
  state(): CoreState;
  /** 這一檔藏起來的線全部顯示（一步，可以上一步）。 */
  showHidden(): void;
  /** 這一檔的線全部鎖住（或全部解鎖；一步）。 */
  lockAll(): void;
  /** 這一檔的線全部刪掉（一步，可以上一步；伺服器留 30 天）。 */
  deleteAll(): void;
  /** 這一檔「隱藏全部」（不改線，只是這一檔不畫；跟著人走）。 */
  setHideAll(on: boolean): void;
  setSnap(on: boolean): void;
  /** 這一檔的線右側的價格全部收起（已經都收起就全部顯示；只有這台裝置）。 */
  togglePrices(): void;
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
  /** parts：畫面上幾段（通道 3、矩形 4）；mark：買賣點寫的「buy 1」（不是線的文字）。 */
  items: { id: string; kind: string; anchors: ({ x: number; y: number } | undefined)[]; visible: boolean; parts: number; mark: string | undefined }[];
  /** 上一格畫了幾塊填色。 */
  fills: number;
  /** 選取中的那一條在時間軸上的標籤（日期、時間；不是線的文字）。 */
  timeLabels: string[];
  /** 右側價格軸上的標籤：價格、字的顏色、底色。 */
  priceLabels: { text: string; color: string; background: string }[];
  /** 臨時的量尺（沒釘住的）：兩端在畫面上的位置與寫的數字。 */
  ruler: { a: { x: number; y: number }; b: { x: number; y: number }; bars: number; days: number; percent: number } | undefined;
  /** 文字框開著（打字中）。 */
  editing: boolean;
  /** 資訊列右側的提示（不是線的文字）。 */
  hint: string;
  /** 選取的小工具列開著。 */
  bar: boolean;
  /** 隱藏全部開著。 */
  hideAll: boolean;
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
  /** 點一下放開之後的下一下。 */
  second: boolean;
  /** 沒選工具、按住 Shift 拖一下的量尺（放開就量好；沒拖就不量）。 */
  quick?: boolean;
  /** 在哪一檔畫的（文字框晚一下才開，換了股就不開）。 */
  instrument: InstrumentId;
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
  /** 擺好的線換了幾次（軸標籤的快取用）。 */
  let itemsVersion = 0;
  let labels: { key: string; price: readonly SurfaceLabel[]; time: readonly SurfaceLabel[] } = { key: '', price: [], time: [] };
  let palette: Record<string, string> = {};
  let paletteAt = -1;
  const batches = new Batches();
  const fills = new Fills();
  const dots = new Dots();
  /** 上一格畫出來的框（文字、買賣點、量尺的標籤）與量尺的線：點選用（CSS 像素）。 */
  let shapeHits = new Map<string, { boxes: Box[]; lines: number[][] }>();
  /** 臨時的量尺（沒釘住的）：下一次點圖就消失。 */
  let ruler: DrawingPoint[] | undefined;
  /** 打字框（文字註記）。 */
  let editor: (TextEditor & { id: string | undefined }) | undefined;
  let disposed = false;
  const settings = env.settings;
  const snapOn = () => settings?.get(SETTING_SNAP) !== false;
  const hiddenAll = (): boolean => {
    const list = settings?.get(SETTING_HIDE_ALL);
    return !!instrument && Array.isArray(list) && list.includes(instrument);
  };
  /** 上一下是滑鼠、手指還是筆（工具列或圖上按的）：決定拖的起步門檻、要不要出「取消」「完成」。 */
  let input: SurfacePointer['kind'] = 'mouse';

  const disabled = () => venue === '';
  /** 能畫、能拖、能改（電腦與 iPad）。 */
  const interactive = () => env.layout === 'desktop' && selectable();
  /** 能點一下選取（手機也可以，選了只能隱藏、刪除）。 */
  const selectable = () => !disabled() && env.editable?.() !== false;
  const phone = () => env.layout === 'phone';

  // ── 擺線 ──────────────────────────────────────────────────────────
  // 期貨近月的圖照換月調平過（rolls）：不分還原不還原，都是連續月
  const viewBasis = (): PriceBasis => (data?.rolls ? 'futures-continuous' : data?.adjusted ? 'adjusted' : 'raw');
  const needsActions = (d: Drawing) => !isFixedPrice(d) && (d.basis === 'adjusted' || viewBasis() === 'adjusted');
  const actionsReady = () => actions !== undefined && actions.instrument === instrument;
  /** 看的是還原圖、除權息清單還沒到：不能換算，這時不能畫、不能拖（存的原始價格會錯；查核第 1 輪必修 5）。 */
  const blocked = () => viewBasis() === 'adjusted' && !actionsReady();
  /** 除權息清單拿不到：這一檔隔一段時間自己再拿（不等跳動、也不每次跳動都拿；換別檔馬上拿；查核第 2 輪必修 1）。 */
  let actionsFailed: { instrument: InstrumentId; at: number } | undefined;
  let actionsTimer: ReturnType<typeof setTimeout> | undefined;

  const buildPlacement = (): Placement | undefined => {
    if (!data || !data.bars.length || disabled()) return undefined;
    try {
      const axis = axisFor(venue);
      const slots: SlotView = slotView(axis, data.interval, data.bars.map((b) => b.start));
      const ctx: DrawingContext = { axis, basis: basisConverter(axis, { actions: actionsReady() ? actions!.list : [], ...(data.rolls ? { continuous: continuousSource(axis, data.rolls) } : {}) }) };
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
    itemsVersion++;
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
    itemsVersion++;
    labels = { key: '', price: [], time: [] };
  };

  let lastState = '';
  const notify = () => {
    const state = core.state();
    const key = `${state.tool}|${state.sticky}|${state.hidden}|${state.selected}|${state.count}|${state.hideAll}|${state.snap}|${state.allLocked}|${state.pricesOff}|${ruler ? 1 : 0}|${creating !== undefined}|${input}|${interactive()}`;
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
      updateHint();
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
    } else if (!flags.alt && snapOn()) {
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
    if (!view || !pr || !data || hiddenAll()) return undefined;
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
      // 文字、買賣點、量尺：點在框裡（上一格畫的位置）
      const shape = shapeHits.get(item.drawing.id);
      if (shape) {
        if (shape.boxes.some((b) => inside(b, x, y, touch ? TOUCH_HIT_PX / 2 : 0))) return { id: item.drawing.id, part: 'line' };
        for (const line of shape.lines) {
          const d = distanceTo(line, x, y);
          if (d < bestD) { bestD = d; best = { id: item.drawing.id, part: 'line' }; }
        }
      }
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
    // 有新的一步：底部的「復原」收掉（它按的是這一檔的上一步，留著會復原到別的一步；第 7 段查核必修 2）
    touchUi.clearUndo();
    // 隱藏全部時新畫、貼上、釘住的：先把這一檔的線顯示出來（不然畫了看不到、還被選著；查核第 2 輪必修 1）
    if (changes.some((c) => !c.before)) showForEditing();
    const done: Step['changes'] = [];
    store.batch(() => {
      for (const c of changes) {
        if (c.after && !checkDrawing(c.after).ok) continue;
        if (!c.before && c.after) { store.create(c.after); done.push(c); }
        else if (c.before && c.after) { if (store.update(c.after) !== undefined) done.push(c); }
        else if (c.before && !c.after) { if (store.remove(c.id) !== undefined) done.push(c); }
      }
    });
    pushStep(instrument, { changes: done });
    return done.length > 0;
  };

  /** 上一步、下一步：每條線換成 target（undefined 是刪掉；刪掉的用救回）。 */
  const applyTargets = (changes: { id: string; target: Drawing | undefined }[]) => store.batch(() => {
    for (const { id, target } of changes) {
      const current = store.get(id);
      if (!target) { if (current) store.remove(id); continue; }
      if (current) store.update({ ...target, revision: current.revision });
      else store.restore({ drawing: target });
    }
  });

  const select = (id: string | undefined) => {
    if (selected === id) return;
    selected = id;
    labels = { key: '', price: [], time: [] };
    notify();
    surface.requestDraw();
  };

  /** 新畫的線的樣子：這種線設過預設的用設的（讀不懂就當沒設），沒有就用工具自己的。 */
  const styleFor = (kind: ToolKind): DrawingStyle => {
    const saved = settings?.get(styleSetting(kind));
    return checkStyle(saved) ? toolOf(kind)!.style : saved as DrawingStyle;
  };

  const newDrawing = (kind: ToolKind, points: DrawingPoint[], id = newDrawingId(), extra: { text?: string; side?: 'buy' | 'sell' } = {}): Drawing | undefined => {
    const def = toolOf(kind);
    if (!def || !instrument) return undefined;
    const side = kind === 'mark' ? extra.side ?? 'buy' : undefined;
    const d = {
      type: 'annotation', v: 0, id, instrument, kind, basis: viewBasis(),
      points: points.map((p) => ({ ...(p.t === undefined ? {} : { t: p.t }), p: p.p, ...(p.snap ? { snap: { ...p.snap } } : {}) })),
      style: { ...styleFor(kind), ...(side ? { color: side === 'sell' ? 'down' : 'up' } : {}) }, intervals: 'all', locked: false, hidden: false, revision: 0, updatedAt: 0,
      ...(kind === 'text' ? { text: extra.text ?? 'x' } : {}),
      ...(side ? { side } : {}),
    } as Drawing;
    return checkDrawing(d).ok ? d : undefined;
  };

  /** 買賣點：點在那一根 K 棒的下半是買、上半是賣。 */
  const sideAt = (p: ModelPoint): 'buy' | 'sell' => {
    if (!data || p.vx === undefined || p.vp === undefined) return 'buy';
    if (p.snap) return p.snap.at === 'high' ? 'sell' : 'buy';
    const bar = data.bars[splitSlot(p.vx).index];
    if (!bar) return 'buy';
    return p.vp * scaleOf() > (bar.high + bar.low) / 2 ? 'sell' : 'buy';
  };

  /** 打字框：新的文字註記（id 是 undefined）或改一條的字。 */
  const startEditing = (point: ModelPoint | undefined, id: string | undefined) => {
    editor?.commit();
    const view = surface.view();
    const d = id ? store.get(id) : undefined;
    let x = point?.sx;
    let y = point?.sy;
    if (d && view) {
      const a = items.get(d.id)?.anchors[0];
      const ay = a ? view.yOf(a.price) : undefined;
      if (a && Number.isFinite(a.x) && ay !== undefined) { x = view.xOf(a.x); y = ay; }
    }
    if (x === undefined || y === undefined) return;
    const ed = openTextEditor(surface.overlay, x, y, d?.text ?? '', (text) => {
      if (editor === current) editor = undefined;
      (surface.overlay.parentElement as HTMLElement | null)?.focus({ preventScroll: true });
      if (disposed) return;
      if (d) {
        const now = store.get(d.id);
        if (now && text && text !== now.text) commit([{ id: now.id, before: now, after: { ...structuredClone(now), text } as Drawing }]);
      } else if (point && text) {
        const nd = newDrawing('text', [point], undefined, { text });
        if (nd) { commit([{ id: nd.id, before: undefined, after: nd }]); selected = nd.id; }
      }
      notify();
      surface.requestDraw();
    });
    const current = Object.assign(ed, { id });
    editor = current;
    notify();
  };

  const finishCreating = () => {
    const c = creating;
    creating = undefined;
    if (!c) return;
    if (!sticky) tool = undefined;
    updateHint();
    if (c.kind === 'measure') {
      // 量尺：先是臨時的（不存），小工具列按「釘住」才存
      ruler = c.points.map((p) => ({ ...(p.t === undefined ? {} : { t: p.t }), p: p.p, ...(p.snap ? { snap: { ...p.snap } } : {}) }));
      select(undefined);
      notify();
      surface.requestDraw();
      return;
    }
    if (c.kind === 'text') {
      // 這一下的 click 之後才開（不然圖表拿走焦點，打字框一開就收掉）
      const point = c.points[0];
      setTimeout(() => { if (!disposed && instrument === c.instrument) startEditing(point, undefined); }, 0);
      updateHint();
      surface.requestDraw();
      return;
    }
    const d = newDrawing(c.kind, c.points, undefined, c.kind === 'mark' ? { side: sideAt(c.points[0]!) } : {});
    if (d) { commit([{ id: d.id, before: undefined, after: d }]); selected = d.id; }
    notify();
    surface.requestDraw();
  };

  /** 臨時的量尺釘住：存成一條線（之後和一般的線一樣同步、能刪）。 */
  const pinRuler = () => {
    const pts = ruler;
    ruler = undefined;
    const d = pts ? newDrawing('measure', pts) : undefined;
    if (d) { commit([{ id: d.id, before: undefined, after: d }]); selected = d.id; }
    notify();
    surface.requestDraw();
  };
  const dismissRuler = () => { if (!ruler) return; ruler = undefined; notify(); surface.requestDraw(); };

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

  // ── 選取的浮動小工具列（bar.ts）與資訊列右側的提示（hint.ts）──────────────
  const edit = (change: (d: Drawing) => Drawing): boolean => {
    const d = selected ? store.get(selected) : undefined;
    if (!d) return false;
    const next = change(structuredClone(d) as Drawing);
    if (!checkDrawing(next).ok) return false;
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
    togglePrice: () => togglePrice(),
    undo: () => { undoRedo(false); },
  });
  const renderTouch = () => {
    const d = phone() && selected ? store.get(selected) : undefined;
    touchUi.render({
      drawing: interactive() && tool !== undefined && input !== 'mouse',
      phoneSelected: d && selectable() ? { locked: d.locked, price: priceShown(d.id) } : undefined,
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
    if (creating) { creating = undefined; notify(); updateHint(); surface.requestDraw(); return true; }
    if (ruler) { dismissRuler(); return true; }
    if (tool) { core.setTool(undefined); return true; }
    if (selected) { select(undefined); return true; }
    return false;
  };
  const bar = createBar(surface.overlay, {
    edit,
    toggleFixed: () => toggleFixed(),
    remove: () => { removeSelected(); },
    hide: () => { edit((x) => ({ ...x, hidden: true })); select(undefined); },
    editText: () => { if (selected) startEditing(undefined, selected); },
    togglePrice: () => togglePrice(),
    saveDefault: () => {
      const d = selected ? store.get(selected) : undefined;
      if (!d || !settings) return;
      settings.set(styleSetting(d.kind), { ...d.style });
      hint.notice(`之後新畫的${toolOf(d.kind)!.title}都用這個樣子`);
    },
    pin: () => pinRuler(),
    dismissRuler: () => dismissRuler(),
    colorOf: (c) => { readPalette(); return colorOf(c); },
  });
  const hint = createHint(surface.overlay);
  /** 小工具列跟著的那一條在畫面上的外框。 */
  const barTarget = (): BarTarget | undefined => {
    const view = surface.view();
    if (!view || !interactive()) return undefined;
    const d = selected ? store.get(selected) : undefined;
    if (!d && !ruler) return undefined;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const add = (x: number, y: number) => { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); };
    if (d) {
      const item = items.get(d.id);
      for (const p of item && pr ? screenOf(item) : []) {
        if (p.ext) continue;
        for (let k = 0; k + 1 < p.line.length; k += 2) add(Math.min(Math.max(p.line[k]!, 0), view.width), Math.min(Math.max(p.line[k + 1]!, 0), view.height));
      }
      for (const b of shapeHits.get(d.id)?.boxes ?? []) { add(b.x, b.y); add(b.x + b.w, b.y + b.h); }
      if (item && x0 === Infinity) for (const a of item.anchors) { const y = view.yOf(a.price); if (Number.isFinite(a.x) && y !== undefined) add(view.xOf(a.x), y); }
    } else if (ruler) {
      for (const p of ruler) { const sp = screenPoint(p, view); if (sp) add(sp.x, sp.y); }
    }
    return { drawing: d, ruler: !d && !!ruler, price: !!d && priceShown(d.id), box: x0 === Infinity ? undefined : { x0, y0, x1, y1 }, width: view.width, height: view.height };
  };
  const renderBar = () => bar.render(barTarget());
  let barPlaced = '';
  /** 畫面變了：小工具列只改位置（同一條、同一個外框不動）。 */
  const placeBar = () => {
    if (!selected && !ruler) return;
    const t = barTarget();
    const key = t?.box ? `${Math.round(t.box.x0)},${Math.round(t.box.y0)},${Math.round(t.box.x1)},${Math.round(t.box.y1)},${t.width},${t.height}` : '';
    if (key === barPlaced) return;
    barPlaced = key;
    bar.place(t);
  };
  const updateHint = () => {
    const kind = creating?.kind ?? tool;
    const def = kind ? toolOf(kind) : undefined;
    if (!def || !interactive()) { hint.set(undefined, false); return; }
    const step = def.steps[Math.min(creating?.points.length ?? 0, def.steps.length - 1)] ?? '';
    hint.set({ title: def.title, icon: def.icon, step }, blocked());
  };
  const REJECT_TEXT: Partial<Record<string, string>> = {
    tooManyDrawings: '這一檔的線已經到上限（500 條），先刪掉幾條才能再畫',
    tooManyTotal: '全部的線已經到上限（5,000 條），先刪掉幾條才能再畫',
    badDrawing: '這條線的資料不對，伺服器沒收',
    unknownDrawing: '這條線在別台刪掉了',
    drawingDeleted: '這條線在別台刪掉了',
  };
  const offReject = store.onReject((r) => {
    if (r.instrument !== instrument) return;
    hint.notice(REJECT_TEXT[r.code] ?? '伺服器沒收這一步，已經換回伺服器上的樣子');
  });

  /** 固定價格 ↔ 跟著 K 棒：線留在這張圖上現在的位置（還原圖上除息前的線不跳；查核第 1 輪必修 4）。 */
  const toggleFixed = () => {
    const item = selected ? items.get(selected) : undefined;
    if (blocked()) { hint.notice('等除權息資料到了才能改（還原圖要換算價格）'); return; }
    if (!item || !place0 || !data?.bars.length) return;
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

  /** 右側的價格：這台裝置要不要標（不改線、不同步，沒有上一步）。 */
  const togglePrice = () => { if (selected) showPrices([selected], !priceShown(selected), (id) => !!store.get(id)); };
  const offPrices = onPrices(() => {
    labels = { key: '', price: [], time: [] };
    notify();
    renderBar();
    renderTouch();
    surface.requestDraw();
  });

  const removeSelected = (): boolean => {
    const d = selected ? store.get(selected) : undefined;
    if (!d || d.locked || !commit([{ id: d.id, before: d, after: undefined }])) return false;
    select(undefined);
    return true;
  };

  const setHideAll = (on: boolean) => {
    if (!instrument || !settings) return;
    const list = settings.get(SETTING_HIDE_ALL);
    const now = new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : []);
    if (on) now.add(instrument); else now.delete(instrument);
    settings.set(SETTING_HIDE_ALL, now.size ? [...now] : undefined);
    if (on) { select(undefined); hover = undefined; }
    notify();
    surface.requestDraw();
  };
  /** 隱藏全部時要畫、要貼：先把這一檔的線顯示出來（不然畫了看不到、還會選到看不到的線）。 */
  const showForEditing = () => {
    if (!hiddenAll()) return;
    setHideAll(false);
    hint.notice('這一檔的線又顯示出來了（隱藏全部時不能畫）');
  };

  const paste = (): boolean => {
    const clip = clipboardDrawing();
    if (!clip || !instrument || disabled()) return false;
    showForEditing();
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
    touchUi.clearUndo();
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
      ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((n) => [`c${n}`, v(`--draw-${n}`, accent)])),
      up: v('--chart-up', accent), down: v('--chart-down', accent), accent, bg: v('--chart-bg', v('--bg', 'transparent')), text: v('--text', accent),
      muted: v('--muted', accent),
    };
    ink = {
      bg: palette.bg!, text: palette.text!, muted: palette.muted!, up: palette.up!, down: palette.down!, accent,
      fontUi: v('--font-ui', 'sans-serif'), fontNum: v('--font-num', 'monospace'),
    };
  };
  /** 主題色號 → 顏色；主題沒有的號碼輪回 c1～c8（格式收到 c99）。 */
  const colorOf = (c: string) => palette[c] ?? palette[`c${((Number(c.slice(1)) - 1) % 8) + 1}`] ?? palette.accent ?? 'currentColor';
  let ink: Ink = { bg: 'transparent', text: 'currentColor', muted: 'currentColor', up: 'currentColor', down: 'currentColor', accent: 'currentColor', fontUi: 'sans-serif', fontNum: 'monospace' };
  /** 換主題（樣式變數換了）：下一格重讀顏色（不等 1 秒）。 */
  const themeWatch = new MutationObserver(() => { paletteAt = -1; surface.requestDraw(); });
  themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class', 'data-theme'] });

  /** 錨點在畫面上的位置（CSS 像素；固定價格的水平線、擺不上去的是 undefined）。 */
  const anchorXY = (item: Item, j: number, view: SurfaceView): { x: number; y: number } | undefined => {
    const a = item.anchors[j];
    if (!a || !Number.isFinite(a.x)) return undefined;
    const y = view.yOf(a.price);
    return y === undefined ? undefined : { x: view.xOf(a.x), y };
  };
  /** 這一檔的買賣點照時間排的序號（「買 1」「賣 2」）：線變了才重算。 */
  let markNumbers = new Map<string, number>();
  let markKey = '';
  const markNumber = (d: Drawing): number => {
    // 鍵用 itemsVersion：買改賣、拖過另一個的時間也要重排（獨立查核建議 3）
    if (markKey !== `${instrument}|${itemsVersion}`) {
      markKey = `${instrument}|${itemsVersion}`;
      markNumbers = new Map();
      const count = { buy: 0, sell: 0 };
      for (const it of [...order].filter((x) => x.drawing.kind === 'mark').sort((x, y) => (x.drawing.points[0]!.t ?? 0) - (y.drawing.points[0]!.t ?? 0))) {
        const side = it.drawing.side === 'sell' ? 'sell' : 'buy';
        markNumbers.set(it.drawing.id, ++count[side]);
      }
    }
    return markNumbers.get(d.id) ?? 0;
  };
  /** 分 K 上看的日期照畫面用的時區（美股寫台北時間），日、週、月 K 是交易日：量尺的天數和時間軸的標籤用同一種。 */
  const onMinutes = () => data !== undefined && /m$/.test(data.interval);
  const dateOf = (t: Micros, at: Venue) => (onMinutes() ? displayParts : localParts)(t, at).day;
  const measured = (d: Pick<Drawing, 'points'>, a: { x: number; price: number }, b: { x: number; price: number }) => {
    let days = 0;
    try {
      const [pa, pb] = d.points;
      if (pa?.t !== undefined && pb?.t !== undefined) days = daysBetween(dateOf(pa.t, venue as never), dateOf(pb.t, venue as never));
    } catch { days = 0; }
    return { change: b.price - a.price, percent: a.price ? ((b.price - a.price) / a.price) * 100 : 0, bars: Math.round(b.x - a.x), days };
  };
  /** 文字、買賣點、量尺（線以外的）：畫一條，記下框給點選用。 */
  const drawShape = (frame: SurfaceFrame<CanvasRenderingContext2D>, item: Item, strong: boolean, taken: Box[]): { boxes: Box[]; lines: number[][] } | undefined => {
    const view = pr!.view;
    const d = item.drawing;
    const p0 = anchorXY(item, 0, view);
    if (!p0) return undefined;
    if (d.kind === 'text') {
      const box = drawText(frame, ink, d.text ?? '', colorOf(d.style.color), p0.x, p0.y, strong);
      return { boxes: [box], lines: [] };
    }
    if (d.kind === 'mark') {
      const sell = d.side === 'sell';
      const box = drawMark(frame, ink, sell, `${sell ? '賣' : '買'} ${markNumber(d)}`, p0.x, p0.y, taken, strong, 1);
      taken.push(box);
      return { boxes: [box], lines: [[p0.x, p0.y, box.x + box.w / 2, box.y + box.h / 2]] };
    }
    if (d.kind === 'measure') {
      const p1 = anchorXY(item, 1, view);
      if (!p1) return undefined;
      return drawMeasure(frame, ink, p0, p1, measured(d, item.anchors[0]!, item.anchors[1]!), (change) => formatPointed(data!.instrument, change, data!.priceDecimals, item.anchors[0]!.price), strong);
    }
    return undefined;
  };
  const SHAPES: ReadonlySet<string> = new Set(['text', 'mark', 'measure']);

  const draw = (frame: SurfaceFrame<CanvasRenderingContext2D>) => {
    if (!pr || !data) return;
    readPalette();
    shapeHits = new Map();
    if (hiddenAll()) return;
    batches.begin();
    fills.begin();
    dots.begin();
    const view = pr.view;
    const shapes: Item[] = [];
    // 手機選取一條：其他線退成 60%（設計 6.3）
    const dim = phone() && selected && items.has(selected) ? PHONE_DIM : 1;
    for (const item of order) {
      if (!visibleOn(item, data.interval, pr)) continue;
      const d = item.drawing;
      if (SHAPES.has(d.kind)) { shapes.push(item); continue; }
      const s = d.style;
      const color = colorOf(s.color);
      const a = item.drawing.id === selected ? 1 : dim;
      const parts = screenOf(item);
      for (const part of parts) batches.add(color, strokeOf(s), part.mid ? 'dash' : s.dash, (part.ext || part.mid ? 0.5 : 1) * a, part.line);
      if (d.kind === 'channel' || d.kind === 'rect') { const poly = fillPolygon(fillParts(item, pr)); if (poly) fills.add(color, poly); }
      // 錨點的小方點（平常的樣子）：畫面外的跳過；縱座標用畫面的一次函數（不每個點問圖表）
      for (const an of item.anchors) {
        if (!(an.x >= pr.from && an.x <= pr.to)) continue;
        const y = pr.ya + pr.yb * an.price;
        if (y >= -4 && y <= view.height + 4) dots.add(color, view.xOf(an.x), y);
      }
    }
    fills.flush(frame);
    batches.flush(frame);
    dots.flush(frame);
    // 文字、量尺、買賣點（標籤讓位：買賣點的框撞到就往外疊）
    const taken: Box[] = [];
    for (const item of shapes) {
      const hit = drawShape(frame, item, false, taken);
      if (hit) shapeHits.set(item.drawing.id, hit);
    }
  };

  const drawTop = (frame: SurfaceFrame<CanvasRenderingContext2D>) => {
    // 手機只畫選取中的那一條（點一下選取）；移上去、畫到一半只有電腦與 iPad
    if (!pr || !data || !selectable()) return;
    const ctx = frame.context;
    const r = frame.pixelRatio.x;
    const ry = frame.pixelRatio.y;
    const view = pr.view;
    /** 移上去：加粗一點、淡光、空心方框；選取：再粗一點、光暈、實心把手（P11-O 亮點 1）。光暈用寬的半透明線墊在下面，不用陰影模糊。 */
    const highlight = (item: Item, strong: boolean) => {
      const d = item.drawing;
      const s = d.style;
      const color = colorOf(s.color);
      if (SHAPES.has(d.kind)) {
        const hit = drawShape(frame, item, true, []);
        if (hit && d.kind !== 'measure') {
          // 框外面一圈淡淡的重點色
          ctx.globalAlpha = 0.5;
          ctx.strokeStyle = d.kind === 'mark' ? (d.side === 'sell' ? ink.down : ink.up) : color;
          ctx.lineWidth = Math.max(1, Math.floor(r));
          for (const b of hit.boxes) ctx.strokeRect(Math.round((b.x - 3) * r) + 0.5, Math.round((b.y - 2) * ry) + 0.5, Math.round((b.w + 6) * r), Math.round((b.h + 4) * ry));
          ctx.globalAlpha = 1;
        }
      } else {
        const parts = screenOf(item);
        if (!parts.length) return;
        const glow = new Batches();
        glow.begin();
        for (const p of parts) glow.add(color, strokeOf(s) + 5, 'solid', strong ? 0.18 : 0.12, p.line);
        for (const p of parts) if (!p.ext && !p.mid) glow.add(color, strokeOf(s) + (strong ? 1 : 0.5), s.dash, 1, p.line);
        glow.flush(frame);
      }
      if (d.kind === 'mark' || d.kind === 'text') return;
      const half = strong ? 4.5 : 3.5;
      ctx.lineWidth = Math.max(1, Math.floor(r));
      for (let j = 0; j < item.anchors.length; j++) {
        const p = anchorXY(item, j, view);
        if (!p) continue;
        const x0 = Math.round((p.x - half) * r) + 0.5;
        const y0 = Math.round((p.y - half) * ry) + 0.5;
        const w = Math.round(half * 2 * r);
        const h = Math.round(half * 2 * ry);
        if (strong) {
          ctx.globalAlpha = 0.25;
          ctx.fillStyle = color;
          ctx.fillRect(x0 - 2 * r, y0 - 2 * ry, w + 4 * r, h + 4 * ry);
          ctx.globalAlpha = 1;
          ctx.fillStyle = palette.bg ?? 'transparent';
          ctx.fillRect(x0, y0, w, h);
        }
        ctx.strokeStyle = strong ? palette.text ?? color : color;
        ctx.strokeRect(x0, y0, w, h);
      }
    };
    if (!hiddenAll()) {
      const sel = selected ? items.get(selected) : undefined;
      const hov = hover && hover.id !== selected ? items.get(hover.id) : undefined;
      if (hov && visibleOn(hov, data.interval, pr)) highlight(hov, false);
      if (sel && visibleOn(sel, data.interval, pr)) highlight(sel, true);
    }
    // 臨時的量尺
    if (ruler && place0) {
      const d = newDrawing('measure', ruler, 'ruler-preview');
      const item = d ? place(d, place0) : undefined;
      if (item) drawShape(frame, item, true, []);
    }
    // 畫到一半的那一條與游標旁的價格、漲跌幅
    if (creating && place0) {
      const pts = [...creating.points, ...(creating.cursor ? [creating.cursor] : [])];
      const def = toolOf(creating.kind)!;
      // 通道點了兩下之前先畫底線（當成趨勢線）；文字、買賣點放下之前不畫
      const previewKind: ToolKind | undefined = pts.length >= def.points ? creating.kind : creating.kind === 'channel' && pts.length === 2 ? 'trend' : undefined;
      if (previewKind && previewKind !== 'text' && previewKind !== 'mark') {
        const n = toolOf(previewKind)!.points;
        const d = newDrawing(previewKind, pts.slice(0, n), 'preview-line', {});
        const item = d ? place(d, place0) : undefined;
        if (item) {
          if (SHAPES.has(previewKind)) drawShape(frame, item, true, []);
          else {
            const b = new Batches();
            b.begin();
            const s = styleFor(creating.kind);
            for (const p of screenOf(item)) b.add(colorOf(s.color), strokeOf(s), p.mid ? 'dash' : s.dash, p.ext || p.mid ? 0.5 : 1, p.line);
            b.flush(frame);
            highlight(item, true);
          }
        }
      }
      const c = creating.cursor;
      if (c && pointer && creating.kind !== 'measure') {
        const first = creating.points[0];
        const priceNow = view.priceAt((c as { sy?: number }).sy ?? pointer.y);
        const parts: string[] = [];
        if (priceNow !== undefined) parts.push(formatPointed(data.instrument, priceNow, data.priceDecimals));
        if (first && priceNow !== undefined && def.points >= 2) {
          const firstPrice = item0Price(first);
          if (firstPrice) parts.push(formatPct(((priceNow - firstPrice) / firstPrice) * 100));
        }
        if (c.label) parts.push(c.label);
        drawTag(frame, parts.join('  '), (c as { sx?: number }).sx ?? pointer.x, (c as { sy?: number }).sy ?? pointer.y, c.label !== undefined);
      } else if (c?.label && pointer) {
        drawTag(frame, c.label, (c as { sx?: number }).sx ?? pointer.x, (c as { sy?: number }).sy ?? pointer.y, true);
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
  /** 軸上標籤只寫字、用線的顏色，底色和圖一樣（✅ 使用者 2026-12-24：不要高亮的色塊；墊著底色才不會和刻度的字疊在一起）。右側價格收起來的不標（shared.ts）。 */
  const axisLabels = () => {
    const sel = selected ? items.get(selected) : undefined;
    const hide = hiddenAll();
    const key = `${sel ? `${sel.drawing.id}|${sel.anchors.map((a) => `${a.x},${a.price}`).join(';')}` : ''}|${itemsVersion}|${paletteAt}|${hide}|${data?.interval}`;
    if (key === labels.key) return labels;
    if (!data || !pr) { labels = { key: '', price: [], time: [] }; return labels; }
    const background = palette.bg ?? 'transparent';
    const price: SurfaceLabel[] = [];
    const time: SurfaceLabel[] = [];
    if (!hide) {
      // 其他的水平線：線在哪個價位，不用點開也知道
      for (const item of order) {
        if (item.drawing.kind !== 'hline' || item === sel || !priceShown(item.drawing.id) || !visibleOn(item, data.interval, pr)) continue;
        const a = item.anchors[0]!;
        price.push({ at: a.price, text: formatPointed(data.instrument, a.price, data.priceDecimals), color: colorOf(item.drawing.style.color), background });
      }
      if (sel) {
        const color = colorOf(sel.drawing.kind === 'mark' ? (sel.drawing.side === 'sell' ? 'down' : 'up') : sel.drawing.style.color);
        if (priceShown(sel.drawing.id)) for (const a of sel.anchors) price.push({ at: a.price, text: formatPointed(data.instrument, a.price, data.priceDecimals), color, background });
        sel.anchors.forEach((a, j) => { if (Number.isFinite(a.x)) time.push({ at: a.x, text: timeText(a.x, sel.drawing.points[j]), color, background }); });
      }
    }
    labels = { key, price, time };
    return labels;
  };
  /** 時間軸標籤：錨點自己的時間；吸附的錨點寫它落在的那一根的開始（5 分 K 09:00 那根寫 09:00；查核第 1 輪必修 6）。 */
  const timeText = (x: number, point: DrawingPoint | undefined): string => {
    if (!place0 || !data) return '';
    try {
      const bar = data.bars[splitSlot(x).index];
      const t = point?.t !== undefined && !point.snap ? point.t : bar?.start ?? place0.slots.timeOf(Math.round(x));
      const { venue: at } = parseInstrumentId(data.instrument);
      if (!onMinutes()) return dateOf(t, at);
      const { day, microsOfDay } = displayParts(t, at);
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
        ruler = undefined;
        editor?.close();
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
      placeBar();
    },
    draw,
    drawTop,
    priceLabels: () => axisLabels().price,
    timeLabels: () => axisLabels().time,
    hover(p: SurfacePointer) {
      pointer = { x: p.x, y: p.y, shift: p.shift, alt: p.alt };
      mods = { shift: p.shift, alt: p.alt };
      if (!interactive()) return undefined;
      if ((creating || tool) && blocked()) return 'wait';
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
      // 臨時的量尺：下一次點圖就消失（這一下照常給後面的）
      if (ruler && !creating) dismissRuler();
      // 打字中點了圖的別處：照打的存（和點圖外面 blur 一樣）
      if (editor) { editor.commit(); }
      if (creating) {
        // 下一下（第二點；通道的第三點）
        creating.pressed = true;
        creating.second = true;
        creating.start = { x: p.x, y: p.y };
        updateCursor(p.x, p.y, mods);
        return true;
      }
      const quickMeasure = !tool && p.shift && p.kind === 'mouse' && hitTest(p.x, p.y) === undefined;
      if (tool || quickMeasure) {
        const kind = tool ?? 'measure';
        const pt = pointFrom(p.x, p.y, quickMeasure ? { shift: false, alt: mods.alt } : mods);
        if (!pt) { updateHint(); if (blocked()) hint.notice('等除權息資料到了才能在還原圖上畫'); return true; }
        // Shift 拖一下就量：按住拖過去（放開就是終點）
        creating = { kind, points: [pt], cursor: pt, pressed: true, start: { x: p.x, y: p.y }, moved: false, second: false, quick: quickMeasure, instrument: instrument! };
        select(undefined);
        updateHint();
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
      // 點兩下文字註記：改字（第一下選取、第二下在 450 毫秒內按在同一個）
      const now = performance.now();
      if (d.kind === 'text' && lastTap?.id === d.id && now - lastTap.at < 450) {
        lastTap = undefined;
        select(d.id);
        setTimeout(() => { if (!disposed && store.get(d.id)) startEditing(undefined, d.id); }, 0);
        return true;
      }
      lastTap = { id: d.id, at: now };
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
        // 點一下：等下一下（Shift 拖一下就量的，沒拖就不量）。手指與筆點的那一下會晃（門檻 10 點內），放開的位置不算下一點：
        // 游標放回這一點，之後筆懸空移過去、或下一下按下去才算（否則只點一下就按「完成」會存出一條很短的線；查核第 6 段必修 2）
        if (c.quick) creating = undefined;
        else if (p.kind !== 'mouse') c.cursor = c.points[c.points.length - 1];
        updateHint();
        surface.requestDraw();
        return;
      }
      // 按住拖過去，或下一下放開：這一點就是這裡
      const last = c.points[c.points.length - 1]!;
      const end = c.cursor;
      // 前兩點（底線、對角、量尺的兩端）和起點同一點、或在畫面上短於 MIN_DRAW_PX（存了會一直看不到；照實際會擺的位置量）：不算，等下一下
      const short = c.points.length === 1
        ? !end || !drawable(c.kind === 'channel' ? 'trend' : c.kind === 'measure' ? 'measure' : c.kind, [last, end])
        : !end || (end.t === last.t && end.p === last.p);
      if (short) { c.moved = false; c.second = false; if (c.quick && c.points.length === 1) creating = undefined; surface.requestDraw(); return; }
      c.points = [...c.points, end!];
      if (c.points.length >= def.points) { finishCreating(); return; }
      // 通道：還要第三點（游標跟著動，點一下定寬）
      c.moved = false;
      c.second = false;
      updateHint();
      surface.requestDraw();
    },
    pointerCancel() {
      if (drag) endDrag(false);
      // 手指與筆：放上第二根手指（捏合）、瀏覽器收走，丟掉畫到一半的那一條，工具還在（設計 6.2）。
      // 滑鼠（視窗失去焦點、放開沒送到）：只丟按住拖到一半的，點了第一下在等第二下的留著
      if (creating && (input !== 'mouse' || (creating.pressed && creating.points.length === 1 && creating.moved))) {
        creating = undefined;
        notify();
      }
      updateHint();
      surface.requestDraw();
    },
    tap(p: SurfacePointer): boolean {
      if (!selectable() || tool || creating) return false;
      if (input !== p.kind) { input = p.kind; notify(); }
      const hit = hitTest(p.x, p.y, p.kind !== 'mouse');
      // 點兩下文字註記：改字
      const now = performance.now();
      const d = hit ? store.get(hit.id) : undefined;
      if (d?.kind === 'text' && !d.locked && lastTap && lastTap.id === d.id && now - lastTap.at < 450) { lastTap = undefined; select(d.id); setTimeout(() => { if (!disposed && store.get(d.id)) startEditing(undefined, d.id); }, 0); return true; }
      lastTap = hit ? { id: hit.id, at: now } : undefined;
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
    idle() {
      editor?.commit();
      while (escape());
      hover = undefined;
    },
    setTool(kind, stick = false, via) {
      if (!interactive()) kind = undefined;
      if (kind) showForEditing();
      if (via) input = via;
      tool = kind;
      sticky = kind !== undefined && stick;
      creating = undefined;
      if (kind) { select(undefined); dismissRuler(); }
      notify();
      updateHint();
      surface.requestDraw();
    },
    state: () => {
      const list = instrument ? store.list(instrument) : [];
      return {
        tool, sticky, selected,
        hidden: list.filter((d) => d.hidden).length,
        count: list.length,
        hideAll: hiddenAll(),
        snap: snapOn(),
        allLocked: list.length > 0 && list.every((d) => d.locked),
        pricesOff: list.length > 0 && !list.some((d) => priceShown(d.id)),
      };
    },
    showHidden() {
      if (!instrument) return;
      const changes = store.list(instrument).filter((d) => d.hidden).map((d) => ({ id: d.id, before: d, after: { ...structuredClone(d), hidden: false } as Drawing }));
      commit(changes);
    },
    lockAll() {
      if (!instrument) return;
      const list = store.list(instrument);
      const lock = !list.every((d) => d.locked);
      commit(list.filter((d) => d.locked !== lock).map((d) => ({ id: d.id, before: d, after: { ...structuredClone(d), locked: lock } as Drawing })));
      renderBar();
    },
    deleteAll() {
      if (!instrument) return;
      // 鎖住的不刪（和 Delete 一樣）
      const live = () => store.list(instrument!).filter((d) => !d.locked);
      const n = live().length;
      if (!n) return hint.notice('鎖住的線不刪');
      // 先問一次（使用者 2026-12-18 選）：底部「刪除 N 條線？　確定」10 秒；換股、改線、復原都會收掉這條，不會刪到別檔
      touchUi.offer(`刪除 ${n} 條線？`, '確定', () => {
        const list = live();
        commit(list.map((d) => ({ id: d.id, before: d, after: undefined })));
        select(undefined);
        // 刪完再出現「已刪除 N 條　復原」10 秒（iPad 沒接鍵盤時沒有 Ctrl＋Z）
        touchUi.offer(`已刪除 ${list.length} 條`);
      });
    },
    setHideAll(on) { setHideAll(on); },
    setSnap(on) {
      settings?.set(SETTING_SNAP, on ? undefined : false);
      notify();
    },
    togglePrices() {
      if (instrument) showPrices(store.list(instrument).map((d) => d.id), core.state().pricesOff, (id) => !!store.get(id));
    },
    inspect() {
      const view = surface.view();
      return {
        instrument, tool, selected, creating: creating !== undefined, input, timeLabels: axisLabels().time.map((l) => l.text),
        priceLabels: axisLabels().price.map(({ text, color, background }) => ({ text, color, background })),
        items: order.map((item) => ({
          id: item.drawing.id,
          kind: item.drawing.kind,
          visible: !!(pr && data && visibleOn(item, data.interval, pr)),
          parts: screenOf(item).length,
          mark: item.drawing.kind === 'mark' ? `${item.drawing.side === 'sell' ? 'sell' : 'buy'} ${markNumber(item.drawing)}` : undefined,
          anchors: item.anchors.map((a) => {
            const y = view?.yOf(a.price);
            return view && Number.isFinite(a.x) && y !== undefined ? { x: view.xOf(a.x), y } : undefined;
          }),
        })),
        ruler: rulerInfo(),
        fills: fills.drawn,
        editing: editor !== undefined,
        hint: hint.text(),
        bar: !bar.element.hidden,
        hideAll: hiddenAll(),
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
      editor?.close();
      offReject();
      offPrices();
      offSettings.forEach((off) => off());
      themeWatch.disconnect();
      bar.dispose();
      hint.dispose();
      touchUi.dispose();
    },
  };

  const updateCursor = (x: number, y: number, flags: { shift: boolean; alt: boolean }) => {
    const c = creating;
    const view = surface.view();
    if (!c || !view) return;
    // Shift：照前一點畫水平或 45 度
    const last = c.points[c.points.length - 1];
    const from = last && c.points.length < toolOf(c.kind)!.points ? screenPoint(last, view) : undefined;
    // Shift 拖一下就量的：Shift 是「量」的意思，不鎖水平或 45 度
    const pt = pointFrom(x, y, c.quick ? { shift: false, alt: flags.alt } : flags, from);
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

  /** 臨時的量尺在畫面上的位置與數字（給測試看）。 */
  const rulerInfo = (): Inspection['ruler'] => {
    const view = surface.view();
    const d = ruler && place0 ? newDrawing('measure', ruler, 'ruler-preview') : undefined;
    const item = d && place0 ? place(d, place0) : undefined;
    const a = item && view ? anchorXY(item, 0, view) : undefined;
    const b = item && view ? anchorXY(item, 1, view) : undefined;
    if (!item || !a || !b) return undefined;
    const m = measured(item.drawing, item.anchors[0]!, item.anchors[1]!);
    return { a, b, bars: m.bars, days: m.days, percent: m.percent };
  };
  let lastTap: { id: string; at: number } | undefined;
  // 吸附、隱藏全部是跟著人走的設定：別台、別張圖改了這裡跟著換；變成隱藏時取消選取（Delete 才不會刪到看不到的線）
  const offSettings = settings ? [SETTING_SNAP, SETTING_HIDE_ALL].map((name) => settings.onChange(name, () => {
    if (hiddenAll()) { select(undefined); hover = undefined; }
    notify();
    surface.requestDraw();
  })) : [];

  // 打開時圖上已經有資料：圖面在登記時會叫 dataChanged（all）
  return core;
}
