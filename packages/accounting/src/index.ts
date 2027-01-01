// 帳務資料庫（docs/tasks/accounting.md、D-022）：原始層只增不改，整理層從它算出來，檢視表給外面讀。格式說明在 ../FORMAT.md。
// 這個套件不引用 iStock 的其他套件，之後可以整個搬成獨立的專案；tools/boundary.mjs 會擋。
export { AccountingFormatError, FORMAT_NAME, FORMAT_VERSION, inTransaction, openAccounting, openReadOnly, USER_TABLES, VIEW_NAMES } from './schema.ts';
export type { OpenedAccounting, OpenOptions } from './schema.ts';
export { isDay, QUERIES, recordFetch, recordPast, recordSymbol, setCheckState } from './raw.ts';
export type { AccountType, FetchInput, Purpose, Query, Recorded, SymbolFact } from './raw.ts';
export { parseExact } from './redact.ts';
export type { Identity, Json } from './redact.ts';
export { CONFIRM_AFTER, rebuild } from './derive.ts';
export type { Rebuilt } from './derive.ts';
export type { Clue } from './clues.ts';
export { HOLDING_PRICE_DECIMALS, readHoldings } from './holdings.ts';
export type { AccountHoldings, CurrentHoldings, Holding, HoldingItem } from './holdings.ts';
export { readTradingFacts } from './analysis.ts';
export type { TradingFacts } from './analysis.ts';
export { comparePrices, firstFetch, needsLots, readProgress } from './progress.ts';
export type { AccountProgress } from './progress.ts';
export { sinopacKind, TW_TICKS } from './sinopac.ts';
export { clearImportLeftovers, exportCsv, exportDatabase, exportSealed, importDatabase, ImportError, openCopy, openUpgraded } from './transfer.ts';
export type { Imported, Unrelated } from './transfer.ts';
export { isPlain, isSealed, lastGoodOf, moveFile, reseal, sealedFormat, SealError } from './sealed.ts';
export type { Bytes, SealCode } from './sealed.ts';
export { checkEdit, countWritten, lacking, writeEdit, writeFeePlans, writeMark, writeReceived } from './user.ts';
export type { DividendKey, FeePlanRow, HoldingMark, UserEdit, WriteOptions } from './user.ts';
export { summarize } from './summary.ts';
export type { Summary } from './summary.ts';
