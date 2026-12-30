// 模組唯一可以引用的介面（D-004 第 8 點、docs/plans/core-formats.md 6.2），第 0 版。
// 模組要用的標準資料型別與純計算（價格、時間、K 棒、二進位）由這裡轉出，模組不直接引用 @istock/model。
// 草案期間（版本 0）可以直接改；定案後改介面要加版本，核心在過渡期同時提供新舊兩版。
import type { IndicatorInfo } from './indicator.ts';
import type { ChartSurface, LayerHost } from './surface.ts';
import type { TodayHost, TodayScale } from './today.ts';
import type { Alert, AlertCommand, AlertEvent, AlertNote, AlertRejectCode, AnalysisCommand, AnalysisCommandResult, AnalysisKind, AnalysisQueries, AnalysisReply, AnalysisState, Bar, Book, ContinuousRoll, CorporateAction, DailyHistory, DeletedDrawingsResponse, DeviceMessage, DrawingChange, DrawingResult, DrawingsResponse, GroupLive, HoldingsState, HoldingTotal, HoldingValue, Instrument, InstrumentDay, InstrumentId, MarketData, MarketPhase, Micros, Position, Snapshot, Trade, TradingDay, Venue } from '@istock/model';

export * from '@istock/model';
// 畫線的格式、交易分鐘軸、基準換算與幾何（@istock/model/drawing）：畫線模組只能引用 @istock/sdk，從這裡拿（畫線第 4 段）。
export * from '@istock/model/drawing';
export * from './alert-text.ts';
export * from './amounts.ts';
export * from './codes.ts';
export * from './day-axis.ts';
export * from './display.ts';
export * from './frame.ts';
export * from './indicator.ts';
export * from './indices.ts';
export * from './late-ask.ts';
export * from './neighbours.ts';
export * from './outside-hours.ts';
export * from './surface.ts';
export * from './today.ts';

export const SDK_VERSION = 0;

// ── 轉接器（伺服器端）────────────────────────────────────────────────

/** 行情時鐘（docs/tasks/skeleton.md〈共同規則〉）：決定交易日、K 棒怎麼切、盤中的階段。 */
export interface MarketClock {
  readonly kind: 'live' | 'session' | 'fast' | 'manual';
  now(): Micros;
}

export type AdapterErrorCode =
  | 'quotaExceeded' // 訂閱超過額度
  | 'rateLimited' // 來源回「超過限制」
  | 'rangeTooLong' // 一次查的範圍太長
  | 'invalidRequest'
  | 'unknownInstrument'
  | 'notSupported'
  | 'disconnected';

export interface AdapterError {
  code: AdapterErrorCode;
  message: string;
  /** 轉接器自己知道多久之後再試就好（例如自己的限速排滿了）：呼叫的人照這個時間再試，不當成來源出錯、不加長退避。 */
  retryAfterMs?: number;
}

/** 轉接器的回應：成功帶值，失敗帶原因；不丟出例外，呼叫的人一定要處理失敗。 */
export type AdapterResult<T> = { ok: true; value: T } | { ok: false; error: AdapterError };

export type LiveKind = 'trade' | 'book';

export interface HistoryBarRequest {
  instrument: InstrumentId;
  interval: string;
  /** 只收日期（照永豐的方式），含頭含尾。 */
  start: TradingDay;
  end: TradingDay;
}

/** 和永豐的用量一樣的欄位（GET /api/v1/auth/usage：連線數、已用、每日上限、剩下多少）。 */
export interface SourceUsage {
  connections: number;
  bytes: number;
  limitBytes: number;
  remainingBytes: number;
}

/**
 * 轉接器（伺服器端）。向來源要東西的方法都是非同步的：真的來源要經過網路（永豐是本機的 shioaji 程式），
 * 模擬行情也照這個形狀，核心才不必分兩種寫法；算得久的（模擬行情的全市場快照）在中間讓出主執行緒（docs/tasks/skeleton.md 第 3 段）。
 */
/** 清單留在伺服器的市場的一檔：代號與交易所（來源的寫法，例如 NYSE；只給轉接器查的時候用）。 */
export interface CatalogEntry { symbol: string; exchange: string }
/** 要查商品資料的一檔；exchange 是 catalog 給的那個，清單還沒問到時沒有。 */
export interface DetailRequest { instrument: InstrumentId; exchange?: string | undefined }
/**
 * details 的回應。days 是來源已經換成今天的；來源的商品資料還沒換、但看得出今天的參考價（前一個交易日的收盤）時放 early：
 * 核心先用，照樣再問，days 有了就換掉。
 */
export interface AdapterDetails { instruments: Instrument[]; days: InstrumentDay[]; early?: InstrumentDay[] }

export interface Adapter {
  readonly source: string;
  /**
   * 模擬的資料（不是真的行情）才寫 true。沒寫的一律當成真的來源：伺服器據此決定沒有 Tailscale 時要不要停、
   * 准不准只放在記憶體的保管處、准不准模擬行情的控制指令。
   */
  readonly simulated?: true;
  /** 只開模擬行情時，伺服器用轉接器自己的時鐘；真的來源沒有這個欄位（伺服器用 live）。 */
  readonly clock?: MarketClock;
  start(): void;
  stop(): void;
  /**
   * 開始推送一檔的即時資料；推送的資料經 AdapterContext.emit 交給核心。超過來源的額度時回 quotaExceeded。
   * 回應之前就開始推、退訂之後又推幾筆都可以：核心只把「訂到了」之後、退訂之前收到的成交合成 K 棒。
   */
  subscribe(instrument: InstrumentId, kind: LiveKind): Promise<AdapterResult<void>>;
  unsubscribe(instrument: InstrumentId, kind: LiveKind): Promise<void>;
  /**
   * 選用：這一檔有哪幾種即時資料（例如指數沒有五檔，只回 ['trade']；D-011）。核心只訂回傳裡有的，不問的種類不佔額度、也不重試。
   * 沒寫、或這一檔還不認得（回 undefined）的，當成成交與五檔都有。要很快（核心每次重分額度都會問每一檔）。
   */
  liveKinds?(instrument: InstrumentId): readonly LiveKind[] | undefined;
  /** 商品清單與當日資料（instrument.list）。 */
  instruments(): Promise<AdapterResult<{ instruments: Instrument[]; days: InstrumentDay[] }>>;
  /**
   * 選用：清單留在伺服器的市場（說明書的 listing 是 search）用這兩個，instruments() 裡不放它們。
   * catalog 是整個市場只有代號與交易所的清單（一個交易日問一次；問不到隔 5～30 分鐘再問），details 是指定的那幾檔的商品資料與當日資料，查不到的那一檔不放。
   */
  catalog?(venue: Venue): Promise<AdapterResult<CatalogEntry[]>>;
  details?(instruments: readonly DetailRequest[]): Promise<AdapterResult<AdapterDetails>>;
  /** 快照：不給代號就是全市場（snapshot.market）。 */
  snapshots(instruments?: readonly InstrumentId[]): Promise<AdapterResult<Snapshot[]>>;
  historyBars(request: HistoryBarRequest): Promise<AdapterResult<Bar[]>>;
  usage(): Promise<AdapterResult<SourceUsage>>;
  /**
   * 選用：核心看出行情停了（盤中訂著的卻一陣子沒資料，兩次快照之間成交量變大、或連續查不到；docs/tasks/stale-feed.md）時呼叫。
   * 轉接器重開串流、重送訂閱；attempt 是這一段第幾次（真的收到資料才從 1 重算），可以照次數加重（例如重啟來源的程式）。
   * 不回結果：核心等到真的收到資料才當成恢復。沒寫的轉接器照樣被標成重連中，只是不會自己重連。
   */
  recover?(request: RecoverRequest): void;
  /**
   * 選用：開盤前查到的參考價整份還是前一天的、來源也連著時（換日那一刻的 shioaji 是這樣，之後會不會自己換 💡 還不知道，
   * docs/tasks/skeleton.md〈平台事實〉），核心請轉接器重新登入，一天成功一次。回 true 是重新登入了（核心照常隔一段時間再查）；
   * 回 false 是這次不做（程式沒在跑、重啟的上限或間隔），核心之後（開盤前）重查還是前一天的會再叫。不該丟錯，丟了核心也只記一筆 log。
   */
  relogin?(): boolean;
}

/** 核心判定行情停了的證據：missed 是快照的成交量變大、串流卻沒送來；unreachable 是連續查不到快照。 */
export interface RecoverRequest {
  attempt: number;
  evidence: 'missed' | 'unreachable';
  /** 停的是主要市場以外的（例如期貨的夜盤）：一天有次數的補救（重啟來源的程序）要替主要市場留著。 */
  secondary?: true;
}

export interface AdapterContext {
  /** 說明書 provides.settings 的值（使用者的設定，沒設的用預設值）。 */
  settings: Readonly<Record<string, unknown>>;
  /** 即時資料（trade、book、sourceStatus）交給核心；核心編流水號、分送。 */
  emit(data: Trade | Book | MarketData): void;
}

export interface AdapterFactory {
  create(context: AdapterContext): Adapter;
}

// ── 運算模組：指標與條件（伺服器與裝置共用同一份程式）───────────────────

/** 一段 K 棒，每個欄位一條 Float64Array；價格已經換成實際價格（小數，草案第 4 節）。 */
export interface SeriesInput {
  start: Float64Array;
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  volume: Float64Array;
}

export type ParamValues = Readonly<Record<string, number | string | boolean>>;

/** 回傳每條輸出一條和輸入一樣長的 Float64Array，還算不出來的前幾根填 NaN。 */
export type IndicatorFunction = (input: SeriesInput, params: ParamValues) => Record<string, Float64Array>;

/** 回傳每根 K 棒一個真假（1 或 0）。 */
export type ConditionFunction = (input: SeriesInput, params: ParamValues) => Uint8Array;

// ── 畫面模組（裝置）────────────────────────────────────────────────
// 主程式給一塊畫面（element）與裝置上的資料中心（data），模組自己畫（D-004 第 3 點）。高頻的資料不經過框架的狀態：
// 面板向資料中心登記「哪幾檔變了就叫我」，資料中心每個畫面（requestAnimationFrame）合併通知一次，面板自己改那幾格。
// 型別不綁 DOM：SDK 也給伺服器用，伺服器的型別檢查沒有 DOM；裝置的面板寫 PanelFactory<HTMLElement>。

/** 商品清單裡的一檔（DeviceData.info）。kind 照標準資料（stock、etf、index…）。 */
export interface InstrumentBasics {
  instrument: InstrumentId;
  symbol: string;
  name: string;
  kind: string;
  priceDecimals: number;
}

/** 有盤外時段的市場（說明書的 extended；美股）的報價多出來的。 */
export interface OutsideHours {
  /** 現在是哪一段盤外（說明書的 title：夜盤、盤前、盤後），都沒開是「休市」；正規盤中、還不知道（剛打開、還沒連上）是空字串。 */
  now: string;
  /** 今天正規盤的最新價：盤中等於 last，盤後停在收盤價；正規盤還沒開是 undefined。 */
  regularLast: number | undefined;
  /** last 是正規盤收盤之後才成交的：那一段的名稱（盤後）。漲跌改和 regularLast 比；不是的話是 undefined，和 referencePrice 比。 */
  after: string | undefined;
}

/** 一檔現在的報價：快照與即時成交合起來的（資料中心算的）。價格是實際價格 × 10^priceDecimals 的整數。 */
export interface Quote {
  instrument: InstrumentId;
  /** 畫面上的主要名稱：商品清單的名稱（美股還沒查到的先是代號）。 */
  name: string;
  priceDecimals: number;
  referencePrice: number | undefined;
  /** 最新價；有盤外時段的市場，盤外的成交也算。 */
  last: number | undefined;
  /** 有盤外時段的市場才有。漲跌用 display.ts 的 quoteChange，不直接拿 last 和 referencePrice 比。 */
  outside?: OutsideHours;
  open: number | undefined;
  high: number | undefined;
  low: number | undefined;
  volume: number | undefined;
  /** 今天的累計成交金額（元）；來源沒給是 undefined。 */
  turnover?: number | undefined;
  /** 大盤指數（加權、櫃買）：量那一格寫成交金額（億），不寫張（大盤指數第 3 段）。 */
  index?: true;
  /** 期貨：量是口，不是股（volumeUnit）。 */
  future?: true;
  /** 資料時間（最後一筆成交，或快照的時間）。 */
  ts: Micros | undefined;
  /** 今天的開高低收量是哪一個交易日的（期貨的夜盤算進下一個交易日，伺服器說的）；還沒有資料是 undefined。 */
  tradingDay?: TradingDay;
  /** 價格來自快照（沒有即時訂閱）：畫面標出是幾點幾分的。 */
  fromSnapshot: boolean;
  /** 最後一次變動是即時推來的成交（逐筆，或伺服器由成交算出來、即時推來的快照），不是開 App、重新連上時重新拿的整份。閃色這類「剛成交」的效果看這個。 */
  streamed: boolean;
  /** 資料是不是活的（docs/tasks/skeleton.md 5a 第 2 點）：false 時價格變灰。 */
  live: boolean;
  /** 試撮。 */
  trial: boolean;
  /** 成交價剛好在漲停（up）或跌停（down）：照參考價與升降單位算（股票才算，其他商品是 undefined）。 */
  limit?: 'up' | 'down';
  /** 今天的漲停價、跌停價（照參考價與升降單位算；股票才有，其他商品沒有這兩個欄位）。 */
  limitUp?: number;
  limitDown?: number;
  /**
   * 這台收不收得到這一檔的即時成交（自選股第 2 段）：true 即時；false 伺服器沒拿到即時名額、沒人要，或這台沒訂它的推播，
   * 價格只有 30 分鐘一次的快照（自選股的列標出來）；undefined 還不知道（剛連上、還沒訂），或沒連上、不在盤中（收盤後、開盤前、
   * 休市日不分名額，不標）。這台裝置自己訂了逐筆的（正在看的個股）一定是 true。
   */
  realtime?: boolean;
  /**
   * 開 App 先畫的、上次存在這台裝置上的那一份（加快打開 App，docs/tasks/fast-open.md）：live 一定是 false；
   * 開高低量可能是前一天的，畫面不拿它畫今天的 K 棒、走勢。伺服器的資料一到就沒有這個欄位。
   */
  cached?: boolean;
}

/** 一段逐筆成交，加上缺口的位置（收到 reset 的地方）。 */
export interface TradeTape {
  trades: readonly Trade[];
  /** trades 裡這些位置的前面有缺口（補不回來）。 */
  gaps: readonly number[];
}

/** 分 K 的週期：1～240 的整數分鐘加 m（1m、2m、15m…；第一版第一批第 1 段）。寫法用 minutesOf()（@istock/model）檢查。 */
export type MinuteInterval = `${number}m`;
export type ChartInterval = MinuteInterval | '1d' | '1w' | '1mo';
/** onStale 的範圍：minute 是分 K（連上之後），all 是全部的週期（換日之後）。 */
export type StaleScope = 'minute' | 'all';
export type StaleListener = (scope: StaleScope, touches: (instrument: InstrumentId) => boolean, clear: boolean) => void;
export type DataOrigin = 'memory' | 'idb' | 'network';

export interface SeriesResult {
  bars: Bar[];
  /** 範圍以前、只給指標暖機的那幾根（要了 warmup 才有；照時間排，接在 bars 前面）。 */
  warmup?: Bar[];
  /**
   * 到今天為止的換月，照日期排（每個月換月的連續合約才有，例如期貨近月）：bars、warmup 已經照它調平（最新的月份是真價），
   * spread 是 null 的那一次沒有價差、沒調。圖上標換月、畫線換算用。
   */
  rolls?: readonly ContinuousRoll[];
  /** 日 K 的歷史來源補到哪裡、為什麼還沒有（美股的日、週、月 K 才有；離線時先用存著的那一份沒有）。 */
  history?: DailyHistory;
  /** 這次的資料從哪裡來（效能紀錄用；資料中心自己記，不從時間猜）。 */
  origin: DataOrigin;
}

export interface ConnectionState {
  /** 裝置和伺服器：connecting、open、closed（closed 時有 retryAt）。 */
  device: 'connecting' | 'open' | 'closed';
  /** 來源：null 是伺服器沒回報。 */
  source: 'connected' | 'reconnecting' | 'down' | null;
  market: string | null;
  /** 伺服器沒有啟動來源的原因（代碼）：重開伺服器之前不會自己好；照常啟動時沒有。 */
  sourceBlocked?: string | undefined;
  /** 伺服器那台主機的作業系統哪一天（YYYY-MM-DD）停止安全更新；快到或過了才有。 */
  hostSupportEnds?: string | undefined;
}

/** 裝置上的資料中心給面板的介面。 */
/** 改一條畫的線的訊息（裝置送給伺服器）。 */
export type DrawingCommandMessage = Extract<DeviceMessage, { type: 'drawing.command' }>;

/** 畫線的通道的事件（主程式在收到時同步叫，open 和連線能送在同一個同步區段裡，中間不隔 await）。 */
export interface DrawingChannelEvents {
  /** 連上了、能送了。 */
  open(): void;
  /** 連線斷了。 */
  close(): void;
  /** 自己送的指令的結果（drawing.result）。 */
  result(opId: string | null, result: DrawingResult): void;
  /** 任何一台改了線（drawing.change）。 */
  change(change: DrawingChange): void;
}

/** 畫線模組和伺服器之間（畫線第 4 段；第 2 段的 store 用）。 */
export interface DrawingChannel {
  /**
   * 線存在裝置上的資料庫名稱（帶這台裝置的配對，開頭是 istock-cache-）：撤銷、過期、換配對時主程式明寫這個名稱刪掉，
   * 不靠瀏覽器列得出資料庫。沒有（還沒配對、測試頁）是 undefined：線只放記憶體。
   */
  readonly storageName: string | undefined;
  /** 現在連著、能送。 */
  readonly open: boolean;
  /** 送出去了回 true（沒連上回 false）。 */
  send(message: DrawingCommandMessage): boolean;
  /** GET /api/drawings。 */
  fetchAll(): Promise<DrawingsResponse>;
  /** GET /api/drawings/deleted。 */
  fetchDeleted(): Promise<DeletedDrawingsResponse>;
  /** 登記事件；回傳取消登記的函式。 */
  listen(events: DrawingChannelEvents): () => void;
}

/**
 * 清單留在伺服器的市場（說明書的 listing 是 search；美股）：裝置手上沒有整份清單，打字時另外問伺服器。
 * 問不到（連不上、太久沒回）都丟錯。打字時用 createLateAsk 停一下再問。
 */
export interface ServerList {
  /** 伺服器現在有跑的這種市場的名稱（說明書的 title，例如「美股」）；空的就不用問。 */
  markets(): readonly string[];
  /** 照打的字找，最好的在前（代號一樣的第一個）；還沒查過商品資料的，名稱就是代號。 */
  search(query: string): Promise<InstrumentBasics[]>;
  /** 一次問好幾個代號（貼一串）：問完之後 WatchlistAccess.resolve 認得查到的那幾檔。手上本來就認得的不問。 */
  lookup(codes: readonly string[]): Promise<void>;
}

export interface DeviceData {
  /** 行情時鐘（用伺服器的 hello、pong 推算）。 */
  now(): Micros;
  quote(instrument: InstrumentId): Quote | undefined;
  /**
   * 商品清單裡的這一檔（種類、代碼、名稱）；清單還沒拿到或沒有這一檔是 undefined。
   * 清單留在伺服器的市場（伺服器現在有跑的）還沒查過的，先給一份暫時的（名稱就是代號），查到之後換掉。
   */
  info(instrument: InstrumentId): InstrumentBasics | undefined;
  /**
   * 打的字比對商品清單（代號開頭、名稱開頭、名稱包含；和外殼的代號搜尋同一套），最多 limit 筆（預設 20）。
   * 在裝置上算，不問伺服器；清單還沒拿到時回空的。
   */
  search(query: string, limit?: number): InstrumentBasics[];
  /** 選用：清單留在伺服器的市場另外問。沒有這個的主程式當成沒有這種市場。 */
  readonly serverList?: ServerList;
  book(instrument: InstrumentId): Book | undefined;
  tape(instrument: InstrumentId): TradeTape;
  /** 這幾檔的報價、五檔、逐筆有變動時（每個畫面最多一次）叫 listener，帶變動的那幾檔。回傳取消登記的函式。 */
  watch(instruments: readonly InstrumentId[], listener: (changed: ReadonlySet<InstrumentId>) => void): () => void;
  /** 連線、來源、市場的狀態變了。 */
  onConnection(listener: (state: ConnectionState) => void): () => void;
  connection(): ConnectionState;
  /**
   * 一個週期的 K 棒（預設範圍；日、週、月可以還原）。分 K 不還原。
   * warmup：另外要範圍以前的幾根（只給指標暖機、不畫；docs/tasks/ma-lines.md 3.5），放在結果的 warmup。日、週、月才有，最多到手上有的；分 K 不給。
   */
  series(instrument: InstrumentId, interval: ChartInterval, adjusted: boolean, warmup?: number): Promise<SeriesResult>;
  /**
   * 今天的 1 分 K（每列的走勢簡圖用）：只拿今天、不拿前幾天；同一檔同時要的共用一個請求。
   * 沒有即時訂閱的那幾檔不會再推 1 分 K 過來，之後的價格看 quote() 自己接上。拿不到時丟錯。
   */
  intraday(instrument: InstrumentId): Promise<Bar[]>;
  /** 有一根變了（1 分 K 的推播、今天形成中的日 K）：listener 收到那一根 1 分 K 或日 K，用 barFor 換成圖上的週期。 */
  onBar(instrument: InstrumentId, listener: (bar: Bar) => void): () => void;
  /** 某個時間（1 分 K 或日 K 的 start）所在的那一根，換成這個週期；還原的週、月照樣乘因子（事件在這一週、這個月的中間時）。 */
  barFor(instrument: InstrumentId, interval: ChartInterval, adjusted: boolean, at: Micros): Bar | undefined;
  /**
   * 已經拿到的 K 線可能少了一段：連上之後（分 K）、換日之後（全部）。開著的那種圖重新拿一次。
   * 每個市場各自換日：touches 說這一檔有沒有受影響，沒有的不用重拿。clear 是手上的已經是別天的（換日就開盤的市場）：
   * 先清掉再拿，新的一天還沒有成交時也不留前一天的。
   */
  onStale(listener: StaleListener): () => void;
  /** 有新的除權息事件（還原的圖要重畫）。 */
  onAction(instrument: InstrumentId, listener: () => void): () => void;
  /**
   * 這一檔的價格調整事件（除權息，核心格式 2.10），照日期排：畫線把線換到還原或原始的圖上用（畫線第 4 段）。
   * 和日 K 一起拿（已經拿過的不再問伺服器）；拿不到時丟錯。有新的事件時 onAction 會通知，再叫一次這個拿新的。
   */
  actions(instrument: InstrumentId): Promise<readonly CorporateAction[]>;
  /** 畫線模組和伺服器之間的通道（畫線第 4 段）：送指令、拿全部的線、收推播與連線的開關。 */
  drawings(): DrawingChannel;
  /**
   * 使用者看過一檔（自選股第 5 段「最近看過」）：連動群組選了它、停留 💡 2 秒以上（方向鍵一路掃過去的不算）。
   * 同一檔一直選著只算一次；換走再換回來又算一次。回傳取消登記的函式。
   */
  onViewed(listener: (instrument: InstrumentId) => void): () => void;
  /** 運算模組（照說明書的 activation 載入）。 */
  indicator(id: string): Promise<IndicatorFunction>;
  /** 這台裝置上能用的指標（照模組說明書，模組的順序）。 */
  indicators(): readonly IndicatorInfo[];
}

/** 自選股（群組與每一檔）。revision 是那個群組的版本（加減股票、排序、改名各加 1），改名、排序、刪除時照畫面看到的那一版帶回去。 */
export interface WatchlistGroupView {
  id: string; name: string; revision: number;
  /** 即時設定（自選股第 2 段）：自動、一直即時、只要快照。 */
  live: GroupLive;
  /** 畫面上看得到的（等著移除、還藏著的不列）。 */
  items: readonly InstrumentId[];
  /** 等著移除（10 秒內可以復原）、畫面上藏起來的那幾檔：伺服器上還在，一組最多 500 檔要連這幾檔一起算。 */
  removing?: readonly InstrumentId[];
  /**
   * 自動群組（自選股第 5 段）：提供它的模組的 id；一般群組沒有這一欄。自動群組唯讀、跟著來源更新（不能加減、排序、改名、刪除），
   * 只在 autoGroups() 裡，不在 groups() 裡；revision 一律是 0。
   */
  auto?: string;
  /** 自動群組：選到這一組時，清單那一塊改由提供它的模組的這個面板畫（PanelContext.mountGroup）。 */
  panel?: string;
  /** 自動群組：裡面有哪幾檔不給別的模組看（例如庫存），items 一律是空的；不寫檔數與漲跌的摘要，也不能複製。 */
  private?: true;
}

/**
 * 一個自選股面板告訴主程式它現在看哪個群組（自選股第 2 段）：主程式只訂正在看的群組的股票，並告訴伺服器，伺服器照這個分即時名額。
 * 面板換組時 show、關掉時 dispose。面板被藏起來（手機切到個股頁、電腦切到設定頁）時 setVisible(false)：
 * 伺服器不再把這一組算成正在看，但照樣訂著（切回來馬上有資料）。
 */
export interface WatchlistViewer {
  show(groupId: string | undefined): void;
  setVisible(visible: boolean): void;
  dispose(): void;
}

/** 自選股指令的結果：reason 是伺服器的拒絕代碼（staleRevision、tooManyItems⋯）、duplicate，或寫給人看的原因。 */
export interface WatchlistResult {
  ok: boolean;
  reason?: string;
  /** 批次指令（addItems、removeItems 送出後、moveTo）真的有變的那幾檔（自選股第 5 段）：已經在的、已經不在的不列。 */
  items?: readonly InstrumentId[];
}

/** 刪除群組、移除股票要等 10 秒才送（第一批 3b；自選股第 1 段）：這段時間藏起來，undo() 復原。 */
export interface PendingRemoval {
  /** 還沒送出去才復原得了；回傳有沒有復原。 */
  undo(): boolean;
  /** 不等 10 秒，現在就送（面板關掉時）。 */
  sendNow(): void;
  /** sent 是指令有沒有送出去；按了復原的 reason 是 undone。 */
  readonly outcome: Promise<WatchlistResult & { sent: boolean }>;
}
/** 刪除群組（第一批 3b）。 */
export type GroupDeletion = PendingRemoval;

export interface WatchlistAccess {
  /** 群組（等著刪除的不列）。 */
  groups(): readonly WatchlistGroupView[];
  /** 群組的增刪、排序的版本（排序群組時帶回去）。 */
  groupsRevision(): number;
  onChange(listener: () => void): () => void;
  /** 目前看的群組：最後一個自選股面板切到的（代號搜尋「加進自選股」的預設）；沒切過或那個群組不在了，是第一個群組。 */
  current(): string | undefined;
  /** 自選股面板切到哪個群組時告訴主程式（可以是自動群組：current() 照樣回它，要加股票的地方自己看是不是自動群組）。 */
  setCurrent(groupId: string): void;
  /**
   * 自動群組（自選股第 5 段）：模組照說明書 provides.groups 提供的群組，照模組的順序，排在一般群組後面。
   * 唯讀（auto 是提供它的模組）；內容由那個模組更新，變了叫 onChange。add、remove 這些指令對自動群組一律不送。
   */
  autoGroups(): readonly WatchlistGroupView[];
  /** 每個自選股面板一個（自選股第 2 段）：面板換組、關掉時告訴主程式。 */
  viewer(): WatchlistViewer;
  /** 群組的即時設定（自選股第 2 段）：存在伺服器，兩台同步。 */
  setLive(groupId: string, live: GroupLive): Promise<WatchlistResult>;
  /**
   * 設成一直即時的群組加起來幾檔、比即時名額多幾檔（伺服器算的：已經由正在看的個股、到價提醒訂了成交的不多算）；
   * 還沒連上是 undefined。變了不叫 onChange（要的時候再讀）。
   */
  alwaysOver(): { count: number; over: number } | undefined;
  /** 這一組現在有幾檔不是即時（伺服器算的）；不在盤中、沒連上、只要快照的組是 undefined。變了不叫 onChange。 */
  notRealtime(groupId: string): number | undefined;
  /**
   * 自選股面板畫面上現在的順序（排序中時是排過的）：手機個股頁的換檔列照這個換上一檔、下一檔。
   * 面板沒報過、或報的不是目前的群組時，是目前群組存的順序。目前是 private 的群組（例如庫存）時一律是空的。
   */
  shownOrder(): readonly InstrumentId[];
  /** 自選股面板把畫面上的順序告訴主程式（只改換檔的順序，不改群組存的順序、不叫 onChange）。 */
  setShownOrder(groupId: string, ids: readonly InstrumentId[]): void;
  /** 加一檔到群組；沒有群組時先建一個。裝置不認得的代號，會先問伺服器有沒有（DeviceData.serverList）。回傳伺服器的結果（ok 或原因；已經在那個群組裡是 duplicate，不送出）。 */
  add(groupId: string | undefined, symbolOrId: string): Promise<WatchlistResult>;
  remove(groupId: string, instrument: InstrumentId): Promise<WatchlistResult>;
  /**
   * 從群組移除好幾檔（自選股第 1 段第 3 點）：那幾檔先藏起來（groups() 不列），10 秒後、離開那一頁或切到背景時才送。
   * 送出去以前又 add() 同一檔，那一檔就不移除了。結果是 ok，或第一個沒移除成的原因（沒移除的那幾檔又出現）。
   * 時間到時一個批次指令送出（自選股第 5 段）：伺服器一次做完。
   * moveTo（移到）：伺服器在同一步加進 moveTo 這個群組（已經在的不重複加）、再從這個群組移除；目標放不下、兩組有一組不在了就整批不做。
   * 目標群組正等著刪除時不送，原因是 targetDeleted。前一批還在送、這一批排在後面還沒開始時，undo() 照樣復原得了。
   */
  removeItems(groupId: string, instruments: readonly InstrumentId[], options?: { moveTo?: string }): PendingRemoval;
  /** 使用者打的代號（或完整的代碼）換成商品代碼；不認得是 undefined。 */
  resolve(text: string): InstrumentId | undefined;
  /** 以下幾個被拒絕成 staleRevision（另一台裝置剛改過）時，主程式先重新拿一份清單才回傳：畫面重畫就是最新的。 */
  createGroup(name: string): Promise<WatchlistResult & { groupId?: string }>;
  renameGroup(groupId: string, revision: number, name: string): Promise<WatchlistResult>;
  reorder(groupId: string, revision: number, instruments: readonly InstrumentId[]): Promise<WatchlistResult>;
  reorderGroups(revision: number, groupIds: readonly string[]): Promise<WatchlistResult>;
  /** 確認刪除之後呼叫：群組先藏起來，10 秒後、離開那一頁或切到背景時才送。 */
  deleteGroup(groupId: string, revision: number): GroupDeletion;
  /** 一檔的備註（自選股第 4 段）：跟著股票走，在哪一組、個股頁都是同一句；沒有是 undefined。兩台同步，變了叫 onChange。 */
  note(instrument: InstrumentId): string | undefined;
  /**
   * 寫一檔的備註：先整理（換行換成空白、頭尾的空白拿掉），整理完是空的就是刪掉。存在伺服器，兩台同步；成功時清單的變動推回來才叫 onChange。
   * 超過 100 個字（NOTE_LIMITS）不送，reason 是 noteTooLong；伺服器擋下的 reason 是它的代碼（badNote、tooManyNotes）。
   */
  setNote(instrument: InstrumentId, text: string): Promise<WatchlistResult>;
  /**
   * 這一組的即時設定正送往伺服器、還沒回覆時是送出去的值，否則 undefined（自選股第 2 段留下的技術債，第 4 段合併時做）。
   * 同一台一組一次一筆：等的期間再叫 setLive 不送、回 reason 是 pending；開始等與等完都叫 onChange（兩個面板、刪除再復原的列都看得到）。
   */
  livePending(groupId: string): GroupLive | undefined;
  /** 這一台最後一次改這一組的即時設定沒改成（哪一個面板按的都算）；之後改成了就是 false。變了叫 onChange（和 livePending 同時）。 */
  liveFailed(groupId: string): boolean;
  /**
   * 一次加好幾檔（自選股第 5 段的批次指令：貼一串代號、複製到、複製成一般群組）：一個指令送出，伺服器一次做完、推一次變動。
   * 照順序接在後面；已經在的跳過；加完超過一組的上限就一檔都不加（tooManyItems）。結果的 items 是真的加進去的那幾檔。
   * groupId 是 undefined：還沒有群組，先建一個「自選股」。自動群組一律不送（autoGroup）。
   * 剛移除、還在等 10 秒（還沒開始送）的那幾檔：從那一批拿掉、不移除了（和 add 一樣），照樣一起送。
   */
  addItems(groupId: string | undefined, instruments: readonly InstrumentId[]): Promise<WatchlistResult & { groupId?: string }>;
}

/**
 * 到價提醒的指令結果（第一批 4d）：ok 時帶伺服器回的提示（對齊過升降單位、今天碰不到、沒有一台開了通知⋯）；
 * 失敗時 code 是伺服器的拒絕代碼，或 offline（沒連上）、noReply（10 秒沒回）。alreadyMet 帶現在的價格。
 */
export type AlertCommandResult =
  | { ok: true; alert?: Alert; notes: readonly AlertNote[] }
  | { ok: false; code: AlertRejectCode | 'offline' | 'noReply'; price?: number };

/** 到價提醒（第一批 4d）：設定存在伺服器，判斷與推播都在伺服器；裝置只看、只送指令。 */
export interface AlertAccess {
  /** 全部提醒（伺服器的順序：建立的先後）。 */
  list(): readonly Alert[];
  /** 最近 7 天的紀錄，新的在前。 */
  events(): readonly AlertEvent[];
  /** 拿不到即時、改用快照判斷的那幾檔（面板標出來）。 */
  snapshotMode(): ReadonlySet<InstrumentId>;
  /** 這一檔的市場現在的交易日（「今天觸發過的」用；有夜盤的市場前一晚就換日）；不給商品是主要市場的。 */
  tradingDay(instrument?: InstrumentId): TradingDay | undefined;
  /** 清單拿到了沒有：還在拿（loading）、拿到了（ready）、拿不到（failed，連上之後會再拿）。 */
  state(): 'loading' | 'ready' | 'failed';
  /** 清單、紀錄、快照模式或 state 變了。 */
  onChange(listener: () => void): () => void;
  /**
   * 送一個指令：op_id 由主程式產生；create 的 alertId 留空字串時主程式補上。
   * 回 noReply 之後再送一模一樣的指令，用同一個 op_id 重送（伺服器照第一次的結果回，不會重複）。
   */
  command(command: AlertCommand): Promise<AlertCommandResult>;
  /**
   * 打開設提醒的視窗（主程式畫的，報價、自選股、提醒面板共用）：給 alertId 是改那一條。
   * 給 price（新設的才看）是價位先填好（對齊升降單位；比現價高是「漲到」、低是「跌到」），例如手機 K 線點右軸的價格。
   */
  openEditor(instrument: InstrumentId, alertId?: string, price?: number): void;
  /** 這台裝置有沒有訂了推播（沒訂時面板提示）：不支援、沒訂都是 false；undefined 是主程式還沒接上。 */
  pushEnabled(): Promise<boolean | undefined>;
  /** 還沒看過的紀錄（比最後看過的新的觸發、判斷不了、沒補查到；存在這台裝置上）。 */
  unseen(): readonly AlertEvent[];
  /** 手上的紀錄都算看過了（提醒的清單打開時叫；變了會通知 onChange）。 */
  markSeen(): void;
}

/** 效能紀錄的掛勾（docs/tasks/skeleton.md 5c 第 1 點）：面板在寫進畫面的那一刻回報。 */
export interface PerfHooks {
  /** 開始一次切換（K 線圖換週期時；換股票由主程式的 select 開始）。 */
  begin(instrument: InstrumentId, input: SwitchInput): void;
  /** 報價面板把這一檔的價格寫進畫面了（在 requestAnimationFrame 回呼裡呼叫；at 是那個回呼開始時的 performance.now()）。 */
  priceWritten(instrument: InstrumentId, dataTs: Micros | undefined, at: number): void;
  /** K 線圖呼叫 setData 了（預設範圍的全部 K 棒）。 */
  chartSet(instrument: InstrumentId, interval: ChartInterval, adjusted: boolean, origin: DataOrigin): void;
}

/** 使用者的輸入（效能紀錄用）：觸發切換的事件的時間與種類。 */
export interface SwitchInput { timeStamp: number; kind: 'key' | 'pointer' | 'auto'; repeat: boolean }

/** 一列庫存與它現在的損益（@istock/model 的 holdings.ts；價格一跳就重算）。 */
export interface HoldingRow { position: Position; value: HoldingValue }
/** 庫存現在的樣子。accounts 是空的：還沒有資料。 */
export interface AccountView extends Omit<HoldingsState, 'positions'> {
  rows: readonly HoldingRow[];
  /** 合計：只加算得出來的、同一種幣別的；沒有庫存是 undefined。 */
  total?: HoldingTotal;
}
/**
 * 帳務（docs/tasks/accounting.md 第 3 段）：說明書的 permissions 寫了 account.read 的模組才有，沒寫的是 undefined。
 * 內容只能放在記憶體與畫面：不寫進 log、裝置的儲存、設定。畫面上的股數、均價與金額要能一鍵遮住。
 */
export interface AccountAccess {
  /** null：這台伺服器沒有帳務。 */
  view(): AccountView | null;
  /** 有新的、清掉了、價格變了（每個畫面最多一次）、「更新」的狀態變了。回傳取消登記的函式。 */
  onChange(listener: () => void): () => void;
  /** 按「更新」：請伺服器現在去查一次。結果與不能按的原因在 view() 的 refresh。 */
  refresh(): void;
  /** 收集正在跑、還排著的時候取消。 */
  cancelRefresh(): void;
  /** 金額現在要不要遮住（外殼的眼睛圖示，整台裝置一個開關）。模組只能看，不能打開。股數、均價、市值、損益金額一律用 amounts.ts 的 amountText 寫成字。 */
  readonly privacy: PrivacyAccess;
  /** 交易分析（docs/tasks/trade-analysis.md 3.10）。 */
  readonly analysis: AnalysisAccess;
}
/** 伺服器算好的交易分析；規矩和庫存一樣，查到的結果也只能放在記憶體。 */
export interface AnalysisAccess {
  /** null：這台伺服器沒有帳務、還沒有這個功能，或還沒連上過。斷線時留著上次的。 */
  state(): AnalysisState | null;
  /** 算好新的一份、正在算、清掉了。回傳取消登記的函式。revision 換了，手上的結果就是舊的：重查，段的 id 也不能再用。
   * 上次沒查成的，每次通知都再查一次：斷線再接回來，revision 可能一樣。 */
  onChange(listener: () => void): () => void;
  /** 照現在這一份查；斷線、還沒算好、這台伺服器沒有這個功能時馬上回，最多等 1 分鐘。 */
  query<K extends AnalysisKind>(kind: K, ask: AnalysisQueries[K]['ask']): Promise<AnalysisReply<K>>;
  /** 存標記、實收的股利、手續費折扣。伺服器可能要排隊，會等很久；斷線時不留著等，回 disconnected。數字不能是 NaN、無限大（回 badCommand）。 */
  command(command: AnalysisCommand): Promise<AnalysisCommandResult>;
}
/** 隱私模式（docs/tasks/accounting.md 第 3 段 3b 第 4 點）。 */
export interface PrivacyAccess {
  masked(): boolean;
  /** 遮上、打開時叫，馬上叫（不等下一個畫面：App 進背景之後不會再畫）；裡面要馬上重寫畫面上的金額。 */
  onChange(listener: () => void): () => void;
}

export interface PanelContext<Element = object> {
  readonly element: Element;
  readonly phase: () => MarketPhase | undefined;
  readonly data: DeviceData;
  readonly watchlist: WatchlistAccess;
  readonly alerts: AlertAccess;
  readonly perf: PerfHooks;
  /** 跟著人走的設定（每台裝置都一樣；只碰得到這個模組自己的；docs/tasks/ma-lines.md 3.8）。 */
  readonly settings: SettingsAccess;
  /** 帳務；說明書沒寫 account.read 的模組沒有。 */
  readonly account?: AccountAccess;
  /** 這個面板在哪個連動群組（null 是不連動）。 */
  readonly link: string | null;
  /** 掛在哪一種版面：phone 是手機的一次一頁（docs/plans/ui-design.md〈手機版〉），desktop 是電腦與 iPad 的多面板。 */
  readonly layout: 'phone' | 'desktop';
  /** 這個面板在版面裡的名稱：存這個面板自己的設定用（例如 K 線圖的週期）；版面存起來再打開還是同一個。 */
  readonly key: string;
  /** 讓同一個連動群組的面板都換成這一檔（自選股用）。 */
  select(instrument: InstrumentId, input: SwitchInput): void;
  /** 先抓那一檔的 K 線、用「預先載入」的用途訂閱（滑鼠停住或方向鍵移到那一列 100 毫秒後）。 */
  preload(instrument: InstrumentId): void;
  /**
   * 在這塊畫面（element）放別的模組提供給這個位置的小元件（自選股第 3 段，例如自選股的 ☆）：照說明書的 provides.widgets，
   * 每個一塊、照模組的順序。面板只留位置、換股票時叫回傳的 setInstrument，不認得小元件的規則；關掉面板前叫 dispose。
   */
  widgets(slot: WidgetSlot, element: Element): WidgetHost;
  /**
   * 這個面板疊在分頁裡時的分頁標籤（電腦版的版面才有；手機的一次一頁沒有，是 undefined）：
   * 面板可以在標籤旁寫一個短的數字（例如還沒看過的提醒數），並知道自己這一頁現在看不看得到。
   */
  readonly tab?: PanelTab;
  /**
   * 版面的位置接口（電腦版的版面才有；手機的一次一頁沒有，是 undefined）：面板換成另一種形狀時（例如自選股從直式換成橫式），
   * 請版面換到放得下那一種形狀的排法。面板不認得版面怎麼排（docs/tasks/desktop-layout.md 第 3 段第 3 點）。
   */
  readonly place?: PanelPlace;
  /**
   * 打開外殼的代號搜尋（選了切到那一檔、也可以按 ＋ 加進自選股）。手機自選股頁群組列的放大鏡與編輯時的「搜尋…加入」用
   * （docs/plans/ui-design.md〈手機版（談定的樣子）〉自選股頁）；外殼沒有搜尋時是 undefined。
   */
  readonly search?: () => void;
  /**
   * 固定看哪一檔（電腦版的版面才有；手機是 undefined）：面板可以不跟著連動群組換、固定看一檔（電腦版第 5 段，第二張 K 線點股名換股）。
   * 存在版面裡這個面板的參數，每台裝置各記；版面不認得面板為什麼要固定。
   */
  readonly fixed?: PanelFixed;
  /**
   * 把這張圖的圖面交給別的模組畫（畫線第 3 段；說明書的 provides.layers）：K 線圖建好圖面後叫一次，主程式照說明書載入每個圖層提供者，
   * 每個拿到這個圖面。面板不認得圖層的內容，關掉時叫回傳的 dispose。主程式沒有這個能力時是 undefined。
   */
  readonly layers?: (surface: ChartSurface<Element>) => LayerHost;
  /**
   * 今天那一塊（電腦版第 6 段，today.ts）：K 線圖把今天的 K 棒右邊讓出來的位置交給版面，版面把今日走勢接上去。
   * 版面沒有這個能力時（手機的一次一頁）是 undefined。
   */
  readonly today?: TodayHost<Element>;
  /**
   * 這個面板接在 K 線今天的 K 棒右邊時的共用座標（電腦版第 6 段）：照它畫，不畫自己的價格軸。單獨放著時是 undefined。
   * 接上、拖離時面板都重新建立，所以一個面板從頭到尾有或沒有，不會中途變。
   */
  readonly scale?: TodayScale;
  /**
   * 版面把自選股收起來時（iPad 收起左欄，電腦版第 7 段），要這個面板自己在標題列換檔（K 線圖的 ‹ 股名▾ ›）。
   * 不會收的版面、手機是 undefined。
   */
  readonly switcher?: PanelSwitcher;
  /**
   * 自選股讓出清單那一塊（element），主程式把這一組自己的面板（WatchlistGroupView.panel）放進去；自選股不認得是誰、畫什麼。
   * 換到別的群組、關掉面板前叫 dispose。這一組沒有自己的面板、或不在了，是 undefined。
   * corner 是手機群組列最右邊讓出來的那一格（自動群組沒有東西可以編輯）：主程式要放東西時放這裡（例如遮住金額的眼睛）。
   */
  mountGroup?(groupId: string, element: Element, corner?: Element): { dispose(): void } | undefined;
}

/** 版面告訴面板現在要不要自己換檔（PanelContext.switcher）。面板不認得版面為什麼收、收了哪一塊。 */
export interface PanelSwitcher {
  /** 現在要自己換檔嗎（自選股收著）。 */
  active(): boolean;
  /** 收起、打開時叫；回傳的函式取消。 */
  onChange(listener: () => void): () => void;
  /**
   * 現在這一檔換得了上一檔、下一檔嗎：在清單裡、清單有兩檔以上才行，不行是 undefined。順序是自選股清單畫面上的，頭尾接起來。
   * 不讓別的模組知道內容的群組（private）只說換得了，不說第幾檔、共幾檔。
   */
  position(current: InstrumentId | undefined): { index?: number; total?: number } | undefined;
  /** 換到下一檔（1）或上一檔（-1）；是哪一檔由主程式照按下去那一刻的清單決定。 */
  step(current: InstrumentId | undefined, by: 1 | -1, input: SwitchInput): void;
}

/**
 * 版面給面板的「固定看哪一檔」（PanelContext.fixed）。固定時這個面板不跟著連動群組換，主程式照樣訂這一檔的行情（算正在看的）；
 * 改回跟著群組時，主程式把它換成群組現在選的那一檔。換了之後主程式叫面板的 setInstrument（和連動群組換股一樣）。
 */
export interface PanelFixed {
  /** 固定看的那一檔；跟著連動群組時是 undefined。 */
  current(): InstrumentId | undefined;
  /** 固定看這一檔；undefined 改回跟著連動群組。input 是使用者的那一下（效能紀錄用）。 */
  set(instrument: InstrumentId | undefined, input?: SwitchInput): void;
}

/** 面板的形狀：tall 是直長的一塊（電腦版放在左欄），wide 是橫寬的一塊（放在 K 線下面）。 */
export type PanelShape = 'tall' | 'wide';

/**
 * 版面給面板的位置接口（PanelContext.place）。版面每一種形狀各有一套排法、各自記住在編輯版面裡改過的樣子；
 * 換形狀就換到那一套（沒改過的用預設），換回來時原本那一套照舊。
 */
export interface PanelPlace {
  /**
   * 換到放得下這個形狀的排法；已經是就不動。版面在這一輪事件做完之後才換（換的時候面板會重新建立）。
   * 同一輪有好幾個要求時最後一個算數。面板每次建立都會說一次自己的形狀，所以同一個版面裡的面板要說同一種
   * （自選股的排列整台裝置一份，一定一樣）；要讓兩塊各要各的，先定好不一樣時聽誰的，不然會互相換來換去。
   */
  shape(shape: PanelShape): void;
  /** 現在的排法是哪一種形狀（還沒換過的是 tall）。 */
  current(): PanelShape;
  /**
   * 暫時把這一塊加寬到 width 像素（已經夠寬就不動）；不給 width 是還原成原本的寬。加寬時版面不存檔，
   * 還原了才存（例如自選股編輯時群組管理放得下一行，完成後還原）。版面沒有這個能力時是 undefined。
   */
  widen?(width?: number): void;
  /**
   * 這一種排法給這個面板比較寬的一塊（iPad 直放時 K 線下面的左半，電腦版第 7 段）：面板可以多放幾欄，多放什麼是面板自己的設定。
   * 換排法時面板會重新建立，所以一個面板從頭到尾不變；沒有寫是照平常的寬度。
   */
  readonly roomy?: boolean;
}

/** 面板的分頁標籤（PanelContext.tab）：版面畫標籤，面板只給內容。 */
export interface PanelTab {
  /** 標籤旁的短字（例如 3）；空字串拿掉。 */
  setBadge(text: string): void;
  /** 這一頁現在看得到嗎（疊在分頁裡、沒選到的看不到）。 */
  visible(): boolean;
  /** 看得到、看不到變了的時候叫；回傳的函式取消。 */
  onVisibility(listener: (visible: boolean) => void): () => void;
  /**
   * 這一頁的顯示選項（電腦版第 4 段）：這一頁是那一組選中的分頁時，版面在標籤列右邊畫「⋯」，點了列出這幾個勾選項目；
   * 空陣列拿掉「⋯」。勾選變了版面叫那一項的 onChange，面板改好後自己再叫一次 setMenu（版面只畫、不記值）。
   */
  setMenu(items: readonly PanelMenuItem[]): void;
}

/** 標籤列「⋯」裡的一個勾選項目（PanelTab.setMenu）。 */
export interface PanelMenuItem {
  /** 這一項的代號（同一個面板裡不重複；測試與無障礙用）。 */
  readonly id: string;
  readonly label: string;
  readonly checked: boolean;
  onChange(checked: boolean): void;
}

/**
 * 面板上留給小元件的位置：instrumentActions 是個股的標題列（報價面板的名稱旁邊、手機個股頁的鈴鐺旁邊）；
 * instrumentNoteAction 是備註的按鈕（手機在標題列；電腦 K 線在漲跌幅的後面）；
 * instrumentNote 是個股的標題下面一整行（自選股第 4 段的備註）；instrumentHolding 是這一檔持有多少（帳務第 3 段：手機在漲跌的右邊、電腦 K 線在備註那一行）；topBar 是外殼的頂端一行（大盤指數第 2 段，不跟著哪一檔換，外殼不叫 setInstrument）。
 * 和 @istock/model/manifest 的 WIDGET_SLOTS 一樣。
 */
export type WidgetSlot = 'instrumentActions' | 'instrumentNoteAction' | 'instrumentNote' | 'instrumentHolding' | 'topBar';

/** 面板放好的那幾個小元件。 */
export interface WidgetHost {
  setInstrument(instrument: InstrumentId): void;
  dispose(): void;
}

/** 主程式給小元件的：一塊畫面與裝置上的資料（和面板一樣，只是沒有連動群組與面板自己的設定）。 */
export interface WidgetContext<Element = object> {
  readonly element: Element;
  readonly data: DeviceData;
  readonly watchlist: WatchlistAccess;
  readonly alerts: AlertAccess;
  /** 帳務；說明書沒寫 account.read 的模組沒有。 */
  readonly account?: AccountAccess;
  readonly layout: 'phone' | 'desktop';
  /** 打開這一檔的個股頁（連動群組 A；手機換到個股頁）。只有外殼的位置（topBar）給，面板裡的小元件是 undefined。 */
  readonly open?: (instrument: InstrumentId, input: SwitchInput) => void;
  /**
   * 一直收這一檔的即時成交（不跟著連動群組換，例如頂端的加權）；回傳的函式放掉。同一檔叫好幾次要放掉同樣次數才退訂。
   * 只有外殼的位置（topBar）給。
   */
  readonly keepLive?: (instrument: InstrumentId) => () => void;
}

/** 一個小元件：跟著放它的面板換股票、關掉。 */
export interface Widget {
  setInstrument(instrument: InstrumentId): void;
  dispose(): void;
}

export type WidgetFactory<Element = object> = (context: WidgetContext<Element>) => Widget;

/**
 * 自動群組的提供者（自選股第 5 段）：模組在說明書寫 provides.groups 與載入時機 group:<id>，主程式開 App 時就建好（不等面板打開），
 * 一直跑到 App 關掉。內容由提供者自己決定、自己更新；自選股模組只顯示，不認得來源。
 */
export interface GroupContext {
  readonly data: DeviceData;
  /** 這個模組自己的跟著人走的設定（例如最近看過的清單存在這裡，每台裝置都一樣）。 */
  readonly settings: SettingsAccess;
  /** 帳務；說明書沒寫 account.read 的模組沒有。 */
  readonly account?: AccountAccess;
  /** 換成這幾檔（整份換掉，照要顯示的順序）。重複的只留第一個；最多 500 檔（一個群組的上限），多的不列。 */
  setItems(items: readonly InstrumentId[]): void;
  /** 這一組現在要不要出現在自選股裡（預設要）：例如沒有帳務資料的伺服器不出現「庫存」。 */
  setShown(shown: boolean): void;
}

/** 一個自動群組的提供者。 */
export interface GroupProvider {
  dispose(): void;
}

export type GroupProviderFactory = (context: GroupContext) => GroupProvider;

export interface Panel {
  /** 換成這一檔（連動群組切換時呼叫）。 */
  setInstrument(instrument: InstrumentId): void;
  /**
   * 選用：外殼請面板做一件事（例如手機底部快捷列的「自選股 ▾」請自選股面板打開群組清單）。
   * 認得、做了回 true；不認得的回 false 或不寫這個方法。
   */
  command?(name: string): boolean;
  /** 關掉：放掉訂閱與畫面。 */
  dispose(): void;
}

export type PanelFactory<Element = object> = (context: PanelContext<Element>) => Panel;

/** 主程式給一整頁的（說明書的 provides.pages；網址 #/page/<id>）。離開那一頁就關掉，看盤那一頁一直留著。 */
export interface PageContext<Element = object> {
  readonly element: Element;
  readonly data: DeviceData;
  /** 跟著人走的設定（只碰得到這個模組自己的）；帳務的內容不能放進來。 */
  readonly settings: SettingsAccess;
  /** 帳務；說明書沒寫 account.read 的模組沒有。 */
  readonly account?: AccountAccess;
  readonly layout: 'phone' | 'desktop';
  /** 回看盤，看這一檔（連動群組 A）。 */
  readonly open: (instrument: InstrumentId, input: SwitchInput) => void;
}
export interface Page { dispose(): void }
export type PageFactory<Element = object> = (context: PageContext<Element>) => Page;

/**
 * 跟著人走的設定：存在伺服器上，同一台伺服器配對的每台裝置都一樣，改了推給其他連著的裝置。名稱是 1～64 個英數字、. _ -；
 * 值要能寫成 JSON、不超過 16 KB。沒連上時改的先生效，連上再送；兩台同時改同一筆，後到伺服器的算數。
 */
export interface SettingsAccess {
  get(name: string): unknown;
  /** undefined 是刪掉。 */
  set(name: string, value: unknown): void;
  /** 這一筆變了（自己改的、別台改的、連上之後拿到的）。回傳取消登記的函式。 */
  onChange(name: string, listener: () => void): () => void;
  /**
   * 第一次拿到伺服器上的整份之後 resolve（自選股第 5 段）。提供自動群組的模組的設定不存在裝置上，這之前讀到的是空的，
   * 拿空的去改再存會蓋掉伺服器上的（獨立查核第 3 輪 2）。沒有這個方法的主程式當成已經拿到了。
   */
  loaded?(): Promise<void>;
}
