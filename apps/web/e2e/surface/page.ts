// 圖面的瀏覽器測試頁（畫線第 3 段，docs/tasks/drawing.md DR-3-1～DR-3-5）：只放 K 線面板，資料是假的（虛構代號 SIM:9101、9102），
// 上面登記一個測試用的小圖層（一條水平線、一小段垂直線、兩個軸標籤），不接伺服器、不做任何工具。
// 樣式（外殼的樣式變數與 K 線的樣式）在 index.html 引用。由 surface.e2e.ts 用 Vite 打包、Playwright 打開；設定放在網址的 # 後面（JSON），測試透過 window.T 讀圖層的紀錄與畫布的像素。
import '../../src/markets.ts';
import { panels } from '../../../../modules/kline-chart/src/index.ts';
import { slotView, tradingMinuteAxis } from '../../../../packages/model/src/drawing/index.ts';
import { venueSchedule } from '../../../../packages/model/src/schedule.ts';
import { crispLine, localToMicros } from '@istock/sdk';
import type {
  AlertAccess, Bar, ChartInterval, ChartSurface, DeviceData, InstrumentId, LayerHost, PanelContext, Quote, SettingsAccess,
  SurfaceChange, SurfaceData, SurfaceFrame, SurfaceLabel, SurfaceLayer, SurfacePointer, SurfaceView, TodaySlot, WatchlistAccess,
} from '@istock/sdk';

/** 測試圖層畫什麼、要不要拿走滑鼠。價格是實際價格，位置是第幾根。 */
export interface LayerConfig {
  /** 水平線的價格；畫在 K 線那一格左邊 [hlineFrom, hlineTo]（CSS 像素）那一段。 */
  hline?: number;
  hlineFrom?: number;
  hlineTo?: number;
  /** 一小段垂直線：第幾根的中心，從那一格的最上面畫到 vlineTo（CSS 像素）。 */
  vline?: number;
  vlineTo?: number;
  priceLabel?: number;
  timeLabel?: number;
  /** 按在水平線上下這麼多（CSS 像素）以內就拿走這一下。 */
  claimNear?: number;
  /** 用掉這幾個鍵。 */
  keys?: string[];
  /** 點一下都收（回 true）。 */
  tap?: boolean;
  /** 指著水平線時的游標。 */
  cursor?: string;
  /** drawTop（十字線那一張畫布）在這個價位畫一條黃色的水平線。 */
  topLine?: number;
  /** 這幾個方法丟錯（一層壞了不讓整張圖停掉）。 */
  throwIn?: string[];
  /** 第二層（z 比較高）也登記一樣的東西，只是顏色不同、不拿走滑鼠。 */
  z?: number;
  /** 軸標籤回的不是陣列（圖層寫錯：圖面要當成沒有，畫線第 6 段補測）。 */
  badLabels?: boolean;
}

export interface PageConfig {
  layout: 'phone' | 'desktop';
  panels: { key: string; instrument: InstrumentId }[];
  /** 每張圖登記的測試圖層；空的或沒寫是不登記。 */
  layers?: LayerConfig[];
  /** 給 K 線今天那一塊的能力（PanelContext.today，電腦版第 6 段）：交出來的那一塊在 T.slots，測試自己打開、收起來。 */
  today?: boolean;
}

export interface LayerLog {
  data: { kind: SurfaceChange['kind']; from?: number; instrument: string; interval: string; bars: number }[];
  views: number;
  draws: number;
  down: { x: number; y: number; kind: string }[];
  move: { x: number; y: number }[];
  up: { x: number; y: number }[];
  cancel: number;
  tap: { x: number; y: number; kind: string }[];
  key: string[];
  keyUp: string[];
  leave: number;
  /** todayChanged 收到的：座標（今天那一塊多寬）或 0（收起來）。 */
  today: number[];
  /** 最後一次畫的：垂直線、水平線在畫布上的位置（實際的點）與像素比。 */
  last?: { vx?: number; hy?: number; ratio: { x: number; y: number }; width: number; height: number };
}

const MAGENTA = 'rgb(255, 0, 255)';
const CYAN = 'rgb(0, 255, 255)';
const YELLOW = 'rgb(255, 255, 0)';
export const LABEL_BG = 'rgb(0, 255, 0)';

const config: PageConfig = JSON.parse(decodeURIComponent(location.hash.slice(1)) || '{"layout":"desktop","panels":[]}') as PageConfig;

// ── 假的資料 ────────────────────────────────────────────────────────────
const DECIMALS = 2;
/** 每一檔的日 K：從 2026-06-01 起的平日，9102 少幾天（暫停交易），同步時圖上有空格。 */
const MISSING: Record<string, ReadonlySet<number>> = { 'SIM:9102': new Set([100, 101, 102, 110]), 'SIM:9104': new Set([110]) };
const days: string[] = [];
for (let d = new Date(Date.UTC(2026, 5, 1)); days.length < 120; d.setUTCDate(d.getUTCDate() + 1)) {
  if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) days.push(d.toISOString().slice(0, 10));
}
/** 9103 的價位是別檔的一百倍：價格軸比較寬（兩張 K 線的價格軸一樣寬時，另一張跟著變寬）。 */
const SCALE: Record<string, number> = { 'SIM:9103': 100 };
/** 9104 第 110 個平日沒有 K 棒，之前的價位只有之後的一半：放大到只看後面時，前一根的收盤在價格範圍外。 */
const scaleOf = (id: InstrumentId, i: number) => (id === 'SIM:9104' && i < 110 ? 0.5 : SCALE[id] ?? 1);
const priceAt = (i: number, seed: number) => 10000 + Math.round(1500 * Math.sin((i + seed) / 9) + 600 * Math.sin((i * 7 + seed) / 5));
const makeBar = (id: InstrumentId, interval: string, start: number, day: string, i: number, seed: number): Bar => {
  const scale = scaleOf(id, i);
  const open = priceAt(i, seed) * scale;
  const close = priceAt(i + 1, seed) * scale;
  return {
    v: 0, type: 'bar', source: 'test', ts: start, instrument: id, interval, start, tradingDay: day,
    open, close, high: Math.max(open, close) + 80 + (i % 5) * 20, low: Math.min(open, close) - 80 - (i % 3) * 20, volume: 1000 + (i % 7) * 300, final: true,
  };
};
const dailyBars = (id: InstrumentId): Bar[] => days.flatMap((day, i) => (MISSING[id]?.has(i) ? [] : [makeBar(id, '1d', localToMicros('SIM', day, 0, 0, 0), day, i, id.endsWith('2') ? 3 : 0)]));
const minuteBars = (id: InstrumentId, interval: string): Bar[] => {
  const step = Number.parseInt(interval, 10) || 1;
  const day = days.at(-1)!;
  const out: Bar[] = [];
  for (let m = 0, i = 0; m < 270; m += step, i++) out.push(makeBar(id, interval, localToMicros('SIM', day, 9, m, 0), day, i, 1));
  return out;
};
const seriesOf = (id: InstrumentId, interval: ChartInterval): Bar[] => (interval.endsWith('m') && interval !== '1mo' ? minuteBars(id, interval) : dailyBars(id));

const barListeners = new Map<InstrumentId, Set<(bar: Bar) => void>>();
const lastBars = new Map<string, Bar>();
const quoteOf = (id: InstrumentId): Quote => {
  const bars = dailyBars(id);
  const last = bars.at(-1)!;
  return {
    instrument: id, name: id.endsWith('2') ? '測試二' : '測試一', priceDecimals: DECIMALS, referencePrice: bars.at(-2)!.close, last: last.close,
    open: last.open, high: last.high, low: last.low, volume: last.volume, ts: last.start, fromSnapshot: false, streamed: false, live: true, trial: false,
  };
};
const noop = () => {};
/** T.holdSeries 的那幾檔的 K 線先不給，等 T.releaseSeries()（換股後新的資料還沒到，畫線第 6 段補測）。 */
const holding = new Set<string>();
const held: (() => void)[] = [];
const data: DeviceData = {
  now: () => localToMicros('SIM', days.at(-1)!, 13, 30, 0),
  quote: quoteOf,
  info: (id) => ({ instrument: id, symbol: id.slice(4), name: quoteOf(id).name, kind: 'stock', priceDecimals: DECIMALS }),
  search: () => [],
  book: () => undefined,
  tape: () => ({ trades: [], gaps: [] }),
  watch: () => noop,
  onConnection: () => noop,
  connection: () => ({ device: 'open', source: 'connected', market: 'open' }),
  series: async (id, interval) => {
    if (holding.has(id)) await new Promise<void>((resolve) => { held.push(resolve); });
    return { bars: seriesOf(id, interval), origin: 'memory' };
  },
  intraday: async () => [],
  onBar: (id, listener) => {
    let set = barListeners.get(id);
    if (!set) { set = new Set(); barListeners.set(id, set); }
    set.add(listener);
    return () => { set.delete(listener); };
  },
  barFor: (id, interval, _adjusted, at) => lastBars.get(`${id}|${interval}|${at}`),
  onStale: () => noop,
  onAction: () => noop,
  actions: async () => [],
  drawings: () => ({ storageName: undefined, open: false, send: () => false, fetchAll: () => Promise.reject(new Error('測試頁沒有線')), fetchDeleted: () => Promise.reject(new Error('測試頁沒有線')), listen: () => noop }),
  onViewed: () => noop,
  indicator: () => Promise.reject(new Error('測試頁沒有指標')),
  indicators: () => [],
};
const memorySettings = (): SettingsAccess => {
  const values = new Map<string, unknown>();
  return { get: (name) => values.get(name), set: (name, value) => { values.set(name, value); }, onChange: () => noop };
};
const watchlist = { groups: () => [], autoGroups: () => [], onChange: () => noop } as unknown as WatchlistAccess;
const alerts = { list: () => [], events: () => [], onChange: () => noop, state: () => 'ready', tradingDay: () => undefined, openEditor: noop, snapshotMode: () => new Set() } as unknown as AlertAccess;

// ── 測試圖層 ────────────────────────────────────────────────────────────
const logs: Record<string, LayerLog[]> = {};
const surfaces: Record<string, ChartSurface<HTMLElement, CanvasRenderingContext2D>> = {};
const removers: Record<string, (() => void)[]> = {};
const slots: Record<string, TodaySlot<HTMLElement>> = {};

function testLayer(cfg: LayerConfig, log: LayerLog, color: string, surface: ChartSurface<HTMLElement, CanvasRenderingContext2D>): SurfaceLayer<CanvasRenderingContext2D> {
  let view: SurfaceView | undefined;
  const boom = (method: string) => { if (cfg.throwIn?.includes(method)) throw new RangeError('測試圖層故意丟錯'); };
  const near = (p: SurfacePointer) => {
    const y = cfg.hline !== undefined ? surface.view()?.yOf(cfg.hline) : undefined;
    return y !== undefined && cfg.claimNear !== undefined && Math.abs(p.y - y) <= cfg.claimNear;
  };
  const priceLabels: readonly SurfaceLabel[] = cfg.priceLabel === undefined ? [] : [{ at: cfg.priceLabel, text: 'P', color: 'rgb(0, 0, 0)', background: LABEL_BG }];
  const timeLabels: readonly SurfaceLabel[] = cfg.timeLabel === undefined ? [] : [{ at: cfg.timeLabel, text: 'T', color: 'rgb(0, 0, 0)', background: LABEL_BG }];
  return {
    dataChanged(d: SurfaceData, change: SurfaceChange) {
      boom('dataChanged');
      log.data.push({ kind: change.kind, ...(change.kind === 'tail' ? { from: change.from } : {}), instrument: d.instrument, interval: d.interval, bars: d.bars.length });
    },
    viewChanged(v) { boom('viewChanged'); view = v; log.views++; },
    draw(frame: SurfaceFrame<CanvasRenderingContext2D>) {
      // 丟錯之前把畫布弄髒（全透明、移位）：圖面要替下一層把狀態還原
      if (cfg.throwIn?.includes('draw')) { frame.context.globalAlpha = 0; frame.context.translate(5000, 5000); }
      boom('draw');
      log.draws++;
      const v = view ?? frame.view;
      const ctx = frame.context;
      ctx.fillStyle = color;
      const last: LayerLog['last'] = { ratio: frame.pixelRatio, width: frame.width, height: frame.height };
      // 一個實際的點寬：用 fillRect 蓋滿整數的點（不是 stroke 的半透明邊）
      if (cfg.hline !== undefined) {
        const y = v.yOf(cfg.hline);
        if (y !== undefined) {
          const cy = crispLine(y, frame.pixelRatio.y, 1);
          const from = Math.round((cfg.hlineFrom ?? 0) * frame.pixelRatio.x);
          const to = Math.round((cfg.hlineTo ?? v.width) * frame.pixelRatio.x);
          ctx.fillRect(from, cy - 0.5, to - from, 1);
          last.hy = cy;
        }
      }
      if (cfg.vline !== undefined) {
        const cx = crispLine(v.xOf(cfg.vline), frame.pixelRatio.x, 1);
        ctx.fillRect(cx - 0.5, 0, 1, Math.round((cfg.vlineTo ?? 20) * frame.pixelRatio.y));
        last.vx = cx;
      }
      log.last = last;
    },
    ...(cfg.topLine === undefined ? {} : { drawTop: (frame: SurfaceFrame<CanvasRenderingContext2D>) => {
      const y = frame.view.yOf(cfg.topLine!);
      if (y === undefined) return;
      frame.context.fillStyle = YELLOW;
      frame.context.fillRect(0, crispLine(y, frame.pixelRatio.y, 1) - 0.5, Math.round(80 * frame.pixelRatio.x), 1);
    } }),
    priceLabels: () => { boom('priceLabels'); return cfg.badLabels ? ({} as never) : priceLabels; },
    timeLabels: () => { boom('timeLabels'); return cfg.badLabels ? ('T' as never) : timeLabels; },
    hover: (p) => { boom('hover'); return cfg.cursor && near(p) ? cfg.cursor : undefined; },
    pointerDown(p) {
      boom('pointerDown');
      if (!near(p)) return false;
      log.down.push({ x: p.x, y: p.y, kind: p.kind });
      return true;
    },
    pointerMove(p) { log.move.push({ x: p.x, y: p.y }); },
    pointerUp(p) { log.up.push({ x: p.x, y: p.y }); },
    pointerCancel() { log.cancel++; },
    tap(p) { boom('tap'); log.tap.push({ x: p.x, y: p.y, kind: p.kind }); return !!cfg.tap; },
    keyDown(k) { boom('keyDown'); log.key.push(k.key); return !!cfg.keys?.includes(k.key); },
    keyUp(k) { log.keyUp.push(k.key); },
    leave() { log.leave++; },
    todayChanged(today) { log.today.push(today?.width ?? 0); },
  };
}
const emptyLog = (): LayerLog => ({ data: [], views: 0, draws: 0, down: [], move: [], up: [], cancel: 0, tap: [], key: [], keyUp: [], leave: 0, today: [] });

const addLayers = (key: string, cfgs: readonly LayerConfig[]) => {
  const surface = surfaces[key]!;
  cfgs.forEach((cfg, n) => {
    const log = emptyLog();
    (logs[key] ??= []).push(log);
    (removers[key] ??= []).push(surface.addLayer(testLayer(cfg, log, n === 0 ? MAGENTA : CYAN, surface), cfg.z ?? 0));
  });
};

// ── 面板 ────────────────────────────────────────────────────────────────
const root = document.getElementById('root')!;
root.className = config.layout === 'phone' ? 'surface-phone' : 'surface-desktop';
const built: { key: string; dispose(): void; setInstrument(id: InstrumentId): void }[] = [];
for (const p of config.panels) {
  const element = document.createElement('div');
  element.className = 'surface-panel';
  element.dataset.key = p.key;
  root.append(element);
  const context: PanelContext<HTMLElement> = {
    element, phase: () => undefined, data, watchlist, alerts, settings: memorySettings(), link: 'A', layout: config.layout, key: p.key,
    perf: { begin: noop, priceWritten: noop, chartSet: noop },
    select: noop, preload: noop,
    widgets: () => ({ setInstrument: noop, dispose: noop }),
    ...(config.today ? { today: { offer: (slot: TodaySlot<HTMLElement>) => { slots[p.key] = slot; return () => { delete slots[p.key]; }; } } } : {}),
    layers: (surface): LayerHost => {
      surfaces[p.key] = surface as ChartSurface<HTMLElement, CanvasRenderingContext2D>;
      if (config.layers?.length) addLayers(p.key, config.layers);
      return { dispose: () => { for (const r of removers[p.key] ?? []) r(); } };
    },
  };
  const panel = panels.kline(context);
  panel.setInstrument(p.instrument);
  built.push({ key: p.key, dispose: () => panel.dispose(), setInstrument: (id) => panel.setInstrument(id) });
}

// ── 給測試讀的 ──────────────────────────────────────────────────────────
type Rgba = [number, number, number, number];
const holderOf = (key: string) => document.querySelector<HTMLElement>(`.surface-panel[data-key="${key}"] .kl-chart`)!;
/** K 線那一格、右邊的價格軸、下面的時間軸各自的畫布（每格有兩張：底下那張畫 K 棒與圖層，上面那張畫十字線）。 */
const canvases = (key: string) => {
  const holder = holderOf(key);
  const row = holder.querySelector('table tr')!;
  const cells = row.querySelectorAll(':scope > td');
  const pane = cells[1]!.querySelector('canvas')!;
  // 十字線那一張（drawTop 畫在這裡）
  const paneTop = cells[1]!.querySelectorAll('canvas')[1]!;
  const rows = holder.querySelectorAll('table > tr, table > tbody > tr');
  const timeRow = rows[rows.length - 1]!;
  // 軸的標籤畫在上面那一張（和十字線的標籤同一張）
  const price = [...cells[2]!.querySelectorAll('canvas')];
  const time = [...timeRow.querySelectorAll(':scope > td')[1]!.querySelectorAll('canvas')];
  return { pane, paneTop, price, time };
};
const pixels = (canvas: HTMLCanvasElement) => {
  const ctx = canvas.getContext('2d')!;
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return { width: canvas.width, height: canvas.height, at: (x: number, y: number): Rgba => { const i = (y * canvas.width + x) * 4; return [img.data[i]!, img.data[i + 1]!, img.data[i + 2]!, img.data[i + 3]!]; } };
};
const magentaness = ([r, g, b]: Rgba) => Math.min(r, b) - g;
const greenness = ([r, g, b]: Rgba) => g - Math.max(r, b);
/** 一列（或一行）裡顏色像 pred 的連續一段的中心（實際的點）；沒有是 undefined。 */
const runCenter = (get: (i: number) => Rgba, from: number, to: number, pred: (c: Rgba) => boolean, near?: number): number | undefined => {
  const runs: [number, number][] = [];
  let start = -1;
  for (let i = from; i <= to; i++) {
    const hit = pred(get(i));
    if (hit && start < 0) start = i;
    if ((!hit || i === to) && start >= 0) { runs.push([start, hit ? i : i - 1]); start = -1; }
  }
  if (!runs.length) return undefined;
  const centers = runs.map(([a, b]) => (a + b + 1) / 2);
  if (near === undefined) return centers[0];
  return centers.reduce((best, c) => (Math.abs(c - near) < Math.abs(best - near) ? c : best));
};

/** 軸標籤（綠底）的外框中心（實際的點；字是黑的，所以看整個外框，不看一列）。 */
const labelBox = (p: ReturnType<typeof pixels>) => {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let y = 0; y < p.height; y++) for (let x = 0; x < p.width; x++) {
    if (greenness(p.at(x, y)) <= 150) continue;
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  return x1 < 0 ? undefined : { x: (x0 + x1 + 1) / 2, y: (y0 + y1 + 1) / 2 };
};

/** 一次量：圖層畫的垂直線、第 k 根 K 棒的中心、兩個軸標籤的中心，與圖層用的畫面算出來的位置（都是實際的點）。 */
function sample(key: string, k: number) {
  // 有畫過的那一層（丟錯的那層沒有 last）
  const log = logs[key]?.find((l) => l.last);
  const view = surfaces[key]?.view();
  const bar = (surfaces[key]?.data()?.bars ?? [])[k];
  if (!log?.last || !view || !bar) return undefined;
  const { pane, price, time } = canvases(key);
  const ratio = log.last.ratio;
  const p = pixels(pane);
  // 垂直線：最上面幾列的洋紅色
  const vx = runCenter((x) => p.at(x, 2), 0, p.width - 1, (c) => magentaness(c) > 150);
  // 第 k 根：實體中間那一列，從圖層算的位置往兩邊找不是底色的那一段
  const mid = (bar.open + bar.close) / 2 / 10 ** DECIMALS;
  const y = Math.round((view.yOf(mid) ?? 0) * ratio.y);
  const bg = p.at(1, p.height - 2);
  const expectX = view.xOf(k) * ratio.x;
  const differs = (c: Rgba) => Math.abs(c[0] - bg[0]) + Math.abs(c[1] - bg[1]) + Math.abs(c[2] - bg[2]) > 90 && magentaness(c) < 100;
  const span = Math.ceil(view.barSpacing * ratio.x);
  const candle = runCenter((x) => p.at(x, y), Math.max(0, Math.floor(expectX - span)), Math.min(p.width - 1, Math.ceil(expectX + span)), differs, expectX);
  const priceY = price.map((c) => labelBox(pixels(c))).find((b) => b)?.y;
  const timeX = time.map((c) => labelBox(pixels(c))).find((b) => b)?.x;
  return {
    vx, candle, expectX, priceY, timeX,
    expectPriceY: surfaces[key] && (config.layers?.[0]?.priceLabel !== undefined) ? (view.yOf(config.layers[0].priceLabel!) ?? Number.NaN) * ratio.y : undefined,
    expectTimeX: config.layers?.[0]?.timeLabel !== undefined ? view.xOf(config.layers[0].timeLabel!) * ratio.x : undefined,
    barSpacing: view.barSpacing,
  };
}

/** 水平線那一行（x 是 CSS 像素）上下的顏色：洋紅色的列與它的上下兩列。 */
function hlineColumn(key: string, xMedia: number) {
  const { pane } = canvases(key);
  const log = logs[key]![0]!;
  const p = pixels(pane);
  const x = Math.round(xMedia * log.last!.ratio.x);
  const rows: number[] = [];
  for (let y = 0; y < p.height; y++) if (magentaness(p.at(x, y)) > 20) rows.push(y);
  return { rows, strong: rows.filter((y) => magentaness(p.at(x, y)) > 200), expect: log.last!.hy, ratio: log.last!.ratio, canvasHeight: p.height };
}

/** 在 K 線那一格的 (x, y)（CSS 像素）送一個滾輪事件，等圖表畫完那一格（同一個 requestAnimationFrame 輪到這裡時）量一次。 */
function wheelAndSample(key: string, k: number, deltaY: number, at: { x: number; y: number }) {
  const { pane } = canvases(key);
  const r = pane.getBoundingClientRect();
  const target = document.elementFromPoint(r.left + at.x, r.top + at.y)!;
  target.dispatchEvent(new WheelEvent('wheel', { deltaY, deltaMode: 0, clientX: r.left + at.x, clientY: r.top + at.y, bubbles: true, cancelable: true }));
  return new Promise((resolve) => requestAnimationFrame(() => resolve(sample(key, k))));
}

/**
 * 拖圖時量「下一次移動之後的第一格」：測試端用真的滑鼠移動，這裡在 document 的冒泡階段（圖表的處理之後）排一個 rAF，
 * 和圖表因為這次移動排的重畫是同一格。
 */
function sampleAfterNextMove(key: string, k: number) {
  // 先排好再移動：存起來，移動完再用 window.T.pending 拿結果
  window.T.pending = new Promise((resolve) => {
    document.addEventListener('mousemove', () => requestAnimationFrame(() => resolve(sample(key, k))), { once: true });
  });
}

/**
 * 第 1 段的 slotView（線的格式用的橫軸）算的「第幾根」：那一天盤中正中間的時刻（暫停交易、這一檔沒有 K 棒的日子也可以問）。
 * 給 DR 的對照：同一個時刻在 slotView 的位置，經圖面的 xOf，要落在圖表真的畫 K 棒的地方（含同步的空格）。
 */
function slotOfDay(key: string, day: string) {
  const d = surfaces[key]?.data();
  if (!d) return undefined;
  const view = slotView(tradingMinuteAxis(venueSchedule('SIM')), d.interval, d.bars.map((b) => b.start));
  // 11:15 是 09:00～13:30 的正中間：在日 K 那一根的中心
  return view.slotOf(localToMicros('SIM', day, 11, 15, 0));
}
const dayAt = (i: number) => days[i]!;

/** 推一根新的 K 棒（或改最後一根）給開著這一檔的圖：分 K 走 onBar 的路。 */
function pushBar(id: InstrumentId, change: 'last' | 'next') {
  const bars = dailyBars(id);
  const last = bars.at(-1)!;
  const day = change === 'next' ? '2026-11-17' : last.tradingDay;
  const start = change === 'next' ? localToMicros('SIM', day, 0, 0, 0) : last.start;
  const bar: Bar = { ...last, start, tradingDay: day, close: last.close + 50, high: Math.max(last.high, last.close + 50) };
  lastBars.set(`${id}|1d|${start}`, bar);
  for (const l of barListeners.get(id) ?? []) l({ ...bar, interval: '1d' });
}

/** 每一格的時間（DR-3-5）：連續滾輪縮放、左右拖 ms 毫秒，記每個 requestAnimationFrame 之間隔多久。 */
async function frameTimes(key: string, ms: number) {
  const { pane } = canvases(key);
  const r = pane.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const target = document.elementFromPoint(cx, cy)!;
  const gaps: number[] = [];
  const t0 = performance.now();
  let prev = t0;
  let n = 0;
  await new Promise<void>((resolve) => {
    const tick = (now: number) => {
      gaps.push(now - prev);
      prev = now;
      n++;
      // 單數秒縮放、雙數秒左右捲（橫向滾輪：圖表的拖曳要真的滑鼠才動，橫向捲走的是同一條 scroll 的路）
      const phase = Math.floor((now - t0) / 1000) % 2;
      const sign = n % 20 < 10 ? 1 : -1;
      target.dispatchEvent(new WheelEvent('wheel', { ...(phase === 0 ? { deltaY: 40 * sign } : { deltaX: 60 * sign }), clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
      if (now - t0 < ms) requestAnimationFrame(tick);
      else resolve();
    };
    requestAnimationFrame(tick);
  });
  return gaps.slice(1);
}

declare global {
  interface Window {
    T: {
      logs: typeof logs; surfaces: typeof surfaces; slots: typeof slots; addLayers: typeof addLayers; removers: typeof removers;
      sample: typeof sample; hlineColumn: typeof hlineColumn; wheelAndSample: typeof wheelAndSample; sampleAfterNextMove: typeof sampleAfterNextMove; pending?: Promise<unknown>;
      pushBar: typeof pushBar; frameTimes: typeof frameTimes; canvases: typeof canvases; dispose(key: string): void;
      setInstrument(key: string, id: InstrumentId): void;
      slotOfDay: typeof slotOfDay; dayAt: typeof dayAt;
      holdSeries(ids: InstrumentId[]): void; releaseSeries(): number;
    };
  }
}
window.T = {
  logs, surfaces, slots, addLayers, removers, sample, hlineColumn, wheelAndSample, sampleAfterNextMove, pushBar, frameTimes, canvases, slotOfDay, dayAt,
  dispose: (key) => { built.find((b) => b.key === key)?.dispose(); },
  setInstrument: (key, id) => { built.find((b) => b.key === key)?.setInstrument(id); },
  holdSeries: (ids) => { for (const id of ids) holding.add(id); },
  releaseSeries: () => { holding.clear(); const n = held.length; for (const r of held.splice(0)) r(); return n; },
};
