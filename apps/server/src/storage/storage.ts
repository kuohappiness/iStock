// 儲存（docs/tasks/skeleton.md 3a 第 6 點、3b；D-004 第 5 點；D-005）：主執行緒這一邊。node:sqlite 的讀寫都是同步的，
// 在主執行緒跑會卡住即時推播，所以讀寫都交給背景執行緒：寫入一個（writer-worker.ts），K 線歷史的讀取一個（reader-worker.ts）。
// - K 棒先排在這裡，💡 每 1 秒送一批去寫（一次只有一批在寫）。
// - 排著的超過 💡 10,000 列：多出來的那一段先把「哪一段沒寫」送去記成缺口（訊息照順序處理，比之後的 K 棒先寫），再丟掉，
//   之後從來源回補（onDropped 告訴核心）。被強制結束、缺口還沒寫進去時，重開後從水位補回來。
// - 一批寫入失敗（磁碟滿、檔被別的程式鎖住）：下一次照順序再送同一批，💡 試 3 次還是失敗就照「丟掉」那條路：記缺口、告訴核心去補。
//   等鎖的時間 💡 5 秒（busy_timeout）。
// - close()：先把排著的都寫完再關（正常關機）。kill()：測試用，模擬被強制結束。
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { AlertEvent, AlertPushState, AlertResult, Bar, CorporateAction, InstrumentId, Micros, Snapshot, TradingDay, UserSettingChange, UserSettingResult, UserSettings, DeletedDrawingsResponse, DrawingsResponse } from '@istock/model';
import type { BarQuery, BarRow, DaySpan, GapRecord, InstrumentCache, LastClose, MinuteCoverage, ReassignResult, Watermark } from './market-db.ts';
import type { AlertCommit, AlertRecord, Applied, ClosedDay, CommandEnvelope, DeviceRecord, HaltRecord, LedgerRecord, PushSubscriptionRecord, Watchlist, WatchlistChange } from './userdata-db.ts';
import type { DrawingApplied, DrawingEnvelope } from './drawings-db.ts';
import type { IndexValue, PendingDetail, PendingRights, SavedShares, ShareRange, ShareRowInput, ShareSummary } from './shares-db.ts';
import type { NoticeDigest, NoticeImport, NoticeRow, NoticeSummary } from './notices-db.ts';
import { lockDir } from './lock.ts';
import { StorageError } from './protocol.ts';
import type { BackupResponse, ErrorInfo, ReaderResponse, ReadRequest, WriterRequest, WriterResponse } from './protocol.ts';
import type { Logger } from '../core/log.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export interface StorageOptions {
  /** 資料夾（已經用 prepareDataDir 檢查過）。 */
  dir: string;
  log?: Logger | undefined;
  /** 系統時鐘（epoch 微秒）：缺口的紀錄時間用。 */
  systemNow?: () => Micros;
  /** 💡 多久送一批 K 棒去寫（毫秒），預設 1,000。 */
  flushEveryMs?: number;
  /** 💡 排著的最多幾列，預設 10,000。 */
  maxQueue?: number;
  /** 💡 多久做一次被動的 WAL 回收（毫秒），預設 60,000。 */
  checkpointEveryMs?: number;
  /** 💡 檔被別的連線鎖住時等多久（毫秒），預設 5,000。 */
  busyTimeoutMs?: number;
  /** 💡 一批 K 棒寫入失敗時最多試幾次（之後照「丟掉」那條路記缺口），預設 3。 */
  writeTries?: number;
  /** 💡 一次最多讀幾列，預設 50,000。 */
  readMaxRows?: number;
  /** 一段讀幾列，預設 1,000。 */
  readChunkRows?: number;
  /** 測試用的關卡（見 protocol.ts）。 */
  writerGate?: SharedArrayBuffer | undefined;
  readerGate?: SharedArrayBuffer | undefined;
}

export interface ReadResult {
  bars: Bar[];
  /** 超過一次讀取的上限，後面的沒讀。 */
  truncated: boolean;
  cancelled: boolean;
}

export interface EncodedReadResult {
  bytes: Uint8Array | undefined;
  rows: number;
  truncated: boolean;
  cancelled: boolean;
}

export interface StorageStats {
  /** 排著、還沒送去寫的列數。 */
  queued: number;
  /** 送去寫、還沒寫好的列數。 */
  writing: number;
  written: number;
  dropped: number;
}

export interface Storage {
  enqueueBars(rows: readonly BarRow[]): void;
  recordGaps(gaps: readonly GapRecord[]): void;
  resolveGaps(gaps: readonly GapRecord[]): void;
  /** 把排著的都送去寫，等寫好。 */
  flush(): Promise<void>;
  watermarks(): Promise<Watermark[]>;
  openGaps(): Promise<GapRecord[]>;
  /** 當天的商品資料與參考價（market.sqlite 只留最新的一天）。market 是主要市場以外的那一個（市場規則的 id），各存各的。 */
  saveInstruments(tradingDay: TradingDay, value: InstrumentCache, market?: string): Promise<void>;
  loadInstruments(tradingDay: TradingDay, market?: string): Promise<InstrumentCache | undefined>;
  /** 最後一次刷新回來的全市場快照（market.sqlite 只留最新的一天）。 */
  saveSnapshots(tradingDay: TradingDay, value: Snapshot[], market?: string): Promise<void>;
  loadSnapshots(tradingDay: TradingDay, market?: string): Promise<Snapshot[]>;
  /** 除權息與其他價格調整（同一檔同一天只留一筆，後到的蓋掉先到的）。 */
  saveCorporateActions(actions: readonly CorporateAction[]): Promise<number>;
  loadCorporateActions(instrument: InstrumentId): Promise<CorporateAction[]>;
  /** 這一個交易日每一檔有成交（量大於 0）的日 K 的收盤（start 是那天日 K 的 start）。 */
  dailyClosesOn(day: TradingDay, start: Micros): Promise<LastClose[]>;
  /** 歷史資料的來源（交易所、K 棒資料模組）的日 K：直接寫進 bar（同一根就蓋掉）；replaced 是蓋掉別的來源、內容又不一樣的根數。 */
  importDailyBars(bars: readonly Bar[]): Promise<{ written: number; replaced: number; kept: number }>;
  /**
   * 歷史的 1 分 K（docs/tasks/minute-kbars.md 3.4）：規則同 importDailyBars（蓋掉伺服器自己合成的，不蓋比較優先的）。
   * replaceCore：這些是來源整天的結果，那幾天伺服器自己合成、來源沒有的那幾分鐘也刪掉（那一天之後就只有來源的）；
   * 合成的有成交、來源卻沒有那一分鐘的那一天不刪（來源還不完整）。
   */
  importMinuteBars(bars: readonly Bar[], options?: { replaceCore?: boolean }): Promise<{ written: number; replaced: number; kept: number }>;
  /** 刪掉 before 這一天以前的 1 分 K（每一種來源；docs/tasks/minute-kbars.md 3.9 只留最近一年）；回刪掉的根數。 */
  pruneMinuteBars(before: TradingDay): Promise<number>;
  /** 休市日改了：存著的 1 分 K、缺口與自己合的日 K 照 spans 重新對一次，一檔一次做完（market-db.ts reassignDays）。先 flush()：排著的不會改。 */
  reassignDays(instruments: readonly InstrumentId[], spans: readonly DaySpan[]): Promise<ReassignResult>;
  /** market.sqlite 裡跟著行情一起的進度（D-005 第 1 點：刪掉 market.sqlite 就跟著不見，重抓）。key 不能是 format。 */
  getMarketMeta(key: string): Promise<string | undefined>;
  setMarketMeta(key: string, value: string | undefined): Promise<void>;
  /** 一檔在 [from, to) 之間的日 K 與每一天 1 分 K 的根數（docs/tasks/minute-kbars.md 3.5）。 */
  minuteCoverage(instrument: InstrumentId, from: Micros, to: Micros): Promise<MinuteCoverage>;
  /** 歷史資料的來源的事件：蓋掉伺服器從參考價看出來的（草案 2.10）；mismatched 是參考價不一樣的筆數。 */
  importCorporateActions(actions: readonly CorporateAction[]): Promise<{ saved: number; mismatched: number }>;
  /** 除權息公告的原文（notices-db.ts）：存一個市場這次抓到的，與這次看到哪幾天的；只增不改，回新存了幾則。 */
  saveNotices(venue: string, notices: readonly NoticeRow[], days: readonly string[]): Promise<number>;
  noticeSummary(): Promise<NoticeSummary>;
  noticeDigest(): Promise<NoticeDigest>;
  /** 全部寫成一個新的檔；從檔合回來（只補沒有的）。 */
  exportNotices(path: string): Promise<NoticeDigest>;
  importNotices(path: string): Promise<NoticeImport>;
  /** 每股股利、換發率（shares-db.ts）：存一張表這次抓到的。range 是這次問的那一段：裡面以前有、這次沒有的記成拿掉了；少太多的不收，sure 是照收。 */
  saveShares(source: string, venue: string, rows: readonly ShareRowInput[], range?: ShareRange, sure?: boolean): Promise<SavedShares>;
  /** 還要問明細的；before 是多久以前問過、沒有答案的可以再問。 */
  pendingShareDetails(source: string, before: Micros): Promise<PendingDetail[]>;
  pendingShareRights(source: string): Promise<PendingRights[]>;
  shareSummary(): Promise<ShareSummary>;
  /** 指數每天一個數字；回新的或改過的有幾天。 */
  saveIndexDays(index: string, days: readonly IndexValue[]): Promise<number>;
  readIndexDays(index: string, from: string): Promise<IndexValue[]>;
  readBars(query: BarQuery, options?: { signal?: AbortSignal | undefined }): Promise<ReadResult>;
  /**
   * 讀 K 線歷史、在背景執行緒直接編成草案 6.4 的二進位（送給裝置用）：主執行緒只收一個可轉移的 ArrayBuffer，不再轉換一次。
   * 取消時 bytes 是 undefined。
   */
  readBarsEncoded(query: BarQuery, options?: { signal?: AbortSignal | undefined }): Promise<EncodedReadResult>;
  backup(which: 'market' | 'userdata', dest: string): Promise<void>;
  checkpoint(which: 'market' | 'userdata', mode: 'PASSIVE' | 'TRUNCATE'): Promise<{ busy: number; log: number; checkpointed: number }>;
  journalMode(which: 'market' | 'userdata'): Promise<string>;
  getWatchlist(): Promise<Watchlist>;
  applyWatchlist(envelope: CommandEnvelope, now: Micros): Promise<{ applied: Applied; change?: WatchlistChange | undefined }>;
  addDevice(device: DeviceRecord): Promise<void>;
  listDevices(): Promise<DeviceRecord[]>;
  revokeDevice(id: string, at: Micros): Promise<boolean>;
  revokeAllDevices(at: Micros): Promise<string[]>;
  touchDevice(id: string, at: Micros): Promise<void>;
  getSetting(key: string): Promise<string | undefined>;
  setSetting(key: string, value: string | undefined): Promise<void>;
  /** 跟著人走的設定（docs/tasks/ma-lines.md 3.8）。 */
  userSettings(): Promise<UserSettings>;
  /** value 是 null 就刪掉。 */
  putUserSetting(key: string, value: unknown): Promise<{ result: UserSettingResult; change?: UserSettingChange | undefined }>;
  /** 使用者畫的線（userdata 第 7 版，docs/tasks/drawing.md 第 2 段）：全部沒刪的、最近刪掉的、做一個指令、每日整理。 */
  drawings(): Promise<DrawingsResponse>;
  deletedDrawings(now: Micros): Promise<DeletedDrawingsResponse>;
  applyDrawing(envelope: DrawingEnvelope, now: Micros): Promise<DrawingApplied>;
  purgeDrawings(now: Micros): Promise<number>;
  closedDays(): Promise<ClosedDay[]>;
  /** 幾個市場一起標、一起取消：都存進去，或都沒有。 */
  markClosed(days: readonly ClosedDay[]): Promise<void>;
  /** 取消標記；回傳有沒有任何一筆。 */
  unmarkClosed(venues: readonly string[], tradingDay: string): Promise<boolean>;
  pushSubscriptions(deviceId?: string): Promise<PushSubscriptionRecord[]>;
  savePushSubscription(subscription: PushSubscriptionRecord): Promise<boolean>;
  deletePushSubscription(endpoint: string): Promise<boolean>;
  loadHalt(source: string): Promise<HaltRecord | undefined>;
  saveHalt(halt: HaltRecord): Promise<void>;
  clearHalt(source: string): Promise<void>;
  /** 向來源查詢的帳（送出之前先存）。 */
  loadLedger(source: string): Promise<LedgerRecord | undefined>;
  saveLedger(ledger: LedgerRecord): Promise<void>;
  /** 到價提醒（第一批 4a；說明見 userdata-db.ts）。 */
  loadAlerts(): Promise<AlertRecord[]>;
  alertOp(opId: string): Promise<AlertResult | undefined>;
  commitAlert(commit: AlertCommit): Promise<void>;
  saveAlertState(alert: AlertRecord): Promise<void>;
  recordAlertEvent(event: Omit<AlertEvent, 'id'>, alert?: AlertRecord): Promise<number>;
  setAlertEventPush(id: number, push: AlertPushState): Promise<void>;
  alertEvents(since: Micros, limit: number): Promise<AlertEvent[]>;
  pendingAlertEvents(): Promise<AlertEvent[]>;
  /** 寫入的佇列滿了丟掉的那一段（核心排進回補）。回傳取消的函式。 */
  onDropped(listener: (gaps: GapRecord[]) => void): () => void;
  /** 背景執行緒當掉了（不是 close／kill）：之後的寫入與讀取都會失敗，伺服器該結束、讓服務管理員重開。只通知一次。 */
  onCrash(listener: (error: Error) => void): () => void;
  stats(): StorageStats;
  /** 還沒讀完的讀取：每一個最多開著一條連線，連線放掉之後才算讀完。 */
  readonly readerConnections: number;
  /** 正常關機：排著的都寫完再關。 */
  close(): Promise<void>;
  /** 測試用：模擬被強制結束（排著的不寫）。 */
  kill(): Promise<void>;
}

const workerUrl = (name: string) => new URL(`./${name}`, import.meta.url);

function waitReady(worker: Worker): Promise<void> {
  return new Promise((resolve, reject) => {
    const onMessage = (message: WriterResponse | ReaderResponse) => {
      if (message.type === 'ready') { cleanup(); resolve(); }
      else if (message.type === 'init-error') { cleanup(); reject(new StorageError(message.error)); }
    };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const onExit = (code: number) => { cleanup(); reject(new Error(`儲存的背景執行緒啟動時結束了（${code}）`)); };
    const cleanup = () => { worker.off('message', onMessage); worker.off('error', onError); worker.off('exit', onExit); };
    worker.on('message', onMessage);
    worker.on('error', onError);
    worker.on('exit', onExit);
  });
}

/** 開兩個背景執行緒、打開兩個檔；檔的格式版本比程式新時丟出錯誤（code 是 FORMAT_TOO_NEW）。 */
export async function openStorage(options: StorageOptions): Promise<Storage> {
  const flushEveryMs = options.flushEveryMs ?? 1000;
  const maxQueue = options.maxQueue ?? 10_000;
  const systemNow = options.systemNow ?? (() => Date.now() * 1000);
  const busyTimeoutMs = options.busyTimeoutMs ?? 5_000;
  const writeTries = options.writeTries ?? 3;
  // 同一個資料夾同時只讓一個伺服器用（lock.ts）。
  const lock = lockDir(options.dir);
  const writer = new Worker(workerUrl('writer-worker.ts'), {
    workerData: { dir: options.dir, checkpointEveryMs: options.checkpointEveryMs ?? 60_000, busyTimeoutMs, gate: options.writerGate },
  });
  try {
    await waitReady(writer);
  } catch (error) {
    await writer.terminate();
    lock.release();
    throw error;
  }
  const reader = new Worker(workerUrl('reader-worker.ts'), { workerData: { dir: options.dir, busyTimeoutMs, gate: options.readerGate } });
  try {
    await waitReady(reader);
  } catch (error) {
    await Promise.all([writer.terminate(), reader.terminate()]);
    lock.release();
    throw error;
  }

  let nextId = 1;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  /** 還沒讀完的（每一個最多開著一條連線；連線放掉之後才算讀完）。 */
  const reads = new Map<number, { bars: Bar[]; resolve: (value: ReadResult & { rows: number; bytes?: ArrayBuffer | undefined }) => void; reject: (error: Error) => void }>();
  let closed = false;
  let closing: Promise<void> | undefined;
  let crashed: Error | undefined;

  const crashListeners = new Set<(error: Error) => void>();
  /** 等著回應的都失敗（不然一直等）。 */
  const rejectWaiting = (error: Error) => {
    for (const p of pending.values()) p.reject(error);
    pending.clear();
    for (const r of reads.values()) r.reject(error);
    reads.clear();
  };
  const failAll = (error: Error) => {
    const first = crashed === undefined;
    crashed ??= error;
    rejectWaiting(error);
    if (first && !closed) for (const listener of crashListeners) listener(error);
  };
  /** 關掉之後的請求：直接失敗（例如啟動到一半就關機，還在等儲存的那一步才結束得了）。 */
  const closedError = () => new StorageError({ name: 'StorageError', code: 'CLOSED', message: '儲存已經關了' });

  writer.on('message', (message: WriterResponse) => {
    if (message.type !== 'result') return;
    const p = pending.get(message.id);
    if (!p) return;
    pending.delete(message.id);
    if (message.ok) p.resolve(message.value);
    else p.reject(new StorageError(message.error));
  });
  writer.on('error', (error: Error) => { options.log?.error('storage.writer-crashed', error); failAll(error); });
  writer.on('exit', () => { if (!closed) failAll(new Error('寫入的背景執行緒結束了')); });
  reader.on('message', (message: ReaderResponse) => {
    if (message.type !== 'read-chunk' && message.type !== 'read-result' && message.type !== 'read-error') return;
    const r = reads.get(message.id);
    if (!r) return;
    if (message.type === 'read-chunk') { for (const bar of message.bars) r.bars.push(bar); return; }
    reads.delete(message.id);
    if (message.type === 'read-error') r.reject(new StorageError(message.error));
    else r.resolve({ bars: message.cancelled ? [] : r.bars, truncated: message.truncated, cancelled: message.cancelled, rows: message.rows, bytes: message.bytes });
  });
  // 讀取的背景執行緒當掉：等著的讀取都失敗（不然一直等），之後的讀取也失敗。
  reader.on('error', (error: Error) => { options.log?.error('storage.reader-crashed', error); failAll(error); });
  reader.on('exit', () => { if (!closed) failAll(new Error('讀取的背景執行緒結束了')); });

  const request = <T>(message: DistributiveOmit<WriterRequest, 'id'>): Promise<T> => {
    if (crashed) return Promise.reject(crashed);
    if (closed) return Promise.reject(closedError());
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      writer.postMessage({ ...message, id } as WriterRequest);
    });
  };

  // ---- K 棒的佇列 ----
  let queue: BarRow[] = [];
  let writing = 0;
  let written = 0;
  let dropped = 0;
  let inflight: Promise<void> | undefined;
  const droppedListeners = new Set<(gaps: GapRecord[]) => void>();

  /** 補好的缺口：跟著下一批 K 棒送（補上的 K 棒在這一批或之前的批），在同一個交易裡、K 棒之後寫。 */
  let resolves: GapRecord[] = [];
  /** 還沒送去記的缺口（丟掉的那幾段、記不進去要再記的）：每條資料流合成一段（佇列一直滿時，不會每丟一次就多一列缺口）。 */
  const droppedGaps = new Map<string, GapRecord>();
  let droppedSinceLog = 0;

  /** 照資料流合進還沒送去記的缺口。 */
  const mergeDropped = (gaps: readonly GapRecord[]) => {
    for (const gap of gaps) {
      const key = `${gap.instrument}|${gap.interval}|${gap.tradingDay}`;
      const merged = droppedGaps.get(key);
      droppedGaps.set(key, merged ? { ...merged, from: Math.min(merged.from, gap.from), to: Math.max(merged.to, gap.to) } : { ...gap });
    }
  };

  /** 記缺口：記不進去的話留著，下一批之前再記一次（丟掉的那幾段與交接時發現的都一樣：缺口先記再丟）。 */
  const recordGaps = (gaps: readonly GapRecord[]) => {
    if (!gaps.length) return;
    request<number>({ type: 'gaps', gaps: [...gaps], now: systemNow() }).catch((error: unknown) => {
      options.log?.error('storage.gap-failed', error);
      if (!closed && !crashed) mergeDropped(gaps);
    });
  };

  /** 把丟掉的缺口送去記：寫入的背景執行緒照順序處理，所以比之後送的 K 棒（與補好的紀錄）先寫。 */
  const postDroppedGaps = () => {
    if (droppedSinceLog) {
      options.log?.warn('storage.queue-full', { dropped: droppedSinceLog, gaps: droppedGaps.size });
      droppedSinceLog = 0;
    }
    if (!droppedGaps.size) return;
    recordGaps([...droppedGaps.values()]);
    droppedGaps.clear();
  };

  /** 丟掉這幾列：正式的那一份記成缺口（下一批之前送去記）、告訴核心去補。 */
  const drop = (rows: readonly BarRow[]) => {
    dropped += rows.length;
    droppedSinceLog += rows.length;
    const gaps = gapsOf(rows);
    mergeDropped(gaps);
    if (gaps.length) for (const listener of droppedListeners) listener(gaps);
    return gaps;
  };

  /** 同一批連續失敗的次數。 */
  let failures = 0;

  /** 背景執行緒當掉之後還排著的：寫不進去了，放掉（資料庫裡開著的缺口照樣開著，下次啟動再補）。只記一行。 */
  const discardAfterCrash = () => {
    if (!queue.length && !resolves.length && !droppedGaps.size) return;
    options.log?.warn('storage.discarded-after-crash', { rows: queue.length, resolves: resolves.length, gaps: droppedGaps.size });
    queue = [];
    resolves = [];
    droppedGaps.clear();
  };

  /** 還有要送的（背景執行緒當掉之後就沒有了：送不出去）。 */
  const hasWork = () => !crashed && (queue.length > 0 || resolves.length > 0 || inflight !== undefined || droppedGaps.size > 0);

  const sendBatch = (): Promise<void> => {
    if (inflight) return inflight;
    if (crashed) { discardAfterCrash(); return Promise.resolve(); }
    postDroppedGaps();
    if (!queue.length && !resolves.length) return Promise.resolve();
    const rows = queue;
    const resolved = resolves;
    queue = [];
    resolves = [];
    writing = rows.length;
    inflight = request<number>({ type: 'bars', rows, resolves: resolved, now: systemNow() }).then(
      () => { written += rows.length; failures = 0; },
      (error: unknown) => {
        failures++;
        if (failures < writeTries && !crashed) {
          // 照順序放回最前面，下一次再送。
          options.log?.warn('storage.write-retry', { rows: rows.length, failures, error });
          queue = rows.concat(queue);
          resolves = resolved.concat(resolves);
          return;
        }
        options.log?.error('storage.write-failed', error, { rows: rows.length, resolves: resolved.length, failures });
        failures = 0;
        // 這一批帶的「補好了」一起放掉、不再送：放回去的話，一直寫不進去時 flush()／close() 永遠等不完。
        // 資料庫裡那幾個缺口還開著，下次啟動再補（和丟掉的 K 棒一樣，寧可多補）。
        drop(rows);
      },
    ).finally(() => { writing = 0; inflight = undefined; });
    return inflight;
  };

  const timer = setInterval(() => { void sendBatch(); }, flushEveryMs);
  timer.unref();

  /** 丟掉的那幾列：正式的那一份照資料流與交易日記成缺口（即時合成的那一份只記數）。 */
  const gapsOf = (rows: readonly BarRow[]): GapRecord[] => {
    const byStream = new Map<string, GapRecord>();
    for (const { table, bar } of rows) {
      if (table !== 'bar') continue;
      const key = `${bar.instrument}|${bar.interval}|${bar.tradingDay}`;
      const gap = byStream.get(key);
      if (!gap) byStream.set(key, { instrument: bar.instrument, interval: bar.interval, tradingDay: bar.tradingDay, from: bar.start, to: bar.start, reason: 'queue' });
      else { gap.from = Math.min(gap.from, bar.start); gap.to = Math.max(gap.to, bar.start); }
    }
    return [...byStream.values()];
  };

  const readerRequest = (query: BarQuery, signal?: AbortSignal, encoded = false): Promise<ReadResult & { rows: number; bytes?: ArrayBuffer | undefined }> => {
    const id = nextId++;
    const cancel = new SharedArrayBuffer(4);
    const flag = new Int32Array(cancel);
    const message: ReadRequest = { type: 'read', id, query, maxRows: options.readMaxRows ?? 50_000, chunkRows: options.readChunkRows ?? 1000, cancel, encoded };
    if (crashed) return Promise.reject(crashed);
    if (closed) return Promise.reject(closedError());
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { resolve({ bars: [], truncated: false, cancelled: true, rows: 0 }); return; }
      reads.set(id, { bars: [], resolve, reject });
      signal?.addEventListener('abort', () => { Atomics.store(flag, 0, 1); Atomics.notify(flag, 0); }, { once: true });
      reader.postMessage(message);
    });
  };

  return {
    enqueueBars(rows) {
      // 背景執行緒當掉之後寫不進去：不排（重開之後從水位接著補）。
      if (closed || crashed) return;
      const room = Math.max(0, maxQueue - queue.length - writing);
      if (rows.length <= room) { for (const row of rows) queue.push(row); return; }
      for (const row of rows.slice(0, room)) queue.push(row);
      // 先記「哪一段沒寫」（下一批 K 棒之前送去記），再丟掉那一段。
      drop(rows.slice(room));
    },
    recordGaps(gaps) {
      postDroppedGaps();
      recordGaps(gaps);
    },
    resolveGaps(gaps) {
      if (closed || crashed) return;
      for (const gap of gaps) resolves.push(gap);
    },
    async flush() {
      while (hasWork()) await sendBatch();
      if (crashed) discardAfterCrash();
    },
    watermarks: () => request({ type: 'watermarks' }),
    openGaps: () => request({ type: 'open-gaps' }),
    saveInstruments: (tradingDay, value, market) => request({ type: 'instruments.save', market, tradingDay, value, now: systemNow() }),
    loadInstruments: (tradingDay, market) => request({ type: 'instruments.load', market, tradingDay }),
    saveCorporateActions: (actions) => request({ type: 'actions.save', actions: [...actions] }),
    loadCorporateActions: (instrument) => request({ type: 'actions.load', instrument }),
    dailyClosesOn: (day, start) => request({ type: 'daily.closes-on', day, start }),
    importDailyBars: (bars) => request({ type: 'history.bars', bars: [...bars] }),
    importMinuteBars: (bars, minuteOptions) => request({ type: 'history.minute', bars: [...bars], replaceCore: minuteOptions?.replaceCore === true }),
    pruneMinuteBars: (before) => request({ type: 'minute.prune', before }),
    reassignDays: (instruments, spans) => request({ type: 'days.reassign', instruments: [...instruments], spans: [...spans] }),
    getMarketMeta: (key) => request({ type: 'market.meta.get', key }),
    setMarketMeta: (key, value) => request({ type: 'market.meta.set', key, value }),
    minuteCoverage: (instrument, from, to) => request({ type: 'minute.coverage', instrument, from, to }),
    importCorporateActions: (actions) => request({ type: 'history.actions', actions: [...actions] }),
    saveNotices: (venue, notices, days) => request({ type: 'notices.save', venue, notices: [...notices], days: [...days], now: systemNow() }),
    noticeSummary: () => request({ type: 'notices.summary' }),
    noticeDigest: () => request({ type: 'notices.digest' }),
    exportNotices: (path) => request({ type: 'notices.export', path }),
    importNotices: (path) => request({ type: 'notices.import', path }),
    saveShares: (source, venue, rows, range, sure) => request({ type: 'shares.save', source, venue, rows: [...rows], range, sure, now: systemNow() }),
    pendingShareDetails: (source, before) => request({ type: 'shares.pending', source, before }),
    pendingShareRights: (source) => request({ type: 'shares.pendingRights', source }),
    shareSummary: () => request({ type: 'shares.summary' }),
    saveIndexDays: (index, days) => request({ type: 'index.save', index, days: [...days], now: systemNow() }),
    readIndexDays: (index, from) => request({ type: 'index.read', index, from }),
    saveSnapshots: (tradingDay, value, market) => request({ type: 'snapshots.save', market, tradingDay, value, now: systemNow() }),
    loadSnapshots: (tradingDay, market) => request({ type: 'snapshots.load', market, tradingDay }),
    readBars: async (query, readOptions) => {
      const { bars, truncated, cancelled } = await readerRequest(query, readOptions?.signal);
      return { bars, truncated, cancelled };
    },
    readBarsEncoded: async (query, readOptions) => {
      const { rows, bytes, truncated, cancelled } = await readerRequest(query, readOptions?.signal, true);
      return { rows, truncated, cancelled, bytes: !cancelled && bytes ? new Uint8Array(bytes) : undefined };
    },
    backup(which, dest) {
      if (crashed) return Promise.reject(crashed);
      if (closed) return Promise.reject(closedError());
      const path = join(options.dir, which === 'market' ? 'market.sqlite' : 'userdata.sqlite');
      const worker = new Worker(workerUrl('backup-worker.ts'), { workerData: { path, dest, busyTimeoutMs } });
      return new Promise<void>((resolve, reject) => {
        worker.once('message', (message: BackupResponse) => {
          if (message.type === 'backup-done') resolve();
          else reject(new StorageError(message.error));
        });
        worker.once('error', reject);
        worker.once('exit', () => reject(new Error('備份的背景執行緒結束了')));
      }).finally(() => { void worker.terminate(); });
    },
    checkpoint: (which, mode) => request({ type: 'checkpoint', which, mode }),
    journalMode: (which) => request({ type: 'journal-mode', which }),
    getWatchlist: () => request({ type: 'watchlist.get' }),
    applyWatchlist: (envelope, now) => request({ type: 'watchlist.apply', envelope, now }),
    addDevice: (device) => request({ type: 'device.add', device }),
    listDevices: () => request({ type: 'device.list' }),
    revokeDevice: (id, at) => request({ type: 'device.revoke', deviceId: id, at }),
    revokeAllDevices: (at) => request({ type: 'device.revoke-all', at }),
    touchDevice: (id, at) => request({ type: 'device.touch', deviceId: id, at }),
    getSetting: (key) => request({ type: 'setting.get', key }),
    setSetting: (key, value) => request({ type: 'setting.set', key, value, now: systemNow() }),
    userSettings: () => request({ type: 'usersettings.get' }),
    putUserSetting: (key, value) => request({ type: 'usersettings.put', key, value, now: systemNow() }),
    drawings: () => request({ type: 'drawings.list' }),
    deletedDrawings: (now) => request({ type: 'drawings.deleted', now }),
    applyDrawing: (envelope, now) => request({ type: 'drawings.apply', envelope, now }),
    purgeDrawings: (now) => request({ type: 'drawings.purge', now }),
    closedDays: () => request({ type: 'closed.list' }),
    markClosed: (days) => request({ type: 'closed.mark', days }),
    unmarkClosed: (venues, tradingDay) => request({ type: 'closed.unmark', venues, tradingDay }),
    pushSubscriptions: (deviceId) => request({ type: 'push.list', deviceId }),
    savePushSubscription: (subscription) => request({ type: 'push.save', subscription }),
    deletePushSubscription: (endpoint) => request({ type: 'push.delete', endpoint }),
    loadHalt: (source) => request({ type: 'halt.load', source }),
    saveHalt: (halt) => request({ type: 'halt.save', halt }),
    clearHalt: (source) => request({ type: 'halt.clear', source }),
    loadLedger: (source) => request({ type: 'ledger.load', source }),
    saveLedger: (ledger) => request({ type: 'ledger.save', ledger, now: systemNow() }),
    loadAlerts: () => request({ type: 'alerts.load' }),
    alertOp: (opId) => request({ type: 'alerts.op', opId }),
    commitAlert: (commit) => request({ type: 'alerts.commit', commit, now: systemNow() }),
    saveAlertState: (alert) => request({ type: 'alerts.state', alert }),
    recordAlertEvent: (event, alert) => request({ type: 'alerts.event', event, alert, now: systemNow() }),
    setAlertEventPush: (eventId, push) => request({ type: 'alerts.event-push', eventId, push }),
    alertEvents: (since, limit) => request({ type: 'alerts.events', since, limit }),
    pendingAlertEvents: () => request({ type: 'alerts.pending' }),
    onDropped(listener) {
      droppedListeners.add(listener);
      return () => droppedListeners.delete(listener);
    },
    onCrash(listener) {
      crashListeners.add(listener);
      return () => crashListeners.delete(listener);
    },
    stats: () => ({ queued: queue.length, writing, written, dropped }),
    get readerConnections() { return reads.size; },
    close() {
      // 同時被呼叫兩次也只關一次（第二次等第一次做完）。
      closing ??= (async () => {
        if (closed) return;
        clearInterval(timer);
        try {
          while (hasWork()) await sendBatch();
          if (crashed) {
            discardAfterCrash();
          } else {
            const done = request<void>({ type: 'close' });
            closed = true;
            await done;
          }
        } finally {
          closed = true;
          await Promise.all([writer.terminate(), reader.terminate()]);
          // 關的時候還沒讀完的讀取（背景執行緒已經結束了）：失敗，不要一直等。
          rejectWaiting(closedError());
          lock.release();
        }
      })();
      return closing;
    },
    async kill() {
      closed = true;
      clearInterval(timer);
      failAll(new Error('儲存被強制結束'));
      await Promise.all([writer.terminate(), reader.terminate()]);
      lock.abandon();
    },
  };
}

export type { ErrorInfo };
