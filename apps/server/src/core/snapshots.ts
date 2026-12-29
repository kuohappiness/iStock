// 全市場快照（docs/tasks/skeleton.md 3a 第 4 點、草案 2.6）。時段從市場規則的開盤、收盤推算（refreshSlots）；下面寫的時刻是台股的。
// - 伺服器在記憶體裡放整個市場的快照；有即時訂閱的那幾檔用逐筆更新成交價、高低與量，用五檔更新最佳一檔。
// - 全市場的那一份照官方的提醒少量查（〈永豐的使用限制〉）：開盤前、開盤後各一次，盤中最多 💡 每 30 分鐘一次，收盤後一次；
//   每次照 500 檔一批，都經過查詢的排程（預算算出來更少就照預算）。刷新之後送一則「快照有新版」。
// - 每一檔帶資料時間（ts）。成交與五檔各自記著手上那幾欄的時間（即時收到的，或採用的那一份刷新的時間），各比各的：
//   五檔比成交早到、時間比較晚時，之後到的成交照樣算進去；刷新回來的比手上的成交舊，成交價用手上的（晚到的快照不會把
//   即時的價格蓋回舊的），比手上的五檔舊，最佳買賣價用手上的；兩樣都比手上的新就整份用刷新回來的。有一樣用手上的時，
//   開盤價用刷新回來的、最高最低取兩邊的極值、量與成交值取大的（重開之後才開始收的那一檔，之前的高低與量在刷新回來的那一份裡）。
//   快照的 ts 是兩者裡晚的。採用了刷新回來的成交，比那一份舊的即時成交（已經算在裡面了）晚到也不用。
// - 不為了切換去查單一檔的快照（永豐的文件提醒盤中不要反覆用快照當即時行情）：切到沒有即時訂閱的那一檔，先用這裡的。
// - 每一檔的快照推給裝置 💡 每秒最多 4 次：有變的先記著，flush() 時才送（核心每 250 毫秒呼叫一次）。
// - 每個時段最多刷新一次：排好的時段到了就刷新；啟動時刷新一次，算在剛過去的那個時段（還沒到 08:45 的算在當天的開頭）。
//   刷新過哪個時段存在查詢的帳上（送出之前就記），伺服器重開（例如服務一直重啟）也不會同一個時段再查一次；那時先用 market.sqlite 裡
//   最後一次刷新回來的那一份（每次刷新後存）。所以查成功的那天最多 12 次（啟動那一次加上 11 個時段），重開幾次都一樣；
//   查失敗的時段每重開一次會再查一次（帳退回去了，見下一點），有預算擋著。
// - 查到一半沒查完（來源回失敗、逾時、預算不夠、正常關機）：帳退回上一個時段，重開時同一個時段再查；這一次執行裡不馬上重查
//   （等下一個時段）。例外是啟動那一次遇到來源還沒連上（幾乎都是，登入要幾秒）：💡 30 秒、1 分鐘、2 分鐘後各再試一次，不然要等到下一個時段。被強制結束時退不回去，那個時段算查過了（服務一直重啟也不會一直重查）。
//   收盤後那一份（13:45）沒拿到時，💡 14:15、14:45，之後每小時的 45 分到 23:45 再試（拿到了就不用）。「收盤後那一份拿到了」
//   和「這個時段試過」分開記在帳上：查詢卡住時正常關機（帳上留著 13:45 試過）、14:45 之後才啟動而啟動那一次失敗，之後照樣有時段
//   再查（第 3 段第四輪審查 R4-S2）。只排到當天的 23:45：過了午夜，來源的那一份是不是還是前一天收盤的不確定。
// - 收盤後那一份（收盤後的時段或備用的時段）整份查完時告訴核心（onClosing）：核心用它寫當天的日 K（3a 第 3 點）。
//   沒查完的那一次不算（一部分是收盤後的、一部分還是盤中的，合不出整天）。
// - 試撮（開盤前 08:30～09:00、收盤前 13:25～13:30、盤中暫緩撮合）不算成交（草案 1.8）：成交價、開高低與量都不動，
//   只把最近一次的試撮價記在 trialPrice，跟著快照推給每台裝置、放進全市場的那一份（只收快照的自選股、晚連上的裝置都看得到）。
//   之後來了比它新的真的成交就拿掉；刷新回來的那一份有量、成交時間比試撮新也拿掉（開盤前那一份沒有量，試撮照留）。
//   試撮之後一直沒有真的成交（最後幾秒撤單、冷門股）也不能整天掛著：行情時鐘過了開盤後的時段（09:05），09:00 以前的試撮價拿掉；
//   過了收盤後的時段（13:45），之前的都拿掉（獨立查核第 1 輪 1）。一天有好幾段的市場，每一段照自己的開盤、收盤算。拿掉試撮價時快照的 ts 不往回退（裝置不收比手上舊的快照）。
//   存起來的那一份放回來時不留試撮價（重開之前的，可能已經開盤了；下一筆試撮幾秒內就到）。
// - 今天的開高低不靠查詢也補得回來：重開時（fillFromMinutes）用資料庫裡今天的 1 分 K、缺的那一段補好時用補回來的那幾根。
//   最高、最低取兩邊的極值；開盤價只有不知道、或是從中途的第一筆成交當成的才換成比較早的那一根的（來源的快照給的不動）。
//   不補的話，查詢都被流量預算擋下時，盤中重開之後，整天的開高低只從重開後的成交算起。
// - 有盤外時段的市場（美股，docs/tasks/us-stocks.md 第 1 段第 3 點）：盤外的成交只改最新價（last）與累計量，開高低只算正規盤；
//   正規盤的最新價另外記在 regularLast，盤後停在收盤價。收盤那一筆比盤後的第一筆晚到、時間又比較早時，照樣改 regularLast 與開高低，
//   不動最新價。不屬於任何一段的（休市的那一晚）不用。沒有盤外的市場沒有 regularLast，全部照舊。
import { localParts, localToMicros, marketDays, MICROS_PER_MINUTE } from '@istock/sdk';
import type { Adapter, Bar, Book, InstrumentDay, InstrumentId, MarketDays, Micros, Snapshot, Trade, TradingDay, Venue } from '@istock/sdk';
import { inSessions } from './daily.ts';
import type { QueryOutcome, Scheduler, SnapshotSlots } from './scheduler.ts';
import type { Logger } from './log.ts';

/** 一批最多幾檔（〈永豐的使用限制〉：一次最多 500 檔）。 */
export const SNAPSHOT_BATCH = 500;
/** 估計一檔快照的流量（位元組）；真的用量看來源回報的。 */
const BYTES_PER_SNAPSHOT = 300;
/** 每一段盤中幾分鐘刷新一次（使用規範：盤中不要反覆用快照當即時行情）。 */
const REFRESH_EVERY = 30;

/** 💡 啟動時來源還沒連上、沒查成：隔多久再試（行情時鐘），試完這幾次就等下一個時段。 */
const DISCONNECTED_RETRY = [30_000_000, MICROS_PER_MINUTE, 2 * MICROS_PER_MINUTE];

/**
 * 一個交易日裡排好的刷新時間：💡 每一段開盤前 15 分鐘（還沒換日的不算）、開盤後 5 分鐘，之後每 30 分鐘到收盤前 25 分鐘，
 * 最後一段收盤後 15 分鐘再一次（收盤後那一份）。台股是 08:45、09:05、09:35～13:05、13:45，一天 11 次；預算不夠的那一次跳過。
 * 盤外的那幾段（美股）只在開始後 5 分鐘刷新一次；收盤後那一份是正規盤之後的第一段盤外的那一次（16:05），美股一天 17 次。
 */
export function refreshSlots(venue: Venue, day: TradingDay, days: MarketDays = marketDays(venue)): Micros[] {
  const sessions = days.sessions(day);
  const slots: Micros[] = [];
  for (const { start, end, extended } of sessions) {
    if (extended) { slots.push(start + 5 * MICROS_PER_MINUTE); continue; }
    const before = start - 15 * MICROS_PER_MINUTE;
    if (before >= days.startsAt(day)) slots.push(before);
    slots.push(start + 5 * MICROS_PER_MINUTE);
    for (let t = start + (5 + REFRESH_EVERY) * MICROS_PER_MINUTE; t <= end - 25 * MICROS_PER_MINUTE; t += REFRESH_EVERY * MICROS_PER_MINUTE) slots.push(t);
  }
  // 正規盤後面還有盤外的：那一段的那一次就是收盤後那一份
  if (!sessions.at(-1)!.extended) slots.push(sessions.at(-1)!.end + 15 * MICROS_PER_MINUTE);
  return slots;
}

/**
 * 收盤後那一份沒拿到時才用的時段：💡 收盤後 45 分鐘、75 分鐘，之後每小時一次到當天半夜，換到下一個交易日就停。
 * 台股是 14:15、14:45，之後每小時的 45 分到 23:45。
 */
export function backupSlots(venue: Venue, day: TradingDay, days: MarketDays = marketDays(venue)): Micros[] {
  const { end } = days.regular(day).at(-1)!;
  const until = Math.min(days.startsAt(days.next(day)), localToMicros(venue, localParts(end, venue).day, 24));
  const slots: Micros[] = [];
  for (let t = end + 45 * MICROS_PER_MINUTE; t < until; t += (slots.length > 1 ? 60 : 30) * MICROS_PER_MINUTE) slots.push(t);
  return slots;
}

/** 快照要用到的排程：送查詢，和「刷新到哪個時段、收盤那一份拿到了沒」那一格帳（每個市場一格）。 */
export type SnapshotBook = Pick<Scheduler, 'request'> & SnapshotSlots;

export interface SnapshotStoreOptions {
  source: string;
  venue: Venue;
  /** 這個市場的時段與交易日（核心給自己的行事曆）；不給就照市場規則。 */
  days?: MarketDays;
  adapter: Pick<Adapter, 'snapshots'>;
  scheduler: SnapshotBook;
  /** 整批回空是正常的。預設不是：當成「該有資料卻是空的」、停掉當天的查詢；主要市場以外的不能這樣停掉整個來源。 */
  mayBeEmpty?: boolean;
  /** 有變的那一檔送進匯流排。 */
  publish(snapshot: Snapshot): void;
  /**
   * 全市場的那一份有新版。fresh 是這一次有回來的那幾檔與查它的那一批送出去的時間（系統時鐘；沒給 now 時是 0）：
   * 到價提醒用它判斷這一份有沒有包含某一段時間（4b 第 2 點）。
   */
  onVersion(version: number, fresh: ReadonlyMap<InstrumentId, Micros>): void;
  /** 系統時鐘（微秒）：記下每一批送出去的時間。 */
  now?: () => Micros;
  /** 刷新回來之後存起來（重開時用 restore 放回來）。 */
  persist?(tradingDay: TradingDay, snapshots: Snapshot[]): Promise<void>;
  /**
   * 收盤後那一份（收盤後的時段或備用的時段）整份查完了：returned 那幾檔手上的就是這一天收盤的價量。來源少回的那幾檔
   * 不在裡面（手上的是盤中的，不能當收盤的寫；第 3 段第四輪審查 R4-S3）。
   */
  onClosing?(tradingDay: TradingDay, returned: ReadonlySet<InstrumentId>): void;
  log?: Logger | undefined;
}

export interface SnapshotStore {
  /** 換到這個交易日：清掉前一天的，記下每一檔的參考價。 */
  reset(tradingDay: TradingDay, days: readonly InstrumentDay[]): void;
  /**
   * 換日時還沒拿到、之後才拿到的當天參考價（換日時來源的商品資料還是前一天的）：記下來；已經有快照的那幾檔只換參考價、推給裝置
   * （手上的成交、高低與量不動，資料時間不變），還沒有的放一份只有參考價的。別的交易日的不用。
   */
  setReferences(tradingDay: TradingDay, days: readonly InstrumentDay[]): void;
  /** 臨時休市標在夜盤開始之後：手上的都不動，改算成這一個交易日的（參考價一樣是前一個日盤的）。 */
  reassign(tradingDay: TradingDay): void;
  /** 全部商品的代號（刷新時照這個分批）。 */
  setInstruments(instruments: readonly InstrumentId[]): void;
  /** 放回存起來的那一份（重開時；別的交易日的不用）。always：手上的比較新也照放（手上只有參考價）。 */
  restore(snapshots: readonly Snapshot[], always?: boolean): void;
  /** 用今天的 1 分 K（照時間排；不是今天的、盤外的不看）補開高低，不碰來源（見檔頭）。還沒有成交價、或成交價比最後一根舊的，連成交價與量一起補。 */
  fillFromMinutes(instrument: InstrumentId, minutes: readonly Bar[]): void;
  applyTrade(trade: Trade): void;
  applyBook(book: Book): void;
  /** 把有變的送出去（每檔每秒最多 4 次由呼叫的時機決定）。 */
  flush(): void;
  /** 行情時鐘走到 now：排好的刷新時間到了就刷新一次（同時只跑一次）。 */
  tick(now: Micros): void;
  /** 啟動時刷新整個市場一次，算在 now 所在的時段裡（那個時段已經刷新過就不查）。回傳刷新了幾檔；預算不夠、停掉或不查時是 0。 */
  refresh(now: Micros): Promise<number>;
  /**
   * 只查這幾檔（到價提醒的補查，第一批 4c 第 2 點）：經過查詢的排程，回來的照同樣的規則併進來，有變的那幾檔照平常的路推給裝置
   * （flush）。不送「快照有新版」（裝置不必重拿整份）、不存整份（下一次刷新存）、不算時段、不碰帳上的時段。
   * 回空不當成「該有資料卻是空的」（那是全市場那一份用來判斷流量用完的；這幾檔剛好沒資料不該停掉當天全部的查詢）。
   * 回傳有今天的資料的那幾檔與查的時間，和來源有回的那幾檔（含不是今天的：今天還沒成交）；沒查完（停掉、預算不夠、失敗）回 undefined。
   */
  query(instruments: readonly InstrumentId[]): Promise<{ fresh: ReadonlyMap<InstrumentId, Micros>; answered: ReadonlySet<InstrumentId> } | undefined>;
  get(instrument: InstrumentId): Snapshot | undefined;
  all(): Snapshot[];
  /** 手上的是哪一個交易日的（reset 之後）。 */
  readonly tradingDay: TradingDay | undefined;
  readonly version: number;
  /** 最近一次刷新成功的那個時段（行情時鐘）；重開之後還沒刷新過是 undefined。裝置用它判斷只有快照的那幾檔多舊（5a）。 */
  readonly refreshedAt: Micros | undefined;
  readonly refreshCount: number;
  /** 正在刷新的那一次（測試等它）。 */
  idle(): Promise<void>;
}

export function createSnapshotStore(options: SnapshotStoreOptions): SnapshotStore {
  const snapshots = new Map<InstrumentId, Snapshot>();
  /** 每一檔手上的成交、五檔那幾欄的時間：即時收到的，或採用的那一份刷新的時間（快照只有一個 ts）。 */
  const tradeTs = new Map<InstrumentId, Micros>();
  const bookTs = new Map<InstrumentId, Micros>();
  /** 每一檔最近一次試撮的時間（手上有 trialPrice 的那幾檔）。 */
  const trialTs = new Map<InstrumentId, Micros>();
  /** 每一檔手上 regularLast 的時間（有盤外時段的市場）。 */
  const regularTs = new Map<InstrumentId, Micros>();
  /** 開盤價是自己從第一筆成交（或 1 分 K）當成的那幾檔，與它的時間：中途才開始收的不是真的開盤價，有更早的就換。來源給的不在這裡。 */
  const openedAt = new Map<InstrumentId, Micros>();
  const references = new Map<InstrumentId, number>();
  const dirty = new Set<InstrumentId>();
  let instruments: InstrumentId[] = [];
  let tradingDay: TradingDay | undefined;
  let version = 0;
  let refreshedAt: Micros | undefined;
  let refreshCount = 0;
  let doneSlot = -Infinity;
  let running: Promise<number> | undefined;
  /** 啟動時來源還沒連上、沒查成的那個時段：試過幾次、什麼時候再試。 */
  let unreached: { slot: Micros; tries: number; at: Micros } | undefined;
  /** 只查幾檔的那幾次（idle 等它們）。 */
  const queries = new Set<Promise<unknown>>();
  let queryCount = 0;

  const days = options.days ?? marketDays(options.venue);
  /** 這一天的時段：收盤後那一份還沒拿到（帳上沒記「拿到了」）時，加上備用的時段。 */
  const slots = (): Micros[] => {
    const list = refreshSlots(options.venue, tradingDay!, days);
    return options.scheduler.closingFetched ? list : [...list, ...backupSlots(options.venue, tradingDay!, days)];
  };
  /** now 所在的時段：時段裡最後一個不晚於 now 的；還沒到第一個的算在當天的開頭（夜盤是前一晚的，算在換日那一刻）。 */
  const slotOf = (now: Micros): Micros => {
    let slot = Math.min(localToMicros(options.venue, tradingDay!), days.startsAt(tradingDay!));
    for (const s of slots()) if (s <= now) slot = s;
    return slot;
  };
  /** 這個時段刷新過了（這一次執行的，或存在帳上的：重開之前的）。 */
  const slotDone = (slot: Micros) => slot <= Math.max(doneSlot, options.scheduler.lastSnapshotSlot ?? -Infinity);

  const BOOK_FIELDS = ['bidPrice', 'bidSize', 'askPrice', 'askSize'] as const;

  /** 刷新回來的一檔和手上的合起來：成交與五檔各比各的時間（見檔頭）。 */
  const combine = (current: Snapshot | undefined, from: Snapshot): Snapshot => {
    const id = from.instrument;
    const incoming = withRegular(current, from);
    const keepTrade = current !== undefined && current.last !== undefined && (tradeTs.get(id) ?? -Infinity) > incoming.ts;
    const keepBook = current !== undefined && (bookTs.get(id) ?? -Infinity) > incoming.ts;
    if (!keepTrade) tradeTs.set(id, incoming.ts);
    if (!keepBook) bookTs.set(id, incoming.ts);
    const next = merge(current, incoming, keepTrade, keepBook);
    if (incoming.open !== undefined || next.open === undefined) openedAt.delete(id);
    // 試撮價留著，除非合起來的那一份有量、成交的時間比試撮新（已經開盤或收盤了）。來源的那一份不帶試撮價。
    delete next.trialPrice;
    const trial = current?.trialPrice;
    const at = trialTs.get(id);
    if (trial !== undefined && at !== undefined) {
      if (next.volume > 0 && (tradeTs.get(id) ?? -Infinity) > at) trialTs.delete(id);
      else next.trialPrice = trial;
      // 留著或拿掉，ts 都不比試撮早（拿掉的那一份裝置才會收）
      next.ts = Math.max(next.ts, at);
    }
    return next;
  };

  /**
   * 正規盤的最新價（有盤外時段的市場）：手上的比較新就用手上的；來源沒給的，資料時間在正規盤裡就是它的最新價，不然留著手上的。
   */
  const withRegular = (current: Snapshot | undefined, incoming: Snapshot): Snapshot => {
    if (!days.hasExtended) return incoming;
    const id = incoming.instrument;
    const { regularLast: given, ...next }: Snapshot = incoming;
    const session = days.at(incoming.ts);
    const theirs = given ?? (session && !session.extended ? incoming.last : undefined);
    const mine = current?.regularLast;
    if (mine !== undefined && (theirs === undefined || (regularTs.get(id) ?? -Infinity) > incoming.ts)) return { ...next, regularLast: mine };
    if (theirs === undefined) return next;
    regularTs.set(id, incoming.ts);
    return { ...next, regularLast: theirs };
  };

  const merge = (current: Snapshot | undefined, incoming: Snapshot, keepTrade: boolean, keepBook: boolean): Snapshot => {
    // 手上的快照一律寫 source: core（核心合起來的）：全市場的快照一批只能有一個 source（二進位的格式）。
    if (!current || (!keepTrade && !keepBook)) return { ...incoming, source: 'core' };
    const next: Snapshot = { ...incoming, source: 'core', ts: Math.max(current.ts, incoming.ts) };
    const open = incoming.open ?? current.open;
    if (open !== undefined) next.open = open;
    const high = Math.max(current.high ?? -Infinity, incoming.high ?? -Infinity);
    if (Number.isFinite(high)) next.high = high;
    const low = Math.min(current.low ?? Infinity, incoming.low ?? Infinity);
    if (Number.isFinite(low)) next.low = low;
    next.volume = Math.max(current.volume, incoming.volume);
    if (incoming.turnover !== undefined || current.turnover !== undefined) next.turnover = Math.max(current.turnover ?? 0, incoming.turnover ?? 0);
    if (keepTrade) next.last = current.last!;
    if (keepBook) {
      for (const field of BOOK_FIELDS) {
        const value = current[field];
        if (value === undefined) delete next[field]; else next[field] = value;
      }
    }
    return next;
  };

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

  /** 一筆試撮：只記試撮價（成交價、開高低與量不動，見檔頭）。比手上的試撮或真的成交舊就不用。 */
  const applyTrial = (trade: Trade) => {
    const id = trade.instrument;
    const current = base(id, trade.ts);
    if (!current) return;
    if (trade.ts < (trialTs.get(id) ?? -Infinity) || trade.ts < (tradeTs.get(id) ?? -Infinity)) return;
    trialTs.set(id, trade.ts);
    set({ ...current, ts: Math.max(current.ts, trade.ts), trialPrice: trade.price });
  };

  /** 有盤外時段的市場的一筆成交（見檔頭）：最新價與正規盤的那幾欄各比各的時間。 */
  const applyByHours = (trade: Trade) => {
    const id = trade.instrument;
    const session = days.place(trade);
    if (!session) return;
    const current = base(id, trade.ts);
    if (!current) return;
    const newest = trade.ts >= (tradeTs.get(id) ?? -Infinity);
    const regular = !session.extended && trade.ts >= (regularTs.get(id) ?? -Infinity);
    if (!newest && !regular) return;
    const next: Snapshot = { ...current, source: 'core', ts: Math.max(current.ts, trade.ts) };
    if (newest) {
      tradeTs.set(id, trade.ts);
      next.last = trade.price;
      if (trade.cumTurnover !== undefined) next.turnover = trade.cumTurnover;
    }
    next.volume = trade.cumVolume === undefined ? current.volume + trade.size : newest ? trade.cumVolume : Math.max(current.volume, trade.cumVolume);
    if (regular) {
      regularTs.set(id, trade.ts);
      next.regularLast = trade.price;
      if (current.open === undefined) openedAt.set(id, trade.ts);
      next.open = current.open ?? trade.price;
      next.high = Math.max(current.high ?? trade.price, trade.price);
      next.low = Math.min(current.low ?? trade.price, trade.price);
    }
    set(next);
  };

  /** 試撮之後一直沒有真的成交的那幾檔：過了每一段開盤後、收盤後的時段就拿掉（見檔頭）。 */
  const expireTrials = (now: Micros) => {
    if (!trialTs.size || tradingDay === undefined) return;
    const sessions = days.sessions(tradingDay);
    for (const [id, ts] of trialTs) {
      const expired = sessions.some(({ start, end }) => {
        const afterClose = end + 15 * MICROS_PER_MINUTE;
        return (now >= afterClose && ts < afterClose) || (now >= start + 5 * MICROS_PER_MINUTE && ts < start);
      });
      if (!expired) continue;
      trialTs.delete(id);
      const current = snapshots.get(id);
      if (current?.trialPrice === undefined) continue;
      const next: Snapshot = { ...current, ts: Math.max(current.ts, ts) };
      delete next.trialPrice;
      set(next);
    }
  };

  /** starting：啟動那一次（與它的重試）現在的行情時鐘；排好的時段不給，沒查成就等下一個。 */
  const refresh = (slot: Micros, starting?: Micros): Promise<number> => {
    if (running) return running;
    // 還沒有商品清單（來源還沒起來）：什麼都查不到，這個時段不算刷新過，清單到了再查。
    if (!instruments.length && !snapshots.size) return Promise.resolve(0);
    doneSlot = Math.max(doneSlot, slot);
    const tries = unreached?.slot === slot ? unreached.tries : 0;
    unreached = undefined;
    running = (async () => {
      // 先記下這個時段（存進帳）再查：查到一半被強制結束，重開也算刷新過。
      const previous = options.scheduler.lastSnapshotSlot;
      await options.scheduler.markSnapshotSlot(slot);
      const list = instruments.length ? instruments : [...snapshots.keys()];
      let count = 0;
      let failed = false;
      const returned = new Set<InstrumentId>();
      const fresh = new Map<InstrumentId, Micros>();
      for (let i = 0; i < list.length; i += SNAPSHOT_BATCH) {
        const batch = list.slice(i, i + SNAPSHOT_BATCH);
        const askedAt = options.now?.() ?? 0;
        const outcome: QueryOutcome<Snapshot[]> = await options.scheduler.request<Snapshot[]>({
          kind: 'snapshot', key: `snapshot|${batch[0]}|${batch.length}`, estimateBytes: batch.length * BYTES_PER_SNAPSHOT, expectData: !options.mayBeEmpty,
          isEmpty: (value) => value.length === 0, run: () => options.adapter.snapshots(batch),
        });
        if (!outcome.ok) {
          options.log?.warn('snapshots.refresh-skipped', { reason: outcome.reason, code: outcome.code, done: count });
          // 沒查完：帳退回上一個時段（重開時再查；收盤後那一份還有備用的時段）。
          failed = true;
          const wait = starting !== undefined && outcome.reason === 'failed' && outcome.code === 'disconnected' ? DISCONNECTED_RETRY[tries] : undefined;
          if (wait !== undefined) unreached = { slot, tries: tries + 1, at: starting! + wait };
          break;
        }
        for (const incoming of outcome.value) {
          if (incoming.tradingDay !== tradingDay) continue;
          snapshots.set(incoming.instrument, combine(snapshots.get(incoming.instrument), incoming));
          returned.add(incoming.instrument);
          fresh.set(incoming.instrument, askedAt);
          count++;
        }
      }
      if (failed && options.scheduler.lastSnapshotSlot === slot) await options.scheduler.markSnapshotSlot(previous);
      if (count) {
        version++;
        if (!failed) refreshedAt = Math.max(refreshedAt ?? slot, slot);
        refreshCount++;
        options.onVersion(version, fresh);
        const day = tradingDay;
        if (day !== undefined && options.persist) {
          await options.persist(day, [...snapshots.values()]).catch((error: unknown) => options.log?.error('snapshots.persist-failed', error));
        }
        // 換日之後（tradingDay 換了）才查完的那一次，時段是前一天的，比新的一天收盤後的時段早：不算。
        if (!failed && day !== undefined && slot >= refreshSlots(options.venue, day, days).at(-1)!) {
          await options.scheduler.markClosingFetched(day);
          options.onClosing?.(day, returned);
        }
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
      regularTs.clear();
      trialTs.clear();
      openedAt.clear();
      unreached = undefined;
      dirty.clear();
      references.clear();
      doneSlot = -Infinity;
      for (const d of days) if (d.tradingDay === day) references.set(d.instrument, d.referencePrice);
      // 第一個時段（08:45）之前也有東西可以顯示：每一檔先放一份只有參考價的快照（量是 0、沒有成交價），資料時間是商品資料的時間。
      // 之後刷新回來的、即時的成交都比它新，照上面的規則蓋掉（backlog「每天 08:00～08:45 沒有全市場快照」）。
      for (const d of days) {
        if (d.tradingDay !== day) continue;
        snapshots.set(d.instrument, { type: 'snapshot', v: 0, instrument: d.instrument, source: 'core', ts: d.ts, tradingDay: day, referencePrice: d.referencePrice, volume: 0 });
      }
    },
    setReferences(day, days) {
      if (day !== tradingDay) return;
      for (const d of days) {
        if (d.tradingDay !== day) continue;
        references.set(d.instrument, d.referencePrice);
        const current = snapshots.get(d.instrument);
        if (!current) set({ type: 'snapshot', v: 0, instrument: d.instrument, source: 'core', ts: d.ts, tradingDay: day, referencePrice: d.referencePrice, volume: 0 });
        else if (current.referencePrice !== d.referencePrice) set({ ...current, referencePrice: d.referencePrice });
      }
    },
    reassign(day) {
      if (tradingDay === undefined) return;
      tradingDay = day;
      for (const snapshot of [...snapshots.values()]) set({ ...snapshot, tradingDay: day });
    },
    setInstruments(list) {
      instruments = [...list];
    },
    restore(list, always = false) {
      for (const snapshot of list) {
        // 換日時放的「只有參考價」的那一份比存起來的舊，照樣換成存起來的。
        const existing = snapshots.get(snapshot.instrument);
        if (snapshot.tradingDay !== tradingDay) continue;
        // 手上只有參考價的（盤中重開後才重新問到商品清單，時間比存著的新）：一樣放回來，留著新問到的參考價與時間（裝置不收比手上舊的）。
        const bare = existing !== undefined && existing.last === undefined && existing.volume === 0;
        if (!always && existing && !bare && existing.ts >= snapshot.ts) continue;
        const restored: Snapshot = { ...snapshot, source: 'core' };
        if (!always && bare && existing.ts > snapshot.ts) { restored.ts = existing.ts; restored.referencePrice = existing.referencePrice; }
        // 試撮價不放回來（重開之前的，可能已經開盤了；見檔頭）
        delete restored.trialPrice;
        trialTs.delete(snapshot.instrument);
        openedAt.delete(snapshot.instrument);
        snapshots.set(snapshot.instrument, restored);
        // 存起來的只有一個 ts（兩者裡晚的）：成交與五檔都當成那個時間。
        tradeTs.set(snapshot.instrument, snapshot.ts);
        bookTs.set(snapshot.instrument, snapshot.ts);
        if (snapshot.regularLast !== undefined) regularTs.set(snapshot.instrument, Math.min(snapshot.ts, days.regular(snapshot.tradingDay).at(-1)!.end)); // 收盤那一筆可能還沒到
      }
    },
    fillFromMinutes(instrument, minutes) {
      if (tradingDay === undefined) return;
      const sessions = days.regular(tradingDay);
      const bars = minutes.filter((b) => b.instrument === instrument && b.interval === '1m' && b.tradingDay === tradingDay && inSessions(b.start, sessions));
      const first = bars[0];
      if (!first) return;
      const last = bars.at(-1)!;
      const current = base(instrument, last.ts);
      if (!current) return;
      const next: Snapshot = {
        ...current, source: 'core',
        high: Math.max(current.high ?? -Infinity, ...bars.map((b) => b.high)),
        low: Math.min(current.low ?? Infinity, ...bars.map((b) => b.low)),
      };
      const guessed = openedAt.get(instrument);
      if (current.open === undefined || (guessed !== undefined && first.start < guessed)) {
        next.open = first.open;
        openedAt.set(instrument, first.start);
      }
      // 最後一根整根都比手上的成交新（存著的是早上那一份、之後都沒查到）才換。時間用那一根的開始：來源的歷史 K 寫的是結束的時間，
      // 還沒走完的那一根會在未來，把接著進來的成交擋掉。
      if (!days.hasExtended && (current.last === undefined || last.start > (tradeTs.get(instrument) ?? -Infinity))) {
        next.last = last.close;
        next.volume = Math.max(current.volume, bars.reduce((sum, b) => sum + b.volume, 0));
        next.ts = Math.max(current.ts, last.start);
        tradeTs.set(instrument, Math.max(tradeTs.get(instrument) ?? -Infinity, last.start));
        // 試撮之後真的成交過了：試撮價拿掉。
        if (last.start >= (trialTs.get(instrument) ?? Infinity)) {
          delete next.trialPrice;
          trialTs.delete(instrument);
        }
      }
      if (next.open === current.open && next.high === current.high && next.low === current.low && next.last === current.last && next.volume === current.volume && next.ts === current.ts && next.trialPrice === current.trialPrice) return;
      set(next);
    },
    applyTrade(trade) {
      if ((trade.session ?? 'regular') !== 'regular') return;
      if (trade.trial) { applyTrial(trade); return; }
      if (days.hasExtended) { applyByHours(trade); return; }
      const current = base(trade.instrument, trade.ts);
      if (!current || trade.ts < (tradeTs.get(trade.instrument) ?? -Infinity)) return;
      // 刷新回來的快照比這一筆新：這一筆已經算在裡面了。
      if (current.source !== 'core' && trade.ts < current.ts) return;
      tradeTs.set(trade.instrument, trade.ts);
      if (current.open === undefined) openedAt.set(trade.instrument, trade.ts);
      const next: Snapshot = {
        ...current, source: 'core', ts: Math.max(current.ts, trade.ts), last: trade.price,
        open: current.open ?? trade.price,
        high: Math.max(current.high ?? trade.price, trade.price),
        low: Math.min(current.low ?? trade.price, trade.price),
        volume: trade.cumVolume ?? current.volume + trade.size,
      };
      if (trade.cumTurnover !== undefined) next.turnover = trade.cumTurnover;
      // 比試撮新的真的成交：試撮結束了（比它舊、晚到的那一筆不算）
      if (next.trialPrice !== undefined && trade.ts >= (trialTs.get(trade.instrument) ?? -Infinity)) {
        delete next.trialPrice;
        trialTs.delete(trade.instrument);
      }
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
      expireTrials(now);
      if (tradingDay === undefined || running) return;
      let due: Micros | undefined;
      for (const slot of slots()) if (slot <= now) due = slot;
      if (due !== undefined && !slotDone(due)) void refresh(due);
      else if (unreached && now >= unreached.at) void refresh(unreached.slot, now);
    },
    refresh(now) {
      if (tradingDay === undefined) return Promise.resolve(0);
      const slot = slotOf(now);
      if (slotDone(slot)) {
        options.log?.info('snapshots.slot-done', { slot });
        doneSlot = Math.max(doneSlot, slot);
        return Promise.resolve(0);
      }
      return refresh(slot, now);
    },
    query(ids) {
      const day = tradingDay;
      if (day === undefined || !ids.length) return Promise.resolve(undefined);
      const run = (async () => {
        const fresh = new Map<InstrumentId, Micros>();
        const answered = new Set<InstrumentId>();
        // 每一次的請求名稱都不一樣：不和之前還沒回來的那一次合併（那一次是接回之前送的），也不和別的市場的合併。
        const n = ++queryCount;
        for (let i = 0; i < ids.length; i += SNAPSHOT_BATCH) {
          const batch = ids.slice(i, i + SNAPSHOT_BATCH);
          const askedAt = options.now?.() ?? 0;
          const outcome: QueryOutcome<Snapshot[]> = await options.scheduler.request<Snapshot[]>({
            kind: 'snapshot', key: `snapshot.query|${batch[0]}|${n}|${i}`, estimateBytes: batch.length * BYTES_PER_SNAPSHOT, expectData: false,
            isEmpty: (value) => value.length === 0, run: () => options.adapter.snapshots(batch),
          });
          if (!outcome.ok) {
            options.log?.warn('snapshots.query-failed', { reason: outcome.reason, code: outcome.code });
            return undefined;
          }
          for (const incoming of outcome.value) {
            answered.add(incoming.instrument);
            if (incoming.tradingDay !== day || tradingDay !== day) continue;
            set(combine(snapshots.get(incoming.instrument), incoming));
            fresh.set(incoming.instrument, askedAt);
          }
        }
        return { fresh, answered };
      })();
      queries.add(run);
      void run.finally(() => queries.delete(run)).catch(() => undefined);
      return run;
    },
    get: (instrument) => snapshots.get(instrument),
    all: () => [...snapshots.values()],
    get tradingDay() { return tradingDay; },
    get version() { return version; },
    get refreshedAt() { return refreshedAt; },
    get refreshCount() { return refreshCount; },
    async idle() {
      if (running) await running;
      while (queries.size) await Promise.allSettled([...queries]);
    },
  };
}
