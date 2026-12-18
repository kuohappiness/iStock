// 畫線模組的圖層（畫線第 4 段）：每張 K 線圖建一個（說明書的 provides.layers，打開 K 線圖時載入這個小檔）。
// 這裡只放：裝置上的線（store，整個 App 一份，sync.ts）、工具列（電腦與 iPad 版，直排貼在 K 線左緣）與一層「轉接」：
// 畫線的程式（core/，畫、選取、拖、吸附、上一步）要等這一檔有線、或點了工具（Alt＋T 這類快捷鍵）才載入（DR-4-7「沒有線的股票不載入畫線模組的程式」）；
// 載入過一次之後，之後打開的圖都直接用（不會再下載）。
// 台指期（TAIFEX）的時段還沒由市場模組提供：不顯示工具列、不畫（backlog，畫線第 1 段 S7）。
// 觸控（第 6 段）：工具列按鈕在觸控螢幕上 36 點（style.css）；記下點工具的是手指、筆還是滑鼠（手指與筆畫時出現「取消」「完成」）；
// 工具列分上下兩組，下半（.dr-extra：顯示藏起來的線，第 5 段加吸附、鎖定、隱藏、刪除全部）在觸控螢幕 1180 寬以下收成一顆「⋯」（P11-O notes）。
import type { LayerContext, LayerProvider, SurfaceChange, SurfaceData, SurfaceKey, SurfaceLayer, SurfacePointer, SurfaceView } from '@istock/sdk';
import { drawPerf } from './perf.ts';
import type { DrawingStore } from './store/store.ts';
import { sharedStore } from './sync.ts';
import { TOOLS } from './tools/index.ts';
import type { Core, CoreState, Inspection, ToolKind } from './core/index.ts';

/** 跟著人走的設定的名稱（core/index.ts 也用這兩個；寫在這裡，進入點不必載入核心）。 */
const SETTING_SNAP = 'snap';
type Via = SurfacePointer['kind'];
/** 💡 觸控螢幕、這個寬度以下（iPad 橫放 1180）工具列下半收成「⋯」（P11-O notes〈縮到 1180 寬〉：按鈕 36 點，直排放不下）。滑鼠的電腦照舊。 */
export const COLLAPSE_QUERY = '(max-width: 1180px) and (pointer: coarse)';
const viaOf = (e: PointerEvent): Via => (e.pointerType === 'touch' ? 'touch' : e.pointerType === 'pen' ? 'pen' : 'mouse');

type CoreModule = typeof import('./core/index.ts');
let coreModule: CoreModule | undefined;
let coreImport: Promise<CoreModule> | undefined;
/** 載入畫線的程式（同一個 App 只下載一次）。 */
const importCore = (): Promise<CoreModule> => (coreImport ??= import('./core/index.ts').then((m) => { coreModule = m; return m; }, (error: unknown) => { coreImport = undefined; throw error; }));

/** 圖層的上下順序：畫在 K 棒、均線、之後的指標標記上面。 */
const Z = 10;

const SVG = 'http://www.w3.org/2000/svg';

/** 圖層提供者；inspect 給測試看（畫線的程式還沒載入時 loaded 是 false）。 */
export interface DrawingLayer extends LayerProvider {
  inspect(): ({ loaded: false } | ({ loaded: true } & Inspection));
}

export function createDrawingLayer(ctx: LayerContext<HTMLElement, CanvasRenderingContext2D>): DrawingLayer {
  const { surface } = ctx;
  let core: Core | undefined;
  let store: DrawingStore | undefined;
  let data: SurfaceData | undefined;
  let venue = '';
  let wantedTool: { kind: ToolKind; sticky: boolean; at: number; via: Via } | undefined;
  /** 上一次按工具列的是手指、筆還是滑鼠。 */
  let via: Via = 'mouse';
  let disposed = false;
  let offStore: (() => void) | undefined;

  const desktop = ctx.layout === 'desktop';
  const enabled = () => venue !== '' && venue !== 'TAIFEX';

  // ── 工具列 ────────────────────────────────────────────────────────
  const tools = document.createElement('div');
  tools.className = 'dr-tools';
  tools.hidden = true;
  const buttons = new Map<ToolKind, HTMLButtonElement>();
  for (const def of TOOLS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'dr-tool';
    b.dataset.tool = def.kind;
    b.title = `${def.title}（Alt＋${def.key}；連點兩下可以連續畫）`;
    b.setAttribute('aria-label', def.title);
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', def.icon);
    svg.append(path);
    b.append(svg);
    // 按工具列不讓圖表收到（不拖圖、不出十字線）
    b.addEventListener('pointerdown', (e) => { e.stopPropagation(); via = viaOf(e); });
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const kind = def.kind as ToolKind;
      const state = core?.state();
      // 再點一次選中的工具：取消
      if (state?.tool === kind && e.detail < 2) { core!.setTool(undefined); return; }
      pick(kind, e.detail >= 2, via);
    });
    buttons.set(def.kind as ToolKind, b);
    tools.append(b);
  }
  // 工具列下半：不是畫線工具的按鈕。窄的時候收成「⋯」，點了展開在旁邊
  const extra = document.createElement('div');
  extra.className = 'dr-extra';
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'dr-tool dr-more';
  more.textContent = '⋯';
  more.title = '更多';
  more.setAttribute('aria-label', '更多');
  more.setAttribute('aria-expanded', 'false');
  more.hidden = true;
  more.addEventListener('pointerdown', (e) => e.stopPropagation());
  more.addEventListener('click', (e) => { e.stopPropagation(); setOpen(!tools.classList.contains('dr-extra-open')); });
  const setOpen = (open: boolean) => {
    tools.classList.toggle('dr-extra-open', open);
    more.setAttribute('aria-expanded', String(open));
  };
  const extraButton = (cls: string, title: string, icon: string, act: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `dr-tool ${cls}`;
    b.title = title;
    b.setAttribute('aria-label', title);
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', icon);
    svg.append(path);
    b.append(svg);
    b.addEventListener('pointerdown', (e) => e.stopPropagation());
    b.addEventListener('click', (e) => { e.stopPropagation(); setOpen(false); act(); });
    extra.append(b);
    return b;
  };
  const snapButton = extraButton('dr-snap', '吸附開高低收與端點（按住 Alt 暫時不吸）', 'M4 2 V8 A4 4 0 0 0 12 8 V2 M4 5 H6 M10 5 H12', () => {
    const on = ctx.settings.get(SETTING_SNAP) === false;
    ctx.settings.set(SETTING_SNAP, on ? undefined : false);
    showSnap();
  });
  const lockButton = extraButton('dr-lock-all', '這一檔的線全部鎖住', 'M4 7 H12 V14 H4 Z M5.5 7 V5 A2.5 2.5 0 0 1 10.5 5 V7', () => core?.lockAll());
  const hideButton = extraButton('dr-hide-all', '隱藏這一檔全部的線', 'M1 8 Q8 2 15 8 Q8 14 1 8 Z M8 6 A2 2 0 1 0 8 10 A2 2 0 1 0 8 6', () => {
    const state = core?.state();
    if (core && state) core.setHideAll(!state.hideAll);
  });
  const deleteButton = extraButton('dr-delete-all', '刪除這一檔沒鎖的線（Ctrl＋Z 可以復原）', 'M3 4 H13 M6 4 V2 H10 V4 M4 4 L5 14 H11 L12 4', () => core?.deleteAll());
  const showHidden = document.createElement('button');
  showHidden.type = 'button';
  showHidden.className = 'dr-tool dr-unhide';
  showHidden.hidden = true;
  showHidden.addEventListener('pointerdown', (e) => e.stopPropagation());
  showHidden.addEventListener('click', (e) => { e.stopPropagation(); setOpen(false); core?.showHidden(); });
  extra.append(showHidden);
  tools.append(more, extra);
  const narrow = typeof matchMedia === 'function' ? matchMedia(COLLAPSE_QUERY) : undefined;
  /** 整排展開時放不放得進 K 線那一格（上下留 8 點）：iPad Pro 11 吋橫放 1194 寬不算窄，但高度和 1180×820 差不多（查核第 6 段建議 6）。 */
  const fits = () => {
    const was = tools.classList.contains('dr-collapsed');
    more.hidden = true;
    tools.classList.remove('dr-collapsed');
    const ok = tools.offsetTop + tools.offsetHeight <= surface.overlay.clientHeight - 8;
    tools.classList.toggle('dr-collapsed', was);
    return ok;
  };
  /** 下半有看得到的按鈕、而且窄（觸控螢幕 1180 寬以下）或放不下：收成「⋯」。 */
  const placeExtra = () => {
    const any = [...extra.children].some((c) => !(c as HTMLElement).hidden);
    const collapse = any && (!!narrow?.matches || !fits());
    tools.classList.toggle('dr-collapsed', collapse);
    more.hidden = !collapse || !any;
    if (!collapse || !any) setOpen(false);
  };
  narrow?.addEventListener('change', placeExtra);
  const resized = typeof ResizeObserver === 'function' ? new ResizeObserver(() => placeExtra()) : undefined;
  resized?.observe(surface.overlay);
  const showSnap = () => {
    const on = ctx.settings.get(SETTING_SNAP) !== false;
    snapButton.classList.toggle('on', on);
    snapButton.setAttribute('aria-pressed', String(on));
  };
  showSnap();
  const offSnap = ctx.settings.onChange(SETTING_SNAP, showSnap);
  // 滑鼠移到工具列上：先載入畫線的程式（點下去就能畫）
  tools.addEventListener('pointerenter', () => { void importCore().catch(() => undefined); });
  // 按工具列不拿走焦點：刪除全部之後直接按 Ctrl＋Z 就能復原
  tools.addEventListener('mousedown', (e) => e.preventDefault());
  tools.addEventListener('click', (e) => { if (e.detail > 0) (surface.overlay.parentElement as HTMLElement | null)?.focus({ preventScroll: true }); }, true);
  surface.overlay.append(tools);

  const showState = (state: CoreState) => {
    for (const [kind, b] of buttons) {
      b.classList.toggle('active', state.tool === kind);
      b.classList.toggle('sticky', state.tool === kind && state.sticky);
      b.setAttribute('aria-pressed', String(state.tool === kind));
    }
    showHidden.hidden = state.hidden === 0;
    showHidden.textContent = `顯示 ${state.hidden}`;
    showHidden.title = `顯示這一檔藏起來的 ${state.hidden} 條線`;
    // 隱藏全部：開著時眼睛是亮的、寫著藏了幾條（P11-O 手機的那一顆也是這樣）
    hideButton.classList.toggle('on', state.hideAll);
    hideButton.setAttribute('aria-pressed', String(state.hideAll));
    hideButton.title = state.hideAll ? `顯示這一檔的 ${state.count} 條線` : '隱藏這一檔全部的線';
    lockButton.classList.toggle('on', state.allLocked);
    lockButton.setAttribute('aria-pressed', String(state.allLocked));
    lockButton.title = state.allLocked ? '這一檔的線全部解鎖' : '這一檔的線全部鎖住';
    for (const b of [lockButton, hideButton, deleteButton]) b.disabled = state.count === 0;
    showSnap();
    placeExtra();
  };
  const placeTools = () => { tools.hidden = !desktop || !enabled(); };

  const pick = (kind: ToolKind, sticky: boolean, from: Via = 'mouse') => {
    if (!enabled() || !desktop) return;
    setOpen(false);
    if (core) { core.setTool(kind, sticky, from); return; }
    wantedTool = { kind, sticky, at: performance.now(), via: from };
    start();
  };

  // ── 載入畫線的程式 ──────────────────────────────────────────────────
  const build = (m: CoreModule) => {
    if (disposed || core || !store) return;
    core = m.createCore({ surface, data: ctx.data, store, layout: ctx.layout, settings: ctx.settings, onState: showState });
    if (data) core.dataChanged?.(data, { kind: 'all' });
    const view = surface.view();
    if (view) core.viewChanged?.(view);
    if (wantedTool) {
      core.setTool(wantedTool.kind, wantedTool.sticky, wantedTool.via);
      if (drawPerf.enabled) drawPerf.toolReady.push(performance.now() - wantedTool.at);
      wantedTool = undefined;
    }
    showState(core.state());
    surface.requestDraw();
  };
  const start = () => {
    if (core || disposed || !store) return;
    if (coreModule) { build(coreModule); return; }
    importCore().then(build, (error: unknown) => console.error('畫線的程式載入失敗', error instanceof Error ? error.name : typeof error));
  };
  /** 這一檔有線、或畫線的程式已經在了：建起來。 */
  const check = () => {
    if (core || !store || !data || !enabled()) return;
    if (coreModule || store.list(data.instrument).length > 0) start();
  };

  void sharedStore(ctx.data.drawings(), { serverNow: () => ctx.data.now() }).then((s) => {
    if (disposed) return;
    store = s.store;
    countLines();
    offStore = store.onChange((changed) => { if (data && changed.has(data.instrument)) { countLines(); check(); } });
    check();
    if (wantedTool) start();
  }, (error: unknown) => console.error('畫線的資料開不了', error instanceof Error ? error.name : typeof error));

  /** 這一檔有幾條線（量效能時記；store 變了、換股才重數，不每格數）。 */
  let lineCount = 0;
  const countLines = () => { lineCount = drawPerf.enabled && data && store ? store.list(data.instrument).length : 0; };
  /** 量效能時（DR-4-1）記這一段花多久；平常只看一個布林值。 */
  const timed = <T>(run: () => T): T => {
    if (!drawPerf.enabled) return run();
    const t0 = performance.now();
    const out = run();
    drawPerf.add(performance.now() - t0, lineCount);
    return out;
  };

  // ── 轉接：畫線的程式還沒載入時，只記下資料、處理選工具的快捷鍵 ──────────
  const layer: SurfaceLayer<CanvasRenderingContext2D> = {
    dataChanged(next: SurfaceData, change: SurfaceChange) {
      if (next.instrument !== data?.instrument) {
        const at = next.instrument.indexOf(':');
        venue = at > 0 ? next.instrument.slice(0, at) : '';
        placeTools();
      }
      data = next;
      if (change.kind === 'all') countLines();
      core?.dataChanged?.(next, change);
      check();
    },
    viewChanged: (view: SurfaceView) => timed(() => core?.viewChanged?.(view)),
    draw: (frame) => timed(() => core?.draw?.(frame)),
    drawTop: (frame) => timed(() => core?.drawTop?.(frame)),
    priceLabels: () => timed(() => core?.priceLabels?.() ?? NONE),
    timeLabels: () => timed(() => core?.timeLabels?.() ?? NONE),
    hover: (p: SurfacePointer) => core?.hover?.(p),
    leave: () => core?.leave?.(),
    pointerDown: (p: SurfacePointer) => core?.pointerDown?.(p) ?? false,
    pointerMove: (p: SurfacePointer) => core?.pointerMove?.(p),
    pointerUp: (p: SurfacePointer) => core?.pointerUp?.(p),
    pointerCancel: () => core?.pointerCancel?.(),
    tap: (p: SurfacePointer) => core?.tap?.(p) ?? false,
    keyDown(k: SurfaceKey) {
      if (core?.keyDown?.(k)) return true;
      // Alt＋字母選工具（還沒載入也可以）
      if (k.alt && !k.ctrl && !k.meta && desktop && enabled()) {
        const def = TOOLS.find((t) => k.code === `Key${t.key}`);
        if (def) { pick(def.kind as ToolKind, false); return true; }
      }
      return false;
    },
    keyUp: (k: SurfaceKey) => core?.keyUp?.(k),
  };
  const remove = surface.addLayer(layer, Z);

  return {
    inspect: () => (core ? { loaded: true as const, ...core.inspect() } : { loaded: false as const }),
    dispose() {
      if (disposed) return;
      disposed = true;
      remove();
      offStore?.();
      offSnap();
      core?.dispose();
      narrow?.removeEventListener('change', placeExtra);
      resized?.disconnect();
      tools.remove();
    },
  };
}

const NONE: readonly never[] = [];
