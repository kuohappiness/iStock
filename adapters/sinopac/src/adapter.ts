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
import { localParts } from '@istock/sdk';
import type { Adapter, AdapterError, AdapterResult, Bar, HistoryBarRequest, Instrument, InstrumentDay, InstrumentId, LiveKind, MarketData, Micros, RecoverRequest, Snapshot, SourceUsage } from '@istock/sdk';
import type { ClientError, ShioajiClient } from './client.ts';
import {
  indexCode, INDEXES, SOURCE, SSE_BIDASK, SSE_INDEX, SSE_TICK, toBars, toBook, toIndexInstrument, toIndexTrade, toInstrument, toSnapshot, toTrade, toUsage, wirePrice,
} from './wire.ts';
import type {
  IndexEntry, Warning, WireBidAsk, WireSecurityType, WireContractBase, WireContractInfo, WireContractRef, WireContractsPage, WireExchange, WireInfo, WireKBars, WireKBarsRequest,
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
/** 多久問一次 shioaji 的 /api/v1/health（不用金鑰）：它和永豐的連線斷了時 `session_recovering` 是 true（2026-12-07 在基準機上關掉網路，5 秒內就變 true）。
 *  本機的 SSE 不會斷、心跳照樣來，所以沉默偵測看不出來。 */
export const HEALTH_MS = 5_000;
/** 訂閱與退訂的請求：每 SUBSCRIBE_WINDOW_MS 最多 SUBSCRIBE_PER_WINDOW 個（永豐有請求頻率的限制；Shioaji Pro 重送時每 5 秒 40 個）。 */
export const SUBSCRIBE_PER_WINDOW = 40;
export const SUBSCRIBE_WINDOW_MS = 5_000;

export type ModeCheck = 'unknown' | 'ok' | 'mismatch' | 'unlocked' | 'unreachable';

/** /api/v1/info 說下單鎖開著：執行中有在擋（enabled）、模擬與正式都擋（mode all）、密鑰是經標準輸入給的（bootstrap one_shot_ipc）。 */
export function harnessLocked(info: WireInfo): boolean {
  const h = info.agent_harness;
  return h?.enabled === true && h.mode === 'all' && h.bootstrap === 'one_shot_ipc';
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
  subscribeLimit?: { perWindow: number; windowMs: number };
}

export interface SinopacAdapter extends Adapter {
  /** 最近一次確認模式的結果。 */
  readonly mode: ModeCheck;
  /** 最近一次讀到的下單鎖狀態（describeHarness；還沒讀過是空字串）。 */
  readonly harness: string;
  /** 換算有問題、沒送出的筆數（依代碼分）。 */
  readonly warnings: ReadonlyMap<string, number>;
  /** 訂著成交的指數，永豐的代號（試讀指令 index-probe 看：有就不自己訂、退訂時留著這幾檔，免得退掉核心訂的）。 */
  readonly liveIndexes: ReadonlySet<string>;
  /** 一定有（不是選填）：包它的來源、伺服器都要轉交，核心才知道指數只有成交（第 1 輪審查第 1 點）。 */
  liveKinds(instrument: InstrumentId): readonly LiveKind[] | undefined;
  /** 重開 SSE、重送訂閱（核心看出行情停了卻沒斷線時）。 */
  recover(request: RecoverRequest): void;
}

interface Known {
  /** 標準代號。 */
  instrument: InstrumentId;
  securityType: WireSecurityType;
  exchange: WireExchange; code: string; lotSize: number; tickRule: string; referencePrice: number; tradingDay: string;
}

/** 指數的標準代號（liveKinds 不用等商品清單就答得出來）。 */
const INDEX_IDS: ReadonlySet<InstrumentId> = new Set(INDEXES.map((e) => e.instrument));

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
  /** 永豐的代號 → 這一檔（推播與快照的回應用代號找）；byId：標準代號 → 這一檔。 */
  const known = new Map<string, Known>();
  const byId = new Map<InstrumentId, Known>();
  /** 訂著的（商品|種類）：SSE 重新連上時重送。 */
  const subs = new Map<string, { k: Known; kind: LiveKind }>();
  let loading: Promise<AdapterResult<{ instruments: Instrument[]; days: InstrumentDay[] }>> | undefined;
  const warnings = new Map<string, number>();
  let mode: ModeCheck = 'unknown';
  let harness = '';
  let modeChecking: Promise<ModeCheck> | undefined;
  let closeStream: (() => void) | undefined;
  let reconnectTimer: unknown;
  let resubscribeTimer: unknown;
  let reconnectMs = RECONNECT_FIRST_MS;
  let running = false;
  /** shioaji 說它和永豐的連線在恢復中（health 的 session_recovering）。 */
  let upstreamDown = false;
  let healthTimer: unknown;
  const healthMs = options.healthMs ?? HEALTH_MS;

  const note = (list: Warning[]) => { for (const w of list) warnings.set(w.code, (warnings.get(w.code) ?? 0) + 1); };
  const status = (state: 'connected' | 'reconnecting' | 'down') => {
    // shioaji 還在恢復和永豐的連線時，本機的 SSE 接好了也不算連上。
    if (state === 'connected' && upstreamDown) return;
    for (const venue of ['TWSE', 'TPEX'] as const) options.emit({ type: 'sourceStatus', v: 0, source: SOURCE, ts: options.systemNow(), venue, state });
  };

  const checkMode = (): Promise<ModeCheck> => {
    modeChecking ??= (async () => {
      const info = await client.get<WireInfo>('/api/v1/info');
      // 回應不是物件（例如 JSON 的 null）當成連不到：不然下一行丟例外，沒有人接（xhigh 補審）。
      if (!info.ok || typeof info.value !== 'object' || info.value === null) mode = 'unreachable';
      else if (info.value.simulation !== options.expectSimulation) mode = 'mismatch';
      else mode = harnessLocked(info.value) ? 'ok' : 'unlocked';
      // 連不到時清掉：不印上一個程序的狀態（第 2 輪 N6）。
      harness = mode === 'unreachable' || !info.ok ? '' : describeHarness(info.value);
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
    const commit = () => {
      known.clear();
      byId.clear();
      for (const k of fresh) { known.set(k.code, k); byId.set(k.instrument, k); }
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
  /** 清單是空的就先讀；讀不到回錯誤。 */
  const ensureKnown = async (): Promise<{ ok: true } | { ok: false; error: AdapterError }> => {
    if (known.size > 0) return { ok: true };
    const result = await load();
    // 清單讀不到不是那一檔的問題：回 disconnected（不然 404 會變成「不認得這一檔」、整天不再訂）；超過限制照實回。
    if (!result.ok) return result.error.code === 'rateLimited' ? result : fail('disconnected', 'contract list unavailable');
    return known.size > 0 ? { ok: true } : fail('disconnected', 'empty contract list');
  };

  const lookup = (instrument: InstrumentId): Known | undefined => byId.get(instrument);
  // 指數帶 region（第 0 段的試讀這樣帶、1 分 K 查得到）；股票照第 8 段握手時的寫法不帶。
  const ref = (k: Known): WireContractRef => (k.securityType === 'IND' ? { security_type: 'IND', exchange: k.exchange, code: k.code, region: 'TW' } : { security_type: 'STK', exchange: k.exchange, code: k.code });
  // 訂閱照第 0 段試讀的寫法：不帶 region（股票、指數都一樣）；指數只有 Quote（推播 quote_idx）。
  const subscribeBody = (k: Known, kind: LiveKind): WireSubscribe => ({
    security_type: k.securityType, exchange: k.exchange, code: k.code, quote_type: k.securityType === 'IND' ? 'Quote' : kind === 'trade' ? 'Tick' : 'BidAsk', intraday_odd: false,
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
      if (result.ok) continue;
      const code = adapterError(result.error).error.code;
      if (code === 'unknownInstrument' || code === 'quotaExceeded' || code === 'invalidRequest') {
        subs.delete(key);
        note([{ code: 'resubscribe.rejected', message: '' }]);
      } else {
        failed.push(key);
        note([{ code: 'resubscribe.failed', message: '' }]);
      }
    }
    return failed;
  };

  const onEvent = (event: { event: string; data: string }) => {
    let value: unknown;
    try { value = JSON.parse(event.data); } catch { note([{ code: 'sse.format', message: '' }]); return; }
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
      if (trade) options.emit(trade);
    } else if (event.event === SSE_TICK) {
      const t = value as WireTick;
      const k = known.get(t.code);
      if (!k || k.securityType !== 'STK') return;
      const trade = toTrade(t, k.exchange, k.lotSize, k.tickRule, list);
      note(list);
      if (trade) options.emit(trade);
    } else if (event.event === SSE_BIDASK) {
      const b = value as WireBidAsk;
      const k = known.get(b.code);
      if (!k || k.securityType !== 'STK') return;
      const book = toBook(b, k.exchange, k.lotSize, k.tickRule, list);
      note(list);
      if (book) options.emit(book);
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
        if (failed.length === 0) { reconnectMs = RECONNECT_FIRST_MS; status('connected'); return; }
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
      if (event.event === SSE_TICK || event.event === SSE_BIDASK || event.event === SSE_INDEX) marketInChunk = true;
      options.onRaw?.(event);
      onEvent(event);
    }, () => {
      clearSilence();
      if (closeStream === stream) closeStream = undefined;
      if (resubscribeTimer !== undefined) { timers.clearTimeout(resubscribeTimer); resubscribeTimer = undefined; }
      if (!running) return;
      status('reconnecting');
      retry();
    }, () => { armSilence(); settle(stream, [...subs.keys()]); }, () => {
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
    if (running && health.ok && typeof health.value?.session_recovering === 'boolean') {
      const recovering = health.value.session_recovering;
      if (recovering && !upstreamDown) {
        upstreamDown = true;
        note([{ code: 'upstream.recovering', message: '' }]);
        status('reconnecting');
      } else if (!recovering && upstreamDown) {
        upstreamDown = false;
        if (closeStream) closeStream();
        else if (reconnectTimer === undefined) void checkMode().then(connect);
      }
    }
    if (running) healthTimer = timers.setTimeout(() => { void checkHealth(); }, healthMs);
  };

  return {
    source: SOURCE,
    get mode() { return mode; },
    get harness() { return harness; },
    get warnings() { return warnings; },
    get liveIndexes() { const codes = new Set<string>(); for (const { k } of subs.values()) if (k.securityType === 'IND') codes.add(k.code); return codes; },

    liveKinds(instrument: InstrumentId): readonly LiveKind[] | undefined {
      return INDEX_IDS.has(instrument) ? ['trade'] : undefined;
    },

    start() {
      if (running) return;
      running = true;
      void checkMode().then(connect);
      healthTimer = timers.setTimeout(() => { void checkHealth(); }, healthMs);
    },
    recover() {
      if (!running) return;
      note([{ code: 'recover.stream', message: '' }]);
      // 關掉 SSE：關掉的處理會說重連中、照間隔重連、重送訂閱（還沒連上、正在等重連的，不用再做）。
      closeStream?.();
    },
    stop() {
      running = false;
      if (reconnectTimer !== undefined) timers.clearTimeout(reconnectTimer);
      if (resubscribeTimer !== undefined) timers.clearTimeout(resubscribeTimer);
      if (silenceTimer !== undefined) timers.clearTimeout(silenceTimer);
      silenceTimer = undefined;
      if (healthTimer !== undefined) timers.clearTimeout(healthTimer);
      healthTimer = undefined;
      upstreamDown = false;
      reconnectTimer = undefined;
      resubscribeTimer = undefined;
      closeStream?.();
      closeStream = undefined;
    },

    async subscribe(instrument: InstrumentId, kind: LiveKind): Promise<AdapterResult<void>> {
      if (mode !== 'ok' && (await checkMode()) !== 'ok') return fail(mode === 'mismatch' || mode === 'unlocked' ? 'notSupported' : 'disconnected', `mode ${mode}`);
      const ready = await ensureKnown();
      if (!ready.ok) return ready;
      const k = lookup(instrument);
      if (!k) return fail('unknownInstrument', 'not in the contract list');
      if (k.securityType === 'IND' && kind === 'book') return fail('notSupported', 'an index has no order book');
      const turn = subscribeSlot();
      // 自己的限速排滿了（不是來源拒絕）：告訴核心一個時間窗之後再試，不算來源出錯。
      if (!turn) return { ok: false, error: { code: 'rateLimited', message: 'subscribe queue full', retryAfterMs: limit.windowMs } };
      await turn;
      const result = await client.post<unknown>('/api/v1/stream/subscribe', subscribeBody(k, kind));
      if (!result.ok) return adapterError(result.error);
      subs.set(`${instrument}|${kind}`, { k, kind });
      return { ok: true, value: undefined };
    },
    async unsubscribe(instrument: InstrumentId, kind: LiveKind): Promise<void> {
      subs.delete(`${instrument}|${kind}`);
      const k = lookup(instrument);
      // 停了（關機）：shioaji 跟著結束，不用一個一個退（排在限速後面只會讓關機多等）。指數的五檔本來就沒訂。
      if (!k || !running || (k.securityType === 'IND' && kind === 'book')) return;
      await slot();
      await client.post<unknown>('/api/v1/stream/unsubscribe', subscribeBody(k, kind));
    },

    async instruments(): Promise<AdapterResult<{ instruments: Instrument[]; days: InstrumentDay[] }>> {
      const result = await load();
      // 空的清單是 shioaji 還在登入、還沒下載好商品資料：回「還沒連上」讓核心等一下再查；回空的會讓排程器整天停掉查詢。
      if (result.ok && result.value.instruments.length === 0) return fail('disconnected', 'empty contract list');
      return result;
    },

    async snapshots(instruments?: readonly InstrumentId[]): Promise<AdapterResult<Snapshot[]>> {
      const ready = await ensureKnown();
      if (!ready.ok) return ready;
      const targets = instruments ? instruments.map(lookup).filter((k): k is Known => k !== undefined) : [...known.values()];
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
      // 只問指數、一列都沒換出來：回錯誤，不回空的（空的會被當成每日流量用完、停掉當天的查詢；第 1 輪審查第 6 點）。
      if (stocks.length === 0 && out.length === 0) return fail('disconnected', 'no index snapshot');
      return { ok: true, value: out };
    },

    async historyBars(request: HistoryBarRequest): Promise<AdapterResult<Bar[]>> {
      if (request.interval !== '1m') return fail('notSupported', 'only 1m');
      const span = (Date.parse(`${request.end}T00:00:00Z`) - Date.parse(`${request.start}T00:00:00Z`)) / 86_400_000 + 1;
      if (!(span >= 1)) return fail('invalidRequest', 'start after end');
      if (span > KBARS_MAX_DAYS) return fail('rangeTooLong', `at most ${KBARS_MAX_DAYS} days`);
      const ready = await ensureKnown();
      if (!ready.ok) return ready;
      const k = lookup(request.instrument);
      if (!k) return fail('unknownInstrument', 'not in the contract list');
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
