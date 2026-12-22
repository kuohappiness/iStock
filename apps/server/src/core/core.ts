// 核心服務（docs/tasks/skeleton.md 第 3 段）：把轉接器、匯流排、K 棒、快照、查詢的排程、訂閱、儲存與自選股接在一起。
// - 轉接器推來的資料蓋上收到的時間（recvTs），送進匯流排；逐筆同時交給 K 棒與快照，五檔交給快照。
// - 世代在這些時候換：啟動（新的匯流排）、換日、向來源新訂閱（不是從保留中接回來的）、來源斷線後重連。
// - 交易日、時段、休市日都照市場規則（calendar.days，docs/plans/core-formats.md 4.1），不認得任何一個市場；下面寫的時刻是台股的。
// - 換日：行情時鐘過了換日的時刻（台股 08:00）、而且是交易日（或表上不知道的日子）才換；換世代、清掉前一天的即時狀態、載入新的商品資料。
//   換日和開盤是同一刻的市場（期貨 15:00）：收到新的一天的第一筆就馬上換，不等下一次 tick；K 棒當場收，快照與提醒要等參考價，先記著、換好再補。
// - 回補（docs/tasks/gap-backfill.md）：交接與斷線留下的缺口，盤中只補「正在看的那一檔」、每檔每天的次數有上限（scheduler.ts 的
//   intradayBackfillPerInstrument）；其餘的在收盤後（14:00 加寬限）補。都經過查詢的排程。斷線、睡醒之後重新接上、真的收到新的資料時
//   先補一次（不等交接分鐘結束），交接分鐘結束後整段再補一次。
// - 重開：資料庫的水位告訴 K 棒「已經寫到哪一根」，訂閱之後從下一分鐘算缺口；還沒補好的缺口一起帶回來。
// - 市場狀態：開盤 💡 10 分鐘（台股 09:10）還沒有開盤的資料時，是「市場狀態不明」（來源斷著時是「來源失聯」），不自己判定成休市。
// - 行情停了卻沒斷線（docs/tasks/stale-feed.md，stale.ts）：盤中訂著（股票的）成交卻一陣子沒資料，兩次快照證明漏了就把來源狀態改成重連中、
//   請轉接器 recover()；轉接器再說連上了也先不算，真的收到新的資料（時間晚於判定前最後一筆的）或收盤後放掉、換日才改回連著。
// - 日 K：收盤後那一份全市場快照（13:45，沒拿到時 14:15 起的備用時段，見 snapshots.ts）整份查完時，當天有成交的每一檔寫一根，不查歷史 K。
//   寫的時候被丟掉的（佇列滿了、寫入失敗）從那一份重寫；連續 3 次一根都沒寫進去就不再試（缺口留著，之後回補）。
//   換日之後那一份就沒了，前一天沒寫進去的缺口留著。正常關機時照樣寫完（最多等 STOP_WAIT_MS）；查完之後、寫進去之前
//   被強制結束的那一天沒有日 K（重開不再查）。
// - 除權息（docs/tasks/skeleton.md 5b、草案 2.10）：換日、載入 instrumentDay 時，前一個交易日有成交、參考價和那天的收盤價不一樣，
//   就記一個事件（不知道原因，kind 不寫），存進 market.sqlite、推給所有連著的裝置。前一天的收盤先看記憶體裡前一天有成交的快照；
//   沒有（剛啟動、只有換日時放的參考價）時看資料庫裡前一個交易日量大於 0 的日 K（以前的事件由歷史資料的來源補，第一版）。
//   前一天沒有成交時不記、也不往前找：交易所照前一天收盤時的買賣申報價調整了參考價，不是除權息（結果檔第 21 項）。
import { kindRules, localParts, localToMicros, marketOf, MICROS_PER_MINUTE, parseInstrumentId } from '@istock/model';
import type { Adapter, Bar, CorporateAction, Instrument, InstrumentDay, InstrumentId, MarketClock, MarketData, Micros, Snapshot, SourceStatus, TradingDay, Venue } from '@istock/sdk';
import { createBarSynthesizer } from './bars.ts';
import type { BarSynthesizer, GapRange } from './bars.ts';
import { createBus } from './bus.ts';
import type { Bus } from './bus.ts';
import { openedAt, stageOf } from './calendar.ts';
import type { TradingCalendar } from './calendar.ts';
import type { Logger } from './log.ts';
import { createScheduler, realTimers } from './scheduler.ts';
import type { Scheduler, SchedulerLimits, SchedulerStatus, Timers } from './scheduler.ts';
import { createSnapshotStore } from './snapshots.ts';
import type { SnapshotStore } from './snapshots.ts';
import { createSubscriptionManager } from './subscriptions.ts';
import type { Mode, Purpose, SubscriptionManager } from './subscriptions.ts';
import { createUserSettingsService } from './user-settings.ts';
import { createDrawingService } from './drawings.ts';
import type { DrawingService } from './drawings.ts';
import type { UserSettingsService } from './user-settings.ts';
import { createWatchlistService } from './watchlist.ts';
import type { WatchlistService } from './watchlist.ts';
import type { WatchlistAlways } from '@istock/model';
import { createAlertService, SLEEP_GAP_MICROS } from './alerts.ts';
import type { AlertService } from './alerts.ts';
import { createStaleWatch } from './stale.ts';
import type { StaleLimits, StaleWatch } from './stale.ts';
import type { Storage, StorageStats } from '../storage/storage.ts';
import type { BarRow, GapRecord } from '../storage/market-db.ts';

/** 自選股的需求用這個名字記（整份清單一份，不分裝置）。 */
const WATCHLIST_DEVICE = 'watchlist';
/** 到價提醒的訂閱（第一批 4b 第 1 點）：伺服器自己持有，不屬於任何裝置。 */
const ALERTS_DEVICE = 'alerts';
/** 💡 開盤之後這麼久都沒有開盤的資料，狀態是「市場狀態不明」。 */
const NO_DATA_AFTER = 10 * MICROS_PER_MINUTE;
/** 換日途中快照與提醒最多先記幾筆（清單查很久時，不把記憶體吃光）；丟掉的由累計量與下一次刷新補回來。 */
const HELD_LIMIT = 200_000;
/** 成交的時間比行情時鐘早到多久以內算是電腦的時鐘慢了一點；再多就是來源的時間壞了。 */
const CLOCK_BEHIND = MICROS_PER_MINUTE;
/** 💡 回補失敗、或來源的歷史 K 還沒更新到那裡時，隔多久再試（系統時鐘，微秒）；同一檔連續沒補齊就每次加倍，一檔補不回來時不會很快用完一天的次數。 */
const BACKFILL_RETRY_MICROS = 60 * 1_000_000;
const BACKFILL_RETRY_MAX_MICROS = 16 * BACKFILL_RETRY_MICROS;
/** 💡 接上之後這麼久還沒有新的成交（冷門股）：次數不多時也先補一次，不等到有成交。 */
const QUIET_MICROS = 2 * MICROS_PER_MINUTE;
/** 收盤後同一檔最多真的查幾次歷史 K（查到了卻還沒補齊、或查詢失敗都算一次）；之後留給 30 天的回補（backlog）。 */
const AFTER_CLOSE_TRIES = 2;
/** 一檔一天的 1 分 K 歷史，估計的流量（位元組）。 */
const HISTORY_BYTES = 270 * 250;
/** 💡 日 K 每批幾根（每批等寫完再排下一批）。 */
const DAILY_BATCH = 1_000;
/** 日 K 連續幾輪一根都沒寫進去就不再試（缺口留著）。 */
const DAILY_TRIES = 3;
/** 💡 快照推給裝置，每檔每秒最多 4 次。 */
const SNAPSHOT_FLUSH_MICROS = 250_000;
/** 關機時等每一件事最多幾毫秒（真實時間）：等不到就往下做，排著的 K 棒照樣寫完、儲存照樣關。 */
const STOP_WAIT_MS = 5_000;
/** 商品清單查不到時，多久再查（毫秒；每次加倍，最多 5 分鐘）。 */
const INSTRUMENTS_RETRY_MS = 30_000;
const INSTRUMENTS_RETRY_MAX_MS = 300_000;
/**
 * 清單有了、當天的參考價還沒有（換日時來源的商品資料還是前一天的：換日那一刻的 shioaji 是這樣，之後會不會自己換 💡 還不知道，〈平台事實〉）：
 * 開盤前請轉接器重新登入一次（relogin，一天成功一次，條件見 askRelogin），再前 REFERENCES_FAST_TRIES 次每 10 分鐘再查，之後每 30 分鐘，到收盤為止
 * （一天最多十幾次，每次照清單的流量記帳）。
 */
const REFERENCES_RETRY_MS = 10 * 60_000;
const REFERENCES_SLOW_RETRY_MS = 30 * 60_000;
const REFERENCES_FAST_TRIES = 6;
/** 今天的參考價至少要有來源給的（有日期的）幾成才算換好了。 */
const REFERENCES_COMPLETE = 0.9;

/** 換日前記憶體裡的快照（前一天的）：看參考價有沒有變用。 */
type PreviousSnapshots = ReadonlyMap<InstrumentId, { tradingDay: TradingDay; volume: number; last?: number | undefined }>;

/** 等 promise 最多 ms 毫秒；逾時回 false（promise 本身不會停下，結果丟掉）。 */
async function waitAtMost(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  try {
    return await Promise.race([promise.then(() => true, () => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export type MarketState = 'normal' | 'closed' | 'unknown' | 'sourceDown';

export interface CoreStatus {
  bootId: string;
  tradingDay: TradingDay | undefined;
  market: MarketState;
  source: SourceStatus['state'] | undefined;
  scheduler: SchedulerStatus | undefined;
  lateBars: number;
  storage: StorageStats;
  snapshotRefreshes: number;
  /** 商品清單有幾檔（0 是還沒查到）。 */
  instruments: number;
  /** 商品清單最後一次查不到的原因；查到了就沒有。 */
  instrumentsFailure: { reason: string; code: string | undefined; message?: string | undefined } | undefined;
  /** 清單有了、今天的參考價還沒拿到：再查了幾次、是不是已經不再查（收盤了）；拿到了就沒有。 */
  referencesMissing?: { tries: number; gaveUp: boolean } | undefined;
}

export interface CoreOptions {
  /** 建轉接器：推來的資料交給 emit。 */
  createAdapter(emit: (data: MarketData) => void): Adapter;
  /** 行情時鐘（模擬行情用轉接器自己的）。 */
  clock: MarketClock;
  venue: Venue;
  calendar: TradingCalendar;
  storage: Storage;
  /** 額度：說明書的 quotas 與使用者的設定取小的。 */
  quota: number;
  systemNow?: () => Micros;
  timers?: Timers;
  schedulerLimits?: Partial<SchedulerLimits>;
  graceMicros?: number;
  retentionMicros?: number;
  bootId?: string;
  log?: Logger | undefined;
  /** 自己每 50 毫秒跑一次 tick（測試不開，手動呼叫）。 */
  autoTick?: boolean;
  /** 兩次 tick 隔多久當成電腦睡著過（到價提醒的中斷，4c）；測試的時鐘一步走很多秒時放大。 */
  sleepGapMicros?: number;
  /** 到價提醒的補查最多等多久（毫秒；預設 10 秒）；測試的時鐘一步走好幾秒、不等真的查詢時放大。 */
  alertBackfillTimeoutMs?: number;
  /** 行情停了卻沒斷線的偵測（docs/tasks/stale-feed.md）的時間與數量；測試換掉。 */
  staleLimits?: Partial<StaleLimits>;
}

export interface Core {
  readonly bus: Bus;
  readonly adapter: Adapter;
  readonly bars: BarSynthesizer;
  readonly snapshots: SnapshotStore;
  readonly subscriptions: SubscriptionManager;
  readonly watchlist: WatchlistService;
  /** 跟著人走的設定（docs/tasks/ma-lines.md 3.8）。 */
  readonly userSettings: UserSettingsService;
  /** 使用者畫的線（docs/tasks/drawing.md 第 2 段）。 */
  readonly drawings: DrawingService;
  /** 到價提醒（第一批第 4 段）。 */
  readonly alerts: AlertService;
  /** 行情停了卻沒斷線的偵測（docs/tasks/stale-feed.md）。 */
  readonly stale: Pick<StaleWatch, 'stale' | 'attempt' | 'idle'>;
  /** start() 之後才有。 */
  readonly scheduler: Scheduler;
  readonly tradingDay: TradingDay | undefined;
  start(): Promise<void>;
  /** 行情時鐘走到現在：換日、收完 K 棒、刷新快照、退訂保留過期的、回補、市場狀態。 */
  tick(): Promise<void>;
  /** 這台裝置這個用途要的那幾檔。 */
  setDemand(device: string, purpose: Purpose, instruments: readonly InstrumentId[]): void;
  /** 這條連線正在看的自選股群組（自選股第 2 段）。 */
  setViewingGroups(device: string, groupIds: readonly string[], instruments?: readonly InstrumentId[]): void;
  /** 連線斷了：它要的、正在看的群組都拿掉。 */
  removeDevice(device: string): void;
  /** 這個用途的裝置要收哪幾條資料流（第 3 段第 2 點的表）。 */
  streamsFor(purpose: Purpose | 'watchlist', instrument: InstrumentId): string[];
  mode(instrument: InstrumentId): Mode | undefined;
  /** 自選股的即時狀態（watchlist.live）：每一組幾檔不是即時、一直即時的群組比名額多幾檔。 */
  watchlistLive(): { notRealtime: Record<string, number>; always: WatchlistAlways };
  instrument(id: InstrumentId): Instrument | undefined;
  /** 這個交易日的商品清單（GET /api/instruments）。 */
  instrumentList(): Instrument[];
  status(): CoreStatus;
  /** 正常關機：停掉轉接器與計時器，排著的 K 棒都寫完再關儲存。 */
  stop(): Promise<void>;
}

export function createCore(options: CoreOptions): Core {
  const { clock, venue, calendar, storage, log } = options;
  const systemNow = options.systemNow ?? (() => Date.now() * 1000);
  const timers = options.timers ?? realTimers;
  const grace = options.graceMicros ?? 2_000_000;
  const bus = createBus(options.bootId === undefined ? {} : { bootId: options.bootId });
  /** 這個市場的時段與交易日（含使用者標的臨時休市）。 */
  const market = calendar.days(venue);
  const lastSession = (day: TradingDay) => market.sessions(day).at(-1)!;

  const instruments = new Map<InstrumentId, Instrument>();
  let days: InstrumentDay[] = [];
  let tradingDay: TradingDay | undefined;
  let scheduler: Scheduler | undefined;
  /** 商品清單最後一次查不到的原因（查到了就清掉；status 印出來）。 */
  let instrumentsFailure: { reason: string; code: string | undefined; message?: string | undefined } | undefined;
  let instrumentsRetryMs = INSTRUMENTS_RETRY_MS;
  let nextInstrumentsAt = 0;
  let instrumentsRetrying: Promise<void> | undefined;
  /**
   * 今天的參考價還沒拿到（清單有了）：再查了幾次、下一次的時間（系統時鐘；Infinity 是不再查），和換日前記憶體裡的快照
   * （拿到之後看除權息用）。拿到了、換日或清單還沒有時是 undefined。
   */
  let referencesPending: { day: TradingDay; tries: number; nextAt: number; previous: PreviousSnapshots } | undefined;
  let referencesRetrying: Promise<void> | undefined;
  /** 還可以請轉接器重新登入的那一天（換日時設、重新登入了就清掉；開機那一天不設）。 */
  let reloginDay: TradingDay | undefined;
  /** 最後一次查清單時，今天的參考價只有一部分（來源換到一半）。 */
  let referencesPartial = false;
  /** 這一次換日前記憶體裡的快照：清單換日時查不到、之後才查到時，看除權息用。 */
  let dayPrevious: PreviousSnapshots = new Map();
  /** 核心認定的來源狀態（裝置、到價提醒、K 棒照這個）；判定行情停了時和轉接器說的不一樣。 */
  let sourceState: SourceStatus['state'] | undefined;
  /** 轉接器最後一次說的狀態。 */
  let adapterState: SourceStatus['state'] | undefined;
  /** 最後一筆即時資料的時間（行情時鐘）：判定停了時 K 棒從這裡停收。 */
  let lastLiveTs: Micros | undefined;
  let marketSeen = false;
  let marketState: MarketState = 'normal';
  let lastSnapshotFlush = -Infinity;
  /** 上一次 tick 的系統時鐘與行情時鐘：兩次之間隔太久就是電腦睡著過（見 tick）。 */
  let lastTick: { system: Micros; now: Micros } | undefined;
  const sleepGap = options.sleepGapMicros ?? SLEEP_GAP_MICROS;
  let rolling: Promise<void> | undefined;
  let tickTimer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  /** 正在回補、等下一次再試（連續幾次沒補齊；補齊了、重新接上就重來）、今天盤中已經不能補的。 */
  const backfilling = new Set<InstrumentId>();
  const retries = new Map<InstrumentId, { at: Micros; times: number }>();
  const noIntraday = new Set<InstrumentId>();
  /** 日 K：收盤後那一份拿到了的交易日、還沒寫進去的那幾檔、正在寫的那一輪、連續幾輪一根都沒寫進去。 */
  let closingDay: TradingDay | undefined;
  const dailyTodo = new Set<InstrumentId>();
  let dailyRunning: Promise<void> | undefined;
  let dailyStalls = 0;
  /** 收盤後真的查過幾次歷史 K。 */
  const afterCloseTries = new Map<InstrumentId, number>();
  /** 正在看的（任何一台裝置）。 */
  const viewing = new Map<string, Set<InstrumentId>>();

  const instrumentStreams = (instrument: InstrumentId, kind: 'trade' | 'book') => (kind === 'trade'
    ? [`trade|${instrument}|regular`, `bar|${instrument}|regular|1m`]
    : [`book|${instrument}|regular`]);

  const toGapRecord = (gap: GapRange, reason: GapRecord['reason']): GapRecord => ({ ...gap, interval: '1m', reason });

  /** 指數（docs/tasks/market-index.md）：推播可能只有價格（量 0），有沒有成交改看價格；1 分 K 的量與成交金額用累計的差。 */
  const isIndex = (id: InstrumentId) => instruments.get(id)?.kind === 'index';
  /** 這一檔的種類在市場規則裡的那一份（交易單位、契約乘數、有沒有除權息）。 */
  const kindOf = (id: InstrumentId) => {
    const instrument = instruments.get(id);
    return instrument && kindRules(instrument.venue, instrument.kind);
  };
  /** 這一份快照裡今天有成交：股票看量，指數看有沒有成交價。 */
  const traded = (s: Snapshot) => s.volume > 0 || (isIndex(s.instrument) && s.last !== undefined && s.last > 0);

  const bars = createBarSynthesizer({
    priceDecimals: (id) => instruments.get(id)?.priceDecimals ?? 2,
    isIndex,
    graceMicros: grace,
    days: (v) => calendar.days(v),
    multiplier: (id) => kindOf(id)?.multiplier ?? 1,
    events: {
      onBar(bar, change) {
        bus.publish(bar);
        if (change !== 'forming') storage.enqueueBars([{ table: 'bar', bar }]);
      },
      onLiveBar(bar) { storage.enqueueBars([{ table: 'bar_live', bar }]); },
      onGap(gap) { storage.recordGaps([toGapRecord(gap, 'handoff')]); },
      onGapResolved(gap) {
        storage.resolveGaps([toGapRecord(gap, 'handoff'), toGapRecord(gap, 'queue')]);
      },
    },
  });

  // 寫入的佇列滿了丟掉的那幾分鐘：和交接的缺口一樣用歷史 K 補。
  // 丟掉的日 K：從收盤後那一份重寫（寫進去時把日 K 的缺口標成補好）；換日之後就沒有那一份了，缺口留著。
  storage.onDropped((gaps) => {
    for (const gap of gaps) {
      if (gap.interval === '1m') bars.addPending(gap);
      else if (gap.interval === '1d' && gap.tradingDay === closingDay) dailyTodo.add(gap.instrument);
    }
  });

  let adapter: Adapter;
  const subscriptions = createSubscriptionManager({
    adapter: { subscribe: (i, k) => adapter.subscribe(i, k), unsubscribe: (i, k) => adapter.unsubscribe(i, k), liveKinds: (i) => adapter.liveKinds?.(i) },
    limit: options.quota,
    systemNow,
    timers,
    ...(options.retentionMicros === undefined ? {} : { retentionMicros: options.retentionMicros }),
    log,
    events: {
      onStarted(instrument, kind) {
        // 向來源新訂到：換世代（保留中接回來的不會到這裡）。
        bus.renew(instrumentStreams(instrument, kind));
        if (kind === 'trade') {
          subscribedAt.set(instrument, clock.now());
          bars.liveStarted(instrument, clock.now());
          // 訂到之前的成交本來就收不到：行情停了的偵測不比這一檔。
          stale.forget(instrument);
        }
      },
      onStopped(instrument, kind) {
        if (kind === 'trade') bars.liveStopped(instrument, clock.now());
      },
      onMode(instrument, mode) {
        bus.broadcast(`mode|${instrument}`, { instrument, mode: mode ?? 'none' });
        liveDirty = true;
        // 到價提醒記下即時訂閱斷掉的時段（接回之後用快照補比那一段，4b 第 2 點）。
        alerts.onLiveMode(instrument, mode);
      },
      onWatchlistRoom() { liveDirty = true; },
    },
  });

  const activeTrades = () => subscriptions.units().filter((u) => u.kind === 'trade' && u.state === 'active').map((u) => u.instrument);
  /**
   * 行情停了卻沒斷線的偵測只看股票（大盤指數第 3 段）：永豐的指數走另一條推播、約 5 秒一筆，股票停了指數可能還在推，
   * 算進來就看不出股票停了。指數的資料不算「收到資料」、不當查快照的那幾檔。
   */
  const watchedTrades = () => activeTrades().filter((id) => !isIndex(id));

  /** 換日的那一刻就開盤（第一段沒有開盤前）：成交會和換日一起到。 */
  const startsAtOpen = (day: TradingDay) => market.startsAt(day) === market.sessions(day)[0]!.start;
  /** 有這種時段的市場才要看每一筆（台股 08:00 換日、09:00 開盤，不用）。 */
  const switchesAtOpen = marketOf(venue).sessions.some((s) => s.preopen === undefined);
  /** 來源最近一次連上（或電腦醒來）、每一檔最近一次訂到是什麼時候。換日就開盤的市場用來看開盤那一刻有沒有在收。 */
  let connectedSince = Infinity;
  const subscribedAt = new Map<InstrumentId, Micros>();
  /** 換日前就丟掉過「明天的」成交的那幾檔（見 enterDay）。 */
  const missed = new Set<InstrumentId>();
  /** 接上之後收到過新的資料了（看資料自己的時間：睡著前送到一半的不算；股票、指數、五檔都算）。 */
  let flowing = false;
  /** 來源重新連上、電腦醒來。之前查不到的多半是因為斷線：不用再等，資料來了就能再查。 */
  const reconnected = (ts: Micros) => {
    connectedSince = ts;
    flowing = false;
    retries.clear();
  };
  const liveAt = (instrument: InstrumentId, ts: Micros) => !missed.has(instrument) && Math.max(connectedSince, subscribedAt.get(instrument) ?? Infinity) <= ts;

  /** 換日途中（還沒有參考價）收到的成交與五檔：快照與到價提醒換好再補。 */
  const held: MarketData[] = [];
  const releaseHeld = () => {
    for (const data of held.splice(0)) {
      if (stopped) return;
      applyToSnapshot(data);
    }
  };
  const applyToSnapshot = (data: MarketData) => {
    if (data.type === 'trade') {
      snapshots.applyTrade(data);
      // 到價提醒在收到成交的那一刻判斷（快照的高低已經含這一筆，補查的基準用）。
      alerts.onTrade(data);
    } else if (data.type === 'book') snapshots.applyBook(data);
  };

  /** 開始換日。前一個還沒換好又要換（電腦睡過頭）：前一個查完發現已經不是那一天就停下來，不擋後面的。 */
  const startRollover = (day: TradingDay, now: Micros): Promise<void> => {
    held.length = 0;
    const current: Promise<void> = rollover(day, now).finally(() => {
      if (rolling !== current) return;
      rolling = undefined;
      releaseHeld();
    });
    rolling = current;
    return current;
  };

  /**
   * 換日就開盤的市場，成交與五檔先過這一關：新的一天的第一筆讓核心馬上換日。回傳要不要處理。
   * 不用的：前一天晚到的（那天的快照與 K 棒已經清掉了）、休市日來源照樣推來的、時間比現在晚很多的（來源的時間壞了）。
   */
  const enterDay = (data: Extract<MarketData, { type: 'trade' | 'book' }>): boolean => {
    noteSleep(clock.now(), systemNow());
    const day = market.at(data.ts)?.tradingDay;
    if (day === undefined || day === tradingDay) return true;
    if (day < tradingDay! || !market.isOpen(day)) return false;
    if (data.ts > clock.now() + CLOCK_BEHIND) {
      // 也可能是電腦的時鐘慢太多、真的開盤了：這一檔換日時當成沒在收，第一根等歷史 K。
      if (data.type === 'trade' && !missed.has(data.instrument)) {
        missed.add(data.instrument);
        log?.warn('core.data-ahead', { instrument: data.instrument, seconds: Math.round((data.ts - clock.now()) / 1_000_000) });
      }
      return false;
    }
    startRollover(day, clock.now()).catch((error: unknown) => log?.error('core.rollover-failed', error));
    return true;
  };

  const onData = (incoming: MarketData) => {
    if (stopped) return;
    const data = { ...incoming, recvTs: systemNow() } as MarketData;
    if (switchesAtOpen && tradingDay !== undefined && (data.type === 'trade' || data.type === 'book') && !enterDay(data)) return;
    accept(data);
  };

  const snapshotOf = (data: MarketData) => {
    if (!switchesAtOpen || !rolling) applyToSnapshot(data);
    else if (held.length < HELD_LIMIT) {
      held.push(data);
      if (held.length === HELD_LIMIT) log?.warn('core.held-full', { tradingDay });
    }
  };

  const accept = (data: MarketData) => {
    if ((data.type === 'trade' || data.type === 'book') && data.ts >= connectedSince) flowing = true;
    switch (data.type) {
      case 'trade':
        // 判定行情停了之後的第一筆新資料：先恢復來源狀態（換世代、K 棒開始收、到價提醒知道接回了），再處理這一筆。
        if (!isIndex(data.instrument)) {
          if (isFresh(data.ts) && stale.data(data.recvTs!)) staleEnd('data');
          noteLive(data.ts);
        }
        if (!data.trial && (data.session ?? 'regular') === 'regular') marketSeen = true;
        bus.publish(data);
        bars.trade(data);
        snapshotOf(data);
        break;
      case 'book':
        if (isFresh(data.ts) && stale.data(data.recvTs!)) staleEnd('data');
        noteLive(data.ts);
        bus.publish(data);
        snapshotOf(data);
        break;
      case 'sourceStatus': {
        adapterState = data.state;
        // 判定行情停了：轉接器重連之後說連上了也先不算，真的收到資料才算（docs/tasks/stale-feed.md 3.4）。
        if (stale.stale && data.state === 'connected') {
          log?.info('core.source-stale-held', { source: data.source });
          break;
        }
        setSource(data);
        break;
      }
      default:
        bus.publish(data);
    }
  };

  /** 來源狀態變了：推給裝置；斷了 K 棒停收，接回來換世代、K 棒從那時開始收。 */
  function setSource(data: SourceStatus) {
    const previous = sourceState;
    sourceState = data.state;
    if (data.state === 'connected' && previous !== 'connected') reconnected(data.ts);
    // 進出「連著」：行情停了的偵測，基準重來（斷線那段本來就收不到）。
    if ((previous === 'connected') !== (data.state === 'connected')) stale.rebase();
    bus.publish(data);
    // 裝置上方顯示來源的狀態（docs/tasks/skeleton.md 5a 第 2 點）：變了才推。連上時的那一份在 hello 裡。
    if (previous !== data.state) bus.broadcast('source', { state: data.state });
    if (previous === 'connected' && data.state !== 'connected') {
      log?.warn('core.source-down', { source: data.source, state: data.state });
      for (const instrument of activeTrades()) bars.liveStopped(instrument, data.ts);
    } else if (previous !== undefined && previous !== 'connected' && data.state === 'connected') {
      // 重連：這個來源的每一檔換世代，K 棒從第一筆即時成交開始交接。
      log?.info('core.source-reconnected', { source: data.source });
      const subscribed = new Set(subscriptions.units().map((u) => u.instrument));
      bus.renewWhere((stream) => subscribed.has(stream.split('|')[1] ?? ''));
      for (const instrument of activeTrades()) bars.liveStarted(instrument, data.ts);
    }
  }
  /** 核心自己改來源狀態（判定行情停了、恢復）：照轉接器送來的同樣處理。 */
  const sourceStatusAt = (state: SourceStatus['state'], ts: Micros): SourceStatus => ({ type: 'sourceStatus', v: 0, source: adapter.source, ts, venue, state });

  /**
   * 判定停了之後恢復（收到資料、收盤後放掉、換日）：轉接器說連著才改回連著。時間用現在的行情時鐘，不用那筆資料自己的時間
   * （資料的時間不晚於停收的時間時，停住那段不會記成缺口）。到價提醒馬上看一次來源狀態：接回後第一筆觸發的才會標晚到。
   */
  function staleEnd(reason: 'data' | 'closed' | 'rollover') {
    log?.info('core.source-stale-end', { source: adapter.source, reason });
    if (adapterState === 'connected' && sourceState !== 'connected') {
      setSource(sourceStatusAt('connected', clock.now()));
      alerts.tick();
    }
  }

  /** 判定停了時最後一筆資料的時間：之後收到時間不晚於它的（重訂時重播的舊資料）照常處理，但不算恢復。 */
  let staleLastTs: Micros | undefined;
  const isFresh = (ts: Micros) => !stale.stale || staleLastTs === undefined || ts > staleLastTs;
  /** 最後一筆資料的時間只往前走，壞的時間（不是有限的數字）不收。 */
  const noteLive = (ts: Micros) => { if (Number.isFinite(ts)) lastLiveTs = Math.max(lastLiveTs ?? -Infinity, ts); };

  const isContinuous = (now: Micros) => market.phase(now) === 'continuous' && market.at(now)?.tradingDay === tradingDay;
  let probeCount = 0;
  const stale: StaleWatch = createStaleWatch({
    systemNow,
    log,
    ...(options.staleLimits ? { limits: options.staleLimits } : {}),
    // 便宜的先看：這個每 50 毫秒跑一次。判定停了之後，轉接器自己還沒說連上（重連中）時不查、不加重，等它連上再從頭算。
    watching: () => (stale.stale ? adapterState === 'connected' : sourceState === 'connected') && scheduler !== undefined && isContinuous(clock.now()) && watchedTrades().length > 0,
    // 訂到成交的裡面成交量最大的幾檔（越熱門，一段時間內有成交的機會越大）。
    instruments: () => watchedTrades()
      .map((id) => ({ id, volume: snapshots.get(id)?.volume ?? 0 }))
      .sort((a, b) => b.volume - a.volume || (a.id < b.id ? -1 : 1))
      .slice(0, stale.limits.instruments)
      .map((x) => x.id),
    async probe(ids) {
      const day = tradingDay;
      if (!scheduler || day === undefined) return { ok: false, unreachable: false };
      const outcome = await scheduler.request<Snapshot[]>({
        kind: 'snapshot', key: `stale.probe|${++probeCount}`, estimateBytes: ids.length * 300, expectData: false,
        isEmpty: (value) => value.length === 0, run: () => adapter.snapshots(ids),
      });
      if (!outcome.ok) {
        // 來源回斷線或逾時才算查不到；被排程器擋下（額度、當天停了、關機）不算。
        const unreachable = outcome.reason === 'failed' && (outcome.code === 'disconnected' || outcome.code === 'timeout');
        log?.info('core.stale-probe', { ok: false, reason: outcome.reason, code: outcome.code, unreachable });
        return { ok: false, unreachable };
      }
      const volumes = new Map<InstrumentId, number>();
      for (const snapshot of outcome.value) if (snapshot.tradingDay === day) volumes.set(snapshot.instrument, snapshot.volume);
      log?.info('core.stale-probe', { ok: true, instruments: volumes.size });
      return { ok: true, volumes };
    },
    onStale(evidence, attempt, quietMicros) {
      log?.warn('core.source-stale', { source: adapter.source, evidence, attempt, quietSeconds: Math.round(quietMicros / 1_000_000) });
      // K 棒從最後一筆資料那時停收（不晚於現在）。
      const now = clock.now();
      // 封頂在現在：一筆時間在未來的資料不會讓這一段到收盤都恢復不了。
      if (attempt === 1) staleLastTs = lastLiveTs === undefined ? undefined : Math.min(lastLiveTs, now);
      if (sourceState === 'connected') setSource(sourceStatusAt('reconnecting', Math.min(lastLiveTs ?? now, now)));
      // 轉接器重連時丟錯：記一行，不往上丟（查詢回來的那條路沒有人接）。
      try { adapter.recover?.({ attempt, evidence }); } catch (error) {
        log?.warn('core.source-recover-failed', { source: adapter.source, code: (error as { code?: unknown } | undefined)?.code });
      }
    },
  });

  adapter = options.createAdapter(onData);

  const snapshots = createSnapshotStore({
    source: adapter.source,
    venue,
    days: market,
    adapter: { snapshots: (ids) => adapter.snapshots(ids) },
    get scheduler() { return scheduler!; },
    publish: (snapshot) => bus.publish(snapshot),
    persist: (day, list) => storage.saveSnapshots(day, list),
    onClosing(day, returned) {
      if (day !== tradingDay) return;
      closingDay = day;
      dailyStalls = 0;
      // 只寫這一次有回來的那幾檔：少回的那一檔手上是盤中的價量（R4-S3）。
      let missing = 0;
      for (const snapshot of snapshots.all()) {
        if (snapshot.tradingDay !== day || !traded(snapshot)) continue;
        if (returned.has(snapshot.instrument)) dailyTodo.add(snapshot.instrument); else missing++;
      }
      if (missing) log?.warn('core.daily-missing', { instruments: missing });
      writeDaily();
    },
    now: systemNow,
    onVersion(version, fresh) {
      if (snapshots.all().some((s) => s.volume > 0)) marketSeen = true;
      // 用快照的那幾檔的提醒照當天最高、最低價判斷（4b 第 2 點）。
      alerts.onSnapshots(fresh);
      bus.broadcast('snapshot.version', { version, refreshedAt: snapshots.refreshedAt ?? null });
    },
    log,
  });

  /** 每一組有幾檔不是即時（watchlist.live）要重算：模式或清單變了，下一次 tick 算一次（一次換組會變幾百檔，不每一檔都算）。 */
  let liveDirty = false;
  let liveSent = '';
  const watchlistLive = () => ({
    notRealtime: watchlist.notRealtime((id) => subscriptions.mode(id)),
    always: watchlist.alwaysOver((id) => subscriptions.coveredAbove(id), subscriptions.watchlistQuota()),
  });
  const sendLive = () => {
    liveDirty = false;
    const live = watchlistLive();
    const text = JSON.stringify(live);
    if (text === liveSent) return;
    liveSent = text;
    bus.broadcast('watchlist.live', live);
  };
  const watchlist = createWatchlistService({
    storage,
    systemNow,
    log,
    onInstruments(list, tiers) {
      subscriptions.setWatchlistOrder(list, tiers);
      subscriptions.setDemand(WATCHLIST_DEVICE, 'watchlist', list);
    },
    onRefreshed: () => { liveDirty = true; },
  });

  const userSettings = createUserSettingsService({ storage, log });
  const drawings = createDrawingService({ storage, systemNow, log });

  /** 當天每一檔的參考價與漲跌停（到價提醒用）。 */
  let dayOf = new Map<InstrumentId, InstrumentDay>();
  const alerts: AlertService = createAlertService({
    storage,
    systemNow,
    log,
    market: {
      tradingDay: () => tradingDay,
      instrument: (id) => instruments.get(id),
      instrumentDay: (id) => dayOf.get(id),
      snapshot: (id) => snapshots.get(id),
      mode: (id) => subscriptions.mode(id),
      watching: () => inSession(clock.now()),
      phase: () => phaseAt(clock.now()),
      connected: () => sourceState === 'connected',
      openAt: () => (tradingDay === undefined ? undefined : openedAt(market, tradingDay, clock.now())),
    },
    quota: () => subscriptions.baseLimit,
    // 補查（4c 第 2 點）：只查那幾檔的快照，併進快照之後回傳有回來的那幾檔。
    backfill: (ids) => snapshots.query(ids),
    timers,
    venue,
    ...(options.sleepGapMicros === undefined ? {} : { sleepGapMicros: options.sleepGapMicros }),
    ...(options.alertBackfillTimeoutMs === undefined ? {} : { backfillTimeoutMs: options.alertBackfillTimeoutMs }),
    onInstruments: (list) => { if (!stopped) subscriptions.setDemand(ALERTS_DEVICE, 'alert', list); },
  });

  /** 今天的盤（到價提醒 4c）；還沒換日過是 undefined。 */
  const phaseAt = (now: Micros) => (tradingDay === undefined ? undefined : stageOf(market, tradingDay, now));

  /** 盤中而且來源連著（到價提醒的「改用快照」只在這時計時、推；來源斷線歸 4c）。 */
  const inSession = (now: Micros) => sourceState === 'connected' && phaseAt(now) === 'open';

  /**
   * 當天的商品資料與參考價：market.sqlite 裡有這一天的就用（重開不再查一次；查詢停掉的那天重開也有參考價，
   * 自選股的列照樣用即時的成交更新），沒有才向來源查，查到了存起來。
   */
  const loadInstruments = async (day: TradingDay) => {
    let value = await storage.loadInstruments(day).catch((error: unknown) => { log?.error('core.instruments-cache-failed', error); return undefined; });
    if (value) log?.info('core.instruments-cached', { instruments: value.instruments.length });
    else {
      const outcome = await scheduler!.request<{ instruments: Instrument[]; days: InstrumentDay[] }>({
        kind: 'instrument.list', key: `instrument.list|${day}`, estimateBytes: 2_000_000, expectData: true,
        isEmpty: (v) => v.instruments.length === 0,
        run: () => adapter.instruments(),
      });
      if (!outcome.ok) {
        referencesPartial = false;
        log?.warn('core.instruments-failed', { reason: outcome.reason, code: outcome.code, message: outcome.message, retryInMs: instrumentsRetryMs });
        instrumentsFailure = { reason: outcome.reason, code: outcome.code, message: outcome.message };
        return;
      }
      instrumentsFailure = undefined;
      // 查的期間換了日：這一份是前一天的，不用（換日自己會再查）。
      if (tradingDay !== day) return;
      const today = outcome.value.days.filter((d) => d.tradingDay === day);
      referencesPartial = today.length > 0 && today.length < outcome.value.days.length * REFERENCES_COMPLETE;
      // 來源剛好換到一半（今天的不到有日期的九成）：當成還沒換好，不用、不存，之後再查。
      if (referencesPartial) {
        log?.warn('core.references-partial', { tradingDay: day, references: today.length, dated: outcome.value.days.length });
      }
      value = { instruments: outcome.value.instruments, days: today.length >= outcome.value.days.length * REFERENCES_COMPLETE ? today : [] };
      // 參考價是空的（來源還沒換成這一天的）不存：重開時再查一次，不整天沿用沒有參考價的那一份。
      if (value.days.length) storage.saveInstruments(day, value).catch((error: unknown) => log?.error('core.instruments-cache-failed', error));
    }
    if (tradingDay !== day) return;
    for (const instrument of value.instruments) instruments.set(instrument.instrument, instrument);
    days = value.days;
    dayOf = new Map(days.map((d) => [d.instrument, d]));
  };

  /**
   * 開機時來源常常還沒起來（shioaji 要登入、下載商品資料）：清單查不到就隔一段時間再查（30 秒起、加倍、最多 5 分鐘），
   * 查到了把快照換成這一份並告訴連著的裝置，不再整天沒有清單（8-1 實測）。
   */
  const retryInstruments = async (day: TradingDay) => {
    await loadInstruments(day);
    if (stopped || tradingDay !== day) return;
    if (!instruments.size) {
      instrumentsRetryMs = Math.min(instrumentsRetryMs * 2, INSTRUMENTS_RETRY_MAX_MS);
      nextInstrumentsAt = systemNow() + instrumentsRetryMs * 1000;
      return;
    }
    log?.info('core.instruments-loaded', { instruments: instruments.size });
    noteReferences(day);
    snapshots.reset(day, days);
    snapshots.setInstruments([...instruments.keys()].sort());
    snapshots.restore(await storage.loadSnapshots(day).catch((error: unknown) => { log?.error('core.snapshots-cache-failed', error); return []; }));
    bus.broadcast('tradingDay', { tradingDay: day });
    alerts.onDay(day);
    await snapshots.refresh(clock.now());
  };

  /** 清單有了、今天的參考價一筆都沒有（來源的商品資料還是前一天的）：隔一陣子再查；有了就不用。 */
  const noteReferences = (day: TradingDay) => {
    if (!instruments.size || days.length) { referencesPending = undefined; return; }
    referencesPending = { day, tries: 0, nextAt: systemNow() + REFERENCES_RETRY_MS * 1000, previous: dayPrevious };
    log?.warn('core.references-missing', { tradingDay: day, tries: 0, retryInMs: REFERENCES_RETRY_MS });
  };

  /**
   * 換日後參考價還是前一天的：請轉接器重新登入一次（一天成功一次；開機那一天剛登入，不叫）。重新登入要一點時間，
   * 照常等下一次重查（開盤前都是每 10 分鐘）。只在確定是「查到了、整份都是前一天的」而且來源連著時叫：查不到（網路斷了、來源正在重啟）、
   * 或換到一半時重新登入，登入失敗會白白用掉一天的重啟次數，甚至把來源關到隔天；這時留到之後的重查再看。
   * 開盤之後不叫：重新登入會斷掉盤中的行情幾十秒，有成交的那幾檔快照也已經反推得出參考價。
   */
  const askRelogin = (day: TradingDay) => {
    if (reloginDay !== day || !referencesPending || referencesPending.day !== day || !adapter.relogin) return;
    if (instrumentsFailure || referencesPartial || sourceState !== 'connected') return;
    if (clock.now() >= market.sessions(day)[0]!.start) return;
    let requested = false;
    try { requested = adapter.relogin(); } catch (error) { log?.error('core.references-relogin-failed', error); }
    log?.warn('core.references-relogin', { tradingDay: day, requested });
    if (requested) reloginDay = undefined;
  };

  /**
   * 再查一次今天的參考價。拿到了：補上快照的參考價（已經收到的成交不動）、到價提醒照今天的參考價換算、
   * 告訴連著的裝置重拿清單與快照，再看除權息。還是沒有：排下一次，下一次已經過了收盤就不再查（status 看得到）。
   */
  const retryReferences = async (pending: NonNullable<typeof referencesPending>) => {
    const { day } = pending;
    // 下一次從這一次開始查的時間算（查要花一點時間，不讓間隔越拖越長）。
    const startedAt = systemNow();
    const startedMarket = clock.now();
    pending.tries++;
    // 先排好下一次：這一次中途丟錯時，不會每個 tick 都再查（查詢的預算一下就用完）。
    pending.nextAt = startedAt + REFERENCES_SLOW_RETRY_MS * 1000;
    await loadInstruments(day);
    if (stopped || tradingDay !== day || referencesPending !== pending) return;
    if (!days.length) {
      const wait = pending.tries < REFERENCES_FAST_TRIES ? REFERENCES_RETRY_MS : REFERENCES_SLOW_RETRY_MS;
      if (startedMarket + wait * 1000 >= lastSession(day).end) {
        pending.nextAt = Infinity;
        log?.warn('core.references-gave-up', { tradingDay: day, tries: pending.tries });
      } else {
        pending.nextAt = startedAt + wait * 1000;
        log?.warn('core.references-missing', { tradingDay: day, tries: pending.tries, retryInMs: wait });
        askRelogin(day);
      }
      return;
    }
    // 先把拿到的用上（同步做完，status 才不會比快照早說拿到了），再看除權息（用的是換日時記下的快照，不依賴順序）。
    snapshots.setInstruments([...instruments.keys()].sort());
    snapshots.setReferences(day, days);
    alerts.onDay(day);
    bus.broadcast('tradingDay', { tradingDay: day });
    referencesPending = undefined;
    dayPrevious = new Map();
    log?.info('core.references-loaded', { tradingDay: day, tries: pending.tries, instruments: instruments.size, references: days.length });
    await detectActions(day, pending.previous).catch((error: unknown) => log?.error('core.corporate-actions-failed', error));
  };

  /**
   * 從參考價看出除權息（換日時，載入 instrumentDay 之後）。previous 是換日前記憶體裡的快照（前一天的）。
   * 只比前一個交易日有成交的：參考價和那天的收盤價不一樣才記。前一天沒成交、或不知道前一天有沒有成交的都不記。
   * 市場規則寫不算除權息的種類不記（指數沒有除權息；最後一份快照沒刷新到時參考價和留著的收盤對不上，會記成假的事件；大盤指數第 1 段審查第 1 輪）。
   */
  const detectActions = async (day: TradingDay, previous: PreviousSnapshots) => {
    if (!days.length) return;
    const prevDay = market.previous(day);
    let fromDb: Map<InstrumentId, { tradingDay: TradingDay; close: number }> | undefined;
    const prevDayClose = async (instrument: InstrumentId) => {
      fromDb ??= new Map((await storage.dailyClosesOn(prevDay, localToMicros(venue, prevDay))).map((c) => [c.instrument, c]));
      return fromDb.get(instrument);
    };
    const found: CorporateAction[] = [];
    for (const d of days) {
      if (d.tradingDay !== day || !(d.referencePrice > 0) || kindOf(d.instrument)?.corporateActions === false) continue;
      const snapshot = previous.get(d.instrument);
      let prevClose: number | undefined;
      if (snapshot && snapshot.tradingDay === prevDay && snapshot.volume > 0 && snapshot.last !== undefined) {
        // 前一天有成交的快照在記憶體裡：它的收盤。
        prevClose = snapshot.last;
      } else {
        // 記憶體裡沒有前一天有成交的快照（剛啟動，或只有換日時放的參考價、整天沒刷新到）：資料庫裡前一個交易日有成交的日 K
        // 才比。前一天沒成交的不比：交易所會用前一天收盤時最後揭示的最高買進或最低賣出價調整今天的參考價
        // （docs/tasks/results/skeleton.md 第 21 項），變了不一定是除權息；真的事件由交易所的事件表補。
        prevClose = (await prevDayClose(d.instrument))?.close;
      }
      if (prevClose === undefined || prevClose === d.referencePrice) continue;
      found.push({
        type: 'corporateAction', v: 0, instrument: d.instrument, source: 'core', ts: systemNow(),
        tradingDay: day, prevClose, referencePrice: d.referencePrice,
      });
    }
    if (!found.length) return;
    await storage.saveCorporateActions(found);
    log?.info('core.corporate-actions', { tradingDay: day, count: found.length });
    if (tradingDay !== day) return;
    for (const action of found) bus.broadcast(`corporateAction|${action.instrument}`, { action });
  };

  /**
   * 換到這個交易日：換交易日、清掉前一天的、K 棒開始收都當場做完（第一個 await 之前），其餘的在背景做；
   * 每等完一件就看一次，中間又換了一天的話，後面的留給那一次換日。
   */
  const rollover = async (day: TradingDay, now: Micros) => {
    const first = tradingDay === undefined;
    // 換日前記憶體裡的快照（前一天的）：看參考價有沒有變用。
    const previous = new Map(snapshots.all().map((s) => [s.instrument, { tradingDay: s.tradingDay, volume: s.volume, last: s.last }]));
    tradingDay = day;
    dayPrevious = previous;
    referencesPending = undefined;
    // 前一天的參考價不留：換日那一次查詢失敗時，才看得出今天的還沒有（之後照樣再查）。
    days = [];
    dayOf = new Map();
    log?.info('core.rollover', { tradingDay: day });
    lastLiveTs = undefined;
    if (stale.reset()) staleEnd('rollover');
    // 換世代：裝置佇列裡前一天還沒送出的一律丟掉。
    if (!first) bus.renewWhere(() => true);
    bars.reset(day);
    // 訂著的那幾檔：K 棒從現在開始收（盤中才開始的有交接）。清掉之後馬上開始：之後的幾件事要等（換日拖到開盤之後時，
    // 中間收到的成交不會被丟掉），而且其中一件丟錯時也不會整天都沒在收。
    // 換日就開盤、開盤那一刻起一直在收的：從開盤算，第一分鐘才不會每天都標成不完整。
    const open = market.startsAt(day);
    // 沒有的至少晚開盤一點點：剛好在開盤那一刻換日時，才不會當成從頭就在收。
    for (const instrument of activeTrades()) bars.liveStarted(instrument, !startsAtOpen(day) ? now : liveAt(instrument, open) ? open : Math.max(now, open + 1));
    missed.clear();
    backfilling.clear();
    retries.clear();
    noIntraday.clear();
    subscriptions.newDay();
    closingDay = undefined;
    dailyTodo.clear();
    dailyStalls = 0;
    afterCloseTries.clear();
    marketSeen = false;
    if (scheduler) await scheduler.newTradingDay(day);
    else {
      scheduler = createScheduler({
        source: adapter.source, systemNow, timers, tradingDay: day, usage: () => adapter.usage(), log,
        // 收盤後（台北 14:00 起、到換日為止）的 K 線歷史不算一天的次數（docs/tasks/minute-kbars.md 3.1）。
        afterClose: () => tradingDay !== undefined && clock.now() >= lastSession(tradingDay).lateEnd,
        ...(options.schedulerLimits ? { limits: options.schedulerLimits } : {}),
        halts: {
          load: () => storage.loadHalt(adapter.source),
          save: (state) => storage.saveHalt(state),
          clear: () => storage.clearHalt(adapter.source),
        },
        ledger: { load: () => storage.loadLedger(adapter.source), save: (ledger) => storage.saveLedger(ledger) },
      });
      await scheduler.start();
    }
    await loadInstruments(day);
    if (tradingDay !== day) return;
    noteReferences(day);
    // 開機那一次來源剛登入，重新登入也拿不到更新的。
    reloginDay = first ? undefined : day;
    askRelogin(day);
    await detectActions(day, previous).catch((error: unknown) => log?.error('core.corporate-actions-failed', error));
    if (tradingDay !== day) return;
    snapshots.reset(day, days);
    snapshots.setInstruments([...instruments.keys()].sort());
    // 同一個時段裡重開：先用存起來的那一份（這個時段不再查）。
    const saved = await storage.loadSnapshots(day).catch((error: unknown) => { log?.error('core.snapshots-cache-failed', error); return []; });
    if (tradingDay !== day) return;
    snapshots.restore(saved);
    if (snapshots.all().some((s) => s.volume > 0)) marketSeen = true;
    // 到價提醒：漲跌幅照今天的參考價換算、每天重新啟用的重新定邊（啟動時提醒還沒讀進來，start() 讀完再做一次）。
    alerts.onDay(day);
    // 畫的線的每日整理（啟動與每次換日）：清掉刪除超過 30 天的（docs/tasks/drawing.md 第 2 段第 5 點）。不等它：失敗下次換日再清。
    void drawings.purge().catch((error: unknown) => log?.error('drawings.purge-failed', error));
    // 告訴連著的裝置換日了：重新拿全市場快照（換日之後每一檔先是只有參考價的那一份）。
    if (!first) bus.broadcast('tradingDay', { tradingDay: day });
  };

  /** 重開：水位與還沒補好的缺口帶回來。 */
  const resume = async () => {
    if (tradingDay === undefined) return;
    for (const mark of await storage.watermarks()) {
      if (mark.interval === '1m' && market.tradingDayOf(mark.lastStart) === tradingDay) bars.resumeAfter(mark.instrument, mark.lastStart);
    }
    for (const gap of await storage.openGaps()) {
      if (gap.interval === '1m' && gap.tradingDay === tradingDay) bars.addPending(gap);
    }
  };

  const isViewing = (instrument: InstrumentId) => {
    for (const set of viewing.values()) if (set.has(instrument)) return true;
    return false;
  };

  const backfill = (now: Micros) => {
    if (!scheduler || scheduler.halted || tradingDay === undefined) return;
    const afterClose = now >= lastSession(tradingDay).lateEnd + grace;
    // 盤中：來源連著、而且真的收到新的資料了才查（兩段中間、收盤到 14:00 本來就沒有新的資料，連著就好）。斷著的時候、睡醒網路還沒通的
    // 時候問不到，只會白白用掉次數。收盤後不看：判定行情停了又沒恢復的，收盤後不會再有資料讓它恢復，照樣要補。
    if (!afterClose && (sourceState !== 'connected' || (!flowing && isContinuous(now)))) return;
    for (const range of bars.readyBackfills(now)) {
      if (mayBackfill(range.instrument, afterClose)) requestBackfill(range, { afterClose, early: false });
    }
    if (afterClose) return;
    for (const instrument of new Set([...viewing.values()].flatMap((set) => [...set]))) {
      if (!mayBackfill(instrument, afterClose)) continue;
      // 先補的那一次可有可無（等交接分鐘結束一樣補得到）：次數不多時留給要補完的，只有接上之後一直沒成交、等不到交接分鐘的才先補。
      const range = bars.takeEarly(instrument, scheduler.spareBackfill(instrument) ? undefined : now - QUIET_MICROS);
      if (range) requestBackfill(range, { afterClose, early: true });
    }
  };

  /** 現在能不能查這一檔：沒在查、不在等著再試；盤中只補正在看的、今天還有次數的；收盤後每檔最多查 AFTER_CLOSE_TRIES 次。 */
  const mayBackfill = (instrument: InstrumentId, afterClose: boolean) => {
    if (backfilling.has(instrument) || (retries.get(instrument)?.at ?? -Infinity) > systemNow()) return false;
    if (!afterClose) return isViewing(instrument) && !noIntraday.has(instrument);
    return (afterCloseTries.get(instrument) ?? 0) < AFTER_CLOSE_TRIES;
  };

  /** early：重新接上就先補的那一次。補到哪裡不當成補好（整段之後照樣再補一次），回空也不當成來源出問題。 */
  const requestBackfill = (range: GapRange, { afterClose, early }: { afterClose: boolean; early: boolean }) => {
    const { instrument } = range;
    const day = range.tradingDay;
    backfilling.add(instrument);
    const since = connectedSince;
    const retryLater = () => {
      // 查到一半斷線又接上了：這次失敗是斷線之前的，不擋接上之後的那一次。
      if (since !== connectedSince) return;
      const times = retries.get(instrument)?.times ?? 0;
      retries.set(instrument, { at: systemNow() + Math.min(BACKFILL_RETRY_MICROS * 2 ** times, BACKFILL_RETRY_MAX_MICROS), times: times + 1 });
    };
    const snapshot = snapshots.get(instrument);
    void scheduler!.request<Bar[]>({
      kind: 'history.bar', key: `history.bar|${instrument}|${day}`, estimateBytes: HISTORY_BYTES,
      ...(afterClose ? {} : { intradayBackfill: instrument }),
      // 今天有成交的才「該有資料」：一整天都沒成交的回空不算來源出問題。
      expectData: !early && !!snapshot && traded(snapshot),
      isEmpty: (value) => value.length === 0,
      // 夜盤是前一個交易日開的：從那一天的日期查起；過了午夜才收的查到隔天。
      run: () => adapter.historyBars({ instrument, interval: '1m', start: market.sessions(day)[0]!.opensOn, end: lastSession(day).endsOn }),
    }).then((outcome) => {
      if (bars.tradingDay !== day) return;
      // 真的查了（有結果或查詢失敗）才算一次；預算不夠、停掉的沒有查。
      if (afterClose && (outcome.ok || outcome.reason === 'failed')) {
        const tries = (afterCloseTries.get(instrument) ?? 0) + 1;
        afterCloseTries.set(instrument, tries);
        if (tries >= AFTER_CLOSE_TRIES && (!outcome.ok || bars.pending(instrument))) log?.warn('core.backfill-gave-up', { instrument, tries });
      }
      if (outcome.ok) {
        const replaced = bars.applyHistory(range, outcome.value);
        log?.info('core.backfilled', { minutes: replaced, intraday: !afterClose, early, complete: !early && !bars.pending(instrument) });
        // 還沒補齊（來源的歷史 K 還沒更新到那裡）：隔一段時間再查。先補的那一次本來就還有一次。
        if (!early) {
          if (bars.pending(instrument)) retryLater(); else retries.delete(instrument);
        }
      } else if (outcome.reason === 'backfillUsed') {
        noIntraday.add(instrument);
        log?.warn('core.backfill-skipped', { instrument, reason: outcome.reason, intraday: true });
      } else if (afterClose && outcome.reason === 'budget') {
        // 收盤後今天的次數或流量用完了：今天不會再有（隔一個交易日帳才歸零），不再試，只記一行。缺口留著。
        afterCloseTries.set(instrument, AFTER_CLOSE_TRIES);
        log?.warn('core.backfill-gave-up', { instrument, reason: outcome.reason, code: outcome.code });
      } else {
        if (outcome.reason === 'budget') noIntraday.add(instrument);
        retryLater();
        log?.warn('core.backfill-skipped', { instrument, reason: outcome.reason, code: outcome.code, intraday: !afterClose });
      }
    }).finally(() => backfilling.delete(instrument));
  };

  /** 收盤後那一份裡這一檔的日 K：當天沒有成交（或開高低收缺一樣）的不寫。 */
  const dailyBar = (instrument: InstrumentId, day: TradingDay): Bar | undefined => {
    const s = snapshots.get(instrument);
    if (!s || s.tradingDay !== day || !traded(s)) return undefined;
    if (s.open === undefined || s.high === undefined || s.low === undefined || s.last === undefined) return undefined;
    const bar: Bar = {
      type: 'bar', v: 0, instrument, source: 'core', ts: s.ts, interval: '1d',
      start: localToMicros(parseInstrumentId(instrument).venue, day), tradingDay: day,
      open: s.open, high: s.high, low: s.low, close: s.last, volume: s.volume, final: true,
    };
    if (s.turnover !== undefined) bar.turnover = s.turnover;
    return bar;
  };

  /**
   * 把還沒寫進去的日 K 寫進去（同時只有一輪）：💡 每 1,000 根一批，每批等寫完再排下一批（全市場的不會一次塞滿寫入的佇列）。
   * 被丟掉的那幾根會回到 dailyTodo，下一個 tick 再寫一輪。正常關機時照樣開始、照樣寫完（stop() 等這一輪；帳上那個時段已經記成
   * 查過，重開不會再查，這時不寫就沒有了）。
   */
  const writeDaily = () => {
    if (dailyRunning || !dailyTodo.size || closingDay === undefined) return;
    const day = closingDay;
    dailyRunning = (async () => {
      const list = [...dailyTodo].sort();
      dailyTodo.clear();
      let written = 0;
      for (let i = 0; i < list.length; i += DAILY_BATCH) {
        if (closingDay !== day) return;
        const rows: BarRow[] = [];
        for (const instrument of list.slice(i, i + DAILY_BATCH)) {
          const bar = dailyBar(instrument, day);
          if (bar) rows.push({ table: 'bar', bar });
        }
        storage.enqueueBars(rows);
        // 排進去的那幾根（丟掉的已經回到 dailyTodo）：之前丟掉時記的日 K 缺口，跟著這一批標成補好。
        const kept = rows.filter(({ bar }) => !dailyTodo.has(bar.instrument));
        storage.resolveGaps(kept.map(({ bar }) => ({ instrument: bar.instrument, interval: '1d', tradingDay: day, from: bar.start, to: bar.start, reason: 'queue' })));
        for (const { bar } of kept) bus.publish(bar);
        written += kept.length;
        await storage.flush();
      }
      // 寫入失敗（試 3 次）丟掉的也回到 dailyTodo 了：這一輪一根都沒寫進去就算一次，連續 DAILY_TRIES 次就不再試。
      dailyStalls = list.some((instrument) => !dailyTodo.has(instrument)) ? 0 : dailyStalls + 1;
      if (dailyStalls >= DAILY_TRIES) {
        log?.warn('core.daily-gave-up', { instruments: dailyTodo.size });
        dailyTodo.clear();
      }
      log?.info('core.daily-written', { bars: written, left: dailyTodo.size });
    })().catch((error: unknown) => log?.error('core.daily-failed', error)).finally(() => { dailyRunning = undefined; });
  };

  const updateMarketState = (now: Micros) => {
    let next: MarketState = 'normal';
    const session = market.at(now);
    // 週六凌晨這種日曆日休市、夜盤還在開的不算休市。
    const trading = session !== undefined && market.isOpen(session.tradingDay);
    if (!trading && !market.isOpen(localParts(now, venue).day)) next = 'closed';
    else if (trading && session.tradingDay === tradingDay && !marketSeen && now >= session.start + NO_DATA_AFTER) {
      next = sourceState !== undefined && sourceState !== 'connected' ? 'sourceDown' : 'unknown';
    }
    if (next !== marketState) {
      marketState = next;
      log?.info('core.market-state', { state: next });
      bus.broadcast('market.state', { state: next });
    }
  };

  /**
   * 電腦睡著過（tick 每 50 毫秒一次，系統時鐘卻一下子跳了很久）：睡著那段收不到成交，和斷線一樣處理，
   * 停在睡著的時候、醒來重新開始收，中間記成缺口等歷史 K（8-5 第三次：睡著那段沒被當成缺口）。
   */
  const noteSleep = (now: Micros, wall: Micros) => {
    const last = lastTick;
    // 收到資料時也會看：沒睡過的話，時間留給 tick 記。
    if (!last || wall - last.system < sleepGap) return;
    lastTick = { system: wall, now };
    // 睡著那段收不到資料：行情停了的偵測，基準作廢（判定停了之後也一樣，不然醒來會把睡著那段的成交量當成證據）。
    stale.rebase();
    if (sourceState !== 'connected') return;
    reconnected(now);
    log?.warn('core.clock-gap', { seconds: Math.round((wall - last.system) / 1_000_000) });
    for (const instrument of activeTrades()) {
      bars.liveStopped(instrument, last.now);
      bars.liveStarted(instrument, now);
    }
  };
  const tickClock = (now: Micros) => { const wall = systemNow(); noteSleep(now, wall); lastTick = { system: wall, now }; };

  const tick = async () => {
    if (stopped || tradingDay === undefined) return;
    // 換日就開盤的市場，換日途中也在收：這時睡著也要看得出來。
    if (switchesAtOpen) tickClock(clock.now());
    if (rolling) { await rolling; return; }
    if (liveDirty) sendLive();
    const now = clock.now();
    tickClock(now);
    const day = calendar.tradingDayAt(venue, now);
    if (day > tradingDay) await startRollover(day, now);
    bars.tick(now);
    snapshots.tick(now);
    subscriptions.tick();
    alerts.tick();
    bus.sweep();
    const system = systemNow();
    if (system - lastSnapshotFlush >= SNAPSHOT_FLUSH_MICROS) { snapshots.flush(); lastSnapshotFlush = system; }
    if (!instruments.size && !instrumentsRetrying && system >= nextInstrumentsAt) {
      const day = tradingDay;
      nextInstrumentsAt = system + instrumentsRetryMs * 1000;
      instrumentsRetrying = retryInstruments(day)
        .catch((error: unknown) => log?.error('core.instruments-retry-failed', error))
        .finally(() => { instrumentsRetrying = undefined; });
    }
    if (referencesPending && !referencesRetrying && system >= referencesPending.nextAt) {
      referencesRetrying = retryReferences(referencesPending)
        .catch((error: unknown) => log?.error('core.references-retry-failed', error))
        .finally(() => { referencesRetrying = undefined; });
    }
    backfill(now);
    writeDaily();
    updateMarketState(now);
    // 行情停了卻沒斷線（docs/tasks/stale-feed.md）：收盤前試撮之後還沒恢復就放掉（不讓「重連中」掛一整晚）。
    const phase = market.phase(now);
    if (stale.stale && phase !== 'continuous' && phase !== 'closingAuction' && stale.reset()) staleEnd('closed');
    stale.tick();
  };

  return {
    bus, bars, snapshots, subscriptions, watchlist, userSettings, drawings, alerts, stale,
    get adapter() { return adapter; },
    get scheduler() { return scheduler!; },
    get tradingDay() { return tradingDay; },

    async start() {
      const now = clock.now();
      log?.info('core.start', { bootId: bus.bootId, source: adapter.source });
      // 每一步之後看一次：啟動到一半就關機時（收到結束的訊號），stop() 做完之後不再往下（不再啟動轉接器、不裝計時器）。
      await rollover(calendar.tradingDayAt(venue, now), now);
      if (stopped) return;
      await resume();
      if (stopped) return;
      await watchlist.load();
      if (stopped) return;
      await alerts.load();
      if (stopped) return;
      if (tradingDay !== undefined) alerts.onDay(tradingDay);
      // 啟動時刷新一次（算在現在這個時段裡；重開時這個時段已經刷新過就用存起來的那一份）。
      await snapshots.refresh(now);
      if (stopped) return;
      adapter.start();
      if (options.autoTick) {
        tickTimer = setInterval(() => { void tick().catch((error: unknown) => log?.error('core.tick-failed', error)); }, 50);
        tickTimer.unref?.();
      }
    },

    tick,

    setDemand(device, purpose, list) {
      if (purpose === 'viewing') viewing.set(device, new Set(list));
      subscriptions.setDemand(device, purpose, list);
    },
    setViewingGroups(device, groupIds, instruments) {
      watchlist.setViewing(device, groupIds, instruments);
    },
    removeDevice(device) {
      viewing.delete(device);
      watchlist.removeViewer(device);
      subscriptions.removeDevice(device);
    },
    streamsFor(purpose, instrument) {
      if (purpose === 'watchlist') return [`snapshot|${instrument}|regular`];
      return [`snapshot|${instrument}|regular`, `book|${instrument}|regular`, `trade|${instrument}|regular`, `bar|${instrument}|regular|1m`];
    },
    mode: (instrument) => subscriptions.mode(instrument),
    watchlistLive,
    instrument: (id) => instruments.get(id),
    instrumentList: () => [...instruments.values()],

    status: () => ({
      bootId: bus.bootId, tradingDay, market: marketState, source: sourceState, scheduler: scheduler?.status(),
      instruments: instruments.size, instrumentsFailure,
      referencesMissing: referencesPending && { tries: referencesPending.tries, gaveUp: referencesPending.nextAt === Infinity },
      lateBars: bars.lateCount, storage: storage.stats(), snapshotRefreshes: snapshots.refreshCount,
    }),

    async stop() {
      if (stopped) return;
      stopped = true;
      if (tickTimer) clearInterval(tickTimer);
      adapter.stop();
      // 排程器先停：排著的與之後進來的查詢都回失敗，刷新到一半的快照與換日就不再等新的查詢。
      scheduler?.stop();
      // 每一件最多等 STOP_WAIT_MS：已經送出去、來源一直不回的查詢不會讓關機卡住。
      const waits: [string, () => Promise<unknown> | undefined][] = [
        ['rollover', () => rolling], ['references', () => referencesRetrying], ['snapshots', () => snapshots.idle()], ['alerts', () => alerts.idle()], ['daily', () => dailyRunning], ['subscriptions', () => subscriptions.stop()],
      ];
      for (const [what, start] of waits) {
        const promise = start();
        if (promise && !(await waitAtMost(promise, STOP_WAIT_MS))) log?.warn('core.stop-timeout', { what });
      }
      // 背景執行緒當掉之後關不乾淨：照樣往下（log 寫一行）。
      await storage.close().catch((error: unknown) => log?.error('core.storage-close-failed', error));
      log?.info('core.stopped');
    },
  };
}

