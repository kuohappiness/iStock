// 查詢的排程（docs/tasks/skeleton.md 3a 第 5 點與〈永豐的使用限制〉）：向來源的每一次查詢（快照、歷史 K、商品資料）都經過這裡。
// 永豐的使用規範寫明同一天多次超過限制會停用帳號與 IP，停了改不回來，所以：
// - 送出前先在三個帳上預留：短時間窗裡的次數（💡 每 10 秒 10 次，官方 50 次）、K 線歷史一天的次數（💡 54 次，官方盤中 270 次；
//   只算 14:00 以前送出的，收盤後不算：使用者 2026-12-08 選，docs/tasks/minute-kbars.md 3.1）、每日流量（💡 來源回報的每日上限的兩成）。
//   短時間窗不夠的排隊等；一天的次數或流量不夠的不送（回 budget），由呼叫的人改到之後（例如盤後）。
// - 同樣的請求（key 相同）還在等或在送的，合併成一個。
// - 盤中補 K 棒：每檔每天最多 💡 10 次（intradayBackfill；斷線一次用兩次，docs/tasks/gap-backfill.md 3.1），算在 K 線歷史一天的次數裡。
// - 查幾次由使用者加了幾檔決定的市場（美股；SchedulerOptions.capped）：一天的次數與流量各有自己的上限，用完只擋它自己的，
//   主要市場的查詢照樣送（docs/tasks/us-stocks.md 第 2 段）。用掉的也算在上面兩個總數裡，跟著主要市場換日歸零。
// - 收到「超過限制」，或該有資料卻回空的結果：當天停掉向這個來源的所有查詢（即時訂閱照舊），停掉的狀態存進 userdata.sqlite
//   （D-005：清掉行情也不會不見），重開也照樣停著，隔一個交易日才恢復。
// - 帳在送出之前先存進 userdata.sqlite（ledger）：伺服器重開、被強制結束之後照樣算，服務一直重啟也不會多查。
// - 每日流量看兩份帳取大的：來源回報的已用（可能晚更新）與自己記的（每次送出時加上估計值）。來源的用量讀不到時，上限照官方最低的一級
//   （💡 500 MB）算，之後每次要送之前、隔 💡 60 秒以上就再讀一次。換日時讀一次；之後要因為流量被拒絕時，隔 60 秒以上也先再讀一次、
//   照新的再判斷（換日那一刻來源回報的可能還是前一天的用量）；別的查詢正在讀時等它讀完再判斷；自己記的帳已經超過的不讀（讀了也一樣）。
// - 來源早上沒有歸零（2026-12-29 基準機：過了中午還是前一天的往上加）：換日後隔 60 秒以上再讀到的還沒有變少，前一天用掉的就不算進
//   今天的兩成、五成，只算今天多出來的；連同前一天的，最多用到來源上限的 💡 八成（使用者 2026-12-29 選）。之後讀到變少（來源歸零了），
//   就照來源回報的全部算。前一天最後讀到多少、有沒有在扣，跟著帳存起來，重開照樣。
// - 每次查詢 💡 30 秒沒回就逾時：等它的人拿到失敗（timeout），同樣的請求可以再送。轉接器沒有取消，原本的呼叫照樣跑到底；
//   晚到的結果丟掉，只看它是不是「超過限制」或該有資料卻是空的（是的話照樣停掉）。流量在送出時就記在帳上，晚到也不會少算。
// - 讀用量也最多等同樣久：沒回就當成這一次讀不到（照上一次讀到的，或最低一級），晚到的丟掉。查詢的結果不等讀用量（送完在背景讀）：
//   兩份帳取大的，自己記的已經含這一次。
// - 剛從另一台電腦換過來的那個交易日不查 K 線歷史（tookOver；docs/tasks/linux-host.md 3.5）：不知道那一台今天已經查了多少，
//   來源是合起來算的。跟著帳存，重開照樣；商品清單與快照照查。
// 短時間窗用系統時鐘（來源的限制是真實的時間）；交易日用行情時鐘（由呼叫的人給）。
import type { AdapterResult, InstrumentId, Micros, SourceUsage, TradingDay } from '@istock/sdk';
import type { LedgerRecord, MarketLedger, MarketShare } from '../storage/userdata-db.ts';
import type { Logger } from './log.ts';

export type QueryKind = 'snapshot' | 'history.bar' | 'instrument.list';

export interface SchedulerLimits {
  /** 短時間窗：windowSeconds 秒裡最多 windowCount 次（快照、逐筆歷史、K 線歷史合計）。 */
  windowCount: number;
  windowSeconds: number;
  /** K 線歷史一天最多幾次（只算收盤以前送出的，見 SchedulerOptions.afterClose）。 */
  historyPerDay: number;
  /** 每日流量只用來源回報的上限的幾成（收盤以前）。 */
  dailyBytesFraction: number;
  /**
   * 收盤後（SchedulerOptions.afterClose）每日流量可以用到上限的幾成，和收盤以前用掉的合計（docs/tasks/minute-kbars.md 3.2）。
   * 來源每個交易日早上才重新計算流量，半夜以後用的也算在同一天，不會吃掉隔天盤中的那一份。
   */
  afterCloseBytesFraction: number;
  /** 來源早上沒有歸零時，連同前一天用掉的，最多用到上限的幾成（見檔頭）。 */
  totalBytesFraction: number;
  /** 有自己上限的市場（SchedulerOptions.capped），一個市場最多用一天的 K 線歷史次數、每日流量預算的幾成。 */
  cappedHistoryFraction: number;
  cappedBytesFraction: number;
  /** 不急的查詢（MarketScheduler.spareBytes）：全部加起來最多用到每日流量預算的幾成、那個市場最多用到自己上限的幾成，其餘留給盤中補缺口。 */
  spareBytesFraction: number;
  cappedSpareFraction: number;
  /** 盤中同一檔最多補幾次 K 棒。 */
  intradayBackfillPerInstrument: number;
  /** 來源的用量讀不到時，當成這個每日上限（官方最低的一級）。 */
  fallbackLimitBytes: number;
  /** 用量讀不到、或查詢要因為流量被拒絕時，隔多久（毫秒，系統時鐘）再讀。 */
  usageRetryMs: number;
  /** 一次查詢最多等多久（毫秒）。 */
  queryTimeoutMs: number;
}

export const DEFAULT_LIMITS: SchedulerLimits = {
  windowCount: 10, windowSeconds: 10, historyPerDay: 54, dailyBytesFraction: 0.2, afterCloseBytesFraction: 0.5, totalBytesFraction: 0.8,
  // 💡 美股一天最多 27 次（台北 14:00 以前的才算次數）、流量預算的四分之一（最低一級時收盤以前 25 MB、收盤後 62 MB）。
  cappedHistoryFraction: 0.5, cappedBytesFraction: 0.25,
  // 💡 全市場 1 分 K 用到九成就停（sources/minute.ts），美股補歷史接在它後面，多用半成；美股自己的留一半給晚上盤中斷線時補。
  spareBytesFraction: 0.95, cappedSpareFraction: 0.5, intradayBackfillPerInstrument: 10,
  fallbackLimitBytes: 500_000_000, usageRetryMs: 60_000, queryTimeoutMs: 30_000,
};

export interface HaltState {
  source: string;
  tradingDay: TradingDay;
  reason: 'rateLimited' | 'empty';
  /** 系統時鐘，epoch 微秒。 */
  haltedAt: Micros;
}

export interface HaltStore {
  load(): Promise<HaltState | undefined>;
  save(state: HaltState): Promise<void>;
  clear(): Promise<void>;
}

export interface LedgerStore {
  load(): Promise<LedgerRecord | undefined>;
  save(ledger: LedgerRecord): Promise<void>;
}

/** 測試與沒有儲存時用：只放在記憶體。 */
export function memoryLedger(): LedgerStore {
  let saved: LedgerRecord | undefined;
  return { load: async () => saved && structuredClone(saved), save: async (ledger) => { saved = structuredClone(ledger); } };
}

export interface QueryRequest<T> {
  kind: QueryKind;
  /** 同樣的請求用同一個 key（例如 history.bar|SIM:A001|2026-12-01）。 */
  key: string;
  /** 估計會用掉的流量（位元組），預留在每日的帳上。 */
  estimateBytes: number;
  /** 盤中補 K 棒的那一檔（每檔每天有次數上限）。 */
  intradayBackfill?: InstrumentId;
  /** 哪個市場的（主要市場以外的，market() 會自己帶上）：盤中補 K 的次數記在那個市場的那一格，跟著它自己換日。 */
  market?: string | undefined;
  /**
   * 還要不要（換了日就不要了）；沒給就是要。排隊時不要了的不送、不記帳；存帳的時候不要了的也不送；
   * 送出之後才不要的，回空不算來源出問題（不能因為前一天的查詢把新的一天停掉）。
   */
  wanted?(): boolean;
  /** 回空的結果算不算「該有資料卻是空的」。 */
  expectData: boolean;
  isEmpty(value: T): boolean;
  run(): Promise<AdapterResult<T>>;
}

export type QueryOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'halted' | 'budget' | 'backfillUsed' | 'failed'; code?: string | undefined; message?: string | undefined };

export interface SchedulerStatus {
  halted?: HaltState | undefined;
  tradingDay: TradingDay;
  historyToday: number;
  /** 收盤後送出的 K 線歷史（不算進 historyPerDay）。 */
  historyAfterClose: number;
  /** 來源回報的已用、自己記的、上限與這裡用的預算。 */
  usedBytes?: number | undefined;
  /** 來源回報的已用裡，前一天留下來、沒有歸零的（不算進今天的預算）；有歸零時沒有這一欄。 */
  carriedBytes?: number | undefined;
  ledgerBytes: number;
  limitBytes?: number | undefined;
  budgetBytes?: number | undefined;
  queued: number;
  sentToday: number;
  /** 有自己上限的市場今天用掉的（沒有這種市場就沒有這一欄）。 */
  shares?: Record<string, MarketShare> | undefined;
  /** 今天剛從另一台換過來，不查 K 線歷史。 */
  tookOver?: true;
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realTimers: Timers = {
  setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** 全市場快照的帳：每個市場一格。 */
export interface SnapshotSlots {
  /** 全市場快照最後一次刷新算在哪一個時段（存在帳上，重開也記得；換日歸零）。 */
  readonly lastSnapshotSlot: Micros | undefined;
  /** 記下這一個時段刷新過了（存進帳）。 */
  markSnapshotSlot(slot: Micros | undefined): Promise<void>;
  /** 同一個交易日改了日期（臨時休市標在夜盤開始之後）：用掉的照算，只有收盤後那一份要重新拿。 */
  reassignDay(day: TradingDay): Promise<void>;
  /** 收盤後那一份全市場快照整份拿到了（存在帳上；換日歸零）。 */
  readonly closingFetched: boolean;
  /** day 是那一份的交易日：存快照的期間已經換了日就不記（那是前一天的）。 */
  markClosingFetched(day: TradingDay): Promise<void>;
}

/** 主要市場以外的市場：查詢走同一份排程，快照的時段與盤中補過幾次自己一格、照自己的交易日歸零。 */
export interface MarketScheduler extends Pick<Scheduler, 'request'>, SnapshotSlots {
  /** 這個市場換到這個交易日（重開時同一天的接著用）。 */
  newTradingDay(day: TradingDay): Promise<void>;
  /** 不急的（補以前的歷史）再送一個估計 estimateBytes 的，流量夠不夠：全部的與這個市場自己的都要留一份給盤中。 */
  spareBytes(estimateBytes: number): boolean;
}

/** 流量、次數與停掉的狀態是整個來源的，跟著主要市場換日；快照的時段那一格是主要市場的，別的市場用 market() 拿自己的。 */
export interface Scheduler extends SnapshotSlots {
  /** 開始前讀一次停掉的狀態與用量。 */
  start(): Promise<void>;
  request<T>(request: QueryRequest<T>): Promise<QueryOutcome<T>>;
  /** 換到新的交易日：前一天的帳歸零；停掉的狀態是之前的交易日的就恢復。 */
  newTradingDay(day: TradingDay): Promise<void>;
  status(): SchedulerStatus;
  /** 再送一個估計 estimateBytes 的，每日流量夠不夠；share 是只用到預算的幾成（預設全部；小於 1 是不急的，來源沒有歸零時提早停）。 */
  bytesLeft(estimateBytes: number, share?: number): boolean;
  /** 停掉的話是 true。 */
  readonly halted: boolean;
  /**
   * 這一檔盤中先補（可有可無的那一次）的次數夠不夠：今天盤中的 K 線歷史用掉不到一半（收盤後送的不算進這個次數，
   * 夜盤不看），而且這一檔送完還剩至少一次給補完。market 和 QueryRequest 的一樣。
   */
  spareBackfill(instrument: InstrumentId, market?: string): boolean;
  /** 主要市場以外的那一個市場（市場規則的 id）。 */
  market(id: string): MarketScheduler;
  stop(): void;
}

export interface SchedulerOptions {
  source: string;
  limits?: Partial<SchedulerLimits>;
  systemNow: () => Micros;
  timers?: Timers;
  tradingDay: TradingDay;
  usage: () => Promise<AdapterResult<SourceUsage>>;
  halts: HaltStore;
  /** 剛從另一台換過來、還沒開過的記號。 */
  tookOver?: { load(): Promise<boolean>; clear(): Promise<void> } | undefined;
  /** 帳存在哪裡；不給的話只放在記憶體（測試用）。 */
  ledger?: LedgerStore;
  log?: Logger | undefined;
  /** 次數與流量另外有上限的市場（市場規則的 id；見 cappedHistoryFraction）。 */
  capped?: ReadonlySet<string> | undefined;
  /**
   * 現在是不是已經收盤（台北 14:00 以後，到換日為止）：收盤後送出的 K 線歷史不算進 historyPerDay，只受短時間窗與每日流量限制
   * （docs/tasks/minute-kbars.md 3.1）。沒給的話整天都算（測試與舊的行為）。
   */
  afterClose?: () => boolean;
}

interface Waiting {
  request: QueryRequest<unknown>;
  resolve: (outcome: QueryOutcome<unknown>) => void;
}

export function createScheduler(options: SchedulerOptions): Scheduler {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const afterClose = options.afterClose ?? (() => false);
  const timers = options.timers ?? realTimers;
  const ledgerStore = options.ledger ?? memoryLedger();
  const cappedHistory = Math.floor(limits.historyPerDay * limits.cappedHistoryFraction);
  const windowMicros = limits.windowSeconds * 1_000_000;
  let tradingDay = options.tradingDay;
  let halted: HaltState | undefined;
  const fresh = (day: TradingDay): LedgerRecord => ({ source: options.source, tradingDay: day, bytes: 0, history: 0, sent: 0, backfills: {}, recent: [] });
  let ledger = fresh(tradingDay);
  const queue: Waiting[] = [];
  const inflight = new Map<string, Promise<QueryOutcome<unknown>>>();
  let usage: SourceUsage | undefined;
  /** 上一次讀用量的時間（系統時鐘）；讀不到時隔一段時間再讀。 */
  let usageReadAt = -Infinity;
  let usageReading: Promise<void> | undefined;
  /** 已經送出、還沒回來的查詢估計的流量（來源回報的已用裡還沒有）。 */
  let reserved = 0;
  let timer: unknown;
  let stopped = false;

  const limitBytes = () => usage?.limitBytes ?? limits.fallbackLimitBytes;
  const budgetBytes = () => Math.floor(limitBytes() * Math.max(limits.dailyBytesFraction, afterClose() ? limits.afterCloseBytesFraction : 0));
  /** 今天已用：來源回報的（扣掉前一天沒歸零的，加上還在路上的）與自己記的，取大的。 */
  const usedBytes = () => Math.max((usage?.bytes ?? 0) - (ledger.carried ?? 0) + reserved, ledger.bytes);
  const bytesLeft = (estimate: number, share = 1) => usedBytes() + estimate <= budgetBytes() * share
    // 連同前一天沒歸零的，另外有一個上限；不急的（share 小於 1，1 分 K 的收集）再留一份盤中的給隔天，免得隔天還沒歸零就整天查不到。
    && (ledger.carried === undefined || ledger.carried + usedBytes() + estimate <= limitBytes() * (limits.totalBytesFraction - (share < 1 ? limits.dailyBytesFraction : 0)));

  /** 這一次執行從什麼時候開始算這一個交易日（系統時鐘）：換日那一刻讀到的可能還是前一天的，隔 usageRetryMs 再讀到的才算來源沒歸零。 */
  let dayBegan = options.systemNow();
  /** 讀到來源的用量（readAt 是送出去的時間）：看它有沒有歸零（見檔頭）。 */
  const noteUsage = (next: SourceUsage, readAt: Micros) => {
    usage = next;
    // 換日之前送出去、換日之後才回來的：是前一天的用量。
    if (readAt < dayBegan) { ledger.previousUsed = next.bytes; return; }
    if (ledger.previousUsed !== undefined || ledger.carried !== undefined) {
      // 比上一次讀到的少：來源歸零了，之後全部算今天的。
      if (next.bytes < Math.max(ledger.previousUsed ?? 0, ledger.reported ?? 0)) {
        delete ledger.previousUsed;
        delete ledger.carried;
      } else if (ledger.previousUsed !== undefined && readAt - dayBegan >= limits.usageRetryMs * 1000) {
        if (ledger.previousUsed > 0) {
          ledger.carried = ledger.previousUsed;
          options.log?.warn('scheduler.usage-carried', { source: options.source, carried: ledger.carried, used: next.bytes });
        }
        delete ledger.previousUsed;
      }
    }
    ledger.reported = next.bytes;
  };

  const readUsage = () => {
    usageReading ??= new Promise<void>((resolve) => {
      const readAt = usageReadAt = options.systemNow();
      let done = false;
      const finish = () => { if (done) return false; done = true; timers.clearTimeout(handle); resolve(); return true; };
      const handle = timers.setTimeout(() => {
        if (finish()) options.log?.warn('scheduler.usage-timeout', { source: options.source });
      }, limits.queryTimeoutMs);
      options.usage().then((result) => {
        if (done) return;
        if (result.ok) noteUsage(result.value, readAt);
        else options.log?.warn('scheduler.usage-failed', { source: options.source, code: result.error.code });
        finish();
      }, (error: unknown) => {
        if (done) return;
        options.log?.warn('scheduler.usage-failed', { source: options.source, error });
        finish();
      });
    }).finally(() => { usageReading = undefined; });
    return usageReading;
  };

  /**
   * 上一次讀用量已經隔了 usageRetryMs 以上，而且用量讀不到、或這一次要因為流量被拒絕。後者也要再讀：來源每個交易日早上
   * 才重算流量，換日那一刻讀到的可能還是前一天（收盤後補 1 分 K 用掉一大半）的，不再讀的話整天都被拒絕（2026-12-15、16 基準機）。
   */
  const usageDue = (rejected: boolean) => (!usage || rejected) && !usageReading && options.systemNow() - usageReadAt >= limits.usageRetryMs * 1000;

  const saveLedger = () => ledgerStore.save(structuredClone(ledger));

  const halt = async (reason: HaltState['reason']) => {
    if (halted) return;
    halted = { source: options.source, tradingDay, reason, haltedAt: options.systemNow() };
    options.log?.warn('scheduler.halted', { source: options.source, tradingDay, reason });
    try { await options.halts.save(halted); } catch (error) { options.log?.error('scheduler.halt-save-failed', error, { source: options.source }); }
    // 排著的也不送了。
    for (const waiting of queue.splice(0)) waiting.resolve({ ok: false, reason: 'halted' });
  };

  /** 主要市場以外的那一個市場的那一格。還沒有的先開一格（交易日是空的，那個市場換日時才寫）。 */
  const marketBook = (id: string): MarketLedger => {
    ledger.markets ??= {};
    return ledger.markets[id] ??= { tradingDay: '', backfills: {} };
  };
  /** 有自己上限的市場今天用掉的；沒有上限的是 undefined。 */
  const shareOf = (market: string | undefined): MarketShare | undefined => {
    if (market === undefined || !options.capped?.has(market)) return undefined;
    ledger.shares ??= {};
    return ledger.shares[market] ??= { bytes: 0, history: 0 };
  };
  const backfillsOf = (market: string | undefined) => (market === undefined ? ledger : marketBook(market)).backfills;
  /** 帳改了就存；存不進去只記一行（查詢送出之前另外再存一次，那時存不進去就不送）。 */
  const keepLedger = async () => {
    try { await saveLedger(); } catch (error) { options.log?.error('scheduler.ledger-save-failed', error, { source: options.source }); }
  };
  const views = new Map<string, MarketScheduler>();

  /** 每日的帳夠不夠（一天的次數、流量）；不夠的直接回，不排隊。 */
  const dailyProblem = (request: QueryRequest<unknown>): QueryOutcome<unknown> | undefined => {
    if (halted) return { ok: false, reason: 'halted' };
    if (request.wanted?.() === false) return { ok: false, reason: 'failed', code: 'unwanted' };
    if (request.kind === 'history.bar' && ledger.tookOver) return { ok: false, reason: 'budget', code: 'tookOver' };
    if (request.kind === 'history.bar' && !afterClose() && ledger.history >= limits.historyPerDay) return { ok: false, reason: 'budget', code: 'historyPerDay' };
    const share = shareOf(request.market);
    if (share && request.kind === 'history.bar' && !afterClose() && share.history >= cappedHistory) return { ok: false, reason: 'budget', code: 'marketHistory' };
    if (share && share.bytes + request.estimateBytes > budgetBytes() * limits.cappedBytesFraction) return { ok: false, reason: 'budget', code: 'marketBytes' };
    if (request.intradayBackfill && (backfillsOf(request.market)[request.intradayBackfill] ?? 0) >= limits.intradayBackfillPerInstrument) return { ok: false, reason: 'backfillUsed' };
    if (!bytesLeft(request.estimateBytes)) return { ok: false, reason: 'budget', code: 'dailyBytes' };
    return undefined;
  };

  const pruneWindow = () => {
    const now = options.systemNow();
    while (ledger.recent.length && ledger.recent[0]! <= now - windowMicros) ledger.recent.shift();
  };

  /** 真的送出去，等來源回；晚於逾時才回的，結果只拿來看要不要停掉。 */
  const execute = async (request: QueryRequest<unknown>, stamp: Micros): Promise<QueryOutcome<unknown>> => {
    try {
      await saveLedger();
    } catch (error) {
      // 帳存不進去就不送：重開之後會少算這一次。
      options.log?.error('scheduler.ledger-save-failed', error, { source: options.source });
      reserved -= request.estimateBytes;
      return { ok: false, reason: 'failed', code: 'ledger' };
    }
    if (request.wanted?.() === false) {
      reserved -= request.estimateBytes;
      return { ok: false, reason: 'failed', code: 'unwanted' };
    }
    // 短時間窗照真的送出的時間算（存帳的這段時間可能已經過了一點）。
    const at = ledger.recent.indexOf(stamp);
    if (at >= 0) { ledger.recent[at] = Math.max(stamp, options.systemNow()); ledger.recent.sort((a, b) => a - b); }
    let result: AdapterResult<unknown>;
    try {
      result = await request.run();
    } catch (error) {
      options.log?.error('scheduler.query-threw', error, { source: options.source, kind: request.kind });
      result = { ok: false, error: { code: 'disconnected', message: 'query threw' } };
    } finally {
      reserved -= request.estimateBytes;
    }
    void readUsage();
    if (!result.ok) {
      if (result.error.code === 'rateLimited') await halt('rateLimited');
      // message 是轉接器的錯誤說明（例如 HTTP 的狀態碼），不帶請求與回應的內容：status 印出來好查原因（第 8 段握手）。
      return { ok: false, reason: halted ? 'halted' : 'failed', code: result.error.code, message: result.error.message.slice(0, 500) };
    }
    if (request.expectData && request.wanted?.() !== false && request.isEmpty(result.value)) {
      await halt('empty');
      return { ok: false, reason: 'halted', code: 'empty' };
    }
    return { ok: true, value: result.value };
  };

  const send = (request: QueryRequest<unknown>): Promise<QueryOutcome<unknown>> => {
    // 帳先記（同步，下一個排著的就看得到），存好了才送。
    const stamp = options.systemNow();
    ledger.recent.push(stamp);
    ledger.sent++;
    ledger.bytes += request.estimateBytes;
    const share = shareOf(request.market);
    if (share) share.bytes += request.estimateBytes;
    if (request.kind === 'history.bar') {
      if (afterClose()) ledger.historyAfterClose = (ledger.historyAfterClose ?? 0) + 1;
      else { ledger.history++; if (share) share.history++; }
    }
    if (request.intradayBackfill) {
      const backfills = backfillsOf(request.market);
      backfills[request.intradayBackfill] = (backfills[request.intradayBackfill] ?? 0) + 1;
    }
    reserved += request.estimateBytes;
    return new Promise((resolve) => {
      let settled = false;
      const handle = timers.setTimeout(() => {
        if (settled) return;
        settled = true;
        options.log?.warn('scheduler.timeout', { source: options.source, kind: request.kind });
        resolve({ ok: false, reason: 'failed', code: 'timeout' });
      }, limits.queryTimeoutMs);
      void execute(request, stamp).then((outcome) => {
        timers.clearTimeout(handle);
        if (settled) { options.log?.info('scheduler.late-result', { source: options.source, kind: request.kind, ok: outcome.ok }); return; }
        settled = true;
        resolve(outcome);
      });
    });
  };

  /** 照順序送排著的：短時間窗滿了就等到最早那一次滑出去。 */
  const pump = () => {
    if (stopped) return;
    if (timer !== undefined) { timers.clearTimeout(timer); timer = undefined; }
    // 用量讀不到（照最低一級算）：隔一段時間再讀一次。
    if (usageDue(false)) void readUsage();
    while (queue.length) {
      pruneWindow();
      const head = queue[0]!;
      const problem = dailyProblem(head.request);
      if (problem) { queue.shift(); head.resolve(problem); continue; }
      if (ledger.recent.length >= limits.windowCount) {
        const wait = Math.max(1, Math.ceil((ledger.recent[0]! + windowMicros - options.systemNow()) / 1000));
        timer = timers.setTimeout(() => { timer = undefined; pump(); }, wait);
        return;
      }
      queue.shift();
      void send(head.request).then(head.resolve, (error: unknown) => {
        options.log?.error('scheduler.send-failed', error, { source: options.source });
        head.resolve({ ok: false, reason: 'failed' });
      });
    }
  };

  const scheduler: Scheduler = {
    async start() {
      const saved = await options.halts.load();
      if (saved && saved.source === options.source && saved.tradingDay >= tradingDay) halted = saved;
      else if (saved) await options.halts.clear();
      const book = await ledgerStore.load();
      // 同一個交易日的帳接著算（重開之前送過的照樣算）；前一天的不算。
      if (book && book.source === options.source && book.tradingDay === tradingDay) ledger = book;
      // 別的市場的那幾格照它自己的交易日算，不跟著主要市場歸零。
      else if (book && book.source === options.source) {
        if (book.markets) ledger.markets = book.markets;
        const before = book.reported ?? book.previousUsed;
        if (before !== undefined) ledger.previousUsed = before;
      }
      if (await options.tookOver?.load()) {
        ledger.tookOver = true;
        options.log?.info('scheduler.took-over', { source: options.source, tradingDay });
        // 帳存好了才把記號拿掉：中間斷電就再做一次。
        await saveLedger();
        await options.tookOver!.clear();
      }
      await readUsage();
    },

    request<T>(request: QueryRequest<T>): Promise<QueryOutcome<T>> {
      // 停掉之後進來的不排隊（不會再有人送它），直接回失敗：等它的人（例如關機時還在刷新的快照）才結束得了。
      if (stopped) return Promise.resolve({ ok: false, reason: 'failed', code: 'stopped' });
      const same = inflight.get(request.key);
      if (same) return same as Promise<QueryOutcome<T>>;
      const generic = request as unknown as QueryRequest<unknown>;
      const promise = (async (): Promise<QueryOutcome<unknown>> => {
        let problem = dailyProblem(generic);
        // 會因為流量被拒絕，而且再讀來源的用量可能改變結果：自己記的帳已經超過預算的，來源回報多少都一樣（用量讀不到時上限是保底的，
        // 讀到了可能比較大，照樣要讀）。
        const rejected = problem !== undefined && !problem.ok && problem.code === 'dailyBytes'
          && !(usage && ledger.bytes + generic.estimateBytes > budgetBytes());
        if (rejected && usageReading) {
          // 別的查詢正在讀：等它讀完再判斷，不然同時進來的這一個照舊的用量被拒（例如剛好撞上的商品清單要多等 10 分鐘）。
          await usageReading;
          if (stopped) return { ok: false, reason: 'failed', code: 'stopped' };
          problem = dailyProblem(generic);
        } else if (usageDue(rejected)) {
          // 用量讀不到或會因為流量被拒絕、又隔夠久了：再讀一次。會被拒絕的等讀完再判斷（不然預算用完之後一直拒絕、也一直不會再讀）；
          // 其餘的不等（讀用量卡住時，查詢不跟著慢）。
          if (rejected) {
            const before = usage?.bytes;
            await readUsage();
            if (stopped) return { ok: false, reason: 'failed', code: 'stopped' };
            problem = dailyProblem(generic);
            // 基準機的 log 看得出換日那一刻讀到的是不是舊的用量：已用的變少、allowed: true 就是來源晚一點才換成新的一天。
            // 只記已用的，不記上限（上限看得出帳戶的等級）。
            options.log?.info('scheduler.usage-recheck', { source: options.source, kind: request.kind, usedBefore: before, usedAfter: usage?.bytes, allowed: problem === undefined });
          } else {
            void readUsage();
          }
        }
        if (problem) return problem;
        // 沒有等用量時，到這裡都是同步的：排隊的順序和呼叫的順序一樣。
        return new Promise<QueryOutcome<unknown>>((resolve) => { queue.push({ request: generic, resolve }); pump(); });
      })();
      const tracked = promise.finally(() => inflight.delete(request.key));
      inflight.set(request.key, tracked);
      return tracked as Promise<QueryOutcome<T>>;
    },

    async newTradingDay(day) {
      if (day <= tradingDay) return;
      tradingDay = day;
      // 今天一次都沒讀到的，照更早那一天的。
      const before = ledger.reported ?? ledger.previousUsed;
      ledger = { ...fresh(day), recent: ledger.recent, ...(ledger.markets ? { markets: ledger.markets } : {}), ...(before === undefined ? {} : { previousUsed: before }) };
      dayBegan = options.systemNow();
      if (halted && halted.tradingDay < day) {
        options.log?.info('scheduler.resumed', { source: options.source, tradingDay: day });
        halted = undefined;
        await options.halts.clear();
      }
      await keepLedger();
      // 來源每個交易日早上重新計算流量：重新讀一次。前一天還在讀的那一次（查完在背景讀的）先等它結束（最多到逾時），
      // 它回來的是前一天的用量，不當成新的一天的。
      if (usageReading) await usageReading;
      usage = undefined;
      await readUsage();
    },

    status: () => ({
      halted, tradingDay, historyToday: ledger.history, historyAfterClose: ledger.historyAfterClose ?? 0, sentToday: ledger.sent, queued: queue.length,
      usedBytes: usage?.bytes, ...(ledger.carried === undefined ? {} : { carriedBytes: ledger.carried }), ledgerBytes: ledger.bytes, limitBytes: usage?.limitBytes, budgetBytes: budgetBytes(),
      ...(ledger.shares ? { shares: structuredClone(ledger.shares) } : {}), ...(ledger.tookOver ? { tookOver: true as const } : {}),
    }),
    get halted() { return halted !== undefined; },
    bytesLeft,
    spareBackfill: (instrument, market) => !ledger.tookOver && (afterClose() || (ledger.history < limits.historyPerDay / 2 && (shareOf(market)?.history ?? 0) < cappedHistory / 2)) && (backfillsOf(market)[instrument] ?? 0) + 1 < limits.intradayBackfillPerInstrument,
    get lastSnapshotSlot() { return ledger.snapshotSlot; },
    markSnapshotSlot(slot) { ledger.snapshotSlot = slot; return keepLedger(); },
    get closingFetched() { return ledger.closingFetched === true; },
    markClosingFetched(day) { if (day !== tradingDay) return Promise.resolve(); ledger.closingFetched = true; return keepLedger(); },
    async reassignDay(day) {
      if (halted?.tradingDay === tradingDay) {
        halted = { ...halted, tradingDay: day };
        await options.halts.save(halted).catch((error: unknown) => options.log?.error('scheduler.halt-save-failed', error, { source: options.source }));
      }
      tradingDay = day;
      ledger.tradingDay = day;
      delete ledger.closingFetched;
      await keepLedger();
    },
    market(id) {
      let view = views.get(id);
      if (!view) {
        view = {
          request: (request) => scheduler.request({ ...request, market: id }),
          get lastSnapshotSlot() { return marketBook(id).snapshotSlot; },
          markSnapshotSlot(slot) { marketBook(id).snapshotSlot = slot; return keepLedger(); },
          get closingFetched() { return marketBook(id).closingFetched === true; },
          markClosingFetched(day) { if (day !== marketBook(id).tradingDay) return Promise.resolve(); marketBook(id).closingFetched = true; return keepLedger(); },
          reassignDay(day) { const book = marketBook(id); book.tradingDay = day; delete book.closingFetched; return keepLedger(); },
          newTradingDay(day) {
            if (marketBook(id).tradingDay === day) return Promise.resolve();
            ledger.markets![id] = { tradingDay: day, backfills: {} };
            return keepLedger();
          },
          spareBytes(estimate) {
            const share = shareOf(id);
            return bytesLeft(estimate, limits.spareBytesFraction)
              && (!share || share.bytes + estimate <= budgetBytes() * limits.cappedBytesFraction * limits.cappedSpareFraction);
          },
        };
        views.set(id, view);
      }
      return view;
    },
    /** 停掉：排著的與之後進來的都回失敗（code 是 stopped）；已經送出去的照樣等來源回（最多到逾時）。 */
    stop() {
      stopped = true;
      if (timer !== undefined) timers.clearTimeout(timer);
      for (const waiting of queue.splice(0)) waiting.resolve({ ok: false, reason: 'failed', code: 'stopped' });
    },
  };
  return scheduler;
}
