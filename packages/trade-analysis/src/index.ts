// 交易分析的計算（D-023、docs/tasks/trade-analysis.md）：帳務的每一批、收盤價、股利與指數進來，每一頁的數字出去。
// 純函式：不讀檔、不連網、不引用畫面，也不引用 iStock 的其他套件；同樣的輸入每次都一樣。
export { analyze, isChecked, throughDay } from './analyze.ts';
export type { Analysis, Checks, Coarse, Costs, DividendRow, LongRow, Month, Period, Report, Totals } from './analyze.ts';
export type { AfterPath, AfterSale, DatedTrip, Episode, EpisodeDetail, Span, StopLoss, WinStats } from './episodes.ts';
export { taxClassOf, taxRate } from './fees.ts';
export type { Basis, Plan } from './fees.ts';
export { underwater } from './returns.ts';
export type { Trip } from './trips.ts';
export type { UnsplitGroup } from './unsplit.ts';
export { DEFAULTS } from './types.ts';
export type { AnalysisInput, Bar, ClosedLot, CoveredDay, FeePlan, Figure, Holding, Kind, Mark, OpenLot, Options, PositionDay, Realized, Reason, Received, Selection, ShareEvent, TaxClass, Why } from './types.ts';
