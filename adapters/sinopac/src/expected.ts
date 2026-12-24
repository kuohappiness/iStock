// 握手（docs/tasks/skeleton.md 第 8 段「先做」第 4 點）：轉接器與假的 `shioaji` 以為的格式（wire.ts），
// 和真的程式在 /openapi.json 給的格式比，差在哪裡。只比允許清單裡的路徑；只回路徑與欄位的名稱、型別（不回例子與說明文字）。
// SSE 的事件內容不在 OpenAPI 文件裡：看錄下來的檔（recording-summary）。
import { ALLOWED } from './wire.ts';

type Shape = 'string' | 'number' | 'integer' | 'boolean' | readonly [Shape] | { readonly [field: string]: Shape };

const contractRef = { security_type: 'string', exchange: 'string', code: 'string' } as const;

/**
 * 回應（200 的 application/json）與請求的內文，照 wire.ts 的型別寫（第 8 段握手時照真的 `shioaji` 1.8.0 改過）。
 * 只列轉接器會讀或會送的欄位；真的文件多出來的欄位會列成 extra，那些不影響轉接器。
 */
export const EXPECTED: Readonly<Record<string, { request?: Shape; response?: Shape }>> = {
  'GET /api/v1/info': { response: { simulation: 'boolean', agent_harness: { enabled: 'boolean', mode: 'string', bootstrap: 'string' } } },
  'GET /api/v1/auth/usage': { response: { connections: 'integer', bytes: 'integer', limit_bytes: 'integer', remaining_bytes: 'integer' } },
  'GET /api/v1/data/contracts': {
    response: {
      contracts: [{ code: 'string', exchange: 'string', region: 'string', security_type: 'string', target_code: 'string' }],
      region: 'string', security_type: 'string', total: 'integer', page: 'integer', page_size: 'integer', max_page: 'integer',
    },
  },
  'GET /api/v1/data/contracts/{code}/info': {
    response: {
      code: 'string', exchange: 'string', dataset: 'string', name: 'string', category: 'string', unit: 'number', reference: 'number',
      limit_up: 'number', limit_down: 'number', update_date: 'string', day_trade: 'string',
    },
  },
  'POST /api/v1/data/snapshots': {
    request: { contracts: [contractRef] },
    response: [{
      region: 'string', datetime: 'string', code: 'string', exchange: 'string', open: 'number', high: 'number', low: 'number', close: 'number', tick_type: 'string',
      change_price: 'number', change_rate: 'number', change_type: 'string', average_price: 'number', volume: 'number', total_volume: 'number',
      amount: 'number', total_amount: 'number', yesterday_volume: 'number', buy_price: 'number', buy_volume: 'number', sell_price: 'number',
      sell_volume: 'number', volume_ratio: 'number',
    }],
  },
  'POST /api/v1/data/kbars': {
    request: { contract: contractRef, start: 'string', end: 'string' },
    response: { datetime: ['string'], Open: ['number'], High: ['number'], Low: ['number'], Close: ['number'], Volume: ['number'], Amount: ['number'] },
  },
  // 8-1：1.8.0 內嵌的儀表板讀 `e.apps??[]`、每一項當名稱組網址（雲端讀程式裡的文字，待實機核對）。
  'GET /api/v1/apps': { response: { apps: ['string'] } },
  // K 線暫存的狀態（docs/tasks/kbar-cache.md）：雲端讀 1.8.1 程式裡的文字寫的，待實機核對。
  'GET /api/v1/datastore/status': { response: { enabled: 'boolean' } },
  'POST /api/v1/stream/subscribe': { request: { ...contractRef, quote_type: 'string', intraday_odd: 'boolean' } },
  'POST /api/v1/stream/unsubscribe': { request: { ...contractRef, quote_type: 'string', intraday_odd: 'boolean' } },
};

export interface ApiDifference {
  /** 「方法 路徑」 */
  where: string;
  part: 'path' | 'request' | 'response';
  /** 欄位的位置（例如 snapshots[].close）；整條路徑沒有時是空的。 */
  field: string;
  kind: 'missing' | 'type' | 'extra';
  expected?: string;
  actual?: string;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** OpenAPI 的 schema 換成好比較的樣子：解開 $ref、allOf 合併、anyOf/oneOf 去掉 null 那一個（只剩一個時）。 */
function resolve(doc: Json, schema: unknown, depth = 0): Json | undefined {
  if (!isObject(schema) || depth > 20) return undefined;
  if (typeof schema.$ref === 'string' && schema.$ref.startsWith('#/')) {
    let node: unknown = doc;
    for (const part of schema.$ref.slice(2).split('/')) node = isObject(node) ? node[part.replaceAll('~1', '/').replaceAll('~0', '~')] : undefined;
    return resolve(doc, node, depth + 1);
  }
  if (Array.isArray(schema.allOf)) {
    const parts = schema.allOf.map((part) => resolve(doc, part, depth + 1)).filter((r): r is Json => r !== undefined);
    // 沒有一部分有欄位：是「型別 + 說明」的寫法（例如 allOf[{$ref 到 enum 字串}, {description}]），合成一個，不當成物件。
    if (!parts.some((r) => isObject(r.properties))) return Object.assign({}, ...parts) as Json;
    const merged: Json = { type: 'object', properties: {} };
    for (const r of parts) if (isObject(r.properties)) Object.assign(merged.properties as Json, r.properties);
    return merged;
  }
  for (const key of ['anyOf', 'oneOf'] as const) {
    const list = schema[key];
    if (Array.isArray(list)) {
      const real = list.filter((s) => !(isObject(s) && s.type === 'null'));
      if (real.length === 1) return resolve(doc, real[0], depth + 1);
    }
  }
  return schema;
}

const typeName = (s: Json | undefined): string => {
  if (!s) return '（沒寫）';
  if (Array.isArray(s.type)) return s.type.filter((t) => t !== 'null').join('|');
  return typeof s.type === 'string' ? s.type : isObject(s.properties) ? 'object' : '（沒寫）';
};

/** 好幾種裡選一種（oneOf／anyOf 不只一個時，例如台股與美股的快照、一般與組合的商品）：選欄位和預期的最像的那一個。 */
function pick(doc: Json, expected: Shape, actual: Json | undefined): Json | undefined {
  if (!actual) return actual;
  const list = Array.isArray(actual.oneOf) ? actual.oneOf : Array.isArray(actual.anyOf) ? actual.anyOf : undefined;
  if (!list || typeof expected === 'string' || Array.isArray(expected)) return actual;
  const names = Object.keys(expected as Record<string, Shape>);
  let best: Json | undefined;
  let score = -1;
  for (const option of list) {
    const r = resolve(doc, option);
    const props = r && isObject(r.properties) ? r.properties : {};
    const s = names.filter((n) => n in props).length;
    if (s > score) { best = r; score = s; }
  }
  return best ?? actual;
}

function compare(doc: Json, expected: Shape, input: Json | undefined, where: string, part: 'request' | 'response', field: string, out: ApiDifference[]) {
  const actual = pick(doc, expected, input);
  const actualType = typeName(actual);
  if (typeof expected === 'string') {
    const ok = actualType === expected || (expected === 'number' && actualType === 'integer') || (expected === 'integer' && actualType === 'number');
    if (!ok) out.push({ where, part, field, kind: 'type', expected, actual: actualType });
    return;
  }
  if (Array.isArray(expected)) {
    if (actualType !== 'array') { out.push({ where, part, field, kind: 'type', expected: 'array', actual: actualType }); return; }
    compare(doc, expected[0] as Shape, resolve(doc, actual!.items), where, part, `${field}[]`, out);
    return;
  }
  const props = actual && isObject(actual.properties) ? actual.properties : undefined;
  if (!props) { out.push({ where, part, field: field || '（整個）', kind: 'type', expected: 'object', actual: actualType }); return; }
  const shape = expected as Record<string, Shape>;
  for (const [name, sub] of Object.entries(shape)) {
    const path = field ? `${field}.${name}` : name;
    if (!(name in props)) { out.push({ where, part, field: path, kind: 'missing', expected: describe(sub) }); continue; }
    compare(doc, sub, resolve(doc, props[name]), where, part, path, out);
  }
  for (const name of Object.keys(props)) {
    if (!(name in shape)) out.push({ where, part, field: field ? `${field}.${name}` : name, kind: 'extra', actual: typeName(resolve(doc, props[name])) });
  }
}

const describe = (s: Shape): string => (typeof s === 'string' ? s : Array.isArray(s) ? 'array' : 'object');

/** 真的程式的 /openapi.json 和 EXPECTED 的差異。允許清單裡沒寫格式的（health、SSE）只看路徑在不在。 */
export function diffOpenApi(doc: unknown): ApiDifference[] {
  const out: ApiDifference[] = [];
  if (!isObject(doc) || !isObject(doc.paths)) return [{ where: '/openapi.json', part: 'path', field: '', kind: 'type', expected: 'OpenAPI', actual: '看不懂' }];
  const paths = doc.paths;
  for (const [method, path] of ALLOWED) {
    if (path === '/openapi.json') continue;
    const where = `${method} ${path}`;
    const item = paths[path];
    const op = isObject(item) ? item[method.toLowerCase()] : undefined;
    if (!isObject(op)) { out.push({ where, part: 'path', field: '', kind: 'missing' }); continue; }
    const expected = EXPECTED[where];
    if (!expected) continue;
    if (expected.request) {
      const body = isObject(op.requestBody) ? resolve(doc, op.requestBody) : undefined;
      const content = body && isObject(body.content) ? body.content['application/json'] : undefined;
      compare(doc, expected.request, isObject(content) ? resolve(doc, content.schema) : undefined, where, 'request', '', out);
    }
    if (expected.response) {
      const responses = isObject(op.responses) ? op.responses : {};
      const ok = resolve(doc, responses['200'] ?? responses['201']);
      const content = ok && isObject(ok.content) ? ok.content['application/json'] : undefined;
      compare(doc, expected.response, isObject(content) ? resolve(doc, content.schema) : undefined, where, 'response', '', out);
    }
  }
  return out;
}

/** 文件裡有、允許清單沒有的路徑的個數（下單、上傳應用程式之類；只印個數與有沒有這幾類，不呼叫）。 */
/** 之後的模組可能用得到、握手時記下有沒有的路徑（只記錄，不加進允許清單；Shioaji Pro 的程式裡看到的）。 */
export const WATCH_PATHS = [
  '/api/v1/data/scanner', '/api/v1/data/index_components', '/api/v1/stream/subscribe/kbars', '/api/v1/data/credit_enquire',
  '/api/v1/data/short_stock_sources', '/api/v1/data/regulatory_punish', '/api/v1/monitor/metrics', '/api/v1/monitor/subscriptions', '/api/v1/watchlist',
] as const;

export function otherPaths(doc: unknown): { count: number; upload: number; order: number; watched: string[] } {
  if (!isObject(doc) || !isObject(doc.paths)) return { count: 0, upload: 0, order: 0, watched: [] };
  const allowed = new Set(ALLOWED.map(([, p]) => p));
  const others = Object.keys(doc.paths).filter((p) => !allowed.has(p));
  return {
    count: others.length, upload: others.filter((p) => /app|upload/i.test(p)).length, order: others.filter((p) => /order/i.test(p)).length,
    watched: WATCH_PATHS.filter((p) => others.includes(p)),
  };
}

/**
 * 一條路徑 200 回應的欄位（名稱與型別，攤平成「a.b[]: 型別」），自選股第 5 段的試讀用：不知道格式的路徑先看它的介面說明。
 * 只回名稱與型別，不回例子與說明文字；最多 60 個欄位、5 層。
 */
export function responseFields(doc: unknown, method: string, path: string): string[] {
  if (!isObject(doc) || !isObject(doc.paths)) return [];
  const item = doc.paths[path];
  const op = isObject(item) ? item[method.toLowerCase()] : undefined;
  if (!isObject(op)) return [];
  const responses = isObject(op.responses) ? op.responses : {};
  const ok = resolve(doc, responses['200'] ?? responses['201']);
  const content = ok && isObject(ok.content) ? ok.content['application/json'] : undefined;
  const out: string[] = [];
  const walk = (schema: Json | undefined, field: string, depth: number) => {
    if (out.length >= 60) return;
    const type = typeName(schema);
    if (type === 'array' && depth < 5) { walk(resolve(doc, schema!.items), `${field}[]`, depth + 1); return; }
    if (schema && isObject(schema.properties) && depth < 5) {
      for (const [name, sub] of Object.entries(schema.properties)) walk(resolve(doc, sub), field ? `${field}.${name}` : name, depth + 1);
      return;
    }
    out.push(`${field || '（整個）'}: ${type}`);
  };
  walk(isObject(content) ? resolve(doc, content.schema) : undefined, '', 0);
  return out;
}

/**
 * 試讀雲端自選股時可以印出來的欄位名稱（自選股第 5 段獨立查核第 2 輪 1）：repo 裡寫死、看過的才印，回應或介面說明裡其他的名稱一律不印、只數個數
 * （回應的鍵可能是群組名稱、代號或帳號；介面說明是外面來的文字）。值一律不印。
 */
export const WATCHLIST_FIELDS: ReadonlySet<string> = new Set([
  'id', 'name', 'title', 'group_id', 'group_name', 'code', 'symbol', 'contracts', 'stocks', 'items', 'symbols', 'codes', 'instruments',
  'created_at', 'updated_at', 'sort', 'order', 'index', 'count', 'type', 'watchlists', 'groups', 'data', 'result',
]);
/** 裝股票的陣列可能叫的名稱：每一組剛好一個、每一個元素都像一檔股票（代號字串，或有 code／symbol 的物件）才數檔數。 */
const ITEM_FIELDS: ReadonlySet<string> = new Set(['contracts', 'stocks', 'items', 'symbols', 'codes', 'instruments']);
/** 回應是物件時，包著群組的那一欄可能叫的名稱。 */
const WRAPPER_FIELDS: ReadonlySet<string> = new Set(['watchlists', 'groups', 'data', 'items', 'result']);
/** 叫不到時可以印的錯誤碼（其他的寫「其他」：錯誤碼的位置可能放了別的文字）。 */
export const PROBE_ERROR_CODES: ReadonlySet<string> = new Set([
  'FORBIDDEN', 'UNAUTHORIZED', 'NOT_FOUND', 'PERMISSION_DENIED', 'TOKEN_EXPIRED', 'INVALID_TOKEN', 'NOT_LOGGED_IN',
  'NOT_SUPPORTED', 'BAD_REQUEST', 'RATE_LIMITED', 'TOO_MANY_REQUESTS', 'INTERNAL_ERROR', 'SERVICE_UNAVAILABLE',
]);

export interface WatchlistShape {
  /** list：回應本身是一串群組；wrapped：物件裡剛好一個認得的陣列欄位包著群組；unknown：看不懂（不給數字）。 */
  shape: 'list' | 'wrapped' | 'unknown';
  /** 看得懂的才有：幾組。 */
  groups?: number;
  /** 每一組都剛好有同一個裝股票的陣列、每一個元素都像一檔股票時才有：合起來幾檔。 */
  items?: number;
  /** WATCHLIST_FIELDS 裡的欄位名稱與型別；其他的只數個數。 */
  topFields: string[];
  groupFields: string[];
  unknownFields: number;
}

const SCHEMA_TYPES: ReadonlySet<string> = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']);

/**
 * 介面說明的欄位（responseFields 的「a.b[]: 型別」）裡可以印的：每一層的名稱都在 WATCHLIST_FIELDS、型別是 JSON 的基本型別才留；
 * 其他的只數個數（介面說明是外面來的文字，不照印）。
 */
export function knownSchema(schema: readonly string[]): { fields: string[]; others: number } {
  const fields: string[] = [];
  for (const line of schema) {
    const at = line.lastIndexOf(': ');
    const path = at < 0 ? '' : line.slice(0, at);
    const type = at < 0 ? '' : line.slice(at + 2);
    // 「[].id」：開頭的 [] 是回應本身是陣列
    const parts = path.split('.').map((p) => p.replace(/(\[\])+$/, '')).filter((p, i) => !(i === 0 && p === ''));
    if (SCHEMA_TYPES.has(type) && parts.every((p) => WATCHLIST_FIELDS.has(p)) && /^[a-z_.[\]]+$/.test(path)) fields.push(line);
  }
  return { fields, others: schema.length - fields.length };
}

/** 像一檔股票的代號：英數開頭、只有英數與 . _ -、最多 20 個字（和伺服器認得的代號一樣）。 */
const CODE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,19}$/;
const isCode = (x: unknown) => typeof x === 'string' && CODE.test(x);
const looksLikeItem = (x: unknown) => isCode(x) || (isObject(x) && (isCode(x.code) || isCode(x.symbol)));

/**
 * 永豐 App 的雲端自選股（GET /api/v1/watchlist）的回應：格式還沒核對過，看得懂才數幾組、幾檔（自選股第 5 段）。
 * 只回 WATCHLIST_FIELDS 裡的欄位名稱；其他的鍵只數個數，值一律不回。
 */
export function inspectWatchlists(value: unknown): WatchlistShape {
  let unknownFields = 0;
  const named = (obj: Record<string, unknown>) => {
    const out: string[] = [];
    for (const [k, v] of Object.entries(obj)) {
      if (WATCHLIST_FIELDS.has(k)) out.push(`${k}: ${Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v}`);
      else unknownFields++;
    }
    return out;
  };
  const topFields = isObject(value) ? named(value).sort() : [];
  let list: unknown[] | undefined;
  let shape: WatchlistShape['shape'] = 'unknown';
  if (Array.isArray(value)) { list = value; shape = 'list'; } else if (isObject(value)) {
    const arrays = Object.entries(value).filter(([, v]) => Array.isArray(v));
    if (arrays.length === 1 && WRAPPER_FIELDS.has(arrays[0]![0])) { list = arrays[0]![1] as unknown[]; shape = 'wrapped'; }
  }
  // 看不懂的不印任何鍵名（就算剛好和清單裡的一樣，也可能是拿群組名稱當鍵），只數個數（獨立查核第 3 輪 1）
  if (!list || !list.every(isObject)) return { shape: 'unknown', topFields: [], groupFields: [], unknownFields: isObject(value) ? Object.keys(value).length : 0 };
  const fields = new Set<string>();
  let itemField: string | undefined | null;
  let items = 0;
  for (const group of list as Record<string, unknown>[]) {
    for (const f of named(group)) fields.add(f);
    // 每一組的陣列只能有一個，而且是認得的名稱、元素都像股票；不然看不出哪一欄是股票
    const arrays = Object.entries(group).filter(([, v]) => Array.isArray(v));
    const only = arrays.length === 1 ? arrays[0]! : undefined;
    if (!only || !ITEM_FIELDS.has(only[0]) || !(only[1] as unknown[]).every(looksLikeItem) || (itemField !== undefined && itemField !== only[0])) { itemField = null; continue; }
    if (itemField === null) continue;
    itemField = only[0];
    items += (only[1] as unknown[]).length;
  }
  return { shape, groups: list.length, ...(itemField ? { items } : list.length === 0 ? { items: 0 } : {}), topFields, groupFields: [...fields].sort(), unknownFields };
}
