// 永豐的轉接器（docs/tasks/skeleton.md 6a 第 3 點）：連本機的 `shioaji` 程式，把它的格式換成標準格式（wire.ts）。
// - 訂閱之前先讀 GET /api/v1/info（不用認證）確認模式是預期的那一個（simulation 欄位）；不是就不訂、狀態寫出來（mode）。
//   SSE 斷線重連之後再確認一次；模式不對或連不到時不開 SSE，照重連的間隔再試。
//   同一個回應裡的下單鎖（agent_harness）也要是開著的（enabled、mode all、密鑰走 one_shot_ipc，process.ts 檔頭〈下單鎖〉）；
//   沒開就當成模式不對（unlocked）：不訂、狀態寫出來，check-source 不過。這是提醒，不是隔離：快照、歷史 K、商品清單照送，
//   shioaji 也照樣開著（docs/tasks/skeleton.md〈里程碑的回顧與安全檢查〉改善 3）。
// - SSE 連上（回應 200）之後，把訂著的重新送一次（`shioaji` 重啟會忘掉），全部送成功才告訴核心「連上了」；
//   送失敗的照重連的間隔再送（狀態留在重連中），來源明確拒絕的（不認得、超過上限）不再送、記在 warnings。
// - 商品清單：核心同一天重開時不會再呼叫 instruments()（用存下來的），所以訂閱、快照、歷史要用到時，清單是空的就先讀一次。
//   清單只有代號與市場：名稱、參考價、漲跌停要一檔一檔查 /contracts/{code}/info（同時 8 個）。
// - 快照每次最多 500 檔、歷史只查 1 分 K（一次最多 30 天）；兩種都由核心的排程器排（這裡不自己重試）。
// - 即時資料從一條 SSE 收（tick_stk、bidask_stk，指數是 quote_idx）；斷了照 💡 1、2、4…最多 30 秒再連，狀態用 sourceStatus 告訴核心。
// - 換算有問題的那一筆不送，記在 warnings（計數，不帶內容）。
// - recover()：核心看出行情停了卻沒斷線（docs/tasks/stale-feed.md）時叫，重開 SSE、重送訂閱（和沉默看門狗同一條路）；
//   要不要改成重啟 shioaji 由 source.ts 決定。
// - 指數（大盤指數第 1 段，D-011）：wire.ts 的 INDEXES 那幾檔用 security_type IND 查商品資料、訂成交、查快照與歷史 K；
//   訂閱是 quote_type Quote、推播是 quote_idx（第 0 段盤中試過，wire.ts〈指數〉）。指數只有成交（liveKinds），沒有五檔。
//   指數查不到就跳過那一檔（記在 warnings），不拖累股票；商品資料出錯和股票一樣整份算失敗（核心再查）；快照那一批出錯只跳過指數。
// - 期貨（台指期第 3 段，D-010）：伺服器有開期貨市場（options.futures）才接 wire.ts 的 FUTURES。和股票分開讀、分開查快照，
//   哪一邊出錯都不拖累另一邊。訂的是連續合約加它現在對應的月份（target_code）：
//   換約（結算日之後 target_code 換了）自己定時看，換日前後看得密一點；換了就退掉舊月份、重開 SSE 重訂新的。盤中不換（結算那一刻
//   股票還在收盤）。換日之後才看到的，那之前的成交收不到：狀態從開盤那一刻起說重連中，核心照斷線補。
//   參考價：商品資料的不知道什麼時候換，所以每個交易日的第一筆成交也用漲跌反推，和已知的不一樣就送一份 instrumentDay。
//   時間比現在晚很多、或不在任何一段裡的成交不送（會多出未來的 K 棒）。
//   來源的累計量與開高低在日盤從 0 重算：加回夜盤的（day-totals.ts）。夜盤的沒收到（白天才啟動）或沒收完整，用歷史 1 分 K 補一次。
// - 美股（docs/tasks/us-stocks.md 第 2 段）：伺服器有開美股市場（options.us）才接，格式、換算與查詢在 us.ts；這裡只管訂閱、重送與狀態。
//   和台股分開查，美股出錯不拖累台股：重連時排在最後重送，訂不到的先放著、隔 US_RETRY_MS 再試，不擋「連上了」。
import { addDays, localParts, localToMicros } from '@istock/sdk';
import type { Adapter, AdapterDetails, CatalogEntry, DetailRequest, AdapterError, AdapterResult, Bar, Book, HistoryBarRequest, Instrument, InstrumentDay, InstrumentId, LiveKind, MarketData, MarketDays, Micros, RecoverRequest, Snapshot, SourceUsage, Trade, TradingDay, Venue } from '@istock/sdk';
import type { ClientError, ShioajiClient } from './client.ts';
import { createDayTotals } from './day-totals.ts';
import type { DayTotals } from './day-totals.ts';
import { createUsMarket, SSE_US_BIDASK, SSE_US_TICK, US_VENUE } from './us.ts';
import type { UsEntry } from './us.ts';
import {
  FUTURES, futuresCode, futuresDay, futuresDayReference, futuresInstrument, futuresReference, indexCode, INDEXES, SOURCE, SSE_FUTURES_BIDASK, SSE_FUTURES_TICK, SSE_BIDASK, SSE_INDEX, SSE_TICK, toBars, toBook, toFuturesBars, toFuturesBook, toFuturesSnapshot, toFuturesTrade, toIndexInstrument, toIndexTrade, toInstrument, toSnapshot, toTrade, toUsage, wirePrice,
} from './wire.ts';
import type {
  FuturesEntry, FuturesReference, IndexEntry, Warning, WireBidAsk, WireSecurityType, WireContractBase, WireContractInfo, WireContractRef, WireContractsPage, WireExchange, WireFuturesBidAsk, WireFuturesTick, WireInfo, WireKBars, WireKBarsRequest,
  WireSnapshot, WireSubscribe, WireQuoteIdx, WireTick, WireUsage,
} from './wire.ts';

export const SNAPSHOT_MAX = 500;
const CONTRACT_PAGE = 500;
/** 商品資料一檔一檔查，同時最多幾個（待握手時看會不會碰到請求頻率的限制）。 */
const INFO_CONCURRENCY = 8;
const KBARS_MAX_DAYS = 30;
const RECONNECT_FIRST_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
/** 串流多久沒收到任何東西就當成斷了、重連（shioaji 約每 30 秒送一次心跳；Shioaji Pro 用 75 秒）。 */
export const SILENCE_MS = 75_000;
/** 多久問一次 shioaji 的 /api/v1/health（不用金鑰）：它和永豐的連線斷了時 `session_recovering` 是 true（2026-12-07 在基準機上關掉網路，5 秒內就變 true），
 *  而且回 503 不是 200（讀 1.8.0、1.8.1 兩版的程式看到的）。
 *  本機的 SSE 不會斷、心跳照樣來，所以沉默偵測看不出來。 */
export const HEALTH_MS = 5_000;
/** 💡 重連中時，health 連續幾次說「不健康、但沒在恢復」就不再等（約 1 分鐘）：不然核心的偵測與自動重啟都停著，沒有路救得回來。 */
export const UNHEALTHY_MAX = 12;
/** 最後一筆行情在這段時間以內，health 發現的斷線才從那一筆算起（更久沒有行情的多半是盤外，從現在算）。 */
const LAST_LIVE_MICROS = 120_000_000;
/** 訂閱與退訂的請求：每 SUBSCRIBE_WINDOW_MS 最多 SUBSCRIBE_PER_WINDOW 個（永豐有請求頻率的限制；Shioaji Pro 重送時每 5 秒 40 個）。 */
export const SUBSCRIBE_PER_WINDOW = 40;
export const SUBSCRIBE_WINDOW_MS = 5_000;
/** 💡 多久看一次期貨換約了沒；期貨換日前後 MONTH_NEAR_MICROS 看得密一點。 */
const MONTH_CHECK_MS = 5 * 60_000;
const MONTH_CHECK_NEAR_MS = 30_000;
/** 💡 補夜盤的累計：清單最多等多久；補不到時隔多久再試（每次加倍，最多隔一小時）。 */
const FILL_WAIT_MS = 3_000;
const FILL_RETRY_MICROS = 5 * 60_000_000;
const FILL_RETRY_MAX_MICROS = 60 * 60_000_000;
/** 💡 股票的清單有幾成是今天的，就當成今天那一份（有幾檔的商品資料沒有日期；和核心看參考價換好了沒同一個比例）。 */
const STOCKS_CURRENT = 0.9;
const MONTH_NEAR_MICROS = 10 * 60_000_000;
/** 💡 重連時訂不到的美股多久再試一次。 */
export const US_RETRY_MS = 30_000;
/** 💡 重連時股票都訂好了、只剩期貨訂不到，幾輪以內當成還沒好、接著再試；之後不擋股票，每次看換約時再試。 */
const FUTURES_REFUSALS = 4;
/** 💡 期貨的成交時間比現在晚多少以內照收（電腦的時鐘慢幾分鐘時還收得到）；再多就是來源的時間寫錯。 */
export const FUTURES_AHEAD_MICROS = 10 * 60_000_000;

const MARKET_EVENTS: ReadonlySet<string> = new Set([SSE_TICK, SSE_BIDASK, SSE_INDEX, SSE_FUTURES_TICK, SSE_FUTURES_BIDASK, SSE_US_TICK, SSE_US_BIDASK]);

export type ModeCheck = 'unknown' | 'ok' | 'mismatch' | 'unlocked' | 'unreachable';

/** /api/v1/info 說下單鎖開著：執行中有在擋（enabled）、模擬與正式都擋（mode all）、密鑰是經標準輸入給的（bootstrap one_shot_ipc）。 */
export function harnessLocked(info: WireInfo): boolean {
  const h = info.agent_harness;
  return h?.enabled === true && h.mode === 'all' && h.bootstrap === 'one_shot_ipc';
}

/** 現在再問一次 shioaji：正式模式、下單鎖開著是 locked；鎖沒開是 unlocked；問不到、不是正式模式是 unknown。 */
export async function readHarness(client: ShioajiClient): Promise<'locked' | 'unlocked' | 'unknown'> {
  const info = await client.get<WireInfo>('/api/v1/info');
  if (!info.ok || typeof info.value !== 'object' || info.value === null) return 'unknown';
  if (!harnessLocked(info.value)) return 'unlocked';
  return info.value.simulation === false ? 'locked' : 'unknown';
}

/** check-source 印的下單鎖狀態：只印認得的值，其他的寫 other（不把回應的原文帶出去；審查 F4）。 */
export function describeHarness(info: WireInfo): string {
  const h = info.agent_harness;
  if (!h) return '沒有 agent_harness';
  const pick = (value: unknown, known: readonly string[]) => (value === undefined || value === null ? 'none' : typeof value === 'string' && known.includes(value) ? value : 'other');
  const enabled = h.enabled === true ? 'true' : h.enabled === false ? 'false' : h.enabled === undefined || h.enabled === null ? 'none' : 'other';
  return `enabled=${enabled} mode=${pick(h.mode, ['off', 'production', 'all'])} bootstrap=${pick(h.bootstrap, ['one_shot_ipc', 'environment'])}`;
}

export interface SinopacAdapterOptions {
  client: ShioajiClient;
  /** 預期的模式：骨架接行情用正式模式（第 8 段），開發與測試用模擬模式。 */
  expectSimulation: boolean;
  emit(data: MarketData): void;
  systemNow: () => Micros;
  /** SSE 收到的每一個事件的原樣（第 8 段錄行情用；換算之前）。 */
  onRaw?(event: { event: string; data: string }): void;
  timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
  /** 測試換掉：沉默多久重連、訂閱的限速。 */
  silenceMs?: number;
  /** 測試換掉：多久問一次 health。 */
  healthMs?: number;
  log?: { info(event: string, fields?: Record<string, unknown>): void; warn(event: string, fields?: Record<string, unknown>): void };
  subscribeLimit?: { perWindow: number; windowMs: number };
  /** 伺服器有開期貨市場才給：期貨的交易日（核心的行事曆，認得使用者標的臨時休市）。沒給就完全不碰期貨。 */
  futures?: { days: MarketDays } | undefined;
  /** 伺服器有開美股市場才給，同上。沒給就完全不碰美股。 */
  us?: { days: MarketDays } | undefined;
}

export interface SinopacAdapter extends Adapter {
  catalog(venue: Venue): Promise<AdapterResult<CatalogEntry[]>>;
  details(instruments: readonly DetailRequest[]): Promise<AdapterResult<AdapterDetails>>;
  /** 最近一次確認模式的結果。 */
  readonly mode: ModeCheck;
  /** 這一個 shioaji 說過下單鎖沒開；模式不對（mode 是 mismatch）時也看得出來。 */
  readonly unlocked: boolean;
  /** 最近一次讀到的下單鎖狀態（describeHarness；還沒讀過是空字串）。 */
  readonly harness: string;
  /** 換算有問題、沒送出的筆數（依代碼分）。 */
  readonly warnings: ReadonlyMap<string, number>;
  /** 訂著成交的指數，永豐的代號（試讀指令 index-probe 看：有就不自己訂、退訂時留著這幾檔，免得退掉核心訂的）。 */
  readonly liveIndexes: ReadonlySet<string>;
  /** 訂著的期貨，永豐的代號（TXFR1；futures-probe 看）。 */
  readonly liveFutures: ReadonlySet<string>;
  /** 現在訂著的美股（商品代碼）；us-check 看，同上。 */
  readonly liveUs: ReadonlySet<InstrumentId>;
  /** 一定有（不是選填）：包它的來源、伺服器都要轉交，核心才知道指數只有成交（第 1 輪審查第 1 點）。 */
  liveKinds(instrument: InstrumentId): readonly LiveKind[] | undefined;
  /** 重開 SSE、重送訂閱（核心看出行情停了卻沒斷線時）。 */
  recover(request: RecoverRequest): void;
}

interface Known {
  us?: undefined;
  /** 標準代號。 */
  instrument: InstrumentId;
  securityType: WireSecurityType;
  exchange: WireExchange; code: string; lotSize: number; tickRule: string; referencePrice: number; tradingDay: string;
  /** 期貨才有。 */
  future?: Future;
}
interface Future {
  entry: FuturesEntry;
  /** 連續合約現在對應的月份代號。 */
  month: string;
  reference: FuturesReference | undefined;
  /** 最後一筆（不是試撮的）成交的時間：換約時看新的一天收過了沒。 */
  lastTrade: Micros;
  /** 夜盤加日盤的累計量。 */
  totals: DayTotals;
}
type Listed = { instruments: Instrument[]; days: InstrumentDay[] };

/** 來源狀態要說的市場。 */
export const sourceVenues = (futures: boolean, us: boolean): readonly Venue[] => ['TWSE', 'TPEX', ...(futures ? ['TAIFEX'] : []), ...(us ? [US_VENUE] : [])];
const isUs = (instrument: InstrumentId) => instrument.startsWith(`${US_VENUE}:`);

/** 指數的標準代號（liveKinds 不用等商品清單就答得出來）。 */
const INDEX_IDS: ReadonlySet<InstrumentId> = new Set(INDEXES.map((e) => e.instrument));
const FUTURE_IDS: ReadonlySet<InstrumentId> = new Set(FUTURES.map((e) => e.instrument));

const fail = (code: AdapterError['code'], message: string): { ok: false; error: AdapterError } => ({ ok: false, error: { code, message } });

/** 錯誤說明前面加上是哪一步（status 印得出是清單還是每一檔的資料查不到）。 */
const withStep = (step: string, e: { ok: false; error: AdapterError }): { ok: false; error: AdapterError } => ({ ok: false, error: { ...e.error, message: `${step}: ${e.error.message}` } });

/** HTTP 的錯誤換成轉接器的錯誤（不帶請求與回應的內容）。 */
function adapterError(error: ClientError): { ok: false; error: AdapterError } {
  if (error.kind === 'http') {
    if (error.status === 429) return fail('rateLimited', 'rate limited');
    if (error.code === 'SUBSCRIPTION_LIMIT') return fail('quotaExceeded', 'subscription limit');
    if (error.status === 404 || error.code === 'CONTRACT_NOT_FOUND') return fail('unknownInstrument', 'unknown contract');
    if (error.status === 400 || error.status === 422) return fail('invalidRequest', `HTTP ${error.status}`);
    return fail('disconnected', `HTTP ${error.status}${error.code ? ` code ${error.code}` : ''}${error.message ? ` (${error.message})` : ''}`);
  }
  if (error.kind === 'refused') return fail('notSupported', 'not on the allow list');
  return fail('disconnected', error.kind);
}

export function createSinopacAdapter(options: SinopacAdapterOptions): SinopacAdapter {
  const { client } = options;
  const timers = options.timers ?? {
    setTimeout: (fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
    clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  // 訂閱與退訂共用的限速：超過就排隊等前面的過了時間窗。
  const limit = options.subscribeLimit ?? { perWindow: SUBSCRIBE_PER_WINDOW, windowMs: SUBSCRIBE_WINDOW_MS };
  let inWindow = 0;
  const waiting: (() => void)[] = [];
  const take = (go: () => void) => {
    inWindow++;
    timers.setTimeout(() => { inWindow--; const next = waiting.shift(); if (next) take(next); }, limit.windowMs);
    go();
  };
  const slot = () => new Promise<void>((resolve) => { if (inWindow < limit.perWindow) take(resolve); else waiting.push(resolve); });
  /**
   * 新的訂閱最多排一個時間窗（等不到 SUBSCRIBE_WINDOW_MS）：再後面的直接回「太快了」，核心照退避再試。
   * 不然排在後面的等超過核心的 10 秒，核心當成逾時補送退訂，原本的訂閱照樣送出去，一次訂上百個時訂了又退、退了又訂。
   */
  const subscribeSlot = (): Promise<void> | undefined => (inWindow < limit.perWindow || waiting.length < limit.perWindow ? slot() : undefined);
  const silenceMs = options.silenceMs ?? SILENCE_MS;
  /** 看過心跳（同一條串流上第二段沒有成交與五檔的）之後才開沉默偵測：沒有心跳的話，收盤後沒成交會一直被當成斷線。 */
  let heartbeatSeen = false;
  let silenceTimer: unknown;
  const futures = options.futures?.days;
  /** 永豐的代號 → 這一檔（推播與快照的回應用代號找；期貨的連續合約和現在的月份各一個）；byId：標準代號 → 這一檔。 */
  const known = new Map<string, Known>();
  const byId = new Map<InstrumentId, Known>();
  /** 訂著的（商品|種類）：SSE 重新連上時重送。 */
  const subs = new Map<string, { k: Known | UsEntry; kind: LiveKind }>();
  /** 重連後訂不到的期貨與美股的訂閱（商品|種類）→ 從什麼時候起（訂到了才拿掉）；這次連上之後只剩期貨訂不到幾輪了。 */
  const refused = new Map<string, Micros>();
  let futuresRefusals = 0;
  /** 這一條串流的訂閱都重送完了。 */
  let settled = false;
  let loading: Promise<AdapterResult<Listed>> | undefined;
  let loadingFutures: Promise<AdapterResult<Listed>> | undefined;
  let monthTimer: unknown;
  let usTimer: unknown;
  /** 最後一次讀到的股票與指數的清單（有接期貨才留）。 */
  let stockList: Listed | undefined;
  const warnings = new Map<string, number>();
  let mode: ModeCheck = 'unknown';
  let harness = '';
  let modeChecking: Promise<ModeCheck> | undefined;
  /** 這一個 shioaji 說過下單鎖沒開（不管模式對不對）；stop() 才清掉，之後問到別的也不蓋掉。 */
  let unlocked = false;
  /** stop() 幾次了：停之前問的，回來時不算。 */
  let stops = 0;
  let closeStream: (() => void) | undefined;
  let reconnectTimer: unknown;
  let resubscribeTimer: unknown;
  let reconnectMs = RECONNECT_FIRST_MS;
  let running = false;
  /** shioaji 說它和永豐的連線在恢復中（health 的 session_recovering）。 */
  let upstreamDown = false;
  /** health 連續幾次說「不健康、但沒在恢復」。 */
  let unhealthyChecks = 0;
  /** 最後一筆推播的成交或五檔的時間。 */
  let lastLive = 0;
  let healthTimer: unknown;
  const healthMs = options.healthMs ?? HEALTH_MS;

  const emitLive = (data: Trade | Book) => { lastLive = Math.max(lastLive, data.ts); options.emit(data); };
  const note = (list: Warning[]) => { for (const w of list) warnings.set(w.code, (warnings.get(w.code) ?? 0) + 1); };
  const us = options.us && createUsMarket({ client, days: options.us.days, now: options.systemNow, note, failure: (result) => adapterError(result.error) });
  /** 台股以外的市場從更早以前就收不到了：哪個市場、從什麼時候起。 */
  type Since = Partial<Record<'TAIFEX' | typeof US_VENUE, Micros>>;
  const refusedSince = (): Since => {
    const out: Since = {};
    for (const [key, since] of refused) if (key.endsWith('|trade')) { const venue = isUs(key) ? US_VENUE : 'TAIFEX'; out[venue] = Math.min(out[venue] ?? Infinity, since); }
    return out;
  };
  /** since：期貨、美股從更早以前就收不到了（換約、訂閱被拒絕著）。先說那幾個的：核心照第一則記每個市場從什麼時候起沒收到。 */
  const status = (state: 'connected' | 'reconnecting' | 'down', since: Since = state === 'connected' ? {} : refusedSince(), at?: Micros) => {
    // shioaji 還在恢復和永豐的連線時，本機的 SSE 接好了也不算連上。
    if (state === 'connected' && upstreamDown) return;
    const now = at ?? options.systemNow();
    const earlier: Partial<Record<Venue, Micros>> = since;
    for (const [venue, ts] of Object.entries(since)) options.emit({ type: 'sourceStatus', v: 0, source: SOURCE, ts, venue, state });
    for (const venue of sourceVenues(futures !== undefined, us !== undefined)) if (earlier[venue] === undefined) options.emit({ type: 'sourceStatus', v: 0, source: SOURCE, ts: now, venue, state });
  };

  const checkMode = (): Promise<ModeCheck> => {
    modeChecking ??= (async (): Promise<ModeCheck> => {
      const asked = stops;
      const info = await client.get<WireInfo>('/api/v1/info');
      if (asked !== stops) return 'unreachable';
      // 回應不是物件（例如 JSON 的 null）當成連不到：不然下一行丟例外，沒有人接（xhigh 補審）。
      if (!info.ok || typeof info.value !== 'object' || info.value === null) mode = 'unreachable';
      else if (info.value.simulation !== options.expectSimulation) mode = 'mismatch';
      else mode = harnessLocked(info.value) ? 'ok' : 'unlocked';
      // 連不到時清掉：不印上一個程序的狀態（第 2 輪 N6）。
      harness = mode === 'unreachable' || !info.ok ? '' : describeHarness(info.value);
      if (mode !== 'unreachable' && info.ok && !harnessLocked(info.value)) unlocked = true;
      if (mode === 'mismatch' || mode === 'unlocked') status('down');
      return mode;
    })().finally(() => { modeChecking = undefined; });
    return modeChecking;
  };

  const loadContracts = async (): Promise<AdapterResult<{ instruments: Instrument[]; days: InstrumentDay[] }>> => {
    const contracts: (WireContractBase & { exchange: WireExchange })[] = [];
    for (let page = 1; ; page++) {
      const result = await client.get<WireContractsPage>('/api/v1/data/contracts', { security_type: 'STK', region: 'TW', page, page_size: CONTRACT_PAGE });
      if (!result.ok) return withStep('contract list', adapterError(result.error));
      const got = result.value.contracts;
      // 只留上市、上櫃（興櫃等其他市場之後再說）。
      for (const c of got) if ((c.exchange === 'TSE' || c.exchange === 'OTC') && /^[A-Za-z0-9]+$/.test(c.code)) contracts.push(c as WireContractBase & { exchange: WireExchange });
      const maxPage = result.value.max_page ?? undefined;
      if (got.length < CONTRACT_PAGE || (maxPage !== undefined && page >= maxPage) || page * CONTRACT_PAGE >= result.value.total) break;
    }
    // 名稱、參考價、漲跌停、單位在每一檔的商品資料裡（清單沒有）：同時查幾個，一個查不到就整份算失敗（核心會再查）。
    const infos: (WireContractInfo | undefined)[] = new Array(contracts.length);
    let next = 0;
    let failure: { ok: false; error: AdapterError } | undefined;
    const worker = async () => {
      while (!failure && next < contracts.length) {
        const i = next++;
        const c = contracts[i]!;
        const result = await client.get<WireContractInfo>(`/api/v1/data/contracts/${c.code}/info`, { security_type: 'STK', region: 'TW', exchange: c.exchange });
        if (result.ok) {
          // 回來的要是問的那一檔（骨架回顧 W4）：代號對不上的當成查不到、跳過，不把別檔的名稱與參考價放到這個代號上。
          if (typeof result.value === 'object' && result.value !== null && result.value.code === c.code) infos[i] = result.value;
          else note([{ code: 'contract.info-mismatch', message: '' }]);
          continue;
        }
        // 單一檔不認得（下市之類）跳過；其他錯誤整份停下。
        const mapped = adapterError(result.error);
        if (mapped.error.code === 'unknownInstrument') { note([{ code: 'contract.info-missing', message: '' }]); continue; }
        // 一檔一檔查碰到頻率限制：回「還沒連上」讓核心過一陣子再查，不回「超過限制」（那會停掉當天全部的查詢）。
        if (mapped.error.code === 'rateLimited') { note([{ code: 'contract.info-rate-limited', message: '' }]); failure = fail('disconnected', 'contract info rate limited'); continue; }
        failure = withStep('contract info', mapped);
      }
    };
    await Promise.all(Array.from({ length: Math.min(INFO_CONCURRENCY, contracts.length) }, worker));
    if (failure) return failure;
    const ts = options.systemNow();
    const instruments: Instrument[] = [];
    const days: InstrumentDay[] = [];
    // 整份成功才換掉對照（第 2 輪審查 N1）：查指數那段出錯時，還留著舊的，不會只剩股票、讓核心把指數當成不認得。
    const fresh: Known[] = [];
    const remember = (k: Known) => { fresh.push(k); };
    // 期貨自己讀、自己換（loadFutures），留著。
    const commit = () => {
      for (const map of [known, byId]) for (const [key, k] of map) if (!k.future) map.delete(key);
      for (const k of fresh) { known.set(k.code, k); byId.set(k.instrument, k); }
      if (futures && instruments.length) stockList = { instruments, days };
    };
    contracts.forEach((c, i) => {
      const info = infos[i];
      if (!info) return;
      const converted = toInstrument(info, c.exchange, ts);
      note(converted.warnings);
      instruments.push(converted.instrument);
      if (!converted.day) return;
      days.push(converted.day);
      remember({ instrument: converted.instrument.instrument, securityType: 'STK', exchange: c.exchange, code: c.code, lotSize: converted.instrument.lotSize, tickRule: converted.instrument.tickRule, referencePrice: converted.day.referencePrice, tradingDay: converted.day.tradingDay });
    });
    // 股票一檔都沒有（shioaji 還在下載商品資料）就不查指數：只有指數的清單不算讀到了。
    if (instruments.length === 0) { commit(); return { ok: true, value: { instruments, days } }; }
    for (const entry of INDEXES) {
      const found = await loadIndex(entry);
      if (found && 'failure' in found) return found.failure;
      if (!found) continue;
      const converted = toIndexInstrument(found.info, entry, ts);
      note(converted.warnings);
      instruments.push(converted.instrument);
      if (!converted.day) continue;
      days.push(converted.day);
      remember({ instrument: entry.instrument, securityType: 'IND', exchange: entry.exchange, code: found.code, lotSize: converted.instrument.lotSize, tickRule: converted.instrument.tickRule, referencePrice: converted.day.referencePrice, tradingDay: converted.day.tradingDay });
    }
    commit();
    return { ok: true, value: { instruments, days } };
  };
  /**
   * 一個指數的商品資料：查不到、回的不是問的那個代號、重試也不會好的錯（400、422、不在白名單）回 undefined（記在 warnings，
   * 那一檔跳過）；暫時的錯（頻率限制、連不上、5xx）和股票一樣整份算失敗，核心過一陣子再查（只跳過的話，那一天就沒有指數了；
   * 第 1 輪審查第 2 點、第 2 輪 N3）。
   */
  const loadIndex = async (entry: IndexEntry): Promise<{ code: string; info: WireContractInfo } | { failure: { ok: false; error: AdapterError } } | undefined> => {
    const code = indexCode(entry);
    const result = await client.get<WireContractInfo>(`/api/v1/data/contracts/${code}/info`, { security_type: 'IND', region: 'TW', exchange: entry.exchange });
    if (result.ok) {
      if (typeof result.value === 'object' && result.value !== null && result.value.code === code) return { code, info: result.value };
      note([{ code: 'index.info-mismatch', message: '' }]);
      return undefined;
    }
    const mapped = adapterError(result.error);
    if (mapped.error.code === 'unknownInstrument') { note([{ code: 'index.missing', message: '' }]); return undefined; }
    note([{ code: 'index.info-failed', message: '' }]);
    if (mapped.error.code === 'rateLimited') return { failure: fail('disconnected', 'index info rate limited') };
    if (mapped.error.code === 'disconnected') return { failure: withStep('index info', mapped) };
    return undefined;
  };
  /** 同時好幾個呼叫只讀一次。 */
  const load = () => {
    loading ??= loadContracts().finally(() => { loading = undefined; });
    return loading;
  };

  /** 期貨一檔的商品資料；還沒有對應的月份（shioaji 還在下載商品資料）也算查不到。 */
  const futureInfo = async (entry: FuturesEntry): Promise<{ ok: true; month: string; info: WireContractInfo } | { ok: false; error: AdapterError }> => {
    const result = await client.get<WireContractInfo>(`/api/v1/data/contracts/${futuresCode(entry)}/info`, { security_type: 'FUT', region: 'TW', exchange: 'TAIFEX' });
    if (!result.ok) {
      note([{ code: 'futures.info-failed', message: '' }]);
      return withStep('futures info', fail('disconnected', adapterError(result.error).error.message));
    }
    const info = result.value as WireContractInfo | null;
    const month = typeof info === 'object' ? info?.target_code : undefined;
    if (!info || typeof month !== 'string' || !entry.month.test(month) || (info.code !== futuresCode(entry) && info.code !== month)) {
      note([{ code: 'futures.info-mismatch', message: '' }]);
      return fail('disconnected', 'futures info without a contract month');
    }
    return { ok: true, month, info };
  };
  /** 換約可以做了：不在盤中，或舊的月份今天（這個交易日）還沒有成交過。盤中先留著舊的：結算那一刻股票還在收盤，重開 SSE 會斷到。 */
  const canSwitchNow = (days: MarketDays, old: Future) => {
    const now = options.systemNow();
    return days.at(now) === undefined || old.lastTrade < days.startsAt(days.current(now));
  };
  /**
   * 記下期貨的一檔。月份換了而且訂著：退掉舊月份（到期的不會再有成交，退不掉也沒關係）、重開 SSE，重連時訂新的。
   * 換日之後才發現的，開盤到現在這段沒收到：狀態從開盤那一刻起說重連中。
   */
  const setFuture = (days: MarketDays, entry: FuturesEntry, month: string, reference: FuturesReference | undefined, totals = createDayTotals(days)) => {
    const old = byId.get(entry.instrument);
    const { lotSize, tickRule } = futuresInstrument(entry, 0);
    const k: Known = {
      instrument: entry.instrument, securityType: 'FUT', exchange: 'TAIFEX', code: futuresCode(entry), lotSize, tickRule, referencePrice: reference?.price ?? 0, tradingDay: reference?.tradingDay ?? '',
      future: { entry, month, reference, lastTrade: old?.future?.lastTrade ?? -Infinity, totals },
    };
    if (old?.future) known.delete(old.future.month);
    known.set(k.code, k);
    known.set(month, k);
    byId.set(k.instrument, k);
    const kinds = (['trade', 'book'] as const).filter((kind) => subs.has(`${k.instrument}|${kind}`));
    for (const kind of kinds) subs.set(`${k.instrument}|${kind}`, { k, kind });
    if (!old?.future || old.future.month === month || !kinds.length) return;
    note([{ code: 'futures.month-changed', message: '' }]);
    void (async () => {
      for (const kind of kinds) { await slot(); if (running) await client.post<unknown>('/api/v1/stream/unsubscribe', subscribeBody(old, kind)); }
      if (!running || !closeStream) return;
      const now = options.systemNow();
      const opened = days.startsAt(days.current(now));
      if (k.future!.lastTrade < opened && opened < now) status('reconnecting', { ...refusedSince(), TAIFEX: opened });
      closeStream();
    })();
  };
  /** 補夜盤的累計試過幾次、下次最早什麼時候：不經過核心的查詢排程，所以自己管次數。 */
  const fills = new WeakMap<DayTotals, { day: TradingDay; tries: number; nextAt: Micros }>();
  /**
   * 這一天前面收完的那一段（夜盤）還沒用歷史 K 補過累計就補。最多等 FILL_WAIT_MS，之後在背景補完：股票的清單不等它。
   * 補不到的看換約時再試，間隔加倍到一小時；來源說超過限制就等到隔天（日曆日）再試。
   */
  const fillTotals = async (days: MarketDays, entry: FuturesEntry, contract: WireContractRef, totals: DayTotals) => {
    const now = options.systemNow();
    const need = totals.needs(now);
    if (!need) return;
    const last = fills.get(totals);
    const tries = last?.day === need.day ? last.tries : 0;
    if (tries > 0 && now < last!.nextAt) return;
    const state = { day: need.day, tries: tries + 1, nextAt: now + Math.min(FILL_RETRY_MICROS * 2 ** tries, FILL_RETRY_MAX_MICROS) };
    fills.set(totals, state);
    const filling = futuresKbars(days, contract, entry.instrument, need.start, need.end).then((bars) => {
      if (bars.ok) totals.fill(need.day, options.systemNow(), bars.value);
      else if (bars.error.code === 'rateLimited' || bars.error.code === 'quotaExceeded') state.nextAt = localToMicros('TAIFEX', addDays(localParts(now, 'TAIFEX').day, 1));
      if (!bars.ok) note([{ code: 'futures.totals-missing', message: '' }]);
      // 回來的樣子不對會丟例外：一樣當成查不到。
    }).catch(() => note([{ code: 'futures.totals-missing', message: '' }]));
    let timer: unknown;
    await Promise.race([filling, new Promise<void>((resolve) => { timer = timers.setTimeout(resolve, FILL_WAIT_MS); })]);
    timers.clearTimeout(timer);
  };
  const loadFuturesOnce = async (days: MarketDays): Promise<AdapterResult<Listed>> => {
    const instruments: Instrument[] = [];
    const list: InstrumentDay[] = [];
    for (const entry of FUTURES) {
      const found = await futureInfo(entry);
      if (!found.ok) return found;
      const old = byId.get(entry.instrument)?.future;
      const month = old && old.month !== found.month && !canSwitchNow(days, old) ? old.month : found.month;
      const ref: WireContractRef = { security_type: 'FUT', exchange: 'TAIFEX', code: futuresCode(entry), region: 'TW', target_code: month };
      const rows = await client.post<WireSnapshot[]>('/api/v1/data/snapshots', { contracts: [ref] });
      const row = rows.ok && Array.isArray(rows.value) ? rows.value.find((s) => s.code === ref.code || s.code === month) : undefined;
      if (!row) note([{ code: 'futures.snapshot-missing', message: '' }]);
      // 累計跟著月份走：同一個月份接著用手上的。前面收完的那一段先補好再收推播。
      const totals = (old?.month === month ? old.totals : undefined) ?? createDayTotals(days);
      await fillTotals(days, entry, ref, totals);
      const now = options.systemNow();
      let reference = month === found.month ? futuresDayReference(found.info, row, days, now) : undefined;
      // 查的期間推播已經帶來今天的參考價：不換回舊的。
      const current = byId.get(entry.instrument)?.future;
      if (current?.month === month && current.reference && current.reference.tradingDay > (reference?.tradingDay ?? '')) reference = current.reference;
      setFuture(days, entry, month, reference, totals);
      instruments.push(futuresInstrument(entry, now));
      if (reference) list.push(futuresDay(entry.instrument, reference, now));
    }
    return { ok: true, value: { instruments, days: list } };
  };
  const loadFutures = (days: MarketDays) => {
    loadingFutures ??= loadFuturesOnce(days).finally(() => { loadingFutures = undefined; });
    return loadingFutures;
  };

  /** 要用到的那幾檔（沒給是全部）的清單還沒有就先讀；讀不到回錯誤。只要期貨的不等股票。 */
  const ensureKnown = async (ids?: readonly InstrumentId[]): Promise<{ ok: true } | { ok: false; error: AdapterError }> => {
    // 清單讀不到不是那一檔的問題：回 disconnected（不然 404 會變成「不認得這一檔」、整天不再訂）；超過限制照實回。
    const failure = (e: { ok: false; error: AdapterError }) => (e.error.code === 'rateLimited' ? e : fail('disconnected', 'contract list unavailable'));
    const wanted = ids?.filter((id) => futures && FUTURE_IDS.has(id)) ?? [];
    if (futures && wanted.some((id) => !byId.has(id))) {
      const result = await loadFutures(futures);
      if (!result.ok && wanted.length === ids!.length) return failure(result);
    }
    if (ids?.length && wanted.length === ids.length) return { ok: true };
    const listed = () => [...byId.values()].some((k) => !k.future);
    if (listed()) return { ok: true };
    const result = await load();
    if (!result.ok) return failure(result);
    return listed() ? { ok: true } : fail('disconnected', 'empty contract list');
  };

  const lookup = (instrument: InstrumentId): Known | undefined => byId.get(instrument);
  // 指數帶 region（第 0 段的試讀這樣帶、1 分 K 查得到）；股票照第 8 段握手時的寫法不帶。
  const ref = (k: Known): WireContractRef => (k.future ? { security_type: 'FUT', exchange: k.exchange, code: k.code, region: 'TW', target_code: k.future.month } : k.securityType === 'IND' ? { security_type: 'IND', exchange: k.exchange, code: k.code, region: 'TW' } : { security_type: 'STK', exchange: k.exchange, code: k.code });
  // 訂閱照第 0 段試讀的寫法：不帶 region（股票、指數都一樣）；指數只有 Quote（推播 quote_idx）。
  const subscribeBody = (k: Known | UsEntry, kind: LiveKind): WireSubscribe | ReturnType<NonNullable<typeof us>['subscribeBody']> => (k.us ? us!.subscribeBody(k, kind) : {
    security_type: k.securityType, exchange: k.exchange, code: k.code, quote_type: k.securityType === 'IND' ? 'Quote' : kind === 'trade' ? 'Tick' : 'BidAsk', intraday_odd: false,
    ...(k.future ? { target_code: k.future.month } : {}),
  });

  /** 重送這幾個（送的當下已經退訂的跳過）；回傳還要再送的。 */
  const resubscribe = async (keys: readonly string[]): Promise<string[]> => {
    const failed: string[] = [];
    for (const key of keys) {
      if (!running) return failed;
      if (!subs.has(key)) continue;
      await slot();
      if (!running) return failed;
      const entry = subs.get(key);
      if (!entry) continue;
      const result = await client.post<unknown>('/api/v1/stream/subscribe', subscribeBody(entry.k, entry.kind));
      if (result.ok) { refused.delete(key); continue; }
      const code = adapterError(result.error).error.code;
      if (code === 'unknownInstrument' || code === 'quotaExceeded' || code === 'invalidRequest') {
        // 期貨每個月換約都要重訂一次，新的月份剛好訂不到不能就此不訂。
        if (!entry.k.us && entry.k.future) failed.push(key);
        else { subs.delete(key); refused.delete(key); }
        note([{ code: 'resubscribe.rejected', message: '' }]);
      } else {
        // 美股訂不到不擋台股：先放著，等一下再試（重送時排在最後，台股的都送完了）。
        if (entry.k.us) { if (!refused.has(key)) refused.set(key, options.systemNow()); scheduleUs(); } else failed.push(key);
        note([{ code: 'resubscribe.failed', message: '' }]);
      }
    }
    // 只剩期貨訂不到（不管來源回什麼）：再試幾輪；還是不行、或本來就訂不到，就不擋股票，看換約時順便再試。
    if (running && failed.length && failed.every((key) => { const k = subs.get(key)?.k; return k && !k.us && k.future; }) && (failed.every((key) => refused.has(key)) || ++futuresRefusals >= FUTURES_REFUSALS)) {
      for (const key of failed) if (!refused.has(key)) refused.set(key, options.systemNow());
      if (monthTimer !== undefined) { timers.clearTimeout(monthTimer); monthTimer = undefined; }
      scheduleMonths(futures!);
      return [];
    }
    return failed;
  };

  /** 期貨的一筆成交：時間不對的不送；這一天的參考價和已知的不一樣就先送新的。 */
  const onFuturesTick = (days: MarketDays, t: WireFuturesTick, k: Known & { future: Future }, list: Warning[]) => {
    const trade = toFuturesTrade(t, k.instrument, list);
    if (!trade) return;
    const now = options.systemNow();
    if (trade.ts > now + FUTURES_AHEAD_MICROS) { list.push({ code: 'futures.time-ahead', message: '' }); return; }
    if (!trade.trial) {
      const session = days.at(trade.ts);
      if (!session) { list.push({ code: 'futures.off-session', message: '' }); return; }
      k.future.lastTrade = Math.max(k.future.lastTrade, trade.ts);
      const price = session.tradingDay >= days.current(now) ? futuresReference(t.close, t.price_chg, t.chg_type) : undefined;
      const known = k.future.reference;
      if (price !== undefined && (known?.tradingDay !== session.tradingDay || known.price !== price)) {
        const reference: FuturesReference = { tradingDay: session.tradingDay, price };
        k.future.reference = reference;
        options.emit(futuresDay(k.instrument, reference, trade.ts));
      }
      if (trade.cumVolume !== undefined) {
        const price = (value: string | undefined) => wirePrice(value, k.tickRule, []);
        const day = k.future.totals.add(trade.ts, { volume: trade.cumVolume, turnover: trade.cumTurnover, open: price(t.open), high: price(t.high) ?? trade.price, low: price(t.low) ?? trade.price });
        trade.cumVolume = day.volume;
        if (day.turnover !== undefined) trade.cumTurnover = day.turnover;
      }
    }
    emitLive(trade);
  };

  /** 美股的買賣價：同一次讀到的好幾筆，每一檔只留最後一筆（一秒兩百多筆，一筆一筆換算很花 CPU）；這一次讀完才換算。 */
  const usBooks = new Map<string, string>();
  const flushUsBooks = () => {
    const list = [...usBooks.values()];
    usBooks.clear();
    // 這裡已經不在讀推播的那一層：丟出去沒有人接，伺服器會整個停掉。
    if (running) for (const data of list) try { onEvent({ event: SSE_US_BIDASK, data }, true); } catch {
      // 一秒兩百多筆：只在第一次寫 log，不帶內容。
      if (!warnings.has('us.book-failed')) options.log?.warn('sinopac.us-book', { state: 'failed' });
      note([{ code: 'us.book-failed', message: '' }]);
    }
  };

  const onEvent = (event: { event: string; data: string }, latest = false) => {
    if (event.event === SSE_US_BIDASK && !latest) {
      if (!us) return;
      const code = /"code"\s*:\s*"([^"]{1,20})"/.exec(event.data)?.[1];
      if (code !== undefined) {
        if (!usBooks.size) queueMicrotask(flushUsBooks);
        usBooks.set(code, event.data);
        return;
      }
    }
    let value: unknown;
    try { value = JSON.parse(event.data); } catch { note([{ code: 'sse.format', message: '' }]); return; }
    if (event.event === SSE_US_TICK || event.event === SSE_US_BIDASK) {
      const data = us?.live(event.event, value);
      if (data) emitLive(data);
      return;
    }
    const list: Warning[] = [];
    if (event.event === SSE_INDEX) {
      const q = value as WireQuoteIdx;
      const k = known.get(q.code);
      if (!k || k.securityType !== 'IND') return;
      const trade = toIndexTrade(q, k.instrument, list);
      // 別天的不送（訂上時可能先補送上一筆；第 1 輪審查第 7 點）：會被當成今天的成交，蓋掉快照的開高低
      // 和轉接器的時鐘比，不和商品資料的日期比：換日後商品資料還是前一天的時候，今天的照送（第 2 輪審查 N2）。
      if (trade && localParts(trade.ts, 'TWSE').day !== localParts(options.systemNow(), 'TWSE').day) { note([...list, { code: 'index.other-day', message: '' }]); return; }
      note(list);
      if (trade) emitLive(trade);
    } else if (event.event === SSE_TICK) {
      const t = value as WireTick;
      const k = known.get(t.code);
      if (!k || k.securityType !== 'STK') return;
      const trade = toTrade(t, k.exchange, k.lotSize, k.tickRule, list);
      note(list);
      if (trade) emitLive(trade);
    } else if (event.event === SSE_BIDASK) {
      const b = value as WireBidAsk;
      const k = known.get(b.code);
      if (!k || k.securityType !== 'STK') return;
      const book = toBook(b, k.exchange, k.lotSize, k.tickRule, list);
      note(list);
      if (book) emitLive(book);
    } else if (futures && (event.event === SSE_FUTURES_TICK || event.event === SSE_FUTURES_BIDASK)) {
      const k = known.get((value as { code: string }).code);
      if (!k?.future) return;
      if (event.event === SSE_FUTURES_TICK) onFuturesTick(futures, value as WireFuturesTick, k as Known & { future: Future }, list);
      else {
        const book = toFuturesBook(value as WireFuturesBidAsk, k.instrument, list);
        if (book && book.ts > options.systemNow() + FUTURES_AHEAD_MICROS) list.push({ code: 'futures.time-ahead', message: '' });
        else if (book) emitLive(book);
      }
      note(list);
    }
  };

  const retry = () => {
    if (!running) return;
    const wait = reconnectMs;
    reconnectMs = Math.min(RECONNECT_MAX_MS, reconnectMs * 2);
    reconnectTimer = timers.setTimeout(() => { reconnectTimer = undefined; void checkMode().then(connect); }, wait);
  };
  const connect = (checked: ModeCheck) => {
    if (!running || closeStream) return;
    if (checked !== 'ok') {
      // 模式不對時 checkMode 已經告訴核心 down；連不到時是重連中。
      if (checked === 'unreachable') status('reconnecting');
      retry();
      return;
    }
    const settle = (stream: () => void, keys: readonly string[]) => {
      void resubscribe(keys).then((failed) => {
        if (!running || closeStream !== stream) return;
        if (failed.length === 0) { settled = true; reconnectMs = RECONNECT_FIRST_MS; status('connected'); return; }
        status('reconnecting');
        const wait = reconnectMs;
        reconnectMs = Math.min(RECONNECT_MAX_MS, reconnectMs * 2);
        resubscribeTimer = timers.setTimeout(() => { resubscribeTimer = undefined; settle(stream, failed); }, wait);
      });
    };
    let marketInChunk = false;
    let quietChunks = 0;
    const clearSilence = () => { if (silenceTimer !== undefined) { timers.clearTimeout(silenceTimer); silenceTimer = undefined; } };
    const armSilence = () => {
      clearSilence();
      if (!heartbeatSeen) return;
      silenceTimer = timers.setTimeout(() => {
        silenceTimer = undefined;
        if (closeStream !== stream) return;
        note([{ code: 'sse.silent', message: '' }]);
        stream();
      }, silenceMs);
    };
    const stream: () => void = client.stream('/api/v1/stream/data', (event) => {
      if (reconnectMs !== RECONNECT_FIRST_MS) reconnectMs = RECONNECT_FIRST_MS;
      if (MARKET_EVENTS.has(event.event)) marketInChunk = true;
      options.onRaw?.(event);
      onEvent(event);
    }, () => {
      clearSilence();
      if (closeStream === stream) closeStream = undefined;
      settled = false;
      if (resubscribeTimer !== undefined) { timers.clearTimeout(resubscribeTimer); resubscribeTimer = undefined; }
      if (!running) return;
      status('reconnecting');
      retry();
    }, () => { armSilence(); futuresRefusals = 0; settle(stream, [...subs.keys()].sort((a, b) => Number(isUs(a)) - Number(isUs(b)))); }, () => {
      if (!marketInChunk && ++quietChunks >= 2) heartbeatSeen = true;
      marketInChunk = false;
      armSilence();
    });
    closeStream = stream;
  };

  // shioaji 和永豐斷線時，本機的 SSE 不斷、心跳照樣來：問 health 才知道。恢復中 → reconnecting；恢復了 → 重開 SSE（重送訂閱，
  // 全部送完才說 connected），核心照「斷線」處理交接分鐘與缺口。問不到 health 不改狀態（程序本身的死活由 source.ts 管）。
  const checkHealth = async () => {
    healthTimer = undefined;
    if (!running) return;
    const health = await client.get<{ session_recovering?: unknown } | null>('/api/v1/health');
    // 回 JSON 的 null 也不丟例外：這裡在計時器裡，丟了沒人接（再審 R1）。
    // 503 是「不健康」：內文說在恢復（或看不懂）就算斷了；說沒在恢復的（登入過期、1.8.1 起還有連線的旗標沒立起來）不知道是不是
    // 真的斷了：連著的不說斷了，重連中的先不說恢復了。一直這樣就不再等（UNHEALTHY_MAX）：重開串流，交給核心用真的資料判斷。
    let recovering: unknown;
    let unhealthy = false;
    if (health.ok) recovering = health.value?.session_recovering;
    else if (health.error.kind === 'http' && health.error.status === 503) {
      if (health.error.recovering === false) unhealthy = true;
      else recovering = true;
    }
    if (!running) return;
    if (unhealthy) {
      if (++unhealthyChecks === 1) options.log?.warn('sinopac.upstream', { state: 'unhealthy' });
      note([{ code: 'upstream.unhealthy', message: '' }]);
      if (upstreamDown && unhealthyChecks >= UNHEALTHY_MAX) recovering = false;
    } else if (health.ok || recovering === true) unhealthyChecks = 0;
    if (typeof recovering === 'boolean') {
      if (recovering && !upstreamDown) {
        upstreamDown = true;
        options.log?.warn('sinopac.upstream', { state: 'recovering' });
        note([{ code: 'upstream.recovering', message: '' }]);
        // 問到之前就收不到了：K 棒從最後一筆行情停收，不然跨過整分時，前一分鐘的半根會被當成完整的。
        const now = options.systemNow();
        status('reconnecting', refusedSince(), now - lastLive <= LAST_LIVE_MICROS ? Math.min(lastLive, now) : now);
      } else if (!recovering && upstreamDown) {
        upstreamDown = false;
        options.log?.info('sinopac.upstream', { state: unhealthy ? 'given-up' : 'recovered' });
        if (closeStream) closeStream();
        else if (reconnectTimer === undefined) void checkMode().then(connect);
      }
    }
    healthTimer = timers.setTimeout(() => { void checkHealth(); }, healthMs);
  };

  /**
   * 重連時訂不到的期貨（或美股）再試一次；訂到了就說它從那時起斷過，核心照斷線補。股票還在重訂時不試：這時說連上了會說早了。
   * 美股可能有很多檔：全部試完才說一次（從最早的那時起），不然每一檔都讓台股也跟著說一次重連、美股各補一次 K。
   */
  const retryRefused = async (venue: 'TAIFEX' | typeof US_VENUE) => {
    const back: string[] = [];
    const first = closeStream;
    for (const [key, since] of [...refused]) {
      if (isUs(key) !== (venue === US_VENUE)) continue;
      const entry = subs.get(key);
      if (!entry) { refused.delete(key); continue; }
      const stream = closeStream;
      if (!running || !stream || !settled) return;
      if (entry.k.us) await slot();
      const result = await client.post<unknown>('/api/v1/stream/subscribe', subscribeBody(entry.k, entry.kind));
      if (!result.ok || closeStream !== stream || !refused.has(key)) continue;
      if (entry.k.us) { back.push(key); continue; }
      refused.delete(key);
      if (entry.kind !== 'trade') continue;
      status('reconnecting', { [venue]: since });
      status('connected');
    }
    // 中途又斷了：留在 refused 裡，重連時一起說。試的途中退訂的已經不在裡面。
    if (!back.length || !running || !settled || closeStream !== first) return;
    const trades = back.flatMap((key) => { const since = refused.get(key); return refused.delete(key) && since !== undefined && key.endsWith('|trade') ? [since] : []; });
    if (!trades.length) return;
    status('reconnecting', { [US_VENUE]: Math.min(...trades) });
    status('connected');
  };
  const scheduleUs = () => {
    usTimer ??= timers.setTimeout(() => {
      usTimer = undefined;
      void retryRefused(US_VENUE).then(() => { if (running && [...refused.keys()].some(isUs)) scheduleUs(); });
    }, US_RETRY_MS);
  };
  /** 期貨換約了沒：訂著才看，只查那一檔的商品資料。 */
  const checkMonths = async (days: MarketDays) => {
    monthTimer = undefined;
    await retryRefused('TAIFEX');
    for (const entry of FUTURES) {
      const old = byId.get(entry.instrument)?.future;
      if (!old || !liveCodes('FUT').has(futuresCode(entry))) continue;
      await fillTotals(days, entry, ref(byId.get(entry.instrument)!), old.totals);
      const found = await futureInfo(entry);
      const current = byId.get(entry.instrument)?.future;
      // 參考價不帶過去：新的月份有自己的，第一筆成交或核心重查時補。
      if (running && found.ok && current && found.month !== current.month && canSwitchNow(days, current)) setFuture(days, entry, found.month, undefined);
    }
    if (running) scheduleMonths(days);
  };
  const scheduleMonths = (days: MarketDays) => {
    if (monthTimer !== undefined) return;
    const now = options.systemNow();
    const today = days.current(now);
    const next = days.startsAt(days.next(today)) - MONTH_NEAR_MICROS;
    const near = [...refused.keys()].some((key) => !isUs(key)) || now >= next || now < days.startsAt(today) + MONTH_NEAR_MICROS;
    const wait = near ? MONTH_CHECK_NEAR_MS : Math.max(1_000, Math.min(MONTH_CHECK_MS, (next - now) / 1000));
    monthTimer = timers.setTimeout(() => { void checkMonths(days); }, wait);
  };
  const liveCodes = (type: WireSecurityType) => { const codes = new Set<string>(); for (const { k } of subs.values()) if (k.securityType === type) codes.add(k.code); return codes; };

  /** 查一次期貨的 1 分 K（日曆日，頭尾都含）。 */
  const futuresKbars = async (days: MarketDays, contract: WireContractRef, instrument: InstrumentId, start: string, end: string): Promise<AdapterResult<Bar[]>> => {
    const body: WireKBarsRequest = { contract, start, end };
    const result = await client.post<WireKBars>('/api/v1/data/kbars', body);
    if (!result.ok) return adapterError(result.error);
    const list: Warning[] = [];
    const bars = toFuturesBars(instrument, result.value, days, list);
    note(list);
    return { ok: true, value: bars };
  };
  /** 期貨的歷史 K：來源照日曆日切，一個交易日從前一晚的夜盤開始，所以往前多查到那一天，再只留要的那幾個交易日。 */
  const futuresBars = async (days: MarketDays, contract: WireContractRef, request: HistoryBarRequest): Promise<AdapterResult<Bar[]>> => {
    const out: Bar[] = [];
    const last = request.end;
    // 往前多查的那幾天可能讓一次超過上限：分段查。
    for (let start = days.sessions(request.start)[0]!.opensOn; start <= last; start = addDays(start, KBARS_MAX_DAYS)) {
      const until = addDays(start, KBARS_MAX_DAYS - 1);
      const got = await futuresKbars(days, contract, request.instrument, start, until < last ? until : last);
      if (!got.ok) return got;
      out.push(...got.value.filter((b) => b.tradingDay >= request.start && b.tradingDay <= request.end));
    }
    return { ok: true, value: out };
  };

  return {
    source: SOURCE,
    get mode() { return mode; },
    get harness() { return harness; },
    get unlocked() { return unlocked; },
    get warnings() { return warnings; },
    get liveIndexes() { return liveCodes('IND'); },
    get liveFutures() { return liveCodes('FUT'); },
    get liveUs() { return new Set([...subs.values()].flatMap(({ k }) => (k.us ? [k.instrument] : []))); },

    liveKinds(instrument: InstrumentId): readonly LiveKind[] | undefined {
      return INDEX_IDS.has(instrument) ? ['trade'] : undefined;
    },

    start() {
      if (running) return;
      running = true;
      void checkMode().then(connect);
      healthTimer = timers.setTimeout(() => { void checkHealth(); }, healthMs);
      if (futures) scheduleMonths(futures);
    },
    recover() {
      if (!running) return;
      note([{ code: 'recover.stream', message: '' }]);
      // 關掉 SSE：關掉的處理會說重連中、照間隔重連、重送訂閱（還沒連上、正在等重連的，不用再做）。
      closeStream?.();
    },
    stop() {
      running = false;
      // 上一個 shioaji 的結果不留給下一個。
      mode = 'unknown';
      harness = '';
      unlocked = false;
      stops++;
      if (reconnectTimer !== undefined) timers.clearTimeout(reconnectTimer);
      if (resubscribeTimer !== undefined) timers.clearTimeout(resubscribeTimer);
      if (silenceTimer !== undefined) timers.clearTimeout(silenceTimer);
      silenceTimer = undefined;
      if (healthTimer !== undefined) timers.clearTimeout(healthTimer);
      healthTimer = undefined;
      if (monthTimer !== undefined) timers.clearTimeout(monthTimer);
      monthTimer = undefined;
      if (usTimer !== undefined) timers.clearTimeout(usTimer);
      usTimer = undefined;
      upstreamDown = false;
      unhealthyChecks = 0;
      reconnectTimer = undefined;
      resubscribeTimer = undefined;
      closeStream?.();
      closeStream = undefined;
    },

    async subscribe(instrument: InstrumentId, kind: LiveKind): Promise<AdapterResult<void>> {
      if (mode !== 'ok' && (await checkMode()) !== 'ok') return fail(mode === 'mismatch' || mode === 'unlocked' ? 'notSupported' : 'disconnected', `mode ${mode}`);
      const ready = us && isUs(instrument) ? await us.ensure([instrument]) : await ensureKnown([instrument]);
      if (!ready.ok) return ready;
      const k = us && isUs(instrument) ? us.entry(instrument) : lookup(instrument);
      if (!k) return fail('unknownInstrument', 'not in the contract list');
      if (k.securityType === 'IND' && kind === 'book') return fail('notSupported', 'an index has no order book');
      const turn = subscribeSlot();
      // 自己的限速排滿了（不是來源拒絕）：告訴核心一個時間窗之後再試，不算來源出錯。
      if (!turn) return { ok: false, error: { code: 'rateLimited', message: 'subscribe queue full', retryAfterMs: limit.windowMs } };
      await turn;
      const result = await client.post<unknown>('/api/v1/stream/subscribe', subscribeBody(k, kind));
      if (!result.ok) return adapterError(result.error);
      // 訂的期間剛好換約：訂到的是舊的月份，請核心再試一次。
      if (!k.us && k.future && lookup(instrument)?.future?.month !== k.future.month) return fail('disconnected', 'contract month changed');
      subs.set(`${instrument}|${kind}`, { k, kind });
      return { ok: true, value: undefined };
    },
    async unsubscribe(instrument: InstrumentId, kind: LiveKind): Promise<void> {
      subs.delete(`${instrument}|${kind}`);
      refused.delete(`${instrument}|${kind}`);
      const k = us && isUs(instrument) ? us.entry(instrument) : lookup(instrument);
      // 停了（關機）：shioaji 跟著結束，不用一個一個退（排在限速後面只會讓關機多等）。指數的五檔本來就沒訂。
      if (!k || !running || (k.securityType === 'IND' && kind === 'book')) return;
      await slot();
      await client.post<unknown>('/api/v1/stream/unsubscribe', subscribeBody(k, kind));
    },

    async instruments(): Promise<AdapterResult<Listed>> {
      const today = localParts(options.systemNow(), 'TWSE').day;
      // 期貨 15:00 換日也會來查：股票那一份已經是今天的就直接用，不再一檔一檔讀兩千多次（期貨開盤要等它）。
      const kept = futures && stockList && stockList.days.filter((d) => d.tradingDay === today).length >= stockList.instruments.length * STOCKS_CURRENT ? stockList : undefined;
      const result: AdapterResult<Listed> = kept ? { ok: true, value: kept } : await load();
      // 空的清單是 shioaji 還在登入、還沒下載好商品資料：回「還沒連上」讓核心等一下再查；回空的會讓排程器整天停掉查詢。
      if (result.ok && result.value.instruments.length === 0) return fail('disconnected', 'empty contract list');
      if (!futures || !result.ok) return result;
      // 期貨讀不到：股票是剛讀的就先回股票的；股票早就有了的（這一次是期貨要的）照實說失敗，核心很快會再查。
      const more = await loadFutures(futures);
      if (!more.ok) return kept ? more : result;
      return { ok: true, value: { instruments: [...result.value.instruments, ...more.value.instruments], days: [...result.value.days, ...more.value.days] } };
    },

    async catalog(venue: Venue): Promise<AdapterResult<CatalogEntry[]>> {
      return us && venue === US_VENUE ? us.catalog() : fail('notSupported', 'no catalog for this venue');
    },
    async details(requests: readonly DetailRequest[]): Promise<AdapterResult<AdapterDetails>> {
      return us && requests.every((r) => isUs(r.instrument)) ? us.details(requests) : fail('notSupported', 'no details for this venue');
    },

    async snapshots(asked?: readonly InstrumentId[]): Promise<AdapterResult<Snapshot[]>> {
      // 美股自己一批（核心本來就一個市場一個市場問）；混在一起問的，美股那一批出錯不拖累別的。
      const american = us ? asked?.filter(isUs) ?? [] : [];
      if (us && american.length && american.length === asked!.length) return us.snapshots(american);
      const instruments = american.length ? asked!.filter((id) => !isUs(id)) : asked;
      const ready = await ensureKnown(instruments);
      if (!ready.ok) return ready;
      const targets = instruments ? instruments.map(lookup).filter((k): k is Known => k !== undefined) : [...byId.values()];
      // 指定了商品卻一個都不認得：回錯誤，不回空的（空的結果會被當成每日流量用完、停掉當天的查詢）。
      if (instruments && instruments.length > 0 && targets.length === 0) return fail('unknownInstrument', 'not in the contract list');
      const out: Snapshot[] = [];
      // 指數另外一批、排在最後（第 0 段試過快照收指數，沒試過和股票混在一批）：指數那一批出錯只記 warnings，
      // 股票的照回；只問指數、指數又出錯時照實回錯誤。
      const stocks = targets.filter((k) => k.securityType === 'STK');
      const indexes = targets.filter((k) => k.securityType === 'IND');
      const batches: { batch: Known[]; index: boolean }[] = [];
      for (let i = 0; i < stocks.length; i += SNAPSHOT_MAX) batches.push({ batch: stocks.slice(i, i + SNAPSHOT_MAX), index: false });
      if (indexes.length) batches.push({ batch: indexes, index: true });
      // 期貨也自己一批，出錯時和指數一樣處理。
      const contracts = targets.filter((k) => k.future);
      if (contracts.length) batches.push({ batch: contracts, index: true });
      for (const { batch, index } of batches) {
        const result = await client.post<WireSnapshot[]>('/api/v1/data/snapshots', { contracts: batch.map(ref) });
        const shapeOk = result.ok && Array.isArray(result.value);
        if (index && !shapeOk && stocks.length > 0) { note([{ code: 'snapshot.index-failed', message: '' }]); continue; }
        if (!result.ok) return adapterError(result.error);
        if (!Array.isArray(result.value)) { note([{ code: 'snapshot.shape', message: '' }]); return fail('disconnected', 'snapshot response is not a list'); }
        const list: Warning[] = [];
        for (const s of result.value) {
          if (s.region !== undefined && s.region !== 'TW') continue;
          const k = known.get(s.code);
          if (!k) continue;
          if (k.future) {
            const snap = toFuturesSnapshot(s, k.instrument, k.future.reference, futures!, list);
            if (!snap) continue;
            const day = k.future.totals.add(snap.ts, snap as Snapshot & { turnover: number | undefined });
            snap.volume = day.volume;
            if (day.turnover !== undefined) snap.turnover = day.turnover;
            // 日盤的快照，來源的開高低只有日盤的：換成整個交易日的。夜盤的開盤價不知道（沒收到過）就不帶。
            if (day.combined) for (const field of ['open', 'high', 'low'] as const) if (day[field] === undefined) delete snap[field]; else snap[field] = day[field];
            out.push(snap);
            continue;
          }
          // 快照沒有交易日的欄位：照它的時間算（休市日的表沒排到的休市日，回的是前一天收盤的，就算成前一天）。
          const draft = toSnapshot(s, k.tradingDay, k.referencePrice, k.lotSize, k.tickRule, list);
          if (!draft) continue;
          const day = localParts(draft.ts, 'TWSE').day;
          if (day === k.tradingDay) { out.push(draft); continue; }
          // 商品資料是別天的（換日那一刻 shioaji 還是前一天的、之後會不會自己換 💡 還不知道，或休市日的表沒排到的休市日）：參考價不能用那一天的。
          // 有成交時用成交價減漲跌反推這一天的。反推不出來的標成兩個日子裡早的那一個（核心只收今天的，不會拿去用：商品資料是前一天的、
          // 快照是今天的，標前一天；商品資料是今天的、快照是更早的（開盤前、今天還沒成交），標快照那一天）。
          // 也不整筆丟掉：全部丟掉時回空的，會被當成流量用完、停掉當天的查詢。
          const reference = draft.last !== undefined && Number.isFinite(s.change_price)
            ? wirePrice(Math.round((s.close - s.change_price) * 100) / 100, k.tickRule, list) : undefined;
          if (reference !== undefined && reference > 0) out.push({ ...draft, tradingDay: day, referencePrice: reference });
          else { note([{ code: 'snapshot.reference-stale', message: '' }]); out.push(day < k.tradingDay ? { ...draft, tradingDay: day } : draft); }
        }
        note(list);
      }
      if (us && american.length) {
        const more = await us.snapshots(american);
        if (more.ok) out.push(...more.value); else note([{ code: 'us.snapshot-failed', message: '' }]);
      }
      // 只問指數或期貨、一列都沒換出來：回錯誤，不回空的（空的會被當成每日流量用完、停掉當天的查詢；第 1 輪審查第 6 點）。
      if (stocks.length === 0 && out.length === 0) return fail('disconnected', 'no snapshot');
      return { ok: true, value: out };
    },

    async historyBars(request: HistoryBarRequest): Promise<AdapterResult<Bar[]>> {
      if (request.interval !== '1m') return fail('notSupported', 'only 1m');
      if (us && isUs(request.instrument)) return request.start <= request.end ? us.historyBars(request) : fail('invalidRequest', 'start after end');
      const span = (Date.parse(`${request.end}T00:00:00Z`) - Date.parse(`${request.start}T00:00:00Z`)) / 86_400_000 + 1;
      if (!(span >= 1)) return fail('invalidRequest', 'start after end');
      if (span > KBARS_MAX_DAYS) return fail('rangeTooLong', `at most ${KBARS_MAX_DAYS} days`);
      const near = futures && FUTURES.find((e) => e.next === request.instrument);
      if (near) {
        // 次月連續：不在商品清單裡，每次先問它現在對應哪個月份（結算日 15:00 後就換了）
        const entry = { ...near, instrument: near.next };
        const found = await futureInfo(entry);
        return found.ok ? futuresBars(futures!, { security_type: 'FUT', exchange: 'TAIFEX', code: futuresCode(entry), region: 'TW', target_code: found.month }, request) : found;
      }
      const ready = await ensureKnown([request.instrument]);
      if (!ready.ok) return ready;
      const k = lookup(request.instrument);
      if (!k) return fail('unknownInstrument', 'not in the contract list');
      if (k.future) return futuresBars(futures!, ref(k), request);
      const body: WireKBarsRequest = { contract: ref(k), start: request.start, end: request.end };
      const result = await client.post<WireKBars>('/api/v1/data/kbars', body);
      if (!result.ok) return adapterError(result.error);
      const list: Warning[] = [];
      const bars = toBars(request.instrument, k.tickRule, result.value, k.lotSize, (ts) => localParts(ts, 'TWSE').day, list);
      note(list);
      return { ok: true, value: bars };
    },

    async usage(): Promise<AdapterResult<SourceUsage>> {
      const result = await client.get<WireUsage>('/api/v1/auth/usage');
      return result.ok ? { ok: true, value: toUsage(result.value) } : adapterError(result.error);
    },
  };
}
