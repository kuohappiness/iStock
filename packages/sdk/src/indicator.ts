// 指標的說明（裝置上的模組說明書讀出來的那一段，給 K 線圖這類畫面列出能疊的指標；docs/tasks/ma-lines.md 3.1、3.2）與暖機根數。
import type { ParamValues } from './index.ts';

export interface IndicatorParam {
  id: string;
  type: 'integer' | 'number' | 'boolean' | 'string' | 'interval' | 'color';
  default: number | string | boolean;
  min?: number;
  max?: number;
  title?: string;
}

export interface IndicatorOutput { id: string; title: string; plot: 'line' | 'histogram' | 'band' | 'marker'; place: 'overlay' | 'pane' }

/** 每個週期預設疊哪幾條：intervals 寫 1d、5m，或 minute（全部的分 K）、*（其他沒寫到的）。 */
export interface IndicatorDefault { intervals: readonly string[]; lines: readonly ParamValues[] }

export interface IndicatorInfo {
  id: string;
  title: string;
  /** 疊在圖上時的簡稱（說明書沒寫就是 title）。 */
  short: string;
  /** 提供它的模組。 */
  module: string;
  params: readonly IndicatorParam[];
  outputs: readonly IndicatorOutput[];
  /** 說明書的 warmup 算式，用 warmupBars 算。 */
  warmup: string;
  defaults: readonly IndicatorDefault[];
}

/**
 * 說明書的 warmup（參數的算式，例如 period - 1、slow + signal）算成根數：只認數字、參數名稱、+ − × ÷ 與括號；
 * 看不懂、參數不是數字、算出來不是正數都回 0（只是少暖機，畫面左邊少一段，不會畫錯）。不是整數往上取整。
 */
export function warmupBars(expr: string, params: ParamValues): number {
  const parts = expr.match(/\d+(?:\.\d+)?|[A-Za-z][A-Za-z0-9]*|[-+*/()]|\S/g) ?? [];
  let i = 0;
  const fail = () => { throw new Error('warmup'); };
  const atom = (): number => {
    const t = parts[i++];
    if (t === undefined) return fail();
    if (t === '(') { const v = sum(); if (parts[i++] !== ')') fail(); return v; }
    if (/^\d/.test(t)) return Number(t);
    if (/^[A-Za-z]/.test(t)) { const v = params[t]; return typeof v === 'number' && Number.isFinite(v) ? v : fail(); }
    return fail();
  };
  const product = (): number => {
    let v = atom();
    while (parts[i] === '*' || parts[i] === '/') {
      const op = parts[i++];
      const r = atom();
      v = op === '*' ? v * r : v / r;
    }
    return v;
  };
  const sum = (): number => {
    let v = product();
    while (parts[i] === '+' || parts[i] === '-') {
      const op = parts[i++];
      const r = product();
      v = op === '+' ? v + r : v - r;
    }
    return v;
  };
  try {
    const v = sum();
    if (i !== parts.length || !Number.isFinite(v) || v <= 0) return 0;
    return Math.ceil(v);
  } catch {
    return 0;
  }
}
