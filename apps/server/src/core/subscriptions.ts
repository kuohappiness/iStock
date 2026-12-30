// 訂閱與額度（docs/tasks/skeleton.md 3a 第 2 點）。
// - 每種用途向來源訂什麼：自選股的每一列只訂成交（裝置只收那一檔的快照）；正在看的、最近看過的、預先載入的訂成交與五檔。
// - 同一檔不管幾台裝置要，向來源只訂一次；最後一台不要了，保留 💡 5 分鐘（系統時鐘）再退訂。保留期間又有人要，不重訂、不換世代。
// - 到價提醒（第一批 4b 第 1 點）：伺服器自己持有的「提醒」用途，不屬於任何裝置、沒人看也不退訂，只訂成交。
// - 額度以向來源訂的個數算（成交與五檔各算一個）。照優先順序分：正在看的、提醒、自選股、最近看過的、預先載入，最後是保留中的。
//   同一類裡最近用過的先拿（自選股這一類例外，見下一行）；不夠時從最低的一類裡最久沒用的開始退，正在看的不會被比它低的擠掉。
//   自選股這一類不看最近用過（docs/tasks/watchlist-editing.md 3.3）：先分層（正在看的群組、一直即時的、自動的），
//   一層裡照群組的順序（自選股模組算好層與順序，setWatchlistOrder 帶進來）。
// - 額度取說明書的 quotas、使用者的設定（只能調小）與轉接器執行時回報的（訂閱被拒絕 quotaExceeded 時，以當時訂到的個數為準）。
// - 拿不到即時訂閱的那一檔是「快照」模式：畫面用快照並標出來（第 5 段）。
// - 轉接器說這一檔沒有的種類（Adapter.liveKinds，例如指數沒有五檔）不訂。
// - 訂閱失敗（斷線之類）：那一個 💡 1 秒後再試，每失敗一次等兩倍，最多 💡 60 秒；等的這段時間不佔額度，那一檔是快照模式。
// - 退訂先送完再送訂閱：來源先收到訂閱、還沒收到退訂時會回額度用完。
// - 來源回報額度用完而調低的額度，💡 10 分鐘後回到原本的（再被拒絕就再調低）：一次誤判不會讓額度一直變小。
// - 訂閱與退訂各等來源回應最多 💡 10 秒（系統時鐘）。轉接器沒有取消，原本的呼叫照樣跑到底：
//   退訂沒回就當成退了（之後的訂閱不再等它）；訂閱沒回就當成失敗：馬上送一次退訂（來源那邊可能已經訂上了），再照上面的退避再試。
//   這要來源照送出的順序處理請求（第 6 段的平台事實表待驗）；晚到的「訂到了」在沒人要時另外再退一次，當成保險。
// - log 不寫是哪一檔，只寫市場：「庫存」群組也會讓這裡去訂，寫了代號就等於寫了持有哪幾檔（docs/tasks/accounting.md AC-3-4）。
import { parseInstrumentId } from '@istock/model';
import type { Adapter, AdapterResult, InstrumentId, LiveKind, Micros } from '@istock/sdk';
import type { Logger } from './log.ts';
import { realTimers } from './scheduler.ts';
import type { Timers } from './scheduler.ts';

/** 錯誤只記名稱：訊息可能帶著是哪一檔。 */
const nameOf = (error: unknown): string => (error instanceof Error ? error.name : 'unknown');

export type Purpose = 'viewing' | 'alert' | 'watchlist' | 'recent' | 'preload';
export const PURPOSES: readonly Purpose[] = ['viewing', 'alert', 'watchlist', 'recent', 'preload'];
const RANK: Record<Purpose, number> = { viewing: 0, alert: 1, watchlist: 2, recent: 3, preload: 4 };
const RETAINED_RANK = 5;
/** 用途要向來源訂哪些。 */
export const KINDS_FOR: Record<Purpose, readonly LiveKind[]> = { viewing: ['trade', 'book'], alert: ['trade'], watchlist: ['trade'], recent: ['trade', 'book'], preload: ['trade', 'book'] };

export type Mode = 'realtime' | 'snapshot';

export interface SubscriptionEvents {
  /** 向來源新訂到一個（不是從保留中接回來的）：核心換世代、開始收 K 棒。at 是行情時鐘。 */
  onStarted(instrument: InstrumentId, kind: LiveKind): void;
  /** 向來源退訂了：核心停掉那一檔的 K 棒。 */
  onStopped(instrument: InstrumentId, kind: LiveKind): void;
  /** 一檔的模式變了（即時或快照）。 */
  onMode?(instrument: InstrumentId, mode: Mode | undefined): void;
  /** 自選股分得到的名額（watchlistQuota）或「比自選股優先、已經訂了成交的」那幾檔（coveredAbove）變了。 */
  onWatchlistRoom?(): void;
  /** 有人要的那幾檔（demandedList）可能變了。 */
  onDemand?(): void;
}

export interface SubscriptionManagerOptions {
  adapter: Pick<Adapter, 'subscribe' | 'unsubscribe' | 'liveKinds'>;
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
  /** 訂閱送出去了（排在退訂後面等的還沒送）。 */
  sent?: boolean;
}

export interface SubscriptionManager {
  /** 這台裝置這個用途要的那幾檔（整份換掉）。 */
  setDemand(device: string, purpose: Purpose, instruments: readonly InstrumentId[]): void;
  removeDevice(device: string): void;
  /** 任何裝置要的（來源拒絕過的也算）；給了用途就只算那個用途。 */
  demandedList(purpose?: Purpose): InstrumentId[];
  /**
   * 自選股的順序（照名額的優先順序接起來）。tiers[i] 是 instruments[i] 的層（小的先；沒給是 0）：
   * 自選股這一類先看層、再看這個順序，不看最近用過（3.3：正在看的群組、一直即時的、自動的照群組的順序）。
   */
  setWatchlistOrder(instruments: readonly InstrumentId[], tiers?: readonly number[]): void;
  /** 自選股分得到的名額（個）：額度扣掉比自選股優先的（正在看的、提醒）佔的。 */
  watchlistQuota(): number;
  /** 這一檔的成交已經由比自選股優先的用途要了（自選股要它不用再多佔名額）。 */
  coveredAbove(instrument: InstrumentId): boolean;
  /** 一檔的模式；沒人要就是 undefined。 */
  mode(instrument: InstrumentId): Mode | undefined;
  /** 向來源訂著的（含保留中的、還在等回應的）。 */
  units(): { instrument: InstrumentId; kind: LiveKind; state: UnitState; retained: boolean }[];
  /** 額度變了（使用者改設定、轉接器回報）。 */
  setLimit(limit: number): void;
  readonly limit: number;
  /** 說明書與使用者設定的額度（來源回報額度用完時暫時調低的不算；提醒最多佔它的五成）。 */
  readonly baseLimit: number;
  /** 保留時間到了的退訂。 */
  tick(): void;
  /** 換日：來源拒絕過的（沒有這一檔）清掉，重新試（商品資料每天更新：新上市的、昨天暫時查不到的）。owns 是換日的那個市場的那幾檔。 */
  newDay(owns?: (instrument: InstrumentId) => boolean): void;
  /** 等還在送的訂閱與退訂都有回應（測試用）。 */
  settled(): Promise<void>;
  /** 關機：全部退訂（保留中的也是），之後不再訂；等退訂都有回應。 */
  stop(): Promise<void>;
}

const unitKey = (instrument: InstrumentId, kind: LiveKind) => `${instrument}|${kind}`;
const RETRY_FIRST_MICROS = 1_000_000;
const RETRY_MAX_MICROS = 60_000_000;
const QUOTA_RESTORE_MICROS = 10 * 60 * 1_000_000;
const CALL_TIMEOUT_MS = 10_000;

export function createSubscriptionManager(options: SubscriptionManagerOptions): SubscriptionManager {
  const retention = options.retentionMicros ?? 5 * 60 * 1_000_000;
  const timers = options.timers ?? realTimers;
  /** 說明書與使用者的設定；limit 是現在用的（來源回報額度用完時暫時調低）。 */
  let baseLimit = options.limit;
  let limit = options.limit;
  /** 來源回報額度用完、調低額度的時間。 */
  let loweredAt: Micros | undefined;
  /** 訂閱失敗的：下一次再試的時間與連續失敗的次數。 */
  const retries = new Map<string, { at: Micros; failures: number; passed?: true }>();
  /** 還沒有回應的退訂：送訂閱之前先等它們。 */
  const unsubscribing = new Set<Promise<unknown>>();
  /** 裝置 → 用途 → 那幾檔。 */
  const demands = new Map<string, Map<Purpose, Set<InstrumentId>>>();
  const lastUsed = new Map<InstrumentId, Micros>();
  let watchlistIndex = new Map<InstrumentId, number>();
  let watchlistTier = new Map<InstrumentId, number>();
  let lastQuota: number | undefined;
  let covered = new Set<InstrumentId>();
  let coveredKey = '';
  const units = new Map<string, Unit>();
  /** 轉接器拒絕過的（沒有這一檔）：當天不再重試，換日清掉（newDay）。 */
  const rejected = new Set<InstrumentId>();
  const modes = new Map<InstrumentId, Mode>();
  const inflight = new Set<Promise<unknown>>();
  let stopped = false;

  const track = <T>(promise: Promise<T>) => {
    inflight.add(promise);
    void promise.finally(() => inflight.delete(promise));
    return promise;
  };

  /** 來源在 CALL_TIMEOUT_MS 內回了就用它的結果，不然用 fallback 的（原本的呼叫照樣跑，晚到的由呼叫的人另外處理）。 */
  const within = <T>(call: Promise<T>, fallback: () => T): Promise<T> => new Promise<T>((resolve, reject) => {
    let done = false;
    const handle = timers.setTimeout(() => { if (!done) { done = true; resolve(fallback()); } }, CALL_TIMEOUT_MS);
    call.then(
      (value) => { timers.clearTimeout(handle); if (!done) { done = true; resolve(value); } },
      (error: unknown) => { timers.clearTimeout(handle); if (!done) { done = true; reject(error); } },
    );
  });

  /** 每個 (商品, 種類) 現在的需求：最高的優先順序。 */
  const wanted = () => {
    const out = new Map<string, { instrument: InstrumentId; kind: LiveKind; rank: number }>();
    for (const byPurpose of demands.values()) {
      for (const [purpose, set] of byPurpose) {
        for (const instrument of set) {
          if (rejected.has(instrument)) continue;
          // 這一檔沒有的種類（指數沒有五檔）不訂：不佔額度、不重試（Adapter.liveKinds）。
          const has = options.adapter.liveKinds?.(instrument);
          for (const kind of KINDS_FOR[purpose]) {
            if (has && !has.includes(kind)) continue;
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

  /** 向來源退訂：之後送的訂閱先等它有回應。退訂沒回就當成退了，之後的訂閱不再等它（關機也不會一直等）。 */
  const sendUnsubscribe = (instrument: InstrumentId, kind: LiveKind) => {
    const call = options.adapter.unsubscribe(instrument, kind).catch((error: unknown) => options.log?.error('subscriptions.unsubscribe-failed', nameOf(error), { venue: parseInstrumentId(instrument).venue, kind }));
    const done = track(within(call, () => { options.log?.warn('subscriptions.unsubscribe-timeout', { venue: parseInstrumentId(instrument).venue, kind }); }));
    unsubscribing.add(done);
    void done.finally(() => unsubscribing.delete(done));
  };

  const unsubscribe = (unit: Unit) => {
    units.delete(unitKey(unit.instrument, unit.kind));
    // 還排在退訂後面、沒送出去的訂閱：不用退（輪到它時也不送，見 subscribe）。
    if (unit.sent !== false) sendUnsubscribe(unit.instrument, unit.kind);
    if (unit.state === 'active') options.events.onStopped(unit.instrument, unit.kind);
  };

  const subscribe = (instrument: InstrumentId, kind: LiveKind) => {
    const unit: Unit = { instrument, kind, state: 'pending' };
    const key = unitKey(instrument, kind);
    units.set(key, unit);
    /** 失敗了：隔一段時間再試（每次兩倍）。 */
    const backOff = () => {
      const failures = (retries.get(key)?.failures ?? 0) + 1;
      retries.set(key, { at: options.systemNow() + Math.min(RETRY_MAX_MICROS, RETRY_FIRST_MICROS * 2 ** (failures - 1)), failures });
    };
    /** 送出訂閱，最多等 CALL_TIMEOUT_MS；沒回當成失敗（來源沒有回應，和斷線一樣退避再試）。 */
    const send = (): Promise<AdapterResult<void>> => {
      // 排在退訂後面等的時候已經不要了：不送（第 3 段第四輪審查 R4-S5；送出去的話來源那邊會多一個沒人管的訂閱，佔掉額度）。
      if (units.get(key) !== unit) return Promise.resolve({ ok: false, error: { code: 'disconnected', message: 'not wanted' } });
      unit.sent = true;
      let timedOut = false;
      const call = options.adapter.subscribe(instrument, kind);
      // 保險：逾時之後才回「訂到了」，又沒人要這一個（又要了的話新的那一個在等自己的回應）就再退一次。
      call.then((late) => {
        if (timedOut && late.ok && !units.has(key)) sendUnsubscribe(instrument, kind);
      }, () => {});
      return within(call, () => {
        timedOut = true;
        options.log?.warn('subscriptions.subscribe-timeout', { venue: parseInstrumentId(instrument).venue, kind });
        // 來源那邊可能已經訂上了：當成失敗之前先退掉（已經不要了的話，拿掉單位的時候已經送過退訂）。
        if (units.get(key) === unit) sendUnsubscribe(instrument, kind);
        return { ok: false, error: { code: 'disconnected', message: 'no answer' } };
      });
    };
    // 退訂先送完（來源先收到訂閱會回額度用完）。
    const before = [...unsubscribing];
    if (before.length) unit.sent = false;
    const sending = before.length ? Promise.allSettled(before).then(send) : send();
    track(sending).then((result) => {
      if (units.get(key) !== unit) {
        // 等回應的時候已經不要了：訂到的話馬上退掉。又要了（換走又換回來，新的那一個在等自己的回應）就不退：
        // 不然來源那邊被退掉，這裡卻以為訂著。
        if (result.ok && !units.has(key)) sendUnsubscribe(instrument, kind);
        return;
      }
      if (result.ok) {
        unit.state = 'active';
        retries.delete(key);
        options.events.onStarted(instrument, kind);
      } else {
        units.delete(key);
        if (result.error.code === 'quotaExceeded') {
          // 以轉接器回報的為準：額度就是其他已經送出去的個數（訂到的與還在等回應的；等回應的之後也被拒絕就再調低）。
          // 一段時間後回到原本的。
          const others = units.size;
          options.log?.warn('subscriptions.quota-reported', { limit: others });
          limit = Math.min(limit, others);
          loweredAt = options.systemNow();
        } else if (result.error.code === 'unknownInstrument') {
          rejected.add(instrument);
        } else if (result.error.retryAfterMs !== undefined) {
          // 轉接器自己的限速排滿了（一次訂上百個時是正常的）：照它說的時間再試，不加失敗次數、不記 log。
          // 不然來源剛恢復時（失敗次數已經很高）每一波都要等到 60 秒（第 6 段補審的再審）。
          retries.set(key, { at: options.systemNow() + Math.max(0, result.error.retryAfterMs) * 1000, failures: retries.get(key)?.failures ?? 0 });
        } else {
          backOff();
          options.log?.warn('subscriptions.subscribe-failed', { venue: parseInstrumentId(instrument).venue, kind, code: result.error.code, retryInMs: Math.round((retries.get(key)!.at - options.systemNow()) / 1000) });
        }
      }
      recompute();
    }, (error: unknown) => {
      if (units.get(key) !== unit) return;
      units.delete(key);
      backOff();
      options.log?.error('subscriptions.subscribe-threw', nameOf(error), { venue: parseInstrumentId(instrument).venue, kind });
      recompute();
    });
  };

  /** 重新分額度：照順序排好，前 limit 個要訂著，其餘的退掉。 */
  function recompute() {
    if (stopped) return;
    const now = options.systemNow();
    const want = wanted();
    for (const key of retries.keys()) if (!want.has(key)) retries.delete(key);
    // 失敗之後還在等再試的不排（不佔額度，那一檔是快照模式）。
    const candidates: { instrument: InstrumentId; kind: LiveKind; rank: number }[] = [...want.values()]
      .filter((c) => (retries.get(unitKey(c.instrument, c.kind))?.at ?? -Infinity) <= now || units.has(unitKey(c.instrument, c.kind)));
    // 沒人要、還在保留時間裡的，排在最後。
    for (const [key, unit] of units) {
      if (want.has(key)) { unit.retainUntil = undefined; continue; }
      unit.retainUntil ??= now + retention;
      if (unit.retainUntil > now) candidates.push({ instrument: unit.instrument, kind: unit.kind, rank: RETAINED_RANK });
    }
    candidates.sort((a, b) => a.rank - b.rank
      || (a.rank === RANK.watchlist
        ? (watchlistTier.get(a.instrument) ?? 0) - (watchlistTier.get(b.instrument) ?? 0)
          || (watchlistIndex.get(a.instrument) ?? Infinity) - (watchlistIndex.get(b.instrument) ?? Infinity)
        : 0)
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
    // 等的時間到了、這次還是沒分到名額的：tick 不用再為它重分（不然每 50 毫秒重排一次全部）。名額空出來的那幾條路自己會重分，
    // 那時照樣排它；失敗過幾次留著，再失敗時照原來的間隔等。
    for (const [key, retry] of retries) if (retry.at <= now && !units.has(key)) retry.passed = true;
    updateModes();
    const above = candidates.filter((c) => c.rank < RANK.watchlist);
    const quota = Math.max(0, limit - above.length);
    // 真的分到名額的才算（比自選股優先的要的比額度還多時，沒分到的那幾檔自選股照樣要自己的名額：第 2 輪 R5 修正引入）
    const nextCovered = new Set(above.filter((c) => c.kind === 'trade' && keep.has(unitKey(c.instrument, c.kind))).map((c) => c.instrument));
    const nextKey = [...nextCovered].sort().join(',');
    if (quota !== lastQuota || nextKey !== coveredKey) {
      lastQuota = quota;
      covered = nextCovered;
      coveredKey = nextKey;
      options.events.onWatchlistRoom?.();
    }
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
      options.events.onDemand?.();
    },
    removeDevice(device) {
      demands.delete(device);
      recompute();
    },
    demandedList: (purpose) => [...new Set([...demands.values()].flatMap((byPurpose) => (purpose ? [...byPurpose.get(purpose) ?? []] : [...byPurpose.values()].flatMap((set) => [...set]))))],
    setWatchlistOrder(instruments, tiers) {
      watchlistIndex = new Map();
      watchlistTier = new Map();
      instruments.forEach((instrument, index) => {
        if (watchlistIndex.has(instrument)) return;
        watchlistIndex.set(instrument, index);
        watchlistTier.set(instrument, tiers?.[index] ?? 0);
      });
      recompute();
    },
    watchlistQuota: () => lastQuota ?? limit,
    coveredAbove: (instrument) => covered.has(instrument),
    mode: (instrument) => modes.get(instrument),
    units: () => [...units.values()].map((u) => ({ instrument: u.instrument, kind: u.kind, state: u.state, retained: u.retainUntil !== undefined && !demanded(u.instrument) })),
    setLimit(next) {
      baseLimit = next;
      limit = next;
      loweredAt = undefined;
      recompute();
    },
    get limit() { return limit; },
    get baseLimit() { return baseLimit; },
    newDay(owns = () => true) {
      let cleared = false;
      for (const instrument of [...rejected]) if (owns(instrument)) { rejected.delete(instrument); cleared = true; }
      if (cleared) recompute();
    },
    tick() {
      const now = options.systemNow();
      if (loweredAt !== undefined && now - loweredAt >= QUOTA_RESTORE_MICROS) {
        loweredAt = undefined;
        if (limit < baseLimit) {
          options.log?.info('subscriptions.quota-restored', { limit: baseLimit });
          limit = baseLimit;
          recompute();
          return;
        }
      }
      for (const unit of units.values()) if (unit.retainUntil !== undefined && unit.retainUntil <= now) { recompute(); return; }
      for (const [key, retry] of retries) if (!retry.passed && retry.at <= now && !units.has(key)) { recompute(); return; }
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
