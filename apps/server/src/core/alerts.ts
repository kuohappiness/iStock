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
// - log 只寫提醒的 id、商品代碼與原因，不寫價位與成交價（docs/tasks/skeleton.md〈共同規則〉）。
import {
  alertTag, alignPrice, CHANGE_BP_MAX, CHANGE_BP_MIN, changeLevel, countsForAlert, formatBp, formatPrice, isAlertCondition, isChangeCondition,
  isUpCondition, microsToLocalText, parseInstrumentId, reached, step, tickRule, unreachableToday,
} from '@istock/model';
import type {
  Alert, AlertChange, AlertCommand, AlertEvent, AlertNote, AlertResult, Instrument, InstrumentDay, InstrumentId, Micros, Snapshot, Trade, TradingDay,
} from '@istock/model';
import type { Storage } from '../storage/storage.ts';
import type { AlertRecord } from '../storage/userdata-db.ts';
import { ALERT_LIMITS, isValidId, isValidInstrument } from '../storage/userdata-db.ts';
import type { Logger } from './log.ts';

/** 💡 重開時多久以內的「待送」補送；觸發後送不出去的也重送到這麼久（系統時鐘，微秒）。 */
export const RESEND_WITHIN_MICROS = 5 * 60 * 1_000_000;
/** 💡 拿不到即時訂閱多久（只算盤中、來源連著的時間）推「改用快照」。 */
export const SNAPSHOT_NOTICE_MICROS = 60 * 1_000_000;
/** 💡 同一檔一天最多推幾次「改用快照」。 */
export const SNAPSHOT_NOTICES_PER_DAY = 2;
/** 💡 不同商品的提醒最多佔即時訂閱額度的幾成。 */
export const ALERT_QUOTA_SHARE = 0.5;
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
  tradingDay(): TradingDay | undefined;
  instrument(id: InstrumentId): Instrument | undefined;
  instrumentDay(id: InstrumentId): InstrumentDay | undefined;
  snapshot(id: InstrumentId): Snapshot | undefined;
  /** 那一檔現在是即時訂閱還是快照（沒人要是 undefined；4b）。沒有就不看模式。 */
  mode?(id: InstrumentId): 'realtime' | 'snapshot' | undefined;
  /** 現在是盤中而且來源連著（「改用快照」只在這時計時）。 */
  watching?(): boolean;
}

/** 推播的內容（還沒加密）：標題是代號與名稱，內文是條件與觸發的價格、時間；tag 讓重送合成一則。 */
export interface AlertPayload {
  /** alert：一條提醒的紀錄；notice：狀態通知（改用快照、恢復即時）。 */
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

/** 送出一則推播給每一台訂了推播的裝置；retryUntil 之前送不出去的重送（系統時鐘，微秒）。 */
export type AlertNotifier = (payload: AlertPayload, retryUntil: Micros, onDevice?: (device: DeliveryDevice) => void) => Promise<AlertDelivery>;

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
  log?: Logger | undefined;
}

export interface AlertService {
  /** 從資料庫讀進來（啟動時，換日之後）。 */
  load(): Promise<void>;
  /** 接上送推播的那一邊，補送重開前「待送」的（5 分鐘內）、更早的改成「沒送到」。 */
  start(notifier: AlertNotifier): Promise<void>;
  list(): Alert[];
  /** 最近 7 天的紀錄（新的在前）。 */
  events(): Promise<AlertEvent[]>;
  apply(envelope: AlertEnvelope): Promise<AlertResult>;
  /** 收到一筆成交（匯流排收到的那一刻，快照更新之後）。 */
  onTrade(trade: Trade): void;
  /** 換日、或當天的商品資料與參考價載入之後。 */
  onDay(day: TradingDay): void;
  /** 提醒改了（指令、觸發時停用）：推給連著的裝置。 */
  onChange(listener: (change: AlertChange) => void): () => void;
  /** 多了一筆紀錄。 */
  onEvent(listener: (event: AlertEvent) => void): () => void;
  /** 有啟用的提醒的那幾檔（4b 訂閱用）。 */
  instruments(): InstrumentId[];
  /** 核心的 tick：看哪幾檔拿不到即時訂閱（4b 第 1 點）。 */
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

/** 條件寫成給人看的字（通知的內文、畫面共用的寫法）。 */
export function describeCondition(alert: Pick<Alert, 'condition' | 'value'>, decimals: number, level?: number): string {
  const fmt = (p: number) => formatPrice(p, decimals);
  switch (alert.condition) {
    case 'price.gte': return `漲到 ${fmt(alert.value)}`;
    case 'price.lte': return `跌到 ${fmt(alert.value)}`;
    case 'change.gte': return `漲幅到 +${formatBp(alert.value)}${level === undefined ? '' : `（${fmt(level)}）`}`;
    case 'change.lte': return `跌幅到 −${formatBp(alert.value)}${level === undefined ? '' : `（${fmt(level)}）`}`;
  }
}

export function createAlertService(options: AlertServiceOptions): AlertService {
  const { storage, market, systemNow, log } = options;
  const alerts = new Map<string, AlertRecord>();
  /** 每一檔啟用、有價位的提醒，照價位排好（二分找用）。 */
  const index = new Map<InstrumentId, AlertRecord[]>();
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
  /** 今天推過幾次「改用快照」。 */
  const noticeCount = new Map<InstrumentId, number>();
  let modeDay: TradingDay | undefined;
  let lastModeCheck = -Infinity;
  /** 有啟用的提醒的那幾檔（上一次告訴核心的）。 */
  let lastInstruments = '';
  const timings = new Map<number, AlertTiming>();
  const inflight = new Set<Promise<unknown>>();

  const track = <T>(promise: Promise<T>): Promise<T> => {
    inflight.add(promise);
    void promise.finally(() => inflight.delete(promise)).catch(() => undefined);
    return promise;
  };

  const today = () => market.tradingDay();
  const venueOf = (id: InstrumentId) => parseInstrumentId(id).venue;

  /** 今天的快照（別天的不算）。 */
  const todaySnapshot = (id: InstrumentId): Snapshot | undefined => {
    const s = market.snapshot(id);
    const day = today();
    return s && day !== undefined && s.tradingDay === day ? s : undefined;
  };
  const referenceOf = (id: InstrumentId): number | undefined => {
    const s = todaySnapshot(id);
    if (s && s.referencePrice > 0) return s.referencePrice;
    const d = market.instrumentDay(id);
    return d && d.tradingDay === today() && d.referencePrice > 0 ? d.referencePrice : undefined;
  };
  /** 現在的價格：今天有成交用成交價，還沒成交用參考價，都沒有是 undefined。 */
  const priceNow = (id: InstrumentId): number | undefined => todaySnapshot(id)?.last ?? referenceOf(id);

  const rebuild = (instrument: InstrumentId) => {
    const list = [...alerts.values()].filter((a) => a.instrument === instrument && a.enabled && a.level !== undefined);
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

  /** 邊變成「還沒到」的那一刻：記下補查的基準（今天的交易日、當天已知的高低）。 */
  const setBase = (record: AlertRecord) => {
    const day = today();
    const s = todaySnapshot(record.instrument);
    if (day === undefined) { delete record.baseDay; delete record.baseHigh; delete record.baseLow; return; }
    recheck.delete(record.id);
    record.baseDay = day;
    if (s?.high !== undefined) record.baseHigh = s.high; else delete record.baseHigh;
    if (s?.low !== undefined) record.baseLow = s.low; else delete record.baseLow;
  };

  /**
   * 照現在的價格定邊（設定、改價位、重新啟用、漲跌幅換日換算時）。漲跌幅的順便照今天的參考價換算價位；還沒有參考價時沒有價位、
   * 邊是不知道。回傳現在的價格（定邊用的那一個）。
   */
  const arm = (record: AlertRecord, notes: AlertNote[]): number | undefined => {
    const day = today();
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

  const payloadFor = (record: Pick<AlertRecord, 'id' | 'instrument' | 'condition' | 'value'>, event: AlertEvent): AlertPayload => {
    const info = market.instrument(record.instrument);
    const decimals = info?.priceDecimals ?? 2;
    const title = info ? `${info.symbol} ${info.name}` : parseInstrumentId(record.instrument).symbol;
    const parts = [describeCondition(record, decimals, event.level)];
    if (event.kind === 'unsure') parts.push('判斷不了這段時間有沒有碰到');
    if (event.price !== undefined && event.via === 'trade') parts.push(`成交 ${formatPrice(event.price, decimals)}`);
    if (event.price !== undefined && event.via !== 'trade') parts.push(`現價 ${formatPrice(event.price, decimals)}`);
    if (event.tradeTs !== undefined) parts.push(microsToLocalText(event.tradeTs, venueOf(record.instrument)).slice(11, 19));
    if (event.via === 'snapshot') parts.push('快照判斷，最多晚 30 分鐘');
    else if (event.late === 'late') parts.push('晚到');
    return {
      kind: 'alert', title, body: parts.join('，'), tag: alertTag(record.id, event.tradingDay), instrument: record.instrument,
      url: `/?instrument=${encodeURIComponent(record.instrument)}`, ...(event.id >= 0 ? { eventId: event.id } : {}),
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

  /** 狀態通知（改用快照、恢復即時）：沒有紀錄，送不出去的照樣重送到 5 分鐘。 */
  const notice = (payload: AlertPayload) => {
    const deliver = notifier;
    if (!deliver) return;
    track(deliver(payload, systemNow() + RESEND_WITHIN_MICROS).then(
      (result) => { if (!result.sent) log?.warn('alert.notice-not-sent'); },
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
  }

  /** 觸發：同一個交易寫紀錄、停用一次性的、記下最後觸發的交易日；寫好才送推播。判斷不了的只記下今天標過、寫紀錄、送推播。 */
  const trigger = (record: AlertRecord, hit: Hit, day: TradingDay) => {
    const now = systemNow();
    if (hit.kind === 'trigger') {
      record.side = 'met';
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
      ...(record.level === undefined ? {} : { level: record.level }),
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

  const tradeHit = (trade: Trade): Hit => ({
    kind: 'trigger', ts: trade.ts, price: trade.price, via: 'trade', late: 'no', ...(trade.recvTs === undefined ? {} : { recvTs: trade.recvTs }),
  });

  /** 晚到的舊成交：還沒到、今天還沒響過、這一筆到了價位的，照樣觸發；之後那一檔下一筆看全部（邊不一定和最新的價格一致）。 */
  const lateTrade = (list: readonly AlertRecord[], trade: Trade, day: TradingDay) => {
    let fired = false;
    for (const record of [...list]) {
      if (!record.enabled || record.level === undefined || record.side !== 'pending' || record.lastTriggeredDay === day) continue;
      if (isChangeCondition(record.condition) && record.levelDay !== day) continue;
      if (!reached(record.condition, record.level, trade.price)) continue;
      trigger(record, tradeHit(trade), day);
      fired = true;
    }
    if (fired) lastPrice.delete(trade.instrument);
  };

  const onTrade = (trade: Trade) => {
    const list = index.get(trade.instrument);
    if (!list) return;
    const day = today();
    if (day === undefined || trade.trial || !countsForAlert(trade, venueOf(trade.instrument))) return;
    // 比上一筆判斷過的還舊的成交（來源沒照順序送）：只看會不會觸發（它可能是唯一碰到價位的那一筆），不拿過時的價格換邊。
    if (trade.ts < (lastTs.get(trade.instrument) ?? -Infinity)) { lateTrade(list, trade, day); return; }
    // 時間比收到的時間晚太多（來源的時鐘錯了）的不記成最新的時間：不然那一檔當天之後的成交都被當成舊的。
    if (trade.ts <= (trade.recvTs ?? systemNow()) + FUTURE_SLACK_MICROS) lastTs.set(trade.instrument, trade.ts);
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
      if (isChangeCondition(record.condition) && record.levelDay !== day) continue;
      const result = step(record.condition, record.level, record.side, price, record.lastTriggeredDay === day);
      if (result.kind === 'same') continue;
      if (result.kind === 'trigger') { trigger(record, tradeHit(trade), day); continue; }
      record.side = result.side;
      if (result.side === 'pending') setBase(record);
      persistState(record);
      changed.push(record);
    }
    // 邊變了也告訴裝置（畫面上的「已經到／還沒到」才不會停在舊的）。
    if (changed.length) emitChange({ alerts: changed.map(alertView), deleted: [] });
  };

  const onDay = (day: TradingDay) => {
    if (today() !== day) return;
    const touched = new Set<InstrumentId>();
    for (const record of alerts.values()) {
      if (!record.enabled) continue;
      const before = JSON.stringify(record);
      // 一條算錯（例如不認得的升降單位規則）不擋其他條、不讓換日或啟動失敗。
      try {
      if (isChangeCondition(record.condition)) {
        // 漲跌幅：今天還沒換算過（或之前還沒有參考價）就照今天的參考價換算、照當時的價格定邊。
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
      } catch (error) {
        log?.error('alert.day-failed', error, { alert: record.id });
      }
      if (JSON.stringify(record) !== before) {
        persistState(record);
        touched.add(record.instrument);
      }
    }
    for (const instrument of touched) rebuild(instrument);
    lastPrice.clear();
    lastTs.clear();
    if (touched.size) emitChange({ alerts: [...alerts.values()].filter((a) => touched.has(a.instrument)).map(alertView), deleted: [] });
  };

  /** 價位：價格的條件對齊升降單位（記下有沒有調過），漲跌幅檢查範圍。不合法回 undefined。 */
  const readValue = (condition: AlertRecord['condition'], instrument: Instrument, value: unknown, notes: AlertNote[]): number | undefined => {
    if (!Number.isSafeInteger(value)) return undefined;
    const v = value as number;
    if (isChangeCondition(condition)) return v >= CHANGE_BP_MIN && v <= CHANGE_BP_MAX ? v : undefined;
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
    if (!market.mode) return;
    const now = systemNow();
    if (now - lastModeCheck < MODE_CHECK_MICROS) return;
    lastModeCheck = now;
    const day = today();
    if (day !== modeDay) {
      // 換日：前一天的標記、次數與「推過改用快照」都清掉（不跨日推「恢復即時」）。
      modeDay = day;
      noticeCount.clear();
      announced.clear();
      degradedSince.clear();
      if (snapshotModeSet.size) { snapshotModeSet.clear(); emitMode(); }
    }
    const watching = market.watching?.() ?? false;
    const wanted = enabledInstruments();
    const degraded: InstrumentId[] = [];
    const recovered: InstrumentId[] = [];
    let changed = false;
    for (const id of wanted) {
      const mode = market.mode(id);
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
    const tag = `alert-mode:${day ?? ''}`;
    const current = [...snapshotModeSet].sort();
    if (degraded.length) {
      notice({ kind: 'notice', title: '到價提醒改用快照', body: `${symbolsOf(current)} 拿不到即時行情，提醒改用快照判斷，可能晚到（最多 30 分鐘）`, tag, url: '/' });
    } else if (recovered.length) {
      const rest = current.length ? `；${symbolsOf(current)} 仍用快照判斷` : '';
      notice({ kind: 'notice', title: current.length ? '到價提醒部分恢復即時' : '到價提醒恢復即時', body: `${symbolsOf(recovered)} 的提醒恢復即時判斷${rest}`, tag, url: '/' });
    }
  };

  /**
   * 用快照判斷（4b 第 2 點；4c 補查用同一套比法）：還沒到的提醒，快照的當天最高（或最低）價比記下的更高（更低）而且碰到價位，
   * 或最新價已經在線的另一邊，就觸發並標明「快照」；記下的高點本來就碰過價位、新的又沒有更高的，看不出這段時間有沒有再碰到：
   * 標「判斷不了」（一天一次）、不觸發。比完把基準換成這一份快照的高低（下一次只看新的）。
   */
  const checkSnapshot = (record: AlertRecord, snapshot: Snapshot, day: TradingDay, via: AlertEvent['via']): boolean => {
    if (!record.enabled || record.level === undefined || record.lastTriggeredDay === day) return false;
    if (isChangeCondition(record.condition) && record.levelDay !== day) return false;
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
    const hit = (newer && reached(record.condition, record.level, extreme)) || (last !== undefined && reached(record.condition, record.level, last));
    // 只看得出碰過、看不出幾點碰到：不編成交時間，價格寫快照的最新價。
    const base = { via, late: 'late' as const, ...(last === undefined ? {} : { price: last }) };
    if (hit) { trigger(record, { kind: 'trigger', ...base }, day); return true; }
    let changed = false;
    if (known !== undefined && reached(record.condition, record.level, known) && record.lastUnsureDay !== day) {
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
    const day = today();
    if (day === undefined || !market.mode) return;
    const now = systemNow();
    const changed: AlertRecord[] = [];
    for (const [instrument, list] of [...index]) {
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
      if (instrument !== undefined) rebuild(instrument);
      throw error;
    }
    if (!prepared.result.ok) {
      log?.info('alert.rejected', { code: prepared.result.code });
      return prepared.result;
    }
    log?.info('alert.command', { op: (envelope.command as { op: string }).op, alert: (envelope.command as { alertId: string }).alertId, instrument });
    emitChange({ alerts: prepared.upsert ? [alertView(prepared.upsert)] : [], deleted: prepared.deleteId !== undefined ? [prepared.deleteId] : [] });
    return prepared.result;
  };

  return {
    async load() {
      alerts.clear();
      index.clear();
      lastPrice.clear();
      for (const record of await storage.loadAlerts()) alerts.set(record.id, record);
      for (const instrument of new Set([...alerts.values()].map((a) => a.instrument))) rebuild(instrument);
      log?.info('alert.loaded', { alerts: alerts.size });
    },

    async start(next) {
      // 先接上：之後才觸發的直接送；重開前的「待送」讀出來之後，這次啟動送過的（sending）跳過，不送兩次。
      // 讀不到（儲存出錯）也照樣接上、送排著的，不會之後每次觸發都卡在 waiting。
      notifier = next;
      try {
        const now = systemNow();
        for (const event of await storage.pendingAlertEvents()) {
          if (sending.has(event.id) || waiting.some(([, e]) => e.id === event.id)) continue;
          if (event.createdAt >= now - RESEND_WITHIN_MICROS && event.alertId !== undefined && event.instrument !== undefined && event.condition !== undefined) {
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

    async idle() {
      await commands;
      while (inflight.size) await Promise.allSettled([...inflight]);
    },
  };
}
