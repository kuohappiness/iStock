// 模擬行情的轉接器：照 @istock/sdk 的 Adapter 介面，產生的格式和真的轉接器一樣（docs/plans/core-formats.md 第 5 節）。
// 資料都是行情時鐘的函式：時鐘走到哪裡，就把那之前的資料推出去（pump）；同一個種子、設定與時間，推出去的一模一樣。
// 用設定打開的情境：斷線再重連、訂閱超過額度、快照與歷史回「超過限制」或空的結果（docs/tasks/skeleton.md 第 1 段）。
import { addDays, daysBetween, isTradingDayText, localParts, localToMicros, MICROS_PER_SECOND } from '@istock/sdk';
import type { Adapter, AdapterErrorCode, AdapterResult, Bar, HistoryBarRequest, InstrumentId, LiveKind, MarketClock, MarketData, MarketPhase, Micros, Snapshot, SourceStatus, SourceUsage, TradingDay } from '@istock/sdk';
import { applyTrade, createMarket, dayBar, emptyState, toSnapshot } from './market.ts';
import type { Market, SimConfig, SimEvent, SnapshotState } from './market.ts';
import { FIRST_DAY } from './universe.ts';
import type { SimCalendar, SimInstrument } from './universe.ts';

export interface SimAdapterConfig extends SimConfig {
  /** 模擬的訂閱上限（成交、五檔各算一個）。 */
  subscriptionLimit: number;
  /** 每個交易日在這個時間（台北時間 HH:MM:SS）斷線，seconds 秒後重連；斷線期間的資料收不到。 */
  disconnect?: { at: string; seconds: number };
  /**
   * 行情停住卻沒斷線（docs/tasks/stale-feed.md，2026-12-09 的樣子）：每個交易日從這個時間（台北時間 HH:MM:SS）起成交與五檔都不推、
   * 狀態照樣是連著，快照照常；收到第 recoverAfter 次（預設 1）recover() 之後恢復推送（之前停住的那段收不到）。
   * indexesFlow：指數照推（永豐的指數走另一條推播，股票停了指數可能還在推；大盤指數第 3 段沉默偵測只看股票用）。
   */
  stall?: { at: string; recoverAfter?: number; indexesFlow?: boolean };
  snapshotResult?: 'ok' | 'rateLimited' | 'empty' | 'disconnected';
  historyResult?: 'ok' | 'rateLimited' | 'empty';
  /**
   * 模擬永豐的使用限制（docs/tasks/skeleton.md〈永豐的使用限制〉），測試設小一點看查詢的排程守不守得住：
   * 快照與歷史 K 合計 windowSeconds 秒裡超過 windowCount 次、K 線歷史一天超過 historyPerDay 次，回「超過限制」；
   * 一天的流量超過 limitBytes，查詢回空的結果。不設就是永豐的數字（流量 500 MB、次數不限）。短時間窗用系統時鐘。
   */
  limits?: { windowCount?: number; windowSeconds?: number; historyPerDay?: number; limitBytes?: number };
}

export const DEFAULT_CONFIG: SimAdapterConfig = { seed: 1, instruments: 2000, scenario: 'normal', subscriptionLimit: 20 };

export interface SimAdapter extends Adapter {
  readonly clock: MarketClock;
  readonly market: Market;
  /** 把時鐘走到的地方之前的資料推出去；不是手動的時鐘時，start() 之後每 50 毫秒自己跑一次。 */
  pump(): void;
  /** 之後的快照查詢回什麼（測試用：讓刷新失敗，裝置上只有快照的那幾檔變舊，docs/tasks/skeleton.md 5-9）。 */
  setSnapshotResult(result: 'ok' | 'rateLimited' | 'empty' | 'disconnected'): void;
  /** 核心呼叫 recover() 的紀錄（測試看）。 */
  readonly recoveries: readonly { attempt: number; evidence: string; at: Micros }[];
  recover(request: { attempt: number; evidence: 'missed' | 'unreachable' }): void;
}

/** 永豐的每日流量最低一級是 500 MB（docs/tasks/skeleton.md〈永豐的使用限制〉）。 */
const LIMIT_BYTES = 500 * 1024 * 1024;
const HISTORY_MAX_DAYS = 30;

const err = <T>(code: AdapterErrorCode, message: string): AdapterResult<T> => ({ ok: false, error: { code, message } });

interface Subscription {
  instrument: SimInstrument;
  kinds: Set<LiveKind>;
  day: TradingDay | undefined;
  iterator: Generator<SimEvent> | undefined;
  next: SimEvent | undefined;
  /** 訂閱之前的資料不推。 */
  skipThrough: Micros;
}

/** 算全市場快照時，每算這麼久（毫秒）就讓出主執行緒一次：伺服器的事件迴圈延遲才不會跟著拉長（backlog 的技術債）。 */
const YIELD_EVERY_MS = 8;
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/** 某個時間點市場的階段（模擬行情一律照上市股票的時間）。 */
function phaseAt(calendar: SimCalendar, ts: Micros): MarketPhase {
  const { day, microsOfDay } = localParts(ts, 'SIM');
  if (!calendar.isTradingDay(day)) return 'closed';
  const minute = Math.floor(microsOfDay / (60 * MICROS_PER_SECOND));
  if (minute < 8 * 60) return 'closed';
  if (minute < 8 * 60 + 30) return 'preopen';
  if (minute < 9 * 60) return 'openingAuction';
  if (minute < 13 * 60 + 25) return 'continuous';
  if (minute < 13 * 60 + 30) return 'closingAuction';
  return 'closed';
}

export function createSimAdapter(options: { config: SimAdapterConfig; clock: MarketClock; emit: (data: MarketData) => void; systemNow?: () => number }): SimAdapter {
  const { config, clock, emit } = options;
  const market = createMarket(config);
  const calendar = market.calendar;
  const subscriptions = new Map<InstrumentId, Subscription>();
  const snapshotCache = new Map<InstrumentId, { day: TradingDay; iterator: Generator<SimEvent>; next: SimEvent | undefined; state: SnapshotState }>();
  let lastNow = -Infinity;
  let bytes = 0;
  /** 流量和 K 線歷史的次數照交易日算：來源每天早上 08:00 重新計算（〈永豐的使用限制〉）。 */
  let countedDay: TradingDay | undefined;
  let historyCount = 0;
  const queries: number[] = [];
  const systemNow = options.systemNow ?? Date.now;
  const limitBytes = config.limits?.limitBytes ?? LIMIT_BYTES;
  const rollCounters = () => {
    const day = localParts(clock.now() - 8 * 3600 * MICROS_PER_SECOND, 'SIM').day;
    if (day !== countedDay) { countedDay = day; bytes = 0; historyCount = 0; }
  };
  /** 快照與歷史 K 每查一次記一筆；超過限制回錯誤、流量用完回 'empty'。 */
  const admit = (kind: 'snapshot' | 'history'): 'ok' | 'rateLimited' | 'empty' => {
    rollCounters();
    const limits = config.limits;
    const now = systemNow();
    const window = (limits?.windowSeconds ?? 10) * 1000;
    while (queries.length && queries[0]! <= now - window) queries.shift();
    queries.push(now);
    if (kind === 'history') historyCount++;
    if (limits?.windowCount !== undefined && queries.length > limits.windowCount) return 'rateLimited';
    if (kind === 'history' && limits?.historyPerDay !== undefined && historyCount > limits.historyPerDay) return 'rateLimited';
    if (bytes >= limitBytes) return 'empty';
    return 'ok';
  };
  let timer: ReturnType<typeof setInterval> | undefined;

  const disconnectWindow = (day: TradingDay): [Micros, Micros] | undefined => {
    if (!config.disconnect) return undefined;
    const m = /^(\d{2}):(\d{2}):(\d{2})$/.exec(config.disconnect.at);
    if (!m) throw new Error(`斷線的時間要寫成 HH:MM:SS：${config.disconnect.at}`);
    const from = localToMicros('SIM', day, Number(m[1]), Number(m[2]), Number(m[3]));
    return [from, from + config.disconnect.seconds * MICROS_PER_SECOND];
  };
  const recoveries: { attempt: number; evidence: string; at: Micros }[] = [];
  /** 停住的那一天收到幾次 recover()、第幾次之後恢復的時間。 */
  let stallDay: TradingDay | undefined;
  let stallRecoveries = 0;
  let stallEnd: Micros | undefined;
  const stallAt = (() => {
    if (!config.stall) return undefined;
    const m = /^(\d{2}):(\d{2}):(\d{2})$/.exec(config.stall.at);
    if (!m) throw new Error(`停住的時間要寫成 HH:MM:SS：${config.stall.at}`);
    return [Number(m[1]), Number(m[2]), Number(m[3])] as const;
  })();
  const stalled = (ts: Micros) => {
    if (!stallAt) return false;
    const day = localParts(ts, 'SIM').day;
    if (ts < localToMicros('SIM', day, stallAt[0], stallAt[1], stallAt[2])) return false;
    return !(stallDay === day && stallEnd !== undefined && ts >= stallEnd);
  };
  const isDisconnected = (ts: Micros) => {
    const window = disconnectWindow(localParts(ts, 'SIM').day);
    return window !== undefined && ts >= window[0] && ts < window[1];
  };
  const isDropped = (ts: Micros) => stalled(ts) || isDisconnected(ts);
  const stateAt = (ts: Micros): SourceStatus['state'] => {
    const window = disconnectWindow(localParts(ts, 'SIM').day);
    if (!window || ts < window[0] || ts >= window[1]) return 'connected';
    return ts < window[0] + MICROS_PER_SECOND ? 'down' : 'reconnecting';
  };
  const subscriptionCount = () => [...subscriptions.values()].reduce((n, s) => n + s.kinds.size, 0);
  const status = (ts: Micros): SourceStatus => ({
    type: 'sourceStatus', v: 0, source: 'sim', ts, venue: 'SIM', state: stateAt(ts), phase: phaseAt(calendar, ts),
    usage: { subscriptions: subscriptionCount() },
  });

  /** (from, to] 之間狀態會變的時間點：每天的階段分界、斷線與重連。 */
  function statusChanges(from: Micros, to: Micros): Micros[] {
    const out: Micros[] = [];
    let day = localParts(from, 'SIM').day;
    const lastDay = localParts(to, 'SIM').day;
    for (let guard = 0; day <= lastDay && guard < 400; guard++) {
      const marks = [[0, 0], [8, 0], [8, 30], [9, 0], [13, 25], [13, 30]].map(([h, m]) => localToMicros('SIM', day, h!, m!));
      const window = disconnectWindow(day);
      if (window) marks.push(window[0], window[0] + MICROS_PER_SECOND, window[1]);
      for (const ts of marks) if (ts > from && ts <= to) out.push(ts);
      day = addDays(day, 1);
    }
    return out.sort((a, b) => a - b);
  }

  function ensureDay(sub: Subscription, day: TradingDay) {
    if (sub.day === day) return;
    sub.day = day;
    sub.iterator = calendar.isTradingDay(day) ? market.dayEvents(sub.instrument, day) : undefined;
    sub.next = sub.iterator?.next().value ?? undefined;
    while (sub.next && sub.next.ts <= sub.skipThrough) sub.next = sub.iterator!.next().value ?? undefined;
  }

  function pump() {
    const now = clock.now();
    if (now < lastNow) {
      // 手動的時鐘往回撥：重新開始，不推重複的資料。
      for (const sub of subscriptions.values()) { sub.day = undefined; sub.skipThrough = now; }
      lastNow = now;
      return;
    }
    const out: MarketData[] = [];
    if (lastNow === -Infinity) out.push(status(now));
    else for (const ts of statusChanges(lastNow, now)) out.push(status(ts));
    const day = localParts(now, 'SIM').day;
    for (const id of [...subscriptions.keys()].sort()) {
      const sub = subscriptions.get(id)!;
      ensureDay(sub, day);
      while (sub.next && sub.next.ts <= now) {
        const event = sub.next;
        sub.next = sub.iterator!.next().value ?? undefined;
        const flows = config.stall?.indexesFlow === true && sub.instrument.kind === 'index' && !isDisconnected(event.ts);
        if (sub.kinds.has(event.type) && (flows || !isDropped(event.ts))) out.push(event);
      }
    }
    lastNow = now;
    out.sort((a, b) => a.ts - b.ts);
    for (const data of out) emit(data);
  }

  function snapshotOf(inst: SimInstrument, now: Micros): Snapshot | undefined {
    let day = localParts(now, 'SIM').day;
    let until = now;
    if (!calendar.isTradingDay(day) || day < FIRST_DAY) {
      // 非交易日：上一個交易日收盤後的快照。
      do day = addDays(day, -1); while (!calendar.isTradingDay(day) && day >= FIRST_DAY);
      if (day < FIRST_DAY) return undefined;
      until = localToMicros('SIM', day, 23, 59, 59);
    }
    let cache = snapshotCache.get(inst.id);
    if (!cache || cache.day !== day || cache.state.ts > until) {
      const iterator = market.dayEvents(inst, day, { books: false });
      cache = { day, iterator, next: iterator.next().value ?? undefined, state: emptyState(localToMicros('SIM', day, 8, 0)) };
      snapshotCache.set(inst.id, cache);
    }
    while (cache.next && cache.next.ts <= until) {
      if (cache.next.type === 'trade') applyTrade(cache.state, cache.next);
      cache.next = cache.iterator.next().value ?? undefined;
    }
    return toSnapshot(market, inst, market.plan(inst, day), cache.state);
  }

  const counted = <T>(value: T): AdapterResult<T> => {
    rollCounters();
    bytes += JSON.stringify(value).length;
    return { ok: true, value };
  };

  function historyBars(request: HistoryBarRequest): AdapterResult<Bar[]> {
    const admitted = admit('history');
    if (config.historyResult === 'rateLimited' || admitted === 'rateLimited') return err('rateLimited', '模擬的「超過限制」');
    if (config.historyResult === 'empty' || admitted === 'empty') return { ok: true, value: [] };
    const inst = market.find(request.instrument);
    if (!inst) return err('unknownInstrument', `沒有這檔：${request.instrument}`);
    if (request.interval !== '1m' && request.interval !== '1d') return err('notSupported', `模擬行情的歷史 K 只有 1m 與 1d：${request.interval}`);
    if (!isTradingDayText(request.start) || !isTradingDayText(request.end) || request.end < request.start) return err('invalidRequest', '日期要寫成 YYYY-MM-DD，而且 start 不晚於 end');
    if (daysBetween(request.start, request.end) >= HISTORY_MAX_DAYS) return err('rangeTooLong', `一次最多 ${HISTORY_MAX_DAYS} 天`);
    const now = clock.now();
    const today = localParts(now, 'SIM').day;
    const bars: Bar[] = [];
    for (let day = request.start < FIRST_DAY ? FIRST_DAY : request.start; day <= request.end && day <= today; day = addDays(day, 1)) {
      if (!calendar.isTradingDay(day)) continue;
      if (request.interval === '1m') {
        for (const bar of market.minuteBars(inst, day)) if (day < today || (bar.ts <= now && bar.start + 60 * MICROS_PER_SECOND <= now)) bars.push({ ...bar, source: 'sim' });
      } else if (day < today || now >= market.closeAt(market.plan(inst, day))) {
        const bar = dayBar(market, inst, day);
        if (bar) bars.push(bar);
      }
    }
    return counted(bars);
  }

  return {
    source: 'sim',
    simulated: true,
    clock,
    market,
    pump,
    setSnapshotResult(result) { config.snapshotResult = result; },
    recoveries,
    recover(request) {
      const now = clock.now();
      recoveries.push({ ...request, at: now });
      const day = localParts(now, 'SIM').day;
      if (stallDay !== day) { stallDay = day; stallRecoveries = 0; stallEnd = undefined; }
      stallRecoveries++;
      if (config.stall && stallEnd === undefined && stallRecoveries >= (config.stall.recoverAfter ?? 1)) stallEnd = now;
    },
    start() {
      if (clock.kind === 'manual' || timer) return;
      timer = setInterval(pump, 50);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    liveKinds(instrument) {
      const inst = market.find(instrument);
      return inst?.kind === 'index' ? ['trade'] : undefined;
    },
    async subscribe(instrument, kind) {
      const inst = market.find(instrument);
      if (!inst) return err('unknownInstrument', `沒有這檔：${instrument}`);
      // 指數沒有五檔（liveKinds 只回成交，核心不會來要；直接呼叫的照實回）。
      if (inst.kind === 'index' && kind === 'book') return err('notSupported', `指數沒有五檔：${instrument}`);
      const sub = subscriptions.get(instrument);
      if (sub?.kinds.has(kind)) return { ok: true, value: undefined };
      if (subscriptionCount() >= config.subscriptionLimit) return err('quotaExceeded', `模擬的訂閱上限是 ${config.subscriptionLimit}`);
      const now = clock.now();
      if (sub) sub.kinds.add(kind);
      else subscriptions.set(instrument, { instrument: inst, kinds: new Set([kind]), skipThrough: Math.max(now, lastNow), day: undefined, iterator: undefined, next: undefined });
      return { ok: true, value: undefined };
    },
    async unsubscribe(instrument, kind) {
      const sub = subscriptions.get(instrument);
      if (!sub) return;
      sub.kinds.delete(kind);
      if (!sub.kinds.size) subscriptions.delete(instrument);
    },
    async instruments() {
      const now = clock.now();
      return counted(market.instrumentRecords(calendar.onOrAfter(localParts(now, 'SIM').day), now));
    },
    async snapshots(ids) {
      const admitted = admit('snapshot');
      if (config.snapshotResult === 'rateLimited' || admitted === 'rateLimited') return err('rateLimited', '模擬的「超過限制」');
      if (config.snapshotResult === 'empty' || admitted === 'empty') return { ok: true, value: [] };
      if (config.snapshotResult === 'disconnected') return err('disconnected', '模擬的「連不上」');
      const now = clock.now();
      const list: SimInstrument[] = [];
      for (const id of ids ?? market.instruments.map((i) => i.id)) {
        const inst = market.find(id);
        if (!inst) return err('unknownInstrument', `沒有這檔：${id}`);
        list.push(inst);
      }
      // 第一次算一檔要把它當天的逐筆從頭跑一次（2,000 檔約 5 秒），所以每算一小段就讓出主執行緒。
      const out: Snapshot[] = [];
      let since = performance.now();
      for (const inst of list) {
        const snapshot = snapshotOf(inst, now);
        if (snapshot) out.push(snapshot);
        if (performance.now() - since >= YIELD_EVERY_MS) { await yieldToEventLoop(); since = performance.now(); }
      }
      return counted(out);
    },
    async historyBars(request) {
      return historyBars(request);
    },
    async usage(): Promise<AdapterResult<SourceUsage>> {
      rollCounters();
      return { ok: true, value: { connections: 1, bytes, limitBytes, remainingBytes: Math.max(0, limitBytes - bytes) } };
    },
  };
}
