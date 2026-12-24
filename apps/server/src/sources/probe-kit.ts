// 試讀指令（futures-probe、index-probe、us-probe）共用的零件：只讀、只數數。
// - 名稱只回看起來像欄位名稱的（英數與底線、40 個字以內、沒有連續 3 個數字），每個物件最多 60 個，其他的只數個數。
// - 錯誤只回種類、狀態碼與列過的錯誤碼；價格、量一律不回，也不寫進 log。
// - 商品檔一頁一頁查（照轉接器查股票清單的停法）；歷史 1 分 K 只數根數與時間；推播只數事件與欄位名稱，結束時一定退訂。
import { PROBE_ERROR_CODES } from '@istock/adapter-sinopac';
import type { ClientError, ShioajiClient } from '@istock/adapter-sinopac';

export type SseEvent = { event: string; data: string };
export type Got<T> = { ok: true; value: T } | { ok: false; error: ClientError };

const PAGE_SIZE = 500;
const MAX_PAGES = 40;
const MAX_FIELDS = 60;
const MAX_EVENT_KINDS = 20;
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
export const isName = (text: string): boolean => NAME.test(text) && !/\d{3}/.test(text);
export const KNOWN_EXCHANGES: ReadonlySet<string> = new Set(['TSE', 'OTC', 'OES', 'TAIFEX', 'TIM', 'NASDAQ', 'NYSE', 'BATS', 'TXSE']);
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

export interface PagesSummary {
  ok: boolean;
  error?: ProbeError;
  total?: number;
  pages: number;
  /** 讀到幾筆。 */
  rows: number;
  /** 沒查完：查滿頁數上限，或停下時讀到的比 total 少（例如 shioaji 每頁給得比要的少）。 */
  truncated: boolean;
  /** 第一頁第一筆的欄位名稱與型別。 */
  fields: string[];
}

/** 一頁一頁查一種商品的清單（security_type 例如 FUT、IND；region 例如 TW、US），每一筆交給 onRow。 */
export async function pageContracts(client: Pick<ShioajiClient, 'get'>, securityType: string, onRow: (row: unknown) => void, region = 'TW'): Promise<PagesSummary> {
  const out: PagesSummary = { ok: true, pages: 0, rows: 0, truncated: false, fields: [] };
  for (let page = 1; ; page++) {
    if (page > MAX_PAGES) { out.truncated = true; break; }
    const got = await client.get<{ contracts?: unknown; total?: unknown; max_page?: unknown }>('/api/v1/data/contracts', { security_type: securityType, region, page, page_size: PAGE_SIZE }) as Got<{ contracts?: unknown; total?: unknown; max_page?: unknown }>;
    if (!got.ok) return { ...out, ok: false, error: errorOf(got.error) };
    out.pages = page;
    const list = Array.isArray(got.value?.contracts) ? got.value.contracts as unknown[] : [];
    // total 是外來的數字：只收合理範圍的整數，其他的不回。
    const rawTotal = got.value?.total;
    const total = typeof rawTotal === 'number' && Number.isInteger(rawTotal) && rawTotal >= 0 && rawTotal <= PAGE_SIZE * MAX_PAGES ? rawTotal : undefined;
    out.rows += list.length;
    if (total !== undefined) out.total = total;
    if (page === 1 && list.length) out.fields = fieldsOf(list[0]).fields;
    for (const row of list) onRow(row);
    const maxPage = typeof got.value?.max_page === 'number' ? got.value.max_page : undefined;
    // 停在：空頁、讀到的到了 total、到了 max_page；這頁不滿但 total 或 max_page 說還有就再查（shioaji 每頁可能給得比要的少）。
    const more = (total !== undefined && out.rows < total) || (maxPage !== undefined && page < maxPage);
    if (list.length === 0 || (list.length < PAGE_SIZE && !more) || (total !== undefined && out.rows >= total) || (maxPage !== undefined && page >= maxPage)) break;
  }
  if (out.total !== undefined && out.rows < out.total) out.truncated = true;
  return out;
}

export interface BarsSummary {
  ok: boolean; error?: ProbeError; count: number; unparsed: number; first?: string; last?: string; days: number; byHour: number[];
  /** 日期看得懂、但在查的範圍之前或之後的（例如夜盤算到別天、Z 寫法的日期落在前一天）：只數個數。 */
  outOfRange: { before: number; after: number };
  /** 時間的寫法各幾根：沒帶時區、Z（UTC，byHour 會差 8 小時）、+08:00、其他位移。 */
  zones: { none: number; utc: number; taipei: number; otherOffset: number };
  /** 給了 labelOf 才有：範圍裡的 K 棒，每一種標籤各幾根。 */
  labels?: Record<string, number>;
}

/** extra：請求裡另外帶的欄位（例如美股的 sessions）；labelOf：第 i 根的標籤（我們自己定的字，不是外來的）。 */
export interface BarsOptions { extra?: Record<string, unknown>; labelOf?: (reply: Record<string, unknown>, i: number) => string }

/**
 * 歷史 1 分 K：只數根數與時間（datetime 是 K 棒結束的時間），不回價格與量。contract 照原樣送。
 * spillover：結束日的隔天也算在範圍裡（期貨的夜盤跨午夜）；指數沒有夜盤，傳 false，隔天的算範圍外（獨立查核第 2 輪 1）。
 */
export async function probeBarsOf(client: Pick<ShioajiClient, 'post'>, contract: Record<string, unknown>, start: string, end: string, spillover = true, { extra, labelOf }: BarsOptions = {}): Promise<BarsSummary> {
  const got = await client.post<{ datetime?: unknown }>('/api/v1/data/kbars', { contract, start, end, ...extra }) as Got<{ datetime?: unknown }>;
  const byHour = Array.from({ length: 24 }, () => 0);
  const zones = { none: 0, utc: 0, taipei: 0, otherOffset: 0 };
  const outOfRange = { before: 0, after: 0 };
  if (!got.ok) return { ok: false, error: errorOf(got.error), count: 0, unparsed: 0, days: 0, byHour, outOfRange, zones };
  // 日期要在查的範圍裡（結束日的隔天也算：最後一根可能跨午夜），其他的算看不懂，不回。
  const lastDay = spillover ? nextDay(end) : end;
  const times = Array.isArray(got.value?.datetime) ? got.value.datetime as unknown[] : [];
  const days = new Set<string>();
  let first: string | undefined;
  let last: string | undefined;
  let unparsed = 0;
  const labels = new Map<string, number>();
  for (const [i, t] of times.entries()) {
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
    if (labelOf) { const label = labelOf(got.value as Record<string, unknown>, i); labels.set(label, (labels.get(label) ?? 0) + 1); }
  }
  return { ok: true, count: times.length, unparsed, ...(first ? { first } : {}), ...(last ? { last } : {}), days: days.size, byHour, outOfRange, zones, ...(labelOf ? { labels: Object.fromEntries(labels) } : {}) };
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

/**
 * notNeeded：訂閱明確被拒（408、409、429 以外的 4xx，或 success 是 false），多半沒訂上；退訂照送（可能是前一次留下的），失敗也不算異常。
 * 408（逾時）、409（可能是已經訂了）、429（限流，前一次留下的分不出來）不算被拒：退訂失敗就照實標成沒退掉（獨立查核第 1 輪 6、第 2 輪 2）。
 */
export type CallResult = { ok: boolean; error?: ProbeError; success?: boolean; notNeeded?: boolean; kept?: string };
const refused = (r: CallResult | undefined) => r !== undefined && !r.ok && (r.success === false || (r.error?.kind === 'http' && r.error.status !== undefined && r.error.status >= 400 && r.error.status < 500 && ![408, 409, 429].includes(r.error.status)));

/** 一筆訂閱：label 是結果裡的名稱（我們自己定的字），body 照原樣送給訂閱與退訂。 */
export interface QuoteSub { label: string; body: Record<string, unknown> }

export interface StreamSummary {
  /** 沒訂的原因（轉接器的模式不對、串流沒連上）；有訂就沒有這一欄。 */
  skipped?: string;
  subscribed: Record<string, CallResult>;
  unsubscribed: Record<string, CallResult>;
  seconds: number;
  /** 每種事件收到幾個（名稱不像事件名稱的、或超過 20 種之後的算 other）。 */
  events: Record<string, number>;
  /** 每種事件第一個的欄位名稱與型別。 */
  fields: Record<string, string[]>;
  /** 代號是要看的那幾檔的事件幾個。 */
  matched: number;
  /**
   * 要看的每一檔（鍵是我們給的名稱）各種事件收到幾個、欄位名稱與型別（這一檔這種事件出現過的欄位合起來，最多 60 個）：
   * 兩檔共用同一種事件、欄位不一樣時分得出來（獨立查核第 1 輪 3）。seen：出現過的所有欄位名稱裡有沒有量、成交金額、試撮
   * （不受 60 個的上限影響；獨立查核第 2 輪 3）。
   */
  byKey: Record<string, Record<string, KeyEvent>>;
}

/**
 * seen：有沒有量、成交金額、試撮的欄位；volumeNonZero／amountNonZero：那種欄位出現過不是 0 的值（值不回，只回有沒有；
 * 欄位一直是 0 等於沒有量）；simtradeTrue：simtrade 是 true 的事件幾個（開盤前的試撮）。獨立查核的建議。
 */
export interface KeyEvent { count: number; fields: string[]; seen: { volume: boolean; amount: boolean; simtrade: boolean; volumeNonZero: boolean; amountNonZero: boolean; simtradeTrue: number } }

/** 值是不是 0 以外的數（數字、數字的字串，或陣列裡有一個是）；看不懂的不算。 */
export const nonZero = (v: unknown): boolean => {
  if (Array.isArray(v)) return v.some(nonZero);
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n !== 0;
};

/** 200 而且 success 是 true 才算成功（OpenAPI：200 回 { success, message, subscription }）。 */
const callResult = (got: Got<unknown>): CallResult => {
  if (!got.ok) return { ok: false, error: errorOf(got.error) };
  const success = (got.value as { success?: unknown } | null)?.success;
  return { ok: success === true, ...(typeof success === 'boolean' ? { success } : {}) };
};

/**
 * 照 subs 一筆一筆訂閱，有一筆訂上就等 seconds 秒，數收到的推播。結束時每一筆都送退訂（逾時、例外時那邊可能已經訂上，
 * 被拒時也可能是前一次留下的），失敗再送一次。tap 收轉接器的原始事件；skip 給了就不訂，只回原因。
 * codes：事件的 code → 我們給的名稱（同一檔的幾種寫法對到同一個名稱）；對得上的算 matched，照名稱分開數，不回外來的代號。
 */
export async function probeQuotes(
  client: Pick<ShioajiClient, 'post'>, tap: (listener: ((event: SseEvent) => void) | undefined) => void,
  subs: readonly QuoteSub[], codes: ReadonlyMap<string, string>, seconds: number, sleep: (ms: number) => Promise<void>, skip?: string,
  /** 退訂前逐筆再問一次：回字串就不退那一筆（例如試讀期間轉接器也訂了同一檔，退了會把它的一起退掉），記成 kept 與這個原因。 */
  keep?: (sub: QuoteSub) => string | undefined,
): Promise<StreamSummary> {
  const events = new Map<string, number>();
  const fields = new Map<string, string[]>();
  const byKey = new Map<string, Map<string, { count: number; fields: Map<string, string>; seen: KeyEvent['seen'] }>>();
  const out: StreamSummary = { subscribed: {}, unsubscribed: {}, seconds, events: {}, fields: {}, matched: 0, byKey: {} };
  const finish = (): StreamSummary => ({
    ...out, events: Object.fromEntries(events), fields: Object.fromEntries(fields),
    byKey: Object.fromEntries([...byKey].map(([key, perEvent]) => [key, Object.fromEntries([...perEvent].map(([event, v]) => [event, { count: v.count, fields: [...v.fields.values()].sort(), seen: { ...v.seen } }]))])),
  });
  if (skip) return { ...finish(), skipped: skip };
  tap((event) => {
    const name = isName(event.event) && (events.has(event.event) || events.size < MAX_EVENT_KINDS) ? event.event : 'other';
    events.set(name, (events.get(name) ?? 0) + 1);
    let value: unknown;
    try { value = JSON.parse(event.data); } catch { return; }
    // 欄位只在要用時才列：每種事件的第一個、要看的那幾檔的事件（其他推播只數個數，不拖慢行情；獨立查核第 2 輪 4）
    if (!fields.has(name)) fields.set(name, fieldsOf(value).fields);
    const got = (value as { code?: unknown } | null)?.code;
    const key = typeof got === 'string' ? codes.get(got) : undefined;
    if (key === undefined) return;
    out.matched++;
    const perEvent = byKey.get(key) ?? byKey.set(key, new Map()).get(key)!;
    const entry = perEvent.get(name) ?? perEvent.set(name, { count: 0, fields: new Map(), seen: { volume: false, amount: false, simtrade: false, volumeNonZero: false, amountNonZero: false, simtradeTrue: 0 } }).get(name)!;
    entry.count++;
    if (entry.fields.size < MAX_FIELDS) {
      for (const f of fieldsOf(value).fields) {
        const field = f.slice(0, f.indexOf(':'));
        if (!entry.fields.has(field) && entry.fields.size < MAX_FIELDS) entry.fields.set(field, f);
      }
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      // 只看像欄位名稱的鍵（和 fields 同一個過濾，price-volatility 這種不算；獨立查核第 3 輪 2）
      for (const [field, v] of Object.entries(value)) {
        if (!isName(field)) continue;
        if (/vol/i.test(field)) { entry.seen.volume = true; if (nonZero(v)) entry.seen.volumeNonZero = true; }
        if (/amount/i.test(field)) { entry.seen.amount = true; if (nonZero(v)) entry.seen.amountNonZero = true; }
        if (field === 'simtrade') { entry.seen.simtrade = true; if (v === true) entry.seen.simtradeTrue++; }
      }
    }
  });
  const call = async (path: string, sub: QuoteSub): Promise<CallResult> => {
    try { return callResult(await client.post<unknown>(path, sub.body) as Got<unknown>); } catch { return { ok: false, error: { kind: 'exception' } }; }
  };
  try {
    for (const sub of subs) out.subscribed[sub.label] = await call('/api/v1/stream/subscribe', sub);
    if (Object.values(out.subscribed).some((r) => r.ok)) await sleep(seconds * 1000);
  } finally {
    tap(undefined);
    for (const sub of subs) {
      const kept = keep?.(sub);
      if (kept) { out.unsubscribed[sub.label] = { ok: false, kept }; continue; }
      let result = await call('/api/v1/stream/unsubscribe', sub);
      if (!result.ok) result = await call('/api/v1/stream/unsubscribe', sub);
      out.unsubscribed[sub.label] = refused(out.subscribed[sub.label]) ? { ...result, notNeeded: true } : result;
    }
  }
  return finish();
}
