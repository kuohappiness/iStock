// userdata.sqlite：自選股、配對過的裝置、當天停掉查詢的狀態（D-005；docs/tasks/skeleton.md 3b；草案 6.5）。重抓不回來，要一起寫的放在這個檔。
// 第 2 版（骨架第 4 段）加上：設定（私人網路的網址）、使用者標記的休市日、裝置的推播訂閱（撤銷裝置時同一個交易刪掉）。
// 只在寫入的背景執行緒裡開（writer-worker.ts）；測試直接呼叫這裡的函式。
// - 格式版本記在整個檔一個（meta 的 format）。開啟時比程式新就拒絕、不動那個檔（先用唯讀的連線看）；要升級時先用 SQLite 的備份功能備份，
//   再在一個交易裡轉換，失敗就整個退回，原本的檔不變（D-004 第 5 點）。
// - 自選股的正本在伺服器。每個指令帶 op_id：收過的照原本的結果回、不再做一次；做指令與記 op_id 在同一個交易裡。watchlist_op 💡 留 7 天。
// - 排序、改名與刪除群組帶那個群組的 revision，舊了就拒絕（刪除的 revision 是第一批 3b 加的：另一台剛加進去的股票不會跟著不見）；群組的增刪與排序看整份清單的 revision（meta 的 groups_revision，規格的表格之外加的）。
// - 上限 💡 50 個群組、每個群組 500 檔、名稱 50 個字；被拒絕的指令什麼都不改。
// - 裝置的名稱（label）、鑰匙的雜湊都不寫進 log（log 模組也會擋）。
// 第 3 版（第一批第 4 段 4a）加上到價提醒：提醒的設定（alert）與紀錄（alert_event）。提醒的指令和自選股一樣帶 op_id，
// 做過的記在同一張 watchlist_op（加上「alert:」前綴，和自選股的 op_id 分開）。判斷與定邊在核心（core/alerts.ts），這裡只存：
// - 邊、最後觸發的交易日與補查的基準只在變的時候寫（不是每筆成交）；觸發時在同一個交易裡寫紀錄（推播待送）與停用。
// - 紀錄留 💡 90 天（用系統時鐘算，寫紀錄時順便刪更舊的）。
// 第 4 版（docs/tasks/ma-lines.md）加上跟著人走的設定（user_setting）：K 線每個週期的線這類，每台裝置都一樣的設定。
// 第 5 版（docs/tasks/watchlist-editing.md 第 2 段）在群組加上即時設定（live：auto、always、snapshot）：只加一欄、預設 auto，
// 原本的群組與股票不動。
// 第 6 版（docs/tasks/watchlist-editing.md 第 4 段）加上每一檔的備註（watchlist_note）：跟著股票走、不屬於哪一組，從群組移除也還在。
// 只多一張表，原本的群組與股票不動。備註的字是個人的資料：不寫進 log、不記進做過的指令（watchlist_op 只記改了哪幾檔）。
// 第 7 版（docs/tasks/drawing.md 第 2 段）加上使用者畫的線（drawing）：一條線一列，存整條的 JSON（核心格式 2.9），只多一張表。
// 線的指令和自選股一樣帶 op_id，做過的記在 watchlist_op（加上「drawing:」前綴），只記結果的編號、不記線的內容；
// 線的文字與畫了線的代號是個人的資料，不寫進 log。刪除先標記、保留 30 天（救得回），之後每日整理時清掉。
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { isValidInstrument } from '@istock/model';
import type { InstrumentId, Micros, TradingDay } from '@istock/model';
import { FormatTooNewError, hasTables, inTransaction, readFormat } from './format.ts';

export const LIMITS = { groups: 50, itemsPerGroup: 500, nameLength: 50 } as const;
/** 💡 做過的指令留 7 天（系統時鐘）。 */
export const OP_RETENTION_MICROS = 7 * 24 * 3600 * 1_000_000;

const SCHEMA_V1 = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE watchlist_group (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  position INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE watchlist_item (
  group_id TEXT NOT NULL REFERENCES watchlist_group(id) ON DELETE CASCADE,
  instrument TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (group_id, instrument)
);
CREATE TABLE watchlist_op (
  op_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  result TEXT NOT NULL,
  done_at INTEGER NOT NULL
);
CREATE INDEX watchlist_op_done ON watchlist_op (done_at);
CREATE TABLE device (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  key_hash BLOB NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER
);
CREATE TABLE source_halt (
  source TEXT PRIMARY KEY,
  trading_day TEXT NOT NULL,
  reason TEXT NOT NULL,
  halted_at INTEGER NOT NULL
);
CREATE TABLE query_ledger (
  source TEXT PRIMARY KEY,
  trading_day TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO meta (key, value) VALUES ('groups_revision', '0');
`;

/** 一個升級：第 n 個把第 n 版轉成第 n+1 版（在同一個交易裡跑）。 */
export type Migration = (db: DatabaseSync) => void;

/** 第 2 版（骨架第 4 段）：設定、使用者標記的休市日、推播訂閱。 */
const SCHEMA_V2 = `
CREATE TABLE setting (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE market_closed (
  venue TEXT NOT NULL,
  trading_day TEXT NOT NULL,
  marked_at INTEGER NOT NULL,
  PRIMARY KEY (venue, trading_day)
);
CREATE TABLE push_subscription (
  endpoint TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX push_subscription_device ON push_subscription (device_id);
`;

/**
 * 第 3 版（第一批第 4 段 4a）：到價提醒的設定與紀錄。
 * - alert：side 是 pending／met／unknown；level、level_day 是漲跌幅換算的當天價位；base_* 是補查的基準（4c）：
 *   邊變成「還沒到」那一刻的交易日與當天已知的最高、最低價。
 * - alert_event：kind 是 trigger／unsure／noBackfill；late 是 no／late／unknown；via 是 trade／snapshot／backfill；
 *   push 是 pending／sent／failed／none。提醒刪掉之後紀錄留著（商品、條件、價位抄一份在紀錄裡）。
 */
const SCHEMA_V3 = `
CREATE TABLE alert (
  id TEXT PRIMARY KEY,
  instrument TEXT NOT NULL,
  condition TEXT NOT NULL,
  value INTEGER NOT NULL,
  enabled INTEGER NOT NULL,
  daily INTEGER NOT NULL,
  side TEXT NOT NULL,
  level INTEGER,
  level_day TEXT,
  last_triggered_day TEXT,
  last_unsure_day TEXT,
  base_day TEXT,
  base_high INTEGER,
  base_low INTEGER,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE alert_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  alert_id TEXT,
  instrument TEXT,
  condition TEXT,
  value INTEGER,
  level INTEGER,
  trading_day TEXT NOT NULL,
  kind TEXT NOT NULL,
  trade_ts INTEGER,
  price INTEGER,
  recv_ts INTEGER NOT NULL,
  late TEXT NOT NULL,
  via TEXT NOT NULL,
  gap_from INTEGER,
  gap_to INTEGER,
  push TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX alert_event_created ON alert_event (created_at);
CREATE INDEX alert_event_push ON alert_event (push) WHERE push = 'pending';
`;

/**
 * 第 4 版（docs/tasks/ma-lines.md 3.8）：跟著人走的設定。一筆是「模組 id/名稱 → JSON 值」，同一台伺服器配對的每台裝置都一樣。
 * revision 是整份設定的版本（meta 的 user_settings_revision，每改一次加 1），每一筆記下最後改它時的版本。刪掉就是刪那一列。
 * user_settings_epoch 是建表時隨機產生的身分：從升級前的備份還原、再升級一次時會換，裝置看到換了就丟掉自己存的那份（版本號重新從 0 數）。
 */
const SCHEMA_V4 = `
CREATE TABLE user_setting (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO meta (key, value) VALUES ('user_settings_revision', '0');
INSERT INTO meta (key, value) VALUES ('user_settings_epoch', lower(hex(randomblob(8))));
`;

/** 群組的即時設定（第 2 段）：舊的群組都是 auto。 */
const SCHEMA_V5 = `
ALTER TABLE watchlist_group ADD COLUMN live TEXT NOT NULL DEFAULT 'auto';
`;

/** 每一檔的備註（第 4 段）：一檔一列，刪掉就是刪那一列；舊的檔升上來沒有備註。 */
const SCHEMA_V6 = `
CREATE TABLE watchlist_note (
  instrument TEXT PRIMARY KEY,
  note TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

/**
 * 使用者畫的線（第 7 版）：一條一列。body 是整條線的 JSON（不認得的欄位也照存）；revision 是這條線的版本（每改一次加 1，刪除、救回也算），
 * seq 是最後改它時整份的版本（meta 的 drawings_revision）；deleted_at 有值就是在刪除區（保留 30 天）。
 * drawings_epoch 同 user_settings_epoch：建表時隨機產生，從備份還原再升級時會換，裝置看到換了就丟掉自己存的那份。
 */
const SCHEMA_V7 = `
CREATE TABLE drawing (
  id TEXT PRIMARY KEY,
  instrument TEXT NOT NULL,
  body TEXT NOT NULL,
  revision INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX drawing_alive ON drawing (instrument) WHERE deleted_at IS NULL;
CREATE INDEX drawing_deleted ON drawing (deleted_at) WHERE deleted_at IS NOT NULL;
INSERT INTO meta (key, value) VALUES ('drawings_revision', '0');
INSERT INTO meta (key, value) VALUES ('drawings_epoch', lower(hex(randomblob(8))));
`;

/** 第 0 版（全新的檔）建出第 1 版的表格；之後每一個升一版。 */
export const MIGRATIONS: readonly Migration[] = [
  (db) => db.exec(SCHEMA_V1), (db) => db.exec(SCHEMA_V2), (db) => db.exec(SCHEMA_V3), (db) => db.exec(SCHEMA_V4), (db) => db.exec(SCHEMA_V5),
  (db) => db.exec(SCHEMA_V6), (db) => db.exec(SCHEMA_V7),
];
export const USERDATA_FORMAT = MIGRATIONS.length;

export interface OpenUserdataOptions {
  /** 測試用：換成假的升級（例如第 0 版升第 1 版時失敗）。 */
  migrations?: readonly Migration[];
  /** 系統時鐘（epoch 微秒）：備份檔的名稱用。 */
  now: () => Micros;
  /** 檔被別的連線鎖住時等多久（毫秒）。 */
  busyTimeoutMs?: number;
}

export interface OpenedUserdata {
  db: DatabaseSync;
  /** 升級前做的備份（沒有升級是 undefined）。 */
  backupPath?: string | undefined;
  upgradedFrom?: number | undefined;
}

/**
 * 用唯讀的連線看格式版本。WAL 模式的檔，唯讀的連線也會建出 -wal 與 -shm：原本都沒有的話，看完時 -wal 是空的、
 * -shm 只是共用的索引，就刪掉（格式比程式新而拒絕啟動時，不在別人的檔旁邊留東西）。呼叫的人已經鎖住整個資料夾
 * （lock.ts），沒有別的連線在用這兩個檔。-wal 不是空的就兩個都留著。
 */
export function probeFormat(path: string): number {
  const wal = `${path}-wal`;
  const shm = `${path}-shm`;
  const leftBefore = existsSync(wal) || existsSync(shm);
  const probe = new DatabaseSync(path, { readOnly: true });
  try {
    return readFormat(probe);
  } finally {
    probe.close();
    if (!leftBefore) {
      try {
        if (!existsSync(wal) || statSync(wal).size === 0) for (const file of [wal, shm]) rmSync(file, { force: true });
      } catch { /* 刪不掉就留著：下次開檔時 SQLite 照常用 */ }
    }
  }
}

const stamp = (micros: Micros) => new Date(Math.floor(micros / 1000)).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

/**
 * 開 userdata.sqlite：格式版本比程式新就丟出 FormatTooNewError（用唯讀的連線看，不動那個檔）；比程式舊就先備份到 backups/，
 * 再在一個交易裡升級（失敗時退回、丟出錯誤，原本的檔不變）。WAL 模式在升級成功之後才打開：打開會改檔頭。
 */
export async function openUserdata(path: string, options: OpenUserdataOptions): Promise<OpenedUserdata> {
  const migrations = options.migrations ?? MIGRATIONS;
  const target = migrations.length;
  if (existsSync(path)) {
    const format = probeFormat(path);
    if (format > target) throw new FormatTooNewError(basename(path), format, target);
  }
  const db = new DatabaseSync(path);
  try {
    if (options.busyTimeoutMs !== undefined) db.exec(`PRAGMA busy_timeout = ${Math.trunc(options.busyTimeoutMs)}`);
    const format = readFormat(db);
    if (format > target) throw new FormatTooNewError(basename(path), format, target);
    let backupPath: string | undefined;
    if (format < target) {
      if (hasTables(db)) {
        const dir = join(dirname(path), 'backups');
        mkdirSync(dir, { recursive: true });
        backupPath = join(dir, `${basename(path, '.sqlite')}-format${format}-${stamp(options.now())}.sqlite`);
        await backup(db, backupPath);
      }
      inTransaction(db, () => {
        for (let n = format; n < target; n++) migrations[n]!(db);
        db.prepare("INSERT INTO meta (key, value) VALUES ('format', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(String(target));
      });
    }
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA foreign_keys = ON');
    return { db, backupPath, upgradedFrom: format < target && backupPath ? format : undefined };
  } catch (error) {
    db.close();
    throw error;
  }
}

// ---- 自選股 ----

// 自選股的形狀和網頁 App 共用（packages/model/src/protocol.ts）。
import type { RejectCode, Watchlist, WatchlistChange, WatchlistCommand, WatchlistGroup } from '@istock/model';
export type { Watchlist, WatchlistChange, WatchlistCommand, WatchlistGroup } from '@istock/model';

export interface CommandEnvelope {
  opId: string;
  deviceId: string;
  command: WatchlistCommand;
}

import type { CommandResult } from '@istock/model';
export type { CommandResult, RejectCode } from '@istock/model';
import type { Alert, AlertEvent, AlertPushState, AlertResult } from '@istock/model';
import { checkNote, checkUserSetting, isGroupLive, NOTE_LIMITS, USER_SETTING_LIMITS } from '@istock/model';
import type { GroupLive } from '@istock/model';
import type { UserSettingChange, UserSettingResult, UserSettings } from '@istock/model';

export interface Applied {
  result: CommandResult;
  /** 這個 op_id 之前做過：回的是原本的結果，什麼都沒改，不用再推給裝置。 */
  repeated: boolean;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export function isValidId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

/** 商品代碼的格式：搬到 @istock/model（裝置上也用同一個），這裡照舊匯出。 */
export { isValidInstrument };

function isValidName(value: unknown): value is string {
  // 落單的代理字元（UTF-16 的半個字）進資料庫會變成 U+FFFD：在這裡就拒絕。
  if (typeof value !== 'string' || !value.isWellFormed() || CONTROL.test(value) || value.trim() !== value) return false;
  const length = [...value].length;
  return length >= 1 && length <= LIMITS.nameLength;
}

const isRevision = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isStringArray = (value: unknown, max: number): value is string[] => Array.isArray(value) && value.length <= max && value.every((v) => typeof v === 'string');

/** 指令的形狀對不對（裝置送來的，第 4 段經過 WebSocket）。 */
function checkShape(command: unknown): RejectCode | undefined {
  if (typeof command !== 'object' || command === null) return 'badCommand';
  const c = command as Record<string, unknown>;
  switch (c.op) {
    case 'add':
    case 'remove':
      if (!isValidId(c.groupId)) return 'badCommand';
      return isValidInstrument(c.instrument) ? undefined : 'badInstrument';
    case 'reorder':
      if (!isValidId(c.groupId) || !isRevision(c.revision) || !isStringArray(c.instruments, LIMITS.itemsPerGroup)) return 'badCommand';
      return undefined;
    case 'createGroup':
    case 'renameGroup':
      if (!isValidId(c.groupId) || (c.op === 'renameGroup' && !isRevision(c.revision))) return 'badCommand';
      return isValidName(c.name) ? undefined : 'badName';
    case 'deleteGroup':
      return isValidId(c.groupId) && isRevision(c.revision) ? undefined : 'badCommand';
    case 'reorderGroups':
      return isRevision(c.revision) && isStringArray(c.groupIds, LIMITS.groups) ? undefined : 'badCommand';
    case 'setLive':
      return isValidId(c.groupId) && isGroupLive(c.live) ? undefined : 'badCommand';
    case 'setNote':
      if (!isValidInstrument(c.instrument)) return 'badInstrument';
      return checkNote(c.note);
    case 'addItems':
    case 'removeItems':
    case 'moveItems':
      if (c.op === 'moveItems' ? !isValidId(c.from) || !isValidId(c.to) || c.from === c.to : !isValidId(c.groupId)) return 'badCommand';
      if (!Array.isArray(c.instruments) || c.instruments.length === 0 || c.instruments.length > LIMITS.itemsPerGroup) return 'badCommand';
      return c.instruments.every(isValidInstrument) ? undefined : 'badInstrument';
    default:
      return 'badCommand';
  }
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && new Set(a).size === a.length && a.every((x) => b.includes(x));

/** 被拒絕時用：丟出來讓交易退回，什麼都不改（op_id 另外記）。 */
class Reject extends Error {
  readonly code: RejectCode;
  constructor(code: RejectCode) {
    super(code);
    this.code = code;
  }
}

export interface HaltRecord {
  source: string;
  tradingDay: TradingDay;
  reason: 'rateLimited' | 'empty';
  haltedAt: Micros;
}

/**
 * 向一個來源查詢的帳（docs/tasks/skeleton.md 3a 第 5 點）：送出之前先存，重開伺服器之後照樣算（清掉行情也不會不見，D-005）。
 * 只存當天的；換到新的交易日就重來。
 */
export interface LedgerRecord {
  source: string;
  tradingDay: TradingDay;
  /** 自己記的：今天送出去的查詢估計的流量合計（位元組）。 */
  bytes: number;
  /** 來源的用量（core/scheduler.ts 檔頭〈來源早上沒有歸零〉）：今天最後讀到的、前一天最後讀到的（還不知道有沒有歸零）、確定沒歸零要扣掉的。 */
  reported?: number | undefined;
  previousUsed?: number | undefined;
  carried?: number | undefined;
  /** 今天送出去的 K 線歷史的次數（收盤以前的）、全部的次數。 */
  history: number;
  sent: number;
  /** 收盤後送出去的 K 線歷史的次數（不算進一天的上限，docs/tasks/minute-kbars.md 3.1）。 */
  historyAfterClose?: number;
  /** 今天剛從另一台換過來：不查歷史（docs/tasks/linux-host.md 3.5）。 */
  tookOver?: true;
  /** 盤中補過 K 棒的那幾檔與次數。 */
  backfills: Record<string, number>;
  /** 最近送出去的時間（系統時鐘，epoch 微秒）：短時間窗用。 */
  recent: Micros[];
  /** 全市場快照最後一次刷新算在哪一個時段（那個時段開始的時間，行情時鐘）。 */
  snapshotSlot?: Micros | undefined;
  /** 收盤後那一份全市場快照整份拿到了（和「哪個時段試過」分開記：試過、沒拿到的，備用的時段照樣再查）。 */
  closingFetched?: boolean | undefined;
  /** 主要市場以外的市場（市場規則的 id），各自照自己的交易日歸零；只跑一個市場時沒有。 */
  markets?: Record<string, MarketLedger>;
  /** 有自己上限的市場（core/scheduler.ts 的 capped）今天用掉的，也算在上面的 bytes、history 裡；跟著主要市場換日歸零。 */
  shares?: Record<string, MarketShare>;
}
export interface MarketShare { bytes: number; history: number }

/** 主要市場以外的一個市場在帳裡的那一格。 */
export type MarketLedger = Pick<LedgerRecord, 'tradingDay' | 'backfills' | 'snapshotSlot' | 'closingFetched'>;

export interface DeviceRecord {
  id: string;
  label: string;
  /** 裝置鑰匙的 SHA-256（32 位元組）。 */
  keyHash: Uint8Array;
  createdAt: Micros;
  lastSeenAt?: Micros | undefined;
  revokedAt?: Micros | undefined;
}

export interface ClosedDay { venue: string; tradingDay: TradingDay; markedAt: Micros }

export interface PushSubscriptionRecord {
  deviceId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: Micros;
}

/** 存在資料庫的一條提醒：裝置看到的那些，加上只有伺服器用的。 */
export interface AlertRecord extends Alert {
  /** 「判斷不了」最後標的交易日（同一條一天只標一次，4c）。 */
  lastUnsureDay?: TradingDay;
  /** 補查的基準（4c）：邊變成「還沒到」那一刻的交易日與當天已知的最高、最低價（還沒有高低就沒有）。 */
  baseDay?: TradingDay;
  baseHigh?: number;
  baseLow?: number;
}

/** 提醒的指令做好之後要存的：結果（op_id 收過的照這個回），加上新的那一條或刪掉的 id。 */
export interface AlertCommit {
  opId: string;
  deviceId: string;
  result: AlertResult;
  upsert?: AlertRecord | undefined;
  deleteId?: string | undefined;
}

export const ALERT_LIMITS = { alerts: 200 } as const;
/** 💡 紀錄留 90 天（系統時鐘）。 */
export const ALERT_EVENT_RETENTION_MICROS = 90 * 24 * 3600 * 1_000_000;

export interface UserdataStore {
  getWatchlist(): Watchlist;
  /** 做一個指令（同一個 op_id 只做一次）。 */
  apply(envelope: CommandEnvelope, now: Micros): Applied;
  /** 一個指令改過之後要推給裝置的內容。 */
  changeFor(result: Extract<CommandResult, { ok: true }>): WatchlistChange;
  /** 刪掉超過 7 天的指令紀錄。 */
  pruneOps(now: Micros): number;
  addDevice(device: DeviceRecord): void;
  listDevices(): DeviceRecord[];
  /** 撤銷（推播訂閱同一個交易刪掉）；已經撤銷的不改原本的時間。 */
  revokeDevice(id: string, at: Micros): boolean;
  /** 全部撤銷；回傳這次撤銷的 id。 */
  revokeAllDevices(at: Micros): string[];
  touchDevice(id: string, at: Micros): void;
  getSetting(key: string): string | undefined;
  /** value 是 undefined 就刪掉。 */
  setSetting(key: string, value: string | undefined, now: Micros): void;
  /** 跟著人走的設定（第 4 版）：全部與整份的版本。 */
  userSettings(): UserSettings;
  /** 存一筆（value 是 null 就刪掉）；鍵、值不合規定或超過數量上限的拒絕、什麼都不改。成功時回傳要推給其他裝置的那一筆。 */
  putUserSetting(key: string, value: unknown, now: Micros): { result: UserSettingResult; change?: UserSettingChange | undefined };
  closedDays(): ClosedDay[];
  /** 在一個交易裡標（取消）這幾個市場的。 */
  markClosed(days: readonly ClosedDay[]): void;
  /** 取消標記；回傳有沒有任何一筆。 */
  unmarkClosed(venues: readonly string[], tradingDay: string): boolean;
  pushSubscriptions(deviceId?: string): PushSubscriptionRecord[];
  /** 同一個端點再存一次就換成這一台、這一組鑰匙；裝置已經撤銷或不存在就回 false。 */
  savePushSubscription(subscription: PushSubscriptionRecord): boolean;
  deletePushSubscription(endpoint: string): boolean;
  loadHalt(source: string): HaltRecord | undefined;
  saveHalt(halt: HaltRecord): void;
  clearHalt(source: string): void;
  loadLedger(source: string): LedgerRecord | undefined;
  saveLedger(ledger: LedgerRecord, now: Micros): void;
  loadAlerts(): AlertRecord[];
  /** 這個 op_id 做過的提醒指令的結果（沒做過是 undefined）。 */
  alertOp(opId: string): AlertResult | undefined;
  /** 在一個交易裡記 op_id 的結果、存或刪那一條（被拒絕的只記結果）。 */
  commitAlert(commit: AlertCommit, now: Micros): void;
  /** 邊、價位、補查的基準、啟用與否變了：只改已經有的那一條（刪掉的不會因為晚到的寫入又出現）。 */
  saveAlertState(alert: AlertRecord): void;
  /** 寫一筆紀錄；有 alert 的話同一個交易改那一條（觸發時停用、記下最後觸發的交易日）。回傳紀錄的 id。順便刪 90 天以前的。 */
  recordAlertEvent(event: Omit<AlertEvent, 'id'>, alert: AlertRecord | undefined, now: Micros): number;
  setAlertEventPush(id: number, push: AlertPushState): void;
  /** 最近的紀錄（createdAt 不早於 since，新的在前）。 */
  alertEvents(since: Micros, limit: number): AlertEvent[];
  /** 推播還在「待送」的紀錄（伺服器在寫好紀錄之後、送出之前停掉的）。 */
  pendingAlertEvents(): AlertEvent[];
}

export function userdataStore(db: DatabaseSync): UserdataStore {
  const q = {
    groups: db.prepare('SELECT id, name, position, revision, live FROM watchlist_group ORDER BY position, id'),
    items: db.prepare('SELECT group_id, instrument FROM watchlist_item ORDER BY group_id, position'),
    group: db.prepare('SELECT id, name, position, revision, live FROM watchlist_group WHERE id = ?'),
    groupItems: db.prepare('SELECT instrument FROM watchlist_item WHERE group_id = ? ORDER BY position'),
    groupCount: db.prepare('SELECT count(*) AS n FROM watchlist_group'),
    itemCount: db.prepare('SELECT count(*) AS n FROM watchlist_item WHERE group_id = ?'),
    hasItem: db.prepare('SELECT 1 FROM watchlist_item WHERE group_id = ? AND instrument = ?'),
    insertItem: db.prepare('INSERT INTO watchlist_item (group_id, instrument, position) VALUES (?, ?, ?)'),
    deleteItem: db.prepare('DELETE FROM watchlist_item WHERE group_id = ? AND instrument = ?'),
    setItemPosition: db.prepare('UPDATE watchlist_item SET position = ? WHERE group_id = ? AND instrument = ?'),
    bump: db.prepare('UPDATE watchlist_group SET revision = revision + 1, updated_at = ? WHERE id = ?'),
    insertGroup: db.prepare('INSERT INTO watchlist_group (id, name, position, revision, updated_at) VALUES (?, ?, ?, 0, ?)'),
    rename: db.prepare('UPDATE watchlist_group SET name = ?, revision = revision + 1, updated_at = ? WHERE id = ?'),
    deleteGroup: db.prepare('DELETE FROM watchlist_group WHERE id = ?'),
    setLive: db.prepare('UPDATE watchlist_group SET live = ?, updated_at = ? WHERE id = ?'),
    notes: db.prepare('SELECT instrument, note FROM watchlist_note ORDER BY instrument'),
    note: db.prepare('SELECT note FROM watchlist_note WHERE instrument = ?'),
    noteCount: db.prepare('SELECT count(*) AS n FROM watchlist_note'),
    putNote: db.prepare('INSERT INTO watchlist_note (instrument, note, updated_at) VALUES (?, ?, ?) ON CONFLICT (instrument) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at'),
    deleteNote: db.prepare('DELETE FROM watchlist_note WHERE instrument = ?'),
    setGroupPosition: db.prepare('UPDATE watchlist_group SET position = ? WHERE id = ?'),
    groupIds: db.prepare('SELECT id FROM watchlist_group ORDER BY position, id'),
    groupsRevision: db.prepare("SELECT value FROM meta WHERE key = 'groups_revision'"),
    bumpGroupsRevision: db.prepare("UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'groups_revision'"),
    op: db.prepare('SELECT result FROM watchlist_op WHERE op_id = ?'),
    insertOp: db.prepare('INSERT INTO watchlist_op (op_id, device_id, result, done_at) VALUES (?, ?, ?, ?)'),
    pruneOps: db.prepare('DELETE FROM watchlist_op WHERE done_at < ?'),
    insertDevice: db.prepare('INSERT INTO device (id, label, key_hash, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?)'),
    devices: db.prepare('SELECT id, label, key_hash, created_at, last_seen_at, revoked_at FROM device ORDER BY created_at, id'),
    revoke: db.prepare('UPDATE device SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'),
    touch: db.prepare('UPDATE device SET last_seen_at = ? WHERE id = ?'),
    activeDevices: db.prepare('SELECT id FROM device WHERE revoked_at IS NULL ORDER BY created_at, id'),
    deviceActive: db.prepare('SELECT 1 FROM device WHERE id = ? AND revoked_at IS NULL'),
    deletePushOfDevice: db.prepare('DELETE FROM push_subscription WHERE device_id = ?'),
    getSetting: db.prepare('SELECT value FROM setting WHERE key = ?'),
    setSetting: db.prepare('INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'),
    deleteSetting: db.prepare('DELETE FROM setting WHERE key = ?'),
    userSettings: db.prepare('SELECT key, value, revision FROM user_setting ORDER BY key'),
    userSettingsRevision: db.prepare("SELECT value FROM meta WHERE key = 'user_settings_revision'"), // leak-ok: meta 表的列名，不是金鑰
    bumpUserSettings: db.prepare("UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'user_settings_revision'"), // leak-ok: meta 表的列名，不是金鑰
    userSettingsEpoch: db.prepare("SELECT value FROM meta WHERE key = 'user_settings_epoch'"), // leak-ok: meta 表的列名，不是金鑰
    userSettingCount: db.prepare('SELECT count(*) AS n FROM user_setting'),
    hasUserSetting: db.prepare('SELECT 1 FROM user_setting WHERE key = ?'),
    putUserSetting: db.prepare('INSERT INTO user_setting (key, value, revision, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, revision = excluded.revision, updated_at = excluded.updated_at'),
    deleteUserSetting: db.prepare('DELETE FROM user_setting WHERE key = ?'),
    closedDays: db.prepare('SELECT venue, trading_day, marked_at FROM market_closed ORDER BY venue, trading_day'),
    markClosed: db.prepare('INSERT INTO market_closed (venue, trading_day, marked_at) VALUES (?, ?, ?) ON CONFLICT (venue, trading_day) DO NOTHING'),
    unmarkClosed: db.prepare('DELETE FROM market_closed WHERE venue = ? AND trading_day = ?'),
    pushAll: db.prepare('SELECT device_id, endpoint, p256dh, auth, created_at FROM push_subscription ORDER BY created_at, endpoint'),
    pushOfDevice: db.prepare('SELECT device_id, endpoint, p256dh, auth, created_at FROM push_subscription WHERE device_id = ? ORDER BY created_at, endpoint'),
    savePush: db.prepare(`INSERT INTO push_subscription (endpoint, device_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (endpoint) DO UPDATE SET device_id = excluded.device_id, p256dh = excluded.p256dh, auth = excluded.auth, created_at = excluded.created_at`),
    deletePush: db.prepare('DELETE FROM push_subscription WHERE endpoint = ?'),
    loadHalt: db.prepare('SELECT source, trading_day, reason, halted_at FROM source_halt WHERE source = ?'),
    saveHalt: db.prepare(`INSERT INTO source_halt (source, trading_day, reason, halted_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (source) DO UPDATE SET trading_day = excluded.trading_day, reason = excluded.reason, halted_at = excluded.halted_at`),
    clearHalt: db.prepare('DELETE FROM source_halt WHERE source = ?'),
    loadLedger: db.prepare('SELECT trading_day, value FROM query_ledger WHERE source = ?'),
    alerts: db.prepare('SELECT * FROM alert ORDER BY created_at, id'),
    alertCount: db.prepare('SELECT count(*) AS n FROM alert'),
    alertExists: db.prepare('SELECT 1 FROM alert WHERE id = ?'),
    upsertAlert: db.prepare(`INSERT INTO alert (id, instrument, condition, value, enabled, daily, side, level, level_day, last_triggered_day, last_unsure_day,
      base_day, base_high, base_low, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET instrument = excluded.instrument, condition = excluded.condition, value = excluded.value, enabled = excluded.enabled,
      daily = excluded.daily, side = excluded.side, level = excluded.level, level_day = excluded.level_day, last_triggered_day = excluded.last_triggered_day,
      last_unsure_day = excluded.last_unsure_day, base_day = excluded.base_day, base_high = excluded.base_high, base_low = excluded.base_low,
      revision = excluded.revision, updated_at = excluded.updated_at`),
    updateAlertState: db.prepare(`UPDATE alert SET enabled = ?, side = ?, level = ?, level_day = ?, last_triggered_day = ?, last_unsure_day = ?,
      base_day = ?, base_high = ?, base_low = ?, revision = ?, updated_at = ? WHERE id = ?`),
    deleteAlert: db.prepare('DELETE FROM alert WHERE id = ?'),
    insertEvent: db.prepare(`INSERT INTO alert_event (alert_id, instrument, condition, value, level, trading_day, kind, trade_ts, price, recv_ts, late, via, gap_from, gap_to, push, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    pruneEvents: db.prepare('DELETE FROM alert_event WHERE created_at < ?'),
    setEventPush: db.prepare('UPDATE alert_event SET push = ? WHERE id = ?'),
    events: db.prepare('SELECT * FROM alert_event WHERE created_at >= ? ORDER BY id DESC LIMIT ?'),
    pendingEvents: db.prepare("SELECT * FROM alert_event WHERE push = 'pending' ORDER BY id"),
    saveLedger: db.prepare(`INSERT INTO query_ledger (source, trading_day, value, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (source) DO UPDATE SET trading_day = excluded.trading_day, value = excluded.value, updated_at = excluded.updated_at`),
  };

  const groupsRevision = () => Number((q.groupsRevision.get() as { value: string }).value);
  /** 資料庫裡的值不認得（只有更新的程式寫得出來）：當成 auto。 */
  const liveOf = (value: string): GroupLive => (isGroupLive(value) ? value : 'auto');
  const instrumentsOf = (id: string) => (q.groupItems.all(id) as { instrument: string }[]).map((r) => r.instrument);
  const readGroup = (id: string): WatchlistGroup | undefined => {
    const row = q.group.get(id) as { id: string; name: string; position: number; revision: number; live: string } | undefined;
    return row && { id: row.id, name: row.name, position: Number(row.position), revision: Number(row.revision), live: liveOf(row.live), items: instrumentsOf(id) };
  };
  const renumberGroups = (ids: readonly string[]) => ids.forEach((id, i) => q.setGroupPosition.run(i, id));
  const renumberItems = (groupId: string, instruments: readonly string[]) => instruments.forEach((instrument, i) => q.setItemPosition.run(i, groupId, instrument));
  const currentGroupIds = () => (q.groupIds.all() as { id: string }[]).map((r) => r.id);

  const noteOf = (instrument: string) => (q.note.get(instrument) as { note: string } | undefined)?.note;

  /** 一組加好幾檔（批次指令用）：已經在的跳過，加完超過上限就丟出 tooManyItems（交易退回，一檔都沒加）。回傳加了哪幾檔。 */
  const addMany = (groupId: string, instruments: readonly InstrumentId[]): InstrumentId[] => {
    const added: InstrumentId[] = [];
    let count = Number((q.itemCount.get(groupId) as { n: number }).n);
    for (const instrument of new Set(instruments)) {
      if (q.hasItem.get(groupId, instrument)) continue;
      if (count >= LIMITS.itemsPerGroup) throw new Reject('tooManyItems');
      q.insertItem.run(groupId, instrument, count++);
      added.push(instrument);
    }
    return added;
  };
  /** 一組拿掉好幾檔：不在的跳過，最後重排一次位置。回傳拿掉了哪幾檔。 */
  const removeMany = (groupId: string, instruments: readonly InstrumentId[]): InstrumentId[] => {
    const removed: InstrumentId[] = [];
    for (const instrument of new Set(instruments)) {
      if (!q.hasItem.get(groupId, instrument)) continue;
      q.deleteItem.run(groupId, instrument);
      removed.push(instrument);
    }
    if (removed.length) renumberItems(groupId, instrumentsOf(groupId));
    return removed;
  };

  /** 照指令改；被拒絕時丟出 Reject。回傳改過的與刪掉的群組（備註改了的那幾檔放在 notes，批次指令真的有變的那幾檔放在 items）。 */
  const run = (command: WatchlistCommand, now: Micros): { changed: string[]; deleted: string[]; notes?: InstrumentId[]; items?: InstrumentId[] } => {
    const requireGroup = (id: string) => {
      const row = q.group.get(id) as { id: string; name: string; revision: number } | undefined;
      if (!row) throw new Reject('unknownGroup');
      return { id: row.id, name: row.name, revision: Number(row.revision) };
    };
    switch (command.op) {
      case 'add': {
        const group = requireGroup(command.groupId);
        if (q.hasItem.get(group.id, command.instrument)) return { changed: [], deleted: [] };
        const count = Number((q.itemCount.get(group.id) as { n: number }).n);
        if (count >= LIMITS.itemsPerGroup) throw new Reject('tooManyItems');
        q.insertItem.run(group.id, command.instrument, count);
        q.bump.run(now, group.id);
        return { changed: [group.id], deleted: [] };
      }
      case 'remove': {
        const group = requireGroup(command.groupId);
        if (!q.hasItem.get(group.id, command.instrument)) return { changed: [], deleted: [] };
        q.deleteItem.run(group.id, command.instrument);
        renumberItems(group.id, instrumentsOf(group.id));
        q.bump.run(now, group.id);
        return { changed: [group.id], deleted: [] };
      }
      case 'reorder': {
        const group = requireGroup(command.groupId);
        if (command.revision !== group.revision) throw new Reject('staleRevision');
        if (!sameSet(command.instruments, instrumentsOf(group.id))) throw new Reject('notSameItems');
        renumberItems(group.id, command.instruments);
        q.bump.run(now, group.id);
        return { changed: [group.id], deleted: [] };
      }
      case 'createGroup': {
        if (q.group.get(command.groupId)) throw new Reject('groupExists');
        const count = Number((q.groupCount.get() as { n: number }).n);
        if (count >= LIMITS.groups) throw new Reject('tooManyGroups');
        q.insertGroup.run(command.groupId, command.name, count, now);
        q.bumpGroupsRevision.run();
        return { changed: [command.groupId], deleted: [] };
      }
      case 'renameGroup': {
        const group = requireGroup(command.groupId);
        if (command.revision !== group.revision) throw new Reject('staleRevision');
        if (group.name === command.name) return { changed: [], deleted: [] };
        q.rename.run(command.name, now, group.id);
        return { changed: [group.id], deleted: [] };
      }
      case 'deleteGroup': {
        const group = requireGroup(command.groupId);
        if (command.revision !== group.revision) throw new Reject('staleRevision');
        q.deleteGroup.run(command.groupId);
        renumberGroups(currentGroupIds());
        q.bumpGroupsRevision.run();
        return { changed: [], deleted: [command.groupId] };
      }
      case 'setLive': {
        // 不加群組的 revision：換即時設定不該讓另一台正要做的排序、改名、刪除被擋下來（它們看的是股票與名稱）。
        const row = q.group.get(command.groupId) as { live: string } | undefined;
        if (!row) throw new Reject('unknownGroup');
        if (liveOf(row.live) === command.live) return { changed: [], deleted: [] };
        q.setLive.run(command.live, now, command.groupId);
        return { changed: [command.groupId], deleted: [] };
      }
      case 'setNote': {
        // 不看群組：備註跟著股票走，不在任何一組的股票也可以有（從群組移除時不刪，加回來還在）
        const before = noteOf(command.instrument);
        if ((before ?? '') === command.note) return { changed: [], deleted: [] };
        if (command.note === '') q.deleteNote.run(command.instrument);
        else {
          if (before === undefined && Number((q.noteCount.get() as { n: number }).n) >= NOTE_LIMITS.notes) throw new Reject('tooManyNotes');
          q.putNote.run(command.instrument, command.note, now);
        }
        return { changed: [], deleted: [], notes: [command.instrument] };
      }
      case 'addItems': {
        const group = requireGroup(command.groupId);
        const added = addMany(group.id, command.instruments);
        if (added.length) q.bump.run(now, group.id);
        return { changed: added.length ? [group.id] : [], deleted: [], items: added };
      }
      case 'removeItems': {
        const group = requireGroup(command.groupId);
        const removed = removeMany(group.id, command.instruments);
        if (removed.length) q.bump.run(now, group.id);
        return { changed: removed.length ? [group.id] : [], deleted: [], items: removed };
      }
      case 'moveItems': {
        // 兩組都要在：另一台剛刪掉其中一組時整批不做（拿掉原群組的卻加不進目標，股票就兩邊都不見）
        const from = requireGroup(command.from);
        const to = requireGroup(command.to);
        const added = addMany(to.id, command.instruments);
        const removed = removeMany(from.id, command.instruments);
        if (added.length) q.bump.run(now, to.id);
        if (removed.length) q.bump.run(now, from.id);
        const changed = [...(removed.length ? [from.id] : []), ...(added.length ? [to.id] : [])];
        const moved = new Set([...added, ...removed]);
        return { changed, deleted: [], items: [...new Set(command.instruments)].filter((id) => moved.has(id)) };
      }
      case 'reorderGroups': {
        if (command.revision !== groupsRevision()) throw new Reject('staleRevision');
        if (!sameSet(command.groupIds, currentGroupIds())) throw new Reject('notSameItems');
        renumberGroups(command.groupIds);
        q.bumpGroupsRevision.run();
        return { changed: [], deleted: [] };
      }
    }
  };

  return {
    getWatchlist() {
      const items = new Map<string, InstrumentId[]>();
      for (const row of q.items.all() as { group_id: string; instrument: string }[]) {
        let list = items.get(row.group_id);
        if (!list) { list = []; items.set(row.group_id, list); }
        list.push(row.instrument);
      }
      const groups = (q.groups.all() as { id: string; name: string; position: number; revision: number; live: string }[])
        .map((g) => ({ id: g.id, name: g.name, position: Number(g.position), revision: Number(g.revision), live: liveOf(g.live), items: items.get(g.id) ?? [] }));
      const notes: Record<InstrumentId, string> = {};
      for (const row of q.notes.all() as { instrument: string; note: string }[]) notes[row.instrument] = row.note;
      return { format: USERDATA_FORMAT, groupsRevision: groupsRevision(), groups, notes };
    },

    apply(envelope, now) {
      if (!isValidId(envelope?.opId) || !isValidId(envelope.deviceId)) return { result: { ok: false, code: 'badOpId' }, repeated: false };
      const done = q.op.get(envelope.opId) as { result: string } | undefined;
      if (done) return { result: JSON.parse(done.result) as CommandResult, repeated: true };
      const shape = checkShape(envelope.command);
      let result: CommandResult;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (shape) throw new Reject(shape);
        const { changed, deleted, notes, items } = run(envelope.command, now);
        result = { ok: true, changedGroups: changed, deletedGroups: deleted, groupsRevision: groupsRevision(), ...(notes ? { changedNotes: notes } : {}), ...(items ? { items } : {}) };
        q.insertOp.run(envelope.opId, envelope.deviceId, JSON.stringify(result), now);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        if (!(error instanceof Reject)) throw error;
        // 被拒絕：清單什麼都沒改；這個 op_id 的結果照樣記下來，重送時回一樣的。
        result = { ok: false, code: error.code };
        q.insertOp.run(envelope.opId, envelope.deviceId, JSON.stringify(result), now);
      }
      return { result, repeated: false };
    },

    changeFor(result) {
      const groups: WatchlistGroup[] = [];
      for (const id of result.changedGroups) {
        const group = readGroup(id);
        if (group) groups.push(group);
      }
      const change: WatchlistChange = { groupsRevision: groupsRevision(), order: currentGroupIds(), groups, deleted: [...result.deletedGroups] };
      if (result.changedNotes?.length) {
        const notes: Record<InstrumentId, string | null> = {};
        for (const instrument of result.changedNotes) notes[instrument] = noteOf(instrument) ?? null;
        change.notes = notes;
      }
      return change;
    },

    pruneOps(now) {
      return Number(q.pruneOps.run(now - OP_RETENTION_MICROS).changes);
    },

    addDevice(device) {
      q.insertDevice.run(device.id, device.label, device.keyHash, device.createdAt, device.lastSeenAt ?? null, device.revokedAt ?? null);
    },
    listDevices() {
      return (q.devices.all() as Record<string, unknown>[]).map((r) => {
        const device: DeviceRecord = { id: String(r.id), label: String(r.label), keyHash: new Uint8Array(r.key_hash as Uint8Array), createdAt: Number(r.created_at) };
        if (r.last_seen_at !== null) device.lastSeenAt = Number(r.last_seen_at);
        if (r.revoked_at !== null) device.revokedAt = Number(r.revoked_at);
        return device;
      });
    },
    revokeDevice(id, at) {
      return inTransaction(db, () => {
        q.deletePushOfDevice.run(id);
        return Number(q.revoke.run(at, id).changes) > 0;
      });
    },
    revokeAllDevices(at) {
      return inTransaction(db, () => {
        const ids = (q.activeDevices.all() as { id: string }[]).map((r) => r.id);
        for (const id of ids) { q.deletePushOfDevice.run(id); q.revoke.run(at, id); }
        return ids;
      });
    },
    touchDevice(id, at) { q.touch.run(at, id); },
    getSetting(key) {
      const row = q.getSetting.get(key) as { value: string } | undefined;
      return row?.value;
    },
    setSetting(key, value, now) {
      if (value === undefined) q.deleteSetting.run(key);
      else q.setSetting.run(key, value, now);
    },
    userSettings() {
      const revision = Number((q.userSettingsRevision.get() as { value: string }).value);
      const items = (q.userSettings.all() as { key: string; value: string; revision: number }[])
        .map((r) => ({ key: r.key, value: JSON.parse(r.value) as unknown, revision: Number(r.revision) }));
      // 沒有那一列的第 4 版檔（只有開發中的版本建過）：給一個固定的，裝置照常用
      const epoch = (q.userSettingsEpoch.get() as { value: string } | undefined)?.value ?? 'v4';
      return { epoch, revision, items };
    },
    putUserSetting(key, value, now) {
      const code = checkUserSetting(key, value);
      if (code) return { result: { ok: false, code } };
      return inTransaction(db, () => {
        if (value !== null && !q.hasUserSetting.get(key) && Number((q.userSettingCount.get() as { n: number }).n) >= USER_SETTING_LIMITS.keys) {
          return { result: { ok: false as const, code: 'tooMany' as const } };
        }
        q.bumpUserSettings.run();
        const revision = Number((q.userSettingsRevision.get() as { value: string }).value);
        if (value === null) q.deleteUserSetting.run(key);
        else q.putUserSetting.run(key, JSON.stringify(value), revision, now);
        return { result: { ok: true as const, revision }, change: { key, value, revision } };
      });
    },
    closedDays() {
      return (q.closedDays.all() as { venue: string; trading_day: string; marked_at: number }[])
        .map((r) => ({ venue: r.venue, tradingDay: r.trading_day, markedAt: Number(r.marked_at) }));
    },
    markClosed(days) { inTransaction(db, () => { for (const day of days) q.markClosed.run(day.venue, day.tradingDay, day.markedAt); }); },
    unmarkClosed(venues, tradingDay) {
      return inTransaction(db, () => venues.reduce((n, venue) => n + Number(q.unmarkClosed.run(venue, tradingDay).changes), 0) > 0);
    },
    pushSubscriptions(deviceId) {
      const rows = (deviceId === undefined ? q.pushAll.all() : q.pushOfDevice.all(deviceId)) as Record<string, unknown>[];
      return rows.map((r) => ({ deviceId: String(r.device_id), endpoint: String(r.endpoint), p256dh: String(r.p256dh), auth: String(r.auth), createdAt: Number(r.created_at) }));
    },
    savePushSubscription(sub) {
      return inTransaction(db, () => {
        if (!q.deviceActive.get(sub.deviceId)) return false;
        q.savePush.run(sub.endpoint, sub.deviceId, sub.p256dh, sub.auth, sub.createdAt);
        return true;
      });
    },
    deletePushSubscription: (endpoint) => Number(q.deletePush.run(endpoint).changes) > 0,

    loadHalt(source) {
      const row = q.loadHalt.get(source) as { source: string; trading_day: string; reason: string; halted_at: number } | undefined;
      return row && { source: row.source, tradingDay: row.trading_day, reason: row.reason === 'empty' ? 'empty' : 'rateLimited', haltedAt: Number(row.halted_at) };
    },
    saveHalt(halt) { q.saveHalt.run(halt.source, halt.tradingDay, halt.reason, halt.haltedAt); },
    clearHalt(source) { q.clearHalt.run(source); },

    loadLedger(source) {
      const row = q.loadLedger.get(source) as { trading_day: string; value: string } | undefined;
      if (!row) return undefined;
      let value: Partial<LedgerRecord>;
      try { value = JSON.parse(row.value) as Partial<LedgerRecord>; } catch { return undefined; }
      const count = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0);
      const counts = (of: unknown) => Object.fromEntries(Object.entries(of ?? {}).map(([k, v]) => [k, count(v)]));
      const ledger: LedgerRecord = {
        source, tradingDay: row.trading_day, bytes: count(value.bytes), history: count(value.history), sent: count(value.sent), backfills: counts(value.backfills),
        recent: Array.isArray(value.recent) ? value.recent.filter((t): t is number => typeof t === 'number') : [],
      };
      if (value.historyAfterClose !== undefined) ledger.historyAfterClose = count(value.historyAfterClose);
      if (value.tookOver === true) ledger.tookOver = true;
      for (const key of ['reported', 'previousUsed', 'carried'] as const) if (value[key] !== undefined) ledger[key] = count(value[key]);
      const slots = (from: Partial<MarketLedger>, to: LedgerRecord | MarketLedger) => {
        if (typeof from.snapshotSlot === 'number') to.snapshotSlot = from.snapshotSlot;
        if (from.closingFetched === true) to.closingFetched = true;
      };
      slots(value, ledger);
      for (const [id, saved] of Object.entries(value.markets ?? {})) {
        if (typeof saved?.tradingDay !== 'string') continue;
        const book: MarketLedger = { tradingDay: saved.tradingDay, backfills: counts(saved.backfills) };
        slots(saved, book);
        (ledger.markets ??= {})[id] = book;
      }
      for (const [id, share] of Object.entries(value.shares ?? {})) (ledger.shares ??= {})[id] = { bytes: count(share?.bytes), history: count(share?.history) };
      return ledger;
    },
    saveLedger(ledger, now) {
      const { source, tradingDay, ...value } = ledger;
      q.saveLedger.run(source, tradingDay, JSON.stringify(value), now);
    },

    loadAlerts: () => (q.alerts.all() as Record<string, unknown>[]).map(alertFromRow),
    alertOp(opId) {
      const done = q.op.get(alertOpKey(opId)) as { result: string } | undefined;
      return done ? JSON.parse(done.result) as AlertResult : undefined;
    },
    commitAlert(commit, now) {
      inTransaction(db, () => {
        if (commit.upsert) {
          if (!q.alertExists.get(commit.upsert.id) && Number((q.alertCount.get() as { n: number }).n) >= ALERT_LIMITS.alerts) throw new Error('提醒超過上限');
          upsert(commit.upsert);
        }
        if (commit.deleteId !== undefined) q.deleteAlert.run(commit.deleteId);
        q.insertOp.run(alertOpKey(commit.opId), commit.deviceId, JSON.stringify(commit.result), now);
      });
    },
    saveAlertState(alert) { updateState(alert); },
    recordAlertEvent(event, alert, now) {
      return inTransaction(db, () => {
        if (alert) updateState(alert);
        const id = Number(q.insertEvent.run(
          event.alertId ?? null, event.instrument ?? null, event.condition ?? null, event.value ?? null, event.level ?? null, event.tradingDay, event.kind,
          event.tradeTs ?? null, event.price ?? null, event.recvTs, event.late, event.via, event.gapFrom ?? null, event.gapTo ?? null, event.push, event.createdAt,
        ).lastInsertRowid);
        q.pruneEvents.run(now - ALERT_EVENT_RETENTION_MICROS);
        return id;
      });
    },
    setAlertEventPush(id, push) { q.setEventPush.run(push, id); },
    alertEvents: (since, limit) => (q.events.all(since, limit) as Record<string, unknown>[]).map(eventFromRow),
    pendingAlertEvents: () => (q.pendingEvents.all() as Record<string, unknown>[]).map(eventFromRow),
  };

  function upsert(a: AlertRecord) {
    q.upsertAlert.run(a.id, a.instrument, a.condition, a.value, a.enabled ? 1 : 0, a.daily ? 1 : 0, a.side, a.level ?? null, a.levelDay ?? null,
      a.lastTriggeredDay ?? null, a.lastUnsureDay ?? null, a.baseDay ?? null, a.baseHigh ?? null, a.baseLow ?? null, a.revision, a.createdAt, a.updatedAt);
  }
  function updateState(a: AlertRecord) {
    q.updateAlertState.run(a.enabled ? 1 : 0, a.side, a.level ?? null, a.levelDay ?? null, a.lastTriggeredDay ?? null, a.lastUnsureDay ?? null,
      a.baseDay ?? null, a.baseHigh ?? null, a.baseLow ?? null, a.revision, a.updatedAt, a.id);
  }
}

/** 提醒的 op_id 在 watchlist_op 裡加上前綴：裝置的 op_id 只有英數與 _ -，加了「alert:」就不會和自選股的撞。 */
const alertOpKey = (opId: string) => `alert:${opId}`;

const num = (v: unknown) => (v === null || v === undefined ? undefined : Number(v));
const str = (v: unknown) => (v === null || v === undefined ? undefined : String(v));

/** 資料庫的一列 → 一條提醒；沒有值的欄位不放。 */
function alertFromRow(r: Record<string, unknown>): AlertRecord {
  const a: AlertRecord = {
    id: String(r.id), instrument: String(r.instrument), condition: String(r.condition) as AlertRecord['condition'], value: Number(r.value),
    enabled: Number(r.enabled) === 1, daily: Number(r.daily) === 1, side: String(r.side) as AlertRecord['side'],
    revision: Number(r.revision), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
  };
  const optional: [keyof AlertRecord, unknown][] = [
    ['level', num(r.level)], ['levelDay', str(r.level_day)], ['lastTriggeredDay', str(r.last_triggered_day)], ['lastUnsureDay', str(r.last_unsure_day)],
    ['baseDay', str(r.base_day)], ['baseHigh', num(r.base_high)], ['baseLow', num(r.base_low)],
  ];
  for (const [key, value] of optional) if (value !== undefined) (a as unknown as Record<string, unknown>)[key] = value;
  return a;
}

function eventFromRow(r: Record<string, unknown>): AlertEvent {
  const e: AlertEvent = {
    id: Number(r.id), tradingDay: String(r.trading_day), kind: String(r.kind) as AlertEvent['kind'], recvTs: Number(r.recv_ts),
    late: String(r.late) as AlertEvent['late'], via: String(r.via) as AlertEvent['via'], push: String(r.push) as AlertEvent['push'], createdAt: Number(r.created_at),
  };
  const optional: [keyof AlertEvent, unknown][] = [
    ['alertId', str(r.alert_id)], ['instrument', str(r.instrument)], ['condition', str(r.condition)], ['value', num(r.value)], ['level', num(r.level)],
    ['tradeTs', num(r.trade_ts)], ['price', num(r.price)], ['gapFrom', num(r.gap_from)], ['gapTo', num(r.gap_to)],
  ];
  for (const [key, value] of optional) if (value !== undefined) (e as unknown as Record<string, unknown>)[key] = value;
  return e;
}
