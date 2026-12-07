// 效能紀錄（docs/tasks/skeleton.md 5c 第 1 點）：每次切換一筆、摘要怎麼算。裝置的效能紀錄頁、下載的 JSON 與 istock-admin perf
// 用同一份程式算摘要，三者才一致（5-13）。
// - 紀錄裡不放股票代號：欄位只有數字、真假與固定的幾個字（parsePerfReport 照這個檢查，伺服器收上傳時也用它）。
// - 統計：p95 用最近排名法（排序後取第 ⌈0.95 × n⌉ 個），中位數一樣用最近排名法（第 ⌈0.5 × n⌉ 個），都是實際量到的某一筆。
// - p95 只算畫完的；被下一次切換蓋掉、沒有畫完的另外算比例，兩個數字一起報。

import { minutesOf } from './bars.ts';

export const PERF_FORMAT = 0;

export type DataSource = 'memory' | 'idb' | 'network';
export type InputKind = 'key' | 'pointer' | 'auto';

/** 一次切換的情況（摘要照這些分組；ping 的來回時間是連續的數字，不分組）。 */
export interface PerfCondition {
  /** K 線的資料從哪裡來（資料中心自己記的）。 */
  source: DataSource;
  /** 週期：1m、5m、60m、1d、1w、1mo。 */
  interval: string;
  adjusted: boolean;
  /** 剛從背景切回來（切回來之後的第一次）。 */
  fromBackground: boolean;
  /** 使用者在頁面上標的「現在用行動網路」。 */
  cellular: boolean;
  /** 效能紀錄頁的「自動切換」送出的。 */
  auto: boolean;
  /** 當時 ping 的來回時間（毫秒）；還沒量到是 null。 */
  rttMs: number | null;
}

export interface PerfSwitch {
  condition: PerfCondition;
  input: InputKind;
  /** 鍵盤的 event.repeat（按住不放的連續切換）。 */
  repeat: boolean;
  /** 報價面板寫進新價格的時間 − 輸入（毫秒）；沒寫進去（被蓋掉）是 null。 */
  priceMs: number | null;
  /** 那筆價格的資料年齡：行情時鐘 − 資料時間（毫秒）。 */
  dataAgeMs: number | null;
  /** K 線圖 setData 之後第一個、第二個 rAF 回呼開始時 − 輸入（毫秒）。 */
  chart1Ms: number | null;
  chart2Ms: number | null;
  /** 被下一次切換蓋掉、沒有畫完。 */
  interrupted: boolean;
}

export interface FrameStats {
  /** 量的時間（毫秒，頁面在背景的時段不算）。 */
  spanMs: number;
  /** 掉的格數（每個間隔「間隔 ÷ 正常間隔」四捨五入再減 1，只算超過正常間隔 1.5 倍的）。 */
  dropped: number;
  /** 最長的一格（毫秒）。 */
  longestMs: number;
  /** 超過 50 毫秒的長任務次數（瀏覽器支援時）。 */
  longTasks: number | null;
}

export interface PerfReport {
  format: typeof PERF_FORMAT;
  type: 'istock.perf';
  /** 量之前閒著量到的正常畫面間隔（rAF 間隔的中位數，毫秒）。 */
  frameMs: number;
  switches: PerfSwitch[];
  frames: FrameStats | null;
}

export interface Stat { count: number; median: number; p95: number; max: number }

export interface PerfGroup {
  key: string;
  condition: Omit<PerfCondition, 'rttMs'>;
  /** 這一組全部的切換次數（含被蓋掉的）。 */
  total: number;
  /** 被蓋掉、沒有畫完的比例。 */
  interruptedRatio: number;
  /** 價格延遲與 K 線完整（第二個回呼）的統計，只算畫完的。 */
  price: Stat | null;
  chart: Stat | null;
  /** 第一個回呼的 K 線完整。 */
  chartFirst: Stat | null;
  /** 趕上下一個畫面（價格延遲不超過正常畫面間隔的 1.5 倍）的比例，只算畫完的。 */
  nextFrameRatio: number | null;
}

/** 最近排名法：排序後取第 ⌈q × n⌉ 個（從 1 數）。 */
export function nearestRank(sorted: readonly number[], q: number): number {
  if (!sorted.length) return Number.NaN;
  return sorted[Math.max(1, Math.ceil(q * sorted.length)) - 1]!;
}

export function stat(values: readonly number[]): Stat | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return { count: sorted.length, median: nearestRank(sorted, 0.5), p95: nearestRank(sorted, 0.95), max: sorted.at(-1)! };
}

export const conditionKey = (c: Omit<PerfCondition, 'rttMs'>): string =>
  [c.source, `${c.interval}${c.adjusted ? '+還原' : ''}`, c.fromBackground ? '背景切回' : '前景', c.cellular ? '行動網路' : '一般網路', c.auto ? '自動' : '手動'].join('｜');

/** 每種情況的次數、中位數、p95、最大值（照情況的鍵排好）。 */
export function summarizePerf(report: Pick<PerfReport, 'frameMs' | 'switches'>): PerfGroup[] {
  const groups = new Map<string, { condition: Omit<PerfCondition, 'rttMs'>; list: PerfSwitch[] }>();
  for (const s of report.switches) {
    const { rttMs: _rtt, ...condition } = s.condition;
    const key = conditionKey(condition);
    let g = groups.get(key);
    if (!g) { g = { condition, list: [] }; groups.set(key, g); }
    g.list.push(s);
  }
  return [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([key, g]) => {
    const done = g.list.filter((s) => !s.interrupted);
    const prices = done.flatMap((s) => (s.priceMs === null ? [] : [s.priceMs]));
    return {
      key,
      condition: g.condition,
      total: g.list.length,
      interruptedRatio: (g.list.length - done.length) / g.list.length,
      price: stat(prices),
      chart: stat(done.flatMap((s) => (s.chart2Ms === null ? [] : [s.chart2Ms]))),
      chartFirst: stat(done.flatMap((s) => (s.chart1Ms === null ? [] : [s.chart1Ms]))),
      nextFrameRatio: prices.length ? prices.filter((ms) => ms <= report.frameMs * 1.5).length / prices.length : null,
    };
  });
}

const SOURCES = new Set(['memory', 'idb', 'network']);
const INPUTS = new Set(['key', 'pointer', 'auto']);
/** 週期：畫面上的分 K（1～240 分）與日、週、月。 */
const isInterval = (v: unknown): boolean => typeof v === 'string' && (minutesOf(v) !== undefined || ['1d', '1w', '1mo'].includes(v));
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const numOrNull = (v: unknown): v is number | null => v === null || isNum(v);
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
/** 💡 一份最多幾筆切換（上傳的大小上限是 1 MB，一筆約 250 個字）。 */
export const MAX_SWITCHES = 3000;

/**
 * 檢查一份效能紀錄（伺服器收上傳時用）：欄位只准數字、真假與固定的幾個字，多的欄位不收；不對就回 undefined。
 * 所以紀錄裡放不進股票代號這類文字。
 */
export function parsePerfReport(value: unknown): PerfReport | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const r = value as Record<string, unknown>;
  if (Object.keys(r).some((k) => !['format', 'type', 'frameMs', 'switches', 'frames'].includes(k))) return undefined;
  if (r.format !== PERF_FORMAT || r.type !== 'istock.perf' || !isNum(r.frameMs) || !(r.frameMs > 0)) return undefined;
  if (!Array.isArray(r.switches) || r.switches.length > MAX_SWITCHES) return undefined;
  const switches: PerfSwitch[] = [];
  for (const item of r.switches as unknown[]) {
    if (typeof item !== 'object' || item === null) return undefined;
    const s = item as Record<string, unknown>;
    if (Object.keys(s).some((k) => !['condition', 'input', 'repeat', 'priceMs', 'dataAgeMs', 'chart1Ms', 'chart2Ms', 'interrupted'].includes(k))) return undefined;
    const c = s.condition as Record<string, unknown> | null;
    if (typeof c !== 'object' || c === null) return undefined;
    if (Object.keys(c).some((k) => !['source', 'interval', 'adjusted', 'fromBackground', 'cellular', 'auto', 'rttMs'].includes(k))) return undefined;
    if (!SOURCES.has(c.source as string) || !isInterval(c.interval) || !isBool(c.adjusted) || !isBool(c.fromBackground) || !isBool(c.cellular) || !isBool(c.auto) || !numOrNull(c.rttMs)) return undefined;
    if (!INPUTS.has(s.input as string) || !isBool(s.repeat) || !isBool(s.interrupted)) return undefined;
    if (!numOrNull(s.priceMs) || !numOrNull(s.dataAgeMs) || !numOrNull(s.chart1Ms) || !numOrNull(s.chart2Ms)) return undefined;
    switches.push({
      condition: { source: c.source as DataSource, interval: c.interval as string, adjusted: c.adjusted, fromBackground: c.fromBackground, cellular: c.cellular, auto: c.auto, rttMs: c.rttMs },
      input: s.input as InputKind, repeat: s.repeat, priceMs: s.priceMs, dataAgeMs: s.dataAgeMs, chart1Ms: s.chart1Ms, chart2Ms: s.chart2Ms, interrupted: s.interrupted,
    });
  }
  let frames: FrameStats | null = null;
  if (r.frames !== null && r.frames !== undefined) {
    const f = r.frames as Record<string, unknown>;
    if (typeof f !== 'object' || Object.keys(f).some((k) => !['spanMs', 'dropped', 'longestMs', 'longTasks'].includes(k))) return undefined;
    if (!isNum(f.spanMs) || !isNum(f.dropped) || !isNum(f.longestMs) || !numOrNull(f.longTasks)) return undefined;
    frames = { spanMs: f.spanMs, dropped: f.dropped, longestMs: f.longestMs, longTasks: f.longTasks };
  }
  return { format: PERF_FORMAT, type: 'istock.perf', frameMs: r.frameMs, switches, frames };
}

/** 掉格：相鄰兩次 rAF 的間隔（毫秒）算出掉的格數與比例的分母（docs/tasks/skeleton.md 5c 第 1 點）。 */
export function droppedFrames(intervals: readonly number[], frameMs: number): { dropped: number; slots: number; longestMs: number } {
  let dropped = 0;
  let span = 0;
  let longest = 0;
  for (const ms of intervals) {
    span += ms;
    if (ms > longest) longest = ms;
    if (ms > frameMs * 1.5) dropped += Math.round(ms / frameMs) - 1;
  }
  return { dropped, slots: frameMs > 0 ? span / frameMs : 0, longestMs: longest };
}
