// 台指期第 0 段（docs/tasks/taifex-futures.md）：行情權限的金鑰收不收得到期貨。只讀、只數數：
// - 商品檔：查期貨的清單，找台指期近月與次月（TXFR1、TXFR2）對應的月份代號（target_code，例如 TXFL6；訂閱要一起帶）。
// - 一檔的商品資料：TXFR1 的 dataset 與欄位的名稱和型別（不回值）。
// - 歷史 K：最近幾天 TXFR1 的 1 分 K 有幾根、第一根與最後一根的時間、每個小時各幾根（看有沒有夜盤），不回價格與量。
// - 推播：訂 TXFR1 的成交與五檔一段時間，數每種事件收到幾個、第一個事件的欄位名稱和型別，時間到退訂。
// 回應裡的名稱只回看起來像欄位名稱的（英數與底線、40 個字以內），其他的只數個數；價格、量一律不回，也不寫進 log。
import type { ShioajiClient } from '@istock/adapter-sinopac';

type SseEvent = { event: string; data: string };

export const PROBE_CODES = ['TXFR1', 'TXFR2'] as const;
/** 期交所在 shioaji 的市場代碼。 */
const EXCHANGE = 'TAIFEX';
const PAGE_SIZE = 500;
const MAX_PAGES = 40;
const FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
const EVENT_NAME = /^[a-z_]{1,30}$/;
/** 台指期的月份代號：TXF 加月份字母與年份（例如 TXFL6）。 */
const MONTH_CODE = /^TXF[A-Z][0-9]$/;
const KNOWN_EXCHANGES = new Set(['TSE', 'OTC', 'OES', 'TAIFEX', 'TIM', 'NASDAQ', 'NYSE', 'BATS', 'TXSE']);
const DATETIME = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/;

export type ProbeError = { kind: string; status?: number };
type Got<T> = { ok: true; value: T } | { ok: false; error: { kind: string; status?: number } };
const errorOf = (got: { ok: false; error: { kind: string; status?: number } }): ProbeError =>
  got.error.kind === 'http' && got.error.status !== undefined ? { kind: 'http', status: got.error.status } : { kind: got.error.kind };

/** 物件的欄位名稱與型別（只回像欄位名稱的，其他的數個數）。 */
export function fieldsOf(value: unknown): { fields: string[]; others: number } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { fields: [], others: 0 };
  const fields: string[] = [];
  let others = 0;
  for (const [name, v] of Object.entries(value)) {
    if (!FIELD.test(name)) { others++; continue; }
    fields.push(`${name}: ${v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v}`);
  }
  return { fields: fields.sort(), others };
}

export interface ContractsSummary {
  ok: boolean;
  error?: ProbeError;
  total?: number;
  pages: number;
  /** 找到的連續合約：月份代號（看起來不像月份代號的寫 other）與市場代碼。 */
  found: Record<string, { target: string | null; exchange: string }>;
  fields: string[];
}

/** 一頁一頁查期貨的清單，找到 TXFR1、TXFR2 或查完為止。 */
export async function probeContracts(client: Pick<ShioajiClient, 'get'>): Promise<ContractsSummary> {
  const out: ContractsSummary = { ok: true, pages: 0, found: {}, fields: [] };
  for (let page = 1; page <= MAX_PAGES; page++) {
    const got = await client.get<{ contracts?: unknown; total?: unknown; max_page?: unknown }>('/api/v1/data/contracts', { security_type: 'FUT', region: 'TW', page, page_size: PAGE_SIZE }) as Got<{ contracts?: unknown; total?: unknown; max_page?: unknown }>;
    if (!got.ok) return { ...out, ok: false, error: errorOf(got) };
    out.pages = page;
    const list = Array.isArray(got.value?.contracts) ? got.value.contracts as unknown[] : [];
    if (typeof got.value?.total === 'number') out.total = got.value.total;
    if (page === 1 && list.length) out.fields = fieldsOf(list[0]).fields;
    for (const c of list) {
      const row = c as { code?: unknown; target_code?: unknown; exchange?: unknown };
      if (typeof row.code !== 'string' || !(PROBE_CODES as readonly string[]).includes(row.code)) continue;
      const target = typeof row.target_code === 'string' ? (MONTH_CODE.test(row.target_code) ? row.target_code : 'other') : null;
      const exchange = typeof row.exchange === 'string' && KNOWN_EXCHANGES.has(row.exchange) ? row.exchange : 'other';
      out.found[row.code] = { target, exchange };
    }
    const maxPage = typeof got.value?.max_page === 'number' ? got.value.max_page : 1;
    if (PROBE_CODES.every((code) => out.found[code]) || page >= maxPage || list.length === 0) break;
  }
  return out;
}

export interface InfoSummary { ok: boolean; error?: ProbeError; dataset?: string; fields: string[]; others: number }

export async function probeInfo(client: Pick<ShioajiClient, 'get'>, code: string): Promise<InfoSummary> {
  const got = await client.get<unknown>(`/api/v1/data/contracts/${code}/info`, { security_type: 'FUT', region: 'TW', exchange: EXCHANGE }) as Got<unknown>;
  if (!got.ok) return { ok: false, error: errorOf(got), fields: [], others: 0 };
  const dataset = (got.value as { dataset?: unknown } | null)?.dataset;
  return { ok: true, ...(typeof dataset === 'string' && /^[A-Z]{2}\/[A-Z]{2,5}$/.test(dataset) ? { dataset } : {}), ...fieldsOf(got.value) };
}

export interface BarsSummary { ok: boolean; error?: ProbeError; count: number; first?: string; last?: string; days: number; byHour: number[] }

/** 歷史 1 分 K：只數根數與時間（datetime 是 K 棒結束的時間），不回價格與量。 */
export async function probeBars(client: Pick<ShioajiClient, 'post'>, code: string, target: string | null, start: string, end: string): Promise<BarsSummary> {
  const contract = { code, exchange: EXCHANGE, security_type: 'FUT', region: 'TW', ...(target && target !== 'other' ? { target_code: target } : {}) };
  const got = await client.post<{ datetime?: unknown }>('/api/v1/data/kbars', { contract, start, end }) as Got<{ datetime?: unknown }>;
  const byHour = Array.from({ length: 24 }, () => 0);
  if (!got.ok) return { ok: false, error: errorOf(got), count: 0, days: 0, byHour };
  const times = Array.isArray(got.value?.datetime) ? got.value.datetime as unknown[] : [];
  const days = new Set<string>();
  let first: string | undefined;
  let last: string | undefined;
  for (const t of times) {
    const m = typeof t === 'string' ? DATETIME.exec(t) : null;
    if (!m) continue;
    const text = `${m[1]} ${m[2]}:${m[3]}`;
    if (first === undefined) first = text;
    last = text;
    days.add(m[1]!);
    byHour[Number(m[2])]! += 1;
  }
  return { ok: true, count: times.length, ...(first ? { first } : {}), ...(last ? { last } : {}), days: days.size, byHour };
}

export interface StreamSummary {
  subscribed: Record<'Tick' | 'BidAsk', { ok: boolean; error?: ProbeError }>;
  seconds: number;
  /** 每種事件收到幾個（名稱不像事件名稱的算 other）。 */
  events: Record<string, number>;
  /** 每種事件第一個的欄位名稱與型別。 */
  fields: Record<string, string[]>;
  /** 代號是 TXFR1 或它的月份代號的事件幾個。 */
  matched: number;
}

/** 訂 TXFR1 的成交與五檔 seconds 秒，數收到的推播；一定退訂。tap 是轉接器收到的原始事件。 */
export async function probeStream(
  client: Pick<ShioajiClient, 'post'>, tap: (listener: ((event: SseEvent) => void) | undefined) => void,
  code: string, target: string | null, seconds: number, sleep: (ms: number) => Promise<void>,
): Promise<StreamSummary> {
  const events: Record<string, number> = {};
  const fields: Record<string, string[]> = {};
  const codes = new Set([code, ...(target && target !== 'other' ? [target] : [])]);
  let matched = 0;
  tap((event) => {
    const name = EVENT_NAME.test(event.event) ? event.event : 'other';
    events[name] = (events[name] ?? 0) + 1;
    let value: unknown;
    try { value = JSON.parse(event.data); } catch { return; }
    if (!(name in fields)) fields[name] = fieldsOf(value).fields;
    const got = (value as { code?: unknown } | null)?.code;
    if (typeof got === 'string' && codes.has(got)) matched++;
  });
  const body = (quote: 'Tick' | 'BidAsk') => ({ code, exchange: EXCHANGE, security_type: 'FUT', quote_type: quote, intraday_odd: false, ...(target && target !== 'other' ? { target_code: target } : {}) });
  const subscribed = {} as StreamSummary['subscribed'];
  try {
    for (const quote of ['Tick', 'BidAsk'] as const) {
      const got = await client.post<unknown>('/api/v1/stream/subscribe', body(quote)) as Got<unknown>;
      subscribed[quote] = got.ok ? { ok: true } : { ok: false, error: errorOf(got) };
    }
    if (subscribed.Tick.ok || subscribed.BidAsk.ok) await sleep(seconds * 1000);
  } finally {
    for (const quote of ['Tick', 'BidAsk'] as const) {
      if (subscribed[quote]?.ok) await client.post<unknown>('/api/v1/stream/unsubscribe', body(quote));
    }
    tap(undefined);
  }
  return { subscribed, seconds, events, fields, matched };
}
