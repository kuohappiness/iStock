// 指標的說明（裝置上的模組說明書讀出來的那一段，給 K 線圖這類畫面列出能疊的指標；docs/tasks/ma-lines.md 3.1、3.2）。暖機根數的算式在 @istock/model 的 warmup.ts（這裡經 index.ts 轉出）。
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
