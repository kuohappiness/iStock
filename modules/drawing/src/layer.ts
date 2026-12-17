// 畫線模組的圖層（畫線第 4 段）：每張 K 線圖建一個（說明書的 provides.layers，打開 K 線圖時載入這個小檔）。
// 這裡只放：裝置上的線（store，整個 App 一份，sync.ts）、工具列（電腦與 iPad 版，直排貼在 K 線左緣）與一層「轉接」：
// 畫線的程式（core/，畫、選取、拖、吸附、上一步）要等這一檔有線、或點了工具（Alt＋T 這類快捷鍵）才載入（DR-4-7「沒有線的股票不載入畫線模組的程式」）；
// 載入過一次之後，之後打開的圖都直接用（不會再下載）。
// 台指期（TAIFEX）的時段還沒由市場模組提供：不顯示工具列、不畫（backlog，畫線第 1 段 S7）。
import type { LayerContext, LayerProvider, SurfaceChange, SurfaceData, SurfaceKey, SurfaceLayer, SurfacePointer, SurfaceView } from '@istock/sdk';
import { drawPerf } from './perf.ts';
import type { DrawingStore } from './store/store.ts';
import { sharedStore } from './sync.ts';
import { TOOLS } from './tools/index.ts';
import type { Core, CoreState, Inspection, ToolKind } from './core/index.ts';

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
  let wantedTool: { kind: ToolKind; sticky: boolean; at: number } | undefined;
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
    b.addEventListener('pointerdown', (e) => e.stopPropagation());
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const kind = def.kind as ToolKind;
      const state = core?.state();
      // 再點一次選中的工具：取消
      if (state?.tool === kind && e.detail < 2) { core!.setTool(undefined); return; }
      pick(kind, e.detail >= 2);
    });
    buttons.set(def.kind as ToolKind, b);
    tools.append(b);
  }
  const showHidden = document.createElement('button');
  showHidden.type = 'button';
  showHidden.className = 'dr-tool dr-unhide';
  showHidden.hidden = true;
  showHidden.addEventListener('pointerdown', (e) => e.stopPropagation());
  showHidden.addEventListener('click', (e) => { e.stopPropagation(); core?.showHidden(); });
  tools.append(showHidden);
  // 滑鼠移到工具列上：先載入畫線的程式（點下去就能畫）
  tools.addEventListener('pointerenter', () => { void importCore().catch(() => undefined); });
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
  };
  const placeTools = () => { tools.hidden = !desktop || !enabled(); };

  const pick = (kind: ToolKind, sticky: boolean) => {
    if (!enabled() || !desktop) return;
    if (core) { core.setTool(kind, sticky); return; }
    wantedTool = { kind, sticky, at: performance.now() };
    start();
  };

  // ── 載入畫線的程式 ──────────────────────────────────────────────────
  const build = (m: CoreModule) => {
    if (disposed || core || !store) return;
    core = m.createCore({ surface, data: ctx.data, store, layout: ctx.layout, onState: showState });
    if (data) core.dataChanged?.(data, { kind: 'all' });
    const view = surface.view();
    if (view) core.viewChanged?.(view);
    if (wantedTool) {
      core.setTool(wantedTool.kind, wantedTool.sticky);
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

  void sharedStore(ctx.data.drawings()).then((s) => {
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
      core?.dispose();
      tools.remove();
    },
  };
}

const NONE: readonly never[] = [];
