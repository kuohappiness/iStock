// 核心服務（docs/tasks/skeleton.md 第 3 段）：把轉接器、匯流排、K 棒、快照、查詢的排程、訂閱、儲存與自選股接在一起。
// - 轉接器推來的資料蓋上收到的時間（recvTs），送進匯流排；逐筆同時交給 K 棒與快照，五檔交給快照。
// - 世代在這些時候換：啟動（新的匯流排）、換日、向來源新訂閱（不是從保留中接回來的）、來源斷線後重連。
// - 可以同時跑好幾個市場（docs/tasks/taifex-futures.md〈第 1 段的介面〉）：每個市場各記各的交易日、K 棒、快照、參考價、日 K 與回補，
//   在 market-day.ts，換日互不等。這裡是全部市場共用的：來源的連線、訂閱名額、查詢的帳、自選股、到價提醒。主要市場（台股）只有一個：
//   告訴裝置的交易日與市場狀態、來源的帳什麼時候換日、行情停了的偵測都照它。下面沒寫哪個市場的，每個市場都一樣。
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
// - 臨時休市（mark-closed）標在夜盤開始之後：那一晚改算進再下一個交易日，手上的與存好的都改，不清掉；取消時改回來。沒有夜盤的市場不受影響。
// - 日 K（一天只有一段的市場；有好幾段的由當天的 1 分 K 合，daily.ts）：收盤後那一份全市場快照（13:45，沒拿到時 14:15 起的備用時段，見 snapshots.ts）整份查完時，當天有成交的每一檔寫一根，不查歷史 K。
//   寫的時候被丟掉的（佇列滿了、寫入失敗）從那一份重寫；連續 3 次一根都沒寫進去就不再試（缺口留著，之後回補）。
//   換日之後那一份就沒了，前一天沒寫進去的缺口留著。正常關機時照樣寫完（最多等 STOP_WAIT_MS）；查完之後、寫進去之前
//   被強制結束的那一天沒有日 K（重開不再查）。
// - 除權息（docs/tasks/skeleton.md 5b、草案 2.10）：換日、載入 instrumentDay 時，前一個交易日有成交、參考價和那天的收盤價不一樣，
//   就記一個事件（不知道原因，kind 不寫），存進 market.sqlite、推給所有連著的裝置。前一天的收盤先看記憶體裡前一天有成交的快照；
//   沒有（剛啟動、只有換日時放的參考價）時看資料庫裡前一個交易日量大於 0 的日 K（以前的事件由歷史資料的來源補，第一版）。
//   前一天沒有成交時不記、也不往前找：交易所照前一天收盤時的買賣申報價調整了參考價，不是除權息（結果檔第 21 項）。
import { marketOf, MICROS_PER_MINUTE } from '@istock/model';
import type { Adapter, AdapterDetails, CatalogEntry, DetailRequest, Instrument, InstrumentId, MarketClock, MarketData, Micros, Snapshot, SourceStatus, TradingDay, Venue } from '@istock/sdk';
import type { BarSynthesizer } from './bars.ts';
import { createBookGate } from './book-gate.ts';
import { createBus } from './bus.ts';
import type { Bus } from './bus.ts';
import type { TradingCalendar } from './calendar.ts';
import type { Logger } from './log.ts';
import { createMarketDay } from './market-day.ts';
import type { ActionCheck, MarketDay, MarketDayStatus } from './market-day.ts';
import { createScheduler, realTimers } from './scheduler.ts';
import type { QueryOutcome, QueryRequest, Scheduler, SchedulerLimits, SchedulerStatus, Timers } from './scheduler.ts';
import type { SnapshotStore } from './snapshots.ts';
import { createSubscriptionManager } from './subscriptions.ts';
import type { Mode, Purpose, SubscriptionManager } from './subscriptions.ts';
import { createUserSettingsService } from './user-settings.ts';
import { createDrawingService } from './drawings.ts';
import type { DrawingService } from './drawings.ts';
import type { UserSettingsService } from './user-settings.ts';
import { createWatchlistService } from './watchlist.ts';
import type { WatchlistService } from './watchlist.ts';
import type { MarketDayInfo, WatchlistAlways } from '@istock/model';
import { createAlertService, SLEEP_GAP_MICROS } from './alerts.ts';
import type { AlertService } from './alerts.ts';
import type { ExtendedHours } from './alert-hours.ts';
import { createStaleWatch } from './stale.ts';
import type { StaleLimits, StaleWatch } from './stale.ts';
import { TOOK_OVER_SETTING } from '../storage/generation.ts';
import type { Storage, StorageStats } from '../storage/storage.ts';
import type { InstrumentCache } from '../storage/market-db.ts';

/** 自選股的需求用這個名字記（整份清單一份，不分裝置）。 */
const WATCHLIST_DEVICE = 'watchlist';
/** 到價提醒的訂閱（第一批 4b 第 1 點）：伺服器自己持有，不屬於任何裝置。 */
const ALERTS_DEVICE = 'alerts';
/** 關機時等每一件事最多幾毫秒（真實時間）：等不到就往下做，排著的 K 棒照樣寫完、儲存照樣關。 */
const STOP_WAIT_MS = 5_000;
/** 估計一檔商品資料的流量（位元組）；真的用量看來源回報的。 */
const DETAIL_BYTES = 2_000;
/** 💡 主要市場以外的，離收盤剩多久以內就不換過去看行情停了沒（pickSubject）。 */
const SUBJECT_TAIL_MICROS = 15 * 60_000_000;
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

/** 💡 盤外漏掉的到價提醒最多往回補判多久（關機、睡著很久的）：連假也夠，查一次的歷史 K 不會太大。 */
const EXTENDED_LOOKBACK = 7 * 24 * 60 * MICROS_PER_MINUTE;

/** 上半部（交易日、市場狀態、清單、參考價）是主要市場的。 */
export interface CoreStatus extends MarketDayStatus {
  bootId: string;
  source: SourceStatus['state'] | undefined;
  /** 沒有啟動來源的原因（代碼）；照常啟動時沒有。 */
  sourceBlocked?: string;
  scheduler: SchedulerStatus | undefined;
  storage: StorageStats;
  /** 主要市場以外的市場（鍵是市場規則的 id）；只跑一個市場時沒有。 */
  markets?: Record<string, MarketDayStatus>;
}

export interface CoreOptions {
  /** 建轉接器：推來的資料交給 emit。 */
  createAdapter(emit: (data: MarketData) => void): Adapter;
  /** 行情時鐘（模擬行情用轉接器自己的）。 */
  clock: MarketClock;
  /** 主要市場（它的市場規則裡的任何一個代碼都可以）。 */
  venue: Venue;
  /** 另外還要一起跑的市場，每一份市場規則寫一個代碼；商品照代碼分給它們，其他的都算主要市場的。 */
  otherVenues?: readonly Venue[] | undefined;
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
  /**
   * 要啟動轉接器時問一次：有原因（代碼）就不啟動，來源當成斷線，其他照常（Linux 部署打不開保管處時，docs/tasks/linux-host.md 3.2）。
   */
  sourceBlocked?: () => string | undefined;
  /** 兩次 tick 隔多久當成電腦睡著過（到價提醒的中斷，4c）；測試的時鐘一步走很多秒時放大。 */
  sleepGapMicros?: number;
  /** 到價提醒的補查最多等多久（毫秒；預設 10 秒）；測試的時鐘一步走好幾秒、不等真的查詢時放大。 */
  alertBackfillTimeoutMs?: number;
  /** 行情停了卻沒斷線的偵測（docs/tasks/stale-feed.md）的時間與數量；測試換掉。 */
  staleLimits?: Partial<StaleLimits>;
}

/** 從核心外面讀的 K 棒與快照。 */
export type BarReader = Pick<BarSynthesizer, 'bars' | 'liveBars' | 'pending' | 'closed' | 'instruments' | 'lateCount'>;
export type SnapshotReader = Pick<SnapshotStore, 'get' | 'all' | 'query' | 'version' | 'refreshedAt' | 'refreshCount' | 'idle'>;

export interface Core {
  readonly bus: Bus;
  readonly adapter: Adapter;
  /** 每個市場的 K 棒與快照，照代號找到它的市場（只跑一個市場時就是那一份）。 */
  readonly bars: BarReader;
  readonly snapshots: SnapshotReader;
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
  /** 主要市場的交易日。 */
  readonly tradingDay: TradingDay | undefined;
  /** 告訴裝置的主要市場交易日（hello、商品清單、換日通知都用這個）：和別的市場一起換到一半時是前一天的，換好才變。 */
  readonly announcedDay: TradingDay | undefined;
  /** 主要市場以外的市場現在的交易日（hello 與 tradingDay 帶給裝置）；只跑主要市場時是空的。 */
  marketDays(): MarketDayInfo[];
  /** 主要市場以外的這個市場（市場規則的 id）存著的歷史 K 棒或換月的價差補過了：開著的、之後連上的裝置重拿。 */
  historyChanged(market: string): void;
  start(): Promise<void>;
  /** 行情時鐘走到現在：換日、收完 K 棒、刷新快照、退訂保留過期的、回補、市場狀態。 */
  tick(): Promise<void>;
  /** 等每個市場還在做的換日、臨時休市的改算、日 K 做完（start() 不等別的市場的）。 */
  rolled(): Promise<void>;
  /**
   * 使用者要標記或取消休市日之前（server.ts）：先把要重對資料庫的起點存好，存不進去就丟錯、這一次不要改。回傳的在行事曆改好
   * （或沒改成）之後叫一次。
   */
  expectDayChange(venues: readonly Venue[], day: TradingDay): Promise<() => void>;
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
  /** 這一天用參考價看過這一檔有沒有公司行動沒（market-day.ts）；revision 變了就是又看過了一次。庫存的損益用。 */
  actionCheck(id: InstrumentId, day: TradingDay): ActionCheck | undefined;
  readonly actionChecksRevision: number;
  /** 這個交易日的商品清單（GET /api/instruments）；清單留在伺服器的市場只有查過商品資料的那幾檔。 */
  instrumentList(): Instrument[];
  /** 照打的字找清單留在伺服器的市場的商品（GET /api/search）。 */
  search(text: string): Instrument[];
  /** 同上，一次問好幾個代號：只回代號完全一樣的。 */
  findCodes(codes: readonly string[]): Instrument[];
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
  let scheduler: Scheduler | undefined;
  /** 核心認定的來源狀態（裝置、到價提醒、K 棒照這個）；判定行情停了時和轉接器說的不一樣。 */
  let sourceState: SourceStatus['state'] | undefined;
  /** 轉接器最後一次說的狀態。 */
  let adapterState: SourceStatus['state'] | undefined;
  /** 沒有啟動轉接器的原因（代碼）。 */
  let blocked: string | undefined;
  /** 最後一筆即時資料的時間（行情時鐘）：判定停了時 K 棒從這裡停收。 */
  let lastLiveTs: Micros | undefined;
  /** 上一次 tick 的系統時鐘與行情時鐘：兩次之間隔太久就是電腦睡著過（見 tick）。 */
  let lastTick: { system: Micros; now: Micros } | undefined;
  const sleepGap = options.sleepGapMicros ?? SLEEP_GAP_MICROS;
  let tickTimer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  /** 儲存關了：還卡著的背景工作之後才回來的，不再往下做。 */
  let closed = false;
  /** 正在看的（任何一台裝置）。 */
  const viewing = new Map<string, Set<InstrumentId>>();

  const instrumentStreams = (instrument: InstrumentId, kind: 'trade' | 'book') => (kind === 'trade'
    ? [`trade|${instrument}|regular`, `bar|${instrument}|regular|1m`]
    : [`book|${instrument}|regular`]);

  /** 送裝置的買賣價：市場規則寫了 booksPerSecond 的先合併（美股一秒一百多筆）。 */
  const bookGate = createBookGate({ perSecond: (id) => marketOf(dayOf(id).venue).rules.booksPerSecond, publish: (book) => { bus.publish(book); }, now: systemNow });
  /** 這幾檔的每一條資料流換世代。 */
  const renewWhere = (match: (instrument: InstrumentId) => boolean) => {
    bookGate.drop(match);
    bus.renewWhere((stream) => match(stream.split('|')[1] ?? ''));
  };

  // 每個市場一份「市場日」，在轉接器之後建（下面 createDay）。
  let primary: MarketDay;
  const others = new Map<Venue, MarketDay>();
  /** 這一檔歸哪個市場：不認得的算主要市場的。 */
  const dayOf = (instrument: InstrumentId): MarketDay => (others.size ? others.get(instrument.slice(0, instrument.indexOf(':'))) : undefined) ?? primary;
  let allDays: MarketDay[] = [];
  /** 這一檔的市場有沒有在跑：主要市場不只一個代碼（上市、上櫃），照市場規則認。 */
  const runs = (instrument: InstrumentId) => allDays.some((day) => marketOf(day.venue).rules.venues.includes(instrument.slice(0, instrument.indexOf(':'))));

  // 寫入的佇列滿了丟掉的那幾分鐘：和交接的缺口一樣用歷史 K 補。
  // 丟掉的日 K：從收盤後那一份重寫（寫進去時把日 K 的缺口標成補好）；換日之後就沒有那一份了，缺口留著。
  storage.onDropped((gaps) => {
    for (const gap of gaps) dayOf(gap.instrument).dropped(gap);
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
          dayOf(instrument).liveStarted(instrument, clock.now());
          // 訂到之前的成交本來就收不到：行情停了的偵測不比這一檔。
          stale.forget(instrument);
        }
      },
      onStopped(instrument, kind) {
        if (kind === 'trade') dayOf(instrument).bars.liveStopped(instrument, clock.now());
      },
      onMode(instrument, mode) {
        bus.broadcast(`mode|${instrument}`, { instrument, mode: mode ?? 'none' });
        liveDirty = true;
        // 到價提醒記下即時訂閱斷掉的時段（接回之後用快照補比那一段，4b 第 2 點）。
        alerts.onLiveMode(instrument, mode);
      },
      onWatchlistRoom() { liveDirty = true; },
      onDemand() { for (const day of allDays) day.demandChanged(); },
    },
  });

  const activeTrades = () => subscriptions.units().filter((u) => u.kind === 'trade' && u.state === 'active').map((u) => u.instrument);
  /**
   * 行情停了卻沒斷線的偵測一次只看一個市場的：主要市場在盤中就看它，它沒開盤時看還在盤中的別的市場（期貨的夜盤、08:45～09:00；
   * 台指期第 3 段）。主要市場盤中不看期貨：期貨在推不代表股票沒停。指數也不看（大盤指數第 3 段）：永豐的指數走另一條推播、
   * 約 5 秒一筆，股票停了指數可能還在推，算進來就看不出股票停了。不看的資料不算「收到資料」、不當查快照的那幾檔。
   */
  let subject: MarketDay | undefined;
  const isWatched = (id: InstrumentId) => dayOf(id) === (subject ?? primary) && dayOf(id).instruments.get(id)?.kind !== 'index';
  const watchedTrades = () => activeTrades().filter(isWatched);

  /** 來源最近一次連上（或電腦醒來）、每一檔最近一次訂到是什麼時候。換日就開盤的市場用來看開盤那一刻有沒有在收。 */
  let connectedSince = Infinity;
  const subscribedAt = new Map<InstrumentId, Micros>();
  /** 接上之後收到過新的資料了（看資料自己的時間：睡著前送到一半的不算；股票、指數、五檔、別的市場的都算，同一條連線）。 */
  let flowing = false;
  /** 來源重新連上、電腦醒來。 */
  const reconnected = (ts: Micros) => {
    connectedSince = ts;
    flowing = false;
    for (const day of allDays) day.reconnected();
  };

  const onData = (incoming: MarketData) => {
    if (stopped) return;
    const data = { ...incoming, recvTs: systemNow() } as MarketData;
    if (data.type === 'trade' || data.type === 'book') {
      const day = dayOf(data.instrument);
      // 換日和開盤是同一刻的市場才要看每一筆（台股 08:00 換日、09:00 開盤，不用）。
      if (day.switchesAtOpen && day.tradingDay !== undefined && !day.enterDay(data)) return;
    }
    accept(data);
  };

  const accept = (data: MarketData) => {
    if ((data.type === 'trade' || data.type === 'book') && data.ts >= connectedSince) flowing = true;
    switch (data.type) {
      case 'trade': {
        const day = dayOf(data.instrument);
        // 判定行情停了之後的第一筆新資料：先恢復來源狀態（換世代、K 棒開始收、到價提醒知道接回了），再處理這一筆。
        if (isWatched(data.instrument)) {
          if (isFresh(data.ts) && stale.data(data.recvTs!)) staleEnd('data');
          noteLive(data.ts);
        }
        if (!data.trial && (data.session ?? 'regular') === 'regular') day.seen(data);
        bus.publish(data);
        day.bars.trade(data);
        day.applyLive(data);
        break;
      }
      case 'book':
        if (dayOf(data.instrument) === (subject ?? primary)) {
          if (isFresh(data.ts) && stale.data(data.recvTs!)) staleEnd('data');
          noteLive(data.ts);
        }
        bookGate.offer(data);
        dayOf(data.instrument).applyLive(data);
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
      case 'instrumentDay':
        // 來源在盤中才給得出今天的參考價（期貨 15:00 開盤時商品資料可能還沒換）。
        dayOf(data.instrument).offerReference(data);
        break;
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
    // 啟動時第一次說的就是沒連上：那之前先訂到的也停收。
    if ((previous === 'connected' || previous === undefined) && data.state !== 'connected') {
      if (previous) log?.warn('core.source-down', { source: data.source, state: data.state });
      // 說的是主要市場以外的那一個（期貨換約時從更早就收不到了）：那個時間只算它的，其他市場從現在起。
      const only = others.get(data.venue);
      const now = clock.now();
      for (const instrument of activeTrades()) dayOf(instrument).bars.liveStopped(instrument, only && dayOf(instrument) !== only ? now : data.ts);
    } else if (previous !== undefined && previous !== 'connected' && data.state === 'connected') {
      // 重連：這個來源的每一檔換世代，K 棒從第一筆即時成交開始交接。
      log?.info('core.source-reconnected', { source: data.source });
      const subscribed = new Set(subscriptions.units().map((u) => u.instrument));
      renewWhere((id) => subscribed.has(id));
      for (const instrument of activeTrades()) dayOf(instrument).liveStarted(instrument, data.ts);
    }
  }
  /** 核心自己改來源狀態（判定行情停了、恢復）：照轉接器送來的同樣處理。 */
  const sourceStatusAt = (state: SourceStatus['state'], ts: Micros): SourceStatus => ({ type: 'sourceStatus', v: 0, source: adapter.source, ts, venue: (subject ?? primary).venue, state });

  /**
   * 判定停了之後恢復（收到資料、收盤後放掉、換日）：轉接器說連著才改回連著。時間用現在的行情時鐘，不用那筆資料自己的時間
   * （資料的時間不晚於停收的時間時，停住那段不會記成缺口）。到價提醒馬上看一次來源狀態：接回後第一筆觸發的才會標晚到。
   */
  function staleEnd(reason: 'data' | 'closed' | 'rollover') {
    log?.info('core.source-stale-end', { source: adapter.source, reason });
    if (adapterState === 'connected' && sourceState !== 'connected') {
      setSource(sourceStatusAt('connected', clock.now()));
      // 讓它恢復的那一筆就是新的資料，不用再等下一筆（冷門股可能很久沒有下一筆，缺的 K 棒會一直不補）。
      if (reason === 'data') flowing = true;
      alerts.tick();
    }
  }

  /** 判定停了時最後一筆資料的時間：之後收到時間不晚於它的（重訂時重播的舊資料）照常處理，但不算恢復。 */
  let staleLastTs: Micros | undefined;
  const isFresh = (ts: Micros) => !stale.stale || staleLastTs === undefined || ts > staleLastTs;
  /** 最後一筆資料的時間只往前走，壞的時間（不是有限的數字）不收。 */
  const noteLive = (ts: Micros) => { if (Number.isFinite(ts)) lastLiveTs = Math.max(lastLiveTs ?? -Infinity, ts); };

  let probeCount = 0;
  const stale: StaleWatch = createStaleWatch({
    systemNow,
    log,
    ...(options.staleLimits ? { limits: options.staleLimits } : {}),
    // 便宜的先看：這個每 50 毫秒跑一次。判定停了之後，轉接器自己還沒說連上（重連中）時不查、不加重，等它連上再從頭算。
    watching: () => (stale.stale ? adapterState === 'connected' : sourceState === 'connected') && scheduler !== undefined && subject !== undefined && subject.isContinuous(clock.now()) && watchedTrades().length > 0,
    // 訂到成交的裡面成交量最大的幾檔（越熱門，一段時間內有成交的機會越大）。
    instruments: () => watchedTrades()
      .map((id) => ({ id, volume: dayOf(id).snapshots.get(id)?.volume ?? 0 }))
      .sort((a, b) => b.volume - a.volume || (a.id < b.id ? -1 : 1))
      .slice(0, stale.limits.instruments)
      .map((x) => x.id),
    async probe(ids) {
      const day = (subject ?? primary).tradingDay;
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
      try { adapter.recover?.({ attempt, evidence, ...(subject && subject !== primary ? { secondary: true } : {}) }); } catch (error) {
        log?.warn('core.source-recover-failed', { source: adapter.source, code: (error as { code?: unknown } | undefined)?.code });
      }
    },
  });

  /**
   * 現在看哪個市場。換了市場：前一個還沒恢復的放掉（不讓「重連中」掛著），後一個從頭看。收盤前試撮還算盤中。
   * 主要市場收盤後，快收盤的別的市場不換過去看（期貨的 13:30～13:45）：結算日到期的月份 13:30 就停了，會看成行情停了，
   * 那時重連、重啟會撞上主要市場收盤後的快照。
   */
  const pickSubject = (now: Micros) => {
    const worth = (day: MarketDay) => day === primary || day === subject || day.days.at(now)!.end - now > SUBJECT_TAIL_MICROS;
    const next = allDays.find((day) => (day.isContinuous(now) && worth(day)) || (day === subject && day.days.phase(now) === 'closingAuction'));
    if (next === subject) return;
    if (stale.reset()) staleEnd('closed');
    subject = next;
  };

  adapter = options.createAdapter(onData);

  /** 正在看的那幾檔（任何一台裝置）。 */
  const viewed = () => [...new Set([...viewing.values()].flatMap((set) => [...set]))];

  /** 最後一次查清單：全部市場的交易日都一樣時，啟動與換日用同一份（只跑一個市場時不留）。 */
  let lastList: { key: string; request: QueryRequest<InstrumentCache>; outcome: Promise<QueryOutcome<InstrumentCache>>; empty: boolean } | undefined;
  /**
   * 查一次商品清單（全部市場的都在裡面）。有一個市場換了日就是另一次（換日之前送的那一份是前一天的）；重查的一定再問來源，
   * 同時查的只送一次。只有主要市場要的，回空才算來源出問題：別的市場換日時回空，不把整個來源停掉。
   */
  const queryInstruments = (retry: boolean, expectData: boolean): Promise<QueryOutcome<InstrumentCache>> => {
    // 啟動時主要市場先查，別的市場還沒定交易日：照現在的時間算。
    const key = `instrument.list|${allDays.map((day) => day.tradingDay ?? calendar.tradingDayAt(day.venue, clock.now())).join('|')}`;
    const last = lastList?.key === key ? lastList : undefined;
    // 別的市場先送的那一次，主要市場也在等：回空就算來源出問題。已經回空了的，主要市場自己再查一次。
    if (last && expectData) last.request.expectData = true;
    if (last && !retry && !(last.empty && expectData)) return last.outcome;
    const request: QueryRequest<InstrumentCache> = {
      kind: 'instrument.list', key, estimateBytes: 2_000_000, expectData,
      isEmpty: (v) => v.instruments.length === 0,
      run: () => adapter.instruments(),
    };
    const outcome = scheduler!.request<InstrumentCache>(request);
    if (others.size) {
      const entry = { key, request, outcome, empty: false };
      lastList = entry;
      void outcome.then((o) => { entry.empty = o.ok && o.value.instruments.length === 0; });
    }
    return outcome;
  };

  let detailCount = 0;
  const unsupported = Promise.resolve({ ok: false, reason: 'failed', code: 'notSupported' } as const);
  /** 清單留在伺服器的市場：整個市場的代號與交易所、幾檔的商品資料。查不到、回空都不算來源出問題（不停掉別的市場的查詢）。 */
  const queryCatalog = (dayVenue: Venue, market?: string): Promise<QueryOutcome<CatalogEntry[]>> => (adapter.catalog ? scheduler!.request<CatalogEntry[]>({
    market, kind: 'instrument.list', key: `instrument.catalog|${dayVenue}`, estimateBytes: 2_000_000, expectData: false,
    isEmpty: (v) => v.length === 0, run: () => adapter.catalog!(dayVenue),
  }) : unsupported);
  const queryDetails = (list: readonly DetailRequest[], market?: string): Promise<QueryOutcome<AdapterDetails>> => (adapter.details ? scheduler!.request<AdapterDetails>({
    market, kind: 'instrument.list', key: `instrument.detail|${++detailCount}`, estimateBytes: list.length * DETAIL_BYTES, expectData: false,
    isEmpty: (v) => v.instruments.length === 0, run: () => adapter.details!(list),
  }) : unsupported);

  /** 來源的帳（一天的次數與流量、停掉的狀態）跟著主要市場換日；別的市場只換自己的那一格。 */
  const bookPrimaryDay = async (day: TradingDay) => {
    if (scheduler) { await scheduler.newTradingDay(day); return; }
    scheduler = createScheduler({
      source: adapter.source, systemNow, timers, tradingDay: day, usage: () => adapter.usage(), log,
      // 清單留在伺服器的市場（美股）查幾檔看使用者加了幾檔，不能用完台股的次數與流量。
      capped: new Set([...others.keys()].map((v) => marketOf(v).rules).filter((rules) => rules.listing === 'search').map((rules) => rules.id)),
      // 收盤後（台北 14:00 起、到換日為止）的 K 線歷史不算一天的次數（docs/tasks/minute-kbars.md 3.1）。
      afterClose: () => primary.tradingDay !== undefined && clock.now() >= primary.days.sessions(primary.tradingDay).at(-1)!.lateEnd,
      ...(options.schedulerLimits ? { limits: options.schedulerLimits } : {}),
      halts: {
        load: () => storage.loadHalt(adapter.source),
        save: (state) => storage.saveHalt(state),
        clear: () => storage.clearHalt(adapter.source),
      },
      ledger: { load: () => storage.loadLedger(adapter.source), save: (ledger) => storage.saveLedger(ledger) },
      tookOver: {
        // 換過來之後隔了一天以上才開的不算。
        load: async () => {
          const at = await storage.getSetting(TOOK_OVER_SETTING);
          if (at === undefined || calendar.tradingDayAt(venue, Number(at)) === day) return at !== undefined;
          await storage.setSetting(TOOK_OVER_SETTING, undefined);
          return false;
        },
        clear: () => storage.setSetting(TOOK_OVER_SETTING, undefined),
      },
    });
    await scheduler.start();
  };

  /** 主要市場最後一次換好的那一天。 */
  let readyDay: TradingDay | undefined;
  /** 全市場快照的版本：每個市場刷新都往上加。 */
  let version = 0;
  const createDay = (dayVenue: Venue, cacheId?: string): MarketDay => {
    const isPrimary = cacheId === undefined;
    const day: MarketDay = createMarketDay({
      venue: dayVenue, cacheId, calendar, storage, bus, log, systemNow, now: () => clock.now(), grace,
      get adapter() { return adapter; },
      get alerts() { return alerts; },
      get scheduler() { return scheduler; },
      get sourceState() { return sourceState; },
      get flowing() { return flowing; },
      get stopped() { return stopped; },
      get closed() { return closed; },
      owns: (instrument) => dayOf(instrument) === day,
      activeTrades: () => activeTrades().filter((id) => dayOf(id) === day),
      liveSince: (instrument) => Math.max(connectedSince, subscribedAt.get(instrument) ?? Infinity),
      viewed,
      noteSleep: () => noteSleep(clock.now(), systemNow()),
      othersOpen: (now) => allDays.some((other) => other !== day && other.phaseAt(now) === 'open'),
      queryInstruments, queryCatalog: (v) => queryCatalog(v, cacheId), queryDetails: (list) => queryDetails(list, cacheId),
      demanded: () => subscriptions.demandedList().filter((id) => dayOf(id) === day),
      dayStarting(_day, first) {
        if (isPrimary) {
          lastLiveTs = undefined;
          if (stale.reset()) staleEnd('rollover');
        }
        if (!first) renewWhere((id) => dayOf(id) === day);
      },
      async bookDay(tradingDay) {
        subscriptions.newDay((instrument) => dayOf(instrument) === day);
        await (isPrimary ? bookPrimaryDay(tradingDay) : scheduler!.market(cacheId).newTradingDay(tradingDay));
      },
      reassignBook: async (tradingDay) => { await (isPrimary ? scheduler : scheduler?.market(cacheId))?.reassignDay(tradingDay); },
      dayReassigned(from, to) {
        renewWhere((id) => dayOf(id) === day);
        alerts.reassignDay(from, to, (id) => dayOf(id) === day);
      },
      dayReady(first) {
        if (isPrimary) readyDay = primary.tradingDay;
        // 畫的線的每日整理（啟動與每次換日）：清掉刪除超過 30 天的（docs/tasks/drawing.md 第 2 段第 5 點）。不等它：失敗下次換日再清。
        if (isPrimary) void drawings.purge().catch((error: unknown) => log?.error('drawings.purge-failed', error));
        // 告訴連著的裝置換日了：重新拿全市場快照（換日之後每一檔先是只有參考價的那一份）。
        // 別的市場開機時裝置可能已經連著：第一次也要。
        if (!first || !isPrimary) announce();
      },
      announce,
      onState: (state) => { if (isPrimary) bus.broadcast('market.state', { state }); },
      onVersion(fresh) {
        // 用快照的那幾檔的提醒照當天最高、最低價判斷（4b 第 2 點）。
        alerts.onSnapshots(fresh);
        bus.broadcast('snapshot.version', { version: ++version, refreshedAt: primary.snapshots.refreshedAt ?? null });
      },
    });
    return day;
  };
  /** 主要市場以外的市場現在的交易日（只跑主要市場時是空的）。 */
  const marketDays = (): MarketDayInfo[] => allDays.slice(1).flatMap((day) => {
    const info = day.info();
    return info ? [{ market: marketOf(day.venue).rules.id, ...info }] : [];
  });
  /** 哪個市場換日都送：裝置收到就重新拿清單與快照，其他市場的交易日也照這一則的。 */
  const announce = () => {
    const others = marketDays();
    bus.broadcast('tradingDay', { tradingDay: announcedDay(), ...(others.length ? { others } : {}) });
  };
  /**
   * 告訴裝置的主要市場交易日。它自己還在換日、別的市場先叫裝置重拿時（電腦睡醒，兩個市場一起換）：新的一天等它換好才說，
   * 不然裝置會先拿到還是前一天的清單與快照。只跑主要市場時就是現在的交易日。
   */
  const announcedDay = () => (allDays.length > 1 && primary.rolling && readyDay !== undefined ? readyDay : primary.tradingDay);

  primary = createDay(venue);
  allDays = [primary];
  for (const other of options.otherVenues ?? []) {
    const { id, venues } = marketOf(other).rules;
    if (venues.includes(venue) || others.has(other)) throw new Error(`同一份市場規則只能跑一次：${id}`);
    const day = createDay(other, id);
    allDays.push(day);
    for (const v of venues) others.set(v, day);
  }

  /** 使用者標了（或取消）臨時休市：那個市場的夜盤可能要改算到別的交易日。 */
  const unlisten = calendar.onChange((changed, day) => {
    for (const target of allDays) if (target.venue === changed) target.dayChanged(day);
  });

  /** 這幾檔照市場分開。 */
  const byMarket = (ids: readonly InstrumentId[]) => allDays.map((day) => ({ day, ids: ids.filter((id) => dayOf(id) === day) })).filter((x) => x.ids.length);
  /** 全部市場合起來的 K 棒與快照；只跑一個市場時就是那一份。 */
  const bars: BarReader = others.size === 0 ? primary.bars : {
    bars: (id) => dayOf(id).bars.bars(id),
    liveBars: (id) => dayOf(id).bars.liveBars(id),
    pending: (id) => dayOf(id).bars.pending(id),
    closed: (id) => dayOf(id).bars.closed(id),
    instruments: () => allDays.flatMap((day) => day.bars.instruments()),
    get lateCount() { return allDays.reduce((sum, day) => sum + day.bars.lateCount, 0); },
  };
  const snapshots: SnapshotReader = others.size === 0 ? primary.snapshots : {
    get: (id) => dayOf(id).snapshots.get(id),
    all: () => allDays.flatMap((day) => day.snapshots.all()),
    // 有一個市場沒查完時，回報另一個市場有回來的那幾檔；沒回來的由呼叫的人當成沒查到。
    async query(ids) {
      const done = (await Promise.all(byMarket(ids).map((x) => x.day.snapshots.query(x.ids)))).filter((answer) => answer !== undefined);
      return done.length ? { fresh: new Map(done.flatMap((answer) => [...answer.fresh])), answered: new Set(done.flatMap((answer) => [...answer.answered])) } : undefined;
    },
    get version() { return version; },
    get refreshedAt() { return primary.snapshots.refreshedAt; },
    get refreshCount() { return allDays.reduce((sum, day) => sum + day.snapshots.refreshCount, 0); },
    async idle() { await Promise.all(allDays.map((day) => day.snapshots.idle())); },
  };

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

  /** 到價提醒看中斷用的（4c）：每個市場照自己的時段。since 與回傳的都是系統時鐘的，換成行情時鐘找。 */
  const sessionsOf = (day: MarketDay) => ({
    phase: () => day.alertPhase(clock.now()),
    openAt: (since: Micros) => {
      const ahead = clock.now() - systemNow();
      const open = day.openAfter(since + ahead);
      return open === undefined ? undefined : open - ahead;
    },
  });
  /** 盤外漏掉的到價提醒補判（有盤外時段的市場；alert-hours.ts）：系統時鐘換成行情時鐘問。 */
  const extendedOf = (day: MarketDay): { extended?: ExtendedHours } => {
    if (!day.days.hasExtended) return {};
    const ahead = () => clock.now() - systemNow();
    return {
      extended: {
        touches: (from, to) => day.touchesExtended(from + ahead(), to + ahead()),
        earliest: () => systemNow() - EXTENDED_LOOKBACK,
        aliveUntil: () => (aliveUntil === undefined ? undefined : aliveUntil - ahead()),
        async minutes(ids, from, to) {
          const shift = ahead();
          const found = await day.extendedMinutes(ids, from + shift, to + shift);
          return shift === 0 ? found : new Map([...found].map(([id, bars]) => [id, bars.map((bar) => ({ ...bar, start: bar.start - shift }))]));
        },
      },
    };
  };
  /** 重開之前最後還在收資料的時間（行情時鐘）：資料庫裡每一檔 1 分 K 的最後一根取最晚的。 */
  let aliveUntil: Micros | undefined;
  const alerts: AlertService = createAlertService({
    storage,
    systemNow,
    log,
    market: {
      tradingDay: (id) => (id === undefined ? primary : dayOf(id)).tradingDay,
      instrument: (id) => instrument(id),
      instrumentDay: (id) => dayOf(id).instrumentDay(id),
      snapshot: (id) => snapshots.get(id),
      mode: (id) => subscriptions.mode(id),
      // 盤中而且來源連著（「改用快照」只在這時計時、推；來源斷線歸 4c）。
      watching: (id) => sourceState === 'connected' && runs(id) && dayOf(id).phaseAt(clock.now()) === 'open',
      connected: () => sourceState === 'connected',
      ...sessionsOf(primary),
      others: allDays.filter((day) => day !== primary).map((day) => ({ id: marketOf(day.venue).rules.id, owns: (id) => dayOf(id) === day, tradingDay: () => day.tradingDay, ready: () => day.ready, ...sessionsOf(day), ...extendedOf(day) })),
      runs,
      outside: (trade) => dayOf(trade.instrument).days.place(trade)?.extended === true,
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

  const instrument = (id: InstrumentId) => dayOf(id).instrument(id);

  /** 重開：每個市場的水位與還沒補好的缺口帶回來。 */
  const resume = async () => {
    for (const day of allDays) await day.adopt().catch((error: unknown) => log?.error('core.reassign-failed', error, { venue: day.venue }));
    const watermarks = await storage.watermarks();
    for (const mark of watermarks) if (mark.interval === '1m') aliveUntil = Math.max(aliveUntil ?? -Infinity, mark.lastStart + MICROS_PER_MINUTE);
    const gaps = await storage.openGaps();
    for (const day of allDays) day.resume(watermarks, gaps);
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
      dayOf(instrument).bars.liveStopped(instrument, last.now);
      dayOf(instrument).liveStarted(instrument, now);
    }
  };
  const tickClock = (now: Micros) => { const wall = systemNow(); noteSleep(now, wall); lastTick = { system: wall, now }; };

  /** 換日和開盤是同一刻的市場，換日途中也在收：這時睡著也要看得出來。 */
  const anySwitchesAtOpen = allDays.some((day) => day.switchesAtOpen);
  /** 全部市場共用的那幾件；K 棒與快照之後、回補之前做。 */
  const sharedTick = () => {
    subscriptions.tick();
    alerts.tick();
    bus.sweep();
  };

  const tick = async () => {
    if (stopped || primary.tradingDay === undefined) return;
    const now = clock.now();
    bookGate.flush();
    if (liveDirty && !primary.rolling) sendLive();
    if (anySwitchesAtOpen || !primary.rolling) tickClock(now);
    // 別的市場各走各的：主要市場在換日、在等清單時照樣走，它們卡住也不擋主要市場。
    // 還在換日的不等（每 50 毫秒一次，等的會越積越多），換好了再走。
    const rest = allDays.slice(1).filter((day) => !day.rolling).map((day) => day.tick(now).catch((error: unknown) => log?.error('core.market-tick-failed', error, { venue: day.venue })));
    if (primary.rolling) {
      // 主要市場換日途中：共用的那幾件別的市場還要用（訂不到的重試、到價提醒），照做；只跑一個市場時等換完再做。
      if (others.size) sharedTick();
      await primary.rolling;
    } else {
      await primary.tick(now, sharedTick);
      // 行情停了卻沒斷線（docs/tasks/stale-feed.md）：收盤前試撮之後還沒恢復就放掉（不讓「重連中」掛一整晚）。
      pickSubject(now);
      stale.tick();
    }
    await Promise.all(rest);
  };

  return {
    bus, bars, snapshots, subscriptions, watchlist, userSettings, drawings, alerts, stale,
    get adapter() { return adapter; },
    get scheduler() { return scheduler!; },
    get tradingDay() { return primary.tradingDay; },
    get announcedDay() { return announcedDay(); },

    async start() {
      const now = clock.now();
      log?.info('core.start', { bootId: bus.bootId, source: adapter.source });
      // 每一步之後看一次：啟動到一半就關機時（收到結束的訊號），stop() 做完之後不再往下（不再啟動轉接器、不裝計時器）。
      await primary.begin(calendar.tradingDayAt(venue, now), now);
      if (stopped) return;
      // 別的市場不等：它們的清單、快取慢了或出錯，台股照樣開機（交易日當場就定好了，之後照換日途中處理）。
      const failed = (day: MarketDay) => (error: unknown) => log?.error('core.market-start-failed', error, { venue: day.venue });
      const begun = allDays.slice(1).map((day) => ({ day, done: day.begin(calendar.tradingDayAt(day.venue, now), now).catch(failed(day)) }));
      await resume();
      if (stopped) return;
      await watchlist.load();
      if (stopped) return;
      await alerts.load();
      if (stopped) return;
      for (const day of allDays) day.adoptAlerts();
      // 還在換日的，換好時自己會做。
      for (const day of allDays) if (day.tradingDay !== undefined && !day.rolling) alerts.onDay(day.tradingDay, (id) => dayOf(id) === day);
      // 啟動時刷新一次（算在現在這個時段裡；重開時這個時段已經刷新過就用存起來的那一份）。
      await primary.snapshots.refresh(now);
      if (stopped) return;
      blocked = options.sourceBlocked?.();
      if (blocked === undefined) adapter.start();
      else {
        log?.warn('core.source-blocked', { source: adapter.source, code: blocked });
        setSource(sourceStatusAt('down', clock.now()));
      }
      for (const { day, done } of begun) void done.then(() => (stopped || day.rolling ? undefined : day.snapshots.refresh(clock.now()))).catch(failed(day));
      if (options.autoTick) {
        tickTimer = setInterval(() => { void tick().catch((error: unknown) => log?.error('core.tick-failed', error)); }, 50);
        tickTimer.unref?.();
      }
    },

    tick,
    /** 休市日要改之前：每個市場先把要重對的起點存好（market-day.ts 的 expectChange）；有一個存不進去就丟錯、不要改。 */
    async expectDayChange(venues, day) {
      const release: (() => void)[] = [];
      const done = () => { for (const fn of release.splice(0)) fn(); };
      try {
        for (const target of allDays) if (venues.includes(target.venue)) release.push(await target.expectChange(day));
      } catch (error) {
        done();
        throw error;
      }
      return done;
    },
    async rolled() { await Promise.allSettled(allDays.flatMap((day) => [day.rolling, day.pending.reassigned(), day.pending.daily()])); },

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
    instrument,
    marketDays,
    historyChanged: (market) => allDays.slice(1).find((day) => marketOf(day.venue).rules.id === market)?.historyChanged(),
    actionCheck: (id, day) => dayOf(id).actionCheck(id, day),
    get actionChecksRevision() { return allDays.reduce((n, day) => n + day.actionChecksRevision, 0); },
    instrumentList: () => allDays.flatMap((day) => [...day.instruments.values()]),
    search: (text) => allDays.flatMap((day) => day.search(text)),
    findCodes: (codes) => allDays.flatMap((day) => day.find(codes)),

    status: () => ({
      bootId: bus.bootId, source: sourceState, ...(blocked === undefined ? {} : { sourceBlocked: blocked }), scheduler: scheduler?.status(), storage: storage.stats(), ...primary.status(),
      ...(others.size ? { markets: Object.fromEntries(allDays.slice(1).map((day) => [marketOf(day.venue).rules.id, day.status()])) } : {}),
    }),

    async stop() {
      if (stopped) return;
      stopped = true;
      unlisten();
      if (tickTimer) clearInterval(tickTimer);
      adapter.stop();
      // 排程器先停：排著的與之後進來的查詢都回失敗，刷新到一半的快照與換日就不再等新的查詢。
      scheduler?.stop();
      // 每一件最多等 STOP_WAIT_MS：已經送出去、來源一直不回的查詢不會讓關機卡住。
      const waitAll = (what: keyof MarketDay['pending']) => allDays.map((day): [string, () => Promise<unknown> | undefined] => [what, day.pending[what]]);
      const waits: [string, () => Promise<unknown> | undefined][] = [
        ...waitAll('rollover'), ...waitAll('references'), ...waitAll('instruments'), ...waitAll('reassigned'), ...waitAll('snapshots'), ['alerts', () => alerts.idle()], ...waitAll('daily'), ['subscriptions', () => subscriptions.stop()],
      ];
      for (const [what, start] of waits) {
        const promise = start();
        if (promise && !(await waitAtMost(promise, STOP_WAIT_MS))) log?.warn('core.stop-timeout', { what });
      }
      // 背景執行緒當掉之後關不乾淨：照樣往下（log 寫一行）。
      closed = true;
      await storage.close().catch((error: unknown) => log?.error('core.storage-close-failed', error));
      log?.info('core.stopped');
    },
  };
}

