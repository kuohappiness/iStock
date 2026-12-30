// 美股（docs/tasks/us-stocks.md 第 2 段、D-020）：`shioaji` 的美股格式、換算，與查詢。訂閱、重送、狀態在 adapter.ts，這裡只給它要送的內容。
// 伺服器有開美股市場（SinopacAdapterOptions.us）才會建；沒開的話轉接器完全不碰美股。
//
// 格式照官方文件（github.com/Sinotrade/Shioaji 的 plugins/shioaji/skills/shioaji/references，2026-12-10 的 da939949；1.8.1）與 us-probe 試讀的結果；
// 標「待核對」的在使用者的電腦上用 us-check 對過才算。
// - 代號照原樣（BRK.A、ABR-D）；帶 + 的（AAC+ 這種權證）不合商品代碼的規則，不收。交易所只有 NASDAQ、NYSE（含 Arca、American）、BATS、TXSE（CONTRACT_FIELDS.md〈Exchanges〉）。
// - 時間都是 UTC：推播的 exchange_datetime 是 epoch 微秒或 ISO 文字，快照的 ts 是奈秒，歷史 K 的 datetime 是沒有時區的 UTC 文字、標在 K 棒結束。
// - 量是股，不用乘。成交訂 `Tick`（精簡版）：零股不送，累計量照樣含（STREAMING.md〈US Quotes〉）。
// - 哪些成交算價格見 countsAsPrice。
// - 交易日照市場規則（美東 21:00 起算隔天的）；來源自己在美東 20:00 以後換日（2026-12-30 看到 20:01 還沒換、21:06 已經換好），20:00～21:00 沒有盤。
// - 參考價是前一個交易日的正規盤收盤。來源的 reference 屬於 reference_date 的下一個交易日，而且已經扣掉配息；我們的漲跌要和收盤比（D-020 第 4 點），
//   所以和快照推出來的前收差不多（SPLIT_RATIO 以內）就用前收，差很多的是分割，用來源的。
//   商品檔每天台北 17:30 左右才換（夜盤 10:00 就開了）：還沒換時先給快照推出來的前收（early），核心先用、之後再問。
import { addDays, kindRules, MICROS_PER_MINUTE } from '@istock/sdk';
import type { AdapterDetails, AdapterError, AdapterResult, Bar, Book, BookLevel, CatalogEntry, DetailRequest, HistoryBarRequest, Instrument, InstrumentDay, InstrumentId, MarketDays, Micros, Snapshot, Trade, TradingDay } from '@istock/sdk';
import type { ClientResult, ShioajiClient } from './client.ts';
import { contractText, SOURCE, toBars, US_CODE, wirePrice } from './wire.ts';
import type { Warning, WireKBars } from './wire.ts';

export const SSE_US_TICK = 'tick_stk_us';
export const SSE_US_BIDASK = 'bidask_stk_us';
export const US_VENUE = 'US';
/** 一檔美股在來源那邊怎麼叫。 */
export interface UsEntry { us: true; instrument: InstrumentId; securityType: 'STK'; exchange: string; code: string }

/**
 * 💡 有開美股時，推播讀完一段停多久再讀（client.ts 的 batchMs）：熱門的十檔一秒約 500 筆成交加一檔 130 筆買賣價，一筆叫醒一次要用一個核心的約 13%，
 * 停 50 毫秒約 4%（結果檔〈第 2 段〉）。價格最多晚這麼久。
 */
export const US_BATCH_MS = 50;

/** 商品清單一頁幾筆、最多幾頁；商品資料同時查幾檔。 */
const PAGE = 500;
const MAX_PAGES = 100;
const INFO_CONCURRENCY = 8;
/** 💡 商品資料暫時查不到（不是「沒有這一檔」）幾次就不再往下查。 */
const INFO_FAILURES_MAX = 3;
const SNAPSHOT_MAX = 500;
const KBARS_MAX_DAYS = 30;
/** 💡 來源的參考價和前收差多少以內當成配息（用前收），再多當成分割（用來源的）。 */
export const SPLIT_RATIO = 0.15;
/** 💡 時間比現在晚多少以內照收（電腦的時鐘慢幾分鐘時還收得到）；再多就是來源的時間寫錯。 */
const AHEAD_MICROS = 10 * 60_000_000;
const EXCHANGE = /^[A-Z]{2,8}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const REGION = 'US';

/** 時段的名稱（推播與快照）→ 市場規則的時段（modules/market-us）；Unknown 與不認得的照時間判斷。 */
const SESSIONS: Readonly<Record<string, string>> = { PreMarket: 'pre', Regular: 'regular', AfterHours: 'post', Overnight: 'overnight' };
const ALL_SESSIONS = Object.keys(SESSIONS);
const SESSION_IDS = Object.values(SESSIONS);

/**
 * 同一分鐘來源給兩根時，留時段和我們算的一樣的那一根：正規盤的第一分鐘來源會另外給一根標盤前的（晚報的盤前成交），
 * 開始的時間一樣，存起來會互相蓋掉。分不出來的都留著。歷史 K 的時段寫 1～4。
 */
function withoutTwins(k: WireKBars & { Session?: unknown }, days: MarketDays): WireKBars {
  const labels = Array.isArray(k.Session) ? (k.Session as unknown[]) : [];
  const fits = k.datetime.map((text, i) => {
    const end = usTime(text);
    const label = labels[i];
    const id = typeof label === 'number' ? SESSION_IDS[label - 1] : typeof label === 'string' ? SESSIONS[label] : undefined;
    return id !== undefined && end !== undefined && days.at(end - MICROS_PER_MINUTE)?.id === id;
  });
  const fitted = new Set(k.datetime.filter((_, i) => fits[i]));
  const keep = <T>(column: T[]) => column.filter((_, i) => fits[i] || !fitted.has(k.datetime[i]!));
  return { datetime: keep(k.datetime), Open: keep(k.Open), High: keep(k.High), Low: keep(k.Low), Close: keep(k.Close), Volume: keep(k.Volume), Amount: keep(k.Amount) };
}

/** 推播的成交：只列轉接器讀的欄位。價格與金額是文字，沒有的是 null。 */
export interface WireUsTick {
  code: string; exchange_datetime: number | string; price: string | null; volume: number; total_volume?: number | null; total_amount?: string | number | null;
  tick_type?: number | null; odd_lot?: boolean; updates_last?: boolean; trade_cond?: number | null; ext_trade_cond?: number | null; session?: string;
}
export interface WireUsBidAsk {
  code: string; exchange_datetime: number | string; bid_price: (string | null)[]; bid_volume: (number | null)[]; ask_price: (string | null)[]; ask_volume: (number | null)[];
}
export interface WireUsSnapshot {
  region?: string; security_type?: string; ts: number; trade_date?: string; session?: string; code: string;
  open: number; high: number; low: number; close: number; change_price: number; total_volume: number; total_amount: number;
  buy_price?: number | null; buy_volume?: number | null; sell_price?: number | null; sell_volume?: number | null; ext_close?: number | null;
}
export interface WireUsInfo {
  code: string; exchange: string; name?: string | null; short_name?: string | null; instrument_type?: string | null;
  reference?: number | null; reference_date?: string | null; trading_suspended?: boolean | null;
}

const ISO = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})?$/;
/** UTC 的時間 → epoch 微秒：微秒的數字，或 ISO 文字（沒寫時區的當成 UTC）。 */
export function usTime(value: unknown): Micros | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 1e15 && value < 1e16 ? value : undefined;
  const m = typeof value === 'string' ? ISO.exec(value) : null;
  if (!m) return undefined;
  const ms = Date.parse(`${m[1]}T${m[2]}${m[4] ?? 'Z'}`);
  return Number.isNaN(ms) ? undefined : ms * 1000 + Number((m[3] ?? '').padEnd(6, '0').slice(0, 6));
}

const RULE = 'us-stock';
const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
/** 金額（元；文字或數字）；沒有、0、看不懂的是 undefined。 */
const dollars = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
};

/**
 * 成交條件 trade_cond（STREAMING.md〈Condition codes〉）裡會更新最新價的那幾個，加上盤外的 20（盤外成交）、21（盤外的晚報）。
 * 其餘的：只更新高低的 7、16、26、52，零股的 9、27、28，正規盤的晚報 12（收盤後 90 秒內才算，那幾筆來源會標更新），都不算的 3、8、18、22、23、55，與文件說「不認得、不更新」的，都不算價格。
 */
const PRICE_CONDITIONS: ReadonlySet<number> = new Set([0, 1, 2, 4, 5, 6, 11, 15, 19, 20, 21, 24, 25, 49, 53, 54]);
/** ext_trade_cond 是四層、每層兩位數（同一節〈ext_trade_cond〉）：第 4 層的這幾個是零股（9、27）或不是當下的市價，第 2 層的 52、55 也不是。 */
const NOT_CURRENT_LAYER4: ReadonlySet<number> = new Set([8, 9, 13, 16, 17, 22, 23, 27]);
const NOT_CURRENT_LAYER2: ReadonlySet<number> = new Set([52, 55]);

/**
 * 這一筆成交算不算價格。正規盤：來源說會更新最新價的（updates_last）才算；前一個交易日的晚報一律標不更新，也擋在這裡。
 * 盤外：每一筆都標「不更新」（那個欄位說的是正規盤的價），改看零股與成交條件。來源標 Regular 的一律照正規盤：收盤很久才補報的，時間落在盤後也不算。
 */
export function countsAsPrice(t: WireUsTick, extended: boolean): boolean {
  if (t.odd_lot === true) return false;
  if (!extended) return t.updates_last === true;
  const layers = t.ext_trade_cond ?? 0;
  return PRICE_CONDITIONS.has(t.trade_cond ?? 0) && !NOT_CURRENT_LAYER4.has(layers % 100) && !NOT_CURRENT_LAYER2.has(Math.floor(layers / 10_000) % 100);
}

/** 推播的一筆成交；不算價格、時間不對、不在任何一段裡的（例如隔天休市的那一晚）是 undefined，原因記在 warnings。 */
export function toUsTrade(t: WireUsTick, id: InstrumentId, days: MarketDays, now: Micros, warnings: Warning[]): Trade | undefined {
  const drop = (code: string) => { warnings.push({ code, message: '' }); return undefined; };
  const ts = usTime(t.exchange_datetime);
  if (ts === undefined) return drop('us.time-invalid');
  if (ts > now + AHEAD_MICROS) return drop('us.time-ahead');
  const marketSession = SESSIONS[t.session ?? ''];
  const session = days.place({ ts, ...(marketSession ? { marketSession } : {}) });
  if (!session || !days.isOpen(session.tradingDay)) return drop('us.off-session');
  if (!countsAsPrice(t, session.extended === true && marketSession !== 'regular')) return drop('us.not-price');
  const price = wirePrice(t.price ?? undefined, RULE, warnings);
  if (price === undefined) return drop('us.no-price');
  const trade: Trade = { type: 'trade', v: 0, source: SOURCE, ts, instrument: id, price, size: count(t.volume) ?? 0, side: t.tick_type === 1 ? 'buy' : t.tick_type === 2 ? 'sell' : 'unknown' };
  if (marketSession) trade.marketSession = marketSession;
  const volume = count(t.total_volume);
  if (volume) trade.cumVolume = volume;
  const turnover = dollars(t.total_amount);
  if (turnover !== undefined) trade.cumTurnover = turnover;
  return trade;
}

/** 推播的最佳一檔；價格是 0 的那一邊沒有掛單。 */
export function toUsBook(b: WireUsBidAsk, id: InstrumentId, now: Micros, warnings: Warning[]): Book | undefined {
  const ts = usTime(b.exchange_datetime);
  if (ts === undefined || ts > now + AHEAD_MICROS) { warnings.push({ code: ts === undefined ? 'us.time-invalid' : 'us.time-ahead', message: '' }); return undefined; }
  const side = (prices: WireUsBidAsk['bid_price'], sizes: WireUsBidAsk['bid_volume']): BookLevel[] => {
    const price = wirePrice(prices?.[0] ?? undefined, RULE, warnings);
    const size = count(sizes?.[0]);
    return price === undefined || !size ? [] : [{ price, size }];
  };
  return { type: 'book', v: 0, source: SOURCE, ts, instrument: id, bids: side(b.bid_price, b.bid_volume), asks: side(b.ask_price, b.ask_volume) };
}

/** 一份快照看得出來的：哪個交易日的、那一天還沒有成交（idle）、在正規盤之前還是之後、前一個交易日的收盤、正規盤的最新價（還沒開盤是 undefined）。 */
interface UsRow { ts: Micros; tradingDay: TradingDay; idle: boolean; before: boolean; post: boolean; previousClose: number | undefined; regularLast: number | undefined }
/**
 * 盤前與夜盤：開高低是 0、close 是前一天的收盤（MARKET_DATA.md〈US Snapshots〉）。正規盤開了之後 close 是今天的，前收是 close 減漲跌。
 * 開高低是 0、寫的交易日又比資料時間的晚：來源已經換日（我們是美東 21:00），或那一天還沒有成交，時間才停在前一天的；
 * 照它寫的那一天算，close 是前收。照時間算的話，剛收的盤會被當成今天的前收。
 * 隔天休市的那一晚（來源可能照樣有夜盤）不屬於我們的任何一天：不用，不能當成前一個交易日的（會蓋掉那一天的收盤）。
 */
export function readUsRow(s: WireUsSnapshot, days: MarketDays, warnings: Warning[]): UsRow | undefined {
  const drop = (code: string) => { warnings.push({ code, message: '' }); return undefined; };
  const ts = typeof s.ts === 'number' && s.ts > 1e18 && s.ts < 1e19 ? Math.floor(s.ts / 1000) : undefined;
  if (ts === undefined) return drop('us.time-invalid');
  const label = SESSIONS[s.session ?? ''];
  const at = days.place({ ts, ...(label ? { marketSession: label } : {}) });
  const written = typeof s.trade_date === 'string' && DAY.test(s.trade_date) ? s.trade_date : undefined;
  const opened = s.open > 0;
  const ahead = at !== undefined && written !== undefined && written > at.tradingDay && !opened;
  // 兩段中間（盤後收了、夜盤還沒開）也照它寫的交易日。
  const tradingDay = at && !ahead ? at.tradingDay : ahead || label !== 'overnight' ? written : undefined;
  if (tradingDay === undefined || !days.isOpen(tradingDay)) return drop('us.snapshot-off-session');
  const close = wirePrice(s.close, RULE, warnings);
  const id = at?.id ?? label;
  const before = id === 'pre' || id === 'overnight' || !opened;
  const previousClose = before ? close : Number.isFinite(s.change_price) ? wirePrice(Math.round((s.close - s.change_price) * 10_000) / 10_000, RULE, warnings) : undefined;
  return { ts, tradingDay, idle: ts < days.startsAt(tradingDay), before, post: id === 'post', previousClose, regularLast: before ? undefined : close };
}

/** 換成快照。reference 是已經知道的那一天的參考價（商品資料給的，分割那天和 close 減漲跌不一樣）。 */
export function toUsSnapshot(s: WireUsSnapshot, id: InstrumentId, days: MarketDays, reference: { tradingDay: TradingDay; price: number } | undefined, warnings: Warning[]): Snapshot | undefined {
  const row = readUsRow(s, days, warnings);
  if (!row) return undefined;
  const referencePrice = reference?.tradingDay === row.tradingDay ? reference.price : row.previousClose;
  if (referencePrice === undefined) { warnings.push({ code: 'us.snapshot-no-reference', message: '' }); return undefined; }
  const price = (v: number | null | undefined) => wirePrice(v ?? undefined, RULE, warnings);
  const snap: Snapshot = { type: 'snapshot', v: 0, source: SOURCE, ts: row.ts, instrument: id, tradingDay: row.tradingDay, referencePrice, volume: row.idle ? 0 : count(s.total_volume) ?? 0 };
  // 那一天還沒有成交：量、盤外的價、買賣價都是前一天的，只送參考價（不能整份不送：核心會當成來源沒回）。
  if (row.idle) return snap;
  const set = (field: 'last' | 'open' | 'high' | 'low' | 'bidPrice' | 'askPrice' | 'regularLast', value: number | undefined) => { if (value !== undefined) snap[field] = value; };
  set('last', (row.before || row.post ? price(s.ext_close) : undefined) ?? row.regularLast);
  if (!row.before) { set('open', price(s.open)); set('high', price(s.high)); set('low', price(s.low)); }
  set('regularLast', row.regularLast);
  set('bidPrice', price(s.buy_price));
  set('askPrice', price(s.sell_price));
  if (snap.bidPrice !== undefined) snap.bidSize = count(s.buy_volume) ?? 0;
  if (snap.askPrice !== undefined) snap.askSize = count(s.sell_volume) ?? 0;
  const turnover = dollars(s.total_amount);
  if (turnover !== undefined) snap.turnover = turnover;
  return snap;
}

export function toUsInstrument(info: WireUsInfo, id: InstrumentId, ts: Micros, warnings: Warning[]): Instrument {
  const kind = info.instrument_type === 'ETF' ? 'etf' : 'stock';
  const { lotSize, tickRule } = kindRules(US_VENUE, kind)!;
  // 畫面的主要名稱（D-020 第 6 點）：英文短名放得下比較多；短名沒有、或寫的就是代號，用全名。
  const short = contractText(info.short_name, '名稱', warnings);
  const name = (short === info.code ? undefined : short) ?? contractText(info.name, '名稱', warnings) ?? info.code;
  return { type: 'instrument', v: 0, source: SOURCE, ts, instrument: id, symbol: info.code, venue: US_VENUE, name, kind, currency: 'USD', priceDecimals: 4, lotSize, tickRule };
}

/** 今天的參考價（見檔頭）：final 是商品資料已經換成今天的；不是的話是先用的前收。 */
export function usReference(info: WireUsInfo, row: UsRow | undefined, days: MarketDays, today: TradingDay): { price: number; final: boolean } | undefined {
  // 快照是今天的，前收照它推；是之前的，它的收盤就是前收。
  const close = row === undefined || row.tradingDay > today ? undefined : row.tradingDay === today ? row.previousClose : row.regularLast ?? row.previousClose;
  const day = info.reference_date ?? '';
  const final = DAY.test(day) && days.next(day) === today;
  const listed = final ? wirePrice(info.reference ?? undefined, RULE, []) : undefined;
  const price = listed === undefined || (close !== undefined && Math.abs(listed - close) <= close * SPLIT_RATIO) ? close : listed;
  return price === undefined ? undefined : { price, final };
}

export interface UsMarketOptions {
  client: ShioajiClient;
  days: MarketDays;
  now(): Micros;
  note(warnings: Warning[]): void;
  /** HTTP 的錯誤換成轉接器的錯誤（adapter.ts）。 */
  failure<T>(result: Extract<ClientResult<T>, { ok: false }>): { ok: false; error: AdapterError };
}
export type UsMarket = ReturnType<typeof createUsMarket>;

export function createUsMarket({ client, days, now, note, failure }: UsMarketOptions) {
  /** 查過商品資料的那幾檔：標準代號、來源的代號 → 這一檔；同一檔換了交易所就改在原來那一個上（訂閱記著它）。 */
  const byId = new Map<InstrumentId, UsEntry>();
  const byCode = new Map<string, UsEntry>();
  const references = new Map<InstrumentId, { tradingDay: TradingDay; price: number }>();
  const fail = (code: AdapterError['code'], message: string) => ({ ok: false as const, error: { code, message } });
  const codeOf = (id: InstrumentId) => id.slice(id.indexOf(':') + 1);

  let running = 0;
  const waiting: (() => void)[] = [];
  /** 同時最多查幾檔，不分是誰要的。 */
  const limited = async <T>(run: () => Promise<T>): Promise<T> => {
    if (running < INFO_CONCURRENCY) running++; else await new Promise<void>((resolve) => waiting.push(resolve));
    // 做完把位子直接讓給下一個在等的。
    try { return await run(); } finally { const next = waiting.shift(); if (next) next(); else running--; }
  };
  type Loaded = { info: WireUsInfo } | { error: AdapterError };
  const loadOnce = async ({ instrument, exchange }: DetailRequest): Promise<Loaded> => {
    const code = codeOf(instrument);
    if (!US_CODE.test(code)) return { error: { code: 'unknownInstrument', message: 'not a US ticker' } };
    // 清單還沒拿到時不知道交易所：不帶，回來的有寫。
    const got = await client.get<WireUsInfo | null>(`/api/v1/data/contracts/${code}/info`, { security_type: 'STK', region: REGION, ...(exchange ? { exchange } : {}) });
    if (!got.ok) {
      const { error } = failure(got);
      // 超過限制回「還沒連上」：讓核心過一陣子再查，不停掉整個來源當天的查詢（和台股的商品資料一樣）。
      return { error: error.code === 'rateLimited' ? { code: 'disconnected', message: 'contract info rate limited' } : error };
    }
    const info = got.value;
    if (typeof info !== 'object' || info === null || info.code !== code || typeof info.exchange !== 'string' || !EXCHANGE.test(info.exchange)) {
      note([{ code: 'us.info-mismatch', message: '' }]);
      return { error: { code: 'unknownInstrument', message: 'contract info mismatch' } };
    }
    const entry = byId.get(instrument);
    if (entry) entry.exchange = info.exchange;
    else {
      const fresh: UsEntry = { us: true, instrument, securityType: 'STK', exchange: info.exchange, code };
      byId.set(instrument, fresh);
      byCode.set(code, fresh);
    }
    return { info };
  };
  const temporary = (r: Loaded): r is { error: AdapterError } => 'error' in r && r.error.code === 'disconnected';
  const loading = new Map<InstrumentId, Promise<Loaded>>();
  /** 一檔的商品資料：同時好幾個要的只查一次；暫時的錯再試一次。 */
  const load = (request: DetailRequest): Promise<Loaded> => {
    let current = loading.get(request.instrument);
    if (!current) {
      current = limited(async () => { const first = await loadOnce(request); return temporary(first) ? loadOnce(request) : first; }).finally(() => loading.delete(request.instrument));
      loading.set(request.instrument, current);
    }
    return current;
  };
  /** 查好幾檔：查到的都回；連不上時不一檔一檔試到完（failed 是最後一次的錯）。 */
  const loadMany = async (requests: readonly DetailRequest[]) => {
    const found: { id: InstrumentId; info: WireUsInfo }[] = [];
    let failed: AdapterError | undefined;
    let failures = 0;
    let next = 0;
    const worker = async () => {
      while (next < requests.length && failures < INFO_FAILURES_MAX) {
        const request = requests[next++]!;
        const got = await load(request);
        if ('info' in got) found.push({ id: request.instrument, info: got.info });
        else if (temporary(got)) { failures++; failed = got.error; note([{ code: 'us.info-failed', message: '' }]); } else note([{ code: 'us.info-missing', message: '' }]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(INFO_CONCURRENCY, requests.length) }, worker));
    // 一檔都不認得，可能是 shioaji 還沒下載好商品資料：清單是空的就當成還沒連上，之後再查。
    if (!found.length && !failed && requests.length) {
      const list = await client.get<{ total?: number }>('/api/v1/data/contracts', { security_type: 'STK', region: REGION, page: 1, page_size: 1 });
      if (!list.ok || !((list.value?.total ?? 0) > 0)) failed = { code: 'disconnected', message: 'empty contract list' };
    }
    return { found, failed };
  };
  /** 伺服器重開後核心用存下來的商品資料，沒有來問過：訂閱、快照、歷史要用到時自己查。查不到的那幾檔不在裡面。 */
  const ensure = async (ids: readonly InstrumentId[]): Promise<AdapterResult<UsEntry[]>> => {
    const { failed } = await loadMany(ids.filter((id) => !byId.has(id)).map((instrument) => ({ instrument })));
    const entries = ids.flatMap((id) => byId.get(id) ?? []);
    if (entries.length || !ids.length) return { ok: true, value: entries };
    return failed ? { ok: false, error: failed } : fail('unknownInstrument', 'not a US stock');
  };
  const ref = (e: UsEntry) => ({ security_type: 'STK', region: REGION, exchange: e.exchange, code: e.code });
  /** 原樣的快照，一批一批查；有一批查不到就整個算失敗。 */
  const rows = async (entries: readonly UsEntry[]): Promise<AdapterResult<[UsEntry, WireUsSnapshot][]>> => {
    const out: [UsEntry, WireUsSnapshot][] = [];
    for (let i = 0; i < entries.length; i += SNAPSHOT_MAX) {
      const got = await client.post<(WireUsSnapshot | null)[]>('/api/v1/data/snapshots', { contracts: entries.slice(i, i + SNAPSHOT_MAX).map(ref) });
      if (!got.ok) return failure(got);
      if (!Array.isArray(got.value)) { note([{ code: 'us.snapshot-shape', message: '' }]); return fail('disconnected', 'snapshot response is not a list'); }
      for (const row of got.value) {
        const entry = row?.region === REGION && row.security_type !== 'IND' ? byCode.get(row.code) : undefined;
        if (entry) out.push([entry, row!]);
      }
    }
    return { ok: true, value: out };
  };

  return {
    entry: (id: InstrumentId): UsEntry | undefined => byId.get(id),
    ensure,
    subscribeBody: (e: UsEntry, kind: 'trade' | 'book') => ({ security_type: 'STK', exchange: e.exchange, code: e.code, quote_type: kind === 'trade' ? 'Tick' : 'BidAsk' }),

    /** 推播的一個事件；不是美股的、不認得的是 undefined。 */
    live(event: string, value: unknown): Trade | Book | undefined {
      const entry = byCode.get((value as { code?: string } | null)?.code ?? '');
      if (!entry) return undefined;
      const list: Warning[] = [];
      const out = event === SSE_US_TICK ? toUsTrade(value as WireUsTick, entry.instrument, days, now(), list) : toUsBook(value as WireUsBidAsk, entry.instrument, now(), list);
      note(list);
      return out;
    },

    /** 整個市場的代號與交易所。空的是 shioaji 還沒下載好商品資料。 */
    async catalog(): Promise<AdapterResult<CatalogEntry[]>> {
      const out: CatalogEntry[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const got = await client.get<{ contracts: { code: string; exchange: string }[]; total: number }>('/api/v1/data/contracts', { security_type: 'STK', region: REGION, page, page_size: PAGE });
        if (!got.ok) {
          const failed = failure(got);
          // 和商品資料一樣：清單超過限制只是晚一點才搜得到新的，不停掉當天的查詢（catalog.ts 隔 5 分鐘以上才再問）。
          return failed.error.code === 'rateLimited' ? fail('disconnected', 'contract list rate limited') : failed;
        }
        const list = got.value?.contracts;
        if (!Array.isArray(list)) { note([{ code: 'us.catalog-shape', message: '' }]); return fail('disconnected', 'contract list is not a list'); }
        for (const c of list) {
          if (US_CODE.test(c.code) && EXCHANGE.test(c.exchange)) out.push({ symbol: c.code, exchange: c.exchange });
          else note([{ code: 'us.catalog-skipped', message: '' }]);
        }
        if (list.length < PAGE || page * PAGE >= got.value.total) break;
      }
      return out.length ? { ok: true, value: out } : fail('disconnected', 'empty contract list');
    },

    async details(requests: readonly DetailRequest[]): Promise<AdapterResult<AdapterDetails>> {
      const { found, failed } = await loadMany(requests);
      if (failed && !found.length) return { ok: false, error: failed };
      const list: Warning[] = [];
      const value: Required<AdapterDetails> = { instruments: [], days: [], early: [] };
      // 前收從快照推；快照查不到時照樣回商品資料，參考價只剩來源給的。
      const snapshots = found.length ? await rows(found.map(({ id }) => byId.get(id)!)) : undefined;
      if (snapshots && !snapshots.ok) list.push({ code: 'us.snapshot-failed', message: '' });
      const rowOf = new Map(snapshots?.ok ? snapshots.value.map(([e, s]) => [e.instrument, readUsRow(s, days, list)]) : []);
      const ts = now();
      const today = days.current(ts);
      for (const { id, info } of found) {
        value.instruments.push(toUsInstrument(info, id, ts, list));
        const reference = usReference(info, rowOf.get(id), days, today);
        if (!reference) { list.push({ code: 'us.no-reference', message: '' }); continue; }
        references.set(id, { tradingDay: today, price: reference.price });
        const day: InstrumentDay = { type: 'instrumentDay', v: 0, source: SOURCE, ts, instrument: id, tradingDay: today, referencePrice: reference.price };
        if (info.trading_suspended === true) day.suspended = true;
        (reference.final ? value.days : value.early).push(day);
      }
      note(list);
      return { ok: true, value };
    },

    async snapshots(ids: readonly InstrumentId[]): Promise<AdapterResult<Snapshot[]>> {
      const ready = await ensure(ids);
      if (!ready.ok) return ready;
      const got = await rows(ready.value);
      if (!got.ok) return got;
      const list: Warning[] = [];
      const value = got.value.flatMap(([e, s]) => toUsSnapshot(s, e.instrument, days, references.get(e.instrument), list) ?? []);
      note(list);
      return { ok: true, value };
    },

    /**
     * 歷史 1 分 K，四個時段都要。start、end 是美東的日曆日（含頭含尾）；來源的日期是美東的日曆日、交易日還是 UTC 的，待核對，
     * 所以多查後面一天（美東晚上是 UTC 的隔天，夜盤是隔天的交易日），三種算法都包得住。不在任何一段裡的不放。
     */
    async historyBars(request: HistoryBarRequest): Promise<AdapterResult<Bar[]>> {
      const ready = await ensure([request.instrument]);
      if (!ready.ok) return ready;
      const entry = ready.value[0]!;
      const today = new Date(now() / 1000).toISOString().slice(0, 10);
      const wanted = addDays(request.end, 1);
      const last = wanted < today ? wanted : today;
      const out: Bar[] = [];
      const list: Warning[] = [];
      for (let start = request.start; start <= last; start = addDays(start, KBARS_MAX_DAYS)) {
        const until = addDays(start, KBARS_MAX_DAYS - 1);
        const got = await client.post<WireKBars>('/api/v1/data/kbars', { contract: ref(entry), start, end: until < last ? until : last, sessions: ALL_SESSIONS });
        if (!got.ok) return failure(got);
        if (!Array.isArray(got.value?.datetime)) { note([{ code: 'us.kbars-shape', message: '' }]); return fail('disconnected', 'kbars response has no datetime'); }
        // 沒寫時區的是 UTC。
        const once = withoutTwins(got.value, days);
        const utc = { ...once, datetime: once.datetime.map((text) => (ISO.exec(text)?.[4] ? text : `${text}Z`)) };
        for (const bar of toBars(request.instrument, RULE, utc, 1, (at) => days.at(at)?.tradingDay ?? '', list)) if (bar.tradingDay && days.isOpen(bar.tradingDay)) out.push(bar);
      }
      note(list);
      return { ok: true, value: out };
    },
  };
}
