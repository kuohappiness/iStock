// 畫線核心的瀏覽器測試頁（畫線第 4 段，docs/tasks/drawing.md DR-4-1～DR-4-6）：K 線面板＋真的畫線模組（modules/drawing 的圖層），
// 資料是假的（虛構代號 SIM:9101、9102；TAIFEX:9901 是期貨：夜盤接日盤、整數點、沒有除權息），伺服器換成頁面裡的假伺服器（fake-server.ts）。
// 日 K 120 根（從 2026-06-01 起的平日）、週 K 由日 K 合成、5 分 K 是最後三天（由 1 分 K 合成，最後三天的日 K 由分 K 算出來，開高低收對得上）；
// 第 115 天除息一次（還原的因子 0.9）。設定放在網址的 # 後面（JSON）；測試透過 window.D 讀線在畫面上的位置、假伺服器、效能紀錄。
import '../../src/markets.ts';
import { panels } from '../../../../modules/kline-chart/src/index.ts';
import { createDrawingLayer } from '../../../../modules/drawing/src/layer.ts';
import type { DrawingLayer } from '../../../../modules/drawing/src/layer.ts';
import { drawPerf } from '../../../../modules/drawing/src/perf.ts';
import { tuning } from '../../../../modules/drawing/src/tuning.ts';
import { adjustDailyBars, levelBars, localToMicros, marketDays, mergeBars, mergeDailyBars, parseInstrumentId, strokeOf } from '@istock/sdk';
import type {
  AlertAccess, Bar, ChartInterval, ChartSurface, ContinuousRoll, CorporateAction, DeviceData, Drawing, InstrumentId, LayerHost, PanelContext, Quote, SettingsAccess, WatchlistAccess,
} from '@istock/sdk';
import { fakeServer } from './fake-server.ts';

export interface DrawingPageConfig {
  layout: 'phone' | 'desktop';
  panels: { key: string; instrument: InstrumentId }[];
  /** 假伺服器一開始就有的線。 */
  lines?: Drawing[];
  /** 不登記畫線的圖層（量「沒有線」的基準）。 */
  noLayer?: boolean;
  /** 量效能：打開畫線那一層每格的計時。 */
  perf?: boolean;
  /** 除權息清單多一筆日期寫壞的（backlog 第 3 段：要換基準的線丟 RangeError，其他照畫）。 */
  badAction?: boolean;
  /** 期貨照換月調平（台指期第 5 段）：第 day 個交易日換到新的月份、價差是 spread；null 是沒有價差。 */
  rolls?: { day: number; spread: number | null }[];
  /** 除權息清單晚這麼多毫秒才到（查核第 1 輪必修 5：還沒到時不能在還原圖上畫）。 */
  actionsDelay?: number;
  /** 這幾檔的除權息清單拿不到（查核第 2 輪必修 1）；拿了幾次之後就拿得到（沒給：一直拿不到）。 */
  actionsFail?: { instruments: InstrumentId[]; times?: number };
  /** 除權息清單拿不到時隔多久再拿（毫秒；程式是 30 秒）。 */
  actionsRetryMs?: number;
  /** 假伺服器每檔最多幾條（看被拒絕時的提示；沒給是 500）。 */
  lineLimit?: number;
  /** 畫線工具收著（App 一打開的樣子）。沒給：測試頁替使用者先按一下鉛筆展開，其他測試照舊直接點工具。 */
  closed?: boolean;
  /** 這台裝置上先存好的（localStorage；例如右側價格收起來的線）。 */
  storage?: Record<string, string>;
}

const config: DrawingPageConfig = JSON.parse(decodeURIComponent(location.hash.slice(1)) || '{"layout":"desktop","panels":[]}') as DrawingPageConfig;
for (const [name, value] of Object.entries(config.storage ?? {})) localStorage.setItem(name, value);
drawPerf.enabled = !!config.perf;
if (config.actionsRetryMs) tuning.actionsRetryMs = config.actionsRetryMs;

// ── 假的資料 ────────────────────────────────────────────────────────────
const isFuture = (id: InstrumentId) => parseInstrumentId(id).venue === 'TAIFEX';
const decimalsOf = (id: InstrumentId) => (isFuture(id) ? 0 : 2);
export const days: string[] = [];
for (let d = new Date(Date.UTC(2026, 5, 1)); days.length < 120; d.setUTCDate(d.getUTCDate() + 1)) {
  if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) days.push(d.toISOString().slice(0, 10));
}
/** 第 115 天除息（參考價是前一天收盤的 0.9）。 */
export const EVENT_DAY = 115;
const MINUTE_DAYS = [117, 118, 119];
/** 期貨的交易日：扣掉休市日，一樣 120 天、最後一天一樣。 */
const futureDays: string[] = [];
for (let day = days.at(-1)!; futureDays.length < 120; day = marketDays('TAIFEX').previous(day)) futureDays.unshift(day);
const daysOf = (id: InstrumentId) => (isFuture(id) ? futureDays : days);
/** 那一天盤中每一分鐘的開始：期貨是前一晚 15:00～05:00 接 08:45～13:45，其他是 09:00 起 270 分鐘。 */
const minutesIn = (id: InstrumentId, day: string): number[] => (isFuture(id)
  ? marketDays('TAIFEX').sessions(day).flatMap((s) => Array.from({ length: (s.end - s.start) / 60_000_000 }, (_, m) => s.start + m * 60_000_000))
  : Array.from({ length: 270 }, (_, m) => localToMicros('SIM', day, 9, m, 0)));
const priceAt = (i: number, seed: number) => 10000 + Math.round(1500 * Math.sin((i + seed) / 9) + 600 * Math.sin((i * 7 + seed) / 5));
const seedOf = (id: InstrumentId) => (id.endsWith('2') ? 3 : 0);

const oneMinute = (id: InstrumentId, dayIndex: number): Bar[] => {
  const day = daysOf(id)[dayIndex]!;
  const base = priceAt(dayIndex, seedOf(id));
  const out: Bar[] = [];
  for (const [m, start] of minutesIn(id, day).entries()) {
    const open = base + Math.round(200 * Math.sin((m + dayIndex * 13) / 23) + 60 * Math.sin(m / 3));
    const close = base + Math.round(200 * Math.sin((m + 1 + dayIndex * 13) / 23) + 60 * Math.sin((m + 1) / 3));
    out.push({
      v: 0, type: 'bar', source: 'test', ts: start, instrument: id, interval: '1m', start, tradingDay: day,
      open, close, high: Math.max(open, close) + 5 + (m % 4), low: Math.min(open, close) - 5 - (m % 3), volume: 10 + (m % 9), final: true,
    });
  }
  return out;
};
const dailyRaw = (id: InstrumentId): Bar[] => daysOf(id).map((day, i) => {
  const start = localToMicros('SIM', day, 0, 0, 0);
  if (MINUTE_DAYS.includes(i)) {
    const m = oneMinute(id, i);
    return {
      v: 0, type: 'bar', source: 'test', ts: start, instrument: id, interval: '1d', start, tradingDay: day,
      open: m[0]!.open, close: m.at(-1)!.close, high: Math.max(...m.map((b) => b.high)), low: Math.min(...m.map((b) => b.low)),
      volume: m.reduce((s, b) => s + b.volume, 0), final: true,
    };
  }
  const open = priceAt(i, seedOf(id));
  const close = priceAt(i + 1, seedOf(id));
  return {
    v: 0, type: 'bar', source: 'test', ts: start, instrument: id, interval: '1d', start, tradingDay: day,
    open, close, high: Math.max(open, close) + 80 + (i % 5) * 20, low: Math.min(open, close) - 80 - (i % 3) * 20, volume: 1000 + (i % 7) * 300, final: true,
  };
});
export const actionsOf = (id: InstrumentId): CorporateAction[] => {
  if (isFuture(id)) return [];
  const prev = dailyRaw(id)[EVENT_DAY - 1]!.close;
  return [{
    v: 0, type: 'corporateAction', source: 'test', ts: localToMicros('SIM', days[EVENT_DAY]!, 0, 0, 0), instrument: id, tradingDay: days[EVENT_DAY]!,
    kind: 'dividend', prevClose: prev, referencePrice: Math.round(prev * 0.9),
  } as unknown as CorporateAction];
};
/** 期貨有給換月時才有。 */
const rollsOf = (id: InstrumentId): ContinuousRoll[] | undefined => (isFuture(id) ? config.rolls?.map((r) => ({ tradingDay: futureDays[r.day]!, spread: r.spread })) : undefined);
const seriesOf = (id: InstrumentId, interval: ChartInterval, adjusted: boolean): Bar[] => {
  const minutes = /^\d+m$/.test(interval) ? Number.parseInt(interval, 10) : undefined;
  if (minutes !== undefined) return MINUTE_DAYS.flatMap((i) => { const one = levelBars(oneMinute(id, i), rollsOf(id) ?? []); return minutes === 1 ? one : mergeBars(one, interval); });
  const daily = levelBars(adjusted ? adjustDailyBars(dailyRaw(id), actionsOf(id)) : dailyRaw(id), rollsOf(id) ?? []);
  if (interval === '1w' || interval === '1mo') return mergeDailyBars(daily, interval);
  return daily;
};

const quoteOf = (id: InstrumentId): Quote => {
  const bars = dailyRaw(id);
  const last = bars.at(-1)!;
  return {
    instrument: id, name: id.endsWith('2') ? '測試二' : '測試一', priceDecimals: decimalsOf(id), referencePrice: bars.at(-2)!.close, last: last.close,
    open: last.open, high: last.high, low: last.low, volume: last.volume, ts: last.start, fromSnapshot: false, streamed: false, live: true, trial: false,
  };
};
const noop = () => {};
const server = fakeServer(config.lines ?? [], config.lineLimit);
let actionsAsked = 0;
const failed: Record<string, number> = {};
const data: DeviceData = {
  now: () => localToMicros('SIM', days.at(-1)!, 13, 30, 0),
  quote: quoteOf,
  info: (id) => ({ instrument: id, symbol: id.slice(id.indexOf(':') + 1), name: quoteOf(id).name, kind: isFuture(id) ? 'future' : 'stock', priceDecimals: decimalsOf(id) }),
  search: () => [],
  book: () => undefined,
  tape: () => ({ trades: [], gaps: [] }),
  watch: () => noop,
  onConnection: () => noop,
  connection: () => ({ device: 'open', source: 'connected', market: 'open' }),
  series: async (id, interval, adjusted) => ({ bars: seriesOf(id, interval, adjusted), ...(rollsOf(id) ? { rolls: rollsOf(id)! } : {}), origin: 'memory' }),
  intraday: async () => [],
  onBar: () => noop,
  barFor: () => undefined,
  onStale: () => noop,
  onAction: () => noop,
  actions: async (id) => {
    actionsAsked++;
    if (config.actionsDelay) await new Promise((resolve) => setTimeout(resolve, config.actionsDelay));
    const fail = config.actionsFail;
    if (fail?.instruments.includes(id) && (fail.times === undefined || (failed[id] = (failed[id] ?? 0) + 1) <= fail.times)) throw new Error('actions unavailable');
    const list = actionsOf(id);
    return config.badAction ? [...list, { ...list[0]!, tradingDay: 'bad-day' } as CorporateAction] : list;
  },
  drawings: () => server.channel,
  onViewed: () => noop,
  indicator: () => Promise.reject(new Error('測試頁沒有指標')),
  indicators: () => [],
};
const memorySettings = (): SettingsAccess => {
  const values = new Map<string, unknown>();
  const listeners = new Map<string, Set<() => void>>();
  return {
    get: (name) => values.get(name),
    set: (name, value) => {
      if (value === undefined) values.delete(name); else values.set(name, structuredClone(value));
      for (const fn of [...(listeners.get(name) ?? [])]) fn();
    },
    onChange: (name, fn) => {
      let set = listeners.get(name);
      if (!set) { set = new Set(); listeners.set(name, set); }
      set.add(fn);
      return () => { set.delete(fn); };
    },
  };
};
/** 畫線模組的跟著人走的設定（吸附、隱藏全部）：同一個 App 的每張圖共用一份（和主程式一樣）。 */
const drawingSettings = memorySettings();
const watchlist = { groups: () => [], autoGroups: () => [], onChange: () => noop } as unknown as WatchlistAccess;
const alerts = { list: () => [], events: () => [], onChange: () => noop, state: () => 'ready', tradingDay: () => undefined, openEditor: noop, snapshotMode: () => new Set() } as unknown as AlertAccess;

// ── 面板 ────────────────────────────────────────────────────────────────
const root = document.getElementById('root')!;
root.className = config.layout === 'phone' ? 'surface-phone' : 'surface-desktop';
const layers: Record<string, DrawingLayer> = {};
const surfaces: Record<string, ChartSurface<HTMLElement, CanvasRenderingContext2D>> = {};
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
    layers: (surface): LayerHost => {
      surfaces[p.key] = surface as ChartSurface<HTMLElement, CanvasRenderingContext2D>;
      if (config.noLayer) return { dispose: noop };
      const layer = createDrawingLayer({ surface: surfaces[p.key]!, data, settings: drawingSettings, layout: config.layout, key: p.key });
      layers[p.key] = layer;
      if (!config.closed) surface.overlay.querySelector<HTMLButtonElement>('.dr-pen')?.click();
      return layer;
    },
  };
  const panel = panels.kline(context);
  panel.setInstrument(p.instrument);
  built.push({ key: p.key, dispose: () => panel.dispose(), setInstrument: (id) => panel.setInstrument(id) });
}

// ── 給測試讀的 ──────────────────────────────────────────────────────────
const holderOf = (key: string) => document.querySelector<HTMLElement>(`.surface-panel[data-key="${key}"] .kl-chart`)!;
/** K 線那一格的畫布（底下那張畫 K 棒與線，上面那張畫十字線與選取的線）。 */
const canvases = (key: string) => {
  const cells = holderOf(key).querySelector('table tr')!.querySelectorAll(':scope > td');
  const list = cells[1]!.querySelectorAll('canvas');
  return { pane: list[0]!, paneTop: list[1]! };
};
/** K 線那一格在頁面上的位置（CSS 像素）。 */
const paneBox = (key: string) => {
  const r = canvases(key).pane.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
};
/** 圖上第 i 根 K 棒：中心的橫座標、開高低收的縱座標（CSS 像素，K 線那一格的左上角是 0）。 */
const barAt = (key: string, i: number) => {
  const s = surfaces[key]!;
  const d = s.data()!;
  const v = s.view()!;
  const b = d.bars[i]!;
  const y = (units: number) => v.yOf(units / 10 ** d.priceDecimals)!;
  return { x: v.xOf(i), open: y(b.open), high: y(b.high), low: y(b.low), close: y(b.close), start: b.start, tradingDay: b.tradingDay, highUnits: b.high };
};
/** 圖上哪一根是那一天（日 K 以上：那一天所在的那一根；分 K：那一天高點最高的那一根）。 */
const barOfDay = (key: string, day: string, pick: 'first' | 'high' = 'first') => {
  const d = surfaces[key]!.data()!;
  const idx = d.bars.map((b, i) => [b, i] as const).filter(([b]) => b.tradingDay === day || (d.interval === '1w' || d.interval === '1mo' ? b.tradingDay <= day : false));
  if (d.interval === '1w' || d.interval === '1mo') {
    const last = [...d.bars.keys()].filter((i) => d.bars[i]!.tradingDay <= day).at(-1);
    return last;
  }
  if (!idx.length) return undefined;
  if (pick === 'first') return idx[0]![1];
  return idx.reduce((best, cur) => (cur[0].high > best[0].high ? cur : best))[1];
};
/** 一個點附近 r 點以內（實際的點）有沒有畫線（和底色差很多的點）。 */
const inkNear = (key: string, xMedia: number, yMedia: number, r = 2, which: 'pane' | 'paneTop' = 'pane') => {
  const c = canvases(key)[which];
  const ratio = c.width / c.getBoundingClientRect().width;
  const ctx = c.getContext('2d')!;
  const x0 = Math.max(0, Math.round(xMedia * ratio) - r);
  const y0 = Math.max(0, Math.round(yMedia * ratio) - r);
  const img = ctx.getImageData(x0, y0, r * 2 + 1, r * 2 + 1);
  const colors: number[][] = [];
  for (let k = 0; k < img.data.length; k += 4) colors.push([img.data[k]!, img.data[k + 1]!, img.data[k + 2]!, img.data[k + 3]!]);
  return colors;
};

/** 每一格的時間（DR-4-1）：連續滾輪縮放 ms 毫秒，記每個 requestAnimationFrame 之間隔多久。 */
async function zoomFrames(key: string, ms: number) {
  const box = paneBox(key);
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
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
      // 每 0.5 秒換方向：放大、縮小來回
      const sign = Math.floor((now - t0) / 500) % 2 === 0 ? 1 : -1;
      target.dispatchEvent(new WheelEvent('wheel', { deltaY: 40 * sign, clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
      if (now - t0 < ms) requestAnimationFrame(tick);
      else resolve();
    };
    requestAnimationFrame(tick);
  });
  return gaps.slice(1);
}
/** 開始記每一格的間隔（拖圖時由測試端真的滑鼠移動，這裡只記）；stop 拿回來。 */
let recording: { gaps: number[]; prev: number; on: boolean } | undefined;
function startFrames() {
  recording = { gaps: [], prev: performance.now(), on: true };
  const rec = recording;
  const tick = (now: number) => {
    if (!rec.on) return;
    rec.gaps.push(now - rec.prev);
    rec.prev = now;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
function stopFrames() {
  if (!recording) return [];
  recording.on = false;
  return recording.gaps.slice(1);
}

/** 線的顏色（主題的樣式變數，預設第 1 色）在一個點附近 r 個實際的點以內有幾個點（讀畫布；看線有沒有畫在那裡）。 */
const lineInk = (key: string, xMedia: number, yMedia: number, r = 3, which: 'pane' | 'paneTop' = 'pane', cssVar = '--draw-1') => {
  // 比實際的一個點還細的線畫淡一點（scene.ts 的 Batches.flush）：照第一條線的粗細，比混了底色之後的顏色
  const first = server.lines()[0];
  // 像素比看畫布（--force-device-scale-factor 時 devicePixelRatio 讀起來還是 1）
  const pane = canvases(key).pane;
  const ratio = pane.width / pane.getBoundingClientRect().width;
  const fade = first ? Math.max(0.6, Math.min(1, strokeOf(first.style) * ratio)) : 1;
  const css = getComputedStyle(holderOf(key));
  const probe = document.createElement('canvas').getContext('2d')!;
  probe.fillStyle = css.getPropertyValue(cssVar).trim() || css.getPropertyValue('--accent').trim();
  const hex = String(probe.fillStyle);
  probe.fillStyle = css.getPropertyValue('--chart-bg').trim();
  const back = String(probe.fillStyle);
  const want = [1, 3, 5].map((k) => Number.parseInt(hex.slice(k, k + 2), 16) * fade + Number.parseInt(back.slice(k, k + 2), 16) * (1 - fade));
  let n = 0;
  for (const [red, green, blue, alpha] of inkNear(key, xMedia, yMedia, r, which)) {
    if (alpha! > 100 && Math.abs(red! - want[0]!) + Math.abs(green! - want[1]!) + Math.abs(blue! - want[2]!) < 90) n++;
  }
  return n;
};

/** 下一次滑鼠移動之後的第一格（DR-4-2）：每張圖第一條線的端點、端點中間有沒有線的顏色。結果放在 D.pending。 */
function sampleAfterNextMove(keys: string[]) {
  window.D.pending = new Promise((resolve) => {
    document.addEventListener('pointermove', () => requestAnimationFrame(() => resolve(keys.map((k) => {
      const ins = layers[k]!.inspect();
      const a = ins.loaded ? ins.items[0]?.anchors : undefined;
      const ink = a?.[0] && a[1] ? lineInk(k, (a[0].x + a[1].x) / 2, (a[0].y + a[1].y) / 2) : -1;
      return { anchors: a, ink };
    }))), { once: true });
  });
}

declare global {
  interface Window {
    D: {
      layers: typeof layers; surfaces: typeof surfaces; server: typeof server; perf: typeof drawPerf;
      paneBox: typeof paneBox; barAt: typeof barAt; barOfDay: typeof barOfDay; inkNear: typeof inkNear; lineInk: typeof lineInk; canvases: typeof canvases;
      zoomFrames: typeof zoomFrames; startFrames: typeof startFrames; stopFrames: typeof stopFrames; sampleAfterNextMove: typeof sampleAfterNextMove;
      pending?: Promise<unknown>; days: string[]; actionsAsked(): number;
      setInstrument(key: string, id: InstrumentId): void; dispose(key: string): void;
      chunks(): string[];
      settings: SettingsAccess;
    };
  }
}
window.D = {
  layers, surfaces, server, perf: drawPerf, paneBox, barAt, barOfDay, inkNear, lineInk, canvases, zoomFrames, startFrames, stopFrames, sampleAfterNextMove,
  days, actionsAsked: () => actionsAsked,
  setInstrument: (key, id) => { built.find((b) => b.key === key)?.setInstrument(id); },
  dispose: (key) => { built.find((b) => b.key === key)?.dispose(); },
  chunks: () => performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname),
  settings: drawingSettings,
};
