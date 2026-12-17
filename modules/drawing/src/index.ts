// 畫線模組（istock.drawing，docs/plans/drawing.md、D-014）：K 線圖上的一層（說明書的 provides.layers，打開 K 線圖時載入這個進入點）。
// 進入點只放小的：裝置上的線（store/，第 2 段）、接上主程式（sync.ts）、工具列與轉接（layer.ts）；
// 畫線的程式（core/）有線或選了工具才載入（第 4 段 DR-4-7）。線的資料類型是核心保留的 annotation（核心格式 2.9），不另外宣告。
import { createDrawingLayer } from './layer.ts';

export const layers = { drawing: createDrawingLayer };
export { drawPerf } from './perf.ts';
export * from './store/index.ts';
