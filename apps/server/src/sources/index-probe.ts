// 大盤指數第 0 段（docs/tasks/market-index.md）：行情權限的金鑰收不收得到加權與櫃買指數。只讀、只數數：
// - 商品檔：查指數的清單（security_type IND），筆數、欄位名稱、代號（像代號的才回，最多 100 個）、各市場幾筆，
//   找出加權（永豐 001，市場 TSE）與櫃買（101，市場 OTC）。
// - 一檔的商品資料：兩檔各自的 dataset、名稱（短的中英文才回）、欄位名稱；reference 只回有沒有值，不回數字。
// - 歷史 1 分 K：兩檔最近 7 天的根數、每小時幾根、時間的寫法；再往前 30 天到 7 年各查一小段，只回有沒有、幾根，
//   看日 K 能往前接多久（shioaji 的歷史 K 只有 1 分 K，日 K 要從 1 分 K 合）；另外從介面說明看歷史 K 的請求有沒有別的參數。
// - 推播：兩檔各訂成交與五檔一段時間，數每種事件幾個、第一個事件的欄位名稱，標出有沒有量、成交金額、試撮的欄位；時間到退訂。
// 價格、量、指數的點數一律不回，也不寫進 log；名稱、錯誤、分頁、K 棒與推播的數法在 probe-kit.ts。
import { diffOpenApi } from '@istock/adapter-sinopac';
import type { ShioajiClient } from '@istock/adapter-sinopac';
import { addDays } from '@istock/model';
import { errorOf, fieldsOf, isName, KNOWN_EXCHANGES, pageContracts, probeBarsOf, probeQuotes } from './probe-kit.ts';
import type { BarsSummary, Got, KeyEvent, PagesSummary, ProbeError, SseEvent, StreamSummary } from './probe-kit.ts';

/** 推播看幾秒的上限（管理指令 admin-cli.ts 也照這個數字擋）。 */
export const INDEX_PROBE_MAX_SECONDS = 300;
/** 要找的兩檔：key 是結果裡的名稱；清單裡代號是 codes 其中一個、市場是 exchange 的算找到。清單裡沒有就照第一個代號與市場試。 */
export const INDEX_TARGETS = [
  { key: 'TSE001', codes: ['001', 'TSE001'], exchange: 'TSE' },
  { key: 'OTC101', codes: ['101', 'OTC101'], exchange: 'OTC' },
] as const;
type TargetKey = typeof INDEX_TARGETS[number]['key'];
/** 往前查幾天前的一小段（10 天，跨得過連假）：30 天、半年、1、2、3、5、7 年。 */
export const DEPTH_DAYS = [30, 180, 365, 730, 1095, 1825, 2555] as const;
const DEPTH_WINDOW = 10;
const MAX_CODES = 100;
/** 指數的代號：大寫英數 1～6 個字（永豐是 001、101 這種 3 位數；電話、身分證字號這類 8 個字以上的不會過；獨立查核第 1 輪 2）。 */
const CODE = /^[A-Z0-9]{1,6}$/;
/** 指數的名稱：中文、英數與空白，20 個字以內，至少一個中文字、沒有連續 3 個數字（純數字或夾著號碼的不回；獨立查核第 1 輪 2）。 */
const INDEX_NAME = /^(?=.*[一-鿿])(?!.*\d{3})[一-鿿A-Za-z0-9 ]{1,20}$/;
const DATASET = /^[A-Z]{2}\/[A-Z]{2,5}$/;

export interface IndexContracts extends PagesSummary {
  /** 清單裡像代號的（最多 100 個，排好）與總數；不像代號的只數個數。 */
  codes: string[];
  codeCount: number;
  otherCodes: number;
  /** 各市場幾筆（不認得的市場算 other）。 */
  byExchange: Record<string, number>;
  /** 找到的兩檔：清單裡的代號與市場、target_code 有沒有值。 */
  found: Partial<Record<TargetKey, { code: string; exchange: string; target: boolean }>>;
}

export async function probeIndexContracts(client: Pick<ShioajiClient, 'get'>): Promise<IndexContracts> {
  const codes: string[] = [];
  let codeCount = 0;
  let otherCodes = 0;
  const byExchange: Record<string, number> = {};
  const found: IndexContracts['found'] = {};
  const pages = await pageContracts(client, 'IND', (c) => {
    const row = c as { code?: unknown; exchange?: unknown; target_code?: unknown } | null;
    const exchange = typeof row?.exchange === 'string' && KNOWN_EXCHANGES.has(row.exchange) ? row.exchange : 'other';
    byExchange[exchange] = (byExchange[exchange] ?? 0) + 1;
    if (typeof row?.code !== 'string' || !CODE.test(row.code)) { otherCodes++; return; }
    codeCount++;
    if (codes.length < MAX_CODES) codes.push(row.code);
    for (const t of INDEX_TARGETS) {
      if ((t.codes as readonly string[]).includes(row.code) && exchange === t.exchange && !found[t.key]) {
        found[t.key] = { code: row.code, exchange, target: typeof row.target_code === 'string' && row.target_code !== '' };
      }
    }
  });
  return { ...pages, codes: codes.sort(), codeCount, otherCodes, byExchange, found };
}

/** 要試的一檔：清單裡找到就用清單的代號與市場，沒找到照預設的試（fromList 是 false）。 */
export interface IndexTarget { key: TargetKey; code: string; exchange: string; fromList: boolean }
export const targetsOf = (contracts: IndexContracts): IndexTarget[] => INDEX_TARGETS.map((t) => {
  const hit = contracts.found[t.key];
  return hit ? { key: t.key, code: hit.code, exchange: hit.exchange, fromList: true } : { key: t.key, code: t.codes[0], exchange: t.exchange, fromList: false };
});

export interface IndexInfo {
  ok: boolean; error?: ProbeError; dataset?: string; name?: string;
  /** reference 的樣子：number 是有值（數字不回）、zero 是 0（等於拿不到昨收）、null 是空的、missing 是沒有這個欄位。 */
  reference: 'number' | 'zero' | 'null' | 'missing' | 'other';
  fields: string[]; others: number;
}

export async function probeIndexInfo(client: Pick<ShioajiClient, 'get'>, target: IndexTarget): Promise<IndexInfo> {
  const got = await client.get<unknown>(`/api/v1/data/contracts/${target.code}/info`, { security_type: 'IND', region: 'TW', exchange: target.exchange }) as Got<unknown>;
  if (!got.ok) return { ok: false, error: errorOf(got.error), reference: 'missing', fields: [], others: 0 };
  const value = (got.value && typeof got.value === 'object' && !Array.isArray(got.value) ? got.value : {}) as Record<string, unknown>;
  const ref = value.reference;
  const reference = !('reference' in value) ? 'missing' : ref === null ? 'null' : ref === 0 ? 'zero' : typeof ref === 'number' && Number.isFinite(ref) ? 'number' : 'other';
  return {
    ok: true,
    ...(typeof value.dataset === 'string' && DATASET.test(value.dataset) ? { dataset: value.dataset } : {}),
    ...(typeof value.name === 'string' && INDEX_NAME.test(value.name) ? { name: value.name } : {}),
    reference, ...fieldsOf(got.value),
  };
}

const contractOf = (t: IndexTarget) => ({ code: t.code, exchange: t.exchange, security_type: 'IND', region: 'TW' });

/** count 只算時間看得懂、落在這 10 天裡的；看不懂或在範圍外的另外數 outside（獨立查核第 1 輪 5）。 */
export interface DepthProbe { daysAgo: number; start: string; end: string; ok: boolean; error?: ProbeError; count: number; outside: number; first?: string; last?: string }

/** 往前一小段一小段查，只回有沒有、幾根、第一根與最後一根的時間。 */
export async function probeDepth(client: Pick<ShioajiClient, 'post'>, target: IndexTarget, today: string): Promise<DepthProbe[]> {
  const out: DepthProbe[] = [];
  for (const daysAgo of DEPTH_DAYS) {
    const start = addDays(today, -daysAgo);
    const end = addDays(start, DEPTH_WINDOW - 1);
    const bars = await probeBarsOf(client, contractOf(target), start, end, false);
    const outside = bars.unparsed + bars.outOfRange.before + bars.outOfRange.after;
    out.push({ daysAgo, start, end, ok: bars.ok, ...(bars.error ? { error: bars.error } : {}), count: bars.count - outside, outside, ...(bars.first ? { first: bars.first } : {}), ...(bars.last ? { last: bars.last } : {}) });
  }
  return out;
}

/**
 * 介面說明裡歷史 K 的請求，轉接器沒用到的欄位（例如有沒有選週期的參數）：內文多出來的（extra）與網址上的參數（params）。
 * 拿不到說明 ok 是 false；說明裡沒有這條路徑 path 是 false（分得出「真的沒有」和「沒查到」；獨立查核第 1 輪 7）。
 */
export interface KbarsRequest { ok: boolean; path: boolean; extra: string[]; params: string[] }
export async function kbarsRequestExtras(client: Pick<ShioajiClient, 'get'>): Promise<KbarsRequest> {
  const doc = await client.get<unknown>('/openapi.json') as Got<unknown>;
  if (!doc.ok) return { ok: false, path: false, extra: [], params: [] };
  type Param = { name?: unknown; in?: unknown; $ref?: unknown } | null;
  const root = doc.value as { paths?: Record<string, { post?: { parameters?: unknown }; parameters?: unknown } | undefined> } | null;
  const item = root?.paths?.['/api/v1/data/kbars'];
  const op = item?.post;
  if (!op || typeof op !== 'object') return { ok: true, path: false, extra: [], params: [] };
  // 參數可以寫在操作或路徑那一層，也可以用 $ref 指到 #/components/parameters/…（獨立查核第 2 輪 5）
  // 引用可以連跳（最多 5 次）、片段可以有百分比編碼；只走文件自己的屬性（獨立查核第 3 輪 3）
  const deref = (start: Param): Param => {
    let p = start;
    for (let hop = 0; hop < 5 && p && typeof p.$ref === 'string'; hop++) {
      if (!p.$ref.startsWith('#/')) return null;
      let node: unknown = root;
      for (const raw of p.$ref.slice(2).split('/')) {
        let part: string;
        try { part = decodeURIComponent(raw).replaceAll('~1', '/').replaceAll('~0', '~'); } catch { return null; }
        node = node && typeof node === 'object' && Object.hasOwn(node, part) ? (node as Record<string, unknown>)[part] : undefined;
      }
      p = (node && typeof node === 'object' ? node : null) as Param;
    }
    return p && typeof p.$ref === 'string' ? null : p;
  };
  // 操作那一層的先放（和歷史 K 直接有關），再放路徑那一層的
  const list = [...(Array.isArray(op.parameters) ? op.parameters as Param[] : []), ...(Array.isArray(item?.parameters) ? item.parameters as Param[] : [])].map(deref);
  const params = [...new Set(list
    .filter((p) => typeof p?.name === 'string' && isName(p.name) && typeof p.in === 'string' && isName(p.in))
    .map((p) => `${p!.name as string} (${p!.in as string})`))].slice(0, 30).sort();
  const extra = diffOpenApi(doc.value)
    .filter((d) => d.where === 'POST /api/v1/data/kbars' && d.part === 'request' && d.kind === 'extra')
    .filter((d) => d.field.length <= 80 && d.field.split('.').every((part) => isName(part.replace(/\[\]$/, ''))))
    .map((d) => `${d.field}: ${d.actual && /^[a-z]{1,10}$/.test(d.actual) ? d.actual : 'other'}`);
  return { ok: true, path: true, extra: extra.slice(0, 30).sort(), params };
}

export type EventFlags = { count: number } & KeyEvent['seen'];
/** 每一檔每種事件出現過的欄位裡，有沒有量、成交金額、試撮（照檔分開，兩檔共用一種事件也不會混；獨立查核第 1 輪 3）。 */
export const eventFlags = (byKey: StreamSummary['byKey']): Record<string, Record<string, EventFlags>> =>
  Object.fromEntries(Object.entries(byKey).map(([key, perEvent]) => [key, Object.fromEntries(Object.entries(perEvent).map(([event, v]) => [event, { count: v.count, ...v.seen }]))]));

export interface IndexProbe {
  contracts: IndexContracts;
  targets: IndexTarget[];
  info: Partial<Record<TargetKey, IndexInfo>>;
  bars: Partial<Record<TargetKey, BarsSummary & { returned: number }>>;
  depth: Partial<Record<TargetKey, DepthProbe[]>>;
  kbarsRequest: KbarsRequest;
  stream: StreamSummary & { flags: ReturnType<typeof eventFlags> };
}

/**
 * 整個試讀：商品檔 → 商品資料 → 歷史 K → 往前查 → 介面說明 → 推播。skip 在要訂之前才問（前面的查詢要一段時間，
 * 串流可能這時才連上或斷掉）；回了原因就不訂，只回原因。
 */
export async function probeIndexes(
  client: Pick<ShioajiClient, 'get' | 'post'>, tap: (listener: ((event: SseEvent) => void) | undefined) => void,
  today: string, seconds: number, sleep: (ms: number) => Promise<void>, skip: () => string | undefined = () => undefined,
): Promise<IndexProbe> {
  const contracts = await probeIndexContracts(client);
  const targets = targetsOf(contracts);
  const info: IndexProbe['info'] = {};
  const bars: IndexProbe['bars'] = {};
  const depth: IndexProbe['depth'] = {};
  for (const t of targets) {
    info[t.key] = await probeIndexInfo(client, t);
    // count 只算範圍裡看得懂的（和 byHour 同一個口徑），來源回了幾筆另外寫在 returned（獨立查核第 3 輪 1）
    const recent = await probeBarsOf(client, contractOf(t), addDays(today, -7), today, false);
    bars[t.key] = { ...recent, count: recent.count - recent.unparsed - recent.outOfRange.before - recent.outOfRange.after, returned: recent.count };
    depth[t.key] = await probeDepth(client, t, today);
  }
  const kbarsRequest = await kbarsRequestExtras(client);
  const subs = targets.flatMap((t) => (['Tick', 'BidAsk'] as const).map((quote) => ({
    label: `${t.key}.${quote}`,
    body: { code: t.code, exchange: t.exchange, security_type: 'IND', quote_type: quote, intraday_odd: false },
  })));
  // 推播的代號可能是清單的寫法或另一種（001、TSE001），都對到同一檔
  const codes = new Map<string, string>();
  for (const t of targets) for (const c of [t.code, ...INDEX_TARGETS.find((x) => x.key === t.key)!.codes]) codes.set(c, t.key);
  const stream = await probeQuotes(client, tap, subs, codes, seconds, sleep, skip());
  return { contracts, targets, info, bars, depth, kbarsRequest, stream: { ...stream, flags: eventFlags(stream.byKey) } };
}

/**
 * 管理通道一行的上限是 64 K 個字（admin/protocol.ts 的 MAX_LINE）：試讀的回覆超過 limit 就先丟掉每種事件第一個的欄位
 * （每一檔的在 byKey 還有）與清單的代號，再不夠就丟掉每一檔的欄位名稱，只留個數與旗標；丟了什麼寫在 trimmed（獨立查核第 1 輪 4）。
 */
export function fitReply<T extends { contracts: IndexContracts; stream: StreamSummary }>(reply: T, limit = 60_000): T & { trimmed?: string[] } {
  const size = (v: unknown) => JSON.stringify(v).length;
  if (size(reply) <= limit) return reply;
  const first: T & { trimmed?: string[] } = { ...reply, contracts: { ...reply.contracts, codes: [] }, stream: { ...reply.stream, fields: {} }, trimmed: ['stream.fields', 'contracts.codes'] };
  if (size(first) <= limit) return first;
  const byKey = Object.fromEntries(Object.entries(first.stream.byKey).map(([key, perEvent]) => [key, Object.fromEntries(Object.entries(perEvent).map(([event, v]) => [event, { ...v, fields: [] }]))]));
  return { ...first, stream: { ...first.stream, byKey }, trimmed: [...first.trimmed!, 'stream.byKey.fields'] };
}
