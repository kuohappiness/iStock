// 官方的每日收盤行情（docs/tasks/twse-tpex-adapter.md 3.2、3.5、P4）：一次一天、全市場。
// - 欄位用名稱找（證券代號、開盤、最高、最低、收盤、成交股數、成交金額），不靠第幾欄；證交所的回應有好幾張表，挑有這些欄位的那一張。
//   找不到就整天丟 FormatError（E-2）。
// - 沒成交（`--`）的那一列不收；價格不在那一檔小數位數上的不收、記筆數。
// - 補齊從昨天往回抓，最新的年份先有；抓過的日子（含查無資料的）記下來，重開接著抓（E-8）；連續 💡 60 個平日都查無資料就當作到頭了。
// - 一個網站被擋或連不上，那個網站這次停下，另一個照抓（E-4）；下次從斷的地方接著。
import type { Bar, Instrument } from '@istock/sdk';
import { addDays, localToMicros, weekday } from '@istock/sdk';
import type { SiteClient } from './client.ts';
import { BlockedError, NetworkError } from './client.ts';
import { EXCHANGE_SOURCE } from './events.ts';
import type { Venue } from './parse.ts';
import { FormatError, parsePrice } from './parse.ts';

export interface DailyRow {
  code: string;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
  turnover: string;
}

/** 查無資料：休市，或那天還沒公布（「查詢日期大於…」）。 */
const NO_DATA = /沒有符合條件|查無資料|無資料|查詢日期/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** 一天的請求。 */
export function dailyRequest(venue: Venue, day: string): { url: string } {
  if (venue === 'TWSE') {
    const q = new URLSearchParams({ date: day.replaceAll('-', ''), type: 'ALLBUT0999', response: 'json' });
    return { url: `https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?${q}` };
  }
  const q = new URLSearchParams({ date: day.replaceAll('-', '/'), response: 'json' });
  return { url: `https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes?${q}` };
}

const COLUMNS: [keyof DailyRow, RegExp][] = [
  ['code', /代號/], ['open', /開盤/], ['high', /最高/], ['low', /最低/], ['close', /收盤/], ['volume', /成交股數/], ['turnover', /成交金額/],
];

function columnsOf(fields: unknown[]): Record<keyof DailyRow, number> | undefined {
  const names = fields.map((f) => String(f));
  const out: Partial<Record<keyof DailyRow, number>> = {};
  for (const [key, re] of COLUMNS) {
    const i = names.findIndex((n) => re.test(n));
    if (i < 0) return undefined;
    out[key] = i;
  }
  return out as Record<keyof DailyRow, number>;
}

/** 一天的回應換成每一檔的一列。查無資料（休市）回 []。 */
export function parseDaily(venue: Venue, body: unknown): DailyRow[] {
  if (!isRecord(body)) throw new FormatError(`${venue} 收盤行情：回應不是 JSON 物件`);
  if (typeof body.stat === 'string' && body.stat.toUpperCase() !== 'OK') {
    if (NO_DATA.test(body.stat)) return [];
    throw new FormatError(`${venue} 收盤行情：stat 不是 OK`);
  }
  const tables: unknown[] = Array.isArray(body.tables) ? [...body.tables] : [];
  // 舊的寫法：fields9、data9 這種成對的 key。
  for (const key of Object.keys(body)) {
    const n = /^fields(\d+)$/.exec(key)?.[1];
    if (n !== undefined) tables.push({ fields: body[key], data: body[`data${n}`] });
  }
  if (Array.isArray(body.fields) && Array.isArray(body.data)) tables.push({ fields: body.fields, data: body.data });
  let found: { rows: unknown[]; cols: Record<keyof DailyRow, number> } | undefined;
  for (const t of tables) {
    if (!isRecord(t) || !Array.isArray(t.fields) || !Array.isArray(t.data)) continue;
    const cols = columnsOf(t.fields);
    if (cols) { found = { rows: t.data, cols }; break; }
  }
  if (!found) {
    const empty = tables.every((t) => !isRecord(t) || !Array.isArray(t.data) || t.data.length === 0);
    if (empty) return [];
    throw new FormatError(`${venue} 收盤行情：找不到有代號、開高低收、成交股數與金額的表`);
  }
  const out: DailyRow[] = [];
  for (const row of found.rows) {
    if (!Array.isArray(row)) throw new FormatError(`${venue} 收盤行情：資料列不是陣列`);
    const pick = (k: keyof DailyRow) => String(row[found.cols[k]] ?? '').replaceAll(',', '').trim();
    out.push({ code: pick('code'), open: pick('open'), high: pick('high'), low: pick('low'), close: pick('close'), volume: pick('volume'), turnover: pick('turnover') });
  }
  return out;
}

/** 沒成交的列：價格是減號（上市「--」、上櫃「---」）或空白、上櫃早年開收都是 0、成交股數是 0（P6 在使用者的電腦上看到的字樣）。 */
function noTrade(r: DailyRow): boolean {
  const blank = (p: string) => p === '' || /^-+$/.test(p);
  const zero = (p: string) => /^0+(\.0+)?$/.test(p);
  return blank(r.open) || blank(r.close) || (zero(r.open) && zero(r.close)) || /^0+$/.test(r.volume);
}

/** 那一天那個市場的這個代號是哪一檔；不收的回 undefined。 */
export type InstrumentOn = (venue: Venue, code: string, day: string) => Instrument | undefined;

/** 一天的列換成日 K；清單外的代號與價格看不懂的各記筆數，沒成交的不算。 */
export function dailyBars(venue: Venue, day: string, rows: readonly DailyRow[], instrumentOn: InstrumentOn): { bars: Bar[]; unknownCodes: number; offTick: number } {
  const bars: Bar[] = [];
  let unknownCodes = 0;
  let offTick = 0;
  for (const r of rows) {
    if (noTrade(r)) continue;
    const inst = instrumentOn(venue, r.code, day);
    if (!inst) { unknownCodes++; continue; }
    const d = inst.priceDecimals;
    const [open, high, low, close] = [r.open, r.high, r.low, r.close].map((p) => parsePrice(p, d));
    const volume = /^\d+$/.test(r.volume) ? Number(r.volume) : undefined;
    if (open === undefined || high === undefined || low === undefined || close === undefined || volume === undefined || high < low || high < Math.max(open, close) || low > Math.min(open, close)) { offTick++; continue; }
    const bar: Bar = {
      type: 'bar', v: 0, instrument: inst.instrument, source: EXCHANGE_SOURCE, interval: '1d', ts: localToMicros(venue, day, 13, 30), start: localToMicros(venue, day),
      tradingDay: day, open, high, low, close, volume, final: true,
    };
    if (/^\d+$/.test(r.turnover)) bar.turnover = Number(r.turnover);
    bars.push(bar);
  }
  return { bars, unknownCodes, offTick };
}

export interface DailyProgress {
  /** 抓過的日子（含查無資料的），每個市場一份。 */
  done: Partial<Record<Venue, string[]>>;
  /** 往回抓到頭了（連續查無資料）。 */
  reachedStart: Partial<Record<Venue, string>>;
}

export interface DailyCounts {
  days: number;
  emptyDays: number;
  bars: number;
  /** 蓋掉別的來源、而且內容不一樣的根數（例如和 FinLab 的不一樣）。 */
  replaced: number;
  unknownCodes: number;
  offTick: number;
  stopped: Partial<Record<Venue, 'format' | 'blocked' | 'network'>>;
}

export interface DailySink {
  importDailyBars(bars: readonly Bar[]): Promise<{ written: number; replaced: number }>;
}

/** 連續幾個平日查無資料就當作到頭了。 */
export const EMPTY_STREAK_END = 60;

type Input = { client: SiteClient; sink: DailySink; instrumentOn: InstrumentOn };
const noCounts = (): DailyCounts => ({ days: 0, emptyDays: 0, bars: 0, replaced: 0, unknownCodes: 0, offTick: 0, stopped: {} });

/** 抓一天、寫進去；回那天有幾列，這個網站該停下來的回 undefined（原因記在 counts.stopped）。 */
async function takeDay({ client, sink, instrumentOn }: Input, venue: Venue, day: string, counts: DailyCounts): Promise<number | undefined> {
  let rows: DailyRow[];
  try {
    rows = parseDaily(venue, await client.request(venue, dailyRequest(venue, day)));
  } catch (error) {
    if (error instanceof FormatError) counts.stopped[venue] = 'format';
    else if (error instanceof BlockedError) counts.stopped[venue] = 'blocked';
    else if (error instanceof NetworkError) counts.stopped[venue] = 'network';
    else throw error;
    return undefined;
  }
  counts.days++;
  if (!rows.length) counts.emptyDays++;
  const r = dailyBars(venue, day, rows, instrumentOn);
  counts.unknownCodes += r.unknownCodes;
  counts.offTick += r.offTick;
  if (r.bars.length) {
    const w = await sink.importDailyBars(r.bars);
    counts.bars += w.written;
    counts.replaced += w.replaced;
  }
  return rows.length;
}

/** 只補一個市場的這幾天（抓過、但那時還不認得的代號要再看一次），照給的順序。onDay 每抓完一天叫一次。 */
export async function refetchDays(input: Input & { venue: Venue; days: readonly string[]; onDay: (day: string) => Promise<void> | void; shouldStop: () => boolean }): Promise<DailyCounts> {
  const counts = noCounts();
  for (const day of input.days) {
    if (input.shouldStop() || await takeDay(input, input.venue, day, counts) === undefined) break;
    await input.onDay(day);
  }
  return counts;
}

/** 補齊：每個市場從 latest 往回抓到 earliest（或到頭）；抓過的不再抓。onDay 每抓完一天叫一次（存進度用）。 */
export async function backfillDaily(input: {
  client: SiteClient;
  sink: DailySink;
  instrumentOn: InstrumentOn;
  progress: DailyProgress;
  latest: string;
  earliest: Partial<Record<Venue, string>>;
  venues?: readonly Venue[];
  onDay?: (progress: DailyProgress) => Promise<void> | void;
  shouldStop?: () => boolean;
}): Promise<DailyCounts> {
  const counts = noCounts();
  const venues = input.venues ?? (['TWSE', 'TPEX'] as const);
  await Promise.all(venues.map(async (venue) => {
    const done = new Set(input.progress.done[venue] ?? []);
    const start = input.progress.reachedStart[venue] ?? input.earliest[venue] ?? '2004-02-11';
    let streak = 0;
    for (let day = input.latest; day >= start; day = addDays(day, -1)) {
      if (input.shouldStop?.()) return;
      const wd = weekday(day);
      if (wd === 0 || wd === 6) continue;
      if (done.has(day)) { streak = 0; continue; }
      const rows = await takeDay(input, venue, day, counts);
      if (rows === undefined) return;
      streak = rows ? 0 : streak + 1;
      // 最新那天查無資料可能只是還沒公布：不記成抓過，下次再問。
      if (rows || day !== input.latest) done.add(day);
      input.progress.done[venue] = [...done];
      if (streak >= EMPTY_STREAK_END) input.progress.reachedStart[venue] = day;
      await input.onDay?.(input.progress);
      if (streak >= EMPTY_STREAK_END) return;
    }
  }));
  return counts;
}
