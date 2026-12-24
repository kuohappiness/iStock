// 美股的試讀（docs/backlog.md〈待處理〉「接上美股行情」）：來源收不收得到美股，標普 500 用哪一檔 ETF 看。只讀、只數數：
// - 商品檔：美國證券的清單有幾筆、各交易所幾筆；標普 500 的 ETF（SPY、VOO、IVV、SPYM）與對照的 NVDA 在不在、掛在哪個交易所。
//   官方文件的訂閱只列 NASDAQ、NYSE、BATS、TXSE，這幾檔 ETF 掛在 NYSE Arca，清單怎麼寫要看過才知道。
// - 商品資料：要看的那一檔的種類（ETF）、交易所的市場代碼、昨收有沒有值與欄位名稱。
// - 歷史 1 分 K：最近 7 天只查正規盤、再查全部時段；往前 30 天到 7 年各查一小段全部時段。只回根數、時間與各時段幾根。
// - 快照：回不回、欄位名稱、哪些欄位不是 0。
// - 推播：訂那一檔的成交與最佳買賣價、NVDA 的成交 seconds 秒，時間到退訂。數每種事件幾個、多大、各時段幾個、幾筆會更新正規盤的價、
//   幾筆零股、離現在幾秒（是不是即時）、價格最多幾位小數。NVDA 是對照：它收得到、ETF 收不到，才知道是那一檔的問題。
// 價格、量一律不回，也不寫進 log；名稱、錯誤、分頁、K 棒與推播的數法在 probe-kit.ts。
import type { ShioajiClient } from '@istock/adapter-sinopac';
import { addDays } from '@istock/model';
import type { Micros, TradingDay } from '@istock/model';
import { DEPTH_DAYS, probeSnapshot } from './index-probe.ts';
import type { SnapshotProbe } from './index-probe.ts';
import { errorOf, fieldsOf, nonZero, pageContracts, probeBarsOf, probeQuotes } from './probe-kit.ts';
import type { BarsSummary, Got, PagesSummary, ProbeError, SseEvent, StreamSummary } from './probe-kit.ts';

/** 推播看幾秒的上限（管理指令 admin-cli.ts 也照這個數字擋）。 */
export const US_PROBE_MAX_SECONDS = 300;
/** 跟著標普 500 的 ETF，照優先順序：清單裡第一個找到的拿來試。 */
export const SP500_ETFS = ['SPY', 'VOO', 'IVV', 'SPYM'] as const;
/** 對照：官方文件訂閱範例用的那一檔。 */
const CONTROL = 'NVDA';
const WANTED: ReadonlySet<string> = new Set([...SP500_ETFS, CONTROL]);
/** 清單裡沒有（或清單太長沒查完）時，拿商品資料照這個順序一個一個交易所試；都查不到就用第一個。 */
const FALLBACK_EXCHANGES = { etf: ['ARCA', 'NYSE', 'NASDAQ', 'BATS'], control: ['NASDAQ'] } as const;
/** 交易所的寫法：文件只列四個，實際可能有別的（例如 ARCA），所以照樣子過濾、不比對清單；不像的寫 other。 */
const EXCHANGE = /^[A-Z]{2,8}$/;
const MAX_EXCHANGES = 12;
const KIND = { security_type: 'STK', region: 'US' } as const;

export const US_SESSIONS = ['PreMarket', 'Regular', 'AfterHours', 'Overnight'] as const;
export type UsSessionLabel = typeof US_SESSIONS[number] | 'other';
/** 時段：推播寫名稱，歷史 K 寫 1～4（shioaji 1.8.0 的 UsTradingSession）；其他的寫 other。 */
export const sessionLabel = (v: unknown): UsSessionLabel => US_SESSIONS.find((name, i) => v === name || v === i + 1) ?? 'other';

const EASTERN_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
/** 現在屬於美股的哪個交易日：美東 20:00 換日（夜盤算隔天的）；週末與休市日照日曆給，查歷史 K 的結束日用。 */
export const usTradeDay = (now: Micros): TradingDay => EASTERN_DAY.format(new Date(now / 1000 + 4 * 3_600_000));

export interface UsContracts extends PagesSummary {
  /** 各交易所幾筆（最多 12 種，其他的與不像交易所的算 other）。 */
  byExchange: Record<string, number>;
  /** 要找的幾檔（SP500_ETFS 與 NVDA）裡，在清單的那幾檔各掛在哪個交易所。 */
  found: Record<string, string>;
}

export async function probeUsContracts(client: Pick<ShioajiClient, 'get'>): Promise<UsContracts> {
  const byExchange = new Map<string, number>();
  const found: Record<string, string> = {};
  const pages = await pageContracts(client, KIND.security_type, (c) => {
    const row = c as { code?: unknown; exchange?: unknown } | null;
    const raw = typeof row?.exchange === 'string' && EXCHANGE.test(row.exchange) ? row.exchange : 'other';
    const exchange = byExchange.has(raw) || byExchange.size < MAX_EXCHANGES ? raw : 'other';
    byExchange.set(exchange, (byExchange.get(exchange) ?? 0) + 1);
    // 同一個代號出現好幾次時，看得懂的交易所優先
    if (typeof row?.code === 'string' && WANTED.has(row.code) && (found[row.code] ?? 'other') === 'other') found[row.code] = raw;
  }, KIND.region);
  return { ...pages, byExchange: Object.fromEntries(byExchange), found };
}

/** 要試的一檔；fromList 是 false：清單裡沒有（或交易所看不懂），交易所是照預設的順序試出來的。 */
export interface UsTarget { code: string; exchange: string; fromList: boolean }
export function targetsOf({ found }: Pick<UsContracts, 'found'>): { etf: UsTarget; control: UsTarget } {
  const pick = (code: string, fallback: string): UsTarget => {
    const exchange = found[code];
    return exchange === undefined || exchange === 'other' ? { code, exchange: fallback, fromList: false } : { code, exchange, fromList: true };
  };
  const etf = SP500_ETFS.find((code) => found[code] !== undefined && found[code] !== 'other') ?? SP500_ETFS[0];
  return { etf: pick(etf, FALLBACK_EXCHANGES.etf[0]), control: pick(CONTROL, FALLBACK_EXCHANGES.control[0]) };
}

export interface UsInfo {
  ok: boolean; error?: ProbeError;
  /** 商品種類（ETF、CS…）與交易所的市場代碼（ARCX、XNAS…）；不像的不回。 */
  instrumentType?: string; mic?: string;
  /** 昨收有沒有不是 0 的值（數字或數字的文字都算；值不回）。 */
  hasReference: boolean;
  fields: string[]; others: number;
}

export async function probeUsInfo(client: Pick<ShioajiClient, 'get'>, target: UsTarget): Promise<UsInfo> {
  const got = await client.get<unknown>(`/api/v1/data/contracts/${target.code}/info`, { ...KIND, exchange: target.exchange }) as Got<unknown>;
  if (!got.ok) return { ok: false, error: errorOf(got.error), hasReference: false, fields: [], others: 0 };
  const value = (got.value && typeof got.value === 'object' && !Array.isArray(got.value) ? got.value : {}) as Record<string, unknown>;
  const { instrument_type: type, exchange_mic: mic, reference } = value;
  return {
    ok: true,
    ...(typeof type === 'string' && /^[A-Z]{1,6}$/.test(type) ? { instrumentType: type } : {}),
    ...(typeof mic === 'string' && /^[A-Z]{4}$/.test(mic) ? { mic } : {}),
    hasReference: nonZero(reference),
    ...fieldsOf(got.value),
  };
}

/** 清單裡沒有的，照順序換交易所查商品資料，第一個查得到的就用它；都查不到回第一個的結果。 */
async function resolveTarget(client: Pick<ShioajiClient, 'get'>, target: UsTarget, exchanges: readonly string[]): Promise<{ target: UsTarget; info: UsInfo }> {
  const first = await probeUsInfo(client, target);
  if (first.ok || target.fromList) return { target, info: first };
  for (const exchange of exchanges.slice(1)) {
    const info = await probeUsInfo(client, { ...target, exchange });
    if (info.ok) return { target: { ...target, exchange }, info };
  }
  return { target, info: first };
}

/** 往前查的一小段：根數只算範圍裡看得懂的，其他的數在 outside。 */
export interface UsDepth { daysAgo: number; start: string; end: string; ok: boolean; error?: ProbeError; count: number; outside: number; sessions: Record<string, number> }
/** 每一小段幾天（跨得過連假）。 */
const DEPTH_WINDOW = 7;

/** count 只算範圍裡看得懂的；來源回了幾根寫在 returned。 */
export type UsBars = BarsSummary & { returned: number };
async function usBars(client: Pick<ShioajiClient, 'post'>, target: UsTarget, start: string, end: string, sessions?: readonly string[]): Promise<UsBars> {
  // 時間是 UTC：美東的一個交易日到 UTC 的隔天凌晨，所以結束日的隔天也算在範圍裡
  const bars = await probeBarsOf(client, { code: target.code, exchange: target.exchange, ...KIND }, start, end, true, {
    ...(sessions ? { extra: { sessions } } : {}),
    labelOf: (reply, i) => sessionLabel(Array.isArray(reply.Session) ? reply.Session[i] : undefined),
  });
  return { ...bars, count: bars.count - bars.unparsed - bars.outOfRange.before - bars.outOfRange.after, returned: bars.count };
}

export async function probeUsDepth(client: Pick<ShioajiClient, 'post'>, target: UsTarget, today: string): Promise<UsDepth[]> {
  const out: UsDepth[] = [];
  for (const daysAgo of DEPTH_DAYS) {
    const start = addDays(today, -daysAgo);
    const end = addDays(start, DEPTH_WINDOW - 1);
    const bars = await usBars(client, target, start, end, US_SESSIONS);
    out.push({ daysAgo, start, end, ok: bars.ok, ...(bars.error ? { error: bars.error } : {}), count: bars.count, outside: bars.returned - bars.count, sessions: bars.labels ?? {} });
  }
  return out;
}

/** 一檔一種事件的事實：都是個數、大小、秒數，沒有價格與量。 */
export interface UsEventFacts {
  count: number;
  /** 事件內容合起來幾個字（估流量用）。 */
  chars: number;
  sessions: Record<string, number>;
  /** 會更新正規盤最新價的、零股的各幾筆（只有成交有）。 */
  updatesLast: number;
  oddLot: number;
  /** 收到的時候離交易所的時間幾秒（中位數、最大）；看不懂時間的不算，一筆都沒有就是 null。 */
  lagSeconds: { median: number; max: number } | null;
  /** 成交價最多幾位小數。 */
  priceDecimals: number;
}
/** 每種事件最多留幾筆延遲（只在記憶體，算中位數用）。 */
const MAX_LAGS = 5_000;
/** 帶時區的 ISO 時間；其他文字不收（Date.parse 會把 "738.12" 當成年份）。 */
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
/** 交易所的時間：epoch 微秒的數字（文件的範例），或帶時區的 ISO 文字；換成毫秒。 */
const exchangeMs = (v: unknown): number | undefined => {
  if (typeof v === 'number') return v > 1e15 && v < 1e16 ? v / 1000 : undefined;
  const ms = typeof v === 'string' && ISO.test(v) ? Date.parse(v) : NaN;
  return Number.isNaN(ms) ? undefined : ms;
};

/** 試讀期間收到的美股推播：只看 codes 裡的那幾檔。 */
export function createUsFacts(codes: ReadonlySet<string>, now: () => Micros) {
  const seen = new Map<string, Omit<UsEventFacts, 'lagSeconds'> & { lags: number[]; maxLag: number }>();
  return {
    add(event: SseEvent) {
      if (event.event !== 'tick_stk_us' && event.event !== 'bidask_stk_us') return;
      const v = JSON.parse(event.data) as Record<string, unknown> | null;
      if (typeof v?.code !== 'string' || !codes.has(v.code)) return;
      const key = `${v.code}.${event.event}`;
      const f = seen.get(key) ?? seen.set(key, { count: 0, chars: 0, sessions: {}, updatesLast: 0, oddLot: 0, priceDecimals: 0, lags: [], maxLag: -Infinity }).get(key)!;
      f.count++;
      f.chars += event.data.length;
      const session = sessionLabel(v.session);
      f.sessions[session] = (f.sessions[session] ?? 0) + 1;
      if (v.updates_last === true) f.updatesLast++;
      if (v.odd_lot === true) f.oddLot++;
      const decimals = typeof v.price === 'string' ? /^\d+\.(\d{1,12})$/.exec(v.price)?.[1]?.length ?? 0 : 0;
      f.priceDecimals = Math.max(f.priceDecimals, decimals);
      const ms = exchangeMs(v.exchange_datetime) ?? exchangeMs(v.datetime);
      if (ms === undefined) return;
      const lag = now() / 1000 - ms;
      f.maxLag = Math.max(f.maxLag, lag);
      if (f.lags.length < MAX_LAGS) f.lags.push(lag);
    },
    result(): Record<string, UsEventFacts> {
      const seconds = (ms: number) => Math.round(ms / 100) / 10;
      return Object.fromEntries([...seen].map(([key, { lags, maxLag, ...f }]) => {
        const sorted = [...lags].sort((a, b) => a - b);
        return [key, { ...f, sessions: { ...f.sessions }, lagSeconds: sorted.length ? { median: seconds(sorted[Math.floor(sorted.length / 2)]!), max: seconds(maxLag) } : null }];
      }));
    },
  };
}

export interface UsProbe {
  /** 查歷史 K 用的交易日（美東）。 */
  today: string;
  contracts: UsContracts;
  targets: { etf: UsTarget; control: UsTarget };
  info: Record<string, UsInfo>;
  /** 最近 7 天：regular 不帶時段（預設只有正規盤）、all 帶全部時段；labels 是各時段幾根，byHour 是回覆裡寫的小時（UTC）。 */
  bars: { regular: UsBars; all: UsBars };
  depth: UsDepth[];
  snapshot: SnapshotProbe;
  /** 推播的摘要；事件的代號寫法和我們以為的不一樣時（matched 是 0），看 fields 才知道有哪些欄位。 */
  stream: StreamSummary;
  /** 鍵是「代號.事件」。 */
  facts: Record<string, UsEventFacts>;
}

/** 整個試讀，照檔頭的順序。skip 在要訂之前才問（前面的查詢要一段時間）：回了原因就不訂。 */
export async function probeUs(
  client: Pick<ShioajiClient, 'get' | 'post'>, tap: (listener: ((event: SseEvent) => void) | undefined) => void,
  now: () => Micros, seconds: number, sleep: (ms: number) => Promise<void>, skip: () => string | undefined = () => undefined,
): Promise<UsProbe> {
  const today = usTradeDay(now());
  const contracts = await probeUsContracts(client);
  const listed = targetsOf(contracts);
  const { target: etf, info: etfInfo } = await resolveTarget(client, listed.etf, FALLBACK_EXCHANGES.etf);
  const { target: control, info: controlInfo } = await resolveTarget(client, listed.control, FALLBACK_EXCHANGES.control);
  const info = { [etf.code]: etfInfo, [control.code]: controlInfo };
  const start = addDays(today, -7);
  const bars = { regular: await usBars(client, etf, start, today), all: await usBars(client, etf, start, today, US_SESSIONS) };
  const depth = await probeUsDepth(client, etf, today);
  const snapshot = await probeSnapshot(client, etf.code, etf.exchange, KIND);
  const sub = (t: UsTarget, quote: 'Tick' | 'BidAsk') => ({ label: `${t.code}.${quote}`, body: { security_type: KIND.security_type, exchange: t.exchange, code: t.code, quote_type: quote } });
  const watched = new Map([etf, control].map((t) => [t.code, t.code]));
  const facts = createUsFacts(new Set(watched.keys()), now);
  // 看不懂的事件只是少數一筆，不擋摘要那一份
  const both: typeof tap = (listener) => tap(listener && ((event) => { listener(event); facts.add(event); }));
  const stream = await probeQuotes(client, both, [sub(etf, 'Tick'), sub(etf, 'BidAsk'), sub(control, 'Tick')], watched, seconds, sleep, skip());
  return { today, contracts, targets: { etf, control }, info, bars, depth, snapshot, stream, facts: facts.result() };
}
