// 大盤指數第 0 段（docs/tasks/market-index.md）：行情權限的金鑰收不收得到加權與櫃買指數。只讀、只數數：
// - 商品檔：查指數的清單（security_type IND），筆數、欄位名稱、代號（像代號的才回，最多 400 個）、各市場幾筆；
//   加權、櫃買的幾種寫法（官方套件的 IX0001、IX0043，舊的 001、101）各自在不在清單、在哪個市場。
// - 一檔的商品資料：每種寫法各查一次，dataset、名稱（短的中英文才回）、欄位名稱；reference 只回有沒有值，不回數字。
// - 歷史 1 分 K：每種寫法最近 7 天的根數、每小時幾根、時間的寫法；幾種寫法（與加權、櫃買之間）前幾個收盤日回的是不是同一串（只回是或不是）；
//   清單的寫法再往前 30 天到 7 年各查一小段，只回有沒有、幾根（日 K 要從 1 分 K 合）；介面說明裡歷史 K 與訂閱的請求有沒有別的欄位、
//   訂閱的 quote_type 可以填哪些。
// - 快照：每種寫法各查一次，回不回、欄位名稱、哪些欄位不是 0（只回名稱）。
// - 推播分兩段，各看 seconds 秒：先訂清單的寫法的 Quote（官方套件的指數推播是 QUO/v1/IND，事件 quote_idx）與 Tick，退掉之後再訂其他寫法的 Quote
//   （分開才看得出是哪種寫法收得到）。第 1 版只訂 001、101 的 Tick、BidAsk，盤中一筆都沒有。數每種事件幾個、欄位名稱，標出有沒有量、成交金額、試撮；時間到退訂。
// 價格、量、指數的點數一律不回，也不寫進 log；名稱、錯誤、分頁、K 棒與推播的數法在 probe-kit.ts。
import { diffOpenApi } from '@istock/adapter-sinopac';
import type { ShioajiClient } from '@istock/adapter-sinopac';
import { addDays } from '@istock/model';
import { errorOf, fieldsOf, isName, KNOWN_EXCHANGES, nonZero, pageContracts, probeBarsOf, probeQuotes } from './probe-kit.ts';
import type { QuoteSub } from './probe-kit.ts';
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
/** 比對幾種寫法是不是同一串：昨天往前這幾天（跨得過週末；只看收盤的日子，盤中正在長的那一根不會讓同一串看起來不一樣）。 */
const SAME_DAYS = 6;
/** 清單的代號最多回幾個（指數清單兩百多筆，整份回得下；沒列到的寫法要從這裡找）。 */
const MAX_CODES = 400;
/** 指數的代號：大寫英數 1～6 個字（永豐是 001、101 這種 3 位數；電話、身分證字號這類 8 個字以上的不會過；獨立查核第 1 輪 2）。 */
const CODE = /^[A-Z0-9]{1,6}$/;
/** 指數的名稱：中文、英數與空白，20 個字以內，至少一個中文字、沒有連續 3 個數字（純數字或夾著號碼的不回；獨立查核第 1 輪 2）。 */
const INDEX_NAME = /^(?=.*[一-鿿])(?!.*\d{3})[一-鿿A-Za-z0-9 ]{1,20}$/;
const DATASET = /^[A-Z]{2}\/[A-Z]{2,5}$/;
/** 要看的所有寫法（INDEX_TARGETS 的 codes 合起來）→ 哪一檔。 */
const ALIASES = new Map<string, TargetKey>(INDEX_TARGETS.flatMap((t) => t.codes.map((c) => [c, t.key] as const)));

export interface IndexContracts extends PagesSummary {
  /** 清單裡像代號的（最多 400 個，照清單的順序收、回的時候排好）與總數；不像代號的只數個數。 */
  codes: string[];
  codeCount: number;
  otherCodes: number;
  /** 各市場幾筆（不認得的市場算 other）。 */
  byExchange: Record<string, number>;
  /** 每種寫法（INDEX_TARGETS 的 codes）在清單裡的市場、target_code 有沒有值；不在清單的沒有這一鍵。查的是整份清單，不受代號個數的上限影響。 */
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
 * others：拿來對照的其他寫法（codes 的前兩個裡不是 code 的；清單只有 TSE001 這種時，官方與舊的寫法都會試；審查第 1 輪 4），
 * 推播、歷史 K、商品資料、快照每種寫法各試一次。
 */
export interface IndexTarget { key: TargetKey; code: string; exchange: string; fromList: boolean; others: string[] }
export const targetsOf = (contracts: IndexContracts): IndexTarget[] => INDEX_TARGETS.map((t) => {
  const hit = contracts.found[t.key];
  const code = hit ? hit.code : t.codes[0];
  const others = [t.codes[0], t.codes[1]].filter((c) => c !== code);
  return { key: t.key, code, exchange: hit ? hit.exchange : t.exchange, fromList: hit !== undefined, others };
});
/** 結果裡一種寫法的名稱：檔.代號（代號是我們自己列的那幾個，不是外來的）。 */
const labelOf = (key: TargetKey, code: string) => `${key}.${code}`;
const variantsOf = (t: IndexTarget) => [t.code, ...t.others];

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
 * 兩種寫法（或加權與櫃買）昨天往前幾天的 1 分 K 是不是同一串：same 是時間與開高低收一模一樣、different 是不一樣、
 * unknown 是有一邊查不到或是空的。只比收盤的日子、只比這幾個陣列（盤中長出來的那一根、回覆裡別的欄位不影響；審查第 1 輪 1）。
 * 回覆只在記憶體比，不回、不記。
 */
export type SameSeries = 'same' | 'different' | 'unknown';
export async function compareSeries(client: Pick<ShioajiClient, 'post'>, pairs: readonly (readonly [label: string, code: string, exchange: string])[][], today: string): Promise<Record<string, SameSeries>> {
  const raw = new Map<string, string | undefined>();
  const fetch = async (code: string, exchange: string): Promise<string | undefined> => {
    const key = `${exchange}|${code}`;
    if (raw.has(key)) return raw.get(key);
    const got = await client.post<Record<string, unknown>>('/api/v1/data/kbars', { contract: contractOf(code, exchange), start: addDays(today, -SAME_DAYS), end: addDays(today, -1) }) as Got<Record<string, unknown>>;
    const v = got.ok ? got.value : undefined;
    // 沒有收盤價（或筆數對不上）只比得到時間，不算數（審查第 2 輪 5）
    const ok = v && Array.isArray(v.datetime) && v.datetime.length > 0 && Array.isArray(v.Close) && v.Close.length === v.datetime.length;
    const text = ok ? JSON.stringify([v.datetime, v.Open, v.High, v.Low, v.Close]) : undefined;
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
 * 快照：每種寫法各查一次（一起查的話，一種寫法不認得可能整批失敗；回的代號也可能被改寫，對不回是哪種寫法；審查第 1 輪 2）。
 * 記回了幾列、第一列的欄位名稱與型別、哪些欄位的值不是 0（例如 change_price、total_amount 有沒有東西；只回名稱，值不回）。
 */
export interface SnapshotProbe { ok: boolean; error?: ProbeError; rows: number; fields: string[]; others: number; nonZero: string[] }
/** 不是行情的欄位（代號、市場、時間）：代號 001 這種是數字的字串，不算「不是 0」。 */
const IDENTITY = new Set(['code', 'exchange', 'region', 'security_type', 'target_code', 'datetime', 'date', 'time']);
export async function probeSnapshot(client: Pick<ShioajiClient, 'post'>, code: string, exchange: string, kind: Record<string, unknown> = { security_type: 'IND' }): Promise<SnapshotProbe> {
  const got = await client.post<unknown>('/api/v1/data/snapshots', { contracts: [{ code, exchange, ...kind }] }) as Got<unknown>;
  if (!got.ok) return { ok: false, error: errorOf(got.error), rows: 0, fields: [], others: 0, nonZero: [] };
  if (!Array.isArray(got.value)) return { ok: false, error: { kind: 'shape' }, rows: 0, fields: [], others: 0, nonZero: [] };
  const row: unknown = got.value[0];
  if (!row || typeof row !== 'object' || Array.isArray(row)) return { ok: true, rows: got.value.length, fields: [], others: 0, nonZero: [] };
  const nonZeroFields = Object.entries(row).filter(([field, v]) => isName(field) && !IDENTITY.has(field) && nonZero(v)).map(([field]) => field).slice(0, 60).sort();
  return { ok: true, rows: got.value.length, ...fieldsOf(row), nonZero: nonZeroFields };
}

/**
 * 介面說明裡某個請求，轉接器沒用到的欄位（例如歷史 K 有沒有選週期的參數、訂閱有沒有 version）：內文多出來的（extra）與網址上的參數（params）。
 * 拿不到說明 ok 是 false；說明裡沒有這條路徑 path 是 false（分得出「真的沒有」和「沒查到」；獨立查核第 1 輪 7）。
 */
export interface RequestExtras { ok: boolean; path: boolean; extra: string[]; params: string[] }
type Node = Record<string, unknown> | null;
/**
 * 照 $ref 找到說明裡真的那一段：引用可以連跳（最多 5 次）、片段可以有百分比編碼；只走文件自己的屬性
 * （獨立查核第 2 輪 5、第 3 輪 3）。找不到或跳太多次回 null。
 */
const derefIn = (root: unknown, start: unknown): Node => {
  let p = (start && typeof start === 'object' && !Array.isArray(start) ? start : null) as Node;
  for (let hop = 0; hop < 5 && p && typeof p.$ref === 'string'; hop++) {
    if (!p.$ref.startsWith('#/')) return null;
    let node: unknown = root;
    for (const raw of p.$ref.slice(2).split('/')) {
      let part: string;
      try { part = decodeURIComponent(raw).replaceAll('~1', '/').replaceAll('~0', '~'); } catch { return null; }
      node = node && typeof node === 'object' && Object.hasOwn(node, part) ? (node as Record<string, unknown>)[part] : undefined;
    }
    p = (node && typeof node === 'object' && !Array.isArray(node) ? node : null) as Node;
  }
  return p && typeof p.$ref === 'string' ? null : p;
};
const postOf = (doc: Got<unknown>, path: string) => {
  if (!doc.ok) return undefined;
  const root = doc.value as { paths?: Record<string, { post?: unknown; parameters?: unknown } | undefined> } | null;
  const item = root?.paths?.[path];
  const op = item?.post;
  return { root, item, op: op && typeof op === 'object' ? op as Record<string, unknown> : undefined };
};

/**
 * 介面說明裡某個請求，轉接器沒用到的欄位（例如歷史 K 有沒有選週期的參數、訂閱有沒有 version）：內文多出來的（extra）與網址上的參數（params）。
 * 拿不到說明 ok 是 false；說明裡沒有這條路徑 path 是 false（分得出「真的沒有」和「沒查到」；獨立查核第 1 輪 7）。
 */
export function requestExtras(doc: Got<unknown>, path: string): RequestExtras {
  const found = postOf(doc, path);
  if (!found) return { ok: false, path: false, extra: [], params: [] };
  const { root, item, op } = found;
  if (!op) return { ok: true, path: false, extra: [], params: [] };
  // 參數可以寫在操作或路徑那一層，也可以用 $ref 指到 #/components/parameters/…；操作那一層的先放（和這個請求直接有關）
  const list = [...(Array.isArray(op.parameters) ? op.parameters as unknown[] : []), ...(Array.isArray(item?.parameters) ? item.parameters as unknown[] : [])].map((p) => derefIn(root, p));
  const params = [...new Set(list
    .filter((p) => typeof p?.name === 'string' && isName(p.name) && typeof p.in === 'string' && isName(p.in))
    .map((p) => `${p!.name as string} (${p!.in as string})`))].slice(0, 30).sort();
  const extra = diffOpenApi(doc.ok ? doc.value : undefined)
    .filter((d) => d.where === `POST ${path}` && d.part === 'request' && d.kind === 'extra')
    .filter((d) => d.field.length <= 80 && d.field.split('.').every((part) => isName(part.replace(/\[\]$/, ''))))
    .map((d) => `${d.field}: ${d.actual && /^[a-z]{1,10}$/.test(d.actual) ? d.actual : 'other'}`);
  return { ok: true, path: true, extra: extra.slice(0, 30).sort(), params };
}

/**
 * 介面說明裡訂閱的 quote_type 可以填哪些（enum 或 const，也找 allOf、anyOf、oneOf 裡的；只回短的英文字，最多 30 個；審查第 1 輪 7）。
 * 拿不到說明 ok 是 false；找不到這個欄位或沒有列舉 values 是空的。
 */
export function quoteTypes(doc: Got<unknown>): { ok: boolean; values: string[] } {
  const found = postOf(doc, '/api/v1/stream/subscribe');
  if (!found) return { ok: false, values: [] };
  const { root, op } = found;
  const body = derefIn(root, op?.requestBody);
  const content = body?.content as Record<string, { schema?: unknown } | undefined> | undefined;
  const values = new Set<string>();
  const seen = new Set<unknown>();
  // 走 schema：properties.quote_type 找到之後收列舉；組合（allOf…）裡的也走，走過的不再走
  const walk = (node: unknown, inField: boolean, depth: number) => {
    const n = derefIn(root, node);
    if (!n || seen.has(n) || depth > 8) return;
    seen.add(n);
    if (inField) {
      for (const v of [...(Array.isArray(n.enum) ? n.enum : []), ...('const' in n ? [n.const] : [])]) if (typeof v === 'string' && /^[A-Za-z_]{1,20}$/.test(v)) values.add(v);
    } else {
      const props = n.properties as Record<string, unknown> | undefined;
      if (props && typeof props === 'object' && Object.hasOwn(props, 'quote_type')) walk(props.quote_type, true, depth + 1);
    }
    for (const k of ['allOf', 'anyOf', 'oneOf'] as const) if (Array.isArray(n[k])) for (const m of n[k] as unknown[]) walk(m, inField, depth + 1);
  };
  walk(content?.['application/json']?.schema, false, 0);
  return { ok: true, values: [...values].slice(0, 30).sort() };
}

export type EventFlags = { count: number } & KeyEvent['seen'];
/** 每一種寫法每種事件出現過的欄位裡，有沒有量、成交金額、試撮（照寫法分開，共用一種事件也不會混；獨立查核第 1 輪 3）。 */
export const eventFlags = (byKey: StreamSummary['byKey']): Record<string, Record<string, EventFlags>> =>
  Object.fromEntries(Object.entries(byKey).map(([key, perEvent]) => [key, Object.fromEntries(Object.entries(perEvent).map(([event, v]) => [event, { count: v.count, ...v.seen }]))]));

const subOf = (t: IndexTarget, code: string, quote: 'Quote' | 'Tick') => ({
  label: `${labelOf(t.key, code)}.${quote}`,
  body: { code, exchange: t.exchange, security_type: 'IND', quote_type: quote, intraday_odd: false },
});
/** 第一段：清單的寫法訂 Quote 與 Tick（第 1 版的 Tick、BidAsk 盤中都沒有東西）。 */
export const subsOf = (t: IndexTarget) => [subOf(t, t.code, 'Quote'), subOf(t, t.code, 'Tick')];
/** 第二段：其他寫法訂 Quote（和第一段分開，代號被改寫時也看得出是哪種寫法收得到；審查第 1 輪 3）。 */
export const otherSubsOf = (t: IndexTarget) => t.others.map((code) => subOf(t, code, 'Quote'));

export interface IndexProbe {
  contracts: IndexContracts;
  targets: IndexTarget[];
  /** 鍵是「檔.代號」（例如 TSE.IX0001、TSE.001），每種寫法各一份。 */
  info: Record<string, IndexInfo>;
  bars: Record<string, BarsSummary & { returned: number }>;
  /** 幾種寫法、加權與櫃買之間，前幾個收盤日的 1 分 K 是不是同一串。 */
  sameSeries: Record<string, SameSeries>;
  /** 清單的寫法往前查（鍵是檔）。 */
  depth: Partial<Record<TargetKey, DepthProbe[]>>;
  /** 鍵和 info 一樣。 */
  snapshots: Record<string, SnapshotProbe>;
  kbarsRequest: RequestExtras;
  subscribeRequest: RequestExtras;
  quoteTypes: { ok: boolean; values: string[] };
  /** 第一段：清單的寫法。 */
  stream: StreamSummary & { flags: ReturnType<typeof eventFlags> };
  /** 第二段：其他寫法。 */
  otherStream: StreamSummary & { flags: ReturnType<typeof eventFlags> };
}

/**
 * 整個試讀：商品檔 → 商品資料 → 歷史 K → 比對 → 往前查 → 快照 → 介面說明 → 推播兩段（共 2 × seconds 秒）。skip 在每一段要訂之前才問；keep 在要退訂之前逐筆問（回字串就不退那一筆：轉接器也訂了同一檔，退了會把它的一起退掉）
 * （前面的查詢要一段時間，串流可能這時才連上或斷掉）；回了原因那一段就不訂，只回原因。
 */
export async function probeIndexes(
  client: Pick<ShioajiClient, 'get' | 'post'>, tap: (listener: ((event: SseEvent) => void) | undefined) => void,
  today: string, seconds: number, sleep: (ms: number) => Promise<void>, skip: () => string | undefined = () => undefined,
  keep: (sub: QuoteSub) => string | undefined = () => undefined,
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
    ...targets.flatMap((t) => t.others.map((o) => [entry(t, t.code), entry(t, o)])),
    [entry(tse!, tse!.code), entry(otc!, otc!.code)],
  ], today);
  for (const t of targets) depth[t.key] = await probeDepth(client, t, today);
  const snapshots: IndexProbe['snapshots'] = {};
  for (const t of targets) for (const code of variantsOf(t)) snapshots[labelOf(t.key, code)] = await probeSnapshot(client, code, t.exchange);
  const doc = await client.get<unknown>('/openapi.json') as Got<unknown>;
  const kbarsRequest = requestExtras(doc, '/api/v1/data/kbars');
  const subscribeRequest = requestExtras(doc, '/api/v1/stream/subscribe');
  // 推播的代號可能是任何一種寫法，各自分開數（看得出是哪種寫法收到的）
  const codes = new Map<string, string>([...ALIASES].map(([code, key]) => [code, labelOf(key, code)]));
  const stream = await probeQuotes(client, tap, targets.flatMap(subsOf), codes, seconds, sleep, skip(), keep);
  const otherStream = await probeQuotes(client, tap, targets.flatMap(otherSubsOf), codes, seconds, sleep, skip(), keep);
  return {
    contracts, targets, info, bars, sameSeries, depth, snapshots, kbarsRequest, subscribeRequest, quoteTypes: quoteTypes(doc),
    stream: { ...stream, flags: eventFlags(stream.byKey) }, otherStream: { ...otherStream, flags: eventFlags(otherStream.byKey) },
  };
}

/**
 * 管理通道一行的上限是 64 K 個字（admin/protocol.ts 的 MAX_LINE）：試讀的回覆超過 limit 就照順序丟，夠了就停，丟了什麼寫在 trimmed
 * （獨立查核第 1 輪 4、審查第 1 輪 8）：① 兩段推播每種事件第一個的欄位（每種寫法的在 byKey 還有）與清單的代號；
 * ② 每種寫法的欄位名稱，只留個數與量、金額、試撮的旗標；③ 整個 byKey（flags 留著）與快照、商品資料的欄位名稱。
 */
export function fitReply<T extends { contracts: IndexContracts; stream: StreamSummary; otherStream: StreamSummary; snapshots: Record<string, SnapshotProbe>; info: Record<string, IndexInfo> }>(reply: T, limit = 60_000): T & { trimmed?: string[] } {
  const size = (v: unknown) => JSON.stringify(v).length;
  if (size(reply) <= limit) return reply;
  const first: T & { trimmed?: string[] } = {
    ...reply, contracts: { ...reply.contracts, codes: [] }, stream: { ...reply.stream, fields: {} }, otherStream: { ...reply.otherStream, fields: {} },
    trimmed: ['stream.fields', 'contracts.codes'],
  };
  if (size(first) <= limit) return first;
  const noFields = (byKey: StreamSummary['byKey']) => Object.fromEntries(Object.entries(byKey).map(([key, perEvent]) => [key, Object.fromEntries(Object.entries(perEvent).map(([event, v]) => [event, { ...v, fields: [] }]))]));
  const second: T & { trimmed?: string[] } = {
    ...first, stream: { ...first.stream, byKey: noFields(first.stream.byKey) }, otherStream: { ...first.otherStream, byKey: noFields(first.otherStream.byKey) },
    trimmed: [...first.trimmed!, 'stream.byKey.fields'],
  };
  if (size(second) <= limit) return second;
  const drop = <V extends { fields: string[] }>(rec: Record<string, V>) => Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, { ...v, fields: [] }]));
  return {
    ...second, stream: { ...second.stream, byKey: {} }, otherStream: { ...second.otherStream, byKey: {} }, snapshots: drop(second.snapshots), info: drop(second.info),
    trimmed: [...second.trimmed!, 'stream.byKey', 'fields'],
  };
}
