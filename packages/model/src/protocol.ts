// 裝置與伺服器之間的訊息與 JSON 回應的形狀（docs/tasks/skeleton.md 4a 第 4 點、第 5 段）。伺服器（apps/server/src/net/session.ts）
// 與網頁 App 共用這一份，兩邊的欄位才不會各寫各的。只有型別，沒有程式。
import type { AlertCondition, AlertSide } from './alert.ts';
import type { AnalysisCommand, AnalysisCommandResult, AnalysisQuery, AnalysisReply, AnalysisState } from './analysis.ts';
import type { Bar, Book, CorporateAction, InstrumentId, Micros, Snapshot, SourceStatus, Trade, TradingDay } from './types.ts';
import type { Drawing, DrawingRejectCode } from './drawing/format.ts';
import type { HoldingsState } from './holdings.ts';
import type { ContinuousRoll } from './rolls.ts';
import type { UserSettingChange, UserSettingResult } from './user-settings.ts';

// ---- 自選股（伺服器存在 userdata.sqlite，第 3 段）----

/**
 * 群組的即時設定（自選股第 2 段，docs/tasks/watchlist-editing.md 3.3）：auto 照群組的順序分剩下的名額（預設）、
 * always 排在正在看的群組後面、auto 前面，snapshot 不佔名額（有人在看也一樣，只有 30 分鐘一次的快照）。
 */
export type GroupLive = 'auto' | 'always' | 'snapshot';

export interface WatchlistGroup {
  id: string;
  name: string;
  position: number;
  revision: number;
  /** userdata 第 5 版加的；舊的檔升上來每一組都是 auto。 */
  live: GroupLive;
  items: InstrumentId[];
}

export interface Watchlist {
  format: number;
  /** 群組的增刪、排序每做一次加 1。 */
  groupsRevision: number;
  groups: WatchlistGroup[];
  /**
   * 每一檔的備註（自選股第 4 段，userdata 第 6 版）：跟著股票走，不屬於哪一組；從群組移除也還在。
   * 只放有備註的；舊的伺服器沒有這個欄位（裝置當成沒有備註）。
   */
  notes?: Record<InstrumentId, string>;
}

export type WatchlistCommand =
  | { op: 'add'; groupId: string; instrument: InstrumentId }
  | { op: 'remove'; groupId: string; instrument: InstrumentId }
  | { op: 'reorder'; groupId: string; revision: number; instruments: InstrumentId[] }
  | { op: 'createGroup'; groupId: string; name: string }
  | { op: 'renameGroup'; groupId: string; revision: number; name: string }
  /** revision 是使用者確認刪除時看到的那一版：之後另一台加減過股票、改過名，就擋下來（第一批 3b）。 */
  | { op: 'deleteGroup'; groupId: string; revision: number }
  | { op: 'reorderGroups'; revision: number; groupIds: string[] }
  /** 群組的即時設定（第 2 段）：不帶 revision（只有三個值，後到的為準），不加群組的 revision（不擋另一台的排序、刪除）。 */
  | { op: 'setLive'; groupId: string; live: GroupLive }
  /** 一檔的備註（第 4 段）：空字串是刪掉；同一檔兩台同時改，後到的為準（不帶 revision）。上限與檢查見 watchlist.ts 的 checkNote。 */
  | { op: 'setNote'; instrument: InstrumentId; note: string }
  /**
   * 一次加、移除、搬好幾檔（自選股第 5 段，backlog 第 1、3 段排過來的批次指令）：伺服器每一檔照樣檢查，一個交易做完、推一次變動。
   * 1～500 檔，同一檔寫兩次算一次。addItems：已經在的跳過，加完超過一組的上限就整批不加（tooManyItems）。
   * removeItems：不在的跳過。moveItems：先把每一檔加進 to（已經在的跳過，放不下就整批不做），再從 from 拿掉；
   * from 或 to 不在了（另一台刪掉）就整批不做（unknownGroup），不會兩邊都不見。結果的 items 是真的有變的那幾檔（加進去、拿掉的）。
   */
  | { op: 'addItems'; groupId: string; instruments: InstrumentId[] }
  | { op: 'removeItems'; groupId: string; instruments: InstrumentId[] }
  | { op: 'moveItems'; from: string; to: string; instruments: InstrumentId[] };

export type RejectCode =
  | 'badOpId' | 'badCommand' | 'unknownGroup' | 'groupExists' | 'badInstrument' | 'badName'
  | 'tooManyGroups' | 'tooManyItems' | 'staleRevision' | 'notSameItems'
  /** 備註（第 4 段）：有控制字元或頭尾有空白、超過字數、有備註的股票超過上限。 */
  | 'badNote' | 'noteTooLong' | 'tooManyNotes';

export type CommandResult =
  /** changedNotes：備註改了的那幾檔（第 4 段；只有代碼，備註的字不記進做過的指令）。 */
  /** items：批次指令（addItems、removeItems、moveItems）真的有變的那幾檔，照送來的順序（第 5 段）；其他指令沒有。 */
  | { ok: true; changedGroups: string[]; deletedGroups: string[]; groupsRevision: number; changedNotes?: InstrumentId[]; items?: InstrumentId[] }
  | { ok: false; code: RejectCode };

/** 推給所有連著的裝置的變動：改過的群組整個給、刪掉的給 id、群組的順序整份給。 */
export interface WatchlistChange {
  groupsRevision: number;
  order: string[];
  groups: WatchlistGroup[];
  deleted: string[];
  /** 備註改了的那幾檔（第 4 段）：代碼 → 新的備註，刪掉的是 null。 */
  notes?: Record<InstrumentId, string | null>;
}

// ---- 到價提醒（伺服器存在 userdata.sqlite，第一批第 4 段）----

/** 一條提醒（伺服器與裝置看到的一樣）。value：價格的條件是整數價，漲跌幅的是萬分之一（bp）。 */
export interface Alert {
  id: string;
  instrument: InstrumentId;
  condition: AlertCondition;
  value: number;
  enabled: boolean;
  /** 每個交易日重新啟用（沒勾的觸發一次就停用）。 */
  daily: boolean;
  /** 價格目前在條件的哪一邊。 */
  side: AlertSide;
  /** 今天實際判斷的價位：價格的條件就是 value；漲跌幅的是照今天的參考價換算的，還沒有參考價時沒有這個欄位。 */
  level?: number;
  /** level 是哪一個交易日換算的（漲跌幅的才有）。 */
  levelDay?: TradingDay;
  /** 最後一次觸發的交易日。 */
  lastTriggeredDay?: TradingDay;
  revision: number;
  createdAt: Micros;
  updatedAt: Micros;
}

export type AlertCommand =
  /** ifMet：設定的當下已經到了，使用者看過「現在已經是這個價位，還要設嗎」還是要設。 */
  | { op: 'create'; alertId: string; instrument: InstrumentId; condition: AlertCondition; value: number; daily: boolean; ifMet?: boolean }
  /** 改價位、每天重新啟用或啟用與否；value 或 enabled 有給就照設定時的規則重新定邊。 */
  | { op: 'update'; alertId: string; revision: number; value?: number; daily?: boolean; enabled?: boolean; ifMet?: boolean }
  | { op: 'delete'; alertId: string; revision: number };

export type AlertRejectCode =
  | 'badOpId' | 'badCommand' | 'badInstrument' | 'badValue' | 'unknownAlert' | 'alertExists' | 'staleRevision'
  | 'tooManyAlerts' | 'alreadyMet'
  /** 有提醒的商品已經佔了即時訂閱額度的五成（4b 第 1 點）：新的商品不能再設。 */
  | 'tooManyInstruments';

/** 設定成功時一起回的提示：price 對齊過升降單位、今天碰不到、邊還不知道、等今天的參考價、沒有一台訂了推播（4b 第 5 點）。 */
export type AlertNote = 'aligned' | 'unreachable' | 'unknownSide' | 'waitingReference' | 'waitingOpen' | 'noPushDevice';

export type AlertResult =
  | { ok: true; alert?: Alert; deleted?: string; notes: AlertNote[] }
  /** alreadyMet 時帶著現在的價格（畫面問「還要設嗎」用）。 */
  | { ok: false; code: AlertRejectCode; price?: number };

/** 提醒的紀錄：觸發，或補查時判斷不了、沒補查到（4c）。 */
export type AlertEventKind = 'trigger' | 'unsure' | 'noBackfill';
/** 是否晚到：no 準時、late 晚到（中斷期間碰到、用快照判斷）、unknown 判斷不了。 */
export type AlertLateness = 'no' | 'late' | 'unknown';
export type AlertVia = 'trade' | 'snapshot' | 'backfill';
/** 推播的狀態，以這一則整體算（任何一台送到就是 sent）；none 是不推的紀錄。 */
export type AlertPushState = 'pending' | 'sent' | 'failed' | 'none';

export interface AlertEvent {
  id: number;
  /** 哪一條（沒補查到這種整段的紀錄沒有）。 */
  alertId?: string;
  instrument?: InstrumentId;
  condition?: AlertCondition;
  /** 使用者設的值（價格或萬分之一）：提醒之後被刪掉、改過，紀錄照樣寫得出條件。 */
  value?: number;
  /** 那一刻的價位。 */
  level?: number;
  tradingDay: TradingDay;
  kind: AlertEventKind;
  /** 觸發的那一筆成交的時間與價格；只看得出「中斷期間碰過」的沒有時間。 */
  tradeTs?: Micros;
  price?: number;
  /** 伺服器收到（判斷）的時間。 */
  recvTs: Micros;
  late: AlertLateness;
  via: AlertVia;
  /** 中斷的時段（晚到、判斷不了、沒補查到才有）。 */
  gapFrom?: Micros;
  gapTo?: Micros;
  push: AlertPushState;
  createdAt: Micros;
}

/** GET /api/alerts：全部提醒，加上最近 7 天的紀錄（新的在前）。 */
export interface AlertsResponse {
  tradingDay: TradingDay | null;
  alerts: Alert[];
  events: AlertEvent[];
  /** 拿不到即時訂閱、改用快照判斷的那幾檔（4b 第 1 點；面板標出來）。 */
  snapshotMode: InstrumentId[];
}

/** 推給所有連著的裝置：改過的提醒整條給、刪掉的給 id。 */
export interface AlertChange {
  alerts: Alert[];
  deleted: string[];
}

// ---- 畫的線（伺服器存在 userdata.sqlite 第 7 版，docs/tasks/drawing.md 第 2 段、docs/plans/drawing.md 第 7 節）----

/** 線的格式（核心格式 2.9）在 drawing/format.ts；這裡轉出型別，裝置經 @istock/sdk 拿得到。 */
export type { Drawing, DrawingRejectCode } from './drawing/format.ts';

/**
 * 改線的指令：每個指令帶 opId（同一個收過的不做兩次：成功過的回那條線現在的樣子，被拒絕過的照原本的拒絕回；見 DrawingResult）。
 * - create、update 送整條線（drawing/format.ts 的 checkDrawing 檢查；不認得的欄位原樣存著）；revision、updatedAt 由伺服器重填。
 * - update 不比版本：同一條兩台同時改，後到伺服器的算數；改不同條的互不影響。商品不能改（換商品是刪掉再畫一條）。
 * - delete 先標記刪除，保留 30 天；restore 救回（超過 30 天、或已經清掉的救不回）。
 */
export type DrawingCommand =
  | { op: 'create'; drawing: Drawing }
  | { op: 'update'; drawing: Drawing }
  | { op: 'delete'; id: string }
  | { op: 'restore'; id: string };

/**
 * 拒絕的原因：badDrawing 是線本身不合格式（check 是 checkDrawing 的原因，例如 textTooLong）；
 * tooManyDrawings 是那一檔已經 500 條、tooManyTotal 是全部加起來到上限；internal 是伺服器這邊出錯、沒存成（可以再送）。
 */
export type DrawingCommandReject =
  | 'badOpId' | 'badCommand' | 'badDrawing' | 'unknownDrawing' | 'drawingExists' | 'drawingDeleted' | 'notDeleted'
  | 'tooManyDrawings' | 'tooManyTotal' | 'internal';

export type DrawingResult =
  /**
   * revision 是整份線的版本（每改一次加 1，和 DrawingChange.revision 同一套）；lineRevision 是這條線的版本；deleted 是做完之後這條是不是在刪除區。
   * 同一個 opId 重送時，回的是那條線「現在」的樣子（之後別台改過、刪掉、救回的都算進去，revision 也是現在的）；
   * drawing 是沒刪的那條線現在的內容，刪掉的與已經清掉的沒有（做過的指令只記編號，不記線的內容）。
   */
  | { ok: true; id: string; revision: number; lineRevision: number; deleted: boolean; drawing?: Drawing }
  | { ok: false; code: DrawingCommandReject; check?: DrawingRejectCode };

/** GET /api/drawings：全部沒刪的線與整份的版本；epoch 同跟著人走的設定（從備份還原、重新升級時會換，裝置看到換了就丟掉自己存的）。 */
export interface DrawingsResponse { epoch: string; revision: number; drawings: Drawing[] }

/** GET /api/drawings/deleted：最近 30 天刪掉的線（新刪的在前），「最近刪除的線」用。 */
export interface DeletedDrawingsResponse { drawings: { drawing: Drawing; deletedAt: Micros }[] }

/** 推給所有連著的裝置：改過、救回的線整條給；刪掉的給 id、商品與刪掉之後這條的版本。revision 是這一次改完整份的版本。 */
export interface DrawingChange {
  revision: number;
  drawings: Drawing[];
  deleted: { id: string; instrument: InstrumentId; revision: number }[];
}

// ---- HTTP 的 JSON 回應 ----

/** GET /api/instruments 的一檔：畫面要的名稱與價格的小數位數（不含當日的參考價，參考價在快照裡）。 */
export interface InstrumentInfo {
  instrument: InstrumentId;
  symbol: string;
  name: string;
  kind: string;
  priceDecimals: number;
  tickRule: string;
}

export interface InstrumentsResponse {
  tradingDay: TradingDay | null;
  instruments: InstrumentInfo[];
}

/**
 * GET /api/search：只找清單留在伺服器的市場（美股）。?q= 照打的字找，最好的在前；?codes=SPY,QQQ 是一次問好幾個代號，
 * 只回完全一樣的（貼一串代號用）。還沒查過商品資料的 name 就是代號。
 */
export interface SearchResponse { instruments: InstrumentInfo[] }

/**
 * GET /api/actions：一檔的價格調整。rolls 只有每個月換月的連續合約（期貨近月）才有：每次換月的價差（docs/tasks/taifex-futures.md 第 5 段），
 * 還沒有價差的 spread 是 null；可能有還沒到的那一次（先抓好的），裝置照自己的今天拿掉。
 */
export interface ActionsResponse extends DailyHistory { actions: CorporateAction[]; rolls?: ContinuousRoll[] }

/**
 * 日 K 有另一個歷史來源的市場（美股的 Tiingo）才有。through：到這一天（含）為止的日 K 與價格調整都是那個來源給的；
 * gap：through 的前一個交易日它沒有（那天是別的來源的）；note：還沒有它的、日 K 只有最近幾個月的原因。
 */
export interface DailyHistory { through?: TradingDay; gap?: boolean; note?: DailyNote }

/** noKey 沒設金鑰、badKey 金鑰不對、quota 額度用完（晚點自己補）、notFound 沒有這個代號、failed 連不上或看不懂（晚點自己再試）。 */
export type DailyNote = 'noKey' | 'badKey' | 'quota' | 'notFound' | 'failed';

// ---- WebSocket ----

export type Purpose = 'viewing' | 'recent' | 'preload' | 'watchlist';
export type LiveMode = 'realtime' | 'snapshot' | 'none';
/** 設成一直即時的群組加起來幾檔、比名額多幾檔（watchlist.live）。 */
export interface WatchlistAlways { count: number; over: number }
/**
 * 主要市場以外、自己換日的市場（有夜盤的期貨）現在的交易日。市場規則的 id 是 market；from、to 是這個交易日第一段開盤與最後一段收盤
 * （臨時休市標在伺服器上，裝置自己算的可能不對）。revision 和上次的不一樣（改過 K 棒的歸屬、或伺服器重開過）：交易日一樣也要重拿。
 * history 和上次的不一樣：存著的歷史 K 棒或換月的價差補過了，日 K 與分 K 重拿、報價照用；沒有補過就沒有。
 */
export interface MarketDayInfo { market: string; tradingDay: TradingDay; from: Micros; to: Micros; revision: number; history?: number }
export interface StreamPosition { stream: string; generation: string; seq: number }

/** hello 的 hostSupportEnds：伺服器那台主機的作業系統哪一天（YYYY-MM-DD）停止安全更新，到期前六個月起才帶。 */
export type ServerMessage =
  | { type: 'hello'; protocol: number; tradingDay: TradingDay | null; now: Micros; source: SourceStatus['state'] | null; market: string | null; sourceBlocked?: string; hostSupportEnds?: string; others?: MarketDayInfo[] }
  | { type: 'source'; state: SourceStatus['state'] }
  | { type: 'subscribed'; streams: StreamPosition[] }
  | { type: 'data'; stream: string; generation: string; data: Trade | Book | Bar | Snapshot | SourceStatus }
  | { type: 'reset'; stream: string; generation: string; seq: number }
  | { type: 'snapshot.version'; version: number; refreshedAt: Micros | null }
  /** 伺服器向來源訂閱的狀態：realtime 有即時的成交、snapshot 要了但沒拿到名額（或還在訂）、none 沒有人要（只有快照）。 */
  | { type: 'mode'; instrument: InstrumentId; mode: LiveMode }
  /** 清單留在伺服器的市場：有人要的那一檔查到商品資料了（名稱、小數位數）；沒有的加進手上的清單，有的換掉。舊的裝置不認得、不看。 */
  | { type: 'instrument'; instrument: InstrumentInfo }
  /**
   * 自選股的即時狀態（第 2 段；群組設定用），連上時送一次，之後變了再推：notRealtime 是每一組現在有幾檔不是即時（只要快照的組不列）；
   * always 是設成一直即時的群組加起來幾檔、比名額多幾檔（已經由正在看的個股、到價提醒訂了成交的不算）。
   */
  | { type: 'watchlist.live'; notRealtime: Record<string, number>; always: WatchlistAlways }
  | { type: 'market.state'; state: string }
  /**
   * 有一個市場換日（或重拿清單）了：tradingDay 是主要市場換好的那一天，others 是其他市場的（只跑主要市場時沒有）。主要市場換好才送；
   * 其他市場換日（或臨時休市改了交易日）的當下先送一次，清單、快照與存著的 K 棒好了再送一次。
   */
  | { type: 'tradingDay'; tradingDay: TradingDay; others?: MarketDayInfo[] }
  | { type: 'corporateAction'; action: CorporateAction }
  | { type: 'watchlist.result'; opId: string; result: CommandResult }
  | { type: 'watchlist.change'; change: WatchlistChange }
  | { type: 'alert.result'; opId: string | null; result: AlertResult }
  | { type: 'alert.change'; change: AlertChange }
  | { type: 'alert.event'; event: AlertEvent }
  | { type: 'alert.mode'; snapshotMode: InstrumentId[] }
  | { type: 'setting.result'; opId: string | null; result: UserSettingResult }
  | { type: 'setting.change'; change: UserSettingChange }
  /** 畫的線（docs/tasks/drawing.md 第 2 段）：自己送的指令的結果、任何一台改了推給每一台（改的那一台也收到）。 */
  | { type: 'drawing.result'; opId: string | null; result: DrawingResult }
  | { type: 'drawing.change'; change: DrawingChange }
  /** 庫存（holdings.ts）：連上時送一次，變了再送，整份換掉；null 是清掉畫面。 */
  | { type: 'holdings'; state: HoldingsState | null }
  /** 交易分析（analysis.ts）：連上時送一次，變了再送；null 是沒有帳務或清掉了，裝置連查過的結果一起清掉。 */
  | { type: 'analysis'; state: AnalysisState | null }
  /** 只回給問的那一台；id 是裝置編的那一個。 */
  | { type: 'analysis.reply'; id: number; reply: AnalysisReply }
  | { type: 'analysis.result'; opId: string | null; result: AnalysisCommandResult }
  | { type: 'ping'; t: number }
  | { type: 'pong'; t: number | null; now: Micros }
  | { type: 'error'; code: string; message: string };

export type DeviceMessage =
  /** 按「更新」庫存、取消排著的。 */
  | { type: 'holdings.refresh' | 'holdings.cancel' }
  /** 查交易分析的一份結果；收到過 analysis 才送（舊的伺服器不認得）；revision 是 null 的只有 outdated 時才送，叫它算。 */
  | { type: 'analysis.query'; id: number; revision: string | null; query: AnalysisQuery }
  | { type: 'analysis.command'; opId: string; command: AnalysisCommand }
  | { type: 'subscribe' | 'unsubscribe'; purpose: Purpose; instruments: InstrumentId[] }
  | { type: 'resume'; purpose: Purpose; instruments: InstrumentId[]; streams: StreamPosition[] }
  | { type: 'watchlist.command'; opId: string; command: WatchlistCommand }
  /**
   * 這條連線正在看的自選股群組（第 2 段，整份換掉）：伺服器把它們排在即時名額的第 2 順位。面板關掉、App 切到背景時送空的；
   * 斷線就當成沒在看。不認得的群組 id 略過。
   * instruments（自選股第 5 段）：正在看的自動群組的股票（伺服器不認得自動群組，所以直接給股票），和正在看的群組同一層、排在它們後面；
   * 最多 WATCHLIST_STREAM_LIMIT 檔，舊的伺服器不看這一欄。伺服器只排這條連線用 watchlist 的用途訂了的那幾檔（訂閱變了重新排）。
   */
  | { type: 'watchlist.viewing'; groups: string[]; instruments?: InstrumentId[] }
  | { type: 'alert.command'; opId: string; command: AlertCommand }
  /** 存一筆跟著人走的設定（docs/tasks/ma-lines.md 3.8）；value 是 null 是刪掉。 */
  | { type: 'setting.put'; opId: string; key: string; value: unknown }
  /** 改一條畫的線（docs/tasks/drawing.md 第 2 段）。 */
  | { type: 'drawing.command'; opId: string; command: DrawingCommand }
  /**
   * 手機收到推播的時間（B1-4-10）：service worker 在 push 事件記下的裝置時間（epoch 毫秒），連上時交回。
   * now 是送出這則時的裝置時間、rtt 是最近一次 ping 的來回（毫秒）：伺服器用「收到這則的時間 − (now − at) − rtt/2」換成自己的時鐘。
   */
  | { type: 'alert.received'; now: number; rtt?: number; receipts: { eventId: number; at: number }[] }
  | { type: 'ping' | 'pong'; t: number };
