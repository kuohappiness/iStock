// 抓官方的事件表（docs/tasks/twse-tpex-adapter.md 3.2、3.5）：每種表從最早那天到今天，一次問 💡 一年。
// - 兩個網站同時抓，各自照 client 的速度。
// - 一種表格式看不懂：那種表這次停下來、記原因，已經拿到的那種表全部不算（不存半套，E-2）；其他表照抓。
// - 一個網站被擋或連不上：那個網站剩下的表這次都不抓，記原因；另一個網站照抓（E-4）。
import type { CorporateAction, Instrument, InstrumentId, Micros } from '@istock/sdk';
import { localToMicros } from '@istock/sdk';
import type { SiteClient } from './client.ts';
import { BlockedError, NetworkError } from './client.ts';
import type { OfficialRow, Report, Venue, UnreadRow } from './parse.ts';
import { FormatError, parsePrice, parseReport, REPORTS, requestFor } from './parse.ts';

export const EXCHANGE_SOURCE = 'exchange';

export interface ReportOutcome {
  report: string;
  /** ok、format、blocked、network。 */
  result: 'ok' | 'format' | 'blocked' | 'network';
  rows: number;
  /** 價格看不懂而沒收的列。 */
  skipped: number;
  /** 抓到哪一天（ok 才有）。 */
  through?: string;
}

export interface FetchEventsResult {
  rows: OfficialRow[];
  /** 價格看不懂而沒收的（抓成功的那幾張表）。 */
  unread: UnreadRow[];
  reports: ReportOutcome[];
}

/** 把 from～to 切成一年一段（日曆年）。 */
export function yearChunks(from: string, to: string): [string, string][] {
  const out: [string, string][] = [];
  for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y++) {
    const a = y === Number(from.slice(0, 4)) ? from : `${y}-01-01`;
    const b = y === Number(to.slice(0, 4)) ? to : `${y}-12-31`;
    if (a <= b) out.push([a, b]);
  }
  return out;
}

export async function fetchOfficialEvents(client: SiteClient, options: { today: string; reports?: readonly Report[]; from?: string }): Promise<FetchEventsResult> {
  const reports = options.reports ?? REPORTS;
  const byVenue = new Map<Venue, Report[]>();
  for (const r of reports) byVenue.set(r.venue, [...(byVenue.get(r.venue) ?? []), r]);
  const results = await Promise.all([...byVenue].map(async ([venue, list]) => {
    const outcomes: ReportOutcome[] = [];
    const rows: OfficialRow[] = [];
    const unread: UnreadRow[] = [];
    let siteDown: ReportOutcome['result'] | undefined;
    for (const report of list) {
      if (siteDown) { outcomes.push({ report: report.id, result: siteDown, rows: 0, skipped: 0 }); continue; }
      const mine: OfficialRow[] = [];
      const skipped: UnreadRow[] = [];
      let result: ReportOutcome['result'] = 'ok';
      const from = options.from && options.from > report.earliest ? options.from : report.earliest;
      for (const [a, b] of yearChunks(from, options.today)) {
        try {
          const parsed = parseReport(report, await client.request(venue, requestFor(report, a, b)));
          mine.push(...parsed.rows);
          skipped.push(...parsed.skipped);
        } catch (error) {
          if (error instanceof FormatError) result = 'format';
          else if (error instanceof BlockedError) result = siteDown = 'blocked';
          else if (error instanceof NetworkError) result = siteDown = 'network';
          else throw error;
          break;
        }
      }
      if (result === 'ok') {
        rows.push(...mine);
        unread.push(...skipped);
        outcomes.push({ report: report.id, result, rows: mine.length, skipped: skipped.length, through: options.today });
      } else outcomes.push({ report: report.id, result, rows: 0, skipped: 0 });
    }
    return { outcomes, rows, unread };
  }));
  return { rows: results.flatMap((r) => r.rows), unread: results.flatMap((r) => r.unread), reports: results.flatMap((r) => r.outcomes) };
}

export interface ConvertResult {
  actions: Map<InstrumentId, CorporateAction[]>;
  /** 商品清單裡沒有的代號（下市、興櫃這類）。 */
  unknownCodes: number;
  /** 價格不在那一檔的小數位數上。 */
  offTick: number;
  /** 上面那幾列是哪一檔的哪一天：有公司行動，只是換不成事件。 */
  unread: { instrument: InstrumentId; tradingDay: string }[];
  /** 同一檔同一天兩張表都有（例如 ETF 分割同時出現在兩張表）：留第一筆。 */
  duplicates: number;
}

/** 官方的列換成 corporateAction，代號用商品清單對到那一檔。 */
export function toCorporateActions(rows: readonly OfficialRow[], instruments: readonly Instrument[], ts: (day: string, venue: Venue) => Micros = (day, venue) => localToMicros(venue, day, 9, 0)): ConvertResult {
  const byCode = new Map<string, Instrument>();
  for (const i of instruments) {
    const [venue, code] = i.instrument.split(':');
    if ((venue === 'TWSE' || venue === 'TPEX') && code) byCode.set(`${venue}:${code}`, i);
  }
  const actions = new Map<InstrumentId, CorporateAction[]>();
  const seen = new Set<string>();
  let unknownCodes = 0;
  const unread: ConvertResult['unread'] = [];
  let duplicates = 0;
  for (const row of rows) {
    const inst = byCode.get(`${row.venue}:${row.code}`);
    if (!inst) { unknownCodes++; continue; }
    const prevClose = parsePrice(row.prevClose, inst.priceDecimals);
    const referencePrice = parsePrice(row.referencePrice, inst.priceDecimals);
    if (prevClose === undefined || referencePrice === undefined) { unread.push({ instrument: inst.instrument, tradingDay: row.tradingDay }); continue; }
    const key = `${inst.instrument}|${row.tradingDay}`;
    if (seen.has(key)) { duplicates++; continue; }
    seen.add(key);
    const action: CorporateAction = {
      type: 'corporateAction', v: 0, instrument: inst.instrument, source: EXCHANGE_SOURCE, ts: ts(row.tradingDay, row.venue),
      tradingDay: row.tradingDay, prevClose, referencePrice,
    };
    if (row.kind) action.kind = row.kind;
    const list = actions.get(inst.instrument) ?? [];
    list.push(action);
    actions.set(inst.instrument, list);
  }
  for (const list of actions.values()) list.sort((a, b) => (a.tradingDay < b.tradingDay ? -1 : a.tradingDay > b.tradingDay ? 1 : 0));
  return { actions, unknownCodes, offTick: unread.length, unread, duplicates };
}
