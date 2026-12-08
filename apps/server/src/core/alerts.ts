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

/** 💡 重開時多久以內的「待送」補送（系統時鐘，微秒）。 */
export const RESEND_WITHIN_MICROS = 5 * 60 * 1_000_000;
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
}

/** 推播的內容（還沒加密）：標題是代號與名稱，內文是條件與觸發的價格、時間；tag 讓重送合成一則。 */
export interface AlertPayload {
  title: string;
  body: string;
  tag: string;
  instrument: InstrumentId;
  /** 點了打開的網址（那一檔的個股頁）。 */
  url: string;
}

/** 送出一則提醒的推播：任何一台送到就是 sent。 */
export type AlertNotifier = (payload: AlertPayload, event: AlertEvent) => Promise<'sent' | 'failed'>;

export interface AlertServiceOptions {
  storage: Pick<Storage, 'loadAlerts' | 'alertOp' | 'commitAlert' | 'saveAlertState' | 'recordAlertEvent' | 'setAlertEventPush' | 'alertEvents' | 'pendingAlertEvents'>;
  market: AlertMarket;
  systemNow: () => Micros;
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
  let notifier: AlertNotifier | undefined;
  let commands: Promise<unknown> = Promise.resolve();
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
    if (list.length) index.set(instrument, list); else index.delete(instrument);
    lastPrice.delete(instrument);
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
    if (event.price !== undefined) parts.push(`成交 ${formatPrice(event.price, decimals)}`);
    if (event.tradeTs !== undefined) parts.push(microsToLocalText(event.tradeTs, venueOf(record.instrument)).slice(11, 19));
    if (event.late === 'late') parts.push('晚到');
    return {
      title, body: parts.join('，'), tag: alertTag(record.id, event.tradingDay), instrument: record.instrument,
      url: `/?instrument=${encodeURIComponent(record.instrument)}`,
    };
  };

  /** 送推播的那一邊接上之前觸發的（啟動到一半）：接上時再送。 */
  const waiting: [AlertPayload, AlertEvent][] = [];

  /** 這次啟動送過（或正在送）的紀錄：重開前的「待送」不再送一次。 */
  const sending = new Set<number>();

  /** 送推播、記下結果（任何一台送到就是已送）。id 是負的：紀錄沒寫進去，照樣送、不記結果。 */
  const send = (payload: AlertPayload, event: AlertEvent) => {
    if (!notifier) { waiting.push([payload, event]); return; }
    const deliver = notifier;
    sending.add(event.id);
    const run = async () => {
      let outcome: 'sent' | 'failed' = 'failed';
      try {
        outcome = await deliver(payload, event);
      } catch (error) {
        log?.error('alert.push-failed', error, { alert: event.alertId });
      }
      if (event.id >= 0) await storage.setAlertEventPush(event.id, outcome);
      if (outcome !== 'sent') log?.warn('alert.push-not-sent', { alert: event.alertId, instrument: event.instrument });
      if (event.id >= 0) emitEvent({ ...event, push: outcome });
    };
    track(run().catch((error: unknown) => log?.error('alert.push-state-failed', error, { alert: event.alertId })));
  };

  /** 觸發：同一個交易寫紀錄、停用一次性的、記下最後觸發的交易日；寫好才送推播。 */
  const trigger = (record: AlertRecord, trade: Trade, day: TradingDay) => {
    const now = systemNow();
    record.side = 'met';
    record.lastTriggeredDay = day;
    if (!record.daily) record.enabled = false;
    record.revision += 1;
    record.updatedAt = now;
    if (!record.enabled) rebuild(record.instrument);
    const pending: Omit<AlertEvent, 'id'> = {
      alertId: record.id, instrument: record.instrument, condition: record.condition, value: record.value, tradingDay: day, kind: 'trigger',
      tradeTs: trade.ts, price: trade.price, recvTs: trade.recvTs ?? now, late: 'no', via: 'trade', push: 'pending', createdAt: now,
      ...(record.level === undefined ? {} : { level: record.level }),
    };
    log?.info('alert.triggered', { alert: record.id, instrument: record.instrument });
    emitChange({ alerts: [alertView(record)], deleted: [] });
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
      if (id >= 0) emitEvent(event);
      send(payloadFor(snapshot, event), event);
    })());
  };

  /** 晚到的舊成交：還沒到、今天還沒響過、這一筆到了價位的，照樣觸發；之後那一檔下一筆看全部（邊不一定和最新的價格一致）。 */
  const lateTrade = (list: readonly AlertRecord[], trade: Trade, day: TradingDay) => {
    let fired = false;
    for (const record of [...list]) {
      if (!record.enabled || record.level === undefined || record.side !== 'pending' || record.lastTriggeredDay === day) continue;
      if (isChangeCondition(record.condition) && record.levelDay !== day) continue;
      if (!reached(record.condition, record.level, trade.price)) continue;
      trigger(record, trade, day);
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
      if (result.kind === 'trigger') { trigger(record, trade, day); continue; }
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
          if (c.enabled && !existing.enabled) rearm = true;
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

  const applyOne = async (envelope: AlertEnvelope): Promise<AlertResult> => {
    if (!isValidId(envelope?.opId) || !isValidId(envelope.deviceId)) return { ok: false, code: 'badOpId' };
    const done = await storage.alertOp(envelope.opId);
    if (done) return done;
    const now = systemNow();
    const prepared = prepare(envelope.command, now);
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
    instruments: () => [...new Set([...alerts.values()].filter((a) => a.enabled).map((a) => a.instrument))],

    async idle() {
      await commands;
      while (inflight.size) await Promise.allSettled([...inflight]);
    },
  };
}
