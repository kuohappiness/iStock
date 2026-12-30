// 到價提醒（docs/tasks/first-release-batch1.md 第 4 段 4a）：條件、定邊與觸發在這裡判斷，設定與紀錄存在 userdata.sqlite（userdata-db.ts）。
// - 正本：記憶體裡的這一份（每份伺服器最多 💡 200 條）。邊、價位、補查的基準只在變的時候寫進資料庫（不是每筆成交）；
//   寫入經過同一個背景執行緒、照送出的順序做，所以後改的不會被先改的蓋掉。
// - 指令（新增、修改、刪除）一個一個做：帶 op_id，收過的照原本的結果回；用 revision 擋舊的改動。設定時照當下的價格定邊：
//   有今天的成交價用它，還沒成交用參考價，都沒有是「不知道」（第一筆成交只定邊）。設定的當下已經到了，要裝置帶 ifMet 才設
//   （畫面先問「現在已經是這個價位，還要設嗎」），設了也要先離開再回來才響。
// - 判斷在收到成交的那一刻做（onTrade）：每檔的提醒照價位排好，只看上一筆到這一筆之間的價位（二分找），不每筆掃全部；
//   設定或換日後的第一筆看那一檔全部。剛好相等算到；試撮、零股、盤後定價不算。
// - 觸發：在同一個交易裡寫紀錄（推播待送）、把一次性的停用、記下最後觸發的交易日，寫好才送推播。伺服器在寫好之後、送出之前
//   停掉的，重開時 💡 5 分鐘內的補送（同一個 tag），更早的改成「沒送到」。
// - 換日（onDay）：漲跌幅的照今天的參考價換算成新的價位、照當時的價格重新定邊；每天重新啟用的照參考價重新定邊；
//   補查的基準換成新的交易日、還沒有高低。重開時已經是今天定過的不再定（邊照存起來的）。
// - 4b：有啟用的提醒的那幾檔由伺服器自己訂成交（onInstruments → 訂閱的「提醒」用途），不同商品最多佔額度的 💡 五成。
//   拿不到即時訂閱的（tick 看 market.mode）：只在盤中、來源連著的時候計時，💡 60 秒還沒有就推一則「改用快照」、面板標出來，
//   接回即時再推一則；同一檔一天最多推 💡 2 次。用快照的那幾檔每次快照用當天最高、最低價判斷（onSnapshots，4c 的比法）。
// - 推播：觸發後 💡 5 分鐘內送不出去的照 push.ts 重送；各段的時間（成交、收到、判斷完、交給推播服務、推播服務回應、手機收到）
//   只放記憶體（B1-4-10，最近 💡 100 則）。
// - 4c 斷線與補查（trackOutage）：盤中來源斷線、電腦睡著又醒來（兩次 tick 隔太久）、伺服器重開，都算一段中斷。
//   斷了 💡 30 秒還沒接回推「行情中斷，提醒暫停」（一天最多 💡 6 段，之後只記不推）；接回時每台各看一次：「中斷」送到了的推「恢復」，
//   還沒送到的取消它的重送、改送合成的一則「行情曾中斷 X 分鐘」。同一段共用一個 tag。
//   接回後補查（recheckOutage）：還沒到的那幾檔查一次快照（💡 10 秒沒回、查詢停掉就記「沒補查到」、推一則），用當天最高、最低價
//   和斷線那一刻記下的比（重開的用 4a 存的基準），比法和快照判斷同一套（checkSnapshot），觸發的標「晚到」與中斷的時段。
//   接回之後每一檔的第一筆成交觸發的也標晚到（價格是在中斷期間越過的，還是那一筆才越過，看不出來）。
// - 有盤外時段的市場（美股，docs/tasks/us-stocks.md 第 1 段）：價位照最新價判斷，盤外也響；漲跌幅、破當日低／過當日高的基準整個
//   交易日都一樣（參考價、正規盤的高低），盤外的成交不拿來定當天的高低。上面的「中斷」只看正規盤，盤外漏掉的另外用歷史 1 分 K 補判
//   （alert-hours.ts）。
// - log 只寫提醒的 id、商品代碼與原因，不寫價位與成交價（docs/tasks/skeleton.md〈共同規則〉）。
import {
  alertTag, alignPrice, CHANGE_BP_MAX, CHANGE_BP_MIN, changeLevel, countsForAlert, describeCondition, extremeLevel, formatPrice, isAlertCondition, isChangeCondition,
  isDailyLevelCondition, isDayExtremeCondition, isUpCondition, microsToDisplayText, parseInstrumentId, reached, step, tickRule, unreachableToday,
} from '@istock/model';
import type {
  Alert, AlertChange, AlertCommand, AlertEvent, AlertNote, AlertResult, Instrument, InstrumentDay, InstrumentId, Micros, Snapshot, Trade, TradingDay, Venue,
} from '@istock/model';
import type { Storage } from '../storage/storage.ts';
import type { AlertRecord } from '../storage/userdata-db.ts';
import { ALERT_LIMITS, isValidId, isValidInstrument } from '../storage/userdata-db.ts';
import type { Logger } from './log.ts';
import { createHoursWatch } from './alert-hours.ts';
import type { ExtendedHours } from './alert-hours.ts';
import { realTimers } from './scheduler.ts';
import type { Timers } from './scheduler.ts';

/** 💡 重開時多久以內的「待送」補送；觸發後送不出去的也重送到這麼久（系統時鐘，微秒）。 */
export const RESEND_WITHIN_MICROS = 5 * 60 * 1_000_000;
/** 💡 拿不到即時訂閱多久（只算盤中、來源連著的時間）推「改用快照」。 */
export const SNAPSHOT_NOTICE_MICROS = 60 * 1_000_000;
/** 💡 同一檔一天最多推幾次「改用快照」。 */
export const SNAPSHOT_NOTICES_PER_DAY = 2;
/** 💡 不同商品的提醒最多佔即時訂閱額度的幾成。 */
export const ALERT_QUOTA_SHARE = 0.5;
/** 💡 行情斷了多久還沒接回，推「行情中斷，提醒暫停」（4c 第 1 點）。 */
export const OUTAGE_NOTICE_MICROS = 30 * 1_000_000;
/** 💡 一天最多推幾段中斷（第 7 段起只記不推；推過「中斷」的那段一定推「恢復」）。 */
export const OUTAGE_NOTICES_PER_DAY = 6;
/** 💡 補查的快照多久沒回算沒補查到（毫秒）。 */
export const BACKFILL_TIMEOUT_MS = 10_000;
/** 💡 一天最多補查幾次（來源斷斷連連時不一直查快照；超過的記成沒補查到）。排著還沒開始的併成一次。 */
export const BACKFILLS_PER_DAY = 20;
/** 💡 「沒補查到」一天最多推幾則（之後的只記）。 */
export const BACKFILL_NOTICES_PER_DAY = 6;
/** 💡 兩次 tick 隔了這麼久，當成電腦睡著過（核心可以改）。 */
export const SLEEP_GAP_MICROS = 10 * 1_000_000;
/** 💡 醒來之後等來源回報狀態多久才算接回、才推「中斷」：睡醒時來源常常還寫著連著，過幾秒才發現斷了。 */
export const WAKE_SETTLE_MICROS = 10 * 1_000_000;
/** 中斷的時段留最近幾段（量測用）。 */
const OUTAGES_KEPT = 50;
/** 💡 接回之後最多等多久那個市場的清單（清單查不到時 30 秒起重查、每次加倍）；還沒好就照查，查不到的寫「沒補查到」。 */
const READY_WAIT_MICROS = 10 * 60_000_000;
const DAY_MICROS = 24 * 60 * 60_000_000;
/** 💡 各段時間留最近幾則。 */
const TIMINGS_KEPT = 100;
/** 💡 即時訂閱斷了多久以上，才用快照補比那一段（剛設好、訂閱還在等回應的那一瞬間不算）。 */
export const GAP_CHECK_MICROS = 1_000_000;
/** 看模式的間隔（tick 每 50 毫秒一次，不用每次都看）。 */
const MODE_CHECK_MICROS = 1_000_000;
/** 觸發紀錄寫不進去時最多試幾次、每次多等多久（毫秒）。 */
const RECORD_TRIES = 3;
const RECORD_RETRY_MS = 200;
/** 成交時間最多比收到的時間晚多少還算正常（微秒）。 */
const FUTURE_SLACK_MICROS = 60 * 1_000_000;
/** App 打開時拿最近幾天的紀錄。 */
const EVENTS_DAYS = 7;
const EVENTS_LIMIT = 200;
/** 價格的上限（整數價）：比這個大的一定是打錯。 */
const MAX_PRICE = 1_000_000_000;

export interface AlertEnvelope {
  opId: string;
  deviceId: string;
  command: AlertCommand;
}

/** 提醒要用到的行情：今天的交易日、商品資料、當天的參考價與漲跌停、快照（今天的成交價與高低）。 */
export interface AlertMarket {
  /** 這一檔的市場今天的交易日；沒給是主要市場的（行情中斷、一天幾則這些照主要市場）。 */
  tradingDay(id?: InstrumentId): TradingDay | undefined;
  instrument(id: InstrumentId): Instrument | undefined;
  instrumentDay(id: InstrumentId): InstrumentDay | undefined;
  snapshot(id: InstrumentId): Snapshot | undefined;
  /** 那一檔現在是即時訂閱還是快照（沒人要是 undefined；4b）。沒有就不看模式。 */
  mode?(id: InstrumentId): 'realtime' | 'snapshot' | undefined;
  /** 這一檔的市場現在是盤中而且來源連著（「改用快照」只在這時計時）。 */
  watching?(id: InstrumentId): boolean;
  /** 主要市場今天的盤（4c）。和 connected 都有才看中斷。 */
  phase?(): AlertPhase;
  /** 行情來源連著（4c）；每個市場共用一個來源。 */
  connected?(): boolean;
  /** 主要市場：since 之後還開著的第一段是什麼時候開的（系統時鐘）。睡著的那段從這之前開始的，從開盤算（4c）。 */
  openAt?(since: Micros): Micros | undefined;
  /** 主要市場以外、在跑的市場：各看各的交易日與時段。 */
  others?: readonly AlertSessions[];
  /** 這一檔的市場有沒有在跑（沒寫就是都有）。關掉的市場留著的提醒收不到行情，不算漏看，不補查、不通知。 */
  runs?(instrument: InstrumentId): boolean;
  /** 這一筆成交是不是盤外的（照來源標的與那個市場的行事曆）；沒有盤外時段的市場都不是。 */
  outside?(trade: Trade): boolean;
}

/** 今天的盤：還沒開盤、盤中（開盤到收盤，不含盤後定價）、段與段中間（夜盤收了、日盤還沒開）、收盤後；不是交易日是 undefined。 */
export type AlertPhase = 'pre' | 'open' | 'break' | 'post' | undefined;

/** 一個市場的盤（4c 看中斷用）。 */
export interface AlertSessions {
  /** 市場規則的 id。 */
  id: string;
  owns(id: InstrumentId): boolean;
  tradingDay(): TradingDay | undefined;
  phase(): AlertPhase;
  openAt(since: Micros): Micros | undefined;
  /** 換日換好、清單也有了：補查要等到這時候，不然查不到那幾檔、那一次就白費了。沒給就不用等。 */
  ready?(): boolean;
  /** 有盤外時段的市場（美股）才有：盤外漏掉的用歷史 1 分 K 補判。 */
  extended?: ExtendedHours;
}

/** 推播的內容（還沒加密）：標題是代號與名稱，內文是條件與觸發的價格、時間；tag 讓重送合成一則。 */
export interface AlertPayload {
  /** alert：一條提醒的紀錄；notice：狀態通知（改用快照、恢復即時、行情中斷與恢復、沒補查到）。 */
  kind: 'alert' | 'notice';
  title: string;
  body: string;
  tag: string;
  instrument?: InstrumentId;
  /** 點了打開的網址（那一檔的個股頁）。 */
  url: string;
  /** 紀錄的編號：手機收到時記下時間、交回伺服器（B1-4-10）。 */
  eventId?: number;
}

/** 一台裝置的結果：交給推播服務、推播服務回應的時間（系統時鐘，微秒）。 */
export interface DeliveryDevice {
  deviceId: string;
  sent: boolean;
  /** 伺服器關閉時放棄的。 */
  aborted?: boolean;
  handedAt?: Micros;
  respondedAt?: Micros;
}

/** 送出的結果：任何一台送到就是 sent。 */
export interface AlertDelivery {
  sent: boolean;
  /** 有一台是伺服器關閉時放棄的、沒有一台送到：紀錄留在「待送」，重開時補送。 */
  aborted?: boolean;
  devices: DeliveryDevice[];
}

/** 送給哪幾台（沒給：每一台訂了推播的）；key 讓之後取消得掉（4c 第 1 點）。 */
export interface NoticeTarget {
  only?: readonly string[];
  except?: readonly string[];
  key?: string;
}

/** 送出一則推播給每一台訂了推播的裝置；retryUntil 之前送不出去的重送（系統時鐘，微秒）。 */
export type AlertNotifier = (payload: AlertPayload, retryUntil: Micros, onDevice?: (device: DeliveryDevice) => void, target?: NoticeTarget) => Promise<AlertDelivery>;
/** 取消帶這個 key 的、還沒送出去的與等著重送的（正在送的那一次擋不住）。 */
export type AlertCancel = (key: string) => void;

/** 補查的結果：有今天的資料、併進快照的那幾檔與查的時間，和來源有回的那幾檔（含不是今天的：今天還沒成交）。 */
export interface BackfillAnswer {
  fresh: ReadonlyMap<InstrumentId, Micros>;
  answered: ReadonlySet<InstrumentId>;
}

/** 一段中斷（4c；只放記憶體，量測用）。時間是系統時鐘（微秒）。 */
export interface AlertOutage {
  tradingDay: TradingDay;
  /** 哪個市場的（市場規則的 id）；主要市場的不寫。 */
  market?: string;
  /** 那一天的第幾段。 */
  index: number;
  /** 斷掉的那一刻（睡著的是睡著前最後一次看、最早算到今天開盤）；伺服器重開的是重開的那一刻（停著的那段看不出從什麼時候開始）。 */
  from: Micros;
  to?: Micros;
  restart: boolean;
  /** 電腦睡著過。 */
  slept: boolean;
  /** none：只記不推（太短、盤後、一天第 7 段起）；notice：推了「中斷」（接回時推「恢復」或合成的一則）；merged：只推了「曾中斷」。 */
  pushed: 'none' | 'notice' | 'merged';
  /** 補查：done 查到了、missed 沒補查到、skipped 不用查（沒有還沒到的、換日了）。 */
  backfill?: 'done' | 'missed' | 'skipped';
}

/** 一則提醒各段的時間（B1-4-10；只放記憶體）：成交、伺服器收到、判斷完、每台的交給推播服務、推播服務回應、手機收到。 */
export interface AlertTiming {
  eventId: number;
  alertId: string;
  instrument: InstrumentId;
  tradeTs?: Micros;
  recvTs: Micros;
  judgedAt: Micros;
  devices: { deviceId: string; handedAt?: Micros; respondedAt?: Micros; receivedAt?: Micros }[];
}

export interface AlertServiceOptions {
  storage: Pick<Storage, 'loadAlerts' | 'alertOp' | 'commitAlert' | 'saveAlertState' | 'recordAlertEvent' | 'setAlertEventPush' | 'alertEvents' | 'pendingAlertEvents'>
    & Partial<Pick<Storage, 'pushSubscriptions'>>;
  market: AlertMarket;
  systemNow: () => Micros;
  /** 即時訂閱的額度（說明書與使用者的設定）：不同商品的提醒最多佔五成。沒有就不限。 */
  quota?: () => number;
  /** 有啟用的提醒的那幾檔變了（核心照它訂成交）。 */
  onInstruments?: (instruments: InstrumentId[]) => void;
  /**
   * 補查用（4c 第 2 點）：查這幾檔的快照、併進快照之後回傳有回來的那幾檔與查的時間；查不到（查詢停掉、預算不夠、失敗）回 undefined。
   * 沒有就不補查（記成沒補查到）。
   */
  backfill?: (instruments: InstrumentId[]) => Promise<BackfillAnswer | undefined>;
  /** 補查最多等多久（毫秒；預設 10 秒）。測試的時鐘一步走好幾秒、不等真的查詢時放大。 */
  backfillTimeoutMs?: number;
  timers?: Timers | undefined;
  /** 通知裡的時間照這個市場的當地時間寫。 */
  venue?: Venue;
  /** 兩次 tick 隔多久當成睡著過（測試的時鐘一步走很多秒時放大）。 */
  sleepGapMicros?: number;
  log?: Logger | undefined;
}

export interface AlertService {
  /** 從資料庫讀進來（啟動時，換日之後）。 */
  load(): Promise<void>;
  /** 接上送推播的那一邊，補送重開前「待送」的（5 分鐘內）、更早的改成「沒送到」。cancel 讓「中斷」還沒送到的取消得掉（4c）。 */
  start(notifier: AlertNotifier, cancel?: AlertCancel): Promise<void>;
  list(): Alert[];
  /** 最近 7 天的紀錄（新的在前）。 */
  events(): Promise<AlertEvent[]>;
  apply(envelope: AlertEnvelope): Promise<AlertResult>;
  /** 收到一筆成交（匯流排收到的那一刻，快照更新之後）。 */
  onTrade(trade: Trade): void;
  /** 換日、或當天的商品資料與參考價載入之後。 */
  onDay(day: TradingDay, owns?: (id: InstrumentId) => boolean): void;
  /** 同一個交易日改了日期（臨時休市標在夜盤開始之後）：邊、基準與今天觸發過沒有都不動，不重新定邊、不會再響一次。 */
  reassignDay(from: TradingDay, to: TradingDay, owns?: (id: InstrumentId) => boolean): void;
  /** 這幾檔今天的參考價換了（先用昨天的收盤、來源後來給的不一樣：分割那天）：漲跌幅的照新的重新換算、定邊；今天響過的不動。 */
  onReferences(instruments: ReadonlySet<InstrumentId>): void;
  /** 提醒改了（指令、觸發時停用）：推給連著的裝置。 */
  onChange(listener: (change: AlertChange) => void): () => void;
  /** 多了一筆紀錄。 */
  onEvent(listener: (event: AlertEvent) => void): () => void;
  /** 有啟用的提醒的那幾檔（4b 訂閱用）。 */
  instruments(): InstrumentId[];
  /** 核心的 tick：看行情有沒有中斷（4c 第 1 點）、哪幾檔拿不到即時訂閱（4b 第 1 點）。 */
  tick(): void;
  /** 快照更新了：用快照的那幾檔照當天最高、最低價判斷（4b 第 2 點）。fresh 是這一份有回來的那幾檔與查的時間（沒給：全部、現在）。 */
  onSnapshots(fresh?: ReadonlyMap<InstrumentId, Micros>): void;
  /** 核心的訂閱模式變了（記下即時訂閱斷掉的時段）。 */
  onLiveMode(instrument: InstrumentId, mode: 'realtime' | 'snapshot' | undefined): void;
  /** 改用快照判斷的那幾檔（面板標出來）。 */
  snapshotMode(): InstrumentId[];
  onMode(listener: (snapshotMode: InstrumentId[]) => void): () => void;
  /** 手機收到推播的時間（已經換成伺服器的系統時鐘）。 */
  received(deviceId: string, eventId: number, at: Micros): void;
  /** 最近幾則的各段時間（舊的在前）。 */
  timings(): AlertTiming[];
  /** 最近幾段中斷（舊的在前；還沒接回的那段沒有 to）。 */
  outages(): AlertOutage[];
  /** 等寫入與推播都做完（測試用）。 */
  idle(): Promise<void>;
}

/** 送給裝置的那一份：拿掉只有伺服器用的欄位。 */
export function alertView(record: AlertRecord): Alert {
  const { lastUnsureDay: _u, baseDay: _d, baseHigh: _h, baseLow: _l, ...view } = record;
  return view;
}

const clone = (record: AlertRecord): AlertRecord => ({ ...record });

const isRevision = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

export function createAlertService(options: AlertServiceOptions): AlertService {
  const { storage, market, systemNow, log } = options;
  const alerts = new Map<string, AlertRecord>();
  /** 每一檔啟用、有價位的提醒，照價位排好（二分找用）。 */
  const index = new Map<InstrumentId, AlertRecord[]>();
  /** 破當日低／過當日高還沒有今天的價位（今天還沒成交）的：那一檔今天第一筆成交（或快照）來了再定價位。 */
  const opening = new Map<InstrumentId, AlertRecord[]>();
  /** 破當日低／過當日高定價位的那一刻（成交時間或設定的系統時間）：比它早的晚到成交不觸發（它算在定價位的最高最低之前）。 */
  const levelAt = new Map<string, Micros>();
  /** 有在盯的提醒：有價位的，或破當日低／過當日高在等今天第一筆的。 */
  const watchingAny = () => index.size > 0 || opening.size > 0 || refreshing.size > 0;
  /** 這個市場有沒有在盯的提醒。 */
  const watchingIn = (t: OutageTrack) => (tracks.length === 1 ? watchingAny()
    : [...index.keys(), ...opening.keys()].some((id) => trackOf(id) === t)
      || [...refreshing.keys()].some((id) => { const record = alerts.get(id); return !!record && trackOf(record.instrument) === t; })
      || [...alerts.values()].some((record) => waitsReference(record, t)));
  /**
   * 漲跌幅的、換日之後今天的參考價還沒到：不知道價位，斷著的那段比不了。只看別的市場的（台股 08:00 換日，開盤前參考價就到了；
   * 期貨換日就開盤，可能要等一陣子）。
   */
  const waitsReference = (record: AlertRecord, t: OutageTrack) => t !== mainTrack && record.enabled && isChangeCondition(record.condition)
    && trackOf(record.instrument) === t && record.levelDay !== t.tradingDay() && record.lastTriggeredDay !== t.tradingDay();
  /**
   * 破當日低／過當日高正在查新的快照對價位的（提醒的 id → 哪一次查詢、查詢期間那一檔算數的成交裡最低、最高的那一筆）：
   * 查回來（或逾時）之前不放進索引、不判斷，成交只記最低最高，查回來再一起判斷（refreshExtreme）。
   */
  const refreshing = new Map<string, { token: number; low?: Trade; high?: Trade }>();
  let refreshSeq = 0;
  /** 每一檔上一筆判斷過的成交價：設定或換日之後清掉，下一筆看那一檔全部。 */
  const lastPrice = new Map<InstrumentId, number>();
  /** 每一檔上一筆判斷過的成交時間（比它舊的不判斷）。 */
  const lastTs = new Map<InstrumentId, Micros>();
  const changeListeners = new Set<(change: AlertChange) => void>();
  const eventListeners = new Set<(event: AlertEvent) => void>();
  const modeListeners = new Set<(snapshotMode: InstrumentId[]) => void>();
  let notifier: AlertNotifier | undefined;
  let commands: Promise<unknown> = Promise.resolve();
  /** 拿不到即時訂閱的那一刻（只算盤中、來源連著的時候；不在盤中就重算）。 */
  const degradedSince = new Map<InstrumentId, Micros>();
  /** 改用快照判斷的（面板標出來）。 */
  const snapshotModeSet = new Set<InstrumentId>();
  /** 不是即時的那一刻（不管在不在盤中）。 */
  const gapSince = new Map<InstrumentId, Micros>();
  /**
   * 斷過、接回即時了，下一份快照還要再比一次的提醒：提醒的 id → 接回的時間（那一檔在這之後才查的快照才包含斷掉的那一段）。
   * 只記接回時還沒到的；之後邊重新變成還沒到（setBase）的拿掉：基準是之後才記的，斷掉那段的高低不能算。
   */
  const recheck = new Map<string, Micros>();
  /** 推過「改用快照」、還沒推「恢復即時」的。 */
  const announced = new Set<InstrumentId>();
  /** 今天推過幾次「改用快照」（今天：照那一檔的市場，記在 modeDays）。 */
  const noticeCount = new Map<InstrumentId, number>();
  const modeDays = new Map<InstrumentId, TradingDay | undefined>();
  let lastModeCheck = -Infinity;
  /** 有啟用的提醒的那幾檔（上一次告訴核心的）。 */
  let lastInstruments = '';
  const timings = new Map<number, AlertTiming>();
  const inflight = new Set<Promise<unknown>>();
  const timers = options.timers ?? realTimers;
  const venue: Venue = options.venue ?? 'TWSE';
  const sleepGap = options.sleepGapMicros ?? SLEEP_GAP_MICROS;
  let cancelNotice: AlertCancel | undefined;

  /** 正在進行的那段中斷（4c），加上只有這裡用的：斷線那一刻還沒到的那幾條、「中斷」送到了哪幾台、醒來的時間。 */
  interface OutageState extends AlertOutage {
    /**
     * 斷線那一刻還沒到的提醒（id → 那時候基準記到第幾次）：補查照存的基準比。之後才設、重記過基準的（改價位、重新啟用）
     * 不算，只看最新價（設之前碰過的分不出來）；只改「每天重新啟用」這種不重記基準的照樣算。
     */
    armed: Map<string, number>;
    /** 這一段開始時就有、開著的提醒：之中換日才定邊的，這裡有的才算本來就在盯（onDay）。改過、刪掉再用同一個 id 建立的是另一份紀錄。 */
    known: Set<AlertRecord>;
    /** 開始時有還在等參考價的漲跌幅提醒（沒有價位，不在 armed 裡）。 */
    waiting: boolean;
    /** 第幾次中斷：來源是共用的，幾個市場一起斷的、換日拆開的那幾段都是同一次。 */
    cause: number;
    /** 「沒補查到」推過沒有看這個：同一次中斷、同一個交易日只推一則，不管幾個市場、各在什麼時候換日或接回。 */
    ended?: string;
    sentTo: Set<string>;
    wokeAt?: Micros;
    /** 有一段在盤中（盤後才重開、才接回的不推）。 */
    inSession: boolean;
    /** 一天第 7 段起：只記不推。 */
    quiet: boolean;
    /** 狀態通知的 tag；換日接著算的那一段沿用前一天那一則的。 */
    tag: string;
  }
  /**
   * 一個市場的中斷：交易日、時段與哪幾檔照自己的，段與段中間不算中斷。來源是共用的，所以幾個市場同時斷、同時接回，推播只推一次
   * （trackOutage）。
   */
  interface OutageTrack extends AlertSessions {
    outage: OutageState | undefined;
    /** 每天第幾段、推了幾段。 */
    count: Map<TradingDay, number>;
    notices: Map<TradingDay, number>;
    lastPhase: AlertPhase;
    lastDay: TradingDay | undefined;
    /** 每天補查了幾次、沒補查到幾段。 */
    backfills: Map<TradingDay, number>;
    missed: Map<TradingDay, number>;
    /** 載入之後還沒看過「伺服器重開」那一段（第一次 tick 看）。 */
    restartPending: boolean;
    /** 等著補查的中斷（排著還沒開始的併成一次）。各市場各排各的：一個一直不回，別的照樣查。 */
    queue: OutageState[];
    rechecking: boolean;
    /** 盤外漏掉的補判（有盤外時段的市場才有）。 */
    hours?: ReturnType<typeof createHoursWatch>;
  }
  const outageTrack = (sessions: AlertSessions): OutageTrack => ({
    ...sessions, outage: undefined, count: new Map(), notices: new Map(), lastPhase: undefined, lastDay: undefined,
    backfills: new Map(), missed: new Map(), restartPending: false, queue: [], rechecking: false,
  });
  const others = market.others ?? [];
  const mainTrack = outageTrack({
    id: '', owns: () => true /* 別的市場都不要的歸它（trackOf） */, tradingDay: () => market.tradingDay(),
    phase: () => market.phase?.(), openAt: (since) => market.openAt?.(since),
  });
  const tracks: readonly OutageTrack[] = [mainTrack, ...others.map(outageTrack)];
  /** 沒在跑的市場留著的提醒：不在 tracks 裡，不記中斷、不補查。 */
  const idleTrack = outageTrack({ id: '', owns: () => false, tradingDay: () => undefined, phase: () => undefined, openAt: () => undefined });
  const trackOf = (id: InstrumentId) => tracks.find((t) => t !== mainTrack && t.owns(id)) ?? (market.runs?.(id) === false ? idleTrack : mainTrack);
  const outageLog: OutageState[] = [];
  let lastTickAt: Micros | undefined;
  /** 中斷到第幾次、最近一次是哪一次 tick 開始的（startOutage）。 */
  let cause = 0;
  let causeAt: Micros | undefined;
  /**
   * 接回時還沒到的提醒 → 中斷的時段：接回之後那一檔的第一筆成交讓它觸發的標晚到。那一檔有成交、補查查到了、
   * 重記基準、換日就拿掉。
   */
  const lateFirst = new Map<string, { from?: Micros; to: Micros }>();

  const track = <T>(promise: Promise<T>): Promise<T> => {
    inflight.add(promise);
    void promise.finally(() => inflight.delete(promise)).catch(() => undefined);
    return promise;
  };

  /**
   * 盤外漏掉的那一段（有盤外時段的市場）同樣的紀錄，另外記：正規盤的補查只看快照的當天高低，查到了也不知道盤外碰過沒有，
   * 要等盤外的補判（alert-hours.ts）比過才拿掉。
   */
  const lateHours = new Map<string, { from: Micros; to: Micros }>();
  function hoursWatch(t: OutageTrack, hours: ExtendedHours) {
    return createHoursWatch({
      hours, systemNow, log, track: (work) => { track(work); },
      records: () => [...alerts.values()].filter((r) => r.enabled && trackOf(r.instrument) === t),
      today: () => t.tradingDay(), ready: () => t.ready?.() !== false,
      reference: referenceOf, pendingSince: (id) => pendingAt.get(id),
      hit(record, hit, gap) {
        const last = priceNow(record.instrument);
        const base = { via: 'backfill' as const, gapFrom: gap.from, gapTo: gap.to, ...(last === undefined ? {} : { price: last }) };
        if (hit.kind === 'unsure') trigger(record, { kind: 'unsure', late: 'unknown', ...base }, hit.day);
        else trigger(record, { kind: 'trigger', late: 'late', level: hit.level, ...base }, hit.day);
        lastPrice.delete(record.instrument);
      },
      ended(gap) {
        for (const [id, list] of index) {
          if (trackOf(id) !== t) continue;
          for (const record of list) if (record.side === 'pending') lateHours.set(record.id, gap);
        }
      },
      judged(instruments, gap) {
        for (const [id, late] of [...lateHours]) {
          const instrument = alerts.get(id)?.instrument;
          if (late.to <= gap.to && (instrument === undefined || instruments.has(instrument))) lateHours.delete(id);
        }
      },
    });
  }

  const today = (id?: InstrumentId) => market.tradingDay(id);
  const venueOf = (id: InstrumentId) => parseInstrumentId(id).venue;

  /** 今天的快照（別天的不算）。 */
  const todaySnapshot = (id: InstrumentId): Snapshot | undefined => {
    const s = market.snapshot(id);
    const day = today(id);
    return s && day !== undefined && s.tradingDay === day ? s : undefined;
  };
  const referenceOf = (id: InstrumentId): number | undefined => {
    const s = todaySnapshot(id);
    if (s && s.referencePrice > 0) return s.referencePrice;
    const d = market.instrumentDay(id);
    return d && d.tradingDay === today(id) && d.referencePrice > 0 ? d.referencePrice : undefined;
  };
  /** 現在的價格：今天有成交用成交價，還沒成交用參考價，都沒有是 undefined。 */
  const priceNow = (id: InstrumentId): number | undefined => todaySnapshot(id)?.last ?? referenceOf(id);

  const rebuild = (instrument: InstrumentId) => {
    const waiting = [...alerts.values()].filter((a) => a.instrument === instrument && a.enabled && a.level === undefined && isDayExtremeCondition(a.condition) && !refreshing.has(a.id));
    if (waiting.length) opening.set(instrument, waiting); else opening.delete(instrument);
    const list = [...alerts.values()].filter((a) => a.instrument === instrument && a.enabled && a.level !== undefined && !refreshing.has(a.id));
    list.sort((a, b) => a.level! - b.level! || (a.id < b.id ? -1 : 1));
    if (list.length) index.set(instrument, list);
    else {
      // 沒有提醒了：斷過的時段也不用補比（之後新設的從設定那一刻的基準開始）。
      index.delete(instrument);
      gapSince.delete(instrument);
    }
    lastPrice.delete(instrument);
    syncInstruments();
  };

  const enabledInstruments = () => new Set([...alerts.values()].filter((a) => a.enabled).map((a) => a.instrument));

  /** 有啟用的提醒的那幾檔變了：告訴核心（下一個微任務，不在判斷成交的途中改訂閱）。 */
  let syncQueued = false;
  function syncInstruments() {
    if (!options.onInstruments || syncQueued) return;
    syncQueued = true;
    queueMicrotask(() => {
      syncQueued = false;
      const list = [...enabledInstruments()].sort();
      const key = list.join(',');
      if (key === lastInstruments) return;
      lastInstruments = key;
      try { options.onInstruments?.(list); } catch (error) { log?.error('alert.instruments-failed', error); }
    });
  }

  /** 不同商品的提醒最多幾檔（額度的五成）；沒有額度就不限。 */
  const instrumentCap = () => {
    const quota = options.quota?.();
    return quota === undefined ? Infinity : Math.floor(quota * ALERT_QUOTA_SHARE);
  };

  const emitChange = (change: AlertChange) => {
    for (const listener of changeListeners) {
      try { listener(change); } catch (error) { log?.error('alert.listener-failed', error); }
    }
  };
  const emitEvent = (event: AlertEvent) => {
    for (const listener of eventListeners) {
      try { listener(event); } catch (error) { log?.error('alert.listener-failed', error); }
    }
  };

  const persistState = (record: AlertRecord) => {
    track(storage.saveAlertState(clone(record)).catch((error: unknown) => log?.error('alert.save-failed', error, { alert: record.id })));
  };

  /** 每一條提醒的基準記過幾次（4c：分得出中斷之中才重記的）。 */
  const baseSeq = new Map<string, number>();
  /** 每一條提醒最近一次變成「還沒到」的時間（盤外補判：剛好那一分鐘的 K 棒可能是之前的）。 */
  const pendingAt = new Map<string, Micros>();
  /** 邊變成「還沒到」的那一刻：記下補查的基準（今天的交易日、當天已知的高低）。 */
  const setBase = (record: AlertRecord) => {
    baseSeq.set(record.id, (baseSeq.get(record.id) ?? 0) + 1);
    pendingAt.set(record.id, systemNow());
    const day = today(record.instrument);
    const s = todaySnapshot(record.instrument);
    if (day === undefined) { delete record.baseDay; delete record.baseHigh; delete record.baseLow; return; }
    recheck.delete(record.id);
    lateFirst.delete(record.id);
    lateHours.delete(record.id);
    record.baseDay = day;
    if (s?.high !== undefined) record.baseHigh = s.high; else delete record.baseHigh;
    if (s?.low !== undefined) record.baseLow = s.low; else delete record.baseLow;
  };

  /**
   * 照現在的價格定邊（設定、改價位、重新啟用、漲跌幅換日換算時）。漲跌幅的順便照今天的參考價換算價位；還沒有參考價時沒有價位、
   * 邊是不知道。回傳現在的價格（定邊用的那一個）。
   */
  const arm = (record: AlertRecord, notes: AlertNote[]): number | undefined => {
    const day = today(record.instrument);
    const info = market.instrument(record.instrument);
    if (isChangeCondition(record.condition)) {
      const reference = referenceOf(record.instrument);
      if (reference === undefined || !info) {
        delete record.level;
        delete record.levelDay;
        record.side = 'unknown';
        notes.push('waitingReference');
        return undefined;
      }
      record.level = changeLevel(tickRule(info.tickRule), reference, record.value, isUpCondition(record.condition));
    } else if (isDayExtremeCondition(record.condition)) {
      // 破當日低／過當日高：照今天到現在的最低、最高；今天還沒有成交時等第一筆（onTrade、onSnapshots 再叫 arm）
      const s = todaySnapshot(record.instrument);
      const extreme = s && s.volume > 0 ? (isUpCondition(record.condition) ? s.high : s.low) : undefined;
      if (extreme === undefined) {
        delete record.level;
        delete record.levelDay;
        record.side = 'unknown';
        notes.push('waitingOpen');
        return undefined;
      }
      record.level = extremeLevel(record.condition, extreme);
      levelAt.set(record.id, systemNow());
    } else {
      record.level = record.value;
    }
    if (day !== undefined) record.levelDay = day; else delete record.levelDay;
    const price = priceNow(record.instrument);
    if (price === undefined) {
      record.side = 'unknown';
      notes.push('unknownSide');
    } else {
      record.side = reached(record.condition, record.level, price) ? 'met' : 'pending';
    }
    if (record.side === 'pending') setBase(record);
    const d = market.instrumentDay(record.instrument);
    if (d && d.tradingDay === day && unreachableToday(record.condition, record.level, d)) notes.push('unreachable');
    return price;
  };

  const hhmm = (ts: Micros) => microsToDisplayText(ts, venue).slice(11, 16);
  /** 中斷的時段寫成字：「09:10～09:12」；重開的看不出從什麼時候開始：「伺服器重開，到 09:12」。 */
  const spanText = (from: Micros | undefined, to: Micros | undefined) => {
    if (to === undefined) return '';
    if (from === undefined) return `伺服器重開，到 ${hhmm(to)}`;
    const date = longSpan(from, to) ? (ts: Micros) => `${monthDay(microsToDisplayText(ts, venue))} ` : () => '';
    return `${date(from)}${hhmm(from)}～${date(to)}${hhmm(to)}`;
  };
  /** 斷了一天以上（睡過好幾個交易日的盤外補判）：只寫時分看不出是哪一天，加上日期與碰到的那個交易日。 */
  const longSpan = (from: Micros | undefined, to: Micros | undefined) => from !== undefined && to !== undefined && to - from >= DAY_MICROS;
  const monthDay = (date: string) => date.slice(5, 10).replace('-', '/');

  const payloadFor = (record: Pick<AlertRecord, 'id' | 'instrument' | 'condition' | 'value'>, event: AlertEvent): AlertPayload => {
    const info = market.instrument(record.instrument);
    const decimals = info?.priceDecimals ?? 2;
    const title = info ? `${info.symbol} ${info.name}` : parseInstrumentId(record.instrument).symbol;
    const parts = [describeCondition(record, decimals, event.level)];
    const span = spanText(event.gapFrom, event.gapTo);
    const onDate = longSpan(event.gapFrom, event.gapTo) ? ` ${monthDay(event.tradingDay)} 那個交易日` : '';
    if (event.kind === 'unsure') parts.push(event.via === 'backfill' ? `判斷不了行情中斷（${span}）時${onDate}有沒有碰到` : '判斷不了這段時間有沒有碰到');
    if (event.price !== undefined && event.via === 'trade') parts.push(`成交 ${formatPrice(event.price, decimals)}`);
    if (event.price !== undefined && event.via !== 'trade') parts.push(`現價 ${formatPrice(event.price, decimals)}`);
    if (event.tradeTs !== undefined) parts.push(microsToDisplayText(event.tradeTs, venueOf(record.instrument)).slice(11, 19));
    if (event.via === 'snapshot') parts.push('快照判斷，最多晚 30 分鐘');
    else if (event.via === 'backfill' && event.kind === 'trigger') parts.push(`行情中斷（${span}）時${onDate}碰到，晚到`);
    else if (event.late === 'late' && span) parts.push(`行情中斷（${span}）之後的第一筆，晚到`);
    else if (event.late === 'late') parts.push('晚到');
    return {
      kind: 'alert', title, body: parts.join('，'), tag: alertTag(record.id, event.tradingDay), instrument: record.instrument,
      url: `/?instrument=${encodeURIComponent(record.instrument)}`, ...(event.id >= 0 ? { eventId: event.id } : {}),
    };
  };

  /** 「沒補查到」那一則（4c 第 3 點）：一天共用一個 tag（手機上互相蓋掉），內文寫那一天沒補查到幾段、最近一段的時段。 */
  /** t 是哪個市場的（上次沒送完、重開後補送的不知道）：日期照它的今天說，各市場各一個 tag。 */
  const noBackfillPayload = (event: AlertEvent, count = 1, t?: OutageTrack): AlertPayload => {
    const when = (t ? [t] : tracks).some((x) => x.tradingDay() === event.tradingDay) ? '今天' : event.tradingDay;
    const span = spanText(event.gapFrom, event.gapTo);
    return {
      kind: 'notice', title: '中斷期間的提醒沒辦法補查',
      body: count > 1
        ? `${when}有 ${count} 段行情中斷查不到快照（最近一段 ${span}），那幾段碰到的提醒可能漏掉`
        : `行情中斷（${span}）的那段查不到快照，這段時間碰到的提醒可能漏掉`,
      tag: `alert-backfill:${t?.id ? `${t.id}:` : ''}${event.tradingDay}`, url: '/', ...(event.id >= 0 ? { eventId: event.id } : {}),
    };
  };

  /** 記下各段的時間（判斷完的那一刻）。 */
  const startTiming = (event: AlertEvent, judgedAt: Micros) => {
    if (event.id < 0 || event.alertId === undefined || event.instrument === undefined) return;
    timings.set(event.id, {
      eventId: event.id, alertId: event.alertId, instrument: event.instrument, recvTs: event.recvTs, judgedAt, devices: [],
      ...(event.tradeTs === undefined ? {} : { tradeTs: event.tradeTs }),
    });
    while (timings.size > TIMINGS_KEPT) timings.delete(timings.keys().next().value!);
  };

  /** 送推播的那一邊接上之前觸發的（啟動到一半）：接上時再送。 */
  const waiting: [AlertPayload, AlertEvent][] = [];

  /** 這次啟動送過（或正在送）的紀錄：重開前的「待送」不再送一次。 */
  const sending = new Set<number>();

  /** 送推播、記下結果（任何一台送到就是已送）。id 是負的：紀錄沒寫進去，照樣送、不記結果。觸發後 5 分鐘內送不出去的重送。 */
  const send = (payload: AlertPayload, event: AlertEvent) => {
    if (!notifier) { waiting.push([payload, event]); return; }
    const deliver = notifier;
    sending.add(event.id);
    /** 第一台送到時就記成已送、推給裝置（其他台繼續在背景重送）。 */
    let marked: Promise<void> | undefined;
    const onDevice = (d: DeliveryDevice) => {
      const timing = timings.get(event.id);
      if (timing) {
        const entry = timing.devices.find((x) => x.deviceId === d.deviceId);
        const times = { ...(d.handedAt === undefined ? {} : { handedAt: d.handedAt }), ...(d.respondedAt === undefined ? {} : { respondedAt: d.respondedAt }) };
        if (entry) Object.assign(entry, times); else timing.devices.push({ deviceId: d.deviceId, ...times });
      }
      if (!d.sent || marked || event.id < 0) return;
      marked = track(storage.setAlertEventPush(event.id, 'sent').then(
        () => emitEvent({ ...event, push: 'sent' }),
        (error: unknown) => log?.error('alert.push-state-failed', error, { alert: event.alertId }),
      ));
    };
    const run = async () => {
      let outcome: 'sent' | 'failed' = 'failed';
      try {
        const delivery = await deliver(payload, event.createdAt + RESEND_WITHIN_MICROS, onDevice);
        // 通知器沒有逐台回報（測試）：照最後的結果補上。
        for (const d of delivery.devices) onDevice(d);
        if (marked) return;
        // 關機時放棄的：留在「待送」，重開時 5 分鐘內的補送。
        if (!delivery.sent && delivery.aborted) { log?.info('alert.push-aborted', { alert: event.alertId }); return; }
        outcome = delivery.sent ? 'sent' : 'failed';
      } catch (error) {
        log?.error('alert.push-failed', error, { alert: event.alertId });
      }
      if (marked) return;
      if (event.id >= 0) await storage.setAlertEventPush(event.id, outcome);
      if (outcome !== 'sent') log?.warn('alert.push-not-sent', { alert: event.alertId, instrument: event.instrument });
      if (event.id >= 0) emitEvent({ ...event, push: outcome });
    };
    track(run().catch((error: unknown) => log?.error('alert.push-state-failed', error, { alert: event.alertId })));
  };

  /** 狀態通知（改用快照、恢復即時、行情中斷與恢復）：沒有紀錄，送不出去的照樣重送到 5 分鐘。 */
  /** 推播接上之前的狀態通知（例如核心先開始 tick、接回時還沒接上推播）：接上時送。 */
  const waitingNotices: [AlertPayload, NoticeTarget | undefined, ((device: DeliveryDevice) => void) | undefined][] = [];
  const notice = (payload: AlertPayload, target?: NoticeTarget, onDevice?: (device: DeliveryDevice) => void) => {
    const deliver = notifier;
    if (!deliver) { waitingNotices.push([payload, target, onDevice]); return; }
    track(deliver(payload, systemNow() + RESEND_WITHIN_MICROS, onDevice, target).then(
      (result) => { if (!result.sent && result.devices.length) log?.warn('alert.notice-not-sent'); },
      (error: unknown) => log?.error('alert.notice-failed', error),
    ));
  };

  /** 觸發或判斷不了的那一刻：成交（或快照）的時間、價格與怎麼判斷的。 */
  interface Hit {
    kind: 'trigger' | 'unsure';
    ts?: Micros;
    price?: number;
    recvTs?: Micros;
    via: AlertEvent['via'];
    late: AlertEvent['late'];
    gapFrom?: Micros;
    gapTo?: Micros;
    /** 那時候的價位（跨過換日的盤外補判：漲跌幅的今天已經換算成別的了）；不寫是現在的。 */
    level?: number;
  }

  /** 觸發：同一個交易寫紀錄、停用一次性的、記下最後觸發的交易日；寫好才送推播。判斷不了的只記下今天標過、寫紀錄、送推播。 */
  const trigger = (record: AlertRecord, hit: Hit, day: TradingDay) => {
    const now = systemNow();
    if (hit.kind === 'trigger') {
      // 前一個交易日碰到的（盤外補判）：今天已經重新定過邊，不動。
      if (day === today(record.instrument)) record.side = 'met';
      record.lastTriggeredDay = day;
      if (!record.daily) record.enabled = false;
      record.revision += 1;
      record.updatedAt = now;
      if (!record.enabled) rebuild(record.instrument);
    } else {
      record.lastUnsureDay = day;
    }
    const pending: Omit<AlertEvent, 'id'> = {
      alertId: record.id, instrument: record.instrument, condition: record.condition, value: record.value, tradingDay: day, kind: hit.kind,
      recvTs: hit.recvTs ?? now, late: hit.late, via: hit.via, push: 'pending', createdAt: now,
      ...(hit.ts === undefined ? {} : { tradeTs: hit.ts }), ...(hit.price === undefined ? {} : { price: hit.price }),
      ...((hit.level ?? record.level) === undefined ? {} : { level: hit.level ?? record.level! }),
      ...(hit.gapFrom === undefined ? {} : { gapFrom: hit.gapFrom }), ...(hit.gapTo === undefined ? {} : { gapTo: hit.gapTo }),
    };
    log?.info(hit.kind === 'trigger' ? 'alert.triggered' : 'alert.unsure', { alert: record.id, instrument: record.instrument, via: hit.via });
    if (hit.kind === 'trigger') emitChange({ alerts: [alertView(record)], deleted: [] });
    const snapshot = clone(record);
    track((async () => {
      // 紀錄寫不進去（磁碟滿、檔被鎖）：再試兩次；還是不行就照樣送推播（寧可沒有紀錄也不漏掉提醒），不記推播的結果。
      // 重試時抄記憶體裡現在那一條（等的時候邊可能又變了，不拿觸發那一刻的蓋回去；刪掉了就只寫紀錄）。
      let id = -1;
      for (let attempt = 0; attempt < RECORD_TRIES && id < 0; attempt++) {
        if (attempt) await new Promise((resolve) => setTimeout(resolve, RECORD_RETRY_MS * attempt));
        const current = attempt === 0 ? snapshot : alerts.get(record.id);
        try {
          id = await storage.recordAlertEvent(pending, current && clone(current));
        } catch (error) {
          log?.error('alert.record-failed', error, { alert: record.id, attempt: attempt + 1 });
        }
      }
      // 都失敗：停用與最後觸發的交易日至少再存一次（不然重開後一次性的又會響）。
      if (id < 0) { const current = alerts.get(record.id); if (current) persistState(current); }
      const event: AlertEvent = { ...pending, id };
      startTiming(event, now);
      if (id >= 0) emitEvent(event);
      send(payloadFor(snapshot, event), event);
    })());
  };

  const tradeHit = (trade: Trade, gap?: { from?: Micros; to: Micros }): Hit => ({
    kind: 'trigger', ts: trade.ts, price: trade.price, via: 'trade', late: gap ? 'late' : 'no', ...(trade.recvTs === undefined ? {} : { recvTs: trade.recvTs }),
    ...(gap?.from === undefined ? {} : { gapFrom: gap.from }), ...(gap ? { gapTo: gap.to } : {}),
  });

  /** 晚到的舊成交：還沒到、今天還沒響過、這一筆到了價位的，照樣觸發；之後那一檔下一筆看全部（邊不一定和最新的價格一致）。 */
  const lateTrade = (list: readonly AlertRecord[], trade: Trade, day: TradingDay) => {
    let fired = false;
    for (const record of [...list]) {
      if (!record.enabled || record.level === undefined || record.side !== 'pending' || record.lastTriggeredDay === day) continue;
      if (isDailyLevelCondition(record.condition) && record.levelDay !== day) continue;
      if (isDayExtremeCondition(record.condition) && trade.ts <= (levelAt.get(record.id) ?? -Infinity)) continue;
      if (!reached(record.condition, record.level, trade.price)) continue;
      trigger(record, tradeHit(trade), day);
      fired = true;
    }
    if (fired) lastPrice.delete(trade.instrument);
  };

  /**
   * 破當日低／過當日高在等今天第一筆成交的：照今天的最高、最低定價位（快照還沒算進這一筆時，用這一筆的價格），
   * 這一筆不觸發（它就是今天的最高、最低）。有定到的重建那一檔的清單、告訴裝置。
   */
  const openLevels = (instrument: InstrumentId, price?: number, ts?: Micros, notFirst = false) => {
    const waiting = opening.get(instrument);
    if (!waiting) return;
    const day = today(instrument);
    const s = todaySnapshot(instrument);
    const changed: AlertRecord[] = [];
    for (const record of waiting) {
      if (!record.enabled || record.level !== undefined) continue;
      try {
        const known = s && s.volume > 0 ? (isUpCondition(record.condition) ? s.high : s.low) : undefined;
        const extreme = price === undefined ? known : known === undefined ? price : isUpCondition(record.condition) ? Math.max(known, price) : Math.min(known, price);
        if (extreme === undefined || day === undefined) continue;
        record.level = extremeLevel(record.condition, extreme);
        record.levelDay = day;
        levelAt.set(record.id, ts ?? systemNow());
        record.side = 'pending';
        setBase(record);
        persistState(record);
        changed.push(record);
      } catch (error) {
        log?.error('alert.open-failed', error, { alert: record.id });
      }
    }
    if (!changed.length) return;
    // 看到的這一筆不是今天第一筆（斷線、睡著跨過開盤）：今天之前的最低最高不在手上，查一次快照再對
    const refresh = notFirst && options.backfill ? changed.map((r) => r.id) : [];
    const token = holdExtreme(refresh);
    rebuild(instrument);
    emitChange({ alerts: changed.map(alertView), deleted: [] });
    if (refresh.length) refreshExtreme(instrument, refresh, token);
  };

  /** 這幾條先停著、等查快照（在 rebuild 之前叫）：回傳這一次查詢的記號。同一條後來又查一次的，以後來的為準。 */
  const holdExtreme = (ids: readonly string[]): number => {
    const token = ++refreshSeq;
    for (const id of ids) refreshing.set(id, { token });
    return token;
  };
  /** 查詢期間那一檔算數的成交：記下停著的那幾條看到的最低、最高那一筆。 */
  const noteHeld = (trade: Trade) => {
    for (const [id, hold] of refreshing) {
      if (alerts.get(id)?.instrument !== trade.instrument) continue;
      // 比定價位那一刻還早的晚到成交不算（和 lateTrade 一樣）
      if (trade.ts <= (levelAt.get(id) ?? -Infinity)) continue;
      if (!hold.low || trade.price < hold.low.price) hold.low = trade;
      if (!hold.high || trade.price > hold.high.price) hold.high = trade;
    }
  };

  /**
   * 破當日低／過當日高對一次價位（剛設好、重新啟用，或等第一筆時看到的那一筆不是今天第一筆）：快照的最高最低可能是半小時前全市場
   * 刷新的那一份（剛訂到即時的那一檔，之前的新低新高不在裡面；或斷線、睡著跨過開盤），查一次這一檔的快照（併進快照）再對。
   * - 只對這幾條（ids，先用 holdExtreme 停著），同一檔別條早就設好的不動：它們的價位之後被越過是真的破了。
   * - 查詢期間這幾條不判斷，成交只記最低最高的那一筆（noteHeld）。查回來（或逾時、失敗）時：
   *   快照的最低比查詢期間那一筆還低：之前就有沒看到的低點，只改價位；等於那一筆、而且那一筆越過原本的價位：用那一筆觸發；
   *   查不到：那一筆越過原本的價位就觸發，其他照原本的價位開始。還在等第一筆的，快照有今天的成交就定價位。過當日高反過來。
   * - 回來時已經刪掉、停用、換日、響過，或又被另一次查詢接手的不動。
   */
  const refreshExtreme = (instrument: InstrumentId, ids: readonly string[], token: number) => {
    let handle: unknown;
    const query = options.backfill
      ? options.backfill([instrument]).catch((error: unknown) => { log?.error('alert.extreme-refresh-failed', error); return undefined; })
      : Promise.resolve(undefined);
    // 查詢的排程最久等 30 秒；比那個再久一點就不等了（照查不到辦）
    const late = new Promise<undefined>((resolve) => { handle = timers.setTimeout(() => resolve(undefined), options.backfillTimeoutMs ?? 3 * BACKFILL_TIMEOUT_MS); });
    track(Promise.race([query, late]).then((answer) => {
      if (handle !== undefined) timers.clearTimeout(handle);
      const day = today(instrument);
      const answered = !!answer?.answered.has(instrument);
      const s = answered ? todaySnapshot(instrument) : undefined;
      const changed: AlertRecord[] = [];
      const hits: [AlertRecord, Trade][] = [];
      for (const id of ids) {
        const hold = refreshing.get(id);
        if (!hold || hold.token !== token) continue;
        refreshing.delete(id);
        const record = alerts.get(id);
        if (!record || !record.enabled || !isDayExtremeCondition(record.condition) || day === undefined) continue;
        const up = isUpCondition(record.condition);
        const seen = up ? hold.high : hold.low;
        const extreme = s && s.volume > 0 ? (up ? s.high : s.low) : undefined;
        if (record.level === undefined) {
          // 還在等第一筆的：查不到就用手上的快照（查詢期間的成交已經算進去），放開後下一筆照常判斷。
          // 已知的限制：查詢期間先有第一筆、之後又破了那一筆的低，這裡直接定成含全部的最低，不響（窗口是一次查詢的時間）。
          const mine = answered ? undefined : todaySnapshot(instrument);
          const known = extreme ?? (mine && mine.volume > 0 ? (up ? mine.high : mine.low) : undefined);
          if (known === undefined) continue;
          record.level = extremeLevel(record.condition, known);
          record.levelDay = day;
          levelAt.set(record.id, systemNow());
          record.side = 'pending';
          setBase(record);
          persistState(record);
          changed.push(record);
          continue;
        }
        if (record.levelDay !== day || record.side !== 'pending' || record.lastTriggeredDay === day) continue;
        const crossed = seen !== undefined && reached(record.condition, record.level, seen.price);
        // 快照的最低不比那一筆低（過當日高是不比它高）：那一筆就是新低，用它觸發。
        // 已知的限制：設定之前就有、手上沒看到的最低剛好和那一筆同價時也算破（分不出來）。
        if (extreme === undefined || (crossed && (up ? extreme <= seen.price : extreme >= seen.price))) {
          if (crossed) hits.push([record, seen]);
          continue;
        }
        const level = extremeLevel(record.condition, extreme);
        if (up ? level <= record.level : level >= record.level) continue;
        record.level = level;
        setBase(record);
        persistState(record);
        changed.push(record);
      }
      rebuild(instrument);
      for (const [record, trade] of hits) trigger(record, tradeHit(trade), day!);
      if (changed.length) {
        log?.info('alert.extreme-refreshed', { instrument, alerts: changed.length });
        emitChange({ alerts: changed.map(alertView), deleted: [] });
      }
    }));
  };

  const onTrade = (trade: Trade) => {
    const day = today(trade.instrument);
    // 有盤外時段的市場：盤外的不拿來定當天的高低。
    const counts = day !== undefined && !trade.trial && countsForAlert(trade, venueOf(trade.instrument));
    // 停著等查快照的那幾條：只記最低最高（在 openLevels 之前：定價位的那一筆不算查詢期間的）
    if (counts && refreshing.size) noteHeld(trade);
    if (counts && opening.has(trade.instrument) && !market.outside?.(trade)) openLevels(trade.instrument, trade.price, trade.ts, trade.cumVolume !== undefined && trade.cumVolume > trade.size);
    const list = index.get(trade.instrument);
    if (!list) return;
    if (day === undefined || trade.trial || !countsForAlert(trade, venueOf(trade.instrument))) return;
    // 比上一筆判斷過的還舊的成交（來源沒照順序送）：只看會不會觸發（它可能是唯一碰到價位的那一筆），不拿過時的價格換邊。
    if (trade.ts < (lastTs.get(trade.instrument) ?? -Infinity)) { lateTrade(list, trade, day); return; }
    // 時間比收到的時間晚太多（來源的時鐘錯了）的不記成最新的時間：不然那一檔當天之後的成交都被當成舊的。
    if (trade.ts <= (trade.recvTs ?? systemNow()) + FUTURE_SLACK_MICROS) lastTs.set(trade.instrument, trade.ts);
    // 中斷接回之後的第一筆：這一筆觸發的標晚到（越過價位的可能是中斷期間）。
    const gaps = new Map<string, { from?: Micros; to: Micros }>();
    for (const record of list) {
      const gap = lateFirst.get(record.id) ?? lateHours.get(record.id);
      if (gap) { gaps.set(record.id, gap); lateFirst.delete(record.id); lateHours.delete(record.id); }
    }
    const price = trade.price;
    const previous = lastPrice.get(trade.instrument);
    lastPrice.set(trade.instrument, price);
    let candidates: AlertRecord[];
    if (previous === undefined) {
      candidates = [...list];
    } else {
      // 上一筆到這一筆之間（含兩端）的價位才可能換邊；不知道邊的那幾條一起看。
      const lo = Math.min(previous, price);
      const hi = Math.max(previous, price);
      let start = 0;
      let end = list.length;
      while (start < end) { const mid = (start + end) >> 1; if (list[mid]!.level! < lo) start = mid + 1; else end = mid; }
      candidates = [];
      for (let i = start; i < list.length && list[i]!.level! <= hi; i++) candidates.push(list[i]!);
      for (const record of list) if (record.side === 'unknown' && (record.level! < lo || record.level! > hi)) candidates.push(record);
    }
    const changed: AlertRecord[] = [];
    for (const record of candidates) {
      if (!record.enabled || record.level === undefined) continue;
      // 漲跌幅的價位還是前一天換算的（換日到一半、還沒載入今天的參考價）：當成等今天的參考價，不判斷。
      if (isDailyLevelCondition(record.condition) && record.levelDay !== day) continue;
      const result = step(record.condition, record.level, record.side, price, record.lastTriggeredDay === day);
      if (result.kind === 'same') continue;
      if (result.kind === 'trigger') { trigger(record, tradeHit(trade, gaps.get(record.id)), day); continue; }
      record.side = result.side;
      if (result.side === 'pending') setBase(record);
      persistState(record);
      changed.push(record);
    }
    // 邊變了也告訴裝置（畫面上的「已經到／還沒到」才不會停在舊的）。
    if (changed.length) emitChange({ alerts: changed.map(alertView), deleted: [] });
  };

  const onDay = (day: TradingDay, owns: (id: InstrumentId) => boolean = () => true) => {
    if (lastTickAt !== undefined && systemNow() - lastTickAt >= sleepGap) for (const t of tracks) t.hours?.beforeDay(systemNow(), lastTickAt);
    // 只看換日的那個市場的：別的市場的邊、基準與上一筆的價格都還在它自己的那一天。
    const mine = (id: InstrumentId) => owns(id) && today(id) === day;
    const touched = new Set<InstrumentId>();
    const armedToday: AlertRecord[] = [];
    for (const record of alerts.values()) {
      if (!record.enabled || !mine(record.instrument)) continue;
      const before = JSON.stringify(record);
      const { levelDay } = record;
      // 一條算錯（例如不認得的升降單位規則）不擋其他條、不讓換日或啟動失敗。
      try {
      if (isDailyLevelCondition(record.condition)) {
        // 漲跌幅：今天還沒換算過（或之前還沒有參考價）就照今天的參考價換算、照當時的價格定邊。
        // 破當日低／過當日高一樣：照今天的最高、最低（換日時還沒有成交，等第一筆）。
        if (record.levelDay !== day || record.level === undefined) arm(record, []);
      } else if (record.levelDay !== day) {
        if (record.daily || record.side === 'unknown') {
          // 每天重新啟用的：照參考價重新定邊（參考價已經在線的另一邊，要先離開再回來才響）。不知道邊的照參考價定。
          const reference = referenceOf(record.instrument);
          if (reference === undefined) continue;
          record.side = reached(record.condition, record.value, reference) ? 'met' : 'pending';
        }
        record.level = record.value;
        record.levelDay = day;
        // 補查的基準換成新的交易日、還沒有高低（當天碰過就算）。
        if (record.side === 'pending') { record.baseDay = day; delete record.baseHigh; delete record.baseLow; }
      }
      if (record.side === 'pending' && record.baseDay !== day) { record.baseDay = day; delete record.baseHigh; delete record.baseLow; }
      if (levelDay !== day && record.levelDay === day) armedToday.push(record);
      } catch (error) {
        log?.error('alert.day-failed', error, { alert: record.id });
      }
      if (JSON.stringify(record) !== before) {
        persistState(record);
        touched.add(record.instrument);
      }
    }
    for (const instrument of touched) rebuild(instrument);
    // 換日就開盤的市場：斷著換日，今天那一段在這之前就開始記了。今天才重新定邊的也是從開盤就在盯：補查照樣算數，不當成中斷之中才設的。
    // 中斷之中才設、才改過的不算。
    for (const record of armedToday) {
      const t = trackOf(record.instrument);
      for (const o of t.outage ? [t.outage, ...t.queue] : t.queue) if (o.tradingDay === day && o.known.has(record)) o.armed.set(record.id, baseSeq.get(record.id) ?? 0);
    }
    for (const id of [...lastPrice.keys()]) if (mine(id)) lastPrice.delete(id);
    for (const id of [...lastTs.keys()]) if (mine(id)) lastTs.delete(id);
    for (const late of [lateFirst, lateHours]) for (const id of [...late.keys()]) { const record = alerts.get(id); if (!record || mine(record.instrument)) late.delete(id); }
    if (touched.size) emitChange({ alerts: [...alerts.values()].filter((a) => touched.has(a.instrument)).map(alertView), deleted: [] });
  };

  const onReferences = (instruments: ReadonlySet<InstrumentId>) => {
    const changed: AlertRecord[] = [];
    for (const record of alerts.values()) {
      if (!record.enabled || !isChangeCondition(record.condition) || !instruments.has(record.instrument)) continue;
      const day = today(record.instrument);
      if (record.levelDay !== day || record.lastTriggeredDay === day) continue;
      const before = record.level;
      try { arm(record, []); } catch (error) { log?.error('alert.day-failed', error, { alert: record.id }); }
      if (record.level === before) continue;
      persistState(record);
      changed.push(record);
    }
    for (const instrument of new Set(changed.map((r) => r.instrument))) rebuild(instrument);
    if (changed.length) emitChange({ alerts: changed.map(alertView), deleted: [] });
  };

  const reassignDay = (from: TradingDay, to: TradingDay, owns: (id: InstrumentId) => boolean = () => true) => {
    const changed: AlertRecord[] = [];
    // 正斷著的、排著補查的那幾段也跟著改：不然下一個 tick 會當成換了日，把這一段記成前一天的、放棄補查。
    for (const t of new Set([...alerts.values()].filter((r) => owns(r.instrument)).map((r) => trackOf(r.instrument)))) {
      for (const o of t.outage ? [t.outage, ...t.queue] : t.queue) if (o.tradingDay === from) o.tradingDay = to;
    }
    for (const record of alerts.values()) {
      if (!owns(record.instrument)) continue;
      const fields = (['levelDay', 'baseDay', 'lastTriggeredDay', 'lastUnsureDay'] as const).filter((field) => record[field] === from);
      if (!fields.length) continue;
      for (const field of fields) record[field] = to;
      persistState(record);
      changed.push(record);
    }
    for (const [id, day] of modeDays) if (day === from && owns(id)) modeDays.set(id, to);
    if (changed.length) emitChange({ alerts: changed.map(alertView), deleted: [] });
  };

  /** 價位：價格的條件對齊升降單位（記下有沒有調過），漲跌幅檢查範圍。不合法回 undefined。 */
  const readValue = (condition: AlertRecord['condition'], instrument: Instrument, value: unknown, notes: AlertNote[]): number | undefined => {
    if (!Number.isSafeInteger(value)) return undefined;
    const v = value as number;
    if (isChangeCondition(condition)) return v >= CHANGE_BP_MIN && v <= CHANGE_BP_MAX ? v : undefined;
    if (isDayExtremeCondition(condition)) return v === 0 ? 0 : undefined;
    if (v < 1 || v > MAX_PRICE) return undefined;
    const aligned = alignPrice(tickRule(instrument.tickRule), v);
    if (aligned !== v) notes.push('aligned');
    return aligned;
  };

  type Prepared = { result: AlertResult; upsert?: AlertRecord; deleteId?: string; previous?: AlertRecord };

  /** 這一檔還沒有啟用的提醒，而不同商品的提醒已經到額度的五成：新的商品不能再設（不靜靜降成快照）。 */
  const overCap = (instrument: InstrumentId) => {
    const set = enabledInstruments();
    return !set.has(instrument) && set.size >= instrumentCap();
  };

  /** 照指令算出結果與新的那一條（不改記憶體）。 */
  const prepare = (command: unknown, now: Micros): Prepared => {
    const reject = (code: Extract<AlertResult, { ok: false }>['code'], price?: number): Prepared => ({ result: price === undefined ? { ok: false, code } : { ok: false, code, price } });
    if (typeof command !== 'object' || command === null) return reject('badCommand');
    const c = command as Record<string, unknown>;
    if (!isValidId(c.alertId)) return reject('badCommand');
    const existing = alerts.get(c.alertId);
    switch (c.op) {
      case 'create': {
        if (!isAlertCondition(c.condition) || typeof c.daily !== 'boolean' || (c.ifMet !== undefined && typeof c.ifMet !== 'boolean')) return reject('badCommand');
        if (!isValidInstrument(c.instrument)) return reject('badInstrument');
        const info = market.instrument(c.instrument);
        if (!info) return reject('badInstrument');
        if (existing) return reject('alertExists');
        if (alerts.size >= ALERT_LIMITS.alerts) return reject('tooManyAlerts');
        if (overCap(c.instrument)) return reject('tooManyInstruments');
        const notes: AlertNote[] = [];
        const value = readValue(c.condition, info, c.value, notes);
        if (value === undefined) return reject('badValue');
        const record: AlertRecord = {
          id: c.alertId, instrument: c.instrument, condition: c.condition, value, enabled: true, daily: c.daily, side: 'unknown',
          revision: 0, createdAt: now, updatedAt: now,
        };
        const price = arm(record, notes);
        if (record.side === 'met' && c.ifMet !== true) return reject('alreadyMet', price);
        return { result: { ok: true, alert: alertView(record), notes }, upsert: record };
      }
      case 'update': {
        if (!existing) return reject('unknownAlert');
        if (!isRevision(c.revision)) return reject('badCommand');
        if ((c.daily !== undefined && typeof c.daily !== 'boolean') || (c.enabled !== undefined && typeof c.enabled !== 'boolean')
          || (c.ifMet !== undefined && typeof c.ifMet !== 'boolean')) return reject('badCommand');
        if (c.revision !== existing.revision) return reject('staleRevision');
        const info = market.instrument(existing.instrument);
        const notes: AlertNote[] = [];
        const record = clone(existing);
        let rearm = false;
        if (c.value !== undefined) {
          if (!info) return reject('badInstrument');
          const value = readValue(existing.condition, info, c.value, notes);
          if (value === undefined) return reject('badValue');
          if (value !== existing.value) { record.value = value; rearm = true; }
        }
        if (c.daily !== undefined) record.daily = c.daily;
        if (c.enabled !== undefined) {
          if (c.enabled && !existing.enabled) {
            if (overCap(existing.instrument)) return reject('tooManyInstruments');
            rearm = true;
          }
          record.enabled = c.enabled;
        }
        if (record.enabled && rearm) {
          // 使用者改了價位或重新啟用：等於一條新的提醒，今天觸發過的那一次不算（「一天最多一次」防的是價格在線上來回）。
          delete record.lastTriggeredDay;
          const price = arm(record, notes);
          if (record.side === 'met' && c.ifMet !== true) return reject('alreadyMet', price);
        }
        record.revision += 1;
        record.updatedAt = now;
        return { result: { ok: true, alert: alertView(record), notes }, upsert: record, previous: existing };
      }
      case 'delete': {
        if (!existing) return reject('unknownAlert');
        if (!isRevision(c.revision)) return reject('badCommand');
        if (c.revision !== existing.revision) return reject('staleRevision');
        return { result: { ok: true, deleted: existing.id, notes: [] }, deleteId: existing.id, previous: existing };
      }
      default:
        return reject('badCommand');
    }
  };

  const emitMode = () => {
    const list = [...snapshotModeSet].sort();
    for (const listener of modeListeners) {
      try { listener(list); } catch (error) { log?.error('alert.listener-failed', error); }
    }
  };

  const symbolsOf = (ids: readonly InstrumentId[]) => ids.map((id) => market.instrument(id)?.symbol ?? parseInstrumentId(id).symbol).join('、');

  /**
   * 一檔的即時訂閱有沒有斷過（4b 第 2 點）：不是即時的那一刻記下來；接回即時時，斷了 💡 1 秒以上的記成「下一次快照要再比一次」
   * （那段時間碰到又回去的，接回之後的即時成交看不到）。核心的訂閱模式一變就叫（onLiveMode），tick 每秒也看一次當保險。
   */
  const noteMode = (id: InstrumentId, mode: 'realtime' | 'snapshot' | undefined, now: Micros) => {
    if (mode === 'realtime') {
      const since = gapSince.get(id);
      if (since === undefined) return;
      gapSince.delete(id);
      if (now - since < GAP_CHECK_MICROS) return;
      for (const record of index.get(id) ?? []) if (record.side === 'pending') recheck.set(record.id, now);
    } else if (!gapSince.has(id)) {
      gapSince.set(id, now);
    }
  };

  /**
   * 看哪幾檔拿不到即時訂閱（4b 第 1 點）：只在盤中、來源連著的時候計時（來源整個斷線歸 4c、盤後不推），💡 60 秒還沒有就標成
   * 「改用快照」、推一則；接回即時時拿掉標記，推過「改用快照」的、還在盤中的再推一則「恢復即時」。同一檔一天最多推 💡 2 次
   * 「改用快照」（超過的照樣標出來）。同一天的狀態通知共用一個 tag（手機上互相蓋掉），所以內文寫的是現況：目前用快照的全部列出來。
   */
  const tick = () => {
    trackOutage();
    if (!market.mode) return;
    const now = systemNow();
    if (now - lastModeCheck < MODE_CHECK_MICROS) return;
    lastModeCheck = now;
    // 那一檔的市場換日了：前一天的標記、次數與「推過改用快照」都清掉（不跨日推「恢復即時」）。
    let cleared = false;
    for (const [id, day] of modeDays) {
      if (today(id) === day) continue;
      modeDays.delete(id);
      noticeCount.delete(id);
      announced.delete(id);
      degradedSince.delete(id);
      if (snapshotModeSet.delete(id)) cleared = true;
    }
    if (cleared) emitMode();
    const wanted = enabledInstruments();
    const degraded: InstrumentId[] = [];
    const recovered: InstrumentId[] = [];
    let changed = false;
    for (const id of wanted) {
      modeDays.set(id, today(id));
      const mode = market.mode(id);
      const watching = market.watching?.(id) ?? false;
      noteMode(id, mode, now);
      if (mode === 'realtime') {
        degradedSince.delete(id);
        if (snapshotModeSet.delete(id)) changed = true;
        // 盤後才接回的：只拿掉標記，不推。
        if (announced.delete(id) && watching) recovered.push(id);
        continue;
      }
      if (!watching) { degradedSince.delete(id); continue; }
      const since = degradedSince.get(id);
      if (since === undefined) { degradedSince.set(id, now); continue; }
      if (now - since < SNAPSHOT_NOTICE_MICROS || snapshotModeSet.has(id)) continue;
      snapshotModeSet.add(id);
      changed = true;
      const count = noticeCount.get(id) ?? 0;
      if (count < SNAPSHOT_NOTICES_PER_DAY) { noticeCount.set(id, count + 1); announced.add(id); degraded.push(id); }
      log?.warn('alert.snapshot-mode', { instrument: id });
    }
    // 提醒刪掉或停用的：拿掉標記。
    for (const id of [...snapshotModeSet]) if (!wanted.has(id)) { snapshotModeSet.delete(id); changed = true; }
    for (const id of [...announced]) if (!wanted.has(id)) announced.delete(id);
    for (const id of [...degradedSince.keys()]) if (!wanted.has(id)) degradedSince.delete(id);
    for (const id of [...gapSince.keys()]) if (!wanted.has(id)) gapSince.delete(id);
    for (const id of [...recheck.keys()]) if (!alerts.get(id)?.enabled) recheck.delete(id);
    if (changed) emitMode();
    // 交易日不同的分開說（標籤是那一檔的交易日）：同一天的「改用快照」與「恢復即時」才會互相蓋掉。
    for (const day of new Set([...degraded, ...recovered].map((id) => today(id)))) {
      const of = (ids: Iterable<InstrumentId>) => [...ids].filter((id) => today(id) === day);
      const tag = `alert-mode:${day ?? ''}`;
      const current = of(snapshotModeSet).sort();
      const back = of(recovered);
      if (of(degraded).length) {
        notice({ kind: 'notice', title: '到價提醒改用快照', body: `${symbolsOf(current)} 拿不到即時行情，提醒改用快照判斷，可能晚到（最多 30 分鐘）`, tag, url: '/' });
      } else if (back.length) {
        const rest = current.length ? `；${symbolsOf(current)} 仍用快照判斷` : '';
        notice({ kind: 'notice', title: current.length ? '到價提醒部分恢復即時' : '到價提醒恢復即時', body: `${symbolsOf(back)} 的提醒恢復即時判斷${rest}`, tag, url: '/' });
      }
    }
  };

  /**
   * 用快照判斷（4b 第 2 點；4c 補查用同一套比法）：還沒到的提醒，快照的當天最高（或最低）價比記下的更高（更低）而且碰到價位，
   * 或最新價已經在線的另一邊，就觸發並標明「快照」；記下的高點本來就碰過價位、新的又沒有更高的，看不出這段時間有沒有再碰到：
   * 標「判斷不了」（一天一次）、不觸發。比完把基準換成這一份快照的高低（下一次只看新的）。
   */
  const checkSnapshot = (
    record: AlertRecord, snapshot: Snapshot, day: TradingDay, via: AlertEvent['via'],
    extra: { unsureOnly?: boolean; gapFrom?: Micros; gapTo?: Micros } = {},
  ): boolean => {
    if (!record.enabled || record.level === undefined || record.lastTriggeredDay === day) return false;
    if (isDailyLevelCondition(record.condition) && record.levelDay !== day) return false;
    const up = isUpCondition(record.condition);
    const last = snapshot.last;
    if (record.side !== 'pending') {
      // 不知道邊的定邊；已經到的要先離開（最新價在線的這一邊）才開始看。
      if (last === undefined) return false;
      const met = reached(record.condition, record.level, last);
      if (record.side === 'met' && met) return false;
      record.side = met ? 'met' : 'pending';
      if (record.side === 'pending') setBase(record);
      persistState(record);
      return true;
    }
    const known = record.baseDay === day ? (up ? record.baseHigh : record.baseLow) : undefined;
    const extreme = up ? snapshot.high : snapshot.low;
    const newer = extreme !== undefined && (known === undefined || (up ? extreme > known : extreme < known));
    const byExtreme = newer && reached(record.condition, record.level, extreme);
    // unsureOnly：基準記在這段之中（中斷期間才設的），新的高低可能是設定之前的，只有最新價在線上才算碰到。
    const hit = (byExtreme && !extra.unsureOnly) || (last !== undefined && reached(record.condition, record.level, last));
    // 只看得出碰過、看不出幾點碰到：不編成交時間，價格寫快照的最新價。
    const base = {
      via, late: 'late' as const, ...(last === undefined ? {} : { price: last }),
      ...(extra.gapFrom === undefined ? {} : { gapFrom: extra.gapFrom }), ...(extra.gapTo === undefined ? {} : { gapTo: extra.gapTo }),
    };
    if (hit) { trigger(record, { kind: 'trigger', ...base }, day); return true; }
    let changed = false;
    if (((known !== undefined && reached(record.condition, record.level, known)) || byExtreme) && record.lastUnsureDay !== day) {
      trigger(record, { kind: 'unsure', ...base, late: 'unknown' }, day);
      changed = true;
    }
    // 基準換成這一份的高低。
    if (record.baseDay !== day || (snapshot.high !== undefined && snapshot.high !== record.baseHigh) || (snapshot.low !== undefined && snapshot.low !== record.baseLow)) {
      record.baseDay = day;
      if (snapshot.high !== undefined) record.baseHigh = snapshot.high;
      if (snapshot.low !== undefined) record.baseLow = snapshot.low;
      persistState(record);
      changed = true;
    }
    return changed;
  };

  const onSnapshots = (fresh?: ReadonlyMap<InstrumentId, Micros>) => {
    if (!market.mode) return;
    const now = systemNow();
    const changed: AlertRecord[] = [];
    // 破當日低／過當日高在等今天第一筆的：快照有今天的成交了就定價位（只有快照、沒有即時成交的那幾檔）
    for (const instrument of [...opening.keys()]) openLevels(instrument);
    for (const [instrument, list] of [...index]) {
      const day = today(instrument);
      if (day === undefined) continue;
      const mode = market.mode(instrument);
      noteMode(instrument, mode, now);
      // 這一份沒有這一檔（查到一半失敗）：不看，補比的記號也留著。
      const askedAt = fresh ? fresh.get(instrument) : now;
      if (askedAt === undefined) continue;
      // 看的是：現在不是即時、而且已經斷了 1 秒以上的（剛設好、訂閱還在等回應的那一瞬間不算），
      // 或接回即時之前斷過 1 秒以上、這一份是接回之後才查的。
      const since = gapSince.get(instrument);
      const gap = mode !== 'realtime' && since !== undefined && now - since >= GAP_CHECK_MICROS;
      const snapshot = todaySnapshot(instrument);
      if (!snapshot || snapshot.volume <= 0) continue;
      for (const record of [...list]) {
        const due = recheck.get(record.id);
        const owed = due !== undefined && askedAt >= due;
        if (!gap && !owed) continue;
        if (owed) recheck.delete(record.id);
        const side = record.side;
        try {
          if (checkSnapshot(record, snapshot, day, 'snapshot') && record.side !== side && record.enabled) changed.push(record);
        } catch (error) {
          log?.error('alert.snapshot-failed', error, { alert: record.id });
        }
      }
      // 下一筆即時成交看那一檔全部（邊可能變了）。
      lastPrice.delete(instrument);
    }
    if (changed.length) emitChange({ alerts: changed.map(alertView), deleted: [] });
  };

  // ---- 4c 斷線與補查 ----

  const outageView = (o: OutageState): AlertOutage => {
    const { armed: _a, known: _k, waiting: _wt, cause: _c, ended: _e, sentTo: _s, wokeAt: _w, inSession: _i, quiet: _q, tag: _t, ...view } = o;
    return { ...view };
  };

  const startOutage = (t: OutageTrack, day: TradingDay, from: Micros, now: Micros, how: { restart: boolean; slept: boolean; inSession: boolean }): OutageState => {
    const n = (t.count.get(day) ?? 0) + 1;
    t.count.set(day, n);
    // 別的市場正斷著的、或同一次 tick 開始的，是同一次。
    if (causeAt !== now) { cause++; causeAt = now; }
    const same = tracks.find((x) => x.outage)?.outage!.cause ?? cause;
    const armed = new Map<string, number>();
    const known = new Set<AlertRecord>();
    for (const record of alerts.values()) if (record.enabled && trackOf(record.instrument) === t) known.add(record);
    // 還在等快照對價位的、等第一筆的不算：價位是之後才定的。
    for (const list of index.values()) for (const record of list) if (known.has(record) && record.side === 'pending') armed.set(record.id, baseSeq.get(record.id) ?? 0);
    const o: OutageState = {
      tradingDay: day, index: n, from, restart: how.restart, slept: how.slept, pushed: 'none', armed, known, waiting: [...known].some((r) => waitsReference(r, t)), sentTo: new Set(), inSession: how.inSession, quiet: false, cause: same,
      ...(t.id ? { market: t.id } : {}), tag: `alert-outage:${t.id ? `${t.id}:` : ''}${day}:${n}`,
      ...(how.slept ? { wokeAt: now } : {}),
    };
    t.outage = o;
    outageLog.push(o);
    while (outageLog.length > OUTAGES_KEPT) outageLog.shift();
    log?.warn('alert.outage-start', { ...marketOf(t), index: n, restart: how.restart, slept: how.slept });
    return o;
  };
  /** log 裡寫哪個市場（主要市場的不寫）。 */
  const marketOf = (t: OutageTrack) => (t.id ? { market: t.id } : {});

  /** 斷了 30 秒還沒接回：推「行情中斷，提醒暫停」（一天最多 6 段）。記下送到了哪幾台（接回時那幾台推「恢復」）。 */
  const announce = (t: OutageTrack, o: OutageState) => {
    const count = t.notices.get(o.tradingDay) ?? 0;
    if (count >= OUTAGE_NOTICES_PER_DAY) {
      o.quiet = true;
      log?.info('alert.outage-quiet', { ...marketOf(t), index: o.index });
      return;
    }
    t.notices.set(o.tradingDay, count + 1);
    o.pushed = 'notice';
    const { tag } = o;
    notice(
      { kind: 'notice', title: '行情中斷，到價提醒暫停', body: `${hhmm(o.from)} 起收不到行情，接回後會補查這段時間`, tag, url: '/' },
      { key: tag },
      (d) => { if (d.sent) o.sentTo.add(d.deviceId); },
    );
  };

  /**
   * 接回：推過「中斷」的，送到了的那幾台推「恢復」，還沒送到的取消重送、和其他台一起改送合成的一則「行情曾中斷 X 分鐘」；
   * 沒推過的：盤中重開的一律推一則「伺服器重開過」（停著的那段看不出多久，每一次都代表提醒停過），其他斷了 30 秒以上、
   * 有一段在盤中的（例如電腦睡著，斷的時候推不出去）推合成的那一則。都算在一天 6 段裡。然後補查（不設最短長度）。
   * 拖過換日才接回的：前一天那段補查不了，內文不寫「正在補查」，補查那邊記「沒補查到」。
   * told：同一刻接回的別的市場已經推過了（來源是同一個），這裡不再推一次。回傳推過了沒有。
   */
  const endOutage = (t: OutageTrack, o: OutageState, now: Micros, told: boolean): boolean => {
    o.to = now;
    o.ended = `${o.cause}:${o.tradingDay}`;
    t.outage = undefined;
    const { tag } = o;
    const minutes = Math.max(1, Math.round((now - o.from) / 60_000_000));
    const span = `${hhmm(o.from)}～${hhmm(now)}`;
    const tail = t.tradingDay() === o.tradingDay ? '，正在補查這段時間' : '';
    const merged: AlertPayload = o.restart
      ? { kind: 'notice', title: '伺服器重開過，到價提醒暫停過', body: `伺服器重開，到價提醒暫停到 ${hhmm(now)}；已經接回${tail}`, tag, url: '/' }
      : { kind: 'notice', title: `行情曾中斷 ${minutes} 分鐘`, body: `${span} 收不到行情、到價提醒暫停；已經接回${tail}`, tag, url: '/' };
    if (o.pushed === 'notice') {
      cancelNotice?.(tag);
      // 還沒接上推播、排著沒送的「中斷」：拿掉（改送合成的那一則）。
      for (let i = waitingNotices.length - 1; i >= 0; i--) if (waitingNotices[i]![1]?.key === tag) waitingNotices.splice(i, 1);
      const sentTo = [...o.sentTo];
      if (sentTo.length) notice({ kind: 'notice', title: '行情恢復，到價提醒繼續', body: `中斷 ${minutes} 分鐘（${span}）${tail}`, tag, url: '/' }, { only: sentTo });
      notice(merged, { except: sentTo });
      told = true;
    } else if (!told && !o.quiet && o.inSession && watchingIn(t) && (o.restart || now - o.from >= OUTAGE_NOTICE_MICROS)) {
      const count = t.notices.get(o.tradingDay) ?? 0;
      if (count < OUTAGE_NOTICES_PER_DAY) {
        t.notices.set(o.tradingDay, count + 1);
        o.pushed = 'merged';
        notice(merged);
        told = true;
      } else {
        log?.info('alert.outage-quiet', { ...marketOf(t), index: o.index });
      }
    }
    log?.info('alert.outage-end', { ...marketOf(t), index: o.index, seconds: Math.round((now - o.from) / 1_000_000), pushed: o.pushed, restart: o.restart });
    // 接回時還沒到的那幾條：接回之後第一筆成交觸發的標晚到（補查查到了就拿掉）。
    const gap = { ...(o.restart ? {} : { from: o.from }), to: now };
    for (const [id, list] of index) if (trackOf(id) === t) for (const record of list) if (record.side === 'pending') lateFirst.set(record.id, gap);
    queueRecheck(t, o);
    return told;
  };

  /** 只記、不推地結束一段（換日了，前一天的那段補查不了）。 */
  const closeOutage = (t: OutageTrack, o: OutageState, now: Micros) => {
    o.to = now;
    o.ended = `${o.cause}:${o.tradingDay}`;
    t.outage = undefined;
    log?.info('alert.outage-end', { ...marketOf(t), index: o.index, seconds: Math.round((now - o.from) / 1_000_000), pushed: o.pushed, restart: false });
    queueRecheck(t, o);
  };

  /** 排進補查：正在補查的話，等它做完，排著的幾段併成一次。 */
  const queueRecheck = (t: OutageTrack, o: OutageState) => {
    t.queue.push(o);
    pumpRecheck(t);
  };
  /** 那個市場的清單還沒好的先排著，每次 tick 再看；接回 READY_WAIT_MICROS 之後還沒好就不等了（查不到的照樣寫「沒補查到」）。 */
  const canRecheck = (t: OutageTrack) => t.queue.length > 0 && (!t.ready || t.ready() || systemNow() - t.queue[0]!.to! >= READY_WAIT_MICROS);
  const pumpRecheck = (t: OutageTrack) => {
    if (t.rechecking || !canRecheck(t)) return;
    t.rechecking = true;
    track((async () => {
      try {
        while (canRecheck(t)) await recheckOutages(t, t.queue.splice(0));
      } catch (error) {
        log?.error('alert.backfill-failed', error);
      } finally {
        t.rechecking = false;
      }
    })());
  };

  /**
   * 看行情有沒有中斷（4c 第 1 點，每次 tick）：每個市場照自己的時段看，那個市場有在盯的提醒時才看。三種開頭：
   * - 伺服器重開：載入時有在盯的提醒、第一次看時今天已經開過盤（盤中、段與段中間或收盤後）就算一段，從重開那一刻開始，用存起來的基準補查。
   * - 電腦睡著：兩次 tick 隔太久，睡著的那段蓋到盤中（醒來時是盤中、前一次是盤中，或醒來時一段收完了而前一次不是在那之後），
   *   從前一次開始（最早算到那之後的第一次開盤）。前一次是前一天的盤中的，記成前一天的一段（補查不了，記「沒補查到」）；
   *   今天開盤之後才醒的，另外從今天開盤算一段，照常推、照常補查。
   *   醒來之後 💡 10 秒內不推「中斷」、也不算接回（等來源回報）。
   * - 盤中來源不是連著的。
   * 來源連著（醒來的還要過了那 10 秒）就算接回。斷線之後過了收盤也等到接回才結束（推過「中斷」的一定推「恢復」）。
   * 斷著的時候換日、而且已經開過盤（期貨 15:00；睡過開盤、兩段中間或收盤後才醒的也算）：前一天那段記到這裡，新的一天從開盤接著算。
   */
  const trackOutage = () => {
    if (!market.phase || !market.connected) return;
    const now = systemNow();
    const previous = lastTickAt;
    lastTickAt = now;
    const connected = market.connected();
    const slept = previous !== undefined && now - previous >= sleepGap;
    const ending: [OutageTrack, OutageState][] = [];
    for (const t of tracks) if (trackMarket(t, now, previous, connected, slept)) ending.push([t, t.outage!]);
    // 一起接回的只推一次：推過「中斷」的先（它的「恢復」一定要推），再來是斷最久的
    ending.sort(([, a], [, b]) => Number(b.pushed === 'notice') - Number(a.pushed === 'notice') || a.from - b.from);
    let told = false;
    for (const [t, o] of ending) told = endOutage(t, o, now, told);
    for (const t of tracks) { pumpRecheck(t); t.hours?.tick(now, previous, connected, slept); }
  };

  /** 看一個市場（trackOutage）；回傳這一段是不是接回了。 */
  const trackMarket = (t: OutageTrack, now: Micros, previous: Micros | undefined, connected: boolean, slept: boolean): boolean => {
    const { lastPhase: prevPhase, lastDay: prevDay } = t;
    const phase = t.phase();
    const day = t.tradingDay();
    t.lastPhase = phase;
    t.lastDay = day;
    const opened = phase === 'open' || phase === 'break' || phase === 'post';
    const sameDay = prevDay === day;
    const watched = watchingIn(t);
    const openAt = (since: Micros) => t.openAt(since) ?? since;
    if (!t.outage && day !== undefined && watched) {
      if (t.restartPending && opened) {
        startOutage(t, day, now, now, { restart: true, slept: false, inSession: phase === 'open' });
      } else if (slept && prevPhase === 'open' && prevDay !== undefined && !sameDay) {
        const before = startOutage(t, prevDay, previous!, now, { restart: false, slept: true, inSession: true });
        if (opened) {
          // 今天開盤之後才醒：前一天那段只記「沒補查到」（不推合成的那一則），今天從開盤另算一段，照常推、照常補查。
          closeOutage(t, before, now);
          startOutage(t, day, t.openAt(previous!) ?? now, now, { restart: false, slept: true, inSession: true });
        }
      } else if (slept && (phase === 'open' || (prevPhase === 'open' && sameDay) || (opened && !(prevPhase === phase && sameDay)))) {
        startOutage(t, day, Math.max(previous!, openAt(previous!)), now, { restart: false, slept: true, inSession: true });
      } else if (phase === 'open' && !connected) {
        startOutage(t, day, now, now, { restart: false, slept: false, inSession: true });
      }
    } else if (t.outage && slept) {
      t.outage.slept = true;
      t.outage.wokeAt = now;
    }
    if (day !== undefined) t.restartPending = false;
    const before = t.outage;
    if (before && day !== undefined && before.tradingDay !== day && opened) {
      // 斷著換日、新的一天已經開過盤（換日就開盤的市場、換日之後一路斷到開盤的，或斷著又睡過開盤）：前一天那段補查不了，今天的從開盤算、照樣要補查。
      // 推過的那一則接著算（恢復時推給同樣那幾台）；伺服器重開之後還沒接回過的，接回時照樣說重開過。
      closeOutage(t, before, now);
      const next = startOutage(t, day, openAt(previous ?? now), now, { restart: before.restart, slept: before.slept, inSession: true });
      Object.assign(next, { pushed: before.pushed, sentTo: before.sentTo, tag: before.tag, wokeAt: before.wokeAt });
    }
    const o = t.outage;
    if (!o) return false;
    if (phase === 'open') o.inSession = true;
    const settled = o.wokeAt === undefined || now - o.wokeAt >= WAKE_SETTLE_MICROS;
    if (connected && settled) return true;
    // 別的市場這次已經推過「中斷」的不再推（來源是同一個）
    if (o.pushed === 'none' && !o.quiet && !connected && settled && phase === 'open' && watched && now - o.from >= OUTAGE_NOTICE_MICROS
      && !tracks.some((x) => x.outage?.pushed === 'notice')) announce(t, o);
    return false;
  };

  /**
   * 沒補查到（4c 第 3 點）：寫一筆紀錄（沒有哪一條）、推一則。一天共用一個 tag，內文寫今天沒補查到幾段、最近一段的時段。
   */
  /** 推過「沒補查到」的那幾次接回（只留最近的）。來源是同一個，一起接回、兩個市場都查不到的只推一次，紀錄照樣各記一筆。 */
  const missedTold = new Set<string>();
  const noBackfill = async (t: OutageTrack, day: TradingDay, batch: readonly OutageState[], from: Micros | undefined, to: Micros | undefined) => {
    const now = systemNow();
    const count = (t.missed.get(day) ?? 0) + 1;
    t.missed.set(day, count);
    // 一天只推前 💡 6 則（共用一個 tag，手機上本來就只留最後一則），之後的只記。
    const quiet = count > BACKFILL_NOTICES_PER_DAY || batch.every((o) => missedTold.has(o.ended!));
    if (!quiet) for (const o of batch) missedTold.add(o.ended!);
    while (missedTold.size > OUTAGES_KEPT) missedTold.delete(missedTold.values().next().value!);
    const pending: Omit<AlertEvent, 'id'> = {
      tradingDay: day, kind: 'noBackfill', recvTs: now, late: 'unknown', via: 'backfill', push: quiet ? 'none' : 'pending', createdAt: now,
      ...(from === undefined ? {} : { gapFrom: from }), ...(to === undefined ? {} : { gapTo: to }),
    };
    let id = -1;
    try { id = await storage.recordAlertEvent(pending, undefined); } catch (error) { log?.error('alert.record-failed', error, { kind: 'noBackfill' }); }
    const event: AlertEvent = { ...pending, id };
    if (id >= 0) emitEvent(event);
    if (quiet) { log?.info('alert.backfill-quiet', { count }); return; }
    send(noBackfillPayload(event, count, t), event);
  };

  /**
   * 接回後補查（4c 第 2、3 點）：還沒到的那幾條所在的那幾檔查一次快照（💡 10 秒沒回、查詢停掉、一天超過 💡 20 次就算沒補查到），
   * 用快照的當天最高、最低價和存的基準比（重開的也一樣），比法和快照判斷同一套（checkSnapshot）。這段中斷之中才設、改過的，
   * 新的高低可能是設定之前的：只有最新價在線上才觸發，其他的最多標「判斷不了」。排著的幾段併成一次（時段從最早到最晚）。
   * 10 秒之後才回來的快照照樣併進快照（4b 照一般的快照處理），不再補查。
   */
  const recheckOutages = async (t: OutageTrack, batch: OutageState[]) => {
    const day = t.tradingDay();
    // 停著等查快照的（refreshExtreme）不比：價位還沒對好，放開時自己判斷查詢期間的成交
    const eligible = (record: AlertRecord) => record.enabled && record.level !== undefined && record.side === 'pending' && !refreshing.has(record.id)
      && record.lastTriggeredDay !== today(record.instrument) && !(isDailyLevelCondition(record.condition) && record.levelDay !== today(record.instrument));
    // 拖過換日才接回的：前一天那段補查不了（斷線那一刻有在盯的才記）。
    const stale = batch.filter((o) => o.tradingDay !== day);
    if (stale.length) {
      if (stale.some((o) => o.restart || o.armed.size || o.waiting)) {
        for (const o of stale) o.backfill = 'missed';
        await noBackfill(t, stale[0]!.tradingDay, stale, stale[0]!.restart ? undefined : stale[0]!.from, stale.at(-1)!.to);
      } else {
        for (const o of stale) o.backfill = 'skipped';
      }
      batch = batch.filter((o) => o.tradingDay === day);
      if (!batch.length) return;
    }
    // 前一天的拿掉之後才算這一次的時段：今天那一段從今天開盤算，不接到前一天的。
    const last = batch.at(-1)!;
    const gapFrom = batch.some((o) => o.restart) ? undefined : batch[0]!.from;
    const gapTo = last.to;
    const extra = { ...(gapFrom === undefined ? {} : { gapFrom }), ...(gapTo === undefined ? {} : { gapTo }) };
    const finish = (result: 'done' | 'missed' | 'skipped') => { for (const o of batch) o.backfill = result; };
    const list = day === undefined ? [] : [...alerts.values()].filter((r) => trackOf(r.instrument) === t && eligible(r));
    // 還在等參考價的：本來就在盯的算沒補查到。
    const unknown = [...alerts.values()].some((r) => waitsReference(r, t) && batch.some((o) => o.known.has(r)));
    if (!list.length && day !== undefined && unknown) {
      finish('missed');
      await noBackfill(t, day, batch, gapFrom, gapTo);
      return;
    }
    if (!list.length || day === undefined) { finish('skipped'); return; }
    const instruments = [...new Set(list.map((r) => r.instrument))].sort();
    const used = t.backfills.get(day) ?? 0;
    let answer: BackfillAnswer | undefined;
    if (used >= BACKFILLS_PER_DAY) {
      log?.warn('alert.backfill-over-limit', { index: last.index });
    } else {
      t.backfills.set(day, used + 1);
      let handle: unknown;
      try {
        const { backfill } = options;
        const query = (ids: InstrumentId[]) => (backfill
          ? backfill(ids).catch((error: unknown) => { log?.error('alert.backfill-failed', error); return undefined; })
          : Promise.resolve(undefined));
        const late = new Promise<undefined>((resolve) => { handle = timers.setTimeout(() => resolve(undefined), options.backfillTimeoutMs ?? BACKFILL_TIMEOUT_MS); });
        answer = await Promise.race([query(instruments), late]);
      } finally {
        if (handle !== undefined) timers.clearTimeout(handle);
      }
    }
    const changed: AlertRecord[] = [];
    if (answer && t.tradingDay() === day) {
      for (const record of list) {
        if (!answer.answered.has(record.instrument)) continue;
        // 等的時候改過、刪掉、觸發了的不比（改過的是新的一條，基準是之後才記的）。
        if (alerts.get(record.id) !== record || !eligible(record)) continue;
        const snapshot = todaySnapshot(record.instrument);
        // 今天還沒成交（來源回的是前一天的）：碰不到價位，算查到了。
        if (!snapshot || snapshot.volume <= 0) continue;
        // 4b 的補比記號：這一份是接回之後才查的，一起比過了。
        const due = recheck.get(record.id);
        const askedAt = answer.fresh.get(record.instrument);
        if (due !== undefined && askedAt !== undefined && askedAt >= due) recheck.delete(record.id);
        const side = record.side;
        const seq = baseSeq.get(record.id) ?? 0;
        const unsureOnly = !batch.some((o) => o.armed.get(record.id) === seq);
        try {
          const touched = checkSnapshot(record, snapshot, snapshot.tradingDay, 'backfill', { ...extra, unsureOnly });
          if (touched && record.side !== side && record.enabled) changed.push(record);
        } catch (error) {
          log?.error('alert.backfill-check-failed', error, { alert: record.id });
        }
        lastPrice.delete(record.instrument);
      }
    }
    if (changed.length) emitChange({ alerts: changed.map(alertView), deleted: [] });
    // 補查查到的那幾檔（和沒有還沒到的提醒、不用查的）：中斷期間越過的已經比過了，之後的第一筆成交不再標晚到。
    // 沒查到的留著（接回之後第一筆越過的可能是中斷期間就到了）。
    for (const [id, gap] of [...lateFirst]) {
      const instrument = alerts.get(id)?.instrument;
      if (instrument !== undefined && trackOf(instrument) !== t) continue;
      if (gap.to === gapTo && (instrument === undefined || answer?.answered.has(instrument) || !instruments.includes(instrument))) lateFirst.delete(id);
    }
    // 等到期限清單還是沒好：快照還認不得這一天的，回來了也沒比到。等的時候換了日：上面整段沒比。
    const missed = !answer || t.tradingDay() !== day || unknown || t.ready?.() === false || instruments.some((id) => !answer.answered.has(id));
    finish(missed ? 'missed' : 'done');
    log?.info('alert.backfill', { ...marketOf(t), index: last.index, outages: batch.length, instruments: instruments.length, missed });
    if (missed) await noBackfill(t, day, batch, gapFrom, gapTo);
  };

  const applyOne = async (envelope: AlertEnvelope): Promise<AlertResult> => {
    if (!isValidId(envelope?.opId) || !isValidId(envelope.deviceId)) return { ok: false, code: 'badOpId' };
    const done = await storage.alertOp(envelope.opId);
    if (done) return done;
    const now = systemNow();
    const prepared = prepare(envelope.command, now);
    // 設提醒時一台訂了推播的裝置都沒有：畫面先警告（4b 第 5 點）。查不到就不警告。
    if (prepared.result.ok && prepared.upsert?.enabled && !prepared.previous?.enabled && storage.pushSubscriptions) {
      const devices = await storage.pushSubscriptions().catch(() => undefined);
      if (devices && !devices.length) prepared.result.notes.push('noPushDevice');
    }
    // 先改記憶體、同一刻送出寫入（之後的邊的寫入排在它後面）；寫不進去就改回來。
    const instrument = prepared.upsert?.instrument ?? prepared.previous?.instrument;
    // 破當日低／過當日高剛設好、重新啟用：放進索引之前先停著，查一次快照對好價位再判斷（refreshExtreme）
    const u = prepared.upsert;
    const refresh = !!options.backfill && !!u?.enabled && isDayExtremeCondition(u.condition) && u.side !== 'met'
      && (!prepared.previous?.enabled || prepared.previous.value !== u.value);
    const token = refresh ? holdExtreme([u!.id]) : 0;
    if (prepared.upsert) alerts.set(prepared.upsert.id, prepared.upsert);
    if (prepared.deleteId !== undefined) alerts.delete(prepared.deleteId);
    if (instrument !== undefined) rebuild(instrument);
    try {
      await storage.commitAlert({ opId: envelope.opId, deviceId: envelope.deviceId, result: prepared.result, upsert: prepared.upsert && clone(prepared.upsert), deleteId: prepared.deleteId });
    } catch (error) {
      if (prepared.upsert) {
        if (prepared.previous) alerts.set(prepared.previous.id, prepared.previous); else alerts.delete(prepared.upsert.id);
      } else if (prepared.previous) {
        alerts.set(prepared.previous.id, prepared.previous);
      }
      if (refresh && refreshing.get(u!.id)?.token === token) refreshing.delete(u!.id);
      if (instrument !== undefined) rebuild(instrument);
      throw error;
    }
    if (!prepared.result.ok) {
      if (refresh && refreshing.get(u!.id)?.token === token) { refreshing.delete(u!.id); rebuild(u!.instrument); }
      log?.info('alert.rejected', { code: prepared.result.code });
      return prepared.result;
    }
    log?.info('alert.command', { op: (envelope.command as { op: string }).op, alert: (envelope.command as { alertId: string }).alertId, instrument });
    emitChange({ alerts: prepared.upsert ? [alertView(prepared.upsert)] : [], deleted: prepared.deleteId !== undefined ? [prepared.deleteId] : [] });
    if (refresh) refreshExtreme(u!.instrument, [u!.id], token);
    return prepared.result;
  };

  for (const t of tracks) if (t.extended) t.hours = hoursWatch(t, t.extended);

  return {
    async load() {
      alerts.clear();
      index.clear();
      opening.clear();
      levelAt.clear();
      refreshing.clear();
      lastPrice.clear();
      for (const record of await storage.loadAlerts()) alerts.set(record.id, record);
      for (const instrument of new Set([...alerts.values()].map((a) => a.instrument))) rebuild(instrument);
      // 伺服器重開也算一段中斷（4c 第 2 點）：有在盯的提醒的話，第一次 tick 看今天開盤了沒有。
      for (const t of tracks) { t.restartPending = watchingIn(t); t.hours?.loaded(); }
      log?.info('alert.loaded', { alerts: alerts.size });
    },

    async start(next, cancel) {
      // 先接上：之後才觸發的直接送；重開前的「待送」讀出來之後，這次啟動送過的（sending）跳過，不送兩次。
      // 讀不到（儲存出錯）也照樣接上、送排著的，不會之後每次觸發都卡在 waiting。
      notifier = next;
      cancelNotice = cancel;
      try {
        const now = systemNow();
        for (const event of await storage.pendingAlertEvents()) {
          if (sending.has(event.id) || waiting.some(([, e]) => e.id === event.id)) continue;
          if (event.kind === 'noBackfill' && event.createdAt >= now - RESEND_WITHIN_MICROS) {
            send(noBackfillPayload(event), event);
          } else if (event.createdAt >= now - RESEND_WITHIN_MICROS && event.alertId !== undefined && event.instrument !== undefined && event.condition !== undefined) {
            // 寫好紀錄、還沒送出就停掉的：補送一次（同一個 tag，手機上和原本的合成一則）。
            log?.info('alert.resend', { alert: event.alertId });
            const value = event.value ?? alerts.get(event.alertId)?.value ?? event.level ?? 0;
            send(payloadFor({ id: event.alertId, instrument: event.instrument, condition: event.condition, value }, event), event);
          } else {
            await storage.setAlertEventPush(event.id, 'failed');
            log?.warn('alert.resend-expired', { alert: event.alertId });
            emitEvent({ ...event, push: 'failed' });
          }
        }
      } finally {
        for (const [payload, event] of waiting.splice(0)) send(payload, event);
        for (const [payload, target, onDevice] of waitingNotices.splice(0)) notice(payload, target, onDevice);
      }
    },

    list: () => [...alerts.values()].map(alertView),
    events: () => storage.alertEvents(systemNow() - EVENTS_DAYS * 24 * 3600 * 1_000_000, EVENTS_LIMIT),

    apply(envelope) {
      const run = commands.then(() => applyOne(envelope));
      commands = run.catch(() => undefined);
      return run;
    },

    onTrade,
    onDay,
    onReferences,
    reassignDay,

    onChange(listener) {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    },
    onEvent(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    instruments: () => [...enabledInstruments()].sort(),
    tick,
    onSnapshots,
    onLiveMode: (instrument, mode) => { if (index.has(instrument)) noteMode(instrument, mode, systemNow()); },
    snapshotMode: () => [...snapshotModeSet].sort(),
    onMode(listener) {
      modeListeners.add(listener);
      return () => modeListeners.delete(listener);
    },
    received(deviceId, eventId, at) {
      const timing = timings.get(eventId);
      if (!timing) return;
      const entry = timing.devices.find((d) => d.deviceId === deviceId);
      if (entry) entry.receivedAt ??= at; else timing.devices.push({ deviceId, receivedAt: at });
    },
    timings: () => [...timings.values()].map((t) => ({ ...t, devices: t.devices.map((d) => ({ ...d })) })),
    outages: () => outageLog.map(outageView),

    async idle() {
      await commands;
      while (inflight.size) await Promise.allSettled([...inflight]);
    },
  };
}
