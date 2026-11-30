// 全市場快照（docs/tasks/skeleton.md 3a 第 4 點、草案 2.6）。
// - 伺服器在記憶體裡放整個市場的快照；有即時訂閱的那幾檔用逐筆更新成交價、高低與量，用五檔更新最佳一檔。
// - 全市場的那一份照官方的提醒少量查（〈永豐的使用限制〉）：開盤前、開盤後各一次，盤中最多 💡 每 30 分鐘一次，收盤後一次；
//   每次照 500 檔一批，都經過查詢的排程（預算算出來更少就照預算）。刷新之後送一則「快照有新版」。
// - 每一檔帶資料時間（ts）：刷新回來的比手上那一檔的資料舊就不用，晚到的快照不會把即時的價格蓋回舊的。
//   成交與五檔各自比自己上一筆的時間（五檔比成交早到、時間比較晚時，之後到的成交照樣算進去）；快照的 ts 是兩者裡晚的。
// - 不為了切換去查單一檔的快照（永豐的文件提醒盤中不要反覆用快照當即時行情）：切到沒有即時訂閱的那一檔，先用這裡的。
// - 每一檔的快照推給裝置 💡 每秒最多 4 次：有變的先記著，flush() 時才送（核心每 250 毫秒呼叫一次）。
// - 兩次刷新至少隔 💡 20 分鐘（行情時鐘；開盤前 08:45 與開盤後 09:05 剛好隔 20 分鐘）。上一次刷新的時間存在查詢的帳上，
//   伺服器重開（例如服務一直重啟）也不會一開就再查一次；太近的那個時段跳過。
import { localToMicros } from '@istock/sdk';
import type { Adapter, Book, InstrumentDay, InstrumentId, Micros, Snapshot, Trade, TradingDay, Venue } from '@istock/sdk';
import type { QueryOutcome, Scheduler } from './scheduler.ts';
import type { Logger } from './log.ts';

/** 一批最多幾檔（〈永豐的使用限制〉：一次最多 500 檔）。 */
export const SNAPSHOT_BATCH = 500;
/** 估計一檔快照的流量（位元組）；真的用量看來源回報的。 */
const BYTES_PER_SNAPSHOT = 300;
/** 兩次刷新至少隔多久（行情時鐘，微秒）。 */
export const MIN_REFRESH_GAP = 20 * 60 * 1_000_000;

/**
 * 一個交易日裡排好的刷新時間（台北時間）：💡 08:45 開盤前、09:05 開盤後、09:35 起每 30 分鐘到 13:05、13:45 收盤後。
 * 一天 11 次；預算不夠的那一次跳過。
 */
export function refreshSlots(venue: Venue, day: TradingDay): Micros[] {
  const at = (h: number, m: number) => localToMicros(venue, day, h, m);
  const slots = [at(8, 45), at(9, 5)];
  for (let minute = 9 * 60 + 35; minute <= 13 * 60 + 5; minute += 30) slots.push(at(Math.floor(minute / 60), minute % 60));
  slots.push(at(13, 45));
  return slots;
}

export interface SnapshotStoreOptions {
  source: string;
  venue: Venue;
  adapter: Pick<Adapter, 'snapshots'>;
  scheduler: Scheduler;
  /** 有變的那一檔送進匯流排。 */
  publish(snapshot: Snapshot): void;
  /** 全市場的那一份有新版。 */
  onVersion(version: number): void;
  log?: Logger | undefined;
}

export interface SnapshotStore {
  /** 換到這個交易日：清掉前一天的，記下每一檔的參考價。 */
  reset(tradingDay: TradingDay, days: readonly InstrumentDay[]): void;
  /** 全部商品的代號（刷新時照這個分批）。 */
  setInstruments(instruments: readonly InstrumentId[]): void;
  applyTrade(trade: Trade): void;
  applyBook(book: Book): void;
  /** 把有變的送出去（每檔每秒最多 4 次由呼叫的時機決定）。 */
  flush(): void;
  /** 行情時鐘走到 now：排好的刷新時間到了就刷新一次（同時只跑一次）。 */
  tick(now: Micros): void;
  /** 立刻刷新整個市場一次（啟動時還沒有任何快照），算在 now 所在的時段裡。回傳刷新了幾檔；預算不夠、停掉或上一次太近時是 0。 */
  refresh(now: Micros): Promise<number>;
  get(instrument: InstrumentId): Snapshot | undefined;
  all(): Snapshot[];
  readonly version: number;
  readonly refreshCount: number;
  /** 正在刷新的那一次（測試等它）。 */
  idle(): Promise<void>;
}

export function createSnapshotStore(options: SnapshotStoreOptions): SnapshotStore {
  const snapshots = new Map<InstrumentId, Snapshot>();
  /** 每一檔最後一筆即時成交、五檔的時間（快照只有一個 ts）。 */
  const tradeTs = new Map<InstrumentId, Micros>();
  const bookTs = new Map<InstrumentId, Micros>();
  const references = new Map<InstrumentId, number>();
  const dirty = new Set<InstrumentId>();
  let instruments: InstrumentId[] = [];
  let tradingDay: TradingDay | undefined;
  let version = 0;
  let refreshCount = 0;
  let doneSlot = -Infinity;
  let running: Promise<number> | undefined;

  /** 還沒有快照的那一檔，用參考價開一份。 */
  const base = (instrument: InstrumentId, ts: Micros): Snapshot | undefined => {
    const existing = snapshots.get(instrument);
    if (existing) return existing;
    const referencePrice = references.get(instrument);
    if (referencePrice === undefined || tradingDay === undefined) return undefined;
    return { type: 'snapshot', v: 0, instrument, source: 'core', ts, tradingDay, referencePrice, volume: 0 };
  };

  const set = (snapshot: Snapshot) => {
    snapshots.set(snapshot.instrument, snapshot);
    dirty.add(snapshot.instrument);
  };

  /** 上一次刷新（含重開之前的）離現在不到 MIN_REFRESH_GAP。 */
  const tooSoon = (now: Micros) => {
    const last = options.scheduler.lastSnapshotRefresh;
    return last !== undefined && last <= now && now - last < MIN_REFRESH_GAP;
  };

  const refresh = (now: Micros): Promise<number> => {
    if (running) return running;
    running = (async () => {
      // 先記下這一次（存進帳）再查：查到一半被強制結束，重開也算刷新過。
      await options.scheduler.markSnapshotRefresh(now);
      const list = instruments.length ? instruments : [...snapshots.keys()];
      let count = 0;
      for (let i = 0; i < list.length; i += SNAPSHOT_BATCH) {
        const batch = list.slice(i, i + SNAPSHOT_BATCH);
        const outcome: QueryOutcome<Snapshot[]> = await options.scheduler.request<Snapshot[]>({
          kind: 'snapshot', key: `snapshot|${batch[0]}|${batch.length}`, estimateBytes: batch.length * BYTES_PER_SNAPSHOT, expectData: true,
          isEmpty: (value) => value.length === 0, run: () => options.adapter.snapshots(batch),
        });
        if (!outcome.ok) {
          options.log?.warn('snapshots.refresh-skipped', { reason: outcome.reason, code: outcome.code, done: count });
          break;
        }
        for (const incoming of outcome.value) {
          if (incoming.tradingDay !== tradingDay) continue;
          const current = snapshots.get(incoming.instrument);
          // 手上那一檔的資料比較新（即時的逐筆已經更新過）就不用。
          if (current && current.ts > incoming.ts) continue;
          snapshots.set(incoming.instrument, incoming);
          count++;
        }
      }
      if (count) {
        version++;
        refreshCount++;
        options.onVersion(version);
      }
      return count;
    })().finally(() => { running = undefined; });
    return running;
  };

  return {
    reset(day, days) {
      tradingDay = day;
      snapshots.clear();
      tradeTs.clear();
      bookTs.clear();
      dirty.clear();
      references.clear();
      doneSlot = -Infinity;
      for (const d of days) if (d.tradingDay === day) references.set(d.instrument, d.referencePrice);
    },
    setInstruments(list) {
      instruments = [...list];
    },
    applyTrade(trade) {
      if (trade.trial || (trade.session ?? 'regular') !== 'regular') return;
      const current = base(trade.instrument, trade.ts);
      if (!current || trade.ts < (tradeTs.get(trade.instrument) ?? -Infinity)) return;
      // 刷新回來的快照比這一筆新：這一筆已經算在裡面了。
      if (current.source !== 'core' && trade.ts < current.ts) return;
      tradeTs.set(trade.instrument, trade.ts);
      const next: Snapshot = {
        ...current, source: 'core', ts: Math.max(current.ts, trade.ts), last: trade.price,
        open: current.open ?? trade.price,
        high: Math.max(current.high ?? trade.price, trade.price),
        low: Math.min(current.low ?? trade.price, trade.price),
        volume: trade.cumVolume ?? current.volume + trade.size,
      };
      if (trade.cumTurnover !== undefined) next.turnover = trade.cumTurnover;
      set(next);
    },
    applyBook(book) {
      if (book.trial || (book.session ?? 'regular') !== 'regular') return;
      const current = base(book.instrument, book.ts);
      if (!current || book.ts < (bookTs.get(book.instrument) ?? -Infinity)) return;
      if (current.source !== 'core' && book.ts < current.ts) return;
      bookTs.set(book.instrument, book.ts);
      const next: Snapshot = { ...current, source: 'core', ts: Math.max(current.ts, book.ts) };
      delete next.bidPrice; delete next.bidSize; delete next.askPrice; delete next.askSize;
      const bid = book.bids[0];
      const ask = book.asks[0];
      if (bid?.price !== undefined) { next.bidPrice = bid.price; next.bidSize = bid.size; }
      if (ask?.price !== undefined) { next.askPrice = ask.price; next.askSize = ask.size; }
      set(next);
    },
    flush() {
      for (const instrument of dirty) {
        const snapshot = snapshots.get(instrument);
        if (snapshot) options.publish(snapshot);
      }
      dirty.clear();
    },
    tick(now) {
      if (tradingDay === undefined || running) return;
      const slots = refreshSlots(options.venue, tradingDay);
      let due = -Infinity;
      for (const slot of slots) if (slot <= now) due = slot;
      if (due > doneSlot) {
        doneSlot = due;
        if (tooSoon(now)) { options.log?.info('snapshots.refresh-too-soon', { refreshedAt: options.scheduler.lastSnapshotRefresh }); return; }
        void refresh(now);
      }
    },
    refresh(now) {
      // 這一次算在現在這個時段裡：之後不會馬上又刷一次。
      if (tradingDay !== undefined) for (const slot of refreshSlots(options.venue, tradingDay)) if (slot <= now && slot > doneSlot) doneSlot = slot;
      if (tooSoon(now)) { options.log?.info('snapshots.refresh-too-soon', { refreshedAt: options.scheduler.lastSnapshotRefresh }); return Promise.resolve(0); }
      return refresh(now);
    },
    get: (instrument) => snapshots.get(instrument),
    all: () => [...snapshots.values()],
    get version() { return version; },
    get refreshCount() { return refreshCount; },
    async idle() { if (running) await running; },
  };
}
