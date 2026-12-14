// 台指期第 0 段（docs/tasks/taifex-futures.md）：行情權限的金鑰收不收得到期貨。只讀、只數數：
// - 商品檔：查期貨的清單，找台指期近月與次月（TXFR1、TXFR2）對應的月份代號（target_code，例如 TXFL6；訂閱要一起帶），
//   另外數清單裡有幾個台指期的月份代號。
// - 一檔的商品資料：TXFR1（查不到時改查它的月份代號）的 dataset 與欄位的名稱和型別（不回值）。
// - 歷史 K：最近 7 天 TXFR1 的 1 分 K 有幾根、第一根與最後一根的時間、每個小時各幾根（看有沒有夜盤），不回價格與量。
// - 推播：訂 TXFR1 的成交與五檔一段時間，數每種事件收到幾個、第一個事件的欄位名稱和型別，時間到退訂（失敗再送一次）。
// 名稱只回看起來像欄位名稱的（英數與底線、40 個字以內、沒有連續 3 個數字），每個物件最多 60 個，其他的只數個數；
// 錯誤只回種類、狀態碼與列過的錯誤碼；價格、量一律不回，也不寫進 log。
import { PROBE_ERROR_CODES } from '@istock/adapter-sinopac';
import type { ClientError, ShioajiClient } from '@istock/adapter-sinopac';

type SseEvent = { event: string; data: string };
type Got<T> = { ok: true; value: T } | { ok: false; error: ClientError };

export const PROBE_CODES = ['TXFR1', 'TXFR2'] as const;
/** 推播看幾秒的上限（管理指令 admin-cli.ts 也照這個數字擋）。 */
export const FUTURES_PROBE_MAX_SECONDS = 300;
/** 期交所在 shioaji 的市場代碼。 */
const EXCHANGE = 'TAIFEX';
const PAGE_SIZE = 500;
const MAX_PAGES = 40;
const MAX_FIELDS = 60;
const MAX_EVENT_KINDS = 20;
const MAX_MONTH_CODES = 24;
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
const isName = (text: string) => NAME.test(text) && !/\d{3}/.test(text);
/** 台指期的月份代號：TXF 加月份字母（A～L 是 1～12 月）與年份（例如 TXFL6）。 */
const MONTH_CODE = /^TXF[A-L][0-9]$/;
const KNOWN_EXCHANGES = new Set(['TSE', 'OTC', 'OES', 'TAIFEX', 'TIM', 'NASDAQ', 'NYSE', 'BATS', 'TXSE']);
/** K 棒的時間：日期、時、分，秒與小數、時區可有可無。 */
const DATETIME = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

export type ProbeError = { kind: string; status?: number; code?: string };
/** 錯誤：種類、狀態碼；錯誤碼是列過的或 4 位以內的數字才回，其他的寫 other；訊息不回。 */
export const errorOf = (error: ClientError): ProbeError => {
  if (error.kind !== 'http') return { kind: error.kind };
  const code = error.code === undefined ? undefined : PROBE_ERROR_CODES.has(error.code) || /^\d{1,4}$/.test(error.code) ? error.code : 'other';
  return { kind: 'http', status: error.status, ...(code === undefined ? {} : { code }) };
};

/** 物件的欄位名稱與型別（只回像欄位名稱的，最多 60 個；其他的數個數）。 */
export function fieldsOf(value: unknown): { fields: string[]; others: number } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { fields: [], others: 0 };
  const fields: string[] = [];
  let others = 0;
  for (const [name, v] of Object.entries(value)) {
    if (!isName(name) || fields.length >= MAX_FIELDS) { others++; continue; }
    fields.push(`${name}: ${v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v}`);
  }
  return { fields: fields.sort(), others };
}

export interface ContractsSummary {
  ok: boolean;
  error?: ProbeError;
  total?: number;
  pages: number;
  /** 讀到幾筆。 */
  rows: number;
  /** 沒查完：查滿頁數上限，或停下時讀到的比 total 少（例如 shioaji 每頁給得比要的少）。 */
  truncated: boolean;
  /** 找到的連續合約：月份代號（看起來不像月份代號的寫 other）與市場代碼。 */
  found: Record<string, { target: string | null; exchange: string }>;
  /** 清單裡的台指期月份代號（最多 24 個）與總數。 */
  monthCodes: string[];
  monthCount: number;
  fields: string[];
}

/** 一頁一頁查期貨的清單（照轉接器查股票清單的停法）。 */
export async function probeContracts(client: Pick<ShioajiClient, 'get'>): Promise<ContractsSummary> {
  const out: ContractsSummary = { ok: true, pages: 0, rows: 0, truncated: false, found: {}, monthCodes: [], monthCount: 0, fields: [] };
  for (let page = 1; ; page++) {
    if (page > MAX_PAGES) { out.truncated = true; break; }
    const got = await client.get<{ contracts?: unknown; total?: unknown; max_page?: unknown }>('/api/v1/data/contracts', { security_type: 'FUT', region: 'TW', page, page_size: PAGE_SIZE }) as Got<{ contracts?: unknown; total?: unknown; max_page?: unknown }>;
    if (!got.ok) return { ...out, ok: false, error: errorOf(got.error) };
    out.pages = page;
    const list = Array.isArray(got.value?.contracts) ? got.value.contracts as unknown[] : [];
    // total 是外來的數字：只收合理範圍的整數，其他的不回。
    const rawTotal = got.value?.total;
    const total = typeof rawTotal === 'number' && Number.isInteger(rawTotal) && rawTotal >= 0 && rawTotal <= PAGE_SIZE * MAX_PAGES ? rawTotal : undefined;
    out.rows += list.length;
    if (total !== undefined) out.total = total;
    if (page === 1 && list.length) out.fields = fieldsOf(list[0]).fields;
    for (const c of list) {
      const row = c as { code?: unknown; target_code?: unknown; exchange?: unknown } | null;
      if (typeof row?.code !== 'string') continue;
      if (MONTH_CODE.test(row.code)) {
        out.monthCount++;
        if (out.monthCodes.length < MAX_MONTH_CODES) out.monthCodes.push(row.code);
      }
      if (!(PROBE_CODES as readonly string[]).includes(row.code)) continue;
      const target = typeof row.target_code === 'string' ? (MONTH_CODE.test(row.target_code) ? row.target_code : 'other') : null;
      const exchange = typeof row.exchange === 'string' && KNOWN_EXCHANGES.has(row.exchange) ? row.exchange : 'other';
      out.found[row.code] = { target, exchange };
    }
    const maxPage = typeof got.value?.max_page === 'number' ? got.value.max_page : undefined;
    // 停在：空頁、讀到的到了 total、到了 max_page；這頁不滿但 total 或 max_page 說還有就再查（shioaji 每頁可能給得比要的少）。
    const more = (total !== undefined && out.rows < total) || (maxPage !== undefined && page < maxPage);
    if (list.length === 0 || (list.length < PAGE_SIZE && !more) || (total !== undefined && out.rows >= total) || (maxPage !== undefined && page >= maxPage)) break;
  }
  if (out.total !== undefined && out.rows < out.total) out.truncated = true;
  out.monthCodes.sort();
  return out;
}

export interface InfoSummary { ok: boolean; code: string; error?: ProbeError; dataset?: string; fields: string[]; others: number }

async function infoOf(client: Pick<ShioajiClient, 'get'>, code: string): Promise<InfoSummary> {
  const got = await client.get<unknown>(`/api/v1/data/contracts/${code}/info`, { security_type: 'FUT', region: 'TW', exchange: EXCHANGE }) as Got<unknown>;
  if (!got.ok) return { ok: false, code, error: errorOf(got.error), fields: [], others: 0 };
  const dataset = (got.value as { dataset?: unknown } | null)?.dataset;
  return { ok: true, code, ...(typeof dataset === 'string' && /^[A-Z]{2}\/[A-Z]{2,5}$/.test(dataset) ? { dataset } : {}), ...fieldsOf(got.value) };
}

/** 一檔的商品資料：先查連續合約，查不到再查它的月份代號（錯誤留著第一次的）。 */
export async function probeInfo(client: Pick<ShioajiClient, 'get'>, code: string, target: string | null): Promise<InfoSummary> {
  const first = await infoOf(client, code);
  if (first.ok || !target || target === 'other') return first;
  const second = await infoOf(client, target);
  return second.ok ? { ...second, ...(first.error ? { error: first.error } : {}) } : first;
}

export interface BarsSummary {
  ok: boolean; error?: ProbeError; count: number; unparsed: number; first?: string; last?: string; days: number; byHour: number[];
  /** 日期看得懂、但在查的範圍之前或之後的（例如夜盤算到別天、Z 寫法的日期落在前一天）：只數個數。 */
  outOfRange: { before: number; after: number };
  /** 時間的寫法各幾根：沒帶時區、Z（UTC，byHour 會差 8 小時）、+08:00、其他位移。 */
  zones: { none: number; utc: number; taipei: number; otherOffset: number };
}

/** 歷史 1 分 K：只數根數與時間（datetime 是 K 棒結束的時間），不回價格與量。 */
export async function probeBars(client: Pick<ShioajiClient, 'post'>, code: string, target: string | null, start: string, end: string): Promise<BarsSummary> {
  const contract = { code, exchange: EXCHANGE, security_type: 'FUT', region: 'TW', ...(target && target !== 'other' ? { target_code: target } : {}) };
  const got = await client.post<{ datetime?: unknown }>('/api/v1/data/kbars', { contract, start, end }) as Got<{ datetime?: unknown }>;
  const byHour = Array.from({ length: 24 }, () => 0);
  const zones = { none: 0, utc: 0, taipei: 0, otherOffset: 0 };
  const outOfRange = { before: 0, after: 0 };
  if (!got.ok) return { ok: false, error: errorOf(got.error), count: 0, unparsed: 0, days: 0, byHour, outOfRange, zones };
  // 日期要在查的範圍裡（結束日的隔天也算：最後一根可能跨午夜），其他的算看不懂，不回。
  const lastDay = nextDay(end);
  const times = Array.isArray(got.value?.datetime) ? got.value.datetime as unknown[] : [];
  const days = new Set<string>();
  let first: string | undefined;
  let last: string | undefined;
  let unparsed = 0;
  for (const t of times) {
    const m = typeof t === 'string' ? DATETIME.exec(t) : null;
    const hour = m ? Number(m[2]) : NaN;
    if (!m || !realDay(m[1]!) || !(hour >= 0 && hour <= 23) || Number(m[3]) > 59) { unparsed++; continue; }
    if (m[1]! < start) { outOfRange.before++; continue; }
    if (m[1]! > lastDay) { outOfRange.after++; continue; }
    if (m[4] === undefined) zones.none++; else if (m[4] === 'Z') zones.utc++; else if (/^\+08:?00$/.test(m[4])) zones.taipei++; else zones.otherOffset++;
    const text = `${m[1]} ${m[2]}:${m[3]}`;
    if (first === undefined) first = text;
    last = text;
    days.add(m[1]!);
    byHour[hour]! += 1;
  }
  return { ok: true, count: times.length, unparsed, ...(first ? { first } : {}), ...(last ? { last } : {}), days: days.size, byHour, outOfRange, zones };
}

/** 真的有這一天（2026-87-65、2026-11-31 這種不算）。 */
const realDay = (day: string): boolean => {
  const t = Date.parse(`${day}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === day;
};
/** YYYY-MM-DD 的隔天（UTC 算，不受時區影響）。 */
const nextDay = (day: string): string => {
  const t = Date.parse(`${day}T00:00:00Z`);
  return Number.isNaN(t) ? day : new Date(t + 86_400_000).toISOString().slice(0, 10);
};

type Quote = 'Tick' | 'BidAsk';
/** notNeeded：訂閱明確被拒（4xx 或 success 是 false），多半沒訂上；退訂照送（可能是前一次留下的），失敗也不算異常。 */
type CallResult = { ok: boolean; error?: ProbeError; success?: boolean; notNeeded?: boolean };
const refused = (r: CallResult | undefined) => r !== undefined && !r.ok && (r.success === false || (r.error?.kind === 'http' && r.error.status !== undefined && r.error.status >= 400 && r.error.status < 500));

export interface StreamSummary {
  /** 沒訂的原因（轉接器的模式不對、串流沒連上）；有訂就沒有這一欄。 */
  skipped?: string;
  subscribed: Partial<Record<Quote, CallResult>>;
  unsubscribed: Partial<Record<Quote, CallResult>>;
  seconds: number;
  /** 每種事件收到幾個（名稱不像事件名稱的、或超過 20 種之後的算 other）。 */
  events: Record<string, number>;
  /** 每種事件第一個的欄位名稱與型別。 */
  fields: Record<string, string[]>;
  /** 代號是 TXFR1 或它的月份代號的事件幾個。 */
  matched: number;
}

/** 200 而且 success 是 true 才算成功（OpenAPI：200 回 { success, message, subscription }）。 */
const callResult = (got: Got<unknown>): CallResult => {
  if (!got.ok) return { ok: false, error: errorOf(got.error) };
  const success = (got.value as { success?: unknown } | null)?.success;
  return { ok: success === true, ...(typeof success === 'boolean' ? { success } : {}) };
};

/**
 * 訂 TXFR1 的成交與五檔 seconds 秒，數收到的推播。結束時兩種都送退訂（逾時、例外時那邊可能已經訂上，
 * 被拒時也可能是前一次留下的），失敗再送一次。tap 收轉接器的原始事件；skip 給了就不訂，只回原因。
 */
export async function probeStream(
  client: Pick<ShioajiClient, 'post'>, tap: (listener: ((event: SseEvent) => void) | undefined) => void,
  code: string, target: string | null, seconds: number, sleep: (ms: number) => Promise<void>, skip?: string,
): Promise<StreamSummary> {
  const events = new Map<string, number>();
  const fields = new Map<string, string[]>();
  const codes = new Set([code, ...(target && target !== 'other' ? [target] : [])]);
  const out: StreamSummary = { subscribed: {}, unsubscribed: {}, seconds, events: {}, fields: {}, matched: 0 };
  const finish = (): StreamSummary => ({ ...out, events: Object.fromEntries(events), fields: Object.fromEntries(fields) });
  if (skip) return { ...finish(), skipped: skip };
  tap((event) => {
    const name = isName(event.event) && (events.has(event.event) || events.size < MAX_EVENT_KINDS) ? event.event : 'other';
    events.set(name, (events.get(name) ?? 0) + 1);
    let value: unknown;
    try { value = JSON.parse(event.data); } catch { return; }
    if (!fields.has(name)) fields.set(name, fieldsOf(value).fields);
    const got = (value as { code?: unknown } | null)?.code;
    if (typeof got === 'string' && codes.has(got)) out.matched++;
  });
  const body = (quote: Quote) => ({ code, exchange: EXCHANGE, security_type: 'FUT', quote_type: quote, intraday_odd: false, ...(target && target !== 'other' ? { target_code: target } : {}) });
  const call = async (path: string, quote: Quote): Promise<CallResult> => {
    try { return callResult(await client.post<unknown>(path, body(quote)) as Got<unknown>); } catch { return { ok: false, error: { kind: 'exception' } }; }
  };
  try {
    for (const quote of ['Tick', 'BidAsk'] as const) out.subscribed[quote] = await call('/api/v1/stream/subscribe', quote);
    if (out.subscribed.Tick?.ok || out.subscribed.BidAsk?.ok) await sleep(seconds * 1000);
  } finally {
    tap(undefined);
    for (const quote of ['Tick', 'BidAsk'] as const) {
      let result = await call('/api/v1/stream/unsubscribe', quote);
      if (!result.ok) result = await call('/api/v1/stream/unsubscribe', quote);
      out.unsubscribed[quote] = refused(out.subscribed[quote]) ? { ...result, notNeeded: true } : result;
    }
  }
  return finish();
}
