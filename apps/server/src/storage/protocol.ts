// 主執行緒和兩個儲存的背景執行緒之間的訊息（storage.ts、writer-worker.ts、reader-worker.ts 共用）。
import type { AlertEvent, AlertPushState, Bar, CorporateAction, InstrumentId, Micros, Snapshot, TradingDay } from '@istock/model';
import type { BarQuery, BarRow, DaySpan, GapRecord, InstrumentCache } from './market-db.ts';
import type { DrawingEnvelope } from './drawings-db.ts';
import type { NoticeRow } from './notices-db.ts';
import type { IndexValue, ShareRange, ShareRowInput } from './shares-db.ts';
import type { AlertCommit, AlertRecord, ClosedDay, CommandEnvelope, DeviceRecord, HaltRecord, LedgerRecord, PushSubscriptionRecord } from './userdata-db.ts';

export interface WriterInit {
  dir: string;
  checkpointEveryMs: number;
  /** 檔被別的連線鎖住時等多久（毫秒）。 */
  busyTimeoutMs: number;
  /** 測試用的關卡：Int32Array(2)，[0] 是 0 時停在下一個訊息之前，[1] 是 1 表示正停著。 */
  gate?: SharedArrayBuffer | undefined;
}

type Which = 'market' | 'userdata';

export type WriterRequest = { id: number } & (
  /** 一批 K 棒；resolves 是這一批（含之前的）寫進去之後才算補好的缺口：和 K 棒在同一個交易裡、K 棒之後寫。 */
  | { type: 'bars'; rows: BarRow[]; resolves: GapRecord[]; now: Micros }
  | { type: 'gaps'; gaps: GapRecord[]; now: Micros }
  | { type: 'watermarks' }
  | { type: 'open-gaps' }
  | { type: 'instruments.save'; market?: string | undefined; tradingDay: TradingDay; value: InstrumentCache; now: Micros }
  | { type: 'instruments.load'; market?: string | undefined; tradingDay: TradingDay }
  | { type: 'snapshots.save'; market?: string | undefined; tradingDay: TradingDay; value: Snapshot[]; now: Micros }
  | { type: 'snapshots.load'; market?: string | undefined; tradingDay: TradingDay }
  | { type: 'actions.save'; actions: CorporateAction[] }
  | { type: 'actions.load'; instrument: InstrumentId }
  | { type: 'daily.closes-on'; day: TradingDay; start: Micros }
  | { type: 'history.bars'; bars: Bar[] }
  | { type: 'history.minute'; bars: Bar[]; replaceCore: boolean }
  | { type: 'minute.prune'; before: TradingDay }
  | { type: 'days.reassign'; instruments: InstrumentId[]; spans: DaySpan[] }
  | { type: 'market.meta.get'; key: string }
  | { type: 'market.meta.set'; key: string; value: string | undefined }
  | { type: 'minute.coverage'; instrument: InstrumentId; from: Micros; to: Micros }
  | { type: 'history.actions'; actions: CorporateAction[] }
  | { type: 'notices.save'; venue: string; notices: NoticeRow[]; days: string[]; now: Micros }
  | { type: 'notices.summary' }
  | { type: 'notices.digest' }
  | { type: 'notices.export'; path: string }
  | { type: 'notices.import'; path: string }
  | { type: 'shares.save'; source: string; venue: string; rows: ShareRowInput[]; range: ShareRange | undefined; sure: boolean | undefined; now: Micros }
  | { type: 'shares.pending'; source: string; before: Micros }
  | { type: 'shares.pendingRights'; source: string }
  | { type: 'shares.summary' }
  | { type: 'index.save'; index: string; days: IndexValue[]; now: Micros }
  | { type: 'index.read'; index: string; from: string }
  | { type: 'checkpoint'; which: Which; mode: 'PASSIVE' | 'TRUNCATE' }
  | { type: 'journal-mode'; which: Which }
  | { type: 'watchlist.get' }
  | { type: 'watchlist.apply'; envelope: CommandEnvelope; now: Micros }
  | { type: 'device.add'; device: DeviceRecord }
  | { type: 'device.list' }
  | { type: 'device.revoke'; deviceId: string; at: Micros }
  | { type: 'device.revoke-all'; at: Micros }
  | { type: 'device.touch'; deviceId: string; at: Micros }
  | { type: 'setting.get'; key: string }
  | { type: 'setting.set'; key: string; value: string | undefined; now: Micros }
  | { type: 'usersettings.get' }
  | { type: 'usersettings.put'; key: string; value: unknown; now: Micros }
  | { type: 'drawings.list' }
  | { type: 'drawings.deleted'; now: Micros }
  | { type: 'drawings.apply'; envelope: DrawingEnvelope; now: Micros }
  | { type: 'drawings.purge'; now: Micros }
  | { type: 'closed.list' }
  | { type: 'closed.mark'; days: readonly ClosedDay[] }
  | { type: 'closed.unmark'; venues: readonly string[]; tradingDay: string }
  | { type: 'push.list'; deviceId?: string | undefined }
  | { type: 'push.save'; subscription: PushSubscriptionRecord }
  | { type: 'push.delete'; endpoint: string }
  | { type: 'halt.load'; source: string }
  | { type: 'halt.save'; halt: HaltRecord }
  | { type: 'halt.clear'; source: string }
  | { type: 'ledger.load'; source: string }
  | { type: 'ledger.save'; ledger: LedgerRecord; now: Micros }
  | { type: 'alerts.load' }
  | { type: 'alerts.op'; opId: string }
  | { type: 'alerts.commit'; commit: AlertCommit; now: Micros }
  | { type: 'alerts.state'; alert: AlertRecord }
  | { type: 'alerts.event'; event: Omit<AlertEvent, 'id'>; alert?: AlertRecord | undefined; now: Micros }
  | { type: 'alerts.event-push'; eventId: number; push: AlertPushState }
  | { type: 'alerts.events'; since: Micros; limit: number }
  | { type: 'alerts.pending' }
  | { type: 'close' }
);

export interface ErrorInfo { name: string; code?: string | undefined; message: string }

export type WriterResponse =
  | { type: 'ready' }
  | { type: 'init-error'; error: ErrorInfo }
  | { type: 'result'; id: number; ok: true; value: unknown }
  | { type: 'result'; id: number; ok: false; error: ErrorInfo };

export interface BackupInit {
  path: string;
  dest: string;
  busyTimeoutMs: number;
}

export type BackupResponse = { type: 'backup-done' } | { type: 'backup-error'; error: ErrorInfo };

export interface ReaderInit {
  dir: string;
  busyTimeoutMs: number;
  /** 測試用的關卡：Int32Array(2)，[0] 是 0 時每讀完一段就停住，[1] 是 1 表示正停在一段讀到一半。 */
  gate?: SharedArrayBuffer | undefined;
}

export interface ReadRequest {
  type: 'read';
  id: number;
  query: BarQuery;
  maxRows: number;
  chunkRows: number;
  /** Int32Array(1)：主執行緒把 [0] 設成 1 就是取消，下一段之前停下。 */
  cancel: SharedArrayBuffer;
  /** 直接編成草案 6.4 的二進位、整包用可轉移的 ArrayBuffer 送回（送給裝置的 K 線歷史），不一段一段送 Bar。 */
  encoded?: boolean;
}

export type ReaderResponse =
  | { type: 'ready' }
  /** 讀到的一段（照順序）。 */
  | { type: 'read-chunk'; id: number; bars: Bar[] }
  /** 讀完了：交易結束、連線放掉之後才送。 */
  | { type: 'read-result'; id: number; truncated: boolean; cancelled: boolean; chunks: number; rows: number; bytes?: ArrayBuffer | undefined }
  | { type: 'read-error'; id: number; error: ErrorInfo };

/** 錯誤送回主執行緒時只帶名稱、代碼與訊息（log 模組再遮蔽一次）。 */
export function errorInfo(error: unknown): ErrorInfo {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return { name: error.name, code: typeof code === 'string' ? code : undefined, message: error.message };
  }
  return { name: 'Error', message: String(error) };
}

export class StorageError extends Error {
  readonly code: string | undefined;
  constructor(info: ErrorInfo) {
    super(info.message);
    this.name = info.name;
    this.code = info.code;
  }
}
