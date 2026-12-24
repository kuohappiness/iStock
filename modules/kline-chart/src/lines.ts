// K 線圖每個週期疊的線（docs/tasks/ma-lines.md 3.3）：K 線圖不認得任何一個指標，照指標說明書（IndicatorInfo）列、存、畫。
// 這裡只有純函式與存取跟著人走的設定（每台裝置都一樣）；畫面在 index.ts。
import { minutesOf, STROKES, warmupBars } from '@istock/sdk';
import type { ChartInterval, IndicatorInfo, IndicatorParam, ParamValues, SettingsAccess } from '@istock/sdk';

/** 一個週期最多幾條（💡，和說明書檢查的上限一樣）。 */
export const MAX_LINES = 8;
/** 線的粗細沒選時（✅ 使用者 2026-12-24：比原本的 1 點細一半）。 */
export const DEFAULT_WIDTH = 0.5;
/** 主題給的線色有幾個（ChartStyle 的 ma～ma8）。 */
export const LINE_COLORS = 8;

export interface Line {
  /** 指標的 id（說明書 provides.indicators 的 id，例如 ma、ema）。 */
  indicator: string;
  params: ParamValues;
  /** 暫時藏起來（不畫、不算，但留著設定與顏色）。 */
  hidden?: true;
  /** 自己挑的顏色：主題的第幾個線色（1～LINE_COLORS）；沒挑的照第幾條排。存號碼不存色碼，換主題跟著換。 */
  color?: number;
  /** 自己挑的粗細（STROKES 裡的）；沒挑是 DEFAULT_WIDTH。 */
  width?: number;
}

/** 第 n 條（從 0 數）用主題的第幾個線色（從 0 數）。 */
export const colorIndex = (line: Line | undefined, n: number): number => (line?.color !== undefined ? line.color - 1 : n % LINE_COLORS);
export const widthOf = (line: Line | undefined): number => line?.width ?? DEFAULT_WIDTH;

/** 哪幾個週期共用一組線：分 K 每個週期各一組；日、週、月的原始與還原共用（看的是同一種頻率）。 */
export const lineGroup = (mode: { interval: ChartInterval; adjusted: boolean }): string => mode.interval;

/** 能疊在 K 線上的指標：輸出全部畫在主圖（overlay）。 */
const overlay = (infos: readonly IndicatorInfo[]) => infos.filter((x) => x.outputs.length > 0 && x.outputs.every((o) => o.place === 'overlay'));

/** 一個參數的值合不合說明書（種類與範圍）。 */
export function paramOk(p: IndicatorParam, value: unknown): boolean {
  if (p.type === 'integer' || p.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || (p.type === 'integer' && !Number.isInteger(value))) return false;
    return (p.min === undefined || value >= p.min) && (p.max === undefined || value <= p.max);
  }
  return p.type === 'boolean' ? typeof value === 'boolean' : typeof value === 'string';
}

/** 照說明書的參數順序補齊（沒寫的用預設值）；有一個不合就回 undefined。 */
function fullParams(info: IndicatorInfo, given: Readonly<Record<string, unknown>>): ParamValues | undefined {
  const out: Record<string, number | string | boolean> = {};
  for (const p of info.params) {
    const v = Object.hasOwn(given, p.id) ? given[p.id] : p.default;
    if (!paramOk(p, v)) return undefined;
    out[p.id] = v as number | string | boolean;
  }
  return out;
}

/** 這個週期的預設：每個指標各自找「寫明這個週期」>「minute（分 K）」>「*」那一項，照指標的順序接起來，最多 MAX_LINES 條。 */
export function defaultLines(infos: readonly IndicatorInfo[], group: string): Line[] {
  const minute = minutesOf(group) !== undefined;
  const out: Line[] = [];
  for (const info of overlay(infos)) {
    const pick = info.defaults.find((d) => d.intervals.includes(group))
      ?? (minute ? info.defaults.find((d) => d.intervals.includes('minute')) : undefined)
      ?? info.defaults.find((d) => d.intervals.includes('*'));
    for (const given of pick?.lines ?? []) {
      const params = fullParams(info, given);
      if (params) out.push({ indicator: info.id, params });
    }
  }
  return out.slice(0, MAX_LINES);
}

/** 讀回存的一組：不是陣列回 undefined（當沒存過，用預設）；看不懂、不認得的指標、參數不合的那一條丟掉；顏色、粗細不合的只丟那一項。 */
export function parseLines(raw: unknown, infos: readonly IndicatorInfo[]): Line[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const byId = new Map(overlay(infos).map((x) => [x.id, x]));
  const out: Line[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const { indicator, params, hidden, color, width } = item as Record<string, unknown>;
    const info = typeof indicator === 'string' ? byId.get(indicator) : undefined;
    if (!info || typeof params !== 'object' || params === null) continue;
    const full = fullParams(info, params as Record<string, unknown>);
    if (!full) continue;
    out.push({
      indicator: info.id, params: full,
      ...(hidden === true ? { hidden: true as const } : {}),
      ...(Number.isInteger(color) && (color as number) >= 1 && (color as number) <= LINE_COLORS ? { color: color as number } : {}),
      ...((STROKES as readonly unknown[]).includes(width) ? { width: width as number } : {}),
    });
  }
  return out.slice(0, MAX_LINES);
}

/** 圖上的名稱：簡稱接參數（照說明書的順序，逗號隔開），例如 MA20、EMA144。 */
export function lineLabel(line: Line, infos: readonly IndicatorInfo[]): string {
  const info = infos.find((x) => x.id === line.indicator);
  if (!info) return line.indicator;
  return `${info.short}${info.params.map((p) => String(line.params[p.id] ?? p.default)).join(',')}`;
}

/** 這一組要範圍以前的幾根暖機：顯示中的線裡最多的那條（說明書的 warmup 算式）。 */
export function warmupFor(lines: readonly Line[], infos: readonly IndicatorInfo[]): number {
  let most = 0;
  for (const line of lines) {
    if (line.hidden) continue;
    const info = infos.find((x) => x.id === line.indicator);
    if (info) most = Math.max(most, warmupBars(info.warmup, line.params));
  }
  return most;
}

/** 存在跟著人走的設定裡的名稱（每個週期一筆：兩台同時改不同的週期互不影響）。 */
export const linesSetting = (group: string) => `lines.${group}`;

/** 這個週期的線：存過就用存的，沒存過用預設。 */
export function loadLines(settings: Pick<SettingsAccess, 'get'>, infos: readonly IndicatorInfo[], group: string): Line[] {
  return parseLines(settings.get(linesSetting(group)), infos) ?? defaultLines(infos, group);
}

/** 存一個週期的線；undefined 是恢復預設（刪掉存的）。 */
export function saveLines(settings: Pick<SettingsAccess, 'set'>, group: string, lines: readonly Line[] | undefined): void {
  settings.set(linesSetting(group), lines);
}
