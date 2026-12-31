// 證交所、櫃買中心的事件表讀法（docs/tasks/twse-tpex-adapter.md 3.2；網址與欄位見 docs/references/twse-tpex/README.md）。
// - 一種表一份讀法：網址、怎麼問、日期與兩個價格在第幾欄、這一欄的名稱要有哪幾個字。
// - 回應有欄位名稱（fields）時先核對：欄位對不上、少欄、不是 JSON 的形狀，整份丟 FormatError，不存半套（E-2）。
// - 價格照字面換成整數（核心格式草案 1.2），不經過浮點數；不在小數位數上的那一列不收，記筆數。
import type { CorporateAction } from '@istock/sdk';

export type Venue = 'TWSE' | 'TPEX';
export type EventKind = NonNullable<CorporateAction['kind']>;

export interface Report {
  /** 表的代稱（狀態與核對結果用）。 */
  id: string;
  venue: Venue;
  path: string;
  method: 'GET' | 'POST';
  kind?: EventKind;
  /** 前一天收盤、參考價在一列的第幾欄（從 0 數）。 */
  prevCol: number;
  refCol: number;
  /** 這張表最早有資料的那天（references；不知道的寫保守的早一點）。 */
  earliest: string;
}

const TWSE = 'https://www.twse.com.tw/rwd/zh/';
const TPEX = 'https://www.tpex.org.tw/www/zh-tw/';

export const REPORTS: readonly Report[] = [
  { id: 'twse.dividend', venue: 'TWSE', path: `${TWSE}exRight/TWT49U`, method: 'GET', kind: 'dividend', prevCol: 3, refCol: 4, earliest: '2003-05-05' },
  { id: 'twse.reduction', venue: 'TWSE', path: `${TWSE}reducation/TWTAUU`, method: 'GET', kind: 'capitalReduction', prevCol: 3, refCol: 4, earliest: '2011-01-01' },
  { id: 'twse.parValue', venue: 'TWSE', path: `${TWSE}change/TWTB8U`, method: 'GET', kind: 'parValue', prevCol: 3, refCol: 4, earliest: '2003-01-01' },
  { id: 'twse.etfSplit', venue: 'TWSE', path: `${TWSE}split/TWTCAU`, method: 'GET', prevCol: 4, refCol: 5, earliest: '2003-01-01' },
  { id: 'tpex.dividend', venue: 'TPEX', path: `${TPEX}bulletin/exDailyQ`, method: 'POST', kind: 'dividend', prevCol: 3, refCol: 4, earliest: '2003-01-01' },
  { id: 'tpex.reduction', venue: 'TPEX', path: `${TPEX}bulletin/revivt`, method: 'POST', kind: 'capitalReduction', prevCol: 3, refCol: 4, earliest: '2003-01-01' },
  { id: 'tpex.parValue', venue: 'TPEX', path: `${TPEX}bulletin/pvChgRslt`, method: 'POST', kind: 'parValue', prevCol: 3, refCol: 4, earliest: '2003-01-01' },
  { id: 'tpex.etfSplit', venue: 'TPEX', path: `${TPEX}bulletin/etfSplitRslt`, method: 'POST', prevCol: 3, refCol: 4, earliest: '2003-01-01' },
  { id: 'tpex.etfReverse', venue: 'TPEX', path: `${TPEX}bulletin/etfRvsRslt`, method: 'POST', prevCol: 3, refCol: 4, earliest: '2003-01-01' },
];

export class FormatError extends Error {
  override name = 'FormatError';
}

/** 一筆官方的事件（價格還是文字，換成整數要看那一檔的小數位數）。 */
export interface OfficialRow {
  report: string;
  venue: Venue;
  code: string;
  tradingDay: string;
  prevClose: string;
  referencePrice: string;
  kind?: EventKind;
}

/** 請求的網址與表單（日期是西元的 yyyy-mm-dd）。 */
export function requestFor(report: Report, from: string, to: string): { url: string; form?: Record<string, string> } {
  if (report.venue === 'TWSE') {
    const q = new URLSearchParams({ startDate: from.replaceAll('-', ''), endDate: to.replaceAll('-', ''), response: 'json' });
    return { url: `${report.path}?${q}` };
  }
  return { url: report.path, form: { startDate: from.replaceAll('-', '/'), endDate: to.replaceAll('-', '/'), response: 'json' } };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** 民國或西元的日期換成 yyyy-mm-dd：`115年01月02日`、`115/01/02`、`1150102`、`2026/01/02`。看不懂的回 undefined。 */
export function parseDate(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined;
  const t = text.trim();
  const m = /^(\d{2,4})[年/-](\d{1,2})[月/-](\d{1,2})日?$/.exec(t) ?? /^(\d{3})(\d{2})(\d{2})$/.exec(t);
  if (!m) return undefined;
  let year = Number(m[1]);
  if (year < 1911) year += 1911;
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** 文字的價格換成整數（小數位數 decimals）：去掉千分位與空白；`--`、負數、不在小數位數上的回 undefined。 */
export function parsePrice(text: unknown, decimals: number): number | undefined {
  if (typeof text !== 'string' && typeof text !== 'number') return undefined;
  const t = String(text).replaceAll(',', '').trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(t);
  if (!m) return undefined;
  const frac = (m[2] ?? '').replace(/0+$/, '');
  if (frac.length > decimals) return undefined;
  const value = Number(m[1]) * 10 ** decimals + Number(frac.padEnd(decimals, '0') || '0');
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

const NO_DATA = /沒有符合條件|查無資料|無資料|無相關資料/;

/** 拿出表格的列與欄位名稱。查無資料回空陣列；形狀不對丟 FormatError。 */
export function tableOf(report: Pick<Report, 'id' | 'venue'>, body: unknown): { rows: unknown[][]; fields?: unknown[] } {
  if (!isRecord(body)) throw new FormatError(`${report.id}：回應不是 JSON 物件`);
  if (typeof body.stat === 'string' && body.stat.toUpperCase() !== 'OK') {
    if (NO_DATA.test(body.stat)) return { rows: [] };
    throw new FormatError(`${report.id}：stat 不是 OK`);
  }
  let table: Record<string, unknown> | undefined;
  if (Array.isArray(body.data)) table = body;
  else if (Array.isArray(body.tables) && isRecord(body.tables[0])) table = body.tables[0];
  if (!table) {
    if (report.venue === 'TWSE' && body.stat === undefined && body.total === 0) return { rows: [] };
    throw new FormatError(`${report.id}：找不到資料表`);
  }
  const data = table.data;
  if (!Array.isArray(data)) throw new FormatError(`${report.id}：資料表沒有 data`);
  if (!data.every(Array.isArray)) throw new FormatError(`${report.id}：資料列不是陣列`);
  return { rows: data as unknown[][], ...(Array.isArray(table.fields) ? { fields: table.fields } : {}) };
}

/** 表上有、價格看不懂（`--`、0、空白）而沒收的一列：那天有事，只是不知道價格。 */
export interface UnreadRow { venue: Venue; code: string; tradingDay: string }

/** 一份回應換成事件；skipped 是價格看不懂而沒收的。 */
export function parseReport(report: Report, body: unknown): { rows: OfficialRow[]; skipped: UnreadRow[] } {
  const { rows, fields } = tableOf(report, body);
  if (fields) {
    const prev = String(fields[report.prevCol] ?? '');
    const ref = String(fields[report.refCol] ?? '');
    if (!prev.includes('收盤') || !ref.includes('參考價')) throw new FormatError(`${report.id}：欄位名稱和讀法對不上`);
  }
  const out: OfficialRow[] = [];
  const skipped: UnreadRow[] = [];
  for (const row of rows) {
    if (row.length <= report.refCol) throw new FormatError(`${report.id}：一列少於 ${report.refCol + 1} 欄`);
    const tradingDay = parseDate(row[0]);
    const code = typeof row[1] === 'string' ? row[1].trim() : '';
    if (!tradingDay || !/^[0-9A-Z]{4,6}$/.test(code)) throw new FormatError(`${report.id}：日期或代號看不懂`);
    const prevClose = String(row[report.prevCol] ?? '').replaceAll(',', '').trim();
    const referencePrice = String(row[report.refCol] ?? '').replaceAll(',', '').trim();
    if (parsePrice(prevClose, 4) === undefined || parsePrice(referencePrice, 4) === undefined) { skipped.push({ venue: report.venue, code, tradingDay }); continue; }
    out.push({ report: report.id, venue: report.venue, code, tradingDay, prevClose, referencePrice, ...(report.kind ? { kind: report.kind } : {}) });
  }
  return { rows: out, skipped };
}
