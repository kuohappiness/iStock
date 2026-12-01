// 永豐的轉接器（docs/tasks/skeleton.md 6a 第 3 點）：連本機的 `shioaji` 程式，把它的格式換成標準格式（wire.ts）。
// - 訂閱之前先讀 GET /api/v1/info（不用認證）確認模式是預期的那一個（simulation 欄位）；不是就不訂、狀態寫出來（mode）。
//   SSE 斷線重連之後再確認一次。
// - 快照每次最多 500 檔、歷史只查 1 分 K（一次最多 30 天）；兩種都由核心的排程器排（這裡不自己重試）。
// - 即時資料從一條 SSE 收（tick_stk、bidask_stk）；斷了照 💡 1、2、4…最多 30 秒再連，狀態用 sourceStatus 告訴核心。
// - 換算有問題的那一筆不送，記在 warnings（計數，不帶內容）。
import { localParts } from '@istock/sdk';
import type { Adapter, AdapterError, AdapterResult, Bar, HistoryBarRequest, Instrument, InstrumentDay, InstrumentId, LiveKind, MarketData, Micros, Snapshot, SourceUsage } from '@istock/sdk';
import type { ClientError, ShioajiClient } from './client.ts';
import {
  SOURCE, SSE_BIDASK, SSE_TICK, exchangeOf, toBars, toBook, toInstrument, toSnapshot, toTrade, toUsage,
} from './wire.ts';
import type {
  Warning, WireBidAsk, WireContract, WireContractRef, WireContractsPage, WireExchange, WireInfo, WireKBars, WireKBarsRequest,
  WireSnapshotsResponse, WireSubscribe, WireTick, WireUsage,
} from './wire.ts';
import { parseInstrumentId } from '@istock/sdk';

export const SNAPSHOT_MAX = 500;
const CONTRACT_PAGE = 500;
const KBARS_MAX_DAYS = 30;
const RECONNECT_FIRST_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

export type ModeCheck = 'unknown' | 'ok' | 'mismatch' | 'unreachable';

export interface SinopacAdapterOptions {
  client: ShioajiClient;
  /** 預期的模式：骨架接行情用正式模式（第 8 段），開發與測試用模擬模式。 */
  expectSimulation: boolean;
  emit(data: MarketData): void;
  systemNow: () => Micros;
  timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
}

export interface SinopacAdapter extends Adapter {
  /** 最近一次確認模式的結果。 */
  readonly mode: ModeCheck;
  /** 換算有問題、沒送出的筆數（依代碼分）。 */
  readonly warnings: ReadonlyMap<string, number>;
}

interface Known { exchange: WireExchange; code: string; lotSize: number; tickRule: string; referencePrice: number; tradingDay: string }

const fail = (code: AdapterError['code'], message: string): { ok: false; error: AdapterError } => ({ ok: false, error: { code, message } });

/** HTTP 的錯誤換成轉接器的錯誤（不帶請求與回應的內容）。 */
function adapterError(error: ClientError): { ok: false; error: AdapterError } {
  if (error.kind === 'http') {
    if (error.status === 429) return fail('rateLimited', 'rate limited');
    if (error.code === 'SUBSCRIPTION_LIMIT') return fail('quotaExceeded', 'subscription limit');
    if (error.status === 404 || error.code === 'CONTRACT_NOT_FOUND') return fail('unknownInstrument', 'unknown contract');
    if (error.status === 400 || error.status === 422) return fail('invalidRequest', `HTTP ${error.status}`);
    return fail('disconnected', `HTTP ${error.status}`);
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
  const known = new Map<string, Known>();
  const warnings = new Map<string, number>();
  let mode: ModeCheck = 'unknown';
  let modeChecking: Promise<ModeCheck> | undefined;
  let closeStream: (() => void) | undefined;
  let reconnectTimer: unknown;
  let reconnectMs = RECONNECT_FIRST_MS;
  let running = false;

  const note = (list: Warning[]) => { for (const w of list) warnings.set(w.code, (warnings.get(w.code) ?? 0) + 1); };
  const status = (state: 'connected' | 'reconnecting' | 'down') => {
    for (const venue of ['TWSE', 'TPEX'] as const) options.emit({ type: 'sourceStatus', v: 0, source: SOURCE, ts: options.systemNow(), venue, state });
  };

  const checkMode = (): Promise<ModeCheck> => {
    modeChecking ??= (async () => {
      const info = await client.get<WireInfo>('/api/v1/info');
      if (!info.ok) mode = 'unreachable';
      else mode = info.value.simulation === options.expectSimulation ? 'ok' : 'mismatch';
      if (mode === 'mismatch') status('down');
      return mode;
    })().finally(() => { modeChecking = undefined; });
    return modeChecking;
  };

  const lookup = (instrument: InstrumentId): Known | undefined => {
    const { venue, symbol } = parseInstrumentId(instrument);
    const k = known.get(symbol);
    return k && exchangeOf(venue) === k.exchange ? k : undefined;
  };
  const ref = (k: Known): WireContractRef => ({ security_type: 'STK', exchange: k.exchange, code: k.code });

  const onEvent = (event: { event: string; data: string }) => {
    let value: unknown;
    try { value = JSON.parse(event.data); } catch { note([{ code: 'sse.format', message: '' }]); return; }
    const list: Warning[] = [];
    if (event.event === SSE_TICK) {
      const t = value as WireTick;
      const k = known.get(t.code);
      if (!k) return;
      const trade = toTrade(t, k.exchange, k.lotSize, k.tickRule, list);
      note(list);
      if (trade) options.emit(trade);
    } else if (event.event === SSE_BIDASK) {
      const b = value as WireBidAsk;
      const k = known.get(b.code);
      if (!k) return;
      const book = toBook(b, k.exchange, k.lotSize, k.tickRule, list);
      note(list);
      if (book) options.emit(book);
    }
  };

  const connect = () => {
    if (!running) return;
    closeStream = client.stream('/api/v1/stream/data', (event) => {
      if (reconnectMs !== RECONNECT_FIRST_MS) reconnectMs = RECONNECT_FIRST_MS;
      onEvent(event);
    }, (error) => {
      closeStream = undefined;
      if (!running) return;
      status(error ? 'reconnecting' : 'reconnecting');
      const wait = reconnectMs;
      reconnectMs = Math.min(RECONNECT_MAX_MS, reconnectMs * 2);
      reconnectTimer = timers.setTimeout(() => { reconnectTimer = undefined; void checkMode().then(connect); }, wait);
    });
    status('connected');
  };

  return {
    source: SOURCE,
    get mode() { return mode; },
    get warnings() { return warnings; },

    start() {
      if (running) return;
      running = true;
      void checkMode().then(connect);
    },
    stop() {
      running = false;
      if (reconnectTimer !== undefined) timers.clearTimeout(reconnectTimer);
      closeStream?.();
      closeStream = undefined;
    },

    async subscribe(instrument: InstrumentId, kind: LiveKind): Promise<AdapterResult<void>> {
      if (mode !== 'ok' && (await checkMode()) !== 'ok') return fail(mode === 'mismatch' ? 'notSupported' : 'disconnected', `mode ${mode}`);
      const k = lookup(instrument);
      if (!k) return fail('unknownInstrument', 'not in the contract list');
      const body: WireSubscribe = { ...ref(k), quote_type: kind === 'trade' ? 'tick' : 'bidask', intraday_odd: false };
      const result = await client.post<unknown>('/api/v1/stream/subscribe', body);
      return result.ok ? { ok: true, value: undefined } : adapterError(result.error);
    },
    async unsubscribe(instrument: InstrumentId, kind: LiveKind): Promise<void> {
      const k = lookup(instrument);
      if (!k) return;
      const body: WireSubscribe = { ...ref(k), quote_type: kind === 'trade' ? 'tick' : 'bidask', intraday_odd: false };
      await client.post<unknown>('/api/v1/stream/unsubscribe', body);
    },

    async instruments(): Promise<AdapterResult<{ instruments: Instrument[]; days: InstrumentDay[] }>> {
      const contracts: WireContract[] = [];
      for (let page = 1; ; page++) {
        const result = await client.get<WireContractsPage>('/api/v1/data/contracts', { security_type: 'STK', page, page_size: CONTRACT_PAGE });
        if (!result.ok) return adapterError(result.error);
        contracts.push(...result.value.contracts);
        if (result.value.contracts.length < CONTRACT_PAGE || contracts.length >= result.value.total) break;
      }
      const ts = options.systemNow();
      const instruments: Instrument[] = [];
      const days: InstrumentDay[] = [];
      known.clear();
      for (const c of contracts) {
        const converted = toInstrument(c, ts);
        note(converted.warnings);
        instruments.push(converted.instrument);
        if (!converted.day) continue;
        days.push(converted.day);
        known.set(c.code, { exchange: c.exchange, code: c.code, lotSize: converted.instrument.lotSize, tickRule: converted.instrument.tickRule, referencePrice: converted.day.referencePrice, tradingDay: converted.day.tradingDay });
      }
      return { ok: true, value: { instruments, days } };
    },

    async snapshots(instruments?: readonly InstrumentId[]): Promise<AdapterResult<Snapshot[]>> {
      const targets = instruments ? instruments.map(lookup).filter((k): k is Known => k !== undefined) : [...known.values()];
      const out: Snapshot[] = [];
      for (let i = 0; i < targets.length; i += SNAPSHOT_MAX) {
        const batch = targets.slice(i, i + SNAPSHOT_MAX);
        const result = await client.post<WireSnapshotsResponse>('/api/v1/data/snapshots', { contracts: batch.map(ref) });
        if (!result.ok) return adapterError(result.error);
        const list: Warning[] = [];
        for (const s of result.value.snapshots) {
          const k = known.get(s.code);
          if (!k) continue;
          // 快照沒有交易日的欄位：照它的時間算（休市日的表沒排到的休市日，回的是前一天收盤的，就算成前一天）。
          const draft = toSnapshot(s, k.tradingDay, k.referencePrice, k.lotSize, k.tickRule, list);
          if (!draft) continue;
          const day = localParts(draft.ts, 'TWSE').day;
          out.push(day === k.tradingDay ? draft : { ...draft, tradingDay: day });
        }
        note(list);
      }
      return { ok: true, value: out };
    },

    async historyBars(request: HistoryBarRequest): Promise<AdapterResult<Bar[]>> {
      if (request.interval !== '1m') return fail('notSupported', 'only 1m');
      const span = (Date.parse(`${request.end}T00:00:00Z`) - Date.parse(`${request.start}T00:00:00Z`)) / 86_400_000 + 1;
      if (!(span >= 1)) return fail('invalidRequest', 'start after end');
      if (span > KBARS_MAX_DAYS) return fail('rangeTooLong', `at most ${KBARS_MAX_DAYS} days`);
      const k = lookup(request.instrument);
      if (!k) return fail('unknownInstrument', 'not in the contract list');
      const body: WireKBarsRequest = { security_type: 'STK', code: k.code, start: request.start, end: request.end };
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
