// 裝置上的資料中心（docs/tasks/skeleton.md 5a 第 2 點）：一條 WebSocket、記憶體裡的整個市場的快照、IndexedDB 的日 K。
// 面板只透過這裡拿資料（SDK 的 DeviceData），不自己連伺服器。
// - 開 App 時用 /api/snapshot 載入整個市場的快照，之後用推播更新；收到 snapshot.version 時在前景才重新拿（在背景就等切回來）。
// - 每次畫面更新（requestAnimationFrame）合併處理一次，只通知有變動的面板（watch 的那幾檔有變才叫）。
// - 重連（從背景切回來、網路恢復）時送 resume，帶每條逐筆最後收到的流水號，並重新拿自選股與快照。
// - K 線：日 K 先看記憶體、再看 IndexedDB、最後才問伺服器；分 K 只放記憶體。每次記下這次的資料從哪裡來（效能紀錄用）。
// - 預先載入：自選股的某一列停住 💡 100 毫秒（面板自己算）之後叫 preload：先抓日 K，並用 preload 的用途訂閱。
import { addDays, currentRolls, encodeBars, kindRules, localParts, levelBar, localToMicros, MICROS_PER_MINUTE, missedText, normalizeNote, NOTE_LIMITS, noteLength, parseInstrumentId, provisionalInfo, rollTable, serverListed, WATCHLIST_STREAM_LIMIT } from '@istock/sdk';
import type {
  DeviceMessage, HoldingQuote, HoldingsState, Bar, Book, ChartInterval, ConnectionState, DrawingChannel, DrawingChannelEvents, ContinuousRoll, MinuteInterval, CorporateAction, DailyHistory, DataOrigin, DeviceData, IndicatorFunction, IndicatorInfo, InstrumentId, LiveMode, SettingsAccess, InstrumentInfo, MarketDayInfo, Micros,
  Purpose, Quote, SeriesResult, ServerMessage, Snapshot, StaleListener, StaleScope, StreamPosition, Trade, TradeTape, TradingDay, Watchlist, WatchlistAccess, WatchlistResult,
  GroupLive, WatchlistAlways, WatchlistChange, WatchlistCommand, WatchlistGroupView, WatchlistViewer,
} from '@istock/sdk';
import { AlertStore } from './alerts.ts';
import { ownDayMarket, TradingDays } from './days.ts';
import { UserSettingsStore } from './user-settings.ts';
import { Pins, planViewing } from './viewing.ts';
import * as api from './api.ts';
import { ServerListed } from './server-list.ts';
import { Connection } from './connection.ts';
import { PendingDeletes } from './pending-delete.ts';
import { Coalesced } from './coalesce.ts';
import { takeReceipts } from './receipts.ts';
import type { AnalysisMessage } from './analysis.ts';
import { AutoGroups, isAutoGroupId } from './auto-groups.ts';
import { drawingDatabaseName } from './cache-names.ts';
import type { Cache } from './idb.ts';
import { buildIndex, search } from '../search.ts';
import type { SearchIndex } from '../search.ts';
import { BOOT_VERSION, bootIds, bootQuote, parseBoot } from './boot.ts';
import type { BootState } from './boot.ts';
import { buildSeries, buildSeriesWithWarmup, dailyFetchPlan, formingDaily, isMinute, latestPeriodBar, minuteBarAt, minuteDays, upsertBar, withForming } from './series.ts';
import { addTrade, applySnapshot, applyTrade, ClockEstimate, emptyQuote, emptyTape, freshSnapshot, inMainHours, isLive, refreshingSince, resetTape, startTape, toQuote, tradedOf } from './state.ts';
import type { QuoteState, TapeState } from './state.ts';

/** 自選股的指令送出去了、💡 10 秒沒等到回應。 */
const NO_REPLY = '伺服器沒有回應';
/** 一組最多幾檔、一個批次指令最多幾檔（和伺服器的 LIMITS.itemsPerGroup 一樣，apps/server/src/storage/userdata-db.ts）。 */
const WATCHLIST_MAX_ITEMS = 500;
/** 沒在看任何群組時的 watchlist.viewing（#syncWatchlistStreams 的 key）：新的連線在伺服器那邊就是這樣。 */
const NOT_VIEWING = '|';
/** 被拒絕成這幾種，表示手上的清單舊了：重拿一份（審查 M3）。 */
const REFETCH_ON = new Set(['staleRevision', 'unknownGroup', 'notSameItems', 'groupExists']);

/** 💡 最近看過的留幾檔用 recent 的用途訂著（切回來時馬上有即時資料）。 */
export const RECENT_SUBSCRIBED = 5;
/** 💡 選了一檔、停多久才算「看過」（自選股第 5 段的最近看過；方向鍵一路掃過去的不算）。 */
export const VIEWED_DWELL_MS = 2000;
/** 💡 預先載入的同時最多幾檔。 */
export const PRELOAD_SUBSCRIBED = 2;
/** 一則訂閱的訊息最多幾檔（伺服器的 SessionLimits.maxInstruments）：自選股分批送。 */
export const SUBSCRIBE_CHUNK = 200;
/** 💡 開 App 時 WebSocket 等這麼久（毫秒）還沒連上，自選股、快照、提醒、設定先用 HTTP 拿（連得上 HTTP、連不上 WebSocket 的網路也看得到快照）。 */
export const FIRST_OPEN_WAIT_MS = 2_000;
/** 💡 伺服器的整份自選股還沒拿到過時，拿失敗了隔這麼久（毫秒）再拿。 */
export const FIRST_WATCHLIST_RETRY_MS = 3_000;
/** #unlessReopened：等到一半重新連上了。 */
const REOPENED: unique symbol = Symbol('reopened');
/** 💡 在前景時每隔這麼久（毫秒）把開 App 先畫的那一份存一次（切到背景、離開這一頁時也存）。 */
export const BOOT_SAVE_MS = 60_000;

/** rolls：每次換月的價差，只有每個月換月的連續合約（期貨近月）才有；可能含還沒到的那一次（currentRolls 才是要用的）。 */
interface DailyMemory { bars: Bar[]; actions: CorporateAction[]; rolls?: ContinuousRoll[] | undefined; history?: DailyHistory | undefined; tradingDay: TradingDay }
/** from：向伺服器拿的起點（含），比它早的不在手上。 */
interface MinuteMemory { bars: Bar[]; days: number; tradingDay: TradingDay; from: Micros }
/** fetched：只有從伺服器拿到的（到拿的那一刻為止是完整的）；memory：再併進推來的（畫圖用）。 */
interface MinuteLoaded { fetched: MinuteMemory; memory: MinuteMemory }
/** epoch：開始拿的時候那個市場換過幾次日（#ownEpoch）。 */
interface MinuteLoading { days: number; tradingDay: TradingDay; token: string; epoch: number; promise: Promise<MinuteLoaded> }
/** 💡 斷線後重新連上，今天的整段重拿，從前一個交易日最後一根往前這麼多開始（收完之後晚到的成交改的是前面幾根；第一批第 1 段）。 */
export const MINUTE_TAIL_MARGIN = 5 * MICROS_PER_MINUTE;
/** 💡 重新連上之後要分 K 時，最多等連上之前就在拿的那一份這麼久（毫秒）。 */
export const MINUTE_WAIT_MS = 5_000;
/** 💡 intraday() 拿到的今天 1 分 K 放多久（毫秒）、最多放幾檔。 */
export const INTRADAY_KEEP_MS = 60_000;
export const INTRADAY_LIMIT = 300;

export interface CenterOptions {
  cache: Cache | undefined;
  loadIndicator(id: string): Promise<IndicatorFunction>;
  /** 裝置上能用的指標（照模組說明書）。 */
  indicators: readonly IndicatorInfo[];
  /** 收到 401（撤銷）。 */
  onUnauthorized(): void;
  onIncompatible(): void;
  /** 提供自動群組的模組（說明書有 provides.groups）：它們的同步設定不存在裝置上（規格 3.2，自動群組的內容只在伺服器上）。 */
  groupModules?: readonly string[];
  /** 頁面在背景時斷線也重連（電腦版：視窗縮小時到價提示照樣要響）。 */
  retryHidden?: boolean;
  /** 這台裝置配對的 id：畫線存在裝置上的資料庫名稱用（cache-names.ts 的 drawingDatabaseName）。沒有時線只放記憶體。 */
  deviceId?: string | undefined;
}

/** 從等著的移除拿掉的那幾檔：指令沒做成時放回去。 */
interface KeptFromRemoval { restore(): void }
/** 一批等著的移除（或移到）：started 是已經開始送了（排在前一批後面、還沒開始的不算）。 */
interface RemovalBatch { groupId: string; instruments: Set<InstrumentId>; moveTo?: string; started?: boolean; cancelled?: boolean }

/** 只給主程式的：私人群組裡有哪幾檔。模組拿到的 data 就是整個 DataCenter，所以不掛在它上面（docs/tasks/accounting.md 第 3 段 3a 第 9 點）。 */
export interface HostOnly { autoGroups: AutoGroups; switchOrder(): { ids: readonly InstrumentId[]; secret: boolean } }
export let hostOf: (center: DataCenter) => HostOnly;

export class DataCenter implements DeviceData {
  static { hostOf = (center) => ({ autoGroups: center.#autoGroups, switchOrder: () => center.#switchOrder() }); }
  readonly clock = new ClockEstimate(() => performance.now(), () => Date.now() * 1000);
  readonly #options: CenterOptions;
  readonly #connection: Connection;
  #state: ConnectionState = { device: 'connecting', source: null, market: null };
  /** 現在的交易日：主要市場的與各個有夜盤的市場的（days.ts）。 */
  readonly #days = new TradingDays();
  /** 伺服器還跑別的市場（hello、tradingDay 帶了 others）。 */
  #othersRun = false;
  /** 有夜盤的市場換過幾次日（或伺服器改過 K 棒的歸屬）：那之前就在拿的不留，換回同一天也一樣。 */
  readonly #ownEpoch = new Map<string, number>();
  /** hello 說換了日的市場：訂閱重送之後（#onOpen）才叫圖重拿。 */
  readonly #staleOnOpen = new Set<string>();
  /** hello 說斷線期間補過歷史的市場：等訂閱重送之後才叫圖重拿。 */
  readonly #historyOnOpen = new Set<string>();
  /** 抓不到、先用了裝置上存著的日 K 的（只記有夜盤的市場的）：連上之後（#onOpen）叫圖重拿。 */
  readonly #offlineDaily = new Set<InstrumentId>();
  #refreshedAt: Micros | undefined;
  #snapshotVersion = 0;
  #pendingSnapshot = false;
  readonly #info = new Map<InstrumentId, InstrumentInfo>();
  /** intraday() 拿到的與正在拿的（key 是「代碼|交易日」；at 是拿到的時間，undefined 是還在拿）。 */
  readonly #intraday = new Map<string, { promise: Promise<Bar[]>; at: number | undefined }>();
  readonly #bySymbol = new Map<string, InstrumentId>();
  /** 商品清單（代號搜尋用）：重新拿到時換成新的陣列，搜尋看陣列換了才重建索引。 */
  #instrumentList: readonly InstrumentInfo[] = [];
  /** 清單留在伺服器的市場（美股）：打字、貼代號時另外問（server-list.ts）。 */
  readonly serverList = new ServerListed((code) => this.resolve(code) !== undefined);
  /** 目前看的自選股群組（最後一個自選股面板切到的）。 */
  #currentGroup: string | undefined;
  readonly #quotes = new Map<InstrumentId, QuoteState>();
  readonly #tapes = new Map<InstrumentId, TapeState>();
  /** 逐筆資料流最後收到的世代與流水號（resume 用）。 */
  readonly #positions = new Map<string, StreamPosition>();
  /** 快照資料流訂上時的位置：之後推來、流水號不大於它的是訂閱時補送的那一份（freshSnapshot）。 */
  readonly #snapshotSubscribed = new Map<string, StreamPosition>();
  /** 有即時訂閱（伺服器回了 trade 的 subscribed）的那幾檔。 */
  readonly #live = new Set<InstrumentId>();
  readonly #wants: Record<Exclude<Purpose, 'watchlist'>, InstrumentId[]> = { viewing: [], recent: [], preload: [] };
  /** 連動群組選的那幾檔（viewing 裡扣掉只是釘住的）。 */
  #selected: InstrumentId[] = [];
  /** 釘住的（keepLive）：第一次釘上、最後一次放掉時重算 viewing。 */
  readonly #pins = new Pins(() => this.#syncViewing(this.#selected));
  #watchlist: Watchlist = { format: 0, groupsRevision: 0, groups: [] };
  /** 自選股面板畫面上的順序（換檔列用）。 */
  #shown: { groupId: string; ids: InstrumentId[] } | undefined;
  /** 所有群組的股票（日 K 的快取清掉時留著這些）。 */
  #watchlistIds = new Set<InstrumentId>();
  /**
   * 自選股第 2 段：每個自選股面板現在看的群組（面板關掉就拿掉）。裝置只用 watchlist 的用途訂這幾組的股票（#watchlistStreamed），
   * 並告訴伺服器正在看哪幾組（watchlist.viewing，App 在背景時送空的），伺服器照這個分即時名額。
   */
  readonly #viewers = new Map<number, { group: string | undefined; visible: boolean }>();
  #viewerSeq = 0;
  /** 要用 watchlist 的用途訂的（正在看的群組的股票，最多 WATCHLIST_STREAM_LIMIT 檔）。 */
  #watchlistWanted = new Set<InstrumentId>();
  /** 已經用 watchlist 的用途訂了（這條連線上送出去、還沒退、沒被拒絕）的那幾檔：只有這幾檔（和自己訂了逐筆的）收得到推播。 */
  #watchlistStreamed = new Set<InstrumentId>();
  /** 伺服器回了 subscribed（收下了）的那幾檔：被整則拒絕時，還沒回的就是沒收下的。 */
  readonly #watchlistAcked = new Set<InstrumentId>();
  /** 上一次送出去的 watchlist.viewing（群組 id 用逗號接起來；同一份不重送；新的連線從空的開始）。 */
  #viewingSent = NOT_VIEWING;
  /** 伺服器說的每一檔的訂閱狀態（mode）：realtime 才是即時；沒收到過的不知道。斷線時清掉，連上後訂的時候伺服器會再送。 */
  readonly #modes = new Map<InstrumentId, LiveMode>();
  /** 一直即時的群組加起來幾檔、比名額多幾檔（伺服器的 watchlist.live）。 */
  #alwaysOver: WatchlistAlways | undefined;
  /** 每一組有幾檔不是即時（伺服器的 watchlist.live；只要快照的組不列）。 */
  #notRealtime: Record<string, number> = {};
  readonly #daily = new Map<InstrumentId, DailyMemory>();
  /** 分 K 要的換月價差（日 K 還沒拿過時另外拿）；換日、伺服器說歷史補了就丟掉。 */
  readonly #rolls = new Map<InstrumentId, { tradingDay: TradingDay; rolls: ContinuousRoll[] | undefined }>();
  /** 在記憶體、還沒存進裝置快取的日 K（預先載入的，或剛抓到還沒存）。 */
  readonly #unsavedDaily = new Set<InstrumentId>();
  readonly #dailyLoading = new Map<InstrumentId, Promise<{ memory: DailyMemory; origin: DataOrigin }>>();
  /**
   * 分 K 只留有即時訂閱的那幾檔，而且只在連線一直沒斷的時候算完整：1 分 K 的推播只在訂閱中、連線著的時候有，
   * 退訂、斷線、換日都丟掉，下次從伺服器重拿（第一輪審查 R1-M2、R1-S4）。
   */
  readonly #minute = new Map<InstrumentId, MinuteMemory>();
  /** 訂閱中、記憶體裡還沒有分 K 的那幾檔，這條連線上推來的 1 分 K 先放這裡（同一根只留最新的）；從伺服器拿到後併進去。 */
  readonly #minutePushed = new Map<InstrumentId, Bar[]>();
  /** 正在向伺服器拿分 K 的（同一檔同時的請求共用一個：天數同一級的直接等它，要更多天的只拿多出來的那段；第一批 B1-1-5）。 */
  readonly #minuteLoading = new Map<InstrumentId, MinuteLoading>();
  /**
   * 斷線時手上的分 K（與拿的這段時間裡斷過線、連上過而不留的那一份）：之後的推播沒收到，不算完整，不直接拿來畫；
   * 下一次要這一檔時，今天的重拿、前幾天的留著，不整份重拿（backlog 技術債「分 K 重拿的流量」）。退訂、換日就丟掉。
   */
  readonly #minuteStale = new Map<InstrumentId, MinuteMemory>();
  /**
   * 分 K 的「接續」編號：斷線、連上、換日時整體加一，一檔退訂時那一檔加一。拿分 K 的請求跨過了這些（回應到的時候編號變了），
   * 中間的推播沒收到，那一份不留在記憶體（第二輪審查 R2-S2；連上也加：第三輪 R3-S4）。
   */
  #minuteEpoch = 0;
  readonly #minuteGen = new Map<InstrumentId, number>();
  readonly #staleListeners = new Set<StaleListener>();
  readonly #watchers = new Set<{ ids: ReadonlySet<InstrumentId>; fn: (changed: ReadonlySet<InstrumentId>) => void }>();
  #onHoldings: ((state: HoldingsState | null) => void) | undefined;
  #onAnalysis: ((message: AnalysisMessage) => void) | undefined;
  readonly #connectionListeners = new Set<(state: ConnectionState) => void>();
  readonly #barListeners = new Map<InstrumentId, Set<(bar: Bar) => void>>();
  readonly #actionListeners = new Map<InstrumentId, Set<() => void>>();
  readonly #watchlistListeners = new Set<() => void>();
  /** 畫線模組登記的事件（drawings()）。 */
  readonly #drawingListeners = new Set<DrawingChannelEvents>();
  #drawingChannel: DrawingChannel | undefined;
  /** 自動群組（自選股第 5 段）：模組提供的唯讀群組；內容變了照自選股變了處理（重訂正在看的、叫 onChange）。 */
  readonly #autoGroups = new AutoGroups(() => this.#watchlistChanged());
  /** 看過一檔（停 VIEWED_DWELL_MS 以上）的訂閱者與還在等的計時。 */
  readonly #viewedListeners = new Set<(id: InstrumentId) => void>();
  readonly #viewedTimers = new Map<InstrumentId, ReturnType<typeof setTimeout>>();
  readonly #pendingOps = new Map<string, (result: { ok: boolean; reason?: string }) => void>();
  readonly #dirty = new Set<InstrumentId>();
  #frame = 0;
  /** 這次不用快取（效能紀錄頁的開關：量沒資料的情況）。 */
  bypassCache = false;
  /** 略過記憶體、從 IndexedDB 讀日 K（效能紀錄頁的開關：自動切換照順序切時，預先載入會先把下一檔放進記憶體，量不到 IndexedDB）。 */
  skipMemory = false;
  /** 剛從背景切回來（效能紀錄的情況；第一次切換用掉）。 */
  fromBackground = false;
  /** 下載的位元組與訊息數（量測：一台裝置每秒收到幾則訊息、幾 KB）。 */
  readonly traffic = { messages: 0, bytes: 0 };
  /** 到價提醒（第一批 4d）。 */
  readonly alerts: AlertStore;
  /** 跟著人走的設定（docs/tasks/ma-lines.md 3.8）。 */
  readonly userSettings: UserSettingsStore;

  constructor(options: CenterOptions) {
    this.#options = options;
    api.setUnauthorizedHandler(options.onUnauthorized);
    this.alerts = new AlertStore({
      fetch: () => api.alerts(),
      ownDay: (id) => (ownDayMarket(id) === undefined ? undefined : this.#today(id)),
      othersRun: () => this.#othersRun,
      send: (opId, command) => this.#connection.send({ type: 'alert.command', opId, command }),
    });
    let storage: Storage | undefined;
    try { storage = localStorage; } catch { /* 沒有 localStorage：只放在記憶體 */ }
    // 自動群組的模組的設定（例如最近看過的清單）只放記憶體：開 App 先是空的，連上之後從伺服器拿（獨立查核第 2 輪 2）
    const groupModules = new Set(options.groupModules ?? []);
    this.userSettings = new UserSettingsStore({ send: (m) => this.#connection.send(m), storage, keepLocal: (key) => !groupModules.has(key.slice(0, key.indexOf('/'))) });
    this.#connection = new Connection({
      onOpen: () => this.#onOpen(),
      onMessage: (m) => this.#onMessage(m),
      onClose: () => {
        this.#setState({ device: 'closed' });
        this.#firstOpen?.(false);
        for (const l of [...this.#drawingListeners]) l.close();
      },
      onIncompatible: options.onIncompatible,
    }, () => performance.now(), options.retryHidden);
    document.addEventListener('visibilitychange', () => {
      // 在背景時告訴伺服器沒在看（即時名額讓給別台正在看的群組）；切回來時再告訴它（自選股第 2 段）
      this.#syncWatchlistStreams();
      if (document.visibilityState === 'hidden') { this.fromBackground = true; this.flushGroupDeletes(); this.#disarmViewed(); void this.saveBoot(); return; }
      for (const id of this.#selected) this.#armViewed(id);
      // 失敗了（連不上、逾時）：留著「要重拿」，下次切回來再拿（#reloadSnapshotsOnce；第 3、4 輪）
      if (this.#pendingSnapshot) void this.#reloadSnapshots().catch(() => undefined);
      // 從背景切回來：連線可能一直沒斷（沒觸發重拿），背景時觸發的提醒要馬上看得到（第一批 4d 第 3 點）。
      void this.alerts.load().catch(() => undefined);
    });
    // 關掉分頁、離開這一頁：等著刪除的群組、移除的股票現在送（送不送得出去看瀏覽器；沒送出去的還在，往安全的那邊錯）
    window.addEventListener('pagehide', () => { this.flushGroupDeletes(); void this.saveBoot(); });
    setInterval(() => { if (document.visibilityState === 'visible') void this.saveBoot(); }, BOOT_SAVE_MS);
    // 只有快照的那幾檔會隨時間變舊：💡 每 30 秒重新判斷一次（畫面上是灰的或不是）。
    setInterval(() => { for (const id of this.#quotes.keys()) this.#dirty.add(id); this.#schedule(); }, 30_000);
  }

  // ---- 開始 ----

  /**
   * 開 App（docs/tasks/fast-open.md）：先畫上次存在裝置上的那一份，同時連 WebSocket、拿商品清單；連上時（#onOpen）拿自選股、快照、
   * 提醒與設定（以前先用 HTTP 拿一次、連上又拿一次，全市場快照開一次 App 下載兩次）。WebSocket FIRST_OPEN_WAIT_MS 還沒連上、
   * 或還沒連上就關了，這幾樣先用 HTTP 拿。這些都拿到了（或失敗了）才回來；連不上時照樣回來（畫面顯示連不上）。
   */
  async start(): Promise<void> {
    await this.#hydrate();
    let firstOpen!: (opened: boolean) => void;
    const opened = new Promise<boolean>((resolve) => { firstOpen = resolve; });
    this.#firstOpen = firstOpen;
    const timer = setTimeout(() => firstOpen(false), FIRST_OPEN_WAIT_MS);
    this.#connection.start();
    // 先接上處理：等連線的這段時間裡失敗（連不上）不算沒人處理的錯誤
    const instruments = this.#ensureInstruments().catch(() => undefined);
    // 改用 HTTP 那一輪還在拿時連上：快照與提醒各自排在後面再拿一次（不同時下載兩份），自選股與設定照請求的順序用新的
    const loads = (await opened) ? this.#openLoads : this.#loadAll();
    clearTimeout(timer);
    this.#firstOpen = undefined;
    await Promise.allSettled([instruments, loads]);
    this.#dayKnown();
    void this.saveBoot();
  }

  /**
   * 知道交易日了（或開 App 該拿的都拿過了，伺服器還是沒說）。開 App 先畫的那幾列這時還不知道今天是哪一天：走勢簡圖等這個再拿今天的
   * 1 分 K（不然用裝置的日期猜、連上之後又要重拿一次，和全市場快照搶頻寬）。
   */
  #resolveDay!: () => void;
  readonly #dayReady = new Promise<void>((resolve) => { this.#resolveDay = resolve; });
  #dayResolved = false;
  #dayKnown(): void { this.#dayResolved = true; this.#resolveDay(); }

  /** 第一次連上之前（start 在等）：連上或連不上時叫。 */
  #firstOpen: ((opened: boolean) => void) | undefined;
  /** 連上過幾次（重試等到一半又重新連上時用）。 */
  #opens = 0;
  /** 下一次連上時要叫的（#unlessReopened 還在等的請求；請求自己結束時就拿掉，不留著回應）。 */
  readonly #reopenListeners = new Set<() => void>();

  /**
   * 等一個請求，但途中重新連上了就不等（回 REOPENED）：斷線前送出的請求可能卡到逾時，同時只拿一份的佇列不讓它擋住新連線的那一次
   * （watchlist-notes.e2e「斷線前送出的清單請求晚到」；PR #234 第 5 輪）。不等的那一個之後失敗也不算沒人處理的錯誤。
   */
  #unlessReopened<T>(request: Promise<T>): Promise<T | typeof REOPENED> {
    request.catch(() => undefined);
    return new Promise<T | typeof REOPENED>((resolve, reject) => {
      const reopened = () => resolve(REOPENED);
      this.#reopenListeners.add(reopened);
      // 請求先結束：馬上拿掉監聽，盤中一直連著也不會累積（第 7 輪）
      void request.then(resolve, reject).finally(() => this.#reopenListeners.delete(reopened));
    });
  }
  /** 最近一次連上時拿的自選股、快照、提醒、設定。 */
  #openLoads: Promise<unknown> = Promise.resolve();

  #loadAll(): Promise<unknown> {
    return Promise.allSettled([this.#loadWatchlist(), this.#reloadSnapshots(), this.alerts.load(), this.#loadSettings()]);
  }

  // ---- 開 App 先畫的那一份（boot.ts） ----

  #bootSaving = false;
  /** 最後一次通過伺服器驗證（要鑰匙的請求成功）的時間（裝置的時鐘，毫秒）。 */
  #validatedAt: number | undefined;

  /** 讀上次存的那一份，先畫：自選股、那幾檔的股名、最後報價（標成上次存的，不算即時）。讀不到、看不懂就什麼都不做。 */
  async #hydrate(): Promise<void> {
    const cache = this.#options.cache;
    if (!cache || this.bypassCache) return;
    const boot = parseBoot(await cache.boot().catch(() => undefined), Date.now());
    if (!boot) return;
    // 讀的這段時間裡伺服器的資料已經到了（不會，但保險）：不蓋掉
    if (this.#watchlistAppliedSeq === 0 && this.#watchlist.groups.length === 0) {
      this.#watchlist = boot.watchlist;
      this.#watchlistChanged();
    }
    if (this.#info.size === 0) for (const info of boot.infos) this.#info.set(info.instrument, info);
    for (const saved of boot.quotes) {
      if (this.#quotes.has(saved.instrument)) continue;
      this.#quotes.set(saved.instrument, { ...emptyQuote(saved.instrument), ...saved, cached: true });
      this.#dirty.add(saved.instrument);
    }
    this.#schedule();
  }

  /** 存開 App 先畫的那一份（切到背景、離開這一頁、在前景每 BOOT_SAVE_MS）。 */
  async saveBoot(): Promise<void> {
    const cache = this.#options.cache;
    // 伺服器的自選股拿到過才存（還沒拿到之前存的話，存回去的是剛讀出來的那一份，或是空的）
    // 存的時候寫上最後一次通過伺服器驗證的時間（不是存的時間）：一直離線時存回去的不會變成新的（PR #234 獨立查核 2）
    const validatedAt = this.#validatedAt;
    if (!cache || validatedAt === undefined || this.#watchlistAppliedSeq === 0 || this.#bootSaving || this.#stopped) return;
    this.#bootSaving = true;
    try {
      const ids = bootIds(this.#wants.viewing, this.#shown?.ids ?? [], this.#watchlistIds, this.#wants.recent);
      const state: BootState = {
        v: BOOT_VERSION,
        savedAt: Date.now(),
        validatedAt,
        watchlist: this.#watchlist,
        infos: ids.flatMap((id) => { const info = this.#info.get(id); return info ? [info] : []; }),
        quotes: ids.flatMap((id) => { const q = this.#quotes.get(id); return q && q.dataTs !== undefined ? [bootQuote(q)] : []; }),
      };
      await cache.putBoot(state);
    } catch { /* 存不進去：下次開 App 照以前等網路 */ } finally {
      this.#bootSaving = false;
    }
  }

  /** 主要市場的交易日。 */
  get tradingDay(): TradingDay | undefined { return this.#days.main; }

  #settingsLoad = 0;
  #settingsApplied = 0;
  /**
   * 拿整份（開 App、重新連上時）。連線忽斷忽連時兩次可能晚的先回來：比已經套用的那次早開始的不用。
   * 伺服器換了一份或倒退時（load 回 true），再拿一次，補上這段時間推來、被當成舊的丟掉的。
   */
  async #loadSettings(again = true): Promise<void> {
    const mine = ++this.#settingsLoad;
    const knownBefore = this.userSettings.revision;
    let snapshot;
    try { snapshot = await api.settings(); } catch { return; /* 連不上：照用裝置上的 */ }
    if (mine < this.#settingsApplied) return;
    this.#settingsApplied = mine;
    if (this.userSettings.load(snapshot, knownBefore) && again) await this.#loadSettings(false);
  }

  /** 給一個模組的設定（鍵前面接上模組 id，模組只碰得到自己的）。 */
  settingsFor(module: string): SettingsAccess {
    const key = (name: string) => `${module}/${name}`;
    return {
      get: (name) => {
        // 給一份複本：模組改了拿到的物件，不會不聲不響改到存著的那份
        const value = this.userSettings.get(key(name));
        return value === undefined ? undefined : structuredClone(value);
      },
      set: (name, value) => this.userSettings.set(key(name), value),
      onChange: (name, listener) => this.userSettings.onChange(key(name), listener),
      loaded: () => this.userSettings.loaded,
    };
  }

  /** 商品清單拿到過（開 App 先畫的那幾檔股名不算）。 */
  #instrumentsLoaded = false;
  #instrumentsLoading: Promise<void> | undefined;

  /** 還沒拿到過、也不在拿：拿一次（同時要的共用一個請求）。 */
  #ensureInstruments(): Promise<void> {
    if (this.#instrumentsLoaded) return Promise.resolve();
    this.#instrumentsLoading ??= this.#loadInstruments().finally(() => { this.#instrumentsLoading = undefined; });
    return this.#instrumentsLoading;
  }

  /** 第幾次向伺服器拿商品清單、已經用上的是第幾次的：比較早送出、晚到的那一份不蓋掉比較新的（PR #234 獨立查核 4）。 */
  #instrumentsSeq = 0;
  #instrumentsApplied = 0;
  /** 這次連上之後，因為訂到的那一檔沒有商品資料重拿過清單。 */
  #askedMissing = false;
  /** 伺服器推來的商品資料，和推來時已經送出第幾次清單的請求。 */
  readonly #pushedInstruments = new Map<InstrumentId, { info: InstrumentInfo; seq: number }>();

  async #loadInstruments(): Promise<void> {
    const seq = ++this.#instrumentsSeq;
    const res = await api.instruments();
    // 這次驗證的時間：記在這裡的與寫進資料庫的用同一個（開 App 的那一份要不比資料庫的舊才寫；第 4 輪）
    const validatedAt = Date.now();
    this.#validatedAt = validatedAt;
    if (seq < this.#instrumentsApplied) return;
    this.#instrumentsApplied = seq;
    this.#instrumentsLoaded = true;
    if (res.tradingDay) this.#advanceDay(res.tradingDay);
    this.#info.clear();
    this.#bySymbol.clear();
    this.#instrumentList = res.instruments;
    // 打的字先比畫面上的代號，再比代碼冒號後面那段（指數畫面上是 TAIEX，打 IX0001 也認得；撞到別檔的代號時以代號為準）
    for (const info of res.instruments) {
      this.#info.set(info.instrument, info);
      this.#nameSymbol(info.instrument.slice(info.instrument.indexOf(':') + 1), info.instrument);
    }
    for (const info of res.instruments) this.#nameSymbol(info.symbol, info.instrument);
    // 這一份在路上時伺服器推來的那幾檔，這一份裡可能還沒有
    for (const [id, pushed] of this.#pushedInstruments) {
      if (pushed.seq < seq) this.#pushedInstruments.delete(id);
      else this.#putInstrument(pushed.info);
    }
    // 名稱與小數位數在畫報價時才讀：清單比自選股、快照晚到的時候（開 App 時連不上、之後才連上），畫面要重畫一次（第三輪審查 R3-M1）
    for (const id of this.#quotes.keys()) this.#dirty.add(id);
    // 還沒有報價的也要（只有存著的 K 棒、15:00 剛換日的期貨）：小數位數不是 2 位的會差 100 倍
    for (const { ids } of this.#watchers) for (const id of ids) if (this.#info.has(id)) this.#dirty.add(id);
    this.#schedule();
    await this.#options.cache?.validated(validatedAt).catch(() => undefined);
  }

  /** 重拿清單，這次連線不再因為缺商品資料重拿；沒拿到的，下一次訂到時再試。 */
  #reloadForMissing(): void {
    this.#askedMissing = true;
    void this.#loadInstruments().catch(() => { this.#askedMissing = false; });
  }

  /** 清單留在伺服器的市場（美股）：有人要的那一檔查到商品資料了，加進手上的清單（有的換掉）。 */
  #addInstrument(info: InstrumentInfo): void {
    this.#pushedInstruments.set(info.instrument, { info, seq: this.#instrumentsSeq });
    this.#putInstrument(info);
    this.#dirty.add(info.instrument);
    this.#schedule();
  }

  /** 打這個代號是哪一檔。清單留在伺服器的市場（美股）不搶別的市場已經有的代號（例如畫面上寫 TPEX 的指數），反過來蓋掉它。 */
  #nameSymbol(symbol: string, id: InstrumentId): void {
    const key = symbol.toUpperCase();
    const taken = this.#bySymbol.get(key);
    if (taken !== undefined && taken !== id && serverListed(id.slice(0, id.indexOf(':')))) return;
    this.#bySymbol.set(key, id);
  }

  #putInstrument(info: InstrumentInfo): void {
    this.#info.set(info.instrument, info);
    this.#nameSymbol(info.symbol, info.instrument);
    this.#instrumentList = [...this.#instrumentList.filter((i) => i.instrument !== info.instrument), info];
  }

  /** 伺服器推的自選股變動收到幾次（重拿清單時看中間有沒有新的變動）。 */
  #watchlistPushes = 0;

  /** 正送往伺服器、還沒回覆的即時設定（群組 id → 送出去的值）。 */
  #livePending = new Map<string, GroupLive>();
  /** 這一台最後一次改即時設定沒改成的群組（哪一個面板按的都算；改成了就拿掉）。 */
  #liveFailed = new Set<string>();

  /** 用上過幾次伺服器的整份清單（0：還沒有，手上是開 App 先畫的那一份或空的）。 */
  #watchlistAppliedSeq = 0;

  /**
   * 手上的清單不能當推播的基準（PR #234 第 1～4 輪的 6）：開 App 先畫的那一份（伺服器的整份還沒拿到過），或拿了三次都撞上推播、
   * 只好先用的那一份。這時推播一到就重拿整份，不在手上的那一份上改；拿到一份途中沒有推播的才清掉。
   */
  #watchlistResync = true;

  /** 拿整份清單：開 App、連上、推播要重拿、指令之後都走這裡，同時只拿一份（coalesce.ts；第 4 輪）。 */
  readonly #watchlistSync = new Coalesced(() => this.#syncWatchlistOnce(), () => this.#stopped);

  #loadWatchlist(): Promise<void> { return this.#watchlistSync.run(); }

  /**
   * 拿一次整份清單，這一輪 💡 最多 3 次 HTTP：拿的期間又收到伺服器推的變動，這一份可能比較舊，丟掉馬上再拿（審查 m5）；
   * 拿的途中重新連上了，這一份是舊連線的，也馬上再拿（等這一輪的呼叫端拿到的是新連線的清單；PR #234 第 5 輪）。
   * 失敗了就結束這一輪（不佔著佇列等，#retryWatchlistLater）。停下來之後拿回來的不用。
   */
  async #syncWatchlistOnce(): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      const opens = this.#opens;
      const seen = this.#watchlistPushes;
      let list: Awaited<ReturnType<typeof api.watchlist>>;
      try {
        // 拿的途中重新連上了：不等舊連線的那一個回來（可能卡到逾時，擋住佇列裡新連線的那一次），馬上用新連線再拿
        const got = await this.#unlessReopened(api.watchlist());
        if (got === REOPENED) { if (attempt < 2) continue; return; }
        list = got;
      } catch (error) {
        // 舊連線的請求在重新連上之後才失敗：不用新連線的重試次數（新的連線連上時已經排了一次；第 6 輪）
        if (opens === this.#opens) this.#retryWatchlistLater();
        throw error;
      }
      if (this.#stopped) return;
      const clean = seen === this.#watchlistPushes && opens === this.#opens;
      if (!clean && attempt < 2) continue;
      if (opens !== this.#opens) return;
      if (!clean && !this.#watchlistResync) {
        // 三次都撞上推播，手上的那一份是能當基準、推播已經接上去的：不拿比較舊的這一份蓋回去，記著還要整份，稍後再拿（第 8 輪）
        this.#watchlistNeedsSync = true;
        this.#retryWatchlistLater();
        return;
      }
      this.#watchlistAppliedSeq++;
      this.#watchlistResync = !clean;
      this.#watchlistNeedsSync = false;
      this.#watchlistFailures = 0;
      this.#validatedAt = Date.now();
      this.#watchlist = list;
      this.#watchlistChanged();
      return;
    }
  }

  /** 連續失敗、排了再拿的次數（成功或重新連上時歸零）。 */
  #watchlistFailures = 0;
  /** 連上之後還沒拿到這次連線的整份清單（斷線期間的變動還沒補上）。 */
  #watchlistNeedsSync = false;

  /**
   * 拿整份清單失敗了，而手上的還不能當基準（或這次連線的整份還沒拿到）、連線還在（伺服器在，只是這個請求沒成功）：💡 3 秒後再排一次，連續失敗最多再排 2 次
   * （推播只改有變的群組，不重拿的話缺的群組一直補不齊；PR #234 獨立查核 6）。等的時候不佔著佇列，使用者的指令之後的重拿不用排在後面
   * （第 5 輪）；等完再看停下來、斷線、重新連上（連上時會自己拿）或已經拿到了。
   */
  #retryWatchlistLater(): void {
    if (!(this.#watchlistResync || this.#watchlistNeedsSync) || this.#stopped || !this.#connection.open || this.#watchlistFailures >= 2) return;
    this.#watchlistFailures++;
    const opens = this.#opens;
    setTimeout(() => {
      if (this.#stopped || !this.#connection.open || opens !== this.#opens || !(this.#watchlistResync || this.#watchlistNeedsSync)) return;
      void this.#loadWatchlist().catch(() => undefined);
    }, FIRST_WATCHLIST_RETRY_MS);
  }

  /**
   * 重拿全市場快照。同時只拿一份：拿的途中又被叫（例如開 App 改用 HTTP 那一輪還在拿時連上、連上時又換日），等這一份回來再拿一次，
   * 途中被叫的幾次合成一份；回傳的只等叫了之後開始拿的那一份（coalesce.ts；PR #234 第 2～4 輪）。停下來之後不再拿。
   */
  readonly #snapshotSync = new Coalesced(() => this.#reloadSnapshotsOnce(), () => this.#stopped);

  #reloadSnapshots(): Promise<void> { return this.#snapshotSync.run(); }

  async #reloadSnapshotsOnce(): Promise<void> {
    if (document.visibilityState === 'hidden') { this.#pendingSnapshot = true; return; }
    this.#pendingSnapshot = false;
    let result: Awaited<ReturnType<typeof api.snapshots>> | typeof REOPENED;
    // 拿的途中有夜盤的市場換了日、或伺服器改過歸屬：那個市場的這一份是改之前的，不用（通知來的時候已經排了下一份）
    const epochs = new Map(this.#ownEpoch);
    const before = (id: InstrumentId) => (epochs.get(ownDayMarket(id) ?? '') ?? 0) !== this.#epochOf(id);
    // 失敗了（連不上、逾時）：留著「要重拿」，下次切回前景再拿；排在後面的一份成功時會清掉（第 4 輪）
    try { result = await this.#unlessReopened(api.snapshots()); } catch (error) { this.#pendingSnapshot = true; throw error; }
    // 拿的途中重新連上了：不等舊的那一個（連上時已經排了一次，不讓它卡在後面）
    if (this.#stopped || result === REOPENED) return;
    const { snapshots, refreshedAt } = result;
    if (refreshedAt !== undefined) this.#refreshedAt = Math.max(this.#refreshedAt ?? refreshedAt, refreshedAt);
    // 先整份看完再用：第一檔可能就讓那個市場換日（還沒連上、先照行事曆猜的），同一份的其他幾檔不是舊的
    for (const s of snapshots.filter((x) => !before(x.instrument))) this.#applySnapshot(s, false, false);
    // 伺服器的整份到了：開 App 先畫、伺服器沒有的（例如下市了）不再畫
    for (const [id, q] of this.#quotes) if (q.cached) { this.#quotes.delete(id); this.#dirty.add(id); }
    this.#schedule();
  }

  /** streamed：即時推來的（WebSocket）、剛發生的；重新拿的整份（HTTP）與訂閱時補送的那一份不算。 */
  #applySnapshot(s: Snapshot, streamed: boolean, pushed = true): void {
    const day = this.#days.known(s.instrument);
    if (day !== undefined && s.tradingDay < day) return;
    // 有夜盤的市場只有推來的照順序到；重新拿的可能是取消臨時休市之前的，比伺服器說的晚也不換日
    if (!pushed && day !== undefined && s.tradingDay > day && ownDayMarket(s.instrument) !== undefined) return;
    this.#advanceDay(s.tradingDay, s.instrument);
    const q = this.#quote(s.instrument);
    if (applySnapshot(q, s)) { q.streamed = streamed; this.#changed(s.instrument); }
  }

  #quote(id: InstrumentId): QuoteState {
    let q = this.#quotes.get(id);
    if (!q) { q = emptyQuote(id); this.#quotes.set(id, q); }
    return q;
  }

  #tape(id: InstrumentId): TapeState {
    let t = this.#tapes.get(id);
    if (!t) { t = emptyTape(); this.#tapes.set(id, t); }
    return t;
  }

  // ---- 連線 ----

  #setState(patch: Partial<ConnectionState>): void {
    const next = { ...this.#state, ...patch };
    if (next.device === this.#state.device && next.source === this.#state.source && next.market === this.#state.market) return;
    this.#state = next;
    if (patch.device === 'closed') {
      this.#live.clear();
      // 斷線之後伺服器的訂閱狀態不知道了；連上、重新訂的時候伺服器會再送
      this.#modes.clear();
      for (const [id, memory] of this.#minute) this.#minuteStale.set(id, memory);
      this.#minute.clear();
      this.#minutePushed.clear();
      this.#minuteEpoch++;
    }
    for (const id of this.#quotes.keys()) this.#dirty.add(id);
    this.#schedule();
    for (const fn of this.#connectionListeners) fn(next);
  }

  #onOpen(): void {
    // 新的連線：每種用途送 resume（帶逐筆最後收到的流水號），自選股用 subscribe；再重新拿自選股與快照。
    for (const purpose of ['viewing', 'recent', 'preload'] as const) {
      const instruments = this.#wants[purpose];
      if (!instruments.length) continue;
      const streams = instruments.flatMap((id) => {
        const position = this.#positions.get(`trade|${id}|regular`);
        return position ? [position] : [];
      });
      this.#connection.send({ type: 'resume', purpose, instruments: [...instruments], streams });
    }
    // 新的連線上什麼都還沒訂：正在看的群組與它們的股票重送
    this.#watchlistStreamed = new Set();
    this.#watchlistAcked.clear();
    // 新的連線在伺服器那邊是「沒在看」：沒在看的話不用送（空的那一份的 key 是「|」；開 App 時連上得比自選股早，以前送出一則空的）
    this.#viewingSent = NOT_VIEWING;
    this.#syncWatchlistStreams();
    // 跟著人走的設定：沒送出去的再送，再拿一份整份（斷線期間別台改的）
    this.userSettings.resend();
    // 畫線：和連線能送在同一個同步區段裡告訴它（沒結果的指令先重送，才輪到之後新下的；畫線第 2 段的約定）
    for (const l of [...this.#drawingListeners]) l.open();
    // 自選股、快照、設定；斷線期間提醒的觸發與改動沒收到：重拿一份提醒（第一批 4d）。開 App 時 start() 等這一份（#firstOpen）。
    this.#opens++;
    const reopened = [...this.#reopenListeners];
    this.#reopenListeners.clear();
    for (const fn of reopened) fn();
    this.#watchlistFailures = 0;
    // 斷線期間別台改的群組推播補不回來：這次連線的整份拿到之前，失敗了照樣 3 秒後再拿（第 6 輪）。推播照常接在手上的那一份
    // （不當成不能當基準：不然指令成功的回覆會讓剛移除的股票從舊清單回到畫面；第 7 輪）
    this.#watchlistNeedsSync = true;
    this.#openLoads = this.#loadAll();
    this.#firstOpen?.(true);
    // 連上（第一次或重新連上）：在這之前拿的分 K 沒接上推播（斷線時記憶體已經移到 #minuteStale），開著的分 K 圖重新拿（只拿今天的）。
    // 「接續」編號連上時也加一：斷線中發出、連上之後才回來的那一份也不留（第三輪審查 R3-S4）。
    this.#minuteEpoch++;
    // 走勢簡圖拿過的今天 1 分 K 在斷線期間沒有接上：丟掉，畫面收到 onStale 再拿一次
    this.#intraday.clear();
    const moved = new Set(this.#staleOnOpen);
    this.#staleOnOpen.clear();
    // 連上之前先用了存著的日 K 的那幾檔（有夜盤的市場）：日 K 也要重拿
    const offline = new Set(this.#offlineDaily);
    this.#offlineDaily.clear();
    // 斷線期間補過歷史的市場也是
    const history = new Set(this.#historyOnOpen);
    this.#historyOnOpen.clear();
    const daily = (id: InstrumentId) => offline.has(id) || history.has(ownDayMarket(id) ?? '');
    this.#stale('minute', (id) => !moved.has(ownDayMarket(id) ?? '') && !daily(id));
    if (offline.size || history.size) this.#stale('all', (id) => !moved.has(ownDayMarket(id) ?? '') && daily(id));
    for (const market of moved) this.#stale('all', (id) => ownDayMarket(id) === market, true);
  }

  #stale(scope: StaleScope, touches: (instrument: InstrumentId) => boolean = () => true, clear = false): void {
    for (const fn of this.#staleListeners) fn(scope, touches, clear);
  }

  /**
   * 交易日往前換（商品清單、快照、hello、tradingDay 四個地方都走這裡；第二輪審查 R2-M1）。給 instrument 的是推來了那一檔的資料：
   * 有夜盤的市場自己換日，期貨 15:00 換日時台股的分 K 與圖不動（docs/tasks/taifex-futures.md 第 3 段）。
   * 第一次知道交易日時只記下來。換日時：分 K 的記憶體丟掉（新的一天先到的 1 分 K 留著：伺服器換日要先做幾件事才送 tradingDay，
   * 新的一天的成交可能先到），開著的圖全部重拿。報價的開高低收量帶著自己的交易日，昨天的不會組成今天的 K 棒（state.ts）。
   * 回傳是不是換了日。
   */
  #advanceDay(day: TradingDay, instrument?: InstrumentId): boolean {
    const own = instrument === undefined ? undefined : ownDayMarket(instrument);
    if (own !== undefined) {
      if (!this.#days.advance(instrument!, day)) return false;
      this.#dropDay(day, own);
      this.alerts.ownDayChanged();
      this.#stale('all', (id) => ownDayMarket(id) === own, true);
      return true;
    }
    const before = this.#days.main;
    if (!this.#days.advanceMain(day)) return false;
    this.alerts.setTradingDay(day);
    if (before === undefined) { this.#dayKnown(); return false; }
    this.#dropDay(day, undefined);
    this.#stale('all', (id) => ownDayMarket(id) === undefined);
    return true;
  }

  /** 這個市場（undefined 是主要市場與跟著它的）換到 day 了：手上別天的分 K 丟掉。 */
  #dropDay(day: TradingDay, own: string | undefined): void {
    const touches = (id: InstrumentId) => ownDayMarket(id) === own;
    if (own !== undefined) {
      this.#ownEpoch.set(own, (this.#ownEpoch.get(own) ?? 0) + 1);
      for (const key of this.#intraday.keys()) if (touches(key.slice(0, key.lastIndexOf('|')))) this.#intraday.delete(key);
      // 換日之前送出的日 K：不等它，不然換日之後才問的也拿到那一份（收盤前拿的，少了剛收完的那一根）
      for (const id of this.#dailyLoading.keys()) if (touches(id)) this.#dailyLoading.delete(id);
      for (const id of this.#rolls.keys()) if (touches(id)) this.#rolls.delete(id);
      // 換日之前推來的報價不再算剛推來的：商品清單重拿時會再通知一次，走勢圖不把它畫進新的一天
      for (const [id, q] of this.#quotes) if (touches(id)) q.streamed = false;
    }
    for (const [id, memory] of this.#minute) if (touches(id)) {
      this.#minutePushed.set(id, [...(this.#minutePushed.get(id) ?? []), ...memory.bars]);
      this.#minute.delete(id);
    }
    for (const id of this.#minuteStale.keys()) if (touches(id)) this.#minuteStale.delete(id);
    for (const [id, pushed] of this.#minutePushed) if (touches(id)) {
      const today = pushed.filter((b) => b.tradingDay >= day);
      if (today.length) this.#minutePushed.set(id, today);
      else this.#minutePushed.delete(id);
    }
  }

  /**
   * 伺服器說別的市場（有夜盤的）現在是哪一天：照它的，臨時休市標記、取消都是。和手上的不一樣的，丟掉、叫開著的圖重拿。
   * opening：這是 hello，訂閱還沒重送，圖等 #onOpen 再拿（先拿的話連上之後又要拿一次）。
   */
  #marketDays(others: readonly MarketDayInfo[] | undefined, opening: boolean): void {
    this.#othersRun = !!others?.length;
    this.serverList.running((others ?? []).map((info) => info.market));
    for (const info of others ?? []) {
      const how = this.#days.tell(info);
      if (!how) continue;
      const touches = (id: InstrumentId) => ownDayMarket(id) === info.market;
      this.#dropDay(info.tradingDay, info.market);
      if (how !== 'moved') for (const id of this.#daily.keys()) if (touches(id)) this.#daily.delete(id);
      if (how === 'history') {
        // 存著的歷史補過了（台指期第 5 段）：交易日沒變，開著的圖重拿、看的位置留著；推來的 K 棒與報價照用
        if (opening) this.#historyOnOpen.add(info.market);
        else this.#stale('all', touches);
        continue;
      }
      if (how === 'redo') {
        // 推來的那幾根記的是改之前的日子，重拿的才對；報價等重拿的快照（比手上的舊也要用）
        for (const id of this.#minutePushed.keys()) if (touches(id)) this.#minutePushed.delete(id);
        for (const id of this.#quotes.keys()) if (touches(id)) { this.#quotes.set(id, emptyQuote(id)); this.#changed(id); }
      }
      this.alerts.ownDayChanged();
      if (opening) this.#staleOnOpen.add(info.market);
      else this.#stale('all', touches, true);
    }
  }

  /** 這一檔現在的交易日；主要市場的還沒收到過是 undefined，有夜盤的市場照行事曆算。 */
  #today(id: InstrumentId): TradingDay | undefined { return this.#days.today(id, this.now()); }

  /** 同上，還沒收到過時用裝置的日期。 */
  #todayOrGuess(id: InstrumentId): TradingDay {
    return this.#today(id) ?? localParts(this.now(), parseInstrumentId(id).venue).day;
  }

  /** 這次連上之後還沒交回手機收到推播的時間。 */
  #receiptsDue = false;

  async #sendReceipts(): Promise<void> {
    const receipts = await takeReceipts().catch(() => []);
    if (!receipts.length) return;
    const rtt = this.clock.rttMs();
    this.#connection.send({ type: 'alert.received', now: Date.now(), ...(rtt === null ? {} : { rtt }), receipts });
  }

  #onMessage(m: ServerMessage): void {
    this.traffic.messages++;
    switch (m.type) {
      case 'hello':
        this.clock.hello(m.now);
        this.#askedMissing = false;
        this.#marketDays(m.others, true);
        {
          // 斷線期間換了日（沒收到 tradingDay 那一則）：和收到時一樣處理（第二輪審查 R2-M1）。
          // 開 App 時連不上、商品清單沒拿到的，連上時補拿（第三輪審查 R3-M1）。
          const changed = m.tradingDay ? this.#advanceDay(m.tradingDay) : false;
          if (changed) this.#reloadForMissing();
          else void this.#ensureInstruments().catch(() => undefined);
          if (changed) void this.#reloadSnapshots().catch(() => undefined);
        }
        this.#setState({ device: 'open', source: m.source, market: m.market, sourceBlocked: m.sourceBlocked, hostSupportEnds: m.hostSupportEnds });
        this.#receiptsDue = true;
        return;
      case 'pong':
        if (typeof m.t === 'number') this.clock.pong(m.t, m.now);
        // 連上之後第一次量到來回時間：交回手機收到推播的時間（B1-4-10；伺服器用來回時間的一半換算）。
        if (this.#receiptsDue) { this.#receiptsDue = false; void this.#sendReceipts(); }
        return;
      case 'source': this.#setState({ source: m.state }); return;
      case 'market.state': this.#setState({ market: m.state }); return;
      case 'subscribed':
        for (const s of m.streams) this.#subscribed(s);
        return;
      case 'reset': {
        const [type, id] = m.stream.split('|');
        if (type === 'trade' && id) {
          resetTape(this.#tape(id), m.generation, m.seq);
          this.#positions.set(m.stream, { stream: m.stream, generation: m.generation, seq: m.seq });
          // reset 也表示訂上了（只是中間補不回來）
          if (this.#wanted(id)) this.#live.add(id);
          this.#changed(id);
        }
        return;
      }
      case 'data': this.#onData(m.stream, m.generation, m.data); return;
      case 'snapshot.version':
        if (m.refreshedAt !== null) this.#refreshedAt = Math.max(this.#refreshedAt ?? m.refreshedAt, m.refreshedAt);
        if (m.version !== this.#snapshotVersion) { this.#snapshotVersion = m.version; void this.#reloadSnapshots().catch(() => undefined); }
        return;
      case 'tradingDay':
        // 伺服器換日做完了：重拿商品清單與快照。不看是不是這一則才換的日：伺服器換日做到一半時（交易日先換、清單與快照後換）
        // 連上的裝置，已經從商品清單、hello 或快照知道新的一天，手上的清單與快照還是前一天的（第三輪審查 R3-S1）。
        this.#marketDays(m.others, false);
        this.#advanceDay(m.tradingDay);
        // 主要市場自己還在換日時，伺服器說的是前一天、手上可能已經知道新的一天：別的市場換了日，照樣重拿。
        if (m.tradingDay === this.#days.main || m.others?.length) {
          void this.#loadInstruments().catch(() => undefined);
          void this.#reloadSnapshots().catch(() => undefined);
        }
        return;
      case 'holdings': this.#onHoldings?.(m.state); return;
      case 'analysis': case 'analysis.reply': case 'analysis.result': this.#onAnalysis?.(m); return;
      case 'instrument': this.#addInstrument(m.instrument); return;
      case 'corporateAction': void this.#addAction(m.action); return;
      case 'watchlist.change': this.#applyWatchlistChange(m.change); return;
      case 'mode': this.#setMode(m.instrument, m.mode); return;
      // 名額與每組的狀態只有群組設定（編輯時每秒看一次）用：不叫 onChange（那會整個自選股重畫）
      case 'watchlist.live': this.#notRealtime = m.notRealtime; this.#alwaysOver = m.always; return;
      case 'error':
        // 伺服器整則拒絕（自選股第 2 段；backlog「自選股超過 200 檔」）：被拒絕的那一批沒訂上。伺服器照順序處理，
        // 前面收下的那幾批的 subscribed 已經先到了，還沒回的當成沒訂上：收不到推播、標成快照。排在後面、之後才回的再放回來（#subscribed）。
        if (m.code === 'tooMany') {
          console.warn('伺服器拒絕訂閱', m.message);
          for (const id of [...this.#watchlistStreamed]) if (!this.#watchlistAcked.has(id)) { this.#watchlistStreamed.delete(id); this.#changed(id); }
        }
        return;
      case 'alert.change': this.alerts.applyChange(m.change); return;
      case 'alert.event': this.alerts.applyEvent(m.event); return;
      case 'alert.mode': this.alerts.applyMode(m.snapshotMode); return;
      case 'alert.result': this.alerts.applyResult(m.opId, m.result); return;
      case 'setting.change': this.userSettings.applyChange(m.change); return;
      case 'setting.result': this.userSettings.result(m.opId, m.result); return;
      case 'drawing.result': for (const l of [...this.#drawingListeners]) l.result(m.opId, m.result); return;
      case 'drawing.change': for (const l of [...this.#drawingListeners]) l.change(m.change); return;
      case 'watchlist.result': {
        const done = this.#pendingOps.get(m.opId);
        this.#pendingOps.delete(m.opId);
        done?.(m.result.ok ? { ok: true, ...(m.result.items ? { items: m.result.items } : {}) } : { ok: false, reason: m.result.code });
        return;
      }
      default:
    }
  }

  #subscribed(s: StreamPosition): void {
    const [type, id] = s.stream.split('|');
    if (!id) return;
    // 斷線期間別台加的美股：查到商品資料的那一則沒收到，重拿一次清單（連上一次最多一次）
    if (this.#instrumentsLoaded && !this.#info.has(id) && !this.#askedMissing) {
      this.#reloadForMissing();
    }
    if (type === 'snapshot') {
      this.#snapshotSubscribed.set(s.stream, s);
      if (this.#watchlistWanted.has(id)) {
        this.#watchlistAcked.add(id);
        if (!this.#watchlistStreamed.has(id)) { this.#watchlistStreamed.add(id); this.#changed(id); }
      }
    }
    if (type === 'trade') {
      startTape(this.#tape(id), s.generation, s.seq);
      this.#positions.set(s.stream, s);
      if (this.#wanted(id)) this.#live.add(id);
      this.#changed(id);
    }
  }

  #wanted(id: InstrumentId): boolean {
    return this.#wants.viewing.includes(id) || this.#wants.recent.includes(id) || this.#wants.preload.includes(id);
  }

  #onData(stream: string, generation: string, data: Trade | Book | Bar | Snapshot | { type: string }): void {
    switch (data.type) {
      case 'trade': {
        const t = data as Trade;
        const tape = this.#tape(t.instrument);
        if (!addTrade(tape, generation, t)) return;
        this.#positions.set(stream, { stream, generation, seq: t.seq ?? 0 });
        const q = this.#quote(t.instrument);
        if (applyTrade(q, t, this.#days.dayOfTrade(t.instrument, t.ts))) q.streamed = true;
        this.#changed(t.instrument);
        this.#formingChanged(t.instrument);
        return;
      }
      case 'book': {
        const b = data as Book;
        this.#quote(b.instrument).book = b;
        this.#changed(b.instrument);
        return;
      }
      case 'snapshot': {
        const s = data as Snapshot;
        this.#applySnapshot(s, freshSnapshot(this.#snapshotSubscribed.get(stream), generation, s.seq));
        this.#formingChanged(s.instrument);
        return;
      }
      case 'bar': {
        const bar = data as Bar;
        if (bar.interval !== '1m') return;
        // 有夜盤的市場換日就開盤：新的一天的第一根比伺服器說換日早到
        const own = ownDayMarket(bar.instrument) !== undefined;
        if (own) this.#advanceDay(bar.tradingDay, bar.instrument);
        const memory = this.#minute.get(bar.instrument);
        if (memory) upsertBar(memory.bars, bar);
        else if (this.#wanted(bar.instrument)) {
          // 伺服器每筆成交都推一次形成中的那一根：同一根只留最新的（一檔一天最多約 270 根；第二輪審查 R2-S1）
          const pushed = this.#minutePushed.get(bar.instrument);
          if (pushed) upsertBar(pushed, bar);
          else this.#minutePushed.set(bar.instrument, [bar]);
        }
        // 晚到的前一天的只進記憶體：開著的走勢與分價是今天的
        if (own && bar.tradingDay !== this.#today(bar.instrument)) return;
        for (const fn of this.#barListeners.get(bar.instrument) ?? []) fn(bar);
        return;
      }
      default:
    }
  }

  /** 今天形成中的日 K；指數的成交只有價格（量 0），有開高低收就算。 */
  #forming(id: InstrumentId, day: TradingDay): Bar | undefined {
    return formingDaily(id, day, this.#quote(id), this.#info.get(id)?.kind === 'index');
  }

  #formingChanged(id: InstrumentId): void {
    const listeners = this.#barListeners.get(id);
    const today = listeners?.size ? this.#today(id) : undefined;
    if (!listeners?.size || today === undefined) return;
    const forming = this.#forming(id, today);
    if (forming) for (const fn of listeners) fn(forming);
  }

  // ---- 看過（自選股第 5 段） ----

  /** 選著、畫面在前景停 VIEWED_DWELL_MS 才算看過：切到背景、收掉（stop）就不算，切回來重新計時（獨立查核第 1 輪 6）。 */
  #armViewed(id: InstrumentId): void {
    if (this.#stopped || this.#viewedTimers.has(id) || document.visibilityState === 'hidden') return;
    this.#viewedTimers.set(id, setTimeout(() => {
      this.#viewedTimers.delete(id);
      if (this.#stopped || document.visibilityState === 'hidden') return;
      for (const fn of [...this.#viewedListeners]) {
        try { fn(id); } catch (error) { console.error('看過一檔的訂閱丟錯', error); }
      }
    }, VIEWED_DWELL_MS));
  }

  #disarmViewed(id?: InstrumentId): void {
    for (const [key, timer] of this.#viewedTimers) if (id === undefined || key === id) { clearTimeout(timer); this.#viewedTimers.delete(key); }
  }

  #stopped = false;

  // ---- 訂閱 ----

  /** 連動群組選的那幾檔（viewing）。舊的移到 recent。 */
  setViewing(ids: readonly InstrumentId[]): void {
    const next = [...new Set(ids)];
    const before = this.#selected;
    this.#selected = next;
    // 看過（自選股第 5 段）：選著停夠久才算；換走了就不算。釘住的（頂端的加權）不算看過
    for (const id of before) if (!next.includes(id)) this.#disarmViewed(id);
    for (const id of next) if (!before.includes(id)) this.#armViewed(id);
    this.#syncViewing(before);
  }

  /**
   * 一直收這一檔的即時成交（WidgetContext.keepLive，頂端的加權；大盤指數第 2 段）：用 viewing 的用途訂（排第一、不被自選股擠掉；
   * 伺服器那邊指數只訂成交）。同一檔叫幾次就要放幾次才退訂；選著它的時候放掉也不退。
   */
  keepLive(id: InstrumentId): () => void {
    return this.#pins.pin(id);
  }

  /** viewing 是連動群組選的加上釘住的；selectedBefore 是這次改之前選的（只有選過又換走的才移到 recent，放掉的釘住的直接退；viewing.ts）。 */
  #syncViewing(selectedBefore: readonly InstrumentId[]): void {
    const plan = planViewing(this.#wants, this.#selected, selectedBefore, this.#pins.keys(), RECENT_SUBSCRIBED);
    if (!plan) return;
    this.#wants.viewing = plan.viewing;
    this.#wants.recent = plan.recent;
    if (plan.subscribeViewing.length) this.#connection.send({ type: 'subscribe', purpose: 'viewing', instruments: plan.subscribeViewing });
    if (plan.subscribeRecent.length) this.#connection.send({ type: 'subscribe', purpose: 'recent', instruments: plan.subscribeRecent });
    if (plan.unsubscribeViewing.length) this.#connection.send({ type: 'unsubscribe', purpose: 'viewing', instruments: plan.unsubscribeViewing });
    if (plan.unsubscribeRecent.length) this.#connection.send({ type: 'unsubscribe', purpose: 'recent', instruments: plan.unsubscribeRecent });
    for (const id of [...plan.unsubscribeViewing, ...plan.unsubscribeRecent]) if (!this.#wanted(id)) { this.#live.delete(id); this.#dropMinute(id); this.#changed(id); }
  }

  /** 退訂了：之後收不到這一檔的 1 分 K，記憶體裡的丟掉，正在拿的那一份也不留。 */
  #dropMinute(id: InstrumentId): void {
    this.#minute.delete(id);
    this.#minutePushed.delete(id);
    this.#minuteStale.delete(id);
    this.#minuteGen.set(id, (this.#minuteGen.get(id) ?? 0) + 1);
  }

  #minuteToken(id: InstrumentId): string { return `${this.#minuteEpoch}:${this.#minuteGen.get(id) ?? 0}:${this.#epochOf(id)}`; }
  /** 有夜盤的市場換過幾次日；主要市場的一直是 0（換日看交易日就知道）。 */
  #epochOf(id: InstrumentId): number { return this.#ownEpoch.get(ownDayMarket(id) ?? '') ?? 0; }

  preload(id: InstrumentId): void {
    if (!this.#info.has(id)) return;
    // 只是滑過、沒點開的：自選股裡的才存進裝置，其他的（庫存）只放記憶體，點開才存（docs/tasks/accounting.md 第 3 段 3b 第 6 點）
    void this.#loadDaily(id, this.#watchlistIds.has(id)).catch(() => undefined);
    if (this.#wanted(id)) return;
    const list = [id, ...this.#wants.preload].slice(0, PRELOAD_SUBSCRIBED);
    const dropped = this.#wants.preload.filter((x) => !list.includes(x));
    this.#wants.preload = list;
    this.#connection.send({ type: 'subscribe', purpose: 'preload', instruments: [id] });
    if (dropped.length) {
      this.#connection.send({ type: 'unsubscribe', purpose: 'preload', instruments: dropped });
      for (const x of dropped) if (!this.#wanted(x)) { this.#live.delete(x); this.#dropMinute(x); }
    }
  }

  /**
   * 這台收不收得到這一檔的即時成交（自選股第 2 段）：只在連著、盤中（快照刷新的時段、不是休市日）才算，其他時候不知道（不標）。
   * 沒訂（自選股超過上限、被拒絕，也不是自己訂了逐筆的）收不到推播；訂了的看伺服器的 mode（自己訂了逐筆的也一樣：
   * 伺服器名額不夠時那一檔也只有快照）。mode 還沒到時，自己訂了逐筆的當成即時、其他的不知道。
   */
  #realtime(id: InstrumentId, subscribed: boolean): boolean | undefined {
    if (this.#state.device !== 'open' || refreshingSince(this.#state, id, this.now()) === undefined) return undefined;
    if (!subscribed && !this.#watchlistStreamed.has(id)) return false;
    const mode = this.#modes.get(id);
    return mode === undefined ? (subscribed ? true : undefined) : mode === 'realtime';
  }

  #setMode(id: InstrumentId, mode: LiveMode): void {
    if (this.#modes.get(id) === mode) return;
    this.#modes.set(id, mode);
    this.#changed(id);
  }

  /** 正在看的自動群組的股票（App 在背景時沒有；第 5 段）：照自動群組的順序，同一檔只算一次，最多 WATCHLIST_STREAM_LIMIT 檔。 */
  #viewingAutoItems(): InstrumentId[] {
    if (document.visibilityState === 'hidden') return [];
    const ids = new Set([...this.#viewers.values()].filter((v) => v.visible).map((v) => v.group));
    const out = new Set<InstrumentId>();
    for (const g of this.#autoGroups.full()) if (ids.has(g.id)) for (const id of g.items) out.add(id);
    return [...out].slice(0, WATCHLIST_STREAM_LIMIT);
  }

  /** 正在看的群組（App 在背景時沒有）：面板的順序不管，照群組的順序。 */
  #viewingGroups(): string[] {
    if (document.visibilityState === 'hidden') return [];
    const ids = new Set([...this.#viewers.values()].filter((v) => v.visible).map((v) => v.group));
    return this.#watchlist.groups.filter((g) => ids.has(g.id)).map((g) => g.id);
  }

  /**
   * 自選股第 2 段：只用 watchlist 的用途訂面板正在看的群組的股票（換組時退掉舊的那組），並告訴伺服器正在看哪幾組。
   * 先送 watchlist.viewing 再訂：伺服器先排好名額，訂的時候回的 mode 就是排好之後的（自動群組的股票是訂的時候伺服器重排，一樣排好才回 mode）。在背景時照樣訂著（切回來馬上有資料），
   * 只是告訴伺服器沒在看。最多 WATCHLIST_STREAM_LIMIT 檔，超過的那幾檔當成沒有即時（標出來）。
   */
  #syncWatchlistStreams(): void {
    if (this.#state.device !== 'open') return;
    const viewing = this.#viewingGroups();
    const shownGroups = new Set([...this.#viewers.values()].map((v) => v.group));
    const wanted: InstrumentId[] = [];
    const seen = new Set<InstrumentId>();
    // 自動群組（第 5 段）一樣訂（即時名額由上面 watchlist.viewing 的 instruments 申請）
    for (const g of [...this.#watchlist.groups, ...this.#autoGroups.full()]) {
      if (!shownGroups.has(g.id)) continue;
      for (const id of g.items) if (!seen.has(id)) { seen.add(id); wanted.push(id); }
    }
    const kept = new Set(wanted.slice(0, WATCHLIST_STREAM_LIMIT));
    // 正在看的自動群組（第 5 段）：伺服器不認得它的 id，直接給股票，伺服器把它們和正在看的群組排在同一層。
    // 只給這台真的訂了的那幾檔：超過上限沒訂到的不佔名額（獨立查核第 2 輪）
    const autoItems = this.#viewingAutoItems().filter((id) => kept.has(id));
    const key = `${viewing.join(',')}|${autoItems.join(',')}`;
    if (key !== this.#viewingSent && this.#connection.send({ type: 'watchlist.viewing', groups: viewing, ...(autoItems.length ? { instruments: autoItems } : {}) })) this.#viewingSent = key;
    this.#watchlistWanted = kept;
    const removed = [...this.#watchlistStreamed].filter((id) => !kept.has(id));
    const added = [...kept].filter((id) => !this.#watchlistStreamed.has(id));
    // 先退再訂：伺服器一條連線加起來有上限
    for (let i = 0; i < removed.length; i += SUBSCRIBE_CHUNK) {
      const chunk = removed.slice(i, i + SUBSCRIBE_CHUNK);
      if (!this.#connection.send({ type: 'unsubscribe', purpose: 'watchlist', instruments: chunk })) return;
      for (const id of chunk) { this.#watchlistStreamed.delete(id); this.#watchlistAcked.delete(id); }
    }
    for (let i = 0; i < added.length; i += SUBSCRIBE_CHUNK) {
      const chunk = added.slice(i, i + SUBSCRIBE_CHUNK);
      if (!this.#connection.send({ type: 'subscribe', purpose: 'watchlist', instruments: chunk })) return;
      for (const id of chunk) { this.#watchlistStreamed.add(id); this.#changed(id); }
    }
    for (const id of removed) this.#changed(id);
  }

  // ---- 自選股 ----

  #watchlistChanged(): void {
    // private 的（庫存）不算：這一份決定裝置的快取留哪幾檔，留下來就看得出持有什麼（docs/tasks/accounting.md 第 3 段 3b 第 6 點）
    this.#watchlistIds = new Set([...this.#watchlist.groups, ...this.#autoGroups.views()].flatMap((g) => g.items));
    this.#syncWatchlistStreams();
    // 一個訂閱的丟錯不擋其他的（第 5 輪查核）
    for (const fn of this.#watchlistListeners) {
      try { fn(); } catch (error) { console.error('自選股的訂閱丟錯', error); }
    }
  }

  #applyWatchlistChange(change: WatchlistChange): void {
    this.#watchlistPushes++;
    // 手上的那一份不能當基準（開 App 先畫的、或撞上推播先用的）：缺的群組補不齊，不在它上面改，重拿整份（PR #234 獨立查核 6）
    if (this.#watchlistResync) { void this.#loadWatchlist().catch(() => undefined); return; }
    if (change.groupsRevision < this.#watchlist.groupsRevision) return;
    const byId = new Map(this.#watchlist.groups.map((g) => [g.id, g]));
    for (const id of change.deleted) byId.delete(id);
    for (const g of change.groups) byId.set(g.id, g);
    // 備註（自選股第 4 段）：推來的那幾檔換掉，null 是刪掉
    let notes = this.#watchlist.notes ?? {};
    if (change.notes) {
      notes = { ...notes };
      for (const [id, note] of Object.entries(change.notes)) { if (note === null) delete notes[id]; else notes[id] = note; }
    }
    this.#watchlist = { ...this.#watchlist, groupsRevision: change.groupsRevision, groups: change.order.flatMap((id) => (byId.get(id) ? [byId.get(id)!] : [])), notes };
    this.#watchlistChanged();
    // 這次連線的整份還沒拿到（重新連上後拿失敗、重試也用完了）：推播照常接上，另外排一次整份，補上斷線期間的變動（第 8 輪）
    if (this.#watchlistNeedsSync) void this.#loadWatchlist().catch(() => undefined);
  }

  /** 刪除群組的 10 秒復原（第一批 3b）：確認之後先藏起來，時間到、離開那一頁或切到背景才送。 */
  readonly #pendingDeletes = new PendingDeletes(async (groupId, revision) => {
    let r = await this.#watchlistCommand({ op: 'deleteGroup', groupId, revision });
    // 送出去了但沒等到回應（切到背景、連線斷了）：不知道刪了沒。重拿清單，群組已經不在就是刪掉了（審查 M3）。
    if (!r.ok && r.reason === NO_REPLY) {
      try {
        await this.#loadWatchlist();
        if (!this.#watchlist.groups.some((g) => g.id === groupId)) r = { ok: true };
      } catch { /* 拿不到：照「沒有回應」回，畫面寫「不確定有沒有刪掉」，群組還在畫面上，往安全的那邊錯 */ }
    }
    // 另一台先刪掉了（伺服器不認得這個群組；#watchlistCommand 已經重拿過清單）：要的結果一樣，當成刪掉了
    if (!r.ok && r.reason === 'unknownGroup' && !this.#watchlist.groups.some((g) => g.id === groupId)) r = { ok: true };
    // 伺服器推的變動通常比結果先到；沒先到的話這裡先拿掉，群組不會在回應到的那一刻又閃出來一下。
    if (r.ok && this.#watchlist.groups.some((g) => g.id === groupId)) {
      this.#watchlist = { ...this.#watchlist, groups: this.#watchlist.groups.filter((g) => g.id !== groupId) };
      this.#watchlistChanged();
    }
    return r;
  }, () => { for (const fn of this.#watchlistListeners) fn(); });

  /**
   * 移除股票的 10 秒復原（自選股第 1 段第 3 點）：一批是一次移除的那幾檔，時間到才送。送出去以前 add() 同一檔，就從這一批拿掉（畫面上又出現、不會被移除）。
   * 第 5 段起一批是一個批次指令：移除是 removeItems；移到（moveTo）是 moveItems，伺服器在同一步加進目標、從原群組拿掉，
   * 目標放不下、兩組有一組被另一台刪掉就整批不做，股票不會兩邊都不見（取代第 1 段一檔一檔加、再一檔一檔移除的兩步，backlog 那一列）。
   * 復原時什麼都還沒送，不用回頭拿掉目標群組的。
   * 不在這裡改手上的清單：伺服器先推變動、才回結果（apps/server/src/core/watchlist.ts 的 apply），同一條連線照順序到，
   * 回結果時清單已經是新的；拿結果改清單反而會蓋掉之後另一台加回來的（R4）。
   */
  readonly #pendingRemovals = new PendingDeletes<RemovalBatch>((_key, batch) => {
    // 一批做完才做下一批：送的順序就是使用者按的順序（例如先移除 A、再把 A 從別組移過來，A 最後要在）
    const run = this.#removalChain.then(() => this.#sendRemovals(batch));
    this.#removalChain = run.catch(() => undefined);
    return run;
  }, () => { for (const fn of this.#watchlistListeners) fn(); }, undefined, (batch) => {
    // 排在前一批後面、還沒開始送的：復原得了（第 1 段第 5 輪的建議 ②）
    if (batch.started) return false;
    batch.cancelled = true;
    return true;
  });
  #removalChain: Promise<unknown> = Promise.resolve();
  async #sendRemovals(batch: RemovalBatch): Promise<WatchlistResult> {
    if (batch.cancelled) return { ok: false, reason: 'undone' };
    batch.started = true;
    const instruments = [...batch.instruments];
    if (!instruments.length) return { ok: true };
    const to = batch.moveTo;
    if (to !== undefined && this.#pendingDeletes.hidden(to)) return { ok: false, reason: 'targetDeleted' };
    // 移過去的那幾檔：目標群組裡還沒開始送的「移除」不移除了（不然之後會把剛移過去的拿掉）。別的「移到」不動，照它的送。
    // 一批一批照順序送，那幾批在這一批做完以前不會開始；這一批被拒絕就放回去（獨立查核第 1 輪 4）
    const kept = to !== undefined ? this.#keepFromRemoval(to, instruments, false) : undefined;
    const r = await this.#watchlistCommand(to !== undefined
      ? { op: 'moveItems', from: batch.groupId, to, instruments }
      : { op: 'removeItems', groupId: batch.groupId, instruments });
    // 送出去了、沒等到回應：重拿清單，以伺服器為準（拿不到就照「沒有回應」回，那幾檔還在畫面上，往安全的那邊錯）
    if (r.reason === NO_REPLY) await this.#loadWatchlist().catch(() => undefined);
    // 被拒絕（整批沒做）：目標裡等著的移除照原本的做。沒等到回應的不放回去：可能已經移過去了，放回去會把剛移過去的刪掉，
    // 往不刪的那邊錯（獨立查核第 2 輪）
    if (kept && !r.ok && r.reason !== NO_REPLY) kept.restore();
    // 原群組被另一台刪掉了：移除要的結果一樣（那幾檔不在這個群組裡了）；移到不一樣（目標沒加進去），照實回
    if (!r.ok && r.reason === 'unknownGroup' && to === undefined) return { ok: true };
    return r;
  }
  #removalSeq = 0;

  /**
   * 這個群組裡還沒開始送的「移除」不移除這幾檔了（又加回來、移過來的）。moves 是連「移到別組」的也算（加回來的：留在這一組，和第 1 段一樣）；
   * 移過來的不算（那一檔不在這一組裡，移到別組的是別的群組的）。
   * 指令被拒絕時用 restore 放回去，不然使用者先前要移除的也不移除了（獨立查核第 1 輪 4）：那一批還沒送的放回那一批。
   * 等回應的時候那一批已經送出去了（時間到、切到背景）就不補送：拒絕是舊的消息，這段時間另一台可能又把它加進來了，
   * 補送會刪掉別人剛加的（獨立查核第 3 輪 3）；那一檔留著、畫面看得到，往不刪的那邊錯。按了復原的那一批也不放回去。
   */
  #keepFromRemoval(groupId: string, instruments: readonly InstrumentId[], moves: boolean): KeptFromRemoval {
    const taken: { payload: RemovalBatch; ids: InstrumentId[] }[] = [];
    for (const { payload } of this.#pendingRemovals.entries()) {
      if (payload.groupId !== groupId || (payload.moveTo !== undefined && !moves) || payload.started) continue;
      const ids = instruments.filter((id) => payload.instruments.delete(id));
      if (ids.length) taken.push({ payload, ids });
    }
    if (taken.length) for (const fn of this.#watchlistListeners) fn();
    return {
      restore: () => {
        let changed = false;
        const live = new Set([...this.#pendingRemovals.entries()].map((e) => e.payload));
        for (const { payload, ids } of taken) {
          // 還在等的（沒送、沒按復原）才放回去
          if (payload.cancelled || payload.started || !live.has(payload)) continue;
          for (const id of ids) payload.instruments.add(id);
          changed = true;
        }
        if (changed) for (const fn of this.#watchlistListeners) fn();
      },
    };
  }

  /** 這個群組裡等著移除（還藏著）的股票；started 是已經開始送的那幾批（排在前一批後面、還沒開始的還拿得掉）。 */
  #hiddenItems(groupId: string): Map<InstrumentId, { started: boolean; instruments: Set<InstrumentId> }> {
    const out = new Map<InstrumentId, { started: boolean; instruments: Set<InstrumentId> }>();
    for (const { payload } of this.#pendingRemovals.entries()) {
      if (payload.groupId !== groupId) continue;
      for (const id of payload.instruments) out.set(id, { started: !!payload.started, instruments: payload.instruments });
    }
    return out;
  }

  /** 等著刪除的群組、移除的股票現在就送（離開看盤的頁面、切到背景、關掉分頁時）。 */
  flushGroupDeletes(): void { this.#pendingDeletes.flushAll(); this.#pendingRemovals.flushAll(); }

  /** 換上一檔、下一檔用的順序（主程式從 hostOf 拿）：和 shownOrder 一樣，private 的群組照提供者給的順序。secret 是那一種。 */
  #switchOrder(): { ids: readonly InstrumentId[]; secret: boolean } {
    const group = this.watchlist.current();
    const own = this.#autoGroups.full().find((g) => g.id === group && g.private);
    return own ? { ids: own.items, secret: true } : { ids: this.watchlist.shownOrder(), secret: false };
  }

  readonly watchlist: WatchlistAccess = {
    groups: (): WatchlistGroupView[] => this.#watchlist.groups
      .filter((g) => !this.#pendingDeletes.hidden(g.id))
      .map((g) => {
        const hidden = this.#hiddenItems(g.id);
        return { id: g.id, name: g.name, revision: g.revision, live: g.live ?? 'auto', items: hidden.size ? g.items.filter((id) => !hidden.has(id)) : g.items, removing: hidden.size ? g.items.filter((id) => hidden.has(id)) : [] };
      }),
    autoGroups: () => this.#autoGroups.views(),
    groupsRevision: () => this.#watchlist.groupsRevision,
    onChange: (fn) => { this.#watchlistListeners.add(fn); return () => this.#watchlistListeners.delete(fn); },
    current: () => {
      const visible = this.watchlist.groups();
      // 自動群組也算（第 5 段：☆ 看到目前是自動群組時直接打開群組清單）
      return visible.some((g) => g.id === this.#currentGroup) || this.#autoGroups.has(this.#currentGroup) ? this.#currentGroup : visible[0]?.id;
    },
    setCurrent: (groupId) => { this.#currentGroup = groupId; },
    viewer: () => {
      const viewerId = ++this.#viewerSeq;
      this.#viewers.set(viewerId, { group: undefined, visible: true });
      return {
        show: (groupId) => {
          const v = this.#viewers.get(viewerId);
          if (!v || v.group === groupId) return;
          v.group = groupId;
          this.#syncWatchlistStreams();
        },
        setVisible: (visible) => {
          const v = this.#viewers.get(viewerId);
          if (!v || v.visible === visible) return;
          v.visible = visible;
          this.#syncWatchlistStreams();
        },
        dispose: () => {
          if (this.#viewers.delete(viewerId)) this.#syncWatchlistStreams();
        },
      };
    },
    setLive: async (groupId, live) => {
      // 同一台一組一次一筆：鎖記在這裡，不在面板的畫面上（兩個面板、等的時候刪除再復原都擋得到）
      if (this.#livePending.has(groupId)) return { ok: false, reason: 'pending' };
      this.#livePending.set(groupId, live);
      try {
        // 開始等的通知也在 try 裡：哪一個訂閱的丟錯，鎖照樣會解開（第 5 輪查核）
        this.#watchlistChanged();
        const r = await this.#watchlistCommand({ op: 'setLive', groupId, live });
        if (r.ok) this.#liveFailed.delete(groupId);
        else this.#liveFailed.add(groupId);
        return r;
      } finally {
        this.#livePending.delete(groupId);
        this.#watchlistChanged();
      }
    },
    livePending: (groupId) => this.#livePending.get(groupId),
    liveFailed: (groupId) => this.#liveFailed.has(groupId),
    alwaysOver: () => this.#alwaysOver,
    notRealtime: (groupId) => {
      // 盤中才算（和 #realtime 一樣）；市場照群組裡的第一檔看，空的群組沒有狀態
      const first = this.#watchlist.groups.find((g) => g.id === groupId)?.items[0];
      if (!first || this.#state.device !== 'open' || !inMainHours(this.#state, first, this.now())) return undefined;
      return this.#notRealtime[groupId];
    },
    shownOrder: () => {
      const group = this.watchlist.current();
      if (this.#autoGroups.full().some((g) => g.id === group && g.private)) return [];
      if (this.#shown && this.#shown.groupId === group) return this.#shown.ids;
      return [...this.watchlist.groups(), ...this.#autoGroups.views()].find((g) => g.id === group)?.items ?? [];
    },
    setShownOrder: (groupId, ids) => { if (!this.#autoGroups.full().some((g) => g.id === groupId && g.private)) this.#shown = { groupId, ids: [...ids] }; },
    add: async (groupId, text) => {
      // 自動群組唯讀（第 5 段）：不送
      if (isAutoGroupId(groupId)) return { ok: false, reason: 'autoGroup' };
      let id = this.resolve(text);
      if (!id && this.serverList.markets().length) {
        try { id = await this.#resolveOrAsk(text); } catch { return { ok: false, reason: missedText(this.serverList) }; }
      }
      if (!id) return { ok: false, reason: '找不到這個代號' };
      let group = groupId ?? this.watchlist.groups()[0]?.id;
      // 剛移除、還在等 10 秒的那一檔：從那一批拿掉，就不會被移除（又出現在原本的位置）。
      // 還是照常送 add：另一台可能已經把它移除了、變動還沒推到這台；伺服器上還在的話 add 什麼都不改（獨立查核第 1 輪 R3、第 2 輪 3）
      const hidden = group ? this.#hiddenItems(group).get(id) : undefined;
      if (hidden && !hidden.started) {
        const kept = this.#keepFromRemoval(group!, [id], true);
        const r = await this.#watchlistCommand({ op: 'add', groupId: group!, instrument: id });
        // 被拒絕（不是沒回應）：什麼都沒改，原本要移除的照樣移除
        if (!r.ok && r.reason !== NO_REPLY) kept.restore();
        return r;
      }
      if (hidden) return { ok: false, reason: '正在移除這一檔，請稍後再加' };
      // 已經在那個群組裡：伺服器會當成做過了（不重複加），這裡先擋下來，畫面才寫得出「已經在裡面」。
      if (group && this.#watchlist.groups.find((g) => g.id === group)?.items.includes(id)) return { ok: false, reason: 'duplicate' };
      if (!group) {
        const created = await this.watchlist.createGroup('自選股');
        if (!created.ok || !created.groupId) return created;
        group = created.groupId;
      }
      return this.#watchlistCommand({ op: 'add', groupId: group, instrument: id });
    },
    remove: async (groupId, instrument) => (isAutoGroupId(groupId) ? { ok: false, reason: 'autoGroup' } : this.#watchlistCommand({ op: 'remove', groupId, instrument })),
    removeItems: (groupId, instruments, options) => (isAutoGroupId(groupId) || (options?.moveTo !== undefined && isAutoGroupId(options.moveTo))
      // 自動群組唯讀（第 5 段）：不藏、不送，直接回結局（獨立查核第 1 輪 5）
      ? { undo: () => false, sendNow: () => undefined, outcome: Promise.resolve({ ok: false, reason: 'autoGroup', sent: false }) }
      : this.#pendingRemovals.schedule(`${groupId}#${++this.#removalSeq}`, { groupId, instruments: new Set(instruments), ...(options?.moveTo !== undefined ? { moveTo: options.moveTo } : {}) })),
    resolve: (text) => this.resolve(text),
    createGroup: async (name) => {
      const groupId = `g${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
      const r = await this.#watchlistCommand({ op: 'createGroup', groupId, name: name.trim() });
      return r.ok ? { ...r, groupId } : r;
    },
    renameGroup: (groupId, revision, name) => this.#watchlistCommand({ op: 'renameGroup', groupId, revision, name: name.trim() }),
    reorder: (groupId, revision, instruments) => {
      // 等著移除的股票在伺服器上還在：留在原本的位置一起送，伺服器才認得是同一組股票，復原之後也回到原本的位置
      const hidden = this.#hiddenItems(groupId);
      const items = this.#watchlist.groups.find((g) => g.id === groupId)?.items ?? [];
      const visible = [...instruments];
      const full = hidden.size ? items.flatMap((id) => (hidden.has(id) && !instruments.includes(id) ? [id] : visible.length ? [visible.shift()!] : [])) : [];
      return this.#watchlistCommand({ op: 'reorder', groupId, revision, instruments: hidden.size ? [...full, ...visible] : [...instruments] });
    },
    reorderGroups: (revision, groupIds) => {
      // 等著刪除的群組在伺服器上還在：留在原本的位置一起送，伺服器才認得是同一組群組，復原之後也回到原本的位置（審查 m3）。
      const visible = [...groupIds];
      const full = this.#watchlist.groups.map((g) => g.id).flatMap((id) => (this.#pendingDeletes.hidden(id) && !groupIds.includes(id) ? [id] : visible.length ? [visible.shift()!] : []));
      return this.#watchlistCommand({ op: 'reorderGroups', revision, groupIds: [...full, ...visible] });
    },
    deleteGroup: (groupId, revision) => this.#pendingDeletes.schedule(groupId, revision),
    note: (instrument) => this.#watchlist.notes?.[instrument],
    setNote: async (instrument, text) => {
      const note = normalizeNote(text);
      // 超過字數的不送（伺服器也會擋）：畫面照這個寫原因
      if (noteLength(note) > NOTE_LIMITS.length) return { ok: false, reason: 'noteTooLong' };
      // 和手上的一樣也照送：手上的可能是舊的（另一台剛改過、推播還沒到），一樣不一樣由伺服器判斷（獨立查核第 1 輪 1）
      return this.#watchlistCommand({ op: 'setNote', instrument, note });
    },
    addItems: async (groupId, instruments) => {
      if (groupId !== undefined && isAutoGroupId(groupId)) return { ok: false, reason: 'autoGroup' };
      const list = [...new Set(instruments)];
      if (!list.length) return { ok: true, items: [] };
      if (list.length > WATCHLIST_MAX_ITEMS) return { ok: false, reason: 'tooManyItems' };
      let group = groupId ?? this.watchlist.groups()[0]?.id;
      // 剛移除、還在等 10 秒的那幾檔：從那一批拿掉，就不會被移除（和 add 一樣）。已經開始送的那一批照它的送，這裡照樣加
      let kept: KeptFromRemoval | undefined;
      if (group) kept = this.#keepFromRemoval(group, list, true);
      else {
        const created = await this.watchlist.createGroup('自選股');
        if (!created.ok || !created.groupId) return created;
        group = created.groupId;
      }
      const r = await this.#watchlistCommand({ op: 'addItems', groupId: group, instruments: list });
      // 被拒絕（不是沒回應）：整批沒做，原本要移除的照樣移除
      if (!r.ok && r.reason !== NO_REPLY) kept?.restore();
      return { ...r, groupId: group };
    },
  };

  /** 送一個自選股的指令；被拒絕成手上的清單已經舊了的那幾種（staleRevision 這類：另一台剛改過）時，先重新拿一份清單才回來，畫面重畫就是最新的。 */
  async #watchlistCommand(command: WatchlistCommand): Promise<WatchlistResult> {
    const r = await this.#command(command);
    if (!r.ok && r.reason !== undefined && REFETCH_ON.has(r.reason)) await this.#loadWatchlist().catch(() => undefined);
    return r;
  }

  /** 使用者打的代號（畫面上的代號、代碼冒號後面那段或完整的代碼）換成商品代碼。 */
  resolve(text: string): InstrumentId | undefined {
    const t = text.trim();
    if (this.#info.has(t)) return t;
    return this.#bySymbol.get(t.toUpperCase()) ?? this.serverList.found(t);
  }

  /** 同上，手上不認得的先問伺服器（清單留在伺服器的市場）；沒有是 undefined，連不上丟錯。 */
  async #resolveOrAsk(text: string): Promise<InstrumentId | undefined> {
    await this.serverList.lookup([text]);
    return this.resolve(text);
  }

  #command(command: WatchlistCommand): Promise<WatchlistResult> {
    const opId = crypto.randomUUID();
    return new Promise((resolve) => {
      if (!this.#connection.send({ type: 'watchlist.command', opId, command })) { resolve({ ok: false, reason: '沒有連上伺服器' }); return; }
      const timer = setTimeout(() => { this.#pendingOps.delete(opId); resolve({ ok: false, reason: NO_REPLY }); }, 10_000);
      this.#pendingOps.set(opId, (r) => { clearTimeout(timer); resolve(r); });
    });
  }

  // ---- 給面板的（DeviceData）----

  now(): Micros { return this.clock.now(); }
  connection(): ConnectionState { return this.#state; }
  info(id: InstrumentId): InstrumentInfo | undefined { return this.#info.get(id) ?? (this.serverList.runs(id) ? provisionalInfo(id) : undefined); }
  instruments(): readonly InstrumentInfo[] { return this.#instrumentList; }
  /** search() 用的索引：商品清單換了才重建（search.ts）。 */
  #searchIndex: { list: readonly InstrumentInfo[]; index: SearchIndex } | undefined;
  search(query: string, limit?: number): InstrumentInfo[] {
    if (this.#searchIndex?.list !== this.#instrumentList) this.#searchIndex = { list: this.#instrumentList, index: buildIndex(this.#instrumentList) };
    return search(this.#searchIndex.index, query, limit);
  }
  rttMs(): number | null { return this.clock.rttMs(); }

  quote(id: InstrumentId): Quote | undefined {
    const q = this.#quotes.get(id);
    if (!q) return undefined;
    const subscribed = this.#live.has(id);
    // 開 App 先畫的那一份（上次存的）不算即時：畫成灰的，和斷線時一樣
    const now = this.now();
    const realtime = this.#realtime(id, subscribed);
    const outside = this.#days.outsideNow(id, now);
    // 有盤外時段的市場：夜盤一整晚可能沒有幾筆成交，伺服器有即時訂閱的就是活的，不看最後一筆多久了
    const live = !q.cached && isLive(this.#state, { instrument: id, subscribed: subscribed || (outside !== undefined && realtime === true), dataTs: q.dataTs, refreshedAt: this.#refreshedAt, now });
    return toQuote(q, this.info(id), live, subscribed, realtime, outside);
  }

  /** 庫存交給帳務的入口（account.ts）：這裡不留。只能登記一次，模組拿到這個資料中心也搶不走。 */
  takeHoldings(listener: (state: HoldingsState | null) => void): (message: DeviceMessage) => boolean {
    if (this.#onHoldings) throw new Error('庫存已經有人收了');
    this.#onHoldings = listener;
    return (message) => this.#connection.send(message);
  }

  /** 交易分析也一樣：交給帳務的入口，只能登記一次。 */
  takeAnalysis(listener: (message: AnalysisMessage) => void): (message: DeviceMessage) => boolean {
    if (this.#onAnalysis) throw new Error('交易分析已經有人收了');
    this.#onAnalysis = listener;
    return (message) => this.#connection.send(message);
  }

  tradedQuote(id: InstrumentId): HoldingQuote | undefined { const q = this.#quotes.get(id); return q && tradedOf(q, this.info(id)?.priceDecimals ?? 2); }

  book(id: InstrumentId): Book | undefined { return this.#quotes.get(id)?.book; }

  tape(id: InstrumentId): TradeTape {
    const t = this.#tapes.get(id);
    return t ? { trades: t.trades, gaps: t.gaps } : { trades: [], gaps: [] };
  }

  watch(ids: readonly InstrumentId[], fn: (changed: ReadonlySet<InstrumentId>) => void): () => void {
    const entry = { ids: new Set(ids), fn };
    this.#watchers.add(entry);
    return () => this.#watchers.delete(entry);
  }

  /** 有夜盤的市場現在是哪一段盤中（夜盤、日盤）；沒開、其他市場是 undefined。台股休市時頂端的狀態用。 */
  openSession(id: InstrumentId): string | undefined { return this.#days.openSession(id, this.now()); }

  onConnection(fn: (state: ConnectionState) => void): () => void {
    this.#connectionListeners.add(fn);
    return () => this.#connectionListeners.delete(fn);
  }

  onBar(id: InstrumentId, fn: (bar: Bar) => void): () => void {
    let set = this.#barListeners.get(id);
    if (!set) { set = new Set(); this.#barListeners.set(id, set); }
    set.add(fn);
    return () => set.delete(fn);
  }

  onStale(fn: StaleListener): () => void {
    this.#staleListeners.add(fn);
    return () => this.#staleListeners.delete(fn);
  }

  onViewed(fn: (id: InstrumentId) => void): () => void {
    this.#viewedListeners.add(fn);
    return () => this.#viewedListeners.delete(fn);
  }

  onAction(id: InstrumentId, fn: () => void): () => void {
    let set = this.#actionListeners.get(id);
    if (!set) { set = new Set(); this.#actionListeners.set(id, set); }
    set.add(fn);
    return () => set.delete(fn);
  }

  async actions(id: InstrumentId): Promise<readonly CorporateAction[]> {
    return (await this.#loadDaily(id)).memory.actions;
  }

  drawings(): DrawingChannel {
    if (this.#drawingChannel) return this.#drawingChannel;
    const center = this;
    const deviceId = this.#options.deviceId;
    this.#drawingChannel = {
      storageName: deviceId ? drawingDatabaseName(deviceId) : undefined,
      get open() { return center.#connection.open; },
      // 每個模組都拿得到這個入口：只放行畫線的，別的（例如交易分析的查詢與設定）不從這裡送
      send: (message) => message.type === 'drawing.command' && this.#connection.send(message),
      fetchAll: () => api.drawings(),
      fetchDeleted: () => api.deletedDrawings(),
      listen: (events) => {
        this.#drawingListeners.add(events);
        return () => { this.#drawingListeners.delete(events); };
      },
    };
    return this.#drawingChannel;
  }

  indicator(id: string): Promise<IndicatorFunction> { return this.#options.loadIndicator(id); }
  indicators(): readonly IndicatorInfo[] { return this.#options.indicators; }

  #changed(id: InstrumentId): void {
    this.#dirty.add(id);
    this.#schedule();
  }

  #schedule(): void {
    if (this.#frame) return;
    this.#frame = requestAnimationFrame(() => {
      this.#frame = 0;
      if (!this.#dirty.size) return;
      const dirty = new Set(this.#dirty);
      this.#dirty.clear();
      for (const w of this.#watchers) {
        let hit: Set<InstrumentId> | undefined;
        for (const id of dirty) if (w.ids.has(id)) (hit ??= new Set()).add(id);
        if (hit) w.fn(hit);
      }
    });
  }

  // ---- K 線 ----

  async series(id: InstrumentId, interval: ChartInterval, adjusted: boolean, warmup = 0): Promise<SeriesResult> {
    const today = this.#todayOrGuess(id);
    if (isMinute(interval)) {
      const [{ memory, origin }, all] = await Promise.all([this.#loadMinute(id, minuteDays(interval)), this.#loadRolls(id)]);
      const rolls = all && currentRolls(all, today);
      return { bars: buildSeries({ instrument: id, interval, adjusted: false, daily: [], actions: [], rolls, minute: memory.bars, today }), ...(rolls ? { rolls } : {}), origin };
    }
    const { memory, origin } = await this.#loadDaily(id);
    const rolls = memory.rolls && currentRolls(memory.rolls, today);
    const daily = withForming(memory.bars, this.#forming(id, today));
    void this.#options.cache?.touch(id, Date.now()).catch(() => undefined);
    const built = buildSeriesWithWarmup({ instrument: id, interval, adjusted, daily, actions: memory.actions, rolls, minute: [], today }, warmup);
    return { bars: built.bars, ...(warmup > 0 ? { warmup: built.warmup } : {}), ...(rolls ? { rolls } : {}), ...(memory.history ? { history: memory.history } : {}), origin };
  }

  /** 每個月換月的連續合約（期貨近月）的換月價差；其他商品是 undefined、不用問。拿不到就丟出錯誤：不畫沒調平的分 K。 */
  async #loadRolls(id: InstrumentId): Promise<ContinuousRoll[] | undefined> {
    if (!kindRules(parseInstrumentId(id).venue, 'future')?.settlement) return undefined;
    const today = this.#today(id) ?? '';
    const daily = this.#daily.get(id);
    const kept = daily?.tradingDay === today ? daily : this.#rolls.get(id);
    if (kept?.tradingDay === today) return kept.rolls;
    const epoch = this.#epochOf(id);
    const { rolls } = await api.actions(id);
    // 拿的時候換了日、伺服器又補了：不留，下一次再拿
    if (epoch === this.#epochOf(id)) this.#rolls.set(id, { tradingDay: today, rolls });
    return rolls;
  }

  /**
   * 今天的 1 分 K（手機自選股每列的走勢簡圖）：手上有今天的分 K 記憶體就用它，不然只拿今天這一段（不拿前幾天）。
   * 同一檔、同一個交易日同時要的共用一個請求；拿到的放著 💡 60 秒（捲回來不再拿），之後的價格由畫面自己用 quote() 接。
   */
  intraday(id: InstrumentId): Promise<Bar[]> {
    if (this.#days.known(id) === undefined && !this.#dayResolved) return this.#dayReady.then(() => this.intraday(id));
    const today = this.#todayOrGuess(id);
    const onlyToday = (bars: readonly Bar[]) => bars.filter((b) => b.tradingDay === today);
    const memory = this.#minute.get(id);
    if (memory && memory.tradingDay === today) return Promise.resolve(onlyToday(memory.bars));
    const key = `${id}|${today}`;
    const cached = this.#intraday.get(key);
    if (cached && (cached.at === undefined || performance.now() - cached.at < INTRADAY_KEEP_MS)) return cached.promise;
    const entry: { promise: Promise<Bar[]>; at: number | undefined } = { at: undefined, promise: Promise.resolve([]) };
    entry.promise = api.bars(id, '1m', this.#days.minutesFrom(id, today)).then(
      (res) => { entry.at = performance.now(); return onlyToday(res.bars); },
      (error: unknown) => { if (this.#intraday.get(key) === entry) this.#intraday.delete(key); throw error; },
    );
    // 放太多（自選股很長、一直捲）就丟掉最舊的
    if (this.#intraday.size >= INTRADAY_LIMIT) { const oldest = this.#intraday.keys().next().value; if (oldest !== undefined) this.#intraday.delete(oldest); }
    this.#intraday.set(key, entry);
    return entry.promise;
  }

  /** 某個時間所在的那一根（形成中的、或晚到的成交改到的那一根）。日、週、月和 series() 走同一條路（latestPeriodBar）。 */
  barFor(id: InstrumentId, interval: ChartInterval, adjusted: boolean, at: Micros): Bar | undefined {
    const venue = parseInstrumentId(id).venue;
    if (isMinute(interval)) {
      const bars = this.#minute.get(id)?.bars;
      if (!bars) return undefined;
      // 二分找那一桶（1 分 K 是排好的；不每收到一根就整檔掃一次，backlog 技術債 R4-N5、第一批 B1-1-7）。
      const bar = minuteBarAt(bars, interval as MinuteInterval, at, venue);
      // 今天的是最新的月份、不用調；晚到的成交可能改到換月以前的那一根
      const day = this.#today(id) ?? '';
      if (!bar || bar.tradingDay === day) return bar;
      const rolls = (this.#daily.get(id) ?? this.#rolls.get(id))?.rolls;
      return rolls ? levelBar(bar, rollTable(currentRolls(rolls, day))) : bar;
    }
    const today = this.#today(id);
    const memory = this.#daily.get(id);
    if (!today || !memory) return undefined;
    const forming = this.#forming(id, today);
    if (!forming) return undefined;
    return latestPeriodBar({ instrument: id, interval, adjusted, daily: withForming(memory.bars, forming), actions: memory.actions, rolls: memory.rolls && currentRolls(memory.rolls, today), today });
  }

  /**
   * 分 K 的記憶體：手上的夠就直接用；同一檔正在拿的天數夠就等它；不夠的只拿缺的那段（較早的那幾天、或斷線之後的今天），
   * 和手上的、這條連線上推來的併在一起。拿的這段時間裡斷過線、換過日、退訂過的照舊不留（見 #minuteEpoch）。
   */
  #loadMinute(id: InstrumentId, days: number): Promise<{ memory: MinuteMemory; origin: DataOrigin }> {
    const today = this.#today(id) ?? '';
    const fresh = !this.bypassCache;
    const have = this.#minute.get(id);
    if (fresh && have && have.tradingDay === today && have.days >= days) return Promise.resolve({ memory: have, origin: 'memory' });
    const token = this.#minuteToken(id);
    const epoch = this.#epochOf(id);
    const loading = this.#minuteLoading.get(id);
    const reusable = fresh && loading && loading.tradingDay === today && loading.token === token ? loading : undefined;
    if (reusable && reusable.days >= days) return reusable.promise.then(({ memory }) => ({ memory, origin: 'network' as const }));
    const run = async (): Promise<MinuteLoaded> => {
      let base: MinuteMemory | undefined;
      if (fresh) {
        if (have && have.tradingDay === today) base = have;
        // 疊在正在拿的那一份上面時只用它拿到的：它併進去的推播可能是斷線之後才接上的（中間有缺）；推播在下面重新併
        else if (reusable) base = (await reusable.promise.catch(() => undefined))?.fetched;
        else {
          // 斷線、連上之前就在拿的那一份（例如重新整理時圖先拿，連上之後又要一次）：等它拿完，它會放進 #minuteStale，這裡只拿今天的。
          // 💡 最多等 5 秒：那一份卡住（請求沒有逾時）時不讓新的圖一直空白，整份重拿。
          // 改歸屬之前就在拿的（有夜盤的市場）不會放進去，不等它。
          if (loading && loading.tradingDay === today && loading.epoch === epoch) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([loading.promise.catch(() => undefined), new Promise((r) => { timer = setTimeout(r, MINUTE_WAIT_MS); })]);
            clearTimeout(timer);
          }
          base = await this.#refillStale(id, today);
        }
      }
      // 💡 交易日換成日曆天：多抓一些（連假），再由 buildSeries 留最後 N 個交易日。
      const from = this.#days.minutesFrom(id, addDays(today || localParts(this.now(), parseInstrumentId(id).venue).day, -Math.ceil(days * 1.6 + 10)));
      let bars: Bar[];
      if (base && base.from <= from) bars = base.bars.slice();
      else if (base) {
        const res = await api.bars(id, '1m', from, base.from);
        bars = [...res.bars.filter((b) => b.start < base.from), ...base.bars];
      } else bars = (await api.bars(id, '1m', from)).bars;
      const fetched: MinuteMemory = { bars, days: Math.max(days, base?.days ?? 0), tradingDay: today, from: Math.min(from, base?.from ?? from) };
      const memory: MinuteMemory = { ...fetched, bars: bars.slice() };
      // 推來的 1 分 K 比拿到的新（同一根以推來的為準）：手上原本的、與這條連線上推來還沒放進記憶體的都併進去。
      // 手上原本的可能比這次的起點早（不用快取時 base 是空的），起點與天數跟著放寬，之後往前補才不會重複。
      const current = this.#minute.get(id);
      const pushed = this.#minutePushed.get(id) ?? [];
      for (const b of [...(current?.bars ?? []), ...pushed]) if (b.tradingDay <= today) upsertBar(memory.bars, b);
      if (current && current.tradingDay === today) { memory.from = Math.min(memory.from, current.from); memory.days = Math.max(memory.days, current.days); }
      // 拿的這段時間裡斷過線、換過日、退訂過（編號變了），或現在沒有即時訂閱的不留：中間的推播沒收到，記憶體裡的會不完整。
      if (token === this.#minuteToken(id) && this.#wanted(id) && this.#state.device === 'open' && this.#today(id) === today) {
        this.#minute.set(id, memory);
        this.#minutePushed.delete(id);
      } else if (!this.#minute.has(id) && this.#wanted(id) && this.#today(id) === today && epoch === this.#epochOf(id) && fetched.bars.length) {
        // 拿到的到那一刻為止是完整的，缺的只有之後的推播：先放著，下一次要這一檔時只拿今天的（例如重新整理時圖先拿、連上之後又要一次）。
        // 放的是沒併推播的那一份：推來的可能是斷線之後才接上的，中間有缺。
        // 已經放著的那一份比較新（最後一根比較晚）就不蓋掉。
        const kept = this.#minuteStale.get(id);
        if (!kept || (kept.bars.at(-1)?.start ?? 0) <= (fetched.bars.at(-1)?.start ?? 0)) this.#minuteStale.set(id, fetched);
      }
      return { fetched, memory };
    };
    const entry: MinuteLoading = { days: Math.max(days, reusable?.days ?? 0), tradingDay: today, token, epoch, promise: run() };
    if (fresh) {
      this.#minuteLoading.set(id, entry);
      void entry.promise.catch(() => undefined).finally(() => { if (this.#minuteLoading.get(id) === entry) this.#minuteLoading.delete(id); });
    }
    return entry.promise.then(({ memory }) => ({ memory, origin: 'network' as const }));
  }

  /**
   * 斷線時留下的分 K：同一個交易日的，今天整段重拿、換掉手上的，前幾天的留著（第一批第 1 段）。不能只從最後一根往後拿：
   * 手上中間缺的那幾分鐘，伺服器可能在這台裝置斷線的時候才用歷史 K 補好（docs/tasks/gap-backfill.md GB-11）。
   */
  async #refillStale(id: InstrumentId, today: TradingDay): Promise<MinuteMemory | undefined> {
    const stale = this.#minuteStale.get(id);
    if (!stale) return undefined;
    this.#minuteStale.delete(id);
    if (stale.tradingDay !== today) return undefined;
    const previous = stale.bars.findLast((b) => b.tradingDay < today);
    const tail = Math.max(stale.from, previous ? previous.start - MINUTE_TAIL_MARGIN : stale.from);
    const res = await api.bars(id, '1m', tail);
    return { bars: [...stale.bars.filter((b) => b.start < tail), ...res.bars], days: stale.days, tradingDay: today, from: stale.from };
  }

  /** keep：順便存進裝置的快取。沒存的記在 #unsavedDaily，之後點開（keep）時從記憶體存，不重抓。 */
  async #loadDaily(id: InstrumentId, keep = true): Promise<{ memory: DailyMemory; origin: DataOrigin }> {
    const loaded = await this.#fetchDaily(id);
    if (keep) await this.#saveDaily(id);
    return loaded;
  }

  async #saveDaily(id: InstrumentId): Promise<void> {
    const memory = this.#daily.get(id);
    const cache = this.#options.cache;
    if (!this.#unsavedDaily.delete(id) || !memory || !cache) return;
    await cache.put({ instrument: id, bytes: encodeBars(memory.bars), actions: memory.actions, ...(memory.rolls ? { rolls: memory.rolls } : {}), tradingDay: memory.tradingDay, lastUsed: Date.now() }).catch(() => undefined);
    void cache.evict(this.#watchlistIds, Date.now()).catch(() => undefined);
  }

  #fetchDaily(id: InstrumentId): Promise<{ memory: DailyMemory; origin: DataOrigin }> {
    const today = this.#today(id) ?? '';
    const have = this.#daily.get(id);
    if (!this.bypassCache && !this.skipMemory && have && have.tradingDay === today) return Promise.resolve({ memory: have, origin: 'memory' });
    const loading = this.#dailyLoading.get(id);
    if (loading && !this.bypassCache && !this.skipMemory) return loading;
    const epoch = this.#epochOf(id);
    const task = (async () => {
      const cache = this.bypassCache ? undefined : this.#options.cache;
      const stored = await cache?.get(id).catch(() => undefined);
      // 指數的歷史是伺服器收盤後才往前補的（同一個交易日的晚上就有）：存起來的那一份不直接用，每次打開 App 第一次讀時整份重抓（兩檔各兩千多根）。
      // 有夜盤的市場也是：臨時休市在伺服器上改過歸屬時，存起來的可能多一天、少一晚，這台那時沒連著就不知道。
      const own = ownDayMarket(id) !== undefined;
      const whole = this.#info.get(id)?.kind === 'index' || own;
      if (stored && stored.tradingDay === today && !whole) {
        const memory = { bars: stored.bars, actions: stored.actions, rolls: stored.rolls, tradingDay: today };
        this.#daily.set(id, memory);
        return { memory, origin: 'idb' as const };
      }
      // 沒有、或是之前的交易日存的：從最後一根之後補（沒有就抓 10 年；上面說的那兩種整份重抓）。除權息整份重拿（一檔一年幾筆）。
      const base = stored ?? (this.bypassCache ? undefined : have);
      const { fromDay, keep } = dailyFetchPlan(base?.bars, today, whole);
      // 整份重抓的今天存過那一份：💡 10 秒抓不到（連不上、網路半通）就先用它，不存進記憶體（下一次讀再抓一次）。
      // 有夜盤的市場 15:00 就換日，沒連上時打開的常常是前一個交易日存的：也先用，連上再整份重拿（#onOpen）。
      const opens = this.#opens;
      const older = own && stored?.tradingDay !== today;
      const fallback = stored && (stored.tradingDay === today || (older && this.#state.device !== 'open')) ? stored : undefined;
      let fetched;
      try {
        const signal = fallback ? AbortSignal.timeout(10_000) : undefined;
        fetched = await Promise.all([api.bars(id, '1d', localToMicros(parseInstrumentId(id).venue, fromDay), undefined, signal), api.actions(id, signal)]);
      } catch (error) {
        if (!fallback) throw error;
        // 抓的途中連上了：#onOpen 已經過了，自己叫圖再拿一次（那一次再抓不到就不叫）
        if (own && opens === this.#opens) this.#offlineDaily.add(id);
        else if (own) setTimeout(() => { if (!this.#stopped) this.#stale('all', (x) => x === id); }, 0);
        return { memory: { bars: fallback.bars, actions: fallback.actions, rolls: fallback.rolls, tradingDay: today }, origin: 'idb' as const };
      }
      const [res, actions] = fetched;
      const merged = [...keep, ...res.bars];
      const { actions: list, rolls, ...history } = actions;
      const memory = { bars: merged, actions: list, rolls, ...(history.through || history.note ? { history } : {}), tradingDay: today };
      // 拿的時候換了日、或伺服器改過歸屬（有夜盤的市場）：不留，下一次再拿
      if (epoch !== this.#epochOf(id)) return { memory, origin: 'network' as const };
      this.#daily.set(id, memory);
      this.#unsavedDaily.add(id);
      return { memory, origin: 'network' as const };
    })().finally(() => { if (this.#dailyLoading.get(id) === task) this.#dailyLoading.delete(id); });
    this.#dailyLoading.set(id, task);
    return task;
  }

  async #addAction(action: CorporateAction): Promise<void> {
    const memory = this.#daily.get(action.instrument);
    if (memory) {
      memory.actions = [...memory.actions.filter((a) => a.tradingDay !== action.tradingDay), action].sort((a, b) => (a.tradingDay < b.tradingDay ? -1 : 1));
      await this.#options.cache?.putActions(action.instrument, memory.actions).catch(() => undefined);
    }
    for (const fn of this.#actionListeners.get(action.instrument) ?? []) fn();
  }

  stop(): void {
    this.#stopped = true;
    this.#disarmViewed();
    this.#autoGroups.dispose();
    this.#connection.stop();
  }
}
