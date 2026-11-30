// 訂閱與額度（docs/tasks/skeleton.md 3a 第 2 點）。
// - 每種用途向來源訂什麼：自選股的每一列只訂成交（裝置只收那一檔的快照）；正在看的、最近看過的、預先載入的訂成交與五檔。
// - 同一檔不管幾台裝置要，向來源只訂一次；最後一台不要了，保留 💡 5 分鐘（系統時鐘）再退訂。保留期間又有人要，不重訂、不換世代。
// - 額度以向來源訂的個數算（成交與五檔各算一個）。照優先順序分：正在看的、自選股、最近看過的、預先載入，最後是保留中的。
//   同一類裡最近用過的先拿，同樣久的照自選股的順序；不夠時從最低的一類裡最久沒用的開始退，正在看的不會被比它低的擠掉。
// - 額度取說明書的 quotas、使用者的設定（只能調小）與轉接器執行時回報的（訂閱被拒絕 quotaExceeded 時，以當時訂到的個數為準）。
// - 拿不到即時訂閱的那一檔是「快照」模式：畫面用快照並標出來（第 5 段）。
import type { Adapter, InstrumentId, LiveKind, Micros } from '@istock/sdk';
import type { Logger } from './log.ts';
import type { Timers } from './scheduler.ts';

export type Purpose = 'viewing' | 'watchlist' | 'recent' | 'preload';
export const PURPOSES: readonly Purpose[] = ['viewing', 'watchlist', 'recent', 'preload'];
const RANK: Record<Purpose, number> = { viewing: 0, watchlist: 1, recent: 2, preload: 3 };
const RETAINED_RANK = 4;
/** 用途要向來源訂哪些。 */
export const KINDS_FOR: Record<Purpose, readonly LiveKind[]> = { viewing: ['trade', 'book'], watchlist: ['trade'], recent: ['trade', 'book'], preload: ['trade', 'book'] };

export type Mode = 'realtime' | 'snapshot';

export interface SubscriptionEvents {
  /** 向來源新訂到一個（不是從保留中接回來的）：核心換世代、開始收 K 棒。at 是行情時鐘。 */
  onStarted(instrument: InstrumentId, kind: LiveKind): void;
  /** 向來源退訂了：核心停掉那一檔的 K 棒。 */
  onStopped(instrument: InstrumentId, kind: LiveKind): void;
  /** 一檔的模式變了（即時或快照）。 */
  onMode?(instrument: InstrumentId, mode: Mode | undefined): void;
}

export interface SubscriptionManagerOptions {
  adapter: Pick<Adapter, 'subscribe' | 'unsubscribe'>;
  /** 額度：說明書的 quotas 與使用者的設定取小的。 */
  limit: number;
  /** 系統時鐘（epoch 微秒）。 */
  systemNow: () => Micros;
  timers?: Timers;
  /** 💡 沒人要之後保留多久（系統時鐘，微秒），預設 5 分鐘。 */
  retentionMicros?: number;
  events: SubscriptionEvents;
  log?: Logger | undefined;
}

type UnitState = 'pending' | 'active';
interface Unit {
  instrument: InstrumentId;
  kind: LiveKind;
  state: UnitState;
  /** 沒人要之後，保留到這個時間（系統時鐘）。 */
  retainUntil?: Micros | undefined;
}

export interface SubscriptionManager {
  /** 這台裝置這個用途要的那幾檔（整份換掉）。 */
  setDemand(device: string, purpose: Purpose, instruments: readonly InstrumentId[]): void;
  removeDevice(device: string): void;
  /** 自選股的順序（所有群組照順序接起來）：同樣久沒用時照這個順序。 */
  setWatchlistOrder(instruments: readonly InstrumentId[]): void;
  /** 一檔的模式；沒人要就是 undefined。 */
  mode(instrument: InstrumentId): Mode | undefined;
  /** 向來源訂著的（含保留中的、還在等回應的）。 */
  units(): { instrument: InstrumentId; kind: LiveKind; state: UnitState; retained: boolean }[];
  /** 額度變了（使用者改設定、轉接器回報）。 */
  setLimit(limit: number): void;
  readonly limit: number;
  /** 保留時間到了的退訂。 */
  tick(): void;
  /** 等還在送的訂閱與退訂都有回應（測試用）。 */
  settled(): Promise<void>;
  /** 換日、來源重連後一律重新訂（核心呼叫；保留中的直接退）。 */
  stop(): Promise<void>;
}

const unitKey = (instrument: InstrumentId, kind: LiveKind) => `${instrument}|${kind}`;

export function createSubscriptionManager(options: SubscriptionManagerOptions): SubscriptionManager {
  const retention = options.retentionMicros ?? 5 * 60 * 1_000_000;
  let limit = options.limit;
  /** 裝置 → 用途 → 那幾檔。 */
  const demands = new Map<string, Map<Purpose, Set<InstrumentId>>>();
  const lastUsed = new Map<InstrumentId, Micros>();
  let watchlistIndex = new Map<InstrumentId, number>();
  const units = new Map<string, Unit>();
  /** 轉接器拒絕過的（沒有這一檔）：不再重試。 */
  const rejected = new Set<InstrumentId>();
  const modes = new Map<InstrumentId, Mode>();
  const inflight = new Set<Promise<unknown>>();
  let stopped = false;

  const track = <T>(promise: Promise<T>) => {
    inflight.add(promise);
    void promise.finally(() => inflight.delete(promise));
    return promise;
  };

  /** 每個 (商品, 種類) 現在的需求：最高的優先順序。 */
  const wanted = () => {
    const out = new Map<string, { instrument: InstrumentId; kind: LiveKind; rank: number }>();
    for (const byPurpose of demands.values()) {
      for (const [purpose, set] of byPurpose) {
        for (const instrument of set) {
          if (rejected.has(instrument)) continue;
          for (const kind of KINDS_FOR[purpose]) {
            const key = unitKey(instrument, kind);
            const rank = RANK[purpose];
            const current = out.get(key);
            if (!current || rank < current.rank) out.set(key, { instrument, kind, rank });
          }
        }
      }
    }
    return out;
  };

  const demanded = (instrument: InstrumentId) => {
    for (const byPurpose of demands.values()) for (const set of byPurpose.values()) if (set.has(instrument)) return true;
    return false;
  };

  const updateModes = () => {
    const seen = new Set<InstrumentId>();
    for (const byPurpose of demands.values()) for (const set of byPurpose.values()) for (const instrument of set) seen.add(instrument);
    for (const instrument of new Set([...seen, ...modes.keys()])) {
      const unit = units.get(unitKey(instrument, 'trade'));
      const mode: Mode | undefined = !seen.has(instrument) ? undefined : unit?.state === 'active' ? 'realtime' : 'snapshot';
      if (modes.get(instrument) === mode) continue;
      if (mode) modes.set(instrument, mode); else modes.delete(instrument);
      options.events.onMode?.(instrument, mode);
    }
  };

  const unsubscribe = (unit: Unit) => {
    units.delete(unitKey(unit.instrument, unit.kind));
    const wasActive = unit.state === 'active';
    track(options.adapter.unsubscribe(unit.instrument, unit.kind)).catch((error: unknown) => options.log?.error('subscriptions.unsubscribe-failed', error, { instrument: unit.instrument, kind: unit.kind }));
    if (wasActive) options.events.onStopped(unit.instrument, unit.kind);
  };

  const subscribe = (instrument: InstrumentId, kind: LiveKind) => {
    const unit: Unit = { instrument, kind, state: 'pending' };
    const key = unitKey(instrument, kind);
    units.set(key, unit);
    track(options.adapter.subscribe(instrument, kind)).then((result) => {
      if (units.get(key) !== unit) {
        // 等回應的時候已經不要了：訂到的話馬上退掉。
        if (result.ok) track(options.adapter.unsubscribe(instrument, kind)).catch(() => {});
        return;
      }
      if (result.ok) {
        unit.state = 'active';
        options.events.onStarted(instrument, kind);
      } else {
        units.delete(key);
        if (result.error.code === 'quotaExceeded') {
          // 以轉接器回報的為準：額度就是現在訂到的個數。
          const active = [...units.values()].filter((u) => u.state === 'active').length;
          options.log?.warn('subscriptions.quota-reported', { limit: active });
          limit = Math.min(limit, active);
        } else if (result.error.code === 'unknownInstrument') {
          rejected.add(instrument);
        } else {
          options.log?.warn('subscriptions.subscribe-failed', { instrument, kind, code: result.error.code });
        }
      }
      recompute();
    }, (error: unknown) => {
      if (units.get(key) === unit) units.delete(key);
      options.log?.error('subscriptions.subscribe-threw', error, { instrument, kind });
      updateModes();
    });
  };

  /** 重新分額度：照順序排好，前 limit 個要訂著，其餘的退掉。 */
  function recompute() {
    if (stopped) return;
    const now = options.systemNow();
    const want = wanted();
    const candidates: { instrument: InstrumentId; kind: LiveKind; rank: number }[] = [...want.values()];
    // 沒人要、還在保留時間裡的，排在最後。
    for (const [key, unit] of units) {
      if (want.has(key)) { unit.retainUntil = undefined; continue; }
      unit.retainUntil ??= now + retention;
      if (unit.retainUntil > now) candidates.push({ instrument: unit.instrument, kind: unit.kind, rank: RETAINED_RANK });
    }
    candidates.sort((a, b) => a.rank - b.rank
      || (lastUsed.get(b.instrument) ?? 0) - (lastUsed.get(a.instrument) ?? 0)
      || (watchlistIndex.get(a.instrument) ?? Infinity) - (watchlistIndex.get(b.instrument) ?? Infinity)
      || (a.instrument < b.instrument ? -1 : a.instrument > b.instrument ? 1 : 0)
      || (a.kind === b.kind ? 0 : a.kind === 'trade' ? -1 : 1));
    const keep = new Set(candidates.slice(0, Math.max(0, limit)).map((c) => unitKey(c.instrument, c.kind)));
    for (const [key, unit] of [...units]) if (!keep.has(key)) unsubscribe(unit);
    for (const c of candidates) {
      const key = unitKey(c.instrument, c.kind);
      if (keep.has(key) && !units.has(key)) subscribe(c.instrument, c.kind);
    }
    updateModes();
  }

  return {
    setDemand(device, purpose, instruments) {
      let byPurpose = demands.get(device);
      if (!byPurpose) { byPurpose = new Map(); demands.set(device, byPurpose); }
      const set = new Set(instruments);
      byPurpose.set(purpose, set);
      if (purpose === 'viewing' || purpose === 'recent') {
        const now = options.systemNow();
        for (const instrument of set) if (purpose === 'viewing' || !lastUsed.has(instrument)) lastUsed.set(instrument, now);
      }
      recompute();
    },
    removeDevice(device) {
      demands.delete(device);
      recompute();
    },
    setWatchlistOrder(instruments) {
      watchlistIndex = new Map();
      instruments.forEach((instrument, index) => { if (!watchlistIndex.has(instrument)) watchlistIndex.set(instrument, index); });
      recompute();
    },
    mode: (instrument) => modes.get(instrument),
    units: () => [...units.values()].map((u) => ({ instrument: u.instrument, kind: u.kind, state: u.state, retained: u.retainUntil !== undefined && !demanded(u.instrument) })),
    setLimit(next) {
      limit = next;
      recompute();
    },
    get limit() { return limit; },
    tick() {
      const now = options.systemNow();
      for (const unit of units.values()) if (unit.retainUntil !== undefined && unit.retainUntil <= now) { recompute(); return; }
    },
    async settled() {
      while (inflight.size) await Promise.allSettled([...inflight]);
    },
    async stop() {
      stopped = true;
      for (const unit of [...units.values()]) unsubscribe(unit);
      await Promise.allSettled([...inflight]);
    },
  };
}
