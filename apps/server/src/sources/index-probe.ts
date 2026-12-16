// 大盤指數第 0 段（docs/tasks/market-index.md）：行情權限的金鑰收不收得到加權與櫃買指數。只讀、只數數：
// - 商品檔：查指數的清單（security_type IND），筆數、欄位名稱、代號（像代號的才回，最多 100 個）、各市場幾筆；
//   加權、櫃買的幾種寫法（官方套件的 IX0001、IX0043，舊的 001、101）各自在不在清單、在哪個市場。
// - 一檔的商品資料：每種寫法各查一次，dataset、名稱（短的中英文才回）、欄位名稱；reference 只回有沒有值，不回數字。
// - 歷史 1 分 K：每種寫法最近 7 天的根數、每小時幾根、時間的寫法；兩種寫法（與加權、櫃買之間）回的是不是同一串（只回是或不是）；
//   清單的寫法再往前 30 天到 7 年各查一小段，只回有沒有、幾根（日 K 要從 1 分 K 合）；介面說明裡歷史 K 與訂閱的請求有沒有別的欄位。
// - 快照：每種寫法查一次，回不回、欄位名稱、哪些欄位不是 0（只回名稱）。
// - 推播：清單的寫法訂 Quote（官方套件的指數推播是 QUO/v1/IND，事件 quote_idx）與 Tick，舊寫法訂 Quote；
//   第 1 版只訂 Tick、BidAsk，盤中一筆都沒有（docs/tasks/results/market-index.md）。數每種事件幾個、欄位名稱，標出有沒有量、成交金額、試撮；時間到退訂。
// 價格、量、指數的點數一律不回，也不寫進 log；名稱、錯誤、分頁、K 棒與推播的數法在 probe-kit.ts。
import { diffOpenApi } from '@istock/adapter-sinopac';
import type { ShioajiClient } from '@istock/adapter-sinopac';
import { addDays } from '@istock/model';
import { errorOf, fieldsOf, isName, KNOWN_EXCHANGES, nonZero, pageContracts, probeBarsOf, probeQuotes } from './probe-kit.ts';
import type { BarsSummary, Got, KeyEvent, PagesSummary, ProbeError, SseEvent, StreamSummary } from './probe-kit.ts';

/** 推播看幾秒的上限（管理指令 admin-cli.ts 也照這個數字擋）。 */
export const INDEX_PROBE_MAX_SECONDS = 300;
/**
 * 要找的兩檔：key 是結果裡的名稱；codes 照優先順序：第一個是官方套件寫的（shioaji 1.8.1：「TW/TSE/IND IX0001 and TW/OTC/IND IX0043」），
 * 第二個是舊的寫法（第 1 版試的，歷史 K 抓得到、推播收不到），第三個是另一種舊寫法。清單裡代號是 codes 其中一個、市場是 exchange 的算找到，
 * 照 codes 的順序挑；都沒有就用第一個。
 */
export const INDEX_TARGETS = [
  { key: 'TSE', codes: ['IX0001', '001', 'TSE001'], exchange: 'TSE' },
  { key: 'OTC', codes: ['IX0043', '101', 'OTC101'], exchange: 'OTC' },
] as const;
type TargetKey = typeof INDEX_TARGETS[number]['key'];
/** 往前查幾天前的一小段（10 天，跨得過連假）：30 天、半年、1、2、3、5、7 年。 */
export const DEPTH_DAYS = [30, 180, 365, 730, 1095, 1825, 2555] as const;
const DEPTH_WINDOW = 10;
/** 比對兩種寫法是不是同一串：最近幾天的 1 分 K。 */
const SAME_DAYS = 3;
const MAX_CODES = 100;
/** 指數的代號：大寫英數 1～6 個字（永豐是 001、101 這種 3 位數；電話、身分證字號這類 8 個字以上的不會過；獨立查核第 1 輪 2）。 */
const CODE = /^[A-Z0-9]{1,6}$/;
/** 指數的名稱：中文、英數與空白，20 個字以內，至少一個中文字、沒有連續 3 個數字（純數字或夾著號碼的不回；獨立查核第 1 輪 2）。 */
const INDEX_NAME = /^(?=.*[一-鿿])(?!.*\d{3})[一-鿿A-Za-z0-9 ]{1,20}$/;
const DATASET = /^[A-Z]{2}\/[A-Z]{2,5}$/;
/** 要看的所有寫法（INDEX_TARGETS 的 codes 合起來）→ 哪一檔。 */
const ALIASES = new Map<string, TargetKey>(INDEX_TARGETS.flatMap((t) => t.codes.map((c) => [c, t.key] as const)));

export interface IndexContracts extends PagesSummary {
  /** 清單裡像代號的（最多 100 個，照清單的順序收、回的時候排好）與總數；不像代號的只數個數。 */
  codes: string[];
  codeCount: number;
  otherCodes: number;
  /** 各市場幾筆（不認得的市場算 other）。 */
  byExchange: Record<string, number>;
  /** 每種寫法（INDEX_TARGETS 的 codes）在清單裡的市場、target_code 有沒有值；不在清單的沒有這一鍵。查的是整份清單，不受 100 個的上限影響。 */
  listed: Record<string, { exchange: string; target: boolean }>;
  /** 每一檔照 codes 的順序第一個在清單裡、市場也對的寫法。 */
  found: Partial<Record<TargetKey, { code: string; exchange: string; target: boolean }>>;
}

export async function probeIndexContracts(client: Pick<ShioajiClient, 'get'>): Promise<IndexContracts> {
  const codes: string[] = [];
  let codeCount = 0;
  let otherCodes = 0;
  const byExchange: Record<string, number> = {};
  const listed: IndexContracts['listed'] = {};
  const pages = await pageContracts(client, 'IND', (c) => {
    const row = c as { code?: unknown; exchange?: unknown; target_code?: unknown } | null;
    const exchange = typeof row?.exchange === 'string' && KNOWN_EXCHANGES.has(row.exchange) ? row.exchange : 'other';
    byExchange[exchange] = (byExchange[exchange] ?? 0) + 1;
    if (typeof row?.code !== 'string' || !CODE.test(row.code)) { otherCodes++; return; }
    const code: string = row.code;
    codeCount++;
    if (codes.length < MAX_CODES) codes.push(code);
    // 同一個寫法出現好幾次（不同市場）時，市場對的那一筆優先
    const prior = listed[code];
    const want = INDEX_TARGETS.find((t) => t.key === ALIASES.get(code))?.exchange;
    if (want !== undefined && (!prior || (prior.exchange !== want && exchange === want))) {
      listed[code] = { exchange, target: typeof row.target_code === 'string' && row.target_code !== '' };
    }
  });
  const found: IndexContracts['found'] = {};
  for (const t of INDEX_TARGETS) {
    const code = t.codes.find((c) => listed[c]?.exchange === t.exchange);
    if (code !== undefined) found[t.key] = { code, ...listed[code]! };
  }
  return { ...pages, codes: codes.sort(), codeCount, otherCodes, byExchange, listed, found };
}

/**
 * 要試的一檔：清單裡找到就用清單的代號與市場，沒找到用 codes 的第一個（fromList 是 false）。
 * legacy：拿來對照的舊寫法（codes 第二個；清單的寫法就是它時，換成第一個），推播、歷史 K、商品資料、快照都兩種各試一次。
 */
export interface IndexTarget { key: TargetKey; code: string; exchange: string; fromList: boolean; legacy: string }
export const targetsOf = (contracts: IndexContracts): IndexTarget[] => INDEX_TARGETS.map((t) => {
  const hit = contracts.found[t.key];
  const code = hit ? hit.code : t.codes[0];
  const legacy = code === t.codes[1] ? t.codes[0] : t.codes[1];
  return { key: t.key, code, exchange: hit ? hit.exchange : t.exchange, fromList: hit !== undefined, legacy };
});
/** 結果裡一種寫法的名稱：檔.代號（代號是我們自己列的那幾個，不是外來的）。 */
const labelOf = (key: TargetKey, code: string) => `${key}.${code}`;
const variantsOf = (t: IndexTarget) => [t.code, t.legacy];

export interface IndexInfo {
  ok: boolean; error?: ProbeError; dataset?: string; name?: string;
  /** reference 的樣子：number 是有值（數字不回）、zero 是 0（等於拿不到昨收）、null 是空的、missing 是沒有這個欄位。 */
  reference: 'number' | 'zero' | 'null' | 'missing' | 'other';
  fields: string[]; others: number;
}

export async function probeIndexInfo(client: Pick<ShioajiClient, 'get'>, code: string, exchange: string): Promise<IndexInfo> {
  const got = await client.get<unknown>(`/api/v1/data/contracts/${code}/info`, { security_type: 'IND', region: 'TW', exchange }) as Got<unknown>;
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

const contractOf = (code: string, exchange: string) => ({ code, exchange, security_type: 'IND', region: 'TW' });

/** count 只算時間看得懂、落在這 10 天裡的；看不懂或在範圍外的另外數 outside（獨立查核第 1 輪 5）。 */
export interface DepthProbe { daysAgo: number; start: string; end: string; ok: boolean; error?: ProbeError; count: number; outside: number; first?: string; last?: string }

/** 往前一小段一小段查，只回有沒有、幾根、第一根與最後一根的時間。 */
export async function probeDepth(client: Pick<ShioajiClient, 'post'>, target: IndexTarget, today: string): Promise<DepthProbe[]> {
  const out: DepthProbe[] = [];
  for (const daysAgo of DEPTH_DAYS) {
    const start = addDays(today, -daysAgo);
    const end = addDays(start, DEPTH_WINDOW - 1);
    const bars = await probeBarsOf(client, contractOf(target.code, target.exchange), start, end, false);
    const outside = bars.unparsed + bars.outOfRange.before + bars.outOfRange.after;
    out.push({ daysAgo, start, end, ok: bars.ok, ...(bars.error ? { error: bars.error } : {}), count: bars.count - outside, outside, ...(bars.first ? { first: bars.first } : {}), ...(bars.last ? { last: bars.last } : {}) });
  }
  return out;
}

/**
 * 兩種寫法（或加權與櫃買）最近幾天的 1 分 K 是不是同一串：same 是整份回覆一模一樣、different 是不一樣、
 * unknown 是有一邊查不到或是空的。回覆只在記憶體比，不回、不記。
 */
export type SameSeries = 'same' | 'different' | 'unknown';
export async function compareSeries(client: Pick<ShioajiClient, 'post'>, pairs: readonly (readonly [label: string, code: string, exchange: string])[][], today: string): Promise<Record<string, SameSeries>> {
  const raw = new Map<string, string | undefined>();
  const fetch = async (code: string, exchange: string): Promise<string | undefined> => {
    const key = `${exchange}|${code}`;
    if (raw.has(key)) return raw.get(key);
    const got = await client.post<{ datetime?: unknown }>('/api/v1/data/kbars', { contract: contractOf(code, exchange), start: addDays(today, -SAME_DAYS), end: today }) as Got<{ datetime?: unknown }>;
    const text = got.ok && Array.isArray(got.value?.datetime) && got.value.datetime.length > 0 ? JSON.stringify(got.value) : undefined;
    raw.set(key, text);
    return text;
  };
  const out: Record<string, SameSeries> = {};
  for (const [a, b] of pairs) {
    const left = await fetch(a![1], a![2]);
    const right = await fetch(b![1], b![2]);
    out[`${a![0]}=${b![0]}`] = left === undefined || right === undefined ? 'unknown' : left === right ? 'same' : 'different';
  }
  return out;
}

/**
 * 快照：每種寫法一筆一起查。回的每一列照代號對到我們列的寫法（對不上的只數 otherRows），記欄位名稱與型別、
 * 哪些欄位的值不是 0（例如 change_price、total_amount 有沒有東西；只回名稱，值不回）。
 */
/** 不是行情的欄位（代號、市場、時間）：代號 001 這種是數字的字串，不算「不是 0」。 */
const IDENTITY = new Set(['code', 'exchange', 'region', 'security_type', 'target_code', 'datetime', 'date', 'time']);
export interface SnapshotRow { fields: string[]; others: number; nonZero: string[] }
export interface IndexSnapshots { ok: boolean; error?: ProbeError; rows: number; otherRows: number; byLabel: Record<string, SnapshotRow> }
export async function probeSnapshots(client: Pick<ShioajiClient, 'post'>, targets: readonly IndexTarget[]): Promise<IndexSnapshots> {
  const contracts = targets.flatMap((t) => variantsOf(t).map((code) => ({ code, exchange: t.exchange, security_type: 'IND' })));
  const got = await client.post<unknown>('/api/v1/data/snapshots', { contracts }) as Got<unknown>;
  if (!got.ok) return { ok: false, error: errorOf(got.error), rows: 0, otherRows: 0, byLabel: {} };
  const list = Array.isArray(got.value) ? got.value as unknown[] : [];
  const byLabel: Record<string, SnapshotRow> = {};
  let otherRows = 0;
  for (const row of list) {
    const code = (row as { code?: unknown } | null)?.code;
    const key = typeof code === 'string' ? ALIASES.get(code) : undefined;
    const label = key !== undefined && typeof code === 'string' ? labelOf(key, code) : undefined;
    if (label === undefined || byLabel[label] || !row || typeof row !== 'object' || Array.isArray(row)) { otherRows++; continue; }
    const nonZeroFields = Object.entries(row).filter(([field, v]) => isName(field) && !IDENTITY.has(field) && nonZero(v)).map(([field]) => field).slice(0, 60).sort();
    byLabel[label] = { ...fieldsOf(row), nonZero: nonZeroFields };
  }
  return { ok: Array.isArray(got.value), ...(Array.isArray(got.value) ? {} : { error: { kind: 'shape' } as ProbeError }), rows: list.length, otherRows, byLabel };
}

/**
 * 介面說明裡某個請求，轉接器沒用到的欄位（例如歷史 K 有沒有選週期的參數、訂閱有沒有 version）：內文多出來的（extra）與網址上的參數（params）。
 * 拿不到說明 ok 是 false；說明裡沒有這條路徑 path 是 false（分得出「真的沒有」和「沒查到」；獨立查核第 1 輪 7）。
 */
export interface RequestExtras { ok: boolean; path: boolean; extra: string[]; params: string[] }
export function requestExtras(doc: Got<unknown>, path: string): RequestExtras {
  if (!doc.ok) return { ok: false, path: false, extra: [], params: [] };
  type Param = { name?: unknown; in?: unknown; $ref?: unknown } | null;
  const root = doc.value as { paths?: Record<string, { post?: { parameters?: unknown }; parameters?: unknown } | undefined> } | null;
  const item = root?.paths?.[path];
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
  // 操作那一層的先放（和這個請求直接有關），再放路徑那一層的
  const list = [...(Array.isArray(op.parameters) ? op.parameters as Param[] : []), ...(Array.isArray(item?.parameters) ? item.parameters as Param[] : [])].map(deref);
  const params = [...new Set(list
    .filter((p) => typeof p?.name === 'string' && isName(p.name) && typeof p.in === 'string' && isName(p.in))
    .map((p) => `${p!.name as string} (${p!.in as string})`))].slice(0, 30).sort();
  const extra = diffOpenApi(doc.value)
    .filter((d) => d.where === `POST ${path}` && d.part === 'request' && d.kind === 'extra')
    .filter((d) => d.field.length <= 80 && d.field.split('.').every((part) => isName(part.replace(/\[\]$/, ''))))
    .map((d) => `${d.field}: ${d.actual && /^[a-z]{1,10}$/.test(d.actual) ? d.actual : 'other'}`);
  return { ok: true, path: true, extra: extra.slice(0, 30).sort(), params };
}

export type EventFlags = { count: number } & KeyEvent['seen'];
/** 每一種寫法每種事件出現過的欄位裡，有沒有量、成交金額、試撮（照寫法分開，共用一種事件也不會混；獨立查核第 1 輪 3）。 */
export const eventFlags = (byKey: StreamSummary['byKey']): Record<string, Record<string, EventFlags>> =>
  Object.fromEntries(Object.entries(byKey).map(([key, perEvent]) => [key, Object.fromEntries(Object.entries(perEvent).map(([event, v]) => [event, { count: v.count, ...v.seen }]))]));

/** 每一檔訂哪幾種：清單的寫法訂 Quote 與 Tick，舊寫法訂 Quote（第 1 版的 Tick、BidAsk 盤中都沒有東西）。 */
export const subsOf = (t: IndexTarget) => [
  [t.code, 'Quote'], [t.code, 'Tick'], [t.legacy, 'Quote'],
].map(([code, quote]) => ({
  label: `${labelOf(t.key, code!)}.${quote}`,
  body: { code: code!, exchange: t.exchange, security_type: 'IND', quote_type: quote!, intraday_odd: false },
}));

export interface IndexProbe {
  contracts: IndexContracts;
  targets: IndexTarget[];
  /** 鍵是「檔.代號」（例如 TSE.IX0001、TSE.001），每種寫法各一份。 */
  info: Record<string, IndexInfo>;
  bars: Record<string, BarsSummary & { returned: number }>;
  /** 兩種寫法、加權與櫃買之間，最近幾天的 1 分 K 是不是同一串。 */
  sameSeries: Record<string, SameSeries>;
  /** 清單的寫法往前查（鍵是檔）。 */
  depth: Partial<Record<TargetKey, DepthProbe[]>>;
  snapshots: IndexSnapshots;
  kbarsRequest: RequestExtras;
  subscribeRequest: RequestExtras;
  stream: StreamSummary & { flags: ReturnType<typeof eventFlags> };
}

/**
 * 整個試讀：商品檔 → 商品資料 → 歷史 K → 比對 → 往前查 → 快照 → 介面說明 → 推播。skip 在要訂之前才問（前面的查詢要一段時間，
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
    for (const code of variantsOf(t)) {
      const label = labelOf(t.key, code);
      info[label] = await probeIndexInfo(client, code, t.exchange);
      // count 只算範圍裡看得懂的（和 byHour 同一個口徑），來源回了幾筆另外寫在 returned（獨立查核第 3 輪 1）
      const recent = await probeBarsOf(client, contractOf(code, t.exchange), addDays(today, -7), today, false);
      bars[label] = { ...recent, count: recent.count - recent.unparsed - recent.outOfRange.before - recent.outOfRange.after, returned: recent.count };
    }
  }
  const [tse, otc] = targets;
  const entry = (t: IndexTarget, code: string) => [labelOf(t.key, code), code, t.exchange] as const;
  const sameSeries = await compareSeries(client, [
    [entry(tse!, tse!.code), entry(tse!, tse!.legacy)],
    [entry(otc!, otc!.code), entry(otc!, otc!.legacy)],
    [entry(tse!, tse!.code), entry(otc!, otc!.code)],
  ], today);
  for (const t of targets) depth[t.key] = await probeDepth(client, t, today);
  const snapshots = await probeSnapshots(client, targets);
  const doc = await client.get<unknown>('/openapi.json') as Got<unknown>;
  const kbarsRequest = requestExtras(doc, '/api/v1/data/kbars');
  const subscribeRequest = requestExtras(doc, '/api/v1/stream/subscribe');
  // 推播的代號可能是任何一種寫法，各自分開數（看得出是哪種寫法收到的）
  const codes = new Map<string, string>([...ALIASES].map(([code, key]) => [code, labelOf(key, code)]));
  const stream = await probeQuotes(client, tap, targets.flatMap(subsOf), codes, seconds, sleep, skip());
  return { contracts, targets, info, bars, sameSeries, depth, snapshots, kbarsRequest, subscribeRequest, stream: { ...stream, flags: eventFlags(stream.byKey) } };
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
